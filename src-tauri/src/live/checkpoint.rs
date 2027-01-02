//! Commits a worktree session's turn, and snapshots a checkout session's turn to hidden refs.
//!
//! What a snapshot leaves alone: the user's index and its lock, HEAD, every file, every git hook
//! and the user's `core.fsmonitor` program. What it writes into the repository: loose objects, the hidden refs and, for LFS files,
//! the clean filter's copies.
//!
//! What a snapshot can't hold:
//! - files that were ignored when the session first saw them;
//! - new files whose name Windows gives to no file, there;
//! - edits in a file whose index entry says that it never changes. With `core.ignoreStat` on, the
//!   user's or the agent's own git writes that; GitDesktop's doesn't, and can't tell it apart
//!   from `--assume-unchanged`, which somebody meant;
//! - uncommitted edits inside a submodule, which is recorded as its checked-out commit;
//! - anything at all while a required clean filter fails, or while a nested repository without
//!   a commit sits in the folder: `add` exits 128 there.
//!
//! Clean filters run, so a stored file is what `git add` would have stored.

use std::collections::HashSet;
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use super::contract::{Changes, Checkpoint, NoCheckpoint, Turn};
use super::log::has_session;
use super::names;
use super::places::{self, in_folder, Place};
use super::rest::{links_of, verbatim};
use super::stamps::Stamps;
use crate::error::{AppError, AppResult};
use crate::git::branches::{
    current_branch_name, exact_branch_tip, find_session_branch, FolderLock, Lookup, SessionAt,
    Unfound,
};
use crate::git::history::unborn_head;
use crate::git::junction_guard::{
    adding, put_back_into, refuse_paused, take_out_with, Git, Paused, Writes,
};
use crate::git::junctions::TakenOut;
use crate::git::ops::resolve_git_admin_dir;
use crate::git::runner::{
    acquire_repo_lock_unbounded, run_git, run_git_raw_env, run_git_raw_input_env, GitOutput,
    DEFAULT_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::worktree::{
    cut_off_squash, end_of_join, undo_cut_off_squash_held, unfinished_operation, CutOff,
};
use crate::state::AppState;

/// How old an `index.lock` must be before a session's own worktree is freed of it.
pub(crate) const STALE_INDEX_LOCK: Duration = Duration::from_secs(60);

pub(crate) const SUBJECT_CHARS: usize = 72;

/// GitDesktop's own words about a checkpoint, for the actor to add as a `note` item.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CheckpointNote {
    pub code: &'static str,
    pub text: String,
}

/// What became of a session's branch that its log doesn't say yet.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct BranchNote {
    /// The name it has now.
    pub branch: Option<String>,
    /// As in a patch: the name it is about to get, or that this is over.
    pub renaming_to: Option<Option<String>>,
    /// The commit that took the place of all the session's own.
    pub head: Option<String>,
    /// From whoever may say what came of a rename: the command that holds the session, or a job
    /// of a turn beside which there is none.
    pub settles: bool,
}

/// How a turn found the session's folder.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Began {
    /// HEAD in a worktree, a snapshot in a checkout.
    pub before: Option<String>,
    pub noted: BranchNote,
}

/// A worktree session as its log has it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Logged<'a> {
    pub at: SessionAt<'a>,
    pub renaming_to: Option<&'a str>,
    /// The folder of all sessions.
    pub sessions: &'a Path,
    /// The last commit the session recorded, else the one it began at.
    pub head: &'a str,
    /// See `BranchNote`.
    pub settles: bool,
    pub joined: Option<&'a Joined>,
}

/// The last join that the log took since the actor began: the commit it took the place of, and its
/// own. Whoever waited for the folder meanwhile has the log from before it.
#[derive(Debug, Default)]
pub(crate) struct Joined(Mutex<Option<(String, String)>>);

impl Joined {
    pub(crate) fn note(&self, old: String, made: String) {
        *self.0.lock().unwrap() = Some((old, made));
    }

    /// The session went back behind it, and can be where it began again.
    pub(crate) fn forget(&self) {
        *self.0.lock().unwrap() = None;
    }

    fn last(&self) -> Option<(String, String)> {
        self.0.lock().unwrap().clone()
    }
}

impl PartialEq for Joined {
    fn eq(&self, other: &Self) -> bool {
        self.last() == other.last()
    }
}

#[cfg(test)]
impl<'a> Logged<'a> {
    /// The session `s1`, say, in `folder`, whose log knows its branch.
    pub(crate) fn plain(folder: &'a str, branch: &'a str, session: &'a str, head: &'a str) -> Self {
        Self {
            at: SessionAt {
                repo_path: folder,
                path: folder,
                folder: Some(folder),
                branch,
                base: head,
                session,
            },
            renaming_to: None,
            sessions: Path::new("nowhere"),
            head,
            settles: false,
            joined: None,
        }
    }
}

/// One attempt at a turn's checkpoint.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Taken {
    pub checkpoint: Checkpoint,
    pub noted: BranchNote,
    pub note: Option<CheckpointNote>,
    /// The files that `note` says git can't save. `None` = nobody looked.
    pub left_out: Option<Vec<String>>,
    /// The files the turn changed, from the top of its folder, as far as taking this read them.
    /// A renamed one has both its names here. The actor gets only the guarded ones.
    pub changed: Vec<String>,
    /// The folder is on another branch, so nobody can say what of it this turn did.
    pub is_elsewhere: bool,
    /// The files that can start programs as they are now.
    pub at_end: Option<Stamps>,
    /// How those were at the start is known, and the look now or the one then missed some of
    /// them or took too long.
    pub is_unchecked: bool,
}

impl From<Checkpoint> for Taken {
    fn from(checkpoint: Checkpoint) -> Self {
        Self {
            checkpoint,
            noted: BranchNote::default(),
            note: None,
            left_out: None,
            changed: Vec::new(),
            is_elsewhere: false,
            at_end: None,
            is_unchecked: false,
        }
    }
}

/// The code of the note about files that git can't save.
pub(crate) const UNSAVED: &str = "unsavedNames";

/// How many files are looked up at once: `places::look` gives up on all of them after a while.
const LOOKED_AT_ONCE: usize = 1_000;

impl Taken {
    /// Adds the files `add_all` left out, and what is said of them.
    pub(crate) fn leaving_out(mut self, mut left_out: Vec<String>) -> Self {
        left_out.retain(|name| !names::is_thrown_away(name));
        if !left_out.is_empty() {
            let why = names::why_unsaved(&left_out);
            self.note = Some(CheckpointNote {
                code: UNSAVED,
                text: format!("{why}. The rest of the turn is saved."),
            });
        }
        self.left_out = Some(left_out);
        self
    }

    /// Leaves only the files whose content can start programs, sorted. With `before`, how those
    /// were when the turn started, also the ones git doesn't tell of, and none that is as it was.
    pub(crate) async fn only_guarded(mut self, folder: &str, before: Option<&Stamps>) -> Self {
        let mut changed = std::mem::take(&mut self.changed);
        if self.is_elsewhere {
            return self;
        }
        changed.sort_unstable();
        changed.dedup();
        for some in changed.chunks(LOOKED_AT_ONCE) {
            let paths: Vec<String> = some.iter().map(|name| in_folder(folder, name)).collect();
            let places = places::look(folder.to_string(), paths.clone()).await;
            let found = some.iter().zip(&paths).filter(|(name, path)| {
                // The name says enough where nobody can say more, as for a link to nothing.
                matches!(places.of(path), Place::Found { guarded: true, .. })
                    || places::is_guarded(name)
            });
            self.changed.extend(found.map(|(name, _)| name.clone()));
        }
        if let Some(before) = before {
            let git_knows = matches!(
                &self.checkpoint,
                Checkpoint::Commit { files: Some(_), .. }
                    | Checkpoint::Snapshot { files: Some(_), .. }
                    | Checkpoint::None {
                        reason: NoCheckpoint::NoChanges,
                        ..
                    }
            );
            let named = std::mem::take(&mut self.changed);
            (self.changed, self.at_end) = before.done_since(folder, named, git_knows).await;
            let is_whole = |look: &Stamps| !look.is_partial;
            self.is_unchecked = !(is_whole(before) && self.at_end.as_ref().is_some_and(is_whole));
        }
        self
    }
}

/// A commit's subject from the prompt that asked for it: its first line, cut.
pub(crate) fn subject(prompt: &str, fallback: &str) -> String {
    let line = prompt.split(['\r', '\n']).next().unwrap_or_default();
    let cut: String = line.chars().take(SUBJECT_CHARS).collect();
    match cut.trim() {
        "" => fallback.to_string(),
        cut => cut.to_string(),
    }
}

fn refused(error: &AppError) -> Checkpoint {
    Checkpoint::None {
        reason: NoCheckpoint::Refused,
        detail: Some(error.to_string()),
    }
}

fn no_changes() -> Checkpoint {
    Checkpoint::None {
        reason: NoCheckpoint::NoChanges,
        detail: None,
    }
}

fn trimmed(out: &GitOutput) -> String {
    out.stdout_lossy().trim().to_string()
}

async fn object_id(folder: &str, rev: &str) -> AppResult<String> {
    let args = ["rev-parse", "--verify", rev];
    Ok(trimmed(
        &run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?,
    ))
}

/// What a `--numstat -z` says.
#[derive(Debug, Default, PartialEq)]
struct Numbers {
    files: u32,
    additions: u32,
    deletions: u32,
    /// Both names of a renamed file.
    names: Vec<String>,
}

/// From one commit to another; `None` when git can't tell.
async fn compared(folder: &str, from: &str, to: &str) -> Option<Numbers> {
    // The options say what the user's `diff.*` config would otherwise decide.
    let args = [
        "diff",
        "--numstat",
        "-z",
        "-M",
        "--no-relative",
        from,
        to,
        "--",
    ];
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await.ok()?;
    Some(numbers(&out.stdout))
}

fn numbers(numstat: &[u8]) -> Numbers {
    let mut all = Numbers::default();
    let mut parts = numstat.split(|&b| b == 0).map(String::from_utf8_lossy);
    // A binary file's counts are `-`.
    let count = |field: &str| field.parse().unwrap_or(0u32);
    while let Some(part) = parts.next() {
        let mut fields = part.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(name)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        all.files += 1;
        all.additions = all.additions.saturating_add(count(added));
        all.deletions = all.deletions.saturating_add(count(deleted));
        if name.is_empty() {
            let old_and_new = parts.by_ref().take(2);
            all.names.extend(old_and_new.map(|name| name.into_owned()));
        } else {
            all.names.push(name.to_string());
        }
    }
    all
}

/// What changed from `from` to the commit `to`, or to what the folder holds now, new files
/// included. `None` = git can't tell, or nothing did.
pub(crate) async fn changes(folder: &str, from: &str, to: Option<&str>) -> Option<Changes> {
    let mut args = vec![
        "--no-optional-locks",
        "diff",
        "--numstat",
        "-z",
        "-M",
        "--no-relative",
        from,
    ];
    args.extend(to);
    args.push("--");
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await.ok()?;
    let Numbers {
        mut files,
        additions,
        deletions,
        ..
    } = numbers(&out.stdout);
    if to.is_none() {
        let mut left = status(folder).await.ok()?;
        left.retain(|one| !one.is_thrown_away());
        let count = |files: usize| u32::try_from(files).unwrap_or(u32::MAX);
        // The comparison leaves new files out.
        let new = left.iter().filter(|one| one.is_new()).count();
        files = files.saturating_add(count(new)).max(count(left.len()));
    }
    (files > 0).then_some(Changes {
        files,
        additions,
        deletions,
    })
}

// ----------------------------------------------------------------- worktree sessions

/// HEAD of a worktree session's folder: its turn's `before`.
pub(crate) async fn worktree_head(worktree: &str) -> AppResult<String> {
    object_id(worktree, "HEAD^{commit}").await
}

/// The session's branch under the name it has now, with its commits back on it when a join of
/// them was cut off. The error says why they aren't, while the branch stands where the join began:
/// a commit there would make the next look take the join for over, and nothing would lead to them
/// any more. Or it says why there is no branch to commit on. Anything else that fails is doubt, and
/// the turn goes on as if there was nothing. `undone` names what an error keeps from happening. Only
/// under the folder's working-tree lock.
async fn look_at_branch(
    state: &AppState,
    of: &Logged<'_>,
    undone: &str,
) -> (BranchNote, AppResult<()>) {
    let how = match of.settles {
        true => Lookup::Settle {
            state,
            lock: FolderLock::Held,
        },
        false => Lookup::Read,
    };
    let mut noted = BranchNote {
        settles: of.settles,
        ..BranchNote::default()
    };
    match find_session_branch(&of.at, of.renaming_to, how).await {
        Ok(found) => {
            noted.renaming_to = found.settled_renaming.then_some(None);
            if let Some(other) = &found.marked_for {
                if has_session(of.sessions, other).await {
                    return (noted, Err(anothers(&found.branch, undone)));
                }
            }
            noted.branch = Some(found.branch).filter(|branch| branch != of.at.branch);
        }
        Err(Unfound::CutOff(e)) => return (noted, Err(e)),
        Err(Unfound::Unsure(e)) => {
            let tip = exact_branch_tip(of.at.repo_path, of.at.branch).await;
            if matches!(tip, Ok(None)) {
                return (noted, Err(e));
            }
        }
    }
    let branch = noted.branch.as_deref().unwrap_or(of.at.branch);
    let branch = branch.to_string();
    let (path, session) = (of.at.path, of.at.session);
    let undone = undo_cut_off_squash_held(path, &branch, session, of.head, "try again").await;
    let is_back = match undone {
        Ok(CutOff::Landed(made)) => {
            noted.head = Some(made);
            Ok(())
        }
        Err(e) if is_where_a_join_began(&of.at, &branch).await => Err(e),
        _ => Ok(()),
    };
    (noted, is_back)
}

/// It advises no Discard: both sessions can have the same folder.
pub(super) fn anothers(branch: &str, undone: &str) -> AppError {
    AppError::Command(format!("{branch} belongs to another agent session now, so nothing was {undone}. Copy what you need from this session's folder."))
}

/// Whether the folder is on `branch`, and that where a join that was cut off began. What can't be read
/// counts as a yes.
async fn is_where_a_join_began(at: &SessionAt<'_>, branch: &str) -> bool {
    let on = current_branch_name(at.path).await;
    if on.is_ok_and(|on| on.as_deref() != Some(branch)) {
        return false;
    }
    match cut_off_squash(at.path, at.session).await {
        Ok(Some((_, from))) => {
            let head = worktree_head(at.path).await;
            head.map_or(true, |head| head == from)
        }
        Ok(None) => false,
        Err(_) => true,
    }
}

/// How a turn finds the session's worktree. The lock keeps it from reading HEAD in the middle of a
/// join.
pub(crate) async fn worktree_before(state: &AppState, of: &Logged<'_>) -> Began {
    let domain = state.working_tree_lock(of.at.path).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "an agent session").await;
    let (noted, _) = look_at_branch(state, of, "committed").await;
    Began {
        before: worktree_head(of.at.path).await.ok(),
        noted,
    }
}

/// Commits what a turn left in the session's worktree, or takes the agent's own commits.
/// `known_head` is the last commit from before the turn.
///
/// Only on the session's own branch: Keep, the comparison and Resume all read that branch, so
/// a commit on another one would be lost to the session. The branch is read under the lock the
/// commit is made under; the turn's own processes must be gone by then.
pub(crate) async fn commit_worktree(
    state: &AppState,
    of: &Logged<'_>,
    known_head: &str,
    subject: &str,
) -> Taken {
    let domain = state.working_tree_lock(of.at.path).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "an agent session commit").await;
    let (noted, is_back) = look_at_branch(state, of, "committed").await;
    if let Err(e) = is_back {
        return Taken {
            noted,
            changed: differing(of.at.path, known_head).await,
            ..refused(&e).into()
        };
    }
    let branch = noted.branch.as_deref().unwrap_or(of.at.branch);
    // A join that landed unseen, or while this waited for the lock, is no work of this turn's.
    let meanwhile = of.joined.and_then(Joined::last);
    let known_head = match (&noted.head, &meanwhile) {
        (Some(landed), _) if known_head == of.head => landed,
        (_, Some((old, made))) if known_head == old => made,
        _ => known_head,
    };
    let taken = commit_on(of.at.path, branch, known_head, subject).await;
    Taken { noted, ..taken }
}

async fn commit_on(worktree: &str, branch: &str, known_head: &str, subject: &str) -> Taken {
    let on = match current_branch_name(worktree).await {
        Ok(on) => on,
        Err(e) => return refused(&e).into(),
    };
    let is_elsewhere = on.as_deref() != Some(branch);
    // Before the branch: git lets nobody switch back in the middle of these.
    match half_way(worktree, on.as_deref(), branch).await {
        Err(e) => return refused(&e).into(),
        // The commit finishes a merge.
        Ok(Some(HalfWay::Within(_))) if !is_elsewhere => {}
        Ok(None) => {}
        Ok(Some(what)) => {
            return Taken {
                changed: match is_elsewhere {
                    true => Vec::new(),
                    false => differing(worktree, known_head).await,
                },
                is_elsewhere,
                ..refused(&AppError::Command(what.unsaved())).into()
            };
        }
    }
    if is_elsewhere {
        return off_branch(worktree, branch, known_head, on.as_deref()).await;
    }
    let (made, left_out) = match commit_all(worktree, subject).await {
        Ok(made) => made,
        Err(e) => {
            return Taken {
                changed: staged(worktree, known_head).await,
                ..refused(&e).into()
            }
        }
    };
    let hash = match made {
        Some(hash) => hash,
        None => match worktree_head(worktree).await {
            Ok(head) if head == known_head => {
                return Taken::from(no_changes()).leaving_out(left_out);
            }
            Ok(head) => head,
            Err(e) => return refused(&e).into(),
        },
    };
    let counted = compared(worktree, known_head, &hash).await;
    let checkpoint = Checkpoint::Commit {
        hash,
        parent: Some(known_head.to_string()),
        files: counted.as_ref().map(|c| c.files),
        additions: counted.as_ref().map(|c| c.additions),
        deletions: counted.as_ref().map(|c| c.deletions),
    };
    let taken = Taken {
        changed: counted.unwrap_or_default().names,
        ..checkpoint.into()
    };
    taken.leaving_out(left_out)
}

/// What a folder stands in the middle of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HalfWay {
    /// Files git counts as unmerged, whatever left them: `add` would take their markers for the
    /// way they were resolved.
    Conflicts(usize),
    /// An operation of git's, without conflicts or with all of them resolved.
    Within(&'static str),
}

impl HalfWay {
    fn conflicts(files: usize) -> String {
        match files {
            1 => "conflicts in 1 file".into(),
            _ => format!("conflicts in {files} files"),
        }
    }

    /// Who does what about it.
    fn way_out(self) -> String {
        match self {
            Self::Conflicts(_) => "Ask the agent to finish, or resolve them yourself".into(),
            Self::Within(operation) => {
                format!("Ask the agent to finish or cancel the {operation}, or do it yourself")
            }
        }
    }

    /// Why a turn that ends there has no commit.
    fn unsaved(self) -> String {
        let what = match self {
            Self::Conflicts(files) => format!("left {}", Self::conflicts(files)),
            Self::Within(operation) => format!("ended in the middle of a {operation}"),
        };
        let way_out = self.way_out();
        format!("This turn {what}, so it wasn't saved as a commit. {way_out}.")
    }

    /// Why nothing else is done there: `outcome` = what that means, `retry` = what to do after.
    fn refusal(self, outcome: &str, retry: &str) -> String {
        let what = match self {
            Self::Conflicts(files) => format!("has {}", Self::conflicts(files)),
            Self::Within(operation) => format!("is in the middle of a {operation}"),
        };
        let way_out = self.way_out();
        format!("This session's folder {what}, so {outcome}. {way_out}, then {retry}.")
    }
}

/// `on` = the branch the folder is on, `branch` = the session's own. On that one a cherry-pick
/// or a revert without conflicts is none of these: a commit ends it, and leaving it loses
/// nothing. A merge would lose its other parent.
async fn half_way(worktree: &str, on: Option<&str>, branch: &str) -> AppResult<Option<HalfWay>> {
    let args = [&NO_HOOKS[..], &["ls-files", "--unmerged", "-z"]].concat();
    let listed = run_git(Some(worktree), &args, DEFAULT_TIMEOUT).await?;
    // One line for each version of a file, one after the other.
    let mut files = fields(&listed.stdout);
    files.dedup_by(|a, b| a.split_once('\t').map(|a| a.1) == b.split_once('\t').map(|b| b.1));
    if !files.is_empty() {
        return Ok(Some(HalfWay::Conflicts(files.len())));
    }
    let operation = unfinished_operation(worktree, on);
    let operation = operation.filter(|name| *name == MERGE || on != Some(branch));
    Ok(operation.map(HalfWay::Within))
}

const MERGE: &str = "merge";

/// For what moves a session's branch or takes its folder away. Before anything else is done
/// there, since that alone can end a conflict.
pub(crate) async fn refuse_half_way(
    worktree: &str,
    branch: &str,
    outcome: &str,
    retry: &str,
) -> AppResult<()> {
    let on = current_branch_name(worktree).await?;
    match half_way(worktree, on.as_deref(), branch).await? {
        Some(what) => Err(AppError::Command(what.refusal(outcome, retry))),
        None => Ok(()),
    }
}

/// The files that aren't as `known_head` has them, new ones included, with nothing staged.
async fn differing(worktree: &str, known_head: &str) -> Vec<String> {
    let args = [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--no-relative",
        known_head,
        "--",
    ];
    let args = [&SEES_ALL[..], &args].concat();
    let out = run_git(Some(worktree), &args, DEFAULT_TIMEOUT).await;
    let mut files = out.map(|out| fields(&out.stdout)).unwrap_or_default();
    let new = status(worktree).await.unwrap_or_default().into_iter();
    files.extend(new.filter(Listed::is_new).map(|one| one.name));
    files
}

/// What a refused commit would have held: `add` ran before it.
async fn staged(worktree: &str, known_head: &str) -> Vec<String> {
    let args = [
        "diff",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        "--no-relative",
        known_head,
        "--",
    ];
    let out = run_git(Some(worktree), &args, DEFAULT_TIMEOUT).await;
    out.map(|out| fields(&out.stdout)).unwrap_or_default()
}

/// The fields of a `-z` output.
pub(super) fn fields(output: &[u8]) -> Vec<String> {
    let fields = output.split(|&b| b == 0).filter(|field| !field.is_empty());
    let fields = fields.map(|field| String::from_utf8_lossy(field).into_owned());
    fields.collect()
}

/// Commits the folder as it is on disk, but for the files `add_all` leaves out, which come with
/// the answer. `None` = that is what HEAD holds; a version that was only staged isn't kept. A
/// merge that changes nothing is committed all the same, or it would never end. Only under the
/// worktree's lock.
///
/// No hook runs, of the index's either: GitDesktop makes this commit, not the user, and a hook
/// could refuse it, change its message or do its work once per turn. Keep's squash runs them.
async fn commit_all(worktree: &str, subject: &str) -> AppResult<(Option<String>, Vec<String>)> {
    let quietly = |args: &[&'static str]| [&NO_HOOKS[..], args].concat();
    let left_out = add_all(worktree, &NO_HOOKS, &[], DEFAULT_TIMEOUT).await?;
    let tree = checked_git(worktree, &quietly(&["write-tree"]), &[], DEFAULT_TIMEOUT).await?;
    // Only on the session's branch, where no rebase stands.
    let is_merging = unfinished_operation(worktree, Some("")) == Some(MERGE);
    if !is_merging && tree == object_id(worktree, "HEAD^{tree}").await? {
        return Ok((None, left_out));
    }
    // Git ends the commit with the stash that a merge of the agent's made itself.
    refuse_paused(worktree, "Commit", "merge", Paused::Continue).await?;
    // By the user, unlike a snapshot: these commits end up in their branch.
    let commit = [&NO_HOOKS[..], &["commit", "-m", subject]].concat();
    checked_git(worktree, &commit, &[], DEFAULT_TIMEOUT).await?;
    Ok((Some(worktree_head(worktree).await?), left_out))
}

/// `git add -A` behind `lead`, and the new files it had to leave out: over a single one whose
/// name Windows gives to no file git takes none of the others in. A tracked file of such a name
/// isn't among them, so what the index says of it stays git's.
async fn add_all(
    folder: &str,
    lead: &[&str],
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<Vec<String>> {
    let error = match checked_git(folder, &[lead, &["add", "-A"]].concat(), envs, timeout).await {
        Ok(_) => return Ok(Vec::new()),
        Err(error @ AppError::Git { .. }) if cfg!(windows) => error,
        Err(error) => return Err(error),
    };
    let Ok(out) = raw_git(folder, &[lead, &STATUS].concat(), envs, timeout).await else {
        return Err(error);
    };
    let new = listed(&out.stdout).into_iter().filter(Listed::is_new);
    let left_out: Vec<String> = new
        .map(|one| one.name)
        .filter(|name| names::cant_be_saved(name))
        .collect();
    if left_out.is_empty() {
        return Err(error);
    }
    let spared = left_out
        .iter()
        .map(|name| format!(":(top,exclude,literal){name}\0"));
    let paths = format!(":(top)\0{}", spared.collect::<String>());
    let from_input = ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"];
    let argv = [lead, &from_input].concat();
    let out = run_git_raw_input_env(Some(folder), &argv, Some(&paths), envs, timeout).await?;
    match out.code {
        0 => Ok(left_out),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// The turn ended with the folder off the session's branch: nothing is committed and nothing
/// is moved. Only a folder that is where the session left it, with no edits, has no changes.
async fn off_branch(worktree: &str, branch: &str, known_head: &str, on: Option<&str>) -> Taken {
    let place = match on {
        Some(on) => format!("on the branch {on}"),
        None => "not on any branch".to_string(),
    };
    let (listed, head) = (status(worktree).await, worktree_head(worktree).await);
    let has_moved = !head.as_ref().is_ok_and(|head| head == known_head);
    let untouched = !has_moved && listed.as_ref().is_ok_and(Vec::is_empty);
    let (checkpoint, left) = if untouched {
        (no_changes(), "")
    } else {
        let text =
            format!("The session's folder is {place}, so this turn wasn't committed to {branch}.");
        let refusal = refused(&AppError::Command(text));
        (refusal, " This turn's work was left there as it is.")
    };
    Taken {
        checkpoint,
        note: Some(CheckpointNote {
            code: "offBranch",
            text: format!(
                "The session's folder is {place}, not on the session's own branch {branch}.{left} Switch it back to {branch} so turns can be committed again."
            ),
        }),
        is_elsewhere: true,
        ..no_changes().into()
    }
}

/// Puts a session's own worktree back to `to`, one of its earlier commits.
///
/// What is there now, new files included, is first kept as a commit under a hidden ref that
/// lives as long as the session. Files git ignores aren't in it, so one that stands where a
/// restored file belongs refuses the move. No hook runs: this is GitDesktop's own bookkeeping,
/// and a hook that objects to a commit would keep the user from going back.
///
/// Git reads and writes a copy of the index, which takes the index's place only once nothing can
/// refuse any more: what the user has staged is written down nowhere else.
///
/// A junction in the way of the move is taken out first, since git would empty the folder that it
/// leads to. Every failure after that puts it back, and so does a drop of this future, but only
/// where nothing stands in its place: what git has put there by then stays, and the junction isn't
/// made.
pub(crate) async fn restore_worktree(
    state: &AppState,
    of: &Logged<'_>,
    turn_index: u32,
    to: &str,
) -> AppResult<BranchNote> {
    let SessionAt {
        path: worktree,
        session,
        ..
    } = of.at;
    crate::sessions::validate_id(session)?;
    let domain = state.working_tree_lock(worktree).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "going back in an agent session").await;
    let (mut noted, is_back) = look_at_branch(state, of, "put back").await;
    is_back?;
    // A join that landed unseen is gone back behind: its commit is no turn's that stays.
    noted.head = None;
    let branch = noted.branch.as_deref().unwrap_or(of.at.branch);
    refuse_half_way(worktree, branch, "its files stay as they are", "go back").await?;
    if current_branch_name(worktree).await?.as_deref() != Some(branch) {
        return Err(AppError::Command(format!(
            "The session's folder isn't on the session's own branch {branch}, so its files stay as they are. Switch it back to {branch} first."
        )));
    }
    let to = object_id(worktree, &format!("{to}^{{commit}}")).await?;
    let index = IndexSwap::begin(worktree)?;
    let start = worktree_head(worktree).await?;
    let mut envs = vec![("GIT_INDEX_FILE", index.copy.as_str())];
    envs.extend(SNAPSHOT_IDENTITY);
    let lead = [&NO_HOOKS[..], &OWN_INDEX].concat();
    let git = async |args: &[&str], timeout| {
        checked_git(worktree, &[&lead, args].concat(), &envs, timeout).await
    };
    add_all(worktree, &lead, &envs, WORKTREE_OP_TIMEOUT).await?;
    let tree = git(&["write-tree"], DEFAULT_TIMEOUT).await?;
    let now = if tree == object_id(worktree, &format!("{start}^{{tree}}")).await? {
        start.clone()
    } else {
        let message = format!("GitDesktop: the files of {session} before going back");
        let commit = ["commit-tree", &tree, "-p", &start, "-m", &message];
        git(&commit, DEFAULT_TIMEOUT).await?
    };
    let short: String = now.chars().take(12).collect();
    let kept = format!("refs/gitdesktop/checkpoints/{session}/{turn_index}-replaced-{short}");
    git(&["update-ref", &kept, &now], DEFAULT_TIMEOUT).await?;
    // What a join noted goes as the branch moves: the next look would take the new place for the
    // one where that began, and put the commits back that the user went behind.
    let ends_join = end_of_join(worktree, session, &to).await?;
    if let Some(path) = ignored_in_the_way(worktree, &now, &to).await?.first() {
        return Err(AppError::Command(format!(
            "Going back would replace {path}, which git ignores, so nothing was restored. Move or delete that file first."
        )));
    }
    let copied = CopiedIndex {
        worktree,
        lead: &lead,
        envs: &envs,
    };
    let writes = Writes::Reset {
        to: &to,
        only: &[],
        recurses: true,
    };
    let taken = take_out_with(&copied, worktree, "Go back", &[writes]).await?;
    let bare = match copied.without(&taken, &now).await {
        Ok(bare) => bare,
        Err(e) => return Err(put_back_into(taken, e).await),
    };
    let move_files = async |from: &str, to: &str| {
        git(&["read-tree", "-m", "-u", from, to], WORKTREE_OP_TIMEOUT).await
    };
    // Refuses over a file that changed since the `add`. After it only writing can fail, so what
    // differs then is what the move did.
    let try_out = ["read-tree", "-n", "-m", "-u", &bare, &to];
    if let Err(e) = git(&try_out, WORKTREE_OP_TIMEOUT).await {
        return Err(put_back_into(taken, e).await);
    }
    if let Err(e) = move_files(&bare, &to).await {
        let on_disk = async || {
            add_all(worktree, &lead, &envs, WORKTREE_OP_TIMEOUT).await?;
            git(&["write-tree"], DEFAULT_TIMEOUT).await
        };
        if let Ok(left) = on_disk().await {
            let _ = move_files(&left, &bare).await;
        }
        // `tree` has the files from behind the links as well.
        let failed = taken.put_back().await;
        let is_undone = on_disk().await.is_ok_and(|left| left == tree);
        let error = AppError::Command(match is_undone {
            true => format!("Going back failed, so the files are as they were. Git said: {e}"),
            false => format!("Going back failed half way, and not every file could be put back. The commit {short} has all of them as they were. Git said: {e}"),
        });
        return Err(adding(error, &failed));
    }
    // Only while the branch is where it was: a commit made meanwhile stays.
    let why = format!("reset: moving to {to}");
    let head = [&lead[..], &["update-ref", "-m", &why, "--stdin"]].concat();
    let moves = format!("update HEAD {to} {start}\n{ends_join}");
    let (folder, moves) = (Some(worktree), Some(moves.as_str()));
    let moved = run_git_raw_input_env(folder, &head, moves, &envs, DEFAULT_TIMEOUT).await;
    if let Err(e) = moved.and_then(GitOutput::exit_verdict) {
        let _ = move_files(&to, &bare).await;
        return Err(put_back_into(taken, e).await);
    }
    if let Err(e) = index.finish() {
        let why = format!("reset: moving to {start}");
        let head = ["update-ref", "-m", &why, "HEAD", &start, &to];
        let _ = git(&head, DEFAULT_TIMEOUT).await;
        let _ = move_files(&to, &bare).await;
        return Err(put_back_into(taken, e.into()).await);
    }
    taken.done();
    Ok(noted)
}

/// Git on a worktree through a copy of its index, which holds what `add -A` staged there.
struct CopiedIndex<'a> {
    worktree: &'a str,
    lead: &'a [&'a str],
    envs: &'a [(&'a str, &'a str)],
}

impl Git for CopiedIndex<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        let argv = [self.lead, args].concat();
        let (folder, timeout) = (Some(self.worktree), WORKTREE_OP_TIMEOUT);
        run_git_raw_input_env(folder, &argv, input, self.envs, timeout).await
    }
}

impl CopiedIndex<'_> {
    /// What the folder holds once the links in `taken` are out: `now` without the files from
    /// behind them, which leave the index too. A move from `now` would leave out a file that the
    /// commit gone back to also has, and say nothing. No second `add`: by the times that the first
    /// one wrote down the dry run knows a file that changed since.
    async fn without(&self, taken: &TakenOut, now: &str) -> AppResult<String> {
        if taken.is_empty() {
            return Ok(now.to_string());
        }
        let ask = async |args: &[&str], input| self.run(args, input).await?.exit_verdict();
        let listed = fields(&ask(&["ls-files", "-z"], None).await?.stdout);
        let folder = Path::new(self.worktree);
        let behind = listed.iter().filter(|name| taken.took(&folder.join(name)));
        let behind: String = behind.map(|name| format!("{name}\0")).collect();
        let drop_them = ["update-index", "--force-remove", "-z", "--stdin"];
        ask(&drop_them, Some(&behind)).await?;
        Ok(trimmed(&ask(&["write-tree"], None).await?))
    }
}

/// A worktree's index, locked as git locks it, and a copy of it for git to work with meanwhile.
/// Unless `finish` puts the copy in its place the index stays what it was.
struct IndexSwap {
    index: PathBuf,
    lock: PathBuf,
    copy: String,
}

impl IndexSwap {
    fn begin(worktree: &str) -> AppResult<Self> {
        let admin = resolve_git_admin_dir(Path::new(worktree)).ok_or_else(not_linked)?;
        let copy = admin.join("gitdesktop-back");
        let copy = copy.to_str().ok_or_else(|| {
            AppError::Command("The session's folder has a name git can't be given.".into())
        })?;
        let (index, lock) = (admin.join("index"), admin.join("index.lock"));
        let mut anew = std::fs::OpenOptions::new();
        match anew.write(true).create_new(true).open(&lock) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                return Err(AppError::Command(format!(
                    "Another Git command is at work in this session's folder, so its files stay as they are. Try again in a moment. If none is, delete {}.",
                    dunce::simplified(&lock).display()
                )));
            }
            taken => taken?,
        };
        // From here on the end of this takes the lock away.
        let swap = Self {
            index,
            lock,
            copy: copy.to_string(),
        };
        swap.clear_copy()?;
        match copy_index(&swap.index, Path::new(&swap.copy)) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
            _ => Ok(swap),
        }
    }

    /// Also of what a run that was killed left.
    fn clear_copy(&self) -> AppResult<()> {
        remove_if_there(Path::new(&self.copy))?;
        remove_if_there(Path::new(&format!("{}.lock", self.copy)))
    }

    fn finish(&self) -> std::io::Result<()> {
        copy_index(Path::new(&self.copy), &self.lock)?;
        std::fs::rename(&self.lock, &self.index)
    }
}

impl Drop for IndexSwap {
    fn drop(&mut self) {
        let _ = self.clear_copy();
        let _ = std::fs::remove_file(&self.lock);
    }
}

/// Copies an index with its time. Git compares a file that is as young as the index with what it
/// has, and takes an older one of the same size and time for unchanged, so a younger copy would
/// hide an edit.
pub(super) fn copy_index(from: &Path, to: &Path) -> std::io::Result<()> {
    let written = std::fs::metadata(from)?.modified()?;
    std::fs::copy(from, to)?;
    let copy = std::fs::OpenOptions::new().write(true).open(to)?;
    copy.set_modified(written)
}

/// Files that `to` tracks and `now` doesn't, but that exist. `now` holds every file git
/// doesn't ignore, so these are ignored ones.
async fn ignored_in_the_way(worktree: &str, now: &str, to: &str) -> AppResult<Vec<String>> {
    let args = [
        "diff",
        "--name-status",
        "--no-renames",
        "--no-relative",
        "-z",
        now,
        to,
        "--",
    ];
    let out = run_git(Some(worktree), &args, DEFAULT_TIMEOUT).await?;
    let text = out.stdout_lossy();
    let mut fields = text.split('\0');
    let (mut added, mut deleted) = (Vec::new(), Vec::new());
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        match status {
            "A" => added.push(path.to_string()),
            "D" => deleted.push(path.to_lowercase()),
            _ => {}
        }
    }
    // A name that only changes its case, or a folder that becomes a file, is no ignored file.
    added.retain(|path| {
        let lower = path.to_lowercase();
        let inside = format!("{lower}/");
        let known = |d: &String| *d == lower || d.starts_with(&inside);
        !deleted.iter().any(known) && Path::new(worktree).join(path).symlink_metadata().is_ok()
    });
    Ok(added)
}

/// What a worktree holds that no commit does.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Uncommitted {
    /// All but those that were thrown away.
    pub paths: usize,
    /// Of those, the ones with edits that aren't staged, new files included: a squash carries
    /// staged edits along, these it would leave behind.
    pub loose: usize,
    /// Of those, the new files that nobody can commit, because of their names.
    pub unsavable: Vec<String>,
    /// New files whose name says that nobody wants them. Git's own removal minds them.
    pub thrown_away: Vec<String>,
}

/// Reads new files whatever `status.showUntrackedFiles` says: with it set to `no`, `git
/// worktree remove` deletes them without a word, so its refusal is never enough. A folder git
/// can't open is an error.
pub(crate) async fn uncommitted(worktree: &str) -> AppResult<Uncommitted> {
    let mut out = read_status(worktree).await?;
    if !looked_everywhere(worktree, &out, false, links_of(worktree)).await? {
        out = read_status(worktree).await?;
        looked_everywhere(worktree, &out, true, links_of(worktree)).await?;
    }
    let (thrown_away, left): (Vec<_>, Vec<_>) = listed(&out.stdout)
        .into_iter()
        .partition(Listed::is_thrown_away);
    let loose = left.iter().filter(|one| one.in_folder != b' ').count();
    let is_unsavable = |one: &&Listed| one.is_new() && names::cant_be_saved(&one.name);
    let unsavable = left.iter().filter(is_unsavable);
    Ok(Uncommitted {
        paths: left.len(),
        loose,
        unsavable: unsavable.map(|one| one.name.clone()).collect(),
        thrown_away: thrown_away.into_iter().map(|one| one.name).collect(),
    })
}

/// Whether the user has finished in the session's folder what a turn left there. A merge that is
/// resolved to what `branch` holds differs in no file and is still under way.
pub(crate) async fn is_all_committed(worktree: &str, branch: &str) -> bool {
    let on = current_branch_name(worktree).await.ok().flatten();
    let is_whole = matches!(half_way(worktree, on.as_deref(), branch).await, Ok(None));
    is_whole
        && uncommitted(worktree)
            .await
            .is_ok_and(|left| left.paths == 0)
}

/// Git only warns about a folder it can't open, and is silent about what is in there. For a look
/// that decides whether anything would be lost that is an error. The runner pins git's language.
///
/// `root` = the top of the folder git looked through, `links` = its submodules. False = look once
/// more: the folder isn't there, as one that went between git's listing and its opening. For a
/// second look (`is_last`) that is an error in git's words.
pub(super) async fn looked_everywhere(
    root: &str,
    out: &GitOutput,
    is_last: bool,
    links: impl Future<Output = AppResult<Vec<String>>>,
) -> AppResult<bool> {
    let Some((_, after)) = out.stderr.split_once("could not open directory '") else {
        return Ok(true);
    };
    let line = after.lines().next().unwrap_or_default();
    let folder = line.rsplit_once("': ").map_or(line, |(folder, _)| folder);
    let folder = folder.trim_end_matches('/');
    if matches!(folder, "" | ".") {
        return Err(cant_look_into("this session's folder"));
    }
    // Git's warning has `?` for a character it doesn't print, and then the name isn't whole.
    let is_whole = !folder.contains(['?', '\u{fffd}']);
    if !is_whole || !is_gone(root, folder) {
        return Err(cant_look_into(&names::plain(folder)));
    }
    // Git names a folder from the top of the repository it is in.
    let links = links.await?;
    if links
        .iter()
        .any(|link| !is_gone(&format!("{root}/{link}"), folder))
    {
        let folder = format!("{}, which lies in a submodule", names::plain(folder));
        return Err(cant_look_into(&folder));
    }
    match is_last {
        false => Ok(false),
        true => Err(AppError::Git {
            code: out.code,
            stderr: out.stderr.trim().to_string(),
        }),
    }
}

/// Whether nothing is at `name` below `root`. In doubt something is.
fn is_gone(root: &str, name: &str) -> bool {
    let there = verbatim(Path::new(root)).map(|root| {
        let parts = name.split('/');
        parts.fold(root, |at, part| at.join(part))
    });
    let looked = there.and_then(|there| there.symlink_metadata());
    looked.is_err_and(|e| e.kind() == ErrorKind::NotFound)
}

/// Renaming a folder doesn't help where its rights are what stops git, and it can't be moved
/// then either. On Windows its name is.
pub(super) fn cant_look_into(folder: &str) -> AppError {
    let way_out = match cfg!(windows) {
        true => "Rename or move it",
        false => "Give yourself access to it",
    };
    AppError::Command(format!(
        "Git can't look into {folder}, so GitDesktop can't tell whether it holds files of yours. {way_out}, then try again."
    ))
}

/// One line of git's status.
pub(super) struct Listed {
    pub in_index: u8,
    pub in_folder: u8,
    pub name: String,
}

impl Listed {
    pub fn is_new(&self) -> bool {
        self.in_index == b'?'
    }

    pub fn is_thrown_away(&self) -> bool {
        self.is_new() && names::is_thrown_away(&self.name)
    }
}

const STATUS: [&str; 5] = [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
    "--no-renames",
];

/// The user's own settings must hide nothing from a look that decides whether anything would be
/// lost. With `core.untrackedCache` git passes over a folder it couldn't open once, and no longer
/// warns about it. In a submodule only the setting says which new files count, not the option.
/// The last two would have git believe a program, or leave out files a sparse checkout doesn't
/// want although they are there.
pub(super) const SEES_ALL: [&str; 8] = [
    "-c",
    "core.untrackedCache=false",
    "-c",
    "status.showUntrackedFiles=all",
    "-c",
    "core.fsmonitor=",
    "-c",
    "sparse.expectFilesOutsideOfPatterns=false",
];

/// Submodules too, whatever `.gitmodules` says of them, which outranks every setting.
pub(super) const SEES_SUBMODULES: &str = "--ignore-submodules=none";

async fn read_status(worktree: &str) -> AppResult<GitOutput> {
    // Only looking: it must not hold the index lock while somebody stages.
    let lead = &["--no-optional-locks"][..];
    let args = [lead, &SEES_ALL, &STATUS, &[SEES_SUBMODULES]].concat();
    raw_git(worktree, &args, &[], DEFAULT_TIMEOUT).await
}

/// As far as git can look. `uncommitted` is for what depends on having seen all.
pub(super) async fn status(worktree: &str) -> AppResult<Vec<Listed>> {
    Ok(listed(&read_status(worktree).await?.stdout))
}

/// The lines of a `status --porcelain -z --no-renames`.
pub(super) fn listed(status: &[u8]) -> Vec<Listed> {
    let entries = status.split(|&b| b == 0);
    let listed = entries.filter_map(|entry| match entry {
        [in_index, in_folder, _, name @ ..] => Some(Listed {
            in_index: *in_index,
            in_folder: *in_folder,
            name: String::from_utf8_lossy(name).into_owned(),
        }),
        _ => None,
    });
    listed.collect()
}

/// The worktree's `.git` file names a place that isn't there, as after its repository moved. No
/// git command works in the folder then.
pub(crate) fn is_unlinked(worktree: &Path) -> bool {
    let is_file = worktree.join(".git").is_file();
    is_file && !resolve_git_admin_dir(worktree).is_some_and(|dir| dir.is_dir())
}

pub(crate) fn not_linked() -> AppError {
    AppError::Command(
        "This session's folder isn't linked to its repository any more. Choose \"Repair links\" in the Worktrees dialog, then try again.".into(),
    )
}

/// Removes an `index.lock` that a killed git left in a session's OWN worktree, and says
/// whether it did. In the main checkout the lock may be the user's, so it stays.
pub(crate) async fn clear_stale_index_lock(state: &AppState, worktree: &str) -> AppResult<bool> {
    // While this is held no git of this process writes there.
    let domain = state.working_tree_lock(worktree).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "an agent session").await;
    let args = [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
        "--git-common-dir",
        "--git-path",
        "index.lock",
    ];
    let out = run_git(Some(worktree), &args, DEFAULT_TIMEOUT).await?;
    let text = out.stdout_lossy();
    let mut lines = text.lines();
    let (Some(own), Some(common), Some(lock)) = (lines.next(), lines.next(), lines.next()) else {
        return Err(AppError::Command(
            "git didn't say where the worktree's index is.".into(),
        ));
    };
    if own == common {
        return Ok(false);
    }
    let modified = match std::fs::metadata(lock) {
        Ok(meta) => meta.modified()?,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    // A time in the future gives no age, so the lock stays.
    let age = SystemTime::now()
        .duration_since(modified)
        .unwrap_or_default();
    if age <= STALE_INDEX_LOCK {
        return Ok(false);
    }
    match std::fs::remove_file(lock) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

// ----------------------------------------------------------------- checkout sessions

const SNAPSHOT_INDEX: &str = "snapshot.index";
const SNAPSHOT_INDEX_LOCK: &str = "snapshot.index.lock";

/// Leads every argv of GitDesktop's own bookkeeping, so none of the user's hooks run for it, nor
/// the program or daemon that `core.fsmonitor` names. Empty means off to every git, where an
/// older one takes `false` for a program's name. `core.ignoreStat` would mark each file git writes
/// into an index as one that never changes, and every later look would believe that.
pub(super) const NO_HOOKS: [&str; 6] = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.ignoreStat=false",
];

/// `core.splitIndex` would put part of the session's index into the repository, where git
/// deletes it after two weeks and leaves an index it can't read.
pub(super) const OWN_INDEX: [&str; 2] = ["-c", "core.splitIndex=false"];

/// `commit-tree` refuses without an identity, and the user's own belongs on no snapshot.
const SNAPSHOT_IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "GitDesktop"),
    ("GIT_AUTHOR_EMAIL", "checkpoints@gitdesktop.invalid"),
    ("GIT_COMMITTER_NAME", "GitDesktop"),
    ("GIT_COMMITTER_EMAIL", "checkpoints@gitdesktop.invalid"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    Before,
    After,
}

impl Side {
    fn as_str(self) -> &'static str {
        match self {
            Self::Before => "before",
            Self::After => "after",
        }
    }
}

/// One turn of a checkout session.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SnapshotTurn<'a> {
    /// The user's checkout.
    pub checkout: &'a str,
    /// The session's own folder, which keeps its index between snapshots.
    pub session_dir: &'a Path,
    pub session: &'a str,
    pub index: u32,
    /// The session's last snapshot, of any turn. A HEAD that moved since re-seeds the index.
    pub previous: Option<&'a str>,
}

/// The folder as a turn starts. `Err` is the note the turn starts with instead: from then on
/// nothing can tell its changes from the user's own.
pub(crate) async fn before_snapshot(turn: SnapshotTurn<'_>) -> Result<String, CheckpointNote> {
    let taken = async { store(turn, Side::Before, &write_tree(turn).await?).await };
    taken.await.map_err(|e: AppError| CheckpointNote {
        code: "snapshotFailed",
        text: format!(
            "GitDesktop couldn't record your files as this turn started, so it can't tell this turn's changes from your own, and going back won't restore files.\n{e}"
        ),
    })
}

/// What a turn changed since its `before`, which is absent when that snapshot failed.
pub(crate) async fn after_snapshot(turn: SnapshotTurn<'_>, before: Option<&str>) -> Taken {
    let taken = async {
        let now = write_tree(turn).await?;
        let then = match before {
            Some(before) => object_id(turn.checkout, &format!("{before}^{{tree}}")).await?,
            None => String::new(),
        };
        let hash = match then == now.tree {
            true => None,
            false => Some(store(turn, Side::After, &now).await?),
        };
        Ok((hash, now.left_out))
    };
    let (hash, left_out) = match taken.await {
        Ok((Some(hash), left_out)) => (hash, left_out),
        Ok((None, left_out)) => return Taken::from(no_changes()).leaving_out(left_out),
        Err(e) => return refused(&e).into(),
    };
    let counted = match before {
        Some(before) => compared(turn.checkout, before, &hash).await,
        None => None,
    };
    let checkpoint = Checkpoint::Snapshot {
        hash,
        parent: before.map(str::to_string),
        files: counted.as_ref().map(|c| c.files),
        additions: counted.as_ref().map(|c| c.additions),
        deletions: counted.as_ref().map(|c| c.deletions),
    };
    let taken = Taken {
        changed: counted.unwrap_or_default().names,
        ..checkpoint.into()
    };
    taken.leaving_out(left_out)
}

fn snapshot_index(turn: SnapshotTurn<'_>) -> AppResult<String> {
    let index = turn.session_dir.join(SNAPSHOT_INDEX);
    let index = index.to_str().ok_or_else(|| {
        AppError::Command("The session's folder has a name git can't be given.".into())
    })?;
    Ok(index.to_string())
}

fn snapshot_envs(index: &str) -> Vec<(&str, &str)> {
    let mut envs = vec![("GIT_INDEX_FILE", index)];
    envs.extend(SNAPSHOT_IDENTITY);
    envs
}

/// Takes no repository lock: a snapshot writes nothing another git reads, and hashing every
/// file under the checkout's lock would answer the user's staging with "Busy".
async fn snapshot_git(
    turn: SnapshotTurn<'_>,
    args: &[&str],
    timeout: Duration,
) -> AppResult<String> {
    let index = snapshot_index(turn)?;
    let argv = [&NO_HOOKS[..], &OWN_INDEX, args].concat();
    checked_git(turn.checkout, &argv, &snapshot_envs(&index), timeout).await
}

/// A git run on a folder and its own index that no hook hears of.
async fn quiet_git(folder: &str, args: &[&str], timeout: Duration) -> AppResult<String> {
    let argv = [&NO_HOOKS[..], args].concat();
    checked_git(folder, &argv, &SNAPSHOT_IDENTITY, timeout).await
}

async fn checked_git(
    folder: &str,
    argv: &[&str],
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<String> {
    Ok(trimmed(&raw_git(folder, argv, envs, timeout).await?))
}

pub(super) async fn raw_git(
    folder: &str,
    argv: &[&str],
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GitOutput> {
    let out = run_git_raw_env(Some(folder), argv, envs, timeout).await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    Ok(out)
}

/// The checkout's files as a tree, and the commit they sat on: `None` before the first one.
struct FolderState {
    tree: String,
    head: Option<String>,
    /// The files that aren't in it, because git can't take them in.
    left_out: Vec<String>,
}

async fn write_tree(turn: SnapshotTurn<'_>) -> AppResult<FolderState> {
    crate::sessions::validate_id(turn.session)?;
    let index = turn.session_dir.join(SNAPSHOT_INDEX);
    // Only this session's snapshots use this index, one at a time, so a lock here is a killed
    // git's.
    remove_if_there(&turn.session_dir.join(SNAPSHOT_INDEX_LOCK))?;
    let head = if unborn_head(turn.checkout).await? {
        None
    } else {
        Some(object_id(turn.checkout, "HEAD^{commit}").await?)
    };
    if !index.try_exists()? || moved_since(turn, head.as_deref()).await? {
        match &head {
            Some(head) => {
                snapshot_git(turn, &["read-tree", head], DEFAULT_TIMEOUT).await?;
            }
            None => remove_if_there(&index)?,
        }
    }
    // Hashes every file on a session's first snapshot, so its cost follows the tree's size.
    let (lead, index) = (
        [NO_HOOKS.as_slice(), &OWN_INDEX].concat(),
        snapshot_index(turn)?,
    );
    let envs = snapshot_envs(&index);
    let left_out = add_all(turn.checkout, &lead, &envs, WORKTREE_OP_TIMEOUT).await?;
    let tree = snapshot_git(turn, &["write-tree"], DEFAULT_TIMEOUT).await?;
    Ok(FolderState {
        tree,
        head,
        left_out,
    })
}

async fn store(turn: SnapshotTurn<'_>, side: Side, state: &FolderState) -> AppResult<String> {
    let (session, index, side) = (turn.session, turn.index, side.as_str());
    let message = format!("GitDesktop checkpoint {session} {index} {side}");
    let mut args = vec!["commit-tree", &state.tree, "-m", &message];
    if let Some(head) = &state.head {
        args.extend(["-p", head]);
    }
    let commit = snapshot_git(turn, &args, DEFAULT_TIMEOUT).await?;
    let name = format!("refs/gitdesktop/checkpoints/{session}/{index}-{side}");
    snapshot_git(turn, &["update-ref", &name, &commit], DEFAULT_TIMEOUT).await?;
    Ok(commit)
}

/// Whether HEAD is another commit than the one `previous` was taken on. A `previous` that
/// can't be read counts as moved: seeding again is only slower.
async fn moved_since(turn: SnapshotTurn<'_>, head: Option<&str>) -> AppResult<bool> {
    let Some(previous) = turn.previous else {
        return Ok(true);
    };
    // Empty for a snapshot taken on an unborn HEAD.
    let args = ["rev-parse", &format!("{previous}^@")];
    let parent = match run_git(Some(turn.checkout), &args, DEFAULT_TIMEOUT).await {
        Ok(out) => trimmed(&out),
        Err(AppError::Git { .. }) => return Ok(true),
        Err(e) => return Err(e),
    };
    Ok(parent != head.unwrap_or_default())
}

fn remove_if_there(path: &Path) -> AppResult<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// Gives `session`, a copy of another one, hidden refs of its own to every state its `turns`
/// name, so that removing the other one takes nothing from it. Only a state git no longer has is
/// left out: over any other failure the copy would lose it later without a word.
pub(crate) async fn keep_states(checkout: &str, session: &str, turns: &[Turn]) -> AppResult<()> {
    crate::sessions::validate_id(session)?;
    let mut states = Vec::new();
    for turn in turns {
        let after = match &turn.checkpoint {
            Some(Checkpoint::Commit { hash, .. } | Checkpoint::Snapshot { hash, .. }) => Some(hash),
            _ => None,
        };
        for (side, state) in [(Side::Before, turn.before.as_ref()), (Side::After, after)] {
            let Some(state) = state else {
                continue;
            };
            let (index, side) = (turn.index, side.as_str());
            let name = format!("refs/gitdesktop/checkpoints/{session}/{index}-{side}");
            states.push((name, state.as_str()));
        }
    }
    let gone = gone_objects(checkout, states.iter().map(|(_, state)| *state)).await?;
    for (name, state) in states {
        if !gone.contains(state) {
            quiet_git(checkout, &["update-ref", &name, state], DEFAULT_TIMEOUT).await?;
        }
    }
    Ok(())
}

/// Those of `objects` that the repository doesn't have.
async fn gone_objects(
    folder: &str,
    objects: impl Iterator<Item = &str>,
) -> AppResult<HashSet<String>> {
    let asked: String = objects.map(|object| format!("{object}\n")).collect();
    if asked.is_empty() {
        return Ok(HashSet::new());
    }
    let args = ["cat-file", "--batch-check"];
    let out =
        run_git_raw_input_env(Some(folder), &args, Some(&asked), &[], DEFAULT_TIMEOUT).await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    let said = out.stdout_lossy();
    let gone = said
        .lines()
        .filter_map(|line| line.strip_suffix(" missing"));
    Ok(gone.map(str::to_string).collect())
}

/// Deletes a session's hidden refs, and only that session's.
pub(crate) async fn delete_session_refs(checkout: &str, session: &str) -> AppResult<()> {
    delete_session_refs_but(checkout, session, &[]).await
}

/// The hidden refs of a join that was cut off. Where its commits aren't back on the branch, nothing
/// else leads to them.
pub(crate) const JOIN_REFS: [&str; 2] = ["joining", "joining-from"];

/// The hidden refs of renames whose commit isn't on the session's branch, which has the last commit
/// `tip`: nothing else may lead to it. Without a branch that is each of them.
pub(crate) async fn left_by_renames(
    checkout: &str,
    session: &str,
    tip: Option<&str>,
) -> AppResult<Vec<String>> {
    crate::sessions::validate_id(session)?;
    let refs = ["renaming", "renamed-*"];
    let refs = refs.map(|name| format!("refs/gitdesktop/checkpoints/{session}/{name}"));
    let mut args = vec!["for-each-ref", "--format=%(refname:lstrip=4)"];
    args.extend(tip.iter().flat_map(|tip| ["--no-merged", *tip]));
    args.extend(refs.iter().map(String::as_str));
    let listed = run_git(Some(checkout), &args, DEFAULT_TIMEOUT).await?;
    Ok(listed.stdout_lossy().lines().map(String::from).collect())
}

/// All of them but those with the names in `stays`.
pub(crate) async fn delete_session_refs_but(
    checkout: &str,
    session: &str,
    stays: &[String],
) -> AppResult<()> {
    crate::sessions::validate_id(session)?;
    // The closing slash keeps a session whose id only starts with this one out of the list.
    let prefix = format!("refs/gitdesktop/checkpoints/{session}/");
    let args = ["for-each-ref", "--format=%(refname)", &prefix];
    let listed = run_git(Some(checkout), &args, DEFAULT_TIMEOUT).await?;
    for name in listed.stdout_lossy().lines() {
        let Some(rest) = name
            .strip_prefix(&prefix)
            .filter(|rest| !stays.iter().any(|name| name == rest))
        else {
            continue;
        };
        let args = [
            "-c",
            "core.hooksPath=/dev/null",
            "update-ref",
            "-d",
            &format!("refs/gitdesktop/checkpoints/{session}/{rest}"),
        ];
        run_git(Some(checkout), &args, DEFAULT_TIMEOUT).await?;
    }
    Ok(())
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{run_git_raw, TEST_GIT_HANG_GUARD};
    use crate::git::worktree::{refuse_off_session_branch, squash_as_it_is, Squashed};
    use crate::test_exec::write_executable;

    const BRANCH: &str = "gd/session/s1";

    /// A turn that commits there takes the join for over.
    #[tokio::test]
    async fn a_folder_that_cant_be_read_is_where_a_join_began() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        let of = Logged::plain(&wt, BRANCH, "s1", &base);
        assert!(!is_where_a_join_began(&of.at, BRANCH).await);
        let gone = format!("{wt}-gone");
        let of = Logged::plain(&gone, BRANCH, "s1", &base);
        assert!(is_where_a_join_began(&of.at, BRANCH).await);
    }

    /// A join of all of the session's commits since `base`.
    async fn squash(state: &AppState, folder: &str, base: &str) -> AppResult<Squashed> {
        let noted = |_| async { Ok(()) };
        squash_as_it_is(state, folder, Some(BRANCH), "s1", base, "all", noted).await
    }

    async fn git(folder: &str, args: &[&str]) -> String {
        trimmed(
            &run_git(Some(folder), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap(),
        )
    }

    fn write(folder: &str, name: &str, text: &str) {
        std::fs::write(Path::new(folder).join(name), text).unwrap();
    }

    struct Repo {
        root: tempfile::TempDir,
        main: String,
    }

    impl Repo {
        /// A repository on `main`, without a commit.
        async fn unborn() -> Self {
            let root = tempfile::Builder::new()
                .prefix("gd-checkpoint-")
                .tempdir()
                .unwrap();
            let main = root.path().join("repo").to_string_lossy().into_owned();
            std::fs::create_dir_all(&main).unwrap();
            std::fs::create_dir_all(root.path().join("session")).unwrap();
            let init = ["-c", "init.defaultRefFormat=files", "init", "-q", "-b"];
            git(&main, &[&init[..], &["main"]].concat()).await;
            git(&main, &["config", "user.email", "t@t.local"]).await;
            git(&main, &["config", "user.name", "T"]).await;
            Self { root, main }
        }

        async fn new() -> Self {
            let repo = Self::unborn().await;
            write(&repo.main, "a.txt", "one\n");
            write(&repo.main, "b.txt", "one\n");
            git(&repo.main, &["add", "-A"]).await;
            git(&repo.main, &["commit", "-qm", "seed"]).await;
            repo
        }

        /// A session's own worktree, and the commit it starts from.
        async fn worktree(&self) -> (String, String) {
            let path = self.root.path().join("wt").to_string_lossy().into_owned();
            let add = ["worktree", "add", "-q", "-b", BRANCH, &path];
            git(&self.main, &add).await;
            let base = git(&path, &["rev-parse", "HEAD"]).await;
            (path, base)
        }

        fn session_dir(&self) -> std::path::PathBuf {
            self.root.path().join("session")
        }

        /// Puts `body` under each hook name in the hooks every worktree shares.
        fn hook(&self, names: &[&str], body: &str) {
            let hooks = Path::new(&self.main).join(".git").join("hooks");
            std::fs::create_dir_all(&hooks).unwrap();
            for name in names {
                write_executable(&hooks.join(name), &format!("#!/bin/sh\n{body}\n"));
            }
        }
    }

    fn turn<'a>(
        repo: &'a Repo,
        dir: &'a Path,
        index: u32,
        previous: Option<&'a str>,
    ) -> SnapshotTurn<'a> {
        SnapshotTurn {
            checkout: &repo.main,
            session_dir: dir,
            session: "s1",
            index,
            previous,
        }
    }

    async fn after_snapshot(turn: SnapshotTurn<'_>, before: Option<&str>) -> Checkpoint {
        super::after_snapshot(turn, before).await.checkpoint
    }

    async fn commit(worktree: &str, known: &str) -> Taken {
        let of = Logged::plain(worktree, BRANCH, "s1", known);
        commit_worktree(&AppState::default(), &of, known, "do it").await
    }

    fn refusal(checkpoint: &Checkpoint) -> &str {
        match checkpoint {
            Checkpoint::None {
                reason: NoCheckpoint::Refused,
                detail: Some(detail),
            } => detail,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_snapshot_runs_no_fsmonitor_program() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let slashed = |p: &Path| p.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
        let trace = repo.root.path().join("asked");
        let program = repo.root.path().join("monitor.sh");
        let body = format!("#!/bin/sh\necho ran >> '{}'\nexit 1\n", slashed(&trace));
        write_executable(&program, &body);
        git(
            &repo.main,
            &["config", "core.fsmonitor", &slashed(&program)],
        )
        .await;
        git(&repo.main, &["status"]).await;
        assert!(trace.exists(), "git asks it otherwise");
        std::fs::remove_file(&trace).unwrap();
        write(&repo.main, "a.txt", "x");
        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        write(&repo.main, "a.txt", "y");
        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        assert!(matches!(after, Checkpoint::Snapshot { .. }), "{after:?}");
        assert!(!trace.exists());
    }

    /// A monitor that answers "nothing changed" to every question.
    #[tokio::test]
    async fn a_look_believes_no_fsmonitor_program() {
        let repo = Repo::new().await;
        let (wt, _) = repo.worktree().await;
        let program = repo.root.path().join("monitor.sh");
        write_executable(&program, "#!/bin/sh\nprintf 'now\\0'\n");
        let program = program.to_string_lossy();
        let program = program.replace(std::path::MAIN_SEPARATOR, "/");
        git(&repo.main, &["config", "core.fsmonitor", &program]).await;
        git(&repo.main, &["config", "core.fsmonitorHookVersion", "2"]).await;
        // Git trusts no file that changed in the second it wrote its index.
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        let status = async || {
            let locks = [("GIT_OPTIONAL_LOCKS", "1")];
            let args = ["status", "--porcelain"];
            let run = raw_git(&wt, &args, &locks, TEST_GIT_HANG_GUARD).await;
            trimmed(&run.unwrap())
        };
        for _ in 0..2 {
            assert_eq!(status().await, "");
        }
        write(&wt, "a.txt", "mine\n");
        assert_eq!(status().await, "", "control: git believes it");
        assert_eq!(uncommitted(&wt).await.unwrap().paths, 1);
    }

    #[tokio::test]
    async fn a_file_a_sparse_checkout_leaves_out_is_seen_once_it_is_there() {
        let repo = Repo::new().await;
        let (wt, _) = repo.worktree().await;
        git(&wt, &["sparse-checkout", "set", "--no-cone", "/a.txt"]).await;
        assert!(!Path::new(&wt).join("b.txt").exists());
        let expects = ["config", "sparse.expectFilesOutsideOfPatterns", "true"];
        git(&repo.main, &expects).await;
        write(&wt, "b.txt", "mine\n");
        assert_eq!(git(&wt, &["status", "--porcelain"]).await, "", "control");
        assert_eq!(uncommitted(&wt).await.unwrap().paths, 1);
    }

    /// Or the next turn's edits to the same file would be lost.
    #[tokio::test]
    async fn a_turns_commit_marks_no_file_as_one_that_never_changes() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        git(&repo.main, &["config", "core.ignoreStat", "true"]).await;
        let mut head = base;
        for text in ["two\n", "three\n"] {
            write(&wt, "a.txt", text);
            let taken = commit(&wt, &head).await;
            let Checkpoint::Commit { hash, .. } = taken.checkpoint else {
                panic!("{text}: {:?}", taken.checkpoint);
            };
            head = hash;
        }
        assert_eq!(git(&wt, &["show", "HEAD:a.txt"]).await, "three");
    }

    #[test]
    fn a_subject_is_the_prompts_first_line_cut_to_72() {
        assert_eq!(subject("  fix it \nand more", "Agent turn"), "fix it");
        assert_eq!(subject("\nsecond", "Agent turn"), "Agent turn");
        assert_eq!(subject("fix it\rand more", "Agent turn"), "fix it");
        assert_eq!(subject("", "Agent session"), "Agent session");
        assert_eq!(subject(&"é".repeat(90), "x"), "é".repeat(72));
    }

    // ------------------------------------------------------------- worktree sessions

    #[tokio::test]
    async fn a_worktree_turn_becomes_one_commit() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "a.txt", "one\ntwo\n");
        write(&wt, "new.txt", "x\ny\n");
        std::fs::remove_file(Path::new(&wt).join("b.txt")).unwrap();

        let taken = commit(&wt, &base).await;
        let head = git(&wt, &["rev-parse", "HEAD"]).await;
        assert_ne!(head, base);
        assert_eq!(
            taken.checkpoint,
            Checkpoint::Commit {
                hash: head,
                parent: Some(base),
                files: Some(3),
                additions: Some(3),
                deletions: Some(1),
            }
        );
        assert_eq!(git(&wt, &["log", "-1", "--format=%s"]).await, "do it");
    }

    #[tokio::test]
    async fn a_join_that_landed_unseen_is_no_work_of_the_turns() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "a.txt", "two\n");
        git(&wt, &["commit", "-qam", "the turn's"]).await;
        let logged = git(&wt, &["rev-parse", "HEAD"]).await;
        for (name, to) in [("joining", &logged), ("joining-from", &base)] {
            let hidden = format!("refs/gitdesktop/checkpoints/s1/{name}");
            git(&wt, &["update-ref", &hidden, to]).await;
        }
        git(&wt, &["reset", "--soft", &base]).await;
        git(&wt, &["commit", "-qm", "joined"]).await;
        let joined = git(&wt, &["rev-parse", "HEAD"]).await;

        let taken = commit(&wt, &logged).await;
        assert_eq!(taken.checkpoint, no_changes());
        assert_eq!(taken.noted.head.as_ref(), Some(&joined));

        write(&wt, "b.txt", "new\n");
        let taken = commit(&wt, &logged).await;
        let Checkpoint::Commit { parent, files, .. } = taken.checkpoint else {
            panic!("{:?}", taken.checkpoint);
        };
        assert_eq!((parent, files), (Some(joined), Some(1)));
    }

    /// A commit there would make the next look take the join for over, and nothing would lead to
    /// the commits that it took off the branch.
    #[tokio::test]
    async fn nothing_is_committed_where_a_join_began_that_cant_be_undone() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "a.txt", "two\n");
        git(&wt, &["commit", "-qam", "the turn's"]).await;
        let logged = git(&wt, &["rev-parse", "HEAD"]).await;
        for (name, to) in [("joining", &logged), ("joining-from", &base)] {
            let hidden = format!("refs/gitdesktop/checkpoints/s1/{name}");
            git(&wt, &["update-ref", &hidden, to]).await;
        }
        git(&wt, &["reset", "--soft", &base]).await;
        // A hook of the user's that lets nobody move the branch, which a turn's commit doesn't ask.
        let hook = "reference-transaction";
        let moves_it = format!("grep -q '/{BRANCH}$'");
        let body = format!("[ $1 = prepared ] && {moves_it} && exit 1\nexit 0");
        repo.hook(&[hook], &body);
        write(&wt, "b.txt", "new\n");

        let taken = commit(&wt, &logged).await;
        let why = refusal(&taken.checkpoint);
        assert!(why.contains("hook"), "{why}");
        assert_eq!(taken.changed, ["b.txt"]);
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]).await, base);
        let refused = restore(&wt, &logged).await.unwrap_err().to_string();
        assert!(refused.contains("hook"), "{refused}");
        // A turn starts all the same.
        let of = Logged::plain(&wt, BRANCH, "s1", &logged);
        let began = worktree_before(&AppState::default(), &of).await;
        assert_eq!(began.before.as_ref(), Some(&base));
        // Off its branch the folder says that.
        git(&wt, &["switch", "-qc", "other"]).await;
        assert!(commit(&wt, &logged).await.is_elsewhere);
        git(&wt, &["switch", "-q", BRANCH]).await;
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]).await, base);

        let hooks = Path::new(&repo.main).join(".git/hooks");
        std::fs::remove_file(hooks.join(hook)).unwrap();
        let Checkpoint::Commit { hash, files, .. } = commit(&wt, &logged).await.checkpoint else {
            panic!("no commit");
        };
        assert_eq!(files, Some(1));
        let range = format!("{base}..{BRANCH}");
        let commits = git(&wt, &["rev-list", &range]).await;
        assert_eq!(commits, format!("{hash}\n{logged}"));
        let hidden = ["for-each-ref", "refs/gitdesktop/checkpoints/s1/joining*"];
        assert_eq!(git(&wt, &hidden).await, "");
    }

    #[tokio::test]
    async fn the_agents_own_commits_are_taken_over() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        for text in ["two\n", "three\n"] {
            write(&wt, "a.txt", text);
            git(&wt, &["commit", "-qam", "the agent's own"]).await;
        }
        let head = git(&wt, &["rev-parse", "HEAD"]).await;

        let taken = commit(&wt, &base).await;
        assert_eq!(
            taken.checkpoint,
            Checkpoint::Commit {
                hash: head.clone(),
                parent: Some(base),
                files: Some(1),
                additions: Some(1),
                deletions: Some(1),
            },
            "a clean tree over a moved HEAD is the agent's commit"
        );
        // Once recorded, the same head is no news.
        assert_eq!(commit(&wt, &head).await, nothing_done());
    }

    /// Background work ended after the turn's commit, having written nothing or something.
    #[tokio::test]
    async fn a_turn_taken_again_from_its_parent_keeps_its_commit() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "a.txt", "turn\n");
        let first = commit(&wt, &base).await;
        assert!(matches!(first.checkpoint, Checkpoint::Commit { .. }));
        assert_eq!(commit(&wt, &base).await, first, "the same commit again");
        write(&wt, "late.txt", "background\n");
        let more = commit(&wt, &base).await;
        let Checkpoint::Commit { hash, parent, .. } = &more.checkpoint else {
            panic!("{more:?}");
        };
        assert_eq!(parent.as_deref(), Some(&*base));
        let args = ["diff", "--name-only", &base, hash, "--"];
        assert_eq!(git(&wt, &args).await, "a.txt\nlate.txt");
    }

    #[tokio::test]
    async fn a_refused_commit_is_quoted_and_the_edits_stay() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        // What the user signs with isn't there.
        git(&repo.main, &["config", "commit.gpgSign", "true"]).await;
        git(&repo.main, &["config", "gpg.program", "no-such-signer"]).await;
        write(&wt, "a.txt", "two\n");

        let taken = commit(&wt, &base).await;
        let detail = refusal(&taken.checkpoint);
        assert!(detail.contains("no-such-signer"), "{detail}");
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]).await, base);
        assert_eq!(uncommitted(&wt).await.unwrap().paths, 1);
    }

    /// The user's commits run their hooks, this one is GitDesktop's.
    #[tokio::test]
    async fn no_hook_hears_of_a_turns_commit() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        let marks = repo.root.path().join("marks");
        let spelled = marks.to_string_lossy().replace('\\', "/");
        let mark = format!("echo \"$(basename \"$0\")\" >> '{spelled}'");
        let ran = || {
            let marks = std::fs::read_to_string(&marks).unwrap_or_default();
            let _ = std::fs::remove_file(repo.root.path().join("marks"));
            marks
        };
        repo.hook(&["post-commit", "post-index-change"], &mark);
        let rewrite = format!("{mark}\necho rewritten > \"$1\"");
        repo.hook(&["prepare-commit-msg"], &rewrite);
        repo.hook(&["pre-commit"], &format!("{mark}\nexit 1"));
        // A machine-wide setting must not hide them.
        let hooks = Path::new(&repo.main).join(".git").join("hooks");
        let hooks = hooks.to_string_lossy().into_owned();
        git(&repo.main, &["config", "core.hooksPath", &hooks]).await;

        write(&wt, "a.txt", "two\n");
        let taken = commit(&wt, &base).await;
        assert!(
            matches!(taken.checkpoint, Checkpoint::Commit { .. }),
            "{taken:?}"
        );
        assert_eq!(ran(), "");
        assert_eq!(git(&wt, &["log", "-1", "--format=%s"]).await, "do it");

        // The same hooks stop a squash.
        let state = AppState::default();
        let squashed = squash(&state, &wt, &base).await;
        assert!(squashed.is_err());
        assert!(ran().contains("pre-commit"));
        repo.hook(&["pre-commit"], &mark);
        let squashed = squash(&state, &wt, &base).await;
        assert!(matches!(squashed.unwrap(), Squashed::Made(_)));
        let ran = ran();
        assert!(
            ran.contains("pre-commit") && ran.contains("post-commit"),
            "{ran}"
        );
        assert_eq!(git(&wt, &["log", "-1", "--format=%s"]).await, "rewritten");
    }

    /// What was staged on the way and undone on disk is no work of the turn.
    #[tokio::test]
    async fn an_edit_that_was_undone_after_it_was_staged_is_no_change() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "a.txt", "staged\n");
        git(&wt, &["add", "a.txt"]).await;
        write(&wt, "a.txt", "one\n");
        assert_ne!(uncommitted(&wt).await.unwrap().paths, 0, "status lists it");
        assert_eq!(commit(&wt, &base).await, nothing_done());
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]).await, base);
    }

    #[tokio::test]
    async fn nothing_is_committed_on_another_branch() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        git(&wt, &["switch", "-qc", "side"]).await;

        let idle = commit(&wt, &base).await;
        assert_eq!(idle.checkpoint, no_changes());
        let note = idle.note.expect("the switch is told even without edits");
        assert_eq!(note.code, "offBranch");
        assert!(note.text.contains("on the branch side"), "{}", note.text);
        assert!(!note.text.contains("left there"), "{}", note.text);

        write(&wt, "a.txt", "two\n");
        let taken = commit(&wt, &base).await;
        assert!(refusal(&taken.checkpoint).contains("side"), "{taken:?}");
        let note = taken.note.expect("a note").text;
        assert!(note.contains("left there as it is"), "{note}");
        for branch in ["refs/heads/side", "refs/heads/gd/session/s1"] {
            let tip = git(&wt, &["rev-parse", branch]).await;
            assert_eq!(tip, base, "{branch} moved");
        }
        assert_eq!(uncommitted(&wt).await.unwrap().paths, 1, "the edit is kept");

        // The agent's commits on the other branch aren't the session's either.
        git(&wt, &["commit", "-qam", "elsewhere"]).await;
        let taken = commit(&wt, &base).await;
        assert!(refusal(&taken.checkpoint).contains("side"), "{taken:?}");

        git(&wt, &["checkout", "-q", "--detach"]).await;
        let taken = commit(&wt, &base).await;
        assert!(refusal(&taken.checkpoint).contains("not on any branch"));
    }

    /// Both commit on the branch they are for, however late it changes.
    #[tokio::test]
    async fn the_branch_is_looked_at_under_the_lock() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        write(&wt, "turn.txt", "one\n");
        let state = AppState::default();
        let first = commit_worktree(
            &state,
            &Logged::plain(&wt, BRANCH, "s1", &base),
            &base,
            "one",
        )
        .await;
        let Checkpoint::Commit { hash: head, .. } = first.checkpoint else {
            panic!("no commit");
        };
        write(&wt, "turn.txt", "two\n");
        let domain = state.working_tree_lock(&wt).await;
        for squashes in [false, true] {
            let held = acquire_repo_lock_unbounded(&domain, "a test").await;
            let work = async {
                match squashes {
                    true => {
                        let made = squash(&state, &wt, &base).await;
                        made.unwrap_err().to_string()
                    }
                    false => {
                        let taken = commit_worktree(
                            &state,
                            &Logged::plain(&wt, BRANCH, "s1", &head),
                            &head,
                            "two",
                        )
                        .await;
                        refusal(&taken.checkpoint).to_string()
                    }
                }
            };
            let switched = async {
                // Long enough for a look that didn't wait for the lock.
                tokio::time::sleep(Duration::from_secs(2)).await;
                git(&wt, &["checkout", "-q", "-B", "elsewhere"]).await;
                drop(held);
            };
            let (refused, ()) = tokio::join!(work, switched);
            assert!(refused.contains("on the branch elsewhere"), "{refused}");
            for branch in [BRANCH, "elsewhere"] {
                assert_eq!(git(&wt, &["rev-parse", branch]).await, head);
            }
            git(&wt, &["checkout", "-q", BRANCH]).await;
        }
    }

    const AB: [&str; 2] = ["a.txt", "b.txt"];

    fn write_both(folder: &str, text: &str) {
        for name in AB {
            write(folder, name, text);
        }
    }

    /// A git that stops over conflicts.
    async fn stops(folder: &str, args: &[&str]) {
        let out = run_git_raw(Some(folder), args, TEST_GIT_HANG_GUARD).await;
        let out = out.unwrap();
        assert_ne!(out.code, 0, "{args:?} ran through");
        assert_ne!(git(folder, &["ls-files", "--unmerged"]).await, "");
    }

    /// A session's worktree with a commit, and the branch `side` with another version of the
    /// same two files and one of its own.
    async fn diverged() -> (Repo, String, String) {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        let main = &repo.main;
        git(main, &["switch", "-qc", "side"]).await;
        write_both(main, "theirs\n");
        write(main, "side.txt", "theirs\n");
        git(main, &["add", "-A"]).await;
        git(main, &["commit", "-qm", "theirs"]).await;
        git(main, &["switch", "-q", "main"]).await;
        write_both(&wt, "ours\n");
        let taken = commit(&wt, &base).await;
        let Checkpoint::Commit { hash, .. } = taken.checkpoint else {
            panic!("{taken:?}");
        };
        (repo, wt, hash)
    }

    fn left_conflicts(files: &str) -> String {
        format!("This turn left conflicts in {files}, so it wasn't saved as a commit. Ask the agent to finish, or resolve them yourself.")
    }

    #[tokio::test]
    async fn a_turn_that_leaves_conflicts_is_saved_once_they_are_resolved() {
        for (what, parents) in [
            ("merge", 2),
            ("cherry-pick", 1),
            ("revert", 1),
            ("stash", 1),
        ] {
            let (_repo, wt, mut known) = diverged().await;
            match what {
                "revert" | "stash" => {
                    write_both(&wt, "later\n");
                    if what == "stash" {
                        git(&wt, &["stash", "-q"]).await;
                        write_both(&wt, "more\n");
                    }
                    let taken = commit(&wt, &known).await;
                    let ours = std::mem::replace(&mut known, worktree_head(&wt).await.unwrap());
                    assert!(matches!(taken.checkpoint, Checkpoint::Commit { .. }));
                    match what {
                        "stash" => stops(&wt, &["stash", "pop"]).await,
                        _ => stops(&wt, &["revert", "--no-edit", &ours]).await,
                    }
                }
                _ => stops(&wt, &[what, "side"]).await,
            }
            write(&wt, "new.txt", "new\n");
            let look = async || {
                let status = git(&wt, &["status", "--porcelain"]).await;
                (status, git(&wt, &["ls-files", "--stage"]).await)
            };
            let earlier = look().await;
            let mut taken = commit(&wt, &known).await;
            assert_eq!(
                refusal(&taken.checkpoint),
                left_conflicts("2 files"),
                "{what}"
            );
            assert_eq!((&taken.note, taken.is_elsewhere), (&None, false));
            assert_eq!(look().await, earlier, "{what}: the folder is as it was");
            assert_eq!(git(&wt, &["rev-parse", BRANCH]).await, known);
            taken.changed.sort_unstable();
            taken.changed.dedup();
            let theirs = matches!(what, "merge" | "cherry-pick").then_some("side.txt");
            let changed: Vec<&str> = AB.into_iter().chain(["new.txt"]).chain(theirs).collect();
            assert_eq!(taken.changed, changed, "{what}");

            write(&wt, "a.txt", "both\n");
            git(&wt, &["add", "a.txt"]).await;
            let taken = commit(&wt, &known).await;
            assert_eq!(
                refusal(&taken.checkpoint),
                left_conflicts("1 file"),
                "{what}"
            );
            write(&wt, "b.txt", "both\n");
            git(&wt, &["add", "b.txt"]).await;
            let taken = commit(&wt, &known).await;
            let Checkpoint::Commit { hash, .. } = &taken.checkpoint else {
                panic!("{what}: {taken:?}");
            };
            assert_eq!(&git(&wt, &["rev-parse", BRANCH]).await, hash);
            let of = git(&wt, &["log", "-1", "--format=%P", hash]).await;
            assert_eq!(of.split(' ').count(), parents, "{what}: {of}");
            assert!(of.starts_with(&known), "{what}");
            assert_eq!(git(&wt, &["status", "--porcelain"]).await, "");
            assert_eq!(
                half_way(&wt, Some(BRANCH), BRANCH).await.unwrap(),
                None,
                "{what}"
            );
        }
    }

    /// Its files are those of the last commit, so only the marks in git's folder tell of it.
    #[tokio::test]
    async fn a_merge_that_changes_no_file_is_finished_too() {
        let (_repo, wt, known) = diverged().await;
        git(&wt, &["merge", "-q", "-s", "ours", "--no-commit", "side"]).await;
        assert_eq!(git(&wt, &["status", "--porcelain"]).await, "");
        let taken = commit(&wt, &known).await;
        let Checkpoint::Commit { hash, files, .. } = taken.checkpoint else {
            panic!("{taken:?}");
        };
        assert_eq!(files, Some(0));
        let theirs = git(&wt, &["rev-parse", "side"]).await;
        let parents = git(&wt, &["log", "-1", "--format=%P"]).await;
        assert_eq!(parents, format!("{known} {theirs}"));
        assert_eq!(commit(&wt, &hash).await, nothing_done());
    }

    #[tokio::test]
    async fn a_turn_that_ends_in_a_rebase_leaves_it_to_the_agent() {
        let (_repo, wt, known) = diverged().await;
        stops(&wt, &["rebase", "side"]).await;
        let taken = commit(&wt, &known).await;
        assert_eq!(refusal(&taken.checkpoint), left_conflicts("2 files"));
        assert!(taken.is_elsewhere);
        assert_ne!(git(&wt, &["ls-files", "--unmerged"]).await, "");

        write_both(&wt, "both\n");
        git(&wt, &["add", "-A"]).await;
        let taken = commit(&wt, &known).await;
        assert_eq!(
            refusal(&taken.checkpoint),
            "This turn ended in the middle of a rebase, so it wasn't saved as a commit. Ask the agent to finish or cancel the rebase, or do it yourself."
        );
        assert_eq!((&taken.note, taken.is_elsewhere), (&None, true));
        assert_eq!(git(&wt, &["rev-parse", BRANCH]).await, known);
        let error = restore(&wt, &known).await.unwrap_err().to_string();
        assert!(error.contains("in the middle of a rebase"), "{error}");

        git(&wt, &["-c", "core.editor=true", "rebase", "--continue"]).await;
        let taken = commit(&wt, &known).await;
        let tip = git(&wt, &["rev-parse", BRANCH]).await;
        assert!(
            matches!(&taken.checkpoint, Checkpoint::Commit { hash, .. } if *hash == tip),
            "{taken:?}"
        );
        let theirs = git(&wt, &["rev-parse", "side"]).await;
        assert_eq!(git(&wt, &["rev-parse", "HEAD~1"]).await, theirs);
    }

    /// Git refuses the switch back in the middle of these, so they are named instead.
    #[tokio::test]
    async fn an_operation_on_another_branch_is_named() {
        for what in ["merge", "cherry-pick", "revert"] {
            let (_repo, wt, known) = diverged().await;
            git(&wt, &["checkout", "-qb", "elsewhere"]).await;
            match what {
                "revert" => {
                    write_both(&wt, "later\n");
                    git(&wt, &["commit", "-qam", "later"]).await;
                    stops(&wt, &["revert", "--no-edit", &known]).await;
                }
                _ => stops(&wt, &[what, "side"]).await,
            }
            write_both(&wt, "both\n");
            git(&wt, &["add", "-A"]).await;
            let back = run_git_raw(Some(&wt), &["switch", BRANCH], TEST_GIT_HANG_GUARD).await;
            let back = back.unwrap();
            assert_ne!(back.code, 0, "control: git refuses it");
            assert!(back.stderr.contains(what), "{}", back.stderr);

            let taken = commit(&wt, &known).await;
            assert_eq!(
                refusal(&taken.checkpoint),
                format!("This turn ended in the middle of a {what}, so it wasn't saved as a commit. Ask the agent to finish or cancel the {what}, or do it yourself.")
            );
            assert_eq!((&taken.note, taken.is_elsewhere), (&None, true), "{what}");
            let error = refuse_off_session_branch(&wt, BRANCH, "keep it").await;
            assert_eq!(
                error.unwrap_err().to_string(),
                format!("This session's folder is on the branch elsewhere, not on {BRANCH}. It is in the middle of a {what}: finish or cancel that first, then keep it.")
            );

            git(&wt, &["commit", "-qm", "finished"]).await;
            let taken = commit(&wt, &known).await;
            assert!(refusal(&taken.checkpoint).contains("on the branch elsewhere"));
            let note = taken.note.expect("a note").text;
            assert!(note.contains("Switch it back"), "{note}");
        }
    }

    /// `git am` stops on the branch, and leaves the marks of a rebase.
    #[tokio::test]
    async fn a_patch_that_stopped_is_no_rebase() {
        let (repo, wt, known) = diverged().await;
        let patches = repo.root.path().join("patches");
        let patches = patches.to_string_lossy();
        git(&wt, &["format-patch", "-q", "-1", "side", "-o", &patches]).await;
        let patch = format!("{patches}/0001-theirs.patch");
        stops(&wt, &["am", "-q", "-3", &patch]).await;
        let taken = commit(&wt, &known).await;
        assert_eq!(refusal(&taken.checkpoint), left_conflicts("2 files"));
        write_both(&wt, "both\n");
        git(&wt, &["add", "-A"]).await;
        let taken = commit(&wt, &known).await;
        assert!(
            matches!(taken.checkpoint, Checkpoint::Commit { .. }),
            "{taken:?}"
        );
    }

    /// Text about conflicts is text.
    #[tokio::test]
    async fn markers_in_a_file_git_doesnt_count_are_saved() {
        let (_repo, wt, known) = diverged().await;
        let text = "<<<<<<< ours\n1\n=======\n2\n>>>>>>> theirs\n";
        write(&wt, "a.txt", text);
        let taken = commit(&wt, &known).await;
        assert!(
            matches!(taken.checkpoint, Checkpoint::Commit { .. }),
            "{taken:?}"
        );
        assert_eq!(git(&wt, &["show", "HEAD:a.txt"]).await, text.trim());
    }

    /// Nobody can say where a path through a link to nothing leads. Its name says enough.
    #[tokio::test]
    async fn a_guarded_name_counts_where_its_place_is_unknown() {
        let folder = crate::live::places::test_support::Folder::new();
        folder.link("app/.codex", "app/nothing");
        let changed = [".codex/config.toml", "note.txt", ".codex/a"].map(String::from);
        let taken = Taken {
            changed: changed.to_vec(),
            ..no_changes().into()
        };
        let taken = taken.only_guarded(&folder.app(), None).await;
        assert_eq!(taken.changed, [".codex/a", ".codex/config.toml"]);
    }

    #[tokio::test]
    async fn a_second_look_that_takes_too_long_is_known() {
        let folder = crate::live::places::test_support::Folder::new();
        let app = folder.app();
        let before = Stamps::of(&app, Vec::new(), false).await.unwrap();
        let of = async |before: &Stamps| {
            let taken = Taken {
                changed: vec!["opencode.json".into()],
                ..no_changes().into()
            };
            taken.only_guarded(&app, Some(before)).await
        };
        let taken = of(&before).await;
        assert!(!taken.is_unchecked && taken.at_end.is_some());
        let taken = of(&before.hurried()).await;
        assert!(taken.is_unchecked && taken.at_end.is_none());
        assert_eq!(taken.changed, ["opencode.json"], "git's word stays");
    }

    /// The rest of it was compared, and is what the next turn may start from.
    #[tokio::test]
    async fn a_look_that_missed_the_hooks_or_the_settings_is_known() {
        let repo = Repo::new().await;
        let before = Stamps::of(&repo.main, Vec::new(), true).await.unwrap();
        let of = async |before: &Stamps| {
            let taken: Taken = no_changes().into();
            taken.only_guarded(&repo.main, Some(before)).await
        };
        assert!(!of(&before).await.is_unchecked);
        // Git reads this one for nothing else here.
        write(&repo.main, ".git/config.worktree", "[core\n");
        let taken = of(&before).await;
        assert!(taken.is_unchecked && taken.at_end.is_some());
        let partial = taken.at_end.unwrap();
        std::fs::remove_file(Path::new(&repo.main).join(".git/config.worktree")).unwrap();
        assert!(of(&partial).await.is_unchecked, "nor was its start known");

        // In a worktree of its own only the hooks can be missing.
        let before = Stamps::of(&repo.main, Vec::new(), false).await.unwrap();
        assert!(!of(&before).await.is_unchecked);
        write(&repo.main, ".git/config", "[core\n");
        assert!(of(&before).await.is_unchecked);
    }

    fn nothing_done() -> Taken {
        Taken::from(no_changes()).leaving_out(Vec::new())
    }

    /// Whatever becomes of its checkpoint, a turn's files are known.
    #[tokio::test]
    async fn a_turns_files_are_named_however_it_ends() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        let named = |taken: Taken| {
            let mut names = taken.changed;
            names.sort();
            names
        };
        std::fs::rename(Path::new(&wt).join("a.txt"), Path::new(&wt).join("ä b.txt")).unwrap();
        write(&wt, "new.txt", "x\n");
        let taken = commit(&wt, &base).await;
        let Checkpoint::Commit { hash, files, .. } = taken.checkpoint.clone() else {
            panic!("no commit");
        };
        assert_eq!(files, Some(2));
        assert_eq!(named(taken), ["a.txt", "new.txt", "ä b.txt"]);

        // Nobody to commit as.
        git(&wt, &["config", "user.useConfigOnly", "true"]).await;
        git(&wt, &["config", "--unset", "user.email"]).await;
        write(&wt, "late.txt", "x\n");
        let taken = commit(&wt, &hash).await;
        refusal(&taken.checkpoint);
        assert_eq!(named(taken), ["late.txt"]);

        git(&wt, &["config", "user.email", "t@t.local"]).await;
        git(&wt, &["checkout", "-q", "-b", "elsewhere"]).await;
        git(&wt, &["commit", "-qm", "the agent's own"]).await;
        write(&wt, "b.txt", "later\n");
        let taken = commit(&wt, &hash).await;
        refusal(&taken.checkpoint);
        // What differs between the two branches isn't what the turn did.
        assert!(taken.is_elsewhere && taken.changed.is_empty());

        let dir = repo.session_dir();
        let of = turn(&repo, &dir, 0, None);
        let before = before_snapshot(of).await.unwrap();
        write(&repo.main, "in-main.txt", "x\n");
        let taken = super::after_snapshot(of, Some(&before)).await;
        assert_eq!(named(taken), ["in-main.txt"]);
    }

    #[tokio::test]
    async fn a_folder_that_is_gone_is_a_refusal() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        std::fs::remove_dir_all(&wt).unwrap();
        let taken = commit(&wt, &base).await;
        assert!(!refusal(&taken.checkpoint).is_empty());
    }

    #[tokio::test]
    async fn uncommitted_files_count_whatever_the_users_config_hides() {
        let repo = Repo::new().await;
        let (wt, _) = repo.worktree().await;
        let read = async || uncommitted(&wt).await.unwrap();
        let of = |paths, loose| Uncommitted {
            paths,
            loose,
            ..Uncommitted::default()
        };
        assert_eq!(read().await, of(0, 0));

        git(&wt, &["config", "status.showUntrackedFiles", "no"]).await;
        std::fs::create_dir(Path::new(&wt).join("made")).unwrap();
        write(&wt, "made/one.txt", "x\n");
        write(&wt, "made/two.txt", "x\n");
        assert_eq!(read().await, of(2, 2));

        write(&wt, "a.txt", "two\n");
        git(&wt, &["add", "a.txt"]).await;
        assert_eq!(read().await, of(3, 2), "a staged edit isn't loose");
    }

    /// A repository from Linux can track one: git for Windows never puts it in the folder.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_tracked_file_windows_has_no_name_for_stays_in_the_commit() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        // Without this git takes no such name into an index at all.
        git(&wt, &["config", "core.protectNTFS", "false"]).await;
        let blob = git(&wt, &["rev-parse", "HEAD:a.txt"]).await;
        let entry = format!("100644,{blob},aux.txt");
        git(&wt, &["update-index", "--add", "--cacheinfo", &entry]).await;
        git(&wt, &["commit", "-qm", "from Linux"]).await;
        git(&wt, &["update-index", "--skip-worktree", "aux.txt"]).await;
        let odd = std::fs::canonicalize(&wt).unwrap();
        for name in ["nul", "con.txt"] {
            std::fs::write(odd.join(name), "x").unwrap();
        }
        write(&wt, "new.txt", "x\n");
        let taken = commit(&wt, &base).await;
        assert!(matches!(taken.checkpoint, Checkpoint::Commit { .. }));
        let files = git(&wt, &["ls-tree", "--name-only", "HEAD"]).await;
        assert_eq!(files, "a.txt\naux.txt\nb.txt\nnew.txt");
        let said = "Windows keeps the name con.txt for itself, so git can't save this file. The rest of the turn is saved.";
        assert_eq!(taken.note.unwrap().text, said);
    }

    /// Another reason to refuse stays the one that is told.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_save_that_fails_for_another_reason_says_that_one() {
        let repo = Repo::new().await;
        let (wt, base) = repo.worktree().await;
        git(&repo.main, &["config", "filter.no.clean", "exit 1"]).await;
        git(&repo.main, &["config", "filter.no.required", "true"]).await;
        write(&wt, ".gitattributes", "c.txt filter=no\n");
        write(&wt, "c.txt", "x\n");
        for has_nul in [false, true] {
            if has_nul {
                let odd = std::fs::canonicalize(&wt).unwrap();
                std::fs::write(odd.join("nul"), "x").unwrap();
            }
            let taken = commit(&wt, &base).await;
            let said = refusal(&taken.checkpoint);
            assert!(said.contains("clean filter 'no' failed"), "{said}");
        }
    }

    #[tokio::test]
    async fn a_folder_git_couldnt_open_is_named() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().to_string_lossy().into_owned();
        std::fs::create_dir(verbatim(root.path()).unwrap().join("it's d.")).unwrap();
        std::fs::create_dir_all(root.path().join("sub/a/e")).unwrap();
        let look = async |stderr: &str, is_last: bool| {
            let out = GitOutput {
                stdout: Vec::new(),
                stderr: stderr.into(),
                code: 0,
            };
            let links = async { Ok(vec!["other".to_string(), "sub".to_string()]) };
            let looked = looked_everywhere(&folder, &out, is_last, links).await;
            looked.map_err(|e| e.to_string())
        };
        let of = async |stderr: &str| {
            let first = look(stderr, false).await;
            assert_eq!(look(stderr, true).await, first, "{stderr}");
            first
        };
        assert_eq!(of("").await, Ok(true));
        assert_eq!(of("warning: something else\n").await, Ok(true));
        let way_out = match cfg!(windows) {
            true => "Rename or move it",
            false => "Give yourself access to it",
        };
        let words = |folder: &str| {
            Err(format!("Git can't look into {folder}, so GitDesktop can't tell whether it holds files of yours. {way_out}, then try again."))
        };
        let warned = "warning: a\nwarning: could not open directory 'it's d./': No such file or directory\nwarning: could not open directory 'e./': No\n";
        assert_eq!(of(warned).await, words("it's d."));
        let top = "warning: could not open directory './': Permission denied";
        assert_eq!(of(top).await, words("this session's folder"));
        let nested = "warning: could not open directory 'a/e/': Permission denied";
        assert_eq!(of(nested).await, words("a/e, which lies in a submodule"));
        // Not a name git could print, so nobody can say that it isn't there.
        let unprinted = "warning: could not open directory 'a/?/': Permission denied";
        assert_eq!(of(unprinted).await, words("a/?"));
        // As a program's temporary folder goes. Nothing says that a submodule holds it.
        let gone = "warning: could not open directory 'tmp/1/': No such file or directory";
        assert_eq!(look(gone, false).await, Ok(false));
        let refused = look(gone, true).await.unwrap_err();
        assert!(refused.contains(gone), "{refused}");
        assert!(!refused.contains("submodule"), "{refused}");
    }

    #[tokio::test]
    async fn only_an_old_lock_in_a_sessions_worktree_is_removed() {
        let repo = Repo::new().await;
        let (wt, _) = repo.worktree().await;
        let state = AppState::default();
        let lock_of = async |folder: &str| {
            let args = ["rev-parse", "--path-format=absolute", "--git-path"];
            git(folder, &[&args[..], &["index.lock"]].concat()).await
        };
        let age = |path: &str, by: Duration| {
            let file = std::fs::File::create(path).unwrap();
            file.set_modified(SystemTime::now() - by).unwrap();
        };
        let old = STALE_INDEX_LOCK + Duration::from_secs(5);
        let (own, main) = (lock_of(&wt).await, lock_of(&repo.main).await);
        assert_ne!(own, main);

        assert!(!clear_stale_index_lock(&state, &wt).await.unwrap(), "none");
        age(&own, Duration::ZERO);
        assert!(!clear_stale_index_lock(&state, &wt).await.unwrap());
        assert!(Path::new(&own).exists(), "a fresh lock has a git behind it");
        age(&own, old);
        assert!(clear_stale_index_lock(&state, &wt).await.unwrap());
        assert!(!Path::new(&own).exists());

        age(&main, old);
        assert!(!clear_stale_index_lock(&state, &repo.main).await.unwrap());
        assert!(Path::new(&main).exists(), "the user's own lock stays");
    }

    // ------------------------------------------------------------- checkout sessions

    #[tokio::test]
    async fn a_snapshot_leaves_the_users_checkout_as_it_was() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let main = &repo.main;
        let trace = repo.root.path().join("trace");
        repo.hook(
            &["post-index-change", "reference-transaction"],
            &format!("echo \"$0\" >> '{}'", trace.to_string_lossy()),
        );
        write(main, "a.txt", "staged\n");
        git(main, &["add", "a.txt"]).await;
        write(main, "b.txt", "unstaged\n");
        write(main, "new.txt", "untracked\n");
        assert!(trace.exists(), "the hooks work: staging ran one");

        let index = Path::new(main).join(".git").join("index");
        let look = async || {
            let status = git(main, &["status", "--porcelain"]).await;
            let head = git(main, &["rev-parse", "HEAD"]).await;
            (status, head, std::fs::read(&index).unwrap())
        };
        let earlier = look().await;
        // Someone else's git may be at work, so the index lock isn't ours to need.
        let lock = Path::new(main).join(".git").join("index.lock");
        std::fs::write(&lock, "").unwrap();
        std::fs::remove_file(&trace).unwrap();

        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        write(main, "b.txt", "unstaged\nmore\n");
        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        write(main, "b.txt", "unstaged\n");

        assert!(
            !trace.exists(),
            "a snapshot ran the user's hooks: {}",
            std::fs::read_to_string(&trace).unwrap_or_default()
        );
        std::fs::remove_file(&lock).unwrap();
        assert!(look().await == earlier, "the snapshot touched the checkout");

        let Checkpoint::Snapshot { hash, .. } = &after else {
            panic!("{after:?}");
        };
        assert_eq!(
            after,
            Checkpoint::Snapshot {
                hash: hash.clone(),
                parent: Some(before.clone()),
                files: Some(1),
                additions: Some(1),
                deletions: Some(0),
            }
        );
        assert_eq!(
            git(main, &["ls-tree", "-r", "--name-only", &before]).await,
            "a.txt\nb.txt\nnew.txt"
        );
        for (name, commit) in [("0-before", &before), ("0-after", hash)] {
            let name = format!("refs/gitdesktop/checkpoints/s1/{name}");
            assert_eq!(&git(main, &["rev-parse", &name]).await, commit);
        }
        let format = "--format=%an <%ae> %s";
        assert_eq!(
            git(main, &["log", "-1", format, &before]).await,
            "GitDesktop <checkpoints@gitdesktop.invalid> GitDesktop checkpoint s1 0 before"
        );
    }

    /// The merge is the user's, whoever takes its markers out.
    #[tokio::test]
    async fn a_snapshot_leaves_the_users_merge_as_it_is() {
        let (repo, _, _) = diverged().await;
        let (main, dir) = (&repo.main, repo.session_dir());
        write_both(main, "mine\n");
        git(main, &["commit", "-qam", "mine"]).await;
        stops(main, &["merge", "side"]).await;
        let own = Path::new(main).join(".git");
        let look = || {
            let read = |name: &str| std::fs::read(own.join(name)).unwrap();
            ["index", "MERGE_HEAD", "MERGE_MSG", "HEAD"].map(read)
        };
        let earlier = look();

        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        write(main, "a.txt", "both\n");
        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        assert!(look() == earlier, "the snapshot touched the merge");
        let unmerged = git(main, &["ls-files", "--unmerged"]).await;
        assert_eq!(unmerged.lines().count(), 6, "{unmerged}");
        let Checkpoint::Snapshot { hash, files, .. } = after else {
            panic!("{after:?}");
        };
        assert_eq!(files, Some(1));
        let was = git(main, &["show", &format!("{before}:a.txt")]).await;
        assert!(was.starts_with("<<<<<<<"), "{was}");
        assert_eq!(git(main, &["show", &format!("{hash}:a.txt")]).await, "both");
    }

    #[tokio::test]
    async fn a_turn_that_changed_nothing_stores_nothing() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        write(&repo.main, "new.txt", "the user's\n");
        let before = before_snapshot(turn(&repo, &dir, 3, None)).await.unwrap();
        let after = after_snapshot(turn(&repo, &dir, 3, Some(&before)), Some(&before)).await;
        assert_eq!(after, no_changes());
        let refs = git(&repo.main, &["for-each-ref", "refs/gitdesktop/"]).await;
        assert_eq!(refs.lines().count(), 1, "{refs}");
    }

    #[tokio::test]
    async fn an_after_without_its_before_has_no_counts() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let after = after_snapshot(turn(&repo, &dir, 0, None), None).await;
        assert!(
            matches!(
                &after,
                Checkpoint::Snapshot {
                    parent: None,
                    files: None,
                    additions: None,
                    deletions: None,
                    ..
                }
            ),
            "{after:?}"
        );
    }

    #[tokio::test]
    async fn a_repository_without_a_commit_can_be_snapshotted() {
        let repo = Repo::unborn().await;
        let dir = repo.session_dir();
        write(&repo.main, "a.txt", "one\n");
        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        std::fs::remove_file(Path::new(&repo.main).join("a.txt")).unwrap();
        write(&repo.main, "b.txt", "two\n");
        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        let Checkpoint::Snapshot { hash, files, .. } = &after else {
            panic!("{after:?}");
        };
        assert_eq!(*files, Some(2));
        assert_eq!(
            git(&repo.main, &["rev-parse", &format!("{hash}^@")]).await,
            "",
            "it is a root commit"
        );
        assert_eq!(
            git(&repo.main, &["ls-tree", "--name-only", hash]).await,
            "b.txt"
        );
        assert!(
            !Path::new(&repo.main).join(".git").join("index").exists(),
            "the user's index still doesn't exist"
        );
        assert!(unborn_head(&repo.main).await.unwrap());
    }

    #[tokio::test]
    async fn an_ignored_file_is_in_no_snapshot() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        write(&repo.main, ".gitignore", "secret\n");
        write(&repo.main, "secret", "x\n");
        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        assert_eq!(
            git(&repo.main, &["ls-tree", "--name-only", &before]).await,
            ".gitignore\na.txt\nb.txt"
        );
    }

    #[tokio::test]
    async fn a_failing_required_filter_fails_the_snapshot() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        git(&repo.main, &["config", "filter.broken.clean", "false"]).await;
        git(&repo.main, &["config", "filter.broken.required", "true"]).await;
        write(&repo.main, ".gitattributes", "*.dat filter=broken\n");
        write(&repo.main, "x.dat", "x\n");

        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        assert!(refusal(&after).contains("x.dat"), "{after:?}");
        let note = before_snapshot(turn(&repo, &dir, 1, Some(&before)))
            .await
            .expect_err("the next turn's before fails too");
        assert_eq!(note.code, "snapshotFailed");
        assert!(note.text.contains("x.dat"), "{}", note.text);
    }

    /// The user switches to a branch without a file, between two turns.
    #[tokio::test]
    async fn a_head_that_moved_seeds_the_index_again() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let first = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        write(&repo.main, ".gitignore", "b.txt\n");
        git(&repo.main, &["rm", "-q", "--cached", "b.txt"]).await;
        git(&repo.main, &["add", ".gitignore"]).await;
        git(&repo.main, &["commit", "-qm", "stop tracking b"]).await;

        let second = before_snapshot(turn(&repo, &dir, 1, Some(&first)))
            .await
            .unwrap();
        assert_eq!(
            git(&repo.main, &["ls-tree", "--name-only", &second]).await,
            ".gitignore\na.txt",
            "an index seeded from the old HEAD still tracks b.txt"
        );
        let head = git(&repo.main, &["rev-parse", "HEAD"]).await;
        let parent = git(&repo.main, &["rev-parse", &format!("{second}^@")]).await;
        assert_eq!(parent, head);
    }

    #[tokio::test]
    async fn a_killed_snapshots_lock_and_a_split_index_dont_stop_the_next_one() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        git(&repo.main, &["config", "core.splitIndex", "true"]).await;
        std::fs::write(dir.join(SNAPSHOT_INDEX_LOCK), "").unwrap();
        before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        let shared: Vec<_> = std::fs::read_dir(Path::new(&repo.main).join(".git"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("sharedindex"))
            .collect();
        assert!(shared.is_empty(), "left in the repository: {shared:?}");
    }

    #[tokio::test]
    async fn deleting_a_sessions_refs_leaves_a_longer_ids_alone() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        for session in ["ab", "abc"] {
            for index in [0, 1] {
                let turn = SnapshotTurn {
                    session,
                    ..turn(&repo, &dir, index, None)
                };
                before_snapshot(turn).await.unwrap();
            }
        }
        delete_session_refs(&repo.main, "ab").await.unwrap();
        let listing = ["for-each-ref", "--format=%(refname)", "refs/gitdesktop/"];
        assert_eq!(
            git(&repo.main, &listing).await,
            "refs/gitdesktop/checkpoints/abc/0-before\nrefs/gitdesktop/checkpoints/abc/1-before"
        );
        delete_session_refs(&repo.main, "ab").await.unwrap();
        assert!(delete_session_refs(&repo.main, "").await.is_err());
        assert!(delete_session_refs(&repo.main, "../heads").await.is_err());
    }

    async fn restore(worktree: &str, to: &str) -> AppResult<()> {
        let state = AppState::default();
        let of = Logged::plain(worktree, BRANCH, "s1", to);
        restore_worktree(&state, &of, 3, to).await.map(|_| ())
    }

    fn read(folder: &str, name: &str) -> Option<String> {
        std::fs::read_to_string(Path::new(folder).join(name)).ok()
    }

    const REPLACED: [&str; 3] = [
        "for-each-ref",
        "--format=%(objectname)",
        "refs/gitdesktop/checkpoints/s1/",
    ];

    #[tokio::test]
    async fn going_back_restores_the_files_and_keeps_what_was_there() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        write(&path, "a.txt", "two\n");
        write(&path, "made.txt", "by the turn\n");
        commit(&path, &base).await;
        write(&path, "a.txt", "the user's own\n");
        write(&path, "notes.txt", "new\n");
        // Neither may see this, and neither may stop it.
        repo.hook(
            &["pre-commit", "reference-transaction", "post-index-change"],
            "touch \"$(git rev-parse --git-common-dir)/hooked\"; exit 1",
        );

        restore(&path, &base).await.unwrap();
        assert_eq!(read(&path, "a.txt").as_deref(), Some("one\n"));
        assert_eq!(read(&path, "made.txt"), None);
        assert_eq!(read(&path, "notes.txt"), None);
        assert_eq!(git(&path, &["rev-parse", BRANCH]).await, base);
        assert_eq!(git(&path, &["status", "--porcelain"]).await, "");
        assert!(!Path::new(&repo.main).join(".git/hooked").exists());

        let kept = git(&repo.main, &REPLACED).await;
        for (file, text) in [("a.txt", "the user's own"), ("notes.txt", "new")] {
            let shown = git(&repo.main, &["show", &format!("{kept}:{file}")]).await;
            assert_eq!(shown, text);
        }
        delete_session_refs(&repo.main, "s1").await.unwrap();
        assert_eq!(git(&repo.main, &REPLACED).await, "");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn going_back_passes_over_what_git_cant_take() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        write(&path, "a.txt", "two\n");
        commit(&path, &base).await;
        let odd = std::fs::canonicalize(&path).unwrap().join("aux.txt");
        std::fs::write(&odd, "mine\n").unwrap();
        restore(&path, &base).await.unwrap();
        assert_eq!(read(&path, "a.txt").as_deref(), Some("one\n"));
        assert_eq!(std::fs::read_to_string(odd).unwrap(), "mine\n");
    }

    /// Staging its files would end the conflicts, and the next turn would commit the markers.
    #[tokio::test]
    async fn going_back_leaves_a_merge_alone() {
        let (_repo, wt, known) = diverged().await;
        stops(&wt, &["merge", "side"]).await;
        let staged = async || git(&wt, &["ls-files", "--stage"]).await;
        let earlier = staged().await;
        let error = restore(&wt, &known).await.unwrap_err().to_string();
        assert_eq!(
            error,
            "This session's folder has conflicts in 2 files, so its files stay as they are. Ask the agent to finish, or resolve them yourself, then go back."
        );
        assert_eq!(staged().await, earlier);
        assert!(read(&wt, "a.txt").unwrap().starts_with("<<<<<<<"));

        write_both(&wt, "both\n");
        git(&wt, &["add", "-A"]).await;
        let error = restore(&wt, &known).await.unwrap_err().to_string();
        assert!(error.contains("in the middle of a merge"), "{error}");
        assert_eq!(read(&wt, "a.txt").as_deref(), Some("both\n"));

        git(&wt, &["merge", "--abort"]).await;
        restore(&wt, &format!("{known}~1")).await.unwrap();
        assert_eq!(read(&wt, "a.txt").as_deref(), Some("one\n"));
    }

    #[tokio::test]
    async fn going_back_to_where_the_folder_is_changes_nothing() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        restore(&path, &base).await.unwrap();
        assert_eq!(git(&path, &["rev-parse", "HEAD"]).await, base);
        assert_eq!(git(&repo.main, &REPLACED).await, base);
    }

    #[tokio::test]
    async fn an_ignored_file_in_the_way_stops_going_back() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        git(&path, &["rm", "-q", "b.txt"]).await;
        write(&path, ".gitignore", "b.txt\n");
        let taken = commit(&path, &base).await;
        let Checkpoint::Commit { hash, .. } = taken.checkpoint else {
            panic!("{taken:?}");
        };
        write(&path, "b.txt", "secrets\n");
        write(&path, "a.txt", "edited\n");
        let error = restore(&path, &base).await.unwrap_err();
        assert!(error.to_string().contains("b.txt, which git ignores"));
        assert_eq!(read(&path, "b.txt").as_deref(), Some("secrets\n"));
        assert_eq!(read(&path, "a.txt").as_deref(), Some("edited\n"));
        assert_eq!(git(&path, &["rev-parse", "HEAD"]).await, hash);
    }

    #[tokio::test]
    async fn a_refusal_to_go_back_leaves_what_is_staged() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        git(&path, &["rm", "-q", "b.txt"]).await;
        write(&path, ".gitignore", "b.txt\n");
        commit(&path, &base).await;
        write(&path, "b.txt", "secrets\n");
        write(&path, "a.txt", "staged\n");
        git(&path, &["add", "a.txt"]).await;
        write(&path, "a.txt", "edited\n");
        write(&path, "new.txt", "new\n");
        let admin = resolve_git_admin_dir(Path::new(&path)).unwrap();
        let names = || {
            let names = std::fs::read_dir(&admin).unwrap();
            let names = names.map(|one| one.unwrap().file_name().into_string().unwrap());
            let mut names: Vec<_> = names.collect();
            names.sort();
            names
        };
        let index = || std::fs::read(admin.join("index")).unwrap();
        let (staged, before) = (index(), names());
        assert!(restore(&path, &base).await.is_err());
        assert!(index() == staged);
        assert_eq!(git(&path, &["show", ":a.txt"]).await, "staged");
        assert_eq!(names(), before);

        // Another git's lock stays that git's.
        std::fs::write(admin.join("index.lock"), "").unwrap();
        let error = restore(&path, &base).await.unwrap_err().to_string();
        assert!(error.contains("Another Git command"), "{error}");
        assert!(index() == staged && admin.join("index.lock").exists());
        std::fs::remove_file(admin.join("index.lock")).unwrap();

        // Git itself refuses, after every look.
        std::fs::remove_file(Path::new(&path).join("b.txt")).unwrap();
        git(&path, &["config", "filter.broken.smudge", "false"]).await;
        git(&path, &["config", "filter.broken.required", "true"]).await;
        let info = Path::new(&repo.main).join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "b.txt filter=broken\n").unwrap();
        let error = restore(&path, &base).await.unwrap_err().to_string();
        assert!(error.contains("the files are as they were"), "{error}");
        assert!(index() == staged);
        assert_eq!(names(), before);
        assert_eq!(read(&path, "a.txt").as_deref(), Some("edited\n"));
        assert_eq!(read(&path, "b.txt"), None);
        assert_eq!(read(&path, "new.txt").as_deref(), Some("new\n"));
        std::fs::remove_file(info.join("attributes")).unwrap();

        restore(&path, &base).await.unwrap();
        assert_eq!(names(), before);
        assert_eq!(git(&path, &["status", "--porcelain"]).await, "");
        assert_eq!(read(&path, "a.txt").as_deref(), Some("one\n"));
    }

    /// Git deletes the old file before it knows that it can't write the new one.
    #[tokio::test]
    async fn going_back_says_what_a_failed_move_left() {
        // Only the text that is gone back to can't be written, or none can.
        for (smudge, is_undone) in [("grep -v one", true), ("false", false)] {
            let repo = Repo::new().await;
            let (path, base) = repo.worktree().await;
            write(&path, "b.txt", "two\n");
            write(&path, "new.txt", "new\n");
            for (key, value) in [("clean", "cat"), ("smudge", smudge), ("required", "true")] {
                let key = format!("filter.broken.{key}");
                git(&path, &["config", &key, value]).await;
            }
            let info = Path::new(&repo.main).join(".git/info");
            std::fs::create_dir_all(&info).unwrap();
            std::fs::write(info.join("attributes"), "b.txt filter=broken\n").unwrap();
            let error = restore(&path, &base).await.unwrap_err().to_string();
            assert_eq!(git(&path, &["rev-parse", "HEAD"]).await, base);
            let kept = git(&repo.main, &REPLACED).await;
            if is_undone {
                assert!(error.contains("the files are as they were"), "{error}");
                assert_eq!(read(&path, "b.txt").as_deref(), Some("two\n"));
                assert_eq!(read(&path, "new.txt").as_deref(), Some("new\n"));
            } else {
                assert!(
                    error.contains("not every file could be put back"),
                    "{error}"
                );
                assert!(error.contains(&kept[..12]), "{error}");
                assert_eq!(git(&path, &["show", &format!("{kept}:b.txt")]).await, "two");
            }
        }
    }

    /// It guards the line ends alone: the index says which files hold a CRLF that git leaves as it
    /// is. What is staged is the test's above.
    #[tokio::test]
    async fn going_back_keeps_the_tree_that_an_add_makes() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        write(&path, "crlf.txt", "one\r\ntwo\r\n");
        git(&path, &["-c", "core.autocrlf=false", "add", "-A"]).await;
        git(&path, &["commit", "-qm", "both"]).await;
        git(&path, &["config", "core.autocrlf", "true"]).await;
        write(&path, "crlf.txt", "one\r\ntwo\r\nthree\r\n");
        restore(&path, &base).await.unwrap();
        let kept = git(&repo.main, &REPLACED).await;
        git(&path, &["checkout", "-q", "--detach", &format!("{kept}~1")]).await;
        write(&path, "crlf.txt", "one\r\ntwo\r\nthree\r\n");
        git(&path, &["add", "-A"]).await;
        let tree = git(&path, &["write-tree"]).await;
        let kept = git(&path, &["rev-parse", &format!("{kept}^{{tree}}")]).await;
        assert_eq!(kept, tree);
    }

    #[tokio::test]
    async fn a_folder_that_replaced_a_file_is_not_in_the_way() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        std::fs::remove_file(Path::new(&path).join("b.txt")).unwrap();
        std::fs::create_dir(Path::new(&path).join("b.txt")).unwrap();
        write(&path, "b.txt/inner", "x\n");
        commit(&path, &base).await;
        restore(&path, &base).await.unwrap();
        assert_eq!(read(&path, "b.txt").as_deref(), Some("one\n"));
    }

    #[tokio::test]
    async fn nothing_is_restored_on_another_branch() {
        let repo = Repo::new().await;
        let (path, base) = repo.worktree().await;
        git(&path, &["checkout", "-q", "-b", "elsewhere"]).await;
        write(&path, "a.txt", "edited\n");
        let error = restore(&path, &base).await.unwrap_err();
        assert!(error.to_string().contains(BRANCH));
        assert_eq!(read(&path, "a.txt").as_deref(), Some("edited\n"));
        assert_eq!(git(&path, &["status", "--porcelain"]).await, "M a.txt");
    }

    #[tokio::test]
    async fn a_copied_session_keeps_the_states_it_shows() {
        let repo = Repo::new().await;
        let dir = repo.session_dir();
        let before = before_snapshot(turn(&repo, &dir, 0, None)).await.unwrap();
        write(&repo.main, "a.txt", "two\n");
        let after = after_snapshot(turn(&repo, &dir, 0, Some(&before)), Some(&before)).await;
        let gone = "0".repeat(39) + "1";
        let turn = |index: u32, before: &str, checkpoint: serde_json::Value| -> Turn {
            serde_json::from_value(serde_json::json!({
                "id": format!("t{index}"), "index": index, "trigger": "user",
                "prompt": { "text": "p", "attachments": [], "comments": [], "context": [] },
                "agent": "claude", "model": "", "effort": "", "access": "edit",
                "permission": "askAll", "items": [], "before": before, "checkpoint": checkpoint,
            }))
            .unwrap()
        };
        let nothing = serde_json::json!({ "type": "none", "reason": "noChanges" });
        let turns = [
            turn(0, &before, serde_json::to_value(&after).unwrap()),
            turn(1, &gone, nothing),
        ];
        keep_states(&repo.main, "copy", &turns).await.unwrap();
        delete_session_refs(&repo.main, "s1").await.unwrap();
        let listing = ["for-each-ref", "--format=%(refname)", "refs/gitdesktop/"];
        assert_eq!(
            git(&repo.main, &listing).await,
            "refs/gitdesktop/checkpoints/copy/0-after\nrefs/gitdesktop/checkpoints/copy/0-before"
        );
        assert!(keep_states(&repo.main, "../x", &turns).await.is_err());

        // A file where the refs would go: git has the states and can't write their names.
        let refs = Path::new(&repo.main).join(".git/refs/gitdesktop/checkpoints");
        std::fs::write(refs.join("other"), "").unwrap();
        assert!(keep_states(&repo.main, "other", &turns).await.is_err());
        keep_states(&repo.main, "other", &turns[1..]).await.unwrap();
        let no_repository = dir.to_string_lossy();
        assert!(keep_states(&no_repository, "copy", &turns).await.is_err());
    }
}
