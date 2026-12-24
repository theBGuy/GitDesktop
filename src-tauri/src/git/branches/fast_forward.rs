use std::collections::HashMap;
use std::time::{Duration, Instant};

use super::*;
use crate::forge::futures_join_all;
use crate::forge::pr_content::is_full_sha;
use crate::git::runner::{run_git_raw_input_bytes, try_with_config_write_lock};
use crate::git::update_marker::{refuse_if_branch_updating_in, roots_for_cached};
use crate::git::worktree::{list_worktree_records, WorktreeRecord};

/// The label of both domain holds, so a waiter behind either reads one name.
const FAST_FORWARD_HOLDER: &str = "a branch fast-forward";

/// Every moved ref's reflog message: `update-ref` takes one per transaction, so it can't
/// name each branch's upstream.
const FAST_FORWARD_MESSAGE: &str = "GitDesktop: fast-forward to upstream after a fetch or pull";

/// How long after taking the locks another transaction may still start: half of
/// [`LOCK_WAIT_TIMEOUT`], for the commit queued behind them. It never bounds a running one,
/// since a killed `update-ref` leaves `refs/heads/<branch>.lock`, which fails every later
/// write to that branch.
const FAST_FORWARD_BUDGET: Duration = Duration::from_secs(5);

/// How many ancestry proofs run at once: one per branch in turn would hold the fetch or
/// pull this follows for the sum of them.
const PROOFS_AT_ONCE: usize = 8;

/// Moves every local branch that is only behind the remote branch of its own name that it
/// tracks, and in use nowhere, up to it; the count is how many moved.
#[tauri::command]
pub async fn git_fast_forward_behind(
    state: State<'_, AppState>,
    repo_path: String,
) -> AppResult<u32> {
    let report = fast_forward_behind(&state, &repo_path).await?;
    Ok(report.moved.len() as u32)
}

/// What [`fast_forward_behind`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct FastForwardReport {
    /// The names of the branches that moved, in ref order.
    pub(crate) moved: Vec<String>,
    /// Another operation held a lock, git's own on an index included, so whatever hadn't
    /// moved by then was left.
    pub(crate) skipped: bool,
}

impl FastForwardReport {
    fn skipped() -> Self {
        FastForwardReport {
            skipped: true,
            ..Default::default()
        }
    }
}

/// Fast-forwards the branches that are only behind, writing refs and reflogs alone: no
/// working tree, no index. Nobody watches it, so a branch whose state can't be read stays,
/// and a repository-wide read that fails is the `Err`. A busy lock skips the run, since the
/// next fetch tries again.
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
    let out = run_git(Some(repo_path), &LISTING_ARGV, DEFAULT_TIMEOUT).await?;
    let Listed {
        mut behind,
        aliases,
    } = behind_branches(&out.stdout_lossy())?;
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

    // ADMIN keeps a worktree add and the PR checkout switches out, WORKING-TREE this
    // checkout's own operations, the config-write mutex the app's other switches for their
    // HEAD move. Every spawn under them is lock-free.
    let admin = state.worktree_admin_lock(repo_path).await;
    let Some(_admin) = try_acquire_repo_lock(&admin, FAST_FORWARD_HOLDER) else {
        return Ok(FastForwardReport::skipped());
    };
    let hold = Hold {
        since: Instant::now(),
        budget,
    };
    let domain = state.working_tree_lock(repo_path).await;
    let Some(_tree) = try_acquire_repo_lock(&domain, FAST_FORWARD_HOLDER) else {
        return Ok(FastForwardReport::skipped());
    };
    try_with_config_write_lock(repo_path, || {
        move_free_branches(state, repo_path, behind, &aliases, &hold)
    })
    .await
    .unwrap_or_else(|| Ok(FastForwardReport::skipped()))
}

/// When the locks were taken, and how long after it a transaction may still start.
struct Hold {
    since: Instant,
    budget: Duration,
}

impl Hold {
    fn is_spent(&self) -> bool {
        let held = self.since.elapsed();
        #[cfg(test)]
        let held = held
            + HOLD_CLOCK_AHEAD
                .try_with(|ahead| ahead.get())
                .unwrap_or_default();
        held >= self.budget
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

/// A local branch git reports as only behind, with the two commits its move is pinned to.
#[derive(Debug, Clone, PartialEq, Eq)]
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

/// The branches in [`LISTING_ARGV`]'s output that may move, each still to be proved. A line
/// of any other shape is the `Err`.
///
/// `%(upstream:track)` only narrows: git computed it against the upstream's value at that
/// moment, not against the id listed beside it.
fn behind_branches(listing: &str) -> AppResult<Listed> {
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
    let mut behind = Vec::new();
    for &(full_ref, name, old, upstream, remoteref, track, symref) in &locals {
        let Some(&new) = remotes.get(upstream) else {
            continue;
        };
        // A branch made to mark a place, as `git branch before-x origin/main` does, tracks a
        // branch of another name and must stay there. The name on the remote decides: a
        // remote's own name may hold a slash, and a fetch refspec can rename the tracking ref.
        let same_name = remoteref == full_ref;
        // U+FFFD is a byte of the name that didn't decode, so the name isn't git's. A twin
        // may share this one's file, where a write to either moves both.
        let may_move = same_name
            && symref.is_empty()
            && is_only_behind(track)
            && validate_branch_name(name).is_ok()
            && !name.contains(char::REPLACEMENT_CHARACTER)
            && !is_session_branch_name(name)
            && is_full_sha(old)
            && is_full_sha(new)
            && old != new
            && !locals
                .iter()
                .any(|(_, other, ..)| *other != name && eq_ignoring_case(other, name));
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

/// Moves those of `behind` nothing is using, in one transaction, and one per branch only
/// when git refuses that one, so a branch that can't move doesn't hold back the rest. The
/// caller holds the locks. An `Err` means no move was reported by git.
async fn move_free_branches(
    state: &AppState,
    repo_path: &str,
    mut behind: Vec<BehindBranch>,
    aliases: &[(String, String)],
    hold: &Hold,
) -> AppResult<FastForwardReport> {
    let roots = roots_for_cached(state, repo_path).await?;
    let first = list_worktree_records(repo_path).await?;
    // A paused merge or update of a local PR sits in a detached worktree and moves its
    // branch later, pinned to the tip it started from: neither list nor marker names it.
    let checkouts = first.iter().map(|record| record.path.clone()).collect();
    let start_tips = crate::oplog::unfinished_start_tips(checkouts).await?;
    behind.retain(|branch| {
        !start_tips.contains(&branch.old)
            && refuse_if_branch_updating_in(&roots, branch.name()).is_ok()
    });
    let Some(used) = names_in_use(repo_path, first).await? else {
        return Ok(FastForwardReport::skipped());
    };
    behind.retain(|branch| !is_in_use(branch.name(), &used, aliases));

    let mut report = FastForwardReport::default();
    if behind.is_empty() || hold.is_spent() {
        return Ok(report);
    }
    if fast_forward_refs(repo_path, &behind).await? {
        report.moved = behind.iter().map(|b| b.name().to_string()).collect();
        return Ok(report);
    }
    for branch in &behind {
        match move_one_branch(repo_path, branch, aliases, hold).await {
            Ok(OneMove::Moved) => report.moved.push(branch.name().to_string()),
            Ok(OneMove::Stayed) => {}
            Ok(OneMove::OutOfTime) => break,
            Ok(OneMove::IndexLocked) => {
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

enum OneMove {
    Moved,
    Stayed,
    OutOfTime,
    IndexLocked,
}

/// One branch's own transaction, behind its own fresh reads.
async fn move_one_branch(
    repo_path: &str,
    branch: &BehindBranch,
    aliases: &[(String, String)],
    hold: &Hold,
) -> AppResult<OneMove> {
    let first = list_worktree_records(repo_path).await?;
    let Some(used) = names_in_use(repo_path, first).await? else {
        return Ok(OneMove::IndexLocked);
    };
    if hold.is_spent() {
        return Ok(OneMove::OutOfTime);
    }
    if is_in_use(branch.name(), &used, aliases) {
        return Ok(OneMove::Stayed);
    }
    let moved = fast_forward_refs(repo_path, std::slice::from_ref(branch)).await?;
    Ok(if moved {
        OneMove::Moved
    } else {
        OneMove::Stayed
    })
}

/// Every branch name a checkout or an unfinished operation holds: the caller's worktree
/// list, the marker files, then the list again, since a rebase passes from listed to
/// recorded to listed. `None` while git holds an `index.lock`: a switch reads its branch,
/// rewrites the files under that lock and names the branch in `HEAD` last. A terminal's
/// switch still slips through, the upstream's changes then showing as staged, when it takes
/// the lock after the second look, runs whole between the looks, or is kept by a hook or a
/// long history walk between its lock and `HEAD`.
async fn names_in_use(
    repo_path: &str,
    first: Vec<WorktreeRecord>,
) -> AppResult<Option<Vec<String>>> {
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::FirstListRead).await;
    let dirs = read_git_dirs(repo_path).await?;
    let main_is_bare = first.first().is_some_and(|main| main.bare);
    let mut names = operation_branch_names(&dirs, main_is_bare)?;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::MarkersRead).await;
    // For a switch that is done with its files and writes `HEAD` while the list starts.
    if is_an_index_locked(&dirs)? {
        return Ok(None);
    }
    let second = list_worktree_records(repo_path).await?;
    #[cfg(test)]
    fast_forward_phase(FastForwardPhase::SecondListRead).await;
    // For a switch that began during the list.
    if is_an_index_locked(&dirs)? {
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

/// Moves every one of `branches` in one transaction, each pinned to the commit it was read
/// at; `false` when git refused, with none moved. A runner failure, a timeout included, is
/// the `Err`. `-z`, since the names come from git and never pass an argv check.
async fn fast_forward_refs(repo_path: &str, branches: &[BehindBranch]) -> AppResult<bool> {
    let mut input = String::from("start\0");
    for BehindBranch { full_ref, old, new } in branches {
        input.push_str(&format!("update {full_ref}\0{new}\0{old}\0"));
    }
    input.push_str("prepare\0commit\0");
    let args = ["update-ref", "-m", FAST_FORWARD_MESSAGE, "--stdin", "-z"];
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
    /// Added to the time the locks have been held, so a test spends the budget at a chosen
    /// point, however slow the machine.
    static HOLD_CLOCK_AHEAD: std::cell::Cell<Duration>;
}

#[cfg(test)]
async fn fast_forward_phase(phase: FastForwardPhase) {
    if let Ok(wait) = FAST_FORWARD_PHASE_HOOK.try_with(|hook| hook(phase)) {
        wait.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::branches::tests::{
        append_config, case_twin_listed, full_ref_tip, git_ok, hold_config_mutex,
        holder_marker_root, keep_local_repo, local_tip, run, symbolic_head, temp_base,
    };
    use crate::git::runner::{GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};
    use crate::git::update_marker::{TestRootOverride, UpdateMarker};
    use std::sync::{Arc, Mutex, MutexGuard};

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
            + &remote(up, B, "");
        for (what, stay) in stays {
            let plain = local("plain", A, up, behind, "");
            let listed = behind_branches(&(plain + &stay + &remotes)).unwrap();
            assert_eq!(names(&listed), ["plain"], "{what}");
        }
        for (name, upstream) in [
            ("feat/x", "refs/remotes/origin/feat/x"),
            ("x", slashed),
            ("x", "refs/remotes/origin/renamed-x"),
        ] {
            let listing = on(name, upstream, &local_ref(name)) + &remote(upstream, B, "");
            let listed = behind_branches(&listing).unwrap();
            assert_eq!(names(&listed), [name], "{upstream}");
        }

        let (old, new) = ("a".repeat(64), "b".repeat(64));
        let listing = local("wide", &old, up, "[behind 13]", "") + &remote(up, &new, "");
        assert_eq!(
            behind_branches(&listing).unwrap().behind,
            [BehindBranch {
                full_ref: "refs/heads/wide".to_string(),
                old,
                new
            }]
        );
    }

    #[test]
    fn a_listing_of_another_shape_is_an_error() {
        let nothing = behind_branches("").unwrap();
        assert_eq!((nothing.behind.len(), nothing.aliases.len()), (0, 0));
        let good = row("refs/heads/x", A, ("", ""), "", "");
        assert!(behind_branches(&good).is_ok());
        for bad in [
            format!("{good}\n"),
            format!("{good}refs/heads/y\0{A}\0\0\0\n"),
            format!("{good}refs/heads/y\0{A}\0\0\0\0\0\n"),
        ] {
            assert!(behind_branches(&bad).is_err(), "{bad:?}");
        }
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

    /// A repository on `main` at `c[0]`, the first of four commits in a row, whose `origin`
    /// is only a name: each test writes the tracking refs a fetch would.
    struct Fixture {
        base: std::path::PathBuf,
        repo: String,
        c: Vec<String>,
        marker_root: std::path::PathBuf,
        // In this order: the override goes before the lock that serializes it.
        _installed: TestRootOverride,
        _serialized: MutexGuard<'static, ()>,
        _dir: tempfile::TempDir,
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
            let (serialized, installed, marker_root) = holder_marker_root(&repo);
            Fixture {
                base,
                repo,
                c,
                marker_root,
                _installed: installed,
                _serialized: serialized,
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

    fn write_lock(admin: &std::path::Path) -> std::path::PathBuf {
        let lock = admin.join("index.lock");
        std::fs::write(&lock, "").unwrap();
        lock
    }

    fn moved(names: &[&str]) -> FastForwardReport {
        FastForwardReport {
            moved: names.iter().map(|name| name.to_string()).collect(),
            skipped: false,
        }
    }

    async fn child_of(repo: &str, parent: &str, message: &str) -> String {
        let tree = format!("{parent}^{{tree}}");
        let made = run(repo, &["commit-tree", &tree, "-p", parent, "-m", message]).await;
        made.trim().to_string()
    }

    /// A hook that runs `git <args>` in `dir` the first time the run reaches `at`; the flag
    /// says whether it did. `refused` expects git to exit non-zero.
    fn git_at(
        at: FastForwardPhase,
        dir: &str,
        args: &[&str],
        refused: bool,
    ) -> (FastForwardPhaseHook, Arc<Mutex<bool>>) {
        let ran = Arc::new(Mutex::new(false));
        let flag = ran.clone();
        let dir = dir.to_string();
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let hook: FastForwardPhaseHook = Arc::new(move |phase| {
            let first = phase == at && !std::mem::replace(&mut *ran.lock().unwrap(), true);
            let (dir, args) = (dir.clone(), args.clone());
            Box::pin(async move {
                if first {
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    assert_eq!(git_ok(&dir, &args).await, !refused, "{args:?}");
                }
            })
        });
        (hook, flag)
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
    #[allow(clippy::await_holding_lock)]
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

        let (serialized, installed, _root) = holder_marker_root(&clone);
        assert_eq!(go_in(&clone).await.unwrap(), moved(&["main"]));
        let upstream = local_tip(&origin, "main").await;
        assert_eq!(local_tip(&clone, "main").await, upstream);
        assert_eq!(local_tip(&clone, "before-x").await, tip);
        assert_eq!(run(&clone, &reflog).await, before);
        drop((installed, serialized, dir));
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

    /// A rebase that starts on either side of the marker read leaves its branch where it is
    /// and finishes. With reftable no admin dir's `HEAD` file names the branch, so there only
    /// the first list sees it checked out.
    #[tokio::test]
    async fn a_branch_whose_rebase_starts_during_the_reads_stays() {
        for at in [
            FastForwardPhase::FirstListRead,
            FastForwardPhase::MarkersRead,
        ] {
            let files = Some(Fixture::new("ff-rebase-starts").await);
            rebase_during_the_reads(files, at).await;
            let reftable = Fixture::with_init("ff-rebase-reftable", "--ref-format=reftable").await;
            rebase_during_the_reads(reftable, at).await;
        }
    }

    async fn rebase_during_the_reads(fixture: Option<Fixture>, at: FastForwardPhase) {
        let Some(f) = fixture else { return };
        f.behind("plain").await;
        f.behind("topic").await;
        let wt = f.worktree("topic", &["topic"]).await;
        let rebase = ["rebase", "-q", "--exec", "false", "HEAD~1"];
        let (hook, ran) = git_at(at, &wt, &rebase, true);
        let report = FAST_FORWARD_PHASE_HOOK.scope(hook, f.go()).await.unwrap();
        assert!(*ran.lock().unwrap());
        assert_eq!(report, moved(&["plain"]), "{at:?}");
        run(&wt, &["rebase", "--continue"]).await;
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
    /// and a transaction.
    #[tokio::test]
    async fn a_branch_checked_out_after_the_markers_are_read_stays() {
        let f = Fixture::new("ff-late-add").await;
        for name in ["late", "later", "moving", "plain"] {
            f.behind(name).await;
        }
        let wt = |name: &str| f.base.join(name).to_string_lossy().into_owned();
        // The first transaction fails on `moving`; `later` is checked out in its own reads.
        let steps = Arc::new(Mutex::new(vec![
            vec!["worktree".into(), "add".into(), wt("late"), "late".into()],
            vec!["worktree".into(), "add".into(), wt("later"), "later".into()],
        ]));
        let (repo, moving) = (f.repo.clone(), f.c[3].clone());
        let hook: FastForwardPhaseHook = Arc::new(move |phase| {
            let mut steps = steps.lock().unwrap();
            let args: Vec<String> = match phase {
                FastForwardPhase::Proved => {
                    vec![
                        "update-ref".into(),
                        "refs/heads/moving".into(),
                        moving.clone(),
                    ]
                }
                FastForwardPhase::MarkersRead if !steps.is_empty() => steps.remove(0),
                _ => Vec::new(),
            };
            let repo = repo.clone();
            Box::pin(async move {
                if !args.is_empty() {
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    // Outside the log, which is about the run's own spawns.
                    let quiet: SpawnHook = Arc::new(|_| {});
                    GIT_SPAWN_LOG.scope(quiet, run(&repo, &args)).await;
                }
            })
        });
        let (report, log) = spawned(FAST_FORWARD_PHASE_HOOK.scope(hook, f.go())).await;
        assert_eq!(report.unwrap(), moved(&["plain"]));
        assert_eq!(
            f.tip("moving").await,
            f.c[3],
            "the other writer's value stays"
        );
        for name in ["late", "later"] {
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
        }
        let before_each: Vec<&str> = log
            .windows(2)
            .filter(|pair| pair[1].starts_with("update-ref"))
            .map(|pair| pair[0].as_str())
            .collect();
        // One for the three left, then `moving` and `plain` alone.
        assert_eq!(before_each, [listing().as_str(); 3], "{log:?}");
    }

    /// A lock on the main checkout's index or a linked one's stops the run, one dated in
    /// the future too; one a killed git left long ago doesn't.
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
            dated(now + STALE_INDEX_LOCK * 2);
            assert_eq!(f.go().await.unwrap(), FastForwardReport::skipped());
            assert_eq!(f.tip(name).await, f.c[1], "{name}");
            dated(now - STALE_INDEX_LOCK * 2);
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
            if phase == FastForwardPhase::MarkersRead {
                let mut reads = reads.lock().unwrap();
                *reads += 1;
                // The shared transaction's reads, then `early`'s, then `moving`'s.
                if *reads == 3 {
                    write_lock(&admin);
                }
            }
            let (repo, moving) = (repo.clone(), moving.clone());
            Box::pin(async move {
                if phase == FastForwardPhase::Proved {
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
    /// locks have been held for the whole budget; a budget spent sooner starts none at all.
    #[tokio::test]
    async fn no_transaction_starts_after_the_budget() {
        assert_eq!(FAST_FORWARD_BUDGET * 2, LOCK_WAIT_TIMEOUT);
        let f = Fixture::new("ff-budget").await;
        for name in ["moving", "plain"] {
            f.behind(name).await;
        }
        let state = AppState::default();
        let spent = fast_forward_behind_within(&state, &f.repo, Duration::ZERO).await;
        assert_eq!(spent.unwrap(), moved(&[]));
        assert_eq!(f.tip("plain").await, f.c[1]);

        let (repo, moving) = (f.repo.clone(), f.c[3].clone());
        let lists = Arc::new(Mutex::new(0));
        let seen = lists.clone();
        let hook: FastForwardPhaseHook = Arc::new(move |phase| {
            let (repo, moving) = (repo.clone(), moving.clone());
            let nth = {
                let mut lists = lists.lock().unwrap();
                *lists += usize::from(phase == FastForwardPhase::SecondListRead);
                *lists
            };
            Box::pin(async move {
                match phase {
                    FastForwardPhase::Proved => {
                        run(&repo, &["update-ref", "refs/heads/moving", &moving]).await;
                    }
                    FastForwardPhase::SecondListRead if nth == 2 => {
                        HOLD_CLOCK_AHEAD.with(|ahead| ahead.set(TEST_GIT_HANG_GUARD));
                    }
                    _ => {}
                }
            })
        });
        let run = HOLD_CLOCK_AHEAD.scope(Default::default(), f.go());
        let (report, log) = spawned(FAST_FORWARD_PHASE_HOOK.scope(hook, run)).await;
        assert_eq!(report.unwrap(), moved(&[]));
        assert_eq!(
            *seen.lock().unwrap(),
            2,
            "it stopped at the first of the two"
        );
        let own: Vec<_> = log.iter().filter(|l| *l == "update-ref -m").collect();
        assert_eq!(own.len(), 1, "{log:?}");
        assert_eq!(f.tip("plain").await, f.c[1]);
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

    /// A transaction that a hook holds for longer than the budget is left to finish: the
    /// branch moves, counts as moved, and has no lock file left on it.
    #[tokio::test]
    async fn a_transaction_slower_than_the_budget_still_completes() {
        let f = Fixture::new("ff-slow").await;
        f.behind("slow").await;
        let secs = FAST_FORWARD_BUDGET.as_secs() + 1;
        f.hook(&format!(
            "#!/bin/sh\n[ \"$1\" = prepared ] && sleep {secs}\nexit 0\n"
        ));
        let started = Instant::now();
        assert_eq!(f.go().await.unwrap(), moved(&["slow"]));
        assert!(started.elapsed() > FAST_FORWARD_BUDGET, "the hook ran");
        assert_eq!(f.tip("slow").await, f.c[2]);
        assert!(!f.git_dir().join("refs/heads/slow.lock").exists());
    }

    /// Each lock held by someone else skips the run at once; with all three free it moves.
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

    #[tokio::test]
    async fn a_branch_with_a_live_update_marker_stays() {
        let f = Fixture::new("ff-marker").await;
        f.behind("ff-behind-under-update").await;
        f.behind("plain").await;
        let at = f.marker_root.join("gd-update-ff-behind");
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
    #[allow(clippy::await_holding_lock)]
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

        let (serialized, installed, _root) = holder_marker_root(&clone);
        let next = child_of(&clone, &cut, "next").await;
        run(&clone, &["update-ref", "refs/heads/plain", &cut]).await;
        run(&clone, &["update-ref", "refs/remotes/origin/plain", &next]).await;
        append_config(
            &clone,
            "[branch \"plain\"]\n\tremote = origin\n\tmerge = refs/heads/plain\n",
        );
        assert_eq!(go_in(&clone).await.unwrap(), moved(&["plain"]));
        assert_eq!(local_tip(&clone, "cut").await, cut);
        drop((installed, serialized, dir));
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
