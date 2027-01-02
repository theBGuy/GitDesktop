//! An agent session's branch: which one it is, whether its commits may become one, and the words
//! of that commit.

use super::*;
use crate::git::worktree::{change_hidden_refs, end_of_note, hidden_ref, is_staged};
use crate::live::names::cant_be_a_branch;
use crate::sessions::validate_id;
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

/// Where a session's branch and its folder are.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SessionAt<'a> {
    pub(crate) repo_path: &'a str,
    /// Where its folder is, or was.
    pub(crate) path: &'a str,
    /// The same, only for a whole folder, of a session that isn't kept.
    pub(crate) folder: Option<&'a str>,
    pub(crate) branch: &'a str,
    /// The commit the session began at.
    pub(crate) base: &'a str,
    pub(crate) session: &'a str,
}

fn session_key(name: &str) -> String {
    format!("branch.{name}.gitdesktopSession")
}

/// Marks `name` as the branch of `session`. git takes the mark along in every rename, a
/// terminal's too, and deletes it with the branch.
pub(crate) async fn set_branch_session(
    repo_path: &str,
    name: &str,
    session: &str,
) -> AppResult<()> {
    with_config_write_lock(repo_path, |held| async move {
        set_branch_session_held(&held, repo_path, name, session).await
    })
    .await
}

/// [`set_branch_session`] for a caller that decides under the config-write mutex whether it may.
pub(super) async fn set_branch_session_held(
    held: &ConfigWriteHeld,
    repo_path: &str,
    name: &str,
    session: &str,
) -> AppResult<()> {
    validate_ref_name(name)?;
    validate_id(session)?;
    // A plain set writes nothing where a hand edit left two values.
    let args = ["config", "--replace-all", &session_key(name), session];
    let out = run_git_config_write_held(held, repo_path, &args, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => Ok(()),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// Takes the mark of `session` off `name`, and no other session's.
pub(crate) async fn clear_branch_session(
    repo_path: &str,
    name: &str,
    session: &str,
) -> AppResult<()> {
    validate_ref_name(name)?;
    validate_id(session)?;
    let is_its = format!("^{session}$");
    let args = ["config", "--unset-all", &session_key(name), &is_its];
    let out = run_git_config_write(repo_path, &args, DEFAULT_TIMEOUT).await?;
    match out.code {
        // 5 = there is no such mark.
        0 | 5 => Ok(()),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// The agent session that `name` is marked with.
pub(crate) async fn branch_session(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    Ok(read_branch_flags(repo_path).await?.session.remove(name))
}

/// The names GitDesktop itself gives the branch of a session. One that got its folder later has
/// another id than its folder.
pub(crate) fn names_of_ours(session: &str, path: &str) -> [Option<String>; 2] {
    let folder = Path::new(path).file_name();
    let folder = folder.map(|name| format!("gd/session/{}", name.to_string_lossy()));
    [Some(format!("gd/session/{session}")), folder]
}

/// What a look for a session's branch may do.
#[derive(Clone, Copy)]
pub(crate) enum Lookup<'a> {
    /// Nothing but look.
    Read,
    /// Also finish a rename that died half way and that the log knows of, which is the one that gives
    /// the branch its first name, and say what came of it. Only for whoever holds the session: between
    /// the log's word and git's rename there is nothing to finish yet. Of a rename that the log doesn't
    /// know, it ends a note that says nothing any more.
    Settle {
        state: &'a AppState,
        lock: FolderLock,
    },
}

/// The working-tree lock of the session's folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FolderLock {
    Take,
    /// The caller holds it.
    Held,
}

/// The hidden ref with the branch's last commit while a rename of ours runs: git deletes the old
/// name before it writes the new one, and a git that is killed in between leaves no branch.
const RENAMING: &str = "renaming";

/// Notes `tip`, the last commit of the session's branch `old`, right before that is renamed. An
/// older note ends first: it can be all that leads to its commit.
pub(super) async fn note_renaming(
    repo_path: &str,
    session: &str,
    old: &str,
    tip: &str,
) -> AppResult<()> {
    forget_renaming(repo_path, session, old).await?;
    let noted = hidden_ref(session, RENAMING)?;
    change_hidden_refs(repo_path, &format!("update {noted} {tip}\n")).await
}

/// Ends what was noted for a rename, now that `branch` is the session's. The commit keeps a ref of
/// its own where that branch doesn't have it, or nobody can tell.
pub(super) async fn forget_renaming(repo_path: &str, session: &str, branch: &str) -> AppResult<()> {
    let noted = hidden_ref(session, RENAMING)?;
    let Some(tip) = commit_at(repo_path, &noted).await? else {
        return Ok(());
    };
    let is_held = has_commit(repo_path, branch, &tip).await.unwrap_or(false);
    let changes = end_of_note(session, &noted, &tip, "renamed", is_held)?;
    change_hidden_refs(repo_path, &changes).await
}

/// Ends a note whose commit isn't on `branch`, the session's own: that one was made anew after a
/// rename that was cut off, or rewritten after one that wasn't, and git can't always tell which. A note
/// whose commit is on it stays, since a rename can be about to run.
async fn end_stale_note(at: &SessionAt<'_>, branch: &str) -> AppResult<()> {
    let noted = hidden_ref(at.session, RENAMING)?;
    match commit_at(at.repo_path, &noted).await? {
        Some(tip) if !has_commit(at.repo_path, branch, &tip).await? => {
            forget_renaming(at.repo_path, at.session, branch).await
        }
        _ => Ok(()),
    }
}

/// Whether there is a branch of this name and `commit` is on it.
async fn has_commit(repo_path: &str, branch: &str, commit: &str) -> AppResult<bool> {
    match exact_branch_tip(repo_path, branch).await? {
        Some(tip) => is_strict_ancestor(repo_path, commit, &tip).await,
        None => Ok(false),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Found {
    pub(crate) branch: String,
    /// The rename that was under way is over, one way or the other.
    pub(crate) settled_renaming: bool,
    /// The session whose mark that branch has, where it is another one. While that one is there the
    /// branch is none of this session's.
    pub(crate) marked_for: Option<String>,
}

/// Why no branch is known for the session's.
#[derive(Debug)]
pub(crate) enum Unfound {
    /// Doubt: it is the one on record then.
    Unsure(AppError),
    /// A rename was cut off and left none.
    CutOff(AppError),
}

impl From<AppError> for Unfound {
    fn from(error: AppError) -> Self {
        Self::Unsure(error)
    }
}

impl From<Unfound> for AppError {
    fn from(unfound: Unfound) -> Self {
        match unfound {
            Unfound::Unsure(error) | Unfound::CutOff(error) => error,
        }
    }
}

/// The branches there are, and the marks of sessions as git's settings have them.
struct Names<'a> {
    session: &'a str,
    branches: Vec<String>,
    /// Those on a name without a branch too.
    marks: HashMap<String, String>,
}

impl<'a> Names<'a> {
    async fn of(at: &SessionAt<'a>) -> AppResult<Self> {
        Ok(Self {
            session: at.session,
            branches: stored_branch_names(at.repo_path).await?,
            marks: read_branch_flags(at.repo_path).await?.session,
        })
    }

    fn found(&self, branch: String, settled_renaming: bool) -> Found {
        let of = self.session_of(&branch).filter(|of| *of != self.session);
        Found {
            marked_for: of.map(String::from),
            branch,
            settled_renaming,
        }
    }

    fn has(&self, name: &str) -> bool {
        self.branches.iter().any(|one| one == name)
    }

    /// The session whose branch this is. A mark on a name without one makes it nobody's.
    fn session_of(&self, name: &str) -> Option<&str> {
        let of = self.marks.get(name).filter(|_| self.has(name));
        of.map(String::as_str)
    }

    fn is_own(&self, name: &str) -> bool {
        self.session_of(name) == Some(self.session)
    }

    fn is_anothers(&self, name: &str) -> bool {
        self.session_of(name).is_some_and(|of| of != self.session)
    }
}

/// What became of a rename that the log still has for under way.
enum Renaming {
    /// The branch has the new name, and git did all of it.
    Done,
    /// Git died once the branch had the new name.
    HalfDone,
    /// Git died with no branch of the session's left. Its last commit.
    Lost(String),
    /// The name that was meant says nothing of the session's branch.
    Over,
}

/// Git renames in this order: the old branch goes, the new one comes, then the HEAD of the
/// folders, and the settings with the mark last (measured, git 2.51.1). So a mark left on the old
/// name tells a rename that died from all that a user can do, who takes it along or deletes it.
async fn came_of_renaming(at: &SessionAt<'_>, names: &Names<'_>, new: &str) -> AppResult<Renaming> {
    if names.has(at.branch) {
        // The log has the new name alone where nobody could write the mark.
        let lacks_mark = at.branch == new && names.session_of(new).is_none();
        return Ok(match lacks_mark {
            true => Renaming::HalfDone,
            false => Renaming::Over,
        });
    }
    let marked = names.marks.get(at.branch);
    let is_cut_off = marked.is_some_and(|of| of == at.session);
    if !is_cut_off {
        return Ok(match names.is_own(new) {
            true => Renaming::Done,
            false => Renaming::Over,
        });
    }
    let noted = commit_at(at.repo_path, &hidden_ref(at.session, RENAMING)?).await?;
    // Somebody can have made a branch of that name since.
    let is_its = match &noted {
        _ if names.is_own(new) => true,
        _ if !names.has(new) || names.is_anothers(new) => false,
        Some(tip) => has_commit(at.repo_path, new, tip).await?,
        None => true,
    };
    Ok(match noted {
        _ if is_its => Renaming::HalfDone,
        Some(tip) => Renaming::Lost(tip),
        None => Renaming::Over,
    })
}

/// The branch of a session, which can have another name than the log knows: a user renames it
/// where they like, and a rename of ours to `renaming_to` can have died before the log took it.
pub(crate) async fn find_session_branch(
    at: &SessionAt<'_>,
    renaming_to: Option<&str>,
    how: Lookup<'_>,
) -> Result<Found, Unfound> {
    let Some(new) = renaming_to else {
        return find_named(at, how).await;
    };
    let names = Names::of(at).await?;
    let mut is_over = matches!(how, Lookup::Settle { .. });
    let branch = match (came_of_renaming(at, &names, new).await?, how) {
        (Renaming::HalfDone, Lookup::Settle { state, lock }) => {
            // Without the mark the next look tries again.
            is_over = finish_rename(state, at, new, lock).await?;
            new.to_string()
        }
        (Renaming::HalfDone | Renaming::Done, _) => new.to_string(),
        (Renaming::Lost(tip), Lookup::Settle { .. }) => {
            // The mark and the HEAD of a folder still have that name. A branch of it that somebody
            // made meanwhile fails this.
            let old = branch_full_ref(at.branch)?;
            let noted = hidden_ref(at.session, RENAMING)?;
            let back = format!("create {old} {tip}\ndelete {noted} {tip}\n");
            change_hidden_refs(at.repo_path, &back).await?;
            at.branch.to_string()
        }
        (Renaming::Lost(_), Lookup::Read) => {
            let why = format!("A rename of {} isn't finished.", at.branch);
            return Err(Unfound::CutOff(AppError::Command(why)));
        }
        (Renaming::Over, _) => branch_by_mark(at, &names).await?,
    };
    if is_over {
        let _ = forget_renaming(at.repo_path, at.session, &branch).await;
    }
    Ok(names.found(branch, is_over))
}

/// The waits before further looks: a rename that runs this moment can look like one that was cut
/// off. Together they outlast the wait of one of ours for a lock of git's settings
/// (`CONFIG_LOCK_RETRY_DELAY`).
const LOOKS_AGAIN_AFTER: [Duration; 4] = [Duration::from_millis(250); 4];

/// [`find_session_branch`] where the log knows of no rename. One that the user began, and that was cut
/// off, is theirs to go on with: the log doesn't have its new name.
async fn find_named(at: &SessionAt<'_>, how: Lookup<'_>) -> Result<Found, Unfound> {
    let mut waits = LOOKS_AGAIN_AFTER.into_iter();
    loop {
        let names = Names::of(at).await?;
        let branch = branch_by_mark(at, &names).await?;
        let Some((name, tip)) = left_by_a_rename(at, &names, &branch).await? else {
            if matches!(how, Lookup::Settle { .. }) && names.is_own(&branch) {
                // The next look tries again.
                let _ = end_stale_note(at, &branch).await;
            }
            return Ok(names.found(branch, false));
        };
        let Some(wait) = waits.next() else {
            let new = new_name_of(at, &names, &name, &tip).await;
            let way = way_back(at.repo_path, &name, new.as_deref(), &tip);
            return Err(Unfound::CutOff(AppError::Command(format!(
                "A rename of this session's branch was cut off. Its commits are safe. To go on, {way}"
            ))));
        };
        #[cfg(test)]
        run_test_hook(&LOOK_AGAIN_HOOK).await;
        tokio::time::sleep(wait).await;
    }
}

/// The name that a rename of `old` had given the branch when it was cut off. `None` where there is no
/// such branch, or nobody can tell: others can stand at `tip`, its last commit, too.
async fn new_name_of(
    at: &SessionAt<'_>,
    names: &Names<'_>,
    old: &str,
    tip: &str,
) -> Option<String> {
    let is_new = async |name: &str| {
        names.has(name)
            && names.session_of(name).is_none()
            && was_renamed(at.repo_path, old, name).await.unwrap_or(false)
    };
    let on = match at.folder {
        Some(folder) => current_branch_name(folder).await.ok().flatten(),
        None => None,
    };
    if let Some(on) = on {
        // It can have commits since.
        let has_it = has_commit(at.repo_path, &on, tip).await.unwrap_or(false);
        if has_it && is_new(&on).await {
            return Some(on);
        }
    }
    let args = [
        "for-each-ref",
        "--format=%(refname)",
        "--points-at",
        tip,
        "refs/heads/",
    ];
    let there = run_git(Some(at.repo_path), &args, DEFAULT_TIMEOUT).await;
    let there = there.ok()?.stdout_lossy();
    let mut found = None;
    for name in there
        .lines()
        .filter_map(|name| name.strip_prefix("refs/heads/"))
    {
        if is_new(name).await && found.replace(name.to_string()).is_some() {
            return None;
        }
    }
    found
}

/// Whether git renamed the branch `old` to `new`, by what it writes into the new one's reflog. That is
/// there before the HEAD of a folder and the settings follow (measured, git 2.51.1).
async fn was_renamed(repo_path: &str, old: &str, new: &str) -> AppResult<bool> {
    let (from, to) = (branch_full_ref(old)?, branch_full_ref(new)?);
    let args = [
        "log",
        "-g",
        "--no-show-signature",
        "--encoding=UTF-8",
        "--format=%gs",
        &to,
        "--",
    ];
    let said = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    let words = format!("Branch: renamed {from} to {to}");
    Ok(said.stdout_lossy().lines().any(|line| line == words))
}

/// What gives the branch its name `old` again. From `new`, the one it has by now, git takes the HEAD of
/// the folder along, and one name can lie under the other. A command only for names that every shell
/// takes as they are: a pasted `$(…)` or `;` would run.
fn way_back(repo_path: &str, old: &str, new: Option<&str>, tip: &str) -> String {
    let is_plain = |name: &str| {
        let mut chars = name.chars();
        chars.all(|c| c.is_alphanumeric() || "/-_.+".contains(c))
    };
    let short: String = tip.chars().take(12).collect();
    match new {
        // Where the disk takes both for one name, git refuses `-m`, and `-M` too while the folder's HEAD
        // still has the old one (measured, git 2.51.1).
        Some(new) if is_case_only_rename(old, Some(new)) => {
            format!("rename the branch {new} to any other name, and then that one to {old}.")
        }
        Some(new) if is_plain(new) && is_plain(old) => {
            format!("run this in {repo_path}: git branch -m {new} {old}")
        }
        Some(new) => format!("rename the branch {new} back to {old}."),
        None if is_plain(old) => format!("run this in {repo_path}: git branch {old} {short}"),
        None => format!("make the branch {old} again at the commit {short}."),
    }
}

#[cfg(test)]
tokio::task_local! {
    /// Awaited in [`find_named`] each time before it looks again.
    static LOOK_AGAIN_HOOK: TestHook;
}

/// The name that the session's branch lost to a rename that was cut off, and its last commit:
/// settings move last, so the mark is still on that name. `None` where `found` has the mark.
async fn left_by_a_rename(
    at: &SessionAt<'_>,
    names: &Names<'_>,
    found: &str,
) -> AppResult<Option<(String, String)>> {
    if names.is_own(found) {
        return Ok(None);
    }
    let own = names.marks.iter().filter(|(_, of)| *of == at.session);
    let left = own.map(|(name, _)| name).filter(|name| !names.has(name));
    // The one on record, where that is one of several.
    let Some(name) = left.min_by_key(|name| (*name != at.branch, *name)) else {
        return Ok(None);
    };
    let noted = commit_at(at.repo_path, &hidden_ref(at.session, RENAMING)?).await?;
    Ok(noted.map(|tip| (name.clone(), tip)))
}

/// The branch of a session, whatever a rename of ours was to make of it.
async fn branch_by_mark(at: &SessionAt<'_>, names: &Names<'_>) -> AppResult<String> {
    let other = match at.folder {
        Some(folder) => {
            let on = current_branch_name(folder).await?;
            on.filter(|on| names.is_own(on) && !names.is_own(at.branch))
        }
        None => {
            let mut marked = names.branches.iter().filter(|name| names.is_own(name));
            match (marked.next(), marked.next()) {
                (Some(only), None) => Some(only.clone()),
                _ if names.has(at.branch) => None,
                // A power cut can keep the new name in the log and lose git's rename.
                _ => {
                    let ours = names_of_ours(at.session, at.path).into_iter().flatten();
                    let mut ours = ours.filter(|name| names.has(name) && !names.is_anothers(name));
                    ours.next()
                }
            }
        }
    };
    Ok(other.unwrap_or_else(|| at.branch.to_string()))
}

/// Does what a `branch -m` that died once it had moved the ref left undone: the HEAD of the
/// session's folder, and the branch's settings with the mark. Whether that one is there now.
async fn finish_rename(
    state: &AppState,
    at: &SessionAt<'_>,
    new: &str,
    lock: FolderLock,
) -> AppResult<bool> {
    if let Some(folder) = at.folder {
        let domain = state.working_tree_lock(folder).await;
        let _guard = match lock {
            FolderLock::Take => {
                Some(acquire_repo_lock_unbounded(&domain, "an agent session").await)
            }
            FolderLock::Held => None,
        };
        if current_branch_name(folder).await?.as_deref() == Some(at.branch) {
            let to = branch_full_ref(new)?;
            let args = ["symbolic-ref", "HEAD", &to];
            run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?;
        }
    }
    let marks = read_branch_flags(at.repo_path).await?.session;
    let is_own = |name: &str| marks.get(name).is_some_and(|of| of == at.session);
    if is_own(new) {
        return Ok(true);
    }
    let [old_section, new_section] = [at.branch, new].map(|name| format!("branch.{name}"));
    let moved = at.branch != new
        && with_config_write_lock(at.repo_path, |held| async move {
            let moving = ["config", "--rename-section", &old_section, &new_section];
            repair_branch_section(&held, at.repo_path, &moving).await
        })
        .await;
    if moved && is_own(at.branch) {
        return Ok(true);
    }
    let marked = set_branch_session(at.repo_path, new, at.session).await;
    if marked.is_ok() && at.branch != new {
        let _ = clear_branch_session(at.repo_path, at.branch, at.session).await;
    }
    Ok(marked.is_ok())
}

/// Moves a session's branch that no folder has open from `from` to `to`. One that is a symbolic
/// ref becomes a branch of its own: the one it names is somebody else's, and `worktree list` shows
/// a folder on that one alone.
pub(crate) async fn move_session_branch(at: &SessionAt<'_>, from: &str, to: &str) -> AppResult<()> {
    let branch = branch_full_ref(at.branch)?;
    let why = format!("reset: moving to {to}");
    let args = ["update-ref", "--no-deref", "-m", &why, &branch, to, from];
    run_git(Some(at.repo_path), &args, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Why a session's commits stay as they are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoJoin {
    /// There is none, or together they change nothing.
    Nothing,
    /// Somebody else has some of them, or could.
    Shared,
    Unknown,
}

impl NoJoin {
    pub(crate) fn refusal(self) -> AppError {
        let why = match self {
            Self::Nothing => "This session has no commits of its own to make one of.",
            Self::Shared => "These commits stay as they are, since some of them are on a remote already or came from another branch.",
            Self::Unknown => "GitDesktop couldn't read this session's commits, so they stay as they are. Try again.",
        };
        AppError::Command(why.into())
    }
}

/// What a join of a session's commits would start from.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct JoinFacts {
    /// The branch's last commit; empty when it couldn't be read.
    pub(crate) tip: String,
    /// The last commit that stays as it is: the session's base, or the remote's tip.
    pub(crate) from: String,
    /// The commits after `from`.
    pub(crate) count: u32,
    /// Those after the session's base.
    pub(crate) all: u32,
    pub(crate) can_join: bool,
    /// `None` exactly when they can be joined.
    pub(crate) why_not: Option<NoJoin>,
}

impl JoinFacts {
    /// Of a session whose branch nobody can read, which begins at `base`.
    pub(crate) fn unknown(base: &str) -> Self {
        Self {
            tip: String::new(),
            from: base.to_string(),
            count: 0,
            all: 0,
            can_join: false,
            why_not: Some(NoJoin::Unknown),
        }
    }
}

/// Whether a session's commits may become one, which rewrites them: only those after what its
/// upstream has, and only while no other branch, tag or remote has any of these. The hidden branches
/// of sessions don't count. A read that fails is a no.
pub(crate) async fn join_facts(at: &SessionAt<'_>) -> JoinFacts {
    join_facts_from(at, None).await
}

/// [`join_facts`] of a branch whose last commit will be `tip` again, once a join of its commits
/// that was cut off is undone.
pub(crate) async fn join_facts_from(at: &SessionAt<'_>, tip: Option<String>) -> JoinFacts {
    let mut facts = JoinFacts {
        tip: tip.unwrap_or_default(),
        ..JoinFacts::unknown(at.base)
    };
    let read = why_not(at, &mut facts).await;
    facts.why_not = read.unwrap_or(Some(NoJoin::Unknown));
    facts.can_join = facts.why_not.is_none();
    facts
}

async fn why_not(at: &SessionAt<'_>, facts: &mut JoinFacts) -> AppResult<Option<NoJoin>> {
    validate_ref_name(at.branch)?;
    let folder = at.folder.unwrap_or(at.repo_path);
    let tip = match at.folder {
        _ if !facts.tip.is_empty() => Some(facts.tip.clone()),
        Some(folder) => commit_at(folder, "HEAD").await?,
        None => exact_branch_tip(at.repo_path, at.branch).await?,
    };
    let Some(tip) = tip else {
        return Ok(Some(NoJoin::Unknown));
    };
    facts.tip.clone_from(&tip);
    let Some(from) = commit_at(folder, at.base).await? else {
        return Ok(Some(NoJoin::Unknown));
    };
    let all = format!("{from}..{tip}");
    facts.all = count(folder, &["rev-list", "--count", &all, "--"]).await?;
    facts.from = from;
    let upstream = upstream_of(folder, at.branch).await?;
    if let Upstream::Remote(theirs) = &upstream {
        // What the remote has of the session stays, and the join begins after it.
        if is_strict_ancestor(folder, &facts.from, theirs).await?
            && is_strict_ancestor(folder, theirs, &tip).await?
        {
            facts.from.clone_from(theirs);
        }
    }
    let range = format!("{}..{tip}", facts.from);
    facts.count = count(folder, &["rev-list", "--count", &range, "--"]).await?;
    let Some(folder) = at.folder else {
        return Ok(Some(NoJoin::Unknown));
    };
    if current_branch_name(folder).await?.as_deref() != Some(at.branch) {
        return Ok(Some(NoJoin::Unknown));
    }
    if facts.count == 0 {
        return Ok(Some(NoJoin::Nothing));
    }
    let is_shared = matches!(upstream, Upstream::Unresolved)
        || !is_strict_ancestor(folder, &facts.from, &tip).await?
        || own_commits(folder, &range, at.branch).await? != facts.count;
    if is_shared {
        return Ok(Some(NoJoin::Shared));
    }
    // What the commit would hold is what is staged, and git refuses an empty one.
    let is_empty = is_staged(folder, &facts.from).await?;
    Ok(is_empty.then_some(NoJoin::Nothing))
}

/// The commits in `range` that only `branch` or a session's hidden branch has, merges left out:
/// one brings commits of somebody else's along.
async fn own_commits(folder: &str, range: &str, branch: &str) -> AppResult<u32> {
    // An `--exclude` holds for the next of these options alone, so tags of the same name count.
    let own = format!("--exclude={branch}");
    let args = [
        "rev-list",
        "--count",
        "--no-merges",
        range,
        "--not",
        &own,
        "--exclude=gd/session/*",
        "--branches",
        "--remotes",
        "--tags",
        "--",
    ];
    count(folder, &args).await
}

async fn count(folder: &str, args: &[&str]) -> AppResult<u32> {
    let out = run_git(Some(folder), args, DEFAULT_TIMEOUT).await?;
    let said = out.stdout_lossy();
    said.trim()
        .parse()
        .map_err(|_| AppError::Command(format!("git counted commits as {said:?}")))
}

/// What a branch's upstream says of its commits.
enum Upstream {
    /// There is none, or it is another ref of this repository.
    Silent,
    /// The last commit the remote is known to have.
    Remote(String),
    /// Configured, but nothing here says what the remote has.
    Unresolved,
}

async fn upstream_of(folder: &str, branch: &str) -> AppResult<Upstream> {
    let theirs = format!("branch.{branch}.merge");
    let is_set = answer(folder, &["config", "--get", &theirs])
        .await?
        .is_some();
    if !is_set {
        return Ok(Upstream::Silent);
    }
    let remote = format!("branch.{branch}.remote");
    let remote = answer(folder, &["config", "--get", &remote]).await?;
    if remote.as_deref() == Some(".") {
        return Ok(Upstream::Silent);
    }
    // The bare name: git takes no full ref in front of `@{upstream}`.
    let upstream = format!("{branch}@{{upstream}}");
    let Some(theirs) = commit_at(folder, &upstream).await? else {
        return Ok(Upstream::Unresolved);
    };
    let full = answer(folder, &["rev-parse", "--symbolic-full-name", &upstream]).await?;
    let is_remote = full.is_some_and(|full| full.starts_with("refs/remotes/"));
    Ok(match is_remote {
        true => Upstream::Remote(theirs),
        // A fetch can put them elsewhere, as in a mirror, where nothing else counts them.
        false => Upstream::Unresolved,
    })
}

/// The full id of the commit `rev` names, `None` when it names none.
pub(crate) async fn commit_at(folder: &str, rev: &str) -> AppResult<Option<String>> {
    let commit = format!("{rev}^{{commit}}");
    let args = [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        &commit,
    ];
    answer(folder, &args).await
}

/// What git said, `None` for its silent exit 1: there is no such thing.
async fn answer(folder: &str, args: &[&str]) -> AppResult<Option<String>> {
    let out = run_git_raw(Some(folder), args, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => Ok(Some(out.stdout_lossy().trim_end().to_string())),
        1 if out.stdout.is_empty() => Ok(None),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// The most a commit message may take of a command line, which Windows ends at 32,767 characters:
/// the rest is for the program's path and the options in front.
const MESSAGE_BUDGET_BYTES: usize = 24_000;

/// The message of a commit with this title and description, exactly as git keeps it.
pub(crate) fn cleaned_message(title: &str, description: &str) -> AppResult<String> {
    let refused = |why: &str| Err(AppError::Command(why.into()));
    if title.trim().is_empty() {
        return refused("A commit needs a title.");
    }
    if title.contains(['\r', '\n']) {
        return refused("A commit's title is one line.");
    }
    let message = cleaned(&format!("{title}\n\n{description}"));
    // As the command line spells it: a quote or a backslash takes two, and the whole is quoted.
    let doubled = message.bytes().filter(|b| matches!(b, b'"' | b'\\'));
    if message.len() + doubled.count() + 3 > MESSAGE_BUDGET_BYTES {
        return refused("This commit message is too long. Shorten the description.");
    }
    Ok(message)
}

/// `text` as git's `commit.cleanup=whitespace` leaves it, without the last line end. Git counts
/// only these blanks, and a line that begins with `#` stays.
fn cleaned(text: &str) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        let line = line.trim_end_matches([' ', '\t']);
        if !line.is_empty() || lines.last().is_some_and(|last| !last.is_empty()) {
            lines.push(line);
        }
    }
    if lines.last().is_some_and(|last| last.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

/// Whether `commit` has the words of `message`, a cleaned one.
pub(crate) async fn has_message(folder: &str, commit: &str, message: &str) -> AppResult<bool> {
    let has = message_of(folder, commit).await?;
    Ok(has.as_deref() == Some(message))
}

/// A commit's message, cleaned. `None` = it isn't UTF-8.
pub(crate) async fn message_of(folder: &str, commit: &str) -> AppResult<Option<String>> {
    let args = [
        "log",
        "-1",
        "--no-show-signature",
        "--encoding=UTF-8",
        "--format=%B",
        commit,
        "--",
    ];
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?;
    Ok(std::str::from_utf8(&out.stdout).ok().map(cleaned))
}

/// The title and the description of a cleaned message. A second line that stands right under the
/// first begins the description, though git counts it to the title.
pub(crate) fn split_message(text: &str) -> (String, String) {
    let (title, rest) = text.split_once('\n').unwrap_or((text, ""));
    (title.to_string(), rest.trim_start_matches('\n').to_string())
}

/// What keeps a branch from getting a name.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum InTheWay {
    /// Git has no branch of such a name.
    Invalid,
    /// Git makes a file of this name for it, and Windows can't.
    NoFile,
    Exists,
    /// The whole refusal: another branch has it, or a folder of it, in other letters, which this
    /// disk can't keep apart.
    Twin(String),
    /// A branch whose name would be a folder of this one's, or the other way round.
    Folder(String),
}

/// What keeps `new` from being the name of the branch `old`.
pub(crate) async fn name_in_the_way(
    repo_path: &str,
    new: &str,
    old: &str,
) -> AppResult<Option<InTheWay>> {
    let args = ["check-ref-format", "--branch", new];
    let verdict = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    if verdict.code != 0 {
        return Ok(Some(InTheWay::Invalid));
    }
    if cant_be_a_branch(new) && has_a_file_per_branch(repo_path).await {
        return Ok(Some(InTheWay::NoFile));
    }
    let names = stored_branch_names(repo_path).await?;
    if names.iter().any(|name| name == new) {
        return Ok(Some(InTheWay::Exists));
    }
    match refuse_new_name_twin(repo_path, new, Some(old)).await {
        Err(AppError::Command(why)) => return Ok(Some(InTheWay::Twin(why))),
        looked => looked?,
    }
    let is_within = |one: &str, of: &str| {
        let rest = one.strip_prefix(of);
        rest.is_some_and(|rest| rest.starts_with('/'))
    };
    // The branch itself leaves its place first. A hidden one counts all the same: the next session's
    // goes where it was.
    let is_hidden = is_session_branch_name(old);
    let others = names.into_iter().filter(|name| is_hidden || name != old);
    let others: Vec<String> = others.collect();
    let other = others
        .iter()
        .find(|name| is_within(name, new) || is_within(new, name));
    if let Some(other) = other {
        return Ok(Some(InTheWay::Folder(other.clone())));
    }
    match in_other_letters(new, &others) {
        Some(found) if refs_can_alias(repo_path).await => Ok(Some(found)),
        _ => Ok(None),
    }
}

/// What is in the way of `new` where `feat/` and `Feat/` are one folder: git would put the branch
/// into the one that is there and list it under that name alone.
fn in_other_letters(new: &str, others: &[String]) -> Option<InTheWay> {
    let typed: Vec<&str> = new.split('/').collect();
    let mut shared = Vec::new();
    for other in others {
        let there: Vec<&str> = other.split('/').collect();
        let pairs = typed.iter().zip(&there);
        let same = pairs.take_while(|(a, b)| eq_ignoring_case(a, b)).count();
        if same == typed.len().min(there.len()) {
            return Some(InTheWay::Folder(other.clone()));
        }
        if same > shared.len() && typed[..same] != there[..same] {
            shared = there[..same].to_vec();
        }
    }
    let (folder, leaf) = typed.split_at(shared.len());
    let (there, folder, leaf) = (shared.join("/"), folder.join("/"), leaf.join("/"));
    (!there.is_empty()).then(|| {
        InTheWay::Twin(format!(
            "Branches here are under {there}/, and this disk can't keep {folder}/ apart from that. Use {there}/{leaf}."
        ))
    })
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::super::tests::{keep_local_repo, run};
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;

    const OWN: &str = "gd/session/s1";

    /// A session's worktree on the second commit of `main`, with one commit per turn.
    struct Session {
        _guard: tempfile::TempDir,
        repo: String,
        folder: String,
        branch: &'static str,
        base: String,
    }

    impl Session {
        async fn new(branch: &'static str, turns: u32) -> Self {
            let (guard, root, repo) = keep_local_repo("join").await;
            commit(&repo, "second").await;
            let folder = root.join("wt").to_string_lossy().into_owned();
            let add = ["worktree", "add", "-q", "-b", branch, &folder];
            run(&repo, &add).await;
            let base = id(&repo, "HEAD").await;
            for turn in 0..turns {
                commit(&folder, &format!("turn-{turn}")).await;
            }
            Self {
                _guard: guard,
                repo,
                folder,
                branch,
                base,
            }
        }

        fn at(&self) -> SessionAt<'_> {
            SessionAt {
                repo_path: &self.repo,
                path: &self.folder,
                folder: Some(&self.folder),
                branch: self.branch,
                base: &self.base,
                session: "s1",
            }
        }

        async fn facts(&self) -> JoinFacts {
            join_facts(&self.at()).await
        }

        /// The facts, and that a join may begin at `from` with `count` commits after it.
        async fn joins(&self, from: &str, count: u32) {
            let all = format!("{}..HEAD", self.base);
            let all = run(&self.folder, &["rev-list", "--count", &all]).await;
            let expected = JoinFacts {
                tip: id(&self.folder, "HEAD").await,
                from: from.to_string(),
                count,
                all: all.trim().parse().unwrap(),
                can_join: true,
                why_not: None,
            };
            assert_eq!(self.facts().await, expected);
        }

        async fn stays(&self, why: NoJoin) {
            let facts = self.facts().await;
            assert_eq!((facts.can_join, facts.why_not), (false, Some(why)));
        }

        async fn git(&self, args: &[&str]) {
            run(&self.folder, args).await;
        }

        /// The upstream is `feat` of the remote `of`; what is known of it is the caller's.
        async fn tracks(&self, of: &str) {
            if of != "." {
                self.git(&["remote", "add", of, &self.repo]).await;
            }
            let key = |name| format!("branch.{}.{name}", self.branch);
            self.git(&["config", &key("remote"), of]).await;
            self.git(&["config", &key("merge"), "refs/heads/feat"])
                .await;
        }
    }

    async fn id(folder: &str, rev: &str) -> String {
        run(folder, &["rev-parse", rev]).await.trim().to_string()
    }

    async fn commit(folder: &str, name: &str) {
        std::fs::write(std::path::Path::new(folder).join(name), "x\n").unwrap();
        run(folder, &["add", "-A"]).await;
        run(folder, &["commit", "-qm", name]).await;
    }

    const NEW: &str = "feat/mine";

    fn found(branch: &str, settled_renaming: bool) -> Found {
        Found {
            branch: branch.to_string(),
            settled_renaming,
            marked_for: None,
        }
    }

    impl Session {
        async fn marks(&self, name: &str, session: &str) {
            let mark = set_branch_session(&self.repo, name, session).await;
            mark.unwrap();
        }

        async fn mark_of(&self, name: &str) -> Option<String> {
            let marks = read_branch_flags(&self.repo).await.unwrap().session;
            marks.get(name).cloned()
        }

        /// Its folder is away, as a kept session's is.
        async fn let_go(&self) {
            let remove = ["worktree", "remove", "--force", &self.folder];
            run(&self.repo, &remove).await;
        }

        async fn is_on(&self) -> String {
            let on = ["symbolic-ref", "HEAD"];
            run(&self.folder, &on).await.trim().to_string()
        }

        async fn finds(&self, renaming_to: Option<&str>, how: Lookup<'_>) -> Found {
            let mut at = self.at();
            at.folder = at.folder.filter(|folder| Path::new(folder).is_dir());
            find_session_branch(&at, renaming_to, how).await.unwrap()
        }
    }

    fn settling(state: &AppState) -> Lookup<'_> {
        Lookup::Settle {
            state,
            lock: FolderLock::Take,
        }
    }

    #[tokio::test]
    async fn a_branch_that_was_renamed_by_hand_is_found_by_its_mark() {
        let session = Session::new(OWN, 1).await;
        session.marks(OWN, "s1").await;
        run(&session.repo, &["branch", "-m", OWN, NEW]).await;
        assert_eq!(session.finds(None, Lookup::Read).await, found(NEW, false));
        session.let_go().await;
        // Another branch of the old name is none of the session's.
        run(&session.repo, &["branch", OWN]).await;
        assert_eq!(session.finds(None, Lookup::Read).await, found(NEW, false));
    }

    /// The user switched the folder to a branch of their own, which is no rename.
    #[tokio::test]
    async fn a_folder_on_another_branch_doesnt_change_the_sessions() {
        let session = Session::new(OWN, 1).await;
        session.marks(OWN, "s1").await;
        session.git(&["switch", "-qc", NEW]).await;
        for marked in [None, Some("s2"), Some("s1")] {
            if let Some(marked) = marked {
                session.marks(NEW, marked).await;
            }
            let now = session.finds(None, Lookup::Read).await;
            assert_eq!(now, found(OWN, false), "{marked:?}");
        }
    }

    #[tokio::test]
    async fn a_mark_on_a_name_without_a_branch_counts_for_nothing() {
        let session = Session::new(OWN, 1).await;
        session.let_go().await;
        session.marks("gone", "s1").await;
        assert_eq!(session.finds(None, Lookup::Read).await, found(OWN, false));
    }

    /// A deleted branch's settings, put back by hand say. The folder tells which one counts.
    #[tokio::test]
    async fn a_mark_left_on_the_name_on_record_hides_no_rename() {
        let session = Session::new(OWN, 1).await;
        session.marks(OWN, "s1").await;
        run(&session.repo, &["branch", "-m", OWN, NEW]).await;
        session.marks(OWN, "s1").await;
        assert_eq!(session.finds(None, Lookup::Read).await, found(NEW, false));
    }

    /// `git branch -c` copies the mark too.
    #[tokio::test]
    async fn of_two_marked_branches_the_one_on_record_is_the_sessions() {
        let session = Session::new(OWN, 1).await;
        session.let_go().await;
        session.marks(OWN, "s1").await;
        run(&session.repo, &["branch", "-c", OWN, "copy"]).await;
        assert_eq!(session.mark_of("copy").await.as_deref(), Some("s1"));
        assert_eq!(session.finds(None, Lookup::Read).await, found(OWN, false));
    }

    /// The log kept the new name through a power cut that took git's rename.
    #[tokio::test]
    async fn the_name_of_ours_counts_where_the_one_on_record_is_gone() {
        let session = Session::new(OWN, 1).await;
        session.let_go().await;
        let kept = |path: &'static str, session_id: &'static str| SessionAt {
            repo_path: &session.repo,
            path,
            folder: None,
            branch: NEW,
            base: &session.base,
            session: session_id,
        };
        let look = async |at: SessionAt<'_>| {
            let now = find_session_branch(&at, None, Lookup::Read).await;
            now.unwrap().branch
        };
        assert_eq!(look(kept("/w/x", "s1")).await, OWN);
        assert_eq!(look(kept("/w/s1", "later")).await, OWN, "by its folder");
        assert_eq!(look(kept("/w/x", "s2")).await, NEW);
        session.marks(OWN, "s2").await;
        assert_eq!(look(kept("/w/x", "s1")).await, NEW, "it is another's");
    }

    #[tokio::test]
    async fn a_mark_is_taken_off_for_its_own_session_alone() {
        let session = Session::new(OWN, 1).await;
        session.marks(OWN, "s1").await;
        for (of, left) in [("s", Some("s1")), ("s2", Some("s1")), ("s1", None)] {
            let cleared = clear_branch_session(&session.repo, OWN, of).await;
            cleared.unwrap();
            assert_eq!(session.mark_of(OWN).await.as_deref(), left, "{of}");
        }
        clear_branch_session(&session.repo, OWN, "s1")
            .await
            .unwrap();
        assert!(set_branch_session(&session.repo, OWN, "a b").await.is_err());
    }

    /// What a `branch -m` holds as it dies, once it has moved the ref.
    const HELD: [&str; 2] = ["worktrees/wt/HEAD.lock", "config.lock"];

    /// A rename of ours that died while another git held `lock`.
    async fn dies_renaming(session: &Session, lock: &str) {
        let lock = Path::new(&session.repo).join(".git").join(lock);
        std::fs::write(&lock, "").unwrap();
        let rename = ["branch", "-m", "--", OWN, NEW];
        let out = run_git_raw(Some(&session.repo), &rename, TEST_GIT_HANG_GUARD).await;
        assert_ne!(out.unwrap().code, 0);
        std::fs::remove_file(lock).unwrap();
    }

    #[tokio::test]
    async fn a_rename_that_died_half_way_is_finished_by_whoever_holds_the_session() {
        let state = AppState::default();
        for lock in HELD {
            let session = Session::new(OWN, 1).await;
            session.marks(OWN, "s1").await;
            session
                .git(&["config", &format!("branch.{OWN}.x"), "kept"])
                .await;
            dies_renaming(&session, lock).await;
            let is_head_left = lock.ends_with("HEAD.lock");
            let on = |name: &str| branch_full_ref(name).unwrap();
            let left = on(if is_head_left { OWN } else { NEW });

            let read = session.finds(Some(NEW), Lookup::Read).await;
            assert_eq!(read, found(NEW, false), "{lock}");
            assert_eq!(session.is_on().await, left, "{lock}");
            assert_eq!(session.mark_of(OWN).await.as_deref(), Some("s1"), "{lock}");

            let settled = session.finds(Some(NEW), settling(&state)).await;
            assert_eq!(settled, found(NEW, true), "{lock}");
            assert_eq!(session.is_on().await, on(NEW), "{lock}");
            assert_eq!(session.mark_of(NEW).await.as_deref(), Some("s1"), "{lock}");
            assert_eq!(session.mark_of(OWN).await, None, "{lock}");
            let other = format!("branch.{NEW}.x");
            assert_eq!(run(&session.repo, &["config", &other]).await, "kept\n");
            assert_eq!(run(&session.folder, &["status", "--porcelain"]).await, "");
        }
    }

    /// The session goes on under the new name all the while.
    #[tokio::test]
    async fn a_rename_whose_mark_cant_be_written_isnt_over() {
        let state = AppState::default();
        for has_folder in [true, false] {
            let session = Session::new(OWN, 1).await;
            session.marks(OWN, "s1").await;
            let tip = id(&session.folder, "HEAD").await;
            session.in_repo(&["update-ref", NOTED, &tip]).await;
            dies_renaming(&session, HELD[1]).await;
            if !has_folder {
                session.let_go().await;
            }
            let lock = Path::new(&session.repo).join(".git/config.lock");
            std::fs::write(&lock, "").unwrap();
            // The log has the new name from the first look on.
            for branch in [OWN, NEW] {
                let settled = session.looks(branch, Some(NEW), settling(&state)).await;
                assert_eq!(settled.unwrap(), found(NEW, false), "{branch}");
                assert!(session.is_noted().await);
            }
            std::fs::remove_file(lock).unwrap();
            let settled = session.looks(NEW, Some(NEW), settling(&state)).await;
            assert_eq!(settled.unwrap(), found(NEW, true));
            assert_eq!(session.mark_of(NEW).await.as_deref(), Some("s1"));
            assert!(!session.is_noted().await);
        }
    }

    /// Git is between its writes for an instant.
    #[tokio::test]
    async fn a_rename_that_runs_isnt_taken_for_one_that_was_cut_off() {
        let (session, tip) = Session::renaming(true, false).await;
        session.in_repo(&["branch", "-m", OWN, "mine"]).await;
        session.in_repo(&["update-ref", NOTED, &tip]).await;
        session
            .in_repo(&["update-ref", "-d", "refs/heads/mine"])
            .await;
        let looks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hook: TestHook = {
            let (repo, folder) = (session.repo.clone(), session.folder.clone());
            let (tip, looks) = (tip.clone(), looks.clone());
            std::sync::Arc::new(move || {
                let (repo, folder, tip) = (repo.clone(), folder.clone(), tip.clone());
                if looks.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0 {
                    // Longer than a rename of ours waits for a lock.
                    let waits = 2 * crate::git::runner::CONFIG_LOCK_RETRY_DELAY;
                    tokio::spawn(async move {
                        tokio::time::sleep(waits).await;
                        run(&repo, &["update-ref", "refs/heads/feat", &tip]).await;
                        run(&folder, &["symbolic-ref", "HEAD", "refs/heads/feat"]).await;
                        let moved = ["config", "--rename-section", "branch.mine", "branch.feat"];
                        run(&repo, &moved).await;
                    });
                }
                Box::pin(async {})
            })
        };
        let look = session.looks("mine", None, Lookup::Read);
        let now = LOOK_AGAIN_HOOK.scope(hook.clone(), look).await;
        assert_eq!(now.unwrap(), found("feat", false));
        let count = looks.load(std::sync::atomic::Ordering::Relaxed);
        let look = session.looks("feat", None, Lookup::Read);
        let now = LOOK_AGAIN_HOOK.scope(hook, look).await;
        assert_eq!(now.unwrap(), found("feat", false));
        let now = looks.load(std::sync::atomic::Ordering::Relaxed);
        assert_eq!(now, count, "nobody waits for a branch that is there");
    }

    #[test]
    fn only_a_plain_name_stands_in_a_command() {
        let says = |old, new| way_back("/r", old, new, "0a1b2c3d4e5f6a7b");
        for name in ["feat/x-1_2.3+é", "gd"] {
            let again = format!("run this in /r: git branch {name} 0a1b2c3d4e5f");
            assert_eq!(says(name, None), again);
            let back = format!("run this in /r: git branch -m new {name}");
            assert_eq!(says(name, Some("new")), back);
        }
        for [old, new] in [["topic", "Topic"], ["é", "É"], ["a;b", "A;b"]] {
            let back =
                format!("rename the branch {new} to any other name, and then that one to {old}.");
            assert_eq!(says(old, Some(new)), back);
        }
        for name in ["a;b", "a&b", "$(a)", "a'b", "a`b`", "%a%", "a\"b"] {
            let way = format!("make the branch {name} again at the commit 0a1b2c3d4e5f.");
            assert_eq!(says(name, None), way);
            for [old, new] in [[name, "new"], ["old", name], [name, name]] {
                let back = format!("rename the branch {new} back to {old}.");
                assert_eq!(says(old, Some(new)), back);
            }
        }
    }

    impl Session {
        /// The name that a rename of `feat/old` had given the branch.
        async fn new_name(&self, tip: &str) -> Option<String> {
            let mut at = self.at();
            at.folder = at.folder.filter(|folder| Path::new(folder).is_dir());
            let names = Names::of(&at).await.unwrap();
            new_name_of(&at, &names, "feat/old", tip).await
        }
    }

    /// Any branch can stand at that commit, and the command would take its name away from it.
    #[tokio::test]
    async fn only_a_branch_that_git_renamed_has_the_new_name() {
        for has_folder in [true, false] {
            let (session, tip) = Session::renaming(true, false).await;
            session.in_repo(&["branch", "-m", OWN, "feat/old"]).await;
            session.in_repo(&["branch", "backup", &tip]).await;
            let lock = Path::new(&session.repo).join(".git/config.lock");
            std::fs::write(&lock, "").unwrap();
            let rename = ["branch", "-m", "--", "feat/old", NEW];
            let died = run_git_raw(Some(&session.repo), &rename, TEST_GIT_HANG_GUARD).await;
            assert_ne!(died.unwrap().code, 0);
            std::fs::remove_file(lock).unwrap();
            if !has_folder {
                session.let_go().await;
            }
            assert_eq!(session.new_name(&tip).await.as_deref(), Some(NEW));
            if has_folder {
                commit(&session.folder, "since").await;
                assert_eq!(session.new_name(&tip).await.as_deref(), Some(NEW));
                session.git(&["switch", "-q", "--detach"]).await;
                assert_eq!(session.new_name(&tip).await, None, "it isn't at the commit");
                session.in_repo(&["branch", "-f", NEW, &tip]).await;
            }
            // A branch that is another session's by now isn't it, nor is one of two.
            session.marks(NEW, "s2").await;
            assert_eq!(session.new_name(&tip).await, None);
            session
                .in_repo(&["config", "--unset", &session_key(NEW)])
                .await;
            assert_eq!(session.new_name(&tip).await.as_deref(), Some(NEW));
            let said = "Branch: renamed refs/heads/feat/old to refs/heads/two";
            let two = [
                "update-ref",
                "--create-reflog",
                "-m",
                said,
                "refs/heads/two",
            ];
            session.in_repo(&[&two[..], &[&tip]].concat()).await;
            assert_eq!(session.new_name(&tip).await, None);
            session.in_repo(&["branch", "-D", "two"]).await;
            session
                .in_repo(&["update-ref", "-d", "refs/heads/feat/mine"])
                .await;
            assert_eq!(session.new_name(&tip).await, None, "{has_folder}");
        }
    }

    #[tokio::test]
    async fn a_note_ends_only_where_the_branch_lacks_its_commit() {
        let state = AppState::default();
        let (session, tip) = Session::renaming(true, false).await;
        session.in_repo(&["update-ref", NOTED, &tip]).await;
        let all = session.all().await;
        // A rename can be about to run.
        let held = session.finds(None, settling(&state)).await;
        assert_eq!((held, session.all().await), (found(OWN, false), all));
        session.git(&["reset", "-q", "--hard", "HEAD^"]).await;
        let all = session.all().await;
        let read = session.finds(None, Lookup::Read).await;
        assert_eq!((read, session.all().await), (found(OWN, false), all));
        let settled = session.finds(None, settling(&state)).await;
        assert_eq!(settled, found(OWN, false));
        assert!(!session.is_noted().await);
        assert_eq!(session.stays_as().await, as_renamed(&tip));
    }

    /// A rename of ours marks the old name before it begins.
    #[tokio::test]
    async fn without_a_mark_on_the_old_name_no_rename_of_ours_was_cut_off() {
        let state = AppState::default();
        let session = Session::new(OWN, 1).await;
        dies_renaming(&session, HELD[0]).await;
        let settled = session.finds(Some(NEW), settling(&state)).await;
        assert_eq!(settled, found(OWN, true));
        assert_eq!(session.mark_of(NEW).await, None);
    }

    #[tokio::test]
    async fn a_rename_that_never_began_is_over_only_for_whoever_holds_the_session() {
        let state = AppState::default();
        let session = Session::new(OWN, 1).await;
        session.marks(OWN, "s1").await;
        // Somebody made a branch of that name meanwhile.
        for _ in 0..2 {
            let read = session.finds(Some(NEW), Lookup::Read).await;
            assert_eq!(read, found(OWN, false));
            let settled = session.finds(Some(NEW), settling(&state)).await;
            assert_eq!(settled, found(OWN, true));
            let _ = run_git_raw(Some(&session.repo), &["branch", NEW], TEST_GIT_HANG_GUARD).await;
        }
        assert_eq!(session.mark_of(OWN).await.as_deref(), Some("s1"));
    }

    /// Where git was when it died in a rename of ours, and what somebody did since.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Left {
        /// Git hadn't begun.
        OldName,
        NoName,
        NoNameAndTheUsers,
        NoNameAndAnothers,
        /// The branch has the new name, a folder's HEAD and the mark don't.
        OldHead,
        OldMark,
        OldMarkAndACommit,
        /// A mark on both names, with a commit that isn't the one that was noted.
        BothMarks,
        NewName,
        NewNameThenDeleted,
        NewNameThenTheUsers,
        ByHand,
    }

    /// What a look answers.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Says {
        Old,
        New,
        /// What the marks say without a word of the rename.
        Marks,
    }

    /// Each way a rename can be left: the answer with the commit that is noted before it, and the
    /// one without.
    const LEFT: [(Left, Says, Says); 12] = [
        (Left::OldName, Says::Old, Says::Old),
        (Left::NoName, Says::Old, Says::Marks),
        (Left::NoNameAndTheUsers, Says::Old, Says::New),
        (Left::NoNameAndAnothers, Says::Old, Says::Marks),
        (Left::OldHead, Says::New, Says::New),
        (Left::OldMark, Says::New, Says::New),
        (Left::OldMarkAndACommit, Says::New, Says::New),
        (Left::BothMarks, Says::New, Says::New),
        (Left::NewName, Says::New, Says::New),
        (Left::NewNameThenDeleted, Says::Marks, Says::Marks),
        (Left::NewNameThenTheUsers, Says::Marks, Says::Marks),
        (Left::ByHand, Says::Marks, Says::Marks),
    ];

    const THEIRS: &str = "feat/theirs";
    const NOTED: &str = "refs/gitdesktop/checkpoints/s1/renaming";

    impl Session {
        /// One whose branch has a commit that a copy of it, made before, lacks.
        async fn renaming(has_folder: bool, has_copy: bool) -> (Self, String) {
            let session = Self::new(OWN, 1).await;
            session.marks(OWN, "s1").await;
            if has_copy {
                session.git(&["branch", "-c", OWN, "copy"]).await;
            }
            commit(&session.folder, "later").await;
            let tip = id(&session.folder, "HEAD").await;
            if !has_folder {
                session.let_go().await;
            }
            (session, tip)
        }

        async fn in_repo(&self, args: &[&str]) -> String {
            run(&self.repo, args).await.trim().to_string()
        }

        async fn is_left(&self, left: Left, tip: &str) {
            let has_folder = Path::new(&self.folder).is_dir();
            let [old, new] = [OWN, NEW].map(|name| branch_full_ref(name).unwrap());
            let has_mark = match left {
                Left::OldName => return,
                Left::NewName | Left::NewNameThenDeleted | Left::NewNameThenTheUsers => {
                    self.in_repo(&["branch", "-m", OWN, NEW]).await;
                    if left != Left::NewName {
                        if has_folder {
                            self.git(&["switch", "-q", "--detach"]).await;
                        }
                        self.in_repo(&["branch", "-D", NEW]).await;
                    }
                    if left == Left::NewNameThenTheUsers {
                        self.in_repo(&["branch", NEW, "main"]).await;
                    }
                    return;
                }
                Left::ByHand => {
                    self.in_repo(&["branch", "-m", OWN, THEIRS]).await;
                    return;
                }
                Left::NoNameAndAnothers => Some("s2"),
                Left::BothMarks => Some("s1"),
                _ => None,
            };
            self.in_repo(&["update-ref", "-d", &old]).await;
            let message = ["commit-tree", "-p", tip, "-m", "since", "main^{tree}"];
            let at = match left {
                Left::NoName => return,
                Left::OldHead | Left::OldMark => tip.to_string(),
                Left::OldMarkAndACommit => self.in_repo(&message).await,
                _ => "main".to_string(),
            };
            self.in_repo(&["update-ref", &new, &at]).await;
            if left == Left::OldMark && has_folder {
                self.git(&["symbolic-ref", "HEAD", &new]).await;
            }
            if let Some(of) = has_mark {
                self.marks(NEW, of).await;
            }
        }

        async fn looks(
            &self,
            branch: &str,
            renaming_to: Option<&str>,
            how: Lookup<'_>,
        ) -> AppResult<Found> {
            let mut at = self.at();
            at.folder = at.folder.filter(|folder| Path::new(folder).is_dir());
            at.branch = branch;
            Ok(find_session_branch(&at, renaming_to, how).await?)
        }

        /// Everything that a look may leave as it is.
        async fn all(&self) -> [String; 3] {
            let head = match Path::new(&self.folder).is_dir() {
                true => {
                    let at = ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"];
                    std::fs::read_to_string(run(&self.folder, &at).await.trim()).unwrap()
                }
                false => String::new(),
            };
            let refs = ["for-each-ref", "--format=%(refname) %(objectname)"];
            [
                self.in_repo(&refs).await,
                self.in_repo(&["config", "--local", "--list"]).await,
                head,
            ]
        }

        /// The commits that stay under a hidden name of their own.
        async fn stays_as(&self) -> String {
            let renamed = "refs/gitdesktop/checkpoints/s1/renamed-*";
            let args = ["for-each-ref", "--format=%(refname:lstrip=4) %(objectname)"];
            self.in_repo(&[&args[..], &[renamed]].concat()).await
        }

        async fn is_noted(&self) -> bool {
            commit_at(&self.repo, NOTED).await.unwrap().is_some()
        }
    }

    fn as_renamed(tip: &str) -> String {
        format!("renamed-{} {tip}", &tip[..12])
    }

    fn by_the_marks(left: Left, has_folder: bool, has_copy: bool) -> &'static str {
        match (left, has_folder, has_copy) {
            (Left::ByHand, true, _) | (Left::ByHand, false, false) => THEIRS,
            // Nobody can tell which one counts.
            (Left::ByHand, false, true) => OWN,
            (_, false, true) => "copy",
            _ => OWN,
        }
    }

    #[tokio::test]
    async fn whatever_a_rename_left_says_which_branch_is_the_sessions() {
        let state = AppState::default();
        let both = [true, false];
        let ways = both.iter().flat_map(|a| both.map(|b| (*a, b)));
        let ways: Vec<_> = ways.flat_map(|(a, b)| both.map(|c| (a, b, c))).collect();
        let mut wrong = Vec::new();
        for (left, noted, unnoted) in LEFT {
            for (is_noted, has_folder, has_copy) in ways.iter().copied() {
                let (session, tip) = Session::renaming(has_folder, has_copy).await;
                if is_noted {
                    session.in_repo(&["update-ref", NOTED, &tip]).await;
                }
                session.is_left(left, &tip).await;
                let says = if is_noted { noted } else { unnoted };
                let branch = match says {
                    Says::Old => OWN,
                    Says::New => NEW,
                    Says::Marks => by_the_marks(left, has_folder, has_copy),
                };
                let before = session.all().await;
                let read = session.looks(OWN, Some(NEW), Lookup::Read).await;
                let is_lost = says == Says::Old && left != Left::OldName;
                let mut seen = vec![
                    match is_lost {
                        true => read.is_err(),
                        false => read.is_ok_and(|read| read == found(branch, false)),
                    },
                    session.all().await == before,
                ];

                let settled = session.looks(OWN, Some(NEW), settling(&state)).await;
                seen.push(settled.is_ok_and(|settled| settled == found(branch, true)));
                let now = exact_branch_tip(&session.repo, branch).await.unwrap();
                let has_it = match &now {
                    Some(now) => is_strict_ancestor(&session.repo, &tip, now).await.unwrap(),
                    None => false,
                };
                if is_lost {
                    seen.push(now.as_ref() == Some(&tip));
                }
                // The commit that was noted is on the branch, or under a name of its own.
                seen.push(!session.is_noted().await);
                let stays = match is_noted && !has_it {
                    true => as_renamed(&tip),
                    false => String::new(),
                };
                seen.push(session.stays_as().await == stays);
                if says == Says::New {
                    seen.push(session.mark_of(NEW).await.as_deref() == Some("s1"));
                    let on = branch_full_ref(NEW).unwrap();
                    seen.push(!has_folder || session.is_on().await == on);
                }
                let again = session.looks(branch, None, Lookup::Read).await;
                seen.push(again.is_ok_and(|again| again == found(branch, false)));
                if seen.contains(&false) {
                    wrong.push(format!(
                        "{left:?} noted {is_noted} folder {has_folder} copy {has_copy}: {seen:?}"
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// It carries the mark and can be older than the branch.
    #[tokio::test]
    async fn a_copy_of_the_branch_hides_no_rename_that_was_cut_off() {
        let state = AppState::default();
        for has_folder in [true, false] {
            for (left, branch) in [
                (Left::NoName, OWN),
                (Left::OldHead, NEW),
                (Left::NewName, NEW),
            ] {
                let (session, tip) = Session::renaming(has_folder, true).await;
                session.in_repo(&["update-ref", NOTED, &tip]).await;
                session.is_left(left, &tip).await;
                let settled = session.looks(OWN, Some(NEW), settling(&state)).await;
                let case = format!("{left:?} {has_folder}");
                assert_eq!(settled.unwrap(), found(branch, true), "{case}");
                let now = exact_branch_tip(&session.repo, branch).await;
                assert_eq!(now.unwrap(), Some(tip), "{case}");
            }
        }
    }

    #[tokio::test]
    async fn a_name_that_somebody_took_since_is_left_to_them() {
        let state = AppState::default();
        for has_folder in [true, false] {
            for left in [Left::NoNameAndTheUsers, Left::NoNameAndAnothers] {
                let (session, tip) = Session::renaming(has_folder, false).await;
                session.in_repo(&["update-ref", NOTED, &tip]).await;
                session.is_left(left, &tip).await;
                let of = session.mark_of(NEW).await;
                let theirs = exact_branch_tip(&session.repo, NEW).await.unwrap();
                let settled = session.looks(OWN, Some(NEW), settling(&state)).await;
                let case = format!("{left:?} {has_folder}");
                assert_eq!(settled.unwrap(), found(OWN, true), "{case}");
                let now = exact_branch_tip(&session.repo, OWN).await;
                assert_eq!(now.unwrap(), Some(tip), "{case}");
                let now = exact_branch_tip(&session.repo, NEW).await;
                assert_eq!(now.unwrap(), theirs, "{case}");
                assert_eq!(session.mark_of(NEW).await, of, "{case}");
            }
        }
    }

    /// From a terminal, where the folder's HEAD names a branch that isn't there any more.
    #[tokio::test]
    async fn a_commit_on_the_branch_that_was_lost_takes_none_of_the_others_away() {
        let state = AppState::default();
        let (session, tip) = Session::renaming(true, false).await;
        session.in_repo(&["update-ref", NOTED, &tip]).await;
        session.is_left(Left::NoName, &tip).await;
        session.git(&["commit", "-qm", "mine"]).await;
        let settled = session.looks(OWN, Some(NEW), settling(&state)).await;
        assert_eq!(settled.unwrap(), found(OWN, true));
        assert_eq!(session.stays_as().await, as_renamed(&tip));
        assert!(!session.is_noted().await);
        let count = ["rev-list", "--count", OWN];
        assert_eq!(session.in_repo(&count).await, "1");
    }

    #[tokio::test]
    async fn a_branch_that_was_deleted_after_its_rename_stays_deleted() {
        let state = AppState::default();
        for has_folder in [true, false] {
            let (session, tip) = Session::renaming(has_folder, false).await;
            session.in_repo(&["update-ref", NOTED, &tip]).await;
            session.is_left(Left::NewNameThenDeleted, &tip).await;
            let settled = session.looks(OWN, Some(NEW), settling(&state)).await;
            assert_eq!(settled.unwrap(), found(OWN, true), "{has_folder}");
            for name in [OWN, NEW] {
                let tip = exact_branch_tip(&session.repo, name).await;
                assert_eq!(tip.unwrap(), None, "{has_folder} {name}");
            }
            assert_eq!(session.stays_as().await, as_renamed(&tip), "{has_folder}");
        }
    }

    const REMOTE: &str = "refs/remotes/origin/feat";

    #[tokio::test]
    async fn a_sessions_own_commits_can_be_joined_under_any_name() {
        for branch in [OWN, "feat/mine"] {
            let session = Session::new(branch, 2).await;
            session.joins(&session.base, 2).await;
        }
    }

    #[tokio::test]
    async fn a_join_begins_after_what_the_remote_has() {
        let session = Session::new("feat/mine", 1).await;
        let pushed = id(&session.folder, "HEAD").await;
        session.tracks("origin").await;
        session.git(&["update-ref", REMOTE, "HEAD"]).await;
        let facts = session.facts().await;
        assert_eq!((facts.from.as_str(), facts.count), (pushed.as_str(), 0));
        assert_eq!(facts.why_not, Some(NoJoin::Nothing));

        commit(&session.folder, "later").await;
        session.joins(&pushed, 1).await;
    }

    #[tokio::test]
    async fn commits_that_a_remote_has_without_an_upstream_stay() {
        let session = Session::new(OWN, 2).await;
        session.git(&["update-ref", REMOTE, "HEAD~1"]).await;
        session.stays(NoJoin::Shared).await;
    }

    /// The remote's branch is no ancestor then, so nothing but the count can tell.
    #[tokio::test]
    async fn commits_that_the_remote_built_on_stay() {
        let session = Session::new(OWN, 2).await;
        session.tracks("origin").await;
        let theirs = ["commit-tree", "-p", "HEAD", "-m", "theirs", "HEAD^{tree}"];
        let theirs = run(&session.folder, &theirs).await;
        session.git(&["update-ref", REMOTE, theirs.trim()]).await;
        let facts = session.facts().await;
        assert_eq!((&facts.from, facts.count), (&session.base, 2));
        assert_eq!(facts.why_not, Some(NoJoin::Shared));
    }

    /// As a push from a clone of one branch leaves it: the remote has the commits, and no ref
    /// here says so.
    #[tokio::test]
    async fn an_upstream_that_nothing_is_known_of_keeps_the_commits() {
        let session = Session::new(OWN, 2).await;
        session.tracks("origin").await;
        session.stays(NoJoin::Shared).await;
    }

    /// As in a mirror, whose branches are under no name that the count leaves out.
    #[tokio::test]
    async fn an_upstream_that_is_no_remote_branch_here_keeps_the_commits() {
        let session = Session::new(OWN, 2).await;
        session.tracks("origin").await;
        let fetch = [
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/mirror/*",
        ];
        session.git(&fetch).await;
        session
            .git(&["update-ref", "refs/mirror/feat", "HEAD~1"])
            .await;
        session.stays(NoJoin::Shared).await;
    }

    #[tokio::test]
    async fn a_local_upstream_never_keeps_the_commits() {
        let session = Session::new(OWN, 2).await;
        session.tracks(".").await;
        // Gone, then there and moved on.
        session.joins(&session.base, 2).await;
        run(&session.repo, &["switch", "-qc", "feat"]).await;
        commit(&session.repo, "elsewhere").await;
        session.joins(&session.base, 2).await;
    }

    #[tokio::test]
    async fn commits_that_came_from_another_branch_stay() {
        for case in ["fast-forward", "rebase", "merge"] {
            let session = Session::new(OWN, u32::from(case != "fast-forward")).await;
            run(&session.repo, &["switch", "-qc", "side"]).await;
            commit(&session.repo, "side").await;
            let bring: &[&str] = match case {
                "fast-forward" => &["merge", "-q", "--ff-only", "side"],
                "rebase" => &["rebase", "-q", "side"],
                _ => &["merge", "-q", "-m", "merged", "side"],
            };
            session.git(bring).await;
            commit(&session.folder, "own").await;
            let facts = session.facts().await;
            assert_eq!(facts.why_not, Some(NoJoin::Shared), "{case}");
        }
    }

    /// The merge itself is no commit of one parent, even where nobody has the merged ones.
    #[tokio::test]
    async fn a_merge_stays() {
        let session = Session::new(OWN, 1).await;
        session.git(&["switch", "-q", "--detach", "HEAD~1"]).await;
        commit(&session.folder, "loose").await;
        let loose = id(&session.folder, "HEAD").await;
        session.git(&["switch", "-q", OWN]).await;
        session.git(&["merge", "-q", "-m", "merged", &loose]).await;
        session.stays(NoJoin::Shared).await;
    }

    /// A fork begins at its parent's base, so it has the parent's commits too.
    #[tokio::test]
    async fn commits_with_another_name_on_them_stay() {
        let named: [&[&str]; 3] = [
            &["branch", "parent", "HEAD~1"],
            &["branch", "side", "HEAD"],
            &["tag", OWN, "HEAD~1"],
        ];
        for name in named {
            let session = Session::new(OWN, 2).await;
            session
                .git(&["branch", "gd/session/parent", "HEAD~1"])
                .await;
            session.joins(&session.base, 2).await;
            session.git(name).await;
            let facts = session.facts().await;
            assert_eq!(facts.why_not, Some(NoJoin::Shared), "{name:?}");
        }
    }

    #[tokio::test]
    async fn a_commit_made_below_the_base_stays() {
        let session = Session::new(OWN, 1).await;
        session.git(&["reset", "-q", "--hard", "main~1"]).await;
        commit(&session.folder, "below").await;
        let facts = session.facts().await;
        assert_eq!((facts.count, facts.can_join), (1, false));
        assert_eq!(facts.why_not, Some(NoJoin::Shared));
    }

    #[tokio::test]
    async fn there_is_nothing_to_join_where_nothing_changed() {
        let session = Session::new(OWN, 0).await;
        session.stays(NoJoin::Nothing).await;
        commit(&session.folder, "turn").await;
        session.git(&["rm", "-q", "turn"]).await;
        session.stays(NoJoin::Nothing).await;
        session.git(&["commit", "-qm", "undone"]).await;
        session.stays(NoJoin::Nothing).await;
    }

    #[tokio::test]
    async fn in_doubt_the_commits_stay() {
        let session = Session::new(OWN, 2).await;
        let tip = id(&session.folder, "HEAD").await;
        let without = SessionAt {
            folder: None,
            ..session.at()
        };
        let facts = join_facts(&without).await;
        assert_eq!((facts.tip.as_str(), facts.count), (tip.as_str(), 2));
        assert_eq!(facts.why_not, Some(NoJoin::Unknown));

        let own_base = session.base.as_str();
        for (branch, base) in [
            ("no-such-branch", own_base),
            ("not a name", own_base),
            (OWN, ""),
            (OWN, "0123456789012345678901234567890123456789"),
        ] {
            let elsewhere = SessionAt {
                branch,
                base,
                ..session.at()
            };
            let facts = join_facts(&elsewhere).await;
            assert_eq!(facts.why_not, Some(NoJoin::Unknown), "{branch} {base}");
        }
        session.git(&["checkout", "-q", "--detach"]).await;
        session.stays(NoJoin::Unknown).await;
    }

    #[test]
    fn a_message_is_cleaned_as_git_does_it() {
        let cleaned = |title: &str, description: &str| cleaned_message(title, description).unwrap();
        assert_eq!(cleaned("One \t", ""), "One");
        assert_eq!(cleaned("One", " \r\n\t\r\n"), "One");
        assert_eq!(
            cleaned("One", "\n\na  \r\n# b\r\r\n\n\n  c\t\rd\n\n"),
            "One\n\na\n# b\n\n  c\nd"
        );
        // No blank of git's.
        assert_eq!(cleaned("One\u{b}", "a\u{a0}"), "One\u{b}\n\na\u{a0}");
    }

    #[test]
    fn a_message_without_a_title_of_one_line_or_too_long_is_refused() {
        let refused = |title: &str, description: &str| {
            let error = cleaned_message(title, description).unwrap_err();
            error.to_string()
        };
        assert_eq!(refused(" \t\n", "a"), "A commit needs a title.");
        for title in ["a\nb", "a\rb", "a\n"] {
            assert_eq!(refused(title, ""), "A commit's title is one line.");
        }
        let long = "This commit message is too long. Shorten the description.";
        // The title, the empty line and what the quotes around it take.
        let most = MESSAGE_BUDGET_BYTES - 3 - 3;
        assert!(cleaned_message("a", &"b".repeat(most)).is_ok());
        assert_eq!(refused("a", &"b".repeat(most + 1)), long);
        assert!(cleaned_message("a", &"\"".repeat(most / 2)).is_ok());
        assert_eq!(refused("a", &"\"".repeat(most / 2 + 1)), long);
    }

    #[test]
    fn a_message_comes_apart_as_it_was_put_together() {
        for (title, description) in [("One", ""), ("One", "a\n\nb"), ("One", "# a")] {
            let message = cleaned_message(title, description).unwrap();
            let parts = (title.to_string(), description.to_string());
            assert_eq!(split_message(&message), parts);
        }
        let parts = ("One".to_string(), "right under".to_string());
        assert_eq!(split_message("One\nright under"), parts);
    }

    #[tokio::test]
    async fn a_name_that_cant_be_given_says_why() {
        let session = Session::new(OWN, 1).await;
        for name in ["feat", "fix/a/b"] {
            run(&session.repo, &["branch", name]).await;
        }
        let look = async |new: &str| {
            let found = name_in_the_way(&session.repo, new, OWN).await;
            found.unwrap()
        };
        let folder = |name: &str| Some(InTheWay::Folder(name.to_string()));
        for (new, expected) in [
            (NEW, folder("feat")),
            ("fix", folder("fix/a/b")),
            ("fix/a", folder("fix/a/b")),
            ("fix/a/b/c", folder("fix/a/b")),
            ("feat", Some(InTheWay::Exists)),
            ("HEAD", Some(InTheWay::Invalid)),
            ("a.lock", Some(InTheWay::Invalid)),
            ("a//b", Some(InTheWay::Invalid)),
            ("feature", None),
            ("fix/ab", None),
            // The next session's branch goes beside this one.
            ("gd", folder(OWN)),
            ("gd/session", folder(OWN)),
            ("gd/foo", None),
            ("topic", None),
        ] {
            assert_eq!(look(new).await, expected, "{new}");
        }
        // One with a name of its own leaves its place.
        let named = "gd/foo";
        run(&session.repo, &["branch", "-m", OWN, named]).await;
        let found = name_in_the_way(&session.repo, "gd", named).await;
        assert_eq!(found.unwrap(), None);
        run(&session.repo, &["branch", "-m", named, OWN]).await;
        let twin = look("Feat").await;
        match refs_can_alias(&session.repo).await {
            true => assert!(matches!(twin, Some(InTheWay::Twin(why))
                if why.starts_with("Feat differs from the existing branch feat only"))),
            false => assert_eq!(twin, None),
        }
    }

    /// What git says of each name once it makes the branch.
    #[tokio::test]
    async fn a_name_that_git_cant_make_a_file_of_is_refused() {
        let taken = [
            "feat/nul",
            "AUX",
            "con.x/y",
            "com1",
            "LPT9.log",
            "lpt0",
            "com\u{b9}",
            "conin$",
            "ConOut$.a.b",
            "feat./x",
            "a\"b",
            "a<b",
            "x/a>b/y",
            "a|b",
        ];
        let free = [
            "feat/null",
            "x.nul",
            "com0",
            "com10",
            "auxiliary",
            "lpt00",
            "clock$",
            "a'b",
            "a%b",
            "a&b",
            "a\u{a0}",
            "com\u{2074}",
        ];
        for format in ["files", "reftable"] {
            let (_guard, _, repo) = keep_local_repo("no-file").await;
            if format == "reftable" {
                let migrate = ["refs", "migrate", "--ref-format=reftable"];
                let out = run_git_raw(Some(&repo), &migrate, TEST_GIT_HANG_GUARD).await;
                if out.unwrap().code != 0 {
                    eprintln!("note: this git can't keep refs in tables; skipping");
                    continue;
                }
            }
            run(&repo, &["branch", OWN]).await;
            let all = taken.iter().map(|name| (name, true));
            for (name, is_taken) in all.chain(free.iter().map(|name| (name, false))) {
                let found = name_in_the_way(&repo, name, OWN).await.unwrap();
                let refuses = cfg!(windows) && format == "files" && is_taken;
                let expected = refuses.then_some(InTheWay::NoFile);
                assert_eq!(found, expected, "{format} {name}");
                // Not on git's own list, so Windows decides: a device in every folder on
                // Windows 10, a file from Windows 11 on.
                let is_file = *name == "com\u{b9}"
                    && std::path::absolute(format!("C:/{name}"))
                        .is_ok_and(|path| !path.to_string_lossy().starts_with(r"\\.\"));
                let git_refuses = refuses && !is_file;
                let rename = ["branch", "-m", "--", OWN, name];
                let out = run_git_raw(Some(&repo), &rename, TEST_GIT_HANG_GUARD).await;
                assert_eq!(out.unwrap().code != 0, git_refuses, "{format} {name}");
                if !git_refuses {
                    run(&repo, &["branch", "-m", "--", name, OWN]).await;
                }
            }
        }
    }

    #[tokio::test]
    async fn a_name_in_a_folder_of_other_letters_says_which_to_use() {
        let session = Session::new(OWN, 1).await;
        for name in ["Feat/x", "Team/Sub/z", "Solo"] {
            run(&session.repo, &["branch", name]).await;
        }
        let can_alias = refs_can_alias(&session.repo).await;
        let folder = |name: &str| Some(InTheWay::Folder(name.to_string()));
        let under = |there: &str, typed: &str, instead: &str| {
            Some(InTheWay::Twin(format!(
                "Branches here are under {there}/, and this disk can't keep {typed}/ apart from that. Use {instead}."
            )))
        };
        for (new, expected) in [
            ("feat/y", under("Feat", "feat", "Feat/y")),
            ("Team/sub/y", under("Team/Sub", "Team/sub", "Team/Sub/y")),
            ("TEAM/other/y", under("Team", "TEAM", "Team/other/y")),
            ("feat", folder("Feat/x")),
            ("team/sub", folder("Team/Sub/z")),
            ("solo/y", folder("Solo")),
            ("GD/foo", under("gd", "GD", "gd/foo")),
            ("GD", folder(OWN)),
            (
                "gd/Session/mine",
                under("gd/session", "gd/Session", "gd/session/mine"),
            ),
            ("Feat/y", None),
            ("Team/other/y", None),
            ("feature/y", None),
        ] {
            let others = ["Feat/x", "Solo", "Team/Sub/z", OWN, "main"].map(String::from);
            assert_eq!(in_other_letters(new, &others), expected, "{new}");
            let found = name_in_the_way(&session.repo, new, OWN).await.unwrap();
            let expected = expected.filter(|_| can_alias);
            assert_eq!(found, expected, "{new}");
        }
        // Only the branch itself is there then, and it leaves its place first.
        let (named, new) = ("gd/foo", "GD/mine");
        run(&session.repo, &["branch", "-m", OWN, named]).await;
        let found = name_in_the_way(&session.repo, new, named).await;
        assert_eq!(found.unwrap(), None);
        run(&session.repo, &["branch", "-m", named, new]).await;
        let stored = stored_branch_names(&session.repo).await.unwrap();
        assert!(stored.iter().any(|name| name == new), "{stored:?}");
    }

    /// What `cleaned` answers is what git makes of the same text.
    #[tokio::test]
    async fn a_commit_has_the_words_it_was_given() {
        let session = Session::new(OWN, 1).await;
        let title = "  # One \t";
        let description = "a  \r\n#b\r\n\r\n\r\n\u{e9}\t\rc\r\n\r\n";
        let raw = format!("{title}\n\n{description}").replace("\t\rc", "\nc");
        session
            .git(&[
                "commit",
                "-q",
                "--allow-empty",
                "--cleanup=whitespace",
                "-m",
                &raw,
            ])
            .await;
        let message = cleaned_message(title, description).unwrap();
        let has = |message: String| {
            let folder = session.folder.clone();
            async move { has_message(&folder, "HEAD", &message).await.unwrap() }
        };
        assert!(has(message.clone()).await, "{message:?}");
        assert!(!has(format!("{message}.")).await);
    }
}
