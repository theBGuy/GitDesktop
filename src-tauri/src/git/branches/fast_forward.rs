use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::*;
use crate::forge::futures_join_all;
use crate::forge::pr_content::is_full_sha;
use crate::git::runner::{config_mutex, run_git_raw_input_bytes, try_with_config_write_lock};
use crate::git::update_marker::{refuse_if_branch_updating_in, roots_for_cached, MarkerRoots};
use crate::git::worktree::{list_worktree_records, WorktreeRecord};

/// The label of every domain hold, so a waiter behind any of them reads one name.
const FAST_FORWARD_HOLDER: &str = "a branch fast-forward";

/// Every moved ref's reflog message: `update-ref` takes one per transaction, so it can't
/// name each branch's upstream.
const FAST_FORWARD_MESSAGE: &str = "GitDesktop: fast-forward to upstream after a fetch or pull";

/// How long after taking the locks the reads may go on and another transaction may still
/// start: half of [`LOCK_WAIT_TIMEOUT`], for the commit queued behind them. It never bounds a
/// running transaction, since a killed `update-ref` leaves `refs/heads/<branch>.lock`, which
/// fails every later write to that branch.
const FAST_FORWARD_BUDGET: Duration = Duration::from_secs(5);

/// How many ancestry proofs run at once: one per branch in turn would hold the fetch or
/// pull this follows for the sum of them.
const PROOFS_AT_ONCE: usize = 8;

/// Moves the local branches that are only behind the remote branch of their own name that
/// they track, and that nothing is using, up to it.
#[tauri::command]
pub async fn git_fast_forward_behind(
    state: State<'_, AppState>,
    repo_path: String,
) -> AppResult<FastForwardAnswer> {
    let report = fast_forward_behind(&state, &repo_path).await?;
    Ok(FastForwardAnswer {
        moved: report.moved.len() as u32,
        approvals_cleared: report.approvals_cleared,
    })
}

/// What [`git_fast_forward_behind`] tells the interface.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FastForwardAnswer {
    /// How many branches git reported moved.
    moved: u32,
    /// A local PR lost its approval mark in the store, so the interface has to read it again.
    approvals_cleared: bool,
}

/// What [`fast_forward_behind`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct FastForwardReport {
    /// The names of the branches that moved, in ref order.
    pub(crate) moved: Vec<String>,
    /// A local PR on one of them lost its approval mark, whatever commit that was for.
    pub(crate) approvals_cleared: bool,
    /// Another operation held a lock, git's own on an index included, or the folder is another
    /// repository's now, so whatever hadn't moved by then was left.
    pub(crate) skipped: bool,
}

impl FastForwardReport {
    fn skipped() -> Self {
        FastForwardReport {
            skipped: true,
            ..Default::default()
        }
    }

    fn add(&mut self, moved: Moved) {
        self.moved.extend(moved.names);
        self.approvals_cleared |= moved.approvals_cleared;
    }
}

/// Fast-forwards the branches that are only behind, writing refs, reflogs and the approvals
/// of local PRs on what moved: no working tree, no index. Nobody watches it, so a branch
/// whose state can't be read stays. A repository-wide read that fails is the `Err`, unless a
/// branch has already moved, when the run ends with what moved. A busy lock skips the run,
/// since the next fetch tries again.
pub(crate) async fn fast_forward_behind(
    state: &AppState,
    repo_path: &str,
) -> AppResult<FastForwardReport> {
    fast_forward_behind_within(state, repo_path, FAST_FORWARD_BUDGET).await
}

/// [`fast_forward_behind`] with [`FAST_FORWARD_BUDGET`] injected.
async fn fast_forward_behind_within(
    state: &AppState,
    repo_path: &str,
    budget: Duration,
) -> AppResult<FastForwardReport> {
    let Listed {
        mut behind,
        aliases,
    } = list_behind(repo_path, &LISTING_ARGV).await?;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::Listed).await;
    if behind.is_empty() {
        return Ok(FastForwardReport::default());
    }
    // Before the locks too: git checks every checkout's path, and one on a share that is
    // gone holds the first list up for half a minute. A checked-out branch that is behind
    // is also the usual case, and alone it takes no lock.
    let early = list_worktree_records(repo_path).await?;
    let checked_out: Vec<_> = early.iter().map(|r| r.branch_name().to_string()).collect();
    behind.retain(|branch| !is_in_use(branch.name(), &checked_out, &aliases));
    // Before the locks: the proofs are the long part, and each binds two object ids, not
    // the refs, so nothing that moves meanwhile can falsify one.
    let behind = proven_behind(repo_path, behind).await;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::Proved).await;
    if behind.is_empty() {
        return Ok(FastForwardReport::default());
    }

    // ADMIN keeps out a worktree add and the PR checkout switches; WORKING-TREE this
    // checkout's own operations; NETWORK the app's fetches that move tracking refs, and a
    // merge in any checkout between its ignored-file check and the merge that reads a branch
    // by name; the config-write mutex the app's other switches for their HEAD move. Every
    // spawn under them is lock-free. All four are looked up before the first is taken: a
    // lookup can run git, which the budget would not stop.
    let admin = state.worktree_admin_lock(repo_path).await;
    let domain = state.working_tree_lock(repo_path).await;
    let network = state.network_lock(repo_path).await;
    let identity = state.repo_identity_cached(repo_path).await?;
    let config = config_mutex(&identity);
    let Some(_admin) = try_acquire_repo_lock(&admin, FAST_FORWARD_HOLDER) else {
        return Ok(FastForwardReport::skipped());
    };
    let hold = Hold {
        since: Instant::now(),
        budget,
    };
    let Some(_tree) = try_acquire_repo_lock(&domain, FAST_FORWARD_HOLDER) else {
        return Ok(FastForwardReport::skipped());
    };
    let Some(_network) = try_acquire_repo_lock(&network, FAST_FORWARD_HOLDER) else {
        return Ok(FastForwardReport::skipped());
    };
    try_with_config_write_lock(&config, || {
        move_free_branches(state, repo_path, &identity, behind, &hold)
    })
    .await
    .unwrap_or_else(|| Ok(FastForwardReport::skipped()))
}

/// When the locks were taken, and the [`FAST_FORWARD_BUDGET`] that began then.
struct Hold {
    since: Instant,
    budget: Duration,
}

impl Hold {
    /// Under a test's own clock it is at most one tick, after which [`Self::within`] asks
    /// again: real time never spends such a budget, however slow the machine, and the reads
    /// still end soon after the test moves the clock.
    fn left(&self) -> Duration {
        #[cfg(test)]
        if let Ok(held) = HOLD_CLOCK.try_with(|held| held.get()) {
            let tick = Duration::from_millis(10);
            return self.budget.saturating_sub(held).min(tick);
        }
        self.budget.saturating_sub(self.since.elapsed())
    }

    /// `None` once the budget is spent, `reads` then being dropped where it is or never
    /// begun: that kills its git, and a store read ends by itself on the blocking pool. A folder
    /// read has to run there too ([`folder_read`]): on the worker it blocks this timer as well.
    /// What the runner does before it starts a git stays on the worker, as for every git call.
    /// For reads only, never a transaction (see [`FAST_FORWARD_BUDGET`]).
    async fn within<T>(&self, reads: impl std::future::Future<Output = T>) -> Option<T> {
        if self.left().is_zero() {
            return None;
        }
        let spent = async {
            while !self.left().is_zero() {
                tokio::time::sleep(self.left()).await;
            }
        };
        tokio::select! {
            biased;
            read = reads => Some(read),
            () = spent => None,
        }
    }
}

/// The fields [`behind_branches`] reads, NUL-separated. Full names only: a `:short` atom
/// disambiguates a name that a tag shares.
const LISTING_ARGV: [&str; 4] = [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remoteref)%00%(upstream:track)%00%(symref)",
    "refs/heads",
    "refs/remotes",
];

/// [`LISTING_ARGV`] with its `track` field left empty: git walks each branch's history for
/// that one, which can take the locks' whole budget, and a proof already covers the ids.
const RELISTING_ARGV: [&str; 4] = [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remoteref)%00%00%(symref)",
    "refs/heads",
    "refs/remotes",
];

/// A local branch git reports as only behind, with the two commits its move is pinned to.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct BehindBranch {
    /// `refs/heads/…`, as listed.
    full_ref: String,
    old: String,
    new: String,
}

impl BehindBranch {
    fn name(&self) -> &str {
        local_name(&self.full_ref).unwrap_or_default()
    }
}

fn local_name(full_ref: &str) -> Option<&str> {
    full_ref.strip_prefix("refs/heads/")
}

/// What one listing says.
#[derive(Debug, PartialEq, Eq)]
struct Listed {
    behind: Vec<BehindBranch>,
    /// Each symbolic local branch's name with the local branch it resolves to.
    aliases: Vec<(String, String)>,
}

/// `argv` is [`LISTING_ARGV`] or [`RELISTING_ARGV`].
async fn list_behind(repo_path: &str, argv: &[&str; 4]) -> AppResult<Listed> {
    let out = run_git(Some(repo_path), argv, DEFAULT_TIMEOUT).await?;
    behind_branches(&out.stdout_lossy(), *argv == LISTING_ARGV)
}

/// The branches in a listing that may move, each still to be proved. A line of any other
/// shape is the `Err`.
///
/// `%(upstream:track)` only narrows: git computed it against the upstream's value at that
/// moment, not against the id listed beside it. Without it (`has_track`) a branch that is
/// not behind is returned too, so those count only against branches already proved.
fn behind_branches(listing: &str, has_track: bool) -> AppResult<Listed> {
    let mut locals = Vec::new();
    let mut remotes = HashMap::new();
    let mut aliases = Vec::new();
    for line in listing.lines() {
        let fields: Vec<&str> = line.split('\0').collect();
        let [full_ref, oid, upstream, remoteref, track, symref] = fields[..] else {
            return Err(AppError::Command(
                "git listed a ref in a shape GitDesktop can't read.".to_string(),
            ));
        };
        if let Some(name) = local_name(full_ref) {
            if let Some(target) = local_name(symref) {
                aliases.push((name.to_string(), target.to_string()));
            }
            locals.push((full_ref, name, oid, upstream, remoteref, track, symref));
        } else if symref.is_empty() {
            remotes.insert(full_ref, oid);
        }
    }
    let mut spellings: HashMap<String, usize> = HashMap::new();
    for (_, name, ..) in &locals {
        *spellings.entry(case_key(name)).or_default() += 1;
    }
    let mut behind = Vec::new();
    for &(full_ref, name, old, upstream, remoteref, track, symref) in &locals {
        let Some(&new) = remotes.get(upstream) else {
            continue;
        };
        // A branch made to mark a place, as `git branch before-x origin/main` does, tracks a
        // branch of another name and must stay there. The name on the remote decides: a
        // remote's own name may hold a slash, and a fetch refspec can rename the tracking ref.
        let same_name = remoteref == full_ref;
        // U+FFFD can stand for a byte that didn't decode, so the name may not be git's, and
        // two tracking refs could share one such key. A twin may share this one's file,
        // where a write to either moves both.
        let may_move = same_name
            && symref.is_empty()
            && (!has_track || is_only_behind(track))
            && validate_branch_name(name).is_ok()
            && !name.contains(char::REPLACEMENT_CHARACTER)
            && !upstream.contains(char::REPLACEMENT_CHARACTER)
            && !is_session_branch_name(name)
            && is_full_sha(old)
            && is_full_sha(new)
            && old != new
            && spellings.get(&case_key(name)) == Some(&1);
        if may_move {
            behind.push(BehindBranch {
                full_ref: full_ref.to_string(),
                old: old.to_string(),
                new: new.to_string(),
            });
        }
    }
    Ok(Listed { behind, aliases })
}

/// Equal for two names exactly when [`eq_ignoring_case`] is, so one pass finds every twin in
/// a listing of thousands of branches.
fn case_key(name: &str) -> String {
    name.chars().flat_map(char::to_lowercase).collect()
}

/// Whether `track` is exactly `[behind <digits>]`. Unlike the branch list's lenient reader
/// of the same atom, anything else, an ahead count included, answers no.
fn is_only_behind(track: &str) -> bool {
    track
        .strip_prefix("[behind ")
        .and_then(|rest| rest.strip_suffix(']'))
        .is_some_and(|count| !count.is_empty() && count.bytes().all(|b| b.is_ascii_digit()))
}

/// Those of `behind` whose `old` is an ancestor of `new` over the commits as stored, so a
/// local graft never joins two unrelated histories. A failed proof drops its branch, like a no.
async fn proven_behind(repo_path: &str, behind: Vec<BehindBranch>) -> Vec<BehindBranch> {
    let mut proven = Vec::new();
    for batch in behind.chunks(PROOFS_AT_ONCE) {
        let answers = futures_join_all(
            batch
                .iter()
                .map(|branch| is_strict_ancestor(repo_path, &branch.old, &branch.new)),
        )
        .await;
        for (branch, answer) in batch.iter().zip(answers) {
            if matches!(answer, Ok(true)) {
                proven.push(branch.clone());
            }
        }
    }
    proven
}

/// What the reads of every transaction share, since no branch's answer can change it.
struct Repo<'a> {
    path: &'a str,
    identity: String,
    roots: Arc<MarkerRoots>,
}

/// `None` when the folder was reused for another repository since `locked_as` was read: the
/// lock domains and marker roots go by that identity, usually cached when the app first saw
/// the folder, so the locks held are the wrong ones.
async fn read_repo<'a>(
    state: &AppState,
    path: &'a str,
    locked_as: &str,
) -> AppResult<Option<Repo<'a>>> {
    let identity = crate::git::repo::repo_identity(path).await?;
    if identity != locked_as {
        return Ok(None);
    }
    let roots = roots_for_cached(state, path).await?;
    Ok(Some(Repo {
        path,
        identity,
        roots: Arc::new(roots),
    }))
}

/// Moves what it can of `behind` in one transaction, and in one per branch only when git
/// refuses that one, so a branch that can't move doesn't hold back the rest. The caller holds
/// the locks. An `Err` means no move was reported by git.
async fn move_free_branches(
    state: &AppState,
    repo_path: &str,
    locked_as: &str,
    behind: Vec<BehindBranch>,
    hold: &Hold,
) -> AppResult<FastForwardReport> {
    let mut report = FastForwardReport::default();
    let Some(repo) = hold.within(read_repo(state, repo_path, locked_as)).await else {
        return Ok(report);
    };
    let Some(repo) = repo? else {
        return Ok(FastForwardReport::skipped());
    };
    let refused = match move_together(&repo, behind, hold).await? {
        Attempt::Moved(moved) => {
            report.add(moved);
            return Ok(report);
        }
        Attempt::Stayed(refused) => refused,
        Attempt::OutOfTime => return Ok(report),
        Attempt::IndexLocked => return Ok(FastForwardReport::skipped()),
    };
    for branch in refused {
        match move_together(&repo, vec![branch], hold).await {
            Ok(Attempt::Moved(moved)) => report.add(moved),
            Ok(Attempt::Stayed(_)) => {}
            Ok(Attempt::OutOfTime) => break,
            Ok(Attempt::IndexLocked) => {
                report.skipped = true;
                break;
            }
            // The moves already made are what the caller needs to hear of.
            Err(_) if !report.moved.is_empty() => break,
            Err(e) => return Err(e),
        }
    }
    Ok(report)
}

/// One transaction's part of a [`FastForwardReport`].
struct Moved {
    /// The names git reported moved.
    names: Vec<String>,
    approvals_cleared: bool,
}

/// How one [`move_together`] ended.
enum Attempt {
    Moved(Moved),
    /// Those in the transaction git refused; none when no branch was free to move.
    Stayed(Vec<BehindBranch>),
    OutOfTime,
    IndexLocked,
}

/// One transaction over those of `behind` that may move, behind its own fresh reads: the
/// only way to a transaction, so none can lack a read another one makes, or the clearing of
/// the approvals after it.
async fn move_together(
    repo: &Repo<'_>,
    behind: Vec<BehindBranch>,
    hold: &Hold,
) -> AppResult<Attempt> {
    let Some(free) = hold.within(free_branches(repo, behind)).await else {
        return Ok(Attempt::OutOfTime);
    };
    let Some(Free {
        behind,
        aliases,
        repos,
    }) = free?
    else {
        return Ok(Attempt::IndexLocked);
    };
    if behind.is_empty() {
        return Ok(Attempt::Stayed(behind));
    }
    if hold.left().is_zero() {
        return Ok(Attempt::OutOfTime);
    }
    if !fast_forward_refs(repo.path, &behind).await? {
        return Ok(Attempt::Stayed(behind));
    }
    let names: Vec<_> = behind.iter().map(|b| b.name().to_string()).collect();
    let approvals_cleared = clear_approvals_on(names.clone(), aliases, repos).await;
    Ok(Attempt::Moved(Moved {
        names,
        approvals_cleared,
    }))
}

/// Clears the approval of each local PR on a branch that has just moved, whatever commit it
/// names: one for another commit, one written after [`free_branches`] looked and a closed
/// PR's all held nothing. The same [`is_in_use`] over the same aliases and keys as the hold,
/// so no head the hold would match is missed. A failure only reaches the log: the move is
/// made.
async fn clear_approvals_on(
    moved: Vec<String>,
    aliases: Vec<(String, String)>,
    repos: Vec<String>,
) -> bool {
    let has_moved = move |head: &str| {
        let head = [head.to_string()];
        moved.iter().any(|name| is_in_use(name, &head, &aliases))
    };
    match crate::local_prs::clear_approvals(repos, has_moved).await {
        Ok(cleared) => cleared,
        Err(e) => {
            eprintln!("gitdesktop: clearing local PR approvals after a fast-forward failed: {e}");
            false
        }
    }
}

/// The branches [`free_branches`] found free, with what it judged the local PRs by.
struct Free {
    behind: Vec<BehindBranch>,
    /// As in [`Listed`].
    aliases: Vec<(String, String)>,
    /// The keys a local PR of this repository can be filed under.
    repos: Vec<String>,
}

/// Those of `behind` that a fresh listing still returns unchanged and nothing is using;
/// `None` as in [`names_in_use`].
async fn free_branches(repo: &Repo<'_>, mut behind: Vec<BehindBranch>) -> AppResult<Option<Free>> {
    // The proofs or an earlier transaction can take seconds, in which a terminal can make a
    // branch symbolic or re-point its upstream, and another fetch can replace the tracking ref.
    let now = list_behind(repo.path, &RELISTING_ARGV).await?;
    let listed: HashSet<_> = now.behind.iter().collect();
    behind.retain(|branch| listed.contains(branch));
    let aliases = now.aliases;
    if behind.is_empty() {
        return Ok(Some(Free {
            behind,
            aliases,
            repos: Vec::new(),
        }));
    }
    let first = list_worktree_records(repo.path).await?;
    let checkouts: Vec<_> = first.iter().map(|record| record.path.clone()).collect();
    // The branches a paused local PR depends on, wherever they are, and an approved one's head
    // while it is on the approved commit. Only the record names them: the paused worktree is
    // detached, so neither list nor marker does.
    let mut repos = vec![repo.identity.clone(), repo.path.to_string()];
    repos.extend(checkouts.iter().cloned());
    let held = crate::local_prs::held_branches(repos.clone()).await?;
    // An unfinished journal entry moves its branch later, pinned to the tip it started from.
    let start_tips = crate::oplog::unfinished_start_tips(checkouts).await?;
    let is_held = |branch: &BehindBranch| {
        is_in_use(branch.name(), &held.paused, &aliases)
            || held.approved.iter().any(|(head, commit)| {
                *commit == branch.old
                    && is_in_use(branch.name(), std::slice::from_ref(head), &aliases)
            })
    };
    behind.retain(|branch| !is_held(branch) && !start_tips.contains(&branch.old));
    let mut behind = without_updating(repo.roots.clone(), behind, aliases.clone()).await?;
    let Some(used) = names_in_use(repo.path, first).await? else {
        return Ok(None);
    };
    behind.retain(|branch| !is_in_use(branch.name(), &used, &aliases));
    Ok(Some(Free {
        behind,
        aliases,
        repos,
    }))
}

/// Those of `behind` that no live update marker names. An update of a symbolic branch is
/// marked with its own name and moves its target.
async fn without_updating(
    roots: Arc<MarkerRoots>,
    mut behind: Vec<BehindBranch>,
    aliases: Vec<(String, String)>,
) -> AppResult<Vec<BehindBranch>> {
    folder_read(move || {
        let marked = |name: &str| refuse_if_branch_updating_in(&roots, name).is_err();
        behind.retain(|branch| {
            let name = branch.name();
            let resolves_here = |target: &str| eq_ignoring_case(target, name);
            let is_updating = marked(name)
                || aliases
                    .iter()
                    .any(|(alias, target)| resolves_here(target) && marked(alias));
            !is_updating
        });
        Ok(behind)
    })
    .await
}

/// Every branch name a checkout or an unfinished operation holds: the caller's worktree
/// list, the marker files, then both again, since a rebase passes from listed to recorded to
/// listed. `None` while a checkout has an `index.lock` younger than [`STALE_INDEX_LOCK`]: a
/// switch reads its branch, rewrites the files under that lock and names the branch in
/// `HEAD` last. A terminal's switch still slips through, the upstream's changes then showing
/// as staged, when it takes the lock after the second look, runs whole between the looks, or
/// is kept by a hook or a long history walk between its lock and `HEAD`. Nor does this see a
/// `rebase --apply` that is still applying, which names its branch nowhere until it stops
/// (measured): it overwrites the branch when it ends, so a move there is undone and nothing
/// is lost.
async fn names_in_use(
    repo_path: &str,
    first: Vec<WorktreeRecord>,
) -> AppResult<Option<Vec<String>>> {
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::FirstListRead).await;
    let dirs = Arc::new(read_git_dirs(repo_path).await?);
    let main_is_bare = first.first().is_some_and(|main| main.bare);
    let operation_names = || {
        let dirs = dirs.clone();
        folder_read(move || operation_branch_names(&dirs, main_is_bare))
    };
    let index_locked = || {
        let dirs = dirs.clone();
        folder_read(move || is_an_index_locked(&dirs))
    };
    let mut names = operation_names().await?;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::MarkersRead).await;
    // For a switch that is done with its files and writes `HEAD` while the list starts.
    if index_locked().await? {
        return Ok(None);
    }
    let second = list_worktree_records(repo_path).await?;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::SecondListRead).await;
    // For a stacked rebase that began after the first look: no list names its other branches.
    names.extend(operation_names().await?);
    // For a switch that began during the list.
    if index_locked().await? {
        return Ok(None);
    }
    for record in first.iter().chain(&second) {
        match &record.branch {
            Some(_) => names.push(record.branch_name().to_string()),
            None if record.detached || record.bare => {}
            // git prints neither when it can't read the checkout's HEAD.
            None => return Err(unknown_branch(&record.path)),
        }
    }
    Ok(Some(names))
}

/// Whether one of `used` is `name`, or a symbolic branch that resolves to it: a rebase
/// started on an alias records the alias and moves its target.
fn is_in_use(name: &str, used: &[String], aliases: &[(String, String)]) -> bool {
    used.iter().any(|used| {
        eq_ignoring_case(used, name)
            || aliases.iter().any(|(alias, target)| {
                eq_ignoring_case(used, alias) && eq_ignoring_case(target, name)
            })
    })
}

/// Asks git to move every one of `branches` in one transaction, each pinned to the commit it
/// was read at; `false` when git exits non-zero. A refusal while preparing moves none; a
/// failure while git writes the refs can leave some moved (measured, 2.51.1, a ref file held
/// open by another program), which the caller then finds no longer at `old`. A runner
/// failure, a timeout included, is the `Err`. `-z`: each name is the bytes between two NULs.
/// `--no-deref`: when a branch has just become symbolic, its target stays where it is and
/// the branch becomes an ordinary one again (measured).
///
/// No `verify` line pins the tracking refs. A terminal's fetch that lands between the listing
/// and this leaves what one landing right after the move does, while such a line tells a
/// `reference-transaction` hook that the tracking ref is being deleted, and makes a fetch of
/// it fail while the transaction is open (all measured, 2.51.1).
async fn fast_forward_refs(repo_path: &str, branches: &[BehindBranch]) -> AppResult<bool> {
    let mut input = String::from("start\0");
    for BehindBranch { full_ref, old, new } in branches {
        input.push_str(&format!("update {full_ref}\0{new}\0{old}\0"));
    }
    input.push_str("prepare\0commit\0");
    let args = [
        "update-ref",
        "-m",
        FAST_FORWARD_MESSAGE,
        "--no-deref",
        "--stdin",
        "-z",
    ];
    let input = Some(input.as_bytes());
    let out = run_git_raw_input_bytes(Some(repo_path), &args, input, DEFAULT_TIMEOUT).await?;
    Ok(out.code == 0)
}

/// Where a run can be held from a test. The last three come again for each branch that
/// gets its own transaction.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FastForwardPhase {
    Listed,
    Proved,
    FirstListRead,
    MarkersRead,
    SecondListRead,
}

#[cfg(test)]
type FastForwardPhaseHook = std::sync::Arc<
    dyn Fn(FastForwardPhase) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

#[cfg(test)]
tokio::task_local! {
    /// Awaited at each [`FastForwardPhase`] of the run it is scoped to, so a test can act
    /// on the repository at that point.
    static FAST_FORWARD_PHASE_HOOK: FastForwardPhaseHook;
    /// How long the locks read as held, so a test spends the budget at a chosen point, or
    /// never, however slow the machine.
    static HOLD_CLOCK: std::cell::Cell<Duration>;
}

#[cfg(test)]
async fn fast_forward_phase(phase: FastForwardPhase) {
    if let Ok(wait) = FAST_FORWARD_PHASE_HOOK.try_with(|hook| hook(phase)) {
        wait.await;
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::branches::tests::{
        append_config, case_twin_listed, full_ref_tip, git_ok, hold_config_mutex,
        holder_marker_root, keep_local_repo, local_tip, run, symbolic_head, temp_base,
    };
    use crate::git::runner::{GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};
    use crate::git::update_marker::{TestRootOverride, UpdateMarker};
    use crate::local_prs::tests::{store_dir_lock, StoreDirOverride};
    use serde_json::json;
    use std::sync::{Mutex, MutexGuard};

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    /// `upstream` is the tracking ref, then the branch's ref on the remote.
    fn row(full_ref: &str, oid: &str, upstream: (&str, &str), track: &str, symref: &str) -> String {
        let (upstream, remoteref) = upstream;
        format!("{full_ref}\0{oid}\0{upstream}\0{remoteref}\0{track}\0{symref}\n")
    }

    fn local_ref(name: &str) -> String {
        format!("refs/heads/{name}")
    }

    fn names(listed: &Listed) -> Vec<&str> {
        listed.behind.iter().map(BehindBranch::name).collect()
    }

    /// Each row differs from the plain branch listed with it in one way, and only the
    /// plain branch may move.
    #[test]
    fn a_branch_may_move_only_while_every_field_says_so() {
        let up = "refs/remotes/origin/up";
        let local = |name: &str, oid: &str, upstream: &str, track: &str, symref: &str| {
            let full_ref = local_ref(name);
            row(&full_ref, oid, (upstream, &full_ref), track, symref)
        };
        let behind = "[behind 2]";
        let on = |name: &str, upstream: &str, remoteref: &str| {
            row(&local_ref(name), A, (upstream, remoteref), behind, "")
        };
        let slashed = "refs/remotes/team/fork/x";
        let undecoded = "refs/remotes/origin/caf\u{fffd}";
        let stays = [
            ("alias", local("x", A, up, behind, "refs/heads/plain")),
            ("in sync", local("x", A, up, "", "")),
            ("diverged", local("x", A, up, "[ahead 1, behind 2]", "")),
            ("ahead", local("x", A, up, "[ahead 1]", "")),
            ("gone", local("x", A, up, "[gone]", "")),
            ("no count", local("x", A, up, "[behind ]", "")),
            ("odd count", local("x", A, up, "[behind +2]", "")),
            ("unclosed", local("x", A, up, "[behind 2", "")),
            ("rev syntax", local("x..y", A, up, behind, "")),
            ("dash", local("-x", A, up, behind, "")),
            ("undecoded", local("caf\u{fffd}", A, up, behind, "")),
            ("undecoded upstream", local("x", A, undecoded, behind, "")),
            ("session", local("gd/session/x", A, up, behind, "")),
            ("session case", local("GD/Session/x", A, up, behind, "")),
            ("short old id", local("x", "abc1234", up, behind, "")),
            ("same commit", local("x", B, up, behind, "")),
            ("another name", on("x", up, "refs/heads/up")),
            ("name in another case", on("X", up, "refs/heads/x")),
            ("remote's slash", on("fork/x", slashed, "refs/heads/x")),
            ("no remote name", on("x", up, "")),
            ("bare remote name", on("x", up, "x")),
            ("no upstream", local("x", A, "", behind, "")),
            (
                "local upstream",
                local("x", A, "refs/heads/plain", behind, ""),
            ),
            (
                "unlisted upstream",
                local("x", A, "refs/remotes/origin/lost", behind, ""),
            ),
            (
                "symbolic upstream",
                local("x", A, "refs/remotes/origin/HEAD", behind, ""),
            ),
            (
                "short upstream id",
                local("x", A, "refs/remotes/origin/short", behind, ""),
            ),
            (
                "case twins",
                local("Twin", A, up, behind, "") + &local("twin", A, up, behind, ""),
            ),
        ];
        let remote =
            |full_ref: &str, oid: &str, symref: &str| row(full_ref, oid, ("", ""), "", symref);
        let remotes = remote("refs/remotes/origin/HEAD", B, up)
            + &remote("refs/remotes/origin/short", "abc1234", "")
            + &remote(slashed, B, "")
            + &remote(undecoded, B, "")
            + &remote(up, B, "");
        for (what, stay) in stays {
            let plain = local("plain", A, up, behind, "");
            let listing = plain + &stay + &remotes;
            let listed = behind_branches(&listing, true).unwrap();
            assert_eq!(names(&listed), ["plain"], "{what}");
            // Without the field only the rows about it are let through.
            let by_track = [
                "in sync",
                "diverged",
                "ahead",
                "gone",
                "no count",
                "odd count",
                "unclosed",
            ];
            let expected: &[&str] = match by_track.contains(&what) {
                true => &["plain", "x"],
                false => &["plain"],
            };
            let listed = behind_branches(&listing, false).unwrap();
            assert_eq!(names(&listed), expected, "{what}, without the field");
        }
        for (name, upstream) in [
            ("feat/x", "refs/remotes/origin/feat/x"),
            ("x", slashed),
            ("x", "refs/remotes/origin/renamed-x"),
        ] {
            let listing = on(name, upstream, &local_ref(name)) + &remote(upstream, B, "");
            let listed = behind_branches(&listing, true).unwrap();
            assert_eq!(names(&listed), [name], "{upstream}");
        }

        let (old, new) = ("a".repeat(64), "b".repeat(64));
        let listing = local("wide", &old, up, "[behind 13]", "") + &remote(up, &new, "");
        assert_eq!(
            behind_branches(&listing, true).unwrap().behind,
            [BehindBranch {
                full_ref: "refs/heads/wide".to_string(),
                old,
                new
            }]
        );
    }

    #[test]
    fn a_listing_of_another_shape_is_an_error() {
        let nothing = behind_branches("", true).unwrap();
        assert_eq!((nothing.behind.len(), nothing.aliases.len()), (0, 0));
        let good = row("refs/heads/x", A, ("", ""), "", "");
        assert!(behind_branches(&good, true).is_ok());
        for bad in [
            format!("{good}\n"),
            format!("{good}refs/heads/y\0{A}\0\0\0\n"),
            format!("{good}refs/heads/y\0{A}\0\0\0\0\0\n"),
        ] {
            assert!(behind_branches(&bad, true).is_err(), "{bad:?}");
        }
    }

    /// The interface reads these keys by name (`gitFastForwardBehind`).
    #[test]
    fn the_answer_keeps_its_wire_shape() {
        let answer = FastForwardAnswer {
            moved: 2,
            approvals_cleared: true,
        };
        let expected = json!({ "moved": 2, "approvalsCleared": true });
        assert_eq!(serde_json::to_value(answer).unwrap(), expected);
    }

    /// A name counts whatever its letter case, its own or a symbolic branch's.
    #[test]
    fn a_name_in_use_counts_in_any_letter_case() {
        let aliases = [("Alias".to_string(), "Target".to_string())];
        for (name, recorded, expected) in [
            ("Topic", "tOPIC", true),
            ("target", "aLIAS", true),
            ("other", "aLIAS", false),
            ("topic", "topic-2", false),
        ] {
            let found = is_in_use(name, &[recorded.to_string()], &aliases);
            assert_eq!(found, expected, "{name} against {recorded}");
        }
    }

    /// [`case_key`] pairs two names exactly as [`eq_ignoring_case`] does.
    #[test]
    fn a_case_key_folds_as_the_case_blind_compare_does() {
        for (a, b, same) in [
            ("É/z", "é/z", true),
            ("Chore/z", "chore/z", true),
            ("é/z", "e/z", false),
            ("feat", "fear", false),
            ("AΣ", "aσ", true),
            ("AΣ", "aς", false),
            ("aσ", "aς", false),
            ("\u{212a}", "k", true),
        ] {
            assert_eq!(eq_ignoring_case(a, b), same, "{a} vs {b}");
            assert_eq!(case_key(a) == case_key(b), same, "{a} vs {b}");
        }
    }

    /// Thousands of branches behind at once are told apart in one pass: comparing each with
    /// every other took the locks' whole budget. Two that differ only in case both stay.
    #[test]
    fn a_listing_of_thousands_of_branches_is_read_in_one_pass() {
        const COUNT: usize = 5000;
        let name = |n: usize| match n {
            0 => "team/area/feature-Twin".to_string(),
            n if n == COUNT - 1 => "team/area/feature-twin".to_string(),
            n => format!("team/area/feature-{n:05}"),
        };
        let mut listing = String::new();
        for n in 0..COUNT {
            let tracking = format!("refs/remotes/origin/{}", name(n));
            let full_ref = local_ref(&name(n));
            listing += &row(&full_ref, A, (&tracking, &full_ref), "[behind 1]", "");
            listing += &row(&tracking, B, ("", ""), "", "");
        }
        let began = Instant::now();
        let listed = behind_branches(&listing, true).unwrap();
        let took = began.elapsed();
        let expected: Vec<_> = (1..COUNT - 1).map(name).collect();
        assert_eq!(names(&listed), expected);
        assert!(took < Duration::from_secs(10), "{took:?}");
    }

    /// A repository on `main` at `c[0]`, the first of four commits in a row, whose `origin`
    /// is only a name: each test writes the tracking refs a fetch would.
    struct Fixture {
        base: std::path::PathBuf,
        repo: String,
        c: Vec<String>,
        stores: Stores,
        _dir: tempfile::TempDir,
    }

    /// The marker root and the local PR store every run reads, both beside the repository
    /// and its test's own. Declared in this order: each override goes before the lock that
    /// serializes it, and the locks are taken store first, as every test holding both does.
    struct Stores {
        marker_root: std::path::PathBuf,
        prs: std::path::PathBuf,
        _root: TestRootOverride,
        _root_lock: MutexGuard<'static, ()>,
        _prs: StoreDirOverride,
        _prs_lock: MutexGuard<'static, ()>,
    }

    impl Stores {
        fn beside(repo: &str) -> Stores {
            let dir = std::path::Path::new(repo).with_file_name("app-data");
            let prs_lock = store_dir_lock();
            let prs = StoreDirOverride::set(&dir);
            let (root_lock, root, marker_root) = holder_marker_root(repo);
            Stores {
                marker_root,
                prs: crate::local_prs::store_path().unwrap(),
                _root: root,
                _root_lock: root_lock,
                _prs: prs,
                _prs_lock: prs_lock,
            }
        }

        fn write_prs(&self, prs: serde_json::Value) {
            std::fs::create_dir_all(self.prs.parent().unwrap()).unwrap();
            std::fs::write(&self.prs, prs.to_string()).unwrap();
        }

        fn read_prs(&self) -> serde_json::Value {
            serde_json::from_slice(&std::fs::read(&self.prs).unwrap()).unwrap()
        }
    }

    impl Fixture {
        async fn new(tag: &str) -> Fixture {
            let (dir, base, repo) = keep_local_repo(tag).await;
            Fixture::over(dir, base, repo).await
        }

        /// A repository created with `option`; `None`, with the reason printed, when this git
        /// doesn't know it.
        async fn with_init(tag: &str, option: &str) -> Option<Fixture> {
            let (dir, base) = temp_base(tag);
            let repo = base.join("repo").to_string_lossy().into_owned();
            std::fs::create_dir_all(&repo).unwrap();
            if !git_ok(&repo, &["init", "-q", "-b", "main", option]).await {
                eprintln!("skipped: this git can't run init {option}");
                return None;
            }
            run(&repo, &["config", "user.email", "t@t.local"]).await;
            run(&repo, &["config", "user.name", "T"]).await;
            run(&repo, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
            Some(Fixture::over(dir, base, repo).await)
        }

        async fn over(dir: tempfile::TempDir, base: std::path::PathBuf, repo: String) -> Fixture {
            append_config(
                &repo,
                "[core]\n\tlogAllRefUpdates = true\n[remote \"origin\"]\n\turl = nowhere\n\
                 \tfetch = +refs/heads/*:refs/remotes/origin/*\n",
            );
            let mut c = vec![full_ref_tip(&repo, "HEAD").await.unwrap()];
            for n in 1..4 {
                let next = child_of(&repo, &c[n - 1], &format!("c{n}")).await;
                c.push(next);
            }
            let stores = Stores::beside(&repo);
            Fixture {
                base,
                repo,
                c,
                stores,
                _dir: dir,
            }
        }

        /// `name` at `at`, tracking `origin/<up>` at `up_at`.
        async fn track(&self, name: &str, at: &str, up: &str, up_at: &str) {
            for (full_ref, oid) in [
                (local_ref(name), at),
                (format!("refs/remotes/origin/{up}"), up_at),
            ] {
                run(&self.repo, &["update-ref", &full_ref, oid]).await;
            }
            self.upstream(name, "origin", up);
        }

        fn upstream(&self, name: &str, remote: &str, up: &str) {
            let section = format!(
                "[branch \"{name}\"]\n\tremote = {remote}\n\tmerge = {}\n",
                local_ref(up)
            );
            append_config(&self.repo, &section);
        }

        /// `name` at `c[1]`, one commit behind its own upstream at `c[2]`.
        async fn behind(&self, name: &str) {
            self.track(name, &self.c[1], name, &self.c[2]).await;
        }

        async fn worktree(&self, folder: &str, args: &[&str]) -> String {
            let path = self.base.join(folder).to_string_lossy().into_owned();
            let mut argv = vec!["worktree", "add", "-q"];
            argv.extend(args.iter().take_while(|arg| arg.starts_with('-')));
            argv.push(&path);
            argv.extend(args.iter().skip_while(|arg| arg.starts_with('-')));
            run(&self.repo, &argv).await;
            path
        }

        fn git_dir(&self) -> std::path::PathBuf {
            std::path::Path::new(&self.repo).join(".git")
        }

        fn hook(&self, body: &str) -> std::path::PathBuf {
            let hooks = self.git_dir().join("hooks");
            std::fs::create_dir_all(&hooks).unwrap();
            let path = hooks.join("reference-transaction");
            crate::test_exec::write_executable(&path, body);
            path
        }

        async fn go(&self) -> AppResult<FastForwardReport> {
            go_in(&self.repo).await
        }

        async fn tip(&self, name: &str) -> String {
            local_tip(&self.repo, name).await
        }
    }

    async fn go_in(checkout: &str) -> AppResult<FastForwardReport> {
        fast_forward_behind_within(&AppState::default(), checkout, TEST_GIT_HANG_GUARD).await
    }

    /// Every lock of a run is free, so a commit behind it goes ahead at once.
    async fn assert_locks_free(state: &AppState, repo: &str) {
        for domain in [
            state.worktree_admin_lock(repo).await,
            state.working_tree_lock(repo).await,
            state.network_lock(repo).await,
        ] {
            assert!(try_acquire_repo_lock(&domain, "a commit").is_some());
        }
        let config = config_mutex(&state.repo_identity_cached(repo).await.unwrap());
        assert!(config.try_lock().is_ok());
    }

    fn write_lock(admin: &std::path::Path) -> std::path::PathBuf {
        let lock = admin.join("index.lock");
        std::fs::write(&lock, "").unwrap();
        lock
    }

    fn moved(names: &[&str]) -> FastForwardReport {
        FastForwardReport {
            moved: names.iter().map(|name| name.to_string()).collect(),
            ..Default::default()
        }
    }

    /// [`moved`], where a local PR on one of them lost its approval.
    fn cleared(names: &[&str]) -> FastForwardReport {
        FastForwardReport {
            approvals_cleared: true,
            ..moved(names)
        }
    }

    async fn child_of(repo: &str, parent: &str, message: &str) -> String {
        let tree = format!("{parent}^{{tree}}");
        let made = run(repo, &["commit-tree", &tree, "-p", parent, "-m", message]).await;
        made.trim().to_string()
    }

    /// One git command for [`git_at`]: its phase, its folder, its arguments, and whether git
    /// is to succeed.
    type Step<'a> = (FastForwardPhase, &'a str, &'a [&'a str], bool);
    type OwnedStep = (FastForwardPhase, String, Vec<String>, bool);
    type Steps = Arc<Mutex<std::collections::VecDeque<OwnedStep>>>;

    /// A hook that runs each of `steps` once, in order, when the run reaches its phase; what
    /// is left in the queue afterwards never ran.
    fn git_at(steps: &[Step]) -> (FastForwardPhaseHook, Steps) {
        let owned = |&(at, dir, args, succeeds): &Step| {
            let args = args.iter().map(|arg| arg.to_string()).collect();
            (at, dir.to_string(), args, succeeds)
        };
        let left: Steps = Arc::new(Mutex::new(steps.iter().map(owned).collect()));
        let queue = left.clone();
        let hook: FastForwardPhaseHook = Arc::new(move |phase| {
            let mut due = Vec::new();
            let mut queue = queue.lock().unwrap();
            while queue.front().is_some_and(|step| step.0 == phase) {
                due.extend(queue.pop_front());
            }
            Box::pin(async move {
                // Outside the log, which is about the run's own spawns.
                let quiet: SpawnHook = Arc::new(|_| {});
                for (_, dir, args, succeeds) in due {
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    let ok = GIT_SPAWN_LOG
                        .scope(quiet.clone(), git_ok(&dir, &args))
                        .await;
                    assert_eq!(ok, succeeds, "{args:?}");
                }
            })
        });
        (hook, left)
    }

    /// One run over `f` with `steps` made during it, every one of them.
    async fn go_with(f: &Fixture, steps: &[Step<'_>]) -> FastForwardReport {
        let (hook, left) = git_at(steps);
        let report = FAST_FORWARD_PHASE_HOOK.scope(hook, f.go()).await.unwrap();
        assert!(left.lock().unwrap().is_empty(), "every step ran");
        report
    }

    /// Every branch shape at once: those only behind a remote branch of their own name move,
    /// in one transaction with the message in the reflog; everything else, and the open checkout,
    /// stays as it was.
    #[tokio::test]
    async fn only_free_branches_that_are_only_behind_move() {
        let f = Fixture::new("ff-shapes").await;
        let (c1, c2) = (f.c[1].clone(), f.c[2].clone());
        // Packed in between: loose, the two would share one file on a case-blind disk.
        f.track("Twin", &c1, "Twin", &c2).await;
        run(&f.repo, &["pack-refs", "--all"]).await;
        f.track("twin", &c1, "twin", &c2).await;
        let listed = case_twin_listed(&f.repo).await;
        assert!(["Twin", "twin"]
            .iter()
            .all(|n| listed.contains(&n.to_string())));
        for name in [
            "plain",
            "linked",
            "lost-folder",
            "-dash",
            "gd/session/x",
            "target",
        ] {
            f.behind(name).await;
        }
        f.track("far", &f.c[0], "far", &c2).await;
        run(&f.repo, &["update-ref", "refs/heads/bookmark", &c1]).await;
        f.upstream("bookmark", "origin", "plain");
        f.track("main", &f.c[0], "main", &c2).await;
        let own = child_of(&f.repo, &c1, "own").await;
        f.track("diverged", &own, "diverged", &c2).await;
        f.track("ahead", &c2, "ahead", &c1).await;
        for name in ["gone", "local-up", "no-up"] {
            run(&f.repo, &["update-ref", &local_ref(name), &c1]).await;
        }
        f.upstream("gone", "origin", "gone");
        f.upstream("local-up", ".", "ahead");
        run(
            &f.repo,
            &["symbolic-ref", "refs/heads/alias", "refs/heads/target"],
        )
        .await;
        run(&f.repo, &["update-ref", "refs/remotes/origin/alias", &c2]).await;
        f.upstream("alias", "origin", "alias");
        f.worktree("linked", &["linked"]).await;
        let folder = f.worktree("lost-folder", &["lost-folder"]).await;
        std::fs::remove_dir_all(folder).unwrap();

        let tips = |f: &Fixture| {
            let repo = f.repo.clone();
            async move {
                let format = "--format=%(refname:lstrip=2) %(objectname)";
                run(&repo, &["for-each-ref", format, "refs/heads"]).await
            }
        };
        let index = f.git_dir().join("index");
        let (before, index_before) = (tips(&f).await, std::fs::read(&index).unwrap());
        let status_before = run(&f.repo, &["status", "--porcelain"]).await;

        assert_eq!(f.go().await.unwrap(), moved(&["far", "plain", "target"]));

        let expected: String = before
            .lines()
            .map(|line| {
                let (name, oid) = line.split_once(' ').unwrap();
                let moves = ["alias", "far", "plain", "target"].contains(&name);
                format!("{name} {}\n", if moves { &c2 } else { oid })
            })
            .collect();
        assert_eq!(tips(&f).await, expected);
        for name in ["plain", "far"] {
            let args = ["reflog", "-1", "--format=%gs", &local_ref(name)];
            assert_eq!(run(&f.repo, &args).await.trim(), FAST_FORWARD_MESSAGE);
        }
        assert_eq!(
            symbolic_head(&f.repo).await.as_deref(),
            Some("refs/heads/main")
        );
        assert_eq!(std::fs::read(&index).unwrap(), index_before);
        assert_eq!(
            run(&f.repo, &["status", "--porcelain"]).await,
            status_before
        );
    }

    /// After a real fetch `main` moves, and a branch made to mark a place on `origin/main`,
    /// which git reports as just as far behind, stays with its reflog untouched.
    #[tokio::test]
    async fn a_bookmark_that_tracks_another_branch_stays() {
        let (dir, base, origin) = keep_local_repo("ff-bookmark").await;
        let clone = base.join("clone").to_string_lossy().into_owned();
        run(&origin, &["clone", "-q", &origin, &clone]).await;
        run(&clone, &["config", "user.email", "t@t.local"]).await;
        run(&clone, &["config", "user.name", "T"]).await;
        run(&clone, &["branch", "-q", "before-x", "origin/main"]).await;
        run(&clone, &["switch", "-q", "-c", "work"]).await;
        let commit = ["commit", "-q", "--allow-empty", "-m", "more"];
        run(&origin, &commit).await;
        run(&clone, &["fetch", "-q"]).await;
        for name in ["main", "before-x"] {
            let format = "--format=%(upstream) %(upstream:track)";
            let listed = run(&clone, &["for-each-ref", format, &local_ref(name)]).await;
            assert_eq!(listed.trim(), "refs/remotes/origin/main [behind 1]");
        }
        let tip = local_tip(&clone, "before-x").await;
        let reflog = ["reflog", "--format=%H %gs", "refs/heads/before-x"];
        let before = run(&clone, &reflog).await;
        assert_eq!(before.lines().count(), 1, "{before}");

        let stores = Stores::beside(&clone);
        assert_eq!(go_in(&clone).await.unwrap(), moved(&["main"]));
        let upstream = local_tip(&origin, "main").await;
        assert_eq!(local_tip(&clone, "main").await, upstream);
        assert_eq!(local_tip(&clone, "before-x").await, tip);
        assert_eq!(run(&clone, &reflog).await, before);
        drop((stores, dir));
    }

    /// Each marker file in the main admin dir and in a linked one holds its own branch, and
    /// so does the `HEAD` of a worktree whose `gitdir` file is gone, which git doesn't list.
    #[tokio::test]
    async fn a_branch_named_in_any_admin_dir_stays() {
        let f = Fixture::new("ff-markers").await;
        f.behind("plain").await;
        f.worktree("detached", &["--detach", "main"]).await;
        let linked = f.git_dir().join("worktrees").join("detached");
        for (place, admin) in [("here", f.git_dir()), ("linked", linked)] {
            let branch = |n: usize| format!("{place}-{n}");
            for n in 0..4 {
                f.behind(&branch(n)).await;
            }
            std::fs::create_dir_all(admin.join("rebase-merge")).unwrap();
            std::fs::create_dir_all(admin.join("rebase-apply")).unwrap();
            let (c1, c2) = (&f.c[1], &f.c[2]);
            for (marker, body) in [
                ("rebase-merge/head-name", local_ref(&branch(0)) + "\n"),
                ("rebase-apply/head-name", local_ref(&branch(1)) + "\n"),
                (
                    "rebase-merge/update-refs",
                    format!(
                        "refs/heads/main\n{c1}\n{c2}\n{}\n{c1}\n{c2}\n",
                        local_ref(&branch(2))
                    ),
                ),
                ("BISECT_START", format!("{}\n", branch(3))),
            ] {
                std::fs::write(admin.join(marker), body).unwrap();
            }
        }
        f.behind("unlisted").await;
        f.worktree("unlisted", &["unlisted"]).await;
        let gitdir = f.git_dir().join("worktrees/unlisted/gitdir");
        std::fs::remove_file(gitdir).unwrap();
        let records = list_worktree_records(&f.repo).await.unwrap();
        assert!(records.iter().all(|r| r.branch_name() != "unlisted"));

        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// A rebase git stopped, one it started by a symbolic branch's name and a bisect each
    /// leave a detached checkout; their branches stay and both rebases still finish.
    #[tokio::test]
    async fn branches_under_a_running_rebase_or_bisect_stay() {
        let f = Fixture::new("ff-running").await;
        for name in ["plain", "rebased", "aliased"] {
            f.behind(name).await;
        }
        f.track("bisected", &f.c[2], "bisected", &f.c[3]).await;
        run(
            &f.repo,
            &["symbolic-ref", "refs/heads/alias", "refs/heads/aliased"],
        )
        .await;
        let rebased = f.worktree("rebased", &["rebased"]).await;
        let aliased = f.worktree("aliased", &["--detach", "main"]).await;
        let bisected = f.worktree("bisected", &["bisected"]).await;
        assert!(!git_ok(&rebased, &["rebase", "-q", "--exec", "false", "HEAD~1"]).await);
        assert!(
            !git_ok(
                &aliased,
                &["rebase", "-q", "--exec", "false", &f.c[0], "alias"]
            )
            .await
        );
        run(&bisected, &["bisect", "start", "HEAD", "HEAD~2"]).await;
        for checkout in [&rebased, &aliased, &bisected] {
            assert_eq!(symbolic_head(checkout).await, None, "{checkout}");
        }

        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
        for (checkout, name) in [(&rebased, "rebased"), (&aliased, "aliased")] {
            run(checkout, &["rebase", "--continue"]).await;
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
        }
    }

    /// What a listing said can change before the locks are taken, and again before a branch's
    /// own transaction: a branch turned symbolic, one whose remote branch was fetched again
    /// and one that tracks another branch now stay, and so does one a bisect holds under an
    /// alias made meanwhile.
    #[tokio::test]
    async fn a_branch_that_changed_since_its_listing_stays() {
        for at in [FastForwardPhase::Proved, FastForwardPhase::FirstListRead] {
            branches_change_at(at).await;
        }
    }

    async fn branches_change_at(at: FastForwardPhase) {
        let f = Fixture::new("ff-relist").await;
        for name in ["aliased", "moving", "plain", "refetched", "retracked"] {
            f.behind(name).await;
        }
        // At `main`'s commit, so the old value alone doesn't tell the two apart.
        f.track("topic", &f.c[0], "topic", &f.c[2]).await;
        let (repo, c2, c3) = (f.repo.as_str(), f.c[2].as_str(), f.c[3].as_str());
        run(repo, &["update-ref", "refs/remotes/origin/other", c2]).await;
        // A bisect started on the alias records the alias's own name.
        std::fs::write(f.git_dir().join("BISECT_START"), "alias\n").unwrap();
        let steps: [&[&str]; 5] = [
            // Only for the later phase: it makes the shared transaction fail.
            &["update-ref", "refs/heads/moving", c3],
            &["symbolic-ref", "refs/heads/topic", "refs/heads/main"],
            &["update-ref", "refs/remotes/origin/refetched", c3],
            &["config", "branch.retracked.merge", "refs/heads/other"],
            &["symbolic-ref", "refs/heads/alias", "refs/heads/aliased"],
        ];
        let steps = steps.map(|args| (at, repo, args, true));
        let (steps, expected): (_, &[&str]) = match at {
            FastForwardPhase::Proved => (&steps[1..], &["moving", "plain"]),
            _ => (&steps[..], &["plain"]),
        };
        assert_eq!(go_with(&f, steps).await, moved(expected), "{at:?}");
        assert_eq!(f.tip("main").await, f.c[0]);
        let topic = run(repo, &["symbolic-ref", "refs/heads/topic"]).await;
        assert_eq!(topic.trim(), "refs/heads/main", "{at:?}");
        for name in ["aliased", "refetched", "retracked"] {
            assert_eq!(f.tip(name).await, f.c[1], "{name} {at:?}");
        }
    }

    /// A branch that turns symbolic after the shared transaction's listing, and that an
    /// approved local PR or a running update names: when another branch makes git refuse that
    /// transaction, its target stays in its own one too.
    #[tokio::test]
    async fn the_target_of_a_held_name_that_became_symbolic_stays_in_its_own_transaction() {
        let f = Fixture::new("ff-late-alias").await;
        for name in ["moving", "plain", "topic"] {
            f.behind(name).await;
        }
        let c1 = f.c[1].as_str();
        let pr = json!({ "status": "open", "head": "review", "base": "main", "approved": true, "approvedCommit": c1 });
        let approved = json!({ f.repo.as_str(): [pr] });
        let marked = f.stores.marker_root.join("gd-update-late-alias");
        for by_marker in [false, true] {
            for name in ["moving", "plain", "review"] {
                let reset = ["update-ref", "--no-deref", &local_ref(name), c1];
                run(&f.repo, &reset).await;
            }
            let marker = by_marker.then(|| UpdateMarker::create_for(&marked, "review").unwrap());
            f.stores.write_prs(match by_marker {
                true => json!({}),
                false => approved.clone(),
            });
            let steps: [&[&str]; 2] = [
                &["update-ref", "refs/heads/moving", &f.c[3]],
                &["symbolic-ref", "refs/heads/review", "refs/heads/topic"],
            ];
            let steps = steps.map(|args| {
                let at = FastForwardPhase::FirstListRead;
                (at, f.repo.as_str(), args, true)
            });
            let (report, log) = spawned(go_with(&f, &steps)).await;
            assert_eq!(report, moved(&["plain"]), "marker: {by_marker}");
            // The shared one was refused, then `plain` had its own.
            let asked = log.iter().filter(|l| *l == "update-ref -m").count();
            assert_eq!(asked, 2, "{log:?}");
            assert_eq!(f.tip("topic").await, c1, "marker: {by_marker}");
            drop(marker);
        }
    }

    /// A branch turned symbolic after every listing: the branch it now points at stays, and
    /// it becomes an ordinary branch again.
    #[tokio::test]
    async fn the_target_of_a_branch_that_just_became_symbolic_stays() {
        let f = Fixture::new("ff-late-symref").await;
        f.track("topic", &f.c[0], "topic", &f.c[2]).await;
        let args: &[&str] = &["symbolic-ref", "refs/heads/topic", "refs/heads/main"];
        let steps = [(FastForwardPhase::FirstListRead, f.repo.as_str(), args, true)];
        go_with(&f, &steps).await;
        assert_eq!(f.tip("main").await, f.c[0]);
        let symbolic = ["symbolic-ref", "-q", "refs/heads/topic"];
        assert!(!git_ok(&f.repo, &symbolic).await);
    }

    /// A stacked rebase that starts after the marker read names the free branch it will move
    /// only in its own `update-refs` file; that branch stays and the rebase moves it.
    #[tokio::test]
    async fn a_branch_of_a_stacked_rebase_that_starts_during_the_reads_stays() {
        let f = Fixture::new("ff-stacked").await;
        f.behind("free").await;
        // Below the commits the rebase replays: it records every branch on one of them.
        f.track("plain", &f.c[0], "plain", &f.c[2]).await;
        let top = child_of(&f.repo, &f.c[1], "top").await;
        run(&f.repo, &["update-ref", "refs/heads/top", &top]).await;
        let base = child_of(&f.repo, &f.c[0], "base").await;
        let wt = f.worktree("top", &["top"]).await;
        let rebase: &[&str] = &[
            "rebase",
            "-q",
            "--update-refs",
            "--exec",
            "false",
            "--onto",
            &base,
            &f.c[0],
        ];
        let steps = [(FastForwardPhase::MarkersRead, wt.as_str(), rebase, false)];
        assert_eq!(go_with(&f, &steps).await, moved(&["plain"]));
        assert_eq!(f.tip("free").await, f.c[1]);

        // Each of the two commits is followed by the command that stops it.
        assert!(!git_ok(&wt, &["rebase", "--continue"]).await);
        run(&wt, &["rebase", "--continue"]).await;
        let head = symbolic_head(&wt).await;
        assert_eq!(head.as_deref(), Some("refs/heads/top"));
        let below = run(&wt, &["rev-parse", "HEAD~1", "HEAD~2"]).await;
        assert_eq!(below, format!("{}\n{base}\n", f.tip("free").await));
    }

    /// A rebase that starts or ends anywhere among the reads leaves its branch where it is
    /// and finishes. With reftable no admin dir's `HEAD` file names the branch: when the
    /// rebase ends between the last list and the last marker read, only the first list names
    /// a branch whose rebase started after the first marker read, and only that marker read
    /// one whose rebase had stopped before the run.
    #[tokio::test]
    async fn a_branch_whose_rebase_starts_or_ends_during_the_reads_stays() {
        use FastForwardPhase::{FirstListRead, MarkersRead, SecondListRead};
        for (start, end) in [
            (Some(FirstListRead), None),
            (Some(MarkersRead), None),
            (Some(MarkersRead), Some(SecondListRead)),
            (None, Some(SecondListRead)),
        ] {
            let files = Some(Fixture::new("ff-rebase").await);
            rebase_during_the_reads(files, start, end).await;
            let reftable = Fixture::with_init("ff-rebase-reftable", "--ref-format=reftable").await;
            rebase_during_the_reads(reftable, start, end).await;
        }
    }

    /// `start` without a phase is before the run, `end` without one after it.
    async fn rebase_during_the_reads(
        fixture: Option<Fixture>,
        start: Option<FastForwardPhase>,
        end: Option<FastForwardPhase>,
    ) {
        let Some(f) = fixture else { return };
        f.behind("plain").await;
        f.behind("topic").await;
        let wt = f.base.join("topic").to_string_lossy().into_owned();
        let add: &[&str] = &["worktree", "add", "-q", &wt, "topic"];
        let rebase: &[&str] = &["rebase", "-q", "--exec", "false", "HEAD~1"];
        let finish: &[&str] = &["rebase", "--continue"];
        let mut steps = Vec::new();
        if let Some(at) = start {
            // After the list that is read before the locks, which would drop the branch.
            steps.push((FastForwardPhase::Proved, f.repo.as_str(), add, true));
            steps.push((at, wt.as_str(), rebase, false));
        } else {
            run(&f.repo, add).await;
            assert!(!git_ok(&wt, rebase).await);
        }
        steps.extend(end.map(|at| (at, wt.as_str(), finish, true)));
        let report = go_with(&f, &steps).await;
        assert_eq!(report, moved(&["plain"]), "{start:?} to {end:?}");
        if end.is_none() {
            run(&wt, finish).await;
        }
        let head = symbolic_head(&wt).await;
        assert_eq!(head.as_deref(), Some("refs/heads/topic"));
        assert_eq!(f.tip("topic").await, f.c[1]);
    }

    type SpawnHook = Arc<dyn Fn(&[&str]) + Send + Sync>;

    /// The worktree listing as [`spawned`] logs it.
    fn listing() -> String {
        crate::git::worktree::TEST_Z_LISTING_ARGV[..2].join(" ")
    }

    /// The git subcommands `run` spawned, in order.
    async fn spawned<T>(run: impl std::future::Future<Output = T>) -> (T, Vec<String>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let sink = log.clone();
        let hook: SpawnHook = Arc::new(move |args| {
            sink.lock()
                .unwrap()
                .push(args[..2.min(args.len())].join(" "))
        });
        let out = GIT_SPAWN_LOG.scope(hook, run).await;
        let log = log.lock().unwrap().clone();
        (out, log)
    }

    /// A worktree added on a branch after the markers are read keeps it, in the first
    /// transaction's reads and in one branch's own, and nothing runs between the last list
    /// and a transaction. Only the listing made before the locks computes `track`. With
    /// reftable only the last list names the branch, since the last marker read finds none in
    /// the new checkout's `HEAD` file.
    #[tokio::test]
    async fn a_branch_checked_out_after_the_markers_are_read_stays() {
        worktrees_added_during_the_reads(Some(Fixture::new("ff-late-add").await)).await;
        let reftable = Fixture::with_init("ff-late-add-reftable", "--ref-format=reftable").await;
        worktrees_added_during_the_reads(reftable).await;
    }

    async fn worktrees_added_during_the_reads(fixture: Option<Fixture>) {
        let Some(f) = fixture else { return };
        for name in ["late", "later", "moving", "plain"] {
            f.behind(name).await;
        }
        let wt = |name: &str| f.base.join(name).to_string_lossy().into_owned();
        let (late, later, repo) = (wt("late"), wt("later"), f.repo.as_str());
        // The first transaction fails on `moving`; `later` is checked out in its own reads.
        let steps: [(FastForwardPhase, &[&str]); 4] = [
            (
                FastForwardPhase::FirstListRead,
                &["update-ref", "refs/heads/moving", &f.c[3]],
            ),
            (
                FastForwardPhase::MarkersRead,
                &["worktree", "add", &late, "late"],
            ),
            // Ends the shared transaction's reads, so the next step waits for `later`'s own.
            (FastForwardPhase::SecondListRead, &["version"]),
            (
                FastForwardPhase::MarkersRead,
                &["worktree", "add", &later, "later"],
            ),
        ];
        let steps = steps.map(|(at, args)| (at, repo, args, true));
        let (report, log) = spawned(go_with(&f, &steps)).await;
        assert_eq!(report, moved(&["plain"]));
        assert_eq!(
            f.tip("moving").await,
            f.c[3],
            "the other writer's value stays"
        );
        for name in ["late", "later"] {
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
        }
        let refs: Vec<bool> = log
            .iter()
            .filter(|l| l.starts_with("for-each-ref"))
            .map(|l| l.contains("upstream:track"))
            .collect();
        // Before the locks, for the shared transaction, then for each of the three.
        assert_eq!(refs, [true, false, false, false, false], "{log:?}");
        let before_each: Vec<&str> = log
            .windows(2)
            .filter(|pair| pair[1].starts_with("update-ref"))
            .map(|pair| pair[0].as_str())
            .collect();
        // One for the three left, then `plain` alone: `moving` isn't listed as it was.
        assert_eq!(before_each, [listing().as_str(); 2], "{log:?}");
    }

    /// A lock on the main checkout's index or a linked one's stops the run, one dated in
    /// the future and one most of a day old too; one a killed git left before that doesn't.
    #[tokio::test]
    async fn a_fresh_index_lock_in_any_checkout_stops_the_run() {
        let f = Fixture::new("ff-index-lock").await;
        f.worktree("linked", &["--detach", "main"]).await;
        let linked = f.git_dir().join("worktrees").join("linked");
        for (name, admin) in [("main-lock", f.git_dir()), ("linked-lock", linked)] {
            f.behind(name).await;
            let lock = write_lock(&admin);
            let dated = |at| {
                let file = std::fs::File::options().write(true).open(&lock).unwrap();
                file.set_modified(at).unwrap();
            };
            assert_eq!(f.go().await.unwrap(), FastForwardReport::skipped());
            let now = std::time::SystemTime::now();
            let hours = |n: u64| Duration::from_secs(n * 60 * 60);
            for at in [now + hours(48), now - hours(23)] {
                dated(at);
                assert_eq!(f.go().await.unwrap(), FastForwardReport::skipped());
            }
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
            dated(now - hours(25));
            assert_eq!(f.go().await.unwrap(), moved(&[name]));
            std::fs::remove_file(&lock).unwrap();
        }
    }

    /// Both looks count: a lock that is gone again once the last list is read, and one that
    /// appears only during that list.
    #[tokio::test]
    async fn an_index_lock_on_either_side_of_the_last_list_stops_the_run() {
        let f = Fixture::new("ff-lock-looks").await;
        f.behind("plain").await;
        for (from, until) in [
            (
                FastForwardPhase::MarkersRead,
                Some(FastForwardPhase::SecondListRead),
            ),
            (FastForwardPhase::SecondListRead, None),
        ] {
            let admin = f.git_dir();
            let hook: FastForwardPhaseHook = Arc::new(move |phase| {
                if phase == from {
                    write_lock(&admin);
                } else if Some(phase) == until {
                    std::fs::remove_file(admin.join("index.lock")).unwrap();
                }
                Box::pin(async {})
            });
            let report = FAST_FORWARD_PHASE_HOOK.scope(hook, f.go()).await;
            assert_eq!(report.unwrap(), FastForwardReport::skipped(), "{from:?}");
            assert_eq!(f.tip("plain").await, f.c[1], "{from:?}");
            // Left by the run that stopped, and the next row starts without one.
            std::fs::remove_file(f.git_dir().join("index.lock")).unwrap();
        }
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// Among the one-branch transactions a lock ends the run where it is: what moved before
    /// it is reported, and nothing after it is tried.
    #[tokio::test]
    async fn an_index_lock_stops_the_one_branch_transactions() {
        let f = Fixture::new("ff-lock-fallback").await;
        for name in ["early", "moving", "plain"] {
            f.behind(name).await;
        }
        let (repo, moving, admin) = (f.repo.clone(), f.c[3].clone(), f.git_dir());
        let reads = Arc::new(Mutex::new(0));
        let hook: FastForwardPhaseHook = Arc::new(move |phase| {
            let nth = {
                let mut reads = reads.lock().unwrap();
                *reads += usize::from(phase == FastForwardPhase::FirstListRead);
                *reads
            };
            // The shared transaction's reads, then `early`'s, then `plain`'s.
            if phase == FastForwardPhase::MarkersRead && nth == 3 {
                write_lock(&admin);
            }
            let (repo, moving) = (repo.clone(), moving.clone());
            Box::pin(async move {
                if phase == FastForwardPhase::FirstListRead && nth == 1 {
                    run(&repo, &["update-ref", "refs/heads/moving", &moving]).await;
                }
            })
        });
        let (report, log) = spawned(FAST_FORWARD_PHASE_HOOK.scope(hook, f.go())).await;
        let expected = FastForwardReport {
            skipped: true,
            ..moved(&["early"])
        };
        assert_eq!(report.unwrap(), expected);
        let own = log.iter().filter(|l| *l == "update-ref -m").count();
        assert_eq!(own, 2, "{log:?}");
        assert_eq!(f.tip("plain").await, f.c[1]);
    }

    /// A terminal's `git switch` held in the middle of writing its files, when every list
    /// and `HEAD` still name the old branch: the run leaves its branch, and the switch ends
    /// on a clean checkout.
    #[tokio::test]
    async fn a_branch_a_running_switch_is_moving_to_stays() {
        let f = Fixture::new("ff-slow-switch").await;
        f.behind("plain").await;
        run(&f.repo, &["switch", "-q", "-c", "topic"]).await;
        for file in ["held", "upstream"] {
            std::fs::write(std::path::Path::new(&f.repo).join(file), "text\n").unwrap();
            run(&f.repo, &["add", file]).await;
            run(&f.repo, &["commit", "-q", "-m", file]).await;
        }
        let up = ["update-ref", "refs/remotes/origin/topic", "HEAD"];
        run(&f.repo, &up).await;
        run(&f.repo, &["reset", "-q", "--hard", "HEAD~1"]).await;
        run(&f.repo, &["switch", "-q", "main"]).await;
        f.upstream("topic", "origin", "topic");
        let info = f.git_dir().join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "held filter=held\n").unwrap();
        // The count only keeps a failed test from leaving the shell behind.
        let smudge = "touch .git/started; n=0; while [ ! -e .git/go ] && [ $n -lt 6000 ]; \
                      do n=$((n+1)); sleep 0.02; done; cat";
        run(&f.repo, &["config", "filter.held.smudge", smudge]).await;
        let tip = f.tip("topic").await;

        let repo = f.repo.clone();
        let switching =
            tokio::spawn(async move { git_ok(&repo, &["switch", "-q", "topic"]).await });
        let started = f.git_dir().join("started");
        let waiting = async {
            while !started.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(TEST_GIT_HANG_GUARD, waiting)
            .await
            .expect("the switch reached its filter");
        let report = f.go().await.unwrap();
        let head = symbolic_head(&f.repo).await;
        std::fs::write(f.git_dir().join("go"), "").unwrap();
        assert!(switching.await.unwrap());

        let status = run(&f.repo, &["status", "--porcelain"]).await;
        assert_eq!(status, "", "the switch ended on a clean checkout");
        assert_eq!(report, FastForwardReport::skipped());
        assert_eq!(head.as_deref(), Some("refs/heads/main"), "read mid-switch");
        assert_eq!(f.tip("topic").await, tip);
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// Two branches the first transaction couldn't move start none of their own once the
    /// locks have been held for the whole budget: neither after a branch's reads nor before
    /// them, when they aren't made either. A budget spent sooner starts none at all, and one
    /// spent later keeps what has moved.
    #[tokio::test]
    async fn no_transaction_starts_after_the_budget() {
        assert_eq!(FAST_FORWARD_BUDGET * 2, LOCK_WAIT_TIMEOUT);
        let f = Fixture::new("ff-budget").await;
        for name in ["moving", "plain"] {
            f.behind(name).await;
        }
        let state = AppState::default();
        state.repo_identity_cached(&f.repo).await.unwrap();
        let spent = fast_forward_behind_within(&state, &f.repo, Duration::ZERO);
        let (spent, log) = spawned(spent).await;
        assert_eq!(spent.unwrap(), moved(&[]));
        // The listing, the list and the two proofs, all before the locks; none under them.
        let verbs: Vec<_> = log.iter().map(|l| l.split(' ').next().unwrap()).collect();
        let before = ["for-each-ref", "worktree", "merge-base", "merge-base"];
        assert_eq!(verbs, before, "{log:?}");
        let during: FastForwardPhaseHook = Arc::new(|phase| {
            if phase == FastForwardPhase::SecondListRead {
                HOLD_CLOCK.with(|held| held.set(TEST_GIT_HANG_GUARD));
            }
            Box::pin(async {})
        });
        let going = FAST_FORWARD_PHASE_HOOK.scope(during, f.go());
        let spent = HOLD_CLOCK.scope(Default::default(), going).await;
        assert_eq!(spent.unwrap(), moved(&[]));
        assert_eq!(f.tip("plain").await, f.c[1]);

        for before_the_reads in [false, true] {
            run(&f.repo, &["update-ref", "refs/heads/moving", &f.c[1]]).await;
            let args: &[&str] = &["update-ref", "refs/heads/moving", &f.c[3]];
            let (step, _) = git_at(&[(FastForwardPhase::FirstListRead, &f.repo, args, true)]);
            let ends = Mutex::new(0);
            let hook: FastForwardPhaseHook = Arc::new(move |phase| {
                let mut ends = ends.lock().unwrap();
                *ends += usize::from(phase == FastForwardPhase::SecondListRead);
                // The shared transaction's reads, then a branch's own.
                if *ends == 2 {
                    HOLD_CLOCK.with(|held| held.set(TEST_GIT_HANG_GUARD));
                }
                step(phase)
            });
            let log = Arc::new(Mutex::new(Vec::new()));
            let sink = log.clone();
            let on_spawn: SpawnHook = Arc::new(move |args| {
                sink.lock().unwrap().push(args[0].to_string());
                if before_the_reads && args[0] == "update-ref" {
                    HOLD_CLOCK.with(|held| held.set(TEST_GIT_HANG_GUARD));
                }
            });
            let going = FAST_FORWARD_PHASE_HOOK.scope(hook, f.go());
            let going = GIT_SPAWN_LOG.scope(on_spawn, going);
            let report = HOLD_CLOCK.scope(Default::default(), going).await;
            assert_eq!(report.unwrap(), moved(&[]));
            let log = log.lock().unwrap().clone();
            let shared = log.iter().position(|l| l == "update-ref").unwrap();
            // `moving` isn't listed as it was, so only `plain` makes its reads; no transaction.
            let expected: &[&str] = match before_the_reads {
                true => &[],
                false => &[
                    "for-each-ref",
                    "for-each-ref",
                    "worktree",
                    "rev-parse",
                    "worktree",
                ],
            };
            assert_eq!(&log[shared + 1..], expected, "{log:?}");
            assert_eq!(f.tip("plain").await, f.c[1]);
        }

        run(&f.repo, &["update-ref", "refs/heads/moving", &f.c[1]]).await;
        f.behind("early").await;
        let args: &[&str] = &["update-ref", "refs/heads/moving", &f.c[3]];
        let steps = [(FastForwardPhase::FirstListRead, f.repo.as_str(), args, true)];
        let asked = Mutex::new(0);
        let on_spawn: SpawnHook = Arc::new(move |args| {
            let mut asked = asked.lock().unwrap();
            *asked += usize::from(args[0] == "update-ref");
            // The shared transaction, then `early`'s own.
            if *asked == 2 {
                HOLD_CLOCK.with(|held| held.set(TEST_GIT_HANG_GUARD));
            }
        });
        let going = GIT_SPAWN_LOG.scope(on_spawn, go_with(&f, &steps));
        let report = HOLD_CLOCK.scope(Default::default(), going).await;
        assert_eq!(report, moved(&["early"]));
        assert_eq!(f.tip("plain").await, f.c[1]);
    }

    /// A bare main checkout's lock keys are never cached, so each lookup asks git again; all
    /// of that comes before the first lock, and under the locks only what the budget covers.
    #[tokio::test]
    async fn uncached_lock_keys_are_looked_up_before_the_locks() {
        let f = Fixture::new("ff-uncached").await;
        f.behind("plain").await;
        run(&f.repo, &["config", "core.bare", "true"]).await;
        let state = AppState::default();
        let admin = state.worktree_admin_lock(&f.repo).await;
        // Each spawn's git verb, and whether the run held its first lock then.
        let go = |budget| {
            let log = Arc::new(Mutex::new(Vec::new()));
            let (sink, admin) = (log.clone(), admin.clone());
            let on_spawn: SpawnHook = Arc::new(move |args| {
                let held = admin.holder_label() == Some(FAST_FORWARD_HOLDER);
                sink.lock().unwrap().push((args[0].to_string(), held));
            });
            let going = fast_forward_behind_within(&state, &f.repo, budget);
            let going = GIT_SPAWN_LOG.scope(on_spawn, going);
            async move { (going.await.unwrap(), log.lock().unwrap().clone()) }
        };
        let (report, log) = go(Duration::ZERO).await;
        assert_eq!(report, moved(&[]));
        let looked_up = log.iter().filter(|(verb, _)| verb == "rev-parse").count();
        assert!(looked_up > 0, "{log:?}");
        assert!(log.iter().all(|(_, held)| !held), "{log:?}");

        let (report, log) = go(TEST_GIT_HANG_GUARD).await;
        assert_eq!(report, moved(&["plain"]));
        assert_eq!(log.last(), Some(&("update-ref".to_string(), true)));
    }

    /// Reads that never end are given up once the budget is spent: no error, nothing moved,
    /// and every lock is free at once for the commit behind them.
    #[tokio::test]
    async fn reads_longer_than_the_budget_end_the_run_and_free_its_locks() {
        let f = Fixture::new("ff-slow-reads").await;
        f.behind("plain").await;
        let state = AppState::default();
        let reached = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let is_reached = || reached.load(std::sync::atomic::Ordering::SeqCst);
        // Longer again for a machine too slow to reach the stuck read in the budget before.
        for secs in [2, 10, 30] {
            let reaches = reached.clone();
            let stuck: FastForwardPhaseHook = Arc::new(move |phase| {
                let is_stuck = phase == FastForwardPhase::FirstListRead;
                reaches.fetch_or(is_stuck, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move {
                    if is_stuck {
                        std::future::pending::<()>().await;
                    }
                })
            });
            let going = fast_forward_behind_within(&state, &f.repo, Duration::from_secs(secs));
            let going = FAST_FORWARD_PHASE_HOOK.scope(stuck, going);
            let report = tokio::time::timeout(TEST_GIT_HANG_GUARD, going).await;
            let report = report.expect("the run gave its reads up");
            assert_eq!(report.unwrap(), moved(&[]));
            if is_reached() {
                break;
            }
        }
        assert!(is_reached(), "the budget ended the stuck read");
        assert_eq!(f.tip("plain").await, f.c[1]);
        assert_locks_free(&state, &f.repo).await;
        let go = fast_forward_behind_within(&state, &f.repo, TEST_GIT_HANG_GUARD);
        assert_eq!(go.await.unwrap(), moved(&["plain"]));
    }

    /// A FIFO in a marker's place: a read of it waits, as on a share that stalls.
    #[cfg(unix)]
    struct StalledMarker(std::path::PathBuf);

    #[cfg(unix)]
    impl StalledMarker {
        fn at(path: std::path::PathBuf) -> StalledMarker {
            use std::os::unix::ffi::OsStrExt;
            let fifo = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            // SAFETY: `fifo` is a NUL-terminated path that outlives the call.
            assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o644) }, 0, "mkfifo");
            StalledMarker(path)
        }

        /// Ends the read that waits on it, if one does, and says whether one did. Moved
        /// aside first, so no later read can begin to wait.
        fn release(&self) -> bool {
            use std::os::unix::fs::OpenOptionsExt;
            let aside = self.0.with_extension("released");
            if std::fs::rename(&self.0, &aside).is_err() {
                return false;
            }
            // Without blocking, it opens only while a reader is there.
            let mut writer = std::fs::OpenOptions::new();
            writer.write(true).custom_flags(libc::O_NONBLOCK);
            let waited = writer.open(&aside).is_ok();
            std::fs::remove_file(&aside).unwrap();
            waited
        }
    }

    /// In a failed test too, or the run's thread would stay blocked.
    #[cfg(unix)]
    impl Drop for StalledMarker {
        fn drop(&mut self) {
            self.release();
        }
    }

    /// A marker file whose read stalls in the operating system: the budget still ends the
    /// run, with every lock free while that read goes on waiting. The run has a thread and a
    /// runtime of its own and the test waits on a plain channel: a read that blocks a worker
    /// can stop every timer of its runtime (measured), a tokio bound around the run included.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stalled_marker_read_ends_with_the_budget() {
        let f = Fixture::new("ff-stalled").await;
        f.behind("plain").await;
        let state = Arc::new(AppState::default());
        let mut waited = false;
        // Longer again for a machine too slow to reach the marker in the budget before.
        for secs in [2, 10, 30] {
            let marker = StalledMarker::at(f.git_dir().join("BISECT_START"));
            let (its_state, repo) = (state.clone(), f.repo.clone());
            let (done, ended) = std::sync::mpsc::channel();
            let runner = std::thread::spawn(move || {
                let mut runtime = tokio::runtime::Builder::new_current_thread();
                let runtime = runtime.enable_all().build().unwrap();
                let budget = Duration::from_secs(secs);
                let going = fast_forward_behind_within(&its_state, &repo, budget);
                let _ = done.send(runtime.block_on(going));
            });
            let report = ended.recv_timeout(TEST_GIT_HANG_GUARD);
            let report = report.expect("the budget ended the stalled read");
            assert_eq!(report.unwrap(), moved(&[]));
            assert_locks_free(&state, &f.repo).await;
            waited = marker.release();
            // Its runtime waits for the stalled read before the thread ends.
            runner.join().unwrap();
            if waited {
                break;
            }
        }
        assert!(waited, "a run reached the stalled marker");
        assert_eq!(f.tip("plain").await, f.c[1]);
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// A hook that refuses every branch transaction: git is asked, nothing moves, and that
    /// is no error; without the hook the same branches move.
    #[tokio::test]
    async fn a_refusing_hook_leaves_every_branch() {
        let f = Fixture::new("ff-refuse").await;
        f.behind("one").await;
        f.behind("two").await;
        let hook = f.hook("#!/bin/sh\n[ \"$1\" = prepared ] && exit 1\nexit 0\n");
        let (report, log) = spawned(f.go()).await;
        assert_eq!(report.unwrap(), moved(&[]));
        let asked = log.iter().filter(|l| *l == "update-ref -m").count();
        assert_eq!(asked, 3, "{log:?}");
        assert_eq!(
            (f.tip("one").await, f.tip("two").await),
            (f.c[1].clone(), f.c[1].clone())
        );
        std::fs::remove_file(hook).unwrap();
        assert_eq!(f.go().await.unwrap(), moved(&["one", "two"]));
    }

    /// A transaction that a hook holds for longer than the run's budget is left to finish:
    /// the branch moves, counts as moved, and has no lock file left on it.
    #[tokio::test]
    async fn a_transaction_slower_than_the_budget_still_completes() {
        let f = Fixture::new("ff-slow").await;
        f.behind("slow").await;
        let budget = Duration::from_secs(1);
        f.hook(
            "#!/bin/sh\n[ \"$1\" = prepared ] || exit 0\nsleep 3\n\
             : > \"$(git rev-parse --absolute-git-dir)/held\"\n",
        );
        let state = AppState::default();
        // Spent as the transaction starts, so the reads before it never spend the budget.
        let on_spawn: SpawnHook = Arc::new(move |args| {
            if args[0] == "update-ref" {
                HOLD_CLOCK.with(|held| held.set(budget));
            }
        });
        let going = fast_forward_behind_within(&state, &f.repo, budget);
        let going = GIT_SPAWN_LOG.scope(on_spawn, going);
        let report = HOLD_CLOCK.scope(Default::default(), going).await;
        assert_eq!(report.unwrap(), moved(&["slow"]));
        let held = f.git_dir().join("held");
        assert!(held.exists(), "the hook held the transaction to its end");
        assert_eq!(f.tip("slow").await, f.c[2]);
        assert!(!f.git_dir().join("refs/heads/slow.lock").exists());
    }

    /// Each lock held by someone else skips the run at once; with all of them free it moves.
    #[tokio::test]
    async fn a_lock_that_is_not_free_skips_the_run() {
        let f = Fixture::new("ff-locks").await;
        f.behind("plain").await;
        let state = AppState::default();
        let go = || fast_forward_behind_within(&state, &f.repo, TEST_GIT_HANG_GUARD);
        let skipped = FastForwardReport::skipped();
        for domain in [
            state.worktree_admin_lock(&f.repo).await,
            state.working_tree_lock(&f.repo).await,
            state.network_lock(&f.repo).await,
        ] {
            let _held = try_acquire_repo_lock(&domain, "a test").unwrap();
            assert_eq!(go().await.unwrap(), skipped);
        }
        let (holder, release) = hold_config_mutex(&f.repo).await;
        assert_eq!(go().await.unwrap(), skipped);
        let _ = release.send(());
        holder.await.unwrap();
        assert_eq!(f.tip("plain").await, f.c[1]);
        assert_eq!(go().await.unwrap(), moved(&["plain"]));
    }

    /// A branch that is behind but checked out takes no lock, so a held one isn't even
    /// noticed; with another branch behind as well, the lock is met after one list.
    #[tokio::test]
    async fn only_checked_out_branches_behind_take_no_lock() {
        let f = Fixture::new("ff-early-list").await;
        f.track("main", &f.c[0], "main", &f.c[2]).await;
        let state = AppState::default();
        let go = || fast_forward_behind_within(&state, &f.repo, TEST_GIT_HANG_GUARD);
        let domain = state.worktree_admin_lock(&f.repo).await;
        let _held = try_acquire_repo_lock(&domain, "a test").unwrap();
        assert_eq!(go().await.unwrap(), moved(&[]));

        f.behind("plain").await;
        let (report, log) = spawned(go()).await;
        assert_eq!(report.unwrap(), FastForwardReport::skipped());
        let lists = log.iter().filter(|l| **l == listing()).count();
        assert_eq!(lists, 1, "{log:?}");
    }

    /// With reftable an admin dir's `HEAD` file names no branch, so a worktree git doesn't
    /// list, its `gitdir` file gone or empty, fails the run instead of losing its branch.
    #[tokio::test]
    async fn an_unlisted_reftable_worktree_fails_the_run() {
        let Some(f) = Fixture::with_init("ff-unlisted", "--ref-format=reftable").await else {
            return;
        };
        f.behind("unlisted").await;
        let wt = f.worktree("unlisted", &["unlisted"]).await;
        f.behind("plain").await;
        let gitdir = f.git_dir().join("worktrees/unlisted/gitdir");
        let good = std::fs::read(&gitdir).unwrap();
        for gone in [true, false] {
            if gone {
                std::fs::remove_file(&gitdir).unwrap();
            } else {
                std::fs::write(&gitdir, "").unwrap();
            }
            let head = symbolic_head(&wt).await;
            assert_eq!(head.as_deref(), Some("refs/heads/unlisted"));
            let err = f.go().await.unwrap_err().to_string();
            assert!(err.contains("which branch the worktree at"), "{err}");
        }
        std::fs::write(&gitdir, good).unwrap();
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// The branch a bare main's own `HEAD` names moves like any other, unless an index
    /// there says the repository is used with a working tree after all.
    #[tokio::test]
    async fn a_bare_mains_own_branch_moves() {
        let f = Fixture::new("ff-bare").await;
        f.track("main", &f.c[0], "main", &f.c[2]).await;
        f.behind("plain").await;
        let wt = f.worktree("linked", &["--detach", "main"]).await;
        run(&f.repo, &["config", "core.bare", "true"]).await;
        assert!(list_worktree_records(&wt).await.unwrap()[0].bare);
        assert_eq!(go_in(&wt).await.unwrap(), moved(&["plain"]));
        std::fs::remove_file(f.git_dir().join("index")).unwrap();
        assert_eq!(go_in(&wt).await.unwrap(), moved(&["main"]));
    }

    /// A marker, a checkout's HEAD and a journal that can't be read each fail the run with
    /// nothing moved; once all three read, the branch moves.
    #[tokio::test]
    async fn an_unreadable_record_fails_the_run() {
        let f = Fixture::new("ff-unreadable").await;
        f.behind("plain").await;
        f.worktree("other", &["--detach", "main"]).await;
        let marker = f.git_dir().join("worktrees/other/BISECT_START");
        std::fs::create_dir(&marker).unwrap();
        assert!(f.go().await.is_err(), "a marker");
        std::fs::remove_dir(&marker).unwrap();

        let head = f.git_dir().join("worktrees/other/HEAD");
        let good = std::fs::read(&head).unwrap();
        std::fs::write(&head, "junk\n").unwrap();
        let err = f.go().await.unwrap_err().to_string();
        assert!(err.contains("which branch the worktree at"), "{err}");
        std::fs::write(&head, good).unwrap();

        let journal = crate::oplog::store_path(&f.repo).unwrap();
        std::fs::write(&journal, "{").unwrap();
        assert!(f.go().await.is_err(), "the journal");
        std::fs::remove_file(&journal).unwrap();

        assert_eq!(f.tip("plain").await, f.c[1]);
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
    }

    /// Each unfinished journal entry holds the branch at its start tip, whichever field or
    /// repository key records it and from whichever checkout the run starts; a finished
    /// entry holds nothing.
    #[tokio::test]
    async fn a_branch_an_unfinished_operation_started_from_stays() {
        let f = Fixture::new("ff-journal").await;
        let linked = f.worktree("linked", &["--detach", "main"]).await;
        let rows = ["done", "original", "paused", "pending", "removed"];
        for name in rows {
            let old = child_of(&f.repo, &f.c[0], name).await;
            let new = child_of(&f.repo, &old, "next").await;
            f.track(name, &old, name, &new).await;
            let (sha, tip) = match name {
                "original" => (old.as_str(), None),
                _ => (f.c[3].as_str(), Some(old.as_str())),
            };
            let started = if name == "removed" { &linked } else { &f.repo };
            let id = crate::oplog::begin(started, "merge_local_pr", name, None, sha, tip).await;
            assert!(id.is_some());
            match name {
                "paused" => crate::oplog::pause(started, &id).await,
                "done" => crate::oplog::finish(started, &id, None).await,
                _ => {}
            }
        }
        // The app keeps one journal for every checkout, so a removed one's entries stay in
        // it under a key no listed checkout has.
        let of = |checkout: &str| crate::oplog::store_path(checkout).unwrap();
        let read = |path| -> serde_json::Value {
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
        };
        let mut journal = read(of(&f.repo));
        journal["C:/removed/checkout"] = read(of(&linked))[&linked].take();
        std::fs::write(of(&f.repo), journal.to_string()).unwrap();
        std::fs::remove_file(of(&linked)).unwrap();

        for (n, checkout) in [&f.repo, &linked].into_iter().enumerate() {
            let plain = format!("plain-{n}");
            f.behind(&plain).await;
            let expected = [vec!["done"], Vec::new()][n]
                .iter()
                .copied()
                .chain([plain.as_str()])
                .collect::<Vec<_>>();
            assert_eq!(go_in(checkout).await.unwrap(), moved(&expected));
        }
    }

    /// A local PR approved at the commit its branch is on holds that head, through a symbolic
    /// branch too, and a paused one its head and base, filed under the repository's identity,
    /// an old checkout path or the path the run was given. A paused merge holds them in a
    /// closed one too; otherwise one that is closed or merged holds nothing, as does one
    /// neither approved nor paused, one approved at another commit or at none, or another
    /// repository's. An unmerged one that held nothing loses its approval with the move.
    #[tokio::test]
    async fn a_branch_a_local_pr_depends_on_stays() {
        let f = Fixture::new("ff-local-prs").await;
        f.worktree("linked", &["--detach", "main"]).await;
        // As git lists it: resolved, where the temp folder is a link or an 8.3 short name.
        let linked = list_worktree_records(&f.repo).await.unwrap()[1]
            .path
            .clone();
        // git lists the checkout, never a folder inside it.
        let inside = std::path::Path::new(&f.repo).join("inside");
        std::fs::create_dir(&inside).unwrap();
        let inside = inside.to_string_lossy().into_owned();
        let held = [
            "approved",
            "cased",
            "closed-base",
            "closed-head",
            "from-inside",
            "from-linked",
            "merge-base",
            "merge-head",
            "target",
            "update-base",
            "update-head",
        ];
        let free = [
            "approved-base",
            "closed",
            "foreign",
            "merged",
            "outdated",
            "unapproved",
            "unnamed",
        ];
        for name in held.iter().chain(&free) {
            f.behind(name).await;
        }
        let alias = ["symbolic-ref", "refs/heads/alias", "refs/heads/target"];
        run(&f.repo, &alias).await;
        let identity = crate::git::repo::repo_identity(&f.repo).await.unwrap();
        let none = json!({ "approved": false });
        let unnamed = json!({ "approved": true });
        let outdated = json!({ "approved": true, "approvedCommit": f.c[0] });
        let here = json!({ "approved": true, "approvedCommit": f.c[1] });
        let pr = |status: &str, head: &str, base: &str, approval: &serde_json::Value| {
            let mut pr = approval.clone();
            for (field, value) in [("status", status), ("head", head), ("base", base)] {
                pr[field] = json!(value);
            }
            pr
        };
        let paused = |field: &str, status: &str, head: &str, base: &str| {
            let mut pr = pr(status, head, base, &none);
            pr[field] = json!({ "head": head, "base": base });
            pr
        };
        let store = |approval: &serde_json::Value| {
            json!({
                identity.as_str(): [
                    pr("open", "approved", "approved-base", approval),
                    pr("open", "outdated", "main", &outdated),
                    pr("open", "unnamed", "main", &unnamed),
                    pr("open", "CASED", "main", &here),
                    pr("open", "alias", "main", &here),
                    pr("open", "unapproved", "main", &none),
                    pr("closed", "closed", "closed", &here),
                    pr("merged", "merged", "merged", &here),
                    paused("pendingMerge", "open", "merge-head", "merge-base"),
                    paused("pendingMerge", "closed", "closed-head", "closed-base"),
                    paused("pendingUpdate", "open", "update-head", "update-base"),
                    paused("pendingUpdate", "closed", "closed", "closed"),
                ],
                linked.as_str(): [pr("open", "from-linked", "main", &here)],
                inside.as_str(): [pr("open", "from-inside", "main", &here)],
                "C:/another/.git": [pr("open", "foreign", "main", &here)],
            })
        };
        f.stores.write_prs(store(&here));
        assert_eq!(go_in(&inside).await.unwrap(), cleared(&free));
        let mut after = store(&here);
        for (row, head, status) in [
            (1, "outdated", "open"),
            (2, "unnamed", "open"),
            (6, "closed", "closed"),
        ] {
            let base = if head == "closed" { "closed" } else { "main" };
            after[identity.as_str()][row] = pr(status, head, base, &none);
        }
        assert_eq!(f.stores.read_prs(), after);
        for name in held {
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
        }
        f.stores.write_prs(store(&none));
        assert_eq!(go_in(&inside).await.unwrap(), moved(&["approved"]));
        f.stores.write_prs(json!({ identity.as_str(): "junk" }));
        let err = f.go().await.unwrap_err().to_string();
        assert!(err.contains("local-prs store"), "{err}");
    }

    /// An approval written after the held names were read holds nothing, so the branch moves
    /// and the approval, given to the older commit, goes: after the shared transaction, and
    /// after a branch's own once git has refused that one.
    #[tokio::test]
    async fn an_approval_written_during_the_reads_goes_with_the_move() {
        let f = Fixture::new("ff-late-approval").await;
        for name in ["moving", "plain"] {
            f.behind(name).await;
        }
        let pr = |approved: bool| {
            let mut pr =
                json!({ "status": "open", "head": "plain", "base": "main", "approved": approved });
            if approved {
                pr["approvedCommit"] = json!(f.c[1]);
            }
            json!({ f.repo.as_str(): [pr] })
        };
        for refused in [false, true] {
            for name in ["moving", "plain"] {
                run(&f.repo, &["update-ref", &local_ref(name), &f.c[1]]).await;
            }
            f.stores.write_prs(pr(false));
            let args: &[&str] = &["update-ref", "refs/heads/moving", &f.c[3]];
            let steps = [(FastForwardPhase::FirstListRead, f.repo.as_str(), args, true)];
            let (step, left) = git_at(&steps[..usize::from(refused)]);
            let (path, approved) = (f.stores.prs.clone(), pr(true).to_string());
            // The reads of the transaction that moves `plain`: with one refused, the second.
            let reads_before = Mutex::new(usize::from(refused));
            let hook: FastForwardPhaseHook = Arc::new(move |phase| {
                if phase == FastForwardPhase::FirstListRead {
                    let mut before = reads_before.lock().unwrap();
                    match *before {
                        0 => std::fs::write(&path, &approved).unwrap(),
                        _ => *before -= 1,
                    }
                }
                step(phase)
            });
            let report = FAST_FORWARD_PHASE_HOOK.scope(hook, f.go()).await.unwrap();
            assert!(left.lock().unwrap().is_empty(), "every step ran");
            let expected: &[&str] = match refused {
                true => &["plain"],
                false => &["moving", "plain"],
            };
            assert_eq!(report, cleared(expected), "refused: {refused}");
            assert_eq!(f.stores.read_prs(), pr(false), "refused: {refused}");
        }
    }

    /// A move clears the approval of each closed local PR on the branch and nothing else of
    /// it, whichever of the repository's keys files it, in whatever letter case it names the
    /// branch, and through a symbolic branch. A merged one, another repository's, and one on
    /// a branch that is checked out or that git refused to move keep theirs, and with
    /// nothing to clear the store isn't written.
    #[tokio::test]
    async fn a_move_clears_the_approvals_of_the_closed_local_prs_on_it() {
        let f = Fixture::new("ff-clear-approvals").await;
        f.track("main", &f.c[0], "main", &f.c[2]).await;
        let free = ["cased", "closed", "from-path", "merged", "target"];
        for name in free {
            f.behind(name).await;
        }
        let alias = ["symbolic-ref", "refs/heads/alias", "refs/heads/target"];
        run(&f.repo, &alias).await;
        let identity = crate::git::repo::repo_identity(&f.repo).await.unwrap();
        let pr = |status: &str, head: &str, approved: bool| {
            let mut pr = json!({ "status": status, "head": head, "base": "b", "approved": approved, "closedAt": "2026-01-01T00:00:00.000Z", "comments": [{ "id": "c", "body": "text" }], "later": { "kept": [1] } });
            if approved {
                pr["approvedCommit"] = json!(f.c[1]);
            }
            pr
        };
        let store = |approved: bool| {
            json!({
                identity.as_str(): [
                    pr("closed", "closed", approved),
                    pr("closed", "CASED", approved),
                    pr("closed", "alias", approved),
                    pr("merged", "merged", true),
                    pr("closed", "main", true),
                ],
                f.repo.as_str(): [pr("closed", "from-path", approved)],
                "C:/another/.git": [pr("closed", "closed", true)],
            })
        };
        f.stores.write_prs(store(true));
        // So that any write shows, on a disk with coarse times too.
        let long_ago = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        let stamp = || {
            let file = std::fs::File::options()
                .write(true)
                .open(&f.stores.prs)
                .unwrap();
            file.set_modified(long_ago).unwrap();
        };
        let on_disk = || {
            let at = std::fs::metadata(&f.stores.prs).unwrap().modified();
            (std::fs::read(&f.stores.prs).unwrap(), at.unwrap())
        };
        stamp();
        let before = on_disk();
        let hook = f.hook("#!/bin/sh\n[ \"$1\" = prepared ] && exit 1\nexit 0\n");
        assert_eq!(f.go().await.unwrap(), moved(&[]));
        assert!(on_disk() == before, "nothing moved, nothing written");
        std::fs::remove_file(hook).unwrap();

        assert_eq!(f.go().await.unwrap(), cleared(&free));
        assert_eq!(f.stores.read_prs(), store(false));

        stamp();
        let before = on_disk();
        for name in free {
            run(&f.repo, &["update-ref", &local_ref(name), &f.c[1]]).await;
        }
        assert_eq!(f.go().await.unwrap(), moved(&free));
        assert!(on_disk() == before, "nothing to clear, nothing written");
    }

    /// A local PR store that can't be read again after the move, or on Windows can't be
    /// replaced, leaves the move counted and says that no approval was cleared.
    #[tokio::test]
    async fn a_store_that_cannot_be_written_leaves_the_move_counted() {
        let f = Fixture::new("ff-store-stuck").await;
        f.behind("plain").await;
        let closed =
            json!({ f.repo.as_str(): [{ "status": "closed", "head": "plain", "approved": true }] });
        f.stores.write_prs(closed.clone());
        let path = f.stores.prs.clone();
        let breaks: FastForwardPhaseHook = Arc::new(move |phase| {
            if phase == FastForwardPhase::SecondListRead {
                std::fs::write(&path, "{").unwrap();
            }
            Box::pin(async {})
        });
        let report = FAST_FORWARD_PHASE_HOOK.scope(breaks, f.go()).await;
        assert_eq!(report.unwrap(), moved(&["plain"]));
        assert_eq!(f.tip("plain").await, f.c[2]);
        assert_eq!(std::fs::read(&f.stores.prs).unwrap(), b"{");

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            run(&f.repo, &["update-ref", "refs/heads/plain", &f.c[1]]).await;
            f.stores.write_prs(closed.clone());
            // Others may read it, and neither write nor replace it.
            const FILE_SHARE_READ: u32 = 1;
            let mut open = std::fs::File::options();
            open.read(true).share_mode(FILE_SHARE_READ);
            let _open = open.open(&f.stores.prs).unwrap();
            assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
            assert_eq!(f.tip("plain").await, f.c[2]);
            assert_eq!(f.stores.read_prs(), closed);
        }
    }

    /// A folder the app knew as one repository and that is another's checkout now moves
    /// nothing, since the locks held for it are the first one's; a restarted app moves it.
    #[tokio::test]
    async fn a_folder_reused_for_another_repository_moves_nothing() {
        let f = Fixture::new("ff-reused").await;
        f.behind("plain").await;
        let folder = f.base.join("reused").to_string_lossy().into_owned();
        run(&f.repo, &["init", "-q", &folder]).await;
        let state = AppState::default();
        let before = state.repo_identity_cached(&folder).await.unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
        f.worktree("reused", &["--detach", "main"]).await;
        let identity = crate::git::repo::repo_identity(&folder).await.unwrap();
        assert_ne!(before, identity);
        let report = fast_forward_behind_within(&state, &folder, TEST_GIT_HANG_GUARD).await;
        assert_eq!(report.unwrap(), FastForwardReport::skipped());
        assert_eq!(f.tip("plain").await, f.c[1]);
        assert_eq!(go_in(&folder).await.unwrap(), moved(&["plain"]));
    }

    #[tokio::test]
    async fn a_branch_with_a_live_update_marker_stays() {
        let f = Fixture::new("ff-marker").await;
        f.behind("ff-behind-under-update").await;
        f.behind("plain").await;
        let at = f.stores.marker_root.join("gd-update-ff-behind");
        let held = UpdateMarker::create_for(&at, "ff-behind-under-update").unwrap();
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
        drop(held);
        assert_eq!(f.go().await.unwrap(), moved(&["ff-behind-under-update"]));
    }

    /// Neither a replace ref nor a graft file that joins two unrelated histories counts:
    /// git reports both branches as only behind, and both stay.
    #[tokio::test]
    async fn a_branch_only_a_local_graft_joins_to_its_upstream_stays() {
        let f = Fixture::new("ff-graft").await;
        f.behind("plain").await;
        for name in ["replaced", "grafted"] {
            let tree = format!("{}^{{tree}}", f.c[0]);
            let lone = run(&f.repo, &["commit-tree", &tree, "-m", name]).await;
            let up = child_of(&f.repo, &f.c[0], name).await;
            f.track(name, lone.trim(), name, &up).await;
        }
        let tip = |name: &str| format!("refs/remotes/origin/{name}");
        run(
            &f.repo,
            &[
                "replace",
                "--graft",
                &tip("replaced"),
                "refs/heads/replaced",
            ],
        )
        .await;
        let only_behind = |name: &str| {
            let full_ref = local_ref(name);
            let repo = f.repo.clone();
            async move {
                let args = ["for-each-ref", "--format=%(upstream:track)", &full_ref];
                run(&repo, &args).await.trim() == "[behind 1]"
            }
        };
        assert!(only_behind("replaced").await);
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));

        f.behind("plain-2").await;
        let up = full_ref_tip(&f.repo, &tip("grafted")).await.unwrap();
        let info = f.git_dir().join("info");
        std::fs::create_dir_all(&info).unwrap();
        let graft = format!("{up} {}\n", f.tip("grafted").await);
        std::fs::write(info.join("grafts"), graft).unwrap();
        assert!(only_behind("grafted").await);
        assert_eq!(f.go().await.unwrap(), moved(&["plain-2"]));
    }

    /// In a shallow clone whose upstream moved past the boundary the two histories don't
    /// meet, so the branch stays; one whose commits are all there moves.
    #[tokio::test]
    async fn a_shallow_clones_branch_past_the_boundary_stays() {
        let (dir, base, origin) = keep_local_repo("ff-shallow").await;
        let commit = ["commit", "-q", "--allow-empty", "-m", "more"];
        run(&origin, &["branch", "cut"]).await;
        let url = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, origin);
        let clone = base.join("clone").to_string_lossy().into_owned();
        let args = [
            "clone",
            "-q",
            "--depth",
            "1",
            "--no-single-branch",
            &url,
            &clone,
        ];
        run(&origin, &args).await;
        run(&origin, &["switch", "-q", "cut"]).await;
        run(&origin, &commit).await;
        run(&origin, &commit).await;
        run(&clone, &["branch", "-q", "cut", "origin/cut"]).await;
        run(&clone, &["fetch", "-q", "--depth", "1"]).await;
        let up = full_ref_tip(&clone, "refs/remotes/origin/cut")
            .await
            .unwrap();
        let cut = local_tip(&clone, "cut").await;
        assert_ne!(cut, up);
        run(&clone, &["config", "user.email", "t@t.local"]).await;
        run(&clone, &["config", "user.name", "T"]).await;

        let stores = Stores::beside(&clone);
        let next = child_of(&clone, &cut, "next").await;
        run(&clone, &["update-ref", "refs/heads/plain", &cut]).await;
        run(&clone, &["update-ref", "refs/remotes/origin/plain", &next]).await;
        append_config(
            &clone,
            "[branch \"plain\"]\n\tremote = origin\n\tmerge = refs/heads/plain\n",
        );
        assert_eq!(go_in(&clone).await.unwrap(), moved(&["plain"]));
        assert_eq!(local_tip(&clone, "cut").await, cut);
        drop((stores, dir));
    }

    #[tokio::test]
    async fn a_sha256_repositorys_branch_moves() {
        let Some(f) = Fixture::with_init("ff-sha256", "--object-format=sha256").await else {
            return;
        };
        f.behind("plain").await;
        assert_eq!(f.c[2].len(), 64);
        assert_eq!(f.go().await.unwrap(), moved(&["plain"]));
        assert_eq!(f.tip("plain").await, f.c[2]);
    }
}
