//! Throwaway `git worktree`s for agent sessions: every write-capable agent run
//! happens in an isolated branch checkout OUTSIDE the repo, so the user's working
//! tree, index, and current branch are never touched no matter what the agent does.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(test))]
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};

use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::fsops::{canonicalize_existing_prefix, off_thread};
use crate::git::ai_ignore::repo_ignorecase;
use crate::git::branches::{
    checkouts_busy_with, commit_at, delete_branch_ref_at, direct_tracking_target, exact_branch_tip,
    full_object_id, has_message, holds_branch_checked, join_facts, move_session_branch,
    restore_upstream, set_branch_session, JoinFacts, RefDeleteAt, SessionAt, TrackedBy,
    UPSTREAM_WRITE_FAILED,
};
use crate::git::commit::{or_landed, ExpectedLanding, LandedAs};
use crate::git::ignored_guard::{check_failed, ignored_files_in_the_way, name_paths};
use crate::git::init_folder::is_bare_repository;
use crate::git::junction_guard::{self, Writes};
use crate::git::junctions::{Check, Removal};
use crate::git::nested_worktree::{refusal_of, refuse_nested};
use crate::git::ops::linked_component;
use crate::git::runner::{
    acquire_repo_lock, acquire_repo_lock_unbounded, config_lock_busy, is_config_lock_contention,
    run_git, run_git_raw, run_git_raw_env, run_git_raw_input, run_git_worktree_admin,
    try_acquire_repo_lock, with_config_write_lock, GitOutput, DEFAULT_TIMEOUT, LOCK_WAIT_TIMEOUT,
    WORKTREE_OP_TIMEOUT,
};
use crate::live::JoinOf;
use crate::state::AppState;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// The short session id (also the worktree's directory name).
    pub id: String,
    /// Absolute path to the worktree checkout.
    pub path: String,
    /// The session branch (`gd/session/<id>`), or empty if detached.
    pub branch: String,
    /// The commit the worktree was created from — the base for a session's
    /// cumulative `base..HEAD` diff. Resolved by `create`; empty from `list`.
    pub base: String,
    /// What there is to say of the repository's hook, which failed after git had made it all.
    #[serde(skip)]
    pub hook_failed: Option<String>,
}

/// A worktree as shown in the **user-facing** worktree manager — richer than the
/// agent-session `WorktreeInfo` (adds HEAD + main/detached/locked state). Session
/// worktrees are filtered out before this is ever built (see `git_worktree_list_user`).
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserWorktree {
    /// Absolute path to the checkout (as git reports it — forward slashes).
    pub path: String,
    /// The checked-out branch, or "" when detached.
    pub branch: String,
    /// The worktree's HEAD commit sha (full).
    pub head: String,
    /// The repo's main worktree (git always lists it first); undeletable. Its `path` names
    /// the main checkout also where git lists the git folder instead (a submodule, a
    /// separate git folder), and stays the git folder when no main checkout is known.
    pub is_main: bool,
    /// Detached HEAD — no branch checked out.
    pub is_detached: bool,
    /// `git worktree lock`ed — blocks prune/remove without `--force`.
    pub is_locked: bool,
    /// The lock reason, when one was given (else "").
    pub lock_reason: String,
    /// Epoch ms of the worktree's last git activity, probed from its index
    /// file's mtime with HEAD as the fallback. `None` when neither is readable.
    pub last_activity_ms: Option<i64>,
}

/// Normalizes a worktree path for cross-source comparison: git prints forward
/// slashes while the app stores native separators (back-slashes on Windows), and
/// Windows paths are case-insensitive. Lower-casing is harmless on Unix here —
/// session-dir comparisons are app-generated vs. git's own output, and the
/// registration check (`canonical_wt_path`) can only over-report "registered",
/// which refuses a fallback delete: the safe direction.
pub(crate) fn normalize_wt_path(p: &str) -> String {
    p.replace('\\', "/").to_lowercase()
}

/// A short, stable hash of the repo path, used to namespace a repo's session
/// worktrees. Lower-cased first since Windows paths are case-insensitive. Kept in sync
/// BY HAND with `ops::repo_hash`, which `ops_and_worktree_repo_hash_agree` enforces.
pub(crate) fn repo_hash(repo_path: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    repo_path.to_lowercase().hash(&mut h);
    format!("{:016x}", h.finish())
}

/// A reasonably unique session id: process id + the low bits of the current
/// time. Collisions are astronomically unlikely at human session-creation pace,
/// and `git worktree add -b` fails loudly on a duplicate branch regardless.
fn new_session_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("{:x}{:x}", std::process::id(), nanos & 0xffff_ffff_ffff)
}

/// The per-repo session-worktree root: `<app_data>/worktrees/<repo-hash>`.
fn worktree_root(app: &AppHandle, repo_path: &str) -> AppResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
        .join("worktrees")
        .join(repo_hash(repo_path));
    Ok(dir)
}

/// Build the argv that adds a session worktree on a fresh branch. Pure so the
/// flag table is unit-testable without a repo.
///
/// `--no-track` keeps `branch.autoSetupMerge` (`always`, or `inherit` off a
/// tracking base) from giving the session branch an upstream, which would make
/// it eligible for merged-branch cleanup. It stays outside the `-b <branch>`
/// pair, which must not be split.
fn build_session_worktree_add_args<'a>(
    branch: &'a str,
    path: &'a str,
    base: &'a str,
) -> Vec<&'a str> {
    let add = ["worktree", "add", "--no-track", "-b", branch, path, base];
    [&SEES_EDITS[..], &add].concat()
}

/// For a git that writes a session's index: with `core.ignoreStat` on it marks every file as one
/// that never changes, and no look at the session's work would see an edit.
const SEES_EDITS: [&str; 2] = ["-c", "core.ignoreStat=false"];

/// The start point a new worktree branches from: trimmed, `HEAD` when absent or
/// blank, and otherwise through the shared ref chokepoint before it reaches argv,
/// where a leading `-` would parse as a `worktree add` option.
fn worktree_base_ref(base: Option<&str>) -> AppResult<&str> {
    let base = base
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");
    crate::git::branches::validate_ref_name(base)?;
    Ok(base)
}

/// Creates a session's worktree at `commit` on a fresh `gd/session/<id>` branch, under the
/// app-data worktree root. A container's is `contained`: whoever made the commit, its
/// checkout runs none of the hook files in it.
pub(crate) async fn session_worktree_create(
    app: &AppHandle,
    state: &AppState,
    repo_path: &str,
    commit: &str,
    contained: bool,
) -> AppResult<WorktreeInfo> {
    let root = worktree_root(app, repo_path)?;
    create_session_worktree(state, &root, repo_path, Some(commit), contained).await
}

/// What a `worktree add` is about to make, read before it runs, so that a failed one is taken
/// back without touching anything that was there. git takes back only what fails before its
/// checkout ends: a failed hook or a timeout leaves the whole worktree, and any failure the
/// branch of `-b`. The caller holds the repository's worktree-admin domain throughout.
pub(crate) struct ToMake {
    repo_path: String,
    /// `None` = something stands there or is listed there already, or nobody can tell.
    folder: Option<String>,
    /// The branch and the commit it starts at; `None` = it is there already, or nobody can tell.
    branch: Option<(String, String)>,
}

impl ToMake {
    /// `new_branch`: the name and the start point of a `-b`.
    pub(crate) async fn read(
        repo_path: &str,
        path: &str,
        new_branch: Option<(&str, &str)>,
    ) -> Self {
        use crate::git::container_worktree::is_gone;
        let folder = resolve_worktree_path(repo_path, path);
        // An entry whose folder is gone, on a drive that isn't connected say, fails the add too.
        let is_new = is_gone(Path::new(&folder))
            && list_worktree_records(repo_path).await.is_ok_and(|all| {
                let there = spelled_out(&folder);
                all.iter().all(|one| spelled_out(&one.path) != there)
            });
        let mut branch = None;
        if let Some((name, start)) = new_branch {
            let at = format!("{start}^{{commit}}");
            let read = ["rev-parse", "--verify", "--quiet", at.as_str()];
            let read = run_git(Some(repo_path), &read, DEFAULT_TIMEOUT).await;
            if let (Ok(at), TipRead::Absent) = (read, read_branch_tip(repo_path, name).await) {
                branch = Some((name.to_string(), at.stdout_lossy().trim().to_string()));
            }
        }
        Self {
            repo_path: repo_path.to_string(),
            folder: is_new.then_some(folder),
            branch,
        }
    }

    /// Whether the add that failed made the whole worktree, on `branch` at `tip`: git runs the
    /// `post-checkout` hook last, once every file is there and the entry is no longer locked.
    async fn is_whole(&self, branch: &str, tip: &str) -> bool {
        let Some(folder) = &self.folder else {
            return false;
        };
        let there = spelled_out(folder);
        let is_made = |one: &WorktreeRecord| {
            spelled_out(&one.path) == there
                && one.locked.is_none()
                && one.prunable.is_none()
                && one.branch_name() == branch
                && one.head.as_deref() == Some(tip)
        };
        let listed = list_worktree_records(&self.repo_path).await;
        if !listed.is_ok_and(|all| all.iter().any(is_made)) {
            return false;
        }
        // Against the commit, since an index that was never written misses no file.
        let missing = [
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-only",
            "--diff-filter=D",
            "HEAD",
            "--",
        ];
        let missing = run_git(Some(folder), &missing, DEFAULT_TIMEOUT).await;
        missing.is_ok_and(|out| out.stdout.is_empty())
    }

    /// Takes back the folder, its entry and the branch, which stays when it left its start.
    /// Gives `error`, which says so when the folder couldn't be deleted.
    pub(crate) async fn take_back(self, state: &AppState, error: AppError) -> AppError {
        let error = self.take_folder_back(error).await;
        if let Some((name, start)) = &self.branch {
            // Read by its exact name: another one in a different letter case can be the user's.
            if read_branch_tip(&self.repo_path, name).await == TipRead::Present(start.clone()) {
                let _ = delete_branch_ref_at(state, &self.repo_path, name, start).await;
            }
        }
        error
    }

    /// [`Self::take_back`] for an add without a branch of its own.
    pub(crate) async fn take_folder_back(&self, error: AppError) -> AppError {
        use crate::git::container_worktree::is_gone;
        let Some(folder) = &self.folder else {
            return error;
        };
        // What a killed hook started can hold a file for a moment longer.
        for wait_ms in [0, 200, 600, 1_500] {
            tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
            let target = folder.clone();
            // Not by git, which doesn't get past every link a hook's install leaves on Windows.
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(target)).await;
            if is_gone(Path::new(folder)) {
                break;
            }
        }
        // Forced twice: git keeps the entry locked until an add ends, and no prune drops it.
        let entry = ["worktree", "remove", "--force", "--force", folder];
        let git = run_git_raw(Some(&self.repo_path), &entry, WORKTREE_OP_TIMEOUT);
        let repo = self.repo_path.as_str();
        let removed = async {
            Removal::of_worktree(repo, folder)
                .await?
                .run(true, git)
                .await
        }
        .await;
        if removed.is_ok() && is_gone(Path::new(folder)) {
            return error;
        }
        // Git removes no entry whose folder lost its `.git`, prunes none that is locked, and never
        // ran when its links couldn't be taken out.
        let unlock = ["worktree", "unlock", folder];
        let _ = run_git_raw(Some(repo), &unlock, DEFAULT_TIMEOUT).await;
        // The entry of an add with a new branch holds that branch, so only a prune frees it. Any
        // other clears its own record alone, and that one stays while the folder does.
        let _ = match &self.branch {
            Some(_) => prune_worktrees(repo).await,
            None => clear_own_records(repo, &[folder]).await,
        };
        if is_gone(Path::new(folder)) {
            return error;
        }
        AppError::Command(format!(
            "{error}\nThe worktree made for it is still at {folder}."
        ))
    }
}

/// A folder's path for comparing it with git's own list.
pub(crate) fn spelled_out(path: &str) -> String {
    normalize_wt_path(&crate::git::container_worktree::resolved(Path::new(path)))
}

/// Runs `args`, a `worktree add` of `path` that the app makes for itself, and takes back what a
/// failed one made. Never for a worktree the user asked for: that one stays, or nobody whose
/// `post-checkout` hook always fails could make any.
pub(crate) async fn add_own_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
    args: &[&str],
    new_branch: Option<(&str, &str)>,
) -> AppResult<()> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    let to_make = ToMake::read(repo_path, path, new_branch).await;
    match run_git(Some(repo_path), args, WORKTREE_OP_TIMEOUT).await {
        Ok(_) => Ok(()),
        Err(error) => Err(to_make.take_back(state, error).await),
    }
}

/// [`add_own_worktree`] for a session's worktree on `branch`, new at `start` or there already.
/// One that git made wholly is used although the hook after it failed, or a hook that always
/// fails would let nobody work. The answer = what to say of that hook.
pub(crate) async fn add_session_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
    args: &[&str],
    branch: &str,
    start: Option<&str>,
) -> AppResult<Option<String>> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    let new_branch = start.map(|start| (branch, start));
    let to_make = ToMake::read(repo_path, path, new_branch).await;
    let tip = match (&to_make.branch, start) {
        (Some((_, start)), _) => TipRead::Present(start.clone()),
        (None, Some(_)) => TipRead::Unreadable,
        (None, None) => read_branch_tip(repo_path, branch).await,
    };
    let Err(error) = run_git(Some(repo_path), args, WORKTREE_OP_TIMEOUT).await else {
        return Ok(None);
    };
    match tip {
        TipRead::Present(tip) if to_make.is_whole(branch, &tip).await => {
            Ok(Some(hook_failure(&error)))
        }
        _ => Err(to_make.take_back(state, error).await),
    }
}

/// The hook's first line, which stands behind the one git begins with.
fn hook_failure(error: &AppError) -> String {
    let said = match error {
        AppError::Timeout(_) => "it took too long".to_string(),
        AppError::Git { code, stderr } => {
            let mut lines = stderr.lines().map(str::trim);
            let first =
                lines.find(|line| !line.is_empty() && !line.starts_with("Preparing worktree ("));
            first.map_or_else(|| format!("exit code {code}"), str::to_string)
        }
        other => other.to_string(),
    };
    format!("The repository's post-checkout hook failed: {said}")
}

/// Counts the folder a container session gets as a container's before git makes it.
fn count_as_contained(path: &str, repo_path: &str) {
    use crate::git::container_worktree::{count_known, LoggedSession};
    count_known(&[LoggedSession {
        worktree: path.to_string(),
        repo: repo_path.to_string(),
        container: true,
    }]);
}

/// The body of [`session_worktree_create`], callable without an app handle.
pub(crate) async fn create_session_worktree(
    state: &AppState,
    root: &Path,
    repo_path: &str,
    base_ref: Option<&str>,
    contained: bool,
) -> AppResult<WorktreeInfo> {
    let base = worktree_base_ref(base_ref)?;
    let base = &crate::git::branches::create_start_rev(repo_path, base).await;
    let id = new_session_id();
    let branch = format!("gd/session/{id}");
    std::fs::create_dir_all(root)?;
    let path = root.join(&id);
    let path_str = path.to_string_lossy().into_owned();
    if contained {
        count_as_contained(&path_str, repo_path);
    }
    let args = build_session_worktree_add_args(&branch, &path_str, base);
    let added = add_session_worktree(state, repo_path, &path_str, &args, &branch, Some(base));
    let hook_failed = match added.await {
        Ok(hook_failed) => hook_failed,
        Err(error) => {
            forget_session(&path_str).await;
            return Err(error);
        }
    };
    record_session(&path_str, repo_path).await;
    // The fresh worktree's HEAD is exactly the base commit (no turns yet); record
    // it so the session diff can show the cumulative `base..HEAD` across turns.
    let head = match run_git(Some(&path_str), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await {
        Ok(head) => head,
        Err(error) => {
            // No session comes of it, so nothing else would ever remove it.
            let made = Some(branch);
            let _ = remove_worktree(state, repo_path, &path_str, made, true, None).await;
            forget_session(&path_str).await;
            return Err(error);
        }
    };
    // Without it the session only doesn't follow a rename made by hand.
    let _ = set_branch_session(repo_path, &branch, &id).await;
    Ok(WorktreeInfo {
        id,
        path: path_str,
        branch,
        base: head.stdout_lossy().trim().to_string(),
        hook_failed,
    })
}

/// Lists the repo's worktrees (main checkout included). Used to discover orphaned
/// session worktrees left by a crash so they can be cleaned up.
#[tauri::command]
pub async fn git_worktree_list(repo_path: String) -> AppResult<Vec<WorktreeInfo>> {
    let records = list_worktree_records(&repo_path).await?;
    Ok(worktree_infos(&records))
}

/// `git worktree prune`. It takes no lock itself; [`prune_worktrees_locked`] does. On Windows git
/// deletes through a junction in a stale entry, or leaves that entry, so the links in the entries
/// that git names go first. Nothing named is nothing to prune. Of two live worktrees whose paths
/// differ in letter case alone git drops one as a duplicate, unless [`minding_case`] stops it.
pub(crate) async fn prune_worktrees(repo_path: &str) -> AppResult<()> {
    #[cfg(windows)]
    {
        let dry = ["worktree", "prune", "-n", "-v"];
        let said = run_git(Some(repo_path), &dry, DEFAULT_TIMEOUT).await?;
        let named = pruned_ids(&said);
        if named.is_empty() {
            return Ok(());
        }
        Box::pin(crate::git::junctions::delete_links_of_entries(
            repo_path, named,
        ))
        .await?;
    }
    let prune = ["worktree", "prune"];
    let has_pair = |records: &[_]| holds_case_pair(records, same_checkout);
    let prune = minding_case(repo_path, &prune, has_pair).await;
    run_git(Some(repo_path), &prune, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// The entries that a dry run of a prune names, one line each on stderr, or on stdout from an
/// older git. `LC_ALL=C` keeps the words, and no file name on Windows holds the colon.
#[cfg(windows)]
fn pruned_ids(said: &GitOutput) -> Vec<String> {
    let stdout = said.stdout_lossy();
    let lines = stdout.lines().chain(said.stderr.lines());
    let named = lines.filter_map(|line| line.strip_prefix("Removing worktrees/")?.split_once(": "));
    named.map(|(id, _)| id.to_string()).collect()
}

/// [`prune_worktrees`] under the lock that [`run_git_worktree_admin`] takes, with the same bounded
/// wait and the same [`AppError::Busy`].
pub(crate) async fn prune_worktrees_locked(state: &AppState, repo_path: &str) -> AppResult<()> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    prune_worktrees(repo_path).await
}

/// What git's own data says of some worktrees, by [`entries_naming`].
pub(crate) struct Entries {
    /// Each folder in `<common>/worktrees` whose record names one of them, and the place that it
    /// names.
    named: Vec<(PathBuf, PathBuf)>,
    /// Where a place without a drive was taken from.
    base: PathBuf,
    /// Git has one of those locked, as it does while an add is still filling the folder.
    pub(crate) is_locked: bool,
    /// A record there couldn't be read, so it can name one of them.
    pub(crate) is_in_doubt: bool,
}

impl Entries {
    /// The folders in `<common>/worktrees` that were found.
    pub(crate) fn records(&self) -> Vec<PathBuf> {
        self.named.iter().map(|(entry, _)| entry.clone()).collect()
    }
}

/// Looks for the worktrees at `paths` in git's own data. Never through git's list, which looks at
/// every worktree's place: one on a share that is gone can take half a minute. For that reason
/// only a place with the last name of one of `paths` is resolved here.
pub(crate) async fn entries_naming(repo_path: &str, paths: &[&str]) -> AppResult<Entries> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let common = crate::git::junctions::common_dir(repo_path).await?;
    let base = PathBuf::from(repo_path);
    let paths: Vec<String> = paths.iter().map(|path| path.to_string()).collect();
    let looking = tokio::task::spawn_blocking(move || {
        let mut found = Entries {
            named: Vec::new(),
            base,
            is_locked: false,
            is_in_doubt: false,
        };
        // Resolved, since a record can be relative to it. Not every drive can resolve a path.
        let common = std::fs::canonicalize(&common).unwrap_or(common);
        let held = match std::fs::read_dir(common.join("worktrees")) {
            Err(e) if e.kind() == NotFound => return Ok(found),
            held => held?,
        };
        for entry in held {
            let entry = entry?.path();
            let folder = match crate::git::junctions::recorded_folder(&entry, &found.base) {
                Ok(Some(folder)) => folder,
                Ok(None) => continue,
                // Without a record it is no worktree to git either.
                Err(e) if matches!(e.kind(), NotFound | NotADirectory) => continue,
                Err(_) => {
                    found.is_in_doubt = true;
                    continue;
                }
            };
            let there = folder.to_string_lossy();
            let is_named = |path: &String| ends_alike(path, &there) && is_one_place(path, &there);
            if paths.iter().any(is_named) {
                found.is_locked |= is_entry_locked(&entry);
                found.named.push((entry, folder));
            }
        }
        Ok::<_, AppError>(found)
    });
    looking.await.map_err(std::io::Error::other)?
}

/// Whether git has the worktree of `entry` locked. In doubt it has.
fn is_entry_locked(entry: &Path) -> bool {
    !crate::git::container_worktree::is_gone(&entry.join("locked"))
}

/// Clears the records of the app's own checkouts at `paths` whose folders are gone, each by
/// deleting its folder in `<common>/worktrees`, as a prune does. It never touches a checkout: `git
/// worktree remove` also deletes one that is back by then. Never a prune: that takes every
/// unlocked record whose folder is missing, a user's on an unplugged drive too. A locked record
/// stays, and so does one with something at its place, a link included. A failure is the answer
/// once all were tried. It takes no lock itself; [`clear_own_records_locked`] does.
pub(crate) async fn clear_own_records(repo_path: &str, paths: &[&str]) -> AppResult<()> {
    delete_entries(entries_naming(repo_path, paths).await?).await
}

/// The delete of [`clear_own_records`]. What was found is asked again right before each try: the
/// folder can be back, and git gives the name of a dropped record to the next worktree, so the
/// record there can be another one's.
async fn delete_entries(found: Entries) -> AppResult<()> {
    let deleting = tokio::task::spawn_blocking(move || {
        let mut first_error = Ok(());
        for (entry, folder) in found.named {
            let was_tried = std::cell::Cell::new(false);
            let may_go = || {
                let is_same = match crate::git::junctions::recorded_folder(&entry, &found.base) {
                    Ok(there) => there.as_ref() == Some(&folder),
                    // A try that stopped halfway can have taken the record already.
                    Err(e) => was_tried.get() && e.kind() == std::io::ErrorKind::NotFound,
                };
                let is_gone = || crate::git::container_worktree::is_gone(&folder);
                was_tried.set(is_same && !is_entry_locked(&entry) && is_gone());
                was_tried.get()
            };
            let deleted = crate::git::junctions::delete_entry(&entry, may_go).map_err(|e| {
                let entry = strip_verbatim(&entry.to_string_lossy());
                AppError::Command(format!("Can't delete Git's record at {entry}: {e}"))
            });
            first_error = first_error.and(deleted);
        }
        first_error
    });
    deleting.await.map_err(std::io::Error::other)?
}

/// Whether two paths end in the same name, in any letter case. On Windows a name with a `~` can be
/// the short form of any other, so it counts as the same.
fn ends_alike(a: &str, b: &str) -> bool {
    let name = |path: &str| {
        let name = Path::new(path).file_name()?;
        Some(name.to_string_lossy().to_lowercase())
    };
    let names = [name(a), name(b)];
    let is_short = |name: &Option<String>| name.as_ref().is_some_and(|name| name.contains('~'));
    names[0] == names[1] || (cfg!(windows) && names.iter().any(is_short))
}

/// Whether two paths name one place. Letter case counts off Windows, where it can tell two
/// folders apart.
pub(crate) fn is_one_place(a: &str, b: &str) -> bool {
    use crate::git::container_worktree::resolved;
    match cfg!(windows) {
        true => spelled_out(a) == spelled_out(b),
        false => resolved(Path::new(a)) == resolved(Path::new(b)),
    }
}

/// [`clear_own_records`] under the worktree-admin domain, as [`prune_worktrees_locked`] takes it.
pub(crate) async fn clear_own_records_locked(
    state: &AppState,
    repo_path: &str,
    paths: &[&str],
) -> AppResult<()> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    clear_own_records(repo_path, paths).await
}

/// Prunes stale worktree admin entries ONLY IF the admin domain is free right now.
/// Contended means an admin op (a removal) is in flight, and this prune is
/// skippable: its result is discarded either way, a removal runs its own prune when
/// it ends, and queueing would stall the list read behind a multi-minute hold.
/// Having pruned, it releases the hold and fires a DETACHED sweep for interrupted
/// updates' orphaned checkouts, which prune itself cannot reach.
/// `true` when the prune ran.
pub(crate) async fn prune_worktrees_if_free(state: &AppState, repo_path: &str) -> bool {
    let domain = state.worktree_admin_lock(repo_path).await;
    let Some(guard) = try_acquire_repo_lock(&domain, "a worktree operation") else {
        return false;
    };
    let _ = prune_worktrees(repo_path).await;
    // Released before the sweep is fired, and the sweep detached: it heals what prune
    // cannot (an interrupted update's checkout is never prunable, still holds a branch,
    // and is filtered from every listing), but removing one runs for minutes, which
    // this read must never wait on — and a task spawned under our own hold would lose
    // its try-acquire to us and do nothing.
    drop(guard);
    crate::git::update_marker::spawn_orphan_sweep(state, repo_path).await;
    true
}

/// Lists the repo's **user** worktrees for the worktree manager — every checkout
/// except the app-internal agent-session ones; the main worktree is always first
/// and undeletable. Prunes first (when nothing else is doing admin work) so stale
/// admin entries (directory deleted out-of-band) self-heal — such an entry also
/// holds a branch lock, and it's filtered from the list, so the manager could never
/// clear it otherwise. Git never prunes a *locked* worktree, so one on a
/// temporarily-disconnected drive is safe if the user locked it. The list read
/// itself is lock-free, so it still answers while a removal runs.
///
/// `prune: Some(false)` skips the prune and its orphan sweep for a passive read (a
/// row hint painting), so rendering never unlinks an unlocked worktree on a
/// disconnected drive; absent or `true` keeps the prune-first read.
#[tauri::command]
pub async fn git_worktree_list_user(
    app: AppHandle,
    state: State<'_, AppState>,
    repo_path: String,
    prune: Option<bool>,
) -> AppResult<Vec<UserWorktree>> {
    // Authoritative exclusion: the sessions registry's owned worktree paths.
    let session_paths = crate::sessions::session_worktree_paths(&app);
    // Defense-in-depth: anything under the app-data worktrees root.
    let app_data_root = app
        .path()
        .app_data_dir()
        .ok()
        .map(|d| normalize_wt_path(&d.join("worktrees").to_string_lossy()));
    list_user_worktrees_impl(
        &state,
        &repo_path,
        &session_paths,
        app_data_root.as_deref(),
        prune.unwrap_or(true),
    )
    .await
}

/// The body of `git_worktree_list_user` with the app-derived exclusions already
/// resolved. `prune` false never calls `prune_worktrees_if_free`, so neither the
/// prune nor the orphan sweep it fires runs; the list and filters are shared.
async fn list_user_worktrees_impl(
    state: &AppState,
    repo_path: &str,
    session_paths: &std::collections::HashSet<String>,
    app_data_root: Option<&str>,
    prune: bool,
) -> AppResult<Vec<UserWorktree>> {
    if prune {
        prune_worktrees_if_free(state, repo_path).await;
    }
    let mut raw = list_worktree_records(repo_path).await?;
    if let Some(main) = raw.first_mut() {
        if !main.bare && holds_no_git_entry(&main.path) {
            if let Some(checkout) = main_checkout(repo_path, &main.path).await {
                main.path = checkout;
            }
        }
    }

    let user = raw
        .into_iter()
        .enumerate()
        .filter(|(_, w)| w.prunable.is_none())
        // The main worktree (index 0) is never a session worktree; keep it
        // unconditionally so the user can always switch back to it.
        .filter(|(i, w)| *i == 0 || !is_session_worktree(w, session_paths, app_data_root))
        .map(|(i, w)| {
            let branch = w.branch_name().to_string();
            UserWorktree {
                is_main: i == 0,
                is_detached: w.detached,
                is_locked: w.locked.is_some(),
                lock_reason: w.locked.unwrap_or_default(),
                last_activity_ms: worktree_last_activity_ms(&w.path),
                path: w.path,
                branch,
                head: w.head.unwrap_or_default(),
            }
        })
        .collect();
    Ok(user)
}

/// Whether `folder` provably has no `.git`. Any other answer about it, an unreadable one
/// included, is no proof.
fn holds_no_git_entry(folder: &str) -> bool {
    std::fs::symlink_metadata(Path::new(folder).join(".git"))
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

/// The main checkout of the repository in `git_folder`, as git spells it: the one the folder
/// itself names (a submodule), else the one at `repo_path`, since a separate git folder names
/// none. It counts only when its OWN git dir is `git_folder`: a wrong `core.worktree` can name
/// any folder, a linked worktree of the same repository included. A failed run names none.
async fn main_checkout(repo_path: &str, git_folder: &str) -> Option<String> {
    for asked in [git_folder, repo_path] {
        let top = ["rev-parse", "--show-toplevel"];
        let Ok(top) = run_git(Some(asked), &top, DEFAULT_TIMEOUT).await else {
            continue;
        };
        let top = stdout_path(&top.stdout_lossy()).to_string();
        if !Path::new(&top).is_dir() {
            continue;
        }
        let own = ["rev-parse", "--absolute-git-dir"];
        let Ok(own) = run_git(Some(&top), &own, DEFAULT_TIMEOUT).await else {
            continue;
        };
        if same_checkout(stdout_path(&own.stdout_lossy()), git_folder) {
            return Some(top);
        }
    }
    None
}

/// Creates a **user** worktree at `path`. With `new_branch`, branches `branch` off
/// `base_ref` (default HEAD) and checks it out (`worktree add -b`); otherwise checks
/// out the EXISTING `branch`. Distinct from [`session_worktree_create`], which makes
/// app-internal `gd/session/*` worktrees under app-data. Never `--force`s: a branch
/// already checked out elsewhere fails loudly with git's own message.
#[tauri::command]
pub async fn git_worktree_add_user(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    branch: String,
    new_branch: bool,
    base_ref: Option<String>,
) -> AppResult<()> {
    git_worktree_add_user_core(
        &state,
        &repo_path,
        &path,
        &branch,
        new_branch,
        base_ref.as_deref(),
    )
    .await
}

pub(crate) async fn git_worktree_add_user_core(
    state: &AppState,
    repo_path: &str,
    path: &str,
    branch: &str,
    new_branch: bool,
    base_ref: Option<&str>,
) -> AppResult<()> {
    let branch = branch.trim();
    let path = path.trim();
    if branch.is_empty() {
        return Err(AppError::InvalidArgument("a branch is required".into()));
    }
    if path.is_empty() {
        return Err(AppError::InvalidArgument(
            "a worktree path is required".into(),
        ));
    }
    // A leading '-' would be parsed as a git option, not a path/branch.
    if path.starts_with('-') || branch.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "path and branch must not start with '-'".into(),
        ));
    }
    refuse_ambiguous_worktree_path(path, cfg!(windows))?;
    crate::git::branches::refuse_session_branch_name(branch)?;
    if new_branch {
        // `-b` mints the name, and git would expand rev syntax such as `@{-1}` to another
        // branch's name, which the case-twin check never saw.
        crate::git::branches::validate_branch_name(branch)?;
    }
    if std::path::Path::new(repo_path).join(path).exists() {
        return Err(AppError::InvalidArgument(format!(
            "{path} already exists — choose a new folder"
        )));
    }
    let base = worktree_base_ref(base_ref)?;
    // Before the add: a line written ahead of a failed add is inert.
    exclude_if_inside_gitdesktop(repo_path, &resolve_worktree_path(repo_path, path)).await;
    if new_branch {
        let base = crate::git::branches::create_start_rev(repo_path, base).await;
        return add_worktree_on_new_branch(state, repo_path, path, branch, &base).await;
    }
    // Existing-branch arm only: `-b` creates the name, so a collision there is
    // already git's clear "already exists". Here the branch may be held by an
    // update's hidden checkout, which git names by an app-data path. Heal-free:
    // the `worktree add` below takes the admin domain, and a sweep fired here
    // would win it first and turn a would-succeed add into a `Busy`.
    crate::git::update_marker::refuse_if_branch_updating_no_heal(state, repo_path, branch).await?;
    // The short name even when a remote branch shares it: git takes the local branch, where
    // the full ref would leave the worktree detached.
    let args = ["worktree", "add", path, branch];
    run_git_worktree_admin(state, repo_path, &args, WORKTREE_OP_TIMEOUT).await?;
    Ok(())
}

/// The worktree manager's `worktree add -b`, run under the held admin domain without the
/// config-write mutex; the case-twin check before it takes a short hold of the mutex,
/// released before the add, so it runs after any create in flight while the checkout
/// stays off the mutex. If the add's child `git branch` loses the config lock (branch
/// created, no upstream, no worktree), it finishes as `finish_tracking_setup` does: the
/// worktree leg runs first, whatever the upstream's fate, then only an upstream git itself
/// would have pinned is restored, under the mutex as a leaf (`inherit` is never guessed).
/// One that can't be pinned leaves git's error, and one whose repair fails says what
/// landed; either way the worktree was added.
async fn add_worktree_on_new_branch(
    state: &AppState,
    repo_path: &str,
    path: &str,
    branch: &str,
    base: &str,
) -> AppResult<()> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    with_config_write_lock(repo_path, |_held| {
        crate::git::branches::refuse_new_name_twin(repo_path, branch, None)
    })
    .await?;
    let args = ["worktree", "add", "-b", branch, path, base];
    let out = run_git_raw(Some(repo_path), &args, WORKTREE_OP_TIMEOUT).await?;
    let lost_upstream =
        is_config_lock_contention(&out.stderr) && out.stderr.contains(UPSTREAM_WRITE_FAILED);
    if out.code == 0 || !lost_upstream {
        return out.exit_verdict().map(drop);
    }
    let upstream = direct_tracking_target(repo_path, base, TrackedBy::AutoSetupMerge).await;
    let args = ["worktree", "add", path, branch];
    run_git_raw(Some(repo_path), &args, WORKTREE_OP_TIMEOUT)
        .await?
        .exit_verdict()?;
    let Some(upstream) = upstream else {
        return out.exit_verdict().map(drop);
    };
    let restored = with_config_write_lock(repo_path, |held| async move {
        restore_upstream(&held, repo_path, branch, &upstream).await
    })
    .await;
    if restored {
        return Ok(());
    }
    // Re-adding fails on the existing path and branch; setting the upstream finishes.
    Err(config_lock_busy(&format!(
        "the worktree and branch {branch} were created without upstream tracking — set \
         the upstream on {branch} to finish."
    )))
}

/// Renames (moves) a user worktree from `from_path` to `to_path`
/// (`git worktree move`) — updates git's admin metadata and the worktree's `.git`
/// pointer file. Git refuses to move the **main** worktree, to move onto an
/// existing path, or to move a **locked** worktree (unlock it first); those
/// surface as git's own message. The caller must not move the worktree it's
/// currently running in (the UI disables that).
#[tauri::command]
pub async fn git_worktree_move(
    state: State<'_, AppState>,
    repo_path: String,
    from_path: String,
    to_path: String,
) -> AppResult<()> {
    move_worktree(&state, &repo_path, &from_path, &to_path).await
}

/// The body of `git_worktree_move`, callable without a Tauri `State`.
async fn move_worktree(state: &AppState, repo_path: &str, from: &str, to: &str) -> AppResult<()> {
    // `from` is a listed path, passed exactly or refused
    // (`listed_worktree_path_arg`); `to` is typed.
    let to = to.trim();
    if from.trim().is_empty() || to.is_empty() {
        return Err(AppError::InvalidArgument(
            "both worktree paths are required".into(),
        ));
    }
    // A leading '-' would be parsed as a git option.
    if from.trim_start().starts_with('-') || to.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "paths must not start with '-'".into(),
        ));
    }
    let from = listed_worktree_path_arg(from)?;
    if std::path::Path::new(to).exists() {
        return Err(AppError::InvalidArgument(format!(
            "{to} already exists — choose a new name"
        )));
    }
    let args = ["worktree", "move", from, to];
    let args = minding_case(repo_path, &args, |records| lists_twin(records, from)).await;
    run_git_worktree_admin(state, repo_path, &args, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Locks a worktree (`git worktree lock`) so git won't prune, move, or remove it
/// without `--force` — useful for one on a removable or network drive, or to
/// guard it from accidental removal. An optional `reason` is shown back to the
/// user (in the lock badge + the delete confirm). Git refuses the main worktree.
#[tauri::command]
pub async fn git_worktree_lock(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    reason: Option<String>,
) -> AppResult<()> {
    lock_worktree(&state, &repo_path, &path, reason.as_deref()).await
}

/// The body of `git_worktree_lock`, callable without a Tauri `State`.
async fn lock_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
    reason: Option<&str>,
) -> AppResult<()> {
    let path = listed_worktree_path_arg(path)?;
    let reason = reason.map(str::trim).filter(|s| !s.is_empty());
    let mut args: Vec<&str> = vec!["worktree", "lock"];
    // `--reason` consumes the next token as its value, so a reason starting with
    // '-' is parsed as the value, not an option — no injection via the Vec API.
    if let Some(r) = reason {
        args.push("--reason");
        args.push(r);
    }
    args.push(path);
    let args = minding_case(repo_path, &args, |records| lists_twin(records, path)).await;
    run_git_worktree_admin(state, repo_path, &args, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Unlocks a worktree previously locked with `git_worktree_lock`.
#[tauri::command]
pub async fn git_worktree_unlock(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
) -> AppResult<()> {
    unlock_worktree(&state, &repo_path, &path).await
}

/// The body of `git_worktree_unlock`, callable without a Tauri `State`.
pub(crate) async fn unlock_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
) -> AppResult<()> {
    let path = listed_worktree_path_arg(path)?;
    let args = ["worktree", "unlock", path];
    let args = minding_case(repo_path, &args, |records| lists_twin(records, path)).await;
    run_git_worktree_admin(state, repo_path, &args, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Repairs worktree administrative links (`git worktree repair`) after the
/// repository folder was moved or renamed — which breaks the absolute paths git
/// records in each linked worktree's `.git` pointer (and the main repo's
/// `.git/worktrees/<id>/gitdir`). Run from anywhere in the repo; it re-derives
/// the paths. Safe + idempotent — a no-op when the links are already correct.
#[tauri::command]
pub async fn git_worktree_repair(state: State<'_, AppState>, repo_path: String) -> AppResult<()> {
    repair_worktrees(&state, &repo_path).await
}

/// The body of `git_worktree_repair`, callable without a Tauri `State`.
pub(crate) async fn repair_worktrees(state: &AppState, repo_path: &str) -> AppResult<()> {
    let repair = ["worktree", "repair"];
    let repaired = run_git_worktree_admin(state, repo_path, &repair, DEFAULT_TIMEOUT).await;
    // One bad `.git` fails the repair after git repaired every other worktree.
    let repo = repo_path.to_string();
    let _ = crate::store_lock::locked_store_task(move || {
        crate::git::container_worktree::repository_moved(&repo);
        Ok(())
    })
    .await;
    repaired.map(|_| ())
}

/// The comparison form of a worktree path: `normalize_wt_path` over the RESOLVED
/// path, since git records worktrees canonically — a symlinked parent (macOS
/// `/var` → `/private/var`) or a Windows verbatim prefix would otherwise read as a
/// different worktree. Unresolvable paths (already deleted) fall back to the raw
/// form; both sides get the same treatment, so quirks cancel out.
pub(crate) fn canonical_wt_path(p: &str) -> String {
    let resolved = dunce::canonicalize(p)
        .map(|c| c.to_string_lossy().into_owned())
        .unwrap_or_else(|_| p.to_string());
    normalize_wt_path(&strip_verbatim(&resolved))
}

/// [`canonical_wt_path`] of a folder that can be gone while the other side is another source's
/// spelling: git's list has it resolved, a session's record as it was given, so it is resolved
/// through the nearest folder above it that is there.
pub(crate) fn canonical_gone_wt_path(p: &str) -> String {
    let resolved = canonicalize_existing_prefix(Path::new(p))
        .map(|c| c.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.to_string());
    normalize_wt_path(&strip_verbatim(&resolved))
}

/// Unwraps a Windows verbatim spelling to the form git prints. `dunce` drops the
/// prefix only from drive paths it can express plainly (dunce 1.0.5 keeps it past
/// MAX_PATH, on reserved names, and on every UNC share), so both leftover forms land
/// here: `\\?\UNC\server\share` must fold to git's `//server/share`, never
/// `unc/server/share`. Pure string work, so tests never touch the filesystem.
///
/// The UNC prefix matches case-insensitively, as Windows parses it: the
/// canonicalize-failed fallback passes a caller's own spelling through here.
pub(crate) fn strip_verbatim(resolved: &str) -> String {
    const VERBATIM_UNC: &str = r"\\?\UNC\";
    let is_unc = resolved
        .get(..VERBATIM_UNC.len())
        .is_some_and(|p| p.eq_ignore_ascii_case(VERBATIM_UNC));
    if is_unc {
        // ASCII prefix matched, so its length is a char boundary.
        return format!(r"\\{}", &resolved[VERBATIM_UNC.len()..]);
    }
    resolved
        .strip_prefix(r"\\?\")
        .unwrap_or(resolved)
        .to_string()
}

/// Whether git, run in `folder`, answers for a checkout with its top there. An `Err`, when git
/// fails or its answer can't be read, says nothing of the folder, so no caller may work in it then.
/// Not only a missing `.git` sends git on to a repository around the folder: an empty folder, a
/// dangling link or a pipe does too. Over a file that is no pointer git fails. A repository around
/// it that is bare or has its files elsewhere gives an empty prefix too, but the folder is in no
/// work tree of it.
pub(crate) async fn is_top_for_git(folder: &str) -> AppResult<bool> {
    let args = ["rev-parse", "--show-prefix", "--is-inside-work-tree"];
    let out = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await?;
    let out = out.stdout_lossy();
    // From the end, since a folder's name can hold a line break.
    match out.trim_end().rsplit_once('\n') {
        Some((prefix, "true")) => Ok(prefix.trim_end_matches('\r').is_empty()),
        Some((_, "false")) => Ok(false),
        _ => Err(AppError::Command(format!(
            "Git gave no clear answer about the checkout at {folder}."
        ))),
    }
}

/// Whether git still lists `path` as a LIVE worktree of the repo. An unreadable
/// registry answers `true`: the caller uses this to decide whether deleting the
/// folder is safe, and uncertainty must never authorize a delete.
///
/// A `prunable` entry answers `false` even though it is listed: git has already
/// torn the worktree down past the point of policy refusal, so the caller's
/// delete-then-prune fallback is the right recovery. For the variant that leaves the
/// checkout on disk with its gitdir link gone, that fallback is the ONLY recovery,
/// because git refuses `worktree remove` on it in both force modes ("validation
/// failed, cannot remove working tree: '<path>/.git' does not exist"). With the
/// directory fully gone git's own remove succeeds and this never has to arbitrate.
async fn worktree_is_registered(repo_path: &str, path: &str) -> bool {
    match list_worktree_records(repo_path).await {
        Ok(records) => lists_live(&records, path),
        Err(_) => true,
    }
}

/// Git's `worktree` commands match a path by this setting (measured, git 2.47.3), which is wrong for
/// a disk that holds two worktrees whose paths differ in letter case alone: git takes the first.
const CASE_COUNTS: [&str; 2] = ["-c", "core.ignoreCase=false"];

/// Whether `records` hold another worktree than the one at `path` whose path git can match with it,
/// one whose folder is gone included.
fn lists_twin(records: &[WorktreeRecord], path: &str) -> bool {
    let target = canonical_wt_path(path);
    records
        .iter()
        .any(|w| canonical_wt_path(&w.path) == target && !same_checkout(&w.path, path))
}

/// Whether two of `records` are ones that git's prune can take for one. It compares the paths as
/// they are recorded, so this does too, and asks the disk, by `is_same`, only about two that match:
/// this runs under the admin lock, and a place can be on a share that is gone.
fn holds_case_pair(records: &[WorktreeRecord], is_same: impl Fn(&str, &str) -> bool) -> bool {
    let mut seen = HashMap::new();
    records.iter().any(|w| {
        let before = seen.insert(w.path.to_lowercase(), &w.path);
        before.is_some_and(|other| !is_same(other, &w.path))
    })
}

/// `args`, led by [`CASE_COUNTS`] while `has_twin` says so of git's list. A list that can't be read
/// leaves them as they are, and git speaks for itself. None is read on Windows, where
/// [`lists_twin`] never says yes.
async fn minding_case<'a>(
    repo_path: &str,
    args: &[&'a str],
    has_twin: impl Fn(&[WorktreeRecord]) -> bool,
) -> Vec<&'a str> {
    let records = match cfg!(windows) {
        true => Ok(Vec::new()),
        false => list_worktree_records(repo_path).await,
    };
    match records.is_ok_and(|records| has_twin(&records)) {
        true => [&CASE_COUNTS, args].concat(),
        false => args.to_vec(),
    }
}

/// Whether a live worktree's folder is there to lose changes from. A locked entry stays listed
/// without one, and git's own refusal over it names the lock. Git reads a `path` without a drive,
/// as WSL records one, on the repository's.
pub(crate) async fn live_worktree_is_there(repo_path: &str, path: &str) -> bool {
    let there = Path::new(repo_path).join(path).symlink_metadata();
    let is_gone = there.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    !is_gone && worktree_is_registered(repo_path, path).await
}

/// Whether `records` hold `path` as a worktree that isn't prunable.
fn lists_live(records: &[WorktreeRecord], path: &str) -> bool {
    let target = canonical_wt_path(path);
    records
        .iter()
        .any(|w| canonical_wt_path(&w.path) == target && w.prunable.is_none())
}

/// Whether `root` holds a file, at any depth. A link counts as a file and is never
/// followed, `root` itself included; a folder that isn't there holds none.
fn holds_file(root: &Path) -> std::io::Result<bool> {
    let gone = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    match std::fs::symlink_metadata(root) {
        Ok(meta) if !meta.is_dir() => return Ok(true),
        Ok(_) => {}
        Err(e) if gone(&e) => return Ok(false),
        Err(e) => return Err(e),
    }
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let entries = match std::fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if gone(&e) => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                return Ok(true);
            }
            folders.push(entry.path());
        }
    }
    Ok(false)
}

/// One entry that a failed delete left in a folder. Another file in a file's place differs in one
/// of these. The file's own id counts, since Windows gives a new file the creation time of one of
/// that name that just went.
#[derive(Debug, PartialEq)]
enum LeftEntry {
    Folder,
    Link(PathBuf),
    File {
        len: u64,
        modified: SystemTime,
        created: Option<SystemTime>,
        id: (u64, u64),
    },
}

impl LeftEntry {
    /// Asks a file itself for its length and times: what a folder lists of them is out of date on
    /// NTFS while a program has the file open.
    fn read(entry: &std::fs::DirEntry) -> std::io::Result<Self> {
        let kind = entry.file_type()?;
        if kind.is_dir() {
            return Ok(Self::Folder);
        }
        if kind.is_symlink() {
            return Ok(Self::Link(std::fs::read_link(entry.path())?));
        }
        let (there, id) = file_facts(&entry.path())?;
        Ok(Self::File {
            len: there.len(),
            modified: there.modified()?,
            created: there.created().ok(),
            id,
        })
    }

    fn is_from(&self, start: SystemTime) -> bool {
        match self {
            Self::File {
                modified, created, ..
            } => *modified >= start || created.is_some_and(|created| created >= start),
            _ => false,
        }
    }
}

/// What the system says of a file, and its id: the drive's number and the file's own on it.
#[cfg(not(windows))]
fn file_facts(path: &Path) -> std::io::Result<(std::fs::Metadata, (u64, u64))> {
    use std::os::unix::fs::MetadataExt;
    let there = path.symlink_metadata()?;
    let id = (there.dev(), there.ino());
    Ok((there, id))
}

/// What the system says of a file, and its id: the drive's number and the file's own on it. Both
/// through one handle, since each open costs far more than a question.
#[cfg(windows)]
fn file_facts(path: &Path) -> std::io::Result<(std::fs::Metadata, (u64, u64))> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    // With no more access than this it opens while a program shares it with nobody.
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let mut told = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `file` keeps the handle open for the whole call, which writes to `told` alone.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut told) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let index = u64::from(told.nFileIndexHigh) << 32 | u64::from(told.nFileIndexLow);
    let id = (u64::from(told.dwVolumeSerialNumber), index);
    Ok((file.metadata()?, id))
}

/// Everything in a folder, at any depth, by its path from there. No link is followed.
type LeftEntries = HashMap<PathBuf, LeftEntry>;

/// Reads what is in `root`, a real folder. The first entry that can't be read ends it.
fn entries_in(root: &Path) -> std::io::Result<LeftEntries> {
    if !root.symlink_metadata()?.is_dir() {
        return Err(std::io::ErrorKind::NotADirectory.into());
    }
    let mut found = LeftEntries::new();
    let mut folders = vec![PathBuf::new()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(root.join(&folder))? {
            let entry = entry?;
            let below = folder.join(entry.file_name());
            let left = LeftEntry::read(&entry)?;
            if left == LeftEntry::Folder {
                folders.push(below.clone());
            }
            found.insert(below, left);
        }
    }
    Ok(found)
}

/// A path and what a failed delete left there.
type LastLeft = Option<(String, LeftEntries)>;

/// What the last failed delete of a removal left at its path, for the second try there
/// ([`RemovalTurn::Second`]). One is enough, since the page sends that try a moment after the first:
/// one that finds another path's list here asks. In memory: after a restart a second try asks as a
/// first one does.
#[cfg(not(test))]
static LAST_LEFT: Mutex<LastLeft> = Mutex::new(None);

#[cfg(test)]
thread_local! {
    /// One for each test, since they run side by side.
    static LAST_LEFT: std::cell::RefCell<LastLeft> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
thread_local! {
    /// Called once a removal has walked through the folder, before it asks git about it.
    static WALKED_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> =
        const { std::cell::RefCell::new(None) };
    /// Called after the check for changes that a removal over links makes first.
    static CHECKED_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> =
        const { std::cell::RefCell::new(None) };
}

fn with_last_left<T>(then: impl FnOnce(&mut LastLeft) -> T) -> T {
    #[cfg(not(test))]
    return then(&mut LAST_LEFT.lock().unwrap_or_else(PoisonError::into_inner));
    #[cfg(test)]
    LAST_LEFT.with_borrow_mut(then)
}

fn take_left_entries(path: &str) -> Option<LeftEntries> {
    let taken = with_last_left(|last| last.take_if(|(at, _)| at == path));
    taken.map(|(_, left)| left)
}

/// Keeps what the failed delete of a removal that began at `start` left at `path`. A file written
/// or made since then isn't on the list, since nobody has looked at it: often it is what stopped
/// the delete. One that was moved in meanwhile keeps its old times and counts as seen, and so does
/// a new link or folder. A folder that can't be read through leaves no list.
async fn keep_left_entries(path: &str, start: SystemTime) {
    let root = PathBuf::from(path);
    let reading = tokio::task::spawn_blocking(move || entries_in(&root));
    if let Ok(Ok(mut left)) = reading.await {
        left.retain(|_, entry| !entry.is_from(start));
        with_last_left(|last| *last = Some((path.to_string(), left)));
    }
}

/// Whether everything in `root` is as `left` has it. What can't be read isn't.
fn holds_only(root: &Path, left: &LeftEntries) -> bool {
    entries_in(root).is_ok_and(|found| {
        let mut found = found.iter();
        found.all(|(below, entry)| left.get(below) == Some(entry))
    })
}

/// Makes git's unforced `worktree remove` count new files whatever the user's
/// `status.showUntrackedFiles` says (measured, git 2.51.1).
pub(crate) const SHOW_UNTRACKED: [&str; 2] = ["-c", "status.showUntrackedFiles=normal"];

/// What a removal did with the branch it was asked to delete. The spared arms
/// let the caller tell the user a branch they expected gone is still there.
#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum BranchCleanup {
    Deleted,
    /// The tip moved since the removal began, so deleting it would drop commits; with
    /// `tip_moved` set, it had moved off the caller's pin and nothing was removed.
    SparedMoved,
    /// The tip couldn't be read, or the delete's guards or git refused it; the branch is
    /// left as is.
    SparedUnreadable,
    /// No branch was passed, or it was already gone.
    NotRequested,
}

/// The `git_worktree_remove` result; the TS mirror is `WorktreeRemoveOutcome` in
/// `src/lib/git/worktree.ts`.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveOutcome {
    pub branch_cleanup: BranchCleanup,
    /// The commit the deleted branch pointed at; `Some` exactly when `branch_cleanup` is
    /// `Deleted`.
    pub branch_tip: Option<String>,
    /// The deleted branch's Keep local mark, read under the delete's lock (`true` when
    /// unreadable); `Some` exactly when `branch_cleanup` is `Deleted`.
    pub branch_kept_local: Option<bool>,
    /// The deleted branch's upstream, display form (`origin/x`); `None` unless
    /// `branch_cleanup` is `Deleted` and an upstream was read.
    pub branch_upstream: Option<String>,
    /// The agent session the deleted branch was marked with, read under the delete's lock;
    /// `None` unless `branch_cleanup` is `Deleted` and a mark was read.
    pub branch_session: Option<String>,
    /// `Some` only when a pinned branch tip missed BEFORE the removal began: nothing was
    /// removed, and `branch_cleanup` reads `SparedMoved`.
    pub tip_moved: Option<WorktreeTipMoved>,
}

/// Where a pinned branch pointed instead of its pin.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct WorktreeTipMoved {
    pub expected: String,
    pub actual: String,
}

/// Removes a session worktree and (when given) deletes its branch. `force` is
/// needed to drop a worktree with uncommitted changes (a discarded session
/// whose output was never committed) or a locked one. `expected_branch_tip` pins the
/// branch: removal and delete run only while it still points there. `turn` and `shown`: see
/// [`Caller::Page`].
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn git_worktree_remove(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    branch: Option<String>,
    force: bool,
    expected_branch_tip: Option<String>,
    turn: Option<RemovalTurn>,
    shown: Option<ShownWorktree>,
) -> AppResult<WorktreeRemoveOutcome> {
    remove_worktree_after(
        &state,
        &repo_path,
        &path,
        branch,
        force,
        expected_branch_tip,
        Caller::Page { shown, turn },
    )
    .await
}

/// The body of a plain `git_worktree_remove`, callable without a Tauri `State`.
pub(crate) async fn remove_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
    branch: Option<String>,
    force: bool,
    expected_branch_tip: Option<String>,
) -> AppResult<WorktreeRemoveOutcome> {
    remove_worktree_after(
        state,
        repo_path,
        path,
        branch,
        force,
        expected_branch_tip,
        Caller::PLAIN,
    )
    .await
}

/// A caller's own check of a worktree that is about to be removed. It runs under the admin lock,
/// so it must take none that a removal or a repair takes.
pub(crate) type LastLook<'a> = Pin<Box<dyn Future<Output = AppResult<()>> + Send + 'a>>;

/// What a removal does for a caller that answers for the folder.
pub(crate) struct Answered<'a> {
    pub(crate) last_look: LastLook<'a>,
    /// A folder that git couldn't delete is left to the caller.
    pub(crate) leaves_rest: bool,
}

/// The worktree that a user chose, as the page showed it. The TS mirror is `ShownWorktree` in
/// src/lib/git/worktree.ts.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShownWorktree {
    /// Without `refs/heads/`; empty for a detached one.
    pub branch: String,
    pub head: String,
}

/// What a worktree is on, as a message names it.
fn place_of(branch: &str, head: &str) -> String {
    match branch {
        "" => format!("commit {}", head.chars().take(7).collect::<String>()),
        branch => branch.to_string(),
    }
}

/// Refuses while git's list has another live worktree at `path` than the one that was `shown`:
/// another branch, or for one without a branch another commit. A path without a live one passes. A
/// list that couldn't be read refuses too, never as git's own error, in whose words the page can
/// find a reason to offer Force. By [`same_checkout`], since paths can differ in letter case alone.
fn refuse_another(
    records: &AppResult<Vec<WorktreeRecord>>,
    path: &str,
    shown: &ShownWorktree,
) -> AppResult<()> {
    let records = records.as_ref().map_err(|e| {
        AppError::InvalidArgument(format!(
            "The worktree at {path} wasn't removed: Git's list of worktrees couldn't be read. {e}"
        ))
    })?;
    let is_there = |w: &&WorktreeRecord| w.prunable.is_none() && same_checkout(&w.path, path);
    let Some(record) = records.iter().find(is_there) else {
        return Ok(());
    };
    let (branch, head) = (record.branch_name(), record.head.as_deref());
    let head = head.unwrap_or_default();
    if branch == shown.branch && (!branch.is_empty() || head == shown.head) {
        return Ok(());
    }
    // The app shows the name of such a branch nowhere.
    let now = match crate::git::branches::is_session_branch_name(branch) {
        true => "an agent session's branch".to_string(),
        false => place_of(branch, head),
    };
    let chosen = place_of(&shown.branch, &shown.head);
    Err(AppError::InvalidArgument(format!(
        "Nothing was removed: the worktree at {path} is on {now} now, and you chose the one on \
         {chosen}."
    )))
}

/// Which try a removal is, for a caller that comes back after a file in use stopped the first. The
/// TS mirror is `RemovalTurn` in src/lib/git/worktree.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemovalTurn {
    /// What its failed delete leaves is kept for the second ([`keep_left_entries`]).
    First,
    /// Git may have let go of the folder since. No force: git still refuses a listed worktree, and
    /// any other folder goes unasked only while all in it is what the first try left, or while it
    /// holds no file. A failed repair of a container session's `.git` asks for this try too and
    /// keeps no list.
    Second,
}

/// Who stands behind a removal for the files that it would delete itself.
pub(crate) enum Caller<'a> {
    /// Nobody: an unforced removal deletes no files in a folder that git doesn't list but what its
    /// first try left there.
    Page {
        /// The worktree that a user saw at the path. Another one that is there by now stays, forced
        /// or not: git's own check lets a clean worktree go with its ignored files, and force skips
        /// that check.
        shown: Option<ShownWorktree>,
        /// `None` when no second try can follow.
        turn: Option<RemovalTurn>,
    },
    Answers(Answered<'a>),
}

impl Caller<'_> {
    pub(crate) const PLAIN: Self = Self::Page {
        shown: None,
        turn: None,
    };
}

impl<'a> From<Option<Answered<'a>>> for Caller<'a> {
    fn from(answered: Option<Answered<'a>>) -> Self {
        answered.map_or(Self::PLAIN, Self::Answers)
    }
}

/// The error of a delete that failed, or of a failed repair of a container session's `.git`. The
/// page sends its second try only after one that ends in "Close any program using that folder …
/// and try again." (`removeWorktreeFreeingBranch` in src/lib/stores/worktree-removal.ts), so the
/// words change on both sides or on neither. The caller keeps what is left there first, where a
/// second try may go by it ([`keep_left_entries`]).
async fn folder_not_removed(path: &str, e: std::io::Error) -> AppError {
    let way_out = match is_about_rights(&e) {
        true => "",
        false => {
            " Close any program using that folder (editor, terminal, file watcher) and try again."
        }
    };
    let why = format!("Couldn't remove the worktree at {path}: {e}.{way_out}");
    // A large tree takes a while to look through.
    let root = PathBuf::from(path);
    let looking = tokio::task::spawn_blocking(move || no_access(&root, &e));
    let no_access = looking.await.ok().flatten();
    no_access.unwrap_or(AppError::Command(why))
}

/// Whether a delete failed over what this user may do, which closing a program doesn't end. Never
/// on Windows, which says the same of a file that is in use.
pub(crate) fn is_about_rights(e: &std::io::Error) -> bool {
    cfg!(unix) && e.kind() == std::io::ErrorKind::PermissionDenied
}

/// The error for a delete in `root` that failed with `e`, when the rights to a folder in there
/// are why. `None` also when something else is, such as a locked file: the system's words say more
/// then.
#[cfg(unix)]
pub(crate) fn no_access(root: &Path, e: &std::io::Error) -> Option<AppError> {
    if !is_about_rights(e) {
        return None;
    }
    let folder = shut_folder(root)?;
    let below = folder.strip_prefix(root).unwrap_or(&folder);
    let name = match below.as_os_str().is_empty() {
        true => root,
        false => below,
    };
    Some(AppError::Command(format!(
        "GitDesktop isn't allowed to delete what is in {}. Give yourself access to it, then try again.",
        crate::live::names::plain(&name.to_string_lossy())
    )))
}

#[cfg(not(unix))]
pub(crate) fn no_access(_: &Path, _: &std::io::Error) -> Option<AppError> {
    None
}

/// The first folder in `root` that this user can't read, or can't take anything out of although
/// something is in it.
#[cfg(unix)]
fn shut_folder(root: &Path) -> Option<PathBuf> {
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let found = match std::fs::read_dir(&folder) {
            Ok(found) => found,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return Some(folder),
            Err(_) => continue,
        };
        let mut is_empty = true;
        for one in found.flatten() {
            is_empty = false;
            if one.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push(one.path());
            }
        }
        if !is_empty && !may_change(&folder) {
            return Some(folder);
        }
    }
    None
}

/// Gives this user's own folders in `root` back the right to change what is in them, before a
/// delete is tried again: package managers take it away in hundreds of folders at once. Follows no
/// link. Whether there was any.
#[cfg(unix)]
pub(crate) fn let_change(root: &Path) -> bool {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    // SAFETY: it takes nothing and can't fail.
    let me = unsafe { libc::geteuid() };
    let mut itself = std::fs::OpenOptions::new();
    itself.read(true);
    itself.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    let mut any = false;
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Ok(open) = itself.open(&folder) else {
            continue;
        };
        let shut = open.metadata().ok();
        let shut = shut.filter(|there| there.uid() == me && there.mode() & 0o200 == 0);
        if let Some(there) = shut {
            let may = std::fs::Permissions::from_mode(there.mode() & 0o7777 | 0o200);
            any |= open.set_permissions(may).is_ok();
        }
        for one in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            if one.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push(one.path());
            }
        }
    }
    any
}

#[cfg(not(unix))]
pub(crate) fn let_change(_: &Path) -> bool {
    false
}

#[cfg(unix)]
fn may_change(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(folder) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else {
        return true;
    };
    // SAFETY: `folder` is a NUL-ended string that outlives the call.
    unsafe { libc::access(folder.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

/// The body behind every caller's removal. One that answers for the files in the folder
/// ([`Caller::Answers`]) gives a last look: it runs once the removal holds the lock, which other
/// removals can keep for minutes, and its error ends the call. For such a caller and
/// without a pin, `InvalidArgument` out of here is always the refusal of [`refuse_nested`]: a
/// Discard tells it by its kind alone. For any other it can also be the refusal of a folder that
/// [`holds_checkout`], or of another worktree than the one shown, or over a list that can't say
/// which it is ([`refuse_another`]). Force overrides none of them.
pub(crate) async fn remove_worktree_after<'a>(
    state: &AppState,
    repo_path: &str,
    path: &str,
    branch: Option<String>,
    force: bool,
    expected_branch_tip: Option<String>,
    caller: impl Into<Caller<'a>>,
) -> AppResult<WorktreeRemoveOutcome> {
    let (answered, shown, turn) = match caller.into() {
        Caller::Page { shown, turn } => (None, shown, turn),
        Caller::Answers(answers) => (Some(answers), None, None),
    };
    let pin = expected_branch_tip
        .as_deref()
        .map(full_object_id)
        .transpose()
        .map_err(|_| {
            AppError::InvalidArgument(
                "expectedBranchTip must be a full commit id (40 or 64 hex characters)".into(),
            )
        })?;
    if pin.is_some() && branch.as_deref().is_none_or(|b| b.is_empty()) {
        return Err(AppError::InvalidArgument(
            "expectedBranchTip needs a branch".into(),
        ));
    }
    let mut args = vec!["worktree", "remove"];
    if !force {
        // git's own check misses, and then deletes, new files the user's config hides.
        args.splice(0..0, SHOW_UNTRACKED);
    } else {
        // Doubled deliberately: git requires `--force` TWICE to remove a LOCKED
        // worktree ("use 'remove -f -f'"); the second flag is a no-op for a
        // merely-dirty one.
        args.push("--force");
        args.push("--force");
    }
    args.push(path);

    // The WORKTREE-ADMIN domain only, and unbounded: this hold spans a whole
    // checkout's deletion (minutes on a large tree), so taking the working-tree lock
    // with it would stall staging and committing for the duration — the bug the
    // delete dialog's "you can close this and keep working" promise depends on.
    // Nothing may error out of the wait: the removal IS the long operation.
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "a worktree removal").await;
    // By every call, since what a delete left says nothing any more once another one ran.
    let left = take_left_entries(path).filter(|_| turn == Some(RemovalTurn::Second));
    // Before a caller's last look, which can already delete files.
    refuse_nested(repo_path, path).await?;
    let mut leaves_rest = false;
    let is_answered = answered.is_some();
    if let Some(answered) = answered {
        leaves_rest = answered.leaves_rest;
        answered.last_look.await?;
    }

    // The branch delete is decided from the tip read BEFORE the removal: the delete's
    // guards refuse a branch checked out in any worktree, and its compare-and-delete at
    // this tip spares a branch that gained a commit during the removal; a lock here
    // could not exclude the MCP server process. An unreadable tip skips the delete.
    let branch = branch.as_deref().filter(|b| !b.is_empty());
    let expected_tip = match branch {
        Some(b) => read_branch_tip(repo_path, b).await,
        None => TipRead::Absent,
    };
    // A pinned call removes nothing unless the branch is still where the caller saw it.
    if let (Some(branch), Some(pin)) = (branch, pin) {
        match &expected_tip {
            TipRead::Present(tip) if *tip == pin => {}
            TipRead::Present(tip) => {
                return Ok(WorktreeRemoveOutcome {
                    branch_cleanup: BranchCleanup::SparedMoved,
                    branch_tip: None,
                    branch_kept_local: None,
                    branch_upstream: None,
                    branch_session: None,
                    tip_moved: Some(WorktreeTipMoved {
                        expected: pin,
                        actual: tip.clone(),
                    }),
                });
            }
            TipRead::Absent => {
                return Err(AppError::Command(format!(
                    "{branch} no longer exists, so nothing was removed."
                )));
            }
            TipRead::Unreadable => {
                return Err(AppError::Command(format!(
                    "{branch}'s commit couldn't be read, so nothing was removed."
                )));
            }
        }
    }

    // A container session's agent can replace or delete the folder's `.git`. Without git's
    // own pointer git refuses the removal, or lists the folder as prunable, and the
    // fallback below would then delete files an unforced removal must keep.
    use crate::git::container_worktree::{restore_pointer, Replaced};
    let replaced = if force {
        Replaced::Delete
    } else {
        Replaced::SetAside
    };
    let target = path.to_string();
    let restored = tokio::task::spawn_blocking(move || restore_pointer(&target, replaced))
        .await
        .map_err(|e| AppError::Command(format!("Worktree removal task failed: {e}")))?;
    match restored {
        Err(AppError::Io(e)) => return Err(folder_not_removed(path, e).await),
        restored => restored?,
    };

    // After the repair, which writes a `.git`, and before the first look at the folder.
    let start = SystemTime::now();
    // For nobody else, since a list costs a look at every file.
    let leaves_list = turn == Some(RemovalTurn::First) && !force;
    let removal = Removal::of_worktree(repo_path, path).await?;
    #[cfg(test)]
    WALKED_HOOK.with_borrow(|hook| hook.iter().for_each(|hook| hook()));
    // This look and the next come under the lock, whose wait can take minutes, and after that walk
    // through the folder, which can take seconds: another program can put something else here
    // meanwhile. And before git runs, since git takes a worktree off its list even when its delete
    // fails. A list that can't be read is no yes.
    let records = list_worktree_records(repo_path).await;
    let may_ask = !is_answered && !force;
    let is_unlisted = |records: &AppResult<Vec<WorktreeRecord>>| {
        let records = records.as_ref();
        !records.is_ok_and(|records| lists_live(records, path))
    };
    let mut asks_over_files = may_ask && is_unlisted(&records);
    // Only then, since git's own look for changes goes by the setting too. `lists_live` takes a live
    // twin for this path, so the fallback below deletes nothing beside one. Beside one whose folder
    // is gone it can run, over the named folder.
    let listed = records.as_ref();
    if listed.is_ok_and(|records| lists_twin(records, path)) {
        args.splice(0..0, CASE_COUNTS);
    }
    if let Some(shown) = &shown {
        refuse_another(&records, path, shown)?;
    }
    let is_asked = !force && removal.has_links();
    let check = match is_asked {
        true => check_before_removal(repo_path, path).await,
        false => Check::Unknown,
    };
    #[cfg(test)]
    CHECKED_HOOK.with_borrow(|hook| hook.iter().for_each(|hook| hook()));
    // Again, since that check can take longer than the walk. Before its answer is given: changes
    // in another worktree that came meanwhile would offer force for one the user didn't choose.
    // Either look is enough to ask: git's failed delete of a worktree that came leaves files too.
    if is_asked && !is_answered {
        let records = list_worktree_records(repo_path).await;
        asks_over_files |= is_unlisted(&records);
        if let Some(shown) = &shown {
            refuse_another(&records, path, shown)?;
        }
    }
    // Never on to the fallback below, which is for a git that ran and failed.
    if let Check::Refuses(stderr) = check {
        return Err(AppError::Git {
            code: REFUSED,
            stderr,
        });
    }
    // With its links turned into folders git can miss a change that only shows behind one. What
    // git no longer lists as live never gets an answer: the fallback below looks at that itself.
    if is_asked && check == Check::Unknown && live_worktree_is_there(repo_path, path).await {
        return Err(AppError::Command(format!(
            "Couldn't check the worktree at {path} for changes, so it wasn't removed. \
             Try again in a moment."
        )));
    }
    let git = run_git_raw(Some(repo_path), &args, WORKTREE_OP_TIMEOUT);
    let answer = match check {
        Check::Passed => {
            let mut args = args.clone();
            args.insert(args.len() - 1, "--force");
            let forced = run_git_raw(Some(repo_path), &args, WORKTREE_OP_TIMEOUT);
            let mut another = None;
            // Once more ahead of force: this check can take as long as the first.
            let again = async {
                let check = check_removal(repo_path, path).await;
                if check != Check::Passed || is_answered {
                    return check;
                }
                let records = list_worktree_records(repo_path).await;
                asks_over_files |= is_unlisted(&records);
                let refused = |shown| refuse_another(&records, path, shown).err();
                another = shown.as_ref().and_then(refused);
                match another {
                    Some(_) => Check::Unknown,
                    None => check,
                }
            };
            let answer = Box::pin(remove_checked(&removal, git, again, forced)).await;
            // Not git's words for the first try, which can offer Force.
            if let Some(refusal) = another {
                return Err(refusal);
            }
            answer
        }
        _ => removal.run(force, git).await,
    };

    // `git worktree remove` deletes the directory itself, but its recursive delete
    // mishandles Windows junctions: over a worktree with pnpm-installed deps
    // (`node_modules/*` junctioned into `.pnpm/`) git up to 2.53 fails with `failed to
    // delete '<path>': Invalid argument`, half-removed, and later ones exit 0 and leave
    // the folder. Finish it ourselves: `std::fs::remove_dir_all` deletes reparse points
    // as links (hardened since Rust 1.63). After a failure, `prune` reconciles git's
    // dangling admin entry.
    if let Err(git_err) = answer.and_then(GitOutput::exit_verdict) {
        // Two measured orderings: git's own FAILED delete still unregisters, so a live
        // registration means a policy refusal (dirty, locked, main) — surface it, since
        // the frontend reads that error to offer the forced retry. A KILLED delete
        // instead leaves the entry over a half-deleted directory, which
        // `worktree_is_registered` reports as unregistered so this fallback can finish
        // it. An unreadable registry counts as registered: never delete on a guess. And never
        // a path without a drive, which is on the repository's for git and on the app's own here.
        if worktree_is_registered(repo_path, path).await
            || leaves_rest && Path::new(path).symlink_metadata().is_ok()
            || cfg!(windows) && !Path::new(path).is_absolute()
        {
            return Err(git_err);
        }
        // Deleting a whole checkout runs for minutes on a large tree; keep it off the
        // async worker thread.
        let target = path.to_string();
        let removed = tokio::task::spawn_blocking(move || {
            let folder = Path::new(&target);
            // Another checkout can stand at the old path of a worktree that was moved or removed.
            if !is_answered && holds_checkout(folder) {
                let why = match is_bare_repository(folder) {
                    Ok(true) => "is a bare Git repository now.",
                    Ok(false) => {
                        "now holds a Git checkout that this repository doesn't list as a worktree."
                    }
                    Err(_) => "couldn't be checked for a Git repository.",
                };
                return Err(AppError::InvalidArgument(format!(
                    "Nothing was removed: {target} {why}"
                )));
            }
            let is_left_over = || left.is_some_and(|left| holds_only(folder, &left));
            if asks_over_files && !is_left_over() && holds_file(folder).unwrap_or(true) {
                return Err(AppError::Git {
                    code: REFUSED,
                    stderr: uncommitted(&target),
                });
            }
            Ok(std::fs::remove_dir_all(folder))
        });
        let removed = removed
            .await
            .map_err(|e| AppError::Command(format!("Worktree removal task failed: {e}")))?;
        match removed? {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            // Removed despite an error partway (a child vanished under us) — good enough.
            Err(_) if !std::path::Path::new(path).exists() => {}
            // Still there — usually a file locked by another process (an editor, terminal, or
            // file watcher holding a handle in `node_modules`/`target`). Surface THAT cause
            // rather than git's stale "Invalid argument", so the message is actionable.
            Err(e) => {
                if leaves_list {
                    keep_left_entries(path, start).await;
                }
                return Err(folder_not_removed(path, e).await);
            }
        }
        // Best-effort reconcile: a prune hiccup must never turn a successful removal
        // into a reported failure.
        let _ = prune_worktrees(repo_path).await;
    } else if removal.is_left() && !worktree_is_registered(repo_path, path).await {
        // git exits 0 only when it deleted all it met, so nothing here is kept on purpose.
        // Listed again = another process made a worktree there in between.
        if leaves_rest {
            return Err(AppError::Command(format!(
                "A part of the worktree is still at {path}."
            )));
        }
        if let Err(e) = removal.delete_rest().await {
            if leaves_list {
                keep_left_entries(path, start).await;
            }
            return Err(folder_not_removed(path, e).await);
        }
    }
    // The branch can only be deleted once it's no longer checked out (i.e. after
    // the worktree is gone). Best-effort: a failure here shouldn't fail removal.
    let (branch_cleanup, deleted) = match (branch, expected_tip) {
        (Some(branch), TipRead::Present(expected_tip)) => {
            delete_branch_if_unmoved(state, repo_path, branch, &expected_tip).await
        }
        (Some(_), TipRead::Unreadable) => (BranchCleanup::SparedUnreadable, None),
        _ => (BranchCleanup::NotRequested, None),
    };
    let (branch_tip, branch_kept_local, branch_upstream, branch_session) = match deleted {
        Some(d) => (Some(d.tip), Some(d.kept_local), d.upstream, d.session),
        None => (None, None, None, None),
    };
    Ok(WorktreeRemoveOutcome {
        branch_cleanup,
        branch_tip,
        branch_kept_local,
        branch_upstream,
        branch_session,
        tip_moved: None,
    })
}

/// Removes a temporary worktree of the app's own, whatever it holds, and gives git's answer. The
/// caller holds the worktree-admin domain. A locked one stays, and so does a folder that git never
/// listed.
pub(crate) async fn force_remove_worktree(repo_path: &str, path: &str) -> AppResult<GitOutput> {
    let removal = Removal::of_worktree(repo_path, path).await?;
    // Read only where a junction can make git leave the folder. A list that can't be read is no
    // yes: it would allow a delete.
    let was_listed = removal.is_left()
        && list_worktree_records(repo_path)
            .await
            .is_ok_and(|records| lists_live(&records, path));
    let args = ["worktree", "remove", "--force", path];
    let git = run_git_raw(Some(repo_path), &args, WORKTREE_OP_TIMEOUT);
    let answer = removal.run(true, git).await;
    // A delete that git failed at takes the worktree off its list too.
    let is_deleted = was_listed || answer.as_ref().is_ok_and(|out| out.code == 0);
    if is_deleted && removal.is_left() && !worktree_is_registered(repo_path, path).await {
        let _ = removal.delete_rest().await;
    }
    answer
}

/// Which of git's own unforced `git worktree remove` refusals hold for a linked
/// worktree, one axis each. `None` means that axis couldn't be read, which callers
/// treat as doubt: a refusal is certain only when some axis is `Some(true)`, or when
/// `leftover` holds files, over which the page asks before it deletes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveRefusal {
    /// The worktree's admin dir holds a `locked` file.
    pub locked: Option<bool>,
    /// What git prints after "lock reason: " ("" for a lock without one); `None` when
    /// unlocked, or when the reason couldn't be read or git's words for it named.
    pub lock_reason: Option<String>,
    /// `git status --porcelain --ignore-submodules=none` printed anything, new files
    /// included whatever the user's config says.
    pub dirty: Option<bool>,
    /// The admin dir holds a `modules` directory, or an index gitlink's checkout has a
    /// `.git` that resolves.
    pub submodules: Option<bool>,
    /// `Some` (every axis then `None`) when no worktree is left at the path, only the
    /// folder, one whose record lost its `gitdir` included; the key is absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub leftover: Option<Leftover>,
}

/// Git's exit code when it refuses a removal.
pub(crate) const REFUSED: i32 = 128;

/// Git's words for a worktree with uncommitted files, by which the page offers Force
/// (`UNCOMMITTED` in src/lib/git/worktree.ts).
fn uncommitted(path: &str) -> String {
    format!("fatal: '{path}' contains modified or untracked files, use --force to delete it")
}

/// What git's own check of an unforced removal of `path` says, by [`read_remove_refusal`]: its
/// words for the first axis that reads true in its order, as `worktreeRemoveRefusalError`
/// (src/lib/git/worktree.ts) spells them too, or for its status that failed. A lock that
/// couldn't be read is no doubt here: git refuses a locked worktree under one `--force` too.
fn check_of(path: &str, read: &AppResult<(WorktreeRemoveRefusal, Option<GitOutput>)>) -> Check {
    let Ok((read, failed_status)) = read else {
        return Check::Unknown;
    };
    if read.locked == Some(true) {
        let reason = read.lock_reason.as_deref().unwrap_or_default();
        let reason = match reason {
            "" => ";".to_string(),
            reason => format!(", lock reason: {reason}"),
        };
        return Check::Refuses(format!(
            "fatal: cannot remove a locked working tree{reason}\n\
             use 'remove -f -f' to override or unlock first"
        ));
    }
    if read.submodules == Some(true) {
        let words = "fatal: working trees containing submodules cannot be moved or removed";
        return Check::Refuses(words.to_string());
    }
    match (read.dirty, failed_status) {
        (Some(true), _) => Check::Refuses(uncommitted(path)),
        // Git ends that line with an error text of the system, which says nothing.
        (_, Some(status)) => {
            let words = format!(
                "{}\nfatal: failed to run 'git status' on '{path}', code {}",
                status.stderr, status.code
            );
            Check::Refuses(words.trim_start().to_string())
        }
        (Some(false), _) if read.submodules == Some(false) => Check::Passed,
        _ => Check::Unknown,
    }
}

/// Asks that check for a removal, with the time that git's own gets inside `worktree remove`: one
/// that gave up sooner would have a large clean worktree refused.
pub(crate) async fn check_removal(repo_path: &str, path: &str) -> Check {
    let read = read_remove_refusal(repo_path, path, WORKTREE_OP_TIMEOUT);
    check_of(path, &Box::pin(read).await)
}

/// [`check_removal`] ahead of an unforced removal over links, asked once more when no answer
/// came: a read can fail for a moment. After [`Check::Unknown`] out of here a caller removes no
/// worktree that is still live.
pub(crate) async fn check_before_removal(repo_path: &str, path: &str) -> Check {
    match check_removal(repo_path, path).await {
        Check::Unknown => check_removal(repo_path, path).await,
        answer => answer,
    }
}

/// A [`crate::git::runner::GIT_RUN_EXPIRY`] that times out the status run of the first `times`
/// checks, so that none of them gives an answer, and the count of the checks asked.
#[cfg(all(test, windows))]
pub(crate) fn unanswered_checks(
    times: usize,
) -> (
    crate::git::runner::RunExpiryHook,
    std::sync::Arc<std::sync::atomic::AtomicUsize>,
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let asked = std::sync::Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    let expiry = move |args: &[&str]| {
        let is_check = args.contains(&"status") && args.contains(&"--ignore-submodules=none");
        let is_expired = is_check && count.fetch_add(1, Ordering::SeqCst) < times;
        is_expired.then(|| Box::pin(std::future::ready(())) as crate::git::runner::RunExpiry)
    };
    (std::sync::Arc::new(expiry), asked)
}

/// Runs `unforced`, a `worktree remove` after [`Check::Passed`], with the links turned into
/// folders, so that git itself looks for changes right before it deletes. A link that is a folder
/// can be the only change it finds, or make its look fail, in words of many kinds. So after any
/// exit but 0 `check` is asked with the links back in place, and only when it passes does `forced`
/// run, whose answer then counts. A worktree that git failed to delete is no longer registered, so
/// it doesn't pass.
pub(crate) async fn remove_checked(
    removal: &Removal,
    unforced: impl Future<Output = AppResult<GitOutput>>,
    check: impl Future<Output = Check>,
    forced: impl Future<Output = AppResult<GitOutput>>,
) -> AppResult<GitOutput> {
    let first = removal.run(true, unforced).await;
    if first.as_ref().is_ok_and(|out| out.code != 0) && check.await == Check::Passed {
        return removal.run(true, forced).await;
    }
    first
}

/// What stands in a folder whose worktree git already removed: git unregisters the
/// worktree even when its delete of the folder failed, as over one a program has open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Leftover {
    /// No file at any depth; a held working directory leaves empty subfolders behind.
    Empty,
    /// A file or a link, at any depth.
    Files,
}

/// Whether `folder` is a real folder whose own `.git` leads to a Git folder that is there, or is a
/// bare repository. What can't be read counts as there. The Git folder of a worktree that git took
/// off its list is gone, or in part when that delete failed. Never for a container session's
/// folder: the agent writes its `.git`, and looking up a network path signs this computer in to its
/// server.
pub(crate) fn holds_checkout(folder: &Path) -> bool {
    use crate::git::submodule::{absent, gitfile_place, MAX_GITFILE};
    let is_link = || folder.symlink_metadata().is_ok_and(|meta| !meta.is_dir());
    if crate::git::container_worktree::is_container(folder) || is_link() {
        return false;
    }
    if is_bare_repository(folder).unwrap_or(true) {
        return true;
    }
    let dot_git = folder.join(".git");
    let text = match std::fs::metadata(&dot_git) {
        Ok(meta) if meta.is_dir() => return is_git_folder(&dot_git),
        // Reading a pipe would never end.
        Ok(meta) if !meta.is_file() => return false,
        Ok(_) => crate::hooks::read_if_regular(&dot_git, Some(MAX_GITFILE)),
        Err(e) => Err(e),
    };
    match text {
        Ok(text) => text
            .and_then(|text| gitfile_place(folder, &text))
            .is_some_and(|place| is_git_folder(&place)),
        Err(e) => !absent(&e),
    }
}

/// Whether `place` has what git asks of a Git folder: `HEAD`, and its own objects or the way to
/// the repository's. A worktree's holds a `gitdir` that names its place beside that: over a missing
/// or an empty one, as a delete that stopped halfway can leave it, git neither lists nor removes
/// the worktree.
fn is_git_folder(place: &Path) -> bool {
    let has = |name: &str| !crate::git::container_worktree::is_gone(&place.join(name));
    let names_its_place = || match recorded_path(place) {
        Ok(named) => named.is_some(),
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    };
    has("HEAD") && (has("objects") || has("commondir") && names_its_place())
}

/// The [`Leftover`] at `path`: a real folder holding no live `.git`, which git lists as
/// no worktree of `repo_path`. `None` on any doubt.
async fn removal_leftover(repo_path: &str, path: &str) -> Option<Leftover> {
    let folder = Path::new(path);
    if !std::fs::symlink_metadata(folder).ok()?.is_dir()
        // Its record speaks for a container session's folder.
        || crate::git::ops::resolve_git_admin_dir(folder).is_some_and(|admin| is_git_folder(&admin))
        || holds_checkout(folder)
        || worktree_is_registered(repo_path, path).await
    {
        return None;
    }
    Some(if holds_file(folder).ok()? {
        Leftover::Files
    } else {
        Leftover::Empty
    })
}

/// Reads [`WorktreeRemoveRefusal`] for the linked worktree at `path`, which must be a
/// worktree of the repository at `repo_path`.
#[tauri::command]
pub async fn git_worktree_remove_refusal(
    repo_path: String,
    path: String,
) -> AppResult<WorktreeRemoveRefusal> {
    worktree_remove_refusal(&repo_path, &path).await
}

/// The error that a removal of the worktree at `path`, forced or not, gives for another worktree
/// that would go with it. Lock-free and read-only.
#[tauri::command]
pub async fn git_worktree_nested_refusal(
    repo_path: String,
    path: String,
) -> AppResult<Option<AppError>> {
    refusal_of(&repo_path, &path).await
}

/// [`read_remove_refusal`], with a folder its removal left behind answered as a
/// [`Leftover`] instead of the error git gives there, or of the doubt where another worktree
/// is around it.
pub(crate) async fn worktree_remove_refusal(
    repo_path: &str,
    path: &str,
) -> AppResult<WorktreeRemoveRefusal> {
    let read = read_remove_refusal(repo_path, path, DEFAULT_TIMEOUT).await;
    let read = read.map(|(axes, _)| axes);
    let doubt = WorktreeRemoveRefusal::default();
    if read.as_ref().is_ok_and(|axes| *axes != doubt) {
        return read;
    }
    match removal_leftover(repo_path, path).await {
        Some(leftover) => Ok(WorktreeRemoveRefusal {
            leftover: Some(leftover),
            ..doubt
        }),
        None => read,
    }
}

/// The body of `git_worktree_remove_refusal`: git 2.51.1's `remove_worktree` checks
/// (builtin/worktree.c) except `validate_worktree`, whose refusal reads here as doubt.
/// Lock-free reads only (no repo lock, no prune; the runner's GIT_OPTIONAL_LOCKS=0
/// keeps status from writing the index), run one after another so the command's future
/// stays small. Errs when `path` is not inside a linked worktree, or is one of another
/// repository than `repo_path`'s: the removal would run against that repository. A
/// `path` that isn't the registered worktree itself reads doubt on every axis. `timeout` is for
/// each of the two reads that walk the index or the tree. Beside the axes: the status run that
/// exited with an error and printed nothing, over which git refuses as well.
async fn read_remove_refusal(
    repo_path: &str,
    path: &str,
    timeout: Duration,
) -> AppResult<(WorktreeRemoveRefusal, Option<GitOutput>)> {
    let dirs = read_worktree_dirs(path).await?;
    // A main worktree, or a submodule checkout: git dies on the main one too.
    if normalize_wt_path(&dirs.admin) == normalize_wt_path(&dirs.common) {
        return Err(AppError::InvalidArgument(format!(
            "not a linked worktree: {path}"
        )));
    }
    let repo_common = read_common_dir(repo_path).await?;
    if normalize_wt_path(&dirs.common) != normalize_wt_path(&repo_common) {
        return Err(AppError::InvalidArgument(format!(
            "{path} is not a worktree of {repo_path}"
        )));
    }
    let admin = Path::new(&dirs.admin);
    // git removes only the worktree `gitdir` registers, and reads both index axes there,
    // never at a per-worktree `core.worktree`. Any other `path` (a subdirectory, or a copy
    // whose `.git` names this admin dir) is doubt on every axis: git refuses it as no
    // worktree. `remove_worktree`'s fallback, comparing paths as this does
    // (`worktree_is_registered`), then refuses the copy and, unforced, a subdirectory with files.
    let wt = match registered_path(admin) {
        Some(wt) if canonical_wt_path(&wt) == canonical_wt_path(path) => wt,
        _ => return Ok((WorktreeRemoveRefusal::default(), None)),
    };
    // git's `file_exists` is an lstat; its reason read follows a symlink.
    let lock_file = admin.join("locked");
    let (locked, lock_reason) = match std::fs::symlink_metadata(&lock_file) {
        Ok(_) => (
            Some(true),
            read_lock_file(&lock_file).and_then(|raw| printed_lock_reason(&raw)),
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Some(false), None),
        Err(_) => (None, None),
    };
    // `check_clean_worktree` (builtin/worktree.c, v2.51.1) runs its status child with
    // GIT_DIR=<wt>/.git and GIT_WORK_TREE=<wt>, in <wt>, in git's own environment.
    let git_dir = format!("{wt}/.git");
    let env = [
        ("GIT_DIR", git_dir.as_str()),
        ("GIT_WORK_TREE", wt.as_str()),
    ];
    let submodules = submodules_axis(admin, &wt, &env, timeout).await;
    // The config pair, as the unforced removal passes it.
    let [flag, setting] = SHOW_UNTRACKED;
    let status = run_git_raw_env(
        Some(&wt),
        &[
            flag,
            setting,
            "status",
            "--porcelain",
            "--ignore-submodules=none",
        ],
        &env,
        timeout,
    )
    .await;
    let axes = WorktreeRemoveRefusal {
        locked,
        lock_reason,
        dirty: dirty_axis(&status),
        submodules,
        leftover: None,
    };
    let failed = status.ok().filter(|_| axes.dirty.is_none());
    Ok((axes, failed))
}

/// The longest reason git 2.51.1 prints whole: `vreportf` (usage.c) formats into a
/// 4096-byte buffer, and "fatal: ", the refusal's other 97 bytes and its newline fill
/// the rest.
const MAX_PRINTED_LOCK_REASON: usize = 3991;

/// The longest `locked` file the reason read takes: the longest printed reason plus
/// the newline `worktree lock --reason` appends.
const MAX_LOCK_FILE: u64 = MAX_PRINTED_LOCK_REASON as u64 + 1;

/// The `locked` file's bytes, or `None` (doubt) unless the opened handle is a regular
/// file of at most [`MAX_LOCK_FILE`] bytes; the read stops one byte past it. Unix opens
/// with `O_NONBLOCK`, because a FIFO's open otherwise waits for a writer (it doesn't
/// change regular-file reads).
fn read_lock_file(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flags: libc::c_int = libc::O_NONBLOCK;
        options.custom_flags(flags);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_LOCK_FILE {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_LOCK_FILE + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_LOCK_FILE).then_some(bytes)
}

/// What git 2.51.1's refusal prints after "lock reason: " for a `locked` file holding
/// `raw`: `worktree_lock_reason` trims space, tab, CR and LF from both ends and the
/// message stops at a NUL; `vreportf` prints every other control byte but tab and LF
/// as `?`. `None` when git would cut the message, or the bytes aren't UTF-8.
fn printed_lock_reason(raw: &[u8]) -> Option<String> {
    let is_space = |b: &u8| matches!(b, b' ' | b'\t' | b'\n' | b'\r');
    let start = raw.iter().position(|b| !is_space(b)).unwrap_or(raw.len());
    let end = raw
        .iter()
        .rposition(|b| !is_space(b))
        .map_or(start, |i| i + 1);
    let reason = raw[start..end]
        .split(|b| *b == 0)
        .next()
        .unwrap_or_default();
    if reason.len() > MAX_PRINTED_LOCK_REASON {
        return None;
    }
    let printed = reason
        .iter()
        .map(|&b| match b {
            b'\t' | b'\n' => b,
            0..=0x1f | 0x7f => b'?',
            _ => b,
        })
        .collect();
    String::from_utf8(printed).ok()
}

/// A worktree's own admin dir and its repository's common dir, absolute.
#[derive(Debug, PartialEq, Eq)]
struct WorktreeDirs {
    admin: String,
    common: String,
}

/// [`WorktreeDirs`] from one `rev-parse` in `path`.
async fn read_worktree_dirs(path: &str) -> AppResult<WorktreeDirs> {
    let out = run_git(
        Some(path),
        &[
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    std::str::from_utf8(&out.stdout)
        .ok()
        .and_then(parse_worktree_dirs)
        .ok_or_else(|| {
            AppError::InvalidArgument(format!("couldn't read the worktree's git folders: {path}"))
        })
}

/// The absolute common dir of the repository at `repo_path`.
async fn read_common_dir(repo_path: &str) -> AppResult<String> {
    let out = run_git(
        Some(repo_path),
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    std::str::from_utf8(&out.stdout)
        .ok()
        .and_then(|text| match parse_git_lines(text).as_slice() {
            [common] if !common.is_empty() => Some(common.to_string()),
            _ => None,
        })
        .ok_or_else(|| {
            AppError::InvalidArgument(format!(
                "couldn't read the repository's git folder: {repo_path}"
            ))
        })
}

/// `rev-parse` output split into lines, line endings only trimmed: a trailing space
/// can be part of a folder name.
fn parse_git_lines(text: &str) -> Vec<&str> {
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// [`read_worktree_dirs`]'s two lines, in argument order; an empty, missing or extra
/// line is `None` (git prints a path's newline unescaped).
fn parse_worktree_dirs(text: &str) -> Option<WorktreeDirs> {
    match parse_git_lines(text).as_slice() {
        [admin, common] if !admin.is_empty() && !common.is_empty() => Some(WorktreeDirs {
            admin: admin.to_string(),
            common: common.to_string(),
        }),
        _ => None,
    }
}

/// The worktree path git records for a linked worktree (the one it removes), read from
/// `<admin>/gitdir` the way `get_linked_worktree` (worktree.c, v2.51.1) does: trailing
/// whitespace trimmed, one `/.git` suffix stripped, a relative path resolved against the
/// admin dir. `None` when the opened handle isn't a regular file (a FIFO among them, which
/// git can block on) or can't be read, names nothing, or names a relative path that
/// doesn't resolve to an existing one (git, which resolves it forgivingly, may still list
/// that worktree). Unix opens with `O_NONBLOCK`, as [`read_lock_file`] does: no git
/// timeout covers this read, and a FIFO's open otherwise waits for a writer.
pub(crate) fn registered_path(admin: &Path) -> Option<String> {
    let recorded = String::from_utf8(recorded_path(admin).ok()??).ok()?;
    if git_path_is_absolute(&recorded) {
        return Some(recorded);
    }
    let joined = format!("{}/{recorded}", admin.to_string_lossy());
    let resolved = dunce::canonicalize(joined).ok()?;
    Some(strip_verbatim(&resolved.to_string_lossy()))
}

/// [`registered_path`]'s read: the path as it stands in the record, in bytes, which can be relative
/// to `admin`. None when the record isn't a regular file, or names nothing.
pub(crate) fn recorded_path(admin: &Path) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flags: libc::c_int = libc::O_NONBLOCK;
        options.custom_flags(flags);
    }
    let mut file = options.open(admin.join("gitdir"))?;
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut text = Vec::new();
    file.read_to_end(&mut text)?;
    Ok(registered_path_text(&text).map(<[u8]>::to_vec))
}

/// [`registered_path`]'s text step: `strbuf_rtrim` (git's `isspace`: space, tab,
/// LF, CR) then `strbuf_strip_suffix("/.git")`. `None` when nothing is left.
fn registered_path_text(text: &[u8]) -> Option<&[u8]> {
    let last = |b: &u8| !matches!(b, b' ' | b'\t' | b'\n' | b'\r');
    let trimmed = &text[..=text.iter().rposition(last)?];
    let path = trimmed.strip_suffix(b"/.git").unwrap_or(trimmed);
    (!path.is_empty()).then_some(path)
}

/// git's `is_absolute_path`: a leading separator, or on Windows a drive letter and colon.
fn git_path_is_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    let dos_drive =
        cfg!(windows) && bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    path.starts_with('/') || (cfg!(windows) && path.starts_with('\\')) || dos_drive
}

/// The dirty axis from git's own status argv. git's check refuses on the first byte
/// its child prints, before it reads the exit status, so any output is a refusal
/// whatever the exit; silence is clean only from a run that exited 0.
fn dirty_axis(out: &AppResult<GitOutput>) -> Option<bool> {
    match out {
        Ok(out) if !out.stdout.is_empty() => Some(true),
        Ok(out) if out.code == 0 => Some(false),
        _ => None,
    }
}

/// git's `validate_no_submodules`: a `modules` directory under the admin dir, else an
/// index gitlink whose checkout's `.git` resolves (`is_submodule_populated_gently`).
/// Only a resolved `.git` establishes this refusal; one that is there but resolves
/// nothing is doubt, never `Some(false)`, since this read can't tell what git's later
/// checks make of it. `wt` is the registered worktree and `env` the status child's; the
/// listing adds GIT_INDEX_FILE, since git reads `<admin>/index` whatever the environment
/// names.
async fn submodules_axis(
    admin: &Path,
    wt: &str,
    env: &[(&str, &str)],
    timeout: Duration,
) -> Option<bool> {
    let mut doubt = false;
    // `metadata` follows links, as git's `is_directory` does.
    match std::fs::metadata(admin.join("modules")) {
        Ok(meta) if meta.is_dir() => return Some(true),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => doubt = true,
    }
    let index = admin.join("index").to_string_lossy().into_owned();
    let mut list_env = env.to_vec();
    list_env.push(("GIT_INDEX_FILE", index.as_str()));
    let listed = run_git_raw_env(Some(wt), &["ls-files", "--stage", "-z"], &list_env, timeout)
        .await
        .ok()
        .filter(|out| out.code == 0)?;
    for name in gitlink_names(&listed.stdout)? {
        // A name with no `&str` spelling can't be probed through the runner.
        let Ok(name) = std::str::from_utf8(name) else {
            doubt = true;
            continue;
        };
        let folder = format!("{wt}/{name}");
        match std::fs::symlink_metadata(Path::new(&folder).join(".git")) {
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                continue
            }
            Err(_) => {
                doubt = true;
                continue;
            }
        }
        if gitlink_checkout_resolves(&folder).await {
            return Some(true);
        }
        doubt = true;
    }
    (!doubt).then_some(false)
}

/// The gitlink names in `ls-files --stage -z` output (mode `160000`, any stage; a
/// conflicted gitlink's stages collapse to one name). `None` for a record that isn't
/// `<meta>\t<name>`.
pub(crate) fn gitlink_names(listing: &[u8]) -> Option<Vec<&[u8]>> {
    let mut names: Vec<&[u8]> = Vec::new();
    for record in listing.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let tab = record.iter().position(|&b| b == b'\t')?;
        let (meta, name) = (&record[..tab], &record[tab + 1..]);
        if meta.starts_with(b"160000 ") && names.last() != Some(&name) {
            names.push(name);
        }
    }
    Some(names)
}

/// Whether the gitlink checkout at `folder` has a `.git` that resolves to a git dir.
/// The ceiling at the folder's parent keeps discovery from walking up to a repository
/// above it, which leaves `.git`'s own answer plus the folder itself read as a git
/// dir, and comparing the printed dir with the folder excludes the latter.
async fn gitlink_checkout_resolves(folder: &str) -> bool {
    let ceiling = Path::new(folder)
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default();
    let env = [("GIT_CEILING_DIRECTORIES", ceiling.as_str())];
    let args = ["rev-parse", "--absolute-git-dir"];
    match run_git_raw_env(Some(folder), &args, &env, DEFAULT_TIMEOUT).await {
        Ok(out) if out.code == 0 => {
            let Ok(text) = std::str::from_utf8(&out.stdout) else {
                return false;
            };
            let dir = text.strip_suffix('\n').unwrap_or(text);
            let dir = dir.strip_suffix('\r').unwrap_or(dir);
            !dir.is_empty()
                && !dir.contains('\n')
                && normalize_wt_path(dir) != normalize_wt_path(folder)
        }
        _ => false,
    }
}

/// What [`delete_branch_if_unmoved`] removed: the tip it deleted at, with the Keep local
/// mark, the upstream and the agent session the delete read under its lock.
#[derive(Debug, PartialEq, Eq)]
struct DeletedBranch {
    tip: String,
    kept_local: bool,
    upstream: Option<String>,
    session: Option<String>,
}

/// A branch-tip read that keeps "gone" apart from "couldn't tell".
#[derive(Debug, PartialEq, Eq)]
enum TipRead {
    Present(String),
    /// A run that listed no ref of exactly this name: a case variant and git's
    /// ref-search fallback read as absent too.
    Absent,
    /// An invalid name, a failed spawn, or any other git failure.
    Unreadable,
}

/// The commit `refs/heads/<branch>` points at, by the delete's own exact read. The name
/// is IPC-supplied and validated there, so an invalid name skips the whole delete
/// rather than reaching the `update-ref` argv downstream.
async fn read_branch_tip(repo_path: &str, branch: &str) -> TipRead {
    match crate::git::branches::exact_branch_tip(repo_path, branch).await {
        Ok(Some(tip)) => TipRead::Present(tip),
        Ok(None) => TipRead::Absent,
        Err(_) => TipRead::Unreadable,
    }
}

/// [`read_branch_tip`] collapsed to the tip alone; `None` for gone or unreadable.
#[cfg(test)]
async fn validated_branch_tip(repo_path: &str, branch: &str) -> Option<String> {
    match read_branch_tip(repo_path, branch).await {
        TipRead::Present(tip) => Some(tip),
        _ => None,
    }
}

/// Deletes `branch` ONLY IF its tip is still `expected_tip` (git's compare-and-delete),
/// so a commit that landed on it since is never discarded; what it removed rides
/// beside `Deleted`, and only there. Never an error: a refusal must not turn a completed
/// removal into a reported failure, so the outcome reports what happened to the branch
/// instead.
async fn delete_branch_if_unmoved(
    state: &AppState,
    repo_path: &str,
    branch: &str,
    expected_tip: &str,
) -> (BranchCleanup, Option<DeletedBranch>) {
    match delete_branch_ref_at(state, repo_path, branch, expected_tip).await {
        Ok(RefDeleteAt::Deleted {
            kept_local,
            upstream,
            session,
        }) => (
            BranchCleanup::Deleted,
            Some(DeletedBranch {
                tip: expected_tip.to_string(),
                kept_local,
                upstream,
                session,
            }),
        ),
        Ok(RefDeleteAt::Moved { actual: Some(_) }) => (BranchCleanup::SparedMoved, None),
        Ok(RefDeleteAt::Moved { actual: None }) => (BranchCleanup::NotRequested, None),
        // One of the delete's guards refused (checked out elsewhere, mid-rebase or
        // mid-update) or git failed.
        Err(_) => (BranchCleanup::SparedUnreadable, None),
    }
}

/// Deletes the branch of a session whose folder stays, by the rules of a removal: never one
/// that a worktree has checked out.
pub(crate) async fn delete_session_branch(
    state: &AppState,
    repo_path: &str,
    branch: &str,
) -> BranchCleanup {
    match read_branch_tip(repo_path, branch).await {
        TipRead::Present(tip) => {
            let deleted = delete_branch_if_unmoved(state, repo_path, branch, &tip).await;
            deleted.0
        }
        TipRead::Absent => BranchCleanup::NotRequested,
        TipRead::Unreadable => BranchCleanup::SparedUnreadable,
    }
}

/// Prunes stale worktree admin entries (a worktree whose directory was deleted
/// out from under git, e.g. by an app crash). Never at an opening or by itself: it
/// forgets every unlocked worktree whose folder is away, one on an unplugged drive too.
#[tauri::command]
pub async fn git_worktree_prune(state: State<'_, AppState>, repo_path: String) -> AppResult<()> {
    prune_worktrees_locked(&state, &repo_path).await
}

/// The operation that stands half way in a folder on the branch `on`, which git lets nobody
/// switch away from. A rebase first: its steps leave the other marks too. `git am` leaves those
/// of a rebase, on the branch.
pub(crate) fn unfinished_operation(worktree_path: &str, on: Option<&str>) -> Option<&'static str> {
    let git_folder = crate::git::ops::resolve_git_admin_dir(Path::new(worktree_path))?;
    let state = crate::git::ops::op_state_at(&git_folder);
    [
        (state.rebasing && on.is_none(), "rebase"),
        (state.merging, "merge"),
        (state.cherry_picking, "cherry-pick"),
        (state.reverting, "revert"),
    ]
    .into_iter()
    .find_map(|(stands, name)| stands.then_some(name))
}

/// Refuses to keep a session whose folder isn't on the session's own branch: only what that
/// one holds is kept. `retry` = what to do once it is there again, such as "keep it".
pub(crate) async fn refuse_off_session_branch(
    worktree_path: &str,
    branch: &str,
    retry: &str,
) -> AppResult<()> {
    let on = crate::git::branches::current_branch_name(worktree_path).await?;
    if on.as_deref() == Some(branch) {
        return Ok(());
    }
    let way_out = match unfinished_operation(worktree_path, on.as_deref()) {
        Some(operation) => {
            format!("It is in the middle of a {operation}: finish or cancel that first")
        }
        None => "Switch it back".into(),
    };
    let on = on.map_or("no branch".to_string(), |on| format!("the branch {on}"));
    Err(AppError::Command(format!(
        "This session's folder is on {on}, not on {branch}. {way_out}, then {retry}."
    )))
}

/// The ref of this name that only the session `session` has. It goes with the session.
pub(crate) fn hidden_ref(session: &str, name: &str) -> AppResult<String> {
    crate::sessions::validate_id(session)?;
    Ok(format!("refs/gitdesktop/checkpoints/{session}/{name}"))
}

/// The hidden refs a join sets before it moves the branch, so that whoever finds it cut off can
/// tell: the branch's old tip, and the commit the new one stands on.
fn joining_refs(session: &str) -> AppResult<[String; 2]> {
    Ok([
        hidden_ref(session, "joining")?,
        hidden_ref(session, "joining-from")?,
    ])
}

/// Several changes of refs that are GitDesktop's own business, all or none. No hook hears of them.
pub(crate) async fn change_hidden_refs(checkout: &str, changes: &str) -> AppResult<()> {
    let args = ["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"];
    let out = run_git_raw_input(Some(checkout), &args, Some(changes), DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => Ok(()),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// Deletes what a join of the session's commits left to tell that it was cut off. `head` = the
/// branch's last commit now. See [`end_of_join`].
pub(crate) async fn forget_cut_off_squash(
    checkout: &str,
    session: &str,
    head: &str,
) -> AppResult<()> {
    match end_of_join(checkout, session, head).await?.as_str() {
        "" => Ok(()),
        changes => change_hidden_refs(checkout, changes).await,
    }
}

/// The changes of hidden refs that end a join, for one transaction; none when there is nothing to
/// end. The branch's old tip stays under a ref of its own unless `head` is that commit: an earlier
/// turn can be gone back to then, and somebody else's commit that reads like the join's takes
/// nothing of the session away.
pub(crate) async fn end_of_join(checkout: &str, session: &str, head: &str) -> AppResult<String> {
    let [tip_ref, from_ref] = joining_refs(session)?;
    let [tip, from] = cut_off_at(checkout, session).await?;
    let mut changes = String::new();
    if let Some(tip) = tip {
        changes += &end_of_note(session, &tip_ref, &tip, "joined", tip == head)?;
    }
    if let Some(from) = from {
        changes += &format!("delete {from_ref} {from}\n");
    }
    Ok(changes)
}

/// The changes that end the hidden ref `noted`, which has `tip`, a commit of the session's. That
/// one stays under a ref of its own, `<kind>-<commit>`, unless the session's branch has it
/// (`is_held`).
pub(crate) fn end_of_note(
    session: &str,
    noted: &str,
    tip: &str,
    kind: &str,
    is_held: bool,
) -> AppResult<String> {
    let mut changes = String::new();
    if !is_held {
        let short: String = tip.chars().take(12).collect();
        let stays = hidden_ref(session, &format!("{kind}-{short}"))?;
        changes += &format!("update {stays} {tip}\n");
    }
    changes += &format!("delete {noted} {tip}\n");
    Ok(changes)
}

/// What the hidden refs of a join hold: the branch's old tip, and the commit the new one stands
/// on. `None` = that ref isn't there.
async fn cut_off_at(checkout: &str, session: &str) -> AppResult<[Option<String>; 2]> {
    let names = joining_refs(session)?;
    let args = [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        &names[0],
        &names[1],
    ];
    let listed = run_git(Some(checkout), &args, DEFAULT_TIMEOUT).await?;
    let listed = listed.stdout_lossy();
    Ok(names.map(|name| {
        let mut lines = listed.lines().filter_map(|line| line.split_once(' '));
        lines.find_map(|(at, id)| (at == name).then(|| id.to_string()))
    }))
}

/// What a join that was cut off left to tell of it: the branch's old tip, and the commit that it
/// began at. Only a look.
pub(crate) async fn cut_off_squash(
    checkout: &str,
    session: &str,
) -> AppResult<Option<(String, String)>> {
    let [tip, from] = cut_off_at(checkout, session).await?;
    Ok(tip.zip(from))
}

/// What [`worktree_squash`] made of a session's commits, each with the branch's tip.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Squashed {
    Made(String),
    /// There is one commit, it has these words already, and nothing else is staged.
    Same(String),
}

/// What a join makes of a session's commits.
#[derive(Debug, Clone)]
pub(crate) struct OneCommit {
    pub(crate) message: String,
    /// The commits it was asked for.
    pub(crate) of: JoinOf,
}

/// Makes one commit of those of a session's that nobody else has ([`join_facts`]), as `one`
/// says, and leaves the branch where it was when that fails. Refuses off `branch`, when that is
/// named, and over other commits than it was asked for ([`refuse_changed`]). `noted` gets the new
/// commit before the hold ends, so that no turn is measured from an old one; when it fails, the
/// commit stays.
///
/// No lock covers the agent's own git in a turn its CLI began by itself: a commit it makes
/// between the reset and the commit here can end up off the branch. Its files don't get lost.
pub(crate) async fn worktree_squash<F, Fut>(
    state: &AppState,
    worktree_path: &str,
    branch: Option<&str>,
    session: &str,
    base: &str,
    one: &OneCommit,
    noted: F,
) -> AppResult<Squashed>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = AppResult<()>>,
{
    // One hold across the check → soft-reset → commit → way back: between the reset and the
    // commit the branch sits rewound with every turn's changes staged, so a concurrent commit
    // or discard there either loses the session's work or folds foreign changes into the
    // squash. Lock-free runners only while held (see `run_git_mutating`).
    // Unbounded: Keep waits for work that runs rather than fail.
    let domain = state.working_tree_lock(worktree_path).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "a session squash").await;
    // A push or a fetch in between would give these commits to somebody, or show that they are
    // there already.
    let network = state.network_lock(worktree_path).await;
    let _network = acquire_repo_lock_unbounded(&network, "a session squash").await;

    let on = match branch {
        Some(branch) => {
            refuse_off_session_branch(worktree_path, branch, "keep it").await?;
            Some(branch.to_string())
        }
        None => crate::git::branches::current_branch_name(worktree_path).await?,
    };
    let facts = join_facts(&SessionAt {
        repo_path: worktree_path,
        path: worktree_path,
        folder: Some(worktree_path),
        branch: on.as_deref().unwrap_or_default(),
        base,
        session,
    })
    .await;
    if let Some(why) = facts.why_not {
        return Err(why.refusal());
    }
    // Under both locks, whose waits have no bound: a commit or a fetch can come meanwhile. And before
    // any answer, since the first turn's commit can have the words of a join of them all.
    let staged = refuse_changed(worktree_path, &facts, &one.of).await?;
    let (tip, from, message) = (&facts.tip, &facts.from, one.message.as_str());
    if facts.count == 1 && staged.is_none() && has_message(worktree_path, tip, message).await? {
        return Ok(Squashed::Same(facts.tip));
    }
    let [old_tip, stands_on] = joining_refs(session)?;
    let noting = format!("update {old_tip} {tip}\nupdate {stands_on} {from}\n");
    change_hidden_refs(worktree_path, &noting).await?;
    let squashed = async {
        let reset = ["reset", "--soft", from];
        run_git(Some(worktree_path), &reset, DEFAULT_TIMEOUT).await?;
        // The words are the user's, whatever their config strips, a line with a `#` say.
        let as_written = ["-c", "commit.cleanup=whitespace"];
        // Raw: a commit that refuses writes its whole report to stdout and leaves stderr empty
        // (measured, git 2.51.1).
        let commit = [&as_written[..], &["commit", "-m", message]].concat();
        let landing = ExpectedLanding::before(worktree_path, LandedAs::Message(message)).await;
        let run = run_git_raw(Some(worktree_path), &commit, WORKTREE_OP_TIMEOUT).await;
        let (commit, landed) = or_landed(run, worktree_path, landing.as_ref()).await?;
        if commit.code != 0 {
            return Err(AppError::Git {
                code: commit.code,
                stderr: commit.full_failure_text(),
            });
        }
        // No read may fail after the proof: the way back would undo a commit that landed.
        if let Some(landed) = landed {
            return Ok(landed);
        }
        let head = ["rev-parse", "HEAD"];
        let made = run_git(Some(worktree_path), &head, DEFAULT_TIMEOUT).await?;
        Ok(made.stdout_lossy().trim().to_string())
    };
    let error = match squashed.await {
        Ok(made) => {
            noted(made.clone()).await?;
            // One that stays says nothing any more: the next undo finds this commit noted.
            let _ = forget_cut_off_squash(worktree_path, session, &made).await;
            return Ok(Squashed::Made(made));
        }
        Err(e) => e,
    };
    // A soft reset needs neither the index nor the files, so what a killed commit left there
    // doesn't stop it.
    let back = ["reset", "--soft", tip];
    let Err(back) = run_git(Some(worktree_path), &back, DEFAULT_TIMEOUT).await else {
        let _ = forget_cut_off_squash(worktree_path, session, tip).await;
        return Err(error);
    };
    let left = format!(
        "The branch couldn't be put back either: {back}\nIts commits are safe, but no longer on it. To put it back, run this in {worktree_path}: git reset --soft {tip}"
    );
    Err(match error {
        AppError::Git { code, stderr } => AppError::Git {
            code,
            stderr: format!("{stderr}\n{left}"),
        },
        other => AppError::Command(format!("{other}\n{left}")),
    })
}

/// [`worktree_squash`] as somebody asks for it who looked right before.
#[cfg(test)]
pub(crate) async fn squash_as_it_is<F, Fut>(
    state: &AppState,
    worktree_path: &str,
    branch: Option<&str>,
    session: &str,
    base: &str,
    message: &str,
    noted: F,
) -> AppResult<Squashed>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = AppResult<()>>,
{
    let on = crate::git::branches::current_branch_name(worktree_path).await;
    let on = on.ok().flatten();
    let facts = join_facts(&SessionAt {
        repo_path: worktree_path,
        path: worktree_path,
        folder: Some(worktree_path),
        branch: on.as_deref().unwrap_or_default(),
        base,
        session,
    })
    .await;
    let JoinFacts { tip, from, .. } = facts;
    let staged = staged_beyond(worktree_path, &tip).await.unwrap_or(None);
    let one = OneCommit {
        message: message.to_string(),
        of: JoinOf { tip, from, staged },
    };
    worktree_squash(state, worktree_path, branch, session, base, &one, noted).await
}

/// Refuses a join of other commits than `of`, and one that would take along anything else than was
/// staged then. Nothing has changed by then. Nothing staged any more is no reason. Gives the id of
/// what is staged ([`staged_beyond`]).
///
/// Our locks don't bind a terminal: what it stages between this look and the commit goes along.
async fn refuse_changed(
    worktree_path: &str,
    facts: &JoinFacts,
    of: &JoinOf,
) -> AppResult<Option<String>> {
    if facts.tip == of.tip && facts.from == of.from {
        let staged = staged_beyond(worktree_path, &facts.tip).await?;
        if staged.is_none() || staged == of.staged {
            return Ok(staged);
        }
    }
    Err(AppError::AgentSession {
        code: AgentSessionRefusal::ChangedSince,
        message: "This session's work changed since you opened this. Look at it, then try again."
            .into(),
    })
}

/// An id of what is staged beyond `commit`: of the names, modes and contents there. `None` = nothing.
/// It writes nothing, which `write-tree` would.
pub(crate) async fn staged_beyond(worktree_path: &str, commit: &str) -> AppResult<Option<String>> {
    // Full object ids, whatever `core.abbrev` says (measured, git 2.51.1).
    let args = [
        "diff-index",
        "--cached",
        "--raw",
        "-z",
        "--no-renames",
        "--ignore-submodules=none",
        commit,
        "--",
    ];
    let listed = run_git(Some(worktree_path), &args, DEFAULT_TIMEOUT).await?;
    if listed.stdout.is_empty() {
        return Ok(None);
    }
    let hash = Sha256::digest(&listed.stdout);
    Ok(Some(hash.iter().map(|b| format!("{b:02x}")).collect()))
}

/// Whether the index holds exactly the files of `commit`.
pub(crate) async fn is_staged(worktree_path: &str, commit: &str) -> AppResult<bool> {
    let args = [
        "diff-index",
        "--cached",
        "--quiet",
        "--ignore-submodules=none",
        commit,
        "--",
    ];
    let out = run_git_raw(Some(worktree_path), &args, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 | 1 => Ok(out.code == 0),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// What was left of a join that was cut off.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CutOff {
    Nothing,
    /// The branch is at its old tip again.
    PutBack,
    /// Its commit is there, but the session's log doesn't know it. What tells so stays until
    /// [`forget_cut_off_squash`], or the next undo, finds it noted.
    Landed(String),
    /// The branch is still where the join began, since another folder has it open, or it is gone.
    /// What leads to its commits is there.
    Left,
}

/// Undoes a join of the session's commits that was cut off between its reset and its commit, by
/// what the join noted before it began. Whatever was staged since stays staged. `logged_head` = the
/// last commit the session's log knows, `retry`: see [`refuse_off_session_branch`].
pub(crate) async fn undo_cut_off_squash(
    state: &AppState,
    worktree_path: &str,
    branch: &str,
    session: &str,
    logged_head: &str,
    retry: &str,
) -> AppResult<CutOff> {
    let domain = state.working_tree_lock(worktree_path).await;
    let _guard = acquire_repo_lock_unbounded(&domain, "a session squash").await;
    undo_cut_off_squash_held(worktree_path, branch, session, logged_head, retry).await
}

/// [`undo_cut_off_squash`] for a caller that holds the folder's working-tree lock.
pub(crate) async fn undo_cut_off_squash_held(
    worktree_path: &str,
    branch: &str,
    session: &str,
    logged_head: &str,
    retry: &str,
) -> AppResult<CutOff> {
    // On another branch a reset would move that one.
    refuse_off_session_branch(worktree_path, branch, retry).await?;
    let Some([tip, from]) = noted_join(worktree_path, session).await? else {
        return Ok(CutOff::Nothing);
    };
    // An error where it names no commit: the hidden refs are all that is left of the work then.
    let head = run_git(Some(worktree_path), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    let head = head.stdout_lossy().trim().to_string();
    if head != from {
        return came_past(worktree_path, session, [tip, from], head, logged_head).await;
    }
    let changed = names_that_differ(worktree_path, &[&from, &tip], &[]).await?;
    let staged = names_that_differ(worktree_path, &["--cached", &from], &[]).await?;
    if !changed.is_empty() && changed.is_disjoint(&staged) {
        // No join begins with an index like that: the folder was made anew here, or only the index
        // was emptied and the files never left.
        refuse_staged_in_the_way(worktree_path, &from, &changed, retry).await?;
        bring_files(worktree_path, &from, &tip, retry).await?;
        // That can take minutes, and a terminal can switch the folder meanwhile.
        refuse_off_session_branch(worktree_path, branch, retry).await?;
    }
    let back = ["reset", "--soft", &tip];
    run_git(Some(worktree_path), &back, DEFAULT_TIMEOUT).await?;
    forget_cut_off_squash(worktree_path, session, &tip).await?;
    Ok(CutOff::PutBack)
}

/// Refuses where a file staged since `from` stands in the place of one in `changed`: git deletes it
/// without a word, one that only `add -N` named too (measured, git 2.51.1).
async fn refuse_staged_in_the_way(
    worktree_path: &str,
    from: &str,
    changed: &HashSet<String>,
    retry: &str,
) -> AppResult<()> {
    let listed = ["--cached", "--ita-visible-in-index", from];
    let staged = names_that_differ(worktree_path, &listed, &[]).await?;
    let folds_case = repo_ignorecase(worktree_path).await;
    match in_the_place_of(&staged, changed, folds_case).as_slice() {
        [] => Ok(()),
        names => {
            let are_own = names.iter().all(|name| changed.contains(name));
            let why = staged_in_the_way(names, are_own, retry);
            Err(AppError::Command(why))
        }
    }
}

/// The names in `staged` that are in `changed` too, or a folder of one there, or the other way round.
/// Where git takes letter cases for the same (`folds_case`, of ASCII letters, as git's index does)
/// also in other letters. Nothing that is really staged has a name of `changed` here, so one that
/// has is what `add -N` or `reset -N` left, and git goes on over none of those.
fn in_the_place_of(
    staged: &HashSet<String>,
    changed: &HashSet<String>,
    folds_case: bool,
) -> Vec<String> {
    fn folders(name: &str) -> impl Iterator<Item = &str> {
        name.match_indices('/').map(|(at, _)| &name[..at])
    }
    let read = |name: &String| match folds_case {
        true => name.to_ascii_lowercase(),
        false => name.clone(),
    };
    let places: HashSet<String> = changed.iter().map(read).collect();
    let above: HashSet<&str> = places.iter().flat_map(|name| folders(name)).collect();
    let stands = |name: &&String| {
        let place = read(name);
        above.contains(&*place)
            || places.contains(&place)
            || folders(&place).any(|folder| places.contains(folder))
    };
    let mut found: Vec<String> = staged.iter().filter(stands).cloned().collect();
    found.sort_unstable();
    found
}

/// Both steps: a file that left the folder is still staged, and git drops that as well. Where
/// `are_own`, the names of the session's own files, the folder can have all of them: without the
/// entries the undo goes on, and would stop over the rest once some are moved out.
fn staged_in_the_way(names: &[String], are_own: bool, retry: &str) -> String {
    let (are, them) = match names.len() {
        1 => ("is", "it"),
        _ => ("are", "them"),
    };
    let and_move = match are_own {
        true => String::new(),
        false => format!(" and move {them} out of the folder"),
    };
    format!(
        "{} in this session's folder {are} in the way of files from its last commit. Unstage {them}{and_move}, then {retry}.",
        name_paths(names)
    )
}

/// The files that `git diff` lists with `args`, a rename as both of its names.
async fn names_that_differ(
    worktree_path: &str,
    args: &[&str],
    env: &[(&str, &str)],
) -> AppResult<HashSet<String>> {
    let names = [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--no-relative",
        "--ignore-submodules=none",
    ];
    let args = [&names[..], args, &["--"]].concat();
    let out = run_git_raw_env(Some(worktree_path), &args, env, WORKTREE_OP_TIMEOUT).await?;
    let listed = out.exit_verdict()?.stdout_lossy();
    let names = listed.split('\0').filter(|name| !name.is_empty());
    Ok(names.map(String::from).collect())
}

/// Moves the index and the files of a folder from `from` to `tip`, and not the branch. Where it has
/// all the files of `tip` already, only the index moves. Cut off after this, the next undo finds the
/// index of a join that was. `retry`: see [`refuse_off_session_branch`].
///
/// A `read-tree -m` of both commits keeps what else is staged and what the user hid from git there
/// (measured, git 2.51.1).
async fn bring_files(worktree_path: &str, from: &str, tip: &str, retry: &str) -> AppResult<()> {
    let ignored = ignored_files_in_the_way(worktree_path, tip, DEFAULT_TIMEOUT).await;
    let mut ignored =
        ignored.map_err(|e| check_failed("Putting this session's commits back", e))?;
    let mut has_all = false;
    if !ignored.is_empty() {
        let there = There::look(worktree_path, from, tip).await?;
        has_all = there.is_all;
        // Git writes over these without a word.
        ignored.retain(|name| !there.same.contains(name));
        if !has_all && !ignored.is_empty() {
            return Err(AppError::Command(format!(
                "Git ignores {} in this session's folder, and its last commit has another version. Move yours out of the folder, then {retry}.",
                name_paths(&ignored)
            )));
        }
    }
    if !has_all {
        let moved = async {
            let files = Writes::Move {
                to: tip,
                recurses: true,
            };
            junction_guard::refuse_elsewhere(worktree_path, "Keep", &[files]).await?;
            // It refuses over an edit in a file that differs.
            let both = ["read-tree", "-m", "-u", from, tip];
            run_git(Some(worktree_path), &both, WORKTREE_OP_TIMEOUT).await
        };
        let Err(refused) = moved.await else {
            return Ok(());
        };
        // Also where there is nothing to move.
        let there = There::look(worktree_path, from, tip).await;
        if !there.is_ok_and(|there| there.is_all) {
            return Err(refused);
        }
    }
    // With `-i` no file is looked at.
    let index = ["read-tree", "-i", "-m", from, tip];
    run_git(Some(worktree_path), &index, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// What a folder has of the files that differ between two commits, as git reads them and whatever
/// the index says.
struct There {
    /// Those it has as the second commit does.
    same: HashSet<String>,
    /// That is all of them, and what the second one lacks isn't there.
    is_all: bool,
}

impl There {
    async fn look(worktree_path: &str, from: &str, tip: &str) -> AppResult<Self> {
        let dir = off_thread(tempfile::tempdir).await?;
        let looked = Self::look_by(&dir.path().join("index"), worktree_path, from, tip).await;
        let dropped = move || {
            drop(dir);
            Ok(())
        };
        let _ = off_thread(dropped).await;
        looked
    }

    /// Compares through an index of its own, `index`.
    async fn look_by(index: &Path, worktree_path: &str, from: &str, tip: &str) -> AppResult<Self> {
        let index = index.to_string_lossy();
        let env = [("GIT_INDEX_FILE", &*index)];
        let named = async |args: &[&str]| names_that_differ(worktree_path, args, &env).await;
        let fill = ["read-tree", tip];
        let filled = run_git_raw_env(Some(worktree_path), &fill, &env, WORKTREE_OP_TIMEOUT).await?;
        filled.exit_verdict()?;
        let (edited, mut moved) = (named(&[]).await?, named(&[from, tip]).await?);
        let deleted = named(&["--diff-filter=D", from, tip]).await?;
        let has_edit = !edited.is_disjoint(&moved);
        moved.retain(|name| !edited.contains(name) && !deleted.contains(name));
        let folder = worktree_path.to_string();
        let are_gone = off_thread(move || {
            for name in &deleted {
                if !is_gone(&folder, name)? {
                    return Ok(false);
                }
            }
            Ok(true)
        });
        Ok(Self {
            same: moved,
            is_all: !has_edit && are_gone.await?,
        })
    }
}

/// Whether `folder` itself has no file `name`. A real folder there isn't one, and what it holds has
/// names of its own. A link on the way there leads out of `folder`, and isn't followed: a commit can
/// have put one there.
fn is_gone(folder: &str, name: &str) -> std::io::Result<bool> {
    if linked_component(folder, name, false)? {
        return Ok(true);
    }
    match std::fs::symlink_metadata(Path::new(folder).join(name)) {
        Ok(there) => Ok(there.is_dir()),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(true),
        Err(e) => Err(e),
    }
}

/// What a join noted: the branch's old tip, and the commit the new one stands on. Only under a
/// lock that keeps one from beginning.
async fn noted_join(checkout: &str, session: &str) -> AppResult<Option<[String; 2]>> {
    match cut_off_at(checkout, session).await? {
        [Some(tip), Some(from)] => Ok(Some([tip, from])),
        [None, None] => Ok(None),
        // Both are written at once, so one alone is no join's.
        _ => {
            forget_cut_off_squash(checkout, session, "").await?;
            Ok(None)
        }
    }
}

/// What a branch says of a join when it isn't where that began: its commit landed, or nothing.
async fn came_past(
    checkout: &str,
    session: &str,
    [tip, from]: [String; 2],
    head: String,
    logged_head: &str,
) -> AppResult<CutOff> {
    let parent = commit_at(checkout, &format!("{head}^1")).await?;
    if head != tip && head != logged_head && parent == Some(from) {
        return Ok(CutOff::Landed(head));
    }
    forget_cut_off_squash(checkout, session, &head).await?;
    Ok(CutOff::Nothing)
}

/// [`undo_cut_off_squash`] for a session that has no folder, or only a rest of one: only the
/// branch moves. It comes before the folder is made anew: that one would be made without the
/// session's files, which the next turn would then commit as deleted. On an error nothing moved
/// and what the join noted is there.
pub(crate) async fn undo_cut_off_squash_without_folder(
    state: &AppState,
    at: &SessionAt<'_>,
    logged_head: &str,
) -> AppResult<CutOff> {
    let (repo_path, session) = (at.repo_path, at.session);
    // Before the locks, so that a busy repository is in nobody's way who has nothing to undo.
    if cut_off_at(repo_path, session).await? == [None, None] {
        return Ok(CutOff::Nothing);
    }
    let holder = "a session squash";
    // It keeps a `worktree add` from opening the branch meanwhile.
    let admin = state.worktree_admin_lock(repo_path).await;
    let _admin = acquire_repo_lock(&admin, LOCK_WAIT_TIMEOUT, holder).await?;
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, holder).await?;
    let Some([tip, from]) = noted_join(repo_path, session).await? else {
        return Ok(CutOff::Nothing);
    };
    // Without its branch what the join noted is all that leads to the work.
    let Some(now) = exact_branch_tip(repo_path, at.branch).await? else {
        return Ok(CutOff::Left);
    };
    if now != from {
        return came_past(repo_path, session, [tip, from], now, logged_head).await;
    }
    if open_elsewhere(at).await?.is_some() {
        return Ok(CutOff::Left);
    }
    move_session_branch(at, &from, &tip).await?;
    forget_cut_off_squash(repo_path, session, &tip).await?;
    Ok(CutOff::PutBack)
}

/// A folder that has a session's branch open and isn't the session's own.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct OpenElsewhere {
    pub(crate) path: String,
    /// The repository's own folder.
    pub(crate) is_main: bool,
    /// It is in the middle of a rebase or a bisect that the branch is part of, and git switches
    /// nowhere until that is over.
    pub(crate) is_busy: bool,
}

/// Also one that is in the middle of a rebase of it, which git lists without the branch, and one that
/// has it under another spelling ([`holds_branch_checked`]). Not one that git calls prunable: its
/// folder is gone.
pub(crate) async fn open_elsewhere(at: &SessionAt<'_>) -> AppResult<Option<OpenElsewhere>> {
    let own = canonical_gone_wt_path(at.path);
    let records = list_worktree_records(at.repo_path).await?;
    let busy = checkouts_busy_with(at.repo_path, &records, at.branch).await?;
    for (place, one) in records.iter().enumerate() {
        // The session's own can be gone and not prunable: git keeps a locked entry.
        if one.prunable.is_some() || canonical_gone_wt_path(&one.path) == own {
            continue;
        }
        let is_busy = busy.contains(&one.path);
        if is_busy || holds_branch_checked(at.repo_path, one.branch_name(), at.branch).await? {
            return Ok(Some(OpenElsewhere {
                path: one.path.clone(),
                is_main: place == 0,
                is_busy,
            }));
        }
    }
    Ok(None)
}

/// Re-creates a worktree for a previously *kept* session on its EXISTING branch
/// (not a fresh `-b`), so the user resumes where they left off. Prunes first in case
/// a stale admin entry lingers from the prior removal; the branch must not be checked
/// out elsewhere (Keep removes the worktree first). `base` is unchanged frontend-side
/// so the cumulative `base..HEAD` diff still spans all turns. The branch gets the mark of
/// `session`. `contained`: see [`session_worktree_create`]. The answer: see
/// [`add_session_worktree`].
pub(crate) async fn resume_session_worktree(
    state: &AppState,
    repo_path: &str,
    path: &str,
    branch: &str,
    session: &str,
    contained: bool,
) -> AppResult<Option<String>> {
    if contained {
        count_as_contained(path, repo_path);
    }
    let _ = prune_worktrees_locked(state, repo_path).await;
    let args = [&SEES_EDITS[..], &["worktree", "add", path, branch]].concat();
    let hook_failed = add_session_worktree(state, repo_path, path, &args, branch, None).await?;
    record_session(path, repo_path).await;
    // As in `create_session_worktree`.
    let _ = set_branch_session(repo_path, branch, session).await;
    Ok(hook_failed)
}

/// Records a session's folder for the container hardening, off the async runtime, since
/// the wait for the record's lock blocks.
async fn record_session(path: &str, repo_path: &str) {
    let (path, repo) = (path.to_string(), repo_path.to_string());
    let _ = crate::store_lock::locked_store_task(move || {
        crate::git::container_worktree::session_made(&path, &repo);
        Ok(())
    })
    .await;
}

/// Drops what is on record of a session's folder that is gone again.
async fn forget_session(path: &str) {
    let path = path.to_string();
    let _ = crate::store_lock::locked_store_task(move || {
        crate::git::container_worktree::unmark_if_gone(&path);
        Ok(())
    })
    .await;
}

/// One `git worktree list --porcelain` record, every field from the same
/// record. Under `-z` a path is never paired with another worktree's branch;
/// the plain fallback can read the tail of a path holding a line feed as
/// fields, or records, of its own.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct WorktreeRecord {
    pub(crate) path: String,
    /// The `HEAD <oid>` value; `None` for a bare entry.
    pub(crate) head: Option<String>,
    /// The `branch <ref>` value, raw (`refs/heads/` kept); `None` when detached or bare.
    pub(crate) branch: Option<String>,
    pub(crate) detached: bool,
    pub(crate) bare: bool,
    /// `Some("")` for a bare `locked`. Raw under `-z`; git's printed text (c-quoted
    /// when the reason holds unsafe bytes) from the plain fallback, never unquoted.
    pub(crate) locked: Option<String>,
    /// `Some("")` for a bare `prunable`.
    pub(crate) prunable: Option<String>,
}

impl WorktreeRecord {
    /// The branch with exactly `refs/heads/` stripped (any other ref kept whole);
    /// "" when none.
    pub(crate) fn branch_name(&self) -> &str {
        self.branch
            .as_deref()
            .map(|b| b.strip_prefix("refs/heads/").unwrap_or(b))
            .unwrap_or("")
    }
}

/// The only `worktree list` argvs in the crate. Private, so no module outside
/// `worktree` can name them (its child `tests` module can); a listing argv
/// re-spelled as adjacent string literals (a comma and white space between
/// them) fails the listing tripwire in this file's tests, and a comment between
/// the literals escapes it.
const WORKTREE_LIST_Z_ARGV: [&str; 4] = ["worktree", "list", "--porcelain", "-z"];
const WORKTREE_LIST_PLAIN_ARGV: [&str; 3] = ["worktree", "list", "--porcelain"];

/// The plain listing argv for test ORACLE reads; absent from non-test builds.
#[cfg(test)]
pub(crate) const TEST_PLAIN_LISTING_ARGV: [&str; 3] = WORKTREE_LIST_PLAIN_ARGV;
/// The helper's own argv, for spawn-log matchers in tests; absent from non-test builds.
#[cfg(test)]
pub(crate) const TEST_Z_LISTING_ARGV: [&str; 4] = WORKTREE_LIST_Z_ARGV;

/// Whether this git lists worktrees with `-z` (2.36 and newer), for real-git rows that
/// assert the plain fallback's outcome on an older git.
#[cfg(test)]
pub(crate) async fn git_lists_worktrees_with_z(repo_path: &str) -> bool {
    let out = run_git_raw(
        Some(repo_path),
        &TEST_Z_LISTING_ARGV,
        crate::git::runner::TEST_GIT_HANG_GUARD,
    )
    .await
    .expect("spawn git");
    out.code != GIT_USAGE_ERROR_EXIT
}

/// git's parse-options usage-error exit. A git without `worktree list -z` (before
/// 2.36) answers it; one that knows `-z` never does for this fixed argv, and the
/// exit code stays readable where stderr is translated.
const GIT_USAGE_ERROR_EXIT: i32 = 129;

/// Every worktree git lists, main checkout first. Err: the spawn failed, or the
/// read that answered exited non-zero (`AppError::Git`, exactly `run_git`'s error).
pub(crate) async fn list_worktree_records(repo_path: &str) -> AppResult<Vec<WorktreeRecord>> {
    list_worktree_records_with(&WORKTREE_LIST_Z_REJECTED, |args| {
        run_git_raw(Some(repo_path), args, DEFAULT_TIMEOUT)
    })
    .await
}

/// Set once this process's git rejected `worktree list -z` with the usage-error
/// exit; `-z` is then never retried, so a git upgraded mid-session keeps the
/// plain read until restart.
static WORKTREE_LIST_Z_REJECTED: AtomicBool = AtomicBool::new(false);

/// `spawn` runs `WORKTREE_LIST_Z_ARGV` first unless `z_rejected` is set. Exit 0
/// parses NUL-separated records; exit 129 sets `z_rejected` and makes ONE plain
/// read through `parse_worktree_records_plain`'s line grammar (a path holding a
/// newline stays unreadable there); any other exit, or a spawn Err, is the Err.
async fn list_worktree_records_with<F, Fut>(
    z_rejected: &AtomicBool,
    mut spawn: F,
) -> AppResult<Vec<WorktreeRecord>>
where
    F: FnMut(&'static [&'static str]) -> Fut,
    Fut: std::future::Future<Output = AppResult<crate::git::runner::GitOutput>>,
{
    if !z_rejected.load(Ordering::Relaxed) {
        let z = spawn(&WORKTREE_LIST_Z_ARGV).await?;
        if z.code != GIT_USAGE_ERROR_EXIT {
            return Ok(parse_worktree_records_z(&z.exit_verdict()?.stdout_lossy()));
        }
        z_rejected.store(true, Ordering::Relaxed);
    }
    let plain = spawn(&WORKTREE_LIST_PLAIN_ARGV).await?.exit_verdict()?;
    Ok(parse_worktree_records_plain(&plain.stdout_lossy()))
}

/// One field of a record, shared by both parsers so their grammar cannot drift.
/// Sees only non-empty fields other than `worktree <path>`; an unknown field is
/// ignored so a newer git's additions read as before.
fn apply_worktree_field(rec: &mut WorktreeRecord, field: &str) {
    if let Some(h) = field.strip_prefix("HEAD ") {
        rec.head = Some(h.to_string());
    } else if let Some(b) = field.strip_prefix("branch ") {
        rec.branch = Some(b.to_string());
    } else if field == "detached" {
        rec.detached = true;
    } else if field == "bare" {
        rec.bare = true;
    } else if field == "locked" {
        rec.locked = Some(String::new());
    } else if let Some(r) = field.strip_prefix("locked ") {
        rec.locked = Some(r.to_string());
    } else if field == "prunable" {
        rec.prunable = Some(String::new());
    } else if let Some(r) = field.strip_prefix("prunable ") {
        rec.prunable = Some(r.to_string());
    }
}

/// `-z` output: fields end in NUL and a record ends with an empty field. Fields
/// are kept whole (a path may end in CR). A field outside an open record
/// is ignored; a record still open at end of input is kept.
fn parse_worktree_records_z(text: &str) -> Vec<WorktreeRecord> {
    let mut out = Vec::new();
    let mut cur: Option<WorktreeRecord> = None;
    for field in text.split('\0') {
        if let Some(p) = field.strip_prefix("worktree ") {
            out.extend(cur.take());
            cur = Some(WorktreeRecord {
                path: p.to_string(),
                ..Default::default()
            });
        } else if field.is_empty() {
            out.extend(cur.take());
        } else if let Some(rec) = cur.as_mut() {
            apply_worktree_field(rec, field);
        }
    }
    out.extend(cur);
    out
}

/// Plain output (git before 2.36): a record closes only at the next `worktree `
/// line or end of input, and blank lines are skipped, so a field after a blank
/// still belongs to the record above it. A stray trailing CR is stripped per line.
fn parse_worktree_records_plain(text: &str) -> Vec<WorktreeRecord> {
    let mut out = Vec::new();
    let mut cur: Option<WorktreeRecord> = None;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(p) = line.strip_prefix("worktree ") {
            out.extend(cur.take());
            cur = Some(WorktreeRecord {
                path: p.to_string(),
                ..Default::default()
            });
        } else if line.is_empty() {
            continue;
        } else if let Some(rec) = cur.as_mut() {
            apply_worktree_field(rec, line);
        }
    }
    out.extend(cur);
    out
}

/// The plain parser, for test oracles reading git's plain listing.
#[cfg(test)]
pub(crate) fn parse_plain_listing(text: &str) -> Vec<WorktreeRecord> {
    parse_worktree_records_plain(text)
}

/// The listed paths of a plain listing, for test oracles.
#[cfg(test)]
pub(crate) fn plain_listing_paths(text: &str) -> Vec<String> {
    parse_worktree_records_plain(text)
        .into_iter()
        .map(|r| r.path)
        .collect()
}

/// Whether a worktree belongs to an agent session and must be hidden from the
/// user. Registry path match is authoritative; the `gd/session/*` branch and the
/// app-data-root path are belt-and-suspenders for a stale/missing registry entry.
fn is_session_worktree(
    w: &WorktreeRecord,
    session_paths: &std::collections::HashSet<String>,
    app_data_root: Option<&str>,
) -> bool {
    let norm = normalize_wt_path(&w.path);
    if session_paths.contains(&norm) {
        return true;
    }
    if crate::git::branches::is_session_branch_name(w.branch_name()) {
        return true;
    }
    if let Some(root) = app_data_root {
        if norm.starts_with(&format!("{root}/")) {
            return true;
        }
    }
    false
}

/// A file's mtime as epoch ms, or `None` when it is unreadable.
pub(crate) fn file_mtime_ms(path: &std::path::Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let ms = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    i64::try_from(ms).ok()
}

/// When git last did work in this worktree, as epoch ms. The index file's mtime
/// is the signal: it moves on checkout, stage, commit, and status alike, whereas
/// the admin directory's own mtime and `logs/HEAD` are rewritten wholesale by a
/// `gc` pass, which makes every dormant worktree look freshly used (measured on
/// 8 real worktrees, 2026-08-30). HEAD's mtime is the fallback. `None` on
/// anything unreadable — one worktree with odd admin files must never fail the
/// whole list.
pub(crate) fn worktree_last_activity_ms(worktree_path: &str) -> Option<i64> {
    let admin = crate::git::ops::resolve_git_admin_dir(std::path::Path::new(worktree_path))?;
    file_mtime_ms(&admin.join("index")).or_else(|| file_mtime_ms(&admin.join("HEAD")))
}

/// One `WorktreeInfo` per listed worktree. A `prunable` entry is skipped: its folder is
/// gone, and the list has to say so even when the prune that would have dropped the entry
/// didn't run.
fn worktree_infos(records: &[WorktreeRecord]) -> Vec<WorktreeInfo> {
    records
        .iter()
        .filter(|r| r.prunable.is_none())
        .map(|r| WorktreeInfo {
            id: std::path::Path::new(&r.path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default(),
            path: r.path.clone(),
            branch: r.branch_name().to_string(),
            base: String::new(),
            hook_failed: None,
        })
        .collect()
}

/// A typed worktree path argument trimmed, refused when blank or when a leading '-'
/// would make git (or gh) read it as an option.
pub(crate) fn worktree_path_arg(path: &str) -> AppResult<&str> {
    let path = path.trim();
    if path.is_empty() {
        return Err(AppError::InvalidArgument(
            "a worktree path is required".into(),
        ));
    }
    if path.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "path must not start with '-'".into(),
        ));
    }
    Ok(path)
}

/// A path git listed, passed exactly (an interior line break included), or
/// refused when the path starts or ends with white space. Refusing is the
/// conservative choice: trimmed, the path can name another worktree.
fn listed_worktree_path_arg(path: &str) -> AppResult<&str> {
    if worktree_path_arg(path)?.len() != path.len() {
        return Err(AppError::InvalidArgument(
            "the path git lists for this worktree starts or ends with white \
             space; run this action with git directly"
                .into(),
        ));
    }
    Ok(path)
}

/// Lexical refusals for a path a NEW worktree would be created at. Control characters
/// are refused everywhere; with `windows`, so is any segment Win32 would respell (a
/// trailing dot or space is dropped, a device name opens the device), since git and
/// the filesystem would then disagree on which folder the worktree is.
pub(crate) fn refuse_ambiguous_worktree_path(path: &str, windows: bool) -> AppResult<()> {
    if let Some(segment) = path
        .split(['/', '\\'])
        .find(|s| s.chars().any(char::is_control))
    {
        return Err(AppError::InvalidArgument(format!(
            "\"{}\" contains a control character, so it can't name a worktree folder — choose another folder name.",
            segment.escape_debug()
        )));
    }
    if !windows {
        return Ok(());
    }
    // A drive prefix without a root (`C:x`, `C:..`) resolves against a per-drive cwd, so
    // the probe (the app's cwd) and gh (the repo's) would read different folders. Lexical
    // so non-Windows test hosts, whose `Path` parses no prefixes, see the same verdict.
    if let [drive, b':', rest @ ..] = path.as_bytes() {
        if drive.is_ascii_alphabetic() && !matches!(rest.first(), Some(b'/' | b'\\')) {
            let drive = drive.to_ascii_uppercase() as char;
            return Err(AppError::InvalidArgument(format!(
                "\"{path}\" is relative to drive {drive}:'s current folder, so the worktree path is ambiguous — use a full path like {drive}:\\... or a path relative to the repository."
            )));
        }
    }
    for component in std::path::Path::new(path).components() {
        let std::path::Component::Normal(name) = component else {
            continue;
        };
        let name = name.to_string_lossy();
        if name.ends_with('.') || name.ends_with(' ') {
            return Err(AppError::InvalidArgument(format!(
                "\"{name}\" ends in a dot or space, which Windows drops, so the worktree path is ambiguous — choose another folder name."
            )));
        }
        if crate::fsops::path_has_reserved_component(std::path::Path::new(&*name)) {
            return Err(AppError::InvalidArgument(format!(
                "\"{name}\" is a reserved Windows device name — choose another folder name."
            )));
        }
    }
    Ok(())
}

/// A user-supplied worktree path as git resolves it: relative paths are joined onto
/// the repo, which is the cwd gh and git run the checkout from.
pub(crate) fn resolve_worktree_path(repo_path: &str, path: &str) -> String {
    let p = std::path::Path::new(path);
    if p.is_absolute() {
        path.to_string()
    } else {
        std::path::Path::new(repo_path)
            .join(p)
            .to_string_lossy()
            .into_owned()
    }
}

/// The info/exclude line that keeps in-repo worktrees out of `git status`.
pub(crate) const GITDESKTOP_WORKTREES_EXCLUDE: &str = "/.gitdesktop/worktrees/";

/// A path git printed on its own line, with only the line terminator removed: on POSIX
/// a trailing space is part of a folder's name.
pub(crate) fn stdout_path(stdout: &str) -> &str {
    stdout.trim_end_matches(['\r', '\n'])
}

/// The repo's absolute common dir. Strict, unlike the identity resolver: a failed
/// read is an Err, never the raw path, which would put `info/exclude` in the tree.
pub(crate) async fn git_common_dir(repo_path: &str) -> AppResult<String> {
    let out = run_git(
        Some(repo_path),
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let common = stdout_path(&out.stdout_lossy()).to_string();
    if common.is_empty() {
        return Err(AppError::Command("git named no common directory".into()));
    }
    Ok(common)
}

/// The main worktree root: the common dir's parent when the common dir is named
/// `.git`, else None (a bare repo, or a separate git dir under another name).
/// Case is kept: `is_inside_gitdesktop_worktrees` applies the platform's own fold.
fn main_root_from_common_dir(common: &str) -> Option<String> {
    let unified = strip_verbatim(common).replace('\\', "/");
    let (parent, last) = unified.trim_end_matches('/').rsplit_once('/')?;
    last.eq_ignore_ascii_case(".git")
        .then(|| parent.to_string())
}

/// Lexical: `resolved_target` (resolve_worktree_path's output) lies strictly
/// inside `<root>/.gitdesktop/worktrees/`. Pure strings, no Path parsing: `.` and
/// empty segments (a typed `./` or trailing slash) fold away, a `..` past the prefix
/// refuses. Case folds on Windows and macOS, where checkouts normally sit on
/// case-insensitive filesystems (git's init-time `core.ignorecase` probe), since the
/// exclude line only hides a folder git matches it against.
pub(crate) fn is_inside_gitdesktop_worktrees(root: &str, resolved_target: &str) -> bool {
    inside_gitdesktop_worktrees(
        root,
        resolved_target,
        cfg!(any(windows, target_os = "macos")),
    )
}

fn inside_gitdesktop_worktrees(root: &str, resolved_target: &str, fold_case: bool) -> bool {
    let (root_lead, root) = lexical_segments(root, fold_case);
    let (target_lead, target) = lexical_segments(resolved_target, fold_case);
    let prefix_len = root.len() + 2;
    root_lead == target_lead
        && target.len() > prefix_len
        && target.starts_with(&root)
        && target[root.len()..prefix_len] == [".gitdesktop", "worktrees"]
        && !target[prefix_len..].iter().any(|s| s == "..")
}

/// A path's leading-separator count (so `//server/share` stays apart from `/server`)
/// and its segments, with separators normalized and `.`/empty segments dropped.
fn lexical_segments(p: &str, fold_case: bool) -> (usize, Vec<String>) {
    let mut s = strip_verbatim(p).replace('\\', "/");
    if fold_case {
        s = s.to_lowercase();
    }
    let rest = s.trim_start_matches('/');
    let lead = s.len() - rest.len();
    let segments = rest
        .split('/')
        .filter(|seg| !matches!(*seg, "" | "."))
        .map(str::to_string)
        .collect();
    (lead, segments)
}

/// The bytes to append so `existing` gains `line`, or None when a line already
/// equals it. Only trailing spaces are trimmed, as git ignores them: a leading space
/// is part of git's pattern. Append-only and byte-level: nothing is rewritten.
fn exclude_append_bytes(existing: &[u8], line: &str) -> Option<Vec<u8>> {
    let present = existing.split(|&b| b == b'\n').any(|l| {
        let l = l.strip_suffix(b"\r").unwrap_or(l);
        let end = l.iter().rposition(|&b| b != b' ').map_or(0, |i| i + 1);
        &l[..end] == line.as_bytes()
    });
    if present {
        return None;
    }
    let eol: &[u8] = if existing.windows(2).any(|w| w == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    };
    let mut out = Vec::new();
    if !existing.is_empty() && !existing.ends_with(b"\n") {
        out.extend_from_slice(eol);
    }
    out.extend_from_slice(line.as_bytes());
    out.extend_from_slice(eol);
    Some(out)
}

async fn append_exclude(common: &str) -> AppResult<bool> {
    let info = std::path::Path::new(common).join("info");
    tokio::task::spawn_blocking(move || -> std::io::Result<bool> {
        use std::io::Write;
        std::fs::create_dir_all(&info)?;
        let file = info.join("exclude");
        let existing = match std::fs::read(&file) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let Some(bytes) = exclude_append_bytes(&existing, GITDESKTOP_WORKTREES_EXCLUDE) else {
            return Ok(false);
        };
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)?
            .write_all(&bytes)?;
        Ok(true)
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
    .map_err(AppError::Io)
}

/// Appends GITDESKTOP_WORKTREES_EXCLUDE to `<git common dir>/info/exclude`
/// unless a line already equals it. Ok(true) = appended, Ok(false) = present.
/// For callers that settle anchoring themselves; the checkout paths use the wrapper.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn ensure_gitdesktop_excluded(repo_path: &str) -> AppResult<bool> {
    append_exclude(&git_common_dir(repo_path).await?).await
}

/// Call-site wrapper: appends when the target is inside the MAIN worktree
/// root's or the open checkout's `.gitdesktop/worktrees/`. Never fails.
pub(crate) async fn exclude_if_inside_gitdesktop(repo_path: &str, resolved_target: &str) {
    let result = async {
        let common = git_common_dir(repo_path).await?;
        let holds_target = |root: &str| is_inside_gitdesktop_worktrees(root, resolved_target);
        let anchored = holds_target(repo_path)
            || match main_root_from_common_dir(&common) {
                Some(main) => holds_target(&main),
                // The common dir's place says nothing about the main checkout's.
                None => main_checkout(repo_path, &common)
                    .await
                    .is_some_and(|main| holds_target(&main)),
            };
        if anchored {
            append_exclude(&common).await?;
        }
        AppResult::Ok(())
    }
    .await;
    if let Err(e) = result {
        eprintln!("gitdesktop: couldn't add the worktree exclude (continuing): {e}");
    }
}

/// The most commits a divergence report lists; `more` says a further one exists. Its
/// twins: `DIVERGED_COMMIT_CAP` in src/lib/git/api/pr-actions.ts and the guide's "newest 20".
const DIVERGED_COMMIT_CAP: usize = 20;

/// A commit a forced re-sync would reset away: full sha and subject line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DivergedCommit {
    pub sha: String,
    pub subject: String,
}

/// `AppError::WorktreeDiverged`'s Display. One plain sentence first, because the
/// frontend takes line 1 as the toast title.
pub(crate) fn diverged_message(path: &str, count: usize, more: bool, dirty: bool) -> String {
    let commits = if more {
        format!("more than {DIVERGED_COMMIT_CAP} commits that aren't")
    } else if count == 1 {
        "1 commit that isn't".to_string()
    } else {
        format!("{count} commits that aren't")
    };
    let mut message = format!("The worktree at {path} has {commits} on the pull request's branch.");
    if dirty {
        message.push_str(" It also has uncommitted changes.");
    }
    message
}

/// The registered worktree at a checkout target, as `git worktree list` reports it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct WtEntry {
    /// Stanza 0: the repo's main worktree.
    pub is_main: bool,
    /// The branch with exactly `refs/heads/` stripped; "" when detached.
    pub branch: String,
    /// The full HEAD oid from the porcelain stanza.
    pub head: String,
    pub detached: bool,
    /// git's spelling of the path.
    pub path: String,
}

/// What the checkout target looks like locally: whether the PR's head commit is in
/// the object store, and the worktree registered at the path, if any.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct WtProbe {
    pub tip_local: bool,
    pub entry: Option<WtEntry>,
}

/// Whether two spellings name one worktree; the match picks the checkout's write target.
/// Spelling folds `\` and case only on Windows. Elsewhere a case-only difference counts
/// only when the filesystem confirms one directory, so a case-insensitive macOS volume
/// still matches while a case-sensitive one (APFS can be) never lands on the wrong row.
pub(crate) fn same_wt_path(a: &str, b: &str) -> bool {
    wt_paths_match(a, b, cfg!(windows), same_dir_on_disk)
}

/// [`same_wt_path`] with the filesystem's same-directory answer injected.
pub(crate) fn wt_paths_match(
    a: &str,
    b: &str,
    windows: bool,
    same_dir: impl Fn(&str, &str) -> bool,
) -> bool {
    same_wt_spelling(a, b, windows, windows) || same_dir(a, b)
}

/// The path rule of the branch guards' self check: the same spelling
/// ([`same_wt_spelling`]), the same canonical path, or, when the spellings or
/// the canonical paths differ only in case, the filesystem naming one
/// directory. It matches git's listed path, not every alias of the caller's
/// folder: a symlink alias still matches through canonicalize, while another
/// worktree listed at a bind mount of the caller's folder still holds its
/// branch, unless its path differs from the caller's only in case, which reads
/// as a case-insensitive volume.
pub(crate) fn same_checkout(a: &str, b: &str) -> bool {
    checkout_on_disk(
        a,
        b,
        cfg!(windows),
        |p| std::fs::canonicalize(p).ok(),
        same_inode,
    )
}

/// [`same_checkout`] with the canonicalizer injected: a spelling match answers
/// before any filesystem call, since the guards call it under a held lock. The
/// case-only arm runs only after equal canonical paths failed, so its
/// same-directory check needs only the inode half of [`same_dir_on_disk`].
fn checkout_on_disk(
    a: &str,
    b: &str,
    windows: bool,
    canonicalize: impl Fn(&str) -> Option<PathBuf>,
    same_dir: impl Fn(&str, &str) -> bool,
) -> bool {
    if same_wt_spelling(a, b, windows, windows) {
        return true;
    }
    let (ca, cb) = (canonicalize(a), canonicalize(b));
    checkouts_match(a, b, windows, (ca.as_deref(), cb.as_deref()), same_dir)
}

/// [`same_checkout`] with each side's canonical path (`None` when it can't be
/// read) and the same-directory answer injected. Canonical paths compare as
/// Rust `Path`s, which keep the case of ordinary components (Windows
/// canonicalizes to the on-disk case; drive letters still compare
/// case-insensitively); the case-only arm reads them as text, and only when
/// both are UTF-8.
fn checkouts_match(
    a: &str,
    b: &str,
    windows: bool,
    canonical: (Option<&Path>, Option<&Path>),
    same_dir: impl Fn(&str, &str) -> bool,
) -> bool {
    let (canon_equal, canon_case_only) = match canonical {
        (Some(ca), Some(cb)) => (
            ca == cb,
            match (ca.to_str(), cb.to_str()) {
                (Some(x), Some(y)) => same_wt_spelling(x, y, windows, true),
                _ => false,
            },
        ),
        _ => (false, false),
    };
    same_wt_spelling(a, b, windows, windows)
        || canon_equal
        || ((same_wt_spelling(a, b, windows, true) || canon_case_only) && same_dir(a, b))
}

/// Whether both paths exist as one directory: equal canonical paths, or on unix one
/// (device, inode), which holds however a case-insensitive volume spells the name.
fn same_dir_on_disk(a: &str, b: &str) -> bool {
    same_canonical_path(a, b) || same_inode(a, b)
}

/// Whether both paths canonicalize to one path; false when either read fails.
fn same_canonical_path(a: &str, b: &str) -> bool {
    matches!(
        (std::fs::canonicalize(a), std::fs::canonicalize(b)),
        (Ok(x), Ok(y)) if x == y
    )
}

/// Whether both paths' metadata name one (device, inode); false when either read fails.
#[cfg(unix)]
fn same_inode(a: &str, b: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

/// No inode identity off unix; the canonical-path arm decides alone.
#[cfg(not(unix))]
fn same_inode(_a: &str, _b: &str) -> bool {
    false
}

/// [`same_wt_path`]'s lexical arm, the frontend checkout-path rule: `\` is a separator
/// only on `windows` (elsewhere it is a filename byte), case folds only when
/// `fold_case`, and a trailing `/` always trims.
fn same_wt_spelling(a: &str, b: &str, windows: bool, fold_case: bool) -> bool {
    let norm = |p: &str| {
        let p = if windows {
            p.replace('\\', "/")
        } else {
            p.to_string()
        };
        let p = if fold_case { p.to_lowercase() } else { p };
        p.trim_end_matches('/').to_string()
    };
    norm(a) == norm(b)
}

/// `git merge-base --is-ancestor`: exit 0 is true, 1 is false, anything else fails.
pub(crate) async fn is_ancestor(
    repo_path: &str,
    ancestor: &str,
    descendant: &str,
) -> AppResult<bool> {
    let out = run_git_raw(
        Some(repo_path),
        &["merge-base", "--is-ancestor", ancestor, descendant],
        DEFAULT_TIMEOUT,
    )
    .await?;
    exit_bool(out)
}

/// A yes/no git probe's exit: 0 is true, 1 is false, anything else is the failure.
fn exit_bool(out: crate::git::runner::GitOutput) -> AppResult<bool> {
    match out.code {
        0 => Ok(true),
        1 => Ok(false),
        _ => out.exit_verdict().map(|_| false),
    }
}

/// Probes the checkout target: the PR tip's presence (false without an oid) and the
/// worktree registered at the path.
pub(crate) async fn probe_worktree(
    repo_path: &str,
    resolved: &str,
    oid: Option<&str>,
) -> AppResult<WtProbe> {
    let tip_local = match oid {
        Some(oid) => tip_is_local(repo_path, oid).await?,
        None => false,
    };
    let entry = registered_worktree(repo_path, resolved).await?;
    Ok(WtProbe { tip_local, entry })
}

/// Whether `oid` names a local commit. Needs the `^{commit}` peel: `--verify` on a
/// bare full hex succeeds even when no such object exists.
async fn tip_is_local(repo_path: &str, oid: &str) -> AppResult<bool> {
    let peeled = format!("{oid}^{{commit}}");
    let out = run_git_raw(
        Some(repo_path),
        &["rev-parse", "--verify", "--quiet", &peeled],
        DEFAULT_TIMEOUT,
    )
    .await?;
    exit_bool(out)
}

/// The non-prunable worktree `git worktree list` registers at `resolved`, if any.
async fn registered_worktree(repo_path: &str, resolved: &str) -> AppResult<Option<WtEntry>> {
    // same_wt_path's canonicalize fallback is blocking filesystem I/O (slow on a
    // network share), so the row match runs off the async workers.
    let rows = list_worktree_records(repo_path).await?;
    let resolved = resolved.to_string();
    tokio::task::spawn_blocking(move || {
        rows.into_iter()
            .enumerate()
            .find(|(_, w)| w.prunable.is_none() && same_wt_path(&w.path, &resolved))
            .map(|(i, w)| WtEntry {
                is_main: i == 0,
                branch: w.branch_name().to_string(),
                head: w.head.clone().unwrap_or_default(),
                detached: w.detached,
                path: w.path,
            })
    })
    .await
    .map_err(|e| AppError::Command(format!("Worktree lookup task failed: {e}")))
}

/// Whether a linked worktree has the PR's local branch checked out: the exact name the
/// checkout passes gh as `--branch`.
pub(crate) fn on_pr_branch(e: &WtEntry, local: &str) -> bool {
    !e.is_main && !e.detached && e.branch == local
}

/// The commits on `wt_head` that `oid` lacks, newest first and capped, when neither
/// contains the other: a behind-only worktree fast-forwards and an ahead-only one is
/// "Already up to date", so only true divergence fails gh's `merge --ff-only`.
async fn diverged_from(
    repo_path: &str,
    wt_head: &str,
    oid: &str,
) -> AppResult<Option<(Vec<DivergedCommit>, bool)>> {
    if is_ancestor(repo_path, wt_head, oid).await? || is_ancestor(repo_path, oid, wt_head).await? {
        return Ok(None);
    }
    let range = format!("{oid}..{wt_head}");
    let limit = (DIVERGED_COMMIT_CAP + 1).to_string();
    let out = run_git(
        Some(repo_path),
        &[
            "log",
            "-z",
            "--no-show-signature",
            "--format=%H%x1f%s",
            "-n",
            &limit,
            &range,
        ],
        DEFAULT_TIMEOUT,
    )
    .await?
    .stdout_lossy();
    let mut commits: Vec<DivergedCommit> = out
        .split('\0')
        .filter(|r| !r.trim().is_empty())
        .map(|r| {
            let (sha, subject) = r.split_once('\x1f').unwrap_or((r, ""));
            DivergedCommit {
                sha: sha.trim().to_string(),
                subject: subject.to_string(),
            }
        })
        .collect();
    if commits.is_empty() {
        return Ok(None);
    }
    let more = commits.len() > DIVERGED_COMMIT_CAP;
    commits.truncate(DIVERGED_COMMIT_CAP);
    Ok(Some((commits, more)))
}

/// Uncommitted changes to TRACKED files, which `reset --hard` destroys; untracked
/// files survive it, so `-uno` leaves them out.
async fn worktree_dirty(wt_path: &str) -> AppResult<bool> {
    let out = run_git(
        Some(wt_path),
        &["status", "--porcelain", "-uno"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(!out.stdout_lossy().trim().is_empty())
}

/// Untracked files in the worktree whose paths `oid`'s tree tracks: `reset --hard`
/// overwrites those, which `worktree_dirty` deliberately leaves out. Bounded by the
/// untracked list, and asked over stdin, so no argv grows with it.
async fn untracked_collisions(repo_path: &str, wt_path: &str, oid: &str) -> AppResult<u32> {
    let listed = run_git(
        Some(wt_path),
        &["ls-files", "--others", "--exclude-standard", "-z"],
        DEFAULT_TIMEOUT,
    )
    .await?
    .stdout_lossy();
    // One `<oid>:<path>` query per line, so a path holding a newline can't be asked.
    let queries: String = listed
        .split('\0')
        .filter(|p| !p.is_empty() && !p.contains('\n'))
        .map(|p| format!("{oid}:{p}\n"))
        .collect();
    if queries.is_empty() {
        return Ok(0);
    }
    let out = run_git_raw_input(
        Some(repo_path),
        &["cat-file", "--batch-check"],
        Some(&queries),
        DEFAULT_TIMEOUT,
    )
    .await?
    .exit_verdict()?;
    let tracked = out
        .stdout_lossy()
        .lines()
        .filter(|l| !l.trim_end().ends_with(" missing"))
        .count();
    Ok(u32::try_from(tracked).unwrap_or(u32::MAX))
}

/// `WorktreeDiverged` for `e` when every probe answers and the histories diverge;
/// `None` on no divergence or any failed probe, so the caller keeps its own outcome.
/// A failed collision count reads 0: the confirm only omits that line.
/// `echo_path` is the caller's input path, which a forced retry sends back verbatim.
pub(crate) async fn divergence_error(
    repo_path: &str,
    echo_path: &str,
    e: &WtEntry,
    oid: &str,
) -> Option<AppError> {
    let (commits, more) = diverged_from(repo_path, &e.head, oid).await.ok()??;
    let dirty = worktree_dirty(&e.path).await.ok()?;
    let untracked = untracked_collisions(repo_path, &e.path, oid)
        .await
        .unwrap_or(0);
    Some(AppError::WorktreeDiverged {
        path: echo_path.to_string(),
        shown_path: e.path.clone(),
        head: e.head.clone(),
        commits,
        more,
        dirty,
        untracked,
    })
}

/// gh's existing-worktree arm checks the PR's branch out in place, so a path naming the
/// main checkout would switch the user's own branch. A linked worktree on another
/// branch stays allowed: switching it is gh's documented contract.
fn refuse_main_worktree(entry: Option<&WtEntry>, path: &str) -> AppResult<()> {
    if entry.is_some_and(|e| e.is_main) {
        return Err(AppError::InvalidArgument(format!(
            "{path} is this repository's main checkout — pick a new folder, or the pull request's own worktree."
        )));
    }
    Ok(())
}

/// A fork PR's worktree is matched by the bare head, so a linked worktree on the user's
/// same-named branch would be switched or reset to the fork's. Keyed on `fork`, never
/// `head != local`: an ownerless fork's local name is the bare head too. That also
/// refuses such a fork's own earlier worktree, deliberately, and with no remedy: while
/// its bare-named branch exists, refuse_ownerless_branch_namesake refuses every target.
#[cfg(test)]
pub(crate) fn refuse_own_head_namesake(
    entry: Option<&WtEntry>,
    path: &str,
    head: &str,
    local: &str,
    fork: bool,
) -> AppResult<()> {
    refuse_own_head_namesake_on("GitHub", entry, path, head, local, fork)
}

/// The own-head namesake refusal (contract above), its copy naming `forge` and that
/// forge's noun.
pub(crate) fn refuse_own_head_namesake_on(
    forge: &str,
    entry: Option<&WtEntry>,
    path: &str,
    head: &str,
    local: &str,
    fork: bool,
) -> AppResult<()> {
    let own = entry.is_some_and(|e| !e.is_main && !e.detached && e.branch == head);
    if !(fork && own) {
        return Ok(());
    }
    let noun = request_noun(forge);
    Err(AppError::InvalidArgument(if head == local {
        format!(
            "{path} is on branch {head}, which may be your own: {forge} no longer names this {noun}'s fork, so its branch can't be told apart from yours — nothing was checked out."
        )
    } else {
        format!(
            "{path} is on your own branch {head}, not the {noun}'s {local} — pick a new folder."
        )
    }))
}

/// gh checks an existing branch out into a new or reused worktree and fast-forwards it,
/// so an ownerless fork (local == bare head) refuses at every target while the branch
/// exists, and when the probe fails. Not refused: an existing `<owner>/<head>` is the
/// PR's own earlier branch, and a same-repo PR's branch existing is the normal flow.
/// Force needs no probe: an entry off `local` is `Changed` there before any reset, and
/// one on it (`Moved`/`Proceed`) meets refuse_own_head_namesake first.
#[cfg(test)]
async fn refuse_ownerless_branch_namesake(
    repo_path: &str,
    head: &str,
    local: &str,
    fork: bool,
) -> AppResult<()> {
    refuse_ownerless_branch_namesake_on("GitHub", repo_path, head, local, fork).await
}

/// The forge's word for the reviewed entity, for copy that names it.
pub(crate) fn request_noun(forge: &str) -> &'static str {
    if forge == "GitLab" {
        "merge request"
    } else {
        "pull request"
    }
}

/// The ownerless-fork namesake refusal (contract above), its copy naming `forge` and
/// that forge's noun.
pub(crate) async fn refuse_ownerless_branch_namesake_on(
    forge: &str,
    repo_path: &str,
    head: &str,
    local: &str,
    fork: bool,
) -> AppResult<()> {
    if !fork || head != local {
        return Ok(());
    }
    // Case-insensitive, unlike branches::branch_exists_exact: on a case-insensitive
    // filesystem gh's own lookup of `main` lands on a loose `Main`, so the wider match
    // fails closed. A failed listing refuses too (run_git errs on a non-zero exit).
    let listed = run_git(
        Some(repo_path),
        &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        DEFAULT_TIMEOUT,
    )
    .await;
    let exists = listed.map(|out| {
        out.stdout_lossy().lines().any(|line| {
            line.strip_prefix("refs/heads/")
                .is_some_and(|name| name.to_lowercase() == local.to_lowercase())
        })
    });
    match exists {
        Ok(false) => Ok(()),
        Ok(true) => Err(AppError::InvalidArgument(format!(
            "A branch named {local} already exists and may be your own: {forge} no longer names this {}'s fork, so its branch can't be told apart from yours — nothing was checked out.",
            request_noun(forge)
        ))),
        Err(_) => Err(AppError::InvalidArgument(format!(
            "Couldn't check whether a branch named {local} already exists — try again."
        ))),
    }
}

/// The pre-spawn candidate: an existing worktree on the PR's branch with the PR's tip
/// already local, so divergence is provable before gh fetches.
fn pre_spawn_candidate<'a>(pre: &'a WtProbe, local: &str) -> Option<&'a WtEntry> {
    pre.entry
        .as_ref()
        .filter(|e| pre.tip_local && on_pr_branch(e, local))
}

/// The post-spawn candidate. It needs PROGRESS evidence that this run's gh got past
/// its fetch (the tip arrived, or the worktree was created or switched branch), so an
/// auth, network or path failure is never read as divergence.
pub(crate) fn post_spawn_candidate<'a>(
    pre: &WtProbe,
    post: &'a WtProbe,
    local: &str,
) -> Option<&'a WtEntry> {
    let branch = |p: &WtProbe| p.entry.as_ref().map(|e| e.branch.clone());
    let progress = (!pre.tip_local && post.tip_local) || branch(pre) != branch(post);
    post.entry
        .as_ref()
        .filter(|e| progress && post.tip_local && on_pr_branch(e, local))
}

/// The forced re-sync's verdict over a fresh probe. `Moved` and `Proceed` are both
/// reachable only on the PR's local branch, so no reset or confirm list ever targets
/// another.
#[derive(Debug, PartialEq)]
enum ForceGate<'a> {
    NotAWorktree,
    Changed,
    Moved(&'a WtEntry),
    Proceed,
}

fn force_gate<'a>(probe: &'a WtProbe, expected: &str, local: &str) -> ForceGate<'a> {
    let Some(e) = probe.entry.as_ref().filter(|e| !e.is_main && !e.detached) else {
        return ForceGate::NotAWorktree;
    };
    if !on_pr_branch(e, local) {
        return ForceGate::Changed;
    }
    if e.head != expected {
        return ForceGate::Moved(e);
    }
    ForceGate::Proceed
}

/// How the checkout treats an existing worktree: a fast-forward re-sync, or the
/// forced reset the user confirmed at `expected` (an already shape-checked full oid).
pub(crate) enum CheckoutMode<'a> {
    Sync,
    Force { expected: &'a str },
}

/// The worktree checkout's local refusals, in order, before gh spawns. Sync: the
/// registry read refuses the main checkout, then a fork PR's bare-head namesake (a
/// worktree on it, then for any target an ownerless fork's existing branch), and a failed
/// registry read refuses too (gh run from a linked worktree would switch the main
/// checkout); with the tip probe answered, a provable divergence refuses, while
/// a failed tip probe proceeds to gh unclassified. Force: only an answered probe of a
/// linked worktree on gh's branch, still at `expected` and no fork's namesake,
/// proceeds. `head` is the PR's bare head branch, `local` the `--branch` name, `fork`
/// whether the PR is cross-repository. Returns the sync pre-probe the post-spawn
/// classification compares against (only with an answered tip probe).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn checkout_pre_spawn_gate(
    repo_path: &str,
    echo_path: &str,
    resolved: &str,
    oid: Option<&str>,
    head: &str,
    local: &str,
    fork: bool,
    mode: CheckoutMode<'_>,
) -> AppResult<Option<WtProbe>> {
    checkout_pre_spawn_gate_on(
        "GitHub", repo_path, echo_path, resolved, oid, head, local, fork, mode,
    )
    .await
}

/// The force arm's refusal when the worktree moved off what the user confirmed.
pub(crate) fn changed_since_confirm(echo_path: &str) -> AppError {
    AppError::InvalidArgument(format!(
        "The worktree at {echo_path} changed since you confirmed, so nothing was reset — run the checkout again."
    ))
}

/// [`checkout_pre_spawn_gate`] with its namesake copy naming `forge`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn checkout_pre_spawn_gate_on(
    forge: &str,
    repo_path: &str,
    echo_path: &str,
    resolved: &str,
    oid: Option<&str>,
    head: &str,
    local: &str,
    fork: bool,
    mode: CheckoutMode<'_>,
) -> AppResult<Option<WtProbe>> {
    let CheckoutMode::Force { expected } = mode else {
        let entry = registered_worktree(repo_path, resolved)
            .await
            .map_err(|_| {
                AppError::InvalidArgument(format!(
                    "Couldn't check the worktree at {echo_path} — try again."
                ))
            })?;
        refuse_main_worktree(entry.as_ref(), echo_path)?;
        refuse_own_head_namesake_on(forge, entry.as_ref(), echo_path, head, local, fork)?;
        refuse_ownerless_branch_namesake_on(forge, repo_path, head, local, fork).await?;
        let Some(oid) = oid else {
            return Ok(None);
        };
        // An unknown tip proves no divergence and is no baseline for post-spawn
        // progress evidence, so gh's own error stays the answer.
        let Ok(tip_local) = tip_is_local(repo_path, oid).await else {
            return Ok(None);
        };
        let probe = WtProbe { tip_local, entry };
        if let Some(e) = pre_spawn_candidate(&probe, local) {
            if let Some(diverged) = divergence_error(repo_path, echo_path, e, oid).await {
                return Err(diverged);
            }
        }
        return Ok(Some(probe));
    };
    let probe = probe_worktree(repo_path, resolved, oid)
        .await
        .map_err(|_| {
            AppError::InvalidArgument(format!(
                "Couldn't check the worktree at {echo_path}, so nothing was reset — try again."
            ))
        })?;
    let changed = || changed_since_confirm(echo_path);
    let verdict = force_gate(&probe, expected, local);
    if matches!(verdict, ForceGate::Moved(_) | ForceGate::Proceed) {
        refuse_own_head_namesake_on(forge, probe.entry.as_ref(), echo_path, head, local, fork)?;
    }
    match verdict {
        ForceGate::NotAWorktree => Err(AppError::InvalidArgument(format!(
            "Only an existing worktree of this repository can be reset to the pull request — {echo_path} isn't one."
        ))),
        ForceGate::Changed => Err(changed()),
        ForceGate::Moved(e) => {
            let fresh = match oid {
                Some(oid) if probe.tip_local => divergence_error(repo_path, echo_path, e, oid).await,
                _ => None,
            };
            Err(fresh.unwrap_or_else(changed))
        }
        ForceGate::Proceed => Ok(None),
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{delete_when_free, TEST_GIT_HANG_GUARD};
    // The module itself no longer calls the working-tree runner — the interleave
    // tests below drive it as an ordinary caller would.
    use crate::git::ops::parse_gitdir_pointer;
    use crate::git::runner::{hold_config_lock, lock_events, run_git_mutating};

    #[test]
    fn repo_hash_is_stable_and_case_insensitive() {
        assert_eq!(repo_hash("C:/Repos/App"), repo_hash("c:/repos/app"));
        assert_ne!(repo_hash("C:/Repos/App"), repo_hash("C:/Repos/Other"));
    }

    /// Separators are NOT normalized away, unlike case — which is why anything that
    /// hashes a repo identity (the update-marker roots) must carry the resolver's own
    /// spelling rather than a `normalize_wt_path`ed copy of it.
    #[test]
    fn repo_hash_distinguishes_separator_spellings() {
        assert_ne!(repo_hash(r"C:\repos\x"), repo_hash("c:/repos/x"));
    }

    /// Verbatim spellings fold to the form git prints: a UNC share to `//server/share`
    /// (never `unc/server/share`), a drive path to `c:/…`, and a plain path passes
    /// through. Pure strings, so no share lookup ever runs.
    #[test]
    fn strip_verbatim_unwraps_verbatim_spellings_to_gits_form() {
        let folded = |p: &str| normalize_wt_path(&strip_verbatim(p));
        assert_eq!(
            folded(r"\\?\UNC\server\share\repo\.git"),
            "//server/share/repo/.git"
        );
        assert_eq!(folded(r"\\?\unc\server\share\x"), "//server/share/x");
        assert_eq!(folded(r"\\?\Z:\dir\repo"), "z:/dir/repo");
        assert_eq!(folded(r"C:\dir\repo"), "c:/dir/repo");
    }

    #[test]
    fn worktree_infos_read_path_and_branch() {
        let porcelain = "\
worktree C:/repos/app
HEAD 462b9fc1bb9cebaf69593c294ff5d4f2f3769af7
branch refs/heads/master

worktree C:/data/worktrees/abc/sess1
HEAD 462b9fc1bb9cebaf69593c294ff5d4f2f3769af7
branch refs/heads/gd/session/sess1
";
        let got = worktree_infos(&parse_worktree_records_plain(porcelain));
        assert_eq!(
            got,
            vec![
                WorktreeInfo {
                    id: "app".into(),
                    path: "C:/repos/app".into(),
                    branch: "master".into(),
                    base: String::new(),
                    hook_failed: None,
                },
                WorktreeInfo {
                    id: "sess1".into(),
                    path: "C:/data/worktrees/abc/sess1".into(),
                    branch: "gd/session/sess1".into(),
                    base: String::new(),
                    hook_failed: None,
                },
            ]
        );
    }

    /// A folder-less entry must not read as a live session when the startup prune
    /// was skipped, so the list drops it, bare `prunable` line included.
    #[test]
    fn worktree_infos_skip_prunable_entries() {
        let porcelain = "\
worktree C:/repos/app
HEAD 1111111111111111111111111111111111111111
branch refs/heads/main

worktree C:/repos/app-stale
HEAD 4444444444444444444444444444444444444444
branch refs/heads/gone
prunable gitdir file points to non-existent location

worktree C:/repos/app-bare
HEAD 5555555555555555555555555555555555555555
detached
prunable

worktree C:/repos/app-live
HEAD 6666666666666666666666666666666666666666
branch refs/heads/live
";
        let got = worktree_infos(&parse_worktree_records_plain(porcelain));
        let paths: Vec<&str> = got.iter().map(|w| w.path.as_str()).collect();
        assert_eq!(paths, ["C:/repos/app", "C:/repos/app-live"]);
        assert_eq!(
            got[1].branch, "live",
            "a skipped stanza's branch never leaks"
        );
    }

    #[test]
    fn plain_records_read_head_branch_detached_and_locked() {
        let porcelain = "\
worktree C:/repos/app
HEAD 1111111111111111111111111111111111111111
branch refs/heads/main

worktree C:/repos/app-detached
HEAD 2222222222222222222222222222222222222222
detached

worktree C:/repos/app-locked
HEAD 3333333333333333333333333333333333333333
branch refs/heads/feature
locked on a removable drive

worktree C:/repos/app-stale
HEAD 4444444444444444444444444444444444444444
branch refs/heads/gone
prunable gitdir file points to non-existent location
";
        let got = parse_worktree_records_plain(porcelain);
        assert_eq!(got.len(), 4);
        assert_eq!(got[0].branch_name(), "main");
        assert_eq!(
            got[0].head.as_deref(),
            Some("1111111111111111111111111111111111111111")
        );
        assert!(!got[0].detached && got[0].locked.is_none());
        assert!(got[1].detached && got[1].branch.is_none());
        assert_eq!(got[2].locked.as_deref(), Some("on a removable drive"));
        assert!(got[3].prunable.is_some());
    }

    #[test]
    fn plain_records_read_locked_without_reason() {
        let porcelain = "worktree C:/wt\nHEAD abc\nbranch refs/heads/x\nlocked\n";
        let got = parse_worktree_records_plain(porcelain);
        assert_eq!(got[0].locked.as_deref(), Some(""));
    }

    /// A trailing U+00A0 stays part of both the path and the branch name.
    #[test]
    fn plain_records_keep_non_ascii_whitespace_in_path_and_branch() {
        let porcelain = "worktree /x/wt\u{a0}\nHEAD abc\nbranch refs/heads/tr\u{a0}\n";
        let got = parse_worktree_records_plain(porcelain);
        assert_eq!(got[0].path, "/x/wt\u{a0}");
        assert_eq!(got[0].branch_name(), "tr\u{a0}");
    }

    fn listed(path: &str, head: &str, branch: &str) -> WorktreeRecord {
        WorktreeRecord {
            path: path.to_string(),
            head: Some(head.to_string()),
            branch: Some(branch.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn z_records_keep_a_newline_inside_a_path() {
        let text = "worktree /r\0HEAD a\0branch refs/heads/main\0\0\
                    worktree /b/wt\nx\0HEAD b\0branch refs/heads/feat\0\0";
        let got = parse_worktree_records_z(text);
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].path, "/b/wt\nx");
        assert_eq!(got[1].head.as_deref(), Some("b"));
        assert_eq!(got[1].branch_name(), "feat");
    }

    #[test]
    fn z_records_keep_a_forged_stanza_inside_one_path() {
        let text = "worktree /r\0HEAD a\0branch refs/heads/main\0\0\
                    worktree /b/wt\nworktree /r\0HEAD b\0branch refs/heads/feat\0\0";
        let got = parse_worktree_records_z(text);
        assert_eq!(
            got,
            vec![
                listed("/r", "a", "refs/heads/main"),
                listed("/b/wt\nworktree /r", "b", "refs/heads/feat"),
            ]
        );
    }

    #[test]
    fn z_records_read_every_field() {
        let text = "worktree /r\0bare\0\0\
                    worktree /d\0HEAD d1\0detached\0\0\
                    worktree /l\0HEAD l1\0branch refs/heads/l\0locked\0\0\
                    worktree /q\0HEAD q1\0branch refs/heads/q\0locked why\nnot \"x\"\ttab\0\0\
                    worktree /p\0HEAD p1\0detached\0prunable\0\0\
                    worktree /g\0HEAD g1\0branch refs/heads/g\0prunable gone\0future-field x\0\0";
        let got = parse_worktree_records_z(text);
        assert_eq!(
            got,
            vec![
                WorktreeRecord {
                    path: "/r".into(),
                    bare: true,
                    ..Default::default()
                },
                WorktreeRecord {
                    path: "/d".into(),
                    head: Some("d1".into()),
                    detached: true,
                    ..Default::default()
                },
                WorktreeRecord {
                    locked: Some(String::new()),
                    ..listed("/l", "l1", "refs/heads/l")
                },
                WorktreeRecord {
                    locked: Some("why\nnot \"x\"\ttab".into()),
                    ..listed("/q", "q1", "refs/heads/q")
                },
                WorktreeRecord {
                    path: "/p".into(),
                    head: Some("p1".into()),
                    detached: true,
                    prunable: Some(String::new()),
                    ..Default::default()
                },
                WorktreeRecord {
                    prunable: Some("gone".into()),
                    ..listed("/g", "g1", "refs/heads/g")
                },
            ]
        );
        assert_eq!(got[0].branch_name(), "");
        assert_eq!(got[2].branch_name(), "l");
    }

    #[test]
    fn branch_name_strips_only_refs_heads() {
        let other = listed("/r", "a", "refs/remotes/origin/x");
        assert_eq!(other.branch_name(), "refs/remotes/origin/x");
        let nested = listed("/r", "a", "refs/heads/refs/heads/x");
        assert_eq!(nested.branch_name(), "refs/heads/x");
    }

    #[test]
    fn z_records_keep_a_trailing_cr_in_a_path() {
        let got = parse_worktree_records_z("worktree /b/wt\r\0HEAD a\0detached\0\0");
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].path, "/b/wt\r");
    }

    #[test]
    fn z_records_of_empty_input_are_empty() {
        assert!(parse_worktree_records_z("").is_empty());
        assert!(parse_worktree_records_plain("").is_empty());
    }

    #[test]
    fn z_records_keep_a_record_missing_its_terminator() {
        let got = parse_worktree_records_z("worktree /r\0HEAD a\0branch refs/heads/main");
        assert_eq!(got, vec![listed("/r", "a", "refs/heads/main")]);
        let got = parse_worktree_records_z("worktree /r\0HEAD a\0branch refs/heads/main\0");
        assert_eq!(got, vec![listed("/r", "a", "refs/heads/main")]);
    }

    #[test]
    fn z_records_ignore_fields_outside_a_record() {
        let text = "HEAD stray\0branch refs/heads/stray\0\0\
                    worktree /r\0HEAD a\0\0HEAD late\0locked late\0\
                    worktree /b\0HEAD b\0\0";
        let got = parse_worktree_records_z(text);
        assert_eq!(
            got,
            vec![
                WorktreeRecord {
                    path: "/r".into(),
                    head: Some("a".into()),
                    ..Default::default()
                },
                WorktreeRecord {
                    path: "/b".into(),
                    head: Some("b".into()),
                    ..Default::default()
                },
            ]
        );
    }

    #[test]
    fn z_and_plain_records_keep_non_ascii_whitespace_in_path_and_branch() {
        let z = parse_worktree_records_z(
            "worktree /x/wt\u{a0}\0HEAD abc\0branch refs/heads/tr\u{a0}\0\0",
        );
        let plain = parse_worktree_records_plain(
            "worktree /x/wt\u{a0}\nHEAD abc\nbranch refs/heads/tr\u{a0}\n",
        );
        for got in [z, plain] {
            assert_eq!(got[0].path, "/x/wt\u{a0}");
            assert_eq!(got[0].branch_name(), "tr\u{a0}");
        }
    }

    #[test]
    fn plain_records_keep_todays_grammar() {
        let text = "stray before\n\
                    worktree /r\r\r\nHEAD a\r\nbranch refs/heads/main\r\n\r\n\
                    worktree /q\nHEAD q1\nbranch refs/heads/q\n\
                    locked \"why\\nnot \\\"x\\\"\\ttab\"\nprunable\nfuture-field x\n\n\
                    worktree /d\nHEAD d1\ndetached\nlocked\n\n";
        let got = parse_worktree_records_plain(text);
        assert_eq!(
            got,
            vec![
                listed("/r", "a", "refs/heads/main"),
                WorktreeRecord {
                    locked: Some("\"why\\nnot \\\"x\\\"\\ttab\"".into()),
                    prunable: Some(String::new()),
                    ..listed("/q", "q1", "refs/heads/q")
                },
                WorktreeRecord {
                    path: "/d".into(),
                    head: Some("d1".into()),
                    detached: true,
                    locked: Some(String::new()),
                    ..Default::default()
                },
            ]
        );
        assert_eq!(parse_plain_listing(text), got);
        assert_eq!(plain_listing_paths(text), vec!["/r", "/q", "/d"]);
    }

    /// Pins the residual accepted for git before 2.36: the plain listing cannot
    /// tell a newline inside a path from a record boundary.
    #[test]
    fn plain_records_read_a_forged_stanza_as_three_records() {
        let text = "worktree /r\nHEAD a\nbranch refs/heads/main\n\n\
                    worktree /b/wt\nworktree /r\nHEAD b\nbranch refs/heads/feat\n\n";
        let got = parse_worktree_records_plain(text);
        assert_eq!(got.len(), 3);
        assert_eq!(got[1].path, "/b/wt");
        assert_eq!(got[1].branch, None);
        assert_eq!(got[2], listed("/r", "b", "refs/heads/feat"));
    }

    #[test]
    fn plain_records_skip_a_blank_line_inside_a_record() {
        let text = "worktree /r\nHEAD a\nbranch refs/heads/main\n\n\
                    worktree /b/wt\n\nHEAD b\nbranch refs/heads/feat\n\n";
        let got = parse_worktree_records_plain(text);
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].path, "/b/wt");
        assert_eq!(got[1].head.as_deref(), Some("b"));
        assert_eq!(got[1].branch_name(), "feat");
    }

    /// The plain text is what git 2.51.1 prints under the runner's `core.quotePath=false`
    /// for the reason `a "q" b\c`; `-z` prints the reason raw.
    #[test]
    fn lock_reason_is_raw_under_z_and_printed_text_under_plain() {
        let z = parse_worktree_records_z("worktree /r\0HEAD a\0locked a \"q\" b\\c\0\0");
        assert_eq!(z[0].locked.as_deref(), Some("a \"q\" b\\c"));
        let plain =
            parse_worktree_records_plain("worktree /r\nHEAD a\nlocked \"a \\\"q\\\" b\\\\c\"\n");
        assert_eq!(plain[0].locked.as_deref(), Some("\"a \\\"q\\\" b\\\\c\""));
    }

    fn git_out(code: i32, stdout: &str, stderr: &str) -> crate::git::runner::GitOutput {
        crate::git::runner::GitOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    /// Runs the listing seam over canned answers, one per spawn, with a fresh
    /// `-z` memory, and returns the argvs it spawned.
    async fn listing_over(
        answers: Vec<AppResult<crate::git::runner::GitOutput>>,
    ) -> (AppResult<Vec<WorktreeRecord>>, Vec<&'static [&'static str]>) {
        listing_over_with(&AtomicBool::new(false), answers).await
    }

    /// [`listing_over`] with the caller's `-z` memory.
    async fn listing_over_with(
        z_rejected: &AtomicBool,
        answers: Vec<AppResult<crate::git::runner::GitOutput>>,
    ) -> (AppResult<Vec<WorktreeRecord>>, Vec<&'static [&'static str]>) {
        let mut answers = answers.into_iter();
        let mut calls = Vec::new();
        let got = list_worktree_records_with(z_rejected, |argv| {
            calls.push(argv);
            std::future::ready(answers.next().expect("a spawn past the canned answers"))
        })
        .await;
        (got, calls)
    }

    const UNKNOWN_Z: &str = "error: unknown switch `z'";

    #[tokio::test]
    async fn listing_reads_z_records_in_one_spawn() {
        let (got, calls) = listing_over(vec![Ok(git_out(
            0,
            "worktree /r\0HEAD a\0branch refs/heads/main\0\0",
            "",
        ))])
        .await;
        assert_eq!(calls, vec![&TEST_Z_LISTING_ARGV[..]]);
        assert_eq!(got.unwrap(), vec![listed("/r", "a", "refs/heads/main")]);
    }

    #[tokio::test]
    async fn listing_falls_back_to_plain_on_a_usage_error() {
        let (got, calls) = listing_over(vec![
            Ok(git_out(129, "", UNKNOWN_Z)),
            Ok(git_out(
                0,
                "worktree /r\nHEAD a\nbranch refs/heads/main\n",
                "",
            )),
        ])
        .await;
        assert_eq!(
            calls,
            vec![&TEST_Z_LISTING_ARGV[..], &TEST_PLAIN_LISTING_ARGV[..]]
        );
        assert_eq!(got.unwrap(), vec![listed("/r", "a", "refs/heads/main")]);
    }

    #[tokio::test]
    async fn listing_reports_a_failed_plain_fallback() {
        let (got, calls) = listing_over(vec![
            Ok(git_out(129, "", UNKNOWN_Z)),
            Ok(git_out(128, "", "fatal: not a git repository")),
        ])
        .await;
        assert_eq!(calls.len(), 2);
        assert!(
            matches!(got, Err(AppError::Git { code: 128, .. })),
            "{got:?}"
        );
    }

    #[tokio::test]
    async fn listing_does_not_retry_any_other_exit() {
        let (got, calls) =
            listing_over(vec![Ok(git_out(128, "", "fatal: not a git repository"))]).await;
        assert_eq!(calls, vec![&TEST_Z_LISTING_ARGV[..]]);
        assert!(
            matches!(got, Err(AppError::Git { code: 128, .. })),
            "{got:?}"
        );
    }

    #[tokio::test]
    async fn listing_does_not_retry_a_failed_spawn() {
        let (got, calls) = listing_over(vec![Err(AppError::Timeout(30))]).await;
        assert_eq!(calls, vec![&TEST_Z_LISTING_ARGV[..]]);
        assert!(matches!(got, Err(AppError::Timeout(30))), "{got:?}");
    }

    #[tokio::test]
    async fn listing_does_not_probe_z_again_after_a_usage_error() {
        let plain = || {
            Ok(git_out(
                0,
                "worktree /r\nHEAD a\nbranch refs/heads/main\n",
                "",
            ))
        };
        let want = vec![listed("/r", "a", "refs/heads/main")];
        let flag = AtomicBool::new(false);
        let (got, calls) =
            listing_over_with(&flag, vec![Ok(git_out(129, "", UNKNOWN_Z)), plain()]).await;
        assert_eq!(
            calls,
            vec![&TEST_Z_LISTING_ARGV[..], &TEST_PLAIN_LISTING_ARGV[..]]
        );
        assert_eq!(got.unwrap(), want);
        assert!(flag.load(Ordering::Relaxed), "the rejection is remembered");
        let (got, calls) = listing_over_with(&flag, vec![plain()]).await;
        assert_eq!(calls, vec![&TEST_PLAIN_LISTING_ARGV[..]]);
        assert_eq!(got.unwrap(), want);
    }

    #[tokio::test]
    async fn only_a_usage_error_marks_z_rejected() {
        let z_ok = || {
            Ok(git_out(
                0,
                "worktree /r\0HEAD a\0branch refs/heads/main\0\0",
                "",
            ))
        };
        let failed = || Ok(git_out(128, "", "fatal: not a git repository"));
        let spawn_err = || Err(AppError::Timeout(30));
        for (label, first) in [
            ("exit 0", z_ok()),
            ("exit 128", failed()),
            ("spawn Err", spawn_err()),
        ] {
            let flag = AtomicBool::new(false);
            let _ = listing_over_with(&flag, vec![first]).await;
            assert!(!flag.load(Ordering::Relaxed), "{label}");
            let (got, calls) = listing_over_with(&flag, vec![z_ok()]).await;
            assert_eq!(calls, vec![&TEST_Z_LISTING_ARGV[..]], "{label}");
            assert!(got.is_ok(), "{label}");
        }
    }

    /// The fallback keys on the exit code alone: a 129 with no stderr still falls back.
    #[tokio::test]
    async fn listing_falls_back_on_a_usage_error_without_stderr() {
        let (got, calls) = listing_over(vec![
            Ok(git_out(129, "", "")),
            Ok(git_out(
                0,
                "worktree /r\nHEAD a\nbranch refs/heads/main\n",
                "",
            )),
        ])
        .await;
        assert_eq!(
            calls,
            vec![&TEST_Z_LISTING_ARGV[..], &TEST_PLAIN_LISTING_ARGV[..]]
        );
        assert_eq!(got.unwrap(), vec![listed("/r", "a", "refs/heads/main")]);
    }

    #[tokio::test]
    async fn listing_reports_a_failed_plain_spawn() {
        let (got, calls) = listing_over(vec![
            Ok(git_out(129, "", UNKNOWN_Z)),
            Err(AppError::Timeout(30)),
        ])
        .await;
        assert_eq!(calls.len(), 2);
        assert!(matches!(got, Err(AppError::Timeout(30))), "{got:?}");
    }

    #[test]
    fn test_listing_aliases_name_the_private_argvs() {
        assert_eq!(&TEST_Z_LISTING_ARGV[..3], &TEST_PLAIN_LISTING_ARGV[..]);
        assert_eq!(TEST_Z_LISTING_ARGV[3], "-z");
    }

    /// A plain listing as `-z` prints it: each line a NUL-ended field, so a blank line
    /// becomes the empty field that ends a record.
    fn as_z(plain: &str) -> String {
        plain.lines().map(|line| format!("{line}\0")).collect()
    }

    /// The same listing read by both parsers, plain first.
    fn both_parsers(plain: &str) -> [Vec<WorktreeRecord>; 2] {
        [
            parse_worktree_records_plain(plain),
            parse_worktree_records_z(&as_z(plain)),
        ]
    }

    #[test]
    fn records_read_path_branch_and_detached() {
        // Main worktree on a branch, a linked worktree on another branch, and a
        // detached worktree (no `branch` field, like our resolve worktree).
        let porcelain = "\
worktree C:/repos/app
HEAD 1111111111111111111111111111111111111111
branch refs/heads/master

worktree C:/repos/app-feature
HEAD 2222222222222222222222222222222222222222
branch refs/heads/feature

worktree C:/data/worktrees/h/gd-resolve-abc
HEAD 3333333333333333333333333333333333333333
detached
";
        for got in both_parsers(porcelain) {
            let branches: Vec<&str> = got.iter().map(|r| r.branch_name()).collect();
            // A detached record carries no branch, so it never matches a base branch.
            assert_eq!(branches, ["master", "feature", ""]);
            assert!(got[2].detached);
        }
    }

    /// A trailing U+00A0 is part of the branch name, so a worktree holding `tr\u{a0}`
    /// never reads as holding `tr`, nor the reverse.
    #[test]
    fn records_keep_non_ascii_whitespace_in_branch_names() {
        let porcelain = "worktree /x\nHEAD 1111\nbranch refs/heads/tr\u{a0}\n";
        for got in both_parsers(porcelain) {
            assert_eq!(got[0].branch_name(), "tr\u{a0}");
        }
    }

    /// The path twin: a trailing U+00A0 stays part of the worktree's path.
    #[test]
    fn records_keep_non_ascii_whitespace_in_paths() {
        let porcelain = "worktree /x/wt\u{a0}\nHEAD 1111\nbranch refs/heads/tr\n";
        for got in both_parsers(porcelain) {
            assert_eq!(got[0].path, "/x/wt\u{a0}");
        }
    }

    #[test]
    fn records_read_every_listed_path() {
        let porcelain = "\
worktree C:/repos/app
HEAD 1111
branch refs/heads/master

worktree C:/data/worktrees/h/gd-resolve-abc
HEAD 2222
detached
";
        for got in both_parsers(porcelain) {
            let paths: Vec<&str> = got.iter().map(|r| r.path.as_str()).collect();
            assert_eq!(
                paths,
                ["C:/repos/app", "C:/data/worktrees/h/gd-resolve-abc"]
            );
        }
        assert_eq!(
            plain_listing_paths(porcelain),
            ["C:/repos/app", "C:/data/worktrees/h/gd-resolve-abc"]
        );
    }

    /// Every `.rs` file under `root`, and every entry that is neither a
    /// directory nor a file (a symlink or junction), by the entry's own type,
    /// never followed.
    fn walk_sources(root: &std::path::Path) -> (Vec<std::path::PathBuf>, Vec<std::path::PathBuf>) {
        let (mut files, mut links) = (Vec::new(), Vec::new());
        let mut dirs = vec![root.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(&dir).expect("read a source dir") {
                let entry = entry.expect("read a source dir entry");
                let kind = entry.file_type().expect("read a source entry's type");
                let path = entry.path();
                if kind.is_dir() {
                    dirs.push(path);
                } else if !kind.is_file() {
                    links.push(path);
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    files.push(path);
                }
            }
        }
        (files, links)
    }

    /// The walk reports a linked directory and a linked file and walks neither.
    #[test]
    fn walk_sources_reports_links_unfollowed() {
        let scratch = tempfile::tempdir().expect("temp dir");
        let (root, outside) = (scratch.path().join("src"), scratch.path().join("out"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("a.rs"), "").unwrap();
        std::fs::write(outside.join("b.rs"), "").unwrap();
        let (dir_link, file_link) = (root.join("linked"), root.join("c.rs"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &dir_link).unwrap();
            std::os::unix::fs::symlink(outside.join("b.rs"), &file_link).unwrap();
        }
        #[cfg(windows)]
        {
            // A junction needs no symlink privilege; a file link does, so it may skip.
            crate::test_junction::make_junction(&dir_link, &outside);
            if std::os::windows::fs::symlink_file(outside.join("b.rs"), &file_link).is_err() {
                eprintln!("no file-symlink privilege: only the junction is checked");
            }
        }
        let (files, mut links) = walk_sources(&root);
        assert_eq!(files, vec![root.join("a.rs")]);
        links.sort();
        let mut want = vec![dir_link];
        if std::fs::symlink_metadata(&file_link).is_ok() {
            want.push(file_link);
        }
        want.sort();
        assert_eq!(links, want);
    }

    /// Occurrences of the listing argv in Rust source: the quoted word `worktree`, then
    /// optional whitespace (line breaks included), a comma, optional whitespace and the
    /// quoted word `list`; plus any string literal that starts with `worktree list`.
    fn listing_argv_needles(src: &str) -> usize {
        let q = '"';
        let word = format!("{q}worktree{q}");
        let tail = format!("{q}list{q}");
        let mut hits = src.matches(format!("{q}worktree list").as_str()).count();
        let mut rest = src;
        while let Some(at) = rest.find(word.as_str()) {
            rest = &rest[at + word.len()..];
            if let Some(after) = rest.trim_start().strip_prefix(',') {
                if after.trim_start().starts_with(tail.as_str()) {
                    hits += 1;
                }
            }
        }
        hits
    }

    /// Lines of `src` that use a private argv const outside its definition, the two test
    /// aliases and `list_worktree_records_with`; comment lines are skipped. The names are
    /// built at runtime so this file's own text holds no use.
    fn stray_argv_const_uses(src: &str) -> Vec<String> {
        let names = ["Z", "PLAIN"].map(|kind| format!("WORKTREE_LIST_{kind}_ARGV"));
        let reader = format!("async fn {}_with", "list_worktree_records");
        let start = src.find(reader.as_str()).expect("the reader is defined");
        let end = start + src[start..].find("\n}\n").expect("the reader ends");
        let aliases =
            ["PLAIN", "Z"].map(|kind| format!("pub(crate) const TEST_{kind}_LISTING_ARGV:"));
        let is_ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let uses = |line: &str, name: &str| {
            line.match_indices(name).any(|(at, _)| {
                !line[..at].ends_with(is_ident) && !line[at + name.len()..].starts_with(is_ident)
            })
        };
        let mut stray = Vec::new();
        let mut offset = 0;
        for line in src.split_inclusive('\n') {
            let at = offset;
            offset += line.len();
            let code = line.trim();
            if (start..end).contains(&at)
                || code.starts_with("//")
                || names
                    .iter()
                    .any(|n| code.starts_with(&format!("const {n}:")))
                || aliases.iter().any(|a| code.starts_with(a.as_str()))
            {
                continue;
            }
            if names.iter().any(|n| uses(code, n)) {
                stray.push(code.to_string());
            }
        }
        stray
    }

    #[test]
    fn stray_argv_const_uses_hits_and_misses() {
        let z = format!("WORKTREE_LIST_{}_ARGV", "Z");
        let reader = format!("async fn {}_with", "list_worktree_records");
        let clean = format!(
            "const {z}: [&str; 1] = x;\n\
             pub(crate) const TEST_Z_LISTING_ARGV: [&str; 1] = {z};\n\
             /// `{z}` first.\n\
             {reader}() {{\n    spawn(&{z});\n}}\n\
             const MY_{z}2: u8 = 0;\n"
        );
        assert!(stray_argv_const_uses(&clean).is_empty());
        let stray = format!("{clean}fn other() {{\n    spawn(&{z});\n}}\n");
        assert_eq!(stray_argv_const_uses(&stray), [format!("spawn(&{z});")]);
    }

    #[test]
    fn listing_argv_needles_hits_and_misses() {
        let q = '"';
        let one_line = format!("&[{q}worktree{q}, {q}list{q}, {q}--porcelain{q}]");
        assert_eq!(listing_argv_needles(&one_line), 1);
        let split = format!("&[\n    {q}worktree{q},\n    {q}list{q},\n]");
        assert_eq!(listing_argv_needles(&split), 1);
        let joined = format!("{q}worktree list --porcelain{q}");
        assert_eq!(listing_argv_needles(&joined), 1);
        assert_eq!(listing_argv_needles("/// `worktree list --porcelain`"), 0);
        let add = format!("&[{q}worktree{q}, {q}add{q}]");
        assert_eq!(listing_argv_needles(&add), 0);
    }

    /// Only the two private argv consts in this file spell the listing, so
    /// every production listing goes through [`list_worktree_records`] and
    /// tries `-z` first. A plain text scan: it cannot see, among other shapes,
    /// an argv assembled at runtime, `concat!`, a raw-string `list` word
    /// (`r"list"`), a hashed raw `worktree` word (`r#"worktree"#`; one without
    /// hashes, `r"worktree"`, or both words in one raw string, is caught), a
    /// `worktree` word converted in place (`"worktree".to_string()`,
    /// `.into()`), a shell string (`"git worktree list …"`), or the two words
    /// held in separate consts. A link under the scan root fails the test
    /// ([`walk_sources`]). The compile-time half: both argv consts and
    /// `parse_worktree_records_plain` are private here, and a non-test build
    /// cannot name `TEST_PLAIN_LISTING_ARGV`, `TEST_Z_LISTING_ARGV` or the
    /// plain test accessors. Inside this file, the private consts are used only
    /// by `list_worktree_records_with` and the test aliases
    /// ([`stray_argv_const_uses`]).
    #[test]
    fn worktree_list_argv_lives_only_in_the_shared_reader() {
        let root = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
        let (files, links) = walk_sources(root);
        assert!(
            links.is_empty(),
            "a link under the scan root, whose target the scan can't vouch for: {links:?}"
        );
        let rel = |path: &std::path::Path| {
            path.strip_prefix(root)
                .expect("under src")
                .to_string_lossy()
                .replace('\\', "/")
        };
        let seen: std::collections::HashSet<String> = files.iter().map(|p| rel(p)).collect();
        for expected in ["lib.rs", "git/runner.rs", "git/worktree.rs"] {
            assert!(seen.contains(expected), "the walk saw {expected}");
        }
        let mut offenders = Vec::new();
        for path in &files {
            let src = std::fs::read_to_string(path).expect("read a source file");
            let want = if rel(path) == "git/worktree.rs" { 2 } else { 0 };
            let hits = listing_argv_needles(&src);
            if hits != want {
                offenders.push(format!("{}: {hits} (expected {want})", rel(path)));
            }
        }
        assert!(
            offenders.is_empty(),
            "spawn the worktree listing only through list_worktree_records: {offenders:?}"
        );
        let own = std::fs::read_to_string(root.join("git/worktree.rs"))
            .expect("read worktree.rs")
            .replace("\r\n", "\n");
        let stray = stray_argv_const_uses(&own);
        assert!(
            stray.is_empty(),
            "read the private listing argvs only in list_worktree_records_with: {stray:?}"
        );
    }

    /// A linked worktree whose folder name holds a line feed lists under its full path
    /// with its own branch, built from git's spelling of the fixture dir (`/private/var`
    /// on macOS).
    #[cfg(unix)]
    async fn newline_path_row(row: &str, forged: bool) {
        let (_g, repo_s) = setup_repo(&format!("nl-{row}")).await;
        let records = list_worktree_records(&repo_s).await.unwrap();
        let main = records[0].path.clone();
        let base = std::path::Path::new(&main).parent().unwrap();
        let folder = if forged {
            format!("wt\nworktree {main}")
        } else {
            "wt\nx".to_string()
        };
        let path = base.join(folder).to_string_lossy().into_owned();
        let branch = format!("feat-{row}");
        run(&repo_s, &["worktree", "add", "-q", "-b", &branch, &path]).await;
        let records = list_worktree_records(&repo_s).await.unwrap();
        if !git_lists_worktrees_with_z(&repo_s).await {
            // git before 2.36 reads the plain listing, the accepted residual: the forged
            // path reads as a third record, and the line feed cuts the path short.
            eprintln!("git without worktree list -z: asserting the plain-listing residual");
            if forged {
                assert_eq!(records.len(), 3, "{records:?}");
            } else {
                assert_eq!(records.len(), 2, "{records:?}");
                assert_eq!(records[1].path, base.join("wt").to_string_lossy());
            }
            return;
        }
        assert_eq!(records.len(), 2, "{records:?}");
        assert_eq!(records[1].path, path);
        assert_eq!(records[1].branch_name(), branch);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn listing_keeps_a_line_feed_inside_a_path() {
        newline_path_row("trunc", false).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn listing_keeps_a_path_that_forges_a_record() {
        newline_path_row("forged", true).await;
    }

    #[test]
    fn is_session_worktree_matches_registry_branch_and_app_data() {
        use std::collections::HashSet;
        let registry: HashSet<String> = [normalize_wt_path(
            "C:\\Users\\me\\AppData\\Local\\app\\worktrees\\h\\sess1",
        )]
        .into_iter()
        .collect();
        let app_root = Some("c:/users/me/appdata/local/app/worktrees");

        // 1) exact registry path match (note: stored with backslashes, git emits slashes)
        let by_registry = WorktreeRecord {
            path: "C:/Users/me/AppData/Local/app/worktrees/h/sess1".into(),
            branch: Some("refs/heads/some-renamed-branch".into()),
            ..Default::default()
        };
        assert!(is_session_worktree(&by_registry, &registry, app_root));

        // 2) gd/session/* branch even if the registry is missing it
        let by_branch = WorktreeRecord {
            path: "C:/somewhere/else".into(),
            branch: Some("refs/heads/gd/session/abc".into()),
            ..Default::default()
        };
        assert!(is_session_worktree(&by_branch, &HashSet::new(), app_root));
        let by_variant = WorktreeRecord {
            path: "C:/somewhere/else".into(),
            branch: Some("refs/heads/GD/Session/abc".into()),
            ..Default::default()
        };
        assert!(is_session_worktree(&by_variant, &HashSet::new(), app_root));
        let not_prefixed = WorktreeRecord {
            path: "C:/somewhere/else".into(),
            branch: Some("refs/heads/wip/gd/session/x".into()),
            ..Default::default()
        };
        assert!(!is_session_worktree(
            &not_prefixed,
            &HashSet::new(),
            app_root
        ));

        // 3) under the app-data worktrees root even with a non-session branch
        let by_path = WorktreeRecord {
            path: "C:/Users/me/AppData/Local/app/worktrees/h/orphan".into(),
            branch: Some("refs/heads/main".into()),
            ..Default::default()
        };
        assert!(is_session_worktree(&by_path, &HashSet::new(), app_root));

        // 4) an update's throwaway `gd-update-*` checkout, hidden by that same root
        // (the branch it holds is one of the user's own, so only the path can hide it)
        let by_update = WorktreeRecord {
            path: "C:/Users/me/AppData/Local/app/worktrees/h/gd-update-1234-99".into(),
            branch: Some("refs/heads/feature".into()),
            ..Default::default()
        };
        assert!(is_session_worktree(&by_update, &HashSet::new(), app_root));

        // 5) an ordinary user worktree is NOT excluded
        let user = WorktreeRecord {
            path: "C:/repos/app-feature".into(),
            branch: Some("refs/heads/feature".into()),
            ..Default::default()
        };
        assert!(!is_session_worktree(&user, &registry, app_root));
    }

    #[test]
    fn parse_gitdir_pointer_reads_absolute_relative_and_padded_forms() {
        assert_eq!(
            parse_gitdir_pointer("gitdir: C:/repos/app/.git/worktrees/wt\n"),
            Some("C:/repos/app/.git/worktrees/wt")
        );
        assert_eq!(
            parse_gitdir_pointer("gitdir: ../repo/.git/worktrees/wt"),
            Some("../repo/.git/worktrees/wt")
        );
        // No space after the colon, and a trailing blank line.
        assert_eq!(
            parse_gitdir_pointer("gitdir:/srv/repo/.git/worktrees/wt\n\n"),
            Some("/srv/repo/.git/worktrees/wt")
        );
        assert_eq!(parse_gitdir_pointer("gitdir:\n"), None);
        assert_eq!(parse_gitdir_pointer("not a pointer file\n"), None);
        assert_eq!(parse_gitdir_pointer(""), None);
    }

    #[test]
    fn worktree_infos_handle_detached_head() {
        // A detached worktree has no `branch` line.
        let porcelain = "worktree C:/repos/app\nHEAD 462b9fc\ndetached\n";
        let got = worktree_infos(&parse_worktree_records_plain(porcelain));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].branch, "");
        assert_eq!(got[0].id, "app");
    }

    async fn run(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    /// Real-repo lifecycle: add a session worktree, see it in the parsed list,
    /// remove + prune + delete its branch. Requires git on PATH (true for dev).
    #[tokio::test]
    async fn worktree_add_list_remove_roundtrip() {
        let _base = tempfile::Builder::new()
            .prefix("gd-wt-test-")
            .tempdir()
            .expect("create temp dir");
        let base = _base.path().to_path_buf();
        let repo = base.join("repo");
        let wt = base.join("wt");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        let wt_s = wt.to_string_lossy().into_owned();

        run(&repo_s, &["init", "-q"]).await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "seed"]).await;

        run(
            &repo_s,
            &build_session_worktree_add_args("gd/session/test", &wt_s, "HEAD"),
        )
        .await;
        assert!(wt.join("a.txt").exists(), "worktree checkout has the file");

        let list = worktree_infos(&parse_plain_listing(
            &run(&repo_s, &TEST_PLAIN_LISTING_ARGV).await,
        ));
        let sess = list
            .iter()
            .find(|w| w.branch == "gd/session/test")
            .expect("session worktree is listed");
        assert_eq!(sess.id, "wt");

        run(&repo_s, &["worktree", "remove", "--force", &wt_s]).await;
        run(&repo_s, &["worktree", "prune"]).await;
        run(&repo_s, &["branch", "-D", "gd/session/test"]).await;
        let after = worktree_infos(&parse_plain_listing(
            &run(&repo_s, &TEST_PLAIN_LISTING_ARGV).await,
        ));
        assert!(
            after.iter().all(|w| w.branch != "gd/session/test"),
            "session worktree is gone after remove"
        );
    }

    /// Keep (remove worktree, retain branch) then Resume (re-add the worktree on
    /// the SAME existing branch at the SAME path) — the resumed checkout has the
    /// kept work and the branch is back in the worktree list.
    #[tokio::test]
    async fn worktree_keep_then_resume_reattaches_branch() {
        let _base = tempfile::Builder::new()
            .prefix("gd-wt-resume-")
            .tempdir()
            .expect("create temp dir");
        let base = _base.path().to_path_buf();
        let repo = base.join("repo");
        let wt = base.join("wt");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        let wt_s = wt.to_string_lossy().into_owned();

        run(&repo_s, &["init", "-q"]).await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "seed"]).await;

        // Session: worktree on a fresh branch, makes a commit (the "kept" work).
        run(
            &repo_s,
            &build_session_worktree_add_args("gd/session/keep", &wt_s, "HEAD"),
        )
        .await;
        std::fs::write(wt.join("b.txt"), "work\n").unwrap();
        run(&wt_s, &["add", "-A"]).await;
        run(&wt_s, &["commit", "-qm", "agent work"]).await;

        // Keep: drop the worktree dir, retain the branch. No --force, matching
        // production (per-turn commits leave the worktree clean).
        run(&repo_s, &["worktree", "remove", &wt_s]).await;
        assert!(!wt.exists(), "worktree dir gone after keep");

        // Resume: re-add a worktree on the EXISTING branch at the same path.
        run(&repo_s, &["worktree", "prune"]).await;
        run(&repo_s, &["worktree", "add", &wt_s, "gd/session/keep"]).await;
        assert!(
            wt.join("b.txt").exists(),
            "resumed worktree has the kept work"
        );
        let list = worktree_infos(&parse_plain_listing(
            &run(&repo_s, &TEST_PLAIN_LISTING_ARGV).await,
        ));
        assert!(
            list.iter().any(|w| w.branch == "gd/session/keep"),
            "branch is checked out in a worktree again after resume"
        );
    }

    #[test]
    fn session_worktree_add_args_suppress_tracking_before_branch_flag() {
        let args = build_session_worktree_add_args("gd/session/x", "/wt/x", "HEAD");
        assert_eq!(
            args,
            [
                "-c",
                "core.ignoreStat=false",
                "worktree",
                "add",
                "--no-track",
                "-b",
                "gd/session/x",
                "/wt/x",
                "HEAD"
            ]
        );
    }

    /// Absent or blank defaults to HEAD, rev syntax passes, and anything git would
    /// parse as an option never reaches the `worktree add` argv.
    #[test]
    fn worktree_base_ref_defaults_and_refuses_option_shapes() {
        for (input, want) in [
            (None, Some("HEAD")),
            (Some(""), Some("HEAD")),
            (Some("  "), Some("HEAD")),
            (Some(" main "), Some("main")),
            (Some("main~2"), Some("main~2")),
            (Some("origin/main"), Some("origin/main")),
            (Some("-x"), None),
            (Some("--force"), None),
            (Some(" --force"), None),
        ] {
            let got = worktree_base_ref(input);
            match want {
                Some(w) => assert_eq!(got.ok(), Some(w), "input {input:?}"),
                None => assert!(
                    matches!(got, Err(AppError::InvalidArgument(_))),
                    "input {input:?} must be refused, got {got:?}"
                ),
            }
        }
    }

    /// Under `branch.autoSetupMerge = always` a session branch created from the
    /// builder's argv has NO upstream; the control arm drops `--no-track` and must
    /// pick one up, proving the config is live in this repo.
    #[tokio::test]
    async fn session_worktree_branch_has_no_upstream_under_autosetupmerge_always() {
        let (base, repo_s) = setup_repo("no-track").await;
        run(&repo_s, &["config", "branch.autoSetupMerge", "always"]).await;

        let wt_s = base.path().join("wt").to_string_lossy().into_owned();
        run(
            &repo_s,
            &build_session_worktree_add_args("gd/session/nt", &wt_s, "HEAD"),
        )
        .await;
        // The runner pins LC_ALL=C, so git's English refusal is stable to match.
        let upstream = run_git(
            Some(&repo_s),
            &["rev-parse", "--abbrev-ref", "gd/session/nt@{upstream}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .err();
        assert!(
            matches!(&upstream, Some(AppError::Git { stderr, .. }) if stderr.contains("no upstream")),
            "session branch must have no upstream, got {upstream:?}"
        );

        let ctl_s = base.path().join("ctl").to_string_lossy().into_owned();
        let tracking: Vec<&str> = build_session_worktree_add_args("gd/session/ctl", &ctl_s, "HEAD")
            .into_iter()
            .filter(|a| *a != "--no-track")
            .collect();
        run(&repo_s, &tracking).await;
        assert!(
            !run(
                &repo_s,
                &["rev-parse", "--abbrev-ref", "gd/session/ctl@{upstream}"]
            )
            .await
            .trim()
            .is_empty(),
            "control branch without --no-track should track its base"
        );
    }

    /// A temp repo with one commit, for the `remove_worktree` tests. The returned
    /// `TempDir` owns the whole tree (worktrees included, so they're cleaned up
    /// too) and must stay alive for the test's duration.
    async fn setup_repo(marker: &str) -> (tempfile::TempDir, String) {
        let base = tempfile::Builder::new()
            .prefix(&format!("gd-wt-{marker}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = base.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        // Files backend: removal tests read loose refs, which `reftable` would not write.
        run(
            &repo_s,
            &["-c", "init.defaultRefFormat=files", "init", "-q"],
        )
        .await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "seed"]).await;
        (base, repo_s)
    }

    /// A file that somebody locked fails a delete like a folder nobody may change.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_delete_that_no_shut_folder_stops_is_told_in_the_systems_words() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().to_string_lossy().into_owned();
        // Nothing is in it, so it can be deleted as it is.
        let empty = root.path().join("empty");
        std::fs::create_dir(&empty).unwrap();
        std::fs::set_permissions(&empty, PermissionsExt::from_mode(0o555)).unwrap();
        let denied = || std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(no_access(root.path(), &denied()).is_none());
        let said = folder_not_removed(&path, denied()).await.to_string();
        let expected = format!("Couldn't remove the worktree at {path}: permission denied.");
        assert_eq!(said, expected);
        let held = std::io::Error::from(std::io::ErrorKind::ResourceBusy);
        let said = folder_not_removed(&path, held).await.to_string();
        assert!(said.contains("Close any program"), "{said}");
    }

    /// Git would mark every file it writes as one that never changes, and no look sees an edit.
    #[tokio::test]
    async fn a_sessions_worktree_shows_edits_whatever_the_settings_say() {
        let (base, repo) = setup_repo("ignore-stat").await;
        run(&repo, &["config", "core.ignoreStat", "true"]).await;
        let state = AppState::default();
        let root = base.path().join("sessions");
        let made = create_session_worktree(&state, &root, &repo, None, false).await;
        let made = made.unwrap();
        let listed = ["ls-files", "-v"];
        assert_eq!(run(&made.path, &listed).await.trim(), "H a.txt");
        run(&repo, &["worktree", "remove", &made.path]).await;
        let resumed =
            resume_session_worktree(&state, &repo, &made.path, &made.branch, &made.id, false);
        resumed.await.unwrap();
        assert_eq!(run(&made.path, &listed).await.trim(), "H a.txt");
        run(&repo, &["worktree", "remove", &made.path]).await;
        run(&repo, &["worktree", "add", &made.path, &made.branch]).await;
        assert_eq!(run(&made.path, &listed).await.trim(), "h a.txt", "control");
    }

    /// What a repository holds that a failed `worktree add` could have left.
    async fn standing(repo: &str) -> String {
        let refs = run(repo, &["for-each-ref"]).await;
        refs + &run(repo, &TEST_PLAIN_LISTING_ARGV).await
    }

    /// The one place of a test's hook. `body` runs at the end of each checkout.
    fn after_checkout(repo: &str, body: &str) {
        let hook = Path::new(repo).join(".git/hooks/post-checkout");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(&hook, &format!("#!/bin/sh\n{body}\n"));
    }

    /// Nobody would find what is left: it is listed nowhere, and the next start makes another.
    #[tokio::test]
    async fn a_session_that_doesnt_start_leaves_no_worktree_and_no_branch() {
        let (base, repo) = setup_repo("start-fails").await;
        let state = AppState::default();
        let root = base.path().join("sessions");
        let before = standing(&repo).await;
        let marker = base.path().join("ran");
        let ran = format!(
            "echo x > \"{}\"",
            marker.display().to_string().replace('\\', "/")
        );
        // The second leaves a folder that git no longer reads.
        for end in ["rm a.txt\nexit 3", "rm .git"] {
            after_checkout(&repo, &format!("{ran}\n{end}"));
            let _ = std::fs::remove_file(&marker);
            let made = create_session_worktree(&state, &root, &repo, None, false).await;
            assert!(made.is_err(), "{end}");
            assert!(marker.exists(), "control: {end}");
            assert_eq!(standing(&repo).await, before, "{end}");
            assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0, "{end}");
        }
    }

    /// A hook that always fails would let nobody work otherwise.
    #[tokio::test]
    async fn a_sessions_worktree_is_used_when_only_the_hook_failed() {
        let (base, repo) = setup_repo("session-hook-fails").await;
        let state = AppState::default();
        let root = base.path().join("sessions");
        for (body, said) in [
            ("echo\necho no install >&2\necho more\nexit 3", "no install"),
            ("exit 3", "exit code 3"),
        ] {
            after_checkout(&repo, body);
            let said = format!("The repository's post-checkout hook failed: {said}");
            let made = create_session_worktree(&state, &root, &repo, None, false).await;
            let made = made.unwrap();
            assert_eq!(made.hook_failed.as_ref(), Some(&said));
            assert!(Path::new(&made.path).join("a.txt").is_file());
            run(&repo, &["worktree", "remove", &made.path]).await;
            let resumed =
                resume_session_worktree(&state, &repo, &made.path, &made.branch, &made.id, false);
            assert_eq!(resumed.await.unwrap(), Some(said));
            let on = run(&made.path, &["symbolic-ref", "--short", "HEAD"]).await;
            assert_eq!(on.trim(), made.branch);
            run(&repo, &["worktree", "remove", &made.path]).await;
            // One that isn't whole goes, and the branch that was there stays.
            after_checkout(&repo, "rm a.txt\nexit 3");
            let resumed =
                resume_session_worktree(&state, &repo, &made.path, &made.branch, &made.id, false);
            assert!(resumed.await.is_err());
            assert!(!Path::new(&made.path).exists());
            assert!(standing(&repo).await.contains(&made.branch));
        }
        let late = hook_failure(&AppError::Timeout(600));
        assert!(late.ends_with("failed: it took too long"), "{late}");
    }

    /// Only an add with a new branch prunes then, since its entry would hold that branch. The
    /// other clears nobody's record: neither its own beside the folder nor a user's.
    #[tokio::test]
    async fn a_folder_that_cant_be_deleted_costs_a_user_no_record_without_a_branch() {
        // Root ignores directory permissions, so the read-only trick can't block the delete.
        // SAFETY: geteuid has no preconditions and cannot fail.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        for is_new in [false, true] {
            let (base, repo) = setup_repo("held-take-back").await;
            let user = add_beside(&base, &repo, "user").await;
            std::fs::rename(&user, base.path().join("away")).unwrap();
            let held = base.path().join("held");
            let path = held.to_string_lossy().into_owned();
            let (new_branch, how) = match is_new {
                true => (Some(("late", "HEAD")), &["-b", "late", &path][..]),
                false => (None, &["--detach", &path][..]),
            };
            let to_make = ToMake::read(&repo, &path, new_branch).await;
            let add = ["worktree", "add", "-q", "--lock"];
            run(&repo, &[&add[..], how].concat()).await;
            // As a delete that got only so far leaves it: git refuses to remove it.
            std::fs::remove_file(held.join(".git")).unwrap();
            let shut = held.join("shut");
            std::fs::create_dir(&shut).unwrap();
            let file = shut.join("b.txt");
            std::fs::write(&file, "held\n").unwrap();
            #[cfg(windows)]
            let _open = {
                use std::os::windows::fs::OpenOptionsExt;
                let mut options = std::fs::OpenOptions::new();
                // Others may read and write, but not delete.
                options.read(true).share_mode(3).open(&file).unwrap()
            };
            #[cfg(unix)]
            let open_mode = shut.metadata().unwrap().permissions();
            #[cfg(unix)]
            {
                let mut mode = open_mode.clone();
                mode.set_readonly(true);
                std::fs::set_permissions(&shut, mode).unwrap();
            }

            let error = to_make.take_folder_back(AppError::Timeout(600)).await;
            #[cfg(unix)]
            std::fs::set_permissions(&shut, open_mode).unwrap();
            assert!(error.to_string().contains("is still at"), "{error}");
            assert!(file.exists(), "control");
            let user = lists_beside(&repo, "user").await;
            assert_eq!(user, !is_new, "the user's record, a new branch: {is_new}");
            let own = lists_beside(&repo, "held").await;
            assert_eq!(own, !is_new, "its own record, a new branch: {is_new}");
        }
    }

    /// A killed `worktree add` keeps its entry locked, so git needs both forces.
    #[tokio::test]
    async fn a_worktree_that_ran_out_of_time_is_taken_back() {
        let (base, repo) = setup_repo("add-timeout").await;
        let state = AppState::default();
        let before = standing(&repo).await;
        let path = base.path().join("late").to_string_lossy().into_owned();
        let to_make = ToMake::read(&repo, &path, Some(("late", "HEAD"))).await;
        let args = ["worktree", "add", "-b", "late", &path];
        // `sleep` runs, so the add is past its checkout.
        let started = base.path().join("started");
        let held = started.clone();
        let shown = started.display().to_string().replace('\\', "/");
        after_checkout(&repo, &format!("echo x > \"{shown}\"\nsleep 60"));
        let add = tokio::spawn({
            let (repo, args) = (repo.clone(), args.map(str::to_string));
            async move {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD).await
            }
        });
        let reached = async {
            while !held.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(TEST_GIT_HANG_GUARD, reached)
            .await
            .expect("the hook started");
        add.abort();
        assert!(add.await.is_err_and(|e| e.is_cancelled()));
        assert_ne!(standing(&repo).await, before, "control");
        let entry = Path::new(&repo).join(".git/worktrees/late");
        let tip = run(&repo, &["rev-parse", "late"]).await;
        assert!(to_make.is_whole("late", tip.trim()).await, "past its files");
        assert!(!to_make.is_whole("late", &"0".repeat(40)).await);
        assert!(!to_make.is_whole("other", tip.trim()).await);
        // As a checkout that is cut off leaves it.
        let index = std::fs::read(entry.join("index")).unwrap();
        std::fs::remove_file(entry.join("index")).unwrap();
        assert!(!to_make.is_whole("late", tip.trim()).await, "no index");
        std::fs::write(entry.join("index"), index).unwrap();
        std::fs::write(entry.join("locked"), "initializing").unwrap();
        assert!(!to_make.is_whole("late", tip.trim()).await, "locked");
        let error = to_make.take_back(&state, AppError::Timeout(600)).await;
        assert!(matches!(error, AppError::Timeout(600)), "{error:?}");
        assert!(!Path::new(&path).exists());
        assert_eq!(standing(&repo).await, before);
    }

    /// With a hook that always fails nobody could make one otherwise.
    #[tokio::test]
    async fn a_worktree_of_the_users_stays_when_a_hook_fails() {
        let (base, repo) = setup_repo("user-hook-fails").await;
        run(&repo, &["branch", "there"]).await;
        after_checkout(&repo, "echo no install >&2\nexit 3");
        for (branch, is_new) in [("new", true), ("there", false)] {
            let path = base.path().join(branch).to_string_lossy().into_owned();
            let state = AppState::default();
            let added = git_worktree_add_user_core(&state, &repo, &path, branch, is_new, None);
            let error = added.await.unwrap_err();
            assert!(
                matches!(&error, AppError::Git { stderr, .. } if stderr.contains("no install")),
                "{error:?}"
            );
            assert!(Path::new(&path).join("a.txt").is_file(), "{branch}");
            let on = run(&path, &["symbolic-ref", "HEAD"]).await;
            assert_eq!(on.trim().strip_prefix("refs/heads/"), Some(branch));
            let listed = list_worktree_records(&repo).await.unwrap();
            assert!(listed.iter().any(|one| one.branch_name() == branch));
        }
    }

    #[tokio::test]
    async fn a_failed_worktree_add_takes_back_only_what_it_made() {
        let (base, repo) = setup_repo("add-fails").await;
        let state = AppState::default();
        run(&repo, &["branch", "there"]).await;
        let at = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        // Locked, on a drive that isn't connected.
        let away = at("away");
        run(
            &repo,
            &["worktree", "add", "-q", "--lock", "-b", "away", &away],
        )
        .await;
        std::fs::rename(&away, at("elsewhere")).unwrap();
        let before = standing(&repo).await;
        after_checkout(&repo, "exit 3");
        let add = async |name: &str, branch: &str, is_new: bool| {
            let path = at(name);
            let (args, new_branch) = match is_new {
                true => (
                    vec!["worktree", "add", "-b", branch, &path, "HEAD"],
                    Some((branch, "HEAD")),
                ),
                false => (vec!["worktree", "add", &path, branch], None),
            };
            let added = add_own_worktree(&state, &repo, &path, &args, new_branch);
            added.await.unwrap_err();
            (Path::new(&path).exists(), standing(&repo).await)
        };
        assert_eq!(add("a", "new", true).await, (false, before.clone()));
        assert_eq!(add("b", "there", false).await, (false, before.clone()));
        // Each of these was there before.
        assert_eq!(add("c", "there", true).await, (false, before.clone()));
        assert_eq!(add("away", "there", false).await, (false, before.clone()));
        let path = at("mine");
        std::fs::create_dir(&path).unwrap();
        let to_make = ToMake::read(&repo, &path, None).await;
        to_make.take_folder_back(AppError::GitNotFound).await;
        assert!(Path::new(&path).is_dir());
        // Where refs are files on a disk that ignores letter case, either name reads the other's.
        run(&repo, &["branch", "Cased"]).await;
        let to_make = ToMake::read(&repo, &at("e"), Some(("cased", "HEAD"))).await;
        to_make.take_back(&state, AppError::GitNotFound).await;
        assert!(standing(&repo).await.contains("refs/heads/Cased"));
        // The hook put a commit on the branch.
        after_checkout(
            &repo,
            "git -c core.hooksPath=/dev/null commit -q --allow-empty -m x\nexit 3",
        );
        let (is_there, after) = add("d", "moved", true).await;
        assert!(!is_there);
        assert!(after.contains("refs/heads/moved"), "{after}");
    }

    #[tokio::test]
    async fn worktree_add_refuses_session_branch_name_any_case() {
        for new_branch in [true, false] {
            let (base, repo) = setup_repo("session-branch-name").await;
            let name = "GD/Session/x";
            if !new_branch {
                run(&repo, &["branch", name]).await;
            }
            let before = run(&repo, &["for-each-ref", "refs/heads"]).await;
            let path = base.path().join("prefixed-branch");
            let result = git_worktree_add_user_core(
                &AppState::default(),
                &repo,
                &path.to_string_lossy(),
                name,
                new_branch,
                None,
            )
            .await;
            assert!(
                matches!(&result, Err(AppError::InvalidArgument(message)) if message ==
                    "\"GD/Session/x\" is in gd/session/, which is reserved for agent sessions — choose another name."),
                "{result:?}"
            );
            assert!(!path.exists());
            assert_eq!(run(&repo, &["for-each-ref", "refs/heads"]).await, before);
        }
    }

    #[tokio::test]
    async fn worktree_add_resolves_a_relative_path_against_the_repo() {
        let (_base, repo) = setup_repo("relative-path").await;
        let taken = std::path::Path::new(&repo).join("taken");
        std::fs::create_dir(&taken).unwrap();
        std::fs::write(taken.join("keep.txt"), "keep\n").unwrap();
        let result =
            git_worktree_add_user_core(&AppState::default(), &repo, "taken", "fresh", true, None)
                .await;
        assert!(
            matches!(&result, Err(AppError::InvalidArgument(message)) if
                message.contains("already exists — choose a new folder")),
            "{result:?}"
        );
        assert!(run(&repo, &["for-each-ref", "refs/heads/fresh"])
            .await
            .is_empty());
    }

    #[test]
    fn exclude_append_bytes_appends_once_with_the_file_eol() {
        let line = GITDESKTOP_WORKTREES_EXCLUDE;
        let some =
            |bytes: &[u8]| exclude_append_bytes(bytes, line).map(|b| String::from_utf8(b).unwrap());
        assert_eq!(some(b"").as_deref(), Some("/.gitdesktop/worktrees/\n"));
        assert_eq!(
            some(b"a\nb\n").as_deref(),
            Some("/.gitdesktop/worktrees/\n")
        );
        assert_eq!(
            some(b"a\r\nb").as_deref(),
            Some("\r\n/.gitdesktop/worktrees/\r\n")
        );
        assert_eq!(
            some(b"a\nb").as_deref(),
            Some("\n/.gitdesktop/worktrees/\n")
        );
        assert_eq!(some(b"# x\n/.gitdesktop/worktrees/\n"), None);
        assert_eq!(some(b"/.gitdesktop/worktrees/\r\nz"), None);
        assert_eq!(some(b"/.gitdesktop/worktrees/  "), None);
        // git keeps a leading space in the pattern, so that line isn't ours.
        assert_eq!(
            some(b"  /.gitdesktop/worktrees/\n").as_deref(),
            Some("/.gitdesktop/worktrees/\n")
        );
        // Containing the line isn't being it.
        assert!(some(b"/.gitdesktop/worktrees/x\n").is_some());
        // Non-UTF-8 content is tolerated and left as it is.
        let bytes = exclude_append_bytes(b"\xff\xfe\n", line).unwrap();
        assert_eq!(bytes, b"/.gitdesktop/worktrees/\n");
    }

    #[test]
    fn main_root_from_common_dir_gitdesktop_worktrees_anchor() {
        let root = |c: &str| main_root_from_common_dir(c);
        assert_eq!(root("C:/r/.git").as_deref(), Some("C:/r"));
        assert_eq!(root(r"C:\r\.git\").as_deref(), Some("C:/r"));
        assert_eq!(root("C:/.git").as_deref(), Some("C:"));
        assert_eq!(
            root(r"\\?\UNC\srv\share\r\.git").as_deref(),
            Some("//srv/share/r")
        );
        assert_eq!(root("/home/u/r/.git").as_deref(), Some("/home/u/r"));
        assert_eq!(root("/x/repo.git"), None);
        assert_eq!(root("/x/gitdir"), None);
        // Case survives, so a byte-exact (unfolded) compare still anchors under it.
        let mixed = root("/repos/MyRepo/.git").unwrap();
        assert_eq!(mixed, "/repos/MyRepo");
        let target = "/repos/MyRepo/.gitdesktop/worktrees/pr-7";
        assert!(inside_gitdesktop_worktrees(&mixed, target, false));
    }

    #[test]
    fn is_inside_gitdesktop_worktrees_string_shapes() {
        let inside = |root: &str, target: &str| inside_gitdesktop_worktrees(root, target, true);
        assert!(inside("C:/r", r"C:\r\.gitdesktop\worktrees\x"));
        assert!(inside("C:/r", r"c:\R\.GitDesktop\Worktrees\x"));
        assert!(inside(
            "//srv/share/r",
            r"\\srv\share\r\.gitdesktop\worktrees\x"
        ));
        assert!(inside(
            "//srv/share/r",
            r"\\?\UNC\srv\share\r\.gitdesktop\worktrees\x"
        ));
        assert!(inside("C:/r", r"\\?\C:\r\.gitdesktop\worktrees\x"));
        assert!(inside("c:", r"C:\.gitdesktop\worktrees\x"));
        assert!(inside("C:/r/", "C:/r/.gitdesktop/worktrees/x"));
        assert!(inside("C:/r", "C:/r/.gitdesktop/worktrees/x/nested"));
        assert!(inside("/home/u/r", "/home/u/r/.gitdesktop/worktrees/x"));
        assert!(inside("C:/r", "C:/r/.gitdesktop/worktrees/./x"));
        assert!(inside("C:/r", "C:/r/.gitdesktop/worktrees/x/"));
        assert!(inside("C:/r", "C:/r/./.gitdesktop//worktrees/x"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktrees/../../src"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktrees/x/../../y"));
        assert!(!inside("C:/r", "C:/r/../r/.gitdesktop/worktrees/x"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktreesX/y"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/other/y"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktrees"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktrees/"));
        assert!(!inside("C:/r", "C:/r/.gitdesktop/worktrees/./"));
        assert!(!inside("C:/r", "C:/rx/.gitdesktop/worktrees/x"));
        assert!(!inside("C:/r", "C:/other/.gitdesktop/worktrees/x"));
        assert!(!inside(
            "//srv/share/r",
            "/srv/share/r/.gitdesktop/worktrees/x"
        ));
    }

    #[test]
    fn is_inside_gitdesktop_worktrees_folds_case_only_when_asked() {
        let typed = "/home/u/r/.GitDesktop/Worktrees/pr-7";
        assert!(!inside_gitdesktop_worktrees("/home/u/r", typed, false));
        assert!(inside_gitdesktop_worktrees("/home/u/r", typed, true));
        let exact = "/home/u/r/.gitdesktop/worktrees/x";
        assert!(!inside_gitdesktop_worktrees("/home/u/R", exact, false));
        assert!(inside_gitdesktop_worktrees("/home/u/r", exact, false));
    }

    /// The typed spellings `resolve_worktree_path` passes through unnormalized.
    #[test]
    fn resolved_dot_and_trailing_slash_spellings_are_contained() {
        for typed in [
            "./.gitdesktop/worktrees/pr-7",
            ".gitdesktop/worktrees/pr-7/",
        ] {
            let resolved = resolve_worktree_path("/home/u/r", typed);
            assert!(
                is_inside_gitdesktop_worktrees("/home/u/r", &resolved),
                "{resolved}"
            );
        }
    }

    /// Only these shapes need `Path::join`, which parses drive prefixes on Windows only.
    #[cfg(windows)]
    #[test]
    fn resolved_gitdesktop_worktrees_windows_shapes() {
        let drive_relative = resolve_worktree_path(r"C:\r", r"C:.gitdesktop\worktrees\x");
        assert!(!is_inside_gitdesktop_worktrees("C:/r", &drive_relative));
        let root_relative = resolve_worktree_path(r"C:\r", r"\.gitdesktop\worktrees\x");
        assert!(!is_inside_gitdesktop_worktrees("C:/r", &root_relative));
        let drive_root = main_root_from_common_dir("C:/.git").unwrap();
        assert!(is_inside_gitdesktop_worktrees(&drive_root, &root_relative));
    }

    fn exclude_file(repo: &str) -> std::path::PathBuf {
        std::path::Path::new(repo)
            .join(".git")
            .join("info")
            .join("exclude")
    }

    fn excludes_line(repo: &str) -> bool {
        let bytes = std::fs::read(exclude_file(repo)).unwrap_or_default();
        String::from_utf8_lossy(&bytes)
            .lines()
            .any(|l| l.trim() == GITDESKTOP_WORKTREES_EXCLUDE)
    }

    async fn untracked_status(repo: &str) -> String {
        run(repo, &["status", "--porcelain", "--untracked-files=all"]).await
    }

    /// A linked worktree of `repo` at `<base>/linked`, on its own branch.
    async fn add_linked(base: &tempfile::TempDir, repo: &str) -> String {
        let linked = base.path().join("linked").to_string_lossy().into_owned();
        run(repo, &["worktree", "add", "-q", "-b", "linked-b", &linked]).await;
        linked
    }

    #[tokio::test]
    async fn ensure_gitdesktop_excluded_creates_missing_info_exclude() {
        let (_base, repo) = setup_repo("exclude-missing").await;
        std::fs::remove_dir_all(std::path::Path::new(&repo).join(".git").join("info")).ok();
        assert!(ensure_gitdesktop_excluded(&repo).await.unwrap());
        assert_eq!(
            std::fs::read(exclude_file(&repo)).unwrap(),
            b"/.gitdesktop/worktrees/\n"
        );
    }

    #[tokio::test]
    async fn ensure_gitdesktop_excluded_appends_once_and_preserves_content() {
        let (_base, repo) = setup_repo("exclude-append").await;
        std::fs::write(exclude_file(&repo), b"# x\r\n*.tmp").unwrap();
        assert!(ensure_gitdesktop_excluded(&repo).await.unwrap());
        assert!(!ensure_gitdesktop_excluded(&repo).await.unwrap());
        assert_eq!(
            std::fs::read(exclude_file(&repo)).unwrap(),
            b"# x\r\n*.tmp\r\n/.gitdesktop/worktrees/\r\n"
        );
    }

    #[tokio::test]
    async fn ensure_gitdesktop_excluded_from_linked_worktree_writes_common_dir() {
        let (base, repo) = setup_repo("exclude-linked").await;
        let linked = add_linked(&base, &repo).await;
        assert!(ensure_gitdesktop_excluded(&linked).await.unwrap());
        assert!(excludes_line(&repo));
        let own = std::path::Path::new(&repo).join(".git/worktrees/linked/info/exclude");
        assert!(!own.exists());
    }

    #[tokio::test]
    async fn worktree_add_user_into_gitdesktop_worktrees_excludes_it() {
        let (_base, repo) = setup_repo("exclude-add").await;
        let state = AppState::default();
        git_worktree_add_user_core(
            &state,
            &repo,
            ".gitdesktop/worktrees/wt1",
            "wt1",
            true,
            None,
        )
        .await
        .unwrap();
        assert!(excludes_line(&repo));
        assert_eq!(untracked_status(&repo).await, "");
    }

    #[tokio::test]
    async fn worktree_add_user_outside_gitdesktop_writes_no_exclude() {
        let (base, repo) = setup_repo("exclude-outside").await;
        let before = std::fs::read(exclude_file(&repo)).unwrap();
        let path = base.path().join("wt-out").to_string_lossy().into_owned();
        git_worktree_add_user_core(&AppState::default(), &repo, &path, "out", true, None)
            .await
            .unwrap();
        assert_eq!(std::fs::read(exclude_file(&repo)).unwrap(), before);
    }

    #[tokio::test]
    async fn worktree_add_user_survives_an_unwritable_exclude() {
        let (_base, repo) = setup_repo("exclude-unwritable").await;
        std::fs::remove_file(exclude_file(&repo)).ok();
        // POSIX git refuses an exclude path that is a directory, so there a missing file
        // in a read-only info/ makes only the app's create fail.
        // Root ignores directory permissions, so the read-only trick can't block it.
        // SAFETY: geteuid has no preconditions and cannot fail.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        // Restored on drop: a read-only dir can fail TempDir cleanup.
        #[cfg(unix)]
        let _readonly = {
            use std::os::unix::fs::PermissionsExt;
            struct Restore(std::path::PathBuf);
            impl Drop for Restore {
                fn drop(&mut self) {
                    let mode = std::fs::Permissions::from_mode(0o755);
                    std::fs::set_permissions(&self.0, mode).ok();
                }
            }
            let info = exclude_file(&repo).parent().unwrap().to_path_buf();
            std::fs::set_permissions(&info, std::fs::Permissions::from_mode(0o555)).unwrap();
            Restore(info)
        };
        #[cfg(windows)]
        std::fs::create_dir(exclude_file(&repo)).unwrap();
        let path = ".gitdesktop/worktrees/wt1";
        git_worktree_add_user_core(&AppState::default(), &repo, path, "wt1", true, None)
            .await
            .unwrap();
        assert!(std::path::Path::new(&repo).join(path).is_dir());
        assert!(!excludes_line(&repo));
    }

    #[tokio::test]
    async fn worktree_add_user_from_linked_checkout_excludes_in_common_dir() {
        let (base, repo) = setup_repo("exclude-from-linked").await;
        let linked = add_linked(&base, &repo).await;
        // git's own spelling of the main root, as the app's default path derives it.
        let main = run(&repo, &["rev-parse", "--show-toplevel"]).await;
        let target = format!("{}/.gitdesktop/worktrees/wt2", main.trim());
        git_worktree_add_user_core(&AppState::default(), &linked, &target, "wt2", true, None)
            .await
            .unwrap();
        assert!(excludes_line(&repo));
        assert_eq!(untracked_status(&repo).await, "");
    }

    #[tokio::test]
    async fn worktree_add_user_typed_under_linked_checkout_excludes_in_common_dir() {
        let (base, repo) = setup_repo("exclude-typed-linked").await;
        let linked = add_linked(&base, &repo).await;
        let path = ".gitdesktop/worktrees/wt4";
        git_worktree_add_user_core(&AppState::default(), &linked, path, "wt4", true, None)
            .await
            .unwrap();
        assert!(std::path::Path::new(&linked).join(path).is_dir());
        assert!(excludes_line(&repo));
        assert_eq!(untracked_status(&linked).await, "");
    }

    #[tokio::test]
    async fn worktree_add_user_failed_add_leaves_line_inert() {
        let (_base, repo) = setup_repo("exclude-failed-add").await;
        run(&repo, &["branch", "dup"]).await;
        let before = untracked_status(&repo).await;
        let path = ".gitdesktop/worktrees/wt3";
        let result =
            git_worktree_add_user_core(&AppState::default(), &repo, path, "dup", true, None).await;
        assert!(result.is_err(), "{result:?}");
        assert_eq!(untracked_status(&repo).await, before);
        assert!(!std::path::Path::new(&repo).join(path).exists());
    }

    /// The worktree registry as git reports it, forward-slashed + lower-cased so a
    /// `/dir-name` substring check is separator- and case-agnostic.
    async fn registry(repo: &str) -> String {
        normalize_wt_path(&run(repo, &TEST_PLAIN_LISTING_ARGV).await)
    }

    /// A forced removal of a LOCKED worktree must fully remove it — git needs
    /// `--force` twice for a locked one, and a half-removal leaves an admin entry
    /// that prune can't drop. The branch is not part of the removal here.
    #[tokio::test]
    async fn locked_worktree_force_remove_clears_registration() {
        let (base, repo_s) = setup_repo("force-locked").await;
        let wt = base.path().join("locked-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-lock", &wt_s, "HEAD"],
        )
        .await;
        run(&repo_s, &["worktree", "lock", &wt_s]).await;

        let state = AppState::default();
        let outcome = remove_worktree(&state, &repo_s, &wt_s, None, true, None)
            .await
            .expect("forced removal of a locked worktree succeeds");
        assert_eq!(outcome.branch_cleanup, BranchCleanup::NotRequested);

        assert!(!wt.exists(), "the checkout is gone from disk");
        assert!(
            !registry(&repo_s).await.contains("/locked-wt"),
            "no admin entry is left behind"
        );
        assert!(
            !run(&repo_s, &["branch", "--list", "feat-lock"])
                .await
                .trim()
                .is_empty(),
            "the branch survives a removal that wasn't asked to delete it"
        );
    }

    /// A non-forced removal git refuses over uncommitted work must surface git's
    /// error with the checkout intact — the frontend keys on that message to offer
    /// the forced retry.
    #[tokio::test]
    async fn dirty_worktree_nonforced_remove_surfaces_error() {
        let (base, repo_s) = setup_repo("dirty").await;
        let wt = base.path().join("dirty-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-dirty", &wt_s, "HEAD"],
        )
        .await;
        std::fs::write(wt.join("scratch.txt"), "wip\n").unwrap();

        let state = AppState::default();
        let err = remove_worktree(&state, &repo_s, &wt_s, None, false, None)
            .await
            .expect_err("git refuses to drop uncommitted work");

        let msg = err.to_string().to_lowercase();
        assert!(
            msg.contains("force") || msg.contains("modified") || msg.contains("untracked"),
            "error must match the frontend's escalation vocabulary: {msg}"
        );
        assert!(wt.exists(), "the dirty checkout is left on disk");
        assert!(
            registry(&repo_s).await.contains("/dirty-wt"),
            "the worktree stays registered"
        );
    }

    /// The other half of the same guard: a CLEAN but locked worktree. Nothing is
    /// dirty, yet git still refuses — the removal must report that instead of
    /// deleting the folder behind git's back and leaving an unprunable entry.
    #[tokio::test]
    async fn locked_clean_worktree_nonforced_remove_refuses() {
        let (base, repo_s) = setup_repo("locked-clean").await;
        let wt = base.path().join("clean-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-clean", &wt_s, "HEAD"],
        )
        .await;
        run(&repo_s, &["worktree", "lock", &wt_s]).await;

        let state = AppState::default();
        let err = remove_worktree(&state, &repo_s, &wt_s, None, false, None)
            .await
            .expect_err("git refuses to drop a locked worktree without --force");

        let msg = err.to_string().to_lowercase();
        assert!(msg.contains("locked"), "the lock must be named: {msg}");
        assert!(wt.exists(), "the locked checkout is left on disk");
        assert!(
            registry(&repo_s).await.contains("/clean-wt"),
            "the worktree stays registered"
        );
    }

    /// Removals of a worktree with another one in it, or in git's data for it.
    mod nested_worktree {
        use super::*;

        const APPS_PLACE: &str = ".gitdesktop/worktrees/topic";

        /// A detached worktree of the repository at `repo`, with a file no commit has.
        async fn worktree_at(repo: &str, at: &Path) {
            let at_s = at.to_string_lossy();
            run(repo, &["worktree", "add", "-q", "--detach", &at_s]).await;
            std::fs::write(at.join("draft.txt"), "only here").unwrap();
        }

        /// Has git write the paths between the worktree at `at` and its repository relative.
        async fn make_relative(at: &str) {
            let admin = admin_dir(at).await;
            let from = crate::git::junctions::common_dir(at).await.unwrap();
            let repair = [
                "-c",
                "worktree.useRelativePaths=true",
                "worktree",
                "repair",
                at,
            ];
            run(&from.to_string_lossy(), &repair).await;
            let record = std::fs::read_to_string(admin.join("gitdir")).unwrap();
            assert!(record.starts_with(".."), "fixture: {record}");
        }

        /// Whether git can write them so, from 2.48 on.
        async fn writes_relative_paths() -> bool {
            let said = run(".", &["--version"]).await;
            let mut parts = said.trim_start_matches("git version ").split('.');
            let mut next = || {
                parts
                    .next()
                    .and_then(|part| part.trim().parse::<u32>().ok())
            };
            let can = (next(), next()) >= (Some(2), Some(48));
            if !can {
                eprintln!("skipped: git before 2.48 writes only absolute worktree paths");
            }
            can
        }

        async fn hide(repo: &str, rule: &str) {
            let common = crate::git::junctions::common_dir(repo).await.unwrap();
            let info = common.join("info");
            std::fs::create_dir_all(&info).unwrap();
            std::fs::write(info.join("exclude"), rule).unwrap();
        }

        /// A worktree of a repository with the submodule `dep`, checked out: the repository, the
        /// worktree, and the submodule's folder in it.
        async fn with_submodule(marker: &str) -> (tempfile::TempDir, String, String, String) {
            let (base, repo) = setup_repo(marker).await;
            let dep = base
                .path()
                .join("dep-origin")
                .to_string_lossy()
                .into_owned();
            run(&repo, &["clone", "-q", &repo, &dep]).await;
            run(&repo, &["submodule", "add", "-q", &dep, "dep"]).await;
            run(&repo, &["commit", "-qm", "dep"]).await;
            let wt = base.path().join("wt dir").to_string_lossy().into_owned();
            run(&repo, &["worktree", "add", "-q", "-b", marker, &wt, "HEAD"]).await;
            run(&wt, &["submodule", "update", "-q", "--init"]).await;
            let sub = Path::new(&wt).join("dep").to_string_lossy().into_owned();
            hide(&sub, "/.gitdesktop").await;
            (base, repo, wt, sub)
        }

        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Kept {
            /// Where the app puts one, in the folder.
            Folder,
            /// Its record is gone.
            Pruned,
            /// Of another repository.
            Another,
            /// In a nested repository's `.git` folder.
            GitFolder,
            /// Of a submodule, in the submodule's folder.
            Submodule,
            /// In git's data for the outer worktree.
            OwnData,
            /// Of a submodule, in git's data for the outer worktree.
            Data,
            /// Of a submodule, with its record there.
            Elsewhere,
        }

        /// Copies the files of the worktree at `from` into `to`, as `cp -r` does.
        fn copy_of(from: &Path, to: &Path) {
            std::fs::create_dir_all(to).unwrap();
            for name in [".git", "a.txt"] {
                std::fs::copy(from.join(name), to.join(name)).unwrap();
            }
            std::fs::write(to.join("out.txt"), "made here").unwrap();
        }

        /// Dates the file `at` as `by` seconds older than `than`.
        fn date(at: &Path, by: u64, than: &Path) {
            let than = than.metadata().unwrap().modified().unwrap();
            let file = std::fs::File::options().write(true).open(at).unwrap();
            file.set_modified(than - Duration::from_secs(by)).unwrap();
        }

        impl Kept {
            const ALL: [Self; 8] = [
                Self::Folder,
                Self::Pruned,
                Self::Another,
                Self::GitFolder,
                Self::Submodule,
                Self::OwnData,
                Self::Data,
                Self::Elsewhere,
            ];
        }

        struct Nested {
            base: tempfile::TempDir,
            repo: String,
            wt: String,
            /// The repository that the other worktree is of.
            of: String,
            kept: PathBuf,
        }

        impl Nested {
            async fn new(place: Kept) -> Self {
                Self::with(place, false).await
            }

            async fn with(place: Kept, relative: bool) -> Self {
                let (base, repo, wt, of, kept) = match place {
                    Kept::Submodule | Kept::Data | Kept::Elsewhere => {
                        let (base, repo, wt, sub) = with_submodule("nested-sub").await;
                        let kept = match place {
                            Kept::Submodule => Path::new(&sub).join(APPS_PLACE),
                            Kept::Data => admin_dir(&sub).await.join(APPS_PLACE),
                            _ => base.path().join("far"),
                        };
                        (base, repo, wt, sub, kept)
                    }
                    _ => {
                        let (base, repo, wt) = refusal_fixture("nested").await;
                        hide(&repo, "/.gitdesktop\n/vendor\n").await;
                        let of = match place {
                            Kept::Another => base.path().join("another"),
                            Kept::GitFolder => Path::new(&wt).join("vendor"),
                            _ => PathBuf::from(&repo),
                        };
                        let kept = match place {
                            Kept::GitFolder => of.join(".git").join(APPS_PLACE),
                            // Beside its own record, so a relative pointer is `../../inner`.
                            Kept::OwnData => admin_dir(&wt).await.join("inner"),
                            _ => Path::new(&wt).join(APPS_PLACE),
                        };
                        if matches!(place, Kept::Another | Kept::GitFolder) {
                            nested_repo(&of).await;
                        }
                        (base, repo, wt, of.to_string_lossy().into_owned(), kept)
                    }
                };
                worktree_at(&of, &kept).await;
                if relative {
                    make_relative(&kept.to_string_lossy()).await;
                    make_relative(&wt).await;
                }
                if place == Kept::Pruned {
                    std::fs::remove_dir_all(admin_dir(&kept.to_string_lossy()).await).unwrap();
                }
                Self {
                    base,
                    repo,
                    wt,
                    of,
                    kept,
                }
            }

            /// The worktrees that git lists and that go along: one in the folder or in git's data
            /// for it, or with its own data there.
            async fn listed(&self) -> Vec<PathBuf> {
                let resolved = |at: &Path| dunce::canonicalize(at).unwrap();
                let folder = resolved(Path::new(&self.wt));
                let data = resolved(&admin_dir(&self.wt).await);
                let goes = |at: &Path| at.starts_with(&folder) || at.starts_with(&data);
                let mut along = Vec::new();
                for repo in [&self.repo, &self.of] {
                    let listed = list_worktree_records(repo).await.unwrap();
                    // The first one is the repository's own checkout.
                    for one in listed.iter().skip(1) {
                        let own = resolved(&admin_dir(&one.path).await);
                        let at = resolved(Path::new(&one.path));
                        if at != folder && !along.contains(&at) && (goes(&at) || goes(&own)) {
                            along.push(at);
                        }
                    }
                }
                along
            }

            async fn remove(&self, force: bool) -> AppResult<WorktreeRemoveOutcome> {
                let state = AppState::default();
                remove_worktree(&state, &self.repo, &self.wt, None, force, None).await
            }

            async fn predicted(&self) -> Option<AppError> {
                let asked = git_worktree_nested_refusal(self.repo.clone(), self.wt.clone());
                asked.await.unwrap()
            }

            fn refusal(&self, place: Kept) -> String {
                let at = dunce::canonicalize(&self.kept).unwrap();
                let at = at.display();
                match place {
                    Kept::OwnData => format!(
                        "Can't remove the worktree while another one is inside Git's data for it \
                         — remove or move the one at {at} first."
                    ),
                    // The next two have their record in what goes.
                    Kept::Data => format!(
                        "Can't remove the worktree while another one is inside Git's data for it \
                         — push the commits you need from the one at {at}, then remove it first."
                    ),
                    Kept::Submodule | Kept::GitFolder => format!(
                        "Can't remove the worktree while another one is inside its folder — push \
                         the commits you need from the one at {at}, then remove it first."
                    ),
                    Kept::Elsewhere => keeps_history(&self.kept),
                    Kept::Folder | Kept::Pruned | Kept::Another => format!(
                        "Can't remove the worktree while another one is inside its folder — \
                         remove or move the one at {at} first."
                    ),
                }
            }

            /// Nothing was removed, and the other worktree is as it was.
            async fn assert_whole(&self, case: &str) {
                let draft = std::fs::read_to_string(self.kept.join("draft.txt"));
                assert_eq!(draft.unwrap(), "only here", "{case}");
                assert!(Path::new(&self.wt).join("a.txt").is_file(), "{case}");
                assert!(
                    worktree_is_registered(&self.repo, &self.wt).await,
                    "{case}: git lists it"
                );
                run(&self.wt, &["status", "--porcelain"]).await;
            }
        }

        fn text(refused: AppError) -> String {
            match refused {
                AppError::InvalidArgument(text) => text,
                other => panic!("another kind: {other:?}"),
            }
        }

        fn shown(at: &Path) -> String {
            dunce::canonicalize(at).unwrap().display().to_string()
        }

        fn keeps_history(at: &Path) -> String {
            format!(
                "Can't remove the worktree while the one at {} keeps its history in Git's data \
                 for it — push the commits you need from that one, then remove it first.",
                shown(at)
            )
        }

        fn cut_off(at: &Path, repo: &Path) -> String {
            format!(
                "Can't remove the worktree while the one at {} may keep its history in Git's data \
                 for it. That one's link to its repository is broken: run git --work-tree=. \
                 worktree repair in its repository, which may be the one at {}, then try again.",
                shown(at),
                shown(repo)
            )
        }

        /// `at`: as git's record has it.
        fn away(at: &Path, repo: &Path) -> String {
            format!(
                "Can't remove the worktree while a locked one keeps its history in Git's data for \
                 it, and its files aren't at {} now. If it was moved, run git worktree repair in \
                 its folder. If it is gone, push the commits you need from the repository at {}, \
                 then run git --work-tree=. worktree unlock \"{}\" there. If its drive is away, \
                 connect it. Then try again.",
                at.display(),
                shown(repo),
                at.display()
            )
        }

        /// The prediction and both removals say `want`, and the worktree stays.
        async fn refuses_with(repo: &str, wt: &str, want: &str, case: &str) {
            let told = git_worktree_nested_refusal(repo.into(), wt.into()).await;
            assert_eq!(text(told.unwrap().expect(case)), want, "{case}");
            for force in [false, true] {
                let state = AppState::default();
                let refused = remove_worktree(&state, repo, wt, None, force, None).await;
                assert_eq!(
                    text(refused.expect_err(case)),
                    want,
                    "{case}, force {force}"
                );
                assert!(Path::new(wt).join("a.txt").is_file(), "{case}");
                assert!(worktree_is_registered(repo, wt).await, "{case}");
            }
        }

        const REPAIR: &str = "--work-tree=. worktree repair";
        const UNLOCK: &str = "--work-tree=. worktree unlock";

        /// Runs the git command `words` in `at`, which the refusal `told` has to name just so, with
        /// the path that `told` gives to it, if any.
        async fn follow(told: &str, words: &str, at: &str) {
            let rest = told.split_once(&format!("run git {words} "));
            let (_, rest) = rest.unwrap_or_else(|| panic!("{words}: {told}"));
            let quoted = rest
                .strip_prefix('"')
                .and_then(|it| it.split_once("\" there. "));
            let path = quoted.map(|(path, _)| path);
            assert!(path.is_some() || rest.starts_with("in "), "{words}: {told}");
            run(at, &words.split(' ').chain(path).collect::<Vec<_>>()).await;
        }

        /// Makes a commit in the worktree at `at` that no branch has, and gives its id.
        async fn unpushed_in(at: &str) -> String {
            let id = ["-c", "user.name=T", "-c", "user.email=t@t.local"];
            let commit = ["commit", "-q", "--allow-empty", "-m", "unpushed"];
            run(at, &[&id[..], &commit].concat()).await;
            run(at, &["rev-parse", "HEAD"]).await
        }

        async fn refuses(place: Kept) {
            let nested = Nested::new(place).await;
            let kept = nested.kept.to_string_lossy().into_owned();
            let mut head = None;
            if place != Kept::Pruned {
                std::fs::write(nested.kept.join("staged.txt"), "staged").unwrap();
                let id = ["-c", "user.name=T", "-c", "user.email=t@t.local"];
                let commit = [
                    &id[..],
                    &["commit", "-q", "--allow-empty", "-m", "unpushed"],
                ];
                run(&kept, &commit.concat()).await;
                run(&kept, &["add", "staged.txt"]).await;
                head = Some(run(&kept, &["rev-parse", "HEAD"]).await);
            }
            let predicted = text(nested.predicted().await.expect("predicted"));
            assert_eq!(predicted, nested.refusal(place), "{place:?}");
            for force in [false, true] {
                let case = format!("{place:?}, force {force}");
                let refused = nested.remove(force).await.expect_err(&case);
                assert_eq!(text(refused), predicted, "{case}");
                nested.assert_whole(&case).await;
                if let Some(head) = &head {
                    let now = run(&kept, &["rev-parse", "HEAD^{commit}"]).await;
                    assert_eq!(&now, head, "{case}");
                    let status = run(&kept, &["status", "--porcelain"]).await;
                    assert_eq!(status, "A  staged.txt\n?? draft.txt\n", "{case}");
                }
            }
            drop(nested.base);
        }

        #[tokio::test]
        async fn one_in_the_folder_refuses() {
            refuses(Kept::Folder).await;
        }

        #[tokio::test]
        async fn one_whose_record_is_gone_refuses() {
            refuses(Kept::Pruned).await;
        }

        #[tokio::test]
        async fn one_of_another_repository_refuses() {
            refuses(Kept::Another).await;
        }

        #[tokio::test]
        async fn one_in_a_nested_git_folder_refuses() {
            refuses(Kept::GitFolder).await;
        }

        #[tokio::test]
        async fn one_of_a_submodule_in_its_folder_refuses() {
            refuses(Kept::Submodule).await;
        }

        #[tokio::test]
        async fn one_in_gits_data_refuses() {
            refuses(Kept::Data).await;
        }

        #[tokio::test]
        async fn one_of_the_repository_in_gits_data_refuses() {
            refuses(Kept::OwnData).await;
        }

        #[tokio::test]
        async fn one_elsewhere_with_its_record_there_refuses() {
            refuses(Kept::Elsewhere).await;
        }

        /// `worktree.useRelativePaths` for both worktrees.
        #[tokio::test]
        async fn one_with_relative_paths_refuses() {
            if !writes_relative_paths().await {
                return;
            }
            for place in [Kept::Folder, Kept::OwnData, Kept::Data, Kept::Elsewhere] {
                let nested = Nested::with(place, true).await;
                let predicted = text(nested.predicted().await.expect("predicted"));
                assert_eq!(predicted, nested.refusal(place), "{place:?}");
                for force in [false, true] {
                    let refused = nested.remove(force).await.expect_err("refused");
                    assert_eq!(text(refused), predicted, "{place:?}, force {force}");
                    nested.assert_whole(&format!("{place:?}, relative")).await;
                }
            }
        }

        /// Git's own list says which worktrees there are.
        #[tokio::test]
        async fn every_worktree_that_git_lists_there_refuses() {
            for relative in [false, true] {
                if relative && !writes_relative_paths().await {
                    return;
                }
                for place in Kept::ALL {
                    let case = format!("{place:?}, relative {relative}");
                    let nested = Nested::with(place, relative).await;
                    // Deeper than any other one, so that it would be told first.
                    let wt = Path::new(&nested.wt);
                    copy_of(wt, &wt.join(".gitdesktop/copy/a/b/c/d"));
                    let listed = nested.listed().await;
                    // Without a record git lists none.
                    let expected = usize::from(place != Kept::Pruned);
                    assert_eq!(listed.len(), expected, "{case}: {listed:?}");
                    for at in listed {
                        let refused = nested.remove(true).await.expect_err(&case);
                        let told = text(refused);
                        let ends = [' ', ','].map(|end| format!(" {}{end}", at.display()));
                        assert!(ends.iter().any(|at| told.contains(at)), "{case}: {told}");
                        assert!(at.join("draft.txt").is_file(), "{case}");
                    }
                }
            }
        }

        /// Nothing but files goes with a copy of the worktree that lies in it.
        #[tokio::test]
        async fn a_copy_of_a_worktree_in_itself_goes() {
            let can_be_relative = writes_relative_paths().await;
            for force in [false, true] {
                for layout in [
                    "fresh",
                    "as old",
                    "a second older",
                    "relative",
                    "relative, a second older",
                    "moved by git since",
                    "link",
                ] {
                    let is_relative = layout.starts_with("relative");
                    if is_relative && !can_be_relative {
                        continue;
                    }
                    let (base, repo, mut wt) = refusal_fixture("nested-copy").await;
                    hide(&repo, "/build").await;
                    if is_relative {
                        make_relative(&wt).await;
                    }
                    let own = Path::new(&wt).join(".git");
                    let build = Path::new(&wt).join("build");
                    let copy = build.join(".git");
                    if layout == "link" {
                        std::fs::create_dir(&build).unwrap();
                        std::fs::write(build.join("out.txt"), "made here").unwrap();
                        #[cfg(windows)]
                        let made = std::os::windows::fs::symlink_file(own, copy);
                        #[cfg(unix)]
                        let made = std::os::unix::fs::symlink(own, copy);
                        if let Err(e) = made {
                            assert!(std::env::var_os("CI").is_none(), "CI must make it: {e}");
                            eprintln!("skipped: can't make a link here: {e}");
                            continue;
                        }
                    } else {
                        copy_of(Path::new(&wt), &build);
                        let made = admin_dir(&wt).await.join("commondir");
                        if layout == "as old" {
                            date(&copy, 0, &own);
                        } else if layout.ends_with("a second older") {
                            date(&copy, 1, &made);
                        } else if layout == "moved by git since" {
                            date(&made, 60, &made);
                            date(&copy, 0, &made);
                            let to = base.path().join("wt 2").to_string_lossy().into_owned();
                            run(&repo, &["worktree", "move", &wt, &to]).await;
                            wt = to;
                        }
                    }
                    let status = run(&wt, &["status", "--porcelain"]).await;
                    assert_eq!(status, "", "{layout}: fixture");
                    goes(&repo, &wt, force).await;
                }
            }
        }

        /// Work can go on in each of these, though the record is another one's by now.
        #[tokio::test]
        async fn one_whose_record_names_another_worktree_refuses() {
            let can_be_relative = writes_relative_paths().await;
            for case in [
                "its name was given again",
                "another one is at its old place",
                "git gave it up for a copy",
                "the new one of its name is around it",
                "relative, the new one of its name is around it",
                "it was copied there",
            ] {
                let is_relative = case.starts_with("relative");
                if is_relative && !can_be_relative {
                    continue;
                }
                let (base, repo, wt) = refusal_fixture("nested-given").await;
                hide(&repo, "/in").await;
                let kept = Path::new(&wt).join("in/old");
                let far = base.path().join("far");
                let aside = base.path().join("aside");
                let add = async |at: &Path| {
                    let at = at.to_string_lossy();
                    run(&repo, &["worktree", "add", "-q", "-f", "--detach", &at]).await;
                };
                // The worktree that has the record in the end.
                let newer = match case {
                    "its name was given again" => {
                        worktree_at(&repo, &far).await;
                        std::fs::rename(&far, &aside).unwrap();
                        run(&repo, &["worktree", "prune"]).await;
                        let again = base.path().join("b/far");
                        add(&again).await;
                        again
                    }
                    "another one is at its old place" => {
                        worktree_at(&repo, &far).await;
                        std::fs::rename(&far, &aside).unwrap();
                        add(&far).await;
                        far
                    }
                    "git gave it up for a copy" => {
                        worktree_at(&repo, &far).await;
                        std::fs::rename(&far, &aside).unwrap();
                        copy_of(&aside, &base.path().join("copy"));
                        let copy = base.path().join("copy");
                        run(&repo, &["worktree", "repair", &copy.to_string_lossy()]).await;
                        copy
                    }
                    "it was copied there" => {
                        worktree_at(&repo, &far).await;
                        copy_of(&far, &aside);
                        far
                    }
                    _ => {
                        if is_relative {
                            make_relative(&wt).await;
                        }
                        std::fs::rename(&wt, &aside).unwrap();
                        run(&repo, &["worktree", "prune"]).await;
                        add(Path::new(&wt)).await;
                        if is_relative {
                            make_relative(&wt).await;
                        }
                        let made = admin_dir(&wt).await.join("commondir");
                        date(&aside.join(".git"), 60, &made);
                        PathBuf::from(&wt)
                    }
                };
                std::fs::create_dir(Path::new(&wt).join("in")).unwrap();
                std::fs::rename(&aside, &kept).unwrap();
                std::fs::write(kept.join("draft.txt"), "only here").unwrap();
                let read = |at: &Path| std::fs::read(at.join(".git")).unwrap();
                assert_eq!(read(&kept), read(&newer), "{case}: fixture");
                assert!(
                    worktree_is_registered(&repo, &newer.to_string_lossy()).await,
                    "{case}: fixture"
                );
                refuses_over(&repo, &wt, &kept, case).await;
            }
        }

        /// Its `.git` file has the very text of the removed one's, but the record names it.
        #[tokio::test]
        async fn a_copy_that_git_made_the_worktree_refuses() {
            let (_base, repo, wt) = refusal_fixture("nested-repaired").await;
            hide(&repo, "/in").await;
            let kept = Path::new(&wt).join("in/new");
            copy_of(Path::new(&wt), &kept);
            run(&repo, &["worktree", "repair", &kept.to_string_lossy()]).await;
            std::fs::write(kept.join("draft.txt"), "only here").unwrap();
            let read = |at: &Path| std::fs::read(at.join(".git")).unwrap();
            assert_eq!(read(&kept), read(Path::new(&wt)), "fixture");
            assert!(worktree_is_registered(&repo, &kept.to_string_lossy()).await);
            refuses_over(&repo, &wt, &kept, "repaired").await;
        }

        /// Neither removal of `wt` goes through, for the worktree at `kept` in it.
        async fn refuses_over(repo: &str, wt: &str, kept: &Path, case: &str) {
            let at = dunce::canonicalize(kept).unwrap();
            let want = format!(
                "inside its folder — remove or move the one at {} ",
                at.display()
            );
            for force in [false, true] {
                let state = AppState::default();
                let refused = remove_worktree(&state, repo, wt, None, force, None).await;
                let told = text(refused.expect_err(case));
                assert!(told.contains(&want), "{case}, force {force}: {told}");
                assert!(kept.join("draft.txt").is_file(), "{case}");
            }
        }

        /// Git works on in it, though its record names the old place. One whose record spells its
        /// place through a link reads much the same.
        #[tokio::test]
        async fn a_worktree_that_was_moved_there_by_hand_refuses() {
            for case in [
                "moved",
                "locked",
                "beside a copy",
                "through a link",
                "within",
            ] {
                let (base, repo, mut wt) = refusal_fixture("nested-moved").await;
                hide(&repo, "/in").await;
                let far = base.path().join("far");
                let far_s = far.to_string_lossy().into_owned();
                let mut kept = Path::new(&wt).join("in/far");
                std::fs::create_dir(Path::new(&wt).join("in")).unwrap();
                match case {
                    "through a link" => {
                        let around = base.path().join("around");
                        #[cfg(windows)]
                        crate::test_junction::make_junction(&around, Path::new(&wt));
                        #[cfg(unix)]
                        std::os::unix::fs::symlink(&wt, &around).unwrap();
                        let through = around.join("in/far");
                        worktree_at(&repo, &through).await;
                        // Git may have written the resolved one.
                        let record = admin_dir(&kept.to_string_lossy()).await.join("gitdir");
                        let spelled = format!("{}/.git\n", through.display()).replace('\\', "/");
                        std::fs::write(record, spelled).unwrap();
                    }
                    "within" => {
                        // The worktree goes into a new folder of its own name.
                        worktree_at(&repo, &far).await;
                        let aside = base.path().join("aside");
                        std::fs::rename(&far, &aside).unwrap();
                        std::fs::create_dir(&far).unwrap();
                        kept = far.join("old");
                        std::fs::rename(&aside, &kept).unwrap();
                        wt = far_s;
                    }
                    _ => {
                        worktree_at(&repo, &far).await;
                        if case == "locked" {
                            run(&repo, &["worktree", "lock", &far_s]).await;
                        }
                        std::fs::rename(&far, &kept).unwrap();
                        if case == "beside a copy" {
                            let wt = Path::new(&wt);
                            copy_of(wt, &wt.join("in/copy/a/b"));
                        }
                    }
                }
                refuses_over(&repo, &wt, &kept, case).await;
                let status = run(&kept.to_string_lossy(), &["status", "--porcelain"]).await;
                assert_eq!(status, "?? draft.txt\n", "{case}: git still works there");
            }
        }

        /// Git keeps the record of a locked one, whatever became of its folder.
        #[tokio::test]
        async fn a_locked_one_without_its_git_file_refuses() {
            for place in [Kept::Submodule, Kept::Folder, Kept::OwnData, Kept::Data] {
                let nested = Nested::new(place).await;
                let kept = nested.kept.to_string_lossy().into_owned();
                run(&nested.of, &["worktree", "lock", &kept]).await;
                std::fs::remove_file(nested.kept.join(".git")).unwrap();
                let predicted = text(nested.predicted().await.expect("predicted"));
                let want = match place {
                    Kept::Submodule | Kept::Data => {
                        cut_off(&nested.kept, &admin_dir(&nested.of).await)
                    }
                    _ => nested.refusal(place),
                };
                assert_eq!(predicted, want, "{place:?}");
                for force in [false, true] {
                    let refused = nested.remove(force).await.expect_err("refused");
                    assert_eq!(text(refused), predicted, "{place:?}, force {force}");
                    nested.assert_whole(&format!("{place:?}, locked")).await;
                }
                run(&nested.of, &["worktree", "unlock", &kept]).await;
                let told = nested.predicted().await;
                assert!(told.is_none(), "{place:?}, unlocked: {told:?}");
                if matches!(place, Kept::Folder | Kept::OwnData) {
                    run(&nested.of, &["worktree", "lock", &kept]).await;
                    assert!(nested.predicted().await.is_some(), "control");
                    std::fs::remove_dir_all(&nested.kept).unwrap();
                    std::fs::create_dir(&nested.kept).unwrap();
                    goes(&nested.repo, &nested.wt, false).await;
                }
            }
        }

        /// Git keeps the record, and makes the `.git` file again.
        #[tokio::test]
        async fn a_locked_one_that_lost_its_git_file_refuses_after_a_repair_too() {
            for place in [Kept::Submodule, Kept::Data, Kept::Elsewhere] {
                let nested = Nested::new(place).await;
                let kept = nested.kept.to_string_lossy().into_owned();
                std::fs::write(nested.kept.join("staged.txt"), "staged").unwrap();
                run(&kept, &["add", "staged.txt"]).await;
                let head = run(&kept, &["rev-parse", "HEAD"]).await;
                let store = admin_dir(&nested.of).await;
                run(&nested.of, &["worktree", "lock", &kept]).await;
                std::fs::remove_file(nested.kept.join(".git")).unwrap();
                let refuses_with = async |want: &str| {
                    assert_eq!(
                        text(nested.predicted().await.expect("told")),
                        want,
                        "{place:?}"
                    );
                    for force in [false, true] {
                        let refused = nested.remove(force).await.expect_err("refused");
                        assert_eq!(text(refused), want, "{place:?}, force {force}");
                        nested.assert_whole(&format!("{place:?}")).await;
                    }
                };
                let want = cut_off(&nested.kept, &store);
                refuses_with(&want).await;
                follow(&want, REPAIR, &store.to_string_lossy()).await;
                assert_eq!(run(&kept, &["rev-parse", "HEAD"]).await, head, "{place:?}");
                let status = run(&kept, &["status", "--porcelain"]).await;
                assert_eq!(status, "A  staged.txt\n?? draft.txt\n", "{place:?}");
                refuses_with(&nested.refusal(place)).await;
            }
        }

        /// It works on in its new folder, and its record goes with the outer one.
        #[tokio::test]
        async fn a_locked_one_that_was_moved_by_hand_refuses_after_a_repair_too() {
            for place in [
                Kept::GitFolder,
                Kept::Submodule,
                Kept::Data,
                Kept::Elsewhere,
            ] {
                let case = &format!("{place:?}");
                let nested = Nested::new(place).await;
                let kept = nested.kept.to_string_lossy().into_owned();
                let head = unpushed_in(&kept).await;
                run(&nested.of, &["worktree", "lock", &kept]).await;
                let store = match place {
                    Kept::GitFolder => PathBuf::from(&nested.of),
                    _ => admin_dir(&nested.of).await,
                };
                let recorded = dunce::canonicalize(&nested.kept).unwrap();
                let moved = nested.base.path().join("out");
                std::fs::rename(&nested.kept, &moved).unwrap();
                let moved_s = moved.to_string_lossy().into_owned();
                let is_whole = async || {
                    assert_eq!(run(&moved_s, &["rev-parse", "HEAD"]).await, head, "{case}");
                    let status = run(&moved_s, &["status", "--porcelain"]).await;
                    assert_eq!(status, "?? draft.txt\n", "{case}");
                };
                let want = away(&recorded, &store);
                refuses_with(&nested.repo, &nested.wt, &want, case).await;
                is_whole().await;
                follow(&want, "worktree repair", &moved_s).await;
                let want = keeps_history(&moved);
                refuses_with(&nested.repo, &nested.wt, &want, case).await;
                is_whole().await;
            }
        }

        #[tokio::test]
        async fn a_locked_one_that_is_gone_refuses_until_it_is_unlocked() {
            for place in [
                Kept::GitFolder,
                Kept::Submodule,
                Kept::Data,
                Kept::Elsewhere,
            ] {
                let case = &format!("{place:?}");
                let nested = Nested::new(place).await;
                let kept = nested.kept.to_string_lossy().into_owned();
                run(&nested.of, &["worktree", "lock", &kept]).await;
                let store = match place {
                    Kept::GitFolder => PathBuf::from(&nested.of),
                    _ => admin_dir(&nested.of).await,
                };
                let recorded = dunce::canonicalize(&nested.kept).unwrap();
                std::fs::remove_dir_all(&nested.kept).unwrap();
                let want = away(&recorded, &store);
                refuses_with(&nested.repo, &nested.wt, &want, case).await;
                // As the place of a drive that is away.
                std::fs::create_dir(&nested.kept).unwrap();
                refuses_with(&nested.repo, &nested.wt, &want, case).await;
                if place != Kept::Elsewhere {
                    std::fs::remove_dir(&nested.kept).unwrap();
                }
                follow(&want, UNLOCK, &store.to_string_lossy()).await;
                // Git's unforced removal keeps one that has a submodule.
                goes(&nested.repo, &nested.wt, place != Kept::GitFolder).await;
            }
        }

        /// Git can't run in the submodule's data then without the word that the refusals name.
        #[tokio::test]
        async fn the_way_out_works_while_the_submodules_folder_is_gone() {
            let plain_fails = async |store: &str, words: &[&str]| {
                let ran = run_git(Some(store), words, TEST_GIT_HANG_GUARD).await;
                let why = ran.err().expect("control: the plain one").to_string();
                assert!(why.contains("cannot chdir to"), "{words:?}: {why}");
            };
            for case in ["locked and gone", "cut off"] {
                let (base, repo, wt, sub) = with_submodule("nested-sub-gone").await;
                let store = admin_dir(&sub).await;
                let store_s = store.to_string_lossy().into_owned();
                let kept = match case {
                    "cut off" => base.path().join("far"),
                    _ => Path::new(&sub).join(APPS_PLACE),
                };
                let kept_s = kept.to_string_lossy().into_owned();
                worktree_at(&sub, &kept).await;
                let head = unpushed_in(&kept_s).await;
                if case == "cut off" {
                    std::fs::write(kept.join(".git"), "").unwrap();
                    std::fs::remove_dir_all(&sub).unwrap();
                    let want = cut_off(&kept, &store);
                    refuses_with(&repo, &wt, &want, case).await;
                    plain_fails(&store_s, &["worktree", "repair"]).await;
                    follow(&want, REPAIR, &store_s).await;
                    assert_eq!(run(&kept_s, &["rev-parse", "HEAD"]).await, head);
                    let status = run(&kept_s, &["status", "--porcelain"]).await;
                    assert_eq!(status, "?? draft.txt\n");
                    refuses_with(&repo, &wt, &keeps_history(&kept), case).await;
                } else {
                    run(&sub, &["worktree", "lock", &kept_s]).await;
                    let recorded = dunce::canonicalize(&kept).unwrap();
                    std::fs::remove_dir_all(&sub).unwrap();
                    let want = away(&recorded, &store);
                    refuses_with(&repo, &wt, &want, case).await;
                    plain_fails(&store_s, &["worktree", "unlock", &kept_s]).await;
                    follow(&want, UNLOCK, &store_s).await;
                    goes(&repo, &wt, true).await;
                }
            }
        }

        /// Then its place resolves to another one than git has on record.
        #[tokio::test]
        async fn a_locked_one_that_is_gone_below_a_new_link_is_told_as_git_has_it() {
            for force in [false, true] {
                let (base, repo, wt) = refusal_fixture("nested-relinked").await;
                hide(&repo, "/inner").await;
                let inner = Path::new(&wt).join("inner");
                nested_repo(&inner).await;
                let inner_s = inner.to_string_lossy().into_owned();
                let top = base.path().join("top");
                let kept = top.join("deep/far");
                worktree_at(&inner_s, &kept).await;
                run(&inner_s, &["worktree", "lock", &kept.to_string_lossy()]).await;
                let recorded = dunce::canonicalize(&kept).unwrap();

                let moved = base.path().join("moved");
                std::fs::rename(&top, &moved).unwrap();
                #[cfg(windows)]
                crate::test_junction::make_junction(&top, &moved);
                #[cfg(unix)]
                std::os::unix::fs::symlink(&moved, &top).unwrap();
                std::fs::remove_dir_all(moved.join("deep")).unwrap();
                let resolved = crate::git::submodule::resolve_lenient(&recorded).unwrap();
                assert!(
                    resolved.ends_with("moved/deep/far"),
                    "control: {resolved:?}"
                );

                let want = away(&recorded, &inner);
                refuses_with(&repo, &wt, &want, "below a link").await;
                follow(&want, UNLOCK, &inner_s).await;
                goes(&repo, &wt, force).await;
            }
        }

        /// Emptied, as a crash can leave the file. Its record stays, so only its files go.
        #[tokio::test]
        async fn one_of_the_repository_whose_git_file_names_nothing_refuses() {
            for place in [Kept::Folder, Kept::OwnData] {
                let nested = Nested::new(place).await;
                std::fs::write(nested.kept.join(".git"), "").unwrap();
                let want = nested.refusal(place);
                assert_eq!(text(nested.predicted().await.expect("told")), want);
                for force in [false, true] {
                    let refused = nested.remove(force).await.expect_err("refused");
                    assert_eq!(text(refused), want, "{place:?}, force {force}");
                    nested.assert_whole(&format!("{place:?}")).await;
                }
            }
        }

        /// A bare repository beside a `.git` file that names it, with its worktrees around it.
        #[tokio::test]
        async fn one_of_a_bare_repository_that_a_git_file_names_refuses_wherever_it_is() {
            let (base, repo, wt) = refusal_fixture("nested-bare").await;
            hide(&repo, "/lay").await;
            let lay = Path::new(&wt).join("lay");
            let bare = lay.join(".bare").to_string_lossy().into_owned();
            run(&repo, &["clone", "-q", "--bare", &repo, &bare]).await;
            std::fs::write(lay.join(".git"), "gitdir: ./.bare\n").unwrap();
            let lay_s = lay.to_string_lossy().into_owned();
            let main = lay.join("main");
            worktree_at(&lay_s, &main).await;
            let refuses_with = async |want: &str| {
                let told = git_worktree_nested_refusal(repo.clone(), wt.clone()).await;
                assert_eq!(text(told.unwrap().expect("told")), want);
                for force in [false, true] {
                    let state = AppState::default();
                    let refused = remove_worktree(&state, &repo, &wt, None, force, None).await;
                    assert_eq!(text(refused.expect_err("refused")), want, "force {force}");
                }
            };
            let in_folder = format!(
                "Can't remove the worktree while another one is inside its folder — push the \
                 commits you need from the one at {}, then remove it first.",
                shown(&main)
            );
            refuses_with(&in_folder).await;
            let far = base.path().join("far").to_string_lossy().into_owned();
            run(&lay_s, &["worktree", "move", &main.to_string_lossy(), &far]).await;
            refuses_with(&keeps_history(Path::new(&far))).await;
            run(&lay_s, &["worktree", "remove", "--force", &far]).await;
            goes(&repo, &wt, false).await;
        }

        /// The log of a branch called like a record holds a commit's subject, whose `..` lead a
        /// verbatim path (Windows) to any file. Elsewhere the system looks for the names before
        /// them, and finds nothing.
        #[tokio::test]
        async fn a_branchs_log_that_reads_as_a_record_isnt_followed() {
            for force in [false, true] {
                let (_base, repo, wt) = refusal_fixture("nested-log").await;
                hide(&repo, "/inner").await;
                let inner = Path::new(&wt).join("inner");
                nested_repo(&inner).await;
                let inner_s = inner.to_string_lossy().into_owned();
                let entry = ".git/logs/refs/heads/worktrees/b";
                // Followed, it leads back.
                std::fs::create_dir(inner.join("tracked")).unwrap();
                std::fs::write(inner.join("tracked/x"), format!("gitdir: ../{entry}\n")).unwrap();
                run(&inner_s, &["checkout", "-q", "-b", "worktrees/b/gitdir"]).await;
                run(&inner_s, &["add", "-A"]).await;
                run(&inner_s, &["commit", "-qm", "tracked"]).await;
                let subject = "fix a/../../../../../../../tracked/x";
                run(&inner_s, &["commit", "-q", "--amend", "-m", subject]).await;
                let log = std::fs::read_to_string(inner.join(entry).join("gitdir")).unwrap();
                assert!(log.trim_end().ends_with(subject), "fixture: {log}");
                goes(&repo, &wt, force).await;
            }
        }

        /// Tracked files called like those of a locked record.
        #[tokio::test]
        async fn a_projects_own_files_called_like_a_record_go() {
            for named in ["../../../absent/readme", "../../../absent/.git"] {
                let (_base, repo, wt) = refusal_fixture("nested-tracked").await;
                let entry = Path::new(&wt).join("worktrees/example");
                std::fs::create_dir_all(&entry).unwrap();
                std::fs::write(entry.join("gitdir"), format!("{named}\n")).unwrap();
                std::fs::write(entry.join("locked"), "").unwrap();
                run(&wt, &["add", "-A"]).await;
                run(&wt, &["commit", "-qm", "example"]).await;
                goes(&repo, &wt, false).await;
            }
        }

        /// Followed, each would lead to a worktree that leads back to it.
        #[tokio::test]
        async fn a_tracked_file_called_like_a_record_isnt_followed() {
            for around in ["alone", "in a store", "locked"] {
                for spelled in ["absolute", "relative", "as on the network"] {
                    if spelled == "as on the network" && !cfg!(windows) {
                        continue;
                    }
                    let (base, repo, wt) = refusal_fixture("nested-followed").await;
                    let far = base.path().join("far");
                    worktree_at(&repo, &far).await;
                    let docs = Path::new(&wt).join("docs");
                    let entry = docs.join("worktrees/a");
                    std::fs::create_dir_all(&entry).unwrap();
                    let as_git = |at: &Path| at.display().to_string().replace('\\', "/");
                    let place = match spelled {
                        "absolute" => format!("{}/.git\n", as_git(&far)),
                        "relative" => "../../../../far/.git\n".to_string(),
                        _ => format!("//?/{}/.git\n", as_git(&far)),
                    };
                    std::fs::write(entry.join("gitdir"), place).unwrap();
                    std::fs::write(far.join(".git"), format!("gitdir: {}\n", as_git(&entry)))
                        .unwrap();
                    if around != "alone" {
                        std::fs::write(docs.join("HEAD"), "ref: refs/heads/main\n").unwrap();
                        std::fs::create_dir(docs.join("objects")).unwrap();
                        std::fs::write(docs.join("objects/a.txt"), "a\n").unwrap();
                    }
                    if around == "locked" {
                        std::fs::write(entry.join("locked"), "").unwrap();
                    }
                    run(&wt, &["add", "-A"]).await;
                    run(&wt, &["commit", "-qm", "docs"]).await;
                    let tracked = run(&wt, &["ls-files", "docs/worktrees/a/gitdir"]).await;
                    assert!(!tracked.is_empty(), "fixture");
                    goes(&repo, &wt, false).await;
                    assert!(far.join("draft.txt").is_file(), "{around}, {spelled}");
                }
            }
        }

        /// Git's own files for these branches lie where a record's would.
        #[tokio::test]
        async fn a_repository_with_a_branch_called_like_a_record_goes() {
            for force in [false, true] {
                let (_base, repo, wt) = refusal_fixture("nested-branch").await;
                hide(&repo, "/inner").await;
                let inner = Path::new(&wt).join("inner");
                nested_repo(&inner).await;
                let inner_s = inner.to_string_lossy().into_owned();
                for name in ["worktrees/a/gitdir", "worktrees/a/locked"] {
                    run(&inner_s, &["branch", name]).await;
                    for kept in ["refs/heads", "logs/refs/heads"] {
                        let file = inner.join(".git").join(kept).join(name);
                        assert!(file.is_file(), "fixture: {file:?}");
                    }
                }
                goes(&repo, &wt, force).await;
            }
        }

        /// The app is in a worktree with an ordinary path, and git's folder isn't text.
        #[cfg(target_os = "linux")]
        #[tokio::test]
        async fn one_in_gits_data_whose_path_isnt_utf_8_refuses() {
            use crate::git::runner::TestGitEnv;
            use std::os::unix::ffi::OsStrExt;
            let (base, first) = setup_repo("nested-bytes").await;
            let place = base.path().join(std::ffi::OsStr::from_bytes(b"git\xff"));
            std::fs::create_dir(&place).unwrap();
            let repo = place.join("repo");
            std::fs::rename(&first, &repo).unwrap();
            let git = |args: &[&std::ffi::OsStr]| {
                let mut git = std::process::Command::new("git");
                let ran = git.test_git_env().arg("-C").arg(&repo).args(args).output();
                let ran = ran.unwrap();
                assert!(
                    ran.status.success(),
                    "{}",
                    String::from_utf8_lossy(&ran.stderr)
                );
            };
            let add = |at: &Path| {
                let words = ["worktree", "add", "-q", "--detach"].map(std::ffi::OsStr::new);
                git(&[&words[..], &[at.as_os_str()]].concat());
            };
            let (here, wt) = (base.path().join("here"), base.path().join("wt"));
            add(&here);
            add(&wt);
            let kept = repo.join(".git/worktrees/wt/inner");
            add(&kept);
            std::fs::write(kept.join("draft.txt"), "only here").unwrap();
            let (here, wt) = (here.to_string_lossy(), wt.to_string_lossy());
            for case in ["whole", "locked, without its `.git`"] {
                if case != "whole" {
                    let words = ["worktree", "lock"].map(std::ffi::OsStr::new);
                    git(&[&words[..], &[kept.as_os_str()]].concat());
                    std::fs::remove_file(kept.join(".git")).unwrap();
                }
                for force in [false, true] {
                    let state = AppState::default();
                    let refused = remove_worktree(&state, &here, &wt, None, force, None).await;
                    let told = text(refused.expect_err(case));
                    assert!(
                        told.contains("inside Git's data for it — remove or move"),
                        "{case}: {told}"
                    );
                    assert!(kept.join("draft.txt").is_file(), "{case}, force {force}");
                }
            }
            let same = |entry: &Path, folder: &Path| {
                let read = crate::git::junctions::recorded_folder(entry, Path::new("/"));
                let recorded = read.unwrap().unwrap().canonicalize().unwrap();
                assert_eq!(recorded, folder.canonicalize().unwrap());
            };
            same(&repo.join(".git/worktrees/inner"), &kept);
            // A relative record is read from the entry, whose path has that name in it.
            let entry = repo.join(".git/worktrees/wt");
            std::fs::write(entry.join("gitdir"), "../../../../../wt/.git\n").unwrap();
            same(&entry, Path::new(&*wt));
            let told = git_worktree_nested_refusal(here.to_string(), wt.to_string()).await;
            assert!(told.unwrap().is_some(), "with a relative record");
        }

        /// The repository that has the record was moved, and nobody repaired the worktree yet.
        #[tokio::test]
        async fn one_elsewhere_whose_repository_was_moved_refuses_until_it_is_removed() {
            for case in ["a repository in the folder", "the project of a submodule"] {
                let is_in_folder = case == "a repository in the folder";
                let (base, mut repo, wt, of) = match is_in_folder {
                    true => {
                        let (base, repo, wt) = refusal_fixture("nested-renamed").await;
                        hide(&repo, "/inner*").await;
                        let inner = Path::new(&wt).join("inner");
                        nested_repo(&inner).await;
                        (base, repo, wt, inner.to_string_lossy().into_owned())
                    }
                    false => with_submodule("nested-renamed-sub").await,
                };
                let far = base.path().join("far");
                let far_s = far.to_string_lossy().into_owned();
                worktree_at(&of, &far).await;
                let id = ["-c", "user.name=T", "-c", "user.email=t@t.local"];
                let commit = ["commit", "-q", "--allow-empty", "-m", "unpushed"];
                run(&far_s, &[&id[..], &commit].concat()).await;
                let head = run(&far_s, &["rev-parse", "HEAD"]).await;

                let store = match is_in_folder {
                    true => {
                        let renamed = Path::new(&wt).join("inner2");
                        std::fs::rename(&of, &renamed).unwrap();
                        renamed
                    }
                    false => {
                        let renamed = base.path().join("renamed");
                        std::fs::rename(&repo, &renamed).unwrap();
                        repo = renamed.to_string_lossy().into_owned();
                        run(&repo, &["worktree", "repair"]).await;
                        admin_dir(&wt).await.join("modules/dep")
                    }
                };
                let store_s = store.to_string_lossy().into_owned();
                let pointer = std::fs::read_to_string(far.join(".git")).unwrap();
                let named = pointer.trim_end().strip_prefix("gitdir: ").unwrap();
                assert!(!Path::new(named).exists(), "{case}: fixture: {pointer}");

                let refuses_with = async |want: &str| {
                    let told = git_worktree_nested_refusal(repo.clone(), wt.clone()).await;
                    assert_eq!(text(told.unwrap().expect(case)), want, "{case}");
                    for force in [false, true] {
                        let state = AppState::default();
                        let refused = remove_worktree(&state, &repo, &wt, None, force, None).await;
                        assert_eq!(
                            text(refused.expect_err(case)),
                            want,
                            "{case}, force {force}"
                        );
                        assert!(far.join("draft.txt").is_file(), "{case}");
                        assert!(Path::new(&wt).join("a.txt").is_file(), "{case}");
                        assert!(worktree_is_registered(&repo, &wt).await, "{case}");
                        let kind = run(&store_s, &["cat-file", "-t", head.trim()]).await;
                        assert_eq!(kind.trim(), "commit", "{case}: its history stays");
                    }
                };
                let want = cut_off(&far, &store);
                refuses_with(&want).await;
                follow(&want, REPAIR, &store_s).await;
                assert_eq!(run(&far_s, &["rev-parse", "HEAD"]).await, head, "{case}");
                refuses_with(&keeps_history(&far)).await;
                run(&store_s, &["worktree", "remove", "--force", &far_s]).await;
                // Git's unforced removal keeps one that has a submodule.
                goes(&repo, &wt, !is_in_folder).await;
            }
        }

        /// The repository that has the record was moved, and something else is where it was. Git in
        /// the worktree then reads the new one's record of the same name.
        #[tokio::test]
        async fn one_elsewhere_whose_repository_was_replaced_refuses_until_it_is_removed() {
            for case in ["a new repository", "an empty folder"] {
                let (base, repo, wt) = refusal_fixture("nested-replaced").await;
                hide(&repo, "/inner").await;
                let old = base.path().join("old");
                nested_repo(&old).await;
                let old_s = old.to_string_lossy().into_owned();
                let far = base.path().join("far");
                let far_s = far.to_string_lossy().into_owned();
                worktree_at(&old_s, &far).await;
                let head = unpushed_in(&far_s).await;

                let inner = Path::new(&wt).join("inner");
                let inner_s = inner.to_string_lossy().into_owned();
                std::fs::rename(&old, &inner).unwrap();
                let theirs = base.path().join("else/far");
                let theirs_s = theirs.to_string_lossy().into_owned();
                match case {
                    "a new repository" => {
                        run(&repo, &["clone", "-q", &inner_s, &old_s]).await;
                        worktree_at(&old_s, &theirs).await;
                        let now = run(&far_s, &["rev-parse", "HEAD"]).await;
                        assert_ne!(now, head, "fixture: git reads the new one's");
                    }
                    _ => std::fs::create_dir_all(old.join(".git/worktrees/far")).unwrap(),
                }
                let want = cut_off(&far, &inner);
                refuses_with(&repo, &wt, &want, case).await;

                follow(&want, REPAIR, &inner_s).await;
                assert_eq!(run(&far_s, &["rev-parse", "HEAD"]).await, head, "{case}");
                assert!(far.join("draft.txt").is_file(), "{case}");
                refuses_with(&repo, &wt, &keeps_history(&far), case).await;
                run(&inner_s, &["worktree", "remove", "--force", &far_s]).await;
                goes(&repo, &wt, false).await;
                if case == "a new repository" {
                    let status = run(&theirs_s, &["status", "--porcelain"]).await;
                    assert_eq!(status, "?? draft.txt\n", "the new one's works on");
                }
            }
        }

        /// The place that the record names is that of a worktree whose own record names it too.
        #[tokio::test]
        async fn a_record_whose_place_is_anothers_goes() {
            fn copy_all(from: &Path, to: &Path) {
                std::fs::create_dir_all(to).unwrap();
                for one in std::fs::read_dir(from).unwrap() {
                    let one = one.unwrap();
                    let to = to.join(one.file_name());
                    match one.file_type().unwrap().is_dir() {
                        true => copy_all(&one.path(), &to),
                        false => drop(std::fs::copy(one.path(), to).unwrap()),
                    }
                }
            }
            for (case, force) in [
                ("a copied project", false),
                ("a copied project", true),
                ("a place used again", false),
                ("a place used again", true),
            ] {
                let (base, repo, wt) = refusal_fixture("nested-anothers").await;
                hide(&repo, "/inner").await;
                let inner = Path::new(&wt).join("inner");
                let theirs = base.path().join("theirs");
                nested_repo(&theirs).await;
                let far = base.path().join("far");
                match case {
                    "a copied project" => {
                        worktree_at(&theirs.to_string_lossy(), &far).await;
                        copy_all(&theirs, &inner);
                    }
                    _ => {
                        nested_repo(&inner).await;
                        worktree_at(&inner.to_string_lossy(), &far).await;
                        std::fs::remove_dir_all(&far).unwrap();
                        worktree_at(&theirs.to_string_lossy(), &far).await;
                    }
                }
                let record = inner.join(".git/worktrees/far/gitdir");
                assert!(record.is_file(), "{case}: fixture");
                goes(&repo, &wt, force).await;
                let status = run(&far.to_string_lossy(), &["status", "--porcelain"]).await;
                assert_eq!(status, "?? draft.txt\n", "{case}: it works on");
            }
        }

        /// Its `.git` file reads like that of one whose own repository was moved.
        #[tokio::test]
        async fn one_of_another_repository_at_the_place_of_a_record_goes_on_once_repaired() {
            let (base, repo, wt) = refusal_fixture("nested-taken").await;
            hide(&repo, "/inner").await;
            let inner = Path::new(&wt).join("inner");
            nested_repo(&inner).await;
            let far = base.path().join("far");
            let far_s = far.to_string_lossy().into_owned();
            worktree_at(&inner.to_string_lossy(), &far).await;
            std::fs::remove_dir_all(&far).unwrap();
            let theirs = base.path().join("theirs");
            nested_repo(&theirs).await;
            worktree_at(&theirs.to_string_lossy(), &far).await;
            let head = run(&far_s, &["rev-parse", "HEAD"]).await;
            let asked = || git_worktree_nested_refusal(repo.clone(), wt.clone());
            assert!(matches!(asked().await, Ok(None)), "its repository is there");

            let moved = base.path().join("moved");
            std::fs::rename(&theirs, &moved).unwrap();
            let want = cut_off(&far, &inner);
            assert_eq!(text(asked().await.unwrap().expect("told")), want);
            for force in [false, true] {
                let state = AppState::default();
                let refused = remove_worktree(&state, &repo, &wt, None, force, None).await;
                assert_eq!(text(refused.expect_err("refused")), want, "force {force}");
            }
            follow(&want, REPAIR, &moved.to_string_lossy()).await;
            goes(&repo, &wt, false).await;
            assert_eq!(run(&far_s, &["rev-parse", "HEAD"]).await, head);
            let status = run(&far_s, &["status", "--porcelain"]).await;
            assert_eq!(status, "?? draft.txt\n");
        }

        /// `.git` files that name no worktree's data, and a stale record.
        #[tokio::test]
        async fn repositories_kept_elsewhere_and_a_stale_worktree_go() {
            for force in [false, true] {
                let (_base, repo, wt) = refusal_fixture("nested-stores").await;
                hide(&repo, "/in").await;
                let modules = Path::new(&repo).join(".git/modules");
                std::fs::create_dir(&modules).unwrap();
                let inside = Path::new(&wt).join("in");
                for (name, store) in [("x", "x"), ("y", "x/gitdir")] {
                    let store = modules.join(store).to_string_lossy().into_owned();
                    let at = inside.join(name).to_string_lossy().into_owned();
                    let clone = ["clone", "-q", "--separate-git-dir", &store, &repo, &at];
                    run(&repo, &clone).await;
                    assert!(Path::new(&at).join(".git").is_file(), "fixture");
                }
                let moved = inside.join("moved");
                std::fs::create_dir(&moved).unwrap();
                let pointer = format!("gitdir: {}\n", modules.join("gone").display());
                std::fs::write(moved.join(".git"), pointer).unwrap();
                let stale = inside.join("stale");
                worktree_at(&repo, &stale).await;
                std::fs::remove_file(stale.join(".git")).unwrap();
                goes(&repo, &wt, force).await;
            }
        }

        /// A session's last look deletes files.
        #[tokio::test]
        async fn it_refuses_before_the_callers_last_look() {
            let nested = Nested::new(Kept::Folder).await;
            let has_run = AtomicBool::new(false);
            for (is_there, force) in [(true, false), (true, true), (false, true)] {
                if !is_there {
                    let kept = nested.kept.to_string_lossy().into_owned();
                    let args = ["worktree", "remove", "--force", &kept];
                    run(&nested.repo, &args).await;
                }
                let answered = Answered {
                    last_look: Box::pin(async {
                        has_run.store(true, Ordering::SeqCst);
                        Ok(())
                    }),
                    leaves_rest: false,
                };
                let state = AppState::default();
                let removed = remove_worktree_after(
                    &state,
                    &nested.repo,
                    &nested.wt,
                    None,
                    force,
                    None,
                    Some(answered),
                )
                .await;
                assert_eq!(removed.is_err(), is_there, "{removed:?}");
                assert_eq!(has_run.load(Ordering::SeqCst), !is_there, "force {force}");
            }
        }

        /// Removals that take no other worktree along.
        #[tokio::test]
        async fn the_others_go_on() {
            // Beside the folder.
            let (base, repo, wt) = refusal_fixture("nested-none").await;
            let beside = base.path().join("wt dir 2");
            worktree_at(&repo, &beside).await;
            // Behind a link in it, hidden so that git goes on unforced.
            hide(&repo, "/link").await;
            let link = Path::new(&wt).join("link");
            #[cfg(windows)]
            crate::test_junction::make_junction(&link, &beside);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&beside, &link).unwrap();
            assert!(link.join(".git").is_file(), "control");
            goes(&repo, &wt, false).await;
            assert!(beside.join("draft.txt").is_file());
            run(&beside.to_string_lossy(), &["status"]).await;

            // A stale record.
            let nested = Nested::new(Kept::Elsewhere).await;
            assert!(nested.predicted().await.is_some(), "control");
            std::fs::remove_dir_all(&nested.kept).unwrap();
            goes(&nested.repo, &nested.wt, true).await;

            // One in the data of another worktree of the repository.
            let nested = Nested::new(Kept::Data).await;
            let second = nested.base.path().join("second");
            let second_s = second.to_string_lossy().into_owned();
            worktree_at(&nested.repo, &second).await;
            goes(&nested.repo, &second_s, true).await;
            nested.assert_whole("the second one is gone").await;

            // A submodule whose repository is in a folder called `worktrees`.
            let (base, repo) = setup_repo("nested-named").await;
            let dep = base
                .path()
                .join("dep-origin")
                .to_string_lossy()
                .into_owned();
            run(&repo, &["clone", "-q", &repo, &dep]).await;
            let add = [
                "submodule",
                "add",
                "-q",
                "--name",
                "worktrees/x",
                &dep,
                "dep",
            ];
            run(&repo, &add).await;
            run(&repo, &["commit", "-qm", "dep"]).await;
            let wt = base.path().join("wt").to_string_lossy().into_owned();
            run(&repo, &["worktree", "add", "-q", "--detach", &wt]).await;
            run(&wt, &["submodule", "update", "-q", "--init"]).await;
            let sub = Path::new(&wt).join("dep");
            let store = admin_dir(&sub.to_string_lossy()).await;
            assert!(store.ends_with("modules/worktrees/x"), "control: {store:?}");
            goes(&repo, &wt, true).await;
        }

        async fn goes(repo: &str, wt: &str, force: bool) {
            let asked = git_worktree_nested_refusal(repo.into(), wt.into()).await;
            assert!(matches!(asked, Ok(None)), "{asked:?}");
            let state = AppState::default();
            let removed = remove_worktree(&state, repo, wt, None, force, None).await;
            assert!(removed.is_ok(), "{removed:?}");
            assert!(!Path::new(wt).exists());
        }
    }

    /// Removals of a worktree with a junction in it. What it leads to is always in the test's own
    /// temp folder, since an older git empties that when the clearing is broken.
    #[cfg(windows)]
    mod linked_away {
        use super::*;
        use crate::git::junctions::test_support::*;

        const DIRTY: &str = "contains modified or untracked files";
        const CHANGED: &str = "contains modified or untracked files, use --force to delete it";

        struct Fixture {
            base: tempfile::TempDir,
            repo: String,
            wt: String,
            away: PathBuf,
        }

        impl Fixture {
            /// `ignored` goes into the repository's own exclude file.
            async fn new(ignored: &str) -> Self {
                git_version().await;
                let (base, repo, wt) = refusal_fixture("linked").await;
                let info = Path::new(&repo).join(".git/info");
                std::fs::create_dir_all(&info).unwrap();
                std::fs::write(info.join("exclude"), ignored).unwrap();
                let away = outside(base.path(), "away");
                Self {
                    base,
                    repo,
                    wt,
                    away,
                }
            }

            fn at(&self, name: &str) -> PathBuf {
                Path::new(&self.wt).join(name)
            }

            fn link(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
                let link = self.at(name);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                let data = link_inside(self.base.path(), &link, target);
                (link, data)
            }

            async fn remove(&self, force: bool) -> AppResult<WorktreeRemoveOutcome> {
                let state = AppState::default();
                remove_worktree(&state, &self.repo, &self.wt, None, force, None).await
            }

            async fn assert_removed(&self, force: bool) {
                let removed = self.remove(force).await;
                removed.unwrap_or_else(|e| panic!("force={force}: {e}"));
                assert!(!is_there(Path::new(&self.wt)), "force={force}: left");
                assert!(!worktree_is_registered(&self.repo, &self.wt).await);
            }

            /// Git's own refusal, with the worktree as it was.
            async fn assert_refused(&self, words: &str) {
                match self.remove(false).await {
                    Err(AppError::Git { stderr, .. }) => {
                        assert!(stderr.contains(words), "{stderr}")
                    }
                    other => panic!("not git's refusal: {other:?}"),
                }
                assert!(self.at("a.txt").exists());
                assert!(worktree_is_registered(&self.repo, &self.wt).await);
            }

            /// A tracked file whose folder is a junction to where it was moved.
            async fn link_tracked(&self) -> (PathBuf, Vec<u8>) {
                std::fs::create_dir(self.at("data")).unwrap();
                std::fs::write(self.at("data/a.txt"), "tracked\n").unwrap();
                run(&self.wt, &["add", "-A"]).await;
                run(&self.wt, &["commit", "-qm", "data"]).await;
                let moved = self.base.path().join("moved");
                std::fs::rename(self.at("data"), &moved).unwrap();
                self.link("data", &moved)
            }

            /// An unforced removal, with `name` written right before the first git that deletes:
            /// git's refusal, and the file is there. Gives each such git.
            async fn assert_refused_over(&self, name: &str) -> Vec<Vec<String>> {
                let file = self.at(name);
                let write = move || std::fs::write(&file, "mine, just now\n").unwrap();
                let refused = self.assert_refused(CHANGED);
                let ((), gits) = spawns_with(&REMOVE, write, refused).await;
                let kept = std::fs::read_to_string(self.at(name)).unwrap();
                assert_eq!(kept, "mine, just now\n");
                gits
            }
        }

        const REMOVE: [&str; 2] = ["worktree", "remove"];

        /// Moves the worktree at `there` away and has git make another one there, on `other`.
        fn put_another(repo: &str, there: &Path, gone: &Path) {
            use crate::git::runner::TestGitEnv;
            std::fs::rename(there, gone).unwrap();
            let there_s = there.to_string_lossy();
            let add = ["worktree", "add", "-q", "-b", "other", &there_s];
            for args in [&["worktree", "prune"][..], &add] {
                let mut git = std::process::Command::new("git");
                git.args(["-C", repo]).args(args).test_git_env();
                assert!(git.status().unwrap().success(), "{args:?}");
            }
        }

        async fn at_second<T>(
            words: &'static [&'static str],
            act: impl Fn() + Send + Sync + 'static,
            fut: impl Future<Output = T>,
        ) -> T {
            at_nth(2, words, act, fut).await
        }

        /// Runs `fut`, and `act` right before the `nth` git with all of `words` starts.
        async fn at_nth<T>(
            nth: usize,
            words: &'static [&'static str],
            act: impl Fn() + Send + Sync + 'static,
            fut: impl Future<Output = T>,
        ) -> T {
            use std::sync::atomic::{AtomicUsize, Ordering};
            let seen = std::sync::Arc::new(AtomicUsize::new(0));
            let count = seen.clone();
            let hook = std::sync::Arc::new(move |args: &[&str]| {
                let is_one = words.iter().all(|word| args.contains(word));
                if is_one && count.fetch_add(1, Ordering::SeqCst) + 1 == nth {
                    act();
                }
            });
            let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
            assert!(seen.load(Ordering::SeqCst) >= nth, "the premise: {words:?}");
            out
        }

        /// The removal of the worktree on `linked` refused over the one that is there now.
        async fn assert_another_stays(f: &Fixture, removed: AppResult<WorktreeRemoveOutcome>) {
            let words = format!(
                "Nothing was removed: the worktree at {} is on other now, and you chose the one \
                 on linked.",
                f.wt
            );
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(said)) if *said == words);
            assert!(is_told, "{removed:?}");
            let ignored = std::fs::read_to_string(f.at("ignored.txt"));
            assert_eq!(ignored.unwrap(), "theirs\n");
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_whole(&f.away);
        }

        /// Runs `fut` with the first `times` checks unanswered. Gives how many were asked too.
        async fn unanswered<T>(times: usize, fut: impl Future<Output = T>) -> (T, usize) {
            let (expiry, asked) = unanswered_checks(times);
            let out = crate::git::runner::GIT_RUN_EXPIRY.scope(expiry, fut).await;
            (out, asked.load(std::sync::atomic::Ordering::SeqCst))
        }

        /// Git's own look lets a clean worktree go with its ignored files.
        #[tokio::test]
        async fn another_worktree_put_there_during_the_check_stays() {
            let f = Fixture::new("away\nignored.txt\n").await;
            f.link("away", &f.away);
            let shown = ShownWorktree {
                branch: "linked".into(),
                head: String::new(),
            };
            let (gone, repo, there) = (
                f.base.path().join("gone"),
                f.repo.clone(),
                PathBuf::from(&f.wt),
            );
            CHECKED_HOOK.set(Some(Box::new(move || {
                put_another(&repo, &there, &gone);
                std::fs::write(there.join("ignored.txt"), "theirs\n").unwrap();
            })));
            let (state, caller) = (AppState::default(), from_dialog(shown));
            let removed =
                remove_worktree_after(&state, &f.repo, &f.wt, None, false, None, caller).await;
            CHECKED_HOOK.set(None);
            assert_another_stays(&f, removed).await;
        }

        /// The link alone makes git's own look refuse, and the check that follows comes before force.
        #[tokio::test]
        async fn another_worktree_put_there_during_the_second_check_stays() {
            let f = Fixture::new("away\nignored.txt\n").await;
            f.link("away", &f.away);
            f.link_tracked().await;
            let shown = ShownWorktree {
                branch: "linked".into(),
                head: String::new(),
            };
            let (gone, repo, there) = (
                f.base.path().join("gone"),
                f.repo.clone(),
                PathBuf::from(&f.wt),
            );
            let act = move || {
                put_another(&repo, &there, &gone);
                std::fs::write(there.join("ignored.txt"), "theirs\n").unwrap();
            };
            let (state, caller) = (AppState::default(), from_dialog(shown));
            let removal = remove_worktree_after(&state, &f.repo, &f.wt, None, false, None, caller);
            let removed = at_second(&["status", "--ignore-submodules=none"], act, removal).await;
            assert_another_stays(&f, removed).await;
        }

        #[tokio::test]
        async fn a_removal_asks_over_a_folder_put_there_during_the_check() {
            let f = Fixture::new("away\n").await;
            f.link("away", &f.away);
            let (gone, records, there) = (
                f.base.path().join("gone"),
                Path::new(&f.repo).join(".git/worktrees"),
                PathBuf::from(&f.wt),
            );
            CHECKED_HOOK.set(Some(Box::new(move || {
                std::fs::rename(&there, &gone).unwrap();
                std::fs::remove_dir_all(&records).unwrap();
                std::fs::create_dir(&there).unwrap();
                std::fs::write(there.join("notes.txt"), "somebody's\n").unwrap();
            })));
            assert_asks(&f.repo, &f.wt, "notes.txt").await;
            CHECKED_HOOK.set(None);
            assert_whole(&f.away);
        }

        /// The second check still passed over the worktree that was there.
        #[tokio::test]
        async fn a_removal_asks_over_a_folder_put_there_right_before_force() {
            for is_shown in [true, false] {
                let f = Fixture::new("away\n").await;
                f.link("away", &f.away);
                f.link_tracked().await;
                let (gone, records, there) = (
                    f.base.path().join("gone"),
                    Path::new(&f.repo).join(".git/worktrees"),
                    PathBuf::from(&f.wt),
                );
                let act = move || {
                    std::fs::rename(&there, &gone).unwrap();
                    std::fs::remove_dir_all(&records).unwrap();
                    std::fs::create_dir(&there).unwrap();
                    std::fs::write(there.join("notes.txt"), "somebody's\n").unwrap();
                };
                let shown = || {
                    from_dialog(ShownWorktree {
                        branch: "linked".into(),
                        head: String::new(),
                    })
                };
                let caller = if is_shown { shown() } else { Caller::PLAIN };
                let state = AppState::default();
                let removal =
                    remove_worktree_after(&state, &f.repo, &f.wt, None, false, None, caller);
                let removed = at_nth(3, &["list", "--porcelain"], act, removal).await;
                let kept = std::fs::read_to_string(f.at("notes.txt")).ok();
                let words = uncommitted(&f.wt);
                let is_asked = matches!(&removed, Err(AppError::Git { code: REFUSED, stderr })
                    if *stderr == words);
                assert!(is_asked, "shown: {is_shown}, kept: {kept:?}, {removed:?}");
                assert_eq!(kept.as_deref(), Some("somebody's\n"));
                assert_whole(&f.away);
            }
        }

        /// The check passes over the worktree that came meanwhile, and what git's failed delete
        /// leaves of it is still in the folder that nobody was asked about.
        #[tokio::test]
        async fn a_removal_asks_over_a_folder_that_git_lists_only_after_the_check() {
            use std::os::windows::fs::OpenOptionsExt;
            let f = Fixture::new("away\nheld.txt\n").await;
            f.link("away", &f.away);
            std::fs::remove_dir_all(Path::new(&f.repo).join(".git/worktrees")).unwrap();
            let (gone, repo, there) = (
                f.base.path().join("gone"),
                f.repo.clone(),
                PathBuf::from(&f.wt),
            );
            let open = std::sync::Arc::new(std::sync::Mutex::new(None));
            let held = open.clone();
            let act = move || {
                put_another(&repo, &there, &gone);
                let file = there.join("held.txt");
                std::fs::write(&file, "theirs\n").unwrap();
                let mut options = std::fs::OpenOptions::new();
                // Others may read and write, but not delete.
                let opened = options.read(true).share_mode(3).open(&file).unwrap();
                *held.lock().unwrap() = Some(opened);
            };
            // The first of these fails, as git lists nothing there.
            let check = &["rev-parse", "--absolute-git-dir"];
            at_second(check, act, assert_asks(&f.repo, &f.wt, "held.txt")).await;
            drop(open.lock().unwrap().take());
            let held = std::fs::read_to_string(f.at("held.txt"));
            assert_eq!(held.unwrap(), "theirs\n");
            let is_listed = worktree_is_registered(&f.repo, &f.wt).await;
            assert!(!is_listed, "control: git's delete failed");
        }

        /// A change can show only behind the link, which is a folder while git looks.
        #[tokio::test]
        async fn a_live_worktree_that_nobody_could_check_stays() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            let before = registry(&f.repo).await;
            let removed = unanswered(2, f.remove(false));
            let ((said, asked), gits) = spawns_with(&REMOVE, || (), removed).await;
            let said = said.expect_err("no answer");
            assert!(matches!(said, AppError::Command(_)), "{said:?}");
            let expected = format!(
                "Couldn't check the worktree at {} for changes, so it wasn't removed. \
                 Try again in a moment.",
                f.wt
            );
            assert_eq!(said.to_string(), expected);
            assert_eq!(asked, 2);
            assert_eq!(gits, Vec::<Vec<String>>::new());
            assert!(f.at("a.txt").exists());
            assert_eq!(registry(&f.repo).await, before);
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        #[tokio::test]
        async fn a_check_that_gave_no_answer_is_asked_once_more() {
            let f = Fixture::new("away\n").await;
            f.link("away", &f.away);
            let ((), asked) = unanswered(1, f.assert_removed(false)).await;
            assert_eq!(asked, 2);
            assert_whole(&f.away);

            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            std::fs::write(f.at("new.txt"), "new").unwrap();
            let ((), asked) = unanswered(1, f.assert_refused(CHANGED)).await;
            assert_eq!(asked, 2);
            assert!(f.at("new.txt").exists());
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// None of these ever gets an answer: a folder that git no longer lists, one that it
        /// lists as prunable, and a copy whose `.git` names the worktree's data. The first two are
        /// asked over for their files and go at the second try, and the copy is a checkout.
        #[tokio::test]
        async fn what_is_no_live_worktree_isnt_kept_for_want_of_an_answer() {
            for case in ["not listed", "prunable", "a copy"] {
                let mut f = Fixture::new("away\n").await;
                let original = f.wt.clone();
                match case {
                    "not listed" => {
                        let entries = Path::new(&f.repo).join(".git/worktrees");
                        std::fs::remove_dir_all(entries).unwrap();
                    }
                    "prunable" => std::fs::remove_file(f.at(".git")).unwrap(),
                    _ => {
                        let copy = f.base.path().join("copy");
                        std::fs::create_dir(&copy).unwrap();
                        for name in [".git", "a.txt"] {
                            std::fs::copy(f.at(name), copy.join(name)).unwrap();
                        }
                        f.wt = copy.to_string_lossy().into_owned();
                    }
                }
                let (link, data) = f.link("away", &f.away);
                let check = check_before_removal(&f.repo, &f.wt).await;
                assert_eq!(check, Check::Unknown, "{case}: fixture");
                if case == "a copy" {
                    for removed in [f.remove(false).await, second_try(&f.repo, &f.wt).await] {
                        let said = removed.expect_err(case).to_string();
                        assert!(said.contains("now holds a Git checkout"), "{said}");
                    }
                    assert!(f.at("a.txt").exists());
                    assert!(worktree_is_registered(&f.repo, &original).await);
                    assert_linked(&link, &data);
                } else {
                    assert_asks(&f.repo, &f.wt, "a.txt").await;
                    assert_linked(&link, &data);
                    keep_left_entries(&f.wt, SystemTime::now()).await;
                    let removed = second_try(&f.repo, &f.wt).await;
                    removed.unwrap_or_else(|e| panic!("{case}: {e}"));
                    assert!(!is_there(Path::new(&f.wt)), "{case}: left");
                    assert!(!worktree_is_registered(&f.repo, &original).await, "{case}");
                }
                assert_whole(&f.away);
            }
        }

        /// Not for changes. Each reads git's list once.
        #[tokio::test]
        async fn a_forced_removal_and_one_without_a_link_ask_for_no_changes() {
            for (force, is_linked) in [(true, true), (true, false), (false, false)] {
                let f = Fixture::new("away\n").await;
                if is_linked {
                    f.link("away", &f.away);
                }
                let (removed, gits) = spawns_with(&[], || (), f.remove(force)).await;
                removed.unwrap();
                let case = format!("force={force} linked={is_linked}: {gits:?}");
                println!("{case}");
                let holds = |argv: &[String], word: &str| argv.iter().any(|arg| arg == word);
                assert!(!gits.iter().any(|argv| holds(argv, "status")), "{case}");
                let before = gits.iter().take_while(|argv| !holds(argv, "remove"));
                let lists = before.filter(|argv| holds(argv, "list")).count();
                assert_eq!(lists, 1, "{case}");
                assert!(!is_there(Path::new(&f.wt)), "{case}");
                assert_whole(&f.away);
            }
        }

        /// Git looks for changes itself right before it deletes.
        #[tokio::test]
        async fn a_change_right_before_git_deletes_is_refused() {
            for name in ["a.txt", "new.txt"] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                let gits = f.assert_refused_over(name).await;
                assert_linked(&link, &data);
                assert_whole(&f.away);
                assert_eq!(gits.len(), 1, "{gits:?}");
            }
        }

        /// Git refuses for the link that is a folder, and not only for it.
        #[tokio::test]
        async fn a_change_beside_a_link_that_reads_dirty_is_refused() {
            for name in ["a.txt", "new.txt"] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                let (tracked, tracked_data) = f.link_tracked().await;
                f.assert_refused_over(name).await;
                assert_linked(&link, &data);
                assert_linked(&tracked, &tracked_data);
                assert_whole(&f.away);
                assert!(tracked.join("a.txt").exists());
            }
        }

        /// Git's look for changes runs the program behind the link, and fails without it.
        #[tokio::test]
        async fn a_filter_behind_a_link_stops_no_clean_removal() {
            let f = Fixture::new("tools\n").await;
            filter_through(Path::new(&f.wt), "a.txt", &f.away).await;
            f.link("tools", &f.away);
            f.assert_removed(false).await;
            assert_whole(&f.away);
            assert!(f.away.join(PROGRAM).exists());
        }

        /// A file changed before the removal, or a new one right before git deletes, which its failed
        /// look doesn't tell of.
        #[tokio::test]
        async fn a_change_beside_a_filter_behind_a_link_is_refused() {
            for (is_late, name) in [(false, "a.txt"), (true, "new.txt")] {
                let f = Fixture::new("tools\n").await;
                let file = f.at(name);
                let change = move || std::fs::write(&file, "mine, just now\n").unwrap();
                if !is_late {
                    change();
                }
                filter_through(Path::new(&f.wt), "a.txt", &f.away).await;
                let (link, data) = f.link("tools", &f.away);
                if is_late {
                    let refused = f.assert_refused("failed to run 'git status'");
                    spawns_with(&REMOVE, change, refused).await;
                } else {
                    f.assert_refused(CHANGED).await;
                }
                let kept = std::fs::read_to_string(f.at(name)).unwrap();
                assert_eq!(kept, "mine, just now\n");
                assert_linked(&link, &data);
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn only_a_link_that_reads_dirty_takes_force() {
            for is_dirty in [false, true] {
                let f = Fixture::new("away\n").await;
                f.link("away", &f.away);
                if is_dirty {
                    f.link_tracked().await;
                }
                let ((), gits) = spawns_with(&REMOVE, || (), f.assert_removed(false)).await;
                let [flag, setting] = SHOW_UNTRACKED;
                let mut expected = vec![vec![flag, setting, "worktree", "remove", &f.wt]];
                if is_dirty {
                    expected.push(vec![flag, setting, "worktree", "remove", "--force", &f.wt]);
                }
                assert_eq!(gits, expected);
                assert_whole(&f.away);
            }
        }

        /// One git that deletes, and none of git's own checks is asked.
        #[tokio::test]
        async fn a_worktree_without_a_link_takes_one_call() {
            let f = Fixture::new("").await;
            let (removed, gits) = spawns_with(&[], || (), f.remove(false)).await;
            removed.unwrap();
            assert!(!is_there(Path::new(&f.wt)));
            let [flag, setting] = SHOW_UNTRACKED;
            // The first two find the lock.
            let expected = [
                vec!["rev-parse", "--show-toplevel"],
                vec!["rev-parse", "--path-format=absolute", "--git-common-dir"],
                // These find git's own data for the worktree, to look for another worktree in it
                // and for links. No flag: a git before 2.31 prints it back as a line of its own.
                vec!["rev-parse", "--git-common-dir"],
                vec!["rev-parse", "--git-common-dir"],
                // Whether git lists it, after the walk and before git can take it off.
                TEST_Z_LISTING_ARGV.to_vec(),
                vec![flag, setting, "worktree", "remove", &f.wt],
            ];
            assert_eq!(gits, expected);
        }

        /// The ways to remove a worktree for good.
        #[derive(Debug, Clone, Copy, PartialEq)]
        enum Route {
            Unforced,
            Forced,
            Temporary,
            /// From another worktree, forced.
            Beside,
            TakenBack,
        }

        impl Fixture {
            /// Git's own data for the worktree, by the name it makes of the folder's.
            fn entry(&self) -> PathBuf {
                let name = Path::new(&self.wt).file_name().unwrap().to_string_lossy();
                let entry = Path::new(&self.repo).join(".git/worktrees");
                entry.join(name.replace(' ', "-"))
            }

            fn link_data(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
                let link = self.entry().join(name);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                let data = link_inside(self.base.path(), &link, target);
                (link, data)
            }

            /// Puts the worktree at `name` instead, with a record relative to git's data for it.
            async fn with_relative_record(mut self, name: &str) -> Self {
                self.remove(true).await.unwrap();
                self.wt = self.base.path().join(name).to_string_lossy().into_owned();
                let add = ["worktree", "add", "-q", "--relative-paths", "--detach"];
                run(&self.repo, &[&add[..], &[&self.wt]].concat()).await;
                let record = std::fs::read_to_string(self.entry().join("gitdir")).unwrap();
                assert!(record.starts_with(".."), "{record}");
                self
            }

            async fn remove_by(&self, route: Route) {
                match route {
                    Route::Unforced => drop(self.remove(false).await.unwrap()),
                    Route::Forced => drop(self.remove(true).await.unwrap()),
                    Route::Temporary => {
                        let removed = force_remove_worktree(&self.repo, &self.wt).await;
                        removed.unwrap();
                    }
                    Route::Beside => {
                        let beside = self.base.path().join("beside");
                        let beside = beside.to_string_lossy().into_owned();
                        run(&self.repo, &["worktree", "add", "-q", "--detach", &beside]).await;
                        let state = AppState::default();
                        let removed = remove_worktree(&state, &beside, &self.wt, None, true, None);
                        removed.await.unwrap();
                    }
                    Route::TakenBack => {
                        let made = ToMake {
                            repo_path: self.repo.clone(),
                            folder: Some(self.wt.clone()),
                            branch: None,
                        };
                        let said = made.take_folder_back(AppError::Timeout(1)).await;
                        assert!(matches!(said, AppError::Timeout(1)), "{said}");
                    }
                }
                assert!(!is_there(Path::new(&self.wt)), "{route:?}: left");
                assert!(!is_there(&self.entry()), "{route:?}: git's data is left");
                assert!(!worktree_is_registered(&self.repo, &self.wt).await);
                assert_whole(&self.away);
            }
        }

        /// Git deletes its own data for a worktree along with the folder.
        #[tokio::test]
        async fn what_gits_own_data_links_to_stays() {
            for route in [
                Route::Unforced,
                Route::Forced,
                Route::Temporary,
                Route::Beside,
                Route::TakenBack,
            ] {
                let f = Fixture::new("").await;
                f.link_data("away", &f.away);
                f.link_data("inside", &f.entry().join("logs"));
                let (deep, _) = f.link_data("lfs/deep", &f.away.join("sub"));
                set_read_only(&deep);
                if route != Route::Unforced {
                    f.link_data("modules/x/lfs", &f.away);
                }
                f.remove_by(route).await;
            }
        }

        /// Git resolves such a record with the folder gone too.
        #[tokio::test]
        async fn a_relative_record_names_a_worktree_that_is_gone() {
            for route in [Route::Unforced, Route::Forced, Route::TakenBack] {
                for is_gone in [false, true] {
                    let f = Fixture::new("").await;
                    let f = f.with_relative_record("rel").await;
                    f.link_data("away", &f.away);
                    f.link_data("lfs/deep", &f.away);
                    if is_gone {
                        std::fs::remove_dir_all(&f.wt).unwrap();
                    }
                    f.remove_by(route).await;
                }
            }
        }

        #[tokio::test]
        async fn a_refused_removal_leaves_gits_own_data_as_it_was() {
            const LOCKED: &str = "cannot remove a locked working tree, lock reason: mine";
            const HOLDS_MODULES: &str =
                "working trees containing submodules cannot be moved or removed";
            for words in [DIRTY, LOCKED, HOLDS_MODULES] {
                let f = Fixture::new("").await;
                let (link, data) = f.link_data("away", &f.away);
                let (deep, deep_data) = match words {
                    HOLDS_MODULES => f.link_data("modules/x/lfs", &f.away),
                    _ => f.link_data("lfs/deep", &f.away),
                };
                match words {
                    DIRTY => std::fs::write(f.at("new.txt"), "new").unwrap(),
                    LOCKED => {
                        run(&f.repo, &["worktree", "lock", "--reason", "mine", &f.wt]).await;
                    }
                    _ => {}
                }
                f.assert_refused(words).await;
                assert_linked(&link, &data);
                assert_linked(&deep, &deep_data);
                assert_whole(&f.away);
            }
        }

        /// Git never ran for the link, so the entry goes by the prune that an add with a new branch
        /// ends in, which deletes that link.
        #[tokio::test]
        async fn an_entry_whose_link_cant_be_cleared_is_still_taken_back() {
            let f = Fixture::new("").await;
            let (link, _) = f.link_data("away", &f.away);
            run(
                &f.repo,
                &["worktree", "lock", "--reason", "initializing", &f.wt],
            )
            .await;
            let made = ToMake {
                repo_path: f.repo.clone(),
                folder: Some(f.wt.clone()),
                branch: Some(("late".to_string(), String::new())),
            };
            let _denied = Denied::new(&link);
            let taken = made.take_folder_back(AppError::Timeout(1));
            let (said, gits) = spawns_with(&REMOVE, || (), taken).await;
            assert_eq!(gits, Vec::<Vec<String>>::new());
            assert!(matches!(said, AppError::Timeout(1)), "{said}");
            assert!(!is_there(Path::new(&f.wt)) && !is_there(&f.entry()));
            assert_whole(&f.away);
        }

        /// Git looks for it on the repository's drive, and the app would on its own.
        #[tokio::test]
        async fn a_folder_without_a_drive_that_git_doesnt_list_stays() {
            let f = Fixture::new("").await;
            for force in [false, true] {
                let bare = &f.away.to_string_lossy()[2..];
                let state = AppState::default();
                let said = remove_worktree(&state, &f.repo, bare, None, force, None).await;
                assert!(matches!(said, Err(AppError::Git { .. })), "{said:?}");
                assert_whole(&f.away);
            }
        }

        /// WSL's git records such a path, and a lock keeps Git for Windows from pruning the entry.
        #[tokio::test]
        async fn a_locked_worktree_that_wsl_made_goes_with_force() {
            let f = Fixture::new("").await;
            let (link, data) = f.link_data("away", &f.away);
            std::fs::write(f.entry().join("gitdir"), "/mnt/c/nosuch/wt/.git\n").unwrap();
            std::fs::write(f.entry().join("locked"), "").unwrap();
            let listed = "/mnt/c/nosuch/wt";
            assert!(registry(&f.repo).await.contains(listed));
            let state = AppState::default();
            let refused = remove_worktree(&state, &f.repo, listed, None, false, None).await;
            assert!(matches!(refused, Err(AppError::Git { .. })), "{refused:?}");
            assert_linked(&link, &data);
            let removed = remove_worktree(&state, &f.repo, listed, None, true, None).await;
            removed.unwrap();
            assert!(!is_there(&f.entry()));
            assert_whole(&f.away);
        }

        /// Git needs what is behind the link while it runs. Later ones leave the link, and the
        /// next prune takes it.
        #[tokio::test]
        async fn gits_own_data_behind_a_link_keeps_what_it_links_to() {
            for force in [false, true] {
                let f = Fixture::new("").await;
                let (link, _) = f.link_data("away", &f.away);
                let kept = Path::new(&f.repo).join(".git/kept/wt");
                std::fs::create_dir(kept.parent().unwrap()).unwrap();
                std::fs::rename(f.entry(), &kept).unwrap();
                link_inside(f.base.path(), &f.entry(), &kept);
                assert!(is_there(&link), "through the link");
                f.remove(force).await.unwrap();
                assert!(!is_there(Path::new(&f.wt)));
                assert_whole(&f.away);
                assert_eq!(is_there(&f.entry()), git_passes_over_links().await);
                prune_worktrees(&f.repo).await.unwrap();
                assert!(!is_there(&f.entry()));
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_link_in_gits_own_data_that_cant_be_cleared_is_named_whole() {
            let f = Fixture::new("").await;
            let (link, data) = f.link_data("lfs/deep", &f.away);
            let entry = strip_verbatim(&f.entry().canonicalize().unwrap().to_string_lossy());
            let shown = Path::new(&entry).join("lfs").join("deep");
            let _denied = Denied::new(&link);
            let said = f.remove(true).await.expect_err("nothing was removed");
            let said = said.to_string();
            let lead = format!(
                "Can't remove {}: {}, in Git's own data for the worktree, is a link to ",
                f.wt,
                shown.display()
            );
            assert!(said.starts_with(&lead), "{said}");
            assert!(said.contains("couldn't take that link out first"), "{said}");
            assert!(f.at("a.txt").exists());
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_linked(&link, &data);
        }

        /// A folder that another program holds can't be listed, so a link in it would be missed.
        #[tokio::test]
        async fn gits_own_data_that_cant_be_listed_stops_a_removal_and_a_prune() {
            let f = Fixture::new("").await;
            let (link, data) = f.link_data("away", &f.away);
            let logs = f.entry().join("logs");
            let held = hold(&logs);
            let shown = strip_verbatim(&logs.canonicalize().unwrap().to_string_lossy());
            let said = f.remove(true).await.expect_err("nothing was removed");
            let said = said.to_string();
            let lead = format!("Can't remove {}: GitDesktop couldn't look for links", f.wt);
            assert!(said.starts_with(&lead) && said.contains(&shown), "{said}");
            assert!(f.at("a.txt").exists());

            std::fs::remove_dir_all(&f.wt).unwrap();
            let said = prune_worktrees(&f.repo)
                .await
                .expect_err("nothing was pruned");
            let said = said.to_string();
            assert!(
                said.contains(&shown) && said.contains("Git pruned nothing."),
                "{said}"
            );
            assert_linked(&link, &data);
            drop(held);
            prune_worktrees(&f.repo).await.unwrap();
            assert!(!is_there(&f.entry()));
            assert_whole(&f.away);
        }

        /// Git would delete through the junction in there once that program is done.
        #[tokio::test]
        async fn a_folder_that_cant_be_listed_stops_a_removal() {
            let f = Fixture::new("in\n").await;
            let (link, data) = f.link("in/deep/away", &f.away);
            let held = hold(&f.at("in/deep"));
            for force in [false, true] {
                let ended = f.remove(force);
                let (ended, gits) = spawns_with(&REMOVE, || (), ended).await;
                let said = ended.expect_err("nothing was removed").to_string();
                let lead = format!(
                    "Can't remove {}: GitDesktop couldn't look through {} in it for links (",
                    f.wt,
                    Path::new("in").join("deep").display()
                );
                assert!(said.starts_with(&lead), "{said}");
                assert_eq!(gits, Vec::<Vec<String>>::new());
            }
            drop(held);
            assert_linked(&link, &data);
            f.assert_removed(false).await;
            assert_whole(&f.away);
        }

        /// Opens the folder or link `at` as a program does that lets nobody else in.
        fn hold(at: &Path) -> std::fs::File {
            use std::os::windows::fs::OpenOptionsExt;
            const THE_FOLDER_ITSELF: u32 = 0x0200_0000 | 0x0020_0000;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .custom_flags(THE_FOLDER_ITSELF)
                .open(at)
                .unwrap()
        }

        impl Fixture {
            /// Another worktree, and git's data for it with a junction in it. Its folder goes.
            async fn add_stale(&self, name: &str, link: &str) -> PathBuf {
                let folder = self.base.path().join(name).to_string_lossy().into_owned();
                run(&self.repo, &["worktree", "add", "-q", "--detach", &folder]).await;
                let entry = Path::new(&self.repo).join(".git/worktrees").join(name);
                let link = entry.join(link);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                link_inside(self.base.path(), &link, &self.away);
                std::fs::remove_dir_all(&folder).unwrap();
                entry
            }
        }

        #[tokio::test]
        async fn a_prune_takes_stale_entries_without_what_they_link_to() {
            const NO_PRIVILEGE: i32 = 1314;
            let f = Fixture::new("").await;
            let mut stale = vec![
                f.add_stale("stale", "away").await,
                f.add_stale("deep", "modules/x/lfs").await,
                f.add_stale("read-only", "away").await,
            ];
            set_read_only(&stale[2].join("away"));
            // An entry that is itself a link, to nothing of git's.
            let other = outside(f.base.path(), "other");
            let swapped = f.add_stale("swapped", "away").await;
            std::fs::rename(&swapped, f.base.path().join("moved")).unwrap();
            link_inside(f.base.path(), &swapped, &other);
            stale.push(swapped);
            let symbolic = Path::new(&f.repo).join(".git/worktrees/symbolic");
            match std::os::windows::fs::symlink_dir(&other, &symbolic) {
                Err(e) if e.raw_os_error() == Some(NO_PRIVILEGE) => {
                    println!("no symbolic link: this user can't make one");
                }
                made => {
                    made.unwrap();
                    stale.push(symbolic);
                }
            }
            let locked = f.add_stale("locked", "away").await;
            std::fs::write(locked.join("locked"), "mine").unwrap();
            let locked_data = link_data(&locked.join("away"));
            let (link, data) = f.link_data("away", &f.away);

            prune_worktrees(&f.repo).await.unwrap();
            for entry in &stale {
                assert!(!is_there(entry), "{} is left", entry.display());
            }
            assert_linked(&link, &data);
            assert_linked(&locked.join("away"), &locked_data);
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_whole(&f.away);
            assert_whole(&other);
        }

        #[tokio::test]
        async fn a_link_that_cant_be_deleted_stops_a_prune() {
            let f = Fixture::new("").await;
            let first = f.add_stale("first", "away").await;
            let second = f.add_stale("second", "away").await;
            let link = second.join("away");
            let held = hold(&link);
            let ended = prune_worktrees(&f.repo);
            let (ended, gits) = spawns_with(&["worktree", "prune"], || (), ended).await;
            let said = ended.expect_err("git would delete through it").to_string();
            assert!(
                said.contains("is a link, and GitDesktop couldn't delete it"),
                "{said}"
            );
            assert_eq!(gits, Vec::<Vec<String>>::new());
            assert!(is_there(&first) && is_there(&second));
            assert_whole(&f.away);
            drop(held);
            prune_worktrees(&f.repo).await.unwrap();
            assert!(!is_there(&first) && !is_there(&second));
            assert_whole(&f.away);
        }

        #[tokio::test]
        async fn what_a_removed_worktree_links_to_stays() {
            for force in [false, true] {
                let f = Fixture::new("links\nholder\n").await;
                f.link("links/one", &f.away);
                let (two, _) = f.link("links/two", &f.away);
                set_read_only(&two);
                f.link("links/deep/er/three", &f.away.join("sub"));
                f.link("links/chain", &f.at("links/one/sub"));
                let gone = f.base.path().join("gone");
                std::fs::create_dir(&gone).unwrap();
                f.link("links/nowhere", &gone);
                std::fs::remove_dir(&gone).unwrap();
                f.assert_removed(force).await;
                assert_whole(&f.away);
            }
        }

        /// What the folder is in holds more than the folder.
        #[tokio::test]
        async fn a_link_to_the_parent_of_the_worktree_takes_nothing_else() {
            let mut f = Fixture::new("up\n").await;
            let holder = outside(f.base.path(), "holder");
            f.wt = holder.join("wt").to_string_lossy().into_owned();
            run(&f.repo, &["worktree", "add", "-q", "--detach", &f.wt]).await;
            f.link("up", &holder);
            f.assert_removed(false).await;
            assert_whole(&holder);
        }

        /// pnpm's shape. Git up to 2.53 fails over it and later ones leave the folder.
        #[tokio::test]
        async fn a_link_that_points_inside_leaves_no_folder() {
            for force in [false, true] {
                let f = Fixture::new("node_modules\n").await;
                let package = f.at("node_modules/.pnpm/a");
                std::fs::create_dir_all(&package).unwrap();
                std::fs::write(package.join("index.js"), "1").unwrap();
                f.link("node_modules/a", &package);
                f.assert_removed(force).await;

                let f = Fixture::new("node_modules\n").await;
                let package = f.at("node_modules/.pnpm/a");
                std::fs::create_dir_all(&package).unwrap();
                f.link("node_modules/a", &package);
                f.link("node_modules/b", &f.away);
                f.assert_removed(force).await;
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_dirty_worktree_is_refused_with_its_links_as_they_were() {
            for is_tracked in [true, false] {
                let f = Fixture::new(if is_tracked { "away\n" } else { "" }).await;
                let (link, data) = f.link("away", &f.away);
                if is_tracked {
                    std::fs::write(f.at("a.txt"), "changed\n").unwrap();
                }
                f.assert_refused(DIRTY).await;
                assert_linked(&link, &data);
                assert_whole(&f.away);
            }
        }

        /// As a plain folder the link would be ignored, and git would delete the worktree.
        #[tokio::test]
        async fn a_file_that_only_the_link_shows_still_refuses() {
            let f = Fixture::new("away/*\n!away/keep.txt\n.env\n").await;
            let (link, data) = f.link("away", &f.away);
            std::fs::write(f.away.join("keep.txt"), "keep\n").unwrap();
            std::fs::write(f.at(".env"), "secret").unwrap();
            f.assert_refused(DIRTY).await;
            assert_linked(&link, &data);
            assert_whole(&f.away);
            assert!(f.away.join("keep.txt").exists() && f.at(".env").exists());
        }

        /// As a plain folder it would be a submodule that was never checked out.
        #[tokio::test]
        async fn a_submodule_that_only_the_link_shows_still_refuses() {
            let f = Fixture::new(".env\n").await;
            commit_gitlink(&f.repo, &f.wt, "sub").await;
            let checkout = f.base.path().join("checkout");
            let checkout_s = checkout.to_string_lossy().into_owned();
            run(&f.repo, &["clone", "-q", ".", &checkout_s]).await;
            let (link, data) = f.link("sub", &checkout);
            std::fs::write(f.at(".env"), "secret").unwrap();
            f.assert_refused("working trees containing submodules cannot be moved or removed")
                .await;
            assert_linked(&link, &data);
            assert!(checkout.join("a.txt").exists() && checkout.join(".git").exists());
            assert!(f.at(".env").exists());
        }

        #[tokio::test]
        async fn a_locked_worktree_is_refused_with_its_links_as_they_were() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            run(&f.repo, &["worktree", "lock", "--reason", "mine", &f.wt]).await;
            f.assert_refused("cannot remove a locked working tree, lock reason: mine")
                .await;
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// Git's look for changes fails over a submodule with a broken `.git`. Behind a link that
        /// is a folder it would be one that was never checked out.
        #[tokio::test]
        async fn a_broken_submodule_refuses_also_when_only_the_link_shows_it() {
            for is_behind in [false, true] {
                let f = Fixture::new("away\n").await;
                commit_gitlink(&f.repo, &f.wt, "sub").await;
                let (link, data) = if is_behind {
                    f.link("sub", &f.away)
                } else {
                    std::fs::create_dir(f.at("sub")).unwrap();
                    f.link("away", &f.away)
                };
                std::fs::write(f.at("sub/.git"), "gitdir: ../missing\n").unwrap();
                let args = [&SHOW_UNTRACKED[..], &REMOVE, &[&f.wt]].concat();
                let alone = run_git_raw(Some(&f.repo), &args, TEST_GIT_HANG_GUARD).await;
                let alone = alone.unwrap();
                match f.remove(false).await {
                    Err(AppError::Git { code, stderr }) => {
                        assert_eq!(code, alone.code);
                        assert!(stderr.contains("failed to run 'git status'"), "{stderr}");
                        assert!(alone.stderr.starts_with(&stderr), "{}", alone.stderr);
                    }
                    other => panic!("not git's refusal: {other:?}"),
                }
                assert!(f.at("a.txt").exists());
                assert!(worktree_is_registered(&f.repo, &f.wt).await);
                assert_linked(&link, &data);
                assert_whole(&f.away);
                f.assert_removed(true).await;
                assert_whole(&f.away);
            }
        }

        /// So it doesn't matter when the reason goes away.
        #[tokio::test]
        async fn after_a_no_git_isnt_run_again() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            let file = f.at("new.txt");
            std::fs::write(&file, "new").unwrap();
            let goes = move || std::fs::remove_file(&file).unwrap();
            let (said, gits) = spawns_with(&REMOVE, goes, f.remove(false)).await;
            assert_eq!(gits, Vec::<Vec<String>>::new());
            let said = said.expect_err("refused").to_string();
            assert!(said.contains(CHANGED), "{said}");
            assert!(f.at("a.txt").exists());
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// Git's own data can't be looked at then, and git would delete through a link in it.
        #[tokio::test]
        async fn a_failed_look_for_gits_folder_ends_the_removal() {
            for is_temporary in [false, true] {
                let f = Fixture::new("").await;
                let (link, data) = f.link_data("away", &f.away);
                let head = Path::new(&f.repo).join(".git/HEAD");
                let aside = head.with_file_name("HEAD-aside");
                let deletes = std::sync::Arc::new(AtomicBool::new(false));
                let (from, to, saw) = (head.clone(), aside.clone(), deletes.clone());
                let hook = std::sync::Arc::new(move |args: &[&str]| {
                    if *args == ["rev-parse", "--git-common-dir"] {
                        std::fs::rename(&from, &to).unwrap();
                    } else if to.exists() {
                        std::fs::rename(&to, &from).unwrap();
                    }
                    let is_removal = REMOVE.iter().all(|word| args.contains(word));
                    saw.fetch_or(is_removal, Ordering::Relaxed);
                });
                let run = async {
                    match is_temporary {
                        true => force_remove_worktree(&f.repo, &f.wt).await.map(drop),
                        false => f.remove(true).await.map(drop),
                    }
                };
                let said = crate::git::runner::GIT_SPAWN_LOG.scope(hook, run).await;
                if aside.exists() {
                    std::fs::rename(&aside, &head).unwrap();
                }
                let said = said.expect_err("no removal").to_string();
                assert!(said.contains("not a git repository"), "{said}");
                assert!(!deletes.load(Ordering::Relaxed), "git ran");
                assert!(f.at("a.txt").exists());
                assert!(worktree_is_registered(&f.repo, &f.wt).await);
                assert_linked(&link, &data);
                assert_whole(&f.away);
            }
        }

        /// Clean behind the link, and dirty once it is a folder with a note in it.
        #[tokio::test]
        async fn a_worktree_that_is_clean_behind_its_link_is_still_removed() {
            let f = Fixture::new("").await;
            let empty = f.base.path().join("empty");
            std::fs::create_dir_all(empty.join("sub")).unwrap();
            f.link("away", &empty);
            f.assert_removed(false).await;
            assert!(empty.join("sub").exists());

            let f = Fixture::new("*.log\n").await;
            let logs = f.base.path().join("logs");
            std::fs::create_dir(&logs).unwrap();
            std::fs::write(logs.join("x.log"), "x").unwrap();
            f.link("away", &logs);
            f.assert_removed(false).await;
            assert!(logs.join("x.log").exists());

            let f = Fixture::new("").await;
            std::fs::create_dir(f.at("data")).unwrap();
            std::fs::write(f.at("data/a.txt"), "tracked\n").unwrap();
            run(&f.wt, &["add", "-A"]).await;
            run(&f.wt, &["commit", "-qm", "data"]).await;
            let moved = f.base.path().join("moved");
            std::fs::rename(f.at("data"), &moved).unwrap();
            f.link("data", &moved);
            f.assert_removed(false).await;
            let kept = std::fs::read_to_string(moved.join("a.txt")).unwrap();
            assert_eq!(kept.trim(), "tracked");
        }

        /// The worktree is where the link leads. Git up to 2.53 deletes what is in there, as it
        /// always did, and a later one leaves it all.
        #[tokio::test]
        async fn a_moved_worktree_keeps_what_it_links_to() {
            for force in [false, true] {
                let f = Fixture::new("away\n").await;
                let moved = f.base.path().join("moved");
                std::fs::rename(&f.wt, &moved).unwrap();
                link_inside(f.base.path(), Path::new(&f.wt), &moved);
                let inner = moved.join("away");
                let data = link_inside(f.base.path(), &inner, &f.away);
                let removed = f.remove(force);
                let (removed, gits) = spawns_with(&REMOVE, || (), removed).await;
                removed.unwrap();
                assert_eq!(gits.len(), 1, "{gits:?}");
                assert!(!worktree_is_registered(&f.repo, &f.wt).await);
                assert!(!registry(&f.repo).await.contains("wt dir"));
                assert_whole(&f.away);
                if git_passes_over_links().await {
                    assert!(moved.join("a.txt").exists() && moved.join(".git").exists());
                    assert_linked(&inner, &data);
                    assert!(is_there(Path::new(&f.wt)));
                } else {
                    assert_eq!(std::fs::read_dir(&moved).unwrap().count(), 0);
                    assert!(!is_there(Path::new(&f.wt)));
                }
            }
        }

        /// A session answers for its folder itself, so what git left is an error for it.
        #[tokio::test]
        async fn a_folder_that_git_left_is_left_to_a_caller_who_wants_it() {
            for force in [false, true] {
                let f = Fixture::new("node_modules\n").await;
                let package = f.at("node_modules/.pnpm/a");
                std::fs::create_dir_all(&package).unwrap();
                f.link("node_modules/a", &package);
                f.link("node_modules/b", &f.away);
                let answered = Answered {
                    last_look: Box::pin(std::future::ready(Ok(()))),
                    leaves_rest: true,
                };
                let state = AppState::default();
                let removed = remove_worktree_after(
                    &state,
                    &f.repo,
                    &f.wt,
                    None,
                    force,
                    None,
                    Some(answered),
                );
                let said = removed.await.expect_err("a part is left");
                if git_passes_over_links().await {
                    let expected = format!("A part of the worktree is still at {}.", f.wt);
                    assert_eq!(said.to_string(), expected);
                } else {
                    assert!(matches!(said, AppError::Git { .. }), "{said}");
                }
                assert!(is_there(&f.at("node_modules")));
                assert!(!worktree_is_registered(&f.repo, &f.wt).await);
                assert_whole(&f.away);
            }
        }

        /// It is forced once, and a lock takes two.
        #[tokio::test]
        async fn a_locked_temporary_worktree_stays_with_its_links_as_they_were() {
            for is_read_only_link in [false, true] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                if is_read_only_link {
                    set_read_only(&link);
                }
                run(&f.repo, &["worktree", "lock", &f.wt]).await;
                let answer = force_remove_worktree(&f.repo, &f.wt).await.unwrap();
                assert_ne!(answer.code, 0);
                assert!(f.at("a.txt").exists());
                assert!(worktree_is_registered(&f.repo, &f.wt).await);
                assert_linked(&link, &data);
                assert_eq!(is_read_only(&link), is_read_only_link);
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_temporary_worktree_goes_with_a_read_only_link() {
            let f = Fixture::new("away\n").await;
            let (link, _) = f.link("away", &f.away);
            set_read_only(&link);
            force_remove_worktree(&f.repo, &f.wt).await.unwrap();
            assert!(!is_there(Path::new(&f.wt)));
            assert!(!worktree_is_registered(&f.repo, &f.wt).await);
            assert_whole(&f.away);
        }

        /// Git refuses a folder it doesn't list, so there is no removal to finish.
        #[tokio::test]
        async fn a_folder_that_git_never_listed_stays() {
            let f = Fixture::new("node_modules\n").await;
            let package = f.at("node_modules/.pnpm/a");
            std::fs::create_dir_all(&package).unwrap();
            let (inside, inside_data) = f.link("node_modules/a", &package);
            let (out, out_data) = f.link("node_modules/b", &f.away);
            std::fs::remove_dir_all(Path::new(&f.repo).join(".git/worktrees")).unwrap();
            let answer = force_remove_worktree(&f.repo, &f.wt).await.unwrap();
            assert_ne!(answer.code, 0);
            assert!(f.at("a.txt").exists());
            assert_linked(&inside, &inside_data);
            assert_linked(&out, &out_data);
            assert_whole(&f.away);
        }

        /// A removal that must stop before git, and one of a folder that git no longer lists,
        /// whose fallback takes a link as a link.
        #[tokio::test]
        async fn a_link_that_cant_be_cleared_stops_only_gits_delete() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            let _denied = Denied::new(&link);
            let said = f.remove(true).await.expect_err("nothing was removed");
            let said = said.to_string();
            assert!(said.contains("couldn't take that link out first"), "{said}");
            assert!(f.at("a.txt").exists());
            assert!(worktree_is_registered(&f.repo, &f.wt).await);
            assert_linked(&link, &data);

            let entries = Path::new(&f.repo).join(".git/worktrees");
            std::fs::remove_dir_all(entries).unwrap();
            assert_asks(&f.repo, &f.wt, "a.txt").await;
            assert_linked(&link, &data);
            keep_left_entries(&f.wt, SystemTime::now()).await;
            second_try(&f.repo, &f.wt).await.unwrap();
            assert!(!is_there(Path::new(&f.wt)));
            assert_whole(&f.away);
        }
    }

    #[test]
    fn linked_away_check_passes_only_when_both_halves_were_read() {
        let of = |locked, dirty, submodules| {
            check_of("wt", &Ok((refusal(locked, dirty, submodules), None)))
        };
        assert_eq!(of(F, F, F), Check::Passed);
        assert_eq!(of(None, F, F), Check::Passed);
        for refused in [of(T, F, F), of(F, T, None), of(None, None, T)] {
            assert!(matches!(refused, Check::Refuses(_)), "{refused:?}");
        }
        for unknown in [of(F, None, F), of(F, F, None), of(None, None, None)] {
            assert_eq!(unknown, Check::Unknown);
        }
        let failed = Err(AppError::Command("no".into()));
        assert_eq!(check_of("wt", &failed), Check::Unknown);
    }

    /// The main worktree is never deleted behind git's back: git refuses in
    /// both force modes, the entry stays registered, and the checkout
    /// survives.
    #[tokio::test]
    async fn main_worktree_remove_surfaces_error_and_keeps_checkout() {
        let (_base, repo_s) = setup_repo("main-wt").await;
        let state = AppState::default();
        for force in [false, true] {
            let err = remove_worktree(&state, &repo_s, &repo_s, None, force, None)
                .await
                .expect_err("git refuses to remove the main working tree");
            assert!(
                err.to_string().to_lowercase().contains("main working tree"),
                "git must name the reason: {err}"
            );
        }
        assert!(
            std::path::Path::new(&repo_s).join("a.txt").exists(),
            "the main checkout survives"
        );
        assert!(
            registry(&repo_s).await.contains("/repo"),
            "main stays registered"
        );
    }

    /// An unforced try of the page: the first, or the second, which follows a file in use.
    fn in_turn(turn: RemovalTurn) -> Caller<'static> {
        let (shown, turn) = (None, Some(turn));
        Caller::Page { shown, turn }
    }

    /// The dialog's removal, which comes back for no second try.
    fn from_dialog(shown: ShownWorktree) -> Caller<'static> {
        let (shown, turn) = (Some(shown), None);
        Caller::Page { shown, turn }
    }

    async fn second_try(repo: &str, wt: &str) -> AppResult<WorktreeRemoveOutcome> {
        let (state, caller) = (AppState::default(), in_turn(RemovalTurn::Second));
        remove_worktree_after(&state, repo, wt, None, false, None, caller).await
    }

    /// A plain unforced removal of the unlisted `wt` refuses over its `file`, in the words that
    /// the page offers Force for.
    async fn assert_asks(repo: &str, wt: &str, file: &str) {
        let removed = remove_worktree(&AppState::default(), repo, wt, None, false, None).await;
        let words =
            format!("fatal: '{wt}' contains modified or untracked files, use --force to delete it");
        match removed {
            Err(AppError::Git { code, stderr }) => assert_eq!((code, stderr), (REFUSED, words)),
            other => panic!("{other:?}"),
        }
        assert!(Path::new(wt).join(file).exists());
    }

    /// The fallback still finishes a removal git half-did: git drops
    /// `.git/worktrees/<id>` even when its delete of the directory failed, so the second
    /// try must delete a leftover folder with no admin entry. A plain call asks over its files.
    #[tokio::test]
    async fn deregistered_worktree_remove_deletes_leftover_folder() {
        let (base, repo_s) = setup_repo("deregistered").await;
        let wt = base.path().join("orphan-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-orphan", &wt_s, "HEAD"],
        )
        .await;
        // Reproduce git's ordering: admin entry gone, checkout still on disk.
        std::fs::remove_dir_all(std::path::Path::new(&repo_s).join(".git").join("worktrees"))
            .expect("drop the worktree admin dir");

        assert_asks(&repo_s, &wt_s, "a.txt").await;
        keep_left_entries(&wt_s, SystemTime::now()).await;
        second_try(&repo_s, &wt_s)
            .await
            .expect("a de-registered leftover folder is finished off, not reported");
        assert!(!wt.exists(), "the leftover checkout is deleted");
        assert!(
            !registry(&repo_s).await.contains("/orphan-wt"),
            "nothing is left in the registry"
        );
    }

    /// A removal killed mid-delete (a timeout on a huge tree) leaves the state git
    /// reports as `prunable gitdir file points to non-existent location`: entry
    /// still registered, checkout still on disk, its inner `.git` link already
    /// gone. git then refuses `worktree remove` in both force modes, so the retry
    /// has to fall through to our own delete + prune. A plain call asks over the files.
    #[tokio::test]
    async fn prunable_half_removed_worktree_is_removed_on_retry() {
        let (base, repo_s) = setup_repo("prunable-half").await;
        let wt = base.path().join("half-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-half", &wt_s, "HEAD"],
        )
        .await;
        std::fs::remove_file(wt.join(".git")).expect("break the gitdir link");
        assert!(
            registry(&repo_s).await.contains("prunable"),
            "the fixture must reproduce the prunable state"
        );

        assert_asks(&repo_s, &wt_s, "a.txt").await;
        keep_left_entries(&wt_s, SystemTime::now()).await;
        second_try(&repo_s, &wt_s)
            .await
            .expect("the retry finishes an interrupted removal");
        assert!(!wt.exists(), "the half-deleted checkout is gone");
        assert!(
            !registry(&repo_s).await.contains("/half-wt"),
            "the stale admin entry is pruned"
        );
    }

    /// The same interruption one step later — directory already gone, entry still
    /// registered and prunable. Removal must reconcile it rather than report the
    /// worktree as missing.
    #[tokio::test]
    async fn prunable_registered_entry_with_dir_gone_is_reconciled() {
        let (base, repo_s) = setup_repo("prunable-gone").await;
        let wt = base.path().join("gone-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-gone", &wt_s, "HEAD"],
        )
        .await;
        std::fs::remove_dir_all(&wt).expect("drop the whole checkout");
        assert!(
            registry(&repo_s).await.contains("prunable"),
            "the fixture must reproduce the prunable state"
        );

        let state = AppState::default();
        remove_worktree(&state, &repo_s, &wt_s, None, false, None)
            .await
            .expect("a vanished checkout is reconciled, not reported");
        assert!(
            !registry(&repo_s).await.contains("/gone-wt"),
            "the stale admin entry is gone"
        );
    }

    /// The last-activity probe over both worktree shapes: the main checkout,
    /// whose `.git` is a directory, and a linked one, whose `.git` is a pointer
    /// file. Then the index-over-HEAD priority, which every order-blind
    /// assertion above would also pass for a HEAD-first probe, the relative form
    /// of that pointer, and the fallback chain — index gone leaves HEAD, both
    /// gone reports nothing rather than erroring.
    ///
    /// The pointer is rewritten in place and never restored, so every assertion
    /// after that stage resolves through the RELATIVE form rather than git's
    /// absolute one. Deliberate: it keeps both arms exercised, and the admin
    /// paths the deletions use come from the repo path, not the pointer.
    #[tokio::test]
    async fn last_activity_reads_both_worktree_shapes_and_falls_back() {
        let (base, repo_s) = setup_repo("last-activity").await;
        let wt = base.path().join("age-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-age", &wt_s, "HEAD"],
        )
        .await;

        let now = i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap();
        for path in [&repo_s, &wt_s] {
            let ms = worktree_last_activity_ms(path)
                .unwrap_or_else(|| panic!("a live worktree has a readable mtime: {path}"));
            assert!(
                (ms - now).abs() < 5 * 60 * 1000,
                "{path}: {ms} is not within 5 minutes of {now}"
            );
        }

        let admin = std::path::Path::new(&repo_s)
            .join(".git")
            .join("worktrees")
            .join("age-wt");
        let index = admin.join("index");
        let head = admin.join("HEAD");

        // Backdate the index an hour with its bytes untouched, so the two stamps
        // are ordered and far apart: the probe must report the OLDER one, which
        // neither a HEAD-first nor a newest-of-the-two resolution can. Setting the
        // time rather than sleeping keeps this off the filesystem's timestamp
        // granularity.
        let handle = std::fs::OpenOptions::new()
            .write(true)
            .open(&index)
            .expect("open the linked index");
        handle
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
            .expect("backdate the linked index");
        drop(handle);

        let index_ms = file_mtime_ms(&index).expect("the backdated index has an mtime");
        let head_ms = file_mtime_ms(&head).expect("HEAD has an mtime");
        assert!(
            index_ms < head_ms,
            "the fixture must separate the stamps: index {index_ms}, HEAD {head_ms}"
        );
        assert_eq!(
            worktree_last_activity_ms(&wt_s),
            Some(index_ms),
            "the index is the signal, not HEAD"
        );

        // git records an ABSOLUTE pointer unless `worktree.useRelativePaths` is on,
        // so only a hand-built one exercises the relative arm at the filesystem level.
        let repo_dir = std::path::Path::new(&repo_s)
            .file_name()
            .expect("the temp repo has a directory name")
            .to_string_lossy()
            .into_owned();
        std::fs::write(
            wt.join(".git"),
            format!("gitdir: ../{repo_dir}/.git/worktrees/age-wt\n"),
        )
        .expect("rewrite the pointer in its relative form");
        assert_eq!(
            worktree_last_activity_ms(&wt_s),
            Some(index_ms),
            "a relative gitdir pointer resolves against the worktree"
        );

        std::fs::remove_file(&index).expect("drop the linked index");
        assert_eq!(
            worktree_last_activity_ms(&wt_s),
            Some(head_ms),
            "HEAD carries the fallback when the index is unreadable"
        );
        std::fs::remove_file(&head).expect("drop the linked HEAD");
        assert_eq!(
            worktree_last_activity_ms(&wt_s),
            None,
            "an unreadable probe reports nothing instead of failing"
        );
    }

    /// Sibling of `git::ops`'s rewrite interleave control, for the other compound
    /// shape, a turn's: `add -A` → commit → HEAD read. The second task commits
    /// through the normal mutating path once the turn observably holds the lock, and
    /// tokio's fair mutex queues it behind the whole turn — so neither side's work is
    /// lost and the hash handed back is the turn's OWN commit. Per-step locking let
    /// that commit land mid-sequence, where `add -A` swept it into the turn or the
    /// HEAD read misreported it as the turn's.
    #[tokio::test(flavor = "multi_thread")]
    async fn concurrent_commit_never_loses_a_worktree_turn() {
        let (_base, repo_s) = setup_repo("commit-all-race").await;
        // The turn's output: an untracked file only `add -A` picks up.
        std::fs::write(std::path::Path::new(&repo_s).join("agent.txt"), "turn\n").unwrap();

        let state = std::sync::Arc::new(AppState::default());
        let concurrent = {
            let state = state.clone();
            let repo = repo_s.clone();
            tokio::spawn(async move {
                let domain = state.working_tree_lock(&repo).await;
                // Bounded wait: if the turn somehow finished first we still commit,
                // and the assertions below stay meaningful either way.
                for _ in 0..500 {
                    if domain.lock().try_lock().is_err() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(2)).await;
                }
                // The same queue an ordinary mutating caller joins, minus the wait
                // bound: this test pins the turn's ATOMICITY, so a turn that outran
                // `LOCK_WAIT_TIMEOUT` on a loaded runner must not turn it into a Busy
                // failure. Lock-free runner, since the hold is ours.
                let _guard = acquire_repo_lock_unbounded(&domain, "a commit").await;
                run_git(
                    Some(&repo),
                    &["commit", "--allow-empty", "-m", "concurrent"],
                    TEST_GIT_HANG_GUARD,
                )
                .await
                .expect("the queued commit must succeed once the turn releases");
            })
        };

        let hash = crate::live::commit_turn(&state, &repo_s, "session turn")
            .await
            .expect("committing a dirty worktree succeeds")
            .expect("a dirty worktree produces a commit");
        concurrent.await.expect("concurrent task panicked");

        // The hash handed back names the TURN's commit, never the racing one.
        let subject = run(&repo_s, &["log", "-1", "--format=%s", &hash]).await;
        assert_eq!(subject.trim(), "session turn");
        // Both commits survive, in whichever order they queued.
        let log = run(&repo_s, &["log", "--format=%s"]).await;
        assert!(log.contains("concurrent"), "concurrent commit lost: {log}");
        assert!(log.contains("session turn"), "turn commit lost: {log}");
        // And the turn's own output rode along in the turn's commit, not a later one.
        let files = run(&repo_s, &["show", "--name-only", "--format=", &hash]).await;
        assert!(
            files.contains("agent.txt"),
            "turn's output missing: {files}"
        );
    }

    /// The bug this split fixes: while a removal holds the worktree-admin lock, a
    /// commit must run to completion rather than queue behind it. Deterministic —
    /// the admin lock is held outright for the whole call, no timing bet.
    #[tokio::test]
    async fn staging_runs_while_a_worktree_removal_holds_the_admin_lock() {
        let (_base, repo_s) = setup_repo("admin-vs-commit").await;
        let state = AppState::default();
        let _admin = acquire_repo_lock_unbounded(
            &state.worktree_admin_lock(&repo_s).await,
            "a worktree removal",
        )
        .await;

        run_git_mutating(
            &state,
            &repo_s,
            &["commit", "--allow-empty", "-m", "during removal"],
            DEFAULT_TIMEOUT,
        )
        .await
        .expect("a commit must not wait on the worktree-admin domain");
        assert!(run(&repo_s, &["log", "--format=%s"])
            .await
            .contains("during removal"));
    }

    /// The inverse direction, and the one the owner hit from the other side: a
    /// removal must not wait on whatever holds the working tree.
    #[tokio::test]
    async fn a_worktree_removal_runs_while_the_working_tree_lock_is_held() {
        let (base, repo_s) = setup_repo("commit-vs-removal").await;
        let wt = base.path().join("busy-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-busy", &wt_s, "HEAD"],
        )
        .await;

        let state = AppState::default();
        let working_tree = state.working_tree_lock(&repo_s).await;
        let _held = working_tree.lock().lock_owned().await;

        let outcome = remove_worktree(
            &state,
            &repo_s,
            &wt_s,
            Some("feat-busy".into()),
            false,
            None,
        )
        .await
        .expect("a removal must not wait on the working-tree domain");
        assert_eq!(outcome.branch_cleanup, BranchCleanup::Deleted);
        assert!(!wt.exists(), "the checkout is gone");
        assert!(
            run(&repo_s, &["branch", "--list", "feat-busy"])
                .await
                .trim()
                .is_empty(),
            "and its branch went with it"
        );
    }

    /// The opportunistic prune SKIPS rather than queues while an admin op runs, so
    /// the worktree list still answers during a removal. The stale entry surviving
    /// the contended call is what proves it was skipped and not merely slow.
    #[tokio::test]
    async fn the_opportunistic_prune_is_skipped_while_admin_work_runs() {
        let (base, repo_s) = setup_repo("prune-if-free").await;
        let wt = base.path().join("stale-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-stale", &wt_s, "HEAD"],
        )
        .await;
        std::fs::remove_dir_all(&wt).expect("drop the checkout behind git's back");

        let state = AppState::default();
        let contended = {
            let _admin = acquire_repo_lock_unbounded(
                &state.worktree_admin_lock(&repo_s).await,
                "a worktree removal",
            )
            .await;
            prune_worktrees_if_free(&state, &repo_s).await
        };
        assert!(!contended, "a held admin lock skips the prune");
        assert!(
            registry(&repo_s).await.contains("/stale-wt"),
            "the stale entry survives a skipped prune"
        );

        assert!(
            prune_worktrees_if_free(&state, &repo_s).await,
            "a free admin lock runs it"
        );
        assert!(
            !registry(&repo_s).await.contains("/stale-wt"),
            "and the stale entry is gone"
        );
    }

    /// The dry run is only where a junction can be in the way, and the list only elsewhere.
    #[tokio::test]
    async fn a_prune_asks_first_on_windows_alone() {
        let (base, repo_s) = setup_repo("prune-calls").await;
        let calls = |is_stale: bool| {
            let (repo, base) = (repo_s.clone(), base.path().to_path_buf());
            async move {
                if is_stale {
                    let gone = base.join("gone");
                    let gone_s = gone.to_string_lossy().into_owned();
                    run(&repo, &["worktree", "add", "-q", "--detach", &gone_s]).await;
                    std::fs::remove_dir_all(&gone).unwrap();
                }
                let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
                let sink = log.clone();
                let hook = std::sync::Arc::new(move |args: &[&str]| {
                    sink.lock().unwrap().push(args.join(" "));
                });
                let pruned = crate::git::runner::GIT_SPAWN_LOG.scope(hook, prune_worktrees(&repo));
                pruned.await.unwrap();
                assert!(!registry(&repo).await.contains("/gone"));
                let calls = log.lock().unwrap().clone();
                calls
            }
        };
        const DRY: &str = "worktree prune -n -v";
        const PRUNE: &str = "worktree prune";
        // For two worktrees whose paths differ in letter case alone.
        let list = TEST_Z_LISTING_ARGV.join(" ");
        let (idle, stale): (&[&str], &[&str]) = match cfg!(windows) {
            true => (&[DRY], &[DRY, "rev-parse --git-common-dir", PRUNE]),
            false => (&[&list, PRUNE], &[&list, PRUNE]),
        };
        assert_eq!(calls(false).await, idle);
        assert_eq!(calls(true).await, stale);
    }

    #[cfg(windows)]
    #[test]
    fn a_dry_run_names_entries_on_either_stream() {
        let said = |stdout: &str, stderr: &str| {
            pruned_ids(&GitOutput {
                stdout: stdout.as_bytes().to_vec(),
                stderr: stderr.to_string(),
                code: 0,
            })
        };
        let one = "Removing worktrees/a b: gitdir file points to non-existent location\n";
        let two = "Removing worktrees/\u{e9}t\u{e9}-x: not a valid directory\n";
        assert_eq!(said("", ""), Vec::<String>::new());
        assert_eq!(said(one, two), ["a b", "\u{e9}t\u{e9}-x"]);
        assert_eq!(said("", &format!("warning: x\n{one}")), ["a b"]);
    }

    /// One under the lock waits while it is held, and prunes once it is free.
    #[tokio::test]
    async fn a_locked_prune_waits_for_the_admin_domain() {
        let (base, repo_s) = setup_repo("prune-locked").await;
        let gone = base.path().join("gone");
        let gone_s = gone.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "-q", "--detach", &gone_s]).await;
        std::fs::remove_dir_all(&gone).unwrap();
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&repo_s).await;
        let held = acquire_repo_lock_unbounded(&domain, "a worktree removal").await;
        let waiting = prune_worktrees_locked(&state, &repo_s);
        let waited = tokio::time::timeout(Duration::from_millis(300), waiting).await;
        assert!(waited.is_err(), "it didn't wait");
        assert!(registry(&repo_s).await.contains("/gone"));
        drop(held);
        prune_worktrees_locked(&state, &repo_s).await.unwrap();
        assert!(!registry(&repo_s).await.contains("/gone"));
    }

    /// Adds a detached worktree `name` beside the repository.
    async fn add_beside(base: &tempfile::TempDir, repo: &str, name: &str) -> PathBuf {
        let path = base.path().join(name);
        let path_s = path.to_string_lossy().into_owned();
        run(repo, &["worktree", "add", "-q", "--detach", &path_s]).await;
        path
    }

    /// Whether git's list holds the worktree `name`.
    async fn lists_beside(repo: &str, name: &str) -> bool {
        let end = format!("/{name}");
        let listed = registry(repo).await;
        listed.lines().any(|line| line.ends_with(&end))
    }

    /// Only a named record whose folder is gone goes.
    #[tokio::test]
    async fn clearing_own_records_leaves_every_other_worktree() {
        let (base, repo) = setup_repo("own-records").await;
        let user = add_beside(&base, &repo, "user").await;
        let away = base.path().join("away");
        std::fs::rename(&user, &away).unwrap();
        for name in ["gone", "half", "live"] {
            let path = add_beside(&base, &repo, name).await;
            match name {
                "gone" => std::fs::remove_dir_all(&path).unwrap(),
                "half" => std::fs::remove_file(path.join(".git")).unwrap(),
                _ => {}
            }
        }
        let paths = ["gone", "half", "live", "never-listed"]
            .map(|name| base.path().join(name).to_string_lossy().into_owned());
        let paths: Vec<&str> = paths.iter().map(String::as_str).collect();

        clear_own_records(&repo, &paths).await.unwrap();
        assert!(lists_beside(&repo, "user").await, "the user's went");
        assert!(!lists_beside(&repo, "gone").await);
        assert!(lists_beside(&repo, "half").await && lists_beside(&repo, "live").await);

        // With nobody else's folder missing it still doesn't prune.
        std::fs::rename(&away, &user).unwrap();
        run(&user.to_string_lossy(), &["status"]).await;
        clear_own_records(&repo, &paths).await.unwrap();
        assert!(lists_beside(&repo, "half").await, "a prune took it");
        assert!(base.path().join("half").join("a.txt").exists());
    }

    fn link_folder(link: &Path, target: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    /// Runs `work`, and gives each git call that it made beside its answer.
    async fn with_calls<T>(work: impl Future<Output = T>) -> (T, Vec<String>) {
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = log.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock().unwrap().push(args.join(" "));
        });
        let answer = crate::git::runner::GIT_SPAWN_LOG.scope(hook, work).await;
        let calls = log.lock().unwrap().clone();
        (answer, calls)
    }

    /// Git's list would look at every worktree's place, a share's that is gone too.
    #[tokio::test]
    async fn clearing_own_records_asks_git_for_no_list() {
        let (base, repo) = setup_repo("own-record-calls").await;
        let gone = add_beside(&base, &repo, "gone").await;
        std::fs::remove_dir_all(&gone).unwrap();
        let gone_s = gone.to_string_lossy().into_owned();
        let own = [gone_s.as_str()];
        let (cleared, calls) = with_calls(clear_own_records(&repo, &own)).await;
        cleared.unwrap();
        assert_eq!(calls, ["rev-parse --git-common-dir"]);
        assert!(!lists_beside(&repo, "gone").await);
    }

    #[test]
    fn a_name_that_can_be_a_short_one_ends_alike_on_windows() {
        let long = "C:/x/gd-resolve-0123456789ab";
        assert!(ends_alike(long, "D:/y/GD-Resolve-0123456789AB"));
        assert!(!ends_alike(long, "C:/x/gd-resolve-ba9876543210"));
        for (a, b) in [(long, "C:/x/GD-RES~1"), ("C:/x/GD-RES~1", long)] {
            assert_eq!(ends_alike(a, b), cfg!(windows), "{a} {b}");
        }
        assert!(!ends_alike("C:/x~1/a", "C:/x~1/b"), "the folder above");
    }

    /// Between the look and the delete.
    #[tokio::test]
    async fn a_folder_that_comes_back_after_the_look_keeps_its_record() {
        let (base, repo) = setup_repo("own-record-late").await;
        let own = add_beside(&base, &repo, "own").await;
        let away = base.path().join("away");
        std::fs::rename(&own, &away).unwrap();
        let own_s = own.to_string_lossy().into_owned();
        let found = entries_naming(&repo, &[&own_s]).await.unwrap();
        assert_eq!(found.named.len(), 1, "the premise");
        std::fs::rename(&away, &own).unwrap();
        delete_entries(found).await.unwrap();
        assert!(lists_beside(&repo, "own").await, "its record went");
        run(&own_s, &["status"]).await;
    }

    /// Git gives the name of a dropped record to the next worktree with that last name.
    #[tokio::test]
    async fn a_record_that_is_another_worktrees_by_the_delete_stays() {
        let (base, repo) = setup_repo("own-record-reused").await;
        let own = add_beside(&base, &repo, "one/own").await;
        std::fs::remove_dir_all(&own).unwrap();
        let own_s = own.to_string_lossy().into_owned();
        let found = entries_naming(&repo, &[&own_s]).await.unwrap();
        let entry = Path::new(&repo).join(".git/worktrees/own");
        prune_worktrees(&repo).await.unwrap();
        assert!(!entry.exists(), "the premise");
        let other = add_beside(&base, &repo, "two/own").await;
        assert!(entry.exists(), "the premise: the name is used again");
        delete_entries(found).await.unwrap();
        assert!(lists_beside(&repo, "two/own").await, "the other one's went");
        run(&other.to_string_lossy(), &["status"]).await;
    }

    /// A program that holds a file of the record stops the delete halfway, after the part that
    /// says whose it is.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_record_that_cant_be_deleted_whole_is_an_error() {
        use std::os::windows::fs::OpenOptionsExt;
        let (base, repo) = setup_repo("own-record-held").await;
        let own = add_beside(&base, &repo, "own").await;
        std::fs::remove_dir_all(&own).unwrap();
        let entry = Path::new(&repo).join(".git/worktrees/own");
        let mut options = std::fs::OpenOptions::new();
        // Others may read and write, but not delete.
        options.read(true).share_mode(3);
        let held = options.open(entry.join("HEAD")).unwrap();
        let own_s = own.to_string_lossy().into_owned();
        let cleared = clear_own_records(&repo, &[&own_s]).await;
        assert!(!entry.join("gitdir").exists(), "the premise");
        assert!(cleared.is_err(), "it said that all went");
        drop(held);
    }

    /// Whatever a folder that is back before the look holds, it and its record stay.
    #[tokio::test]
    async fn a_folder_that_comes_back_before_the_look_is_kept() {
        for case in ["clean", "changed", "ignored"] {
            let (base, repo) = setup_repo(&format!("own-record-back-{case}")).await;
            let own = add_beside(&base, &repo, "own").await;
            std::fs::write(exclude_file(&repo), "*.log\n").unwrap();
            match case {
                "changed" => std::fs::write(own.join("a.txt"), "resolved\n").unwrap(),
                "ignored" => std::fs::write(own.join("b.log"), "made here\n").unwrap(),
                _ => {}
            }
            let away = base.path().join("away");
            std::fs::rename(&own, &away).unwrap();
            let (from, to) = (away.clone(), own.clone());
            let hook = std::sync::Arc::new(move |_: &[&str]| {
                if from.exists() {
                    std::fs::rename(&from, &to).unwrap();
                }
            });
            let own_s = own.to_string_lossy().into_owned();
            let paths = [own_s.as_str()];
            let clearing = clear_own_records(&repo, &paths);
            let cleared = crate::git::runner::GIT_SPAWN_LOG
                .scope(hook, clearing)
                .await;
            assert!(cleared.is_ok(), "{case}: {cleared:?}");
            assert!(lists_beside(&repo, "own").await, "{case}: its record went");
            let read = |name: &str| std::fs::read_to_string(own.join(name)).ok();
            assert!(read("a.txt").is_some(), "{case}: the folder went");
            if case == "changed" {
                assert_eq!(read("a.txt").as_deref(), Some("resolved\n"));
            }
            assert_eq!(read("b.log").is_some(), case == "ignored", "{case}");
            run(&own_s, &["status"]).await;
        }
    }

    /// The link goes, and what it leads to stays, whether the entry is one or holds one.
    #[tokio::test]
    async fn clearing_an_own_record_deletes_a_link_and_not_what_it_leads_to() {
        for is_entry in [true, false] {
            let (base, repo) = setup_repo(&format!("own-record-entry-{is_entry}")).await;
            let gone = add_beside(&base, &repo, "gone").await;
            std::fs::remove_dir_all(&gone).unwrap();
            let entry = Path::new(&repo).join(".git/worktrees/gone");
            let behind = base.path().join("behind");
            let link = match is_entry {
                true => {
                    std::fs::rename(&entry, &behind).unwrap();
                    entry.clone()
                }
                false => {
                    std::fs::create_dir(&behind).unwrap();
                    entry.join("link")
                }
            };
            std::fs::write(behind.join("mine.txt"), "mine\n").unwrap();
            link_folder(&link, &behind);
            assert!(lists_beside(&repo, "gone").await, "the premise");

            let gone_s = gone.to_string_lossy().into_owned();
            clear_own_records(&repo, &[&gone_s]).await.unwrap();
            assert!(behind.join("mine.txt").exists(), "is the entry: {is_entry}");
            assert_eq!(behind.join("HEAD").exists(), is_entry, "all of it stays");
            assert!(
                entry.symlink_metadata().is_err(),
                "is the entry: {is_entry}"
            );
            assert!(!lists_beside(&repo, "gone").await);
        }
    }

    /// The user's lock, or the one that git holds while an add still fills the folder.
    #[tokio::test]
    async fn clearing_own_records_keeps_a_locked_one() {
        let (base, repo) = setup_repo("own-record-locked").await;
        let own = add_beside(&base, &repo, "own").await;
        let own_s = own.to_string_lossy().into_owned();
        run(&repo, &["worktree", "lock", &own_s]).await;
        std::fs::remove_dir_all(&own).unwrap();
        clear_own_records(&repo, &[&own_s]).await.unwrap();
        assert!(lists_beside(&repo, "own").await, "a locked one went");
        run(&repo, &["worktree", "unlock", &own_s]).await;
        clear_own_records(&repo, &[&own_s]).await.unwrap();
        assert!(!lists_beside(&repo, "own").await, "control");
    }

    /// Two folders where letter case counts, so two records.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_own_record_is_told_from_one_under_another_letter_case() {
        let (base, repo) = setup_repo("own-record-case").await;
        for parent in ["Root", "root"] {
            std::fs::create_dir(base.path().join(parent)).unwrap();
            let gone = add_beside(&base, &repo, &format!("{parent}/gone")).await;
            std::fs::remove_dir_all(&gone).unwrap();
        }
        let own = base.path().join("root/gone").to_string_lossy().into_owned();
        clear_own_records(&repo, &[&own]).await.unwrap();
        // Not `lists_beside`, which folds letter case.
        let listed = run(&repo, &TEST_PLAIN_LISTING_ARGV).await;
        let lists = |end: &str| listed.lines().any(|line| line.ends_with(end));
        assert!(lists("/Root/gone"), "the other one went: {listed}");
        assert!(!lists("/root/gone"), "{listed}");
    }

    /// The missing folder itself can't be resolved, its parent can.
    #[tokio::test]
    async fn an_own_record_is_found_through_a_linked_parent_folder() {
        let (base, repo) = setup_repo("own-record-alias").await;
        let root = base.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let gone = add_beside(&base, &repo, "root/gone").await;
        std::fs::remove_dir_all(&gone).unwrap();
        let alias = base.path().join("alias");
        #[cfg(windows)]
        crate::test_junction::make_junction(&alias, &root);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        let own = alias.join("gone").to_string_lossy().into_owned();
        assert!(lists_beside(&repo, "root/gone").await);
        clear_own_records(&repo, &[&own]).await.unwrap();
        assert!(!lists_beside(&repo, "root/gone").await);
    }

    /// An own path that became a link to a user's half-removed worktree doesn't make that
    /// record the app's. Under another last name it isn't picked. Under the same one the link
    /// resolves to it, so it is, and only the look for a missing folder keeps it.
    #[tokio::test]
    async fn a_link_at_an_own_path_doesnt_lend_it_the_users_record() {
        for (users, is_picked) in [("mine/own", true), ("user", false)] {
            let (base, repo) = setup_repo("own-record-link").await;
            let user = add_beside(&base, &repo, users).await;
            std::fs::remove_file(user.join(".git")).unwrap();
            let own = add_beside(&base, &repo, "app/own").await;
            std::fs::remove_dir_all(&own).unwrap();
            #[cfg(windows)]
            crate::test_junction::make_junction(&own, &user);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&user, &own).unwrap();
            let own_s = own.to_string_lossy().into_owned();
            let found = entries_naming(&repo, &[&own_s]).await.unwrap().named;
            let picks = |name: &str| found.iter().any(|(_, folder)| folder.ends_with(name));
            assert!(picks("app/own"), "{found:?}");
            assert_eq!(picks(users), is_picked, "{found:?}");

            clear_own_records(&repo, &[&own_s]).await.unwrap();
            assert!(lists_beside(&repo, users).await, "{users} went");
            assert!(
                lists_beside(&repo, "app/own").await,
                "a link is something there"
            );
            assert!(user.join("a.txt").exists());
        }
    }

    #[tokio::test]
    async fn clearing_own_records_waits_for_the_admin_domain_and_needs_gits_data() {
        let (base, repo) = setup_repo("own-record-lock").await;
        let gone = add_beside(&base, &repo, "gone").await;
        std::fs::remove_dir_all(&gone).unwrap();
        let gone_s = gone.to_string_lossy().into_owned();
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&repo).await;
        let held = acquire_repo_lock_unbounded(&domain, "a worktree removal").await;
        let own = [gone_s.as_str()];
        let waiting = clear_own_records_locked(&state, &repo, &own);
        let waited = tokio::time::timeout(Duration::from_millis(300), waiting).await;
        assert!(waited.is_err(), "it didn't wait");
        assert!(lists_beside(&repo, "gone").await);
        drop(held);
        clear_own_records_locked(&state, &repo, &own).await.unwrap();
        assert!(!lists_beside(&repo, "gone").await);

        let no_repo = tempfile::tempdir().unwrap();
        let no_repo = no_repo.path().to_string_lossy().into_owned();
        assert!(clear_own_records(&no_repo, &own).await.is_err());
        // Without the folder of the records there is nothing to clear. One that can't be listed
        // is no such answer.
        let records = Path::new(&repo).join(".git/worktrees");
        std::fs::remove_dir_all(&records).ok();
        clear_own_records(&repo, &own).await.unwrap();
        std::fs::write(&records, "").unwrap();
        assert!(clear_own_records(&repo, &own).await.is_err());
    }

    /// A passive read (`prune` false) answers what the pruning read answers, with
    /// the same filters, but leaves a deleted worktree's admin entry in place; the
    /// default read prunes it. A locked worktree on a missing drive survives both.
    #[tokio::test]
    async fn the_user_list_without_prune_keeps_a_stale_admin_entry() {
        let (base, repo_s) = setup_repo("list-no-prune").await;
        let add = |dir: &str, branch: &str| {
            let path = base.path().join(dir).to_string_lossy().into_owned();
            let repo = repo_s.clone();
            let branch = branch.to_string();
            async move {
                run(&repo, &["worktree", "add", "-b", &branch, &path, "HEAD"]).await;
                path
            }
        };
        let healthy = add("healthy-wt", "feat-healthy").await;
        let locked = add("locked-wt", "feat-locked").await;
        run(
            &repo_s,
            &["worktree", "lock", "--reason", "offline", &locked],
        )
        .await;
        // Every compare is canonical, since git records resolved spellings (macOS
        // `/private/var`, Windows long names); this one resolves before the removal.
        let locked_key = canonical_wt_path(&locked);
        std::fs::remove_dir_all(&locked).expect("the drive went away");
        let stale = add("stale-wt", "feat-stale").await;
        std::fs::remove_dir_all(&stale).expect("drop the checkout behind git's back");
        let session = add("session-wt", "feat-session").await;
        let app_data = base.path().join("app-data").join("worktrees");
        std::fs::create_dir_all(&app_data).unwrap();
        let internal = app_data.join("x").to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-internal", &internal, "HEAD"],
        )
        .await;

        let session_paths: std::collections::HashSet<String> =
            [canonical_wt_path(&session)].into_iter().collect();
        let root = canonical_wt_path(&app_data.to_string_lossy());
        let state = AppState::default();
        let admin_entry = std::path::Path::new(&repo_s)
            .join(".git")
            .join("worktrees")
            .join("stale-wt");

        let peek = list_user_worktrees_impl(&state, &repo_s, &session_paths, Some(&root), false)
            .await
            .expect("the passive read answers");
        let shown: Vec<(String, bool, bool)> = peek
            .iter()
            .map(|w| (canonical_wt_path(&w.path), w.is_main, w.is_locked))
            .collect();
        assert_eq!(
            shown,
            vec![
                (canonical_wt_path(&repo_s), true, false),
                (canonical_wt_path(&healthy), false, false),
                (locked_key, false, true),
            ],
            "main first; session, app-data and prunable entries filtered"
        );
        assert!(admin_entry.exists(), "a passive read prunes nothing");
        assert!(registry(&repo_s).await.contains("/stale-wt"));

        let pruned = list_user_worktrees_impl(&state, &repo_s, &session_paths, Some(&root), true)
            .await
            .expect("the pruning read answers");
        assert_eq!(pruned, peek, "both reads list the same worktrees");
        assert!(
            !admin_entry.exists(),
            "the default read prunes the stale entry"
        );
        assert!(
            registry(&repo_s).await.contains("/locked-wt"),
            "git never prunes a locked one"
        );
    }

    /// The passive user list, asked from `repo`.
    async fn user_list(repo: &str) -> Vec<UserWorktree> {
        list_user_worktrees_impl(&AppState::default(), repo, &Default::default(), None, false)
            .await
            .expect("the list answers")
    }

    /// The list's one main row, which comes first.
    async fn main_row(repo: &str) -> UserWorktree {
        let mut list = user_list(repo).await;
        assert_eq!(list.iter().filter(|w| w.is_main).count(), 1, "{list:?}");
        assert!(list[0].is_main, "{list:?}");
        list.remove(0)
    }

    /// Each git argv `fut` spawned, joined by spaces, beside its output.
    async fn spawned_by<F: Future>(fut: F) -> (F::Output, Vec<String>) {
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = log.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock().unwrap().push(args.join(" "));
        });
        let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
        let log = log.lock().unwrap().clone();
        (out, log)
    }

    struct Submodule {
        _base: tempfile::TempDir,
        superproject: String,
        /// `<superproject>/libs/kolbot`, on branch `own` with a commit of its own.
        folder: String,
        /// `<superproject>/.git/modules/libs/kolbot`.
        git_folder: String,
        /// A linked worktree of the submodule, on branch `topic`.
        linked: String,
        /// The unrelated checkout the submodule was cloned from.
        source: String,
    }

    async fn setup_submodule(marker: &str) -> Submodule {
        let (base, superproject) = setup_repo(marker).await;
        let beside = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        let inside = |parts: &[&str]| {
            let root = std::path::PathBuf::from(&superproject);
            let path = parts.iter().fold(root, |path, part| path.join(part));
            path.to_string_lossy().into_owned()
        };
        let (source, linked) = (beside("source"), beside("linked"));
        run(&superproject, &["clone", "-q", &superproject, &source]).await;
        let add = ["submodule", "add", "-q", &source, "libs/kolbot"];
        run(&superproject, &add).await;
        run(&superproject, &["commit", "-qm", "add the submodule"]).await;

        let folder = inside(&["libs", "kolbot"]);
        run(&folder, &["config", "user.email", "t@t.local"]).await;
        run(&folder, &["config", "user.name", "T"]).await;
        run(&folder, &["switch", "-q", "-c", "own"]).await;
        run(&folder, &["commit", "-q", "--allow-empty", "-m", "own"]).await;
        let add = ["worktree", "add", "-q", "-b", "topic", &linked, "HEAD~1"];
        run(&folder, &add).await;
        Submodule {
            git_folder: inside(&[".git", "modules", "libs", "kolbot"]),
            _base: base,
            folder,
            linked,
            source,
            superproject,
        }
    }

    #[tokio::test]
    async fn the_main_row_of_a_submodule_names_its_checkout() {
        let sub = setup_submodule("list-submodule").await;
        let head = run(&sub.folder, &["rev-parse", "HEAD"]).await;
        for asked in [&sub.folder, &sub.linked, &sub.git_folder] {
            let main = main_row(asked).await;
            assert_eq!(
                canonical_wt_path(&main.path),
                canonical_wt_path(&sub.folder),
                "asked from {asked}"
            );
            assert!(main.last_activity_ms.is_some(), "asked from {asked}");
            assert_eq!((&*main.branch, &*main.head), ("own", head.trim()));
            #[cfg(windows)]
            assert!(!main.path.contains('\\'), "git's spelling: {}", main.path);
        }
        let rows: Vec<(String, bool)> = user_list(&sub.linked)
            .await
            .iter()
            .map(|w| (canonical_wt_path(&w.path), w.is_main))
            .collect();
        assert_eq!(
            rows,
            [
                (canonical_wt_path(&sub.folder), true),
                (canonical_wt_path(&sub.linked), false),
            ]
        );
    }

    #[tokio::test]
    async fn the_main_row_of_a_moved_submodule_names_its_new_folder() {
        let sub = setup_submodule("list-moved").await;
        run(&sub.superproject, &["mv", "libs/kolbot", "libs/moved"]).await;
        let moved = Path::new(&sub.superproject).join("libs").join("moved");
        let moved = moved.to_string_lossy().into_owned();
        for asked in [&moved, &sub.linked] {
            assert_eq!(
                canonical_wt_path(&main_row(asked).await.path),
                canonical_wt_path(&moved),
                "asked from {asked}"
            );
        }
    }

    /// Only the checkout itself leads to a separate git folder, never the folder back to it.
    #[tokio::test]
    async fn the_main_row_beside_a_separate_git_folder_names_the_checkout_only_from_there() {
        let (base, repo) = setup_repo("list-separate").await;
        let beside = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        let (apart, git_folder, linked) = (beside("apart"), beside("apart.git"), beside("linked"));
        let at = format!("--separate-git-dir={git_folder}");
        run(&repo, &["clone", "-q", &at, &repo, &apart]).await;
        let add = ["worktree", "add", "-q", "-b", "topic", &linked, "HEAD"];
        run(&apart, &add).await;

        assert_eq!(
            canonical_wt_path(&main_row(&apart).await.path),
            canonical_wt_path(&apart)
        );
        let unknown = main_row(&linked).await.path;
        assert_eq!(canonical_wt_path(&unknown), canonical_wt_path(&git_folder));
        assert_eq!(unknown, git_common_dir(&linked).await.unwrap());
    }

    #[tokio::test]
    async fn the_main_row_of_a_bare_repository_stays_and_costs_no_extra_run() {
        let (base, repo) = setup_repo("list-bare").await;
        let beside = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        let (bare, linked) = (beside("bare.git"), beside("linked"));
        run(&repo, &["clone", "-q", "--bare", &repo, &bare]).await;
        let add = ["worktree", "add", "-q", "-b", "topic", &linked, "HEAD"];
        run(&bare, &add).await;
        for asked in [&bare, &linked] {
            let (main, spawned) = spawned_by(main_row(asked)).await;
            assert_eq!(canonical_wt_path(&main.path), canonical_wt_path(&bare));
            assert_eq!(main.path, git_common_dir(asked).await.unwrap());
            let extra = spawned.iter().filter(|argv| argv.contains("rev-parse"));
            assert_eq!(extra.count(), 0, "asked from {asked}: {spawned:?}");
        }
    }

    /// Asked from the linked worktree, where git itself ignores `core.worktree`.
    #[tokio::test]
    async fn a_wrong_core_worktree_never_names_the_main_row() {
        let sub = setup_submodule("list-wrong").await;
        let missing = Path::new(&sub.superproject).join("missing");
        let config = Path::new(&sub.git_folder).join("config");
        let config = config.to_string_lossy();
        let mut shown = Vec::new();
        for (what, wrong) in [
            ("a missing folder", &*missing.to_string_lossy()),
            ("another repository", &sub.source),
            ("the linked worktree", &sub.linked),
        ] {
            let set = ["config", "--file", &config, "core.worktree", wrong];
            run(&sub.superproject, &set).await;
            let main = main_row(&sub.linked).await;
            shown.push((what, canonical_wt_path(&main.path)));
        }
        let stays = canonical_wt_path(&sub.git_folder);
        assert_eq!(
            shown,
            [
                ("a missing folder", stays.clone()),
                ("another repository", stays.clone()),
                ("the linked worktree", stays),
            ]
        );
    }

    #[tokio::test]
    async fn the_user_list_of_a_normal_repository_costs_only_the_listing() {
        let listing = TEST_Z_LISTING_ARGV[..2].join(" ");
        let (base, repo) = setup_repo("list-cost").await;
        let linked = base.path().join("linked").to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "-b", "topic", &linked, "HEAD"];
        run(&repo, &add).await;
        for asked in [&repo, &linked] {
            let (main, spawned) = spawned_by(main_row(asked)).await;
            assert_eq!(canonical_wt_path(&main.path), canonical_wt_path(&repo));
            assert!(!spawned.is_empty(), "asked from {asked}");
            assert!(
                spawned.iter().all(|argv| argv.starts_with(&listing)),
                "asked from {asked}: {spawned:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_worktree_inside_a_submodules_main_checkout_is_excluded_from_every_checkout() {
        let sub = setup_submodule("exclude-submodule").await;
        let file = Path::new(&sub.git_folder).join("info").join("exclude");
        let lines = || {
            let text = std::fs::read_to_string(&file).unwrap_or_default();
            let ours = text.lines().filter(|l| *l == GITDESKTOP_WORKTREES_EXCLUDE);
            ours.count()
        };
        let main = main_row(&sub.linked).await.path;
        let outside = format!("{main}/elsewhere/topic");
        exclude_if_inside_gitdesktop(&sub.linked, &outside).await;
        assert_eq!(lines(), 0, "a target elsewhere");
        let target = format!("{main}/.gitdesktop/worktrees/topic");
        for time in ["first", "second"] {
            exclude_if_inside_gitdesktop(&sub.linked, &target).await;
            assert_eq!(lines(), 1, "the {time} time");
        }
    }

    #[tokio::test]
    async fn the_exclude_asks_for_the_main_checkout_only_where_it_is_unknown() {
        let (base, repo) = setup_repo("exclude-cost").await;
        let beside = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        let (linked, elsewhere) = (beside("linked"), beside("elsewhere"));
        let add = ["worktree", "add", "-q", "-b", "topic", &linked, "HEAD"];
        run(&repo, &add).await;
        let sub = setup_submodule("exclude-cost-submodule").await;
        let within = |root: &str| format!("{root}/.gitdesktop/worktrees/topic");
        for (asked, target, asks) in [
            (&repo, &elsewhere, false),
            (&linked, &elsewhere, false),
            (&linked, &within(&repo), false),
            (&sub.folder, &within(&sub.folder), false),
            (&sub.linked, &elsewhere, true),
        ] {
            let (_, spawned) = spawned_by(exclude_if_inside_gitdesktop(asked, target)).await;
            assert!(!spawned.is_empty(), "{target} from {asked}");
            assert_eq!(
                spawned.iter().any(|argv| argv.contains("--show-toplevel")),
                asks,
                "{target} from {asked}: {spawned:?}"
            );
        }
    }

    /// The branch delete is now gated on the tip, not on a whole-repo hold: an
    /// unmoved branch goes, one that gained a commit since stays.
    #[tokio::test]
    async fn delete_branch_if_unmoved_spares_a_branch_that_moved() {
        let (base, repo_s) = setup_repo("tip-gate").await;
        let repo_dir = base.path().join("repo");
        run(&repo_s, &["branch", "unmoved"]).await;
        run(&repo_s, &["branch", "moved"]).await;
        let tip = validated_branch_tip(&repo_s, "moved")
            .await
            .expect("a fresh branch has a tip");

        // The branch gains a commit after the tip was recorded.
        run(&repo_s, &["switch", "-q", "moved"]).await;
        std::fs::write(repo_dir.join("later.txt"), "later\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "landed after the snapshot"]).await;
        run(&repo_s, &["switch", "-q", "-"]).await;

        assert_eq!(
            delete_branch_if_unmoved(&AppState::default(), &repo_s, "moved", &tip).await,
            (BranchCleanup::SparedMoved, None)
        );
        assert!(
            !run(&repo_s, &["branch", "--list", "moved"])
                .await
                .trim()
                .is_empty(),
            "a branch that moved since the snapshot must survive"
        );

        let unmoved_tip = validated_branch_tip(&repo_s, "unmoved").await.unwrap();
        assert_eq!(
            delete_branch_if_unmoved(&AppState::default(), &repo_s, "unmoved", &unmoved_tip).await,
            (
                BranchCleanup::Deleted,
                Some(DeletedBranch {
                    tip: unmoved_tip.clone(),
                    kept_local: false,
                    upstream: None,
                    session: None,
                })
            )
        );
        assert!(
            run(&repo_s, &["branch", "--list", "unmoved"])
                .await
                .trim()
                .is_empty(),
            "an unmoved branch is deleted"
        );

        // A branch that never existed is a no-op with nothing to report as kept.
        assert_eq!(
            delete_branch_if_unmoved(&AppState::default(), &repo_s, "never-existed", &unmoved_tip)
                .await,
            (BranchCleanup::NotRequested, None)
        );
    }

    /// The ref delete never touches `.git/config`, so the branch's `branch.<name>`
    /// section goes in its own write, through the repair's retry when a held config
    /// lock outlives its first attempt.
    #[tokio::test]
    async fn delete_branch_if_unmoved_drops_the_section_through_a_held_config_lock() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        let (base, repo_s) = setup_repo("tip-gate-config-lock").await;
        let branch = "gd/session/cfg-lock";
        run(&repo_s, &["branch", branch]).await;
        run(
            &repo_s,
            &[
                "config",
                &format!("branch.{branch}.gitdesktopArchived"),
                "true",
            ],
        )
        .await;
        let tip = validated_branch_tip(&repo_s, branch).await.unwrap();
        let lock = base.path().join("repo").join(".git").join("config.lock");
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock, 2);

        assert_eq!(
            CONFIG_WRITE_ATTEMPT_HOOK
                .scope(
                    hook,
                    delete_branch_if_unmoved(&AppState::default(), &repo_s, branch, &tip)
                )
                .await,
            (
                BranchCleanup::Deleted,
                Some(DeletedBranch {
                    tip: tip.clone(),
                    kept_local: false,
                    upstream: None,
                    session: None,
                })
            )
        );
        assert!(
            validated_branch_tip(&repo_s, branch).await.is_none(),
            "deleted"
        );
        let section = run_git_raw(
            Some(&repo_s),
            &["config", "--get-regexp", r"^branch\.gd/session/cfg-lock\."],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            section.code,
            1,
            "no stale section: {}",
            section.stdout_lossy()
        );
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    /// `setup_repo` plus an `origin` whose `feat` and `same-name` tracking refs sit at
    /// HEAD, and a `local-start` branch that tracks `origin/feat`.
    async fn repo_with_tracking_refs(marker: &str) -> (tempfile::TempDir, String) {
        let (base, repo_s) = setup_repo(marker).await;
        let nowhere = base.path().join("nowhere.git");
        run(
            &repo_s,
            &["remote", "add", "origin", &nowhere.to_string_lossy()],
        )
        .await;
        for name in ["feat", "same-name"] {
            let tracking = format!("refs/remotes/origin/{name}");
            run(&repo_s, &["update-ref", &tracking, "HEAD"]).await;
        }
        run(
            &repo_s,
            &["branch", "--track", "local-start", "origin/feat"],
        )
        .await;
        (base, repo_s)
    }

    /// `branch.<name>.remote` and `.merge`, or `None` for each that is unset.
    async fn tracking_of(repo: &str, branch: &str) -> (Option<String>, Option<String>) {
        let mut got = Vec::new();
        for key in ["remote", "merge"] {
            let key = format!("branch.{branch}.{key}");
            let out = run_git_raw(Some(repo), &["config", "--get", &key], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            got.push((out.code == 0).then(|| out.stdout_lossy().trim().to_string()));
        }
        let merge = got.pop().unwrap();
        (got.pop().unwrap(), merge)
    }

    /// The canary the add repair rests on (git 2.51.1): `worktree add -b` whose child
    /// `git branch` loses the config lock exits 255 with the branch created, untracked,
    /// and no worktree; adding that existing branch writes no config at all.
    #[tokio::test]
    async fn git_creates_the_branch_but_no_worktree_when_tracking_loses_the_config_lock() {
        use crate::git::branches::UPSTREAM_WRITE_FAILED;
        let (base, repo_s) = repo_with_tracking_refs("wt-cfg-shape").await;
        let wt = base.path().join("wt-shape").to_string_lossy().into_owned();
        let lock = hold_config_lock(&repo_s);
        let added = run_git_raw(
            Some(&repo_s),
            &["worktree", "add", "-b", "shape", &wt, "origin/feat"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(added.code, 255, "{}", added.stderr);
        assert!(is_config_lock_contention(&added.stderr), "{}", added.stderr);
        assert!(
            added.stderr.contains(UPSTREAM_WRITE_FAILED),
            "{}",
            added.stderr
        );
        assert!(
            validated_branch_tip(&repo_s, "shape").await.is_some(),
            "created"
        );
        assert_eq!(tracking_of(&repo_s, "shape").await, (None, None));
        assert!(!std::path::Path::new(&wt).exists(), "no worktree");

        let existing = run_git_raw(
            Some(&repo_s),
            &["worktree", "add", &wt, "shape"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(existing.code, 0, "{}", existing.stderr);
        assert!(std::path::Path::new(&wt).join("a.txt").exists());
    }

    /// Every `branch.autoSetupMerge` mode × start in which `worktree add -b` tracks
    /// (the create table's, measured, git 2.51.1). A lost upstream ends where an
    /// uncontended run does; the case-twin check's mutex hold ends before the checkout
    /// exists and the repair's starts after it, so the checkout never runs under the
    /// mutex. `inherit`, whose upstream can't be pinned, keeps git's error with no
    /// upstream, the worktree still added.
    #[tokio::test]
    async fn a_new_branch_worktree_repairs_only_what_git_itself_would_write() {
        use crate::git::branches::UPSTREAM_WRITE_FAILED;
        use crate::git::runner::{
            release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK, CONFIG_WRITE_LOCK_EVENTS,
        };
        use std::sync::atomic::Ordering;
        let (base, repo_s) = repo_with_tracking_refs("wt-cfg-modes").await;
        let state = AppState::default();
        // (mode, start, new branch, contended, repaired)
        type Case = (
            Option<&'static str>,
            Option<&'static str>,
            &'static str,
            bool,
            bool,
        );
        let cases: [Case; 6] = [
            (None, Some("origin/feat"), "wt-twin", false, true),
            (None, Some("origin/feat"), "wt-default", true, true),
            (Some("always"), Some("local-start"), "wt-always", true, true),
            (Some("always"), None, "wt-always-head", true, true),
            (
                Some("simple"),
                Some("origin/same-name"),
                "same-name",
                true,
                true,
            ),
            (
                Some("inherit"),
                Some("local-start"),
                "wt-inherit",
                true,
                false,
            ),
        ];
        for (mode, start, name, contended, repaired) in cases {
            let _ = run_git_raw(
                Some(&repo_s),
                &["config", "--unset-all", "branch.autoSetupMerge"],
                TEST_GIT_HANG_GUARD,
            )
            .await;
            if let Some(mode) = mode {
                run(&repo_s, &["config", "branch.autoSetupMerge", mode]).await;
            }
            // What git itself writes in this mode, uncontended. `simple` gets the
            // measured literal: its twin can't share the name tracking requires.
            let want = if mode == Some("simple") {
                (Some("origin".into()), Some("refs/heads/same-name".into()))
            } else {
                let twin = format!("{name}-twin");
                let mut twin_args = vec!["branch", twin.as_str()];
                twin_args.extend(start);
                run(&repo_s, &twin_args).await;
                tracking_of(&repo_s, &twin).await
            };
            assert!(want.0.is_some(), "{mode:?} × {start:?}: git tracks here");

            let wt = base.path().join(name);
            let wt_s = wt.to_string_lossy().into_owned();
            let lock = repo_s.clone() + "/.git/config.lock";
            let (hook, attempts) = if contended {
                release_config_lock_before_attempt(hold_config_lock(&repo_s), 2)
            } else {
                release_config_lock_before_attempt(lock.clone().into(), usize::MAX)
            };
            let probe = wt.join("a.txt");
            let (events, log) = lock_events(move || probe.exists());
            let add = git_worktree_add_user_core(&state, &repo_s, &wt_s, name, true, start);
            let added = CONFIG_WRITE_LOCK_EVENTS
                .scope(events, CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, add))
                .await;
            let _ = std::fs::remove_file(&lock);

            let case = format!("{mode:?} × {start:?}");
            assert!(wt.join("a.txt").exists(), "{case}: the worktree was added");
            assert_eq!(
                run(&wt_s, &["symbolic-ref", "--short", "HEAD"])
                    .await
                    .trim(),
                name,
                "{case}"
            );
            let got = tracking_of(&repo_s, name).await;
            let log = log.lock().unwrap().clone();
            let check_hold = [("waiting", false), ("acquired", false), ("freed", false)];
            if !contended {
                added.unwrap_or_else(|e| panic!("{case}: {e}"));
                assert_eq!(got, want, "{case}");
                assert_eq!(attempts.load(Ordering::SeqCst), 0, "{case}: no repair");
                assert_eq!(log, check_hold, "{case}: only the check's hold");
            } else if repaired {
                added.unwrap_or_else(|e| panic!("{case}: {e}"));
                assert_eq!(got, want, "{case}: what git would have written");
                assert_eq!(attempts.load(Ordering::SeqCst), 2, "{case}");
                let repair_hold = [("waiting", true), ("acquired", true), ("freed", true)];
                assert_eq!(
                    log,
                    [check_hold, repair_hold].concat(),
                    "{case}: the check's hold ended before the checkout, the repair's began after"
                );
            } else {
                let err = added.expect_err("an unpinnable upstream surfaces git's error");
                let AppError::Git { stderr, .. } = &err else {
                    panic!("expected git's error, got {err:?}")
                };
                assert!(stderr.contains(UPSTREAM_WRITE_FAILED), "{stderr}");
                assert_eq!(got, (None, None), "{case}: no guessed upstream");
                assert_eq!(log, check_hold, "{case}: nothing to write");
            }
        }
    }

    /// `setup_repo` plus a remote `alice` whose `feature` and `new` tracking refs sit on
    /// another commit than the local `alice/feature`, which tracks the first, as the local
    /// `plain` beside it does. Returns the local branches' commit last.
    async fn shared_name_repo(marker: &str) -> (tempfile::TempDir, String, String) {
        let (base, repo) = setup_repo(marker).await;
        run(&repo, &["remote", "add", "alice", &repo]).await;
        let mut tips = Vec::new();
        for side in ["local", "remote"] {
            let commit = ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", side];
            tips.push(run(&repo, &commit).await.trim().to_string());
        }
        assert_ne!(tips[0], tips[1]);
        for (full, tip) in [
            ("refs/heads/alice/feature", &tips[0]),
            ("refs/heads/plain", &tips[0]),
            ("refs/remotes/alice/feature", &tips[1]),
            ("refs/remotes/alice/new", &tips[1]),
        ] {
            run(&repo, &["update-ref", full, tip]).await;
        }
        for name in ["alice/feature", "plain"] {
            let key = |field: &str| format!("branch.{name}.{field}");
            run(&repo, &["config", &key("remote"), "alice"]).await;
            run(&repo, &["config", &key("merge"), "refs/heads/feature"]).await;
        }
        (base, repo, tips.swap_remove(0))
    }

    /// The branch a worktree is on and its commit; a detached one fails the first read.
    async fn on_branch(wt: &str) -> (String, String) {
        let branch = run(wt, &["symbolic-ref", "HEAD"]).await;
        let tip = run(wt, &["rev-parse", "HEAD"]).await;
        let name = branch.trim().strip_prefix("refs/heads/").unwrap();
        (name.to_string(), tip.trim().to_string())
    }

    /// A new branch's worktree from a name a remote branch shares starts at the local branch
    /// and tracks what a start with a name of its own gives; a session's starts there too.
    #[tokio::test]
    async fn a_worktree_from_a_shared_name_starts_at_the_local_branch() {
        let (base, repo, local) = shared_name_repo("shared-start").await;
        let state = AppState::default();
        for (mode, want) in [
            ("false", (None, None)),
            ("always", (Some("."), Some("refs/heads/alice/feature"))),
            ("inherit", (Some("alice"), Some("refs/heads/feature"))),
        ] {
            run(&repo, &["config", "branch.autoSetupMerge", mode]).await;
            for start in ["alice/feature", "plain"] {
                let name = format!("{mode}-{}", start.replace('/', "-"));
                let wt = base.path().join(&name).to_string_lossy().into_owned();
                git_worktree_add_user_core(&state, &repo, &wt, &name, true, Some(start))
                    .await
                    .unwrap_or_else(|e| panic!("{mode} {start}: {e}"));
                let on = (name.clone(), local.clone());
                assert_eq!(on_branch(&wt).await, on, "{mode} {start}");
                let own = |to: &str| to.replace("alice/feature", start);
                let want = (want.0.map(str::to_string), want.1.map(own));
                assert_eq!(tracking_of(&repo, &name).await, want, "{mode} {start}");
            }
        }

        let root = base.path().join("sessions");
        let made = create_session_worktree(&state, &root, &repo, Some("alice/feature"), false)
            .await
            .unwrap();
        assert_eq!(made.base, local);
        assert_eq!(on_branch(&made.path).await, (made.branch, local));
    }

    /// A worktree of an existing branch is ON it although a remote branch shares its name:
    /// the user's own add, and the retry of a new branch whose tracking lost the config lock.
    #[tokio::test]
    async fn a_worktree_of_a_branch_with_a_shared_name_is_not_detached() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        let (base, repo, local) = shared_name_repo("shared-existing").await;
        let state = AppState::default();
        let at = |folder: &str| base.path().join(folder).to_string_lossy().into_owned();

        let existing = at("existing");
        git_worktree_add_user_core(&state, &repo, &existing, "alice/feature", false, None)
            .await
            .unwrap();
        assert_eq!(
            on_branch(&existing).await,
            ("alice/feature".to_string(), local.clone())
        );

        run(&repo, &["config", "branch.autoSetupMerge", "always"]).await;
        let lock = hold_config_lock(&repo);
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        let retried = at("retried");
        let start = Some("alice/feature");
        let add = git_worktree_add_user_core(&state, &repo, &retried, "alice/new", true, start);
        let added = CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, add).await;
        let _ = std::fs::remove_file(&lock);
        added.unwrap();
        assert_eq!(
            attempts.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "the retry ran"
        );
        assert_eq!(on_branch(&retried).await, ("alice/new".to_string(), local));
        assert_eq!(
            tracking_of(&repo, "alice/new").await,
            (Some(".".into()), Some("refs/heads/alice/feature".into()))
        );
    }

    /// The new-name refusal for `Feat` beside the stored `feat`.
    const NEW_NAME_TWIN_REFUSAL: &str = "Feat differs from the existing branch feat only in \
        letter case, which this disk can't keep apart. Use a different name, or rename feat \
        first.";

    /// `setup_repo` plus `feat` stored packed-only when `twin` is set, and whether refs
    /// alias, read by git alone over a loose `oracle-loose` spelled `ORACLE-LOOSE` and
    /// asserted equal to the product's verdict.
    async fn case_twin_fixture(marker: &str, twin: bool) -> (tempfile::TempDir, String, bool) {
        use crate::git::branches::tests::is_aliased;
        let (base, repo) = setup_repo(marker).await;
        if twin {
            run(&repo, &["branch", "feat"]).await;
            run(&repo, &["pack-refs", "--all"]).await;
        }
        run(&repo, &["branch", "oracle-loose"]).await;
        let observed = is_aliased(&repo, "ORACLE-LOOSE").await;
        assert_eq!(
            crate::git::branches::refs_can_alias(&repo).await,
            observed,
            "the alias verdict matches git's own reads"
        );
        (base, repo, observed)
    }

    /// Every stored branch name, read with raw git.
    async fn case_twin_listed(repo: &str) -> Vec<String> {
        run(
            repo,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )
        .await
        .lines()
        .filter_map(|line| line.strip_prefix("refs/heads/"))
        .map(str::to_string)
        .collect()
    }

    /// `worktree add -b Feat` beside the packed-only `feat`, the twin stored up front or
    /// minted while the add waits on the config-write mutex: refused where refs alias with
    /// no folder, worktree or branch written; added beside `feat` where they don't.
    #[tokio::test]
    async fn new_branch_worktree_add_refuses_a_case_twin() {
        use crate::git::branches::tests::{hold_config_mutex, on_first_waiting};
        use crate::git::runner::CONFIG_WRITE_LOCK_EVENTS;
        for during_wait in [true, false] {
            let (base, repo, aliases) = case_twin_fixture("wt-case-twin", !during_wait).await;
            let wt = base.path().join("wt-feat");
            let wt_s = wt.to_string_lossy().into_owned();
            let add = {
                let (repo, wt_s) = (repo.clone(), wt_s.clone());
                async move {
                    let state = AppState::default();
                    git_worktree_add_user_core(&state, &repo, &wt_s, "Feat", true, None).await
                }
            };
            let result = if during_wait {
                let (holder, release) = hold_config_mutex(&repo).await;
                let (events, waiting) = on_first_waiting();
                let add = tokio::spawn(CONFIG_WRITE_LOCK_EVENTS.scope(events, add));
                waiting
                    .await
                    .expect("the add reached the config-write mutex");
                run(&repo, &["branch", "feat"]).await;
                run(&repo, &["pack-refs", "--all"]).await;
                release.send(()).unwrap();
                holder.await.unwrap();
                tokio::time::timeout(TEST_GIT_HANG_GUARD, add)
                    .await
                    .expect("the add finishes once released")
                    .unwrap()
            } else {
                add.await
            };
            let row = format!("during_wait={during_wait}");
            let listed = case_twin_listed(&repo).await;
            assert!(listed.iter().any(|b| b == "feat"), "{row}: {listed:?}");
            if aliases {
                assert!(
                    matches!(&result, Err(AppError::Command(m)) if m == NEW_NAME_TWIN_REFUSAL),
                    "{row}: {result:?}"
                );
                assert!(!wt.exists(), "{row}: no worktree folder");
                let list = run(&repo, &TEST_PLAIN_LISTING_ARGV).await;
                let entries = list.lines().filter(|l| l.starts_with("worktree ")).count();
                assert_eq!(entries, 1, "{row}: {list}");
                assert!(!listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
            } else {
                result.unwrap_or_else(|e| panic!("{row}: {e:?}"));
                assert!(wt.join("a.txt").exists(), "{row}: the worktree was added");
                assert!(listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
            }
        }
    }

    /// `worktree add -b @{-1}` creates the previous branch's name (measured, git 2.51.1),
    /// so a deleted `Feat` would come back beside a packed `feat`: refused as a branch
    /// name before any worktree or ref exists.
    #[tokio::test]
    async fn new_branch_worktree_add_refuses_a_previous_branch_expression() {
        let (base, repo) = setup_repo("wt-previous-branch").await;
        let home = run(&repo, &["branch", "--show-current"])
            .await
            .trim()
            .to_string();
        run(&repo, &["switch", "-c", "Feat"]).await;
        run(&repo, &["switch", &home]).await;
        run(&repo, &["branch", "-D", "Feat"]).await;
        run(&repo, &["branch", "feat"]).await;
        run(&repo, &["pack-refs", "--all"]).await;
        let expanded = run(&repo, &["check-ref-format", "--branch", "@{-1}"]).await;
        assert_eq!(expanded.trim(), "Feat", "fixture sanity");
        let wt = base.path().join("wt-prev");
        let wt_s = wt.to_string_lossy().into_owned();
        let state = AppState::default();
        let result = git_worktree_add_user_core(&state, &repo, &wt_s, "@{-1}", true, None).await;
        assert!(
            matches!(&result, Err(AppError::InvalidArgument(m))
                if m == "invalid branch name: @{-1}"),
            "{result:?}"
        );
        assert!(!wt.exists(), "no worktree folder");
        let listed = run(
            &repo,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )
        .await;
        assert!(!listed.lines().any(|l| l == "refs/heads/Feat"), "{listed}");
        assert!(listed.lines().any(|l| l == "refs/heads/feat"), "{listed}");
    }

    /// An uncontended new-branch add takes the config-write mutex only for the case-twin
    /// check, whose hold ends before the checkout exists.
    #[tokio::test]
    async fn new_branch_worktree_case_twin_check_ends_its_hold_before_the_checkout() {
        use crate::git::runner::CONFIG_WRITE_LOCK_EVENTS;
        let (base, repo) = setup_repo("wt-case-twin-hold").await;
        let wt = base.path().join("wt-hold");
        let wt_s = wt.to_string_lossy().into_owned();
        let probe = wt.join("a.txt");
        let (events, log) = lock_events(move || probe.exists());
        let state = AppState::default();
        let add = git_worktree_add_user_core(&state, &repo, &wt_s, "hold", true, None);
        CONFIG_WRITE_LOCK_EVENTS
            .scope(events, add)
            .await
            .expect("the add succeeds");
        assert!(wt.join("a.txt").exists(), "the worktree was added");
        let log = log.lock().unwrap().clone();
        assert!(!log.is_empty(), "the check took the mutex");
        assert!(log.iter().all(|(_, seeded)| !seeded), "{log:?}");
    }

    /// A lock held through the upstream repair's retry still adds the worktree, and the
    /// caller hears that it landed without tracking, never git's lock-file text.
    #[tokio::test]
    async fn a_new_branch_worktree_whose_upstream_repair_also_loses_is_still_added() {
        use crate::git::runner::config_lock_busy;
        let (base, repo_s) = repo_with_tracking_refs("wt-cfg-held").await;
        let wt = base.path().join("wt-held");
        let wt_s = wt.to_string_lossy().into_owned();
        let lock = hold_config_lock(&repo_s);
        let state = AppState::default();
        let err = git_worktree_add_user_core(
            &state,
            &repo_s,
            &wt_s,
            "wt-held",
            true,
            Some("origin/feat"),
        )
        .await
        .expect_err("the lost upstream is reported");
        std::fs::remove_file(&lock).unwrap();
        assert!(matches!(err, AppError::Command(_)), "{err:?}");
        assert_eq!(
            err.to_string(),
            config_lock_busy(
                "the worktree and branch wt-held were created without upstream tracking — \
                 set the upstream on wt-held to finish."
            )
            .to_string()
        );
        assert!(
            !err.to_string().contains("could not lock config file"),
            "{err}"
        );
        assert!(wt.join("a.txt").exists(), "the worktree was added");
        assert_eq!(tracking_of(&repo_s, "wt-held").await, (None, None));
    }

    /// The delete's own checkout guard is the third gate (`update-ref` refuses nothing):
    /// a branch still checked out in a worktree survives even at its recorded tip.
    #[tokio::test]
    async fn delete_branch_if_unmoved_spares_a_branch_checked_out_in_a_worktree() {
        let (base, repo_s) = setup_repo("tip-gate-checked-out").await;
        let wt = base.path().join("live-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-b", "feat-live", &wt_s, "HEAD"],
        )
        .await;
        let tip = validated_branch_tip(&repo_s, "feat-live").await.unwrap();

        assert_eq!(
            delete_branch_if_unmoved(&AppState::default(), &repo_s, "feat-live", &tip).await,
            (BranchCleanup::SparedUnreadable, None)
        );
        assert!(
            !run(&repo_s, &["branch", "--list", "feat-live"])
                .await
                .trim()
                .is_empty(),
            "the guard refuses to delete a branch checked out in a worktree"
        );
    }

    /// A checkout of the branch landing between the delete's guards and its delete is
    /// seen by the reads after it: the branch goes back at its tip and reads as spared.
    #[tokio::test]
    async fn delete_branch_if_unmoved_spares_a_branch_checked_out_before_the_delete() {
        use crate::git::branches::{DeletePhase, DeletePhaseHook, DELETE_PHASE_HOOK};
        let (_base, repo_s) = setup_repo("tip-gate-late-checkout").await;
        run(&repo_s, &["branch", "feat-late"]).await;
        let tip = validated_branch_tip(&repo_s, "feat-late").await.unwrap();
        let hook: DeletePhaseHook = {
            let repo = repo_s.clone();
            std::sync::Arc::new(move |phase| {
                let repo = repo.clone();
                Box::pin(async move {
                    if phase == DeletePhase::BeforeDelete {
                        run(&repo, &["switch", "-q", "feat-late"]).await;
                    }
                })
            })
        };

        assert_eq!(
            DELETE_PHASE_HOOK
                .scope(
                    hook,
                    delete_branch_if_unmoved(&AppState::default(), &repo_s, "feat-late", &tip)
                )
                .await,
            (BranchCleanup::SparedUnreadable, None)
        );
        assert_eq!(validated_branch_tip(&repo_s, "feat-late").await, Some(tip));
    }

    /// A branch deleted out from under the session leaves nothing to report as
    /// kept, and an unreadable name is reported as spared rather than deleted.
    #[tokio::test]
    async fn removal_reports_a_vanished_branch_as_not_requested() {
        let (base, repo_s) = setup_repo("tip-gate-vanished").await;
        let wt = base.path().join("vanished-wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "--detach", &wt_s, "HEAD"]).await;

        let state = AppState::default();
        let outcome = remove_worktree(&state, &repo_s, &wt_s, Some("gone".into()), false, None)
            .await
            .expect("the removal itself succeeds");
        assert_eq!(outcome.branch_cleanup, BranchCleanup::NotRequested);
        assert!(!wt.exists(), "the checkout is gone");
        assert_eq!(
            read_branch_tip(&repo_s, "glob*name").await,
            TipRead::Unreadable
        );
    }

    /// A rev expression over a real branch would resolve under `refs/heads/`, so the tip
    /// read refuses it as a branch name instead of reading a commit.
    #[tokio::test]
    async fn read_branch_tip_refuses_a_rev_expression_over_a_real_branch() {
        let (_base, repo_s) = setup_repo("tip-read-rev-name").await;
        run(&repo_s, &["branch", "rev-base"]).await;
        assert!(matches!(
            read_branch_tip(&repo_s, "rev-base").await,
            TipRead::Present(_)
        ));
        for name in ["rev-base~0", "rev-base^{commit}", "rev-base@{0}"] {
            assert_eq!(
                read_branch_tip(&repo_s, name).await,
                TipRead::Unreadable,
                "{name}"
            );
        }
    }

    #[tokio::test]
    async fn read_branch_tip_is_unreadable_outside_a_repository() {
        let base = tempfile::Builder::new()
            .prefix("gd-wt-tip-no-repo-")
            .tempdir()
            .expect("create temp dir");
        let dir = base.path().to_string_lossy().into_owned();
        assert_eq!(read_branch_tip(&dir, "feat").await, TipRead::Unreadable);
    }

    /// Two branches that differ only in case coexist once one is packed: each name
    /// reads its own tip. On a case-sensitive filesystem these are two ordinary
    /// branches, a passing control.
    #[tokio::test]
    async fn read_branch_tip_reads_each_case_twin_its_own_tip() {
        let (_base, repo_s) = setup_repo("tip-case-twins").await;
        let seed = run(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        run(&repo_s, &["branch", "feat"]).await;
        run(&repo_s, &["pack-refs", "--all"]).await;
        run(&repo_s, &["commit", "-q", "--allow-empty", "-m", "next"]).await;
        let head = run(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        run(&repo_s, &["update-ref", "refs/heads/Feat", &head]).await;
        let listed = run(
            &repo_s,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                "refs/heads",
            ],
        )
        .await;
        assert!(
            listed.contains(&format!("{} {seed}", "refs/heads/feat"))
                && listed.contains(&format!("{} {head}", "refs/heads/Feat")),
            "fixture sanity: {listed}"
        );

        assert_eq!(
            read_branch_tip(&repo_s, "feat").await,
            TipRead::Present(seed)
        );
        assert_eq!(
            read_branch_tip(&repo_s, "Feat").await,
            TipRead::Present(head)
        );
    }

    /// A case variant of the worktree's branch names no ref of its own: pinned, nothing
    /// is removed; unpinned, the checkout goes and the real branch stays. On a
    /// case-sensitive filesystem this is a passing control.
    #[tokio::test]
    async fn worktree_remove_reads_a_case_variant_of_its_branch_as_absent() {
        let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("case-variant", "feat").await;
        let state = AppState::default();
        let err = remove_worktree(
            &state,
            &repo_s,
            &wt_s,
            Some("FEAT".into()),
            false,
            Some(tip.clone()),
        )
        .await
        .expect_err("a pinned case variant refuses");
        assert!(
            matches!(&err, AppError::Command(m)
                if m == "FEAT no longer exists, so nothing was removed."),
            "{err:?}"
        );
        assert!(std::path::Path::new(&wt_s).exists(), "nothing was removed");

        let outcome = remove_worktree(&state, &repo_s, &wt_s, Some("FEAT".into()), false, None)
            .await
            .expect("the removal runs");
        assert_eq!(outcome.branch_cleanup, BranchCleanup::NotRequested);
        assert!(!std::path::Path::new(&wt_s).exists());
        assert_eq!(validated_branch_tip(&repo_s, "feat").await, Some(tip));
    }

    /// git's ref-search fallback would answer for `feat2`; the pinned removal reads it as
    /// gone and removes nothing.
    #[tokio::test]
    async fn worktree_remove_pinned_never_reads_a_ref_search_fallback() {
        for fallback in ["refs/heads/refs/heads/feat2", "refs/tags/refs/heads/feat2"] {
            let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("fallback", "keep").await;
            run(&repo_s, &["update-ref", fallback, "HEAD"]).await;
            let err = remove_worktree(
                &AppState::default(),
                &repo_s,
                &wt_s,
                Some("feat2".into()),
                false,
                Some(tip),
            )
            .await
            .expect_err("a pinned fallback-only name refuses");
            assert!(
                matches!(&err, AppError::Command(m)
                    if m == "feat2 no longer exists, so nothing was removed."),
                "{fallback}: {err:?}"
            );
            assert!(std::path::Path::new(&wt_s).exists(), "nothing was removed");
        }
    }

    /// The exact JSON `removeWorktree` reads in `src/lib/git/worktree.ts`: camelCase
    /// fields and variant tags, both new keys always present, no snake_case spelling.
    #[test]
    fn worktree_remove_outcome_serializes_to_the_ts_wire_shape() {
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        let outcome = |branch_cleanup, deleted: Option<(&String, bool, &str)>, tip_moved| {
            serde_json::to_string(&WorktreeRemoveOutcome {
                branch_cleanup,
                branch_tip: deleted.map(|(tip, _, _)| tip.clone()),
                branch_kept_local: deleted.map(|(_, kept, _)| kept),
                branch_upstream: deleted.map(|(_, _, upstream)| upstream.to_string()),
                branch_session: deleted.map(|_| "s1".to_string()),
                tip_moved,
            })
            .unwrap()
        };
        let mut wires = vec![
            (
                outcome(BranchCleanup::Deleted, Some((&a, true, "origin/x")), None),
                format!(
                    r#"{{"branchCleanup":"deleted","branchTip":"{a}","branchKeptLocal":true,"branchUpstream":"origin/x","branchSession":"s1","tipMoved":null}}"#
                ),
            ),
            (
                outcome(
                    BranchCleanup::SparedMoved,
                    None,
                    Some(WorktreeTipMoved {
                        expected: a.clone(),
                        actual: b.clone(),
                    }),
                ),
                format!(
                    r#"{{"branchCleanup":"sparedMoved","branchTip":null,"branchKeptLocal":null,"branchUpstream":null,"branchSession":null,"tipMoved":{{"expected":"{a}","actual":"{b}"}}}}"#
                ),
            ),
        ];
        for (branch_cleanup, tag) in [
            (BranchCleanup::SparedMoved, "sparedMoved"),
            (BranchCleanup::SparedUnreadable, "sparedUnreadable"),
            (BranchCleanup::NotRequested, "notRequested"),
        ] {
            wires.push((
                outcome(branch_cleanup, None, None),
                format!(
                    r#"{{"branchCleanup":"{tag}","branchTip":null,"branchKeptLocal":null,"branchUpstream":null,"branchSession":null,"tipMoved":null}}"#
                ),
            ));
        }
        for (json, expected) in wires {
            assert_eq!(json, expected);
            for snake in [
                "branch_cleanup",
                "branch_tip",
                "branch_kept_local",
                "branch_upstream",
                "branch_session",
                "tip_moved",
            ] {
                assert!(!json.contains(snake), "{json}");
            }
        }
    }

    /// A repo with a linked worktree on `branch`, created at the seed commit. Returns
    /// (guard, repo, worktree path, the branch's tip).
    async fn pinned_removal_fixture(
        marker: &str,
        branch: &str,
    ) -> (tempfile::TempDir, String, String, String) {
        let (base, repo_s) = setup_repo(marker).await;
        let wt_s = base.path().join("pin-wt").to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-q", "-b", branch, &wt_s, "HEAD"],
        )
        .await;
        let tip = validated_branch_tip(&repo_s, branch).await.unwrap();
        (base, repo_s, wt_s, tip)
    }

    #[tokio::test]
    async fn worktree_remove_pin_that_matches_removes_and_reports_the_tip() {
        let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("pin-match", "pin-match").await;
        let outcome = remove_worktree(
            &AppState::default(),
            &repo_s,
            &wt_s,
            Some("pin-match".into()),
            false,
            Some(tip.to_uppercase()),
        )
        .await
        .expect("the removal runs");
        assert_eq!(
            outcome,
            WorktreeRemoveOutcome {
                branch_cleanup: BranchCleanup::Deleted,
                branch_tip: Some(tip),
                branch_kept_local: Some(false),
                branch_upstream: None,
                branch_session: None,
                tip_moved: None,
            }
        );
        assert!(!std::path::Path::new(&wt_s).exists());
        assert_eq!(validated_branch_tip(&repo_s, "pin-match").await, None);
    }

    /// The branch gained a commit after the caller read it: nothing is removed, the
    /// worktree is still registered, and the outcome names where the branch is.
    #[tokio::test]
    async fn worktree_remove_pin_that_is_stale_removes_nothing() {
        let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("pin-stale", "pin-stale").await;
        std::fs::write(std::path::Path::new(&wt_s).join("later.txt"), "later\n").unwrap();
        run(&wt_s, &["add", "-A"]).await;
        run(&wt_s, &["commit", "-qm", "landed after the read"]).await;
        let actual = validated_branch_tip(&repo_s, "pin-stale").await.unwrap();
        assert_ne!(actual, tip, "fixture sanity");

        let outcome = remove_worktree(
            &AppState::default(),
            &repo_s,
            &wt_s,
            Some("pin-stale".into()),
            true,
            Some(tip.clone()),
        )
        .await
        .expect("a moved pin is an outcome");
        assert_eq!(
            outcome,
            WorktreeRemoveOutcome {
                branch_cleanup: BranchCleanup::SparedMoved,
                branch_tip: None,
                branch_kept_local: None,
                branch_upstream: None,
                branch_session: None,
                tip_moved: Some(WorktreeTipMoved {
                    expected: tip,
                    actual: actual.clone(),
                }),
            }
        );
        assert!(std::path::Path::new(&wt_s).join("later.txt").exists());
        assert!(
            registry(&repo_s).await.contains("/pin-wt"),
            "still registered"
        );
        assert_eq!(
            validated_branch_tip(&repo_s, "pin-stale").await,
            Some(actual)
        );
    }

    /// The mark is the one the branch had when it was deleted, and one that stays says none.
    #[tokio::test]
    async fn a_removal_answers_with_the_mark_its_delete_read() {
        use crate::git::branches::{DeletePhase, DeletePhaseHook, DELETE_PHASE_HOOK};
        let state = AppState::default();
        let key = "branch.feat.gitdesktopSession";
        let sets = |id: &'static str| ["config", key, id];
        let unsets = ["config", "--unset", key];
        for (before, meanwhile, pinned, expected) in [
            (Some("s1"), None, None, Some("s1")),
            (Some("s1"), Some(sets("s2")), None, Some("s2")),
            (None, Some(sets("s2")), None, Some("s2")),
            (Some("s1"), Some(unsets), None, None),
            (Some("s1"), None, Some("a".repeat(40)), None),
        ] {
            let case = format!("{before:?} {meanwhile:?} {pinned:?}");
            let (_dir, repo, wt, _tip) = pinned_removal_fixture("mark-read", "feat").await;
            if let Some(id) = before {
                run(&repo, &sets(id)).await;
            }
            let hook: DeletePhaseHook = {
                let repo = repo.clone();
                std::sync::Arc::new(move |phase| {
                    let repo = repo.clone();
                    Box::pin(async move {
                        if let Some(args) = meanwhile.filter(|_| phase == DeletePhase::BeforeDelete)
                        {
                            run(&repo, &args).await;
                        }
                    })
                })
            };
            let is_pinned = pinned.is_some();
            let removal = remove_worktree(&state, &repo, &wt, Some("feat".into()), false, pinned);
            let outcome = DELETE_PHASE_HOOK.scope(hook, removal).await.unwrap();
            let is_deleted = outcome.branch_cleanup == BranchCleanup::Deleted;
            assert_eq!(is_deleted, !is_pinned, "{case}");
            assert_eq!(outcome.branch_session.as_deref(), expected, "{case}");
        }
    }

    /// `branchKeptLocal` is set exactly when the branch was deleted, on every outcome a
    /// removal produces, and a marked branch removed with its worktree reports its mark.
    #[tokio::test]
    async fn worktree_remove_reports_kept_local_only_for_a_deleted_branch() {
        use crate::git::branches::{DeletePhase, DeletePhaseHook, DELETE_PHASE_HOOK};
        let state = AppState::default();
        let mut outcomes = Vec::new();

        let (_g1, repo, wt, _tip) = pinned_removal_fixture("kl-deleted", "kl-deleted").await;
        run(
            &repo,
            &["config", "branch.kl-deleted.gitdesktopLocalOnly", "true"],
        )
        .await;
        let deleted = remove_worktree(&state, &repo, &wt, Some("kl-deleted".into()), false, None)
            .await
            .unwrap();
        assert_eq!(deleted.branch_cleanup, BranchCleanup::Deleted);
        assert_eq!(deleted.branch_kept_local, Some(true));
        outcomes.push(deleted);

        // The branch moves after the worktree is gone, before the delete's guards.
        let (_g2, repo, wt, _tip) = pinned_removal_fixture("kl-moved", "kl-moved").await;
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "later"]).await;
        let hook: DeletePhaseHook = {
            let repo = repo.clone();
            std::sync::Arc::new(move |phase| {
                let repo = repo.clone();
                Box::pin(async move {
                    if phase == DeletePhase::BeforeGuards {
                        run(&repo, &["branch", "-f", "kl-moved", "HEAD"]).await;
                    }
                })
            })
        };
        let moved = DELETE_PHASE_HOOK
            .scope(
                hook,
                remove_worktree(&state, &repo, &wt, Some("kl-moved".into()), false, None),
            )
            .await
            .unwrap();
        assert_eq!(moved.branch_cleanup, BranchCleanup::SparedMoved);
        outcomes.push(moved);

        let (_g3, repo, wt, _tip) = pinned_removal_fixture("kl-none", "kl-none").await;
        let none = remove_worktree(&state, &repo, &wt, None, false, None)
            .await
            .unwrap();
        assert_eq!(none.branch_cleanup, BranchCleanup::NotRequested);
        outcomes.push(none);

        // The main checkout's own branch: the delete's guard refuses it.
        let (_g4, repo, wt, _tip) = pinned_removal_fixture("kl-current", "kl-current").await;
        let current = run(&repo, &["branch", "--show-current"])
            .await
            .trim()
            .to_string();
        let refused = remove_worktree(&state, &repo, &wt, Some(current), false, None)
            .await
            .unwrap();
        assert_eq!(refused.branch_cleanup, BranchCleanup::SparedUnreadable);
        outcomes.push(refused);

        let (_g5, repo, wt, _tip) = pinned_removal_fixture("kl-pin", "kl-pin").await;
        let pin_miss = remove_worktree(
            &state,
            &repo,
            &wt,
            Some("kl-pin".into()),
            false,
            Some("a".repeat(40)),
        )
        .await
        .unwrap();
        assert!(pin_miss.tip_moved.is_some(), "{pin_miss:?}");
        outcomes.push(pin_miss);

        for outcome in &outcomes {
            let deleted = outcome.branch_cleanup == BranchCleanup::Deleted;
            assert_eq!(outcome.branch_session, None, "{outcome:?}");
            assert_eq!(outcome.branch_kept_local.is_some(), deleted, "{outcome:?}");
            assert_eq!(outcome.branch_tip.is_some(), deleted, "{outcome:?}");
            if !deleted {
                assert_eq!(outcome.branch_upstream, None, "{outcome:?}");
            }
        }
    }

    /// The refusals that remove nothing: a pin without a branch, a malformed pin, and a
    /// pin for a branch that does not exist.
    #[tokio::test]
    async fn worktree_remove_pin_refusals_remove_nothing() {
        let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("pin-refuse", "pin-refuse").await;
        let state = AppState::default();
        for branch in [None, Some(String::new())] {
            let message = invalid_argument(
                remove_worktree(&state, &repo_s, &wt_s, branch, true, Some(tip.clone())).await,
            );
            assert_eq!(message, "expectedBranchTip needs a branch");
        }
        let message = invalid_argument(
            remove_worktree(
                &state,
                &repo_s,
                &wt_s,
                Some("pin-refuse".into()),
                true,
                Some(tip[..12].to_string()),
            )
            .await,
        );
        assert_eq!(
            message,
            "expectedBranchTip must be a full commit id (40 or 64 hex characters)"
        );
        let err = remove_worktree(
            &state,
            &repo_s,
            &wt_s,
            Some("no-such-branch".into()),
            true,
            Some(tip.clone()),
        )
        .await
        .expect_err("a pinned branch that is gone refuses");
        assert!(
            matches!(&err, AppError::Command(m)
                if m == "no-such-branch no longer exists, so nothing was removed."),
            "{err:?}"
        );
        assert!(std::path::Path::new(&wt_s).exists(), "nothing was removed");
        assert!(registry(&repo_s).await.contains("/pin-wt"));
        assert_eq!(validated_branch_tip(&repo_s, "pin-refuse").await, Some(tip));
    }

    /// A pinned branch whose tip can't be read (here a name the tip read refuses) removes
    /// nothing and says so.
    #[tokio::test]
    async fn worktree_remove_pin_on_an_unreadable_tip_removes_nothing() {
        let (_base, repo_s, wt_s, tip) =
            pinned_removal_fixture("pin-unreadable", "pin-unreadable").await;
        let err = remove_worktree(
            &AppState::default(),
            &repo_s,
            &wt_s,
            Some("bad:name".into()),
            true,
            Some(tip.clone()),
        )
        .await
        .expect_err("an unreadable pinned tip refuses");
        assert!(
            matches!(&err, AppError::Command(m)
                if m == "bad:name's commit couldn't be read, so nothing was removed."),
            "{err:?}"
        );
        assert!(std::path::Path::new(&wt_s).exists(), "nothing was removed");
        assert!(registry(&repo_s).await.contains("/pin-wt"));
        assert_eq!(
            validated_branch_tip(&repo_s, "pin-unreadable").await,
            Some(tip)
        );
    }

    #[tokio::test]
    async fn worktree_remove_pin_absent_still_reports_the_deleted_tip() {
        let (_base, repo_s, wt_s, tip) = pinned_removal_fixture("pin-none", "pin-none").await;
        let outcome = remove_worktree(
            &AppState::default(),
            &repo_s,
            &wt_s,
            Some("pin-none".into()),
            false,
            None,
        )
        .await
        .expect("the removal runs");
        assert_eq!(outcome.branch_cleanup, BranchCleanup::Deleted);
        assert_eq!(outcome.branch_tip, Some(tip));
        assert_eq!(outcome.tip_moved, None);
    }

    fn invalid_argument(result: AppResult<impl std::fmt::Debug>) -> String {
        match result {
            Err(AppError::InvalidArgument(message)) => message,
            other => panic!("expected InvalidArgument, got {other:?}"),
        }
    }

    #[test]
    fn worktree_path_arg_trims_and_refuses_blank_and_option_shapes() {
        assert_eq!(worktree_path_arg("  C:/x/wt \n").unwrap(), "C:/x/wt");
        assert_eq!(worktree_path_arg("rel/wt").unwrap(), "rel/wt");
        for blank in ["", "   ", "\t\n"] {
            assert_eq!(
                invalid_argument(worktree_path_arg(blank)),
                "a worktree path is required"
            );
        }
        for option in ["-x", " -x", "--force"] {
            assert_eq!(
                invalid_argument(worktree_path_arg(option)),
                "path must not start with '-'"
            );
        }
    }

    #[test]
    fn listed_worktree_path_arg_keeps_the_path_exact_or_refuses() {
        for exact in ["/r/a\nb", "C:/x/wt"] {
            assert_eq!(listed_worktree_path_arg(exact).unwrap(), exact);
        }
        for padded in ["/r/review\r", "/r/review ", " /r/wt"] {
            assert!(
                invalid_argument(listed_worktree_path_arg(padded)).contains("white space"),
                "{padded:?}"
            );
        }
        for blank in ["", "   ", "\t\r\n"] {
            assert_eq!(
                invalid_argument(listed_worktree_path_arg(blank)),
                "a worktree path is required"
            );
        }
        for option in ["-x", " -x", "\t--force"] {
            assert_eq!(
                invalid_argument(listed_worktree_path_arg(option)),
                "path must not start with '-'"
            );
        }
    }

    /// Each listed path's lock state, in order; panics when one isn't listed.
    #[cfg(unix)]
    async fn lock_states<const N: usize>(repo: &str, paths: [&str; N]) -> [bool; N] {
        let records = list_worktree_records(repo).await.unwrap();
        paths.map(|p| {
            records
                .iter()
                .find(|r| r.path == p)
                .unwrap_or_else(|| panic!("{p:?} not listed: {records:?}"))
                .locked
                .is_some()
        })
    }

    /// Two linked worktrees beside the main one, `review` and `review` + `suffix`,
    /// built from git's spelling of the fixture dir; `None` on a git without
    /// `worktree list -z`, whose plain listing can't keep the odd sibling's
    /// full path.
    #[cfg(unix)]
    async fn sibling_worktrees(
        marker: &str,
        suffix: &str,
    ) -> Option<(tempfile::TempDir, String, String, String)> {
        let (g, repo_s) = setup_repo(marker).await;
        if !git_lists_worktrees_with_z(&repo_s).await {
            eprintln!("git without worktree list -z: skipping");
            return None;
        }
        let main = list_worktree_records(&repo_s).await.unwrap()[0]
            .path
            .clone();
        let base = Path::new(&main).parent().unwrap();
        let plain = base.join("review").to_string_lossy().into_owned();
        let odd = format!("{plain}{suffix}");
        run(&repo_s, &["worktree", "add", "-q", "-b", "rv", &plain]).await;
        run(&repo_s, &["worktree", "add", "-q", "-b", "rv-odd", &odd]).await;
        Some((g, repo_s, plain, odd))
    }

    /// Lock and unlock refuse a listed path that ends in `\r`, leaving both
    /// worktrees' lock state as it was: trimmed, it would name `review`.
    #[cfg(unix)]
    #[tokio::test]
    async fn lock_and_unlock_refuse_a_trailing_cr_path() {
        let Some((_g, repo, plain, cr)) = sibling_worktrees("lock-cr", "\r").await else {
            return;
        };
        let state = AppState::default();
        run(&repo, &["worktree", "lock", &plain]).await;
        let refused = |r: AppResult<()>| {
            assert!(invalid_argument(r).contains("white space"));
        };
        refused(lock_worktree(&state, &repo, &cr, None).await);
        assert_eq!(lock_states(&repo, [&plain, &cr]).await, [true, false]);
        refused(unlock_worktree(&state, &repo, &cr).await);
        assert_eq!(lock_states(&repo, [&plain, &cr]).await, [true, false]);
        run(&repo, &["worktree", "lock", &cr]).await;
        refused(unlock_worktree(&state, &repo, &cr).await);
        assert_eq!(lock_states(&repo, [&plain, &cr]).await, [true, true]);
    }

    /// A folder name with an interior line feed is locked and unlocked by its
    /// exact listed path; the other worktree keeps its lock.
    #[cfg(unix)]
    #[tokio::test]
    async fn lock_and_unlock_act_on_an_interior_line_feed_path() {
        let Some((_g, repo, plain, lf)) = sibling_worktrees("lock-lf", "\nx").await else {
            return;
        };
        let state = AppState::default();
        run(&repo, &["worktree", "lock", &plain]).await;
        lock_worktree(&state, &repo, &lf, None).await.unwrap();
        assert_eq!(lock_states(&repo, [&plain, &lf]).await, [true, true]);
        unlock_worktree(&state, &repo, &lf).await.unwrap();
        assert_eq!(lock_states(&repo, [&plain, &lf]).await, [true, false]);
    }

    /// Whether each path is listed as a worktree, in order.
    #[cfg(unix)]
    async fn listed_states<const N: usize>(repo: &str, paths: [&str; N]) -> [bool; N] {
        let records = list_worktree_records(repo).await.unwrap();
        paths.map(|p| records.iter().any(|r| r.path == p))
    }

    /// Move takes an interior-line-feed path exactly: that worktree moves and
    /// `review` stays where it was.
    #[cfg(unix)]
    #[tokio::test]
    async fn move_acts_on_an_interior_line_feed_path() {
        let Some((_g, repo, plain, lf)) = sibling_worktrees("move-lf", "\nx").await else {
            return;
        };
        let to = format!("{plain}-moved");
        move_worktree(&AppState::default(), &repo, &lf, &to)
            .await
            .unwrap();
        assert_eq!(
            listed_states(&repo, [&plain, &lf, &to]).await,
            [true, false, true]
        );
    }

    /// Move refuses a listed `from` path that ends in `\r`: trimmed, it would
    /// name `review`. Both worktrees stay listed and the target isn't created.
    #[cfg(unix)]
    #[tokio::test]
    async fn move_refuses_a_trailing_cr_path() {
        let Some((_g, repo, plain, cr)) = sibling_worktrees("move-cr", "\r").await else {
            return;
        };
        let to = format!("{plain}-moved");
        let refused = move_worktree(&AppState::default(), &repo, &cr, &to).await;
        assert!(invalid_argument(refused).contains("white space"));
        assert_eq!(listed_states(&repo, [&plain, &cr]).await, [true, true]);
        assert!(!Path::new(&to).exists(), "the target was created");
    }

    #[test]
    fn ambiguous_worktree_path_refusals_are_lexical_and_windows_scoped() {
        let refused = [
            ("C:/x/wt.", "\"wt.\" ends in a dot or space"),
            ("C:/x/wt /y", "\"wt \" ends in a dot or space"),
            ("C:/x/nul", "\"nul\" is a reserved Windows device name"),
            (
                "C:/x/con.txt/y",
                "\"con.txt\" is a reserved Windows device name",
            ),
            ("C:/x/a\nb", "\"a\\nb\" contains a control character"),
        ];
        for (path, lead) in refused {
            let message = invalid_argument(refuse_ambiguous_worktree_path(path, true));
            assert!(message.starts_with(lead), "{path:?}: {message}");
            assert!(
                message.ends_with("choose another folder name."),
                "{message}"
            );
        }
        for path in ["C:/x/GitDesktop-pr-255", "C:/x/nully", "../wt", "C:/x/./wt"] {
            assert!(
                refuse_ambiguous_worktree_path(path, true).is_ok(),
                "{path:?}"
            );
        }
        for (path, _) in &refused[..4] {
            assert!(
                refuse_ambiguous_worktree_path(path, false).is_ok(),
                "{path:?}"
            );
        }
        assert!(refuse_ambiguous_worktree_path("/x/a\nb", false).is_err());
        assert!(refuse_ambiguous_worktree_path("/x/a\0b", false).is_err());
    }

    #[test]
    fn drive_relative_worktree_paths_are_refused_with_the_full_path_remedy() {
        for path in ["C:../main", "C:x", "C:", "c:.", "C:..", "C:x\\y"] {
            let message = invalid_argument(refuse_ambiguous_worktree_path(path, true));
            assert!(
                message.starts_with(&format!(
                    "\"{path}\" is relative to drive C:'s current folder"
                )),
                "{path:?}: {message}"
            );
            assert!(
                message.ends_with(
                    "use a full path like C:\\... or a path relative to the repository."
                ),
                "{message}"
            );
            assert!(
                refuse_ambiguous_worktree_path(path, false).is_ok(),
                "{path:?}"
            );
        }
        for path in ["C:/x", "C:\\x", "../x", "sub/x", "\\x", "/x", "ab:c", "1:x"] {
            assert!(
                refuse_ambiguous_worktree_path(path, true).is_ok(),
                "{path:?}"
            );
        }
    }

    /// The checkout UI reads every key off this error and sends `path` and `head`
    /// back on the forced retry, so the kind, the key spellings and their order are
    /// the contract.
    #[test]
    fn worktree_diverged_serializes_to_the_pinned_wire_shape() {
        let one = AppError::WorktreeDiverged {
            path: "C:/wt/GitDesktop-pr-255".to_string(),
            shown_path: "C:/wt/GitDesktop-pr-255".to_string(),
            head: "1111111111111111111111111111111111111111".to_string(),
            commits: vec![DivergedCommit {
                sha: "2222222222222222222222222222222222222222".to_string(),
                subject: "local work".to_string(),
            }],
            more: false,
            dirty: false,
            untracked: 0,
        };
        let wire = serde_json::to_string(&one).unwrap();
        assert_eq!(
            wire,
            r#"{"kind":"worktreeDiverged","message":"The worktree at C:/wt/GitDesktop-pr-255 has 1 commit that isn't on the pull request's branch.","path":"C:/wt/GitDesktop-pr-255","head":"1111111111111111111111111111111111111111","commits":[{"sha":"2222222222222222222222222222222222222222","subject":"local work"}],"more":false,"dirty":false,"untracked":0}"#
        );
        assert!(!wire.contains('_'), "{wire}");

        let many = AppError::WorktreeDiverged {
            path: "C:/wt/pr".to_string(),
            shown_path: "C:/wt/pr".to_string(),
            head: "1111111111111111111111111111111111111111".to_string(),
            commits: vec![
                DivergedCommit {
                    sha: "3333333333333333333333333333333333333333".to_string(),
                    subject: "newest".to_string(),
                },
                DivergedCommit {
                    sha: "2222222222222222222222222222222222222222".to_string(),
                    subject: "older".to_string(),
                },
            ],
            more: true,
            dirty: true,
            untracked: 3,
        };
        let wire = serde_json::to_string(&many).unwrap();
        assert_eq!(
            wire,
            r#"{"kind":"worktreeDiverged","message":"The worktree at C:/wt/pr has more than 20 commits that aren't on the pull request's branch. It also has uncommitted changes.","path":"C:/wt/pr","head":"1111111111111111111111111111111111111111","commits":[{"sha":"3333333333333333333333333333333333333333","subject":"newest"},{"sha":"2222222222222222222222222222222222222222","subject":"older"}],"more":true,"dirty":true,"untracked":3}"#
        );
        assert!(!wire.contains('_'), "{wire}");
    }

    #[test]
    fn diverged_message_counts_and_dirty_suffix() {
        let lead = "The worktree at C:/wt has";
        let tail = "on the pull request's branch.";
        let dirty = " It also has uncommitted changes.";
        for (count, more, n) in [
            (1, false, "1 commit that isn't"),
            (3, false, "3 commits that aren't"),
            (20, true, "more than 20 commits that aren't"),
        ] {
            assert_eq!(
                diverged_message("C:/wt", count, more, false),
                format!("{lead} {n} {tail}")
            );
            assert_eq!(
                diverged_message("C:/wt", count, more, true),
                format!("{lead} {n} {tail}{dirty}")
            );
        }
    }

    fn wt_entry(is_main: bool, branch: &str, head: &str, detached: bool) -> WtEntry {
        WtEntry {
            is_main,
            branch: branch.to_string(),
            head: head.to_string(),
            detached,
            path: "C:/wt/pr".to_string(),
        }
    }

    fn wt_probe(tip_local: bool, entry: Option<WtEntry>) -> WtProbe {
        WtProbe { tip_local, entry }
    }

    /// Only a fork PR refuses, and only for a linked worktree on the bare head, an
    /// ownerless fork (local == head) included: the PR's own `<owner>/<head>` worktree,
    /// the main checkout (its own refusal), a detached one and a same-repo PR all pass.
    #[test]
    fn own_branch_namesake_of_a_fork_head_is_refused() {
        let sha = "1111111111111111111111111111111111111111";
        let check = |entry: WtEntry, head: &str, local: &str, fork: bool| {
            refuse_own_head_namesake(Some(&entry), "C:/wt/x", head, local, fork)
        };
        let on = |branch: &str| wt_entry(false, branch, sha, false);
        // Owner-known fork, worktree on the bare head.
        assert_eq!(
            invalid_argument(check(on("main"), "main", "alice/main", true)),
            "C:/wt/x is on your own branch main, not the pull request's alice/main — pick a new folder."
        );
        // Ownerless fork: the local name is the bare head, and the identity is unknown.
        assert_eq!(
            invalid_argument(check(on("main"), "main", "main", true)),
            "C:/wt/x is on branch main, which may be your own: GitHub no longer names this pull request's fork, so its branch can't be told apart from yours — nothing was checked out."
        );
        // Same-repo PR on its own branch, and an owner-known fork on its prefixed one.
        assert!(check(on("main"), "main", "main", false).is_ok());
        assert!(check(on("alice/main"), "main", "alice/main", true).is_ok());
        assert!(check(on("other"), "main", "alice/main", true).is_ok());
        assert!(check(on("other"), "main", "main", true).is_ok());
        assert!(check(on("other"), "main", "main", false).is_ok());
        assert!(check(wt_entry(false, "", sha, true), "main", "main", true).is_ok());
        assert!(check(wt_entry(true, "main", sha, false), "main", "main", true).is_ok());
        assert!(refuse_own_head_namesake(None, "C:/wt/x", "main", "main", true).is_ok());
    }

    #[test]
    fn force_gate_refuses_non_worktrees_and_moved_heads() {
        let expected = "1111111111111111111111111111111111111111";
        let moved = "2222222222222222222222222222222222222222";
        let gate = |entry: Option<WtEntry>| {
            let probe = wt_probe(true, entry);
            match force_gate(&probe, expected, "feat") {
                ForceGate::NotAWorktree => "not-a-worktree".to_string(),
                ForceGate::Changed => "changed".to_string(),
                ForceGate::Moved(e) => format!("moved:{}", e.head),
                ForceGate::Proceed => "proceed".to_string(),
            }
        };
        assert_eq!(gate(None), "not-a-worktree");
        assert_eq!(
            gate(Some(wt_entry(true, "feat", expected, false))),
            "not-a-worktree"
        );
        assert_eq!(
            gate(Some(wt_entry(false, "", expected, true))),
            "not-a-worktree"
        );
        assert_eq!(
            gate(Some(wt_entry(false, "other", expected, false))),
            "changed"
        );
        assert_eq!(
            gate(Some(wt_entry(false, "other", moved, false))),
            "changed"
        );
        assert_eq!(
            gate(Some(wt_entry(false, "feat", moved, false))),
            format!("moved:{moved}")
        );
        assert_eq!(
            gate(Some(wt_entry(false, "feat", expected, false))),
            "proceed"
        );
    }

    /// The checkout names the local branch itself (`--branch`), so both spellings can
    /// exist at once and only the passed name is the PR's branch: a worktree on the
    /// other one is never offered a reset or a confirm list.
    #[test]
    fn on_pr_branch_matches_only_the_passed_local_name() {
        let e = |branch: &str| wt_entry(false, branch, "h", false);
        assert!(on_pr_branch(&e("alice/main"), "alice/main"));
        assert!(!on_pr_branch(&e("main"), "alice/main"));
        assert!(on_pr_branch(&e("main"), "main"));
        assert!(!on_pr_branch(&e("alice/main"), "main"));
        assert!(!on_pr_branch(&wt_entry(true, "feat", "h", false), "feat"));
        assert!(!on_pr_branch(&wt_entry(false, "feat", "h", true), "feat"));

        let expected = "1111111111111111111111111111111111111111";
        for (branch, verdict) in [("main", "changed"), ("alice/main", "proceed")] {
            let probe = wt_probe(true, Some(wt_entry(false, branch, expected, false)));
            let got = match force_gate(&probe, expected, "alice/main") {
                ForceGate::Changed => "changed",
                ForceGate::Proceed => "proceed",
                other => panic!("{other:?}"),
            };
            assert_eq!(got, verdict, "{branch}");
            assert_eq!(
                pre_spawn_candidate(&probe, "alice/main").is_some(),
                verdict == "proceed"
            );
        }
    }

    #[test]
    fn pre_and_post_spawn_candidates_need_tip_branch_and_progress() {
        let on_pr = || Some(wt_entry(false, "feat", "h", false));
        let main = || Some(wt_entry(true, "feat", "h", false));
        let other = || Some(wt_entry(false, "other", "h", false));

        assert!(pre_spawn_candidate(&wt_probe(true, on_pr()), "feat").is_some());
        assert!(pre_spawn_candidate(&wt_probe(false, on_pr()), "feat").is_none());
        assert!(pre_spawn_candidate(&wt_probe(true, None), "feat").is_none());
        assert!(pre_spawn_candidate(&wt_probe(true, main()), "feat").is_none());
        assert!(pre_spawn_candidate(&wt_probe(true, other()), "feat").is_none());

        let post =
            |pre: WtProbe, post: WtProbe| post_spawn_candidate(&pre, &post, "feat").is_some();
        // No progress: same tip state, same branch.
        assert!(!post(wt_probe(true, on_pr()), wt_probe(true, on_pr())));
        // The tip arrived.
        assert!(post(wt_probe(false, on_pr()), wt_probe(true, on_pr())));
        // The worktree was created, or switched onto the PR's branch.
        assert!(post(wt_probe(true, None), wt_probe(true, on_pr())));
        assert!(post(wt_probe(true, other()), wt_probe(true, on_pr())));
        // Progress alone is not enough.
        assert!(!post(wt_probe(false, None), wt_probe(true, main())));
        assert!(!post(wt_probe(false, None), wt_probe(true, other())));
        assert!(!post(wt_probe(true, None), wt_probe(false, on_pr())));
    }

    /// The non-force twin of force_gate's main-entry filter: gh would otherwise check
    /// the PR's branch out in the user's main checkout.
    #[test]
    fn main_worktree_is_refused_before_any_spawn() {
        assert_eq!(
            invalid_argument(refuse_main_worktree(
                Some(&wt_entry(true, "main", "h", false)),
                "C:/repo"
            )),
            "C:/repo is this repository's main checkout — pick a new folder, or the pull request's own worktree."
        );
        for entry in [
            None,
            Some(wt_entry(false, "other", "h", false)),
            Some(wt_entry(false, "", "h", true)),
            Some(wt_entry(false, "feat", "h", false)),
        ] {
            assert!(refuse_main_worktree(entry.as_ref(), "C:/wt").is_ok());
        }
    }

    #[test]
    fn same_wt_path_ignores_separator_case_and_trailing_slash() {
        // `\` is a separator only on Windows.
        let windows = cfg!(windows);
        assert_eq!(same_wt_path("C:\\Repos\\WT", "c:/repos/wt"), windows);
        assert!(same_wt_path("C:/repos/wt/", "C:/repos/wt"));
        assert_eq!(same_wt_path("C:/repos/wt\\", "c:/Repos/wt"), windows);
        assert!(!same_wt_path("C:/repos/wt", "C:/repos/wt2"));
        assert!(!same_wt_path("C:/repos/wt", "C:/repos"));
    }

    /// Only line terminators come off a printed path; spaces are part of its name.
    #[test]
    fn stdout_path_trims_only_the_line_terminator() {
        assert_eq!(stdout_path("/tmp/project \n"), "/tmp/project ");
        assert_eq!(stdout_path("C:/repo\r\n"), "C:/repo");
        assert_eq!(stdout_path(" /lead"), " /lead");
        assert_eq!(stdout_path("/a/b"), "/a/b");
    }

    /// Every platform's arm on every platform: (windows, fold_case) for Windows, macOS
    /// and other POSIX. Backslashes fold only on Windows, case on Windows and macOS.
    #[test]
    fn same_wt_spelling_folds_case_only_when_asked() {
        let (win, mac, posix) = ((true, true), (false, true), (false, false));
        let rows: [(&str, &str, [bool; 3]); 5] = [
            ("/tmp/wt/", "/tmp/wt", [true, true, true]),
            ("/tmp/review", "/tmp/review2", [false, false, false]),
            ("/tmp/Review", "/tmp/review", [true, true, false]),
            ("/tmp/review\\one", "/tmp/review/one", [true, false, false]),
            ("C:\\repos\\wt\\", "C:/repos/wt", [true, false, false]),
        ];
        for (a, b, want) in rows {
            for ((windows, fold), want) in [win, mac, posix].into_iter().zip(want) {
                assert_eq!(
                    same_wt_spelling(a, b, windows, fold),
                    want,
                    "{a} vs {b}, windows {windows}, fold {fold}"
                );
            }
        }
    }

    /// A differently-cased target matches the registered worktree exactly when the
    /// volume makes it the same folder (macOS default APFS), and is a new folder on a
    /// case-sensitive one (Linux, case-sensitive APFS).
    #[cfg(unix)]
    #[tokio::test]
    async fn registry_case_match_follows_the_volume() {
        let (base, repo) = setup_repo("case-exact").await;
        let review = base.path().join("review").to_string_lossy().into_owned();
        let upper = base.path().join("Review").to_string_lossy().into_owned();
        run(
            &repo,
            &["worktree", "add", "-q", "-b", "rv", &review, "HEAD"],
        )
        .await;
        assert!(registered_worktree(&repo, &review).await.unwrap().is_some());
        let folds = std::path::Path::new(&upper).exists();
        let hit = registered_worktree(&repo, &upper).await.unwrap();
        assert_eq!(hit.is_some(), folds, "volume folds case: {folds}");
    }

    /// The match logic over an injected filesystem answer, on every platform: Windows
    /// folds spelling; elsewhere a case-only difference needs the same directory.
    #[test]
    fn case_only_matches_need_the_filesystem_off_windows() {
        let (yes, no) = (|_: &str, _: &str| true, |_: &str, _: &str| false);
        assert!(wt_paths_match("C:\\Repos\\WT", "c:/repos/wt", true, no));
        assert!(wt_paths_match("/r/wt/", "/r/wt", false, no));
        assert!(!wt_paths_match("/r/Review", "/r/review", false, no));
        assert!(wt_paths_match("/r/Review", "/r/review", false, yes));
        assert!(!wt_paths_match(
            "/r/review\\one",
            "/r/review/one",
            false,
            no
        ));
    }

    /// The guard's path rule over injected filesystem answers: paths whose
    /// spellings and canonical paths differ beyond case are another checkout
    /// even as the same directory (a bind mount). Off Windows a case-only
    /// difference in either is the caller exactly when the filesystem says one
    /// directory; Windows folds case outright in spellings. Canonical paths
    /// compare as Rust `Path`s, which keep the case of ordinary components
    /// (drive letters still compare case-insensitively).
    #[test]
    fn checkout_identity_is_the_listed_path_not_the_same_directory() {
        let (yes, no) = (|_: &str, _: &str| true, |_: &str, _: &str| false);
        let p = |s: &'static str| Some(Path::new(s));
        let unread = (None, None);
        let (mnt, srv) = ("/mnt/linked", "/srv/repo");
        for canonical in [unread, (p(mnt), None), (None, p(srv)), (p(mnt), p(srv))] {
            assert!(
                !checkouts_match(mnt, srv, false, canonical, yes),
                "{canonical:?}"
            );
        }
        assert!(checkouts_match("/r/Repo", "/r/repo", false, unread, yes));
        assert!(!checkouts_match("/r/Repo", "/r/repo", false, unread, no));
        assert!(checkouts_match("/r/repo/", "/r/repo", false, unread, no));
        let canonical = (p("/private/var/r"), p("/private/var/r"));
        assert!(checkouts_match(
            "/var/r",
            "/private/var/r",
            false,
            canonical,
            no
        ));
        let (var, git) = ("/var/x/Repo", "/private/var/x/repo");
        let canonical = (p("/private/var/x/Repo"), p(git));
        assert!(checkouts_match(var, git, false, canonical, yes));
        assert!(!checkouts_match(var, git, false, canonical, no));
        assert!(checkouts_match(
            r"C:\Repos\WT",
            "c:/repos/wt",
            true,
            unread,
            no
        ));
        assert!(!checkouts_match("C:/repos/wt", "D:/wt", true, unread, yes));
        // A junction caller resolves to its on-disk case; a sibling in a
        // case-sensitive folder differs only in case and is another directory.
        let junction = (p(r"C:\wt\repo"), p(r"C:\wt\REPO"));
        assert!(!checkouts_match(
            r"C:\view\current",
            r"C:\wt\REPO",
            true,
            junction,
            no
        ));
        let same = (p(r"C:\wt\repo"), p(r"C:\wt\repo"));
        assert!(checkouts_match(
            r"C:\view\current",
            r"C:\wt\repo",
            true,
            same,
            no
        ));
    }

    /// A spelling match answers without a filesystem read; any other pair
    /// reads both canonical paths before the path rule decides.
    #[test]
    fn a_spelling_match_reads_nothing_from_disk() {
        let reads = std::cell::Cell::new(0);
        let unread = |_: &str| {
            reads.set(reads.get() + 1);
            None
        };
        let (yes, no) = (|_: &str, _: &str| true, |_: &str, _: &str| false);
        assert!(checkout_on_disk("/r/repo/", "/r/repo", false, unread, no));
        assert!(checkout_on_disk(r"C:\R\WT", "c:/r/wt", true, unread, no));
        assert_eq!(reads.get(), 0, "a spelling match canonicalized");
        assert!(!checkout_on_disk("/r/a", "/r/b", false, unread, yes));
        assert!(checkout_on_disk("/r/Repo", "/r/repo", false, unread, yes));
        assert_eq!(reads.get(), 4);
        let one = |_: &str| Some(PathBuf::from("/private/var/r"));
        assert!(checkout_on_disk("/var/r", "/private/var/r", false, one, no));
    }

    /// Equal canonical paths match even when they aren't UTF-8.
    #[cfg(unix)]
    #[test]
    fn equal_non_utf8_canonical_paths_match() {
        use std::os::unix::ffi::OsStrExt;
        let raw = Path::new(std::ffi::OsStr::from_bytes(b"/r/\xff"));
        let no = |_: &str, _: &str| false;
        assert!(checkouts_match(
            "/a",
            "/b",
            false,
            (Some(raw), Some(raw)),
            no
        ));
    }

    #[tokio::test]
    async fn add_user_refuses_ambiguous_windows_paths() {
        let (base, repo) = setup_repo("ambiguous-path").await;
        let root = base.path().to_string_lossy().into_owned();
        let mut paths = vec![format!("{root}/a\nb")];
        if cfg!(windows) {
            paths.push(format!("{root}/wt."));
            paths.push(format!("{root}/nul"));
            paths.push(format!("{root}/con.txt/wt"));
        }
        for path in paths {
            let expected = refuse_ambiguous_worktree_path(&path, cfg!(windows))
                .unwrap_err()
                .to_string();
            let result =
                git_worktree_add_user_core(&AppState::default(), &repo, &path, "feat", true, None)
                    .await;
            assert!(
                matches!(&result, Err(e @ AppError::InvalidArgument(_)) if e.to_string() == expected),
                "{path:?}: {result:?}"
            );
        }
        assert!(run(&repo, &["branch", "--list", "feat"])
            .await
            .trim()
            .is_empty());
    }

    #[tokio::test]
    async fn divergence_probe_reads_a_real_linked_worktree() {
        let (base, repo) = setup_repo("divergence").await;
        std::fs::write(std::path::Path::new(&repo).join("b.txt"), "t\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "T"]).await;
        let t = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let parent = run(&repo, &["rev-parse", "HEAD^"]).await.trim().to_string();
        let wt = base.path().join("wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "-q", "-b", "feat", &wt_s, &t]).await;

        // Equal, behind-only and ahead-only all fast-forward or are up to date.
        assert_eq!(diverged_from(&repo, &t, &t).await.unwrap(), None);
        run(&wt_s, &["reset", "-q", "--hard", &parent]).await;
        assert_eq!(diverged_from(&repo, &parent, &t).await.unwrap(), None);
        run(&wt_s, &["reset", "-q", "--hard", &t]).await;
        for i in 1..=21 {
            run(
                &wt_s,
                &["commit", "-q", "--allow-empty", "-m", &format!("local {i}")],
            )
            .await;
        }
        let ahead = run(&wt_s, &["rev-parse", "HEAD"]).await.trim().to_string();
        assert_eq!(diverged_from(&repo, &ahead, &t).await.unwrap(), None);

        // A sibling of T off its parent that adds c.txt: neither side contains the other.
        run(&repo, &["checkout", "-q", "-b", "side", &parent]).await;
        std::fs::write(std::path::Path::new(&repo).join("c.txt"), "s\n").unwrap();
        run(&repo, &["add", "c.txt"]).await;
        run(&repo, &["commit", "-qm", "sibling"]).await;
        let sibling = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let (commits, more) = diverged_from(&repo, &ahead, &sibling)
            .await
            .unwrap()
            .unwrap();
        assert!(more);
        assert_eq!(commits.len(), 20);
        assert_eq!(commits[0].sha, ahead);
        assert_eq!(commits[0].subject, "local 21");
        assert_eq!(commits[19].subject, "local 2");

        assert!(!worktree_dirty(&wt_s).await.unwrap());
        std::fs::write(wt.join("untracked.txt"), "u\n").unwrap();
        assert!(
            !worktree_dirty(&wt_s).await.unwrap(),
            "-uno leaves untracked out"
        );
        std::fs::write(wt.join("a.txt"), "changed\n").unwrap();
        assert!(worktree_dirty(&wt_s).await.unwrap());

        // Only an untracked path the target tracks is one reset --hard overwrites.
        assert_eq!(
            untracked_collisions(&repo, &wt_s, &sibling).await.unwrap(),
            0
        );
        std::fs::write(wt.join("c.txt"), "mine\n").unwrap();
        assert_eq!(
            untracked_collisions(&repo, &wt_s, &sibling).await.unwrap(),
            1
        );
        assert_eq!(untracked_collisions(&repo, &wt_s, &t).await.unwrap(), 0);

        let probe = probe_worktree(&repo, &wt_s, Some(&t)).await.unwrap();
        assert!(probe.tip_local);
        let entry = probe.entry.expect("the linked worktree is found");
        assert!(!entry.is_main && !entry.detached);
        assert_eq!(entry.branch, "feat");
        assert_eq!(entry.head, ahead);
        assert_eq!(
            std::fs::canonicalize(&entry.path).unwrap(),
            std::fs::canonicalize(&wt).unwrap()
        );

        let absent = "0123456789abcdef0123456789abcdef01234567";
        let probe = probe_worktree(&repo, &repo, Some(absent)).await.unwrap();
        assert!(!probe.tip_local);
        assert!(probe.entry.expect("the repo root is listed").is_main);
        // The main worktree is never a candidate, even with the tip local.
        let probe = probe_worktree(&repo, &repo, Some(&t)).await.unwrap();
        assert!(probe.tip_local);
        assert!(pre_spawn_candidate(&probe, "master").is_none());
        assert!(pre_spawn_candidate(&probe, "main").is_none());
        assert!(refuse_main_worktree(probe.entry.as_ref(), &repo).is_err());
        let linked = probe_worktree(&repo, &wt_s, None).await.unwrap();
        assert!(refuse_main_worktree(linked.entry.as_ref(), &wt_s).is_ok());

        let relative = resolve_worktree_path(&repo, "../wt");
        let probe = probe_worktree(&repo, &relative, None).await.unwrap();
        assert!(!probe.tip_local);
        assert_eq!(probe.entry.map(|e| e.branch).as_deref(), Some("feat"));

        // The command's pre-spawn gate over the same fixture: each refusal it owns.
        let oid = Some(sibling.as_str());
        let sync = || CheckoutMode::Sync;
        assert_eq!(
            invalid_argument(checkout_pre_spawn_gate(&repo, &repo, &repo, oid, "feat", "feat", false, sync()).await),
            format!("{repo} is this repository's main checkout — pick a new folder, or the pull request's own worktree.")
        );
        // A same-repo PR on its own branch's worktree keeps the divergence flow.
        match checkout_pre_spawn_gate(&repo, "wt-echo", &wt_s, oid, "feat", "feat", false, sync())
            .await
        {
            Err(AppError::WorktreeDiverged {
                path,
                shown_path,
                head,
                commits,
                more,
                dirty,
                untracked,
            }) => {
                assert_eq!((path.as_str(), head.as_str()), ("wt-echo", ahead.as_str()));
                assert_eq!(shown_path, entry.path);
                assert_eq!(commits.len(), 20);
                assert!(more && dirty);
                assert_eq!(untracked, 1);
            }
            other => panic!("{other:?}"),
        }
        // A fork PR whose bare head names the worktree's own branch: gh would switch
        // the user's branch to the fork's, so the gate refuses.
        assert_eq!(
            invalid_argument(
                checkout_pre_spawn_gate(
                    &repo,
                    "wt",
                    &wt_s,
                    oid,
                    "feat",
                    "alice/feat",
                    true,
                    sync()
                )
                .await
            ),
            "wt is on your own branch feat, not the pull request's alice/feat — pick a new folder."
        );
        // An ownerless fork's local name is the bare head, so only `fork` can refuse it.
        assert!(invalid_argument(
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "feat", "feat", true, sync()).await
        )
        .starts_with("wt is on branch feat, which may be your own"));
        // A fork whose local name is the worktree's branch keeps the divergence flow:
        // the refusal keys on the bare head, never the local name.
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "x", "feat", true, sync()).await;
        assert!(
            matches!(gate, Err(AppError::WorktreeDiverged { .. })),
            "{gate:?}"
        );
        // A worktree on another name than the PR's local branch, same-repo or fork:
        // nothing is provable, so gh decides.
        for (head, local, fork) in [
            ("other", "other", false),
            ("other", "alice/other", true),
            ("other", "other", true),
        ] {
            let pre = checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, head, local, fork, sync())
                .await
                .unwrap();
            assert_eq!(
                pre.and_then(|p| p.entry).map(|e| e.branch).as_deref(),
                Some("feat")
            );
        }
        let fresh = base.path().join("new-wt").to_string_lossy().into_owned();
        let pre =
            checkout_pre_spawn_gate(&repo, &fresh, &fresh, oid, "feat", "feat", false, sync())
                .await
                .unwrap();
        assert!(pre.is_some_and(|p| p.tip_local && p.entry.is_none()));

        // A failed registry read fails closed: from a linked worktree, gh would
        // switch whatever checkout the path names, the main one included.
        let missing = base.path().join("missing").to_string_lossy().into_owned();
        assert_eq!(
            invalid_argument(
                checkout_pre_spawn_gate(
                    &missing,
                    "root",
                    &repo,
                    oid,
                    "feat",
                    "feat",
                    false,
                    sync()
                )
                .await
            ),
            "Couldn't check the worktree at root — try again."
        );
        // A failed tip probe (git exits 128 on a reflog entry that doesn't exist)
        // still runs the registry refusals, then proceeds unclassified.
        let bad_tip = Some("HEAD@{99}");
        assert!(tip_is_local(&repo, "HEAD@{99}").await.is_err());
        assert!(invalid_argument(
            checkout_pre_spawn_gate(&repo, "root", &repo, bad_tip, "feat", "feat", false, sync())
                .await
        )
        .starts_with("root is this repository's main checkout"));
        assert!(invalid_argument(
            checkout_pre_spawn_gate(
                &repo,
                "wt",
                &wt_s,
                bad_tip,
                "feat",
                "alice/feat",
                true,
                sync()
            )
            .await
        )
        .starts_with("wt is on your own branch feat"));
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, bad_tip, "feat", "feat", false, sync())
                .await;
        assert!(matches!(gate, Ok(None)), "{gate:?}");

        let proceed = CheckoutMode::Force { expected: &ahead };
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "feat", "feat", false, proceed).await;
        assert!(matches!(gate, Ok(None)), "{gate:?}");
        // A forced reset never lands on an ownerless fork's namesake either.
        let ownerless = CheckoutMode::Force { expected: &ahead };
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "feat", "feat", true, ownerless).await;
        assert!(invalid_argument(gate).starts_with("wt is on branch feat, which may be your own"));
        let moved = CheckoutMode::Force { expected: &t };
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "feat", "feat", false, moved).await;
        assert!(
            matches!(&gate, Err(AppError::WorktreeDiverged { head, .. }) if *head == ahead),
            "{gate:?}"
        );
        let other = CheckoutMode::Force { expected: &ahead };
        let gate =
            checkout_pre_spawn_gate(&repo, "wt", &wt_s, oid, "feat", "alice/feat", true, other)
                .await;
        assert!(
            invalid_argument(gate).starts_with("The worktree at wt changed since you confirmed")
        );
        let main = CheckoutMode::Force { expected: &ahead };
        let gate =
            checkout_pre_spawn_gate(&repo, "root", &repo, oid, "side", "side", false, main).await;
        assert!(invalid_argument(gate).starts_with("Only an existing worktree of this repository"));
    }

    /// An ownerless fork refuses every target while a branch of the bare head's name
    /// exists (gh would fast-forward it), and a failed probe refuses too; owner-prefixed
    /// and same-repo PRs proceed onto an existing branch.
    #[tokio::test]
    async fn ownerless_fork_refuses_every_target_while_its_bare_branch_exists() {
        let (base, repo) = setup_repo("ownerless-branch").await;
        run(&repo, &["branch", "mine"]).await;
        run(&repo, &["branch", "alice/mine"]).await;
        let path = |name: &str| base.path().join(name).to_string_lossy().into_owned();
        let (fresh, other, named) = (path("fresh"), path("other-wt"), path("mine-wt"));
        run(&repo, &["worktree", "add", "-q", "-b", "other", &other]).await;
        run(&repo, &["worktree", "add", "-q", &named, "mine"]).await;
        let gate = |target: &str, head: &'static str, local: &'static str, fork: bool| {
            let (repo, target) = (repo.clone(), target.to_string());
            async move {
                checkout_pre_spawn_gate(
                    &repo,
                    "wt",
                    &target,
                    None,
                    head,
                    local,
                    fork,
                    CheckoutMode::Sync,
                )
                .await
            }
        };
        let exists = "A branch named mine already exists and may be your own: GitHub no longer names this pull request's fork, so its branch can't be told apart from yours — nothing was checked out.";
        // A new folder, and a linked worktree on another branch (gh would check the
        // branch out there and fast-forward it).
        for target in [&fresh, &other] {
            assert_eq!(
                invalid_argument(gate(target, "mine", "mine", true).await),
                exists,
                "{target}"
            );
        }
        // A case variant counts: a case-insensitive filesystem aliases the two.
        run(&repo, &["branch", "Upper"]).await;
        assert!(invalid_argument(gate(&fresh, "upper", "upper", true).await)
            .starts_with("A branch named upper already exists"));
        // A worktree on the bare head: its own refusal, which names the folder, speaks first.
        assert!(invalid_argument(gate(&named, "mine", "mine", true).await)
            .starts_with("wt is on branch mine, which may be your own"));
        for (target, head, local, fork) in [
            (&fresh, "ghost", "ghost", true),
            (&other, "ghost", "ghost", true),
            (&fresh, "mine", "alice/mine", true),
            (&other, "mine", "alice/mine", true),
            (&fresh, "mine", "mine", false),
        ] {
            let result = gate(target, head, local, fork).await;
            assert!(
                matches!(result, Ok(None)),
                "{target} {head} {local} {fork}: {result:?}"
            );
        }
        let missing = path("missing");
        assert_eq!(
            invalid_argument(
                refuse_ownerless_branch_namesake(&missing, "mine", "mine", true).await
            ),
            "Couldn't check whether a branch named mine already exists — try again."
        );
    }

    fn refusal(
        locked: Option<bool>,
        dirty: Option<bool>,
        submodules: Option<bool>,
    ) -> WorktreeRemoveRefusal {
        WorktreeRemoveRefusal {
            locked,
            lock_reason: None,
            dirty,
            submodules,
            leftover: None,
        }
    }

    /// The read of a folder that is no worktree any more.
    fn left(leftover: Leftover) -> WorktreeRemoveRefusal {
        WorktreeRemoveRefusal {
            leftover: Some(leftover),
            ..WorktreeRemoveRefusal::default()
        }
    }

    /// The removal of `path`, which holds a checkout that `repo` doesn't list, refuses.
    async fn assert_kept(repo: &str, path: &str, branch: Option<&str>, force: bool) {
        let (state, branch) = (AppState::default(), branch.map(str::to_owned));
        let removed = remove_worktree(&state, repo, path, branch, force, None).await;
        let words = format!(
            "Nothing was removed: {path} now holds a Git checkout that this repository doesn't \
             list as a worktree."
        );
        match removed {
            Err(AppError::InvalidArgument(said)) => assert_eq!(said, words),
            other => panic!("forced: {force}: {other:?}"),
        }
    }

    /// A clone, or a worktree of another repository, where the removed worktree was.
    #[tokio::test]
    async fn a_removal_keeps_another_checkout_at_the_old_path() {
        for is_clone in [true, false] {
            let (_base, repo, wt) = refusal_fixture("anothers").await;
            let (_other, other, _) = refusal_fixture("anothers-own").await;
            run(&repo, &["worktree", "remove", &wt]).await;
            match is_clone {
                true => run(&other, &["clone", "-q", ".", &wt]).await,
                false => run(&other, &["worktree", "add", "-q", "--detach", &wt]).await,
            };
            let unsaved = Path::new(&wt).join("unsaved.txt");
            std::fs::write(&unsaved, "u\n").unwrap();
            let before = run(&wt, &["status", "--porcelain", "--branch"]).await;
            for force in [false, true] {
                assert_kept(&repo, &wt, Some("anothers"), force).await;
                let after = run(&wt, &["status", "--porcelain", "--branch"]).await;
                assert_eq!(after, before, "clone: {is_clone}, forced: {force}");
                assert!(unsaved.exists() && Path::new(&wt).join("a.txt").exists());
                run(&repo, &["rev-parse", "--verify", "refs/heads/anothers"]).await;
            }

            // The caller answers for the folder.
            let answered = Answered {
                last_look: Box::pin(async { Ok(()) }),
                leaves_rest: false,
            };
            let state = AppState::default();
            remove_worktree_after(&state, &repo, &wt, None, true, None, Some(answered))
                .await
                .unwrap();
            assert!(!Path::new(&wt).exists(), "clone: {is_clone}");
        }
    }

    /// Git neither lists nor removes a worktree whose record has no `gitdir` or an empty one, so
    /// force has to.
    #[tokio::test]
    async fn a_removal_finishes_a_worktree_whose_record_lost_its_gitdir() {
        for is_emptied in [false, true] {
            let (_base, repo, wt) = refusal_fixture("no-gitdir").await;
            let gitdir = admin_dir(&wt).await.join("gitdir");
            match is_emptied {
                true => std::fs::write(&gitdir, "").unwrap(),
                false => std::fs::remove_file(&gitdir).unwrap(),
            }
            std::fs::write(Path::new(&wt).join("unsaved.txt"), "u\n").unwrap();
            assert_asks(&repo, &wt, "unsaved.txt").await;
            let state = AppState::default();
            let forced = remove_worktree(&state, &repo, &wt, None, true, None).await;
            assert!(forced.is_ok(), "emptied: {is_emptied}, {forced:?}");
            assert!(!Path::new(&wt).exists());
        }
    }

    /// What is in a folder that can't be opened is nobody's guess, so the plain call asks.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_removal_asks_over_a_folder_it_cant_look_into() {
        use std::os::unix::fs::PermissionsExt;
        // Root reads it all the same.
        // SAFETY: geteuid has no preconditions and cannot fail.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_base, repo, wt) = refusal_fixture("shut").await;
        run(&repo, &["worktree", "remove", &wt]).await;
        let shut = Path::new(&wt).join("shut");
        std::fs::create_dir_all(&shut).unwrap();
        let open = shut.metadata().unwrap().permissions();
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o000)).unwrap();
        assert_asks(&repo, &wt, "shut").await;
        std::fs::set_permissions(&shut, open).unwrap();
    }

    /// What the page saw before its call can be old by the time the lock is free: here a prune
    /// ran while the worktree's drive was away.
    #[tokio::test]
    async fn a_removal_that_waited_asks_over_files_git_no_longer_lists() {
        let (base, repo, wt) = refusal_fixture("waited").await;
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&repo).await;
        let held = domain.lock().lock_owned().await;
        let meanwhile = async {
            let away = base.path().join("away");
            std::fs::rename(&wt, &away).unwrap();
            run(&repo, &["worktree", "prune"]).await;
            std::fs::rename(&away, &wt).unwrap();
            drop(held);
        };
        let removal = remove_worktree(&state, &repo, &wt, None, false, None);
        let (removed, ()) = tokio::join!(removal, meanwhile);
        let refused = matches!(&removed, Err(AppError::Git { stderr, .. })
            if *stderr == uncommitted(&wt));
        assert!(refused, "{removed:?}");
        assert!(Path::new(&wt).join("a.txt").exists());
    }

    /// The walk through a large folder takes seconds, and another folder can be there after it.
    #[tokio::test]
    async fn a_removal_asks_over_a_folder_put_there_during_its_walk() {
        let (base, repo, wt) = refusal_fixture("walked").await;
        let away = base.path().join("away");
        let (records, there) = (Path::new(&repo).join(".git/worktrees"), PathBuf::from(&wt));
        WALKED_HOOK.set(Some(Box::new(move || {
            std::fs::rename(&there, &away).unwrap();
            std::fs::remove_dir_all(&records).unwrap();
            std::fs::create_dir(&there).unwrap();
            std::fs::write(there.join("notes.txt"), "somebody's\n").unwrap();
        })));
        assert_asks(&repo, &wt, "notes.txt").await;
        WALKED_HOOK.set(None);
    }

    /// Git has the last word on a worktree it lists, so a second try is no force.
    #[tokio::test]
    async fn a_second_try_keeps_a_listed_worktrees_changes() {
        let (_base, repo, wt) = refusal_fixture("second-try").await;
        std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
        let refused = second_try(&repo, &wt).await;
        assert!(
            matches!(&refused, Err(AppError::Git { stderr, .. }) if stderr.contains("untracked")),
            "{refused:?}"
        );
        let text = std::fs::read_to_string(Path::new(&wt).join("a.txt"));
        assert_eq!(text.unwrap(), "changed\n");
        run(&repo, &["worktree", "lock", &wt]).await;
        let refused = second_try(&repo, &wt).await;
        assert!(
            matches!(&refused, Err(AppError::Git { stderr, .. }) if stderr.contains("locked")),
            "{refused:?}"
        );
    }

    /// A worktree whose first unforced removal just failed over one file, by what stops a delete:
    /// on Windows a program that has the file open, elsewhere a folder that can't be changed.
    /// Whatever stopped it has let go, and git no longer lists the worktree.
    struct FailedRemoval {
        base: tempfile::TempDir,
        repo: String,
        wt: String,
        /// The folder with that file, `held.txt`.
        kept: PathBuf,
    }

    impl FailedRemoval {
        /// `prepare` puts more into that folder first. All in it is ignored, so git deletes it.
        /// `None` for root on unix, whom no folder stops.
        async fn new(marker: &str, prepare: impl FnOnce(&Path)) -> Option<Self> {
            Self::by(in_turn(RemovalTurn::First), marker, prepare).await
        }

        async fn by(caller: Caller<'_>, marker: &str, prepare: impl FnOnce(&Path)) -> Option<Self> {
            // SAFETY: geteuid has no preconditions and cannot fail.
            #[cfg(unix)]
            if unsafe { libc::geteuid() } == 0 {
                return None;
            }
            let (base, repo, wt) = refusal_fixture(marker).await;
            std::fs::write(Path::new(&repo).join(".git/info/exclude"), "kept/\n").unwrap();
            let kept = Path::new(&wt).join("kept");
            std::fs::create_dir(&kept).unwrap();
            let held = kept.join("held.txt");
            std::fs::write(&held, "held\n").unwrap();
            prepare(&kept);
            #[cfg(windows)]
            let open = {
                use std::os::windows::fs::OpenOptionsExt;
                let mut options = std::fs::OpenOptions::new();
                // Others may read and write, but not delete.
                options.read(true).share_mode(3).open(&held).unwrap()
            };
            #[cfg(unix)]
            let may = |mode: u32| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&kept, PermissionsExt::from_mode(mode)).unwrap();
            };
            #[cfg(unix)]
            may(0o555);
            let state = AppState::default();
            let removed = remove_worktree_after(&state, &repo, &wt, None, false, None, caller);
            let removed = removed.await;
            #[cfg(windows)]
            drop(open);
            #[cfg(unix)]
            may(0o755);
            assert!(matches!(&removed, Err(AppError::Command(_))), "{removed:?}");
            assert!(held.exists(), "the premise");
            assert!(!worktree_is_registered(&repo, &wt).await, "the premise");
            Some(Self {
                base,
                repo,
                wt,
                kept,
            })
        }

        /// What is wrong unless the second try refuses in git's words over files and nothing goes.
        async fn second_try_asks(&self, case: &str) -> Option<String> {
            let wt = Path::new(&self.wt);
            let before = names_in(wt);
            let asked = second_try(&self.repo, &self.wt).await;
            let is_asked = matches!(&asked, Err(AppError::Git { code: REFUSED, stderr })
                if *stderr == uncommitted(&self.wt));
            let is_whole = wt.exists() && names_in(wt) == before;
            (!is_asked || !is_whole).then(|| format!("{case}: whole: {is_whole}, {asked:?}"))
        }
    }

    /// Every name below `folder`, links not followed.
    fn names_in(folder: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        for entry in std::fs::read_dir(folder).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                found.extend(names_in(&entry.path()));
            }
            found.push(entry.path());
        }
        found.sort();
        found
    }

    fn link_to(link: &Path, target: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[tokio::test]
    async fn a_second_try_finishes_what_the_first_one_left() {
        let Some(f) = FailedRemoval::new("rest", |_| ()).await else {
            return;
        };
        second_try(&f.repo, &f.wt).await.unwrap();
        assert!(!Path::new(&f.wt).exists());
        assert!(!registry(&f.repo).await.contains("/wt dir"));
        // It was asked for no branch.
        run(&f.repo, &["rev-parse", "--verify", "refs/heads/rest"]).await;
    }

    /// Git lists nothing at the path by then, so there is no other worktree to refuse over.
    #[tokio::test]
    async fn a_second_try_for_the_shown_worktree_finishes_what_the_first_one_left() {
        let call = |turn: RemovalTurn| Caller::Page {
            shown: Some(ShownWorktree {
                branch: "shown-rest".into(),
                head: String::new(),
            }),
            turn: Some(turn),
        };
        let first = call(RemovalTurn::First);
        let Some(f) = FailedRemoval::by(first, "shown-rest", |_| ()).await else {
            return;
        };
        let (state, second) = (AppState::default(), call(RemovalTurn::Second));
        remove_worktree_after(&state, &f.repo, &f.wt, None, false, None, second)
            .await
            .unwrap();
        assert!(!Path::new(&f.wt).exists());
    }

    #[test]
    fn a_turn_reads_from_the_pages_words() {
        for (word, turn) in [
            ("first", RemovalTurn::First),
            ("second", RemovalTurn::Second),
        ] {
            let read = serde_json::from_value::<RemovalTurn>(word.into());
            assert_eq!(read.unwrap(), turn);
        }
    }

    /// Whatever isn't as the first try left it, nobody has looked at.
    #[tokio::test]
    async fn a_second_try_asks_over_what_the_first_one_didnt_leave() {
        const ELSEWHERE: &str = "a link that leads elsewhere now";
        let mut wrong = Vec::new();
        for case in [
            "a new file",
            "a changed file of the same length",
            "another file of the same length and time",
            "a new empty folder",
            "a new link",
            ELSEWHERE,
        ] {
            let away = tempfile::tempdir().unwrap();
            let prepare = |kept: &Path| {
                if case == ELSEWHERE {
                    link_to(&kept.join("link"), away.path());
                }
            };
            let Some(f) = FailedRemoval::new("news", prepare).await else {
                return;
            };
            let (held, link) = (f.kept.join("held.txt"), f.kept.join("link"));
            match case {
                "a new file" => std::fs::write(Path::new(&f.wt).join("new.txt"), "new\n").unwrap(),
                "a changed file of the same length" => {
                    let time = held.metadata().unwrap().modified().unwrap();
                    std::fs::write(&held, "HELD\n").unwrap();
                    let changed = std::fs::OpenOptions::new().write(true).open(&held);
                    let later = time + Duration::from_secs(1);
                    changed.unwrap().set_modified(later).unwrap();
                }
                "another file of the same length and time" => {
                    let time = held.metadata().unwrap().modified().unwrap();
                    let other = f.base.path().join("other.txt");
                    std::fs::write(&other, "HELD\n").unwrap();
                    let other_file = std::fs::OpenOptions::new().write(true).open(&other);
                    other_file.unwrap().set_modified(time).unwrap();
                    // Windows gives the new file the creation time of the old one of that name.
                    std::fs::remove_file(&held).unwrap();
                    std::fs::rename(&other, &held).unwrap();
                    assert_eq!(held.metadata().unwrap().modified().unwrap(), time);
                }
                "a new empty folder" => std::fs::create_dir(f.kept.join("new")).unwrap(),
                "a new link" => link_to(&link, away.path()),
                _ => {
                    assert!(link.symlink_metadata().is_ok(), "the premise");
                    #[cfg(windows)]
                    std::fs::remove_dir(&link).unwrap();
                    #[cfg(unix)]
                    std::fs::remove_file(&link).unwrap();
                    link_to(&link, f.base.path());
                }
            }
            wrong.extend(f.second_try_asks(case).await);
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// A folder without a file loses nobody anything.
    #[tokio::test]
    async fn a_second_try_takes_a_new_folder_without_a_file() {
        let Some(f) = FailedRemoval::new("empty", |_| ()).await else {
            return;
        };
        std::fs::remove_dir_all(&f.wt).unwrap();
        std::fs::create_dir_all(Path::new(&f.wt).join("new")).unwrap();
        second_try(&f.repo, &f.wt).await.unwrap();
        assert!(!Path::new(&f.wt).exists());
    }

    #[test]
    fn a_file_changed_or_made_since_the_start_is_from_then() {
        let start = SystemTime::now();
        let hour = Duration::from_secs(3600);
        let (before, after) = (start - hour, start + hour);
        for (modified, created, expected) in [
            (after, Some(before), true),
            (start, Some(before), true),
            (after, None, true),
            // Copied in with its old time.
            (before, Some(after), true),
            (before, Some(start), true),
            (before, Some(before), false),
            (before, None, false),
        ] {
            let file = LeftEntry::File {
                len: 1,
                modified,
                created,
                id: (1, 1),
            };
            assert_eq!(file.is_from(start), expected, "{file:?}");
        }
        assert!(!LeftEntry::Folder.is_from(start));
        assert!(!LeftEntry::Link("elsewhere".into()).is_from(start));
    }

    /// Another removal can hold the lock for minutes.
    #[tokio::test]
    async fn a_second_try_that_waited_asks_over_a_file_saved_meanwhile() {
        let Some(f) = FailedRemoval::new("meanwhile", |_| ()).await else {
            return;
        };
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&f.repo).await;
        let held = domain.lock().lock_owned().await;
        let users = || std::sync::Arc::strong_count(&domain.lock());
        let idle = users();
        let saved = Path::new(&f.wt).join("saved.txt");
        let meanwhile = async {
            // Its handle on the domain is one user, its queued wait the second.
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            while users() < idle + 2 {
                let is_late = std::time::Instant::now() >= deadline;
                assert!(!is_late, "never reached the wait");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            std::fs::write(&saved, "saved\n").unwrap();
            drop(held);
        };
        let second = in_turn(RemovalTurn::Second);
        let removal = remove_worktree_after(&state, &f.repo, &f.wt, None, false, None, second);
        let (removed, ()) = tokio::join!(removal, meanwhile);
        let is_asked = matches!(&removed, Err(AppError::Git { stderr, .. })
            if *stderr == uncommitted(&f.wt));
        assert!(is_asked, "{removed:?}");
        assert!(saved.exists());
    }

    /// A file saved into the folder while a delete runs is often what stops that delete.
    #[tokio::test]
    async fn a_second_try_asks_over_a_file_saved_during_the_first() {
        let prepare = |kept: &Path| {
            let saved = std::fs::File::create(kept.join("late.txt")).unwrap();
            let later = std::time::SystemTime::now() + Duration::from_secs(3600);
            saved.set_modified(later).unwrap();
        };
        let Some(f) = FailedRemoval::new("during", prepare).await else {
            return;
        };
        assert!(f.kept.join("late.txt").exists(), "the premise");
        let wrong = f.second_try_asks("saved during the first try").await;
        assert_eq!(wrong, None);
    }

    #[tokio::test]
    async fn a_second_try_asks_without_what_a_first_one_left() {
        let (_base, repo, wt) = refusal_fixture("no-first").await;
        std::fs::remove_dir_all(Path::new(&repo).join(".git/worktrees")).unwrap();
        let unlisted = Path::new(&wt).join("a.txt");
        // As after a restart of the app.
        for _ in 0..2 {
            let asked = second_try(&repo, &wt).await;
            let is_asked = matches!(&asked, Err(AppError::Git { stderr, .. })
                if *stderr == uncommitted(&wt));
            assert!(is_asked && unlisted.exists(), "{asked:?}");
        }
        let Some(other) = FailedRemoval::new("another", |_| ()).await else {
            return;
        };
        assert!(second_try(&repo, &wt).await.is_err(), "another's counted");
        assert!(unlisted.exists());

        // It counts for one try.
        let new = Path::new(&other.wt).join("new.txt");
        std::fs::write(&new, "new\n").unwrap();
        assert_eq!(other.second_try_asks("a new file").await, None);
        std::fs::remove_file(&new).unwrap();
        assert_eq!(other.second_try_asks("used up").await, None);
    }

    #[tokio::test]
    async fn only_the_last_failed_removal_leaves_a_second_try_its_list() {
        let first = FailedRemoval::new("first", |_| ()).await;
        let last = FailedRemoval::new("last", |_| ()).await;
        let (Some(first), Some(last)) = (first, last) else {
            return;
        };
        assert_eq!(first.second_try_asks("the one before").await, None);
        second_try(&last.repo, &last.wt).await.unwrap();
        assert!(!Path::new(&last.wt).exists());
    }

    /// The dialog sends no second try, so it makes no list for one.
    #[tokio::test]
    async fn a_removal_from_the_dialog_leaves_a_second_try_nothing() {
        let shown = ShownWorktree {
            branch: "dialog".into(),
            head: String::new(),
        };
        let Some(f) = FailedRemoval::by(from_dialog(shown), "dialog", |_| ()).await else {
            return;
        };
        assert_eq!(f.second_try_asks("after the dialog's").await, None);
    }

    /// A project can hold files and folders with the names of Git's own.
    #[tokio::test]
    async fn force_takes_a_leftover_folder_that_only_looks_like_a_bare_repository() {
        let mut wrong = Vec::new();
        for (files, folders) in [
            (&[][..], &["Head", "objects", "refs"][..]),
            (&[], &["HEAD", "objects", "refs"]),
            (&["HEAD"], &["objects"]),
            (&["HEAD"], &["refs"]),
            (&["HEAD", "objects"], &["refs"]),
        ] {
            let (_base, repo, wt) = refusal_fixture("looks-bare").await;
            std::fs::remove_dir_all(Path::new(&repo).join(".git/worktrees")).unwrap();
            for name in files {
                std::fs::write(Path::new(&wt).join(name), "a project's\n").unwrap();
            }
            for name in folders {
                std::fs::create_dir(Path::new(&wt).join(name)).unwrap();
            }
            let removed = remove_worktree(&AppState::default(), &repo, &wt, None, true, None).await;
            if removed.is_err() || Path::new(&wt).exists() {
                wrong.push(format!("files {files:?}, folders {folders:?}: {removed:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Without the maintenance that a push starts there: it goes on changing files after the push.
    async fn make_bare(repo: &str, at: &str) {
        run(repo, &["init", "-q", "--bare", at]).await;
        run(at, &["config", "maintenance.auto", "false"]).await;
        run(at, &["config", "gc.auto", "0"]).await;
    }

    /// A bare repository has no `.git`: it is one.
    #[tokio::test]
    async fn a_removal_keeps_a_bare_repository_at_the_old_path() {
        let (_base, repo, wt) = refusal_fixture("bare").await;
        run(&repo, &["worktree", "remove", &wt]).await;
        make_bare(&repo, &wt).await;
        run(&repo, &["push", "-q", &wt, "HEAD:refs/heads/kept"]).await;
        let whole = || -> Vec<(PathBuf, Vec<u8>)> {
            let files = names_in(Path::new(&wt))
                .into_iter()
                .filter(|path| path.is_file());
            files
                .map(|path| (path.clone(), std::fs::read(&path).unwrap()))
                .collect()
        };
        let before = whole();
        let words = format!("Nothing was removed: {wt} is a bare Git repository now.");
        let mut wrong = Vec::new();
        for (case, force) in [("plain", false), ("second try", false), ("force", true)] {
            let removed = match case {
                "second try" => second_try(&repo, &wt).await,
                _ => remove_worktree(&AppState::default(), &repo, &wt, None, force, None).await,
            };
            let is_whole = Path::new(&wt).exists() && whole() == before;
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(said)) if *said == words);
            if !is_told || !is_whole {
                wrong.push(format!("{case}: whole: {is_whole}, {removed:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Git opens no such repository, but its commits are all still there.
    #[tokio::test]
    async fn a_removal_keeps_a_bare_repository_that_lost_its_head() {
        for force in [false, true] {
            let (_base, repo, wt) = refusal_fixture("bare-headless").await;
            run(&repo, &["worktree", "remove", &wt]).await;
            make_bare(&repo, &wt).await;
            run(&repo, &["push", "-q", &wt, "HEAD:refs/heads/kept"]).await;
            std::fs::remove_file(Path::new(&wt).join("HEAD")).unwrap();
            let before = names_in(Path::new(&wt));
            let state = AppState::default();
            let removed = remove_worktree(&state, &repo, &wt, None, force, None).await;
            let words = format!("Nothing was removed: {wt} is a bare Git repository now.");
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(said)) if *said == words);
            assert!(is_told, "force: {force}, {removed:?}");
            assert_eq!(names_in(Path::new(&wt)), before);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_removal_keeps_a_folder_it_cant_check_for_a_repository() {
        use std::os::unix::fs::PermissionsExt;
        // Root reads it all the same.
        // SAFETY: geteuid has no preconditions and cannot fail.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_base, repo, wt) = refusal_fixture("closed").await;
        run(&repo, &["worktree", "remove", &wt]).await;
        std::fs::create_dir(&wt).unwrap();
        let file = Path::new(&wt).join("notes.txt");
        std::fs::write(&file, "somebody's\n").unwrap();
        let set = |mode| std::fs::set_permissions(&wt, PermissionsExt::from_mode(mode)).unwrap();
        let words = format!("Nothing was removed: {wt} couldn't be checked for a Git repository.");
        for force in [false, true] {
            set(0o000);
            let state = AppState::default();
            let removed = remove_worktree(&state, &repo, &wt, None, force, None).await;
            set(0o700);
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(said)) if *said == words);
            assert!(is_told, "force: {force}, {removed:?}");
            assert!(file.is_file());
        }
    }

    /// Its objects or its refs can be on a drive that isn't there now.
    #[tokio::test]
    async fn force_keeps_a_bare_repository_whose_link_leads_nowhere() {
        let mut wrong = Vec::new();
        for part in ["objects", "refs"] {
            let (base, repo, wt) = refusal_fixture("bare-away").await;
            run(&repo, &["worktree", "remove", &wt]).await;
            make_bare(&repo, &wt).await;
            let (at, away) = (Path::new(&wt).join(part), base.path().join("away"));
            std::fs::rename(&at, &away).unwrap();
            link_to(&at, &away);
            std::fs::remove_dir_all(&away).unwrap();
            let before = names_in(Path::new(&wt));
            let removed = remove_worktree(&AppState::default(), &repo, &wt, None, true, None).await;
            let words = format!("Nothing was removed: {wt} is a bare Git repository now.");
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(said)) if *said == words);
            let is_whole = Path::new(&wt).exists() && names_in(Path::new(&wt)) == before;
            if !is_told || !is_whole {
                wrong.push(format!("{part}: whole: {is_whole}, {removed:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Force over the worktree at `wt`, as the dialog showed it.
    async fn force_shown(
        repo: &str,
        wt: &str,
        branch: &str,
        head: &str,
    ) -> AppResult<WorktreeRemoveOutcome> {
        let shown = ShownWorktree {
            branch: branch.into(),
            head: head.into(),
        };
        let (state, caller) = (AppState::default(), from_dialog(shown));
        remove_worktree_after(&state, repo, wt, None, true, None, caller).await
    }

    async fn head_of(checkout: &str) -> String {
        let head = run(checkout, &["rev-parse", "HEAD"]).await;
        head.trim().to_string()
    }

    /// Another Git client takes the shown worktree away and moves a second one to its path while
    /// the dialog is open.
    #[tokio::test]
    async fn force_goes_only_to_the_worktree_that_was_shown() {
        for is_detached in [false, true] {
            let (base, repo, wt) = refusal_fixture("shown").await;
            let second = base.path().join("second").to_string_lossy().into_owned();
            let add = ["worktree", "add", "-q", "-b", "my/second", &second];
            run(&repo, &add).await;
            run(&second, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
            let (first_head, second_head) = (head_of(&wt).await, head_of(&second).await);
            let (shown, now) = match is_detached {
                true => {
                    for checkout in [&wt, &second] {
                        run(checkout, &["checkout", "-q", "--detach"]).await;
                    }
                    let commit = |head: &str| format!("commit {}", &head[..7]);
                    (commit(&first_head), commit(&second_head))
                }
                false => ("shown".to_string(), "my/second".to_string()),
            };
            let exclude = Path::new(&repo).join(".git/info/exclude");
            std::fs::write(exclude, "ignored.txt\n").unwrap();
            let unsaved = ["untracked.txt", "ignored.txt"];
            for name in unsaved {
                std::fs::write(Path::new(&second).join(name), "the second's\n").unwrap();
            }
            run(&repo, &["worktree", "remove", "--force", &wt]).await;
            run(&repo, &["worktree", "move", &second, &wt]).await;

            let branch = if is_detached { "" } else { "shown" };
            let refused = force_shown(&repo, &wt, branch, &first_head).await;
            let words = format!(
                "Nothing was removed: the worktree at {wt} is on {now} now, and you chose the one \
                 on {shown}."
            );
            match refused {
                Err(AppError::InvalidArgument(said)) => assert_eq!(said, words),
                other => panic!("detached: {is_detached}, {other:?}"),
            }
            for name in unsaved {
                let text = std::fs::read_to_string(Path::new(&wt).join(name)).unwrap();
                assert_eq!(text, "the second's\n");
            }
            assert!(worktree_is_registered(&repo, &wt).await);
            assert_eq!(head_of(&wt).await, second_head);

            let branch = if is_detached { "" } else { "my/second" };
            let removed = force_shown(&repo, &wt, branch, &second_head).await;
            removed.unwrap();
            assert!(!Path::new(&wt).exists());
        }
    }

    /// Git's own check lets a clean worktree go, and its ignored files with it.
    #[tokio::test]
    async fn an_unforced_removal_goes_only_to_the_worktree_that_was_shown() {
        let (base, repo, wt) = refusal_fixture("shown").await;
        let head = head_of(&wt).await;
        let second = base.path().join("second").to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "-b", "my/second", &second];
        run(&repo, &add).await;
        let exclude = Path::new(&repo).join(".git/info/exclude");
        std::fs::write(exclude, "ignored.txt\n").unwrap();
        std::fs::write(Path::new(&second).join("ignored.txt"), "the second's\n").unwrap();
        run(&repo, &["worktree", "remove", &wt]).await;
        run(&repo, &["worktree", "move", &second, &wt]).await;

        let shown = |branch: &str, turn| Caller::Page {
            shown: Some(ShownWorktree {
                branch: branch.into(),
                head: head.clone(),
            }),
            turn,
        };
        let state = AppState::default();
        let words = format!(
            "Nothing was removed: the worktree at {wt} is on my/second now, and you chose the one \
             on shown."
        );
        for turn in [None, Some(RemovalTurn::First), Some(RemovalTurn::Second)] {
            let caller = shown("shown", turn);
            let refused = remove_worktree_after(&state, &repo, &wt, None, false, None, caller);
            match refused.await {
                Err(AppError::InvalidArgument(said)) => assert_eq!(said, words),
                other => panic!(
                    "{turn:?}: {other:?}, ignored.txt there: {}",
                    Path::new(&wt).join("ignored.txt").exists()
                ),
            }
            let text = std::fs::read_to_string(Path::new(&wt).join("ignored.txt")).unwrap();
            assert_eq!(text, "the second's\n");
            assert!(worktree_is_registered(&repo, &wt).await);
        }

        let theirs = shown("my/second", None);
        let chosen = remove_worktree_after(&state, &repo, &wt, None, false, None, theirs);
        chosen.await.unwrap();
        assert!(!Path::new(&wt).exists());
    }

    /// The app shows that branch nowhere.
    #[tokio::test]
    async fn a_refusal_over_an_agent_sessions_worktree_doesnt_name_its_branch() {
        for branch in ["gd/session/x", "GD/Session/x"] {
            let (_base, repo, wt) = refusal_fixture("shown").await;
            run(&wt, &["checkout", "-q", "-b", branch]).await;
            let refused = force_shown(&repo, &wt, "shown", "").await;
            let words = format!(
                "Nothing was removed: the worktree at {wt} is on an agent session's branch now, \
                 and you chose the one on shown."
            );
            match refused {
                Err(AppError::InvalidArgument(said)) => assert_eq!(said, words),
                other => panic!("{branch}: {other:?}"),
            }
            assert!(worktree_is_registered(&repo, &wt).await);
        }
    }

    /// Two worktrees whose paths differ in letter case alone, the upper-case one on `first`, in a
    /// repository with that `core.ignoreCase`.
    #[cfg(target_os = "linux")]
    async fn case_twins(ignores_case: bool) -> (tempfile::TempDir, String, [String; 2]) {
        let (base, repo) = setup_repo("case-twins").await;
        let exclude = Path::new(&repo).join(".git/info/exclude");
        std::fs::write(exclude, "ignored.txt\n").unwrap();
        // Git writes the resolved path, and the temp folder can be behind a link.
        let beside = dunce::canonicalize(base.path()).unwrap();
        let twins = ["WT", "wt"].map(|name| beside.join(name).to_string_lossy().into_owned());
        for (twin, branch) in twins.iter().zip(["first", "second"]) {
            run(&repo, &["worktree", "add", "-q", "-b", branch, twin]).await;
            std::fs::write(Path::new(twin).join("ignored.txt"), branch).unwrap();
        }
        // After the adds, as in a repository copied from a system that folds case.
        let ignores_case = ignores_case.to_string();
        run(&repo, &["config", "core.ignoreCase", &ignores_case]).await;
        (base, repo, twins)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_shown_worktree_goes_beside_one_whose_path_differs_in_case() {
        const BRANCHES: [&str; 2] = ["first", "second"];
        let mut wrong = Vec::new();
        for ignores_case in [true, false] {
            for named in [0, 1] {
                for (is_shown, force) in [(true, false), (true, true), (false, false)] {
                    let (_base, repo, twins) = case_twins(ignores_case).await;
                    let (path, other) = (&twins[named], Path::new(&twins[1 - named]));
                    if force {
                        std::fs::write(other.join("a.txt"), "changed\n").unwrap();
                    }
                    let files = || {
                        ["a.txt", "ignored.txt", ".git"]
                            .map(|name| std::fs::read_to_string(other.join(name)).ok())
                    };
                    let before = files();
                    let shown = || {
                        from_dialog(ShownWorktree {
                            branch: BRANCHES[named].into(),
                            head: String::new(),
                        })
                    };
                    let caller = if is_shown { shown() } else { Caller::PLAIN };
                    let state = AppState::default();
                    let removed =
                        remove_worktree_after(&state, &repo, path, None, force, None, caller);
                    let removed = removed.await;
                    let is_gone = !Path::new(path).exists();
                    let is_whole = files() == before;
                    let listed = list_worktree_records(&repo).await.unwrap();
                    let lists = |twin: &str| listed.iter().any(|w| w.path == twin);
                    let is_listed_right = !lists(path) && lists(&twins[1 - named]);
                    if removed.is_err() || !is_gone || !is_whole || !is_listed_right {
                        wrong.push(format!(
                            "core.ignoreCase={ignores_case}, asked for the one on {}, shown: \
                             {is_shown}, force: {force}: it is gone: {is_gone}, the other is \
                             whole: {is_whole}, listed right: {is_listed_right}, {removed:?}",
                            BRANCHES[named]
                        ));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Git matches the record of a worktree whose folder is gone as well. Which one it meets first
    /// is up to the disk, so each is asked for.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_worktree_goes_beside_the_record_of_one_whose_path_differs_in_case() {
        let mut wrong = Vec::new();
        for named in [0, 1] {
            let (_base, repo, twins) = case_twins(true).await;
            let (path, gone) = (&twins[named], &twins[1 - named]);
            std::fs::remove_dir_all(gone).unwrap();
            let state = AppState::default();
            let removed = remove_worktree(&state, &repo, path, None, false, None).await;
            let listed = listed_states(&repo, [path, gone]).await;
            if removed.is_err() || Path::new(path).exists() || listed != [false, true] {
                wrong.push(format!("{path}: listed {listed:?}, {removed:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn lock_unlock_and_move_take_the_named_one_of_two_whose_paths_differ_in_case() {
        const BRANCHES: [&str; 2] = ["first", "second"];
        let mut wrong = Vec::new();
        for (ignores_case, named) in [(true, 0), (true, 1), (false, 0), (false, 1)] {
            let (base, repo, twins) = case_twins(ignores_case).await;
            let (path, other) = (twins[named].as_str(), twins[1 - named].as_str());
            let case = format!("core.ignoreCase={ignores_case}, {path}");
            let state = AppState::default();
            let set_both = async |verb: &str| {
                for twin in &twins {
                    let args = [&CASE_COUNTS[..], &["worktree", verb, twin]].concat();
                    // It fails where the one is in that state already.
                    let _ = run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD).await;
                }
                lock_states(&repo, [path, other]).await
            };

            let done = lock_worktree(&state, &repo, path, Some("mine")).await;
            let locked = lock_states(&repo, [path, other]).await;
            if done.is_err() || locked != [true, false] {
                wrong.push(format!("{case}: lock gave {locked:?}, {done:?}"));
            }

            assert_eq!(set_both("lock").await, [true, true], "the premise");
            let done = unlock_worktree(&state, &repo, path).await;
            let locked = lock_states(&repo, [path, other]).await;
            if done.is_err() || locked != [false, true] {
                wrong.push(format!("{case}: unlock gave {locked:?}, {done:?}"));
            }

            assert_eq!(set_both("unlock").await, [false, false], "the premise");
            let to = base.path().join("moved").to_string_lossy().into_owned();
            let done = move_worktree(&state, &repo, path, &to).await;
            let holds = |folder: &str| {
                std::fs::read_to_string(Path::new(folder).join("ignored.txt")).unwrap_or_default()
            };
            let (moved, kept, is_left) = (holds(&to), holds(other), Path::new(path).exists());
            let is_right = moved == BRANCHES[named] && kept == BRANCHES[1 - named] && !is_left;
            if done.is_err() || !is_right {
                wrong.push(format!(
                    "{case}: move took {moved:?}, kept {kept:?}, left: {is_left}, {done:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[tokio::test]
    async fn lock_unlock_and_move_leave_the_letter_case_setting_alone_without_a_twin() {
        let (base, repo, wt) = refusal_fixture("no-twin").await;
        let to = base.path().join("moved").to_string_lossy().into_owned();
        let state = AppState::default();
        let work = async {
            lock_worktree(&state, &repo, &wt, None).await?;
            unlock_worktree(&state, &repo, &wt).await?;
            move_worktree(&state, &repo, &wt, &to).await
        };
        let (done, mut calls) = with_calls(work).await;
        done.unwrap();
        calls.retain(|call| call.contains("worktree ") && !call.contains("--porcelain"));
        let expected = [
            format!("worktree lock {wt}"),
            format!("worktree unlock {wt}"),
            format!("worktree move {wt} {to}"),
        ];
        assert_eq!(calls, expected);
    }

    #[test]
    fn a_prune_asks_the_disk_only_about_paths_that_differ_in_case() {
        let asked = |paths: &[&str], is_same: bool| {
            let records: Vec<_> = paths.iter().map(|path| listed(path, "a", "b")).collect();
            let asked = std::cell::Cell::new(0);
            let holds = holds_case_pair(&records, |_, _| {
                asked.set(asked.get() + 1);
                is_same
            });
            (holds, asked.get())
        };
        assert_eq!(asked(&[], false), (false, 0));
        assert_eq!(asked(&["/r", "/b/wt", "/b/wt2"], false), (false, 0));
        assert_eq!(asked(&["/r", "/b/WT", "/c/wt", "/b/wt"], false), (true, 1));
        // One folder in two spellings, on a disk that folds case.
        assert_eq!(asked(&["/r", "/b/WT", "/b/wt"], true), (false, 1));
        let twice = ["/b/wt", "/b/wt"].map(|path| listed(path, "a", "b"));
        assert!(!holds_case_pair(&twice, same_checkout));
    }

    /// Staged changes are in the record that git would drop.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_prune_keeps_two_worktrees_whose_paths_differ_in_case() {
        let mut wrong = Vec::new();
        for ignores_case in [true, false] {
            let (_base, repo, twins) = case_twins(ignores_case).await;
            for twin in &twins {
                std::fs::write(Path::new(twin).join("staged.txt"), "mine\n").unwrap();
                run(twin, &["add", "staged.txt"]).await;
            }
            prune_worktrees(&repo).await.unwrap();
            for twin in &twins {
                let staged = ["diff", "--cached", "--name-only"];
                let staged = run_git_raw(Some(twin), &staged, TEST_GIT_HANG_GUARD).await;
                let staged = staged.unwrap();
                let [is_listed] = listed_states(&repo, [twin]).await;
                if !is_listed || staged.stdout_lossy() != "staged.txt\n" {
                    wrong.push(format!(
                        "core.ignoreCase={ignores_case}, {twin}: listed: {is_listed}, {}",
                        staged.stderr
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The setting is for the disk that it is on, and git's own look at a worktree goes by it.
    #[tokio::test]
    async fn a_removal_leaves_the_letter_case_setting_alone_without_a_twin() {
        for force in [false, true] {
            let (base, repo, wt) = refusal_fixture("no-twin").await;
            let beside = base.path().join("wt dir 2").to_string_lossy().into_owned();
            run(&repo, &["worktree", "add", "-q", "--detach", &beside]).await;
            let state = AppState::default();
            let removal = remove_worktree(&state, &repo, &wt, None, force, None);
            let (removed, calls) = with_calls(removal).await;
            removed.unwrap();
            let mut removals = calls.iter().filter(|call| call.contains("worktree remove"));
            let expected = match force {
                true => format!("worktree remove --force --force {wt}"),
                false => format!("{} worktree remove {wt}", SHOW_UNTRACKED.join(" ")),
            };
            assert_eq!(removals.next(), Some(&expected));
            assert_eq!(removals.next(), None);
            assert!(
                !calls.iter().any(|call| call.contains("ignoreCase")),
                "{calls:?}"
            );
        }
    }

    /// Git's words can hold one by which the page offers Force, here the name of a file.
    #[tokio::test]
    async fn a_shown_worktree_stays_when_gits_list_cant_be_read() {
        for force in [false, true] {
            let (_base, repo, wt) = refusal_fixture("unlisted").await;
            let config = Path::new(&repo).join(".git");
            std::fs::write(config.join("locked.inc"), "").unwrap();
            run(&repo, &["config", "include.path", "locked.inc"]).await;
            let broken = config.join("locked.inc");
            let file = broken.clone();
            WALKED_HOOK.set(Some(Box::new(move || {
                std::fs::write(&file, "[broken\n").unwrap();
            })));
            let shown = from_dialog(ShownWorktree {
                branch: "unlisted".into(),
                head: String::new(),
            });
            let state = AppState::default();
            let removed = remove_worktree_after(&state, &repo, &wt, None, force, None, shown).await;
            WALKED_HOOK.set(None);
            let said = list_worktree_records(&repo).await.unwrap_err().to_string();
            assert!(said.contains("locked.inc"), "control: {said}");
            std::fs::write(&broken, "").unwrap();
            let words =
                format!("The worktree at {wt} wasn't removed: Git's list of worktrees couldn't be read. {said}");
            let is_told =
                matches!(&removed, Err(AppError::InvalidArgument(told)) if *told == words);
            assert!(is_told, "force: {force}, {removed:?}");
            assert!(Path::new(&wt).join("a.txt").exists());
            assert!(worktree_is_registered(&repo, &wt).await);
        }
    }

    /// The chosen one moved to a path that differs in case, and another one is at its old path.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_shown_worktree_at_a_path_of_another_case_is_no_yes() {
        for (force, ignores_case) in [(false, false), (false, true), (true, false), (true, true)] {
            let (_base, repo, [_, lower]) = case_twins(ignores_case).await;
            let shown = from_dialog(ShownWorktree {
                branch: "first".into(),
                head: String::new(),
            });
            let state = AppState::default();
            let refused = remove_worktree_after(&state, &repo, &lower, None, force, None, shown);
            let words = format!(
                "Nothing was removed: the worktree at {lower} is on second now, and you chose the \
                 one on first."
            );
            match refused.await {
                Err(AppError::InvalidArgument(said)) => assert_eq!(said, words),
                other => panic!("force: {force}, ignores case: {ignores_case}, {other:?}"),
            }
            let kept = std::fs::read_to_string(Path::new(&lower).join("ignored.txt"));
            assert_eq!(kept.unwrap(), "second");
        }
    }

    /// A new commit on the branch that was shown makes it no other worktree.
    #[tokio::test]
    async fn force_goes_by_the_branch_that_was_shown() {
        let (_base, repo, wt) = refusal_fixture("shown").await;
        let head = head_of(&wt).await;
        let commit = format!("commit {}", &head[..7]);
        let cases = [
            (&["checkout", "-q", "-b", "my/other"][..], "my/other"),
            (&["checkout", "-q", "--detach"][..], commit.as_str()),
        ];
        for (switch, now) in cases {
            run(&wt, switch).await;
            // A branch where a commit was shown counts too.
            let mut shown = vec![("shown", "shown")];
            shown.extend((now == "my/other").then_some(("", commit.as_str())));
            for (branch, chosen) in shown {
                let said = match force_shown(&repo, &wt, branch, &head).await {
                    Err(AppError::InvalidArgument(said)) => said,
                    other => panic!("{other:?}"),
                };
                let words = format!("is on {now} now, and you chose the one on {chosen}.");
                assert!(said.ends_with(&words), "{said}");
            }
            assert!(Path::new(&wt).join("a.txt").exists());
        }

        run(&wt, &["checkout", "-q", "shown"]).await;
        run(&wt, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        force_shown(&repo, &wt, "shown", &head).await.unwrap();
        assert!(!Path::new(&wt).exists());
    }

    /// A folder that a failed delete left is what Force is for.
    #[tokio::test]
    async fn force_still_takes_a_folder_git_no_longer_lists() {
        let (_base, repo, wt) = refusal_fixture("leftover").await;
        std::fs::remove_dir_all(Path::new(&repo).join(".git/worktrees")).unwrap();
        force_shown(&repo, &wt, "leftover", "").await.unwrap();
        assert!(!Path::new(&wt).exists());
    }

    #[tokio::test]
    async fn force_deletes_nothing_when_gits_list_cant_be_read() {
        let (_base, repo, wt) = refusal_fixture("no-list").await;
        let head = head_of(&wt).await;
        // Only `git worktree` reads this one.
        run(&repo, &["config", "worktree.guessRemote", "neither"]).await;
        let removal = force_shown(&repo, &wt, "no-list", &head);
        let (failed, calls) = spawned_by(removal).await;
        let words = format!(
            "The worktree at {wt} wasn't removed: Git's list of worktrees couldn't be read. "
        );
        let is_told =
            matches!(&failed, Err(AppError::InvalidArgument(said)) if said.starts_with(&words));
        assert!(is_told, "{failed:?}");
        assert!(Path::new(&wt).join("a.txt").exists());
        // Git's own removal fails under this setting too.
        let removals = calls.iter().filter(|call| call.contains("worktree remove"));
        assert_eq!(removals.collect::<Vec<_>>(), Vec::<&String>::new());
        assert!(calls.iter().any(|call| call.contains("--porcelain")));
    }

    /// The worktree's own folder still goes once git let go of it, also when git's delete of its
    /// data stopped halfway.
    #[tokio::test]
    async fn a_worktree_without_its_record_is_still_removed() {
        for is_half in [false, true] {
            let (base, repo, wt) = refusal_fixture("unlisted").await;
            std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
            let admin = admin_dir(&wt).await;
            if is_half {
                for name in ["commondir", "gitdir"] {
                    std::fs::remove_file(admin.join(name)).unwrap();
                }
            } else {
                // A prune while its drive was away.
                let away = base.path().join("away");
                std::fs::rename(&wt, &away).unwrap();
                run(&repo, &["worktree", "prune"]).await;
                std::fs::rename(&away, &wt).unwrap();
            }
            assert_eq!(admin.exists(), is_half);
            assert!(Path::new(&wt).join(".git").exists());
            let read = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(read, left(Leftover::Files), "{is_half}");
            let state = AppState::default();
            remove_worktree(&state, &repo, &wt, None, true, None)
                .await
                .unwrap_or_else(|e| panic!("{is_half}: {e}"));
            assert!(!Path::new(&wt).exists(), "{is_half}");
        }
    }

    /// A lock read with `reason` and both index axes clean.
    fn locked_with(reason: &str) -> WorktreeRemoveRefusal {
        WorktreeRemoveRefusal {
            lock_reason: Some(reason.to_owned()),
            ..refusal(T, F, F)
        }
    }

    /// A repo with a linked worktree on branch `marker`, in a folder whose name holds a
    /// space. Returns (guard, repo, worktree path).
    async fn refusal_fixture(marker: &str) -> (tempfile::TempDir, String, String) {
        let (base, repo) = setup_repo(marker).await;
        let wt = base.path().join("wt dir").to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "-q", "-b", marker, &wt, "HEAD"]).await;
        (base, repo, wt)
    }

    /// The oracle: git's own unforced removal, as the app runs it, never the app's `remove_worktree`, whose
    /// fallback finishes a removal git left half-done. Returns git's exit code.
    async fn git_remove_exit(repo: &str, wt: &str) -> i32 {
        let args = [&SHOW_UNTRACKED[..], &["worktree", "remove", wt]].concat();
        run_git_raw(Some(repo), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .code
    }

    /// Reads the refusal, asserts all three axes, then runs the oracle: a `Some(true)`
    /// axis must be a refusal and all-`Some(false)` a removal. Returns the oracle's code.
    async fn assert_refusal(repo: &str, wt: &str, want: WorktreeRemoveRefusal) -> i32 {
        let got = worktree_remove_refusal(repo, wt)
            .await
            .expect("a linked worktree");
        assert_eq!(got, want, "axes for {wt}");
        let code = git_remove_exit(repo, wt).await;
        let axes = [want.locked, want.dirty, want.submodules];
        if axes.contains(&Some(true)) {
            assert_ne!(code, 0, "git removed a worktree read as refused");
        } else if axes.iter().all(|a| *a == Some(false)) {
            assert_eq!(code, 0, "git refused a worktree read as removable");
        }
        code
    }

    async fn admin_dir(wt: &str) -> PathBuf {
        let out = run(wt, &["rev-parse", "--absolute-git-dir"]).await;
        PathBuf::from(out.trim_end_matches(['\r', '\n']))
    }

    /// Commits a gitlink at `name` in the worktree, pointing at the repo's seed commit.
    async fn commit_gitlink(repo: &str, wt: &str, name: &str) {
        let sha = run(repo, &["rev-parse", "HEAD"]).await;
        let sha = sha.trim_end_matches(['\r', '\n']);
        let cacheinfo = format!("160000,{sha},{name}");
        run(wt, &["update-index", "--add", "--cacheinfo", &cacheinfo]).await;
        run(wt, &["commit", "-qm", "gitlink"]).await;
    }

    /// A repository with one commit at `dir`, never added to anything.
    async fn nested_repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let dir_s = dir.to_string_lossy().into_owned();
        run(&dir_s, &["init", "-q", "-b", "main"]).await;
        run(&dir_s, &["config", "user.email", "t@t.local"]).await;
        run(&dir_s, &["config", "user.name", "T"]).await;
        std::fs::write(dir.join("s.txt"), "s\n").unwrap();
        run(&dir_s, &["add", "-A"]).await;
        run(&dir_s, &["commit", "-qm", "nested"]).await;
    }

    const F: Option<bool> = Some(false);
    const T: Option<bool> = Some(true);

    #[tokio::test]
    async fn refusal_clean_worktree_reads_removable() {
        let (_base, repo, wt) = refusal_fixture("refusal-clean").await;
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    #[tokio::test]
    async fn refusal_lock_reads_locked_and_unlock_clears_it() {
        let (_base, repo, wt) = refusal_fixture("refusal-lock").await;
        run(&repo, &["worktree", "lock", &wt]).await;
        assert_refusal(&repo, &wt, locked_with("")).await;
        run(&repo, &["worktree", "unlock", &wt]).await;
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    /// git's own unforced refusal of a locked worktree: the text the frontend
    /// rebuilds from `lock_reason`, with git's `;` form for an empty reason. The runner
    /// hands stderr over without git's final newline.
    async fn assert_lock_refusal_text(repo: &str, wt: &str, reason: &str) {
        let out = run_git_raw(Some(repo), &["worktree", "remove", wt], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "git removed a locked worktree");
        let advice = "use 'remove -f -f' to override or unlock first";
        let want = if reason.is_empty() {
            format!("fatal: cannot remove a locked working tree;\n{advice}")
        } else {
            format!("fatal: cannot remove a locked working tree, lock reason: {reason}\n{advice}")
        };
        assert_eq!(out.stderr, want, "git's refusal for {reason:?}");
    }

    /// The read's reason, per shape `worktree lock --reason` writes, is exactly what
    /// git's refusal prints after "lock reason: ".
    #[tokio::test]
    async fn refusal_lock_reason_is_what_git_prints_for_each_reason_shape() {
        let (_base, repo, wt) = refusal_fixture("refusal-lock-reasons").await;
        for (given, read) in [
            ("on a usb drive", "on a usb drive"),
            ("line one\nline two", "line one\nline two"),
            ("trailing newline\n", "trailing newline"),
            ("", ""),
        ] {
            run(&repo, &["worktree", "lock", "--reason", given, &wt]).await;
            let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(got, locked_with(read), "read for {given:?}");
            assert_lock_refusal_text(&repo, &wt, read).await;
            run(&repo, &["worktree", "unlock", &wt]).await;
        }
    }

    /// A removal shows the check's words in place of git's. Of several reasons it names the one
    /// that git names, and git ends its line on a failed status with an error text of the system.
    #[tokio::test]
    async fn check_refuses_in_the_words_that_git_prints() {
        let (_base, repo, wt) = refusal_fixture("refusal-words").await;
        let assert_words = async |case: &str| {
            let args = [&SHOW_UNTRACKED[..], &["worktree", "remove", &wt]].concat();
            let git = run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD).await;
            let git = git.unwrap();
            assert_eq!(git.code, REFUSED, "{case}");
            let Check::Refuses(said) = check_removal(&repo, &wt).await else {
                panic!("{case}: no refusal");
            };
            assert!(said.contains(case), "{case}: {said}");
            match git.stderr.strip_prefix(&said) {
                Some("") => assert!(!case.contains("status")),
                Some(end) => assert!(case.contains("status") && end.starts_with(": "), "{end}"),
                None => panic!("{case}: {said}\nnot what git says: {}", git.stderr),
            }
        };
        let stray = Path::new(&wt).join("new.txt");
        std::fs::write(&stray, "new\n").unwrap();
        assert_words("contains modified or untracked files").await;
        let nested = Path::new(&wt).join("sub");
        nested_repo(&nested).await;
        commit_gitlink(&repo, &wt, "sub").await;
        assert_words("working trees containing submodules").await;
        run(&repo, &["worktree", "lock", "--reason", "on a disk", &wt]).await;
        assert_words("lock reason: on a disk").await;
        run(&repo, &["worktree", "unlock", &wt]).await;
        run(&repo, &["worktree", "lock", &wt]).await;
        assert_words("locked working tree;").await;
        run(&repo, &["worktree", "unlock", &wt]).await;
        std::fs::remove_file(&stray).unwrap();
        std::fs::remove_dir_all(nested.join(".git")).unwrap();
        std::fs::write(nested.join(".git"), "gitdir: ../missing\n").unwrap();
        assert_words("failed to run 'git status'").await;
    }

    /// A `locked` file written by hand: git trims, stops at a NUL and prints control
    /// bytes as `?`, and the read names the same text; where git's words can't be
    /// named (a cut message, bytes that aren't UTF-8, a file git can't read) the
    /// reason is doubt while the lock stays certain.
    #[tokio::test]
    async fn refusal_lock_reason_follows_git_for_hand_written_lock_files() {
        let (_base, repo, wt) = refusal_fixture("refusal-lock-raw").await;
        let lock_file = admin_dir(&wt).await.join("locked");
        let longest = "x".repeat(MAX_PRINTED_LOCK_REASON);
        let printed: [(&[u8], &str); 5] = [
            (b"  padded \t\r\n\n", "padded"),
            (b"crlf\r\nlines\r\n", "crlf?\nlines"),
            (b"\x0bvt\x0c tab\tdel\x7f", "?vt? tab\tdel?"),
            (b"ab \0cd  ", "ab "),
            (longest.as_bytes(), &longest),
        ];
        for (raw, read) in printed {
            std::fs::write(&lock_file, raw).unwrap();
            let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(got, locked_with(read), "read for {raw:?}");
            assert_lock_refusal_text(&repo, &wt, read).await;
        }
        let too_long = "x".repeat(MAX_PRINTED_LOCK_REASON + 1);
        for raw in [too_long.as_bytes(), b"f\xffg"] {
            std::fs::write(&lock_file, raw).unwrap();
            let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(got, refusal(T, F, F), "doubt for {:?}", &raw[..3]);
            assert_ne!(git_remove_exit(&repo, &wt).await, 0);
        }
        std::fs::remove_file(&lock_file).unwrap();
        std::fs::create_dir(&lock_file).unwrap();
        let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
        assert_eq!(got, refusal(T, F, F), "a `locked` folder");
        assert_ne!(git_remove_exit(&repo, &wt).await, 0);
    }

    /// The reason read stops one byte past what `worktree lock --reason` writes for the
    /// longest reason git prints whole: past it the reason is doubt, even where git
    /// would trim the rest away.
    #[tokio::test]
    async fn refusal_lock_reason_read_is_bounded() {
        let (_base, repo, wt) = refusal_fixture("refusal-lock-bounded").await;
        let lock_file = admin_dir(&wt).await.join("locked");
        let longest = "x".repeat(MAX_PRINTED_LOCK_REASON);
        std::fs::write(&lock_file, format!("{longest}\n")).unwrap();
        let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
        assert_eq!(got, locked_with(&longest), "the longest `--reason` file");
        assert_lock_refusal_text(&repo, &wt, &longest).await;
        for raw in [
            format!("{longest}\n\n"),
            format!("short{}", " ".repeat(1 << 20)),
        ] {
            std::fs::write(&lock_file, &raw).unwrap();
            let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(got, refusal(T, F, F), "doubt for {} bytes", raw.len());
            assert_ne!(git_remove_exit(&repo, &wt).await, 0);
        }
    }

    /// A `locked` FIFO with no writer: the read never opens it to wait, and the reason
    /// is doubt. It runs on its own thread and runtime, failed past a bound, since a
    /// blocking open would stall the runtime any timer would need. git's own refusal
    /// blocks on the same file, so no oracle runs.
    #[cfg(unix)]
    #[tokio::test]
    async fn refusal_lock_reason_never_waits_on_a_fifo() {
        let (_base, repo, wt) = refusal_fixture("refusal-lock-fifo").await;
        let lock_file = admin_dir(&wt).await.join("locked");
        let made = std::process::Command::new("mkfifo")
            .arg(&lock_file)
            .status();
        assert!(made.is_ok_and(|s| s.success()), "mkfifo");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let _ = tx.send(rt.block_on(worktree_remove_refusal(&repo, &wt)));
        });
        let got = rx
            .recv_timeout(std::time::Duration::from_secs(20))
            .expect("the read must not wait on a FIFO")
            .unwrap();
        assert_eq!(got, refusal(T, F, F));
    }

    #[tokio::test]
    async fn refusal_tracked_modification_reads_dirty() {
        let (_base, repo, wt) = refusal_fixture("refusal-modified").await;
        std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
        assert_refusal(&repo, &wt, refusal(F, T, F)).await;
    }

    #[tokio::test]
    async fn refusal_staged_only_change_reads_dirty() {
        let (_base, repo, wt) = refusal_fixture("refusal-staged").await;
        std::fs::write(Path::new(&wt).join("a.txt"), "staged\n").unwrap();
        run(&wt, &["add", "a.txt"]).await;
        let status = run(&wt, &["status", "--porcelain"]).await;
        assert_eq!(status, "M  a.txt\n", "the change is staged only");
        assert_refusal(&repo, &wt, refusal(F, T, F)).await;
    }

    #[tokio::test]
    async fn refusal_untracked_file_reads_dirty_by_default() {
        let (_base, repo, wt) = refusal_fixture("refusal-untracked").await;
        std::fs::write(Path::new(&wt).join("new.txt"), "new\n").unwrap();
        assert_refusal(&repo, &wt, refusal(F, T, F)).await;
    }

    #[tokio::test]
    async fn refusal_new_file_the_config_hides_is_predicted_and_refused() {
        let (_base, repo, wt) = refusal_fixture("refusal-untracked-no").await;
        run(&repo, &["config", "status.showUntrackedFiles", "no"]).await;
        let file = Path::new(&wt).join("new.txt");
        std::fs::write(&file, "new\n").unwrap();

        let refused = remove_worktree(&AppState::default(), &repo, &wt, None, false, None).await;
        assert!(
            matches!(&refused, Err(AppError::Git { stderr, .. }) if stderr.contains("untracked")),
            "{refused:?}"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "new\n");
        assert_refusal(&repo, &wt, refusal(F, T, F)).await;
    }

    #[tokio::test]
    async fn refusal_ignored_file_reads_clean() {
        let (_base, repo, wt) = refusal_fixture("refusal-ignored").await;
        std::fs::write(Path::new(&wt).join(".gitignore"), "ignored.txt\n").unwrap();
        run(&wt, &["add", ".gitignore"]).await;
        run(&wt, &["commit", "-qm", "ignore"]).await;
        std::fs::write(Path::new(&wt).join("ignored.txt"), "x\n").unwrap();
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    #[tokio::test]
    async fn refusal_populated_submodule_reads_submodules() {
        let (_base, repo, wt) = refusal_fixture("refusal-populated").await;
        nested_repo(&Path::new(&wt).join("sub")).await;
        run(&wt, &["add", "sub"]).await;
        run(&wt, &["commit", "-qm", "sub"]).await;
        assert_refusal(&repo, &wt, refusal(F, F, T)).await;
    }

    #[tokio::test]
    async fn refusal_leftover_modules_dir_reads_submodules() {
        let (_base, repo, wt) = refusal_fixture("refusal-modules").await;
        std::fs::create_dir(admin_dir(&wt).await.join("modules")).unwrap();
        assert_refusal(&repo, &wt, refusal(F, F, T)).await;
    }

    /// A gitlink with no `.git` in its folder is no candidate, so it costs no probe.
    #[tokio::test]
    async fn refusal_unpopulated_gitlink_reads_removable() {
        let (_base, repo, wt) = refusal_fixture("refusal-unpopulated").await;
        commit_gitlink(&repo, &wt, "sub").await;
        std::fs::create_dir(Path::new(&wt).join("sub")).unwrap();
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    /// A `.git` that resolves nothing is doubt, not a submodule: git doesn't count it.
    /// git's removal still refuses, on its status child's failure.
    #[tokio::test]
    async fn refusal_gitfile_to_a_missing_dir_reads_doubt() {
        let (_base, repo, wt) = refusal_fixture("refusal-broken-gitfile").await;
        commit_gitlink(&repo, &wt, "sub").await;
        std::fs::create_dir(Path::new(&wt).join("sub")).unwrap();
        std::fs::write(Path::new(&wt).join("sub/.git"), "gitdir: ../missing\n").unwrap();
        let code = assert_refusal(&repo, &wt, refusal(F, None, None)).await;
        assert_ne!(code, 0, "git refuses on its status child's failure");
    }

    #[tokio::test]
    async fn refusal_unreadable_index_reads_doubt_on_index_axes() {
        let (_base, repo, wt) = refusal_fixture("refusal-bad-index").await;
        std::fs::write(admin_dir(&wt).await.join("index"), "not an index").unwrap();
        let got = worktree_remove_refusal(&repo, &wt)
            .await
            .expect("still a linked worktree");
        assert_eq!(got, refusal(F, None, None));
    }

    #[tokio::test]
    async fn refusal_errs_outside_a_linked_worktree() {
        let (base, repo, _wt) = refusal_fixture("refusal-not-linked").await;
        match worktree_remove_refusal(&repo, &repo).await {
            Err(AppError::InvalidArgument(msg)) => {
                assert!(msg.starts_with("not a linked worktree: "), "{msg}")
            }
            other => panic!("main worktree: {other:?}"),
        }
        let missing = base.path().join("missing");
        let missing = missing.to_string_lossy().into_owned();
        assert!(worktree_remove_refusal(&repo, &missing).await.is_err());
        // Another repository's folder is no leftover of this one.
        let (_other, other_repo, other_wt) = refusal_fixture("refusal-other").await;
        assert!(worktree_remove_refusal(&repo, &other_wt).await.is_err());
        assert!(worktree_remove_refusal(&repo, &other_repo).await.is_err());
    }

    /// git's failed delete of a folder a program holds open: the worktree is
    /// unregistered, its folder stands. An unforced removal then finishes an empty one and asks
    /// over files.
    #[tokio::test]
    async fn refusal_reads_the_folder_a_removal_left_and_a_retry_finishes_it() {
        for (file, want) in [
            (None, Leftover::Empty),
            (Some("held.log"), Leftover::Files),
            (Some("src/deep/held.log"), Leftover::Files),
        ] {
            let (_base, repo, wt) = refusal_fixture("refusal-leftover").await;
            let live = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(live.leftover, None);
            run(&repo, &["worktree", "remove", &wt]).await;
            std::fs::create_dir_all(Path::new(&wt).join("src/deep")).unwrap();
            if let Some(name) = file {
                std::fs::write(Path::new(&wt).join(name), "x").unwrap();
            }

            let got = worktree_remove_refusal(&repo, &wt).await.unwrap();
            assert_eq!(got, left(want));
            let json = serde_json::to_value(&got).unwrap();
            assert_eq!(
                json["leftover"],
                if file.is_some() { "files" } else { "empty" }
            );

            let state = AppState::default();
            if let Some(name) = file {
                assert_asks(&repo, &wt, name).await;
                remove_worktree(&state, &repo, &wt, None, true, None)
                    .await
                    .expect("forced it goes");
                assert!(!Path::new(&wt).exists());
            }
            for _ in 0..2 {
                remove_worktree(&state, &repo, &wt, None, false, None)
                    .await
                    .expect("a folder that is left, or none");
                assert!(!Path::new(&wt).exists());
            }
        }
    }

    /// The target is empty, so following the link would read the folder as fileless.
    #[tokio::test]
    async fn a_link_in_a_left_folder_counts_as_a_file() {
        let (base, repo, wt) = refusal_fixture("leftover-link").await;
        run(&repo, &["worktree", "remove", &wt]).await;
        let target = base.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let inside = Path::new(&wt).join("sub");
        std::fs::create_dir_all(&inside).unwrap();
        let link = inside.join("link");
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, &target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let read = worktree_remove_refusal(&repo, &wt).await.unwrap();
        assert_eq!(read.leftover, Some(Leftover::Files));
        assert!(target.exists() && link.exists());
    }

    /// A subdirectory is no worktree git removes, though the worktree around it refuses
    /// (a dirty file and a populated submodule): git refuses the subdirectory as no
    /// worktree, which leaves it to `remove_worktree`, so its files are told.
    #[tokio::test]
    async fn refusal_from_a_subdirectory_reads_its_files() {
        let (_base, repo, wt) = refusal_fixture("refusal-subdir").await;
        let deep = Path::new(&wt).join("deep");
        std::fs::create_dir(&deep).unwrap();
        std::fs::write(deep.join("d.txt"), "d\n").unwrap();
        nested_repo(&Path::new(&wt).join("sub")).await;
        run(&wt, &["add", "deep", "sub"]).await;
        run(&wt, &["commit", "-qm", "deep and sub"]).await;
        std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
        let deep = deep.to_string_lossy().into_owned();
        let got = worktree_remove_refusal(&repo, &deep)
            .await
            .expect("inside a linked worktree");
        assert_eq!(got, left(Leftover::Files));
        let empty = Path::new(&wt).join("empty/folder");
        std::fs::create_dir_all(&empty).unwrap();
        let empty = empty.parent().unwrap().to_string_lossy().into_owned();
        let got = worktree_remove_refusal(&repo, &empty).await.unwrap();
        assert_eq!(got, left(Leftover::Empty));
        assert_ne!(git_remove_exit(&repo, &deep).await, 0, "git refuses it");
        assert!(
            Path::new(&deep).join("d.txt").exists(),
            "git deleted nothing"
        );
        assert!(
            !worktree_is_registered(&repo, &deep).await,
            "the fallback runs"
        );
        assert_ne!(git_remove_exit(&repo, &wt).await, 0);
    }

    /// A copy of a worktree folder whose `.git` names the original's admin dir: git
    /// registers only the original, which is dirty, so reading it for the copy would
    /// read certain where git refuses the copy as no worktree, and so does the fallback.
    #[tokio::test]
    async fn refusal_of_a_copied_worktree_reads_doubt() {
        let (base, repo, wt) = refusal_fixture("refusal-copy").await;
        std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
        let copy = base.path().join("copy dir");
        std::fs::create_dir(&copy).unwrap();
        for entry in std::fs::read_dir(&wt).unwrap() {
            let entry = entry.unwrap();
            assert!(entry.file_type().unwrap().is_file(), "{:?}", entry.path());
            std::fs::copy(entry.path(), copy.join(entry.file_name())).unwrap();
        }
        let copy = copy.to_string_lossy().into_owned();
        assert_eq!(
            admin_dir(&copy).await,
            admin_dir(&wt).await,
            "one admin dir"
        );
        let got = worktree_remove_refusal(&repo, &copy)
            .await
            .expect("a linked worktree's admin dir");
        assert_eq!(got, refusal(None, None, None));
        assert_ne!(
            git_remove_exit(&repo, &copy).await,
            0,
            "git refuses the copy"
        );
        assert!(
            Path::new(&copy).join("a.txt").exists(),
            "git deleted nothing"
        );
        assert!(
            !worktree_is_registered(&repo, &copy).await,
            "the fallback runs"
        );
        for force in [false, true] {
            assert_kept(&repo, &copy, None, force).await;
            assert!(Path::new(&copy).join("a.txt").exists(), "{force}");
        }
        // The original still reads certain.
        assert_refusal(&repo, &wt, refusal(F, T, F)).await;
    }

    /// A gitlink's `.git` that is an empty directory, under a nested repository: without
    /// the ceiling, discovery would stop at that repository and read populated.
    #[tokio::test]
    async fn refusal_unresolved_gitlink_under_a_nested_repo_reads_doubt() {
        let (_base, repo, wt) = refusal_fixture("refusal-walk-up").await;
        let outer = Path::new(&wt).join("outer");
        nested_repo(&outer).await;
        commit_gitlink(&repo, &wt, "outer/sub").await;
        std::fs::create_dir_all(outer.join("sub/.git")).unwrap();
        let code = assert_refusal(&repo, &wt, refusal(F, None, None)).await;
        assert_ne!(code, 0, "git refuses on its status child's failure");
    }

    /// A per-worktree `core.worktree` naming a dirty checkout moves `--show-toplevel`
    /// there, but git's own check reads the registered worktree, which is clean.
    #[tokio::test]
    async fn refusal_reads_the_registered_worktree_past_its_core_worktree() {
        let (_base, repo, wt) = refusal_fixture("refusal-core-worktree").await;
        run(&repo, &["config", "extensions.worktreeConfig", "true"]).await;
        run(&wt, &["config", "--worktree", "core.worktree", &repo]).await;
        std::fs::write(Path::new(&repo).join("a.txt"), "changed\n").unwrap();
        // The premises: the toplevel is the dirty checkout, and that checkout is dirty.
        let top = run(&wt, &["rev-parse", "--show-toplevel"]).await;
        assert_eq!(
            normalize_wt_path(top.trim_end_matches(['\r', '\n'])),
            normalize_wt_path(&canonical_wt_path(&repo)),
        );
        assert_eq!(run(&repo, &["status", "--porcelain"]).await, " M a.txt\n");
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    /// A relative `gitdir` (what `worktree add --relative-paths` records) resolves
    /// against the admin dir. Written by hand, with no git oracle: gits before 2.48
    /// neither write nor read one.
    #[tokio::test]
    async fn refusal_resolves_a_relative_gitdir() {
        let (_base, repo, wt) = refusal_fixture("refusal-relative").await;
        let gitdir = admin_dir(&wt).await.join("gitdir");
        let recorded = std::fs::read_to_string(&gitdir).unwrap();
        assert!(
            recorded.trim_end().ends_with("/wt dir/.git"),
            "{recorded:?}"
        );
        // <base>/repo/.git/worktrees/<id>, four levels below <base>.
        std::fs::write(&gitdir, "../../../../wt dir/.git\n").unwrap();
        std::fs::write(Path::new(&wt).join("a.txt"), "changed\n").unwrap();
        let got = worktree_remove_refusal(&repo, &wt)
            .await
            .expect("a linked worktree");
        assert_eq!(got, refusal(F, T, F));
    }

    /// Without `gitdir` git finds no worktree at the path: every axis is doubt, and the folder a
    /// leftover, over whose files the removal asks.
    #[tokio::test]
    async fn refusal_unreadable_gitdir_reads_doubt() {
        let (_base, repo, wt) = refusal_fixture("refusal-no-gitdir").await;
        std::fs::remove_file(admin_dir(&wt).await.join("gitdir")).unwrap();
        let want = WorktreeRemoveRefusal {
            leftover: Some(Leftover::Files),
            ..refusal(None, None, None)
        };
        let code = assert_refusal(&repo, &wt, want).await;
        assert_ne!(code, 0, "git finds no worktree to remove");
    }

    /// The removal runs against `repo_path`, so another repository's worktree errs.
    #[tokio::test]
    async fn refusal_errs_for_another_repositorys_worktree() {
        let (_other_base, other) = setup_repo("refusal-other-repo").await;
        let (_base, repo, wt) = refusal_fixture("refusal-own-repo").await;
        match worktree_remove_refusal(&other, &wt).await {
            Err(AppError::InvalidArgument(msg)) => {
                assert!(
                    msg.ends_with(&format!("is not a worktree of {other}")),
                    "{msg}"
                )
            }
            got => panic!("another repository's worktree: {got:?}"),
        }
        assert_refusal(&repo, &wt, refusal(F, F, F)).await;
    }

    #[test]
    fn registered_path_text_trims_like_get_linked_worktree() {
        for (text, want) in [
            ("C:/w d/.git\n", Some("C:/w d")),
            ("C:/w d/.git \t\r\n", Some("C:/w d")),
            ("../../../w/.git", Some("../../../w")),
            ("C:/w", Some("C:/w")),
            ("C:/w/.git/.git\n", Some("C:/w/.git")),
            (" \n", None),
            ("", None),
            ("/.git\n", None),
        ] {
            let read = registered_path_text(text.as_bytes());
            assert_eq!(read, want.map(str::as_bytes), "{text:?}");
        }
    }

    /// A `gitdir` FIFO reads as no record rather than blocking the caller, with no
    /// writer and with a complete record already buffered in it.
    #[cfg(unix)]
    #[test]
    fn registered_path_skips_a_fifo_record() {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let non_blocking = |read: bool| {
            let mut options = std::fs::OpenOptions::new();
            options
                .read(read)
                .write(!read)
                .custom_flags(libc::O_NONBLOCK);
            options
        };
        // On a timeout the reader thread is left behind, never joined: a regression
        // fails here instead of hanging the suite.
        let read_within = |admin: &Path| {
            let (tx, rx) = std::sync::mpsc::channel();
            let path = admin.to_path_buf();
            std::thread::spawn(move || tx.send(registered_path(&path)));
            rx.recv_timeout(std::time::Duration::from_secs(10))
        };
        let admin = tempfile::tempdir().expect("temp dir");
        let record = admin.path().join("gitdir");
        let made = std::process::Command::new("mkfifo")
            .arg(&record)
            .status()
            .expect("run mkfifo");
        assert!(made.success(), "mkfifo: {made}");
        assert_eq!(read_within(admin.path()), Ok(None), "no writer");

        // A held read end keeps the written bytes buffered after the writer closes, so
        // only the regular-file check stops a parse of `/wt`.
        let _held = non_blocking(true).open(&record).expect("open the read end");
        let mut writer = non_blocking(false)
            .open(&record)
            .expect("open the write end");
        writer.write_all(b"/wt/.git\n").expect("buffer a record");
        drop(writer);
        assert_eq!(read_within(admin.path()), Ok(None), "a buffered record");
    }

    #[test]
    fn dirty_axis_reads_any_output_as_a_refusal() {
        let out = |stdout: &[u8], code| -> AppResult<GitOutput> {
            Ok(GitOutput {
                stdout: stdout.to_vec(),
                stderr: String::new(),
                code,
            })
        };
        assert_eq!(dirty_axis(&out(b"?? a\n", 0)), Some(true));
        assert_eq!(dirty_axis(&out(b"?? a\n", 128)), Some(true));
        assert_eq!(dirty_axis(&out(b"", 0)), Some(false));
        assert_eq!(dirty_axis(&out(b"", 128)), None);
        assert_eq!(dirty_axis(&Err(AppError::Timeout(30))), None);
        assert_eq!(dirty_axis(&Err(AppError::GitNotFound)), None);
    }

    #[test]
    fn worktree_dirs_parse_two_lines_and_keep_trailing_spaces() {
        assert_eq!(
            parse_worktree_dirs("C:/r/.git/worktrees/w \r\nC:/r/.git \r\n"),
            Some(WorktreeDirs {
                admin: "C:/r/.git/worktrees/w ".into(),
                common: "C:/r/.git ".into(),
            })
        );
        assert_eq!(parse_worktree_dirs("a\n"), None);
        assert_eq!(parse_worktree_dirs("a\nb\nc\n"), None);
        assert_eq!(parse_worktree_dirs("a\n\n"), None);
    }

    #[test]
    fn gitlink_names_keep_mode_160000_once_per_name() {
        let listing =
            b"100644 aaaa 0\ta.txt\x00160000 bbbb 1\tsub\x00160000 cccc 2\tsub\x00160000 dddd 0\tx y\x00";
        assert_eq!(gitlink_names(listing), Some(vec![&b"sub"[..], &b"x y"[..]]));
        assert_eq!(gitlink_names(b""), Some(vec![]));
        assert_eq!(gitlink_names(b"160000 bbbb 0 sub\0"), None);
    }

    /// The exact JSON `worktreeRemoveRefusal` reads in `src/lib/git/worktree.ts`: a
    /// `None` field is a present `null` key, and no key carries a snake_case spelling.
    #[test]
    fn worktree_remove_refusal_serializes_to_the_ts_wire_shape() {
        let read = WorktreeRemoveRefusal {
            lock_reason: Some("usb".to_owned()),
            ..refusal(Some(true), None, Some(false))
        };
        let json = serde_json::to_string(&read).unwrap();
        assert_eq!(
            json,
            r#"{"locked":true,"lockReason":"usb","dirty":null,"submodules":false}"#
        );
        let json = serde_json::to_string(&refusal(None, None, None)).unwrap();
        assert_eq!(
            json,
            r#"{"locked":null,"lockReason":null,"dirty":null,"submodules":null}"#
        );
        assert!(!json.contains("lock_reason"), "{json}");
    }
    /// A linked worktree with two commits after its base, as an agent session leaves one.
    async fn two_turns(marker: &str) -> (tempfile::TempDir, String, String, [String; 2]) {
        let (base, repo) = setup_repo(marker).await;
        let wt = add_linked(&base, &repo).await;
        let from = run(&wt, &["rev-parse", "HEAD"]).await.trim().to_string();
        for name in ["one", "two"] {
            std::fs::write(Path::new(&wt).join(name), "x\n").unwrap();
            run(&wt, &["add", "-A"]).await;
            run(&wt, &["commit", "-qm", name]).await;
        }
        let head = run(&wt, &["rev-parse", "HEAD"]).await.trim().to_string();
        (base, repo, wt, [from, head])
    }

    fn pre_commit(repo: &str, body: &str) -> PathBuf {
        let hooks = Path::new(repo).join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        crate::test_exec::write_executable(&hook, &format!("#!/bin/sh\n{body}\n"));
        hook
    }

    async fn unnoted(_: String) -> AppResult<()> {
        Ok(())
    }

    const JOINING: &str = "refs/gitdesktop/checkpoints/s1/joining";

    /// What a join of the session `s1` noted: the old tip and the commit it starts from.
    async fn joining(wt: &str) -> [Option<String>; 2] {
        cut_off_at(wt, "s1").await.unwrap()
    }

    async fn head_in(wt: &str) -> String {
        run(wt, &["rev-parse", "HEAD"]).await.trim().to_string()
    }

    /// Runs a join until its commit is in the user's hook, then ends it with its git, as the
    /// end of the app does.
    async fn cut_off<T>(base: &tempfile::TempDir, repo: &str, join: impl Future<Output = T>) {
        let there = base.path().join("there");
        let spelled = there.to_string_lossy().replace('\\', "/");
        let hook = pre_commit(repo, &format!("touch '{spelled}'\nsleep 600"));
        let reached = async {
            while !there.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::select! {
            _ = join => panic!("the join ended by itself"),
            reached = tokio::time::timeout(TEST_GIT_HANG_GUARD, reached) => reached.unwrap(),
        }
        std::fs::remove_file(hook).unwrap();
        std::fs::remove_file(there).unwrap();
    }

    /// The branch is on `origin` as `feat`, where it was at `tip`.
    async fn pushed(repo: &str, branch: &str, tip: &str) {
        run(repo, &["remote", "add", "origin", repo]).await;
        run(repo, &["update-ref", "refs/remotes/origin/feat", tip]).await;
        let [remote, merge] = ["remote", "merge"].map(|key| format!("branch.{branch}.{key}"));
        run(repo, &["config", &remote, "origin"]).await;
        run(repo, &["config", &merge, "refs/heads/feat"]).await;
    }

    #[tokio::test]
    async fn a_join_from_the_remotes_tip_goes_on_after_it_was_cut_off() {
        let (dir, repo, wt, [base, remote]) = two_turns("join-remote").await;
        pushed(&repo, "linked-b", &remote).await;
        for name in ["three", "four"] {
            std::fs::write(Path::new(&wt).join(name), "x\n").unwrap();
            run(&wt, &["add", "-A"]).await;
            run(&wt, &["commit", "-qm", name]).await;
        }
        let head = head_in(&wt).await;
        let state = AppState::default();
        let join = || squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join()).await;
        assert_eq!(head_in(&wt).await, remote, "between the two");
        let noted = [Some(head.clone()), Some(remote.clone())];
        assert_eq!(joining(&wt).await, noted);

        // Whatever was staged since is no reason to leave the commits off the branch.
        std::fs::write(Path::new(&wt).join("mine"), "x\n").unwrap();
        run(&wt, &["add", "mine"]).await;
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &head, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, head);
        assert_eq!(joining(&wt).await, [None, None]);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "A  mine\n");

        let made = join().await.unwrap();
        assert_eq!(made, Squashed::Made(head_in(&wt).await));
        let since = format!("{remote}..linked-b");
        let log = run(&wt, &["log", "--format=%s %P", &since]).await;
        assert_eq!(log, format!("all {remote}\n"));
        for name in ["three", "four", "mine"] {
            let file = format!("HEAD:{name}");
            assert_eq!(run(&wt, &["show", &file]).await, "x\n");
        }
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
        assert_eq!(joining(&wt).await, [None, None]);
    }

    #[tokio::test]
    async fn the_id_of_what_is_staged_changes_with_that_alone() {
        let (_dir, _repo, wt, [_, head]) = two_turns("staged-id").await;
        let id = async || staged_beyond(&wt, &head).await.unwrap();
        let writes = |name: &str, text: &str| {
            std::fs::write(Path::new(&wt).join(name), text).unwrap();
        };
        assert_eq!(id().await, None);
        for name in ["one", "new"] {
            writes(name, "edited\n");
        }
        assert_eq!(id().await, None, "only edited");
        run(&wt, &["add", "one"]).await;
        let first = id().await.expect("something is staged");
        assert!(first.len() == 64 && first.bytes().all(|b| b.is_ascii_hexdigit()));
        for same in [
            &["status"][..],
            &["config", "core.abbrev", "7"],
            &["config", "diff.renames", "copies"],
            &["update-index", "-q", "--refresh"],
        ] {
            run(&wt, same).await;
            assert_eq!(id().await.as_ref(), Some(&first), "{same:?}");
        }
        let mut seen = HashSet::from([first]);
        for more in [
            &["add", "new"][..],
            &["update-index", "--chmod=+x", "new"],
            &["rm", "--cached", "-q", "two"],
        ] {
            run(&wt, more).await;
            assert!(seen.insert(id().await.unwrap()), "{more:?}");
        }
        writes("new", "again\n");
        run(&wt, &["add", "new"]).await;
        assert!(seen.insert(id().await.unwrap()), "other content");
        run(&wt, &["reset", "-q"]).await;
        assert_eq!(id().await, None);
        assert!(staged_beyond(&wt, &"1".repeat(40)).await.is_err());
    }

    /// It can wait behind a push for as long as that takes.
    #[tokio::test]
    async fn a_join_compares_the_work_once_it_has_both_locks() {
        for makes_commit in [false, true] {
            let (_dir, _repo, wt, [base, head]) = two_turns("join-waits").await;
            let state = AppState::default();
            let one = OneCommit {
                message: "all".into(),
                of: JoinOf {
                    tip: head.clone(),
                    from: base.clone(),
                    staged: None,
                },
            };
            let network = state.network_lock(&wt).await.lock();
            let held = network.lock().await;
            let tree = state.working_tree_lock(&wt).await.lock();
            let join = worktree_squash(&state, &wt, Some("linked-b"), "s1", &base, &one, unnoted);
            let meanwhile = async {
                while tree.try_lock().is_ok() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                std::fs::write(Path::new(&wt).join("mine"), "x\n").unwrap();
                run(&wt, &["add", "mine"]).await;
                if makes_commit {
                    run(&wt, &["commit", "-qm", "by hand"]).await;
                }
                let now = head_in(&wt).await;
                drop(held);
                now
            };
            let both = async { tokio::join!(join, meanwhile) };
            let both = tokio::time::timeout(TEST_GIT_HANG_GUARD, both).await;
            let (joined, now) = both.expect("the join ends once it may");
            let Err(AppError::AgentSession { code, .. }) = joined else {
                panic!("{joined:?}");
            };
            assert_eq!(code, AgentSessionRefusal::ChangedSince);
            assert_eq!(head_in(&wt).await, now);
            assert_eq!(joining(&wt).await, [None, None]);
            let left = if makes_commit { "" } else { "A  mine\n" };
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, left);
        }
    }

    /// Without them a join that dies right after its reset would be lost.
    #[tokio::test]
    async fn a_join_notes_the_old_tip_before_the_branch_moves() {
        let (dir, repo, wt, [base, head]) = two_turns("join-refs").await;
        let heard = dir.path().join("heard");
        let spelled = heard.to_string_lossy().replace('\\', "/");
        let hook = pre_commit(&repo, "").with_file_name("reference-transaction");
        let body = format!(
            "#!/bin/sh\n[ \"$1\" = committed ] || exit 0\n\
             while read -r _ new name; do\n\
             tip=$(git rev-parse --verify --quiet {JOINING} || echo none)\n\
             echo \"$name $new $tip\" >> '{spelled}'\n\
             done\n"
        );
        crate::test_exec::write_executable(&hook, &body);
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        let Squashed::Made(made) = join.await.unwrap() else {
            panic!("nothing was joined");
        };
        let heard = std::fs::read_to_string(heard).unwrap();
        let of_branch = heard.lines().filter(|l| l.starts_with("refs/heads/"));
        let moves: Vec<&str> = of_branch.collect();
        let expected = [&base, &made].map(|to| format!("refs/heads/linked-b {to} {head}"));
        assert_eq!(moves, expected);
        assert!(!heard.contains("refs/gitdesktop/"), "{heard}");
    }

    #[tokio::test]
    async fn the_commits_are_looked_at_again_inside_the_joins_hold() {
        let (_dir, _repo, wt, [base, head]) = two_turns("join-again").await;
        let at = SessionAt {
            repo_path: &wt,
            path: &wt,
            folder: Some(&wt),
            branch: "linked-b",
            base: &base,
            session: "s1",
        };
        assert!(join_facts(&at).await.can_join);
        let state = AppState::default();
        let domain = state.working_tree_lock(&wt).await;
        let held = acquire_repo_lock_unbounded(&domain, "a test").await;
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        let shared = async {
            // Long enough for a look that didn't wait for the lock.
            tokio::time::sleep(Duration::from_secs(2)).await;
            run(&wt, &["branch", "somebodys"]).await;
            drop(held);
        };
        let (refused, ()) = tokio::join!(join, shared);
        assert_eq!(head_in(&wt).await, head);
        assert_eq!(
            refused.unwrap_err().to_string(),
            "These commits stay as they are, since some of them are on a remote already or came from another branch."
        );
        assert_eq!(joining(&wt).await, [None, None]);
    }

    #[tokio::test]
    async fn one_commit_is_made_anew_only_for_other_words_or_more_files() {
        let (_dir, _repo, wt, [_, base]) = two_turns("join-one").await;
        std::fs::write(Path::new(&wt).join("three"), "x\n").unwrap();
        run(&wt, &["add", "-A"]).await;
        run(&wt, &["commit", "-qm", "three"]).await;
        run(&wt, &["branch", "below", &base]).await;
        let state = AppState::default();
        let join = |message: &'static str| {
            squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, message, unnoted)
        };
        let before = head_in(&wt).await;
        let reworded = join("all\n\nmore").await.unwrap();
        let tip = head_in(&wt).await;
        assert_ne!(tip, before);
        assert_eq!(reworded, Squashed::Made(tip.clone()));
        let log = ["log", "-1", "--format=%B%P"];
        let expected = format!("all\n\nmore\n{base}\n");
        assert_eq!(run(&wt, &log).await, expected);

        let moves = run(&wt, &["reflog", "linked-b"]).await;
        assert_eq!(
            join("all\n\nmore").await.unwrap(),
            Squashed::Same(tip.clone())
        );
        assert_eq!(run(&wt, &["reflog", "linked-b"]).await, moves);

        std::fs::write(Path::new(&wt).join("mine"), "x\n").unwrap();
        run(&wt, &["add", "mine"]).await;
        let with_more = join("all\n\nmore").await.unwrap();
        assert_eq!(run(&wt, &["show", "HEAD:mine"]).await, "x\n");
        assert_eq!(with_more, Squashed::Made(head_in(&wt).await));
        assert_eq!(run(&wt, &log).await, expected);
    }

    #[tokio::test]
    async fn the_users_words_stay_whatever_their_config_strips() {
        let (_dir, repo, wt, [base, _]) = two_turns("join-words").await;
        run(&repo, &["config", "commit.cleanup", "strip"]).await;
        let description = "# Why\r\n\r\n\r\nit matters  \r\n#12 too\r\n";
        let message = crate::git::branches::cleaned_message("#7: all ", description).unwrap();
        let state = AppState::default();
        let join = || {
            squash_as_it_is(
                &state,
                &wt,
                Some("linked-b"),
                "s1",
                &base,
                &message,
                unnoted,
            )
        };
        let made = join().await.unwrap();
        let text = run(&wt, &["log", "-1", "--format=%B"]).await;
        assert_eq!(text, "#7: all\n\n# Why\n\nit matters\n#12 too\n\n");
        let Squashed::Made(made) = made else {
            panic!("nothing was joined");
        };
        assert_eq!(join().await.unwrap(), Squashed::Same(made));
    }

    /// The commit is there then, and nobody else would say so.
    #[tokio::test]
    async fn a_join_that_couldnt_be_noted_is_found_landed() {
        let (_dir, _repo, wt, [base, head]) = two_turns("join-unnoted").await;
        let state = AppState::default();
        let heard = std::sync::Mutex::new(String::new());
        let failing = |made: String| {
            *heard.lock().unwrap() = made;
            async { Err(AppError::Command("no log".into())) }
        };
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", failing);
        assert_eq!(join.await.unwrap_err().to_string(), "no log");
        let made = head_in(&wt).await;
        assert_eq!(*heard.lock().unwrap(), made);
        let undo = |logged: String| {
            let (state, wt) = (&state, &wt);
            async move { undo_cut_off_squash(state, wt, "linked-b", "s1", &logged, "keep it").await }
        };
        for _ in 0..2 {
            let found = undo(head.clone()).await.unwrap();
            assert_eq!(found, CutOff::Landed(made.clone()));
            assert_eq!(joining(&wt).await, [Some(head.clone()), Some(base.clone())]);
        }
        assert_eq!(undo(made.clone()).await.unwrap(), CutOff::Nothing);
        assert_eq!(joining(&wt).await, [None, None]);
        assert_eq!(head_in(&wt).await, made);
    }

    /// Everything but a branch at the commit the join starts from leaves the branch alone.
    #[tokio::test]
    async fn an_undo_moves_no_branch_that_no_join_left() {
        let (_dir, _repo, wt, [base, head]) = two_turns("undo-nothing").await;
        let state = AppState::default();
        let mark = |name: &'static str, to: String| {
            let wt = wt.clone();
            async move { run(&wt, &["update-ref", &format!("{JOINING}{name}"), &to]).await }
        };
        let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &head, "try again");
        for (case, refs) in [
            ("no refs", [false, false]),
            ("before the reset", [true, true]),
            ("the tip alone", [true, false]),
            ("the start alone", [false, true]),
            ("a commit since", [true, true]),
        ] {
            if refs[0] {
                mark("", head.clone()).await;
            }
            if refs[1] {
                mark("-from", base.clone()).await;
            }
            if case == "a commit since" {
                run(&wt, &["commit", "-q", "--allow-empty", "-m", "since"]).await;
            } else if case != "before the reset" {
                run(&wt, &["reset", "-q", "--soft", &base]).await;
            }
            let before = head_in(&wt).await;
            assert_eq!(undo().await.unwrap(), CutOff::Nothing, "{case}");
            assert_eq!(head_in(&wt).await, before, "{case}");
            assert_eq!(joining(&wt).await, [None, None], "{case}");
            run(&wt, &["reset", "-q", "--soft", &head]).await;
        }

        mark("", head.clone()).await;
        mark("-from", base.clone()).await;
        run(&wt, &["checkout", "-q", "-b", "other", &base]).await;
        let refused = undo().await.unwrap_err().to_string();
        assert!(refused.contains("is on the branch other"), "{refused}");
        assert!(refused.ends_with(", then try again."), "{refused}");
        assert_eq!(head_in(&wt).await, base);
        let noted = [Some(head.clone()), Some(base)];
        assert_eq!(joining(&wt).await, noted);

        // Only they still lead to the work once the branch is gone.
        run(&wt, &["checkout", "-q", "linked-b"]).await;
        run(&wt, &["update-ref", "-d", "refs/heads/linked-b"]).await;
        assert!(undo().await.is_err());
        assert_eq!(joining(&wt).await, noted);
    }

    /// A join cut off after its reset, whose folder was made anew after that: the worktree, the
    /// branch's old tip and the commit the join starts from.
    async fn made_anew(state: &AppState) -> (tempfile::TempDir, String, String, String) {
        let (dir, repo, wt, [base, _]) = two_turns("undo-anew").await;
        std::fs::write(Path::new(&wt).join("a.txt"), "turn\n").unwrap();
        run(&wt, &["commit", "-qam", "three"]).await;
        let tip = head_in(&wt).await;
        let join = squash_as_it_is(state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        delete_when_free(&wt).await;
        run(&repo, &["worktree", "prune"]).await;
        run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;
        assert!(!Path::new(&wt).join("one").exists());
        (dir, wt, tip, base)
    }

    /// Nothing says there that the session's files are missing, not deleted.
    #[tokio::test]
    async fn an_undo_brings_the_files_of_a_folder_made_anew() {
        let state = AppState::default();
        let (_dir, wt, tip, _) = made_anew(&state).await;
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
        assert_eq!(head_in(&wt).await, tip);
        for (name, text) in [("one", "x\n"), ("two", "x\n"), ("a.txt", "turn\n")] {
            let read = std::fs::read_to_string(Path::new(&wt).join(name)).unwrap();
            assert_eq!(read, text, "{name}");
        }
        assert_eq!(joining(&wt).await, [None, None]);
    }

    #[tokio::test]
    async fn an_undo_writes_over_no_edit_in_a_folder_made_anew() {
        let state = AppState::default();
        let (_dir, wt, tip, base) = made_anew(&state).await;
        std::fs::write(Path::new(&wt).join("a.txt"), "mine\n").unwrap();
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it").await;
        assert!(undone.is_err());
        assert_eq!(head_in(&wt).await, base);
        assert_eq!(joining(&wt).await, [Some(tip), Some(base)]);
        let read = std::fs::read_to_string(Path::new(&wt).join("a.txt")).unwrap();
        assert_eq!(read, "mine\n");
    }

    /// Somebody took everything off the index, or a git that moved the files died: the files are
    /// the session's, and nothing says so.
    #[tokio::test]
    async fn an_undo_leaves_files_that_are_the_sessions_already() {
        let (dir, repo, wt, [base, _]) = two_turns("undo-unstaged").await;
        run(&wt, &["rm", "-q", "a.txt"]).await;
        run(&wt, &["commit", "-qm", "three"]).await;
        let tip = head_in(&wt).await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        run(&wt, &["reset", "-q"]).await;
        let at = |name: &str| Path::new(&wt).join(name);
        let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
        let noted = [Some(tip.clone()), Some(base.clone())];
        for case in ["an edit", "a missing file", "a file that is back"] {
            let (name, text) = match case {
                "an edit" => ("one", "mine\n"),
                "a missing file" => ("one", ""),
                _ => ("a.txt", "mine\n"),
            };
            match text {
                "" => std::fs::remove_file(at(name)).unwrap(),
                text => std::fs::write(at(name), text).unwrap(),
            }
            let refused = undo().await.unwrap_err().to_string();
            let over = match name {
                "one" => "would be overwritten by merge",
                _ => "Entry 'a.txt' not uptodate. Cannot merge.",
            };
            assert!(refused.contains(over), "{case}: {refused}");
            assert_eq!(head_in(&wt).await, base, "{case}");
            assert_eq!(joining(&wt).await, noted, "{case}");
            assert!(is_staged(&wt, &base).await.unwrap(), "{case}");
            match name {
                "one" => std::fs::write(at(name), "x\n").unwrap(),
                _ => std::fs::remove_file(at(name)).unwrap(),
            }
        }

        // Git reads these line ends as the ones it has.
        run(&wt, &["config", "core.autocrlf", "true"]).await;
        std::fs::write(at("one"), "x\r\n").unwrap();
        std::fs::write(at("new"), "mine\n").unwrap();
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, tip);
        assert_eq!(joining(&wt).await, [None, None]);
        let status = ["status", "--porcelain"];
        assert_eq!(run(&wt, &status).await, "?? new\n");
        assert_eq!(std::fs::read_to_string(at("one")).unwrap(), "x\r\n");
    }

    /// Anything staged on top hides neither a folder made anew nor an emptied index.
    #[tokio::test]
    async fn an_undo_brings_the_files_back_beside_what_was_staged_since() {
        for is_anew in [true, false] {
            for (name, now, left) in [
                ("mine", Some("mine\n"), "A  mine\n"),
                ("mine", Some("edited\n"), "AM mine\n"),
                ("mine", None, "AD mine\n"),
                ("a.txt", Some("mine\n"), "M  a.txt\n"),
                ("a.txt", Some("edited\n"), "MM a.txt\n"),
                ("a.txt", None, "MD a.txt\n"),
            ] {
                let case = format!("{is_anew} {name} {now:?}");
                let (dir, repo, wt, [base, tip]) = two_turns("undo-beside").await;
                let state = AppState::default();
                let branch = Some("linked-b");
                let join = squash_as_it_is(&state, &wt, branch, "s1", &base, "all", unnoted);
                cut_off(&dir, &repo, join).await;
                if is_anew {
                    delete_when_free(&wt).await;
                    run(&repo, &["worktree", "prune"]).await;
                    run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;
                } else {
                    run(&wt, &["reset", "-q"]).await;
                }
                let file = Path::new(&wt).join(name);
                std::fs::write(&file, "mine\n").unwrap();
                run(&wt, &["add", name]).await;
                match now {
                    Some(text) => std::fs::write(&file, text).unwrap(),
                    None => std::fs::remove_file(&file).unwrap(),
                }

                let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
                assert_eq!(undone.await.unwrap(), CutOff::PutBack, "{case}");
                assert_eq!(head_in(&wt).await, tip, "{case}");
                assert_eq!(joining(&wt).await, [None, None], "{case}");
                assert_eq!(run(&wt, &["status", "--porcelain"]).await, left, "{case}");
                let staged = run(&wt, &["show", &format!(":{name}")]).await;
                assert_eq!(staged, "mine\n", "{case}");
                let has_all = || {
                    for (file, text) in [("one", Some("x\n")), ("two", Some("x\n")), (name, now)] {
                        let read = std::fs::read_to_string(Path::new(&wt).join(file)).ok();
                        assert_eq!(read.as_deref(), text, "{case}: {file}");
                    }
                };
                has_all();
                if now.is_none() {
                    continue;
                }

                // As the next turn does, and then a join.
                run(&wt, &["add", "-A"]).await;
                run(&wt, &["commit", "-qm", "three"]).await;
                let join = squash_as_it_is(&state, &wt, branch, "s1", &base, "all", unnoted);
                assert!(matches!(join.await.unwrap(), Squashed::Made(_)), "{case}");
                has_all();
                let taken = ["show", "--format=", "--name-only", "HEAD"];
                let mut expected = [name, "one", "two"];
                expected.sort_unstable();
                let taken = run(&wt, &taken).await;
                assert_eq!(taken.lines().collect::<Vec<_>>(), expected, "{case}");
                assert_eq!(run(&wt, &["status", "--porcelain"]).await, "", "{case}");
            }
        }
    }

    /// Only the branch is left to move then, as after an end of the app right there.
    #[tokio::test]
    async fn an_undo_that_moved_only_the_files_is_finished_by_the_next() {
        let state = AppState::default();
        let (_dir, wt, tip, base) = made_anew(&state).await;
        let at = |name: &str| Path::new(&wt).join(name);
        std::fs::write(at("mine"), "mine\n").unwrap();
        run(&wt, &["add", "mine"]).await;
        std::fs::write(at("mine"), "edited\n").unwrap();
        let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
        let common = git_common_dir(&wt).await.unwrap();
        let lock = Path::new(&common).join("refs/heads/linked-b.lock");
        std::fs::write(&lock, "").unwrap();
        assert!(undo().await.is_err());
        assert_eq!(head_in(&wt).await, base);
        assert_eq!(joining(&wt).await, [Some(tip.clone()), Some(base)]);
        let brought = || {
            for (name, text) in [("one", "x\n"), ("a.txt", "turn\n"), ("mine", "edited\n")] {
                let read = std::fs::read_to_string(at(name)).unwrap();
                assert_eq!(read, text, "{name}");
            }
        };
        brought();

        std::fs::remove_file(lock).unwrap();
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, tip);
        assert_eq!(joining(&wt).await, [None, None]);
        brought();
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "AM mine\n");
        assert_eq!(run(&wt, &["show", ":mine"]).await, "mine\n");
    }

    /// Git would delete it, and what is staged of it.
    #[tokio::test]
    async fn an_undo_deletes_no_staged_file_in_the_place_of_a_sessions() {
        let state = AppState::default();
        let (add, only_named) = (&["add"][..], &["add", "-N"][..]);
        for (mine, theirs, how, text) in [
            ("s", "s/t", add, "mine\n"),
            ("x/new", "x", add, "mine\n"),
            ("S", "s/t", add, "mine\n"),
            ("ONE", "one", add, "mine\n"),
            ("X/new", "x", add, "edited\n"),
            ("X/new", "x", only_named, "mine\n"),
        ] {
            let case = format!("{how:?} {mine} beside {theirs}, now {text:?}");
            let (dir, repo) = setup_repo("undo-in-the-way").await;
            let wt = add_linked(&dir, &repo).await;
            let base = head_in(&wt).await;
            let at = |name: &str| Path::new(&wt).join(name);
            let puts = |name: &str, text: &str| {
                std::fs::create_dir_all(at(name).parent().unwrap()).unwrap();
                std::fs::write(at(name), text).unwrap();
            };
            puts(theirs, "x\n");
            run(&wt, &["add", "-A"]).await;
            run(&wt, &["commit", "-qm", "one"]).await;
            let tip = head_in(&wt).await;
            let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
            cut_off(&dir, &repo, join).await;
            delete_when_free(&wt).await;
            run(&repo, &["worktree", "prune"]).await;
            run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;

            puts(mine, "mine\n");
            run(&wt, &[how, &[mine]].concat()).await;
            puts(mine, text);
            let status = run(&wt, &["status", "--porcelain"]).await;
            let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
            let in_other_letters = mine.chars().any(char::is_uppercase);
            if in_other_letters && !repo_ignorecase(&wt).await {
                assert_eq!(undo().await.unwrap(), CutOff::PutBack, "{case}");
                assert_eq!(std::fs::read_to_string(at(mine)).unwrap(), text, "{case}");
                assert_eq!(
                    std::fs::read_to_string(at(theirs)).unwrap(),
                    "x\n",
                    "{case}"
                );
                continue;
            }
            let says = format!("{mine} in this session's folder is in the way of files from its last commit. Unstage it and move it out of the folder, then keep it.");
            let noted = [Some(tip.clone()), Some(base.clone())];
            assert_eq!(undo().await.unwrap_err().to_string(), says, "{case}");
            assert_eq!(std::fs::read_to_string(at(mine)).unwrap(), text, "{case}");
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, status, "{case}");
            assert_eq!(head_in(&wt).await, base, "{case}");
            assert_eq!(joining(&wt).await, noted, "{case}");

            // Out of the folder alone: what is staged would still go, or keep the session's file away.
            let out = dir.path().join("out");
            std::fs::rename(at(mine), &out).unwrap();
            assert_eq!(undo().await.unwrap_err().to_string(), says, "{case}");
            assert_eq!(joining(&wt).await, noted, "{case}");

            run(&wt, &["reset", "-q", "--", mine]).await;
            assert_eq!(undo().await.unwrap(), CutOff::PutBack, "{case}");
            assert_eq!(head_in(&wt).await, tip, "{case}");
            assert_eq!(joining(&wt).await, [None, None], "{case}");
            assert_eq!(
                std::fs::read_to_string(at(theirs)).unwrap(),
                "x\n",
                "{case}"
            );
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, "", "{case}");
            assert_eq!(std::fs::read_to_string(out).unwrap(), text, "{case}");
        }
    }

    /// A file of the session's own can stay where it is.
    #[tokio::test]
    async fn an_undo_asks_to_move_a_file_out_only_beside_somebody_elses() {
        let (_dir, _repo, wt, [_, head]) = two_turns("undo-entries").await;
        std::fs::write(Path::new(&wt).join("new"), "x\n").unwrap();
        run(&wt, &["add", "-N", "new"]).await;
        for (changed, steps) in [
            (&["new"][..], "Unstage it, then keep it."),
            (
                &["new/file"],
                "Unstage it and move it out of the folder, then keep it.",
            ),
        ] {
            let changed = changed.iter().map(|name| name.to_string()).collect();
            let refused = refuse_staged_in_the_way(&wt, &head, &changed, "keep it").await;
            let refused = refused.unwrap_err().to_string();
            assert!(refused.ends_with(steps), "{refused}");
        }
        std::fs::write(Path::new(&wt).join("s"), "x\n").unwrap();
        run(&wt, &["add", "s"]).await;
        let both = ["new", "s/t"].map(String::from).into();
        let refused = refuse_staged_in_the_way(&wt, &head, &both, "keep it").await;
        assert_eq!(
            refused.unwrap_err().to_string(),
            "new, s in this session's folder are in the way of files from its last commit. Unstage them and move them out of the folder, then keep it."
        );
    }

    /// Git goes on over no such entry, whatever is in the folder, and says nothing of a way out.
    #[tokio::test]
    async fn an_undo_says_what_to_do_about_an_entry_without_a_file() {
        let state = AppState::default();
        for is_anew in [true, false] {
            let (dir, repo, wt, [base, _]) = two_turns("undo-entry").await;
            std::fs::write(Path::new(&wt).join("a.txt"), "turn\n").unwrap();
            run(&wt, &["commit", "-qam", "three"]).await;
            let tip = head_in(&wt).await;
            let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
            cut_off(&dir, &repo, join).await;
            let one = Path::new(&wt).join("one");
            let (says, names) = if is_anew {
                delete_when_free(&wt).await;
                run(&repo, &["worktree", "prune"]).await;
                run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;
                std::fs::write(&one, "mine\n").unwrap();
                run(&wt, &["add", "-N", "one"]).await;
                ("one in this session's folder is in the way of files from its last commit. Unstage it, then keep it.", &["one"][..])
            } else {
                run(&wt, &["reset", "-q", "-N"]).await;
                ("one, two in this session's folder are in the way of files from its last commit. Unstage them, then keep it.", &["one", "two"][..])
            };
            let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
            assert_eq!(undo().await.unwrap_err().to_string(), says);
            assert_eq!(head_in(&wt).await, base, "{is_anew}");
            let noted = [Some(tip.clone()), Some(base.clone())];
            assert_eq!(joining(&wt).await, noted, "{is_anew}");

            run(&wt, &[&["reset", "-q", "--"], names].concat()).await;
            if is_anew {
                // Git names this one itself.
                let refused = undo().await.unwrap_err().to_string();
                let over = "Untracked working tree file 'one' would be overwritten by merge";
                assert!(refused.contains(over), "{refused}");
                assert_eq!(std::fs::read_to_string(&one).unwrap(), "mine\n");
                std::fs::rename(&one, dir.path().join("out")).unwrap();
            }
            assert_eq!(undo().await.unwrap(), CutOff::PutBack, "{is_anew}");
            assert_eq!(head_in(&wt).await, tip, "{is_anew}");
            assert_eq!(std::fs::read_to_string(&one).unwrap(), "x\n");
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, "", "{is_anew}");
        }
    }

    /// The filter does what a terminal can do while git writes the files.
    #[tokio::test]
    async fn an_undo_moves_no_branch_that_the_folder_was_switched_to_meanwhile() {
        let state = AppState::default();
        let (_dir, wt, tip, base) = made_anew(&state).await;
        run(&wt, &["branch", "other", &base]).await;
        let info = Path::new(&git_common_dir(&wt).await.unwrap()).join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "one filter=switches\n").unwrap();
        let switches = "git symbolic-ref HEAD refs/heads/other && cat";
        run(&wt, &["config", "filter.switches.smudge", switches]).await;
        let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
        assert_eq!(
            undo().await.unwrap_err().to_string(),
            "This session's folder is on the branch other, not on linked-b. Switch it back, then keep it."
        );
        let at = async |name: &str| run(&wt, &["rev-parse", name]).await.trim().to_string();
        for name in ["refs/heads/other", "refs/heads/linked-b"] {
            assert_eq!(at(name).await, base, "{name}");
        }
        assert_eq!(joining(&wt).await, [Some(tip.clone()), Some(base)]);

        run(&wt, &["switch", "-q", "linked-b"]).await;
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);
        assert_eq!(at("refs/heads/linked-b").await, tip);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
    }

    #[test]
    fn a_name_stands_in_the_place_of_one_above_or_below_it() {
        let set = |names: &[&str]| -> HashSet<String> {
            names.iter().map(|name| name.to_string()).collect()
        };
        let changed = set(&["a/b/c", "x", "Both"]);
        let staged = set(&[
            "a", "a/b", "a/b/d", "a/bc", "ab", "x/y/z", "x.y", "X/q", "A/B", "both", "Both",
        ]);
        let found = |folds_case| in_the_place_of(&staged, &changed, folds_case);
        assert_eq!(found(false), ["Both", "a", "a/b", "x/y/z"]);
        let folded = ["A/B", "Both", "X/q", "a", "a/b", "both", "x/y/z"];
        assert_eq!(found(true), folded);
        assert_eq!(
            staged_in_the_way(&found(false)[1..3], false, "try again"),
            "a, a/b in this session's folder are in the way of files from its last commit. Unstage them and move them out of the folder, then try again."
        );
    }

    /// What the user took off the index of a join that was stays off it.
    #[tokio::test]
    async fn an_undo_stages_nothing_again_where_a_part_still_is() {
        let (dir, repo, wt, [base, tip]) = two_turns("undo-partly").await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        run(&wt, &["reset", "-q", "--", "one"]).await;
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, tip);
        let status = run(&wt, &["status", "--porcelain"]).await;
        assert_eq!(status, "D  one\n?? one\n");
    }

    const HIDDEN: &str = "secret.txt";

    /// A join that was cut off, of a commit that has a file which git ignores.
    async fn ignored_half_way(marker: &str) -> (tempfile::TempDir, String, String, [String; 2]) {
        let (dir, repo, wt, [base, _]) = two_turns(marker).await;
        let info = Path::new(&repo).join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("exclude"), format!("{HIDDEN}\n")).unwrap();
        std::fs::write(Path::new(&wt).join(HIDDEN), "turn\n").unwrap();
        run(&wt, &["add", "-f", HIDDEN]).await;
        run(&wt, &["commit", "-qm", "three"]).await;
        let tip = head_in(&wt).await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        (dir, repo, wt, [base, tip])
    }

    const OVER_HIDDEN: &str = "Git ignores secret.txt in this session's folder, and its last commit has another version. Move yours out of the folder, then keep it.";

    /// Git writes over such a file without a word.
    #[tokio::test]
    async fn an_undo_writes_over_no_file_that_git_ignores() {
        let state = AppState::default();
        for is_anew in [true, false] {
            let (_dir, repo, wt, [base, tip]) = ignored_half_way("undo-ignored").await;
            if is_anew {
                delete_when_free(&wt).await;
                run(&repo, &["worktree", "prune"]).await;
                run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;
            } else {
                run(&wt, &["reset", "-q"]).await;
            }
            let at = |name: &str| Path::new(&wt).join(name);
            let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
            std::fs::write(at(HIDDEN), "mine\n").unwrap();
            assert_eq!(undo().await.unwrap_err().to_string(), OVER_HIDDEN);
            let read = || std::fs::read_to_string(at(HIDDEN)).unwrap();
            assert_eq!(read(), "mine\n", "{is_anew}");
            assert_eq!(head_in(&wt).await, base);
            assert_eq!(joining(&wt).await, [Some(tip.clone()), Some(base.clone())]);
            assert!(is_staged(&wt, &base).await.unwrap());

            // The commit's own version is in nobody's way, and the rest is for git to say.
            std::fs::write(at(HIDDEN), "turn\n").unwrap();
            std::fs::write(at("one"), "mine\n").unwrap();
            let refused = undo().await.unwrap_err().to_string();
            let over = "Untracked working tree file 'one' would be overwritten by merge";
            assert!(refused.contains(over), "{is_anew}: {refused}");
            match is_anew {
                true => std::fs::remove_file(at("one")).unwrap(),
                false => std::fs::write(at("one"), "x\n").unwrap(),
            }
            assert_eq!(undo().await.unwrap(), CutOff::PutBack, "{is_anew}");
            assert_eq!(head_in(&wt).await, tip);
            assert_eq!(read(), "turn\n");
            assert_eq!(std::fs::read_to_string(at("two")).unwrap(), "x\n");
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
        }
    }

    /// The commit's own version comes in its place.
    #[tokio::test]
    async fn an_undo_goes_on_once_the_ignored_file_is_out_of_the_way() {
        let (_dir, repo, wt, [_, tip]) = ignored_half_way("undo-moved-out").await;
        delete_when_free(&wt).await;
        run(&repo, &["worktree", "prune"]).await;
        run(&repo, &["worktree", "add", "-q", &wt, "linked-b"]).await;
        let (state, mine) = (AppState::default(), Path::new(&wt).join(HIDDEN));
        let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
        std::fs::write(&mine, "mine\n").unwrap();
        assert!(undo().await.is_err());
        std::fs::remove_file(&mine).unwrap();
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);
        assert_eq!(std::fs::read_to_string(&mine).unwrap(), "turn\n");
        assert_eq!(head_in(&wt).await, tip);
    }

    /// The file isn't in the folder, whatever is behind the link.
    #[tokio::test]
    async fn an_undo_looks_for_no_file_behind_a_link() {
        let (dir, repo, wt, _) = two_turns("undo-link").await;
        let at = |name: &str| Path::new(&wt).join(name);
        std::fs::create_dir(at("docs")).unwrap();
        std::fs::write(at("docs/f"), "x\n").unwrap();
        run(&wt, &["add", "-A"]).await;
        run(&wt, &["commit", "-qm", "three"]).await;
        let base = head_in(&wt).await;
        run(&wt, &["rm", "-qr", "docs"]).await;
        run(&wt, &["commit", "-qm", "four"]).await;
        let tip = head_in(&wt).await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        run(&wt, &["reset", "-q"]).await;
        let outside = dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("f"), "theirs\n").unwrap();
        crate::git::init_folder::test_support::link(&at("docs"), &outside);
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, tip);
        assert_eq!(joining(&wt).await, [None, None]);
        assert!(at("docs").symlink_metadata().unwrap().is_symlink());
        let read = std::fs::read_to_string(outside.join("f")).unwrap();
        assert_eq!(read, "theirs\n");
    }

    /// Git refuses over the one that became a folder, which has everything.
    #[tokio::test]
    async fn an_undo_goes_on_where_a_file_and_a_folder_changed_places() {
        let state = AppState::default();
        for [before, after] in [["x", "x/y"], ["x/y", "x"]] {
            let (dir, repo, wt, _) = two_turns("undo-places").await;
            let puts = async |gone: &str, name: &str| {
                let top = Path::new(&wt);
                let _ = std::fs::remove_file(top.join(gone));
                let _ = std::fs::remove_dir(top.join("x"));
                std::fs::create_dir_all(top.join(name).parent().unwrap()).unwrap();
                std::fs::write(top.join(name), format!("{name}\n")).unwrap();
                run(&wt, &["add", "-A"]).await;
                run(&wt, &["commit", "-qm", name]).await;
                head_in(&wt).await
            };
            let base = puts("none", before).await;
            let tip = puts(before, after).await;
            let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
            cut_off(&dir, &repo, join).await;
            run(&wt, &["reset", "-q"]).await;
            let at = Path::new(&wt).join(after);
            let undo = || undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it");
            std::fs::write(&at, "mine\n").unwrap();
            assert!(undo().await.is_err(), "{after}");
            assert_eq!(std::fs::read_to_string(&at).unwrap(), "mine\n");
            assert_eq!(head_in(&wt).await, base);
            std::fs::write(&at, format!("{after}\n")).unwrap();
            assert_eq!(undo().await.unwrap(), CutOff::PutBack, "{after}");
            assert_eq!(head_in(&wt).await, tip);
            assert_eq!(joining(&wt).await, [None, None]);
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
        }
    }

    /// Else what the user hid there shows, and the next turn commits it.
    #[tokio::test]
    async fn an_undo_keeps_what_the_user_hid_from_git() {
        let (dir, repo, wt, [_, base]) = two_turns("undo-hidden").await;
        // Git finds another file there than the one it goes from.
        std::fs::write(Path::new(&wt).join("one"), "turn\n").unwrap();
        run(&wt, &["commit", "-qam", "three"]).await;
        let tip = head_in(&wt).await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        run(&wt, &["reset", "-q"]).await;
        for hides in ["--skip-worktree", "--assume-unchanged"] {
            run(&wt, &["update-index", hides, "a.txt"]).await;
        }
        let hidden = ["ls-files", "-v", "a.txt"];
        let flags = run(&wt, &hidden).await;
        assert_eq!(flags, "s a.txt\n");
        std::fs::write(Path::new(&wt).join("a.txt"), "mine\n").unwrap();
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &tip, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, tip);
        assert_eq!(run(&wt, &hidden).await, flags);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
        let read = std::fs::read_to_string(Path::new(&wt).join("a.txt"));
        assert_eq!(read.unwrap(), "mine\n");
    }

    fn away<'a>(repo: &'a str, wt: &'a str, base: &'a str) -> SessionAt<'a> {
        SessionAt {
            repo_path: repo,
            path: wt,
            folder: None,
            branch: "linked-b",
            base,
            session: "s1",
        }
    }

    /// Where a session's folder can be while it has none to work in.
    #[tokio::test]
    async fn a_branch_is_put_back_without_a_folder() {
        for case in ["whole", "deleted", "deleted and pruned"] {
            let (dir, repo, wt, [base, head]) = two_turns("undo-away").await;
            let state = AppState::default();
            let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
            cut_off(&dir, &repo, join).await;
            if case != "whole" {
                delete_when_free(&wt).await;
            }
            if case == "deleted and pruned" {
                run(&repo, &["worktree", "prune"]).await;
            }
            let at = away(&repo, &wt, &base);
            let undone = undo_cut_off_squash_without_folder(&state, &at, &head).await;
            assert_eq!(undone.unwrap(), CutOff::PutBack, "{case}");
            assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), head);
            assert_eq!(joining(&repo).await, [None, None], "{case}");
            if case == "whole" {
                // Its index has the files of the old tip.
                assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
            }
        }
    }

    /// Whoever comes next tries again, so nothing that leads to the commits may go.
    #[tokio::test]
    async fn a_branch_that_cant_be_put_back_keeps_what_leads_to_its_commits() {
        let (dir, repo, wt, [base, head]) = two_turns("undo-elsewhere").await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        let moved = format!("{wt}-moved");
        run(&repo, &["worktree", "move", &wt, &moved]).await;
        let at = away(&repo, &wt, &base);
        let undo = || undo_cut_off_squash_without_folder(&state, &at, &head);
        let noted = [Some(head.clone()), Some(base.clone())];
        assert_eq!(undo().await.unwrap(), CutOff::Left);
        let open = open_elsewhere(&at).await.unwrap().unwrap();
        assert_eq!(canonical_wt_path(&open.path), canonical_wt_path(&moved));
        assert!(!open.is_main && !open.is_busy);

        run(&repo, &["worktree", "remove", "--force", &moved]).await;
        assert_eq!(open_elsewhere(&at).await.unwrap(), None);
        let lock = Path::new(&repo).join(".git/refs/heads/linked-b.lock");
        std::fs::write(&lock, "").unwrap();
        assert!(undo().await.is_err());
        std::fs::remove_file(lock).unwrap();
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), base);
        assert_eq!(joining(&repo).await, noted);
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);

        run(&repo, &["update-ref", JOINING, &head]).await;
        let from = format!("{JOINING}-from");
        run(&repo, &["update-ref", &from, &base]).await;
        run(&repo, &["branch", "-D", "linked-b"]).await;
        assert_eq!(undo().await.unwrap(), CutOff::Left);
        assert_eq!(joining(&repo).await, noted, "nothing else leads to them");
    }

    /// Where the disk folds letter case such a folder's HEAD names another ref than the branch has.
    /// Elsewhere that is a branch of its own, and nobody has the session's.
    #[tokio::test]
    async fn a_branch_that_another_folder_has_under_another_spelling_isnt_moved() {
        use crate::git::branches::tests::is_aliased;
        let (dir, repo, wt, [base, head]) = two_turns("undo-spelling").await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        delete_when_free(&wt).await;
        let main = run(&repo, &["branch", "--show-current"]).await;
        let twin = "LINKED-B";
        let folds = is_aliased(&repo, twin).await;
        if !folds {
            run(&repo, &["branch", twin]).await;
        }
        run(&repo, &["switch", "-q", twin]).await;
        let at = away(&repo, &wt, &base);
        let undo = || undo_cut_off_squash_without_folder(&state, &at, &head);
        let has_it = undo().await.unwrap();
        let (left, tip, noted) = match folds {
            true => (
                CutOff::Left,
                &base,
                [Some(head.clone()), Some(base.clone())],
            ),
            false => (CutOff::PutBack, &head, [None, None]),
        };
        assert_eq!(has_it, left);
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), tip);
        assert_eq!(head_in(&repo).await, base);
        assert_eq!(run(&repo, &["status", "--porcelain"]).await, "");
        assert_eq!(joining(&repo).await, noted);
        let open = open_elsewhere(&at).await.unwrap();
        assert_eq!(open.map(|open| open.is_main), folds.then_some(true));

        run(&repo, &["switch", "-q", main.trim()]).await;
        let again = match folds {
            true => CutOff::PutBack,
            false => CutOff::Nothing,
        };
        assert_eq!(undo().await.unwrap(), again);
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), head);
    }

    #[tokio::test]
    async fn a_symbolic_ref_in_the_branchs_place_moves_no_other_branch() {
        let (dir, repo, wt, [base, head]) = two_turns("undo-symbolic").await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        delete_when_free(&wt).await;
        let branch = "refs/heads/linked-b";
        let main = run(&repo, &["symbolic-ref", "HEAD"]).await;
        run(&repo, &["symbolic-ref", branch, main.trim()]).await;
        let at = away(&repo, &wt, &base);
        let undone = undo_cut_off_squash_without_folder(&state, &at, &head).await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&repo).await, base);
        assert_eq!(run(&repo, &["status", "--porcelain"]).await, "");
        let listed = ["for-each-ref", "--format=%(objectname) %(symref)", branch];
        assert_eq!(run(&repo, &listed).await.trim(), head);
    }

    /// Git lists such a worktree without its branch, and ends the rebase only where that is still
    /// at the commit it began with.
    #[tokio::test]
    async fn a_branch_that_another_folder_rebases_isnt_moved() {
        let (dir, repo, wt, [base, head]) = two_turns("undo-rebased").await;
        let state = AppState::default();
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", unnoted);
        cut_off(&dir, &repo, join).await;
        let rebases = |admin: &str| {
            let stands = Path::new(&repo).join(".git/worktrees").join(admin);
            let stands = stands.join("rebase-merge");
            std::fs::create_dir(&stands).unwrap();
            std::fs::write(stands.join("head-name"), "refs/heads/linked-b\n").unwrap();
            stands
        };
        let own = run(&wt, &["rev-parse", "--git-dir"]).await;
        let own = Path::new(own.trim()).file_name().unwrap();
        rebases(own.to_str().unwrap());
        delete_when_free(&wt).await;
        let other = dir.path().join("other").to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "--detach", &other, "linked-b"];
        run(&repo, &add).await;
        let stands = rebases("other");
        let at = away(&repo, &wt, &base);
        let undo = || undo_cut_off_squash_without_folder(&state, &at, &head);
        assert_eq!(undo().await.unwrap(), CutOff::Left);
        let open = open_elsewhere(&at).await.unwrap().unwrap();
        assert_eq!(canonical_wt_path(&open.path), canonical_wt_path(&other));
        assert!(open.is_busy);
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), base);

        std::fs::remove_dir_all(stands).unwrap();
        // The rebase of a folder that is gone holds nothing.
        assert_eq!(undo().await.unwrap(), CutOff::PutBack);
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), head);
    }

    #[tokio::test]
    async fn a_join_that_landed_is_found_without_a_folder() {
        let (_dir, repo, wt, [base, head]) = two_turns("undo-landed").await;
        let state = AppState::default();
        let failing = |_| async { Err(AppError::Command("no log".into())) };
        let join = squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &base, "all", failing);
        assert!(join.await.is_err());
        let made = head_in(&wt).await;
        std::fs::remove_dir_all(&wt).unwrap();
        let at = away(&repo, &wt, &base);
        let undone = undo_cut_off_squash_without_folder(&state, &at, &head).await;
        assert_eq!(undone.unwrap(), CutOff::Landed(made.clone()));
        assert_eq!(joining(&repo).await, [Some(head), Some(base.clone())]);
        let undone = undo_cut_off_squash_without_folder(&state, &at, &made).await;
        assert_eq!(undone.unwrap(), CutOff::Nothing);
        assert_eq!(joining(&repo).await, [None, None]);
        assert_eq!(run(&repo, &["rev-parse", "linked-b"]).await.trim(), made);
    }

    #[tokio::test]
    async fn a_sessions_branch_carries_its_mark_from_the_start() {
        let (base, repo) = setup_repo("session-mark").await;
        let state = AppState::default();
        let root = base.path().join("worktrees");
        let made = create_session_worktree(&state, &root, &repo, None, false);
        let made = made.await.unwrap();
        let key = format!("branch.{}.gitdesktopSession", made.branch);
        let mark = ["config", "--get", &key];
        assert_eq!(run(&repo, &mark).await.trim(), made.id);
        run(&repo, &["config", "--unset", &key]).await;
        std::fs::remove_dir_all(&made.path).unwrap();
        resume_session_worktree(&state, &repo, &made.path, &made.branch, "s9", false)
            .await
            .unwrap();
        assert_eq!(run(&repo, &mark).await.trim(), "s9");
    }

    #[tokio::test]
    async fn a_squash_makes_one_commit_or_leaves_the_branch() {
        let (_base, repo, wt, [from, head]) = two_turns("squash").await;
        let state = AppState::default();
        let hook = pre_commit(&repo, "echo 'not today'\nexit 1");
        let join = || squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &from, "all", unnoted);
        let error = join().await.unwrap_err();
        assert!(error.to_string().contains("not today"), "{error}");
        assert_eq!(run(&wt, &["rev-parse", "linked-b"]).await.trim(), head);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");

        std::fs::remove_file(hook).unwrap();
        assert_eq!(joining(&wt).await, [None, None]);
        let made = join().await.unwrap();
        let tip = run(&wt, &["rev-parse", "linked-b"]).await;
        assert_eq!(made, Squashed::Made(tip.trim().to_string()));
        let log = run(&wt, &["log", "--format=%s", &format!("{from}..HEAD")]).await;
        assert_eq!(log, "all\n");
        let again = squash_as_it_is(&state, &wt, None, "s1", tip.trim(), "all", unnoted).await;
        assert_eq!(
            again.unwrap_err().to_string(),
            "This session has no commits of its own to make one of."
        );
    }

    /// A squash whose commit timed out: done when that commit provably landed, else back at
    /// the turns, one that landed under another message included.
    #[tokio::test]
    async fn a_stopped_squash_is_done_only_when_its_commit_landed() {
        use crate::git::runner::{expire_before_spawn, expire_in_hook, GIT_RUN_EXPIRY};
        for case in ["landed", "reworded", "never ran"] {
            let (dir, repo, wt, [from, head]) = two_turns("squash-stopped").await;
            if case == "reworded" {
                let hook = Path::new(&repo).join(".git/hooks/prepare-commit-msg");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                crate::test_exec::write_executable(&hook, "#!/bin/sh\necho other > \"$1\"\n");
            }
            let (expiry, _hold) = if case == "never ran" {
                (expire_before_spawn(&["commit"]), None)
            } else {
                let (expiry, hold) = expire_in_hook(&wt, "post-commit", &["commit"]).await;
                (expiry, Some(hold))
            };
            let state = AppState::default();
            let (branch, message) = (Some("linked-b"), "all\n\nmore");
            let squash = squash_as_it_is(&state, &wt, branch, "s1", &from, message, unnoted);
            let result = GIT_RUN_EXPIRY.scope(expiry, squash).await;
            let tip = run(&wt, &["rev-parse", "linked-b"]).await;
            if case == "landed" {
                let made = Squashed::Made(tip.trim().to_string());
                assert_eq!(result.unwrap(), made);
                let past = format!("{from}..linked-b");
                assert_eq!(run(&wt, &["log", "--format=%s", &past]).await, "all\n");
            } else {
                assert!(
                    matches!(result, Err(AppError::Timeout(600))),
                    "{case}: {result:?}"
                );
                assert_eq!(tip.trim(), head, "{case}");
            }
            assert_eq!(run(&wt, &["status", "--porcelain"]).await, "", "{case}");
            crate::proc_tree::test_support::remove_when_free(dir);
        }
    }

    #[tokio::test]
    async fn a_squash_off_the_sessions_branch_changes_nothing() {
        let (_base, _repo, wt, [from, head]) = two_turns("squash-elsewhere").await;
        let state = AppState::default();
        run(&wt, &["checkout", "-q", "-b", "other"]).await;
        std::fs::write(Path::new(&wt).join("staged"), "x\n").unwrap();
        run(&wt, &["add", "-A"]).await;
        for place in ["the branch other", "no branch"] {
            if place == "no branch" {
                run(&wt, &["checkout", "-q", "--detach"]).await;
            }
            let index = run(&wt, &["ls-files", "-s"]).await;
            let branch = Some("linked-b");
            let squash = squash_as_it_is(&state, &wt, branch, "s1", &from, "all", unnoted);
            let error = squash.await.unwrap_err().to_string();
            assert!(
                error.contains(&format!("is on {place}, not on linked-b")),
                "{error}"
            );
            for tip in ["linked-b", "other", "HEAD"] {
                assert_eq!(run(&wt, &["rev-parse", tip]).await.trim(), head, "{tip}");
            }
            assert_eq!(run(&wt, &["ls-files", "-s"]).await, index);
        }
    }

    #[tokio::test]
    async fn a_squash_that_cant_go_back_says_how() {
        let (_base, repo, wt, [from, head]) = two_turns("squash-stuck").await;
        let state = AppState::default();
        // What a git that was killed as it wrote the branch leaves.
        let lock = Path::new(&repo).join(".git/refs/heads/linked-b.lock");
        let spelled = lock.to_string_lossy().replace('\\', "/");
        pre_commit(
            &repo,
            &format!("echo 'not today'\ntouch '{spelled}'\nexit 1"),
        );
        let join = || squash_as_it_is(&state, &wt, Some("linked-b"), "s1", &from, "all", unnoted);
        let error = join().await.unwrap_err();
        let error = error.to_string();
        let way = format!("git reset --soft {head}");
        for part in ["not today", "couldn't be put back either", &way, &wt] {
            assert!(error.contains(part), "{part}: {error}");
        }
        std::fs::remove_file(lock).unwrap();
        assert_eq!(joining(&wt).await, [Some(head.clone()), Some(from.clone())]);
        let undone = undo_cut_off_squash(&state, &wt, "linked-b", "s1", &head, "keep it").await;
        assert_eq!(undone.unwrap(), CutOff::PutBack);
        assert_eq!(head_in(&wt).await, head);
        assert_eq!(run(&wt, &["status", "--porcelain"]).await, "");
    }
}
