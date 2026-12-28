//! App-level stash → op → reapply compounds for pull, merge, rebase and switch, plus
//! the SHA-verified drop of the backup stash a conflicted reapply keeps.
//!
//! Each command acquires the repo's WORKING-TREE lock ONCE and uses only the
//! lock-free runners while holding it — `run_git_mutating` re-acquires the same
//! non-reentrant mutex and deadlocks (precedent: `git_stash_paths_core`). The inner
//! steps therefore lose `run_git_mutating`'s one-shot index.lock retry, the same
//! trade-off that compound accepts. The pull compound runs its transfer FIRST, under
//! the network domain alone (`git::pull_guard`), and takes the working tree only for
//! the local half — so staging stays available across a transfer. Its bare
//! fall-through keeps the older shape, taking the NETWORK lock inside the
//! working-tree hold; that nesting direction is the only one allowed (see
//! `run_git_mutating`).

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::branches::{finish_tracking_setup, validate_ref_name, TrackedBy};
use crate::git::ignored_guard::{self, ignored_files_in_the_way};
use crate::git::ops::RebasePin;
use crate::git::remote::run_git_with_creds_once;
use crate::git::runner::{
    acquire_repo_lock, run_git, run_git_raw, with_config_write_lock, GitOutput, DEFAULT_TIMEOUT,
    LOCK_WAIT_TIMEOUT, NETWORK_LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::state::AppState;

/// How a stash → op → reapply compound ended. Every failure mode is reportable —
/// a variant, refined by its discriminant field — because git's own `--autostash`
/// reports none of them: it exits 0 even when the reapply conflicts.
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
    StashedOnly,
    /// stash → op → pop, all clean.
    Reapplied,
    /// Op succeeded; pop failed. Git retains the stash entry on a conflicted pop.
    /// `conflicted` distinguishes a merge conflict (unmerged paths in the changes
    /// list) from a pop git refused outright, which leaves nothing to resolve.
    ReapplyConflicted {
        stderr: String,
        conflicted: bool,
        /// Full hex object id (40, or 64 in SHA-256 repos) of the kept backup stash
        /// entry. None unless the pop left conflicts and `refs/stash` read the same id
        /// before and after it; the UI then keeps its marker-less behavior.
        stash_sha: Option<String>,
    },
    /// Op failed with no in-progress state; the stash was popped back cleanly.
    OpFailedRestored { stderr: String },
    /// Op failed leaving in-progress state (e.g. rebase conflict), OR the restore-pop
    /// itself failed — stash kept either way. `in_progress` says which: only the
    /// first has a merge/rebase for the user to continue or abort.
    OpFailedStashKept { stderr: String, in_progress: bool },
}

/// `git stash push --include-untracked` (parity with `git_stash_all_core`,
/// reserved-name exclusions included). `false` when git found nothing to stash.
///
/// Excluding the Windows-reserved untracked names is what keeps the parity: git
/// would otherwise write the entry and then fail removing the unreachable file,
/// aborting the compound around an orphan stash. When they are the ONLY changes
/// the exclusion leaves nothing to save, and `false` is the right answer here —
/// the compound runs its op unstashed, exactly as it would on a clean tree.
/// Stash-ALL refuses on that same answer instead; only it is a user-chosen "put
/// my work away" whose silence would be a lie.
///
/// `pub(crate)` for `git::pull_guard`, whose decided-pull compound is this
/// module's shape run from another entry point.
pub(crate) async fn autostash_push(repo: &str) -> AppResult<bool> {
    let excludes = crate::git::ops::reserved_stash_excludes(repo).await?;
    let mut args: Vec<&str> = vec!["stash", "push", "--include-untracked"];
    if !excludes.is_empty() {
        args.push("--");
        args.extend(excludes.iter().map(String::as_str));
    }
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    Ok(!crate::git::ops::stash_saved_nothing(&out.stdout_lossy()))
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
/// operation fails with [`stash_changes_config`] and the stash is popped back with its index.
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
    if stashed && !matches!(config_dump(repo).await, Ok(after) if after == before) {
        let stderr = stash_changes_config(what);
        // Nothing ran on top of the stash, so `--index` can put the staged half back as it
        // was; a pop it refuses keeps the entry, the user's copy of both halves.
        let restored = matches!(
            run_git_raw(Some(repo), &["stash", "pop", "--index"], DEFAULT_TIMEOUT).await,
            Ok(out) if out.code == 0
        );
        return Ok(if restored {
            AutostashOutcome::OpFailedRestored { stderr }
        } else {
            AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: false,
            }
        });
    }
    settle(repo, op_name, stashed, true, run().await).await
}

/// Raw so a conflicted pop (exit 1) can be classified rather than propagated.
async fn autostash_pop(repo: &str) -> AppResult<GitOutput> {
    run_git_raw(Some(repo), &["stash", "pop"], DEFAULT_TIMEOUT).await
}

/// Turns the inner op's result into an outcome, unwinding the autostash when it can
/// be unwound safely. Never errors on a failed pop — the retained stash is the
/// user's safety net, and reporting it is the whole point of the outcome enum.
///
/// `op_name` is the paused operation the no-stash arm reports — `classify_failure`'s
/// closed set, spelled as the matching plain core spells it.
///
/// `pub(crate)` for `git::pull_guard`, whose decided-pull compound settles the
/// same way this module's do.
pub(crate) async fn settle(
    repo: &str,
    op_name: &str,
    stashed: bool,
    reapply: bool,
    op: AppResult<GitOutput>,
) -> AppResult<AutostashOutcome> {
    // Nothing was stashed, so there is nothing to unwind: behave like the plain
    // command, structured error included — the same failure must not report as a
    // conflict through one entry point and as prose through the other.
    if !stashed {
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
    }

    let failure = match &op {
        Ok(out) if out.code == 0 => None,
        // Combined, matching the no-stash arm and the plain cores:
        // a substitution reports a conflicted pull's fetch summary alone and says
        // nothing about the conflict, so the stashed and unstashed paths would
        // disagree on the same failure.
        Ok(out) => Some(out.full_failure_text()),
        Err(err) => Some(err.to_string()),
    };

    if let Some(stderr) = failure {
        // Popping onto an in-progress merge/rebase would tangle the stash with
        // conflicts the user still has to resolve — keep it instead.
        if crate::git::ops::op_in_progress(repo).await {
            return Ok(AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: true,
            });
        }
        let restored = matches!(autostash_pop(repo).await, Ok(out) if out.code == 0);
        return Ok(if restored {
            AutostashOutcome::OpFailedRestored { stderr }
        } else {
            AutostashOutcome::OpFailedStashKept {
                stderr,
                in_progress: false,
            }
        });
    }

    if !reapply {
        return Ok(AutostashOutcome::StashedOnly);
    }
    // Read just before the pop, which keeps the entry on a conflict. The working-tree
    // lock stops only this process's writers on this checkout from pushing in between;
    // an MCP server, a sibling worktree (refs/stash is shared) or external git could.
    let pre_pop = stash_tip(repo).await;
    // Substitution here, unlike the op-failure arms' combined text: a conflicted pop
    // reports on stdout alone, and a refused pop leads with stderr NAMING the blocking
    // file while its stdout is generic `status` noise (measured, git 2.51.1.windows.1).
    let stderr = match autostash_pop(repo).await {
        Ok(out) if out.code == 0 => return Ok(AutostashOutcome::Reapplied),
        Ok(out) => out.failure_text(),
        Err(err) => err.to_string(),
    };
    // git aborts some pops without merging at all (an untracked file already in the
    // way), leaving nothing for the user to resolve; an unreadable index answers the
    // same way.
    let conflicted = crate::git::ops::has_unmerged(repo).await.unwrap_or(false);
    // git can't pop by object id, so a push landing before the pop would make it
    // reapply (and keep) THAT entry: the sha stands only if the tip didn't move. A
    // second external write between the pop and this re-read could still fool it.
    let stash_sha = if conflicted {
        kept_backup_sha(pre_pop, stash_tip(repo).await)
    } else {
        None
    };
    Ok(AutostashOutcome::ReapplyConflicted {
        stderr,
        conflicted,
        stash_sha,
    })
}

/// The backup a conflicted pop kept: the pre-pop tip, only when the post-pop tip
/// still names it. Any failed or missing read answers None (no drop offer).
fn kept_backup_sha(
    pre_pop: AppResult<Option<String>>,
    post_pop: AppResult<Option<String>>,
) -> Option<String> {
    match (pre_pop, post_pop) {
        (Ok(Some(pre)), Ok(Some(post))) if pre == post => Some(pre),
        _ => None,
    }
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
                let paths = ignored_files_in_the_way(&repo_path, &incoming_sha, DEFAULT_TIMEOUT)
                    .await
                    .map_err(|e| ignored_guard::check_failed("Merge", e))?;
                if !paths.is_empty() {
                    return Err(ignored_guard::merge_refusal(&branch, &paths));
                }
                ignored_guard::refuses_as_unrelated(&repo_path, &incoming_sha, DEFAULT_TIMEOUT)
                    .await
            }
            None => false,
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

async fn switch_autostash(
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

    let stashed = autostash_push(&repo_path).await?;
    let op = match &tracking {
        // A tracking switch writes the config, so it holds the config-write mutex and
        // finishes a lost tracking setup BEFORE `settle` pops onto the half-switched tree.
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
                // `settle` reads a failure as "HEAD never moved" and pops onto whatever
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
            | AutostashOutcome::OpFailedRestored { stderr }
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
            "{outcome:?}"
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await, branch_tip);
        assert_eq!(read(dir.path(), "b.txt"), "mine\n");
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
        let AutostashOutcome::ReapplyConflicted { stash_sha, .. } = &outcome else {
            unreachable!();
        };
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
        let AutostashOutcome::OpFailedRestored { stderr } = &outcome else {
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
        let dir = std::path::Path::new(repo);
        write(dir, "mm.txt", "committed\n");
        write(dir, "gone.txt", "gone\n");
        git(repo, &["add", "mm.txt", "gone.txt"]).await;
        git(repo, &["commit", "-qm", "mixed base"]).await;
        write(dir, "mm.txt", "staged\n");
        write(dir, "new.txt", "new\n");
        git(repo, &["add", "mm.txt", "new.txt"]).await;
        git(repo, &["rm", "-q", "gone.txt"]).await;
        write(dir, "mm.txt", "worktree\n");
        write(dir, "loose.txt", "loose\n");
        git(repo, &["status", "--porcelain=v1", "-z"]).await
    }

    /// The config refusal puts the stash back with its index, so the staged half of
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
        let AutostashOutcome::OpFailedRestored { stderr } = &outcome else {
            panic!("expected the config refusal, restored: {outcome:?}");
        };
        assert_eq!(stderr, &stash_changes_config("merge"));
    }

    /// A `--index` pop git refuses (a change planted in the stashed file just before
    /// it) keeps the entry and reports it kept.
    #[tokio::test]
    async fn merge_autostash_config_refusal_keeps_a_stash_it_cannot_pop() {
        let (dir, repo) = setup_join_after_the_stash("merge-config-kept").await;
        stage_mixed(&repo).await;
        let head = git(&repo, &["rev-parse", "HEAD"]).await;
        let planted = dir.path().join("mm.txt");
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if args == ["stash", "pop", "--index"] {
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
        let AutostashOutcome::OpFailedStashKept {
            stderr,
            in_progress: false,
        } = &outcome
        else {
            panic!("expected the config refusal, stash kept: {outcome:?}");
        };
        assert_eq!(stderr, &stash_changes_config("merge"));
    }

    #[tokio::test]
    async fn merge_autostash_keeps_the_stash_when_the_merge_conflicts() {
        let (dir, repo) = setup_with_feat("merge-kept").await;
        write(dir.path(), "a.txt", "main\n");
        commit_all(&repo, "main side").await;
        write(dir.path(), "b.txt", "dirty\n");

        let state = AppState::default();
        let outcome = git_merge_autostash_core(&state, repo.clone(), "feat".into())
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
        // A conflicted merge reports on stdout only, so the payload proves the
        // stderr-empty fallback works.
        assert!(stderr_of(&outcome).contains("CONFLICT"));
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        assert!(!stash_list(&repo).await.is_empty());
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(guessed, AutostashOutcome::Reapplied),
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
            matches!(&outcome, AutostashOutcome::OpFailedRestored { stderr }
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
            matches!(outcome, Ok(AutostashOutcome::Reapplied)),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::StashedOnly),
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
                matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
                    (true, true) => matches!(outcome, AutostashOutcome::Reapplied),
                    (true, false) => matches!(outcome, AutostashOutcome::StashedOnly),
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
                    matches!(&outcome, AutostashOutcome::OpFailedRestored { stderr }
                        if stderr == NEW_NAME_TWIN_REFUSAL),
                    "{row}: {outcome:?}"
                );
                assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{row}: changes back");
                assert!(stash_list(&repo).await.is_empty(), "{row}: stash popped");
                assert!(!listed.iter().any(|b| b == "Feat"), "{row}: {listed:?}");
                assert_eq!(head_branch(&repo).await, "main", "{row}");
            } else {
                let expected = if reapply {
                    matches!(outcome, AutostashOutcome::Reapplied)
                } else {
                    matches!(outcome, AutostashOutcome::StashedOnly)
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
            json(&AutostashOutcome::StashedOnly),
            r#"{"kind":"stashedOnly"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::Reapplied),
            r#"{"kind":"reapplied"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::ReapplyConflicted {
                stderr: "boom".into(),
                conflicted: true,
                stash_sha: None,
            }),
            r#"{"kind":"reapplyConflicted","stderr":"boom","conflicted":true,"stashSha":null}"#
        );
        let sha = "0123456789abcdef0123456789abcdef01234567";
        let kept = AutostashOutcome::ReapplyConflicted {
            stderr: "boom".into(),
            conflicted: false,
            stash_sha: Some(sha.into()),
        };
        assert_eq!(
            json(&kept),
            format!(
                r#"{{"kind":"reapplyConflicted","stderr":"boom","conflicted":false,"stashSha":"{sha}"}}"#
            )
        );
        let wire = serde_json::to_value(&kept).unwrap();
        assert_eq!(wire["stashSha"], sha);
        assert!(!wire.as_object().unwrap().contains_key("stash_sha"));
        assert_eq!(
            json(&AutostashOutcome::OpFailedRestored {
                stderr: "boom".into()
            }),
            r#"{"kind":"opFailedRestored","stderr":"boom"}"#
        );
        assert_eq!(
            json(&AutostashOutcome::OpFailedStashKept {
                stderr: "boom".into(),
                in_progress: true
            }),
            r#"{"kind":"opFailedStashKept","stderr":"boom","inProgress":true}"#
        );
        assert_eq!(
            json(&AutostashOutcome::OpFailedStashKept {
                stderr: "boom".into(),
                in_progress: false
            }),
            r#"{"kind":"opFailedStashKept","stderr":"boom","inProgress":false}"#
        );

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
    fn a_kept_backup_sha_needs_the_tip_unmoved_across_the_pop() {
        let a = || Ok(Some("a".repeat(40)));
        let b = || Ok(Some("b".repeat(40)));
        let failed = || Err(AppError::Command("rev-parse failed".into()));
        assert_eq!(kept_backup_sha(a(), a()), Some("a".repeat(40)));
        assert_eq!(
            kept_backup_sha(a(), b()),
            None,
            "the pop took another entry"
        );
        assert_eq!(kept_backup_sha(Ok(None), a()), None);
        assert_eq!(kept_backup_sha(a(), Ok(None)), None);
        assert_eq!(kept_backup_sha(failed(), a()), None);
        assert_eq!(kept_backup_sha(a(), failed()), None);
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

        let outcome = settle(&repo, "merge", true, true, op).await.unwrap();
        assert!(
            matches!(
                outcome,
                AutostashOutcome::OpFailedStashKept {
                    in_progress: false,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert!(!stderr_of(&outcome).is_empty());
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

        let outcome = settle(&repo, "merge", true, true, op).await.unwrap();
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
        assert!(stashed, "the tracked change was stashed");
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

        let pop = autostash_pop(&repo).await.expect("pop runs");
        assert_eq!(pop.code, 0, "{}", pop.full_failure_text());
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
        assert!(!stashed, "nothing to stash, so the compound runs unstashed");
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
            matches!(outcome, AutostashOutcome::Reapplied),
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
            matches!(outcome, AutostashOutcome::StashedOnly),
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
                AutostashOutcome::Reapplied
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
            let (outcome, log) = spawn_logged(merge).await;
            assert!(
                matches!(outcome, Ok(AutostashOutcome::Reapplied)),
                "{into:?}: {outcome:?}"
            );
            assert_eq!(rev(&repo, "refs/heads/main").await, feat, "{into:?}");
            assert_eq!(read(dir.path(), "b.txt"), "mine\n", "{into:?}");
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
