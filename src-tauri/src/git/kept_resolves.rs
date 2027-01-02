//! The hidden checkouts (`gd-resolve-<id>`) of local pull requests' stopped merges and updates
//! that no record names any more, as the clean-up keeps them: what is in each, whether it can be
//! carried on with, and the user's own removal of one. That removal deletes work for good, so
//! every doubt here means that nothing is deleted.
//!
//! There is one look, [`look_at`]. The clean-up takes a checkout only when [`KeptResolve::is_empty`]
//! says so of what it found, and the list shows each other one. Whose each is, its start says with
//! [`START_MARK`].
//!
//! Not covered: an edit made between the last look and git's delete, and one that git's own status
//! doesn't see, as of a file whose size and time are those that git noted; and a finish that takes
//! or meets no claim, which is one of a merge whose entry is done already, or one beside the
//! removal of a checkout without a mark. Nor is a bare repository whose files are staged looked
//! for, nor one inside an ignored folder: that one goes with the checkout when nothing else keeps
//! it, and the list names its folder when something does.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::State;
use tokio::sync::Semaphore;

use crate::error::{AppError, AppResult};
use crate::forge::futures_join_all;
use crate::fsops::off_thread;
use crate::git::branches::{
    branch_spelling, exact_branch_tip, full_object_id, validate_branch_name, BranchSpelling,
};
use crate::git::compare::{PrivateIndex, INDEX_PINS};
use crate::git::container_worktree::is_gone;
use crate::git::init_folder::is_bare_repository;
use crate::git::junctions::common_dir;
use crate::git::ops::{
    absolute_git_dir_strict, changed_on_disk, changed_on_disk_by, comment_string, has_lost_its_git,
    has_no_usable_git, has_work_to_finish, head_history, holding_claim, holds_its_own, ids_in_log,
    is_ancestor, is_listed_worktree, is_own_resolve_leaf, is_place_to_finish, marks_in_tables,
    merge_worktree_roots, orphaned_resolve_worktrees, own_git_dir, remove_resolve_worktree_held,
    takes_journal_hint, unheld_commits, unsaved_in, unsaved_paths, worktree_head,
    worktrees_base_dir, BRINGS, CLAIM_RENEWAL_EVERY, MERGE_LOCAL_PR_OP, UNFINISHED_MARKS,
    UPDATE_LOCAL_PR_HEAD_OP,
};
use crate::git::runner::{
    acquire_repo_lock, run_git, run_git_input, run_git_raw_env, run_git_raw_input_env,
    DEFAULT_TIMEOUT, LOCK_WAIT_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::worktree::{
    clear_own_records, gitlink_names, is_one_place, list_worktree_records, WorktreeRecord,
};
use crate::local_prs::{paused_checkouts, PausedCheckouts};
use crate::oplog::{
    claim_finish, filed_entries, renew_finish_claim, settle_finish_claim, ClaimRenewal,
    ClaimSettle, FiledEntry, FinishClaim, OpLogEntry,
};
use crate::state::AppState;

/// What is decoded here; without it git prints a subject as `i18n.logOutputEncoding` says.
const UTF8: &str = "--encoding=UTF-8";

/// How many of a checkout's commits are named.
const NAMED_COMMITS: usize = 50;

/// How many checkouts are looked at together: each look starts 22 to 24 git processes (38 at a
/// replay, 9 where it finds nothing), and 5 or 6 more where refs are in tables.
const LOOKS_AT_ONCE: usize = 4;

/// How much older than `MERGE_MSG` the tree of the same stop can be.
const TREE_AHEAD_OF_MESSAGE: Duration = Duration::from_secs(10);

/// How long a start can run: its `worktree add`, its merge, its commit with the user's hooks and
/// the move of the branch can each take one worktree budget. An older one was cut off.
const LONGEST_START: Duration = Duration::from_secs(4 * WORKTREE_OP_TIMEOUT.as_secs());

/// The file in git's folder for a checkout that holds the id of the journal entry it was started
/// for. Git keeps it as long as that folder, and a checkout that somebody adds at the same place
/// later gets one without it.
const START_MARK: &str = "gitdesktop-start";

/// Writes [`START_MARK`] and [`BRINGS`] for the checkout that a start has just made at `path`. Best
/// effort: one without them can't be carried on with once its record is lost, and its start goes
/// on.
pub(super) async fn mark_start(repo_path: &str, path: &str, op_id: Option<&str>, brings: &str) {
    let (Some(id), Ok(common)) = (op_id, common_dir(repo_path).await) else {
        return;
    };
    let Ok(Some(git_dir)) = own_git_dir(&common, repo_path, path).await else {
        return;
    };
    let brings = ["update-ref", BRINGS, brings];
    let _ = run_git(Some(path), &brings, DEFAULT_TIMEOUT).await;
    let id = id.to_string();
    let write = move || {
        let mut mark = std::fs::File::create_new(git_dir.join(START_MARK))?;
        mark.write_all(id.as_bytes())
    };
    let _ = off_thread(write).await;
}

/// Takes [`BRINGS`] back from the checkout at `path` once nothing of it is needed any more, and each
/// other ref of its own for that commit, such as the one that a merge names it by. Where the removal
/// fails, these could be the last names of commits that a deleted branch had, and would keep the
/// checkout for them. Best effort.
pub(super) async fn forget_brings(repo_path: &str, path: &str) {
    let Ok(common) = common_dir(repo_path).await else {
        return;
    };
    let Ok(Some(git_dir)) = own_git_dir(&common, repo_path, path).await else {
        return;
    };
    let own = format!("--git-dir={}", git_dir.to_string_lossy());
    let find = [
        &own,
        "for-each-ref",
        "--format=delete %(refname)",
        "--points-at",
        BRINGS,
        "refs/worktree/",
    ];
    let Ok(found) = run_git(Some(repo_path), &find, DEFAULT_TIMEOUT).await else {
        return;
    };
    // Else a symbolic one would take the branch that it leads to (measured, git 2.51.1).
    let erase = [&own, "update-ref", "--no-deref", "--stdin"];
    let all = found.stdout_lossy();
    let _ = run_git_input(Some(repo_path), &erase, Some(&all), DEFAULT_TIMEOUT).await;
}

/// The entry that the mark at `at` names; None without one, and for any other text.
fn read_mark(at: &Path) -> std::io::Result<Option<String>> {
    let text = match crate::hooks::read_if_regular(at, Some(64)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        text => text?.unwrap_or_default(),
    };
    let text = String::from_utf8_lossy(&text);
    let id = text.trim();
    let is_id = uuid::Uuid::try_parse(id).is_ok_and(|uuid| uuid.to_string() == id);
    Ok(is_id.then(|| id.to_string()))
}

/// A kept checkout, as the page shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptResolve {
    /// As git lists it.
    pub worktree_path: String,
    /// The folder's name without `gd-resolve-`.
    pub worktree_id: String,
    /// Stands for what this look found; the removal takes it back.
    pub token: String,
    /// Its own journal entry's, whatever became of that.
    pub label: Option<String>,
    /// The first line of git's `MERGE_MSG`; None when that is empty or a comment.
    pub message_line: Option<String>,
    /// As `label`.
    pub started_at: Option<String>,
    /// When git made the checkout (RFC 3339).
    pub folder_since: Option<String>,
    pub in_progress: bool,
    pub is_folder_gone: bool,
    /// Unmerged paths, sorted. These and the three lists below are from the checkout's top.
    pub conflicts: Vec<String>,
    /// Changed since git stopped, or new, without the conflicts.
    pub edited: Vec<String>,
    /// Changed against HEAD, exactly as git's merge left them.
    pub merged: Vec<String>,
    /// A folder that is ignored whole is one entry that ends in "/".
    pub ignored: Vec<String>,
    /// Those that no branch, tag or remote has: the newest [`NAMED_COMMITS`] of `commit_count`.
    pub commits: Vec<KeptCommit>,
    pub commit_count: u32,
    /// Why it can't be told whole; it isn't removed then.
    pub unread: Option<String>,
    /// Exactly one of this and `resume_hold` is there.
    pub resume: Option<KeptResume>,
    pub resume_hold: Option<ResumeHold>,
}

impl KeptResolve {
    /// Whether nothing in the checkout keeps it, so that the clean-up takes it. Without a `..`, so
    /// that a new field has to say here whether it does.
    fn is_empty(&self) -> bool {
        let Self {
            in_progress,
            conflicts,
            edited,
            merged,
            commits,
            commit_count,
            unread,
            // What git was told to ignore is made again, and isn't work.
            ignored: _,
            // These only describe it.
            worktree_path: _,
            worktree_id: _,
            token: _,
            label: _,
            message_line: _,
            started_at: _,
            folder_since: _,
            is_folder_gone: _,
            resume: _,
            resume_hold: _,
        } = self;
        let has_files = [conflicts, edited, merged]
            .iter()
            .any(|all| !all.is_empty());
        let has_commits = *commit_count > 0 || !commits.is_empty();
        !in_progress && !has_files && !has_commits && unread.is_none()
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeptCommit {
    pub id: String,
    pub subject: String,
}

/// What the two finishes take.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeptResume {
    pub kind: ResumeKind,
    /// "merge" | "squash" | "rebase"; None for an update.
    pub strategy: Option<String>,
    pub base: String,
    pub head: String,
    pub op_id: String,
    pub journal_repo: String,
    pub started_at: String,
    /// The text the merge was started with, which git keeps for a plain merge alone.
    pub message: Option<String>,
    /// The subject of the head branch's tip.
    pub suggested_title: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ResumeKind {
    Update,
    Merge,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeHold {
    pub why: HoldWhy,
    pub branch: Option<String>,
}

/// Why a checkout can't be carried on with.
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum HoldWhy {
    /// Nothing says which entry is its own, or that one isn't there or is a record's.
    NoRecord,
    /// Its own entry isn't paused any more, even where git still has the merge in progress. Or what
    /// it started is neither committed nor in progress, which includes a replay whose current pick
    /// was reset away while later ones wait. Or something else was merged or picked there, or not
    /// all of what it started.
    Ended,
    /// Its own entry doesn't fit together, or a finish wouldn't take its place.
    Unproven,
    BranchGone,
    /// The branch that the finish moves isn't at the start any more, so it would refuse; or the one
    /// that was merged no longer has the commit that was, as after it was made again.
    BranchMoved,
    FolderGone,
    Unread,
}

impl From<HoldWhy> for ResumeHold {
    fn from(why: HoldWhy) -> Self {
        Self { why, branch: None }
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeptRemoval {
    pub status: RemovalStatus,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum RemovalStatus {
    Removed,
    /// It isn't as the user saw it, so nothing was removed.
    Changed,
    /// It is being started or finished, so nothing was removed.
    InUse,
}

/// What a start does, as the journal label names it. [`Self::label`] makes that text and
/// [`Self::read`] reads it back, which is safe because no branch name can hold a space.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum StartVerb {
    Update,
    Merge,
    Squash,
    Rebase,
}

impl StartVerb {
    pub(super) fn of_strategy(strategy: &str) -> Self {
        match strategy {
            "squash" => Self::Squash,
            "rebase" => Self::Rebase,
            _ => Self::Merge,
        }
    }

    fn strategy(self) -> Option<&'static str> {
        match self {
            Self::Update => None,
            Self::Merge => Some("merge"),
            Self::Squash => Some("squash"),
            Self::Rebase => Some("rebase"),
        }
    }

    /// The word ahead of the head branch, and the one between it and the base.
    const fn words(self) -> (&'static str, &'static str) {
        match self {
            Self::Update => ("Update", "from"),
            Self::Merge => ("Merge", "→"),
            Self::Squash => ("Squash-merge", "→"),
            Self::Rebase => ("Rebase-merge", "→"),
        }
    }

    pub(super) fn label(self, head: &str, base: &str) -> String {
        let (verb, between) = self.words();
        format!("{verb} {head} {between} {base}")
    }

    /// The start that made `label`, its head and its base; None for any other text.
    fn read(label: &str) -> Option<(Self, &str, &str)> {
        let words: Vec<&str> = label.split(' ').collect();
        let [verb, head, between, base] = words[..] else {
            return None;
        };
        let starts = [Self::Update, Self::Merge, Self::Squash, Self::Rebase];
        let found = starts.into_iter().find(|s| s.words() == (verb, between));
        let is_named = !head.is_empty() && !base.is_empty();
        found.filter(|_| is_named).map(|start| (start, head, base))
    }
}

/// Where the app keeps the checkouts it merges in.
struct Places {
    base: PathBuf,
    /// Where a merge's can be, the folder that every checkout of the repository shares first. An
    /// update's is only there.
    roots: Vec<PathBuf>,
}

impl Places {
    async fn of(state: &AppState, repo_path: &str) -> AppResult<Self> {
        Ok(Self {
            base: worktrees_base_dir()?,
            roots: merge_worktree_roots(state, repo_path).await?,
        })
    }
}

/// The repository, with what each look at one of its checkouts asks of it.
struct Repo<'a> {
    path: &'a str,
    /// The folder that all its checkouts share.
    common: PathBuf,
    comment: AppResult<String>,
}

impl<'a> Repo<'a> {
    async fn of(path: &'a str) -> AppResult<Self> {
        Ok(Self {
            path,
            common: common_dir(path).await?,
            comment: comment_string(path).await,
        })
    }

    async fn own_git_dir(&self, path: &str) -> AppResult<Option<PathBuf>> {
        own_git_dir(&self.common, self.path, path).await
    }
}

/// Awaits `all`, at most `limit` of them under way together, and answers in their order.
async fn a_few_at_once<F: std::future::Future>(limit: usize, all: Vec<F>) -> Vec<F::Output> {
    async fn gated<F: std::future::Future>(gate: &Semaphore, one: F) -> F::Output {
        let _turn = gate.acquire().await;
        one.await
    }
    let gate = Semaphore::new(limit);
    let mut waiting = Vec::new();
    for one in all {
        waiting.push(gated(&gate, one));
    }
    futures_join_all(waiting).await
}

/// The resolve checkouts that the clean-up keeps although none of `keep_paths` names them, without
/// those being started or finished. `keep_op_ids` are the journal entries that records name. Writes
/// nothing and takes no lock; a checkout that can't be read whole says so in its own `unread`.
#[tauri::command]
pub async fn git_kept_resolves(
    state: State<'_, AppState>,
    repo_path: String,
    keep_paths: Vec<String>,
    keep_op_ids: Vec<String>,
) -> AppResult<Vec<KeptResolve>> {
    let places = Places::of(&state, &repo_path).await?;
    Box::pin(kept_resolves(
        &repo_path,
        &keep_paths,
        &keep_op_ids,
        &places,
    ))
    .await
}

/// Testable core of [`git_kept_resolves`], with the app's folders explicit.
async fn kept_resolves(
    repo_path: &str,
    keep_paths: &[String],
    keep_op_ids: &[String],
    places: &Places,
) -> AppResult<Vec<KeptResolve>> {
    let listed = list_worktree_records(repo_path).await?;
    let paths: Vec<String> = listed.iter().map(|r| r.path.clone()).collect();
    let unnamed = orphaned_resolve_worktrees(&places.base, &paths, keep_paths);
    if unnamed.is_empty() {
        return Ok(Vec::new());
    }
    let repo = Repo::of(repo_path).await?;
    let mut reads = Vec::new();
    for path in &unnamed {
        reads.push(origin_of(&repo, path));
    }
    let origins = a_few_at_once(LOOKS_AT_ONCE, reads).await;
    // After the list and the marks: an entry is there before both.
    let journal = Box::pin(journal_of(repo_path, paths.clone(), &origins)).await;
    let asked = Asked {
        repo: &repo,
        places,
        paths: &paths,
        journal: journal.as_ref(),
        named: keep_op_ids,
    };
    let mut looks = Vec::new();
    for (path, origin) in unnamed.iter().zip(&origins) {
        if let Some(record) = listed.iter().find(|r| r.path == *path) {
            looks.push(asked.look_up(record, origin));
        }
    }
    let kept = a_few_at_once(LOOKS_AT_ONCE, looks).await;
    Ok(kept.into_iter().flatten().collect())
}

/// The merge and update entries that any checkout of the repository filed, and those that
/// `origins` name, whoever filed them: a checkout that did can be gone by now.
async fn journal_of(
    repo_path: &str,
    mut checkouts: Vec<String>,
    origins: &[AppResult<Origin>],
) -> AppResult<Vec<FiledEntry>> {
    const OPS: [&str; 2] = [UPDATE_LOCAL_PR_HEAD_OP, MERGE_LOCAL_PR_OP];
    checkouts.push(repo_path.to_string());
    let marks = origins.iter().flatten();
    let marks = marks.filter_map(|origin| origin.mark.clone()).collect();
    filed_entries(checkouts, marks, &OPS).await
}

/// What tells which journal entry is a checkout's own.
#[derive(Default)]
struct Origin {
    /// By its [`START_MARK`].
    mark: Option<String>,
    /// The commit that its start put it at. Only asked without a mark; None when it can't be told.
    start: Option<String>,
}

/// An `Err` when its mark can't be read.
async fn origin_of(repo: &Repo<'_>, path: &str) -> AppResult<Origin> {
    // The look at it tells why that can't be proven.
    let Ok(Some(git_dir)) = repo.own_git_dir(path).await else {
        return Ok(Origin::default());
    };
    let at = git_dir.join(START_MARK);
    let mark = off_thread(move || read_mark(&at)).await?;
    let start = match mark {
        Some(_) => None,
        None => start_of(repo.path, &git_dir).await,
    };
    Ok(Origin { mark, start })
}

/// The first commit that the checkout of `git_dir` was at; None when that can't be told.
async fn start_of(repo_path: &str, git_dir: &Path) -> Option<String> {
    let log = git_dir.join("logs/HEAD");
    match off_thread(move || ids_in_log(&log)).await.ok()? {
        Some(ids) => ids.lines().next().map(str::to_string),
        // Reftable, which has no such file. `git reflog` prints the newest first.
        None => {
            let history = head_history(repo_path, git_dir).await.ok()?;
            history.lines().last().map(str::to_string)
        }
    }
}

/// Whether a checkout is being started or finished at `now`, by its own entry, or without a mark by
/// any that can be its own; `named` are other checkouts' then. An `Err` when that can't be told.
async fn is_in_use(
    repo_path: &str,
    journal: &[FiledEntry],
    named: &[String],
    origin: &Origin,
    now: DateTime<Utc>,
) -> AppResult<bool> {
    let can_be_its = |found: &&FiledEntry| match &origin.mark {
        Some(id) => found.entry.id == *id,
        None => {
            let (tip, start) = (&found.entry.pre_op_tip, &origin.start);
            let is_near = tip.is_none() || start.is_none() || tip == start;
            found.is_ours && is_near && !named.contains(&found.entry.id)
        }
    };
    // None when its time can't be read.
    let is_young = |entry: &OpLogEntry| {
        let began = DateTime::parse_from_rfc3339(&entry.started_at).ok()?;
        let age = now.signed_duration_since(began).num_seconds();
        Some(age.unsigned_abs() < LONGEST_START.as_secs())
    };
    let entries: Vec<&FiledEntry> = journal.iter().filter(can_be_its).collect();
    let is_busy = |found: &&FiledEntry| {
        found.is_claimed
            || (found.entry.status == "pending" && is_young(&found.entry) == Some(true))
    };
    if entries.iter().any(is_busy) {
        return Ok(true);
    }
    // A check of the journal calls a start that still runs done, while a start that ended well has
    // moved its branch.
    for FiledEntry { entry, .. } in entries {
        if !matches!(&*entry.status, "pending" | "done") {
            continue;
        }
        let Some(is_young) = is_young(entry) else {
            let odd = "The journal doesn't say when this began.";
            return Err(AppError::Command(odd.to_string()));
        };
        if entry.status == "done" && is_young && is_at_its_start(repo_path, entry).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether the branch that `entry` moves is still where it was at the start.
async fn is_at_its_start(repo_path: &str, entry: &OpLogEntry) -> AppResult<bool> {
    let (Some(moved), Some(tip)) = (&entry.original_ref, &entry.pre_op_tip) else {
        let odd = "The journal doesn't say where this began.";
        return Err(AppError::Command(odd.to_string()));
    };
    Ok(tip_of(repo_path, moved).await?.as_ref() == Some(tip))
}

/// The commit that the branch `name` is at, in the spelling that the finishes look it up in.
async fn tip_of(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    match branch_spelling(repo_path, name, false).await? {
        BranchSpelling::Own { tip } | BranchSpelling::Twin { tip, .. } => Ok(Some(tip)),
        BranchSpelling::StoredAs(stored) => exact_branch_tip(repo_path, &stored).await,
        BranchSpelling::FoldedTwins { .. } | BranchSpelling::Missing => Ok(None),
    }
}

/// A checkout as one look found it.
struct Look {
    kept: KeptResolve,
    /// The whole of `MERGE_MSG`.
    message: Option<String>,
    comment: String,
    /// Git answers in its folder, and for this very checkout.
    is_proven: bool,
    /// The one in `kept.unread`, whose words are put together at the end.
    why: Option<Reason>,
    /// That git's own folder for it has a submodule's data. Told ahead of `why` where a way out could
    /// delete that, and else only where there is no other reason.
    data: Option<Reason>,
    /// Why a checkout that something else keeps can't be told whole. It keeps none by itself.
    late: Option<Reason>,
}

/// What a removal would destroy, as it is hashed. None for the clean-up, which asks only whether
/// there is anything.
struct Token(Option<Sha256>);

impl Token {
    fn asked() -> Self {
        Self(Some(Sha256::new()))
    }

    fn is_asked(&self) -> bool {
        self.0.is_some()
    }

    /// With its length ahead, so that two fields never read as one.
    fn add(&mut self, field: &[u8]) {
        if let Some(hash) = &mut self.0 {
            hash.update((field.len() as u64).to_le_bytes());
            hash.update(field);
        }
    }

    fn text(self) -> String {
        self.0.map(hex_of).unwrap_or_default()
    }
}

fn hex_of(hash: Sha256) -> String {
    let digest = hash.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

const NOT_ITS_RECORD: &str = "Git's data for this checkout can't be matched to its folder, so \
                              it can't be told what is in it.";
const NO_LEAF: &str = "Its folder isn't the one that GitDesktop made here, so it can't be told \
                       what is in it.";
const LOST_GIT: &str = "Its folder has lost its connection to the repository, so Git can't tell \
                        what was changed in it. Run `git worktree repair` in the repository to \
                        connect it again.";
const NO_GIT: &str = "Git doesn't take its folder for a checkout of its own, so it can't tell \
                      what was changed in it.";
/// For a folder in which git can't be asked. It writes the file again only where that is missing or
/// has no pointer in it, and never over a folder (measured, 2.51.1).
const CONNECT: &str = "If the `.git` in its folder is damaged or a folder, move it out, then run \
                       `git worktree repair` in the repository to connect it again.";
const NO_HEAD: &str = "Git doesn't say which commit this checkout is at.";
const SUBMODULE_DATA: &str = "It has a submodule with data of its own, and Git can't tell \
                              whether work in that would be lost.";
const NOT_CHECKED: &str = "Git was told not to check some files in it for changes, and at least \
                           one of them was changed.";
const LOOK_ALIKE: &str = "Some of its files have different names that look the same here, so this \
                          list can't name them all.";
const NOT_ALL_READ: &str = "Not everything in this checkout could be read.";
const NO_HISTORY: &str = "GitDesktop can't read its operation history, so it can't tell whether \
                          this is in use.";
const USE_UNKNOWN: &str = "GitDesktop can't tell whether this is in use.";
const LOOK_AGAIN: &str = "Close the programs that use its folder and open this list again.";

/// What the user can do about a reason, since Remove stays held for it.
#[derive(Clone, Copy)]
enum Way {
    /// Its own words name it, or there is none.
    Told,
    /// A program can be in the way. Deleting isn't safe, since the checkout may be in use.
    LookAgain,
    /// The same, and else to delete the checkout.
    LookAgainOrDelete,
    Delete,
    /// To delete it, once the user has the submodule's data that goes with it.
    DeleteWithData,
}

/// Why a checkout can't be told whole.
struct Reason {
    text: String,
    way: Way,
    /// Shown on a line of its own.
    error: Option<String>,
}

impl From<&str> for Reason {
    fn from(text: &str) -> Self {
        text.to_string().into()
    }
}

impl From<String> for Reason {
    fn from(text: String) -> Self {
        let (way, error) = (Way::Told, None);
        Self { text, way, error }
    }
}

impl Reason {
    fn with(text: &str, way: Way, error: Option<String>) -> Self {
        let text = text.to_string();
        Self { text, way, error }
    }

    fn unread(way: Way, error: &AppError) -> Self {
        Self::with(NOT_ALL_READ, way, Some(error_line(error)))
    }

    /// As the list shows it for `kept`. `is_ours`: the folder is proven to be this checkout's, or is
    /// gone and git's record names it; of any other nobody is told to delete it. What is damaged
    /// can be in git's own folder for the checkout, which outlasts the other, so git's removal is
    /// named too (measured with each such file damaged, 2.51.1); it refuses a locked checkout.
    fn told(self, kept: &KeptResolve, is_ours: bool, is_locked: bool) -> String {
        let path = &kept.worktree_path;
        let unlock = match is_locked {
            true => format!("`git worktree unlock \"{path}\"` and then "),
            false => String::new(),
        };
        let clear =
            format!("run {unlock}`git worktree remove --force \"{path}\"` in the repository.");
        let delete = |once: &str| {
            format!(
                "{once} you have what you need from it, delete its folder by hand, then {clear}"
            )
        };
        let way = match (self.way, kept.is_folder_gone) {
            // Git's record can be that of a checkout in use, too.
            (Way::Told, _) | (Way::LookAgain, true) => None,
            (Way::LookAgain, false) => Some(LOOK_AGAIN.to_string()),
            _ if !is_ours => None,
            (Way::DeleteWithData, is_gone) => {
                let first = match is_gone {
                    true => "",
                    // By itself: git for Windows up to 2.53 deletes through a junction in it.
                    false => "delete the folder of this checkout, then ",
                };
                Some(format!(
                    "Once you have what you need from it, {first}{clear}"
                ))
            }
            (_, true) => Some(format!("To clear what Git still keeps of it, {clear}")),
            (Way::LookAgainOrDelete, false) => {
                let delete = delete("once");
                Some(format!("{LOOK_AGAIN} If that doesn't help: {delete}"))
            }
            (Way::Delete, false) => Some(delete("Once")),
        };
        let way = way.map(|way| format!(" {way}")).unwrap_or_default();
        let error = self.error.map(|line| format!("\n{line}"));
        format!("{}{way}{}", self.text, error.unwrap_or_default())
    }
}

/// Why the checkout isn't removed over the repository at `path` in it, whose commits would go too.
fn other_repository(path: &str) -> String {
    format!(
        "It has another Git repository in it, “{path}”, and work that is only in there would be \
         lost with it. Once no other repository is in it, GitDesktop can remove it."
    )
}

/// The reason of [`SUBMODULE_DATA`]. `git_dir` is git's folder for the checkout, once its own is
/// gone: that data is in there.
fn submodule_data(git_dir: Option<&Path>) -> Reason {
    let Some(git_dir) = git_dir else {
        return Reason::with(SUBMODULE_DATA, Way::DeleteWithData, None);
    };
    let at = git_dir.join("modules").to_string_lossy().into_owned();
    let at = if cfg!(windows) {
        at.replace('\\', "/")
    } else {
        at
    };
    let text = format!("{SUBMODULE_DATA} That data is in {at}.");
    Reason::with(&text, Way::DeleteWithData, None)
}

/// The line of `text` that says what went wrong.
fn first_error_line(text: &str) -> &str {
    let lines = || text.lines().map(str::trim).filter(|line| !line.is_empty());
    let is_error = |line: &&str| line.starts_with("fatal:") || line.starts_with("error:");
    lines()
        .find(is_error)
        .or_else(|| lines().next())
        .unwrap_or("")
}

/// The line of `stderr`, from a run of git that succeeded, that says what it warned of.
fn warning_in(stderr: &str) -> Option<String> {
    let line = first_error_line(stderr);
    (!line.is_empty()).then(|| line.to_string())
}

/// The line of `error` that says what went wrong.
fn error_line(error: &AppError) -> String {
    let text = match error {
        AppError::Git { stderr, .. } if !stderr.trim().is_empty() => stderr.clone(),
        other => other.to_string(),
    };
    first_error_line(&text).to_string()
}

/// `lead` with the reason of `error` below it.
fn with_reason(lead: &str, error: &AppError) -> String {
    format!("{lead}\n{}", error_line(error))
}

impl Look {
    /// Notes why the checkout can't be told whole. The first reason is the one that is shown.
    fn note(&mut self, why: impl Into<Reason>) {
        if self.why.is_none() {
            let why = why.into();
            self.kept.unread = Some(why.text.clone());
            self.why = Some(why);
        }
    }

    /// As [`Self::note`], for a submodule's data. A doubt from before, about use, stays ahead of it.
    fn note_data(&mut self, why: Reason) {
        if self.why.is_none() {
            self.kept.unread = Some(why.text.clone());
            self.data = Some(why);
        }
    }

    /// As [`Self::note`], for what keeps no checkout by itself.
    fn note_late(&mut self, why: impl Into<Reason>) {
        self.late.get_or_insert_with(|| why.into());
    }

    /// Notes that git only warned of something that it couldn't read.
    fn note_warning(&mut self, warning: String) {
        let way = Way::LookAgainOrDelete;
        self.note(Reason::with(NOT_ALL_READ, way, Some(warning)));
    }

    /// `read`'s value; its error is noted.
    fn take<T>(&mut self, read: AppResult<T>) -> Option<T> {
        read.map_err(|e| self.note(Reason::unread(Way::LookAgainOrDelete, &e)))
            .ok()
    }
}

/// Whether two of `names` are shown as one.
fn look_alike<'n>(names: impl Iterator<Item = &'n [u8]>) -> bool {
    let names: BTreeSet<&[u8]> = names.collect();
    let shown: BTreeSet<Cow<str>> = names.iter().map(|n| String::from_utf8_lossy(n)).collect();
    shown.len() != names.len()
}

/// Looks at the checkout of `record`. None when nothing keeps it: the clean-up, the list and the
/// user's removal all go by this. Each read that fails, `origin`'s too, is noted in `unread`, and
/// the rest goes on; `doubt` is one from before. Without a `token` to fill it reads no file for one,
/// and it ends early when git's own folder for the checkout already gave any reason to keep it.
async fn look_at(
    repo: &Repo<'_>,
    record: &WorktreeRecord,
    origin: &AppResult<Origin>,
    doubt: Option<Reason>,
    mut token: Token,
) -> Option<Look> {
    let path = record.path.as_str();
    let name = Path::new(path).file_name().unwrap_or_default();
    let name = name.to_string_lossy();
    let mut look = Look {
        kept: KeptResolve {
            worktree_path: path.to_string(),
            worktree_id: name.strip_prefix("gd-resolve-").unwrap_or(&name).into(),
            token: String::new(),
            label: None,
            message_line: None,
            started_at: None,
            folder_since: None,
            in_progress: false,
            is_folder_gone: is_gone(Path::new(path)),
            conflicts: Vec::new(),
            edited: Vec::new(),
            merged: Vec::new(),
            ignored: Vec::new(),
            commits: Vec::new(),
            commit_count: 0,
            unread: None,
            resume: None,
            resume_hold: None,
        },
        message: None,
        comment: "#".to_string(),
        is_proven: false,
        why: None,
        data: None,
        late: None,
    };
    if let Some(doubt) = doubt {
        look.note(doubt);
    }
    if let Err(e) = origin {
        // Without its mark nothing says whether it is in use.
        look.note(Reason::unread(Way::LookAgain, e));
    }
    let own = repo.own_git_dir(path).await;
    let own = look.take(own).flatten();
    match &own {
        Some(git_dir) => {
            let git_dir = git_dir.clone();
            look.fill(repo, record, git_dir, &mut token).await;
        }
        None => look.note(NOT_ITS_RECORD),
    }
    if look.kept.is_empty() {
        return None;
    }
    let is_ours = look.is_proven || (look.kept.is_folder_gone && own.is_some());
    if let Some(why) = look.late.take() {
        look.note(why);
    }
    if is_ours || look.why.is_none() {
        look.why = look.data.take().or(look.why);
    }
    if let Some(why) = look.why.take() {
        let is_locked = own.is_some_and(|git_dir| !is_gone(&git_dir.join("locked")));
        look.kept.unread = Some(why.told(&look.kept, is_ours, is_locked));
    }
    look.kept.token = token.text();
    Some(look)
}

/// Whether the clean-up may take what `listed` has at `path`: [`look_at`] finds nothing that keeps
/// it, and it is neither being started nor finished. Any doubt is a no.
pub(super) async fn may_sweep(repo_path: &str, listed: &[WorktreeRecord], path: &str) -> bool {
    let record = listed.iter().find(|record| record.path == path);
    let (Some(record), Ok(repo)) = (record, Repo::of(repo_path).await) else {
        return false;
    };
    let origins = [origin_of(&repo, path).await];
    let is_free = async || {
        let paths = listed.iter().map(|record| record.path.clone()).collect();
        let journal = Box::pin(journal_of(repo_path, paths, &origins)).await;
        match (&origins[0], journal) {
            (Ok(origin), Ok(journal)) => !is_removal_held(repo_path, &journal, origin).await,
            _ => false,
        }
    };
    // Before the look too: a start can stop on its conflicts after it, and isn't in use from then on.
    if !is_free().await {
        return false;
    }
    let look = Box::pin(look_at(&repo, record, &origins[0], None, Token(None))).await;
    look.is_none() && is_free().await
}

impl Look {
    /// Reads what the checkout holds, `git_dir` being git's own folder for it. What is in progress
    /// first: a finish elsewhere commits, which ends that and moves HEAD, before it moves the branch.
    async fn fill(
        &mut self,
        repo: &Repo<'_>,
        record: &WorktreeRecord,
        git_dir: PathBuf,
        token: &mut Token,
    ) {
        let path = record.path.as_str();
        let repo_path = repo.path;
        // First, so that only a doubt about use is there before it: the way out of another reason can
        // delete that data.
        let modules = git_dir.join("modules");
        let has_modules = off_thread(move || modules.try_exists()).await;
        if self.take(has_modules.map_err(AppError::from)) == Some(true) {
            let is_gone = self.kept.is_folder_gone;
            self.note_data(submodule_data(is_gone.then_some(&git_dir)));
        }
        match &repo.comment {
            Ok(comment) => self.comment = comment.clone(),
            // The repository's settings are at fault, and deleting a checkout is no help there.
            Err(e) => self.note(Reason::unread(Way::Told, e)),
        }
        let from = git_dir.clone();
        let data = off_thread(move || GitData::read(&from)).await;
        let mut data = self.take(data.map_err(AppError::from)).unwrap_or_default();
        let tables = marks_in_tables(repo_path, &git_dir).await;
        for (mark, id) in self.take(tables).unwrap_or_default() {
            data.marks.push(mark);
            data.heads.push(id);
        }
        self.kept.in_progress = !data.marks.is_empty();
        self.kept.folder_since = data.since.take();
        // Before it is decoded, so that no change of it goes unseen.
        token.add(data.message.as_deref().unwrap_or_default());
        token.add(data.squash_message.as_deref().unwrap_or_default());
        let message = data.message.take();
        self.message = message.map(|text| String::from_utf8_lossy(&text).into_owned());
        let line = self.message.as_deref().and_then(|text| text.lines().next());
        let is_told = |line: &&str| !line.trim().is_empty() && !line.starts_with(&self.comment);
        self.kept.message_line = line.filter(is_told).map(|line| line.trim_end().to_string());
        for mark in &data.marks {
            token.add(mark.as_bytes());
        }
        if !token.is_asked() && !self.kept.is_empty() {
            return;
        }

        let head = if self.kept.is_folder_gone {
            self.fill_staged(repo_path, &git_dir, token).await;
            record.head.clone()
        } else if self.is_readable(repo_path, path, &git_dir).await {
            self.fill_files(path, data.stop_tree.take(), token).await;
            let head = worktree_head(path).await;
            self.take(head)
        } else {
            record.head.clone()
        };
        let Some(head) = head else {
            self.note(Reason::with(NO_HEAD, Way::Delete, None));
            return;
        };
        token.add(head.as_bytes());
        // Newest first, and never a commit ahead of what was built on it.
        let shape = ["--date-order", UTF8, "--format=%H%x00%s"];
        let named = data.commits_named(repo_path, &git_dir, &self.comment).await;
        let (named, warning) = self.take(named).unwrap_or_default();
        if let Some(warning) = warning {
            self.note_warning(warning);
        }
        let from = [vec![head], named].concat();
        let told = unheld_commits(repo_path, &git_dir, &from.join("\n"), &shape).await;
        let told = self.take(told).unwrap_or_default();
        let commits: Vec<KeptCommit> = told
            .lines()
            .filter_map(|line| line.split_once('\0'))
            .map(|(id, subject)| KeptCommit {
                id: id.to_string(),
                subject: subject.to_string(),
            })
            .collect();
        for commit in &commits {
            token.add(commit.id.as_bytes());
        }
        self.kept.commit_count = commits.len().try_into().unwrap_or(u32::MAX);
        self.kept.commits = commits;
        self.kept.commits.truncate(NAMED_COMMITS);
    }

    /// Whether git can be asked in the folder at `path`, and answers there for `git_dir`; if not,
    /// why is noted. Else it would answer for a repository around it, for what a link leads to, or
    /// for the repository that this one is a copy of.
    async fn is_readable(&mut self, repo_path: &str, path: &str, git_dir: &Path) -> bool {
        if !is_own_resolve_leaf(path) {
            self.note(NO_LEAF);
        } else if has_lost_its_git(path) {
            let has_work = Box::pin(has_work_without_git(repo_path, git_dir, path)).await;
            match self.take(has_work) {
                Some(true) => self.note(LOST_GIT),
                // What a removal left of it, which the clean-up finishes.
                Some(false) => self.note_late(LOST_GIT),
                None => {}
            }
        } else {
            match has_no_usable_git(path).await {
                Ok(false) => {
                    let led = absolute_git_dir_strict(path).await;
                    let own = git_dir.to_string_lossy();
                    match self.take(led) {
                        Some(led) if is_one_place(&led.to_string_lossy(), &own) => {
                            self.is_proven = true;
                            return true;
                        }
                        Some(_) => self.note(NOT_ITS_RECORD),
                        None => {}
                    }
                }
                Ok(true) => self.note(format!("{NO_GIT} {CONNECT}")),
                Err(e) => {
                    let text = format!("{NOT_ALL_READ} {CONNECT}");
                    self.note(Reason::with(&text, Way::Told, Some(error_line(&e))));
                }
            }
        }
        false
    }

    /// Reads the files of the checkout at `path`. `stop_tree` is what git put on disk when it
    /// stopped, if that is known. What the token is made of is read first: an edit in between is
    /// then told, or makes the token an old one.
    async fn fill_files(&mut self, path: &str, stop_tree: Option<String>, token: &mut Token) {
        let status = status_of(path, &[], None).await;
        let mut entries = match self.take(status) {
            Some(Status { entries, warning }) => {
                // Asked for every new file, git names a folder only for a repository.
                let is_repository = |e: &&Entry| e.kind == Kind::New && e.path.ends_with(b"/");
                if let Some(inside) = entries.iter().find(is_repository) {
                    self.note(other_repository(&inside.shown()));
                }
                if let Some(warning) = warning {
                    self.note_warning(warning);
                }
                entries
            }
            None => Vec::new(),
        };
        for entry in &entries {
            token.add(&entry.record);
        }
        if token.is_asked() {
            let top = PathBuf::from(path);
            let stamps = off_thread(move || Ok((stamps_of(&top, &entries), entries))).await;
            let Some((stamps, back)) = self.take(stamps.map_err(AppError::from)) else {
                return;
            };
            entries = back;
            match stamps {
                Ok(stamps) => token.add(&stamps),
                // The clean-up doesn't read these, so they can't be what keeps the checkout.
                Err(e) => {
                    self.note_late(Reason::unread(Way::LookAgainOrDelete, &AppError::from(e)));
                }
            }
        }
        #[cfg(test)]
        run_between_reads();

        let index = index_in(path, &[]).await;
        let index = self.take(index).unwrap_or_default();
        let inside = repository_in_folder_of(path, &index.staged).await;
        if let Some(inside) = self.take(inside).flatten() {
            self.note(other_repository(&inside));
        }
        let inside = bare_repository_in(path, &entries).await;
        if let Some(inside) = self.take(inside).flatten() {
            self.note(other_repository(&inside));
        }
        let unmerged = conflicts_of(&index.staged);
        let unsaved = unsaved_paths(path, true).await;
        let unsaved = self.take(unsaved).unwrap_or_default().0;
        let since_stop = match stop_tree {
            Some(tree) => staged_since(path, &[], &tree).await.ok(),
            None => None,
        };
        let is_ignored = |entry: &&Entry| entry.kind == Kind::Ignored;
        let (ignored, others): (Vec<&Entry>, Vec<&Entry>) = entries.iter().partition(is_ignored);
        let names = others.iter().map(|entry| &entry.path);
        let names = names.chain(since_stop.iter().flatten()).chain(&unmerged);
        let names = names.map(Vec::as_slice);
        if look_alike(names.clone()) {
            self.note(Reason::with(LOOK_ALIKE, Way::Delete, None));
        } else if look_alike(names.chain(ignored.iter().map(|entry| &entry.path[..]))) {
            self.note_late(Reason::with(LOOK_ALIKE, Way::Delete, None));
        }
        let conflicts = shown(&unmerged);
        let found = Found {
            conflicts: &conflicts,
            unsaved,
            entries: &entries,
        };
        let since_stop = since_stop.as_ref().map(shown);
        (self.kept.edited, self.kept.merged) = found.split(path, since_stop).await;
        self.kept.ignored = ignored.into_iter().map(Entry::shown).collect();
        self.kept.ignored.sort();
        self.kept.conflicts = conflicts.into_iter().collect();
        let is_hiding = has_files_in_link_of(path, &index.staged).await;
        if self.take(is_hiding) == Some(true) {
            self.note(submodule_data(None));
        }
        let is_hiding = has_edit_unchecked(path, &[], index.unchecked).await;
        if self.take(is_hiding) == Some(true) {
            self.note(Reason::with(NOT_CHECKED, Way::Delete, None));
        }
    }

    /// Reads what is staged in a checkout whose folder is gone: git's own folder for it, `git_dir`,
    /// still has the index. The token's part first, as in [`Self::fill_files`].
    async fn fill_staged(&mut self, repo_path: &str, git_dir: &Path, token: &mut Token) {
        let own = format!("--git-dir={}", git_dir.to_string_lossy());
        if token.is_asked() {
            let index = index_in(repo_path, &[&own]).await;
            if let Some(index) = self.take(index) {
                token.add(&index.staged);
            }
        }
        #[cfg(test)]
        run_between_reads();

        let index = index_in(repo_path, &[&own]).await;
        let conflicts = conflicts_of(&self.take(index).unwrap_or_default().staged);
        let staged = staged_without_folder(repo_path, git_dir).await;
        let staged = self.take(staged).unwrap_or_default();
        if look_alike(staged.union(&conflicts).map(Vec::as_slice)) {
            self.note(Reason::with(LOOK_ALIKE, Way::Delete, None));
        }
        let edited = staged.difference(&conflicts).cloned().collect();
        self.kept.edited = shown(&edited).into_iter().collect();
        self.kept.conflicts = shown(&conflicts).into_iter().collect();
    }
}

#[cfg(test)]
thread_local! {
    /// Runs once in this thread's next look, after the reads that make the token.
    static BETWEEN_READS: std::cell::Cell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn run_between_reads() {
    if let Some(act) = BETWEEN_READS.take() {
        act();
    }
}

/// What git's own folder for a checkout says.
#[derive(Default)]
struct GitData {
    marks: Vec<&'static str>,
    since: Option<String>,
    message: Option<Vec<u8>>,
    /// `SQUASH_MSG`, which the user can have written in.
    squash_message: Option<Vec<u8>>,
    stop_tree: Option<String>,
    /// The ids in the [`STATE_HEADS`].
    heads: Vec<String>,
    /// The commits still to be picked or reverted, one to a line.
    todo: Option<String>,
}

/// What a merge, a pick, a revert and a rebase that stopped name commits by: the other side's, and
/// the user's edits that git put away at the start.
const STATE_HEADS: [&str; 6] = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "MERGE_AUTOSTASH",
    "rebase-merge/autostash",
    "rebase-apply/autostash",
];

impl GitData {
    fn read(git_dir: &Path) -> std::io::Result<Self> {
        let bytes_of = |file: &str| match std::fs::read(git_dir.join(file)) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            bytes => bytes.map(Some),
        };
        let text_of = |file: &str| {
            let bytes = bytes_of(file)?;
            Ok::<_, std::io::Error>(bytes.map(|text| String::from_utf8_lossy(&text).into_owned()))
        };
        let mut marks = Vec::new();
        for mark in UNFINISHED_MARKS {
            if git_dir.join(mark).try_exists()? {
                marks.push(mark);
            }
        }
        let mut heads = Vec::new();
        for file in STATE_HEADS {
            for id in text_of(file)?.unwrap_or_default().lines() {
                let odd = "Git's note of a commit that this checkout needs can't be read.";
                let id = full_object_id(id.trim());
                heads.push(id.map_err(|_| std::io::Error::new(ErrorKind::InvalidData, odd))?);
            }
        }
        Ok(Self {
            marks,
            since: made_at(git_dir),
            message: bytes_of("MERGE_MSG")?,
            squash_message: bytes_of("SQUASH_MSG")?,
            stop_tree: tree_of_stop(git_dir),
            heads,
            todo: text_of("sequencer/todo")?,
        })
    }

    /// The commits that the checkout's own merge, pick or revert names, or a ref that is its alone:
    /// once a branch is deleted, these names can be the last. One that git no longer has is left out.
    /// With git's warning: it only warns, with exit 0, about a ref that it can't read (measured, git
    /// 2.51.1), so a commit can be missing then.
    async fn commits_named(
        &self,
        repo_path: &str,
        git_dir: &Path,
        comment: &str,
    ) -> AppResult<(Vec<String>, Option<String>)> {
        let own = format!("--git-dir={}", git_dir.to_string_lossy());
        let mut ids = self.heads.clone();
        // Those that git keeps for each checkout by itself (measured, 2.51.1). A start names the
        // commit that it merges in the first.
        let args = [
            &own,
            "for-each-ref",
            "--format=%(objectname)",
            "refs/worktree/",
            "refs/bisect/",
            "refs/rewritten/",
        ];
        let refs = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
        ids.extend(refs.stdout_lossy().lines().map(str::to_string));
        let warning = warning_in(&refs.stderr);

        let mut asked = Vec::new();
        for line in self.todo.as_deref().unwrap_or_default().lines() {
            if line.trim().is_empty() || line.starts_with(comment) {
                continue;
            }
            // `pick <abbreviated id> <subject>`.
            let id = line.split_whitespace().nth(1).unwrap_or_default();
            if id.len() < 4 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                let odd = "Git's list of the commits to go on with has a line that can't be read.";
                return Err(AppError::Command(odd.to_string()));
            }
            // Never as a revision, which reads a branch or tag of that name first.
            asked.push(format!("--disambiguate={id}"));
        }
        // In parts, since Windows limits a command line.
        for part in asked.chunks(200) {
            let part = part.iter().map(String::as_str);
            let args: Vec<&str> = ["rev-parse"].into_iter().chain(part).collect();
            let found = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
            ids.extend(found.stdout_lossy().lines().map(str::to_string));
        }
        if ids.is_empty() {
            return Ok((ids, warning));
        }
        let args = ["cat-file", "--batch-check=%(objectname) %(objecttype)"];
        let asked = ids.join("\n") + "\n";
        let found = run_git_input(Some(repo_path), &args, Some(&asked), DEFAULT_TIMEOUT).await?;
        let found = found.stdout_lossy();
        let found = found.lines().filter_map(|line| line.split_once(' '));
        let commits = found.filter(|(_, kind)| matches!(*kind, "commit" | "tag"));
        Ok((commits.map(|(id, _)| id.to_string()).collect(), warning))
    }
}

/// When git made the checkout: the time of its log's first line, or of the file that records its
/// place. Each can be later than that, after an expiry or a repair, and neither earlier.
fn made_at(git_dir: &Path) -> Option<String> {
    let log = std::fs::read(git_dir.join("logs/HEAD")).unwrap_or_default();
    let line = log.split(|&b| b == b'\n').next().unwrap_or_default();
    // `<old id> <new id> <who> <seconds> <zone><TAB>message`.
    let about = line.split(|&b| b == b'\t').next().unwrap_or_default();
    let seconds = about.rsplit(|&b| b == b' ').nth(1);
    let seconds = seconds.and_then(|field| std::str::from_utf8(field).ok()?.parse().ok());
    let logged = seconds.and_then(|seconds| DateTime::from_timestamp(seconds, 0));
    let recorded = std::fs::metadata(git_dir.join("gitdir")).and_then(|file| file.modified());
    let recorded = recorded.ok().map(DateTime::<Utc>::from);
    let first = logged.into_iter().chain(recorded).min()?;
    Some(first.to_rfc3339_opts(SecondsFormat::Secs, true))
}

/// The tree that git put on disk when it stopped, as far as file times can tell: it writes
/// `MERGE_MSG` right after `AUTO_MERGE`, while a stash that is popped later writes a newer tree
/// with the user's own edits in it. None where that isn't sure.
fn tree_of_stop(git_dir: &Path) -> Option<String> {
    let written = |file: &str| -> Option<SystemTime> {
        let file = std::fs::metadata(git_dir.join(file)).ok()?;
        file.modified().ok()
    };
    let ahead = written("MERGE_MSG")?.duration_since(written("AUTO_MERGE")?);
    ahead.ok().filter(|ahead| *ahead <= TREE_AHEAD_OF_MESSAGE)?;
    let tree = std::fs::read_to_string(git_dir.join("AUTO_MERGE")).ok()?;
    full_object_id(tree.trim()).ok()
}

/// The index of a checkout.
#[derive(Default)]
struct Index {
    /// As `git ls-files --stage -z` prints it: `mode blob stage<TAB>path`, NUL-ended.
    staged: Vec<u8>,
    /// The files among them that git's status leaves out, for their assume-unchanged or their
    /// skip-worktree bit, each with its blob.
    unchecked: Vec<(Vec<u8>, String)>,
    /// Those with the second bit.
    skipped: BTreeSet<Vec<u8>>,
}

/// The index of the checkout that git finds in `folder` with the options `lead`. A failed read is
/// an `Err`, since an empty one would read as all resolved.
async fn index_in(folder: &str, lead: &[&str]) -> AppResult<Index> {
    let args = [lead, &["ls-files", "-v", "--stage", "-z"]].concat();
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?;
    let odd = || AppError::Command("Git's index has a line that can't be read.".to_string());
    let mut index = Index::default();
    for line in out
        .stdout
        .split(|&b| b == 0)
        .filter(|line| !line.is_empty())
    {
        // `H ` ahead of each, in lower case under the first bit, or `S ` under the second.
        let [mark, b' ', entry @ ..] = line else {
            return Err(odd());
        };
        index.staged.extend(entry);
        index.staged.push(0);
        let is_link = entry.starts_with(b"160000 ");
        if !is_link && (*mark == b'S' || mark.is_ascii_lowercase()) {
            let tab = entry.iter().position(|&b| b == b'\t').ok_or_else(odd)?;
            let about = String::from_utf8_lossy(&entry[..tab]);
            let blob = about.split(' ').nth(1).ok_or_else(odd)?.to_string();
            let name = entry[tab + 1..].to_vec();
            if mark.eq_ignore_ascii_case(&b'S') {
                index.skipped.insert(name.clone());
            }
            index.unchecked.push((name, blob));
        }
    }
    Ok(index)
}

/// `names` from git's bytes, as they are shown.
fn shown(names: &BTreeSet<Vec<u8>>) -> BTreeSet<String> {
    let names = names.iter().map(|name| String::from_utf8_lossy(name));
    names.map(Cow::into_owned).collect()
}

/// The path of each entry of `staged`.
fn names_of(staged: &[u8]) -> impl Iterator<Item = &[u8]> {
    staged.split(|&b| b == 0).filter_map(|entry| {
        let tab = entry.iter().position(|&b| b == b'\t')?;
        Some(&entry[tab + 1..])
    })
}

/// The unmerged paths of `staged`, which has one entry for each side that has the path.
fn conflicts_of(staged: &[u8]) -> BTreeSet<Vec<u8>> {
    let paths = staged.split(|&b| b == 0).filter_map(|entry| {
        let tab = entry.iter().position(|&b| b == b'\t')?;
        let is_unmerged = !entry[..tab].ends_with(b" 0");
        is_unmerged.then(|| entry[tab + 1..].to_vec())
    });
    paths.collect()
}

#[derive(Debug, PartialEq)]
enum Kind {
    Changed {
        /// What the index has for it.
        blob: String,
        /// The file on disk isn't that one.
        is_off_index: bool,
        /// Nor is its mode, or it isn't there.
        is_off_mode: bool,
    },
    Unmerged,
    New,
    Ignored,
}

/// One record of git's status.
struct Entry {
    kind: Kind,
    /// From the top. A name needn't be UTF-8.
    path: Vec<u8>,
    record: Vec<u8>,
}

impl Entry {
    fn shown(&self) -> String {
        String::from_utf8_lossy(&self.path).into_owned()
    }

    /// None for a record of a kind that git wasn't asked for.
    fn read(record: &[u8]) -> Option<Self> {
        let fields = |count| record.splitn(count, |&b| b == b' ').collect::<Vec<_>>();
        let (kind, path) = match record.first()? {
            b'?' => (Kind::New, *fields(2).get(1)?),
            b'!' => (Kind::Ignored, *fields(2).get(1)?),
            // `1 XY sub mH mI mW hH hI path`.
            b'1' => {
                let [_, xy, _, _, in_index, on_disk, _, blob, path] = fields(9)[..] else {
                    return None;
                };
                let is_off_index = xy.last() != Some(&b'.');
                let kind = Kind::Changed {
                    blob: String::from_utf8_lossy(blob).into_owned(),
                    is_off_index,
                    is_off_mode: is_off_index && in_index != on_disk,
                };
                (kind, path)
            }
            // Two fields more.
            b'u' => (Kind::Unmerged, *fields(11).get(10)?),
            _ => return None,
        };
        Some(Self {
            kind,
            path: path.to_vec(),
            record: record.to_vec(),
        })
    }
}

struct Status {
    entries: Vec<Entry>,
    /// Git only warns, with exit 0, about a folder that it can't open (measured, git 2.51.1), so
    /// any word of it means that something can be missing.
    warning: Option<String>,
}

/// Git's status of the checkout at `path`, with every new file by itself and the ignored ones. Git
/// finds it with the options `lead`, and its index at `index` where that isn't its own.
async fn status_of(path: &str, lead: &[&str], index: Option<&PrivateIndex>) -> AppResult<Status> {
    let status = [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
        "--no-renames",
    ];
    let args = [lead, &status].concat();
    let envs: Vec<(&str, &str)> = index.iter().map(|index| index.env()).collect();
    let out = run_git_raw_env(Some(path), &args, &envs, DEFAULT_TIMEOUT).await?;
    let out = out.exit_verdict()?;
    let records = out.stdout.split(|&b| b == 0);
    // A header: `status.showStash` adds one, which says nothing of this checkout.
    let records = records.filter(|record| !record.is_empty() && !record.starts_with(b"# "));
    let entries: Option<Vec<Entry>> = records.map(Entry::read).collect();
    let odd = || AppError::Command("Git's status has a line that can't be read.".to_string());
    Ok(Status {
        entries: entries.ok_or_else(odd)?,
        warning: warning_in(&out.stderr),
    })
}

/// The changed files of a checkout, before they are told apart.
struct Found<'a> {
    conflicts: &'a BTreeSet<String>,
    /// As [`unsaved_paths`] gives them, which alone says what counts as changed.
    unsaved: Vec<String>,
    entries: &'a [Entry],
}

impl Found<'_> {
    /// What was changed since git stopped or is new, and what is exactly as git's merge left it.
    /// Any doubt makes a path one of the first. `since_stop` is what was staged since, if known.
    async fn split(
        self,
        top: &str,
        since_stop: Option<BTreeSet<String>>,
    ) -> (Vec<String>, Vec<String>) {
        let is_new = |entry: &&Entry| entry.kind == Kind::New;
        let new: BTreeSet<String> = self
            .entries
            .iter()
            .filter(is_new)
            .map(Entry::shown)
            .collect();
        // A new folder is one path there, and its files are told one by one here.
        let is_told = |path: &String| {
            let is_folder = path.ends_with('/');
            new.contains(path) || (is_folder && new.iter().any(|file| file.starts_with(path)))
        };
        let changed = self.unsaved.into_iter();
        let changed: BTreeSet<String> = changed
            .filter(|path| !self.conflicts.contains(path) && !is_told(path))
            .collect();
        let Some(staged) = since_stop else {
            return (changed.union(&new).cloned().collect(), Vec::new());
        };
        // Everything else is staged as git left it, so only the file on disk can differ.
        let (mut edited, mut same_mode) = (BTreeSet::new(), Vec::new());
        let mut known = BTreeSet::new();
        for entry in self.entries {
            let Kind::Changed {
                blob,
                is_off_index,
                is_off_mode,
            } = &entry.kind
            else {
                continue;
            };
            let path = entry.shown();
            if *is_off_mode || std::str::from_utf8(&entry.path).is_err() {
                edited.insert(path.clone());
            } else if *is_off_index {
                same_mode.push((path.clone(), blob.clone()));
            }
            known.insert(path);
        }
        edited.extend(changed_on_disk(top, same_mode).await);
        edited.extend(changed.difference(&known).cloned());
        // A file that git shows as changed from the start is nobody's edit.
        edited.retain(|path| changed.contains(path));
        edited.extend(new);
        // The one edit that git's status can't show: a conflict resolved as HEAD has it.
        edited.extend(staged.difference(self.conflicts).cloned());
        let merged = changed.difference(&edited).cloned().collect();
        (edited.into_iter().collect(), merged)
    }
}

/// The paths whose staged version isn't the one in `tree`, in the checkout that git finds in
/// `folder` with the options `lead`.
async fn staged_since(folder: &str, lead: &[&str], tree: &str) -> AppResult<BTreeSet<Vec<u8>>> {
    let compare = [
        "diff-index",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        "--ignore-submodules=none",
        tree,
        "--",
    ];
    let args = [lead, &compare].concat();
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?;
    let paths = out
        .stdout
        .split(|&b| b == 0)
        .filter(|path| !path.is_empty());
    Ok(paths.map(<[u8]>::to_vec).collect())
}

/// What is staged, unmerged paths too, in a checkout that git can only be asked about in its own
/// folder for it, `git_dir`. Nothing without an index, where git would name every file.
async fn staged_without_folder(repo_path: &str, git_dir: &Path) -> AppResult<BTreeSet<Vec<u8>>> {
    let index = git_dir.join("index");
    if !off_thread(move || index.try_exists()).await? {
        return Ok(BTreeSet::new());
    }
    let own = format!("--git-dir={}", git_dir.to_string_lossy());
    staged_since(repo_path, &[&own], "HEAD").await
}

/// Whether a checkout that lost its `.git` holds work, or may: staged, as a changed or new file in
/// what is `left` of its folder, or as another repository there. A file that is missing is no work,
/// since a removal that was cut off leaves the folder so.
async fn has_work_without_git(repo_path: &str, git_dir: &Path, left: &str) -> AppResult<bool> {
    if !staged_without_folder(repo_path, git_dir).await?.is_empty() {
        return Ok(true);
    }
    let index = git_dir.join("index");
    let (at, top) = (index.clone(), PathBuf::from(left));
    if !off_thread(move || at.try_exists()).await? {
        // Nothing says which files are git's own then.
        return Ok(off_thread(move || has_any_file(&top)).await?);
    }
    let own = format!("--git-dir={}", git_dir.to_string_lossy());
    let around = format!("--work-tree={left}");
    let lead = [own.as_str(), around.as_str()];
    let Index {
        staged,
        unchecked,
        skipped,
    } = index_in(left, &lead).await?;
    if has_files_in_link_of(left, &staged).await?
        || has_file_for_link_of(left, &staged).await?
        || repository_in_folder_of(left, &staged).await?.is_some()
        || has_edit_unchecked(left, &lead, unchecked).await?
    {
        return Ok(true);
    }
    // The new ones are asked for below.
    let options = ["--untracked-files=no", "--ignore-submodules=all"];
    let changed = unsaved_in(left, &lead, &options, true).await?.0;
    let at = top.clone();
    let is_there = move || {
        for name in changed {
            // Decoded, it can't be looked up.
            let is_odd = name.contains('\u{fffd}');
            if is_odd || !matches!(spot_of(&at, name.as_bytes())?, Spot::Absent) {
                return Ok(true);
            }
        }
        Ok(false)
    };
    if off_thread(is_there).await? {
        return Ok(true);
    }
    let index = index_with_lost_lists(&top, &lead, index, staged, skipped).await?;
    let Status { entries, warning } = status_of(left, &lead, index.as_ref()).await?;
    let has_new = entries.iter().any(|entry| entry.kind == Kind::New);
    Ok(warning.is_some() || has_new || bare_repository_in(left, &entries).await?.is_some())
}

/// A copy of `index` by which git reads each list of ignored files that `top` lost from the index, as
/// it does one that a sparse checkout left out (measured, 2.51.1): else what it ignored reads as
/// new. None when `top` has all of them. `staged` and `skipped` are the index's, and git finds the
/// checkout with the options `lead`.
async fn index_with_lost_lists(
    top: &Path,
    lead: &[&str],
    index: PathBuf,
    staged: Vec<u8>,
    skipped: BTreeSet<Vec<u8>>,
) -> AppResult<Option<PrivateIndex>> {
    let at = top.to_path_buf();
    let find = move || {
        let mut lost = Vec::new();
        for name in names_of(&staged) {
            let is_list = name == b".gitignore" || name.ends_with(b"/.gitignore");
            let is_list = is_list && !skipped.contains(name);
            if is_list && !matches!(spot_of(&at, name)?, Spot::There(..)) {
                lost.push(name.to_vec());
            }
        }
        Ok(lost)
    };
    let lost = off_thread(find).await?;
    if lost.is_empty() {
        return Ok(None);
    }
    let odd = "A list of ignored files is in a folder whose name isn't UTF-8.";
    let mut names = String::new();
    for name in &lost {
        let name = std::str::from_utf8(name);
        names.push_str(name.map_err(|_| AppError::Command(odd.to_string()))?);
        names.push('\0');
    }
    let copy = PrivateIndex::copy_existing(index).await?;
    let mark = ["update-index", "--skip-worktree", "-z", "--stdin"];
    let args = [&INDEX_PINS[..], lead, &mark].concat();
    let (folder, envs) = (top.to_string_lossy(), [copy.env()]);
    let marked = run_git_raw_input_env(Some(&folder), &args, Some(&names), &envs, DEFAULT_TIMEOUT);
    marked.await?.exit_verdict()?;
    Ok(Some(copy))
}

/// Whether anything but folders is in `folder`, at any depth and with no link followed.
fn has_any_file(folder: &Path) -> std::io::Result<bool> {
    for entry in std::fs::read_dir(folder)? {
        let place = entry?.path();
        if !place.symlink_metadata()?.is_dir() || has_any_file(&place)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether one of the `unchecked` files of an index is on disk, where a sparse checkout has none of
/// them, and isn't as git would write it. Git finds the checkout at `path` with the options `lead`.
async fn has_edit_unchecked(
    path: &str,
    lead: &[&str],
    unchecked: Vec<(Vec<u8>, String)>,
) -> AppResult<bool> {
    if unchecked.is_empty() {
        return Ok(false);
    }
    let top = PathBuf::from(path);
    let pick = move || {
        let mut there = Vec::new();
        for (name, blob) in unchecked {
            if matches!(spot_of(&top, &name)?, Spot::There(..)) {
                there.push((name, blob));
            }
        }
        Ok(there)
    };
    let mut files = Vec::new();
    for (name, blob) in off_thread(pick).await? {
        // Git can't be asked about it by its name here.
        let Ok(name) = String::from_utf8(name) else {
            return Ok(true);
        };
        files.push((name, blob));
    }
    Ok(!changed_on_disk_by(path, lead, files).await.is_empty())
}

/// Whether the folder of a submodule that `staged` records holds anything, or may. Git deletes
/// files and a clone there, and its status shows none of it (measured, 2.51.1). `worktree add`
/// leaves such a folder empty.
async fn has_files_in_link_of(path: &str, staged: &[u8]) -> AppResult<bool> {
    let odd = || AppError::Command("Git's index has a line that can't be read.".to_string());
    let names = gitlink_names(staged).ok_or_else(odd)?;
    let names: Vec<Vec<u8>> = names.into_iter().map(<[u8]>::to_vec).collect();
    let top = PathBuf::from(path);
    let look = move || Ok(names.iter().any(|name| may_hold_files(&top, name)));
    Ok(off_thread(look).await?)
}

/// Whether anything but a folder is in the place of a submodule's that `staged` records. Where git
/// has the checkout's `.git`, its status names that file, unless the index has a bit against that.
async fn has_file_for_link_of(path: &str, staged: &[u8]) -> AppResult<bool> {
    let odd = || AppError::Command("Git's index has a line that can't be read.".to_string());
    let names = gitlink_names(staged).ok_or_else(odd)?;
    let names: Vec<Vec<u8>> = names.into_iter().map(<[u8]>::to_vec).collect();
    let top = PathBuf::from(path);
    let look = move || {
        for name in names {
            if matches!(spot_of(&top, &name)?, Spot::There(_, there) if !there.is_dir()) {
                return Ok(true);
            }
        }
        Ok(false)
    };
    Ok(off_thread(look).await?)
}

/// A folder of the checkout at `path` that has files of `staged` and a `.git` of its own, with a `/`
/// at its end as git shows a new one. Git's status goes into such a folder and says nothing of the
/// repository, and even its unforced removal deletes that (measured, 2.51.1).
async fn repository_in_folder_of(path: &str, staged: &[u8]) -> AppResult<Option<String>> {
    let folders = names_of(staged).flat_map(|name| {
        let ends = (0..name.len()).filter(move |&at| name[at] == b'/');
        ends.map(move |at| &name[..=at])
    });
    let folders: BTreeSet<&[u8]> = folders.collect();
    let folders: Vec<Vec<u8>> = folders.into_iter().map(<[u8]>::to_vec).collect();
    let top = PathBuf::from(path);
    let look = move || {
        for folder in folders {
            let own = [&folder[..], b".git"].concat();
            if matches!(spot_of(&top, &own)?, Spot::There(..)) {
                return Ok(Some(String::from_utf8_lossy(&folder).into_owned()));
            }
        }
        Ok(None)
    };
    Ok(off_thread(look).await?)
}

/// A folder of the checkout at `path` that is a bare repository, with a `/` at its end. It has no
/// `.git`, so git shows its files one by one: `entries` has its `HEAD` and `config` as new or as
/// ignored, but for an ignored folder's. One whose files the index has is a fixture of the
/// repository's own.
async fn bare_repository_in(path: &str, entries: &[Entry]) -> AppResult<Option<String>> {
    let mut folders = BTreeSet::new();
    let is_untracked = |entry: &&Entry| matches!(entry.kind, Kind::New | Kind::Ignored);
    for entry in entries.iter().filter(is_untracked) {
        let slash = entry.path.iter().rposition(|&b| b == b'/');
        let (folder, name) = entry.path.split_at(slash.map_or(0, |at| at + 1));
        if name.eq_ignore_ascii_case(b"HEAD") || name.eq_ignore_ascii_case(b"config") {
            folders.insert(folder.to_vec());
        }
    }
    let top = PathBuf::from(path);
    let look = move || {
        for folder in folders {
            // The checkout's own top is there, too.
            let Spot::There(place, there) = spot_of(&top, &folder)? else {
                continue;
            };
            if there.is_dir() && is_bare_repository(&place)? {
                let shown = String::from_utf8_lossy(&folder).into_owned();
                let is_top = shown.is_empty();
                return Ok(Some(if is_top { "./".to_string() } else { shown }));
            }
        }
        Ok(None)
    };
    Ok(off_thread(look).await?)
}

/// What is at a path of a checkout.
enum Spot {
    There(PathBuf, std::fs::Metadata),
    Absent,
    /// One of the folders above it is a link, so nothing of the checkout is there.
    BehindLink,
}

/// What is at `name`, from git's bytes, under `top`. Folder by folder, since a look behind a link
/// can sign the user in to a network place that the commit's author picked.
fn spot_of(top: &Path, name: &[u8]) -> std::io::Result<Spot> {
    let name = name.strip_suffix(b"/").unwrap_or(name);
    let mut parts = name.split(|&b| b == b'/').peekable();
    let mut place = top.to_path_buf();
    while let Some(part) = parts.next() {
        place = place_of(&place, part);
        let there = match place.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Spot::Absent),
            there => there?,
        };
        match parts.peek() {
            None => return Ok(Spot::There(place, there)),
            Some(_) if there.is_dir() => {}
            Some(_) if there.is_symlink() => return Ok(Spot::BehindLink),
            Some(_) => return Ok(Spot::Absent),
        }
    }
    Ok(Spot::Absent)
}

/// Whether anything is in the folder `name` under `top`, or that can't be ruled out.
fn may_hold_files(top: &Path, name: &[u8]) -> bool {
    if cfg!(windows) && std::str::from_utf8(name).is_err() {
        return true;
    }
    match spot_of(top, name) {
        Ok(Spot::There(place, there)) if there.is_dir() => {
            std::fs::read_dir(&place).map_or(true, |mut inside| inside.next().is_some())
        }
        Ok(Spot::There(_, there)) => there.is_symlink(),
        Ok(Spot::Absent) => false,
        Ok(Spot::BehindLink) | Err(_) => true,
    }
}

/// `name`, from git's bytes, under `top`.
fn place_of(top: &Path, name: &[u8]) -> PathBuf {
    #[cfg(unix)]
    return top.join(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(name));
    #[cfg(not(unix))]
    top.join(String::from_utf8_lossy(name).as_ref())
}

/// What a removal would destroy of each of `entries` under `top`: a file's content and where a link
/// leads, since size and time outlast many an edit. Of anything else, and of what is ignored, only
/// size and time; a folder that is one record of git's, such as a submodule's without a `.git`, is
/// walked for them, an ignored one isn't. No link is followed.
fn stamps_of(top: &Path, entries: &[Entry]) -> std::io::Result<Vec<u8>> {
    let mut stamps = Vec::new();
    for entry in entries {
        let is_work = entry.kind != Kind::Ignored;
        match spot_of(top, &entry.path)? {
            Spot::There(place, there) if is_work && there.is_file() => {
                stamps.extend(format!("file {}\n", digest_of(&place)?).bytes());
            }
            Spot::There(place, there) if is_work && there.is_symlink() => {
                let to = std::fs::read_link(&place)?;
                let to = to.as_os_str().as_encoded_bytes();
                stamps.extend(format!("link of {} ", to.len()).bytes());
                stamps.extend(to);
            }
            Spot::There(place, there) => {
                stamp(&there, &mut stamps)?;
                if there.is_dir() && is_work {
                    stamp_all_in(&place, &mut stamps)?;
                }
            }
            Spot::Absent => stamps.extend(b"absent\n"),
            Spot::BehindLink => stamps.extend(b"behind a link\n"),
        }
    }
    Ok(stamps)
}

/// The digest of the regular file at `place`; an `Err` when something else took its place.
fn digest_of(place: &Path) -> std::io::Result<String> {
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A pipe would hold the open for good.
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = options.open(place)?;
    if !file.metadata()?.is_file() {
        return Err(ErrorKind::InvalidData.into());
    }
    let (mut hash, mut part) = (Sha256::new(), vec![0; 1 << 16]);
    loop {
        match file.read(&mut part) {
            Ok(0) => return Ok(hex_of(hash)),
            Ok(read) => hash.update(&part[..read]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

fn stamp(there: &std::fs::Metadata, stamps: &mut Vec<u8>) -> std::io::Result<()> {
    let since = there.modified()?.duration_since(SystemTime::UNIX_EPOCH);
    let since = since.map_or(0, |since| since.as_nanos());
    stamps.extend(format!("{} {since}\n", there.len()).bytes());
    Ok(())
}

fn stamp_all_in(folder: &Path, stamps: &mut Vec<u8>) -> std::io::Result<()> {
    let mut inside = std::fs::read_dir(folder)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    inside.sort();
    for place in inside {
        stamps.extend(place.as_os_str().as_encoded_bytes());
        stamps.push(0);
        let there = match place.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                stamps.extend(b"absent\n");
                continue;
            }
            there => there?,
        };
        stamp(&there, stamps)?;
        if there.is_dir() {
            stamp_all_in(&place, stamps)?;
        }
    }
    Ok(())
}

/// What decides whether a checkout can be carried on with.
struct Asked<'a> {
    repo: &'a Repo<'a>,
    places: &'a Places,
    /// Every checkout that git lists.
    paths: &'a [String],
    journal: Result<&'a Vec<FiledEntry>, &'a AppError>,
    /// The entries that records name, which already carry these on.
    named: &'a [String],
}

/// What the label of a checkout's own entry says, once the rest of the entry agrees.
struct Start<'a> {
    verb: StartVerb,
    head: &'a str,
    base: &'a str,
    tip: &'a str,
}

impl Asked<'_> {
    /// The checkout of `record` as the list shows it; None when it is in use or the clean-up would
    /// take it. Where its use can't be told the clean-up leaves it, so it is shown whatever is in it.
    async fn look_up(
        &self,
        record: &WorktreeRecord,
        origin: &AppResult<Origin>,
    ) -> Option<KeptResolve> {
        let doubt = match (self.journal, origin) {
            (Err(e), _) => Some((NO_HISTORY, error_line(e))),
            // The look tells that one.
            (_, Err(_)) => None,
            (Ok(journal), Ok(origin)) => {
                let in_use = is_in_use(self.repo.path, journal, self.named, origin, Utc::now());
                match Box::pin(in_use).await {
                    Ok(true) => return None,
                    Ok(false) => None,
                    Err(e) => Some((USE_UNKNOWN, error_line(&e))),
                }
            }
        };
        let doubt = doubt.map(|(text, error)| Reason::with(text, Way::Told, Some(error)));
        let look = look_at(self.repo, record, origin, doubt, Token::asked());
        let mut look = Box::pin(look).await?;
        let mark = origin.as_ref().ok().and_then(|origin| origin.mark.as_ref());
        Box::pin(self.decide(&mut look, mark)).await;
        Some(look.kept)
    }

    /// Sets exactly one of `resume` and `resume_hold`, and what its own entry tells. A read that
    /// fails on the way is a hold: a finish would fail over it too.
    async fn decide(&self, look: &mut Look, mark: Option<&String>) {
        let is_own = |found: &&FiledEntry| {
            let id = &found.entry.id;
            mark == Some(id) && !self.named.contains(id)
        };
        let journal = self.journal.ok();
        let mut own = journal.and_then(|all| all.iter().find(is_own));
        if let Some(found) = own.filter(|found| !found.is_ours) {
            let anchor = found.entry.pre_op_tip.as_deref();
            if !takes_journal_hint(self.repo.path, &found.key, anchor).await {
                own = None;
            }
        }
        look.kept.label = own.map(|own| own.entry.label.clone());
        look.kept.started_at = own.map(|own| own.entry.started_at.clone());
        let decided = self.resume(look, own).await;
        match decided.unwrap_or_else(|_| Err(HoldWhy::Unread.into())) {
            Ok(resume) => look.kept.resume = Some(resume),
            Err(hold) => look.kept.resume_hold = Some(hold),
        }
    }

    /// What the finish takes, unless it would refuse.
    async fn resume(
        &self,
        look: &Look,
        own: Option<&FiledEntry>,
    ) -> AppResult<Result<KeptResume, ResumeHold>> {
        if look.kept.is_folder_gone {
            return Ok(Err(HoldWhy::FolderGone.into()));
        }
        if look.kept.unread.is_some() || self.journal.is_err() {
            return Ok(Err(HoldWhy::Unread.into()));
        }
        let Some(own) = own else {
            return Ok(Err(HoldWhy::NoRecord.into()));
        };
        if own.entry.status != "paused" {
            return Ok(Err(HoldWhy::Ended.into()));
        }
        let Some(start) = self.start_in(look, &own.entry) else {
            return Ok(Err(HoldWhy::Unproven.into()));
        };
        let (path, strategy) = (&look.kept.worktree_path, start.verb.strategy());
        if !has_work_to_finish(self.repo.path, path, strategy, start.tip).await? {
            return Ok(Err(HoldWhy::Ended.into()));
        }
        let held = |why, branch: &str| {
            let branch = Some(branch.to_string());
            Ok(Err(ResumeHold { why, branch }))
        };
        let Some(head_tip) = tip_of(self.repo.path, start.head).await? else {
            return held(HoldWhy::BranchGone, start.head);
        };
        let Some(base_tip) = tip_of(self.repo.path, start.base).await? else {
            return held(HoldWhy::BranchGone, start.base);
        };
        let (head, base) = ((start.head, &head_tip), (start.base, &base_tip));
        let (kind, (moved, tip), (source, source_tip)) = match start.verb {
            StartVerb::Update => (ResumeKind::Update, head, base),
            _ => (ResumeKind::Merge, base, head),
        };
        if tip != start.tip {
            return held(HoldWhy::BranchMoved, moved);
        }
        if !holds_its_own(path, strategy, start.tip, source_tip).await? {
            return Ok(Err(HoldWhy::Ended.into()));
        }
        // Newer commits on top are fine, as for any paused merge.
        if !is_ancestor(path, BRINGS, source_tip).await? {
            return held(HoldWhy::BranchMoved, source);
        }
        let text = look.message.as_deref();
        let text = text.filter(|_| start.verb == StartVerb::Merge);
        let title = subject_of(self.repo.path, &head_tip).await?;
        Ok(Ok(KeptResume {
            kind,
            strategy: start.verb.strategy().map(str::to_string),
            base: start.base.to_string(),
            head: start.head.to_string(),
            op_id: own.entry.id.clone(),
            journal_repo: own.key.clone(),
            started_at: own.entry.started_at.clone(),
            message: text.map(|text| without_conflict_block(text, &look.comment)),
            suggested_title: (!title.is_empty()).then_some(title),
        }))
    }

    /// What `entry` started, if it fits together and its finish would take the checkout's place.
    fn start_in<'e>(&self, look: &Look, entry: &'e OpLogEntry) -> Option<Start<'e>> {
        let named = StartVerb::read(&entry.label);
        let (Some((verb, head, base)), Some(tip)) = (named, entry.pre_op_tip.as_deref()) else {
            return None;
        };
        let (op, moved) = match verb {
            StartVerb::Update => (UPDATE_LOCAL_PR_HEAD_OP, head),
            _ => (MERGE_LOCAL_PR_OP, base),
        };
        if entry.op != op || entry.original_ref.as_deref() != Some(moved) {
            return None;
        }
        if validate_branch_name(head).is_err() || validate_branch_name(base).is_err() {
            return None;
        }
        let (path, id) = (&look.kept.worktree_path, &look.kept.worktree_id);
        let (roots, is_update) = (&self.places.roots, verb == StartVerb::Update);
        let start = Start {
            verb,
            head,
            base,
            tip,
        };
        is_place_to_finish(self.paths, roots, path, id, is_update).then_some(start)
    }
}

/// The subject of the commit with the full id `rev`.
async fn subject_of(repo_path: &str, rev: &str) -> AppResult<String> {
    let args = [
        "log",
        "-1",
        "--no-show-signature",
        UTF8,
        "--format=%s",
        rev,
        "--",
    ];
    let out = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    Ok(out.stdout_lossy().trim_end().to_string())
}

/// `message` without what git adds below it when a merge stops: a blank line, `# Conflicts:` and a
/// commented line for each path (measured, git 2.51.1). A heading of the user's that begins with
/// the comment string stays.
fn without_conflict_block(message: &str, comment: &str) -> String {
    let lines: Vec<&str> = message.lines().collect();
    let lead = format!("{comment} Conflicts:");
    let at = lines.iter().rposition(|line| *line == lead);
    let is_block = |at: &usize| lines[*at..].iter().all(|line| line.starts_with(comment));
    let kept = &lines[..at.filter(is_block).unwrap_or(lines.len())];
    kept.join("\n").trim_end().to_string()
}

/// Removes the kept checkout at `worktree_path` for good, if it is still as the look that gave
/// `token` found it. Nothing is removed over any doubt. It closes no journal entry.
#[tauri::command]
pub async fn git_remove_kept_resolve(
    state: State<'_, AppState>,
    repo_path: String,
    keep_paths: Vec<String>,
    worktree_path: String,
    token: String,
) -> AppResult<KeptRemoval> {
    let places = Places::of(&state, &repo_path).await?;
    Box::pin(remove_kept_resolve(
        &state,
        &repo_path,
        &keep_paths,
        &worktree_path,
        &token,
        &places.base,
        &crate::local_prs::store_path()?,
    ))
    .await
}

const NO_KEPT_CHECKOUT: &str =
    "This isn't a conflict checkout that GitDesktop kept, so nothing was removed.";
const REMOVAL_BUSY: &str = "Another worktree operation is running in this repository, so nothing \
                            was removed. Try again in a moment.";
const NOTHING_REMOVED: &str = "Nothing was removed.";

fn locked_checkout(path: &str) -> String {
    format!(
        "Git has this checkout locked, so nothing was removed. To unlock it, run \
         `git worktree unlock \"{path}\"` in the repository, then try again."
    )
}

/// What is left of the checkout at `path` after its removal; None when nothing is.
fn left_of(path: &str, is_there: bool, is_listed: &AppResult<bool>) -> Option<String> {
    let left = match (is_there, is_listed) {
        (false, Ok(false)) => return None,
        // No list has it any more, so there is nothing here to try again with.
        (true, Ok(false)) => {
            return Some(format!(
                "Git no longer has this checkout, but files are left in {path}. Close the \
                 programs that use that folder, then delete it by hand."
            ))
        }
        (true, _) => "Something is still in its folder",
        (false, Ok(true)) => "Git still lists it",
        (false, Err(_)) => "Git can't say whether it still lists it",
    };
    Some(format!(
        "This checkout couldn't be removed completely. {left}. Close the programs that use \
         {path}, then try again."
    ))
}

/// Testable core of [`git_remove_kept_resolve`], with the app's folder for worktrees and its store
/// of local pull requests explicit.
async fn remove_kept_resolve(
    state: &AppState,
    repo_path: &str,
    keep_paths: &[String],
    worktree_path: &str,
    token: &str,
    base: &Path,
    store: &Path,
) -> AppResult<KeptRemoval> {
    let path = worktree_path.to_string();
    let named = orphaned_resolve_worktrees(base, std::slice::from_ref(&path), keep_paths);
    if named.is_empty() {
        return Err(AppError::InvalidArgument(NO_KEPT_CHECKOUT.to_string()));
    }
    let not_removed = |e: AppError| AppError::Command(with_reason(NOTHING_REMOVED, &e));
    let domain = state.worktree_admin_lock(repo_path).await;
    let admin = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await;
    let _admin = admin.map_err(|_| AppError::Command(REMOVAL_BUSY.to_string()))?;

    // All of it is asked again under the lock, since work can start there during the wait.
    let answer = |status| Ok(KeptRemoval { status });
    let listed = list_worktree_records(repo_path).await;
    let listed = listed.map_err(not_removed)?;
    let Some(record) = listed.iter().find(|r| r.path == path) else {
        return answer(RemovalStatus::Changed);
    };
    let paths = listed.iter().map(|r| r.path.clone()).collect::<Vec<_>>();
    let repo = Repo::of(repo_path).await.map_err(not_removed)?;
    let origins = [origin_of(&repo, &path).await];
    let claim = Claim::take(repo_path, &paths, &origins).await;
    let Some(claim) = claim.map_err(not_removed)? else {
        return answer(RemovalStatus::InUse);
    };
    let removal = remove_claimed(&repo, record, &paths, &origins, &claim, token, store);
    let removal = claim.holding(Box::pin(removal)).await;
    claim.give_back().await;
    removal
}

/// A removal's hold on the checkout's own entry while that is unfinished: the claim that a finish
/// takes, so that none starts beside the delete. It lapses by itself after a crash.
struct Claim {
    /// The entry's key, its id and the claim's token. None where the marked entry isn't unfinished,
    /// and without a mark even beside an unfinished one, since nothing says whose that is.
    held: Option<(String, String, String)>,
}

impl Claim {
    /// None while the checkout of `origins` is in use.
    async fn take(
        repo_path: &str,
        paths: &[String],
        origins: &[AppResult<Origin>; 1],
    ) -> AppResult<Option<Self>> {
        // The look tells a mark that can't be read.
        let Ok(origin) = &origins[0] else {
            return Ok(Some(Self { held: None }));
        };
        let journal = Box::pin(journal_of(repo_path, paths.to_vec(), origins)).await?;
        if is_removal_held(repo_path, &journal, origin).await {
            return Ok(None);
        }
        let is_own = |found: &&FiledEntry| origin.mark.as_ref() == Some(&found.entry.id);
        let Some(own) = journal.iter().find(is_own) else {
            return Ok(Some(Self { held: None }));
        };
        let (key, id) = (own.key.clone(), own.entry.id.clone());
        Ok(match claim_finish(&key, &id).await? {
            FinishClaim::Busy => None,
            FinishClaim::Claimed(token) => Some(Self {
                held: Some((key, id, token)),
            }),
            FinishClaim::Ended(_) | FinishClaim::Missing => Some(Self { held: None }),
        })
    }

    /// Awaits `run` and keeps the claim alive meanwhile.
    async fn holding<T>(&self, run: impl std::future::Future<Output = T>) -> T {
        match &self.held {
            Some((key, id, token)) => {
                holding_claim(key, Some((token, id)), CLAIM_RENEWAL_EVERY, run).await
            }
            None => run.await,
        }
    }

    /// Whether nobody else can have taken the entry since.
    async fn is_still_held(&self) -> bool {
        match &self.held {
            Some((key, id, token)) => {
                renew_finish_claim(key, id, token).await == ClaimRenewal::Renewed
            }
            None => true,
        }
    }

    /// The entry reads as before then, and the page's closer can end it.
    async fn give_back(&self) {
        if let Some((key, id, token)) = &self.held {
            settle_finish_claim(key, id, token, ClaimSettle::Release).await;
        }
    }
}

/// [`is_in_use`] for a removal, where any doubt counts. Without the ids that the records name,
/// another checkout's entry can count too, which only asks for a retry.
async fn is_removal_held(repo_path: &str, journal: &[FiledEntry], origin: &Origin) -> bool {
    let in_use = is_in_use(repo_path, journal, &[], origin, Utc::now());
    Box::pin(in_use).await.unwrap_or(true)
}

/// The removal of `record`'s checkout under the lock and `claim`.
async fn remove_claimed(
    repo: &Repo<'_>,
    record: &WorktreeRecord,
    paths: &[String],
    origins: &[AppResult<Origin>; 1],
    claim: &Claim,
    token: &str,
    store: &Path,
) -> AppResult<KeptRemoval> {
    let not_removed = |e: AppError| AppError::Command(with_reason(NOTHING_REMOVED, &e));
    let answer = |status| Ok(KeptRemoval { status });
    let (repo_path, path) = (repo.path, record.path.clone());
    let nested = crate::git::nested_worktree::refuse_nested(repo_path, &path);
    let nested = Box::pin(nested).await;
    let look = Box::pin(look_at(repo, record, &origins[0], None, Token::asked())).await;
    // Again after the look, since without a claim of its own an entry can be taken at any moment.
    let journal = Box::pin(journal_of(repo_path, paths.to_vec(), origins)).await;
    let mut journal = journal.map_err(not_removed)?;
    if let Some((_, own, _)) = &claim.held {
        journal.retain(|found| found.entry.id != *own);
    }
    // A mark that can't be read is told below, in the look's words.
    if let Ok(origin) = &origins[0] {
        if is_removal_held(repo_path, &journal, origin).await {
            return answer(RemovalStatus::InUse);
        }
    }
    let Some(look) = look else {
        return answer(RemovalStatus::Changed);
    };
    if let Some(why) = look.kept.unread {
        return Err(AppError::Command(format!("{NOTHING_REMOVED} {why}")));
    }
    if look.kept.token != token {
        return answer(RemovalStatus::Changed);
    }
    nested?;
    // In doubt it is locked.
    let own = repo.own_git_dir(&path).await.map_err(not_removed)?;
    if own.is_none_or(|git_dir| !is_gone(&git_dir.join("locked"))) {
        return Err(AppError::Command(locked_checkout(&path)));
    }
    if !claim.is_still_held().await {
        return answer(RemovalStatus::InUse);
    }
    // Last, since another window's record of it can be written during all of the above.
    let paused = paused_checkouts(store.to_path_buf()).await;
    let PausedCheckouts { paths, op_ids } = paused.map_err(not_removed)?;
    let mark = origins[0].as_ref().ok().and_then(|o| o.mark.as_ref());
    if is_listed_worktree(&paths, &path) || mark.is_some_and(|mark| op_ids.contains(mark)) {
        return answer(RemovalStatus::Changed);
    }

    let removed = match look.kept.is_folder_gone {
        true => clear_own_records(repo_path, &[&path]).await,
        false => remove_resolve_worktree_held(repo_path, &path).await,
    };
    let is_there = !is_gone(Path::new(&path));
    let listed = list_worktree_records(repo_path).await;
    let is_listed = listed.map(|listed| listed.iter().any(|r| r.path == path));
    let Some(lead) = left_of(&path, is_there, &is_listed) else {
        return answer(RemovalStatus::Removed);
    };
    Err(AppError::Command(
        match removed.and(is_listed.map(|_| ())) {
            Ok(()) => lead,
            Err(e) => with_reason(&lead, &e),
        },
    ))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::approval_fixtures::merge_approving_the_tip as merge_local_pr;
    use crate::git::ops::{
        abort_local_pr_merge, cleanup_orphaned_resolve_worktrees, close_abandoned_local_pr_updates,
        finish_local_pr_merge, finish_local_pr_update, update_local_pr_head,
    };
    use crate::git::runner::{run_git_raw, TestGitEnv, TEST_GIT_HANG_GUARD};
    use serde_json::json;
    use std::collections::HashSet;
    use StartVerb::{Merge, Rebase, Squash, Update};

    async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    async fn rev(repo: &str, name: &str) -> String {
        git(repo, &["rev-parse", name]).await.trim().to_string()
    }

    fn write(repo: &str, file: &str, text: &str) {
        let place = Path::new(repo).join(file);
        std::fs::create_dir_all(place.parent().unwrap()).unwrap();
        std::fs::write(place, text).unwrap();
    }

    async fn commit(repo: &str, message: &str) {
        git(repo, &["add", "-A"]).await;
        git(repo, &["commit", "-m", message]).await;
    }

    /// A commit at the time `at`: its author's is how a pick is known again. All are ahead of now, so
    /// that none is older than what it is built on.
    async fn commit_at(repo: &str, message: &str, at: u64) {
        git(repo, &["add", "-A"]).await;
        let at = format!("{} +0000", 4_000_000_000 + at);
        let mut run = std::process::Command::new("git");
        run.args(["-C", repo, "commit", "-q", "-m", message]);
        run.test_git_env();
        run.env("GIT_AUTHOR_DATE", &at);
        run.env("GIT_COMMITTER_DATE", &at);
        assert!(run.status().unwrap().success());
    }

    /// `main` and `feature` both changed `a.txt` and `b.txt`; `feature` also changed `c.txt` and
    /// added `d.txt`, in two commits that each conflict, and `main` added `e.txt`. Neither is
    /// checked out. `*.log` and `build` are ignored. `twin` is where `feature` is, `other`
    /// elsewhere.
    struct Fixture {
        _dir: tempfile::TempDir,
        repo: String,
        places: Places,
    }

    /// A start that stopped on its conflicts.
    #[derive(Clone)]
    struct Stopped {
        wt: String,
        op: String,
    }

    const TEXT: &str = "Title of it\n\n# A heading\n\nWhat it does.";

    impl Fixture {
        async fn new() -> Self {
            let dir = tempfile::tempdir().expect("create temp dir");
            // As git spells it, so that a sibling checkout finds the same journal key.
            let at = dunce::canonicalize(dir.path()).unwrap();
            let repo = at.join("repo").to_string_lossy().into_owned();
            std::fs::create_dir_all(&repo).unwrap();
            git(&repo, &["init", "-b", "main"]).await;
            for (key, value) in [
                ("user.name", "t"),
                ("user.email", "t@t"),
                ("core.autocrlf", "false"),
            ] {
                git(&repo, &["config", key, value]).await;
            }
            write(&repo, ".gitignore", "*.log\nbuild/\n");
            for file in ["a.txt", "b.txt", "c.txt"] {
                write(&repo, file, "v0\n");
            }
            commit(&repo, "start").await;
            git(&repo, &["switch", "-c", "feature"]).await;
            write(&repo, "a.txt", "feature-side\n");
            write(&repo, "c.txt", "feature-side\n");
            commit_at(&repo, "feat a", 1).await;
            write(&repo, "b.txt", "feature-side\n");
            write(&repo, "d.txt", "feature-side\n");
            commit_at(&repo, "feat b", 2).await;
            git(&repo, &["branch", "twin"]).await;
            git(&repo, &["switch", "-c", "other", "main"]).await;
            write(&repo, "z.txt", "other-side\n");
            commit(&repo, "other z").await;
            git(&repo, &["switch", "main"]).await;
            write(&repo, "a.txt", "base-side\n");
            write(&repo, "b.txt", "base-side\n");
            write(&repo, "e.txt", "base-side\n");
            commit(&repo, "base edits").await;
            git(&repo, &["switch", "-c", "work"]).await;
            let base = at.join("worktrees");
            let places = Places {
                roots: vec![base.join("0123456789abcdef")],
                base,
            };
            Self {
                _dir: dir,
                repo,
                places,
            }
        }

        /// With a third commit on `feature` and two more on `main`, so that a pick of any of them
        /// conflicts. `extra` and `late` each added a file, before and after those, `stranger`
        /// changed `a.txt`, `newer-<branch>` has one commit more, and `both-<branch>` has `extra`.
        async fn with_more() -> Self {
            let f = Self::new().await;
            for (branch, from, file, at) in [
                ("extra", "main~1", "x.txt", 0),
                ("stranger", "main~1", "a.txt", 0),
                ("feature", "", "e.txt", 3),
                ("main", "", "c.txt", 4),
                ("main", "", "d.txt", 5),
                ("newer-feature", "feature", "n.txt", 6),
                ("newer-main", "main", "n.txt", 6),
                ("late", "extra~1", "y.txt", 9),
            ] {
                match from {
                    "" => git(&f.repo, &["switch", branch]).await,
                    _ => git(&f.repo, &["switch", "-c", branch, from]).await,
                };
                write(&f.repo, file, &format!("{branch}-side\n"));
                commit_at(&f.repo, &format!("{branch} {file}"), at).await;
            }
            for branch in ["feature", "main"] {
                let both = format!("both-{branch}");
                git(&f.repo, &["switch", "-c", &both, branch]).await;
                git(&f.repo, &["merge", "--no-commit", "extra"]).await;
                commit_at(&f.repo, &both, 9).await;
            }
            git(&f.repo, &["switch", "work"]).await;
            f
        }

        fn root(&self) -> &Path {
            &self.places.roots[0]
        }

        async fn start(&self, verb: StartVerb) -> Stopped {
            self.start_from(&self.repo, verb).await
        }

        async fn start_from(&self, repo: &str, verb: StartVerb) -> Stopped {
            self.start_on(repo, verb, "feature", "main").await
        }

        async fn start_on(&self, repo: &str, verb: StartVerb, head: &str, base: &str) -> Stopped {
            let (state, root, none) = (AppState::default(), self.root(), HashSet::new());
            let (status, wt, op) = match verb.strategy() {
                None => {
                    let places = &self.places.base;
                    update_local_pr_head(&state, repo, base, head, root, places, &none)
                        .await
                        .map(|out| (out.status, out.worktree_path, Some(out.op_id)))
                }
                Some(strategy) => merge_local_pr(&state, repo, base, head, TEXT, strategy, root)
                    .await
                    .map(|out| (out.status, out.worktree_path, out.op_id)),
            }
            .unwrap();
            assert_eq!(status, "conflicts", "{verb:?}");
            Stopped {
                wt: wt.unwrap(),
                op: op.unwrap(),
            }
        }

        /// A checkout at `at` with no entry and nothing in progress.
        async fn leftover(&self, at: &str) -> String {
            let id = uuid::Uuid::new_v4().simple().to_string();
            let wt = self.root().join(format!("gd-resolve-{}", &id[..12]));
            let wt = wt.to_string_lossy().into_owned();
            git(&self.repo, &["worktree", "add", "--detach", &wt, at]).await;
            wt
        }

        fn own_data(&self, wt: &str) -> PathBuf {
            let name = Path::new(wt).file_name().unwrap();
            Path::new(&self.repo).join(".git/worktrees").join(name)
        }

        /// Whether this git could do it.
        async fn keep_refs_in_tables(&self) -> bool {
            let args = ["refs", "migrate", "--ref-format=reftable"];
            let moved = run_git_raw(Some(&self.repo), &args, TEST_GIT_HANG_GUARD).await;
            let could = moved.unwrap().code == 0;
            if !could {
                eprintln!("note: this git can't keep refs in tables; skipping");
            }
            could
        }

        fn mark(&self, wt: &str) -> PathBuf {
            self.own_data(wt).join(START_MARK)
        }

        /// As a start of a released version left it.
        fn unmark(&self, wt: &str) {
            std::fs::remove_file(self.mark(wt)).unwrap();
        }

        async fn list(&self) -> Vec<KeptResolve> {
            self.list_beside(&[], &[]).await
        }

        async fn list_beside(&self, paths: &[String], ops: &[String]) -> Vec<KeptResolve> {
            kept_resolves(&self.repo, paths, ops, &self.places)
                .await
                .unwrap()
        }

        /// The list's answer about the checkout at `wt`.
        async fn kept(&self, wt: &str) -> Option<KeptResolve> {
            let mut found = self.list().await;
            found.retain(|kept| is_at(kept, wt));
            assert!(found.len() < 2, "{found:?}");
            found.pop()
        }

        async fn hold(&self, wt: &str) -> (Option<HoldWhy>, Option<String>) {
            let kept = self.kept(wt).await.expect("listed");
            assert_ne!(kept.resume.is_some(), kept.resume_hold.is_some());
            let hold = kept.resume_hold;
            hold.map_or((None, None), |hold| (Some(hold.why), hold.branch))
        }

        async fn remove(&self, wt: &str, token: &str) -> AppResult<RemovalStatus> {
            self.remove_by(&AppState::default(), wt, token).await
        }

        async fn remove_by(
            &self,
            state: &AppState,
            wt: &str,
            token: &str,
        ) -> AppResult<RemovalStatus> {
            // As git lists it, which is what the page hands back.
            let listed = list_worktree_records(&self.repo).await.unwrap();
            let listed = listed.iter().find(|r| is_same(&r.path, wt));
            let path = listed.map_or(wt, |r| r.path.as_str());
            let (base, store) = (&self.places.base, &self.store());
            let removal = remove_kept_resolve(state, &self.repo, &[], path, token, base, store);
            removal.await.map(|removal| removal.status)
        }

        /// The app's store of local pull requests, which isn't there from the start.
        fn store(&self) -> PathBuf {
            self.places.base.parent().unwrap().join("local-prs.json")
        }

        async fn token(&self, wt: &str) -> String {
            let kept = self.kept(wt).await.expect("listed");
            assert_eq!(kept.unread, None);
            kept.token
        }

        async fn lists(&self, wt: &str) -> bool {
            let listed = list_worktree_records(&self.repo).await.unwrap();
            listed.iter().any(|r| is_same(&r.path, wt))
        }

        /// Changes the stored entry `op` of `repo`; None takes it out.
        fn rewrite(repo: &str, op: &str, change: Option<serde_json::Value>) {
            let path = crate::oplog::store_path(repo).unwrap();
            let mut store: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let mut hits = 0;
            for list in store.as_object_mut().unwrap().values_mut() {
                let list = list.as_array_mut().unwrap();
                if change.is_none() {
                    let before = list.len();
                    list.retain(|entry| entry["id"] != op);
                    hits += before - list.len();
                }
                for entry in list.iter_mut().filter(|entry| entry["id"] == op) {
                    hits += 1;
                    for (key, value) in change.as_ref().unwrap().as_object().unwrap() {
                        entry[key] = value.clone();
                    }
                }
            }
            assert_eq!(hits, 1);
            std::fs::write(path, store.to_string()).unwrap();
        }

        /// A paused entry that started at `tip`, with no checkout of its own.
        async fn entry(&self, repo: &str, label: &str, moved: &str, tip: &str) -> String {
            let op = match label.starts_with("Update") {
                true => UPDATE_LOCAL_PR_HEAD_OP,
                false => MERGE_LOCAL_PR_OP,
            };
            let moved = Some(moved.to_string());
            let id = crate::oplog::begin(repo, op, label, moved, tip, Some(tip)).await;
            crate::oplog::pause(repo, &id).await;
            id.expect("journaled")
        }

        /// Resolves what stops the checkout at `wt` and presses the finish, until it ends.
        async fn finish_whole(&self, wt: &str) -> String {
            loop {
                // Asked afresh, as the page does between two stops of a replay.
                let kept = self.kept(wt).await.unwrap();
                for file in &kept.conflicts {
                    settle(wt, file).await;
                }
                let status = self.press_finish(&kept).await.unwrap();
                if status != "conflicts" {
                    return status;
                }
            }
        }

        /// Presses the finish that `kept` offers, with nothing but what it says.
        async fn press_finish(&self, kept: &KeptResolve) -> AppResult<String> {
            let (state, none) = (AppState::default(), HashSet::new());
            let go_on = kept.resume.as_ref().expect("offered");
            let (path, id) = (&kept.worktree_path, &kept.worktree_id);
            if go_on.kind == ResumeKind::Update {
                let (op, key, base) = (&go_on.op_id, &go_on.journal_repo, &self.places.base);
                let out = finish_local_pr_update(
                    &state,
                    &self.repo,
                    &go_on.base,
                    &go_on.head,
                    path,
                    id,
                    op,
                    key,
                    self.root(),
                    base,
                    &none,
                );
                return out.await.map(|out| out.status);
            }
            let out = finish_local_pr_merge(
                &state,
                &self.repo,
                &go_on.base,
                go_on.strategy.as_deref().unwrap(),
                go_on.message.as_deref().unwrap_or("By the user"),
                path,
                id,
                &self.places.roots,
                Some(go_on.op_id.clone()),
                Some(&go_on.journal_repo),
            );
            out.await.map(|out| out.status)
        }
    }

    fn is_same(a: &str, b: &str) -> bool {
        crate::git::worktree::same_wt_path(a, b)
    }

    fn is_at(kept: &KeptResolve, wt: &str) -> bool {
        is_same(&kept.worktree_path, wt)
    }

    async fn settle(wt: &str, file: &str) {
        write(wt, file, "resolved\n");
        git(wt, &["add", file]).await;
    }

    /// Every file and the index back at HEAD, with what is in progress left alone.
    async fn settle_as_head_has_it(wt: &str) {
        git(wt, &["read-tree", "--reset", "-u", "HEAD"]).await;
        assert_eq!(git(wt, &["status", "--porcelain"]).await, "", "the premise");
    }

    async fn commit_by_hand(wt: &str) {
        write(wt, "a.txt", "by hand\n");
        commit(wt, "by hand").await;
    }

    #[test]
    fn the_wire_keys_are_exact() {
        let kept = KeptResolve {
            worktree_path: "p".into(),
            worktree_id: "i".into(),
            token: "t".into(),
            label: None,
            message_line: None,
            started_at: None,
            folder_since: None,
            in_progress: true,
            is_folder_gone: false,
            conflicts: vec!["a".into()],
            edited: vec![],
            merged: vec![],
            ignored: vec![],
            commits: vec![KeptCommit {
                id: "c".into(),
                subject: "s".into(),
            }],
            commit_count: 1,
            unread: None,
            resume: Some(KeptResume {
                kind: ResumeKind::Update,
                strategy: None,
                base: "b".into(),
                head: "h".into(),
                op_id: "o".into(),
                journal_repo: "r".into(),
                started_at: "s".into(),
                message: None,
                suggested_title: None,
            }),
            resume_hold: Some(HoldWhy::NoRecord.into()),
        };
        let expected = json!({
            "worktreePath": "p", "worktreeId": "i", "token": "t", "label": null,
            "messageLine": null, "startedAt": null, "folderSince": null, "inProgress": true,
            "isFolderGone": false, "conflicts": ["a"], "edited": [], "merged": [],
            "ignored": [], "commits": [{"id": "c", "subject": "s"}], "commitCount": 1,
            "unread": null,
            "resume": {"kind": "update", "strategy": null, "base": "b", "head": "h",
                "opId": "o", "journalRepo": "r", "startedAt": "s", "message": null,
                "suggestedTitle": null},
            "resumeHold": {"why": "noRecord", "branch": null},
        });
        assert_eq!(serde_json::to_value(kept).unwrap(), expected);
        let whys = [
            HoldWhy::NoRecord,
            HoldWhy::Ended,
            HoldWhy::Unproven,
            HoldWhy::BranchGone,
            HoldWhy::BranchMoved,
            HoldWhy::FolderGone,
            HoldWhy::Unread,
        ];
        let expected = json!([
            "noRecord",
            "ended",
            "unproven",
            "branchGone",
            "branchMoved",
            "folderGone",
            "unread"
        ]);
        assert_eq!(serde_json::to_value(whys).unwrap(), expected);
        let kinds = [ResumeKind::Update, ResumeKind::Merge];
        assert_eq!(
            serde_json::to_value(kinds).unwrap(),
            json!(["update", "merge"])
        );
        let answers = [
            RemovalStatus::Removed,
            RemovalStatus::Changed,
            RemovalStatus::InUse,
        ]
        .map(|status| KeptRemoval { status });
        let expected = json!([{"status": "removed"}, {"status": "changed"}, {"status": "inUse"}]);
        assert_eq!(serde_json::to_value(answers).unwrap(), expected);
    }

    #[test]
    fn a_label_reads_back_as_what_it_was_made_of() {
        for verb in [Update, Merge, Squash, Rebase] {
            for (head, base) in [
                ("feature", "main"),
                ("feat/from/x", "release/1.0"),
                ("a→b", "→"),
                ("größe/日本", "from"),
            ] {
                let label = verb.label(head, base);
                assert_eq!(StartVerb::read(&label), Some((verb, head, base)), "{label}");
            }
        }
        // The texts that entries of released versions hold.
        assert_eq!(Update.label("f", "m"), "Update f from m");
        assert_eq!(Merge.label("f", "m"), "Merge f → m");
        assert_eq!(Squash.label("f", "m"), "Squash-merge f → m");
        assert_eq!(Rebase.label("f", "m"), "Rebase-merge f → m");
        for other in [
            "",
            "Merge f",
            "Merge f from m",
            "Update f → m",
            "Merge  → m",
            "Merge f → ",
            "Merge f → m now",
            "Rebase f → m",
        ] {
            assert_eq!(StartVerb::read(other), None, "{other:?}");
        }
    }

    #[test]
    fn only_gits_own_conflict_block_leaves_the_message() {
        let block = "\n\n# Conflicts:\n#\ta.txt\n#\tb c.txt\n";
        for text in [
            "Title",
            TEXT,
            "Title\n\n# Conflicts:\n\nA list of the user's.",
        ] {
            let message = format!("{text}{block}");
            assert_eq!(without_conflict_block(&message, "#"), text);
            assert_eq!(without_conflict_block(&format!("{text}\n"), "#"), text);
        }
        assert_eq!(
            without_conflict_block("T\n\n; Conflicts:\n;\ta\n", ";"),
            "T"
        );
        assert_eq!(without_conflict_block("\n# Conflicts:\n#\ta\n", "#"), "");
    }

    /// What one case leaves, and how the list tells it.
    struct Told<'a> {
        in_progress: bool,
        conflicts: &'a [&'a str],
        edited: &'a [&'a str],
        merged: &'a [&'a str],
        commits: &'a [&'a str],
    }

    const NOTHING: Told = Told {
        in_progress: false,
        conflicts: &[],
        edited: &[],
        merged: &[],
        commits: &[],
    };

    /// The list and the clean-up read one judge: what is kept is told, and only that.
    #[tokio::test]
    async fn the_list_has_exactly_what_the_sweep_keeps() {
        let all = &["a.txt", "b.txt", "c.txt", "d.txt"][..];
        let stopped = Told {
            in_progress: true,
            ..NOTHING
        };
        let by_hand = || Told {
            commits: &["by hand"],
            ..NOTHING
        };
        let cases = [
            (
                "an unresolved merge",
                Some(Told {
                    conflicts: &["a.txt", "b.txt"],
                    merged: &["c.txt", "d.txt"],
                    ..stopped
                }),
            ),
            (
                "a resolved and staged one",
                Some(Told {
                    edited: &["a.txt", "b.txt"],
                    merged: &["c.txt", "d.txt"],
                    ..stopped
                }),
            ),
            (
                "one resolved as HEAD has it",
                Some(Told {
                    edited: all,
                    ..stopped
                }),
            ),
            (
                "a squash resolved as base has it",
                Some(Told {
                    edited: all,
                    ..stopped
                }),
            ),
            (
                "a replay stopped at its second pick",
                Some(Told {
                    conflicts: &["b.txt"],
                    merged: &["d.txt"],
                    commits: &["feat a"],
                    ..stopped
                }),
            ),
            (
                "a new file",
                Some(Told {
                    edited: &["new/deep/one.txt", "new/two.txt"],
                    ..NOTHING
                }),
            ),
            ("a commit made by hand", Some(by_hand())),
            ("a commit switched away from", Some(by_hand())),
            (
                "a folder that is gone with a commit no branch has",
                Some(by_hand()),
            ),
            ("a folder whose git can't be read", Some(NOTHING)),
            ("a folder that lost its git", Some(by_hand())),
            ("one that nobody used", None),
            ("a folder that is gone with nothing", None),
            ("an ignored file alone", None),
        ];
        for (case, told) in cases {
            let f = Fixture::new().await;
            let wt = match case {
                "an unresolved merge" => f.start(Merge).await.wt,
                "a resolved and staged one" => {
                    let wt = f.start(Merge).await.wt;
                    settle(&wt, "a.txt").await;
                    settle(&wt, "b.txt").await;
                    wt
                }
                "one resolved as HEAD has it" => {
                    let wt = f.start(Merge).await.wt;
                    settle_as_head_has_it(&wt).await;
                    wt
                }
                "a squash resolved as base has it" => {
                    let wt = f.start(Squash).await.wt;
                    settle_as_head_has_it(&wt).await;
                    wt
                }
                "a replay stopped at its second pick" => {
                    let wt = f.start(Rebase).await.wt;
                    settle(&wt, "a.txt").await;
                    let kept = f.kept(&wt).await.unwrap();
                    assert_eq!(f.press_finish(&kept).await.unwrap(), "conflicts");
                    wt
                }
                _ => f.leftover("main").await,
            };
            let is_gone_case = case.starts_with("a folder that is gone");
            match case {
                "a new file" => {
                    write(&wt, "new/deep/one.txt", "mine\n");
                    write(&wt, "new/two.txt", "mine\n");
                }
                "a commit made by hand" | "a folder that lost its git" => commit_by_hand(&wt).await,
                "a commit switched away from" => {
                    commit_by_hand(&wt).await;
                    git(&wt, &["checkout", "-q", "--detach", "main"]).await;
                }
                "a folder that is gone with a commit no branch has" => commit_by_hand(&wt).await,
                "a folder whose git can't be read" => {
                    std::fs::write(f.own_data(&wt).join("index"), "no index\n").unwrap();
                }
                "an ignored file alone" => write(&wt, "x.log", "log\n"),
                _ => {}
            }
            if is_gone_case {
                std::fs::remove_dir_all(&wt).unwrap();
            }
            if case == "a folder that lost its git" {
                std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
            }

            let kept = f.kept(&wt).await;
            assert_eq!(kept.is_some(), told.is_some(), "{case}");
            if let (Some(kept), Some(told)) = (&kept, told) {
                let Told {
                    in_progress,
                    conflicts,
                    edited,
                    merged,
                    commits,
                } = told;
                assert_eq!(kept.in_progress, in_progress, "{case}");
                assert_eq!(kept.conflicts, conflicts, "{case}: conflicts");
                assert_eq!(kept.edited, edited, "{case}: edited");
                assert_eq!(kept.merged, merged, "{case}: merged");
                let subjects: Vec<_> = kept.commits.iter().map(|c| c.subject.as_str()).collect();
                assert_eq!(subjects, commits, "{case}: commits");
                assert_eq!(kept.commit_count as usize, commits.len(), "{case}");
                assert_eq!(kept.is_folder_gone, is_gone_case, "{case}");
                assert_eq!(kept.ignored, [""; 0], "{case}");
                let is_unread = case.contains("read") || case.contains("lost its git");
                assert_eq!(
                    kept.unread.is_some(),
                    is_unread,
                    "{case}: {:?}",
                    kept.unread
                );
                assert!(kept.worktree_path.ends_with(&kept.worktree_id), "{case}");
                let since = kept.folder_since.as_deref().expect(case);
                let since = DateTime::parse_from_rfc3339(since).unwrap();
                let age = Utc::now().signed_duration_since(since).num_seconds();
                assert!((-2..600).contains(&age), "{case}: {age}");
            }
            let state = AppState::default();
            cleanup_orphaned_resolve_worktrees(&state, &f.repo, &[], &f.places.base)
                .await
                .unwrap();
            assert_eq!(f.lists(&wt).await, kept.is_some(), "{case}: the sweep");
        }
    }

    #[tokio::test]
    async fn a_named_checkout_is_not_listed() {
        let f = Fixture::new().await;
        let (one, two) = (f.start(Merge).await, f.start(Merge).await);
        let named = std::slice::from_ref(&one.wt);
        let listed = f.list_beside(named, &[]).await;
        assert_eq!(listed.len(), 1);
        assert!(is_at(&listed[0], &two.wt));
        assert_eq!(f.list().await.len(), 2, "control");
    }

    #[tokio::test]
    async fn what_git_merged_is_told_apart_from_what_was_edited() {
        for verb in [Merge, Squash, Rebase, Update] {
            let f = Fixture::new().await;
            let wt = f.start(verb).await.wt;
            let told = async || {
                let kept = f.kept(&wt).await.unwrap();
                assert_eq!(kept.unread, None);
                (kept.conflicts, kept.edited, kept.merged)
            };
            let names = |names: &[&str]| -> Vec<String> {
                let names = names.iter().map(|name| name.to_string());
                names.collect()
            };
            let (conflicts, merged) = match verb {
                // Its first commit alone.
                Rebase => (&["a.txt"][..], &["c.txt"][..]),
                Update => (&["a.txt", "b.txt"][..], &["e.txt"][..]),
                _ => (&["a.txt", "b.txt"][..], &["c.txt", "d.txt"][..]),
            };
            let expected = (names(conflicts), names(&[]), names(merged));
            assert_eq!(told().await, expected, "{verb:?}");
            // One edited and one resolved, and both go over to the edited ones.
            settle(&wt, "a.txt").await;
            write(&wt, merged[0], "edited\n");
            let mut edited = vec!["a.txt", merged[0]];
            let expected =
                |edited: &[&str]| (names(&conflicts[1..]), names(edited), names(&merged[1..]));
            assert_eq!(told().await, expected(&edited), "{verb:?}");
            git(&wt, &["add", merged[0]]).await;
            write(&wt, "new.txt", "mine\n");
            edited.push("new.txt");
            assert_eq!(told().await, expected(&edited), "{verb:?}: staged");
            // Git's tree counts only for its own stop.
            let tree = f.own_data(&wt).join("AUTO_MERGE");
            let text = std::fs::read(&tree).unwrap();
            let later = SystemTime::now() + Duration::from_secs(5);
            std::fs::write(&tree, text).unwrap();
            let file = std::fs::File::options().write(true).open(&tree).unwrap();
            file.set_modified(later).unwrap();
            let (_, edited, merged_now) = told().await;
            assert_eq!(merged_now, names(&[]), "{verb:?}");
            assert!(merged.iter().all(|file| edited.contains(&file.to_string())));
        }
    }

    /// A file that git itself changed and whose mode was changed since is an edit too.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_mode_changed_since_the_stop_is_an_edit() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let all = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(Path::new(&wt).join("c.txt"), all).unwrap();
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!((kept.edited.len(), kept.merged), (1, vec!["d.txt".into()]));
    }

    #[tokio::test]
    async fn ignored_files_are_told_and_an_ignored_folder_is_one() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        write(&wt, "build/deep/one.o", "o\n");
        write(&wt, "build/two.o", "o\n");
        write(&wt, "logs/x.log", "log\n");
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.ignored, ["build/", "logs/x.log"]);
        assert_eq!(kept.edited, [""; 0]);
    }

    #[tokio::test]
    async fn commits_are_told_newest_first_and_counted_whole() {
        let f = Fixture::new().await;
        let wt = f.leftover("main").await;
        for at in 0..NAMED_COMMITS + 2 {
            git(&wt, &["commit", "--allow-empty", "-m", &format!("n{at}")]).await;
        }
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.commit_count as usize, NAMED_COMMITS + 2);
        assert_eq!(kept.commits.len(), NAMED_COMMITS);
        assert_eq!(kept.commits[0].subject, format!("n{}", NAMED_COMMITS + 1));
        assert_eq!(kept.commits[0].id, rev(&wt, "HEAD").await);
        assert_eq!(kept.commits[1].id, rev(&wt, "HEAD^").await);
    }

    /// Reading none as all resolved would tell a conflict as an ordinary change.
    #[tokio::test]
    async fn conflicts_over_a_damaged_index_are_an_error() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let index = index_in(&wt, &[]).await.unwrap();
        assert_eq!(conflicts_of(&index.staged).len(), 2, "control");
        std::fs::write(f.own_data(&wt).join("index"), "no index\n").unwrap();
        assert!(index_in(&wt, &[]).await.is_err());
        let kept = f.kept(&wt).await.unwrap();
        assert!(kept.unread.unwrap().contains("index file"), "git's reason");
        assert_eq!(kept.resume_hold, Some(HoldWhy::Unread.into()));
    }

    /// A folder that nobody may list or a file that nobody may read, until it is dropped.
    struct Closed(PathBuf);

    impl Closed {
        /// None as root, whom no mode stops.
        fn new(folder: PathBuf) -> Option<Self> {
            #[cfg(windows)]
            {
                let mut deny = std::process::Command::new("icacls.exe");
                deny.arg(&folder).args(["/deny", "*S-1-1-0:(RD)"]);
                assert!(deny.output().unwrap().status.success());
            }
            #[cfg(unix)]
            Self::allow(&folder, 0o000);
            let closed = Self(folder);
            let is_closed = match closed.0.is_dir() {
                true => std::fs::read_dir(&closed.0).is_err(),
                false => std::fs::read(&closed.0).is_err(),
            };
            is_closed.then_some(closed)
        }

        #[cfg(unix)]
        fn allow(folder: &Path, mode: u32) {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(folder, mode).unwrap();
        }
    }

    impl Drop for Closed {
        fn drop(&mut self) {
            #[cfg(windows)]
            let _ = std::process::Command::new("icacls.exe")
                .arg(&self.0)
                .args(["/remove:d", "*S-1-1-0"])
                .output();
            #[cfg(unix)]
            Self::allow(&self.0, 0o755);
        }
    }

    /// Git only warns about a folder that it can't open, and the files in it would go unseen.
    #[tokio::test]
    async fn a_folder_that_git_cant_open_keeps_the_checkout() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        write(&wt, "mine/new.txt", "mine\n");
        let Some(closed) = Closed::new(Path::new(&wt).join("mine")) else {
            return;
        };
        let kept = f.kept(&wt).await.unwrap();
        let why = kept.unread.clone().expect("told as unread");
        assert!(why.contains("could not open directory"), "{why}");
        let refused = f.remove(&wt, &kept.token).await.unwrap_err();
        drop(closed);
        assert!(refused.to_string().contains("Nothing was removed"));
        assert!(Path::new(&wt).join("mine/new.txt").exists());
    }

    /// A submodule's own commits would go with the checkout, and git can't tell of them.
    #[tokio::test]
    async fn a_checkout_with_submodule_data_is_told_as_unread() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        std::fs::create_dir(f.own_data(&wt).join("modules")).unwrap();
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.unread, Some(submodule_words(&kept)));
        assert_eq!(f.hold(&wt).await.0, Some(HoldWhy::Unread));
    }

    /// Git deletes what is in a submodule's folder, and its status shows none of it.
    #[tokio::test]
    async fn a_checkout_with_anything_in_a_submodules_folder_is_told_as_unread() {
        let f = Fixture::new().await;
        let inner = f.places.base.parent().unwrap().join("inner");
        let inner = inner.to_string_lossy().into_owned();
        git(&f.repo, &["clone", "-q", &f.repo, &inner]).await;
        let link = format!("160000,{},deep/sub", rev(&inner, "HEAD").await);
        git(&f.repo, &["switch", "main"]).await;
        git(&f.repo, &["update-index", "--add", "--cacheinfo", &link]).await;
        git(&f.repo, &["commit", "-m", "a submodule"]).await;
        git(&f.repo, &["switch", "--detach"]).await;
        let wt = f.start(Merge).await.wt;
        let before = f.kept(&wt).await.unwrap();
        assert_eq!(before.unread, None, "never set up");

        let sub = Path::new(&wt).join("deep/sub");
        let _ = std::fs::remove_dir(&sub);
        git(&wt, &["clone", "-q", &inner, "deep/sub"]).await;
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(
            (&kept.edited, &kept.ignored),
            (&before.edited, &vec![]),
            "the premise"
        );
        let why = Some(submodule_words(&kept));
        assert_eq!(kept.unread, why);
        let refused = f.remove(&wt, &kept.token).await.unwrap_err().to_string();
        assert!(refused.contains(SUBMODULE_DATA), "{refused}");
        assert!(sub.join("a.txt").exists());
        std::fs::remove_dir_all(sub.join(".git")).unwrap();
        let only_files = f.kept(&wt).await.unwrap();
        assert_eq!(only_files.edited, before.edited, "the premise");
        assert_eq!(only_files.unread, why);
        assert!(f.remove(&wt, &only_files.token).await.is_err());
        assert!(sub.join("a.txt").exists());
        std::fs::remove_dir_all(&sub).unwrap();
        assert_eq!(f.kept(&wt).await.unwrap().unread, None, "without it");
        if let Some(closed) = Closed::new(Path::new(&wt).join("deep")) {
            // Windows still finds out that nothing of that name is in a folder nobody may list.
            let may_hold = may_hold_files(Path::new(&wt), b"deep/sub");
            drop(closed);
            assert_eq!(may_hold, !cfg!(windows), "a folder above it closed");
        }
        std::fs::create_dir(&sub).unwrap();
        assert_eq!(f.kept(&wt).await.unwrap().unread, None, "an empty one");
        if let Some(closed) = Closed::new(sub.clone()) {
            assert!(may_hold_files(Path::new(&wt), b"deep/sub"), "a closed one");
            drop(closed);
        }
        std::fs::remove_dir(&sub).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&sub, Path::new(&inner));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&inner, &sub).unwrap();
        assert!(may_hold_files(Path::new(&wt), b"deep/sub"), "a link");

        // The clean-up sees them too, where nothing else keeps the checkout.
        let wt = f.leftover("main").await;
        assert!(f.kept(&wt).await.is_none(), "control: nothing in it");
        write(&wt, "deep/sub/mine.txt", "mine\n");
        assert!(f.kept(&wt).await.is_some());
        let (state, base) = (AppState::default(), &f.places.base);
        let swept = cleanup_orphaned_resolve_worktrees(&state, &f.repo, &[], base);
        swept.await.unwrap();
        assert!(Path::new(&wt).join("deep/sub/mine.txt").exists());
    }

    /// The way out that a reason of `kept` ends in while its folder is there.
    fn by_hand(kept: &KeptResolve, is_read: bool) -> String {
        let path = &kept.worktree_path;
        let once = match is_read {
            true => {
                "Close the programs that use its folder and open this list again. If that doesn't \
                 help: once"
            }
            false => "Once",
        };
        format!(
            "{once} you have what you need from it, delete its folder by hand, then run \
             `git worktree remove --force \"{path}\"` in the repository."
        )
    }

    /// What `kept` says of a submodule's data while its folder is there.
    fn submodule_words(kept: &KeptResolve) -> String {
        let path = &kept.worktree_path;
        format!(
            "{SUBMODULE_DATA} Once you have what you need from it, delete the folder of this \
             checkout, then run `git worktree remove --force \"{path}\"` in the repository."
        )
    }

    /// The clean-up over every checkout that no record names.
    async fn sweep(f: &Fixture) {
        let (state, base) = (AppState::default(), &f.places.base);
        let swept = cleanup_orphaned_resolve_worktrees(&state, &f.repo, &[], base);
        swept.await.unwrap();
    }

    /// Each state is a checkout of its own, all of them there at once. What is kept is a row of the
    /// list, but for what is in use, and what isn't goes. In tables it is asked from a sibling.
    #[tokio::test]
    async fn every_hidden_state_is_a_row_exactly_when_the_sweep_leaves_it() {
        const RESET: &str = "a squash that was reset";
        let states = [
            ("nothing", false),
            (RESET, true),
            ("a commit that a bisect names", true),
            ("a commit that a rebase names", true),
            ("a folder that git can't open", true),
            ("lost lists, a new file", true),
            ("lost lists, a new file beside the second", true),
            ("lost lists, what they ignored", false),
            ("no index, a file", true),
            ("no index, empty folders", false),
            ("no .git, a file of a submodule's", true),
            ("no .git, a folder that git can't open", true),
        ];
        let mut wrong = Vec::new();
        for in_tables in [false, true] {
            let f = Fixture::new().await;
            if in_tables && !f.keep_refs_in_tables().await {
                continue;
            }
            git(&f.repo, &["switch", "main"]).await;
            write(&f.repo, "my sub/.gitignore", "gen.txt\n");
            write(&f.repo, "my sub/s.txt", "v0\n");
            git(&f.repo, &["add", "-A"]).await;
            let link = format!("160000,{},deep/sub", rev(&f.repo, "HEAD").await);
            git(&f.repo, &["update-index", "--add", "--cacheinfo", &link]).await;
            git(&f.repo, &["commit", "-m", "more"]).await;
            git(&f.repo, &["switch", "work"]).await;
            let mut from = f.repo.clone();
            if in_tables {
                let sibling = f.places.base.parent().unwrap().join("a sibling");
                from = sibling.to_string_lossy().into_owned();
                git(&f.repo, &["worktree", "add", "--detach", &from, "other"]).await;
            }
            let (mut all, mut closed) = (Vec::new(), Vec::new());
            for (state, is_kept) in states {
                let wt = match state {
                    RESET => f.start(Squash).await.wt,
                    _ => f.leftover("main").await,
                };
                let at = |file: &str| Path::new(&wt).join(file);
                match state {
                    RESET => drop(git(&wt, &["reset", "--hard"]).await),
                    "a commit that a bisect names" | "a commit that a rebase names" => {
                        let name = match state.contains("bisect") {
                            true => "refs/bisect/bad",
                            false => "refs/rewritten/onto",
                        };
                        let args = ["commit-tree", "-m", state, "HEAD^{tree}"];
                        let id = git(&wt, &args).await;
                        git(&wt, &["update-ref", name, id.trim()]).await;
                    }
                    "lost lists, a new file" => write(&wt, "new/mine.txt", "mine\n"),
                    "lost lists, a new file beside the second" => {
                        write(&wt, "my sub/mine.txt", "mine\n");
                    }
                    "no .git, a file of a submodule's" => write(&wt, "deep/sub/a.txt", "mine\n"),
                    _ if state.ends_with("can't open") => write(&wt, "mine/new.txt", "mine\n"),
                    _ => {}
                }
                if state.starts_with("lost lists") {
                    for file in ["my sub/gen.txt", "x.log", "build/out.txt"] {
                        write(&wt, file, "made\n");
                    }
                    for file in [".gitignore", "my sub/.gitignore"] {
                        std::fs::remove_file(at(file)).unwrap();
                    }
                }
                if state == "no index, empty folders" {
                    std::fs::remove_dir_all(&wt).unwrap();
                    std::fs::create_dir_all(at("one/two")).unwrap();
                } else if state.starts_with("lost lists") || state.starts_with("no ") {
                    std::fs::remove_file(at(".git")).unwrap();
                }
                if state.starts_with("no index") {
                    std::fs::remove_file(f.own_data(&wt).join("index")).unwrap();
                }
                if state.ends_with("can't open") {
                    let Some(shut) = Closed::new(at("mine")) else {
                        continue;
                    };
                    closed.push(shut);
                }
                all.push((state, is_kept, wt));
            }
            git(&f.repo, &["branch", "-D", "feature", "twin"]).await;

            let list = kept_resolves(&from, &[], &[], &f.places).await.unwrap();
            let (app, base) = (AppState::default(), &f.places.base);
            let swept = cleanup_orphaned_resolve_worktrees(&app, &from, &[], base).await;
            swept.unwrap();
            drop(closed);
            for (state, is_kept, wt) in &all {
                let row = list.iter().find(|kept| is_at(kept, wt));
                let now = (row.is_some(), f.lists(wt).await, Path::new(wt).exists());
                if now != (*is_kept, *is_kept, *is_kept) {
                    wrong.push(format!(
                        "{state}, {in_tables}: (row, listed, there) {now:?}"
                    ));
                }
                let Some(row) = row else {
                    continue;
                };
                let commits = row.commits.iter().map(|commit| commit.subject.as_str());
                let commits: Vec<&str> = commits.collect();
                match *state {
                    RESET => assert_eq!(commits, ["feat b", "feat a"]),
                    _ if state.starts_with("a commit") => assert_eq!(commits, [*state]),
                    _ if state.starts_with("a folder") => {
                        let why = row.unread.as_deref().unwrap();
                        let (first, second) = why.split_once('\n').unwrap();
                        assert_eq!(first, format!("{NOT_ALL_READ} {}", by_hand(row, true)));
                        assert!(second.contains("could not open directory"), "{why}");
                    }
                    _ => assert_eq!(row.unread.as_deref(), Some(LOST_GIT), "{state}"),
                }
            }
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// Another window's start makes its checkout before there is anything in it to keep.
    #[tokio::test]
    async fn the_sweep_leaves_a_checkout_that_is_in_use_or_may_be() {
        let mut wrong = Vec::new();
        for (case, stays) in [
            ("a start that runs", true),
            ("one without its mark yet", true),
            ("a finish that runs", true),
            ("a journal that can't be read", true),
            ("one that doesn't say where it began", true),
            ("a start whose time can't be read", true),
            ("one called done whose time can't be read", true),
            ("a start that ended", false),
            ("one that ended, whose time can't be read", false),
        ] {
            let f = Fixture::new().await;
            let wt = f.leftover("main").await;
            let tip = rev(&f.repo, "main").await;
            let op = f.entry(&f.repo, "Merge feature → main", "main", &tip);
            let op = op.await;
            if case != "one without its mark yet" {
                std::fs::write(f.mark(&wt), &op).unwrap();
            }
            match case {
                "a finish that runs" => {
                    crate::oplog::claim_finish_at(&f.repo, &op, "them", Utc::now()).unwrap();
                }
                "a journal that can't be read" => {
                    let store = crate::oplog::store_path(&f.repo).unwrap();
                    std::fs::write(store, "no json").unwrap();
                }
                "one that doesn't say where it began" => {
                    let change = json!({"status": "done", "preOpTip": null});
                    Fixture::rewrite(&f.repo, &op, Some(change));
                }
                "a start that ended" => {
                    Fixture::rewrite(&f.repo, &op, Some(json!({"status": "failed"})));
                }
                _ if case.ends_with("time can't be read") => {
                    let status = match case {
                        "a start whose time can't be read" => "pending",
                        "one called done whose time can't be read" => "done",
                        _ => "failed",
                    };
                    let change = json!({"status": status, "startedAt": "yesterday"});
                    Fixture::rewrite(&f.repo, &op, Some(change));
                }
                _ => Fixture::rewrite(&f.repo, &op, Some(json!({"status": "pending"}))),
            }
            let row = f.kept(&wt).await;
            let told = match case {
                "a journal that can't be read" => Some(NO_HISTORY),
                "one that doesn't say where it began" => Some(USE_UNKNOWN),
                _ if stays && case.ends_with("time can't be read") => Some(USE_UNKNOWN),
                _ => None,
            };
            let why = row.as_ref().and_then(|row| row.unread.as_deref());
            let first = why.and_then(|why| why.split_once('\n'));
            if (row.is_some(), first.map(|(first, _)| first)) != (told.is_some(), told) {
                wrong.push(format!("{case}: {row:?}"));
            }
            if let (Some(row), Some((_, error))) = (&row, first) {
                assert!(!error.is_empty(), "{case}");
                assert_eq!(row.resume_hold, Some(HoldWhy::Unread.into()), "{case}");
                assert!(f.remove(&wt, &row.token).await.ok() != Some(RemovalStatus::Removed));
            }
            sweep(&f).await;
            if f.lists(&wt).await != stays {
                wrong.push(format!("{case}: the clean-up"));
            }
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// A finish can take the entry while the clean-up looks, and a start can stop meanwhile, after
    /// which it isn't in use. So each of the two questions around the look counts by itself.
    #[tokio::test]
    async fn the_sweep_asks_for_use_before_and_after_its_look() {
        for case in [
            "taken during the look",
            "stopped during the look",
            "neither",
        ] {
            let f = Fixture::new().await;
            let wt = f.leftover("main").await;
            let tip = rev(&f.repo, "main").await;
            let op = f.entry(&f.repo, "Merge feature → main", "main", &tip).await;
            std::fs::write(f.mark(&wt), &op).unwrap();
            let (repo, mark) = (f.repo.clone(), f.own_data(&wt).join("MERGE_HEAD"));
            match case {
                "taken during the look" => BETWEEN_READS.set(Some(Box::new(move || {
                    crate::oplog::claim_finish_at(&repo, &op, "them", Utc::now()).unwrap();
                }))),
                "stopped during the look" => {
                    Fixture::rewrite(&repo, &op, Some(json!({"status": "pending"})));
                    BETWEEN_READS.set(Some(Box::new(move || {
                        std::fs::write(mark, tip).unwrap();
                        Fixture::rewrite(&repo, &op, Some(json!({"status": "paused"})));
                    })));
                }
                _ => {}
            }
            let listed = list_worktree_records(&f.repo).await.unwrap();
            let record = listed.iter().find(|r| is_same(&r.path, &wt)).unwrap();
            let may = may_sweep(&f.repo, &listed, &record.path).await;
            BETWEEN_READS.take();
            assert_eq!(may, case == "neither", "{case}");
        }
    }

    /// Runs each command of git that `why` names, in the repository.
    async fn follow(f: &Fixture, why: &str) {
        let commands = why.split('`').filter(|text| text.starts_with("git "));
        let mut count = 0;
        for command in commands {
            let (words, path) = command.split_once(" \"").expect(command);
            let mut args: Vec<&str> = words.split(' ').skip(1).collect();
            args.push(path.strip_suffix('"').unwrap());
            git(&f.repo, &args).await;
            count += 1;
        }
        assert!(count > 0, "{why}");
    }

    /// Git's own folder for the checkout outlasts the other one, and so does what is damaged in it.
    #[tokio::test]
    async fn the_way_out_of_a_damaged_checkout_ends_its_row() {
        let damages = [
            ("the index", "index"),
            ("the history", "logs/HEAD"),
            ("the list of picks", "sequencer/todo"),
            ("a commit of the stop", "CHERRY_PICK_HEAD"),
            ("a ref of its own", "refs/worktree/rescue"),
            ("the index of a locked one", "index"),
            #[cfg(target_os = "linux")]
            ("two staged names", ""),
        ];
        for (case, file) in damages {
            for is_told_gone in [false, true] {
                let f = Fixture::new().await;
                let wt = f.start(Rebase).await.wt;
                if file.is_empty() {
                    #[cfg(target_os = "linux")]
                    for name in [&b"n\xe8"[..], b"n\xe9"] {
                        use std::os::unix::ffi::OsStrExt;
                        let name = std::ffi::OsStr::from_bytes(name);
                        std::fs::write(Path::new(&wt).join(name), "mine").unwrap();
                    }
                    git(&wt, &["add", "-A"]).await;
                } else {
                    std::fs::write(f.own_data(&wt).join(file), [0; 64]).unwrap();
                }
                if case.contains("locked") {
                    git(&f.repo, &["worktree", "lock", &wt]).await;
                }
                let there = f.kept(&wt).await.expect(case);
                let why = there.unread.clone().expect(case);
                let first = why.lines().next().unwrap();
                let (is_read, lead) = match file {
                    "" => (false, LOOK_ALIKE),
                    _ => (true, NOT_ALL_READ),
                };
                let path = &there.worktree_path;
                if case.contains("locked") {
                    let unlock = format!("run `git worktree unlock \"{path}\"` and then `git");
                    assert!(first.contains(&unlock), "{case}: {why}");
                } else {
                    assert_eq!(
                        first,
                        format!("{lead} {}", by_hand(&there, is_read)),
                        "{case}"
                    );
                }
                assert_eq!(
                    why.lines().count(),
                    1 + usize::from(is_read),
                    "{case}: {why}"
                );

                std::fs::remove_dir_all(&wt).unwrap();
                let gone = f.kept(&wt).await.expect(case);
                let gone = gone.unread.expect(case);
                let lead = format!("{lead} To clear what Git still keeps of it, run `git worktree");
                assert!(gone.starts_with(&lead), "{case}: {gone}");
                assert!(!gone.contains("its folder"), "{case}: {gone}");
                follow(&f, if is_told_gone { &gone } else { &why }).await;
                assert!(f.kept(&wt).await.is_none(), "{case}");
                assert!(!f.lists(&wt).await && !f.own_data(&wt).exists(), "{case}");
            }
        }
    }

    /// Git only warns about such a ref, which can be the last name of a commit.
    #[tokio::test]
    async fn a_ref_of_its_own_that_git_cant_read_keeps_the_checkout() {
        let f = Fixture::new().await;
        let wt = f.leftover("main").await;
        let own = ["commit-tree", "-m", "a good one", "HEAD^{tree}"];
        let own = git(&wt, &own).await;
        git(&wt, &["update-ref", "refs/worktree/own", own.trim()]).await;
        let lost = ["commit-tree", "-m", "only here", "HEAD^{tree}"];
        let lost = git(&wt, &lost).await;
        let at = f.own_data(&wt).join("refs/worktree/rescue");
        std::fs::write(at, format!("{}x\n", lost.trim())).unwrap();
        for is_named in [true, false] {
            if !is_named {
                git(&wt, &["update-ref", "-d", "refs/worktree/own"]).await;
            }
            let kept = f.kept(&wt).await.expect("shown");
            let why = kept.unread.as_deref().expect("told as unread");
            let (first, second) = why.split_once('\n').unwrap();
            assert_eq!(first, format!("{NOT_ALL_READ} {}", by_hand(&kept, true)));
            assert!(second.contains("refs/worktree/rescue"), "{why}");
            // What could be read is told all the same.
            assert_eq!(kept.commit_count, u32::from(is_named));
            assert!(f.remove(&wt, &kept.token).await.is_err());
        }
        sweep(&f).await;
        assert!(f.lists(&wt).await && Path::new(&wt).exists());
    }

    /// What the way out of another reason deletes with git's folder is told ahead of that reason.
    #[tokio::test]
    async fn a_submodules_data_is_told_ahead_of_damage() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        std::fs::create_dir(f.own_data(&wt).join("modules")).unwrap();
        std::fs::write(f.own_data(&wt).join("MERGE_HEAD"), [0; 64]).unwrap();
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.unread, Some(submodule_words(&kept)));
    }

    /// The way out that the data has would delete a checkout that may be in use.
    #[tokio::test]
    async fn a_doubt_about_use_is_told_ahead_of_a_submodules_data() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        std::fs::create_dir(f.own_data(&wt).join("modules")).unwrap();
        std::fs::write(crate::oplog::store_path(&f.repo).unwrap(), "no json").unwrap();
        let why = f.kept(&wt).await.unwrap().unread.unwrap();
        assert!(why.starts_with(&format!("{NO_HISTORY}\n")), "{why}");
    }

    /// Git can't be asked in the folder then, or answers for a repository around it.
    #[tokio::test]
    async fn the_way_out_of_a_damaged_git_file_connects_the_folder_again() {
        for (case, lead) in [
            ("no pointer", NOT_ALL_READ),
            ("a folder", NOT_ALL_READ),
            ("a folder, in another repository", NO_GIT),
        ] {
            let f = Fixture::new().await;
            let wt = f.start(Merge).await.wt;
            let at = Path::new(&wt).join(".git");
            if case.ends_with("repository") {
                git(&f.places.base.to_string_lossy(), &["init"]).await;
            }
            std::fs::remove_file(&at).unwrap();
            match case {
                "no pointer" => std::fs::write(&at, "no pointer\n").unwrap(),
                _ => std::fs::create_dir(&at).unwrap(),
            }
            let why = f.kept(&wt).await.unwrap().unread.expect(case);
            let first = why.lines().next().unwrap();
            assert_eq!(first, format!("{lead} {CONNECT}"), "{case}");
            assert_eq!(why.lines().count() == 2, lead == NOT_ALL_READ, "{case}");
            std::fs::rename(&at, f.places.base.with_extension("out")).unwrap();
            git(&f.repo, &["worktree", "repair"]).await;
            assert_eq!(f.kept(&wt).await.unwrap().unread, None, "{case}");
        }
    }

    /// Where the removal after a finish was stopped, what the start noted is gone all the same, so that
    /// the clean-up takes the checkout although nothing else names the merged commits any more.
    #[tokio::test]
    async fn a_finished_checkout_that_couldnt_be_removed_goes_once_its_branch_is_deleted() {
        for (verb, in_tables) in [(Squash, false), (Rebase, false), (Squash, true)] {
            let f = Fixture::new().await;
            if in_tables && !f.keep_refs_in_tables().await {
                continue;
            }
            let wt = f.start(verb).await.wt;
            git(&f.repo, &["worktree", "lock", &wt]).await;
            assert_eq!(f.finish_whole(&wt).await, "merged", "{verb:?}");
            assert!(f.lists(&wt).await, "{verb:?}: the premise");
            let noted = git(&wt, &["for-each-ref", "refs/worktree/"]).await;
            assert_eq!(noted, "", "{verb:?}");
            git(&f.repo, &["worktree", "unlock", &wt]).await;
            git(&f.repo, &["branch", "-D", "feature", "twin"]).await;
            sweep(&f).await;
            assert!(!f.lists(&wt).await, "{verb:?}");
            assert!(!Path::new(&wt).exists(), "{verb:?}");
        }
    }

    /// A symbolic ref of the user's own can lead out of the checkout.
    #[tokio::test]
    async fn giving_up_what_a_start_noted_leaves_the_branch_that_an_alias_leads_to() {
        let f = Fixture::new().await;
        let wt = f.start(Squash).await.wt;
        git(&wt, &["branch", "save", BRINGS]).await;
        git(
            &wt,
            &["symbolic-ref", "refs/worktree/alias", "refs/heads/save"],
        )
        .await;
        let saved = git(&f.repo, &["for-each-ref", "refs/heads/save"]).await;
        assert_ne!(saved, "", "the premise");
        forget_brings(&f.repo, &wt).await;
        let left = git(&f.repo, &["for-each-ref", "refs/heads/save"]).await;
        assert_eq!(left, saved);
        let noted = git(&wt, &["for-each-ref", "refs/worktree/"]).await;
        assert_eq!(noted, "");
    }

    /// An abort whose removal is stopped keeps its record, so the checkout can still be finished.
    #[tokio::test]
    async fn an_abort_that_was_stopped_leaves_what_a_start_noted() {
        let f = Fixture::new().await;
        let stopped = f.start(Squash).await;
        let (app, roots) = (AppState::default(), &f.places.roots);
        let abort = async || {
            let (wt, op, key) = (&stopped.wt, Some(&*stopped.op), Some(&*f.repo));
            let out = abort_local_pr_merge(&app, &f.repo, wt, roots, op, key).await;
            out.unwrap().removed
        };
        git(&f.repo, &["worktree", "lock", &stopped.wt]).await;
        assert!(!abort().await, "the premise");
        assert_eq!(
            rev(&stopped.wt, BRINGS).await,
            rev(&f.repo, "feature").await
        );
        git(&f.repo, &["worktree", "unlock", &stopped.wt]).await;
        assert!(abort().await && !f.lists(&stopped.wt).await);
    }

    /// The copy of the index that stands in for the lost lists is git's to write, and a split one
    /// has a part in the repository.
    #[tokio::test]
    async fn a_look_at_a_lost_folder_leaves_the_repository_as_it_was() {
        fn files_in(folder: &Path, found: &mut Vec<(PathBuf, Vec<u8>)>) {
            for entry in std::fs::read_dir(folder).unwrap() {
                let place = entry.unwrap().path();
                match place.is_dir() {
                    true => files_in(&place, found),
                    false => found.push((place.clone(), std::fs::read(&place).unwrap())),
                }
            }
        }
        for is_split in ["false", "true"] {
            let f = Fixture::new().await;
            git(&f.repo, &["config", "core.splitIndex", is_split]).await;
            let wt = f.leftover("main").await;
            settle(&wt, "a.txt").await;
            git(&wt, &["reset", "--hard"]).await;
            write(&wt, "x.log", "made\n");
            for file in [".git", ".gitignore"] {
                std::fs::remove_file(Path::new(&wt).join(file)).unwrap();
            }
            let git_dir = Path::new(&f.repo).join(".git");
            let hook = git_dir.join("hooks/post-index-change");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            let ran = f.places.base.parent().unwrap().join("ran");
            let at = ran
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            crate::test_exec::write_executable(&hook, &format!("#!/bin/sh\necho > '{at}'\n"));
            let files = || {
                let mut found = Vec::new();
                files_in(&git_dir, &mut found);
                found.sort();
                found
            };
            let before = files();
            let is_shared = |(at, _): &(PathBuf, _)| at.to_string_lossy().contains("sharedindex.");
            assert_eq!(before.iter().any(is_shared), is_split == "true", "premise");
            assert!(f.kept(&wt).await.is_none(), "split {is_split}");
            write(&wt, "mine.txt", "mine\n");
            assert!(f.kept(&wt).await.is_some(), "split {is_split}");
            assert!(files() == before, "split {is_split}");
            assert!(!ran.exists(), "split {is_split}: a hook ran");
            let mut control = std::process::Command::new("git");
            control.args(["-C", &f.repo, "read-tree", "HEAD"]);
            assert!(control.test_git_env().status().unwrap().success());
            assert!(ran.exists(), "control");
        }
    }

    /// Git's status shows no edit of a file that it was told not to check.
    #[tokio::test]
    async fn an_edit_of_a_file_that_git_doesnt_check_is_told_as_unread() {
        for bit in ["--assume-unchanged", "--skip-worktree"] {
            let f = Fixture::new().await;
            let (stopped, done) = (f.start(Merge).await.wt, f.leftover("main").await);
            for wt in [&stopped, &done] {
                git(wt, &["update-index", bit, "e.txt"]).await;
            }
            assert_eq!(f.kept(&stopped).await.unwrap().unread, None, "{bit}");
            assert!(f.kept(&done).await.is_none(), "{bit}: as git has it");
            for wt in [&stopped, &done] {
                write(wt, "e.txt", "mine\n");
                let status = git(wt, &["status", "--porcelain", "e.txt"]).await;
                assert_eq!(status, "", "{bit}: the premise");
            }
            let kept = f.kept(&stopped).await.unwrap();
            let why = format!("{NOT_CHECKED} {}", by_hand(&kept, false));
            assert_eq!(kept.unread.as_deref(), Some(&*why), "{bit}");
            let refused = f.remove(&stopped, &kept.token).await.unwrap_err();
            assert!(refused.to_string().contains(&why), "{refused}");
            let kept = f.kept(&done).await.expect("the clean-up keeps it");
            let why = format!("{NOT_CHECKED} {}", by_hand(&kept, false));
            assert_eq!(kept.unread.as_deref(), Some(&*why), "{bit}");
            sweep(&f).await;
            for wt in [&stopped, &done] {
                let text = std::fs::read_to_string(Path::new(wt).join("e.txt"));
                assert_eq!(text.unwrap(), "mine\n", "{bit}");
            }
            // What is no longer there is nobody's work.
            std::fs::remove_file(Path::new(&done).join("e.txt")).unwrap();
            assert!(f.kept(&done).await.is_none(), "{bit}: deleted");
            // And the way that the words name ends the row.
            write(&done, "e.txt", "mine\n");
            assert!(f.kept(&done).await.is_some(), "{bit}: again");
            std::fs::remove_dir_all(&done).unwrap();
            sweep(&f).await;
            assert!(!f.lists(&done).await, "{bit}: deleted by hand");
        }
    }

    /// A sparse checkout has that bit on every file that it leaves out.
    #[tokio::test]
    async fn a_sparse_checkout_hides_nothing() {
        let f = Fixture::new().await;
        let (stopped, done) = (f.start(Merge).await.wt, f.leftover("main").await);
        for wt in [&stopped, &done] {
            let sparse = ["sparse-checkout", "set", "--no-cone", "/*", "!e.txt"];
            git(wt, &sparse).await;
            assert!(!Path::new(wt).join("e.txt").exists(), "the premise");
        }
        assert_eq!(f.kept(&stopped).await.unwrap().unread, None);
        assert!(f.kept(&done).await.is_none());
    }

    /// Once the folder is gone, or its `.git`, git's own data is all that says what was staged.
    #[tokio::test]
    async fn what_is_staged_alone_keeps_a_checkout_that_cant_be_asked() {
        for is_gone in [true, false] {
            for case in ["a new file", "a conflict", "no index", "nothing"] {
                let f = Fixture::new().await;
                let wt = f.leftover("main").await;
                match case {
                    "a new file" => settle(&wt, "mine.txt").await,
                    "a conflict" => {
                        let args = ["merge", "--squash", "feature"];
                        let out = run_git_raw(Some(&wt), &args, TEST_GIT_HANG_GUARD).await;
                        assert_eq!(out.unwrap().code, 1, "{case}: it stops");
                        std::fs::remove_file(f.own_data(&wt).join("SQUASH_MSG")).unwrap();
                        git(&wt, &["reset", "-q", "HEAD", "b.txt", "c.txt", "d.txt"]).await;
                    }
                    "no index" => std::fs::remove_file(f.own_data(&wt).join("index")).unwrap(),
                    _ => {}
                }
                match is_gone {
                    true => std::fs::remove_dir_all(&wt).unwrap(),
                    false => {
                        std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
                        // What is staged is the only copy.
                        for file in ["mine.txt", "a.txt", "b.txt", "c.txt", "d.txt"] {
                            let _ = std::fs::remove_file(Path::new(&wt).join(file));
                        }
                    }
                }
                let kept = f.kept(&wt).await;
                // Nothing says that what is left without an index is git's own.
                let is_left = case == "no index" && !is_gone;
                let is_kept = is_left || matches!(case, "a new file" | "a conflict");
                assert_eq!(kept.is_some(), is_kept, "{case}, gone {is_gone}");
                if let (Some(kept), true) = (kept, is_gone) {
                    let told = (kept.edited.join(" "), kept.conflicts.join(" "));
                    let expected = match case {
                        "a new file" => ("mine.txt", ""),
                        _ => ("", "a.txt"),
                    };
                    assert_eq!((&*told.0, &*told.1), expected);
                }
                sweep(&f).await;
                assert_eq!(f.lists(&wt).await, is_kept, "{case}, gone {is_gone}");
            }
        }
    }

    /// A folder that lost its `.git` is either what a removal left, or holds the user's files.
    #[tokio::test]
    async fn a_folder_without_its_git_stays_for_a_changed_or_new_file_alone() {
        for (case, is_kept) in [
            ("a removal that was cut off", false),
            ("one that took the list of ignored files too", false),
            ("a changed file", true),
            ("a new file", true),
            ("a file that git doesn't check", true),
        ] {
            let f = Fixture::new().await;
            let wt = f.leftover("main").await;
            write(&wt, "build/out.txt", "built\n");
            let bit = ["update-index", "--assume-unchanged", "e.txt"];
            git(&wt, &bit).await;
            for file in [".git", "b.txt", "c.txt"] {
                std::fs::remove_file(Path::new(&wt).join(file)).unwrap();
            }
            match case {
                "one that took the list of ignored files too" => {
                    std::fs::remove_file(Path::new(&wt).join(".gitignore")).unwrap();
                }
                "a changed file" => write(&wt, "a.txt", "mine\n"),
                "a new file" => write(&wt, "new/mine.txt", "mine\n"),
                "a file that git doesn't check" => write(&wt, "e.txt", "mine\n"),
                _ => {}
            }
            let kept = f.kept(&wt).await;
            assert_eq!(kept.is_some(), is_kept, "{case}");
            if let Some(kept) = kept {
                assert_eq!(kept.unread.as_deref(), Some(LOST_GIT), "{case}");
                assert!(LOST_GIT.contains("`git worktree repair`"));
                git(&f.repo, &["worktree", "repair"]).await;
                let again = f.kept(&wt).await.unwrap();
                let still = format!("{NOT_CHECKED} {}", by_hand(&again, false));
                let still = case.contains("doesn't check").then_some(still);
                assert_eq!(again.unread, still, "{case}: connected again");
            }
            sweep(&f).await;
            assert_eq!(Path::new(&wt).join("a.txt").exists(), is_kept, "{case}");
        }
    }

    /// Git takes a file there for a change of a tracked path, so it is none of the new ones.
    #[tokio::test]
    async fn a_file_in_the_place_of_a_submodules_folder_keeps_a_folder_without_its_git() {
        let mut wrong = Vec::new();
        for (case, is_kept) in [
            ("a file", true),
            ("a file under a bit of the index", true),
            ("an empty folder", false),
            ("nothing", false),
            ("a file that git always shows as changed", false),
        ] {
            let f = Fixture::new().await;
            git(&f.repo, &["switch", "main"]).await;
            let link = format!("160000,{},deep/sub", rev(&f.repo, "HEAD").await);
            write(&f.repo, "crlf.txt", "one\r\n");
            git(&f.repo, &["add", "-A"]).await;
            git(&f.repo, &["update-index", "--add", "--cacheinfo", &link]).await;
            git(&f.repo, &["commit", "-m", "a submodule"]).await;
            if case.ends_with("as changed") {
                write(&f.repo, ".gitattributes", "crlf.txt text\n");
                git(&f.repo, &["add", ".gitattributes"]).await;
                git(&f.repo, &["commit", "-m", "attributes"]).await;
            }
            git(&f.repo, &["switch", "-f", "work"]).await;
            let wt = f.leftover("main").await;
            let sub = Path::new(&wt).join("deep/sub");
            if case.ends_with("as changed") {
                let shown = git(&wt, &["status", "--porcelain"]).await;
                assert_eq!(shown, " M crlf.txt\n", "the premise");
            } else if case != "an empty folder" {
                std::fs::remove_dir(&sub).unwrap();
            }
            if case.starts_with("a file") && is_kept {
                std::fs::write(&sub, "only copy\n").unwrap();
            }
            if case.ends_with("the index") {
                git(&wt, &["update-index", "--skip-worktree", "deep/sub"]).await;
            }
            std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
            let kept = f.kept(&wt).await;
            let why = kept.and_then(|kept| kept.unread);
            if why.as_deref() != is_kept.then_some(LOST_GIT) {
                wrong.push(format!("{case}: {why:?}"));
            }
            sweep(&f).await;
            if Path::new(&wt).exists() != is_kept {
                wrong.push(format!("{case}: the clean-up"));
            }
            if case == "a file" && wrong.is_empty() {
                git(&f.repo, &["worktree", "repair"]).await;
                let again = f.kept(&wt).await.unwrap();
                assert_eq!(
                    (again.edited, again.unread),
                    (vec!["deep/sub".into()], None)
                );
            }
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// A list of ignored files that a sparse checkout left out still counts for git, by the index.
    #[tokio::test]
    async fn a_sparse_folder_without_its_git_stays_for_a_new_file() {
        for (file, is_kept) in [("mine.txt", true), ("x.log", false)] {
            let f = Fixture::new().await;
            let wt = f.leftover("main").await;
            let sparse = ["sparse-checkout", "set", "--no-cone", "/*", "!.gitignore"];
            git(&wt, &sparse).await;
            assert!(!Path::new(&wt).join(".gitignore").exists(), "the premise");
            std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
            write(&wt, file, "mine\n");
            assert_eq!(f.kept(&wt).await.is_some(), is_kept, "{file}");
        }
    }

    /// A submodule's own repository goes with the checkout, whatever state the folder is in.
    #[tokio::test]
    async fn a_submodules_repository_keeps_a_checkout_in_every_state() {
        for state in ["whole", "without its .git", "with a damaged .git", "gone"] {
            let f = Fixture::new().await;
            let wt = f.leftover("main").await;
            let pointer = Path::new(&wt).join(".git");
            let is_damaged = state == "with a damaged .git";
            match state {
                "gone" => std::fs::remove_dir_all(&wt).unwrap(),
                "whole" => {}
                "without its .git" => std::fs::remove_file(&pointer).unwrap(),
                _ => std::fs::write(&pointer, "no pointer\n").unwrap(),
            }
            assert_eq!(f.kept(&wt).await.is_some(), is_damaged, "{state}: control");
            let modules = f.own_data(&wt).join("modules");
            std::fs::create_dir(&modules).unwrap();
            let why = f.kept(&wt).await.expect(state).unread.unwrap();
            let connect = format!("{NOT_ALL_READ} {CONNECT}");
            // Git can't be asked in the folder then, and connecting it again deletes nothing.
            let first = match state {
                "without its .git" => LOST_GIT,
                "with a damaged .git" => &connect,
                _ => SUBMODULE_DATA,
            };
            assert!(why.starts_with(first), "{state}: {why}");
            sweep(&f).await;
            assert!(f.lists(&wt).await && modules.exists(), "{state}");
            if state.ends_with(".git") {
                if is_damaged {
                    std::fs::remove_file(&pointer).unwrap();
                }
                git(&f.repo, &["worktree", "repair"]).await;
                let again = f.kept(&wt).await.expect(state);
                assert_eq!(again.unread, Some(submodule_words(&again)), "{state}");
            }
        }
    }

    /// The subject of a squash is offered as the title of the next one.
    #[tokio::test]
    async fn subjects_are_read_as_utf_8_whatever_the_log_is_shown_in() {
        let f = Fixture::new().await;
        git(&f.repo, &["switch", "feature"]).await;
        git(&f.repo, &["commit", "--allow-empty", "-m", "café"]).await;
        git(&f.repo, &["switch", "work"]).await;
        let wt = f.start(Squash).await.wt;
        git(&f.repo, &["config", "i18n.logOutputEncoding", "ISO-8859-1"]).await;
        let resume = f.kept(&wt).await.unwrap().resume.expect("offered");
        assert_eq!(resume.suggested_title.as_deref(), Some("café"));
        let wt = f.leftover("main").await;
        git(&wt, &["commit", "--allow-empty", "-m", "à la main"]).await;
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.commits[0].subject, "à la main");
    }

    /// Two names that aren't UTF-8 can be shown as one, which would stand for both files. Only
    /// Linux takes such names.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn two_names_that_are_shown_as_one_are_told_as_unread() {
        use std::os::unix::ffi::OsStrExt;
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let mine = |name: &[u8]| {
            let name = std::ffi::OsStr::from_bytes(name);
            std::fs::write(Path::new(&wt).join(name), "mine\n").unwrap();
        };
        mine(b"n\xe8");
        let one = f.kept(&wt).await.unwrap();
        assert_eq!((&one.unread, one.edited.len()), (&None, 1), "one alone");
        mine(b"n\xe9");
        let two = f.kept(&wt).await.unwrap();
        assert_eq!(two.edited.len(), 1, "the premise");
        let why = format!("{LOOK_ALIKE} {}", by_hand(&two, false));
        assert_eq!(two.unread, Some(why));
        assert!(f.remove(&wt, &two.token).await.is_err());
        // Two that git ignores keep nothing, and are named with what does.
        let done = f.leftover("main").await;
        for name in [&b"n\xe8.log"[..], b"n\xe9.log"] {
            let name = std::ffi::OsStr::from_bytes(name);
            std::fs::write(Path::new(&done).join(name), "log").unwrap();
        }
        assert!(f.kept(&done).await.is_none(), "ignored ones alone");
        write(&done, "mine.txt", "mine");
        let kept = f.kept(&done).await.unwrap();
        let why = format!("{LOOK_ALIKE} {}", by_hand(&kept, false));
        assert_eq!(kept.unread, Some(why), "beside a new file");
        // Where the folder is gone, by what is staged.
        git(&wt, &["add", "-A"]).await;
        std::fs::remove_dir_all(&wt).unwrap();
        let gone = f.kept(&wt).await.unwrap();
        let why = gone.unread.unwrap();
        assert!(
            why.starts_with(&format!("{LOOK_ALIKE} To clear what Git")),
            "{why}"
        );
    }

    /// Behind a link there is nothing of the checkout, and a look there can go to another computer.
    #[test]
    fn a_file_behind_a_link_is_never_looked_at() {
        let dir = tempfile::tempdir().unwrap();
        let (top, theirs) = (dir.path().join("top"), dir.path().join("theirs"));
        for folder in [&top.join("src"), &theirs] {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join("f"), "a\n").unwrap();
        }
        let entry = |path: &str| Entry {
            kind: Kind::New,
            path: path.as_bytes().to_vec(),
            record: Vec::new(),
        };
        let stamps = || stamps_of(&top, &[entry("src/f")]).unwrap();
        let own = stamps();
        std::fs::remove_dir_all(top.join("src")).unwrap();
        let absent = stamps();
        #[cfg(windows)]
        crate::test_junction::make_junction(&top.join("src"), &theirs);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&theirs, top.join("src")).unwrap();
        let behind = stamps();
        std::fs::write(theirs.join("f"), "longer\n").unwrap();
        assert_eq!(stamps(), behind, "looked behind the link");
        assert_ne!(behind, absent, "told apart");
        assert_ne!(own, absent, "control");
    }

    /// Another window can carry a checkout on and write its record while the removal waits.
    #[tokio::test]
    async fn a_checkout_that_a_record_names_by_now_is_not_removed() {
        for (case, expected) in [
            ("a merge", RemovalStatus::Changed),
            ("a merge, spelled otherwise", RemovalStatus::Changed),
            ("an update", RemovalStatus::Changed),
            ("its entry", RemovalStatus::Changed),
            ("the update of a closed one", RemovalStatus::Removed),
            ("odd records", RemovalStatus::Removed),
            ("no store", RemovalStatus::Removed),
        ] {
            let f = Fixture::new().await;
            let stopped = f.start(Merge).await;
            let wt = &stopped.wt;
            let token = f.token(wt).await;
            let twisted = match cfg!(windows) {
                true => wt.replace('/', "\\").to_uppercase(),
                false => wt.clone(),
            };
            let elsewhere = json!({"worktreePath": "C:/elsewhere", "opId": stopped.op});
            let pr = match case {
                "a merge" => json!({"status": "merged", "pendingMerge": {"worktreePath": wt}}),
                "a merge, spelled otherwise" => {
                    json!({"status": "open", "pendingMerge": {"worktreePath": twisted}})
                }
                "an update" => json!({"status": "open", "pendingUpdate": {"worktreePath": wt}}),
                "its entry" => json!({"pendingMerge": elsewhere}),
                _ => json!({"status": "closed", "pendingUpdate": {"worktreePath": wt}}),
            };
            let odd = json!({"pendingMerge": {"worktreePath": 7}, "pendingUpdate": "odd"});
            let store = match case {
                "odd records" => json!({"a": "odd", "b": [5, null, odd]}),
                _ => json!({"a": "odd", "C:/another": [odd, pr]}),
            };
            if case != "no store" {
                std::fs::write(f.store(), store.to_string()).unwrap();
            }
            assert_eq!(f.remove(wt, &token).await.unwrap(), expected, "{case}");
            let is_there = Path::new(wt).join("a.txt").exists();
            assert_eq!(is_there, expected == RemovalStatus::Changed, "{case}");
        }

        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let token = f.token(&wt).await;
        std::fs::write(f.store(), "{").unwrap();
        let refused = f.remove(&wt, &token).await.unwrap_err().to_string();
        assert!(
            refused.contains("local pull requests can't be read"),
            "{refused}"
        );
        assert!(Path::new(&wt).join("a.txt").exists());
    }

    /// Remove stays held for a checkout with submodule data, so its words name the way by hand.
    #[tokio::test]
    async fn the_way_to_delete_a_checkout_with_submodule_data_works() {
        for case in [
            "one set up",
            "plain files",
            "one set up, the folder gone",
            "one set up, locked",
            "one set up, locked, the folder gone",
        ] {
            let f = Fixture::new().await;
            let inner = f.places.base.parent().unwrap().join("inner");
            let inner = inner.to_string_lossy().into_owned();
            git(&f.repo, &["clone", "-q", &f.repo, &inner]).await;
            git(&f.repo, &["switch", "main"]).await;
            let add = ["submodule", "add", "-q", &inner, "deep/sub"];
            git(&f.repo, &add).await;
            git(&f.repo, &["commit", "-m", "a submodule"]).await;
            git(&f.repo, &["switch", "--detach"]).await;
            let wt = f.start(Merge).await.wt;
            match case {
                "plain files" => write(&wt, "deep/sub/mine.txt", "mine\n"),
                _ => drop(git(&wt, &["submodule", "update", "--init"]).await),
            }
            if case.ends_with("gone") {
                std::fs::remove_dir_all(&wt).unwrap();
            }
            let is_locked = case.contains("locked");
            if is_locked {
                git(&f.repo, &["worktree", "lock", &wt]).await;
            }
            let kept = f.kept(&wt).await.unwrap();
            let path = &kept.worktree_path;
            let why = kept.unread.unwrap();
            assert!(why.starts_with(SUBMODULE_DATA), "{case}: {why}");
            if case.ends_with("gone") {
                let at = why.split("That data is in ").nth(1).expect("the place");
                let at = Path::new(at.split(". Once").next().unwrap());
                assert!(at.join("deep/sub").is_dir(), "{why}");
            }
            let first = why.contains("delete the folder of this checkout");
            assert_eq!(first, !case.ends_with("gone"), "{case}");
            if first {
                std::fs::remove_dir_all(path).unwrap();
            }
            let unlock = match is_locked {
                true => format!("`git worktree unlock \"{path}\"` and then "),
                false => String::new(),
            };
            let end =
                format!("run {unlock}`git worktree remove --force \"{path}\"` in the repository.");
            assert!(why.ends_with(&end), "{case}: {why}");
            follow(&f, &why).await;
            assert!(!f.lists(&wt).await && !f.own_data(&wt).exists(), "{case}");
        }
    }

    /// Git's record still names the place of a checkout that was moved away by hand, and another
    /// repository can be there by now.
    #[tokio::test]
    async fn nobody_is_told_to_delete_a_folder_that_isnt_the_checkouts_for_a_submodules_data() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        std::fs::create_dir(f.own_data(&wt).join("modules")).unwrap();
        std::fs::rename(&wt, format!("{wt}-saved")).unwrap();
        git(&f.repo, &["init", &wt]).await;
        write(&wt, "mine.txt", "mine\n");
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!(kept.unread.as_deref(), Some(NOT_ITS_RECORD));
        let refused = f.remove(&wt, &kept.token).await.unwrap_err().to_string();
        assert_eq!(refused, format!("{NOTHING_REMOVED} {NOT_ITS_RECORD}"));
        assert!(Path::new(&wt).join("mine.txt").exists());
    }

    /// Once a branch is deleted, what a stop names it by can be all that still has its commits.
    #[tokio::test]
    async fn commits_that_only_the_stop_itself_names_are_told() {
        let of_feature = &["feat b", "feat a"][..];
        for (case, told) in [
            ("a merge", of_feature),
            ("a squash", of_feature),
            ("a replay", of_feature),
            ("an update", &["base edits"]),
            ("a pick by hand", &["feat a"]),
            ("a pick by hand in tables", &["feat a"]),
            ("a revert by hand", &["feat a"]),
            ("a tag of its own", of_feature),
            ("a commit that git no longer has", &[]),
        ] {
            let f = Fixture::new().await;
            if case.ends_with("in tables") && !f.keep_refs_in_tables().await {
                continue;
            }
            let wt = match case {
                "a merge" => f.start(Merge).await.wt,
                "a squash" => f.start(Squash).await.wt,
                "a replay" => f.start(Rebase).await.wt,
                "an update" => f.start(Update).await.wt,
                _ => f.leftover("main").await,
            };
            let by_hand = match case {
                "a revert by hand" => Some("revert"),
                _ => case.starts_with("a pick").then_some("cherry-pick"),
            };
            if let Some(by_hand) = by_hand {
                let args = [by_hand, "feature~1"];
                let out = run_git_raw(Some(&wt), &args, TEST_GIT_HANG_GUARD).await;
                assert_eq!(out.unwrap().code, 1, "{case}: it stops");
            }
            if case == "a tag of its own" {
                write(&wt, "new.txt", "mine\n");
                git(&wt, &["tag", "-a", "-m", "it", "lent", "feature"]).await;
                git(&wt, &["update-ref", "refs/worktree/own", "refs/tags/lent"]).await;
                git(&wt, &["tag", "-d", "lent"]).await;
            }
            if case == "a commit that git no longer has" {
                let gone = "1".repeat(40);
                std::fs::write(f.own_data(&wt).join("MERGE_HEAD"), gone).unwrap();
            }
            let before = f.kept(&wt).await.unwrap();
            assert_eq!((before.commit_count, &before.unread), (0, &None), "{case}");

            // A branch with the name of what the list of picks abbreviates.
            let short = rev(&f.repo, "feature").await;
            git(&f.repo, &["switch", "--detach", "other"]).await;
            if case == "an update" {
                git(&f.repo, &["branch", "-D", "main", "work"]).await;
            } else {
                git(&f.repo, &["branch", "-D", "feature", "twin"]).await;
                git(&f.repo, &["branch", &short[..7], "main"]).await;
            }
            for is_folder_gone in [false, true] {
                if is_folder_gone {
                    std::fs::remove_dir_all(&wt).unwrap();
                }
                let kept = f.kept(&wt).await.unwrap();
                let subjects = kept.commits.iter().map(|commit| commit.subject.as_str());
                let subjects: Vec<&str> = subjects.collect();
                assert_eq!(subjects, told, "{case}, {is_folder_gone}");
                assert_eq!(kept.unread, None, "{case}, {is_folder_gone}");
                if !is_folder_gone {
                    let is_same = kept.token == before.token;
                    assert_eq!(is_same, told.is_empty(), "{case}: the token");
                }
            }
        }
    }

    /// The user sees such an edit, or the removal refuses over it, or both.
    #[tokio::test]
    async fn an_edit_between_two_reads_of_a_look_is_never_lost() {
        // One that git's merge changed, and one that it left alone.
        for name in ["c.txt", "e.txt"] {
            let f = Fixture::new().await;
            let wt = f.start(Merge).await.wt;
            let file = Path::new(&wt).join(name);
            let save = move || std::fs::write(file, "mine\n").unwrap();
            BETWEEN_READS.set(Some(Box::new(save)));
            let kept = f.kept(&wt).await.unwrap();
            let edited = f.kept(&wt).await.unwrap().edited;
            assert_eq!(edited, [name], "the premise");
            let is_told = kept.edited.contains(&edited[0]);
            let answer = f.remove(&wt, &kept.token).await.unwrap();
            let is_kept = answer == RemovalStatus::Changed;
            assert!(is_told || is_kept, "{name} was lost unseen");
        }
    }

    /// Git still has the index, and with it every resolution that was staged.
    #[tokio::test]
    async fn what_was_staged_in_a_folder_that_is_gone_is_told() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        settle(&wt, "a.txt").await;
        std::fs::remove_dir_all(&wt).unwrap();
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!((kept.is_folder_gone, &kept.unread), (true, &None));
        assert_eq!(kept.conflicts, ["b.txt"]);
        assert_eq!(kept.edited, ["a.txt", "c.txt", "d.txt"]);
        assert_eq!((kept.merged.len(), kept.ignored.len()), (0, 0));

        let data = f.own_data(&wt);
        let own = format!("--git-dir={}", data.to_string_lossy());
        git(&f.repo, &[&own, "update-index", "--force-remove", "a.txt"]).await;
        let answer = f.remove(&wt, &kept.token).await.unwrap();
        assert_eq!(answer, RemovalStatus::Changed, "another index");
        let token = f.token(&wt).await;
        let index = std::fs::read(data.join("index")).unwrap();
        std::fs::write(data.join("index"), "no index\n").unwrap();
        let damaged = f.kept(&wt).await.unwrap();
        assert!(
            damaged.unread.unwrap().contains("index file"),
            "git's reason"
        );
        assert!(f.remove(&wt, &token).await.is_err(), "a damaged index");
        std::fs::write(data.join("index"), index).unwrap();
        let answer = f.remove(&wt, &token).await.unwrap();
        assert_eq!(answer, RemovalStatus::Removed);
    }

    #[tokio::test]
    async fn each_start_marks_its_checkout_with_its_entry() {
        for verb in [Update, Merge, Squash, Rebase] {
            let f = Fixture::new().await;
            let stopped = f.start(verb).await;
            let mark = std::fs::read_to_string(f.mark(&stopped.wt)).unwrap();
            assert_eq!(mark, stopped.op, "{verb:?}");

            // One that can't be written stops nothing, and nothing is written over.
            let hooks = Path::new(&f.repo).join(".git/hooks");
            std::fs::create_dir_all(&hooks).unwrap();
            let body =
                format!("#!/bin/sh\necho theirs > \"$(git rev-parse --git-dir)/{START_MARK}\"\n");
            crate::test_exec::write_executable(&hooks.join("post-checkout"), &body);
            let wt = f.start(verb).await.wt;
            let mark = std::fs::read_to_string(f.mark(&wt)).unwrap();
            assert_eq!(mark, "theirs\n", "{verb:?}");
            assert_eq!(f.hold(&wt).await, (Some(HoldWhy::NoRecord), None));
        }
    }

    /// The edits that git puts away at a merge's or rebase's start are named by nothing else.
    #[tokio::test]
    async fn edits_that_git_put_away_are_told() {
        for (case, run) in [
            ("a merge", &["merge", "--autostash", "feature"][..]),
            ("a squash", &["merge", "--squash", "--autostash", "feature"]),
            ("a rebase", &["rebase", "--autostash", "main"]),
            (
                "an applied rebase",
                &["rebase", "--apply", "--autostash", "main"],
            ),
            ("alone", &[]),
        ] {
            for is_in_tables in [false, true] {
                let case = format!("{case}, {is_in_tables}");
                let f = Fixture::new().await;
                if is_in_tables && !f.keep_refs_in_tables().await {
                    continue;
                }
                let from = if run.contains(&"main") {
                    "feature"
                } else {
                    "main"
                };
                let wt = f.leftover(from).await;
                write(&wt, "e.txt", "mine\n");
                git(&wt, &["add", "e.txt"]).await;
                if run.is_empty() {
                    let id = git(&wt, &["stash", "create"]).await;
                    git(&wt, &["reset", "-q", "--hard"]).await;
                    git(&wt, &["update-ref", "MERGE_AUTOSTASH", id.trim()]).await;
                } else {
                    let out = run_git_raw(Some(&wt), run, TEST_GIT_HANG_GUARD).await;
                    assert_eq!(out.unwrap().code, 1, "{case}: it stops");
                }
                for is_folder_gone in [false, true] {
                    if is_folder_gone {
                        std::fs::remove_dir_all(&wt).unwrap();
                    }
                    let kept = f.kept(&wt).await.expect(&case);
                    assert_eq!(kept.unread, None, "{case}");
                    assert!(kept.in_progress, "{case}");
                    let put_away = async |commit: &KeptCommit| {
                        let file = format!("{}:e.txt", commit.id);
                        let args = ["show", file.as_str()];
                        let text = run_git_raw(Some(&f.repo), &args, TEST_GIT_HANG_GUARD).await;
                        text.unwrap().stdout == b"mine\n"
                    };
                    let mut is_told = false;
                    for commit in &kept.commits {
                        is_told |= put_away(commit).await;
                    }
                    assert!(is_told, "{case}, {is_folder_gone}: {:?}", kept.commits);
                }
            }
        }
    }

    /// What is offered is what the finish takes: each answer is held against the finish itself.
    #[tokio::test]
    async fn work_that_ended_is_held_and_work_done_by_hand_is_not() {
        for (verb, way, is_taken) in [
            (Merge, "aborted", false),
            (Merge, "committed", true),
            (Update, "aborted", false),
            (Update, "committed", true),
            (Squash, "aborted", false),
            (Squash, "committed", false),
            (Squash, "aborted, and a file staged", false),
            (Squash, "elsewhere", false),
            (Rebase, "aborted", false),
            (Rebase, "quit", false),
            (Rebase, "skipped to its end", false),
            (Rebase, "committed", true),
            (Rebase, "committed to its end", false),
        ] {
            let case = format!("{verb:?} {way}");
            let f = Fixture::new().await;
            let wt = f.start(verb).await.wt;
            let offer = f.kept(&wt).await.unwrap();
            assert!(offer.resume.is_some(), "{case}: control");
            let pick = async |what: &str| {
                let args = ["-c", "core.editor=true", "cherry-pick", what];
                let out = run_git_raw(Some(&wt), &args, TEST_GIT_HANG_GUARD).await;
                out.unwrap().code
            };
            match (verb, way) {
                (Rebase, "aborted") => assert_eq!(pick("--abort").await, 0),
                (Rebase, "quit") => {
                    assert_eq!(pick("--quit").await, 0);
                    git(&wt, &["reset", "-q", "--hard"]).await;
                }
                (Rebase, "skipped to its end") => {
                    assert_eq!(pick("--skip").await, 1);
                    assert_eq!(pick("--skip").await, 0);
                }
                (Rebase, "committed to its end") => {
                    settle(&wt, "a.txt").await;
                    assert_eq!(pick("--continue").await, 1);
                    settle(&wt, "b.txt").await;
                    git(&wt, &["commit", "-m", "by hand"]).await;
                }
                (Rebase, _) => {
                    settle(&wt, "a.txt").await;
                    git(&wt, &["commit", "--no-edit"]).await;
                }
                (Merge | Update, "aborted") => drop(git(&wt, &["merge", "--abort"]).await),
                (_, "committed") => {
                    settle(&wt, "a.txt").await;
                    settle(&wt, "b.txt").await;
                    git(&wt, &["commit", "-m", "by hand"]).await;
                }
                (_, "elsewhere") => {
                    git(&wt, &["reset", "-q", "--hard", "other"]).await;
                }
                _ => drop(git(&wt, &["reset", "-q", "--hard"]).await),
            }
            // What keeps the checkout when nothing else does.
            let is_staged = way.contains("staged");
            if is_staged {
                settle(&wt, "mine.txt").await;
            } else if !is_taken {
                write(&wt, "mine.txt", "mine\n");
            }
            let expected = match is_taken {
                true => (None, None),
                false => (Some(HoldWhy::Ended), None),
            };
            assert_eq!(f.hold(&wt).await, expected, "{case}");

            // The two that the finish would take: it lands that file as the pull request's squash,
            // and whatever the user committed by hand.
            let is_taken = is_taken || is_staged || (verb, way) == (Squash, "committed");
            let _ = is_staged || std::fs::remove_file(Path::new(&wt).join("mine.txt")).is_ok();
            let finished = f.press_finish(&offer).await;
            assert_eq!(finished.is_ok(), is_taken, "{case}: {finished:?}");
            if let Err(e) = finished {
                let e = e.to_string();
                assert!(!e.contains("aren't staged"), "{case}: {e}");
            }
        }
    }

    /// Everything in `from`, as `cp -r` does.
    fn copy_all(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let to = to.join(entry.file_name());
            match entry.file_type().unwrap().is_dir() {
                true => copy_all(&entry.path(), &to),
                false => drop(std::fs::copy(entry.path(), to).unwrap()),
            }
        }
    }

    /// Git's data in a copied repository names the checkouts of the one it was copied from.
    #[tokio::test]
    async fn a_checkout_of_the_repository_that_this_is_a_copy_of_is_told_as_unread() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let copy = f.places.base.parent().unwrap().join("copy");
        copy_all(Path::new(&f.repo), &copy);
        let copy = copy.to_string_lossy().into_owned();
        let listed = kept_resolves(&copy, &[], &[], &f.places).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].unread.as_deref(), Some(NOT_ITS_RECORD));
        assert_eq!(listed[0].resume_hold, Some(HoldWhy::Unread.into()));
        let (path, token) = (&listed[0].worktree_path, &listed[0].token);
        let (state, base) = (AppState::default(), &f.places.base);
        let removal = remove_kept_resolve(&state, &copy, &[], path, token, base, &f.store()).await;
        let refused = removal.unwrap_err().to_string();
        assert!(refused.contains(NOT_ITS_RECORD), "{refused}");
        assert!(Path::new(&wt).join("a.txt").exists() && f.lists(&wt).await);
        assert_eq!(f.hold(&wt).await, (None, None), "its own repository");
    }

    /// Git spells its folder for a checkout in more than one way.
    #[tokio::test]
    async fn a_checkout_is_known_as_its_own_by_every_way_to_it() {
        for way in ["relative", "a link", "a linked checkout"] {
            let f = Fixture::new().await;
            let beside = f.places.base.parent().unwrap().join("beside");
            let beside = beside.to_string_lossy().into_owned();
            if way == "relative" {
                git(&f.repo, &["config", "worktree.useRelativePaths", "true"]).await;
            }
            let wt = f.start(Merge).await.wt;
            let from = match way {
                "a link" => {
                    #[cfg(windows)]
                    crate::test_junction::make_junction(Path::new(&beside), Path::new(&f.repo));
                    #[cfg(unix)]
                    std::os::unix::fs::symlink(&f.repo, &beside).unwrap();
                    &beside
                }
                "a linked checkout" => {
                    git(&f.repo, &["worktree", "add", "--detach", &beside, "other"]).await;
                    &beside
                }
                _ => &f.repo,
            };
            let listed = kept_resolves(from, &[], &[], &f.places).await.unwrap();
            assert_eq!(listed.len(), 1, "{way}");
            assert!(is_at(&listed[0], &wt), "{way}");
            assert_eq!(listed[0].unread, None, "{way}");
            assert!(listed[0].resume.is_some(), "{way}");
        }
    }

    /// The journal keeps what a checkout filed after that is removed, and the finish takes it.
    #[tokio::test]
    async fn an_entry_that_a_removed_checkout_filed_still_counts() {
        for case in [
            "ours",
            "no commit of ours",
            "another repository's",
            "claimed",
        ] {
            let f = Fixture::new().await;
            let linked = f.places.base.parent().unwrap().join("linked");
            let linked = linked.to_string_lossy().into_owned();
            git(&f.repo, &["worktree", "add", "--detach", &linked, "other"]).await;
            let stopped = f.start_from(&linked, Merge).await;
            let offer = f.kept(&stopped.wt).await.unwrap();
            assert!(offer.resume.is_some(), "{case}: control");

            let filed = std::fs::read(crate::oplog::store_path(&linked).unwrap()).unwrap();
            let mut store: serde_json::Value = serde_json::from_slice(&filed).unwrap();
            git(&f.repo, &["worktree", "remove", "--force", &linked]).await;
            let entry = &mut store.as_object_mut().unwrap().values_mut().next().unwrap()[0];
            let now = Utc::now().to_rfc3339();
            match case {
                "no commit of ours" => entry["preOpTip"] = json!("1".repeat(40)),
                "claimed" => entry["finishClaim"] = json!({"token": "them", "at": now}),
                "another repository's" => {
                    std::fs::create_dir(&linked).unwrap();
                    git(&linked, &["init"]).await;
                }
                _ => {}
            }
            // One file for every key, as outside the tests; the finish looks in the key's own here.
            std::fs::create_dir_all(crate::oplog::store_path(&linked).unwrap().parent().unwrap())
                .unwrap();
            let text = store.to_string();
            std::fs::write(crate::oplog::store_path(&linked).unwrap(), &text).unwrap();
            store["C:/somebody/else"] = json!(["odd", {"id": "odd"}]);
            store["C:/somebody/odd"] = json!("odd");
            std::fs::write(
                crate::oplog::store_path(&f.repo).unwrap(),
                store.to_string(),
            )
            .unwrap();

            let kept = f.kept(&stopped.wt).await;
            match case {
                "ours" => {
                    let kept = kept.unwrap();
                    assert_eq!(kept.label, offer.label);
                    assert_eq!(kept.resume, offer.resume);
                    assert_eq!(f.finish_whole(&stopped.wt).await, "merged");
                }
                "claimed" => assert!(kept.is_none(), "in use"),
                _ => {
                    let kept = kept.unwrap();
                    assert_eq!(kept.resume_hold, Some(HoldWhy::NoRecord.into()), "{case}");
                    assert_eq!((kept.label, kept.started_at), (None, None), "{case}");
                    assert!(f.press_finish(&offer).await.is_err(), "{case}: the finish");
                }
            }
        }
    }

    /// No finish can start on the checkout's own entry while that is removed, and afterwards the
    /// entry reads as before.
    #[tokio::test]
    async fn a_removal_holds_the_entry_and_gives_it_back() {
        use crate::oplog::{claim_finish_at, FinishClaim};
        for case in ["removed", "changed", "unread", "locked", "taken over"] {
            let f = Fixture::new().await;
            let stopped = f.start(Merge).await;
            let (wt, op) = (&stopped.wt, &stopped.op);
            let token = f.token(wt).await;
            match case {
                "changed" => write(wt, "mine.txt", "mine\n"),
                "unread" => std::fs::create_dir(f.own_data(wt).join("modules")).unwrap(),
                "locked" => drop(git(&f.repo, &["worktree", "lock", wt]).await),
                _ => {}
            }
            let at = crate::oplog::store_path(&f.repo).unwrap();
            let stored = || -> serde_json::Value {
                serde_json::from_slice(&std::fs::read(&at).unwrap()).unwrap()
            };
            let before = stored();
            let (repo, id) = (f.repo.clone(), op.clone());
            let is_taken_over = case == "taken over";
            let answers = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
            let heard = answers.clone();
            BETWEEN_READS.set(Some(Box::new(move || {
                let answer = claim_finish_at(&repo, &id, "them", Utc::now()).unwrap();
                heard.borrow_mut().push(answer);
                if is_taken_over {
                    // As after a pause longer than a claim lasts.
                    let claim = json!({"token": "them", "at": Utc::now().to_rfc3339()});
                    Fixture::rewrite(&repo, &id, Some(json!({"finishClaim": claim})));
                }
            })));
            let answer = f.remove(wt, &token).await;
            assert_eq!(*answers.borrow(), [FinishClaim::Busy], "{case}");
            match case {
                "removed" => assert_eq!(answer.unwrap(), RemovalStatus::Removed),
                "changed" => assert_eq!(answer.unwrap(), RemovalStatus::Changed),
                "taken over" => assert_eq!(answer.unwrap(), RemovalStatus::InUse),
                _ => assert!(answer.is_err(), "{case}"),
            }
            assert_eq!(
                Path::new(wt).join("a.txt").exists(),
                case != "removed",
                "{case}"
            );
            if !is_taken_over {
                assert_eq!(stored(), before, "{case}: the entry");
            }
        }
    }

    /// Without a mark nothing says which entry to hold, so they are asked again after the look.
    #[tokio::test]
    async fn an_entry_taken_during_the_removals_look_stops_it() {
        let f = Fixture::new().await;
        let stopped = f.start(Merge).await;
        let token = f.token(&stopped.wt).await;
        f.unmark(&stopped.wt);
        let (repo, id) = (f.repo.clone(), stopped.op.clone());
        BETWEEN_READS.set(Some(Box::new(move || {
            crate::oplog::claim_finish_at(&repo, &id, "them", Utc::now()).unwrap();
        })));
        let answer = f.remove(&stopped.wt, &token).await.unwrap();
        assert_eq!(answer, RemovalStatus::InUse);
        assert!(Path::new(&stopped.wt).join("a.txt").exists());
    }

    /// The same of a folder that is gone, where only the index can change.
    #[tokio::test]
    async fn a_staging_between_two_reads_of_a_look_is_never_lost() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        std::fs::remove_dir_all(&wt).unwrap();
        let blob = rev(&f.repo, "main:a.txt").await;
        let own = format!("--git-dir={}", f.own_data(&wt).to_string_lossy());
        let entry = format!("100644,{blob},mine.txt");
        let repo = f.repo.clone();
        BETWEEN_READS.set(Some(Box::new(move || {
            let mut stage = std::process::Command::new("git");
            stage.args([
                &own,
                "-C",
                &repo,
                "update-index",
                "--add",
                "--cacheinfo",
                &entry,
            ]);
            assert!(stage.test_git_env().status().unwrap().success());
        })));
        let kept = f.kept(&wt).await.unwrap();
        let is_there = f.kept(&wt).await.unwrap().edited;
        assert!(is_there.contains(&"mine.txt".to_string()), "the premise");
        let is_told = kept.edited.contains(&"mine.txt".to_string());
        let answer = f.remove(&wt, &kept.token).await.unwrap();
        assert!(is_told || answer == RemovalStatus::Changed, "lost unseen");
    }

    #[tokio::test]
    async fn a_few_run_at_once_and_answer_in_their_order() {
        let under_way = &std::cell::Cell::new((0, 0));
        let mut all = Vec::new();
        for at in 0..10u64 {
            all.push(async move {
                let (now, most) = under_way.get();
                under_way.set((now + 1, most.max(now + 1)));
                // The first take longest.
                tokio::time::sleep(Duration::from_millis(40 - 4 * at)).await;
                let (now, most) = under_way.get();
                under_way.set((now - 1, most));
                at
            });
        }
        let answers = a_few_at_once(4, all).await;
        assert_eq!(answers, (0..10).collect::<Vec<_>>());
        assert_eq!(under_way.get(), (0, 4));
    }

    /// Several looks side by side tell each checkout's own, in the order of git's list.
    #[tokio::test]
    async fn the_list_keeps_gits_order() {
        let f = Fixture::new().await;
        for at in 0..6 {
            let wt = f.leftover("main").await;
            write(&wt, &format!("mine{at}.txt"), "mine\n");
        }
        let listed = list_worktree_records(&f.repo).await.unwrap();
        let listed = listed.iter().filter(|r| r.path.contains("gd-resolve-"));
        let listed: Vec<_> = listed.map(|r| r.path.clone()).collect();
        let kept = f.list().await;
        let told: Vec<_> = kept.iter().map(|kept| kept.worktree_path.clone()).collect();
        assert_eq!(told, listed);
        for kept in &kept {
            assert!(Path::new(&kept.worktree_path)
                .join(&kept.edited[0])
                .exists());
            assert_eq!(kept.edited.len(), 1);
        }
    }

    /// What the offer says is all that the finish needs.
    #[tokio::test]
    async fn carrying_on_is_offered_and_really_finishes() {
        for verb in [Update, Merge, Squash, Rebase] {
            let f = Fixture::new().await;
            let stopped = f.start(verb).await;
            let wt = &stopped.wt;
            let kept = f.kept(wt).await.unwrap();
            let offer = kept.resume.as_ref().expect("offered");
            assert_eq!(kept.resume_hold, None, "{verb:?}");
            assert_eq!(kept.label, Some(verb.label("feature", "main")));
            assert_eq!(kept.started_at.as_ref(), Some(&offer.started_at));
            let expected = KeptResume {
                kind: match verb {
                    Update => ResumeKind::Update,
                    _ => ResumeKind::Merge,
                },
                strategy: verb.strategy().map(str::to_string),
                base: "main".into(),
                head: "feature".into(),
                op_id: stopped.op.clone(),
                journal_repo: f.repo.clone(),
                started_at: offer.started_at.clone(),
                message: (verb == Merge).then(|| TEXT.to_string()),
                suggested_title: Some("feat b".into()),
            };
            assert_eq!(*offer, expected, "{verb:?}");
            let line = match verb {
                Update => Some("Merge branch 'main' into feature"),
                Merge => Some("Title of it"),
                Squash => None,
                Rebase => Some("feat a"),
            };
            assert_eq!(kept.message_line.as_deref(), line, "{verb:?}");

            let status = f.finish_whole(wt).await;
            let (branch, expected) = match verb {
                Update => ("feature", "updated"),
                _ => ("main", "merged"),
            };
            assert_eq!(status, expected, "{verb:?}");
            let landed = git(&f.repo, &["show", &format!("{branch}:b.txt")]).await;
            assert_eq!(landed, "resolved\n", "{verb:?}");
            let text = git(&f.repo, &["log", "-1", "--format=%B", branch]).await;
            if verb == Merge {
                assert_eq!(text.trim_end(), TEXT);
            }
            assert!(!Path::new(wt).exists(), "{verb:?}");
        }
    }

    /// Nothing in a checkout says which branch its finish moves, and the wrong one would take it.
    #[tokio::test]
    async fn two_checkouts_from_one_commit_each_finish_onto_their_own_branch() {
        for verb in [Update, Merge, Squash, Rebase] {
            let f = Fixture::new().await;
            git(&f.repo, &["branch", "release", "main"]).await;
            let pairs = match verb {
                Update => [("feature", "main"), ("twin", "main")],
                _ => [("feature", "main"), ("feature", "release")],
            };
            let mut started = Vec::new();
            for (head, base) in pairs {
                started.push(f.start_on(&f.repo, verb, head, base).await);
            }
            for ((head, base), stopped) in pairs.iter().zip(&started) {
                let kept = f.kept(&stopped.wt).await.unwrap();
                let offer = kept.resume.expect("offered");
                let names = (offer.head.as_str(), offer.base.as_str(), &offer.op_id);
                assert_eq!(names, (*head, *base, &stopped.op), "{verb:?}");
            }
            // The later one first, so that neither goes by order.
            for at in [1, 0] {
                let of = |(head, base)| if verb == Update { head } else { base };
                let (own, other) = (of(pairs[at]), of(pairs[1 - at]));
                let before = (rev(&f.repo, own).await, rev(&f.repo, other).await);
                f.finish_whole(&started[at].wt).await;
                assert_ne!(rev(&f.repo, own).await, before.0, "{verb:?} {own}");
                assert_eq!(rev(&f.repo, other).await, before.1, "{verb:?} {other}");
                let landed = git(&f.repo, &["show", &format!("{own}:b.txt")]).await;
                assert_eq!(landed, "resolved\n", "{verb:?} {own}");
            }
        }
    }

    /// Without its mark nothing tells whose a checkout is, as with one of a released version.
    #[tokio::test]
    async fn a_checkout_without_a_sound_mark_is_never_carried_on() {
        let f = Fixture::new().await;
        let stopped = f.start(Merge).await;
        let (wt, op) = (&stopped.wt, &stopped.op);
        let another = uuid::Uuid::new_v4().to_string();
        let twice = format!("{op}\n{another}");
        for text in [
            None,
            Some(""),
            Some("theirs\n"),
            Some(&op[..20]),
            Some(&op.replace('-', "")),
            Some(&op.to_uppercase()),
            Some(&twice),
            Some(&another),
        ] {
            f.unmark(wt);
            if let Some(text) = text {
                std::fs::write(f.mark(wt), text).unwrap();
            }
            let kept = f.kept(wt).await.expect("still listed");
            assert_eq!(kept.resume_hold, Some(HoldWhy::NoRecord.into()), "{text:?}");
            assert_eq!((kept.label, kept.started_at), (None, None), "{text:?}");
            assert_eq!((kept.unread, kept.conflicts.len()), (None, 2), "{text:?}");
            std::fs::write(f.mark(wt), format!("{op}\n")).unwrap();
            assert_eq!(f.hold(wt).await, (None, None), "{text:?}: control");
        }
        f.unmark(wt);
        let answer = f.remove(wt, &f.token(wt).await).await.unwrap();
        assert_eq!(answer, RemovalStatus::Removed);
    }

    #[tokio::test]
    async fn a_mark_that_cant_be_read_is_told_as_unread() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let token = f.token(&wt).await;
        let Some(closed) = Closed::new(f.mark(&wt)) else {
            return;
        };
        let kept = f.kept(&wt).await.unwrap();
        let refused = f.remove(&wt, &token).await;
        let saved = format!("{wt}-saved");
        std::fs::rename(&wt, &saved).unwrap();
        let gone = f.kept(&wt).await.unwrap();
        std::fs::rename(&saved, &wt).unwrap();
        drop(closed);
        assert!(gone.is_folder_gone, "the premise");
        // Nor to clear what git keeps of it, while it may be in use.
        let why = gone.unread.unwrap();
        assert_eq!(why.lines().next(), Some(NOT_ALL_READ), "{why}");
        assert_eq!(why.lines().count(), 2, "{why}");
        assert!(kept.unread.unwrap().starts_with(NOT_ALL_READ));
        assert_eq!(kept.resume_hold, Some(HoldWhy::Unread.into()));
        let refused = refused.unwrap_err().to_string();
        // Whether it is in use can't be told, so nobody is sent to delete it.
        let first = format!("{NOTHING_REMOVED} {NOT_ALL_READ} {LOOK_AGAIN}");
        assert_eq!(refused.lines().next(), Some(&*first));
        assert!(Path::new(&wt).join("a.txt").exists());
    }

    /// Each checkout of the repository keeps its own journal, and all share these checkouts.
    #[tokio::test]
    async fn an_entry_that_a_sibling_checkout_filed_counts() {
        let f = Fixture::new().await;
        let linked = f.places.base.parent().unwrap().join("linked");
        let linked = linked.to_string_lossy().into_owned();
        git(&f.repo, &["worktree", "add", "--detach", &linked, "other"]).await;
        let stopped = f.start_from(&linked, Update).await;
        let kept = f.kept(&stopped.wt).await.unwrap();
        let offer = kept.resume.as_ref().expect("offered from its sibling");
        assert!(is_same(&offer.journal_repo, &linked), "{offer:?}");
        for file in &kept.conflicts {
            settle(&stopped.wt, file).await;
        }
        // One of the same start beside it changes nothing.
        let tip = rev(&f.repo, "feature").await;
        f.entry(&f.repo, "Update feature from main", "feature", &tip)
            .await;
        assert_eq!(f.kept(&stopped.wt).await.unwrap().resume, kept.resume);
        assert_eq!(f.press_finish(&kept).await.unwrap(), "updated");
    }

    /// The true entry can be lost while a stranger's that reads the same is there.
    #[tokio::test]
    async fn a_strangers_entry_is_never_taken_for_ones_own() {
        for verb in [Update, Merge, Squash, Rebase] {
            let f = Fixture::new().await;
            let stopped = f.start(verb).await;
            Fixture::rewrite(&f.repo, &stopped.op, None);
            let moved = if verb == Update { "feature" } else { "main" };
            let tip = rev(&f.repo, moved).await;
            let label = verb.label("feature", "main");
            let op = f.entry(&f.repo, &label, moved, &tip).await;
            let none = (Some(HoldWhy::NoRecord), None);
            assert_eq!(f.hold(&stopped.wt).await, none, "{verb:?}");
            let kept = f.kept(&stopped.wt).await.unwrap();
            assert_eq!((kept.label, kept.started_at), (None, None), "{verb:?}");
            // Nor does a start of somebody else's hide it.
            Fixture::rewrite(&f.repo, &op, Some(json!({"status": "pending"})));
            assert_eq!(f.hold(&stopped.wt).await, none, "{verb:?}: starting");

            // Control: under that entry's mark it is offered.
            Fixture::rewrite(&f.repo, &op, Some(json!({"status": "paused"})));
            std::fs::write(f.mark(&stopped.wt), op).unwrap();
            assert_eq!(f.hold(&stopped.wt).await, (None, None), "{verb:?}");
        }
    }

    /// Every reason, the first that holds, and what its own entry tells beside it.
    #[tokio::test]
    async fn each_hold_has_its_reason_and_its_own_entrys_label() {
        let old = Utc::now() - chrono::Duration::seconds(LONGEST_START.as_secs() as i64 + 60);
        let old = old.to_rfc3339();
        let ended = |status: &str| Some(json!({"status": status, "startedAt": old}));
        let changed = |key: &str, value: serde_json::Value| Some(json!({ key: value }));
        for (case, change, why) in [
            ("its entry is gone", None, HoldWhy::NoRecord),
            ("dismissed", ended("dismissed"), HoldWhy::Ended),
            ("failed", ended("failed"), HoldWhy::Ended),
            ("done", ended("done"), HoldWhy::Ended),
            ("cut off", ended("pending"), HoldWhy::Ended),
            (
                "no label",
                changed("label", json!("Merge it")),
                HoldWhy::Unproven,
            ),
            (
                "another base",
                changed("label", json!("Merge feature → other")),
                HoldWhy::Unproven,
            ),
            (
                "another operation",
                changed("op", json!(UPDATE_LOCAL_PR_HEAD_OP)),
                HoldWhy::Unproven,
            ),
            (
                "no tip",
                changed("preOpTip", json!(null)),
                HoldWhy::Unproven,
            ),
            ("gone", Some(json!({})), HoldWhy::FolderGone),
            ("gone and ended", ended("failed"), HoldWhy::FolderGone),
            ("gone and unread", Some(json!({})), HoldWhy::FolderGone),
            ("unread", Some(json!({})), HoldWhy::Unread),
            ("unread and ended", ended("failed"), HoldWhy::Unread),
        ] {
            let f = Fixture::new().await;
            let stopped = f.start(Merge).await;
            let is_there = change.is_some();
            Fixture::rewrite(&f.repo, &stopped.op, change);
            if case.contains("unread") {
                std::fs::create_dir(f.own_data(&stopped.wt).join("modules")).unwrap();
            }
            if case.starts_with("gone") {
                std::fs::remove_dir_all(&stopped.wt).unwrap();
            }
            assert_eq!(f.hold(&stopped.wt).await, (Some(why), None), "{case}");
            let kept = f.kept(&stopped.wt).await.unwrap();
            assert_eq!(kept.label.is_some(), is_there, "{case}");
            assert_eq!(kept.started_at.is_some(), is_there, "{case}");
        }
    }

    /// The finish takes only a checkout in the places it knows.
    #[tokio::test]
    async fn a_checkout_where_no_finish_looks_is_held() {
        for verb in [Update, Merge] {
            let f = Fixture::new().await;
            f.start(verb).await;
            let places = Places {
                base: f.places.base.clone(),
                roots: vec![f.places.base.join("fedcba9876543210")],
            };
            let listed = kept_resolves(&f.repo, &[], &[], &places).await.unwrap();
            let hold = listed[0].resume_hold.as_ref();
            assert_eq!(hold, Some(&HoldWhy::Unproven.into()), "{verb:?}");
            assert!(listed[0].label.is_some(), "{verb:?}");
        }
    }

    /// A record can spell a branch in another letter case than git stores it.
    #[tokio::test]
    async fn branches_are_looked_up_in_the_spelling_that_the_finish_uses() {
        for (verb, head, base) in [(Update, "FEATURE", "main"), (Merge, "feature", "MAIN")] {
            let f = Fixture::new().await;
            if !crate::git::branches::refs_can_alias(&f.repo).await {
                return;
            }
            let stopped = f.start_on(&f.repo, verb, head, base).await;
            assert_eq!(f.hold(&stopped.wt).await, (None, None), "{verb:?}");
            let done = json!({"status": "done"});
            Fixture::rewrite(&f.repo, &stopped.op, Some(done));
            assert!(f.kept(&stopped.wt).await.is_none(), "{verb:?}: in use");
            let paused = json!({"status": "paused"});
            Fixture::rewrite(&f.repo, &stopped.op, Some(paused));
            f.finish_whole(&stopped.wt).await;
            assert!(!Path::new(&stopped.wt).exists(), "{verb:?}");
        }
    }

    /// The finish refuses then, so the user would resolve for nothing.
    #[tokio::test]
    async fn carrying_on_is_held_once_the_branches_are_not_as_they_were() {
        for (verb, moved) in [
            (Update, "feature"),
            (Merge, "main"),
            (Squash, "main"),
            (Rebase, "main"),
        ] {
            let f = Fixture::new().await;
            let wt = f.start(verb).await.wt;
            let tip = rev(&f.repo, moved).await;
            git(&f.repo, &["branch", "-f", moved, "other"]).await;
            let held = f.hold(&wt).await;
            assert_eq!(
                held,
                (Some(HoldWhy::BranchMoved), Some(moved.to_string())),
                "{verb:?}"
            );
            assert!(f.kept(&wt).await.unwrap().label.is_some(), "{verb:?}");
            git(&f.repo, &["branch", "-f", moved, &tip]).await;
            assert_eq!(f.hold(&wt).await, (None, None), "{verb:?}: control");

            git(&f.repo, &["branch", "-D", "feature"]).await;
            let expected = (Some(HoldWhy::BranchGone), Some("feature".to_string()));
            assert_eq!(f.hold(&wt).await, expected, "{verb:?}: deleted");
            // A tag of that name is no branch.
            git(&f.repo, &["tag", "feature", "twin"]).await;
            assert_eq!(f.hold(&wt).await, expected, "{verb:?}: a tag");
        }
    }

    /// The branch that a start of `verb` brings in, and the one that it is made on.
    fn sides(verb: StartVerb) -> (&'static str, &'static str) {
        match verb {
            Update => ("main", "feature"),
            _ => ("feature", "main"),
        }
    }

    /// One thing that a user does to the checkout at `wt`, or to the branches, by the commands of git
    /// alone. What leaves something in progress is checked to have done so.
    async fn act(f: &Fixture, wt: &str, verb: StartVerb, step: &str) {
        let (source, kept) = sides(verb);
        let of = |what: &str| match verb {
            Update | Merge => format!("merge {what}"),
            Squash => format!("squash {what}"),
            Rebase => format!("pick KEPT..{what}"),
        };
        let step = match (step, verb) {
            ("beside", Rebase) => "pick ^KEPT SOURCE late".to_string(),
            ("beside", _) => of("both-SOURCE"),
            _ => step.strip_prefix("bring ").map_or(step.to_string(), of),
        };
        let step = step.replace("SOURCE", source).replace("KEPT", kept);
        let (name, rest) = step.split_once(' ').unwrap_or((&step, ""));
        let note = f.own_data(wt).join("SQUASH_MSG");
        let (args, mark): (&[&str], _) = match name {
            "resolve" => {
                let unmerged = ["diff", "--name-only", "--diff-filter=U"];
                let unmerged = git(wt, &unmerged).await;
                assert_ne!(unmerged, "", "{verb:?}: nothing to resolve");
                for file in unmerged.lines() {
                    write(wt, file, &format!("{file} by hand\n"));
                    git(wt, &["add", file]).await;
                }
                return;
            }
            "own" => {
                write(wt, "own.txt", "mine\n");
                return commit(wt, "my own").await;
            }
            "newer" | "again" => {
                let newer = format!("newer-{source}");
                let to = if name == "newer" { &newer } else { "extra" };
                return drop(git(&f.repo, &["branch", "-f", source, to]).await);
            }
            "note" => return std::fs::write(note, rest).unwrap(),
            // As a squash of two branches names the older one's commits (measured, git 2.51.1). Git
            // runs a shell script for that, which can fail to start on a busy Windows.
            "also" => {
                let id = rev(&f.repo, rest).await;
                let text = std::fs::read_to_string(&note).unwrap();
                return std::fs::write(note, format!("{text}\ncommit {id}\n")).unwrap();
            }
            "unreadable" => {
                std::fs::remove_file(&note).unwrap();
                return std::fs::create_dir(&note).unwrap();
            }
            // As a finish leaves it that was refused after its last pick.
            "completed" => {
                let at = f.own_data(wt).join("gd-replay-complete");
                return std::fs::write(at, rev(wt, "HEAD").await).unwrap();
            }
            "add" => {
                write(wt, rest, "mine\n");
                return drop(git(wt, &["add", rest]).await);
            }
            "commit" => (&["commit", "--no-edit"], ""),
            "restore" => (&["restore", "-SW", "--source=HEAD", "."], ""),
            "undo" => match verb {
                Update | Merge => (&["merge", "--abort"], ""),
                Squash => (&["reset", "--hard"], ""),
                Rebase => (&["cherry-pick", "--abort"], ""),
            },
            "merge" => (&["merge", "--no-ff", "--no-commit"], "MERGE_HEAD"),
            "squash" => (&["merge", "--squash"], "SQUASH_MSG"),
            "pick" => (&["cherry-pick"], "CHERRY_PICK_HEAD"),
            "continue" => (
                &["-c", "core.editor=true", "cherry-pick", "--continue"],
                "CHERRY_PICK_HEAD",
            ),
            "skip" => (&["cherry-pick", "--skip"], "CHERRY_PICK_HEAD"),
            "revert" => (&["revert", "--no-commit", "-m", "1", "HEAD"], "REVERT_HEAD"),
            other => panic!("no step: {other}"),
        };
        let args: Vec<&str> = args
            .iter()
            .copied()
            .chain(rest.split_whitespace())
            .collect();
        let out = run_git_raw(Some(wt), &args, TEST_GIT_HANG_GUARD).await;
        let out = out.unwrap();
        let is_as_meant = match mark {
            "" => out.code == 0,
            mark => out.code <= 1 && f.own_data(wt).join(mark).exists(),
        };
        assert!(is_as_meant, "{verb:?} {step}: {}", out.full_failure_text());
    }

    /// What a user did in the folder of a start, as the steps of [`act`], behind the answer for Merge,
    /// Update, Squash and Rebase: `o` is offered, and `O` really finishes too (the first line's do in a
    /// test of their own); `e` is held as ended, `m` as made again, `u` as unread; `-` is another
    /// line's, says nothing of that strategy, or git refuses to get there.
    const LEFT_THERE: &str = "
        # Its own work, in every state. A squash that the user committed by hand may hold anything.
        oooo
        Oooo resolve
        oOeo resolve, commit
        OOeO resolve, commit, own
        ooOo undo, bring SOURCE
        oooO newer
        OOOo newer, undo, bring SOURCE
        Ooeo newer, undo, bring SOURCE, resolve, commit
        mmmm again
        mmem again, resolve, commit

        # Taken back with git's note of a squash left behind, which the next pick's message takes.
        ooeo resolve, restore
        --e- resolve, restore, pick SOURCE, resolve, commit

        # A part of it, or something else.
        eeee undo, bring SOURCE~1
        eeee undo, bring SOURCE~1, resolve, commit
        eeeO undo, bring SOURCE~2, resolve, commit, pick SOURCE~2..SOURCE
        eeee undo, pick SOURCE
        eeee undo, bring stranger
        eeee undo, bring stranger, resolve, commit
        eeee undo, beside
        eeee undo, beside, resolve, commit
        --e- undo, squash SOURCE, also extra

        # Another kind in the place of the right one. Only the merge committed under a squash gets to
        # `holds_its_own`: the finish has nothing to conclude in any other, whatever is in progress.
        --ee undo, merge SOURCE
        --ee undo, merge SOURCE, resolve, commit
        ee-e undo, squash SOURCE
        eee- undo, pick KEPT..SOURCE
        eeee undo, revert

        # Something on top of the right one.
        --ee resolve, commit, merge SOURCE
        --ee resolve, commit, merge SOURCE, resolve, commit
        eeee resolve, commit, merge stranger
        eeee resolve, commit, merge stranger, resolve, commit
        eeee newer, resolve, commit, squash SOURCE
        eeee resolve, commit, squash stranger
        eeeo resolve, commit, pick SOURCE
        eeee resolve, commit, pick stranger
        eee- resolve, commit, pick SOURCE~2..SOURCE
        eeee resolve, commit, revert

        # Git's note of a squash.
        --u- note
        --u- note Everything
        --u- note commit 1111111111111111111111111111111111111111
        --u- unreadable

        # A replay on its way.
        ---O resolve, commit, continue
        ---e resolve, commit, continue, skip
        ---e skip, resolve, commit, own
        ---O resolve, commit, continue, resolve, commit, continue, resolve, commit, completed
        ---e skip, resolve, commit, continue, resolve, commit, completed
        ---e undo, pick stranger, resolve, commit, completed
    ";

    /// A start that can be put back to how it stopped, which takes far fewer runs of git than another.
    struct Again {
        wt: String,
        own: PathBuf,
        saved: tempfile::TempDir,
    }

    impl Again {
        async fn new(f: &Fixture, verb: StartVerb) -> Self {
            Self::of(f, &f.start(verb).await.wt)
        }

        fn of(f: &Fixture, wt: &str) -> Self {
            let (own, saved) = (f.own_data(wt), tempfile::tempdir().unwrap());
            copy_all(Path::new(wt), &saved.path().join("wt"));
            copy_all(&own, &saved.path().join("own"));
            let wt = wt.to_string();
            Self { wt, own, saved }
        }

        fn put_back(&self) {
            for (at, name) in [(Path::new(&self.wt), "wt"), (&self.own, "own")] {
                // A finish took both.
                if at.exists() {
                    std::fs::remove_dir_all(at).unwrap();
                }
                copy_all(&self.saved.path().join(name), at);
            }
        }
    }

    /// Where the list answers otherwise than the column `at` of [`LEFT_THERE`].
    async fn wrong_answers(verb: StartVerb, at: usize) -> Vec<String> {
        let f = Fixture::with_more().await;
        let tips = [rev(&f.repo, "main").await, rev(&f.repo, "feature").await];
        let mut start = Again::new(&f, verb).await;
        let mut wrong = Vec::new();
        let lines = LEFT_THERE.lines().map(str::trim);
        for line in lines.filter(|line| !line.is_empty() && !line.starts_with('#')) {
            let (expected, steps) = line.split_once(' ').unwrap_or((line, ""));
            let expected = expected.as_bytes()[at] as char;
            if expected == '-' {
                continue;
            }
            println!("{verb:?}: {steps}");
            let wt = start.wt.clone();
            for step in steps.split(", ").filter(|step| !step.is_empty()) {
                act(&f, &wt, verb, step).await;
            }
            let (why, branch) = f.hold(&wt).await;
            let answer = match why {
                None => 'o',
                Some(HoldWhy::Ended) => 'e',
                Some(HoldWhy::Unread) => 'u',
                Some(HoldWhy::BranchMoved) if branch.as_deref() == Some(sides(verb).0) => 'm',
                _ => '?',
            };
            let is_right = answer == expected.to_ascii_lowercase();
            if !is_right {
                wrong.push(format!("{verb:?}: {steps}: {answer}, not {expected}"));
            }
            let is_finished = is_right && expected == 'O';
            if is_finished {
                let status = f.finish_whole(&wt).await;
                let is_done = matches!(&*status, "merged" | "updated");
                assert!(is_done && !Path::new(&wt).exists(), "{status}");
            }
            if is_finished || steps.starts_with("newer") || steps.starts_with("again") {
                for (branch, tip) in ["main", "feature"].iter().zip(&tips) {
                    git(&f.repo, &["branch", "-f", branch, tip]).await;
                }
            }
            match is_finished {
                true => start = Again::new(&f, verb).await,
                false => start.put_back(),
            }
        }
        wrong
    }

    /// The finish lands whatever is in the folder and the whole pull request is marked as merged, so
    /// what is offered has to be all of it, and nothing of another branch.
    #[tokio::test]
    async fn only_the_whole_of_its_own_work_is_carried_on() {
        let verbs = [Merge, Update, Squash, Rebase].into_iter().enumerate();
        let asked = verbs.map(|(at, verb)| Box::pin(wrong_answers(verb, at)));
        let wrong = futures_join_all(asked).await.concat();
        assert_eq!(wrong, Vec::<String>::new());
    }

    /// Commits of one author and second look the same, so once one is off git's list nothing says
    /// whether it landed or another of them did.
    #[tokio::test]
    async fn a_pick_stands_for_one_commit_alone() {
        let f = Fixture::new().await;
        git(&f.repo, &["switch", "-c", "same", "main~1"]).await;
        for file in ["a.txt", "b.txt", "e.txt"] {
            write(&f.repo, file, "same-side\n");
            commit_at(&f.repo, file, 1).await;
        }
        git(&f.repo, &["switch", "work"]).await;
        let wt = f.start_on(&f.repo, Rebase, "same", "main").await.wt;
        let start = Again::of(&f, &wt);
        assert_eq!(f.hold(&wt).await, (None, None), "nothing landed");
        for step in ["resolve", "commit"] {
            act(&f, &wt, Rebase, step).await;
            assert_eq!(f.hold(&wt).await, (None, None), "{step}: still on the list");
        }
        let mut offered = Vec::new();
        for steps in [&["resolve", "commit", "continue"][..], &["skip"]] {
            start.put_back();
            for step in steps {
                act(&f, &wt, Rebase, step).await;
            }
            if f.hold(&wt).await != (Some(HoldWhy::Ended), None) {
                offered.push(steps);
            }
        }
        assert!(offered.is_empty(), "{offered:?}");
    }

    /// The name, mail and second of a commit's author.
    type By = (&'static str, &'static str, u64);

    /// Where the list breaks its promise on the ways through one replay that open with `first`: what
    /// is offered lacks a commit, or holds one that is whole. Each of the three commits stops it, is
    /// by its name, mail and second of `authors`, and adds a file that no resolution touches.
    async fn broken_promises(authors: [By; 3], first: &'static str) -> (usize, Vec<String>) {
        let f = Fixture::new().await;
        git(&f.repo, &["switch", "-c", "three", "main~1"]).await;
        let mut ids = Vec::new();
        for (file, (name, mail, at)) in ["a.txt", "b.txt", "e.txt"].into_iter().zip(authors) {
            git(&f.repo, &["config", "user.name", name]).await;
            git(&f.repo, &["config", "user.email", mail]).await;
            write(&f.repo, file, "three-side\n");
            write(&f.repo, &format!("own-{}", ids.len()), "three-side\n");
            commit_at(&f.repo, file, at).await;
            ids.push(rev(&f.repo, "HEAD").await);
        }
        git(&f.repo, &["switch", "work"]).await;
        let (repo, main) = (f.repo.as_str(), rev(&f.repo, "main").await);
        let store = crate::oplog::store_path(repo).unwrap();
        let wt = f.start_on(repo, Rebase, "three", "main").await.wt;
        let is_alone = |of: usize| authors.iter().filter(|by| **by == authors[of]).count() == 1;

        // The commits whose own file isn't in `at`.
        let lacks = async |at: &str| -> Vec<usize> {
            let files = git(repo, &["ls-tree", "--name-only", at]).await;
            let has = |of: usize| files.lines().any(|file| file == format!("own-{of}"));
            (0..3).filter(|of| !has(*of)).collect()
        };
        // Those that git's continue applies: what is on its list, but for the first one where no
        // pick is in progress any more.
        let applies = || -> Vec<usize> {
            let list = std::fs::read_to_string(f.own_data(&wt).join("sequencer/todo"));
            let list = list.unwrap_or_default();
            let ended = usize::from(!f.own_data(&wt).join("CHERRY_PICK_HEAD").exists());
            let on_list = list.lines().skip(ended).filter_map(|line| {
                let id = line.split(' ').nth(1)?;
                ids.iter().position(|full| full.starts_with(id))
            });
            on_list.collect()
        };
        let (mut asked, mut broken) = (0, Vec::new());
        let mut check = async |done: &[&str], state: &str| {
            asked += 1;
            let case = format!("{authors:?} {}, then {state}", done.join(", "));
            // One where nothing landed and nothing is in progress isn't even listed.
            let is_offered = f.kept(&wt).await.is_some_and(|kept| kept.resume.is_some());
            // Git ended the replay and no finish did, which leaves one nothing to conclude.
            let is_over = state == "over";
            if !is_offered {
                // Each commit that is off git's list landed, and no other looks like it.
                let is_known = !done.contains(&"skip") && (0..done.len()).all(is_alone);
                if is_known && !is_over {
                    broken.push(format!("{case}: held"));
                }
                return;
            }
            let (left, mut lost) = (applies(), lacks(&rev(&wt, "HEAD").await).await);
            lost.retain(|commit| !left.contains(commit));
            if !lost.is_empty() || is_over {
                broken.push(format!("{case}: offered without {lost:?}"));
            }
            if done.len() >= 2 {
                let (again, entries) = (Again::of(&f, &wt), std::fs::read(&store).unwrap());
                let status = f.finish_whole(&wt).await;
                let lost = lacks("main").await;
                if status != "merged" || !lost.is_empty() {
                    broken.push(format!("{case}: {status} without {lost:?}"));
                }
                git(repo, &["branch", "-f", "main", &main]).await;
                std::fs::write(&store, entries).unwrap();
                again.put_back();
            }
        };

        let mut stops = vec![(Again::of(&f, &wt), Vec::new())];
        while let Some((stop, done)) = stops.pop() {
            let every = ["continue", "skip", "by hand"];
            let ways = every
                .into_iter()
                .filter(|w| !done.is_empty() || *w == first);
            for way in ways {
                stop.put_back();
                // The copied files' own times aren't the index's, which a skip would refuse.
                let refresh = ["update-index", "-q", "--refresh"];
                let refreshed = run_git_raw(Some(&wt), &refresh, TEST_GIT_HANG_GUARD).await;
                assert!(refreshed.unwrap().code <= 1);
                let is_over = done.len() == 2;
                let mut args = vec!["-c", "core.editor=true", "cherry-pick", "--continue"];
                if way == "skip" {
                    args[3] = "--skip";
                } else {
                    if way == "continue" {
                        Box::pin(check(&done, "a stop")).await;
                    }
                    act(&f, &wt, Rebase, "resolve").await;
                    if way == "continue" {
                        Box::pin(check(&done, "resolved")).await;
                    } else {
                        act(&f, &wt, Rebase, "commit").await;
                    }
                }
                // A commit by hand at the last stop ends the replay by itself (measured, git 2.51.1).
                let has_ended = way == "by hand" && is_over;
                let list = f.own_data(&wt).join("sequencer");
                assert_eq!(list.exists(), !has_ended, "{done:?}: the premise");
                if way == "by hand" && !is_over {
                    Box::pin(check(&done, "committed by hand")).await;
                }
                let done = [&done[..], &[way]].concat();
                if !has_ended {
                    let out = run_git_raw(Some(&wt), &args, TEST_GIT_HANG_GUARD).await;
                    let out = out.unwrap();
                    let text = out.full_failure_text();
                    assert_eq!(out.code, i32::from(!is_over), "{done:?}: {text}");
                }
                if !is_over {
                    stops.push((Again::of(&f, &wt), done));
                    continue;
                }
                Box::pin(check(&done, "over")).await;
                // As a finish leaves it that was refused after the last pick.
                act(&f, &wt, Rebase, "completed").await;
                Box::pin(check(&done, "completed")).await;
            }
        }
        (asked, broken)
    }

    /// The one promise of the list, held against every way through a short replay: what is offered
    /// has all of the approved work, whatever two commits look alike. What is offered at the last stop,
    /// or once all picks have landed, is really finished too. Windows walks one of the patterns, since
    /// all three take over a minute there.
    #[tokio::test]
    async fn every_offered_replay_has_the_whole_of_it() {
        let (one, later) = (("t", "t@t", 1), ("t", "t@t", 2));
        // In the first, no two are by one author, though all are of one second.
        let patterns = [
            [one, ("u", "t@t", 1), ("t", "u@t", 1)],
            [one, one, later],
            [one, later, later],
        ];
        let ways = ["continue", "skip", "by hand"];
        let walked = if cfg!(windows) { 1..2 } else { 0..3 };
        let count = walked.len();
        let walks = patterns[walked].iter();
        let walks = walks.flat_map(|pattern| ways.map(|way| (*pattern, way)));
        let walks = walks.map(|(authors, first)| Box::pin(broken_promises(authors, first)));
        let (asked, broken): (Vec<_>, Vec<_>) = futures_join_all(walks).await.into_iter().unzip();
        assert_eq!(broken.concat(), Vec::<String>::new());
        // Three states at each of the first 4 stops, two at each of 9 last ones and of 27 ends.
        assert_eq!(
            asked.iter().sum::<usize>(),
            count * (4 * 3 + 9 * 2 + 27 * 2)
        );
    }

    /// A finish notes what the squash that it commits was made from, which is nothing where the user
    /// had committed by hand before it. No message counts, whatever it names.
    #[tokio::test]
    async fn a_squash_that_a_finish_committed_counts_as_what_it_was_made_from() {
        let mut wrong = Vec::new();
        for (steps, is_whole) in [
            ("resolve", true),
            ("resolve, commit, add more.txt", false),
            ("undo, bring stranger, resolve", false),
            ("undo, bring SOURCE~1, resolve", false),
            ("undo, bring SOURCE~1, resolve, commit, add more.txt", false),
        ] {
            for presses in [1, 2] {
                let case = format!("{steps}, {presses} times");
                let f = Fixture::with_more().await;
                let wt = f.start(Squash).await.wt;
                let mut pressed = f.kept(&wt).await.unwrap();
                let title = format!("Mine\n\ncommit {}", rev(&f.repo, "feature").await);
                pressed.resume.as_mut().unwrap().message = Some(title);
                for step in steps.split(", ") {
                    act(&f, &wt, Squash, step).await;
                }
                let main = rev(&f.repo, "main").await;
                git(&f.repo, &["branch", "-f", "main", "extra"]).await;
                for press in 0..presses {
                    act(&f, &wt, Squash, &format!("add late-{press}.txt")).await;
                    let before = rev(&wt, "HEAD").await;
                    let refused = f.press_finish(&pressed).await;
                    assert!(refused.is_err(), "{case}: the premise: {refused:?}");
                    assert_ne!(rev(&wt, "HEAD").await, before, "{case}: the premise");
                }
                let made = git(&wt, &["rev-list", "--count", &format!("{main}..HEAD")]).await;
                assert_eq!(made.trim(), "1", "{case}: the premise");
                git(&f.repo, &["branch", "-f", "main", &main]).await;
                let expected = match is_whole {
                    true => (None, None),
                    false => (Some(HoldWhy::Ended), None),
                };
                let answer = f.hold(&wt).await;
                if answer != expected {
                    wrong.push(format!("{case}: {answer:?}"));
                } else if is_whole {
                    assert_eq!(f.finish_whole(&wt).await, "merged", "{case}");
                    let text = git(&f.repo, &["log", "-1", "--format=%s", "main"]).await;
                    assert_eq!(text.trim(), "Mine", "{case}");
                    assert_eq!(git(&f.repo, &["show", "main:late-0.txt"]).await, "mine\n");
                }
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
    }

    /// A finish's note says nothing of a commit that the user made in the place of its squash.
    #[tokio::test]
    async fn a_squash_that_was_replaced_after_a_finish_is_held() {
        let f = Fixture::with_more().await;
        let wt = f.start(Squash).await.wt;
        act(&f, &wt, Squash, "resolve").await;
        let pressed = f.kept(&wt).await.unwrap();
        let main = rev(&f.repo, "main").await;
        git(&f.repo, &["branch", "-f", "main", "extra"]).await;
        let refused = f.press_finish(&pressed).await;
        assert!(refused.is_err(), "the premise: {refused:?}");
        let made = rev(&wt, "HEAD").await;
        git(&wt, &["commit", "--amend", "-m", "replaced"]).await;
        assert_ne!(rev(&wt, "HEAD").await, made, "the premise");
        let note = std::fs::read_to_string(f.own_data(&wt).join("gd-squashed-from")).unwrap();
        let note: Vec<&str> = note.lines().collect();
        assert_eq!((note[0], note.len()), (&*made, 4), "the premise");
        git(&f.repo, &["branch", "-f", "main", &main]).await;
        assert_eq!(f.hold(&wt).await, (Some(HoldWhy::Ended), None));
    }

    /// HEAD is a record in git's tables then, and a finish takes it off the branch all the same.
    #[tokio::test]
    async fn a_branch_in_the_folder_stays_where_it_was_with_refs_in_tables() {
        let mut moved = Vec::new();
        for verb in [Merge, Update, Squash, Rebase] {
            let f = Fixture::with_more().await;
            if !f.keep_refs_in_tables().await {
                return;
            }
            let wt = f.start(verb).await.wt;
            let start = rev(&wt, "HEAD").await;
            git(&wt, &["branch", "mine"]).await;
            git(&wt, &["symbolic-ref", "HEAD", "refs/heads/mine"]).await;
            let status = f.finish_whole(&wt).await;
            assert!(matches!(&*status, "merged" | "updated"), "{status}");
            let (_, into) = sides(verb);
            let landed = git(&f.repo, &["show", &format!("{into}:b.txt")]).await;
            assert_eq!(landed, "resolved\n", "{verb:?}");
            if rev(&f.repo, "mine").await != start {
                moved.push(verb);
            }
        }
        assert!(moved.is_empty(), "{moved:?}");
    }

    /// Such a mark is no file then.
    #[tokio::test]
    async fn a_revert_that_git_keeps_in_its_tables_counts_too() {
        let f = Fixture::new().await;
        if !f.keep_refs_in_tables().await {
            return;
        }
        let wt = f.start(Merge).await.wt;
        act(&f, &wt, Merge, "resolve").await;
        act(&f, &wt, Merge, "commit").await;
        assert_eq!(f.hold(&wt).await, (None, None), "control");
        git(&wt, &["revert", "--no-commit", "-m", "1", "HEAD"]).await;
        assert!(!f.own_data(&wt).join("REVERT_HEAD").exists(), "the premise");
        assert_eq!(f.hold(&wt).await, (Some(HoldWhy::Ended), None));
    }

    /// One whose start couldn't write down what it brings in is never guessed about.
    #[tokio::test]
    async fn without_what_its_start_brought_in_a_checkout_is_held() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        assert_eq!(rev(&wt, BRINGS).await, rev(&f.repo, "feature").await);
        git(&wt, &["update-ref", "-d", BRINGS]).await;
        assert_eq!(f.hold(&wt).await, (Some(HoldWhy::Unread), None));
    }

    #[tokio::test]
    async fn a_checkout_in_use_is_neither_listed_nor_removed() {
        for how in ["a live claim", "a start still running"] {
            for mark in ["its own", "none", "a damaged one"] {
                let (case, is_marked) = (format!("{how}, {mark}"), mark == "its own");
                let f = Fixture::new().await;
                let stopped = f.start(Merge).await;
                let token = f.token(&stopped.wt).await;
                match mark {
                    "none" => f.unmark(&stopped.wt),
                    "a damaged one" => std::fs::write(f.mark(&stopped.wt), "theirs").unwrap(),
                    _ => {}
                }
                match how {
                    "a live claim" => {
                        let now = Utc::now();
                        crate::oplog::claim_finish_at(&f.repo, &stopped.op, "them", now).unwrap();
                    }
                    _ => {
                        let change = json!({"status": "pending"});
                        Fixture::rewrite(&f.repo, &stopped.op, Some(change));
                    }
                }
                assert!(f.kept(&stopped.wt).await.is_none(), "{case}");
                let answer = f.remove(&stopped.wt, &token).await.unwrap();
                assert_eq!(answer, RemovalStatus::InUse, "{case}");
                assert!(Path::new(&stopped.wt).join("a.txt").exists(), "{case}");
                // Without a mark: another checkout's, by the records, or of another start.
                let named = std::slice::from_ref(&stopped.op);
                let listed = f.list_beside(&[], named).await;
                assert_eq!(listed.len(), usize::from(!is_marked), "{case}: named");
                let change = json!({"preOpTip": rev(&f.repo, "other").await});
                Fixture::rewrite(&f.repo, &stopped.op, Some(change));
                let kept = f.kept(&stopped.wt).await;
                assert_eq!(kept.is_some(), !is_marked, "{case}: elsewhere");
            }
        }
    }

    /// The check of the journal, in any copy of the app, calls a start done that still runs, and
    /// only its branch tells the two apart.
    #[tokio::test]
    async fn a_start_that_was_called_done_is_in_use_until_its_branch_moves() {
        for (verb, moved) in [(Merge, "main"), (Update, "feature")] {
            for is_marked in [true, false] {
                let case = format!("{verb:?}, {is_marked}");
                let f = Fixture::new().await;
                let stopped = f.start(verb).await;
                let token = f.token(&stopped.wt).await;
                if !is_marked {
                    f.unmark(&stopped.wt);
                }
                let change = json!({"status": "pending"});
                Fixture::rewrite(&f.repo, &stopped.op, Some(change));
                git(&f.repo, &["switch", moved]).await;
                let interrupted = crate::oplog::git_oplog_check(f.repo.clone()).await.unwrap();
                assert!(interrupted.is_empty(), "{case}");
                let listed = crate::oplog::git_oplog_list(f.repo.clone()).await.unwrap();
                assert_eq!(listed[0].status, "done", "{case}: the premise");

                assert!(f.kept(&stopped.wt).await.is_none(), "{case}");
                let answer = f.remove(&stopped.wt, &token).await.unwrap();
                assert_eq!(answer, RemovalStatus::InUse, "{case}");

                git(&f.repo, &["commit", "--allow-empty", "-m", "on"]).await;
                let why = match is_marked {
                    true => HoldWhy::Ended,
                    false => HoldWhy::NoRecord,
                };
                assert_eq!(f.hold(&stopped.wt).await, (Some(why), None), "{case}");
                let answer = f.remove(&stopped.wt, &token).await.unwrap();
                assert_eq!(answer, RemovalStatus::Removed, "{case}");
            }
        }
    }

    /// Nobody was told of a checkout whose start was cut off, so the list is where it shows.
    #[tokio::test]
    async fn a_start_is_in_use_for_as_long_as_it_can_run() {
        let f = Fixture::new().await;
        let stopped = f.start(Update).await;
        for status in ["pending", "done"] {
            for (seconds, is_listed) in [(-60, false), (60, true)] {
                let age = LONGEST_START.as_secs() as i64 + seconds;
                let began = Utc::now() - chrono::Duration::seconds(age);
                let change = json!({"status": status, "startedAt": began.to_rfc3339()});
                Fixture::rewrite(&f.repo, &stopped.op, Some(change));
                let kept = f.kept(&stopped.wt).await;
                assert_eq!(kept.is_some(), is_listed, "{status} {seconds}");
            }
        }
        assert!(LONGEST_START >= 4 * WORKTREE_OP_TIMEOUT);
    }

    /// Without a mark, an entry or a checkout whose start isn't known can belong to any.
    #[tokio::test]
    async fn an_unknown_start_without_a_mark_counts_as_ones_own() {
        for unknown in ["the entry's", "the checkout's"] {
            let f = Fixture::new().await;
            let stopped = f.start(Merge).await;
            let token = f.token(&stopped.wt).await;
            f.unmark(&stopped.wt);
            // Of another start, as far as that is known.
            let tip = match unknown {
                "the entry's" => json!(null),
                _ => json!(rev(&f.repo, "other").await),
            };
            if unknown == "the checkout's" {
                std::fs::write(f.own_data(&stopped.wt).join("logs/HEAD"), "odd\n").unwrap();
            }
            let change = json!({"status": "pending", "preOpTip": tip});
            Fixture::rewrite(&f.repo, &stopped.op, Some(change));
            assert!(f.kept(&stopped.wt).await.is_none(), "{unknown}");
            let answer = f.remove(&stopped.wt, &token).await.unwrap();
            assert_eq!(answer, RemovalStatus::InUse, "{unknown}");
            if unknown == "the entry's" {
                // Whether its branch stands still can't be told.
                let change = json!({"status": "done"});
                Fixture::rewrite(&f.repo, &stopped.op, Some(change));
                let why = f.kept(&stopped.wt).await.expect("shown").unread.unwrap();
                assert!(why.starts_with(&format!("{USE_UNKNOWN}\n")), "{why}");
                let answer = f.remove(&stopped.wt, &token).await.unwrap();
                assert_eq!(answer, RemovalStatus::InUse, "not removed");
            }
        }
    }

    #[tokio::test]
    async fn an_unreadable_journal_offers_nothing_and_removes_nothing() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let token = f.token(&wt).await;
        std::fs::write(crate::oplog::store_path(&f.repo).unwrap(), "no json").unwrap();
        assert_eq!(f.hold(&wt).await, (Some(HoldWhy::Unread), None));
        let refused = f.remove(&wt, &token).await.unwrap_err().to_string();
        assert!(refused.starts_with(NOTHING_REMOVED), "{refused}");
        assert!(Path::new(&wt).join("a.txt").exists());
    }

    #[tokio::test]
    async fn the_removal_refuses_once_anything_changed() {
        for change in [
            "one more byte in a conflicted file",
            "a new file in a new folder",
            "a file staged",
            "a commit",
            "an ignored file",
            "the end of git's message",
            "the end of a squash's message",
            "nothing",
        ] {
            let f = Fixture::new().await;
            let (verb, message) = match change {
                "the end of a squash's message" => (Squash, "SQUASH_MSG"),
                _ => (Merge, "MERGE_MSG"),
            };
            let wt = f.start(verb).await.wt;
            let at = |file: &str| Path::new(&wt).join(file);
            write(&wt, "new/one.txt", "mine\n");
            if change == "a commit" {
                settle(&wt, "a.txt").await;
                settle(&wt, "b.txt").await;
            }
            let token = f.token(&wt).await;
            match change {
                "one more byte in a conflicted file" => {
                    let text = std::fs::read_to_string(at("a.txt")).unwrap();
                    std::fs::write(at("a.txt"), format!("{text}x")).unwrap();
                }
                "a new file in a new folder" => write(&wt, "new/two.txt", "mine\n"),
                "a file staged" => drop(git(&wt, &["add", "a.txt"]).await),
                "a commit" => drop(git(&wt, &["commit", "-m", "by hand"]).await),
                "an ignored file" => write(&wt, "x.log", "log\n"),
                _ if change.starts_with("the end of") => {
                    let at = f.own_data(&wt).join(message);
                    let text = std::fs::read_to_string(&at).unwrap();
                    std::fs::write(&at, format!("{text}mine\n")).unwrap();
                }
                _ => {
                    // As the page or a terminal asks, which writes the index again.
                    let mut status = std::process::Command::new("git");
                    status.args(["-C", &wt, "status"]).test_git_env();
                    status.env("GIT_OPTIONAL_LOCKS", "1");
                    assert!(status.output().unwrap().status.success());
                }
            }
            let answer = f.remove(&wt, &token).await.unwrap();
            if change == "nothing" {
                assert_eq!(answer, RemovalStatus::Removed, "{change}");
                assert!(!Path::new(&wt).exists() && !f.lists(&wt).await);
                continue;
            }
            assert_eq!(answer, RemovalStatus::Changed, "{change}");
            assert!(at("a.txt").exists() && at("new/one.txt").exists());
            assert!(f.lists(&wt).await, "{change}");
        }
    }

    /// Size and time can outlast an edit: a copy put in its place brings its own, and a coarse clock
    /// has one tick for two edits.
    #[tokio::test]
    async fn an_edit_that_keeps_size_and_time_is_a_change_and_a_new_time_is_none() {
        let mut wrong = Vec::new();
        for file in ["a.txt", "c.txt", "new/one.txt"] {
            for is_edit in [true, false] {
                let f = Fixture::new().await;
                let wt = f.start(Merge).await.wt;
                write(&wt, "c.txt", "mine\n");
                write(&wt, "new/one.txt", "mine\n");
                let token = f.token(&wt).await;
                let at = Path::new(&wt).join(file);
                let before = at.metadata().unwrap();
                let mut text = std::fs::read(&at).unwrap();
                if is_edit {
                    text[0] ^= 1;
                }
                std::fs::write(&at, &text).unwrap();
                let time = before.modified().unwrap();
                let time = match is_edit {
                    true => time,
                    false => time + Duration::from_secs(7),
                };
                let open = std::fs::File::options().write(true).open(&at).unwrap();
                open.set_modified(time).unwrap();
                drop(open);
                let after = at.metadata().unwrap();
                assert_eq!(after.len(), before.len());
                assert_eq!(after.modified().unwrap(), time, "the premise");
                let answer = f.remove(&wt, &token).await.unwrap();
                let expected = match is_edit {
                    true => RemovalStatus::Changed,
                    false => RemovalStatus::Removed,
                };
                if answer != expected {
                    wrong.push(format!("{file}, {is_edit}: {answer:?}"));
                }
            }
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// Without its content nobody can say whether a file is still the one that the user saw.
    #[tokio::test]
    async fn a_file_that_cant_be_read_holds_the_removal() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let Some(closed) = Closed::new(Path::new(&wt).join("a.txt")) else {
            return;
        };
        let kept = f.kept(&wt).await.unwrap();
        let refused = f.remove(&wt, &kept.token).await;
        drop(closed);
        let lead = format!("{NOT_ALL_READ} {}\n", by_hand(&kept, true));
        let why = kept.unread.expect("told");
        assert!(why.starts_with(&lead) && why.len() > lead.len(), "{why}");
        assert!(refused.unwrap_err().to_string().contains(&why));
        assert_eq!(f.kept(&wt).await.unwrap().unread, None, "control");
    }

    /// What git ignores isn't read, so it keeps no checkout when it can't be. A new file is, and that it
    /// can't be read is told.
    #[tokio::test]
    async fn only_what_keeps_a_checkout_is_read_for_the_token() {
        let f = Fixture::new().await;
        let wt = f.leftover("main").await;
        let at = |file: &str| Path::new(&wt).join(file);
        write(&wt, "x.log", "made\n");
        let Some(log) = Closed::new(at("x.log")) else {
            return;
        };
        assert!(f.kept(&wt).await.is_none(), "nothing else there");
        write(&wt, "mine.txt", "mine\n");
        let kept = f.kept(&wt).await.unwrap();
        assert_eq!((kept.edited, kept.unread), (vec!["mine.txt".into()], None));
        let closed = Closed::new(at("mine.txt")).unwrap();
        let kept = f.kept(&wt).await.unwrap();
        drop((closed, log));
        assert_eq!(kept.edited, ["mine.txt"]);
        let lead = format!("{NOT_ALL_READ} {}\n", by_hand(&kept, true));
        assert!(kept.unread.unwrap().starts_with(&lead));
    }

    /// A pipe that is opened waits for a writer, and a link can lead to another computer.
    #[cfg(unix)]
    #[test]
    fn only_a_regular_file_is_read_for_the_token() {
        let top = tempfile::tempdir().unwrap();
        let entry = |path: &str| Entry {
            kind: Kind::New,
            path: path.as_bytes().to_vec(),
            record: Vec::new(),
        };
        let stamp = |path: &str| stamps_of(top.path(), &[entry(path)]).unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(top.path().join("pipe"))
            .status();
        assert!(made.unwrap().success());
        assert!(!stamp("pipe").starts_with(b"file "));
        let link = |to: &str| {
            let _ = std::fs::remove_file(top.path().join("link"));
            std::os::unix::fs::symlink(to, top.path().join("link")).unwrap();
            stamp("link")
        };
        assert_eq!(link("one"), b"link of 3 one");
        assert_eq!(link("two"), b"link of 3 two");
    }

    /// Work can start in the checkout while the removal waits for its turn.
    #[tokio::test]
    async fn the_removal_looks_again_once_it_has_its_turn() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let token = f.token(&wt).await;
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&f.repo).await;
        let held = domain.lock().lock_owned().await;
        let users = || std::sync::Arc::strong_count(&domain.lock());
        let idle = users();
        let work = async {
            // One more once it has the lock at hand, and another once it waits for it.
            while users() < idle + 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            write(&wt, "a.txt", "mine\n");
            drop(held);
        };
        let removal = f.remove_by(&state, &wt, &token);
        let both = async { tokio::join!(removal, work).0 };
        let answer = tokio::time::timeout(TEST_GIT_HANG_GUARD, both).await;
        let answer = answer.expect("the removal reaches its wait").unwrap();
        assert_eq!(answer, RemovalStatus::Changed);
        let text = std::fs::read_to_string(Path::new(&wt).join("a.txt"));
        assert_eq!(text.unwrap(), "mine\n");
    }

    #[tokio::test]
    async fn the_removal_says_when_another_operation_is_running() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let token = f.token(&wt).await;
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&f.repo).await;
        let held = domain.lock().lock_owned().await;
        let refused = f.remove_by(&state, &wt, &token).await;
        drop(held);
        let refused = refused.expect_err("an error, never silence").to_string();
        assert_eq!(refused, REMOVAL_BUSY);
        assert!(Path::new(&wt).join("a.txt").exists());
        assert!(f.lists(&wt).await);
    }

    #[tokio::test]
    async fn the_removal_takes_only_a_checkout_that_the_list_could_have() {
        let f = Fixture::new().await;
        let wt = f.kept(&f.start(Merge).await.wt).await.unwrap();
        let (path, token) = (wt.worktree_path, wt.token);
        let users = f.places.base.parent().unwrap().join("mine");
        let odd = f.root().join("gd-resolve-notes");
        let [users, odd] = [users, odd].map(|path| path.to_string_lossy().into_owned());
        for own in [&users, &odd] {
            git(&f.repo, &["worktree", "add", "--detach", own, "main"]).await;
        }
        let state = AppState::default();
        let named = std::slice::from_ref(&path);
        for (case, target, keep) in [
            ("a named one", &path, named),
            ("a user's worktree", &users, &[][..]),
            ("another name", &odd, &[][..]),
            ("the repository", &f.repo, &[][..]),
        ] {
            let base = &f.places.base;
            let store = &f.store();
            let removal =
                remove_kept_resolve(&state, &f.repo, keep, target, &token, base, store).await;
            assert!(
                matches!(removal, Err(AppError::InvalidArgument(_))),
                "{case}: {removal:?}"
            );
            assert!(Path::new(target).join("a.txt").exists(), "{case}");
            assert!(f.lists(target).await, "{case}");
        }
        // One that is gone by now.
        git(&f.repo, &["worktree", "remove", "--force", &path]).await;
        let answer = f.remove(&path, &token).await.unwrap();
        assert_eq!(answer, RemovalStatus::Changed);
    }

    /// What a link leads to is somebody else's.
    #[tokio::test]
    async fn a_link_in_the_place_of_a_checkout_is_left_alone() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let elsewhere = f.places.base.parent().unwrap().join("elsewhere");
        std::fs::rename(&wt, &elsewhere).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(Path::new(&wt), &elsewhere);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&elsewhere, &wt).unwrap();
        let kept = f.kept(&wt).await.expect("the sweep keeps it");
        assert_eq!(kept.unread.as_deref(), Some(NO_LEAF));
        let refused = f.remove(&wt, &kept.token).await.unwrap_err();
        assert!(refused.to_string().contains(NO_LEAF), "{refused}");
        assert!(elsewhere.join("a.txt").exists());
        assert!(Path::new(&wt).symlink_metadata().is_ok());
        assert!(f.lists(&wt).await);
    }

    /// Git tells a repository in the folder as one new path, whatever commits are in it.
    #[tokio::test]
    async fn a_checkout_around_another_repository_is_told_as_unread() {
        for (case, at) in [
            ("with a commit", "inside"),
            ("without a commit", "inside"),
            ("in a new folder", "new/inside"),
            ("whose .git is a file", "inside"),
        ] {
            let f = Fixture::new().await;
            let out = f.places.base.parent().unwrap().join("out");
            let (stopped, done) = (f.start(Merge).await.wt, f.leftover("main").await);
            for wt in [&stopped, &done] {
                let inside = Path::new(wt).join(at).to_string_lossy().into_owned();
                write(wt, &format!("{at}/one.txt"), "mine\n");
                match case {
                    "whose .git is a file" => {
                        let elsewhere = out.with_extension(uuid::Uuid::new_v4().to_string());
                        let apart = format!("--separate-git-dir={}", elsewhere.to_string_lossy());
                        git(&inside, &["init", &apart]).await;
                        assert!(Path::new(&inside).join(".git").is_file(), "the premise");
                    }
                    _ => drop(git(&inside, &["init"]).await),
                }
                if case != "without a commit" {
                    git(&inside, &["config", "user.name", "t"]).await;
                    git(&inside, &["config", "user.email", "t@t"]).await;
                    commit(&inside, "only here").await;
                }
            }
            for wt in [&stopped, &done] {
                let kept = f.kept(wt).await.expect(case);
                let why = format!(
                    "It has another Git repository in it, “{at}/”, and work that is only in \
                     there would be lost with it. Once no other repository is in it, GitDesktop \
                     can remove it."
                );
                assert_eq!(kept.unread.as_deref(), Some(&*why), "{case}");
                let refused = f.remove(wt, &kept.token).await.unwrap_err().to_string();
                assert!(refused.contains(&why), "{case}: {refused}");
                assert_eq!(f.hold(wt).await.0, Some(HoldWhy::Unread), "{case}");
            }
            sweep(&f).await;
            for wt in [&stopped, &done] {
                let inside = Path::new(wt).join(at);
                assert!(inside.join("one.txt").exists(), "{case}");
                std::fs::rename(inside, &out).unwrap();
                std::fs::remove_dir_all(&out).unwrap();
            }
            assert_eq!(f.hold(&stopped).await, (None, None), "{case}: moved out");
            let answer = f.remove(&stopped, &f.token(&stopped).await).await.unwrap();
            assert_eq!(answer, RemovalStatus::Removed, "{case}");
            assert!(f.kept(&done).await.is_none(), "{case}: moved out");
        }
    }

    /// Git's status goes into a folder that has tracked files and says nothing of a repository there.
    #[tokio::test]
    async fn a_repository_in_a_folder_of_tracked_files_is_found() {
        for at in ["docs", "docs/deep"] {
            let f = Fixture::new().await;
            git(&f.repo, &["switch", "main"]).await;
            write(&f.repo, "docs/deep/one.txt", "v0\n");
            commit(&f.repo, "docs").await;
            git(&f.repo, &["switch", "work"]).await;
            let stopped = f.start(Merge).await.wt;
            let (done, lost) = (f.leftover("main").await, f.leftover("main").await);
            std::fs::remove_file(Path::new(&lost).join(".git")).unwrap();
            assert!(f.kept(&done).await.is_none(), "{at}: control");
            assert!(
                f.kept(&lost).await.is_none(),
                "{at}: control, without its .git"
            );
            for wt in [&stopped, &done, &lost] {
                let inside = Path::new(wt).join(at).to_string_lossy().into_owned();
                git(&inside, &["init"]).await;
                git(&inside, &["config", "user.name", "t"]).await;
                git(&inside, &["config", "user.email", "t@t"]).await;
                commit(&inside, "only here").await;
            }
            let why = other_repository(&format!("{at}/"));
            for (wt, why) in [(&stopped, &*why), (&done, &*why), (&lost, LOST_GIT)] {
                let kept = f.kept(wt).await.expect(at);
                assert_eq!(kept.unread.as_deref(), Some(why), "{at}");
                let refused = f.remove(wt, &kept.token).await.unwrap_err().to_string();
                assert!(refused.contains(why), "{at}: {refused}");
                assert_eq!(f.hold(wt).await.0, Some(HoldWhy::Unread), "{at}");
            }
            sweep(&f).await;
            let out = f.places.base.parent().unwrap().join("out");
            for wt in [&stopped, &done, &lost] {
                let inside = Path::new(wt).join(at).join(".git");
                std::fs::rename(inside, &out).expect("still there");
                std::fs::remove_dir_all(&out).unwrap();
            }
            assert_eq!(f.hold(&stopped).await, (None, None), "{at}: moved out");
            assert!(f.kept(&done).await.is_none(), "{at}: moved out");
            assert!(f.kept(&lost).await.is_none(), "{at}: moved out");
        }
    }

    /// A bare repository has no `.git`, and git shows its files one by one as new. One that the
    /// repository has as a fixture is no other repository.
    #[tokio::test]
    async fn a_bare_repository_in_the_checkout_holds_its_removal() {
        let f = Fixture::new().await;
        git(&f.repo, &["switch", "main"]).await;
        write(&f.repo, "my docs/one.txt", "v0\n");
        git(&f.repo, &["init", "--bare", "fixture"]).await;
        write(&f.repo, "fixture/refs/heads/.keep", "");
        write(&f.repo, "fixture/objects/.keep", "");
        commit(&f.repo, "docs").await;
        git(&f.repo, &["switch", "work"]).await;
        let ignored = ["HEAD", "config"].map(|name| format!("/new/part.git/{name}\n"));
        let exclude = Path::new(&f.repo).join(".git/info/exclude");
        std::fs::write(exclude, ignored.concat()).unwrap();
        let mut wrong = Vec::new();
        for (at, told) in [
            ("new/inside.git", Some("new/inside.git/")),
            ("new/part.git", Some("new/part.git/")),
            ("my docs", Some("my docs/")),
            (".", Some("./")),
            ("fixture", None),
        ] {
            let wt = f.start(Merge).await.wt;
            match told {
                Some(_) => drop(git(&wt, &["init", "--bare", at]).await),
                None => {
                    assert!(is_bare_repository(&Path::new(&wt).join(at)).unwrap());
                    write(&wt, "fixture/objects/new", "mine\n");
                }
            }
            let kept = f.kept(&wt).await.unwrap();
            assert!(!kept.edited.is_empty(), "{at}: the premise");
            if kept.unread != told.map(other_repository) {
                wrong.push(format!("{at}: {:?}", kept.unread));
                continue;
            }
            let removal = f.remove(&wt, &kept.token).await;
            assert_eq!(removal.is_err(), told.is_some(), "{at}");
            assert_eq!(Path::new(&wt).exists(), told.is_some(), "{at}");
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// Git names each of its files as ignored then, and not the folder.
    #[tokio::test]
    async fn a_bare_repository_whose_files_are_all_ignored_keeps_the_checkout() {
        let f = Fixture::new().await;
        let exclude = Path::new(&f.repo).join(".git/info/exclude");
        std::fs::write(exclude, "/all.git/**\n").unwrap();
        let (whole, lost) = (f.leftover("main").await, f.leftover("main").await);
        for wt in [&whole, &lost] {
            git(wt, &["init", "--bare", "all.git"]).await;
        }
        std::fs::remove_file(Path::new(&lost).join(".git")).unwrap();
        let told = other_repository("all.git/");
        let mut wrong = Vec::new();
        for (wt, why) in [(&whole, &*told), (&lost, LOST_GIT)] {
            let unread = f.kept(wt).await.and_then(|kept| kept.unread);
            if unread.as_deref() != Some(why) {
                wrong.push(format!("{why}: {unread:?}"));
            }
        }
        sweep(&f).await;
        for wt in [&whole, &lost] {
            if !Path::new(wt).join("all.git/HEAD").exists() {
                wrong.push(format!("the clean-up of {wt}"));
            }
        }
        assert_eq!(wrong, [""; 0]);
    }

    /// A submodule's path is one record of git's, whatever is in the folder.
    #[test]
    fn a_folder_that_is_one_record_is_stamped_whole() {
        let top = tempfile::tempdir().unwrap();
        let record = b"1 A. S... 000000 160000 160000 0 1 sub";
        let entries = [Entry::read(record).unwrap()];
        std::fs::create_dir_all(top.path().join("sub/deep")).unwrap();
        let empty = stamps_of(top.path(), &entries).unwrap();
        std::fs::write(top.path().join("sub/deep/f"), "a\n").unwrap();
        let filled = stamps_of(top.path(), &entries).unwrap();
        std::fs::write(top.path().join("sub/deep/f"), "longer\n").unwrap();
        let edited = stamps_of(top.path(), &entries).unwrap();
        assert!(empty != filled && filled != edited);
    }

    /// Another worktree in the folder would go with it.
    #[tokio::test]
    async fn a_checkout_around_another_worktree_is_left_alone() {
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let inner = Path::new(&wt).join("build/inner");
        let inner = inner.to_string_lossy().into_owned();
        git(&f.repo, &["worktree", "add", "--detach", &inner, "other"]).await;
        let refused = f.remove(&wt, &f.token(&wt).await).await;
        assert!(
            matches!(refused, Err(AppError::InvalidArgument(_))),
            "{refused:?}"
        );
        assert!(Path::new(&inner).join("z.txt").exists());
        assert!(Path::new(&wt).join("a.txt").exists());
    }

    #[tokio::test]
    async fn a_removal_takes_the_checkout_and_nothing_else() {
        for is_folder_gone in [false, true] {
            let f = Fixture::new().await;
            let stopped = f.start(Merge).await;
            let wt = &stopped.wt;
            commit_by_hand(wt).await;
            // At a commit that the entry's start isn't in.
            let beside = f.leftover("other").await;
            write(&beside, "mine.txt", "mine\n");
            if is_folder_gone {
                std::fs::remove_dir_all(wt).unwrap();
            }
            let refs = git(&f.repo, &["for-each-ref"]).await;
            let answer = f.remove(wt, &f.token(wt).await).await.unwrap();
            assert_eq!(answer, RemovalStatus::Removed);
            assert!(!Path::new(wt).exists() && !f.own_data(wt).exists());
            assert!(!f.lists(wt).await);
            assert_eq!(git(&f.repo, &["for-each-ref"]).await, refs);
            assert!(Path::new(&beside).join("mine.txt").exists());
            assert!(f.lists(&beside).await);

            let status = async || {
                let listed = crate::oplog::git_oplog_list(f.repo.clone()).await.unwrap();
                let entry = listed.into_iter().find(|entry| entry.id == stopped.op);
                entry.unwrap().status
            };
            assert_eq!(status().await, "paused", "the removal leaves the journal");
            let closed = close_abandoned_local_pr_updates(&f.repo, &[], &f.places.base);
            assert_eq!(closed.await.unwrap(), 1);
            assert_eq!(status().await, "failed");
        }
    }

    /// Only git's own lock is in the way, and nobody but the user can take it off.
    #[tokio::test]
    async fn a_locked_checkout_is_left_whole_and_the_user_hears_how_to_unlock_it() {
        for is_folder_gone in [false, true] {
            let f = Fixture::new().await;
            let wt = f.start(Merge).await.wt;
            git(&f.repo, &["worktree", "lock", &wt]).await;
            if is_folder_gone {
                std::fs::remove_dir_all(&wt).unwrap();
            }
            let kept = f.kept(&wt).await.unwrap();
            let refused = f.remove(&wt, &kept.token).await.unwrap_err();
            let expected = locked_checkout(&kept.worktree_path);
            assert_eq!(refused.to_string(), expected);
            for told in ["locked", "nothing was removed", "git worktree unlock"] {
                assert!(expected.contains(told), "{expected}");
            }
            assert_eq!(f.token(&wt).await, kept.token, "untouched");
            assert_eq!(Path::new(&wt).exists(), !is_folder_gone);
            git(&f.repo, &["worktree", "unlock", &kept.worktree_path]).await;
            let answer = f.remove(&wt, &kept.token).await.unwrap();
            assert_eq!(answer, RemovalStatus::Removed);
        }
    }

    /// Windows deletes no file that a program holds open, and git lets go of the checkout first.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_file_held_open_leaves_files_that_the_user_has_to_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        let f = Fixture::new().await;
        let wt = f.start(Merge).await.wt;
        let kept = f.kept(&wt).await.unwrap();
        let held = Path::new(&wt).join("a.txt");
        // Others may read it, and nobody may delete it.
        let open = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&held);
        let refused = f.remove(&wt, &kept.token).await.unwrap_err().to_string();
        drop(open.unwrap());
        let path = &kept.worktree_path;
        let expected = format!(
            "Git no longer has this checkout, but files are left in {path}. Close the programs \
             that use that folder, then delete it by hand.\n"
        );
        assert!(refused.starts_with(&expected), "{refused}");
        assert!(held.exists() && !f.lists(&wt).await, "the premise");
    }

    #[test]
    fn what_a_removal_leaves_is_told_with_what_to_do() {
        let unknown = || Err(AppError::Command("no".into()));
        assert_eq!(left_of("p", false, &Ok(false)), None);
        for (is_there, is_listed, left) in [
            (true, Ok(true), "Something is still in its folder"),
            (true, unknown(), "Something is still in its folder"),
            (false, Ok(true), "Git still lists it"),
            (false, unknown(), "Git can't say whether it still lists it"),
        ] {
            let told = left_of("p", is_there, &is_listed).unwrap();
            assert!(told.contains(left), "{told}");
            assert!(told.ends_with("then try again."), "{told}");
        }
        let told = left_of("p", true, &Ok(false)).unwrap();
        assert!(told.contains("files are left in p"), "{told}");
        assert!(told.ends_with("then delete it by hand."), "{told}");
    }
}
