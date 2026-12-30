//! App-level stash → op → reapply compounds for pull, merge, rebase and switch, plus
//! the SHA-verified drop of the backup stash a conflicted reapply keeps.
//!
//! Each command acquires the repo's WORKING-TREE lock ONCE and uses only the
//! lock-free runners while holding it — `run_git_mutating` re-acquires the same
//! non-reentrant mutex and deadlocks (precedent: `git_stash_paths_core`). The stash
//! push and the operation therefore lose `run_git_mutating`'s one-shot index.lock
//! retry, the same trade-off that compound accepts. The put-back needs none: git's apply
//! writes a copy of the index, which no other program locks, and only [`write_index`], with a
//! retry of its own, writes the real one. The pull compound runs its transfer FIRST, under the
//! network domain alone (`git::pull_guard`), and takes the working tree only for the local
//! half — so staging stays available across a transfer. Its bare fall-through keeps the
//! older shape, taking the NETWORK lock inside the working-tree hold; that nesting
//! direction is the only one allowed (see `run_git_mutating`).
//!
//! Other worktrees and programs share the stash list, so from the push on our own entry goes
//! by its id, never by its place in the list.

use std::collections::BTreeSet;
use std::path::Path;

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::branches::{finish_tracking_setup, installed_git, validate_ref_name, TrackedBy};
use crate::git::compare::{PrivateIndex, INDEX_PINS};
use crate::git::content_merged::conflict_messages;
use crate::git::ignored_guard::{self, ignored_files_in_the_way};
use crate::git::junction_guard::{self, Ff, Writes};
use crate::git::ops::RebasePin;
use crate::git::remote::run_git_with_creds_once;
use crate::git::runner::{
    acquire_repo_lock, blames_index_lock, run_git, run_git_raw, run_git_raw_env, run_git_raw_input,
    run_git_raw_input_env, with_config_write_lock, GitOutput, DEFAULT_TIMEOUT,
    INDEX_LOCK_RETRY_DELAY, LOCK_WAIT_TIMEOUT, NETWORK_LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT,
    WORKTREE_OP_TIMEOUT,
};
use crate::git::submodule::place_in;
use crate::state::AppState;

/// How a stash → op → reapply compound ended. Every failure mode is reportable —
/// a variant, refined by its discriminant field — because git's own `--autostash`
/// reports none of them: it exits 0 even when the reapply conflicts.
///
/// `lost_stash` is the full id of an entry that left the stash list and couldn't be stored
/// back: our own on most variants, but on `Reapplied` and `OpFailedRestored` one this operation
/// did not make, which its drop took in place of ours: another worktree's or program's, or an
/// older one of the user's.
#[derive(Debug, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AutostashOutcome {
    /// Tree was clean at stash time; the op ran plainly (op failure returns Err, not this).
    NothingStashed,
    /// Stash pushed, reapply not requested (switch with reapply=false).
    StashedOnly {
        /// The app couldn't tell which entry is its own, so no text may tell the user to pop one.
        unidentified: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
    /// Op succeeded and every change is back, staged versions included. An entry that couldn't
    /// be dropped then is a spare copy.
    Reapplied {
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
    /// Op succeeded and the changes are back in the working tree, but their staged
    /// versions are not: the kept stash holds them. `stderr` says why.
    ReappliedWithoutStaging {
        stderr: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
    /// Op succeeded; the put-back failed. The stash entry is kept. `conflicted` tells a
    /// merge conflict (unmerged paths in the changes list) from an end with nothing to
    /// resolve: git refused outright, or put the tracked changes back and then stopped at an
    /// untracked file in the way. False also when the run, or a read around it, failed, when the
    /// entry isn't known, when the conflicts couldn't be written into the index, or when git
    /// finished but a change may be missing or hidden.
    ReapplyConflicted {
        stderr: String,
        conflicted: bool,
        /// Full hex object id (40, or 64 in SHA-256 repos) of the kept backup stash
        /// entry. None unless the put-back left conflicts, git is known to have brought
        /// every untracked file back, and the entry is on top of the list afterwards; the UI
        /// then keeps its marker-less behavior.
        stash_sha: Option<String>,
        /// The entry holds versions that were staged, whether or not `stash_sha` names it.
        /// False when the entry couldn't be read.
        holds_staged: bool,
        /// As on `StashedOnly`.
        unidentified: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
    /// Op failed or never ran, with no in-progress state; the rest as on `Reapplied`.
    OpFailedRestored {
        stderr: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
    /// Op failed leaving in-progress state (e.g. rebase conflict), OR the changes couldn't
    /// be put back in full — stash kept either way. `in_progress` says which: only the
    /// first has a merge/rebase for the user to continue or abort.
    OpFailedStashKept {
        stderr: String,
        in_progress: bool,
        /// As on `ReapplyConflicted`.
        holds_staged: bool,
        /// The working files are back; only their staged versions stayed in the entry.
        restored: bool,
        /// As on `StashedOnly`.
        unidentified: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        lost_stash: Option<String>,
    },
}

/// `git stash push --include-untracked` (parity with `git_stash_all_core`,
/// reserved-name exclusions included). None when git found nothing to stash.
///
/// Excluding the Windows-reserved untracked names is what keeps the parity: git
/// would otherwise write the entry and then fail removing the unreachable file,
/// aborting the compound around an orphan stash. When they are the ONLY changes
/// the exclusion leaves nothing to save, and None is the right answer here —
/// the compound runs its op unstashed, exactly as it would on a clean tree.
/// Stash-ALL refuses on that same answer instead; only it is a user-chosen "put
/// my work away" whose silence would be a lie.
///
/// `pub(crate)` for `git::pull_guard`, whose decided-pull compound is this
/// module's shape run from another entry point.
pub(crate) async fn autostash_push(repo: &str) -> AppResult<Option<OwnEntry>> {
    let excludes = crate::git::ops::reserved_stash_excludes(repo).await?;
    let mut args: Vec<&str> = vec!["stash", "push", "--include-untracked"];
    if !excludes.is_empty() {
        // Only with a pathspec does git delete files that are behind a link and new to it.
        junction_guard::refuse_stashing_except(repo, &excludes).await?;
        args.push("--");
        args.extend(excludes.iter().map(String::as_str));
    }
    let before = newest_entries(repo).await;
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    if crate::git::ops::stash_saved_nothing(&out.stdout_lossy()) {
        return Ok(None);
    }
    Ok(Some(own_entry(repo, before).await))
}

/// The id of the entry a compound made, or the text that says why it isn't known.
pub(crate) type OwnEntry = Result<String, String>;

/// The two newest entries of the stash list, from one read: each one's id and first parent.
async fn newest_entries(repo: &str) -> AppResult<Vec<(String, String)>> {
    let args = ["stash", "list", "-2", "--format=%H %P"];
    let listed = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let entry = |line: &str| {
        let mut ids = line.split(' ').map(String::from);
        let (id, base) = (ids.next(), ids.next());
        (id.unwrap_or_default(), base.unwrap_or_default())
    };
    Ok(listed.stdout_lossy().lines().map(entry).collect())
}

/// The entry just pushed, `before` being [`newest_entries`] from right before the push.
async fn own_entry(repo: &str, before: AppResult<Vec<(String, String)>>) -> OwnEntry {
    let why = match entry_pushed_over(repo, before).await {
        Ok(Some(id)) => return Ok(id),
        Ok(None) => STASHED_MEANWHILE.to_string(),
        Err(err) => err.to_string(),
    };
    Err(format!("{STASH_NOT_IDENTIFIED}\n{why}"))
}

/// The entry on top, when it was made on HEAD, as ours was, and lies right over the one that
/// was on top before our push. So an entry that another worktree or program pushed right
/// before or after ours never passes for it, on the same commit either. One made on this
/// commit by a program that also dropped ours in that moment still does: the list then looks
/// as our own push leaves it.
async fn entry_pushed_over(
    repo: &str,
    before: AppResult<Vec<(String, String)>>,
) -> AppResult<Option<String>> {
    let (before, now) = (before?, newest_entries(repo).await?);
    let head = run_git(Some(repo), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    let head = head.stdout_lossy();
    let top = now.first().filter(|(_, base)| base == head.trim());
    let below = |entries: &[(String, String)], at: usize| entries.get(at).map(|e| e.0.clone());
    let ours = top.filter(|_| below(&now, 1) == below(&before, 0));
    Ok(ours.map(|(id, _)| id.clone()))
}

/// The refusal [`stashed_compound`] reports when its stash changed what git config reads.
pub(crate) fn stash_changes_config(what: &str) -> String {
    format!(
        "Stashing your changes would change the Git settings this {what} runs with: a file in \
         your working tree that your Git config includes has uncommitted changes. Commit or \
         discard those changes, then try again."
    )
}

/// Every value git config reads here, includes resolved by git itself.
async fn config_dump(repo: &str) -> AppResult<Vec<u8>> {
    Ok(
        run_git(Some(repo), &["config", "--list", "-z"], DEFAULT_TIMEOUT)
            .await?
            .stdout,
    )
}

/// stash → `run` → settle for the pull and merge compounds. A stash can rewrite a tracked
/// file the config includes, and the app read that config before the stash, so `run` runs
/// only when the dump read before the stash equals the one after it; otherwise the
/// operation fails with [`stash_changes_config`] and the changes are put back as they were.
pub(crate) async fn stashed_compound<F, Fut>(
    repo: &str,
    op_name: &str,
    what: &str,
    run: F,
) -> AppResult<AutostashOutcome>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<GitOutput>>,
{
    let before = config_dump(repo).await?;
    let stashed = autostash_push(repo).await?;
    if let Some(own) = &stashed {
        if !matches!(config_dump(repo).await, Ok(after) if after == before) {
            let outcome = put_back_after_failure(repo, own, stash_changes_config(what)).await;
            return Ok(keep_listed(repo, own, outcome).await);
        }
    }
    settle(repo, op_name, stashed, true, run().await).await
}

/// Why the staged versions stay in the stash when something else is staged or open here.
/// The toast offers **Details**, the only place a reason can be read, for more than one line
/// or more than 140 characters (`presentError` in src/lib/error-summary.ts).
const STAGING_NOT_TRIED: &str = "The staged versions of your changes were left in the stash, \
     because other changes are already staged or a merge or another operation is still open.";

/// Goes before the names of the files whose staged versions conflict, one per line. The
/// Details dialog shows the first line as its title, so it is a sentence of its own.
const STAGING_CONFLICTS: &str = "The staged versions of your changes conflict with the new \
     commits and were left in the stash.";

/// Leads the error, or [`NO_REASON`] when there was none.
const STAGING_NOT_MERGED: &str =
    "Git couldn't merge the staged versions of your changes, so they were left in the stash.";

const NO_REASON: &str = "Git gave no reason.";

/// Leads [`CHANGED_MEANWHILE`] or git's own message.
const STAGING_NOT_WRITTEN: &str =
    "Git couldn't stage your changes again, so their staged versions were left in the stash.";

/// Follows git's report of a put-back that stopped with staged versions in the entry.
const STAGED_IN_STASH: &str = "The stash holds what you had staged.";

/// Leads [`STASHED_MEANWHILE`] or git's error.
const STASH_NOT_IDENTIFIED: &str = "GitDesktop couldn't tell which entry in the stash list \
     holds your changes, so it didn't put them back.";

const STASHED_MEANWHILE: &str = "Another program stashed something at the same moment.";

/// Leads [`CHANGED_MEANWHILE`] or git's error, ahead of git's report of the conflicts.
const CONFLICTS_NOT_MARKED: &str = "Your changes conflict with the new commits, but GitDesktop \
     couldn't mark the conflicted files, so they can show as ordinary changes.";

const CHANGED_MEANWHILE: &str = "Another program changed the repository at the same moment.";

/// Leads [`CHANGED_MEANWHILE`] or git's error, ahead of git's report of a put-back that stopped.
const SOME_NOT_BACK: &str =
    "Some of your changes couldn't be put back. The stash still holds them.";

/// Leads git's error. The list it names is the one `git_orphaned_stashes` fills, as the
/// Stashes dialog calls it.
const STASH_NOT_LISTED: &str = "Your changes are no longer in the stash list, and Git couldn't \
     store them there again. Look for them under Lost stashes in Recover lost work.";

/// git's report that a put-back left out untracked files of the entry. The runner pins
/// `LC_ALL=C`.
const UNTRACKED_NOT_RESTORED: &str = "could not restore untracked files from stash";

/// What an entry is put back over.
struct Ground {
    /// Of what is staged.
    tree: String,
    /// HEAD's.
    commit: String,
    /// Whether a merge or another operation is open, or why that isn't known.
    open: Result<bool, String>,
}

/// What a stash entry holds staged, for the index it is put back into.
enum StagedHalf {
    /// Nothing: its index is its base commit's tree.
    Empty,
    /// The tree the index has to hold. Nothing else is staged on the ground, and nothing open.
    Tree(String),
    /// Versions that can't be staged here, and why.
    Left(String),
}

struct StashEntry {
    id: String,
    staged: StagedHalf,
    ground: Ground,
    /// The index `ground` was read from, for git's apply to write in place of the real one.
    index: PrivateIndex,
    /// Its [`hidden_files`] before the apply.
    hidden: BTreeSet<String>,
}

/// The trees of entry `id`'s base commit and of its index, then HEAD's tree and its commit;
/// beside them the path of the index from here, in its own bytes. Asked without `--path-format`,
/// which a git before 2.31 prints back as a line of its own.
async fn entry_trees(repo: &str, id: &str) -> AppResult<([String; 4], Vec<u8>)> {
    let base_tree = format!("{id}^1^{{tree}}");
    let index_tree = format!("{id}^2^{{tree}}");
    let mut args = vec!["rev-parse", &base_tree, &index_tree, "HEAD^{tree}", "HEAD"];
    args.extend(["--git-path", "index"]);
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    // The path last and whole: it can hold a line break.
    let mut answers = out.stdout.trim_ascii_end().splitn(5, |byte| *byte == b'\n');
    let mut next = || answers.next().unwrap_or_default();
    let trees = [(); 4].map(|_| String::from_utf8_lossy(next()).into_owned());
    match next() {
        b"" => Err(AppError::Command(format!(
            "couldn't read the stash's trees from {:?}",
            out.stdout_lossy()
        ))),
        index => Ok((trees, index.to_vec())),
    }
}

/// Whether our entry holds staged versions. One that isn't known or can't be read answers no.
async fn holds_staged(repo: &str, own: &OwnEntry) -> bool {
    let Ok(id) = own else {
        return false;
    };
    let trees = entry_trees(repo, id).await;
    trees.is_ok_and(|([base, index, ..], _)| base != index)
}

/// Runs git on `index` in place of the real one, with the settings of [`INDEX_PINS`].
async fn run_on(
    repo: &str,
    index: &PrivateIndex,
    args: &[&str],
    input: Option<&str>,
) -> AppResult<GitOutput> {
    let pins: Vec<_> = INDEX_PINS
        .iter()
        .filter_map(|pin| pin.split_once('='))
        .collect();
    let env = config_env(inherited_settings(), &pins);
    let mut env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    env.push(index.env());
    // Set by the user, the first would make `:/` a file's name, and the second, or
    // `merge.verbosity`, can silence git's report of a conflict.
    env.extend([("GIT_LITERAL_PATHSPECS", "0"), ("GIT_MERGE_VERBOSITY", "2")]);
    run_git_raw_input_env(Some(repo), args, input, &env, DEFAULT_TIMEOUT).await
}

/// Reads the entry with this id, listed or not, and what is there to put it back over. Touches
/// neither the working tree nor what is staged.
async fn read_entry(repo: &str, id: &str) -> AppResult<StashEntry> {
    let ([base, index_tree, head, commit], real) = entry_trees(repo, id).await?;
    let open = operation_open(repo).await.map_err(|err| err.to_string());
    let index = PrivateIndex::copy_existing(place_in(Path::new(repo), &real)).await?;
    // Fails over unmerged entries too, which git's apply refuses.
    let staged = run_on(repo, &index, &["write-tree"], None).await?;
    let staged = staged.exit_verdict()?;
    let hidden = hidden_files(repo, &index).await?;
    let ground = Ground {
        tree: staged.stdout_lossy().trim().to_string(),
        commit,
        open,
    };
    let staged = if base == index_tree {
        StagedHalf::Empty
    } else {
        staged_half(repo, id, [&base, &index_tree, &head], &ground).await
    };
    Ok(StashEntry {
        id: id.to_string(),
        staged,
        ground,
        index,
        hidden,
    })
}

/// The staged versions of entry `id` over the tree `head`, all of them or none. Only into an
/// index that holds nothing else and outside an open operation, whose staged result they
/// would replace. `base`, `index` and `head` are tree ids.
async fn staged_half(
    repo: &str,
    id: &str,
    [base, index, head]: [&str; 3],
    ground: &Ground,
) -> StagedHalf {
    match &ground.open {
        Err(why) => return StagedHalf::Left(not_merged(why)),
        Ok(open) if *open || ground.tree != head => {
            return StagedHalf::Left(STAGING_NOT_TRIED.to_string())
        }
        Ok(_) => {}
    }
    if head == base {
        return StagedHalf::Tree(index.to_string());
    }
    match merge_staged(repo, id, head).await {
        Ok(tree) => StagedHalf::Tree(tree),
        Err(why) => StagedHalf::Left(why),
    }
}

/// Whether a merge or another operation is open.
async fn operation_open(repo: &str) -> AppResult<bool> {
    // Strict: a git dir that can't be read must not pass for "nothing open".
    Ok(crate::git::ops::op_state_strict(repo).await?.mid_op())
}

fn not_merged(detail: &str) -> String {
    format!("{STAGING_NOT_MERGED}\n{detail}")
}

/// Why merge-tree left no tree to use and named no file. git explains a conflict that
/// belongs to no file (a renamed folder split in two) only in its messages on stdout.
fn unmerged_reason(out: &GitOutput) -> String {
    let conflicts = conflict_messages(&out.stdout);
    match (conflicts.as_str(), out.stderr.trim()) {
        ("", "") => NO_REASON.to_string(),
        ("", stderr) => stderr.to_string(),
        _ => conflicts,
    }
}

/// A commit of the tree `head` on entry `id`'s base, which makes that base the one merge
/// base with every part of the entry: `--merge-base` needs git 2.40, `--write-tree` only
/// 2.38. Its identity is given, since the user may have none set.
async fn head_on_the_base(repo: &str, id: &str, head: &str) -> AppResult<String> {
    let base = format!("{id}^1");
    let args = [
        "-c",
        "user.name=GitDesktop",
        "-c",
        "user.email=stash@gitdesktop.invalid",
        "commit-tree",
        head,
        "-p",
        &base,
        "-m",
        "GitDesktop: the commits under a stash",
    ];
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    Ok(out.stdout_lossy().trim().to_string())
}

/// How many settings the environment the app was started in gives git.
fn inherited_settings() -> usize {
    let count = std::env::var("GIT_CONFIG_COUNT").unwrap_or_default();
    count.trim().parse().unwrap_or(0)
}

/// `settings` for git's environment, numbered on from the `inherited` ones there.
fn config_env(inherited: usize, settings: &[(&str, &str)]) -> Vec<(String, String)> {
    let count = (inherited + settings.len()).to_string();
    let mut env = vec![("GIT_CONFIG_COUNT".to_string(), count)];
    for (n, (key, value)) in (inherited..).zip(settings) {
        env.push((format!("GIT_CONFIG_KEY_{n}"), key.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{n}"), value.to_string()));
    }
    env
}

/// Settings that leave no file to a merge driver or a union merge, which exit 0 too and can
/// drop or mix the staged side: git reports a conflict where one would decide, and merges
/// the other files as text. In the environment, because `-c` ends a key at its first `=` and
/// a driver's name can hold one.
async fn text_merge_env(repo: &str) -> AppResult<Vec<(String, String)>> {
    let args = [
        "config",
        "--get-regexp",
        "--name-only",
        r"^merge\..*\.driver$",
    ];
    let listed = run_git_raw(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    // Exit 1: no key matched.
    let listed = match listed.code {
        1 => Vec::new(),
        _ => listed.exit_verdict()?.stdout,
    };
    // A key decoded lossily would name another driver and leave this one in place.
    let drivers = String::from_utf8(listed)
        .map_err(|err| AppError::Command(format!("couldn't read the merge drivers: {err}")))?;
    let mut settings = vec![
        // Renormalizing can turn an edit against a deleted file into a clean delete.
        ("merge.renormalize", "false"),
        ("merge.default", "text"),
        ("merge.union.driver", "exit 1"),
    ];
    settings.extend(drivers.lines().map(|key| (key, "exit 1")));
    Ok(config_env(inherited_settings(), &settings))
}

/// merge-tree's answer to the staged versions of entry `id` merged into the tree `head`: the
/// written tree, the conflicted names, an empty token, then git's messages.
async fn staged_merge(repo: &str, id: &str, head: &str) -> AppResult<GitOutput> {
    let ours = head_on_the_base(repo, id, head).await?;
    let env = text_merge_env(repo).await?;
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let theirs = format!("{id}^2");
    let args = [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--messages",
        "-z",
        &ours,
        &theirs,
    ];
    run_git_raw_env(Some(repo), &args, &env, DEFAULT_TIMEOUT).await
}

/// The staged versions of entry `id` merged into the tree `head`, or the text that says why they
/// can't be.
async fn merge_staged(repo: &str, id: &str, head: &str) -> Result<String, String> {
    let merged = staged_merge(repo, id, head).await;
    let merged = merged.map_err(|err| not_merged(&err.to_string()))?;
    let text = merged.stdout_lossy();
    let mut tokens = text.split('\0');
    let tree = tokens.next().unwrap_or_default();
    let names: Vec<&str> = tokens.take_while(|name| !name.is_empty()).collect();
    if merged.code == 0 && is_full_object_id(tree) {
        return Ok(tree.to_string());
    }
    if merged.code == 1 && !names.is_empty() {
        return Err(format!("{STAGING_CONFLICTS}\n{}", names.join("\n")));
    }
    Err(not_merged(&unmerged_reason(&merged)))
}

/// Whether HEAD is still that of `ground`, an operation is open as it was there, whichever one,
/// and what is staged at each of `paths`, spelled as git quotes them, still equals its tree.
async fn still_stands(repo: &str, ground: &Ground, paths: &BTreeSet<String>) -> AppResult<bool> {
    let head = run_git(Some(repo), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    if head.stdout_lossy().trim() != ground.commit {
        return Ok(false);
    }
    // One that couldn't be read then says nothing about now.
    if let Ok(open) = ground.open {
        if open != operation_open(repo).await? {
            return Ok(false);
        }
    }
    if paths.is_empty() {
        return Ok(true);
    }
    let mut args = vec!["-c", "core.quotePath=true", "diff-index", "--cached"];
    args.extend(["--no-renames", "--ignore-submodules=none", "--name-only"]);
    args.extend([&ground.tree, "--"]);
    let staged = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let staged = staged.stdout_lossy();
    Ok(!staged.lines().any(|path| paths.contains(path)))
}

/// [`still_stands`]'s answer, a no or an error as the text that says why.
fn unless_changed(stands: AppResult<bool>) -> Result<(), String> {
    match stands {
        Ok(true) => Ok(()),
        Ok(false) => Err(CHANGED_MEANWHILE.to_string()),
        Err(err) => Err(err.to_string()),
    }
}

/// Runs `args`, with `input`, on the real index, trying once more after another program's
/// index lock. Only while `ground` [stands](still_stands) at `paths`: answers false, with
/// nothing written, once it doesn't, the index being the result of something else.
async fn write_index(
    repo: &str,
    ground: &Ground,
    paths: &BTreeSet<String>,
    args: &[&str],
    input: Option<&str>,
) -> AppResult<bool> {
    let mut retried = false;
    loop {
        // Before the retry too: the program that held the lock may have finished the merge.
        if !still_stands(repo, ground, paths).await? {
            return Ok(false);
        }
        let written = run_git_raw_input(Some(repo), args, input, DEFAULT_TIMEOUT).await?;
        if retried || written.code == 0 || !blames_index_lock(&written.stderr) {
            written.exit_verdict()?;
            return Ok(true);
        }
        retried = true;
        tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
    }
}

/// Makes `tree` the staged versions over `ground`, checked and written under one index lock:
/// git keeps an entry another program staged where the two trees agree, and refuses, changing
/// nothing, where they don't. The error is the text that says why nothing changed.
async fn stage_again(repo: &str, ground: &Ground, tree: &str) -> Result<(), String> {
    // `-m` keeps the index's file times, or the next status would read every file again; `-i`
    // skips the check that refuses files edited since they were staged. Under
    // `submodule.recurse` git would also check a submodule's own checkout, which no stash holds,
    // and refuse one with edits; by the sparse patterns it could hide a file it stages.
    let mut args = vec!["read-tree", "--no-recurse-submodules"];
    args.extend(["--no-sparse-checkout", "-m", "-i", &ground.tree, tree]);
    let written = write_index(repo, ground, &BTreeSet::new(), &args, None).await;
    unless_changed(written).map_err(|why| format!("{STAGING_NOT_WRITTEN}\n{why}"))
}

/// The files of `index` that `git status` leaves out, for their skip-worktree bit (`S`) or their
/// assume-unchanged bit (a lower-case letter): a line each, of that mark, what is staged, a tab
/// and the name as the `--stdin` of git's index commands takes it here.
async fn hidden_files(repo: &str, index: &PrivateIndex) -> AppResult<BTreeSet<String>> {
    // In a sparse checkout git tells of no skip-worktree bit on a file that is on disk, unless
    // this is set.
    let mut args = vec!["-c", "core.quotePath=true"];
    args.extend(["-c", "sparse.expectFilesOutsideOfPatterns=true"]);
    args.extend(["ls-files", "-v", "--stage", "--", ":/"]);
    let listed = run_on(repo, index, &args, None).await?.exit_verdict()?;
    let listed = listed.stdout_lossy();
    let hidden = listed
        .lines()
        .filter(|line| line.starts_with(|mark: char| mark == 'S' || mark.is_ascii_lowercase()));
    Ok(hidden.map(String::from).collect())
}

/// Shows `git status` every one of the [`hidden_files`] that an apply on the copy changed: the
/// real index still has the bit, and the file can be in the copy alone. The error is the text
/// that says why one may still be hidden or missing.
async fn show_hidden(repo: &str, entry: &StashEntry) -> Result<(), String> {
    let now = hidden_files(repo, &entry.index).await;
    let now = now.map_err(|err| err.to_string())?;
    let names = |of: &BTreeSet<String>, but: &BTreeSet<String>, marked: fn(char) -> bool| {
        let lines = of.difference(but).filter(|line| line.starts_with(marked));
        let lines = lines.filter_map(|line| line.split_once('\t'));
        lines
            .map(|(_, name)| format!("{name}\n"))
            .collect::<String>()
    };
    let skipped: fn(char) -> bool = |mark| matches!(mark, 'S' | 's');
    let assumed: fn(char) -> bool = |mark| mark.is_ascii_lowercase();
    let mut written = Ok(());
    // git writes every file but one that it skips.
    let unwritten = names(&now, &entry.hidden, skipped);
    if !unwritten.is_empty() {
        let show = ["update-index", "--no-skip-worktree", "--stdin"];
        // Without `-f` git leaves a file that is in the way alone, and exits 1.
        for args in [&show[..], &["checkout-index", "--stdin"]] {
            let run = run_on(repo, &entry.index, args, Some(&unwritten)).await;
            let run = run.and_then(GitOutput::exit_verdict).map(|_| true);
            written = written.and(unless_changed(run));
        }
    }
    // git takes only one of the two flags in a run.
    for (flag, marked) in [
        ("--no-skip-worktree", skipped),
        ("--no-assume-unchanged", assumed),
    ] {
        let changed = names(&entry.hidden, &now, marked);
        if !changed.is_empty() {
            let args = ["update-index", flag, "--stdin"];
            let paths = BTreeSet::new();
            let shown = write_index(repo, &entry.ground, &paths, &args, Some(&changed)).await;
            unless_changed(shown)?;
        }
    }
    written
}

/// The unmerged entries of `index`, one line each as `update-index --index-info` reads them.
async fn unmerged_entries(repo: &str, index: &PrivateIndex) -> AppResult<String> {
    // Quoted, a name that isn't UTF-8 comes through as text.
    let mut args = vec!["-c", "core.quotePath=true", "ls-files", "--unmerged"];
    args.extend(["--full-name", "--", ":/"]);
    let listed = run_on(repo, index, &args, None).await?.exit_verdict()?;
    Ok(listed.stdout_lossy())
}

/// A path and the folders above it, each as git quotes it.
fn with_folders(path: &str) -> impl Iterator<Item = String> + '_ {
    let inner = path.strip_prefix('"').and_then(|p| p.strip_suffix('"'));
    let inner = inner.unwrap_or(path);
    let ends = inner.match_indices('/').map(|(at, _)| at);
    ends.chain([inner.len()]).map(|end| match &inner[..end] {
        // git quotes a name exactly when something in it needs an escape.
        name if name.contains('\\') => format!("\"{name}\""),
        name => name.to_string(),
    })
}

/// Puts the `unmerged` entries of a stopped apply into the real index, each in place of what
/// `ground` has at its path. A file there where the conflict needs a folder goes out too, as
/// under git's own apply: beside it `git add` and `git commit -a` can refuse the solution. The
/// error is the text that says why the index stayed as it was.
async fn mark_conflicts(repo: &str, ground: &Ground, unmerged: &str) -> Result<(), String> {
    let paths = unmerged.lines().filter_map(|line| line.split_once('\t'));
    let paths: BTreeSet<String> = paths.flat_map(|(_, path)| with_folders(path)).collect();
    // Mode 0 takes a file out and does nothing to a folder. The id has to have the length of
    // the repository's own.
    let none = "0".repeat(ground.commit.len());
    let mut entries: String = paths
        .iter()
        .map(|path| format!("0 {none}\t{path}\n"))
        .collect();
    entries.push_str(unmerged);
    let args = ["update-index", "--index-info"];
    let written = write_index(repo, ground, &paths, &args, Some(&entries)).await;
    unless_changed(written).map_err(|why| format!("{CONFLICTS_NOT_MARKED}\n{why}"))
}

/// Puts `entry` back, answering `Reapplied`, `ReappliedWithoutStaging` or
/// `ReapplyConflicted`. The entry is dropped only once its staged versions are staged again,
/// so every other end keeps it. git's apply also stages new files, ignored submodule commits
/// and, after a conflict, every other change: on the entry's copy of the index, so the real one
/// only ever gets the staged versions or the conflicts, and loses bits that hide a file.
async fn put_back(repo: &str, entry: StashEntry) -> AutostashOutcome {
    let id = &entry.id;
    // git 2.52's `stash.index` would otherwise turn a plain apply into an `--index` one.
    let args = ["stash", "apply", "--no-index", id];
    let run = run_on(repo, &entry.index, &args, None).await;
    let applied = matches!(&run, Ok(out) if out.code == 0);
    // Ahead of the staged versions: their read-tree keeps every bit, and can fail.
    let shown = show_hidden(repo, &entry).await;
    if !applied {
        return stopped_put_back(repo, &entry, run, shown).await;
    }
    let back = match (shown, &entry.staged) {
        // Over another commit than the copy's, git can have left a change out.
        (Ok(()), StagedHalf::Empty) => {
            unless_changed(still_stands(repo, &entry.ground, &BTreeSet::new()).await)
        }
        // With staged versions only `stage_again` looks.
        (shown, _) => shown,
    };
    if let Err(why) = back {
        return entry_kept(&entry, format!("{SOME_NOT_BACK}\n{why}"), false, None);
    }
    let staged = match &entry.staged {
        StagedHalf::Empty => Ok(()),
        StagedHalf::Left(why) => Err(why.clone()),
        StagedHalf::Tree(tree) => stage_again(repo, &entry.ground, tree).await,
    };
    if let Err(stderr) = staged {
        return AutostashOutcome::ReappliedWithoutStaging {
            stderr,
            lost_stash: None,
        };
    }
    let mut lost_stash = None;
    // Everything is back whatever the drop answers; an entry left behind is a spare copy.
    match drop_stash_at_any_depth(repo, id).await {
        Ok(StashDropOutcome::Dropped | StashDropOutcome::Gone) => {}
        Ok(StashDropOutcome::RestoreFailed { dropped_sha }) => lost_stash = Some(dropped_sha),
        Ok(other) => eprintln!("gitdesktop: stash {id} was put back but not dropped: {other:?}"),
        Err(err) => eprintln!("gitdesktop: stash {id} was put back but not dropped: {err}"),
    }
    AutostashOutcome::Reapplied { lost_stash }
}

#[cfg(test)]
tokio::task_local! {
    /// Stands in for [`installed_git`]'s answer, None for one that can't be read.
    static TEST_GIT_VERSION: Option<(u32, u32)>;
}

/// Whether the untracked files of entry `id` are back after an apply that exited 1 and said
/// nothing about them. From git 2.35 on it restores them after a conflict too, and names a
/// failure; an older one skips them without a word, so only an entry without any will do.
async fn untracked_are_back(repo: &str, id: &str) -> bool {
    let version = installed_git().await;
    #[cfg(test)]
    let version = TEST_GIT_VERSION.try_with(|v| *v).unwrap_or(version);
    if version.is_some_and(|found| found >= (2, 35)) {
        return true;
    }
    // `--include-untracked` makes the third parent even when there were none, with an empty tree.
    let untracked = format!("{id}^3");
    let args = ["ls-tree", "--full-tree", "--name-only", &untracked];
    let listed = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await;
    listed.is_ok_and(|out| out.stdout.is_empty())
}

/// What git said about an apply that stopped. Its stdout ends in a `git status` of the copy,
/// which isn't true of the real index, so of that only the lines about conflicts count, and with
/// none to resolve only when stderr is empty.
fn stopped_report(mut out: GitOutput, conflicts: bool) -> String {
    let stdout = out.stdout_lossy();
    let about = stdout.lines().filter(|line| line.starts_with("CONFLICT"));
    out.stdout = about.collect::<Vec<_>>().join("\n").into_bytes();
    let said = match conflicts {
        true => out.full_failure_text(),
        false => out.failure_text(),
    };
    match said.as_str() {
        "" => NO_REASON.to_string(),
        _ => said,
    }
}

/// The outcome of a put-back that left `entry` in the list, not every change known to be back.
fn entry_kept(
    entry: &StashEntry,
    mut stderr: String,
    conflicted: bool,
    stash_sha: Option<String>,
) -> AutostashOutcome {
    let holds_staged = !matches!(entry.staged, StagedHalf::Empty);
    if holds_staged {
        stderr = format!("{stderr}\n{STAGED_IN_STASH}");
    }
    AutostashOutcome::ReapplyConflicted {
        stderr,
        conflicted,
        stash_sha,
        holds_staged,
        unidentified: false,
        lost_stash: None,
    }
}

/// Classifies an apply of `entry` that didn't exit 0, `shown` being [`show_hidden`]'s answer.
async fn stopped_put_back(
    repo: &str,
    entry: &StashEntry,
    run: AppResult<GitOutput>,
    shown: Result<(), String>,
) -> AutostashOutcome {
    // git can stop with nothing unmerged, so nothing to resolve: it refused outright, or an
    // untracked file was in the way after the tracked changes went back. An unreadable copy
    // answers the same way.
    let unmerged = unmerged_entries(repo, &entry.index).await;
    let marked = match unmerged.unwrap_or_default().as_str() {
        "" => None,
        unmerged => Some(mark_conflicts(repo, &entry.ground, unmerged).await),
    };
    let conflicted = matches!(marked, Some(Ok(())));
    // The UI offers to drop a named backup, so one that is the only copy of a file stays
    // unnamed. Exit 1 says that git didn't die before it got to the untracked ones, as `rerere`
    // can, with 128.
    let untracked_back = matches!(
        &run,
        Ok(out) if out.code == 1 && !out.stderr.contains(UNTRACKED_NOT_RESTORED)
    );
    let back = shown.is_ok() && untracked_back;
    let stash_sha = if conflicted && back && untracked_are_back(repo, &entry.id).await {
        kept_backup_sha(&entry.id, stash_tip(repo).await)
    } else {
        None
    };
    let mut stderr = match run {
        Ok(out) => stopped_report(out, marked.is_some()),
        Err(err) => err.to_string(),
    };
    if let Some(Err(why)) = marked {
        stderr = format!("{why}\n{stderr}");
    }
    if let Err(why) = shown {
        stderr = format!("{SOME_NOT_BACK}\n{why}\n{stderr}");
    }
    entry_kept(entry, stderr, conflicted, stash_sha)
}

/// Stores our entry back in the list when another program dropped it while this ran, so that
/// an `outcome` that says the stash is kept is true; names it there when git can't.
async fn keep_listed(
    repo: &str,
    own: &OwnEntry,
    mut outcome: AutostashOutcome,
) -> AutostashOutcome {
    let (stderr, lost_stash) = match &mut outcome {
        AutostashOutcome::StashedOnly { lost_stash, .. } => (None, lost_stash),
        AutostashOutcome::ReappliedWithoutStaging { stderr, lost_stash }
        | AutostashOutcome::ReapplyConflicted {
            stderr, lost_stash, ..
        }
        | AutostashOutcome::OpFailedStashKept {
            stderr, lost_stash, ..
        } => (Some(stderr), lost_stash),
        AutostashOutcome::NothingStashed
        | AutostashOutcome::Reapplied { .. }
        | AutostashOutcome::OpFailedRestored { .. } => return outcome,
    };
    let Ok(id) = own else {
        return outcome;
    };
    if let Err(err) = store_if_unlisted(repo, id).await {
        *lost_stash = Some(id.clone());
        match stderr {
            Some(stderr) => stderr.push_str(&format!("\n{STASH_NOT_LISTED}\n{err}")),
            None => eprintln!("gitdesktop: stash {id} wasn't stored back: {err}"),
        }
    }
    outcome
}

/// Tells the user about a `lost_stash` where no outcome is left to carry it.
pub(crate) fn lost_stash_text(id: &str) -> String {
    let short = id.get(..7).unwrap_or(id);
    format!(
        "A stash ({short}) is no longer in the stash list and couldn't be put back there. \
         Recover it under View stashes → Recoverable."
    )
}

/// A list that can't be read doesn't say that the entry left it, so nothing is stored then.
async fn store_if_unlisted(repo: &str, id: &str) -> AppResult<()> {
    if !matches!(stash_slot_of(repo, id).await, Ok(None)) {
        return Ok(());
    }
    let args = ["log", "-1", "--no-show-signature", "--format=%s", id];
    let subject = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let subject = subject.stdout_lossy();
    let args = ["stash", "store", "-m", subject.trim(), id];
    run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Puts our entry back after an operation that failed or never ran, `stderr` being why:
/// `OpFailedRestored` once everything is back, staged versions included, else
/// `OpFailedStashKept`. Touches nothing when it is known beforehand that the staged versions
/// can't come back, or when the entry isn't known or can't be read.
async fn put_back_after_failure(repo: &str, own: &OwnEntry, stderr: String) -> AutostashOutcome {
    // While the working files are not back, the toast suggests a pop, which loses the staged
    // versions or is refused. So the reason always follows the operation's own text.
    let kept = |why: &str, holds_staged, restored| AutostashOutcome::OpFailedStashKept {
        stderr: format!("{stderr}\n{why}"),
        in_progress: false,
        holds_staged,
        restored,
        unidentified: own.is_err(),
        lost_stash: None,
    };
    let id = match own {
        Ok(id) => id,
        Err(why) => return kept(why, false, false),
    };
    let entry = match read_entry(repo, id).await {
        Ok(entry) => entry,
        Err(err) => return kept(&err.to_string(), holds_staged(repo, own).await, false),
    };
    if let StagedHalf::Left(why) = &entry.staged {
        return kept(why, true, false);
    }
    match put_back(repo, entry).await {
        AutostashOutcome::Reapplied { lost_stash } => {
            AutostashOutcome::OpFailedRestored { stderr, lost_stash }
        }
        AutostashOutcome::ReappliedWithoutStaging { stderr: why, .. } => kept(&why, true, true),
        AutostashOutcome::ReapplyConflicted {
            stderr: why,
            holds_staged,
            ..
        } => kept(&why, holds_staged, false),
        // `put_back` answers nothing else.
        other => other,
    }
}

/// Turns the inner op's result into an outcome, unwinding the autostash when it can
/// be unwound safely. Never errors on a failed put-back — the retained stash is the
/// user's safety net, and reporting it is the whole point of the outcome enum.
///
/// `stashed` is [`autostash_push`]'s answer.
///
/// `op_name` is the paused operation the no-stash arm reports — `classify_failure`'s
/// closed set, spelled as the matching plain core spells it.
///
/// `pub(crate)` for `git::pull_guard`, whose decided-pull compound settles the
/// same way this module's do.
pub(crate) async fn settle(
    repo: &str,
    op_name: &str,
    stashed: Option<OwnEntry>,
    reapply: bool,
    op: AppResult<GitOutput>,
) -> AppResult<AutostashOutcome> {
    // Nothing was stashed, so there is nothing to unwind: behave like the plain
    // command, structured error included — the same failure must not report as a
    // conflict through one entry point and as prose through the other.
    let Some(own) = stashed else {
        let out = op?;
        if out.code != 0 {
            // The baseline is empty because every compound refuses mid-op BEFORE
            // stashing, so nothing was unmerged when the op started (`op_continue`
            // passes an empty one for its own reason). `full_failure_text` because
            // merge and pull both carry half their report on stdout, which the
            // parity tests below pin; switch is the exception in the other direction
            // — a FAILING `git switch` emits no stdout at all (measured across its
            // refusal modes), so the combined text is identical to stderr alone.
            return Err(crate::git::ops::classify_failure(
                repo,
                op_name,
                &[],
                out.code,
                out.full_failure_text(),
            )
            .await);
        }
        return Ok(AutostashOutcome::NothingStashed);
    };

    let failure = match &op {
        Ok(out) if out.code == 0 => None,
        // Combined, matching the no-stash arm and the plain cores:
        // a substitution reports a conflicted pull's fetch summary alone and says
        // nothing about the conflict, so the stashed and unstashed paths would
        // disagree on the same failure.
        Ok(out) => Some(out.full_failure_text()),
        Err(err) => Some(err.to_string()),
    };

    let outcome = if let Some(stderr) = failure {
        // Putting the changes back onto an in-progress merge/rebase would tangle them with
        // conflicts the user still has to resolve — keep the stash instead.
        if crate::git::ops::op_in_progress(repo).await {
            AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: true,
                holds_staged: holds_staged(repo, &own).await,
                restored: false,
                unidentified: own.is_err(),
                lost_stash: None,
            }
        } else {
            put_back_after_failure(repo, &own, stderr).await
        }
    } else if !reapply {
        AutostashOutcome::StashedOnly {
            unidentified: own.is_err(),
            lost_stash: None,
        }
    } else {
        let entry = match &own {
            Ok(id) => read_entry(repo, id).await.map_err(|err| err.to_string()),
            Err(why) => Err(why.clone()),
        };
        match entry {
            Ok(entry) => put_back(repo, entry).await,
            Err(stderr) => AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted: false,
                stash_sha: None,
                holds_staged: holds_staged(repo, &own).await,
                unidentified: own.is_err(),
                lost_stash: None,
            },
        }
    };
    Ok(keep_listed(repo, &own, outcome).await)
}

/// The backup a conflicted put-back kept: `id`, only while the tip names it, since the banner
/// can drop the top entry alone. A failed or missing read answers None (no drop offer).
fn kept_backup_sha(id: &str, tip: AppResult<Option<String>>) -> Option<String> {
    tip.ok().flatten().filter(|tip| tip == id)
}

/// `refs/stash`'s object id: `Ok(None)` only when git confirms the ref is absent,
/// an error when the read itself failed. Lock-free runner: every caller holds the
/// working-tree lock.
async fn stash_tip(repo: &str) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo),
        &["rev-parse", "--verify", "--quiet", "refs/stash"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    classify_stash_tip(out.code, &out.stdout_lossy(), &out.stderr)
}

/// `rev-parse --verify --quiet`: exit 0 with an id is present, exit 1 with no output
/// is a confirmed absence, and anything else is a failed read, never "absent".
fn classify_stash_tip(code: i32, stdout: &str, stderr: &str) -> AppResult<Option<String>> {
    let sha = stdout.trim();
    match (code, sha.is_empty()) {
        (0, false) => Ok(Some(sha.to_string())),
        (1, true) => Ok(None),
        _ => Err(AppError::Git {
            code,
            stderr: if stderr.trim().is_empty() {
                "couldn't read refs/stash".to_string()
            } else {
                stderr.to_string()
            },
        }),
    }
}

/// Pull with the uncommitted changes stashed across the operation and reapplied
/// afterwards, reporting every failure mode the plain pull would collapse into a
/// bare error.
#[tauri::command]
pub async fn git_pull_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    mode: String,
) -> AppResult<AutostashOutcome> {
    git_pull_autostash_core(&state, repo_path, mode).await
}

pub(crate) async fn git_pull_autostash_core(
    state: &AppState,
    repo_path: String,
    mode: String,
) -> AppResult<AutostashOutcome> {
    // Same mode→flag map as `git_pull_core`; the frontend retries the refused pull
    // with the mode it originally attempted.
    let flag = match mode.as_str() {
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        _ => "--ff-only",
    };
    crate::git::pull_guard::refuse_invalid_autostash_keys(&repo_path).await?;
    // Every mode splits into a network phase and a local one (git::pull_guard), so the
    // transfer runs before anything is stashed and holds the network domain alone.
    // Rebase mode additionally runs the fork-point guard there — bare
    // `git pull --rebase` can silently drop a pushed commit a force-push rewrote away.
    // A configured subtree strategy or option refuses the rebase pull before the guard runs.
    let examined = if mode == "rebase" {
        crate::git::pull_guard::refuse_subtree_rebase_pull(&repo_path).await?;
        match crate::git::pull_guard::guarded_pull_autostash(state, &repo_path).await? {
            crate::git::pull_guard::Guarded::Done(outcome) => return Ok(outcome),
            crate::git::pull_guard::Guarded::StoodDown(examined) => Some(examined),
        }
    } else if let Some(plain) =
        crate::git::pull_guard::pin_plain_pull(state, &repo_path, mode != "merge").await?
    {
        return crate::git::pull_guard::merge_pinned_autostash(state, &repo_path, &plain).await;
    } else {
        None
    };
    stash_pull_fallthrough(state, &repo_path, &mode, flag, examined.as_ref()).await
}

/// [`git_pull_autostash_core`] past its split phases; `examined` is what a rebase-mode
/// guard stood down on.
pub(crate) async fn stash_pull_fallthrough(
    state: &AppState,
    repo_path: &str,
    mode: &str,
    flag: &str,
    examined: Option<&crate::git::pull_guard::Examined>,
) -> AppResult<AutostashOutcome> {
    let repo_path = repo_path.to_string();
    // Same label as `git_pull_core`: the operation a conflicted pull pauses is the
    // mode it RAN. A refused `--ff-only` leaves nothing unmerged, so its label
    // never surfaces.
    let paused = if mode == "rebase" { "rebase" } else { "merge" };
    // A read that shells out to git itself — resolve it BEFORE taking the lock.
    let cred = crate::forge::credential_config_for_remote(&repo_path, "origin").await?;

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    if let Some(examined) = examined {
        crate::git::pull_guard::ensure_examined_current(&repo_path, examined).await?;
    }

    // The fall-through's transfer serializes with the network domain (the auto-fetch
    // runs there), and the hold is taken BEFORE the stash so it spans
    // stash → pull → settle: a refusal to wait must precede the first tree mutation,
    // or the user's work is stashed and popped back purely to report that something
    // else was running.
    let network = state.network_lock(&repo_path).await;
    let _net_guard = acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, "a pull").await?;

    // Fetch once and merge the fetched commit where git's pull can be reproduced, so the
    // check reads what the merge brings; otherwise bare pull runs below, its check against
    // the commits the fallback's fetch marked for merge (none on Arm L) and the upstream,
    // and the commits its own transfer brings are not checked.
    let fetched = match crate::git::pull_guard::fallback_pull(
        state,
        &repo_path,
        &cred,
        mode,
        crate::git::pull_guard::FallbackRoute::Autostash,
    )
    .await?
    {
        crate::git::pull_guard::Fallback::Merged(result) => return result,
        crate::git::pull_guard::Fallback::Bare { fetched, .. } => fetched,
        crate::git::pull_guard::Fallback::Legacy => Vec::new(),
    };
    junction_guard::refuse_bare_pull(&repo_path, mode, &fetched, true).await?;
    if mode != "rebase" {
        ignored_guard::refuse_ignored_before_bare_pull(&repo_path, mode != "merge", &fetched)
            .await?;
    }
    stashed_compound(&repo_path, paused, "pull", || async {
        run_git_with_creds_once(&repo_path, &cred, &["pull", flag], NETWORK_TIMEOUT).await
    })
    .await
}

/// Merge `branch` into the current one with the uncommitted changes stashed across
/// the merge and reapplied afterwards. Plain `--no-edit` merges only. `into` names the
/// branch the merge has to land in: with another one checked out, nothing is stashed or merged.
#[tauri::command]
pub async fn git_merge_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    branch: String,
    into: Option<String>,
) -> AppResult<AutostashOutcome> {
    merge_autostash(&state, repo_path, branch, into.as_deref()).await
}

/// Refuses unless `into` is the branch checked out here, judged as a local pull request's
/// update judges its head: by its stored spelling, then [`is_current_branch`]. A detached or
/// unborn HEAD has no branch checked out. A HEAD on another capitalization is refused as the
/// update refuses it: a merge there would rename or twin the stored branch.
///
/// [`is_current_branch`]: crate::git::ops::is_current_branch
async fn refuse_unless_checked_out(repo_path: &str, into: &str) -> AppResult<()> {
    use crate::git::branches::{
        current_branch_name, head_is_unborn, other_spelling_message, stored_branch_spelling,
        writes_through_another_spelling,
    };
    let stored = stored_branch_spelling(repo_path, into).await?;
    if let Some(current) = current_branch_name(repo_path).await? {
        if crate::git::ops::is_current_branch(repo_path, &current, &stored).await?
            && !head_is_unborn(repo_path).await?
        {
            if writes_through_another_spelling(&current, &stored, true) {
                return Err(AppError::Command(other_spelling_message(
                    repo_path, &current, &stored,
                )));
            }
            return Ok(());
        }
    }
    Err(AppError::Command(format!(
        "{into} is no longer checked out, so nothing was updated."
    )))
}

/// [`merge_autostash`] into whichever branch is checked out.
#[cfg(test)]
pub(crate) async fn git_merge_autostash_core(
    state: &AppState,
    repo_path: String,
    branch: String,
) -> AppResult<AutostashOutcome> {
    merge_autostash(state, repo_path, branch, None).await
}

async fn merge_autostash(
    state: &AppState,
    repo_path: String,
    branch: String,
    into: Option<&str>,
) -> AppResult<AutostashOutcome> {
    validate_ref_name(&branch)?;
    if let Some(into) = into {
        crate::git::branches::validate_branch_name(into)?;
    }

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a merge").await?;
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    let network = state.network_lock(&repo_path).await;
    let _net_guard = acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, "a merge").await?;
    // Ahead of every check below, whose refusals speak about the branch checked out.
    if let Some(into) = into {
        refuse_unless_checked_out(&repo_path, into).await?;
    }
    let rev = crate::git::branches::branch_first_rev(&repo_path, &branch).await;
    let refuses_unrelated =
        match ignored_guard::target_commit(&repo_path, &rev, DEFAULT_TIMEOUT, "Merge").await? {
            Some(incoming_sha) => {
                // A subtree merge writes where the ignored-file check can't follow.
                if crate::git::ops::merge_config_names_subtree(&repo_path)
                    .await
                    .map_err(|e| ignored_guard::check_failed("Merge", e))?
                {
                    return Err(ignored_guard::subtree_refusal("Merge"));
                }
                let merge = Writes::Merge {
                    from: &incoming_sha,
                    ff: Ff::Unsaid,
                    recurses: false,
                };
                junction_guard::refuse(&repo_path, "Merge", &[Writes::STASH_PUSH, merge]).await?;
                let paths = ignored_files_in_the_way(&repo_path, &incoming_sha, DEFAULT_TIMEOUT)
                    .await
                    .map_err(|e| ignored_guard::check_failed("Merge", e))?;
                if !paths.is_empty() {
                    return Err(ignored_guard::merge_refusal(&branch, &paths));
                }
                ignored_guard::refuses_as_unrelated(&repo_path, &incoming_sha, DEFAULT_TIMEOUT)
                    .await
            }
            None => {
                // The stash comes first, whatever git then says of the merge.
                junction_guard::refuse(&repo_path, "Merge", &[Writes::STASH_PUSH]).await?;
                false
            }
        };

    // Again right before the stash: a program outside the app doesn't take the locks above.
    if let Some(into) = into {
        refuse_unless_checked_out(&repo_path, into).await?;
    }
    stashed_compound(&repo_path, "merge", "merge", || async {
        // Read AFTER the push: it can mint `refs/stash`, which a bare `stash` resolves
        // to before refs/heads, so only the post-push read sees that ambiguity.
        let rev = crate::git::branches::branch_first_rev(&repo_path, &branch).await;
        let mut argv = vec!["merge", "--no-edit", "--no-overwrite-ignore"];
        ignored_guard::pin_unrelated(&mut argv, refuses_unrelated);
        argv.push(&rev);
        run_git_raw(Some(&repo_path), &argv, WORKTREE_OP_TIMEOUT).await
    })
    .await
}

/// Rebase the current branch onto `branch` with the uncommitted changes stashed
/// across the rebase and reapplied afterwards. Rebase refuses on ANY dirty
/// tracked file, not just one the replay would touch, so this is the arm that
/// fires most often. A `pin` is checked as `git_rebase_core` checks it, before the stash
/// push, so a refusal leaves the changes where they were.
#[tauri::command]
pub async fn git_rebase_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    branch: String,
    pin: Option<RebasePin>,
) -> AppResult<AutostashOutcome> {
    git_rebase_autostash_core(&state, repo_path, branch, pin).await
}

pub(crate) async fn git_rebase_autostash_core(
    state: &AppState,
    repo_path: String,
    branch: String,
    pin: Option<RebasePin>,
) -> AppResult<AutostashOutcome> {
    validate_ref_name(&branch)?;
    let pin = pin.map(RebasePin::normalized).transpose()?;

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a rebase").await?;
    // Reads only, so the pin's refusal and a failed relation read come before
    // `refuse_mid_op` and the stash, with nothing changed.
    let pinned = match pin {
        Some(pin) => {
            crate::git::ops::check_rebase_pin(&repo_path, &branch, &pin).await?;
            let unrelated =
                crate::git::ops::pinned_pair_is_unrelated(&repo_path, &pin.head_tip, &pin.onto_tip)
                    .await?;
            Some((pin.onto_tip, unrelated))
        }
        None => None,
    };
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    let onto = match &pinned {
        Some((onto_tip, _)) => &format!("{onto_tip}^{{commit}}"),
        None => &branch,
    };
    junction_guard::refuse_stashed_rebase(&repo_path, onto, onto).await?;

    let stashed = autostash_push(&repo_path).await?;
    // Inlined rather than delegating to `git_rebase_core`: it takes the working-tree
    // lock itself, which would deadlock under the hold here (module doc).
    // `core.editor=true` mirrors it so git never blocks on an editor.
    let op = match pinned {
        None => {
            // Read after the push, as in `merge_autostash`.
            let rev = crate::git::branches::branch_first_rev(&repo_path, &branch).await;
            run_git_raw(
                Some(&repo_path),
                &["-c", "core.editor=true", "rebase", &rev],
                WORKTREE_OP_TIMEOUT,
            )
            .await
        }
        // The flag follows the setting as read after the stash, as git would read it.
        Some((onto_tip, true)) => {
            let flag = crate::git::ops::pinned_replay_flag(&repo_path).await;
            run_git_raw(
                Some(&repo_path),
                &["-c", "core.editor=true", "rebase", flag, &onto_tip],
                WORKTREE_OP_TIMEOUT,
            )
            .await
        }
        Some((onto_tip, false)) => {
            run_git_raw(
                Some(&repo_path),
                &["-c", "core.editor=true", "rebase", &onto_tip],
                WORKTREE_OP_TIMEOUT,
            )
            .await
        }
    };
    settle(&repo_path, "rebase", stashed, true, op).await
}

/// `git rebase --onto <new_base> <old_base>` — replaying only `old_base..HEAD`
/// — with the uncommitted changes stashed across it and reapplied afterwards.
#[tauri::command]
pub async fn git_rebase_onto_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    new_base: String,
    old_base: String,
) -> AppResult<AutostashOutcome> {
    git_rebase_onto_autostash_core(&state, repo_path, new_base, old_base).await
}

pub(crate) async fn git_rebase_onto_autostash_core(
    state: &AppState,
    repo_path: String,
    new_base: String,
    old_base: String,
) -> AppResult<AutostashOutcome> {
    validate_ref_name(&new_base)?;
    validate_ref_name(&old_base)?;

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a rebase").await?;
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    junction_guard::refuse_stashed_rebase(&repo_path, &new_base, &old_base).await?;

    let stashed = autostash_push(&repo_path).await?;
    // Read after the push, as in `merge_autostash`.
    let new_base = crate::git::branches::branch_first_rev(&repo_path, &new_base).await;
    let old_base = crate::git::branches::branch_first_rev(&repo_path, &old_base).await;
    // Inlined for the same reason as `git_rebase_autostash_core` above.
    let op = run_git_raw(
        Some(&repo_path),
        &[
            "-c",
            "core.editor=true",
            "rebase",
            "--onto",
            &new_base,
            &old_base,
        ],
        WORKTREE_OP_TIMEOUT,
    )
    .await;
    settle(&repo_path, "rebase", stashed, true, op).await
}

/// Switch branches with the uncommitted changes stashed across the switch, and
/// reapplied on the far side when `reapply` is set. `remote` checks out a
/// remote-only branch as a tracking branch, mirroring `git_checkout_remote_branch`.
/// Without it git makes a missing branch from a remote's branch of that name, unless
/// `no_guess` is set: then only a local branch counts.
#[tauri::command]
pub async fn git_switch_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    name: String,
    remote: Option<String>,
    reapply: bool,
    no_guess: Option<bool>,
) -> AppResult<AutostashOutcome> {
    let no_guess = no_guess.unwrap_or(false);
    switch_autostash(&state, repo_path, name, remote, reapply, no_guess).await
}

pub(super) async fn switch_autostash(
    state: &AppState,
    repo_path: String,
    name: String,
    remote: Option<String>,
    reapply: bool,
    no_guess: bool,
) -> AppResult<AutostashOutcome> {
    validate_ref_name(&name)?;
    let session_name = crate::git::branches::is_session_branch_name(&name);
    if let Some(remote) = &remote {
        validate_ref_name(remote)?;
        // This arm creates `name`, so it takes the branch-name gate every creator takes.
        crate::git::branches::validate_branch_name(&name)?;
        crate::git::branches::refuse_session_branch_name(&name)?;
    } else if session_name && !crate::git::branches::branch_exists_exact(&repo_path, &name).await? {
        // Refuse only guess-creation so existing session-named branches stay reachable.
        crate::git::branches::refuse_session_branch_name(&name)?;
    }
    // The full ref with `name` given, as `git_checkout_remote_branch_core` passes them: a
    // tag or local branch named `<remote>/<name>` makes the bare form ambiguous, and git
    // refuses it; `--track` alone would derive `fork/<name>` from a remote `team/fork`.
    let tracking = remote.map(|remote| format!("refs/remotes/{remote}/{name}"));

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a checkout").await?;
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    // Ahead of the stash: the switch would fail on the update's hold anyway, after
    // pushing and popping the user's changes for nothing.
    crate::git::update_marker::refuse_if_branch_updating(state, &repo_path, &name).await?;
    if tracking.is_some() {
        // Ahead of the stash for the same reason; the check under the mutex below is the
        // authoritative one.
        crate::git::branches::refuse_new_name_twin(&repo_path, &name, None).await?;
    } else if no_guess && !crate::git::branches::branch_exists_exact(&repo_path, &name).await? {
        return Err(crate::git::branches::no_longer_local(&name));
    }
    match &tracking {
        Some(to) => {
            let to = Writes::Move { to, recurses: true };
            junction_guard::refuse(&repo_path, "Switch", &[Writes::STASH_PUSH, to]).await?;
        }
        None => {
            let no_guess = session_name || no_guess;
            junction_guard::refuse_switch(&repo_path, "Switch", &name, no_guess, true).await?;
        }
    }

    let stashed = autostash_push(&repo_path).await?;
    let op = match &tracking {
        // A tracking switch writes the config, so it holds the config-write mutex and
        // finishes a lost tracking setup BEFORE `settle` reapplies onto the half-switched tree.
        Some(tracking) => {
            let (repo, name) = (repo_path.as_str(), name.as_str());
            with_config_write_lock(repo, |held| async move {
                // Inside the mutex, so a twin another creator mints during the wait is seen.
                crate::git::branches::refuse_new_name_twin(repo, name, None).await?;
                let args = ["switch", "--track", "-c", name, tracking.as_str()];
                let out = run_git_raw(Some(repo), &args, DEFAULT_TIMEOUT).await?;
                let by = TrackedBy::ExplicitTrack;
                let finished =
                    finish_tracking_setup(&held, repo, out, name, tracking, by, true).await?;
                // `settle` reads a failure as "HEAD never moved" and reapplies onto whatever
                // is checked out, so a landed switch whose upstream lost again reports
                // as the switch it is; the miss is logged, not surfaced.
                if finished.switched && finished.out.code != 0 {
                    eprintln!(
                        "gitdesktop: switched to {name}, but its upstream was not written: {}",
                        finished.out.stderr.trim()
                    );
                    return Ok(GitOutput {
                        code: 0,
                        ..finished.out
                    });
                }
                Ok(finished.out)
            })
            .await
        }
        None => {
            let mut args = vec!["switch"];
            if session_name || no_guess {
                // A delete after the existence check, by another program too, must not
                // re-open guess-creation at the switch.
                args.push("--no-guess");
            }
            args.push(&name);
            // Inside the mutex, so the HEAD write cannot land inside a branch delete's
            // guarded window; the stash push above and `settle` stay outside it.
            let repo = repo_path.as_str();
            with_config_write_lock(repo, |_held| async move {
                run_git_raw(Some(repo), &args, DEFAULT_TIMEOUT).await
            })
            .await
        }
    };
    // Unreachable as a label: a refused `git switch` leaves nothing unmerged, so
    // `classify_failure` always answers with a plain git error here. "merge" is the
    // closed set's spelling for the only way a checkout could ever pause one.
    settle(&repo_path, "merge", stashed, reapply, op).await
}

/// Verdict of a SHA-verified stash drop, top-only (the backup) or at any depth.
#[derive(Debug, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StashDropOutcome {
    /// The entry with the given sha was dropped, or git's output carried no
    /// readable id (fail-open: exit 0 without a parseable `Dropped … (<id>)` line).
    Dropped,
    /// Nothing was dropped. Top-only: `refs/stash` resolves but points elsewhere.
    /// Any depth: the drop printed a different entry's id, and that entry was
    /// stored back on top (`stash@{0}`); or the drop command failed and the sha is
    /// now listed at another slot.
    Moved,
    /// Nothing to drop. Top-only: `refs/stash` does not resolve. Any depth: a
    /// successful `git stash list` read does not hold the sha.
    Gone,
    /// The drop removed a DIFFERENT entry (an external push raced the window) and
    /// restoring it failed. `dropped_sha` is the removed entry, recoverable via
    /// `git stash store <sha>` or the app's Recoverable view (fsck finds it dangling).
    RestoreFailed { dropped_sha: String },
}

/// Drop the stash entry with this sha. By default only while it is still
/// `stash@{0}` (the autostash backup): a backup that moved deeper or vanished is
/// refused, never re-resolved. With `any_depth`, wherever it sits in the stack.
///
/// The pre-check under the working-tree lock covers this process's writers on this
/// checkout; the post-drop verify plus a `git stash store` restore covers the rest
/// (an MCP server, sibling worktrees sharing refs/stash, external git).
#[tauri::command]
pub async fn git_drop_stash_by_sha(
    state: State<'_, AppState>,
    repo_path: String,
    sha: String,
    any_depth: Option<bool>,
) -> AppResult<StashDropOutcome> {
    git_drop_stash_by_sha_core(&state, repo_path, sha, any_depth.unwrap_or(false)).await
}

pub(crate) async fn git_drop_stash_by_sha_core(
    state: &AppState,
    repo_path: String,
    sha: String,
    any_depth: bool,
) -> AppResult<StashDropOutcome> {
    // The sha's fixed grammar is its argv chokepoint: nothing else reaches git.
    if !is_full_object_id(&sha) {
        return Err(AppError::InvalidArgument(
            "Expected a full lowercase stash object id".into(),
        ));
    }
    let repo = repo_path.as_str();
    let domain = state.working_tree_lock(repo).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a stash drop").await?;
    if any_depth {
        return drop_stash_at_any_depth(repo, &sha).await;
    }

    // A failed read propagates: only a confirmed absence may report Gone.
    let Some(tip) = stash_tip(repo).await? else {
        return Ok(StashDropOutcome::Gone);
    };
    if tip != sha {
        return Ok(StashDropOutcome::Moved);
    }
    let listing = pre_drop_listing(repo).await?;
    let out = run_git(Some(repo), &["stash", "drop", "stash@{0}"], DEFAULT_TIMEOUT).await?;
    Ok(drop_verdict(repo, &sha, &listing, &out).await)
}

/// The pre-drop `stash list --format=%H%x09%gs` read: the compensation arm needs a
/// raced entry's message to store it back under.
async fn pre_drop_listing(repo: &str) -> AppResult<String> {
    Ok(run_git(
        Some(repo),
        &["stash", "list", "--format=%H%x09%gs"],
        DEFAULT_TIMEOUT,
    )
    .await?
    .stdout_lossy())
}

/// The verdict on a drop that exited 0: a printed id other than `sha` means the
/// drop took a raced entry, which is stored back from `listing`.
async fn drop_verdict(repo: &str, sha: &str, listing: &str, out: &GitOutput) -> StashDropOutcome {
    let printed = dropped_sha(&out.stdout_lossy()).or_else(|| dropped_sha(&out.stderr));
    match printed {
        Some(printed) if printed != sha => restore_dropped(repo, listing, printed).await,
        // No readable id is fail-open; real-repo tests pin git's `Dropped … (<id>)`
        // line for both a top and a deeper slot.
        _ => StashDropOutcome::Dropped,
    }
}

/// The any-depth arm; the caller holds the working-tree lock. The sha never reaches
/// `git stash drop`: its CURRENT slot is read under that lock, and the printed id
/// verifies the drop took it, with a raced wrong entry stored back on top.
async fn drop_stash_at_any_depth(repo: &str, sha: &str) -> AppResult<StashDropOutcome> {
    // A failed read propagates: only a confirmed absence may report Gone.
    let Some(slot) = stash_slot_of(repo, sha).await? else {
        return Ok(StashDropOutcome::Gone);
    };
    let listing = pre_drop_listing(repo).await?;
    #[cfg(test)]
    let _ = STASH_SLOT_LOCATED_HOOK.try_with(|hook| hook());
    let target = format!("stash@{{{slot}}}");
    let out = match run_git(Some(repo), &["stash", "drop", &target], DEFAULT_TIMEOUT).await {
        Ok(out) => out,
        // A failed drop reads Moved only when the sha is now listed at another slot.
        // A sha still at `slot` keeps git's own error, as Moved's "the list changed"
        // would be false; so does an absent sha, which after our own failed drop is
        // ambiguous (an external drop, or a killed git that still finished).
        Err(err) => {
            return match stash_slot_of(repo, sha).await {
                Ok(Some(now)) if now != slot => Ok(StashDropOutcome::Moved),
                _ => Err(err),
            }
        }
    };
    Ok(drop_verdict(repo, sha, &listing, &out).await)
}

#[cfg(test)]
tokio::task_local! {
    /// Runs just after the any-depth drop's last pre-drop read, so a test can move
    /// the stack between the slot lookup and the drop.
    static STASH_SLOT_LOCATED_HOOK: std::sync::Arc<dyn Fn() + Send + Sync>;
}

/// The lowest `stash@{N}` holding `sha`, from one `git stash list` read.
async fn stash_slot_of(repo: &str, sha: &str) -> AppResult<Option<u32>> {
    let out = run_git(
        Some(repo),
        &["stash", "list", "--format=%gd%x09%H"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    stash_slot_in(&out.stdout_lossy(), sha)
}

/// The slot comes from each line's `%gd`, never its position. Two slots can hold
/// the same commit (an entry stored back twice); they are the same stash, so the
/// lowest is taken. A matching line whose slot doesn't parse fails the read rather
/// than reading as absent.
fn stash_slot_in(listing: &str, sha: &str) -> AppResult<Option<u32>> {
    let mut lowest: Option<u32> = None;
    for line in listing.lines() {
        let Some((refname, id)) = line.split_once('\t') else {
            continue;
        };
        if id != sha {
            continue;
        }
        let slot = refname
            .strip_prefix("stash@{")
            .and_then(|rest| rest.strip_suffix('}'))
            .and_then(|n| n.parse::<u32>().ok())
            .ok_or_else(|| AppError::Git {
                code: 0,
                stderr: format!("couldn't read the stash slot from {refname:?}"),
            })?;
        lowest = Some(lowest.map_or(slot, |l| l.min(slot)));
    }
    Ok(lowest)
}

/// Stores back an entry a racing drop removed, under the message `listing` (a
/// pre-drop `stash list --format=%H%x09%gs`) gave it. Moved when it is back on top,
/// RestoreFailed naming it when git refused (e.g. "is not a stash-like commit").
async fn restore_dropped(repo: &str, listing: &str, printed: String) -> StashDropOutcome {
    let message = listing
        .lines()
        .find_map(|line| {
            line.split_once('\t')
                .filter(|(id, _)| *id == printed)
                .map(|(_, msg)| msg.to_string())
        })
        .unwrap_or_else(|| "Restored by GitDesktop".to_string());
    let restore = run_git(
        Some(repo),
        &["stash", "store", "-m", &message, &printed],
        DEFAULT_TIMEOUT,
    )
    .await;
    match restore {
        Ok(_) => StashDropOutcome::Moved,
        Err(_) => StashDropOutcome::RestoreFailed {
            dropped_sha: printed,
        },
    }
}

/// 40 (SHA-1) or 64 (SHA-256) lowercase hex digits.
fn is_full_object_id(sha: &str) -> bool {
    (sha.len() == 40 || sha.len() == 64)
        && sha
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// The object id in `git stash drop`'s `Dropped <rev> (<sha>)` line, keyed on the
/// TRAILING parenthesized hex only, so either rev spelling git prints parses.
fn dropped_sha(text: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let line = line.trim_end();
        let rest = line.strip_prefix("Dropped ")?;
        let inner = rest.strip_suffix(')')?;
        let (_, sha) = inner.rsplit_once(" (")?;
        let sha = sha.to_ascii_lowercase();
        is_full_object_id(&sha).then_some(sha)
    })
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{TestGitEnv, TEST_GIT_HANG_GUARD};

    async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    /// The config-changing-stash refusal for a pull, character for character.
    #[test]
    fn the_stash_changes_config_refusal_is_the_ruled_text_for_a_pull() {
        assert_eq!(
            stash_changes_config("pull"),
            "Stashing your changes would change the Git settings this pull runs with: a file in your working tree that your Git config includes has uncommitted changes. Commit or discard those changes, then try again."
        );
    }

    /// `core.autocrlf=false` keeps every checkout/stash-pop byte-exact regardless of
    /// the machine's global git config — content assertions below depend on it.
    async fn configure(repo: &str) {
        git(repo, &["config", "core.autocrlf", "false"]).await;
        git(repo, &["config", "user.email", "t@t"]).await;
        git(repo, &["config", "user.name", "t"]).await;
    }

    async fn commit_all(repo: &str, msg: &str) {
        git(repo, &["add", "-A"]).await;
        git(repo, &["commit", "-m", msg]).await;
    }

    fn write(dir: &std::path::Path, file: &str, content: &str) {
        std::fs::write(dir.join(file), content).unwrap();
    }

    fn read(dir: &std::path::Path, file: &str) -> String {
        std::fs::read_to_string(dir.join(file)).unwrap()
    }

    fn temp(marker: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("gd-autostash-{marker}-"))
            .tempdir()
            .expect("create temp dir")
    }

    /// A repo with `a.txt`/`b.txt` committed on `main` — enough for one overlapping
    /// and one non-overlapping dirty file.
    async fn setup_repo(marker: &str) -> (tempfile::TempDir, String) {
        let dir = temp(marker);
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-b", "main"]).await;
        configure(&repo).await;
        write(dir.path(), "a.txt", "v0\n");
        write(dir.path(), "b.txt", "b0\n");
        commit_all(&repo, "base").await;
        (dir, repo)
    }

    /// Bare origin + an upstream work clone + the clone under test. Returns
    /// `(tempdir, upstream, clone)`; both work trees sit next to the bare repo.
    async fn setup_clone(marker: &str) -> (tempfile::TempDir, String, String) {
        let dir = temp(marker);
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "--bare", "-b", "main", "origin.git"]).await;
        let url = format!(
            "file://{}",
            dir.path()
                .join("origin.git")
                .to_string_lossy()
                .replace('\\', "/")
        );

        git(&root, &["init", "-b", "main", "work"]).await;
        let work_dir = dir.path().join("work");
        let work = work_dir.to_string_lossy().into_owned();
        configure(&work).await;
        write(&work_dir, "a.txt", "v0\n");
        write(&work_dir, "b.txt", "b0\n");
        commit_all(&work, "base").await;
        git(&work, &["remote", "add", "origin", &url]).await;
        git(&work, &["push", "-u", "origin", "main"]).await;

        // The clone's own checkout must be LF too, before its config exists.
        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", &url, "clone"],
        )
        .await;
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        configure(&clone).await;
        (dir, work, clone)
    }

    async fn stash_list(repo: &str) -> String {
        git(repo, &["stash", "list"]).await.trim().to_string()
    }

    async fn unmerged(repo: &str) -> String {
        git(repo, &["ls-files", "--unmerged"])
            .await
            .trim()
            .to_string()
    }

    async fn head_branch(repo: &str) -> String {
        git(repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string()
    }

    fn stderr_of(outcome: &AutostashOutcome) -> &str {
        match outcome {
            AutostashOutcome::ReapplyConflicted { stderr, .. }
            | AutostashOutcome::ReappliedWithoutStaging { stderr, .. }
            | AutostashOutcome::OpFailedRestored { stderr, .. }
            | AutostashOutcome::OpFailedStashKept { stderr, .. } => stderr,
            other => panic!("expected a failure-carrying outcome, got {other:?}"),
        }
    }

    // ---- pull -------------------------------------------------------------

    #[tokio::test]
    async fn pull_autostash_reapplies_non_overlapping_changes() {
        let (dir, work, clone) = setup_clone("pull-reapply").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_pull_autostash_core(&state, clone.clone(), "ffOnly".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(read(&clone_dir, "a.txt"), "upstream\n");
        assert_eq!(read(&clone_dir, "b.txt"), "mine\n");
        assert!(stash_list(&clone).await.is_empty());
    }

    #[tokio::test]
    async fn pull_autostash_reports_a_conflicted_reapply() {
        let (dir, work, clone) = setup_clone("pull-conflict").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        write(&dir.path().join("clone"), "a.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_pull_autostash_core(&state, clone.clone(), "ffOnly".into())
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).is_empty());
        // git keeps the entry on a conflicted pop, and the tree is left unmerged.
        assert!(!stash_list(&clone).await.is_empty());
        assert!(unmerged(&clone).await.contains("a.txt"));
    }

    #[tokio::test]
    async fn pull_autostash_on_a_clean_tree_stashes_nothing() {
        let (dir, work, clone) = setup_clone("pull-clean").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        let state = AppState::default();
        let outcome = git_pull_autostash_core(&state, clone.clone(), "ffOnly".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::NothingStashed),
            "{outcome:?}"
        );
        assert_eq!(read(&dir.path().join("clone"), "a.txt"), "upstream\n");
        assert!(stash_list(&clone).await.is_empty());
    }

    #[tokio::test]
    async fn pull_autostash_refuses_a_diverged_ff_only_pull_before_stashing() {
        let (dir, work, clone) = setup_clone("pull-restore").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        // Diverge locally so --ff-only aborts, leaving no in-progress state.
        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "b.txt", "local commit\n");
        commit_all(&clone, "local").await;
        write(&clone_dir, "b.txt", "dirty\n");

        // The app reads the divergence itself and refuses before the stash.
        let state = AppState::default();
        let err = git_pull_autostash_core(&state, clone.clone(), "ffOnly".into())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, AppError::Git { code: 128, stderr }
                if stderr == crate::git::ops::FF_ONLY_REFUSAL_LINE),
            "{err:?}"
        );
        assert_eq!(read(&clone_dir, "b.txt"), "dirty\n");
        assert!(stash_list(&clone).await.is_empty());
    }

    #[tokio::test]
    async fn pull_autostash_keeps_the_stash_when_a_rebase_conflicts() {
        let (dir, work, clone) = setup_clone("pull-rebase").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "a.txt", "mine\n");
        commit_all(&clone, "local").await;
        write(&clone_dir, "b.txt", "dirty\n");

        let state = AppState::default();
        let outcome = git_pull_autostash_core(&state, clone.clone(), "rebase".into())
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::OpFailedStashKept {
                    in_progress: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(crate::git::ops::op_state(&clone).await.unwrap().rebasing);
        assert!(!stash_list(&clone).await.is_empty());
    }

    /// The clone has PUSHED `V`, and the upstream has since force-pushed over it
    /// — the state a bare `git pull --rebase` replays out of existence. Returns
    /// the fixture guard, the clone's path, and V's sha.
    async fn setup_vaporize(marker: &str) -> (tempfile::TempDir, String, String) {
        let (dir, work, clone) = setup_clone(marker).await;
        let work_dir = dir.path().join("work");
        let clone_dir = dir.path().join("clone");

        write(&clone_dir, "v.txt", "v\n");
        commit_all(&clone, "V the victim").await;
        git(&clone, &["push"]).await;
        let victim = git(&clone, &["rev-parse", "HEAD"]).await.trim().to_string();

        git(&work, &["fetch"]).await;
        git(&work, &["reset", "--hard", "origin/main~1"]).await;
        write(&work_dir, "r.txt", "r\n");
        commit_all(&work, "teammate rewrite").await;
        git(&work, &["push", "--force"]).await;
        (dir, clone, victim)
    }

    /// Phase A runs BEFORE the stash, so a refused pull leaves the dirty tree
    /// exactly as it was — nothing stashed, nothing to settle.
    #[tokio::test]
    async fn pull_autostash_refuses_a_would_drop_before_stashing() {
        let (dir, clone, victim) = setup_vaporize("would-drop").await;
        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "b.txt", "dirty\n");

        let state = AppState::default();
        let err = git_pull_autostash_core(&state, clone.clone(), "rebase".into())
            .await
            .expect_err("a pull that would drop a pushed commit must refuse");
        assert!(
            matches!(&err, AppError::PullRebaseWouldDrop(d) if d.commits.len() == 1),
            "{err:?}"
        );
        assert!(
            stash_list(&clone).await.is_empty(),
            "the refusal comes before the stash"
        );
        assert_eq!(read(&clone_dir, "b.txt"), "dirty\n");
        assert_eq!(git(&clone, &["rev-parse", "HEAD"]).await.trim(), victim);
    }

    /// And with nothing being rewritten away, the compound behaves exactly as it
    /// did: stash, rebase, reapply.
    #[tokio::test]
    async fn pull_autostash_rebases_and_reapplies_when_nothing_would_drop() {
        let (dir, work, clone) = setup_clone("rebase-reapply").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "b.txt", "local commit\n");
        commit_all(&clone, "local").await;
        write(&clone_dir, "c.txt", "dirty\n");

        let state = AppState::default();
        let outcome = git_pull_autostash_core(&state, clone.clone(), "rebase".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(read(&clone_dir, "a.txt"), "upstream\n");
        assert_eq!(read(&clone_dir, "b.txt"), "local commit\n");
        assert_eq!(read(&clone_dir, "c.txt"), "dirty\n");
        assert!(stash_list(&clone).await.is_empty());
        // The local commit was replayed on top of the upstream one.
        assert_eq!(
            git(&clone, &["log", "--format=%s"])
                .await
                .lines()
                .take(2)
                .collect::<Vec<_>>(),
            vec!["local", "upstream"]
        );
    }

    // ---- merge ------------------------------------------------------------

    /// `main` with a `feat` branch that rewrote `a.txt`, checked out on `main`.
    async fn setup_with_feat(marker: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        git(&repo, &["switch", "-c", "feat"]).await;
        write(dir.path(), "a.txt", "feat\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "main"]).await;
        (dir, repo)
    }

    /// The stash-and-retry flows read a branch picked by name as the BRANCH, never a
    /// same-named tag. Each flow runs before any assertion, so one run shows all three.
    #[tokio::test]
    async fn autostash_flows_take_a_branch_shadowed_by_a_tag() {
        let state = AppState::default();

        // Merge: the tag sits on `main` itself, so merging it would be a no-op.
        let (dir, repo) = setup_with_feat("merge-tag-shadow").await;
        git(&repo, &["tag", "feat", "main"]).await;
        write(dir.path(), "b.txt", "mine\n");
        git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap();
        let merged = read(dir.path(), "a.txt");

        // Rebase: a `topic` off `main` replays onto the branch, not onto the tag.
        let (dir2, repo2) = setup_with_feat("rebase-tag-shadow").await;
        git(&repo2, &["tag", "feat", "main"]).await;
        let feat_tip = git(&repo2, &["rev-parse", "refs/heads/feat"]).await;
        git(&repo2, &["switch", "-c", "topic"]).await;
        write(dir2.path(), "c.txt", "topic\n");
        commit_all(&repo2, "topic").await;
        write(dir2.path(), "b.txt", "mine\n");
        git_rebase_autostash_core(&state, repo2.clone(), "feat".into(), None)
            .await
            .unwrap();
        let rebased = git(&repo2, &["rev-parse", "HEAD~1"]).await;

        // Onto: same resolution for the new base.
        let (dir3, repo3) = setup_with_feat("onto-tag-shadow").await;
        git(&repo3, &["tag", "feat", "main"]).await;
        let feat_tip3 = git(&repo3, &["rev-parse", "refs/heads/feat"]).await;
        git(&repo3, &["switch", "-c", "wrong"]).await;
        write(dir3.path(), "w.txt", "wrong\n");
        commit_all(&repo3, "wrong base").await;
        git(&repo3, &["switch", "-c", "topic"]).await;
        write(dir3.path(), "c.txt", "topic\n");
        commit_all(&repo3, "topic").await;
        write(dir3.path(), "b.txt", "mine\n");
        git_rebase_onto_autostash_core(&state, repo3.clone(), "feat".into(), "wrong".into())
            .await
            .unwrap();
        let onto = git(&repo3, &["rev-parse", "HEAD~1"]).await;

        assert_eq!(
            (merged, rebased, onto),
            ("feat\n".to_string(), feat_tip, feat_tip3)
        );
    }

    /// A branch literally named `stash` stays the branch: the autostash's own push
    /// mints `refs/stash`, which a bare `stash` resolves to first (refs/<name> is
    /// checked before refs/heads), so the name is read only after that push.
    #[tokio::test]
    async fn merge_autostash_takes_a_branch_named_stash() {
        let (dir, repo) = setup_repo("merge-branch-named-stash").await;
        git(&repo, &["switch", "-c", "stash"]).await;
        write(dir.path(), "s.txt", "branch\n");
        commit_all(&repo, "stash branch work").await;
        let branch_tip = git(&repo, &["rev-parse", "refs/heads/stash"]).await;
        git(&repo, &["switch", "main"]).await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "stash".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, branch_tip);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
    }

    /// `topic`, one commit after `from`, checked out with an edit and a new file. Beside it is a
    /// branch named `stash`, one commit after `main`. No stash is there yet.
    async fn setup_topic_beside_stash(marker: &str, from: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        git(&repo, &["switch", "-c", "stash"]).await;
        write(dir.path(), "s.txt", "branch\n");
        commit_all(&repo, "stash branch work").await;
        git(&repo, &["switch", from]).await;
        git(&repo, &["switch", "-c", "topic"]).await;
        write(dir.path(), "c.txt", "topic\n");
        commit_all(&repo, "topic").await;
        write(dir.path(), "b.txt", "mine\n");
        write(dir.path(), "new.txt", "new\n");
        assert!(stash_list(&repo).await.is_empty());
        (dir, repo)
    }

    /// The one commit of `topic` is on the commit `base`, none of a stash's is, and the changes
    /// are back.
    async fn assert_topic_is_on(dir: &Path, repo: &str, base: &str, outcome: AutostashOutcome) {
        let subjects = git(repo, &["log", "--format=%s"]).await;
        let of_a_stash = ["WIP on", "index on", "untracked files on"];
        let is_of_a_stash = |subject: &str| of_a_stash.iter().any(|lead| subject.starts_with(lead));
        assert!(!subjects.lines().any(is_of_a_stash), "{subjects}");
        assert_eq!(subjects.lines().next(), Some("topic"), "{subjects}");
        assert_eq!(git(repo, &["rev-parse", "HEAD~1"]).await, base);
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(read(dir, "b.txt"), "mine\n");
        assert_eq!(read(dir, "new.txt"), "new\n");
    }

    /// As [`merge_autostash_takes_a_branch_named_stash`].
    #[tokio::test]
    async fn rebase_autostash_takes_a_branch_named_stash() {
        let (dir, repo) = setup_topic_beside_stash("rebase-branch-named-stash", "main").await;
        let state = AppState::default();
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "stash".into(), None).await;
        let tip = git(&repo, &["rev-parse", "refs/heads/stash"]).await;
        assert_topic_is_on(dir.path(), &repo, &tip, outcome.unwrap()).await;
    }

    /// As [`merge_autostash_takes_a_branch_named_stash`], for the new base.
    #[tokio::test]
    async fn rebase_onto_autostash_takes_a_new_base_named_stash() {
        let (dir, repo) = setup_topic_beside_stash("onto-new-base-stash", "main").await;
        let (state, onto, from) = (AppState::default(), "stash".into(), "main".into());
        let outcome = git_rebase_onto_autostash_core(&state, repo.clone(), onto, from).await;
        let tip = git(&repo, &["rev-parse", "refs/heads/stash"]).await;
        assert_topic_is_on(dir.path(), &repo, &tip, outcome.unwrap()).await;
    }

    /// As [`merge_autostash_takes_a_branch_named_stash`], for the old base.
    #[tokio::test]
    async fn rebase_onto_autostash_takes_an_old_base_named_stash() {
        let (dir, repo) = setup_topic_beside_stash("onto-old-base-stash", "stash").await;
        let (state, onto, from) = (AppState::default(), "main".into(), "stash".into());
        let outcome = git_rebase_onto_autostash_core(&state, repo.clone(), onto, from).await;
        let tip = git(&repo, &["rev-parse", "refs/heads/main"]).await;
        assert_topic_is_on(dir.path(), &repo, &tip, outcome.unwrap()).await;
    }

    #[tokio::test]
    async fn merge_autostash_reapplies_non_overlapping_changes() {
        let (dir, repo) = setup_with_feat("merge-reapply").await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    #[tokio::test]
    async fn merge_autostash_reports_a_conflicted_reapply() {
        let (dir, repo) = setup_with_feat("merge-conflict").await;
        write(dir.path(), "a.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stash_list(&repo).await.is_empty());
        assert!(unmerged(&repo).await.contains("a.txt"));
        // The sha names the entry git kept: the backup the banner offers to drop.
        let AutostashOutcome::ReapplyConflicted {
            stash_sha,
            holds_staged,
            ..
        } = &outcome
        else {
            unreachable!();
        };
        assert!(!holds_staged, "nothing was staged");
        let kept = git(&repo, &["rev-parse", "refs/stash"]).await;
        assert_eq!(stash_sha.as_deref(), Some(kept.trim()));
    }

    #[tokio::test]
    async fn merge_autostash_on_a_clean_tree_stashes_nothing() {
        let (dir, repo) = setup_with_feat("merge-clean").await;

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::NothingStashed),
            "{outcome:?}"
        );
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
    }

    #[tokio::test]
    async fn merge_autostash_restores_changes_when_the_merge_is_rejected() {
        let (dir, repo) = setup_with_feat("merge-restore").await;
        write(dir.path(), "b.txt", "dirty\n");

        let state = AppState::default();
        // An unknown ref fails the merge outright — no MERGE_HEAD to protect.
        let outcome = git_merge_autostash_core(&state, repo.clone(), "nope".into())
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::OpFailedRestored { .. }),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "dirty\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// `main` whose tracked `shared.gitconfig`, included into `.git/config`, sets
    /// `branch.main.mergeoptions = --allow-unrelated-histories`, under an uncommitted edit
    /// that sets `--no-ff` instead; an ignored `local.cfg` holding `SECRET`; and an
    /// unrelated branch `other` that tracks `local.cfg`.
    async fn setup_join_after_the_stash(marker: &str) -> (tempfile::TempDir, String) {
        let dir = temp(marker);
        let repo = dir.path().to_string_lossy().into_owned();
        let shared = |word: &str| format!("[branch \"main\"]\n\tmergeoptions = {word}\n");
        git(&repo, &["init", "-b", "main"]).await;
        configure(&repo).await;
        write(dir.path(), ".gitignore", "local.cfg\n");
        write(
            dir.path(),
            "shared.gitconfig",
            &shared("--allow-unrelated-histories"),
        );
        commit_all(&repo, "base").await;
        git(&repo, &["checkout", "-q", "--orphan", "other"]).await;
        git(&repo, &["rm", "-rq", "--cached", "."]).await;
        std::fs::remove_file(dir.path().join(".gitignore")).unwrap();
        std::fs::remove_file(dir.path().join("shared.gitconfig")).unwrap();
        write(dir.path(), "local.cfg", "THEIRS\n");
        commit_all(&repo, "unrelated").await;
        git(&repo, &["checkout", "-q", "main"]).await;
        write(dir.path(), "local.cfg", "SECRET\n");
        git(&repo, &["config", "include.path", "../shared.gitconfig"]).await;
        write(dir.path(), "shared.gitconfig", &shared("--no-ff"));
        (dir, repo)
    }

    /// The merge route: the ignored-file check skips `other` as git would refuse it
    /// before the stash; the stash puts back the config that lets git join it, so the
    /// merge must not run.
    #[tokio::test]
    async fn merge_autostash_refuses_a_stash_that_changes_the_config() {
        let (dir, repo) = setup_join_after_the_stash("merge-unrelated-pin").await;
        let head = git(&repo, &["rev-parse", "HEAD"]).await;

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "other".into())
            .await
            .unwrap();
        assert_eq!(read(dir.path(), "local.cfg"), "SECRET\n", "{outcome:?}");
        let AutostashOutcome::OpFailedRestored { stderr, .. } = &outcome else {
            panic!("expected the config refusal, restored: {outcome:?}");
        };
        assert_eq!(stderr, &stash_changes_config("merge"));
        assert!(!crate::git::ops::op_in_progress(&repo).await);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, head);
        assert!(read(dir.path(), "shared.gitconfig").contains("--no-ff"));
        assert!(stash_list(&repo).await.is_empty());
    }

    /// Commits `mm.txt` and `gone.txt`, then leaves `mm.txt` staged in part (`MM`), a
    /// staged new `new.txt`, `gone.txt` staged as deleted and an untracked `loose.txt`.
    /// Answers the `status --porcelain=v1 -z` bytes those changes print.
    async fn stage_mixed(repo: &str) -> String {
        commit_mixed_base(repo).await;
        edit_mixed(repo).await
    }

    /// [`stage_mixed`]'s commit alone, for a test that branches before the edits.
    async fn commit_mixed_base(repo: &str) {
        let dir = std::path::Path::new(repo);
        write(dir, "mm.txt", "committed\n");
        write(dir, "gone.txt", "gone\n");
        git(repo, &["add", "mm.txt", "gone.txt"]).await;
        git(repo, &["commit", "-qm", "mixed base"]).await;
    }

    /// [`stage_mixed`]'s edits over [`commit_mixed_base`].
    async fn edit_mixed(repo: &str) -> String {
        let dir = std::path::Path::new(repo);
        write(dir, "mm.txt", "staged\n");
        write(dir, "new.txt", "new\n");
        git(repo, &["add", "mm.txt", "new.txt"]).await;
        git(repo, &["rm", "-q", "gone.txt"]).await;
        write(dir, "mm.txt", "worktree\n");
        write(dir, "loose.txt", "loose\n");
        git(repo, &["status", "--porcelain=v1", "-z"]).await
    }

    /// The config refusal puts the changes back as they were, so the staged half of
    /// every change is staged again.
    #[tokio::test]
    async fn merge_autostash_config_refusal_restores_the_index() {
        let (dir, repo) = setup_join_after_the_stash("merge-config-index").await;
        let status = stage_mixed(&repo).await;
        let head = git(&repo, &["rev-parse", "HEAD"]).await;

        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "other".into())
            .await
            .unwrap();
        assert_eq!(
            git(&repo, &["status", "--porcelain=v1", "-z"]).await,
            status,
            "{outcome:?}"
        );
        assert_eq!(git(&repo, &["show", ":mm.txt"]).await, "staged\n");
        assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, head);
        let AutostashOutcome::OpFailedRestored { stderr, .. } = &outcome else {
            panic!("expected the config refusal, restored: {outcome:?}");
        };
        assert_eq!(stderr, &stash_changes_config("merge"));
    }

    /// A put-back git refuses (a change planted in the stashed file just before it) keeps
    /// the entry and reports it kept.
    #[tokio::test]
    async fn merge_autostash_config_refusal_keeps_a_stash_it_cannot_pop() {
        let (dir, repo) = setup_join_after_the_stash("merge-config-kept").await;
        stage_mixed(&repo).await;
        let head = git(&repo, &["rev-parse", "HEAD"]).await;
        let planted = dir.path().join("mm.txt");
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                std::fs::write(&planted, "planted\n").unwrap();
            }
        });

        let outcome = crate::git::runner::GIT_SPAWN_LOG
            .scope(
                hook,
                git_merge_autostash_core(&AppState::default(), repo.clone(), "other".into()),
            )
            .await
            .unwrap();
        assert_eq!(stash_list(&repo).await.lines().count(), 1, "{outcome:?}");
        assert_eq!(read(dir.path(), "mm.txt"), "planted\n");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, head);
        let stderr = kept_after_failure(&outcome, Kept::WithStaged);
        let why = stderr.strip_prefix(&stash_changes_config("merge"));
        let why = why.expect("the refusal leads");
        assert!(why.starts_with('\n') && why.contains("mm.txt"), "{stderr}");
        assert_eq!(why.lines().last(), Some(STAGED_IN_STASH));
    }

    #[tokio::test]
    async fn merge_autostash_keeps_the_stash_when_the_merge_conflicts() {
        for staged in [true, false] {
            let (dir, repo) = setup_with_feat("merge-kept").await;
            write(dir.path(), "a.txt", "main\n");
            commit_all(&repo, "main side").await;
            write(dir.path(), "b.txt", "dirty\n");
            if staged {
                git(&repo, &["add", "b.txt"]).await;
            }

            let state = AppState::default();
            let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
                .await
                .unwrap();
            let AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: true,
                holds_staged,
                restored: false,
                unidentified: false,
                lost_stash: None,
            } = &outcome
            else {
                panic!("expected the open merge, stash kept: {outcome:?}");
            };
            assert_eq!(*holds_staged, staged);
            // A conflicted merge reports on stdout only, so the payload proves the
            // stderr-empty fallback works.
            assert!(stderr.contains("CONFLICT"));
            assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
            assert!(!stash_list(&repo).await.is_empty());
        }
    }

    // ---- rebase -----------------------------------------------------------

    #[tokio::test]
    async fn rebase_autostash_reapplies_non_overlapping_changes() {
        let (dir, repo) = setup_with_feat("rebase-reapply").await;
        // Plain `rebase` refuses on a dirty `b.txt` even though the replay never
        // touches it — the gap this compound closes.
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "feat".into(), None)
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    #[tokio::test]
    async fn rebase_autostash_reports_a_conflicted_reapply() {
        let (dir, repo) = setup_with_feat("rebase-conflict").await;
        write(dir.path(), "a.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "feat".into(), None)
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stash_list(&repo).await.is_empty());
        assert!(unmerged(&repo).await.contains("a.txt"));
    }

    #[tokio::test]
    async fn rebase_autostash_on_a_clean_tree_stashes_nothing() {
        let (dir, repo) = setup_with_feat("rebase-clean").await;

        let state = AppState::default();
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "feat".into(), None)
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::NothingStashed),
            "{outcome:?}"
        );
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    #[tokio::test]
    async fn rebase_autostash_restores_changes_when_the_rebase_is_rejected() {
        let (dir, repo) = setup_with_feat("rebase-restore").await;
        write(dir.path(), "b.txt", "dirty\n");

        let state = AppState::default();
        // An unknown upstream fails before any replay starts — nothing in progress.
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "nope".into(), None)
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::OpFailedRestored { .. }),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "dirty\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    #[tokio::test]
    async fn rebase_autostash_keeps_the_stash_when_the_rebase_conflicts() {
        let (dir, repo) = setup_with_feat("rebase-kept").await;
        write(dir.path(), "a.txt", "main\n");
        commit_all(&repo, "main side").await;
        write(dir.path(), "b.txt", "dirty\n");

        let state = AppState::default();
        let outcome = git_rebase_autostash_core(&state, repo.clone(), "feat".into(), None)
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::OpFailedStashKept {
                    in_progress: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        // A conflicted rebase splits its report across both streams, so the
        // combined shaping has to carry the stdout half too.
        let stderr = stderr_of(&outcome);
        assert!(stderr.contains("could not apply"), "{stderr}");
        assert!(stderr.contains("CONFLICT ("), "{stderr}");
        assert!(crate::git::ops::op_state(&repo).await.unwrap().rebasing);
        assert!(!stash_list(&repo).await.is_empty());
    }

    /// `topic` branched off `wrong` when it meant to sit on `main` — the shape
    /// `rebase --onto main wrong` fixes, replaying `topic`'s own commit only.
    async fn setup_with_wrong_base(marker: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        git(&repo, &["switch", "-c", "wrong"]).await;
        write(dir.path(), "c.txt", "wrong base\n");
        commit_all(&repo, "wrong base work").await;
        git(&repo, &["switch", "-c", "topic"]).await;
        write(dir.path(), "d.txt", "topic\n");
        commit_all(&repo, "topic work").await;
        (dir, repo)
    }

    #[tokio::test]
    async fn rebase_onto_autostash_reapplies_and_drops_the_old_base() {
        let (dir, repo) = setup_with_wrong_base("rebase-onto-reapply").await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome =
            git_rebase_onto_autostash_core(&state, repo.clone(), "main".into(), "wrong".into())
                .await
                .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        // `topic`'s own commit moved; the wrong base's did not come along.
        assert_eq!(read(dir.path(), "d.txt"), "topic\n");
        assert!(!dir.path().join("c.txt").exists());
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    // ---- a confirmed rebase's pin -------------------------------------------

    /// `setup_repo` plus an orphan branch `alien` that shares no commit with `main`.
    async fn setup_unrelated(marker: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        git(&repo, &["switch", "-q", "--orphan", "alien"]).await;
        write(dir.path(), "alien.txt", "alien\n");
        commit_all(&repo, "alien root").await;
        git(&repo, &["switch", "-q", "main"]).await;
        (dir, repo)
    }

    /// Every ref, HEAD, the index and the working tree.
    async fn repo_snapshot(repo: &str) -> String {
        let mut parts = Vec::new();
        for args in [
            &["for-each-ref", "--format=%(refname) %(objectname)"][..],
            &["ls-files", "--stage"],
            &["status", "--porcelain=v1", "--untracked-files=all"],
            &["diff"],
            &["symbolic-ref", "-q", "HEAD"],
            &["rev-parse", "HEAD"],
        ] {
            let out = run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            parts.push(format!("{}: {}", out.code, out.stdout_lossy()));
        }
        parts.join("\n")
    }

    async fn verdict_pin(repo: &str) -> RebasePin {
        crate::git::ops::git_merge_ancestry(repo.to_string(), "alien".into())
            .await
            .unwrap()
            .pin
            .expect("an unrelated verdict carries its pin")
    }

    async fn rebase_pick(
        repo: &str,
        branch: &str,
        pin: Option<RebasePin>,
    ) -> AppResult<AutostashOutcome> {
        git_rebase_autostash_core(&AppState::default(), repo.to_string(), branch.into(), pin).await
    }

    /// [`rebase_pick`] under a [`crate::git::runner::GIT_SPAWN_LOG`] scope, with every argv
    /// it spawned.
    async fn rebase_pick_logged(
        repo: &str,
        branch: &str,
        pin: Option<RebasePin>,
    ) -> (AppResult<AutostashOutcome>, Vec<Vec<String>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, rebase_pick(repo, branch, pin))
            .await;
        let spawned = seen.lock().unwrap().clone();
        (result, spawned)
    }

    /// No logged argv names `stash`, at any position, in a log that recorded the core's
    /// HEAD read, so an empty log never passes.
    fn assert_no_stash_run(spawned: &[Vec<String>]) {
        assert!(
            spawned
                .iter()
                .any(|argv| argv == &["symbolic-ref", "-q", "HEAD"]),
            "the log recorded the core's run: {spawned:?}"
        );
        assert!(
            !spawned.iter().any(|argv| argv.iter().any(|a| a == "stash")),
            "{spawned:?}"
        );
    }

    async fn ancestor_exit(repo: &str, ancestor: &str, descendant: &str) -> i32 {
        run_git_raw(
            Some(repo),
            &["merge-base", "--is-ancestor", ancestor, descendant],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
    }

    async fn rev(repo: &str, name: &str) -> String {
        git(repo, &["rev-parse", name]).await.trim().to_string()
    }

    async fn rev_count(repo: &str, args: &[&str]) -> usize {
        let mut argv = vec!["rev-list", "--count"];
        argv.extend_from_slice(args);
        git(repo, &argv).await.trim().parse().unwrap()
    }

    fn assert_pin_stale(result: AppResult<AutostashOutcome>, reason: &str) {
        match result {
            Err(AppError::Command(message)) => assert_eq!(
                message,
                format!("{}:{reason}", crate::git::ops::REBASE_PIN_STALE)
            ),
            other => panic!("expected the {reason} refusal, got {other:?}"),
        }
    }

    fn assert_reapplied(outcome: AppResult<AutostashOutcome>) {
        let outcome = outcome.unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
    }

    /// A stale HEAD refuses before the stash: nothing is stashed and the change stays.
    #[tokio::test]
    async fn rebase_autostash_refuses_a_stale_head_before_stashing() {
        let (dir, repo) = setup_unrelated("pin-stash-head").await;
        let pin = verdict_pin(&repo).await;
        git(&repo, &["switch", "-qc", "other"]).await;
        write(dir.path(), "b.txt", "mine\n");
        let before = repo_snapshot(&repo).await;

        let (pinned, spawned) = rebase_pick_logged(&repo, "alien", Some(pin)).await;
        assert_eq!(repo_snapshot(&repo).await, before);
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert_pin_stale(pinned, "head");
        // A stash pushed and popped leaves every read above unchanged; only the log tells.
        assert_no_stash_run(&spawned);

        assert_eq!(ancestor_exit(&repo, "refs/heads/alien", "HEAD").await, 1);
        assert_reapplied(rebase_pick(&repo, "alien", None).await);
        assert_eq!(
            ancestor_exit(&repo, "refs/heads/alien", "refs/heads/other").await,
            0
        );
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// A moved target refuses before the stash: nothing is stashed and the change stays.
    #[tokio::test]
    async fn rebase_autostash_refuses_a_moved_target_before_stashing() {
        let (dir, repo) = setup_unrelated("pin-stash-onto").await;
        git(&repo, &["switch", "-qc", "moved", "alien"]).await;
        write(dir.path(), "moved.txt", "m\n");
        commit_all(&repo, "moved").await;
        git(&repo, &["switch", "-q", "main"]).await;
        let pin = verdict_pin(&repo).await;
        let moved = rev(&repo, "refs/heads/moved").await;
        git(&repo, &["branch", "-f", "alien", &moved]).await;
        write(dir.path(), "b.txt", "mine\n");
        let before = repo_snapshot(&repo).await;

        let (pinned, spawned) = rebase_pick_logged(&repo, "alien", Some(pin)).await;
        assert_eq!(repo_snapshot(&repo).await, before);
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert_pin_stale(pinned, "onto-moved");
        assert_no_stash_run(&spawned);

        assert_eq!(ancestor_exit(&repo, &moved, "HEAD").await, 1);
        assert_reapplied(rebase_pick(&repo, "alien", None).await);
        assert_eq!(ancestor_exit(&repo, &moved, "HEAD").await, 0);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// `setup_unrelated` whose `main` holds a `--no-ff` merge of a side branch, with
    /// `rebase.rebaseMerges` set to `value` (unset for `None`).
    async fn merge_holding_unrelated_repo(
        marker: &str,
        value: Option<&str>,
    ) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_unrelated(marker).await;
        git(&repo, &["switch", "-qc", "side"]).await;
        write(dir.path(), "side.txt", "s\n");
        commit_all(&repo, "side").await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(dir.path(), "main.txt", "m\n");
        commit_all(&repo, "main").await;
        git(
            &repo,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
        )
        .await;
        if let Some(value) = value {
            git(&repo, &["config", "rebase.rebaseMerges", value]).await;
        }
        (dir, repo)
    }

    /// At least one logged argv holds an element `rebase`, at any position, and every such
    /// argv is exactly `want` and names the picked branch in neither of `names`.
    fn assert_rebase_argv(spawned: &[Vec<String>], want: &[&str], names: [&str; 2]) {
        let runs: Vec<&Vec<String>> = spawned
            .iter()
            .filter(|argv| argv.iter().any(|a| a == "rebase"))
            .collect();
        assert!(!runs.is_empty(), "{spawned:?}");
        for argv in runs {
            assert_eq!(argv.as_slice(), want, "{spawned:?}");
            assert!(
                !argv.iter().any(|a| names.contains(&a.as_str())),
                "{argv:?}"
            );
        }
    }

    /// The stash route's twin of ops.rs `pinned_rebase_follows_rebase_merges`, with a
    /// dirty `b.txt` the replay leaves as it was.
    async fn pinned_rebase_autostash_follows_rebase_merges(
        marker: &str,
        value: Option<&str>,
        flag: &str,
        replays: usize,
        merges: usize,
        flagless_noop: bool,
    ) {
        let (dir, repo) = merge_holding_unrelated_repo(&format!("{marker}-flag"), value).await;
        let answer = crate::git::ops::git_merge_ancestry(repo.clone(), "alien".into())
            .await
            .unwrap();
        assert_eq!(answer.replay_count, Some(replays));
        let pin = answer.pin.expect("an unrelated verdict carries its pin");
        let onto = pin.onto_tip.clone();
        write(dir.path(), "b.txt", "mine\n");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, rebase_pick(&repo, "alien", Some(pin)))
            .await;
        let spawned = seen.lock().unwrap().clone();
        assert_reapplied(result);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(ancestor_exit(&repo, &onto, "HEAD").await, 0);
        let range = format!("{onto}..HEAD");
        assert_eq!(rev_count(&repo, &[&range]).await, replays);
        assert_eq!(rev_count(&repo, &["--merges", &range]).await, merges);

        // A flagless rebase reads `rebase.rebaseMerges` from git 2.41; an older one treats
        // every value as unset, which only the unset and false rows expect.
        let as_unset = matches!(value, None | Some("false"));
        let what = "a flagless rebase.rebaseMerges";
        if as_unset || crate::git::remote::git_at_least(marker, (2, 41), what).await {
            let (twin_dir, twin) =
                merge_holding_unrelated_repo(&format!("{marker}-none"), value).await;
            let twin_onto = rev(&twin, "refs/heads/alien").await;
            let twin_head = rev(&twin, "HEAD").await;
            write(twin_dir.path(), "b.txt", "mine\n");
            assert_reapplied(rebase_pick(&twin, "alien", None).await);
            assert_eq!(read(twin_dir.path(), "b.txt"), "mine\n");
            if flagless_noop {
                assert_eq!(rev(&twin, "HEAD").await, twin_head);
                assert_eq!(ancestor_exit(&twin, &twin_onto, "HEAD").await, 1);
            } else {
                assert_eq!(ancestor_exit(&twin, &twin_onto, "HEAD").await, 0);
                let range = format!("{twin_onto}..HEAD");
                assert_eq!(rev_count(&twin, &[&range]).await, replays);
                assert_eq!(rev_count(&twin, &["--merges", &range]).await, merges);
            }
        }

        assert_rebase_argv(
            &spawned,
            &["-c", "core.editor=true", "rebase", flag, &onto],
            ["alien", "refs/heads/alien"],
        );
    }

    #[tokio::test]
    async fn rebase_autostash_pinned_with_rebase_merges_unset_drops_the_merge() {
        pinned_rebase_autostash_follows_rebase_merges(
            "pin-rm-unset",
            None,
            crate::git::pull_guard::NO_REPLAY_MERGES_FLAG,
            3,
            0,
            false,
        )
        .await;
    }

    #[tokio::test]
    async fn rebase_autostash_pinned_with_rebase_merges_false_drops_the_merge() {
        pinned_rebase_autostash_follows_rebase_merges(
            "pin-rm-false",
            Some("false"),
            crate::git::pull_guard::NO_REPLAY_MERGES_FLAG,
            3,
            0,
            false,
        )
        .await;
    }

    #[tokio::test]
    async fn rebase_autostash_pinned_with_rebase_merges_true_recreates_the_merge() {
        pinned_rebase_autostash_follows_rebase_merges(
            "pin-rm-true",
            Some("true"),
            crate::git::pull_guard::REPLAY_MERGES_FLAG,
            4,
            1,
            true,
        )
        .await;
    }

    #[tokio::test]
    async fn rebase_autostash_pinned_with_rebase_cousins_recreates_the_merge() {
        pinned_rebase_autostash_follows_rebase_merges(
            "pin-rm-cousins",
            Some("rebase-cousins"),
            crate::git::pull_guard::REPLAY_MERGES_FLAG,
            4,
            1,
            false,
        )
        .await;
    }

    #[tokio::test]
    async fn rebase_autostash_pinned_with_no_rebase_cousins_recreates_the_merge() {
        pinned_rebase_autostash_follows_rebase_merges(
            "pin-rm-no-cousins",
            Some("no-rebase-cousins"),
            crate::git::pull_guard::REPLAY_MERGES_FLAG,
            4,
            1,
            true,
        )
        .await;
    }

    /// A pinned pair that shares a commit runs flagless by commit id: under
    /// `rebase.rebaseMerges=true` the recreated merge's side keeps its fork below the
    /// target.
    #[tokio::test]
    async fn rebase_autostash_runs_a_related_pinned_pair_without_the_flag() {
        let (dir, repo) = setup_repo("pin-related").await;
        git(&repo, &["config", "rebase.rebaseMerges", "true"]).await;
        write(dir.path(), "r1.txt", "1\n");
        commit_all(&repo, "r1").await;
        git(&repo, &["switch", "-qc", "tgt"]).await;
        write(dir.path(), "tgt.txt", "t\n");
        commit_all(&repo, "tgt").await;
        git(&repo, &["switch", "-qc", "side", "main~1"]).await;
        write(dir.path(), "side.txt", "s\n");
        commit_all(&repo, "side").await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(dir.path(), "r2.txt", "2\n");
        commit_all(&repo, "r2").await;
        git(
            &repo,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
        )
        .await;
        let pin = RebasePin {
            head_branch: Some("main".into()),
            head_tip: rev(&repo, "HEAD").await,
            onto_tip: rev(&repo, "refs/heads/tgt").await,
        };
        let onto = pin.onto_tip.clone();
        assert_eq!(ancestor_exit(&repo, &onto, "HEAD").await, 1);
        let relation = run_git_raw(
            Some(&repo),
            &["merge-base", &pin.head_tip, &pin.onto_tip],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(relation.code, 0);
        write(dir.path(), "b.txt", "mine\n");

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, rebase_pick(&repo, "tgt", Some(pin)))
            .await;
        let spawned = seen.lock().unwrap().clone();
        assert_reapplied(result);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(ancestor_exit(&repo, &onto, "HEAD").await, 0);
        // The merge shape rests on git reading `rebase.rebaseMerges`, which it does from 2.41.
        let what = "a flagless rebase.rebaseMerges";
        if crate::git::remote::git_at_least("pin-related", (2, 41), what).await {
            let parents = git(&repo, &["rev-list", "--parents", "-n", "1", "HEAD"]).await;
            assert_eq!(parents.split_whitespace().count(), 3, "{parents}");
            assert_eq!(ancestor_exit(&repo, &onto, "HEAD^2").await, 1);
        }
        assert_rebase_argv(
            &spawned,
            &["-c", "core.editor=true", "rebase", &onto],
            ["tgt", "refs/heads/tgt"],
        );
    }

    /// A pin whose ids arrive upper-cased is read as the lowercase ids git prints: the
    /// rebase lands on the pinned commit and the dirty change comes back.
    #[tokio::test]
    async fn rebase_autostash_reads_an_upper_cased_pin_as_its_commits() {
        let (dir, repo) = setup_unrelated("pin-upper").await;
        let verdict = verdict_pin(&repo).await;
        let onto = verdict.onto_tip.clone();
        let pin = RebasePin {
            head_branch: verdict.head_branch.clone(),
            head_tip: verdict.head_tip.to_ascii_uppercase(),
            onto_tip: verdict.onto_tip.to_ascii_uppercase(),
        };
        assert_ne!(pin.head_tip, verdict.head_tip);
        assert_ne!(pin.onto_tip, verdict.onto_tip);
        write(dir.path(), "b.txt", "mine\n");

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, rebase_pick(&repo, "alien", Some(pin)))
            .await;
        let spawned = seen.lock().unwrap().clone();
        assert_reapplied(result);
        assert_eq!(ancestor_exit(&repo, &onto, "HEAD").await, 0);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
        assert_rebase_argv(
            &spawned,
            &[
                "-c",
                "core.editor=true",
                "rebase",
                crate::git::pull_guard::NO_REPLAY_MERGES_FLAG,
                &onto,
            ],
            ["alien", "refs/heads/alien"],
        );
    }

    /// A pinned pair whose relation cannot be read returns that read's failure before the
    /// stash, and runs no rebase.
    #[tokio::test]
    async fn rebase_autostash_returns_a_failed_relation_read_before_stashing() {
        let (dir, repo) = setup_unrelated("pin-relation-fails").await;
        write(dir.path(), "c.txt", "c\n");
        commit_all(&repo, "second").await;
        let pin = verdict_pin(&repo).await;
        let parent = rev(&repo, "HEAD~1").await;
        let loose = dir
            .path()
            .join(".git/objects")
            .join(&parent[..2])
            .join(&parent[2..]);
        assert!(loose.is_file(), "{}", loose.display());
        // Renamed out, not deleted: object files are read-only on Windows. Under `.git`,
        // neither status nor a stash with untracked files sees it.
        std::fs::rename(&loose, dir.path().join(".git/parent.object")).unwrap();
        let head_read = run_git_raw(
            Some(&repo),
            &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(head_read.code, 0);
        let relation = run_git_raw(
            Some(&repo),
            &["merge-base", &pin.head_tip, &pin.onto_tip],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert!(!matches!(relation.code, 0 | 1), "{}", relation.code);
        write(dir.path(), "b.txt", "mine\n");
        let before = repo_snapshot(&repo).await;

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, rebase_pick(&repo, "alien", Some(pin)))
            .await;
        let spawned = seen.lock().unwrap().clone();
        assert_eq!(repo_snapshot(&repo).await, before);
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(!dir.path().join(".git/rebase-merge").exists());
        assert!(!dir.path().join(".git/rebase-apply").exists());
        assert!(
            !spawned
                .iter()
                .any(|argv| argv.iter().any(|a| a == "rebase")),
            "{spawned:?}"
        );
        match result {
            Err(AppError::Git { code, .. }) => assert_eq!(code, relation.code),
            other => panic!("expected the relation read's failure, got {other:?}"),
        }
    }

    // ---- switch -----------------------------------------------------------

    /// [`git_switch_autostash`] as it is without `no_guess`.
    async fn git_switch_autostash_core(
        state: &AppState,
        repo_path: String,
        name: String,
        remote: Option<String>,
        reapply: bool,
    ) -> AppResult<AutostashOutcome> {
        switch_autostash(state, repo_path, name, remote, reapply, false).await
    }

    async fn switch_without_guessing(repo: &str, name: &str) -> AppResult<AutostashOutcome> {
        let state = AppState::default();
        switch_autostash(&state, repo.into(), name.into(), None, true, true).await
    }

    /// A repository with a change in `b.txt` whose remote `fork` has `feat/a`, and
    /// `feat/a` itself when `local`.
    async fn fork_has_the_branch(marker: &str, local: bool) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        for remote in ["origin", "fork"] {
            git(&repo, &["remote", "add", remote, &repo]).await;
        }
        git(&repo, &["update-ref", "refs/remotes/fork/feat/a", "HEAD"]).await;
        if local {
            git(&repo, &["branch", "--no-track", "feat/a"]).await;
        }
        write(dir.path(), "b.txt", "mine\n");
        (dir, repo)
    }

    #[tokio::test]
    async fn switch_autostash_guesses_from_a_remote_unless_told_not_to() {
        let (dir, repo) = fork_has_the_branch("switch-no-guess", false).await;
        let before = repo_snapshot(&repo).await;
        let config = read(dir.path(), ".git/config");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock().unwrap().push(args.join(" "));
        });
        let refused = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, switch_without_guessing(&repo, "feat/a"))
            .await;
        assert!(
            matches!(&refused, Err(AppError::InvalidArgument(message)) if message ==
                "\"feat/a\" is no longer a local branch, so nothing was checked out. Try again to look for it on the remote."),
            "{refused:?}"
        );
        assert_eq!(repo_snapshot(&repo).await, before);
        assert_eq!(read(dir.path(), ".git/config"), config);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert_eq!(stash_list(&repo).await, "");
        let spawned = seen.lock().unwrap().clone();
        assert!(
            !spawned.iter().any(|args| args.starts_with("stash")),
            "nothing is stashed and popped for nothing: {spawned:?}"
        );

        let state = AppState::default();
        let guessed = git_switch_autostash_core(&state, repo.clone(), "feat/a".into(), None, true)
            .await
            .expect("today's guess");
        assert!(
            matches!(guessed, AutostashOutcome::Reapplied { .. }),
            "{guessed:?}"
        );
        assert_eq!(head_branch(&repo).await, "feat/a");
        assert_eq!(
            git(&repo, &["config", "branch.feat/a.remote"]).await.trim(),
            "fork"
        );
    }

    /// The branch goes once we have looked: from then on only git can refuse the guess, and
    /// the stashed changes come back.
    #[tokio::test]
    async fn switch_autostash_without_guessing_holds_when_the_branch_goes_before_the_switch() {
        let (dir, repo) = fork_has_the_branch("switch-no-guess-late", true).await;
        let loose = dir.path().join(".git/refs/heads/feat/a");
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if args.first() == Some(&"switch") {
                std::fs::remove_file(&loose).unwrap();
            }
        });
        let outcome = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, switch_without_guessing(&repo, "feat/a"))
            .await
            .unwrap();
        assert!(
            matches!(&outcome, AutostashOutcome::OpFailedRestored { stderr, .. }
                if stderr.contains("invalid reference: feat/a")),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&repo).await, "main");
        assert_eq!(git(&repo, &["for-each-ref", "refs/heads/feat"]).await, "");
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert_eq!(stash_list(&repo).await, "");
    }

    #[tokio::test]
    async fn switch_autostash_without_guessing_switches_to_a_local_branch() {
        for dirty in [true, false] {
            let (dir, repo) = fork_has_the_branch("switch-no-guess-local", true).await;
            if !dirty {
                write(dir.path(), "b.txt", "b0\n");
            }
            let text = read(dir.path(), "b.txt");
            switch_without_guessing(&repo, "feat/a").await.unwrap();
            assert_eq!(head_branch(&repo).await, "feat/a");
            assert_eq!(read(dir.path(), "b.txt"), text);
            assert_eq!(stash_list(&repo).await, "");
        }
    }

    /// A named remote is no guess, so the option changes nothing there; a reserved name keeps
    /// its own reason.
    #[tokio::test]
    async fn switch_autostash_without_guessing_leaves_the_other_ways_alone() {
        let (_dir, repo) = fork_has_the_branch("switch-no-guess-remote", false).await;
        let state = AppState::default();
        let remote = Some("fork".to_owned());
        let outcome =
            switch_autostash(&state, repo.clone(), "feat/a".into(), remote, true, true).await;
        assert!(
            matches!(outcome, Ok(AutostashOutcome::Reapplied { .. })),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&repo).await, "feat/a");

        let refused = switch_without_guessing(&repo, "gd/session/x").await;
        assert_eq!(
            refused.unwrap_err().to_string(),
            crate::git::branches::refuse_session_branch_name("gd/session/x")
                .unwrap_err()
                .to_string()
        );
    }

    #[tokio::test]
    async fn switch_autostash_reapplies_on_the_target_branch() {
        let (dir, repo) = setup_with_feat("switch-reapply").await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_switch_autostash_core(&state, repo.clone(), "feat".into(), None, true)
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&repo).await, "feat");
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// The stash-and-switch twin of the remote-branch checkout: it tracks the
    /// remote-tracking ref itself, since a tag named `<remote>/<name>` makes the bare
    /// form ambiguous and git refuses to start from it.
    #[tokio::test]
    async fn switch_autostash_tracks_a_remote_ref_shadowed_by_a_tag() {
        let (dir, repo) = setup_repo("switch-remote-tag-shadow").await;
        git(&repo, &["remote", "add", "origin", &repo]).await;
        // The tag sits on the seed commit, the remote branch one commit past it.
        git(&repo, &["tag", "origin/landing"]).await;
        write(dir.path(), "c.txt", "remote\n");
        commit_all(&repo, "remote work").await;
        git(
            &repo,
            &["update-ref", "refs/remotes/origin/landing", "HEAD"],
        )
        .await;
        git(&repo, &["reset", "-q", "--hard", "HEAD~1"]).await;
        let remote_tip = git(&repo, &["rev-parse", "refs/remotes/origin/landing"]).await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_switch_autostash_core(
            &state,
            repo.clone(),
            "landing".into(),
            Some("origin".into()),
            true,
        )
        .await
        .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            git(&repo, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/landing"
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, remote_tip);
        assert_eq!(
            git(&repo, &["config", "--get", "branch.landing.merge"])
                .await
                .trim(),
            "refs/heads/landing"
        );
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// The plain switch in a linked worktree queues on the config-write mutex (held
    /// here through the main checkout, which shares it) with HEAD unmoved, then lands.
    #[tokio::test]
    async fn switch_autostash_waits_on_the_config_mutex_before_moving_head() {
        use crate::git::runner::CONFIG_WRITE_LOCK_EVENTS;
        let (_dir, repo) = setup_with_feat("switch-mutex").await;
        let wt_dir = temp("switch-mutex-wt");
        let wt = wt_dir.path().join("wt").to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "--detach", &wt]).await;
        let head_ref = |wt: String| async move {
            run_git_raw(
                Some(&wt),
                &["symbolic-ref", "-q", "HEAD"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap()
            .stdout_lossy()
            .trim()
            .to_string()
        };

        let (held_tx, held_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let holder = tokio::spawn({
            let repo = repo.clone();
            async move {
                with_config_write_lock(&repo, |_held| async move {
                    let _ = held_tx.send(());
                    let _ = release_rx.await;
                })
                .await
            }
        });
        held_rx.await.expect("the test holds the mutex");

        let (waiting_tx, waiting_rx) = tokio::sync::oneshot::channel::<()>();
        let waiting_tx = std::sync::Mutex::new(Some(waiting_tx));
        let events: std::sync::Arc<dyn Fn(&'static str) + Send + Sync> =
            std::sync::Arc::new(move |event| {
                if event == "waiting" {
                    if let Some(tx) = waiting_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            });
        let switch = tokio::spawn({
            let wt = wt.clone();
            CONFIG_WRITE_LOCK_EVENTS.scope(events, async move {
                git_switch_autostash_core(&AppState::default(), wt, "feat".into(), None, true).await
            })
        });
        waiting_rx.await.expect("the switch reached the mutex");
        assert_eq!(
            head_ref(wt.clone()).await,
            "",
            "HEAD moved before the mutex"
        );
        release_tx.send(()).unwrap();
        holder.await.unwrap();

        let outcome = tokio::time::timeout(TEST_GIT_HANG_GUARD, switch)
            .await
            .expect("the switch finishes once released")
            .unwrap()
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::NothingStashed),
            "{outcome:?}"
        );
        assert_eq!(head_ref(wt).await, "refs/heads/feat");
    }

    #[tokio::test]
    async fn switch_autostash_without_reapply_leaves_the_stash() {
        let (dir, repo) = setup_with_feat("switch-stashed").await;
        write(dir.path(), "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_switch_autostash_core(&state, repo.clone(), "feat".into(), None, false)
            .await
            .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::StashedOnly { .. }),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&repo).await, "feat");
        assert!(!stash_list(&repo).await.is_empty());
        assert!(git(&repo, &["status", "--porcelain"])
            .await
            .trim()
            .is_empty());
    }

    #[tokio::test]
    async fn switch_autostash_reports_a_conflicted_reapply() {
        let (dir, repo) = setup_with_feat("switch-conflict").await;
        write(dir.path(), "a.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_switch_autostash_core(&state, repo.clone(), "feat".into(), None, true)
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&repo).await, "feat");
        assert!(!stash_list(&repo).await.is_empty());
        assert!(unmerged(&repo).await.contains("a.txt"));
    }

    #[tokio::test]
    async fn switch_autostash_refuses_a_case_alias_of_a_session_branch_name() {
        let (dir, repo) = setup_repo("session-case-alias").await;
        git(&repo, &["update-ref", "refs/heads/gd/session/x", "HEAD"]).await;
        write(dir.path(), "a.txt", "dirty\n");
        let head = git(&repo, &["symbolic-ref", "HEAD"]).await;
        let stashes = git(&repo, &["stash", "list"]).await;
        // On a case-sensitive filesystem this is a passing control.
        let result = git_switch_autostash_core(
            &AppState::default(),
            repo.clone(),
            "GD/Session/x".into(),
            None,
            true,
        )
        .await;
        assert!(
            matches!(&result, Err(AppError::InvalidArgument(message)) if message ==
                "\"GD/Session/x\" is in gd/session/, which is reserved for agent sessions — choose another name."),
            "expected session branch refusal, got {result:?}"
        );
        assert_eq!(git(&repo, &["symbolic-ref", "HEAD"]).await, head);
        assert_eq!(git(&repo, &["stash", "list"]).await, stashes);
        assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"dirty\n");
    }

    #[tokio::test]
    async fn switch_autostash_switches_to_an_existing_session_branch_any_case() {
        for packed in [false, true] {
            let (dir, repo) = setup_repo("existing-session-branch").await;
            git(&repo, &["update-ref", "refs/heads/GD/Session/x", "HEAD"]).await;
            if packed {
                git(&repo, &["pack-refs", "--all"]).await;
            }
            write(dir.path(), "a.txt", "dirty\n");
            let stashes = git(&repo, &["stash", "list"]).await;
            let outcome = git_switch_autostash_core(
                &AppState::default(),
                repo.clone(),
                "GD/Session/x".into(),
                None,
                true,
            )
            .await
            .expect("existing session branch remains reachable with autostash");
            assert!(
                matches!(outcome, AutostashOutcome::Reapplied { .. }),
                "{outcome:?}"
            );
            assert_eq!(
                git(&repo, &["symbolic-ref", "HEAD"]).await.trim(),
                "refs/heads/GD/Session/x"
            );
            assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"dirty\n");
            assert_eq!(git(&repo, &["stash", "list"]).await, stashes);
        }
    }

    #[tokio::test]
    async fn switch_autostash_refuses_guessing_a_session_branch_name_any_case() {
        let (dir, repo) = setup_repo("guess-session-branch-name").await;
        git(&repo, &["remote", "add", "origin", &repo]).await;
        git(
            &repo,
            &["update-ref", "refs/remotes/origin/GD/Session/x", "HEAD"],
        )
        .await;
        write(dir.path(), "a.txt", "dirty\n");
        let head = git(&repo, &["symbolic-ref", "HEAD"]).await;
        let stashes = git(&repo, &["stash", "list"]).await;
        assert!(git(&repo, &["for-each-ref", "refs/heads/GD/Session/x"])
            .await
            .is_empty());
        let result = git_switch_autostash_core(
            &AppState::default(),
            repo.clone(),
            "GD/Session/x".into(),
            None,
            true,
        )
        .await;
        assert!(
            matches!(&result, Err(AppError::InvalidArgument(message)) if message ==
                "\"GD/Session/x\" is in gd/session/, which is reserved for agent sessions — choose another name."),
            "expected session branch refusal, got {result:?}"
        );
        assert!(git(&repo, &["for-each-ref", "refs/heads/GD/Session/x"])
            .await
            .is_empty());
        assert_eq!(git(&repo, &["symbolic-ref", "HEAD"]).await, head);
        assert_eq!(git(&repo, &["stash", "list"]).await, stashes);
        assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"dirty\n");
    }

    #[tokio::test]
    async fn switch_autostash_refuses_session_branch_name_any_case() {
        let (dir, repo) = setup_repo("session-branch-name").await;
        git(&repo, &["remote", "add", "origin", &repo]).await;
        git(
            &repo,
            &["update-ref", "refs/remotes/origin/GD/Session/x", "HEAD"],
        )
        .await;
        write(dir.path(), "a.txt", "dirty\n");
        let head = git(&repo, &["symbolic-ref", "HEAD"]).await;
        let refs = git(&repo, &["for-each-ref", "refs/heads"]).await;
        let stashes = git(&repo, &["stash", "list"]).await;
        let result = git_switch_autostash_core(
            &AppState::default(),
            repo.clone(),
            "GD/Session/x".into(),
            Some("origin".into()),
            true,
        )
        .await;
        assert!(
            matches!(&result, Err(AppError::InvalidArgument(message)) if message ==
                "\"GD/Session/x\" is in gd/session/, which is reserved for agent sessions — choose another name."),
            "{result:?}"
        );
        assert_eq!(git(&repo, &["symbolic-ref", "HEAD"]).await, head);
        assert_eq!(git(&repo, &["for-each-ref", "refs/heads"]).await, refs);
        assert_eq!(git(&repo, &["stash", "list"]).await, stashes);
        assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"dirty\n");
    }

    #[tokio::test]
    async fn switch_autostash_tracks_a_remote_only_branch() {
        let (dir, work, clone) = setup_clone("switch-remote").await;
        let work_dir = dir.path().join("work");
        git(&work, &["switch", "-c", "feat"]).await;
        write(&work_dir, "a.txt", "feat\n");
        commit_all(&work, "feat").await;
        git(&work, &["push", "-u", "origin", "feat"]).await;
        git(&clone, &["fetch"]).await;

        let clone_dir = dir.path().join("clone");
        write(&clone_dir, "b.txt", "mine\n");

        let state = AppState::default();
        let outcome = git_switch_autostash_core(
            &state,
            clone.clone(),
            "feat".into(),
            Some("origin".into()),
            true,
        )
        .await
        .unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(head_branch(&clone).await, "feat");
        assert_eq!(read(&clone_dir, "a.txt"), "feat\n");
        assert_eq!(read(&clone_dir, "b.txt"), "mine\n");
    }

    /// The new-name refusal for `Feat` beside the stored `feat`.
    const NEW_NAME_TWIN_REFUSAL: &str = "Feat differs from the existing branch feat only in \
        letter case, which this disk can't keep apart. Use a different name, or rename feat \
        first.";

    /// `setup_repo` plus an `origin` whose `Feat` tracking ref sits at HEAD, `feat` stored
    /// packed-only when `twin` is set, and whether refs alias, read by git alone over a
    /// loose `oracle-loose` spelled `ORACLE-LOOSE` and asserted equal to the product's
    /// verdict.
    async fn case_twin_fixture(marker: &str, twin: bool) -> (tempfile::TempDir, String, bool) {
        use crate::git::branches::tests::is_aliased;
        let (dir, repo) = setup_repo(marker).await;
        git(&repo, &["remote", "add", "origin", &repo]).await;
        git(&repo, &["update-ref", "refs/remotes/origin/Feat", "HEAD"]).await;
        if twin {
            git(&repo, &["branch", "feat"]).await;
            git(&repo, &["pack-refs", "--all"]).await;
        }
        git(&repo, &["branch", "oracle-loose"]).await;
        let observed = is_aliased(&repo, "ORACLE-LOOSE").await;
        assert_eq!(
            crate::git::branches::refs_can_alias(&repo).await,
            observed,
            "the alias verdict matches git's own reads"
        );
        (dir, repo, observed)
    }

    /// Every stored branch name, read with raw git.
    async fn case_twin_listed(repo: &str) -> Vec<String> {
        git(
            repo,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )
        .await
        .lines()
        .filter_map(|line| line.strip_prefix("refs/heads/"))
        .map(str::to_string)
        .collect()
    }

    /// The tracking switch onto `Feat` beside the packed-only `feat`, clean or dirty: where
    /// refs alias it is refused before anything is stashed, the tree and branches as they
    /// were; where they don't, `Feat` is created and checked out as today.
    #[tokio::test]
    async fn switch_autostash_refuses_a_case_twin_before_stashing() {
        for (dirty, reapply) in [(false, true), (true, true), (true, false)] {
            let row = format!("dirty={dirty} reapply={reapply}");
            let (dir, repo, aliases) = case_twin_fixture("switch-case-twin", true).await;
            if dirty {
                write(dir.path(), "b.txt", "mine\n");
            }
            let result = git_switch_autostash_core(
                &AppState::default(),
                repo.clone(),
                "Feat".into(),
                Some("origin".into()),
                reapply,
            )
            .await;
            let listed = case_twin_listed(&repo).await;
            assert!(listed.iter().any(|b| b == "feat"), "{row}: {listed:?}");
            if aliases {
                assert!(
                    matches!(&result, Err(AppError::Command(m)) if m == NEW_NAME_TWIN_REFUSAL),
                    "{row}: {result:?}"
                );
                assert!(stash_list(&repo).await.is_empty(), "{row}: nothing stashed");
                assert!(!listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
                assert_eq!(head_branch(&repo).await, "main", "{row}");
            } else {
                let outcome = result.unwrap_or_else(|e| panic!("{row}: {e:?}"));
                let expected = match (dirty, reapply) {
                    (false, _) => matches!(outcome, AutostashOutcome::NothingStashed),
                    (true, true) => matches!(outcome, AutostashOutcome::Reapplied { .. }),
                    (true, false) => matches!(outcome, AutostashOutcome::StashedOnly { .. }),
                };
                assert!(expected, "{row}: {outcome:?}");
                assert_eq!(head_branch(&repo).await, "Feat", "{row}");
            }
            if dirty && (aliases || reapply) {
                assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{row}");
            }
        }
    }

    /// The tracking switch onto `Feat` of a remote named `team/fork` creates `Feat`
    /// tracking `team/fork/Feat`, never the `fork/Feat` git derives from the start ref
    /// alone; beside a packed-only `feat` where refs alias, it is refused with the twin
    /// sentence before anything is created.
    #[tokio::test]
    async fn switch_autostash_under_a_slash_named_remote_creates_the_named_branch() {
        for twin in [false, true] {
            let row = format!("twin={twin}");
            let (_dir, repo, aliases) = case_twin_fixture("switch-slash-remote", twin).await;
            git(&repo, &["remote", "add", "team/fork", &repo]).await;
            git(
                &repo,
                &["update-ref", "refs/remotes/team/fork/Feat", "HEAD"],
            )
            .await;
            let result = git_switch_autostash_core(
                &AppState::default(),
                repo.clone(),
                "Feat".into(),
                Some("team/fork".into()),
                true,
            )
            .await;
            let listed = case_twin_listed(&repo).await;
            assert!(
                !listed.iter().any(|b| b == "fork/Feat"),
                "{row}: {listed:?}"
            );
            if twin && aliases {
                assert!(
                    matches!(&result, Err(AppError::Command(m)) if m == NEW_NAME_TWIN_REFUSAL),
                    "{row}: {result:?}"
                );
                assert!(!listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
                assert_eq!(head_branch(&repo).await, "main", "{row}");
            } else {
                let outcome = result.unwrap_or_else(|e| panic!("{row}: {e:?}"));
                assert!(
                    matches!(outcome, AutostashOutcome::NothingStashed),
                    "{row}: {outcome:?}"
                );
                assert_eq!(head_branch(&repo).await, "Feat", "{row}");
                let tracking = git(&repo, &["rev-parse", "--abbrev-ref", "Feat@{upstream}"]).await;
                assert_eq!(tracking.trim(), "team/fork/Feat", "{row}");
            }
        }
    }

    /// A twin minted while the tracking switch waits on the config-write mutex, the user's
    /// changes already stashed: refused under the mutex, the changes popped back and the
    /// refusal reported as the failed switch it is.
    #[tokio::test]
    async fn switch_autostash_refuses_a_case_twin_minted_during_the_mutex_wait() {
        use crate::git::branches::tests::{hold_config_mutex, on_first_waiting};
        use crate::git::runner::CONFIG_WRITE_LOCK_EVENTS;
        for reapply in [true, false] {
            let row = format!("reapply={reapply}");
            let (dir, repo, aliases) = case_twin_fixture("switch-case-twin-mutex", false).await;
            write(dir.path(), "b.txt", "mine\n");
            let (holder, release) = hold_config_mutex(&repo).await;
            let (events, waiting) = on_first_waiting();
            let switch = tokio::spawn({
                let repo = repo.clone();
                CONFIG_WRITE_LOCK_EVENTS.scope(events, async move {
                    let state = AppState::default();
                    let remote = Some("origin".into());
                    git_switch_autostash_core(&state, repo, "Feat".into(), remote, reapply).await
                })
            });
            waiting
                .await
                .expect("the switch reached the config-write mutex");
            git(&repo, &["branch", "feat"]).await;
            git(&repo, &["pack-refs", "--all"]).await;
            release.send(()).unwrap();
            holder.await.unwrap();
            let result = tokio::time::timeout(TEST_GIT_HANG_GUARD, switch)
                .await
                .expect("the switch finishes once released")
                .unwrap();
            let listed = case_twin_listed(&repo).await;
            let outcome = result.unwrap_or_else(|e| panic!("{row}: {e:?}"));
            if aliases {
                assert!(
                    matches!(&outcome, AutostashOutcome::OpFailedRestored { stderr, .. }
                        if stderr == NEW_NAME_TWIN_REFUSAL),
                    "{row}: {outcome:?}"
                );
                assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{row}: changes back");
                assert!(stash_list(&repo).await.is_empty(), "{row}: stash popped");
                assert!(!listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
                assert_eq!(head_branch(&repo).await, "main", "{row}");
            } else {
                let expected = if reapply {
                    matches!(outcome, AutostashOutcome::Reapplied { .. })
                } else {
                    matches!(outcome, AutostashOutcome::StashedOnly { .. })
                };
                assert!(expected, "{row}: {outcome:?}");
                assert_eq!(head_branch(&repo).await, "Feat", "{row}");
            }
        }
    }

    // ---- contract ---------------------------------------------------------

    /// The whole feature triggers off git's English refusal wording, matched in
    /// `src/lib/error-summary.ts`. These literals are duplicated here ON PURPOSE:
    /// a git release that rewords one would otherwise kill the recovery flow
    /// silently, and this is the only thing that would notice.
    #[tokio::test]
    async fn refusal_stderr_still_matches_the_frontend_markers() {
        const MERGE_TRACKED: &str =
            "your local changes to the following files would be overwritten by merge";
        const MERGE_UNTRACKED: &str =
            "the following untracked working tree files would be overwritten by merge";
        const CHECKOUT_TRACKED: &str =
            "your local changes to the following files would be overwritten by checkout";
        const CHECKOUT_UNTRACKED: &str =
            "the following untracked working tree files would be overwritten by checkout";
        const PULL_REBASE_UNSTAGED: &str = "cannot pull with rebase: you have unstaged changes";
        const PULL_REBASE_STAGED: &str =
            "cannot pull with rebase: your index contains uncommitted changes";
        const REBASE_UNSTAGED: &str = "cannot rebase: you have unstaged changes";
        const REBASE_STAGED: &str = "cannot rebase: your index contains uncommitted changes";

        async fn refusal(repo: &str, args: &[&str]) -> String {
            let out = run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_ne!(out.code, 0, "expected git to refuse {args:?}");
            out.stderr.to_lowercase()
        }
        fn assert_marker(stderr: &str, marker: &str) {
            assert!(
                stderr.contains(marker),
                "git no longer emits {marker:?} — the frontend classifier is now blind to this \
                 refusal. Actual stderr:\n{stderr}"
            );
        }

        // Tracked overlap: `feat` rewrote a.txt and so did the working tree.
        let (dir, repo) = setup_with_feat("markers-tracked").await;
        write(dir.path(), "a.txt", "dirty\n");
        assert_marker(
            &refusal(&repo, &["merge", "--no-edit", "feat"]).await,
            MERGE_TRACKED,
        );
        assert_marker(&refusal(&repo, &["switch", "feat"]).await, CHECKOUT_TRACKED);

        // Untracked overlap: `feat` adds a file the working tree already has.
        let (dir, repo) = setup_repo("markers-untracked").await;
        git(&repo, &["switch", "-c", "feat"]).await;
        write(dir.path(), "u.txt", "theirs\n");
        commit_all(&repo, "add untracked-to-be").await;
        git(&repo, &["switch", "main"]).await;
        write(dir.path(), "u.txt", "mine\n");
        assert_marker(
            &refusal(&repo, &["merge", "--no-edit", "feat"]).await,
            MERGE_UNTRACKED,
        );
        assert_marker(
            &refusal(&repo, &["switch", "feat"]).await,
            CHECKOUT_UNTRACKED,
        );

        // `pull --rebase` refuses up front, with a different line per dirty kind.
        let (dir, work, clone) = setup_clone("markers-rebase").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        write(&dir.path().join("clone"), "b.txt", "dirty\n");
        assert_marker(
            &refusal(&clone, &["pull", "--rebase"]).await,
            PULL_REBASE_UNSTAGED,
        );
        git(&clone, &["add", "b.txt"]).await;
        assert_marker(
            &refusal(&clone, &["pull", "--rebase"]).await,
            PULL_REBASE_STAGED,
        );

        // A plain `rebase` refuses on ANY dirty tracked file, overlapping or not
        // — `b.txt` is untouched by `feat` on purpose — and says it in its own
        // wording, which the "cannot pull with rebase" lines above do not cover.
        let (dir, repo) = setup_with_feat("markers-rebase-plain").await;
        write(dir.path(), "b.txt", "dirty\n");
        assert_marker(&refusal(&repo, &["rebase", "feat"]).await, REBASE_UNSTAGED);
        git(&repo, &["add", "b.txt"]).await;
        assert_marker(&refusal(&repo, &["rebase", "feat"]).await, REBASE_STAGED);

        // `--onto` refuses with the same two lines, so one marker pair covers both
        // compounds.
        let (dir, repo) = setup_with_feat("markers-rebase-onto").await;
        write(dir.path(), "b.txt", "dirty\n");
        assert_marker(
            &refusal(&repo, &["rebase", "--onto", "feat", "main"]).await,
            REBASE_UNSTAGED,
        );
        git(&repo, &["add", "b.txt"]).await;
        assert_marker(
            &refusal(&repo, &["rebase", "--onto", "feat", "main"]).await,
            REBASE_STAGED,
        );
    }

    /// The FALLBACK conflict summary in `src/lib/error-summary.ts` keys off the
    /// ANCHORED shapes of these lines — the arm that classifies any producer not
    /// carrying `AppError::Conflict`, this compound's own outcomes included — so a
    /// git release that reworded one would silently change how those present.
    /// Markers 1-2 guard live toast classification; markers 3-4 ride stdout, which
    /// only the paths shaping their error through `GitOutput::failure_text` /
    /// `full_failure_text` carry.
    ///
    /// The STREAM SPLIT each family reports on is pinned here too, because the
    /// shaping choice depends on it: a family that writes to both streams needs
    /// the combined text, and a substitution would silently drop half its report.
    #[tokio::test]
    async fn conflict_output_still_matches_the_anchored_frontend_markers() {
        // Mirrors of the four CONFLICT_MARKERS regexes, in plain string ops.
        // Splitting on a bare CR as well as LF mirrors ECMAScript `/m`, which ends
        // a line at either; git has been observed joining its `Rebasing (n/m)`
        // progress to the diagnostic that follows with one.
        fn lines(text: &str) -> std::str::Split<'_, [char; 2]> {
            text.split(['\n', '\r'])
        }
        // Mirrors CONFLICT_MARKERS[0], which covers BOTH verbs — rebase and
        // cherry-pick echo `could not apply`, revert `could not revert`, and for a
        // revert that line is the only conflict evidence the error carries. Same
        // shape as `is_subject_echo` on purpose (see the marker's comment).
        fn could_not_apply_or_revert(text: &str) -> bool {
            lines(text).any(is_subject_echo)
        }
        fn resolve_all_conflicts(text: &str) -> bool {
            lines(text).any(|line| {
                line.strip_prefix("error: ")
                    .or_else(|| line.strip_prefix("hint: "))
                    .is_some_and(|rest| rest.starts_with("Resolve all conflicts"))
            })
        }
        fn conflict_paren(text: &str) -> bool {
            lines(text).any(|line| line.starts_with("CONFLICT ("))
        }
        fn needs_merge(text: &str) -> bool {
            lines(text).any(|line| line.trim_end().ends_with(": needs merge"))
        }
        // Mirrors SUBJECT_ECHO_LINE + OP_ADVICE (error-summary.ts): the paused op
        // is read from `git <op> --continue` advice ONLY — never an `--abort`
        // remedy, and never the line that echoes the commit subject.
        fn is_subject_echo(line: &str) -> bool {
            let rest = line.strip_prefix("error: ").unwrap_or(line);
            [
                "could not apply ",
                "Could not apply ",
                "could not revert ",
                "Could not revert ",
            ]
            .iter()
            .any(|prefix| rest.starts_with(prefix))
        }
        fn advises_continue(text: &str, op: &str) -> bool {
            let advice = format!("git {op} --continue");
            lines(text).any(|line| !is_subject_echo(line) && line.contains(&advice))
        }
        fn assert_shape(matched: bool, shape: &str, output: &str) {
            assert!(
                matched,
                "git no longer emits a line shaped {shape:?} — the frontend classifier is now \
                 blind to this conflict. Actual output:\n{output}"
            );
        }

        let (dir, repo) = setup_repo("conflict-markers").await;
        git(&repo, &["switch", "-c", "feat"]).await;
        write(dir.path(), "a.txt", "theirs\n");
        // The subject names a DIFFERENT op on purpose: git echoes it onto the
        // `could not apply` line, where only the anchor keeps it from classifying.
        commit_all(&repo, "rebase the parser").await;
        git(&repo, &["switch", "main"]).await;
        write(dir.path(), "a.txt", "mine\n");
        commit_all(&repo, "local change").await;

        let cherry = run_git_raw(Some(&repo), &["cherry-pick", "feat"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(cherry.code, 0, "expected the cherry-pick to conflict");
        assert_shape(
            could_not_apply_or_revert(&cherry.stderr),
            "error: could not apply <sha>…",
            &cherry.stderr,
        );
        assert_shape(
            conflict_paren(&cherry.stdout_lossy()),
            "CONFLICT (…",
            &cherry.stdout_lossy(),
        );
        // The split itself: both halves non-empty, which is why the sequencer
        // families shape their error with `full_failure_text` rather than
        // substituting one stream for the other.
        assert!(
            !cherry.stderr.trim().is_empty() && !cherry.stdout_lossy().trim().is_empty(),
            "a conflicted cherry-pick still splits its report across both streams — \
             stderr:\n{}\nstdout:\n{}",
            cherry.stderr,
            cherry.stdout_lossy()
        );
        assert!(
            advises_continue(&cherry.stderr, "cherry-pick"),
            "git no longer advises `git cherry-pick --continue` outside the subject-echo line — \
             the frontend would name every paused cherry-pick \"Operation\". Actual stderr:\n{}",
            cherry.stderr
        );
        git(&repo, &["cherry-pick", "--abort"]).await;

        let rebase = run_git_raw(Some(&repo), &["rebase", "feat"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(rebase.code, 0, "expected the rebase to conflict");
        assert_shape(
            resolve_all_conflicts(&rebase.stderr),
            "hint: Resolve all conflicts…",
            &rebase.stderr,
        );
        assert_shape(
            could_not_apply_or_revert(&rebase.stderr),
            "Could not apply <sha>…",
            &rebase.stderr,
        );
        assert!(
            advises_continue(&rebase.stderr, "rebase"),
            "git no longer advises `git rebase --continue` outside the subject-echo line — \
             the frontend would name every paused rebase \"Operation\". Actual stderr:\n{}",
            rebase.stderr
        );

        assert!(
            !rebase.stderr.trim().is_empty() && !rebase.stdout_lossy().trim().is_empty(),
            "a conflicted rebase still splits its report across both streams — \
             stderr:\n{}\nstdout:\n{}",
            rebase.stderr,
            rebase.stdout_lossy()
        );

        // Continuing without resolving is the one sequencer case that is
        // stdout-ONLY: `core.editor` is pinned so a future git that got past the
        // check can't block on an editor. `op_continue` shapes its error through
        // the combined text, so an empty stderr here must not swallow the report.
        let cont = run_git_raw(
            Some(&repo),
            &["-c", "core.editor=true", "rebase", "--continue"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(cont.code, 0, "expected --continue to refuse unmerged files");
        assert_shape(
            needs_merge(&cont.stdout_lossy()),
            "<path>: needs merge",
            &cont.stdout_lossy(),
        );
        assert!(
            cont.stderr.trim().is_empty(),
            "a refused `rebase --continue` still reports on stdout alone — the reason \
             op_continue carries stdout into its error. Actual stderr:\n{}",
            cont.stderr
        );
        git(&repo, &["rebase", "--abort"]).await;

        // Revert: its own advice verb, the `could not revert` echo on stderr, and
        // the `CONFLICT (…` list on stdout — `git_revert_core` carries both, so
        // both are pinned. Reverting the SECOND-newest commit conflicts; the
        // newest would apply cleanly.
        write(dir.path(), "a.txt", "one\n");
        commit_all(&repo, "one").await;
        write(dir.path(), "a.txt", "two\n");
        commit_all(&repo, "two").await;
        let revert = run_git_raw(
            Some(&repo),
            &["revert", "--no-edit", "HEAD~1"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(revert.code, 0, "expected the revert to conflict");
        assert_shape(
            could_not_apply_or_revert(&revert.stderr),
            "error: could not revert <sha>…",
            &revert.stderr,
        );
        assert_shape(
            conflict_paren(&revert.stdout_lossy()),
            "CONFLICT (…",
            &revert.stdout_lossy(),
        );
        assert!(
            !revert.stderr.trim().is_empty() && !revert.stdout_lossy().trim().is_empty(),
            "a conflicted revert still splits its report across both streams — \
             stderr:\n{}\nstdout:\n{}",
            revert.stderr,
            revert.stdout_lossy()
        );
        assert!(
            advises_continue(&revert.stderr, "revert"),
            "git no longer advises `git revert --continue` outside the subject-echo line — \
             the frontend would name every paused revert \"Operation\". Actual stderr:\n{}",
            revert.stderr
        );
        git(&repo, &["revert", "--abort"]).await;

        // Merge is the one conflict family with NO `--continue` advice: it reports
        // on stdout and leaves stderr EMPTY, so the frontend reads the verdict line
        // to name it. Asserting the advice here would fail against correct git —
        // this pins the reality instead.
        let merge = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feat"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(merge.code, 0, "expected the merge to conflict");
        assert_shape(
            conflict_paren(&merge.stdout_lossy()),
            "CONFLICT (…",
            &merge.stdout_lossy(),
        );
        // Line-anchored, mirroring MERGE_VERDICT (error-summary.ts) — that is the
        // only line naming the op for a merge, since there is no advice to read.
        assert_shape(
            lines(&merge.stdout_lossy()).any(|l| l.starts_with("Automatic merge failed")),
            "Automatic merge failed…",
            &merge.stdout_lossy(),
        );
        assert!(
            merge.stderr.trim().is_empty(),
            "a conflicted merge still leaves stderr empty — the reason git_merge_core \
             backfills stdout. Actual stderr:\n{}",
            merge.stderr
        );

        // A merge-mode PULL is the same conflict on stdout, but its stderr is NOT
        // empty: the fetch writes its summary there. That combination is what makes
        // a stderr-or-stdout substitution a silent no-op for pull, and the reason
        // `run_git_mutating_with_creds` shapes with `full_failure_text`.
        let (pull_dir, work, clone) = setup_clone("conflict-markers-pull").await;
        write(&pull_dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;
        write(&pull_dir.path().join("clone"), "a.txt", "mine\n");
        commit_all(&clone, "local").await;

        let pull = run_git_raw(Some(&clone), &["pull", "--no-rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(pull.code, 0, "expected the pull to conflict");
        assert_shape(
            conflict_paren(&pull.stdout_lossy()),
            "CONFLICT (…",
            &pull.stdout_lossy(),
        );
        assert_shape(
            lines(&pull.stdout_lossy()).any(|l| l.starts_with("Automatic merge failed")),
            "Automatic merge failed…",
            &pull.stdout_lossy(),
        );
        assert!(
            !pull.stderr.trim().is_empty(),
            "a conflicted pull still writes its fetch summary to stderr — the reason \
             substituting stdout for an empty stderr would drop the merge verdict"
        );
    }

    #[test]
    fn outcome_serializes_to_the_pinned_wire_shape() {
        // The frontend branches on these exact strings; `rename_all` alone does NOT
        // cover fields, so the `stderr` casing is pinned here too.
        let json = |o: &AutostashOutcome| serde_json::to_string(o).unwrap();
        assert_eq!(
            json(&AutostashOutcome::NothingStashed),
            r#"{"kind":"nothingStashed"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::StashedOnly {
                unidentified: false,
                lost_stash: None,
            }),
            r#"{"kind":"stashedOnly","unidentified":false}"#
        );
        assert_eq!(
            json(&AutostashOutcome::Reapplied { lost_stash: None }),
            r#"{"kind":"reapplied"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::ReappliedWithoutStaging {
                stderr: "boom".into(),
                lost_stash: None,
            }),
            r#"{"kind":"reappliedWithoutStaging","stderr":"boom"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::ReapplyConflicted {
                stderr: "boom".into(),
                conflicted: true,
                stash_sha: None,
                holds_staged: false,
                unidentified: false,
                lost_stash: None,
            }),
            r#"{"kind":"reapplyConflicted","stderr":"boom","conflicted":true,"stashSha":null,"holdsStaged":false,"unidentified":false}"#
        );
        let sha = "0123456789abcdef0123456789abcdef01234567";
        let kept = AutostashOutcome::ReapplyConflicted {
            stderr: "boom".into(),
            conflicted: false,
            stash_sha: Some(sha.into()),
            holds_staged: true,
            unidentified: true,
            lost_stash: Some(sha.into()),
        };
        assert_eq!(
            json(&kept),
            format!(
                r#"{{"kind":"reapplyConflicted","stderr":"boom","conflicted":false,"stashSha":"{sha}","holdsStaged":true,"unidentified":true,"lostStash":"{sha}"}}"#
            )
        );
        let wire = serde_json::to_value(&kept).unwrap();
        assert_eq!(wire["stashSha"], sha);
        for snake in ["stash_sha", "holds_staged", "lost_stash"] {
            assert!(!wire.as_object().unwrap().contains_key(snake));
        }
        assert_eq!(
            json(&AutostashOutcome::OpFailedRestored {
                stderr: "boom".into(),
                lost_stash: None,
            }),
            r#"{"kind":"opFailedRestored","stderr":"boom"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::OpFailedStashKept {
                stderr: "boom".into(),
                in_progress: true,
                holds_staged: false,
                restored: false,
                unidentified: true,
                lost_stash: None,
            }),
            r#"{"kind":"opFailedStashKept","stderr":"boom","inProgress":true,"holdsStaged":false,"restored":false,"unidentified":true}"#
        );
        assert_eq!(
            json(&AutostashOutcome::OpFailedStashKept {
                stderr: "boom".into(),
                in_progress: false,
                holds_staged: true,
                restored: true,
                unidentified: false,
                lost_stash: None,
            }),
            r#"{"kind":"opFailedStashKept","stderr":"boom","inProgress":false,"holdsStaged":true,"restored":true,"unidentified":false}"#
        );
        // An entry that left the list, on the kinds not shown with one above.
        let lost_stash = Some("abc".to_string());
        let stderr = String::from("boom");
        let lost = [
            (
                AutostashOutcome::Reapplied {
                    lost_stash: lost_stash.clone(),
                },
                r#"{"kind":"reapplied","lostStash":"abc"}"#,
            ),
            (
                AutostashOutcome::StashedOnly {
                    unidentified: true,
                    lost_stash: lost_stash.clone(),
                },
                r#"{"kind":"stashedOnly","unidentified":true,"lostStash":"abc"}"#,
            ),
            (
                AutostashOutcome::ReappliedWithoutStaging {
                    stderr: stderr.clone(),
                    lost_stash: lost_stash.clone(),
                },
                r#"{"kind":"reappliedWithoutStaging","stderr":"boom","lostStash":"abc"}"#,
            ),
            (
                AutostashOutcome::OpFailedRestored {
                    stderr: stderr.clone(),
                    lost_stash: lost_stash.clone(),
                },
                r#"{"kind":"opFailedRestored","stderr":"boom","lostStash":"abc"}"#,
            ),
            (
                AutostashOutcome::OpFailedStashKept {
                    stderr,
                    in_progress: false,
                    holds_staged: true,
                    restored: false,
                    unidentified: false,
                    lost_stash,
                },
                r#"{"kind":"opFailedStashKept","stderr":"boom","inProgress":false,"holdsStaged":true,"restored":false,"unidentified":false,"lostStash":"abc"}"#,
            ),
        ];
        for (outcome, wire) in lost {
            assert_eq!(json(&outcome), wire);
        }

        let drop = |o: &StashDropOutcome| serde_json::to_string(o).unwrap();
        assert_eq!(drop(&StashDropOutcome::Dropped), r#"{"kind":"dropped"}"#);
        assert_eq!(drop(&StashDropOutcome::Moved), r#"{"kind":"moved"}"#);
        assert_eq!(drop(&StashDropOutcome::Gone), r#"{"kind":"gone"}"#);
        let failed = StashDropOutcome::RestoreFailed {
            dropped_sha: sha.into(),
        };
        assert_eq!(
            drop(&failed),
            format!(r#"{{"kind":"restoreFailed","droppedSha":"{sha}"}}"#)
        );
        let wire = serde_json::to_value(&failed).unwrap();
        assert!(!wire.as_object().unwrap().contains_key("dropped_sha"));
    }

    // ---- SHA-verified backup drop ------------------------------------------

    async fn stash_shas(repo: &str) -> Vec<String> {
        git(repo, &["stash", "list", "--format=%H"])
            .await
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// Stashes a fresh edit of `b.txt` and returns the new entry's sha.
    async fn push_stash(dir: &std::path::Path, repo: &str, content: &str) -> String {
        write(dir, "b.txt", content);
        git(repo, &["stash", "push"]).await;
        git(repo, &["rev-parse", "refs/stash"])
            .await
            .trim()
            .to_string()
    }

    /// Only the matched entry goes: an OLDER stash beneath the backup survives, so a
    /// drop that cleared the whole list (or took the wrong slot) fails here.
    #[tokio::test]
    async fn drop_by_sha_drops_only_the_matching_backup() {
        let (dir, repo) = setup_with_feat("drop-exact").await;
        let older = push_stash(dir.path(), &repo, "older\n").await;
        write(dir.path(), "a.txt", "mine\n");
        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap();
        let AutostashOutcome::ReapplyConflicted {
            conflicted: true,
            stash_sha: Some(backup),
            ..
        } = outcome
        else {
            panic!("expected a conflicted reapply with its sha, got {outcome:?}");
        };
        assert_eq!(stash_shas(&repo).await, vec![backup.clone(), older.clone()]);

        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), backup, false)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Dropped), "{verdict:?}");
        assert_eq!(stash_shas(&repo).await, vec![older]);
    }

    /// The compensation arm, driven directly since the race it repairs can't be
    /// staged: an entry dropped from the top goes back on top under its own
    /// message.
    #[tokio::test]
    async fn restore_dropped_stores_the_raced_entry_back() {
        let (dir, repo) = setup_repo("drop-restore").await;
        let older = push_stash(dir.path(), &repo, "older\n").await;
        write(dir.path(), "b.txt", "raced\n");
        git(&repo, &["stash", "push", "-m", "raced push"]).await;
        let raced = git(&repo, &["rev-parse", "refs/stash"])
            .await
            .trim()
            .to_string();
        let listing = git(&repo, &["stash", "list", "--format=%H%x09%gs"]).await;
        async fn top_subject(repo: &str) -> String {
            git(repo, &["stash", "list", "-1", "--format=%gs"])
                .await
                .trim()
                .to_string()
        }
        let before = top_subject(&repo).await;
        assert_eq!(before, "On main: raced push");
        git(&repo, &["stash", "drop", "stash@{0}"]).await;
        assert_eq!(stash_shas(&repo).await, vec![older.clone()]);

        let verdict = restore_dropped(&repo, &listing, raced.clone()).await;
        assert!(matches!(verdict, StashDropOutcome::Moved), "{verdict:?}");
        assert_eq!(stash_shas(&repo).await, vec![raced, older]);
        assert_eq!(top_subject(&repo).await, before);
    }

    /// git refuses to store an id with no object behind it ("is not a stash-like
    /// commit", exit 128), so the lost entry is named rather than reported moved.
    #[tokio::test]
    async fn restore_dropped_names_an_entry_it_could_not_store() {
        let (dir, repo) = setup_repo("drop-restore-fails").await;
        let older = push_stash(dir.path(), &repo, "older\n").await;
        let missing = "f".repeat(40);

        let verdict = restore_dropped(&repo, "", missing.clone()).await;
        assert!(
            matches!(&verdict, StashDropOutcome::RestoreFailed { dropped_sha } if *dropped_sha == missing),
            "{verdict:?}"
        );
        assert_eq!(
            stash_shas(&repo).await,
            vec![older],
            "the list is untouched"
        );
    }

    #[tokio::test]
    async fn drop_by_sha_refuses_a_backup_that_moved() {
        let (dir, repo) = setup_repo("drop-moved").await;
        let backup = push_stash(dir.path(), &repo, "backup\n").await;
        let newer = push_stash(dir.path(), &repo, "newer\n").await;

        let state = AppState::default();
        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), backup.clone(), false)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Moved), "{verdict:?}");
        assert_eq!(
            stash_shas(&repo).await,
            vec![newer, backup],
            "nothing dropped"
        );
    }

    /// Also the format pin for `dropped_sha`: under the runner's pinned locale git
    /// confirms an explicit-slot drop on STDOUT, and the parser must read it there.
    #[tokio::test]
    async fn drop_by_sha_refuses_a_backup_that_is_gone() {
        let (dir, repo) = setup_repo("drop-gone").await;
        let backup = push_stash(dir.path(), &repo, "backup\n").await;
        let external = run_git(
            Some(&repo),
            &["stash", "drop", "stash@{0}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            dropped_sha(&external.stdout_lossy()).as_deref(),
            Some(backup.as_str()),
            "stdout: {:?} stderr: {:?}",
            external.stdout_lossy(),
            external.stderr
        );
        assert!(stash_shas(&repo).await.is_empty());

        let state = AppState::default();
        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), backup, false)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Gone), "{verdict:?}");
    }

    /// The sha is the command's only argv input, so its grammar is checked before any
    /// git runs: the repo path here does not exist, and a spawned git would fail
    /// differently.
    #[tokio::test]
    async fn drop_by_sha_rejects_a_malformed_sha_before_running_git() {
        let missing = std::env::temp_dir()
            .join("gd-autostash-no-such-repo")
            .to_string_lossy()
            .into_owned();
        let state = AppState::default();
        for bad in [
            "",
            "0123456789abcdef0123456789abcdef0123456",
            "0123456789ABCDEF0123456789ABCDEF01234567",
            "0123456789abcdef0123456789abcdef0123456g",
            "--output=0123456789abcdef0123456789abcdef01",
            "0123456789abcdef0123456789abcdef01234567 ",
        ] {
            for any_depth in [false, true] {
                let err =
                    git_drop_stash_by_sha_core(&state, missing.clone(), bad.into(), any_depth)
                        .await
                        .unwrap_err();
                assert!(
                    matches!(err, AppError::InvalidArgument(_)),
                    "{bad:?} (any_depth {any_depth}): {err:?}"
                );
            }
        }
    }

    // ---- SHA-verified drop at any depth ------------------------------------

    /// Stashes a fresh edit of `b.txt` under `message` with a pinned author and
    /// committer date, so two entries can tie on everything the list shows but the
    /// sha. Returns the new entry's sha.
    async fn push_dated_stash(
        dir: &std::path::Path,
        repo: &str,
        content: &str,
        message: &str,
    ) -> String {
        write(dir, "b.txt", content);
        let status = std::process::Command::new("git")
            .test_git_env()
            .args(["stash", "push", "-m", message])
            .current_dir(repo)
            .env("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z")
            .env("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z")
            .status()
            .expect("spawn git stash push");
        assert!(status.success(), "git stash push failed: {status}");
        git(repo, &["rev-parse", "refs/stash"])
            .await
            .trim()
            .to_string()
    }

    /// The middle of three entries that share a message and a date goes, and only
    /// it: a drop that addressed the list by message, date or line would miss.
    #[tokio::test]
    async fn drop_by_sha_any_depth_drops_only_the_named_stash() {
        let (dir, repo) = setup_repo("drop-any-exact").await;
        let oldest = push_dated_stash(dir.path(), &repo, "one\n", "same").await;
        let middle = push_dated_stash(dir.path(), &repo, "two\n", "same").await;
        let newest = push_dated_stash(dir.path(), &repo, "three\n", "same").await;
        let listed = crate::git::ops::git_stash_list(repo.clone()).await.unwrap();
        assert_eq!(listed.len(), 3);
        assert!(
            listed
                .iter()
                .all(|s| s.message == listed[0].message && s.date == listed[0].date),
            "the fixture must tie on message and date: {listed:?}"
        );

        let state = AppState::default();
        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), middle, true)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Dropped), "{verdict:?}");
        assert_eq!(stash_shas(&repo).await, vec![newest, oldest]);
    }

    /// The headline: a sha read before a push still names its own stash, one slot
    /// deeper. Dropping the slot it was listed at would take `pushed` instead.
    #[tokio::test]
    async fn drop_by_sha_any_depth_survives_a_push_after_the_caller_listed() {
        let (dir, repo) = setup_repo("drop-any-after-push").await;
        let oldest = push_stash(dir.path(), &repo, "one\n").await;
        let target = push_stash(dir.path(), &repo, "two\n").await;
        let newest = push_stash(dir.path(), &repo, "three\n").await;
        assert_eq!(
            stash_shas(&repo).await[1],
            target,
            "target listed at stash@{{1}}"
        );
        let pushed = push_stash(dir.path(), &repo, "four\n").await;

        let state = AppState::default();
        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), target, true)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Dropped), "{verdict:?}");
        assert_eq!(stash_shas(&repo).await, vec![pushed, newest, oldest]);
    }

    /// The format pin for a deeper slot: git confirms `stash@{1}` on STDOUT in the
    /// same `Dropped <rev> (<sha>)` shape the verify parses.
    #[tokio::test]
    async fn dropped_sha_parses_a_deeper_slot_drop() {
        let (dir, repo) = setup_repo("drop-any-format").await;
        let older = push_stash(dir.path(), &repo, "one\n").await;
        let newer = push_stash(dir.path(), &repo, "two\n").await;
        let out = run_git(
            Some(&repo),
            &["stash", "drop", "stash@{1}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            dropped_sha(&out.stdout_lossy()).as_deref(),
            Some(older.as_str()),
            "stdout: {:?} stderr: {:?}",
            out.stdout_lossy(),
            out.stderr
        );
        assert_eq!(stash_shas(&repo).await, vec![newer]);
    }

    /// Gone only from a list that answered without the sha: a well-formed id with
    /// no entry leaves the stack as it was, and an empty stack answers the same.
    #[tokio::test]
    async fn drop_by_sha_any_depth_reports_gone_for_an_unlisted_sha() {
        let (dir, repo) = setup_repo("drop-any-gone").await;
        let state = AppState::default();
        let unlisted = "f".repeat(40);

        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), unlisted.clone(), true)
            .await
            .unwrap();
        assert!(
            matches!(verdict, StashDropOutcome::Gone),
            "empty: {verdict:?}"
        );

        let older = push_stash(dir.path(), &repo, "one\n").await;
        let newer = push_stash(dir.path(), &repo, "two\n").await;
        let verdict = git_drop_stash_by_sha_core(&state, repo.clone(), unlisted, true)
            .await
            .unwrap();
        assert!(matches!(verdict, StashDropOutcome::Gone), "{verdict:?}");
        assert_eq!(stash_shas(&repo).await, vec![newer, older], "untouched");
    }

    /// A push landing inside the drop's own window, after the slot lookup: the
    /// drop takes the wrong entry, the verify catches it and stores that entry back
    /// on top. The target survives; the stack has reordered.
    #[tokio::test]
    async fn drop_by_sha_any_depth_compensates_a_push_between_list_and_drop() {
        let (dir, repo) = setup_repo("drop-any-race").await;
        let oldest = push_stash(dir.path(), &repo, "one\n").await;
        let target = push_stash(dir.path(), &repo, "two\n").await;
        let newest = push_stash(dir.path(), &repo, "three\n").await;
        write(dir.path(), "b.txt", "raced\n");
        let ran = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hook: std::sync::Arc<dyn Fn() + Send + Sync> = {
            let repo = repo.clone();
            let ran = std::sync::Arc::clone(&ran);
            std::sync::Arc::new(move || {
                let status = std::process::Command::new("git")
                    .test_git_env()
                    .args(["stash", "push", "-m", "raced push"])
                    .current_dir(&repo)
                    .status()
                    .expect("spawn git stash push");
                assert!(status.success(), "git stash push failed: {status}");
                ran.store(true, std::sync::atomic::Ordering::SeqCst);
            })
        };

        let state = AppState::default();
        let verdict = STASH_SLOT_LOCATED_HOOK
            .scope(
                hook,
                git_drop_stash_by_sha_core(&state, repo.clone(), target.clone(), true),
            )
            .await
            .unwrap();

        assert!(
            ran.load(std::sync::atomic::Ordering::SeqCst),
            "the hook never ran"
        );
        assert!(matches!(verdict, StashDropOutcome::Moved), "{verdict:?}");
        let after = stash_shas(&repo).await;
        assert_eq!(after.len(), 4, "nothing lost: {after:?}");
        assert_eq!(after[0], newest, "the raced drop's entry is back on top");
        assert_eq!(after[2..], [target, oldest], "the target survives");
        let raced_subject = git(&repo, &["log", "-1", "--format=%s", &after[1]]).await;
        assert_eq!(raced_subject.trim(), "On main: raced push");
    }

    /// A drop that fails because an external drop emptied the located slot: a
    /// target still listed at ANOTHER slot reads Moved (nothing was dropped), while
    /// one gone too keeps the drop's own error, since absence after our failed drop
    /// is ambiguous.
    #[tokio::test]
    async fn drop_by_sha_any_depth_reads_a_failed_drop_against_a_fresh_list() {
        for (external, expect_moved) in [("stash@{0}", true), ("stash@{1}", false)] {
            let (dir, repo) = setup_repo("drop-any-failed").await;
            let target = push_stash(dir.path(), &repo, "one\n").await;
            let other = push_stash(dir.path(), &repo, "two\n").await;
            assert_eq!(stash_shas(&repo).await, vec![other.clone(), target.clone()]);
            let hook: std::sync::Arc<dyn Fn() + Send + Sync> = {
                let repo = repo.clone();
                std::sync::Arc::new(move || {
                    let status = std::process::Command::new("git")
                        .test_git_env()
                        .args(["stash", "drop", external])
                        .current_dir(&repo)
                        .status()
                        .expect("spawn git stash drop");
                    assert!(status.success(), "git stash drop failed: {status}");
                })
            };

            let state = AppState::default();
            let verdict = STASH_SLOT_LOCATED_HOOK
                .scope(
                    hook,
                    git_drop_stash_by_sha_core(&state, repo.clone(), target.clone(), true),
                )
                .await;
            if expect_moved {
                assert!(
                    matches!(verdict, Ok(StashDropOutcome::Moved)),
                    "{external}: {verdict:?}"
                );
                assert_eq!(stash_shas(&repo).await, vec![target]);
            } else {
                assert!(
                    matches!(verdict, Err(AppError::Git { .. })),
                    "{external}: {verdict:?}"
                );
                assert_eq!(stash_shas(&repo).await, vec![other]);
            }
        }
    }

    /// A drop that fails with the sha still at its slot (a held `refs/stash.lock`)
    /// keeps git's own error rather than reporting a stack that never moved.
    #[tokio::test]
    async fn drop_by_sha_any_depth_keeps_the_error_when_the_slot_did_not_move() {
        let (dir, repo) = setup_repo("drop-any-locked").await;
        let target = push_stash(dir.path(), &repo, "one\n").await;
        let other = push_stash(dir.path(), &repo, "two\n").await;
        let lock = dir.path().join(".git").join("refs").join("stash.lock");
        let hook: std::sync::Arc<dyn Fn() + Send + Sync> = {
            let lock = lock.clone();
            std::sync::Arc::new(move || std::fs::write(&lock, "").unwrap())
        };

        let state = AppState::default();
        let verdict = STASH_SLOT_LOCATED_HOOK
            .scope(
                hook,
                git_drop_stash_by_sha_core(&state, repo.clone(), target.clone(), true),
            )
            .await;
        assert!(lock.exists(), "the hook never ran");
        std::fs::remove_file(&lock).unwrap();
        let Err(AppError::Git { stderr, .. }) = &verdict else {
            panic!("expected git's error, got {verdict:?}");
        };
        assert!(stderr.contains("stash.lock"), "{stderr}");
        assert_eq!(stash_shas(&repo).await, vec![other, target]);
    }

    /// The slot comes from `%gd`, the lowest of duplicate entries wins, and a
    /// matching line whose slot can't be read fails instead of reading as absent.
    #[test]
    fn stash_slot_in_reads_the_slot_from_gd() {
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        let listing = format!("stash@{{3}}\t{a}\nstash@{{1}}\t{b}\nstash@{{2}}\t{a}\n");
        assert_eq!(stash_slot_in(&listing, &a).unwrap(), Some(2));
        assert_eq!(stash_slot_in(&listing, &b).unwrap(), Some(1));
        assert_eq!(stash_slot_in(&listing, &"c".repeat(40)).unwrap(), None);
        assert_eq!(stash_slot_in("", &a).unwrap(), None);
        assert!(stash_slot_in(&format!("stash@{{x}}\t{a}\n"), &a).is_err());
    }

    /// `git_stash_list` carries each entry's full commit id, the one its slot
    /// resolves to.
    #[tokio::test]
    async fn stash_list_carries_the_commit_sha() {
        let (dir, repo) = setup_repo("stash-list-sha").await;
        push_stash(dir.path(), &repo, "one\n").await;
        push_stash(dir.path(), &repo, "two\n").await;
        let listed = crate::git::ops::git_stash_list(repo.clone()).await.unwrap();
        assert_eq!(listed.len(), 2);
        for entry in &listed {
            let slot = format!("stash@{{{}}}", entry.index);
            let expected = git(&repo, &["rev-parse", &slot]).await;
            assert_eq!(entry.sha, expected.trim(), "{slot}");
            assert!(is_full_object_id(&entry.sha), "{:?}", entry.sha);
        }
    }

    /// The sha-addressed readers serve a LIVE stash too: its files list (the
    /// untracked one flagged, read from `^3`) and a file's diff.
    #[tokio::test]
    async fn stash_files_by_sha_sees_a_live_stash_and_its_untracked_file() {
        let (dir, repo) = setup_repo("stash-files-sha").await;
        write(dir.path(), "b.txt", "tracked edit\n");
        write(dir.path(), "new.txt", "untracked body\n");
        git(&repo, &["stash", "push", "--include-untracked"]).await;
        let sha = git(&repo, &["rev-parse", "refs/stash"])
            .await
            .trim()
            .to_string();
        assert_eq!(stash_shas(&repo).await, vec![sha.clone()], "still listed");

        let files = crate::git::ops::git_orphaned_stash_files(repo.clone(), sha.clone())
            .await
            .unwrap();
        let tracked = files.iter().find(|f| f.path == "b.txt").expect("b.txt");
        assert!(!tracked.untracked);
        let untracked = files.iter().find(|f| f.path == "new.txt").expect("new.txt");
        assert!(untracked.untracked);

        for path in ["b.txt", "new.txt"] {
            let diff = crate::git::ops::git_orphaned_stash_file_diff(
                repo.clone(),
                sha.clone(),
                path.into(),
                None,
            )
            .await
            .unwrap();
            assert!(!diff.text.trim().is_empty(), "{path}: empty diff");
        }
        let untracked_diff = crate::git::ops::git_orphaned_stash_file_diff(
            repo.clone(),
            sha,
            "new.txt".into(),
            None,
        )
        .await
        .unwrap();
        assert!(untracked_diff.text.contains("untracked body"));
    }

    #[test]
    fn stash_tip_tells_a_failed_read_from_a_missing_ref() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            classify_stash_tip(0, &format!("{sha}\n"), "").unwrap(),
            Some(sha.to_string())
        );
        assert_eq!(classify_stash_tip(1, "", "").unwrap(), None);
        for (code, stdout, stderr) in [
            (128, "", "fatal: not a git repository"),
            (128, "", ""),
            (0, "", ""),
            (1, sha, ""),
            (2, "", ""),
            (-1, "", ""),
        ] {
            let err = classify_stash_tip(code, stdout, stderr).unwrap_err();
            assert!(matches!(err, AppError::Git { .. }), "{code}: {err:?}");
        }
    }

    #[test]
    fn a_kept_backup_sha_needs_the_entry_on_top() {
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        assert_eq!(kept_backup_sha(&a, Ok(Some(a.clone()))), Some(a.clone()));
        assert_eq!(
            kept_backup_sha(&a, Ok(Some(b))),
            None,
            "another entry is on top"
        );
        assert_eq!(kept_backup_sha(&a, Ok(None)), None);
        let failed = Err(AppError::Command("rev-parse failed".into()));
        assert_eq!(kept_backup_sha(&a, failed), None);
    }

    #[test]
    fn dropped_sha_reads_the_trailing_object_id() {
        let sha1 = "0123456789abcdef0123456789abcdef01234567";
        let sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        for sha in [sha1, sha256] {
            for rev in ["stash@{0}", "refs/stash@{0}"] {
                assert_eq!(
                    dropped_sha(&format!("Dropped {rev} ({sha})\n")).as_deref(),
                    Some(sha),
                    "{rev}"
                );
            }
        }
        assert_eq!(
            dropped_sha(&format!("noise\r\nDropped stash@{{0}} ({sha1})\r\n")).as_deref(),
            Some(sha1)
        );
        for junk in [
            "",
            "Dropped stash@{0}",
            "Dropped stash@{0} ()",
            "Dropped stash@{0} (not-a-sha)",
            "Dropped stash@{0} (0123456789abcdef)",
            "error: stash@{0} is not a valid reference",
        ] {
            assert_eq!(dropped_sha(junk), None, "{junk:?}");
        }
    }

    #[tokio::test]
    async fn autostash_refuses_mid_merge() {
        let (dir, repo) = setup_with_feat("guard").await;
        write(dir.path(), "a.txt", "main\n");
        commit_all(&repo, "main side").await;
        // A real conflicted merge: unmerged index entries, mid-resolve.
        run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feat"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert!(!unmerged(&repo).await.is_empty());

        let state = AppState::default();
        let err = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, AppError::InvalidArgument(m) if m.contains("conflict is in progress")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn autostash_refuses_a_staged_but_uncommitted_merge() {
        let (dir, repo) = setup_with_feat("guard-staged").await;
        write(dir.path(), "a.txt", "main\n");
        commit_all(&repo, "main side").await;
        run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feat"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        // Conflicts resolved and staged, merge not committed: no unmerged entries
        // left, so only the op-state half of the guard can catch this.
        write(dir.path(), "a.txt", "resolved\n");
        git(&repo, &["add", "a.txt"]).await;
        assert!(unmerged(&repo).await.is_empty());
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);

        let state = AppState::default();
        let err = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, AppError::InvalidArgument(m) if m.contains("merge, rebase, cherry-pick or revert is in progress")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn settle_keeps_the_stash_when_the_restore_pop_fails() {
        let (dir, repo) = setup_repo("restore-pop-fails").await;
        write(dir.path(), "b.txt", "stashed\n");
        git(&repo, &["stash", "push", "--include-untracked"]).await;
        // A conflicting local edit makes the restore-pop refuse outright, with no
        // op state to explain it.
        write(dir.path(), "b.txt", "blocking\n");
        let op = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "nope"],
            TEST_GIT_HANG_GUARD,
        )
        .await;

        let outcome = settle(&repo, "merge", top_as_own(&repo).await, true, op)
            .await
            .unwrap();
        // The operation's own text, then why the changes couldn't go back.
        let text = kept_after_failure(&outcome, Kept::Plain);
        let (op, why) = text.split_once('\n').expect("both reasons");
        assert!(op.contains("nope"), "{outcome:?}");
        assert!(why.contains("b.txt"), "{outcome:?}");
        assert!(!stash_list(&repo).await.is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "blocking\n");
    }

    #[tokio::test]
    async fn settle_reports_an_aborted_pop_as_not_conflicted() {
        let (dir, repo) = setup_repo("pop-aborted").await;
        write(dir.path(), "u.txt", "mine\n");
        git(&repo, &["stash", "push", "--include-untracked"]).await;
        // An untracked file back in the way makes git abort the pop before merging
        // anything: the stash is kept but there is nothing conflicted to resolve.
        write(dir.path(), "u.txt", "other\n");
        let op = run_git_raw(Some(&repo), &["rev-parse", "HEAD"], TEST_GIT_HANG_GUARD).await;

        let outcome = settle(&repo, "merge", top_as_own(&repo).await, true, op)
            .await
            .unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: false,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).is_empty());
        assert!(!stash_list(&repo).await.is_empty());
        assert!(unmerged(&repo).await.is_empty());
    }

    // ---- staged versions across the put-back --------------------------------

    /// What [`edit_mixed`] left behind, HEAD aside: the status bytes, the index entries of
    /// its files and their working versions.
    async fn mixed_state(repo: &str) -> [String; 4] {
        let dir = std::path::Path::new(repo);
        let index = ["ls-files", "-s", "--", "mm.txt", "new.txt", "gone.txt"];
        [
            git(repo, &["status", "--porcelain=v1", "-z"]).await,
            git(repo, &index).await,
            read(dir, "mm.txt"),
            read(dir, "loose.txt"),
        ]
    }

    /// Both halves of every change are back and nothing is left in the stash.
    async fn assert_mixed_back(repo: &str, before: &[String; 4], outcome: &AutostashOutcome) {
        assert_eq!(&mixed_state(repo).await, before, "{outcome:?}");
        assert_eq!(git(repo, &["show", ":mm.txt"]).await, "staged\n");
        assert!(stash_list(repo).await.is_empty(), "{outcome:?}");
    }

    /// Stashes as a compound does and answers the entry's id.
    async fn push_own(repo: &str) -> String {
        let own = autostash_push(repo).await.unwrap();
        own.expect("something to stash").expect("our own entry")
    }

    /// The entry on top, as a compound names the one it made.
    async fn top_as_own(repo: &str) -> Option<OwnEntry> {
        Some(Ok(rev(repo, "refs/stash").await))
    }

    fn assert_restored(outcome: &AutostashOutcome) {
        assert!(
            matches!(
                outcome,
                AutostashOutcome::OpFailedRestored {
                    lost_stash: None,
                    ..
                }
            ),
            "{outcome:?}"
        );
    }

    /// Runs `run` with every git argv logged, after `plant` has seen it.
    async fn logged<T>(
        plant: impl Fn(&[&str]) + Send + Sync + 'static,
        run: impl std::future::Future<Output = T>,
    ) -> (T, Vec<Vec<String>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            plant(args);
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, run).await;
        let spawned = seen.lock().unwrap().clone();
        (result, spawned)
    }

    /// The stash commands that put something back, in order.
    fn put_backs(spawned: &[Vec<String>]) -> Vec<Vec<String>> {
        spawned
            .iter()
            .filter(|argv| argv[0] == "stash" && matches!(argv[1].as_str(), "apply" | "pop"))
            .cloned()
            .collect()
    }

    /// The one put-back of an entry with staged versions. `stash.index` (git 2.52) turns a
    /// plain apply into an `--index` one, so the argv names the opposite itself.
    fn assert_applied_once(spawned: &[Vec<String>], id: &str) {
        assert_eq!(put_backs(spawned), [["stash", "apply", "--no-index", id]]);
    }

    /// The entry is kept with `staged` as its staged version of `file`.
    async fn assert_kept_staged(repo: &str, file: &str, staged: &str) {
        assert_eq!(stash_list(repo).await.lines().count(), 1);
        let kept = format!("refs/stash^2:{file}");
        assert_eq!(git(repo, &["show", &kept]).await, staged);
    }

    /// Nothing is staged: the index is HEAD's tree.
    async fn assert_index_is_head(repo: &str) {
        assert_eq!(
            git(repo, &["write-tree"]).await,
            git(repo, &["rev-parse", "HEAD^{tree}"]).await
        );
    }

    /// What a stash kept after a failed operation that left nothing open says about its staged
    /// versions.
    #[derive(Debug, PartialEq)]
    enum Kept {
        /// It holds none.
        Plain,
        WithStaged,
        /// It holds some, and the files are back without them.
        FilesBack,
    }

    /// The text of a stash kept after a failed operation that left nothing open.
    fn kept_after_failure(outcome: &AutostashOutcome, kept: Kept) -> &str {
        match outcome {
            AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: false,
                holds_staged,
                restored,
                unidentified,
                lost_stash: None,
            } => {
                let unknown = stderr.contains(STASH_NOT_IDENTIFIED);
                assert_eq!(*unidentified, unknown, "{outcome:?}");
                let said = match (holds_staged, restored) {
                    (false, false) => Kept::Plain,
                    (true, false) => Kept::WithStaged,
                    (true, true) => Kept::FilesBack,
                    (false, true) => panic!("nothing stayed behind: {outcome:?}"),
                };
                assert_eq!(said, kept, "{outcome:?}");
                stderr
            }
            other => panic!("expected the stash kept: {other:?}"),
        }
    }

    /// The index without `a.txt`, which `feat` changes.
    async fn index_but_a(repo: &str) -> Vec<String> {
        let index = git(repo, &["ls-files", "-s"]).await;
        let kept = index.lines().filter(|line| !line.ends_with("\ta.txt"));
        kept.map(String::from).collect()
    }

    fn without_staging(outcome: &AutostashOutcome) -> &str {
        match outcome {
            AutostashOutcome::ReappliedWithoutStaging { stderr, .. } => stderr,
            other => panic!("expected the changes back and the stash kept: {other:?}"),
        }
    }

    fn assert_in_full(outcome: &AutostashOutcome) {
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { lost_stash: None }),
            "{outcome:?}"
        );
    }

    /// Whether `args` is our read of the conflicts an apply left in its copy of the index, after
    /// which they go into the real one.
    fn reads_conflicts(args: &[&str]) -> bool {
        args.starts_with(&["-c", "core.quotePath=true", "ls-files"])
    }

    /// Leaves `path` unmerged in the real index as another program would, from inside a spawn
    /// hook, with no operation open.
    fn unmerge_outside(repo: &str, path: &str) {
        use std::io::Write;
        let id = std::process::Command::new("git")
            .test_git_env()
            .args(["rev-parse", "HEAD:b.txt"])
            .current_dir(repo)
            .output()
            .expect("spawn git");
        let id = String::from_utf8(id.stdout).unwrap();
        let mut run = std::process::Command::new("git")
            .test_git_env()
            .args(["update-index", "--index-info"])
            .current_dir(repo)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("spawn git");
        let mut entries = format!("0 {}\t{path}\n", "0".repeat(id.trim().len()));
        for stage in 1..=3 {
            entries.push_str(&format!("100644 {} {stage}\t{path}\n", id.trim()));
        }
        let mut stdin = run.stdin.take().unwrap();
        stdin.write_all(entries.as_bytes()).unwrap();
        drop(stdin);
        assert!(run.wait().unwrap().success());
    }

    /// `ls-files -s` without the lines of `path`.
    async fn index_without(repo: &str, path: &str) -> Vec<String> {
        let index = git(repo, &["ls-files", "-s"]).await;
        let end = format!("\t{path}");
        let kept = index.lines().filter(|line| !line.ends_with(&end));
        kept.map(String::from).collect()
    }

    /// Runs git as another program would, from inside a spawn hook.
    fn git_outside(repo: &str, args: &[&str]) {
        let status = std::process::Command::new("git")
            .test_git_env()
            .args(args)
            .current_dir(repo)
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed: {status}");
    }

    async fn switch_to(repo: &str, name: &str) -> AutostashOutcome {
        let state = AppState::default();
        git_switch_autostash_core(&state, repo.into(), name.into(), None, true)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_refused_switch_puts_the_staged_versions_back() {
        let (_dir, repo) = setup_repo("staged-switch-refused").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let outcome = switch_to(&repo, "nope").await;
        assert_restored(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    #[tokio::test]
    async fn a_refused_merge_puts_the_staged_versions_back() {
        let (_dir, repo) = setup_repo("staged-merge-refused").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "nope".into())
            .await
            .unwrap();
        assert_restored(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    #[tokio::test]
    async fn a_refused_rebase_puts_the_staged_versions_back() {
        let (_dir, repo) = setup_repo("staged-rebase-refused").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let outcome = rebase_pick(&repo, "nope", None).await.unwrap();
        assert_restored(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    #[tokio::test]
    async fn a_refused_rebase_onto_puts_the_staged_versions_back() {
        let (_dir, repo) = setup_repo("staged-onto-refused").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let state = AppState::default();
        let outcome =
            git_rebase_onto_autostash_core(&state, repo.clone(), "nope".into(), "main".into())
                .await
                .unwrap();
        assert_restored(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    /// A `pre-rebase` hook that says no fails the pull after its stash, with no operation
    /// left open.
    #[tokio::test]
    async fn a_refused_pull_puts_the_staged_versions_back() {
        let (dir, work, clone) = setup_clone("staged-pull-refused").await;
        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;
        stage_mixed(&clone).await;
        let hooks = dir.path().join("clone").join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        crate::test_exec::write_executable(&hooks.join("pre-rebase"), "#!/bin/sh\nexit 1\n");

        let before = mixed_state(&clone).await;
        let outcome = git_pull_autostash_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .unwrap();
        assert_restored(&outcome);
        assert!(stderr_of(&outcome).contains("pre-rebase"), "{outcome:?}");
        assert_mixed_back(&clone, &before, &outcome).await;
    }

    /// [`commit_mixed_base`] on `main`, `feat` one commit ahead with `a.txt` rewritten, and
    /// [`edit_mixed`]'s edits on `main`.
    async fn setup_mixed_fork(marker: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        commit_mixed_base(&repo).await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "a.txt", "feat\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        edit_mixed(&repo).await;
        (dir, repo)
    }

    #[tokio::test]
    async fn a_landed_switch_reapplies_the_staged_versions() {
        let (dir, repo) = setup_mixed_fork("staged-switch-landed").await;
        let before = mixed_state(&repo).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    /// Every kind of staged change beside its unstaged half: in part, undone in the file,
    /// a new file edited again, a delete, a rename and a mode.
    #[tokio::test]
    async fn every_kind_of_staged_change_comes_back_byte_for_byte() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_repo("every-kind").await;
            write(dir.path(), "c.txt", "c\n");
            write(dir.path(), "d.txt", &nine("1", "3", "9"));
            git(&repo, &["add", "c.txt", "d.txt"]).await;
            commit_mixed_base(&repo).await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            write(dir.path(), "a.txt", "feat\n");
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            edit_mixed(&repo).await;
            write(dir.path(), "new.txt", "new\nedited\n");
            write(dir.path(), "c.txt", "staged then undone\n");
            git(&repo, &["add", "c.txt"]).await;
            write(dir.path(), "c.txt", "c\n");
            git(&repo, &["mv", "d.txt", "e.txt"]).await;
            git(&repo, &["update-index", "--chmod=+x", "b.txt"]).await;
            let status = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
            let index = index_but_a(&repo).await;

            let outcome = switch_to(&repo, target).await;
            if target == "feat" {
                assert_in_full(&outcome);
            } else {
                assert_restored(&outcome);
            }
            assert_eq!(index_but_a(&repo).await, index, "{target}");
            let after = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
            assert_eq!(after, status, "{target}");
            assert_eq!(read(dir.path(), "new.txt"), "new\nedited\n");
            assert!(stash_list(&repo).await.is_empty(), "{target}");
        }
    }

    /// `stage_mixed`'s own commit makes the merge a true one, and `ORIG_HEAD` still names
    /// the commit before it, which `git reset --hard ORIG_HEAD` undoes it to.
    #[tokio::test]
    async fn a_landed_merge_reapplies_the_staged_versions_and_keeps_orig_head() {
        let (dir, repo) = setup_with_feat("staged-merge-landed").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let head = rev(&repo, "HEAD").await;
        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "feat".into())
            .await
            .unwrap();
        assert_in_full(&outcome);
        assert_eq!(rev(&repo, "HEAD^1").await, head, "a true merge");
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert_mixed_back(&repo, &before, &outcome).await;
        assert_eq!(rev(&repo, "ORIG_HEAD").await, head);
    }

    #[tokio::test]
    async fn a_landed_rebase_reapplies_the_staged_versions() {
        let (dir, repo) = setup_with_feat("staged-rebase-landed").await;
        stage_mixed(&repo).await;
        let before = mixed_state(&repo).await;
        let outcome = rebase_pick(&repo, "feat", None).await.unwrap();
        assert_in_full(&outcome);
        assert_eq!(read(dir.path(), "a.txt"), "feat\n");
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    /// `f.txt`'s nine lines, with the first, third and last as given.
    fn nine(one: &str, three: &str, last: &str) -> String {
        format!("{one}\n2\n{three}\n4\n5\n6\n7\n8\n{last}\n")
    }

    /// `f.txt` with `theirs` committed on `feat`, and on `main` a first line staged and a
    /// last line edited on top.
    async fn setup_nine(marker: &str, theirs: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        commit_all(&repo, "nine").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "f.txt", theirs);
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(dir.path(), "f.txt", &nine("staged", "3", "9"));
        git(&repo, &["add", "f.txt"]).await;
        write(dir.path(), "f.txt", &nine("staged", "3", "work"));
        (dir, repo)
    }

    /// The put-back stopped on a conflict: the kept entry is named, and the payload holds
    /// git's CONFLICT line and where the staged versions are.
    async fn assert_put_back_conflicted(repo: &str, outcome: &AutostashOutcome) {
        let AutostashOutcome::ReapplyConflicted {
            stderr,
            conflicted: true,
            stash_sha: Some(sha),
            holds_staged: true,
            unidentified: false,
            lost_stash: None,
        } = outcome
        else {
            panic!("expected a conflict with the stash named: {outcome:?}");
        };
        assert!(stderr.contains("CONFLICT ("), "{stderr}");
        assert_eq!(stderr.lines().last(), Some(STAGED_IN_STASH));
        assert_eq!(sha, &rev(repo, "refs/stash").await);
        assert!(unmerged(repo).await.contains("f.txt"));
        assert_kept_staged(repo, "f.txt", &nine("staged", "3", "9")).await;
    }

    #[tokio::test]
    async fn a_put_back_over_a_changed_staged_line_conflicts() {
        for stash_index in ["false", "true"] {
            let theirs = nine("theirs", "3", "9");
            let (_dir, repo) = setup_nine("staged-line", &theirs).await;
            git(&repo, &["config", "stash.index", stash_index]).await;
            let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
            assert_put_back_conflicted(&repo, &outcome).await;
            assert_applied_once(&spawned, &rev(&repo, "refs/stash").await);
        }
    }

    #[tokio::test]
    async fn a_put_back_over_a_changed_unstaged_line_conflicts() {
        let theirs = nine("1", "3", "theirs");
        let (_dir, repo) = setup_nine("unstaged-line", &theirs).await;
        let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
        assert_put_back_conflicted(&repo, &outcome).await;
        assert_applied_once(&spawned, &rev(&repo, "refs/stash").await);
    }

    #[tokio::test]
    async fn a_put_back_over_a_line_adjacent_to_the_staged_one_conflicts() {
        let theirs = nine("1", "3", "9").replace("\n2\n", "\ntheirs\n");
        let (_dir, repo) = setup_nine("adjacent-line", &theirs).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_put_back_conflicted(&repo, &outcome).await;
    }

    #[tokio::test]
    async fn a_put_back_near_a_changed_line_restores_both_versions() {
        for stash_index in ["false", "true"] {
            let theirs = nine("1", "theirs", "9");
            let (dir, repo) = setup_nine("near-line", &theirs).await;
            git(&repo, &["config", "stash.index", stash_index]).await;
            let outcome = switch_to(&repo, "feat").await;
            assert_in_full(&outcome);
            assert_eq!(
                git(&repo, &["show", ":f.txt"]).await,
                nine("staged", "theirs", "9")
            );
            assert_eq!(read(dir.path(), "f.txt"), nine("staged", "theirs", "work"));
            assert_eq!(git(&repo, &["status", "--porcelain"]).await, "MM f.txt\n");
            assert!(stash_list(&repo).await.is_empty());
        }
    }

    /// A change staged and then undone in the file exists in the stash's index alone.
    #[tokio::test]
    async fn a_staged_change_undone_in_the_file_stays_in_the_stash() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("staged-undone", &theirs).await;
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        let outcome = switch_to(&repo, "feat").await;
        assert_eq!(
            without_staging(&outcome),
            format!("{STAGING_CONFLICTS}\nf.txt")
        );
        assert_eq!(read(dir.path(), "f.txt"), theirs);
        assert_index_is_head(&repo).await;
        assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
    }

    /// Two equal blocks, then `tail`. The three lines ahead of the first edit matter: git
    /// anchors a patch that starts at the top of a file.
    fn blocks(first: &str, tail: &str) -> String {
        let block = |x: &str| format!("a\nb\nc\n{x}\nd\ne\nf\n");
        format!(
            "{}-\n-\n-\n{}-\n-\n-\n-\n{tail}\n",
            block(first),
            block("x")
        )
    }

    /// [`blocks`] with `theirs` committed on `feat`, and on `main` the first block's edit
    /// staged, then undone in the file.
    async fn setup_blocks(marker: &str, theirs: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        write(dir.path(), "f.txt", &blocks("x", "tail"));
        commit_all(&repo, "blocks").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "f.txt", theirs);
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(dir.path(), "f.txt", &blocks("staged", "tail"));
        git(&repo, &["add", "f.txt"]).await;
        write(dir.path(), "f.txt", &blocks("x", "tail"));
        (dir, repo)
    }

    /// The staged edit belongs to the block the branch changed. Its text would fit the other
    /// one, where it was never made.
    #[tokio::test]
    async fn a_staged_edit_never_moves_to_an_equal_block() {
        let theirs = blocks("theirs", "tail");
        let (dir, repo) = setup_blocks("equal-blocks", &theirs).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_eq!(
            without_staging(&outcome),
            format!("{STAGING_CONFLICTS}\nf.txt")
        );
        assert_eq!(read(dir.path(), "f.txt"), theirs);
        assert_index_is_head(&repo).await;
        assert_kept_staged(&repo, "f.txt", &blocks("staged", "tail")).await;
    }

    #[tokio::test]
    async fn a_staged_edit_lands_in_its_own_block_beside_a_far_change() {
        let (dir, repo) = setup_blocks("far-block", &blocks("x", "theirs")).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(
            git(&repo, &["show", ":f.txt"]).await,
            blocks("staged", "theirs")
        );
        assert_eq!(read(dir.path(), "f.txt"), blocks("x", "theirs"));
        assert!(stash_list(&repo).await.is_empty());
    }

    /// [`setup_nine`] with both sides' first line changed, `f.txt` under `merge=<attribute>`
    /// and `driver` configured under that name, then switched to `feat`: such a merge never
    /// decides the staged version, and the file is named. Answers the working file.
    async fn switch_under_a_driver(attribute: &str, driver: Option<&str>) -> String {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("staged-driver", &theirs).await;
        let info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        write(&info, "attributes", &format!("f.txt merge={attribute}\n"));
        if let Some(driver) = driver {
            let key = format!("merge.{attribute}.driver");
            git(&repo, &["config", &key, driver]).await;
        }
        let outcome = switch_to(&repo, "feat").await;
        assert_eq!(
            without_staging(&outcome),
            format!("{STAGING_CONFLICTS}\nf.txt")
        );
        assert_index_is_head(&repo).await;
        assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
        read(dir.path(), "f.txt")
    }

    /// A union merge keeps the two sides' lines, in the working file too.
    #[tokio::test]
    async fn a_union_merge_never_decides_the_staged_version() {
        let file = switch_under_a_driver("union", None).await;
        assert_eq!(file, nine("theirs\nstaged", "3", "work"));
    }

    /// This driver keeps the new branch's side. git's own put-back runs it on the working file
    /// as well, so the kept stash is the only place that still has the user's edits.
    #[tokio::test]
    async fn a_merge_driver_never_decides_the_staged_version() {
        // git takes any name: one with `=` in it, and none at all under a bare `merge=`.
        for name in ["ours-only", "Ours.a", "a=b", ""] {
            let file = switch_under_a_driver(name, Some("true")).await;
            assert_eq!(file, nine("theirs", "3", "9"), "{name:?}");
        }
    }

    /// A driver with a name and no command stops git, whose own message is the reason.
    #[tokio::test]
    async fn a_merge_driver_without_a_command_carries_gits_own_message() {
        let (dir, repo) = setup_nine("driver-no-command", &nine("theirs", "3", "9")).await;
        git(&repo, &["config", "merge.empty.name", "no command"]).await;
        let id = push_own(&repo).await;
        git(&repo, &["switch", "-q", "feat"]).await;
        let info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        write(&info, "attributes", "f.txt merge=empty\n");

        let StagedHalf::Left(text) = read_entry(&repo, &id).await.unwrap().staged else {
            panic!("expected the staged versions left in the stash");
        };
        let (lead, why) = text.split_once('\n').expect("two lines");
        assert_eq!(lead, STAGING_NOT_MERGED);
        assert!(why.contains("empty"), "{text}");
    }

    /// The settings the app itself was started with stay in front of ours.
    #[test]
    fn config_env_numbers_on_from_the_inherited_settings() {
        let read = |inherited| {
            let env = config_env(inherited, &[("a.b", "1"), ("c.d=e.f", "2")]);
            let pairs = env.iter().map(|(name, value)| format!("{name}={value}"));
            pairs.collect::<Vec<_>>().join(" ")
        };
        assert_eq!(
            read(0),
            "GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=a.b GIT_CONFIG_VALUE_0=1 GIT_CONFIG_KEY_1=c.d=e.f GIT_CONFIG_VALUE_1=2"
        );
        assert_eq!(
            read(3),
            "GIT_CONFIG_COUNT=5 GIT_CONFIG_KEY_3=a.b GIT_CONFIG_VALUE_3=1 GIT_CONFIG_KEY_4=c.d=e.f GIT_CONFIG_VALUE_4=2"
        );
    }

    /// The clean filter drops the staged line, so under `merge.renormalize` the staged version
    /// equals its base and `feat`'s delete would win without a conflict.
    #[tokio::test]
    async fn a_staged_edit_a_filter_hides_is_never_lost_to_a_delete() {
        let (dir, repo) = setup_repo("renormalize-delete").await;
        write(dir.path(), "f.txt", "one\ntwo\n");
        commit_all(&repo, "file").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        git(&repo, &["rm", "-q", "f.txt"]).await;
        write(dir.path(), ".gitattributes", "f.txt filter=drop\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        git(&repo, &["config", "filter.drop.clean", "grep -v DROP"]).await;
        git(&repo, &["config", "merge.renormalize", "true"]).await;
        write(dir.path(), "f.txt", "one\ntwo\nDROP me\n");
        git(&repo, &["add", "f.txt"]).await;
        // Undone in the file, so the changes themselves go back without a conflict.
        write(dir.path(), "f.txt", "one\ntwo\n");

        let outcome = switch_to(&repo, "feat").await;
        assert_eq!(
            without_staging(&outcome),
            format!("{STAGING_CONFLICTS}\nf.txt")
        );
        assert_index_is_head(&repo).await;
        assert_kept_staged(&repo, "f.txt", "one\ntwo\nDROP me\n").await;
    }

    /// A git dir that can't be read says nothing about an open operation: git's staged result
    /// could be there, so nothing is staged and the error is the reason.
    #[tokio::test]
    async fn an_unreadable_operation_state_leaves_the_staged_versions() {
        let (_dir, repo) = setup_mixed_fork("unreadable-op-state").await;
        let id = push_own(&repo).await;
        let read = crate::git::ops::with_git_dir_probe_fault(read_entry(&repo, &id));
        let StagedHalf::Left(text) = read.await.unwrap().staged else {
            panic!("expected the staged versions left in the stash");
        };
        let (lead, why) = text.split_once('\n').expect("two lines");
        assert_eq!(lead, STAGING_NOT_MERGED);
        assert!(why.contains("couldn't resolve the git dir"), "{text}");
        // The fault alone did it.
        let entry = read_entry(&repo, &id).await.unwrap();
        assert!(matches!(entry.staged, StagedHalf::Tree(_)));
    }

    /// Many people configure `merge.ours.driver` globally: it runs only for a file whose
    /// `merge` attribute names it. Under `merge.default=union` git's text merge does the staged
    /// versions.
    #[tokio::test]
    async fn a_merge_setting_no_file_names_leaves_the_staged_version_alone() {
        for (key, value) in [("merge.ours.driver", "true"), ("merge.default", "union")] {
            let (dir, repo) = setup_nine("unnamed-driver", &nine("1", "theirs", "9")).await;
            git(&repo, &["config", key, value]).await;
            let outcome = switch_to(&repo, "feat").await;
            assert_in_full(&outcome);
            assert_eq!(
                git(&repo, &["show", ":f.txt"]).await,
                nine("staged", "theirs", "9")
            );
            assert_eq!(read(dir.path(), "f.txt"), nine("staged", "theirs", "work"));
            assert!(stash_list(&repo).await.is_empty(), "{key}");
        }
    }

    /// The staged half splits a folder in two and `feat` adds a file to it: git calls that a
    /// conflict without naming a file, and explains it in its messages alone.
    #[tokio::test]
    async fn a_conflict_that_names_no_file_carries_gits_own_message() {
        let (dir, repo) = setup_repo("split-folder").await;
        for sub in ["z", "y", "w"] {
            std::fs::create_dir_all(dir.path().join(sub)).unwrap();
        }
        write(dir.path(), "z/b", "b b\n");
        write(dir.path(), "z/c", "c c\n");
        commit_all(&repo, "folder").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "z/d", "d d\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        std::fs::create_dir_all(dir.path().join("z")).unwrap();
        git(&repo, &["mv", "z/b", "y/b"]).await;
        git(&repo, &["mv", "z/c", "w/c"]).await;
        let id = push_own(&repo).await;
        git(&repo, &["switch", "-q", "feat"]).await;

        let entry = read_entry(&repo, &id).await.unwrap();
        let StagedHalf::Left(text) = entry.staged else {
            panic!("expected the staged versions left in the stash");
        };
        // git's wording is its own, so only what it is about is pinned.
        let (lead, why) = text.split_once('\n').expect("two lines");
        assert_eq!(lead, STAGING_NOT_MERGED);
        assert_ne!(why, NO_REASON);
        assert!(why.split_whitespace().any(|word| word == "z"), "{text}");
    }

    /// The bytes are git 2.51.1's for a folder renamed two ways.
    #[test]
    fn an_unmerged_reason_is_gits_message_then_its_stderr() {
        let out = |code: i32, tail: &str, stderr: &str| GitOutput {
            code,
            stdout: format!("{}\0{tail}", "d".repeat(40)).into_bytes(),
            stderr: stderr.to_string(),
        };
        let split = "\x001\0z\0CONFLICT(directory rename unclear split)\0CONFLICT (directory rename split): Unclear where to rename z to; it was renamed to multiple other directories, with no destination getting a majority of the files.\n\0";
        assert_eq!(
            unmerged_reason(&out(1, split, "")),
            "CONFLICT (directory rename split): Unclear where to rename z to; it was renamed to multiple other directories, with no destination getting a majority of the files."
        );
        let merging = "\x001\0f.txt\0Auto-merging\0Auto-merging f.txt\n\0";
        assert_eq!(unmerged_reason(&out(1, merging, "")), NO_REASON);
        assert_eq!(
            unmerged_reason(&out(129, "", "usage: git merge-tree\n")),
            "usage: git merge-tree"
        );
    }

    /// One conflicted file leaves every staged version in the stash, never some of them.
    #[tokio::test]
    async fn a_conflict_keeps_every_staged_version_in_the_stash() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("conflict-beside", &theirs).await;
        write(dir.path(), "b.txt", "staged part\n");
        git(&repo, &["add", "b.txt"]).await;
        write(dir.path(), "b.txt", "staged part\nmore\n");
        write(dir.path(), "a.txt", "staged then undone\n");
        git(&repo, &["add", "a.txt"]).await;
        write(dir.path(), "a.txt", "v0\n");
        let outcome = switch_to(&repo, "feat").await;
        assert_put_back_conflicted(&repo, &outcome).await;
        // The files without a conflict come back unstaged.
        assert_eq!(read(dir.path(), "b.txt"), "staged part\nmore\n");
        assert_eq!(git(&repo, &["show", ":b.txt"]).await, "b0\n");
        assert_kept_staged(&repo, "b.txt", "staged part\n").await;
        assert_kept_staged(&repo, "a.txt", "staged then undone\n").await;
    }

    /// git splits this report: the conflict on stdout, the untracked file it couldn't restore
    /// on stderr. That file is then only in the entry, so no drop is offered for it.
    #[tokio::test]
    async fn a_conflict_beside_an_untracked_file_in_the_way_reports_both() {
        for staged in [true, false] {
            let (dir, repo) = setup_repo("conflict-untracked").await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            write(dir.path(), "a.txt", "theirs\n");
            write(dir.path(), "loose.txt", "theirs\n");
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            write(dir.path(), "a.txt", "mine\n");
            if staged {
                git(&repo, &["add", "a.txt"]).await;
            }
            write(dir.path(), "loose.txt", "mine\n");

            let outcome = switch_to(&repo, "feat").await;
            let AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted: true,
                stash_sha: None,
                holds_staged,
                unidentified: false,
                lost_stash: None,
            } = &outcome
            else {
                panic!("expected a conflict with no backup to drop: {outcome:?}");
            };
            assert!(stderr.contains("CONFLICT ("), "{stderr}");
            assert!(stderr.contains("loose.txt"), "{stderr}");
            assert!(stderr.contains(UNTRACKED_NOT_RESTORED), "{stderr}");
            assert_eq!(stderr.contains(STAGED_IN_STASH), staged, "{stderr}");
            assert_eq!(*holds_staged, staged);
            assert_eq!(read(dir.path(), "loose.txt"), "theirs\n");
            assert_eq!(stash_list(&repo).await.lines().count(), 1);
            assert_eq!(
                git(&repo, &["show", "refs/stash^3:loose.txt"]).await,
                "mine\n"
            );
        }
    }

    /// `rerere` dies on a held `MERGE_RR.lock` after the conflicts are written and before the
    /// untracked files, with no word about those: the entry is then their only copy.
    #[tokio::test]
    async fn a_put_back_that_dies_after_its_conflicts_offers_no_drop() {
        for staged in [true, false] {
            let (dir, repo) = setup_repo("rerere-lock").await;
            git(&repo, &["config", "rerere.enabled", "true"]).await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            write(dir.path(), "a.txt", "theirs\n");
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            write(dir.path(), "a.txt", "mine\n");
            if staged {
                git(&repo, &["add", "a.txt"]).await;
            }
            write(dir.path(), "loose.txt", "mine\n");
            let lock = dir.path().join(".git").join("MERGE_RR.lock");
            let plant = move |args: &[&str]| {
                if args.starts_with(&["stash", "apply"]) {
                    std::fs::write(&lock, "").unwrap();
                }
            };

            let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
            let AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted: true,
                stash_sha: None,
                holds_staged,
                unidentified: false,
                lost_stash: None,
            } = &outcome
            else {
                panic!("expected a conflict with no backup to drop: {outcome:?}");
            };
            assert!(stderr.contains("MERGE_RR.lock"), "{stderr}");
            assert!(!stderr.contains(UNTRACKED_NOT_RESTORED), "{stderr}");
            assert_eq!(stderr.contains(STAGED_IN_STASH), staged, "{stderr}");
            assert_eq!(*holds_staged, staged);
            assert!(!dir.path().join("loose.txt").exists());
            assert_eq!(
                git(&repo, &["show", "refs/stash^3:loose.txt"]).await,
                "mine\n"
            );
        }
    }

    /// git before 2.35 leaves the untracked files out after a conflict and doesn't say so, so
    /// under one, or one whose version can't be read, only an entry without any is offered.
    /// A later git's own report is enough, with nothing listed.
    #[tokio::test]
    async fn an_older_git_offers_no_drop_over_untracked_files() {
        for (version, untracked, offered) in [
            (Some((2, 34)), true, false),
            (Some((2, 34)), false, true),
            (None, true, false),
            (None, false, true),
            (Some((2, 35)), true, true),
        ] {
            let (dir, repo) = setup_repo("untracked-version").await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            write(dir.path(), "a.txt", "theirs\n");
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            write(dir.path(), "a.txt", "mine\n");
            if untracked {
                write(dir.path(), "loose.txt", "mine\n");
            }

            let run = TEST_GIT_VERSION.scope(version, switch_to(&repo, "feat"));
            let (outcome, spawned) = logged(|_| {}, run).await;
            let row = format!("{version:?} {untracked}: {outcome:?}");
            let AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted: true,
                stash_sha,
                ..
            } = &outcome
            else {
                panic!("expected a conflict: {row}");
            };
            assert!(!stderr.contains(UNTRACKED_NOT_RESTORED), "{row}");
            let id = rev(&repo, "refs/stash").await;
            assert_eq!(stash_sha.as_ref(), offered.then_some(&id), "{row}");
            // A listing from a folder of the repository would leave the file out.
            let folder = dir.path().join("other").to_string_lossy().into_owned();
            std::fs::create_dir(&folder).unwrap();
            let back = TEST_GIT_VERSION.scope(version, untracked_are_back(&folder, &id));
            assert_eq!(back.await, offered, "{row}");
            let applied = spawned
                .iter()
                .position(|argv| argv.starts_with(&["stash".into(), "apply".into()]));
            let after = &spawned[applied.expect("the apply ran") + 1..];
            let lists = |argv: &&Vec<String>| {
                argv[0] == "ls-tree" || (argv[0] == "ls-files" && argv[1] != "--unmerged")
            };
            let listings = usize::from(version < Some((2, 35)));
            assert_eq!(after.iter().filter(lists).count(), listings, "{row}");
        }
        assert!(installed_git().await.is_some(), "this git's own answer");
    }

    /// Another program's lock that is gone by the second try costs no staged version.
    #[tokio::test]
    async fn a_passing_index_lock_costs_no_staged_version() {
        let (dir, repo) = setup_mixed_fork("index-lock-passes").await;
        let before = mixed_state(&repo).await;
        let lock = dir.path().join(".git").join("index.lock");
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let plant = move |args: &[&str]| {
            if args[0] != "read-tree" {
                return;
            }
            match ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                0 => std::fs::write(&lock, "").unwrap(),
                1 => std::fs::remove_file(&lock).unwrap(),
                _ => {}
            }
        };
        let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
        assert_in_full(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
        let writes = spawned.iter().filter(|argv| argv[0] == "read-tree");
        assert_eq!(writes.count(), 2);
    }

    /// Another program's lock on the index from the apply on costs only what is written there:
    /// nothing without a staged version. A second apply could find the files back already.
    #[tokio::test]
    async fn a_put_back_that_meets_an_index_lock_runs_once() {
        for staged in [true, false] {
            let (dir, repo) = setup_with_feat("index-lock-once").await;
            write(dir.path(), "b.txt", "mine\n");
            if staged {
                git(&repo, &["add", "b.txt"]).await;
            }
            let lock = dir.path().join(".git").join("index.lock");
            let planted = lock.clone();
            let plant = move |args: &[&str]| {
                if args.starts_with(&["stash", "apply"]) {
                    std::fs::write(&planted, "").unwrap();
                }
            };
            let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
            std::fs::remove_file(&lock).expect("the lock was planted");
            assert_eq!(put_backs(&spawned).len(), 1);
            assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{staged}");
            assert_index_is_head(&repo).await;
            if staged {
                let stderr = without_staging(&outcome);
                assert_eq!(stderr.lines().next(), Some(STAGING_NOT_WRITTEN));
                assert_kept_staged(&repo, "b.txt", "mine\n").await;
            } else {
                assert_in_full(&outcome);
                assert!(stash_list(&repo).await.is_empty());
            }
        }
    }

    /// What another program stages while the changes go back stays staged: beside ours, or, on a
    /// path of ours, in place of all of ours.
    #[tokio::test]
    async fn a_file_staged_during_the_put_back_stays_staged() {
        for (step, file) in [
            ("stash", "other.txt"),
            ("stash", "b.txt"),
            ("read-tree", "new.txt"),
        ] {
            let (dir, repo) = setup_mixed_fork("staged-meanwhile").await;
            let before = mixed_state(&repo).await;
            let (at, root) = (repo.clone(), dir.path().to_path_buf());
            let plant = move |args: &[&str]| {
                if args[0] == step && (step != "stash" || args[1] == "apply") {
                    write(&root, file, "theirs\n");
                    git_outside(&at, &["add", file]);
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
            assert_eq!(git(&repo, &["show", &format!(":{file}")]).await, "theirs\n");
            assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
            if file == "new.txt" {
                let stderr = without_staging(&outcome);
                assert_eq!(stderr.lines().next(), Some(STAGING_NOT_WRITTEN));
                assert!(stderr.contains("'new.txt'"), "{stderr}");
                assert_eq!(
                    git(&repo, &["status", "--porcelain"]).await,
                    " D gone.txt\n M mm.txt\nA  new.txt\n?? loose.txt\n"
                );
                assert_kept_staged(&repo, "mm.txt", "staged\n").await;
                assert_kept_staged(&repo, "new.txt", "new\n").await;
            } else {
                assert_in_full(&outcome);
                assert_eq!(mixed_state(&repo).await[1..], before[1..], "{file}");
                assert!(stash_list(&repo).await.is_empty(), "{file}");
            }
        }
    }

    /// Both versions of a renamed file take the branch's edit in.
    #[tokio::test]
    async fn a_renamed_file_the_branch_changed_gets_both_versions_back() {
        let (dir, repo) = setup_repo("renamed-and-changed").await;
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        commit_all(&repo, "nine").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "f.txt", &nine("theirs", "3", "9"));
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        git(&repo, &["mv", "f.txt", "g.txt"]).await;
        write(dir.path(), "g.txt", &nine("1", "3", "work"));

        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(
            git(&repo, &["show", ":g.txt"]).await,
            nine("theirs", "3", "9")
        );
        assert_eq!(read(dir.path(), "g.txt"), nine("theirs", "3", "work"));
        let status = git(&repo, &["status", "--porcelain"]).await;
        assert_eq!(status, "RM f.txt -> g.txt\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// The staged versions are merged in a run of their own, and that one leaves the user's merge
    /// drivers alone: one can have side effects.
    #[tokio::test]
    async fn a_merge_driver_runs_once_in_a_put_back() {
        let (dir, repo) = setup_nine("driver-once", &nine("theirs", "3", "9")).await;
        let info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        write(&info, "attributes", "f.txt merge=count\n");
        let driver = "echo ran >> .git/driver-runs";
        git(&repo, &["config", "merge.count.driver", driver]).await;
        // Nothing of f.txt is staged, so the staged versions need no driver.
        git(&repo, &["reset", "-q"]).await;
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "new.txt"]).await;
        write(dir.path(), "new.txt", "new\nmore\n");

        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(git(&repo, &["show", ":new.txt"]).await, "new\n");
        assert_eq!(read(&dir.path().join(".git"), "driver-runs"), "ran\n");
    }

    /// The user's driver decides the working version alone: the staged one is a clean merge.
    #[tokio::test]
    async fn a_renamed_file_a_driver_decides_gets_both_versions_back() {
        let (dir, repo) = setup_repo("renamed-driver").await;
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        commit_all(&repo, "nine").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "f.txt", &nine("theirs", "3", "9"));
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        let info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        write(&info, "attributes", "*.txt merge=mine\n");
        git(&repo, &["config", "merge.mine.driver", "cat %B > %A"]).await;
        git(&repo, &["mv", "f.txt", "g.txt"]).await;
        write(dir.path(), "g.txt", &nine("1", "3", "work"));

        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(read(dir.path(), "g.txt"), nine("1", "3", "work"));
        assert_eq!(
            git(&repo, &["show", ":g.txt"]).await,
            nine("theirs", "3", "9")
        );
        assert!(stash_list(&repo).await.is_empty());
    }

    /// Another program opens a merge while the changes go back, or while it holds the index.
    /// Its result is what is staged, so ours would go into its commit.
    #[tokio::test]
    async fn a_merge_opened_during_the_put_back_is_kept() {
        for locked in [false, true] {
            let (dir, repo) = setup_nine("merge-meanwhile", &nine("1", "theirs", "9")).await;
            let tree = rev(&repo, "HEAD^{tree}").await;
            let other = git(&repo, &["commit-tree", &tree, "-m", "other"]).await;
            git(&repo, &["branch", "other", other.trim()]).await;
            let (at, lock) = (repo.clone(), dir.path().join(".git").join("index.lock"));
            let step = std::sync::Mutex::new(0);
            let plant = move |args: &[&str]| {
                let mut step = step.lock().unwrap();
                if locked && *step == 0 && args[0] == "read-tree" {
                    std::fs::write(&lock, "").unwrap();
                    *step = 1;
                    return;
                }
                if *step != usize::from(locked)
                    || (!locked && !args.starts_with(&["stash", "apply"]))
                {
                    return;
                }
                if locked {
                    std::fs::remove_file(&lock).unwrap();
                }
                let merge = ["merge", "-q", "--no-commit", "--strategy=ours"];
                git_outside(
                    &at,
                    &[&merge[..], &["--allow-unrelated-histories", "other"]].concat(),
                );
                *step = 2;
            };
            let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
            let why = format!("{STAGING_NOT_WRITTEN}\n{CHANGED_MEANWHILE}");
            assert_eq!(without_staging(&outcome), why, "{locked}");
            assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
            assert_index_is_head(&repo).await;
            assert_eq!(read(dir.path(), "f.txt"), nine("staged", "theirs", "work"));
            assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
        }
    }

    /// The staged versions were merged over the commit that was checked out, so one that another
    /// program makes meanwhile keeps them in the stash.
    #[tokio::test]
    async fn a_commit_during_the_put_back_keeps_the_stash() {
        let (dir, repo) = setup_mixed_fork("commit-meanwhile").await;
        let at = repo.clone();
        let plant = move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                git_outside(&at, &["commit", "-qm", "theirs", "--allow-empty"]);
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        let why = format!("{STAGING_NOT_WRITTEN}\n{CHANGED_MEANWHILE}");
        assert_eq!(without_staging(&outcome), why);
        assert_index_is_head(&repo).await;
        assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
    }

    /// git's diffs leave out a submodule under `submodule.<name>.ignore=all`, and a commit
    /// another program staged for one still stays, beside our staged versions.
    #[tokio::test]
    async fn an_ignored_submodule_staged_during_the_put_back_stays_staged() {
        let (dir, repo) = setup_repo("ignored-meanwhile").await;
        let (_lib_dir, lib) = setup_repo("ignored-meanwhile-lib").await;
        git(&repo, &["submodule", "--quiet", "add", &lib, "lib"]).await;
        // Commits the staged submodule too.
        commit_mixed_base(&repo).await;
        git(&repo, &["branch", "feat"]).await;
        git(&repo, &["config", "submodule.lib.ignore", "all"]).await;
        let sub = dir.path().join("lib").to_string_lossy().into_owned();
        configure(&sub).await;
        git(&sub, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        let two = rev(&sub, "HEAD").await;
        edit_mixed(&repo).await;

        let (at, entry) = (repo.clone(), format!("160000,{two},lib"));
        let plant = move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                git_outside(&at, &["update-index", "--cacheinfo", &entry]);
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        assert_in_full(&outcome);
        assert_eq!(rev(&repo, ":lib").await, two);
        assert_eq!(git(&repo, &["show", ":mm.txt"]).await, "staged\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// Another program stages a file no staged version touches in the last moment, once also
    /// while its own lock makes the first try fail: both are staged in the end.
    #[tokio::test]
    async fn a_file_staged_right_before_the_staged_versions_stays_beside_them() {
        for locked in [false, true] {
            let (dir, repo) = setup_mixed_fork("staged-last-moment").await;
            let before = mixed_state(&repo).await;
            let (at, root) = (repo.clone(), dir.path().to_path_buf());
            let lock = root.join(".git").join("index.lock");
            let ran = std::sync::atomic::AtomicUsize::new(0);
            let plant = move |args: &[&str]| {
                if args[0] != "read-tree" {
                    return;
                }
                let run = ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if locked && run == 0 {
                    std::fs::write(&lock, "").unwrap();
                    return;
                }
                if locked {
                    std::fs::remove_file(&lock).unwrap();
                }
                write(&root, "other.txt", "theirs\n");
                git_outside(&at, &["add", "other.txt"]);
            };
            let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
            assert_in_full(&outcome);
            let writes = spawned.iter().filter(|argv| argv[0] == "read-tree");
            assert_eq!(writes.count(), if locked { 2 } else { 1 });
            assert_eq!(git(&repo, &["show", ":other.txt"]).await, "theirs\n");
            assert_eq!(mixed_state(&repo).await[1..], before[1..], "{locked}");
            assert!(stash_list(&repo).await.is_empty());
        }
    }

    /// Another program stages a file that has a staged version of ours in the last moment:
    /// git refuses, so theirs stays and ours stays in the stash.
    #[tokio::test]
    async fn the_same_file_staged_right_before_the_staged_versions_keeps_the_stash() {
        let (dir, repo) = setup_mixed_fork("same-last-moment").await;
        let at = repo.clone();
        let plant = move |args: &[&str]| {
            if args[0] == "read-tree" {
                git_outside(&at, &["add", "mm.txt"]);
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        let stderr = without_staging(&outcome);
        assert_eq!(stderr.lines().next(), Some(STAGING_NOT_WRITTEN));
        assert!(stderr.contains("'mm.txt' would be overwritten"), "{stderr}");
        assert_eq!(
            git(&repo, &["status", "--porcelain"]).await,
            " D gone.txt\nM  mm.txt\n?? loose.txt\n?? new.txt\n"
        );
        assert_eq!(git(&repo, &["show", ":mm.txt"]).await, "worktree\n");
        assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
    }

    /// The put-back reads what is staged from a copy, so another program's lock that is gone once
    /// the staged versions go back costs nothing.
    #[tokio::test]
    async fn a_lock_gone_before_the_staged_versions_costs_nothing() {
        let (dir, repo) = setup_mixed_fork("write-tree-locked").await;
        let before = mixed_state(&repo).await;
        let lock = dir.path().join(".git").join("index.lock");
        let plant = move |args: &[&str]| {
            if args[0] == "rev-parse" && args[1].ends_with("^1^{tree}") {
                std::fs::write(&lock, "").unwrap();
            } else if args.starts_with(&["stash", "apply"]) {
                std::fs::remove_file(&lock).expect("the lock was planted");
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        assert_in_full(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    /// Without a copy of the index nothing is put back, and the kept entry is said to hold the
    /// staged versions.
    #[tokio::test]
    async fn an_index_that_cannot_be_copied_puts_nothing_back() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_mixed_fork("index-copy-fails").await;
            crate::git::compare::INDEX_COPY_FAULTS.with(|left| left.set(2));
            let (outcome, spawned) = logged(|_| {}, switch_to(&repo, target)).await;
            let why = "couldn't copy the repository's index: index copy fault";
            if target == "nope" {
                let text = kept_after_failure(&outcome, Kept::WithStaged);
                assert!(text.ends_with(&format!("\n{why}")), "{text}");
            } else {
                let AutostashOutcome::ReapplyConflicted {
                    stderr,
                    conflicted: false,
                    stash_sha: None,
                    holds_staged: true,
                    unidentified: false,
                    lost_stash: None,
                } = &outcome
                else {
                    panic!("expected nothing put back: {outcome:?}");
                };
                assert_eq!(stderr, why);
            }
            assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
            assert_eq!(read(dir.path(), "mm.txt"), "committed\n");
            assert_index_is_head(&repo).await;
            assert_kept_staged(&repo, "mm.txt", "staged\n").await;
        }
    }

    /// Another program holds the index just as the staged versions go back into it.
    #[tokio::test]
    async fn an_index_lock_before_the_staged_versions_keeps_the_stash() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_mixed_fork("index-lock").await;
            let lock = dir.path().join(".git").join("index.lock");
            let planted = lock.clone();
            let plant = move |args: &[&str]| {
                if args[0] == "read-tree" {
                    std::fs::write(&planted, "").unwrap();
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, target)).await;
            std::fs::remove_file(&lock).expect("the lock was planted");
            if target == "feat" {
                let stderr = without_staging(&outcome);
                assert_eq!(stderr.lines().next(), Some(STAGING_NOT_WRITTEN));
                assert!(stderr.contains("index.lock"), "{stderr}");
            } else {
                let stderr = kept_after_failure(&outcome, Kept::FilesBack);
                // The toast says only that the staged versions stayed behind: the reason
                // follows the operation's own error.
                let (op, why) = stderr
                    .split_once(&format!("\n{STAGING_NOT_WRITTEN}\n"))
                    .expect("the reason");
                assert!(op.contains("nope"), "{stderr}");
                assert!(why.contains("index.lock"), "{stderr}");
            }
            assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
            assert_eq!(read(dir.path(), "new.txt"), "new\n");
            assert_eq!(read(dir.path(), "loose.txt"), "loose\n");
            assert_kept_staged(&repo, "mm.txt", "staged\n").await;
        }
    }

    /// Another program stashes right before the apply, or right before the drop: our own
    /// changes come back, and its entry stays.
    #[tokio::test]
    async fn a_stash_pushed_during_the_put_back_stays() {
        for moment in [["stash", "apply"], ["stash", "list"]] {
            let (dir, repo) = setup_mixed_fork("raced-stash").await;
            let before = mixed_state(&repo).await;
            let own = push_own(&repo).await;
            let other = push_stash(dir.path(), &repo, "other\n").await;
            git(&repo, &["stash", "drop"]).await;
            let op = run_git_raw(Some(&repo), &["switch", "feat"], TEST_GIT_HANG_GUARD).await;

            let (at, id) = (repo.clone(), other.clone());
            let plant = move |args: &[&str]| {
                if args.starts_with(&moment) {
                    git_outside(&at, &["stash", "store", "-m", "other", &id]);
                }
            };
            let put_back = settle(&repo, "merge", Some(Ok(own)), true, op);
            let (outcome, _) = logged(plant, put_back).await;
            assert_in_full(&outcome.unwrap());
            assert_eq!(mixed_state(&repo).await, before, "{moment:?}");
            assert_eq!(stash_shas(&repo).await, [other], "{moment:?}");
        }
    }

    #[tokio::test]
    async fn a_sparse_checkout_keeps_its_skipped_files_skipped() {
        let (dir, repo) = setup_repo("sparse").await;
        for folder in ["in", "out"] {
            std::fs::create_dir(dir.path().join(folder)).unwrap();
            write(&dir.path().join(folder), "f.txt", "f\n");
        }
        commit_mixed_base(&repo).await;
        commit_all(&repo, "folders").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "a.txt", "feat\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        git(&repo, &["sparse-checkout", "set", "--cone", "in"]).await;
        edit_mixed(&repo).await;
        write(&dir.path().join("in"), "f.txt", "staged\n");
        git(&repo, &["add", "in/f.txt"]).await;
        let before = mixed_state(&repo).await;
        let tags = git(&repo, &["ls-files", "-t"]).await;
        assert!(tags.contains("S out/f.txt"), "{tags}");

        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
        assert_eq!(git(&repo, &["ls-files", "-t"]).await, tags);
        assert_eq!(git(&repo, &["show", ":in/f.txt"]).await, "staged\n");
        assert!(!dir.path().join("out").join("f.txt").exists());
    }

    #[tokio::test]
    async fn a_linked_worktree_gets_its_staged_versions_back() {
        let (_dir, repo) = setup_repo("worktree-main").await;
        commit_mixed_base(&repo).await;
        git(&repo, &["branch", "feat"]).await;
        let parent = temp("worktree-linked");
        let linked = parent.path().join("wt").to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "-b", "side", &linked]).await;
        let linked_dir = std::path::Path::new(&linked);
        git(&linked, &["switch", "-q", "feat"]).await;
        write(linked_dir, "a.txt", "feat\n");
        commit_all(&linked, "feat").await;
        git(&linked, &["switch", "-q", "side"]).await;
        edit_mixed(&linked).await;
        let before = mixed_state(&linked).await;

        let outcome = switch_to(&linked, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(read(linked_dir, "a.txt"), "feat\n");
        assert_mixed_back(&linked, &before, &outcome).await;
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, "");
    }

    /// Merging the staged versions makes a commit object, which asks for no identity of the
    /// user's and no signature.
    #[tokio::test]
    async fn no_identity_or_signing_key_is_needed_for_the_staged_versions() {
        let (_dir, repo) = setup_mixed_fork("no-identity").await;
        for key in ["user.name", "user.email"] {
            git(&repo, &["config", "--unset", key]).await;
        }
        for (key, value) in [
            ("user.useConfigOnly", "true"),
            ("commit.gpgsign", "true"),
            ("user.signingkey", "no-such-key"),
            ("gpg.program", "no-such-program"),
        ] {
            git(&repo, &["config", key, value]).await;
        }
        let before = mixed_state(&repo).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
    }

    /// A `post-checkout` hook that fails makes a landed switch exit non-zero, so a failed
    /// operation can leave HEAD on commits the staged versions conflict with.
    #[tokio::test]
    async fn a_failed_operation_that_moved_head_touches_nothing_on_a_conflict() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("moved-head", &theirs).await;
        let hooks = dir.path().join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        crate::test_exec::write_executable(&hooks.join("post-checkout"), "#!/bin/sh\nexit 1\n");

        let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
        // A plain pop would lose the staged versions, so the payload says where they are.
        let text = kept_after_failure(&outcome, Kept::WithStaged);
        let op = text.strip_suffix(&format!("\n{STAGING_CONFLICTS}\nf.txt"));
        assert!(op.is_some_and(|op| op.contains("feat")), "{outcome:?}");
        assert_eq!(head_branch(&repo).await, "feat");
        assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
        assert_eq!(read(dir.path(), "f.txt"), theirs);
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, "");
        assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
    }

    /// The entry disappeared while the operation ran: nothing is put back, or said to be.
    #[tokio::test]
    async fn a_vanished_stash_is_reported_and_nothing_is_touched() {
        let (_dir, repo) = setup_repo("vanished-stash").await;
        for (word, failed) in [("HEAD", false), ("nope", true)] {
            let args = ["rev-parse", "--verify", word];
            let op = run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD).await;
            let missing = "1".repeat(40);
            let own = Some(Ok(missing.clone()));
            let (outcome, spawned) = logged(|_| {}, settle(&repo, "merge", own, true, op)).await;
            let outcome = outcome.unwrap();
            let (text, lost) = match &outcome {
                AutostashOutcome::OpFailedStashKept {
                    stderr,
                    in_progress: false,
                    holds_staged: false,
                    restored: false,
                    unidentified: false,
                    lost_stash,
                } if failed => (stderr, lost_stash),
                AutostashOutcome::ReapplyConflicted {
                    stderr,
                    conflicted: false,
                    stash_sha: None,
                    holds_staged: false,
                    unidentified: false,
                    lost_stash,
                } if !failed => (stderr, lost_stash),
                other => panic!("expected nothing put back: {other:?}"),
            };
            assert_eq!(lost.as_ref(), Some(&missing));
            assert!(text.contains(&format!("\n{STASH_NOT_LISTED}\n")), "{text}");
            assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
        }
    }

    // ---- the stash list is shared -------------------------------------------

    /// A linked worktree, on the same commit or with `ahead` on one of its own, so that its
    /// stashes have another base.
    async fn setup_sibling(repo: &str, ahead: bool) -> (tempfile::TempDir, String) {
        let parent = temp("sibling");
        let sibling = parent.path().join("wt").to_string_lossy().into_owned();
        git(repo, &["worktree", "add", "-q", "-b", "side", &sibling]).await;
        if ahead {
            git(&sibling, &["commit", "-q", "--allow-empty", "-m", "side"]).await;
        }
        (parent, sibling)
    }

    fn stash_in(sibling: &str) {
        write(std::path::Path::new(sibling), "b.txt", "sibling\n");
        git_outside(sibling, &["stash", "push", "-q"]);
    }

    #[tokio::test]
    async fn a_stash_of_a_sibling_worktree_is_left_alone() {
        for staged in [true, false] {
            for (step, target) in [("switch", "feat"), ("merge", "feat"), ("switch", "nope")] {
                let (dir, repo) = if staged {
                    setup_mixed_fork("sibling-stash").await
                } else {
                    setup_with_feat("sibling-stash").await
                };
                write(dir.path(), "b.txt", "mine\n");
                let (_parent, sibling) = setup_sibling(&repo, true).await;
                let status = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
                let index = index_but_a(&repo).await;

                let plant = move |args: &[&str]| {
                    if args[0] == step {
                        stash_in(&sibling);
                    }
                };
                let state = AppState::default();
                let run = async {
                    match step {
                        "merge" => git_merge_autostash_core(&state, repo.clone(), target.into())
                            .await
                            .unwrap(),
                        _ => switch_to(&repo, target).await,
                    }
                };
                let (outcome, _) = logged(plant, run).await;
                if target == "nope" {
                    assert_restored(&outcome);
                } else {
                    assert_in_full(&outcome);
                }
                let row = format!("{staged} {step} {target}");
                let after = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
                assert_eq!(after, status, "{row}");
                assert_eq!(index_but_a(&repo).await, index, "{row}");
                assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{row}");
                assert_eq!(stash_shas(&repo).await.len(), 1, "{row}");
                let kept = git(&repo, &["show", "refs/stash:b.txt"]).await;
                assert_eq!(kept, "sibling\n", "{row}");
            }
        }
    }

    /// The banner can drop only the entry on top, which is the sibling's.
    #[tokio::test]
    async fn a_conflict_under_a_siblings_stash_offers_no_drop() {
        let (_dir, repo) = setup_nine("sibling-conflict", &nine("theirs", "3", "9")).await;
        let (_parent, sibling) = setup_sibling(&repo, true).await;
        let plant = move |args: &[&str]| {
            if args[0] == "switch" {
                stash_in(&sibling);
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    stash_sha: None,
                    holds_staged: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).contains(STASH_NOT_LISTED));
        assert_eq!(stash_shas(&repo).await.len(), 2);
        assert_eq!(git(&repo, &["show", "stash@{0}:b.txt"]).await, "sibling\n");
        let ours = git(&repo, &["show", "stash@{1}^2:f.txt"]).await;
        assert_eq!(ours, nine("staged", "3", "9"));
    }

    #[tokio::test]
    async fn an_entry_dropped_by_another_program_still_comes_back() {
        for staged in [true, false] {
            let (dir, repo) = setup_mixed_fork("dropped-meanwhile").await;
            if !staged {
                git(&repo, &["reset", "-q"]).await;
            }
            let status = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
            let at = repo.clone();
            let plant = move |args: &[&str]| {
                if args[0] == "switch" {
                    git_outside(&at, &["stash", "drop", "-q"]);
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
            assert_in_full(&outcome);
            let after = git(&repo, &["status", "--porcelain=v1", "-z"]).await;
            assert_eq!(after, status, "{staged}");
            assert_eq!(read(dir.path(), "mm.txt"), "worktree\n");
            assert!(stash_list(&repo).await.is_empty(), "{staged}");
        }
    }

    /// Kept means listed: an entry another program dropped is stored back under its message,
    /// after a conflict and after a refused switch whose staged versions can't go back.
    #[tokio::test]
    async fn an_entry_dropped_by_another_program_is_listed_again_when_kept() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_nine("dropped-kept", &nine("theirs", "3", "9")).await;
            let work = read(dir.path(), "f.txt");
            git(&repo, &["stash", "push", "-q", "-m", "older"]).await;
            let older = rev(&repo, "refs/stash").await;
            git(&repo, &["stash", "apply", "-q", "--index"]).await;
            assert_eq!(read(dir.path(), "f.txt"), work);
            let on = git(&repo, &["log", "-1", "--format=%h %s"]).await;

            let (at, root) = (repo.clone(), dir.path().to_path_buf());
            let plant = move |args: &[&str]| {
                if args[0] != "switch" {
                    return;
                }
                git_outside(&at, &["stash", "drop", "-q"]);
                if target == "nope" {
                    write(&root, "b.txt", "theirs\n");
                    git_outside(&at, &["add", "b.txt"]);
                }
            };
            let (outcome, spawned) = logged(plant, switch_to(&repo, target)).await;
            if target == "nope" {
                let text = kept_after_failure(&outcome, Kept::WithStaged);
                assert!(text.ends_with(STAGING_NOT_TRIED), "{text}");
                assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
            } else {
                assert!(
                    matches!(
                        outcome,
                        AutostashOutcome::ReapplyConflicted {
                            conflicted: true,
                            holds_staged: true,
                            ..
                        }
                    ),
                    "{outcome:?}"
                );
                assert_eq!(stderr_of(&outcome).lines().last(), Some(STAGED_IN_STASH));
            }
            let listed = git(&repo, &["stash", "list", "--format=%gs"]).await;
            let listed: Vec<&str> = listed.lines().collect();
            let ours = format!("WIP on main: {}", on.trim());
            assert_eq!(listed, [ours.as_str(), "On main: older"], "{target}");
            assert_eq!(rev(&repo, "stash@{1}").await, older);
            let kept = git(&repo, &["show", "refs/stash^2:f.txt"]).await;
            assert_eq!(kept, nine("staged", "3", "9"), "{target}");
        }
    }

    /// Runs `plant` once, right before our own push or right after it.
    fn around_our_push(
        after: bool,
        plant: impl Fn() + Send + Sync + 'static,
    ) -> impl Fn(&[&str]) + Send + Sync + 'static {
        let pushed = std::sync::atomic::AtomicBool::new(false);
        move |args: &[&str]| {
            let pushing = args.starts_with(&["stash", "push"]);
            // The first command after the push is the read that looks for our entry.
            let was_pushed = pushed.swap(pushing, std::sync::atomic::Ordering::SeqCst);
            if (after && was_pushed) || (!after && pushing) {
                plant();
            }
        }
    }

    /// The entry on top is ours only right over the one that was there before, whatever commit
    /// it was made on: every one here is made on the same.
    #[tokio::test]
    async fn only_an_entry_right_over_the_old_top_is_ours() {
        for older in [false, true] {
            for sibling_after in [None, Some(false), Some(true)] {
                let (dir, repo) = setup_repo("own-entry").await;
                let (_parent, sibling) = setup_sibling(&repo, false).await;
                if older {
                    push_stash(dir.path(), &repo, "older\n").await;
                }
                write(dir.path(), "a.txt", "mine\n");
                let own = match sibling_after {
                    None => autostash_push(&repo).await,
                    Some(after) => {
                        let plant = around_our_push(after, move || stash_in(&sibling));
                        logged(plant, autostash_push(&repo)).await.0
                    }
                };
                let own = own.unwrap().expect("something to stash");

                let row = format!("{older} {sibling_after:?}: {own:?}");
                let listed = stash_shas(&repo).await;
                let count = 1 + usize::from(older) + usize::from(sibling_after.is_some());
                assert_eq!(listed.len(), count, "{row}");
                let head = rev(&repo, "HEAD").await;
                for id in &listed {
                    assert_eq!(rev(&repo, &format!("{id}^1")).await, head, "{row}");
                }
                match sibling_after {
                    None => assert_eq!(own.as_ref(), Ok(&listed[0]), "{row}"),
                    Some(_) => {
                        let why = format!("{STASH_NOT_IDENTIFIED}\n{STASHED_MEANWHILE}");
                        assert_eq!(own, Err(why), "{row}");
                    }
                }
            }
        }
    }

    /// Without the list from before the push nothing tells our entry from another, but the
    /// changes are stashed all the same.
    #[tokio::test]
    async fn a_list_unread_before_the_push_leaves_our_entry_unknown() {
        let (dir, repo) = setup_repo("unread-list").await;
        write(dir.path(), "a.txt", "mine\n");
        let spent = std::sync::atomic::AtomicBool::new(false);
        let expiry: crate::git::runner::RunExpiryHook =
            std::sync::Arc::new(move |args: &[&str]| {
                let read = args.starts_with(&["stash", "list"]);
                (read && !spent.swap(true, std::sync::atomic::Ordering::SeqCst))
                    .then(|| Box::pin(std::future::ready(())) as crate::git::runner::RunExpiry)
            });
        let push = crate::git::runner::GIT_RUN_EXPIRY.scope(expiry, autostash_push(&repo));
        let own = push.await.unwrap().expect("something to stash");
        let why = own.expect_err("nothing to compare with");
        assert!(why.starts_with(STASH_NOT_IDENTIFIED), "{why}");
        assert!(why.contains("timed out"), "{why}");
        assert_eq!(git(&repo, &["show", "refs/stash:a.txt"]).await, "mine\n");
        assert_eq!(read(dir.path(), "a.txt"), "v0\n");
    }

    /// Another worktree stashes right before our push, or between it and the read of its id:
    /// which entry is ours isn't known then, so nothing is put back and both stay.
    #[tokio::test]
    async fn a_stash_pushed_around_ours_is_never_put_back() {
        for (target, after, ahead) in [
            ("feat", true, true),
            ("feat", true, false),
            ("feat", false, false),
            ("nope", true, false),
            ("nope", false, true),
        ] {
            let (dir, repo) = setup_mixed_fork("pushed-around").await;
            let (_parent, sibling) = setup_sibling(&repo, ahead).await;
            let plant = around_our_push(after, move || stash_in(&sibling));
            let (outcome, spawned) = logged(plant, switch_to(&repo, target)).await;
            let why = format!("{STASH_NOT_IDENTIFIED}\n{STASHED_MEANWHILE}");
            if target == "nope" {
                let text = kept_after_failure(&outcome, Kept::Plain);
                let op = text.strip_suffix(&format!("\n{why}"));
                assert!(op.is_some_and(|op| op.contains("nope")), "{text}");
            } else {
                let AutostashOutcome::ReapplyConflicted {
                    stderr,
                    conflicted: false,
                    stash_sha: None,
                    holds_staged: false,
                    unidentified: true,
                    lost_stash: None,
                } = &outcome
                else {
                    panic!("expected nothing put back: {outcome:?}");
                };
                assert_eq!(stderr, &why);
            }
            assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
            assert_eq!(read(dir.path(), "mm.txt"), "committed\n");
            assert_eq!(stash_shas(&repo).await.len(), 2);
            let ours = format!("stash@{{{}}}^2:mm.txt", usize::from(after));
            assert_eq!(git(&repo, &["show", &ours]).await, "staged\n");
        }
    }

    // ---- an entry that left the list ----------------------------------------

    /// Holds the lock of the stash ref as each of our `stash store` runs starts, so git can't
    /// store anything back; the caller frees it.
    fn block_store(repo: &str) -> (impl Fn(&[&str]) + Send + Sync + 'static, std::path::PathBuf) {
        let lock = std::path::Path::new(repo).join(".git/refs/stash.lock");
        let planted = lock.clone();
        let plant = move |args: &[&str]| {
            if args.starts_with(&["stash", "store"]) {
                std::fs::write(&planted, "").unwrap();
            }
        };
        (plant, lock)
    }

    /// Another program's stash lands between our look at the list and the drop, which takes it
    /// in place of ours, and git can't store it back.
    #[tokio::test]
    async fn an_entry_our_drop_took_and_lost_is_named() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_with_feat("drop-took-other").await;
            let other = push_stash(dir.path(), &repo, "other\n").await;
            git(&repo, &["stash", "drop"]).await;
            write(dir.path(), "b.txt", "mine\n");
            let (at, id) = (repo.clone(), other.clone());
            let raced: std::sync::Arc<dyn Fn() + Send + Sync> = std::sync::Arc::new(move || {
                git_outside(&at, &["stash", "store", "-m", "other", &id]);
            });
            let (plant, lock) = block_store(&repo);

            let run = STASH_SLOT_LOCATED_HOOK.scope(raced, switch_to(&repo, target));
            let (outcome, _) = logged(plant, run).await;
            std::fs::remove_file(&lock).expect("the lock was planted");
            let lost = match &outcome {
                AutostashOutcome::Reapplied { lost_stash } if target == "feat" => lost_stash,
                AutostashOutcome::OpFailedRestored { lost_stash, .. } if target == "nope" => {
                    lost_stash
                }
                other => panic!("expected the changes back: {other:?}"),
            };
            assert_eq!(lost.as_ref(), Some(&other), "{target}");
            assert_eq!(read(dir.path(), "b.txt"), "mine\n");
            // Ours is the spare copy that stayed.
            assert_eq!(stash_list(&repo).await.lines().count(), 1);
            assert_eq!(git(&repo, &["show", "refs/stash:b.txt"]).await, "mine\n");
        }
    }

    /// Another worktree stashes at the moment of our push, on the ends that put nothing back: the
    /// outcome says that no entry is known to be ours.
    #[tokio::test]
    async fn an_entry_that_is_not_known_is_said_to_be() {
        #[derive(Debug, Clone, Copy, PartialEq)]
        enum End {
            Stashed,
            Paused,
            Reapply,
        }
        let ends = [End::Stashed, End::Paused, End::Reapply];
        for (raced, end) in ends.iter().flat_map(|end| [(true, *end), (false, *end)]) {
            let paused = end == End::Paused;
            let (dir, repo) = setup_with_feat("unidentified").await;
            let (_parent, sibling) = setup_sibling(&repo, false).await;
            if paused {
                write(dir.path(), "a.txt", "main\n");
                commit_all(&repo, "main").await;
            } else {
                write(dir.path(), "a.txt", "mine\n");
            }
            write(dir.path(), "b.txt", "mine\n");
            let plant = around_our_push(true, move || {
                if raced {
                    stash_in(&sibling);
                }
            });
            let state = AppState::default();
            let run = async {
                if paused {
                    git_merge_autostash_core(&state, repo.clone(), "feat".into()).await
                } else {
                    let reapply = end == End::Reapply;
                    git_switch_autostash_core(&state, repo.clone(), "feat".into(), None, reapply)
                        .await
                }
            };
            let outcome = logged(plant, run).await.0.unwrap();
            let said = match (&outcome, end) {
                (AutostashOutcome::StashedOnly { unidentified, .. }, End::Stashed) => unidentified,
                (
                    AutostashOutcome::OpFailedStashKept {
                        in_progress: true,
                        unidentified,
                        ..
                    },
                    End::Paused,
                ) => unidentified,
                (
                    AutostashOutcome::ReapplyConflicted {
                        conflicted,
                        unidentified,
                        ..
                    },
                    End::Reapply,
                ) => {
                    assert_ne!(*conflicted, raced, "{outcome:?}");
                    unidentified
                }
                other => panic!("{raced} {end:?}: {other:?}"),
            };
            assert_eq!(*said, raced, "{end:?}: {outcome:?}");
        }
    }

    /// Another program drops our entry during the operation, on every end that keeps it: it is
    /// listed again, or named when git can't store it back.
    #[tokio::test]
    async fn our_entry_dropped_by_another_program_is_listed_again_or_named() {
        #[derive(Debug, Clone, Copy, PartialEq)]
        enum End {
            StashedOnly,
            Conflict,
            WithoutStaging,
            Refused,
        }
        for blocked in [false, true] {
            for end in [
                End::StashedOnly,
                End::Conflict,
                End::WithoutStaging,
                End::Refused,
            ] {
                let theirs = nine("theirs", "3", "9");
                let (dir, repo) = setup_nine("lost-own", &theirs).await;
                if end == End::WithoutStaging {
                    // Only the staged version conflicts.
                    write(dir.path(), "f.txt", &nine("1", "3", "9"));
                }
                let (at, root) = (repo.clone(), dir.path().to_path_buf());
                let (block, lock) = block_store(&repo);
                let plant = move |args: &[&str]| {
                    if blocked {
                        block(args);
                    }
                    if args[0] != "switch" {
                        return;
                    }
                    git_outside(&at, &["stash", "drop", "-q"]);
                    if end == End::Refused {
                        write(&root, "b.txt", "theirs\n");
                        git_outside(&at, &["add", "b.txt"]);
                    }
                };
                let target = if end == End::Refused { "nope" } else { "feat" };
                let (state, reapply) = (AppState::default(), end != End::StashedOnly);
                let switch =
                    git_switch_autostash_core(&state, repo.clone(), target.into(), None, reapply);
                let (outcome, _) = logged(plant, switch).await;
                let outcome = outcome.unwrap();
                if blocked {
                    std::fs::remove_file(&lock).expect("the lock was planted");
                }

                let (text, lost) = match (&outcome, end) {
                    (
                        AutostashOutcome::StashedOnly {
                            unidentified: false,
                            lost_stash,
                        },
                        End::StashedOnly,
                    ) => (None, lost_stash),
                    (
                        AutostashOutcome::ReapplyConflicted {
                            stderr,
                            conflicted: true,
                            stash_sha: None,
                            holds_staged: true,
                            unidentified: false,
                            lost_stash,
                        },
                        End::Conflict,
                    )
                    | (
                        AutostashOutcome::ReappliedWithoutStaging { stderr, lost_stash },
                        End::WithoutStaging,
                    )
                    | (
                        AutostashOutcome::OpFailedStashKept {
                            stderr,
                            in_progress: false,
                            holds_staged: true,
                            restored: false,
                            unidentified: false,
                            lost_stash,
                        },
                        End::Refused,
                    ) => (Some(stderr), lost_stash),
                    other => panic!("{blocked}: {other:?}"),
                };
                if let Some(text) = text {
                    let told = text.contains(&format!("\n{STASH_NOT_LISTED}\n"));
                    assert_eq!(told, blocked, "{end:?}: {text}");
                }
                let listed = stash_shas(&repo).await;
                let id = if blocked {
                    assert_eq!(listed, Vec::<String>::new(), "{end:?}");
                    lost.clone().expect("the lost entry")
                } else {
                    assert_eq!(lost, &None, "{end:?}");
                    assert_eq!(listed.len(), 1, "{end:?}");
                    listed[0].clone()
                };
                let staged = git(&repo, &["show", &format!("{id}^2:f.txt")]).await;
                assert_eq!(staged, nine("staged", "3", "9"), "{blocked} {end:?}");
            }
        }
    }

    /// `main` and `feat` diverged, with `word` as `main`'s merge option.
    async fn setup_merge_option(marker: &str, word: &str) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_with_feat(marker).await;
        commit_mixed_base(&repo).await;
        git(&repo, &["config", "branch.main.mergeoptions", word]).await;
        (dir, repo)
    }

    /// The merge's own staged result, and `MERGE_HEAD` when `open` (`SQUASH_MSG` otherwise),
    /// survived the put-back.
    async fn assert_merge_result_kept(repo: &str, open: bool, outcome: &AutostashOutcome) {
        assert_eq!(git(repo, &["show", ":a.txt"]).await, "feat\n");
        let status = git(repo, &["status", "--porcelain=v1", "-z"]).await;
        assert!(
            status.split('\0').any(|entry| entry == "M  a.txt"),
            "{outcome:?}: {status:?}"
        );
        assert_eq!(
            crate::git::ops::op_state(repo).await.unwrap().merging,
            open,
            "{outcome:?}"
        );
        let squash_msg = std::path::Path::new(repo).join(".git").join("SQUASH_MSG");
        assert_eq!(squash_msg.exists(), !open, "{outcome:?}");
    }

    /// Merges `feat` with the changes there are stashed across it. Answers the outcome, the
    /// commands and the index as the merge itself left it.
    async fn merge_over(
        repo: &str,
        plant: impl Fn(&[&str]) + Send + Sync + 'static,
    ) -> (AutostashOutcome, Vec<Vec<String>>, String) {
        let index = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let (at, merged) = (repo.to_string(), index.clone());
        let look = move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                let listed = std::process::Command::new("git")
                    .test_git_env()
                    .args(["ls-files", "-s"])
                    .current_dir(&at)
                    .output()
                    .expect("spawn git");
                *merged.lock().unwrap() = String::from_utf8(listed.stdout).unwrap();
            }
            plant(args);
        };
        let state = AppState::default();
        let merge = git_merge_autostash_core(&state, repo.into(), "feat".into());
        let (outcome, spawned) = logged(look, merge).await;
        let index = index.lock().unwrap().clone();
        assert!(!index.is_empty());
        (outcome.unwrap(), spawned, index)
    }

    /// [`merge_over`] with [`edit_mixed`]'s edits, `new.txt` edited again.
    async fn merge_over_mixed(
        dir: &std::path::Path,
        repo: &str,
        plant: impl Fn(&[&str]) + Send + Sync + 'static,
    ) -> (AutostashOutcome, Vec<Vec<String>>, String) {
        edit_mixed(repo).await;
        write(dir, "new.txt", "new\nmore\n");
        let merged = merge_over(repo, plant).await;
        assert!(merged.2.contains("\tmm.txt\n") && !merged.2.contains("new.txt"));
        merged
    }

    /// [`merge_over_mixed`]'s edits are back in the files and all of them in the stash.
    async fn assert_mixed_in_the_files(dir: &std::path::Path, repo: &str) {
        assert_eq!(read(dir, "mm.txt"), "worktree\n");
        assert_eq!(read(dir, "new.txt"), "new\nmore\n");
        assert_eq!(read(dir, "loose.txt"), "loose\n");
        assert!(!dir.join("gone.txt").exists());
        assert_kept_staged(repo, "mm.txt", "staged\n").await;
        assert_kept_staged(repo, "new.txt", "new\n").await;
    }

    /// A merge that exits 0 with its result staged (`--no-commit`, `--squash`): the staged
    /// versions would replace it, so they stay in the stash, and a new file comes back
    /// unstaged, or finishing the merge would commit it.
    #[tokio::test]
    async fn a_merge_left_staged_is_kept_under_the_put_back() {
        for (word, open) in [("--no-commit", true), ("--squash", false)] {
            let (dir, repo) = setup_merge_option("merge-left-staged", word).await;
            let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, |_| {}).await;
            assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED, "{word}");
            assert_merge_result_kept(&repo, open, &outcome).await;
            assert_eq!(git(&repo, &["ls-files", "-s"]).await, index, "{word}");
            let status = git(&repo, &["status", "--porcelain"]).await;
            assert!(status.contains("?? new.txt\n"), "{word}: {status}");
            assert_mixed_in_the_files(dir.path(), &repo).await;
        }
    }

    /// What another program stages while the changes go back, or once they are, stays staged
    /// beside the merge's result.
    #[tokio::test]
    async fn a_file_staged_beside_an_open_merge_stays_staged() {
        for (moment, file) in [
            (&["stash", "apply"][..], "other.txt"),
            (&["stash", "apply"][..], "b.txt"),
            (&AFTER_THE_APPLY[..], "new.txt"),
        ] {
            let (dir, repo) = setup_merge_option("staged-beside", "--no-commit").await;
            let (at, root) = (repo.clone(), dir.path().to_path_buf());
            let plant = move |args: &[&str]| {
                if args.starts_with(moment) {
                    write(&root, file, "theirs\n");
                    git_outside(&at, &["add", file]);
                }
            };
            let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, plant).await;
            let row = format!("{moment:?} {file}: {outcome:?}");
            assert_eq!(git(&repo, &["show", &format!(":{file}")]).await, "theirs\n");
            assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED, "{row}");
            // Beside that file the index is the merge's own.
            let kept = index.lines().filter(|line| !line.ends_with(file));
            let kept: Vec<&str> = kept.collect();
            assert_eq!(index_without(&repo, file).await, kept, "{row}");
        }
    }

    /// The look for our entry in the list that follows the put-back of one that is kept.
    const AFTER_THE_APPLY: [&str; 3] = ["stash", "list", "--format=%gd%x09%H"];

    /// What another program stages stays staged when it equals what the apply left in the files
    /// too.
    #[tokio::test]
    async fn the_entrys_own_content_staged_beside_an_open_merge_stays_staged() {
        for (add, gone) in [(["add", "mm.txt"], " D"), (["add", "-u"], "D ")] {
            let (dir, repo) = setup_merge_option("same-content", "--no-commit").await;
            let at = repo.clone();
            let plant = move |args: &[&str]| {
                if args == AFTER_THE_APPLY {
                    git_outside(&at, &add);
                }
            };
            let (outcome, _, _) = merge_over_mixed(dir.path(), &repo, plant).await;
            assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED, "{add:?}");
            assert_eq!(
                git(&repo, &["status", "--porcelain"]).await,
                format!("M  a.txt\n{gone} gone.txt\nM  mm.txt\n?? loose.txt\n?? new.txt\n"),
                "{add:?}"
            );
            assert_mixed_in_the_files(dir.path(), &repo).await;
        }
    }

    /// Another program ends the merge while the changes go back: its commit is what is staged, and
    /// none of it goes out again.
    #[tokio::test]
    async fn a_merge_ended_during_the_put_back_is_left_as_it_is() {
        let commit = &["commit", "-qm", "theirs"][..];
        for (word, end) in [
            ("--no-commit", commit),
            ("--squash", commit),
            ("--no-commit", &["merge", "--quit"][..]),
        ] {
            let (dir, repo) = setup_merge_option("merge-ended", word).await;
            let at = repo.clone();
            let plant = move |args: &[&str]| {
                if args.starts_with(&["stash", "apply"]) {
                    git_outside(&at, end);
                }
            };
            let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, plant).await;
            let row = format!("{word} {end:?}: {outcome:?}");
            assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED, "{row}");
            assert!(!crate::git::ops::op_state(&repo).await.unwrap().merging);
            assert_eq!(git(&repo, &["ls-files", "-s"]).await, index, "{row}");
            if end == commit {
                assert_index_is_head(&repo).await;
            }
            assert_mixed_in_the_files(dir.path(), &repo).await;
        }
    }

    /// The entry holds a folder where the merge has a file, which stays staged.
    #[tokio::test]
    async fn a_file_turned_into_a_folder_stays_out_of_an_open_merge() {
        let (dir, repo) = setup_merge_option("file-to-folder", "--no-commit").await;
        git(&repo, &["rm", "-q", "mm.txt"]).await;
        std::fs::create_dir(dir.path().join("mm.txt")).unwrap();
        write(dir.path(), "mm.txt/in.txt", "in\n");
        git(&repo, &["add", "mm.txt"]).await;
        let (outcome, _, index) = merge_over(&repo, |_| {}).await;
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert!(index.contains("\tmm.txt\n"), "{index}");
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert_eq!(read(dir.path(), "mm.txt/in.txt"), "in\n");
        assert_kept_staged(&repo, "mm.txt/in.txt", "in\n").await;
    }

    /// Nothing at all is written into the index of an open merge without a conflict, by git's own
    /// apply either, which would leave the same entries with other file times.
    #[tokio::test]
    async fn an_open_merges_index_is_not_written() {
        let (dir, repo) = setup_merge_option("nothing-added", "--no-commit").await;
        write(dir.path(), "mm.txt", "staged\n");
        git(&repo, &["add", "mm.txt"]).await;
        let file = dir.path().join(".git").join("index");
        let (at, before) = (
            file.clone(),
            std::sync::Arc::new(std::sync::Mutex::new(vec![])),
        );
        let seen = before.clone();
        let look = move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                *seen.lock().unwrap() = std::fs::read(&at).unwrap();
            }
        };
        let (outcome, spawned, index) = merge_over(&repo, look).await;
        assert!(std::fs::read(&file).unwrap() == *before.lock().unwrap());
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        let writes = |argv: &Vec<String>| ["read-tree", "update-index"].contains(&argv[0].as_str());
        assert!(!spawned.iter().any(writes), "{spawned:?}");
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert_eq!(read(dir.path(), "mm.txt"), "staged\n");
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
    }

    /// A file that only the merge deleted is in the entry's own trees and doesn't come back.
    #[tokio::test]
    async fn a_file_the_merge_deleted_stays_out_of_its_index() {
        let (dir, repo) = setup_merge_option("merge-deletes", "--no-commit").await;
        git(&repo, &["switch", "-q", "feat"]).await;
        git(&repo, &["rm", "-q", "b.txt"]).await;
        git(&repo, &["commit", "-qm", "feat deletes"]).await;
        git(&repo, &["switch", "-q", "main"]).await;
        let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, |_| {}).await;
        assert!(!index.contains("b.txt"), "{index}");
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert!(!dir.path().join("b.txt").exists());
        assert_mixed_in_the_files(dir.path(), &repo).await;
    }

    /// git's plain apply stages the commit of a submodule the config ignores too, and finishing
    /// the merge would commit it.
    #[tokio::test]
    async fn an_ignored_submodule_commit_stays_out_of_an_open_merge() {
        let (dir, repo) = setup_merge_option("ignored-open-merge", "--no-commit").await;
        let (_lib_dir, lib) = setup_repo("ignored-open-merge-lib").await;
        git(&repo, &["submodule", "--quiet", "add", &lib, "lib"]).await;
        commit_all(&repo, "lib").await;
        git(&repo, &["config", "submodule.lib.ignore", "all"]).await;
        let sub = dir.path().join("lib").to_string_lossy().into_owned();
        configure(&sub).await;
        git(&sub, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        let two = rev(&sub, "HEAD").await;
        let entry = format!("160000,{two},lib");
        git(&repo, &["update-index", "--cacheinfo", &entry]).await;
        // git takes the ignored commit alone for no change, and stashes nothing.
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "new.txt"]).await;
        let (outcome, _, index) = merge_over(&repo, |_| {}).await;
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert_eq!(rev(&repo, "refs/stash^2:lib").await, two);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_new_file_with_a_raw_byte_name_stays_out_of_an_open_merge() {
        use std::os::unix::ffi::OsStrExt;
        let (dir, repo) = setup_merge_option("raw-byte-name", "--no-commit").await;
        git(&repo, &["config", "core.quotePath", "false"]).await;
        let name = std::ffi::OsStr::from_bytes(b"b\xff\t\"z\n");
        std::fs::write(dir.path().join(name), "raw\n").unwrap();
        git(&repo, &["add", "."]).await;
        let (outcome, _, index) = merge_over(&repo, |_| {}).await;
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert!(dir.path().join(name).exists());
    }

    #[tokio::test]
    async fn a_renamed_file_stays_out_of_an_open_merge() {
        let (dir, repo) = setup_repo("renamed-open-merge").await;
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        commit_all(&repo, "nine").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "f.txt", &nine("theirs", "3", "9"));
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(dir.path(), "a.txt", "main\n");
        commit_all(&repo, "main").await;
        git(
            &repo,
            &["config", "branch.main.mergeoptions", "--no-commit"],
        )
        .await;
        git(&repo, &["mv", "f.txt", "g.txt"]).await;
        write(dir.path(), "g.txt", &nine("1", "3", "work"));

        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "feat".into())
            .await
            .unwrap();
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert_eq!(read(dir.path(), "g.txt"), nine("theirs", "3", "work"));
        let status = git(&repo, &["status", "--porcelain"]).await;
        assert_eq!(status, "MD f.txt\n?? g.txt\n");
    }

    /// git's apply stops at an untracked file in the way with the tracked changes already back,
    /// its new files staged. Finishing the merge would commit those.
    #[tokio::test]
    async fn an_untracked_file_in_the_way_leaves_an_open_merges_index_alone() {
        for (word, open) in [("--no-commit", true), ("--squash", false)] {
            let (dir, repo) = setup_merge_option("open-merge-in-way", word).await;
            git(&repo, &["switch", "-q", "feat"]).await;
            write(dir.path(), "loose.txt", "theirs\n");
            commit_all(&repo, "feat loose").await;
            git(&repo, &["switch", "-q", "main"]).await;
            let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, |_| {}).await;
            let AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted: false,
                stash_sha: None,
                holds_staged: true,
                unidentified: false,
                lost_stash: None,
            } = &outcome
            else {
                panic!("{word}: expected nothing to resolve: {outcome:?}");
            };
            assert!(stderr.contains(UNTRACKED_NOT_RESTORED), "{word}: {stderr}");
            assert_eq!(git(&repo, &["ls-files", "-s"]).await, index, "{word}");
            assert_merge_result_kept(&repo, open, &outcome).await;
            let status = git(&repo, &["status", "--porcelain"]).await;
            assert!(status.contains("?? new.txt\n"), "{word}: {status}");
            assert_eq!(read(dir.path(), "new.txt"), "new\nmore\n");
            assert_eq!(read(dir.path(), "loose.txt"), "theirs\n");
            assert_kept_staged(&repo, "new.txt", "new\n").await;
        }
    }

    /// Another program's lock says nothing about what is staged, and the put-back needs none.
    #[tokio::test]
    async fn a_locked_index_leaves_an_open_merge_as_it_is() {
        let (dir, repo) = setup_merge_option("unread-index", "--no-commit").await;
        let lock = dir.path().join(".git").join("index.lock");
        let plant = move |args: &[&str]| {
            if args[0] == "rev-parse" && args[1].ends_with("^1^{tree}") {
                std::fs::write(&lock, "").unwrap();
            } else if args.starts_with(&["stash", "apply"]) {
                std::fs::remove_file(&lock).expect("the lock was planted");
            }
        };
        let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, plant).await;
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert_mixed_in_the_files(dir.path(), &repo).await;
    }

    /// git stages a new file in its working version, which with the staged versions left in the
    /// stash nobody asked for.
    #[tokio::test]
    async fn a_new_file_comes_back_unstaged_beside_a_staged_conflict() {
        let (dir, repo) = setup_nine("new-beside-conflict", &nine("theirs", "3", "9")).await;
        // Undone in the file, so that only the staged versions conflict.
        write(dir.path(), "f.txt", &nine("1", "3", "9"));
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "new.txt"]).await;
        write(dir.path(), "new.txt", "new\nmore\n");
        let outcome = switch_to(&repo, "feat").await;
        assert_eq!(
            without_staging(&outcome),
            format!("{STAGING_CONFLICTS}\nf.txt")
        );
        assert_index_is_head(&repo).await;
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, "?? new.txt\n");
        assert_eq!(read(dir.path(), "new.txt"), "new\nmore\n");
        assert_kept_staged(&repo, "new.txt", "new\n").await;
        let working = git(&repo, &["show", "refs/stash:new.txt"]).await;
        assert_eq!(working, "new\nmore\n");
    }

    // ---- the conflicts of a put-back ----------------------------------------

    /// The unmerged entries of `f.txt` after [`setup_nine`]'s put-back over `theirs`: the base,
    /// what the branch has and the working version.
    async fn assert_nine_unmerged(repo: &str, theirs: &str) {
        let listed = unmerged(repo).await;
        let stages: Vec<&str> = listed.lines().map(|line| &line[line.len() - 7..]).collect();
        assert_eq!(stages, ["1\tf.txt", "2\tf.txt", "3\tf.txt"], "{listed}");
        for (stage, text) in [
            (1, nine("1", "3", "9")),
            (2, theirs.to_string()),
            (3, nine("staged", "3", "work")),
        ] {
            let found = git(repo, &["show", &format!(":{stage}:f.txt")]).await;
            assert_eq!(found, text, "stage {stage}");
        }
    }

    /// The conflict was written into the files alone, `why` being the reason.
    fn assert_not_marked(outcome: &AutostashOutcome, why: &str) {
        let AutostashOutcome::ReapplyConflicted {
            stderr,
            conflicted: false,
            stash_sha: None,
            holds_staged: true,
            unidentified: false,
            lost_stash: None,
        } = outcome
        else {
            panic!("expected no conflict to resolve and no backup named: {outcome:?}");
        };
        let mut lines = stderr.lines();
        assert_eq!(lines.next(), Some(CONFLICTS_NOT_MARKED), "{stderr}");
        assert!(lines.next().unwrap().contains(why), "{stderr}");
        assert!(stderr.contains("CONFLICT (content)"), "{stderr}");
        assert_eq!(stderr.lines().last(), Some(STAGED_IN_STASH));
    }

    /// Only the conflicted path is in the index: whatever merged cleanly comes back unstaged, a
    /// new file untracked.
    #[tokio::test]
    async fn a_conflict_leaves_everything_else_unstaged() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("conflict-alone", &theirs).await;
        write(dir.path(), "b.txt", "staged\n");
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "b.txt", "new.txt"]).await;
        git(&repo, &["rm", "-q", "a.txt"]).await;
        write(dir.path(), "b.txt", "staged\nmore\n");
        write(dir.path(), "new.txt", "new\nmore\n");
        write(dir.path(), "loose.txt", "loose\n");

        let outcome = switch_to(&repo, "feat").await;
        assert_put_back_conflicted(&repo, &outcome).await;
        assert_nine_unmerged(&repo, &theirs).await;
        assert_eq!(
            git(&repo, &["status", "--porcelain"]).await,
            " D a.txt\n M b.txt\nUU f.txt\n?? loose.txt\n?? new.txt\n"
        );
        assert_eq!(read(dir.path(), "b.txt"), "staged\nmore\n");
        assert_eq!(read(dir.path(), "new.txt"), "new\nmore\n");
        assert_eq!(read(dir.path(), "loose.txt"), "loose\n");
        assert!(read(dir.path(), "f.txt").contains("<<<<<<<"));
        let index = index_without(&repo, "f.txt").await;
        git(&repo, &["add", "f.txt"]).await;
        assert_eq!(index_without(&repo, "f.txt").await, index);
        git(&repo, &["commit", "-qm", "resolved"]).await;
        let landed = git(&repo, &["show", "--name-only", "--format="]).await;
        assert_eq!(landed, "f.txt\n");
    }

    /// The same in a repository whose ids are 64 long, and over a change with nothing staged.
    #[tokio::test]
    async fn a_conflict_is_marked_in_a_sha256_repository() {
        for staged in [true, false] {
            let dir = temp("sha256-conflict");
            let repo = dir.path().to_string_lossy().into_owned();
            git(&repo, &["init", "--object-format=sha256", "-b", "main"]).await;
            configure(&repo).await;
            write(dir.path(), "f.txt", &nine("1", "3", "9"));
            write(dir.path(), "b.txt", "b0\n");
            commit_all(&repo, "base").await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            let theirs = nine("theirs", "3", "9");
            write(dir.path(), "f.txt", &theirs);
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            write(dir.path(), "f.txt", &nine("staged", "3", "9"));
            write(dir.path(), "b.txt", "mine\n");
            if staged {
                git(&repo, &["add", "."]).await;
            }
            write(dir.path(), "f.txt", &nine("staged", "3", "work"));

            let outcome = switch_to(&repo, "feat").await;
            let AutostashOutcome::ReapplyConflicted {
                conflicted: true,
                stash_sha: Some(sha),
                holds_staged,
                ..
            } = &outcome
            else {
                panic!("{staged}: expected a conflict: {outcome:?}");
            };
            assert_eq!((sha.len(), *holds_staged), (64, staged));
            assert_nine_unmerged(&repo, &theirs).await;
            let status = git(&repo, &["status", "--porcelain"]).await;
            assert_eq!(status, " M b.txt\nUU f.txt\n", "{staged}");
        }
    }

    /// Beside the merge's own staged result only the unmerged entries come in, and both go into
    /// the commit that finishes the merge.
    #[tokio::test]
    async fn a_conflict_in_an_open_merge_adds_only_its_own_entries() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("conflict-open-merge", &theirs).await;
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "new.txt"]).await;
        let option = "--no-commit --no-ff";
        git(&repo, &["config", "branch.main.mergeoptions", option]).await;
        let (outcome, _, index) = merge_over(&repo, |_| {}).await;
        assert_put_back_conflicted(&repo, &outcome).await;
        assert_nine_unmerged(&repo, &theirs).await;
        let kept: Vec<&str> = index.lines().filter(|l| !l.ends_with("\tf.txt")).collect();
        assert_eq!(index_without(&repo, "f.txt").await, kept);
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        git(&repo, &["add", "f.txt"]).await;
        git(&repo, &["commit", "-qm", "merged"]).await;
        assert_eq!(git(&repo, &["ls-tree", "HEAD", "new.txt"]).await, "");
    }

    /// The unmerged paths of another program are never taken for ours: there before the
    /// put-back, git can't apply over them; there during it, they stay as they are.
    #[tokio::test]
    async fn unmerged_paths_of_another_program_are_not_ours() {
        // Ours in the way, or in conflict, while theirs appear.
        for (before, conflict) in [(true, false), (false, false), (false, true)] {
            let theirs = nine("theirs", "3", "9");
            let (dir, repo) = setup_nine("their-unmerged", &theirs).await;
            if !conflict {
                git(&repo, &["reset", "-q", "--hard"]).await;
                git(&repo, &["switch", "-q", "feat"]).await;
                write(dir.path(), "loose.txt", "theirs\n");
                commit_all(&repo, "feat loose").await;
                git(&repo, &["switch", "-q", "main"]).await;
                write(dir.path(), "loose.txt", "mine\n");
                write(dir.path(), "a.txt", "mine\n");
                git(&repo, &["add", "a.txt"]).await;
            }
            let at = repo.clone();
            let plant = move |args: &[&str]| {
                let reads = args[0] == "rev-parse" && args[1].ends_with("^1^{tree}");
                if (before && reads) || (!before && args.starts_with(&["stash", "apply"])) {
                    unmerge_outside(&at, "b.txt");
                }
            };
            let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
            let row = format!("{before} {conflict}: {outcome:?}");
            let listed = unmerged(&repo).await;
            assert_eq!(listed.matches("\tb.txt").count(), 3, "{row}");
            if conflict {
                assert_put_back_conflicted(&repo, &outcome).await;
                assert_eq!(listed.matches("\tf.txt").count(), 3, "{row}");
                continue;
            }
            let AutostashOutcome::ReapplyConflicted {
                conflicted: false,
                stash_sha: None,
                holds_staged: true,
                ..
            } = &outcome
            else {
                panic!("{row}");
            };
            assert_eq!(listed.lines().count(), 3, "{row}");
            assert_eq!(put_backs(&spawned).len(), usize::from(!before), "{row}");
            if before {
                assert!(stderr_of(&outcome).contains("b.txt: unmerged"), "{row}");
                assert_eq!(read(dir.path(), "a.txt"), "v0\n");
            }
            assert_kept_staged(&repo, "a.txt", "mine\n").await;
        }
    }

    /// Another program stages the conflicted file, commits, or opens an operation right before
    /// the conflict is written: what is staged stays, and nothing says there is a conflict to
    /// resolve or a backup to drop.
    #[tokio::test]
    async fn a_conflict_is_not_written_over_another_programs_index() {
        for what in ["stage", "commit", "merge"] {
            for locked in [false, true] {
                let theirs = nine("theirs", "3", "9");
                let (dir, repo) = setup_nine("conflict-raced", &theirs).await;
                let tree = rev(&repo, "HEAD^{tree}").await;
                let other = git(&repo, &["commit-tree", &tree, "-m", "other"]).await;
                git(&repo, &["branch", "other", other.trim()]).await;
                let (at, root) = (repo.clone(), dir.path().to_path_buf());
                let lock = root.join(".git").join("index.lock");
                let step = std::sync::Mutex::new(0);
                let plant = move |args: &[&str]| {
                    let mut step = step.lock().unwrap();
                    match *step {
                        0 if locked && args[0] == "update-index" => {
                            std::fs::write(&lock, "").unwrap();
                        }
                        0 if locked || !reads_conflicts(args) => return,
                        2 => return,
                        _ => {
                            if locked {
                                std::fs::remove_file(&lock).unwrap();
                            }
                            match what {
                                "stage" => {
                                    write(&root, "f.txt", "another\n");
                                    git_outside(&at, &["add", "f.txt"]);
                                }
                                "commit" => {
                                    git_outside(&at, &["commit", "-qm", "x", "--allow-empty"]);
                                }
                                _ => {
                                    let mut merge = vec!["merge", "-q", "--no-commit"];
                                    merge.extend(["--strategy=ours", "other"]);
                                    merge.push("--allow-unrelated-histories");
                                    git_outside(&at, &merge);
                                }
                            }
                            *step = 1;
                        }
                    }
                    *step += 1;
                };
                let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
                assert_not_marked(&outcome, CHANGED_MEANWHILE);
                let row = format!("{what} {locked}");
                assert_eq!(unmerged(&repo).await, "", "{row}");
                let staged = if what == "stage" {
                    "another\n"
                } else {
                    &theirs
                };
                assert_eq!(git(&repo, &["show", ":f.txt"]).await, staged, "{row}");
                assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
            }
        }
    }

    /// Another program's index lock right before the conflict is written: gone by the second
    /// try it costs nothing, else git's own error is the reason given.
    #[tokio::test]
    async fn a_conflict_waits_once_for_the_index() {
        for passes in [true, false] {
            let theirs = nine("theirs", "3", "9");
            let (dir, repo) = setup_nine("conflict-locked", &theirs).await;
            let lock = dir.path().join(".git").join("index.lock");
            let (planted, ran) = (lock.clone(), std::sync::atomic::AtomicUsize::new(0));
            let plant = move |args: &[&str]| {
                if args[0] != "update-index" {
                    return;
                }
                match ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                    0 => std::fs::write(&planted, "").unwrap(),
                    1 if passes => std::fs::remove_file(&planted).unwrap(),
                    _ => {}
                }
            };
            let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
            let writes = spawned.iter().filter(|argv| argv[0] == "update-index");
            assert_eq!(writes.count(), 2, "{passes}");
            if passes {
                assert_put_back_conflicted(&repo, &outcome).await;
                assert_nine_unmerged(&repo, &theirs).await;
            } else {
                std::fs::remove_file(&lock).expect("the lock was planted");
                assert_not_marked(&outcome, "index.lock");
                assert_index_is_head(&repo).await;
            }
        }
    }

    /// Where a conflict puts a folder in place of a file, or a file under a second name, the
    /// index takes the solution as git's own would.
    #[tokio::test]
    async fn a_conflict_over_a_folder_or_a_new_name_can_be_committed() {
        #[derive(Debug, Clone, Copy, PartialEq)]
        enum Shape {
            FileToFolder,
            FolderToFile,
            RenamedTwice,
            RenamedAndChanged,
        }
        for shape in [
            Shape::FileToFolder,
            Shape::FolderToFile,
            Shape::RenamedTwice,
            Shape::RenamedAndChanged,
        ] {
            let (dir, repo) = setup_repo("conflict-shapes").await;
            let base = nine("1", "3", "9");
            let (at, ours) = match shape {
                Shape::FolderToFile => ("x/y é", nine("1", "3", "mine")),
                _ => ("x", nine("1", "3", "mine")),
            };
            std::fs::create_dir_all(dir.path().join(at).parent().unwrap()).unwrap();
            write(dir.path(), at, &base);
            commit_all(&repo, "x").await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            match shape {
                Shape::FolderToFile => {
                    git(&repo, &["rm", "-qr", "x"]).await;
                    write(dir.path(), "x", "file\n");
                }
                Shape::RenamedTwice => {
                    git(&repo, &["mv", "x", "theirs"]).await;
                }
                _ => write(dir.path(), "x", &nine("1", "3", "theirs")),
            }
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            match shape {
                Shape::FileToFolder => {
                    git(&repo, &["rm", "-q", "x"]).await;
                    std::fs::create_dir(dir.path().join("x")).unwrap();
                    write(dir.path(), "x/y", "y\n");
                }
                Shape::FolderToFile => write(dir.path(), at, &ours),
                Shape::RenamedTwice => {
                    git(&repo, &["mv", "x", "mine"]).await;
                }
                Shape::RenamedAndChanged => {
                    git(&repo, &["mv", "x", "mine"]).await;
                    write(dir.path(), "mine", &ours);
                }
            }
            git(&repo, &["add", "."]).await;

            let outcome = switch_to(&repo, "feat").await;
            assert!(
                matches!(
                    outcome,
                    AutostashOutcome::ReapplyConflicted {
                        conflicted: true,
                        stash_sha: Some(_),
                        ..
                    }
                ),
                "{shape:?}: {outcome:?}"
            );
            // A file staged beside a folder of its name would make git refuse this.
            if shape == Shape::FolderToFile {
                let index = git(&repo, &["ls-files", "-s"]).await;
                assert!(!index.contains(" 0\tx\n"), "{index}");
                git(&repo, &["commit", "-qam", "resolved"]).await;
            } else {
                git(&repo, &["add", "-A"]).await;
                git(&repo, &["commit", "-qm", "resolved"]).await;
            }
            let list = ["ls-tree", "-r", "-z", "--name-only", "HEAD"];
            let names = git(&repo, &list).await;
            let mut landed = Vec::new();
            for name in names.split_terminator('\0') {
                let content = git(&repo, &["show", &format!("HEAD:{name}")]).await;
                landed.push((name, content));
            }
            let theirs = nine("1", "3", "theirs");
            let both = nine(
                "1",
                "3",
                "<<<<<<< Updated upstream:x\ntheirs\n=======\nmine\n>>>>>>> Stashed changes:mine",
            );
            let mut want: Vec<(&str, &str)> = match shape {
                Shape::FileToFolder => vec![("x/y", "y\n"), ("x~Updated upstream", &theirs)],
                Shape::FolderToFile => vec![("x/y é", &ours), ("x~Updated upstream", "file\n")],
                Shape::RenamedTwice => vec![("mine", &base), ("theirs", &base)],
                Shape::RenamedAndChanged => vec![("mine", &both)],
            };
            want.splice(..0, [("a.txt", "v0\n"), ("b.txt", "b0\n")]);
            let landed: Vec<(&str, &str)> = landed.iter().map(|(n, c)| (*n, c.as_str())).collect();
            assert_eq!(landed, want, "{shape:?}");
            assert_eq!(unmerged(&repo).await, "", "{shape:?}");
        }
    }

    /// A folder is spelled in quotes only when its own name needs them.
    #[test]
    fn the_folders_of_a_quoted_path_are_quoted_on_their_own() {
        let folders = |path: &str| with_folders(path).collect::<Vec<_>>();
        assert_eq!(folders("x"), ["x"]);
        assert_eq!(folders("a b/c"), ["a b", "a b/c"]);
        assert_eq!(
            folders(r#""x/\303\251/y""#),
            ["x", r#""x/\303\251""#, r#""x/\303\251/y""#]
        );
    }

    /// A conflicted name that isn't UTF-8 has to reach git's index unchanged.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_conflict_in_a_file_with_a_raw_byte_name_is_marked() {
        use std::os::unix::ffi::OsStrExt;
        let (dir, repo) = setup_repo("raw-byte-conflict").await;
        git(&repo, &["config", "core.quotePath", "false"]).await;
        let file = dir
            .path()
            .join(std::ffi::OsStr::from_bytes(b"b\xff\t\"z\n"));
        std::fs::write(&file, nine("1", "3", "9")).unwrap();
        commit_all(&repo, "raw").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        std::fs::write(&file, nine("theirs", "3", "9")).unwrap();
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        std::fs::write(&file, nine("mine", "3", "9")).unwrap();
        git(&repo, &["add", "."]).await;

        let outcome = switch_to(&repo, "feat").await;
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    stash_sha: Some(_),
                    ..
                }
            ),
            "{outcome:?}"
        );
        let status = run_git(
            Some(&repo),
            &["status", "--porcelain", "-z"],
            TEST_GIT_HANG_GUARD,
        );
        assert_eq!(status.await.unwrap().stdout, b"UU b\xff\t\"z\n\0");
    }

    // ---- files with the skip-worktree bit -----------------------------------

    /// `in/a.txt`, changed on `feat` and, for a `conflict`, edited here too, with `out/f.txt` and
    /// `out/g.txt` outside the sparse patterns.
    async fn setup_skipped(marker: &str, conflict: bool) -> (tempfile::TempDir, String) {
        let (dir, repo) = setup_repo(marker).await;
        for file in ["in/a.txt", "out/f.txt", "out/g.txt"] {
            std::fs::create_dir_all(dir.path().join(file).parent().unwrap()).unwrap();
            write(dir.path(), file, &nine("1", "3", "9"));
        }
        commit_all(&repo, "folders").await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "in/a.txt", &nine("1", "3", "theirs"));
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        leave_only_in(&repo).await;
        assert_eq!(skipped(&repo).await, ["out/f.txt", "out/g.txt"]);
        if conflict {
            write(dir.path(), "in/a.txt", &nine("1", "3", "mine"));
        }
        (dir, repo)
    }

    /// Sets the sparse patterns to the folder `in` and the files beside it.
    async fn leave_only_in(repo: &str) {
        // An older git doesn't know `set --cone`.
        git(repo, &["sparse-checkout", "init", "--cone"]).await;
        git(repo, &["sparse-checkout", "set", "in"]).await;
    }

    /// The files whose bit is in the real index, on disk or not.
    async fn skipped(repo: &str) -> Vec<String> {
        let raw = "sparse.expectFilesOutsideOfPatterns=true";
        let listed = git(repo, &["-c", raw, "ls-files", "-t"]).await;
        let names = listed.lines().filter_map(|line| line.strip_prefix("S "));
        names.map(String::from).collect()
    }

    /// Puts `file` on disk with `text`, its bit gone, as git from 2.36 on takes it for itself.
    async fn put_skipped(dir: &std::path::Path, repo: &str, file: &str, text: &str) {
        git(repo, &["update-index", "--no-skip-worktree", file]).await;
        std::fs::create_dir_all(dir.join("out")).unwrap();
        write(dir, file, text);
    }

    async fn status(repo: &str) -> String {
        git(repo, &["status", "--porcelain", "-uall"]).await
    }

    /// The put-back stopped on a conflict, and the kept entry is `offered` for dropping.
    async fn assert_conflict(repo: &str, outcome: &AutostashOutcome, offered: bool) {
        let AutostashOutcome::ReapplyConflicted {
            conflicted: true,
            stash_sha,
            ..
        } = outcome
        else {
            panic!("expected a conflict: {outcome:?}");
        };
        let id = rev(repo, "refs/stash").await;
        assert_eq!(stash_sha.as_ref(), offered.then_some(&id), "{outcome:?}");
    }

    /// After a conflict git leaves a change outside the patterns in the index it was given, and
    /// the entry that the banner offers to drop would be its only copy.
    #[tokio::test]
    async fn an_edit_outside_the_patterns_comes_back_beside_a_conflict() {
        // A sparse index holds the folder as one entry.
        for sparse in ["false", "true"] {
            let (dir, repo) = setup_skipped("skipped-edit-conflict", true).await;
            git(&repo, &["config", "index.sparse", sparse]).await;
            let mine = nine("mine", "3", "9");
            put_skipped(dir.path(), &repo, "out/f.txt", &mine).await;
            let outcome = switch_to(&repo, "feat").await;
            assert_conflict(&repo, &outcome, true).await;
            let listed = "UU in/a.txt\n M out/f.txt\n";
            assert_eq!(status(&repo).await, listed, "{sparse}");
            assert_eq!(read(dir.path(), "out/f.txt"), mine);
            assert_eq!(skipped(&repo).await, ["out/g.txt"], "{sparse}");
            assert!(!dir.path().join("out/g.txt").exists());
        }
    }

    #[tokio::test]
    async fn a_deletion_outside_the_patterns_is_listed() {
        for conflict in [false, true] {
            let (dir, repo) = setup_skipped("skipped-deletion", conflict).await;
            git(&repo, &["update-index", "--no-skip-worktree", "out/f.txt"]).await;
            let outcome = switch_to(&repo, "feat").await;
            let row = format!("{conflict}: {outcome:?}");
            if conflict {
                assert_conflict(&repo, &outcome, true).await;
                assert_eq!(status(&repo).await, "UU in/a.txt\n D out/f.txt\n", "{row}");
            } else {
                assert_in_full(&outcome);
                assert!(stash_list(&repo).await.is_empty(), "{row}");
                assert_eq!(status(&repo).await, " D out/f.txt\n", "{row}");
            }
            assert!(!dir.path().join("out/f.txt").exists(), "{row}");
        }
    }

    /// git before 2.36, and any git under this setting, hides a changed file that is on disk
    /// while the index has its bit.
    #[tokio::test]
    async fn an_edit_outside_the_patterns_is_listed_where_git_hides_it() {
        let (dir, repo) = setup_skipped("skipped-edit", false).await;
        let hide = ["config", "sparse.expectFilesOutsideOfPatterns", "true"];
        git(&repo, &hide).await;
        let mine = nine("mine", "3", "9");
        put_skipped(dir.path(), &repo, "out/f.txt", &mine).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(status(&repo).await, " M out/f.txt\n");
        assert_eq!(read(dir.path(), "out/f.txt"), mine);
        assert!(stash_list(&repo).await.is_empty());
    }

    /// The bit set by hand, with no sparse checkout.
    #[tokio::test]
    async fn an_edit_hidden_by_hand_is_listed_beside_a_conflict() {
        let (dir, repo) = setup_skipped("skipped-by-hand", true).await;
        git(&repo, &["sparse-checkout", "disable"]).await;
        let mine = nine("mine", "3", "9");
        write(dir.path(), "out/f.txt", &mine);
        git(&repo, &["add", "out/f.txt"]).await;
        git(&repo, &["update-index", "--skip-worktree", "out/f.txt"]).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_conflict(&repo, &outcome, true).await;
        assert_eq!(status(&repo).await, "UU in/a.txt\n M out/f.txt\n");
        assert_eq!(read(dir.path(), "out/f.txt"), mine);
        assert_kept_staged(&repo, "out/f.txt", &mine).await;
    }

    /// The staged version is staged again, which leaves a file's bit as it is, and the further edit
    /// is listed.
    #[tokio::test]
    async fn a_staged_version_outside_the_patterns_keeps_its_further_edit() {
        let (dir, repo) = setup_skipped("skipped-staged", false).await;
        let hide = ["config", "sparse.expectFilesOutsideOfPatterns", "true"];
        git(&repo, &hide).await;
        let staged = nine("staged", "3", "9");
        put_skipped(dir.path(), &repo, "out/f.txt", &staged).await;
        git(&repo, &["update-index", "out/f.txt"]).await;
        let work = nine("staged", "3", "work");
        write(dir.path(), "out/f.txt", &work);
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(status(&repo).await, "MM out/f.txt\n");
        assert_eq!(git(&repo, &["show", ":out/f.txt"]).await, staged);
        assert_eq!(read(dir.path(), "out/f.txt"), work);
        assert!(stash_list(&repo).await.is_empty());
        write(dir.path(), "out/f.txt", &nine("later", "3", "9"));
        assert_eq!(status(&repo).await, "MM out/f.txt\n");
    }

    /// Staged again into a sparse index, a folder that HEAD doesn't have would go in as one hidden
    /// entry, and the further edit in it with it.
    #[tokio::test]
    async fn a_staged_file_in_a_new_folder_outside_the_patterns_keeps_its_further_edit() {
        let (dir, repo) = setup_skipped("skipped-new-folder", false).await;
        for setting in ["index.sparse", "sparse.expectFilesOutsideOfPatterns"] {
            git(&repo, &["config", setting, "true"]).await;
        }
        std::fs::create_dir(dir.path().join("new")).unwrap();
        write(dir.path(), "new/n.txt", "staged\n");
        git(&repo, &["update-index", "--add", "new/n.txt"]).await;
        write(dir.path(), "new/n.txt", "staged\nwork\n");
        assert_eq!(status(&repo).await, "AM new/n.txt\n");
        let outcome = switch_to(&repo, "nope").await;
        assert_restored(&outcome);
        assert_eq!(status(&repo).await, "AM new/n.txt\n");
        assert_eq!(git(&repo, &["show", ":new/n.txt"]).await, "staged\n");
        assert_eq!(read(dir.path(), "new/n.txt"), "staged\nwork\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// A stopped apply hides a new file outside the patterns too, where no file had the bit.
    #[tokio::test]
    async fn a_new_file_outside_the_patterns_comes_back_beside_a_conflict() {
        let (dir, repo) = setup_skipped("skipped-new", false).await;
        for branch in ["feat", "main"] {
            git(&repo, &["switch", "-q", branch]).await;
            git(&repo, &["rm", "-rq", "--sparse", "--cached", "out"]).await;
            git(&repo, &["commit", "-qm", "no out"]).await;
        }
        write(dir.path(), "in/a.txt", &nine("1", "3", "mine"));
        assert_eq!(skipped(&repo).await, Vec::<String>::new());
        std::fs::create_dir_all(dir.path().join("out")).unwrap();
        write(dir.path(), "out/new.txt", "new\n");
        git(&repo, &["update-index", "--add", "out/new.txt"]).await;
        let outcome = switch_to(&repo, "feat").await;
        assert_conflict(&repo, &outcome, true).await;
        assert_eq!(status(&repo).await, "UU in/a.txt\n?? out/new.txt\n");
        assert_eq!(read(dir.path(), "out/new.txt"), "new\n");
    }

    /// What lies where a hidden change goes stays as it is, and the entry, then the only copy of
    /// that change, isn't offered for dropping. The other files are written.
    #[tokio::test]
    async fn a_file_in_the_way_of_a_hidden_change_is_kept() {
        // As the app looks for what is hidden, or as it writes that out.
        for step in ["-v", "checkout-index"] {
            let (dir, repo) = setup_skipped("skipped-in-the-way", true).await;
            let mine = nine("mine", "3", "9");
            for file in ["out/f.txt", "out/g.txt"] {
                put_skipped(dir.path(), &repo, file, &mine).await;
            }
            let root = dir.path().to_path_buf();
            let applied = std::sync::atomic::AtomicBool::new(false);
            let plant = move |args: &[&str]| {
                use std::sync::atomic::Ordering::SeqCst;
                if args.starts_with(&["stash", "apply"]) {
                    applied.store(true, SeqCst);
                } else if applied.load(SeqCst) && args.contains(&step) {
                    std::fs::create_dir_all(root.join("out")).unwrap();
                    write(&root, "out/f.txt", "theirs\n");
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
            assert_conflict(&repo, &outcome, false).await;
            assert_eq!(read(dir.path(), "out/f.txt"), "theirs\n");
            assert_eq!(read(dir.path(), "out/g.txt"), mine);
            let listed = "UU in/a.txt\n M out/f.txt\n M out/g.txt\n";
            assert_eq!(status(&repo).await, listed, "{step}");
            let lines: Vec<&str> = stderr_of(&outcome).lines().collect();
            assert_eq!(lines[0], SOME_NOT_BACK);
            assert!(lines[1].contains("out/f.txt already exists"), "{lines:?}");
            let conflict = "CONFLICT (content): Merge conflict in in/a.txt";
            assert_eq!(lines.last(), Some(&conflict));
            assert_eq!(git(&repo, &["show", "refs/stash:out/f.txt"]).await, mine);
        }
    }

    /// The names of a repository opened at one of its folders are spelled from there.
    #[tokio::test]
    async fn a_hidden_change_comes_back_from_a_subfolder() {
        let (dir, repo) = setup_skipped("skipped-subfolder", true).await;
        // Else git from 2.36 on lists the file whatever its bit.
        let hide = ["config", "sparse.expectFilesOutsideOfPatterns", "true"];
        git(&repo, &hide).await;
        let mine = nine("mine", "3", "9");
        put_skipped(dir.path(), &repo, "out/f.txt", &mine).await;
        let folder = dir.path().join("in").to_string_lossy().into_owned();
        let outcome = switch_to(&folder, "feat").await;
        assert_conflict(&repo, &outcome, true).await;
        assert_eq!(status(&repo).await, "UU in/a.txt\n M out/f.txt\n");
        assert_eq!(read(dir.path(), "out/f.txt"), mine);
        assert_eq!(skipped(&repo).await, ["out/g.txt"]);
    }

    /// Under this setting git marks each file it checks out as unchanged, and never lists an edit
    /// of one. A file marked so by hand that no change touches keeps its bit.
    #[tokio::test]
    async fn an_edit_git_takes_for_unchanged_is_listed() {
        for (conflict, staged) in [(false, false), (true, false), (false, true)] {
            let (dir, repo) = setup_repo("ignore-stat").await;
            for file in ["f.txt", "g.txt"] {
                write(dir.path(), file, &nine("1", "3", "9"));
            }
            commit_all(&repo, "nine").await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            for file in ["f.txt", "g.txt"] {
                write(dir.path(), file, &nine("1", "3", "theirs"));
            }
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            git(&repo, &["config", "core.ignoreStat", "true"]).await;
            git(&repo, &["update-index", "--assume-unchanged", "b.txt"]).await;
            let mut three = "3";
            write(dir.path(), "f.txt", &nine("mine", three, "9"));
            if conflict {
                write(dir.path(), "g.txt", &nine("1", "3", "mine"));
            } else if staged {
                git(&repo, &["update-index", "f.txt"]).await;
                git(&repo, &["update-index", "--no-assume-unchanged", "f.txt"]).await;
                three = "work";
                write(dir.path(), "f.txt", &nine("mine", three, "9"));
            }
            let outcome = switch_to(&repo, "feat").await;
            if conflict {
                assert_conflict(&repo, &outcome, true).await;
                assert_eq!(status(&repo).await, " M f.txt\nUU g.txt\n");
            } else {
                assert_in_full(&outcome);
                let mark = if staged { 'M' } else { ' ' };
                assert_eq!(status(&repo).await, format!("{mark}M f.txt\n"));
                assert!(stash_list(&repo).await.is_empty());
            }
            assert_eq!(read(dir.path(), "f.txt"), nine("mine", three, "theirs"));
            let marked = git(&repo, &["ls-files", "-v", "b.txt"]).await;
            assert_eq!(marked, "h b.txt\n", "{conflict} {staged}");
        }
    }

    /// git takes one of the two flags in a run, so a file with both bits needs two.
    #[tokio::test]
    async fn an_edit_of_a_file_with_both_bits_is_listed() {
        let (dir, repo) = setup_skipped("both-bits", false).await;
        let hide = ["config", "sparse.expectFilesOutsideOfPatterns", "true"];
        git(&repo, &hide).await;
        let mine = nine("mine", "3", "9");
        put_skipped(dir.path(), &repo, "out/f.txt", &mine).await;
        let own = push_own(&repo).await;
        for bit in ["--skip-worktree", "--assume-unchanged"] {
            git(&repo, &["update-index", bit, "out/f.txt"]).await;
        }
        let op = run_git_raw(Some(&repo), &["rev-parse", "HEAD"], TEST_GIT_HANG_GUARD).await;
        let outcome = settle(&repo, "switch", Some(Ok(own)), true, op).await;
        assert_in_full(&outcome.unwrap());
        assert_eq!(status(&repo).await, " M out/f.txt\n");
        assert_eq!(read(dir.path(), "out/f.txt"), mine);
    }

    /// A push with pathspecs, as the app's own beside a reserved name, leaves unchanged files
    /// outside the patterns on disk. The apply takes them away again, in the copy of the index only.
    #[tokio::test]
    async fn unchanged_files_outside_the_patterns_stay_on_disk() {
        for deleted in [false, true] {
            let (dir, repo) = setup_skipped("skipped-unchanged", false).await;
            for file in ["out/f.txt", "out/g.txt"] {
                put_skipped(dir.path(), &repo, file, &nine("1", "3", "9")).await;
            }
            write(dir.path(), "in/a.txt", &nine("mine", "3", "9"));
            if deleted {
                std::fs::remove_file(dir.path().join("out/g.txt")).unwrap();
            }
            let push = ["stash", "push", "-q", "--include-untracked", "--", ":/"];
            git(&repo, &[&push[..], &[":(exclude,literal)nul"]].concat()).await;
            assert!(dir.path().join("out/f.txt").exists(), "the push left it");
            let own = top_as_own(&repo).await;
            let op = run_git_raw(Some(&repo), &["switch", "nope"], TEST_GIT_HANG_GUARD).await;
            let outcome = settle(&repo, "switch", own, true, op).await.unwrap();
            assert_restored(&outcome);
            let gone = if deleted { " D out/g.txt\n" } else { "" };
            assert_eq!(status(&repo).await, format!(" M in/a.txt\n{gone}"));
            assert_eq!(read(dir.path(), "out/f.txt"), nine("1", "3", "9"));
            assert_eq!(dir.path().join("out/g.txt").exists(), !deleted);
            assert!(stash_list(&repo).await.is_empty());
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_hidden_change_under_a_raw_byte_name_comes_back() {
        use std::os::unix::ffi::OsStrExt;
        let name = std::ffi::OsStr::from_bytes(b"out/b\xff\t\"z\n");
        for deleted in [false, true] {
            let (dir, repo) = setup_skipped("skipped-raw-byte", false).await;
            git(&repo, &["sparse-checkout", "disable"]).await;
            let file = dir.path().join(name);
            for branch in ["feat", "main"] {
                git(&repo, &["switch", "-q", branch]).await;
                std::fs::write(&file, nine("1", "3", "9")).unwrap();
                commit_all(&repo, "raw").await;
            }
            leave_only_in(&repo).await;
            write(dir.path(), "in/a.txt", &nine("1", "3", "mine"));
            let show = ["update-index", "--no-skip-worktree", "--stdin"];
            let quoted = Some(r#""out/b\377\t\"z\n""#);
            let run = run_git_raw_input(Some(&repo), &show, quoted, TEST_GIT_HANG_GUARD);
            assert_eq!(run.await.unwrap().code, 0);
            if !deleted {
                std::fs::create_dir_all(dir.path().join("out")).unwrap();
                std::fs::write(&file, nine("mine", "3", "9")).unwrap();
            }
            let outcome = switch_to(&repo, "feat").await;
            assert_conflict(&repo, &outcome, true).await;
            let list = ["status", "--porcelain", "-z"];
            let listed = run_git(Some(&repo), &list, TEST_GIT_HANG_GUARD).await;
            let mark = if deleted { 'D' } else { 'M' };
            let mut want = format!("UU in/a.txt\0 {mark} ").into_bytes();
            want.extend(name.as_bytes());
            want.push(0);
            assert_eq!(listed.unwrap().stdout, want);
            assert_eq!(file.exists(), !deleted);
        }
    }

    /// Another program's index lock as the bits go: gone by the second try it costs nothing; one
    /// that lasts longer keeps the entry, unnamed, and the outcome says so.
    #[tokio::test]
    async fn an_index_lock_before_the_bits_go_keeps_the_entry() {
        for (passes, conflict, target) in [
            (true, false, "feat"),
            (false, false, "feat"),
            (true, false, "nope"),
            (false, false, "nope"),
            (true, true, "feat"),
            (false, true, "feat"),
        ] {
            let (dir, repo) = setup_skipped("skipped-locked", conflict).await;
            git(&repo, &["update-index", "--no-skip-worktree", "out/f.txt"]).await;
            let lock = dir.path().join(".git").join("index.lock");
            let ran = std::sync::atomic::AtomicUsize::new(0);
            let (planted, count) = (lock.clone(), std::sync::Arc::new(ran));
            let tries = count.clone();
            let plant = move |args: &[&str]| {
                if args == ["update-index", "--index-info"] && !passes {
                    std::fs::remove_file(&planted).unwrap();
                } else if args.starts_with(&["update-index", "--no-skip-worktree"]) {
                    match tries.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                        0 => std::fs::write(&planted, "").unwrap(),
                        _ if passes => std::fs::remove_file(&planted).unwrap(),
                        _ => {}
                    }
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, target)).await;
            let row = format!("{passes} {conflict}: {outcome:?}");
            assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2, "{row}");
            if conflict {
                assert_conflict(&repo, &outcome, passes).await;
                let stderr = stderr_of(&outcome);
                let said = stderr.starts_with(&format!("{SOME_NOT_BACK}\n"));
                assert_eq!(said, !passes, "{row}");
                assert_eq!(stderr.contains("index.lock"), !passes, "{row}");
            } else {
                if !passes {
                    std::fs::remove_file(&lock).expect("the lock was planted");
                }
                let why = match (passes, target) {
                    (true, "feat") => {
                        assert_in_full(&outcome);
                        None
                    }
                    (true, _) => {
                        assert_restored(&outcome);
                        None
                    }
                    (false, "feat") => Some(not_all_back(&outcome, false)),
                    (false, _) => {
                        let text = kept_after_failure(&outcome, Kept::Plain);
                        let (op, why) = text.split_once(SOME_NOT_BACK).expect("the reason");
                        assert!(op.contains("nope"), "{row}");
                        Some(why.trim_start())
                    }
                };
                assert!(why.is_none_or(|why| why.contains("index.lock")), "{row}");
                let kept = stash_list(&repo).await.lines().count();
                assert_eq!(kept, usize::from(!passes), "{row}");
            }
            let listed = status(&repo).await.contains(" D out/f.txt\n");
            assert_eq!(listed, passes, "{row}");
        }
    }

    /// The put-back finished, but not every change is known to be back: the reason.
    fn not_all_back(outcome: &AutostashOutcome, staged: bool) -> &str {
        let AutostashOutcome::ReapplyConflicted {
            stderr,
            conflicted: false,
            stash_sha: None,
            holds_staged,
            unidentified: false,
            lost_stash: None,
        } = outcome
        else {
            panic!("expected some changes left in the stash: {outcome:?}");
        };
        assert_eq!(*holds_staged, staged, "{outcome:?}");
        let why = stderr.strip_prefix(&format!("{SOME_NOT_BACK}\n"));
        let why = why.expect("the lead");
        match staged {
            true => why.strip_suffix(&format!("\n{STAGED_IN_STASH}")).unwrap(),
            false => why,
        }
    }

    /// With a change still hidden the staged versions stay in the entry too, though the index
    /// could be written again.
    #[tokio::test]
    async fn a_change_that_stays_hidden_keeps_the_staged_versions_too() {
        let (dir, repo) = setup_skipped("hidden-staged", false).await;
        git(&repo, &["update-index", "--no-skip-worktree", "out/f.txt"]).await;
        let mine = nine("mine", "3", "9");
        write(dir.path(), "in/a.txt", &mine);
        git(&repo, &["add", "in/a.txt"]).await;
        let lock = dir.path().join(".git").join("index.lock");
        let planted = lock.clone();
        let plant = move |args: &[&str]| {
            if args.starts_with(&["update-index", "--no-skip-worktree"]) {
                std::fs::write(&planted, "").unwrap();
            } else if args[0] == "read-tree" {
                let _ = std::fs::remove_file(&planted);
            }
        };
        let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
        std::fs::remove_file(&lock).expect("the lock was planted");
        assert!(not_all_back(&outcome, true).contains("index.lock"));
        assert!(spawned.iter().all(|argv| argv[0] != "read-tree"));
        assert_index_is_head(&repo).await;
        assert_eq!(read(dir.path(), "in/a.txt"), nine("mine", "3", "theirs"));
        assert_kept_staged(&repo, "in/a.txt", &mine).await;
    }

    /// Over another commit than the copy's the bits stay as they are.
    #[tokio::test]
    async fn no_bit_goes_over_another_programs_commit() {
        let (_dir, repo) = setup_skipped("hidden-moved", false).await;
        git(&repo, &["update-index", "--no-skip-worktree", "out/f.txt"]).await;
        let at = repo.clone();
        let applied = std::sync::atomic::AtomicBool::new(false);
        let plant = move |args: &[&str]| {
            use std::sync::atomic::Ordering::SeqCst;
            if args.starts_with(&["stash", "apply"]) {
                applied.store(true, SeqCst);
            } else if args.contains(&"ls-files") && applied.swap(false, SeqCst) {
                git_outside(&at, &["commit", "-qm", "theirs", "--allow-empty"]);
            }
        };
        let (outcome, _) = logged(plant, switch_to(&repo, "feat")).await;
        assert_eq!(not_all_back(&outcome, false), CHANGED_MEANWHILE);
        assert_eq!(skipped(&repo).await, ["out/f.txt", "out/g.txt"]);
        assert_eq!(stash_list(&repo).await.lines().count(), 1);
    }

    /// Where no file is hidden, a put-back looks for one before the apply and after it, and writes
    /// nothing on account of it.
    #[tokio::test]
    async fn without_the_bit_a_put_back_only_looks_for_it() {
        for conflict in [false, true] {
            let theirs = nine("theirs", "3", "9");
            let (dir, repo) = setup_nine("no-skipped", &theirs).await;
            if !conflict {
                git(&repo, &["reset", "-q", "--hard"]).await;
                write(dir.path(), "b.txt", "mine\n");
            }
            let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
            let ran = |word: &str| {
                let with = spawned.iter().filter(|argv| argv.iter().any(|a| a == word));
                with.count()
            };
            assert_eq!(ran("--stage"), 2, "{outcome:?}");
            assert_eq!(ran("update-index"), usize::from(conflict), "{outcome:?}");
            assert_eq!(ran("checkout-index"), 0);
        }
    }

    // ---- what a put-back rests on --------------------------------------------

    /// The repository opened at one of its folders, with a conflict in a file outside it.
    #[tokio::test]
    async fn a_conflict_is_marked_from_a_subfolder() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("conflict-subfolder", &theirs).await;
        let folder = dir.path().join("sub");
        std::fs::create_dir(&folder).unwrap();
        // Ignored, so the stash leaves the folder where it is.
        write(&folder, "kept.txt", "kept\n");
        let info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        write(&info, "exclude", "sub/\n");
        let outcome = switch_to(&folder.to_string_lossy(), "feat").await;
        assert_put_back_conflicted(&repo, &outcome).await;
        assert_nine_unmerged(&repo, &theirs).await;
        assert_eq!(status(&repo).await, "UU f.txt\n");
    }

    /// A git before 2.31 prints `--path-format` back, so the path is asked for without it and
    /// joined on, whichever folder it is asked from.
    #[tokio::test]
    async fn the_index_is_found_from_any_folder() {
        let (dir, repo) = setup_repo("index-path").await;
        write(dir.path(), "b.txt", "mine\n");
        let id = push_own(&repo).await;
        let folder = dir.path().join("sub");
        std::fs::create_dir(&folder).unwrap();
        let parent = temp("index-path-linked");
        let linked = parent.path().join("linked").to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "--detach", &linked]).await;
        for from in [repo.clone(), folder.to_string_lossy().into_owned(), linked] {
            let ask = logged(|_| {}, entry_trees(&from, &id));
            let (trees, spawned) = ask.await;
            assert!(!spawned[0].iter().any(|a| a.starts_with("--path-format")));
            let (_, path) = trees.unwrap();
            let found = place_in(Path::new(&from), &path);
            let git_dir = git(&from, &["rev-parse", "--absolute-git-dir"]).await;
            let want = Path::new(git_dir.trim()).join("index");
            let real = |p: &Path| std::fs::canonicalize(p).unwrap();
            assert_eq!(real(&found), real(&want), "{from}");
        }
    }

    /// Over an empty index git's apply takes every file for deleted already: a stash that only
    /// deletes one would be dropped with nothing done.
    #[tokio::test]
    async fn a_missing_index_puts_nothing_back() {
        let (dir, repo) = setup_with_feat("index-missing").await;
        std::fs::remove_file(dir.path().join("b.txt")).unwrap();
        let index = dir.path().join(".git").join("index");
        let plant = move |args: &[&str]| {
            if args[0] == "rev-parse" && args[1].ends_with("^1^{tree}") {
                let _ = std::fs::remove_file(&index);
            }
        };
        let (outcome, spawned) = logged(plant, switch_to(&repo, "feat")).await;
        let AutostashOutcome::ReapplyConflicted {
            stderr,
            conflicted: false,
            stash_sha: None,
            ..
        } = &outcome
        else {
            panic!("expected nothing put back: {outcome:?}");
        };
        assert!(stderr.starts_with("couldn't copy the repository's index: "));
        assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
        assert_eq!(read(dir.path(), "b.txt"), "b0\n");
        assert_eq!(stash_list(&repo).await.lines().count(), 1);
    }

    /// git works a put-back out from the copy of the index, so over a commit that another program
    /// checked out meanwhile the entry stays, also when nothing was staged.
    #[tokio::test]
    async fn a_commit_during_a_put_back_with_nothing_staged_keeps_the_stash() {
        for target in ["feat", "nope"] {
            let (dir, repo) = setup_with_feat("moved-unstaged").await;
            write(dir.path(), "b.txt", "mine\n");
            let at = repo.clone();
            let plant = move |args: &[&str]| {
                if args.starts_with(&["stash", "apply"]) {
                    git_outside(&at, &["commit", "-qm", "theirs", "--allow-empty"]);
                }
            };
            let (outcome, _) = logged(plant, switch_to(&repo, target)).await;
            if target == "feat" {
                assert_eq!(not_all_back(&outcome, false), CHANGED_MEANWHILE);
            } else {
                let text = kept_after_failure(&outcome, Kept::Plain);
                let why = format!("\n{SOME_NOT_BACK}\n{CHANGED_MEANWHILE}");
                assert!(text.ends_with(&why), "{text}");
            }
            assert_eq!(read(dir.path(), "b.txt"), "mine\n");
            assert_eq!(stash_list(&repo).await.lines().count(), 1);
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_git_folder_with_a_raw_byte_name_gets_its_changes_back() {
        use std::os::unix::ffi::OsStrExt;
        let (dir, repo) = setup_with_feat("raw-git-folder").await;
        let parent = temp("raw-git-folder-moved");
        let moved = parent.path().join(std::ffi::OsStr::from_bytes(b"g\xff"));
        std::fs::rename(dir.path().join(".git"), &moved).unwrap();
        let link = [b"gitdir: ", moved.as_os_str().as_bytes(), b"\n"].concat();
        std::fs::write(dir.path().join(".git"), link).unwrap();
        write(dir.path(), "b.txt", "mine\n");
        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(status(&repo).await, " M b.txt\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// Whether an operation was open before is one failed read away from unknown, which says
    /// nothing about the conflicts.
    #[tokio::test]
    async fn a_conflict_is_marked_over_an_unread_operation() {
        let theirs = nine("theirs", "3", "9");
        let (_dir, repo) = setup_nine("operation-unread", &theirs).await;
        let id = push_own(&repo).await;
        git(&repo, &["switch", "-q", "feat"]).await;
        let read = crate::git::ops::with_git_dir_probe_fault(read_entry(&repo, &id));
        let entry = read.await.unwrap();
        assert!(entry.ground.open.is_err());
        let outcome = put_back(&repo, entry).await;
        assert_put_back_conflicted(&repo, &outcome).await;
        assert_nine_unmerged(&repo, &theirs).await;
    }

    /// The end of git's report is a `git status` of the index it was given, whose staged files
    /// aren't staged here. No setting brings it into the text, and none takes the conflict out.
    #[tokio::test]
    async fn a_conflicts_text_never_says_what_the_copy_has_staged() {
        for settings in [
            &[][..],
            &[("status.short", "true")],
            &[("status.short", "true"), ("status.branch", "true")],
            &[("status.displayCommentPrefix", "true")],
            &[("merge.verbosity", "0")],
            &[("merge.verbosity", "5")],
            &[("advice.statusHints", "false")],
        ] {
            let (dir, repo) = setup_nine("conflict-text", &nine("theirs", "3", "9")).await;
            for (key, value) in settings {
                git(&repo, &["config", key, value]).await;
            }
            write(dir.path(), "b.txt", "mine\n");
            write(dir.path(), "CONFLICT (new)", "new\n");
            git(&repo, &["add", "."]).await;
            write(dir.path(), "f.txt", &nine("staged", "3", "work"));
            let outcome = switch_to(&repo, "feat").await;
            assert_eq!(
                stderr_of(&outcome),
                format!("CONFLICT (content): Merge conflict in f.txt\n{STAGED_IN_STASH}"),
                "{settings:?}"
            );
        }
    }

    #[test]
    fn a_stopped_report_is_stderr_and_the_conflicts() {
        let out = |stderr: &str, stdout: &str| GitOutput {
            code: 1,
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
        };
        let conflict = "CONFLICT (content): Merge conflict in f";
        let stdout = format!("Auto-merging f\n{conflict}\nOn branch main\n\tmodified:   b\n");
        // `rerere` resolved it, or the conflicts couldn't be read.
        let resolved = "Staged 'f' using previous resolution.";
        for (stderr, stdout, conflicts, want) in [
            ("", stdout.as_str(), true, conflict.to_string()),
            ("no\nway\n", &stdout, true, format!("no\nway\n{conflict}")),
            (resolved, &stdout, false, resolved.to_string()),
            ("", &stdout, false, conflict.to_string()),
            ("", "On branch main\n", false, NO_REASON.to_string()),
            ("", "On branch main\n", true, NO_REASON.to_string()),
        ] {
            assert_eq!(stopped_report(out(stderr, stdout), conflicts), want);
        }
    }

    /// `GIT_LITERAL_PATHSPECS` in the user's environment would make `:/` the name of a file, and
    /// a conflict one that nobody sees.
    #[tokio::test]
    async fn the_copy_is_read_with_its_pathspecs_switched_on() {
        let (_dir, repo) = setup_repo("literal-pathspecs").await;
        let index = PrivateIndex::copy_existing(Path::new(&repo).join(".git/index"));
        let index = index.await.unwrap();
        let show = r#"alias.show-it=!printf %s "$GIT_LITERAL_PATHSPECS""#;
        let shown = run_on(&repo, &index, &["-c", show, "show-it"], None).await;
        assert_eq!(shown.unwrap().stdout_lossy(), "0");
    }

    /// A new file that was forced past an ignore rule comes back ignored when the staged
    /// versions stay in the stash, so no list shows it: the outcome has to say where they are.
    #[tokio::test]
    async fn an_ignored_new_file_comes_back_unstaged_and_is_told_of() {
        for conflict in [true, false] {
            let theirs = nine("theirs", "3", "9");
            let (dir, repo) = setup_nine("ignored-new", &theirs).await;
            if !conflict {
                // Undone in the file, so that only the staged versions conflict.
                write(dir.path(), "f.txt", &nine("1", "3", "9"));
            }
            write(dir.path(), "new.log", "new\n");
            git(&repo, &["add", "-f", "new.log"]).await;
            write(&dir.path().join(".git").join("info"), "exclude", "*.log\n");
            let outcome = switch_to(&repo, "feat").await;
            if conflict {
                assert_put_back_conflicted(&repo, &outcome).await;
            } else {
                assert!(without_staging(&outcome).starts_with(STAGING_CONFLICTS));
            }
            let status = git(&repo, &["status", "--porcelain"]).await;
            assert!(!status.contains("new.log"), "{conflict}: {status}");
            assert_eq!(read(dir.path(), "new.log"), "new\n");
            assert_kept_staged(&repo, "new.log", "new\n").await;
        }
    }

    /// git killed in the middle of the merge, which it does under its index lock, leaves the
    /// repository's own index free and as it was.
    #[tokio::test]
    async fn a_put_back_killed_halfway_leaves_the_index_alone() {
        let theirs = nine("theirs", "3", "9");
        let (dir, repo) = setup_nine("killed-halfway", &theirs).await;
        write(dir.path(), "new.txt", "new\n");
        git(&repo, &["add", "new.txt"]).await;
        let admin = dir.path().join(".git");
        std::fs::create_dir_all(admin.join("info")).unwrap();
        write(&admin.join("info"), "attributes", "f.txt merge=hang\n");
        std::fs::write(admin.join("hold"), "").unwrap();
        let driver = ": > .git/started; i=0; while [ -e .git/hold ] && [ $i -lt 18000 ]; \
                      do sleep 0.05; i=$((i+1)); done; exit 1";
        git(&repo, &["config", "merge.hang.driver", driver]).await;
        let started = admin.join("started");
        let expiry: crate::git::runner::RunExpiryHook = std::sync::Arc::new(move |args| {
            let started = started.clone();
            args.starts_with(&["stash", "apply"]).then(|| {
                Box::pin(async move {
                    while !started.exists() {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }) as crate::git::runner::RunExpiry
            })
        });
        let run = crate::git::runner::GIT_RUN_EXPIRY.scope(expiry, switch_to(&repo, "feat"));
        let outcome = run.await;
        std::fs::remove_file(admin.join("hold")).unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: false,
                    stash_sha: None,
                    holds_staged: true,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(stderr_of(&outcome).contains("timed out"), "{outcome:?}");
        let names = std::fs::read_dir(&admin).unwrap();
        let names = names.map(|e| e.unwrap().file_name().to_string_lossy().into_owned());
        let left: Vec<String> = names
            .filter(|n| n.ends_with(".lock") || n.starts_with("index."))
            .collect();
        assert_eq!(left, Vec::<String>::new());
        assert_index_is_head(&repo).await;
        assert_kept_staged(&repo, "new.txt", "new\n").await;
    }

    /// `--strategy=ours` stages nothing, so only the open merge itself keeps the staged
    /// versions in the stash: beside them, its commit would take them in.
    #[tokio::test]
    async fn an_open_merge_with_a_clean_index_is_kept_under_the_put_back() {
        let word = "--no-commit --strategy=ours";
        let (dir, repo) = setup_merge_option("merge-open-clean", word).await;
        let (outcome, _, index) = merge_over_mixed(dir.path(), &repo, |_| {}).await;
        assert_eq!(without_staging(&outcome), STAGING_NOT_TRIED);
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        assert_eq!(read(dir.path(), "a.txt"), "v0\n", "the merge kept ours");
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, index);
        assert_index_is_head(&repo).await;
        assert_mixed_in_the_files(dir.path(), &repo).await;
    }

    #[tokio::test]
    async fn an_open_merge_is_kept_when_nothing_was_staged() {
        let (dir, repo) = setup_merge_option("merge-open-unstaged", "--no-commit").await;
        write(dir.path(), "b.txt", "mine\n");
        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "feat".into())
            .await
            .unwrap();
        assert_in_full(&outcome);
        assert_merge_result_kept(&repo, true, &outcome).await;
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// git puts the tracked changes back before it stops at the untracked file.
    #[tokio::test]
    async fn an_untracked_file_in_the_way_keeps_the_stash() {
        let (dir, repo) = setup_repo("untracked-in-way").await;
        commit_mixed_base(&repo).await;
        git(&repo, &["switch", "-qc", "feat"]).await;
        write(dir.path(), "loose.txt", "theirs\n");
        commit_all(&repo, "feat").await;
        git(&repo, &["switch", "-q", "main"]).await;
        edit_mixed(&repo).await;

        let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: false,
                    stash_sha: None,
                    ..
                }
            ),
            "{outcome:?}"
        );
        let stderr = stderr_of(&outcome);
        assert!(stderr.contains("loose.txt"), "{stderr}");
        assert_eq!(stderr.lines().last(), Some(STAGED_IN_STASH));
        assert_eq!(read(dir.path(), "loose.txt"), "theirs\n");
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
        assert_applied_once(&spawned, &rev(&repo, "refs/stash").await);
    }

    /// An apply that ran out of time may still have written, so no staged version goes on top.
    #[tokio::test]
    async fn a_timed_out_put_back_keeps_the_stash() {
        let (_dir, repo) = setup_mixed_fork("put-back-timeout").await;
        let expiry: crate::git::runner::RunExpiryHook = std::sync::Arc::new(|args: &[&str]| {
            args.starts_with(&["stash", "apply"])
                .then(|| Box::pin(std::future::ready(())) as crate::git::runner::RunExpiry)
        });
        let run = crate::git::runner::GIT_RUN_EXPIRY.scope(expiry, switch_to(&repo, "feat"));
        let (outcome, spawned) = logged(|_| {}, run).await;
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    stash_sha: None,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
        assert!(
            spawned.iter().all(|argv| argv[0] != "read-tree"),
            "{spawned:?}"
        );
    }

    /// Conflicts written before the time ran out prove nothing about the untracked files, which
    /// come last: the backup stays unnamed.
    #[tokio::test]
    async fn a_put_back_timed_out_over_conflicts_names_no_backup() {
        let theirs = nine("theirs", "3", "9");
        let (_dir, repo) = setup_nine("timeout-conflict", &theirs).await;
        let id = push_own(&repo).await;
        git(&repo, &["switch", "-q", "feat"]).await;
        let entry = read_entry(&repo, &id).await.unwrap();
        let args = ["stash", "apply", "--no-index", &entry.id];
        let applied = run_on(&repo, &entry.index, &args, None).await;
        assert_eq!(applied.unwrap().code, 1);

        let timed_out = Err(AppError::Timeout(30));
        let outcome = stopped_put_back(&repo, &entry, timed_out, Ok(())).await;
        assert!(
            matches!(
                outcome,
                AutostashOutcome::ReapplyConflicted {
                    conflicted: true,
                    stash_sha: None,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_kept_staged(&repo, "f.txt", &nine("staged", "3", "9")).await;
    }

    /// The staged line ends in spaces, which `apply.whitespace=fix` would strip from the
    /// staged version on its way back.
    #[tokio::test]
    async fn a_whitespace_setting_leaves_the_staged_version_alone() {
        async fn stage_spaces(dir: &std::path::Path, repo: &str) -> String {
            write(dir, "ws.txt", "one\ntwo\n");
            git(repo, &["add", "ws.txt"]).await;
            git(repo, &["commit", "-qm", "ws", "--", "ws.txt"]).await;
            write(dir, "ws.txt", "one  \ntwo\n");
            git(repo, &["add", "ws.txt"]).await;
            write(dir, "ws.txt", "one  \nwork\n");
            git(repo, &["config", "apply.whitespace", "fix"]).await;
            rev(repo, ":ws.txt").await
        }

        let (dir, repo) = setup_repo("whitespace-switch").await;
        let blob = stage_spaces(dir.path(), &repo).await;
        let outcome = switch_to(&repo, "nope").await;
        assert_restored(&outcome);
        assert_eq!(rev(&repo, ":ws.txt").await, blob, "after a failed switch");

        let (dir, repo) = setup_join_after_the_stash("whitespace-config").await;
        let blob = stage_spaces(dir.path(), &repo).await;
        let outcome = git_merge_autostash_core(&AppState::default(), repo.clone(), "other".into())
            .await
            .unwrap();
        assert_restored(&outcome);
        assert_eq!(stderr_of(&outcome), stash_changes_config("merge"));
        assert_eq!(rev(&repo, ":ws.txt").await, blob, "after a config refusal");
    }

    /// Another program writes the stashed file right before the changes go back.
    #[tokio::test]
    async fn a_failed_operation_keeps_the_stash_over_an_outside_write() {
        let (dir, repo) = setup_repo("outside-write").await;
        stage_mixed(&repo).await;
        let planted = dir.path().join("mm.txt");
        let plant = move |args: &[&str]| {
            if args.starts_with(&["stash", "apply"]) {
                std::fs::write(&planted, "planted\n").unwrap();
            }
        };
        let (outcome, spawned) = logged(plant, switch_to(&repo, "nope")).await;
        let (op, why) = kept_after_failure(&outcome, Kept::WithStaged)
            .split_once('\n')
            .expect("both reasons");
        assert!(op.contains("nope"), "{outcome:?}");
        assert!(why.contains("mm.txt"), "{outcome:?}");
        assert_eq!(why.lines().last(), Some(STAGED_IN_STASH));
        assert_eq!(read(dir.path(), "mm.txt"), "planted\n");
        assert_kept_staged(&repo, "mm.txt", "staged\n").await;
        assert_applied_once(&spawned, &rev(&repo, "refs/stash").await);
    }

    /// With something else staged by the time the operation failed, the put-back is not run.
    #[tokio::test]
    async fn a_failed_operation_keeps_the_stash_when_the_index_is_taken() {
        let (dir, repo) = setup_repo("index-taken").await;
        stage_mixed(&repo).await;
        let own = push_own(&repo).await;
        write(dir.path(), "b.txt", "theirs\n");
        git(&repo, &["add", "b.txt"]).await;
        let op = run_git_raw(Some(&repo), &["switch", "nope"], TEST_GIT_HANG_GUARD).await;

        let put_back = settle(&repo, "merge", Some(Ok(own)), true, op);
        let (outcome, spawned) = logged(|_| {}, put_back).await;
        let outcome = outcome.unwrap();
        let text = kept_after_failure(&outcome, Kept::WithStaged);
        let op = text.strip_suffix(&format!("\n{STAGING_NOT_TRIED}"));
        assert!(op.is_some_and(|op| op.contains("nope")), "{outcome:?}");
        assert_eq!(put_backs(&spawned), Vec::<Vec<String>>::new());
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, "M  b.txt\n");
        assert_eq!(stash_list(&repo).await.lines().count(), 1);
    }

    #[tokio::test]
    async fn a_put_back_with_nothing_staged_names_the_entry_by_id() {
        let (dir, repo) = setup_with_feat("nothing-staged").await;
        write(dir.path(), "b.txt", "mine\n");
        let (outcome, spawned) = logged(|_| {}, switch_to(&repo, "feat")).await;
        assert_in_full(&outcome);
        let switched = spawned
            .iter()
            .position(|argv| argv[0] == "switch")
            .expect("the switch ran");
        let [trees, state, staged, bits, apply, again, stands @ .., slot, list, drop] =
            &spawned[switched + 1..]
        else {
            panic!("expected four reads, the apply, two looks and the drop: {spawned:?}");
        };
        let id = trees[1].strip_suffix("^1^{tree}").expect("the entry's id");
        assert!(is_full_object_id(id), "{trees:?}");
        let (index, head) = (format!("{id}^2^{{tree}}"), "HEAD^{tree}");
        let path = ["--git-path", "index"];
        assert_eq!(trees[2..5], [index.as_str(), head, "HEAD"]);
        assert_eq!(trees[5..], path);
        assert_eq!(state, &["rev-parse", "--absolute-git-dir"]);
        assert_eq!(staged, &["write-tree"]);
        assert_eq!(bits[4..], ["ls-files", "-v", "--stage", "--", ":/"]);
        assert_eq!(apply, &["stash", "apply", "--no-index", id]);
        assert_eq!(again, bits);
        let looks = [["rev-parse", "HEAD"], ["rev-parse", "--absolute-git-dir"]];
        assert_eq!(stands, looks);
        for read in [slot, list] {
            assert_eq!(read[..2], ["stash", "list"]);
        }
        assert_eq!(drop, &["stash", "drop", "stash@{0}"]);
    }

    /// git never stashes a submodule's checkout, only the commit staged for it.
    #[tokio::test]
    async fn a_refused_switch_puts_a_staged_submodule_commit_back() {
        let (dir, repo) = setup_repo("staged-submodule").await;
        let (_lib_dir, lib) = setup_repo("staged-submodule-lib").await;
        git(&repo, &["submodule", "--quiet", "add", &lib, "lib"]).await;
        git(&repo, &["commit", "-qm", "lib"]).await;
        let sub = dir.path().join("lib").to_string_lossy().into_owned();
        configure(&sub).await;
        git(&sub, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        stage_mixed(&repo).await;
        git(&repo, &["add", "lib"]).await;
        let before = mixed_state(&repo).await;
        let staged = rev(&repo, ":lib").await;
        assert_eq!(staged, rev(&sub, "HEAD").await);

        let outcome = switch_to(&repo, "nope").await;
        assert_restored(&outcome);
        assert_mixed_back(&repo, &before, &outcome).await;
        assert_eq!(rev(&repo, ":lib").await, staged);
        assert_eq!(rev(&sub, "HEAD").await, staged);
    }

    /// With `submodule.recurse` git would refuse to stage anything over a submodule that sits,
    /// with edits, on another commit than the staged one.
    #[tokio::test]
    async fn a_dirty_submodule_never_blocks_the_staged_versions() {
        let (dir, repo) = setup_repo("recurse-submodule").await;
        let (_lib_dir, lib) = setup_repo("recurse-submodule-lib").await;
        git(&repo, &["submodule", "--quiet", "add", &lib, "lib"]).await;
        commit_mixed_base(&repo).await;
        git(&repo, &["branch", "feat"]).await;
        git(&repo, &["config", "submodule.recurse", "true"]).await;
        let sub_dir = dir.path().join("lib");
        let sub = sub_dir.to_string_lossy().into_owned();
        configure(&sub).await;
        write(&sub_dir, "a.txt", "two\n");
        commit_all(&sub, "two").await;
        git(&repo, &["add", "lib"]).await;
        write(&sub_dir, "a.txt", "three\n");
        commit_all(&sub, "three").await;
        write(&sub_dir, "a.txt", "dirty\n");
        edit_mixed(&repo).await;
        let before = git(&repo, &["ls-files", "-s"]).await;

        let outcome = switch_to(&repo, "feat").await;
        assert_in_full(&outcome);
        assert_eq!(head_branch(&repo).await, "feat");
        assert_eq!(git(&repo, &["ls-files", "-s"]).await, before);
        assert_eq!(read(&sub_dir, "a.txt"), "dirty\n");
        assert!(stash_list(&repo).await.is_empty());
    }

    /// `submodule.<name>.ignore=all` hides a submodule's changes from git's own diffs, and
    /// the staged commit has to come back all the same.
    #[tokio::test]
    async fn an_ignored_submodule_keeps_its_staged_commit() {
        for target in ["nope", "feat"] {
            let (dir, repo) = setup_repo("ignored-submodule").await;
            let (_lib_dir, lib) = setup_repo("ignored-submodule-lib").await;
            git(&repo, &["submodule", "--quiet", "add", &lib, "lib"]).await;
            // Commits the staged submodule too.
            commit_mixed_base(&repo).await;
            git(&repo, &["switch", "-qc", "feat"]).await;
            write(dir.path(), "a.txt", "feat\n");
            commit_all(&repo, "feat").await;
            git(&repo, &["switch", "-q", "main"]).await;
            git(&repo, &["config", "submodule.lib.ignore", "all"]).await;
            let sub = dir.path().join("lib").to_string_lossy().into_owned();
            configure(&sub).await;
            git(&sub, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
            let two = rev(&sub, "HEAD").await;
            let entry = format!("160000,{two},lib");
            git(&repo, &["update-index", "--cacheinfo", &entry]).await;
            edit_mixed(&repo).await;
            let (index, before) = (
                index_but_a(&repo).await,
                git(&repo, &["ls-files", "-s"]).await,
            );

            let outcome = switch_to(&repo, target).await;
            if target == "nope" {
                assert_restored(&outcome);
                assert_eq!(git(&repo, &["ls-files", "-s"]).await, before);
            } else {
                assert_in_full(&outcome);
                assert_eq!(git(&repo, &["show", ":a.txt"]).await, "feat\n");
            }
            assert_eq!(index_but_a(&repo).await, index, "{target}");
            assert_eq!(rev(&repo, ":lib").await, two, "{target}");
            assert!(stash_list(&repo).await.is_empty(), "{target}");
        }
    }

    /// The toast offers Details for more than one line or more than 140 characters. Each
    /// lead goes out with a second line, so only this text rests on its length.
    /// src/test/autostash-outcome-toast.test.tsx holds the same sentences.
    #[test]
    fn the_put_back_texts_are_the_ruled_ones() {
        assert_eq!(
            [
                STAGING_NOT_TRIED,
                STAGING_CONFLICTS,
                STAGING_NOT_MERGED,
                NO_REASON,
                STAGING_NOT_WRITTEN,
                STAGED_IN_STASH,
                STASH_NOT_IDENTIFIED,
                STASHED_MEANWHILE,
                STASH_NOT_LISTED,
                CONFLICTS_NOT_MARKED,
                CHANGED_MEANWHILE,
                SOME_NOT_BACK,
            ],
            [
                "The staged versions of your changes were left in the stash, because other changes are already staged or a merge or another operation is still open.",
                "The staged versions of your changes conflict with the new commits and were left in the stash.",
                "Git couldn't merge the staged versions of your changes, so they were left in the stash.",
                "Git gave no reason.",
                "Git couldn't stage your changes again, so their staged versions were left in the stash.",
                "The stash holds what you had staged.",
                "GitDesktop couldn't tell which entry in the stash list holds your changes, so it didn't put them back.",
                "Another program stashed something at the same moment.",
                "Your changes are no longer in the stash list, and Git couldn't store them there again. Look for them under Lost stashes in Recover lost work.",
                "Your changes conflict with the new commits, but GitDesktop couldn't mark the conflicted files, so they can show as ordinary changes.",
                "Another program changed the repository at the same moment.",
                "Some of your changes couldn't be put back. The stash still holds them.",
            ]
        );
        assert!(STAGING_NOT_TRIED.len() > 140);
    }

    #[tokio::test]
    async fn a_failure_with_nothing_stashed_matches_the_plain_command_error() {
        let (_dir, repo) = setup_repo("plain-parity").await;
        let state = AppState::default();

        let compound = git_merge_autostash_core(&state, repo.clone(), "nope".into())
            .await
            .unwrap_err();
        let plain = crate::git::ops::git_merge_core(
            &state,
            repo.clone(),
            "nope".into(),
            false,
            false,
            "none".into(),
        )
        .await
        .unwrap_err();

        match (&compound, &plain) {
            (
                AppError::Git {
                    code: a,
                    stderr: a_err,
                },
                AppError::Git {
                    code: b,
                    stderr: b_err,
                },
            ) => {
                assert_eq!(a, b);
                assert_eq!(a_err, b_err);
            }
            other => panic!("expected two git errors, got {other:?}"),
        }
    }

    /// The same parity in the shape that actually loses information: a conflicted
    /// merge reports on STDOUT and leaves stderr empty, and this arm is reached
    /// exactly when nothing was stashed — the clean tree a dirty-tree recovery
    /// leaves behind once the user commits or the changes are already away.
    /// Pull has its own arm below (a different stream split); switch never will,
    /// since a failing `git switch` writes no stdout to lose.
    ///
    /// The parity covers the VARIANT as well as git's text: both sides name the
    /// paused operation structurally, so the frontend cannot tell which entry
    /// point produced the error.
    #[tokio::test]
    async fn a_conflict_with_nothing_stashed_carries_the_stdout_report() {
        let (dir, repo) = setup_with_feat("plain-parity-conflict").await;
        // Diverge `main` so the merge conflicts instead of fast-forwarding, and
        // leave the tree CLEAN so `settle` takes its no-stash arm.
        write(dir.path(), "a.txt", "mine\n");
        commit_all(&repo, "local change").await;
        let state = AppState::default();

        let compound = git_merge_autostash_core(&state, repo.clone(), "feat".into())
            .await
            .unwrap_err();
        assert!(stash_list(&repo).await.is_empty(), "nothing was stashed");
        git(&repo, &["merge", "--abort"]).await;
        let plain = crate::git::ops::git_merge_core(
            &state,
            repo.clone(),
            "feat".into(),
            false,
            false,
            "none".into(),
        )
        .await
        .unwrap_err();
        git(&repo, &["merge", "--abort"]).await;

        match (&compound, &plain) {
            (
                AppError::Conflict {
                    op: a_op,
                    paths: a_paths,
                    report: a_err,
                },
                AppError::Conflict {
                    op: b_op,
                    paths: b_paths,
                    report: b_err,
                },
            ) => {
                assert_eq!(a_err, b_err);
                assert_eq!(a_op, b_op);
                assert_eq!(a_op, "merge");
                assert_eq!(a_paths, b_paths);
                assert_eq!(a_paths, &vec!["a.txt".to_string()]);
                // Mirrors the frontend's anchored CONFLICT_MARKERS: without the
                // stdout backfill both sides carry an empty report instead, which
                // renders as "git exited with code 1".
                assert!(
                    a_err.lines().any(|l| l.starts_with("CONFLICT (")),
                    "the conflict line must reach the frontend: {a_err}"
                );
                assert!(
                    a_err.contains("Automatic merge failed"),
                    "and the verdict line that names it a merge: {a_err}"
                );
            }
            other => panic!("expected two conflicts, got {other:?}"),
        }
    }

    /// Pull's version of the same parity, on the split that hides the loss: a
    /// conflicted merge reports on STDOUT and leaves stderr empty, so an error
    /// shaped from stderr alone looks like a bare exit code and says nothing about
    /// the conflict. Both sides must carry the whole report, identically, and both
    /// must name the operation they paused.
    #[tokio::test]
    async fn a_conflicted_pull_with_nothing_stashed_carries_the_stdout_report() {
        let (dir, work, clone) = setup_clone("pull-parity-conflict").await;
        // TWO clones, one per side: the first pull leaves the tree mid-merge, so a
        // second one in the SAME clone could only be measured against a refusal.
        // Cloned before the upstream push so each is behind by the same commit.
        let url = format!(
            "file://{}",
            dir.path()
                .join("origin.git")
                .to_string_lossy()
                .replace('\\', "/")
        );
        let root = dir.path().to_string_lossy().into_owned();
        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", &url, "clone2"],
        )
        .await;
        let clone2 = dir.path().join("clone2").to_string_lossy().into_owned();
        configure(&clone2).await;

        write(&dir.path().join("work"), "a.txt", "upstream\n");
        commit_all(&work, "upstream").await;
        git(&work, &["push"]).await;

        // A local commit on the same file diverges each branch, so `--no-rebase`
        // merges and conflicts; both trees stay CLEAN so `settle` takes its
        // no-stash arm.
        for (path, repo) in [("clone", &clone), ("clone2", &clone2)] {
            write(&dir.path().join(path), "a.txt", "mine\n");
            commit_all(repo, "local").await;
        }
        let state = AppState::default();

        let compound = git_pull_autostash_core(&state, clone.clone(), "merge".into())
            .await
            .unwrap_err();
        assert!(stash_list(&clone).await.is_empty(), "nothing was stashed");
        let plain = crate::git::remote::git_pull_core(&state, clone2.clone(), "merge".into())
            .await
            .unwrap_err();

        match (&compound, &plain) {
            (
                AppError::Conflict {
                    op: a_op,
                    paths: a_paths,
                    report: a_err,
                },
                AppError::Conflict {
                    op: b_op,
                    paths: b_paths,
                    report: b_err,
                },
            ) => {
                assert_eq!(a_err, b_err);
                assert_eq!(a_op, b_op);
                assert_eq!(a_op, "merge", "a merge-mode pull pauses a merge");
                assert_eq!(a_paths, b_paths);
                assert_eq!(a_paths, &vec!["a.txt".to_string()]);
                assert!(
                    a_err.lines().any(|l| l.starts_with("CONFLICT (")),
                    "the conflict line must reach the frontend: {a_err}"
                );
                assert!(
                    a_err.contains("Automatic merge failed"),
                    "and the verdict line that names it a merge: {a_err}"
                );
            }
            other => panic!("expected two conflicts, got {other:?}"),
        }
    }

    /// The guard runs BEFORE `autostash_push`, which is the whole point of its
    /// placement: a refused switch must not have pushed and popped the user's changes
    /// on the way to reporting the refusal. An empty stash list after the refusal is
    /// what proves the ordering — a guard placed after the push would leave a stash
    /// entry behind on any pop failure, and would churn the working tree regardless.
    // The serializing guard MUST span the awaits — it keeps the process-wide root
    // override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn a_refused_switch_never_stashes() {
        use crate::git::update_marker as marker;
        let (dir, repo) = setup_repo("update-guard-order").await;
        git(&repo, &["branch", "switch-refusal-holder"]).await;
        // Uncommitted work: without the guard this is exactly what would be stashed.
        write(dir.path(), "a.txt", "dirty\n");

        let root = dir.path().join("gd-worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        let _live =
            marker::UpdateMarker::create_for(&root.join("gd-update-live"), "switch-refusal-holder")
                .expect("the marker mints");

        let state = AppState::default();
        let err = git_switch_autostash_core(
            &state,
            repo.clone(),
            "switch-refusal-holder".into(),
            None,
            true,
        )
        .await
        .expect_err("switching to a branch an update holds is refused");
        assert_eq!(
            err.to_string(),
            marker::branch_update_refusal("switch-refusal-holder").to_string()
        );
        assert!(
            git(&repo, &["stash", "list"]).await.trim().is_empty(),
            "a refused switch must not have touched the stash"
        );
        assert_eq!(read(dir.path(), "a.txt"), "dirty\n", "nor the working tree");
    }

    /// `file`'s production half: everything above its test module.
    fn production_cut(text: &str) -> String {
        let text = text.replace("\r\n", "\n");
        let end = text
            .find("\n#[cfg(test)]\nmod tests {")
            .expect("the test module");
        text[..end].to_string()
    }

    /// The fns that may call `autostash_push`: the config guard, and the three compounds
    /// that read no config before their stash.
    const STASH_PUSH_CALLERS: [&str; 4] = [
        "stashed_compound",
        "git_rebase_autostash_core",
        "git_rebase_onto_autostash_core",
        "switch_autostash",
    ];

    /// Every production `autostash_push` call outside [`STASH_PUSH_CALLERS`], and every
    /// listed fn of autostash.rs that does not call it. pull_guard.rs lists none.
    fn stash_push_violations(files: &[(&str, &str)]) -> Vec<String> {
        use crate::source_scan::Scan;
        let mut violations = Vec::new();
        for (file, text) in files {
            let indexed = crate::source_scan::index(file, text);
            let mut callers = Vec::new();
            for item in indexed.fns() {
                let scan = Scan::of_item(&item.name, &indexed, item);
                if !scan.reach("autostash_push").is_empty() {
                    callers.push(item.name.clone());
                }
            }
            let listed: &[&str] = if *file == "autostash.rs" {
                &STASH_PUSH_CALLERS
            } else {
                &[]
            };
            for name in &callers {
                if !listed.contains(&name.as_str()) {
                    violations.push(format!(
                        "{file} {name}: `autostash_push` outside `stashed_compound`"
                    ));
                }
            }
            for name in listed {
                if !callers.iter().any(|c| c == name) {
                    violations.push(format!("{file} {name}: listed, no call found"));
                }
            }
        }
        violations
    }

    /// Every pull and merge compound stashes through `stashed_compound`.
    #[test]
    fn pull_and_merge_compounds_stash_only_through_the_config_guard() {
        let autostash = production_cut(include_str!("autostash.rs"));
        let pull_guard = production_cut(include_str!("pull_guard.rs"));
        let files = [
            ("autostash.rs", autostash.as_str()),
            ("pull_guard.rs", pull_guard.as_str()),
        ];
        assert_eq!(stash_push_violations(&files), Vec::<String>::new());
        let mutant = format!(
            "{pull_guard}\nasync fn sneaky(repo: &str) {{\n    let _ = autostash_push(repo).await;\n}}\n"
        );
        assert_eq!(
            stash_push_violations(&[("autostash.rs", &autostash), ("pull_guard.rs", &mutant)]),
            vec!["pull_guard.rs sneaky: `autostash_push` outside `stashed_compound`".to_string()]
        );
    }

    #[test]
    fn pin_unrelated_puts_the_flag_after_the_verb_only_when_git_refuses() {
        let mut words = vec!["merge", "--no-edit", "x"];
        ignored_guard::pin_unrelated(&mut words, false);
        assert_eq!(words, ["merge", "--no-edit", "x"]);
        ignored_guard::pin_unrelated(&mut words, true);
        assert_eq!(
            words,
            [
                "merge",
                ignored_guard::PIN_UNRELATED_REFUSAL,
                "--no-edit",
                "x"
            ]
        );
        let mut owned: Vec<String> = vec!["merge".into(), "x".into()];
        ignored_guard::pin_unrelated(&mut owned, false);
        assert_eq!(owned, ["merge", "x"]);
        ignored_guard::pin_unrelated(&mut owned, true);
        assert_eq!(owned, ["merge", ignored_guard::PIN_UNRELATED_REFUSAL, "x"]);
    }

    /// One merge compound's unrelated pin: one `refuses_as_unrelated` read, one
    /// `pin_unrelated` call fed that read (directly or through the `let` binding it), and
    /// the pin made no later than the `stashed_compound` call that runs the merge.
    fn unrelated_pin_violation(scan: &crate::source_scan::Scan) -> Result<(), String> {
        use crate::source_scan::Kind;
        let reads = scan.reach("refuses_as_unrelated");
        let pins = scan.reach("pin_unrelated");
        let runs = scan.reach("stashed_compound");
        let (Some(read), Some(pin), Some(run)) = (reads.first(), pins.first(), runs.first()) else {
            return crate::source_scan::first_failing(&[
                (reads.len() == 1, "one `refuses_as_unrelated` read"),
                (pins.len() == 1, "one `pin_unrelated` call"),
                (runs.len() == 1, "one `stashed_compound` run"),
            ]);
        };
        let binding = std::iter::successors(read.parent(), |n| n.parent())
            .find(|n| n.kind() == Kind::Local)
            .and_then(|local| local.pat());
        let fed = pin.arg(1).is_some_and(|arg| {
            (arg.at().start <= read.at().start && read.at().end <= arg.at().end)
                || binding.as_deref().is_some_and(|name| arg.is(name.trim()))
        });
        crate::source_scan::first_failing(&[
            (reads.len() == 1, "one `refuses_as_unrelated` read"),
            (pins.len() == 1, "one `pin_unrelated` call"),
            (runs.len() == 1, "one `stashed_compound` run"),
            (fed, "the pin is fed the read"),
            (
                pin.at().start < run.at().end,
                "the pin precedes the run's end",
            ),
        ])
    }

    /// The three merges that stash after the ignored-file check carry the unrelated pin.
    #[test]
    fn each_stashing_merge_pins_the_unrelated_verdict() {
        use crate::source_scan::{flips, open_text, Scan};
        let autostash = production_cut(include_str!("autostash.rs"));
        let pull_guard = production_cut(include_str!("pull_guard.rs"));
        let sites = [
            ("autostash.rs", &autostash, "merge_autostash"),
            ("pull_guard.rs", &pull_guard, "merge_pinned_autostash"),
            ("pull_guard.rs", &pull_guard, "merge_fetched"),
        ];
        for (file, text, name) in sites {
            let scan = Scan::of_fn(file, text, name);
            assert_eq!(unrelated_pin_violation(&scan), Ok(()), "{name}");
            let open = open_text(&scan);
            flips(
                &unrelated_pin_violation,
                &scan,
                &open.replacen("pin_unrelated(", "drop_unrelated(", 1),
                "the pin call removed",
                "one `pin_unrelated` call",
            );
            flips(
                &unrelated_pin_violation,
                &scan,
                &open.replacen("refuses_as_unrelated(", "related_anyway(", 1),
                "the read removed",
                "one `refuses_as_unrelated` read",
            );
        }
        let scan = Scan::of_fn("pull_guard.rs", &pull_guard, "merge_fetched");
        let fed = open_text(&scan).replacen(
            "ignored_guard::refuses_as_unrelated(repo, sha, WORKTREE_OP_TIMEOUT).await,",
            "false,\n        );\n        let _ = ignored_guard::refuses_as_unrelated(repo, sha, WORKTREE_OP_TIMEOUT).await;\n        (",
            1,
        );
        flips(
            &unrelated_pin_violation,
            &scan,
            &fed,
            "a constant fed to the pin",
            "the pin is fed the read",
        );
    }

    /// An untracked Windows-reserved name would make `stash push` write the entry
    /// and then fail removing the unreachable file (exit 1), aborting the whole
    /// compound around an orphan stash. Excluded, the compound stashes and reapplies
    /// the real work and leaves the reserved file where it is.
    #[cfg(windows)]
    #[tokio::test]
    async fn autostash_push_works_around_a_reserved_device_named_file() {
        let (dir, repo) = setup_repo("reserved-name").await;
        // Only the verbatim path reaches such a name; the plain one is the device.
        let nul = std::path::PathBuf::from(format!(
            r"\\?\{}",
            dir.path().join("nul").to_string_lossy().replace('/', "\\")
        ));
        std::fs::write(&nul, b"x\n").expect("verbatim write");
        write(dir.path(), "a.txt", "dirty\n");

        let stashed = autostash_push(&repo)
            .await
            .expect("the reserved name is excluded instead of failing the push");
        assert!(stashed.is_some(), "the tracked change was stashed");
        assert_eq!(
            read(dir.path(), "a.txt"),
            "v0\n",
            "the tree came back clean"
        );
        assert!(!stash_list(&repo).await.is_empty());
        assert!(
            std::fs::metadata(&nul).is_ok(),
            "the reserved-name file stays put"
        );

        git(&repo, &["stash", "pop"]).await;
        assert_eq!(read(dir.path(), "a.txt"), "dirty\n", "the work came back");

        // The temp dir's cleanup walks plain paths and cannot reach this one.
        std::fs::remove_file(&nul).expect("verbatim unlink");
    }

    /// The compound must not refuse when the reserved name is the ONLY change:
    /// excluding it leaves nothing to save, which is the clean-tree answer.
    #[cfg(windows)]
    #[tokio::test]
    async fn autostash_push_reports_nothing_stashed_when_only_a_reserved_name_changed() {
        let (dir, repo) = setup_repo("reserved-name-only").await;
        let nul = std::path::PathBuf::from(format!(
            r"\\?\{}",
            dir.path().join("nul").to_string_lossy().replace('/', "\\")
        ));
        std::fs::write(&nul, b"x\n").expect("verbatim write");

        let stashed = autostash_push(&repo).await.expect("no refusal here");
        assert!(
            stashed.is_none(),
            "nothing to stash, so the compound runs unstashed"
        );
        assert!(stash_list(&repo).await.is_empty());

        std::fs::remove_file(&nul).expect("verbatim unlink");
    }

    /// A tracking switch that loses the config lock is finished BEFORE the stash pops:
    /// the user's change lands on the new branch, which is checked out and tracking,
    /// never on a moved tree under the old HEAD.
    #[tokio::test]
    async fn a_tracking_switch_that_loses_the_config_lock_reapplies_onto_the_new_branch() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        let (dir, repo) = setup_repo("switch-config-lock").await;
        git(&repo, &["switch", "-q", "-c", "remote-side"]).await;
        write(dir.path(), "b.txt", "remote\n");
        commit_all(&repo, "remote side").await;
        git(&repo, &["update-ref", "refs/remotes/origin/feat", "HEAD"]).await;
        git(&repo, &["switch", "-q", "main"]).await;
        git(&repo, &["branch", "-q", "-D", "remote-side"]).await;
        let nowhere = dir
            .path()
            .join("nowhere.git")
            .to_string_lossy()
            .into_owned();
        git(&repo, &["remote", "add", "origin", &nowhere]).await;
        write(dir.path(), "a.txt", "dirty\n");
        let lock = dir.path().join(".git").join("config.lock");
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock, 2);

        let state = AppState::default();
        let outcome = CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                git_switch_autostash_core(
                    &state,
                    repo.clone(),
                    "feat".into(),
                    Some("origin".into()),
                    true,
                ),
            )
            .await
            .expect("the switch succeeds");
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(
            git(&repo, &["symbolic-ref", "--short", "HEAD"])
                .await
                .trim(),
            "feat"
        );
        assert_eq!(
            git(&repo, &["rev-parse", "--abbrev-ref", "feat@{upstream}"])
                .await
                .trim(),
            "origin/feat"
        );
        assert_eq!(read(dir.path(), "b.txt"), "remote\n");
        assert_eq!(read(dir.path(), "a.txt"), "dirty\n");
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, " M a.txt\n");
    }

    /// The upstream repair losing again must not read as a failed switch: the switch
    /// leg landed, so `settle` keeps its reapply semantics on the NEW branch. With
    /// reapply off the stash stays put, never popped onto a branch the user left.
    #[tokio::test]
    async fn a_landed_switch_whose_upstream_loses_again_keeps_reapply_semantics() {
        let (dir, repo) = setup_repo("switch-config-lock-held").await;
        git(&repo, &["switch", "-q", "-c", "remote-side"]).await;
        write(dir.path(), "b.txt", "remote\n");
        commit_all(&repo, "remote side").await;
        git(&repo, &["update-ref", "refs/remotes/origin/feat", "HEAD"]).await;
        git(&repo, &["switch", "-q", "main"]).await;
        git(&repo, &["branch", "-q", "-D", "remote-side"]).await;
        let nowhere = dir
            .path()
            .join("nowhere.git")
            .to_string_lossy()
            .into_owned();
        git(&repo, &["remote", "add", "origin", &nowhere]).await;
        write(dir.path(), "a.txt", "dirty\n");
        let lock = dir.path().join(".git").join("config.lock");
        std::fs::write(&lock, b"").unwrap();

        let state = AppState::default();
        let outcome = git_switch_autostash_core(
            &state,
            repo.clone(),
            "feat".into(),
            Some("origin".into()),
            false,
        )
        .await
        .expect("the landed switch is reported as one");
        std::fs::remove_file(&lock).unwrap();
        assert!(
            matches!(outcome, AutostashOutcome::StashedOnly { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            git(&repo, &["symbolic-ref", "--short", "HEAD"])
                .await
                .trim(),
            "feat"
        );
        assert_eq!(git(&repo, &["status", "--porcelain"]).await, "");
        assert_eq!(read(dir.path(), "a.txt"), "v0\n", "nothing popped");
        assert_eq!(git(&repo, &["stash", "list"]).await.lines().count(), 1);
        let upstream = run_git_raw(
            Some(&repo),
            &["rev-parse", "--abbrev-ref", "feat@{upstream}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(upstream.code, 0, "the upstream miss stays a miss");
    }
    #[tokio::test]
    async fn merge_autostash_ignored_guard_sensitivity() {
        use crate::git::ignored_guard::tests::{Fixture, Shape};
        for diverged in [false, true] {
            let mut f = Fixture::new(Shape::IgnoredFile, diverged).await;
            let tracked = std::path::Path::new(&f.repo).join("tracked.txt");
            std::fs::write(&tracked, "dirty tracked edit\n").unwrap();
            f.snapshot().await;
            let state = AppState::default();
            let err = super::git_merge_autostash_core(&state, f.repo.clone(), "incoming".into())
                .await
                .unwrap_err();
            f.assert_unchanged(&err).await;
            assert_eq!(
                std::fs::read_to_string(&tracked).unwrap(),
                "dirty tracked edit\n"
            );
            f.remove_ignored();
            assert!(matches!(
                super::git_merge_autostash_core(&state, f.repo.clone(), "incoming".into())
                    .await
                    .unwrap(),
                AutostashOutcome::Reapplied { .. }
            ));
            f.assert_landed().await;
            assert_eq!(
                std::fs::read_to_string(&tracked).unwrap(),
                "dirty tracked edit\n"
            );
        }
    }

    /// At the stashed Merge picker, under `pull.twohead=subtree` a dirty tree's merge
    /// of a branch that shifts the tree is refused before anything is stashed.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_stashed_merge_before_any_stash() {
        use crate::git::ops::subtree_shift_fixtures::{shift_repo, Shift};
        let f = shift_repo(&[("pull.twohead", "subtree")], Shift::Pkg, true).await;
        let state = AppState::default();
        let merged = git_merge_autostash_core(&state, f.repo.clone(), "incoming".into()).await;
        f.assert_refused("Merge", merged, "stashed merge").await;
    }

    /// `fut`'s output with every argv it spawned.
    async fn spawn_logged<T>(fut: impl std::future::Future<Output = T>) -> (T, Vec<Vec<String>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            let argv = args.iter().map(|a| a.to_string()).collect();
            sink.lock().unwrap().push(argv);
        });
        let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
        let log = seen.lock().unwrap().clone();
        (out, log)
    }

    #[track_caller]
    fn assert_not_checked_out(merged: &AppResult<AutostashOutcome>, into: &str) {
        let expected = format!("{into} is no longer checked out, so nothing was updated.");
        assert!(
            matches!(merged, Err(AppError::Command(m)) if *m == expected),
            "{merged:?}"
        );
    }

    /// The merge lands in the branch it names, or with none named in whichever is checked
    /// out, by the same git runs less the two looks at the checkout.
    #[tokio::test]
    async fn merge_autostash_lands_in_the_branch_it_names() {
        let (dir, repo) = setup_with_feat("merge-into").await;
        let start = rev(&repo, "HEAD").await;
        let feat = rev(&repo, "refs/heads/feat").await;
        let (looked, look) = spawn_logged(refuse_unless_checked_out(&repo, "main")).await;
        looked.unwrap();
        assert!(!look.is_empty(), "fixture: the look is logged");

        let mut runs = Vec::new();
        let mut names = vec![None, Some("main")];
        if crate::git::branches::tests::is_aliased(&repo, "MAIN").await {
            names.push(Some("MAIN"));
        }
        for into in names {
            git(&repo, &["reset", "-q", "--hard", &start]).await;
            write(dir.path(), "b.txt", "mine\n");
            let state = AppState::default();
            let merge = merge_autostash(&state, repo.clone(), "feat".into(), into);
            let (outcome, mut log) = spawn_logged(merge).await;
            assert!(
                matches!(outcome, Ok(AutostashOutcome::Reapplied { .. })),
                "{into:?}: {outcome:?}"
            );
            assert_eq!(rev(&repo, "refs/heads/main").await, feat, "{into:?}");
            assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{into:?}");
            // The put-back names its entry by id, which differs from run to run.
            let entry = put_backs(&log)[0].last().unwrap().clone();
            let args = log.iter_mut().flatten();
            args.for_each(|arg| *arg = arg.replace(&entry, "<entry>"));
            runs.push(log);
        }
        let looks = |log: &[Vec<String>]| -> Vec<usize> {
            (0..log.len())
                .filter(|&at| log[at..].starts_with(&look))
                .collect()
        };
        assert_eq!(looks(&runs[0]), Vec::<usize>::new());
        let at = looks(&runs[1]);
        assert_eq!(at.len(), 2, "{:?}", runs[1]);
        let mut rest = runs[1].clone();
        for at in at.into_iter().rev() {
            rest.drain(at..at + look.len());
        }
        assert_eq!(rest, runs[0]);
    }

    /// Another branch, a detached HEAD or an unborn one is refused by the name asked for,
    /// with nothing stashed, merged or moved.
    #[tokio::test]
    async fn merge_autostash_refuses_a_branch_that_is_not_checked_out() {
        for at in ["other", "detached", "unborn"] {
            let (dir, repo) = setup_with_feat("merge-not-into").await;
            let (args, into) = match at {
                "other" => (["switch", "-q", "-c", "other"], "main"),
                "detached" => (["switch", "-q", "--detach", "main"], "main"),
                _ => (["symbolic-ref", "HEAD", "refs/heads/unborn", ""], "unborn"),
            };
            let args: Vec<&str> = args.into_iter().filter(|a| !a.is_empty()).collect();
            git(&repo, &args).await;
            write(dir.path(), "b.txt", "mine\n");
            let before = repo_snapshot(&repo).await;
            let state = AppState::default();
            let merged = merge_autostash(&state, repo.clone(), "feat".into(), Some(into)).await;
            assert_eq!(repo_snapshot(&repo).await, before, "{at}");
            assert!(stash_list(&repo).await.is_empty(), "{at}");
            assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{at}");
            assert_not_checked_out(&merged, into);
        }
    }

    /// A HEAD on another capitalization of the branch asked for is refused as the update
    /// refuses it, with nothing stashed and both names as they were.
    #[tokio::test]
    async fn merge_autostash_refuses_a_checkout_on_another_capitalization() {
        let (dir, repo) = setup_with_feat("merge-into-case").await;
        git(&repo, &["branch", "Feature"]).await;
        if !crate::git::branches::tests::is_aliased(&repo, "feature").await {
            return;
        }
        git(&repo, &["switch", "-q", "feature"]).await;
        let head = git(&repo, &["symbolic-ref", "HEAD"]).await;
        assert_eq!(head.trim(), "refs/heads/feature", "fixture");
        write(dir.path(), "b.txt", "mine\n");
        let before = repo_snapshot(&repo).await;
        let state = AppState::default();
        let merged = merge_autostash(&state, repo.clone(), "feat".into(), Some("Feature")).await;
        assert_eq!(repo_snapshot(&repo).await, before);
        assert!(stash_list(&repo).await.is_empty());
        let expected = crate::git::branches::other_spelling_message(&repo, "feature", "Feature");
        assert!(
            matches!(&merged, Err(AppError::Command(m)) if *m == expected),
            "{merged:?}"
        );
    }

    /// The wrong branch is said before a refusal that speaks about the one checked out.
    #[tokio::test]
    async fn merge_autostash_names_the_wrong_branch_before_its_ignored_files() {
        use crate::git::ignored_guard::tests::{Fixture, Shape};
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        git(&f.repo, &["branch", "elsewhere"]).await;
        let (state, into) = (AppState::default(), Some("elsewhere"));
        let merged = merge_autostash(&state, f.repo.clone(), "incoming".into(), into).await;
        assert_not_checked_out(&merged, "elsewhere");
    }

    /// A checkout that changes while the merge waits for the working tree is refused.
    #[tokio::test]
    async fn merge_autostash_looks_at_the_checkout_after_its_wait() {
        let (dir, repo) = setup_with_feat("merge-into-wait").await;
        git(&repo, &["branch", "other"]).await;
        write(dir.path(), "b.txt", "mine\n");
        let state = AppState::default();
        let domain = state.working_tree_lock(&repo).await;
        let held = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test").await;
        let held = held.unwrap();
        let users = || std::sync::Arc::strong_count(&domain.lock());
        let idle = users();

        let merge = merge_autostash(&state, repo.clone(), "feat".into(), Some("main"));
        let switch_while_waiting = async {
            while users() == idle {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            git(&repo, &["switch", "-q", "other"]).await;
            let before = repo_snapshot(&repo).await;
            drop(held);
            before
        };
        let both = async { tokio::join!(merge, switch_while_waiting) };
        let (merged, before) = tokio::time::timeout(TEST_GIT_HANG_GUARD, both)
            .await
            .expect("the merge reaches its wait");
        assert_eq!(repo_snapshot(&repo).await, before);
        assert_not_checked_out(&merged, "main");
    }

    /// Another program that switches the checkout under the locks, after the first look, is
    /// seen before anything is stashed.
    #[tokio::test]
    async fn merge_autostash_looks_at_the_checkout_again_before_its_stash() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (dir, repo) = setup_with_feat("merge-into-again").await;
        git(&repo, &["branch", "other"]).await;
        write(dir.path(), "b.txt", "mine\n");
        let (looked, look) = spawn_logged(refuse_unless_checked_out(&repo, "main")).await;
        looked.unwrap();
        // The switch comes just before the git run after the one that ends the first look.
        let last = look.last().unwrap().clone();
        let (step, at) = (std::sync::Arc::new(AtomicUsize::new(0)), repo.clone());
        let seen = step.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if seen.load(Ordering::SeqCst) == 1 {
                let switched = std::process::Command::new("git")
                    .test_git_env()
                    .args(["-C", &at, "switch", "-q", "other"])
                    .status();
                assert!(switched.unwrap().success());
                seen.store(2, Ordering::SeqCst);
            } else if args == last && seen.load(Ordering::SeqCst) == 0 {
                seen.store(1, Ordering::SeqCst);
            }
        });
        let start = rev(&repo, "HEAD").await;
        let state = AppState::default();
        let merge = merge_autostash(&state, repo.clone(), "feat".into(), Some("main"));
        let merged = crate::git::runner::GIT_SPAWN_LOG.scope(hook, merge).await;
        assert_eq!(step.load(Ordering::SeqCst), 2, "fixture: it switched");
        assert_not_checked_out(&merged, "main");
        assert!(stash_list(&repo).await.is_empty());
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
        let head = git(&repo, &["symbolic-ref", "HEAD"]).await;
        assert_eq!(head.trim(), "refs/heads/other");
        for branch in ["main", "other"] {
            assert_eq!(rev(&repo, branch).await, start, "{branch} unmoved");
        }
    }

    #[tokio::test]
    async fn merge_autostash_mid_operation_does_not_wait_for_fetch() {
        use crate::git::ignored_guard::tests::{Fixture, MergeState, Shape};
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        MergeState::MergeHead.install(&f).await;
        let expected = crate::git::ops::refuse_mid_op(&f.repo).await.unwrap_err();
        let state = AppState::default();
        let network = state.network_lock(&f.repo).await;
        let _held = acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, "a fetch")
            .await
            .unwrap();
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            git_merge_autostash_core(&state, f.repo.clone(), "incoming".into()),
        )
        .await
        .expect("mid-operation refusal must precede the network wait")
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)), "{err:?}");
        assert_eq!(err.to_string(), expected.to_string());
        assert!(!err.to_string().contains("ignored files"), "{err}");
        f.assert_snapshot().await;
    }
}
