//! Forge remote-WRITE tools (opt-in via `--allow-remote-write`).
//!
//! REAL, publicly visible writes, routed through `crate::forge::forge_*`, which
//! dispatches by the repo's git host (GitHub `gh`, GitLab `glab`, Bitbucket a stored
//! token). Coverage varies by provider; the forge layer returns an actionable error
//! where a provider can't do the thing rather than failing silently.
//!
//! Gated on `allow_remote_write` ([`GitDesktopMcp::ensure_remote_write`]) — a SEPARATE
//! opt-in from `--allow-write`; enabling one never grants the other. A tool is annotated
//! destructive when it can drop state the caller never named, OR when its outcome isn't
//! trivially recoverable: the set-style tools whose payload REPLACES a whole collection
//! or clears a field by omission (`request_reviewers`, `set_issue_assignees`,
//! `set_pull_request_assignees`, `set_issue_milestone`) fall in the first class,
//! `merge_pull_request` and `update_release` in the second.

use std::collections::HashMap;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::{schemars, tool, tool_router, ErrorData as McpError};

use super::{app_err, json_result, GitDesktopMcp, NumberArg, RunIdArg, GD_COMMENT_FOOTER};
use crate::error::{AppError, AppResult};

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateIssueArgs {
    /// The issue title.
    title: String,
    /// Optional issue body (markdown). Defaults to empty.
    #[serde(default)]
    body: String,
    /// Optional labels to apply by name. On GitHub an unknown name (letter case counts)
    /// is refused and the issue isn't created; create a missing one with create_label.
    #[serde(default)]
    labels: Vec<String>,
    /// Optional assignees to apply by login (must have repo access).
    #[serde(default)]
    assignees: Vec<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommentIssueArgs {
    /// The issue number.
    number: u64,
    /// The comment body (markdown).
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CloseIssueArgs {
    /// The issue number.
    number: u64,
    /// Close reason: "completed" (default; also used when empty) or "not_planned". Any
    /// other value is refused.
    #[serde(default)]
    reason: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ReopenIssueArgs {
    /// The issue number.
    number: u64,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommentPullRequestArgs {
    /// The pull request number.
    number: u64,
    /// The comment body (markdown).
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreatePullRequestArgs {
    /// The base branch the PR merges INTO (e.g. "main").
    base: String,
    /// The head branch the PR merges FROM. It is pushed to origin first.
    head: String,
    /// The PR title.
    title: String,
    /// Optional PR body (markdown). Defaults to empty.
    #[serde(default)]
    body: String,
    /// Open as a draft. Defaults to false.
    #[serde(default)]
    draft: bool,
    /// Optional labels by name (GitHub/GitLab only; Bitbucket PRs have none). On GitHub an
    /// unknown label name is refused, not created (see the tool description).
    #[serde(default)]
    labels: Option<Vec<String>>,
    /// Optional assignees by login (GitHub/GitLab only; Bitbucket PRs have none).
    #[serde(default)]
    assignees: Option<Vec<String>>,
    /// Optional reviewers by login (Bitbucket only at create time; GitHub/GitLab reject
    /// a non-empty list here — request them after creation via request_reviewers).
    #[serde(default)]
    reviewers: Option<Vec<String>>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct MergePullRequestArgs {
    /// The pull request number.
    number: u64,
    /// Merge strategy: "merge" (default), "squash", "rebase" (GitHub only), or
    /// "fast_forward" (Bitbucket only); a forge refuses a strategy it does not support.
    #[serde(default)]
    strategy: Option<String>,
    /// Delete the head branch after merging. Defaults to false.
    #[serde(default)]
    delete_branch: bool,
    /// The title of the commit this merge writes: the squash commit when strategy is
    /// squash, the merge commit otherwise. Omit it and commit_body to keep the forge's
    /// default message. A title without a body writes a title-only message (the forge's
    /// default body is not kept). A GitHub branch that requires a merge queue ignores a
    /// custom message. On GitLab the project's settings decide which commits
    /// the merge writes: a squash commit when strategy is squash or the project always
    /// squashes, unless the project never squashes (then there is no squash commit and a
    /// message for one is refused), and a merge commit unless the project fast-forwards.
    /// To word the squash commit of a project that always squashes, pass strategy
    /// squash. A message for a commit the merge will not write is refused before
    /// anything is merged.
    /// On GitHub and GitLab it needs expected_head_sha.
    #[serde(default)]
    commit_title: Option<String>,
    /// The body of that commit; needs commit_title.
    #[serde(default)]
    commit_body: Option<String>,
    /// Strategy squash on GitLab only: the title of the merge commit, written on top of
    /// the squash commit (or alone when the project never squashes). A fast-forward
    /// project writes no merge commit, so it refuses this before anything is merged, as
    /// GitHub and Bitbucket do. A title without a body writes a title-only message.
    /// It needs expected_head_sha.
    #[serde(default)]
    merge_commit_title: Option<String>,
    /// The body of that merge commit; needs merge_commit_title.
    #[serde(default)]
    merge_commit_body: Option<String>,
    /// The head commit the merge is for: the headSha that get_pull_request returned. Required
    /// with commit_title or merge_commit_title on GitHub and GitLab, where the merge is refused
    /// if the pull request's head has moved. Without a message GitLab still checks it and GitHub
    /// does not. Bitbucket ignores it.
    #[serde(default)]
    expected_head_sha: Option<String>,
}

/// Maps the tool's four message fields onto the merge's two slots: a squash's
/// `commit_*` pair words the squash commit, any other strategy's the merge commit, and
/// only a squash takes a second (merge-commit) pair. A body always needs its title.
fn merge_messages_from(
    strategy: &str,
    commit_title: Option<String>,
    commit_body: Option<String>,
    merge_commit_title: Option<String>,
    merge_commit_body: Option<String>,
) -> AppResult<crate::forge::MergeMessages> {
    const BODY_NEEDS_TITLE: &str = "commit_body needs commit_title (and merge_commit_body needs merge_commit_title): a custom commit message always carries its title.";
    let pair = |title: Option<String>, body: Option<String>| match (title, body) {
        (None, None) => Ok(None),
        (None, Some(_)) => Err(AppError::InvalidArgument(BODY_NEEDS_TITLE.into())),
        (Some(title), body) => Ok(Some(crate::forge::MergeMessage {
            title,
            body: body.unwrap_or_default(),
        })),
    };
    let commit = pair(commit_title, commit_body)?;
    let merge_commit = pair(merge_commit_title, merge_commit_body)?;
    if strategy == "squash" {
        return Ok(crate::forge::MergeMessages {
            squash: commit,
            merge: merge_commit,
        });
    }
    if merge_commit.is_some() {
        return Err(AppError::InvalidArgument(
            "merge_commit_title and merge_commit_body apply only to a squash merge on GitLab, where a merge commit is written on top of the squash commit."
                .into(),
        ));
    }
    Ok(crate::forge::MergeMessages {
        squash: None,
        merge: commit,
    })
}

/// The close confirmation reports what the close did, never the argument: a GitLab
/// close records no reason, and an issue already closed was not written to.
fn close_issue_reply(number: u64, outcome: crate::forge::IssueCloseOutcome) -> serde_json::Value {
    use crate::forge::IssueCloseOutcome;
    let (status, recorded) = match outcome {
        IssueCloseOutcome::Closed(recorded) => ("closed", recorded),
        IssueCloseOutcome::AlreadyClosed => ("already_closed", None),
    };
    serde_json::json!({
        "issue": number,
        "status": status,
        "reason": recorded.map(crate::forge::CloseReason::as_api_str),
    })
}

/// The reopen confirmation reports what the reopen did: an issue already open was
/// not written to.
fn reopen_issue_reply(number: u64, outcome: crate::forge::IssueReopenOutcome) -> serde_json::Value {
    let status = match outcome {
        crate::forge::IssueReopenOutcome::Reopened => "open",
        crate::forge::IssueReopenOutcome::AlreadyOpen => "already_open",
    };
    serde_json::json!({ "issue": number, "status": status })
}

/// The tool's `expected_head_sha` as the merge reads it: a blank value is no head, so
/// whitespace never reaches GitLab as one; any other value passes unchanged.
fn mcp_expected_head(raw: Option<String>) -> Option<String> {
    raw.filter(|s| !s.trim().is_empty())
}

/// A custom message on GitHub (`provider` None) or GitLab needs `expected_head_sha`,
/// refused here in the tool's own terms before anything is sent. With a custom message,
/// a GitHub `expected_head_sha` must also be a full 40-character commit id.
fn mcp_merge_head_refusal(
    provider: Option<crate::forge::model::Provider>,
    messages: &crate::forge::MergeMessages,
    expected_head_sha: Option<&str>,
) -> AppResult<()> {
    let has_message = messages.squash.is_some() || messages.merge.is_some();
    let has_head = expected_head_sha.is_some_and(|s| !s.trim().is_empty());
    if has_message && !has_head && provider != Some(crate::forge::model::Provider::Bitbucket) {
        return Err(AppError::InvalidArgument(
            "A custom commit message needs expected_head_sha on GitHub and GitLab: pass the headSha that get_pull_request returned, so the message can only land on the commits you read."
                .into(),
        ));
    }
    if has_message
        && provider.is_none()
        && expected_head_sha.is_some_and(|s| !crate::github::pr::is_github_head_oid(s))
    {
        return Err(AppError::InvalidArgument(
            "expected_head_sha must be a full 40-character commit id on GitHub: pass the headSha that get_pull_request returned, so the message can only land on the commits you read."
                .into(),
        ));
    }
    Ok(())
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct UpdatePullRequestArgs {
    /// The pull request number.
    number: u64,
    /// New title. Omit to keep the current title.
    #[serde(default)]
    title: Option<String>,
    /// New body (markdown). Omit to keep the current body.
    #[serde(default)]
    body: Option<String>,
    /// New base branch. Omit to keep. A stacked GitHub PR's base can't change while
    /// stacked — dissolve its stack first.
    #[serde(default)]
    base: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreatePullRequestStackArgs {
    /// The pull request numbers, ordered BOTTOM→TOP (at least two).
    pull_requests: Vec<u64>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct AddToPullRequestStackArgs {
    /// The stack's number, from a member PR's `stack.id` (get_pull_request).
    stack_number: u64,
    /// The pull request numbers to append on top, ordered BOTTOM→TOP.
    pull_requests: Vec<u64>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct StackNumberArg {
    /// The stack's number, from a member PR's `stack.id` (get_pull_request).
    stack_number: u64,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetPullRequestDraftArgs {
    /// The pull request number.
    number: u64,
    /// True to mark it a draft, false to mark it ready. Works both ways on all three
    /// providers (Bitbucket PUT, GitLab `glab mr update`, GitHub `gh pr ready [--undo]`).
    draft: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct RequestReviewersArgs {
    /// The pull request number.
    number: u64,
    /// The FULL desired reviewer set, by login. This replaces the current reviewers
    /// (an empty list clears them); it is not additive.
    reviewers: Vec<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct EditLabelsArgs {
    /// "pr" or "issue" — which kind of item `number` refers to.
    kind: String,
    /// The pull request or issue number.
    number: u64,
    /// Labels to add, by name, matched exactly (letter case included); an unknown name is
    /// refused (see list_labels; create a missing one with create_label).
    #[serde(default)]
    add: Vec<String>,
    /// Labels to remove, by name, matched exactly; an unknown name is refused.
    #[serde(default)]
    remove: Vec<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateLabelArgs {
    /// The label name; surrounding whitespace is trimmed.
    name: String,
    /// The label color: exactly six hex digits without a leading '#', e.g. "d73a4a".
    color: String,
    /// Optional description of what the label is for; a blank one is dropped.
    #[serde(default)]
    description: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetAssigneesArgs {
    /// The issue or pull request number.
    number: u64,
    /// The FULL desired assignee set, by login. This replaces the current assignees
    /// (an empty list clears them); it is not additive.
    assignees: Vec<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ReplyToReviewThreadArgs {
    /// The pull request number the thread belongs to.
    number: u64,
    /// The review thread id (as carried by list_pull_request_comments' review_threads).
    thread_id: String,
    /// The reply body (markdown). A "Posted by GitDesktop" attribution footer is
    /// appended automatically.
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ResolveReviewThreadArgs {
    /// The pull request number the thread belongs to.
    number: u64,
    /// The review thread id (as carried by list_pull_request_comments' review_threads).
    thread_id: String,
    /// True to resolve the thread, false to unresolve it.
    resolved: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DispatchWorkflowArgs {
    /// The workflow to dispatch (id or file name, e.g. "ci.yml"). GitLab ignores this
    /// (it runs a whole pipeline on the ref); on Bitbucket a non-empty value names a
    /// custom pipeline. Defaults to empty.
    #[serde(default)]
    workflow: String,
    /// The git ref (branch or tag) to run on. Defaults to empty (the provider's default,
    /// typically the default branch).
    #[serde(default, rename = "ref")]
    git_ref: String,
    /// Optional inputs — GitHub workflow_dispatch inputs; GitLab CI/CD variables;
    /// Bitbucket pipeline variables.
    #[serde(default)]
    inputs: HashMap<String, String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateReleaseArgs {
    /// The git tag for the release (e.g. "v1.2.0"). Created if it doesn't exist.
    tag: String,
    /// Optional release title. Defaults to empty (the provider derives one).
    #[serde(default)]
    title: String,
    /// Optional release notes (markdown). Defaults to empty.
    #[serde(default)]
    notes: String,
    /// Create as a draft (GitHub only; GitLab has no draft). Defaults to false.
    #[serde(default)]
    draft: bool,
    /// Mark as a prerelease (GitHub only). Defaults to false.
    #[serde(default)]
    prerelease: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct UpdateReleaseArgs {
    /// The git tag identifying the release to edit.
    tag: String,
    /// New title. Omit to keep the current title.
    #[serde(default)]
    title: Option<String>,
    /// New notes (markdown). Omit to keep the current notes.
    #[serde(default)]
    notes: Option<String>,
    /// New draft state (GitHub only). Omit to keep the current state.
    #[serde(default)]
    draft: Option<bool>,
    /// New prerelease state (GitHub only). Omit to keep the current state.
    #[serde(default)]
    prerelease: Option<bool>,
    /// Whether to also point the release's `latest.json` Tauri updater manifest at
    /// the new notes (GitHub only, and only when the release carries that asset).
    /// Defaults to true, and only applies when `notes` are given; set false to leave
    /// the manifest alone.
    #[serde(default)]
    sync_updater_notes: Option<bool>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateReviewThreadArgs {
    /// The pull request number.
    number: u64,
    /// The repo-relative file path the thread anchors to.
    path: String,
    /// The line number in the file the thread anchors to.
    line: u64,
    /// Which side of the diff: "new" (the added/right side, default) or "old" (the
    /// removed/left side). Empty defaults to "new".
    #[serde(default)]
    side: String,
    /// Optional start line for a multi-line comment range (honored on GitHub and
    /// GitLab; Bitbucket has no range API and anchors at `line`).
    #[serde(default)]
    start_line: Option<u64>,
    /// The comment body (markdown). A "Posted by GitDesktop" attribution footer is
    /// appended automatically.
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct RequestChangesArgs {
    /// The pull request number.
    number: u64,
    /// The blocking review comment (markdown). Defaults to empty.
    #[serde(default)]
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct UpdateIssueArgs {
    /// The issue number.
    number: u64,
    /// New title. Omit to keep the current title.
    #[serde(default)]
    title: Option<String>,
    /// New body (markdown). Omit to keep the current body.
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetIssueMilestoneArgs {
    /// The issue number.
    number: u64,
    /// The milestone to set, as the `number` field of the chosen entry from
    /// list_milestones. Omit (or null) to CLEAR the issue's milestone.
    #[serde(default)]
    milestone: Option<u64>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ReactionArgs {
    /// "issue" or "pr" — which kind of item `number` refers to.
    kind: String,
    /// The issue or pull request number.
    number: u64,
    /// The reaction to add/remove. One of: THUMBS_UP, THUMBS_DOWN, LAUGH, HOORAY,
    /// CONFUSED, HEART, ROCKET, EYES.
    content: String,
    /// Optional comment node id (from the item's comments) to react to a specific
    /// comment instead of the issue/PR body. Omit to react to the body.
    #[serde(default)]
    subject_id: String,
}

/// GitHub's ReactionContent vocabulary — the neutral set both forge arms accept (GitLab
/// maps each onto an award emoji). Validated here so an unknown value is rejected before
/// any network call. Mirrors `github::issue::validate_reaction_content` and gitlab's
/// `reaction_to_award`.
const VALID_REACTIONS: &[&str] = &[
    "THUMBS_UP",
    "THUMBS_DOWN",
    "LAUGH",
    "HOORAY",
    "CONFUSED",
    "HEART",
    "ROCKET",
    "EYES",
];

/// Validate a reaction against [`VALID_REACTIONS`], erroring with the full valid set.
fn validate_reaction(content: &str) -> Result<(), McpError> {
    if VALID_REACTIONS.contains(&content) {
        Ok(())
    } else {
        Err(McpError::invalid_params(
            format!(
                "unknown reaction: {content}. Valid reactions: {}",
                VALID_REACTIONS.join(", ")
            ),
            None,
        ))
    }
}

/// Map the tool's `kind` ("issue"/"pr") to the forge reaction target vocabulary
/// ("issue"/"mr"), erroring on anything else.
fn reaction_target(kind: &str) -> Result<&'static str, McpError> {
    match kind {
        "issue" => Ok("issue"),
        "pr" => Ok("mr"),
        other => Err(McpError::invalid_params(
            format!("kind must be \"issue\" or \"pr\", got: {other}"),
            None,
        )),
    }
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateDiscussionArgs {
    /// The discussion title.
    title: String,
    /// Optional discussion body (markdown). Defaults to empty.
    #[serde(default)]
    body: String,
    /// The category to open the discussion in, by NAME (see list_discussion_categories).
    /// Required — a discussion must have a category.
    category: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommentDiscussionArgs {
    /// The discussion number.
    number: u64,
    /// The comment body (markdown). A "Posted by GitDesktop" attribution footer is
    /// appended automatically.
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct MarkDiscussionAnswerArgs {
    /// The node id of the comment to mark/unmark as the answer (from get_discussion's
    /// `comments[].id`).
    comment_id: String,
    /// True to mark the comment as the answer, false to unmark it. Defaults to true.
    #[serde(default = "default_true")]
    answer: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CloseDiscussionArgs {
    /// The discussion number.
    number: u64,
    /// Close reason: "RESOLVED" (default), "OUTDATED", or "DUPLICATE". Empty defaults
    /// to "RESOLVED".
    #[serde(default)]
    reason: String,
}

/// Tauri's updater manifest, attached to a release as an asset of this exact name.
/// Mirrors `github::release`'s own constant (private to that module) and the
/// frontend's `UPDATER_MANIFEST_NAME`.
const UPDATER_MANIFEST: &str = "latest.json";

/// The notes an updater-manifest sync should carry, or `None` when it must not run.
/// The edit trims the notes and sends empty ones with no notes flag, which leaves the
/// release body untouched, so syncing them would blank a live manifest; `Some(false)`
/// is the caller's opt-out. The text is TRIMMED, matching what the edit wrote.
fn updater_notes_to_sync(notes: Option<&str>, sync: Option<bool>) -> Option<String> {
    if sync == Some(false) {
        return None;
    }
    notes
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
}

/// `create_pull_request`'s result: the PR ref, plus `followup_warning` only when the PR
/// was created but its labels/assignees step failed or timed out (a caveat, not a tool
/// error). "May not have" covers both: a timed-out step may still have landed.
fn pr_create_result(outcome: crate::attachments::PrCreateOutcome) -> serde_json::Value {
    let mut result = serde_json::json!({
        "number": outcome.pr.number,
        "url": outcome.pr.url,
    });
    if let Some(cause) = outcome.followup_error {
        result["followup_warning"] = serde_json::Value::String(format!(
            "The pull request was created, but its labels and assignees may not have been applied: {cause}"
        ));
    }
    result
}

/// The `created_warning` of a create whose reply lacked the item's number or link: the item
/// exists, so an agent looks for it instead of creating a duplicate. None when the id is known.
fn created_warning(noun: &str, id_known: bool) -> Option<String> {
    if id_known {
        return None;
    }
    Some(match noun {
        "release" => "Created the release, but its link couldn't be read. Find it on the \
                      releases page before creating another."
            .to_string(),
        _ => format!(
            "Created the {noun}, but its number couldn't be read. Find it in the list before \
             creating another."
        ),
    })
}

/// `result` with `created_warning` added when there is one, else unchanged.
fn with_created_warning(
    mut result: serde_json::Value,
    warning: Option<String>,
) -> serde_json::Value {
    if let Some(warning) = warning {
        result["created_warning"] = serde_json::Value::String(warning);
    }
    result
}

/// The provider's word for a pull request (`detect_non_github`'s None is GitHub).
fn mcp_pr_noun(provider: Option<crate::forge::model::Provider>) -> &'static str {
    match provider {
        Some(crate::forge::model::Provider::GitLab) => "merge request",
        _ => "pull request",
    }
}

/// [`created_warning`] for a created pull request; a known number detects nothing.
async fn created_pr_warning(repo: &str, number: u64) -> Option<String> {
    if number != 0 {
        return None;
    }
    let provider = crate::forge::detect_non_github(repo).await.map(|(p, _)| p);
    created_warning(mcp_pr_noun(provider), false)
}

/// `detect_non_github` returning None is forge's resilient GitHub default.
async fn on_github(repo: &str) -> bool {
    crate::forge::detect_non_github(repo).await.is_none()
}

/// Each name's label id, from the list first (exact match, letter case included), then from
/// the by-name lookup; Err is the first name neither holds. A listed name with an empty id
/// (GitLab, which edits by name) adds no id and no error.
fn label_ids_for(
    names: &[String],
    listed: &[crate::github::pr::RepoLabel],
    looked_up: &[(&str, Option<String>)],
) -> Result<Vec<String>, String> {
    let mut ids = Vec::new();
    for name in names {
        if let Some(label) = listed.iter().find(|l| &l.name == name) {
            if !label.id.is_empty() {
                ids.push(label.id.clone());
            }
            continue;
        }
        match looked_up.iter().find(|(n, _)| *n == name.as_str()) {
            Some((_, Some(id))) => ids.push(id.clone()),
            _ => return Err(name.clone()),
        }
    }
    Ok(ids)
}

/// On GitHub, refuses a pull request's number ahead of an issue write that addresses
/// the issue by number: GitHub's issue endpoints and `gh issue` act on a pull request
/// too. Close and reopen refuse inside their own state read.
async fn ensure_issue_number(repo: &str, number: u64) -> AppResult<()> {
    if on_github(repo).await {
        crate::github::issue::gh_refuse_pull_request(repo.to_string(), number).await
    } else {
        Ok(())
    }
}

/// GitHub needs only the preserved fields; other providers retain their full view.
async fn pr_title_body_to_preserve(repo: &str, number: u64) -> AppResult<(String, String)> {
    if on_github(repo).await {
        crate::github::pr::gh_pr_title_body(repo.to_string(), number, None).await
    } else {
        let pr = crate::forge::forge_pr_view(repo.to_string(), number, None).await?;
        Ok((pr.title, pr.body))
    }
}

/// GitHub needs only the preserved fields; other providers retain their full view.
async fn issue_title_body_to_preserve(repo: &str, number: u64) -> AppResult<(String, String)> {
    if on_github(repo).await {
        crate::github::issue::gh_issue_title_body(repo.to_string(), number, None).await
    } else {
        let issue = crate::forge::forge_issue_view(repo.to_string(), number, None).await?;
        Ok((issue.title, issue.body))
    }
}

/// Only GitHub uses the node id; other providers retain their full-view validation.
async fn labelable_node_id(repo: &str, target: &str, number: u64) -> AppResult<String> {
    match (target, on_github(repo).await) {
        ("mr", true) => crate::github::pr::gh_pr_node_id(repo.to_string(), number, None).await,
        ("mr", false) => Ok(crate::forge::forge_pr_view(repo.to_string(), number, None)
            .await?
            .id),
        (_, true) => crate::github::issue::gh_issue_node_id(repo.to_string(), number, None).await,
        (_, false) => Ok(
            crate::forge::forge_issue_view(repo.to_string(), number, None)
                .await?
                .id,
        ),
    }
}

/// Point a just-edited release's updater manifest at `notes`, mirroring the in-app
/// editor's gate: GitHub only, and only when the release ships a `latest.json` asset.
/// `None` = a gate skipped it, `Some(Err)` = a ready-to-report sentence for the caller
/// to disclose alongside the successful edit (each failure arm words its own, so
/// neither asserts a manifest exists when that is what went unverified). `current` is
/// the pre-edit release read when the tool already needed one — an edit can't change
/// the asset list.
async fn sync_release_updater_notes(
    repo: &str,
    tag: &str,
    notes: &str,
    current: Option<&crate::github::release::ReleaseDetails>,
) -> Option<Result<(), String>> {
    // `detect_non_github` returning None IS the GitHub arm (forge's resilient
    // default); GitLab/Bitbucket releases carry no Tauri updater manifest.
    if crate::forge::detect_non_github(repo).await.is_some() {
        return None;
    }
    let fetched;
    let release = match current {
        Some(r) => r,
        None => {
            match crate::forge::forge_release_view(repo.to_string(), tag.to_string()).await {
                Ok(r) => {
                    fetched = r;
                    &fetched
                }
                // Can't tell whether a manifest is attached — report rather than
                // let silence read as "this release has none".
                Err(e) => {
                    return Some(Err(format!(
                        "The release was updated, but whether it carries a \
                         {UPDATER_MANIFEST} updater manifest could not be checked: {e}"
                    )))
                }
            }
        }
    };
    if !release.assets.iter().any(|a| a.name == UPDATER_MANIFEST) {
        return None;
    }
    Some(
        crate::github::release::gh_release_sync_updater_notes(repo, tag, notes)
            .await
            .map_err(|e| {
                format!(
                    "The release was updated, but its {UPDATER_MANIFEST} updater manifest \
                     may not have been: {e}"
                )
            }),
    )
}

#[tool_router(router = write_forge_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    #[tool(
        description = "Create a real issue in the bound repository's forge (GitHub or GitLab, per \
                       its remote; Bitbucket issues aren't supported — its native tracker is \
                       deprecated; for a repo with a linked Jira project, use create_jira_issue \
                       instead), under the authenticated forge user. NOT reversible without \
                       deleting it. Optional labels/assignees are applied by name/login; create \
                       a missing label with create_label first. On GitHub every label name must \
                       match an existing label exactly, letter case included: an unknown name is \
                       refused and nothing is created. Returns the \
                       created issue ref (number + URL) as JSON, \
                       plus `created_warning` when the issue was created but its number couldn't \
                       be read. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_issue(
        &self,
        Parameters(args): Parameters<CreateIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let outcome = crate::forge::forge_issue_create(
            self.repo.clone(),
            args.title,
            args.body,
            args.labels,
            args.assignees,
            None,
            None,
            // Lens: MCP stays origin-pinned in v1 (documented gap). Same below.
            None,
            None,
        )
        .await
        .map_err(app_err)?;
        let pr = outcome.pr;
        let warning = created_warning("issue", pr.number != 0);
        let result = serde_json::json!({ "number": pr.number, "url": pr.url });
        json_result(&with_created_warning(result, warning))
    }

    #[tool(
        description = "Post a comment to an issue (by number) in the bound repository's forge \
                       (GitHub or GitLab, per its remote; Bitbucket issues aren't supported — its \
                       native tracker is deprecated; for a repo with a linked Jira project, use \
                       comment_jira_issue instead), under the authenticated forge user. On \
                       GitHub, a pull request's number is refused. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn comment_issue(
        &self,
        Parameters(args): Parameters<CommentIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        ensure_issue_number(&self.repo, args.number)
            .await
            .map_err(app_err)?;
        let body = format!("{}{GD_COMMENT_FOOTER}", args.body);
        crate::forge::forge_issue_comment(self.repo.clone(), args.number, body, None, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "issue": args.number, "action": "commented" }))
    }

    #[tool(
        description = "Close an issue (by number) in the bound repository's forge (GitHub or \
                       GitLab, per its remote; Bitbucket issues aren't supported — its native \
                       tracker is deprecated; for a repo with a linked Jira project, use \
                       transition_jira_issue instead). Reversible via reopen_issue. `reason` is \
                       \"completed\" (also used when empty) or \"not_planned\"; any other value is \
                       refused on every forge. GitLab has no close reason, so it records none \
                       there and the reply's `reason` is null. An issue that is already closed is \
                       left as it is: the reply's `status` is \"already_closed\" and its `reason` \
                       null. On GitHub, a pull request's number is refused. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn close_issue(
        &self,
        Parameters(args): Parameters<CloseIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let outcome = crate::forge::forge_issue_close_outcome(
            self.repo.clone(),
            args.number,
            args.reason,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&close_issue_reply(args.number, outcome))
    }

    #[tool(
        description = "Reopen a closed issue (by number) in the bound repository's forge (GitHub or \
                       GitLab, per its remote; Bitbucket issues aren't supported — its native \
                       tracker is deprecated; for a repo with a linked Jira project, use \
                       transition_jira_issue instead). An issue that is already open is left as \
                       it is and the reply's `status` is \"already_open\". On GitHub, a pull \
                       request's number is refused. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn reopen_issue(
        &self,
        Parameters(args): Parameters<ReopenIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let outcome =
            crate::forge::forge_issue_reopen_outcome(self.repo.clone(), args.number, None)
                .await
                .map_err(app_err)?;
        json_result(&reopen_issue_reply(args.number, outcome))
    }

    #[tool(
        description = "Post a comment to a pull request (by number) in the bound repository's forge \
                       (GitHub, GitLab, or Bitbucket, per its remote), under the authenticated \
                       forge user — e.g. an agent posting its review. A short \"Posted by \
                       GitDesktop\" attribution footer is appended automatically. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn comment_pull_request(
        &self,
        Parameters(args): Parameters<CommentPullRequestArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let body = format!("{}{GD_COMMENT_FOOTER}", args.body);
        crate::forge::forge_pr_comment(self.repo.clone(), args.number, body, None, None, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "action": "commented" }))
    }

    #[tool(
        description = "Open a pull request in the bound repository's forge (GitHub, GitLab, or \
                       Bitbucket, per its remote), under the authenticated forge user. Pushes \
                       `head` to origin first, then opens `head` → `base`. Labels/assignees are \
                       GitHub/GitLab-only; on GitHub an unknown label name is refused, not \
                       created: when any label name holds a comma, a quote or a line break, every \
                       name is checked before `head` is pushed and an unknown one (matched \
                       exactly, letter case included) refuses the call with nothing pushed or \
                       created; otherwise an unknown name leaves the PR created and is reported \
                       in `followup_warning`; create-time reviewers are Bitbucket-only (elsewhere use \
                       request_reviewers after creation) — the forge layer rejects an unsupported \
                       combination. Refuses a GitDesktop agent-session `head` (gd/session/*, in any \
                       letter case) or a `head` marked Keep local in GitDesktop, and refuses when \
                       pushing `head` would go to a remote configured as a mirror. Returns the \
                       created PR ref (number + URL) as JSON, plus `followup_warning` when the PR \
                       was created but its labels/assignees may not have been applied, and \
                       `created_warning` when it was created but its number couldn't be read. \
                       Requires BOTH \
                       --allow-remote-write AND --allow-git-write, because it pushes `head` to \
                       origin first.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_pull_request(
        &self,
        Parameters(args): Parameters<CreatePullRequestArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        // The intrinsic `git push -u origin <head>` every provider arm runs is an
        // --allow-git-write-tier action, so require that tier too (a tier never
        // grants another).
        self.ensure_git_write()?;
        super::write_git::ensure_not_publishing_branch(&self.repo, &args.head).await?;
        // Branch names reach a git/CLI argv position, but every provider arm already
        // rejects an empty or '-'-leading branch, so no extra guard is needed here.
        let outcome = crate::forge::forge_pr_create_core(
            &self.state,
            self.repo.clone(),
            args.base,
            args.head,
            args.title,
            args.body,
            args.draft,
            args.reviewers,
            args.labels,
            args.assignees,
            // Lens: MCP always creates on origin in v1 (no upstream-PR affordance yet).
            None,
        )
        .await
        .map_err(super::write_git::push_refusal_err)?;
        let warning = created_pr_warning(&self.repo, outcome.pr.number).await;
        json_result(&with_created_warning(pr_create_result(outcome), warning))
    }

    #[tool(
        description = "Merge a pull request (by number) in the bound repository's forge (GitHub, \
                       GitLab, or Bitbucket, per its remote), under the authenticated forge user. \
                       `strategy` is \"merge\" (default), \"squash\", \"rebase\" (GitHub only), \
                       or \"fast_forward\" (Bitbucket only). A merge is NOT trivially reversible. On GitHub a stack merges \
                       bottom-up: merging a stacked PR ALSO merges every still-open PR below it in \
                       its stack, in one irreversible step — read `stack` and `stackMembers` via \
                       get_pull_request first to see what would go with it. Optionally deletes the \
                       head branch. The result's `action` is \"merged\", or \"queued\" when a merge \
                       queue took the merge, GitHub will merge it once its requirements pass, or \
                       GitHub hadn't reported it merged yet — queued \
                       means NOT confirmed merged: the head branch is left \
                       in place and `deleted_branch` is false. Optionally sets the commit \
                       messages. A custom message on GitHub or GitLab needs \
                       `expected_head_sha`, the `headSha` that get_pull_request returned: the \
                       merge is refused if the pull request has moved on since, so the message \
                       only lands on the commits it was written for; Bitbucket has no such \
                       check. On GitLab the project's settings decide which commits a merge \
                       writes: a squash commit when `strategy` is \"squash\" or the project \
                       always squashes, unless the project never squashes (then there is no \
                       squash commit and a message for one is refused), and a merge commit \
                       unless the project fast-forwards. `commit_title` and `commit_body` word \
                       the squash commit when `strategy` is \"squash\" and the merge commit \
                       otherwise. `merge_commit_title` and `merge_commit_body` are for strategy \
                       \"squash\" only and word the merge commit, written on top of the squash \
                       commit (or alone when the project never squashes), which a fast-forward \
                       project does not write. To word the squash commit of a project that \
                       always squashes, pass strategy \"squash\". Omit a pair to keep the \
                       forge's default; a title alone writes a title-only message. On a GitHub \
                       branch that requires a merge queue, the queue writes its own message and \
                       a custom one is ignored. A rebase, a \
                       Bitbucket fast-forward and a GitLab fast-forward without a squash write \
                       no commit of their own and take no message, and a GitHub stacked merge, \
                       which can land several pull requests, takes none either. A message for a \
                       commit the merge will not write is refused before anything is merged. \
                       A pull request that is closed (declined or superseded on Bitbucket), \
                       already merged or, on GitLab, already being merged is refused, and so is \
                       one whose state read failed; nothing is merged then. \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn merge_pull_request(
        &self,
        Parameters(args): Parameters<MergePullRequestArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let strategy = args.strategy.unwrap_or_else(|| "merge".to_string());
        let messages = merge_messages_from(
            &strategy,
            args.commit_title,
            args.commit_body,
            args.merge_commit_title,
            args.merge_commit_body,
        )
        .map_err(app_err)?;
        // Shape before the head, as `forge_pr_merge` orders it, so a malformed message
        // gets the same answer here as in the app whether or not a head was given.
        for m in [&messages.squash, &messages.merge].into_iter().flatten() {
            crate::forge::validate_merge_message(m).map_err(app_err)?;
        }
        let expected_head = mcp_expected_head(args.expected_head_sha);
        let provider = crate::forge::detect_non_github(&self.repo)
            .await
            .map(|(p, _)| p);
        mcp_merge_head_refusal(provider, &messages, expected_head.as_deref()).map_err(app_err)?;
        let outcome = crate::forge::forge_pr_merge(
            self.repo.clone(),
            args.number,
            strategy.clone(),
            args.delete_branch,
            expected_head,
            None,
            messages.squash,
            messages.merge,
        )
        .await
        .map_err(app_err)?;
        // The branch is gone only on a clean merge: BOTH caveat causes leave it in
        // place — a failed deletion (protected ref, lost permission) and a queued
        // merge, whose cleanup is skipped so the queue isn't broken. Every caveat
        // sets `cleanup_warning`, so its absence is the one honest signal. Computed
        // BEFORE the `if let` below consumes the field.
        let deleted_branch = args.delete_branch && outcome.cleanup_warning.is_none();
        // A QUEUED merge has not landed — an agent branching on these fields must
        // not read it as merged.
        let mut result = serde_json::json!({
            "pull_request": args.number,
            "action": if outcome.queued { "queued" } else { "merged" },
            "strategy": strategy,
            "deleted_branch": deleted_branch,
        });
        // The merge was accepted; a cleanup_warning means either the branch deletion
        // failed or the merge is queued — a caveat, not a tool error (neither is
        // reversible from here).
        if let Some(warning) = outcome.cleanup_warning {
            result["cleanup_warning"] = serde_json::Value::String(warning);
        }
        json_result(&result)
    }

    #[tool(
        description = "Edit a pull request's title, body, and/or base branch (by number) in the \
                       bound repository's forge (GitHub, GitLab, or Bitbucket, per its remote). \
                       Omitted fields keep their current value (title and body are read from the \
                       current PR first to preserve them; an omitted `base` is simply not sent). \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn update_pull_request(
        &self,
        Parameters(args): Parameters<UpdatePullRequestArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        // forge_pr_edit replaces BOTH title and body, so fetch the current PR to fill
        // whichever the caller omitted — otherwise an omitted field would be wiped.
        // `base` needs no such read: None means the arm omits the field entirely.
        let (title, body) = if args.title.is_none() || args.body.is_none() {
            let (cur_title, cur_body) = pr_title_body_to_preserve(&self.repo, args.number)
                .await
                .map_err(app_err)?;
            (
                args.title.unwrap_or(cur_title),
                args.body.unwrap_or(cur_body),
            )
        } else {
            (args.title.unwrap(), args.body.unwrap())
        };
        crate::forge::forge_pr_edit(
            self.repo.clone(),
            args.number,
            title,
            body,
            None,
            args.base,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "action": "updated" }))
    }

    #[tool(
        description = "Group open pull requests into a NEW stack in the bound repository. GitHub \
                       only: GitLab detects a stack automatically when a merge request targets \
                       another open merge request's branch, and Bitbucket has no stacks — both \
                       arms return an actionable error. `pull_requests` is ordered BOTTOM→TOP and \
                       is NOT sorted for you: each PR's base branch must be the previous PR's head \
                       branch, and at least two PRs are required. Inspect membership afterwards \
                       with get_pull_request (`stack`, `stackMembers`); how a stack merges is \
                       described on merge_pull_request. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_pull_request_stack(
        &self,
        Parameters(args): Parameters<CreatePullRequestStackArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let outcome = crate::forge::forge_stack_create(self.repo.clone(), args.pull_requests, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({
            "stack": outcome.stack_number,
            "members": outcome.members,
            "action": "created",
        }))
    }

    #[tool(
        description = "Append pull requests to an existing stack in the bound repository, on TOP \
                       only (there is no insert-in-the-middle form). GitHub only: GitLab detects a \
                       stack automatically when a merge request targets another open merge \
                       request's branch, and Bitbucket has no stacks. `pull_requests` is ordered \
                       BOTTOM→TOP and the first one's base branch must be the current top PR's \
                       head branch. Inspect membership with get_pull_request (`stack`, \
                       `stackMembers`); how a stack merges is described on merge_pull_request. \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn add_to_pull_request_stack(
        &self,
        Parameters(args): Parameters<AddToPullRequestStackArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let outcome = crate::forge::forge_stack_add(
            self.repo.clone(),
            args.stack_number,
            args.pull_requests,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "stack": outcome.stack_number,
            "members": outcome.members,
            "action": "extended",
        }))
    }

    #[tool(
        description = "Dissolve a stack in the bound repository. This unstacks the WHOLE stack — \
                       every member leaves at once, not just one PR — and there is no per-PR \
                       removal. The pull requests themselves stay OPEN on their branches; only \
                       the grouping goes away, so re-forming it means create_pull_request_stack \
                       again. GitHub only: GitLab detects a stack automatically when a merge \
                       request targets another open merge request's branch, and Bitbucket has no \
                       stacks. Read membership with get_pull_request (`stack`, `stackMembers`) \
                       before dissolving. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn dissolve_pull_request_stack(
        &self,
        Parameters(args): Parameters<StackNumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_stack_dissolve(self.repo.clone(), args.stack_number, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "stack": args.stack_number, "action": "dissolved" }))
    }

    #[tool(
        description = "Set a pull request's draft state (by number) in the bound repository's forge \
                       (GitHub, GitLab, or Bitbucket, per its remote). Works on all three: Bitbucket \
                       toggles the `draft` field both ways; GitLab shells `glab mr update --ready|\
                       --draft`; GitHub shells `gh pr ready` (and `gh pr ready --undo` to convert an \
                       open PR back to a draft) under the authenticated CLI. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn set_pull_request_draft(
        &self,
        Parameters(args): Parameters<SetPullRequestDraftArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        // The MCP tool has no fork-lens concept — pass `None` (GitHub arm only reads it).
        crate::forge::forge_pr_set_draft(self.repo.clone(), args.number, args.draft, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "draft": args.draft }))
    }

    #[tool(
        description = "Close a pull request (by number) in the bound repository's forge (GitHub, \
                       GitLab, or Bitbucket, per its remote) WITHOUT merging it. Reversible via \
                       reopen_pull_request (except a declined Bitbucket PR, which can't be \
                       reopened). Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn close_pull_request(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_close(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "status": "closed" }))
    }

    #[tool(
        description = "Reopen a closed (not merged) pull request (by number) in the bound \
                       repository's forge (GitHub or GitLab, per its remote). A declined Bitbucket \
                       PR can't be reopened (BCLOUD-4954) — the forge layer surfaces that. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn reopen_pull_request(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_reopen(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "status": "open" }))
    }

    #[tool(
        description = "Set a pull request's reviewers (by number) in the bound repository's forge \
                       (GitHub, GitLab, or Bitbucket, per its remote). `reviewers` is the FULL \
                       desired set of logins — it REPLACES the current reviewers (an empty list \
                       clears them), it is not additive. See list_assignable_users for candidate \
                       logins. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn request_reviewers(
        &self,
        Parameters(args): Parameters<RequestReviewersArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_set_reviewers(
            self.repo.clone(),
            args.number,
            args.reviewers.clone(),
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "pull_request": args.number,
            "reviewers": args.reviewers,
        }))
    }

    #[tool(
        description = "Create a label in the bound repository's forge (GitHub or GitLab, per its \
                       remote; Bitbucket labels aren't supported), under the authenticated forge \
                       user. `name` can't contain a comma, a line break or any other control \
                       character; `color` is exactly six hex digits without a leading '#' (e.g. \
                       \"d73a4a\"); `description` is optional. A name that already exists is \
                       refused (on GitHub regardless of letter case). Returns the created label \
                       (id, name, color, description) as JSON, id empty on GitLab, which \
                       addresses labels by name; apply it with edit_labels. \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_label(
        &self,
        Parameters(args): Parameters<CreateLabelArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let label = crate::forge::forge_create_label(
            self.repo.clone(),
            args.name,
            args.color,
            args.description,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&label)
    }

    #[tool(
        description = "Add and/or remove labels on a pull request or issue (by number) in the \
                       bound repository's forge (GitHub or GitLab, per its remote; Bitbucket labels \
                       aren't supported). `kind` is \"pr\" or \"issue\". Labels are given by name, \
                       matched exactly (letter case included), and must already exist (see \
                       list_labels; create a missing one with create_label): an unknown name is \
                       refused and nothing changes. On GitHub a name the listed labels miss \
                       (such as one past list_labels' 1,000-label bound) is looked up \
                       directly; on GitLab such a name is refused. With `kind` \
                       \"issue\", a pull request's number is refused on GitHub. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn edit_labels(
        &self,
        Parameters(args): Parameters<EditLabelsArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let target = match args.kind.as_str() {
            "pr" => "mr",
            "issue" => "issue",
            other => {
                return Err(McpError::invalid_params(
                    format!("kind must be \"pr\" or \"issue\", got: {other}"),
                    None,
                ));
            }
        };
        if target == "issue" {
            ensure_issue_number(&self.repo, args.number)
                .await
                .map_err(app_err)?;
        }
        // GitHub labels use node ids; GitLab uses names and ignores the id side.
        // Read the item before repo labels to preserve provider validation order.
        let labelable_id = labelable_node_id(&self.repo, target, args.number)
            .await
            .map_err(app_err)?;
        let repo_labels = crate::forge::forge_repo_labels(self.repo.clone(), None)
            .await
            .map_err(app_err)?;
        // The list stops at 1,000 labels (a walk past its time budget, or one cut short
        // of 1,000 rows by null labels, fails instead), so on GitHub every name it misses
        // is looked up by name before it is refused; the lookup resolves the repository's
        // slug again, for the same default lens.
        let mut misses: Vec<String> = Vec::new();
        for name in args.add.iter().chain(&args.remove) {
            if !repo_labels.iter().any(|l| &l.name == name) && !misses.contains(name) {
                misses.push(name.clone());
            }
        }
        let mut looked_up: Vec<(&str, Option<String>)> = Vec::new();
        if !misses.is_empty() && on_github(&self.repo).await {
            let slug = crate::github::gh_lens_slug(&self.repo, None)
                .await
                .map_err(app_err)?;
            let found = crate::github::pr::gh_labels_by_name(&self.repo, &slug, &misses)
                .await
                .map_err(app_err)?;
            looked_up = misses.iter().map(String::as_str).zip(found).collect();
        }
        let unknown = |name: String| {
            McpError::invalid_params(format!("no such label in this repo: {name}"), None)
        };
        let add_ids = label_ids_for(&args.add, &repo_labels, &looked_up).map_err(unknown)?;
        let remove_ids = label_ids_for(&args.remove, &repo_labels, &looked_up).map_err(unknown)?;
        crate::forge::forge_edit_labels(
            self.repo.clone(),
            target.to_string(),
            args.number,
            labelable_id,
            add_ids,
            remove_ids,
            args.add.clone(),
            args.remove.clone(),
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "kind": args.kind,
            "number": args.number,
            "added": args.add,
            "removed": args.remove,
        }))
    }

    #[tool(
        description = "Set an issue's assignees (by number) in the bound repository's forge (GitHub \
                       or GitLab, per its remote; Bitbucket issues aren't supported; for a repo \
                       with a linked Jira project, use assign_jira_issue instead). `assignees` \
                       is the FULL desired set of logins — it REPLACES the current assignees (an \
                       empty list clears them). See list_assignable_users. On GitHub, a pull \
                       request's number is refused (use set_pull_request_assignees). Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn set_issue_assignees(
        &self,
        Parameters(args): Parameters<SetAssigneesArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        ensure_issue_number(&self.repo, args.number)
            .await
            .map_err(app_err)?;
        crate::forge::forge_issue_set_assignees(
            self.repo.clone(),
            args.number,
            args.assignees.clone(),
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "issue": args.number, "assignees": args.assignees }))
    }

    #[tool(
        description = "Set a pull request's assignees (by number) in the bound repository's forge \
                       (GitHub or GitLab, per its remote; Bitbucket assignees aren't supported). \
                       `assignees` is the FULL desired set of logins — it REPLACES the current \
                       assignees (an empty list clears them). See list_assignable_users. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn set_pull_request_assignees(
        &self,
        Parameters(args): Parameters<SetAssigneesArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_mr_set_assignees(
            self.repo.clone(),
            args.number,
            args.assignees.clone(),
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "pull_request": args.number, "assignees": args.assignees }),
        )
    }

    #[tool(
        description = "Approve a pull request (by number) in the bound repository's forge — works on \
                       GitHub, GitLab, and Bitbucket, per its remote (GitHub goes through \
                       `gh pr review --approve`). Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn approve_pull_request(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_approve(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "action": "approved" }))
    }

    #[tool(
        description = "Withdraw the viewer's approval of a pull request (by number) in the bound \
                       repository's forge (GitLab or Bitbucket, per its remote). GitHub approvals \
                       go through the review flow — the forge layer returns an actionable error \
                       there. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn withdraw_pull_request_approval(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_unapprove(self.repo.clone(), args.number)
            .await
            .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "pull_request": args.number, "action": "approval_withdrawn" }),
        )
    }

    #[tool(
        description = "Reply to a pull request's file:line review thread in the bound repository's \
                       forge (GitHub, GitLab, or Bitbucket, per its remote). The `thread_id` comes \
                       from list_pull_request_comments' review_threads. A \"Posted by GitDesktop\" \
                       attribution footer is appended automatically. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn reply_to_review_thread(
        &self,
        Parameters(args): Parameters<ReplyToReviewThreadArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let body = format!("{}{GD_COMMENT_FOOTER}", args.body);
        crate::forge::forge_pr_thread_reply(self.repo.clone(), args.number, args.thread_id, body)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "action": "replied" }))
    }

    #[tool(
        description = "Resolve or unresolve a pull request's review thread in the bound \
                       repository's forge (GitHub or GitLab, per its remote; Bitbucket has no \
                       thread-resolution surface). The `thread_id` comes from \
                       list_pull_request_comments' review_threads. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn resolve_review_thread(
        &self,
        Parameters(args): Parameters<ResolveReviewThreadArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_thread_resolve(
            self.repo.clone(),
            args.number,
            args.thread_id,
            args.resolved,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "pull_request": args.number,
            "resolved": args.resolved,
        }))
    }

    #[tool(
        description = "Re-run a CI run's FAILED jobs (by run id) in the bound repository's forge \
                       (GitHub Actions, GitLab CI, or Bitbucket Pipelines, per its remote). On \
                       GitLab/Bitbucket, which have no failed-only retry, this re-triggers the run. \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn rerun_workflow_run(
        &self,
        Parameters(args): Parameters<RunIdArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_ci_run_rerun(self.repo.clone(), args.run_id.as_string(), true, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "run_id": args.run_id.as_string(), "action": "rerun" }))
    }

    #[tool(
        description = "Cancel an in-flight CI run (by run id) in the bound repository's forge \
                       (GitHub Actions, GitLab CI, or Bitbucket Pipelines, per its remote). \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn cancel_workflow_run(
        &self,
        Parameters(args): Parameters<RunIdArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_ci_run_cancel(self.repo.clone(), args.run_id.as_string())
            .await
            .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "run_id": args.run_id.as_string(), "action": "cancelled" }),
        )
    }

    #[tool(
        description = "Manually start a CI run in the bound repository's forge (GitHub Actions, \
                       GitLab CI, or Bitbucket Pipelines, per its remote). GitHub dispatches the \
                       named `workflow` on `ref` with `inputs`; GitLab runs a pipeline on the ref \
                       (ignoring `workflow`, with `inputs` as CI/CD variables); Bitbucket triggers \
                       the branch pipeline (a non-empty `workflow` names a custom one). Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn dispatch_workflow(
        &self,
        Parameters(args): Parameters<DispatchWorkflowArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_ci_dispatch(
            self.repo.clone(),
            args.workflow,
            args.git_ref,
            args.inputs,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "action": "dispatched" }))
    }

    #[tool(
        description = "Publish a release in the bound repository's forge (GitHub or GitLab, per its \
                       remote; Bitbucket releases aren't supported). Creates the `tag` if needed. \
                       `draft`/`prerelease` are GitHub-only (GitLab ignores them). Returns the new \
                       release's web URL as JSON, plus `created_warning` when the release was \
                       created but its link couldn't be read. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_release(
        &self,
        Parameters(args): Parameters<CreateReleaseArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        // `target` empty = the provider's default branch; `latest` false = let the
        // provider apply its automatic "latest" logic rather than forcing it.
        let url = crate::forge::forge_release_create(
            self.repo.clone(),
            args.tag.clone(),
            args.title,
            args.notes,
            String::new(),
            args.prerelease,
            args.draft,
            false,
        )
        .await
        .map_err(app_err)?;
        let warning = created_warning("release", !url.is_empty());
        let result = serde_json::json!({ "tag": args.tag, "url": url });
        json_result(&with_created_warning(result, warning))
    }

    #[tool(
        description = "Edit a release's title and/or notes (and, on GitHub, its draft/prerelease \
                       state) by tag in the bound repository's forge (GitHub or GitLab, per its \
                       remote; Bitbucket releases aren't supported). Omitted fields keep their \
                       current value (the current release is read first to preserve them). When \
                       `notes` are given and the release carries a `latest.json` Tauri updater \
                       manifest (GitHub only), the manifest's notes are synced to match, so \
                       installed apps show the same \"what's new\" as the release page — pass \
                       `sync_updater_notes: false` to leave it alone. Releases without that asset \
                       are unaffected. Syncing REPLACES the `latest.json` asset \
                       (delete-then-upload), so a failed upload can leave the release without a \
                       manifest; `updater_manifest_error` then carries the recovery details, \
                       including the patched copy's path when one could be parked. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn update_release(
        &self,
        Parameters(args): Parameters<UpdateReleaseArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        // Decided before the fallbacks below consume `args.notes`.
        let notes_to_sync = updater_notes_to_sync(args.notes.as_deref(), args.sync_updater_notes);
        // forge_release_edit sends title/notes AND applies prerelease/draft explicitly
        // (gh's `--flag=<bool>` form), so an omitted flag would otherwise be forced to its
        // param default. Read the current release to preserve whatever the caller didn't
        // set. `latest` is tri-state and we always pass `None` here: omitting `--latest`
        // lets GitHub keep/decide Latest natively (a draft's Latest is structurally false,
        // so round-tripping it would strip Latest when the update publishes the release).
        let needs_current = args.title.is_none()
            || args.notes.is_none()
            || args.draft.is_none()
            || args.prerelease.is_none();
        let current = if needs_current {
            Some(
                crate::forge::forge_release_view(self.repo.clone(), args.tag.clone())
                    .await
                    .map_err(app_err)?,
            )
        } else {
            None
        };
        let title = args
            .title
            .or_else(|| current.as_ref().map(|r| r.name.clone()))
            .unwrap_or_default();
        let notes = args
            .notes
            .or_else(|| current.as_ref().map(|r| r.body.clone()))
            .unwrap_or_default();
        let draft = args
            .draft
            .or_else(|| current.as_ref().map(|r| r.is_draft))
            .unwrap_or(false);
        let prerelease = args
            .prerelease
            .or_else(|| current.as_ref().map(|r| r.is_prerelease))
            .unwrap_or(false);
        crate::forge::forge_release_edit(
            self.repo.clone(),
            args.tag.clone(),
            title,
            notes,
            prerelease,
            draft,
            None,
        )
        .await
        .map_err(app_err)?;
        let mut result = serde_json::json!({ "tag": args.tag, "action": "updated" });
        // The edit already landed, so a manifest-sync failure is a caveat on a
        // successful result, never a tool error — and its text carries the recovery
        // path for a clobbered manifest, so it ships verbatim.
        if let Some(sync_notes) = notes_to_sync {
            match sync_release_updater_notes(&self.repo, &args.tag, &sync_notes, current.as_ref())
                .await
            {
                Some(Ok(())) => {
                    result["updater_manifest"] = serde_json::Value::String(format!(
                        "Updater manifest ({UPDATER_MANIFEST}) synced to the edited notes."
                    ));
                }
                Some(Err(disclosure)) => {
                    result["updater_manifest_error"] = serde_json::Value::String(disclosure);
                }
                None => {}
            }
        }
        json_result(&result)
    }

    #[tool(
        description = "Start a NEW file:line-anchored review thread on a pull request in the bound \
                       repository's forge (GitHub, GitLab, or Bitbucket, per its remote). `side` is \
                       \"new\" (added/right side, default) or \"old\" (removed/left side); \
                       `start_line` opens a multi-line range (GitHub/GitLab; Bitbucket anchors at \
                       `line`). To reply to an EXISTING thread use reply_to_review_thread. A \
                       \"Posted by GitDesktop\" attribution footer is appended automatically. \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_review_thread(
        &self,
        Parameters(args): Parameters<CreateReviewThreadArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        let body = format!("{}{GD_COMMENT_FOOTER}", args.body);
        let side = if args.side.is_empty() {
            "new".to_string()
        } else {
            args.side
        };
        crate::forge::forge_pr_thread_create(
            self.repo.clone(),
            args.number,
            args.path,
            args.line,
            side,
            args.start_line,
            body,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "pull_request": args.number, "action": "thread_created" }))
    }

    #[tool(
        description = "Request changes on a pull request (the blocking reviewer state) in the bound \
                       repository's forge — works on GitHub, GitLab, and Bitbucket, per its remote \
                       (GitHub goes through `gh pr review --request-changes`, which requires a \
                       non-empty body; the error surfaces if it's omitted). Reversible via \
                       withdraw_change_request on Bitbucket. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn request_changes(
        &self,
        Parameters(args): Parameters<RequestChangesArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_request_changes(self.repo.clone(), args.number, args.body, None)
            .await
            .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "pull_request": args.number, "action": "changes_requested" }),
        )
    }

    #[tool(
        description = "Withdraw the viewer's requested-changes state on a pull request in the bound \
                       repository's forge (Bitbucket only, per its remote). GitLab can only revoke a \
                       change request on Premium, and GitHub can't withdraw a requested-changes \
                       review via gh — the forge layer returns an actionable error there. Requires \
                       --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn withdraw_change_request(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        crate::forge::forge_pr_unrequest_changes(self.repo.clone(), args.number)
            .await
            .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "pull_request": args.number, "action": "change_request_withdrawn" }),
        )
    }

    #[tool(
        description = "Edit an issue's title and/or body (by number) in the bound repository's forge \
                       (GitHub or GitLab, per its remote; Bitbucket issues aren't supported). Omitted \
                       fields keep their current value (the current issue is read first to preserve \
                       them). On GitHub, a pull request's number is refused (use \
                       update_pull_request). Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn update_issue(
        &self,
        Parameters(args): Parameters<UpdateIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        ensure_issue_number(&self.repo, args.number)
            .await
            .map_err(app_err)?;
        // forge_issue_edit replaces BOTH title and body, so fetch the current issue to
        // fill whichever the caller omitted — otherwise an omitted field would be wiped
        // (same fetch-and-preserve as update_pull_request).
        let (title, body) = if args.title.is_none() || args.body.is_none() {
            let (cur_title, cur_body) = issue_title_body_to_preserve(&self.repo, args.number)
                .await
                .map_err(app_err)?;
            (
                args.title.unwrap_or(cur_title),
                args.body.unwrap_or(cur_body),
            )
        } else {
            (args.title.unwrap(), args.body.unwrap())
        };
        crate::forge::forge_issue_edit(self.repo.clone(), args.number, title, body, None, None)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "issue": args.number, "action": "updated" }))
    }

    #[tool(
        description = "Set (or clear) an issue's milestone (by number) in the bound repository's \
                       forge (GitHub or GitLab, per its remote; Bitbucket issues aren't supported). \
                       `milestone` is the `number` of the chosen entry from list_milestones; omit \
                       it to CLEAR the milestone. On GitHub, a pull request's number is \
                       refused. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn set_issue_milestone(
        &self,
        Parameters(args): Parameters<SetIssueMilestoneArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        ensure_issue_number(&self.repo, args.number)
            .await
            .map_err(app_err)?;
        crate::forge::forge_issue_set_milestone(
            self.repo.clone(),
            args.number,
            args.milestone,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "issue": args.number, "milestone": args.milestone }))
    }

    #[tool(
        description = "Add the viewer's reaction to an issue or pull request (or one of its \
                       comments) in the bound repository's forge (GitHub or GitLab, per its remote; \
                       Bitbucket Cloud has no reactions). `kind` is \"issue\" or \"pr\". `content` \
                       is one of THUMBS_UP, THUMBS_DOWN, LAUGH, HOORAY, CONFUSED, HEART, ROCKET, \
                       EYES. Pass `subject_id` (a comment node id) to react to a specific comment; \
                       omit it to react to the body. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn add_reaction(
        &self,
        Parameters(args): Parameters<ReactionArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        validate_reaction(&args.content)?;
        let target = reaction_target(&args.kind)?;
        crate::forge::forge_add_reaction(
            self.repo.clone(),
            target.to_string(),
            args.number,
            args.subject_id,
            args.content.clone(),
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "kind": args.kind,
            "number": args.number,
            "reaction": args.content,
            "action": "added",
        }))
    }

    #[tool(
        description = "Remove the viewer's reaction from an issue or pull request (or one of its \
                       comments) in the bound repository's forge (GitHub or GitLab, per its remote; \
                       Bitbucket Cloud has no reactions). `kind` is \"issue\" or \"pr\". `content` \
                       is one of THUMBS_UP, THUMBS_DOWN, LAUGH, HOORAY, CONFUSED, HEART, ROCKET, \
                       EYES. Pass `subject_id` (a comment node id) to target a specific comment; \
                       omit it for the body. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn remove_reaction(
        &self,
        Parameters(args): Parameters<ReactionArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        validate_reaction(&args.content)?;
        let target = reaction_target(&args.kind)?;
        crate::forge::forge_remove_reaction(
            self.repo.clone(),
            target.to_string(),
            args.number,
            args.subject_id,
            args.content.clone(),
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({
            "kind": args.kind,
            "number": args.number,
            "reaction": args.content,
            "action": "removed",
        }))
    }

    #[tool(
        description = "Open a discussion in the bound repository (GitHub only — GitLab/Bitbucket \
                       have no discussions; the tool errors on those remotes), under the \
                       authenticated forge user. `category` is a category NAME (see \
                       list_discussion_categories) — required. Returns the created discussion's \
                       number + URL as JSON, plus `created_warning` when the discussion was \
                       created but its number couldn't be read. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_discussion(
        &self,
        Parameters(args): Parameters<CreateDiscussionArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        super::read_forge::ensure_github(&self.repo).await?;
        // Resolve the category NAME → node id (and the repo node id create needs) from
        // the categories metadata.
        let meta = crate::github::discussion::gh_discussion_categories(self.repo.clone())
            .await
            .map_err(app_err)?;
        let category = meta
            .categories
            .iter()
            .find(|c| c.name == args.category)
            .ok_or_else(|| {
                let available = meta
                    .categories
                    .iter()
                    .map(|c| c.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                McpError::invalid_params(
                    format!(
                        "no such discussion category: {}. Available: {available}",
                        args.category
                    ),
                    None,
                )
            })?;
        let pr_ref = crate::github::discussion::gh_discussion_create(
            self.repo.clone(),
            meta.repo_id.clone(),
            category.id.clone(),
            args.title,
            args.body,
        )
        .await
        .map_err(app_err)?;
        let warning = created_warning("discussion", pr_ref.number != 0);
        let result = serde_json::json!({ "number": pr_ref.number, "url": pr_ref.url });
        json_result(&with_created_warning(result, warning))
    }

    #[tool(
        description = "Post a comment to a discussion (by number) in the bound repository (GitHub \
                       only — GitLab/Bitbucket have no discussions; the tool errors on those \
                       remotes), under the authenticated forge user. A \"Posted by GitDesktop\" \
                       attribution footer is appended automatically. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn comment_discussion(
        &self,
        Parameters(args): Parameters<CommentDiscussionArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        super::read_forge::ensure_github(&self.repo).await?;
        // add_comment is keyed by the discussion's node id, not its number — resolve it.
        let discussion =
            crate::github::discussion::gh_discussion_view(self.repo.clone(), args.number)
                .await
                .map_err(app_err)?;
        let body = format!("{}{GD_COMMENT_FOOTER}", args.body);
        crate::github::discussion::gh_discussion_add_comment(
            self.repo.clone(),
            discussion.id,
            body,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result(&serde_json::json!({ "discussion": args.number, "action": "commented" }))
    }

    #[tool(
        description = "Mark (or unmark) a discussion comment as the accepted answer in the bound \
                       repository (GitHub only — GitLab/Bitbucket have no discussions; the tool \
                       errors on those remotes). `comment_id` is a comment's node id from \
                       get_discussion; `answer` is true to mark (default) or false to unmark. Only \
                       Q&A-category discussions accept an answer. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn mark_discussion_answer(
        &self,
        Parameters(args): Parameters<MarkDiscussionAnswerArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        super::read_forge::ensure_github(&self.repo).await?;
        if args.answer {
            crate::github::discussion::gh_discussion_mark_answer(
                self.repo.clone(),
                args.comment_id.clone(),
            )
            .await
            .map_err(app_err)?;
        } else {
            crate::github::discussion::gh_discussion_unmark_answer(
                self.repo.clone(),
                args.comment_id.clone(),
            )
            .await
            .map_err(app_err)?;
        }
        json_result(&serde_json::json!({
            "comment_id": args.comment_id,
            "answer": args.answer,
        }))
    }

    #[tool(
        description = "Close a discussion (by number) in the bound repository (GitHub only — \
                       GitLab/Bitbucket have no discussions; the tool errors on those remotes). \
                       `reason` is \"RESOLVED\" (default), \"OUTDATED\", or \"DUPLICATE\". \
                       Reversible via reopen_discussion. Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn close_discussion(
        &self,
        Parameters(args): Parameters<CloseDiscussionArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        super::read_forge::ensure_github(&self.repo).await?;
        let discussion =
            crate::github::discussion::gh_discussion_view(self.repo.clone(), args.number)
                .await
                .map_err(app_err)?;
        // Empty resolves to "RESOLVED" in the github core; mirror that in the reply.
        let resolved = if args.reason.is_empty() {
            "RESOLVED"
        } else {
            args.reason.as_str()
        };
        crate::github::discussion::gh_discussion_close(
            self.repo.clone(),
            discussion.id,
            args.reason.clone(),
        )
        .await
        .map_err(app_err)?;
        json_result(
            &serde_json::json!({ "discussion": args.number, "status": "closed", "reason": resolved }),
        )
    }

    #[tool(
        description = "Reopen a closed discussion (by number) in the bound repository (GitHub only \
                       — GitLab/Bitbucket have no discussions; the tool errors on those remotes). \
                       Requires --allow-remote-write.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn reopen_discussion(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_remote_write()?;
        super::read_forge::ensure_github(&self.repo).await?;
        // reopen is keyed by the discussion's node id — resolve it from the number.
        let discussion =
            crate::github::discussion::gh_discussion_view(self.repo.clone(), args.number)
                .await
                .map_err(app_err)?;
        crate::github::discussion::gh_discussion_reopen(self.repo.clone(), discussion.id)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "discussion": args.number, "status": "open" }))
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::super::CiId;
    use super::*;
    use crate::source_scan::{
        first_failing, flips, holds, lex_rust, open_text, prepended, spliced, tokens, Kind, Scan,
    };
    use rmcp::handler::server::wrapper::Parameters;

    #[test]
    fn label_ids_for_reads_the_list_then_the_lookup() {
        let row = |name: &str, id: &str| crate::github::pr::RepoLabel {
            id: id.into(),
            name: name.into(),
            color: "ededed".into(),
            description: None,
        };
        let names = |n: &[&str]| n.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let listed = vec![row("bug", "LA_bug"), row("gitlab-only", "")];
        let looked_up = [("far", Some("LA_far".to_string())), ("gone", None)];
        let ids = |n: &[&str]| label_ids_for(&names(n), &listed, &looked_up);
        assert_eq!(ids(&["bug"]), Ok(vec!["LA_bug".to_string()]));
        assert_eq!(ids(&["gitlab-only"]), Ok(vec![]));
        assert_eq!(
            ids(&["far", "bug"]),
            Ok(vec!["LA_far".to_string(), "LA_bug".to_string()])
        );
        assert_eq!(ids(&["gone"]), Err("gone".to_string()));
        assert_eq!(ids(&["absent"]), Err("absent".to_string()));
        assert_eq!(ids(&["Bug"]), Err("Bug".to_string()), "a case variant");
        assert_eq!(
            ids(&["bug", "x", "gone"]),
            Err("x".to_string()),
            "the first"
        );
        // Past the list's 1,000-label bound only the lookup knows the name.
        let full: Vec<_> = (0..1000).map(|i| row(&format!("l{i}"), "LA")).collect();
        assert_eq!(
            label_ids_for(&names(&["far"]), &full, &looked_up),
            Ok(vec!["LA_far".to_string()])
        );
        assert_eq!(
            label_ids_for(&names(&["far"]), &full, &[]),
            Err("far".to_string())
        );
    }

    /// The compiled tool copy states that an unknown label is refused, not created.
    #[test]
    fn label_tool_copy_states_the_refusal() {
        let tools = GitDesktopMcp::write_forge_router().list_all();
        let tool = |name: &str| {
            tools
                .iter()
                .find(|t| t.name == name)
                .unwrap_or_else(|| panic!("no tool {name}"))
        };
        let description = |name: &str| tool(name).description.as_deref().unwrap_or("").to_string();
        let property = |name: &str, prop: &str| {
            tool(name)
                .input_schema
                .get("properties")
                .and_then(|p| p.get(prop))
                .and_then(|p| p.get("description"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_else(|| panic!("{name}: no `{prop}` description"))
                // A doc comment keeps its line breaks in the schema; read it as one line.
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let issue = description("create_issue");
        assert!(
            issue.contains("an unknown name is refused and nothing is created"),
            "{issue}"
        );
        assert!(
            !issue.contains("(must already exist; create a missing label with create_label)"),
            "{issue}"
        );
        let labels = property("create_issue", "labels");
        assert!(
            labels.contains("is refused and the issue isn't created"),
            "{labels}"
        );
        let pr = description("create_pull_request");
        assert!(
            pr.contains("on GitHub an unknown label name is refused, not created"),
            "{pr}"
        );
        let labels = property("create_pull_request", "labels");
        assert!(
            labels.contains("On GitHub an unknown label name is refused, not created"),
            "{labels}"
        );
        let edit = description("edit_labels");
        assert!(
            edit.contains("an unknown name is refused and nothing changes"),
            "{edit}"
        );
        assert!(edit.contains("is looked up directly"), "{edit}");
        assert!(edit.contains("on GitLab such a name is refused"), "{edit}");
        assert!(
            !edit.contains("an unknown name is an error on GitHub"),
            "{edit}"
        );
        for prop in ["add", "remove"] {
            let text = property("edit_labels", prop);
            assert!(text.contains("matched exactly"), "{prop}: {text}");
        }
    }

    /// A string pin's control: `got` fails, on `clause`.
    #[track_caller]
    fn fails(got: Result<(), String>, clause: &str, what: &str) {
        assert_eq!(got, Err(clause.to_string()), "{what}");
    }

    #[test]
    fn merge_messages_from_maps_the_four_fields_onto_the_two_slots() {
        let s = |v: &str| Some(v.to_string());
        let msg = |t: &str, b: &str| crate::forge::MergeMessage {
            title: t.into(),
            body: b.into(),
        };
        let none = merge_messages_from("squash", None, None, None, None).unwrap();
        assert!(none.squash.is_none() && none.merge.is_none());
        let squash = merge_messages_from("squash", s("t"), None, None, None).unwrap();
        assert_eq!(squash.squash, Some(msg("t", "")));
        assert!(squash.merge.is_none());
        let merge = merge_messages_from("merge", s("t"), s("b"), None, None).unwrap();
        assert_eq!(merge.merge, Some(msg("t", "b")));
        assert!(merge.squash.is_none());
        let both = merge_messages_from("squash", s("t"), s("b"), s("m"), s("mb")).unwrap();
        assert_eq!(both.squash, Some(msg("t", "b")));
        assert_eq!(both.merge, Some(msg("m", "mb")));
        let refusal = |r: AppResult<crate::forge::MergeMessages>| match r {
            Err(AppError::InvalidArgument(t)) => t,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            refusal(merge_messages_from("merge", None, None, s("m"), None)),
            "merge_commit_title and merge_commit_body apply only to a squash merge on GitLab, where a merge commit is written on top of the squash commit."
        );
        let v10 = "commit_body needs commit_title (and merge_commit_body needs merge_commit_title): a custom commit message always carries its title.";
        assert_eq!(
            refusal(merge_messages_from("merge", None, s("b"), None, None)),
            v10
        );
        assert_eq!(
            refusal(merge_messages_from("squash", None, None, None, s("b"))),
            v10
        );
    }

    #[test]
    fn close_issue_reply_reports_what_the_close_did() {
        use crate::forge::{CloseReason, IssueCloseOutcome};
        let reply = |status: &str, reason: serde_json::Value| serde_json::json!({ "issue": 7, "status": status, "reason": reason });
        assert_eq!(
            close_issue_reply(7, IssueCloseOutcome::Closed(Some(CloseReason::NotPlanned))),
            reply("closed", "not_planned".into())
        );
        assert_eq!(
            close_issue_reply(7, IssueCloseOutcome::Closed(Some(CloseReason::Completed))),
            reply("closed", "completed".into())
        );
        assert_eq!(
            close_issue_reply(7, IssueCloseOutcome::Closed(None)),
            reply("closed", serde_json::Value::Null)
        );
        assert_eq!(
            close_issue_reply(7, IssueCloseOutcome::AlreadyClosed),
            reply("already_closed", serde_json::Value::Null)
        );
    }

    /// Every issue write tool that addresses an issue by number on GitHub refuses a pull
    /// request's number before its read or write (close and reopen refuse inside
    /// their own state read).
    #[test]
    fn issue_tools_refuse_a_pull_requests_number_first() {
        use crate::github::issue::tests::{flat_body, in_order, strip_block_comments};
        let src = include_str!("write_forge.rs").replace("\r\n", "\n");
        let src = src.split("\nmod tests {").next().unwrap().to_string();
        assert!(
            !src.contains("fn issue_tools_refuse_a_pull"),
            "tests stripped"
        );
        let method = |src: &str, name: &str| -> String {
            let start = src.find(&format!("async fn {name}(")).unwrap();
            let body = &src[start..];
            let body = &body[..body.find("\n    }\n").unwrap()];
            let code: Vec<_> = body
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .collect();
            strip_block_comments(&code.join("\n"))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let guard = "ensure_issue_number(&self.repo, args.number) .await .map_err(app_err)?;";
        // Each tool's guard precedes every listed read or write; update_issue's also
        // precedes its title/body branch, so a call passing both fields is guarded.
        let tools: [(&str, &[&str]); 5] = [
            ("comment_issue", &["crate::forge::forge_issue_comment("]),
            (
                "update_issue",
                &[
                    "let (title, body) =",
                    "issue_title_body_to_preserve(",
                    "crate::forge::forge_issue_edit(",
                ],
            ),
            (
                "set_issue_assignees",
                &["crate::forge::forge_issue_set_assignees("],
            ),
            (
                "set_issue_milestone",
                &["crate::forge::forge_issue_set_milestone("],
            ),
            (
                "edit_labels",
                &["labelable_node_id(", "crate::forge::forge_repo_labels("],
            ),
        ];
        let pinned = |src: &str| -> Result<(), String> {
            for (name, uses) in &tools {
                let body = method(src, name);
                if body.matches("ensure_issue_number(").count() != 1 {
                    return Err(format!("one guard in `{name}`"));
                }
                let ordered = |used: &&&str| {
                    in_order(&body, &["self.ensure_remote_write()?;", guard, **used])
                };
                if let Some(used) = uses.iter().find(|used| !ordered(used)) {
                    return Err(format!("`{name}`'s guard ahead of `{used}`"));
                }
            }
            let labels = method(src, "edit_labels");
            first_failing(&[
                (
                    labels.contains("\"issue\" => \"issue\","),
                    "edit_labels mapping `\"issue\"` to the issue branch",
                ),
                (
                    labels.contains("if target == \"issue\" { ensure_issue_number("),
                    "edit_labels guarding its issue branch",
                ),
                (
                    flat_body(src, "ensure_issue_number")
                        == "fn ensure_issue_number(repo: &str, number: u64) -> AppResult<()> { \
                            if on_github(repo).await { \
                            crate::github::issue::gh_refuse_pull_request(repo.to_string(), number).await \
                            } else { Ok(()) }",
                    "an `ensure_issue_number` refusing on GitHub alone",
                ),
            ])
        };
        assert_eq!(pinned(&src), Ok(()));
        let mutate = |anchor: &str, edits: &[(&str, &str)]| {
            let at = src.find(anchor).unwrap();
            let mut tail = src[at..].to_string();
            for (from, to) in edits {
                let next = tail.replacen(from, to, 1);
                assert_ne!(next, tail, "{from}");
                tail = next;
            }
            format!("{}{}", &src[..at], tail)
        };
        let guard_src =
            "ensure_issue_number(&self.repo, args.number)\n            .await\n            \
             .map_err(app_err)?;";
        for (name, _) in &tools {
            let anchor = format!("async fn {name}(");
            let mutant = mutate(&anchor, &[("ensure_issue_number(", "drop_check(")]);
            let clause = format!("one guard in `{name}`");
            fails(pinned(&mutant), &clause, &format!("unguarded {name}"));
        }
        // The whole guard, commented out: only the method's comment stripping kills it.
        let commented = mutate(
            "async fn comment_issue(",
            &[(guard_src, &format!("/* {guard_src} */"))],
        );
        fails(
            pinned(&commented),
            "one guard in `comment_issue`",
            "a commented-out guard",
        );
        let read_first = mutate(
            "async fn update_issue(",
            &[(
                guard_src,
                &format!(
                    "let _ = issue_title_body_to_preserve(&self.repo, args.number).await; \
                     {guard_src}"
                ),
            )],
        );
        fails(
            pinned(&read_first),
            "`update_issue`'s guard ahead of `issue_title_body_to_preserve(`",
            "a preserve read before the guard",
        );
        let relabelled = mutate(
            "async fn edit_labels(",
            &[("\"issue\" => \"issue\"", "\"issue\" => \"mr\"")],
        );
        fails(
            pinned(&relabelled),
            "edit_labels mapping `\"issue\"` to the issue branch",
            "kind \"issue\" mapped to the MR branch",
        );
        let unguarded_branch = mutate(
            "async fn edit_labels(",
            &[("if target == \"issue\" {", "if target != \"issue\" {")],
        );
        fails(
            pinned(&unguarded_branch),
            "edit_labels guarding its issue branch",
            "the guard on another branch",
        );
        let branch = "let (title, body) = if args.title.is_none() || args.body.is_none() {";
        let moved = mutate(
            "async fn update_issue(",
            &[(guard_src, ""), (branch, &format!("{branch} {guard_src}"))],
        );
        fails(
            pinned(&moved),
            "`update_issue`'s guard ahead of `let (title, body) =`",
            "a guard inside update_issue's preserve branch",
        );
        let hollow = mutate(
            "async fn ensure_issue_number(",
            &[("if on_github(repo).await {", "if false {")],
        );
        let refusing = "an `ensure_issue_number` refusing on GitHub alone";
        fails(pinned(&hollow), refusing, "a hollow ensure_issue_number");
        let skipped = mutate(
            "async fn ensure_issue_number(",
            &[(
                "if on_github(repo).await {",
                "if on_github(repo).await { return Ok(()); } if on_github(repo).await {",
            )],
        );
        fails(
            pinned(&skipped),
            refusing,
            "an early return in ensure_issue_number",
        );
    }

    #[test]
    fn reopen_issue_reply_reports_what_the_reopen_did() {
        use crate::forge::IssueReopenOutcome;
        assert_eq!(
            reopen_issue_reply(7, IssueReopenOutcome::Reopened),
            serde_json::json!({ "issue": 7, "status": "open" })
        );
        assert_eq!(
            reopen_issue_reply(7, IssueReopenOutcome::AlreadyOpen),
            serde_json::json!({ "issue": 7, "status": "already_open" })
        );
    }

    /// The tool refuses an unknown reason on GitLab too, where the close sends none.
    /// The remote's owner and the issue number don't exist, so a regressed guard
    /// reaches no real issue.
    #[tokio::test]
    async fn close_issue_refuses_an_unknown_reason_on_gitlab() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-close-reason-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &[
                "remote",
                "add",
                "origin",
                "https://gitlab.com/gd-test-no-such-owner/none.git",
            ],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let h = GitDesktopMcp::with_options(repo, false, true, false, false);
        let error = h
            .close_issue(Parameters(CloseIssueArgs {
                number: 2_147_483_647,
                reason: "garbage".into(),
            }))
            .await
            .expect_err("an unknown reason must be refused");
        assert!(
            error.message.contains("unknown close reason: garbage"),
            "{error:?}"
        );
    }

    /// The command takes its two same-typed message slots positionally, squash first.
    #[test]
    fn merge_pull_request_passes_each_message_to_its_own_slot() {
        let source = include_str!("write_forge.rs").replace("\r\n", "\n");
        let start = source.find("async fn merge_pull_request(").unwrap();
        let body = &source[start..];
        let raw = &body[..body.find("\n    }\n").unwrap()];
        // Comment lines go before the join, so a comment spelling the call can't pass.
        let joined = |text: &str| {
            text.lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .flat_map(str::split_whitespace)
                .collect::<Vec<_>>()
                .join(" ")
        };
        let body = joined(raw);
        let slots = "expected_head, None, messages.squash, messages.merge, ) .await";
        let slotted = "the head and both messages in their slots";
        let slotted_in = |text: &str| first_failing(&[(text.contains(slots), slotted)]);
        assert_eq!(slotted_in(&body), Ok(()), "{body}");
        let swapped = body.replacen(
            "messages.squash, messages.merge,",
            "messages.merge, messages.squash,",
            1,
        );
        assert_ne!(swapped, body);
        fails(slotted_in(&swapped), slotted, "swapped messages");
        // The head rides the sha position, normalized, never dropped or raw.
        for to in ["None, None,", "args.expected_head_sha, None,"] {
            let dropped = body.replacen("expected_head, None,", to, 1);
            assert_ne!(dropped, body, "{to}");
            fails(slotted_in(&dropped), slotted, to);
        }
        let commented = raw.replacen(
            "messages.squash,\n            messages.merge,",
            "messages.merge,\n            messages.squash,\n            \
             // expected_head, None, messages.squash, messages.merge, ) .await",
            1,
        );
        assert_ne!(commented, raw);
        let unstripped = commented.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(unstripped.contains(slots), "a comment spells it");
        fails(slotted_in(&joined(&commented)), slotted, "a commented call");
    }

    const NEEDS_HEAD: &str = "A custom commit message needs expected_head_sha on GitHub and GitLab: pass the headSha that get_pull_request returned, so the message can only land on the commits you read.";

    const NEEDS_FULL_HEAD: &str = "expected_head_sha must be a full 40-character commit id on GitHub: pass the headSha that get_pull_request returned, so the message can only land on the commits you read.";

    #[test]
    fn mcp_merge_head_refusal_refuses_a_github_head_that_is_not_a_full_id() {
        use crate::forge::model::Provider;
        let message = crate::forge::MergeMessages {
            squash: Some(head_msg("s")),
            merge: None,
        };
        let full = "a1b2c3d4".repeat(5);
        for head in [
            "a".repeat(39),
            "a".repeat(64),
            "z".repeat(40),
            format!("{full} "),
            "abc1234".into(),
        ] {
            match mcp_merge_head_refusal(None, &message, Some(&head)) {
                Err(AppError::InvalidArgument(t)) => assert_eq!(t, NEEDS_FULL_HEAD, "{head}"),
                other => panic!("{head}: {other:?}"),
            }
        }
        assert!(mcp_merge_head_refusal(None, &message, Some(&full)).is_ok());
        assert!(mcp_merge_head_refusal(Some(Provider::GitLab), &message, Some("abc1234")).is_ok());
        assert!(mcp_merge_head_refusal(Some(Provider::Bitbucket), &message, Some("abc")).is_ok());
        let none = crate::forge::MergeMessages::default();
        assert!(mcp_merge_head_refusal(None, &none, Some("abc")).is_ok());
    }

    /// The MCP refusal of a closed pull request is the merge's own sentence.
    #[test]
    fn a_closed_pull_request_refusal_reaches_the_tool_as_its_sentence() {
        let err = app_err(AppError::Gh(crate::github::pr::GH_CLOSED_REFUSAL.into()));
        assert_eq!(err.message, crate::github::pr::GH_CLOSED_REFUSAL);
    }

    /// Over the flattened tool body: `forge_pr_merge`'s own Err goes through `app_err`.
    fn merge_tool_propagates_the_merge_error(body: &str) -> Result<(), String> {
        let call = "crate::forge::forge_pr_merge(";
        let Some(at) = body.find(call) else {
            return Err("a `forge_pr_merge` call".into());
        };
        let Some(end) = body[at..].find(';') else {
            return Err("a `;` after the merge call".into());
        };
        first_failing(&[
            (body.matches(call).count() == 1, "one `forge_pr_merge` call"),
            (
                body[at..=at + end].ends_with(") .await .map_err(app_err)?;"),
                "the merge's own error through `app_err`",
            ),
        ])
    }

    #[test]
    fn merge_pull_request_hands_the_merge_error_to_app_err() {
        let source = include_str!("write_forge.rs").replace("\r\n", "\n");
        let start = source.find("async fn merge_pull_request(").unwrap();
        let end = start + source[start..].find("#[tool(").unwrap();
        let body = source[start..end]
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let check = merge_tool_propagates_the_merge_error;
        assert_eq!(check(&body), Ok(()), "{body}");
        let call = "crate::forge::forge_pr_merge(";
        let at = body.find(call).unwrap() + call.len();
        let own = ".map_err(|_| app_err(AppError::Gh(String::new())))?;";
        let own_error = "the merge's own error through `app_err`";
        for (what, mutant, clause) in [
            (
                "a renamed merge",
                body.replacen(call, "crate::forge::forge_pr_merged(", 1),
                "a `forge_pr_merge` call",
            ),
            (
                "a cut-off merge",
                body[..at].to_string(),
                "a `;` after the merge call",
            ),
            (
                "a second merge",
                format!("{body} {call}"),
                "one `forge_pr_merge` call",
            ),
            (
                "own error",
                body.replacen(".await .map_err(app_err)?;", &format!(".await {own}"), 1),
                own_error,
            ),
            (
                "swallowed",
                body.replacen(".await .map_err(app_err)?;", ".await .ok();", 1),
                own_error,
            ),
        ] {
            assert_ne!(mutant, body, "{what}");
            fails(check(&mutant), clause, what);
        }
    }

    /// `merge_pull_request`'s own description, with Rust's `\` line continuations applied.
    fn merge_tool_description(source: &str) -> String {
        let source = source.replace("\r\n", "\n");
        let fn_at = source.find("async fn merge_pull_request(").unwrap();
        let attr_at = source[..fn_at].rfind("#[tool(").unwrap();
        let mut out = String::new();
        let mut lines = source[attr_at..fn_at].split('\n');
        if let Some(first) = lines.next() {
            out.push_str(first);
        }
        for line in lines {
            match out.strip_suffix('\\') {
                Some(kept) => {
                    out = kept.to_string();
                    out.push_str(line.trim_start());
                }
                None => {
                    out.push('\n');
                    out.push_str(line);
                }
            }
        }
        out
    }

    const MERGE_STATE_SENTENCE: &str = "A pull request that is closed (declined or superseded on Bitbucket), already merged or, on GitLab, already being merged is refused, and so is one whose state read failed; nothing is merged then.";

    #[test]
    fn merge_pull_request_description_names_the_state_refusals() {
        let source = include_str!("write_forge.rs").replace("\r\n", "\n");
        let sentence = "the state-refusal sentence in its own description";
        let described = |s: &str| {
            first_failing(&[(
                merge_tool_description(s).contains(MERGE_STATE_SENTENCE),
                sentence,
            )])
        };
        assert_eq!(
            described(&source),
            Ok(()),
            "{}",
            merge_tool_description(&source)
        );
        // The sentence moved onto the tool before it no longer describes this one.
        let raw = "A pull request that is closed (declined or superseded on Bitbucket), \\";
        let fn_at = source.find("async fn merge_pull_request(").unwrap();
        let attr_at = source[..fn_at].rfind("#[tool(").unwrap();
        let start = attr_at + source[attr_at..].find(raw).unwrap();
        let end = start
            + source[start..]
                .find("Requires --allow-remote-write.")
                .unwrap();
        let moved_text = &source[start..end];
        let without = spliced(&source, start..end, "");
        let prev_attr = without[..attr_at].rfind("#[tool(").unwrap();
        let prev_req = prev_attr + without[prev_attr..].find("Requires ").unwrap();
        assert!(
            prev_req < attr_at,
            "the insertion must land on the previous tool"
        );
        let moved = spliced(&without, prev_req..prev_req, moved_text);
        assert_ne!(moved, source);
        assert!(moved.contains(MERGE_STATE_SENTENCE.split(' ').next().unwrap()));
        fails(
            described(&moved),
            sentence,
            "the sentence on the previous tool",
        );
    }

    fn head_msg(t: &str) -> crate::forge::MergeMessage {
        crate::forge::MergeMessage {
            title: t.into(),
            body: String::new(),
        }
    }

    #[test]
    fn mcp_expected_head_drops_a_blank_head() {
        let full = "3b04ca7".repeat(5) + "3b04c";
        for blank in [None, Some(""), Some("  "), Some("\t\n")] {
            assert_eq!(
                mcp_expected_head(blank.map(String::from)),
                None,
                "{blank:?}"
            );
        }
        assert_eq!(
            mcp_expected_head(Some("abc".into())).as_deref(),
            Some("abc")
        );
        assert_eq!(mcp_expected_head(Some(full.clone())), Some(full));
        // With a message, a whitespace-only head is no head at all.
        use crate::forge::model::Provider;
        for provider in [None, Some(Provider::GitLab)] {
            let messages = crate::forge::MergeMessages {
                squash: Some(head_msg("t")),
                merge: None,
            };
            let head = mcp_expected_head(Some("  ".into()));
            match mcp_merge_head_refusal(provider, &messages, head.as_deref()) {
                Err(AppError::InvalidArgument(t)) => assert_eq!(t, NEEDS_HEAD),
                other => panic!("{provider:?}: {other:?}"),
            }
        }
    }

    #[test]
    fn mcp_merge_head_refusal_names_expected_head_sha() {
        use crate::forge::model::Provider;
        let full = "3b04ca7".repeat(5) + "3b04c";
        let heads = [None, Some(""), Some("  "), Some("abc"), Some(full.as_str())];
        let slots = |squash: bool, merge: bool| crate::forge::MergeMessages {
            squash: squash.then(|| head_msg("s")),
            merge: merge.then(|| head_msg("m")),
        };
        for provider in [None, Some(Provider::GitLab), Some(Provider::Bitbucket)] {
            for (squash, merge) in [(false, false), (true, false), (false, true), (true, true)] {
                for head in heads {
                    let got = mcp_merge_head_refusal(provider, &slots(squash, merge), head);
                    let at = format!("{provider:?} {squash} {merge} {head:?}");
                    let has_message = squash || merge;
                    let refused = has_message
                        && provider != Some(Provider::Bitbucket)
                        && head.is_none_or(|h| h.trim().is_empty());
                    let short = has_message
                        && provider.is_none()
                        && !refused
                        && head.is_some_and(|h| !crate::github::pr::is_github_head_oid(h));
                    match got {
                        Err(AppError::InvalidArgument(t)) if refused => {
                            assert_eq!(t, NEEDS_HEAD, "{at}")
                        }
                        Err(AppError::InvalidArgument(t)) if short => {
                            assert_eq!(t, NEEDS_FULL_HEAD, "{at}")
                        }
                        Ok(()) if !refused && !short => {}
                        other => panic!("{at}: {other:?}"),
                    }
                }
            }
        }
    }

    /// The MCP layer asks for the head first; a rebase's no-message refusal is left to
    /// `forge_pr_merge` once a head is given.
    #[test]
    fn mcp_merge_head_refusal_precedes_the_no_message_refusal() {
        let messages = merge_messages_from("rebase", Some("t".into()), None, None, None).unwrap();
        assert!(messages.squash.is_none() && messages.merge.is_some());
        match mcp_merge_head_refusal(None, &messages, None) {
            Err(AppError::InvalidArgument(t)) => assert_eq!(t, NEEDS_HEAD),
            other => panic!("{other:?}"),
        }
        let full = "3b04ca7".repeat(5) + "3b04c";
        assert!(mcp_merge_head_refusal(None, &messages, Some(&full)).is_ok());
    }

    const VALIDATE: &str = "crate::forge::validate_merge_message(m).map_err(app_err)?;";

    fn refuses_before_merging(body: &str) -> Result<(), String> {
        let found = |part: &str, clause: &str| body.find(part).ok_or_else(|| clause.to_string());
        let a = found("merge_messages_from(", "a `merge_messages_from` mapping")?;
        let v = found(VALIDATE, "the shape check")?;
        let b = found(
            "mcp_merge_head_refusal(provider, &messages, expected_head.as_deref())",
            "the head refusal over the normalized head",
        )?;
        let c = found("forge_pr_merge(", "a `forge_pr_merge` call")?;
        first_failing(&[
            (a < v, "the mapping ahead of the shape check"),
            (v < b, "the shape check ahead of the head refusal"),
            (b < c, "the head refusal ahead of the merge"),
        ])
    }

    /// Message mapping, then the shape checks, then the head refusal over the normalized
    /// head, then the merge; the result carries no `stacked` key.
    #[test]
    fn merge_pull_request_refuses_before_merging() {
        let source = include_str!("write_forge.rs").replace("\r\n", "\n");
        let body = method_body(&source, "merge_pull_request")
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(str::split_whitespace)
            .collect::<Vec<_>>()
            .join(" ");
        let refuses = refuses_before_merging;
        assert_eq!(refuses(&body), Ok(()), "{body}");
        // The head is normalized before the refusal, and the result carries no `stacked` key.
        let shaped = |body: &str| -> Result<(), String> {
            if !body.contains("let expected_head = mcp_expected_head(args.expected_head_sha);") {
                return Err("the expected head normalized through mcp_expected_head".into());
            }
            if body.contains("stacked") {
                return Err("no `stacked` key in the result".into());
            }
            Ok(())
        };
        assert_eq!(shaped(&body), Ok(()));
        for (mutant, clause) in [
            (
                body.replacen(
                    "mcp_expected_head(args.expected_head_sha)",
                    "args.expected_head_sha",
                    1,
                ),
                "the expected head normalized through mcp_expected_head",
            ),
            (
                format!("{body} let stacked = true;"),
                "no `stacked` key in the result",
            ),
        ] {
            assert_eq!(shaped(&mutant), Err(clause.to_string()));
        }
        let call = "mcp_merge_head_refusal(provider, &messages, expected_head.as_deref()).map_err(app_err)?;";
        assert!(body.contains(call), "{body}");
        let moved = format!("{} {call}", body.replacen(call, "", 1));
        fails(
            refuses(&moved),
            "the head refusal ahead of the merge",
            "a late refusal",
        );
        let raw = body.replacen(
            "expected_head.as_deref())",
            "args.expected_head_sha.as_deref())",
            1,
        );
        assert_ne!(raw, body);
        fails(
            refuses(&raw),
            "the head refusal over the normalized head",
            "a raw head",
        );
        let check = format!(
            "for m in [&messages.squash, &messages.merge].into_iter().flatten() {{ {VALIDATE} }}"
        );
        assert!(body.contains(&check), "{body}");
        let late = body
            .replacen(&check, "", 1)
            .replacen(call, &format!("{call} {check}"), 1);
        assert!(late.contains(&format!("{call} {check}")));
        fails(
            refuses(&late),
            "the shape check ahead of the head refusal",
            "a late shape check",
        );
        for (what, mutant, clause) in [
            (
                "no mapping",
                body.replacen("merge_messages_from(", "merge_msgs(", 1),
                "a `merge_messages_from` mapping",
            ),
            (
                "no shape check",
                body.replacen(VALIDATE, "", 1),
                "the shape check",
            ),
            (
                "no merge",
                body.replacen("forge_pr_merge(", "forge_pr_merged(", 1),
                "a `forge_pr_merge` call",
            ),
            (
                "a mapping after the shape check",
                body.replacen("merge_messages_from(", "merge_msgs(", 1)
                    .replacen(VALIDATE, &format!("{VALIDATE} merge_messages_from("), 1),
                "the mapping ahead of the shape check",
            ),
        ] {
            assert_ne!(mutant, body, "{what}");
            fails(refuses(&mutant), clause, what);
        }
    }

    /// A malformed message is refused by its shape before the head is asked for, and
    /// before the provider is detected, so nothing is spawned.
    #[tokio::test]
    async fn merge_pull_request_checks_the_message_before_the_head() {
        let h = GitDesktopMcp::with_options("/tmp/x".into(), false, true, false, false);
        let merge = |strategy: &str, title: &str, merge_title: Option<&str>| {
            h.merge_pull_request(Parameters(MergePullRequestArgs {
                number: 1,
                strategy: Some(strategy.into()),
                delete_branch: false,
                commit_title: Some(title.into()),
                commit_body: None,
                merge_commit_title: merge_title.map(String::from),
                merge_commit_body: None,
                expected_head_sha: None,
            }))
        };
        for error in [
            merge("merge", "  ", None).await.unwrap_err(),
            merge("squash", "t", Some("\t")).await.unwrap_err(),
        ] {
            assert!(
                error.message.contains("The commit title can't be empty."),
                "{}",
                error.message
            );
            assert!(
                !error.message.contains("expected_head_sha"),
                "{}",
                error.message
            );
        }
    }

    #[tokio::test]
    async fn create_pull_request_refuses_session_publish_before_repo_access() {
        let h = GitDesktopMcp::with_options("/tmp/x".into(), false, true, true, false);
        for head in ["gd/session/x", "GD/Session/x", "feature/x"] {
            let error = h
                .create_pull_request(Parameters(CreatePullRequestArgs {
                    base: "main".into(),
                    head: head.into(),
                    title: "t".into(),
                    body: String::new(),
                    draft: false,
                    labels: None,
                    assignees: None,
                    reviewers: None,
                }))
                .await
                .expect_err("the bound path is not a repository");
            if head == "feature/x" {
                assert!(!error.message.contains("reserved for agent sessions"));
                assert!(!error.message.contains("won't push or publish it"));
            } else {
                assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
                assert!(error.message.contains("reserved for agent sessions"));
                assert!(error.message.contains("won't push or publish it"));
            }
        }
    }

    /// NETWORK BAN: the repository has NO `origin` and every call carries an empty title,
    /// so a removed guard ends in the GitHub arm's local title refusal.
    #[tokio::test]
    async fn keep_local_refuses_create_pull_request_as_invalid_params() {
        use crate::git::runner::TestGitEnv;
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-keep-local-pr-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        // A hostless three-slash origin, pinned non-mirror against a global
        // `remote.origin.*`, keeps `detect_non_github` off any host read.
        let url = format!(
            "file:///{}",
            repo.replace('\\', "/").trim_start_matches('/')
        ) + "/nowhere.git";
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.name", "t"],
            &["config", "user.email", "t@example.com"],
            &["config", "remote.origin.url", url.as_str()],
            &["config", "remote.origin.mirror", "false"],
            &["commit", "-q", "--allow-empty", "-m", "seed"],
            &["branch", "feat/x"],
        ] {
            let out = std::process::Command::new("git")
                .test_git_env()
                .current_dir(&repo)
                .args(args)
                .output()
                .expect("spawn git");
            assert!(out.status.success(), "git {args:?}");
        }
        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", true)
            .await
            .unwrap();
        let h = GitDesktopMcp::with_options(repo.clone(), false, true, true, false);
        let create = || {
            h.create_pull_request(Parameters(CreatePullRequestArgs {
                base: "main".into(),
                head: "feat/x".into(),
                title: String::new(),
                body: String::new(),
                draft: false,
                labels: None,
                assignees: None,
                reviewers: None,
            }))
        };
        let error = create().await.expect_err("a marked head must not publish");
        assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert!(
            error.message.contains("\"feat/x\" is marked Keep local"),
            "{error:?}"
        );

        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", false)
            .await
            .unwrap();
        let error = create()
            .await
            .expect_err("the empty title is refused locally");
        assert!(
            error.message.contains("a PR title is required"),
            "{error:?}"
        );
    }

    #[test]
    fn pr_create_result_warns_only_when_the_followup_failed() {
        let outcome = |followup_error: Option<&str>| crate::attachments::PrCreateOutcome {
            pr: crate::github::pr::PrRef {
                number: 7,
                url: "https://github.com/o/r/pull/7".into(),
            },
            failed_attachments: Vec::new(),
            followup_error: followup_error.map(str::to_string),
        };
        let bare = serde_json::to_value(crate::github::pr::PrRef {
            number: 7,
            url: "https://github.com/o/r/pull/7".into(),
        })
        .unwrap();
        assert_eq!(pr_create_result(outcome(None)), bare);

        let warned = pr_create_result(outcome(Some("could not add label: 'x' not found")));
        assert_eq!(warned["number"], 7);
        assert_eq!(warned["url"], "https://github.com/o/r/pull/7");
        assert_eq!(
            warned["followup_warning"],
            "The pull request was created, but its labels and assignees may not have been \
             applied: could not add label: 'x' not found"
        );
        assert_eq!(warned.as_object().unwrap().len(), 3);
    }

    #[test]
    fn created_warning_names_what_could_not_be_read() {
        for noun in ["pull request", "merge request", "issue", "discussion"] {
            assert_eq!(
                created_warning(noun, false).as_deref(),
                Some(
                    format!(
                        "Created the {noun}, but its number couldn't be read. Find it in the \
                         list before creating another."
                    )
                    .as_str()
                ),
            );
        }
        assert_eq!(
            created_warning("release", false).as_deref(),
            Some(
                "Created the release, but its link couldn't be read. Find it on the releases \
                 page before creating another."
            ),
        );
        for noun in [
            "pull request",
            "merge request",
            "issue",
            "discussion",
            "release",
        ] {
            assert_eq!(created_warning(noun, true), None, "{noun}");
        }

        let json = serde_json::json!({ "number": 7, "url": "u" });
        assert_eq!(with_created_warning(json.clone(), None), json);
        let warned = with_created_warning(json.clone(), Some("w".into()));
        assert_eq!(warned["created_warning"], "w");
        assert_eq!(warned["number"], 7);
        assert_eq!(warned["url"], "u");
        assert_eq!(warned.as_object().unwrap().len(), 3);

        let unknown = pr_create_result(crate::attachments::PrCreateOutcome {
            pr: crate::github::pr::PrRef {
                number: 0,
                url: String::new(),
            },
            failed_attachments: Vec::new(),
            followup_error: Some("cause".into()),
        });
        let both = with_created_warning(unknown, created_warning("pull request", false));
        assert!(both.get("followup_warning").is_some(), "{both}");
        assert!(both.get("created_warning").is_some(), "{both}");

        use crate::forge::model::Provider;
        assert_eq!(mcp_pr_noun(Some(Provider::GitLab)), "merge request");
        assert_eq!(mcp_pr_noun(Some(Provider::Bitbucket)), "pull request");
        assert_eq!(mcp_pr_noun(None), "pull request");
    }

    /// The `impl` method `name` in LF-normalized `source`, from its `fn` to its own closing
    /// brace: the first line that is exactly four spaces and `}`. rustfmt indents a method
    /// body eight or more, so braces in strings or nested blocks never end it early;
    /// `wiring_body`'s column-0 cut would run on to the end of the `impl`.
    fn method_body<'a>(source: &'a str, name: &str) -> &'a str {
        let start = source.find(&format!("fn {name}(")).expect(name);
        let line = &source[source[..start].rfind('\n').map_or(0, |i| i + 1)..start];
        assert!(
            line.starts_with("    ") && !line[4..].starts_with(char::is_whitespace),
            "{name} is not an impl method: {line:?}"
        );
        let end = source[start..].find("\n    }\n").expect(name) + "\n    }".len();
        &source[start..start + end]
    }

    /// A known number returns before any provider detection; the noun comes from the
    /// provider; every create tool attaches the warning.
    #[test]
    fn created_warnings_are_wired_into_every_create_tool() {
        let source = include_str!("write_forge.rs");
        // A `return None` ahead of the first provider detection of any callee suffix (a method's
        // name follows its receiver), the gate `if number != 0 { return None; }` as a body
        // statement starting before that detection, and a plain mcp_pr_noun call; else the
        // first unmet clause.
        // A detection (call or method) read by token shape panics on its receiver read (none
        // today), failing closed; a return read by token shape is an unstructured Return whose
        // `expr()` read panics, failing closed too.
        let early = |s: &Scan| -> Result<(), String> {
            let detect = s
                .reach("detect_non_github")
                .iter()
                .map(|n| n.receiver().map_or(n.at().start, |r| r.at().end))
                .min();
            let known = s
                .nodes()
                .kind(Kind::Return)
                .filter(|r| r.expr().is_some_and(|e| e.is("None")))
                .first();
            let Some(detect) = known
                .zip(detect)
                .filter(|(r, d)| r.at().start < *d)
                .map(|(_, d)| d)
            else {
                return Err("known number returns first".into());
            };
            let gate = s.stmts().filter(|st| {
                st.expr().is_some_and(|i| {
                    i.kind() == Kind::If
                        && i.cond().is_some_and(|c| c.is("number != 0"))
                        && i.else_body().is_none()
                        && i.stmts().len() == 1
                        && i.stmts().iter().all(|r| {
                            r.expr().is_some_and(|e| {
                                e.kind() == Kind::Return && e.expr().is_some_and(|v| v.is("None"))
                            })
                        })
                })
            });
            let Some(gate) = gate.iter().map(|st| st.at().start).min() else {
                return Err("no `if number != 0 { return None; }` body statement".into());
            };
            if gate >= detect {
                return Err("the known-number gate follows a detection".into());
            }
            if s.calls("mcp_pr_noun").is_empty() {
                return Err("noun from provider".into());
            }
            Ok(())
        };
        let scan = Scan::of_fn("mcp_server/write_forge.rs", source, "created_pr_warning");
        if let Err(clause) = early(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let first = "known number returns first";
        let gate_at = scan
            .nodes()
            .kind(Kind::If)
            .filter(|i| i.cond().is_some_and(|c| c.is("number != 0")))
            .expect_one()
            .stmt()
            .unwrap()
            .at();
        let detection_end = scan
            .reach("detect_non_github")
            .expect_one()
            .stmt()
            .unwrap()
            .at()
            .end;
        for (what, mutant, clause) in [
            (
                "the gate after the detection behind a guarded return",
                prepended(
                    scan.label(),
                    &format!(
                        "{}{}\n    {}{}",
                        &body[..gate_at.start],
                        &body[gate_at.end..detection_end],
                        &body[gate_at.clone()],
                        &body[detection_end..],
                    ),
                    "if repo.is_empty() { return None; }",
                ),
                "the known-number gate follows a detection",
            ),
            (
                "a detection ahead of the known number",
                prepended(
                    scan.label(),
                    &body,
                    "let early = crate::forge::detect_non_github(repo).await;",
                ),
                first,
            ),
            (
                "a literal noun",
                body.replace("mcp_pr_noun(provider)", "\"pull request\""),
                "noun from provider",
            ),
            (
                "a longer-named noun",
                body.replacen("mcp_pr_noun(", "xmcp_pr_noun(", 1),
                "noun from provider",
            ),
            (
                "a return of something else",
                body.replacen("return None;", "return Some(String::new());", 1),
                first,
            ),
            (
                "an inverted known-number test",
                {
                    let c = scan
                        .nodes()
                        .kind(Kind::If)
                        .filter(|i| i.cond().is_some_and(|c| c.is("number != 0")))
                        .expect_one()
                        .cond()
                        .unwrap()
                        .at();
                    spliced(&body, c.start..c.end, "number == 0")
                },
                "no `if number != 0 { return None; }` body statement",
            ),
            (
                "a binding instead of the return",
                body.replacen("return None;", "let _x = None;", 1),
                first,
            ),
            (
                "an early suffixed detection",
                prepended(scan.label(), &body, "xdetect_non_github(a);"),
                first,
            ),
            (
                "an early method detection",
                prepended(scan.label(), &body, "x.detect_non_github(a);"),
                first,
            ),
            (
                "an early detection inside a method detection's receiver",
                prepended(
                    scan.label(),
                    &body,
                    "(detect_non_github(a), { return None }).detect_non_github(b);",
                ),
                first,
            ),
            (
                "a literal noun call",
                prepended(
                    scan.label(),
                    &body.replacen("mcp_pr_noun(provider)", "other(provider)", 1),
                    "let _ = \"mcp_pr_noun(provider)\";",
                ),
                "noun from provider",
            ),
            (
                "a literal known-number return",
                prepended(
                    scan.label(),
                    &body.replacen("return None;", "let _x = None;", 1),
                    "let _ = \"return None\";",
                ),
                first,
            ),
        ] {
            flips(&early, &scan, &mutant, what, clause);
        }
        holds(
            &early,
            &scan,
            &prepended(
                scan.label(),
                &body,
                "if false { return Some(String::new()); }",
            ),
            "another return ahead",
        );
        holds(
            &early,
            &scan,
            &spliced(
                &body,
                gate_at.end..gate_at.end,
                "\n    (return None).detect_non_github(a);",
            ),
            "a return inside a detection's receiver after the gate",
        );
        holds(
            &early,
            &scan,
            &prepended(scan.label(), &body, "let _ = \"detect_non_github(repo)\";"),
            "a literal detection ahead",
        );
        let tools = [
            "create_pull_request",
            "create_issue",
            "create_discussion",
            "create_release",
        ];
        let source = source.replace("\r\n", "\n");
        let wired = |source: &str, name: &str| -> Result<(), String> {
            if method_body(source, name)
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .any(|line| line.contains("with_created_warning("))
            {
                Ok(())
            } else {
                Err(format!("a `with_created_warning` call in `{name}`"))
            }
        };
        for name in tools {
            let body = method_body(&source, name);
            assert_eq!(wired(&source, name), Ok(()), "{name}\n{body}");
            for other in tools.iter().filter(|&&other| other != name) {
                assert!(
                    !body.contains(&format!("fn {other}(")),
                    "{name}'s body runs into {other}"
                );
            }
            let mutant = source.replacen(
                body,
                &body.replace("with_created_warning(", "json_result("),
                1,
            );
            for other in tools {
                let want = if other == name {
                    Err(format!("a `with_created_warning` call in `{name}`"))
                } else {
                    Ok(())
                };
                assert_eq!(
                    wired(&mutant, other),
                    want,
                    "dropping {name}'s warning: {other}"
                );
            }
        }
    }

    #[test]
    fn lean_reads_branch_on_the_github_arm() {
        for (name, calls) in [
            (
                "pr_title_body_to_preserve",
                vec!["gh_pr_title_body", "forge_pr_view"],
            ),
            (
                "issue_title_body_to_preserve",
                vec!["gh_issue_title_body", "forge_issue_view"],
            ),
            (
                "labelable_node_id",
                vec![
                    "gh_pr_node_id",
                    "gh_issue_node_id",
                    "forge_pr_view",
                    "forge_issue_view",
                ],
            ),
        ] {
            // Ok when the fn asks on_github and calls each listed callee.
            // With one lean read and one fallback, the first lean call sits in the then branch of
            // the `if` on on_github, and the fallback of any callee suffix whose name comes first
            // (a method's name follows its receiver) sits in its else branch, which orders the two.
            // Else the first unmet clause.
            // A fallback read by token shape panics on its receiver read (none today), failing
            // closed.
            let lean = |s: &Scan| -> Result<(), String> {
                if s.calls("on_github").is_empty() {
                    return Err("asks on_github".into());
                }
                for c in &calls {
                    if s.calls(c).is_empty() {
                        return Err(format!("calls {c}"));
                    }
                }
                // With four callees, the match on `(target, on_github(repo).await)` holds exactly
                // the four unguarded arms in order, each reaching its own callee and no other.
                if let [pr_read, issue_read, pr_view, issue_view] = calls.as_slice() {
                    let Some(m) = s
                        .nodes()
                        .kind(Kind::Match)
                        .filter(|m| {
                            m.expr()
                                .is_some_and(|e| e.is("(target, on_github(repo).await)"))
                        })
                        .first()
                    else {
                        return Err("no match on `(target, on_github(repo).await)`".into());
                    };
                    // The match's own arms: a match nested in an arm's body adds none.
                    let mut arms: Vec<_> = s
                        .nodes()
                        .kind(Kind::Arm)
                        .filter(|a| a.parent() == Some(m))
                        .iter()
                        .collect();
                    arms.sort_by_key(|a| a.at().start);
                    let want = [
                        ("(\"mr\", true)", pr_read),
                        ("(\"mr\", false)", pr_view),
                        ("(_, true)", issue_read),
                        ("(_, false)", issue_view),
                    ];
                    if arms.len() != want.len() {
                        return Err(format!("expected 4 match arms, found {}", arms.len()));
                    }
                    for (arm, (pat, own)) in arms.iter().zip(want) {
                        if arm.pat() != Some(tokens(pat)) || arm.guard().is_some() {
                            return Err(format!("no unguarded `{pat}` arm in its place"));
                        }
                        // Implied by the arm's own clause: a match arm always has a body.
                        let Some(value) = arm.body() else {
                            return Err(format!("the `{pat}` arm has no body"));
                        };
                        for c in &calls {
                            if s.reach(c).within(&value).is_empty() == (c == own) {
                                return Err(format!(
                                    "the `{pat}` arm does not reach `{own}` alone"
                                ));
                            }
                        }
                    }
                }
                if let [read, fallback] = calls.as_slice() {
                    let branch = s
                        .nodes()
                        .kind(Kind::If)
                        .filter(|i| i.cond().is_some_and(|c| c.is("on_github(repo).await")))
                        .first();
                    let in_then = branch.and_then(|i| i.body()).is_some_and(|t| {
                        s.calls(read).first().is_some_and(|r| {
                            s.calls(read).within(&t).iter().any(|w| w.at() == r.at())
                        })
                    });
                    if !in_then {
                        return Err("lean read in the GitHub branch".into());
                    }
                    let in_else = branch.and_then(|i| i.else_body()).is_some_and(|e| {
                        s.reach(fallback)
                            .iter()
                            .min_by_key(|n| n.receiver().map_or(n.at().start, |r| r.at().end))
                            .is_some_and(|f| {
                                s.reach(fallback)
                                    .within(&e)
                                    .iter()
                                    .any(|w| w.at() == f.at())
                            })
                    });
                    if !in_else {
                        return Err("fallback in the else branch".into());
                    }
                }
                Ok(())
            };
            let scan = Scan::of_fn(
                "mcp_server/write_forge.rs",
                include_str!("write_forge.rs"),
                name,
            );
            if let Err(clause) = lean(&scan) {
                panic!("{}: {clause}", scan.label());
            }
            let body = open_text(&scan);
            if body.contains("(target, on_github(repo).await)") {
                let unmatched = body.replacen(
                    "(target, on_github(repo).await)",
                    "(target, on_github(repo))",
                    1,
                );
                flips(
                    &lean,
                    &scan,
                    &unmatched,
                    "no target match",
                    "no match on `(target, on_github(repo).await)`",
                );
            }
            let mut controls = vec![
                (
                    "a renamed on_github".to_string(),
                    body.replacen("on_github(", "other(", 1),
                    "asks on_github".to_string(),
                ),
                (
                    "a longer-named on_github".to_string(),
                    body.replacen("on_github(", "xon_github(", 1),
                    "asks on_github".to_string(),
                ),
                (
                    "a literal on_github".to_string(),
                    prepended(
                        scan.label(),
                        &body.replacen("on_github(", "other(", 1),
                        "let _ = \"on_github(repo)\";",
                    ),
                    "asks on_github".to_string(),
                ),
            ];
            for c in &calls {
                for to in ["other(".to_string(), format!("x{c}(")] {
                    controls.push((
                        format!("{c} renamed to {to}"),
                        body.replacen(&format!("{c}("), &to, 1),
                        format!("calls {c}"),
                    ));
                }
                controls.push((
                    format!("a literal {c}"),
                    prepended(
                        scan.label(),
                        &body.replacen(&format!("{c}("), "other(", 1),
                        &format!("let _ = \"{c}(repo)\";"),
                    ),
                    format!("calls {c}"),
                ));
            }
            if calls.len() == 4 {
                let at = |c: &str| scan.calls(c).expect_one().at();
                let (pr, issue) = (at("gh_pr_node_id"), at("gh_issue_node_id"));
                // The swap control's premise: its splice cuts the body between the two reads.
                assert!(
                    pr.end <= issue.start,
                    "{}: the PR read comes first",
                    scan.label()
                );
                let first_arm = scan
                    .nodes()
                    .kind(Kind::Arm)
                    .filter(|a| a.pat() == Some(tokens("(\"mr\", true)")))
                    .expect_one()
                    .at();
                // `text` with the first arm's pattern guarded: its arrow found with comments
                // and literals blanked, the pattern's end trimmed with comments blanked.
                let guard_first = |text: &str| {
                    let s = Scan::body(scan.label(), text);
                    let arm = s
                        .nodes()
                        .kind(Kind::Arm)
                        .filter(|a| a.pat() == Some(tokens("(\"mr\", true)")))
                        .expect_one()
                        .at();
                    let lexed = lex_rust(s.text()).unwrap_or_else(|e| panic!("{}: {e}", s.label()));
                    let arrow = arm.start + lexed.masked_view()[arm.start..].find("=>").unwrap();
                    let pat_end = arm.start + lexed.code_view()[arm.start..arrow].trim_end().len();
                    spliced(text, pat_end..pat_end, " if number > 0")
                };
                // A match nested in the first arm's body adds no arm to the target match.
                let value = scan
                    .nodes()
                    .kind(Kind::Arm)
                    .filter(|a| a.pat() == Some(tokens("(\"mr\", true)")))
                    .expect_one()
                    .body()
                    .unwrap_or_else(|| panic!("{}: the first arm's body", scan.label()))
                    .at();
                holds(
                    &lean,
                    &scan,
                    &format!(
                        "{}{{ match number {{ 0 => {{}} _ => {{}} }} {} }}{}",
                        &body[..value.start],
                        &body[value.clone()],
                        &body[value.end..]
                    ),
                    "a match nested in the first arm's body",
                );
                // A commented arrow holds alone, and the guard lands on the first arm itself.
                let commented =
                    body.replacen("(\"mr\", true) =>", "(\"mr\", true) /* => x */ =>", 1);
                holds(&lean, &scan, &commented, "a commented arrow");
                let commented_guard = guard_first(&commented);
                assert!(
                    Scan::body(scan.label(), &commented_guard)
                        .nodes()
                        .kind(Kind::Arm)
                        .iter()
                        .any(|a| a.pat() == Some(tokens("(\"mr\", true)"))
                            && a.guard().is_some_and(|g| g.is("number > 0"))),
                    "{}: a guard behind a commented arrow: the arm as spliced",
                    scan.label()
                );
                controls.extend([
                    (
                        "the two lean reads swapped".to_string(),
                        format!(
                            "{}{}{}{}{}",
                            &body[..pr.start],
                            &body[issue.clone()],
                            &body[pr.end..issue.start],
                            &body[pr.clone()],
                            &body[issue.end..]
                        ),
                        "the `(\"mr\", true)` arm does not reach `gh_pr_node_id` alone".to_string(),
                    ),
                    (
                        "a guarded first arm".to_string(),
                        spliced(
                            &body,
                            first_arm.start..first_arm.start,
                            "(\"mr\", true) if number > 0 => todo!(),\n        ",
                        ),
                        "expected 4 match arms, found 5".to_string(),
                    ),
                    (
                        "a guard on the first arm".to_string(),
                        guard_first(&body),
                        "no unguarded `(\"mr\", true)` arm in its place".to_string(),
                    ),
                    (
                        "a guard on the first arm behind a commented arrow".to_string(),
                        commented_guard,
                        "no unguarded `(\"mr\", true)` arm in its place".to_string(),
                    ),
                ]);
            }
            if let [read, fallback] = calls.as_slice() {
                let (in_then, in_else) = (
                    "lean read in the GitHub branch".to_string(),
                    "fallback in the else branch".to_string(),
                );
                let stmt = scan
                    .calls(read)
                    .first()
                    .and_then(|c| c.stmt())
                    .unwrap_or_else(|| panic!("{}: no lean read statement", scan.label()));
                let moved = spliced(&body, stmt.at().start..stmt.at().end, "todo!()").replacen(
                    "} else {",
                    &format!("}} else {{\n        let lean = {};", stmt.src()),
                    1,
                );
                controls.extend([
                    (
                        "another condition".to_string(),
                        body.replacen("on_github(repo)", "on_github(other)", 1),
                        in_then.clone(),
                    ),
                    (
                        "a negated condition".to_string(),
                        body.replacen("if on_github(repo).await", "if !on_github(repo).await", 1),
                        in_then.clone(),
                    ),
                    (
                        "a fallback after the branch".to_string(),
                        format!(
                            "{};\n    {fallback}(a)",
                            body.replacen(&format!("{fallback}("), "other(", 1)
                        ),
                        in_else.clone(),
                    ),
                    (
                        "a fallback after the lean read in the GitHub branch".to_string(),
                        format!(
                            "{}{{ let lean = {}; {fallback}(a); lean }}{}",
                            &body[..stmt.at().start],
                            stmt.src(),
                            &body[stmt.at().end..]
                        ),
                        in_else.clone(),
                    ),
                    (
                        "the lean read in the else branch".to_string(),
                        moved,
                        in_then.clone(),
                    ),
                    (
                        "a lean read ahead of the branch".to_string(),
                        prepended(scan.label(), &body, &format!("{read}(a);")),
                        in_then,
                    ),
                    (
                        "a fallback ahead of the branch".to_string(),
                        prepended(scan.label(), &body, &format!("{fallback}(a);")),
                        in_else.clone(),
                    ),
                    (
                        "a suffixed fallback ahead".to_string(),
                        prepended(scan.label(), &body, &format!("x{fallback}(a);")),
                        in_else.clone(),
                    ),
                    (
                        "a method fallback ahead".to_string(),
                        prepended(scan.label(), &body, &format!("x.{fallback}(a);")),
                        in_else,
                    ),
                ]);
                let wrapped = body.replacen("    if on_github(", "    (if on_github(", 1);
                holds(
                    &lean,
                    &scan,
                    &format!("{wrapped}).{fallback}(x)"),
                    "the branch inside a method fallback's receiver",
                );
                holds(
                    &lean,
                    &scan,
                    &prepended(scan.label(), &body, &format!("let _ = \"{fallback}(a)\";")),
                    "a literal fallback ahead",
                );
                holds(
                    &lean,
                    &scan,
                    &prepended(scan.label(), &body, "if other(repo).await {}"),
                    "another if ahead",
                );
            }
            for (what, mutant, clause) in &controls {
                flips(&lean, &scan, mutant, what, clause);
            }
        }
    }

    #[test]
    fn write_tools_use_lean_read_helpers() {
        const LEAN: [(&str, &str); 3] = [
            ("update_pull_request", "pr_title_body_to_preserve("),
            ("edit_labels", "labelable_node_id("),
            ("update_issue", "issue_title_body_to_preserve("),
        ];
        // The tool whose body misses its lean read helper, if one does.
        fn lean_mismatch(source: &str) -> Result<(), String> {
            for (name, helper) in LEAN {
                let start = source.find(&format!("    async fn {name}(")).unwrap();
                let body = source[start..]
                    .split("\n    }")
                    .next()
                    .unwrap()
                    .lines()
                    .filter(|line| !line.trim_start().starts_with("//"))
                    .collect::<Vec<_>>()
                    .join("\n");
                if !body.contains(helper) {
                    return Err(format!("{name} calls {helper}..)"));
                }
            }
            Ok(())
        }
        let source = include_str!("write_forge.rs").replace("\r\n", "\n");
        assert_eq!(lean_mismatch(&source), Ok(()));
        for (name, helper) in LEAN {
            let start = source.find(&format!("    async fn {name}(")).unwrap();
            let end = start + source[start..].find("\n    }").unwrap();
            assert!(source[start..end].contains(helper), "{name}");
            let edited = source[start..end].replace(helper, "other_read(");
            let mutant = format!("{}{edited}{}", &source[..start], &source[end..]);
            assert_eq!(
                lean_mismatch(&mutant),
                Err(format!("{name} calls {helper}..)"))
            );
        }
    }

    /// With ALL flags false, EVERY forge remote-write tool must return the
    /// `--allow-remote-write` gate error before touching the network. Params carry
    /// throwaway values — the gate fires first, so they are never read.
    #[tokio::test]
    async fn all_write_tools_gated_on_allow_remote_write() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, false, false);

        macro_rules! assert_gated {
            ($call:expr) => {{
                let err = $call
                    .await
                    .expect_err("expected the remote-write gate to fire");
                let msg = err.to_string();
                assert!(
                    msg.contains("--allow-remote-write"),
                    "gate error should name --allow-remote-write, got: {msg}"
                );
            }};
        }

        assert_gated!(h.create_issue(Parameters(CreateIssueArgs {
            title: "t".into(),
            body: String::new(),
            labels: Vec::new(),
            assignees: Vec::new(),
        })));
        assert_gated!(h.comment_issue(Parameters(CommentIssueArgs {
            number: 1,
            body: "b".into(),
        })));
        assert_gated!(h.close_issue(Parameters(CloseIssueArgs {
            number: 1,
            reason: String::new(),
        })));
        assert_gated!(h.reopen_issue(Parameters(ReopenIssueArgs { number: 1 })));
        assert_gated!(h.comment_pull_request(Parameters(CommentPullRequestArgs {
            number: 1,
            body: "b".into(),
        })));
        assert_gated!(h.create_pull_request(Parameters(CreatePullRequestArgs {
            base: "main".into(),
            head: "feature".into(),
            title: "t".into(),
            body: String::new(),
            draft: false,
            labels: None,
            assignees: None,
            reviewers: None,
        })));
        assert_gated!(h.merge_pull_request(Parameters(MergePullRequestArgs {
            number: 1,
            strategy: None,
            delete_branch: false,
            commit_title: None,
            commit_body: None,
            merge_commit_title: None,
            merge_commit_body: None,
            expected_head_sha: None,
        })));
        assert_gated!(h.update_pull_request(Parameters(UpdatePullRequestArgs {
            number: 1,
            title: Some("t".into()),
            body: Some("b".into()),
            base: None,
        })));
        assert_gated!(
            h.create_pull_request_stack(Parameters(CreatePullRequestStackArgs {
                pull_requests: vec![1, 2],
            }))
        );
        assert_gated!(
            h.add_to_pull_request_stack(Parameters(AddToPullRequestStackArgs {
                stack_number: 1,
                pull_requests: vec![3],
            }))
        );
        assert_gated!(h.dissolve_pull_request_stack(Parameters(StackNumberArg { stack_number: 1 })));
        assert_gated!(
            h.set_pull_request_draft(Parameters(SetPullRequestDraftArgs {
                number: 1,
                draft: true,
            }))
        );
        assert_gated!(h.close_pull_request(Parameters(NumberArg { number: 1 })));
        assert_gated!(h.reopen_pull_request(Parameters(NumberArg { number: 1 })));
        assert_gated!(h.request_reviewers(Parameters(RequestReviewersArgs {
            number: 1,
            reviewers: vec!["octocat".into()],
        })));
        assert_gated!(h.edit_labels(Parameters(EditLabelsArgs {
            kind: "pr".into(),
            number: 1,
            add: vec!["bug".into()],
            remove: Vec::new(),
        })));
        // An invalid color: without the gate, validation refuses before any spawn, so the
        // assertion fails on the missing gate sentence rather than reaching a forge.
        assert_gated!(h.create_label(Parameters(CreateLabelArgs {
            name: "bug".into(),
            color: "#zzz".into(),
            description: None,
        })));
        assert_gated!(h.set_issue_assignees(Parameters(SetAssigneesArgs {
            number: 1,
            assignees: vec!["octocat".into()],
        })));
        assert_gated!(h.set_pull_request_assignees(Parameters(SetAssigneesArgs {
            number: 1,
            assignees: vec!["octocat".into()],
        })));
        assert_gated!(h.approve_pull_request(Parameters(NumberArg { number: 1 })));
        assert_gated!(h.withdraw_pull_request_approval(Parameters(NumberArg { number: 1 })));
        assert_gated!(
            h.reply_to_review_thread(Parameters(ReplyToReviewThreadArgs {
                number: 1,
                thread_id: "t".into(),
                body: "b".into(),
            }))
        );
        assert_gated!(h.resolve_review_thread(Parameters(ResolveReviewThreadArgs {
            number: 1,
            thread_id: "t".into(),
            resolved: true,
        })));
        assert_gated!(h.rerun_workflow_run(Parameters(RunIdArg { run_id: CiId(1) })));
        assert_gated!(h.cancel_workflow_run(Parameters(RunIdArg { run_id: CiId(1) })));
        assert_gated!(h.dispatch_workflow(Parameters(DispatchWorkflowArgs {
            workflow: "ci.yml".into(),
            git_ref: "main".into(),
            inputs: HashMap::new(),
        })));
        assert_gated!(h.create_release(Parameters(CreateReleaseArgs {
            tag: "v1.0.0".into(),
            title: String::new(),
            notes: String::new(),
            draft: false,
            prerelease: false,
        })));
        assert_gated!(h.update_release(Parameters(UpdateReleaseArgs {
            tag: "v1.0.0".into(),
            title: Some("t".into()),
            notes: Some("n".into()),
            draft: Some(false),
            prerelease: Some(false),
            sync_updater_notes: None,
        })));
        assert_gated!(h.create_review_thread(Parameters(CreateReviewThreadArgs {
            number: 1,
            path: "src/x.rs".into(),
            line: 1,
            side: "new".into(),
            start_line: None,
            body: "b".into(),
        })));
        assert_gated!(h.request_changes(Parameters(RequestChangesArgs {
            number: 1,
            body: "b".into(),
        })));
        assert_gated!(h.withdraw_change_request(Parameters(NumberArg { number: 1 })));
        assert_gated!(h.update_issue(Parameters(UpdateIssueArgs {
            number: 1,
            title: Some("t".into()),
            body: Some("b".into()),
        })));
        assert_gated!(h.set_issue_milestone(Parameters(SetIssueMilestoneArgs {
            number: 1,
            milestone: Some(1),
        })));
        assert_gated!(h.add_reaction(Parameters(ReactionArgs {
            kind: "issue".into(),
            number: 1,
            content: "THUMBS_UP".into(),
            subject_id: String::new(),
        })));
        assert_gated!(h.remove_reaction(Parameters(ReactionArgs {
            kind: "pr".into(),
            number: 1,
            content: "HEART".into(),
            subject_id: String::new(),
        })));
        assert_gated!(h.create_discussion(Parameters(CreateDiscussionArgs {
            title: "t".into(),
            body: String::new(),
            category: "General".into(),
        })));
        assert_gated!(h.comment_discussion(Parameters(CommentDiscussionArgs {
            number: 1,
            body: "b".into(),
        })));
        assert_gated!(
            h.mark_discussion_answer(Parameters(MarkDiscussionAnswerArgs {
                comment_id: "c".into(),
                answer: true,
            }))
        );
        assert_gated!(h.close_discussion(Parameters(CloseDiscussionArgs {
            number: 1,
            reason: String::new(),
        })));
        assert_gated!(h.reopen_discussion(Parameters(NumberArg { number: 1 })));
    }

    /// The reaction tools reject an unknown `content` with an actionable error that
    /// lists the valid vocabulary — before any network call. (The gate is open here so
    /// validation, which runs after it, is what fires.)
    #[tokio::test]
    async fn reaction_rejects_unknown_content() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, true, false, false);
        let err = h
            .add_reaction(Parameters(ReactionArgs {
                kind: "issue".into(),
                number: 1,
                content: "PARTY".into(),
                subject_id: String::new(),
            }))
            .await
            .expect_err("expected an unknown-reaction rejection");
        let msg = err.to_string();
        assert!(msg.contains("unknown reaction: PARTY"), "got: {msg}");
        assert!(
            msg.contains("THUMBS_UP"),
            "should list valid values, got: {msg}"
        );
    }

    /// The reaction tools reject an unknown `kind` (not issue/pr) with an actionable
    /// error before any network call.
    #[tokio::test]
    async fn reaction_rejects_unknown_kind() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, true, false, false);
        let err = h
            .remove_reaction(Parameters(ReactionArgs {
                kind: "discussion".into(),
                number: 1,
                content: "EYES".into(),
                subject_id: String::new(),
            }))
            .await
            .expect_err("expected an unknown-kind rejection");
        assert!(err.to_string().contains("kind must be"), "got: {}", err);
    }

    /// The updater-sync gate: a sync only fires for notes the edit actually wrote,
    /// and never against the caller's opt-out. Syncing empty notes would blank a
    /// live manifest, since the edit sends empty notes with no notes flag and gh keeps the
    /// body; non-empty notes go on stdin behind `--notes-file -`.
    #[test]
    fn updater_notes_to_sync_gates_empty_notes_and_the_opt_out() {
        assert_eq!(updater_notes_to_sync(None, None), None, "no notes, no sync");
        assert_eq!(
            updater_notes_to_sync(Some("   "), None),
            None,
            "whitespace-only notes leave the body untouched, so nothing to sync"
        );
        assert_eq!(
            updater_notes_to_sync(Some("n"), Some(false)),
            None,
            "the caller's opt-out wins over real notes"
        );
        assert_eq!(
            updater_notes_to_sync(Some(" n "), None),
            Some("n".to_string()),
            "the synced text is trimmed, like the text the edit wrote"
        );
    }
}
