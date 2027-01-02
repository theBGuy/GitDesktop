//! Local-git WRITE tools (opt-in via `--allow-git-write`; destructive ops also need
//! `--allow-destructive`).
//!
//! Three groups: RECOVERABLE mutations gated on [`GitDesktopMcp::ensure_git_write`];
//! two UNGATED reads (list_stashes, preview_merge); and DESTRUCTIVE mutations gated on
//! [`GitDesktopMcp::ensure_destructive`], which requires BOTH flags.
//!
//! The `destructive_hint` annotation and that gate answer DIFFERENT questions and don't
//! track 1:1: the hint states what a call can silently discard, the ladder is the
//! server-side capability the operator granted. `merge_branch` is hint-destructive
//! without being ladder-destructive — its "ours"/"theirs" strategy drops one side of
//! every conflicting hunk, across files the caller never named.
//!
//! Mutations delegate to the matching `git_*_core`, which routes through `self.state`'s
//! per-repo lock (`run_git_mutating`) so concurrent MCP calls don't fight over
//! `.git/index.lock`. User-supplied branch/rev/path strings go through
//! [`ensure_not_flag`] before reaching git argv, and the branch-TARGETING tools —
//! create_branch (name), checkout_branch, rename_branch (from AND to),
//! push (with or without `branch`), force_push,
//! delete_branch, delete_remote_branch — refuse `gd/session/*` in any letter case
//! to protect Resume (other casing shares real session branches' loose-ref folder on
//! case-insensitive filesystems), and session names in any letter case are hidden
//! from every branch list. merge_branch / rebase_branch only READ branch names, so
//! they carry no such guard.
//!
//! The tools that move HEAD, a branch, or the stash list also take the promote gate
//! (`git::promote_marker`), mirroring the set the GUI's `promotionBlocksCheckout`
//! refuses: checkout_branch, create_branch's checkout arm, rename_branch,
//! delete_branch, pull, merge_branch, rebase_branch, revert_commit, cherry_pick,
//! undo_last_commit, reset_to_commit and the stash tools. A GitDesktop worktree promote
//! frees a branch, may stash the main workspace, and checks the branch out across
//! several GUI calls; one of these landing inside that window would move the branch out
//! from under it or shift the stash its "Pop latest stash" recovery points at. commit,
//! push, discard and the tag tools stay ungated, as they are in the GUI.

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::{schemars, tool, tool_router, ErrorData as McpError};

use super::{app_err, ensure_not_flag, json_result, GitDesktopMcp};
use crate::error::AppError;
use crate::git::pull_guard::{DroppedCommit, WouldDrop};
use crate::git::remote::PushGuard;

/// Delegates to the shared case-insensitive session-branch guard before repo access.
fn ensure_not_session_branch(name: &str) -> Result<(), McpError> {
    crate::git::branches::refuse_session_branch_name(name)
        .map_err(|e| McpError::invalid_params(e.to_string(), None))
}

/// Runs the shared publishing refusal on a caller-named branch before the core. A name
/// failing `validate_ref_name` skips it: the core's own validation refuses that name.
pub(super) async fn ensure_not_publishing_branch(repo: &str, name: &str) -> Result<(), McpError> {
    if crate::git::branches::validate_ref_name(name).is_err() {
        return Ok(());
    }
    crate::git::remote::refuse_publishing_branch(repo, name)
        .await
        .map_err(push_refusal_err)
}

/// [`ensure_not_publishing_branch`] on HEAD's branch; an unreadable HEAD refuses.
async fn ensure_head_not_publishing_branch(repo: &str) -> Result<(), McpError> {
    match crate::git::branches::current_branch_name(repo).await {
        Ok(Some(b)) => crate::git::remote::refuse_publishing_branch(repo, &b)
            .await
            .map_err(push_refusal_err),
        Ok(None) => Ok(()),
        Err(e) => Err(app_err(e)),
    }
}

/// Whether every shell takes `name`, inside a word, as the plain text it is.
fn is_plain_word(name: &str) -> bool {
    name.chars().all(is_plain_char)
}

fn is_plain_char(c: char) -> bool {
    c.is_alphanumeric() || "/._-+=#@".contains(c)
}

/// [`is_plain_word`] for where a push goes, a remote's name or an address, which is a word
/// of its own: a space would split it and a backslash is a shell's escape.
fn is_plain_place(place: &str) -> bool {
    place.starts_with(|c: char| c.is_alphanumeric() || c == '/')
        && place.chars().all(|c| is_plain_char(c) || ":~".contains(c))
}

/// Refuses a push that would publish to `origin` a branch tracking another repository's
/// address, as a fork's pull request branch does: an agent that asks to push doesn't say it
/// means to copy a contributor's commits there. A named remote, a configured push remote and
/// a bare push, which git routes by itself, are the caller's own choice.
async fn ensure_not_publishing_anothers_branch(
    repo: &str,
    args: &PushArgs,
) -> Result<(), McpError> {
    use crate::git::pr_checkout::{qualified_head_ref, upstream_branch, ways_to_repository};
    use crate::git::remote::{git_remotes, redact_url_userinfo};
    if args.remote.is_some() || (args.branch.is_none() && !args.set_upstream) {
        return Ok(());
    }
    let branch = match &args.branch {
        Some(b) => Some(b.clone()),
        None => crate::git::branches::current_branch_name(repo)
            .await
            .map_err(app_err)?,
    };
    let Some(branch) = branch else {
        return Ok(());
    };
    let config = crate::git::status::push_config_strict(repo)
        .await
        .map_err(app_err)?;
    let address = config.branch_remote(&branch);
    let Some(address) = address.filter(|a| !a.is_empty() && *a != ".") else {
        return Ok(());
    };
    if config.push_remote_setting(&branch).is_some() {
        return Ok(());
    }
    let remotes = git_remotes(repo.to_string()).await.map_err(app_err)?;
    if remotes.iter().any(|r| r == address) {
        return Ok(());
    }
    let mut ways = ways_to_repository(repo, address).await.map_err(app_err)?;
    // A remote can be named by an address with a login, which no message may hold.
    let is_nameable = |(name, _): &(String, bool)| redact_url_userinfo(name) == *name;
    ways.remotes.retain(is_nameable);
    let is_origin = |(name, pushes_there): &(String, bool)| *pushes_there && name == "origin";
    if ways.remotes.iter().any(is_origin) {
        return Ok(());
    }
    // One with a push address somewhere else is named only to say so.
    let by = ways.remotes.iter().find(|(_, pushes_there)| *pushes_there);
    let by = by.or(ways.remotes.first());
    let shown = redact_url_userinfo(address);
    let merge = upstream_branch(repo, &branch).await.map_err(app_err)?;
    let message = match (merge.filter(|merge| *merge != branch), by) {
        // Naming a remote would make a new branch there and leave the tracked one behind.
        (Some(merge), by) => {
            let to = match by {
                Some((name, pushes_there)) => pushes_there.then_some(name),
                // An address with its login masked is no address git can push to, and git can
                // send one somewhere else.
                None => (ways.by_address && shown == *address).then_some(&shown),
            };
            // The names can be a contributor's, and git lets them hold a shell's own signs.
            let plain = [&branch, &merge].iter().all(|name| is_plain_word(name));
            let to = to.filter(|to| plain && is_plain_place(to));
            // Full names: a tag of the same name would make a short one ambiguous, and a
            // first `+` would force the push.
            let command = match (to, qualified_head_ref(&branch), qualified_head_ref(&merge)) {
                (Some(to), Ok(from), Ok(into)) => format!(", or run: git push {to} {from}:{into}"),
                _ => ".".to_string(),
            };
            format!(
                "{branch} tracks {merge} at {shown}, so nothing was pushed to origin. This tool pushes a branch under its own name only. GitDesktop's Push can update {merge} if it has an open pull request to origin's repository that allows edits{command}"
            )
        }
        (None, Some((name, true))) => format!(
            "{branch} tracks {shown}, so nothing was pushed to origin. Pass branch: \"{branch}\" and remote: \"{name}\" to push it there."
        ),
        (None, Some((name, false))) => format!(
            "{branch} tracks {shown}, so nothing was pushed to origin. The remote {name} fetches from there but has a push address somewhere else. Pass branch and remote to choose where it goes."
        ),
        (None, None) => format!(
            "{branch} tracks {shown}, which isn't one of this repository's remotes, so nothing was pushed. Pass branch and remote to choose where it goes."
        ),
    };
    Err(McpError::invalid_params(message, None))
}

/// One refusal, one error code: the typed push refusals read INVALID_PARAMS whether a
/// pre-check or the core (its spawn-time recheck included) raised them.
pub(super) fn push_refusal_err(e: AppError) -> McpError {
    match e {
        AppError::BranchKeptLocal { .. }
        | AppError::PushRemoteIsMirror { .. }
        | AppError::PushUpstreamIsLocal { .. }
        | AppError::BranchIsAgentSession { .. }
        | AppError::PushDestinationIsAgentSession { .. } => {
            McpError::invalid_params(e.to_string(), None)
        }
        other => app_err(other),
    }
}

/// Rewords a push refused for an upstream name mismatch with this tool's own remedy in
/// place of the GUI's Push-menu one; every other error passes through untouched.
/// The remedy names the branch's push remote when one passes `pick_push_remote`'s gates.
/// A caller-named remote suppresses push-remote advice: git's explicit repository
/// argument outranks pushRemote and pushDefault.
async fn with_mcp_remedy(
    repo: &str,
    e: AppError,
    requested_remote: Option<&str>,
    remedy: fn(&str, &str, Option<&str>) -> String,
) -> AppError {
    match e {
        AppError::PushUpstreamNameMismatch {
            branch,
            remote,
            remote_branch,
        } => {
            let push_remote = if requested_remote.is_some() {
                None
            } else {
                differing_push_remote(repo, &branch, &remote).await
            };
            AppError::Command(format!(
                "Push blocked — {branch} tracks {remote}/{remote_branch}, which has a different name. {}",
                remedy(&branch, &remote, push_remote.as_deref())
            ))
        }
        other => other,
    }
}

/// pushRemote outranks pushDefault, as in git/status.rs's bare_push_would_be_refused: a set
/// pushRemote decides alone, so an unusable one gives None rather than falling to pushDefault.
/// Only an exactly listed, retry-valid remote different from the tracked one is advice.
fn pick_push_remote<'a>(
    branch_push_remote: Option<&'a str>,
    remote_push_default: Option<&'a str>,
    remotes: &[String],
    tracked: &str,
) -> Option<&'a str> {
    branch_push_remote
        .or(remote_push_default)
        .filter(|candidate| {
            *candidate != tracked
                && remotes.iter().any(|remote| remote == *candidate)
                && crate::git::branches::validate_ref_name(candidate).is_ok()
        })
}

/// A read that fails, as opposed to finding its key unset, aborts the whole lookup to None:
/// falling through to remote.pushDefault would name a remote git doesn't push to.
async fn differing_push_remote(repo: &str, branch: &str, tracked: &str) -> Option<String> {
    async fn read_config(repo: &str, key: &str) -> Result<Option<String>, ()> {
        let out = crate::git::runner::run_git_raw(
            Some(repo),
            &["config", "--get", key],
            crate::git::runner::DEFAULT_TIMEOUT,
        )
        .await
        .map_err(|_| ())?;
        match out.code {
            0 => {
                let value = out.stdout_lossy();
                Ok(Some(value.strip_suffix('\n').unwrap_or(&value).to_string()))
            }
            1 => Ok(None),
            _ => Err(()),
        }
    }

    let branch_push_remote = read_config(repo, &format!("branch.{branch}.pushRemote"))
        .await
        .ok()?;
    let remote_push_default = if branch_push_remote.is_none() {
        read_config(repo, "remote.pushDefault").await.ok()?
    } else {
        None
    };
    let candidate = branch_push_remote
        .as_deref()
        .or(remote_push_default.as_deref())?;
    if candidate == tracked {
        return None;
    }
    let remotes = crate::git::remote::git_remotes(repo.to_string())
        .await
        .ok()?;
    pick_push_remote(
        branch_push_remote.as_deref(),
        remote_push_default.as_deref(),
        &remotes,
        tracked,
    )
    .map(str::to_string)
}

fn push_remedy(branch: &str, remote: &str, push_remote: Option<&str>) -> String {
    if let Some(push_remote) = push_remote {
        return format!(
            "Retry with branch: \"{branch}\" and remote: \"{push_remote}\" to push it to \
             {push_remote}/{branch} and leave its upstream as it is, or push from GitDesktop \
             to choose the destination."
        );
    }
    format!(
        "Retry with branch: \"{branch}\" and set_upstream: true to publish it as \
         {remote}/{branch} and track that, or push from GitDesktop to choose the destination."
    )
}

fn force_push_remedy(branch: &str, remote: &str, push_remote: Option<&str>) -> String {
    if let Some(push_remote) = push_remote {
        return format!(
            "Force push isn't available while the names differ. Retry with the push tool \
             (branch: \"{branch}\", remote: \"{push_remote}\") to push it to {push_remote}/{branch} \
             and leave its upstream as it is, or push from GitDesktop to choose the destination."
        );
    }
    format!(
        "Force push isn't available while the names differ. Retry with the push tool \
         (branch: \"{branch}\", set_upstream: true) to publish it as {remote}/{branch} and \
         track that, or push from GitDesktop to choose the destination."
    )
}

impl GitDesktopMcp {
    /// The promote gate for a tool that moves HEAD, a branch, or the stash list (the
    /// module doc lists them): refuses while a GitDesktop worktree promote is
    /// mid-window, and otherwise returns a shared hold the tool keeps until its git work
    /// is done, so a promote cannot open between the check and the act. Taken after
    /// argument checks, which never touch the repo.
    async fn promote_gate(
        &self,
    ) -> Result<Option<crate::git::promote_marker::PromoteGateShared>, McpError> {
        crate::git::promote_marker::hold_unless_promoting(&self.repo)
            .await
            .map_err(app_err)
    }
}

/// Emits a plain-text success result for the (many) core commands that return `()`.
fn ok_text(msg: impl Into<String>) -> Result<CallToolResult, McpError> {
    Ok(CallToolResult::success(vec![ContentBlock::text(
        msg.into(),
    )]))
}

// ---- Parameter structs ----------------------------------------------------

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct StagePathsArgs {
    /// Repo-relative paths to stage (or unstage). Files and directories are
    /// matched exactly. Set `literal: false` to pass git pathspecs/globs instead.
    /// Both resolve from the repository root, as `repo_status` lists them, even
    /// when the server was started in a subfolder.
    paths: Vec<String>,
    /// Whether each entry names one exact file or directory (the default). Set
    /// false only to pass a git pathspec or glob such as `*.log`.
    #[serde(default = "default_true")]
    literal: bool,
}

/// `serde(default)` yields `false` for a bool; these flags default to ON.
fn default_true() -> bool {
    true
}

/// Tool-supplied paths as git pathspecs, honoring the tool's `literal` flag.
///
/// Defaults to literal because the dominant caller shape is "act on the concrete
/// paths repo_status just listed", where a raw `src/app/[slug]/page.tsx` also
/// matches its glob-siblings — silently, with no way to tell from the result.
/// `:(literal)` still recurses directories, so only a deliberate glob needs
/// `literal: false`. Getting that wrong fails loudly for stage/unstage
/// ("did not match any files", measured exit 128) — but NOT for `stash_push`:
/// `git stash push` with a matched-nothing pathspec no-ops at exit 0
/// ("No local changes to save", measured), so `git_stash_paths_core` reports
/// whether an entry was created and the tool answers "nothing was stashed"
/// rather than letting the exit code speak.
///
/// Used by `stage_files`, `unstage_files` and `stash_push` — not staging alone:
/// `stash_push` sweeps the files it matches OUT of the working tree, so an
/// over-match there costs a sibling's uncommitted work.
///
/// `discard_changes` deliberately does NOT route through this. It hands paths to
/// `git_discard_paths_core`, which literalizes the tracked half itself and must
/// keep the untracked half a plain filesystem name for `trash::delete`. Applying
/// this helper there would corrupt that half.
fn literal_pathspecs(paths: Vec<String>, literal: bool) -> Vec<String> {
    if !literal {
        return paths;
    }
    paths
        .into_iter()
        .map(|p| crate::git::pathspec::literal(&p))
        .collect()
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommitArgs {
    /// The commit message (first line / subject).
    message: String,
    /// Optional commit body (a second paragraph). Empty/whitespace is dropped.
    #[serde(default)]
    body: Option<String>,
    /// Amend the previous commit instead of creating a new one. Defaults to false.
    #[serde(default)]
    amend: bool,
    /// Only used with `amend`: the amend runs only while HEAD is still this full
    /// commit id (as `log`/`repo_status` report it), whichever branch HEAD is on.
    /// Omit to amend whatever the latest commit is.
    // No `rename_all` on the struct, so the wire name is spelled explicitly (the
    // `noTrack` / `expectedDropShas` convention). The alias keeps a snake_case caller
    // pinned instead of silently unpinned.
    #[serde(default, rename = "expectedHead", alias = "expected_head")]
    expected_head: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct UndoLastCommitArgs {
    /// Optional: the undo runs only while the latest commit is still this full
    /// commit id, whichever branch HEAD is on. Omit to undo whatever the latest
    /// commit is.
    #[serde(default, rename = "expectedHead", alias = "expected_head")]
    expected_head: Option<String>,
}

/// A pin (`param` names it in the refusal) in the form the core compares: a full commit
/// id, lowercased. An abbreviated or malformed pin could only ever miss that compare,
/// and the miss would report a move that never happened. The length check doesn't know
/// the repo's object format: an id of the other format's length still passes and reads
/// as moved.
fn full_commit_id(param: &str, pin: Option<String>) -> Result<Option<String>, McpError> {
    let Some(id) = pin else {
        return Ok(None);
    };
    crate::git::branches::full_object_id(&id)
        .map(Some)
        .map_err(|_| {
            McpError::invalid_params(
                format!(
                    "{param} must be a full commit id (40 or 64 hex characters), as log and \
                     repo_status report it"
                ),
                None,
            )
        })
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateBranchArgs {
    /// The new branch name.
    name: String,
    /// Check out the new branch after creating it. Defaults to false (create only).
    #[serde(default)]
    checkout: bool,
    /// Optional start point (a branch, tag, or commit) to create the branch from.
    /// Defaults to the current HEAD.
    #[serde(default)]
    from: Option<String>,
    /// Create the branch with no upstream (git --no-track). Recommended when
    /// `from` is a remote-tracking ref (e.g. origin/epic/x) and this branch is a
    /// NEW line of work: without it the branch tracks that ref, and a later push of
    /// this branch is refused while the two names differ (set_upstream: true then
    /// publishes it under its own name). Defaults to false (git's normal tracking
    /// behavior).
    // The struct has no `rename_all`, so the wire name is spelled explicitly to
    // match the documented `noTrack` flag (and the Tauri UI's camelCase key).
    #[serde(default, rename = "noTrack")]
    no_track: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct BranchNameArgs {
    /// The branch name.
    name: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DeleteBranchArgs {
    /// The branch name.
    name: String,
    /// Optional: delete only while the branch still points at this full commit id;
    /// otherwise nothing is deleted. Omit to delete wherever the branch points.
    #[serde(default, rename = "expectedTip", alias = "expected_tip")]
    expected_tip: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct RenameBranchArgs {
    /// The current branch name.
    from: String,
    /// The new branch name.
    to: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PushArgs {
    /// Publish under the branch's own name and track that (`-u`): the current branch
    /// goes to origin; a named branch to `remote`, else its live upstream's remote,
    /// else origin, but one that tracks another repository's address is refused without
    /// `remote` or a configured push remote. Use it for a first push, or to retrack a
    /// branch whose upstream has a different name. Defaults to false.
    #[serde(default)]
    set_upstream: bool,
    /// Local branch to push instead of the current one (pushed by name — no
    /// checkout, no working-tree changes; an untracked branch is published with
    /// `-u`, to `remote` or else origin; one that tracks another repository's address is
    /// refused without `remote` or a configured push remote). Defaults to the current branch.
    branch: Option<String>,
    /// Remote to push to; defaults to the branch's own upstream remote (origin when
    /// it has none, or its upstream is gone). Requires branch.
    // Single word, so camelCase == snake_case — no rename attr needed.
    #[serde(default)]
    remote: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PullArgs {
    /// Reconcile a diverged branch: "merge" (a merge commit) or "rebase" (replay on
    /// top). Anything else (including omitted) stays the safe fast-forward-only pull.
    #[serde(default)]
    mode: Option<String>,
    /// Answer to the rebase guard's keep-or-drop question: "keep" or "drop".
    /// Only acted on when a rebase-mode pull's fork-point guard fires — but it is
    /// always validated, and "drop" always requires --allow-destructive, even on a
    /// pull the guard never reaches. Omit it on the first call: the guard's report
    /// names the commits at stake and spells out the re-call. Must travel with
    /// `expectedDropShas`.
    #[serde(default)]
    decision: Option<String>,
    /// The commits the answer is answering about — the 7-character shas the guard's
    /// report printed (full shas are accepted too). Required whenever `decision` is
    /// set, and checked against the guard's fresh verdict before anything runs: an
    /// upstream that rewrote again in between yields a different set, and the answer
    /// is refused with the new report rather than applied to commits nobody saw.
    // The struct has no `rename_all`, so the wire name is spelled explicitly to match
    // the documented `expectedDropShas` field (as `noTrack` is on CreateBranchArgs).
    #[serde(default, rename = "expectedDropShas")]
    expected_drop_shas: Option<Vec<String>>,
}

/// The only two answers the guard's report offers. Checked at the tool boundary so a
/// misspelled one is refused rather than silently ignored on the (far more common)
/// pull where the guard never fires. Pure string logic, like the session-branch guard.
fn ensure_pull_decision(decision: &str) -> Result<(), McpError> {
    if decision != "keep" && decision != "drop" {
        return Err(McpError::invalid_params(
            format!(
                "unknown pull decision {decision:?}; the rebase guard takes \"keep\" or \"drop\""
            ),
            None,
        ));
    }
    Ok(())
}

/// The echoed shas an answered pull must carry, or an error naming the re-call. An
/// empty list counts as missing: the guard only ever fires with commits to name, so
/// no report can produce one, and the recipe is the more useful thing to say back.
fn ensure_expected_drop_shas(shas: Option<Vec<String>>) -> Result<Vec<String>, McpError> {
    let shas = shas.filter(|s| !s.is_empty()).ok_or_else(|| {
        McpError::invalid_params(
            "an answered pull must name the commits it is answering about: pass \
             expectedDropShas, the sha list from the report you are answering — e.g. pull \
             {\"mode\": \"rebase\", \"decision\": \"keep\", \"expectedDropShas\": [\"1111111\"]}.",
            None,
        )
    })?;
    for sha in &shas {
        // Non-hex is refused here rather than left to the comparison, where it could
        // only ever miss — and a miss reports that the UPSTREAM moved, blaming the
        // wrong thing for what is a malformed argument.
        if !(4..=64).contains(&sha.len()) || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(McpError::invalid_params(
                format!(
                    "expectedDropShas entry {sha:?} is not a commit sha (4 to 64 hex characters)"
                ),
                None,
            ));
        }
    }
    Ok(shas)
}

/// Whether the caller's echoed shas still describe the set this guard run found.
///
/// Prefix matching, because the report prints 7 characters. Each prefix must land on
/// its OWN fresh commit and on only one of them: a set that grew, shrank, or was
/// replaced can then never pass by matching a survivor twice, which is the whole
/// point — the answer authorized THAT list, not this one.
fn echo_matches(expected: &[String], fresh: &[DroppedCommit]) -> bool {
    if expected.len() != fresh.len() {
        return false;
    }
    let mut claimed = vec![false; fresh.len()];
    for prefix in expected {
        let prefix = prefix.to_ascii_lowercase();
        let mut hits = fresh
            .iter()
            .enumerate()
            .filter(|(_, c)| c.sha.to_ascii_lowercase().starts_with(&prefix));
        let Some((idx, _)) = hits.next() else {
            return false;
        };
        if hits.next().is_some() || claimed[idx] {
            return false;
        }
        claimed[idx] = true;
    }
    true
}

/// The commit's sha as the report prints it. The full one stays a `get` away in case
/// a sha is somehow shorter than 7 characters.
fn short_sha(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

/// The re-call the guard's report ends on, carrying the shas to echo back. A literal
/// argument object rather than prose: the caller is an agent, the second call has to
/// name `mode` again or it drops back to a fast-forward-only pull that never reaches
/// the guard, and the echo is what ties the answer to this exact list.
fn pull_decision_recipe(shorts: &[&str]) -> String {
    let echo = shorts
        .iter()
        .map(|s| format!("\"{s}\""))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "Call pull again with your answer, echoing those shas:\n  \
         pull {{\"mode\": \"rebase\", \"decision\": \"keep\", \"expectedDropShas\": [{echo}]}}\n  \
         pull {{\"mode\": \"rebase\", \"decision\": \"drop\", \"expectedDropShas\": [{echo}]}}    \
         (drop also requires --allow-destructive)"
    )
}

/// The guard's refusal as tool text: the commits at stake, what each answer does to
/// them, and the exact re-call. A SUCCESS result rather than an MCP error — the
/// question IS this call's output, and an error reads as a pull that failed.
fn would_drop_report(drop: &WouldDrop) -> String {
    let message = &drop.message;
    let upstream = &drop.upstream;
    let shorts = drop
        .commits
        .iter()
        .map(|c| short_sha(&c.sha))
        .collect::<Vec<_>>();
    let commits = drop
        .commits
        .iter()
        .zip(&shorts)
        .map(|(c, short)| format!("  {short} {} — {}", c.subject, c.author))
        .collect::<Vec<_>>()
        .join("\n");
    let recipe = pull_decision_recipe(&shorts);
    format!(
        "{message}\n\n{commits}\n\n\
         Your branch and working tree are untouched — only the fetch this check needed has \
         run.\n\n\
         keep: the commits are replayed on top of {upstream}'s new tip, so the branch keeps \
         them (an ordinary rebase).\n\
         drop: the commits leave the branch, replaced by the rewrite {upstream} already \
         published.\n\n\
         {recipe}"
    )
}

/// The refusal when the echoed shas no longer describe what the guard just found.
/// Leads with why the answer went unused, then hands over the current report — an
/// agent that re-reads the list and re-echoes is exactly the loop this wants.
fn stale_echo_report(drop: &WouldDrop) -> String {
    format!(
        "The at-risk commits changed since the report you answered, so your answer was not \
         applied.\n\n{}",
        would_drop_report(drop)
    )
}

/// The decided pull's success text, naming what the answer did to the commits.
fn decided_pull_text(decision: &str, drop: &WouldDrop) -> String {
    let count = drop.commits.len();
    let noun = if count == 1 { "commit" } else { "commits" };
    let upstream = &drop.upstream;
    if decision == "keep" {
        format!(
            "pulled with rebase; kept {count} {noun} {upstream} no longer contains (replayed on \
             top of its new tip)"
        )
    } else {
        format!(
            "pulled with rebase; dropped {count} {noun} {upstream} replaced (recorded in \
             Operation history)"
        )
    }
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct StashPushArgs {
    /// Optional repo-relative paths to stash. When omitted/empty, stashes ALL changes
    /// (including untracked). With `paths`, only those files are stashed; every other
    /// file's staged and unstaged changes are left exactly as they were. Files and
    /// directories are matched exactly; set `literal: false` to pass a pathspec/glob.
    /// Both resolve from the repository root, as `repo_status` lists them, even
    /// when the server was started in a subfolder.
    #[serde(default)]
    paths: Vec<String>,
    /// Whether each entry names one exact file or directory (the default). Set
    /// false only to pass a git pathspec or glob such as `*.log`.
    #[serde(default = "default_true")]
    literal: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct StashApplyArgs {
    /// Which stash to apply, by index (0 = most recent; see list_stashes). Defaults to 0.
    #[serde(default)]
    index: u32,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct StashShaArgs {
    /// The stash's commit sha, exactly as `list_stashes` returns it (`sha`).
    sha: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct MergeBranchArgs {
    /// The branch to merge INTO the current branch.
    branch: String,
    /// Squash the merged changes into the index (no merge commit; you commit them
    /// yourself). Defaults to false.
    #[serde(default)]
    squash: bool,
    /// Force a merge commit even when a fast-forward is possible (`--no-ff`). Ignored
    /// when `squash` is set. Defaults to false.
    #[serde(default)]
    no_ff: bool,
    /// Conflict auto-resolution: "ours" or "theirs" (via `-X`); anything else (default)
    /// applies no strategy and lets real conflicts surface.
    #[serde(default)]
    strategy: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct RebaseBranchArgs {
    /// The branch to rebase the current branch ONTO.
    onto: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ShaArgs {
    /// A commit SHA (hex).
    sha: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct MainlineShaArgs {
    /// A commit SHA (hex).
    sha: String,
    /// For a MERGE commit only: which parent counts as the mainline, 1-based, passed
    /// to git as `-m <n>`. Parent 1 (the branch the merge was made on) is the usual
    /// choice. Omit it for an ordinary commit.
    #[serde(default)]
    mainline: Option<u32>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateTagArgs {
    /// The tag name.
    name: String,
    /// The commit (SHA) to tag. Required (this creates a lightweight tag at that commit).
    at: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct TagNameArgs {
    /// The tag name.
    name: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PreviewMergeArgs {
    /// The branch whose merge INTO the current branch to predict.
    branch: String,
    /// Conflict strategy to model: "ours"/"theirs" (via `-X`), else none. Defaults to none.
    #[serde(default)]
    strategy: Option<String>,
}

// ---- discard params -------------------------------------------------------

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DiscardPathArg {
    /// Repo-relative path to discard.
    path: String,
    /// Whether this path is a new (untracked) file. The server checks every path's flag
    /// against git status and refuses the whole request on any mismatch. Matching flagged
    /// paths go to the OS recycle bin, or are deleted outright when Windows reserves the
    /// name (such as nul or com3); matching unflagged paths are restored from the index.
    /// Defaults to false.
    #[serde(default)]
    untracked: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DiscardChangesArgs {
    /// The files to discard working-tree changes for.
    paths: Vec<DiscardPathArg>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DeleteRemoteBranchArgs {
    /// The remote to delete the branch on (e.g. "origin").
    #[serde(default = "default_origin")]
    remote: String,
    /// The branch name to delete on the remote.
    name: String,
}

fn default_origin() -> String {
    "origin".to_string()
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DeleteTagArgs {
    /// The tag name to delete.
    name: String,
    /// Also delete it on origin. Defaults to false (local only).
    #[serde(default)]
    remote: bool,
}

#[tool_router(router = write_git_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    // ---- RECOVERABLE (ensure_git_write) ----------------------------------

    #[tool(
        description = "Stage files (git add) in the bound repository. Repo-relative paths and \
                       directories match exactly; set literal=false to pass a pathspec or glob. \
                       Paths and literal=false patterns resolve from the repository root, as \
                       repo_status lists them, even when the server was started in a subfolder. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn stage_files(
        &self,
        Parameters(args): Parameters<StagePathsArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        for p in &args.paths {
            ensure_not_flag(p, "path")?;
        }
        let top = self.toplevel().await.map_err(app_err)?.to_string();
        let paths = literal_pathspecs(args.paths, args.literal);
        crate::git::stage::git_stage_core(&self.state, top, paths)
            .await
            .map_err(app_err)?;
        ok_text("staged")
    }

    #[tool(
        description = "Unstage files (restore from the index; drop from the index in an empty \
                       repo) in the bound repository. Repo-relative paths and directories match \
                       exactly; set literal=false to pass a pathspec or glob. \
                       Paths and literal=false patterns resolve from the repository root, as \
                       repo_status lists them, even when the server was started in a subfolder. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn unstage_files(
        &self,
        Parameters(args): Parameters<StagePathsArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        for p in &args.paths {
            ensure_not_flag(p, "path")?;
        }
        let top = self.toplevel().await.map_err(app_err)?.to_string();
        let paths = literal_pathspecs(args.paths, args.literal);
        crate::git::stage::git_unstage_core(&self.state, top, paths)
            .await
            .map_err(app_err)?;
        ok_text("unstaged")
    }

    #[tool(
        description = "Create a commit from the staged changes in the bound repository. With \
                       `amend`, rewrites the previous commit instead; an optional `expectedHead` \
                       (a full commit id) then makes the amend run only while HEAD is still that \
                       commit. It pins the commit id only, not which branch HEAD is on. Returns \
                       JSON with the new commit `hash` and `raced`, which is null unless another \
                       git process seems to have moved HEAD between that check and the amend. \
                       Such an amend still lands, and `raced.rewrote` names the commit it \
                       replaced instead (null when the reflog can't tell). The report is \
                       best-effort: part of it reads HEAD's reflog, which a commit hook that \
                       itself commits can mislead. `hash` is the branch's (or HEAD's) tip once the \
                       hooks have run, and `unconfirmed` is true when a new commit couldn't be \
                       found in that tip's history, for example because a hook amended it. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn commit(
        &self,
        Parameters(args): Parameters<CommitArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        // The core consults the pin only for an amend, so only an amend validates it.
        let expected_head = if args.amend {
            full_commit_id("expectedHead", args.expected_head)?
        } else {
            None
        };
        // A session that predates canonicalization journaled its paused picks under the
        // RAW `--repo` spelling, which `git_commit_core_expecting`'s close — keyed on the canonical
        // path — cannot reach. Mirror that close's gate here for the second spelling,
        // reading the marker BEFORE the commit clears it. Skipped when the two already
        // resolve to one journal key, which is what keeps this from closing a second
        // paused record under the same key.
        let legacy_repo = self
            .raw_repo
            .clone()
            .filter(|raw| !crate::oplog::same_repo(raw, &self.repo));
        let was_picking =
            legacy_repo.is_some() && crate::git::ops::cherry_pick_marker_present(&self.repo);
        let result = crate::git::commit::git_commit_core_expecting(
            &self.state,
            self.repo.clone(),
            args.message,
            args.body,
            args.amend,
            expected_head,
            crate::git::commit::ExpectedRef::Any,
            crate::git::commit::CommitFlags::default(),
        )
        .await
        .map_err(app_err)?;
        if was_picking && !crate::git::ops::cherry_pick_marker_present(&self.repo) {
            if let Some(raw) = legacy_repo {
                crate::oplog::close_paused_pick(&raw, crate::oplog::PausedOutcome::Continued).await;
            }
        }
        json_result(&result)
    }

    #[tool(
        description = "Undo the most recent commit, keeping its changes staged (a SOFT reset — no \
                       work is lost, the changes return to the index). A root commit has no parent, \
                       so its branch ref is removed instead; with HEAD detached there, or at a \
                       shallow clone's boundary commit, it refuses: there is nothing to undo \
                       onto. It also refuses while a merge, cherry-pick or revert is in \
                       progress or conflicts are unresolved. Also refuses, undoing nothing, \
                       when the repository's state can't be read. An optional `expectedHead` (a full \
                       commit id) makes the undo run only while the latest commit is still that \
                       id; it pins the commit id only, not which branch HEAD is on. Requires \
                       --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn undo_last_commit(
        &self,
        Parameters(args): Parameters<UndoLastCommitArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        let expected_head = full_commit_id("expectedHead", args.expected_head)?;
        let _promote = self.promote_gate().await?;
        crate::git::commit::git_undo_commit_core(
            &self.state,
            self.repo.clone(),
            expected_head,
            crate::git::commit::ExpectedRef::Any,
        )
        .await
        .map_err(app_err)?;
        ok_text("last commit undone (changes kept staged)")
    }

    #[tool(
        description = "Create a branch in the bound repository, optionally checking it out and/or \
                       starting from a given branch/tag/commit (defaults to HEAD), optionally with \
                       no upstream (noTrack — recommended when starting a new branch from a \
                       remote-tracking ref). Refuses to create a GitDesktop agent-session branch \
                       (gd/session/*, in any letter case). Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_branch(
        &self,
        Parameters(args): Parameters<CreateBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.name, "branch name")?;
        ensure_not_session_branch(&args.name)?;
        if let Some(from) = &args.from {
            ensure_not_flag(from, "start point")?;
        }
        // Only the checkout arm moves HEAD; a plain create touches no branch a promote
        // is using.
        let _promote = if args.checkout {
            self.promote_gate().await?
        } else {
            None
        };
        crate::git::branches::git_create_branch_core(
            &self.state,
            self.repo.clone(),
            args.name.clone(),
            args.checkout,
            args.from,
            args.no_track,
        )
        .await
        .map_err(app_err)?;
        ok_text(format!("branch created: {}", args.name))
    }

    #[tool(
        description = "Check out (switch to) an existing local branch in the bound repository. \
                       Refuses GitDesktop agent-session branches (gd/session/*, in any letter case). \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn checkout_branch(
        &self,
        Parameters(args): Parameters<BranchNameArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.name, "branch name")?;
        ensure_not_session_branch(&args.name)?;
        let _promote = self.promote_gate().await?;
        crate::git::branches::git_checkout_branch_core(
            &self.state,
            self.repo.clone(),
            args.name.clone(),
        )
        .await
        .map_err(app_err)?;
        ok_text(format!("switched to {}", args.name))
    }

    #[tool(
        description = "Rename a branch in the bound repository. Refuses to rename a GitDesktop \
                       agent-session branch (gd/session/*, in any letter case), or to rename INTO \
                       that namespace. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn rename_branch(
        &self,
        Parameters(args): Parameters<RenameBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.from, "branch name")?;
        ensure_not_flag(&args.to, "branch name")?;
        ensure_not_session_branch(&args.from)?;
        ensure_not_session_branch(&args.to)?;
        let _promote = self.promote_gate().await?;
        let outcome = crate::git::branches::git_rename_branch_core(
            &self.state,
            self.repo.clone(),
            args.from.clone(),
            args.to.clone(),
        )
        .await
        .map_err(app_err)?;
        ok_text(match outcome.warning {
            Some(w) => format!("renamed {} -> {}\nwarning: {}", args.from, args.to, w),
            None => format!("renamed {} -> {}", args.from, args.to),
        })
    }

    #[tool(
        description = "Push the current branch (default) or a named local `branch` in the bound \
                       repository — pushing a named branch never switches to it or touches the \
                       working tree; an untracked branch is published with `-u`. A named branch \
                       targets its own upstream remote (origin when it has none or its upstream \
                       is gone) unless `remote` overrides it. A named branch whose live upstream \
                       on that remote has a different name is refused; \
                       set_upstream: true publishes it under its own \
                       name instead. Uses git's native credential flow. Never force-pushes — use \
                       force_push (destructive) for that. Refuses a GitDesktop agent-session branch \
                       (gd/session/*, in any letter case) or a branch marked Keep local in \
                       GitDesktop, whether named in `branch` or checked out when `branch` is \
                       omitted, and refuses when the checked-out branch can't be read. Refuses to \
                       push a branch into the local branch it tracks (upstream remote `.`), and \
                       refuses a push that resolves to a gd/session/* branch on the remote or \
                       goes to a remote configured as a mirror. Refuses to publish to origin a \
                       branch that tracks another repository's address, such as a fork's pull \
                       request branch, unless `remote` says where it goes or a push remote is \
                       configured. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn push(
        &self,
        Parameters(args): Parameters<PushArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        if let Some(b) = &args.branch {
            ensure_not_flag(b, "branch name")?;
        }
        if let Some(r) = &args.remote {
            ensure_not_flag(r, "remote")?;
        }
        match &args.branch {
            Some(b) => ensure_not_publishing_branch(&self.repo, b).await?,
            None => ensure_head_not_publishing_branch(&self.repo).await?,
        }
        ensure_not_publishing_anothers_branch(&self.repo, &args).await?;
        if let Err(e) = crate::git::remote::git_push_same_name_core(
            &self.state,
            self.repo.clone(),
            args.set_upstream,
            args.branch.clone(),
            args.remote.clone(),
        )
        .await
        {
            return Err(push_refusal_err(
                with_mcp_remedy(&self.repo, e, args.remote.as_deref(), push_remedy).await,
            ));
        }
        ok_text("pushed")
    }

    #[tool(
        description = "Pull from the current branch's upstream in the bound repository. `mode` \
                       reconciles a diverged branch: \"merge\" or \"rebase\"; omitted stays \
                       fast-forward-only (the safe default). A rebase-mode pull is guarded: when \
                       the upstream's history was rewritten past commits still on your branch \
                       (git's fork-point rule would replay those away with no conflict and no \
                       warning), the pull stops after fetching, without touching your branch or \
                       working tree, and returns them, plus the re-call that keeps or drops \
                       them. That re-call passes `decision` together with `expectedDropShas` \
                       (the sha list from the report you are answering), and is refused with a \
                       fresh report if the at-risk set changed in between; \"drop\" additionally \
                       requires --allow-destructive. Conflicts surface in the normal conflict \
                       state. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn pull(
        &self,
        Parameters(args): Parameters<PullArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        // The answer and the shas it answers about are validated as ONE thing, so no
        // later step has to hold "the echo is present because the decision was".
        let answer = match args.decision {
            Some(decision) => {
                ensure_pull_decision(&decision)?;
                // A decided drop rewrites commits off the branch, so the ladder is
                // checked here — before the pull runs — rather than after the guard
                // has already fetched on a call that can't be allowed to finish.
                if decision == "drop" {
                    self.ensure_destructive()?;
                }
                Some((
                    decision,
                    ensure_expected_drop_shas(args.expected_drop_shas)?,
                ))
            }
            None => None,
        };
        let _promote = self.promote_gate().await?;
        let mode = args.mode.unwrap_or_default();
        // Only a rebase-mode pull runs the guard at all, so only it can report that
        // the guard found nothing — the other modes never asked.
        let rebasing = mode == "rebase";
        let drop =
            match crate::git::remote::git_pull_core(&self.state, self.repo.clone(), mode).await {
                Ok(()) => return ok_text(match (&answer, rebasing) {
                    (None, _) => "pulled",
                    (Some(_), true) => {
                        "pulled — no decision was needed (the rebase guard found nothing at risk)"
                    }
                    (Some(_), false) => {
                        "pulled — this wasn't a rebase-mode pull, so the guard never ran and your \
                         answer was not used."
                    }
                }),
                Err(AppError::PullRebaseWouldDrop(drop)) => drop,
                Err(other) => return Err(app_err(other)),
            };
        let Some((decision, echoed)) = answer else {
            return ok_text(would_drop_report(&drop));
        };
        // The guard re-probed just now, so the answer is checked against THIS run's
        // verdict: an upstream that rewrote again since the report produces a
        // different set, and acting would spend consent given for other commits.
        if !echo_matches(&echoed, &drop.commits) {
            return ok_text(stale_echo_report(&drop));
        }
        // Every SHA comes from THIS guard run: re-resolving HEAD or the upstream
        // here would decide about a state the caller was never shown. Keep rebases from
        // the new tip, as the app's Keep does, so git skips a commit the upstream holds.
        crate::git::pull_guard::git_pull_rebase_decided_core(
            &self.state,
            self.repo.clone(),
            drop.branch.clone(),
            decision.clone(),
            drop.new_tip.clone(),
            drop.new_tip.clone(),
            drop.fork_point.clone(),
            drop.branch_tip.clone(),
        )
        .await
        .map_err(app_err)?;
        ok_text(decided_pull_text(&decision, &drop))
    }

    #[tool(
        description = "Fetch the bound repository's default remote, pruning stale \
                       remote-tracking branches and retaining local tags unless the \
                       remote explicitly fetches refs/tags/*. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn fetch(&self) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        crate::git::remote::git_fetch_core(&self.state, self.repo.clone())
            .await
            .map_err(app_err)?;
        ok_text("fetched")
    }

    #[tool(
        description = "Stash changes in the bound repository. With no `paths`, stashes ALL changes \
                       (including untracked). With `paths`, stashes only those files, leaving every \
                       other file's staged and unstaged changes exactly as they were; paths and \
                       directories match exactly, set literal=false to pass a pathspec or glob. \
                       Refused while conflicts are unresolved, or while a merge, rebase, \
                       cherry-pick or revert is in progress (finish or abort it first — \
                       retrying won't help). Paths and literal=false patterns resolve from the \
                       repository root, as repo_status lists them, even when the server was \
                       started in a subfolder. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn stash_push(
        &self,
        Parameters(args): Parameters<StashPushArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        for p in &args.paths {
            ensure_not_flag(p, "path")?;
        }
        let _promote = self.promote_gate().await?;
        let top = self.toplevel().await.map_err(app_err)?.to_string();
        if args.paths.is_empty() {
            crate::git::ops::git_stash_all_core(&self.state, top)
                .await
                .map_err(app_err)?;
            ok_text("stashed all changes")
        } else {
            let paths = literal_pathspecs(args.paths, args.literal);
            let stashed = crate::git::ops::git_stash_paths_core(&self.state, top, paths)
                .await
                .map_err(app_err)?;
            if stashed {
                ok_text("stashed selected paths")
            } else {
                ok_text("no changes matched the given paths — nothing was stashed")
            }
        }
    }

    #[tool(
        description = "Pop the most recent stash (apply it and drop it) in the bound repository. A \
                       conflict surfaces through the normal error path. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn stash_pop(&self) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        let _promote = self.promote_gate().await?;
        let top = self.toplevel().await.map_err(app_err)?.to_string();
        crate::git::ops::git_stash_pop_core(&self.state, top)
            .await
            .map_err(app_err)?;
        ok_text("stash popped")
    }

    #[tool(
        description = "Apply a stash by index (0 = most recent; see list_stashes) WITHOUT dropping \
                       it, in the bound repository. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn stash_apply(
        &self,
        Parameters(args): Parameters<StashApplyArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        let _promote = self.promote_gate().await?;
        let top = self.toplevel().await.map_err(app_err)?.to_string();
        crate::git::ops::git_stash_apply_core(&self.state, top, args.index, false)
            .await
            .map_err(app_err)?;
        ok_text(format!("stash@{{{}}} applied", args.index))
    }

    #[tool(
        description = "Merge a branch INTO the current branch in the bound repository. `squash` \
                       leaves the combined changes staged (no merge commit); `no_ff` forces a \
                       merge commit; `strategy` (\"ours\"/\"theirs\") auto-resolves conflicting \
                       hunks. Real conflicts leave the merge in progress; it can't be aborted \
                       through these tools, so ask the user to abort it in GitDesktop. With \
                       `squash` they leave conflicted files but no merge in progress. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn merge_branch(
        &self,
        Parameters(args): Parameters<MergeBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.branch, "branch")?;
        let _promote = self.promote_gate().await?;
        crate::git::ops::git_merge_core(
            &self.state,
            self.repo.clone(),
            args.branch.clone(),
            args.squash,
            args.no_ff,
            args.strategy.unwrap_or_default(),
        )
        .await
        .map_err(app_err)?;
        ok_text(format!("merged {}", args.branch))
    }

    #[tool(
        description = "Rebase the current branch ONTO another branch in the bound repository. \
                       Conflicts leave the rebase in progress (continue or abort via the app). \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn rebase_branch(
        &self,
        Parameters(args): Parameters<RebaseBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.onto, "branch")?;
        let _promote = self.promote_gate().await?;
        crate::git::ops::git_rebase_core(&self.state, self.repo.clone(), args.onto.clone(), None)
            .await
            .map_err(app_err)?;
        ok_text(format!("rebased onto {}", args.onto))
    }

    #[tool(
        description = "Revert a commit by SHA in the bound repository — creates a new commit that \
                       undoes it (history is preserved, nothing is lost). A merge commit needs \
                       `mainline`: the 1-based parent whose side is kept (git's `-m`; 1 is the \
                       usual choice). Without it git refuses a merge. A conflict leaves the \
                       revert in progress; it can't be aborted through these tools, so ask the \
                       user to abort it in GitDesktop. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn revert_commit(
        &self,
        Parameters(args): Parameters<MainlineShaArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.sha, "sha")?;
        let _promote = self.promote_gate().await?;
        crate::git::ops::git_revert_core(
            &self.state,
            self.repo.clone(),
            args.sha.clone(),
            args.mainline,
        )
        .await
        .map_err(app_err)?;
        ok_text(format!("reverted {}", args.sha))
    }

    #[tool(
        description = "Cherry-pick a commit by SHA onto the current branch in the bound \
                       repository. Returns whether a commit was created (a pick that is already \
                       present is skipped and returns false; a skip that itself fails returns \
                       an error). A merge commit needs `mainline`: \
                       the 1-based parent its changes are taken relative to (git's `-m`; 1 is \
                       the usual choice). Without it git refuses a merge. A conflict leaves the \
                       cherry-pick in progress; it can't be aborted through these tools, so ask \
                       the user to abort it in GitDesktop. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn cherry_pick(
        &self,
        Parameters(args): Parameters<MainlineShaArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.sha, "sha")?;
        let _promote = self.promote_gate().await?;
        let created = crate::git::ops::git_cherry_pick_core(
            &self.state,
            self.repo.clone(),
            args.sha.clone(),
            args.mainline,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "sha": args.sha, "committed": created }))
    }

    #[tool(
        description = "Create a lightweight tag at a commit (`at`, a SHA) in the bound repository. \
                       Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_tag(
        &self,
        Parameters(args): Parameters<CreateTagArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.name, "tag name")?;
        ensure_not_flag(&args.at, "commit")?;
        crate::git::ops::git_tag_core(&self.state, self.repo.clone(), args.name.clone(), args.at)
            .await
            .map_err(app_err)?;
        ok_text(format!("tag created: {}", args.name))
    }

    #[tool(
        description = "Push a tag to origin in the bound repository. Refuses when origin is \
                       configured as a mirror. Requires --allow-git-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn push_tag(
        &self,
        Parameters(args): Parameters<TagNameArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_git_write()?;
        ensure_not_flag(&args.name, "tag name")?;
        crate::git::ops::git_push_tag_core(&self.state, self.repo.clone(), args.name.clone())
            .await
            .map_err(push_refusal_err)?;
        ok_text(format!("tag pushed: {}", args.name))
    }

    // ---- UNGATED READS (git-ops domain; no gate, no write annotations) ---

    #[tool(
        description = "List the stash entries in the bound repository (index, sha, message, \
                       date), most recent first. The index is what stash_apply addresses \
                       (stash_pop takes none and pops the most recent); it shifts as stashes \
                       are pushed and dropped. The sha is the stash's stable identity and what \
                       drop_stash takes."
    )]
    async fn list_stashes(&self) -> Result<CallToolResult, McpError> {
        let stashes = crate::git::ops::git_stash_list(self.repo.clone())
            .await
            .map_err(app_err)?;
        json_result(&stashes)
    }

    #[tool(
        description = "Predict the outcome of merging `branch` INTO the current branch WITHOUT \
                       touching the working tree or index — an in-memory merge. Returns a status \
                       (\"up-to-date\", \"fast-forward\", \"clean\", \"conflict\", or \"unknown\") \
                       and, for a conflict, the conflicting file paths. `strategy` \
                       (\"ours\"/\"theirs\") models the auto-resolution the real merge would apply; \
                       structural conflicts still show as conflicts."
    )]
    async fn preview_merge(
        &self,
        Parameters(args): Parameters<PreviewMergeArgs>,
    ) -> Result<CallToolResult, McpError> {
        ensure_not_flag(&args.branch, "branch")?;
        let preview = crate::git::ops::git_merge_preview(
            self.repo.clone(),
            args.branch,
            args.strategy.unwrap_or_default(),
        )
        .await
        .map_err(app_err)?;
        json_result(&preview)
    }

    // ---- DESTRUCTIVE (ensure_destructive) --------------------------------

    #[tool(
        description = "Force-delete a local branch in the bound repository. The result names \
                       the full commit id the branch pointed at, and create_branch with `from` \
                       set to that id restores the branch (its upstream and settings are not \
                       restored); commits only that branch held stay until git prunes them. \
                       The result also says when an agent session worked on the branch, which \
                       can't be resumed without it. \
                       Optional expectedTip: delete only while the branch still points at that \
                       full commit id, otherwise nothing is deleted and the error names where \
                       the branch is now. Refuses to delete a GitDesktop agent-session branch \
                       (gd/session/*, in any letter case). Requires --allow-git-write AND \
                       --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn delete_branch(
        &self,
        Parameters(args): Parameters<DeleteBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        use crate::git::branches::DeleteBranchOutcome;
        self.ensure_destructive()?;
        ensure_not_flag(&args.name, "branch name")?;
        ensure_not_session_branch(&args.name)?;
        let expected_tip = full_commit_id("expectedTip", args.expected_tip)?;
        let _promote = self.promote_gate().await?;
        let name = args.name;
        let outcome = crate::git::branches::git_delete_branch_core(
            &self.state,
            self.repo.clone(),
            name.clone(),
            expected_tip,
        )
        .await
        .map_err(app_err)?;
        match outcome {
            DeleteBranchOutcome::Deleted { tip, session, .. } => {
                let session = match session {
                    Some(_) => {
                        ". An agent session worked on this branch, and can't be resumed without it."
                    }
                    None => "",
                };
                ok_text(format!(
                    "branch deleted: {name} (was {tip}) — create_branch with `from` set to that \
                     id restores it{session}"
                ))
            }
            // A caller-supplied precondition failed, the class the session-branch refusal uses.
            DeleteBranchOutcome::TipMoved { expected, actual } => Err(McpError::invalid_params(
                format!(
                    "branch not deleted: {name} is at {actual}, not the expected \
                     {expected} — nothing was deleted"
                ),
                None,
            )),
        }
    }

    #[tool(
        description = "Discard working-tree changes for the given files in the bound repository — \
                       the changes are LOST (tracked files reset to the index; untracked files go \
                       to the OS recycle bin). Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn discard_changes(
        &self,
        Parameters(args): Parameters<DiscardChangesArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        for p in &args.paths {
            ensure_not_flag(&p.path, "path")?;
        }
        let paths = args
            .paths
            .into_iter()
            .map(|p| crate::git::ops::DiscardPath {
                path: p.path,
                untracked: p.untracked,
            })
            .collect();
        crate::git::ops::git_discard_paths_core(&self.state, self.repo.clone(), paths)
            .await
            .map_err(app_err)?;
        ok_text("changes discarded")
    }

    #[tool(
        description = "Discard EVERY uncommitted change in the bound repository — tracked changes \
                       are hard-reset to HEAD and untracked files go to the OS recycle bin. All \
                       uncommitted work is LOST. Refused, with nothing changed, while a merge, \
                       rebase (one paused at an edit included), cherry-pick or revert is in \
                       progress, or while git am is applying patches (finish or abort it first — \
                       retrying won't help). Staging the resolved files and committing them \
                       finishes a merge, or a cherry-pick or revert of one commit (unless the \
                       resolution leaves nothing to commit); anything else is continued or \
                       aborted in GitDesktop or with git in a terminal, for git am in a terminal \
                       only. Also refuses, discarding nothing, when Git's folder can't be \
                       resolved. Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn discard_all_changes(&self) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        crate::git::ops::git_discard_all_core(&self.state, self.repo.clone())
            .await
            .map_err(app_err)?;
        ok_text("all uncommitted changes discarded")
    }

    #[tool(
        description = "Reset the current branch to a commit (SHA) in the bound repository — a MIXED \
                       reset: the branch pointer moves and the changes become unstaged in the \
                       working tree (commits after the target are removed from the branch). \
                       Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn reset_to_commit(
        &self,
        Parameters(args): Parameters<ShaArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        ensure_not_flag(&args.sha, "sha")?;
        let _promote = self.promote_gate().await?;
        crate::git::ops::git_reset_core(&self.state, self.repo.clone(), args.sha.clone(), None)
            .await
            .map_err(app_err)?;
        ok_text(format!("reset to {}", args.sha))
    }

    #[tool(
        description = "Force-push the current branch to its remote in the bound repository, using \
                       --force-with-lease --force-if-includes (refuses to overwrite remote work \
                       that isn't already incorporated into your local branch, even when a \
                       background fetch has updated the remote-tracking ref; on a Git older than \
                       2.30, or a branch with no reflog for the check to read, the push falls back \
                       to the lease alone). Rewrites the remote branch. Refuses when the checked-out \
                       branch is a GitDesktop agent-session branch (gd/session/*, in any letter case) \
                       or a branch marked Keep local in GitDesktop, or can't be read. Refuses to \
                       push the checked-out branch into the local branch it tracks, and refuses \
                       when its push resolves to a gd/session/* branch or would go to a remote \
                       configured as a mirror. Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn force_push(&self) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        ensure_head_not_publishing_branch(&self.repo).await?;
        let guard = match crate::git::remote::git_force_push_head_core(
            &self.state,
            self.repo.clone(),
        )
        .await
        {
            Ok(guard) => guard,
            Err(e) => {
                return Err(push_refusal_err(
                    with_mcp_remedy(&self.repo, e, None, force_push_remedy).await,
                ));
            }
        };
        // The tool's result text names the guarantee the push ACTUALLY ran under —
        // a static "with lease + if-includes" overclaims on either fallback.
        ok_text(match guard {
            PushGuard::LeaseAndIncludes => "force-pushed (with lease + if-includes)",
            PushGuard::LeaseOnlyOldGit => {
                "force-pushed (with lease; this Git predates --force-if-includes)"
            }
            PushGuard::LeaseOnlyNoReflog => {
                "force-pushed (with lease; the branch has no reflog for --force-if-includes to \
                 check)"
            }
        })
    }

    #[tool(
        description = "Delete a branch on a remote (git push <remote> --delete) in the bound \
                       repository. The remote branch is removed. Refuses a GitDesktop \
                       agent-session branch (gd/session/*, in any letter case), and refuses \
                       when the remote is configured as a mirror. \
                       Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn delete_remote_branch(
        &self,
        Parameters(args): Parameters<DeleteRemoteBranchArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        ensure_not_flag(&args.remote, "remote")?;
        ensure_not_flag(&args.name, "branch name")?;
        ensure_not_session_branch(&args.name)?;
        crate::git::branches::git_delete_remote_branch_core(
            &self.state,
            self.repo.clone(),
            args.remote.clone(),
            args.name.clone(),
        )
        .await
        .map_err(push_refusal_err)?;
        ok_text(format!(
            "remote branch deleted: {}/{}",
            args.remote, args.name
        ))
    }

    #[tool(
        description = "Drop the stash with this commit sha (see list_stashes' `sha`) wherever \
                       it sits in the stack, in the bound repository — the stashed changes are \
                       LOST. Refuses, dropping nothing, when no stash has that sha or when the \
                       stash list shifted under the drop. If a racing stash write made the drop \
                       remove a different stash that could not be stored back, the error names \
                       that stash's sha. Requires --allow-git-write AND --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn drop_stash(
        &self,
        Parameters(args): Parameters<StashShaArgs>,
    ) -> Result<CallToolResult, McpError> {
        use crate::git::autostash::StashDropOutcome;
        self.ensure_destructive()?;
        let _promote = self.promote_gate().await?;
        let outcome = crate::git::autostash::git_drop_stash_by_sha_core(
            &self.state,
            self.repo.clone(),
            args.sha.clone(),
            true,
        )
        .await
        .map_err(app_err)?;
        match outcome {
            StashDropOutcome::Dropped => ok_text(format!("stash dropped: {}", args.sha)),
            StashDropOutcome::Gone => Err(McpError::invalid_request(
                format!(
                    "No stash with sha {} exists; it may already be dropped. Run list_stashes \
                     for the current entries.",
                    args.sha
                ),
                None,
            )),
            StashDropOutcome::Moved => Err(McpError::invalid_request(
                "The stash list changed while dropping: nothing was dropped, and slots have \
                 shifted (if the drop took a different stash, it was stored back at \
                 stash@{0}). Re-run list_stashes and retry by sha.",
                None,
            )),
            StashDropOutcome::RestoreFailed { dropped_sha } => Err(McpError::invalid_request(
                format!(
                    "A concurrent stash operation raced this drop: a different stash \
                     ({dropped_sha}) was dropped and could not be restored. Recover it with \
                     `git stash store {dropped_sha}` or under GitDesktop's View stashes → \
                     Recoverable."
                ),
                None,
            )),
        }
    }

    #[tool(
        description = "Delete a tag in the bound repository (local, and with `remote` also on \
                       origin). The tag is removed. With `remote`, refuses when origin is \
                       configured as a mirror. Requires --allow-git-write AND \
                       --allow-destructive.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn delete_tag(
        &self,
        Parameters(args): Parameters<DeleteTagArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_destructive()?;
        ensure_not_flag(&args.name, "tag name")?;
        crate::git::ops::git_delete_tag_core(
            &self.state,
            self.repo.clone(),
            args.name.clone(),
            args.remote,
        )
        .await
        .map_err(push_refusal_err)?;
        ok_text(format!("tag deleted: {}", args.name))
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use rmcp::handler::server::wrapper::Parameters;

    fn delete_args(name: &str) -> DeleteBranchArgs {
        DeleteBranchArgs {
            name: name.into(),
            expected_tip: None,
        }
    }

    fn args_stage() -> StagePathsArgs {
        StagePathsArgs {
            paths: vec!["a.txt".into()],
            literal: true,
        }
    }

    #[test]
    fn literal_pathspecs_literalizes_only_when_asked() {
        let paths = || vec!["src/app/[slug]/page.tsx".to_string(), "*.log".to_string()];
        assert_eq!(
            literal_pathspecs(paths(), true),
            vec![":(literal)src/app/[slug]/page.tsx", ":(literal)*.log"]
        );
        // literal:false is the escape hatch for a caller that means the glob.
        assert_eq!(literal_pathspecs(paths(), false), paths());
    }

    #[test]
    fn pick_push_remote_obeys_precedence_and_retry_validation() {
        let remotes = vec!["parent".into(), "mine".into()];
        for branch in [None, Some("mine"), Some("parent"), Some("gone"), Some("")] {
            for default in [None, Some("mine"), Some("parent"), Some("gone")] {
                let expected = match branch {
                    Some("mine") => Some("mine"),
                    None if default == Some("mine") => Some("mine"),
                    _ => None,
                };
                assert_eq!(
                    pick_push_remote(branch, default, &remotes, "parent"),
                    expected,
                    "pushRemote={branch:?}, pushDefault={default:?}"
                );
            }
        }
        for candidate in ["Mine", "git@host:o/r.git"] {
            assert_eq!(
                pick_push_remote(Some(candidate), None, &remotes, "parent"),
                None
            );
        }
        let remotes = vec![
            "parent".into(),
            "mine".into(),
            "-fork".into(),
            "we ird".into(),
        ];
        for candidate in ["-fork", "we ird"] {
            assert_eq!(
                pick_push_remote(Some(candidate), None, &remotes, "parent"),
                None
            );
            assert_eq!(
                pick_push_remote(None, Some(candidate), &remotes, "parent"),
                None
            );
        }
    }

    #[test]
    fn push_remedies_keep_fallback_and_name_differing_remote() {
        assert_eq!(push_remedy("x", "parent", None), TRACKED_REMEDY);
        assert_eq!(push_remedy("x", "parent", Some("mine")), TRIANGULAR_REMEDY);
        assert!(!push_remedy("x", "parent", Some("mine")).contains("set_upstream"));
        assert_eq!(
            force_push_remedy("x", "parent", None),
            "Force push isn't available while the names differ. Retry with the push tool \
             (branch: \"x\", set_upstream: true) to publish it as parent/x and \
             track that, or push from GitDesktop to choose the destination."
        );
        let force = force_push_remedy("x", "parent", Some("mine"));
        assert_eq!(
            force,
            "Force push isn't available while the names differ. Retry with the push tool \
             (branch: \"x\", remote: \"mine\") to push it to mine/x and leave its upstream as it is, \
             or push from GitDesktop to choose the destination."
        );
        assert!(!force.contains("set_upstream"));
    }

    /// Each tool words its own way out of a name-mismatch refusal; other errors keep
    /// theirs.
    #[tokio::test]
    async fn name_mismatch_refusals_carry_each_tools_own_remedy() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-remedy-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q"]).await;
        let refusal = || AppError::PushUpstreamNameMismatch {
            branch: "feat/y".into(),
            remote: "origin".into(),
            remote_branch: "feat/x".into(),
        };
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        assert_eq!(
            with_mcp_remedy(&missing, refusal(), None, push_remedy)
                .await
                .to_string(),
            "Push blocked — feat/y tracks origin/feat/x, which has a different name. Retry with \
             branch: \"feat/y\" and set_upstream: true to publish it as origin/feat/y and track \
             that, or push from GitDesktop to choose the destination."
        );
        let other = with_mcp_remedy(&missing, AppError::Timeout(5), None, push_remedy).await;
        assert!(matches!(other, AppError::Timeout(5)), "{other:?}");
        if !all_push_keys_unset(
            &repo,
            "name_mismatch_refusals_carry_each_tools_own_remedy",
            &["remote.pushDefault", "branch.feat/y.pushRemote"],
        )
        .await
        {
            return;
        }
        assert_eq!(
            with_mcp_remedy(&repo, refusal(), None, push_remedy)
                .await
                .to_string(),
            "Push blocked — feat/y tracks origin/feat/x, which has a different name. Retry with \
             branch: \"feat/y\" and set_upstream: true to publish it as origin/feat/y and track \
             that, or push from GitDesktop to choose the destination."
        );
        let force = with_mcp_remedy(&repo, refusal(), None, force_push_remedy)
            .await
            .to_string();
        assert_eq!(
            force,
            "Push blocked — feat/y tracks origin/feat/x, which has a different name. Force push \
             isn't available while the names differ. Retry with the push tool (branch: \
             \"feat/y\", set_upstream: true) to publish it as origin/feat/y and track that, or \
             push from GitDesktop to choose the destination."
        );
        assert!(force.contains("set_upstream: true"), "{force}");
        assert!(force.contains("branch: \"feat/y\""), "{force}");
        assert!(force.contains("origin/feat/y"), "{force}");
        assert!(!force.contains("explicit destination"), "{force}");
    }

    /// With ALL flags false, every gated tool must error before doing work. Destructive
    /// tools name --allow-git-write (both flags missing). The two ungated reads
    /// (list_stashes, preview_merge) are deliberately absent. Params are throwaway.
    #[tokio::test]
    async fn all_gated_tools_error_when_no_flags() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, false, false);

        macro_rules! assert_gated {
            ($call:expr, $flag:literal) => {{
                let err = $call.await.expect_err("expected the gate to fire");
                let msg = err.to_string();
                assert!(
                    msg.contains($flag),
                    "gate error should name {}, got: {msg}",
                    $flag
                );
            }};
        }

        assert_gated!(h.stage_files(Parameters(args_stage())), "--allow-git-write");
        assert_gated!(
            h.unstage_files(Parameters(args_stage())),
            "--allow-git-write"
        );
        assert_gated!(
            h.commit(Parameters(CommitArgs {
                message: "m".into(),
                body: None,
                amend: false,
                expected_head: None
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.undo_last_commit(Parameters(UndoLastCommitArgs {
                expected_head: None
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.create_branch(Parameters(CreateBranchArgs {
                name: "b".into(),
                checkout: false,
                from: None,
                no_track: false
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.checkout_branch(Parameters(BranchNameArgs { name: "b".into() })),
            "--allow-git-write"
        );
        assert_gated!(
            h.rename_branch(Parameters(RenameBranchArgs {
                from: "a".into(),
                to: "b".into()
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.push(Parameters(PushArgs {
                set_upstream: false,
                branch: None,
                remote: None
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.pull(Parameters(PullArgs {
                mode: None,
                decision: None,
                expected_drop_shas: None
            })),
            "--allow-git-write"
        );
        // A decided drop is destructive, and with BOTH flags missing the git-write
        // gate is still the first one it meets.
        assert_gated!(
            h.pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: None
            })),
            "--allow-git-write"
        );
        assert_gated!(h.fetch(), "--allow-git-write");
        assert_gated!(
            h.stash_push(Parameters(StashPushArgs {
                paths: vec![],
                literal: true
            })),
            "--allow-git-write"
        );
        assert_gated!(h.stash_pop(), "--allow-git-write");
        assert_gated!(
            h.stash_apply(Parameters(StashApplyArgs { index: 0 })),
            "--allow-git-write"
        );
        assert_gated!(
            h.merge_branch(Parameters(MergeBranchArgs {
                branch: "b".into(),
                squash: false,
                no_ff: false,
                strategy: None
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.rebase_branch(Parameters(RebaseBranchArgs { onto: "b".into() })),
            "--allow-git-write"
        );
        assert_gated!(
            h.revert_commit(Parameters(MainlineShaArgs {
                sha: "abc".into(),
                mainline: None
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.cherry_pick(Parameters(MainlineShaArgs {
                sha: "abc".into(),
                mainline: Some(1)
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.create_tag(Parameters(CreateTagArgs {
                name: "v1".into(),
                at: "abc".into()
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.push_tag(Parameters(TagNameArgs { name: "v1".into() })),
            "--allow-git-write"
        );

        // Destructive tools: with BOTH flags missing, --allow-git-write is the one named.
        assert_gated!(
            h.delete_branch(Parameters(delete_args("b"))),
            "--allow-git-write"
        );
        assert_gated!(
            h.discard_changes(Parameters(DiscardChangesArgs { paths: vec![] })),
            "--allow-git-write"
        );
        assert_gated!(h.discard_all_changes(), "--allow-git-write");
        assert_gated!(
            h.reset_to_commit(Parameters(ShaArgs { sha: "abc".into() })),
            "--allow-git-write"
        );
        assert_gated!(h.force_push(), "--allow-git-write");
        assert_gated!(
            h.delete_remote_branch(Parameters(DeleteRemoteBranchArgs {
                remote: "origin".into(),
                name: "b".into()
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.drop_stash(Parameters(StashShaArgs {
                sha: "a".repeat(40)
            })),
            "--allow-git-write"
        );
        assert_gated!(
            h.delete_tag(Parameters(DeleteTagArgs {
                name: "v1".into(),
                remote: false
            })),
            "--allow-git-write"
        );
    }

    /// git_write=true, destructive=false: EVERY destructive tool must still error,
    /// naming the missing --allow-destructive flag.
    #[tokio::test]
    async fn destructive_tools_error_when_only_git_write() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, true, false);

        macro_rules! assert_destructive_gated {
            ($call:expr) => {{
                let err = $call
                    .await
                    .expect_err("expected the destructive gate to fire");
                let msg = err.to_string();
                assert!(
                    msg.contains("--allow-destructive"),
                    "destructive gate error should name --allow-destructive, got: {msg}"
                );
            }};
        }

        assert_destructive_gated!(h.delete_branch(Parameters(delete_args("b"))));
        assert_destructive_gated!(
            h.discard_changes(Parameters(DiscardChangesArgs { paths: vec![] }))
        );
        assert_destructive_gated!(h.discard_all_changes());
        assert_destructive_gated!(h.reset_to_commit(Parameters(ShaArgs { sha: "abc".into() })));
        assert_destructive_gated!(h.force_push());
        // `pull` is destructive only for a decided DROP, and the gate fires before
        // the pull runs — this handler is bound to a path that isn't a repo at all.
        assert_destructive_gated!(h.pull(Parameters(PullArgs {
            mode: Some("rebase".into()),
            decision: Some("drop".into()),
            expected_drop_shas: None,
        })));
        assert_destructive_gated!(h.delete_remote_branch(Parameters(DeleteRemoteBranchArgs {
            remote: "origin".into(),
            name: "b".into(),
        })));
        assert_destructive_gated!(h.drop_stash(Parameters(StashShaArgs {
            sha: "a".repeat(40)
        })));
        assert_destructive_gated!(h.delete_tag(Parameters(DeleteTagArgs {
            name: "v1".into(),
            remote: false
        })));
    }

    /// destructive=true, git_write=false: the destructive tools must error naming the
    /// missing --allow-git-write (destructive alone grants nothing).
    #[tokio::test]
    async fn destructive_tools_error_when_only_destructive() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, false, true);

        let err = h
            .discard_all_changes()
            .await
            .expect_err("expected the gate to fire");
        let msg = err.to_string();
        assert!(
            msg.contains("--allow-git-write"),
            "gate error should name --allow-git-write, got: {msg}"
        );

        let err = h
            .delete_branch(Parameters(delete_args("b")))
            .await
            .expect_err("expected the gate to fire");
        assert!(err.to_string().contains("--allow-git-write"));
    }

    /// The gd/session/* refusal is pure string logic: session branches are refused,
    /// ordinary branches pass. (No real repo needed.)
    #[test]
    fn session_branch_guard_refuses_reserved_prefix() {
        assert!(ensure_not_session_branch("gd/session/abc123").is_err());
        assert!(ensure_not_session_branch("gd/session/").is_err());
        assert!(ensure_not_session_branch("GD/Session/x").is_err());
        assert!(ensure_not_session_branch("Gd/SESSION/").is_err());
        assert!(ensure_not_session_branch("feature/x").is_ok());
        assert!(ensure_not_session_branch("main").is_ok());
        // A branch that merely CONTAINS the token but doesn't start with it is fine.
        assert!(ensure_not_session_branch("wip/gd/session/x").is_ok());
    }

    /// create_branch (name) and rename_branch (to) must refuse the gd/session/* namespace
    /// so an agent can't create an invisible branch. The guard fires before any repo access.
    #[tokio::test]
    async fn session_branch_guard_refuses_creating_and_renaming_into_namespace() {
        // git_write enabled (4th positional), everything else off.
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, true, false);

        let err = h
            .create_branch(Parameters(CreateBranchArgs {
                name: "gd/session/fake".into(),
                checkout: false,
                from: None,
                no_track: false,
            }))
            .await
            .expect_err("create_branch into gd/session/* must be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "expected the session-branch refusal, got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);

        let err = h
            .rename_branch(Parameters(RenameBranchArgs {
                from: "feature/x".into(),
                to: "gd/session/fake".into(),
            }))
            .await
            .expect_err("rename_branch into gd/session/* must be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "expected the session-branch refusal, got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);
    }

    /// `noTrack` is optional on the wire (#[serde(default)]): absent → false so
    /// existing agents keep git's normal tracking, and an explicit true opts into
    /// --no-track. Guards the default that keeps MCP behavior byte-identical.
    #[test]
    fn create_branch_args_no_track_defaults_false_and_parses_true() {
        let absent: CreateBranchArgs =
            serde_json::from_value(serde_json::json!({ "name": "b" })).unwrap();
        assert!(!absent.no_track);

        let explicit: CreateBranchArgs = serde_json::from_value(
            serde_json::json!({ "name": "b", "from": "origin/epic/x", "noTrack": true }),
        )
        .unwrap();
        assert!(explicit.no_track);
    }

    /// `remote` is optional on the wire (#[serde(default)]): absent → None so a
    /// bare `push {branch}` keeps resolving to the branch's own upstream remote,
    /// and an explicit value parses through. Single word, so no rename attr.
    #[test]
    fn push_args_remote_defaults_none_and_parses_value() {
        let absent: PushArgs = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(absent.remote, None);

        let explicit: PushArgs = serde_json::from_value(
            serde_json::json!({ "branch": "feature", "remote": "upstream" }),
        )
        .unwrap();
        assert_eq!(explicit.remote.as_deref(), Some("upstream"));
    }

    /// `decision` is optional on the wire (#[serde(default)]): absent → None, so an
    /// existing agent's `pull {mode}` keeps behaving exactly as before.
    #[test]
    fn pull_args_decision_defaults_none_and_parses_value() {
        let absent: PullArgs = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(absent.decision, None);
        assert_eq!(absent.expected_drop_shas, None);

        let explicit: PullArgs = serde_json::from_value(serde_json::json!({
            "mode": "rebase",
            "decision": "keep",
            "expectedDropShas": ["1111111", "2222222"],
        }))
        .unwrap();
        assert_eq!(explicit.decision.as_deref(), Some("keep"));
        assert_eq!(
            explicit.expected_drop_shas,
            Some(vec!["1111111".to_string(), "2222222".to_string()]),
            "the wire name is camelCase, as the recipe prints it"
        );
    }

    /// Only the two words the report offers decide anything — a near-miss is refused
    /// rather than ignored, which on a non-firing pull would look like it worked.
    #[test]
    fn pull_decision_guard_takes_only_keep_and_drop() {
        assert!(ensure_pull_decision("keep").is_ok());
        assert!(ensure_pull_decision("drop").is_ok());
        for bad in ["", "Keep", "keep ", "kepe", "vaporize"] {
            let err = ensure_pull_decision(bad).expect_err("a near-miss decides nothing");
            assert!(err.to_string().contains("keep"), "{bad:?} → {err}");
        }
    }

    /// The report an agent acts on: the count and upstream, one line per commit, both
    /// faces of the question, and the exact re-call. Pure string shaping, so it is
    /// pinned here rather than inferred from a fixture's SHAs.
    #[test]
    fn would_drop_report_names_the_commits_and_the_recall() {
        use crate::git::pull_guard::{DroppedCommit, WouldDrop};

        let report = would_drop_report(&WouldDrop {
            message:
                "Pulling with rebase would drop 2 commits that origin/main no longer contains."
                    .into(),
            branch: "main".into(),
            upstream: "origin/main".into(),
            branch_tip: "1111111111111111111111111111111111111111".into(),
            new_tip: "3333333333333333333333333333333333333333".into(),
            merge_base: "4444444444444444444444444444444444444444".into(),
            fork_point: "1111111111111111111111111111111111111111".into(),
            commits: vec![
                DroppedCommit {
                    sha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
                    subject: "V the victim".into(),
                    author: "Ada".into(),
                    author_date: "2026-08-28T23:37:38-04:00".into(),
                },
                DroppedCommit {
                    sha: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
                    subject: "also doomed".into(),
                    author: "Bob".into(),
                    author_date: "2026-08-27T10:00:00+00:00".into(),
                },
            ],
        });

        assert_eq!(
            report,
            "Pulling with rebase would drop 2 commits that origin/main no longer contains.\n\
             \n\
             \x20 1111111 V the victim — Ada\n\
             \x20 2222222 also doomed — Bob\n\
             \n\
             Your branch and working tree are untouched — only the fetch this check needed has run.\n\
             \n\
             keep: the commits are replayed on top of origin/main's new tip, so the branch keeps them (an ordinary rebase).\n\
             drop: the commits leave the branch, replaced by the rewrite origin/main already published.\n\
             \n\
             Call pull again with your answer, echoing those shas:\n\
             \x20 pull {\"mode\": \"rebase\", \"decision\": \"keep\", \"expectedDropShas\": [\"1111111\", \"2222222\"]}\n\
             \x20 pull {\"mode\": \"rebase\", \"decision\": \"drop\", \"expectedDropShas\": [\"1111111\", \"2222222\"]}    (drop also requires --allow-destructive)"
        );
    }

    /// The echo is a bijection onto the fresh set: same count, each prefix landing on
    /// its own commit. The arms below are the ones a real upstream can produce
    /// between a report and its answer, plus the two a hand-written echo can.
    #[test]
    fn echo_matches_only_a_one_to_one_prefix_mapping() {
        let commit = |sha: &str| DroppedCommit {
            sha: sha.into(),
            subject: "s".into(),
            author: "a".into(),
            author_date: "2026-08-28T23:37:38-04:00".into(),
        };
        let fresh = vec![commit("1111111aaaa"), commit("2222222bbbb")];

        assert!(echo_matches(
            &["1111111".to_string(), "2222222".to_string()],
            &fresh
        ));
        // Order is the caller's to choose; the mapping is what matters.
        assert!(echo_matches(
            &["2222222".to_string(), "1111111".to_string()],
            &fresh
        ));
        // Full shas and upper case are both accepted spellings of the same commit.
        assert!(echo_matches(
            &["1111111AAAA".to_string(), "2222222bbbb".to_string()],
            &fresh
        ));

        // The set shrank, or grew, since the report.
        assert!(!echo_matches(&["1111111".to_string()], &fresh));
        assert!(!echo_matches(
            &[
                "1111111".to_string(),
                "2222222".to_string(),
                "3333333".to_string()
            ],
            &fresh
        ));
        // A prefix that names nothing here.
        assert!(!echo_matches(
            &["1111111".to_string(), "9999999".to_string()],
            &fresh
        ));
        // One commit claimed twice can never stand in for two.
        assert!(!echo_matches(
            &["1111111".to_string(), "1111111".to_string()],
            &fresh
        ));

        // Two commits that collide at seven characters: the shared prefix names no
        // ONE of them, so it names none, and only the full shas can answer.
        let twins = vec![commit("1111111aaaa"), commit("1111111bbbb")];
        assert!(!echo_matches(
            &["1111111".to_string(), "1111111bbbb".to_string()],
            &twins
        ));
        assert!(echo_matches(
            &["1111111aaaa".to_string(), "1111111bbbb".to_string()],
            &twins
        ));
    }

    #[test]
    fn echo_matches_sha256_full_id_and_prefix() {
        let sha = "a1B2c3D4".repeat(8);
        let fresh = vec![DroppedCommit {
            sha: sha.clone(),
            subject: "s".into(),
            author: "a".into(),
            author_date: "2026-08-28T23:37:38-04:00".into(),
        }];
        assert!(echo_matches(std::slice::from_ref(&sha), &fresh));
        assert!(echo_matches(&[sha[..7].to_string()], &fresh));
        assert!(!echo_matches(&[format!("{}5", &sha[..63])], &fresh));
    }

    /// The echo is required with an answer and has to look like shas — a malformed
    /// one is refused here rather than reported as an upstream that moved.
    #[test]
    fn expected_drop_shas_are_required_and_hex() {
        for good in [4, 7, 40, 41, 64]
            .map(|len| "a".repeat(len))
            .into_iter()
            .chain(["A".repeat(64)])
        {
            assert_eq!(
                ensure_expected_drop_shas(Some(vec![good.clone()])).unwrap(),
                vec![good]
            );
        }

        for missing in [None, Some(vec![])] {
            let err = ensure_expected_drop_shas(missing)
                .expect_err("an answer without its shas is not an answer");
            assert!(err.to_string().contains("expectedDropShas"), "{err}");
        }
        for bad in [
            "",
            "abc",
            "zzzzzzz",
            "1111111 ",
            &"a".repeat(65),
            &format!("{}z", "a".repeat(63)),
        ] {
            let err = ensure_expected_drop_shas(Some(vec![bad.to_string()]))
                .expect_err("only a sha can name a commit");
            assert!(
                err.message.contains("(4 to 64 hex characters)"),
                "{bad:?} → {err}"
            );
        }
    }

    // --- The rebase guard, end to end through the tool (temp repos, git on PATH). ---

    async fn git(repo: &str, args: &[&str]) -> String {
        crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    async fn subjects(repo: &str) -> Vec<String> {
        git(repo, &["log", "--format=%s"])
            .await
            .lines()
            .map(str::to_string)
            .collect()
    }

    async fn configure(repo: &str) {
        git(repo, &["config", "core.autocrlf", "false"]).await;
        git(repo, &["config", "user.email", "t@t.local"]).await;
        git(repo, &["config", "user.name", "T"]).await;
    }

    #[tokio::test]
    async fn discard_all_changes_is_refused_during_a_merge() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-discard-merge-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_str().unwrap();
        let file = dir.path().join("a.txt");
        git(repo, &["init", "-q", "-b", "main"]).await;
        configure(repo).await;
        std::fs::write(&file, "base\n").unwrap();
        git(repo, &["add", "a.txt"]).await;
        git(repo, &["commit", "-qm", "base"]).await;
        git(repo, &["switch", "-qc", "side"]).await;
        std::fs::write(&file, "side\n").unwrap();
        git(repo, &["commit", "-qam", "side"]).await;
        git(repo, &["switch", "-q", "main"]).await;
        std::fs::write(&file, "main\n").unwrap();
        git(repo, &["commit", "-qam", "main"]).await;
        let hang_guard = crate::git::runner::TEST_GIT_HANG_GUARD;
        crate::git::runner::run_git_raw(Some(repo), &["merge", "side"], hang_guard)
            .await
            .unwrap();
        let merge_head = dir.path().join(".git/MERGE_HEAD");
        let read = || [&merge_head, &file].map(|path| std::fs::read(path).unwrap());
        let before = read();
        let status = git(repo, &["status", "--porcelain"]).await;
        assert_eq!(status, "UU a.txt\n");

        let h = GitDesktopMcp::with_options(repo.to_string(), false, false, true, true);
        let err = h
            .discard_all_changes()
            .await
            .expect_err("a merge in progress must refuse the discard");
        let refusal =
            "Can't discard all changes while a merge is in progress. Finish or abort it first.";
        assert!(err.message.contains(refusal), "{}", err.message);
        assert_eq!(read(), before);
        assert_eq!(git(repo, &["status", "--porcelain"]).await, status);
    }

    #[tokio::test]
    async fn stage_unstage_and_stash_resolve_paths_from_the_repository_root() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-root-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_str().unwrap();
        git(repo, &["init", "-q", "-b", "main"]).await;
        configure(repo).await;
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("a.txt"), "a\n").unwrap();
        std::fs::write(dir.path().join("sub/keep.txt"), "keep\n").unwrap();
        git(repo, &["add", "-A"]).await;
        git(repo, &["commit", "-qm", "seed"]).await;
        std::fs::write(dir.path().join("a.txt"), "changed\n").unwrap();
        let h = GitDesktopMcp::with_options(
            dir.path().join("sub").to_string_lossy().into_owned(),
            false,
            false,
            true,
            false,
        );
        h.stage_files(Parameters(StagePathsArgs {
            paths: vec!["a.txt".into()],
            literal: true,
        }))
        .await
        .unwrap();
        assert_eq!(
            git(repo, &["diff", "--cached", "--name-only"]).await.trim(),
            "a.txt"
        );
        h.unstage_files(Parameters(StagePathsArgs {
            paths: vec!["a.txt".into()],
            literal: true,
        }))
        .await
        .unwrap();
        assert!(git(repo, &["diff", "--cached", "--name-only"])
            .await
            .trim()
            .is_empty());
        let result = h
            .stash_push(Parameters(StashPushArgs {
                paths: vec!["a.txt".into()],
                literal: true,
            }))
            .await
            .unwrap();
        assert_eq!(text_of(&result), "stashed selected paths");
        assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"a\n");
    }

    #[test]
    fn stash_tools_pass_the_toplevel_to_their_cores() {
        let source = include_str!("write_git.rs").replace("\r\n", "\n");
        for name in ["stash_pop", "stash_apply", "stash_push"] {
            let start = source.find(&format!("async fn {name}(")).expect(name);
            let rest = &source[start..];
            let end = rest.find("\n    }\n").expect(name);
            let body = rest[..end]
                .lines()
                .map(|line| line.split("//").next().unwrap())
                .collect::<Vec<_>>()
                .join("\n");
            assert!(body.contains("self.toplevel()"), "{name}");
            assert!(!body.contains("self.repo.clone()"), "{name}");
        }
    }

    /// The one text block a tool result carries.
    fn text_of(result: &CallToolResult) -> String {
        result
            .content
            .first()
            .and_then(ContentBlock::as_text)
            .expect("the tool returns one text block")
            .text
            .clone()
    }

    /// The schema an agent reads names the stash by `sha` alone, never by slot.
    #[test]
    fn drop_stash_schema_takes_a_required_sha_and_no_index() {
        let tool = GitDesktopMcp::write_git_router()
            .list_all()
            .into_iter()
            .find(|t| t.name == "drop_stash")
            .expect("drop_stash is listed");
        let schema = serde_json::Value::Object((*tool.input_schema).clone());
        assert_eq!(schema["required"], serde_json::json!(["sha"]), "{schema}");
        let props = schema["properties"].as_object().expect("properties");
        assert!(props.contains_key("sha"), "{schema}");
        assert!(!props.contains_key("index"), "{schema}");
    }

    /// End to end: list_stashes rows carry the sha, drop_stash drops exactly that
    /// entry from mid-stack, and a sha no longer listed refuses toward list_stashes.
    #[tokio::test]
    async fn drop_stash_drops_by_sha_and_refuses_a_gone_one() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-drop-stash-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        configure(&repo).await;
        std::fs::write(dir.path().join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "base"]).await;
        for body in ["one\n", "two\n", "three\n"] {
            std::fs::write(dir.path().join("a.txt"), body).unwrap();
            git(&repo, &["stash", "push", "-q"]).await;
        }
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);
        let listed: serde_json::Value =
            serde_json::from_str(&text_of(&h.list_stashes().await.unwrap())).unwrap();
        let shas: Vec<String> = listed
            .as_array()
            .expect("an array of stashes")
            .iter()
            .map(|row| row["sha"].as_str().expect("a sha on every row").to_string())
            .collect();
        assert_eq!(shas.len(), 3, "{listed}");
        let middle = shas[1].clone();

        let result = h
            .drop_stash(Parameters(StashShaArgs {
                sha: middle.clone(),
            }))
            .await
            .unwrap();
        assert_eq!(text_of(&result), format!("stash dropped: {middle}"));
        let left: Vec<String> = git(&repo, &["stash", "list", "--format=%H"])
            .await
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(left, vec![shas[0].clone(), shas[2].clone()]);

        let err = h
            .drop_stash(Parameters(StashShaArgs { sha: middle }))
            .await
            .expect_err("a dropped sha refuses");
        assert!(err.message.contains("No stash with sha"), "{}", err.message);
        assert!(err.message.contains("list_stashes"), "{}", err.message);
    }

    /// A repo holding commits A then B; returns their oids.
    async fn two_commit_repo(prefix: &str) -> (tempfile::TempDir, String, String, String) {
        let dir = tempfile::Builder::new()
            .prefix(prefix)
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q"]).await;
        configure(&repo).await;
        let mut oids = Vec::new();
        for name in ["A", "B"] {
            std::fs::write(dir.path().join(format!("{name}.txt")), "x\n").unwrap();
            git(&repo, &["add", "-A"]).await;
            git(&repo, &["commit", "-qm", name]).await;
            oids.push(git(&repo, &["rev-parse", "HEAD"]).await.trim().to_string());
        }
        let b = oids.pop().unwrap();
        let a = oids.pop().unwrap();
        (dir, repo, a, b)
    }

    /// The wire pin: a stale `expectedHead`, under either spelling, must reach the
    /// amend's core and refuse with HEAD untouched; the current oid amends.
    #[tokio::test]
    async fn mcp_amend_refuses_on_stale_expected_head() {
        let (_dir, repo, a, b) = two_commit_repo("gd-mcp-amend-pin-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, false);
        let args = |key: &str, expected: &str| {
            let mut wire = serde_json::json!({ "message": "B reworded", "amend": true });
            wire[key] = serde_json::json!(expected);
            serde_json::from_value::<CommitArgs>(wire).unwrap()
        };

        for key in ["expectedHead", "expected_head"] {
            let err = h
                .commit(Parameters(args(key, &a)))
                .await
                .expect_err("a stale pin refuses");
            assert!(
                err.to_string().contains("nothing was amended"),
                "{key}: {err}"
            );
            assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), b);
            assert_eq!(subjects(&repo).await, ["B", "A"]);
        }

        h.commit(Parameters(args("expectedHead", &b)))
            .await
            .expect("the current HEAD amends");
        assert_eq!(subjects(&repo).await, ["B reworded", "A"]);
    }

    /// The commit tool's result carries the amend's race report, `null` for a clean amend,
    /// as its description promises.
    #[tokio::test]
    async fn mcp_clean_amend_reports_raced_null() {
        let (_dir, repo, _a, b) = two_commit_repo("gd-mcp-amend-raced-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, false);
        let args = serde_json::from_value::<CommitArgs>(serde_json::json!({
            "message": "B reworded",
            "amend": true,
            "expectedHead": b,
        }))
        .unwrap();

        let result = h.commit(Parameters(args)).await.expect("the amend runs");

        let json: serde_json::Value = serde_json::from_str(&text_of(&result)).unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]).await;
        assert_eq!(
            json,
            serde_json::json!({ "hash": head.trim(), "raced": null, "unconfirmed": false })
        );
    }

    /// The same wire pin for the undo, plus the absent field's unpinned default.
    #[tokio::test]
    async fn mcp_undo_refuses_on_stale_expected_head() {
        let (_dir, repo, a, b) = two_commit_repo("gd-mcp-undo-pin-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, false);
        let args =
            |wire: serde_json::Value| serde_json::from_value::<UndoLastCommitArgs>(wire).unwrap();
        assert!(args(serde_json::json!({})).expected_head.is_none());

        for key in ["expectedHead", "expected_head"] {
            let mut wire = serde_json::json!({});
            wire[key] = serde_json::json!(a);
            let err = h
                .undo_last_commit(Parameters(args(wire)))
                .await
                .expect_err("a stale pin refuses");
            assert!(
                err.to_string().contains("nothing was undone"),
                "{key}: {err}"
            );
            assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), b);
        }

        h.undo_last_commit(Parameters(args(serde_json::json!({ "expectedHead": b }))))
            .await
            .expect("the current HEAD undoes");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), a);
    }

    /// An abbreviated pin is a malformed argument, never "the latest commit changed";
    /// an uppercase full id is the same commit and amends.
    #[tokio::test]
    async fn mcp_amend_requires_a_full_expected_head() {
        let (_dir, repo, _a, b) = two_commit_repo("gd-mcp-amend-full-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, false);
        let args = |expected: &str| {
            serde_json::from_value::<CommitArgs>(serde_json::json!({
                "message": "B reworded",
                "amend": true,
                "expectedHead": expected,
            }))
            .unwrap()
        };

        let err = h
            .commit(Parameters(args(&b[..12])))
            .await
            .expect_err("an abbreviated pin is refused");
        let msg = err.to_string();
        assert!(msg.contains("must be a full commit id"), "{msg}");
        assert!(!msg.contains("nothing was amended"), "{msg}");
        assert_eq!(subjects(&repo).await, ["B", "A"]);

        h.commit(Parameters(args(&b.to_uppercase())))
            .await
            .expect("an uppercase full id is the same commit");
        assert_eq!(subjects(&repo).await, ["B reworded", "A"]);
    }

    #[tokio::test]
    async fn mcp_undo_requires_a_full_expected_head() {
        let (_dir, repo, a, b) = two_commit_repo("gd-mcp-undo-full-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, false);
        let args = |expected: &str| {
            serde_json::from_value::<UndoLastCommitArgs>(serde_json::json!({
                "expectedHead": expected,
            }))
            .unwrap()
        };

        let err = h
            .undo_last_commit(Parameters(args(&b[..12])))
            .await
            .expect_err("an abbreviated pin is refused");
        let msg = err.to_string();
        assert!(msg.contains("must be a full commit id"), "{msg}");
        assert!(!msg.contains("nothing was undone"), "{msg}");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), b);

        h.undo_last_commit(Parameters(args(&b.to_uppercase())))
            .await
            .expect("an uppercase full id is the same commit");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), a);
    }

    fn delete_wire(wire: serde_json::Value) -> DeleteBranchArgs {
        serde_json::from_value(wire).unwrap()
    }

    async fn branch_tip(repo: &str, name: &str) -> Option<String> {
        crate::git::branches::branch_tip_sha(repo, name)
            .await
            .unwrap()
    }

    fn result_text(result: &CallToolResult) -> String {
        serde_json::to_string(&result.content).unwrap()
    }

    /// The result names the full deleted tip, the restore route, and the branch.
    #[tokio::test]
    async fn delete_branch_tool_names_the_deleted_tip() {
        let (_dir, repo, a, _b) = two_commit_repo("gd-mcp-delete-tip-").await;
        git(&repo, &["branch", "feat", &a]).await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);

        let result = h
            .delete_branch(Parameters(delete_args("feat")))
            .await
            .expect("the delete runs");
        let text = result_text(&result);
        assert!(text.contains("branch deleted: feat"), "{text}");
        assert!(text.contains(&format!("(was {a})")), "{text}");
        assert_eq!(branch_tip(&repo, "feat").await, None);
    }

    #[tokio::test]
    async fn delete_branch_tool_says_when_the_branch_was_a_sessions() {
        let (_dir, repo, a, _b) = two_commit_repo("gd-mcp-delete-mark-").await;
        for name in ["marked", "other"] {
            git(&repo, &["branch", name, &a]).await;
        }
        crate::git::branches::set_branch_session(&repo, "marked", "s1")
            .await
            .unwrap();
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);
        for (name, more) in [
            (
                "marked",
                ". An agent session worked on this branch, and can't be resumed without it.",
            ),
            ("other", ""),
        ] {
            let result = h
                .delete_branch(Parameters(delete_args(name)))
                .await
                .expect("the delete runs");
            let content = serde_json::to_value(&result.content).unwrap();
            let text = format!(
                "branch deleted: {name} (was {a}) — create_branch with `from` set to that id \
                 restores it{more}"
            );
            assert_eq!(content[0]["text"], text);
            assert_eq!(branch_tip(&repo, name).await, None);
        }
    }

    /// The mark can come and go while the delete waits for its turn.
    #[tokio::test]
    async fn delete_branch_tool_goes_by_the_mark_at_the_delete() {
        use crate::git::branches::{DeletePhase, DeletePhaseHook, DELETE_PHASE_HOOK};
        let (_dir, repo, a, _b) = two_commit_repo("gd-mcp-delete-mark-read-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);
        let key = "branch.feat.gitdesktopSession";
        let (sets, unsets) = (["config", key, "s1"], ["config", "--unset", key]);
        for (is_marked, meanwhile) in [(true, unsets), (false, sets)] {
            git(&repo, &["branch", "feat", &a]).await;
            if is_marked {
                git(&repo, &sets).await;
            }
            let hook: DeletePhaseHook = {
                let repo = repo.clone();
                std::sync::Arc::new(move |phase| {
                    let repo = repo.clone();
                    Box::pin(async move {
                        if phase == DeletePhase::BeforeDelete {
                            git(&repo, &meanwhile).await;
                        }
                    })
                })
            };
            let delete = h.delete_branch(Parameters(delete_args("feat")));
            let result = DELETE_PHASE_HOOK.scope(hook, delete).await;
            let text = result_text(&result.expect("the delete runs"));
            assert_eq!(text.contains("An agent session"), !is_marked, "{text}");
            assert_eq!(branch_tip(&repo, "feat").await, None);
        }
    }

    /// Both spellings of the pin reach the core: a stale one refuses as invalid params
    /// naming both ids with the branch kept, and the current one deletes.
    #[tokio::test]
    async fn delete_branch_tool_honours_expected_tip_under_either_spelling() {
        let (_dir, repo, a, b) = two_commit_repo("gd-mcp-delete-pin-").await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);
        assert!(delete_wire(serde_json::json!({ "name": "x" }))
            .expected_tip
            .is_none());

        for key in ["expectedTip", "expected_tip"] {
            let name = format!("feat-{key}");
            git(&repo, &["branch", &name, &b]).await;
            let mut wire = serde_json::json!({ "name": name });
            wire[key] = serde_json::json!(a);
            let err = h
                .delete_branch(Parameters(delete_wire(wire)))
                .await
                .expect_err("a stale pin refuses");
            assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{key}");
            let msg = err.to_string();
            assert!(
                msg.contains(&format!("branch not deleted: {name} is at {b}"))
                    && msg.contains(&format!("not the expected {a}"))
                    && msg.contains("nothing was deleted"),
                "{key}: {msg}"
            );
            assert_eq!(branch_tip(&repo, &name).await, Some(b.clone()), "{key}");

            let mut wire = serde_json::json!({ "name": name });
            wire[key] = serde_json::json!(b);
            h.delete_branch(Parameters(delete_wire(wire)))
                .await
                .expect("the current tip deletes");
            assert_eq!(branch_tip(&repo, &name).await, None, "{key}");
        }
    }

    #[tokio::test]
    async fn delete_branch_tool_refuses_an_abbreviated_pin() {
        let (_dir, repo, a, _b) = two_commit_repo("gd-mcp-delete-short-").await;
        git(&repo, &["branch", "feat", &a]).await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);

        let err = h
            .delete_branch(Parameters(delete_wire(
                serde_json::json!({ "name": "feat", "expectedTip": &a[..12] }),
            )))
            .await
            .expect_err("an abbreviated pin is refused");
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        let msg = err.to_string();
        assert!(
            msg.contains("expectedTip must be a full commit id"),
            "{msg}"
        );
        assert_eq!(branch_tip(&repo, "feat").await, Some(a));
    }

    #[tokio::test]
    async fn delete_branch_tool_still_refuses_a_session_branch() {
        let (_dir, repo, a, _b) = two_commit_repo("gd-mcp-delete-session-").await;
        git(&repo, &["branch", "gd/session/x", &a]).await;
        let h = GitDesktopMcp::with_options(repo.clone(), false, false, true, true);

        let err = h
            .delete_branch(Parameters(delete_wire(
                serde_json::json!({ "name": "gd/session/x", "expectedTip": a }),
            )))
            .await
            .expect_err("a session branch is refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "{err}"
        );
        assert_eq!(branch_tip(&repo, "gd/session/x").await, Some(a));
    }

    async fn all_push_keys_unset(repo: &str, what: &str, keys: &[&str]) -> bool {
        for key in keys {
            let out = crate::git::runner::run_git_raw(
                Some(repo),
                &["config", "--get", key],
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await;
            if !matches!(out, Ok(out) if out.code == 1) {
                eprintln!("skipping {what}: {key} is not unset outside the fixture");
                return false;
            }
        }
        true
    }

    async fn triangular_push_repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-push-remote-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let work = dir.path().join("work").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        for remote in ["parent", "mine"] {
            let path = dir.path().join(format!("{remote}.git"));
            git(&work, &["remote", "add", remote, &path.to_string_lossy()]).await;
        }
        git(&work, &["update-ref", "refs/remotes/parent/main", "HEAD"]).await;
        git(&work, &["branch", "--track", "x", "parent/main"]).await;
        (dir, work)
    }

    const TRIANGULAR_REFUSAL: &str =
        "Push blocked — x tracks parent/main, which has a different name. ";
    const TRIANGULAR_REMEDY: &str =
        "Retry with branch: \"x\" and remote: \"mine\" to push it to mine/x and leave its upstream as it is, or push from GitDesktop to choose the destination.";
    const TRACKED_REMEDY: &str =
        "Retry with branch: \"x\" and set_upstream: true to publish it as parent/x and track that, or push from GitDesktop to choose the destination.";

    async fn assert_triangular_refusal(work: &str, remote: Option<&str>, remedy: &str, what: &str) {
        let h = GitDesktopMcp::with_options(work.into(), false, false, true, false);
        let err = h
            .push(Parameters(PushArgs {
                branch: Some("x".into()),
                remote: remote.map(str::to_string),
                set_upstream: false,
            }))
            .await
            .err()
            .unwrap_or_else(|| panic!("{what}: a cross-name upstream refuses"));
        let message = &*err.message;
        assert!(message.starts_with(TRIANGULAR_REFUSAL), "{what}: {message}");
        assert_eq!(
            git(work, &["rev-parse", "--symbolic-full-name", "x@{upstream}"])
                .await
                .trim(),
            "refs/remotes/parent/main",
            "{what}"
        );
        assert_eq!(message, format!("{TRIANGULAR_REFUSAL}{remedy}"), "{what}");
        if remedy == TRIANGULAR_REMEDY {
            assert!(message.contains("remote: \"mine\""), "{what}: {message}");
            assert!(message.contains("mine/x"), "{what}: {message}");
            assert!(!message.contains("parent/x"), "{what}: {message}");
            assert!(!message.contains("set_upstream"), "{what}: {message}");
        }
    }

    #[tokio::test]
    async fn named_push_remedy_names_branch_push_remote() {
        let (_dir, work) = triangular_push_repo().await;
        git(&work, &["config", "branch.x.pushRemote", "mine"]).await;
        assert_triangular_refusal(&work, None, TRIANGULAR_REMEDY, "pushRemote only").await;
    }

    #[tokio::test]
    async fn named_push_naming_the_tracked_remote_keeps_the_tracked_remedy() {
        let mut failures = Vec::new();
        for (what, branch_remote, default) in [
            ("explicit parent with pushRemote", Some("mine"), None),
            ("explicit parent with pushDefault", None, Some("mine")),
            ("explicit parent with both keys", Some("mine"), Some("mine")),
        ] {
            // A failed row must not prevent the remaining precedence cases from running.
            let row = tokio::spawn(async move {
                let (_dir, work) = triangular_push_repo().await;
                for (key, value) in [
                    ("branch.x.pushRemote", branch_remote),
                    ("remote.pushDefault", default),
                ] {
                    if let Some(value) = value {
                        git(&work, &["config", key, value]).await;
                    }
                }
                assert_triangular_refusal(&work, Some("parent"), TRACKED_REMEDY, what).await;
            });
            if row.await.is_err() {
                failures.push(what);
            }
        }
        assert!(
            failures.is_empty(),
            "named remote rows failed: {failures:?}"
        );
    }

    #[tokio::test]
    async fn named_push_empty_push_remote_outranks_default() {
        let (_dir, work) = triangular_push_repo().await;
        git(&work, &["config", "branch.x.pushRemote", ""]).await;
        git(&work, &["config", "remote.pushDefault", "mine"]).await;
        assert_triangular_refusal(
            &work,
            None,
            TRACKED_REMEDY,
            "empty pushRemote outranks pushDefault",
        )
        .await;
    }

    #[tokio::test]
    async fn named_push_remedy_config_matrix() {
        for (case, branch_remote, default, remedy) in [
            ("pushDefault only", None, Some("mine"), TRIANGULAR_REMEDY),
            (
                "pushRemote outranks pushDefault",
                Some("mine"),
                Some("parent"),
                TRIANGULAR_REMEDY,
            ),
            (
                "pushRemote=tracked outranks pushDefault",
                Some("parent"),
                Some("mine"),
                TRACKED_REMEDY,
            ),
            ("neither key set", None, None, TRACKED_REMEDY),
            (
                "unlisted pushRemote outranks pushDefault",
                Some("gd-test-absent"),
                Some("mine"),
                TRACKED_REMEDY,
            ),
            (
                "unlisted pushDefault only",
                None,
                Some("gd-test-absent"),
                TRACKED_REMEDY,
            ),
            ("pushRemote=tracked", Some("parent"), None, TRACKED_REMEDY),
        ] {
            let (_dir, work) = triangular_push_repo().await;
            if branch_remote.is_none() {
                let keys = if default.is_none() {
                    vec!["branch.x.pushRemote", "remote.pushDefault"]
                } else {
                    vec!["branch.x.pushRemote"]
                };
                if !all_push_keys_unset(&work, case, &keys).await {
                    continue;
                }
            }
            for (key, value) in [
                ("branch.x.pushRemote", branch_remote),
                ("remote.pushDefault", default),
            ] {
                if let Some(value) = value {
                    git(&work, &["config", key, value]).await;
                }
            }
            assert_triangular_refusal(&work, None, remedy, case).await;
        }
    }

    #[tokio::test]
    async fn differing_remote_rewords_both_tools_refusals() {
        let (_dir, work) = triangular_push_repo().await;
        git(&work, &["config", "branch.x.pushRemote", "mine"]).await;
        let refusal = || AppError::PushUpstreamNameMismatch {
            branch: "x".into(),
            remote: "parent".into(),
            remote_branch: "main".into(),
        };
        assert_eq!(
            with_mcp_remedy(&work, refusal(), None, push_remedy)
                .await
                .to_string(),
            format!("{TRIANGULAR_REFUSAL}{TRIANGULAR_REMEDY}")
        );
        assert_eq!(
            with_mcp_remedy(&work, refusal(), None, force_push_remedy).await.to_string(),
            "Push blocked — x tracks parent/main, which has a different name. \
             Force push isn't available while the names differ. Retry with the push tool \
             (branch: \"x\", remote: \"mine\") to push it to mine/x and leave its upstream as it is, \
             or push from GitDesktop to choose the destination."
        );
        assert_eq!(
            with_mcp_remedy(&work, refusal(), Some("parent"), push_remedy)
                .await
                .to_string(),
            format!("{TRIANGULAR_REFUSAL}{TRACKED_REMEDY}")
        );
        assert_eq!(
            with_mcp_remedy(&work, refusal(), Some("parent"), force_push_remedy)
                .await
                .to_string(),
            format!(
                "{TRIANGULAR_REFUSAL}{}",
                force_push_remedy("x", "parent", None)
            )
        );
    }

    #[tokio::test]
    async fn named_push_remote_retry_preserves_triangular_upstream() {
        let (dir, work) = triangular_push_repo().await;
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "mine.git"]).await;
        let mine = dir.path().join("mine.git").to_string_lossy().into_owned();
        git(&work, &["config", "branch.x.pushRemote", "mine"]).await;
        let parent_main = git(&work, &["rev-parse", "refs/remotes/parent/main"]).await;
        let tip = git(&work, &["rev-parse", "refs/heads/x"]).await;
        let h = GitDesktopMcp::with_options(work.clone(), false, false, true, false);
        let result = h
            .push(Parameters(PushArgs {
                branch: Some("x".into()),
                remote: Some("mine".into()),
                set_upstream: false,
            }))
            .await
            .expect("the named retry pushes a same-name copy");
        assert_eq!(text_of(&result), "pushed");
        assert_eq!(git(&mine, &["rev-parse", "refs/heads/x"]).await, tip);
        assert_eq!(
            git(
                &work,
                &["rev-parse", "--symbolic-full-name", "x@{upstream}"]
            )
            .await
            .trim(),
            "refs/remotes/parent/main"
        );
        assert_eq!(
            git(&work, &["rev-parse", "refs/remotes/parent/main"]).await,
            parent_main
        );
    }

    /// A `work` clone on `feat`, whose `origin` is a bare repository without it; `fork` is
    /// another bare repository, no remote here. Returns (work, origin, fork).
    async fn fork_branch_repo() -> (tempfile::TempDir, [String; 3]) {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-push-fork-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        for bare in ["origin.git", "fork.git"] {
            git(&root, &["init", "-q", "--bare", "-b", "main", bare]).await;
        }
        let paths = ["work", "origin.git", "fork.git"]
            .map(|name| dir.path().join(name).to_string_lossy().into_owned());
        let [work, origin, _] = &paths;
        configure(work).await;
        git(work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(work, &["remote", "add", "origin", origin]).await;
        git(work, &["switch", "-q", "-c", "feat"]).await;
        (dir, paths)
    }

    async fn push_as(
        work: &str,
        branch: Option<&str>,
        remote: Option<&str>,
        set_upstream: bool,
    ) -> Result<CallToolResult, McpError> {
        let h = GitDesktopMcp::with_options(work.into(), false, false, true, false);
        h.push(Parameters(PushArgs {
            branch: branch.map(str::to_string),
            remote: remote.map(str::to_string),
            set_upstream,
        }))
        .await
    }

    async fn heads_of(repo: &str) -> String {
        let list = ["for-each-ref", "--format=%(refname)", "refs/heads/"];
        git(repo, &list).await.trim().to_string()
    }

    /// A fork's pull request branch never lands on `origin` because an agent said "push":
    /// only a named remote sends it anywhere, and git's own bare push still reaches the fork.
    #[tokio::test]
    async fn a_push_never_publishes_a_forks_branch_to_origin() {
        let (_dir, [work, origin, fork]) = fork_branch_repo().await;
        git(&work, &["config", "branch.feat.remote", &fork]).await;
        git(&work, &["config", "branch.feat.merge", "refs/heads/feat"]).await;
        for (branch, set_upstream) in [(Some("feat"), false), (Some("feat"), true), (None, true)] {
            let err = push_as(&work, branch, None, set_upstream)
                .await
                .unwrap_err();
            assert_eq!(
                err.message,
                format!("feat tracks {fork}, which isn't one of this repository's remotes, so nothing was pushed. Pass branch and remote to choose where it goes."),
                "{branch:?} {set_upstream}"
            );
            assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        }
        // A remote with that address is the one to pass.
        git(&work, &["remote", "add", "alice", &fork]).await;
        let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
        assert_eq!(
            err.message,
            format!("feat tracks {fork}, so nothing was pushed to origin. Pass branch: \"feat\" and remote: \"alice\" to push it there.")
        );
        assert_eq!(heads_of(&origin).await + &heads_of(&fork).await, "");

        push_as(&work, None, None, false)
            .await
            .expect("git's own routing reaches the fork");
        assert_eq!(heads_of(&fork).await, "refs/heads/feat");
        assert_eq!(heads_of(&origin).await, "");
        git(&work, &["fetch", "-q", "alice"]).await;
        git(&work, &["commit", "-qm", "more", "--allow-empty"]).await;
        push_as(&work, Some("feat"), Some("alice"), false)
            .await
            .expect("the named remote takes it");
        let tip = git(&work, &["rev-parse", "HEAD"]).await;
        assert_eq!(git(&fork, &["rev-parse", "refs/heads/feat"]).await, tip);
        assert_eq!(heads_of(&origin).await, "");
        push_as(&work, Some("feat"), Some("origin"), false)
            .await
            .expect("origin takes it when it is named");
        assert_eq!(heads_of(&origin).await, "refs/heads/feat");
    }

    /// Runs the command a refusal prints, split at its spaces as a shell reads it, and
    /// answers git's exit code.
    async fn run_printed(work: &str, refusal: &str) -> i32 {
        let (_, command) = refusal.split_once(", or run: git ").expect("a command");
        let argv: Vec<&str> = command.split(' ').collect();
        let budget = crate::git::runner::TEST_GIT_HANG_GUARD;
        let out = crate::git::runner::run_git_raw(Some(work), &argv, budget).await;
        out.unwrap().code
    }

    /// A branch Checkout made tracks another name than its own, which this tool can't push to:
    /// the refusal names a command that updates that one, and it does.
    #[tokio::test]
    async fn a_refused_branch_of_another_name_says_how_to_update_what_it_tracks() {
        let (_dir, [work, origin, fork]) = fork_branch_repo().await;
        // A backslash goes into no command.
        let fork = fork.replace('\\', "/");
        git(&work, &["branch", "-m", "alice/feat"]).await;
        git(&work, &["push", "-q", &fork, "alice/feat:feat"]).await;
        git(&work, &["config", "branch.alice/feat.remote", &fork]).await;
        let merge = "branch.alice/feat.merge";
        git(&work, &["config", merge, "refs/heads/feat"]).await;
        let full = "refs/heads/alice/feat:refs/heads/feat";
        for to in [fork.as_str(), "alice"] {
            if to == "alice" {
                git(&work, &["remote", "add", "alice", &fork]).await;
                git(&work, &["fetch", "-q", "alice"]).await;
            }
            let err = push_as(&work, Some("alice/feat"), None, false)
                .await
                .unwrap_err();
            assert_eq!(
                err.message,
                format!("alice/feat tracks feat at {fork}, so nothing was pushed to origin. This tool pushes a branch under its own name only. GitDesktop's Push can update feat if it has an open pull request to origin's repository that allows edits, or run: git push {to} {full}")
            );
            git(&work, &["commit", "-qm", "more", "--allow-empty"]).await;
            assert_eq!(run_printed(&work, &err.message).await, 0);
            let tip = git(&work, &["rev-parse", "HEAD"]).await;
            assert_eq!(git(&fork, &["rev-parse", "refs/heads/feat"]).await, tip);
            assert_eq!(heads_of(&fork).await, "refs/heads/feat");
        }
        assert_eq!(heads_of(&origin).await, "");

        // Full names reach the branches beside tags of both names, and a name's first sign
        // neither cuts the command nor forces the push.
        git(&work, &["tag", "alice/feat", "main"]).await;
        git(&fork, &["tag", "feat", "refs/heads/feat"]).await;
        let behind = git(&work, &["rev-parse", "refs/heads/alice/feat"]).await;
        let tree = format!("{}^{{tree}}", behind.trim());
        let other = git(&work, &["commit-tree", &tree, "-m", "another root"]).await;
        git(&work, &["commit", "-qm", "last", "--allow-empty"]).await;
        let tip = git(&work, &["rev-parse", "HEAD"]).await;
        for name in ["feat", "+x", "#1", "@x"] {
            let tracked = crate::git::pr_checkout::qualified_head_ref(name).unwrap();
            git(&work, &["config", merge, &tracked]).await;
            for (at, code, after) in [(&behind, 0, &tip), (&other, 1, &other)] {
                let place = format!("+{}:{tracked}", at.trim());
                git(&work, &["push", "-q", &fork, &place]).await;
                let err = push_as(&work, Some("alice/feat"), None, false).await;
                let text = err.unwrap_err().message;
                assert_eq!(run_printed(&work, &text).await, code, "{text}");
                assert_eq!(git(&fork, &["rev-parse", &tracked]).await, *after, "{name}");
            }
        }
        assert_eq!(heads_of(&origin).await, "");

        // A name a shell would act on goes into no command, and a ref that is no
        // branch can't be pushed to.
        for (tracked, end) in [
            (
                "refs/heads/a;b$(c)",
                "GitDesktop's Push can update a;b$(c) if it has an open pull request to origin's repository that allows edits.",
            ),
            ("refs/pull/7/head", "remote: \"alice\" to push it there."),
        ] {
            git(&work, &["config", merge, tracked]).await;
            let err = push_as(&work, Some("alice/feat"), None, false).await;
            let text = err.unwrap_err().message;
            assert!(text.ends_with(end), "{text}");
        }

        // No command holds a masked address, which can't be pushed to, or one a shell would
        // read as anything but itself.
        git(&work, &["config", merge, "refs/heads/feat"]).await;
        for (address, shown) in [
            (
                "git@host.invalid:alice/repo.git",
                "***@host.invalid:alice/repo.git",
            ),
            ("/srv/my repos/fork.git", "/srv/my repos/fork.git"),
            ("//srv/share$(c)/fork.git", "//srv/share$(c)/fork.git"),
            (r"D:\repos\fork.git", r"D:\repos\fork.git"),
            ("~/fork.git", "~/fork.git"),
        ] {
            git(&work, &["config", "branch.alice/feat.remote", address]).await;
            let err = push_as(&work, Some("alice/feat"), None, false).await;
            assert_eq!(
                err.unwrap_err().message,
                format!("alice/feat tracks feat at {shown}, so nothing was pushed to origin. This tool pushes a branch under its own name only. GitDesktop's Push can update feat if it has an open pull request to origin's repository that allows edits.")
            );
        }
    }

    /// A remote that fetches from the branch's repository is a way there only when every push to
    /// it lands there: no refusal points an agent at one whose pushes go elsewhere too.
    #[tokio::test]
    async fn a_remote_is_named_only_when_it_pushes_to_the_branchs_repository() {
        for elsewhere in ["alone", "beside the fork"] {
            let (dir, [work, origin, fork]) = fork_branch_repo().await;
            let fork = fork.replace('\\', "/");
            let root = dir.path().to_string_lossy().into_owned();
            git(&root, &["init", "-q", "--bare", "-b", "main", "third.git"]).await;
            let third = dir.path().join("third.git").to_string_lossy().into_owned();
            git(&work, &["remote", "add", "alice", &fork]).await;
            git(&work, &["config", "remote.alice.pushurl", &third]).await;
            if elsewhere == "beside the fork" {
                let add = ["config", "--add", "remote.alice.pushurl", &fork];
                git(&work, &add).await;
            }
            git(&work, &["config", "branch.feat.remote", &fork]).await;
            git(&work, &["config", "branch.feat.merge", "refs/heads/feat"]).await;
            let refused = async || {
                let got = push_as(&work, Some("feat"), None, false).await;
                got.unwrap_err().message
            };
            assert_eq!(
                refused().await,
                format!("feat tracks {fork}, so nothing was pushed to origin. The remote alice fetches from there but has a push address somewhere else. Pass branch and remote to choose where it goes."),
                "{elsewhere}"
            );
            git(&work, &["config", "branch.feat.merge", "refs/heads/topic"]).await;
            assert_eq!(
                refused().await,
                format!("feat tracks topic at {fork}, so nothing was pushed to origin. This tool pushes a branch under its own name only. GitDesktop's Push can update topic if it has an open pull request to origin's repository that allows edits."),
                "{elsewhere}"
            );

            // A second remote that pushes there is the one to name, though it lists later.
            git(&work, &["remote", "add", "bob", &fork]).await;
            let text = refused().await;
            assert!(text.contains("git push bob refs/heads/feat:"), "{text}");
            assert_eq!(run_printed(&work, &text).await, 0, "{text}");
            assert_eq!(heads_of(&fork).await, "refs/heads/topic", "{elsewhere}");
            git(&work, &["config", "branch.feat.merge", "refs/heads/feat"]).await;
            let text = refused().await;
            let end = "Pass branch: \"feat\" and remote: \"bob\" to push it there.";
            assert!(text.ends_with(end), "{text}");
            assert_eq!(heads_of(&origin).await + &heads_of(&third).await, "");
        }

        // A push over the user's own ssh name for the host goes there, one to another forge not.
        let https = "https://github.com/alice/r.git";
        for (pushes, end) in [
            (
                "git@github.com-work:alice/r.git",
                "Pass branch: \"feat\" and remote: \"alice\" to push it there.",
            ),
            (
                "git@gitlab.com:alice/r.git",
                "Pass branch and remote to choose where it goes.",
            ),
        ] {
            let (_dir, [work, ..]) = fork_branch_repo().await;
            git(&work, &["remote", "add", "alice", https]).await;
            git(&work, &["config", "remote.alice.pushurl", pushes]).await;
            git(&work, &["config", "branch.feat.remote", https]).await;
            git(&work, &["config", "branch.feat.merge", "refs/heads/feat"]).await;
            let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
            assert!(err.message.ends_with(end), "{pushes}: {}", err.message);
        }

        // Two forges that both pass for the user's own ssh name are never one place.
        let (_dir, [work, ..]) = fork_branch_repo().await;
        let alias = "git@work:alice/r.git";
        git(&work, &["remote", "add", "alice", alias]).await;
        for host in ["github.com", "gitlab.com"] {
            let push = format!("https://{host}/alice/r.git");
            git(&work, &["config", "--add", "remote.alice.pushurl", &push]).await;
        }
        git(&work, &["config", "branch.feat.remote", alias]).await;
        for (merge, end) in [
            (
                "refs/heads/feat",
                "The remote alice fetches from there but has a push address somewhere else. Pass branch and remote to choose where it goes.",
            ),
            (
                "refs/heads/topic",
                "open pull request to origin's repository that allows edits.",
            ),
        ] {
            git(&work, &["config", "branch.feat.merge", merge]).await;
            let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
            assert!(err.message.ends_with(end), "{}", err.message);
        }

        // Nor is an address that git sends to origin a way to the branch's repository, while
        // one it only spells differently is.
        // Settings for an address that starts with this one say nothing of it, and those for
        // its other spelling make a remote whose way git doesn't list.
        let command = ("refs/heads/feat:refs/heads/topic", false);
        let none = ("origin's repository that allows edits.", true);
        for ((end, to_origin), longer) in [
            (command, None),
            (none, None),
            (command, Some(".mirror")),
            (none, Some(".mirror")),
            (none, Some(".git")),
        ] {
            let (_dir, [work, origin, fork]) = fork_branch_repo().await;
            let fork = fork.replace('\\', "/");
            let address = match longer {
                Some(".git") => fork.strip_suffix(".git").unwrap(),
                _ => fork.as_str(),
            };
            if let Some(longer) = longer {
                let key = format!("remote.{address}{longer}.prune");
                git(&work, &["config", &key, "true"]).await;
            }
            let place = if to_origin { &origin } else { &fork };
            let rewrite = format!("url.{place}.pushInsteadOf");
            git(&work, &["config", &rewrite, address]).await;
            git(&work, &["config", "branch.feat.remote", address]).await;
            git(&work, &["config", "branch.feat.merge", "refs/heads/topic"]).await;
            let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
            let text = &err.message;
            assert!(text.ends_with(end), "{longer:?}: {text}");
        }

        // The same holds for an origin that only fetches from there.
        let (_dir, [work, origin, fork]) = fork_branch_repo().await;
        git(&work, &["config", "branch.feat.remote", &origin]).await;
        git(&work, &["config", "branch.feat.merge", "refs/heads/feat"]).await;
        git(&work, &["config", "remote.origin.pushurl", &fork]).await;
        let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
        let said = "The remote origin fetches from there but has a push address somewhere else.";
        assert!(err.message.contains(said), "{}", err.message);
        assert_eq!(heads_of(&origin).await + &heads_of(&fork).await, "");
        git(&work, &["config", "--unset", "remote.origin.pushurl"]).await;
        push_as(&work, Some("feat"), None, false)
            .await
            .expect("origin is the branch's repository");
        assert_eq!(heads_of(&origin).await, "refs/heads/feat");
    }

    /// No refusal shows a login: git may push the address where the branch is tracked, and yet
    /// no command holds it, nor does a remote whose name is such an address.
    #[tokio::test]
    async fn a_refusal_never_shows_a_login() {
        use crate::git::pr_checkout::{qualified_head_ref, ways_to_repository};
        use crate::git::remote::redact_url_userinfo;
        let bare = "https://host.invalid/alice/repo.git";
        let https = "https://u:secret@host.invalid/alice/repo.git";
        let ssh = "ssh://git:secret@host.invalid/alice/repo.git";
        let to_other = "url.https://v:secret@other.invalid/.insteadOf";
        let pushed_there = "url.https://v:secret@other.invalid/.pushInsteadOf";
        for (address, key, value, by_address) in [
            (https, "branch.feat.rebase", "true", true),
            (ssh, "branch.feat.rebase", "true", true),
            (https, to_other, "https://u:secret@host.invalid/", true),
            (https, pushed_there, "https://u:secret@host.invalid/", false),
            (bare, to_other, "https://host.invalid/", true),
            (
                bare,
                "remote.https://u:secret@host.invalid/alice/repo.git.prune",
                "true",
                true,
            ),
        ] {
            let (_dir, [work, ..]) = fork_branch_repo().await;
            git(&work, &["config", "branch.feat.remote", address]).await;
            git(&work, &["config", key, value]).await;
            let row = redact_url_userinfo(address) + " " + &redact_url_userinfo(value);
            let ways = ways_to_repository(&work, address).await.unwrap();
            assert_eq!(ways.by_address, by_address, "{row}");
            for merge in ["feat", "topic"] {
                let full = qualified_head_ref(merge).unwrap();
                git(&work, &["config", "branch.feat.merge", &full]).await;
                let err = push_as(&work, Some("feat"), None, false).await.unwrap_err();
                assert!(!err.message.contains("secret"), "{row} shows its login");
                let has_command = err.message.contains("git push");
                assert_eq!(has_command, address == bare && merge == "topic", "{row}");
            }
        }
    }

    /// Each reason a branch may still go to `origin` without naming a remote. The check alone,
    /// over addresses nothing listens at; `[key, value]` pairs are the config.
    #[tokio::test]
    async fn only_another_repositorys_branch_needs_a_named_remote() {
        let fork = "https://u:secret@host.invalid/alice/repo.git";
        let tracks = ["branch.feat.remote", fork];
        let refused = "feat tracks https://***@host.invalid/alice/repo.git, ";
        type Row<'a> = (&'a str, &'a [[&'a str; 2]], bool);
        let rows: &[Row] = &[
            ("an address", &[tracks], true),
            ("no upstream", &[], false),
            ("a named remote", &[["branch.feat.remote", "mine"]], false),
            ("this repository", &[["branch.feat.remote", "."]], false),
            (
                "a push remote",
                &[tracks, ["branch.feat.pushRemote", "origin"]],
                false,
            ),
            (
                "a push default",
                &[tracks, ["remote.pushDefault", "origin"]],
                false,
            ),
            (
                "origin's own address, spelled for ssh",
                &[["branch.feat.remote", "git@host.invalid:base/repo"]],
                false,
            ),
            (
                "origin's own address, which it pushes to over an ssh alias",
                &[
                    ["branch.feat.remote", "https://host.invalid/base/repo.git"],
                    ["remote.origin.pushurl", "git@work.invalid:base/repo.git"],
                ],
                false,
            ),
            (
                "origin's path behind another ssh host",
                &[["branch.feat.remote", "git@work.invalid:base/repo"]],
                true,
            ),
        ];
        for (row, config, refuses) in rows {
            let (_dir, [work, ..]) = fork_branch_repo().await;
            let origin = "https://host.invalid/base/repo.git";
            git(&work, &["remote", "set-url", "origin", origin]).await;
            let mine = "https://host.invalid/mine/repo.git";
            git(&work, &["remote", "add", "mine", mine]).await;
            for [key, value] in *config {
                git(&work, &["config", key, value]).await;
            }
            let args = |branch: Option<&str>, remote: Option<&str>, set_upstream| PushArgs {
                branch: branch.map(str::to_string),
                remote: remote.map(str::to_string),
                set_upstream,
            };
            for named in [args(Some("feat"), None, false), args(None, None, true)] {
                let got = ensure_not_publishing_anothers_branch(&work, &named).await;
                assert_eq!(got.is_err(), *refuses, "{row}: {got:?}");
                if *row == "an address" {
                    let text = got.unwrap_err().message;
                    assert!(text.starts_with(refused), "{text}");
                }
            }
            for free in [
                args(Some("feat"), Some("origin"), false),
                args(None, None, false),
            ] {
                let got = ensure_not_publishing_anothers_branch(&work, &free).await;
                assert!(got.is_ok(), "{row}: {got:?}");
            }
            git(&work, &["switch", "-q", "--detach"]).await;
            let got = ensure_not_publishing_anothers_branch(&work, &args(None, None, true)).await;
            assert!(got.is_ok(), "{row}, detached: {got:?}");
        }
    }

    #[tokio::test]
    async fn named_push_refuses_cross_name_upstream_and_remedy_publishes() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-named-push-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let origin = dir.path().join("origin.git").to_string_lossy().into_owned();
        let work = dir.path().join("work").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(&work, &["remote", "add", "origin", &origin]).await;
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;
        git(&work, &["checkout", "-q", "-b", "x", "origin/main"]).await;
        git(&work, &["commit", "-qm", "on x", "--allow-empty"]).await;
        let old_main = git(&origin, &["rev-parse", "refs/heads/main"]).await;
        let tip = git(&work, &["rev-parse", "refs/heads/x"]).await;
        assert_ne!(old_main, tip);
        let h = GitDesktopMcp::with_options(work.clone(), false, false, true, false);

        if !all_push_keys_unset(
            &work,
            "named_push_refuses_cross_name_upstream_and_remedy_publishes",
            &["remote.pushDefault", "branch.x.pushRemote"],
        )
        .await
        {
            return;
        }
        for remote in [None, Some("origin".to_string())] {
            let result = h
                .push(Parameters(PushArgs {
                    branch: Some("x".into()),
                    remote,
                    set_upstream: false,
                }))
                .await;
            let main = git(&origin, &["rev-parse", "refs/heads/main"]).await;
            assert!(
                result.is_err(),
                "MCP named push must refuse a cross-name upstream"
            );
            assert_eq!(main, old_main);
            let text = result.unwrap_err().to_string();
            assert!(
                text.contains("Push blocked — x tracks origin/main"),
                "{text}"
            );
            assert!(text.contains("set_upstream: true"), "{text}");
        }

        let result = h
            .push(Parameters(PushArgs {
                branch: Some("x".into()),
                remote: None,
                set_upstream: true,
            }))
            .await
            .expect("the remedy publishes under the local name");
        assert_eq!(text_of(&result), "pushed");
        assert_eq!(git(&origin, &["rev-parse", "refs/heads/x"]).await, tip);
        assert_eq!(
            git(&origin, &["rev-parse", "refs/heads/main"]).await,
            old_main
        );
        assert_eq!(
            git(
                &work,
                &["rev-parse", "--symbolic-full-name", "x@{upstream}"]
            )
            .await
            .trim(),
            "refs/remotes/origin/x",
        );
    }

    #[tokio::test]
    async fn head_push_and_force_push_refuse_session_publish() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-session-publish-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let origin = dir.path().join("origin.git").to_string_lossy().into_owned();
        let work = dir.path().join("work").to_string_lossy().into_owned();
        let sess = dir.path().join("sess").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(&work, &["remote", "add", "origin", &origin]).await;
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;
        git(
            &work,
            &["worktree", "add", "-q", "-b", "gd/session/abc", &sess],
        )
        .await;
        git(&sess, &["config", "push.autoSetupRemote", "true"]).await;
        let h = GitDesktopMcp::with_options(sess.clone(), false, false, true, true);
        for (set_upstream, force) in [(true, false), (false, false), (false, true)] {
            let result = if force {
                h.force_push().await
            } else {
                h.push(Parameters(PushArgs {
                    branch: None,
                    remote: None,
                    set_upstream,
                }))
                .await
            };
            let error = result.expect_err("session worktree must not publish");
            assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
            assert_eq!(
                error.message,
                "\"gd/session/abc\" is in gd/session/, which is reserved for agent sessions, so GitDesktop won't push or publish it."
            );
            assert!(!git(&sess, &["ls-remote", "origin"])
                .await
                .to_ascii_lowercase()
                .contains("gd/session/"));
        }
    }

    /// MCP push (named and HEAD) and force_push refuse a marked branch as INVALID_PARAMS
    /// with the Keep local sentence, landing nothing; with the mark off the named push lands.
    #[tokio::test]
    async fn keep_local_refuses_mcp_push_and_force_push() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-keep-local-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let origin = dir.path().join("origin.git").to_string_lossy().into_owned();
        let work = dir.path().join("work").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["config", "push.default", "simple"]).await;
        git(&work, &["config", "branch.autoSetupMerge", "false"]).await;
        git(&work, &["remote", "add", "origin", &origin]).await;
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["config", "remote.pushDefault", "origin"]).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;
        git(&work, &["switch", "-q", "-c", "feat/x"]).await;
        crate::git::branches::set_branch_keep_local_core(&work, "feat/x", true)
            .await
            .unwrap();
        let h = GitDesktopMcp::with_options(work.clone(), false, false, true, true);
        let push = |branch: Option<&str>| PushArgs {
            branch: branch.map(Into::into),
            remote: None,
            set_upstream: true,
        };
        let refusals = [
            ("named", h.push(Parameters(push(Some("feat/x")))).await),
            ("HEAD", h.push(Parameters(push(None))).await),
            ("force_push", h.force_push().await),
        ];
        for (row, result) in refusals {
            let error = result.expect_err(row);
            assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{row}");
            assert!(
                error.message.contains("\"feat/x\" is marked Keep local"),
                "{row}: {error:?}"
            );
        }
        assert!(!git(&work, &["ls-remote", "origin"])
            .await
            .contains("feat/x"));

        crate::git::branches::set_branch_keep_local_core(&work, "feat/x", false)
            .await
            .unwrap();
        h.push(Parameters(push(Some("feat/x"))))
            .await
            .expect("the unmarked twin publishes");
        assert!(git(&work, &["ls-remote", "origin"])
            .await
            .contains("refs/heads/feat/x"));
    }

    /// A typed refusal the core raises (its spawn-time recheck) reads INVALID_PARAMS too.
    #[test]
    fn keep_local_core_refusals_map_to_invalid_params() {
        for e in [
            AppError::BranchKeptLocal {
                branch: "feat/x".into(),
            },
            AppError::PushRemoteIsMirror {
                remote: "origin".into(),
            },
        ] {
            let message = e.to_string();
            let mapped = push_refusal_err(e);
            assert_eq!(mapped.code, rmcp::model::ErrorCode::INVALID_PARAMS);
            assert_eq!(mapped.message, message);
        }
        let other = push_refusal_err(AppError::Command("boom".into()));
        assert_ne!(other.code, rmcp::model::ErrorCode::INVALID_PARAMS);
    }

    /// push_tag, delete_remote_branch and delete_tag (on the remote) read a mirror origin
    /// as INVALID_PARAMS, like push, and leave the remote and the local tag untouched.
    #[tokio::test]
    async fn mirror_refusal_reads_invalid_params_from_the_tag_and_remote_delete_tools() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-mirror-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let origin = dir.path().join("origin.git").to_string_lossy().into_owned();
        let work = dir.path().join("work").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["config", "commit.gpgsign", "false"]).await;
        git(&work, &["config", "tag.gpgSign", "false"]).await;
        git(&work, &["remote", "add", "origin", &origin]).await;
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(&work, &["tag", "v1"]).await;
        git(
            &work,
            &["push", "-q", "origin", "refs/heads/main", "refs/tags/v1"],
        )
        .await;
        git(&work, &["tag", "v2"]).await;
        git(&work, &["config", "remote.origin.mirror", "true"]).await;
        let remote_before = git(&work, &["ls-remote", "origin"]).await;
        assert!(remote_before.contains("refs/tags/v1"), "{remote_before}");
        let h = GitDesktopMcp::with_options(work.clone(), false, false, true, true);
        let tag = |name: &str| TagNameArgs { name: name.into() };
        let refusals = [
            ("push_tag", h.push_tag(Parameters(tag("v2"))).await),
            (
                "delete_remote_branch",
                h.delete_remote_branch(Parameters(DeleteRemoteBranchArgs {
                    remote: "origin".into(),
                    name: "main".into(),
                }))
                .await,
            ),
            (
                "delete_tag",
                h.delete_tag(Parameters(DeleteTagArgs {
                    name: "v1".into(),
                    remote: true,
                }))
                .await,
            ),
        ];
        let message = AppError::PushRemoteIsMirror {
            remote: "origin".into(),
        }
        .to_string();
        for (row, result) in refusals {
            let error = result.expect_err(row);
            assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{row}");
            assert_eq!(error.message, message, "{row}");
        }
        assert_eq!(git(&work, &["ls-remote", "origin"]).await, remote_before);
        assert_eq!(git(&work, &["tag", "--list", "v1"]).await.trim(), "v1");
        // A local-only tag delete never reads the remote, so it still succeeds.
        h.delete_tag(Parameters(DeleteTagArgs {
            name: "v1".into(),
            remote: false,
        }))
        .await
        .expect("a local tag delete is not a push");
        assert_eq!(git(&work, &["tag", "--list", "v1"]).await.trim(), "");
    }

    /// The core's local-upstream and both session refusals are the caller's input, while
    /// an untyped `InvalidArgument` (the session-name refusal) keeps the code `app_err` gives it.
    #[test]
    fn mcp_maps_push_upstream_is_local_to_invalid_params() {
        let mapped = push_refusal_err(AppError::PushUpstreamIsLocal {
            branch: "feat".into(),
            upstream: "main".into(),
        });
        assert_eq!(mapped.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert_eq!(
            mapped.message,
            "Push blocked — feat tracks a local branch (main), not a remote."
        );
        for e in [
            AppError::BranchIsAgentSession {
                branch: "gd/session/x".into(),
            },
            AppError::PushDestinationIsAgentSession {
                branch: "topic".into(),
                remote: "origin".into(),
                dest: "gd/session/x".into(),
            },
        ] {
            let message = e.to_string();
            let mapped = push_refusal_err(e);
            assert_eq!(mapped.code, rmcp::model::ErrorCode::INVALID_PARAMS);
            assert_eq!(mapped.message, message);
        }
        let name = crate::git::branches::refuse_session_branch_name("gd/session/x").unwrap_err();
        assert!(matches!(name, AppError::InvalidArgument(_)), "{name:?}");
        let mapped = push_refusal_err(name);
        assert_eq!(mapped.code, rmcp::model::ErrorCode::INTERNAL_ERROR);
    }

    #[tokio::test]
    async fn session_publish_guard_passes_feature_and_detached() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-session-publish-control-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]).await;
        git(&root, &["init", "-q", "-b", "main", "work"]).await;
        let origin = dir.path().join("origin.git").to_string_lossy().into_owned();
        let work = dir.path().join("work").to_string_lossy().into_owned();
        let sess = dir.path().join("sess").to_string_lossy().into_owned();
        configure(&work).await;
        git(&work, &["commit", "-qm", "seed", "--allow-empty"]).await;
        git(&work, &["remote", "add", "origin", &origin]).await;
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;
        git(
            &work,
            &["worktree", "add", "-q", "-b", "gd/session/abc", &sess],
        )
        .await;
        git(&work, &["config", "push.autoSetupRemote", "true"]).await;
        git(&work, &["checkout", "-q", "-b", "feature/x"]).await;
        let h = GitDesktopMcp::with_options(work.clone(), false, false, true, false);
        let result = h
            .push(Parameters(PushArgs {
                branch: None,
                remote: None,
                set_upstream: true,
            }))
            .await
            .expect("ordinary feature HEAD publishes");
        assert_eq!(text_of(&result), "pushed");
        let refs = git(&work, &["ls-remote", "origin"]).await;
        assert!(refs.contains("refs/heads/feature/x"));
        assert!(!refs.to_ascii_lowercase().contains("gd/session/"));

        git(&work, &["checkout", "-q", "--detach"]).await;
        // The push itself may fail for a non-guard reason (no branch to publish), so the
        // guard's own verdict is asserted directly.
        assert!(ensure_head_not_publishing_branch(&work).await.is_ok());
        if let Err(error) = h
            .push(Parameters(PushArgs {
                branch: None,
                remote: None,
                set_upstream: true,
            }))
            .await
        {
            assert!(!error.message.contains("reserved for agent sessions"));
        }
        assert!(!git(&work, &["ls-remote", "origin"])
            .await
            .to_ascii_lowercase()
            .contains("gd/session/"));
    }

    /// A HEAD git can't read refuses rather than pass as detached: `ref: refs/heads/`
    /// with no name makes `symbolic-ref -q HEAD` exit 128 (measured, git 2.51.1).
    #[tokio::test]
    async fn session_publish_guard_refuses_an_unreadable_head() {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-session-publish-head-")
            .tempdir()
            .expect("create temp dir");
        let work = dir.path().to_string_lossy().into_owned();
        git(&work, &["init", "-q", "-b", "main"]).await;
        std::fs::write(dir.path().join(".git").join("HEAD"), "ref: refs/heads/\n").unwrap();
        assert!(
            crate::git::branches::current_branch_name(&work)
                .await
                .is_err(),
            "fixture: HEAD is unreadable"
        );

        assert!(ensure_head_not_publishing_branch(&work).await.is_err());
    }

    /// A bare origin, a teammate's `work` clone, and the clone the handler binds to —
    /// in which the user has PUSHED a commit the teammate then force-pushed away.
    /// That push is what arms the trap: it writes the commit into the clone's
    /// `refs/remotes/origin/main` reflog, which is where fork-point finds it.
    async fn vaporize_repo(tag: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-mcp-pull-{tag}-"))
            .tempdir()
            .expect("create temp dir");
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
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["config", "remote.pushDefault", "origin"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;

        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone_dir = dir.path().join("clone");
        let clone = clone_dir.to_string_lossy().into_owned();
        configure(&clone).await;
        git(&clone, &["config", "remote.origin.mirror", "false"]).await;
        git(&clone, &["config", "remote.pushDefault", "origin"]).await;

        // The user commits and PUSHES V.
        std::fs::write(clone_dir.join("v.txt"), "v\n").unwrap();
        git(&clone, &["add", "-A"]).await;
        git(&clone, &["commit", "-qm", "V the victim"]).await;
        git(&clone, &["push", "-q"]).await;

        // The teammate rewrites origin's history over it.
        git(&work, &["fetch", "-q"]).await;
        git(&work, &["reset", "-q", "--hard", "origin/main~1"]).await;
        std::fs::write(work_dir.join("r.txt"), "r\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "teammate rewrite"]).await;
        git(&work, &["push", "-q", "--force"]).await;

        (dir, clone)
    }

    /// A clone that is merely BEHIND its upstream — the rebase pull the guard has to
    /// stay out of the way of.
    async fn behind_repo(tag: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-mcp-pull-{tag}-"))
            .tempdir()
            .expect("create temp dir");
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
        git(&work, &["config", "remote.origin.mirror", "false"]).await;
        git(&work, &["config", "remote.pushDefault", "origin"]).await;
        git(&work, &["push", "-q", "-u", "origin", "main"]).await;

        git(
            &root,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        configure(&clone).await;

        // Upstream moves ahead; the clone has nothing of its own.
        std::fs::write(work_dir.join("b.txt"), "b\n").unwrap();
        git(&work, &["add", "-A"]).await;
        git(&work, &["commit", "-qm", "upstream work"]).await;
        git(&work, &["push", "-q"]).await;

        (dir, clone)
    }

    /// The MCP caller is an agent, so the guard's refusal has to arrive as readable
    /// TEXT it can act on — not an error — and the repo must be exactly as it was.
    #[tokio::test]
    async fn pull_rebase_guard_reports_the_dropped_commits_as_text() {
        let (_dir, clone) = vaporize_repo("report").await;
        let before = git(&clone, &["rev-parse", "HEAD"]).await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, false);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: None,
                expected_drop_shas: None,
            }))
            .await
            .expect("the guard's question is this call's output, not a failure");
        let text = text_of(&result);

        let victim = git(&clone, &["rev-parse", "--short=7", "HEAD"]).await;
        let victim = victim.trim();
        assert!(
            text.contains("would drop 1 commit that origin/main no longer contains"),
            "{text}"
        );
        assert!(
            text.contains(&format!("{victim} V the victim — T")),
            "every dropped commit is named `sha7 subject — author`: {text}"
        );
        assert!(
            text.contains("Your branch and working tree are untouched"),
            "{text}"
        );
        assert!(text.contains("keep: the commits are replayed"), "{text}");
        assert!(
            text.contains("drop: the commits leave the branch"),
            "{text}"
        );
        assert!(
            text.contains(&format!(
                r#"pull {{"mode": "rebase", "decision": "keep", "expectedDropShas": ["{victim}"]}}"#
            )),
            "the re-call must be copyable, echo included: {text}"
        );
        assert!(
            text.contains(&format!(
                r#"pull {{"mode": "rebase", "decision": "drop", "expectedDropShas": ["{victim}"]}}"#
            )),
            "{text}"
        );

        assert_eq!(git(&clone, &["rev-parse", "HEAD"]).await, before);
        assert_eq!(
            subjects(&clone).await,
            vec!["V the victim", "base"],
            "the refusal touched nothing"
        );
        assert!(git(&clone, &["status", "--porcelain"])
            .await
            .trim()
            .is_empty());
    }

    /// The at-risk commit as the guard's report would print it — what an answering
    /// call has to echo back.
    async fn at_risk_sha(repo: &str) -> String {
        git(repo, &["rev-parse", "--short=7", "HEAD"])
            .await
            .trim()
            .to_string()
    }

    /// Keeping replays the commit on top of the new upstream tip. It rewrites nothing
    /// away, so it stays at the pull tool's own tier (no --allow-destructive).
    #[tokio::test]
    async fn pull_rebase_decision_keep_replays_the_commit() {
        let (_dir, clone) = vaporize_repo("keep").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, false);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("keep".into()),
                expected_drop_shas: Some(vec![at_risk_sha(&clone).await]),
            }))
            .await
            .expect("keeping rebases cleanly");
        assert_eq!(
            text_of(&result),
            "pulled with rebase; kept 1 commit origin/main no longer contains (replayed on top \
             of its new tip)"
        );
        assert_eq!(
            subjects(&clone).await,
            vec!["V the victim", "teammate rewrite", "base"]
        );
    }

    /// Keep lands what the app's Keep lands: rebased from the new tip, so a commit the
    /// rewritten upstream re-applied is skipped instead of conflicting with a later edit.
    #[tokio::test]
    async fn pull_rebase_decision_keep_lands_what_the_apps_keep_lands() {
        async fn reapplied(tag: &str) -> (tempfile::TempDir, String) {
            let (dir, clone) = vaporize_repo(tag).await;
            let work_dir = dir.path().join("work");
            let work = work_dir.to_string_lossy().into_owned();
            std::fs::write(work_dir.join("v.txt"), "v\n").unwrap();
            git(&work, &["add", "-A"]).await;
            git(&work, &["commit", "-qm", "V again"]).await;
            std::fs::write(work_dir.join("v.txt"), "w\n").unwrap();
            git(&work, &["commit", "-qam", "edit v"]).await;
            git(&work, &["push", "-q"]).await;
            (dir, clone)
        }
        let want = vec!["edit v", "V again", "teammate rewrite", "base"];

        let (_dir, clone) = reapplied("keep-twin-mcp").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, false);
        h.pull(Parameters(PullArgs {
            mode: Some("rebase".into()),
            decision: Some("keep".into()),
            expected_drop_shas: Some(vec![at_risk_sha(&clone).await]),
        }))
        .await
        .expect("keeping rebases cleanly");
        assert_eq!(subjects(&clone).await, want, "MCP keep");

        // The app's Keep (usePullDropGuard.tsx): keepBase = newTip, dropBase = forkPoint.
        let (_gdir, gui) = reapplied("keep-twin-gui").await;
        let g = GitDesktopMcp::with_options(gui.clone(), false, false, true, false);
        let drop =
            match crate::git::remote::git_pull_core(&g.state, gui.clone(), "rebase".into()).await {
                Err(AppError::PullRebaseWouldDrop(drop)) => drop,
                other => panic!("expected the guard's question, got {other:?}"),
            };
        crate::git::pull_guard::git_pull_rebase_decided_core(
            &g.state,
            gui.clone(),
            drop.branch.clone(),
            "keep".into(),
            drop.new_tip.clone(),
            drop.new_tip.clone(),
            drop.fork_point.clone(),
            drop.branch_tip.clone(),
        )
        .await
        .expect("the app's keep rebases cleanly");
        assert_eq!(subjects(&gui).await, want, "app keep");
    }

    /// Dropping is the answer that rewrites commits away, so it needs the destructive
    /// tier — and with it, the commit really does leave the branch.
    #[tokio::test]
    async fn pull_rebase_decision_drop_removes_the_commit_once_the_tier_is_granted() {
        let (_dir, clone) = vaporize_repo("drop").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: Some(vec![at_risk_sha(&clone).await]),
            }))
            .await
            .expect("dropping rebases cleanly");
        assert_eq!(
            text_of(&result),
            "pulled with rebase; dropped 1 commit origin/main replaced (recorded in Operation \
             history)"
        );
        assert_eq!(subjects(&clone).await, vec!["teammate rewrite", "base"]);
        assert!(
            crate::oplog::git_oplog_list(clone.clone())
                .await
                .expect("the journal must be readable")
                .iter()
                .any(|e| e.op == "pull_rebase_drop"),
            "the destructive answer is the one the journal records"
        );
    }

    /// The tier is checked BEFORE the pull runs: a refused drop never fetches, and the
    /// commit it was aimed at is still on the branch. The echo is well-formed here, so
    /// the refusal can only be the tier's.
    #[tokio::test]
    async fn pull_rebase_decision_drop_is_refused_without_the_destructive_tier() {
        let (_dir, clone) = vaporize_repo("drop-gated").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, false);

        let err = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: Some(vec![at_risk_sha(&clone).await]),
            }))
            .await
            .expect_err("dropping commits needs the destructive tier");
        assert!(
            err.to_string().contains("--allow-destructive"),
            "got: {err}"
        );
        assert_eq!(subjects(&clone).await, vec!["V the victim", "base"]);
    }

    /// An answer with no echoed shas is refused at the boundary — before the pull —
    /// and told what to send. Consent has to name what it is consenting to.
    #[tokio::test]
    async fn pull_refuses_an_answer_that_echoes_no_shas() {
        let (_dir, clone) = vaporize_repo("no-echo").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

        let err = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: None,
            }))
            .await
            .expect_err("an answer must name the commits it answers about");
        assert!(err.to_string().contains("expectedDropShas"), "got: {err}");
        assert_eq!(subjects(&clone).await, vec!["V the victim", "base"]);
    }

    /// The echo counts have to agree: an answer written against a two-commit report
    /// never lands on a one-commit verdict, whichever way the set moved.
    #[tokio::test]
    async fn pull_refuses_an_echo_whose_count_disagrees() {
        let (_dir, clone) = vaporize_repo("echo-count").await;
        let victim = at_risk_sha(&clone).await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: Some(vec![victim.clone(), "9999999".into()]),
            }))
            .await
            .expect("a changed set is a question, not a failure");
        let text = text_of(&result);
        assert!(
            text.starts_with("The at-risk commits changed since the report you answered"),
            "{text}"
        );
        assert!(
            text.contains(&format!("{victim} V the victim — T")),
            "the fresh report has to come back with it: {text}"
        );
        assert_eq!(
            subjects(&clone).await,
            vec!["V the victim", "base"],
            "a refused answer changes nothing"
        );
    }

    /// A prefix that names none of the fresh commits is refused the same way — the
    /// count alone can agree while the commits behind it are different ones.
    #[tokio::test]
    async fn pull_refuses_an_echoed_sha_that_matches_nothing() {
        let (_dir, clone) = vaporize_repo("echo-miss").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: Some(vec!["dead".into()]),
            }))
            .await
            .expect("a changed set is a question, not a failure");
        let text = text_of(&result);
        assert!(
            text.starts_with("The at-risk commits changed since the report you answered"),
            "{text}"
        );
        assert_eq!(subjects(&clone).await, vec!["V the victim", "base"]);
    }

    /// A malformed echo is an argument error, not an upstream that moved: saying "the
    /// commits changed" there would blame the wrong thing.
    #[tokio::test]
    async fn pull_refuses_a_non_hex_echoed_sha() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, true, true);

        let err = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("keep".into()),
                expected_drop_shas: Some(vec!["not-a-sha".into()]),
            }))
            .await
            .expect_err("only a sha can name a commit");
        assert!(err.to_string().contains("hex characters"), "got: {err}");
    }

    /// A decision on a rebase pull with nothing at risk is a no-op, and says so — an
    /// agent that re-calls with an answer must not be left guessing whether it applied.
    #[tokio::test]
    async fn pull_reports_when_no_decision_was_needed() {
        let (_dir, clone) = behind_repo("no-decision").await;
        let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

        let result = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("drop".into()),
                expected_drop_shas: Some(vec!["1111111".into()]),
            }))
            .await
            .expect("a clean rebase pull is unaffected by the guard");
        assert_eq!(
            text_of(&result),
            "pulled — no decision was needed (the rebase guard found nothing at risk)"
        );
        assert_eq!(subjects(&clone).await, vec!["upstream work", "base"]);
    }

    /// Only a rebase-mode pull ever runs the guard, so only it can report on what the
    /// guard found. Merge and fast-forward answer for themselves: the question was
    /// never asked, and claiming "nothing at risk" would be a verdict nobody reached.
    #[tokio::test]
    async fn pull_says_a_non_rebase_pull_never_consulted_the_guard() {
        for mode in [None, Some("merge".to_string())] {
            let tag = format!("no-guard-{}", mode.as_deref().unwrap_or("ff"));
            let (_dir, clone) = behind_repo(&tag).await;
            let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, true);

            let result = h
                .pull(Parameters(PullArgs {
                    mode,
                    decision: Some("drop".into()),
                    expected_drop_shas: Some(vec!["1111111".into()]),
                }))
                .await
                .expect("the answer is unused, not an error");
            assert_eq!(
                text_of(&result),
                "pulled — this wasn't a rebase-mode pull, so the guard never ran and your answer \
                 was not used."
            );
            assert_eq!(subjects(&clone).await, vec!["upstream work", "base"]);
        }
    }

    /// Every pull with nothing at risk keeps its old one-word result — the
    /// fast-forward default, an explicit merge, and a clean rebase alike.
    #[tokio::test]
    async fn pulls_with_nothing_at_risk_are_unchanged() {
        for mode in [None, Some("merge".to_string()), Some("rebase".to_string())] {
            let tag = mode.clone().unwrap_or_else(|| "ff".into());
            let (_dir, clone) = behind_repo(&tag).await;
            let h = GitDesktopMcp::with_options(clone.clone(), false, false, true, false);

            let result = h
                .pull(Parameters(PullArgs {
                    mode,
                    decision: None,
                    expected_drop_shas: None,
                }))
                .await
                .expect("a clone that is merely behind pulls cleanly");
            assert_eq!(text_of(&result), "pulled");
            assert_eq!(subjects(&clone).await, vec!["upstream work", "base"]);
        }
    }

    /// A decision word the guard doesn't take is refused at the boundary, before any
    /// git runs — silently ignoring it would look like the answer was applied.
    #[tokio::test]
    async fn pull_refuses_an_unknown_decision_word() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, true, true);

        let err = h
            .pull(Parameters(PullArgs {
                mode: Some("rebase".into()),
                decision: Some("vaporize".into()),
                expected_drop_shas: Some(vec!["1111111".into()]),
            }))
            .await
            .expect_err("only keep and drop decide anything");
        assert!(
            err.to_string().contains("unknown pull decision"),
            "got: {err}"
        );
    }

    /// With the gates OPEN, a gd/session/* target is still refused BEFORE any git runs —
    /// delete_branch, rename_branch, delete_remote_branch, checkout_branch.
    #[tokio::test]
    async fn branch_tools_refuse_session_branch_when_gated_open() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, true, true);

        let err = h
            .delete_branch(Parameters(delete_args("gd/session/xyz")))
            .await
            .expect_err("session branch delete should be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);

        let err = h
            .rename_branch(Parameters(RenameBranchArgs {
                from: "gd/session/xyz".into(),
                to: "renamed".into(),
            }))
            .await
            .expect_err("session branch rename should be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);

        let err = h
            .delete_remote_branch(Parameters(DeleteRemoteBranchArgs {
                remote: "origin".into(),
                name: "gd/session/xyz".into(),
            }))
            .await
            .expect_err("session remote branch delete should be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);

        let err = h
            .checkout_branch(Parameters(BranchNameArgs {
                name: "gd/session/xyz".into(),
            }))
            .await
            .expect_err("session branch checkout should be refused");
        assert!(
            err.to_string().contains("reserved for agent sessions"),
            "got: {err}"
        );
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        for name in ["GD/Session/xyz", "gd/session/xyz"] {
            let refusals = [
                h.delete_branch(Parameters(delete_args(name))).await,
                h.rename_branch(Parameters(RenameBranchArgs {
                    from: name.into(),
                    to: "renamed".into(),
                }))
                .await,
                h.rename_branch(Parameters(RenameBranchArgs {
                    from: "feature/x".into(),
                    to: name.into(),
                }))
                .await,
                h.delete_remote_branch(Parameters(DeleteRemoteBranchArgs {
                    remote: "origin".into(),
                    name: name.into(),
                }))
                .await,
                h.checkout_branch(Parameters(BranchNameArgs { name: name.into() }))
                    .await,
                h.create_branch(Parameters(CreateBranchArgs {
                    name: name.into(),
                    checkout: false,
                    from: None,
                    no_track: false,
                }))
                .await,
                h.push(Parameters(PushArgs {
                    branch: Some(name.into()),
                    remote: None,
                    set_upstream: false,
                }))
                .await,
            ];
            for (tool, result) in [
                "delete_branch",
                "rename_branch from",
                "rename_branch to",
                "delete_remote_branch",
                "checkout_branch",
                "create_branch",
                "push",
            ]
            .into_iter()
            .zip(refusals)
            {
                let err = result.expect_err(tool);
                assert!(
                    err.to_string().contains("reserved for agent sessions"),
                    "{tool} {name}: {err}"
                );
                assert_eq!(
                    err.code,
                    rmcp::model::ErrorCode::INVALID_PARAMS,
                    "{tool} {name}: {err}"
                );
            }
        }
    }

    /// While a GitDesktop promote holds its window, the branch, stash and history tools
    /// refuse with the promote named and the repo untouched; once it ends, they run.
    #[tokio::test]
    async fn branch_stash_and_history_tools_refuse_during_a_worktree_promote() {
        use crate::git::promote_marker::{self as promote, TestRootOverride};

        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-promote-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q", "-b", "main"]).await;
        configure(&repo_s).await;
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "seed"]).await;
        git(&repo_s, &["branch", "feature"]).await;
        std::fs::write(repo.join("a.txt"), "a\nwip\n").unwrap();
        let head = git(&repo_s, &["rev-parse", "HEAD"]).await;

        let _root = TestRootOverride::set(&repo_s, &dir.path().join("markers"));
        let token = promote::begin(&repo_s, "feature")
            .await
            .expect("the gate is free")
            .expect("and the promote is marked");

        let h = GitDesktopMcp::with_options(repo_s.clone(), false, false, true, true);
        let refusals = [
            h.checkout_branch(Parameters(BranchNameArgs {
                name: "feature".into(),
            }))
            .await
            .expect_err("checkout refuses mid-promote"),
            h.create_branch(Parameters(CreateBranchArgs {
                name: "fresh".into(),
                checkout: true,
                from: None,
                no_track: false,
            }))
            .await
            .expect_err("create-and-checkout refuses mid-promote"),
            h.rename_branch(Parameters(RenameBranchArgs {
                from: "feature".into(),
                to: "renamed".into(),
            }))
            .await
            .expect_err("rename refuses mid-promote"),
            h.delete_branch(Parameters(delete_args("feature")))
                .await
                .expect_err("delete refuses mid-promote"),
            h.stash_push(Parameters(StashPushArgs {
                paths: Vec::new(),
                literal: true,
            }))
            .await
            .expect_err("stash refuses mid-promote"),
            h.stash_pop()
                .await
                .expect_err("stash pop refuses mid-promote"),
            h.undo_last_commit(Parameters(UndoLastCommitArgs {
                expected_head: None,
            }))
            .await
            .expect_err("undo refuses mid-promote"),
            h.reset_to_commit(Parameters(ShaArgs {
                sha: head.trim().to_string(),
            }))
            .await
            .expect_err("reset refuses mid-promote"),
            h.pull(Parameters(PullArgs {
                mode: None,
                decision: None,
                expected_drop_shas: None,
            }))
            .await
            .expect_err("pull refuses mid-promote"),
            h.stash_apply(Parameters(StashApplyArgs { index: 0 }))
                .await
                .expect_err("stash apply refuses mid-promote"),
            h.drop_stash(Parameters(StashShaArgs {
                sha: "a".repeat(40),
            }))
            .await
            .expect_err("stash drop refuses mid-promote"),
            h.merge_branch(Parameters(MergeBranchArgs {
                branch: "feature".into(),
                squash: false,
                no_ff: false,
                strategy: None,
            }))
            .await
            .expect_err("merge refuses mid-promote"),
            h.rebase_branch(Parameters(RebaseBranchArgs {
                onto: "feature".into(),
            }))
            .await
            .expect_err("rebase refuses mid-promote"),
            h.revert_commit(Parameters(MainlineShaArgs {
                sha: head.trim().to_string(),
                mainline: None,
            }))
            .await
            .expect_err("revert refuses mid-promote"),
            h.cherry_pick(Parameters(MainlineShaArgs {
                sha: head.trim().to_string(),
                mainline: None,
            }))
            .await
            .expect_err("cherry-pick refuses mid-promote"),
        ];
        assert_eq!(refusals.len(), 15, "every gated tool is exercised");
        for err in refusals {
            assert!(
                err.to_string().contains(
                    "A GitDesktop worktree promote is checking out feature in the main \
                     workspace — retry in a few seconds."
                ),
                "got: {err}"
            );
        }
        assert_eq!(
            git(&repo_s, &["branch", "--show-current"]).await.trim(),
            "main"
        );
        assert_eq!(
            git(
                &repo_s,
                &["branch", "--list", "feature", "fresh", "renamed"]
            )
            .await
            .split_whitespace()
            .collect::<Vec<_>>(),
            vec!["feature"],
            "nothing was created, renamed, or deleted"
        );
        assert_eq!(
            git(&repo_s, &["rev-parse", "HEAD"]).await,
            head,
            "HEAD never moved"
        );
        assert!(
            git(&repo_s, &["stash", "list"]).await.trim().is_empty(),
            "nothing was stashed"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("a.txt")).unwrap(),
            "a\nwip\n",
            "and the working tree kept its change"
        );

        // A plain create moves no HEAD, so it runs through the window.
        h.create_branch(Parameters(CreateBranchArgs {
            name: "side".into(),
            checkout: false,
            from: None,
            no_track: false,
        }))
        .await
        .expect("a create without checkout is not gated");

        promote::end(token);
        // Polled: on Linux a released flock can read held for a moment while a
        // concurrently spawned child still carries it into its exec.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match h
                .checkout_branch(Parameters(BranchNameArgs {
                    name: "feature".into(),
                }))
                .await
            {
                Ok(_) => break,
                Err(err) => {
                    assert!(
                        err.to_string().contains("worktree promote")
                            && std::time::Instant::now() < deadline,
                        "the checkout runs once the promote ends: {err}"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            }
        }
        assert_eq!(
            git(&repo_s, &["branch", "--show-current"]).await.trim(),
            "feature"
        );
    }
}
