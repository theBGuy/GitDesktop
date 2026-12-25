use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::github::gh_unreadable;
use crate::github::pr::{PrAuthor, PrListLabel, PrRef, PrThreadOut, RepoLabel};
use crate::github::repo_meta::invalidate_repo_meta_after;
use crate::github::runner::{
    run_gh, run_gh_cached_get, run_gh_input, GH_NETWORK_TIMEOUT, GH_TIMEOUT,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Milestone {
    pub number: u64,
    pub title: String,
}

/// Whether a gh failure is the "issues are turned off on this repo" error. gh's line
/// is `the '<owner>/<repo>' repository has disabled issues`; match the stable
/// substring case-insensitively so a wording tweak doesn't slip past. (Forks disable
/// issues by default, so pinning to the origin slug surfaces this.)
fn is_issues_disabled(stderr: &str) -> bool {
    stderr.to_ascii_lowercase().contains("has disabled issues")
}

/// Remaps a gh failure to [`AppError::IssuesDisabled`] when its message is the
/// disabled-issues signature, leaving every other error untouched. `run_gh`
/// carries gh's stderr as the `Gh` variant's message, so that's what we inspect.
fn map_issues_disabled(err: AppError) -> AppError {
    match &err {
        AppError::Gh(msg) if is_issues_disabled(msg) => AppError::IssuesDisabled,
        _ => err,
    }
}

/// Whether a gh failure is the "this gh doesn't know that `--json` field" error.
/// gh validates the field list against its own build before calling the API and
/// prints `Unknown JSON field: "issueType"` (measured on gh 2.94.0); match the
/// stable substring case-insensitively like the disabled-issues signature.
pub(crate) fn is_unknown_json_field(stderr: &str) -> bool {
    stderr.to_ascii_lowercase().contains("unknown json field")
}

/// Remaps that failure to the version floor it really means, leaving every other
/// error untouched: [`ISSUE_VIEW_FIELDS`] asks for `issueType`, which gh's field
/// list gained at v2.94.0, so an older gh rejects the whole read with a dump.
/// The matcher fires on ANY unknown `--json` field while the message names the
/// 2.94 floor — the same floor `CLI_FLOORS` spells in src/lib/system/health.ts;
/// a bump moves both strings.
fn map_gh_too_old(err: AppError) -> AppError {
    match &err {
        AppError::Gh(msg) if is_unknown_json_field(msg) => AppError::Gh(
            "Opening issues needs GitHub CLI 2.94 or newer — this gh doesn't know the fields \
             GitDesktop requests. Update gh, then retry."
                .into(),
        ),
        _ => err,
    }
}

/// An org-defined issue type (Bug/Feature/Task/…). `color` is a GitHub color
/// NAME (GRAY/BLUE/GREEN/…), mapped to a swatch on the frontend.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IssueType {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
}

/// One emoji reaction tally on a reactable subject (issue body or comment).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    /// GitHub ReactionContent enum value (THUMBS_UP, HEART, ROCKET, …).
    pub content: String,
    pub count: u64,
    /// Whether the signed-in user has this reaction (drives the toggle).
    pub viewer_reacted: bool,
}

pub fn map_reaction_groups(groups: Option<&serde_json::Value>) -> Vec<Reaction> {
    groups
        .and_then(|g| g.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|g| {
                    let count = g
                        .pointer("/reactors/totalCount")
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(0);
                    if count == 0 {
                        return None;
                    }
                    Some(Reaction {
                        content: g.get("content")?.as_str()?.to_string(),
                        count,
                        viewer_reacted: g
                            .get("viewerHasReacted")
                            .and_then(serde_json::Value::as_bool)
                            .unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Resolves the repo's GraphQL `owner` and `name`. GraphQL (unlike REST) has no
/// `{owner}/{repo}` substitution, so callers must pass them explicitly.
///
/// Resolved through the lens (`gh_lens_slug`), NOT a bare `gh repo view`: on a fork
/// with an `upstream` remote a bare `gh repo view` resolves to the PARENT, so every
/// GraphQL read built on this pair would answer for the upstream. `None` = origin, so
/// a single-remote repo is unchanged.
pub(crate) async fn repo_owner_name(
    repo_path: &str,
    lens: Option<&str>,
) -> AppResult<(String, String)> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    slug.split_once('/')
        .map(|(o, n)| (o.to_string(), n.to_string()))
        .ok_or_else(|| AppError::Gh("could not determine the repository owner".into()))
}

// `gh issue` covers the REST surface 1:1, and the comment ids it returns are GraphQL
// node ids — so the shared comment/label/reaction mutations work on issues unchanged.

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueInfo {
    pub number: u64,
    pub url: String,
    pub title: String,
    /// "OPEN" or "CLOSED".
    pub state: String,
    pub created_at: String,
    pub updated_at: String,
    // Defaults tolerate the ghost author and label-less issues.
    #[serde(default)]
    pub author: Option<PrAuthor>,
    #[serde(default)]
    pub labels: Vec<PrListLabel>,
}

const ISSUE_LIST_FIELDS: &str = "number,url,title,state,author,labels,createdAt,updatedAt";

/// What an EMPTY filtered issue page means, given the disabled-issues probe's result.
/// A probe that succeeded proves the tracker exists, so the empty page is a real "no
/// matches"; a probe that failed carries the reason, remapped to the typed variant the
/// panel renders as a non-retryable state. Pure, so both arms are pinned without a
/// spawn.
fn empty_filtered_issues(probe: AppResult<()>) -> AppResult<Vec<IssueInfo>> {
    match probe {
        Ok(()) => Ok(Vec::new()),
        Err(e) => Err(map_issues_disabled(e)),
    }
}

/// Issues for the Issues list. `state` is "open" or "closed". `gh issue list`
/// already excludes pull requests, so no extra filtering is needed.
///
/// A `filter` with an axis that applies to issues — assigned to me, author, label —
/// narrows the list SERVER-side through `ISSUE_ADVANCED` search instead (see
/// [`crate::github::pr_search`]); anything else keeps the `gh issue list` read below.
pub async fn gh_issue_list(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<Vec<IssueInfo>> {
    // Resolve the lens slug so a fork lists the chosen repo's issues (a bare
    // `gh issue list` on a fork auto-resolves to the upstream repo).
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    if let Some(q) = crate::github::pr_search::search_query(&slug, false, &state, filter.as_ref())?
    {
        let rows = crate::github::pr_search::filtered_issue_list(&repo_path, &q, limit).await?;
        if !rows.is_empty() {
            return Ok(rows);
        }
        // An empty filtered page is AMBIGUOUS: search answers a repo whose issues are
        // turned off with zero rows and no error, so "no matches" and "this repo has
        // no tracker" look identical here. One narrow legacy read separates them —
        // only ever on an empty page, and `state` is already known-valid because the
        // query builder rejects anything else.
        let probe = run_gh(
            Some(&repo_path),
            &[
                "issue", "list", "--repo", &slug, "--state", &state, "--json", "number", "--limit",
                "1",
            ],
            GH_TIMEOUT,
        )
        .await;
        return empty_filtered_issues(probe.map(|_| ()));
    }
    let mut args: Vec<&str> = match state.as_str() {
        "open" => vec![
            "issue",
            "list",
            "--repo",
            &slug,
            "--state",
            "open",
            "--json",
            ISSUE_LIST_FIELDS,
        ],
        "closed" => vec![
            "issue",
            "list",
            "--repo",
            &slug,
            "--state",
            "closed",
            "--json",
            ISSUE_LIST_FIELDS,
        ],
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown issue state filter: {state}"
            )));
        }
    };
    // gh defaults to 30. Clamp to gh's accepted 1..=1000 (`--limit 0` errors at
    // runtime); `None` leaves gh's default untouched.
    let limit_str;
    if let Some(n) = limit {
        limit_str = n.clamp(1, 1000).to_string();
        args.push("--limit");
        args.push(&limit_str);
    }
    // A fork with issues off (GitHub's default) fails with a stable signature —
    // remap to the typed variant so the UI shows an informative, non-retryable state.
    let out = run_gh(Some(&repo_path), &args, GH_TIMEOUT)
        .await
        .map_err(map_issues_disabled)?;
    serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("issues", format!("could not parse gh issue list: {e}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawIssueComment {
    #[serde(default)]
    id: String,
    author: Option<PrAuthor>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    is_minimized: bool,
    #[serde(default)]
    minimized_reason: String,
    #[serde(default)]
    viewer_did_author: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawIssue {
    #[serde(default)]
    id: String,
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    author: Option<PrAuthor>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    assignees: Vec<PrAuthor>,
    #[serde(default)]
    milestone: Option<Milestone>,
    #[serde(default)]
    issue_type: Option<IssueType>,
    #[serde(default)]
    is_pinned: bool,
    #[serde(default)]
    comments: Vec<RawIssueComment>,
    #[serde(default)]
    labels: Vec<RepoLabel>,
}

/// The REST issue object's lock fields: `gh issue view --json` exposes no lock state.
#[derive(Deserialize)]
struct LockState {
    locked: bool,
    #[serde(default)]
    active_lock_reason: Option<String>,
}

/// Lock state is known only from a parsed answer. Any failure or unreadable
/// body leaves it unknown so neither Lock nor Unlock guesses a direction.
fn issue_lock_outcome(result: AppResult<crate::github::runner::GhOutput>) -> Option<LockState> {
    let out = result.ok()?;
    serde_json::from_str(&out.stdout_lossy()).ok()
}

fn issue_lock_args(issue_path: &str) -> [&str; 2] {
    ["api", issue_path]
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetails {
    /// GraphQL node id, used by the label mutations.
    pub id: String,
    pub number: u64,
    pub title: String,
    pub body: String,
    pub author: String,
    /// The author's avatar URL when the provider supplies one (GitLab). Empty for
    /// GitHub, where it's login-derived on the frontend.
    pub author_avatar_url: String,
    pub state: String,
    pub created_at: String,
    pub url: String,
    /// Assignees (GitHub + GitLab). Carries each user's avatar (GitLab supplies it;
    /// GitHub is login-derived) so chips render a photo without a candidate fetch.
    pub assignees: Vec<crate::forge::model::ForgeUserRef>,
    pub milestone: Option<Milestone>,
    pub issue_type: Option<IssueType>,
    pub is_pinned: bool,
    pub locked: bool,
    pub lock_unknown: bool,
    pub active_lock_reason: Option<String>,
    /// GitLab-only: the issue is hidden from non-members. Always false on GitHub.
    pub confidential: bool,
    /// GitLab-only: "YYYY-MM-DD" or None. GitHub has no issue due dates.
    pub due_date: Option<String>,
    pub comments: Vec<PrThreadOut>,
    pub labels: Vec<RepoLabel>,
}

const ISSUE_VIEW_FIELDS: &str =
    "id,number,title,body,author,state,createdAt,url,assignees,milestone,issueType,isPinned,comments,labels";

/// Full details for one issue's read view: body, assignees, labels and the
/// conversation comments (with node ids for editing/hiding).
pub async fn gh_issue_view(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueDetails> {
    // Resolve the lens slug so the issue number resolves against the chosen repo, not
    // the parent gh would auto-detect from an `upstream` remote (used by both the
    // `issue view --repo` read and the literal `repos/<slug>` lock-state path).
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    // The conversation view and the (REST-only) lock state are fetched
    // concurrently so the lock state adds no extra round-trip latency.
    let n = number.to_string();
    let issue_path = format!("repos/{slug}/issues/{number}");
    let view_args = [
        "issue",
        "view",
        &n,
        "--repo",
        &slug,
        "--json",
        ISSUE_VIEW_FIELDS,
    ];
    // Unchanged issues revalidate with a 304, which costs no rate budget.
    // Keep the GET unshaped: --jq would bypass the conditional layer.
    let lock_args = issue_lock_args(&issue_path);
    let (view_res, lock_res) = tokio::join!(
        run_gh(Some(&repo_path), &view_args, GH_TIMEOUT),
        run_gh_cached_get(Some(&repo_path), &lock_args, GH_TIMEOUT),
    );
    // Same disabled-issues remap as `gh_issue_list`, plus the version-floor remap:
    // this read requests fields older gh builds don't have.
    let out = view_res
        .map_err(map_issues_disabled)
        .map_err(map_gh_too_old)?;
    let raw: RawIssue = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the issue", format!("could not parse gh issue view: {e}")))?;
    let lock = issue_lock_outcome(lock_res);

    Ok(IssueDetails {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        body: raw.body,
        author: raw.author.map(|a| a.login).unwrap_or_default(),
        // GitHub avatar is login-derived on the frontend.
        author_avatar_url: String::new(),
        state: raw.state,
        created_at: raw.created_at,
        url: raw.url,
        assignees: raw
            .assignees
            .into_iter()
            .map(|a| crate::forge::model::ForgeUserRef {
                id: a.login.clone(),
                label: a.login,
                avatar_url: String::new(),
                is_bot: false,
            })
            .collect(),
        milestone: raw.milestone,
        issue_type: raw.issue_type,
        is_pinned: raw.is_pinned,
        locked: lock.as_ref().is_some_and(|l| l.locked),
        lock_unknown: lock.is_none(),
        active_lock_reason: lock.and_then(|l| l.active_lock_reason),
        confidential: false,
        due_date: None,
        comments: raw
            .comments
            .into_iter()
            .map(|c| PrThreadOut {
                author: c.author.map(|a| a.login).unwrap_or_default(),
                author_avatar_url: String::new(),
                state: String::new(),
                body: c.body,
                date: c.created_at,
                id: c.id,
                url: c.url,
                viewer_did_author: c.viewer_did_author,
                is_minimized: c.is_minimized,
                minimized_reason: c.minimized_reason,
                // Issue comments belong to no review.
                review_id: String::new(),
            })
            .collect(),
        labels: raw.labels,
    })
}

fn lean_issue_view_args<'a>(n: &'a str, slug: &'a str, fields: &'a str) -> [&'a str; 7] {
    ["issue", "view", n, "--repo", slug, "--json", fields]
}

const ISSUE_NODE_ID_FIELDS: &str = "id";
const ISSUE_TITLE_BODY_FIELDS: &str = "title,body";
const ISSUE_SUMMARY_FIELDS: &str = "number,title,state";

#[derive(Deserialize)]
struct RawIssueNodeId {
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
struct RawIssueTitleBody {
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
}

/// Number, title and state for a PR-description candidate probe.
#[derive(Deserialize)]
pub struct IssueSummary {
    #[serde(default)]
    pub number: u64,
    #[serde(default)]
    pub title: String,
    /// The issue view's `state`, exactly as the full view reports it.
    #[serde(default)]
    pub state: String,
}

async fn gh_issue_view_lean<T: serde::de::DeserializeOwned>(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
    fields: &str,
) -> AppResult<T> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let n = number.to_string();
    let out = run_gh(
        Some(repo_path),
        &lean_issue_view_args(&n, &slug, fields),
        GH_TIMEOUT,
    )
    .await
    .map_err(map_issues_disabled)?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the issue",
            format!("could not parse gh issue view {fields}: {e}"),
        )
    })
}

/// The issue's GraphQL node id, used by label mutations.
pub async fn gh_issue_node_id(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<String> {
    let raw: RawIssueNodeId =
        gh_issue_view_lean(&repo_path, number, lens.as_deref(), ISSUE_NODE_ID_FIELDS).await?;
    Ok(raw.id)
}

/// The current title and body an edit must preserve when either is omitted.
pub async fn gh_issue_title_body(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<(String, String)> {
    let raw: RawIssueTitleBody =
        gh_issue_view_lean(&repo_path, number, lens.as_deref(), ISSUE_TITLE_BODY_FIELDS).await?;
    Ok((raw.title, raw.body))
}

pub async fn gh_issue_summary(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueSummary> {
    gh_issue_view_lean(&repo_path, number, lens.as_deref(), ISSUE_SUMMARY_FIELDS).await
}

/// Creates an issue via the REST API so labels/assignees (arrays) and milestone
/// (by number) go in one call and the response carries the new number + URL
/// directly. `labels` and `assignees` are applied by name/login; the labels are confirmed
/// by `refuse_unknown_labels` first, since the POST creates a missing one.
#[allow(clippy::too_many_arguments)]
pub async fn gh_issue_create(
    repo_path: String,
    title: String,
    body: String,
    labels: Vec<String>,
    assignees: Vec<String>,
    milestone: Option<u64>,
    issue_type: Option<String>,
    lens: Option<String>,
) -> AppResult<PrRef> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let mut payload = serde_json::json!({
        "title": title,
        "body": body,
        "labels": labels,
        "assignees": assignees,
    });
    if let Some(m) = milestone {
        payload["milestone"] = serde_json::json!(m);
    }
    // Org-defined issue type, by name (REST POST issues accepts `type`).
    if let Some(t) = issue_type.filter(|t| !t.trim().is_empty()) {
        payload["type"] = serde_json::json!(t);
    }
    let input = serde_json::to_string(&payload)
        .map_err(|e| AppError::Gh(format!("could not encode issue: {e}")))?;
    // Resolve the lens slug so a new issue is filed on the chosen repo, not the
    // parent gh would auto-detect from an `upstream` remote (on a non-fork this is a
    // no-op).
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    crate::github::pr::refuse_unknown_labels(
        &repo_path,
        &slug,
        &labels,
        crate::github::pr::ISSUE_LABELS_NOTHING_SENT,
    )
    .await?;
    let endpoint = format!("repos/{slug}/issues");
    // Same disabled-issues remap as `gh_issue_list`.
    let result = run_gh_input(
        Some(&repo_path),
        &["api", "--method", "POST", &endpoint, "--input", "-"],
        &input,
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    let landed = crate::forge::LandedWrite::Created("issue");
    let result = result.map_err(|e| crate::forge::timed_out_write(e, "GitHub", landed));
    let out = result.map_err(map_issues_disabled)?;
    created_issue_ref(&out.stdout_lossy())
}

/// The created issue's `number` and `html_url`, each read on its own (0 and "" when
/// absent). An empty reply is created with both unknown; a reply that isn't JSON is the
/// `created_reply` error, since the issue may exist but nothing proves it.
fn created_issue_ref(stdout: &str) -> AppResult<PrRef> {
    let reply = crate::forge::created_reply(
        stdout,
        crate::forge::model::Provider::GitHub,
        "issue",
        false,
    )?;
    Ok(PrRef {
        number: reply
            .get("number")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0),
        url: reply
            .get("html_url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

/// The follow-up cause when a created issue's number can't be read: nothing is sent,
/// since the follow-up addresses the issue by number.
const ISSUE_NUMBER_UNREAD: &str =
    "The new issue's number couldn't be read from gh's output, so its remaining details weren't sent.";

/// Splits labels into (the flag route's, the REST route's); one side is always empty: the
/// issue create's `--label` or follow-up PATCH, the PR create's `gh pr edit --add-label` or
/// REST add. gh splits a flag value on commas and parses quotes, so a list holding a comma,
/// a quote or a line break (`\n` or `\r`) goes whole to REST.
pub(crate) fn issue_label_routes(labels: &[String]) -> (&[String], &[String]) {
    if labels.iter().any(|l| l.contains([',', '"', '\n', '\r'])) {
        (&[], labels)
    } else {
        (labels, &[])
    }
}

/// `gh issue create` argv for a create carrying images: the trimmed title, the
/// create-route labels and the attach tail (the choke point pipes the body). Assignees,
/// milestone and type never ride it; the follow-up applies them, so empty stdout keeps
/// meaning nothing was created and a failed follow-up has a known issue number.
fn issue_create_attach_args<'a>(
    slug: &'a str,
    title: &'a str,
    labels: &'a [String],
    names: &'a [String],
) -> Vec<&'a str> {
    let mut args = vec!["issue", "create", "--repo", slug, "--title", title.trim()];
    for label in issue_label_routes(labels).0 {
        args.push("--label");
        args.push(label);
    }
    args.extend(crate::github::pr::attach_tail(names));
    args
}

/// The follow-up PATCH body: only the keys that are set, never `type` (the type goes
/// through `gh issue edit --type`). `None` when nothing is set. It also builds the PR
/// create's REST label body, which carries the labels key only.
pub(crate) fn issue_followup_payload(
    patch_labels: &[String],
    assignees: &[String],
    milestone: Option<u64>,
) -> Option<serde_json::Value> {
    let mut payload = serde_json::Map::new();
    if !patch_labels.is_empty() {
        payload.insert("labels".into(), serde_json::json!(patch_labels));
    }
    if !assignees.is_empty() {
        payload.insert("assignees".into(), serde_json::json!(assignees));
    }
    if let Some(m) = milestone {
        payload.insert("milestone".into(), serde_json::json!(m));
    }
    (!payload.is_empty()).then_some(serde_json::Value::Object(payload))
}

/// One result for a create's two follow-up calls, both causes joined by a line break (a
/// cause can itself span lines) with `first`'s ahead: the issue create's PATCH before
/// its type edit, and the pull request create's `gh pr edit` before its REST label add.
pub(crate) fn fold_followup(first: AppResult<()>, second: AppResult<()>) -> AppResult<()> {
    match (first, second) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(e), Ok(())) | (Ok(()), Err(e)) => Err(e),
        (Err(p), Err(t)) => Err(AppError::Gh(format!("{p}\n{t}"))),
    }
}

/// The created issue's follow-up: one PATCH for the PATCH-route labels, assignees and
/// milestone, then the type by `gh issue edit --type`, each sent whatever the other
/// returned, a timeout read as may-have-landed. With number 0 nothing is sent, and only
/// a planned follow-up reports it.
async fn issue_create_followup(
    repo_path: &str,
    slug: &str,
    number: u64,
    payload: Option<serde_json::Value>,
    issue_type: Option<&str>,
) -> AppResult<()> {
    let issue_type = issue_type.filter(|t| !t.trim().is_empty());
    if payload.is_none() && issue_type.is_none() {
        return Ok(());
    }
    if number == 0 {
        return Err(AppError::Gh(ISSUE_NUMBER_UNREAD.into()));
    }
    let n = number.to_string();
    let patch = match payload {
        Some(payload) => {
            let endpoint = format!("repos/{slug}/issues/{n}");
            run_gh_input(
                Some(repo_path),
                &["api", "--method", "PATCH", &endpoint, "--input", "-"],
                &payload.to_string(),
                GH_NETWORK_TIMEOUT,
            )
            .await
            .map(drop)
            .map_err(|e| {
                crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
            })
        }
        None => Ok(()),
    };
    let set_type = match issue_type {
        Some(t) => run_gh(
            Some(repo_path),
            &issue_set_type_args(slug, &n, Some(t)),
            GH_NETWORK_TIMEOUT,
        )
        .await
        .map(drop)
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        }),
        None => Ok(()),
    };
    fold_followup(patch, set_type)
}

/// Creates an issue with `gh issue create --attach`, run in the staging folder. Empty
/// stdout means nothing was created; once the URL is printed the issue exists, so the
/// failed images and a failed follow-up ride the Ok outcome.
#[allow(clippy::too_many_arguments)]
pub async fn gh_issue_create_attached(
    repo_path: String,
    title: String,
    body: String,
    labels: Vec<String>,
    assignees: Vec<String>,
    milestone: Option<u64>,
    issue_type: Option<String>,
    lens: Option<String>,
    staged: crate::attachments::StagedRefs,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    use crate::github::pr::{
        attach_failed_after, run_gh_maybe_attached, scrape_pr_ref, AttachedWrite, Readback,
    };
    if title.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    // Every name, flag side and PATCH side alike: gh's ordering of the upload, the create
    // and a label refusal under the attach tail is unmeasured.
    crate::github::pr::refuse_unknown_labels(
        &repo_path,
        &slug,
        &labels,
        crate::github::pr::ISSUE_LABELS_NOTHING_SENT,
    )
    .await?;
    let args = issue_create_attach_args(&slug, &title, &labels, &staged.names);
    let result = run_gh_maybe_attached(
        &repo_path,
        &slug,
        &args,
        &body,
        Some(&staged),
        AttachedWrite::Create,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    let out = result.map_err(map_issues_disabled)?;
    let (number, url) = scrape_pr_ref(&out.stdout_lossy());
    let failed =
        attach_failed_after(&repo_path, &slug, &out, &staged, Readback::Issue(number)).await;
    let payload = issue_followup_payload(issue_label_routes(&labels).1, &assignees, milestone);
    let followup =
        issue_create_followup(&repo_path, &slug, number, payload, issue_type.as_deref()).await;
    let pr = PrRef { number, url };
    Ok(crate::attachments::created_outcome(pr, Some(&staged), failed, followup).await)
}

/// Logins that can be assigned to issues/PRs in this repo (collaborators), walked up to
/// `USER_LIST_CEILING`, with the walk's "stopped at the bound" flag.
pub async fn gh_assignable_users(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<(Vec<String>, bool)> {
    // Resolve the lens slug so a fork lists the chosen repo's assignees.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    walk_assignee_logins(|page| {
        let endpoint = assignees_page_endpoint(&slug, page);
        let repo_path = &repo_path;
        async move {
            let out = run_gh(
                Some(repo_path),
                &["api", &endpoint, "--jq", "[.[].login]"],
                GH_TIMEOUT,
            )
            .await?;
            Ok(out.stdout_lossy())
        }
    })
    .await
}

/// The assignees walk over `fetch_stdout` (one page's `--jq` output per call), with one
/// call's `GH_TIMEOUT` as the whole walk's budget. Logins flatten only after the walk,
/// so a null login still counts toward its page's fullness.
async fn walk_assignee_logins<F, Fut>(mut fetch_stdout: F) -> AppResult<(Vec<String>, bool)>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let (rows, truncated) = crate::forge::walk_numbered_pages(
        crate::forge::USER_LIST_PAGE_SIZE,
        crate::forge::USER_LIST_MAX_PAGES,
        GH_TIMEOUT,
        |page| {
            let stdout = fetch_stdout(page);
            async move { parse_assignee_logins(&stdout.await?) }
        },
    )
    .await?;
    Ok((rows.into_iter().flatten().collect(), truncated))
}

fn assignees_page_endpoint(slug: &str, page: usize) -> String {
    let per_page = crate::forge::USER_LIST_PAGE_SIZE;
    format!("repos/{slug}/assignees?per_page={per_page}&page={page}")
}

/// One assignees page. A null login keeps its slot so the walk counts raw rows: a full
/// page with one bad row must not read as the last page.
fn parse_assignee_logins(stdout: &str) -> AppResult<Vec<Option<String>>> {
    serde_json::from_str(stdout).map_err(|e| {
        gh_unreadable(
            "the assignable users",
            format!("could not parse assignable users: {e}"),
        )
    })
}

/// Open milestones for the milestone picker.
pub async fn gh_milestones(repo_path: String, lens: Option<String>) -> AppResult<Vec<Milestone>> {
    // Resolve the lens slug so a fork lists the chosen repo's milestones.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/milestones?state=open&per_page=100");
    let out = run_gh(
        Some(&repo_path),
        &["api", &endpoint, "--jq", "[.[] | {number, title}]"],
        GH_TIMEOUT,
    )
    .await?;
    serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the milestones", format!("could not parse milestones: {e}")))
}

/// Replaces an issue's assignees (REST PATCH sends the full desired set).
pub async fn gh_issue_set_assignees(
    repo_path: String,
    number: u64,
    assignees: Vec<String>,
    lens: Option<String>,
) -> AppResult<()> {
    let input = serde_json::to_string(&serde_json::json!({ "assignees": assignees }))
        .map_err(|e| AppError::Gh(format!("could not encode assignees: {e}")))?;
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/issues/{number}");
    run_gh_input(
        Some(&repo_path),
        &["api", "--method", "PATCH", &endpoint, "--input", "-"],
        &input,
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Sets (or, with `None`, clears) an issue's milestone by milestone number.
pub async fn gh_issue_set_milestone(
    repo_path: String,
    number: u64,
    milestone: Option<u64>,
    lens: Option<String>,
) -> AppResult<()> {
    let milestone_value = match milestone {
        Some(m) => serde_json::json!(m),
        None => serde_json::Value::Null,
    };
    let input = serde_json::to_string(&serde_json::json!({ "milestone": milestone_value }))
        .map_err(|e| AppError::Gh(format!("could not encode milestone: {e}")))?;
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/issues/{number}");
    run_gh_input(
        Some(&repo_path),
        &["api", "--method", "PATCH", &endpoint, "--input", "-"],
        &input,
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// The repo's enabled issue types (org-defined). Empty when the owner defines
/// none (e.g. a personal repo), which hides the picker on the frontend.
#[tauri::command]
pub async fn gh_issue_types(repo_path: String, lens: Option<String>) -> AppResult<Vec<IssueType>> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let query = "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ issueTypes(first:25){ nodes{ id name color isEnabled } } } }";
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-f",
            &format!("query={query}"),
        ],
        GH_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the issue types",
            format!("could not parse issue types: {e}"),
        )
    })?;
    let types = value
        .pointer("/data/repository/issueTypes/nodes")
        .and_then(|n| n.as_array())
        .map(|arr| {
            arr.iter()
                // Skip types an admin has disabled.
                .filter(|n| {
                    n.get("isEnabled")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(true)
                })
                .filter_map(|n| {
                    Some(IssueType {
                        id: n.get("id")?.as_str()?.to_string(),
                        name: n.get("name")?.as_str()?.to_string(),
                        color: n
                            .get("color")
                            .and_then(|c| c.as_str())
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(types)
}

/// The `gh issue edit` argv for setting/clearing an issue's type: `--type <t>` and
/// `--remove-type` are mutually exclusive on gh's own grammar, so a blank or absent
/// name must switch the WHOLE shape to `--remove-type` rather than sending both or
/// an empty `--type`. Pure, so the shape is pinned without a spawn.
fn issue_set_type_args<'a>(slug: &'a str, n: &'a str, type_name: Option<&'a str>) -> Vec<&'a str> {
    match type_name {
        Some(t) if !t.trim().is_empty() => {
            vec!["issue", "edit", n, "--repo", slug, "--type", t]
        }
        _ => vec!["issue", "edit", n, "--repo", slug, "--remove-type"],
    }
}

/// Sets (or, with `None`, clears) an issue's type by name (`gh issue edit`).
#[tauri::command]
pub async fn gh_issue_set_type(
    repo_path: String,
    number: u64,
    type_name: Option<String>,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let args = issue_set_type_args(&slug, &n, type_name.as_deref());
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// Adds a standalone comment to the issue conversation.
pub async fn gh_issue_comment(
    repo_path: String,
    number: u64,
    body: String,
    lens: Option<String>,
    staged: Option<crate::attachments::StagedRefs>,
) -> AppResult<crate::attachments::CommentOutcome> {
    use crate::github::pr::{
        attach_failed_after, attach_tail, last_url_line, run_gh_maybe_attached, AttachedWrite,
        Readback,
    };
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let mut args = vec!["issue", "comment", &n, "--repo", &slug];
    if let Some(s) = &staged {
        args.extend(attach_tail(&s.names));
    }
    let out = run_gh_maybe_attached(
        &repo_path,
        &slug,
        &args,
        &body,
        staged.as_ref(),
        AttachedWrite::Post,
    )
    .await?;
    let Some(s) = &staged else {
        return Ok(Default::default());
    };
    let url = last_url_line(&out.stdout_lossy()).to_string();
    let failed = attach_failed_after(&repo_path, &slug, &out, s, Readback::Comment(&url)).await;
    crate::attachments::release_posted(s, &failed).await;
    Ok(crate::attachments::CommentOutcome {
        failed_attachments: failed,
    })
}

/// gh's `--reason` enum spells this with a space, unlike the API's `not_planned`.
const GH_CLOSE_REASON_NOT_PLANNED: &str = "not planned";

/// A close reason in gh's `--reason` spelling. The argv builder takes this
/// instead of `&str`, so a caller can't hand it the raw input string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct GhCloseReason(&'static str);

/// Maps a close reason to the value gh's `--reason` accepts.
fn gh_close_reason(reason: crate::forge::CloseReason) -> GhCloseReason {
    match reason {
        crate::forge::CloseReason::Completed => GhCloseReason("completed"),
        crate::forge::CloseReason::NotPlanned => GhCloseReason(GH_CLOSE_REASON_NOT_PLANNED),
    }
}

fn issue_close_args<'a>(n: &'a str, slug: &'a str, gh_reason: GhCloseReason) -> [&'a str; 7] {
    ["issue", "close", n, "--repo", slug, "--reason", gh_reason.0]
}

/// The fields of a REST issue body an issue write checks first.
#[derive(Deserialize)]
struct IssueKindState {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    pull_request: Option<serde_json::Value>,
}

/// Parses a REST issue body, refusing a pull request: GitHub's issue endpoints and
/// `gh issue` commands act on a pull request given its number.
fn gh_issue_not_a_pull_request(body: &str, number: u64) -> AppResult<IssueKindState> {
    let issue: IssueKindState = serde_json::from_str(body)
        .map_err(|e| gh_unreadable("the issue", format!("could not parse the issue: {e}")))?;
    if issue.pull_request.is_some() {
        return Err(AppError::InvalidArgument(format!(
            "#{number} is a pull request, not an issue"
        )));
    }
    Ok(issue)
}

/// Whether a REST issue body reads as closed, refusing a pull request. A missing or
/// unknown state is an error, so the write never proceeds on a guess.
fn gh_issue_is_closed(body: &str, number: u64) -> AppResult<bool> {
    let issue = gh_issue_not_a_pull_request(body, number)?;
    match issue.state.as_deref() {
        Some("open") => Ok(false),
        Some("closed") => Ok(true),
        other => Err(gh_unreadable(
            "the issue",
            format!("unexpected issue state: {other:?}"),
        )),
    }
}

/// Reads whether the issue is closed now, ahead of a close or reopen: gh exits 0
/// without writing when the issue is already in the asked-for state. An issue
/// converted to a pull request between this read and gh's write isn't caught.
async fn gh_issue_closed_now(repo_path: &str, slug: &str, number: u64) -> AppResult<bool> {
    let issue_path = format!("repos/{slug}/issues/{number}");
    let state = run_gh(Some(repo_path), &["api", &issue_path], GH_TIMEOUT).await?;
    gh_issue_is_closed(&state.stdout_lossy(), number)
}

/// Refuses a pull request's number ahead of an issue write that addresses by number
/// (comment, edit, assignees, milestone, labels): GitHub serves those for a pull
/// request too. The same read-to-write gap as `gh_issue_closed_now` applies.
pub async fn gh_refuse_pull_request(repo_path: String, number: u64) -> AppResult<()> {
    let slug = crate::github::gh_lens_slug(&repo_path, None).await?;
    let issue_path = format!("repos/{slug}/issues/{number}");
    let out = run_gh(Some(&repo_path), &["api", &issue_path], GH_TIMEOUT).await?;
    gh_issue_not_a_pull_request(&out.stdout_lossy(), number).map(|_| ())
}

/// gh's stderr notices when `issue close` / `issue reopen` met an issue already in
/// that state; it exits 0 without writing (pkg/cmd/issue/{close,reopen}, gh v2.103.3).
const GH_ALREADY_CLOSED: &str = " is already closed";
const GH_ALREADY_OPEN: &str = " is already open";

/// gh's telemetry "log" mode ends stderr with this header and its payload, after the
/// command's own output (internal/telemetry/telemetry.go, gh v2.103.3): the line
/// `Telemetry payload: none`, or the header alone followed by an indented JSON
/// payload. The runner disables colour, so the header is the whole line.
const GH_TELEMETRY_LOG_HEADER: &str = "Telemetry payload:";

/// Whether gh's outcome line is `notice`'s: the last non-empty stderr line once a
/// trailing telemetry block is set aside. Titles can carry newlines (GitHub keeps
/// them), so the block is recognised only in its exact shapes: gh's outcome line
/// always ends with the notice or with the title's closing `)`, which neither shape
/// can end with, so no title can forge a block or make a success read as a no-op.
fn gh_reported_noop(stderr: &str, notice: &str) -> bool {
    let lines: Vec<&str> = stderr.lines().map(str::trim_end).collect();
    let mut end = lines.len();
    while end > 0 && lines[end - 1].is_empty() {
        end -= 1;
    }
    if end > 0 && lines[end - 1] == format!("{GH_TELEMETRY_LOG_HEADER} none") {
        end -= 1;
    } else if let Some(header) = lines[..end]
        .iter()
        .rposition(|line| *line == GH_TELEMETRY_LOG_HEADER)
    {
        let payload = lines[header + 1..end].join("\n");
        if serde_json::from_str::<serde_json::Value>(&payload).is_ok() {
            end = header;
        }
    }
    lines[..end]
        .iter()
        .rfind(|line| !line.is_empty())
        .is_some_and(|line| line.ends_with(notice))
}

/// Closes an issue with `reason`, translated to gh's spelling. The state is read
/// first; gh's own no-op notice also catches a close that lands before gh's fetch,
/// narrowing the race to gh's fetch-to-write gap.
pub async fn gh_issue_close(
    repo_path: String,
    number: u64,
    reason: crate::forge::CloseReason,
    lens: Option<String>,
) -> AppResult<crate::forge::IssueCloseOutcome> {
    use crate::forge::IssueCloseOutcome;
    let n = number.to_string();
    let gh_reason = gh_close_reason(reason);
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    if gh_issue_closed_now(&repo_path, &slug, number).await? {
        return Ok(IssueCloseOutcome::AlreadyClosed);
    }
    let result = run_gh(
        Some(&repo_path),
        &issue_close_args(&n, &slug, gh_reason),
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    let out = result?;
    if gh_reported_noop(&out.stderr, GH_ALREADY_CLOSED) {
        return Ok(IssueCloseOutcome::AlreadyClosed);
    }
    Ok(IssueCloseOutcome::Closed(Some(reason)))
}

/// Reopens a closed issue. Like the close, it reads the state first and also
/// honours gh's own no-op notice.
pub async fn gh_issue_reopen(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::forge::IssueReopenOutcome> {
    use crate::forge::IssueReopenOutcome;
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    if !gh_issue_closed_now(&repo_path, &slug, number).await? {
        return Ok(IssueReopenOutcome::AlreadyOpen);
    }
    let result = run_gh(
        Some(&repo_path),
        &["issue", "reopen", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    let out = result?;
    if gh_reported_noop(&out.stderr, GH_ALREADY_OPEN) {
        return Ok(IssueReopenOutcome::AlreadyOpen);
    }
    Ok(IssueReopenOutcome::Reopened)
}

// An edit without images goes through the REST API: `gh issue edit` on older gh
// selects the sunset Projects-classic field (same bug as `gh pr edit`). The image
// route, `gh issue edit --attach` (`gh_issue_edit_attached`), runs only behind the
// gh >= 2.99.0 attach gate (`GH_ATTACH_FLOOR`).

/// Updates an issue's title and body via the REST API.
pub async fn gh_issue_edit(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
) -> AppResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/issues/{number}");
    let payload = serde_json::json!({ "title": title, "body": body }).to_string();
    let run =
        crate::github::pr::run_gh_api_write_json(&repo_path, "PATCH", &endpoint, &payload).await;
    let landed = crate::forge::LandedWrite::Saved("issue");
    run.map_err(|e| crate::forge::timed_out_write(e, "GitHub", landed))?;
    Ok(())
}

/// `gh issue edit` argv for an edit carrying images, without the body (the choke point
/// pipes it). The title is sent trimmed, as the REST route sends it.
fn issue_edit_attach_args<'a>(
    n: &'a str,
    slug: &'a str,
    title: &'a str,
    names: &'a [String],
) -> Vec<&'a str> {
    let mut args = vec!["issue", "edit", n, "--repo", slug, "--title", title.trim()];
    args.extend(crate::github::pr::attach_tail(names));
    args
}

/// Updates an issue's title and body with `gh issue edit --attach`, run in the staging
/// folder. gh drops the typed body when the first upload fails while still saving the
/// title, so the outcome comes from `settle_attached_edit`.
pub async fn gh_issue_edit_attached(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
    staged: crate::attachments::StagedRefs,
) -> AppResult<crate::attachments::EditOutcome> {
    use crate::github::pr::{run_gh_maybe_attached, settle_attached_edit, AttachedWrite, Readback};
    if title.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let n = number.to_string();
    let args = issue_edit_attach_args(&n, &slug, &title, &staged.names);
    let write = AttachedWrite::IssueEdit;
    let out = run_gh_maybe_attached(&repo_path, &slug, &args, &body, Some(&staged), write).await?;
    settle_attached_edit(&repo_path, &slug, out, &staged, Readback::Issue(number)).await
}

/// Pins an issue (GitHub allows at most 3 pinned issues; gh surfaces the error).
#[tauri::command]
pub async fn gh_issue_pin(repo_path: String, number: u64, lens: Option<String>) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    run_gh(
        Some(&repo_path),
        &["issue", "pin", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

#[tauri::command]
pub async fn gh_issue_unpin(repo_path: String, number: u64, lens: Option<String>) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    run_gh(
        Some(&repo_path),
        &["issue", "unpin", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Locks an issue's conversation. `reason`, if given, is one of GitHub's four:
/// off_topic, resolved, spam, too_heated.
pub async fn gh_issue_lock(
    repo_path: String,
    number: u64,
    reason: Option<String>,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let mut args = vec!["issue", "lock", &n, "--repo", &slug];
    if let Some(r) = reason.as_deref() {
        if !matches!(r, "off_topic" | "resolved" | "spam" | "too_heated") {
            return Err(AppError::InvalidArgument(format!(
                "unknown lock reason: {r}"
            )));
        }
        args.push("--reason");
        args.push(r);
    }
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

pub async fn gh_issue_unlock(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    run_gh(
        Some(&repo_path),
        &["issue", "unlock", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Reactions for an issue's body + each comment, keyed by the comment id as the
/// thread carries it (a GraphQL node id here; the GitLab impl keys by note id). Kept
/// out of `gh_issue_view` so it loads in parallel — `viewerHasReacted` requires
/// GraphQL, which `gh issue view`'s CLI JSON doesn't expose.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueReactions {
    pub body: Vec<Reaction>,
    pub comments: std::collections::HashMap<String, Vec<Reaction>>,
}

const REACTIONS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ issue(number:$number){ reactionGroups{ content viewerHasReacted reactors{ totalCount } } comments(first:100){ nodes{ id reactionGroups{ content viewerHasReacted reactors{ totalCount } } } } } } }";

pub async fn gh_issue_reactions(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueReactions> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;

    // owner/name/number go in as typed variables (no string interpolation).
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={REACTIONS_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the reactions", format!("could not parse reactions: {e}")))?;
    let issue = value.pointer("/data/repository/issue");

    let body = map_reaction_groups(issue.and_then(|i| i.get("reactionGroups")));
    let mut comments = std::collections::HashMap::new();
    if let Some(nodes) = issue
        .and_then(|i| i.pointer("/comments/nodes"))
        .and_then(|n| n.as_array())
    {
        for node in nodes {
            if let Some(id) = node.get("id").and_then(serde_json::Value::as_str) {
                let reactions = map_reaction_groups(node.get("reactionGroups"));
                if !reactions.is_empty() {
                    comments.insert(id.to_string(), reactions);
                }
            }
        }
    }

    Ok(IssueReactions { body, comments })
}

fn validate_reaction_content(content: &str) -> AppResult<()> {
    if matches!(
        content,
        "THUMBS_UP" | "THUMBS_DOWN" | "LAUGH" | "HOORAY" | "CONFUSED" | "HEART" | "ROCKET" | "EYES"
    ) {
        Ok(())
    } else {
        Err(AppError::InvalidArgument(format!(
            "unknown reaction: {content}"
        )))
    }
}

/// Adds the viewer's reaction to any reactable subject (issue/PR body or
/// comment) by its GraphQL node id. Generic — reusable for PRs later.
pub async fn gh_add_reaction(
    repo_path: String,
    subject_id: String,
    content: String,
) -> AppResult<()> {
    validate_reaction_content(&content)?;
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!,$content:ReactionContent!){ addReaction(input:{subjectId:$id,content:$content}){ clientMutationId } }",
            "-f",
            &format!("id={subject_id}"),
            "-f",
            &format!("content={content}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

pub async fn gh_remove_reaction(
    repo_path: String,
    subject_id: String,
    content: String,
) -> AppResult<()> {
    validate_reaction_content(&content)?;
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!,$content:ReactionContent!){ removeReaction(input:{subjectId:$id,content:$content}){ clientMutationId } }",
            "-f",
            &format!("id={subject_id}"),
            "-f",
            &format!("content={content}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Transfers an issue to another repository. `destination` is the target
/// "OWNER/REPO" (or its URL). Returns the transferred issue's new URL.
pub async fn gh_issue_transfer(
    repo_path: String,
    number: u64,
    destination: String,
    lens: Option<String>,
) -> AppResult<String> {
    let destination = destination.trim();
    if destination.is_empty() || destination.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a destination repository is required".into(),
        ));
    }
    let n = number.to_string();
    // Resolve the lens slug so the SOURCE issue resolves against the chosen repo (the
    // `destination` arg is explicit and unaffected).
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let result = run_gh(
        Some(&repo_path),
        &["issue", "transfer", &n, destination, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    if let Some(destination_slug) = crate::github::repo_meta::transfer_destination(destination) {
        invalidate_repo_meta_after(&destination_slug, &result);
    }
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    let out = result?;
    // gh prints the transferred issue's URL on success.
    Ok(out.stdout_lossy().trim().to_string())
}

/// Permanently deletes an issue (requires admin/triage; gh confirms the error
/// when the user lacks permission). `--yes` skips gh's interactive prompt.
pub async fn gh_issue_delete(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let result = run_gh(
        Some(&repo_path),
        &["issue", "delete", &n, "--repo", &slug, "--yes"],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    result?;
    Ok(())
}

/// One issue in a parent/sub-issue relationship.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedIssue {
    /// GraphQL node id (used to remove the relationship).
    pub id: String,
    pub number: u64,
    pub title: String,
    /// "OPEN" or "CLOSED".
    pub state: String,
    pub url: String,
    /// `""` for an issue of the viewed repository (a guarantee, never an unknown),
    /// else the issue's own `owner/name`, to be treated as another repository's:
    /// the number alone addresses nothing.
    #[serde(
        rename(deserialize = "repository"),
        deserialize_with = "name_with_owner"
    )]
    pub repo: String,
}

/// Reads a node's `repository{ nameWithOwner }`, which the schema never leaves null.
fn name_with_owner<'de, D: serde::Deserializer<'de>>(repository: D) -> Result<String, D::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Repository {
        name_with_owner: String,
    }
    Repository::deserialize(repository).map(|r| r.name_with_owner)
}

/// The viewed repository's name as the same answer spells it. The remote's slug can't
/// stand in: a renamed repository still answers under its old one.
fn viewed_repo(answer: &serde_json::Value) -> Option<&str> {
    answer
        .pointer("/data/repository/nameWithOwner")
        .and_then(serde_json::Value::as_str)
}

/// `""` when `node` names the viewed repository, else `node`. An answer that doesn't
/// name the viewed repository proves no match, so the node keeps its own name.
fn repo_unless_viewed(viewed: Option<&str>, node: String) -> String {
    match viewed {
        Some(viewed) if viewed.eq_ignore_ascii_case(&node) => String::new(),
        _ => node,
    }
}

/// The items of the connection at `pointer`, empty when the issue has none. The schema's
/// list items are nullable, so a null one is skipped.
fn connection_nodes<T: serde::de::DeserializeOwned>(
    issue: Option<&serde_json::Value>,
    pointer: &str,
) -> Result<Vec<T>, serde_json::Error> {
    let nodes: Option<Vec<Option<T>>> = issue
        .and_then(|i| i.pointer(pointer))
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    Ok(nodes.unwrap_or_default().into_iter().flatten().collect())
}

/// [`connection_nodes`] for issues, each `repo` settled against the viewed repository.
fn related_issues(
    viewed: Option<&str>,
    issue: Option<&serde_json::Value>,
    pointer: &str,
) -> Result<Vec<RelatedIssue>, serde_json::Error> {
    let mut issues: Vec<RelatedIssue> = connection_nodes(issue, pointer)?;
    for item in &mut issues {
        item.repo = repo_unless_viewed(viewed, std::mem::take(&mut item.repo));
    }
    Ok(issues)
}

/// An issue's parent and its sub-issues, with the completion summary.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueRelations {
    pub parent: Option<RelatedIssue>,
    pub sub_issues: Vec<RelatedIssue>,
    pub completed: u64,
    pub total: u64,
}

const RELATIONS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ nameWithOwner issue(number:$number){ parent { id number title state url repository{ nameWithOwner } } subIssuesSummary { total completed } subIssues(first:100){ nodes { id number title state url repository{ nameWithOwner } } } } } }";

/// Reads an issue's parent + sub-issues (GraphQL — sub-issues aren't in the
/// `gh issue view` CLI JSON). Kept separate from `gh_issue_view` so it loads in
/// parallel and adds no latency to the conversation.
#[tauri::command]
pub async fn gh_issue_relations(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueRelations> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={RELATIONS_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the related issues",
            format!("could not parse relations: {e}"),
        )
    })?;
    parse_relations(&value)
}

/// The relations in a [`RELATIONS_QUERY`] answer.
fn parse_relations(answer: &serde_json::Value) -> AppResult<IssueRelations> {
    let viewed = viewed_repo(answer);
    let issue = answer.pointer("/data/repository/issue");

    // `parent` is nullable; only deserialize when present (see graphql nullable
    // rules) and propagate a real parse error instead of swallowing it.
    let mut parent = issue
        .and_then(|i| i.get("parent"))
        .filter(|p| !p.is_null())
        .cloned()
        .map(serde_json::from_value::<RelatedIssue>)
        .transpose()
        .map_err(|e| {
            gh_unreadable(
                "the parent issue",
                format!("could not parse parent issue: {e}"),
            )
        })?;
    if let Some(parent) = &mut parent {
        parent.repo = repo_unless_viewed(viewed, std::mem::take(&mut parent.repo));
    }
    let sub_issues = related_issues(viewed, issue, "/subIssues/nodes")
        .map_err(|e| gh_unreadable("the sub-issues", format!("could not parse sub-issues: {e}")))?;
    let total = issue
        .and_then(|i| i.pointer("/subIssuesSummary/total"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let completed = issue
        .and_then(|i| i.pointer("/subIssuesSummary/completed"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);

    Ok(IssueRelations {
        parent,
        sub_issues,
        completed,
        total,
    })
}

/// Adds issue `sub_number` (in this repo) as a sub-issue of `parent_id` (the
/// parent's node id). `replaceParent: true` reparents a child that already has a
/// parent rather than erroring.
#[tauri::command]
pub async fn gh_issue_add_sub_issue(
    repo_path: String,
    parent_id: String,
    sub_number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    // Resolve the child's node id (this also rejects PRs / missing numbers).
    // Resolve the lens slug so the child number resolves against the chosen repo.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let n = sub_number.to_string();
    let id_out = run_gh(
        Some(&repo_path),
        &[
            "issue", "view", &n, "--repo", &slug, "--json", "id", "-q", ".id",
        ],
        GH_TIMEOUT,
    )
    .await?;
    let sub_id = id_out.stdout_lossy().trim().to_string();
    if sub_id.is_empty() {
        return Err(AppError::Gh(format!("could not find issue #{sub_number}")));
    }
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($parent:ID!,$child:ID!){ addSubIssue(input:{issueId:$parent,subIssueId:$child,replaceParent:true}){ clientMutationId } }",
            "-f",
            &format!("parent={parent_id}"),
            "-f",
            &format!("child={sub_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Removes the sub-issue `sub_id` (node id, from the relations read) from its
/// parent `parent_id`.
#[tauri::command]
pub async fn gh_issue_remove_sub_issue(
    repo_path: String,
    parent_id: String,
    sub_id: String,
) -> AppResult<()> {
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($parent:ID!,$child:ID!){ removeSubIssue(input:{issueId:$parent,subIssueId:$child}){ clientMutationId } }",
            "-f",
            &format!("parent={parent_id}"),
            "-f",
            &format!("child={sub_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// An issue's dependencies: the issues blocking it, and the issues it blocks.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDependencies {
    pub blocked_by: Vec<RelatedIssue>,
    pub blocking: Vec<RelatedIssue>,
}

const DEPENDENCIES_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ nameWithOwner issue(number:$number){ blockedBy(first:50){ nodes{ id number title state url repository{ nameWithOwner } } } blocking(first:50){ nodes{ id number title state url repository{ nameWithOwner } } } } } }";

/// Reads an issue's blocked-by / blocking dependencies (GraphQL — not in the
/// `gh issue view` CLI JSON). Loads in parallel with the conversation.
#[tauri::command]
pub async fn gh_issue_dependencies(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueDependencies> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={DEPENDENCIES_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the issue's dependencies",
            format!("could not parse dependencies: {e}"),
        )
    })?;
    parse_dependencies(&value)
}

/// The dependencies in a [`DEPENDENCIES_QUERY`] answer.
fn parse_dependencies(answer: &serde_json::Value) -> AppResult<IssueDependencies> {
    let viewed = viewed_repo(answer);
    let issue = answer.pointer("/data/repository/issue");
    let parse = |key: &str| {
        related_issues(viewed, issue, &format!("/{key}/nodes")).map_err(|e| {
            gh_unreadable(
                "the issue's dependencies",
                format!("could not parse {key}: {e}"),
            )
        })
    };
    Ok(IssueDependencies {
        blocked_by: parse("blockedBy")?,
        blocking: parse("blocking")?,
    })
}

/// The value a dependency flag takes for issue `target`: its number, which gh reads in
/// the `--repo` repository, or `target_url`, which gh reads in the URL's own. gh splits
/// the value on commas, which nothing accepted here can hold (host charset, slug, number).
fn dependency_ref(target: u64, target_url: Option<&str>) -> AppResult<String> {
    let Some(raw) = target_url else {
        return Ok(target.to_string());
    };
    tauri::Url::parse(raw)
        .ok()
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.host_str().is_some_and(|host| {
                    host.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                })
                && url
                    .path()
                    .strip_prefix('/')
                    .and_then(|path| path.strip_suffix(&format!("/issues/{target}")))
                    .is_some_and(crate::github::valid_github_slug)
        })
        // The parsed spelling, since gh must read the same path that was checked.
        .map(String::from)
        .ok_or_else(|| {
            AppError::InvalidArgument(format!("not the web address of issue #{target}: {raw}"))
        })
}

/// Adds or removes a blocked-by / blocking dependency on an issue. `relation` is
/// "blocked_by" or "blocking". `target_url` is set only when `target` is an issue of
/// another repository, which its number alone can't address.
#[tauri::command]
pub async fn gh_issue_set_dependency(
    repo_path: String,
    number: u64,
    relation: String,
    target: u64,
    target_url: Option<String>,
    add: bool,
    lens: Option<String>,
) -> AppResult<()> {
    let flag = match (relation.as_str(), add) {
        ("blocked_by", true) => "--add-blocked-by",
        ("blocked_by", false) => "--remove-blocked-by",
        ("blocking", true) => "--add-blocking",
        ("blocking", false) => "--remove-blocking",
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown relation: {relation}"
            )));
        }
    };
    let n = number.to_string();
    let t = dependency_ref(target, target_url.as_deref())?;
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    run_gh(
        Some(&repo_path),
        &["issue", "edit", &n, "--repo", &slug, flag, &t],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// A pull request linked to an issue (it closes / references it).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedPr {
    pub number: u64,
    pub title: String,
    /// "OPEN", "CLOSED", or "MERGED".
    pub state: String,
    pub url: String,
    /// Same contract as [`RelatedIssue::repo`].
    #[serde(
        rename(deserialize = "repository"),
        deserialize_with = "name_with_owner"
    )]
    pub repo: String,
}

/// A branch linked to an issue.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedBranch {
    pub name: String,
    /// Same contract as [`RelatedIssue::repo`].
    #[serde(
        rename(deserialize = "repository"),
        deserialize_with = "name_with_owner"
    )]
    pub repo: String,
}

const ISSUE_TIMELINE_QUERY: &str = r#"query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ issue(number:$number){ timelineItems(last:100, itemTypes:[LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT, CONNECTED_EVENT, DISCONNECTED_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, CLOSED_EVENT, REOPENED_EVENT, RENAMED_TITLE_EVENT, PINNED_EVENT, UNPINNED_EVENT, LOCKED_EVENT, UNLOCKED_EVENT, MARKED_AS_DUPLICATE_EVENT, TRANSFERRED_EVENT]){ nodes{ __typename ... on LabeledEvent{ actor{login avatarUrl(size: 48) __typename} createdAt label{name color} } ... on UnlabeledEvent{ actor{login avatarUrl(size: 48) __typename} createdAt label{name color} } ... on AssignedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt assignee{ __typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Organization{login} } } ... on UnassignedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt assignee{ __typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Organization{login} } } ... on CrossReferencedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt willCloseTarget source{ __typename ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}} } } ... on ConnectedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt source{ __typename ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}} } subject{ __typename ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}} } } ... on DisconnectedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt source{ __typename ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}} } subject{ __typename ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}} } } ... on MilestonedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt milestoneTitle } ... on DemilestonedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt milestoneTitle } ... on ClosedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt stateReason } ... on ReopenedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on RenamedTitleEvent{ actor{login avatarUrl(size: 48) __typename} createdAt previousTitle currentTitle } ... on PinnedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on UnpinnedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on LockedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt lockReason } ... on UnlockedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on MarkedAsDuplicateEvent{ actor{login avatarUrl(size: 48) __typename} createdAt canonical{ __typename ... on Issue{number url repository{nameWithOwner}} ... on PullRequest{number url repository{nameWithOwner}} } } ... on TransferredEvent{ actor{login avatarUrl(size: 48) __typename} createdAt fromRepository{nameWithOwner} } } } } } }"#;

/// The issue's activity timeline — label/assignee/milestone changes, cross-references
/// and links, state changes — for the conversation view; GitHub's arm of
/// `forge_issue_timeline`. Nodes arrive oldest→newest and that order is preserved.
/// One `last:100` window with no pagination, like the PR read: a very busy issue
/// truncates its oldest events.
///
/// Every fragment's selection set is dictated by `map_timeline_node`'s documented
/// contract — a missing `repository{nameWithOwner}` arrives as an empty string
/// rather than an error.
pub async fn gh_issue_timeline(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<Vec<crate::forge::model::ForgeTimelineEventOut>> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={ISSUE_TIMELINE_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the issue timeline",
            format!("could not parse issue timeline: {e}"),
        )
    })?;
    let nodes = value
        .pointer("/data/repository/issue/timelineItems/nodes")
        .and_then(serde_json::Value::as_array);
    Ok(nodes
        .map(|ns| {
            ns.iter()
                .filter_map(crate::github::pr::map_timeline_node)
                .collect()
        })
        .unwrap_or_default())
}

/// An issue's "Development" links: the PRs that close it + branches linked to it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDevelopment {
    pub prs: Vec<LinkedPr>,
    pub branches: Vec<LinkedBranch>,
}

const DEVELOPMENT_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ nameWithOwner issue(number:$number){ closedByPullRequestsReferences(first:20,includeClosedPrs:true){ nodes{ number title url state repository{ nameWithOwner } } } linkedBranches(first:20){ nodes{ ref{ name repository{ nameWithOwner } } } } } } }";

/// Reads an issue's linked/closing PRs + linked branches (GitHub's "Development"
/// section). GraphQL-only; loads in parallel with the conversation.
#[tauri::command]
pub async fn gh_issue_development(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueDevelopment> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={DEVELOPMENT_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the issue's linked branches and pull requests",
            format!("could not parse development: {e}"),
        )
    })?;
    parse_development(&value)
}

/// The links in a [`DEVELOPMENT_QUERY`] answer.
fn parse_development(answer: &serde_json::Value) -> AppResult<IssueDevelopment> {
    let viewed = viewed_repo(answer);
    let issue = answer.pointer("/data/repository/issue");
    let mut prs = connection_nodes::<LinkedPr>(issue, "/closedByPullRequestsReferences/nodes")
        .map_err(|e| {
            gh_unreadable(
                "the linked pull requests",
                format!("could not parse linked PRs: {e}"),
            )
        })?;
    for pr in &mut prs {
        pr.repo = repo_unless_viewed(viewed, std::mem::take(&mut pr.repo));
    }

    #[derive(Deserialize)]
    struct Link {
        /// Null when the link has no branch to show, which is skipped.
        r#ref: Option<LinkedBranch>,
    }
    let mut branches: Vec<LinkedBranch> = connection_nodes::<Link>(issue, "/linkedBranches/nodes")
        .map_err(|e| {
            gh_unreadable(
                "the linked branches",
                format!("could not parse linked branches: {e}"),
            )
        })?
        .into_iter()
        .filter_map(|link| link.r#ref)
        .collect();
    for branch in &mut branches {
        branch.repo = repo_unless_viewed(viewed, std::mem::take(&mut branch.repo));
    }
    Ok(IssueDevelopment { prs, branches })
}

/// Creates a new branch off the default branch's HEAD, linked to the issue
/// (GitHub's "Create a branch" in the Development section). The branch is made
/// on the remote; the user can then fetch + check it out.
#[tauri::command]
pub async fn gh_issue_create_linked_branch(
    repo_path: String,
    issue_id: String,
    name: String,
    lens: Option<String>,
) -> AppResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidArgument(
            "a branch name is required".into(),
        ));
    }
    let (owner, repo_name) = repo_owner_name(&repo_path, lens.as_deref()).await?;

    // The new branch points at the default branch's current HEAD.
    let oid_query = "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ defaultBranchRef{ target{ oid } } } }";
    let oid_out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={repo_name}"),
            "-f",
            &format!("query={oid_query}"),
        ],
        GH_TIMEOUT,
    )
    .await?;
    let oid_val: serde_json::Value =
        serde_json::from_str(&oid_out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the default branch",
                format!("could not read the default branch: {e}"),
            )
        })?;
    let oid = oid_val
        .pointer("/data/repository/defaultBranchRef/target/oid")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::Gh("could not determine the default branch commit".into()))?;

    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!,$oid:GitObjectID!,$name:String!){ createLinkedBranch(input:{issueId:$id,oid:$oid,name:$name}){ linkedBranch{ id } } }",
            "-f",
            &format!("id={issue_id}"),
            "-f",
            &format!("oid={oid}"),
            "-f",
            &format!("name={name}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Strips a leading YAML frontmatter block (`---\n…\n---`) from a template body.
fn strip_frontmatter(text: &str) -> String {
    let trimmed = text.trim_start_matches(['\u{feff}', '\n', '\r', ' ']);
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            return rest[end + 4..].trim_start().to_string();
        }
    }
    text.to_string()
}

/// Reads the repository's issue templates so the AI issue drafter can follow the
/// project's expected structure: the `.github/ISSUE_TEMPLATE/` directory first
/// (each markdown template, frontmatter stripped), else the legacy single-file
/// locations. Best-effort — returns an empty list when the repo has none.
#[tauri::command]
pub fn read_issue_templates(repo_path: String) -> AppResult<Vec<String>> {
    let root = Path::new(&repo_path);
    let mut out: Vec<String> = Vec::new();

    let dir = root.join(".github").join("ISSUE_TEMPLATE");
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut paths: Vec<_> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                matches!(
                    p.extension().and_then(|x| x.to_str()),
                    Some("md") | Some("markdown")
                )
            })
            .collect();
        paths.sort();
        for path in paths {
            if let Ok(text) = fs::read_to_string(&path) {
                let body = strip_frontmatter(&text);
                if !body.trim().is_empty() {
                    out.push(body);
                }
            }
        }
    }

    // Fall back to the legacy single-file templates only if the dir had none.
    if out.is_empty() {
        for rel in [
            ".github/ISSUE_TEMPLATE.md",
            ".github/issue_template.md",
            "ISSUE_TEMPLATE.md",
            "docs/ISSUE_TEMPLATE.md",
        ] {
            if let Ok(text) = fs::read_to_string(root.join(rel)) {
                let body = strip_frontmatter(&text);
                if !body.trim().is_empty() {
                    out.push(body);
                    break;
                }
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{
        dependency_ref, empty_filtered_issues, is_issues_disabled, issue_set_type_args,
        map_gh_too_old, parse_dependencies, parse_development, parse_relations, DEPENDENCIES_QUERY,
        DEVELOPMENT_QUERY, ISSUE_TIMELINE_QUERY, RELATIONS_QUERY,
    };
    use crate::error::AppError;
    use crate::forge::CloseReason;
    use crate::github::test_support::{gh_output, HELD_REST_STDERR};
    use crate::source_scan::{respell_first_callee, spliced, tokens, Kind, Node, Nodes, Scan};

    #[test]
    fn issue_close_args_spell_not_planned_the_way_gh_accepts() {
        let reason = super::gh_close_reason(CloseReason::parse("not_planned").unwrap());
        let args = super::issue_close_args("7", "o/r", reason);
        assert_eq!(
            args,
            [
                "issue",
                "close",
                "7",
                "--repo",
                "o/r",
                "--reason",
                "not planned"
            ]
        );
    }

    #[test]
    fn issue_close_reason_defaults_to_completed() {
        for input in ["", "completed"] {
            let reason = super::gh_close_reason(CloseReason::parse(input).unwrap());
            let args = super::issue_close_args("7", "o/r", reason);
            assert_eq!(args[5..], ["--reason", "completed"], "{input:?}");
        }
    }

    #[test]
    fn issue_close_state_read_refuses_pull_requests_and_guesses() {
        assert!(!super::gh_issue_is_closed(r#"{"state":"open"}"#, 7).unwrap());
        assert!(!super::gh_issue_is_closed(r#"{"state":"open","pull_request":null}"#, 7).unwrap());
        assert!(
            super::gh_issue_is_closed(r#"{"state":"closed","state_reason":"not_planned"}"#, 7)
                .unwrap()
        );
        for pr in [
            r#"{"state":"open","pull_request":{"url":"u"}}"#,
            r#"{"state":"closed","pull_request":{}}"#,
        ] {
            let refused = super::gh_issue_is_closed(pr, 7);
            assert!(
                matches!(&refused, Err(AppError::InvalidArgument(m))
                    if m == "#7 is a pull request, not an issue"),
                "{pr}: {refused:?}"
            );
        }
        for unreadable in ["{}", r#"{"state":"OPEN"}"#, r#"{"state":null}"#, "not json"] {
            let refused = super::gh_issue_is_closed(unreadable, 7);
            assert!(
                matches!(&refused, Err(AppError::Gh(_))),
                "{unreadable}: {refused:?}"
            );
        }
    }

    #[test]
    fn gh_noop_notice_matches_only_at_the_end_of_a_line() {
        use super::{gh_reported_noop, GH_ALREADY_CLOSED, GH_ALREADY_OPEN};
        // gh's success lines end with the title in parentheses, whatever it says.
        let closed = "✓ Closed issue o/r#7 (Socket is already closed)\n";
        let reopened = "✓ Reopened issue o/r#7 (Docs say it is already open)\n";
        assert!(!gh_reported_noop(closed, GH_ALREADY_CLOSED));
        assert!(!gh_reported_noop(reopened, GH_ALREADY_OPEN));
        let closed_noop = "! Issue o/r#7 (Socket is already closed) is already closed\n";
        assert!(gh_reported_noop(closed_noop, GH_ALREADY_CLOSED));
        assert!(gh_reported_noop(
            "! Issue o/r#7 (t) is already closed\r\n",
            GH_ALREADY_CLOSED
        ));
        assert!(gh_reported_noop(
            "! Issue o/r#7 (t) is already open\n",
            GH_ALREADY_OPEN
        ));
        assert!(!gh_reported_noop(
            "! Issue o/r#7 (t) is already open\n",
            GH_ALREADY_CLOSED
        ));
        assert!(!gh_reported_noop("", GH_ALREADY_CLOSED));
        // Only the last line counts, so a title with a newline can't forge a notice.
        let split_title = "✓ Closed issue o/r#7 (a is already closed\nb)\n";
        assert!(!gh_reported_noop(split_title, GH_ALREADY_CLOSED));
        let split_noop = "! Issue o/r#7 (a is already closed\nb) is already closed\n\n";
        assert!(gh_reported_noop(split_noop, GH_ALREADY_CLOSED));
        // gh's telemetry "log" mode appends its block after the outcome line.
        let logged = "\nTelemetry payload:\n{\n  \"events\": []\n}\n";
        assert!(gh_reported_noop(
            &format!("! Issue o/r#7 (t) is already open{logged}"),
            GH_ALREADY_OPEN
        ));
        assert!(gh_reported_noop(
            "! Issue o/r#7 (t) is already closed\nTelemetry payload: none\n",
            GH_ALREADY_CLOSED
        ));
        assert!(!gh_reported_noop(
            &format!("✓ Closed issue o/r#7 (t){logged}"),
            GH_ALREADY_CLOSED
        ));
        // GitHub keeps newlines in titles (probed live), so a title can carry a line
        // that looks like the telemetry header; only the exact trailing block counts.
        for title in [
            "a is already closed\nTelemetry payload: x",
            "a is already closed\nTelemetry payload: none",
            "a is already closed\nTelemetry payload:\n{}",
        ] {
            let closed = format!("✓ Closed issue o/r#7 ({title})\n");
            assert!(!gh_reported_noop(&closed, GH_ALREADY_CLOSED), "{title:?}");
            let closed_logged = format!("✓ Closed issue o/r#7 ({title}){logged}");
            assert!(
                !gh_reported_noop(&closed_logged, GH_ALREADY_CLOSED),
                "{title:?}"
            );
            let noop_logged = format!("! Issue o/r#7 ({title}) is already closed{logged}");
            assert!(
                gh_reported_noop(&noop_logged, GH_ALREADY_CLOSED),
                "{title:?}"
            );
        }
    }

    #[test]
    fn issue_writes_refuse_a_pull_requests_number_whatever_its_state() {
        for body in [r#"{"state":"open"}"#, r#"{"state":"weird"}"#, "{}"] {
            assert!(
                super::gh_issue_not_a_pull_request(body, 7).is_ok(),
                "{body}"
            );
        }
        let refused = super::gh_issue_not_a_pull_request(r#"{"pull_request":{}}"#, 7).err();
        assert!(
            matches!(&refused, Some(AppError::InvalidArgument(m))
                if m == "#7 is a pull request, not an issue"),
            "{refused:?}"
        );
        assert!(matches!(
            super::gh_issue_not_a_pull_request("not json", 7),
            Err(AppError::Gh(_))
        ));
    }

    /// `text` with `/* */` blocks dropped, nesting the way Rust's do; an unclosed
    /// block drops the rest. Pinned bodies hold no `/*` inside a string literal.
    pub(crate) fn strip_block_comments(text: &str) -> String {
        let (mut out, mut depth, mut rest) = (String::new(), 0usize, text);
        while !rest.is_empty() {
            if rest.starts_with("/*") {
                depth += 1;
                rest = &rest[2..];
            } else if depth > 0 && rest.starts_with("*/") {
                depth -= 1;
                rest = &rest[2..];
                if depth == 0 {
                    out.push(' ');
                }
            } else {
                let ch = rest.chars().next().unwrap();
                if depth == 0 {
                    out.push(ch);
                }
                rest = &rest[ch.len_utf8()..];
            }
        }
        out
    }

    /// `name`'s body in `src`, with whole-line `//` comments and (nested) `/* */`
    /// blocks dropped and whitespace collapsed, so a pin matches code text only.
    #[track_caller]
    pub(crate) fn flat_body(src: &str, name: &str) -> String {
        let body = crate::github::repo_meta::tests::wiring_body(src, name);
        let body = strip_block_comments(&body);
        body.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn block_comments_strip_with_rust_nesting() {
        assert_eq!(strip_block_comments("a /* b */ c"), "a   c");
        assert_eq!(strip_block_comments("a /* b /* c */ d */ e"), "a   e");
        assert_eq!(strip_block_comments("a /* b"), "a ");
        assert_eq!(strip_block_comments("é */ f"), "é */ f");
    }

    /// Whether every part occurs in `flat`, in this order.
    pub(crate) fn in_order(flat: &str, parts: &[&str]) -> bool {
        let found: Vec<_> = parts.iter().map(|part| flat.find(part)).collect();
        found.iter().all(Option::is_some) && found.windows(2).all(|w| w[0] < w[1])
    }

    /// Each mutant (one replacement after `anchor`) must fail `pinned` on its own clause.
    pub(crate) fn assert_mutants_fail(
        src: &str,
        anchor: &str,
        mutants: &[(&str, &str, &str)],
        pinned: impl Fn(&str) -> Result<(), String>,
    ) {
        assert_eq!(pinned(src), Ok(()), "the pin must hold on the real source");
        let at = src.find(anchor).unwrap();
        for (from, to, clause) in mutants {
            let mutant = format!("{}{}", &src[..at], src[at..].replacen(from, to, 1));
            assert_ne!(mutant, src, "{from}");
            assert_eq!(
                pinned(&mutant),
                Err(clause.to_string()),
                "mutant: {from} -> {to}"
            );
        }
    }

    fn issue_rs_source() -> String {
        let src = include_str!("issue.rs").replace("\r\n", "\n");
        src.split("\npub(crate) mod tests {")
            .next()
            .unwrap()
            .to_string()
    }

    /// The `let` statements that read as `stmt` whole, so an annotation, a `mut` or a
    /// let-else is not one.
    fn locals<'s>(scan: &'s Scan, stmt: &str) -> Nodes<'s> {
        scan.nodes().kind(Kind::Local).filter(|l| l.is(stmt))
    }

    /// The `if` expressions that read as `code`.
    fn ifs<'s>(scan: &'s Scan, code: &str) -> Nodes<'s> {
        scan.nodes().kind(Kind::If).filter(|i| i.is(code))
    }

    /// The calls and method calls in reach of `name` (any name ending with it) whose
    /// arguments read as `args`.
    fn reach_with<'s>(scan: &'s Scan, name: &str, args: &[&str]) -> Nodes<'s> {
        scan.reach(name).filter(|c| c.args_are(args))
    }

    /// The `result` bindings: `let` statements and `if let` / `while let` conditions.
    fn result_bindings<'s>(scan: &'s Scan) -> Nodes<'s> {
        scan.nodes().filter(|l| {
            matches!(l.kind(), Kind::Local | Kind::Let) && l.pat() == Some(tokens("result"))
        })
    }

    /// `calls` narrowed to the ones that start a `result` binding's initializer.
    fn open_result<'s>(scan: &'s Scan, calls: Nodes<'s>) -> Nodes<'s> {
        let results = result_bindings(scan);
        calls.filter(|c| {
            results
                .iter()
                .any(|l| l.expr().is_some_and(|e| e.at().start == c.at().start))
        })
    }

    /// The first write opener is the bare `run_gh(..)` call starting a `let result`.
    fn opener_is_run_gh(scan: &Scan, openers: &Nodes) -> Result<(), String> {
        let Some(c) = openers.first() else {
            return Ok(());
        };
        if c.kind() != Kind::Call {
            return Err(format!("{}: the write opener is not a call", scan.label()));
        }
        if c.path() != "run_gh" {
            return Err(format!(
                "{}: the write opener is not `run_gh`",
                scan.label()
            ));
        }
        // An annotated binding is no `let result =`.
        let local = result_bindings(scan).iter().any(|l| {
            l.kind() == Kind::Local
                && l.text().starts_with(&tokens("let result ="))
                && l.expr().is_some_and(|e| e.at().start == c.at().start)
        });
        if !local {
            return Err(format!(
                "{}: the write opener does not start a `let result`",
                scan.label()
            ));
        }
        Ok(())
    }

    /// The fn's last statement is a `;`-less tail that reads as `code`.
    fn tail_is(scan: &Scan, code: &str) -> bool {
        scan.stmts()
            .last()
            .is_some_and(|s| !s.has_semi() && s.expr().is_some_and(|e| e.is(code)))
    }

    /// `gh_issue_closed_now` and `gh_refuse_pull_request` read the requested issue's own
    /// path through the uncached runner and answer with its classifier.
    fn state_reads_fault(src: &str) -> Result<(), String> {
        let path = "let issue_path = format!(\"repos/{slug}/issues/{number}\");";
        let api = "&[\"api\", &issue_path]";
        let read = Scan::of_fn("issue.rs", src, "gh_issue_closed_now");
        let run = reach_with(&read, "run_gh", &["Some(repo_path)", api, "GH_TIMEOUT"]);
        if !read.ordered(&[&locals(&read, path), &run]) {
            return Err(format!("{}: `issue_path`, then `run_gh`", read.label()));
        }
        if !tail_is(&read, "gh_issue_is_closed(&state.stdout_lossy(), number)") {
            return Err(format!("{}: the tail classifies the state", read.label()));
        }
        let refuse = Scan::of_fn("issue.rs", src, "gh_refuse_pull_request");
        let slug = "let slug = crate::github::gh_lens_slug(&repo_path, None).await?;";
        let run = reach_with(&refuse, "run_gh", &["Some(&repo_path)", api, "GH_TIMEOUT"]);
        let steps = [&locals(&refuse, slug), &locals(&refuse, path), &run];
        if !refuse.ordered(&steps) {
            return Err(format!(
                "{}: `slug`, `issue_path`, then `run_gh`",
                refuse.label()
            ));
        }
        let tail = "gh_issue_not_a_pull_request(&out.stdout_lossy(), number).map(|_| ())";
        if !tail_is(&refuse, tail) {
            return Err(format!(
                "{}: the tail refuses a pull request",
                refuse.label()
            ));
        }
        Ok(())
    }

    /// A state write: exactly two early returns, and `steps` (each labelled selection's first node)
    /// in this order.
    /// The count reads `return` expressions, a `return` read by token shape included; an
    /// identifier ending in `return` is out of its reach (neither fn holds one).
    /// The closing `Ok(..)` step reads calls, so a pattern spelling `Ok(..)` is out of its reach
    /// (neither fn holds one).
    fn write_steps(scan: &Scan, steps: &[(&str, &Nodes)]) -> Result<(), String> {
        let returns = scan.nodes().kind(Kind::Return).len();
        if returns != 2 {
            return Err(format!(
                "{}: expected two `return`s, found {returns}",
                scan.label()
            ));
        }
        let mut prev: Option<(&str, usize)> = None;
        for (step, nodes) in steps {
            let Some(first) = nodes.first() else {
                return Err(format!("{}: no {step}", scan.label()));
            };
            if let Some((before, at)) = prev {
                if first.at().start <= at {
                    return Err(format!("{}: {step} is not after {before}", scan.label()));
                }
            }
            prev = Some((step, first.at().start));
        }
        Ok(())
    }

    /// The close reads the state, guards on it, writes, honours gh's no-op notice and
    /// reports the reason it sent.
    fn close_fault(src: &str) -> Result<(), String> {
        let scan = Scan::of_fn("issue.rs", src, "gh_issue_close");
        let slug = "let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;";
        let run = [
            "Some(&repo_path)",
            "&issue_close_args(&n, &slug, gh_reason)",
            "GH_NETWORK_TIMEOUT",
        ];
        let opener = open_result(&scan, reach_with(&scan, "run_gh", &run));
        let steps = [
            ("`let n`", &locals(&scan, "let n = number.to_string();")),
            (
                "`let gh_reason`",
                &locals(&scan, "let gh_reason = gh_close_reason(reason);"),
            ),
            ("`let slug`", &locals(&scan, slug)),
            (
                "state guard",
                &ifs(
                    &scan,
                    "if gh_issue_closed_now(&repo_path, &slug, number).await? { \
                     return Ok(IssueCloseOutcome::AlreadyClosed); }",
                ),
            ),
            ("`let result = run_gh(..)`", &opener),
            (
                "no-op guard",
                &ifs(
                    &scan,
                    "if gh_reported_noop(&out.stderr, GH_ALREADY_CLOSED) { \
                     return Ok(IssueCloseOutcome::AlreadyClosed); }",
                ),
            ),
            (
                "`Ok(Closed(Some(reason)))`",
                &reach_with(&scan, "Ok", &["IssueCloseOutcome::Closed(Some(reason))"]),
            ),
        ];
        write_steps(&scan, &steps)?;
        opener_is_run_gh(&scan, &opener)
    }

    /// The reopen reads the state, guards on it, writes and honours gh's no-op notice.
    fn reopen_fault(src: &str) -> Result<(), String> {
        let scan = Scan::of_fn("issue.rs", src, "gh_issue_reopen");
        let slug = "let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;";
        let run = [
            "Some(&repo_path)",
            "&[\"issue\", \"reopen\", &n, \"--repo\", &slug]",
            "GH_NETWORK_TIMEOUT",
        ];
        let opener = open_result(&scan, reach_with(&scan, "run_gh", &run));
        let steps = [
            ("`let n`", &locals(&scan, "let n = number.to_string();")),
            ("`let slug`", &locals(&scan, slug)),
            (
                "state guard",
                &ifs(
                    &scan,
                    "if !gh_issue_closed_now(&repo_path, &slug, number).await? { \
                     return Ok(IssueReopenOutcome::AlreadyOpen); }",
                ),
            ),
            ("`let result = run_gh(..)`", &opener),
            (
                "no-op guard",
                &ifs(
                    &scan,
                    "if gh_reported_noop(&out.stderr, GH_ALREADY_OPEN) { \
                     return Ok(IssueReopenOutcome::AlreadyOpen); }",
                ),
            ),
            (
                "`Ok(Reopened)`",
                &reach_with(&scan, "Ok", &["IssueReopenOutcome::Reopened"]),
            ),
        ];
        write_steps(&scan, &steps)?;
        opener_is_run_gh(&scan, &opener)
    }

    /// The state reads target the requested issue, uncached.
    #[test]
    fn issue_state_read_targets_the_requested_issue() {
        let src = issue_rs_source();
        assert!(!src.contains("fn gh_noop_notice_matches"), "tests stripped");
        if let Err(e) = state_reads_fault(&src) {
            panic!("{e}");
        }
        let pinned = state_reads_fault;
        // A `run_gh`-suffixed method call ahead of the path is in reach.
        assert_mutants_fail(
            &src,
            "async fn gh_issue_closed_now(",
            &[
                (
                    "let issue_path =",
                    "x.run_gh(Some(repo_path), &[\"api\", &issue_path], GH_TIMEOUT); \
                     let issue_path =",
                    "issue.rs: gh_issue_closed_now: `issue_path`, then `run_gh`",
                ),
                (
                    "-> AppResult<()> {\n    let slug",
                    "-> AppResult<()> {\n    \
                     x.run_gh(Some(&repo_path), &[\"api\", &issue_path], GH_TIMEOUT); let slug",
                    "issue.rs: gh_refuse_pull_request: `slug`, `issue_path`, then `run_gh`",
                ),
                (
                    "(&state.stdout_lossy(), number)\n}",
                    "(&state.stdout_lossy(), number);\n}",
                    "issue.rs: gh_issue_closed_now: the tail classifies the state",
                ),
            ],
            pinned,
        );
        assert_mutants_fail(
            &src,
            "async fn gh_issue_closed_now(",
            &[
                (
                    "issues/{number}",
                    "issues/1",
                    "issue.rs: gh_issue_closed_now: `issue_path`, then `run_gh`",
                ),
                (
                    "run_gh(Some(repo_path)",
                    "run_gh_cached_get(Some(repo_path)",
                    "issue.rs: gh_issue_closed_now: `issue_path`, then `run_gh`",
                ),
                (
                    "(&state.stdout_lossy(), number)",
                    "(&state.stdout_lossy(), number).or(Ok(false))",
                    "issue.rs: gh_issue_closed_now: the tail classifies the state",
                ),
                (
                    "/{number}\");\n    let out",
                    "/1\");\n    let out",
                    "issue.rs: gh_refuse_pull_request: `slug`, `issue_path`, then `run_gh`",
                ),
                (
                    "(&out.stdout_lossy(), number)",
                    "(\"{}\", number)",
                    "issue.rs: gh_refuse_pull_request: the tail refuses a pull request",
                ),
                (
                    ".map(|_| ())",
                    "; Ok(())",
                    "issue.rs: gh_refuse_pull_request: the tail refuses a pull request",
                ),
            ],
            pinned,
        );
        // Each `let` reads whole, so an annotated spelling is not the statement.
        let read_order = "gh_issue_closed_now: `issue_path`, then `run_gh`";
        let refuse_order = "gh_refuse_pull_request: `slug`, `issue_path`, then `run_gh`";
        for (anchor, from, to, clause) in [
            (
                "async fn gh_issue_closed_now(",
                "let issue_path =",
                "let issue_path: String =",
                read_order,
            ),
            (
                "pub async fn gh_refuse_pull_request(",
                "let slug =",
                "let slug: String =",
                refuse_order,
            ),
            (
                "pub async fn gh_refuse_pull_request(",
                "let issue_path =",
                "let issue_path: String =",
                refuse_order,
            ),
        ] {
            let at = src.find(anchor).unwrap_or_else(|| panic!("no `{anchor}`"));
            let mutant = format!("{}{}", &src[..at], src[at..].replacen(from, to, 1));
            assert_ne!(mutant, src, "{from}");
            let got = state_reads_fault(&mutant).expect_err(&format!("{to}: must flip"));
            assert_eq!(got, format!("issue.rs: {clause}"), "{to}");
        }
    }

    /// The close reads the state before writing, honours gh's own no-op notice, and
    /// reports the reason that went into the argv.
    #[test]
    fn issue_close_reports_what_it_wrote() {
        let src = issue_rs_source();
        if let Err(e) = close_fault(&src) {
            panic!("{e}");
        }
        let pinned = close_fault;
        // `run_gh`- and `Ok`-suffixed method calls ahead of the reads are in reach.
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_close(",
            &[
                (
                    "let slug =",
                    "let result = x.run_gh(Some(&repo_path), \
                     &issue_close_args(&n, &slug, gh_reason), GH_NETWORK_TIMEOUT).await; \
                     let slug =",
                    "issue.rs: gh_issue_close: `let result = run_gh(..)` is not after state guard",
                ),
                (
                    "let n =",
                    "x.Ok(IssueCloseOutcome::Closed(Some(reason))); let n =",
                    "issue.rs: gh_issue_close: `Ok(Closed(Some(reason)))` is not after no-op guard",
                ),
                (
                    "let result = run_gh(",
                    "let res = run_gh(",
                    "issue.rs: gh_issue_close: no `let result = run_gh(..)`",
                ),
                (
                    "let result = run_gh(",
                    "let result: _ = run_gh(",
                    "issue.rs: gh_issue_close: the write opener does not start a `let result`",
                ),
                (
                    "let result = run_gh(",
                    "let result = alternate::run_gh(",
                    "issue.rs: gh_issue_close: the write opener is not `run_gh`",
                ),
                (
                    "    Ok(IssueCloseOutcome::Closed(Some(reason)))\n}",
                    "    if false { return Ok(IssueCloseOutcome::AlreadyClosed); }\n    \
                     Ok(IssueCloseOutcome::Closed(Some(reason)))\n}",
                    "issue.rs: gh_issue_close: expected two `return`s, found 3",
                ),
                (
                    "    Ok(IssueCloseOutcome::Closed(Some(reason)))\n}",
                    "    macro_rules! done {\n        () => {\n            \
                     return Ok(IssueCloseOutcome::AlreadyClosed)\n        };\n    }\n    \
                     done!();\n    Ok(IssueCloseOutcome::Closed(Some(reason)))\n}",
                    "issue.rs: gh_issue_close: expected two `return`s, found 3",
                ),
            ],
            pinned,
        );
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_close(",
            &[
                (
                    "Closed(Some(reason))",
                    "Closed(Some(crate::forge::CloseReason::Completed))",
                    "issue.rs: gh_issue_close: no `Ok(Closed(Some(reason)))`",
                ),
                (
                    "GH_ALREADY_CLOSED) {",
                    "GH_ALREADY_OPEN) {",
                    "issue.rs: gh_issue_close: no no-op guard",
                ),
                (
                    "return Ok(IssueCloseOutcome::AlreadyClosed);",
                    "",
                    "issue.rs: gh_issue_close: expected two `return`s, found 1",
                ),
                (
                    "&slug, number).await?",
                    "&slug, 1).await?",
                    "issue.rs: gh_issue_close: no state guard",
                ),
                (
                    "number.to_string()",
                    "(number + 1).to_string()",
                    "issue.rs: gh_issue_close: no `let n`",
                ),
                (
                    "lens.as_deref()",
                    "None",
                    "issue.rs: gh_issue_close: no `let slug`",
                ),
                (
                    "let result = run_gh(",
                    "let result = run_gh_raw(",
                    "issue.rs: gh_issue_close: no `let result = run_gh(..)`",
                ),
                (
                    "let result = run_gh(",
                    "tokio::select! { _ = std::future::ready(()) => \
                     return Ok(IssueCloseOutcome::AlreadyClosed), }\n    let result = run_gh(",
                    "issue.rs: gh_issue_close: expected two `return`s, found 3",
                ),
                (
                    "let slug =",
                    "return Ok(IssueCloseOutcome::Closed(Some(reason))); let slug =",
                    "issue.rs: gh_issue_close: expected two `return`s, found 3",
                ),
                // Commented out whole, the guard must not count: a comment is not code.
                (
                    "if gh_issue_closed_now(&repo_path, &slug, number).await? {\n        \
                     return Ok(IssueCloseOutcome::AlreadyClosed);\n    }",
                    "/* if gh_issue_closed_now(&repo_path, &slug, number).await? { \
                     return Ok(IssueCloseOutcome::AlreadyClosed); } */",
                    "issue.rs: gh_issue_close: expected two `return`s, found 1",
                ),
                // A nested block comment must not end the outer one early.
                (
                    "if gh_issue_closed_now(&repo_path, &slug, number).await? {\n        \
                     return Ok(IssueCloseOutcome::AlreadyClosed);\n    }",
                    "/* x /* y */ if gh_issue_closed_now(&repo_path, &slug, number).await? { \
                     return Ok(IssueCloseOutcome::AlreadyClosed); } */",
                    "issue.rs: gh_issue_close: expected two `return`s, found 1",
                ),
            ],
            pinned,
        );
        let args = "Some(&repo_path), &issue_close_args(&n, &slug, gh_reason), GH_NETWORK_TIMEOUT";
        let write = "let result = run_gh(\n        Some(&repo_path),\n        \
                     &issue_close_args(&n, &slug, gh_reason),\n        \
                     GH_NETWORK_TIMEOUT,\n    )\n    .await;";
        let wrapped = format!("let result = foo(run_gh({args})).await;");
        let if_let = format!("if let result = run_gh({args}).await {{}}");
        let early_if_let = format!("{if_let} let slug =");
        // The opener is the bare callee starting a `let result`; an early `if let result`
        // opener is in reach of the order; a guard is the whole `if`; a `let` ends at `;`.
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_close(",
            &[
                (
                    "let result = run_gh(",
                    "let result = cached_run_gh(",
                    "issue.rs: gh_issue_close: the write opener is not `run_gh`",
                ),
                (
                    "let result = run_gh(",
                    "let result = x.run_gh(",
                    "issue.rs: gh_issue_close: the write opener is not a call",
                ),
                (
                    write,
                    &wrapped,
                    "issue.rs: gh_issue_close: no `let result = run_gh(..)`",
                ),
                (
                    write,
                    &if_let,
                    "issue.rs: gh_issue_close: the write opener does not start a `let result`",
                ),
                (
                    "let slug =",
                    &early_if_let,
                    "issue.rs: gh_issue_close: `let result = run_gh(..)` is not after state guard",
                ),
                (
                    "AlreadyClosed);\n    }\n    let result",
                    "AlreadyClosed);\n    } else {}\n    let result",
                    "issue.rs: gh_issue_close: no state guard",
                ),
                (
                    "let n = number.to_string();",
                    "let n = number.to_string() else { unreachable!() };",
                    "issue.rs: gh_issue_close: no `let n`",
                ),
            ],
            pinned,
        );
        // Each step moved ahead of the step it follows.
        let n = "    let n = number.to_string();\n";
        let slug =
            "    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;\n";
        let guard = "    if gh_issue_closed_now(&repo_path, &slug, number).await? {\n        \
                     return Ok(IssueCloseOutcome::AlreadyClosed);\n    }\n";
        let reason = "    let gh_reason = gh_close_reason(reason);\n";
        let (n_reason, reason_n) = (format!("{n}{reason}"), format!("{reason}{n}"));
        let (reason_slug, slug_reason) = (format!("{reason}{slug}"), format!("{slug}{reason}"));
        let slug_guard = format!("{slug}{guard}");
        let guard_slug = format!("{guard}{slug}");
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_close(",
            &[
                (
                    &n_reason,
                    &reason_n,
                    "issue.rs: gh_issue_close: `let gh_reason` is not after `let n`",
                ),
                (
                    &reason_slug,
                    &slug_reason,
                    "issue.rs: gh_issue_close: `let slug` is not after `let gh_reason`",
                ),
                (
                    &slug_guard,
                    &guard_slug,
                    "issue.rs: gh_issue_close: state guard is not after `let slug`",
                ),
            ],
            pinned,
        );
        // The no-op guard moved ahead of the write.
        let noop = "    if gh_reported_noop(&out.stderr, GH_ALREADY_CLOSED) {\n        \
                    return Ok(IssueCloseOutcome::AlreadyClosed);\n    }\n";
        let at = src.find("pub async fn gh_issue_close(").unwrap();
        let write = "    let result = run_gh(";
        let early = src[at..]
            .replacen(noop, "", 1)
            .replacen(write, &format!("{noop}{write}"), 1);
        assert_eq!(
            close_fault(&format!("{}{early}", &src[..at])),
            Err(
                "issue.rs: gh_issue_close: no-op guard is not after `let result = run_gh(..)`"
                    .into()
            )
        );
        // Each `let` reads whole, so an annotated spelling is not the statement.
        let at = src
            .find("pub async fn gh_issue_close(")
            .unwrap_or_else(|| panic!("no `gh_issue_close`"));
        for (from, to, clause) in [
            ("let n =", "let n: String =", "no `let n`"),
            (
                "let gh_reason =",
                "let gh_reason: GhCloseReason =",
                "no `let gh_reason`",
            ),
            ("let slug =", "let slug: String =", "no `let slug`"),
        ] {
            let mutant = format!("{}{}", &src[..at], src[at..].replacen(from, to, 1));
            assert_ne!(mutant, src, "{from}");
            let got = close_fault(&mutant).expect_err(&format!("{to}: must flip"));
            assert_eq!(got, format!("issue.rs: gh_issue_close: {clause}"), "{to}");
        }
    }

    /// The reopen reads the state before writing and honours gh's own no-op notice.
    #[test]
    fn issue_reopen_reports_what_it_did() {
        let src = issue_rs_source();
        if let Err(e) = reopen_fault(&src) {
            panic!("{e}");
        }
        let pinned = reopen_fault;
        // `run_gh`- and `Ok`-suffixed method calls ahead of the reads are in reach.
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_reopen(",
            &[
                (
                    "let slug =",
                    "let result = x.run_gh(Some(&repo_path), \
                     &[\"issue\", \"reopen\", &n, \"--repo\", &slug], GH_NETWORK_TIMEOUT).await; \
                     let slug =",
                    "issue.rs: gh_issue_reopen: `let result = run_gh(..)` is not after state guard",
                ),
                (
                    "let n =",
                    "x.Ok(IssueReopenOutcome::Reopened); let n =",
                    "issue.rs: gh_issue_reopen: `Ok(Reopened)` is not after no-op guard",
                ),
                (
                    "let result = run_gh(",
                    "let res = run_gh(",
                    "issue.rs: gh_issue_reopen: no `let result = run_gh(..)`",
                ),
                (
                    "let result = run_gh(",
                    "let result: _ = run_gh(",
                    "issue.rs: gh_issue_reopen: the write opener does not start a `let result`",
                ),
                (
                    "let result = run_gh(",
                    "let result = alternate::run_gh(",
                    "issue.rs: gh_issue_reopen: the write opener is not `run_gh`",
                ),
                (
                    "    Ok(IssueReopenOutcome::Reopened)\n}",
                    "    if false { return Ok(IssueReopenOutcome::AlreadyOpen); }\n    \
                     Ok(IssueReopenOutcome::Reopened)\n}",
                    "issue.rs: gh_issue_reopen: expected two `return`s, found 3",
                ),
                (
                    "    Ok(IssueReopenOutcome::Reopened)\n}",
                    "    macro_rules! done {\n        () => {\n            \
                     return Ok(IssueReopenOutcome::AlreadyOpen)\n        };\n    }\n    \
                     done!();\n    Ok(IssueReopenOutcome::Reopened)\n}",
                    "issue.rs: gh_issue_reopen: expected two `return`s, found 3",
                ),
            ],
            pinned,
        );
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_reopen(",
            &[
                (
                    "if !gh_issue_closed_now(",
                    "if gh_issue_closed_now(",
                    "issue.rs: gh_issue_reopen: no state guard",
                ),
                (
                    "GH_ALREADY_OPEN) {",
                    "GH_ALREADY_CLOSED) {",
                    "issue.rs: gh_issue_reopen: no no-op guard",
                ),
                (
                    "return Ok(IssueReopenOutcome::AlreadyOpen);",
                    "",
                    "issue.rs: gh_issue_reopen: expected two `return`s, found 1",
                ),
                (
                    "number.to_string()",
                    "(number + 1).to_string()",
                    "issue.rs: gh_issue_reopen: no `let n`",
                ),
                (
                    "lens.as_deref()",
                    "None",
                    "issue.rs: gh_issue_reopen: no `let slug`",
                ),
                (
                    "let result = run_gh(",
                    "let result = run_gh_raw(",
                    "issue.rs: gh_issue_reopen: no `let result = run_gh(..)`",
                ),
                (
                    "let slug =",
                    "return Ok(IssueReopenOutcome::Reopened); let slug =",
                    "issue.rs: gh_issue_reopen: expected two `return`s, found 3",
                ),
                (
                    "let result = run_gh(",
                    "let result = cached_run_gh(",
                    "issue.rs: gh_issue_reopen: the write opener is not `run_gh`",
                ),
                (
                    "let result = run_gh(",
                    "let result = x.run_gh(",
                    "issue.rs: gh_issue_reopen: the write opener is not a call",
                ),
            ],
            pinned,
        );
        // Each step moved ahead of the step it follows.
        let n = "    let n = number.to_string();\n";
        let slug =
            "    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;\n";
        let guard = "    if !gh_issue_closed_now(&repo_path, &slug, number).await? {\n        \
                     return Ok(IssueReopenOutcome::AlreadyOpen);\n    }\n";
        let (n_slug, slug_n) = (format!("{n}{slug}"), format!("{slug}{n}"));
        let slug_guard = format!("{slug}{guard}");
        let guard_slug = format!("{guard}{slug}");
        assert_mutants_fail(
            &src,
            "pub async fn gh_issue_reopen(",
            &[
                (
                    &n_slug,
                    &slug_n,
                    "issue.rs: gh_issue_reopen: `let slug` is not after `let n`",
                ),
                (
                    &slug_guard,
                    &guard_slug,
                    "issue.rs: gh_issue_reopen: state guard is not after `let slug`",
                ),
            ],
            pinned,
        );
        // The no-op guard moved ahead of the write.
        let noop = "    if gh_reported_noop(&out.stderr, GH_ALREADY_OPEN) {\n        \
                    return Ok(IssueReopenOutcome::AlreadyOpen);\n    }\n";
        let at = src.find("pub async fn gh_issue_reopen(").unwrap();
        let write = "    let result = run_gh(";
        let early = src[at..]
            .replacen(noop, "", 1)
            .replacen(write, &format!("{noop}{write}"), 1);
        assert_eq!(
            reopen_fault(&format!("{}{early}", &src[..at])),
            Err(
                "issue.rs: gh_issue_reopen: no-op guard is not after `let result = run_gh(..)`"
                    .into()
            )
        );
        // Each `let` reads whole, so an annotated spelling is not the statement.
        let at = src
            .find("pub async fn gh_issue_reopen(")
            .unwrap_or_else(|| panic!("no `gh_issue_reopen`"));
        for (from, to, clause) in [
            ("let n =", "let n: String =", "no `let n`"),
            ("let slug =", "let slug: String =", "no `let slug`"),
        ] {
            let mutant = format!("{}{}", &src[..at], src[at..].replacen(from, to, 1));
            assert_ne!(mutant, src, "{from}");
            let got = reopen_fault(&mutant).expect_err(&format!("{to}: must flip"));
            assert_eq!(got, format!("issue.rs: gh_issue_reopen: {clause}"), "{to}");
        }
    }

    #[test]
    fn created_issue_ref_reads_each_field_on_its_own() {
        for (reply, number, url) in [
            (r#"{"number":7,"html_url":"u"}"#, 7, "u"),
            ("{}", 0, ""),
            ("[]", 0, ""),
            (r#"{"number":"7","html_url":"u"}"#, 0, "u"),
            (r#"{"number":7}"#, 7, ""),
            ("", 0, ""),
            ("null", 0, ""),
            (r#"{"html_url":"u"}"#, 0, "u"),
        ] {
            let got = super::created_issue_ref(reply).unwrap();
            assert_eq!((got.number, got.url.as_str()), (number, url), "{reply:?}");
        }
        let hedge = "GitHub accepted the request but its reply couldn't be read, so the issue may already exist. Check before creating it again.";
        for reply in [
            "not json",
            "<!DOCTYPE html><html><body>Sign in</body></html>",
        ] {
            let got = super::created_issue_ref(reply)
                .map(|_| ())
                .map_err(|e| e.to_string());
            assert_eq!(got, Err(hedge.to_string()), "{reply:?}");
        }
        let tolerant = |s: &Scan| -> Result<(), String> {
            if s.calls("created_issue_ref").is_empty() {
                return Err("no `created_issue_ref` call".into());
            }
            if !s.reach("gh_unreadable").is_empty() {
                return Err("a `gh_unreadable` in reach".into());
            }
            Ok(())
        };
        // The reader reads only the run's `?`-unwrapped Ok, so a rejected write never reaches it:
        // the first reader in reach starts at or past the run's end, outside its receiver chain.
        // A Try read by token shape panics on its `expr()` read (none today), failing closed.
        let after_run = |s: &Scan| -> Result<(), String> {
            let run = s
                .nodes()
                .kind(Kind::Try)
                .filter(|t| {
                    t.expr().is_some_and(|m| {
                        m.kind() == Kind::MethodCall
                            && m.name() == "map_err"
                            && m.arg(0).is_some_and(|a| a.is("map_issues_disabled"))
                    })
                })
                .first()
                .ok_or_else(|| format!("{}: no `map_err(map_issues_disabled)?` run", s.label()))?;
            let reader = s.reach("created_issue_ref").first();
            if reader.is_none_or(|r| r.at().start < run.at().end) {
                return Err(format!(
                    "{}: `created_issue_ref` not after the run",
                    s.label()
                ));
            }
            Ok(())
        };
        let source = include_str!("issue.rs");
        let body = crate::github::repo_meta::tests::wiring_body(source, "gh_issue_create");
        let scan = Scan::body("issue.rs: gh_issue_create", &body);
        if let Err(e) = tolerant(&scan) {
            panic!("{}: {e}", scan.label());
        }
        if let Err(e) = after_run(&scan) {
            panic!("{e}");
        }
        // The body ends in a tail expression, so an appended statement follows a `;`.
        for (mutant, clause) in [
            (
                format!("{body};\ngh_unreadable(x)"),
                "a `gh_unreadable` in reach",
            ),
            (
                format!("{body};\nx.gh_unreadable(y)"),
                "a `gh_unreadable` in reach",
            ),
            (
                body.replacen("created_issue_ref(&out", "other_ref(&out", 1),
                "no `created_issue_ref` call",
            ),
        ] {
            assert_ne!(mutant, body);
            let got = tolerant(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
        let no_run = format!("{}: no `map_err(map_issues_disabled)?` run", scan.label());
        let not_after = format!("{}: `created_issue_ref` not after the run", scan.label());
        let run = "let out = result.map_err(";
        for (mutant, clause) in [
            (
                body.replacen(run, &format!("created_issue_ref(x); {run}"), 1),
                &not_after,
            ),
            (
                body.replacen(run, &format!("x.created_issue_ref(y); {run}"), 1),
                &not_after,
            ),
            (
                body.replacen(
                    run,
                    "let out = result.and_then(|o| created_issue_ref(x)).map_err(",
                    1,
                ),
                &not_after,
            ),
            (
                body.replacen("map_err(map_issues_disabled)?", "map_err(other)?", 1),
                &no_run,
            ),
            (
                body.replacen(
                    ".map_err(map_issues_disabled)?",
                    ".or_else(map_issues_disabled)?",
                    1,
                ),
                &no_run,
            ),
        ] {
            assert_ne!(mutant, body);
            let got = after_run(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.clone()), "{mutant}");
        }
        // A reader fn classifies its reply through the one rule and parses nothing itself, the rule
        // the bitbucket.rs, discussion.rs and gitlab.rs readers are held to: no `parse` method call
        // and no reader.
        // A reader is a code identifier path (a call, a method, a path passed as a value, a `use`,
        // a type or an attribute) whose spelling contains `from_str`, `from_slice` or
        // `serde_json::from_`, except a spelling ending in `serde_json::from_value` (converting the
        // classified value is not a parse) whose segments ahead of that ending name none of them,
        // or a node whose name contains `from_reader`.
        let reads = |n: &Node| n.name().contains("from_reader");
        let named = |s: &Scan| {
            ["from_str", "from_slice", "serde_json::from_"]
                .iter()
                .flat_map(|r| s.idents(r))
                .any(|at| {
                    let spelled = tokens(&s.text()[at]);
                    spelled
                        .strip_suffix(&tokens("serde_json::from_value"))
                        .is_none_or(|ahead| {
                            ["from_str", "from_slice", "serde_json::from_"]
                                .iter()
                                .any(|r| ahead.contains(&tokens(r)))
                        })
                })
        };
        let one_rule = |s: &Scan| -> Result<(), String> {
            let n = s.reach("created_reply").len();
            if n != 1 {
                return Err(format!("expected one `created_reply` in reach, found {n}"));
            }
            if s.nodes().iter().any(|n| reads(&n)) {
                return Err("a reader node parses the reply".into());
            }
            if named(s) {
                return Err("a reader is named in code".into());
            }
            if !s.methods("parse").is_empty() {
                return Err("a `parse` method call".into());
            }
            Ok(())
        };
        let reader = crate::github::repo_meta::tests::wiring_body(source, "created_issue_ref");
        let scan = Scan::body("issue.rs: created_issue_ref", &reader);
        if let Err(e) = one_rule(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let parses = "a reader node parses the reply";
        let named_in_code = "a reader is named in code";
        // The body ends in a tail expression, so an appended statement follows a `;`.
        let mutants = [
            (format!("{reader};\nserde_json::from_str(x)"), named_in_code),
            (format!("{reader};\nfrom_slice(x)"), named_in_code),
            (format!("{reader};\nfrom_str(x)"), named_in_code),
            (
                format!("{reader};\nfrom_str_adapter::serde_json::from_value(x)"),
                named_in_code,
            ),
            (format!("{reader};\nserde_json::from_reader(x)"), parses),
            (format!("{reader};\nfrom_reader(x)"), parses),
            (
                format!("{reader};\nx.map(serde_json::from_str)"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse serde_json::from_str;"),
                named_in_code,
            ),
            (
                format!("{reader};\nx.parse::<Value>()"),
                "a `parse` method call",
            ),
            (format!("{reader};\nx.parse()"), "a `parse` method call"),
            (format!("{reader};\nx.map(from_reader)"), parses),
            (format!("{reader};\nlet _ = from_reader;"), parses),
            (
                format!("{reader};\nserde_json::from_bytes(x)"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse serde_json::from_slice;"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse serde_json::from_bytes;"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse simd_json::from_slice;"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse simd_json::from_str;"),
                named_in_code,
            ),
            (
                reader.replace("created_reply(", "own_parse("),
                "expected one `created_reply` in reach, found 0",
            ),
            (
                format!("{reader};\nx.created_reply(y)"),
                "expected one `created_reply` in reach, found 2",
            ),
        ];
        for (mutant, clause) in mutants {
            assert_ne!(mutant, reader, "{}: {clause}", scan.label());
            let got = one_rule(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
        // A conversion, its import, a spaced conversion and a literal spelling every clause's
        // callee are no parse.
        for kept in [
            "serde_json::from_value(x)",
            "use serde_json::from_value;",
            "serde_json :: from_value(x)",
            "let _ = \"serde_json::from_str(x) from_reader x.parse() created_reply(x)\";",
        ] {
            let got = one_rule(&Scan::body(scan.label(), &format!("{reader};\n{kept}")));
            assert_eq!(got, Ok(()), "{}: `{kept}` must stay Ok", scan.label());
        }
    }

    #[test]
    fn issue_edit_attach_argv_sends_the_trimmed_title_and_no_metadata() {
        let names = vec!["image-1.png".to_string(), "image-2.png".to_string()];
        let args = super::issue_edit_attach_args("91", "o/r", "  Title \n", &names);
        assert_eq!(
            args,
            [
                "issue",
                "edit",
                "91",
                "--repo",
                "o/r",
                "--title",
                "Title",
                "--attach",
                "image-1.png",
                "--attach",
                "image-2.png",
            ]
        );
        let banned = [
            "--assignee",
            "--milestone",
            "--type",
            "--add-label",
            "--body",
            "--body-file",
        ];
        for flag in banned {
            assert!(!args.contains(&flag), "{flag}");
        }
    }

    /// The attached issue edit settles through the edit classifier, never through the
    /// create-side read-back-first heuristics.
    #[test]
    fn issue_edit_attached_settles_through_the_edit_classifier() {
        let settles = |s: &Scan| -> Result<(), String> {
            let settle = [
                "&repo_path",
                "&slug",
                "out",
                "&staged",
                "Readback::Issue(number)",
            ];
            if !s
                .calls("settle_attached_edit")
                .iter()
                .any(|c| c.args_are(&settle))
            {
                return Err("no `settle_attached_edit` over the issue's read-back".into());
            }
            for heuristic in ["attach_failed_after", "partial_failed"] {
                if !s.reach(heuristic).is_empty() {
                    return Err(format!("`{heuristic}` in reach"));
                }
            }
            Ok(())
        };
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("issue.rs"),
            "gh_issue_edit_attached",
        );
        let scan = Scan::body("issue.rs: gh_issue_edit_attached", &body);
        if let Err(e) = settles(&scan) {
            panic!("{}: {e}", scan.label());
        }
        // The body ends in a tail expression, so an appended statement follows a `;`.
        let mutants = [
            (
                body.replacen("settle_attached_edit(", "attach_failed_after(", 1),
                "no `settle_attached_edit` over the issue's read-back",
            ),
            (
                body.replacen("Readback::Issue(number))", "Readback::Issue(0))", 1),
                "no `settle_attached_edit` over the issue's read-back",
            ),
            (
                format!("{body};\nx.attach_failed_after(y)"),
                "`attach_failed_after` in reach",
            ),
            (
                format!("{body};\nx.partial_failed(y)"),
                "`partial_failed` in reach",
            ),
        ];
        for (mutant, clause) in mutants {
            assert_ne!(mutant, body);
            let got = settles(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn issue_create_attach_argv_sends_the_trimmed_title_and_no_metadata() {
        let names = strings(&["image-1.png", "image-2.png"]);
        let labels = strings(&["bug", "ui"]);
        let args = super::issue_create_attach_args("o/r", "  Title \n", &labels, &names);
        assert_eq!(
            args,
            [
                "issue",
                "create",
                "--repo",
                "o/r",
                "--title",
                "Title",
                "--label",
                "bug",
                "--label",
                "ui",
                "--attach",
                "image-1.png",
                "--attach",
                "image-2.png",
            ]
        );
        let banned = [
            "--assignee",
            "--milestone",
            "--type",
            "--add-label",
            "--body",
            "--body-file",
        ];
        for flag in banned {
            assert!(!args.contains(&flag), "{flag}");
        }
    }

    /// A label gh's `--label` would split or mis-parse sends the WHOLE list to the PATCH.
    #[test]
    fn issue_label_routes_send_a_list_with_an_unsafe_label_whole_to_the_patch() {
        let names = strings(&["image-1.png"]);
        let label_flags = |labels: &[String]| -> Vec<String> {
            let args = super::issue_create_attach_args("o/r", "T", labels, &names);
            args.windows(2)
                .filter(|w| w[0] == "--label")
                .map(|w| w[1].to_string())
                .collect()
        };
        let rides: [&[&str]; 3] = [&[], &["bug", "ui"], &["plain label", "a.b-c_d", " lead"]];
        for labels in rides {
            let labels = strings(labels);
            let (create, patch) = super::issue_label_routes(&labels);
            assert_eq!(create, &labels[..], "{labels:?}");
            assert!(patch.is_empty(), "{labels:?}");
            assert_eq!(label_flags(&labels), labels, "{labels:?}");
        }
        let patched: [&[&str]; 4] = [
            &["bug", "needs, triage", "ui"],
            &["say \"hi\""],
            &["two\nlines"],
            &["cr\rhere"],
        ];
        for labels in patched {
            let labels = strings(labels);
            let (create, patch) = super::issue_label_routes(&labels);
            assert!(create.is_empty(), "{labels:?}");
            assert_eq!(patch, &labels[..], "{labels:?}");
            assert!(label_flags(&labels).is_empty(), "{labels:?}");
        }
    }

    #[test]
    fn issue_followup_payload_holds_only_the_set_keys() {
        use serde_json::json;
        let payload = super::issue_followup_payload;
        assert_eq!(payload(&[], &[], None), None);
        assert_eq!(
            payload(&[], &strings(&["a", "b"]), None),
            Some(json!({ "assignees": ["a", "b"] }))
        );
        assert_eq!(payload(&[], &[], Some(3)), Some(json!({ "milestone": 3 })));
        assert_eq!(
            payload(&strings(&["needs, triage", "ui"]), &[], None),
            Some(json!({ "labels": ["needs, triage", "ui"] }))
        );
        assert_eq!(
            payload(&strings(&["x"]), &strings(&["a"]), Some(3)),
            Some(json!({ "labels": ["x"], "assignees": ["a"], "milestone": 3 }))
        );
    }

    #[test]
    fn fold_followup_keeps_both_causes_patch_first() {
        let gh = |m: &str| Err(AppError::Gh(m.into()));
        assert!(super::fold_followup(Ok(()), Ok(())).is_ok());
        let text = |r: crate::error::AppResult<()>| r.unwrap_err().to_string();
        assert_eq!(text(super::fold_followup(gh("a"), Ok(()))), "a");
        assert_eq!(text(super::fold_followup(Ok(()), gh("b"))), "b");
        assert_eq!(text(super::fold_followup(gh("a"), gh("b"))), "a\nb");
    }

    /// A step's hedged timeout keeps its may-have-landed sentence through the fold, alone
    /// or ahead of the other step's cause; an unhedged one reads as a git timeout.
    #[test]
    fn fold_followup_keeps_a_hedged_timeout_whole() {
        let hedged = || {
            Err(crate::forge::timed_out_write(
                AppError::Timeout(30),
                "GitHub",
                crate::forge::LandedWrite::Changed,
            ))
        };
        let landed = "GitHub didn't answer in time, so your change may still have gone through. Check before trying again.\nGitHub CLI timed out after 30s.";
        let alone = super::fold_followup(Ok(()), hedged()).unwrap_err();
        assert!(
            matches!(&alone, AppError::WriteTimedOut(m) if m == landed),
            "{alone:?}"
        );
        let both = super::fold_followup(hedged(), Err(AppError::Gh("b".into()))).unwrap_err();
        assert_eq!(both.to_string(), format!("{landed}\nb"));
        let bare = super::fold_followup(Err(AppError::Timeout(30)), Ok(())).unwrap_err();
        assert_eq!(bare.to_string(), "git operation timed out after 30s");
    }

    /// With the number unread nothing is sent: a planned follow-up reports the fixed
    /// cause, an unplanned one stays Ok. Neither arm reaches gh.
    #[tokio::test]
    async fn issue_create_followup_without_a_number_sends_nothing() {
        let unread = "The new issue's number couldn't be read from gh's output, so its remaining details weren't sent.";
        let followup = |payload, issue_type| {
            super::issue_create_followup("/no/such/repo", "o/r", 0, payload, issue_type)
        };
        let planned = [
            (Some(serde_json::json!({ "assignees": ["a"] })), None),
            (None, Some("Bug")),
        ];
        for (payload, issue_type) in planned {
            let r = followup(payload, issue_type).await;
            assert!(matches!(&r, Err(AppError::Gh(m)) if m == unread), "{r:?}");
        }
        for issue_type in [None, Some(""), Some("  ")] {
            let r = followup(None, issue_type).await;
            assert!(r.is_ok(), "{issue_type:?}: {r:?}");
        }
    }

    /// The attached create evicts repo metadata right after the attempt, then applies the
    /// disabled-issues remap, then hands its follow-up to the created outcome unwrapped.
    /// A call or Try read by token shape panics on its `chain_names()`, `stmt()` or `expr()` read
    /// (none today), failing closed.
    fn create_attached_wiring(scan: &Scan) -> Result<(), String> {
        let attempts = scan.nodes().kind(Kind::Local).filter(|l| {
            l.text().starts_with(&tokens("let result ="))
                && l.else_body().is_none()
                && l.expr().is_some_and(|e| {
                    e.kind() == Kind::Await
                        && scan.calls("run_gh_maybe_attached").iter().any(|c| {
                            c.path() == "run_gh_maybe_attached"
                                && c.chain_names() == ["await"]
                                && e.expr().is_some_and(|i| i.at() == c.at())
                        })
                })
        });
        if attempts.is_empty() {
            return Err("no `let result` awaiting `run_gh_maybe_attached`".into());
        }
        // The first eviction in reach whose innermost statement ends with the `;` right after
        // it, as `..(&slug, &result);`.
        let evict = scan
            .reach("invalidate_repo_meta_after")
            .filter(|c| {
                c.args_are(&["&slug", "&result"])
                    && c.stmt().is_some_and(|s| s.at().end == c.at().end + 1)
            })
            .first()
            .ok_or("no `invalidate_repo_meta_after(&slug, &result);` in reach")?;
        if evict.kind() != Kind::Call || !evict.is_named("invalidate_repo_meta_after") {
            return Err("the eviction is not an `invalidate_repo_meta_after` path call".into());
        }
        let stmt = evict
            .stmt()
            .expect("an eviction that ends its statement has one");
        if stmt.kind() != Kind::Stmt || stmt.expr().is_none_or(|e| e.at() != evict.at()) {
            return Err("the eviction is not an expression statement".into());
        }
        let after_attempt = stmt
            .prev()
            .is_some_and(|p| attempts.iter().any(|a| a.at() == p.at()));
        if !after_attempt {
            return Err("the statement before the eviction is not the awaited attempt".into());
        }
        let mapped = locals(scan, "let out = result.map_err(map_issues_disabled)?;");
        if !mapped.iter().any(|l| l.at().start > evict.at().start) {
            return Err("no `let out = result.map_err(map_issues_disabled)?;` after it".into());
        }
        if !scan
            .calls("Readback::Issue")
            .iter()
            .any(|c| c.args_are(&["number"]))
        {
            return Err("no `Readback::Issue(number)`".into());
        }
        let unwrapped = scan.nodes().kind(Kind::Try).filter(|t| {
            t.expr().is_some_and(|x| {
                matches!(x.kind(), Kind::Path | Kind::Field) && x.name().ends_with("followup")
            })
        });
        if !unwrapped.is_empty() {
            return Err("a `followup` unwrapped with `?`".into());
        }
        // The follow-up's result reaches the outcome whole: bound bare from its awaited call,
        // and the one outcome's last argument.
        let bound = scan.nodes().kind(Kind::Local).filter(|l| {
            l.text().starts_with(&tokens("let followup ="))
                && l.else_body().is_none()
                && l.expr().is_some_and(|e| {
                    e.kind() == Kind::Await
                        && e.expr().is_some_and(|c| {
                            c.kind() == Kind::Call && c.path() == "issue_create_followup"
                        })
                })
        });
        if bound.is_empty() {
            return Err("no `let followup = issue_create_followup(..).await;`".into());
        }
        // No shadow replaces that binding before the outcome reads it.
        let bindings = scan.nodes().kind(Kind::Local).filter(|l| {
            l.pat().is_some_and(|p| {
                p.split(|c: char| !(c.is_alphanumeric() || c == '_'))
                    .any(|w| w == "followup")
            })
        });
        if bindings.len() != 1 {
            return Err(format!(
                "{} `let` bindings of `followup`, want 1",
                bindings.len()
            ));
        }
        let outcomes = scan
            .reach("created_outcome")
            .filter(|c| c.kind() == Kind::Call && c.name() == "created_outcome");
        let whole = outcomes.len() == 1
            && outcomes
                .first()
                .and_then(|c| c.last_arg())
                .is_some_and(|a| a.is("followup"));
        if !whole {
            return Err(
                "the one `created_outcome(..)` call's last argument is not `followup`".into(),
            );
        }
        Ok(())
    }

    #[test]
    fn issue_create_attached_evicts_repo_meta_after_the_attempt() {
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("issue.rs"),
            "gh_issue_create_attached",
        );
        let scan = Scan::body("issue.rs: gh_issue_create_attached", &body);
        if let Err(e) = create_attached_wiring(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let annotated = body.replacen(
            "let result = run_gh_maybe_attached(",
            "let result: AppResult<_> = run_gh_maybe_attached(",
            1,
        );
        assert_ne!(annotated, body);
        assert_eq!(
            create_attached_wiring(&Scan::body(scan.label(), &annotated)),
            Err("no `let result` awaiting `run_gh_maybe_attached`".to_string()),
            "{}: an annotated attempt must flip",
            scan.label()
        );
        let qualified = body.replacen(
            "let result = run_gh_maybe_attached(",
            "let result = crate::github::pr::run_gh_maybe_attached(",
            1,
        );
        assert_ne!(qualified, body);
        assert_eq!(
            create_attached_wiring(&Scan::body(scan.label(), &qualified)),
            Err("no `let result` awaiting `run_gh_maybe_attached`".to_string()),
            "{}: a qualified attempt must flip",
            scan.label()
        );
        let evict = "invalidate_repo_meta_after(&slug, &result);";
        // The follow-up's own nodes: a `?` after its await, and the outcome's last argument
        // replaced.
        let followup = scan
            .nodes()
            .kind(Kind::Local)
            .filter(|l| l.text().starts_with(&tokens("let followup =")))
            .expect_one();
        let bound_at = followup.at();
        let awaited = followup
            .expr()
            .unwrap_or_else(|| panic!("{}: the follow-up's initializer", scan.label()))
            .at();
        let last = scan
            .reach("created_outcome")
            .expect_one()
            .last_arg()
            .unwrap_or_else(|| panic!("{}: the outcome's last argument", scan.label()))
            .at();
        let mutants = [
            (
                spliced(&body, awaited.end..awaited.end, "?"),
                "no `let followup = issue_create_followup(..).await;`",
            ),
            (
                spliced(&body, last.start..last.end, "Ok(())"),
                "the one `created_outcome(..)` call's last argument is not `followup`",
            ),
            (
                spliced(
                    &body,
                    bound_at.end..bound_at.end,
                    "\n    let followup = Ok(());",
                ),
                "2 `let` bindings of `followup`, want 1",
            ),
            (
                body.replacen(evict, "", 1),
                "no `invalidate_repo_meta_after(&slug, &result);` in reach",
            ),
            (
                body.replacen(".map_err(map_issues_disabled)", "", 1),
                "no `let out = result.map_err(map_issues_disabled)?;` after it",
            ),
            (
                body.replacen(", followup)", ", followup?)", 1),
                "a `followup` unwrapped with `?`",
            ),
            (
                body.replacen(", followup)", ", x.followup?)", 1),
                "a `followup` unwrapped with `?`",
            ),
            (
                body.replacen(", followup)", ", late_followup?)", 1),
                "a `followup` unwrapped with `?`",
            ),
            (
                body.replacen(evict, &format!("let x = y.await; {evict}"), 1),
                "the statement before the eviction is not the awaited attempt",
            ),
            (
                body.replacen(
                    "let result = run_gh_maybe_attached(",
                    &format!("x.{evict} let result = run_gh_maybe_attached("),
                    1,
                ),
                "the eviction is not an `invalidate_repo_meta_after` path call",
            ),
            (
                body.replacen(evict, &format!("x{evict}"), 1),
                "the eviction is not an `invalidate_repo_meta_after` path call",
            ),
            (
                body.replacen(evict, &format!("x.{evict}"), 1),
                "the eviction is not an `invalidate_repo_meta_after` path call",
            ),
            (
                body.replacen(evict, "invalidate_repo_meta_after(&slug, &other);", 1),
                "no `invalidate_repo_meta_after(&slug, &result);` in reach",
            ),
            (
                body.replacen("let args =", &format!("let g = || {evict} let args ="), 1),
                "the eviction is not an expression statement",
            ),
            (
                body.replacen("let args =", &format!("x = {evict} let args ="), 1),
                "the eviction is not an expression statement",
            ),
            (
                body.replacen(
                    &format!(".await;\n    {evict}"),
                    &format!(".await else {{ unreachable!() }};\n    {evict}"),
                    1,
                ),
                "no `let result` awaiting `run_gh_maybe_attached`",
            ),
            (
                body.replacen(
                    "let out = result.map_err(map_issues_disabled)?;",
                    "let out = result.map_err(map_issues_disabled)? else { unreachable!() };",
                    1,
                ),
                "no `let out = result.map_err(map_issues_disabled)?;` after it",
            ),
            (
                body.replacen(
                    "let out = result.map_err(",
                    "let out: GhOutput = result.map_err(",
                    1,
                ),
                "no `let out = result.map_err(map_issues_disabled)?;` after it",
            ),
            (
                body.replacen(
                    &format!(".await;\n    {evict}"),
                    &format!(";\n    {evict}"),
                    1,
                ),
                "no `let result` awaiting `run_gh_maybe_attached`",
            ),
            (
                body.replacen(evict, &format!("let _ = {evict}"), 1),
                "the eviction is not an expression statement",
            ),
            (
                body.replacen(
                    "let out = result.map_err(map_issues_disabled)?;",
                    "let out = result?;",
                    1,
                )
                .replacen(
                    "let args =",
                    "let out = result.map_err(map_issues_disabled)?; let args =",
                    1,
                ),
                "no `let out = result.map_err(map_issues_disabled)?;` after it",
            ),
            (
                body.replacen("Readback::Issue(number)", "Readback::Issue(0)", 1),
                "no `Readback::Issue(number)`",
            ),
        ];
        for (mutant, clause) in mutants {
            assert_ne!(mutant, body);
            let got = create_attached_wiring(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
        // A wrapped eviction does not end its statement, so it is not the anchor.
        let wrapped = body.replacen(
            "let args =",
            "drop(invalidate_repo_meta_after(&slug, &result)); let args =",
            1,
        );
        assert_ne!(wrapped, body);
        assert_eq!(
            create_attached_wiring(&Scan::body(scan.label(), &wrapped)),
            Ok(())
        );
        // Any awaited attempt may be the statement before the eviction.
        let second = body.replacen(
            &format!(".await;\n    {evict}"),
            &format!(".await;\n    let result = run_gh_maybe_attached(x).await;\n    {evict}"),
            1,
        );
        assert_ne!(second, body);
        assert_eq!(
            create_attached_wiring(&Scan::body(scan.label(), &second)),
            Ok(())
        );
    }

    #[test]
    fn forge_user_list_assignees_endpoint_carries_page_size_and_page() {
        let endpoint = super::assignees_page_endpoint("o/r", 3);
        assert_eq!(endpoint, "repos/o/r/assignees?per_page=100&page=3");
        assert!(endpoint.ends_with(&format!(
            "/assignees?per_page={}&page=3",
            crate::forge::USER_LIST_PAGE_SIZE
        )));
    }

    #[test]
    fn forge_user_list_assignee_page_keeps_null_logins_in_the_row_count() {
        let rows = super::parse_assignee_logins(r#"["a",null,"b"]"#).expect("parses");
        assert_eq!(rows, [Some("a".to_string()), None, Some("b".to_string())]);
        let empty = super::parse_assignee_logins("[]").expect("parses");
        assert!(empty.is_empty());
        assert!(super::parse_assignee_logins("not json").is_err());
    }

    /// Walks canned `--jq` pages of `sizes[n]` logins, the first row of each a null.
    async fn walk_canned_logins(sizes: &[usize]) -> (Vec<String>, bool) {
        super::walk_assignee_logins(|page| {
            let rows = sizes.get(page - 1).copied().unwrap_or(0);
            let logins: Vec<Option<String>> = (0..rows)
                .map(|i| (i > 0).then(|| format!("p{page}u{i}")))
                .collect();
            async move { Ok(serde_json::to_string(&logins).expect("serializes")) }
        })
        .await
        .expect("walks")
    }

    #[tokio::test]
    async fn forge_user_list_github_walk_carries_its_flag_to_the_logins() {
        let (logins, truncated) = walk_canned_logins(&[100; 12]).await;
        assert_eq!((logins.len(), truncated), (990, true));

        // A null login keeps its page full, so the walk reads on to the short page.
        let (logins, truncated) = walk_canned_logins(&[100, 3]).await;
        assert_eq!((logins.len(), truncated), (101, false));
    }

    #[test]
    fn issue_lock_missing_locked_field_leaves_state_unknown() {
        for body in ["{}", r#"{"message":"x"}"#] {
            let lock = super::issue_lock_outcome(gh_output(0, body, ""));
            assert!(lock.is_none(), "{body}");
        }
    }

    #[test]
    fn issue_lock_failures_leave_state_unknown() {
        for error in [
            AppError::Gh("gh: Not Found (HTTP 404)".into()),
            AppError::Gh("HTTP 403: Resource not accessible by integration".into()),
            AppError::Gh(String::new()),
            AppError::Gh(HELD_REST_STDERR.into()),
            AppError::Gh("connection failed".into()),
            AppError::Timeout(30),
            AppError::GhNotFound,
        ] {
            let lock = super::issue_lock_outcome(Err(error));
            assert!(lock.is_none());
        }
    }

    #[test]
    fn issue_lock_unreadable_body_leaves_state_unknown() {
        let lock = super::issue_lock_outcome(gh_output(0, "garbage", ""));
        assert!(lock.is_none());
    }

    #[test]
    fn issue_lock_parsed_answer_is_known() {
        for body in [
            r#"{"locked":true,"active_lock_reason":"too heated"}"#,
            r#"{"locked":false}"#,
        ] {
            let lock = super::issue_lock_outcome(gh_output(0, body, ""));
            let lock = lock.expect("parsed lock state");
            assert_eq!(lock.locked, body.contains("true"));
            assert_eq!(
                lock.active_lock_reason.as_deref(),
                body.contains("true").then_some("too heated")
            );
        }
    }

    #[test]
    fn issue_lock_unknown_uses_camel_case_wire_key() {
        let issue = super::IssueDetails {
            id: "I_1".into(),
            number: 1,
            title: String::new(),
            body: String::new(),
            author: String::new(),
            author_avatar_url: String::new(),
            state: "OPEN".into(),
            created_at: String::new(),
            url: String::new(),
            assignees: vec![],
            milestone: None,
            issue_type: None,
            is_pinned: false,
            locked: false,
            lock_unknown: true,
            active_lock_reason: None,
            confidential: false,
            due_date: None,
            comments: vec![],
            labels: vec![],
        };
        let value = serde_json::to_value(issue).unwrap();
        assert_eq!(value["lockUnknown"], true);
        assert!(value.get("lock_unknown").is_none());
    }

    #[test]
    fn lean_issue_args_request_only_their_fields() {
        for (fields, expected) in [
            (super::ISSUE_NODE_ID_FIELDS, "id"),
            (super::ISSUE_TITLE_BODY_FIELDS, "title,body"),
            (super::ISSUE_SUMMARY_FIELDS, "number,title,state"),
        ] {
            assert_eq!(
                super::lean_issue_view_args("6", "o/r", fields),
                ["issue", "view", "6", "--repo", "o/r", "--json", expected]
            );
        }
    }

    #[test]
    fn lean_issue_twins_parse_and_default() {
        let id: super::RawIssueNodeId = serde_json::from_str(r#"{"id":"I_x"}"#).unwrap();
        assert_eq!(id.id, "I_x");
        let id: super::RawIssueNodeId = serde_json::from_str("{}").unwrap();
        assert_eq!(id.id, "");
        let text: super::RawIssueTitleBody =
            serde_json::from_str(r#"{"title":"t","body":"b"}"#).unwrap();
        assert_eq!((text.title.as_str(), text.body.as_str()), ("t", "b"));
        let text: super::RawIssueTitleBody = serde_json::from_str("{}").unwrap();
        assert_eq!((text.title.as_str(), text.body.as_str()), ("", ""));
        let summary: super::IssueSummary =
            serde_json::from_str(r#"{"number":6,"title":"T","state":"OPEN"}"#).unwrap();
        assert_eq!(
            (
                summary.number,
                summary.title.as_str(),
                summary.state.as_str()
            ),
            (6, "T", "OPEN")
        );
        let summary: super::IssueSummary = serde_json::from_str("{}").unwrap();
        assert_eq!(
            (
                summary.number,
                summary.title.as_str(),
                summary.state.as_str()
            ),
            (0, "", "")
        );
    }

    #[test]
    fn issue_lock_state_reads_the_rest_issue_object() {
        let lock: super::LockState = serde_json::from_str(
            r#"{"number":6,"locked":true,"active_lock_reason":"too heated","title":"x","body":"y"}"#,
        )
        .unwrap();
        assert!(lock.locked);
        assert_eq!(lock.active_lock_reason.as_deref(), Some("too heated"));
        let lock: super::LockState =
            serde_json::from_str(r#"{"locked":false,"active_lock_reason":null}"#).unwrap();
        assert!(!lock.locked);
        assert_eq!(lock.active_lock_reason, None);
        let lock: super::LockState =
            serde_json::from_str(r#"{"locked":true,"reason":"spam"}"#).unwrap();
        assert_eq!(lock.active_lock_reason, None);
    }

    #[test]
    fn issue_lock_read_qualifies_for_the_conditional_layer() {
        assert!(!crate::github::runner::bypasses(&super::issue_lock_args(
            "repos/o/r/issues/6"
        )));
        assert!(crate::github::runner::bypasses(&[
            "api",
            "repos/o/r/issues/6",
            "--jq",
            "{locked: .locked}"
        ]));
    }

    #[test]
    fn gh_issue_view_lock_read_is_conditional() {
        // The cached GET sits inside `tokio::join!` input, which the scan reads.
        let conditional = |s: &Scan| -> Result<(), String> {
            if s.calls("run_gh_cached_get").is_empty() {
                return Err("no `run_gh_cached_get` call".into());
            }
            if s.calls("issue_lock_args").is_empty() {
                return Err("no `issue_lock_args` call".into());
            }
            if s.lits().iter().any(|l| l.value() == Some("--jq")) {
                return Err("a `--jq` literal".into());
            }
            Ok(())
        };
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("issue.rs"), "gh_issue_view");
        let scan = Scan::body("issue.rs: gh_issue_view", &body);
        if let Err(e) = conditional(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let lock_args = "let lock_args = issue_lock_args(&issue_path);";
        let mutants = [
            (
                body.replacen("run_gh_cached_get(", "run_gh(", 1),
                "no `run_gh_cached_get` call",
            ),
            (
                body.replacen("issue_lock_args(", "lock_args_of(", 1),
                "no `issue_lock_args` call",
            ),
            (
                body.replacen(lock_args, &format!("{lock_args} let _ = [\"--jq\"];"), 1),
                "a `--jq` literal",
            ),
        ];
        for (mutant, clause) in mutants {
            assert_ne!(mutant, body);
            let got = conditional(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
    }

    /// The REST issue edit sends its text in a JSON body on stdin and reads its result
    /// as a write, so a rejection's reason in the response body reaches the error.
    #[test]
    fn the_rest_issue_edit_sends_its_text_as_a_json_body() {
        // `body=` is read in literal values only: rustfmt never writes `body=x` as code.
        let no_argv_text = |s: &Scan| -> Result<(), String> {
            if s.lits().iter().any(|l| l.value() == Some("-f")) {
                return Err("a `-f` literal".into());
            }
            if s.lits()
                .iter()
                .any(|l| l.value().is_some_and(|v| v.contains("body=")))
            {
                return Err("a literal holding `body=`".into());
            }
            Ok(())
        };
        let reads_as_write = |s: &Scan| -> Result<(), String> {
            if s.calls("run_gh_api_write_json").is_empty() {
                return Err("no `run_gh_api_write_json` call".into());
            }
            if !s.reach("gh_output_ok").is_empty() {
                return Err("a `gh_output_ok` in reach".into());
            }
            Ok(())
        };
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("issue.rs"), "gh_issue_edit");
        let scan = Scan::body("issue.rs: gh_issue_edit", &body);
        if let Err(e) = no_argv_text(&scan).and(reads_as_write(&scan)) {
            panic!("{}: {e}", scan.label());
        }
        let argv = |text: &str| body.replacen("let payload", &format!("{text} let payload"), 1);
        for (mutant, clause) in [
            (argv("let f = [\"-f\"];"), "a `-f` literal"),
            (argv("let f = [\"body=x\"];"), "a literal holding `body=`"),
        ] {
            assert_ne!(mutant, body);
            let got = no_argv_text(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
        let stderr_only = body
            .replacen("run_gh_api_write_json(", "run_gh_api_json(", 1)
            .replacen("Ok(())", "gh_output_ok(out)?; Ok(())", 1);
        let checked = body.replacen("Ok(())", "x.gh_output_ok(out)?; Ok(())", 1);
        for (mutant, clause) in [
            (stderr_only, "no `run_gh_api_write_json` call"),
            (checked, "a `gh_output_ok` in reach"),
        ] {
            assert_ne!(mutant, body);
            let got = reads_as_write(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{mutant}");
        }
    }

    /// Each REST issue write calls `timed_out_write` once, after the write. The create's raw
    /// result reaches its eviction first (which skips only `GhNotFound`), then a bare timeout
    /// is mapped with its noun; the edit re-leads the one its helper already mapped under
    /// `Changed`.
    #[test]
    fn the_rest_issue_writes_hedge_their_timeouts() {
        // `write` is the write's callee; an `evicts` row's eviction is the first call
        // named `invalidate_..`; `kind` is the `LandedWrite` variant and its noun.
        let holds = |s: &Scan, write: &str, evicts: bool, kind: (&str, &str)| {
            let reach = s.reach("timed_out_write");
            if reach.len() != 1 {
                return Err(format!(
                    "expected one `timed_out_write` in reach, found {}",
                    reach.len()
                ));
            }
            let map = reach.expect_one();
            if map.kind() != Kind::Call || !map.is_named("timed_out_write") {
                return Err("the map is not a `timed_out_write` path call".into());
            }
            if s.calls(write)
                .first()
                .is_none_or(|w| w.at().start >= map.at().start)
            {
                return Err(format!("no `{write}` before the map"));
            }
            let evictions = s
                .nodes()
                .kind(Kind::Call)
                .filter(|c| c.name().starts_with("invalidate_"));
            if evicts
                && evictions
                    .first()
                    .is_none_or(|e| e.at().start >= map.at().start)
            {
                return Err("no eviction before the map".into());
            }
            let (variant, noun) = kind;
            if !s
                .calls(&format!("LandedWrite::{variant}"))
                .iter()
                .any(|c| c.arg(0).and_then(|a| a.value()) == Some(noun))
            {
                return Err(format!("no `LandedWrite::{variant}(\"{noun}\")`"));
            }
            Ok(())
        };
        let source = include_str!("issue.rs");
        let rows = [
            (
                "gh_issue_edit",
                "run_gh_api_write_json",
                false,
                ("Saved", "issue"),
            ),
            (
                "gh_issue_create",
                "run_gh_input",
                true,
                ("Created", "issue"),
            ),
        ];
        for (name, write, evicts, kind) in rows {
            let body = crate::github::repo_meta::tests::wiring_body(source, name);
            let scan = Scan::body(&format!("issue.rs: {name}"), &body);
            if let Err(e) = holds(&scan, write, evicts, kind) {
                panic!("{}: {e}", scan.label());
            }
            let deleted = respell_first_callee(scan.label(), &body, "timed_out_write", "mapped");
            let anchor = if evicts { "invalidate_" } else { write };
            let moved = deleted.replacen(anchor, &format!("timed_out_write(); {anchor}"), 1);
            let ahead = if evicts {
                "no eviction before the map".to_string()
            } else {
                format!("no `{write}` before the map")
            };
            let noun = format!("{}(\"issue\")", kind.0);
            let mutants = [
                (
                    deleted.clone(),
                    "expected one `timed_out_write` in reach, found 0".to_string(),
                ),
                (moved, ahead),
                (
                    body.replacen("let slug =", "x.timed_out_write(); let slug =", 1),
                    "expected one `timed_out_write` in reach, found 2".to_string(),
                ),
                (
                    body.replacen("crate::forge::timed_out_write(", "e.timed_out_write(", 1),
                    "the map is not a `timed_out_write` path call".to_string(),
                ),
                (
                    body.replacen(
                        "crate::forge::timed_out_write(",
                        "crate::forge::xtimed_out_write(",
                        1,
                    ),
                    "the map is not a `timed_out_write` path call".to_string(),
                ),
                (
                    body.replacen(&noun, &format!("{}(\"issues\")", kind.0), 1),
                    format!("no `LandedWrite::{}(\"issue\")`", kind.0),
                ),
                (
                    body.replacen(&noun, "Posted(\"issue\")", 1),
                    format!("no `LandedWrite::{}(\"issue\")`", kind.0),
                ),
            ];
            for (mutant, clause) in mutants {
                assert_ne!(mutant, body);
                let got = holds(&Scan::body(scan.label(), &mutant), write, evicts, kind);
                assert_eq!(got, Err(clause), "{name}: {mutant}");
            }
        }
    }

    /// A `type:issue` search answers a repo with its tracker OFF with zero rows and no
    /// error (measured), so an empty filtered page alone can't tell "no matches" from
    /// "no tracker" — the probe's result is what decides, and a disabled tracker must
    /// still reach the typed non-retryable state rather than rendering as empty.
    #[test]
    fn an_empty_filtered_page_defers_to_the_disabled_issues_probe() {
        // Probe succeeded: the tracker exists, so empty really means no matches.
        let ok = empty_filtered_issues(Ok(())).expect("a live tracker yields an empty list");
        assert!(ok.is_empty());
        // Probe failed with gh's disabled-issues line (verbatim shape) — the typed
        // variant, not a raw Gh error the panel would show as a retryable failure.
        let disabled = empty_filtered_issues(Err(AppError::Gh(
            "the 'berkinory/GitDesktop' repository has disabled issues".into(),
        )));
        assert!(matches!(disabled, Err(AppError::IssuesDisabled)));
        // Any other probe failure propagates unchanged — never swallowed into an
        // empty list, and never relabelled as a disabled tracker.
        match empty_filtered_issues(Err(AppError::Gh("HTTP 401: Bad credentials".into()))) {
            Err(AppError::Gh(m)) => assert_eq!(m, "HTTP 401: Bad credentials"),
            Err(e) => panic!("a non-disabled failure must ride through: {e:?}"),
            Ok(_) => panic!("a failed probe must never yield an empty list"),
        }
    }

    /// `--type`/`--remove-type` are mutually exclusive on gh's grammar — a blank or
    /// absent name must switch the whole shape, never send an empty `--type` value
    /// alongside `--remove-type`.
    #[test]
    fn issue_set_type_args_switches_shape_never_sends_both() {
        let typed = issue_set_type_args("o/r", "7", Some("bug"));
        assert_eq!(
            typed,
            ["issue", "edit", "7", "--repo", "o/r", "--type", "bug"]
        );

        for cleared in [None, Some(""), Some("   ")] {
            let args = issue_set_type_args("o/r", "7", cleared);
            assert_eq!(
                args,
                ["issue", "edit", "7", "--repo", "o/r", "--remove-type"]
            );
        }
    }

    #[test]
    fn detects_the_disabled_issues_signature() {
        // The full line gh prints on a repo with issues turned off.
        assert!(is_issues_disabled(
            "the 'theBGuy/biome' repository has disabled issues"
        ));
        // Match is case-insensitive (gh capitalization can drift).
        assert!(is_issues_disabled(
            "The 'a/b' repository HAS DISABLED ISSUES"
        ));
    }

    #[test]
    fn leaves_other_gh_failures_alone() {
        assert!(!is_issues_disabled(""));
        assert!(!is_issues_disabled(
            "GraphQL: Could not resolve to a Repository with the name 'a/b'."
        ));
        assert!(!is_issues_disabled(
            "gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable"
        ));
    }

    #[test]
    fn maps_an_unknown_field_failure_to_the_gh_version_floor() {
        // gh's own output shape: the rejected field, then its known field list.
        let err = map_gh_too_old(AppError::Gh(
            "Unknown JSON field: \"issueType\"\nAvailable fields:\n  assignees\n  author".into(),
        ));
        let AppError::Gh(msg) = err else {
            panic!("expected the Gh variant");
        };
        assert_eq!(
            msg,
            "Opening issues needs GitHub CLI 2.94 or newer — this gh doesn't know the fields \
             GitDesktop requests. Update gh, then retry."
        );
    }

    #[test]
    fn leaves_unrelated_view_failures_unchanged() {
        let err = map_gh_too_old(AppError::Gh(
            "GraphQL: Could not resolve to an Issue with the number 999.".into(),
        ));
        let AppError::Gh(msg) = err else {
            panic!("expected the Gh variant");
        };
        assert_eq!(
            msg,
            "GraphQL: Could not resolve to an Issue with the number 999."
        );
        // Errors already classified upstream pass through untouched.
        assert!(matches!(
            map_gh_too_old(AppError::IssuesDisabled),
            AppError::IssuesDisabled
        ));
    }

    #[test]
    fn issue_timeline_query_selects_every_mapped_field() {
        // A dropped selection is a SILENT failure — GraphQL simply omits the field
        // and `map_timeline_node` reads it as "", so pin the contract here.
        assert!(ISSUE_TIMELINE_QUERY.contains("actor{login avatarUrl(size: 48) __typename}"));
        // 5 = CrossReferenced `source` + Connected/Disconnected `source` and
        // `subject`; MarkedAsDuplicate's `canonical` is the sixth reference and
        // selects no title. Whole fragments, so one dropped field fails too.
        for entity in ["Issue", "PullRequest"] {
            for (fields, want) in [
                ("number title url repository{nameWithOwner}", 5),
                ("number url repository{nameWithOwner}", 1),
            ] {
                let fragment = format!("... on {entity}{{{fields}}}");
                assert_eq!(
                    ISSUE_TIMELINE_QUERY.matches(&fragment).count(),
                    want,
                    "{fragment}"
                );
            }
        }
        // Connected/Disconnected map from `subject`; drop it and the event silently
        // self-references, because `source` is the issue the event sits on.
        assert_eq!(ISSUE_TIMELINE_QUERY.matches("subject{").count(), 2);
        assert!(ISSUE_TIMELINE_QUERY.contains("willCloseTarget"));
        assert!(ISSUE_TIMELINE_QUERY.contains("stateReason"));
        for item_type in [
            "LABELED_EVENT",
            "UNLABELED_EVENT",
            "ASSIGNED_EVENT",
            "UNASSIGNED_EVENT",
            "CROSS_REFERENCED_EVENT",
            "CONNECTED_EVENT",
            "DISCONNECTED_EVENT",
            "MILESTONED_EVENT",
            "DEMILESTONED_EVENT",
            "CLOSED_EVENT",
            "REOPENED_EVENT",
            "RENAMED_TITLE_EVENT",
            "PINNED_EVENT",
            "UNPINNED_EVENT",
            "LOCKED_EVENT",
            "UNLOCKED_EVENT",
            "MARKED_AS_DUPLICATE_EVENT",
            "TRANSFERRED_EVENT",
        ] {
            assert!(
                ISSUE_TIMELINE_QUERY.contains(item_type),
                "itemTypes missing {item_type}"
            );
        }
    }

    const VIEWED: &str = "octo/app";

    /// An issue or pull request node, always number 7, so only `repo` tells two apart.
    fn node(repo: &str) -> serde_json::Value {
        serde_json::json!({
            "id": format!("id-{repo}"), "number": 7, "title": "T", "state": "OPEN",
            "url": format!("https://github.com/{repo}/issues/7"),
            "repository": { "nameWithOwner": repo },
        })
    }

    /// `node` as a linked branch; a null one stays null.
    fn branch_link(node: &serde_json::Value) -> serde_json::Value {
        if node.is_null() {
            return serde_json::Value::Null;
        }
        let mut branch = serde_json::json!({ "name": "fix" });
        if let Some(repository) = node.get("repository") {
            branch["repository"] = repository.clone();
        }
        serde_json::json!({ "ref": branch })
    }

    fn answer(viewed: Option<&str>, issue: serde_json::Value) -> serde_json::Value {
        let mut repository = serde_json::json!({ "issue": issue });
        if let Some(viewed) = viewed {
            repository["nameWithOwner"] = viewed.into();
        }
        serde_json::json!({ "data": { "repository": repository } })
    }

    /// Each related list's `repo` values when every list holds `nodes`, by list name.
    fn listed_repos(
        viewed: Option<&str>,
        nodes: &[serde_json::Value],
    ) -> Vec<(&'static str, Vec<String>)> {
        let list = serde_json::json!({ "nodes": nodes });
        let links: Vec<_> = nodes.iter().map(branch_link).collect();
        let answer = answer(
            viewed,
            serde_json::json!({
                "subIssues": list, "blockedBy": list, "blocking": list,
                "closedByPullRequestsReferences": list,
                "linkedBranches": { "nodes": links },
            }),
        );
        let issues = |rows: Vec<super::RelatedIssue>| rows.into_iter().map(|r| r.repo).collect();
        let subs = parse_relations(&answer).unwrap().sub_issues;
        let deps = parse_dependencies(&answer).unwrap();
        let development = parse_development(&answer).unwrap();
        vec![
            ("subIssues", issues(subs)),
            ("blockedBy", issues(deps.blocked_by)),
            ("blocking", issues(deps.blocking)),
            (
                "closedByPullRequestsReferences",
                development.prs.into_iter().map(|p| p.repo).collect(),
            ),
            (
                "linkedBranches",
                development.branches.into_iter().map(|b| b.repo).collect(),
            ),
        ]
    }

    fn parent_repo(viewed: Option<&str>, parent: serde_json::Value) -> Option<String> {
        parse_relations(&answer(viewed, serde_json::json!({ "parent": parent })))
            .unwrap()
            .parent
            .map(|p| p.repo)
    }

    #[test]
    fn same_numbered_list_items_name_the_other_repository() {
        let lists = listed_repos(Some(VIEWED), &[node(VIEWED), node("octo/lib")]);
        for (list, repos) in lists {
            assert_eq!(repos, ["", "octo/lib"], "{list}");
        }
    }

    #[test]
    fn same_numbered_parent_names_the_other_repository() {
        assert_eq!(parent_repo(Some(VIEWED), node(VIEWED)).as_deref(), Some(""));
        assert_eq!(
            parent_repo(Some(VIEWED), node("octo/lib")).as_deref(),
            Some("octo/lib")
        );
    }

    #[test]
    fn related_repos_compare_ignoring_letter_case() {
        for (list, repos) in listed_repos(Some("Octo/App"), &[node(VIEWED)]) {
            assert_eq!(repos, [""], "{list}");
        }
        assert_eq!(
            parent_repo(Some("Octo/App"), node(VIEWED)).as_deref(),
            Some("")
        );
    }

    #[test]
    fn an_answer_without_the_viewed_name_keeps_every_repository() {
        for (list, repos) in listed_repos(None, &[node(VIEWED), node("octo/lib")]) {
            assert_eq!(repos, [VIEWED, "octo/lib"], "{list}");
        }
        assert_eq!(parent_repo(None, node(VIEWED)).as_deref(), Some(VIEWED));
    }

    #[test]
    fn blocked_by_and_blocking_each_read_their_own_list() {
        let deps = parse_dependencies(&answer(
            Some(VIEWED),
            serde_json::json!({
                "blockedBy": { "nodes": [node("octo/blocker")] },
                "blocking": { "nodes": [node("octo/blocked")] },
            }),
        ))
        .unwrap();
        let ids =
            |rows: Vec<super::RelatedIssue>| rows.into_iter().map(|r| r.id).collect::<Vec<_>>();
        assert_eq!(ids(deps.blocked_by), ["id-octo/blocker"]);
        assert_eq!(ids(deps.blocking), ["id-octo/blocked"]);
    }

    #[test]
    fn a_null_list_item_is_skipped_beside_a_real_one() {
        let lists = listed_repos(Some(VIEWED), &[serde_json::Value::Null, node("octo/lib")]);
        for (list, repos) in lists {
            assert_eq!(repos, ["octo/lib"], "{list}");
        }
    }

    #[test]
    fn a_link_without_its_branch_is_skipped_beside_a_real_one() {
        let links = [
            serde_json::json!({ "ref": null }),
            branch_link(&node("octo/lib")),
        ];
        let development = parse_development(&answer(
            Some(VIEWED),
            serde_json::json!({ "linkedBranches": { "nodes": links } }),
        ))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&development.branches).unwrap(),
            serde_json::json!([{ "name": "fix", "repo": "octo/lib" }])
        );
    }

    #[test]
    fn a_null_parent_and_an_absent_issue_read_as_empty() {
        assert_eq!(parent_repo(Some(VIEWED), serde_json::Value::Null), None);

        let absent = answer(Some(VIEWED), serde_json::Value::Null);
        let relations = parse_relations(&absent).unwrap();
        assert!(relations.parent.is_none() && relations.sub_issues.is_empty());
        assert_eq!((relations.completed, relations.total), (0, 0));
        let deps = parse_dependencies(&absent).unwrap();
        assert!(deps.blocked_by.is_empty() && deps.blocking.is_empty());
        let development = parse_development(&absent).unwrap();
        assert!(development.prs.is_empty() && development.branches.is_empty());
    }

    #[test]
    fn a_related_item_without_its_repository_fails_the_read() {
        // It must never read as the viewed repository's.
        let mut bare = node(VIEWED);
        bare.as_object_mut().unwrap().remove("repository");
        let list = serde_json::json!({ "nodes": [bare] });
        let links = serde_json::json!({ "nodes": [branch_link(&bare)] });
        let holding = |key: &str, value: &serde_json::Value| {
            answer(Some(VIEWED), serde_json::json!({ key: value }))
        };
        for (error, detail) in [
            (
                parse_relations(&holding("parent", &bare)).err(),
                "could not parse parent issue: ",
            ),
            (
                parse_relations(&holding("subIssues", &list)).err(),
                "could not parse sub-issues: ",
            ),
            (
                parse_dependencies(&holding("blocking", &list)).err(),
                "could not parse blocking: ",
            ),
            (
                parse_development(&holding("closedByPullRequestsReferences", &list)).err(),
                "could not parse linked PRs: ",
            ),
            (
                parse_development(&holding("linkedBranches", &links)).err(),
                "could not parse linked branches: ",
            ),
        ] {
            let error = error.expect(detail).to_string();
            assert!(error.contains(detail), "{error}");
        }
    }

    #[test]
    fn related_items_serialize_their_repo_as_a_string() {
        let list = serde_json::json!({ "nodes": [node("octo/lib")] });
        let answer = answer(
            Some(VIEWED),
            serde_json::json!({ "subIssues": list, "closedByPullRequestsReferences": list }),
        );
        let relations = parse_relations(&answer).unwrap();
        assert_eq!(
            serde_json::to_value(&relations.sub_issues[0]).unwrap(),
            serde_json::json!({
                "id": "id-octo/lib", "number": 7, "title": "T", "state": "OPEN",
                "url": "https://github.com/octo/lib/issues/7", "repo": "octo/lib",
            })
        );
        let development = parse_development(&answer).unwrap();
        assert_eq!(
            serde_json::to_value(&development.prs[0]).unwrap(),
            serde_json::json!({
                "number": 7, "title": "T", "state": "OPEN",
                "url": "https://github.com/octo/lib/issues/7", "repo": "octo/lib",
            })
        );
    }

    #[test]
    fn related_queries_select_each_repository() {
        for (query, lists) in [
            (RELATIONS_QUERY, &["parent{", "subIssues("][..]),
            (DEPENDENCIES_QUERY, &["blockedBy(", "blocking("][..]),
            (
                DEVELOPMENT_QUERY,
                &["closedByPullRequestsReferences(", "linkedBranches("][..],
            ),
        ] {
            let query: String = query.split_whitespace().collect();
            assert!(
                query.contains("repository(owner:$owner,name:$name){nameWithOwner"),
                "{query}"
            );
            let selected = query.matches("repository{nameWithOwner}").count();
            assert_eq!(selected, lists.len(), "{query}");
            for list in lists {
                // The first closing brace after a list's name ends its node's repository.
                let (_, rest) = query.split_once(list).expect(list);
                let fields = rest.split('}').next().unwrap();
                assert!(fields.ends_with("repository{nameWithOwner"), "{list}");
            }
        }
    }

    #[test]
    fn dependency_ref_takes_a_number_or_the_issues_own_url() {
        assert_eq!(dependency_ref(5, None).unwrap(), "5");
        for (url, want) in [
            (
                "https://github.com/octo/lib/issues/5",
                "https://github.com/octo/lib/issues/5",
            ),
            (
                "https://ghe.example-corp.com/octo/lib/issues/5",
                "https://ghe.example-corp.com/octo/lib/issues/5",
            ),
            // gh's own parser keeps dot segments, so it gets the path that was checked.
            (
                "https://github.com/x/../octo/lib/issues/5",
                "https://github.com/octo/lib/issues/5",
            ),
        ] {
            assert_eq!(dependency_ref(5, Some(url)).unwrap(), want);
        }
        for url in [
            "",
            "5",
            "https://github.com/octo/lib/issues/6",
            "https://github.com/octo/lib/issues/15",
            "https://github.com/octo/lib/issues/05",
            "https://github.com/octo/lib/pull/5",
            "http://github.com/octo/lib/issues/5",
            "https://user@github.com/octo/lib/issues/5",
            "https://user:pw@github.com/octo/lib/issues/5",
            "https://github.com/octo/lib/issues/5?a=b",
            "https://github.com/octo/lib/issues/5?",
            "https://github.com/octo/lib/issues/5#issuecomment-1",
            "https://github.com/octo/lib/issues/5/",
            "https://github.com/octo/lib/extra/issues/5",
            "https://github.com/lib/issues/5",
            "https://github.com/-octo/lib/issues/5",
            "https://github.com/octo/lib,6/issues/5",
            "https://github.com/octo/lib/issues/5,6",
            "https://git,hub.com/octo/lib/issues/5",
        ] {
            let refused = matches!(
                dependency_ref(5, Some(url)),
                Err(AppError::InvalidArgument(_))
            );
            assert!(refused, "{url:?} should be refused");
        }
    }
}
