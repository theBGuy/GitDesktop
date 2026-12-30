//! Two-phase guard for a rebase-mode pull.
//!
//! `git pull --rebase` resolves `merge-base --fork-point <upstream> <branch>`
//! itself and, unless the new tip already holds that fork point, hands it to
//! `rebase --onto <new tip> <fork point>`, so a commit the user PUSHED that a
//! teammate then force-pushed away is replayed out of existence with no conflict
//! and no warning — the push wrote that commit into the tracking ref's reflog,
//! which is what fork-point reads. Pull bakes the verdict into that argv: it has
//! no `--no-fork-point` and never consults `rebase.forkPoint` (measured, git
//! 2.51.1), so deciding at all means running the phases ourselves — probe here,
//! then rebase onto pinned SHAs on the user's answer.
//!
//! Splitting the phases is also what keeps the TRANSFER off the working tree: EVERY
//! mode routes its fetch through here (the plain modes via [`pin_plain_pull`]), under
//! the NETWORK domain alone, and only then takes the working tree for the local half.
//! So staging and committing stay available across a transfer, and the local half
//! runs on the SHAs that one fetch pinned. (The rebase arms' submodule parity step is
//! the exception: it runs a network-scale `submodule update` inside the working-tree
//! hold, so `submodule.recurse` users still see a long hold after their rebase.)

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::autostash::{lost_stash_text, stashed_compound, AutostashOutcome};
use crate::git::history::validate_hash;
use crate::git::ignored_guard::{self, ignored_files_in_the_way};
use crate::git::junction_guard::{self, refuse_stashing, Ff, OwnStash, Writes};
use crate::git::ops::MergeMessageFile;
use crate::git::remote::run_git_with_creds_once;
use crate::git::runner::{
    acquire_repo_lock, run_git, run_git_raw, RepoLockGuard, DEFAULT_TIMEOUT, LOCK_WAIT_TIMEOUT,
    NETWORK_LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::submodule::{refuse_update_over_links, SubmoduleUpdate};
use crate::state::AppState;

/// One commit the fork-point verdict would rewrite away, as the decision UI names
/// it. The whole wire shape — this struct included — is pinned by
/// `pull_rebase_would_drop_serializes_to_the_pinned_wire_shape` (error.rs).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedCommit {
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub author_date: String,
}

/// Everything the keep-or-drop decision rests on, carried by
/// [`AppError::PullRebaseWouldDrop`]. The frontend hands `new_tip` (also as the keep
/// base, so git skips what the upstream already holds), `fork_point` (the drop base)
/// and `branch_tip` straight back to `git_pull_rebase_decided`, which is why the guard
/// reports SHAs rather than the refs it read them from. `merge_base` is the measured
/// merge base, carried for the wire and never a rebase base.
#[derive(Debug)]
pub struct WouldDrop {
    pub message: String,
    pub branch: String,
    pub upstream: String,
    pub branch_tip: String,
    pub new_tip: String,
    pub merge_base: String,
    pub fork_point: String,
    pub commits: Vec<DroppedCommit>,
}

/// What a rebase pull onto an upstream with no shared history and no fork point would
/// do, carried by [`AppError::PullRebaseWouldReplay`]. A confirmed replay hands
/// `new_tip` (as both bases) and `branch_tip` back to `git_pull_rebase_decided`, which
/// recognises that pair and replays the branch onto the new tip, recreating merges
/// (`--rebase-merges=rebase-cousins`) by `rebase.rebaseMerges` as it reads when the decided
/// run starts. `count` is the most commits the rebase would replay
/// ([`crate::git::ops::replay_count`]: merges included whenever `rebase.rebaseMerges` may
/// recreate them); git skips any whose change the upstream already holds.
#[derive(Debug)]
pub struct WouldReplay {
    pub message: String,
    pub branch: String,
    pub upstream: String,
    /// The upstream remote's fetch URL with any login masked; `None` for a local-branch
    /// upstream, a URL-valued remote (`upstream` already names it) or a URL that could
    /// not be read.
    pub remote_url: Option<String>,
    pub branch_tip: String,
    pub new_tip: String,
    pub count: usize,
    /// Whether this clone is shallow, which can hide the shared commit; false when the
    /// read failed.
    pub shallow: bool,
}

/// Human summary carried by [`AppError::PullRebaseWouldReplay`]'s `message`, and so by
/// every non-presenting reader (MCP, which has no way to confirm the replay).
pub(crate) fn would_replay_message(count: usize, upstream: &str, branch: &str) -> String {
    let noun = if count == 1 { "commit" } else { "commits" };
    format!(
        "Pulling with rebase would replay {count} local {noun} onto {upstream}, which shares no history with {branch}."
    )
}

/// Marker the frontend keys its stale-decision toast off: the branch moved between
/// the probe and the answer, so every SHA the decision pins describes a state that
/// no longer exists.
pub(crate) const PULL_DECISION_STALE: &str = "PULL_DECISION_STALE";

/// The branch/upstream pair a guarded pull runs against — everything resolvable
/// without touching the network.
pub(crate) struct PullTarget {
    /// Short branch name (`main`).
    branch: String,
    /// Full tracking ref (`refs/remotes/origin/main`), or a local `refs/heads/…` when the
    /// upstream is another local branch. On an untracked target it is the first
    /// `branch.<b>.merge` entry as configured, an empty one as `HEAD`
    /// ([`record_entries`]), compared as text and never handed to git as a rev: it
    /// resolves as the LOCAL branch when one shares the name, and `HEAD` as the local
    /// HEAD.
    upstream_ref: String,
    /// Short upstream name (`origin/main`) — what the user is shown. A URL-valued remote
    /// shows as `<name> on <masked url>` ([`upstream_display`]).
    upstream: String,
    /// The upstream's remote, or `"."` for a local-branch upstream (nothing to fetch).
    remote: String,
    /// False for a merge entry whose remote maps it to no tracking ref (a single-branch
    /// clone after `push -u`, a GitHub CLI fork checkout's `refs/pull/<N>/head`): git's
    /// pull fetches the entry by name, so there is no tip and no fork point to read.
    tracked: bool,
    /// True when `remote` is a URL naming no configured remote ([`url_valued`]; GitHub
    /// CLI's maintainer-edit shape). It may hold `user:token@`, so no git the app spawns
    /// carries it on argv: the fetch names no remote, the credentials are origin's.
    url_valued: bool,
}

/// What one pull's network phase produced, pinned under the hold that produced it.
/// The local half is spelled in these values alone: the background auto-fetch moves
/// the tracking refs they were read from and rewrites this checkout's own
/// `FETCH_HEAD` on its way past, so re-reading either at merge time would act on a
/// different snapshot than the one the plan was made from.
pub(crate) struct PinnedFetch {
    /// The upstream tip this fetch produced.
    new_tip: String,
    /// The `FETCH_HEAD` record naming `new_tip`, one line without its newline, kept
    /// verbatim so `git fmt-merge-msg` can spell the merge message exactly as bare
    /// pull's does.
    merge_source: String,
}

/// A plain (non-rebase) pull past its network phase: the target it runs against, the
/// SHAs one fetch pinned, and the mode both halves were decided under. `None` from
/// [`pin_plain_pull`] means the caller runs [`fallback_pull`] instead.
pub(crate) struct PlainPull {
    target: PullTarget,
    pinned: PinnedFetch,
    /// Fast-forward-only, the app's default mode; `false` is merge mode. Carried here
    /// rather than re-passed so the stand-down verdict and the argv can't disagree
    /// about which mode was checked.
    ff_only: bool,
}

/// The verdict one pull's probe reached, with every SHA it rests on pinned. `base` is
/// the rebase base by git's own rule over the pre-fetch fork point (a fork point the
/// new tip already holds gives way to the new tip), so a promptless plan replays what
/// bare `git pull --rebase` would; the guard never substitutes a base of its own
/// (which would hand a criss-cross history a different one than pull).
pub(crate) struct PullPlan {
    branch: String,
    upstream: String,
    branch_tip: String,
    new_tip: String,
    /// `base..HEAD` is what the rebase replays onto `new_tip`; git skips a commit whose
    /// change the upstream already holds.
    base: String,
    /// What a bare pull would rewrite away; `None` on virtually every pull, which is
    /// the case that must stay promptless. Also `None` on the no-merge-base arm with a
    /// fork point, although the branch's old upstream history leaves it there, as it
    /// does under git's own pull.
    drop: Option<DropSet>,
}

/// The non-empty `new_tip..fork_point` range a plan whose base is the fork point would
/// rewrite away, with the measured merge base and the fork point [`WouldDrop`] carries.
struct DropSet {
    merge_base: String,
    fork_point: String,
    commits: Vec<DroppedCommit>,
}

impl PullPlan {
    /// The plan when it drops nothing; otherwise the structured refusal naming the
    /// commits, which is the only state where the fork point differs from the merge
    /// base and the rebase would start at it.
    pub(crate) fn refuse_drop(mut self) -> AppResult<PullPlan> {
        let Some(drop) = self.drop.take() else {
            return Ok(self);
        };
        Err(AppError::PullRebaseWouldDrop(Box::new(WouldDrop {
            message: would_drop_message(drop.commits.len(), &self.upstream),
            branch: self.branch,
            upstream: self.upstream,
            branch_tip: self.branch_tip,
            new_tip: self.new_tip,
            merge_base: drop.merge_base,
            fork_point: drop.fork_point,
            commits: drop.commits,
        })))
    }
}

/// Human summary carried by [`AppError::PullRebaseWouldDrop`]'s `message`, and so
/// by every non-presenting reader (MCP, the oplog's error text).
fn would_drop_message(count: usize, upstream: &str) -> String {
    let noun = if count == 1 { "commit" } else { "commits" };
    format!("Pulling with rebase would drop {count} {noun} that {upstream} no longer contains.")
}

/// `git rebase` argv for replaying `base..HEAD` onto `new_tip`. SHAs only, never
/// ref names: the app auto-fetches in the background, so a ref can move between
/// the probe and the rebase. `core.editor=true` mirrors the other inlined rebases
/// so git can never block on an editor.
///
/// `autostash` is the flag to carry, or `None` to pass none at all — see
/// [`plain_autostash_flag`]. The stash-for-themselves compounds always pass
/// `--no-autostash`, as pull's own rebase invocation does. `merges` is `None` (no flag:
/// git reads `rebase.rebaseMerges`) except on the confirmed no-merge-base replay, which
/// passes [`REPLAY_MERGES_FLAG`] or [`NO_REPLAY_MERGES_FLAG`].
fn rebase_argv<'a>(
    autostash: Option<&'a str>,
    merges: Option<bool>,
    new_tip: &'a str,
    base: &'a str,
) -> Vec<&'a str> {
    let mut argv = vec!["-c", "core.editor=true", "rebase"];
    argv.extend(autostash);
    match merges {
        Some(true) => argv.push(REPLAY_MERGES_FLAG),
        Some(false) => argv.push(NO_REPLAY_MERGES_FLAG),
        None => {}
    }
    argv.extend(["--onto", new_tip, base]);
    argv
}

/// The confirmed replay's merge flag: git's option overrides `rebase.rebaseMerges`
/// (builtin/rebase.c), and only `rebase-cousins` moves commits that do not descend from
/// the base onto the new tip too; onto an unrelated upstream that is every commit, so
/// any other mode leaves the recreated history beside the upstream instead of on it.
pub(crate) const REPLAY_MERGES_FLAG: &str = "--rebase-merges=rebase-cousins";

/// The confirmed replay's flag when it recreates no merges: the command line holds git to
/// the verdict the decided run read at its start, whatever `rebase.rebaseMerges` reads later.
pub(crate) const NO_REPLAY_MERGES_FLAG: &str = "--no-rebase-merges";

/// The autostash flag a PLAIN (non-compound) pull carries, mirroring what bare
/// `git pull` would have done — all four arms measured on git 2.51.1:
///
/// - `pull.autoStash=true` ⇒ `--autostash`; a bare rebase or merge IGNORES that key.
/// - `pull.autoStash=false` ⇒ `--no-autostash`, refusing as pull would.
/// - unset ⇒ NO flag, which is what lets the command's OWN key govern —
///   `rebase.autoStash` for the rebase arms, `merge.autoStash` for the merge ones,
///   each read natively (pull's own fallback; ignoring it there was a bug git fixed
///   in 2.36).
///
/// An unreadable value reads as unset: the flagless form leaves git's own resolution
/// in charge rather than forcing a verdict. A non-boolean value never reaches here: the
/// pull cores refuse it first ([`refuse_invalid_autostash_keys`]).
async fn plain_autostash_flag(repo: &str) -> Option<&'static str> {
    let out = run_git_raw(
        Some(repo),
        &["config", "--bool", "pull.autoStash"],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    if out.code != 0 {
        return None;
    }
    match out.stdout_lossy().trim() {
        "true" => Some("--autostash"),
        "false" => Some("--no-autostash"),
        _ => None,
    }
}

/// Refuses a pull whose `pull.autoStash` or `rebase.autoStash` holds a value git's
/// `--bool` read rejects, with that read's own text, ahead of any fetch, lock or stash:
/// git versions differ on whether bare pull dies on it, so the app never stands down to
/// bare pull over it. Only a read that ran and exited neither 0 nor 1 refuses; one that
/// could not run proves nothing. All four pull cores call it first.
pub(crate) async fn refuse_invalid_autostash_keys(repo: &str) -> AppResult<()> {
    let (pull, rebase) = tokio::join!(
        bool_key_rejection(repo, "pull.autoStash"),
        bool_key_rejection(repo, "rebase.autoStash"),
    );
    match pull.or(rebase) {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

/// Refuses every rebase-mode pull under a configured subtree strategy or option, before
/// `resolve`, any fetch, lock, stash or journal entry: a rebase's picks follow
/// `pull.twohead`, and the ignored-file check can't follow where they write. The four
/// rebase cores call it and nothing else does.
pub(crate) async fn refuse_subtree_rebase_pull(repo: &str) -> AppResult<()> {
    match crate::git::ops::merge_config_names_subtree(repo).await {
        Ok(true) => Err(ignored_guard::subtree_rebase_refusal()),
        Ok(false) => Ok(()),
        Err(e) => Err(ignored_guard::check_failed("Pull", e)),
    }
}

async fn bool_key_rejection(repo: &str, key: &str) -> Option<AppError> {
    let out = run_git_raw(Some(repo), &["config", "--bool", key], DEFAULT_TIMEOUT)
        .await
        .ok()?;
    (out.code != 0 && out.code != 1).then(|| AppError::Git {
        code: out.code,
        stderr: out.full_failure_text(),
    })
}

/// The compounds' flag: they stash and reapply themselves, so git must not.
const COMPOUND_AUTOSTASH: Option<&str> = Some("--no-autostash");

/// Whether the user's `submodule.recurse` is on. Read through git's own `--bool`
/// resolution, so system/global/local precedence and every spelling of true stay
/// git's verdict rather than ours; absent, unreadable or non-boolean reads as false,
/// which is the key's documented default ("Defaults to false", git-config).
pub(crate) async fn submodule_recurse(repo: &str) -> bool {
    let Ok(out) = run_git_raw(
        Some(repo),
        &["config", "--bool", "submodule.recurse"],
        DEFAULT_TIMEOUT,
    )
    .await
    else {
        return false;
    };
    out.code == 0 && out.stdout_lossy().trim() == "true"
}

/// The submodule worktree update a rebase-mode `git pull` runs after its rebase —
/// the one thing the guard's plain `git rebase` cannot do for itself:
/// `submodule.recurse`'s supported-command list (git-config) omits `rebase`, and
/// the step pull runs for it is `git submodule update --recursive --rebase`
/// (measured via GIT_TRACE, git 2.51.1.windows.1).
///
/// The fetch half needs nothing: the guard's plain `git fetch` inherits
/// `submodule.recurse` like pull's own, and forcing `--recurse-submodules` would
/// recurse where `fetch.recurseSubmodules=no` makes plain pull not (measured).
///
/// The gate is "did the rebase land", not "is the tree clean" — both directions
/// measured on that git: a conflicted rebase gets no submodule step, while a landed
/// rebase gets one even when the autostash reapply conflicted (pull exits 0 and
/// still runs it). [`fold_submodule_failure`] keeps that from costing the reapply
/// report. `submodule update` clones and fetches what a moved pointer needs,
/// so it runs on `NETWORK_TIMEOUT`.
async fn update_submodules_after_rebase(repo: &str, recurse: bool) -> AppResult<()> {
    update_submodules(repo, "--rebase", recurse).await
}

/// The submodule step a merge-mode or `--ff-only` `git pull` runs after a merge that
/// landed: `submodule update --recursive --checkout` (builtin/pull.c `update_submodules`).
async fn update_submodules_after_merge(repo: &str, recurse: bool) -> AppResult<()> {
    update_submodules(repo, "--checkout", recurse).await
}

/// `recurse` is [`submodule_recurse`] read before the pull's transfer, or before its
/// operation and stash where it runs none, as pull reads it once at its start: the
/// operation can rewrite a tracked included config.
async fn update_submodules(repo: &str, step: &str, recurse: bool) -> AppResult<()> {
    if !recurse {
        return Ok(());
    }
    // Every submodule is set here, one that the pull didn't touch as well.
    let update = SubmoduleUpdate {
        spec: None,
        inits: false,
        is_remote: false,
        mode: step.strip_prefix("--"),
    };
    let looked = refuse_update_over_links(repo, &update).await;
    looked.map_err(|refusal| {
        let landed = "The pull is done, but its submodules weren't updated.";
        AppError::Command(format!("{landed}\n{refusal}"))
    })?;
    let out = run_git_raw(
        Some(repo),
        &["submodule", "update", "--recursive", step],
        NETWORK_TIMEOUT,
    )
    .await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    Ok(())
}

/// Fold a failed submodule step into the compound's own report, so the step can run
/// on a conflicted REAPPLY (which is parity — see
/// [`update_submodules_after_rebase`]) without that outcome being thrown away.
///
/// `ReapplyConflicted` and `ReappliedWithoutStaging` are the outcomes the user MUST still
/// see: each names a retained stash, which no `AppError` from a submodule checkout would
/// tell them about, so the step's failure is appended to its detail instead of
/// replacing it. Every other landed outcome carries nothing the error does not, except
/// an entry lost from the stash list, which the error then names; so there the failure IS
/// the result and is never swallowed.
///
/// The `ReapplyConflicted` arm is defensive rather than common: with the index left
/// unmerged by the conflicted reapply, `git submodule update` skips the submodules it would
/// have to CLONE and exits 0 (measured, git 2.51.1.windows.1), so it often has nothing to
/// fail at.
/// It can still act — and so still fail — on an already-cloned submodule whose new
/// sha needs a fetch, which is the path pull was measured taking with unmerged paths
/// present.
fn fold_submodule_failure(
    result: AppResult<AutostashOutcome>,
    submodule: AppResult<()>,
) -> AppResult<AutostashOutcome> {
    let Err(failure) = submodule else {
        return result;
    };
    // Every arm is spelled out, with no `Ok(_)` catch-all: a new outcome variant must
    // then come here for a decision rather than defaulting into the discarding arm.
    match result {
        Ok(AutostashOutcome::ReapplyConflicted {
            stderr,
            conflicted,
            stash_sha,
            holds_staged,
            unidentified,
            lost_stash,
        }) => Ok(AutostashOutcome::ReapplyConflicted {
            stderr: format!("{stderr}\n{failure}"),
            conflicted,
            stash_sha,
            holds_staged,
            unidentified,
            lost_stash,
        }),
        Ok(AutostashOutcome::ReappliedWithoutStaging { stderr, lost_stash }) => {
            Ok(AutostashOutcome::ReappliedWithoutStaging {
                stderr: format!("{stderr}\n{failure}"),
                lost_stash,
            })
        }
        // The landed outcomes that carry nothing else, so the failure IS the result.
        // `StashedOnly` is landed too and belongs here even though none of its callers can
        // produce it (each settles with `reapply: true`) — listing it keeps the arms about
        // what the outcome MEANS, not about which callers exist.
        Ok(
            AutostashOutcome::Reapplied {
                lost_stash: Some(id),
            }
            | AutostashOutcome::StashedOnly {
                lost_stash: Some(id),
                ..
            },
        ) => {
            let stderr = format!("{failure}\n{}", lost_stash_text(&id));
            Err(match failure {
                AppError::Git { code, .. } => AppError::Git { code, stderr },
                _ => AppError::Command(stderr),
            })
        }
        Ok(
            AutostashOutcome::NothingStashed
            | AutostashOutcome::Reapplied { lost_stash: None }
            | AutostashOutcome::StashedOnly {
                lost_stash: None, ..
            },
        ) => Err(failure),
        // Not landed: both carry the stderr naming a retained stash or a paused
        // rebase, which no submodule error would tell the user about. Unreachable
        // while every caller gates the step on the rebase having landed — matched
        // explicitly so that guarantee is the compiler's, not the caller's.
        stopped @ (Ok(AutostashOutcome::OpFailedRestored { .. })
        | Ok(AutostashOutcome::OpFailedStashKept { .. })
        | Err(_)) => stopped,
    }
}

/// The current branch's name (`branch.<name>.remote` is looked up from it), or `None`
/// on a detached HEAD — and on a failed read, which every caller treats the same way.
async fn current_branch(repo: &str) -> Option<String> {
    crate::git::branches::current_branch_name(repo)
        .await
        .ok()
        .flatten()
}

/// The current branch's upstream, spelled the way git itself resolves it.
const UPSTREAM_REV: &str = "HEAD@{upstream}";

/// The current branch's tracking upstream as `(full upstream ref, short upstream, remote)`,
/// [`Upstream::Untracked`] when the configuration names no tracking ref (no upstream at
/// all, or a merge entry the remote's refspecs map nowhere: [`resolve`] reads that case
/// itself), and [`Upstream::Unread`] when the listing failed or a part is unusable.
///
/// Resolved through `HEAD@{upstream}` first: no ref is built from a name. That read
/// fails when the configured tracking ref is gone (deleted by hand, or never fetched),
/// which still leaves a tracked branch that git's own pull fetches into and rebases, so
/// the configuration is read instead: `for-each-ref`'s `%(upstream)` for exactly the
/// row `refs/heads/<branch>`, where an empty answer still means "tracks nothing". The
/// remote comes from `branch.<b>.remote`, which is what DEFINES it — a remote name may
/// contain a slash (`git remote add a/b` is accepted, measured), so the tracking
/// ref's path cannot be split for it. The short name is the full ref stripped of
/// `refs/remotes/` or `refs/heads/`: `--abbrev-ref` disambiguates, so a tag named
/// `origin/main` turns it into `remotes/origin/main` (measured, git 2.51.1).
async fn upstream_of(repo: &str, branch: &str) -> AppResult<Upstream> {
    let out = run_git_raw(
        Some(repo),
        &["rev-parse", "--symbolic-full-name", UPSTREAM_REV],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let stdout = if out.code == 0 {
        out.stdout_lossy()
            .lines()
            .next()
            .unwrap_or_default()
            .to_string()
    } else {
        let rows = run_git_raw(
            Some(repo),
            &[
                "for-each-ref",
                "--format=%(refname)%00%(upstream)",
                "refs/heads/",
            ],
            DEFAULT_TIMEOUT,
        )
        .await?;
        if rows.code != 0 {
            return Ok(Upstream::Unread);
        }
        configured_upstream(&rows.stdout_lossy(), branch)
            .unwrap_or_default()
            .to_string()
    };
    let upstream_ref = stdout.as_str();
    if upstream_ref.is_empty() {
        return Ok(Upstream::Untracked);
    }
    let upstream = upstream_ref
        .strip_prefix("refs/remotes/")
        .or_else(|| upstream_ref.strip_prefix("refs/heads/"))
        .unwrap_or(upstream_ref);
    let remote = run_git_raw(
        Some(repo),
        &["config", &format!("branch.{branch}.remote")],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(
        match upstream_parts(upstream_ref, upstream, remote.stdout_lossy().trim()) {
            Some(parts) => Upstream::Tracking(parts),
            None => Upstream::Unread,
        },
    )
}

/// [`upstream_of`]'s answer.
enum Upstream {
    Tracking((String, String, String)),
    Untracked,
    Unread,
}

/// The `%(upstream)` of the one `%(refname)%00%(upstream)` row whose refname is exactly
/// `refs/heads/<branch>`; `None` when no row is, or its upstream is empty. The listing
/// covers every local branch, so no ref pattern is built from the name.
fn configured_upstream<'a>(rows: &'a str, branch: &str) -> Option<&'a str> {
    rows.lines()
        .filter_map(|row| row.split_once('\0'))
        .find(|(name, _)| name.strip_prefix("refs/heads/") == Some(branch))
        .map(|(_, upstream)| upstream)
        .filter(|upstream| !upstream.is_empty())
}

/// Accept a resolved upstream only when every part can be used as-is: the remote
/// reaches `git fetch <remote>` argv, so a flag-shaped or empty one is refused
/// rather than passed along, and an upstream that didn't resolve to a ref is not
/// one the guard can rev-parse.
fn upstream_parts(
    upstream_ref: &str,
    upstream: &str,
    remote: &str,
) -> Option<(String, String, String)> {
    if !upstream_ref.starts_with("refs/")
        || upstream.is_empty()
        || remote.is_empty()
        || remote.starts_with('-')
    {
        return None;
    }
    Some((
        upstream_ref.to_string(),
        upstream.to_string(),
        remote.to_string(),
    ))
}

/// Whether the tree is mid-operation, reading unmerged as "yes" when the probe
/// itself fails — the guard stands down on doubt.
async fn mid_op(repo: &str) -> bool {
    crate::git::ops::has_unmerged(repo).await.unwrap_or(true)
        || crate::git::ops::op_in_progress(repo).await
}

/// What [`resolve`] answered when a guard examined the tree and stood down, handed to
/// the core that runs bare `git pull` for [`ensure_examined_current`] under its lock.
pub(crate) struct Examined(Option<PullTarget>);

/// A guarded pull's outcome: done, or stood down on the tree it examined.
pub(crate) enum Guarded<T> {
    Done(T),
    StoodDown(Examined),
}

/// The cores' refusal when the target a guard stood down on no longer resolves alike.
pub(crate) const PULL_TARGET_CHANGED: &str = "The checked-out branch or the branch it tracks changed while this pull was getting ready — pull again to see where it stands.";

/// Re-runs [`resolve`] under the caller's working-tree lock and refuses unless the
/// branch, upstream ref, remote and the tracked and URL facts read as the guard examined
/// them (`None` against `None` included): bare `git pull --rebase` on anything else would
/// run unguarded. The tracked fact counts on its own, since a merge entry's text can equal
/// the tracking ref another entry maps to; so does the URL fact, since a URL value that
/// gains a `remote.<value>.url` record keeps its text and fetches from that record's URL.
pub(crate) async fn ensure_examined_current(repo: &str, examined: &Examined) -> AppResult<()> {
    let now = resolve(repo).await?;
    let same = match (&examined.0, &now) {
        (None, None) => true,
        (Some(was), Some(now)) => {
            was.branch == now.branch
                && was.upstream_ref == now.upstream_ref
                && was.remote == now.remote
                && was.tracked == now.tracked
                && was.url_valued == now.url_valued
        }
        _ => false,
    };
    if same {
        Ok(())
    } else {
        Err(AppError::Command(PULL_TARGET_CHANGED.to_string()))
    }
}

/// The guarded pull's target, or `None` when the guard stands down and bare
/// `git pull --rebase` runs unchanged.
///
/// A tree mid-op stands down deliberately: pull refuses it outright ("Pulling is not
/// possible because you have unmerged files"), while `rebase --onto` answers "cannot
/// rebase: You have unstaged changes" — a message the frontend's dirty-tree classifier
/// would offer to stash-recover, which corrupts a resolve in progress (measured, git
/// 2.51.1). Detached HEAD and a branch with no merge entry stand down, since git refuses
/// those pulls in its own words. An explicitly empty first entry is an entry: git
/// resolves no upstream for the branch, and its fetch takes the remote's HEAD for the
/// entry, so the branch is an untracked target. A branch whose configured tracking ref
/// is gone is still tracked ([`upstream_of`]): git's pull fetches into that ref and
/// rebases, so the guard probes it like any other. A merge entry with no tracking
/// destination, its remote configured or a URL, is an untracked target
/// ([`untracked_target`]): git's pull fetches it by name and rebases onto what it
/// marked, so the guard probes it too, from the fetched records alone.
pub(crate) async fn resolve(repo: &str) -> AppResult<Option<PullTarget>> {
    if mid_op(repo).await {
        return Ok(None);
    }
    let Some(branch) = current_branch(repo).await else {
        return Ok(None);
    };
    match upstream_of(repo, &branch).await? {
        Upstream::Tracking((upstream_ref, upstream, remote)) => Ok(Some(PullTarget {
            branch,
            upstream_ref,
            upstream,
            remote,
            tracked: true,
            url_valued: false,
        })),
        Upstream::Untracked => Ok(untracked_target(repo, branch).await),
        Upstream::Unread => Ok(None),
    }
}

/// The untracked target: `branch.<b>.merge` has an entry, the first one in the view
/// [`probe`] attributes its records over ([`record_entries`]), so an empty first entry is
/// the entry `HEAD` (git's fetch takes the remote's HEAD for it), and `branch.<b>.remote`
/// names a configured remote or is URL-valued ([`untracked_remote`]). The remote value is
/// decided from [`remote_records`], never by a read that puts it on argv. Any failed
/// read, or a value that is neither, answers `None`.
async fn untracked_target(repo: &str, branch: String) -> Option<PullTarget> {
    let remote = branch_remote(repo, &branch).await?;
    let records = remote_records(repo).await?;
    let url_valued = untracked_remote(&remote, &records, cfg!(windows))?;
    let listing = merge_listing(repo, &branch).await;
    let entry = record_entries(listing.as_deref()).into_iter().next()?;
    let short = entry.strip_prefix("refs/heads/").unwrap_or(&entry);
    let upstream = upstream_display(&remote, url_valued, short);
    Some(PullTarget {
        branch,
        upstream_ref: entry,
        upstream,
        remote,
        tracked: false,
        url_valued,
    })
}

/// What the user is shown for the head `name` fetched from `remote`: `<remote>/<name>`,
/// or `<name> on <url>` for a URL-valued remote, its userinfo masked.
fn upstream_display(remote: &str, url_valued: bool, name: &str) -> String {
    if url_valued {
        format!(
            "{name} on {}",
            crate::git::remote::redact_url_userinfo(remote)
        )
    } else {
        format!("{remote}/{name}")
    }
}

/// Whether a `branch.<b>.remote` value can carry an untracked target, and whether it does
/// as a URL: `Some(false)` for a configured remote, `Some(true)` for a URL-valued one
/// ([`url_valued`]), `None` for `.` (a local upstream), a flag-shaped value or neither.
fn untracked_remote(value: &str, records: &[RemoteRecord], windows: bool) -> Option<bool> {
    if value.is_empty()
        || value == "."
        || value.starts_with('-')
        || value.contains(char::REPLACEMENT_CHARACTER)
    {
        return None;
    }
    let configured = remote_configured(records, value);
    if configured {
        Some(false)
    } else {
        url_valued(value, configured, windows).then_some(true)
    }
}

/// git's own reading of a value naming no configured remote: one holding a directory
/// separator (`\` too on Windows) is never a remote nickname, and one holding a `:` is
/// an scp-style address unless, on Windows, it opens with a DOS drive prefix (git's
/// `url_is_local_not_ssh`). Anything else stays a stand-down.
fn url_valued(value: &str, configured: bool, windows: bool) -> bool {
    if configured {
        return false;
    }
    let bytes = value.as_bytes();
    let drive = windows && bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    value.contains('/') || (windows && value.contains('\\')) || (value.contains(':') && !drive)
}

/// A `remote.<value>.url` record with a value: the name is a configured remote.
fn remote_configured(records: &[RemoteRecord], value: &str) -> bool {
    records
        .iter()
        .any(|r| r.key == RemoteKey::Url && r.remote == value && !r.value.is_empty())
}

/// The keys [`remote_records`] reads, in one listing whose argv names no remote.
const REMOTE_KEYS: &str = r"^remote\..*\.(url|fetch)$";

/// One `remote.<name>.url` or `remote.<name>.fetch` record.
#[derive(Debug, PartialEq, Eq)]
struct RemoteRecord {
    remote: String,
    key: RemoteKey,
    value: String,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum RemoteKey {
    Url,
    Fetch,
}

/// Every remote's `url` and `fetch` records, or `None` when the listing is unread.
async fn remote_records(repo: &str) -> Option<Vec<RemoteRecord>> {
    let (code, listing) = read_git(repo, &["config", "-z", "--get-regexp", REMOTE_KEYS]).await?;
    parse_remote_records(code, &listing)
}

/// `config -z --get-regexp` prints `key LF value NUL` per record and exits 1 when nothing
/// matches. A remote's name is the key's text between `remote.` and its LAST `.`, since a
/// name may hold dots. Any other exit, or a record with no LF, is unread.
fn parse_remote_records(code: i32, listing: &str) -> Option<Vec<RemoteRecord>> {
    match code {
        0 => listing
            .split('\0')
            .filter(|record| !record.is_empty())
            .map(remote_record)
            .collect(),
        1 => Some(Vec::new()),
        _ => None,
    }
}

fn remote_record(record: &str) -> Option<RemoteRecord> {
    let (key, value) = record.split_once('\n')?;
    let (remote, name) = key.strip_prefix("remote.")?.rsplit_once('.')?;
    let key = match name {
        "url" => RemoteKey::Url,
        "fetch" => RemoteKey::Fetch,
        _ => return None,
    };
    Some(RemoteRecord {
        remote: remote.to_string(),
        key,
        value: value.to_string(),
    })
}

/// One-shot credential `-c` entries for the target's remote. A local-branch
/// upstream (`.`) has no URL to authenticate against and skips the resolution.
/// A URL-valued remote takes origin's entries, as both bare-pull cores pass: the
/// lookup by the URL itself would put it on argv and answer nothing.
pub(crate) async fn credentials(repo: &str, target: &PullTarget) -> AppResult<Vec<String>> {
    match credential_remote(target) {
        None => Ok(Vec::new()),
        Some(remote) => crate::forge::credential_config_for_remote(repo, remote).await,
    }
}

/// The remote [`credentials`] looks up, or `None` for a local upstream.
fn credential_remote(target: &PullTarget) -> Option<&str> {
    if target.remote == "." {
        None
    } else if target.url_valued {
        Some("origin")
    } else {
        Some(target.remote.as_str())
    }
}

/// `rev-parse --verify <rev>^{commit}`, or `None` when it doesn't resolve.
async fn rev_parse(repo: &str, rev: &str) -> Option<String> {
    let out = run_git_raw(
        Some(repo),
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{commit}}"),
        ],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    (out.code == 0)
        .then(|| out.stdout_lossy().trim().to_string())
        .filter(|sha| !sha.is_empty())
}

/// `git merge-base` for the given args, or `None` on any non-zero exit — which is
/// how git reports both "no merge base" (unrelated histories) and "no fork point".
/// The fixtures' shorthand; the probe reads [`merge_base_verdict`], which keeps the two apart.
#[cfg(test)]
async fn run_merge_base(repo: &str, args: &[&str]) -> Option<String> {
    let mut argv = vec!["merge-base"];
    argv.extend_from_slice(args);
    let out = run_git_raw(Some(repo), &argv, crate::git::runner::TEST_GIT_HANG_GUARD)
        .await
        .ok()?;
    (out.code == 0)
        .then(|| out.stdout_lossy().trim().to_string())
        .filter(|sha| !sha.is_empty())
}

/// `git merge-base` with git's own "none" kept apart from a read that failed.
enum MergeBase {
    Found(String),
    /// Exit 1: git answered that there is no such commit.
    Absent,
    /// Any other outcome, which proves nothing either way.
    Unknown,
}

async fn merge_base_verdict(repo: &str, args: &[&str]) -> MergeBase {
    let mut argv = vec!["merge-base"];
    argv.extend_from_slice(args);
    let Ok(out) = run_git_raw(Some(repo), &argv, DEFAULT_TIMEOUT).await else {
        return MergeBase::Unknown;
    };
    match out.code {
        0 => match out.stdout_lossy().trim() {
            "" => MergeBase::Unknown,
            sha => MergeBase::Found(sha.to_string()),
        },
        1 => MergeBase::Absent,
        _ => MergeBase::Unknown,
    }
}

/// The no-merge-base arm of [`probe`], given the fork point read before the fetch. With
/// one, git's pull rebases `fork_point..HEAD` onto the new tip, replaying only the local
/// work and taking the branch's old upstream history off it; the plan does exactly that
/// with no question. With none, bare pull rebases with the upstream itself as the base
/// and so replays every commit on the branch onto an unrelated history: that refuses,
/// naming the count, before anything the user owns is touched. A fork-point read that
/// answers neither way refuses the same way, since a stand-down would hand git the
/// replay this arm exists to ask about; a count it cannot read fails the pull with its
/// own error. Nothing to replay stands down through [`stand_down`]; a pull git provably
/// refuses for recorded submodule changes refuses with git's own line
/// ([`SUBMODULE_CHANGES_REFUSAL`]).
async fn replay_refusal(
    repo: &str,
    target: &PullTarget,
    fork_point: MergeBase,
    branch_tip: String,
    new_tip: String,
) -> AppResult<Option<PullPlan>> {
    if let MergeBase::Found(fork_point) = fork_point {
        if pull_refuses_submodule_changes(repo, target, &branch_tip, &new_tip, &fork_point).await {
            let refusal = git_refusal(SUBMODULE_CHANGES_REFUSAL);
            return refuse_after_fetch(repo, target, refusal).await;
        }
        ensure_branch_current(repo, &target.branch).await?;
        return Ok(Some(PullPlan {
            branch: target.branch.clone(),
            upstream: target.upstream.clone(),
            branch_tip,
            new_tip,
            base: fork_point,
            drop: None,
        }));
    }
    // With no fork point git's range is `new_tip..HEAD`, all of HEAD's history.
    if pull_refuses_submodule_changes(repo, target, &branch_tip, &new_tip, &new_tip).await {
        let refusal = git_refusal(SUBMODULE_CHANGES_REFUSAL);
        return refuse_after_fetch(repo, target, refusal).await;
    }
    // The most a rebase would replay, with nothing shared; the replay-exact
    // `--cherry-pick` walk would patch-id both whole histories.
    let Some(count) = crate::git::ops::replay_count(repo, &branch_tip).await else {
        return Err(AppError::Command(
            "Couldn't count the commits a rebase would replay — pull again.".to_string(),
        ));
    };
    if count == 0 {
        return stand_down(repo, target).await;
    }
    ensure_branch_current(repo, &target.branch).await?;
    // Read past `git_remote_url`'s few-second cache: a `git remote set-url` run just
    // before this pull is what the confirm must name. A URL-valued remote gets none: its
    // `upstream` already names the masked URL, and its value never goes on argv.
    let remote_url = if target.remote == "." || target.url_valued {
        None
    } else {
        run_git_raw(
            Some(repo),
            &["remote", "get-url", &target.remote],
            DEFAULT_TIMEOUT,
        )
        .await
        .ok()
        .filter(|out| out.code == 0)
        .map(|out| out.stdout_lossy().trim().to_string())
        .filter(|url| !url.is_empty())
        .map(|url| crate::git::remote::redact_url_userinfo(&url))
    };
    Err(AppError::PullRebaseWouldReplay(Box::new(WouldReplay {
        message: would_replay_message(count, &target.upstream, &target.branch),
        branch: target.branch.clone(),
        upstream: target.upstream.clone(),
        remote_url,
        branch_tip,
        new_tip,
        count,
        shallow: crate::git::ops::is_shallow_repository(repo)
            .await
            .unwrap_or(false),
    })))
}

/// The object ids of `FETCH_HEAD`'s for-merge records: lines whose first field is a
/// full object id (SHA-1 or SHA-256) and whose second is empty, since every other ref a
/// fetch brings is marked `not-for-merge`.
fn for_merge_shas(fetch_head: &str) -> Vec<&str> {
    for_merge_records(fetch_head)
        .into_iter()
        .map(|(sha, _)| sha)
        .collect()
}

/// The sha and the whole line of `fetch_head`'s one for-merge record; `None` for zero or
/// several, which bare pull reports or octopus-merges itself, and for a line the lossy
/// read changed ([`lossless_record`]).
fn sole_for_merge_record(fetch_head: &str) -> Option<(&str, &str)> {
    let [sha] = for_merge_shas(fetch_head)[..] else {
        return None;
    };
    let line = fetch_head.lines().find(|line| {
        let mut fields = line.split('\t');
        fields.next() == Some(sha) && fields.next() == Some("")
    })?;
    lossless_record(line).then_some((sha, line))
}

/// Whether a `FETCH_HEAD` line survived [`read_fetch_head`]'s lossy decode unchanged. A
/// record feeds `git fmt-merge-msg`, which bare pull words from the file's bytes, so a
/// line holding U+FFFD is left to bare pull (a name that really holds it goes the same way).
fn lossless_record(line: &str) -> bool {
    !line.contains(char::REPLACEMENT_CHARACTER)
}

/// [`for_merge_shas`] with each record's third field, the description git writes
/// (``branch '<name>' of <url>`` for a branch).
fn for_merge_records(fetch_head: &str) -> Vec<(&str, &str)> {
    fetch_head
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let sha = fields.next()?;
            let full = matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit());
            (full && fields.next() == Some("")).then(|| (sha, fields.next().unwrap_or("")))
        })
        .collect()
}

/// Whether the probe's own fetch marked two or more merge heads, which bare
/// `git pull --rebase` dies on ([`SEVERAL_MERGE_HEADS_REFUSAL`]): git counts these same
/// records, so a duplicated, respelled or unfetchable `branch.<b>.merge` entry writes one
/// and git still rebases, except an empty entry: git writes an advertised HEAD's record
/// once per empty entry, so two of them, or one after a literal `HEAD` entry, write two.
/// The records must be [`several_attributed`], since a fetch that is not this pull's
/// (another process's, between the fetch and this read) writes the same file. Trusted
/// only when a record names `new_tip`.
fn several_merge_heads(fetch_head: &str, new_tip: &str, merge_entries: &[String]) -> bool {
    let records = for_merge_records(fetch_head);
    several_attributed(&records, merge_entries)
        && records
            .iter()
            .any(|(sha, _)| sha.eq_ignore_ascii_case(new_tip))
}

/// Whether every record is one [`attribute`] gives to a merge entry and two or more heads
/// matched: git's count of merge heads, read from this branch's entries. A lead counts
/// once, and each record with none (a bare-URL record, the remote's HEAD) counts on its
/// own, since git writes that record once per empty entry.
fn several_attributed(records: &[(&str, &str)], merge_entries: &[String]) -> bool {
    let mut leads: Vec<&str> = Vec::new();
    for (_, description) in records {
        let Some((lead, _)) = attribute(description, merge_entries) else {
            return false;
        };
        if lead.is_empty() || !leads.contains(&lead) {
            leads.push(lead);
        }
    }
    leads.len() >= 2
}

/// The openings of the leads git's note rule writes; a description with none of them is
/// the remote's `HEAD`.
const NOTE_OPENINGS: [&str; 4] = ["branch '", "tag '", "remote-tracking branch '", "'"];

/// The lead git's note rule (builtin/fetch.c) writes ahead of the URL in a `FETCH_HEAD`
/// description for the remote ref `full`, as its opening and its quoted text; `None` for
/// `HEAD`, whose description is the URL alone.
fn note_lead(full: &str) -> Option<(&'static str, &str)> {
    if full == "HEAD" {
        return None;
    }
    let [branch, tag, tracking, other] = NOTE_OPENINGS;
    Some(if let Some(x) = full.strip_prefix("refs/heads/") {
        (branch, x)
    } else if let Some(x) = full.strip_prefix("refs/tags/") {
        (tag, x)
    } else if let Some(x) = full.strip_prefix("refs/remotes/") {
        (tracking, x)
    } else {
        (other, full)
    })
}

/// git's `ref_rev_parse_rules` (refs.c) as the text around a name: the six full refs
/// `refname_match` tries for a `branch.<b>.merge` entry. Compared with `FETCH_HEAD`
/// descriptions only; none reaches git.
const REF_RULES: [(&str, &str); 6] = [
    ("", ""),
    ("refs/", ""),
    ("refs/tags/", ""),
    ("refs/heads/", ""),
    ("refs/remotes/", ""),
    ("refs/remotes/", "/HEAD"),
];

/// The full refs [`REF_RULES`] expands `entry` to, in git's order.
fn entry_expansions(entry: &str) -> impl Iterator<Item = String> + '_ {
    REF_RULES
        .iter()
        .map(move |(before, after)| [*before, entry, *after].concat())
}

/// The lead and the head's name of a for-merge record's `description` when it starts
/// with the note git writes for a remote ref one of `entries` matches, through any of
/// each entry's expansions and for any kind of ref; `None` otherwise. The name is the
/// matched lead's quoted text, or `HEAD` for a description with no lead. Attribution is
/// by name: the URL is never compared, as fetch rewrites it.
fn attribute<'a>(description: &'a str, entries: &[String]) -> Option<(&'a str, &'a str)> {
    for full in entries.iter().flat_map(|entry| entry_expansions(entry)) {
        match note_lead(&full) {
            Some((opening, what)) => {
                let lead = format!("{opening}{what}' of ");
                if description.starts_with(&lead) {
                    let name = &description[opening.len()..opening.len() + what.len()];
                    return Some((&description[..lead.len()], name));
                }
            }
            None if !NOTE_OPENINGS.iter().any(|o| description.starts_with(o)) => {
                return Some((&description[..0], "HEAD"));
            }
            _ => {}
        }
    }
    None
}

/// The sha and name of `fetch_head`'s one for-merge record when [`attribute`] gives it
/// to a merge entry; `None` for zero or several records, or one no entry claims.
fn sole_attributed_head<'a>(fetch_head: &'a str, entries: &[String]) -> Option<(&'a str, &'a str)> {
    let [(sha, description)] = for_merge_records(fetch_head)[..] else {
        return None;
    };
    attribute(description, entries).map(|(_, name)| (sha, name))
}

/// Whether [`attribute`] gives `description` to the first merge entry, the one
/// `HEAD@{upstream}` and the tracking tip stand for.
fn claimed_by_first_entry(description: &str, entries: &[String]) -> bool {
    attribute(description, entries.get(..1).unwrap_or_default()).is_some()
}

/// What [`probe`] rebases onto after its fetch: the tracking ref's tip, a fetched record
/// git's pull merges in its place (the tip gone, or the record a later merge entry's),
/// a stand-down that leaves the answer to git's own pull, or a refusal.
#[derive(Debug, PartialEq, Eq)]
enum MergeHead<'a> {
    Tip(String),
    Fetched { sha: &'a str, name: &'a str },
    StandDown,
    Refuse(Refused),
}

/// Why [`merge_head`] refuses: git's own several-heads refusal, or nothing proving what
/// the rebase would replay onto.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Refused {
    Several,
    Unproven,
}

/// The `FETCH_HEAD` [`merge_head`] decides over: none for a local upstream, for which the
/// probe makes no fetch (git's own pull of `.` does fetch) and which is decided by its tip
/// and its RAW merge list ([`local_upstream_records`]), since [`record_entries`] renames
/// an empty entry and lists nothing for a listing that is not UTF-8; records read,
/// attributed over [`record_entries`]; and unread when the probe's read failed.
#[derive(Debug, Clone, Copy)]
enum Records<'a> {
    Local { later_differs: bool },
    Unread,
    Read(&'a str),
}

/// [`probe`]'s decision table over its own fetch's records and the tracking tip read after
/// it. While the tip resolves it is the head, since a record is attributed by name alone
/// and the tip is the first merge entry's fresher identity, except where the records show
/// git merges something else: every record attributed to two or more heads, one at the
/// tip, refuses as git does; a sole record that a later entry claims and the first does
/// not is the head, as when the first entry's branch is gone from a remote whose stale tip
/// nothing pruned; and records attributed to two or more heads, none of them the first
/// entry's, refuse as git does, with no record at the tip. The entries the records are
/// attributed over read an explicitly empty entry as `HEAD`, as git's fetch does (its
/// record's description is the URL alone), so an empty later entry is a head of its own
/// when the remote advertises HEAD, and each bare-URL record counts as a head of its own,
/// since git writes one per empty entry. A record the first entry claims keeps the tip.
/// With the tip gone a sole attributed record is the head, and every other state refuses,
/// since nothing else identifies what bare pull would replay onto, except those that stand
/// down: zero records, where git refuses ("no such ref was fetched"), and a gone local
/// upstream at any entry count. Outside the Heads scope (below) one gone entry gets that
/// same refusal from git, and an unread or empty entry list (a failed read lists nothing)
/// leaves the decision to git. In the no-prune arm (`Other`) zero records stands down
/// whatever the tip says, since a stale tip would hide git's refusal. A local upstream
/// with a later merge entry that differs from the first, byte for byte, stands down
/// whatever its tip (the entries are compared raw, so an explicitly empty entry, which git
/// reads as HEAD of `.`, and one that is not UTF-8 both count; git lists a non-empty entry
/// that repeats an earlier one once, so repeats of the first answer as one entry; a failed
/// read of the list keeps the tip), since git matches those entries against local refs
/// itself, refusing two distinct heads and rebasing onto a single one, unless its `scope`
/// is [`FetchScope::Heads`]: a `.` fetch refspec whose destination can cover `refs/heads/`
/// or names no `refs/` path, or an unread remote listing. Git's own fetch may then
/// force-update a local branch before git decides, and where that branch holds commits the
/// refspec's source lacks (the checked-out branch included) those commits leave it; the
/// identity wildcard moves no ref, and without the force marker git rejects an update that
/// would drop commits unless `fetch.showForcedUpdates` is false. Because standing down
/// would hand git that fetch, the tip stays the head for the whole class while it resolves
/// (though [`probe`] stands down, and git's own fetch runs, where it shares the branch's
/// history but has no readable fork point: a recorded limit); under such a refspec the tip
/// is the ref the refspec maps the first merge entry onto, which need not be a merge
/// entry's branch. With that tip gone a Heads local upstream stands down at any entry
/// count, one entry included, and git's own fetch then runs before git refuses or rebases,
/// so it may take commits off a local branch (a recorded limit), a refusal for a gone
/// entry included.
fn merge_head<'a>(
    scope: FetchScope,
    records: Records<'a>,
    entries: &[String],
    tip: Option<String>,
) -> MergeHead<'a> {
    let text = match records {
        Records::Local {
            later_differs: true,
        } if scope != FetchScope::Heads => return MergeHead::StandDown,
        Records::Local { .. } => return tip.map_or(MergeHead::StandDown, MergeHead::Tip),
        Records::Unread => {
            return tip.map_or(MergeHead::Refuse(Refused::Unproven), MergeHead::Tip);
        }
        Records::Read(text) => text,
    };
    let fetched = for_merge_records(text);
    match (fetched.len(), tip) {
        (0, _) if scope == FetchScope::Other => MergeHead::StandDown,
        (0, tip) => tip.map_or(MergeHead::StandDown, MergeHead::Tip),
        (_, Some(tip)) if several_merge_heads(text, &tip, entries) => {
            MergeHead::Refuse(Refused::Several)
        }
        (_, Some(tip)) => {
            let first_claims_none = !fetched
                .iter()
                .any(|(_, description)| claimed_by_first_entry(description, entries));
            match sole_attributed_head(text, entries) {
                Some((sha, name)) if first_claims_none => MergeHead::Fetched { sha, name },
                _ if first_claims_none && several_attributed(&fetched, entries) => {
                    MergeHead::Refuse(Refused::Several)
                }
                _ => MergeHead::Tip(tip),
            }
        }
        (1, None) => match sole_attributed_head(text, entries) {
            Some((sha, name)) => MergeHead::Fetched { sha, name },
            None => MergeHead::Refuse(Refused::Unproven),
        },
        (_, None) if several_attributed(&fetched, entries) => MergeHead::Refuse(Refused::Several),
        (_, None) => MergeHead::Refuse(Refused::Unproven),
    }
}

/// `git config -z --get-all branch.<branch>.merge`'s stdout bytes when git answers 0;
/// `None` for any other answer or a failed run, which proves no refusal. Its views are
/// [`record_entries`] (the fetched records' entries and the untracked target's) and a
/// local upstream's raw compare ([`local_upstream_records`]).
async fn merge_listing(repo: &str, branch: &str) -> Option<Vec<u8>> {
    let key = format!("branch.{branch}.merge");
    let out = run_git_raw(
        Some(repo),
        &["config", "-z", "--get-all", &key],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    (out.code == 0).then_some(out.stdout)
}

/// A decode of a [`merge_listing`] that drops empty entries, the tests' reference for
/// [`record_entries`]: the entries of a listing that is UTF-8 as a whole
/// ([`strict_text`]), empties dropped; none for any other listing.
#[cfg(test)]
fn decoded_entries(listing: Option<&[u8]>) -> Vec<String> {
    let Some(text) = listing.and_then(|bytes| std::str::from_utf8(bytes).ok()) else {
        return Vec::new();
    };
    text.split('\0')
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect()
}

/// The view of a [`merge_listing`] that [`probe`] attributes its fetched records over
/// and [`untracked_target`] takes its first entry from: the entries of a listing that is
/// UTF-8 as a whole, in order, an explicitly empty entry read as `HEAD`, since git's
/// fetch fetches the remote's HEAD for it and writes that record with the URL alone
/// (measured, git 2.51.1); a value-less key lists as the same bare NUL, but git refuses
/// it before any fetch; none for any other listing or a failed read.
fn record_entries(listing: Option<&[u8]>) -> Vec<String> {
    let Some(text) = listing.and_then(|bytes| std::str::from_utf8(bytes).ok()) else {
        return Vec::new();
    };
    if text.is_empty() {
        return Vec::new();
    }
    let body = text.strip_suffix('\0').unwrap_or(text);
    body.split('\0')
        .map(|entry| if entry.is_empty() { "HEAD" } else { entry }.to_string())
        .collect()
}

/// A local upstream's [`Records`] over its [`merge_listing`]: whether a later entry
/// differs from the first ([`raw_entries_differ`]). A failed read, which is also how git
/// answers a key with no entry (it exits 1), differs in nothing, so the tip is kept.
fn local_upstream_records(listing: Option<&[u8]>) -> Records<'static> {
    Records::Local {
        later_differs: listing.is_some_and(raw_entries_differ),
    }
}

/// Whether a later entry of a [`merge_listing`] differs from the first, compared as bytes:
/// git ends every entry with a NUL and prints an empty entry, which it reads as HEAD of
/// `.`, and a value-less key alike as a bare NUL (measured, git 2.51.1).
fn raw_entries_differ(listing: &[u8]) -> bool {
    let body = listing.strip_suffix(b"\0").unwrap_or(listing);
    let mut entries = body.split(|byte| *byte == 0);
    let first = entries.next();
    entries.any(|entry| Some(entry) != first)
}

/// At most this many distinct commits are checked against their own `.gitmodules` per
/// range; past that the range proves nothing, which keeps the confirm.
const GITLINK_PROOF_COMMITS: usize = 16;

/// One git read's exit code and stdout, `None` when it could not run or its stdout is
/// not UTF-8 ([`strict_text`]).
async fn read_git(repo: &str, args: &[&str]) -> Option<(i32, String)> {
    let out = run_git_raw(Some(repo), args, DEFAULT_TIMEOUT).await.ok()?;
    Some((out.code, strict_text(out.stdout)?))
}

/// Read output as text only when it is UTF-8: a lossy decode maps distinct bytes to
/// one replacement character, so two different paths would compare equal and prove a
/// match git never makes.
fn strict_text(stdout: Vec<u8>) -> Option<String> {
    String::from_utf8(stdout).ok()
}

/// `git config --bool submodule.recurse` answered `true`; any other answer or a failed
/// read is no proof.
fn recurse_proven(read: Option<&(i32, String)>) -> bool {
    matches!(read, Some((0, out)) if out.trim() == "true")
}

/// git's `check_submodule_name` (submodule-config.c): non-empty, with no `..` component
/// on either separator.
fn valid_submodule_name(name: &str) -> bool {
    !name.is_empty() && !name.split(['/', '\\']).any(|part| part == "..")
}

/// A `config -z --get-regexp ^submodule\.` listing names a submodule git accepts.
fn submodules_configured(read: Option<&(i32, String)>) -> bool {
    let Some((0, listing)) = read else {
        return false;
    };
    listing
        .split('\0')
        .filter_map(|entry| entry.split('\n').next()?.strip_prefix("submodule."))
        .filter_map(|rest| rest.rsplit_once('.'))
        .any(|(name, _)| valid_submodule_name(name))
}

/// A commit's own `.gitmodules` listing (`config --blob -z --get-regexp ^submodule\.`)
/// maps `path` byte for byte (submodule.c): only a valid name's FIRST `path` value
/// counts, as git keeps the first in a blob, and never one starting with `-`, which git
/// refuses (submodule-config.c). Any valueless `submodule.*` key voids the listing:
/// git stops reading the blob at some of them, before or after the `path`, and this
/// does not tell which, so it proves nothing (an under-read, which keeps the confirm).
fn gitmodules_maps(read: Option<&(i32, String)>, path: &str) -> bool {
    let Some((0, listing)) = read else {
        return false;
    };
    if listing
        .split('\0')
        .any(|entry| entry.starts_with("submodule.") && !entry.contains('\n'))
    {
        return false;
    }
    let mut seen: Vec<&str> = Vec::new();
    for entry in listing.split('\0') {
        let (key, value) = entry
            .split_once('\n')
            .map_or((entry, None), |(key, value)| (key, Some(value)));
        let Some(name) = key
            .strip_prefix("submodule.")
            .and_then(|rest| rest.strip_suffix(".path"))
        else {
            continue;
        };
        if seen.contains(&name) {
            continue;
        }
        seen.push(name);
        if valid_submodule_name(name) && value.is_some_and(|v| v == path && !v.starts_with('-')) {
            return true;
        }
    }
    false
}

/// The `(commit, path)` pairs where a commit records a gitlink on its own side, from
/// `log --format=%x00%H%x09%P --raw --no-abbrev -c` output. A record with no parents is
/// a root commit, which git's range walk never diffs (combine-diff.c); a raw line with
/// n leading colons carries n+1 modes, the last the commit's own (submodule.c); a
/// C-quoted path is a shape this reads no further, so it proves nothing.
fn gitlink_candidates(scan: &str) -> Vec<(&str, &str)> {
    let mut found = Vec::new();
    for record in scan.split('\0').skip(1) {
        let mut lines = record.lines();
        let Some((commit, parents)) = lines.next().and_then(|header| header.split_once('\t'))
        else {
            continue;
        };
        if parents.trim().is_empty() {
            continue;
        }
        for line in lines {
            let colons = line.len() - line.trim_start_matches(':').len();
            let Some((meta, path)) = line[colons..].split_once('\t') else {
                continue;
            };
            if colons > 0 && !path.starts_with('"') && meta.split(' ').nth(colons) == Some("160000")
            {
                found.push((commit, path));
            }
        }
    }
    found
}

/// Whether `upstream..head_sha` holds a commit git's range walk refuses for: a gitlink
/// on the commit's own side at a path the commit's own `.gitmodules` maps. A populated
/// but unmapped gitlink also counts for git and is left unproven here: an under-read,
/// which keeps the confirm. Any failed read proves nothing.
async fn range_proves_a_submodule_change(repo: &str, head_sha: &str, upstream: &str) -> bool {
    let Some((0, scan)) = read_git(
        repo,
        &[
            "log",
            "--format=%x00%H%x09%P",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--no-color",
            "-c",
            "--ignore-submodules=none",
            head_sha,
            "--not",
            upstream,
            "--",
        ],
    )
    .await
    else {
        return false;
    };
    let candidates = gitlink_candidates(&scan);
    for group in proof_groups(&candidates) {
        let commit = group[0].0;
        let listing = read_git(
            repo,
            &[
                "config",
                "--blob",
                &format!("{commit}:.gitmodules"),
                "-z",
                "--get-regexp",
                r"^submodule\.",
            ],
        )
        .await;
        if group
            .iter()
            .any(|(_, path)| gitmodules_maps(listing.as_ref(), path))
        {
            return true;
        }
    }
    false
}

/// The candidates as one run per commit, the first [`GITLINK_PROOF_COMMITS`] runs only.
/// A commit's pairs are adjacent ([`gitlink_candidates`] pushes one record's pairs
/// together) and the walk lists a commit once, so each run is one distinct commit.
fn proof_groups<'s, 'a>(
    candidates: &'s [(&'a str, &'a str)],
) -> impl Iterator<Item = &'s [(&'a str, &'a str)]> {
    candidates
        .chunk_by(|a, b| a.0 == b.0)
        .take(GITLINK_PROOF_COMMITS)
}

/// git's pull rebase base for `fork_point` (builtin/pull.c): the new tip when
/// `merge-base --octopus` of the fork point, the new tip and HEAD prints the fork point
/// itself (git discards a fork point the upstream already holds), else the fork point.
/// `None` when that read answers neither 0 nor 1.
async fn rebase_base(
    repo: &str,
    fork_point: &str,
    new_tip: &str,
    head_sha: &str,
) -> Option<String> {
    match merge_base_verdict(repo, &["--octopus", fork_point, new_tip, head_sha]).await {
        MergeBase::Found(sha) if sha.eq_ignore_ascii_case(fork_point) => Some(new_tip.to_string()),
        MergeBase::Found(_) | MergeBase::Absent => Some(fork_point.to_string()),
        MergeBase::Unknown => None,
    }
}

/// Whether bare `git pull --rebase` provably dies "cannot rebase with locally recorded
/// submodule modifications": builtin/pull.c dies when `submodule.recurse` is on and
/// submodule.c's `submodule_touches_in_range(upstream, HEAD)` finds a configured
/// submodule changed. Every clause must hold, and any failed or unmatched read answers
/// false, keeping the guard's plan or confirm: an over-read here hands git a replay
/// unasked. Both the worktree's `.gitmodules` and HEAD's committed one must configure a
/// submodule: after an app stash git reads HEAD's file, while on the plain route (no
/// stash) git reads the worktree's, so there the HEAD clause is an under-read that may
/// ask where git refuses. `native` is the rebase base from the pre-fetch fork point
/// (the new tip when that fork point is the merge base), git's own range for a bare
/// pull run before this one; the fall-through pull would read its fork point after
/// this fetch, so its range must prove the refusal too.
async fn pull_refuses_submodule_changes(
    repo: &str,
    target: &PullTarget,
    head_sha: &str,
    new_tip: &str,
    native: &str,
) -> bool {
    let recurse = read_git(repo, &["config", "--bool", "submodule.recurse"]).await;
    if !recurse_proven(recurse.as_ref()) {
        return false;
    }
    // An absent worktree `.gitmodules` is doubt: git would fall back to the index or the
    // HEAD blob (submodule-config.c).
    let Some((0, top)) = read_git(repo, &["rev-parse", "--show-toplevel"]).await else {
        return false;
    };
    let gitmodules = std::path::Path::new(top.trim_end_matches(['\r', '\n'])).join(".gitmodules");
    if !gitmodules.is_file() {
        return false;
    }
    let configured = read_git(
        repo,
        &[
            "config",
            "--file",
            &gitmodules.to_string_lossy(),
            "-z",
            "--get-regexp",
            r"^submodule\.",
        ],
    )
    .await;
    if !submodules_configured(configured.as_ref()) {
        return false;
    }
    // The probed sha, never the word `HEAD`, which may have moved since it was read.
    let committed = read_git(
        repo,
        &[
            "config",
            "--blob",
            &format!("{head_sha}:.gitmodules"),
            "-z",
            "--get-regexp",
            r"^submodule\.",
        ],
    )
    .await;
    if !submodules_configured(committed.as_ref()) {
        return false;
    }
    // git's fork-point read names the branch, so a tag sharing its name would give git
    // another fork point than HEAD's.
    if !rev_parse(repo, &target.branch)
        .await
        .is_some_and(|sha| sha.eq_ignore_ascii_case(head_sha))
    {
        return false;
    }
    // git's pull reads its fork point before its own fetch, so the guard's fork point is
    // git's for every local upstream. Under a `[remote "."]` refspec that writes
    // `refs/heads/`, git's merge head (and HEAD, when the checked-out branch is the
    // destination) are taken after that fetch: `native`, used here too, may then differ
    // from git's range (a refspec that writes neither HEAD nor the upstream's ref leaves
    // them equal), and for a checked-out destination its empty range never proves git's
    // refusal.
    // An untracked target has no fork point for git's pull to read (its `upstream_ref`
    // would name the local branch).
    let fall_through = if target.remote == "." || !target.tracked {
        native.to_string()
    } else {
        let args = ["--fork-point", target.upstream_ref.as_str(), head_sha];
        match merge_base_verdict(repo, &args).await {
            MergeBase::Absent => new_tip.to_string(),
            MergeBase::Found(fork_point) => {
                match rebase_base(repo, &fork_point, new_tip, head_sha).await {
                    Some(base) => base,
                    None => return false,
                }
            }
            MergeBase::Unknown => return false,
        }
    };
    if !range_proves_a_submodule_change(repo, head_sha, native).await {
        return false;
    }
    fall_through.eq_ignore_ascii_case(native)
        || range_proves_a_submodule_change(repo, head_sha, &fall_through).await
}

/// The commits in `new_tip..fork_point` — reachable from the fork point the upstream's
/// reflog still remembers, but not from the new tip: exactly what
/// `rebase --onto <new tip> <fork point>` takes off the branch.
///
/// Reconciled against `rev-list --count` over the same range, because every way
/// this can go wrong is silent: a record the parser skips shrinks the drop set,
/// and a set that shrinks to empty stands the guard down into the vaporize it
/// exists to prevent.
async fn dropped_commits(
    repo: &str,
    new_tip: &str,
    fork_point: &str,
) -> AppResult<Vec<DroppedCommit>> {
    let out = run_git(
        Some(repo),
        &[
            "log",
            "--format=%H%x00%s%x00%an%x00%aI",
            &format!("{new_tip}..{fork_point}"),
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    reconcile_dropped(
        parse_dropped(&out.stdout_lossy()),
        rev_list_count(repo, new_tip, fork_point).await,
    )
}

/// Refuse unless the parsed commits account for every commit in the range. Fails
/// CLOSED — an under-reported set is worse than a refusal, because the user would
/// approve a drop that takes more than it named.
fn reconcile_dropped(
    parsed: Vec<DroppedCommit>,
    counted: Option<usize>,
) -> AppResult<Vec<DroppedCommit>> {
    if counted != Some(parsed.len()) {
        return Err(AppError::Command(COMMITS_AT_RISK_UNREAD.to_string()));
    }
    Ok(parsed)
}

/// The refusal when the set of commits a pull could rewrite away is unknown: the drop
/// set did not reconcile, the read that places the rebase base failed, or the
/// merge-base read failed (whether the pull would replay the whole branch or drop
/// commits hangs on it).
const COMMITS_AT_RISK_UNREAD: &str = "could not enumerate the commits at risk — pull again";

/// One commit per line, four NUL-separated fields. A short record is skipped
/// rather than half-filled: these commits are named to the user, and a blank
/// author or date would read as fact. [`reconcile_dropped`] is what keeps a skip
/// from passing as a smaller drop set.
fn parse_dropped(stdout: &str) -> Vec<DroppedCommit> {
    stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| {
            let mut parts = line.split('\0');
            Some(DroppedCommit {
                sha: parts.next()?.to_string(),
                subject: parts.next()?.to_string(),
                author: parts.next()?.to_string(),
                author_date: parts.next()?.to_string(),
            })
        })
        .collect()
}

/// A stand-down after the probe's fetch: the branch is re-checked first, since a switch
/// at any point after the fetch would hand bare `git pull --rebase` a branch this
/// guard never examined. Every post-fetch `Ok(None)` in [`probe`] and
/// [`replay_refusal`] goes through here; their refusals of git's own cases and of an
/// unproven head go through [`refuse_after_fetch`].
async fn stand_down(repo: &str, target: &PullTarget) -> AppResult<Option<PullPlan>> {
    ensure_branch_current(repo, &target.branch).await?;
    Ok(None)
}

/// A refusal after the probe's fetch, re-checking the branch first as [`stand_down`]
/// does, so a switch during the fetch keeps its own sentence.
async fn refuse_after_fetch(
    repo: &str,
    target: &PullTarget,
    refusal: AppError,
) -> AppResult<Option<PullPlan>> {
    ensure_branch_current(repo, &target.branch).await?;
    Err(refusal)
}

/// git's own line for a rebase pull whose fetch marked two or more merge heads
/// (builtin/pull.c, a `die`, so exit 128).
pub(crate) const SEVERAL_MERGE_HEADS_REFUSAL: &str = "fatal: Cannot rebase onto multiple branches.";

/// git's own line for a rebase pull over a range that records a configured submodule
/// change while `submodule.recurse` is on (builtin/pull.c, a `die`).
pub(crate) const SUBMODULE_CHANGES_REFUSAL: &str =
    "fatal: cannot rebase with locally recorded submodule modifications";

/// One of git's own refusal lines as git reports it.
fn git_refusal(line: &str) -> AppError {
    AppError::Git {
        code: 128,
        stderr: line.to_string(),
    }
}

/// The merge-base read's verdict for [`probe`]: the shared commit, `None` for git's own
/// "none" (unrelated histories), and a refusal for any other outcome, since whether the
/// pull would replay the whole branch or drop commits hangs on it.
fn related_base(read: MergeBase) -> AppResult<Option<String>> {
    match read {
        MergeBase::Found(sha) => Ok(Some(sha)),
        MergeBase::Absent => Ok(None),
        MergeBase::Unknown => Err(AppError::Command(COMMITS_AT_RISK_UNREAD.to_string())),
    }
}

/// Phase A: read the fork point, fetch, then compute the verdict. Touches nothing the user
/// owns — no stash, no ref of theirs — so a would-drop refusal leaves the tree exactly as
/// it found it. `None` stands the guard down: the branch was switched since `resolve` saw
/// it, a fetch refspec of a remote other than `.` can write into `refs/heads/`
/// ([`FetchScope::Heads`]), HEAD fails to rev-parse, or, with a merge base, the fork-point
/// read finds none or answers neither way. It also stands down where git refuses by
/// itself, so git's own refusal reaches the user: [`merge_head`] finds no for-merge
/// record, or, outside the Heads scope (below), a gone local upstream with at most one
/// distinct merge entry read. A local upstream with a later merge entry that differs from
/// the first stands down too, before any plan or question, since git counts the heads
/// those entries name and decides itself whether to refuse or rebase, unless the `.`
/// remote's fetch scope is Heads: a `.` fetch refspec whose destination can cover
/// `refs/heads/` or names no `refs/` path, or an unread remote listing. Git's own fetch
/// may then force-update a local branch before git decides, and where that branch holds
/// commits the refspec's source lacks (the checked-out branch included) those commits
/// leave it; the identity wildcard moves no ref, and without the force marker git rejects
/// an update that would drop commits unless `fetch.showForcedUpdates` is false. Because
/// standing down would hand git that fetch, the tip's plan stands for the whole class
/// while the tip resolves; one that shares the branch's history but has no readable fork
/// point stands down as above and git's fetch runs (a recorded limit). With the tip gone a
/// Heads local upstream stands down at any entry count, one entry included, and git's own
/// fetch then runs before git refuses or rebases, so it may take commits off a local
/// branch (a recorded limit), a refusal for a gone entry included. Where git refuses after
/// a fetch the app already made, it refuses with git's own line instead of a second fetch:
/// two or more merge heads, either with one at the tracking tip ([`several_merge_heads`])
/// or with none of them the first merge entry's ([`several_attributed`]), and a range git
/// scans that records a configured submodule change ([`pull_refuses_submodule_changes`]).
/// One fetched record a merge entry claims ([`attribute`]) is the head with the tracking
/// ref gone, and also while it resolves when a later entry claims the record and the first
/// does not; the plan and any refusal then name `<remote>/<its name>`. With the tracking
/// ref gone any other record set, or an unread `FETCH_HEAD`, refuses with
/// [`COMMITS_AT_RISK_UNREAD`]. A merge-base read that answers neither 0 nor 1 refuses
/// ([`related_base`]). With no merge base, a fork point gives a promptless plan, and an
/// absent or unreadable one the count [`replay_refusal`] names; nothing to replay stands
/// down. A switch or a moved tip DURING the fetch errors instead (see the two-read
/// paragraph below). An untracked target reads no fork point and no tip, as git's pull
/// reads none without a tracking ref: its records alone decide, so a related head stands
/// down.
///
/// The fork point is read BEFORE the fetch, as git's own pull does (builtin/pull.c),
/// since the fetch can move the tracking ref off the only evidence git had; it is read
/// for HEAD's sha where pull passes the branch's short name, which a same-named tag
/// shadows (see the HEAD-sha comment in the body). Against a read taken after it: the
/// same answer changes nothing; found before and absent after (a tracking ref with no
/// reflog) asks about the drop instead of letting a bare pull drop it unasked; absent
/// before and found after (the fetched tip is already in HEAD) stands down to a bare pull
/// that has nothing to do; found before and equal to the merge base, or an ancestor of the
/// new tip, is discarded, as git does ([`rebase_base`]), so the base is the new tip and
/// nothing drops; unreadable stands down when the histories share a commit and asks when
/// they do not.
///
/// The fetch takes one of two forms. On a remote whose refspecs write only into
/// `refs/remotes/` it is `--prune --no-prune-tags`: an upstream branch deleted on the
/// forge then stops resolving, rather than leaving a stale tip the rebase would report
/// success against where bare git refuses ("no such ref was fetched"), while a
/// `fetch.pruneTags` user's local tags stay (bare pull deletes them under a prune
/// config, measured, git 2.51.1: a transfer this guard introduced is not where a user
/// should lose refs). On any other remote (an explicit `refs/tags/*` spec, which
/// `--no-prune-tags` cannot cover, or a custom namespace) it is
/// `--no-prune --no-prune-tags`, and a deleted upstream shows as zero for-merge records.
///
/// This phase holds the NETWORK domain and nothing else, so a transfer running for
/// its whole budget never stalls staging or a commit; the caller takes the working
/// tree afterwards, for the local half alone. Every step uses the lock-free runners,
/// since `run_git_mutating*` would re-acquire a domain held here and deadlock.
///
/// The network hold spans the fetch AND the plan's reads, so the whole verdict rests
/// on ONE snapshot of the tracking refs: the background auto-fetch shares that domain
/// and would otherwise be free to move them between the fetch and the revs read off
/// it. `branch_tip` is what the caller's [`ensure_pin_current`] re-checks before any
/// of these SHAs are acted on.
///
/// The branch is read for currency before and after the fetch, because the working
/// tree is deliberately not held across a transfer that may run for `NETWORK_TIMEOUT`.
/// The read BEFORE the fetch stands down: nothing has happened yet, so bare `git pull`
/// on the newly-current branch is the right answer. Every read AFTER it (right after
/// the fetch, in each post-fetch stand-down, and after every rev the plan rests on)
/// REFUSES instead — a fall-through there would run bare `git pull --rebase` on a
/// branch this guard never examined (the vaporize it exists to prevent), and the
/// autostash core would have stashed the user's tree to do it.
pub(crate) async fn probe(
    state: &AppState,
    repo: &str,
    target: &PullTarget,
    cred: &[String],
) -> AppResult<Option<PullPlan>> {
    // Best-effort currency, checked before anything is planned: a switch since
    // `resolve` would compute `base..HEAD` for the wrong branch, and the would-drop
    // refusal is raised before any working-tree check could catch it. The WT phase's
    // `ensure_pin_current` stays the authority.
    if current_branch(repo).await.as_deref() != Some(target.branch.as_str()) {
        return Ok(None);
    }
    // A destination that can cover a checked-out branch makes the guard's fetch refuse
    // where bare pull's `--update-head-ok` gets through, a flag the probe must never
    // adopt (a fetch free to move checked-out refs invalidates the pinned tips), so
    // those remotes stand down BEFORE the fetch. Any other destination outside
    // `refs/remotes/` fetches with `--no-prune`, since a prune would delete real local refs.
    // The local upstream fetches nothing here and its scope reaches only [`merge_head`]:
    // under Heads git's own fetch may force-update a local branch and take commits off it,
    // and standing down would hand git that fetch.
    let scope = fetch_scope(repo, target.remote.as_str()).await;
    if scope == FetchScope::Heads && target.remote != "." {
        return Ok(None);
    }
    let prune = if scope == FetchScope::Other {
        "--no-prune"
    } else {
        "--prune"
    };
    // ONE network hold spanning the pre-fetch reads, the fetch AND every read below it:
    // the verdict is only sound on the refs this fetch produced, and the background
    // auto-fetch runs in this same domain — released in between, it can move
    // `refs/remotes/<remote>/<branch>` under the reads and the plan then mixes two
    // snapshots. `None` for a local upstream, which reads no remote-tracking ref.
    let _net_guard = match target.remote.as_str() {
        "." => None,
        _ => {
            let network = state.network_lock(repo).await;
            Some(acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, "a pull").await?)
        }
    };
    // The local side of every rev is HEAD's sha, not the branch NAME: rev-parse
    // resolves `refs/tags/<n>` ahead of `refs/heads/<n>`, so a tag sharing the branch's
    // name would silently answer for it. `ensure_pin_current` is what makes HEAD
    // provably this branch, at this tip, before any of these SHAs is acted on.
    let Some(head_pre) = rev_parse(repo, "HEAD").await else {
        return Ok(None);
    };
    // An untracked target has no tracking ref, so git's pull reads no fork point, and its
    // `upstream_ref` is a merge entry that resolves as the local branch: never a rev.
    let fork_point = if target.tracked {
        merge_base_verdict(
            repo,
            &["--fork-point", &target.upstream_ref, head_pre.as_str()],
        )
        .await
    } else {
        MergeBase::Absent
    };
    if target.remote != "." {
        // A URL-valued remote is the checked-out branch's, which git's fetch takes as its
        // default: naming none keeps the value off argv and writes the same records. It
        // never prunes, since a fetch naming no remote goes wherever that default points
        // (every remote under `fetch.all`), and those scopes were never read.
        let named = ["fetch", prune, "--no-prune-tags", target.remote.as_str()];
        let argv: &[&str] = if target.url_valued {
            &["fetch", "--no-prune", "--no-prune-tags"]
        } else {
            &named
        };
        let out = run_git_with_creds_once(repo, cred, argv, NETWORK_TIMEOUT).await?;
        if out.code != 0 {
            return Err(AppError::Git {
                code: out.code,
                stderr: out.full_failure_text(),
            });
        }
    }
    // A switch during the fetch, checked before anything is read off it: every later
    // stand-down would otherwise run bare `git pull --rebase` on that other branch.
    ensure_branch_current(repo, &target.branch).await?;
    let Some(branch_tip) = rev_parse(repo, "HEAD").await else {
        return stand_down(repo, target).await;
    };
    let tip = if target.tracked {
        rev_parse(repo, &target.upstream_ref).await
    } else {
        None
    };
    // Only this fetch's own records prove anything; a local upstream fetches nothing,
    // so it reads none, and its merge entries alone tell whether git counts the heads.
    // Every view of the merge list comes from this ONE listing read (one spawn).
    let listing = merge_listing(repo, &target.branch).await;
    let entries = record_entries(listing.as_deref());
    let fetch_head = if target.remote == "." {
        None
    } else {
        Some(read_fetch_head(repo).await.ok())
    };
    let records = match &fetch_head {
        None => local_upstream_records(listing.as_deref()),
        Some(None) => Records::Unread,
        Some(Some(text)) => Records::Read(text),
    };
    let (new_tip, renamed) = match merge_head(scope, records, &entries, tip) {
        MergeHead::StandDown => return stand_down(repo, target).await,
        MergeHead::Refuse(Refused::Several) => {
            let refusal = git_refusal(SEVERAL_MERGE_HEADS_REFUSAL);
            return refuse_after_fetch(repo, target, refusal).await;
        }
        MergeHead::Refuse(Refused::Unproven) => {
            let refusal = AppError::Command(COMMITS_AT_RISK_UNREAD.to_string());
            return refuse_after_fetch(repo, target, refusal).await;
        }
        MergeHead::Tip(tip) => (tip, None),
        MergeHead::Fetched { sha, name } => (
            sha.to_string(),
            Some(PullTarget {
                branch: target.branch.clone(),
                upstream_ref: target.upstream_ref.clone(),
                upstream: upstream_display(&target.remote, target.url_valued, name),
                remote: target.remote.clone(),
                tracked: target.tracked,
                url_valued: target.url_valued,
            }),
        ),
    };
    // The plan and any refusal name the branch whose commit is the head.
    let target = renamed.as_ref().unwrap_or(target);
    // A fork point measured for one HEAD is no verdict for another.
    if !branch_tip.eq_ignore_ascii_case(&head_pre) {
        return Err(AppError::Command(TIP_MOVED_DURING_FETCH.to_string()));
    }
    let merge_base = merge_base_verdict(repo, &["HEAD", &new_tip]).await;
    let Some(merge_base) = related_base(merge_base)? else {
        return replay_refusal(repo, target, fork_point, branch_tip, new_tip).await;
    };
    // No fork point, no hazard: the vaporize needs a fork-point verdict to happen
    // at all. Standing down leaves bare pull to pick its own base rather than
    // handing a criss-cross history a different one than pull would have used.
    let MergeBase::Found(fork_point) = fork_point else {
        return stand_down(repo, target).await;
    };
    // A fork point equal to the merge base drops nothing: the overwhelmingly common
    // case, and the one that must stay promptless. git discards such a fork point, since
    // it is the octopus base of itself, the new tip and HEAD, and rebases from the new
    // tip, so a commit whose change the upstream already holds is skipped. Otherwise
    // git's rule places the base.
    let base = if fork_point == merge_base {
        new_tip.clone()
    } else {
        match rebase_base(repo, &fork_point, &new_tip, &branch_tip).await {
            Some(base) => base,
            None => return Err(AppError::Command(COMMITS_AT_RISK_UNREAD.to_string())),
        }
    };
    if pull_refuses_submodule_changes(repo, target, &branch_tip, &new_tip, &base).await {
        let refusal = git_refusal(SUBMODULE_CHANGES_REFUSAL);
        return refuse_after_fetch(repo, target, refusal).await;
    }
    let drop = if base == fork_point && fork_point != merge_base {
        let commits = dropped_commits(repo, &new_tip, &fork_point).await?;
        (!commits.is_empty()).then(|| DropSet {
            merge_base: merge_base.clone(),
            fork_point: fork_point.clone(),
            commits,
        })
    } else {
        None
    };
    // Currency again, after EVERY rev above: the transfer and these reads all ran with
    // no working-tree hold, and a switch anywhere in that window leaves the SHAs
    // describing one branch while the plan names another — the would-drop refusal is
    // raised before any working-tree check, so it would name the wrong commits.
    ensure_branch_current(repo, &target.branch).await?;

    Ok(Some(PullPlan {
        branch: target.branch.clone(),
        upstream: target.upstream.clone(),
        branch_tip,
        new_tip,
        base,
        drop,
    }))
}

/// The network phase of a PLAIN (merge / fast-forward) pull: one fetch under the
/// network domain alone, with everything the local half needs pinned off it.
///
/// `None` stands the split phases down and the caller runs [`fallback_pull`] — for a
/// target `resolve` won't answer for (detached HEAD, no upstream, a tree mid-op,
/// whose own git wording is what the user knows), for a local-branch upstream
/// (nothing to transfer), for config the local half cannot honor
/// ([`plain_pull_config_stands_down`]), and when the fetch leaves no usable snapshot.
pub(crate) async fn pin_plain_pull(
    state: &AppState,
    repo: &str,
    ff_only: bool,
) -> AppResult<Option<PlainPull>> {
    let Some(target) = resolve(repo).await? else {
        return Ok(None);
    };
    // An untracked target has no tip to pin: the fallback's fetch and its records decide.
    if target.remote == "."
        || !target.tracked
        || plain_pull_config_stands_down(repo, &target.remote, !ff_only).await
    {
        return Ok(None);
    }
    // Shells out to git and the forge CLI — resolved before any lock, as the
    // autostash compounds do.
    let cred = credentials(repo, &target).await?;
    let Some(pinned) = fetch_and_pin(state, repo, &target, &cred).await? else {
        return Ok(None);
    };
    Ok(Some(PlainPull {
        target,
        pinned,
        ff_only,
    }))
}

/// Whether config makes the split phases behave differently from bare `git pull`, in
/// which case the caller hands the pull back to bare `git pull` rather than quietly
/// changing what it does. `merge_mode` gates the keys only a merge can trip.
///
/// Every read is independent and each is a `git` spawn, which is not cheap on
/// Windows, so they go out together and one combined verdict decides — the whole
/// check sits in front of the transfer on every plain pull.
async fn plain_pull_config_stands_down(repo: &str, remote: &str, merge_mode: bool) -> bool {
    let (recurse, pull_only, outside_remotes) = tokio::join!(
        // `submodule.recurse`: bare pull updates submodule worktrees for these modes,
        // and the guard's measured parity step covers rebase only.
        submodule_recurse(repo),
        pull_only_keys_set(repo, merge_mode),
        // A refspec writing outside `refs/remotes/` puts real local refs in reach of the
        // fetch's `--prune`, and a `refs/heads/` destination can additionally make the
        // fetch refuse ("refusing to fetch into branch"). Over-approximated on purpose.
        fetch_scope(repo, remote),
    );
    recurse || pull_only || outside_remotes != FetchScope::Tracking
}

/// Whether `pull.ff` is set in merge mode, which stands the split path down: `git merge`
/// never reads it, so the split merge could not honour it. `--ff-only` mode passes its
/// own flag on both sides, which overrides `pull.ff`, so it probes nothing. In
/// `--ff-only` mode under `pull.rebase=true` the two sides differ on a dirty tree only:
/// bare pull refuses before its fetch, while `merge --ff-only` fast-forwards and keeps an
/// edit the fast-forward does not overwrite (measured, git 2.51.1).
async fn pull_only_keys_set(repo: &str, merge_mode: bool) -> bool {
    merge_mode && config_is_set(repo, "pull.ff").await
}

/// Whether `key` is set at ALL, in any scope — the test for the tri-state and
/// free-form keys where the value is irrelevant and a `--bool` read would collapse
/// `only` into false. `--get` exits 1 when the key is unset. An unrunnable probe
/// reads as set, so doubt stands the split phases down rather than acting.
async fn config_is_set(repo: &str, key: &str) -> bool {
    run_git_raw(Some(repo), &["config", "--get", key], DEFAULT_TIMEOUT)
        .await
        .map_or(true, |out| out.code == 0)
}

/// Where a remote's fetch refspecs write, ordered by how far a guard fetch must stay
/// from them; a remote takes its highest destination's class.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum FetchScope {
    /// Only `refs/remotes/`, the line a pruning fetch is safe inside.
    Tracking,
    /// Outside both (tags, custom namespaces): a prune would delete real local refs
    /// the remote never had (measured, git 2.51.1, a hand-made `refs/custom/mine-only`),
    /// so a guard fetch there passes `--no-prune`.
    Other,
    /// Can cover `refs/heads/`, or names no `refs/` path: a checked-out destination
    /// makes the guard's fetch refuse ("refusing to fetch into branch") where bare
    /// pull's `--update-head-ok` gets through, so no guard fetch runs.
    Heads,
}

/// One refspec's class. A leading `+` is the force marker and the destination is the
/// half after `:`; a refspec with no `:` (a negative refspec, a fetch-only ref) writes
/// nowhere local, measured: git rejects a destination on a negative refspec. An empty
/// destination is git's "do not store", which writes nowhere local either.
fn refspec_scope(spec: &str) -> FetchScope {
    let Some((_, dst)) = spec.trim().trim_start_matches('+').split_once(':') else {
        return FetchScope::Tracking;
    };
    if dst.is_empty() || dst.starts_with("refs/remotes/") {
        return FetchScope::Tracking;
    }
    let (stem, wildcard) = match dst.split_once('*') {
        Some((stem, _)) => (stem, true),
        None => (dst, false),
    };
    if !dst.starts_with("refs/")
        || stem.starts_with("refs/heads/")
        || (wildcard && "refs/heads/".starts_with(stem))
    {
        FetchScope::Heads
    } else {
        FetchScope::Other
    }
}

/// The class of `remote`'s `fetch` records: none writes nowhere; an unread listing is a
/// config git could not read, which proves nothing and so answers the strictest class.
fn fetch_scope_of(records: Option<&[RemoteRecord]>, remote: &str) -> FetchScope {
    let Some(records) = records else {
        return FetchScope::Heads;
    };
    records
        .iter()
        .filter(|r| r.key == RemoteKey::Fetch && r.remote == remote)
        .map(|r| refspec_scope(&r.value))
        .max()
        .unwrap_or(FetchScope::Tracking)
}

/// [`fetch_scope_of`] over [`remote_records`], whose argv names no remote: `remote` may
/// be a URL.
async fn fetch_scope(repo: &str, remote: &str) -> FetchScope {
    fetch_scope_of(remote_records(repo).await.as_deref(), remote)
}

/// Whether [`fetch_scope`] classes `remote` as [`FetchScope::Heads`], for fixtures
/// outside this module.
#[cfg(test)]
pub(crate) async fn fetch_scope_is_heads(repo: &str, remote: &str) -> bool {
    fetch_scope(repo, remote).await == FetchScope::Heads
}

/// The guard's own fetch, with the local half's inputs read under the SAME network
/// hold — the one-snapshot invariant [`probe`] documents, for the modes that need no
/// fork-point verdict. `None` when that snapshot is incomplete: an upstream branch
/// deleted on the forge stops resolving once the fetch prunes it, and the caller's
/// bare `git pull` then answers in git's own words ("no such ref was fetched"). The
/// flags are [`probe`]'s, for the same reasons: branches pruned, local tags kept.
async fn fetch_and_pin(
    state: &AppState,
    repo: &str,
    target: &PullTarget,
    cred: &[String],
) -> AppResult<Option<PinnedFetch>> {
    let network = state.network_lock(repo).await;
    let _net_guard = acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, "a pull").await?;
    let out = run_git_with_creds_once(
        repo,
        cred,
        &[
            "fetch",
            "--prune",
            "--no-prune-tags",
            target.remote.as_str(),
        ],
        NETWORK_TIMEOUT,
    )
    .await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    let Some(new_tip) = rev_parse(repo, &target.upstream_ref).await else {
        return Ok(None);
    };
    let Some(merge_source) = fetch_head_record(repo, &new_tip).await else {
        return Ok(None);
    };
    Ok(Some(PinnedFetch {
        new_tip,
        merge_source,
    }))
}

/// The `FETCH_HEAD` record this fetch wrote for `new_tip` — the for-merge line (an
/// EMPTY second field; every other ref the refspec brought carries `not-for-merge`),
/// which is what `git fmt-merge-msg` turns into pull's own merge subject.
///
/// `None` unless there is EXACTLY ONE for-merge record, it names `new_tip` and the
/// decode left it whole ([`lossless_record`]): a branch with several
/// `branch.<b>.merge` entries gets an OCTOPUS merge from bare pull, which one pinned
/// record cannot reproduce. A file that can't be read is `None` too.
///
/// Read here rather than at merge time because `FETCH_HEAD` holds only the LAST
/// fetch, as [`read_fetch_head`] says.
async fn fetch_head_record(repo: &str, new_tip: &str) -> Option<String> {
    let text = read_fetch_head(repo).await.ok()?;
    let for_merge: Vec<&str> = text
        .lines()
        .filter(|line| line.split('\t').nth(1) == Some(""))
        .collect();
    match for_merge.as_slice() {
        [record] if record.split('\t').next() == Some(new_tip) && lossless_record(record) => {
            Some((*record).to_string())
        }
        _ => None,
    }
}

/// This checkout's `FETCH_HEAD`, decoded lossily: a ref name need not be UTF-8, and one
/// such record must not hide the others. A failed path read or file read is `Err`. It
/// holds only the LAST fetch: it is per-worktree (measured, git 2.51.1 — a linked
/// worktree's own `--git-path FETCH_HEAD` sits under `worktrees/<id>/`), and this
/// checkout's background auto-fetch rewrites its copy. `--git-path` answers relative to
/// the child's cwd, so the path is resolved against `repo` rather than this process's
/// own working directory.
async fn read_fetch_head(repo: &str) -> AppResult<String> {
    let out = run_git_raw(
        Some(repo),
        &["rev-parse", "--git-path", "FETCH_HEAD"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    let stdout = out.stdout_lossy();
    let rel = std::path::Path::new(stdout.trim_end_matches(['\r', '\n']));
    let path = if rel.is_absolute() {
        rel.to_path_buf()
    } else {
        std::path::Path::new(repo).join(rel)
    };
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
}

/// The commit `FETCH_HEAD`'s for-merge record names (the file keeps what the last fetch
/// that wrote it left, so it is a failed bare pull's only when no fetch has written it
/// since), when that file holds exactly one for-merge record and that record peels to the
/// commit `upstream_ref` peels to; `None` for zero or several records, an unread file, a
/// record or ref that is no commit, or another commit. Both sides are peeled: a record of
/// an annotated tag holds the tag object's id, never its commit's.
pub(crate) async fn sole_fetched_upstream(repo: &str, upstream_ref: &str) -> Option<String> {
    let text = read_fetch_head(repo).await.ok()?;
    let [sha] = for_merge_shas(&text)[..] else {
        return None;
    };
    let fetched = rev_parse(repo, sha).await?;
    let upstream = rev_parse(repo, upstream_ref).await?;
    fetched.eq_ignore_ascii_case(&upstream).then_some(fetched)
}

/// Refuse unless HEAD is still the branch the network phase ran against — the branch
/// every pinned SHA was read for. The TIP is deliberately not checked here: nothing
/// the plain local half does depends on it (there is no fork-point verdict), merging
/// the pinned tip onto a HEAD the user just advanced is what a fresh pull would do,
/// and refusing that would defeat the concurrency this split exists to allow.
///
/// [`probe`] closes with this too: a branch SWITCH after its reads invalidates
/// everything the plan names. Its tip is checked once, right after the fetch, since the
/// fork point it read before the fetch is a verdict for that tip alone.
///
/// Deliberately NOT [`PULL_DECISION_STALE`]: that marker keys the frontend's
/// stale-decision flow, which has an answer to re-ask.
async fn ensure_branch_current(repo: &str, branch: &str) -> AppResult<()> {
    if current_branch(repo).await.as_deref() != Some(branch) {
        return Err(AppError::Command(
            "The checked-out branch changed while this pull was fetching — pull again to see where it stands."
                .to_string(),
        ));
    }
    Ok(())
}

/// [`ensure_branch_current`] plus the tip, for the rebase arms: their fork-point
/// verdict and the base it replays from are only sound on the HEAD the probe measured
/// them against. A refusal rather than a fall-through to bare `git pull --rebase`,
/// which would hand the fork-point verdict back to git and reopen the vaporize this
/// module exists to prevent.
async fn ensure_pin_current(repo: &str, branch: &str, branch_tip: &str) -> AppResult<()> {
    let head_branch = current_branch(repo).await;
    let head = rev_parse(repo, "HEAD").await.unwrap_or_default();
    if head_branch.as_deref() != Some(branch) || !head.eq_ignore_ascii_case(branch_tip) {
        return Err(AppError::Command(TIP_MOVED_DURING_FETCH.to_string()));
    }
    Ok(())
}

/// The rebase arms' refusal when HEAD's branch or tip is no longer the one the probe
/// measured, from [`probe`] after its fetch and from [`ensure_pin_current`].
const TIP_MOVED_DURING_FETCH: &str =
    "The branch or its tip moved while this pull was fetching — pull again to see where it stands.";

/// `git merge` argv for the local half of a plain pull, on the pinned tip and never
/// a ref name. Fast-forward-only mode passes no message: it advances HEAD, or under a
/// never-fast-forward strategy that still merges (`ours` at the pull sites) git words the
/// commit by sha. Merge mode spells bare pull's own message through
/// [`crate::git::ops::merge_message`] over the record the fetch wrote, so git's URL
/// rendering (trailing `.git` stripped, credentials anonymized), its `into <branch>`
/// rule and its shortlog are git's own. `--no-log` rides only with that `-F`, whose file
/// the caller holds until the merge returns; when the builder leaves the wording to git,
/// neither is passed. A failed read or write fails the pull before anything merges.
///
/// `autostash` is the flag to carry, or `None` for none at all — the same translation
/// [`rebase_argv`] takes, since `git merge` reads `pull.autoStash` no more than
/// `git rebase` does.
async fn plain_merge_argv(
    repo: &str,
    plain: &PlainPull,
    autostash: Option<&str>,
) -> AppResult<(Vec<String>, Option<MergeMessageFile>)> {
    let mut argv = vec!["merge".to_string(), "--no-overwrite-ignore".to_string()];
    argv.extend(autostash.map(str::to_string));
    if plain.ff_only {
        argv.push("--ff-only".to_string());
        argv.push(plain.pinned.new_tip.clone());
        return Ok((argv, None));
    }
    let message = crate::git::ops::merge_message(repo, &plain.pinned.merge_source).await?;
    match &message {
        Some(file) => argv.extend([
            "--no-log".to_string(),
            "--no-edit".to_string(),
            "-F".to_string(),
            file.arg(),
        ]),
        None => argv.push("--no-edit".to_string()),
    }
    argv.push(plain.pinned.new_tip.clone());
    Ok((argv, message))
}

/// Run the pinned merge under the hold the caller already owns.
///
/// `WORKTREE_OP_TIMEOUT`, not the default: the incoming delta after a long-offline
/// pull is checkout-scale work, and a kill mid-checkout leaves a torn tree and a
/// stranded `index.lock` rather than a slow pull.
async fn run_pinned_merge(repo: &str, argv: &[String]) -> AppResult<crate::git::runner::GitOutput> {
    run_git_raw(
        Some(repo),
        &argv.iter().map(String::as_str).collect::<Vec<_>>(),
        WORKTREE_OP_TIMEOUT,
    )
    .await
}

/// Run one guarded rebase replay under the hold the caller already owns.
///
/// `WORKTREE_OP_TIMEOUT`, as [`run_pinned_merge`]: a replay rewrites the tree once per
/// commit, and a kill mid-replay leaves a paused rebase and a stranded `index.lock`
/// rather than a slow pull.
async fn run_rebase(repo: &str, argv: &[&str]) -> AppResult<crate::git::runner::GitOutput> {
    run_git_raw(Some(repo), argv, WORKTREE_OP_TIMEOUT).await
}

/// Refuses a pull over a junction that its merge of `tip` would write through, or the stash
/// around it: the caller's own when `stashes`, else the one that git's settings ask for. None =
/// nothing is incoming.
async fn refuse_over_links(repo: &str, tip: Option<(&str, Ff)>, stashes: bool) -> AppResult<()> {
    let merge = tip.map(|(from, ff)| Writes::Merge {
        from,
        ff,
        recurses: true,
    });
    if !stashes {
        return refuse_stashing(repo, "Pull", merge.as_slice(), OwnStash::PullMerge).await;
    }
    let writes: Vec<_> = [Writes::STASH_PUSH].into_iter().chain(merge).collect();
    junction_guard::refuse(repo, "Pull", &writes).await
}

/// What the merge of `plain` says of fast-forwarding, with `word` as its `[ff]` one.
fn ff_of(plain: &PlainPull, word: Option<&str>) -> Ff {
    match word {
        Some("--no-ff") => Ff::Never,
        None if !plain.ff_only => Ff::Unsaid,
        _ => Ff::Can,
    }
}

/// What a pull's rebase onto `new_tip` of the commits after `base` writes.
fn replay<'a>(new_tip: &'a str, base: &'a str) -> Writes<'a> {
    Writes::Rebase {
        onto: new_tip,
        upstream: base,
        recurses: true,
    }
}

/// The local half of a plain pull for the non-autostash core: the first point at
/// which a pull touches the working tree at all.
pub(crate) async fn merge_pinned(state: &AppState, repo: &str, plain: &PlainPull) -> AppResult<()> {
    let domain = state.working_tree_lock(repo).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    ensure_branch_current(repo, &plain.target.branch).await?;
    match ignored_guard::pull_can_merge(repo, &plain.pinned.new_tip, plain.ff_only).await? {
        ignored_guard::PullMerge::Check => {
            let tip = (plain.pinned.new_tip.as_str(), ff_of(plain, None));
            refuse_over_links(repo, Some(tip), false).await?;
            let paths = ignored_files_in_the_way(repo, &plain.pinned.new_tip, WORKTREE_OP_TIMEOUT)
                .await
                .map_err(|e| ignored_guard::check_failed("Pull", e))?;
            if !paths.is_empty() {
                return Err(ignored_guard::pull_refusal(&paths));
            }
        }
        ignored_guard::PullMerge::UpToDate => {}
        ignored_guard::PullMerge::Diverged => return Err(diverged_pull_refusal(repo, plain).await),
        ignored_guard::PullMerge::Subtree => return Err(ignored_guard::subtree_refusal("Pull")),
    }
    let (argv, _message) = plain_merge_argv(repo, plain, plain_autostash_flag(repo).await).await?;
    let already_unmerged = crate::git::ops::unmerged_paths(repo).await;
    let out = run_pinned_merge(repo, &argv).await?;
    if out.code != 0 {
        return Err(pinned_merge_failure(
            repo,
            plain,
            &already_unmerged,
            out.code,
            out.full_failure_text(),
        )
        .await);
    }
    Ok(())
}

/// The refusal line a failed pinned merge is read for: in `--ff-only` mode git's
/// fast-forward line when the report carries it (mergeoptions allowing unrelated
/// histories get past git's own unrelated check), else the unrelated line.
fn pinned_refusal(ff_only: bool, failure: &str) -> crate::git::ops::Refusal {
    if ff_only && crate::git::ops::carries_refusal(failure, crate::git::ops::FF_ONLY_REFUSAL) {
        crate::git::ops::FF_ONLY_REFUSAL
    } else {
        crate::git::ops::UNRELATED_MERGE_REFUSAL
    }
}

/// A failed pinned merge's error: git's report classified against `already_unmerged`,
/// and renamed when git refused the pinned tip as unrelated.
async fn pinned_merge_failure(
    repo: &str,
    plain: &PlainPull,
    already_unmerged: &[String],
    code: i32,
    failure: String,
) -> AppError {
    let refusal = pinned_refusal(plain.ff_only, &failure);
    let err =
        crate::git::ops::classify_failure(repo, "merge", already_unmerged, code, failure).await;
    // An unfinished operation is what git refused for, whatever the histories; a
    // check that can't answer leaves git's own report. The verdict is about the
    // PINNED tip the merge ran on, never a re-read the auto-fetch may have moved.
    if ignored_guard::merge_is_blocked(repo, already_unmerged)
        .await
        .unwrap_or(true)
    {
        return err;
    }
    crate::git::ops::name_unrelated(
        repo,
        &plain.pinned.new_tip,
        &plain.target.branch,
        &plain.target.upstream,
        // A local-branch upstream (`.`, the fallback's Arm N only) names no remote.
        crate::git::ops::UnrelatedRemote::Known(
            (plain.target.remote != ".").then(|| plain.target.remote.clone()),
        ),
        refusal,
        err,
    )
    .await
}

/// An `--ff-only` pull's refusal of a diverged tip, raised before any stash or merge:
/// git's own line, read and named as [`pinned_merge_failure`] reads git's report, since a
/// never-fast-forward strategy would otherwise merge where bare pull refuses.
async fn diverged_pull_refusal(repo: &str, plain: &PlainPull) -> AppError {
    let unmerged = crate::git::ops::unmerged_paths(repo).await;
    pinned_merge_failure(
        repo,
        plain,
        &unmerged,
        128,
        crate::git::ops::FF_ONLY_REFUSAL_LINE.to_string(),
    )
    .await
}

/// [`merge_pinned`] with the uncommitted changes stashed across the merge. The
/// currency check runs BEFORE the stash, so a refused pull leaves the dirty tree
/// exactly as it found it and there is nothing to settle.
pub(crate) async fn merge_pinned_autostash(
    state: &AppState,
    repo: &str,
    plain: &PlainPull,
) -> AppResult<AutostashOutcome> {
    let domain = state.working_tree_lock(repo).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    crate::git::ops::refuse_mid_op(repo).await?;
    ensure_branch_current(repo, &plain.target.branch).await?;
    match ignored_guard::pull_can_merge(repo, &plain.pinned.new_tip, plain.ff_only).await? {
        ignored_guard::PullMerge::Check => {
            let tip = (plain.pinned.new_tip.as_str(), ff_of(plain, None));
            refuse_over_links(repo, Some(tip), true).await?;
            let paths = ignored_files_in_the_way(repo, &plain.pinned.new_tip, WORKTREE_OP_TIMEOUT)
                .await
                .map_err(|e| ignored_guard::check_failed("Pull", e))?;
            if !paths.is_empty() {
                return Err(ignored_guard::pull_refusal(&paths));
            }
        }
        ignored_guard::PullMerge::UpToDate => refuse_over_links(repo, None, true).await?,
        ignored_guard::PullMerge::Diverged => return Err(diverged_pull_refusal(repo, plain).await),
        ignored_guard::PullMerge::Subtree => return Err(ignored_guard::subtree_refusal("Pull")),
    }
    let (mut argv, _message) = plain_merge_argv(repo, plain, COMPOUND_AUTOSTASH).await?;
    ignored_guard::pin_unrelated(
        &mut argv,
        ignored_guard::refuses_as_unrelated(repo, &plain.pinned.new_tip, WORKTREE_OP_TIMEOUT).await,
    );
    stashed_compound(repo, "merge", "pull", || run_pinned_merge(repo, &argv)).await
}

/// Which pull core runs [`fallback_pull`], and what that core already knows.
#[derive(Clone, Copy)]
pub(crate) enum FallbackRoute<'a> {
    /// `git_pull_core`: `already_unmerged` is its classifier baseline, and
    /// `merge_unblocked` its verdict that no unfinished operation blocks a merge.
    Plain {
        already_unmerged: &'a [String],
        merge_unblocked: bool,
    },
    /// `git_pull_autostash_core`, which holds the network lock and refused a tree
    /// mid-operation: the merge runs between its stash and its settle.
    Autostash,
}

/// Where [`fallback_pull`] left a pull the split phases stood down on.
pub(crate) enum Fallback {
    /// Arm L, decided before any transfer: bare `git pull` runs as it always has, and
    /// its own transfer is unchecked.
    Legacy,
    /// Arm X: the fallback's fetch ran but git's local half cannot be reproduced, so bare
    /// `git pull` runs under `network` (taken here on the plain route; the autostash core
    /// holds its own), checked against `fetched`, that fetch's for-merge records, and the
    /// upstream it refreshed. The commits its second transfer brings are unchecked.
    Bare {
        network: Option<RepoLockGuard>,
        fetched: Vec<String>,
    },
    /// Arm N: the fetched commit was checked and merged, with no second transfer. The
    /// plain route's success is [`AutostashOutcome::NothingStashed`].
    Merged(AppResult<AutostashOutcome>),
}

/// The non-rebase pull for every state [`pin_plain_pull`] stands down on, shared by both
/// pull cores under their working-tree hold. Where git's pull can be reproduced it
/// fetches once and merges the fetched commit itself, so the ignored-file check reads
/// what the merge brings (Arm N); otherwise bare `git pull` runs ([`Fallback`]). Arm L
/// is decided before any transfer: rebase mode, a blocked merge, a detached HEAD or no
/// `branch.<b>.remote`, a fetch refspec that can write into `refs/heads/` (pull's own
/// fetch passes `--update-head-ok`, which no merge reproduces), and in merge mode a
/// `pull.ff` pull dies on before its fetch or that could not be read. A switch during the fetch refuses.
pub(crate) async fn fallback_pull(
    state: &AppState,
    repo: &str,
    cred: &[String],
    mode: &str,
    route: FallbackRoute<'_>,
) -> AppResult<Fallback> {
    let ff_only = mode != "merge";
    let merge_unblocked = match route {
        FallbackRoute::Plain {
            merge_unblocked, ..
        } => merge_unblocked,
        FallbackRoute::Autostash => true,
    };
    if mode == "rebase" || !merge_unblocked {
        return Ok(Fallback::Legacy);
    }
    let Some(branch) = current_branch(repo).await else {
        return Ok(Fallback::Legacy);
    };
    let Some(remote) = branch_remote(repo, &branch).await else {
        return Ok(Fallback::Legacy);
    };
    if fetch_scope(repo, &remote).await == FetchScope::Heads {
        return Ok(Fallback::Legacy);
    }
    let ff = if ff_only {
        None
    } else {
        let out = run_git_raw(
            Some(repo),
            &["config", "--type=bool-or-str", "--get", "pull.ff"],
            DEFAULT_TIMEOUT,
        )
        .await;
        let Some(ff) = out
            .ok()
            .and_then(|out| pull_ff_flag(out.code, &out.stdout_lossy()))
        else {
            return Ok(Fallback::Legacy);
        };
        ff
    };

    let recurse = submodule_recurse(repo).await;
    let network = match route {
        FallbackRoute::Plain { .. } => {
            let lock = state.network_lock(repo).await;
            Some(acquire_repo_lock(&lock, NETWORK_LOCK_WAIT_TIMEOUT, "a pull").await?)
        }
        FallbackRoute::Autostash => None,
    };
    // pull's own fetch, minus `--update-head-ok`: no remote and no refspec, so the
    // records it writes are the ones pull would merge.
    let out = run_git_with_creds_once(repo, cred, &["fetch"], NETWORK_TIMEOUT).await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    // A switch during the fetch: both the merge below and bare pull would act on a
    // branch these reads never saw.
    ensure_branch_current(repo, &branch).await?;
    // One read serves both arms; unread, nothing proves what bare pull would merge.
    let fetch_head = read_fetch_head(repo)
        .await
        .map_err(|e| ignored_guard::check_failed("Pull", e))?;
    let Some(plain) = fetched_merge(repo, &fetch_head, branch, ff_only).await else {
        let fetched = for_merge_shas(&fetch_head)
            .into_iter()
            .map(str::to_string)
            .collect();
        return Ok(Fallback::Bare { network, fetched });
    };
    Ok(Fallback::Merged(
        merge_fetched(repo, &plain, ff, route, recurse).await,
    ))
}

/// `branch.<b>.remote`, or `None` when it is unset or unread.
async fn branch_remote(repo: &str, branch: &str) -> Option<String> {
    let out = run_git_raw(
        Some(repo),
        &["config", "--get", &format!("branch.{branch}.remote")],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    let remote = out.stdout_lossy().trim().to_string();
    (out.code == 0 && !remote.is_empty()).then_some(remote)
}

/// The merge's `[ff]` word from `git config --type=bool-or-str --get pull.ff`, as a
/// merge-mode pull reads the key (builtin/pull.c: with `--no-rebase` given, a configured
/// `only` becomes `--ff`). `Some(None)` is unset; `None` is a value pull dies on, or a
/// read that failed.
fn pull_ff_flag(code: i32, stdout: &str) -> Option<Option<&'static str>> {
    match (code, stdout.strip_suffix('\n').unwrap_or(stdout)) {
        (1, _) => Some(None),
        (0, "true" | "only") => Some(Some("--ff")),
        (0, "false") => Some(Some("--no-ff")),
        _ => None,
    }
}

/// Arm N's eligibility, read after the fallback's fetch: HEAD born (pull's merge into an
/// unborn branch is no `git merge`), exactly one for-merge record in `fetch_head`, whole
/// after the decode, and that record naming the upstream's commit (another fetch can
/// rewrite `FETCH_HEAD`). Any other answer, or a read that fails, is `None`: bare pull's own.
async fn fetched_merge(
    repo: &str,
    fetch_head: &str,
    branch: String,
    ff_only: bool,
) -> Option<PlainPull> {
    if crate::git::branches::head_is_unborn(repo)
        .await
        .unwrap_or(true)
    {
        return None;
    }
    let (sha, record) = sole_for_merge_record(fetch_head)?;
    let upstream = ignored_guard::upstream_commit(repo).await.ok()??;
    if !sha.eq_ignore_ascii_case(&upstream) {
        return None;
    }
    let Upstream::Tracking((upstream_ref, upstream, remote)) =
        upstream_of(repo, &branch).await.ok()?
    else {
        return None;
    };
    Some(PlainPull {
        target: PullTarget {
            branch,
            upstream_ref,
            upstream,
            remote,
            tracked: true,
            url_valued: false,
        },
        pinned: PinnedFetch {
            new_tip: sha.to_string(),
            merge_source: record.to_string(),
        },
        ff_only,
    })
}

/// Arm N's local half: the ignored-file check against the fetched commit, then pull's
/// own merge of it, then its submodule step. On the autostash route the unrelated verdict
/// is read before the stash, and [`stashed_compound`] refuses a stash that changes the config.
async fn merge_fetched(
    repo: &str,
    plain: &PlainPull,
    ff: Option<&str>,
    route: FallbackRoute<'_>,
    recurse: bool,
) -> AppResult<AutostashOutcome> {
    let sha = plain.pinned.new_tip.as_str();
    let stashes = matches!(route, FallbackRoute::Autostash);
    match ignored_guard::pull_can_merge(repo, sha, plain.ff_only).await? {
        ignored_guard::PullMerge::Check => {
            refuse_over_links(repo, Some((sha, ff_of(plain, ff))), stashes).await?;
            let paths = ignored_files_in_the_way(repo, sha, WORKTREE_OP_TIMEOUT)
                .await
                .map_err(|e| ignored_guard::check_failed("Pull", e))?;
            if !paths.is_empty() {
                return Err(ignored_guard::pull_refusal(&paths));
            }
        }
        ignored_guard::PullMerge::UpToDate if stashes => {
            refuse_over_links(repo, None, true).await?;
        }
        ignored_guard::PullMerge::UpToDate => {}
        ignored_guard::PullMerge::Diverged => return Err(diverged_pull_refusal(repo, plain).await),
        ignored_guard::PullMerge::Subtree => return Err(ignored_guard::subtree_refusal("Pull")),
    }
    let autostash = match route {
        FallbackRoute::Plain { .. } => plain_autostash_flag(repo).await,
        FallbackRoute::Autostash => COMPOUND_AUTOSTASH,
    };
    let (mut argv, _message) = plain_merge_argv(repo, plain, autostash).await?;
    if let Some(ff) = ff {
        argv.insert(2 + usize::from(autostash.is_some()), ff.to_string());
    }
    let FallbackRoute::Plain {
        already_unmerged, ..
    } = route
    else {
        ignored_guard::pin_unrelated(
            &mut argv,
            ignored_guard::refuses_as_unrelated(repo, sha, WORKTREE_OP_TIMEOUT).await,
        );
        let result =
            stashed_compound(repo, "merge", "pull", || run_pinned_merge(repo, &argv)).await;
        // The step runs when the merge landed, a conflicted reapply included, as pull's.
        if settled_journal_error(&result).is_none() {
            let submodule = update_submodules_after_merge(repo, recurse).await;
            return fold_submodule_failure(result, submodule);
        }
        return result;
    };
    let out = run_pinned_merge(repo, &argv).await?;
    if out.code != 0 {
        return Err(pinned_merge_failure(
            repo,
            plain,
            already_unmerged,
            out.code,
            out.full_failure_text(),
        )
        .await);
    }
    update_submodules_after_merge(repo, recurse).await?;
    Ok(AutostashOutcome::NothingStashed)
}

/// The guarded rebase-mode pull for the plain (non-autostash) core. `StoodDown` means
/// the caller runs bare `git pull --rebase`, after [`ensure_examined_current`] under
/// its working-tree lock.
pub(crate) async fn guarded_pull(state: &AppState, repo: &str) -> AppResult<Guarded<()>> {
    let Some(target) = resolve(repo).await? else {
        return Ok(Guarded::StoodDown(Examined(None)));
    };
    // Shells out to git and the forge CLI — resolved before any lock, as the
    // autostash compounds do.
    let cred = credentials(repo, &target).await?;
    let recurse = submodule_recurse(repo).await;
    // Phase A holds the network domain alone, and its refusal touches nothing the
    // user owns — so both the transfer and the would-drop answer come before the
    // working tree is taken at all.
    let Some(plan) = probe(state, repo, &target, &cred).await? else {
        return Ok(Guarded::StoodDown(Examined(Some(target))));
    };
    let plan = plan.refuse_drop()?;

    let domain = state.working_tree_lock(repo).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    // Re-read under the lock: `resolve` saw the tree before it, and another window
    // pausing a rebase in that gap would leave this one rebasing onto a conflict.
    // `resolve` answers `None` for a tree mid-operation, so that is what was examined.
    if mid_op(repo).await {
        return Ok(Guarded::StoodDown(Examined(None)));
    }
    ensure_pin_current(repo, &target.branch, &plan.branch_tip).await?;
    let rebase = replay(&plan.new_tip, &plan.base);
    refuse_stashing(repo, "Pull", &[rebase], OwnStash::PullRebase).await?;
    let autostash = plain_autostash_flag(repo).await;
    let already_unmerged = crate::git::ops::unmerged_paths(repo).await;
    let out = run_rebase(
        repo,
        &rebase_argv(autostash, None, &plan.new_tip, &plan.base),
    )
    .await?;
    if out.code != 0 {
        return Err(crate::git::ops::classify_failure(
            repo,
            "rebase",
            &already_unmerged,
            out.code,
            out.full_failure_text(),
        )
        .await);
    }
    // Only after a rebase that LANDED — a conflicted pull runs no submodule step
    // either (measured), and the tree is mid-rebase.
    update_submodules_after_rebase(repo, recurse).await?;
    Ok(Guarded::Done(()))
}

/// The guarded rebase-mode pull for the autostash core; `StoodDown` as in
/// [`guarded_pull`]. The would-drop refusal fires BEFORE the stash, so a refused pull
/// leaves the dirty tree untouched and there is nothing to settle.
pub(crate) async fn guarded_pull_autostash(
    state: &AppState,
    repo: &str,
) -> AppResult<Guarded<AutostashOutcome>> {
    let Some(target) = resolve(repo).await? else {
        return Ok(Guarded::StoodDown(Examined(None)));
    };
    let cred = credentials(repo, &target).await?;
    let recurse = submodule_recurse(repo).await;
    let Some(plan) = probe(state, repo, &target, &cred).await? else {
        return Ok(Guarded::StoodDown(Examined(Some(target))));
    };
    let plan = plan.refuse_drop()?;

    let domain = state.working_tree_lock(repo).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    crate::git::ops::refuse_mid_op(repo).await?;
    // Both gates run BEFORE the stash, so a refused pull leaves the dirty tree
    // exactly as it found it.
    ensure_pin_current(repo, &target.branch, &plan.branch_tip).await?;
    let rebase = replay(&plan.new_tip, &plan.base);
    junction_guard::refuse(repo, "Pull", &[Writes::STASH_PUSH, rebase]).await?;
    let result = stashed_compound(repo, "rebase", "pull", || async {
        run_rebase(
            repo,
            &rebase_argv(COMPOUND_AUTOSTASH, None, &plan.new_tip, &plan.base),
        )
        .await
    })
    .await;
    // `settled_journal_error` is exactly the "did the rebase itself land" verdict a
    // conflicted REAPPLY still passes, which is the gate pull uses too — the stash
    // comes back before the submodule step runs either way.
    if settled_journal_error(&result).is_none() {
        let submodule = update_submodules_after_rebase(repo, recurse).await;
        return fold_submodule_failure(result, submodule).map(Guarded::Done);
    }
    result.map(Guarded::Done)
}

/// Which base the user's answer rebases from: `keep` starts at the new tip, so the
/// rewritten-away commits are replayed too and git skips any whose change the upstream
/// already holds; `drop` starts at the fork point, above them.
fn decided_base<'a>(decision: &str, keep_base: &'a str, drop_base: &'a str) -> AppResult<&'a str> {
    match decision {
        "keep" => Ok(keep_base),
        "drop" => Ok(drop_base),
        other => Err(AppError::InvalidArgument(format!(
            "unknown pull decision: {other}"
        ))),
    }
}

/// A validated decision: which branch it was made on, which SHA to rebase from,
/// and whether it drops commits.
struct Decided {
    branch: String,
    base: String,
    new_tip: String,
    dropping: bool,
    /// The confirmed no-merge-base replay: both bases and the new tip are one sha, the
    /// shape only the replay confirm sends.
    replay: bool,
}

impl Decided {
    /// The run's merges flag: `None` unless this is the confirmed replay, which recreates
    /// merges unless `rebase.rebaseMerges` provably reads off. The count the confirm showed
    /// and this flag are two reads of that setting at different times, so they agree unless
    /// it changes in between.
    async fn replay_merges(&self, repo: &str) -> Option<bool> {
        if !self.replay {
            return None;
        }
        Some(!crate::git::ops::rebase_merges_off(repo).await)
    }
}

/// Validate everything the decided commands take from IPC before any git runs.
/// Both commands are callable at any time by anything on the frontend, so the
/// decision word, the branch name and all four SHAs are checked here rather than
/// trusted. The branch takes the app's ref-name chokepoint because the journal
/// label reads `branch.<b>.remote` with it.
fn validate_decided(
    branch: &str,
    decision: &str,
    new_tip: &str,
    keep_base: &str,
    drop_base: &str,
    expected_tip: &str,
) -> AppResult<Decided> {
    crate::git::branches::validate_ref_name(branch)?;
    for sha in [new_tip, keep_base, drop_base, expected_tip] {
        validate_hash(sha)?;
    }
    let base = decided_base(decision, keep_base, drop_base)?;
    Ok(Decided {
        branch: branch.to_string(),
        base: base.to_string(),
        new_tip: new_tip.to_string(),
        dropping: decision == "drop",
        replay: keep_base.eq_ignore_ascii_case(new_tip) && drop_base.eq_ignore_ascii_case(new_tip),
    })
}

/// Refuse unless HEAD is still the branch AND the tip the decision was made on.
/// The tip alone is not identity: switching to another branch at the same commit
/// — or detaching — passes a tip check while a `--onto` replay would rewrite a ref
/// the user never chose. A detached HEAD names no branch, so it can never match.
async fn ensure_on_expected_commit(repo: &str, branch: &str, expected_tip: &str) -> AppResult<()> {
    let head_branch = current_branch(repo).await;
    let head = rev_parse(repo, "HEAD").await.unwrap_or_default();
    if head_branch.as_deref() != Some(branch) || !head.eq_ignore_ascii_case(expected_tip) {
        return Err(AppError::Command(format!(
            "{PULL_DECISION_STALE}: the branch or its tip moved while this pull was waiting for a decision — pull again to see where it stands."
        )));
    }
    Ok(())
}

/// `rev-list --count <from>..<to>`, or `None` when the count can't be read.
async fn rev_list_count(repo: &str, from: &str, to: &str) -> Option<usize> {
    let out = run_git_raw(
        Some(repo),
        &["rev-list", "--count", &format!("{from}..{to}")],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    (out.code == 0)
        .then(|| out.stdout_lossy().trim().parse().ok())
        .flatten()
}

/// Journal label for a decided drop. Both reads are best-effort, and an
/// unreadable one degrades the wording rather than asserting a number or an
/// upstream the journal never measured.
async fn drop_label(repo: &str, keep_base: &str, drop_base: &str, branch: &str) -> String {
    let count = rev_list_count(repo, keep_base, drop_base).await;
    let upstream = match upstream_of(repo, branch).await {
        Ok(Upstream::Tracking((_, up, _))) => up,
        _ => "its upstream".to_string(),
    };
    match count {
        Some(n) => {
            let noun = if n == 1 { "commit" } else { "commits" };
            format!("Drop {n} {noun} rewritten away on {upstream}")
        }
        None => format!("Drop the commits rewritten away on {upstream}"),
    }
}

/// Journal the DROP arm only: it is the one answer that rewrites commits away, so
/// it is the one a crash or a regretted click needs a record of. Keeping is an
/// ordinary rebase. Inform-only — a journal failure never affects the op.
///
/// The branch is the VALIDATED one, not a fresh read: recording decide-time HEAD
/// would hide exactly the mix-up the identity check exists to catch.
///
/// `pre_op_tip` is the pre-op HEAD, duplicating `original_sha` — the house shape
/// for an op that moves a single ref (`rewrite_commits` and `rebase_edit` both
/// pass their `orig`/`original_sha` twice). The slot is a reset-rollback target,
/// so the upstream tip is the one sha it must never hold: resetting there is
/// exactly the drop the user might want undone.
async fn begin_drop_journal(
    repo: &str,
    decided: &Decided,
    keep_base: &str,
    drop_base: &str,
    expected_tip: &str,
) -> Option<String> {
    if !decided.dropping {
        return None;
    }
    let label = drop_label(repo, keep_base, drop_base, &decided.branch).await;
    crate::oplog::begin(
        repo,
        "pull_rebase_drop",
        &label,
        Some(decided.branch.clone()),
        expected_tip,
        Some(expected_tip),
    )
    .await
}

/// The journal's failure text for a settled compound. An outcome that CARRIES the
/// op's failure is still a failed op even though `settle` reports it as `Ok`; a
/// conflicted REAPPLY is not — the rebase itself landed.
fn settled_journal_error(result: &AppResult<AutostashOutcome>) -> Option<String> {
    match result {
        Err(err) => Some(err.to_string()),
        Ok(AutostashOutcome::OpFailedRestored { stderr, .. })
        | Ok(AutostashOutcome::OpFailedStashKept { stderr, .. }) => Some(stderr.clone()),
        Ok(_) => None,
    }
}

/// Whether a settled compound HANDED the tree to the user rather than ending — the
/// journal's pause condition, and the compound's answer to the plain core's
/// `AppError::Conflict`.
///
/// `in_progress` is the whole discrimination, not decoration: it is true only when
/// the rebase stopped and left itself for the user to continue or abort. The same
/// variant with `in_progress: false` means the op is OVER and the stash was kept
/// because the changes couldn't be put back in full — a real failure with nothing
/// waiting on the user, which must journal as one.
fn settled_paused(result: &AppResult<AutostashOutcome>) -> bool {
    matches!(
        result,
        Ok(AutostashOutcome::OpFailedStashKept {
            in_progress: true,
            ..
        })
    )
}

/// Phase B: rebase onto the SHAs the user decided on, keeping or dropping the
/// commits the fork-point verdict would have rewritten away. `branch` is the one
/// the refusal named — the decision only means anything on that ref.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // one flat arg per pinned SHA the decision rests on
pub async fn git_pull_rebase_decided(
    state: State<'_, AppState>,
    repo_path: String,
    branch: String,
    decision: String,
    new_tip: String,
    keep_base: String,
    drop_base: String,
    expected_tip: String,
) -> AppResult<()> {
    git_pull_rebase_decided_core(
        &state,
        repo_path,
        branch,
        decision,
        new_tip,
        keep_base,
        drop_base,
        expected_tip,
    )
    .await
}

#[allow(clippy::too_many_arguments)] // one flat arg per pinned SHA the decision rests on
pub(crate) async fn git_pull_rebase_decided_core(
    state: &AppState,
    repo_path: String,
    branch: String,
    decision: String,
    new_tip: String,
    keep_base: String,
    drop_base: String,
    expected_tip: String,
) -> AppResult<()> {
    let decided = validate_decided(
        &branch,
        &decision,
        &new_tip,
        &keep_base,
        &drop_base,
        &expected_tip,
    )?;
    refuse_invalid_autostash_keys(&repo_path).await?;
    refuse_subtree_rebase_pull(&repo_path).await?;

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    // Names what the user asked for: this arm stashes nothing, so `refuse_mid_op`'s
    // "Can't stash …" would describe an operation that isn't happening.
    crate::git::ops::refuse_mid_op_for(&repo_path, "pull").await?;
    ensure_on_expected_commit(&repo_path, &decided.branch, &expected_tip).await?;
    let rebase = replay(&decided.new_tip, &decided.base);
    refuse_stashing(&repo_path, "Pull", &[rebase], OwnStash::PullRebase).await?;

    let op_id =
        begin_drop_journal(&repo_path, &decided, &keep_base, &drop_base, &expected_tip).await;
    let autostash = plain_autostash_flag(&repo_path).await;
    let merges = decided.replay_merges(&repo_path).await;
    let recurse = submodule_recurse(&repo_path).await;
    let out = run_rebase(
        &repo_path,
        &rebase_argv(autostash, merges, &decided.new_tip, &decided.base),
    )
    .await;
    let result = match out {
        Err(err) => Err(err),
        // The baseline is empty because `refuse_mid_op` already ruled out an
        // unmerged index, so anything unmerged now is this rebase's own.
        Ok(out) if out.code != 0 => Err(crate::git::ops::classify_failure(
            &repo_path,
            "rebase",
            &[],
            out.code,
            out.full_failure_text(),
        )
        .await),
        Ok(_) => Ok(()),
    };
    // The submodule step belongs to THIS op as far as the journal is concerned, so it
    // runs BEFORE the record closes: settling first would leave a green "done" row
    // behind a call the caller saw fail.
    let result = match result {
        Ok(()) => update_submodules_after_rebase(&repo_path, recurse).await,
        stopped => stopped,
    };
    // A conflict did not END the op — it handed the tree to the user, who still has
    // to continue or abort it. The record pauses exactly as the cherry-pick stop
    // arm's does; every other failure is a real failure.
    if matches!(result, Err(AppError::Conflict { .. })) {
        crate::oplog::pause(&repo_path, &op_id).await;
    } else {
        crate::oplog::finish(
            &repo_path,
            &op_id,
            result.as_ref().err().map(ToString::to_string),
        )
        .await;
    }
    result
}

/// [`git_pull_rebase_decided`] with the uncommitted changes stashed across the
/// rebase and reapplied afterwards.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // one flat arg per pinned SHA the decision rests on
pub async fn git_pull_rebase_decided_autostash(
    state: State<'_, AppState>,
    repo_path: String,
    branch: String,
    decision: String,
    new_tip: String,
    keep_base: String,
    drop_base: String,
    expected_tip: String,
) -> AppResult<AutostashOutcome> {
    git_pull_rebase_decided_autostash_core(
        &state,
        repo_path,
        branch,
        decision,
        new_tip,
        keep_base,
        drop_base,
        expected_tip,
    )
    .await
}

#[allow(clippy::too_many_arguments)] // one flat arg per pinned SHA the decision rests on
pub(crate) async fn git_pull_rebase_decided_autostash_core(
    state: &AppState,
    repo_path: String,
    branch: String,
    decision: String,
    new_tip: String,
    keep_base: String,
    drop_base: String,
    expected_tip: String,
) -> AppResult<AutostashOutcome> {
    let decided = validate_decided(
        &branch,
        &decision,
        &new_tip,
        &keep_base,
        &drop_base,
        &expected_tip,
    )?;
    refuse_invalid_autostash_keys(&repo_path).await?;
    refuse_subtree_rebase_pull(&repo_path).await?;

    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a pull").await?;
    crate::git::ops::refuse_mid_op(&repo_path).await?;
    ensure_on_expected_commit(&repo_path, &decided.branch, &expected_tip).await?;
    let rebase = replay(&decided.new_tip, &decided.base);
    junction_guard::refuse(&repo_path, "Pull", &[Writes::STASH_PUSH, rebase]).await?;

    let op_id =
        begin_drop_journal(&repo_path, &decided, &keep_base, &drop_base, &expected_tip).await;
    let recurse = submodule_recurse(&repo_path).await;
    let result = decided_autostash_run(&repo_path, &decided).await;
    // Submodule step first, folded into the result, so the record below closes on the
    // SAME verdict the caller receives — a settle-then-step order journals "done" for
    // a call that goes on to return an error.
    let result = if settled_journal_error(&result).is_none() {
        let submodule = update_submodules_after_rebase(&repo_path, recurse).await;
        fold_submodule_failure(result, submodule)
    } else {
        result
    };
    // The compound's conflict shape — see [`settled_paused`]. A stash kept for any
    // OTHER reason is a real failure.
    if settled_paused(&result) {
        crate::oplog::pause(&repo_path, &op_id).await;
    } else {
        crate::oplog::finish(&repo_path, &op_id, settled_journal_error(&result)).await;
    }
    result
}

/// stash → rebase → reapply for the decided autostash command, split out so the
/// journal entry is finished on every exit — a failed stash push included.
async fn decided_autostash_run(repo: &str, decided: &Decided) -> AppResult<AutostashOutcome> {
    let merges = decided.replay_merges(repo).await;
    stashed_compound(repo, "rebase", "pull", || async {
        run_rebase(
            repo,
            &rebase_argv(COMPOUND_AUTOSTASH, merges, &decided.new_tip, &decided.base),
        )
        .await
    })
    .await
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;

    async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    async fn rev(repo: &str, r: &str) -> String {
        git(repo, &["rev-parse", r]).await.trim().to_string()
    }

    async fn log_subjects(repo: &str) -> Vec<String> {
        git(repo, &["log", "--format=%s"])
            .await
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn temp(marker: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("gd-pullguard-{marker}-"))
            .tempdir()
            .expect("create temp dir")
    }

    async fn configure(repo: &str) {
        git(repo, &["config", "core.autocrlf", "false"]).await;
        git(repo, &["config", "user.email", "t@t.local"]).await;
        git(repo, &["config", "user.name", "T"]).await;
    }

    /// A bare origin, a teammate's `work` clone, and the clone under test — in
    /// which the user has PUSHED a commit `V` that the teammate then force-pushed
    /// away. Returns the fixture guard, the clone's path, and V's sha.
    ///
    /// The push is what arms the trap: it writes V into the clone's
    /// `refs/remotes/origin/main` reflog, which is where fork-point finds it.
    async fn vaporize_fixture(marker: &str) -> (tempfile::TempDir, String, String) {
        let dir = temp(marker);
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        let url = format!(
            "file://{}",
            dir.path()
                .join("origin.git")
                .to_string_lossy()
                .replace('\\', "/")
        );

        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let work_dir = dir.path().join("work");
        let work = work_dir.to_string_lossy().into_owned();
        configure(&work).await;
        std::fs::write(work_dir.join("a.txt"), "base\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "base"]).await;
        git(&work, &["remote", "add", "origin", &url]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;

        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone_dir = dir.path().join("clone");
        let clone = clone_dir.to_string_lossy().into_owned();
        configure(&clone).await;

        // The user commits and PUSHES V.
        std::fs::write(clone_dir.join("v.txt"), "v\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "V the victim"]).await;
        git(&clone, &["push", "-q"]).await;
        let victim = rev(&clone, "HEAD").await;

        // The teammate rewrites origin's history over it.
        git(&work, &["fetch", "-q"]).await;
        git(&work, &["reset", "-q", "--hard", "origin/main~1"]).await;
        std::fs::write(work_dir.join("r.txt"), "r\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "teammate rewrite"]).await;
        git(&work, &["push", "-q", "--force"]).await;

        (dir, clone, victim)
    }

    /// The clone with its guard already run: the fixture above plus the SHAs the
    /// decision would carry. Fetching here is what the guard's phase A does.
    async fn decided_fixture(marker: &str) -> (tempfile::TempDir, String, DecisionShas) {
        let (dir, clone, victim) = vaporize_fixture(marker).await;
        git(&clone, &["fetch", "-q"]).await;
        let new_tip = rev(&clone, "refs/remotes/origin/main").await;
        let shas = DecisionShas {
            // What the drop confirm's Keep sends: the new tip, never the merge base.
            keep_base: new_tip.clone(),
            new_tip,
            drop_base: run_merge_base(
                &clone,
                &["--fork-point", "refs/remotes/origin/main", "main"],
            )
            .await
            .expect("the push left a fork point in the reflog"),
            expected_tip: victim,
        };
        (dir, clone, shas)
    }

    struct DecisionShas {
        new_tip: String,
        keep_base: String,
        drop_base: String,
        expected_tip: String,
    }

    // ---- pure ---------------------------------------------------------------

    #[test]
    fn for_merge_records_are_full_ids_with_an_empty_second_field() {
        let tip = "a".repeat(40);
        let other = "b".repeat(40);
        let wide = "c".repeat(64);
        let rec = |sha: &str, mark: &str| format!("{sha}\t{mark}\tbranch 'x' of url\n");
        assert_eq!(for_merge_shas("").len(), 0, "empty");
        assert_eq!(for_merge_shas(&rec(&tip, "")), vec![tip.as_str()], "one");
        let two = rec(&tip, "") + &rec(&other, "");
        assert_eq!(for_merge_shas(&two).len(), 2, "two");
        let marked = rec(&tip, "") + &rec(&other, "not-for-merge");
        assert_eq!(
            for_merge_shas(&marked).len(),
            1,
            "not-for-merge lines ignored"
        );
        let malformed = rec("deadbeef", "") + &rec(&"g".repeat(40), "");
        assert_eq!(
            for_merge_shas(&malformed).len(),
            0,
            "a first field that is no full hex id is ignored"
        );
        assert_eq!(
            for_merge_shas(&rec(&wide, "")),
            vec![wide.as_str()],
            "SHA-256"
        );
    }

    /// Arm N merges a sole record only when the lossy read left its line whole; a
    /// not-for-merge line holding U+FFFD beside it changes nothing.
    #[test]
    fn a_sole_record_the_decode_changed_is_not_arm_ns() {
        let tip = "a".repeat(40);
        let bad = char::REPLACEMENT_CHARACTER;
        let rec = |mark: &str, name: &str| format!("{tip}\t{mark}\tbranch '{name}' of url\n");
        let whole = rec("", "main");
        assert_eq!(
            sole_for_merge_record(&whole),
            Some((tip.as_str(), whole.trim_end())),
            "whole"
        );
        assert_eq!(sole_for_merge_record(&rec("", &format!("caf{bad}"))), None);
        let beside = rec("", "main") + &rec("not-for-merge", &format!("caf{bad}"));
        assert_eq!(
            sole_for_merge_record(&beside).map(|(sha, _)| sha),
            Some(tip.as_str()),
            "beside"
        );
    }

    /// Each destination class, and the remote's read: the highest class wins, no entry
    /// (exit 1) writes nowhere, and a config git cannot read answers the strictest class.
    #[test]
    fn fetch_scope_classes_each_destination() {
        let rows: &[(&str, FetchScope)] = &[
            ("+refs/heads/*:refs/remotes/origin/*", FetchScope::Tracking),
            ("refs/heads/main:refs/remotes/o/main", FetchScope::Tracking),
            ("^refs/heads/skip", FetchScope::Tracking),
            ("refs/heads/main", FetchScope::Tracking),
            ("+refs/heads/*:refs/heads/*", FetchScope::Heads),
            ("+refs/heads/*:refs/heads/upstream/*", FetchScope::Heads),
            ("+refs/heads/main:refs/heads/mirror", FetchScope::Heads),
            ("+refs/heads/main:main", FetchScope::Heads),
            ("+refs/heads/main:", FetchScope::Tracking),
            (":", FetchScope::Tracking),
            ("+refs/*:refs/*", FetchScope::Heads),
            ("+refs/heads/*:refs/h*", FetchScope::Heads),
            ("+refs/tags/*:refs/tags/*", FetchScope::Other),
            ("+refs/heads/*:refs/custom/*", FetchScope::Other),
            ("+refs/notes/*:refs/notes/*", FetchScope::Other),
            ("+refs/heads/main:refs/keep/main", FetchScope::Other),
            ("+refs/heads/*:refs/t*", FetchScope::Other),
        ];
        for (spec, scope) in rows {
            assert_eq!(refspec_scope(spec), *scope, "{spec}");
        }
        let stock = "remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0";
        let tags = "remote.origin.fetch\n+refs/tags/*:refs/tags/*\0";
        let mirror = "remote.origin.fetch\n+refs/heads/*:refs/heads/*\0";
        let other = "remote.other.fetch\n+refs/heads/*:refs/heads/*\0";
        let scope = |listing: &str| {
            let records = parse_remote_records(0, listing).expect("read");
            fetch_scope_of(Some(&records), "origin")
        };
        assert_eq!(scope(stock), FetchScope::Tracking);
        assert_eq!(scope(&[stock, tags].concat()), FetchScope::Other);
        assert_eq!(scope(&[tags, stock, mirror].concat()), FetchScope::Heads);
        assert_eq!(
            scope(&[stock, other].concat()),
            FetchScope::Tracking,
            "another remote's"
        );
        assert_eq!(scope(""), FetchScope::Tracking, "no entry");
        let dot = "remote...fetch\n+refs/heads/side:refs/heads/main\0";
        let records = parse_remote_records(0, dot).expect("read");
        assert_eq!(records.len(), 1, "one record");
        assert_eq!(
            records[0].remote, ".",
            "the remote between the first and last dot"
        );
        assert_eq!(
            fetch_scope_of(Some(&records), "."),
            FetchScope::Heads,
            "a local section's heads refspec"
        );
        let stock_records = parse_remote_records(0, stock).expect("read");
        assert_eq!(
            fetch_scope_of(Some(&stock_records), "."),
            FetchScope::Tracking,
            "origin's record is not the local section's"
        );
        assert_eq!(
            fetch_scope_of(None, "origin"),
            FetchScope::Heads,
            "unreadable"
        );
    }

    /// A malformed config makes git's read exit 128 with nothing printed, which proves
    /// nothing about where the fetch writes.
    #[tokio::test]
    async fn fetch_scope_reads_a_malformed_config_as_heads() {
        let dir = temp("scope-malformed");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        let config = dir.path().join(".git").join("config");
        let mut text = std::fs::read_to_string(&config).unwrap();
        text.push_str("[remote \"origin\"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n");
        std::fs::write(&config, text).unwrap();
        let out = run_git_raw(
            Some(&repo),
            &["config", "-z", "--get-regexp", REMOTE_KEYS],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert_eq!(fetch_scope(&repo, "origin").await, FetchScope::Heads);
    }

    /// Another remote's URL that isn't UTF-8 leaves the whole listing unread, so origin's
    /// tracking refspec proves nothing and the scope answers the strictest class. A lossy
    /// read would parse origin's record and answer `Tracking`.
    #[tokio::test]
    async fn fetch_scope_reads_a_non_utf8_listing_as_heads() {
        use std::io::Write;
        let dir = temp("scope-non-utf8");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        git(
            &repo,
            &["remote", "add", "origin", "https://example.invalid/o.git"],
        )
        .await;
        assert_eq!(fetch_scope(&repo, "origin").await, FetchScope::Tracking);
        let config = dir.path().join(".git").join("config");
        std::fs::OpenOptions::new()
            .append(true)
            .open(&config)
            .unwrap()
            .write_all(b"[remote \"junk\"]\n\turl = x\xff\n")
            .unwrap();
        let out = run_git_raw(
            Some(&repo),
            &["config", "-z", "--get-regexp", REMOTE_KEYS],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert!(
            String::from_utf8(out.stdout).is_err(),
            "the listing isn't UTF-8"
        );
        assert_eq!(fetch_scope(&repo, "origin").await, FetchScope::Heads);
    }

    /// `probe`'s decision table, every cell for the Tracking and Other scopes, and the
    /// local-upstream cells for Heads. Where the tracking tip resolves it stays the head
    /// unless the records show git merges something else: several attributed heads with
    /// one at the tip refuse, a sole record a later entry claims and the first does not
    /// is the head, and several attributed heads none of which the first entry claims
    /// refuse. A record the first entry claims, through any expansion of a short entry,
    /// keeps the tip. Where the tip is gone a sole attributed record of any kind is the
    /// head, and every other state refuses, except zero records and a gone local
    /// upstream. A local upstream is decided by its raw entry list ([`local_records`]): a
    /// later entry that differs from the first, an empty one included, stands down
    /// whatever the tip, entries that all repeat the first answer as one entry, and an
    /// empty listing keeps the tip. Under a Heads scope, which only a `.` remote reaches
    /// here, one entry or more keeps the tip, an empty later entry included, and with the
    /// tip gone a first entry then another stands down.
    #[test]
    fn merge_head_keeps_the_tip_unless_the_records_name_another_head() {
        use FetchScope::{Other, Tracking};
        let tip_sha = "c".repeat(40);
        let tip = || Some(tip_sha.clone());
        let rel = "a".repeat(40);
        let old = "b".repeat(40);
        let url = "https://example.invalid/acme/app";
        let rec = |sha: &str, what: &str| format!("{sha}\t\t{what} of {url}\n");
        let side = |sha: &str, what: &str| format!("{sha}\tnot-for-merge\t{what} of {url}\n");
        let entries: Vec<String> = vec![
            "refs/heads/old".into(),
            "refs/heads/release".into(),
            "refs/tags/release".into(),
            "refs/pull/7/head".into(),
        ];
        let none = side(&old, "branch 'main'");
        let sole = side(&old, "branch 'main'") + &rec(&rel, "branch 'release'");
        let sole_tag = rec(&rel, "tag 'release'");
        let sole_pull = rec(&rel, "'refs/pull/7/head'");
        let foreign = rec(&rel, "branch 'other'");
        let two = rec(&old, "branch 'old'") + &rec(&rel, "branch 'release'");
        let two_kinds = rec(&old, "branch 'old'") + &rec(&rel, "tag 'release'");
        let one_foreign = rec(&old, "branch 'old'") + &rec(&rel, "branch 'other'");
        let one_lead_twice = rec(&old, "branch 'old'") + &rec(&rel, "branch 'old'");
        let at_tip = rec(&tip_sha, "branch 'old'") + &rec(&rel, "branch 'release'");
        let first_elsewhere = rec(&old, "branch 'old'");
        let two_later = rec(&old, "branch 'release'") + &rec(&rel, "tag 'release'");
        let later_lead_twice = rec(&old, "branch 'release'") + &rec(&rel, "branch 'release'");
        let sole_branch = rec(&rel, "branch 'release'");
        let short_first: Vec<String> = vec!["release".into(), "refs/tags/release".into()];
        let single: Vec<String> = vec!["refs/heads/old".into()];
        let fetched = |name: &'static str| MergeHead::Fetched { sha: &rel, name };
        let t = || MergeHead::Tip(tip_sha.clone());
        let unproven = || MergeHead::Refuse(Refused::Unproven);
        let several = || MergeHead::Refuse(Refused::Several);
        for scope in [Tracking, Other] {
            let head = |records, tip| merge_head(scope, records, &entries, tip);
            let local = |list: &[&str], tip| {
                let (records, list) = local_records(list);
                merge_head(scope, records, &list, tip)
            };
            let one_entry = ["refs/heads/other"];
            let two_entries = ["refs/heads/other", "refs/heads/third"];
            let twice = ["refs/heads/other", "refs/heads/other"];
            let thrice = ["refs/heads/other", "refs/heads/other", "refs/heads/other"];
            let third_differs = ["refs/heads/other", "refs/heads/other", "refs/heads/third"];
            let then_empty = ["refs/heads/other", ""];
            let empty_between = ["refs/heads/other", "", "refs/heads/other"];
            let rows: Vec<(&str, MergeHead, MergeHead)> = vec![
                (
                    "local, tip",
                    local(
                        &entries.iter().map(String::as_str).collect::<Vec<_>>(),
                        tip(),
                    ),
                    MergeHead::StandDown,
                ),
                (
                    "local, an empty entry after the first, tip",
                    local(&then_empty, tip()),
                    MergeHead::StandDown,
                ),
                (
                    "local, an empty entry between two of the first, tip",
                    local(&empty_between, tip()),
                    MergeHead::StandDown,
                ),
                ("local, one entry, tip", local(&one_entry, tip()), t()),
                (
                    "local, one entry, gone",
                    local(&one_entry, None),
                    MergeHead::StandDown,
                ),
                (
                    "local, two entries, tip",
                    local(&two_entries, tip()),
                    MergeHead::StandDown,
                ),
                ("local, one entry twice, tip", local(&twice, tip()), t()),
                (
                    "local, one entry three times, tip",
                    local(&thrice, tip()),
                    t(),
                ),
                (
                    "local, one entry three times, gone",
                    local(&thrice, None),
                    MergeHead::StandDown,
                ),
                (
                    "local, third entry differs, tip",
                    local(&third_differs, tip()),
                    MergeHead::StandDown,
                ),
                (
                    "local, two entries, gone",
                    local(&two_entries, None),
                    MergeHead::StandDown,
                ),
                ("local, no entries, tip", local(&[], tip()), t()),
                (
                    "local, a failed read of the list (no entry: git exits 1), tip",
                    merge_head(scope, local_upstream_records(None), &[], tip()),
                    t(),
                ),
                ("unread, tip", head(Records::Unread, tip()), t()),
                ("unread, gone", head(Records::Unread, None), unproven()),
                (
                    "zero, tip",
                    head(Records::Read(&none), tip()),
                    if scope == Other {
                        MergeHead::StandDown
                    } else {
                        t()
                    },
                ),
                (
                    "zero, gone",
                    head(Records::Read(&none), None),
                    MergeHead::StandDown,
                ),
                (
                    "sole, tip",
                    head(Records::Read(&sole), tip()),
                    fetched("release"),
                ),
                (
                    "sole tag, tip",
                    head(Records::Read(&sole_tag), tip()),
                    fetched("release"),
                ),
                (
                    "sole pull ref, tip",
                    head(Records::Read(&sole_pull), tip()),
                    fetched("refs/pull/7/head"),
                ),
                (
                    "sole, the first entry's at another commit, tip",
                    head(Records::Read(&first_elsewhere), tip()),
                    t(),
                ),
                (
                    "two later entries, none the first's, tip",
                    head(Records::Read(&two_later), tip()),
                    several(),
                ),
                (
                    "one later lead twice, tip",
                    head(Records::Read(&later_lead_twice), tip()),
                    t(),
                ),
                (
                    "short first entry, sole tag, tip",
                    merge_head(scope, Records::Read(&sole_tag), &short_first, tip()),
                    t(),
                ),
                (
                    "short first entry, sole branch, tip",
                    merge_head(scope, Records::Read(&sole_branch), &short_first, tip()),
                    t(),
                ),
                (
                    "single entry, sole record of another name, tip",
                    merge_head(scope, Records::Read(&sole_branch), &single, tip()),
                    t(),
                ),
                (
                    "sole, gone",
                    head(Records::Read(&sole), None),
                    fetched("release"),
                ),
                (
                    "sole tag, gone",
                    head(Records::Read(&sole_tag), None),
                    fetched("release"),
                ),
                (
                    "sole pull ref, gone",
                    head(Records::Read(&sole_pull), None),
                    fetched("refs/pull/7/head"),
                ),
                (
                    "unattributed, tip",
                    head(Records::Read(&foreign), tip()),
                    t(),
                ),
                (
                    "unattributed, gone",
                    head(Records::Read(&foreign), None),
                    unproven(),
                ),
                (
                    "two, one at the tip",
                    head(Records::Read(&at_tip), tip()),
                    several(),
                ),
                (
                    "two, none at the tip",
                    head(Records::Read(&two), tip()),
                    t(),
                ),
                ("two, gone", head(Records::Read(&two), None), several()),
                (
                    "two kinds, gone",
                    head(Records::Read(&two_kinds), None),
                    several(),
                ),
                (
                    "one foreign, tip",
                    head(Records::Read(&one_foreign), tip()),
                    t(),
                ),
                (
                    "one foreign, gone",
                    head(Records::Read(&one_foreign), None),
                    unproven(),
                ),
                (
                    "one lead twice, gone",
                    head(Records::Read(&one_lead_twice), None),
                    unproven(),
                ),
            ];
            for (row, got, want) in rows {
                assert_eq!(got, want, "{scope:?} {row}");
            }
        }
        let heads_local = |list: &[&str]| {
            let (records, list) = local_records(list);
            merge_head(FetchScope::Heads, records, &list, tip())
        };
        let heads_rows: Vec<(&str, MergeHead, MergeHead)> = vec![
            (
                "local, an empty entry after the first, tip",
                heads_local(&["refs/heads/other", ""]),
                t(),
            ),
            (
                "local, an empty entry between two of the first, tip",
                heads_local(&["refs/heads/other", "", "refs/heads/other"]),
                t(),
            ),
            (
                "local, two entries, tip",
                heads_local(&["refs/heads/other", "refs/heads/third"]),
                t(),
            ),
            (
                "local, one entry twice, tip",
                heads_local(&["refs/heads/other", "refs/heads/other"]),
                t(),
            ),
            (
                "local, one entry, tip",
                heads_local(&["refs/heads/other"]),
                t(),
            ),
            (
                "local, gone first entry then another, no tip",
                {
                    let (records, list) = local_records(&["refs/heads/gone", "refs/heads/side"]);
                    merge_head(FetchScope::Heads, records, &list, None)
                },
                MergeHead::StandDown,
            ),
        ];
        for (row, got, want) in heads_rows {
            assert_eq!(got, want, "Heads {row}");
        }
        assert_eq!(
            sole_attributed_head(&sole, &entries),
            Some((rel.as_str(), "release"))
        );
        assert_eq!(sole_attributed_head(&foreign, &entries), None);
        assert_eq!(sole_attributed_head(&two, &entries), None);
    }

    /// The listing git prints for `list` (`config -z --get-all`: every entry NUL-ended),
    /// as [`probe`] reads it: the local records over the raw listing and the record
    /// entries. For no entry git prints nothing and exits 1, which [`probe`] reads as no
    /// listing (`None`, the table's failed-read row); an empty `list` builds empty bytes.
    fn local_records(list: &[&str]) -> (Records<'static>, Vec<String>) {
        let mut listing = Vec::new();
        for entry in list {
            listing.extend_from_slice(entry.as_bytes());
            listing.push(0);
        }
        (
            local_upstream_records(Some(&listing)),
            record_entries(Some(&listing)),
        )
    }

    /// The raw compare over `config -z --get-all` listings: a later entry that differs
    /// from the first in any byte, an empty or non-UTF-8 one included, differs; repeats of
    /// the first and a lone entry do not. A value-less key prints as a bare NUL, an empty
    /// entry (measured, git 2.51.1).
    #[test]
    fn raw_entries_differ_compares_every_later_entry_with_the_first_as_bytes() {
        let rows: [(&str, &[u8], bool); 14] = [
            ("one entry", b"refs/heads/a\0", false),
            ("a repeat", b"refs/heads/a\0refs/heads/a\0", false),
            ("two distinct", b"refs/heads/a\0refs/heads/b\0", true),
            ("an empty later entry", b"refs/heads/a\0\0", true),
            (
                "an empty between repeats",
                b"refs/heads/a\0\0refs/heads/a\0",
                true,
            ),
            ("an empty first entry", b"\0refs/heads/a\0", true),
            (
                "a later non-UTF-8 entry",
                b"refs/heads/a\0refs/heads/x\xffy\0",
                true,
            ),
            (
                "two identical non-UTF-8",
                b"refs/heads/x\xffy\0refs/heads/x\xffy\0",
                false,
            ),
            (
                "two non-UTF-8 entries that decode alike",
                b"refs/heads/x\xffy\0refs/heads/x\xfey\0",
                true,
            ),
            ("empty input", b"", false),
            ("a value-less key alone", b"\0", false),
            ("a value-less key after an entry", b"refs/heads/a\0\0", true),
            (
                "a later entry one byte longer",
                b"refs/heads/a\0refs/heads/ab\0",
                true,
            ),
            (
                "a later entry differing in case",
                b"refs/heads/a\0refs/heads/A\0",
                true,
            ),
        ];
        for (row, listing, want) in rows {
            assert_eq!(raw_entries_differ(listing), want, "{row}");
        }
        assert_eq!(
            String::from_utf8_lossy(b"refs/heads/x\xffy"),
            String::from_utf8_lossy(b"refs/heads/x\xfey"),
            "premise: a lossy decode reads the two entries alike"
        );
        assert_eq!(
            decoded_entries(Some(&b"refs/heads/a\0\0refs/heads/x\xffy\0"[..])),
            Vec::<String>::new(),
            "a listing that is not UTF-8 decodes to nothing"
        );
        assert_eq!(
            decoded_entries(Some(&b"refs/heads/a\0\0refs/heads/a\0"[..])),
            ["refs/heads/a", "refs/heads/a"],
            "empties dropped"
        );
        assert_eq!(decoded_entries(None), Vec::<String>::new(), "a failed read");
    }

    /// The record entries over `config -z --get-all` listings: every entry in order, an
    /// explicitly empty one (a value-less key prints the same lone NUL) as `HEAD`;
    /// nothing for a listing that is not UTF-8, a failed read or empty bytes. A listing
    /// with no empty entry reads exactly as [`decoded_entries`].
    #[test]
    fn record_entries_read_an_empty_entry_as_head() {
        type Row = (&'static str, Option<&'static [u8]>, &'static [&'static str]);
        let rows: [Row; 9] = [
            (
                "one entry",
                Some(b"refs/heads/main\0"),
                &["refs/heads/main"],
            ),
            (
                "an empty later entry",
                Some(b"refs/heads/main\0\0"),
                &["refs/heads/main", "HEAD"],
            ),
            (
                "an empty first entry",
                Some(b"\0refs/heads/main\0"),
                &["HEAD", "refs/heads/main"],
            ),
            (
                "an empty entry between repeats",
                Some(b"refs/heads/main\0\0refs/heads/main\0"),
                &["refs/heads/main", "HEAD", "refs/heads/main"],
            ),
            ("a lone NUL (a value-less key)", Some(b"\0"), &["HEAD"]),
            ("two empty entries", Some(b"\0\0"), &["HEAD", "HEAD"]),
            (
                "a listing that is not UTF-8",
                Some(b"refs/heads/main\0\0refs/heads/x\xffy\0"),
                &[],
            ),
            ("a failed read", None, &[]),
            ("empty bytes", Some(b""), &[]),
        ];
        for (row, listing, want) in rows {
            assert_eq!(record_entries(listing), want, "{row}");
        }
        let plain: [&[u8]; 3] = [
            b"refs/heads/main\0",
            b"refs/heads/main\0refs/heads/dev\0",
            b"refs/heads/main\0refs/tags/v1\0refs/heads/main\0",
        ];
        for listing in plain {
            assert_eq!(
                record_entries(Some(listing)),
                decoded_entries(Some(listing)),
                "{listing:?}"
            );
        }
        // The untracked target's entry: the same first entry wherever the listing's first
        // entry is not empty, and `HEAD` where it is.
        let first = |listing: &[u8]| {
            let read = |entries: Vec<String>| entries.into_iter().next();
            (
                read(record_entries(Some(listing))),
                read(decoded_entries(Some(listing))),
            )
        };
        let same: [&[u8]; 4] = [
            b"refs/heads/main\0",
            b"refs/heads/main\0\0",
            b"refs/heads/main\0\0refs/heads/dev\0",
            b"refs/heads/main\0refs/heads/x\xffy\0",
        ];
        for listing in same {
            let (record, decoded) = first(listing);
            assert_eq!(record, decoded, "{listing:?}");
        }
        assert_eq!(
            first(b"\0refs/heads/main\0"),
            (Some("HEAD".into()), Some("refs/heads/main".into()))
        );
        assert_eq!(first(b"\0"), (Some("HEAD".into()), None));
    }

    /// An ordinary remote's fetch for the entries (`refs/heads/main`, ""): git writes the
    /// branch's record and the remote's HEAD as a bare-URL record, two merge heads, and
    /// bare `git pull --rebase` refuses (measured, git 2.51.1), so the guard refuses with
    /// git's line whether the remote's HEAD is at the tip's commit or another, and whether
    /// the tip resolves or not (an untracked target has none, whichever entry is empty).
    /// A remote whose HEAD is not advertised (a symbolic HEAD naming a missing branch)
    /// writes the branch's record alone, which keeps the tip; a detached HEAD is fetched as
    /// a second head.
    #[test]
    fn an_empty_merge_entry_on_an_ordinary_remote_is_a_second_head() {
        use FetchScope::{Other, Tracking};
        let tip_sha = "c".repeat(40);
        let other = "d".repeat(40);
        let url = "https://example.invalid/acme/app";
        let branch = format!("{tip_sha}\t\tbranch 'main' of {url}\n");
        let side = format!("{other}\tnot-for-merge\tbranch 'dev' of {url}\n");
        let head_at_tip = format!("{branch}{tip_sha}\t\t{url}\n{side}");
        let head_elsewhere = format!("{branch}{other}\t\t{url}\n{side}");
        let no_head = format!("{branch}{side}");
        let later = record_entries(Some(b"refs/heads/main\0\0"));
        let first = record_entries(Some(b"\0refs/heads/main\0"));
        let several = || MergeHead::Refuse(Refused::Several);
        for scope in [Tracking, Other] {
            let head = |records, entries: &[String], tip| merge_head(scope, records, entries, tip);
            let tip = || Some(tip_sha.clone());
            let rows: Vec<(&str, MergeHead, MergeHead)> = vec![
                (
                    "HEAD at the tip, tip",
                    head(Records::Read(&head_at_tip), &later, tip()),
                    several(),
                ),
                (
                    "HEAD elsewhere, tip",
                    head(Records::Read(&head_elsewhere), &later, tip()),
                    several(),
                ),
                (
                    "HEAD at the tip, gone",
                    head(Records::Read(&head_at_tip), &later, None),
                    several(),
                ),
                (
                    "HEAD elsewhere, gone",
                    head(Records::Read(&head_elsewhere), &later, None),
                    several(),
                ),
                (
                    "untracked, the empty entry first",
                    head(Records::Read(&head_elsewhere), &first, None),
                    several(),
                ),
                (
                    "no HEAD record, tip",
                    head(Records::Read(&no_head), &later, tip()),
                    MergeHead::Tip(tip_sha.clone()),
                ),
            ];
            for (row, got, want) in rows {
                assert_eq!(got, want, "{scope:?} {row}");
            }
        }
    }

    /// Bare-URL records, the remote's HEAD, each count as a head: git's fetch writes one
    /// per empty entry, so (`refs/heads/old`, "", "") with `old` gone from the remote writes
    /// two at one sha and bare `git pull --rebase` refuses (measured, git 2.51.1), whether a
    /// stale tip survives (`Other`, no prune) or not. A sole bare-URL record beside a first
    /// entry whose branch is gone is the head, named `HEAD`. Git writes the records of
    /// (`main`, "", `dev`) in the order dev, main, the URL (measured): three heads.
    #[test]
    fn each_bare_url_record_is_a_head_of_its_own() {
        use FetchScope::{Other, Tracking};
        let url = "https://example.invalid/acme/app";
        let remote_head = "e".repeat(40);
        let stale = "c".repeat(40);
        let side = format!("{}\tnot-for-merge\tbranch 'dev' of {url}\n", "d".repeat(40));
        let bare = format!("{remote_head}\t\t{url}\n");
        let two_bare = format!("{bare}{bare}{side}");
        let one_bare = format!("{bare}{side}");
        let old_twice_empty = record_entries(Some(b"refs/heads/old\0\0\0"));
        let main_then_empty = record_entries(Some(b"refs/heads/main\0\0"));
        let three = format!(
            "{d}\t\tbranch 'dev' of {url}\n{stale}\t\tbranch 'main' of {url}\n{bare}",
            d = "d".repeat(40)
        );
        let main_empty_dev = record_entries(Some(b"refs/heads/main\0\0refs/heads/dev\0"));
        let several = || MergeHead::Refuse(Refused::Several);
        let fetched = || MergeHead::Fetched {
            sha: &remote_head,
            name: "HEAD",
        };
        let rows = [
            (
                "two bare-URL records, a stale tip",
                merge_head(
                    Other,
                    Records::Read(&two_bare),
                    &old_twice_empty,
                    Some(stale.clone()),
                ),
                several(),
            ),
            (
                "two bare-URL records, the tip gone",
                merge_head(Tracking, Records::Read(&two_bare), &old_twice_empty, None),
                several(),
            ),
            (
                "a sole bare-URL record, the tip gone",
                merge_head(Tracking, Records::Read(&one_bare), &main_then_empty, None),
                fetched(),
            ),
            (
                "a sole bare-URL record, a stale tip",
                merge_head(
                    Other,
                    Records::Read(&one_bare),
                    &main_then_empty,
                    Some(stale.clone()),
                ),
                fetched(),
            ),
        ];
        for (row, got, want) in rows {
            assert_eq!(got, want, "{row}");
        }
        for scope in [Tracking, Other] {
            assert_eq!(
                merge_head(
                    scope,
                    Records::Read(&three),
                    &main_empty_dev,
                    Some(stale.clone())
                ),
                several(),
                "{scope:?} three heads in git's order"
            );
        }
    }

    /// The unattributed cell: one for-merge record no merge entry claims, as a foreign
    /// fetch writes, with the tracking tip gone proves no head, so the probe refuses.
    #[test]
    fn an_unattributed_record_with_the_tip_gone_refuses() {
        let url = "https://example.invalid/acme/app";
        let text = format!("{}\t\tbranch 'other' of {url}\n", "a".repeat(40));
        let entries = vec![
            "refs/heads/old".to_string(),
            "refs/tags/release".to_string(),
        ];
        for scope in [FetchScope::Tracking, FetchScope::Other] {
            assert_eq!(
                merge_head(scope, Records::Read(&text), &entries, None),
                MergeHead::Refuse(Refused::Unproven),
                "{scope:?}"
            );
        }
    }

    /// A for-merge record of an annotated tag holds the tag object's id, so the helper
    /// peels the record before comparing it with the upstream's commit; another commit
    /// and a ref that does not resolve prove nothing.
    #[tokio::test]
    async fn a_sole_fetched_record_proves_the_upstream_s_commit_once_peeled() {
        let dir = temp("sole-fetched");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        configure(&repo).await;
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "one"]).await;
        git(&repo, &["tag", "-a", "-m", "rel", "rel"]).await;
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        git(&repo, &["fetch", "-q", ".", "refs/tags/rel"]).await;
        let tag_object = rev(&repo, "refs/tags/rel").await;
        let tag_commit = rev(&repo, "refs/tags/rel^{commit}").await;
        assert_ne!(tag_object, tag_commit, "premise: the tag is annotated");
        let text = read_fetch_head(&repo).await.unwrap();
        assert_eq!(
            for_merge_shas(&text),
            vec![tag_object.as_str()],
            "premise: the one record holds the tag object"
        );
        assert_eq!(
            sole_fetched_upstream(&repo, "refs/tags/rel").await,
            Some(tag_commit)
        );
        assert_eq!(sole_fetched_upstream(&repo, "refs/heads/main").await, None);
        assert_eq!(
            sole_fetched_upstream(&repo, "refs/heads/nosuch").await,
            None
        );
    }

    /// The attribution rule: a record belongs to a merge entry when its
    /// description starts with the lead git's note rule writes for any of the entry's six
    /// `refname_match` expansions, whatever kind of ref it is.
    #[test]
    fn attribute_follows_git_s_note_rule_for_every_expansion() {
        let url = "file:///srv/origin.git";
        let rows: [(&str, &str, &str, Option<&str>); 18] = [
            ("a", "refs/heads/x", "branch 'x' of ", Some("x")),
            ("b", "x", "branch 'x' of ", Some("x")),
            ("c", "heads/x", "branch 'x' of ", Some("x")),
            ("d", "refs/tags/t1", "tag 't1' of ", Some("t1")),
            ("e", "t1", "tag 't1' of ", Some("t1")),
            ("f", "tags/t1", "tag 't1' of ", Some("t1")),
            ("g", "main", "tag 'main' of ", Some("main")),
            (
                "h",
                "refs/remotes/up/y",
                "remote-tracking branch 'up/y' of ",
                Some("up/y"),
            ),
            (
                "i",
                "remotes/up/y",
                "remote-tracking branch 'up/y' of ",
                Some("up/y"),
            ),
            (
                "j",
                "up/y",
                "remote-tracking branch 'up/y' of ",
                Some("up/y"),
            ),
            (
                "k",
                "up",
                "remote-tracking branch 'up/HEAD' of ",
                Some("up/HEAD"),
            ),
            (
                "l",
                "refs/pull/7/head",
                "'refs/pull/7/head' of ",
                Some("refs/pull/7/head"),
            ),
            (
                "m",
                "pull/7/head",
                "'refs/pull/7/head' of ",
                Some("refs/pull/7/head"),
            ),
            ("n", "HEAD", "", Some("HEAD")),
            ("o", "x", "branch 'xy' of ", None),
            ("o", "x", "tag 'y' of ", None),
            ("o", "x", "'refs/heads/x' of ", None),
            ("p", "HEAD", "branch 'x' of ", None),
        ];
        for (row, entry, lead, name) in rows {
            let description = format!("{lead}{url}");
            assert_eq!(
                attribute(&description, &[entry.to_string()]),
                name.map(|name| (lead, name)),
                "row {row}: {entry} / {description}"
            );
        }
    }

    /// Only records this branch's own `branch.<b>.merge` entries account for prove git's
    /// refusal. The race a foreign fetch opens (it rewrites `FETCH_HEAD` between the
    /// probe's fetch and its read) cannot be staged with real git, since the probe's own
    /// fetch rewrites the file, so these rows are the pin.
    #[test]
    fn several_merge_heads_needs_every_record_attributed_to_this_branch() {
        let tip = "a".repeat(40);
        let other = "b".repeat(40);
        let url = "https://example.invalid/acme/app";
        let rec = |sha: &str, what: &str| format!("{sha}\t\t{what} of {url}\n");
        let entries = |list: &[&str]| list.iter().map(|e| e.to_string()).collect::<Vec<_>>();
        let both = entries(&["refs/heads/main", "refs/heads/other"]);
        let two = rec(&tip, "branch 'main'") + &rec(&other, "branch 'other'");

        assert!(several_merge_heads(&two, &tip, &both), "both configured");
        assert!(
            several_merge_heads(&two, &tip, &entries(&["main", "refs/heads/other"])),
            "a short entry"
        );
        assert!(several_merge_heads(
            &(rec(&tip.to_uppercase(), "branch 'main'") + &rec(&other, "branch 'other'")),
            &tip,
            &both
        ));
        assert!(
            !several_merge_heads(&two, &tip, &entries(&["refs/heads/main"])),
            "a record naming a branch outside the merge set"
        );
        assert!(
            !several_merge_heads(
                &two,
                &tip,
                &entries(&["refs/heads/main", "main", "refs/heads/main"])
            ),
            "the full and short spelling of one branch, and an unconfigured second record"
        );
        assert!(
            !several_merge_heads(
                &(rec(&tip, "branch 'main'") + &rec(&other, "tag 'other'")),
                &tip,
                &both
            ),
            "a tag record"
        );
        assert!(!several_merge_heads(&two, &tip, &[]), "no entries");
        assert!(
            !several_merge_heads(&two, &"d".repeat(40), &both),
            "no record names the new tip: another fetch rewrote the file"
        );
        assert!(
            !several_merge_heads(
                &(rec(&tip, "branch 'main'") + &rec(&tip, "branch 'main'")),
                &tip,
                &both
            ),
            "one branch twice"
        );
        assert!(!several_merge_heads(
            &rec(&tip, "branch 'main'"),
            &tip,
            &both
        ));
        let marked = rec(&tip, "branch 'main'")
            + &format!("{other}\tnot-for-merge\tbranch 'other' of {url}\n");
        assert!(!several_merge_heads(&marked, &tip, &both));
    }

    #[test]
    fn read_output_is_text_only_when_it_is_utf8() {
        assert_eq!(strict_text(b"sub\n".to_vec()), Some("sub\n".to_string()));
        assert_eq!(strict_text(b"s\xff".to_vec()), None);
        assert_eq!(strict_text(b"s\xfe".to_vec()), None);
    }

    /// The merge-base read decides between a plan, the replay arm and a refusal; a read
    /// that answers neither 0 nor 1 never stands down.
    #[test]
    fn an_unread_merge_base_refuses() {
        assert_eq!(
            related_base(MergeBase::Found("abc".into())).unwrap(),
            Some("abc".to_string())
        );
        assert_eq!(related_base(MergeBase::Absent).unwrap(), None);
        assert!(
            matches!(
                related_base(MergeBase::Unknown),
                Err(AppError::Command(m)) if m == COMMITS_AT_RISK_UNREAD
            ),
            "an unread merge base"
        );
    }

    #[test]
    fn gitlink_candidates_read_the_commits_own_side() {
        let s = "1".repeat(40);
        let z = "0".repeat(40);
        let rec =
            |commit: &str, parents: &str, raw: String| format!("\0{commit}\t{parents}\n\n{raw}\n");
        let scan = [
            rec("root", "", format!(":000000 160000 {z} {s} A\troot-sub")),
            rec("add", "p", format!(":000000 160000 {z} {s} A\tadded")),
            rec("pointer", "p", format!(":160000 160000 {s} {s} M\tmoved")),
            rec(
                "typechange",
                "p",
                format!(":100644 160000 {s} {s} T\ttyped"),
            ),
            rec("delete", "p", format!(":160000 000000 {s} {z} D\tdeleted")),
            rec("unlink", "p", format!(":160000 100644 {s} {s} T\tunlinked")),
            rec(
                "merge",
                "p q",
                format!("::100644 100644 160000 {s} {s} {s} MM\tmerged"),
            ),
            rec(
                "merge-parent",
                "p q",
                format!("::160000 160000 100644 {s} {s} {s} MM\tparent-side"),
            ),
            rec(
                "quoted",
                "p",
                format!(":000000 160000 {z} {s} A\t\"q\\tuoted\""),
            ),
        ]
        .concat();
        assert_eq!(
            gitlink_candidates(&scan),
            vec![
                ("add", "added"),
                ("pointer", "moved"),
                ("typechange", "typed"),
                ("merge", "merged"),
            ]
        );
    }

    /// The proof walk reads one run per commit, in scan order, and no commit past the
    /// cap: a proof only the 17th commit holds is never read.
    #[test]
    fn proof_groups_take_one_run_per_commit_up_to_the_cap() {
        let commits: Vec<String> = (1..=17).map(|n| format!("c{n}")).collect();
        let mut candidates: Vec<(&str, &str)> = Vec::new();
        for (i, commit) in commits.iter().enumerate() {
            let paths: &[&str] = if i == 2 { &["a", "b", "c"] } else { &["p"] };
            candidates.extend(paths.iter().map(|path| (commit.as_str(), *path)));
        }
        let groups: Vec<&[(&str, &str)]> = proof_groups(&candidates).collect();
        assert_eq!(groups.len(), GITLINK_PROOF_COMMITS, "groups");
        let leaders: Vec<&str> = groups.iter().map(|group| group[0].0).collect();
        let first_sixteen: Vec<&str> = commits[..16].iter().map(String::as_str).collect();
        assert_eq!(leaders, first_sixteen, "leaders in order");
        assert_eq!(groups[0], &[("c1", "p")][..], "commit 1 in the first");
        assert_eq!(
            groups[2],
            &[("c3", "a"), ("c3", "b"), ("c3", "c")][..],
            "the third holds its three pairs"
        );
        assert!(
            groups
                .iter()
                .flat_map(|g| g.iter())
                .all(|(c, _)| *c != "c17"),
            "commit 17 is in no group"
        );
        let mut oracle: Vec<&str> = Vec::new();
        for (commit, _) in &candidates {
            if !oracle.contains(commit) {
                oracle.push(commit);
            }
        }
        oracle.truncate(GITLINK_PROOF_COMMITS);
        assert_eq!(
            leaders, oracle,
            "the contains-then-push list, cut at the cap"
        );
        assert_eq!(proof_groups(&[]).count(), 0, "an empty list");
    }

    #[test]
    fn the_submodule_clauses_read_a_failed_read_as_no_proof() {
        let ok = |s: &str| Some((0, s.to_string()));
        assert!(recurse_proven(ok("true\n").as_ref()));
        for read in [
            ok("false\n"),
            Some((1, String::new())),
            Some((128, "true\n".to_string())),
            None,
        ] {
            assert!(!recurse_proven(read.as_ref()), "recurse {read:?}");
        }
        assert!(submodules_configured(
            ok("submodule.sub.url\n./sub\0").as_ref()
        ));
        assert!(submodules_configured(
            ok("submodule.a.b.path\nsub\0").as_ref()
        ));
        for read in [
            ok(""),
            ok("submodule.a/../b.url\nx\0"),
            ok("submodule..url\nx\0"),
            Some((1, String::new())),
            None,
        ] {
            assert!(!submodules_configured(read.as_ref()), "configured {read:?}");
        }
        let maps = |listing: &str, path: &str| gitmodules_maps(ok(listing).as_ref(), path);
        assert!(maps("submodule.sub.path\nsub\0", "sub"));
        assert!(maps("submodule.a.b.path\nsub\0", "sub"), "a dotted name");
        assert!(!maps("submodule.sub.path\nother\0", "sub"));
        assert!(
            !maps("submodule.s.path\nother\0submodule.s.path\nsub\0", "sub"),
            "only a name's first value counts"
        );
        assert!(
            !maps("submodule.s.path\n-sub\0", "-sub"),
            "git refuses a dash"
        );
        assert!(
            !maps("submodule.a/../b.path\nsub\0", "sub"),
            "an invalid name"
        );
        assert!(!maps("submodule.s.path\0", "sub"), "a valueless path");
        assert!(
            !maps(
                "submodule.sub.ignore\0submodule.sub.path\nsub\0submodule.sub.url\n./sub\0",
                "sub"
            ),
            "a valueless key before the path"
        );
        assert!(
            !maps("submodule.sub.path\nsub\0submodule.sub.url\0", "sub"),
            "a valueless key after the path"
        );
        assert!(
            maps(
                "submodule.sub.path\nsub\0submodule.sub.url\n./sub\0submodule.sub.branch\nmain\0",
                "sub"
            ),
            "other keys beside the path"
        );
        assert!(!gitmodules_maps(Some((1, String::new())).as_ref(), "sub"));
        assert!(!gitmodules_maps(None, "sub"));
    }

    /// The fns that replay a guarded rebase, every one through [`run_rebase`].
    /// What runs a pull's rebase, by the syntax that runs it: a `run_rebase` call or an
    /// argv array led by `"pull"`. Each runner but a core is called only by its core.
    const REBASE_RUNNERS: [(&str, Option<&str>); 6] = [
        ("guarded_pull", Some("git_pull_core")),
        ("guarded_pull_autostash", Some("git_pull_autostash_core")),
        ("git_pull_rebase_decided_core", None),
        (
            "decided_autostash_run",
            Some("git_pull_rebase_decided_autostash_core"),
        ),
        ("bare_pull_fallthrough", Some("git_pull_core")),
        ("stash_pull_fallthrough", Some("git_pull_autostash_core")),
    ];

    /// The four cores every rebase-mode pull enters through.
    const REBASE_CORES: [&str; 4] = [
        "git_pull_core",
        "git_pull_autostash_core",
        "git_pull_rebase_decided_core",
        "git_pull_rebase_decided_autostash_core",
    ];

    fn production_cut(file: &str, text: &str) -> String {
        let text = text.replace("\r\n", "\n");
        let end = text
            .find("\n#[cfg(test)]\nmod tests {")
            .unwrap_or_else(|| panic!("{file}: the test module"));
        text[..end].to_string()
    }

    /// The rebase half of the subtree roster, over the production cuts of pull_guard.rs,
    /// remote/pull.rs and autostash.rs: the fns running a pull's rebase are
    /// [`REBASE_RUNNERS`], each runner's callers are its core alone, and each of
    /// [`REBASE_CORES`] calls `refuse_subtree_rebase_pull` ahead of its first runner call.
    /// Out of its sight: a runner's caller in another file (the MCP's calls reach the cores)
    /// and a pull's rebase run through anything but `run_rebase` or a `"pull"` array.
    fn rebase_roster_violations(files: &[(&str, String)]) -> Vec<String> {
        use crate::source_scan::Scan;
        let mut violations = Vec::new();
        let mut runners = Vec::new();
        for (file, text) in files {
            let indexed = crate::source_scan::index(file, text);
            for item in indexed.fns() {
                let scan = Scan::of_item(&item.name, &indexed, item);
                let named = |name: &str| {
                    scan.reach(name)
                        .iter()
                        .filter(|call| call.name().rsplit("::").next() == Some(name))
                        .map(|call| call.at().start)
                        .collect::<Vec<_>>()
                };
                let pull_argv = scan.lits().iter().any(|lit| {
                    lit.value() == Some("pull")
                        && lit.parent().is_some_and(|array| {
                            array.kind() == crate::source_scan::Kind::Array
                                && array.src()[1..].trim_start().starts_with(lit.src())
                        })
                });
                if !named("run_rebase").is_empty() || pull_argv {
                    runners.push(item.name.clone());
                }
                for (runner, core) in REBASE_RUNNERS {
                    let Some(core) = core else { continue };
                    if item.name != core && !named(runner).is_empty() {
                        violations.push(format!(
                            "{file} {}: calls {runner}, which only {core} may call",
                            item.name
                        ));
                    }
                }
                if REBASE_CORES.contains(&item.name.as_str()) {
                    let first_run = REBASE_RUNNERS
                        .iter()
                        .filter(|(runner, _)| *runner != item.name)
                        .flat_map(|(runner, _)| named(runner))
                        .chain(named("run_rebase"))
                        .min();
                    let refusal = named("refuse_subtree_rebase_pull").into_iter().min();
                    if !matches!((refusal, first_run), (Some(r), Some(run)) if r < run) {
                        violations.push(format!(
                            "{file} {}: no refuse_subtree_rebase_pull call ahead of its first runner call",
                            item.name
                        ));
                    }
                }
            }
        }
        let mut expected: Vec<String> = REBASE_RUNNERS.iter().map(|(r, _)| r.to_string()).collect();
        expected.sort();
        runners.sort();
        if runners != expected {
            violations.push(format!("the fns running a pull's rebase: {runners:?}"));
        }
        violations
    }

    fn rebase_roster_files() -> Vec<(&'static str, String)> {
        vec![
            (
                "pull_guard.rs",
                production_cut("pull_guard.rs", include_str!("pull_guard.rs")),
            ),
            (
                "remote/pull.rs",
                production_cut("remote/pull.rs", include_str!("remote/pull.rs")),
            ),
            (
                "autostash.rs",
                production_cut("autostash.rs", include_str!("autostash.rs")),
            ),
        ]
    }

    #[test]
    fn every_rebase_pull_core_refuses_a_subtree_config_first() {
        assert_eq!(
            rebase_roster_violations(&rebase_roster_files()),
            Vec::<String>::new()
        );
    }

    /// In-memory controls: site 16's call deleted; a production fn that calls `run_rebase`;
    /// one that calls `guarded_pull`. Each yields its exact violation list.
    #[test]
    fn the_rebase_roster_names_each_control_exactly() {
        let files = rebase_roster_files();
        let with = |at: usize, text: String| {
            let mut files = files.clone();
            files[at].1 = text;
            rebase_roster_violations(&files)
        };
        let call = "    refuse_invalid_autostash_keys(&repo_path).await?;\n    refuse_subtree_rebase_pull(&repo_path).await?;\n";
        assert_eq!(files[0].1.matches(call).count(), 2);
        assert_eq!(
            with(
                0,
                files[0].1.replacen(
                    call,
                    "    refuse_invalid_autostash_keys(&repo_path).await?;\n",
                    1
                )
            ),
            vec![
                "pull_guard.rs git_pull_rebase_decided_core: no refuse_subtree_rebase_pull call ahead of its first runner call"
                    .to_string()
            ]
        );
        let rebase =
            "\nasync fn extra_rebase(repo: &str) {\n    let _ = run_rebase(repo, &[]).await;\n}\n";
        let mut runners: Vec<&str> = REBASE_RUNNERS.iter().map(|(r, _)| *r).collect();
        runners.push("extra_rebase");
        runners.sort();
        assert_eq!(
            with(0, format!("{}{rebase}", files[0].1)),
            vec![format!("the fns running a pull's rebase: {runners:?}")]
        );
        let pull = "\nasync fn extra_pull(state: &AppState, repo: &str) {\n    let _ = crate::git::pull_guard::guarded_pull(state, repo).await;\n}\n";
        assert_eq!(
            with(1, format!("{}{pull}", files[1].1)),
            vec![
                "remote/pull.rs extra_pull: calls guarded_pull, which only git_pull_core may call"
                    .to_string()
            ]
        );
    }

    const REBASE_CALLERS: [&str; 4] = [
        "guarded_pull",
        "guarded_pull_autostash",
        "git_pull_rebase_decided_core",
        "decided_autostash_run",
    ];

    /// This file's production half, CRLF read as LF.
    fn production_source() -> String {
        let text = include_str!("pull_guard.rs").replace("\r\n", "\n");
        let end = text
            .find("\n#[cfg(test)]\nmod tests {")
            .expect("the test module");
        text[..end].to_string()
    }

    /// The rebase-budget pin: every `rebase_argv` call sits inside a `run_rebase` call,
    /// `run_rebase`'s and `run_pinned_merge`'s one `run_git_raw` call each pass
    /// `WORKTREE_OP_TIMEOUT` last, and the fns calling `run_rebase` are
    /// [`REBASE_CALLERS`], compared whole. Out of its sight: a rebase argv built anywhere
    /// but `rebase_argv`, and a merge argv run through anything but `run_pinned_merge`.
    fn rebase_budget_violation(text: &str) -> Result<(), String> {
        let indexed = crate::source_scan::index("pull_guard.rs", text);
        let mut callers = Vec::new();
        for item in indexed.fns() {
            let scan = crate::source_scan::Scan::of_item(&item.name, &indexed, item);
            let helpers = scan.calls("run_rebase");
            for argv in scan.calls("rebase_argv").iter() {
                let at = argv.at();
                if !helpers
                    .iter()
                    .any(|h| h.at().start <= at.start && at.end <= h.at().end)
                {
                    return Err(format!(
                        "{}: a `rebase_argv` call outside `run_rebase`",
                        item.name
                    ));
                }
            }
            if item.name == "run_rebase" || item.name == "run_pinned_merge" {
                let runs = scan.calls("run_git_raw");
                let budgeted = runs.len() == 1
                    && runs.iter().all(|run| {
                        run.last_arg()
                            .is_some_and(|last| last.is("WORKTREE_OP_TIMEOUT"))
                    });
                if !budgeted {
                    return Err(format!(
                        "{}: its one `run_git_raw` call must pass `WORKTREE_OP_TIMEOUT` last",
                        item.name
                    ));
                }
            } else if !helpers.is_empty() {
                callers.push(item.name.as_str());
            }
        }
        if callers != REBASE_CALLERS {
            return Err(format!("callers of `run_rebase`: {callers:?}"));
        }
        Ok(())
    }

    #[test]
    fn every_guarded_rebase_runs_on_the_worktree_budget() {
        assert_eq!(WORKTREE_OP_TIMEOUT, std::time::Duration::from_secs(600));
        let text = production_source();
        assert_eq!(rebase_budget_violation(&text), Ok(()));
        let site = "run_rebase(\n        repo,\n        &rebase_argv(autostash, None, &plan.new_tip, &plan.base),\n    )";
        let mutant = text.replacen(
            site,
            "run_git_raw(Some(repo), &rebase_argv(autostash, None, &plan.new_tip, &plan.base), DEFAULT_TIMEOUT)",
            1,
        );
        assert_ne!(mutant, text, "the control's site is in the source");
        assert_eq!(
            rebase_budget_violation(&mutant),
            Err("guarded_pull: a `rebase_argv` call outside `run_rebase`".to_string())
        );
        for runner in ["run_rebase", "run_pinned_merge"] {
            let scan = crate::source_scan::Scan::of_fn("pull_guard.rs", &text, runner);
            let budget = scan
                .calls("run_git_raw")
                .expect_one()
                .last_arg()
                .expect("a budget argument")
                .at();
            let start = text.find(scan.text()).expect("the fn's text") + budget.start;
            let mutant =
                crate::source_scan::spliced(&text, start..start + budget.len(), "DEFAULT_TIMEOUT");
            assert_eq!(
                rebase_budget_violation(&mutant),
                Err(format!(
                    "{runner}: its one `run_git_raw` call must pass `WORKTREE_OP_TIMEOUT` last"
                )),
                "{runner}"
            );
        }
    }

    /// Every stand-down after the probe's fetch re-checks the branch: a switch landing
    /// after the first post-fetch check fires no hook, so the later sites are pinned by
    /// shape. Inside `probe` after its fetch call, and anywhere in `replay_refusal`, no
    /// bare `Ok(None)` may appear, and `stand_down` makes exactly one
    /// `ensure_branch_current` call, ahead of its `Ok(None)`. Out of its sight: a
    /// stand-down returned from a callee.
    fn bare_stand_downs(text: &str) -> Vec<String> {
        let mut found = Vec::new();
        let scan = crate::source_scan::Scan::of_fn("pull_guard.rs", text, "stand_down");
        let checks = scan.calls("ensure_branch_current");
        let ahead = scan
            .calls("Ok")
            .filter(|call| call.args_are(&["None"]))
            .first()
            .map_or(0, |ok| checks.before(&ok).len());
        if checks.len() != 1 || ahead != 1 {
            found.push(format!(
                "stand_down: {} `ensure_branch_current` calls, {ahead} ahead of its `Ok(None)`",
                checks.len()
            ));
        }
        for name in ["probe", "replay_refusal"] {
            let scan = crate::source_scan::Scan::of_fn("pull_guard.rs", text, name);
            let calls = scan.calls("Ok");
            let after = match name {
                "probe" => calls.after(&scan.calls("run_git_with_creds_once").expect_one()),
                _ => calls,
            };
            let bare = after.filter(|call| call.args_are(&["None"])).len();
            if bare > 0 {
                found.push(format!("{name}: {bare} bare `Ok(None)` past the fetch"));
            }
        }
        found
    }

    #[test]
    fn every_post_fetch_stand_down_rechecks_the_branch() {
        let text = production_source();
        assert_eq!(bare_stand_downs(&text), Vec::<String>::new());
        let site = "let MergeBase::Found(fork_point) = fork_point else {\n        return stand_down(repo, target).await;";
        let mutant = text.replacen(
            site,
            "let MergeBase::Found(fork_point) = fork_point else {\n        return Ok(None);",
            1,
        );
        assert_ne!(mutant, text, "the control's site is in the source");
        assert_eq!(
            bare_stand_downs(&mutant),
            vec!["probe: 1 bare `Ok(None)` past the fetch".to_string()]
        );
        let check = "    ensure_branch_current(repo, &target.branch).await?;\n    Ok(None)\n}";
        let unchecked = text.replacen(check, "    Ok(None)\n}", 1);
        assert_ne!(unchecked, text, "the control's site is in the source");
        assert_eq!(
            bare_stand_downs(&unchecked),
            vec![
                "stand_down: 0 `ensure_branch_current` calls, 0 ahead of its `Ok(None)`"
                    .to_string()
            ]
        );
    }

    #[test]
    fn parse_dropped_reads_every_nul_separated_field() {
        // `\x00` before a digit: a bare `\0` there reads as an octal escape.
        let out = "abc\0first subject\0Ada\x002026-08-28T23:37:38-04:00\n\
                   def\0second\0Bob\x002026-08-27T10:00:00+00:00\n";
        assert_eq!(
            parse_dropped(out),
            vec![
                DroppedCommit {
                    sha: "abc".into(),
                    subject: "first subject".into(),
                    author: "Ada".into(),
                    author_date: "2026-08-28T23:37:38-04:00".into(),
                },
                DroppedCommit {
                    sha: "def".into(),
                    subject: "second".into(),
                    author: "Bob".into(),
                    author_date: "2026-08-27T10:00:00+00:00".into(),
                },
            ]
        );
    }

    #[test]
    fn parse_dropped_skips_a_short_record() {
        // A half-filled commit would present a blank author or date as fact.
        assert_eq!(parse_dropped("abc\0subject\0Ada\n"), vec![]);
        assert_eq!(parse_dropped(""), vec![]);
    }

    fn dropped_fixture(n: usize) -> Vec<DroppedCommit> {
        (0..n)
            .map(|i| DroppedCommit {
                sha: format!("sha{i}"),
                subject: "s".into(),
                author: "a".into(),
                author_date: "d".into(),
            })
            .collect()
    }

    /// The skip above is only safe because the count reconciles: an under-reported
    /// drop set would have the user approve a drop that takes more than it named,
    /// and a set that shrank to empty would stand the guard down into the very
    /// vaporize it exists to prevent. Every non-matching case refuses.
    #[test]
    fn reconcile_dropped_fails_closed_on_any_count_mismatch() {
        assert_eq!(
            reconcile_dropped(dropped_fixture(2), Some(2)).unwrap(),
            dropped_fixture(2)
        );
        for counted in [Some(3), Some(1), Some(0), None] {
            let err = reconcile_dropped(dropped_fixture(2), counted)
                .expect_err("a count that disagrees must refuse");
            assert!(
                matches!(&err, AppError::Command(m) if m.contains("commits at risk")),
                "counted={counted:?} → {err:?}"
            );
        }
        // The empty range is the promptless path and must still pass cleanly.
        assert_eq!(reconcile_dropped(Vec::new(), Some(0)).unwrap(), vec![]);
    }

    /// The three arms that mean "the op failed" — a conflicted REAPPLY is not one
    /// of them, because the rebase itself landed.
    #[test]
    fn settled_journal_error_reports_only_a_failed_op() {
        assert_eq!(
            settled_journal_error(&Err(AppError::Command("boom".into()))).as_deref(),
            Some("boom")
        );
        assert_eq!(
            settled_journal_error(&Ok(AutostashOutcome::OpFailedRestored {
                stderr: "restored".into(),
                lost_stash: None,
            }))
            .as_deref(),
            Some("restored")
        );
        assert_eq!(
            settled_journal_error(&Ok(AutostashOutcome::OpFailedStashKept {
                stderr: "kept".into(),
                in_progress: true,
                holds_staged: false,
                restored: false,
                unidentified: false,
                lost_stash: None,
            }))
            .as_deref(),
            Some("kept")
        );
        assert_eq!(
            settled_journal_error(&Ok(AutostashOutcome::ReapplyConflicted {
                stderr: "pop".into(),
                conflicted: true,
                stash_sha: None,
                holds_staged: false,
                unidentified: false,
                lost_stash: None,
            })),
            None
        );
        assert_eq!(
            settled_journal_error(&Ok(AutostashOutcome::Reapplied { lost_stash: None })),
            None
        );
        assert_eq!(
            settled_journal_error(&Ok(AutostashOutcome::NothingStashed)),
            None
        );
    }

    /// `in_progress` is the whole pause discrimination: the SAME variant with it
    /// false means the op ended and the stash was kept because the changes couldn't be
    /// put back in full, which is a failure to journal, not a hand-off to the user. An
    /// integration fixture cannot pin that half — a conflicted rebase always leaves
    /// itself in progress — so the predicate is pinned here instead.
    #[test]
    fn settled_paused_is_only_a_rebase_left_in_progress() {
        assert!(settled_paused(&Ok(AutostashOutcome::OpFailedStashKept {
            stderr: "conflict".into(),
            in_progress: true,
            holds_staged: false,
            restored: false,
            unidentified: false,
            lost_stash: None,
        })));
        assert!(
            !settled_paused(&Ok(AutostashOutcome::OpFailedStashKept {
                stderr: "the restore-pop failed".into(),
                in_progress: false,
                holds_staged: false,
                restored: false,
                unidentified: false,
                lost_stash: None,
            })),
            "the op is over — nothing is waiting on the user"
        );
        // No other settled shape is a pause, failed or landed.
        assert!(!settled_paused(&Ok(AutostashOutcome::OpFailedRestored {
            stderr: "restored".into(),
            lost_stash: None,
        })));
        assert!(!settled_paused(&Ok(AutostashOutcome::ReapplyConflicted {
            stderr: "pop".into(),
            conflicted: true,
            stash_sha: None,
            holds_staged: false,
            unidentified: false,
            lost_stash: None,
        })));
        assert!(!settled_paused(&Ok(AutostashOutcome::Reapplied {
            lost_stash: None
        })));
        assert!(!settled_paused(&Ok(AutostashOutcome::NothingStashed)));
        assert!(!settled_paused(&Ok(AutostashOutcome::StashedOnly {
            unidentified: false,
            lost_stash: None
        })));
        assert!(!settled_paused(&Err(AppError::Command("boom".into()))));
    }

    #[test]
    fn rebase_argv_carries_only_the_flags_it_is_given() {
        assert_eq!(
            rebase_argv(None, None, "tip", "base"),
            vec!["-c", "core.editor=true", "rebase", "--onto", "tip", "base"]
        );
        assert_eq!(
            rebase_argv(Some("--autostash"), None, "tip", "base"),
            vec![
                "-c",
                "core.editor=true",
                "rebase",
                "--autostash",
                "--onto",
                "tip",
                "base"
            ]
        );
        assert_eq!(
            rebase_argv(COMPOUND_AUTOSTASH, None, "tip", "base"),
            vec![
                "-c",
                "core.editor=true",
                "rebase",
                "--no-autostash",
                "--onto",
                "tip",
                "base"
            ]
        );
        assert_eq!(
            rebase_argv(COMPOUND_AUTOSTASH, Some(true), "tip", "tip"),
            vec![
                "-c",
                "core.editor=true",
                "rebase",
                "--no-autostash",
                "--rebase-merges=rebase-cousins",
                "--onto",
                "tip",
                "tip"
            ]
        );
        assert_eq!(
            rebase_argv(Some("--autostash"), Some(false), "tip", "tip"),
            vec![
                "-c",
                "core.editor=true",
                "rebase",
                "--autostash",
                "--no-rebase-merges",
                "--onto",
                "tip",
                "tip"
            ]
        );
    }

    /// Only the replay confirm's shape (both bases the new tip, in any case) marks the
    /// decided run as the replay; the drop arm's Keep also starts at the new tip.
    #[test]
    fn only_the_replay_confirm_is_a_replay() {
        let tip = "a".repeat(40);
        let fork = "b".repeat(40);
        let expected = "c".repeat(40);
        let decided =
            |keep: &str, drop: &str| validate_decided("main", "keep", &tip, keep, drop, &expected);
        assert!(decided(&tip, &tip).unwrap().replay);
        assert!(decided(&tip.to_uppercase(), &tip).unwrap().replay);
        assert!(!decided(&tip, &fork).unwrap().replay, "the drop arm's Keep");
        assert!(!decided(&fork, &tip).unwrap().replay);
    }

    /// The remote read's records, and the untracked arm's test over them: a configured
    /// name carries a target; an unconfigured value, `.`, a flag-shaped value and an
    /// unread listing do not; exit 1 is a read with no record.
    #[test]
    fn the_remote_read_decides_which_values_carry_an_untracked_target() {
        let record = |remote: &str, key: RemoteKey, value: &str| RemoteRecord {
            remote: remote.to_string(),
            key,
            value: value.to_string(),
        };
        let listing = "remote.origin.url\nfile:///o.git\0remote.origin.fetch\n+refs/heads/main:refs/remotes/origin/main\0remote.a.b.url\nfile:///ab.git\0remote.-x.url\nfile:///x.git\0";
        let records = parse_remote_records(0, listing).expect("read");
        assert_eq!(
            records,
            vec![
                record("origin", RemoteKey::Url, "file:///o.git"),
                record(
                    "origin",
                    RemoteKey::Fetch,
                    "+refs/heads/main:refs/remotes/origin/main"
                ),
                record("a.b", RemoteKey::Url, "file:///ab.git"),
                record("-x", RemoteKey::Url, "file:///x.git"),
            ]
        );
        for windows in [false, true] {
            assert_eq!(untracked_remote("origin", &records, windows), Some(false));
            assert_eq!(untracked_remote("a.b", &records, windows), Some(false));
            for value in ["nosuch", "", ".", "-x", "a", "Origin"] {
                assert_eq!(untracked_remote(value, &records, windows), None, "{value}");
            }
            assert_eq!(untracked_remote("origin", &[], windows), None);
            let fetch_only = parse_remote_records(0, "remote.f.fetch\n+refs/heads/*:refs/f/*\0");
            assert_eq!(
                untracked_remote("f", &fetch_only.expect("read"), windows),
                None
            );
            // A value whose only url record is empty is no configured remote, so it never
            // takes the route that names the remote on argv: a URL shape is URL-valued
            // (the fetch names no remote), any other value stays a stand-down.
            let empty =
                parse_remote_records(0, "remote.x.url\n\0remote.a/b.url\n\0").expect("read");
            assert_eq!(untracked_remote("x", &empty, windows), None);
            assert_eq!(untracked_remote("a/b", &empty, windows), Some(true));
        }
        assert_eq!(parse_remote_records(1, ""), Some(Vec::new()));
        assert_eq!(parse_remote_records(128, listing), None);
        assert_eq!(parse_remote_records(0, "remote.origin.url\0"), None);
    }

    /// A `branch.<b>.remote` value naming no configured remote is URL-valued exactly where
    /// git reads it as a URL or path: a directory separator (`\` on Windows only), or a
    /// `:` not opening a DOS drive prefix on Windows. A configured name is never one, even
    /// holding a slash or a colon.
    #[test]
    fn a_url_valued_remote_is_read_as_git_reads_it() {
        let both = [
            "https://host/o/r.git",
            "git@host:o/r.git",
            "file:///x/y",
            "../fork",
            "/abs/fork",
            "C:/abs/fork",
            "server:repo.git",
            "host:repo.git",
        ];
        for windows in [false, true] {
            for value in both {
                assert!(
                    url_valued(value, false, windows),
                    "{value} windows={windows}"
                );
                assert!(!url_valued(value, true, windows), "{value} configured");
            }
            assert!(!url_valued("nosuch", false, windows), "windows={windows}");
        }
        assert!(url_valued("C:repo", false, false), "scp host C off Windows");
        assert!(
            !url_valued("C:repo", false, true),
            "a drive-relative path on Windows"
        );
        assert!(url_valued(r"dir\fork", false, true));
        assert!(!url_valued(r"dir\fork", false, false));

        let listing = "remote.origin.url\nfile:///o.git\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0remote.https://h.x/o/r.git.fetch\n+refs/heads/*:refs/heads/*\0remote.srv:a.b.url\nfile:///s.git\0";
        let records = parse_remote_records(0, listing).expect("read");
        let url = "https://h.x/o/r.git";
        assert_eq!(records[2].remote, url, "split at the key's last dot");
        assert_eq!(records[2].key, RemoteKey::Fetch);
        assert_eq!(untracked_remote("origin", &records, true), Some(false));
        assert_eq!(untracked_remote(url, &records, true), Some(true));
        assert_eq!(untracked_remote("srv:a.b", &records, false), Some(false));
        assert_eq!(untracked_remote("-x/y", &records, false), None);
        assert_eq!(fetch_scope_of(Some(&records), url), FetchScope::Heads);
        assert_eq!(
            fetch_scope_of(Some(&records), "other:x"),
            FetchScope::Tracking
        );
        assert_eq!(
            fetch_scope_of(Some(&records), "origin"),
            FetchScope::Tracking
        );
        assert_eq!(fetch_scope_of(None, url), FetchScope::Heads);
        assert_eq!(parse_remote_records(0, ""), Some(Vec::new()));

        let secret = "https://user:secret@host/o/r.git";
        let shown = upstream_display(secret, true, "x");
        assert_eq!(
            shown,
            format!("x on {}", crate::git::remote::redact_url_userinfo(secret))
        );
        assert!(!shown.contains("secret"), "{shown}");
        assert_eq!(upstream_display("origin", false, "x"), "origin/x");
        // The probe's rename passes FETCH_HEAD's name through, outside refs/heads too.
        assert_eq!(
            upstream_display(secret, true, "refs/pull/7/head"),
            format!(
                "refs/pull/7/head on {}",
                crate::git::remote::redact_url_userinfo(secret)
            )
        );
        assert_eq!(
            upstream_display("origin", false, "refs/pull/7/head"),
            "origin/refs/pull/7/head"
        );

        let target = |remote: &str, url_valued: bool| PullTarget {
            branch: "pr".into(),
            upstream_ref: "refs/heads/prhead".into(),
            upstream: String::new(),
            remote: remote.into(),
            tracked: false,
            url_valued,
        };
        assert_eq!(credential_remote(&target(secret, true)), Some("origin"));
        assert_eq!(credential_remote(&target("fork", false)), Some("fork"));
        assert_eq!(credential_remote(&target(".", false)), None);
    }

    #[test]
    fn upstream_parts_accepts_a_resolved_tracking_ref() {
        assert_eq!(
            upstream_parts("refs/remotes/origin/main", "origin/main", "origin"),
            Some((
                "refs/remotes/origin/main".into(),
                "origin/main".into(),
                "origin".into()
            ))
        );
        // A local-branch upstream is a valid target — it just has nothing to fetch.
        assert_eq!(
            upstream_parts("refs/heads/dev", "dev", "."),
            Some(("refs/heads/dev".into(), "dev".into(), ".".into()))
        );
    }

    #[test]
    fn upstream_parts_refuses_anything_it_cannot_use_as_argv() {
        // A flag-shaped remote would reach `git fetch <remote>` as its own token.
        assert_eq!(
            upstream_parts("refs/remotes/-x/main", "-x/main", "-x"),
            None
        );
        // An unset `branch.<b>.remote` leaves nothing to fetch from.
        assert_eq!(
            upstream_parts("refs/remotes/origin/main", "origin/main", ""),
            None
        );
        // An upstream that didn't resolve to a ref is not one to rev-parse.
        assert_eq!(upstream_parts("HEAD", "HEAD", "origin"), None);
    }

    #[test]
    fn decided_base_maps_the_two_answers_and_refuses_anything_else() {
        assert_eq!(decided_base("keep", "mb", "fp").unwrap(), "mb");
        assert_eq!(decided_base("drop", "mb", "fp").unwrap(), "fp");
        for bad in ["", "Keep", "keep ", "rebase", "--onto"] {
            assert!(
                matches!(
                    decided_base(bad, "mb", "fp"),
                    Err(AppError::InvalidArgument(_))
                ),
                "{bad:?} must not decide anything"
            );
        }
    }

    #[test]
    fn would_drop_message_names_the_count_and_upstream() {
        assert_eq!(
            would_drop_message(1, "origin/main"),
            "Pulling with rebase would drop 1 commit that origin/main no longer contains."
        );
        assert_eq!(
            would_drop_message(2, "origin/main"),
            "Pulling with rebase would drop 2 commits that origin/main no longer contains."
        );
    }

    // ---- decided (phase B) --------------------------------------------------

    /// Keep replays the rewritten-away commit on top of the new upstream tip —
    /// the answer that costs the user nothing but a duplicated commit.
    #[tokio::test]
    async fn decided_keep_replays_the_commit_the_upstream_dropped() {
        let (_dir, clone, shas) = decided_fixture("keep").await;

        let state = AppState::default();
        git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "keep".into(),
            shas.new_tip.clone(),
            shas.keep_base.clone(),
            shas.drop_base.clone(),
            shas.expected_tip.clone(),
        )
        .await
        .expect("keeping rebases cleanly");

        assert_eq!(
            log_subjects(&clone).await,
            vec!["V the victim", "teammate rewrite", "base"],
            "V is replayed on top of the rewritten upstream"
        );
    }

    /// A decided core given a non-boolean `key` refuses with git's `--bool` text before
    /// any lock: HEAD unmoved, and the autostash core leaves its dirty file and stashes
    /// nothing.
    async fn decided_core_refuses_a_non_boolean(key: &str, stash: bool) {
        let label = format!("{key} stash={stash}");
        let (_dir, clone, shas) = decided_fixture(&format!("a4-{key}-{stash}")).await;
        git(&clone, &["config", key, "maybe"]).await;
        let head = rev(&clone, "HEAD").await;
        let dirty = std::path::Path::new(&clone).join("v.txt");
        if stash {
            std::fs::write(&dirty, "dirty\n").unwrap();
        }
        let state = AppState::default();
        let (branch, decision) = (String::from("main"), String::from("keep"));
        let result = if stash {
            git_pull_rebase_decided_autostash_core(
                &state,
                clone.clone(),
                branch,
                decision,
                shas.new_tip.clone(),
                shas.keep_base.clone(),
                shas.drop_base.clone(),
                shas.expected_tip.clone(),
            )
            .await
        } else {
            git_pull_rebase_decided_core(
                &state,
                clone.clone(),
                branch,
                decision,
                shas.new_tip.clone(),
                shas.keep_base.clone(),
                shas.drop_base.clone(),
                shas.expected_tip.clone(),
            )
            .await
            .map(|()| AutostashOutcome::NothingStashed)
        };
        assert_eq!(rev(&clone, "HEAD").await, head, "{label}: {result:?}");
        if stash {
            assert_eq!(std::fs::read(&dirty).unwrap(), b"dirty\n", "{label}");
            assert!(
                git(&clone, &["stash", "list"]).await.trim().is_empty(),
                "{label}"
            );
        }
        let key_lower = key.to_ascii_lowercase();
        assert!(
            matches!(&result, Err(AppError::Git { stderr, .. })
                if stderr.contains("bad boolean config value") && stderr.contains(&key_lower)),
            "{label}: {result:?}"
        );
    }

    #[tokio::test]
    async fn a_decided_rebase_refuses_a_non_boolean_pull_autostash() {
        decided_core_refuses_a_non_boolean("pull.autoStash", false).await;
    }

    /// Parity only: git's own rebase dies on this value too, so the row holds without the
    /// app's refusal.
    #[tokio::test]
    async fn a_decided_rebase_refuses_a_non_boolean_rebase_autostash() {
        decided_core_refuses_a_non_boolean("rebase.autoStash", false).await;
    }

    #[tokio::test]
    async fn a_decided_stashed_rebase_refuses_a_non_boolean_pull_autostash() {
        decided_core_refuses_a_non_boolean("pull.autoStash", true).await;
    }

    #[tokio::test]
    async fn a_decided_stashed_rebase_refuses_a_non_boolean_rebase_autostash() {
        decided_core_refuses_a_non_boolean("rebase.autoStash", true).await;
    }

    /// Drop is the destructive answer, so it is the one the journal records.
    #[tokio::test]
    async fn decided_drop_removes_the_commit_and_journals_the_op() {
        let (_dir, clone, shas) = decided_fixture("drop").await;

        let state = AppState::default();
        git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip.clone(),
            shas.keep_base.clone(),
            shas.drop_base.clone(),
            shas.expected_tip.clone(),
        )
        .await
        .expect("dropping rebases cleanly");

        assert_eq!(
            log_subjects(&clone).await,
            vec!["teammate rewrite", "base"],
            "V is gone from the branch"
        );
        let entry = crate::oplog::git_oplog_list(clone.clone())
            .await
            .expect("the journal must be readable")
            .into_iter()
            .find(|e| e.op == "pull_rebase_drop")
            .expect("a drop must be journaled");
        assert_eq!(entry.status, "done");
        assert_eq!(
            entry.original_sha, shas.expected_tip,
            "the record anchors on the pre-op tip"
        );
        assert_eq!(entry.label, "Drop 1 commit rewritten away on origin/main");
        assert_eq!(
            entry.original_ref.as_deref(),
            Some("main"),
            "the record names the branch the decision was validated against"
        );
    }

    /// The keep arm rewrites nothing away, so it leaves no journal entry.
    #[tokio::test]
    async fn decided_keep_journals_nothing() {
        let (_dir, clone, shas) = decided_fixture("keep-nojournal").await;

        let state = AppState::default();
        git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "keep".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip,
        )
        .await
        .unwrap();

        assert!(
            crate::oplog::git_oplog_list(clone.clone())
                .await
                .unwrap()
                .iter()
                .all(|e| e.op != "pull_rebase_drop"),
            "keeping is an ordinary rebase"
        );
    }

    /// Every SHA in a decision describes the moment it was made, so a branch that
    /// moved since is refused outright — with the marker the frontend keys on.
    #[tokio::test]
    async fn decided_refuses_a_stale_expected_tip() {
        let (dir, clone, shas) = decided_fixture("stale").await;
        // The branch moves after the decision was computed.
        std::fs::write(dir.path().join("clone").join("late.txt"), "late\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "late local commit"]).await;
        let moved = rev(&clone, "HEAD").await;

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip,
        )
        .await
        .expect_err("a moved branch must be refused");
        assert!(
            stale_decision_refusal(&err),
            "the frontend keys its toast off a command error led by the marker: {err}"
        );
        assert_eq!(rev(&clone, "HEAD").await, moved, "the branch never moved");
        assert_eq!(
            log_subjects(&clone).await.first().map(String::as_str),
            Some("late local commit")
        );
    }

    /// The tip alone is not identity. Another branch sitting at the SAME commit
    /// passes a tip check, and the `--onto` replay would then rewrite a ref the
    /// user never decided anything about.
    #[tokio::test]
    async fn decided_refuses_a_switch_to_another_branch_at_the_same_commit() {
        let (_dir, clone, shas) = decided_fixture("switched").await;
        git(&clone, &["switch", "-q", "-c", "elsewhere"]).await;
        assert_eq!(
            rev(&clone, "HEAD").await,
            shas.expected_tip,
            "the fixture's whole point: same commit, different branch"
        );

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip.clone(),
        )
        .await
        .expect_err("the decision was made on main, not on elsewhere");
        assert!(
            stale_decision_refusal(&err),
            "the frontend keys its toast off a command error led by the marker: {err}"
        );
        assert_eq!(rev(&clone, "refs/heads/main").await, shas.expected_tip);
        assert_eq!(rev(&clone, "refs/heads/elsewhere").await, shas.expected_tip);
        assert!(crate::oplog::git_oplog_list(clone.clone())
            .await
            .unwrap()
            .iter()
            .all(|e| e.op != "pull_rebase_drop"));
    }

    /// A detached HEAD names no branch, so it can never be the branch the refusal
    /// named — even parked on the very commit the decision was made at.
    #[tokio::test]
    async fn decided_refuses_a_detached_head() {
        let (_dir, clone, shas) = decided_fixture("detached").await;
        git(&clone, &["switch", "-q", "--detach"]).await;

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip.clone(),
        )
        .await
        .expect_err("a detached HEAD is not the branch that was decided on");
        assert!(stale_decision_refusal(&err), "{err}");
        assert_eq!(rev(&clone, "refs/heads/main").await, shas.expected_tip);
    }

    /// The frontend's matcher reads a command error whose text starts with the
    /// marker and a colon, so a lead ahead of the marker or another kind misses it.
    fn stale_decision_refusal(err: &AppError) -> bool {
        matches!(err, AppError::Command(m)
            if m.strip_prefix(PULL_DECISION_STALE).is_some_and(|rest| rest.starts_with(':')))
    }

    /// What the flag translation has to mirror, measured on git 2.51.1: bare
    /// `git pull --rebase` honors `pull.autoStash`, and falls back to
    /// `rebase.autoStash` when it is unset — while a bare `git rebase` ignores
    /// `pull.autoStash` entirely, which is why an explicit flag is needed.
    #[tokio::test]
    async fn plain_autostash_flag_translates_pull_autostash_only() {
        let (_dir, clone, _shas) = decided_fixture("autostash-flag").await;

        assert_eq!(
            plain_autostash_flag(&clone).await,
            None,
            "unset ⇒ no flag, so `rebase.autoStash` still governs"
        );
        git(&clone, &["config", "rebase.autoStash", "true"]).await;
        assert_eq!(
            plain_autostash_flag(&clone).await,
            None,
            "rebase.autoStash is git's own business — we must not translate it"
        );
        git(&clone, &["config", "pull.autoStash", "true"]).await;
        assert_eq!(plain_autostash_flag(&clone).await, Some("--autostash"));
        git(&clone, &["config", "pull.autoStash", "false"]).await;
        assert_eq!(plain_autostash_flag(&clone).await, Some("--no-autostash"));
        // `--bool` normalizes git's other spellings of true.
        git(&clone, &["config", "pull.autoStash", "yes"]).await;
        assert_eq!(plain_autostash_flag(&clone).await, Some("--autostash"));
        // A non-boolean value reads as unset rather than forcing a verdict.
        git(&clone, &["config", "pull.autoStash", "sometimes"]).await;
        assert_eq!(plain_autostash_flag(&clone).await, None);
    }

    /// The commands are fresh IPC surface: a bad decision word or a non-hex SHA is
    /// refused before any git runs.
    #[tokio::test]
    async fn decided_refuses_bad_arguments_without_touching_the_repo() {
        let (_dir, clone, shas) = decided_fixture("bad-args").await;
        let before = rev(&clone, "HEAD").await;
        let state = AppState::default();

        let bad_decision = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "vaporize".into(),
            shas.new_tip.clone(),
            shas.keep_base.clone(),
            shas.drop_base.clone(),
            shas.expected_tip.clone(),
        )
        .await
        .expect_err("only keep and drop decide anything");
        assert!(matches!(bad_decision, AppError::InvalidArgument(_)));

        for bad in ["--onto", "refs/heads/main", "", "deadbeef;rm"] {
            let err = git_pull_rebase_decided_core(
                &state,
                clone.clone(),
                "main".into(),
                "drop".into(),
                bad.into(),
                shas.keep_base.clone(),
                shas.drop_base.clone(),
                shas.expected_tip.clone(),
            )
            .await
            .expect_err("a non-hex sha never reaches argv");
            assert!(
                matches!(&err, AppError::InvalidArgument(m) if m.contains("invalid commit hash")),
                "{bad:?} → {err:?}"
            );
        }
        assert_eq!(rev(&clone, "HEAD").await, before);
        assert!(crate::oplog::git_oplog_list(clone.clone())
            .await
            .unwrap()
            .iter()
            .all(|e| e.op != "pull_rebase_drop"));
    }

    /// The vaporize fixture with every side editing `a.txt`, so whichever commit a
    /// decision replays collides with the new upstream tip. `extra_local` adds an
    /// unpushed commit ON TOP of V — the only way a DROP can conflict, since
    /// dropping V alone leaves nothing to replay.
    async fn colliding_fixture(
        marker: &str,
        extra_local: bool,
    ) -> (tempfile::TempDir, String, DecisionShas) {
        let dir = temp(marker);
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        let url = format!(
            "file://{}",
            dir.path()
                .join("origin.git")
                .to_string_lossy()
                .replace('\\', "/")
        );
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let work_dir = dir.path().join("work");
        let work = work_dir.to_string_lossy().into_owned();
        configure(&work).await;
        std::fs::write(work_dir.join("a.txt"), "base\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "base"]).await;
        git(&work, &["remote", "add", "origin", &url]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;
        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone_dir = dir.path().join("clone");
        let clone = clone_dir.to_string_lossy().into_owned();
        configure(&clone).await;

        std::fs::write(clone_dir.join("a.txt"), "mine\n").unwrap();
        git(&clone, &["commit", "-qam", "V the victim"]).await;
        git(&clone, &["push", "-q"]).await;
        if extra_local {
            std::fs::write(clone_dir.join("a.txt"), "mine, later\n").unwrap();
            git(&clone, &["commit", "-qam", "W the survivor"]).await;
        }
        let expected_tip = rev(&clone, "HEAD").await;

        git(&work, &["fetch", "-q"]).await;
        git(&work, &["reset", "-q", "--hard", "origin/main~1"]).await;
        std::fs::write(work_dir.join("a.txt"), "theirs\n").unwrap();
        git(&work, &["commit", "-qam", "teammate rewrite"]).await;
        git(&work, &["push", "-q", "--force"]).await;
        git(&clone, &["fetch", "-q"]).await;

        let new_tip = rev(&clone, "refs/remotes/origin/main").await;
        let shas = DecisionShas {
            keep_base: new_tip.clone(),
            new_tip,
            drop_base: run_merge_base(
                &clone,
                &["--fork-point", "refs/remotes/origin/main", "HEAD"],
            )
            .await
            .unwrap(),
            expected_tip,
        };
        (dir, clone, shas)
    }

    /// A keep whose replay collides with the new tip pauses a rebase, reported in
    /// the same conflict shape as any other paused rebase.
    #[tokio::test]
    async fn decided_keep_that_conflicts_pauses_a_rebase() {
        let (_dir, clone, shas) = colliding_fixture("keep-conflict", false).await;

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "keep".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip,
        )
        .await
        .expect_err("the replay collides");
        let AppError::Conflict { op, paths, .. } = &err else {
            panic!("expected a conflict error, got {err:?}");
        };
        assert_eq!(op, "rebase");
        assert_eq!(paths, &vec!["a.txt".to_string()]);
        assert!(crate::git::ops::op_state(&clone).await.unwrap().rebasing);
    }

    /// Drive a decided DROP to its conflict: dropping V still replays the local
    /// commit above it, which collides with the rewritten upstream.
    async fn conflicted_drop(marker: &str) -> (tempfile::TempDir, String, DecisionShas) {
        let (dir, clone, shas) = colliding_fixture(marker, true).await;

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip.clone(),
            shas.keep_base.clone(),
            shas.drop_base.clone(),
            shas.expected_tip.clone(),
        )
        .await
        .expect_err("W's replay collides with the rewritten upstream");
        let AppError::Conflict { op, paths, .. } = &err else {
            panic!("expected a conflict error, got {err:?}");
        };
        assert_eq!(op, "rebase");
        assert_eq!(paths, &vec!["a.txt".to_string()]);
        assert!(crate::git::ops::op_state(&clone).await.unwrap().rebasing);
        (dir, clone, shas)
    }

    /// `repo`'s journaled drop record.
    async fn drop_entry(repo: &str) -> crate::oplog::OpLogEntry {
        crate::oplog::git_oplog_list(repo.to_string())
            .await
            .expect("the journal must be readable")
            .into_iter()
            .find(|e| e.op == "pull_rebase_drop")
            .expect("a drop must be journaled even when it stops")
    }

    /// The destructive arm's conflict did not END the drop — it handed the tree to
    /// the user, who still has to continue or abort it. The record takes the same
    /// `"paused"` disposition a stopped cherry-pick gets: neither a failure that
    /// hasn't happened, nor a `"pending"` row offering recovery for a rebase the
    /// user is mid-resolve on.
    #[tokio::test]
    async fn decided_drop_that_conflicts_pauses_a_rebase_and_its_record() {
        let (_dir, clone, shas) = conflicted_drop("drop-conflict").await;

        let entry = drop_entry(&clone).await;
        assert_eq!(entry.status, "paused");
        assert!(entry.finished_at.is_none(), "a paused op has not ended");
        assert!(
            entry.error.is_none(),
            "the conflict lives in the banner, not in a failure line"
        );
        assert_eq!(entry.original_sha, shas.expected_tip);
        // The rollback slot holds the PRE-op tip, never the upstream's: resetting
        // to the upstream tip would redo the very drop a recovery is undoing.
        assert_eq!(
            entry.pre_op_tip.as_deref(),
            Some(shas.expected_tip.as_str()),
            "the rollback target is where the branch stood before the drop"
        );
        assert_ne!(entry.pre_op_tip.as_deref(), Some(shas.new_tip.as_str()));
        assert!(
            crate::oplog::git_oplog_check(clone.clone())
                .await
                .unwrap()
                .is_empty(),
            "and it is not pending, so relaunch offers no recovery for it"
        );
        assert_eq!(
            drop_entry(&clone).await.status,
            "paused",
            "a check must not retire the handle of a rebase that is still live"
        );
    }

    /// Continuing the paused rebase in-app ends the drop, so `op_continue`'s rebase
    /// arm closes its record done — the mirror of the route a pick already has.
    #[tokio::test]
    async fn continuing_a_paused_drop_closes_its_record() {
        let (dir, clone, _shas) = conflicted_drop("drop-continue").await;
        std::fs::write(dir.path().join("clone").join("a.txt"), "resolved\n").unwrap();
        git(&clone, &["add", "a.txt"]).await;

        let state = AppState::default();
        let done = crate::git::ops::op_continue(&state, &clone, "rebase", None).await;
        assert_eq!(done.unwrap(), crate::git::ops::OpContinueOutcome::Completed);
        assert!(!crate::git::ops::op_state(&clone).await.unwrap().rebasing);
        assert_eq!(drop_entry(&clone).await.status, "done");
    }

    /// Aborting it abandons the drop, journaled the way every user-abandoned op is.
    #[tokio::test]
    async fn aborting_a_paused_drop_closes_its_record() {
        let (_dir, clone, shas) = conflicted_drop("drop-abort").await;

        let state = AppState::default();
        crate::git::ops::op_abort(&state, &clone, "rebase")
            .await
            .expect("the paused rebase aborts");
        assert_eq!(
            rev(&clone, "HEAD").await,
            shas.expected_tip,
            "the abort restored the branch"
        );
        let entry = drop_entry(&clone).await;
        assert_eq!(entry.status, "failed");
        assert_eq!(entry.error.as_deref(), Some("aborted by user"));
    }

    /// The COMPOUND's pause predicate is a different shape from the plain core's
    /// `AppError::Conflict`: the conflict arrives as an `Ok` outcome, and only
    /// `in_progress` separates a rebase left for the user from a stash kept because the
    /// changes couldn't be put back in full. Matching the wrong variant — or dropping that
    /// narrowing — would journal a paused pull as "failed" with nothing to catch it.
    #[tokio::test]
    async fn a_conflicted_drop_under_autostash_pauses_its_record() {
        let (dir, clone, shas) = colliding_fixture("drop-conflict-autostash", true).await;
        // Uncommitted work, so the compound actually stashes: with a clean tree
        // `settle` takes its no-stash path and reports the conflict as an Err instead.
        std::fs::write(dir.path().join("clone").join("dirty.txt"), "dirty\n").unwrap();

        let state = AppState::default();
        let outcome = git_pull_rebase_decided_autostash_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip.clone(),
        )
        .await
        .expect("a paused rebase settles as an outcome, not an error");
        assert!(
            matches!(
                outcome,
                AutostashOutcome::OpFailedStashKept {
                    in_progress: true,
                    ..
                }
            ),
            "the rebase stopped and left itself in progress: {outcome:?}"
        );
        assert!(crate::git::ops::op_state(&clone).await.unwrap().rebasing);

        let entry = drop_entry(&clone).await;
        assert_eq!(
            entry.status, "paused",
            "not a failure — it is waiting on the user"
        );
        assert!(entry.finished_at.is_none(), "a paused op has not ended");
        assert!(entry.error.is_none());
        assert_eq!(entry.original_sha, shas.expected_tip);
    }

    /// The autostash variant stashes the dirty tree across the rebase and puts it
    /// back on the far side.
    #[tokio::test]
    async fn decided_autostash_stashes_rebases_and_reapplies() {
        let (dir, clone, shas) = decided_fixture("autostash").await;
        let clone_dir = dir.path().join("clone");
        std::fs::write(clone_dir.join("dirty.txt"), "dirty\n").unwrap();

        let state = AppState::default();
        let outcome = git_pull_rebase_decided_autostash_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            shas.expected_tip,
        )
        .await
        .expect("the compound settles");
        assert!(
            matches!(outcome, AutostashOutcome::Reapplied { .. }),
            "{outcome:?}"
        );
        assert_eq!(log_subjects(&clone).await, vec!["teammate rewrite", "base"]);
        assert_eq!(
            std::fs::read_to_string(clone_dir.join("dirty.txt")).unwrap(),
            "dirty\n"
        );
        assert!(git(&clone, &["stash", "list"]).await.trim().is_empty());
    }

    // ---- plain pull: network phase, then the local half ----------------------

    /// A bare origin, a teammate's `work` clone, and the clone under test — strictly
    /// BEHIND origin by one commit, which is what a plain pull fast-forwards onto.
    /// Returns the fixture guard, the clone, the work clone, and origin's tip.
    ///
    /// `b.txt` is three lines and the upstream commit rewrites only its FIRST: a local
    /// edit to the third line then blocks a plain fast-forward while still popping
    /// cleanly, which is what makes the autostash arms measurable.
    async fn behind_fixture(marker: &str) -> (tempfile::TempDir, String, String, String) {
        let dir = temp(marker);
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        let url = format!(
            "file://{}",
            dir.path()
                .join("origin.git")
                .to_string_lossy()
                .replace('\\', "/")
        );

        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let work_dir = dir.path().join("work");
        let work = work_dir.to_string_lossy().into_owned();
        configure(&work).await;
        std::fs::write(work_dir.join("a.txt"), "base\n").unwrap();
        std::fs::write(work_dir.join("b.txt"), "one\ntwo\nthree\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "base"]).await;
        git(&work, &["remote", "add", "origin", &url]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;

        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        configure(&clone).await;

        // Upstream moves on, and the clone has not seen it yet.
        std::fs::write(work_dir.join("a.txt"), "upstream\n").unwrap();
        std::fs::write(work_dir.join("b.txt"), "ONE\ntwo\nthree\n").unwrap();
        git(&work, &["commit", "-qam", "upstream moves on"]).await;
        git(&work, &["push", "-q"]).await;
        let tip = rev(&work, "HEAD").await;
        (dir, clone, work, tip)
    }

    /// A tag sharing the checked-out branch's name must not make the guard stand
    /// down: the branch is still `main`, so the upstream it tracks still resolves.
    #[tokio::test]
    async fn a_tag_shadowing_the_current_branch_still_resolves_its_target() {
        let (_dir, clone, _work, _tip) = behind_fixture("tag-shadow").await;
        git(&clone, &["tag", "main"]).await;

        assert_eq!(current_branch(&clone).await.as_deref(), Some("main"));
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("a shadowed branch still tracks origin/main");
        assert_eq!(target.branch, "main");
        assert_eq!(target.upstream_ref, "refs/remotes/origin/main");
        assert_eq!(target.upstream, "origin/main");
        assert_eq!(target.remote, "origin");

        git(&clone, &["switch", "-q", "--detach"]).await;
        assert_eq!(
            current_branch(&clone).await,
            None,
            "a detached HEAD names no branch"
        );
    }

    /// A tag spelled like the upstream itself (`origin/main`) must not leak git's
    /// disambiguated short form into the label the would-drop prompt shows.
    #[tokio::test]
    async fn a_tag_shadowing_the_upstream_keeps_its_plain_label() {
        let (_dir, clone, _work, _tip) = behind_fixture("upstream-shadow").await;
        git(&clone, &["tag", "origin/main"]).await;

        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("a shadowed upstream still resolves");
        assert_eq!(target.upstream_ref, "refs/remotes/origin/main");
        assert_eq!(target.upstream, "origin/main");
        assert_eq!(target.remote, "origin");
    }

    /// The transfer holds the NETWORK domain alone, so the user can stage or commit
    /// straight through it. A working-tree hold that OUTLIVES the phase is the proof:
    /// a phase that took the working tree would have reported `Busy` instead.
    #[tokio::test]
    async fn the_network_phase_runs_with_the_working_tree_held() {
        let (_dir, clone, _work, tip) = behind_fixture("net-only").await;

        let state = AppState::default();
        let wt = state.working_tree_lock(&clone).await;
        let _held = acquire_repo_lock(&wt, std::time::Duration::ZERO, "a commit")
            .await
            .expect("the working tree is free for the test to take");

        let plain = pin_plain_pull(&state, &clone, true)
            .await
            .expect("the network phase completes with the working tree held")
            .expect("the fixture tracks a real remote branch");
        assert_eq!(plain.pinned.new_tip, tip, "and it pinned the fetched tip");
    }

    /// The local half acts on the SHA the fetch pinned, never on a ref re-read at
    /// merge time: a later fetch moves both the tracking ref and FETCH_HEAD, and
    /// neither is allowed to change what lands.
    #[tokio::test]
    async fn the_local_half_merges_the_pinned_tip_not_a_later_one() {
        let (dir, clone, work, pinned_tip) = behind_fixture("pinned-tip").await;

        let state = AppState::default();
        let plain = pin_plain_pull(&state, &clone, true)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");
        assert_eq!(plain.pinned.new_tip, pinned_tip);

        std::fs::write(dir.path().join("work").join("b.txt"), "later\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "upstream moves again"]).await;
        git(&work, &["push", "-q"]).await;
        git(&clone, &["fetch", "-q", "--prune", "origin"]).await;
        let later = rev(&clone, "refs/remotes/origin/main").await;
        assert_ne!(later, pinned_tip, "the second fetch must move the ref");
        assert_eq!(rev(&clone, "FETCH_HEAD").await, later, "and FETCH_HEAD too");

        merge_pinned(&state, &clone, &plain)
            .await
            .expect("the pinned tip is a fast-forward");
        assert_eq!(
            rev(&clone, "HEAD").await,
            pinned_tip,
            "the pull landed the tip its own fetch produced"
        );
    }

    /// The merge SUBJECT is pinned by the same snapshot as the tip. A second fetch
    /// rewrites `FETCH_HEAD` with a record for a different branch, and the merge must
    /// still name the one this pull actually fetched — a subject read at merge time
    /// would name the other branch and read as a merge that never happened.
    #[tokio::test]
    async fn the_merge_subject_names_this_pulls_own_fetch_not_a_later_one() {
        let (dir, clone, work, pinned_tip) = behind_fixture("pinned-subject").await;
        let clone_dir = dir.path().join("clone");
        // A local commit on another file, so merge mode really merges: a fast-forward
        // writes no subject to compare.
        std::fs::write(clone_dir.join("mine.txt"), "mine\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "my local work"]).await;

        let state = AppState::default();
        let plain = pin_plain_pull(&state, &clone, false)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");

        // A second branch published and fetched by name — an explicitly requested ref
        // is FOR-MERGE, so it takes over the whole FETCH_HEAD verdict.
        git(&work, &["switch", "-q", "-c", "other"]).await;
        std::fs::write(dir.path().join("work").join("o.txt"), "o\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "other branch"]).await;
        git(&work, &["push", "-q", "-u", "origin", "other"]).await;
        git(&clone, &["fetch", "-q", "origin", "other"]).await;

        merge_pinned(&state, &clone, &plain)
            .await
            .expect("a non-overlapping divergence merges cleanly");
        let subject = log_subjects(&clone).await.first().cloned().unwrap();
        assert!(
            subject.starts_with("Merge branch 'main' of "),
            "the subject must name the branch this pull fetched: {subject}"
        );
        assert!(
            !subject.contains("'other'"),
            "and never the record a later fetch left behind: {subject}"
        );
        assert_eq!(
            rev(&clone, "HEAD^2").await,
            pinned_tip,
            "the merged parent is the pinned tip"
        );
    }

    /// The plain half verifies branch IDENTITY only. A commit the user landed while
    /// the transfer ran is exactly the concurrency this split exists to allow, so the
    /// pull merges its pinned tip onto that new commit rather than refusing.
    #[tokio::test]
    async fn the_local_half_merges_onto_a_commit_made_during_the_fetch() {
        let (dir, clone, _work, pinned_tip) = behind_fixture("commit-during-fetch").await;
        let clone_dir = dir.path().join("clone");

        let state = AppState::default();
        let plain = pin_plain_pull(&state, &clone, false)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");

        std::fs::write(clone_dir.join("late.txt"), "late\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "late local commit"]).await;
        let mine = rev(&clone, "HEAD").await;

        merge_pinned(&state, &clone, &plain)
            .await
            .expect("a commit made during the transfer must not refuse the pull");
        assert_eq!(
            rev(&clone, "HEAD^1").await,
            mine,
            "the user's commit is kept"
        );
        assert_eq!(
            rev(&clone, "HEAD^2").await,
            pinned_tip,
            "and the pinned tip merged"
        );
    }

    /// Branch identity is the one thing the plain half cannot proceed without: the
    /// pinned tip was fetched for a branch that is no longer checked out. The autostash
    /// arm is where the refusal has a stash to get wrong, so it is the arm tested.
    #[tokio::test]
    async fn the_autostash_local_half_refuses_a_switched_branch_without_stashing() {
        let (dir, clone, _work, _tip) = behind_fixture("switched-branch").await;
        let clone_dir = dir.path().join("clone");

        let state = AppState::default();
        let plain = pin_plain_pull(&state, &clone, false)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");

        git(&clone, &["switch", "-q", "-c", "elsewhere"]).await;
        std::fs::write(clone_dir.join("dirty.txt"), "dirty\n").unwrap();

        let err = merge_pinned_autostash(&state, &clone, &plain)
            .await
            .expect_err("the pin was made for a branch that is no longer checked out");
        assert!(
            matches!(&err, AppError::Command(m) if m.contains("The checked-out branch changed")),
            "{err:?}"
        );
        assert!(
            !err.to_string().contains(PULL_DECISION_STALE),
            "that marker keys a different frontend flow: {err}"
        );
        assert!(
            git(&clone, &["stash", "list"]).await.trim().is_empty(),
            "the refusal comes before the stash"
        );
        assert_eq!(
            git(&clone, &["status", "--porcelain"]).await.trim(),
            "?? dirty.txt",
            "and the dirty tree is exactly as the user left it"
        );
    }

    /// A branch switched between `resolve` and `probe` — credential resolution shells
    /// out to the forge CLI, so the gap is real. Standing down there is what keeps a
    /// would-drop dialog from naming the WRONG branch's commits: that refusal is
    /// raised before any working-tree check runs.
    #[tokio::test]
    async fn probe_stands_down_when_the_branch_switched_since_resolve() {
        let (_dir, clone, _work, _tip) = behind_fixture("probe-switched").await;
        let state = AppState::default();
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");

        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_some(),
            "the branch resolve saw is still checked out"
        );

        git(&clone, &["switch", "-q", "-c", "elsewhere"]).await;
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_none(),
            "a plan for a branch that is no longer HEAD must never be built"
        );
    }

    async fn fork_point_exit(repo: &str, target: &PullTarget) -> i32 {
        run_git_raw(
            Some(repo),
            &["merge-base", "--fork-point", &target.upstream_ref, "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
    }

    /// The tracking ref still holds the old tip before the probe's fetch (reflog off and
    /// expired), which is a fork point git's own pull finds; the fetch then moves the ref
    /// off it. The plan rests on the pre-fetch read, from that tip, and drops nothing.
    #[tokio::test]
    async fn probe_plans_on_a_fork_point_readable_only_before_its_fetch() {
        let (dir, clone, _work, _tip) = behind_fixture("probe-prefetch-fork-point").await;
        std::fs::write(dir.path().join("clone").join("l.txt"), "l\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "local"]).await;
        git(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        git(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        let state = AppState::default();
        let target = resolve(&clone).await.unwrap().expect("tracks origin/main");

        let plan = probe(&state, &clone, &target, &[])
            .await
            .unwrap()
            .expect("the pre-fetch fork point makes a plan");
        assert_eq!(
            plan.base, plan.new_tip,
            "a fork point equal to the merge base gives way to the new tip, as in git"
        );
        assert_eq!(plan.new_tip, rev(&clone, "refs/remotes/origin/main").await);
        assert!(plan.drop.is_none());
        assert_eq!(
            fork_point_exit(&clone, &target).await,
            1,
            "after the fetch no fork point is left to read"
        );
    }

    /// A fork point the new tip already holds is discarded, as git's pull does: HEAD took
    /// an upstream commit by URL, so the tracking ref still names an older tip. The plan
    /// rebases from the new tip, drops nothing, and lands only the local commit above it.
    /// The landing runs on a fixture of its own: after one probe's fetch the reflog holds
    /// the new tip, and git's fork-point read then finds none.
    #[tokio::test]
    async fn probe_discards_a_fork_point_the_new_tip_already_holds() {
        let (_dir, clone, new_tip) = fork_point_in_upstream("probe-fork-point-in-upstream").await;
        let state = AppState::default();
        let target = resolve(&clone).await.unwrap().expect("tracks origin/main");
        let plan = probe(&state, &clone, &target, &[])
            .await
            .unwrap()
            .expect("a plan is made");
        assert_eq!(plan.new_tip, new_tip);
        assert_eq!(
            plan.base, new_tip,
            "the fork point gives way to the new tip"
        );
        assert!(plan.drop.is_none());

        let (_dir, clone, new_tip) = fork_point_in_upstream("pull-fork-point-in-upstream").await;
        assert!(
            matches!(
                guarded_pull(&state, &clone).await.unwrap(),
                Guarded::Done(())
            ),
            "the guard pulls"
        );
        assert_eq!(rev(&clone, "HEAD~1").await, new_tip);
        assert_eq!(log_subjects(&clone).await[0], "local");
    }

    /// The clone took the upstream's next commit by URL, committed locally, and the
    /// upstream added another; returns the guard, the clone and the upstream's tip.
    async fn fork_point_in_upstream(marker: &str) -> (tempfile::TempDir, String, String) {
        let (dir, clone, work, _tip) = behind_fixture(marker).await;
        let url = git(&clone, &["remote", "get-url", "origin"])
            .await
            .trim()
            .to_string();
        git(&clone, &["pull", "-q", "--ff-only", &url, "main"]).await;
        std::fs::write(dir.path().join("clone").join("l.txt"), "l\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "local"]).await;
        std::fs::write(dir.path().join("work").join("c.txt"), "c\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "upstream adds another"]).await;
        git(&work, &["push", "-q"]).await;
        let new_tip = rev(&work, "HEAD").await;
        (dir, clone, new_tip)
    }

    /// A commit landing on the branch DURING the fetch refuses: the fork point was read
    /// for the tip before it, and a verdict for one HEAD is none for another. A
    /// `reference-transaction` hook moves the branch inside the fetch, so nothing is timed.
    #[tokio::test]
    async fn probe_refuses_a_tip_that_moved_during_the_fetch() {
        let (dir, clone, _work, _tip) = behind_fixture("probe-tip-moved-mid-fetch").await;
        let tree = rev(&clone, "HEAD^{tree}").await;
        let head = rev(&clone, "HEAD").await;
        let moved = git(
            &clone,
            &["commit-tree", "-m", "mid-fetch", "-p", &head, &tree],
        )
        .await
        .trim()
        .to_string();
        let hook = dir
            .path()
            .join("clone")
            .join(".git")
            .join("hooks")
            .join("reference-transaction");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(
            &hook,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"committed\" ]; then\n  \
                 printf '{moved}\\n' > \"${{GIT_DIR:-.git}}/refs/heads/main\"\nfi\n"
            ),
        );

        let err = guarded_pull(&AppState::default(), &clone)
            .await
            .map(|g| matches!(g, Guarded::Done(())))
            .expect_err("a verdict for a tip that moved must refuse");
        assert!(
            matches!(&err, AppError::Command(m) if m == TIP_MOVED_DURING_FETCH),
            "{err:?}"
        );
        assert_eq!(
            rev(&clone, "HEAD").await,
            moved,
            "the hook moved the branch"
        );
        assert!(
            !crate::git::ops::op_state(&clone).await.unwrap().rebasing,
            "and nothing was rebased"
        );
    }

    /// Histories that share a commit with no fork point even before the fetch (fetched,
    /// then the reflog expired) stand the guard down as before: only a missing merge base
    /// reaches the would-replay refusal.
    #[tokio::test]
    async fn probe_stands_down_on_related_histories_with_no_fork_point() {
        let (dir, clone, _work, _tip) = behind_fixture("probe-related-no-fork-point").await;
        std::fs::write(dir.path().join("clone").join("l.txt"), "l\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "local"]).await;
        git(&clone, &["fetch", "-q"]).await;
        git(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        git(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        let state = AppState::default();
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");
        assert_eq!(fork_point_exit(&clone, &target).await, 1, "none before");

        match probe(&state, &clone, &target, &[]).await {
            Ok(None) => {}
            Ok(Some(_)) => panic!("a plan was built with no fork point"),
            Err(err) => panic!("expected a stand-down, got {err:?}"),
        }

        let base = run_git_raw(
            Some(&clone),
            &["merge-base", "HEAD", &target.upstream_ref],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(base.code, 0, "the histories share a commit");
        let fork = run_git_raw(
            Some(&clone),
            &["merge-base", "--fork-point", &target.upstream_ref, "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(fork.code, 1, "and the reflog holds no fork point");
    }

    /// The replay refusal names the remote's URL as it is now, read past the URL cache
    /// a moment-old `set-url` would still be hidden behind, with the login masked.
    #[tokio::test]
    async fn the_replay_refusal_reads_a_fresh_masked_remote_url() {
        let (_dir, clone, _work, _tip) = behind_fixture("replay-fresh-url").await;
        let tree = rev(&clone, "HEAD^{tree}").await;
        let orphan = git(&clone, &["commit-tree", "-m", "unrelated", &tree])
            .await
            .trim()
            .to_string();
        git(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        git(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        git(&clone, &["update-ref", "refs/remotes/origin/main", &orphan]).await;
        let target = resolve(&clone).await.unwrap().expect("tracks origin/main");

        let cached = crate::git::remote::git_remote_url(clone.clone(), "origin".into())
            .await
            .unwrap();
        git(
            &clone,
            &[
                "remote",
                "set-url",
                "origin",
                "https://octo:s3cret@example.invalid/acme/app.git",
            ],
        )
        .await;
        assert_eq!(
            crate::git::remote::git_remote_url(clone.clone(), "origin".into())
                .await
                .unwrap(),
            cached,
            "the cache still serves the old URL"
        );

        let head = rev(&clone, "HEAD").await;
        let replay = match replay_refusal(&clone, &target, MergeBase::Absent, head, orphan).await {
            Err(AppError::PullRebaseWouldReplay(replay)) => replay,
            Err(err) => panic!("expected a would-replay refusal, got {err:?}"),
            Ok(_) => panic!("expected a would-replay refusal, got a stand-down or plan"),
        };
        assert_eq!(
            replay.remote_url.as_deref(),
            Some("https://***@example.invalid/acme/app.git")
        );
        assert!(!replay.shallow);
    }

    /// The same switch landing DURING the fetch, which is the long window — the
    /// transfer runs without the working tree held, for up to `NETWORK_TIMEOUT`. This
    /// arm REFUSES where the pre-fetch one stands down: a stand-down here falls through
    /// to bare `git pull --rebase` on a branch the guard never examined, and the
    /// autostash core would stash the user's tree to run it.
    ///
    /// A `reference-transaction` hook does the switching: it fires inside the fetch, on
    /// the tracking-ref update, so the flip lands after the pre-fetch read and before
    /// the plan's own reads with no timing bet anywhere.
    #[tokio::test]
    async fn probe_refuses_when_the_branch_switched_during_the_fetch() {
        let (dir, clone, work, _tip) = behind_fixture("probe-switched-mid-fetch").await;
        let clone_dir = dir.path().join("clone");
        git(&clone, &["branch", "elsewhere"]).await;
        let hook = clone_dir
            .join(".git")
            .join("hooks")
            .join("reference-transaction");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(
            &hook,
            "#!/bin/sh\nif [ \"$1\" = \"committed\" ]; then\n  \
             printf 'ref: refs/heads/elsewhere\\n' > \"${GIT_DIR:-.git}/HEAD\"\nfi\n",
        );

        let state = AppState::default();
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");
        // Upstream moves again, so this probe's fetch really updates a ref — the hook
        // only fires on a committed transaction.
        std::fs::write(dir.path().join("work").join("c.txt"), "c\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "upstream moves again"]).await;
        git(&work, &["push", "-q"]).await;

        // Mapped to a bool so the panic can name which Ok arm was taken: `true` built a
        // plan for the wrong branch, `false` stood down where it had to refuse.
        let err = probe(&state, &clone, &target, &[])
            .await
            .map(|plan| plan.is_some())
            .expect_err("a plan whose revs outlived their branch must refuse, not stand down");
        assert!(
            matches!(&err, AppError::Command(m) if m.contains("The checked-out branch changed")),
            "{err:?}"
        );
        assert_eq!(
            current_branch(&clone).await.as_deref(),
            Some("elsewhere"),
            "the hook really did switch the branch mid-fetch"
        );
        assert_eq!(
            rev(&clone, "refs/remotes/origin/main").await,
            rev(&work, "HEAD").await,
            "and the fetch really ran, so this is the POST-fetch arm"
        );
    }

    /// A `reference-transaction` hook in `clone` that switches HEAD to `elsewhere` on the
    /// first committed transaction, which the probe's fetch is.
    fn switch_hook(clone_dir: &std::path::Path) {
        let hook = clone_dir
            .join(".git")
            .join("hooks")
            .join("reference-transaction");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(
            &hook,
            "#!/bin/sh\nif [ \"$1\" = \"committed\" ]; then\n  \
             printf 'ref: refs/heads/elsewhere\\n' > \"${GIT_DIR:-.git}/HEAD\"\nfi\n",
        );
    }

    /// `probe`'s answer once a hook switched the branch during its fetch: the branch
    /// check right after the fetch refuses before any stand-down can fire.
    async fn assert_mid_fetch_switch_refuses(clone: &str, work: &str, dir: &tempfile::TempDir) {
        let target = resolve(clone).await.unwrap().expect("tracks origin/main");
        switch_hook(&dir.path().join("clone"));
        std::fs::write(dir.path().join("work").join("c.txt"), "c\n").unwrap();
        git(work, &["add", "-A"]).await;
        git(work, &["commit", "-qm", "upstream moves again"]).await;
        git(work, &["push", "-q"]).await;
        let err = probe(&AppState::default(), clone, &target, &[])
            .await
            .map(|plan| plan.is_some())
            .expect_err("a switch during the fetch refuses, never stands down");
        assert!(
            matches!(&err, AppError::Command(m) if m.contains("The checked-out branch changed")),
            "{err:?}"
        );
        assert_eq!(current_branch(clone).await.as_deref(), Some("elsewhere"));
    }

    /// Two fetched merge heads would stand down; the switch is checked first.
    #[tokio::test]
    async fn a_switch_during_the_fetch_refuses_before_the_merge_heads_stand_down() {
        let (dir, clone, work, _tip) = behind_fixture("probe-switched-two-heads").await;
        git(&clone, &["branch", "elsewhere"]).await;
        git(&work, &["push", "-q", "origin", "main:other"]).await;
        git(
            &clone,
            &["config", "--add", "branch.main.merge", "refs/heads/other"],
        )
        .await;
        assert_mid_fetch_switch_refuses(&clone, &work, &dir).await;
    }

    /// A switch to a branch at the SAME tip passes the tip compare, and with no fork point
    /// the probe would stand down; the switch is checked first.
    #[tokio::test]
    async fn a_switch_to_the_same_tip_during_the_fetch_refuses() {
        let (dir, clone, work, _tip) = behind_fixture("probe-switched-same-tip").await;
        std::fs::write(dir.path().join("clone").join("l.txt"), "l\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "local"]).await;
        git(&clone, &["fetch", "-q"]).await;
        git(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        git(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        git(&clone, &["branch", "elsewhere"]).await;
        assert_mid_fetch_switch_refuses(&clone, &work, &dir).await;
        assert_eq!(rev(&clone, "elsewhere").await, rev(&clone, "main").await);
    }

    /// The REBASE arms keep the tip in their check: their fork-point verdict and the
    /// base they replay from are only sound on the HEAD the probe measured. Driven at
    /// the predicate, because a tip that moves mid-probe is not a schedulable event.
    #[tokio::test]
    async fn the_rebase_arms_refuse_a_branch_or_tip_that_moved_during_the_fetch() {
        let (dir, clone, _work, _tip) = behind_fixture("rebase-pin").await;
        let clone_dir = dir.path().join("clone");
        let pinned_tip = rev(&clone, "HEAD").await;

        ensure_pin_current(&clone, "main", &pinned_tip)
            .await
            .expect("an unmoved branch passes");

        // The tip moves under the pin.
        std::fs::write(clone_dir.join("late.txt"), "late\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "late local commit"]).await;
        let err = ensure_pin_current(&clone, "main", &pinned_tip)
            .await
            .expect_err("a moved tip must be refused");
        assert!(
            matches!(&err, AppError::Command(m) if m.contains("The branch or its tip moved")),
            "{err:?}"
        );
        assert!(!err.to_string().contains(PULL_DECISION_STALE), "{err}");

        // And the tip alone is not identity: another branch at the SAME commit is a
        // ref the pull was never resolved against.
        let moved = rev(&clone, "HEAD").await;
        git(&clone, &["switch", "-q", "-c", "elsewhere"]).await;
        assert!(ensure_pin_current(&clone, "main", &moved).await.is_err());
        assert!(ensure_branch_current(&clone, "main").await.is_err());
        assert!(ensure_branch_current(&clone, "elsewhere").await.is_ok());
    }

    /// Config the plain half's `git merge` cannot honor has to hand the pull back to
    /// bare `git pull`, or the pull silently stops doing what the user configured.
    /// Every key is set locally, so the machine's own git config cannot decide this.
    #[tokio::test]
    async fn the_plain_arms_stand_down_on_config_git_merge_cannot_honor() {
        let (_dir, clone, _work, _tip) = behind_fixture("stand-down").await;
        // The one boolean key pinned false up front: unset, it would read through to a
        // global one and decide the baseline.
        git(&clone, &["config", "submodule.recurse", "false"]).await;
        assert!(
            !plain_pull_config_stands_down(&clone, "origin", true).await,
            "an ordinary clone runs the split phases"
        );

        for (key, value) in [
            ("pull.ff", "only"),
            ("pull.ff", "false"),
            ("submodule.recurse", "true"),
        ] {
            git(&clone, &["config", key, value]).await;
            assert!(
                plain_pull_config_stands_down(&clone, "origin", true).await,
                "{key}={value} must stand the split phases down"
            );
            git(&clone, &["config", "--unset", key]).await;
        }

        // `git merge` reads `pull.twohead` as bare pull does, so the split merge honours it.
        git(&clone, &["config", "pull.twohead", "ours"]).await;
        assert!(
            !plain_pull_config_stands_down(&clone, "origin", true).await,
            "pull.twohead must not stand the split phases down"
        );
        git(&clone, &["config", "--unset", "pull.twohead"]).await;

        // The `pruneTags` pair is answered by the fetch's own `--no-prune-tags`: the
        // split phases keep those tags, matching bare pull while no prune config is set
        // (`fetch.prune` / `remote.<name>.prune`) and deliberately diverging from it, in
        // the user's favor, once one is. Either way there is no difference left for a
        // stand-down to protect.
        for (key, value) in [
            ("fetch.pruneTags", "true"),
            ("remote.origin.pruneTags", "yes"),
        ] {
            git(&clone, &["config", key, value]).await;
            assert!(
                !plain_pull_config_stands_down(&clone, "origin", true).await,
                "{key}={value} is handled by the fetch flag, not by standing down"
            );
            git(&clone, &["config", "--unset", key]).await;
        }

        // `--ff-only` mode passes its own flag on both sides, so neither key stands it
        // down.
        for key in ["pull.ff", "pull.twohead"] {
            git(&clone, &["config", key, "only"]).await;
            assert!(
                !plain_pull_config_stands_down(&clone, "origin", false).await,
                "{key} must not stand an --ff-only pull down"
            );
            git(&clone, &["config", "--unset", key]).await;
        }

        // Destinations outside `refs/remotes/` put real local refs in reach of the
        // fetch's `--prune`, and a `refs/heads/` one can additionally make it refuse.
        // The stock refspec restored between rows is what pins the verdict on the
        // ADDED spec rather than on config left over from the row before.
        for spec in [
            "+refs/heads/*:refs/heads/upstream/*",
            "+refs/tags/*:refs/tags/*",
        ] {
            git(&clone, &["config", "--add", "remote.origin.fetch", spec]).await;
            assert!(
                plain_pull_config_stands_down(&clone, "origin", true).await,
                "{spec} writes outside refs/remotes/ and must stand the split phases down"
            );
            git(&clone, &["config", "--unset-all", "remote.origin.fetch"]).await;
            git(
                &clone,
                &[
                    "config",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ],
            )
            .await;
            assert!(
                !plain_pull_config_stands_down(&clone, "origin", true).await,
                "while the stock remote-tracking refspec alone does not"
            );
        }
    }

    /// A tag-pruning user keeps their local tags through the plain arms' own fetch,
    /// and the BRANCH half of the prune still runs — that half is what the
    /// deleted-upstream stand-down rests on. Both spellings are driven, since only the
    /// command line's precedence over them makes the flag enough. A sibling clone under
    /// the same config is the negative control: there a pruning fetch deletes the tag.
    #[tokio::test]
    async fn the_plain_fetch_keeps_local_tags_and_still_prunes_branches() {
        for key in ["fetch.pruneTags", "remote.origin.pruneTags"] {
            let (dir, clone, work, tip) = behind_fixture(&format!("prune-tags-{key}")).await;
            let root = dir.path().to_string_lossy().into_owned();
            let url = format!(
                "file://{}",
                dir.path()
                    .join("origin.git")
                    .to_string_lossy()
                    .replace('\\', "/")
            );
            // Pinned false, as the neighbouring stand-down test does: a global
            // `submodule.recurse=true` on the machine would stand `pin_plain_pull` down
            // and this test would panic on its own setup rather than measure the fetch.
            git(&clone, &["config", "submodule.recurse", "false"]).await;

            // A branch the clone tracks, then deleted on the origin — the stale tracking
            // ref a prune has to take. The control clone is taken while it still exists.
            git(&work, &["switch", "-q", "-c", "doomed"]).await;
            std::fs::write(dir.path().join("work").join("d.txt"), "d\n").unwrap();
            git(&work, &["add", "-A"]).await;
            git(&work, &["commit", "-qm", "doomed"]).await;
            git(&work, &["push", "-q", "-u", "origin", "doomed"]).await;
            git(&clone, &["fetch", "-q", "origin"]).await;
            git(
                &root,
                &["-c", "core.autocrlf=false", "clone", "-q", &url, "control"],
            )
            .await;
            let control = dir.path().join("control").to_string_lossy().into_owned();
            git(&work, &["push", "-q", "origin", "--delete", "doomed"]).await;

            for repo in [&clone, &control] {
                git(repo, &["config", key, "true"]).await;
                git(repo, &["tag", "keep-me"]).await;
            }

            // The config has to bite, or the assertions below prove nothing.
            git(&control, &["fetch", "--prune", "origin"]).await;
            assert!(
                git(&control, &["tag"]).await.trim().is_empty(),
                "{key} must delete the tag on the control's raw pruning fetch"
            );

            let state = AppState::default();
            let plain = pin_plain_pull(&state, &clone, true)
                .await
                .unwrap()
                .expect("the fixture tracks a real remote branch");
            assert_eq!(
                plain.pinned.new_tip, tip,
                "the phase pinned the fetched tip"
            );
            assert_eq!(
                git(&clone, &["tag"]).await.trim(),
                "keep-me",
                "and {key} never costs the user their tags"
            );
            assert!(
                rev_parse(&clone, "refs/remotes/origin/doomed")
                    .await
                    .is_none(),
                "while the branch half of the prune still ran"
            );
        }
    }

    /// The rebase arm's probe fetch carries the same flag, for the same reason.
    /// `submodule.recurse` needs no pin here: the boolean stand-down keys belong to
    /// `pin_plain_pull` alone. `probe`'s one config read is the fetch-refspec
    /// predicate, whose fixture value the clone itself wrote.
    #[tokio::test]
    async fn the_probe_fetch_keeps_local_tags() {
        let (_dir, clone, _work, _tip) = behind_fixture("probe-prune-tags").await;
        git(&clone, &["config", "fetch.pruneTags", "true"]).await;
        git(&clone, &["tag", "keep-me"]).await;

        let state = AppState::default();
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_some(),
            "the probe still plans"
        );
        assert_eq!(
            git(&clone, &["tag"]).await.trim(),
            "keep-me",
            "and the probe's own fetch left the tag alone"
        );
    }

    /// A fetch refspec that can write into `refs/heads/` stands the PROBE down BEFORE its
    /// fetch, which would refuse on a checked-out destination; `Ok(None)` hands the pull
    /// to bare `git pull --rebase`. Any other destination outside `refs/remotes/` keeps the
    /// guard, over a fetch that does not prune. Each shape carries its own measured control.
    #[tokio::test]
    async fn the_probe_stands_down_only_on_a_refspec_that_can_write_into_refs_heads() {
        let (_dir, clone, _work, _tip) = behind_fixture("probe-mirror-refspec").await;
        let state = AppState::default();
        let target = resolve(&clone)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_some(),
            "an ordinary refspec probes a plan"
        );

        git(
            &clone,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/*:refs/heads/upstream/*",
            ],
        )
        .await;
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_none(),
            "a refspec writing into refs/heads/* stands the probe down"
        );

        // The mirror shape whose destination IS the checked-out branch, where the
        // refusal is what the guard's fetch would actually hit: run raw first, so the
        // stand-down is measured against a fetch this repo can be seen to reject.
        git(&clone, &["config", "--unset-all", "remote.origin.fetch"]).await;
        git(
            &clone,
            &[
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/heads/*",
            ],
        )
        .await;
        let refused = run_git_raw(
            Some(&clone),
            &["fetch", "--prune", "--no-prune-tags", "origin"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("git ran");
        assert_ne!(refused.code, 0, "the guard's own fetch is refused here");
        assert!(
            refused.stderr.contains("refusing to fetch into branch"),
            "for the reason the stand-down exists: {}",
            refused.stderr
        );
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_none(),
            "so the probe must never reach that fetch"
        );

        // The tag shape, which no flag can save: `--no-prune-tags` governs only the
        // IMPLICIT tag refspec, so an explicit one stays prune-subject. Here the fetch
        // SUCCEEDS and takes the tag with it, which is why the destination — not the
        // exit code — is what the predicate reads.
        git(&clone, &["config", "--unset-all", "remote.origin.fetch"]).await;
        for spec in [
            "+refs/heads/*:refs/remotes/origin/*",
            "+refs/tags/*:refs/tags/*",
        ] {
            git(&clone, &["config", "--add", "remote.origin.fetch", spec]).await;
        }
        git(&clone, &["tag", "local-only"]).await;
        let pruned = run_git_raw(
            Some(&clone),
            &["fetch", "--prune", "--no-prune-tags", "origin"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("git ran");
        assert_eq!(
            pruned.code, 0,
            "this fetch succeeds — it just takes the tag"
        );
        assert!(
            git(&clone, &["tag"]).await.trim().is_empty(),
            "the control: an explicit tag refspec is pruned despite --no-prune-tags"
        );

        git(&clone, &["tag", "local-only"]).await;
        assert!(
            probe(&state, &clone, &target, &[]).await.unwrap().is_some(),
            "so the probe plans over a fetch that does not prune"
        );
        assert_eq!(
            git(&clone, &["tag"]).await.trim(),
            "local-only",
            "and the tag a pruning fetch would have deleted is still there"
        );

        // A custom namespace takes the same no-prune fetch: the hand-made ref survives.
        git(
            &clone,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/*:refs/custom/*",
            ],
        )
        .await;
        git(&clone, &["update-ref", "refs/custom/mine-only", "HEAD"]).await;
        assert!(probe(&state, &clone, &target, &[]).await.unwrap().is_some());
        assert!(rev_parse(&clone, "refs/custom/mine-only").await.is_some());
    }

    /// A branch with several `branch.<b>.merge` entries gets an OCTOPUS merge from
    /// bare pull, and one pinned FETCH_HEAD record cannot reproduce it — so the phase
    /// stands down rather than merging whichever record it happened to pick.
    #[tokio::test]
    async fn a_multi_upstream_branch_stands_the_network_phase_down() {
        let (dir, clone, work, _tip) = behind_fixture("octopus").await;

        let state = AppState::default();
        assert!(
            pin_plain_pull(&state, &clone, true)
                .await
                .unwrap()
                .is_some(),
            "one upstream is the ordinary case"
        );

        git(&work, &["switch", "-q", "-c", "topic"]).await;
        std::fs::write(dir.path().join("work").join("t.txt"), "t\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "topic"]).await;
        git(&work, &["push", "-q", "-u", "origin", "topic"]).await;
        git(
            &clone,
            &["config", "--add", "branch.main.merge", "refs/heads/topic"],
        )
        .await;

        assert!(
            pin_plain_pull(&state, &clone, true)
                .await
                .unwrap()
                .is_none(),
            "two upstreams is an octopus merge the pinned record cannot spell"
        );
    }

    /// Bare `git pull` honors `pull.autoStash` where a bare `git merge` ignores it, so
    /// the plain arms have to translate it — and to pass NOTHING when it is unset,
    /// which is what leaves `merge.autoStash` (read natively by `git merge`) in charge.
    /// Both keys drive the same fixture, and the unset control is what gives them
    /// teeth: without a flag the fast-forward is refused outright.
    #[tokio::test]
    async fn a_plain_pull_honors_the_autostash_config() {
        for key in ["pull.autoStash", "merge.autoStash", "none"] {
            let (dir, clone, _work, tip) = behind_fixture(&format!("plain-autostash-{key}")).await;
            let clone_dir = dir.path().join("clone");
            if key != "none" {
                git(&clone, &["config", key, "true"]).await;
            }
            // The upstream commit rewrote b.txt's first line; this edits its third, so
            // a plain fast-forward refuses to overwrite it and only an autostash gets
            // the pull through — then pops cleanly.
            std::fs::write(clone_dir.join("b.txt"), "one\ntwo\nTHREE\n").unwrap();

            let state = AppState::default();
            let plain = pin_plain_pull(&state, &clone, true)
                .await
                .unwrap()
                .expect("the fixture tracks a real remote branch");
            let result = merge_pinned(&state, &clone, &plain).await;

            if key == "none" {
                let err = result.expect_err("with neither key set git must refuse");
                assert!(
                    err.to_string()
                        .to_lowercase()
                        .contains("would be overwritten"),
                    "git's own refusal must reach the user: {err}"
                );
                assert_ne!(rev(&clone, "HEAD").await, tip, "and nothing moved");
                continue;
            }
            result.unwrap_or_else(|e| panic!("{key}=true must let the pull through: {e}"));
            assert_eq!(rev(&clone, "HEAD").await, tip, "{key}: the pull landed");
            assert_eq!(
                std::fs::read_to_string(clone_dir.join("b.txt")).unwrap(),
                "ONE\ntwo\nTHREE\n",
                "{key}: the upstream's line and the user's both survive"
            );
            assert!(
                git(&clone, &["stash", "list"]).await.trim().is_empty(),
                "{key}: the autostash entry is not left behind"
            );
        }
    }

    /// The flag's position in the argv, and the compound arms' opposite answer: they
    /// stash for themselves, so git must not.
    #[tokio::test]
    async fn plain_merge_argv_carries_only_the_autostash_flag_it_is_given() {
        let (_dir, clone, _work, tip) = behind_fixture("plain-argv").await;
        let state = AppState::default();
        let plain = pin_plain_pull(&state, &clone, true)
            .await
            .unwrap()
            .expect("the fixture tracks a real remote branch");

        assert_eq!(
            plain_merge_argv(&clone, &plain, None).await.unwrap().0,
            vec![
                "merge".to_string(),
                "--no-overwrite-ignore".into(),
                "--ff-only".into(),
                tip.clone()
            ]
        );
        assert_eq!(
            plain_merge_argv(&clone, &plain, Some("--autostash"))
                .await
                .unwrap()
                .0,
            vec![
                "merge".to_string(),
                "--no-overwrite-ignore".into(),
                "--autostash".into(),
                "--ff-only".into(),
                tip.clone()
            ]
        );
        assert_eq!(
            plain_merge_argv(&clone, &plain, COMPOUND_AUTOSTASH)
                .await
                .unwrap()
                .0,
            vec![
                "merge".to_string(),
                "--no-overwrite-ignore".into(),
                "--no-autostash".into(),
                "--ff-only".into(),
                tip.clone()
            ]
        );

        // Both modes retain the ignored-file flag alongside the requested autostash flag.
        let merge_mode = PlainPull {
            target: plain.target,
            pinned: plain.pinned,
            ff_only: false,
        };
        let (argv, message) = plain_merge_argv(&clone, &merge_mode, COMPOUND_AUTOSTASH)
            .await
            .unwrap();
        let message = message.expect("merge mode carries a message file");
        assert_eq!(
            argv[..5],
            [
                "merge",
                "--no-overwrite-ignore",
                "--no-autostash",
                "--no-log",
                "--no-edit"
            ]
        );
        assert_eq!(argv[5], "-F");
        assert_eq!(argv[6], message.arg());
        let text = std::fs::read_to_string(message.arg()).unwrap();
        assert!(text.starts_with("Merge branch 'main' of "), "{text:?}");
        assert_eq!(argv[7], tip);
        drop(message);
        assert!(
            !std::path::Path::new(&argv[6]).exists(),
            "the file goes with its handle"
        );

        // A message in mergeoptions leaves the wording to git: neither `-m` nor `--no-log`.
        git(&clone, &["config", "branch.main.mergeoptions", "-m custom"]).await;
        assert_eq!(
            plain_merge_argv(&clone, &merge_mode, COMPOUND_AUTOSTASH)
                .await
                .unwrap()
                .0,
            vec![
                "merge".to_string(),
                "--no-overwrite-ignore".into(),
                "--no-autostash".into(),
                "--no-edit".into(),
                tip.clone()
            ]
        );
        // A failed read fails the pull before anything merges.
        git(&clone, &["config", "--unset", "branch.main.mergeoptions"]).await;
        let config = std::path::Path::new(&clone).join(".git/config");
        let mut text = std::fs::read_to_string(&config).unwrap();
        text.push_str("[core]\n\tcommentChar\n");
        std::fs::write(&config, text).unwrap();
        let err = plain_merge_argv(&clone, &merge_mode, COMPOUND_AUTOSTASH)
            .await
            .expect_err("a valueless comment key is unreadable");
        assert!(matches!(err, AppError::Git { .. }), "{err:?}");
    }

    // ---- submodule parity ---------------------------------------------------

    /// The gate is git's own boolean resolution, so every spelling of true counts
    /// and anything non-boolean reads as the key's documented default, false.
    #[tokio::test]
    async fn submodule_recurse_reads_gits_own_boolean() {
        let (_dir, clone, _shas) = decided_fixture("submodule-config").await;

        assert!(!submodule_recurse(&clone).await, "unset defaults to false");
        git(&clone, &["config", "submodule.recurse", "yes"]).await;
        assert!(submodule_recurse(&clone).await);
        git(&clone, &["config", "submodule.recurse", "false"]).await;
        assert!(!submodule_recurse(&clone).await);
        git(&clone, &["config", "submodule.recurse", "sometimes"]).await;
        assert!(!submodule_recurse(&clone).await);
    }

    /// git refuses `file://` transport for submodule CLONE, and a repo-local
    /// `protocol.file.allow` does not lift it (measured, git 2.51.1.windows.1), so the
    /// fixture's own setup commands carry it on the command line;
    /// nothing under test needs it, because the clone already holds every object the
    /// parity step checks out.
    const ALLOW_FILE_SUBMODULE: &str = "protocol.file.allow=always";

    /// A superproject carrying one submodule, cloned so the clone is the repo under
    /// test: it has a local commit (so the guard has something to rebase) while
    /// upstream has moved the pointer to a second submodule commit. Returns the
    /// fixture guard, the clone, and that second submodule sha.
    ///
    /// Both submodule commits are pushed BEFORE anything clones, so the clone's
    /// submodule object store already holds the one the bump records.
    async fn submodule_fixture(marker: &str) -> (tempfile::TempDir, String, String) {
        let dir = temp(marker);
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "sub.git"]).await;
        git(&root, &["init", "-q", "--bare", "-b", "main", "super.git"]).await;
        let url = |name: &str| {
            format!(
                "file://{}",
                dir.path().join(name).to_string_lossy().replace('\\', "/")
            )
        };

        // The submodule's own upstream.
        git(&root, &["init", "-q", "-b", "main", "sub-work"]).await;
        let sub_dir = dir.path().join("sub-work");
        let sub = sub_dir.to_string_lossy().into_owned();
        configure(&sub).await;
        std::fs::write(sub_dir.join("s.txt"), "s1\n").unwrap();
        git(&sub, &["add", "-A"]).await;
        git(&sub, &["commit", "-qm", "s1"]).await;
        git(&sub, &["remote", "add", "origin", &url("sub.git")]).await;
        git(&sub, &["push", "-q", "-u", "origin", "main"]).await;
        let s1 = rev(&sub, "HEAD").await;
        std::fs::write(sub_dir.join("s.txt"), "s2\n").unwrap();
        git(&sub, &["commit", "-qam", "s2"]).await;
        git(&sub, &["push", "-q"]).await;
        let s2 = rev(&sub, "HEAD").await;

        // The superproject, recording the submodule at s1.
        git(&root, &["init", "-q", "-b", "main", "super-work"]).await;
        let work_dir = dir.path().join("super-work");
        let work = work_dir.to_string_lossy().into_owned();
        configure(&work).await;
        std::fs::write(work_dir.join("a.txt"), "base\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "base"]).await;
        git(
            &work,
            &[
                "-c",
                ALLOW_FILE_SUBMODULE,
                "submodule",
                "add",
                "-q",
                &url("sub.git"),
                "sub",
            ],
        )
        .await;
        let work_sub = work_dir.join("sub").to_string_lossy().into_owned();
        git(&work_sub, &["checkout", "-q", &s1]).await;
        git(&work, &["add", "sub"]).await;
        git(&work, &["commit", "-qm", "add the submodule"]).await;
        git(&work, &["remote", "add", "origin", &url("super.git")]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;

        // The clone under test, plus a local commit so the guard has a rebase to run.
        git(
            &root,
            &[
                "-c",
                "core.autocrlf=false",
                "-c",
                ALLOW_FILE_SUBMODULE,
                "clone",
                "-q",
                "--recurse-submodules",
                &url("super.git"),
                "clone",
            ],
        )
        .await;
        let clone_dir = dir.path().join("clone");
        let clone = clone_dir.to_string_lossy().into_owned();
        configure(&clone).await;
        std::fs::write(clone_dir.join("mine.txt"), "mine\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "local commit"]).await;

        // Upstream moves the pointer to s2, leaving the clone's worktree behind.
        git(&work_sub, &["checkout", "-q", &s2]).await;
        git(&work, &["add", "sub"]).await;
        git(&work, &["commit", "-qm", "bump the submodule"]).await;
        git(&work, &["push", "-q"]).await;

        (dir, clone, s2)
    }

    /// `submodule.recurse=true` asks git to keep submodule worktrees in step with
    /// the pointer, which the guard's plain `git rebase` cannot do — `rebase` is not
    /// one of the commands that key enables `--recurse-submodules` for. The parity
    /// step is what moves the submodule after the superproject records it.
    #[tokio::test]
    async fn a_guarded_pull_updates_submodules_when_the_user_asked_for_it() {
        let (dir, clone, s2) = submodule_fixture("submodule-recurse").await;
        git(&clone, &["config", "submodule.recurse", "true"]).await;
        let sub = dir
            .path()
            .join("clone")
            .join("sub")
            .to_string_lossy()
            .into_owned();
        let before = rev(&sub, "HEAD").await;
        assert_ne!(before, s2, "the fixture must leave the submodule behind");

        let state = AppState::default();
        assert!(
            matches!(
                guarded_pull(&state, &clone)
                    .await
                    .expect("the guarded pull rebases cleanly"),
                Guarded::Done(())
            ),
            "the guard must engage, or this test proves nothing"
        );

        assert_eq!(
            rev(&clone, "HEAD:sub").await,
            s2,
            "the superproject records the new submodule commit"
        );
        assert_eq!(
            rev(&sub, "HEAD").await,
            s2,
            "and the submodule worktree is checked out at it"
        );
    }

    /// The non-rebase fallback's twin of the test above: a merge-mode pull under
    /// `submodule.recurse=true` runs bare pull's `submodule update --checkout` after the
    /// merge it lands, on both pull cores.
    #[tokio::test]
    async fn a_fallback_merge_pull_updates_submodules_when_the_user_asked_for_it() {
        for stash in [false, true] {
            let (dir, clone, s2) = submodule_fixture(&format!("submodule-merge-{stash}")).await;
            git(&clone, &["config", "submodule.recurse", "true"]).await;
            let sub = dir
                .path()
                .join("clone")
                .join("sub")
                .to_string_lossy()
                .into_owned();
            assert_ne!(rev(&sub, "HEAD").await, s2, "the fixture leaves it behind");

            let state = AppState::default();
            if stash {
                crate::git::autostash::git_pull_autostash_core(
                    &state,
                    clone.clone(),
                    "merge".into(),
                )
                .await
                .expect("the merge lands");
            } else {
                crate::git::remote::git_pull_core(&state, clone.clone(), "merge".into())
                    .await
                    .expect("the merge lands");
            }
            assert_eq!(rev(&clone, "HEAD^2:sub").await, s2, "stash={stash}");
            assert_eq!(rev(&sub, "HEAD").await, s2, "stash={stash}: checked out");
        }
    }

    /// [`submodule_fixture`] whose bump also flips `submodule.recurse` from `committed` in
    /// `cfg.inc`, a tracked file the clone's `.git/config` includes; `pull.ff=true` keeps a
    /// merge pull on Arm N either way. Returns the guard, the clone and its submodule path.
    async fn recurse_flip_fixture(
        marker: &str,
        committed: bool,
    ) -> (tempfile::TempDir, String, String) {
        let (dir, clone, s2) = submodule_fixture(marker).await;
        let work_dir = dir.path().join("super-work");
        let work = work_dir.to_string_lossy().into_owned();
        let cfg = |on: bool| format!("[submodule]\n\trecurse = {on}\n");
        // Re-root the bump on a commit that adds the include, which the clone then holds.
        git(&work, &["reset", "-q", "--hard", "HEAD~1"]).await;
        std::fs::write(work_dir.join("cfg.inc"), cfg(committed)).unwrap();
        git(&work, &["add", "cfg.inc"]).await;
        git(&work, &["commit", "-qm", "included config"]).await;
        git(&work, &["push", "-q", "-f", "origin", "main"]).await;
        git(&clone, &["fetch", "-q"]).await;
        git(&clone, &["rebase", "-q", "origin/main"]).await;
        git(&clone, &["config", "include.path", "../cfg.inc"]).await;
        git(&clone, &["config", "pull.ff", "true"]).await;
        let work_sub = work_dir.join("sub").to_string_lossy().into_owned();
        git(&work_sub, &["checkout", "-q", &s2]).await;
        std::fs::write(work_dir.join("cfg.inc"), cfg(!committed)).unwrap();
        git(&work, &["add", "sub", "cfg.inc"]).await;
        git(
            &work,
            &["commit", "-qm", "bump the submodule and flip recurse"],
        )
        .await;
        git(&work, &["push", "-q"]).await;
        let sub = dir
            .path()
            .join("clone")
            .join("sub")
            .to_string_lossy()
            .into_owned();
        (dir, clone, sub)
    }

    /// The merge's submodule step follows `submodule.recurse` as it read before the
    /// pull, as bare pull does, though the incoming commit flips it in an included file.
    #[tokio::test]
    async fn the_submodule_step_reads_recurse_before_the_pull() {
        for committed in [true, false] {
            let (_app_dir, app, app_sub) =
                recurse_flip_fixture(&format!("recurse-flip-app-{committed}"), committed).await;
            let (_bare_dir, bare, bare_sub) =
                recurse_flip_fixture(&format!("recurse-flip-bare-{committed}"), committed).await;
            let before = [rev(&bare_sub, "HEAD").await, rev(&app_sub, "HEAD").await];
            let state = AppState::default();
            crate::git::remote::git_pull_core(&state, app.clone(), "merge".into())
                .await
                .expect("the merge lands");
            git(&bare, &["pull", "-q", "--no-rebase", "--no-edit"]).await;
            let row = format!("committed={committed}");
            for repo in [&app, &bare] {
                assert!(
                    log_subjects(repo).await[0].starts_with("Merge branch 'main' of "),
                    "{row}: a merge on both"
                );
            }
            for ((side, sub), s1) in [("bare", &bare_sub), ("app", &app_sub)]
                .into_iter()
                .zip(before)
            {
                assert_eq!(
                    rev(sub, "HEAD").await == s1,
                    !committed,
                    "{row} {side}: the submodule moves only when recurse was on before the pull"
                );
            }
        }
    }

    /// The rebase-mode site a [`recurse_flip_rebase_row`] drives.
    #[derive(Clone, Copy, Debug)]
    enum RecurseSite {
        Guarded,
        GuardedAutostash,
        Decided,
        DecidedAutostash,
    }

    /// `site`'s submodule step follows `submodule.recurse` as it read before the rebase, as
    /// bare `pull --rebase` does, though the commit it rebases onto flips it in an included
    /// file. A decided core gets the shas the drop confirm's Keep sends. The guarded sites
    /// must engage, or bare pull's own read would pass the row.
    async fn recurse_flip_rebase_row(site: RecurseSite) {
        for committed in [true, false] {
            let row = format!("{site:?} committed={committed}");
            let (_app_dir, app, app_sub) =
                recurse_flip_fixture(&format!("recurse-rb-app-{site:?}-{committed}"), committed)
                    .await;
            let (_bare_dir, bare, bare_sub) =
                recurse_flip_fixture(&format!("recurse-rb-bare-{site:?}-{committed}"), committed)
                    .await;
            let before = [rev(&bare_sub, "HEAD").await, rev(&app_sub, "HEAD").await];
            let state = AppState::default();
            let outcome = match site {
                RecurseSite::Guarded => guarded_pull(&state, &app).await.map(|g| match g {
                    Guarded::Done(()) => Some(AutostashOutcome::NothingStashed),
                    Guarded::StoodDown(_) => None,
                }),
                RecurseSite::GuardedAutostash => {
                    guarded_pull_autostash(&state, &app).await.map(|g| match g {
                        Guarded::Done(outcome) => Some(outcome),
                        Guarded::StoodDown(_) => None,
                    })
                }
                RecurseSite::Decided | RecurseSite::DecidedAutostash => {
                    // The guard's phase A fetch, which the confirm's shas come from.
                    git(&app, &["fetch", "-q"]).await;
                    let new_tip = rev(&app, "refs/remotes/origin/main").await;
                    let fork = rev(&app, "HEAD~1").await;
                    let head = rev(&app, "HEAD").await;
                    let args = (
                        app.clone(),
                        "main".to_string(),
                        "keep".to_string(),
                        new_tip.clone(),
                        new_tip,
                        fork,
                        head,
                    );
                    if matches!(site, RecurseSite::Decided) {
                        git_pull_rebase_decided_core(
                            &state, args.0, args.1, args.2, args.3, args.4, args.5, args.6,
                        )
                        .await
                        .map(|()| Some(AutostashOutcome::NothingStashed))
                    } else {
                        git_pull_rebase_decided_autostash_core(
                            &state, args.0, args.1, args.2, args.3, args.4, args.5, args.6,
                        )
                        .await
                        .map(Some)
                    }
                }
            };
            assert!(
                matches!(outcome, Ok(Some(AutostashOutcome::NothingStashed))),
                "{row}: the app's own rebase must land: {outcome:?}"
            );
            git(&bare, &["pull", "-q", "--rebase"]).await;
            for repo in [&app, &bare] {
                let subjects = log_subjects(repo).await;
                assert_eq!(
                    subjects[..2],
                    ["local commit", "bump the submodule and flip recurse"],
                    "{row}: the local commit rebased onto the flip on both"
                );
            }
            for ((side, sub), s1) in [("bare", &bare_sub), ("app", &app_sub)]
                .into_iter()
                .zip(before)
            {
                assert_eq!(
                    rev(sub, "HEAD").await == s1,
                    !committed,
                    "{row} {side}: the submodule moves only when recurse was on before the rebase"
                );
            }
        }
    }

    #[tokio::test]
    async fn the_guarded_rebase_reads_recurse_before_the_rebase() {
        recurse_flip_rebase_row(RecurseSite::Guarded).await;
    }

    #[tokio::test]
    async fn the_guarded_stashed_rebase_reads_recurse_before_the_rebase() {
        recurse_flip_rebase_row(RecurseSite::GuardedAutostash).await;
    }

    #[tokio::test]
    async fn a_decided_rebase_reads_recurse_before_the_rebase() {
        recurse_flip_rebase_row(RecurseSite::Decided).await;
    }

    #[tokio::test]
    async fn a_decided_stashed_rebase_reads_recurse_before_the_rebase() {
        recurse_flip_rebase_row(RecurseSite::DecidedAutostash).await;
    }

    /// A pinned merge's refusal is git's fast-forward line only in `--ff-only` mode and
    /// only when the report carries it.
    #[test]
    fn pinned_refusal_reads_the_line_the_mode_prints() {
        use crate::git::ops::Refusal;
        let ff = "fatal: Not possible to fast-forward, aborting.";
        let unrelated = "fatal: refusing to merge unrelated histories";
        for (ff_only, failure, want) in [
            (true, ff, Refusal::FfOnlyPull),
            (true, unrelated, Refusal::UnrelatedMerge),
            (false, ff, Refusal::UnrelatedMerge),
        ] {
            assert_eq!(
                pinned_refusal(ff_only, failure),
                want,
                "ff_only={ff_only} {failure}"
            );
        }
    }

    /// `pull.ff` read as a merge-mode pull reads it, with `--type=bool-or-str`.
    #[test]
    fn pull_ff_flag_maps_what_git_pull_accepts() {
        assert_eq!(pull_ff_flag(1, ""), Some(None));
        assert_eq!(pull_ff_flag(0, "true\n"), Some(Some("--ff")));
        assert_eq!(pull_ff_flag(0, "only\n"), Some(Some("--ff")));
        assert_eq!(pull_ff_flag(0, "false\n"), Some(Some("--no-ff")));
        for (code, out) in [(0, "Only\n"), (0, " only\n"), (0, "\n"), (128, ""), (2, "")] {
            assert_eq!(pull_ff_flag(code, out), None, "{code} {out:?}");
        }
    }

    /// Commit a submodule that can never be checked out — a gitlink whose object is
    /// absent and a URL git will not use — and register it, so the parity step fails
    /// deterministically and offline. `update-index --cacheinfo` accepts a gitlink
    /// with no local object, and the entry survives a `rebase --onto` (both measured,
    /// git 2.51.1.windows.1), which is what lets the failure land AFTER the rebase.
    ///
    /// Returns the new tip, since the extra commit moves HEAD past the one a decision
    /// fixture pinned.
    async fn commit_a_broken_submodule(repo: &str, dir: &std::path::Path) -> String {
        std::fs::write(
            dir.join(".gitmodules"),
            "[submodule \"brk\"]\n\tpath = brk\n\turl = file:///gd-no-such-submodule\n",
        )
        .unwrap();
        git(
            repo,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                "160000,0123456789012345678901234567890123456789,brk",
            ],
        )
        .await;
        git(repo, &["add", ".gitmodules"]).await;
        git(repo, &["commit", "-qm", "a submodule that cannot resolve"]).await;
        git(repo, &["submodule", "init"]).await;
        git(repo, &["config", "submodule.recurse", "true"]).await;
        rev(repo, "HEAD").await
    }

    /// The journal row and the returned result must never disagree. The rebase lands,
    /// the parity step then fails, and the record has to close on THAT verdict — a
    /// record settled before the step would show a green Done row for a call the
    /// caller saw fail.
    #[tokio::test]
    async fn a_submodule_failure_after_a_landed_rebase_journals_the_failure() {
        let (dir, clone, shas) = decided_fixture("submodule-step-fails").await;
        let expected_tip = commit_a_broken_submodule(&clone, &dir.path().join("clone")).await;

        let state = AppState::default();
        let err = git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            "main".into(),
            "drop".into(),
            shas.new_tip,
            shas.keep_base,
            shas.drop_base,
            expected_tip,
        )
        .await
        .expect_err("the submodule step cannot resolve its gitlink");
        assert!(
            matches!(&err, AppError::Git { .. }),
            "the step's own failure reaches the caller: {err:?}"
        );

        // The rebase itself landed — this is a failure AFTER it, not instead of it.
        assert_eq!(
            log_subjects(&clone).await.get(1).map(String::as_str),
            Some("teammate rewrite"),
            "the drop replayed onto the rewritten upstream"
        );
        let entry = drop_entry(&clone).await;
        assert_eq!(entry.status, "failed", "the row agrees with the result");
        assert!(
            entry.error.is_some_and(|e| e.contains("brk")),
            "and it carries what actually stopped it"
        );
    }

    /// A partly staged file comes back in both halves over the commits the pull brought in.
    #[tokio::test]
    async fn a_guarded_stashed_pull_reapplies_the_staged_version() {
        let (dir, clone, _victim) = vaporize_fixture("staged-reapply").await;
        let clone_dir = dir.path().join("clone");
        // Off the rewritten commit, so the replay drops nothing.
        git(&clone, &["reset", "-q", "--hard", "HEAD~1"]).await;
        std::fs::write(clone_dir.join("mine.txt"), "mine\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "mine"]).await;
        std::fs::write(clone_dir.join("a.txt"), "staged\n").unwrap();
        git(&clone, &["add", "a.txt"]).await;
        std::fs::write(clone_dir.join("a.txt"), "worktree\n").unwrap();

        let outcome = guarded_pull_autostash(&AppState::default(), &clone)
            .await
            .unwrap();
        assert!(
            matches!(outcome, Guarded::Done(AutostashOutcome::Reapplied { .. })),
            "the guard ran the pull and put everything back"
        );
        assert_eq!(
            log_subjects(&clone).await,
            ["mine", "teammate rewrite", "base"]
        );
        assert_eq!(git(&clone, &["status", "--porcelain"]).await, "MM a.txt\n");
        assert_eq!(git(&clone, &["show", ":a.txt"]).await, "staged\n");
        assert_eq!(
            std::fs::read_to_string(clone_dir.join("a.txt")).unwrap(),
            "worktree\n"
        );
        assert_eq!(git(&clone, &["stash", "list"]).await, "");
    }

    /// The fold's contract, driven directly. An integration fixture cannot reach it
    /// reliably: the conflicted pop leaves the index unmerged, and `git submodule
    /// update` then skips the submodules it would have to clone and exits 0
    /// (measured) — so the fixture version of this test passed without the fold ever
    /// running, which its negative control is what caught.
    #[test]
    fn a_submodule_failure_never_replaces_a_conflicted_reapply() {
        const BACKUP: &str = "0123456789abcdef0123456789abcdef01234567";
        let boom = || AppError::Command("submodule brk exploded".into());

        // One flag at a time, so none can stand in for another.
        for flags in [
            [true, false, false],
            [false, true, false],
            [false, false, true],
        ] {
            let [was_conflicted, held_staged, unknown] = flags;
            // An entry that isn't known has no id to name.
            let backup = (!unknown).then_some(BACKUP);
            let folded = fold_submodule_failure(
                Ok(AutostashOutcome::ReapplyConflicted {
                    stderr: "pop conflicted on a.txt".into(),
                    conflicted: was_conflicted,
                    stash_sha: backup.filter(|_| was_conflicted).map(String::from),
                    holds_staged: held_staged,
                    unidentified: unknown,
                    lost_stash: backup.map(String::from),
                }),
                Err(boom()),
            )
            .expect("the reapply report survives the failing step");
            let AutostashOutcome::ReapplyConflicted {
                stderr,
                conflicted,
                stash_sha,
                holds_staged,
                unidentified,
                lost_stash,
            } = folded
            else {
                panic!("the outcome must keep its variant");
            };
            assert_eq!([conflicted, holds_staged, unidentified], flags);
            // The guarded rebase-pull paths feed this fold; losing the sha here would
            // drop the backup-stash marker for exactly those compounds.
            let sha = backup.filter(|_| was_conflicted);
            assert_eq!(stash_sha.as_deref(), sha, "and the backup's sha");
            assert_eq!(lost_stash.as_deref(), backup, "and the lost entry");
            assert!(stderr.contains("pop conflicted on a.txt"), "{stderr}");
            assert!(stderr.contains("submodule brk exploded"), "{stderr}");
        }

        let folded = fold_submodule_failure(
            Ok(AutostashOutcome::ReappliedWithoutStaging {
                stderr: "a.txt was left unstaged".into(),
                lost_stash: Some(BACKUP.into()),
            }),
            Err(boom()),
        )
        .expect("the kept stash is still reported");
        let AutostashOutcome::ReappliedWithoutStaging { stderr, lost_stash } = folded else {
            panic!("the outcome must keep its variant");
        };
        assert_eq!(lost_stash.as_deref(), Some(BACKUP));
        assert!(stderr.contains("a.txt was left unstaged"), "{stderr}");
        assert!(stderr.contains("submodule brk exploded"), "{stderr}");

        // An outcome carrying nothing the error does not: the failure IS the result,
        // so it can never be swallowed.
        for outcome in [
            AutostashOutcome::Reapplied { lost_stash: None },
            AutostashOutcome::StashedOnly {
                unidentified: true,
                lost_stash: None,
            },
            AutostashOutcome::NothingStashed,
        ] {
            let err = fold_submodule_failure(Ok(outcome), Err(boom()))
                .expect_err("a failure with nothing to preserve is never swallowed");
            assert_eq!(err.to_string(), "submodule brk exploded");
        }
        // Nor is an entry that left the stash list, which nothing else would tell of.
        let lost_stash = Some(BACKUP.to_string());
        for outcome in [
            AutostashOutcome::Reapplied {
                lost_stash: lost_stash.clone(),
            },
            AutostashOutcome::StashedOnly {
                unidentified: false,
                lost_stash,
            },
        ] {
            let failure = AppError::Git {
                code: 7,
                stderr: "submodule brk exploded\n".into(),
            };
            let err = fold_submodule_failure(Ok(outcome), Err(failure)).unwrap_err();
            assert!(matches!(err, AppError::Git { code: 7, .. }), "{err:?}");
            assert_eq!(
                err.to_string(),
                "submodule brk exploded\nA stash (0123456) is no longer in the stash list and couldn't be put back there. Recover it under View stashes → Recoverable."
            );
        }

        // A stash kept under a failed operation stays as it was reported.
        for unidentified in [true, false] {
            let kept = AutostashOutcome::OpFailedStashKept {
                stderr: "the rebase stopped".into(),
                in_progress: true,
                holds_staged: true,
                restored: false,
                unidentified,
                lost_stash: None,
            };
            let before = format!("{kept:?}");
            let folded = fold_submodule_failure(Ok(kept), Err(boom())).unwrap();
            assert_eq!(format!("{folded:?}"), before);
        }

        // A clean step changes nothing.
        assert!(matches!(
            fold_submodule_failure(Ok(AutostashOutcome::Reapplied { lost_stash: None }), Ok(())),
            Ok(AutostashOutcome::Reapplied { .. })
        ));
    }

    /// The flip side: with `submodule.recurse` unset the guard must leave submodule
    /// worktrees where the user left them — a bare `git pull` does not recurse
    /// either, and that default is the whole reason the step is gated.
    #[tokio::test]
    async fn a_guarded_pull_leaves_submodules_alone_by_default() {
        let (dir, clone, s2) = submodule_fixture("submodule-default").await;
        let sub = dir
            .path()
            .join("clone")
            .join("sub")
            .to_string_lossy()
            .into_owned();
        let before = rev(&sub, "HEAD").await;

        let state = AppState::default();
        assert!(matches!(
            guarded_pull(&state, &clone)
                .await
                .expect("the guarded pull rebases cleanly"),
            Guarded::Done(())
        ));

        assert_eq!(
            rev(&clone, "HEAD:sub").await,
            s2,
            "the pointer still moves — that is the rebase's own work"
        );
        assert_eq!(
            rev(&sub, "HEAD").await,
            before,
            "the worktree stays where the user left it"
        );
    }
    #[tokio::test]
    async fn pull_ignored_guard_sensitivity_plain() {
        assert_pull_ignored_guard_sensitivity(false).await;
    }

    #[tokio::test]
    async fn pull_ignored_guard_sensitivity_autostash() {
        assert_pull_ignored_guard_sensitivity(true).await;
    }

    async fn assert_pull_ignored_guard_sensitivity(autostash: bool) {
        use crate::git::ignored_guard::tests::{run, Fixture, Shape};
        for shape in [
            Shape::IgnoredFile,
            Shape::ModifyDelete,
            Shape::IgnoredDirVsFile,
        ] {
            for mode in ["ff-only", "merge"] {
                if shape == Shape::ModifyDelete && mode == "ff-only" {
                    continue;
                }
                let mut f = Fixture::new(shape, mode == "merge").await;
                f.with_remote().await;
                let tracked = std::path::Path::new(&f.repo).join("tracked.txt");
                if autostash {
                    std::fs::write(&tracked, "dirty tracked edit\n").unwrap();
                }
                f.snapshot().await;
                let state = AppState::default();
                let result = if autostash {
                    crate::git::autostash::git_pull_autostash_core(
                        &state,
                        f.repo.clone(),
                        mode.into(),
                    )
                    .await
                    .map(|_| ())
                } else {
                    crate::git::remote::git_pull_core(&state, f.repo.clone(), mode.into()).await
                };
                f.assert_unchanged(&result.unwrap_err()).await;
                assert_eq!(
                    run(&f.repo, &["rev-parse", "refs/remotes/origin/incoming"]).await,
                    f.target
                );
                if autostash {
                    assert_eq!(
                        std::fs::read_to_string(&tracked).unwrap(),
                        "dirty tracked edit\n"
                    );
                }
                f.remove_ignored();
                if shape == Shape::ModifyDelete {
                    // Without ignored data the native modify/delete conflict is allowed to pause.
                    if autostash {
                        let outcome = crate::git::autostash::git_pull_autostash_core(
                            &state,
                            f.repo.clone(),
                            mode.into(),
                        )
                        .await
                        .unwrap();
                        assert!(
                            matches!(
                                outcome,
                                crate::git::autostash::AutostashOutcome::OpFailedStashKept {
                                    in_progress: true,
                                    ..
                                }
                            ),
                            "{outcome:?}"
                        );
                    } else {
                        let err =
                            crate::git::remote::git_pull_core(&state, f.repo.clone(), mode.into())
                                .await
                                .unwrap_err();
                        assert!(matches!(err, AppError::Conflict { .. }), "{err:?}");
                    }
                    assert_eq!(
                        std::fs::read_to_string(std::path::Path::new(&f.repo).join("seed.txt"))
                            .unwrap(),
                        "incoming bytes\n"
                    );
                    continue;
                }
                if autostash {
                    crate::git::autostash::git_pull_autostash_core(
                        &state,
                        f.repo.clone(),
                        mode.into(),
                    )
                    .await
                    .unwrap();
                } else {
                    crate::git::remote::git_pull_core(&state, f.repo.clone(), mode.into())
                        .await
                        .unwrap();
                }
                f.assert_landed().await;
                if autostash {
                    assert_eq!(
                        std::fs::read_to_string(&tracked).unwrap(),
                        "dirty tracked edit\n"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn pull_ignored_ff_only_divergence_keeps_native_refusal() {
        use crate::git::ignored_guard::tests::{Fixture, Shape};
        for autostash in [false, true] {
            let mut f = Fixture::new(Shape::IgnoredFile, true).await;
            f.with_remote().await;
            // A native ff-only refusal writes ORIG_HEAD; compare against that native state.
            let native = run_git_raw(
                Some(&f.repo),
                &["merge", "--ff-only", &f.target],
                WORKTREE_OP_TIMEOUT,
            )
            .await
            .unwrap();
            assert_ne!(native.code, 0);
            assert!(native
                .full_failure_text()
                .contains("Not possible to fast-forward"));
            assert_eq!(
                std::fs::read_to_string(std::path::Path::new(&f.repo).join(".git/ORIG_HEAD"))
                    .unwrap()
                    .trim(),
                f.head,
            );
            f.snapshot().await;
            let state = AppState::default();
            let err = if autostash {
                crate::git::autostash::git_pull_autostash_core(
                    &state,
                    f.repo.clone(),
                    "ff-only".into(),
                )
                .await
                .map(|_| ())
                .unwrap_err()
            } else {
                crate::git::remote::git_pull_core(&state, f.repo.clone(), "ff-only".into())
                    .await
                    .unwrap_err()
            };
            let AppError::Git { stderr, .. } = err else {
                panic!("{err:?}");
            };
            assert!(
                stderr
                    .to_lowercase()
                    .contains("not possible to fast-forward"),
                "{stderr}"
            );
            f.assert_intact().await;
        }
    }

    #[tokio::test]
    async fn pull_ignored_subdirectory() {
        use crate::git::ignored_guard::tests::{Fixture, Shape};
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        f.with_remote().await;
        let sub = std::path::Path::new(&f.repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let err = crate::git::remote::git_pull_core(
            &AppState::default(),
            sub.to_string_lossy().into_owned(),
            "ff-only".into(),
        )
        .await
        .unwrap_err();
        f.assert_unchanged(&err).await;
    }
}
