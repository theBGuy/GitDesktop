//! The GitHub [`Forge`](super::Forge) implementation.
//!
//! `gh` already handles Enterprise hosts and multi-account auth, so this is a **thin
//! adapter** over the existing `github::*` (gh-CLI-backed) code, never a rewrite —
//! each function delegates to the matching `gh_*`.

use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::forge::model::{
    namespace_set, Capabilities, ForgeForkActivity, ForgeForkDivergence, ForgeForkEntry,
    ForgeForkResult, ForgeRepo, ForgeRepoList, ForgeSearchList, ForgeSearchRepo, ForgeStatus,
    Implemented, Provider,
};
use crate::forge::session::{classify_gh_failure, GhFailure};
use crate::forge::{
    validate_owner, validate_repo_name, Forge, FORK_LIST_CAP, FORK_POLL_ATTEMPTS, FORK_POLL_DELAY,
};
use crate::github::pr::{
    gh_list_repos, gh_status, gh_viewer_login, gh_viewer_login_fresh, repo_star_status_outcome,
    GhRepo, GhStatus,
};
use crate::github::repo_meta::{invalidate_repo_meta_after, repo_object_ok};
use crate::github::runner::{run_gh, run_gh_raw, GH_NETWORK_TIMEOUT, GH_TIMEOUT};
use crate::github::{gh_failure_reason, gh_unreadable};

/// GitHub via the `gh` CLI. Unit struct — `gh` carries all the state (auth, host).
pub struct GitHubForge;

/// Map the GitHub-shaped `GhStatus` onto the neutral `ForgeStatus`. Pure (no I/O)
/// so it's unit-testable: a repo `gh` recognizes is a GitHub repo with the full
/// capability set; an unrecognized one carries no provider and no capabilities,
/// matching `gh_status`'s own `repo: None`.
pub(crate) fn from_gh_status(gh: GhStatus) -> ForgeStatus {
    let provider = gh.repo.as_ref().map(|_| Provider::GitHub);
    ForgeStatus {
        provider,
        installed: gh.installed,
        authenticated: gh.authenticated,
        repo: gh.repo,
        host: gh.host,
        login: gh.login,
        capabilities: match provider {
            Some(p) => Capabilities::for_provider(p),
            None => Capabilities::none(),
        },
        implemented: match provider {
            Some(p) => Implemented::for_provider(p),
            None => Implemented::none(),
        },
        probe_error: gh.probe_error,
        reset_at: gh.reset_at,
    }
}

impl Forge for GitHubForge {
    async fn status(&self, repo_path: &str) -> AppResult<ForgeStatus> {
        Ok(from_gh_status(gh_status(repo_path.to_string()).await?))
    }
}

/// Map a GitHub repo (gh shape) onto the neutral [`ForgeRepo`] — 1:1, since the
/// neutral model was sized from `GhRepo`.
fn from_gh_repo(r: GhRepo) -> ForgeRepo {
    ForgeRepo {
        full_name: r.name_with_owner,
        owner: r.owner,
        name: r.name,
        private: r.private,
        archived: r.archived,
        fork: r.fork,
        clone_url: r.clone_url,
        ssh_url: r.ssh_url,
        description: r.description,
        pushed_at: r.pushed_at,
    }
}

/// The signed-in GitHub user's repositories, for the clone browser.
pub async fn list_repos() -> AppResult<ForgeRepoList> {
    let gh = gh_list_repos().await?;
    Ok(ForgeRepoList {
        // A GitHub login IS its personal namespace, so the viewer is the whole set;
        // org repos stay forkable.
        owned_namespaces: namespace_set([gh.viewer.clone()]),
        viewer: gh.viewer,
        repos: gh.repos.into_iter().map(from_gh_repo).collect(),
    })
}

/// The viewer's owned namespaces, without `list_repos`' repo page. Shares
/// [`gh_viewer_login`] with it, so a failed viewer read errors here exactly as it does
/// there. Ambient identity (default host): the GitHub Fork gate itself reads
/// `gh_status`'s host-scoped login, so this arm is not a drop-in for it on
/// multi-account or Enterprise setups.
pub async fn owned_namespaces() -> AppResult<Vec<String>> {
    // A GitHub login IS its personal namespace, so the viewer is the whole set;
    // org repos stay forkable.
    Ok(namespace_set([gh_viewer_login().await?]))
}

// ── Pull requests ────────────────────────────────────────────────────────────
//
// Thin delegates to the existing gh-backed `gh_pr_*` commands.

pub async fn list_prs(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<Vec<crate::github::pr::PrInfo>> {
    crate::github::pr::gh_pr_list(
        repo_path.to_string(),
        state.to_string(),
        limit,
        lens,
        filter,
    )
    .await
}

/// [`list_prs`] plus whether the read stopped at its page cap.
pub async fn list_prs_page(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<(Vec<crate::github::pr::PrInfo>, bool)> {
    crate::github::pr::gh_pr_list_page(
        repo_path.to_string(),
        state.to_string(),
        limit,
        lens,
        filter,
    )
    .await
}

/// The viewer's own review state across the PR list, for the review-state grouping.
pub async fn pr_review_state(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<&str>,
    filter: Option<&crate::forge::model::RemoteListFilter>,
) -> AppResult<crate::github::pr_search::ReviewStatePage> {
    crate::github::pr_search::gh_pr_review_state(repo_path, state, limit, lens, filter).await
}

/// The viewer's teams in this repo's org, for the team-review-request filter.
pub async fn my_teams(
    repo_path: &str,
    lens: Option<&str>,
) -> AppResult<crate::github::teams::MyTeams> {
    crate::github::teams::my_teams(repo_path, lens).await
}

pub async fn list_ci(
    repo_path: &str,
    prs: &[crate::github::pr::PrCiRefIn],
    sample_url: &str,
) -> AppResult<Vec<crate::github::pr::PrCiStatus>> {
    // GitHub queries by PR number (its precomputed rollup); head_sha is unused here.
    let numbers: Vec<u64> = prs.iter().map(|p| p.number).collect();
    crate::github::pr::gh_pr_list_ci(repo_path, numbers, sample_url).await
}

pub async fn view_pr(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::PrDetails> {
    crate::github::pr::gh_pr_view(repo_path.to_string(), number, lens).await
}

pub async fn pr_mergeability(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<crate::github::pr::PrMergeability> {
    crate::github::pr::gh_pr_mergeability(repo_path, number, lens).await
}

pub async fn list_mergeability(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<&str>,
    filter: Option<&crate::forge::model::RemoteListFilter>,
) -> AppResult<std::collections::HashMap<u64, String>> {
    crate::github::pr::gh_pr_list_mergeability(repo_path, state, limit, lens, filter).await
}

pub async fn pr_timeline(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<crate::forge::model::ForgeTimelineEventOut>> {
    crate::github::pr::pr_timeline(repo_path, number, lens).await
}

pub async fn diff_pr(repo_path: &str, number: u64, lens: Option<String>) -> AppResult<String> {
    crate::github::pr::gh_pr_diff(repo_path.to_string(), number, lens).await
}

pub async fn commit_diff(repo_path: &str, oid: &str) -> AppResult<String> {
    crate::github::pr::commit_diff(repo_path, oid).await
}

pub async fn commit_comments(
    repo_path: &str,
    sha: &str,
    lens: Option<&str>,
) -> AppResult<Vec<crate::github::pr::CommitCommentOut>> {
    crate::github::pr::commit_comments(repo_path, sha, lens).await
}

/// Create a commit comment. GitHub anchored comments use `path` + `position`; `line`
/// is ignored (the frontend computes the diff-position).
pub async fn commit_comment_create(
    repo_path: &str,
    sha: &str,
    body: &str,
    path: Option<&str>,
    position: Option<u64>,
    lens: Option<&str>,
) -> AppResult<()> {
    crate::github::pr::commit_comment_create(repo_path, sha, body, path, position, lens).await
}

pub async fn commit_comment_edit(
    repo_path: &str,
    comment_id: &str,
    body: &str,
    lens: Option<&str>,
) -> AppResult<()> {
    crate::github::pr::commit_comment_edit(repo_path, comment_id, body, lens).await
}

pub async fn commit_comment_delete(
    repo_path: &str,
    comment_id: &str,
    lens: Option<&str>,
) -> AppResult<()> {
    crate::github::pr::commit_comment_delete(repo_path, comment_id, lens).await
}

#[allow(clippy::too_many_arguments)]
pub async fn thread_create(
    repo_path: &str,
    number: u64,
    path: &str,
    line: u64,
    side: &str,
    start_line: Option<u64>,
    body: &str,
    lens: Option<&str>,
) -> AppResult<()> {
    crate::github::pr::thread_create(repo_path, number, path, line, side, start_line, body, lens)
        .await
}

pub async fn review_submit(
    repo_path: &str,
    number: u64,
    verdict: &str,
    summary: Option<&str>,
    comments: &[crate::github::pr::DraftCommentIn],
    lens: Option<&str>,
) -> AppResult<crate::github::pr::ReviewSubmitOut> {
    crate::github::pr::review_submit(repo_path, number, verdict, summary, comments, lens).await
}

pub async fn external_reviews(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::ExternalReviewsOut> {
    crate::github::pr::gh_pr_external_reviews(repo_path.to_string(), number, lens).await
}

pub async fn review_threads(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::ReviewThreadsOut> {
    crate::github::pr::gh_pr_review_threads(repo_path.to_string(), number, lens).await
}

pub async fn reply_thread(repo_path: &str, thread_id: &str, body: &str) -> AppResult<()> {
    crate::github::pr::gh_pr_reply_review_thread(
        repo_path.to_string(),
        thread_id.to_string(),
        body.to_string(),
    )
    .await
}

pub async fn resolve_thread(repo_path: &str, thread_id: &str, resolved: bool) -> AppResult<()> {
    crate::github::pr::gh_pr_resolve_review_thread(
        repo_path.to_string(),
        thread_id.to_string(),
        resolved,
    )
    .await
}

pub async fn poll_prs(repo_path: &str) -> AppResult<Vec<crate::github::pr::PrPollInfo>> {
    crate::github::pr::gh_pr_poll(repo_path.to_string()).await
}

// ── Merge requests (write) ───────────────────────────────────────────────────
//
// Thin delegates to the gh-backed PR mutations. Neither the merge nor its
// default-message read has a delegate here: `forge_pr_merge` and
// `forge_pr_merge_message_defaults` dispatch straight to `github::pr`.

/// Without images the REST edit runs unchanged; with them, `gh pr edit --attach`.
pub async fn edit_pr(
    repo_path: &str,
    number: u64,
    title: &str,
    body: &str,
    lens: Option<String>,
    base: Option<&str>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::EditOutcome> {
    let Some(staged) = staged else {
        crate::github::pr::gh_pr_edit(
            repo_path.to_string(),
            number,
            title.to_string(),
            body.to_string(),
            lens,
            base.map(str::to_string),
        )
        .await?;
        return Ok(Default::default());
    };
    crate::github::pr::gh_pr_edit_attached(
        repo_path.to_string(),
        number,
        title.to_string(),
        body.to_string(),
        lens,
        base.map(str::to_string),
        staged,
    )
    .await
}

pub async fn prs_for_branch(
    repo_path: &str,
    head: &str,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::pr::PrInfo>> {
    crate::github::pr::gh_prs_for_branch(repo_path.to_string(), head.to_string(), lens).await
}

pub async fn comment_pr(
    repo_path: &str,
    number: u64,
    body: &str,
    lens: Option<String>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::CommentOutcome> {
    crate::github::pr::gh_pr_comment(
        repo_path.to_string(),
        number,
        body.to_string(),
        lens,
        staged,
    )
    .await
}

/// Edit a conversation comment's body. GitHub's `updateIssueComment` mutation
/// backs both PR and issue conversation comments, so PR + issue forge arms share
/// this delegate.
pub async fn edit_comment(repo_path: &str, comment_id: &str, body: &str) -> AppResult<()> {
    crate::github::pr::edit_comment(repo_path, comment_id, body).await
}

/// Delete a conversation comment by node id — shared by the PR + issue forge arms
/// (the `deleteIssueComment` mutation serves both).
pub async fn delete_comment(repo_path: &str, comment_id: &str) -> AppResult<()> {
    crate::github::pr::delete_comment(repo_path, comment_id).await
}

/// Edit a file:line-anchored review-thread comment's body (a
/// `PullRequestReviewComment` node — distinct from conversation comments).
pub async fn edit_review_comment(repo_path: &str, comment_id: &str, body: &str) -> AppResult<()> {
    crate::github::pr::edit_review_comment(repo_path, comment_id, body).await
}

/// Delete a review-thread comment by node id.
pub async fn delete_review_comment(repo_path: &str, comment_id: &str) -> AppResult<()> {
    crate::github::pr::delete_review_comment(repo_path, comment_id).await
}

pub async fn close_pr(repo_path: &str, number: u64, lens: Option<String>) -> AppResult<()> {
    crate::github::pr::gh_pr_close(repo_path.to_string(), number, lens).await
}

pub async fn reopen_pr(repo_path: &str, number: u64, lens: Option<String>) -> AppResult<()> {
    crate::github::pr::gh_pr_reopen(repo_path.to_string(), number, lens).await
}

// ── Issues (read) ────────────────────────────────────────────────────────────

pub async fn list_issues(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<Vec<crate::github::issue::IssueInfo>> {
    crate::github::issue::gh_issue_list(
        repo_path.to_string(),
        state.to_string(),
        limit,
        lens,
        filter,
    )
    .await
}

pub async fn view_issue(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueDetails> {
    crate::github::issue::gh_issue_view(repo_path.to_string(), number, lens).await
}

pub async fn issue_timeline(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<Vec<crate::forge::model::ForgeTimelineEventOut>> {
    crate::github::issue::gh_issue_timeline(repo_path.to_string(), number, lens).await
}

// ── CI / Actions ─────────────────────────────────────────────────────────────

pub async fn list_runs(
    repo_path: &str,
    limit: u32,
    branch: Option<String>,
) -> AppResult<Vec<crate::github::actions::WorkflowRun>> {
    crate::github::actions::gh_run_list(repo_path.to_string(), limit, branch).await
}

pub async fn run_page(
    repo_path: &str,
    limit: u32,
    page: u32,
    filters: crate::github::actions::RunFilters,
) -> AppResult<crate::github::actions::CiRunPage> {
    crate::github::actions::gh_run_page(repo_path.to_string(), limit, page, filters).await
}

pub async fn view_run(
    repo_path: &str,
    run_id: u64,
) -> AppResult<crate::github::actions::RunDetail> {
    crate::github::actions::gh_run_view(repo_path.to_string(), run_id).await
}

pub async fn run_failed_logs(repo_path: &str, run_id: u64) -> AppResult<String> {
    crate::github::actions::gh_run_failed_logs(repo_path.to_string(), run_id).await
}

pub async fn job_logs(repo_path: &str, job_id: u64) -> AppResult<String> {
    crate::github::actions::gh_job_logs(repo_path.to_string(), job_id).await
}

pub async fn rerun_run(
    repo_path: &str,
    run_id: u64,
    failed: bool,
    lens: Option<String>,
) -> AppResult<()> {
    crate::github::actions::gh_run_rerun(repo_path.to_string(), run_id, failed, lens).await
}

pub async fn rerun_job(repo_path: &str, job_id: u64, lens: Option<String>) -> AppResult<()> {
    crate::github::actions::gh_run_rerun_job(repo_path.to_string(), job_id, lens).await
}

pub async fn cancel_run(repo_path: &str, run_id: u64) -> AppResult<()> {
    crate::github::actions::gh_run_cancel(repo_path.to_string(), run_id).await
}

pub async fn dispatch_ci(
    repo_path: &str,
    workflow: &str,
    git_ref: &str,
    inputs: std::collections::HashMap<String, String>,
) -> AppResult<()> {
    crate::github::actions::gh_workflow_run(
        repo_path.to_string(),
        workflow.to_string(),
        git_ref.to_string(),
        inputs,
    )
    .await
}

// ── Releases ─────────────────────────────────────────────────────────────────
//
// Notes generation and asset download stay GitHub-only `gh_*` commands — GitLab has
// no analogue, so they are deliberately not fronted here.

pub async fn list_releases(repo_path: &str) -> AppResult<Vec<crate::github::release::ReleaseInfo>> {
    crate::github::release::gh_release_list(repo_path.to_string()).await
}

pub async fn view_release(
    repo_path: &str,
    tag: &str,
) -> AppResult<crate::github::release::ReleaseDetails> {
    crate::github::release::gh_release_view(repo_path.to_string(), tag.to_string()).await
}

#[allow(clippy::too_many_arguments)]
pub async fn create_release(
    repo_path: &str,
    tag: &str,
    title: &str,
    notes: &str,
    target: &str,
    prerelease: bool,
    draft: bool,
    latest: bool,
) -> AppResult<String> {
    crate::github::release::gh_release_create(
        repo_path.to_string(),
        tag.to_string(),
        title.to_string(),
        notes.to_string(),
        target.to_string(),
        prerelease,
        draft,
        latest,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn edit_release(
    repo_path: &str,
    tag: &str,
    title: &str,
    notes: &str,
    prerelease: bool,
    draft: bool,
    latest: Option<bool>,
    clear_notes: bool,
) -> AppResult<()> {
    crate::github::release::gh_release_edit(
        repo_path.to_string(),
        tag.to_string(),
        title.to_string(),
        notes.to_string(),
        prerelease,
        draft,
        latest,
        clear_notes,
    )
    .await
}

pub async fn delete_release(repo_path: &str, tag: &str, cleanup_tag: bool) -> AppResult<()> {
    crate::github::release::gh_release_delete(repo_path.to_string(), tag.to_string(), cleanup_tag)
        .await
}

pub async fn upload_release_asset(repo_path: &str, tag: &str, file_path: &str) -> AppResult<()> {
    crate::github::release::gh_release_upload_asset(
        repo_path.to_string(),
        tag.to_string(),
        file_path.to_string(),
    )
    .await
}

pub async fn delete_release_asset(repo_path: &str, tag: &str, asset_name: &str) -> AppResult<()> {
    crate::github::release::gh_release_delete_asset(
        repo_path.to_string(),
        tag.to_string(),
        asset_name.to_string(),
    )
    .await
}

// ── Issues (write) ───────────────────────────────────────────────────────────
//
// The still-unfronted remainder of the issue write surface (pin, sub-issues, close
// reason, …) stays GitHub-only.

pub async fn comment_issue(
    repo_path: &str,
    number: u64,
    body: &str,
    lens: Option<String>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::CommentOutcome> {
    crate::github::issue::gh_issue_comment(
        repo_path.to_string(),
        number,
        body.to_string(),
        lens,
        staged,
    )
    .await
}

pub async fn close_issue(
    repo_path: &str,
    number: u64,
    reason: super::CloseReason,
    lens: Option<String>,
) -> AppResult<super::IssueCloseOutcome> {
    crate::github::issue::gh_issue_close(repo_path.to_string(), number, reason, lens).await
}

pub async fn reopen_issue(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<super::IssueReopenOutcome> {
    crate::github::issue::gh_issue_reopen(repo_path.to_string(), number, lens).await
}

/// Without images the REST edit runs unchanged; with them, `gh issue edit --attach`.
pub async fn edit_issue(
    repo_path: &str,
    number: u64,
    title: &str,
    body: &str,
    lens: Option<String>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::EditOutcome> {
    let Some(staged) = staged else {
        crate::github::issue::gh_issue_edit(
            repo_path.to_string(),
            number,
            title.to_string(),
            body.to_string(),
            lens,
        )
        .await?;
        return Ok(Default::default());
    };
    crate::github::issue::gh_issue_edit_attached(
        repo_path.to_string(),
        number,
        title.to_string(),
        body.to_string(),
        lens,
        staged,
    )
    .await
}

pub async fn lock_issue(
    repo_path: &str,
    number: u64,
    reason: Option<String>,
    lens: Option<String>,
) -> AppResult<()> {
    crate::github::issue::gh_issue_lock(repo_path.to_string(), number, reason, lens).await
}

pub async fn unlock_issue(repo_path: &str, number: u64, lens: Option<String>) -> AppResult<()> {
    crate::github::issue::gh_issue_unlock(repo_path.to_string(), number, lens).await
}

pub async fn transfer_issue(
    repo_path: &str,
    number: u64,
    destination: &str,
    lens: Option<String>,
) -> AppResult<String> {
    crate::github::issue::gh_issue_transfer(
        repo_path.to_string(),
        number,
        destination.to_string(),
        lens,
    )
    .await
}

pub async fn delete_issue(repo_path: &str, number: u64, lens: Option<String>) -> AppResult<()> {
    crate::github::issue::gh_issue_delete(repo_path.to_string(), number, lens).await
}

// ── Milestones (read) ──────────────────────────────────────────────────────────
//
// GitHub keys on the milestone number, the GitLab impl on its global milestone id —
// both travel as the neutral `Milestone.number`. (The write, `set_issue_milestone`,
// lives below under Reactions.)

pub async fn milestones(
    repo_path: &str,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::issue::Milestone>> {
    crate::github::issue::gh_milestones(repo_path.to_string(), lens).await
}

// ── Repository actions & publish ───────────────────────────────────────────────
//
// Fork keeps calling `gh_repo_fork` directly (its remote-rewiring flow is GitHub-only;
// GitLab forks via a web link-out), and the admin/branch-rule sub-surfaces stay on
// their own gh_* commands.

pub async fn repo_url(repo_path: &str, lens: Option<String>) -> AppResult<String> {
    crate::github::pr::gh_repo_url(repo_path.to_string(), lens).await
}

pub async fn repo_star_status(repo_path: &str) -> AppResult<bool> {
    crate::github::pr::gh_repo_star_status(repo_path.to_string()).await
}

pub async fn repo_set_star(repo_path: &str, starred: bool) -> AppResult<()> {
    crate::github::pr::gh_repo_set_star(repo_path.to_string(), starred).await
}

pub async fn repo_visibility(repo_path: &str) -> AppResult<crate::forge::RepoVisibilityRaw> {
    crate::github::repo_settings::gh_repo_visibility(repo_path.to_string()).await
}

pub async fn publish_repo(
    state: &crate::state::AppState,
    repo_path: &str,
    name: &str,
    private: bool,
    description: &str,
    homepage: &str,
    topics: Vec<String>,
) -> AppResult<String> {
    crate::github::pr::gh_publish_repo(
        state,
        repo_path.to_string(),
        name.to_string(),
        private,
        description.to_string(),
        homepage.to_string(),
        topics,
    )
    .await
}

// ── Reactions ──────────────────────────────────────────────────────────────────
//
// GitHub subjects are GraphQL node ids, so the add/remove delegates ignore the
// target/number the GitLab arm needs — the frontend carries both (the shared-control
// different-identifiers pattern).

pub async fn issue_reactions(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueReactions> {
    crate::github::issue::gh_issue_reactions(repo_path.to_string(), number, lens).await
}

pub async fn pr_reactions(
    repo_path: &str,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueReactions> {
    crate::github::pr::gh_pr_reactions(repo_path.to_string(), number, lens).await
}

pub async fn add_reaction(repo_path: &str, subject_id: &str, content: &str) -> AppResult<()> {
    crate::github::issue::gh_add_reaction(
        repo_path.to_string(),
        subject_id.to_string(),
        content.to_string(),
    )
    .await
}

pub async fn remove_reaction(repo_path: &str, subject_id: &str, content: &str) -> AppResult<()> {
    crate::github::issue::gh_remove_reaction(
        repo_path.to_string(),
        subject_id.to_string(),
        content.to_string(),
    )
    .await
}

pub async fn set_issue_milestone(
    repo_path: &str,
    number: u64,
    milestone: Option<u64>,
    lens: Option<String>,
) -> AppResult<()> {
    crate::github::issue::gh_issue_set_milestone(repo_path.to_string(), number, milestone, lens)
        .await
}

// ── Labels & assignees (read + write) ─────────────────────────────────────────
//
// Labels are a shared control on both issues and MRs (GitHub keys them by GraphQL
// node id); issue assignees are a shared issue control.

pub async fn repo_labels(
    repo_path: &str,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::pr::RepoLabel>> {
    crate::github::pr::gh_repo_labels(repo_path.to_string(), lens).await
}

pub async fn create_label(
    repo_path: &str,
    name: String,
    color: String,
    description: Option<String>,
    lens: Option<String>,
) -> AppResult<crate::github::pr::RepoLabel> {
    crate::github::pr::gh_label_create(repo_path.to_string(), name, color, description, lens).await
}

pub async fn assignable_users(
    repo_path: &str,
    lens: Option<String>,
) -> AppResult<crate::forge::model::ForgeUserList> {
    let (logins, truncated) =
        crate::github::issue::gh_assignable_users(repo_path.to_string(), lens).await?;
    Ok(assignable_list_from(logins, truncated))
}

/// Excludes nobody: the viewer stays assignable.
fn assignable_list_from(
    logins: Vec<String>,
    truncated: bool,
) -> crate::forge::model::ForgeUserList {
    // GitHub carries no avatar in the assignees endpoint; the picker derives it
    // from the login (id), so leave `avatar_url` empty and let the frontend fill it.
    let refs = logins
        .into_iter()
        .map(|l| crate::forge::model::ForgeUserRef {
            id: l.clone(),
            label: l,
            avatar_url: String::new(),
            is_bot: false,
        })
        .collect();
    crate::forge::model::ForgeUserList::build(refs, "", truncated, crate::forge::USER_LIST_CEILING)
}

pub async fn set_pr_reviewers(
    repo_path: &str,
    number: u64,
    reviewers: &[String],
    lens: Option<&str>,
) -> AppResult<()> {
    crate::github::pr::set_pr_reviewers(repo_path, number, reviewers, lens).await
}

pub async fn reviewer_candidates(
    repo_path: &str,
    number: Option<u64>,
    lens: Option<&str>,
) -> AppResult<crate::forge::model::ForgeUserList> {
    crate::github::pr::reviewer_candidates(repo_path, number, lens).await
}

pub async fn edit_labels(
    repo_path: &str,
    labelable_id: &str,
    add_ids: Vec<String>,
    remove_ids: Vec<String>,
) -> AppResult<()> {
    crate::github::pr::gh_pr_edit_labels(
        repo_path.to_string(),
        labelable_id.to_string(),
        add_ids,
        remove_ids,
    )
    .await
}

pub async fn set_issue_assignees(
    repo_path: &str,
    number: u64,
    assignees: Vec<String>,
    lens: Option<String>,
) -> AppResult<()> {
    crate::github::issue::gh_issue_set_assignees(repo_path.to_string(), number, assignees, lens)
        .await
}

/// Create an issue. Without images the REST create runs unchanged with the full GitHub
/// field set; with them, `gh issue create --attach`, then up to two follow-up calls for
/// assignees, milestone, type, and the labels when one contains a comma, quote or line
/// break.
/// (PR create has no delegate here:
/// `forge_pr_create`'s GitHub arm calls `gh_pr_create_core`, since the push needs an
/// `AppState`.)
#[allow(clippy::too_many_arguments)]
pub async fn create_issue(
    repo_path: &str,
    title: &str,
    body: &str,
    labels: Vec<String>,
    assignees: Vec<String>,
    milestone: Option<u64>,
    issue_type: Option<String>,
    lens: Option<String>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    let Some(staged) = staged else {
        let pr = crate::github::issue::gh_issue_create(
            repo_path.to_string(),
            title.to_string(),
            body.to_string(),
            labels,
            assignees,
            milestone,
            issue_type,
            lens,
        )
        .await?;
        return Ok(crate::attachments::created_outcome(pr, None, Vec::new(), Ok(())).await);
    };
    crate::github::issue::gh_issue_create_attached(
        repo_path.to_string(),
        title.to_string(),
        body.to_string(),
        labels,
        assignees,
        milestone,
        issue_type,
        lens,
        staged,
    )
    .await
}

/// One-shot `git -c` credential entries that authenticate a private GitHub repo with
/// gh's token via an ABSOLUTE gh path — works even when git's ambient `!gh` helper
/// can't find gh (macOS launchd's minimal GUI PATH) or gh never installed the HTTPS
/// helper. Nothing is written to git config; no token enters the URL. Returns the
/// `[reset, helper]` pair ONLY when gh has a STORED token for the remote's authority OR
/// its bare host — otherwise an empty Vec, so ambient helpers (keychain,
/// git-credential-manager) still run. That
/// check proves the token EXISTS, not that it's valid; the ambient fallback in
/// [`crate::git::remote::run_git_mutating_with_creds`] covers a revoked one. Missing
/// gh → `Err(GhNotFound)`, so `.unwrap_or_default()` callers stay fail-open.
/// Mirrors `gitlab::clone_credential_config`.
pub async fn clone_credential_config(clone_url: &str) -> AppResult<Vec<String>> {
    let gh = crate::agent::resolve_named(&["gh"], None)
        .await
        .ok_or(AppError::GhNotFound)?;
    let host = crate::forge::remote_host(clone_url).unwrap_or_else(|| "github.com".to_string());
    let authority =
        crate::forge::remote_authority(clone_url).unwrap_or_else(|| "github.com".to_string());
    // Key on the spelling that actually ANSWERED. Keying a ported authority that only the
    // bare host authenticated would sever the ambient chain for `host:port` and install a
    // gh that answers empty there — and the clone path has no ambient retry.
    let Some(key) = gh_authenticated_for(&authority, &host).await else {
        return Ok(Vec::new());
    };
    Ok(github_credential_entries(&key, &gh.display().to_string()))
}

/// The one-shot `-c` credential entries for an authenticated GitHub host — a
/// `[reset, helper]` pair. Pure/format-only.
///
/// entry[0] SEVERS git's accumulated helper chain for this URL: `-c
/// credential.https://<authority>.helper=` sets the EMPTY string, which git treats as
/// "clear the helpers so far" (gitcredentials(7)). The trailing `=` is load-bearing —
/// `-c name` without it sets boolean true and breaks the reset. entry[1] installs gh
/// as the sole helper so an ambient one earlier in the chain (macOS `osxkeychain`)
/// can't shadow it. Order matters: reset FIRST — consumers prefix `-c` in Vec order.
/// `authority` is `host[:port]`, not a bare host: git matches credential keys by
/// authority. A crafted remote can drive characters git reads as config syntax through
/// the URL parse, so an authority failing [`crate::forge::is_safe_authority`] emits
/// NOTHING — git falls back to ambient helpers rather than to an injected one.
fn github_credential_entries(authority: &str, gh_path: &str) -> Vec<String> {
    if !crate::forge::is_safe_authority(authority) {
        return Vec::new();
    }
    vec![
        format!("credential.https://{authority}.helper="),
        github_credential_entry(authority, gh_path),
    ]
}

/// The one-shot `-c` credential-helper config value for a GitHub authority. Pure/format-only.
fn github_credential_entry(authority: &str, gh_path: &str) -> String {
    format!("credential.https://{authority}.helper=!\"{gh_path}\" auth git-credential")
}

/// The spelling gh holds a token for — its AUTHORITY if that answers, else its bare host,
/// else `None`. gh's host registry is port-SENSITIVE (measured, gh 2.94:
/// `--hostname github.com:443` exits 1 where the bare host exits 0), so a
/// `gh auth login --hostname host:8443` user answers only to the authority. Callers key
/// their credential entries on the RETURNED string: a helper installed under a spelling
/// gh doesn't know would answer empty on every fill.
async fn gh_authenticated_for(authority: &str, host: &str) -> Option<String> {
    if authority != host && gh_authenticated(authority).await {
        return Some(authority.to_string());
    }
    gh_authenticated(host).await.then(|| host.to_string())
}

/// Whether gh has a STORED token for `host` — the gate deciding whether to inject the
/// credential helper. `gh auth token --hostname <host>` is local-only (no network):
/// exit 0 iff a token exists in gh's config, the keyring, or `GH_TOKEN` — the same
/// sources `gh auth git-credential` answers from. It proves the token EXISTS, not that
/// it's valid. Memoized per host for 60s to bound staleness after a sign-in/out.
///
/// SECURITY: `gh auth token`'s stdout IS the user's token — only the exit code is
/// read; the output is dropped and never logged or formatted anywhere.
///
/// `host` must be spelled as gh has it registered: the registry is port-SENSITIVE
/// (case-insensitive), so a ported host answers only to its full `host:port` authority.
pub(super) async fn gh_authenticated(host: &str) -> bool {
    if let Some(hit) = auth_cache_get(host, GH_AUTH_TTL) {
        return hit;
    }
    match crate::github::runner::run_gh_raw(
        None,
        &["auth", "token", "--hostname", host],
        crate::github::runner::GH_TIMEOUT,
    )
    .await
    {
        // Successful spawn: exit 0 ⇔ a token exists. Cache both outcomes.
        Ok(out) => {
            let authed = out.code == 0;
            auth_cache_put(host, authed);
            authed
        }
        // A spawn/timeout hiccup, NOT absence: `resolve_named` already proved gh
        // exists. Inject optimistically (uncached) — on the network path
        // `run_git_mutating_with_creds`'s ambient fallback makes it safe either way,
        // whereas a pessimistic `false` would reopen the stale-keychain bug. The CLONE
        // path (repo.rs extra_config) takes this UNPROTECTED: a signed-out gh plus a
        // transient probe error there severs ambient and the clone hard-fails —
        // accepted, since it self-heals on re-clone.
        Err(_) => true,
    }
}

/// TTL bounding how long a per-host gh auth result stays trusted before we re-probe.
const GH_AUTH_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// Per-host cache of `(probe time, authenticated)` for [`gh_authenticated`]. Bounded
/// by the number of distinct hosts (tiny) — a stale entry is overwritten, not evicted.
type GhAuthCache = std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, bool)>>;
static GH_AUTH_CACHE: std::sync::OnceLock<GhAuthCache> = std::sync::OnceLock::new();

fn gh_auth_cache() -> &'static GhAuthCache {
    GH_AUTH_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The cached auth result for `host`, only if an entry exists AND was probed less
/// than `ttl` ago.
fn auth_cache_get(host: &str, ttl: std::time::Duration) -> Option<bool> {
    let guard = gh_auth_cache().lock().unwrap_or_else(|p| p.into_inner());
    let (probed_at, authed) = guard.get(host)?;
    if probed_at.elapsed() < ttl {
        Some(*authed)
    } else {
        None
    }
}

/// Record `authed` as the current result for `host`, stamped with the probe time.
fn auth_cache_put(host: &str, authed: bool) {
    gh_auth_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(host.to_string(), (std::time::Instant::now(), authed));
}

// ── Explore: repo search / fork-by-name / star / README ───────────────────────
//
// The Explore view's GitHub backend, over `gh api`. All owner/name values are
// grammar-validated before interpolation (argv/path injection guard), and search
// payloads are parsed tolerantly via `serde_json::Value` (a malformed item is
// skipped, not fatal).

/// GitHub caps its search result set at 1000 items regardless of the client, and
/// this backend requests 30 per page.
const GH_SEARCH_PER_PAGE: u64 = 30;
const GH_SEARCH_CAP: u64 = 1000;

/// Map the neutral `sort` (`"best" | "stars" | "updated"`) onto the extra `gh api`
/// `-f` args for `search/repositories`. `"best"` omits sort (GitHub's best-match
/// default); the others pin `order=desc`. Unknown values fall back to no sort —
/// callers validate first, so the empty slice is defensive.
fn github_sort_args(sort: &str) -> Vec<&'static str> {
    match sort {
        "stars" => vec!["-f", "sort=stars", "-f", "order=desc"],
        "updated" => vec!["-f", "sort=updated", "-f", "order=desc"],
        // "best" (and, defensively, anything else) → best-match default, no sort.
        _ => Vec::new(),
    }
}

/// Whether another search page exists after the 1-based `page` just fetched. GitHub
/// hard-caps search at 1000 results, so the effective end is `min(total, 1000)`.
fn github_has_more(page: u32, total_count: u64) -> bool {
    let consumed = u64::from(page) * GH_SEARCH_PER_PAGE;
    consumed < total_count.min(GH_SEARCH_CAP)
}

/// One search-result repo from a `serde_json::Value` item of GitHub's
/// `search/repositories` response. Tolerant: a missing `full_name` skips the item
/// (returns `None`); every other field defaults gracefully.
fn search_repo_from_value(item: &Value) -> Option<ForgeSearchRepo> {
    let full_name = item.get("full_name").and_then(Value::as_str)?.to_string();
    if full_name.is_empty() {
        return None;
    }
    let str_field = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    Some(ForgeSearchRepo {
        owner: item
            .get("owner")
            .and_then(|o| o.get("login"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        name: item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        full_name,
        private: item
            .get("private")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        archived: item
            .get("archived")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        fork: item.get("fork").and_then(Value::as_bool).unwrap_or(false),
        clone_url: str_field("clone_url").unwrap_or_default(),
        ssh_url: str_field("ssh_url").unwrap_or_default(),
        description: str_field("description"),
        updated_at: str_field("pushed_at"),
        stars: item.get("stargazers_count").and_then(Value::as_u64),
        language: str_field("language"),
        web_url: str_field("html_url"),
        default_branch: str_field("default_branch"),
    })
}

/// Search GitHub repositories for the Explore view. An empty `query` is the
/// Popular/Discover feed (`stars:>1000` sorted by stars). Uses `gh api -X GET
/// search/repositories -f q=… -f per_page=30 -f page=…` (gh URL-encodes the `-f`
/// query params). GitHub's search bucket is 30 req/min — a rate-limit error
/// surfaces rather than being retried.
pub async fn search_repos(query: &str, sort: &str, page: u32) -> AppResult<ForgeSearchList> {
    // Popular mode: no query → high-star discovery feed, forced to star order.
    let (q, sort) = if query.trim().is_empty() {
        ("stars:>1000".to_string(), "stars")
    } else {
        (query.to_string(), sort)
    };
    let per_page = GH_SEARCH_PER_PAGE.to_string();
    let page_s = page.to_string();
    let q_arg = format!("q={q}");
    let per_page_arg = format!("per_page={per_page}");
    let page_arg = format!("page={page_s}");
    let mut args: Vec<&str> = vec![
        "api",
        "-X",
        "GET",
        "search/repositories",
        "-f",
        &q_arg,
        "-f",
        &per_page_arg,
        "-f",
        &page_arg,
    ];
    args.extend(github_sort_args(sort));
    let out = run_gh(None, &args, GH_NETWORK_TIMEOUT).await?;
    let value: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the search results",
            format!("could not parse GitHub search results: {e}"),
        )
    })?;
    let total_count = value
        .get("total_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let repos = value
        .get("items")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(search_repo_from_value).collect())
        .unwrap_or_default();
    Ok(ForgeSearchList {
        repos,
        has_more: github_has_more(page, total_count),
        total: Some(total_count),
    })
}

/// The https clone address GitHub reports for `full_name` (exactly `owner/name`),
/// mapped through Explore's row mapper so it is the value Explore's rows carry. `host`
/// (an item URL's authority) routes the read: it resolves as every gh call's does,
/// authority first and then the bare host, to a spelling gh holds a stored login for;
/// with neither, gh runs unpinned. The answer is verified on `authority`, the item's own
/// web authority. Both halves of the slug are validated before any spawn.
pub async fn repo_clone_url(host: &str, full_name: &str, authority: &str) -> AppResult<String> {
    let (owner, name) = clone_url_slug(full_name)?;
    let gh_host =
        crate::github::runner::gh_host_for_url(&format!("https://{host}/{owner}/{name}")).await;
    let endpoint = format!("repos/{owner}/{name}");
    let out = crate::github::runner::run_gh_on_host(
        None,
        gh_host.as_deref(),
        &["api", &endpoint],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the repository",
            format!("could not parse the repository: {e}"),
        )
    })?;
    clone_url_from_repo_value(&value, authority, full_name)
}

/// `owner/name` split and validated with the pair `valid_github_slug` uses. Pure.
fn clone_url_slug(full_name: &str) -> AppResult<(&str, &str)> {
    let Some((owner, name)) = full_name.split_once('/') else {
        return Err(AppError::InvalidArgument(format!(
            "invalid repository: {full_name}"
        )));
    };
    validate_owner(owner)?;
    validate_repo_name(name)?;
    Ok((owner, name))
}

/// A repository object's clone address, only once it names `full_name` on `authority`
/// and the address itself is on that authority at that path
/// (`crate::forge::verified_clone_url`), or an `Err`: the caller clones exactly what
/// the forge reported for the repository it asked for. Pure.
fn clone_url_from_repo_value(value: &Value, authority: &str, full_name: &str) -> AppResult<String> {
    let repo = search_repo_from_value(value).ok_or_else(|| {
        gh_unreadable(
            "the repository's clone address",
            "the repository answer carried no full_name".into(),
        )
    })?;
    crate::forge::verified_clone_url(repo, authority, full_name)
        .map_err(|why| gh_unreadable("the repository's clone address", why))
}

/// Argv for forking `source` (an `owner/name` nwo) without touching the caller's
/// working copy. `--clone=false` skips the non-TTY clone prompt; no `--remote` flag
/// may ever join it — gh 2.88+ rejects `--remote`/`--remote-name` alongside a
/// repository argument at parse time, before any network call (cli/cli#12375).
fn fork_args(source: &str) -> Vec<&str> {
    vec!["repo", "fork", source, "--clone=false"]
}

/// Fork a GitHub repo by `owner/name` into the caller's account. Idempotent: an
/// existing fork makes `gh repo fork` exit 0 with an "already exists" note, which we
/// treat as success.
/// Resolves the real fork nwo with PARENT VERIFICATION (GitHub renames on a
/// name-collision — `login/name` may be an unrelated pre-existing repo, and the real
/// fork is `login/name-1`), then polls the fork's commits until it's cloneable
/// (bounded — a timeout returns `ready: false`, never an error).
pub async fn fork_repo(owner: &str, name: &str) -> AppResult<ForgeForkResult> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let source = format!("{owner}/{name}");
    let result = run_gh(None, &fork_args(&source), GH_NETWORK_TIMEOUT).await;
    invalidate_repo_meta_after(&source, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Created("fork"))
    });
    result?;
    // The fork owner is the signed-in user.
    let login = gh_viewer_login_fresh().await?;
    if login.is_empty() {
        return Err(AppError::Gh("could not resolve your GitHub login".into()));
    }
    // First attempt: `repos/{login}/{name}`. VERIFY it's actually a fork of the
    // source before trusting it — a caller who already owns an unrelated
    // `login/name` would otherwise get that repo back (and clone the wrong thing).
    let candidate_slug = format!("{login}/{name}");
    let verified = match run_gh_raw(
        None,
        &["api", &format!("repos/{candidate_slug}")],
        GH_NETWORK_TIMEOUT,
    )
    .await
    {
        Ok(out) if out.code == 0 => serde_json::from_str::<Value>(&out.stdout_lossy())
            .ok()
            .filter(|repo| repo_is_fork_of(repo, &source)),
        // 404 (no such repo) or a transient error: fall through to the forks list.
        _ => None,
    };
    let repo = match verified {
        Some(repo) => repo,
        None => find_viewer_fork(owner, name, &login)
            .await?
            .ok_or_else(|| {
                AppError::Gh(format!(
                    "forked {source} but couldn't locate your fork afterward"
                ))
            })?,
    };
    let full_name = repo
        .get("full_name")
        .and_then(Value::as_str)
        .unwrap_or(&candidate_slug)
        .to_string();
    let clone_url = repo
        .get("clone_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let web_url = repo
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    // Fork creation is async (202) — poll until cloneable; a timeout isn't an error.
    let ready = poll_fork_ready(&full_name).await;
    Ok(ForgeForkResult {
        full_name,
        clone_url,
        web_url,
        ready,
    })
}

/// Whether a repo JSON object is a fork whose parent is exactly `source`
/// (`owner/name`, case-insensitive — GitHub logins/repos are case-insensitive).
/// Pure, so it's unit-testable.
fn repo_is_fork_of(repo: &Value, source: &str) -> bool {
    repo.get("fork").and_then(Value::as_bool).unwrap_or(false)
        && repo
            .get("parent")
            .and_then(|p| p.get("full_name"))
            .and_then(Value::as_str)
            .is_some_and(|parent| parent.eq_ignore_ascii_case(source))
}

/// Find the viewer's fork of `owner/name` by listing the source's forks
/// (`repos/{owner}/{name}/forks?per_page=100`) and returning the first whose
/// `owner.login` is `login`. `Ok(None)` when the viewer has no fork in the first
/// page (or the source has none); an API failure surfaces.
async fn find_viewer_fork(owner: &str, name: &str, login: &str) -> AppResult<Option<Value>> {
    let endpoint = format!("repos/{owner}/{name}/forks?per_page=100");
    let out = run_gh(None, &["api", &endpoint], GH_NETWORK_TIMEOUT).await?;
    let forks: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the fork list",
            format!("could not parse the fork list: {e}"),
        )
    })?;
    let hit = forks.as_array().and_then(|arr| {
        arr.iter()
            .find(|fork| {
                fork.get("owner")
                    .and_then(|o| o.get("login"))
                    .and_then(Value::as_str)
                    .is_some_and(|l| l.eq_ignore_ascii_case(login))
            })
            .cloned()
    });
    Ok(hit)
}

/// Poll a fork's `commits?per_page=1` on the shared [`FORK_POLL_ATTEMPTS`] /
/// [`FORK_POLL_DELAY`] cadence — the fork is cloneable once GitHub has populated it.
/// Returns `true` on the first success, `false` if it never became ready in the bound
/// (not an error).
async fn poll_fork_ready(full_name: &str) -> bool {
    let endpoint = format!("repos/{full_name}/commits?per_page=1");
    for attempt in 0..FORK_POLL_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(FORK_POLL_DELAY).await;
        }
        if let Ok(out) = run_gh_raw(None, &["api", &endpoint], GH_TIMEOUT).await {
            if out.code == 0 {
                return true;
            }
        }
    }
    false
}

/// Star (`PUT`) or unstar (`DELETE`) a repo by name for the signed-in user via
/// `user/starred/{owner}/{name}` — idempotent on GitHub's side.
pub async fn star_repo(owner: &str, name: &str, star: bool) -> AppResult<()> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let endpoint = format!("user/starred/{owner}/{name}");
    let method = if star { "PUT" } else { "DELETE" };
    let result = run_gh(
        None,
        &["api", "--method", method, &endpoint],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&format!("{owner}/{name}"), &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    result?;
    Ok(())
}

/// Whether the signed-in user has starred `owner/name`. `GET
/// user/starred/{owner}/{name}` answers 204 (starred) / 404 (not). A 404 → `false`;
/// ANY other non-zero exit (403 rate-limit, 5xx, auth) is a real failure and
/// surfaces as `Err` rather than masquerading as "not starred".
pub async fn starred(owner: &str, name: &str) -> AppResult<bool> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let endpoint = format!("user/starred/{owner}/{name}");
    let out = run_gh_raw(None, &["api", "--method", "GET", &endpoint], GH_TIMEOUT).await?;
    repo_star_status_outcome(Ok(out))
}

/// A repo's raw README markdown, or `None` when it has none. `gh api
/// repos/{owner}/{name}/readme` with the `raw` media type returns the body; a 404
/// (no README) reads as `None` rather than an error.
pub async fn repo_readme(owner: &str, name: &str) -> AppResult<Option<String>> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let endpoint = format!("repos/{owner}/{name}/readme");
    let out = run_gh_raw(
        None,
        &["api", &endpoint, "-H", "Accept: application/vnd.github.raw"],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    repo_readme_outcome(Ok(out))
}

fn repo_readme_outcome(
    result: AppResult<crate::github::runner::GhOutput>,
) -> AppResult<Option<String>> {
    let out = result?;
    if out.code != 0 {
        if matches!(classify_gh_failure(&out.stderr), GhFailure::NotFound) {
            return Ok(None);
        }
        return Err(AppError::Gh(gh_failure_reason(&out)));
    }
    Ok(Some(crate::forge::cap_readme(&out.stdout_lossy())))
}

// ── Fork activity (Insights) ─────────────────────────────────────────────────

/// How many forks one `/forks` page carries. GitHub can't sort that endpoint by push
/// date (its sorts are newest|oldest|stargazers|watchers), so a wide page is ranked
/// client-side down to [`FORK_LIST_CAP`].
const FORKS_PER_PAGE: u32 = 100;

/// One fork row from a `repos/{slug}/forks` item. Tolerant: a missing/empty
/// `full_name` skips the entry rather than sinking the list; every other field
/// degrades to absent.
fn fork_entry_from_value(item: &Value) -> Option<ForgeForkEntry> {
    let full_name = item.get("full_name").and_then(Value::as_str)?.to_string();
    if full_name.is_empty() {
        return None;
    }
    let str_field = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    Some(ForgeForkEntry {
        full_name,
        web_url: str_field("html_url").unwrap_or_default(),
        active_at: str_field("pushed_at"),
        stars: item.get("stargazers_count").and_then(Value::as_u64),
        is_private: item
            .get("private")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        default_branch: str_field("default_branch"),
    })
}

/// Rank forks most-recently-pushed first and cap the list. GitHub stamps every REST
/// timestamp as `YYYY-MM-DDTHH:MM:SSZ` — one fixed-width UTC format — so comparing
/// the strings orders the instants. A fork with no push date sorts last rather than
/// claiming the top; the sort is stable, so ties keep GitHub's own order.
fn rank_forks(mut forks: Vec<ForgeForkEntry>) -> Vec<ForgeForkEntry> {
    forks.sort_by(|a, b| match (&a.active_at, &b.active_at) {
        (Some(x), Some(y)) => y.cmp(x),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    forks.truncate(FORK_LIST_CAP);
    forks
}

/// The repo's forks + total fork count for the Insights card. Two independent reads,
/// fanned out: the repo object supplies the totals, `/forks` the rows. A failed repo
/// read leaves both totals `None` — the card still renders its rows, and the count it
/// can't measure stays absent rather than reporting the fetched page's size. A failed
/// LIST read is the card's data and surfaces.
pub async fn fork_activity(repo_path: &str) -> AppResult<ForgeForkActivity> {
    // Pin the origin slug: `gh api`'s `{owner}/{repo}` placeholders resolve to the
    // PARENT on a fork, which would list the wrong repo's forks.
    let slug = crate::github::gh_origin_slug(repo_path).await?;
    let forks_endpoint = format!("repos/{slug}/forks?per_page={FORKS_PER_PAGE}&sort=stargazers");
    let forks_args = ["api", forks_endpoint.as_str()];
    let (repo, forks) = tokio::join!(
        repo_object_ok(repo_path, &slug, GH_TIMEOUT),
        run_gh(Some(repo_path), &forks_args, GH_TIMEOUT),
    );
    let list: Value = serde_json::from_str(&forks?.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the fork list",
            format!("could not parse the fork list: {e}"),
        )
    })?;
    let parsed: Vec<ForgeForkEntry> = list
        .as_array()
        .map(|items| items.iter().filter_map(fork_entry_from_value).collect())
        .unwrap_or_default();
    let repo = repo
        .ok()
        .and_then(|out| serde_json::from_str::<Value>(&out.stdout_lossy()).ok());
    let (total_count, default_branch) = crate::forge::fork_totals_from_meta(repo.as_ref());
    Ok(ForgeForkActivity {
        total_count,
        default_branch,
        forks: rank_forks(parsed),
    })
}

/// GitHub's cross-fork basehead, `{base}...{owner}%3A{branch}`. Branch names ride
/// unencoded (the capture is greedy and a ref can never contain `..`), but the
/// colon is `%3A`: `gh api` rewrites `:owner`/`:repo`/`:branch` at a word
/// boundary anywhere in the path, so a branch like `repo-fix` would change.
fn fork_compare_basehead(fork_owner: &str, base_branch: &str, fork_branch: &str) -> String {
    format!("{base_branch}...{fork_owner}%3A{fork_branch}")
}

/// How far `fork_owner`'s `fork_branch` has diverged from this repo's `base_branch`.
/// `per_page=1` trims the commits array while `ahead_by`/`behind_by` remain exact
/// totals. Callers validate both branch names and the fork slug first
/// (`forge::forge_fork_divergence`).
pub async fn fork_divergence(
    repo_path: &str,
    fork_owner: &str,
    base_branch: &str,
    fork_branch: &str,
) -> AppResult<ForgeForkDivergence> {
    let slug = crate::github::gh_origin_slug(repo_path).await?;
    let basehead = fork_compare_basehead(fork_owner, base_branch, fork_branch);
    let endpoint = format!("repos/{slug}/compare/{basehead}?per_page=1");
    let out = run_gh(Some(repo_path), &["api", &endpoint], GH_TIMEOUT).await?;
    let compare: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the fork comparison",
            format!("could not parse the fork comparison: {e}"),
        )
    })?;
    // Both counts must come from the response: a defaulted 0/0 would render as
    // "in sync" — a measured-looking answer nothing measured.
    let count = |key: &str| {
        compare
            .get(key)
            .and_then(Value::as_u64)
            .ok_or_else(|| AppError::Gh(format!("GitHub's comparison reported no {key}")))
    };
    Ok(ForgeForkDivergence {
        ahead_by: count("ahead_by")?,
        behind_by: count("behind_by")?,
    })
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::test_support::{
        gh_output, ANSWERED_STDERR, HELD_REST_STDERR, NOT_FOUND_STDERR,
    };

    /// The clone address is the Explore row's own `clone_url`, so a review clone
    /// clones exactly what Explore would; an object without one is an error, never
    /// an address built from the name.
    #[test]
    fn repo_clone_url_maps_the_repository_object_through_the_explore_mapper() {
        for (host, full_name, html_url, clone_url) in [
            (
                "github.com",
                "git/git-scm.com",
                "https://github.com/git/git-scm.com",
                "https://github.com/git/git-scm.com.git",
            ),
            (
                "ghe.example.com:8443",
                "team/svc",
                "https://ghe.example.com:8443/team/svc",
                "https://ghe.example.com:8443/team/svc.git",
            ),
        ] {
            let repo = serde_json::json!({
                "full_name": full_name,
                "html_url": html_url,
                "clone_url": clone_url,
                "ssh_url": "git@github.com:x/y.git",
            });
            assert_eq!(
                clone_url_from_repo_value(&repo, host, full_name).unwrap(),
                clone_url
            );
            assert_eq!(
                search_repo_from_value(&repo).unwrap().clone_url,
                clone_url,
                "the Explore row carries the same value",
            );
        }
        let web = "https://github.com/o/r";
        for missing in [
            serde_json::json!({ "full_name": "o/r", "html_url": web }),
            serde_json::json!({ "full_name": "o/r", "html_url": web, "clone_url": "" }),
            serde_json::json!({ "full_name": "o/r", "html_url": web, "clone_url": null }),
            serde_json::json!({
                "full_name": "o/r", "html_url": web, "ssh_url": "git@github.com:o/r.git",
            }),
            serde_json::json!({ "clone_url": "https://github.com/o/r.git" }),
            serde_json::json!([]),
        ] {
            assert!(
                matches!(
                    clone_url_from_repo_value(&missing, "github.com", "o/r"),
                    Err(AppError::Gh(_))
                ),
                "{missing}",
            );
        }
    }

    /// A gh host fallback (a bare-host login, or gh's default host) can answer for a
    /// same-slug repository elsewhere: its clone address is refused unless the object
    /// names the requested repository on the requested authority, and the address
    /// itself is an https URL.
    #[test]
    fn repo_clone_url_refuses_another_repository_or_a_non_https_address() {
        let repo = |full_name: &str, html_url: &str, clone_url: &str| {
            serde_json::json!({
                "full_name": full_name, "html_url": html_url, "clone_url": clone_url,
            })
        };
        let ok = repo(
            "Team/Svc",
            "https://ghe.example:8443/Team/Svc",
            "https://ghe.example:8443/Team/Svc.git",
        );
        assert!(clone_url_from_repo_value(&ok, "ghe.example:8443", "team/svc").is_ok());
        for url in [
            "https://ghe.example/team/svc.git",
            "https://ghe.example:8443/team/other.git",
        ] {
            let mut answer = ok.clone();
            answer["clone_url"] = url.into();
            assert!(
                matches!(
                    clone_url_from_repo_value(&answer, "ghe.example:8443", "team/svc"),
                    Err(AppError::Gh(_))
                ),
                "{url}"
            );
        }
        for (value, host) in [
            (
                repo(
                    "team/svc",
                    "https://github.com/team/svc",
                    "https://github.com/team/svc.git",
                ),
                "ghe.example:8443",
            ),
            (
                repo(
                    "team/svc",
                    "https://ghe.example/team/svc",
                    "https://ghe.example/team/svc.git",
                ),
                "ghe.example:8443",
            ),
            (
                repo(
                    "team/other",
                    "https://ghe.example:8443/team/other",
                    "https://ghe.example:8443/team/other.git",
                ),
                "ghe.example:8443",
            ),
            (
                repo(
                    "team/svc",
                    "https://ghe.example:8443/team/svc",
                    "file:///srv/svc",
                ),
                "ghe.example:8443",
            ),
            (
                repo(
                    "team/svc",
                    "https://ghe.example:8443/team/svc",
                    "ssh://git@ghe.example/team/svc.git",
                ),
                "ghe.example:8443",
            ),
        ] {
            assert!(
                matches!(
                    clone_url_from_repo_value(&value, host, "team/svc"),
                    Err(AppError::Gh(_))
                ),
                "{value} on {host}",
            );
        }
    }

    /// A name that isn't exactly `owner/name` in the safe grammar refuses before any
    /// spawn (the host probe and the read both spawn gh).
    #[tokio::test]
    async fn repo_clone_url_refuses_a_malformed_name_before_any_spawn() {
        for bad in [
            "", "o", "o/", "/r", "o/r/x", "-o/r", "o/-r", "o/{r}", "o/:repo", "../r", "o/..",
            "o/r?x", "o r/x",
        ] {
            let refused = repo_clone_url("github.com", bad, "github.com").await;
            assert!(
                matches!(refused, Err(AppError::InvalidArgument(_))),
                "{bad:?}: {refused:?}",
            );
        }
    }

    #[test]
    fn forge_user_list_github_assignable_keeps_every_login() {
        let list = assignable_list_from(vec!["me".into(), "amy".into()], false);
        let ids: Vec<&str> = list.users.iter().map(|u| u.id.as_str()).collect();
        assert_eq!(ids, ["amy", "me"], "the viewer stays assignable; sorted");
        assert!(!list.truncated);
        assert_eq!(list.ceiling, crate::forge::USER_LIST_CEILING);
        assert!(assignable_list_from(vec!["a".into()], true).truncated);
    }

    /// Fork branches `gh api`'s legacy `:owner`/`:repo`/`:branch` rewrite would
    /// replace after a literal colon, plus an ordinary name.
    #[test]
    fn fork_compare_basehead_encodes_the_owner_colon() {
        for branch in ["repo-fix", "owner", "branch-x", "repo/x", "feature"] {
            let basehead = fork_compare_basehead("contrib", "main", branch);
            assert_eq!(basehead, format!("main...contrib%3A{branch}"), "{branch}");
            assert!(
                !basehead.contains(':'),
                "a literal colon reached {basehead}"
            );
        }
    }

    #[test]
    fn graphql_reset_maps_to_neutral_status_wire() {
        let gh = GhStatus {
            installed: true,
            authenticated: true,
            repo: None,
            host: None,
            login: None,
            probe_error: Some(crate::forge::model::ProbeError::RateLimited),
            reset_at: Some(1_800_000_060),
        };
        let gh_value = serde_json::to_value(&gh).unwrap();
        assert_eq!(gh_value["resetAt"], 1_800_000_060_i64);
        assert!(gh_value.get("reset_at").is_none());
        let value = serde_json::to_value(from_gh_status(gh)).unwrap();
        assert_eq!(value["resetAt"], 1_800_000_060_i64);
        assert!(value.get("reset_at").is_none());
    }

    #[test]
    fn readme_treats_only_not_found_as_absent() {
        let absent = repo_readme_outcome(gh_output(1, "", NOT_FOUND_STDERR)).unwrap();
        assert!(absent.is_none());
        let loaded = repo_readme_outcome(gh_output(0, r#"# README"#, "")).unwrap();
        assert!(loaded.as_deref() == Some("# README"));
        for stderr in [
            "HTTP 403: API rate limit exceeded for user ID 4041234 (https://api.github.com/)",
            "gh: Not Found",
            HELD_REST_STDERR,
            "connection failed",
            "gh: API rate limit exceeded for user ID 12345 (HTTP 403)",
            ANSWERED_STDERR,
            "",
        ] {
            let error =
                repo_readme_outcome(gh_output(1, "", stderr)).expect_err("failed read must reject");
            assert!(
                matches!(&error, crate::error::AppError::Gh(message) if message == &crate::github::gh_failure_reason(&gh_output(1, "", stderr).unwrap())),
                "{error}"
            );
            if stderr == HELD_REST_STDERR {
                assert!(error.to_string().contains("rate limit"));
            }
        }
        assert!(repo_readme_outcome(Err(crate::error::AppError::Timeout(30))).is_err());
    }

    #[test]
    fn repo_is_fork_of_verifies_parent_not_just_the_name() {
        // A genuine fork of the source verifies.
        let real = serde_json::json!({
            "full_name": "me/rust",
            "fork": true,
            "parent": { "full_name": "rust-lang/rust" }
        });
        assert!(repo_is_fork_of(&real, "rust-lang/rust"));
        // Case-insensitive parent match (GitHub nwo is case-insensitive).
        assert!(repo_is_fork_of(&real, "Rust-Lang/Rust"));
        // A pre-existing UNRELATED repo the caller owns at the same name: not a fork,
        // or a fork of a different parent → rejected (this is the collision bug).
        let unrelated = serde_json::json!({ "full_name": "me/rust", "fork": false });
        assert!(!repo_is_fork_of(&unrelated, "rust-lang/rust"));
        let wrong_parent = serde_json::json!({
            "full_name": "me/rust",
            "fork": true,
            "parent": { "full_name": "someone-else/rust" }
        });
        assert!(!repo_is_fork_of(&wrong_parent, "rust-lang/rust"));
        // A fork object with no parent field → rejected.
        let no_parent = serde_json::json!({ "full_name": "me/rust", "fork": true });
        assert!(!repo_is_fork_of(&no_parent, "rust-lang/rust"));
    }

    #[test]
    fn not_found_outcomes_distinguish_absence_from_other_failures() {
        for stderr in [
            "HTTP 404: Not Found (https://api.github.com/o/r)",
            "gh: Not Found (HTTP 404)",
        ] {
            assert!(!repo_star_status_outcome(gh_output(1, "", stderr)).unwrap());
            assert!(repo_readme_outcome(gh_output(1, "", stderr))
                .unwrap()
                .is_none());
        }
        for stderr in [
            "gh: Not Found",
            "HTTP 403: API rate limit exceeded",
            "HTTP 401: Bad credentials",
            "HTTP 500: Internal Server Error",
            "",
            "Get \"https://api.github.com/repos/acme/404-page/readme\": dial tcp 140.82.112.6:443: connect: connection refused",
            "error connecting to ghe-404.example\ncheck your internet connection or https://githubstatus.com",
        ] {
            assert!(repo_star_status_outcome(gh_output(1, "", stderr)).is_err());
            assert!(repo_readme_outcome(gh_output(1, "", stderr)).is_err());
        }
    }

    #[test]
    fn fork_args_pin_the_argv_without_any_remote_flag() {
        assert_eq!(
            fork_args("o/r"),
            vec!["repo", "fork", "o/r", "--clone=false"]
        );
        // gh 2.88+ makes --remote/--remote-name a parse error next to a repo
        // argument, so no --remote flag may ever join this argv.
        assert!(!fork_args("o/r").iter().any(|a| a.starts_with("--remote")));
    }

    #[test]
    fn github_sort_args_map_each_sort() {
        assert_eq!(github_sort_args("best"), Vec::<&str>::new());
        assert_eq!(
            github_sort_args("stars"),
            vec!["-f", "sort=stars", "-f", "order=desc"]
        );
        assert_eq!(
            github_sort_args("updated"),
            vec!["-f", "sort=updated", "-f", "order=desc"]
        );
    }

    #[test]
    fn github_has_more_respects_page_and_1000_cap() {
        // Page 1 of 100 total → more pages.
        assert!(github_has_more(1, 100));
        // Exactly consumed (page 4 * 30 = 120 >= 100) → no more.
        assert!(!github_has_more(4, 100));
        // The 1000 cap bites even when total_count is huge: page 33*30 = 990 < 1000.
        assert!(github_has_more(33, 50_000));
        // page 34 * 30 = 1020 >= 1000 → no more, despite 50k reported.
        assert!(!github_has_more(34, 50_000));
        // Empty result set.
        assert!(!github_has_more(1, 0));
    }

    #[test]
    fn search_repo_from_value_parses_and_skips_malformed() {
        let item = serde_json::json!({
            "full_name": "rust-lang/rust",
            "name": "rust",
            "owner": { "login": "rust-lang" },
            "private": false,
            "archived": false,
            "fork": false,
            "clone_url": "https://github.com/rust-lang/rust.git",
            "ssh_url": "git@github.com:rust-lang/rust.git",
            "description": "The Rust language",
            "pushed_at": "2026-01-01T00:00:00Z",
            "stargazers_count": 90000,
            "language": "Rust",
            "html_url": "https://github.com/rust-lang/rust",
            "default_branch": "master"
        });
        let r = search_repo_from_value(&item).expect("parses a well-formed item");
        assert_eq!(r.full_name, "rust-lang/rust");
        assert_eq!(r.owner, "rust-lang");
        assert_eq!(r.stars, Some(90000));
        assert_eq!(r.language.as_deref(), Some("Rust"));
        assert_eq!(r.default_branch.as_deref(), Some("master"));
        // GitHub's REST `items[].name` is already the URL SLUG (not a display name),
        // `owner.login` the URL owner, and `full_name` their join — so the identity
        // every by-owner/name command depends on holds natively.
        assert_eq!(r.name, "rust");
        assert_eq!(format!("{}/{}", r.owner, r.name), r.full_name);
        // A missing full_name skips the item rather than sinking the batch.
        assert!(search_repo_from_value(&serde_json::json!({ "name": "x" })).is_none());
        // An empty full_name is also skipped.
        assert!(search_repo_from_value(&serde_json::json!({ "full_name": "" })).is_none());
    }

    #[test]
    fn fork_entry_from_value_maps_and_skips_malformed() {
        let item = serde_json::json!({
            "full_name": "someone/rust",
            "html_url": "https://github.com/someone/rust",
            "pushed_at": "2026-08-20T10:00:00Z",
            "stargazers_count": 12,
            "private": true,
            "default_branch": "trunk"
        });
        let e = fork_entry_from_value(&item).expect("parses a well-formed fork");
        assert_eq!(e.full_name, "someone/rust");
        assert_eq!(e.web_url, "https://github.com/someone/rust");
        assert_eq!(e.active_at.as_deref(), Some("2026-08-20T10:00:00Z"));
        assert_eq!(e.stars, Some(12));
        assert!(e.is_private);
        assert_eq!(e.default_branch.as_deref(), Some("trunk"));
        // A null push date is absence, not a zero timestamp.
        let quiet = serde_json::json!({ "full_name": "someone/quiet", "pushed_at": null });
        let e = fork_entry_from_value(&quiet).expect("parses a fork with no push date");
        assert_eq!(e.active_at, None);
        assert_eq!(e.stars, None);
        assert!(!e.is_private);
        assert_eq!(e.web_url, "");
        // A missing or empty full_name skips the entry rather than sinking the list.
        assert!(fork_entry_from_value(&serde_json::json!({ "html_url": "x" })).is_none());
        assert!(fork_entry_from_value(&serde_json::json!({ "full_name": "" })).is_none());
    }

    /// Build a fork row with just the fields ranking reads.
    fn fork_at(name: &str, pushed_at: Option<&str>) -> ForgeForkEntry {
        ForgeForkEntry {
            full_name: name.to_string(),
            web_url: String::new(),
            active_at: pushed_at.map(str::to_string),
            stars: None,
            is_private: false,
            default_branch: None,
        }
    }

    #[test]
    fn rank_forks_orders_by_push_date_and_sinks_the_undated() {
        let ranked = rank_forks(vec![
            fork_at("o/old", Some("2024-01-01T00:00:00Z")),
            fork_at("o/none", None),
            fork_at("o/new", Some("2026-08-25T00:00:00Z")),
            fork_at("o/mid", Some("2025-06-30T23:59:59Z")),
        ]);
        let order: Vec<&str> = ranked.iter().map(|f| f.full_name.as_str()).collect();
        assert_eq!(order, ["o/new", "o/mid", "o/old", "o/none"]);
    }

    #[test]
    fn rank_forks_caps_the_list_keeping_the_most_recent() {
        // 12 dated forks, ascending — the cap must keep the newest ten, newest first.
        let mut forks: Vec<ForgeForkEntry> = (1..=12)
            .map(|i| {
                fork_at(
                    &format!("o/f{i}"),
                    Some(&format!("2026-08-{i:02}T00:00:00Z")),
                )
            })
            .collect();
        // Two undated ones must not survive the cap ahead of a dated fork.
        forks.push(fork_at("o/undated-a", None));
        forks.push(fork_at("o/undated-b", None));
        let ranked = rank_forks(forks);
        assert_eq!(ranked.len(), FORK_LIST_CAP);
        assert_eq!(ranked[0].full_name, "o/f12");
        assert_eq!(ranked[FORK_LIST_CAP - 1].full_name, "o/f3");
        assert!(!ranked.iter().any(|f| f.active_at.is_none()));
    }

    #[test]
    fn credential_entries_are_reset_then_helper_for_default_host() {
        let entries = github_credential_entries("github.com", "/abs/gh");
        assert_eq!(entries.len(), 2);
        // entry[0] resets the helper chain: empty value, nothing after the `=`.
        assert_eq!(entries[0], "credential.https://github.com.helper=");
        assert_eq!(
            entries[1],
            "credential.https://github.com.helper=!\"/abs/gh\" auth git-credential"
        );
        // No host is special-cased: a port rides through on the canonical host too.
        let ported = github_credential_entries("github.com:8443", "/abs/gh");
        assert_eq!(ported[0], "credential.https://github.com:8443.helper=");
        // git spells an IPv6 credential context bracketed (measured against git 2.51),
        // so the key must carry the brackets to match the request.
        let v6 = github_credential_entries("[::1]:8443", "/abs/gh");
        assert_eq!(v6[0], "credential.https://[::1]:8443.helper=");
    }

    #[test]
    fn credential_entries_substitute_enterprise_host() {
        let entries = github_credential_entries("github.example.com", "/abs/gh");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], "credential.https://github.example.com.helper=");
        assert_eq!(
            entries[1],
            "credential.https://github.example.com.helper=!\"/abs/gh\" auth git-credential"
        );
        // A ported GHES keys on the authority — git won't match a portless key.
        let ported = github_credential_entries("github.example.com:8443", "/abs/gh");
        assert_eq!(
            ported[0],
            "credential.https://github.example.com:8443.helper="
        );
        assert_eq!(
            ported[1],
            "credential.https://github.example.com:8443.helper=!\"/abs/gh\" auth git-credential"
        );
    }

    // The auth cache is a process-wide static and `gh_authenticated` reads it before
    // spawning, so priming it makes these hermetic (distinct host keys per test).
    #[tokio::test]
    async fn ported_authority_answers_and_is_the_spelling_keyed() {
        // The blocker case: `gh auth login --hostname ghes-p.example.com:8443` registers
        // ONLY the authority, so a bare-host-only gate would inject nothing.
        auth_cache_put("ghes-p.example.com:8443", true);
        auth_cache_put("ghes-p.example.com", false);
        assert_eq!(
            gh_authenticated_for("ghes-p.example.com:8443", "ghes-p.example.com").await,
            Some("ghes-p.example.com:8443".to_string()),
        );
    }

    #[tokio::test]
    async fn bare_match_is_keyed_bare_even_for_a_ported_remote() {
        // Registered portless, remote written with a port: keying the authority here would
        // sever ambient for `host:port` and install a gh that answers empty there.
        auth_cache_put("ghes-b.example.com:8443", false);
        auth_cache_put("ghes-b.example.com", true);
        assert_eq!(
            gh_authenticated_for("ghes-b.example.com:8443", "ghes-b.example.com").await,
            Some("ghes-b.example.com".to_string()),
        );
    }

    #[tokio::test]
    async fn neither_spelling_registered_fails_the_gate() {
        auth_cache_put("ghes-n.example.com:8443", false);
        auth_cache_put("ghes-n.example.com", false);
        assert_eq!(
            gh_authenticated_for("ghes-n.example.com:8443", "ghes-n.example.com").await,
            None,
        );
    }

    #[tokio::test]
    async fn ported_remote_keys_on_the_spelling_that_answered() {
        let url = "https://ghes-k.example.com:8443/o/r.git";
        let host = crate::forge::remote_host(url).unwrap();
        let authority = crate::forge::remote_authority(url).unwrap();
        assert_eq!(host, "ghes-k.example.com");
        assert_eq!(authority, "ghes-k.example.com:8443");
        // Authority registered → the ported key, which is the whole point of the fix.
        auth_cache_put("ghes-k.example.com:8443", true);
        auth_cache_put("ghes-k.example.com", false);
        let key = gh_authenticated_for(&authority, &host).await.unwrap();
        let entries = github_credential_entries(&key, "/abs/gh");
        assert_eq!(
            entries[0],
            "credential.https://ghes-k.example.com:8443.helper="
        );
    }

    #[test]
    fn a_crafted_authority_emits_no_entries_at_all() {
        // Fail OPEN to ambient rather than installing an attacker's `!`-shell helper.
        assert!(github_credential_entries("github.com:443.helper=!evil #", "/abs/gh").is_empty());
        assert!(github_credential_entries("github.com;evil", "/abs/gh").is_empty());
    }

    // --- gh-auth TTL cache (mirrors remote/remotes.rs's cache tests). Distinct host keys
    // per test — the cache is a process-wide static shared across all tests. ---

    const BIG: std::time::Duration = std::time::Duration::from_secs(3600);

    #[test]
    fn auth_cache_put_then_get_within_ttl_hits() {
        auth_cache_put("cache-a.example.com", true);
        assert_eq!(auth_cache_get("cache-a.example.com", BIG), Some(true));
        auth_cache_put("cache-a-false.example.com", false);
        assert_eq!(
            auth_cache_get("cache-a-false.example.com", BIG),
            Some(false)
        );
    }

    #[test]
    fn auth_cache_zero_ttl_is_always_expired() {
        auth_cache_put("cache-b.example.com", true);
        // Zero TTL: any elapsed time is >= the TTL, so the entry reads as expired.
        assert_eq!(
            auth_cache_get("cache-b.example.com", std::time::Duration::ZERO),
            None
        );
    }

    #[test]
    fn auth_cache_distinct_hosts_do_not_collide() {
        auth_cache_put("cache-c-one.example.com", true);
        auth_cache_put("cache-c-two.example.com", false);
        assert_eq!(auth_cache_get("cache-c-one.example.com", BIG), Some(true));
        assert_eq!(auth_cache_get("cache-c-two.example.com", BIG), Some(false));
    }

    #[test]
    fn auth_cache_miss_returns_none() {
        assert_eq!(auth_cache_get("cache-never-written.example.com", BIG), None);
    }

    #[test]
    fn recognized_repo_maps_to_github_with_full_capabilities() {
        let gh = GhStatus {
            installed: true,
            authenticated: true,
            repo: Some("owner/name".into()),
            host: Some("github.com".into()),
            login: Some("me".into()),
            probe_error: None,
            reset_at: None,
        };
        let f = from_gh_status(gh);
        assert_eq!(f.provider, Some(Provider::GitHub));
        assert_eq!(f.repo.as_deref(), Some("owner/name"));
        assert_eq!(f.host.as_deref(), Some("github.com"));
        assert!(f.installed && f.authenticated);
        assert!(f.capabilities.discussions && f.capabilities.pull_requests);
    }

    #[test]
    fn unrecognized_repo_has_no_provider_or_capabilities() {
        // gh installed + signed in, but this folder isn't a GitHub repo.
        let gh = GhStatus {
            installed: true,
            authenticated: true,
            repo: None,
            host: None,
            login: None,
            probe_error: None,
            reset_at: None,
        };
        let f = from_gh_status(gh);
        assert_eq!(f.provider, None);
        assert!(f.installed && f.authenticated);
        assert!(!f.capabilities.pull_requests && !f.capabilities.ci);
    }

    #[test]
    fn a_signed_out_repo_resolved_from_its_origin_still_maps_to_github() {
        // gh installed but signed out; `gh_status` read the slug off a github.com origin.
        let gh = GhStatus {
            installed: true,
            authenticated: false,
            repo: Some("owner/name".into()),
            host: Some("github.com".into()),
            login: None,
            probe_error: None,
            reset_at: None,
        };
        let f = from_gh_status(gh);
        assert_eq!(f.provider, Some(Provider::GitHub));
        assert_eq!(f.repo.as_deref(), Some("owner/name"));
        assert_eq!(f.host.as_deref(), Some("github.com"));
        assert!(f.installed && !f.authenticated);
        assert_eq!(f.login, None);
    }

    // --- gh_status's repo lookup, through the ForgeStatus mapping ---

    fn view_out(code: i32, stdout: &str, stderr: &str) -> crate::github::runner::GhOutput {
        crate::github::runner::GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    /// `gh_status`'s signed-in status for one repo-view result.
    fn status_after_view(
        view: AppResult<crate::github::runner::GhOutput>,
    ) -> AppResult<ForgeStatus> {
        let (repo, host, probe_error) = crate::github::pr::repo_view_outcome(view)?;
        Ok(from_gh_status(GhStatus {
            installed: true,
            authenticated: true,
            repo,
            host,
            login: Some("me".into()),
            probe_error,
            reset_at: None,
        }))
    }

    /// The signed-in status with no classification, as every lookup produced it
    /// before the probe class existed.
    fn unclassified(repo: Option<&str>, host: Option<&str>) -> serde_json::Value {
        serde_json::to_value(from_gh_status(GhStatus {
            installed: true,
            authenticated: true,
            repo: repo.map(str::to_string),
            host: host.map(str::to_string),
            login: Some("me".into()),
            probe_error: None,
            reset_at: None,
        }))
        .unwrap()
    }

    #[test]
    fn rate_limited_repo_view_carries_the_probe_class() {
        for stderr in [
            "GraphQL: API rate limit exceeded for user ID 12345.",
            "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (https://api.github.com/graphql)",
            "HTTP 429: Too Many Requests (https://api.github.com/graphql)",
        ] {
            let f = status_after_view(Ok(view_out(1, "", stderr))).unwrap();
            assert!(f.authenticated, "{stderr}");
            assert_eq!(
                f.probe_error,
                Some(crate::forge::model::ProbeError::RateLimited),
                "{stderr}"
            );
            assert_eq!((f.repo, f.provider, f.host), (None, None, None), "{stderr}");
        }
    }

    #[test]
    fn non_transport_repo_view_failures_stay_unclassified() {
        for view in [
            Ok(view_out(
                1,
                "",
                "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)",
            )),
            Ok(view_out(
                1,
                "",
                "HTTP 401: Bad credentials (https://api.github.com/graphql)",
            )),
            Ok(view_out(1, "", "HTTP 404: Not Found")),
            Ok(view_out(1, "", "")),
            Ok(view_out(0, "not json", "")),
        ] {
            let f = status_after_view(view).unwrap();
            assert_eq!(f.probe_error, None);
            assert_eq!(serde_json::to_value(&f).unwrap(), unclassified(None, None));
        }
    }

    #[test]
    fn transport_repo_view_failures_reject_status() {
        for view in [
            Err(AppError::Timeout(15)),
            Err(AppError::GhNotFound),
            Err(AppError::Io(std::io::Error::other("fake spawn failure"))),
            Ok(view_out(1, "", "dial tcp: lookup example.invalid: timeout")),
            Ok(view_out(1, "", "HTTP 502: Bad Gateway")),
        ] {
            assert!(status_after_view(view).is_err());
        }
    }

    #[test]
    fn successful_repo_view_is_unchanged() {
        let body = r#"{"nameWithOwner":"owner/name","url":"https://github.com/owner/name"}"#;
        let f = status_after_view(Ok(view_out(0, body, ""))).unwrap();
        assert_eq!(f.probe_error, None);
        let json = serde_json::to_value(&f).unwrap();
        assert_eq!(json, unclassified(Some("owner/name"), Some("github.com")));
        assert!(json.get("probeError").is_none());
    }
}
