//! The GitLab [`Forge`](super::Forge) implementation, via the `glab` CLI.
//!
//! Every operation maps GitLab's JSON onto the same neutral models the GitHub
//! panels render (`PrInfo`, `IssueDetails`, `WorkflowRun`, `ReleaseInfo`, …), so
//! the frontend stays provider-agnostic. Which features are wired up is declared
//! in `model.rs::Implemented::for_provider` — flip flags there as impls land.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, FixedOffset};

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

use crate::error::{AppError, AppResult};
use crate::forge::glab::{
    account_hostname, run_glab, run_glab_api_for_account, run_glab_api_for_host,
    run_glab_api_for_repo_host, run_glab_ex, run_glab_raw, GlabOutput, GLAB_NETWORK_TIMEOUT,
    GLAB_TIMEOUT,
};
use crate::forge::model::{
    namespace_set, Capabilities, CompletedReviewerOut, ForgeForkActivity, ForgeForkEntry,
    ForgeForkResult, ForgeRepo, ForgeRepoList, ForgeSearchList, ForgeSearchRepo, ForgeStatus,
    ForgeTimelineEventOut, ForgeUserList, ForgeUserRef, Implemented, Provider, RemoteListFilter,
};
use crate::forge::my_work::{
    merge_legs, normalize_updated_at, MyWorkItem, MyWorkLeg, MyWorkPage, MY_WORK_LIMIT,
};
use crate::forge::pr_content::{head_proof_verdict, HeadProof};
use crate::forge::session::{classify_glab_failure_for_host, mask_host_tokens, GlabFailure};
use crate::forge::Forge;
use crate::forge::{
    c_quote_label, c_quote_path, cap_readme, paren_parts, validate_owner, validate_repo_name,
    IssueCloseOutcome, IssueReopenOutcome, LandedWrite, FORK_LIST_CAP, FORK_POLL_ATTEMPTS,
    FORK_POLL_DELAY, README_CANDIDATES,
};
use crate::github::actions::{CiRunPage, RunDetail, RunFilters, RunJob, WorkflowRun};
use crate::github::issue::{IssueDetails, IssueInfo, IssueReactions, Milestone, Reaction};
use crate::github::pr::{
    comments_or_unknown, read_or_unknown, ApprovalState, CommitCommentOut, DraftCommentIn,
    ExternalReviewItem, ExternalReviewsOut, PrAuthor, PrCheckOut, PrCiStatus, PrCommitOut,
    PrDetails, PrFileOut, PrHeadRef, PrInfo, PrListLabel, PrMergeability, PrPollInfo, PrRef,
    PrStackInfo, PrStackMember, PrThreadOut, RepoLabel, ReviewSubmitOut, ReviewThreadOut,
    ReviewThreadsOut, STACKS_TIMEOUT,
};
use crate::github::release::{ReleaseAsset, ReleaseDetails, ReleaseInfo};
use crate::state::AppState;

/// Keep the summary on line one and the original detail available on line two.
fn gl_error_message(summary: &str, detail: String) -> String {
    format!("{summary}\n{detail}")
}

pub(crate) fn gl_unreadable(what: &str, detail: String) -> AppError {
    AppError::Glab(gl_error_message(
        &format!("Couldn't read {what} from GitLab."),
        detail,
    ))
}

/// GitLab via the `glab` CLI. Carries the repo's resolved host — gitlab.com or any
/// self-managed host glab is signed in to (detected via `forge::glab::known_hosts`).
pub struct GitLabForge {
    host: String,
}

impl GitLabForge {
    pub fn new(host: String) -> Self {
        Self { host }
    }
}

/// Assemble the neutral status from the `glab` probes. Pure (testable). A `Some`
/// `repo` (the project path from the origin remote) flips the integration *ready*;
/// unbuilt panels degrade to "coming soon" via the `implemented` flags.
fn gitlab_status(
    installed: bool,
    authenticated: bool,
    host: &str,
    repo: Option<String>,
    login: Option<String>,
) -> ForgeStatus {
    ForgeStatus {
        provider: Some(Provider::GitLab),
        installed,
        authenticated,
        repo,
        host: Some(host.to_string()),
        login,
        capabilities: Capabilities::for_provider(Provider::GitLab),
        implemented: Implemented::for_provider(Provider::GitLab),
        probe_error: None,
        reset_at: None,
    }
}

impl Forge for GitLabForge {
    async fn status(&self, repo_path: &str) -> AppResult<ForgeStatus> {
        // glab present on PATH?
        match run_glab_raw(None, &["--version"], GLAB_TIMEOUT).await {
            Err(AppError::GlabNotFound) => {
                return Ok(gitlab_status(false, false, &self.host, None, None));
            }
            Err(e) => return Err(e),
            Ok(_) => {}
        }
        // The runner pins `glab auth status` to the resolved repository host,
        // so authentication describes that instance rather than the default. An
        // unreachable host rejects before the login lookup, which would spend another
        // network timeout on the same outage.
        let authenticated = gitlab_auth_outcome(
            run_glab_raw(Some(repo_path), &["auth", "status"], GLAB_TIMEOUT).await,
            &self.host,
        )?;
        // The project's path (group/name), derived from the origin remote — this is
        // both how we address the glab API and what flips the integration ready.
        let repo = project_path(repo_path).await.ok();
        let login = cached_host_status_login(&self.host, repo_path).await;
        Ok(gitlab_status(true, authenticated, &self.host, repo, login))
    }
}

/// [`GitLabForge::status`]'s auth and login for every repo on `host`, with `repo`
/// unset, for the background tick. `repo_path` must be a repo whose origin pins
/// `host`: the runner addresses both probes through it. A missing glab reads as
/// not installed, so no `--version` spawn is needed. A probe that couldn't reach
/// `host` reads as unauthenticated without the login lookup: the tick takes any
/// failed probe as not ready, and a second network call would only time out again.
pub(crate) async fn host_status(repo_path: &str, host: &str) -> ForgeStatus {
    let probe = match run_glab_raw(Some(repo_path), &["auth", "status"], GLAB_TIMEOUT).await {
        Err(AppError::GlabNotFound) => return gitlab_status(false, false, host, None, None),
        probe => probe,
    };
    let Ok(authenticated) = gitlab_auth_outcome(probe, host) else {
        return gitlab_status(true, false, host, None, None);
    };
    let login = cached_host_status_login(host, repo_path).await;
    gitlab_status(true, authenticated, host, None, login)
}

/// Whether a `glab auth status` probe signs `host` in. A probe that never reached
/// `host` (a timeout, or a failure `classify_glab_failure_for_host` reads as Offline) is an
/// error, never a signed-out verdict: react-query keeps the last good status on a
/// rejection, where `false` would unmount every GitLab panel for an outage. Other
/// failures, rate limits included, read false (the session-health arms own those).
fn gitlab_auth_outcome(probe: AppResult<GlabOutput>, host: &str) -> AppResult<bool> {
    let unreachable = || {
        AppError::Glab(format!(
            "Couldn't reach {host} to check the GitLab sign-in."
        ))
    };
    match probe {
        Ok(out) if out.code == 0 => Ok(true),
        Ok(out) => {
            let combined = format!("{}\n{}", out.stdout_lossy(), out.stderr).to_lowercase();
            match classify_glab_failure_for_host(&combined, host) {
                GlabFailure::Offline => Err(unreachable()),
                GlabFailure::NotConnected | GlabFailure::RateLimited | GlabFailure::Broken => {
                    Ok(false)
                }
            }
        }
        Err(AppError::Timeout(_)) => Err(unreachable()),
        Err(e) => Err(e),
    }
}

// ── Repository listing (clone browser) ───────────────────────────────────────

#[derive(Deserialize)]
struct GlabUser {
    username: String,
}

#[derive(Deserialize)]
struct GlabNamespace {
    full_path: String,
}

/// A GitLab project as `glab api projects` returns it (field shape validated live
/// against gitlab.com). Only the fields the clone browser needs are deserialized.
#[derive(Deserialize)]
struct GlabProject {
    name: String,
    path_with_namespace: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    visibility: String,
    #[serde(default)]
    archived: bool,
    http_url_to_repo: String,
    ssh_url_to_repo: String,
    #[serde(default)]
    last_activity_at: Option<String>,
    namespace: GlabNamespace,
    #[serde(default)]
    forked_from_project: Option<serde_json::Value>,
}

fn from_glab_project(p: GlabProject) -> ForgeRepo {
    ForgeRepo {
        full_name: p.path_with_namespace,
        owner: p.namespace.full_path,
        name: p.name,
        // GitLab visibility is public | internal | private; anything but public
        // shows the lock.
        private: p.visibility != "public",
        archived: p.archived,
        fork: p.forked_from_project.is_some(),
        clone_url: p.http_url_to_repo,
        ssh_url: p.ssh_url_to_repo,
        description: p.description,
        pushed_at: p.last_activity_at,
    }
}

/// Project listing and namespace ownership must resolve the same viewer on the
/// same host. An unresolved probe answers empty (fail-open).
async fn viewer_username(host: &str) -> String {
    run_glab_api_for_account(host, &["user"], GLAB_TIMEOUT)
        .await
        .ok()
        .and_then(|o| serde_json::from_str::<GlabUser>(&o.stdout_lossy()).ok())
        .map(|u| u.username)
        .unwrap_or_default()
}

/// The signed-in GitLab user's projects, for the clone browser, via the `glab api`
/// REST escape hatch; `membership=true` = projects the user belongs to. Caps at 100
/// (`--paginate`'s multi-page output needs its own validation); ordering by activity
/// means the cap drops the least-recently-active projects, not an arbitrary 100.
pub async fn list_repos() -> AppResult<ForgeRepoList> {
    let host = account_hostname().await;
    let viewer = viewer_username(&host).await;
    let out = run_glab_api_for_account(
        &host,
        &["projects?membership=true&order_by=last_activity_at&per_page=100"],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let projects: Vec<GlabProject> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "your projects",
            format!("could not parse your GitLab projects: {e}"),
        )
    })?;
    Ok(ForgeRepoList {
        // A GitLab username IS the personal namespace's full path. Groups you own are a
        // separate namespace and aren't resolved here, so Fork still shows on those.
        owned_namespaces: namespace_set([viewer.clone()]),
        viewer,
        repos: projects.into_iter().map(from_glab_project).collect(),
    })
}

/// The viewer's owned namespaces for the Fork gate, without `list_repos`' projects
/// read. Shares [`viewer_username`] with it, including its fail-open: an unresolved
/// viewer yields an empty set rather than an error, so Fork stays offered.
pub async fn owned_namespaces() -> AppResult<Vec<String>> {
    // A GitLab username IS the personal namespace's full path. Groups you own are a
    // separate namespace and aren't resolved here, so Fork still shows on those.
    Ok(namespace_set([
        viewer_username(&account_hostname().await).await
    ]))
}

// ── My work (cross-repo inbox) ────────────────────────────────────────────────
//
// Account-scoped, across every host glab is signed in to. GitLab has no single
// "involves me" qualifier, so the inbox is five REST scopes per host — three over
// merge requests, two over issues — folded by the neutral merge.

/// Per-leg page size for the My work scopes. GitLab's REST `per_page` maxes at
/// 100, so a leg returning exactly this many is the leg's own truncation signal.
const GITLAB_MY_WORK_PER_PAGE: usize = 100;

/// The `--hostname` argv for a My work leg, or `None` when the host can't be
/// addressed safely and must be SKIPPED.
///
/// EVERY host gets the flag, gitlab.com included: with no repo cwd, an omitted
/// `--hostname` resolves to glab's CONFIGURED default — the top-level `host:` key
/// or `GITLAB_HOST` — not to gitlab.com, whatever `glab api --help` claims
/// (measured on glab 1.105: a config `host: bogus.invalid` made a bare
/// `glab api user` dial `https://bogus.invalid/api/v4/user`). A self-managed
/// default would otherwise silently return zero gitlab.com items and fetch the
/// self-managed host twice.
///
/// A `hosts:` key is config-sourced and therefore untrusted argv, and the
/// authority charset admits a leading `-` that glab would read as a flag. Such a
/// key is a config artifact, not a reachable instance — `hosts_from_config`
/// deliberately reports anchor and alias keys as hosts — so it is skipped rather
/// than failing the arm, which stays reserved for FETCH errors against a host we
/// really can address.
///
/// A PORTED value is skipped for the same reason: glab rejects it outright
/// (measured on 1.105 — `--hostname host:8443` exits with "Error parsing
/// --hostname: invalid hostname", scheme or no scheme), so it names nothing this
/// arm can reach. Rarely hit — the enumeration's own sources keep ports out (saved
/// keys are port-stripped, and a ported token target is refused rather than
/// stripped) — but the gate, the doc and the test have to agree on what a ported
/// host means, and `is_addressable_host` is the one place that rule lives, shared
/// with the token-scoping decision so the two can't disagree about reachability.
fn my_work_hostname(host: &str) -> Option<&str> {
    crate::forge::glab::is_addressable_host(host).then_some(host)
}

/// The project full path, owner and name of a GitLab web URL — the segments
/// before its `/-/` marker (`https://host/group/subgroup/proj/-/issues/5`).
///
/// `owner` is the segment immediately BEFORE the name, not the whole namespace:
/// that is the spelling `git::repo::parse_owner_host` persists on `RecentRepo`,
/// and the frontend's local-repo match compares the two. So on a nested group the
/// full path is longer than `owner/name` rejoined, by design.
fn my_work_project_from_web_url(web_url: &str) -> Option<(String, String, String)> {
    let path = crate::forge::remote_path(web_url)?;
    let (full_path, _) = path.split_once("/-/")?;
    let segs: Vec<&str> = full_path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        return None;
    }
    Some((
        full_path.to_string(),
        segs[segs.len() - 2].to_string(),
        segs[segs.len() - 1].to_string(),
    ))
}

/// Narrow one raw scope element to a wire item, or `None` when it can't address
/// anything — a record without iid, title, or a parseable project URL has no
/// usable link, so it is skipped rather than sinking the leg.
fn my_work_item_from_value(raw: &serde_json::Value, is_pull_request: bool) -> Option<MyWorkItem> {
    let number = raw.get("iid").and_then(serde_json::Value::as_u64)?;
    let title = raw
        .get("title")
        .and_then(serde_json::Value::as_str)
        .filter(|t| !t.is_empty())?
        .to_string();
    let url = raw
        .get("web_url")
        .and_then(serde_json::Value::as_str)
        .filter(|u| !u.is_empty())?
        .to_string();
    let (repo_full_name, repo_owner, repo_name) = my_work_project_from_web_url(&url)?;
    Some(MyWorkItem {
        provider: Provider::GitLab,
        number,
        title,
        is_pull_request,
        is_draft: is_pull_request
            && raw
                .get("draft")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
        repo_full_name,
        repo_owner,
        repo_name,
        // Always Some in practice — the project parse above already required a
        // parseable authority — so this only models the field's stated absence.
        host: crate::forge::remote_host(&url).unwrap_or_default(),
        url,
        updated_at: normalize_updated_at(
            raw.get("updated_at")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default(),
        ),
        author_login: raw
            .pointer("/author/username")
            .and_then(serde_json::Value::as_str)
            .filter(|l| !l.is_empty())
            .map(str::to_string),
    })
}

/// The `reviewer_username` value for the review scope, or an error when the
/// identity read came back degenerate.
///
/// A BLANK filter is not a narrow filter — GitLab drops it and answers the
/// unfiltered query (measured on gitlab.com: `scope=all&reviewer_username=` and
/// `…=%20` each returned a full 100-item page, identical to sending no filter,
/// where the real username returned 0). So an empty username would turn "awaiting
/// my review" into "every open MR I can see" and pour a page of strangers' work
/// into the inbox. `GlabUser.username` is a plain `String`, so `""` deserializes
/// happily — this is the only thing standing between that payload and the query.
fn reviewer_filter(username: &str) -> AppResult<String> {
    if username.trim().is_empty() {
        return Err(AppError::Glab(
            "GitLab did not report your username, so the review filter can't be built.".into(),
        ));
    }
    Ok(encode_query_value(username))
}

/// Fetch one My work scope and parse it into a leg. Tolerant per element (a
/// malformed record is skipped, never blanking the page), but a top-level parse
/// failure IS an error — an empty inbox and unreadable output must not look alike.
async fn my_work_leg(
    endpoint: &str,
    hostname: &str,
    is_pull_request: bool,
) -> AppResult<MyWorkLeg> {
    let out = run_glab_api_for_host(hostname, &[endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let raw: Vec<serde_json::Value> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "your work items",
            format!("could not parse your GitLab work items: {e}"),
        )
    })?;
    let capped = raw.len() >= GITLAB_MY_WORK_PER_PAGE;
    Ok(MyWorkLeg {
        items: raw
            .iter()
            .filter_map(|v| my_work_item_from_value(v, is_pull_request))
            .collect(),
        capped,
    })
}

/// Every open merge request and issue on ONE host: five scopes, since GitLab has
/// no `involves:` equivalent — MRs authored / assigned / awaiting the user's
/// review, and issues authored / assigned. The review scope needs the username
/// because `scope=all` plus `reviewer_username` is the only filter GitLab offers
/// for it.
///
/// All-or-error WITHIN the host: a half-fetched host is ambiguous in a way the
/// user can't see, so any failing leg fails this host. Whether that sinks the
/// whole column is [`gitlab_my_work`]'s call.
async fn my_work_for_host(hostname: &str) -> AppResult<Vec<MyWorkLeg>> {
    // Same network round trip as the legs below and fail-CLOSED (`?`), so it takes
    // their timeout — not the short probe timeout `viewer_username` uses, which
    // can afford to fail open.
    let out = run_glab_api_for_host(hostname, &["user"], GLAB_NETWORK_TIMEOUT).await?;
    let user: GlabUser = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "your identity",
            format!("could not read your GitLab identity: {e}"),
        )
    })?;
    // Fails this HOST rather than skipping it: the instance answered, so its items
    // are real and their loss must show up as `truncated`, not vanish silently.
    let reviewer = reviewer_filter(&user.username)?;
    let per_page = GITLAB_MY_WORK_PER_PAGE;
    // `order_by=updated_at&sort=desc` is required, not cosmetic: GitLab orders by
    // `created_at` by default (measured — two orderings of one real account
    // disagree), so a leg that fills `per_page` would drop the most recently
    // updated items, which are exactly the ones this inbox exists to surface.
    let scopes: [(String, bool); 5] = [
        (format!("merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc&per_page={per_page}"), true),
        (format!("merge_requests?scope=assigned_to_me&state=opened&order_by=updated_at&sort=desc&per_page={per_page}"), true),
        (
            format!("merge_requests?scope=all&reviewer_username={reviewer}&state=opened&order_by=updated_at&sort=desc&per_page={per_page}"),
            true,
        ),
        (format!("issues?scope=created_by_me&state=opened&order_by=updated_at&sort=desc&per_page={per_page}"), false),
        (format!("issues?scope=assigned_to_me&state=opened&order_by=updated_at&sort=desc&per_page={per_page}"), false),
    ];
    // Independent reads of one host — run them concurrently (no spawn, so they may
    // borrow) and take the FIRST error in leg order.
    let fetched = crate::forge::futures_join_all(
        scopes
            .iter()
            .map(|(endpoint, is_pull_request)| my_work_leg(endpoint, hostname, *is_pull_request)),
    )
    .await;
    fetched.into_iter().collect()
}

/// Every open merge request and issue involving the signed-in GitLab user, across
/// every host glab is signed in to.
///
/// Hosts are ISOLATED from each other: one unreachable instance must not blank a
/// healthy one's items, so a failing host is dropped and the page it would have
/// contributed is reported through `truncated` — the same flag a capped leg
/// raises, meaning "items are missing from this page". The column still errors
/// when NO host answered, so a total failure can't read as an empty inbox.
///
/// A host whose `hosts:` key isn't an addressable authority is skipped WITHOUT
/// marking truncation: such a key is a config artifact naming no reachable
/// instance ([`my_work_hostname`]), so nothing was lost.
pub async fn gitlab_my_work() -> AppResult<MyWorkPage> {
    // `account_hosts`, not `known_hosts`: the availability probe reads the same
    // enumeration, and it covers the token-only session that has no saved host.
    let hosts = crate::forge::glab::account_hosts().await;
    if hosts.is_empty() {
        return Ok(MyWorkPage::empty());
    }
    // A skipped key contributes no outcome at all — it neither answered nor
    // failed, so it can't tip either branch of the fold.
    let addressable: Vec<&str> = hosts.iter().filter_map(|h| my_work_hostname(h)).collect();
    // Isolation covers a host's FAILURE; concurrency covers its LATENCY. Serial
    // hosts stack their timeouts, so one unreachable instance (VPN down) would
    // hold every healthy host's rows behind two full network timeouts — the
    // identity call and the legs stage. `futures_join_all` preserves input order,
    // so the fold's last-error stays deterministic by host.
    let outcomes =
        crate::forge::futures_join_all(addressable.into_iter().map(my_work_for_host)).await;
    my_work_column(outcomes)
}

/// Fold the per-host outcomes into the column's one answer. Pure, so the four
/// branches are pinned by tests rather than by a live multi-host account:
/// any host answering yields a page (marked `truncated` when another was lost),
/// every ATTEMPTED host failing surfaces the last error, and no host attempted at
/// all is the same benign empty page as no GitLab configured.
fn my_work_column(outcomes: Vec<AppResult<Vec<MyWorkLeg>>>) -> AppResult<MyWorkPage> {
    let mut legs: Vec<MyWorkLeg> = Vec::new();
    let mut any_ok = false;
    let mut last_err: Option<AppError> = None;
    for outcome in outcomes {
        match outcome {
            Ok(host_legs) => {
                any_ok = true;
                legs.extend(host_legs);
            }
            Err(e) => last_err = Some(e),
        }
    }
    if !any_ok {
        return match last_err {
            Some(e) => Err(e),
            None => Ok(MyWorkPage::empty()),
        };
    }
    let mut page = merge_legs(legs, MY_WORK_LIMIT);
    // A lost host's items are missing from a page that would otherwise claim to be
    // the whole inbox — the same thing `truncated` already means for a capped leg.
    page.truncated |= last_err.is_some();
    Ok(page)
}

/// The head branch of ONE merge request, plus the project that branch lives in.
///
/// The runner resolves the instance from the repo's origin remote. A fork's
/// source project yields `""` for the head repo: this payload omits its full path,
/// and the caller's worktree gate must decline when that identity is unknown.
pub async fn pr_head_ref(repo_path: &str, number: u64) -> AppResult<PrHeadRef> {
    let path = project_path(repo_path).await?;
    let endpoint = format!("projects/{}/merge_requests/{number}", encode_project(&path));
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the merge request branch",
            format!("could not parse the MR head branch: {e}"),
        )
    })?;
    let source = value
        .get("source_project_id")
        .and_then(serde_json::Value::as_u64);
    let target = value
        .get("target_project_id")
        .and_then(serde_json::Value::as_u64);
    Ok(PrHeadRef {
        head_ref_name: value
            .get("source_branch")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
        head_repo_full_name: match (source, target) {
            (Some(s), Some(t)) if s == t => path,
            _ => String::new(),
        },
    })
}

/// The native checkout's fresh read of a merge request: its head branch and whether
/// the source project is the target's. Fork-ness is proven from both project ids, and
/// a fork's owner is its source project's full path (only a 404 there, or a source id
/// GitLab nulled, reads ownerless).
pub(crate) async fn mr_checkout_source(
    repo_path: &str,
    number: u64,
) -> AppResult<crate::git::pr_checkout::PrCheckoutSource> {
    let path = project_path(repo_path).await?;
    let endpoint = format!("projects/{}/merge_requests/{number}", encode_project(&path));
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let (head, source, target) = mr_checkout_fields(&out.stdout_lossy())?;
    let (fork, lookup) = mr_fork_routing(source, target);
    let owner = match lookup {
        Some(source) => {
            let project = format!("projects/{source}");
            let out =
                run_glab_raw(Some(repo_path), &["api", &project], GLAB_NETWORK_TIMEOUT).await?;
            source_project_owner(out.code, &out.stdout_lossy(), &out.stderr)?
        }
        None => None,
    };
    Ok(mr_checkout_source_from(head, fork, owner, number))
}

/// Whether the merge request crosses projects, and the source project whose path
/// names its owner. GitLab nulls the source id when the fork is deleted: that is a
/// cross-project MR with no owner to look up, its head ref still on the target.
fn mr_fork_routing(source: Option<u64>, target: u64) -> (bool, Option<u64>) {
    match source {
        Some(s) if s == target => (false, None),
        Some(s) => (true, Some(s)),
        None => (true, None),
    }
}

/// A GitLab source: the target project's merge-request head ref, from origin. Same-repo
/// is proven by equal project ids, so it is exactly `!fork`.
fn mr_checkout_source_from(
    head: String,
    fork: bool,
    owner: Option<String>,
    number: u64,
) -> crate::git::pr_checkout::PrCheckoutSource {
    use crate::git::pr_checkout::{FetchFrom, PrCheckoutSource, SourceRef};
    PrCheckoutSource {
        head,
        fork,
        same_repo: !fork,
        owner,
        from: FetchFrom::Remote("origin"),
        source_ref: SourceRef::MergeRequestHead(number),
    }
}

/// The checkout's fields of a merge request body: the trimmed head branch and the
/// source and target project ids. Any of them missing or unreadable refuses, so
/// fork-ness is never defaulted; only an explicit null source id reads as None.
fn mr_checkout_fields(body: &str) -> AppResult<(String, Option<u64>, u64)> {
    let what = "the merge request's branch";
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| gl_unreadable(what, format!("could not parse the merge request: {e}")))?;
    let head = value
        .get("source_branch")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| gl_unreadable(what, "the merge request has no source branch".into()))?;
    let id = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(|| gl_unreadable(what, format!("the merge request has no {key}")))
    };
    let source = match value.get("source_project_id") {
        Some(serde_json::Value::Null) => None,
        _ => Some(id("source_project_id")?),
    };
    Ok((head.to_string(), source, id("target_project_id")?))
}

/// A fork's owner from its source project read: the project's full path, or None
/// only when GitLab answered 404. Rate limits, auth and network failures stay errors.
fn source_project_owner(code: i32, stdout: &str, stderr: &str) -> AppResult<Option<String>> {
    let what = "the merge request's source project";
    if code != 0 {
        if glab_output_is_404(stderr, stdout) {
            return Ok(None);
        }
        let detail = if stderr.trim().is_empty() {
            stdout
        } else {
            stderr
        };
        return Err(AppError::Glab(gl_error_message(
            &format!("Couldn't read {what} from GitLab."),
            mask_host_tokens(detail.trim()),
        )));
    }
    let value: serde_json::Value = serde_json::from_str(stdout)
        .map_err(|e| gl_unreadable(what, format!("could not parse the project: {e}")))?;
    value
        .get("path_with_namespace")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| Some(p.to_string()))
        .ok_or_else(|| gl_unreadable(what, "the project has no path_with_namespace".into()))
}

/// The one-shot `git -c` credential entries that let a network op on a private
/// GitLab repo authenticate via glab's token — glab's token isn't in git's
/// credential store, so plain `git clone` 401s; one-shot, so no token lands in
/// config or the remote URL. Returns the `[reset, helper]` pair only when glab has
/// a stored session for `host` (a `hosts:` entry — it proves a session EXISTS, not
/// that it works; `run_git_mutating_with_creds`'s ambient fallback covers a dead
/// one); no session → empty Vec (git's ambient helpers still run). Missing glab →
/// `Err(GlabNotFound)`, keeping strict `?` clone sites fail-closed.
pub async fn clone_credential_config(clone_url: &str) -> AppResult<Vec<String>> {
    let glab = crate::agent::resolve_named(&["glab"], None)
        .await
        .ok_or(AppError::GlabNotFound)?;
    // The gate takes the BARE host (glab's `hosts:` keys are port-stripped), the KEY the
    // authority — git won't match a portless credential key against a ported request, so
    // a self-managed host on `:8443` would silently never see glab's token.
    let host = crate::forge::remote_host(clone_url).unwrap_or_else(|| "gitlab.com".to_string());
    let authority =
        crate::forge::remote_authority(clone_url).unwrap_or_else(|| "gitlab.com".to_string());
    // glab's signed-in hosts are the `hosts:` keys of its config.yml (written by
    // `glab auth login`) — the established repo signal, not a new `glab auth
    // status` probe. No entry → inject nothing; git's ambient helpers still run.
    // Gate is bare-only (our reader port-strips these keys), so a bare-registered glab
    // passes it yet serves a ported remote nothing — measured on glab 1.105:
    // `auth git-credential get` with `host=gitlab.com:8443` answers EMPTY at exit 0. Fine:
    // a ported instance needs a ported login anyway, and the funnel keeps its ambient retry.
    if !crate::forge::glab::known_hosts().await.contains(&host) {
        return Ok(Vec::new());
    }
    Ok(gitlab_credential_entries(
        &authority,
        &glab.display().to_string(),
    ))
}

/// The one-shot `-c` credential entries for a signed-in GitLab host — a
/// `[reset, helper]` pair. entry[0] SEVERS git's accumulated helper chain for this
/// URL (empty value clears the helper list per gitcredentials(7); the trailing `=`
/// is load-bearing — `-c name` without it sets boolean `true`), entry[1] installs
/// glab as the sole helper so no ambient helper can shadow it. Reset MUST come
/// first — consumers prefix `-c` pairs in Vec order. `authority` is `host[:port]`, not
/// a bare host: git matches credential keys by authority. A crafted remote can drive
/// characters git reads as config syntax through the URL parse, so an authority failing
/// [`crate::forge::is_safe_authority`] emits NOTHING — git falls back to ambient helpers
/// rather than to an injected one. Pure/format-only.
fn gitlab_credential_entries(authority: &str, glab_path: &str) -> Vec<String> {
    if !crate::forge::is_safe_authority(authority) {
        return Vec::new();
    }
    vec![
        format!("credential.https://{authority}.helper="),
        format!("credential.https://{authority}.helper=!\"{glab_path}\" auth git-credential"),
    ]
}

// ── Merge requests (read) ─────────────────────────────────────────────────────
//
// We address the project through the `glab api` REST escape hatch by its
// URL-encoded full path (GitLab accepts it in place of a numeric id), derived from
// the origin remote — the same path `status` reports as `repo`.

/// URL-encode a project's full path for use as a `glab api` project id. Only `/`
/// needs escaping for the paths GitLab allows (letters/digits/`_`/`-`/`.`).
pub(crate) fn encode_project(path: &str) -> String {
    path.replace('/', "%2F")
}

/// Percent-encode a value for safe use inside a `glab api` query string — `glab`
/// forwards the endpoint verbatim (it only encodes the path, not query values), so
/// a query-significant byte must be encoded or it corrupts the query. Shared with
/// the Bitbucket provider, hence it lives in the parent `forge` module.
use crate::forge::encode_query_value;

/// `glab api` args that send a JSON body over stdin — the form every request
/// carrying a secret uses, so the value never reaches argv. glab forwards an
/// `--input` body raw without a content type, and GitLab 415s on that, so the
/// header is ours to set.
fn json_body_args<'a>(method: &'a str, endpoint: &'a str) -> [&'a str; 8] {
    [
        "api",
        "--method",
        method,
        endpoint,
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
    ]
}

/// The project's full path (`group/name`) from the repo's origin remote.
pub(crate) async fn project_path(repo_path: &str) -> AppResult<String> {
    let url =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await?;
    project_path_from_url(&url)
}

fn project_path_from_url(url: &str) -> AppResult<String> {
    crate::forge::remote_path(url).ok_or_else(|| {
        AppError::Glab("could not determine the GitLab project from the origin remote".into())
    })
}

/// Map GitLab's MR state onto the neutral `"OPEN"/"CLOSED"/"MERGED"/"MERGING"`. Read by
/// `from_glab_mr`'s rows (the list legs request opened/closed/merged, never locked), the
/// MR detail read and `merge_state_from`; `locked` (a merge running) is never closed.
fn map_mr_state(state: &str) -> String {
    match state {
        "opened" => "OPEN".to_string(),
        "merged" => "MERGED".to_string(),
        "closed" => "CLOSED".to_string(),
        "locked" => "MERGING".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

/// Deserialize a field the provider may send as JSON `null` rather than omitting it,
/// treating a present `null` as the type's default. `#[serde(default)]` alone only
/// fills a MISSING key, so a present `null` fails the whole parse — this absorbs
/// both. Applied to every optional scalar and collection GitLab could null out.
pub(crate) fn null_to_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

/// A PR/MR's delete-source-branch flag, read from a field kept as raw JSON so a
/// non-boolean value reads as unknown instead of failing the whole detail parse.
pub(crate) fn delete_flag(raw: Option<&serde_json::Value>) -> Option<bool> {
    raw.and_then(serde_json::Value::as_bool)
}

/// A GitLab user as embedded in MR/note payloads.
#[derive(Deserialize)]
struct GlabMrUser {
    username: String,
    /// Profile image; GitLab sends `null` when unset, so coerce to "".
    #[serde(default, deserialize_with = "null_to_default")]
    avatar_url: String,
}

/// A merge request as `glab api …/merge_requests` returns it (list shape).
#[derive(Deserialize)]
struct GlabMr {
    iid: u64,
    web_url: String,
    title: String,
    target_branch: String,
    source_branch: String,
    #[serde(default)]
    draft: bool,
    state: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    labels: Vec<String>,
    #[serde(default)]
    created_at: String,
    /// The head/target projects, read through `mr_cross_repository`: differing ids,
    /// or a nulled source beside a target, mean a fork MR.
    #[serde(default)]
    source_project_id: Option<u64>,
    #[serde(default)]
    target_project_id: Option<u64>,
    /// The MR's head commit; "" when the payload omits it or sends null.
    #[serde(default, deserialize_with = "null_to_default")]
    sha: String,
}

fn from_glab_mr(m: GlabMr) -> PrInfo {
    PrInfo {
        number: m.iid,
        url: m.web_url,
        title: m.title,
        base_ref_name: m.target_branch,
        head_ref_name: m.source_branch,
        is_draft: m.draft,
        state: map_mr_state(&m.state),
        author: m.author.map(|a| PrAuthor { login: a.username }),
        labels: m
            .labels
            .into_iter()
            .map(|name| PrListLabel { name })
            .collect(),
        created_at: m.created_at,
        // Branch cleanup's merged-MR head hint; CI still queries by MR iid, never this.
        head_sha: m.sha,
        // GitLab has no stack object; chains are inferred over a whole open list
        // (see `infer_mr_stacks`), which a single MR can't do. That inference is pure
        // over rows already in hand — it has no probe to fail, so never unknown.
        stack: None,
        stack_unknown: false,
        cross_repository: mr_cross_repository(m.source_project_id, m.target_project_id),
    }
}

/// Infer stacked-MR chains from the OPEN merge requests: `(iid, source branch,
/// target branch)` in, `iid → (stack id, 1-based position, chain size)` out.
/// GitLab auto-detects a stack server-side when an MR targets another open MR's
/// source branch but exposes no stack object, so we reconstruct the same relation
/// from the list.
///
/// Only unambiguous LINEAR chains of two or more MRs are marked, and ambiguity is
/// judged per CONNECTED COMPONENT, not per link: a source branch shared by two
/// open MRs identifies no unique parent, and an MR with two open children is a
/// branching stack — GitHub disallows those, so a component containing either
/// shape is left entirely unmarked rather than re-rooted at the break (an MR
/// whose own base is ambiguous is not a stack bottom). Pure — unit-tested.
fn infer_mr_stacks(open: &[(u64, &str, &str)]) -> HashMap<u64, (String, u32, u32)> {
    let mut sources: HashMap<&str, Vec<u64>> = HashMap::new();
    for (iid, head, _) in open {
        sources.entry(*head).or_default().push(*iid);
    }

    // Candidate links join a component even when they're AMBIGUOUS — that's what
    // lets one bad link poison its whole chain instead of silently splitting it.
    let mut neighbors: HashMap<u64, Vec<u64>> = HashMap::new();
    let mut has_parent: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut children: HashMap<u64, Vec<u64>> = HashMap::new();
    let mut ambiguous: std::collections::HashSet<u64> = std::collections::HashSet::new();
    for (iid, _, base) in open {
        // The open MRs offering this target branch as their source. An MR can't be
        // its own parent (a self-targeting MR just sits on a plain branch).
        let candidates: Vec<u64> = sources
            .get(*base)
            .map(|c| c.iter().copied().filter(|p| p != iid).collect())
            .unwrap_or_default();
        for parent in &candidates {
            neighbors.entry(*iid).or_default().push(*parent);
            neighbors.entry(*parent).or_default().push(*iid);
        }
        match candidates.as_slice() {
            // No open MR owns this branch — a genuine chain bottom.
            [] => {}
            [parent] => {
                has_parent.insert(*iid);
                children.entry(*parent).or_default().push(*iid);
            }
            _ => {
                ambiguous.insert(*iid);
            }
        }
    }
    for (parent, kids) in &children {
        if kids.len() > 1 {
            ambiguous.insert(*parent);
        }
    }

    let mut result = HashMap::new();
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    // Walk components in list order so the output never depends on hash iteration.
    for (start, _, _) in open {
        if !seen.insert(*start) {
            continue;
        }
        let mut component = vec![*start];
        let mut queue = vec![*start];
        while let Some(node) = queue.pop() {
            for next in neighbors.get(&node).into_iter().flatten() {
                if seen.insert(*next) {
                    component.push(*next);
                    queue.push(*next);
                }
            }
        }
        if component.iter().any(|iid| ambiguous.contains(iid)) {
            continue;
        }
        // Unambiguous: every link is unique in both directions, so the component is
        // one chain. A component whose every MR has a parent is a cycle — no bottom,
        // nothing emitted.
        let Some(bottom) = component.iter().find(|iid| !has_parent.contains(iid)) else {
            continue;
        };
        let mut chain = vec![*bottom];
        let mut cursor = *bottom;
        // Bounded by the component: an unambiguous component can't join a cycle to a
        // parentless bottom, so this is belt-and-braces against an infinite walk.
        while chain.len() < component.len() {
            let Some([next]) = children.get(&cursor).map(Vec::as_slice) else {
                break;
            };
            cursor = *next;
            chain.push(cursor);
        }
        if chain.len() < 2 {
            continue;
        }
        let id = format!("mr-{bottom}");
        let size = chain.len() as u32;
        for (idx, iid) in chain.into_iter().enumerate() {
            result.insert(iid, (id.clone(), idx as u32 + 1, size));
        }
    }
    result
}

/// Fill each row's `stack` from the chains inferred over the SAME list. Membership
/// is only as complete as the list in hand: callers pass the first open page before
/// truncating, so later pages and merged layers remain outside inference.
/// Cross-repository rows sit out the inference entirely: their source branch lives
/// in another project, so its name says nothing about a chain in this one.
fn apply_mr_stacks(prs: &mut [PrInfo]) {
    let rows: Vec<(u64, &str, &str)> = prs
        .iter()
        .filter(|p| !p.cross_repository)
        .map(|p| (p.number, p.head_ref_name.as_str(), p.base_ref_name.as_str()))
        .collect();
    let stacks = infer_mr_stacks(&rows);
    for pr in prs.iter_mut() {
        pr.stack = stacks
            .get(&pr.number)
            .map(|(id, position, size)| PrStackInfo {
                id: id.clone(),
                position: *position,
                size: *size,
            });
    }
}

/// One MR's chain membership plus that chain's members bottom→top, for the detail
/// view. Reads the `stack` field `list_prs` already annotated onto its rows —
/// inference runs once, there. `(None, [])` when the MR isn't in the list or
/// isn't in an unambiguous chain.
fn mr_stack_from_rows(open: &[PrInfo], number: u64) -> (Option<PrStackInfo>, Vec<PrStackMember>) {
    let Some(stack) = open
        .iter()
        .find(|p| p.number == number)
        .and_then(|p| p.stack.as_ref())
    else {
        return (None, Vec::new());
    };
    let mut members: Vec<PrStackMember> = open
        .iter()
        .filter_map(|p| {
            let member = p.stack.as_ref()?;
            (member.id == stack.id).then(|| PrStackMember {
                number: p.number,
                title: p.title.clone(),
                state: p.state.to_ascii_lowercase(),
                position: member.position,
                head_ref_name: p.head_ref_name.clone(),
                base_ref_name: p.base_ref_name.clone(),
            })
        })
        .collect();
    members.sort_by_key(|m| m.position);
    (Some(stack.clone()), members)
}

// ── Server-side list filters ──────────────────────────────────────────────────
//
// GitLab's list params take one value each (`assignee_username`, `reviewer_username`,
// `author_username`) and `labels=` is an AND-of-all csv — measured on
// `merge_requests?labels=bug,nosuchlabel`, which returns nothing — so no single
// request can express an OR. A filtered list fans ONE axis group out over a leg per
// member, unions the legs, and applies the remaining groups as client-side AND
// predicates. The union argument holds: a row satisfying every group necessarily
// satisfies the fanned one, so it is in the union.
//
// The bound on that completeness is the paging horizon, not the union: each leg walks
// up to MAX_LEG_PAGES pages of FILTER_PAGE_SIZE rows, so a filtered answer is
// whole-repo complete up to 500 rows per leg. Hitting that horizon is REFUSED, never
// absorbed — the walk returns a `truncated` flag and `refuse_truncated_walk` errors
// rather than letting a page with no completeness proof pose as the answer.
// `walk_filtered_legs` owns the walk and states the guarantee in full.

/// Cap on the fanned group's MEMBER count. Deliberately not a cap on legs: states
/// multiply inside this budget rather than against it, so the same filter behaves
/// identically on the Open tab (one state) and the Closed tab (two). The popover
/// can't offer this many authors or labels at once — it's a runaway guard, not a
/// product limit.
const MAX_FILTER_MEMBERS: usize = 6;

/// Rows one leg requests per page (GitLab's `per_page` ceiling).
const FILTER_PAGE_SIZE: u32 = 100;

/// Pages one leg may walk before its horizon truncates. 5 × [`FILTER_PAGE_SIZE`] =
/// 500 rows per leg; past that a filtered answer is honestly incomplete rather than
/// unboundedly expensive.
const MAX_LEG_PAGES: u32 = 5;

/// Requests one filtered list may spend across all its legs. Below the theoretical
/// worst case (6 members × 2 states × 5 pages = 60) on purpose: the horizon rule
/// below normally stops long before this, and this is the ceiling that bounds the
/// pathological read.
const MAX_FILTER_REQUESTS: usize = 30;

/// One filtered list read: per-leg endpoint prefixes whose rows union into the page
/// (the walker appends `&page=N`), plus the axes left CLIENT-side that must then be
/// AND-ed over that union.
#[derive(Debug, PartialEq, Eq)]
struct GlFilterPlan {
    endpoints: Vec<String>,
    /// Author usernames, OR-ed together; empty means this axis isn't a predicate.
    authors: Vec<String>,
    /// Label names, OR-ed together; empty means this axis isn't a predicate.
    labels: Vec<String>,
}

/// GitLab reads these two values as MAGIC on a `labels=` filter — "no labels at all"
/// and "any label at all" — so a repo label literally named `None` or `Any` would
/// filter to the wrong rows with no error. Matched case-INSENSITIVELY because GitLab
/// does: measured on `gitdesktop-gitlab-demo`, `labels=None` and `labels=none` both
/// returned only the unlabelled MR (!13), `labels=Any` and `labels=any` both only the
/// labelled one (!1). LABELS ONLY: the username params treat these as ordinary
/// usernames (measured: `assignee_username[]=None` returned `[]`, not the unassigned
/// rows the magic would select), so guarding them would refuse a real user's name.
const GL_MAGIC_FILTER_VALUES: [&str; 2] = ["none", "any"];

/// Reject a label GitLab would read as a magic filter rather than as itself. Refusing
/// is the whole guard: the value comes from UI state, and one GitLab silently
/// reinterprets must be an error, never a quietly wrong list.
fn reject_magic_filter_value(axis: &str, value: &str) -> AppResult<()> {
    if GL_MAGIC_FILTER_VALUES
        .iter()
        .any(|magic| value.eq_ignore_ascii_case(magic))
    {
        return Err(AppError::InvalidArgument(format!(
            "GitLab reads {value:?} as a special {axis} filter (\"none\" / \"any\"), \
             so it can't be filtered on by that name"
        )));
    }
    Ok(())
}

/// Plan a filtered list read. `resource` is `merge_requests` or `issues`, `states`
/// are GitLab's own state values (the closed PR filter spans two, doubling the
/// legs), and `viewer` is the signed-in username — required only when a "mine" axis
/// is active.
///
/// The fanned group is the first ACTIVE one by priority — mine, then authors, then
/// labels — and every other active group becomes a client predicate. Priority is a
/// cost choice, not a correctness one.
///
/// `Ok(None)` means the filter narrows nothing on this surface (a review-request
/// axis on issues, say), so the caller keeps its unfiltered read. Every value is
/// percent-encoded: glab forwards an endpoint verbatim, so a raw space is an HTTP
/// 400 and a raw `&` would silently append a param. Pure.
fn plan_filtered_list(
    enc: &str,
    resource: &str,
    states: &[&str],
    is_pr: bool,
    viewer: Option<&str>,
    filter: &RemoteListFilter,
) -> AppResult<Option<GlFilterPlan>> {
    // An empty value would encode to an empty param, which GitLab reads as no
    // filter — a silent widening under an active filter badge.
    if filter
        .authors
        .iter()
        .chain(filter.labels.iter())
        .any(String::is_empty)
    {
        return Err(AppError::InvalidArgument(
            "empty author or label filter value".into(),
        ));
    }
    for label in &filter.labels {
        reject_magic_filter_value("label", label)?;
    }
    let mut mine: Vec<String> = Vec::new();
    // Issues have no reviewers, and GitLab IGNORES `reviewer_username` there rather
    // than erroring (measured: the param returns the whole list), so that leg would
    // read as no filter at all.
    let wants_mine = filter.assigned_to_me || (is_pr && filter.review_requested_me);
    if wants_mine {
        let Some(viewer) = viewer.filter(|v| !v.is_empty()) else {
            return Err(AppError::Glab(
                "could not determine the signed-in GitLab user".into(),
            ));
        };
        let user = encode_query_value(viewer);
        if filter.assigned_to_me {
            // The documented ARRAY spelling. Measured equivalent to the scalar
            // `assignee_username=` on both endpoints against `gitdesktop-gitlab-demo`:
            // open MRs {!13, !1} → [!1] (only !1 is assigned), closed issues
            // {#11, #10, #4, #3} → [#4] (only #4 is assigned), and an unassigned user
            // → [] on both. Documented form wins on a tie.
            mine.push(format!("assignee_username[]={user}"));
        }
        if is_pr && filter.review_requested_me {
            mine.push(format!("reviewer_username={user}"));
        }
    }
    let authors: Vec<String> = filter
        .authors
        .iter()
        .map(|a| format!("author_username={}", encode_query_value(a)))
        .collect();
    // One label per leg — a csv would intersect the values the UI unions.
    let labels: Vec<String> = filter
        .labels
        .iter()
        .map(|l| format!("labels={}", encode_query_value(l)))
        .collect();

    let (legs, client_authors, client_labels) = if !mine.is_empty() {
        (mine, filter.authors.clone(), filter.labels.clone())
    } else if !authors.is_empty() {
        (authors, Vec::new(), filter.labels.clone())
    } else if !labels.is_empty() {
        (labels, Vec::new(), Vec::new())
    } else {
        return Ok(None);
    };

    // Counted per STATE, so the Open tab and the Closed tab accept exactly the same
    // filters — a legs×states cap would pass a 7-author filter on Open and reject it
    // on Closed.
    if legs.len() > MAX_FILTER_MEMBERS {
        return Err(AppError::InvalidArgument(format!(
            "too many filter values: {} in one group, and the limit is {MAX_FILTER_MEMBERS}",
            legs.len()
        )));
    }
    // Every leg reads FULL pages regardless of `limit`: the client predicates can
    // drop most of a leg's rows, so a `limit`-sized page would truncate the answer
    // before the filter had finished. `limit` narrows the merged result instead.
    //
    // `order_by`/`sort` are pinned rather than inherited: newest-created-first is what
    // `leg_needs_deeper`'s displacement proof rests on, so it has to be a request the
    // walk makes, not a GitLab default it happens to enjoy. (Measured equal to the
    // default on both endpoints today; `sort=asc` flips both, so the params are live.)
    let endpoints = states
        .iter()
        .flat_map(|state| {
            legs.iter().map(move |leg| {
                format!(
                    "projects/{enc}/{resource}?state={state}&per_page={FILTER_PAGE_SIZE}\
                     &order_by=created_at&sort=desc&{leg}"
                )
            })
        })
        .collect();
    Ok(Some(GlFilterPlan {
        endpoints,
        authors: client_authors,
        labels: client_labels,
    }))
}

/// Whether a row satisfies the axes the plan left client-side. Each is an OR over
/// its own values, AND-ed with the other — the same shape the fanned group has.
///
/// The two comparisons are deliberately ASYMMETRIC, because a client predicate has
/// to reproduce what the server leg would have done: GitLab usernames are
/// case-insensitive, so the author compare folds case, while label matching is
/// name-exact, so the label compare stays byte-exact.
fn matches_client_axes(
    plan: &GlFilterPlan,
    author: Option<&PrAuthor>,
    labels: &[PrListLabel],
) -> bool {
    if !plan.authors.is_empty()
        && !author.is_some_and(|a| {
            plan.authors
                .iter()
                .any(|want| want.eq_ignore_ascii_case(&a.login))
        })
    {
        return false;
    }
    if !plan.labels.is_empty() && !labels.iter().any(|l| plan.labels.contains(&l.name)) {
        return false;
    }
    true
}

/// Whether a leg that just returned a FULL page is still worth deepening.
///
/// Deepening pays while the kept union is short of `limit`, and past that only while
/// a deeper page could still displace the cutoff row. `order_by=created_at&sort=desc`
/// documents no secondary key, so a deeper page is older-or-EQUAL at the boundary: a
/// TIE keeps the leg walking (a same-timestamp row can outrank a kept one on the id
/// tiebreak in [`sort_filtered_rows`]), and tie-heavy repos walk to the horizon: a
/// filtered list refuses there; the unfiltered closed list keeps its covered prefix,
/// with an all-tied fallback. An absent `limit` always deepens. Pure.
fn leg_needs_deeper(kept_created_at: &[&str], page_oldest: &str, limit: Option<u32>) -> bool {
    let Some(limit) = limit.map(|n| n as usize).filter(|n| *n > 0) else {
        return true;
    };
    if kept_created_at.len() < limit {
        return true;
    }
    let mut times: Vec<&str> = kept_created_at.to_vec();
    times.sort_unstable_by(|a, b| b.cmp(a));
    page_oldest >= times[limit - 1]
}

/// [`leg_needs_deeper`] over a page's REPORTED oldest timestamp, which the wire may not
/// supply: `created_at` is `#[serde(default)]` on both list shapes, so a payload omitting
/// it arrives as `""` — a value that sorts below every real cutoff and would stop the leg
/// while vouching for it. Missing or empty deepens instead, and the leg ends at the
/// horizon where [`refuse_truncated_walk`] refuses: the only honest end for a page whose
/// ordering can't be read. Pure.
fn leg_wants_deeper(page_oldest: Option<&str>, kept: &[&str], limit: Option<u32>) -> bool {
    page_oldest
        .filter(|oldest| !oldest.is_empty())
        .is_none_or(|oldest| leg_needs_deeper(kept, oldest, limit))
}

/// Order a filtered page newest-created first. GitLab's `created_at` is a
/// fixed-width ISO-8601 UTC string, so a lexicographic compare orders it
/// chronologically; the id breaks ties, so the order never depends on which leg
/// returned a row first.
fn sort_filtered_rows<T>(rows: &mut [T], key: impl Fn(&T) -> (&str, u64)) {
    rows.sort_by(|a, b| {
        let ((a_time, a_id), (b_time, b_id)) = (key(a), key(b));
        b_time.cmp(a_time).then_with(|| b_id.cmp(&a_id))
    });
}

/// Merge the legs' rows into one filtered MR page: drop rows failing the client
/// axes, dedupe by iid (the mine legs overlap whenever the viewer is both assignee
/// and reviewer), order newest-first, and truncate to `limit`.
///
/// Every surviving row is marked `stack_unknown`: chain inference reads an unfiltered
/// open page (see [`apply_mr_stacks`]) and would mis-position rows over a filtered
/// subset, so the decoration is unfetched rather than absent. Pure.
fn merge_filtered_mrs(rows: Vec<PrInfo>, plan: &GlFilterPlan, limit: Option<u32>) -> Vec<PrInfo> {
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut out: Vec<PrInfo> = rows
        .into_iter()
        .filter(|p| matches_client_axes(plan, p.author.as_ref(), &p.labels))
        .filter(|p| seen.insert(p.number))
        .map(|mut p| {
            p.stack = None;
            p.stack_unknown = true;
            p
        })
        .collect();
    sort_filtered_rows(&mut out, |p| (p.created_at.as_str(), p.number));
    if let Some(n) = limit {
        out.truncate(n as usize);
    }
    out
}

/// [`merge_filtered_mrs`] for issues — same dedupe/predicate/order/truncate, minus
/// the stack decoration issues don't carry. Pure.
fn merge_filtered_issues(
    rows: Vec<IssueInfo>,
    plan: &GlFilterPlan,
    limit: Option<u32>,
) -> Vec<IssueInfo> {
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut out: Vec<IssueInfo> = rows
        .into_iter()
        .filter(|i| matches_client_axes(plan, i.author.as_ref(), &i.labels))
        .filter(|i| seen.insert(i.number))
        .collect();
    sort_filtered_rows(&mut out, |i| (i.created_at.as_str(), i.number));
    if let Some(n) = limit {
        out.truncate(n as usize);
    }
    out
}

/// The signed-in username, fetched only when a "mine" axis needs it. Unlike the
/// read views' tolerant [`current_user_login`], an unresolvable user is an ERROR:
/// the alternative is an unnarrowed or empty list under an active filter badge.
async fn filter_viewer(
    repo_path: &str,
    filter: &RemoteListFilter,
    is_pr: bool,
) -> AppResult<Option<String>> {
    if !(filter.assigned_to_me || (is_pr && filter.review_requested_me)) {
        return Ok(None);
    }
    let username = current_user(repo_path).await?.username;
    if username.is_empty() {
        return Err(AppError::Glab(
            "could not determine the signed-in GitLab user".into(),
        ));
    }
    Ok(Some(username))
}

/// Walk every leg of a plan, page by page. Returns the rows fetched (raw — the
/// caller's merge applies the predicates, dedupe, ordering and truncation) and
/// whether any leg stopped at a CAP with rows still unread behind it.
///
/// Legs are walked BREADTH-first, one page deep across all of them before any
/// second page: a leg's later pages hold no NEWER rows, so starving another leg's
/// page 1 would drop rows newer than the ones the depth bought.
///
/// That "later pages are never newer" premise (ties included — see [`leg_needs_deeper`])
/// is the whole displacement proof, so the plan's endpoints PIN
/// `order_by=created_at&sort=desc` rather than inherit GitLab's default ordering: a
/// default this walk merely happens to agree with could change and invalidate the proof
/// silently.
///
/// Three ways a leg ends, and only the third is truncation:
/// 1. a short page — the leg is exhausted, nothing behind it;
/// 2. [`leg_needs_deeper`] says no — proven complete for this page, since everything
///    deeper is older than rows the truncation would already drop;
/// 3. the [`MAX_LEG_PAGES`] horizon or the [`MAX_FILTER_REQUESTS`] budget — rows
///    remain unread, so the answer is a partial the caller must not pass off as
///    whole-repo truth.
///
/// So the guarantee is bounded but knowable: whole-repo complete up to
/// [`MAX_LEG_PAGES`] × [`FILTER_PAGE_SIZE`] rows per leg, and the flag says when that
/// horizon actually bound.
///
/// `row` reports each mapped row's `(id, created_at, author, labels)` — the id and
/// timestamp feed the stop rule, and the author/labels let it count only rows that
/// actually survive the client axes.
///
/// `what` is the user-facing noun for the error summary ("issues"), `parse_failure` the
/// technical label in its detail line; they are adjacent `&str`s, so a swap compiles.
async fn walk_filtered_legs<R, T>(
    repo_path: &str,
    plan: &GlFilterPlan,
    limit: Option<u32>,
    what: &str,
    parse_failure: &str,
    map: impl Fn(R) -> T,
    row: impl Fn(&T) -> (u64, &str, Option<&PrAuthor>, &[PrListLabel]),
) -> AppResult<(Vec<T>, bool)>
where
    R: serde::de::DeserializeOwned,
{
    let fetch = move |url: String| async move {
        run_glab(
            Some(repo_path),
            &["api", url.as_str()],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .map(|out| out.stdout_lossy())
    };
    walk_legs_with(plan, limit, what, parse_failure, map, row, fetch).await
}

/// `glab` spawns one walk round may hold in flight at once — a cap on process-spawn
/// pressure (Windows pays per spawn), not on requests; [`MAX_FILTER_REQUESTS`] stays
/// the budget.
const MAX_CONCURRENT_LEG_FETCHES: usize = 6;

/// A truncated walk's boundary is the newest oldest non-empty timestamp of its cut
/// legs. `None` on truncation means a cut leg has no readable timestamp; an
/// untruncated walk has no boundary.
struct LegWalk<T> {
    rows: Vec<T>,
    truncated: bool,
    boundary: Option<String>,
}

/// [`walk_filtered_legs`] over any page fetcher, preserving its truncation contract.
async fn walk_legs_with<R, T, F, Fut>(
    plan: &GlFilterPlan,
    limit: Option<u32>,
    what: &str,
    parse_failure: &str,
    map: impl Fn(R) -> T,
    row: impl Fn(&T) -> (u64, &str, Option<&PrAuthor>, &[PrListLabel]),
    fetch: F,
) -> AppResult<(Vec<T>, bool)>
where
    R: serde::de::DeserializeOwned,
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    walk_legs_bounded_with(plan, limit, what, parse_failure, map, row, fetch)
        .await
        .map(|w| (w.rows, w.truncated))
}

/// Track the ordering boundary over every returned row, independent of client axes.
///
/// A round's pages are FETCHED concurrently (in chunks of [`MAX_CONCURRENT_LEG_FETCHES`])
/// but PROCESSED in endpoint order: leg N's stop rule reads the rows legs 0..N-1 kept
/// this round, so completion order must never reach it. The first error in endpoint
/// order wins, though its chunk may have spent its other spawns first.
async fn walk_legs_bounded_with<R, T, F, Fut>(
    plan: &GlFilterPlan,
    limit: Option<u32>,
    what: &str,
    parse_failure: &str,
    map: impl Fn(R) -> T,
    row: impl Fn(&T) -> (u64, &str, Option<&PrAuthor>, &[PrListLabel]),
    fetch: F,
) -> AppResult<LegWalk<T>>
where
    R: serde::de::DeserializeOwned,
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut fetched: Vec<T> = Vec::new();
    // Rows that would survive the client axes, tracked alongside the raw fetch so the
    // stop rule counts real matches rather than raw hits.
    let mut kept_ids: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut kept_times: Vec<String> = Vec::new();
    let mut requests = 0usize;
    let mut truncated = false;
    let mut active: Vec<&String> = plan.endpoints.iter().collect();
    let mut oldest_by_endpoint: std::collections::HashMap<&String, String> =
        std::collections::HashMap::new();

    for page in 1..=MAX_LEG_PAGES {
        if active.is_empty() {
            break;
        }
        let take = active.len().min(MAX_FILTER_REQUESTS - requests);
        let mut deeper: Vec<&String> = Vec::new();
        for chunk in active[..take].chunks(MAX_CONCURRENT_LEG_FETCHES) {
            let bodies = crate::forge::futures_join_all(
                chunk
                    .iter()
                    .map(|endpoint| fetch(format!("{endpoint}&page={page}"))),
            )
            .await;
            for (endpoint, body) in chunk.iter().copied().zip(bodies) {
                let body = body?;
                requests += 1;
                let raw: Vec<R> = serde_json::from_str(&body)
                    .map_err(|e| gl_unreadable(what, format!("{parse_failure}: {e}")))?;
                let exhausted = (raw.len() as u32) < FILTER_PAGE_SIZE;
                let start = fetched.len();
                fetched.extend(raw.into_iter().map(&map));
                let mut page_oldest: Option<&str> = None;
                for item in &fetched[start..] {
                    let (id, created_at, author, labels) = row(item);
                    page_oldest = Some(created_at);
                    if !created_at.is_empty() {
                        let oldest = oldest_by_endpoint
                            .entry(endpoint)
                            .or_insert_with(|| created_at.to_string());
                        if created_at < oldest.as_str() {
                            *oldest = created_at.to_string();
                        }
                    }
                    if matches_client_axes(plan, author, labels) && kept_ids.insert(id) {
                        kept_times.push(created_at.to_string());
                    }
                }
                if exhausted {
                    continue;
                }
                let kept: Vec<&str> = kept_times.iter().map(String::as_str).collect();
                // `None` is unreachable behind the exhausted-guard — a non-exhausted page
                // mapped at least FILTER_PAGE_SIZE rows, so it has a last row — but that
                // row's timestamp can still be EMPTY; leg_wants_deeper walks on both.
                if leg_wants_deeper(page_oldest, &kept, limit) {
                    deeper.push(endpoint);
                }
            }
        }
        if take < active.len() {
            // Pages we meant to read and didn't: those legs are unfinished, and the
            // budget is global so no deeper round can run.
            truncated = true;
            break;
        }
        active = deeper;
    }
    // Legs still wanting a page when the horizon ran out are truncated by definition.
    let truncated = truncated || !active.is_empty();
    let boundary = if truncated {
        active
            .iter()
            .map(|endpoint| oldest_by_endpoint.get(endpoint))
            .collect::<Option<Vec<_>>>()
            .and_then(|times| times.into_iter().max().cloned())
    } else {
        None
    };
    Ok(LegWalk {
        rows: fetched,
        truncated,
        boundary,
    })
}

/// Refuse a walk that a cap cut short, whatever it managed to collect.
///
/// Only two of [`walk_filtered_legs`]' three leg endings prove a leg gave up
/// everything it had. An EXHAUSTED leg has nothing behind it. A [`leg_needs_deeper`]
/// stop proved its unread rows are all older than the page's cutoff — and that proof
/// survives the rest of the walk, because the cutoff is the `limit`-th newest kept
/// row and keeping more rows only moves it NEWER.
///
/// A cap-stop has neither proof, and not by accident: a leg only reaches a cap while
/// `leg_needs_deeper` was still TRUE, which is exactly the state where a deeper page
/// could still hold a row that outranks the cutoff. The budget cap is blinder still — it
/// abandons legs whose page was never read, so nothing at all is known about them.
///
/// Filling `limit` is therefore NOT evidence of a correct page: one exhausted leg can
/// supply a full page of older matches while a capped leg's unread pages hold a newer
/// match that belongs above them, and the rows returned would be the wrong ones in the
/// wrong order — with the caller's more-to-come inference (a full page) reading as
/// business as usual. Refusing is the only honest answer this signal can support.
///
/// Two better fixes, both out of scope here: carry `truncated` over the wire through
/// the rows+flag carriage the unfiltered closed walk already uses (`PrListPage` via
/// `forge_pr_list_page`) so the UI can present a partial honestly, and keep each
/// unfinished leg's last-read timestamp so a page can be ACCEPTED when no unread leg
/// could displace it — the per-leg boundary proof this refusal replaces.
fn refuse_truncated_walk(truncated: bool) -> AppResult<()> {
    if truncated {
        // InvalidArgument, not Glab: the refusal is deterministic for this scope, and the
        // frontend's list retry keys on the kind to skip a re-walk that would only spend
        // another round of `glab` calls reaching the same horizon.
        return Err(AppError::InvalidArgument(format!(
            "This filter needs more of GitLab's list than GitDesktop searches ({} rows \
             per filter value). Narrow the filter to fewer values, or to more specific \
             ones, or drop one of the combined filters.",
            FILTER_PAGE_SIZE * MAX_LEG_PAGES
        )));
    }
    Ok(())
}

/// Run a plan's legs and merge them into one filtered MR page.
async fn filtered_mr_page(
    repo_path: &str,
    plan: &GlFilterPlan,
    limit: Option<u32>,
) -> AppResult<Vec<PrInfo>> {
    let (rows, truncated) = walk_filtered_legs(
        repo_path,
        plan,
        limit,
        "merge requests",
        "could not parse GitLab merge requests",
        from_glab_mr,
        |p: &PrInfo| {
            (
                p.number,
                p.created_at.as_str(),
                p.author.as_ref(),
                p.labels.as_slice(),
            )
        },
    )
    .await?;
    refuse_truncated_walk(truncated)?;
    Ok(merge_filtered_mrs(rows, plan, limit))
}

/// Run a plan's legs and merge them into one filtered issue page.
async fn filtered_issue_page(
    repo_path: &str,
    plan: &GlFilterPlan,
    limit: Option<u32>,
) -> AppResult<Vec<IssueInfo>> {
    let (rows, truncated) = walk_filtered_legs(
        repo_path,
        plan,
        limit,
        "issues",
        "could not parse GitLab issues",
        from_glab_issue,
        |i: &IssueInfo| {
            (
                i.number,
                i.created_at.as_str(),
                i.author.as_ref(),
                i.labels.as_slice(),
            )
        },
    )
    .await?;
    refuse_truncated_walk(truncated)?;
    Ok(merge_filtered_issues(rows, plan, limit))
}

/// Full, newest-created-first pages let the walker prove when deeper rows cannot
/// displace the union's cutoff. Empty client axes keep every row.
fn plan_unfiltered_states(enc: &str, resource: &str, states: &[&str]) -> GlFilterPlan {
    GlFilterPlan {
        endpoints: states
            .iter()
            .map(|state| {
                format!(
                    "projects/{enc}/{resource}?state={state}&per_page={FILTER_PAGE_SIZE}\
                     &order_by=created_at&sort=desc"
                )
            })
            .collect(),
        authors: Vec::new(),
        labels: Vec::new(),
    }
}

/// Offset pages can repeat an iid; dedupe before ordering the union.
/// Closed rows keep their known-absent stack decoration.
fn merge_unfiltered_closed(rows: Vec<PrInfo>) -> Vec<PrInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<PrInfo> = rows.into_iter().filter(|p| seen.insert(p.number)).collect();
    sort_filtered_rows(&mut out, |p| (p.created_at.as_str(), p.number));
    out
}

/// Maximum union size at the horizon, before dropping the uncovered timestamp suffix.
const UNFILTERED_CLOSED_HORIZON: u32 = MAX_LEG_PAGES * FILTER_PAGE_SIZE;

/// An absent limit preserves one full page per state for audit coverage. Explicit
/// limits deepen within the walk's horizon, returning its covered prefix on a cap.
///
/// Cut legs bound the prefix to rows strictly newer than their newest oldest timestamp.
/// Known limit: an all-tied cut keeps the pre-drop prefix so the page never empties.
/// The flag reports a page short of its requested limit because the horizon cut it.
async fn unfiltered_closed_with<F, Fut>(
    enc: &str,
    states: &[&str],
    limit: Option<u32>,
    fetch: F,
) -> AppResult<(Vec<PrInfo>, bool)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let plan = plan_unfiltered_states(enc, "merge_requests", states);
    let Some(n) = limit else {
        let bodies = crate::forge::futures_join_all(plan.endpoints.into_iter().map(fetch)).await;
        let mut rows = Vec::new();
        for body in bodies {
            let mrs: Vec<GlabMr> = serde_json::from_str(&body?).map_err(|e| {
                gl_unreadable(
                    "merge requests",
                    format!("could not parse GitLab merge requests: {e}"),
                )
            })?;
            rows.extend(mrs.into_iter().map(from_glab_mr));
        }
        return Ok((merge_unfiltered_closed(rows), false));
    };
    let walk = walk_legs_bounded_with(
        &plan,
        Some(n.max(1)),
        "merge requests",
        "could not parse GitLab merge requests",
        from_glab_mr,
        |p: &PrInfo| {
            (
                p.number,
                p.created_at.as_str(),
                p.author.as_ref(),
                p.labels.as_slice(),
            )
        },
        fetch,
    )
    .await?;
    let mut rows = merge_unfiltered_closed(walk.rows);
    let cap = if walk.truncated {
        let boundary = walk.boundary.ok_or_else(|| {
            gl_unreadable(
                "merge requests",
                "could not order GitLab merge requests at the read horizon: created_at missing"
                    .into(),
            )
        })?;
        let covered = rows
            .iter()
            .take_while(|p| p.created_at.as_str() > boundary.as_str())
            .count();
        let cap = n.min(UNFILTERED_CLOSED_HORIZON) as usize;
        let kept = covered.min(cap);
        if kept == 0 {
            cap
        } else {
            kept
        }
    } else {
        n as usize
    };
    rows.truncate(cap);
    let capped = walk.truncated && rows.len() < n as usize;
    Ok((rows, capped))
}

/// The signed-in user's merge requests for this repo. `state` is `"open"`,
/// `"closed"` (closed **and** merged, matching GitHub's Closed tab), `"merged"`, or
/// `"unmerged"` (closed without merging). GitLab splits closed and merged into
/// separate server states, so every non-open read walks each state on its own page
/// budget and merges newest-first; see [`mr_list_states`] for the mapping.
///
/// A non-empty `filter` narrows the list SERVER-side instead, through the leg fan-out
/// described above [`plan_filtered_list`]; an absent, empty, or GitLab-inexpressible
/// one keeps the unfiltered read below unchanged.
///
/// The flag reports a horizon-shortened unfiltered page, including an open walk.
/// A filtered walk refuses truncation and always reports false.
pub async fn list_prs_page(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    filter: Option<&RemoteListFilter>,
) -> AppResult<(Vec<PrInfo>, bool)> {
    let enc = encode_project(&project_path(repo_path).await?);
    let states = mr_list_states(state)?;
    if let Some(filter) = filter.filter(|f| !f.is_empty()) {
        let viewer = filter_viewer(repo_path, filter, true).await?;
        if let Some(plan) = plan_filtered_list(
            &enc,
            "merge_requests",
            states,
            true,
            viewer.as_deref(),
            filter,
        )? {
            return Ok((filtered_mr_page(repo_path, &plan, limit).await?, false));
        }
    }
    unfiltered_mr_page_with(&enc, state, states, limit, |url: String| async move {
        run_glab(Some(repo_path), &["api", &url], GLAB_NETWORK_TIMEOUT)
            .await
            .map(|out| out.stdout_lossy())
    })
    .await
}

/// The PR-list state's GitLab server states. `locked` is never requested: GitLab's
/// `state=closed` omits locked MRs, so a transiently locked MR (which
/// [`map_mr_state`] renders as MERGING) is absent from the unmerged list by design.
fn mr_list_states(state: &str) -> AppResult<&'static [&'static str]> {
    match state {
        "open" => Ok(&["opened"]),
        "closed" => Ok(&["closed", "merged"]),
        "merged" => Ok(&["merged"]),
        "unmerged" => Ok(&["closed"]),
        other => Err(AppError::InvalidArgument(format!(
            "unknown PR state filter: {other}"
        ))),
    }
}

/// The unfiltered list read behind [`list_prs_page`], over an injected fetch. Every
/// state except open takes the per-state walk: [`open_mrs_with`] hardcodes
/// `state=opened`, so it must stay reachable from "open" alone.
async fn unfiltered_mr_page_with<F, Fut>(
    enc: &str,
    state: &str,
    states: &[&str],
    limit: Option<u32>,
    fetch: F,
) -> AppResult<(Vec<PrInfo>, bool)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    if state != "open" {
        return unfiltered_closed_with(enc, states, limit, fetch).await;
    }
    open_mrs_with(enc, limit, fetch).await
}

/// Offset pages retain server order; only explicit limits above one page deepen.
/// Rows dedupe on `key` (first sighting wins) as they arrive, and the walk counts
/// unique rows: a row that shifts between offset pages repeats, so a raw count
/// would stop one page short. It ends at `limit` unique rows, a short page, or the
/// horizon, and reports capped only for a full horizon still short of `limit`.
async fn unfiltered_pages_with<R, F, Fut>(
    endpoint: &str,
    limit: u32,
    what: &str,
    parse_failure: &str,
    key: impl Fn(&R) -> u64,
    fetch: F,
) -> AppResult<(Vec<R>, bool)>
where
    R: serde::de::DeserializeOwned,
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    let mut short_page = false;
    for page in 1..=MAX_LEG_PAGES {
        let body = fetch(format!("{endpoint}&page={page}")).await?;
        let page_rows: Vec<R> = serde_json::from_str(&body)
            .map_err(|e| gl_unreadable(what, format!("{parse_failure}: {e}")))?;
        short_page = page_rows.len() < FILTER_PAGE_SIZE as usize;
        rows.extend(page_rows.into_iter().filter(|r| seen.insert(key(r))));
        if short_page || rows.len() >= limit as usize {
            break;
        }
    }
    let capped = !short_page && rows.len() < limit as usize;
    Ok((rows, capped))
}

/// Inference reads the first page in full at every limit, the rows the MR view's
/// single-page read infers from, so a chain never differs between list and detail.
/// Rows past it are marked `stack_unknown`.
async fn open_mrs_with<F, Fut>(
    enc: &str,
    limit: Option<u32>,
    fetch: F,
) -> AppResult<(Vec<PrInfo>, bool)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let (mrs, capped) = if let Some(n) = limit.filter(|n| *n > FILTER_PAGE_SIZE) {
        let endpoint = format!(
            "projects/{enc}/merge_requests?state=opened&per_page={FILTER_PAGE_SIZE}&order_by=created_at&sort=desc"
        );
        unfiltered_pages_with(
            &endpoint,
            n,
            "merge requests",
            "could not parse GitLab merge requests",
            |mr: &GlabMr| mr.iid,
            fetch,
        )
        .await?
    } else {
        let endpoint = format!("projects/{enc}/merge_requests?state=opened&per_page=100");
        let body = fetch(endpoint).await?;
        let mrs: Vec<GlabMr> = serde_json::from_str(&body).map_err(|e| {
            gl_unreadable(
                "merge requests",
                format!("could not parse GitLab merge requests: {e}"),
            )
        })?;
        (mrs, false)
    };
    let mut prs: Vec<PrInfo> = mrs.into_iter().map(from_glab_mr).collect();
    // Truncation must follow inference so an omitted child still decorates its parent.
    let first_page = prs.len().min(FILTER_PAGE_SIZE as usize);
    let (inferred, beyond) = prs.split_at_mut(first_page);
    apply_mr_stacks(inferred);
    for pr in beyond {
        pr.stack = None;
        pr.stack_unknown = true;
    }
    if let Some(n) = limit {
        prs.truncate(n as usize);
    }
    Ok((prs, capped))
}

/// [`list_prs_page`] without its cap flag, for callers that read rows only.
pub async fn list_prs(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    filter: Option<&RemoteListFilter>,
) -> AppResult<Vec<PrInfo>> {
    list_prs_page(repo_path, state, limit, filter)
        .await
        .map(|(rows, _)| rows)
}

/// Open MRs whose source branch is `head` — the ComparePanel duplicate probe,
/// mirroring `gh_prs_for_branch` (lets the UI offer "View merge request" instead
/// of "Create" once one already exists). The branch lands in a query VALUE, which
/// glab does not URL-encode — encode it here so a `/`- or `&`-bearing branch name
/// can't split the query into silently-unfiltered results.
pub async fn prs_for_branch(repo_path: &str, head: &str) -> AppResult<Vec<PrInfo>> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!(
        "projects/{enc}/merge_requests?source_branch={}&state=opened&per_page={SOURCE_BRANCH_PAGE}",
        encode_query_value(head)
    );
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let mrs: Vec<GlabMr> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "merge requests",
            format!("could not parse GitLab merge requests: {e}"),
        )
    })?;
    Ok(mrs.into_iter().map(from_glab_mr).collect())
}

/// The fork fields of `projects/<origin>`: this project's id, and the parent embed GitLab
/// sends for a fork (null otherwise), read loosely so its own shape is checked below.
#[derive(Deserialize)]
struct GlabForkIds {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    forked_from_project: Option<serde_json::Value>,
    /// Sent only for a fork, which keeps it when the parent embed is withheld from an
    /// account that can't read the parent. Only its presence is read, so any shape parses.
    #[serde(default)]
    mr_default_target_self: Option<serde_json::Value>,
}

/// An MR row of the parent-scope read, every field tolerant so one odd row is dropped
/// alone; a row without an `iid` or a `source_project_id` can't be shown as this fork's.
#[derive(Deserialize)]
struct GlabParentMr {
    #[serde(default)]
    iid: Option<u64>,
    #[serde(default, deserialize_with = "null_to_default")]
    web_url: String,
    #[serde(default, deserialize_with = "null_to_default")]
    title: String,
    #[serde(default, deserialize_with = "null_to_default")]
    draft: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    source_branch: String,
    #[serde(default)]
    source_project_id: Option<u64>,
}

/// A fork's `(own id, parent id, parent full path)`: `Ok(None)` when origin is not a fork, an
/// `Err` when this project's id or the parent's id or path is missing, or when a fork's
/// parent embed is absent or null (a parent this account can't read). Pure.
fn gl_fork_parent(project: &GlabForkIds) -> AppResult<Option<(u64, u64, String)>> {
    let Some(parent) = project
        .forked_from_project
        .as_ref()
        .filter(|v| !v.is_null())
    else {
        if project
            .mr_default_target_self
            .as_ref()
            .is_some_and(|v| !v.is_null())
        {
            return Err(AppError::Glab(
                "Couldn't read which project this fork was forked from.".into(),
            ));
        }
        return Ok(None);
    };
    let parent_id = parent.get("id").and_then(serde_json::Value::as_u64);
    let parent_path = parent
        .get("path_with_namespace")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty());
    match (project.id, parent_id, parent_path) {
        (Some(own), Some(id), Some(path)) => Ok(Some((own, id, path.to_string()))),
        _ => Err(AppError::Glab(
            "Couldn't read which project this fork was forked from.".into(),
        )),
    }
}

/// Rows per page of the `source_branch` merge request reads.
pub(crate) const SOURCE_BRANCH_PAGE: usize = 100;

/// Open MRs in the project origin was forked from whose source branch is `head` on THIS
/// fork. Not a fork: none.
pub(crate) async fn parent_open_mrs(
    repo_path: &str,
    head: &str,
) -> AppResult<crate::forge::ScopeRead> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let project: GlabForkIds = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the project",
            format!("could not parse the GitLab project: {e}"),
        )
    })?;
    let Some((own_id, parent_id, parent_path)) = gl_fork_parent(&project)? else {
        return Ok(crate::forge::ScopeRead::default());
    };
    let endpoint = format!(
        "projects/{parent_id}/merge_requests?source_branch={}&state=opened&per_page={SOURCE_BRANCH_PAGE}",
        encode_query_value(head)
    );
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let rows: Vec<serde_json::Value> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "merge requests",
            format!("could not parse GitLab merge requests: {e}"),
        )
    })?;
    Ok(parent_scope_read(rows, own_id, head, &parent_path))
}

/// The parent scope from the rows one read answered: incomplete when the RAW page filled
/// or a row was dropped as unreadable. Pure.
fn parent_scope_read(
    rows: Vec<serde_json::Value>,
    own_id: u64,
    head: &str,
    parent_path: &str,
) -> crate::forge::ScopeRead {
    let raw = rows.len();
    let (kept, dropped) = fork_mr_rows(rows, own_id, head, parent_path);
    crate::forge::ScopeRead::paged(kept, raw, SOURCE_BRANCH_PAGE).dropping(dropped, || {
        gl_unreadable(
            "merge requests",
            format!("could not parse {dropped} of the GitLab merge request rows"),
        )
    })
}

/// The parent scope's rows: headed on `head` and sourced from the fork whose project id is
/// `own_id`, so another fork's same-named branch never counts. Also returns how many rows
/// wouldn't parse, carried no `source_project_id` key, or were this fork's without an
/// `iid` or a source branch. A null `source_project_id` is skipped uncounted: a deleted
/// source project's. Pure.
fn fork_mr_rows(
    rows: Vec<serde_json::Value>,
    own_id: u64,
    head: &str,
    parent_path: &str,
) -> (Vec<crate::forge::RemoteBranchPull>, usize) {
    let mut dropped = 0;
    let mut kept = Vec::new();
    for row in rows {
        if row.get("source_project_id").is_none() {
            dropped += 1;
            continue;
        }
        let Ok(m) = serde_json::from_value::<GlabParentMr>(row) else {
            dropped += 1;
            continue;
        };
        if m.source_project_id != Some(own_id) {
            continue;
        }
        if m.source_branch.is_empty() {
            dropped += 1;
            continue;
        }
        if m.source_branch != head {
            continue;
        }
        let Some(number) = m.iid else {
            dropped += 1;
            continue;
        };
        kept.push(crate::forge::RemoteBranchPull {
            number,
            title: m.title,
            url: m.web_url,
            is_draft: m.draft,
            scope: crate::forge::PullScope::Parent,
            repo: parent_path.to_string(),
        });
    }
    (kept, dropped)
}

#[cfg(test)]
mod remote_branch_pull_tests {
    use super::*;
    use serde_json::json;

    fn parent_of(body: serde_json::Value) -> AppResult<Option<(u64, u64, String)>> {
        gl_fork_parent(&serde_json::from_value(body).unwrap())
    }

    /// Not a fork is none; a fork missing its own id, the parent's id or the parent's path
    /// is an `Err`, so the scope reads unchecked, never empty.
    #[test]
    fn gl_fork_parent_is_unknown_without_ids() {
        assert_eq!(
            parent_of(
                json!({"id": 7, "forked_from_project": {"id": 3, "path_with_namespace": "up/proj"}})
            )
            .unwrap(),
            Some((7, 3, "up/proj".to_string()))
        );
        assert_eq!(parent_of(json!({"id": 7})).unwrap(), None);
        assert_eq!(
            parent_of(json!({"id": 7, "forked_from_project": null})).unwrap(),
            None
        );
        for body in [
            json!({"id": 7, "forked_from_project": {"path_with_namespace": "up/proj"}}),
            json!({"id": 7, "forked_from_project": {"id": "3", "path_with_namespace": "up/proj"}}),
            json!({"id": 7, "forked_from_project": {"id": 3}}),
            json!({"id": 7, "forked_from_project": {"id": 3, "path_with_namespace": ""}}),
            json!({"forked_from_project": {"id": 3, "path_with_namespace": "up/proj"}}),
            json!({"id": 7, "forked_from_project": {}}),
        ] {
            assert!(
                matches!(parent_of(body.clone()), Err(AppError::Glab(_))),
                "{body}"
            );
        }
    }

    /// GitLab withholds the parent embed from an account that can't read the parent but
    /// still sends the fork-only `mr_default_target_self`, so that shape is unknown, never
    /// "not a fork"; with neither key the project is not a fork.
    #[test]
    fn a_fork_with_an_unreadable_parent_is_unknown() {
        for body in [
            json!({"id": 7, "mr_default_target_self": false}),
            json!({"id": 7, "mr_default_target_self": true, "forked_from_project": null}),
            json!({"id": 7, "mr_default_target_self": "false"}),
            json!({"id": 7, "mr_default_target_self": 0}),
        ] {
            assert!(
                matches!(parent_of(body.clone()), Err(AppError::Glab(_))),
                "{body}"
            );
        }
        assert_eq!(
            parent_of(json!({"id": 7, "mr_default_target_self": false,
                "forked_from_project": {"id": 3, "path_with_namespace": "up/proj"}}))
            .unwrap(),
            Some((7, 3, "up/proj".to_string()))
        );
        assert_eq!(parent_of(json!({"id": 7})).unwrap(), None);
        assert_eq!(
            parent_of(json!({"id": 7, "mr_default_target_self": null})).unwrap(),
            None
        );
    }

    /// The parent scope keeps only this fork's rows on the branch; another fork's
    /// same-named branch, another branch and a row without a source project are skipped,
    /// and a row that won't parse, or is this fork's without an `iid` or a source branch,
    /// is counted.
    #[test]
    fn fork_mr_rows_keep_only_this_forks_rows() {
        let row = |iid: u64, source: serde_json::Value, branch: &str| {
            json!({"iid": iid, "web_url": format!("https://gitlab.com/up/proj/-/merge_requests/{iid}"),
                "title": format!("t{iid}"), "draft": iid == 2, "source_branch": branch,
                "source_project_id": source})
        };
        let rows = vec![
            row(1, json!(7), "feat"),
            row(2, json!(7), "feat"),
            row(3, json!(8), "feat"),
            row(4, json!(7), "other"),
            row(5, json!(null), "feat"),
            json!({"web_url": "x", "source_branch": "feat", "source_project_id": 7}),
            json!({"iid": "6", "source_branch": "feat", "source_project_id": 7}),
            json!("not a row"),
            row(7, json!(7), ""),
            json!({"iid": 8, "source_branch": null, "source_project_id": 7}),
            json!({"iid": 9, "source_project_id": 7}),
            json!({"iid": 10, "source_project_id": 8}),
            row(11, json!(null), ""),
            json!({"iid": 12, "web_url": "x", "source_branch": "feat"}),
        ];
        let (kept, dropped) = fork_mr_rows(rows, 7, "feat", "up/proj");
        let numbers: Vec<u64> = kept.iter().map(|r| r.number).collect();
        assert_eq!(numbers, [1, 2]);
        // No iid, an unparsable iid, not a row, three of this fork's without a branch, and
        // a row with no `source_project_id` key (a null one is a deleted source: skipped).
        assert_eq!(dropped, 7);
        let (_, clean) = fork_mr_rows(vec![row(1, json!(7), "feat")], 7, "feat", "up/proj");
        assert_eq!(clean, 0);
        assert!(kept
            .iter()
            .all(|r| r.scope == crate::forge::PullScope::Parent && r.repo == "up/proj"));
        assert!(!kept[0].is_draft && kept[1].is_draft);
        assert_eq!(kept[0].url, "https://gitlab.com/up/proj/-/merge_requests/1");
    }

    /// A full page of other forks' rows keeps no item and leaves the scope incomplete: the
    /// page is judged on the raw rows.
    #[test]
    fn a_full_parent_page_of_other_forks_is_incomplete() {
        let rows = |n: usize| -> Vec<serde_json::Value> {
            (1..=n as u64)
                .map(|iid| json!({"iid": iid, "source_branch": "feat", "source_project_id": 8}))
                .collect()
        };
        let read = parent_scope_read(rows(SOURCE_BRANCH_PAGE), 7, "feat", "up/proj");
        assert!(read.rows.is_empty());
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first 100 matches."),
            "{:?}",
            read.incomplete
        );
        let short = parent_scope_read(rows(SOURCE_BRANCH_PAGE - 1), 7, "feat", "up/proj");
        assert!(short.incomplete.is_none());
        let unreadable = parent_scope_read(vec![json!(42)], 7, "feat", "up/proj");
        assert!(matches!(unreadable.incomplete, Some(AppError::Glab(_))));
    }
}

/// Map a GitLab GraphQL `PipelineStatusEnum` (the MR head pipeline's status) onto the
/// neutral list-row CI signal. SKIPPED counts as passing (nothing to run, not a
/// failure); CANCELED is neutral — a finished pipeline with no verdict, never a
/// failure (the checks panel derives per-job, so a job that failed before the cancel
/// still reads failed there); CANCELING is still running, so its verdict is still
/// forming → pending. Everything else unrecognized or in-flight → pending, never a
/// false green. Null/absent pipeline → none. Case-insensitive.
fn pipeline_status_to_ci(status: Option<&str>) -> String {
    match status.map(|s| s.trim().to_ascii_uppercase()) {
        None => "none".to_string(),
        Some(s) if s.is_empty() => "none".to_string(),
        Some(s) => match s.as_str() {
            "SUCCESS" | "SKIPPED" => "passing",
            "FAILED" => "failing",
            "CANCELED" => "neutral",
            _ => "pending",
        }
        .to_string(),
    }
}

/// Parse `(host, full_path)` from a GitLab MR web url of the shape
/// `https://<host>/<group>[/<sub>…]/<project>/-/merge_requests/<iid>`. The full path is
/// every segment between the host and the `/-/merge_requests/` marker — GitLab groups
/// nest arbitrarily deep, so this is not fixed at two segments. Each segment is
/// strict-validated (`[A-Za-z0-9._-]+`, never `-`-prefixed) so it can't inject a glab
/// flag or break out of the GraphQL variable. Anything not matching → Err.
fn parse_mr_url_project(url: &str) -> AppResult<(String, String)> {
    let host = crate::forge::remote_host(url)
        .ok_or_else(|| AppError::InvalidArgument(format!("not an MR url: {url}")))?;
    let after = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = after.split_once('/').map(|(_, p)| p).unwrap_or("");
    // The project full path is everything before the `/-/merge_requests/` marker.
    let Some((full_path, _)) = path.split_once("/-/merge_requests/") else {
        return Err(AppError::InvalidArgument(gl_error_message(
            "Couldn't make sense of the merge request link.",
            format!("could not parse project path from MR url: {url}"),
        )));
    };
    let segments: Vec<&str> = full_path.split('/').collect();
    let valid_seg = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if segments.len() < 2 || !segments.iter().all(|s| valid_seg(s)) {
        return Err(AppError::InvalidArgument(gl_error_message(
            "Couldn't make sense of the merge request link.",
            format!("could not parse project path from MR url: {url}"),
        )));
    }
    Ok((host, full_path.to_string()))
}

/// The MR CI rollup for a set of iids in ONE project, keyed by number. GitLab's
/// GraphQL exposes each MR's `headPipeline.status` as a precomputed enum, so one
/// batched call per ≤50-iid chunk suffices — no N+1. `sample_url` (any MR web url
/// from the same page) fixes the host + project full path; `fullPath` rides as a
/// GraphQL variable, iids are digits-only and embedded as quoted strings (`[ID!]`).
/// A chunk that errors or won't parse is omitted (its rows show no icon); only a read
/// whose every chunk failed errors (see [`crate::github::pr::ci_list_outcome`]). The
/// sample URL supplies the explicitly pinned instance; the repository argument is
/// retained for the dispatcher's existing signature.
pub async fn pr_list_ci(
    _repo_path: &str,
    iids: Vec<u64>,
    sample_url: &str,
) -> AppResult<Vec<PrCiStatus>> {
    if iids.is_empty() {
        return Ok(Vec::new());
    }
    let (host, full_path) = parse_mr_url_project(sample_url)?;

    let mut result: Vec<PrCiStatus> = Vec::with_capacity(iids.len());
    let mut succeeded = 0;
    let mut last_failure = None;
    for chunk in iids.chunks(50) {
        // Safe to interpolate: iids are u64 (digits only). fullPath rides as a
        // GraphQL variable, never interpolated.
        let iid_list = chunk
            .iter()
            .map(|i| format!("\"{i}\""))
            .collect::<Vec<_>>()
            .join(",");
        let query = format!(
            "query($path:ID!){{ project(fullPath: $path){{ mergeRequests(iids: [{iid_list}]){{ nodes{{ iid headPipeline{{ status }} }} }} }} }}"
        );
        let query_arg = format!("query={query}");
        let path_arg = format!("path={full_path}");
        let args = ["graphql", "-f", &query_arg, "-f", &path_arg];
        let out = match run_glab_api_for_repo_host(&host, &args, GLAB_NETWORK_TIMEOUT).await {
            Ok(out) => out,
            Err(e) => {
                last_failure = Some(e);
                continue;
            }
        };
        let value = match serde_json::from_str::<serde_json::Value>(&out.stdout_lossy()) {
            Ok(value) => value,
            Err(e) => {
                last_failure = Some(gl_unreadable("the pipeline status", e.to_string()));
                continue;
            }
        };
        let Some(nodes) = value
            .pointer("/data/project/mergeRequests/nodes")
            .and_then(|v| v.as_array())
        else {
            last_failure = Some(gl_unreadable(
                "the pipeline status",
                "the response carried no merge requests".to_string(),
            ));
            continue;
        };
        succeeded += 1;
        for node in nodes {
            // iid comes back as a STRING; parse it back to a number for the neutral key.
            let Some(iid) = node
                .pointer("/iid")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok())
            else {
                continue;
            };
            // A null headPipeline (no pipeline for this MR) → none.
            let status = node
                .pointer("/headPipeline/status")
                .and_then(|s| s.as_str());
            result.push(PrCiStatus {
                number: iid,
                ci_status: pipeline_status_to_ci(status),
            });
        }
    }
    crate::github::pr::ci_list_outcome(result, succeeded, last_failure)
}

/// Map a GitLab MR's list state onto the neutral poll state the notification poller
/// expects. Unlike [`map_mr_state`], `locked` here maps to `OPEN`: on the poll surface
/// a locked MR is a transient mid-merge state (still an open PR), and mapping it closed
/// would fire a spurious "closed" notification each time GitLab locks the MR to merge it.
fn map_mr_poll_state(state: &str) -> String {
    match state {
        "opened" | "locked" => "OPEN".to_string(),
        "merged" => "MERGED".to_string(),
        "closed" => "CLOSED".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

/// A merge request as the poll endpoint returns it. `sha` is the FULL 40-char head
/// commit; the list carries no pipeline/approval state (v1 poll limitation).
#[derive(Deserialize)]
struct GlabPollMr {
    iid: u64,
    web_url: String,
    title: String,
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    sha: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default)]
    source_branch: String,
    #[serde(default)]
    target_branch: String,
    #[serde(default, deserialize_with = "null_to_default")]
    created_at: String,
}

fn from_glab_poll_mr(m: GlabPollMr) -> PrPollInfo {
    PrPollInfo {
        number: m.iid,
        title: m.title,
        url: m.web_url,
        state: map_mr_poll_state(&m.state),
        is_draft: m.draft,
        author: m.author.map(|a| a.username).unwrap_or_default(),
        // The list response carries neither an approval decision nor a pipeline
        // rollup, so the poller's checks/review branches never fire for GitLab (v1).
        review_decision: String::new(),
        checks_state: String::new(),
        checks_unconfirmed: false,
        head_sha: m.sha,
        // The new-comment / new-review / review-requested detectors are GitHub-only
        // in v1 — the MR list carries none of these.
        comment_count: 0,
        last_comment_author: String::new(),
        review_count: 0,
        last_review_author: String::new(),
        last_review_id: String::new(),
        review_requests: Vec::new(),
        head_ref_name: m.source_branch,
        base_ref_name: m.target_branch,
        // MR open time — the missed-open catch-up's recency anchor.
        created_at: m.created_at,
    }
}

/// A lightweight snapshot of the repo's recently-updated MRs for the notification
/// poller — the GitLab analogue of `gh_pr_poll`. One `glab api` call ordered by
/// `updated_at` desc; `head_sha` (the full MR head OID) drives pr-sync re-review.
pub async fn poll_prs(repo_path: &str) -> AppResult<Vec<PrPollInfo>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint =
        format!("projects/{enc}/merge_requests?state=all&order_by=updated_at&per_page=20");
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let mrs: Vec<GlabPollMr> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the merge request status",
            format!("could not parse the GitLab MR poll: {e}"),
        )
    })?;
    Ok(mrs.into_iter().map(from_glab_poll_mr).collect())
}

/// One changed file as the MR `/changes` endpoint returns it.
#[derive(Deserialize, Default)]
struct GlabChange {
    #[serde(default)]
    old_path: String,
    #[serde(default)]
    new_path: String,
    #[serde(default)]
    new_file: bool,
    #[serde(default)]
    deleted_file: bool,
    /// GitLab's own rename verdict; differing old/new paths alone don't make one.
    #[serde(default, deserialize_with = "null_to_default")]
    renamed_file: bool,
    /// Octal file modes per side; GitLab sends "0" for an absent side.
    #[serde(default, deserialize_with = "null_to_default")]
    a_mode: String,
    #[serde(default, deserialize_with = "null_to_default")]
    b_mode: String,
    /// Whether the server left this file's hunks out. gitlab.com's MR `/changes`
    /// sends both flags on every entry (measured); an older server may omit them,
    /// and an absent or null flag reads as unknown (`None`).
    #[serde(default)]
    collapsed: Option<bool>,
    #[serde(default)]
    too_large: Option<bool>,
    /// The per-file hunks (no `diff --git`/`---`/`+++` header — we add those).
    #[serde(default)]
    diff: String,
}

/// The MR `/changes` response: the MR's core fields plus its changed files.
#[derive(Deserialize)]
struct GlabMrChanges {
    iid: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    sha: String,
    web_url: String,
    title: String,
    #[serde(default)]
    description: Option<String>,
    /// Empty when absent or not a string, so a head contradiction in `diff_refs`
    /// still reads beside an unreadable branch.
    #[serde(default, deserialize_with = "tolerant_string")]
    target_branch: String,
    source_branch: String,
    #[serde(default)]
    draft: bool,
    state: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    assignees: Vec<GlabMrUser>,
    /// The MR's reviewers (inline on the detail GET), separate from assignees —
    /// what the reviewer picker reads and edits.
    #[serde(default, deserialize_with = "null_to_default")]
    reviewers: Vec<GlabMrUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    labels: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    changes: Vec<GlabChange>,
    /// The commits this payload's diff was computed between. Unreadable refs read
    /// as absent, so they never fail the diff or the view that parse this payload.
    #[serde(default, deserialize_with = "tolerant_diff_refs")]
    diff_refs: Option<GlabDiffRefs>,
    #[serde(default, deserialize_with = "null_to_default")]
    overflow: bool,
    /// The head commit's pipeline (`null` when the MR has no CI). Its jobs become the
    /// check rollup; pipelines outside the target project expose link-out checks only.
    #[serde(default)]
    head_pipeline: Option<GlabHeadPipeline>,
    /// Mergeability, carried server-side on the `/changes` payload — so the detail
    /// view costs no extra HTTP. Null-tolerant like every GitLab scalar.
    #[serde(default, deserialize_with = "null_to_default")]
    has_conflicts: Option<bool>,
    #[serde(default, deserialize_with = "null_to_default")]
    detailed_merge_status: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_error: Option<String>,
    /// The head/target projects, read through `mr_cross_repository`: differing ids,
    /// or a nulled source beside a target, mean a fork MR.
    #[serde(default, deserialize_with = "null_to_default")]
    source_project_id: Option<u64>,
    #[serde(default, deserialize_with = "null_to_default")]
    target_project_id: Option<u64>,
    /// The MR's conversation is locked (only project members may comment).
    #[serde(default, deserialize_with = "null_to_default")]
    discussion_locked: bool,
    /// The MR's own "Delete source branch" choice (`should_remove_source_branch` stays
    /// null until a merge, so it can't stand in). Raw JSON, read through `delete_flag`.
    #[serde(default)]
    force_remove_source_branch: Option<serde_json::Value>,
}

/// The MR's head pipeline and its owning project, which can differ from the target.
#[derive(Deserialize)]
struct GlabHeadPipeline {
    id: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    project_id: Option<u64>,
}

/// An MR's fork verdict, shared by list rows and details. A null source id beside a
/// target is a deleted fork, which the checkout runs ownerless: read as same-repo, the
/// frontend would claim a same-named local branch the backend's namesake refusals
/// refuse. No target id: false.
fn mr_cross_repository(source: Option<u64>, target: Option<u64>) -> bool {
    match (source, target) {
        (Some(src), Some(tgt)) => src != tgt,
        (None, Some(_)) => true,
        (_, None) => false,
    }
}

impl GlabHeadPipeline {
    /// The owner when it differs from the MR target; either id unknown keeps the target route.
    fn cross_project_id(&self, target_project_id: Option<u64>) -> Option<u64> {
        self.project_id
            .filter(|id| target_project_id.is_some_and(|target| target != *id))
    }
}

/// Count added/deleted lines in a GitLab per-file diff. The input is hunk-only
/// (no `---`/`+++` file headers — `reconstruct_file_diff` adds those), so a
/// leading `+`/`-` is always real content; `@@` hunk headers start with `@`.
/// (Don't skip `+++`/`---`-prefixed lines: that would drop genuine content whose
/// text begins with `++`/`--`, e.g. a deleted `---` YAML separator.)
fn count_diff_lines(diff: &str) -> (u32, u32) {
    let mut additions = 0;
    let mut deletions = 0;
    for line in diff.lines() {
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }
    (additions, deletions)
}

/// Rebuild a standard `git`-format file diff from a GitLab change, so the frontend
/// splitter (which keys on `diff --git`/`+++ b/<path>`) parses it like `gh pr diff`.
fn reconstruct_file_diff(c: &GlabChange) -> String {
    let old = if c.old_path.is_empty() {
        &c.new_path
    } else {
        &c.old_path
    };
    let new = if c.new_path.is_empty() {
        &c.old_path
    } else {
        &c.new_path
    };
    // Names are C-quoted as git writes them, so a control byte in a path can't
    // break a line and forge a header the splitter would key on.
    let a_label = c_quote_label("a/", old);
    let b_label = c_quote_label("b/", new);
    let minus = if c.new_file {
        "/dev/null"
    } else {
        a_label.as_str()
    };
    let plus = if c.deleted_file {
        "/dev/null"
    } else {
        b_label.as_str()
    };
    let mut s = format!("diff --git {a_label} {b_label}\n");
    // Extended headers are written only when the server can't have withheld the
    // body: an empty `diff` needs both flags answered false, while a `diff` with
    // hunks loses them only to a flag answered true (an absent flag passes).
    let whole = if c.diff.is_empty() {
        c.collapsed == Some(false) && c.too_large == Some(false)
    } else {
        c.collapsed != Some(true) && c.too_large != Some(true)
    };
    if whole {
        // Extended headers in git's order; modes are grammar-checked because a
        // header-only reader accepts exactly six octal digits.
        let a_mode = git_file_mode(&c.a_mode);
        let b_mode = git_file_mode(&c.b_mode);
        if c.new_file {
            s.push_str(&format!("new file mode {}\n", b_mode.unwrap_or("100644")));
        } else if c.deleted_file {
            s.push_str(&format!(
                "deleted file mode {}\n",
                a_mode.unwrap_or("100644")
            ));
        } else if let (Some(a), Some(b)) = (a_mode, b_mode) {
            if a != b {
                s.push_str(&format!("old mode {a}\nnew mode {b}\n"));
            }
        }
        if c.renamed_file && old != new {
            s.push_str(&format!(
                "rename from {}\nrename to {}\n",
                c_quote_path(old),
                c_quote_path(new)
            ));
        }
        // git writes no `---`/`+++` for a change without hunks.
        if c.diff.is_empty() {
            return s;
        }
    }
    s.push_str(&format!("--- {minus}\n+++ {plus}\n"));
    s.push_str(&c.diff);
    if !c.diff.ends_with('\n') {
        s.push('\n');
    }
    s
}

/// A GitLab mode field as a git header mode: exactly six octal digits, or None
/// (GitLab's "0" for an absent side, empty, or anything else).
fn git_file_mode(mode: &str) -> Option<&str> {
    (mode.len() == 6 && mode.bytes().all(|b| (b'0'..=b'7').contains(&b))).then_some(mode)
}

// ── Multi-line diff-note ranges (line_range / line_code) ───────────────────────
//
// GitLab anchors a multi-line diff note via `position.line_range`, whose start/end
// refs each carry `line_code` = `sha1_hex(file_path)_<old_pos>_<new_pos>`, with the
// (old, new) pair following GitLab's own diff-parser walk. We send BOTH `line_code`
// and `type` + `new_line`/`old_line` (the web UI highlights on line_code; our reader
// keys on the explicit field). A ref without `line_code` is also accepted — the
// fallback when it can't be computed, so a post never fails over line_code.

/// The `line_code` for a diff-note range ref: `sha1_hex(file_path)_<old_pos>_<new_pos>`.
/// GitLab keys its multi-line highlight on this value. Pure (testable).
fn gl_line_code(file_path: &str, old_pos: u64, new_pos: u64) -> String {
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(file_path.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}_{old_pos}_{new_pos}")
}

/// Walk a GitLab per-file unified-diff hunk string (starts at `@@`, no `---`/`+++`
/// header — the raw `GlabChange.diff`) and return the `(old_pos, new_pos)` pair for
/// `line` on `side` ("new"/"old"), following GitLab's own diff-parser semantics:
/// each `@@ -a[,b] +c[,d] @@` sets old=a, new=c; a `+` line takes (old,new) then
/// advances new; a `-` line takes it then advances old; a context/empty line takes
/// it then advances both; `\ No newline…` is skipped. `None` when the line isn't in
/// the diff. Pure (testable).
fn gl_diff_line_refs(file_diff: &str, side: &str, line: u64) -> Option<(u64, u64)> {
    let mut old_pos: u64 = 0;
    let mut new_pos: u64 = 0;
    for raw in file_diff.lines() {
        if let Some(header) = raw.strip_prefix("@@") {
            // `@@ -a[,b] +c[,d] @@ …` — parse the `-a` and `+c` starts.
            let (a, c) = parse_hunk_header(header)?;
            old_pos = a;
            new_pos = c;
            continue;
        }
        // `\ No newline at end of file` — no refs, no counter change.
        if raw.starts_with('\\') {
            continue;
        }
        let first = raw.chars().next();
        match first {
            Some('+') => {
                if side == "new" && new_pos == line {
                    return Some((old_pos, new_pos));
                }
                new_pos += 1;
            }
            Some('-') => {
                if side == "old" && old_pos == line {
                    return Some((old_pos, new_pos));
                }
                old_pos += 1;
            }
            // Context line (leading space) or a bare empty line inside a hunk.
            _ => {
                if (side == "new" && new_pos == line) || (side == "old" && old_pos == line) {
                    return Some((old_pos, new_pos));
                }
                old_pos += 1;
                new_pos += 1;
            }
        }
    }
    None
}

/// Parse the `-a[,b] +c[,d]` starts out of a hunk header body (the text AFTER the
/// leading `@@`). Returns `(old_start, new_start)`, or `None` if malformed. Pure.
///
/// ONLY the slice before the CLOSING `@@` is parsed: the text after it is git's
/// function-context heading and is untrusted (it can hold a `->`, a trailing `+5`,
/// even a literal `@@`). Cut at the first subsequent `@@`, then take the FIRST
/// `-`- and `+`-prefixed tokens without reassigning, so a heading number can't
/// clobber a real range.
fn parse_hunk_header(header: &str) -> Option<(u64, u64)> {
    let range = match header.split_once("@@") {
        Some((range, _heading)) => range,
        None => header,
    };
    let mut old_start = None;
    let mut new_start = None;
    for tok in range.split_whitespace() {
        if let Some(rest) = tok.strip_prefix('-') {
            if old_start.is_none() {
                old_start = rest.split(',').next().and_then(|n| n.parse::<u64>().ok());
            }
        } else if let Some(rest) = tok.strip_prefix('+') {
            if new_start.is_none() {
                new_start = rest.split(',').next().and_then(|n| n.parse::<u64>().ok());
            }
        }
    }
    Some((old_start?, new_start?))
}

/// Build the `line_range` object for a diff note spanning `start`..=`line` on `side`,
/// against the file's hunk-only diff `file_diff`. Each ref carries `type` + the
/// side-matched line field, plus `line_code` when it can be computed from the diff
/// (the no-line_code form is the accepted fallback). `None` is never returned — the
/// object always has the explicit line fields so the post can't fail over line_code.
fn gl_build_line_range(
    file_diff: &str,
    file_path: &str,
    side: &str,
    start: u64,
    line: u64,
) -> serde_json::Value {
    let line_field = if side == "old" {
        "old_line"
    } else {
        "new_line"
    };
    let make_ref = |ln: u64| {
        let mut r = serde_json::json!({ "type": side, line_field: ln });
        if let Some((old_pos, new_pos)) = gl_diff_line_refs(file_diff, side, ln) {
            r["line_code"] = serde_json::Value::String(gl_line_code(file_path, old_pos, new_pos));
        }
        r
    };
    serde_json::json!({ "start": make_ref(start), "end": make_ref(line) })
}

#[derive(Deserialize)]
struct GlabCommit {
    id: String,
    #[serde(default)]
    title: String,
    /// The full commit message (title + body). The commits API returns it; we
    /// strip the title line (+ the following blank) to derive the body.
    #[serde(default)]
    message: String,
    #[serde(default)]
    author_name: String,
    #[serde(default)]
    created_at: String,
}

/// Derive a commit-message body from the full message by dropping the title line
/// (the first line) and a single blank separator line after it. Pure (testable).
/// Shared shape with the Bitbucket derivation (`bb_message_body`) so all three
/// providers produce the same "body = everything after the headline" semantics.
/// Returns "" when the message is a single line (no body).
pub(crate) fn message_body_from_full(message: &str) -> String {
    let rest = match message.split_once('\n') {
        Some((_, rest)) => rest,
        None => return String::new(),
    };
    // Conventional git messages separate title and body with one blank line —
    // strip exactly that separator (a single leading "\n" or "\r\n").
    let rest = rest
        .strip_prefix("\r\n")
        .or_else(|| rest.strip_prefix('\n'))
        .unwrap_or(rest);
    rest.trim_end().to_string()
}

#[derive(Deserialize)]
struct GlabNote {
    id: u64,
    #[serde(default)]
    system: bool,
    #[serde(default)]
    body: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
    /// The diff-anchor `position`, present only on inline (diff) notes. Its presence
    /// keeps diff-anchored notes OUT of the flat conversation list — they surface as
    /// `review_threads` with real file/line context instead.
    #[serde(default)]
    position: Option<GlabNotePosition>,
}

#[derive(Deserialize)]
struct GlabLabel {
    name: String,
    #[serde(default)]
    color: String,
    /// The label's description; the GitLab labels API already returns it in the
    /// same response, so threading it into `RepoLabel` costs no extra call.
    #[serde(default)]
    description: Option<String>,
}

/// A name→hex-color map of the project's labels (color without the leading `#`,
/// as the frontend's `RepoLabel` expects). Best-effort: empty on any failure.
async fn project_label_colors(repo_path: &str, enc: &str) -> HashMap<String, String> {
    run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/labels?per_page=100")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .ok()
    .and_then(|o| serde_json::from_str::<Vec<GlabLabel>>(&o.stdout_lossy()).ok())
    .map(|labels| {
        labels
            .into_iter()
            .map(|l| (l.name, l.color.trim_start_matches('#').to_string()))
            .collect()
    })
    .unwrap_or_default()
}

/// The merge request view's payload, refused when it names no target branch: the
/// merge dialog and the merge read their destination from it, where the diff proof
/// alone tolerates an unreadable one.
fn mr_view_changes(stdout: &str) -> AppResult<GlabMrChanges> {
    let mr: GlabMrChanges = serde_json::from_str(stdout).map_err(|e| {
        gl_unreadable(
            "the merge request",
            format!("could not parse GitLab merge request: {e}"),
        )
    })?;
    if mr.target_branch.is_empty() {
        return Err(gl_unreadable(
            "the merge request",
            "GitLab named no target branch for it".to_string(),
        ));
    }
    Ok(mr)
}

/// Full read view of one merge request — core fields + files, commits, comments, and
/// the head pipeline's CI checks, mapped onto `PrDetails`. Reviews stay empty (a
/// GitLab approval carries no reviewable body — approvals surface via the timeline
/// and the approve/unapprove control instead).
pub async fn view_pr(repo_path: &str, number: u64) -> AppResult<PrDetails> {
    let path = project_path(repo_path).await?;
    let enc = encode_project(&path);

    // Core fields + changed files in one call, alongside the open-MR list that
    // stack inference needs — GitLab has no per-MR stack object, so membership can
    // only come from the whole open set. Fail-open: an empty list simply leaves
    // this MR unstacked.
    let changes_endpoint = format!("projects/{enc}/merge_requests/{number}/changes");
    let changes_args = ["api", changes_endpoint.as_str()];
    let (out, open_prs) = tokio::join!(
        run_glab(Some(repo_path), &changes_args, GLAB_NETWORK_TIMEOUT),
        // BOUNDED as well as concurrent: glab's own ceiling is 120s, and a stack
        // decoration must never gate the MR view for that long. Elapsing falls back
        // to no chain, exactly like an errored list.
        async {
            tokio::time::timeout(STACKS_TIMEOUT, list_prs(repo_path, "open", None, None))
                .await
                .unwrap_or_else(|_| Ok(Vec::new()))
                .unwrap_or_default()
        },
    );
    let out = out?;
    let (stack, stack_members) = mr_stack_from_rows(&open_prs, number);
    let mr = mr_view_changes(&out.stdout_lossy())?;

    let mut additions = 0;
    let mut deletions = 0;
    let files: Vec<PrFileOut> = mr
        .changes
        .iter()
        .map(|c| {
            let (a, d) = count_diff_lines(&c.diff);
            additions += a;
            deletions += d;
            PrFileOut {
                path: if c.new_path.is_empty() {
                    c.old_path.clone()
                } else {
                    c.new_path.clone()
                },
                additions: a,
                deletions: d,
            }
        })
        .collect();

    let (commits, commits_unknown, commits_truncated) = read_or_unknown(
        run_glab(
            Some(repo_path),
            &[
                "api",
                &format!("projects/{enc}/merge_requests/{number}/commits?per_page=100"),
            ],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .and_then(|o| mr_commits_from(&o.stdout_lossy())),
    );
    let (commits, head_sha) = mr_commits_and_head(mr.sha, commits);
    let base_sha = mr
        .diff_refs
        .as_ref()
        .map(|refs| refs.base_sha.clone())
        .filter(|sha| crate::forge::pr_content::is_full_sha(sha));

    // Resolve the signed-in user once, tolerantly — a failure just hides every
    // comment's edit/delete (drives `viewer_did_author`), it must not fail the view.
    let viewer = current_user_login(repo_path).await;

    // Comments are additive like checks: a failed notes read leaves the view
    // available with an explicitly unknown list rather than an empty conversation.
    let (comments, comments_unknown, comments_truncated) = comments_or_unknown(
        run_glab(
            Some(repo_path),
            &[
                "api",
                &format!("projects/{enc}/merge_requests/{number}/notes?sort=asc&per_page=100"),
            ],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .and_then(|o| mr_comments_from(&o.stdout_lossy(), viewer.as_deref())),
    );

    // Checks are additive: a failed jobs read leaves the view available with an
    // explicitly unknown list; an absent pipeline is a known empty list.
    let (checks, checks_unknown, checks_truncated) = match &mr.head_pipeline {
        Some(p) => {
            let cross_project_id = p.cross_project_id(mr.target_project_id);
            read_or_unknown(pipeline_checks(repo_path, &enc, p.id, cross_project_id).await)
        }
        None => (Vec::new(), false, false),
    };

    let colors = project_label_colors(repo_path, &enc).await;
    let labels: Vec<RepoLabel> = mr
        .labels
        .into_iter()
        .map(|name| {
            let color = colors.get(&name).cloned().unwrap_or_default();
            RepoLabel {
                id: String::new(),
                name,
                color,
                // Detail-view labels come from the MR/issue payload (name + color
                // only), with no description in hand.
                description: None,
            }
        })
        .collect();

    // GitLab supplies the author's avatar directly; carry it so the header shows a
    // real photo instead of a login-derived (GitHub-only) URL.
    let (author, author_avatar_url) = mr
        .author
        .map(|a| (a.username, a.avatar_url))
        .unwrap_or_default();

    // Assigned reviewers stay complete for full-replacement PUTs; verdict failures
    // must not imply that every assigned reviewer is pending.
    let (reviewer_states, reviewers_unknown) = if mr.reviewers.is_empty() {
        (std::collections::HashMap::new(), false)
    } else {
        reviewer_states_or_unknown(mr_reviewers(repo_path, &enc, number).await)
    };

    // The acted subset (approved / requested-changes) with each verdict — borrows
    // `mr.reviewers` so the full list below can still consume it.
    let completed_reviewers: Vec<CompletedReviewerOut> = mr
        .reviewers
        .iter()
        .filter(|u| !u.username.is_empty())
        .filter_map(|u| {
            let state = match reviewer_states.get(&u.username).map(String::as_str) {
                Some("approved") => "APPROVED",
                Some("requested_changes") => "CHANGES_REQUESTED",
                _ => return None,
            };
            Some(CompletedReviewerOut {
                user: ForgeUserRef {
                    id: u.username.clone(),
                    label: u.username.clone(),
                    avatar_url: u.avatar_url.clone(),
                    is_bot: false,
                },
                state: state.to_string(),
            })
        })
        .collect();

    // Only a locked MR asks whether the viewer may still comment, so unlocked MRs
    // pay no extra call; a failed read stays unknown and never holds the composer.
    let viewer_can_comment = if mr.discussion_locked {
        mr_viewer_can_note(repo_path, &path, number).await
    } else {
        None
    };

    Ok(PrDetails {
        // No GraphQL node id on GitLab; the GitLab mutations key on the iid (labels
        // by name, assignees by resolved numeric id), so an empty id is fine.
        id: String::new(),
        number: mr.iid,
        title: mr.title,
        body: mr.description.unwrap_or_default(),
        author,
        author_avatar_url,
        state: map_mr_state(&mr.state),
        is_draft: mr.draft,
        base_ref_name: mr.target_branch,
        head_ref_name: mr.source_branch,
        head_sha,
        base_sha,
        additions,
        deletions,
        url: mr.web_url,
        commits,
        files,
        // PrDetails requires truncated => unknown. Overflow caps the list per GitLab docs.
        // Presence probed 2026-10-05 on a one-file MR (all flags false); trigger unprobed.
        // Per-entry collapsed/too_large affect line counts and have no flag home.
        files_unknown: mr.overflow,
        files_truncated: mr.overflow,
        reviews: Vec::new(),
        comments,
        checks,
        labels,
        assignees: mr
            .assignees
            .into_iter()
            .map(|a| ForgeUserRef {
                id: a.username.clone(),
                label: a.username,
                avatar_url: a.avatar_url,
                is_bot: false,
            })
            .collect(),
        // The FULL assigned reviewer set, keyed by username (like assignees — the
        // setter resolves username→id), so the picker's chips match its candidate
        // ids. Acted reviewers stay (this list drives a full-replacement PUT).
        reviewers: mr
            .reviewers
            .into_iter()
            .filter(|u| !u.username.is_empty())
            .map(|u| ForgeUserRef {
                id: u.username.clone(),
                label: u.username,
                avatar_url: u.avatar_url,
                is_bot: false,
            })
            .collect(),
        completed_reviewers,
        // Repository-level merge-method gating is a GitHub-only concept here; the
        // fields are honestly "unknown" for GitLab (the picker never gates on `None`).
        merge_commit_allowed: None,
        squash_merge_allowed: None,
        rebase_merge_allowed: None,
        stack,
        stack_members,
        // Inference failing open has no disclosure consequence here: a GitLab merge
        // never cascades, so an unknown chain can't hide a multi-MR merge.
        stack_unknown: false,
        members_unknown: false,
        checks_unknown,
        comments_unknown,
        comments_truncated,
        commits_truncated,
        checks_truncated,
        commits_unknown,
        reviewers_unknown,
        mergeability: map_gl_mergeability(
            &mr.state,
            mr.has_conflicts,
            &mr.detailed_merge_status,
            mr.merge_error.as_deref(),
        ),
        cross_repository: mr_cross_repository(mr.source_project_id, mr.target_project_id),
        // GitHub's "allow edits by maintainers" has no GitLab equivalent — unknown,
        // not denied.
        maintainer_can_modify: None,
        // The MR payload names only the source project id; resolving its owner
        // would cost an extra call per detail read, so it stays unknown.
        head_repository_owner: None,
        locked: mr.discussion_locked,
        // The lock is a field of the core read, so it is never unknown, and GitLab
        // has no lock reason.
        lock_unknown: false,
        active_lock_reason: None,
        viewer_can_comment,
        // GitLab has no separate emoji permission; a lock blocks both for non-members.
        viewer_can_react: viewer_can_comment,
        delete_source_branch: delete_flag(mr.force_remove_source_branch.as_ref()),
    })
}

/// Whether the viewer may comment on the MR, from GraphQL `userPermissions.createNote`.
/// The project path rides as a variable; the iid is digits by type. Any failure or
/// missing field is `None` (unknown).
async fn mr_viewer_can_note(repo_path: &str, path: &str, iid: u64) -> Option<bool> {
    let query = format!(
        "query($path:ID!){{ project(fullPath: $path){{ mergeRequest(iid: \"{iid}\"){{ userPermissions{{ createNote }} }} }} }}"
    );
    let query_arg = format!("query={query}");
    let path_arg = format!("path={path}");
    let out = run_glab(
        Some(repo_path),
        &["api", "graphql", "-f", &query_arg, "-f", &path_arg],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .ok()?;
    mr_create_note_from(&out.stdout_lossy())
}

/// The `createNote` permission out of [`mr_viewer_can_note`]'s answer; `None` for an
/// unparseable body or a null/missing field.
fn mr_create_note_from(body: &str) -> Option<bool> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .pointer("/data/project/mergeRequest/userPermissions/createNote")
        .and_then(serde_json::Value::as_bool)
}

/// GitLab lists commits newest-first: reversed to the neutral model's oldest-first
/// order, with the head `sha` names, else the newest listed commit, which a capped
/// first page still holds.
fn mr_commits_and_head(
    sha: String,
    mut commits: Vec<PrCommitOut>,
) -> (Vec<PrCommitOut>, Option<String>) {
    commits.reverse();
    let head_sha = if sha.is_empty() {
        commits
            .last()
            .map(|c| c.oid.clone())
            .filter(|oid| !oid.is_empty())
    } else {
        Some(sha)
    };
    (commits, head_sha)
}

/// A full single page heuristically signals incomplete commits; exact-cap totals
/// are also unknown because this endpoint read does not fetch a second page.
fn mr_commits_from(body: &str) -> AppResult<(Vec<PrCommitOut>, bool)> {
    let commits: Vec<GlabCommit> = serde_json::from_str(body).map_err(|e| {
        gl_unreadable(
            "the merge request's commits",
            format!("could not parse GitLab merge request commits: {e}"),
        )
    })?;
    let more_pages = commits.len() == 100;
    let commits = commits
        .into_iter()
        .map(|c| PrCommitOut {
            message_body: message_body_from_full(&c.message),
            oid: c.id,
            headline: c.title,
            date: c.created_at,
            author: c.author_name,
        })
        .collect();
    Ok((commits, more_pages))
}

fn reviewer_states_or_unknown(
    read: AppResult<Vec<GlabReviewer>>,
) -> (std::collections::HashMap<String, String>, bool) {
    let (reviewers, unknown, _) = read_or_unknown(read.map(|rows| (rows, false)));
    let states = reviewers
        .into_iter()
        .filter_map(|r| {
            r.user
                .map(|u| (u.username, r.state.to_ascii_lowercase()))
                .filter(|(name, _)| !name.is_empty())
        })
        .collect();
    (states, unknown)
}

/// System and positioned notes are filtered after measuring the raw page.
/// A full 100-note page heuristically signals truncation, even if exactly 100 exist.
/// Unreadable bodies fail the read; capped reads retain conversation comments.
fn mr_comments_from(body: &str, viewer: Option<&str>) -> AppResult<(Vec<PrThreadOut>, bool)> {
    let notes: Vec<GlabNote> = serde_json::from_str(body).map_err(|e| {
        gl_unreadable(
            "the merge request's comments",
            format!("could not parse GitLab merge request notes: {e}"),
        )
    })?;
    let more_pages = notes.len() == 100;
    let comments = notes
        .into_iter()
        .filter(|n| !n.system && n.position.is_none())
        .map(|n| {
            let (author, author_avatar_url) = n
                .author
                .map(|a| (a.username, a.avatar_url))
                .unwrap_or_default();
            PrThreadOut {
                viewer_did_author: note_authored_by_viewer(&author, viewer),
                author,
                author_avatar_url,
                state: String::new(),
                body: n.body,
                date: n.created_at,
                id: n.id.to_string(),
                url: String::new(),
                is_minimized: false,
                minimized_reason: String::new(),
                // GitLab doesn't model review objects — no owning review id.
                review_id: String::new(),
            }
        })
        .collect();
    Ok((comments, more_pages))
}

/// One `resource_label_events` entry: `{action:"add"|"remove", label{name,color},
/// user{username}, created_at}`. Every field is optional-tolerant (a deleted label
/// or ghost user leaves the string empty).
#[derive(Deserialize)]
struct GlabLabelEvent {
    #[serde(default)]
    action: String,
    #[serde(default)]
    label: Option<GlabEventLabel>,
    #[serde(default)]
    user: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
}

#[derive(Deserialize)]
struct GlabEventLabel {
    #[serde(default)]
    name: String,
    #[serde(default)]
    color: String,
}

/// Map one `resource_label_events` entry (MR or issue — the endpoints share a shape),
/// or `None` once the label itself has been deleted, or for an action we don't model,
/// which is skipped rather than guessed. The endpoint returns `color` WITH a leading
/// `#` while the `Labeled.color` contract is bare hex (the frontend renders
/// `#${color}`), so the strip is part of the mapping, not a caller's job. Pure
/// (unit-tested).
fn map_label_event(e: GlabLabelEvent) -> Option<ForgeTimelineEventOut> {
    let label = e.label?;
    // Only the two known actions map; anything else (including the serde default on a
    // malformed payload) would otherwise render as a removal that never happened.
    let added = match e.action.as_str() {
        "add" => true,
        "remove" => false,
        _ => return None,
    };
    Some(ForgeTimelineEventOut::Labeled {
        label: label.name,
        color: label.color.trim_start_matches('#').to_string(),
        added,
        actor: gl_actor(e.user),
        date: e.created_at,
    })
}

/// One `resource_state_events` entry: `{state:"closed"|"reopened"|"merged", user,
/// created_at}`.
#[derive(Deserialize)]
struct GlabStateEvent {
    #[serde(default)]
    state: String,
    #[serde(default)]
    user: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
}

/// The date field of a `ForgeTimelineEventOut`, verbatim. Exhaustive over the union so
/// a new variant can't silently read as "".
fn timeline_event_date(e: &ForgeTimelineEventOut) -> &str {
    match e {
        ForgeTimelineEventOut::Labeled { date, .. }
        | ForgeTimelineEventOut::Closed { date, .. }
        | ForgeTimelineEventOut::Reopened { date, .. }
        | ForgeTimelineEventOut::Merged { date, .. }
        | ForgeTimelineEventOut::Approved { date, .. }
        | ForgeTimelineEventOut::ChangesRequested { date, .. }
        | ForgeTimelineEventOut::Unapproved { date, .. } => date,
        // The GitLab arm never produces these, but the union is shared — match
        // exhaustively so a new variant can't silently read as "".
        ForgeTimelineEventOut::ForcePushed { date, .. }
        | ForgeTimelineEventOut::ReviewRequested { date, .. }
        | ForgeTimelineEventOut::ReadyForReview { date, .. }
        | ForgeTimelineEventOut::ConvertToDraft { date, .. }
        | ForgeTimelineEventOut::Renamed { date, .. }
        | ForgeTimelineEventOut::Assigned { date, .. }
        | ForgeTimelineEventOut::Milestoned { date, .. }
        | ForgeTimelineEventOut::CrossReferenced { date, .. }
        | ForgeTimelineEventOut::Connected { date, .. }
        | ForgeTimelineEventOut::Pinned { date, .. }
        | ForgeTimelineEventOut::Locked { date, .. }
        | ForgeTimelineEventOut::Transferred { date, .. }
        | ForgeTimelineEventOut::MarkedAsDuplicate { date, .. } => date,
    }
}

/// The sort key for both GitLab timelines: the event's date as an INSTANT. `None` for
/// an empty or unparseable stamp, which `Option`'s ordering places before every dated
/// event, keeping undated events at the top rather than dropping them. Parsing rather
/// than comparing the raw strings is what keeps the order correct regardless of offset
/// or fractional-second width — `…:03.613Z` string-sorts BEFORE `…:03Z` ('.' < 'Z')
/// while being the later instant.
fn timeline_event_instant(e: &ForgeTimelineEventOut) -> Option<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(timeline_event_date(e)).ok()
}

/// A GitLab timeline actor as a neutral user ref. GitLab identifies users by
/// username, so it fills both `id` and `label`; a missing user (deleted account)
/// yields an all-empty ref, which the frontend renders as no actor at all.
fn gl_actor(u: Option<GlabMrUser>) -> ForgeUserRef {
    let (username, avatar_url) = u.map(|u| (u.username, u.avatar_url)).unwrap_or_default();
    ForgeUserRef {
        id: username.clone(),
        label: username,
        avatar_url,
        is_bot: false,
    }
}

/// Map a GitLab MR system-note body onto an approval-flow timeline event, or `None`
/// when it isn't one. GitLab records approvals/verdicts as system notes with fixed
/// bodies ("approved this merge request", "unapproved this merge request",
/// "requested changes") — the only place these carry a per-event timestamp + actor
/// (the `/approvals` endpoint reports only the current state). Pure (unit-tested).
fn map_approval_note(
    body: &str,
    actor: ForgeUserRef,
    date: String,
) -> Option<ForgeTimelineEventOut> {
    match body.trim() {
        "approved this merge request" => Some(ForgeTimelineEventOut::Approved { actor, date }),
        "unapproved this merge request" => Some(ForgeTimelineEventOut::Unapproved { actor, date }),
        "requested changes" => Some(ForgeTimelineEventOut::ChangesRequested { actor, date }),
        _ => None,
    }
}

/// The MR's activity timeline — label add/remove, state changes, and approval-flow
/// events — mapped onto the neutral `ForgeTimelineEventOut` union, oldest→newest.
/// Deliberately omits commits (the frontend interleaves `pr.commits`), force-pushes
/// (no GitLab API), and draft/ready + review-request events.
///
/// Every sub-fetch is best-effort and a single `per_page=100` page, and which end a
/// busy MR truncates differs by class: `notes` defaults to newest-first, so approvals
/// keep the NEWEST page; the `resource_*` endpoints ignore `sort` and always answer
/// oldest-first, so those classes keep the OLDEST page. The same feed's conversation
/// half (`view_pr`'s comment read) keeps the oldest page, so past 100 notes the merged
/// feed pairs the oldest comments with the newest events; unifying the windows is
/// deferred.
pub async fn mr_timeline(repo_path: &str, number: u64) -> AppResult<Vec<ForgeTimelineEventOut>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let base = format!("projects/{enc}/merge_requests/{number}");
    let mut events: Vec<ForgeTimelineEventOut> = Vec::new();

    // Three independent reads on the MR-open foreground path; the terminal sort makes
    // arrival order irrelevant, so run them concurrently.
    let (label_events, state_events, notes) = tokio::join!(
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/resource_label_events?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabLabelEvent>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/resource_state_events?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabStateEvent>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
        // Approval-flow events — system notes carry the timestamped history
        // (see `map_approval_note`).
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/notes?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabNote>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
    );

    events.extend(label_events.into_iter().filter_map(map_label_event));
    events.extend(state_events.into_iter().filter_map(map_state_event));

    for n in notes {
        if !n.system {
            continue;
        }
        if let Some(ev) = map_approval_note(&n.body, gl_actor(n.author), n.created_at) {
            events.push(ev);
        }
    }

    // Combine all classes and sort ascending by instant (undated events sort first).
    events.sort_by_cached_key(timeline_event_instant);
    Ok(events)
}

/// One `resource_milestone_events` entry: `{action:"add"|"remove", milestone{title},
/// user, created_at}`. `milestone` is null once the milestone itself is deleted.
#[derive(Deserialize)]
struct GlabMilestoneEvent {
    #[serde(default)]
    action: String,
    #[serde(default)]
    milestone: Option<GlabEventMilestone>,
    #[serde(default)]
    user: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
}

#[derive(Deserialize)]
struct GlabEventMilestone {
    #[serde(default)]
    title: String,
}

/// Map one issue `resource_milestone_events` entry, or `None` when the milestone it
/// pointed at has since been deleted (GitLab keeps the event, nulls the milestone), or
/// for an action we don't model, which is skipped rather than guessed. Pure
/// (unit-tested).
fn map_issue_milestone_event(e: GlabMilestoneEvent) -> Option<ForgeTimelineEventOut> {
    let milestone = e.milestone?;
    // Only the two known actions map; anything else (including the serde default on a
    // malformed payload) would otherwise render as a removal that never happened.
    let added = match e.action.as_str() {
        "add" => true,
        "remove" => false,
        _ => return None,
    };
    Some(ForgeTimelineEventOut::Milestoned {
        milestone: milestone.title,
        added,
        actor: gl_actor(e.user),
        date: e.created_at,
    })
}

/// Map one `resource_state_events` entry (MR or issue — the endpoints share a shape),
/// or `None` for a state we don't model, which is skipped rather than guessed. The
/// `merged` arm is unreachable from the issue caller: GitLab only ever reports it on
/// merge requests. Pure (unit-tested).
fn map_state_event(e: GlabStateEvent) -> Option<ForgeTimelineEventOut> {
    let actor = gl_actor(e.user);
    let date = e.created_at;
    match e.state.as_str() {
        // GitLab reports no close reason, so `state_reason` stays empty.
        "closed" => Some(ForgeTimelineEventOut::Closed {
            actor,
            state_reason: String::new(),
            date,
        }),
        "reopened" => Some(ForgeTimelineEventOut::Reopened { actor, date }),
        "merged" => Some(ForgeTimelineEventOut::Merged {
            actor,
            commit_oid: None,
            date,
        }),
        _ => None,
    }
}

/// Map a GitLab issue system-note body onto a timeline event, or `None` when it isn't
/// one we model. GitLab records assignment, cross-references, duplicates and lock
/// changes only as system notes — there is no structured endpoint for them. The
/// matcher is anchored and exact-form only: an unrecognized body is skipped rather
/// than half-parsed, because these bodies are free-form English that GitLab extends.
/// Cross-PROJECT mentions (`mentioned in merge request group/proj!7`) deliberately
/// don't match — the neutral `source_repo` means an `owner/name` slug, and GitLab's
/// note gives no reliable way to split one out. Pure (unit-tested).
fn map_issue_system_note(
    body: &str,
    actor: ForgeUserRef,
    date: String,
) -> Option<ForgeTimelineEventOut> {
    let body = body.trim();
    // The reference number runs to end-of-string; a cross-project form
    // (`…!7` prefixed by `group/proj`) never reaches here, so no digits, no match.
    let number = |rest: &str| {
        (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
            .then(|| rest.parse::<u64>().ok())
            .flatten()
    };
    // gitlab.com writes the lock notes as "…the discussion in this issue" (measured
    // against project 83906586, 2026-08-23); the short forms are accepted too so an
    // older self-managed wording can't drop the event.
    match body {
        "locked the discussion in this issue" | "locked this issue" => {
            return Some(ForgeTimelineEventOut::Locked {
                locked: true,
                // GitLab records no lock reason.
                reason: String::new(),
                actor,
                date,
            });
        }
        "unlocked the discussion in this issue" | "unlocked this issue" => {
            return Some(ForgeTimelineEventOut::Locked {
                locked: false,
                reason: String::new(),
                actor,
                date,
            })
        }
        _ => {}
    }
    if let Some((name, added)) = body
        .strip_prefix("assigned to @")
        .map(|rest| (rest, true))
        .or_else(|| body.strip_prefix("unassigned @").map(|rest| (rest, false)))
    {
        // One `@username` only: a multi-assignee body ("assigned to @a and @b")
        // carries whitespace and is skipped rather than credited to the first name.
        return (!name.is_empty() && !name.contains(char::is_whitespace)).then(|| {
            ForgeTimelineEventOut::Assigned {
                assignee: name.to_string(),
                added,
                actor,
                date,
            }
        });
    }
    if let Some((n, kind)) = body
        .strip_prefix("mentioned in merge request !")
        .and_then(number)
        .map(|n| (n, "pr"))
        .or_else(|| {
            body.strip_prefix("mentioned in issue #")
                .and_then(number)
                .map(|n| (n, "issue"))
        })
    {
        return Some(ForgeTimelineEventOut::CrossReferenced {
            source_kind: kind.to_string(),
            source_number: n,
            // The note carries neither the referrer's title nor its project.
            source_title: String::new(),
            source_repo: String::new(),
            will_close: false,
            actor,
            date,
        });
    }
    if let Some(n) = body
        .strip_prefix("marked this issue as a duplicate of #")
        .and_then(number)
    {
        return Some(ForgeTimelineEventOut::MarkedAsDuplicate {
            canonical_kind: "issue".to_string(),
            canonical_number: n,
            canonical_repo: String::new(),
            actor,
            date,
        });
    }
    None
}

/// The issue's activity timeline — label add/remove, state changes, milestone
/// changes, and the assignment/cross-reference/duplicate/lock system notes — mapped
/// onto the neutral `ForgeTimelineEventOut` union, oldest→newest.
///
/// Every sub-fetch is best-effort and a single `per_page=100` page, and which end a
/// busy issue truncates differs by class: `notes` defaults to newest-first, so the
/// system-note events keep the NEWEST page; the `resource_*` endpoints ignore `sort`
/// and always answer oldest-first, so those classes keep the OLDEST page. The same
/// feed's conversation half (`view_issue`'s comment read) keeps the oldest page, so
/// past 100 notes the merged feed pairs the oldest comments with the newest events;
/// unifying the windows is deferred.
pub async fn issue_timeline(repo_path: &str, number: u64) -> AppResult<Vec<ForgeTimelineEventOut>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let base = format!("projects/{enc}/issues/{number}");
    let mut events: Vec<ForgeTimelineEventOut> = Vec::new();

    // Four independent reads on the issue-open foreground path; the terminal sort
    // makes arrival order irrelevant, so run them concurrently.
    let (label_events, state_events, milestone_events, notes) = tokio::join!(
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/resource_label_events?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabLabelEvent>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/resource_state_events?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabStateEvent>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
        async {
            run_glab(
                Some(repo_path),
                &[
                    "api",
                    &format!("{base}/resource_milestone_events?per_page=100"),
                ],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabMilestoneEvent>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
        // Assignment / cross-reference / duplicate / lock events (see
        // `map_issue_system_note`).
        async {
            run_glab(
                Some(repo_path),
                &["api", &format!("{base}/notes?per_page=100")],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|o| serde_json::from_str::<Vec<GlabNote>>(&o.stdout_lossy()).ok())
            .unwrap_or_default()
        },
    );

    events.extend(label_events.into_iter().filter_map(map_label_event));
    events.extend(state_events.into_iter().filter_map(map_state_event));
    events.extend(
        milestone_events
            .into_iter()
            .filter_map(map_issue_milestone_event),
    );

    for n in notes {
        if !n.system {
            continue;
        }
        if let Some(ev) = map_issue_system_note(&n.body, gl_actor(n.author), n.created_at) {
            events.push(ev);
        }
    }

    // Combine all classes and sort ascending by instant (undated events sort first).
    events.sort_by_cached_key(timeline_event_instant);
    Ok(events)
}

/// Fetch an MR's changed files (`…/merge_requests/{n}/changes` → `changes[]`) as the
/// raw `GlabChange` list, so a range-writer can find a file's hunk-only diff to
/// compute `line_code`. Tolerant: a parse failure yields an empty list (the caller
/// then falls back to a line_code-less range rather than failing the post).
async fn fetch_mr_changes(repo_path: &str, enc: &str, number: u64) -> Vec<GlabChange> {
    let out = match run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/merge_requests/{number}/changes"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    {
        Ok(o) => o,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<GlabMrChanges>(&out.stdout_lossy())
        .map(|mr| mr.changes)
        .unwrap_or_default()
}

/// Fetch a commit's changed files (`…/repository/commits/{sha}/diff` → `[]`) as the
/// raw `GlabChange` list. Same tolerant contract as `fetch_mr_changes`.
async fn fetch_commit_changes(repo_path: &str, enc: &str, sha: &str) -> Vec<GlabChange> {
    let out = match run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/repository/commits/{sha}/diff?per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    {
        Ok(o) => o,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<Vec<GlabChange>>(&out.stdout_lossy()).unwrap_or_default()
}

/// Find a changed file's hunk-only diff by matching on the side-appropriate path
/// (`new_path` for the new side, `old_path` for the old side). Pure (testable).
fn gl_file_diff<'a>(changes: &'a [GlabChange], path: &str, side: &str) -> Option<&'a str> {
    changes
        .iter()
        .find(|c| {
            if side == "old" {
                c.old_path == path
            } else {
                c.new_path == path
            }
        })
        .map(|c| c.diff.as_str())
}

/// Compute the `line_range` for a ranged diff note against a fetched change set:
/// find the file's diff, then build the range. `None` when the file isn't in the
/// change set — the caller then falls back to a line_code-less range so the post
/// never fails over an unresolved file.
fn gl_range_from_changes(
    changes: &[GlabChange],
    path: &str,
    side: &str,
    start: u64,
    line: u64,
) -> serde_json::Value {
    match gl_file_diff(changes, path, side) {
        Some(diff) => gl_build_line_range(diff, path, side, start, line),
        // File not in the change set: emit refs without line_code (type + line only).
        None => gl_build_line_range("", path, side, start, line),
    }
}

/// The unified diff for one merge request, rebuilt from `/changes` into the same
/// `git`-style format `gh pr diff` produces so the frontend diff viewer parses it.
pub async fn diff_pr(repo_path: &str, number: u64) -> AppResult<String> {
    let mr = mr_changes(repo_path, number).await?;
    Ok(changes_diff(&mr))
}

/// `diff_pr`'s text plus whether the same payload's diff refs prove it is the diff of
/// `head` against the caller's base (`base_ref`, and `base_sha` when it names one).
pub async fn diff_pr_at(
    repo_path: &str,
    number: u64,
    head: &str,
    base_ref: &str,
    base_sha: Option<&str>,
) -> AppResult<(String, HeadProof)> {
    let stdout = mr_changes_stdout(repo_path, number).await?;
    changes_payload_at(&stdout, head, base_ref, base_sha)
}

/// A `/changes` payload judged before its typed decode, so a readable contradiction
/// answers moved even beside a field the decode refuses; only then is the text decoded.
fn changes_payload_at(
    stdout: &str,
    head: &str,
    base_ref: &str,
    base_sha: Option<&str>,
) -> AppResult<(String, HeadProof)> {
    let value: serde_json::Value = serde_json::from_str(stdout).map_err(changes_unreadable)?;
    let proof = gl_diff_proof(&value, head, base_ref, base_sha);
    if proof == HeadProof::Moved {
        return Ok((String::new(), proof));
    }
    let mr: GlabMrChanges = serde_json::from_value(value).map_err(changes_unreadable)?;
    Ok((changes_diff(&mr), proof))
}

async fn mr_changes(repo_path: &str, number: u64) -> AppResult<GlabMrChanges> {
    let stdout = mr_changes_stdout(repo_path, number).await?;
    serde_json::from_str(&stdout).map_err(changes_unreadable)
}

fn changes_unreadable(e: serde_json::Error) -> AppError {
    gl_unreadable(
        "merge request changes",
        format!("could not parse GitLab merge request changes: {e}"),
    )
}

async fn mr_changes_stdout(repo_path: &str, number: u64) -> AppResult<String> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/merge_requests/{number}/changes"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    Ok(out.stdout_lossy())
}

fn changes_diff(mr: &GlabMrChanges) -> String {
    let mut diff = String::new();
    for c in &mr.changes {
        diff.push_str(&reconstruct_file_diff(c));
    }
    // Cap to match the GitHub path (`gh_pr_diff`), so a pathologically large MR
    // can't blow up the diff viewer.
    let (text, _) = crate::git::diff::truncate_at_char_boundary(diff, 2_000_000);
    text
}

/// Each head or base field a merge request payload (`/changes` or the plain GET) carries,
/// read on its own from the raw JSON: Some(moved) from readable evidence, None when it is
/// missing or malformed. Shas compare case-insensitively; with no caller base sha the
/// base axis has nothing to compare and reads Some(false).
struct GlProofAxes {
    top_sha: Option<bool>,
    refs_head: Option<bool>,
    target: Option<bool>,
    refs_base: Option<bool>,
}

fn gl_proof_axes(
    mr: &serde_json::Value,
    head: &str,
    base_ref: &str,
    base_sha: Option<&str>,
) -> GlProofAxes {
    use crate::forge::pr_content::sha_at;
    let moved_from =
        |pointer: &str, want: &str| sha_at(mr, pointer).map(|sha| !sha.eq_ignore_ascii_case(want));
    GlProofAxes {
        top_sha: moved_from("/sha", head),
        refs_head: moved_from("/diff_refs/head_sha", head),
        target: mr
            .pointer("/target_branch")
            .and_then(serde_json::Value::as_str)
            .filter(|branch| !branch.is_empty())
            .map(|branch| branch != base_ref),
        refs_base: base_sha.map_or(Some(false), |sha| moved_from("/diff_refs/base_sha", sha)),
    }
}

/// The `/changes` payload carries its own text's identity: proven needs the refs' head,
/// the target branch and (when the caller names one) the refs' base; the top-level `sha`
/// (the head `view_pr` publishes) can only contradict.
fn gl_diff_proof(
    mr: &serde_json::Value,
    head: &str,
    base_ref: &str,
    base_sha: Option<&str>,
) -> HeadProof {
    let axes = gl_proof_axes(mr, head, base_ref, base_sha);
    head_proof_verdict(
        &[axes.refs_head, axes.target, axes.refs_base],
        &[axes.top_sha],
    )
}

/// A separate merge request read, judged after a `/changes` text its own refs could not
/// tie: a later payload can't vouch for an earlier text, so every axis only contradicts
/// and the answer is moved or unproven, never proven. The hold ends on a `/changes` read
/// whose own refs prove.
pub(crate) fn gl_head_read_proof(
    mr: &AppResult<serde_json::Value>,
    head: &str,
    base_ref: &str,
    base_sha: Option<&str>,
) -> HeadProof {
    let Ok(mr) = mr else {
        return HeadProof::Unproven;
    };
    let axes = gl_proof_axes(mr, head, base_ref, base_sha);
    let readable = [axes.top_sha, axes.refs_head, axes.target, axes.refs_base];
    match head_proof_verdict(&[], &readable) {
        HeadProof::Proven => HeadProof::Unproven,
        verdict => verdict,
    }
}

/// Validate a commit sha before it's interpolated into an API path — a hex value
/// (GitLab accepts abbreviated shas, so length isn't fixed). Rejects empty/non-hex
/// before any network call.
fn validate_commit_sha(sha: &str) -> AppResult<()> {
    if sha.is_empty() || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::InvalidArgument(format!(
            "invalid commit id: {sha}"
        )));
    }
    Ok(())
}

/// The unified diff of ONE commit (`GET …/repository/commits/{sha}/diff`), rebuilt
/// from GitLab's per-file array into the `git`-style format `gh pr diff` produces
/// (via `reconstruct_file_diff`). Sha validated before the request.
pub async fn commit_diff(repo_path: &str, sha: &str) -> AppResult<String> {
    validate_commit_sha(sha)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/repository/commits/{sha}/diff?per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let changes: Vec<GlabChange> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the commit diff",
            format!("could not parse GitLab commit diff: {e}"),
        )
    })?;
    let mut diff = String::new();
    for c in &changes {
        diff.push_str(&reconstruct_file_diff(c));
    }
    let (text, _) = crate::git::diff::truncate_at_char_boundary(diff, 2_000_000);
    Ok(text)
}

// ── Commit comments ───────────────────────────────────────────────────────────
//
// GitLab has no first-class "commit comment" — a comment on a commit is a note in a
// commit DISCUSSION (`…/repository/commits/{sha}/discussions`), so the neutral
// comment id is the COMPOSITE `"{discussion_id}:{note_id}"` that edit/delete parse
// apart. A whole-commit comment posts a JSON body through `glab_write_fields`; an
// anchored one needs the nested `position` JSON via `--input -` (flat `-f position[x]=y` is SILENTLY
// ignored by GitLab).

/// A note inside a commit discussion (the fields we map). `position` (present only
/// on diff-anchored notes) carries the anchored path/line.
#[derive(Deserialize)]
struct GlabCommitNote {
    id: u64,
    #[serde(default)]
    system: bool,
    #[serde(default)]
    body: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    position: Option<GlabCommitNotePosition>,
}

/// A commit discussion (`{id, notes:[…]}`).
#[derive(Deserialize)]
struct GlabCommitDiscussion {
    id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    notes: Vec<GlabCommitNote>,
}

/// The diff-anchor of a positioned commit note. New side (`new_path`/`new_line`)
/// when present; an old-side-only anchor (a comment on a removed line) carries
/// `old_path` with no `new_line`.
#[derive(Deserialize)]
struct GlabCommitNotePosition {
    #[serde(default)]
    new_path: String,
    #[serde(default)]
    new_line: Option<u64>,
    #[serde(default)]
    old_path: String,
    /// Present only on multi-line commit-diff notes: the range endpoints. We read the
    /// START line (new side) for the neutral `start_line`. Option per untrusted-JSON.
    #[serde(default)]
    line_range: Option<GlabLineRange>,
}

/// Map a positioned commit note's anchor onto the neutral `(path, line)`. Pure
/// (testable). `line` is defined as the NEW-side line, so an old-side-only anchor
/// keeps its `old_path` (so the comment still renders against a file, not as a
/// whole-commit comment) but leaves `line: None` — mapping the old-side number into
/// `line` would mis-anchor it on the new side.
fn gl_commit_anchor(pos: &GlabCommitNotePosition) -> (Option<String>, Option<u64>) {
    if !pos.new_path.is_empty() {
        (Some(pos.new_path.clone()), pos.new_line)
    } else if !pos.old_path.is_empty() {
        (Some(pos.old_path.clone()), None)
    } else {
        (None, None)
    }
}

/// Parse the neutral composite commit-comment id `"{discussionId}:{noteId}"` into
/// its parts. Pure (testable). Rejects a malformed value (missing colon, empty
/// half, non-numeric note id) BEFORE any remote call — the discussion id is an
/// opaque hex string, the note id numeric.
fn parse_commit_comment_id(comment_id: &str) -> AppResult<(String, u64)> {
    let (did, nid) = comment_id.split_once(':').ok_or_else(|| {
        AppError::InvalidArgument(format!("invalid commit comment id: {comment_id}"))
    })?;
    if did.is_empty() {
        return Err(AppError::InvalidArgument(format!(
            "invalid commit comment id: {comment_id}"
        )));
    }
    let note_id: u64 = nid.parse().map_err(|_| {
        AppError::InvalidArgument(format!("invalid commit comment id: {comment_id}"))
    })?;
    Ok((did.to_string(), note_id))
}

/// List a commit's comments — the non-system notes of its discussions, flattened.
/// Each neutral id is `"{discussion_id}:{note_id}"`; anchored notes carry path/line
/// from `position`. `viewer_did_author` uses the tolerant current-login compare.
pub async fn commit_comments(repo_path: &str, sha: &str) -> AppResult<Vec<CommitCommentOut>> {
    validate_commit_sha(sha)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let viewer = current_user_login(repo_path).await;
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/repository/commits/{sha}/discussions?per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let discussions: Vec<GlabCommitDiscussion> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| {
            gl_unreadable(
                "commit discussions",
                format!("could not parse GitLab commit discussions: {e}"),
            )
        })?;
    let mut items = Vec::new();
    for d in discussions {
        for n in d.notes {
            if n.system {
                continue;
            }
            let author = n.author.map(|a| a.username).unwrap_or_default();
            let (path, line) = match &n.position {
                Some(p) => gl_commit_anchor(p),
                None => (None, None),
            };
            // Multi-line commit-diff notes carry `line_range`; its start (new side —
            // the commit composer only ranges the new side) is the range's first
            // line, resolved from the explicit field or the line_code fallback.
            let start_line = n
                .position
                .as_ref()
                .and_then(|p| p.line_range.as_ref())
                .and_then(|r| r.start.as_ref())
                .and_then(|s| gl_range_ref_line(s, "new"))
                .map(u64::from);
            items.push(CommitCommentOut {
                viewer_did_author: note_authored_by_viewer(&author, viewer.as_deref()),
                id: format!("{}:{}", d.id, n.id),
                author,
                body: n.body,
                created_at: n.created_at,
                path,
                line,
                start_line,
                // GitLab has no GitHub-style diff `position`; anchoring is by line.
                position: None,
            });
        }
    }
    Ok(items)
}

/// The parent sha of a commit (`GET …/commits/{sha}` → `.parent_ids[0]`), needed to
/// anchor a positioned commit note. Errors clearly when the commit has no parent.
async fn commit_parent_sha(repo_path: &str, enc: &str, sha: &str) -> AppResult<String> {
    #[derive(Deserialize)]
    struct GlabCommitParents {
        #[serde(default, deserialize_with = "null_to_default")]
        parent_ids: Vec<String>,
    }
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/repository/commits/{sha}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let c: GlabCommitParents = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the commit",
            format!("could not parse the GitLab commit: {e}"),
        )
    })?;
    c.parent_ids.into_iter().next().ok_or_else(|| {
        AppError::InvalidArgument(
            "can't anchor a comment on this commit — it has no parent commit to diff against."
                .into(),
        )
    })
}

/// Post a comment on a commit. Whole-commit (`path`/`line` both None) posts its body
/// through `glab_write_fields`; an anchored one posts the nested `position` JSON via
/// `--input -`. Both hedge a timeout as a comment that may have been posted.
/// `start_line`, when set and different from `line`, makes it a MULTI-LINE range
/// (new side only): fetch the commit's per-file diffs and attach
/// `position.line_range`, falling back to line_code-less refs if the file/line
/// can't be resolved — the post never fails over line_code. Empty-body guarded.
pub async fn commit_comment_create(
    repo_path: &str,
    sha: &str,
    body: &str,
    path: Option<&str>,
    line: Option<u64>,
    start_line: Option<u64>,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    validate_commit_sha(sha)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/repository/commits/{sha}/discussions");
    match (path, line) {
        (Some(p), Some(l)) => {
            let parent = commit_parent_sha(repo_path, &enc, sha).await?;
            let mut position = serde_json::json!({
                "base_sha": parent,
                "start_sha": parent,
                "head_sha": sha,
                "position_type": "text",
                "new_path": p,
                "new_line": l,
            });
            // Multi-line range (new side): attach `line_range` from the commit diffs.
            if let Some(start) = start_line.filter(|s| *s != l) {
                let changes = fetch_commit_changes(repo_path, &enc, sha).await;
                position["line_range"] = gl_range_from_changes(&changes, p, "new", start, l);
            }
            let payload = serde_json::json!({ "body": body, "position": position });
            run_glab_ex(
                Some(repo_path),
                &json_body_args("POST", &endpoint),
                Some(&payload.to_string()),
                &[],
                GLAB_NETWORK_TIMEOUT,
            )
            .await
            .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Posted))?;
        }
        _ => {
            glab_write_fields(
                repo_path,
                "POST",
                &endpoint,
                &note_fields(body),
                &[],
                LandedWrite::Posted,
            )
            .await?;
        }
    }
    Ok(())
}

/// Edit a commit comment (`PUT …/commits/{sha}/discussions/{did}/notes/{nid}`).
/// Empty-body guard + composite-id parse both run BEFORE the request.
pub async fn commit_comment_edit(
    repo_path: &str,
    sha: &str,
    comment_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    validate_commit_sha(sha)?;
    let (did, nid) = parse_commit_comment_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/repository/commits/{sha}/discussions/{did}/notes/{nid}");
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &note_fields(body),
        &[],
        LandedWrite::Saved("comment"),
    )
    .await?;
    Ok(())
}

/// Delete a commit comment (`DELETE …/commits/{sha}/discussions/{did}/notes/{nid}`).
/// Composite-id parse runs BEFORE the request.
pub async fn commit_comment_delete(repo_path: &str, sha: &str, comment_id: &str) -> AppResult<()> {
    validate_commit_sha(sha)?;
    let (did, nid) = parse_commit_comment_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/repository/commits/{sha}/discussions/{did}/notes/{nid}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Merge requests (write) ────────────────────────────────────────────────────
//
// Comment (note), close/reopen, title/body edit, approve/unapprove, and merge —
// mirroring the gh_pr_* commands and dispatching through forge_pr_*. (Full reviews
// stay GitHub-only.) Same shapes as the issue writes: comment and title/body edit send
// a JSON body on stdin (`glab_write_fields`), close/reopen a `state_event` field.
// Unlike issue close, MR close has no reason on either platform.

/// `glab --version` read as the health probe reads it, or `None` when the probe fails
/// for any reason.
async fn glab_version_line() -> Option<String> {
    let out = run_glab_raw(None, &["--version"], GLAB_TIMEOUT)
        .await
        .ok()?;
    if out.code != 0 {
        return None;
    }
    crate::attachments::version_line(&out.stdout_lossy(), &out.stderr)
}

/// Every attachment check for a GitLab post: the glab version gate (GitLab has no host gate),
/// the as-bot refusal, then the structural checks. `None` (or no names) skips them all.
pub(crate) async fn glab_attach_checks(
    body: &str,
    refs: Option<crate::attachments::AttachmentRefs>,
    as_bot: bool,
) -> AppResult<Option<crate::attachments::StagedRefs>> {
    let Some(refs) = crate::attachments::normalize(refs) else {
        return Ok(None);
    };
    let version = glab_version_line().await;
    crate::attachments::attach_gate_verdict(
        crate::attachments::AttachForge::GitLab,
        None,
        version.as_deref(),
        as_bot,
    )?;
    crate::attachments::checked_refs(body, refs).await
}

/// The 413 reason in the upload refusal.
const UPLOAD_TOO_LARGE: &str = "it is larger than this project allows";
/// The reason when an upload exited 0 without a usable `url`.
const UPLOAD_UNREADABLE: &str = "GitLab's reply couldn't be read";

/// What the upload refusal says did not happen: a comment or create is not posted, an
/// edit is not saved. `AfterPush` is a merge request whose branch is already pushed: its
/// refusal says neither, since `mr_post_error`'s pushed lead wraps it.
#[derive(Clone, Copy, Debug)]
pub(crate) enum UploadVerb {
    Posted,
    Saved,
    AfterPush,
}

impl UploadVerb {
    fn lead(self) -> &'static str {
        match self {
            Self::Posted => "Nothing was posted. ",
            Self::Saved => "Nothing was saved. ",
            Self::AfterPush => "",
        }
    }
}

fn upload_refusal(verb: UploadVerb, name: &str, reason: &str) -> AppError {
    AppError::Glab(format!(
        "{}GitLab didn't accept {name}: {reason}.",
        verb.lead()
    ))
}

/// Why a failed upload call was refused: the 413 sentence, else glab's stderr without
/// its `glab: ` lead or a trailing period.
fn upload_failure_reason(code: i32, stderr: &str) -> String {
    if glab_http_status(stderr) == Some(413) {
        return UPLOAD_TOO_LARGE.to_string();
    }
    let reason = stderr.trim();
    let reason = reason.strip_prefix("glab: ").unwrap_or(reason);
    let reason = reason.strip_suffix('.').unwrap_or(reason);
    if reason.is_empty() {
        format!("glab exited with code {code}")
    } else {
        reason.to_string()
    }
}

/// A project-relative upload URL that can sit inside `](...)` unchanged and stays
/// under `/uploads/`. The secret and file name keep GitLab's own shape, which it
/// sanitizes and has changed, so only escapes, controls and dot segments are refused.
fn upload_url_ok(url: &str) -> bool {
    url.strip_prefix("/uploads/").is_some_and(|rest| {
        !rest.contains(|c: char| {
            c.is_whitespace() || c.is_control() || matches!(c, '(' | ')' | '\\' | '<' | '>')
        }) && !rest.split('/').any(|seg| {
            // A server or browser may decode `%2e` before resolving dot segments.
            let seg = seg.to_ascii_lowercase().replace("%2e", ".");
            seg == "." || seg == ".."
        })
    })
}

#[derive(Deserialize)]
struct UploadReply {
    url: Option<String>,
}

/// One upload call's result: the `url` of an exit-0 reply, else the upload refusal.
fn upload_outcome(verb: UploadVerb, name: &str, out: &GlabOutput) -> AppResult<String> {
    if out.code != 0 {
        return Err(upload_refusal(
            verb,
            name,
            &upload_failure_reason(out.code, &out.stderr),
        ));
    }
    serde_json::from_str::<UploadReply>(&out.stdout_lossy())
        .ok()
        .and_then(|r| r.url)
        .filter(|url| upload_url_ok(url))
        .ok_or_else(|| upload_refusal(verb, name, UPLOAD_UNREADABLE))
}

/// Uploads one staged file to the project `enc` and returns its `/uploads/...` URL.
async fn glab_upload(
    repo_path: &str,
    enc: &str,
    path: &std::path::Path,
    name: &str,
    verb: UploadVerb,
) -> AppResult<String> {
    let endpoint = format!("projects/{enc}/uploads");
    let file_arg = format!("file=@{}", path.display());
    let out = run_glab_raw(
        Some(repo_path),
        &["api", "--method", "POST", &endpoint, "--form", &file_arg],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| upload_refusal(verb, name, &e.to_string()))?;
    upload_outcome(verb, name, &out)
}

/// Replaces every `](NAME)` with `](URL)`, the reference rule the checks used.
pub(crate) fn rewrite_body(body: &str, uploaded: &[(String, String)]) -> String {
    use crate::attachments::reference_token;
    uploaded.iter().fold(body.to_string(), |text, (name, url)| {
        text.replace(&reference_token(name), &reference_token(url))
    })
}

/// A write's fields as ONE JSON object, every value a JSON string: the request `glab
/// api -f key=value` builds for a non-GET call, sent on stdin instead of argv.
fn glab_fields_json(fields: &[(&'static str, String)]) -> String {
    let object: serde_json::Map<String, serde_json::Value> = fields
        .iter()
        .map(|(key, value)| ((*key).to_string(), serde_json::Value::from(value.as_str())))
        .collect();
    serde_json::Value::Object(object).to_string()
}

/// The one path this module's note, create and title/description writes take to glab:
/// `fields` as a JSON body on `glab api --input -`, so text of any length or line count
/// stays off argv. No `-f` may ride beside it: with `--input`, glab moves `-f` fields to
/// the query string. `envs` is a bot token pair or empty. A timed-out run may still
/// have landed, so its Err says so for `write`.
async fn glab_write_fields(
    repo_path: &str,
    method: &str,
    endpoint: &str,
    fields: &[(&'static str, String)],
    envs: &[(&str, &str)],
    write: LandedWrite,
) -> AppResult<GlabOutput> {
    let input = glab_fields_json(fields);
    run_glab_ex(
        Some(repo_path),
        &json_body_args(method, endpoint),
        Some(&input),
        envs,
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", write))
}

/// `run_glab` for a write whose timeout may still have landed: its Err says so for
/// `write`. Not the only hedged path: `glab_write_fields` hedges JSON-body writes, and some
/// writes map `timed_out_write` at their own run.
async fn glab_write(repo_path: &str, args: &[&str], write: LandedWrite) -> AppResult<GlabOutput> {
    run_glab(Some(repo_path), args, GLAB_NETWORK_TIMEOUT)
        .await
        .map_err(|e| crate::forge::timed_out_write(e, "GitLab", write))
}

/// A note's fields.
fn note_fields(body: &str) -> Vec<(&'static str, String)> {
    vec![("body", body.to_string())]
}

/// An issue edit's fields.
fn edit_issue_fields(title: &str, body: &str) -> Vec<(&'static str, String)> {
    vec![
        ("title", title.to_string()),
        ("description", body.to_string()),
    ]
}

/// An MR edit's fields. `target_branch` is a member ONLY when retargeting: an absent
/// field leaves the MR's target untouched.
fn edit_mr_fields(title: &str, body: &str, base: Option<&str>) -> Vec<(&'static str, String)> {
    let mut fields = edit_issue_fields(title, body);
    fields.extend(base.map(|base| ("target_branch", base.to_string())));
    fields
}

/// The optional create members: labels as a comma-joined name list, assignees as
/// comma-joined ids, each absent when empty so create behavior is unchanged.
fn create_extra_fields(labels: &[String], ids: &[u64]) -> Vec<(&'static str, String)> {
    let mut fields = Vec::new();
    if !labels.is_empty() {
        fields.push(("labels", labels.join(",")));
    }
    if !ids.is_empty() {
        let ids: Vec<String> = ids.iter().map(u64::to_string).collect();
        fields.push(("assignee_ids", ids.join(",")));
    }
    fields
}

/// An issue create's fields; `milestone_id` only when set.
fn create_issue_fields(
    title: &str,
    body: &str,
    labels: &[String],
    ids: &[u64],
    milestone: Option<u64>,
) -> Vec<(&'static str, String)> {
    let mut fields = edit_issue_fields(title, body);
    fields.extend(create_extra_fields(labels, ids));
    fields.extend(milestone.map(|m| ("milestone_id", m.to_string())));
    fields
}

/// An MR create's fields.
fn create_mr_fields(
    head: &str,
    base: &str,
    full_title: &str,
    body: &str,
    labels: &[String],
    ids: &[u64],
) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("source_branch", head.to_string()),
        ("target_branch", base.to_string()),
    ];
    fields.extend(edit_issue_fields(full_title, body));
    fields.extend(create_extra_fields(labels, ids));
    fields
}

/// A release edit's fields: `name` trimmed and `description` untrimmed, each only when
/// it has text, so an empty one leaves the release's value unchanged; `clear_notes`
/// with empty notes sends an empty `description`, which empties the release's notes.
fn release_edit_fields(title: &str, notes: &str, clear_notes: bool) -> Vec<(&'static str, String)> {
    let mut fields = Vec::new();
    if !title.trim().is_empty() {
        fields.push(("name", title.trim().to_string()));
    }
    if !notes.trim().is_empty() {
        fields.push(("description", notes.to_string()));
    } else if clear_notes {
        fields.push(("description", String::new()));
    }
    fields
}

/// A release create's fields: `tag_name`, then `ref` (trimmed) only when set, then the
/// edit's members.
fn release_create_fields(
    tag: &str,
    target: &str,
    title: &str,
    notes: &str,
) -> Vec<(&'static str, String)> {
    let mut fields = vec![("tag_name", tag.to_string())];
    if !target.trim().is_empty() {
        fields.push(("ref", target.trim().to_string()));
    }
    fields.extend(release_edit_fields(title, notes, false));
    fields
}

/// A project-settings save's fields, every value the string `-f` sent (booleans as
/// `true`/`false`, topics comma-joined); `default_branch` only when one is chosen, since
/// an empty project has none.
fn repo_settings_fields(input: &GitLabRepoSettingsInput) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("description", input.description.clone()),
        ("topics", input.topics.join(",")),
        ("issues_access_level", input.issues_access_level.clone()),
        (
            "merge_requests_access_level",
            input.merge_requests_access_level.clone(),
        ),
        ("wiki_access_level", input.wiki_access_level.clone()),
        ("snippets_access_level", input.snippets_access_level.clone()),
        ("forking_access_level", input.forking_access_level.clone()),
        ("merge_method", input.merge_method.clone()),
        ("squash_option", input.squash_option.clone()),
        (
            "remove_source_branch_after_merge",
            input.remove_source_branch_after_merge.to_string(),
        ),
        (
            "only_allow_merge_if_pipeline_succeeds",
            input.only_allow_merge_if_pipeline_succeeds.to_string(),
        ),
        (
            "only_allow_merge_if_all_discussions_are_resolved",
            input
                .only_allow_merge_if_all_discussions_are_resolved
                .to_string(),
        ),
    ];
    fields.extend(input.default_branch.clone().map(|b| ("default_branch", b)));
    fields
}

/// Uploads every staged file in order to the project `enc`, then returns `body` with
/// each reference pointing at its upload. Every staged file is found before the first
/// upload, and every failure stops before anything is posted.
async fn upload_and_rewrite(
    repo_path: &str,
    enc: &str,
    body: &str,
    staged: &crate::attachments::StagedRefs,
    verb: UploadVerb,
) -> AppResult<String> {
    if let Some(gone) = staged.names.iter().find(|n| !staged.dir.join(n).is_file()) {
        return Err(crate::attachments::no_longer_attached(gone));
    }
    let mut uploaded = Vec::with_capacity(staged.names.len());
    for name in &staged.names {
        let path = staged.dir.join(name);
        let url = glab_upload(repo_path, enc, &path, name, verb)
            .await
            .map_err(|refusal| upload_failure(path.is_file(), name, refusal))?;
        uploaded.push((name.clone(), url));
    }
    Ok(rewrite_body(body, &uploaded))
}

/// A failed upload of `name`: when the staged file is gone (`present` false) that is the
/// cause, whatever the upload reported, a timeout included; else the upload's refusal.
fn upload_failure(present: bool, name: &str, refusal: AppError) -> AppError {
    if present {
        refusal
    } else {
        crate::attachments::no_longer_attached(name)
    }
}

/// [`upload_and_rewrite`] into the project `enc`: the body to send in place of `body`.
/// The write then targets that same `enc`. An Err keeps every staged file and nothing
/// has been posted.
pub(crate) async fn body_with_uploads(
    repo_path: &str,
    enc: &str,
    body: &str,
    staged: &crate::attachments::StagedRefs,
    verb: UploadVerb,
) -> AppResult<String> {
    upload_and_rewrite(repo_path, enc, body, staged, verb).await
}

/// Posts a note whose body references staged images: uploads them to this project,
/// rewrites the references, then POSTs `projects/<enc>/<endpoint_tail>`. An Err keeps
/// every staged file; an Ok releases them best-effort (a failed delete waits for the
/// 24 h sweep).
pub async fn post_note_with_images(
    repo_path: &str,
    endpoint_tail: &str,
    body: &str,
    staged: &crate::attachments::StagedRefs,
) -> AppResult<crate::attachments::CommentOutcome> {
    let enc = encode_project(&project_path(repo_path).await?);
    let body = upload_and_rewrite(repo_path, &enc, body, staged, UploadVerb::Posted).await?;
    let endpoint = format!("projects/{enc}/{endpoint_tail}");
    glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &note_fields(&body),
        &[],
        LandedWrite::Posted,
    )
    .await?;
    crate::attachments::release_posted(staged, &[]).await;
    Ok(crate::attachments::CommentOutcome::default())
}

#[cfg(test)]
mod attach_tests {
    use super::*;

    fn out(code: i32, stdout: &str, stderr: &str) -> GlabOutput {
        GlabOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    fn glab_msg(r: AppResult<String>) -> String {
        match r {
            Err(AppError::Glab(m)) => m,
            other => panic!("expected AppError::Glab, got {other:?}"),
        }
    }

    /// `source` (CRLF read as LF) without each column-0 `#[cfg(test)]` + `mod name` item: a
    /// block through its first column-0 `}` line, or a `mod name;` or `mod name {}` line.
    /// Any other `#[cfg(test)]` site panics, since where it ends is not known.
    fn production_text(source: &str) -> String {
        let source = source.replace("\r\n", "\n");
        let mut kept = String::new();
        let mut from = 0;
        while let Some(found) = source[from..].find("#[cfg(test)]") {
            let at = from + found;
            let end = source[at..]
                .strip_prefix("#[cfg(test)]\nmod ")
                .filter(|_| at == 0 || source[..at].ends_with('\n'))
                .and_then(|item| {
                    let line = item.split('\n').next().unwrap_or_default();
                    let line_end = source.len() - item.len() + line.len();
                    let tail =
                        line.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
                    let rest = &source[line_end..];
                    let close = rest
                        .find("\n}")
                        .filter(|&i| matches!(rest[i + 2..].chars().next(), None | Some('\n')));
                    match tail {
                        _ if tail.len() == line.len() => None,
                        ";" | " {}" => Some(line_end),
                        " {" => close.map(|i| line_end + i + 2),
                        _ => None,
                    }
                });
            let Some(end) = end else {
                let site: Vec<&str> = source[at..].lines().take(2).collect();
                panic!("production_text cannot cut this #[cfg(test)] site: {site:?}");
            };
            kept.push_str(&source[from..at]);
            from = end;
        }
        kept + &source[from..]
    }

    #[test]
    fn production_text_cuts_only_the_test_module_forms_it_knows() {
        let after = "fn kept() {\n    glab_upload(x);\n}\n";
        let cut = |module: &str| production_text(&["fn a() {}\n", module, after].concat());
        let expected = ["fn a() {}\n", "\n", after].concat();
        assert_eq!(cut("#[cfg(test)]\nmod t {\n    fn b() {}\n}\n"), expected);
        assert_eq!(cut("#[cfg(test)]\nmod t;\n"), expected);
        assert_eq!(cut("#[cfg(test)]\nmod t {}\n"), expected);
        assert_eq!(cut("#[cfg(test)]\r\nmod t;\r\n"), expected);
        for unknown in [
            "#[cfg(test)]\npub(crate) mod t {\n}\n",
            "#[cfg(test)]\n#[allow(dead_code)]\nmod t {\n}\n",
            "#[cfg(test)]\nmod t { fn b() {} }\n",
            "#[cfg(test)]\nmod t {\n    fn b() {}\n});\n",
            "    #[cfg(test)]\n    mod t {\n    }\n",
        ] {
            assert!(
                std::panic::catch_unwind(|| cut(unknown)).is_err(),
                "{unknown:?}"
            );
        }
    }

    /// Both occur in `body`, and the first `earlier` comes before the first `later`.
    fn precedes(body: &str, earlier: &str, later: &str) -> bool {
        body.find(earlier)
            .zip(body.find(later))
            .is_some_and(|(e, l)| e < l)
    }

    /// `body` with the first `a` and the first `b` exchanged.
    fn swap_first(body: &str, a: &str, b: &str) -> String {
        body.replacen(a, "@@swap@@", 1)
            .replacen(b, a, 1)
            .replacen("@@swap@@", b, 1)
    }

    /// Every token occurs in `body`, the first of each in the order given.
    fn in_order(body: &str, tokens: &[&str]) -> bool {
        tokens
            .windows(2)
            .all(|pair| precedes(body, pair[0], pair[1]))
    }

    /// Each pin reads call tokens only, so a reformat, a re-spelled argument or an import
    /// stays green, and a moved or removed call goes red. Every pin runs its own control.
    #[test]
    fn every_gitlab_attached_route_uploads_only_through_the_core() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        let forge = include_str!("mod.rs");
        let production = production_text(gitlab);
        assert!(!production.contains("mod attach_tests"));
        let core = "upload_and_rewrite";
        let defined = |text: &str| text.matches(&format!("fn {core}(")).count();
        assert_eq!(defined(&production), 1);
        assert_eq!(defined(&format!("{production}\nfn {core}(")), 2);
        let code = |text: String| {
            text.lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let gitlab_code = code(production);
        let forge_code = code(production_text(forge));
        // The core holds the only upload call, and only `glab_upload` (the endpoint) and
        // `upload_url_ok` (the prefix) spell `/uploads`.
        let spelled_once = |gitlab: &str, forge: &str| {
            gitlab.matches("glab_upload").count() == 2
                && gitlab.matches("/uploads").count() == 2
                && forge.matches("/uploads").count() == 0
        };
        assert!(spelled_once(&gitlab_code, &forge_code));
        let extra_call = format!("{gitlab_code}\nglab_upload(x)");
        assert!(!spelled_once(&extra_call, &forge_code));
        let extra_endpoint = format!("{forge_code}\n/uploads");
        assert!(!spelled_once(&gitlab_code, &extra_endpoint));
        for name in ["glab_upload", "upload_url_ok"] {
            let body = wiring_body(gitlab, name);
            assert_eq!(body.matches("/uploads").count(), 1, "{name}\n{body}");
            let moved = body.replace("/uploads", "/files");
            assert_eq!(moved.matches("/uploads").count(), 0, "{name}: control");
        }
        // Every staged file is found before the upload loop, so a missing one uploads nothing.
        let found_first = |body: &str| precedes(body, "no_longer_attached(", "glab_upload(");
        let body = wiring_body(gitlab, core);
        assert!(found_first(&body), "{body}");
        let swapped = swap_first(&body, "no_longer_attached(", "glab_upload(");
        assert!(!found_first(&swapped), "the control must flip");
        // Each route reaches the uploads only through the core and the write after them.
        let routes: [(&str, &str, &[&str]); 8] = [
            (gitlab, "body_with_uploads", &["upload_and_rewrite("]),
            (gitlab, "post_note_with_images", &["upload_and_rewrite("]),
            (gitlab, "create_mr", &["upload_and_rewrite("]),
            (
                forge,
                "forge_pr_edit",
                &["project_path(", "body_with_uploads(", "edit_mr_in("],
            ),
            (
                forge,
                "forge_issue_edit",
                &["project_path(", "body_with_uploads(", "edit_issue_in("],
            ),
            (
                forge,
                "forge_issue_create",
                &[
                    "project_path(",
                    "create_assignee_ids(",
                    "body_with_uploads(",
                    "create_issue_in(",
                ],
            ),
            (forge, "forge_pr_comment", &["post_note_with_images("]),
            (forge, "forge_issue_comment", &["post_note_with_images("]),
        ];
        for (source, name, calls) in routes {
            let body = wiring_body(source, name);
            let holds = |body: &str| calls.iter().all(|call| body.contains(call));
            assert!(holds(&body), "{name}: {calls:?}\n{body}");
            for call in calls {
                assert!(
                    !holds(&body.replace(call, "moved(")),
                    "{name}: {call} control"
                );
            }
        }
        // The assignee lookup precedes the first upload: a lookup miss uploads nothing.
        let looked_up = |body: &str| precedes(body, "create_assignee_ids(", "body_with_uploads(");
        let create = wiring_body(forge, "forge_issue_create");
        assert!(looked_up(&create), "{create}");
        let swapped = swap_first(&create, "create_assignee_ids(", "body_with_uploads(");
        assert!(!looked_up(&swapped), "the control must flip");
    }

    /// The function named by the last `fn <name>(` or `fn <name><` in `before`.
    fn enclosing_fn(before: &str) -> String {
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        before
            .rmatch_indices("fn ")
            .filter(|&(at, _)| !before[..at].ends_with(ident))
            .find_map(|(at, _)| {
                let rest = &before[at + 3..];
                let name = &rest[..rest.find(|c: char| !ident(c)).unwrap_or(rest.len())];
                let next = rest[name.len()..].chars().next();
                (!name.is_empty() && matches!(next, Some('(' | '<'))).then(|| name.to_string())
            })
            .unwrap_or_default()
    }

    /// (file under `src/`, enclosing function, callee) for every call in `files` of the
    /// upload core, its two wrappers and `glab_upload`, sorted. gitlab.rs and forge/mod.rs
    /// count their production text; every other file counts whole, its tests included.
    fn upload_callers(files: &[(String, String)]) -> Vec<(String, String, String)> {
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let mut found = Vec::new();
        for (path, text) in files {
            let text = if path.ends_with("forge/gitlab.rs") || path.ends_with("forge/mod.rs") {
                production_text(text)
            } else {
                text.replace("\r\n", "\n")
            };
            let code = text
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join("\n");
            let file = path.rsplit_once("/src/").map_or(path.as_str(), |(_, f)| f);
            for callee in [
                "upload_and_rewrite",
                "body_with_uploads",
                "post_note_with_images",
                "glab_upload",
            ] {
                for (at, _) in code.match_indices(&format!("{callee}(")) {
                    let before = &code[..at];
                    if before.ends_with("fn ") || before.ends_with(ident) {
                        continue;
                    }
                    let caller = enclosing_fn(before);
                    found.push((file.to_string(), caller, callee.to_string()));
                }
            }
        }
        found.sort();
        found
    }

    /// Every call of the upload core and its wrappers under `src/`, attributed to its
    /// enclosing function, is exactly this roster.
    #[test]
    fn every_upload_core_caller_is_on_the_roster() {
        use crate::github::repo_meta::tests::rust_sources;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_sources(&root, &mut files);
        for needed in [
            "forge/gitlab.rs",
            "forge/mod.rs",
            "github/pr.rs",
            "mcp_server/write_forge.rs",
        ] {
            assert!(
                files.iter().any(|(path, _)| path.ends_with(needed)),
                "{needed} was not read"
            );
        }
        let entry = |(file, caller, callee): (&str, &str, &str)| {
            (file.to_string(), caller.to_string(), callee.to_string())
        };
        let mut roster: Vec<_> = [
            ("forge/gitlab.rs", "body_with_uploads", "upload_and_rewrite"),
            (
                "forge/gitlab.rs",
                "post_note_with_images",
                "upload_and_rewrite",
            ),
            ("forge/gitlab.rs", "create_mr", "upload_and_rewrite"),
            ("forge/gitlab.rs", "upload_and_rewrite", "glab_upload"),
            ("forge/mod.rs", "forge_pr_edit", "body_with_uploads"),
            ("forge/mod.rs", "forge_issue_edit", "body_with_uploads"),
            ("forge/mod.rs", "forge_issue_create", "body_with_uploads"),
            ("forge/mod.rs", "forge_pr_comment", "post_note_with_images"),
            (
                "forge/mod.rs",
                "forge_issue_comment",
                "post_note_with_images",
            ),
        ]
        .into_iter()
        .map(entry)
        .collect();
        roster.sort();
        assert_eq!(upload_callers(&files), roster);
        // A call from a file off the roster is attributed to its function.
        let mut rogue = files.clone();
        let text = "fn rogue() { gitlab::body_with_uploads(a) }";
        rogue.push(("src/x.rs".to_string(), text.to_string()));
        let rogue = upload_callers(&rogue);
        assert!(rogue.contains(&entry(("src/x.rs", "rogue", "body_with_uploads"))));
        assert_ne!(rogue, roster);
        // A second wrapper call inside a roster function.
        let mut twice = files.clone();
        let (_, forge) = twice
            .iter_mut()
            .find(|(path, _)| path.ends_with("forge/mod.rs"))
            .unwrap();
        let call = "gitlab::body_with_uploads(";
        *forge = forge.replacen(call, &format!("{call}x); {call}"), 1);
        assert_ne!(upload_callers(&twice), roster);
        // A roster call renamed away drops exactly its own entry.
        let mut dropped = files.clone();
        let (_, forge) = dropped
            .iter_mut()
            .find(|(path, _)| path.ends_with("forge/mod.rs"))
            .unwrap();
        *forge = forge.replacen(call, "gitlab::body_unlisted(", 1);
        let lost = entry(("forge/mod.rs", "forge_pr_edit", "body_with_uploads"));
        let expected: Vec<_> = roster.iter().filter(|e| **e != lost).cloned().collect();
        assert_eq!(expected.len(), roster.len() - 1);
        assert_eq!(upload_callers(&dropped), expected);
    }

    /// Each GitLab attached route reads its project once (`create_mr` reads `origin` once
    /// and derives the project from it), looks its assignees up in that project, uploads
    /// into it, then writes; `create_mr` re-checks `origin` and pushes before it uploads.
    #[test]
    fn every_gitlab_attached_route_reads_its_project_before_uploading() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        let forge = include_str!("mod.rs");
        let routes: [(&str, &str, &str, &[&str]); 6] = [
            (
                forge,
                "forge_pr_edit",
                "project_path(",
                &["project_path(", "body_with_uploads(", "edit_mr_in("],
            ),
            (
                forge,
                "forge_issue_edit",
                "project_path(",
                &["project_path(", "body_with_uploads(", "edit_issue_in("],
            ),
            (
                forge,
                "forge_issue_create",
                "project_path(",
                &[
                    "project_path(",
                    "create_assignee_ids(",
                    "body_with_uploads(",
                    "create_issue_in(",
                ],
            ),
            (
                gitlab,
                "create_issue",
                "project_path(",
                &["project_path(", "create_assignee_ids(", "create_issue_in("],
            ),
            (
                gitlab,
                "post_note_with_images",
                "project_path(",
                &["project_path(", "upload_and_rewrite("],
            ),
            (
                gitlab,
                "create_mr",
                "git_remote_url(",
                &[
                    "git_remote_url(",
                    "clone_credential_config(",
                    "project_path_from_url(",
                    "create_assignee_ids(",
                    "refuse_moved_origin(",
                    "run_git_mutating_with_creds_for_branch(",
                    "upload_and_rewrite(",
                ],
            ),
        ];
        for (source, name, read, tokens) in routes {
            let read_once = |body: &str| body.matches(read).count() == 1;
            let body = wiring_body(source, name);
            assert!(in_order(&body, tokens), "{name}: {tokens:?}\n{body}");
            assert!(read_once(&body), "{name}\n{body}");
            for pair in tokens.windows(2) {
                let swapped = swap_first(&body, pair[0], pair[1]);
                assert!(!in_order(&swapped, tokens), "{name}: swapping {pair:?}");
            }
            let again = format!("{body}\n{read}x)");
            assert!(!read_once(&again), "{name}: a second read must flip");
        }
    }

    /// `create_mr` reads the project only from its one `origin` read, and looks assignees
    /// up only through the lookup that takes that project, both before the push.
    #[test]
    fn create_mr_derives_every_project_use_from_one_origin_read() {
        use crate::github::repo_meta::tests::wiring_body;
        const PUSH: &str = "run_git_mutating_with_creds_for_branch(";
        let pinned = |body: &str| {
            body.matches("git_remote_url(").count() == 1
                && body.matches("project_path(").count() == 0
                && body.matches("project_path_from_url(").count() == 1
                && body.matches("create_assignee_ids(").count() == 1
                && !body.contains("resolve_assignee_ids")
                && precedes(body, "git_remote_url(", PUSH)
                && precedes(body, "create_assignee_ids(", PUSH)
        };
        let body = wiring_body(include_str!("gitlab.rs"), "create_mr");
        assert!(pinned(&body), "{body}");
        let reread = format!("{body}\nproject_path(x)");
        assert!(!pinned(&reread), "a second project read must flip");
        let late = body.replacen("git_remote_url(", "deferred(", 1) + "\ngit_remote_url(x)";
        assert!(!pinned(&late), "an origin read after the push must flip");
        let lookup =
            body.replacen("create_assignee_ids(", "deferred(", 1) + "\ncreate_assignee_ids(x)";
        assert!(!pinned(&lookup), "a lookup after the push must flip");
        let direct = body.replace("create_assignee_ids(", "resolve_assignee_ids(");
        assert!(
            !pinned(&direct),
            "a lookup that reads its own project must flip"
        );
    }

    /// A GitLab create reads its reply through its tolerant reader only after the run's own
    /// `?`, so a rejected write never reaches the reader; a reply that isn't JSON is the
    /// reader's Err, returned before the merge request's staged files are released.
    #[test]
    fn gitlab_creates_classify_their_reply_after_the_run() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        let forge = include_str!("mod.rs");
        // Text after `from`, up to the first `to` after it.
        let between = |body: &str, from: &str, to: &str| -> Option<String> {
            let start = body.find(from)? + from.len();
            let end = body[start..].find(to)?;
            Some(body[start..start + end].to_string())
        };
        for (name, run, reader) in [
            ("create_mr", "glab_write_fields(", "created_ref("),
            ("create_issue_in", "glab_write_fields(", "created_ref("),
            (
                "create_release",
                "glab_write_fields(",
                "created_release_url(",
            ),
        ] {
            let tolerant = |body: &str| body.contains(reader) && !body.contains("gl_unreadable(");
            let body = wiring_body(gitlab, name);
            assert!(tolerant(&body), "{name}\n{body}");
            let strict = format!("{body}\ngl_unreadable(x)");
            assert!(!tolerant(&strict), "{name}: the control must flip");
            // The run's own `?`, compared with all whitespace removed: `create_mr` maps its
            // POST through the push lead first.
            let awaited = match name {
                "create_mr" => ".await.map_err(mr_post_error)?",
                _ => ".await?",
            };
            let squeezed = |s: &str| s.split_whitespace().collect::<String>();
            let after_run = |body: &str| {
                precedes(body, run, reader)
                    && between(body, run, reader).is_some_and(|s| squeezed(&s).contains(awaited))
            };
            assert!(after_run(&body), "{name}\n{body}");
            let early = swap_first(&body, run, reader);
            assert!(
                !after_run(&early),
                "{name}: a reader ahead of the run must flip"
            );
            if name == "create_mr" {
                // The POST's own map, not the upload's ahead of it.
                let post = body.find(run).unwrap();
                let (head, tail) = body.split_at(post);
                let tail = tail.replacen(".map_err(mr_post_error)?", ".map_err(mr_post_error)", 1);
                let unchecked = format!("{head}{tail}");
                assert_ne!(unchecked, body);
                assert!(!after_run(&unchecked), "create_mr: a dropped `?` must flip");
            }
        }
        // The reader's own `?` ends its statement, and nothing fallible follows it before
        // the staged files are released.
        let released = |body: &str| {
            between(body, "created_ref(", "release_posted(").is_some_and(|s| {
                s.split_once(")?;")
                    .is_some_and(|(call, rest)| !call.contains(';') && !rest.contains('?'))
            })
        };
        let mr = wiring_body(gitlab, "create_mr");
        assert!(released(&mr), "{mr}");
        let step = mr.replacen("release_posted(", "step().await?; release_posted(", 1);
        assert!(!released(&step), "create_mr: a fallible step must flip");
        let unchecked = mr.replacen("\"merge request\", true)?;", "\"merge request\", true);", 1);
        assert_ne!(unchecked, mr);
        assert!(
            !released(&unchecked),
            "create_mr: a reader without `?` must flip"
        );
        // The write statement's own `?` is legitimate; nothing fallible follows it.
        let settled = |body: &str| {
            between(body, "create_issue_in(", "created_outcome(")
                .and_then(|s| s.split_once(';').map(|(_, rest)| rest.to_string()))
                .is_some_and(|rest| !rest.contains('?'))
        };
        let create = wiring_body(forge, "forge_issue_create");
        assert!(settled(&create), "{create}");
        let lookup = create.replacen("created_outcome(", "lookup().await?; created_outcome(", 1);
        assert!(
            !settled(&lookup),
            "forge_issue_create: the control must flip"
        );
    }

    #[test]
    fn created_ref_reads_each_field_on_its_own() {
        let url = "https://gitlab.com/g/p/-/merge_requests/12";
        let rows: [(&str, u64, &str); 10] = [
            ("", 0, ""),
            ("   ", 0, ""),
            ("null", 0, ""),
            ("[]", 0, ""),
            ("\"x\"", 0, ""),
            (r#"{"message":"201 Created"}"#, 0, ""),
            (r#"{"iid":"12","web_url":7}"#, 0, ""),
            (r#"{"iid":12}"#, 12, ""),
            (
                r#"{"web_url":"https://gitlab.com/g/p/-/merge_requests/12"}"#,
                0,
                url,
            ),
            (
                r#"{"iid":12,"web_url":"https://gitlab.com/g/p/-/merge_requests/12","extra":null}"#,
                12,
                url,
            ),
        ];
        for (reply, number, link) in rows {
            let got = created_ref(reply, "merge request", true).unwrap();
            assert_eq!((got.number, got.url.as_str()), (number, link), "{reply:?}");
        }
        let html = "<html><body>502 Bad Gateway</body></html>";
        let hedged = [
            "{\"iid\":12,\"web_url\":\"https://gitlab.com/g/p/-/merge_",
            html,
            "warning: token expires soon\n{\"iid\":12,\"web_url\":\"https://gitlab.com/g/p/-/merge_requests/12\"}",
        ];
        let pushed =
            crate::forge::created_reply_unreadable(Provider::GitLab, "merge request", true);
        // The ref has no Debug, so an Ok shows as its fields.
        let outcome = |reply: &str, noun: &str, after_push: bool| {
            created_ref(reply, noun, after_push)
                .map(|r| (r.number, r.url))
                .map_err(|e| e.to_string())
        };
        for reply in hedged {
            let got = outcome(reply, "merge request", true);
            assert_eq!(got, Err(pushed.to_string()), "{reply:?}");
        }
        assert!(pushed
            .to_string()
            .starts_with("The branch was pushed. GitLab accepted the request"));
        let issue = outcome(html, "issue", false);
        assert_eq!(
            issue,
            Err("GitLab accepted the request but its reply couldn't be read, so the issue may already exist. Check before creating it again.".to_string())
        );
    }

    #[test]
    fn created_release_url_reads_only_a_string_self_link() {
        let url = "https://gitlab.com/g/p/-/releases/v1";
        let full = format!(r#"{{"_links":{{"self":"{url}"}}}}"#);
        assert_eq!(created_release_url(&full).unwrap(), url);
        for reply in [
            "{}",
            r#"{"_links":null}"#,
            r#"{"_links":{"self":7}}"#,
            "",
            "null",
        ] {
            assert_eq!(created_release_url(reply).unwrap(), "", "{reply:?}");
        }
        let hedge = "GitLab accepted the request but its reply couldn't be read, so the release may already exist. Check before creating it again.";
        for reply in [
            "not json",
            "<!DOCTYPE html><html><body>Sign in</body></html>",
        ] {
            let got = created_release_url(reply).map_err(|e| e.to_string());
            assert_eq!(got, Err(hedge.to_string()), "{reply:?}");
        }
    }

    /// A fork reply must name the new project; anything else is the create hedge.
    #[test]
    fn forked_project_needs_a_named_project() {
        let full = r#"{"id":42,"path_with_namespace":"me/app","http_url_to_repo":"https://gitlab.com/me/app.git","web_url":"https://gitlab.com/me/app"}"#;
        let got = forked_project(full).unwrap();
        assert_eq!(got["path_with_namespace"], "me/app");
        assert_eq!(got["id"], 42);
        let hedge = crate::forge::created_reply_unreadable(Provider::GitLab, "fork", false);
        assert_eq!(
            hedge.to_string(),
            "GitLab accepted the request but its reply couldn't be read, so the fork may already exist. Check before creating it again."
        );
        for reply in [
            "",
            "not json",
            "<html><body>502 Bad Gateway</body></html>",
            "{}",
            r#"{"path_with_namespace":""}"#,
            r#"{"path_with_namespace":7}"#,
        ] {
            let got = forked_project(reply).map_err(|e| serde_json::to_value(e).unwrap());
            assert_eq!(got, Err(serde_json::to_value(&hedge).unwrap()), "{reply:?}");
        }
        assert_eq!(serde_json::to_value(&hedge).unwrap()["kind"], "glab");
    }

    /// An added time entry's reply must be time stats; an unreadable one is the create
    /// hedge, while a readable object with no fields keeps reading as zeros.
    #[test]
    fn added_time_stats_hedges_an_unreadable_reply() {
        let got = added_time_stats(
            r#"{"time_estimate":3600,"total_time_spent":900,"human_time_estimate":"1h","human_total_time_spent":"15m"}"#,
        )
        .unwrap();
        assert_eq!((got.time_estimate, got.total_time_spent), (3600, 900));
        assert_eq!(
            (
                got.human_time_estimate.as_str(),
                got.human_total_time_spent.as_str()
            ),
            ("1h", "15m")
        );
        let zeros = added_time_stats("{}").unwrap();
        assert_eq!((zeros.time_estimate, zeros.total_time_spent), (0, 0));
        assert_eq!(zeros.human_total_time_spent, "");
        let hedge = crate::forge::created_reply_unreadable(Provider::GitLab, "time entry", false);
        assert_eq!(
            hedge.to_string(),
            "GitLab accepted the request but its reply couldn't be read, so the time entry may already exist. Check before creating it again."
        );
        for reply in ["", "<html>", "null", r#"{"time_estimate":"x"}"#] {
            let got = added_time_stats(reply).map_err(|e| serde_json::to_value(e).unwrap());
            assert!(got.is_err(), "{reply:?}");
            assert_eq!(
                got.err(),
                Some(serde_json::to_value(&hedge).unwrap()),
                "{reply:?}"
            );
        }
    }

    /// Only the add route reads its reply as a create; the estimate and reset routes stay
    /// edits.
    #[test]
    fn only_add_spent_time_reads_its_reply_as_a_create() {
        use crate::github::repo_meta::tests::wiring_body;
        let flat = |s: &str| s.split_whitespace().collect::<String>();
        let guarded = |body: &str| {
            body.contains(
                r#"ifsuffix=="add_spent_time"{returnadded_time_stats(&out.stdout_lossy());}"#,
            ) && body.matches("added_time_stats(").count() == 1
        };
        let body = flat(&wiring_body(include_str!("gitlab.rs"), "write_time"));
        assert!(guarded(&body), "{body}");
        let unguarded = body.replace(r#"ifsuffix=="add_spent_time"{"#, "{");
        assert!(!guarded(&unguarded), "an unguarded call must flip");
        let widened = body.replace(r#"suffix=="add_spent_time""#, r#"!is_reset"#);
        assert!(!guarded(&widened), "a widened guard must flip");
    }

    /// Each GitLab reader classifies its reply through `created_reply` and parses nothing
    /// itself.
    #[test]
    fn gitlab_readers_classify_through_the_one_rule() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        // Converting the classified value (`from_value`) is not a parse of the reply.
        let one_rule = |body: &str| {
            let rest = body.replace("serde_json::from_value", "");
            body.matches("created_reply(").count() == 1
                && ![
                    "from_str",
                    "from_slice",
                    "from_reader(",
                    ".parse::<",
                    "serde_json::from_",
                ]
                .iter()
                .any(|token| rest.contains(token))
        };
        for reader in [
            "created_ref",
            "created_release_url",
            "forked_project",
            "added_time_stats",
        ] {
            let body = wiring_body(gitlab, reader);
            assert!(one_rule(&body), "{reader}\n{body}");
            for parse in [
                "serde_json::from_str(x)",
                "from_slice(x)",
                "serde_json::from_reader(x)",
                "from_reader(x)",
                "x.parse::<Value>()",
            ] {
                let parsed = format!("{body}\n{parse}");
                assert!(!one_rule(&parsed), "{reader}: a second parse must flip");
            }
            assert!(
                one_rule(&format!("{body}\nserde_json::from_value(x)")),
                "{reader}"
            );
            let bypassed = body.replace("created_reply(", "own_parse(");
            assert!(!one_rule(&bypassed), "{reader}: a bypassed rule must flip");
        }
    }

    /// Each route's reader names the noun and lead its timeout path names.
    #[test]
    fn gitlab_create_readers_name_their_route_noun() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        // The reader call's arguments split at top-level commas, so neither the first
        // argument's spelling nor rustfmt's one-argument-per-line form matters.
        // Each argument's trimmed byte span, so a control rewrites the argument the pin
        // parsed rather than a literal spelling of the call.
        let arg_spans = |body: &str| -> Option<Vec<(usize, usize)>> {
            let start = body.find("created_ref(")? + "created_ref(".len();
            let (mut depth, mut spans) = (0usize, vec![(start, start)]);
            for (i, c) in body[start..].char_indices() {
                let at = start + i;
                match c {
                    ')' if depth == 0 => {
                        spans.last_mut()?.1 = at;
                        let trimmed = spans.into_iter().map(|(a, b)| {
                            let lead = body[a..b].len() - body[a..b].trim_start().len();
                            (a + lead, a + lead + body[a..b].trim().len())
                        });
                        return Some(trimmed.filter(|(a, b)| a < b).collect());
                    }
                    ',' if depth == 0 => {
                        spans.last_mut()?.1 = at;
                        spans.push((at + 1, at + 1));
                    }
                    '(' => depth += 1,
                    ')' => depth -= 1,
                    _ => {}
                }
            }
            None
        };
        let reader_args = |body: &str| -> Option<Vec<String>> {
            let spans = arg_spans(body)?;
            Some(spans.iter().map(|&(a, b)| body[a..b].to_string()).collect())
        };
        let with_arg = |body: &str, n: usize, to: &str| {
            let (a, b) = arg_spans(body).expect("a created_ref( call")[n];
            format!("{}{to}{}", &body[..a], &body[b..])
        };
        let named = |body: &str, landed: &str, noun: &str, pushed: &str| {
            flat(body).contains(&flat(landed))
                && reader_args(body).is_some_and(|a| {
                    a.len() == 3 && a[1] == format!("\"{noun}\"") && a[2] == pushed
                })
        };
        let mr = wiring_body(gitlab, "create_mr");
        let mr_landed = "LandedWrite::CreatedAfterPush(\"merge request\")";
        assert!(named(&mr, mr_landed, "merge request", "true"), "{mr}");
        let issue = wiring_body(gitlab, "create_issue_in");
        assert!(
            named(&issue, "LandedWrite::Created(\"issue\")", "issue", "false"),
            "{issue}"
        );
        // rustfmt's one-argument-per-line form of the same call, built from the real body.
        let spans = arg_spans(&mr).expect("create_mr calls created_ref(");
        let lines = reader_args(&mr)
            .unwrap()
            .into_iter()
            .map(|a| format!("\n    {a},"));
        let (first, last) = (spans[0].0, spans[spans.len() - 1].1);
        let respelled = format!(
            "{}{}\n{}",
            &mr[..first],
            lines.collect::<String>(),
            &mr[last..]
        );
        assert!(
            !respelled.contains("\"merge request\", true"),
            "{respelled}"
        );
        for body in [&mr, &respelled] {
            assert!(named(body, mr_landed, "merge request", "true"), "{body}");
            let swapped = with_arg(body, 1, "\"issue\"");
            assert!(
                !named(&swapped, mr_landed, "merge request", "true"),
                "create_mr: a swapped noun must flip\n{swapped}"
            );
            let flipped = with_arg(body, 2, "false");
            assert!(
                !named(&flipped, mr_landed, "merge request", "true"),
                "create_mr: a flipped pushed flag must flip\n{flipped}"
            );
        }
    }

    /// A staged file gone mid-uploads explains the failure, whatever the upload said.
    #[test]
    fn a_vanished_staged_file_outranks_the_upload_refusal() {
        use crate::github::repo_meta::tests::wiring_body;
        let gone = upload_failure(false, "image-2.png", AppError::Timeout(120));
        assert!(
            matches!(&gone, AppError::InvalidArgument(m)
                if m == "image-2.png is no longer attached. Attach it again."),
            "{gone:?}"
        );
        let kept = upload_failure(true, "image-2.png", AppError::Glab("refused".into()));
        assert!(
            matches!(&kept, AppError::Glab(m) if m == "refused"),
            "{kept:?}"
        );
        let routed = |body: &str| precedes(body, "glab_upload(", "upload_failure(");
        let body = wiring_body(include_str!("gitlab.rs"), "upload_and_rewrite");
        assert!(routed(&body), "{body}");
        let plain = body.replace("upload_failure(", "plain(");
        assert!(!routed(&plain), "the control must flip");
    }

    /// `create_mr` pushes before it uploads, so a failed push uploads nothing, and posts
    /// only after the uploads. Its origin check is the last statement ahead of the push:
    /// nothing fallible sits between them.
    #[test]
    fn create_mr_pushes_then_uploads_then_posts() {
        use crate::github::repo_meta::tests::wiring_body;
        const CHECK: &str = "refuse_moved_origin(";
        const PUSH: &str = "run_git_mutating_with_creds_for_branch(";
        const UPLOAD: &str = "upload_and_rewrite(";
        const POST: &str = "glab_write_fields(";
        let flat = |body: String| body.split_whitespace().collect::<Vec<_>>().join(" ");
        let mr = flat(wiring_body(include_str!("gitlab.rs"), "create_mr"));
        let ordered = |body: &str| {
            let at = |token: &str| body.find(token);
            let (push, upload, post) = (at(PUSH), at(UPLOAD), at(POST));
            matches!((push, upload, post), (Some(p), Some(u), Some(w)) if p < u && u < w)
        };
        assert!(ordered(&mr), "{mr}");
        let early = swap_first(&mr, PUSH, UPLOAD);
        assert!(!ordered(&early), "an upload ahead of the push must flip");
        let posted = swap_first(&mr, UPLOAD, POST);
        assert!(!ordered(&posted), "a POST ahead of the uploads must flip");
        // The check's own `?` is the only one between it and the push call.
        let adjacent = |body: &str| {
            body.find(CHECK).zip(body.find(PUSH)).is_some_and(|(c, p)| {
                c < p && body[c..p].matches('?').count() == 1 && body[c..p].contains(".await?;")
            })
        };
        assert!(adjacent(&mr), "{mr}");
        let step = mr.replacen(PUSH, &format!("step().await?; {PUSH}"), 1);
        assert!(
            !adjacent(&step),
            "a fallible step after the check must flip"
        );
        let after = swap_first(&mr, CHECK, PUSH);
        assert!(!adjacent(&after), "a check after the push must flip");
    }

    /// A merge request POST that fails after the push leads with the push fact under kind
    /// `glab`; a timed-out one keeps its may-have-landed sentence, a missing glab its kind.
    #[test]
    fn a_failed_mr_post_says_the_branch_was_pushed() {
        let wrap = |detail: &str| {
            format!("The branch was pushed, but creating the merge request failed: {detail}")
        };
        let wrapped = |e: AppError| match mr_post_error(e) {
            AppError::Glab(m) => m,
            other => panic!("expected kind glab, got {other:?}"),
        };
        let git = AppError::Git {
            code: 128,
            stderr: "fatal: unable to access".into(),
        };
        let rows = [
            (AppError::Glab("glab: 422".into()), wrap("glab: 422")),
            (git, wrap("fatal: unable to access")),
            (
                crate::attachments::no_longer_attached("image-1.png"),
                wrap("image-1.png is no longer attached. Attach it again."),
            ),
            (
                AppError::Io(std::io::Error::other("x")),
                wrap("io error: x"),
            ),
            // An image refused after the push, from the real builder.
            (
                upload_refusal(UploadVerb::AfterPush, "image-1.png", UPLOAD_TOO_LARGE),
                "The branch was pushed, but creating the merge request failed: GitLab didn't accept image-1.png: it is larger than this project allows.".to_string(),
            ),
            // A bare timeout never came from the POST, so it is no hedge.
            (
                AppError::Timeout(120),
                wrap("git operation timed out after 120s"),
            ),
        ];
        for (e, want) in rows {
            assert_eq!(wrapped(e), want);
        }
        let timed_out = || {
            crate::forge::write_timed_out(
                "GitLab",
                LandedWrite::CreatedAfterPush("merge request"),
                150,
            )
        };
        let kept = mr_post_error(timed_out());
        assert_eq!(format!("{kept:?}"), format!("{:?}", timed_out()));
        // A missing glab keeps its own kind, as `GhNotFound` does on GitHub.
        let missing = mr_post_error(AppError::GlabNotFound);
        assert!(matches!(missing, AppError::GlabNotFound), "{missing:?}");
    }

    /// After its push, `create_mr` returns an Err only from the uploads and the POST
    /// (each through the push lead) and from its reply reader (a `glab` hedge), so no
    /// `git`-kind error leaves once the branch is pushed; the reads before the push carry
    /// no lead.
    #[test]
    fn create_mr_returns_nothing_unled_after_the_push() {
        use crate::github::repo_meta::tests::wiring_body;
        let flat = |body: &str| body.split_whitespace().collect::<Vec<_>>().join(" ");
        let mr = flat(&wiring_body(include_str!("gitlab.rs"), "create_mr"));
        let after_push = |body: &str| -> Option<String> {
            let push = body.find("run_git_mutating_with_creds_for_branch(")?;
            let start = body[push..].find(".await?;")? + push + ".await?;".len();
            Some(body[start..].to_string())
        };
        let led = |body: &str| {
            after_push(body).is_some_and(|s| {
                s.matches('?').count() == 3
                    && s.contains(".await .map_err(mr_post_error)?,")
                    && s.contains(".await .map_err(mr_post_error)?;")
                    && s.contains("\"merge request\", true)?;")
            }) && body.matches("mr_post_error").count() == 2
        };
        assert!(led(&mr), "{mr}");
        let push = mr.find("run_git_mutating_with_creds_for_branch(").unwrap();
        let at = mr[push..].find(".await?;").unwrap() + push + ".await?;".len();
        let read = format!("{} repo_base(repo_path).await?;{}", &mr[..at], &mr[at..]);
        assert!(!led(&read), "a read after the push must flip");
        let bare = mr.replacen(" .map_err(mr_post_error)?;", "?;", 1);
        assert!(!led(&bare), "an unmapped POST must flip");
        let upload = mr.replacen(" .map_err(mr_post_error)?,", "?,", 1);
        assert_ne!(upload, mr);
        assert!(!led(&upload), "an unmapped upload must flip");
        let early = format!("{} .map_err(mr_post_error)", &mr[..push]) + &mr[push..];
        assert!(!led(&early), "a lead before the push must flip");
    }

    /// Each text write reaches glab only through `glab_write_fields`, with no `-f` field;
    /// `comment_mr` keeps its bot token pair.
    #[test]
    fn every_gitlab_text_write_sends_one_json_body() {
        use crate::github::repo_meta::tests::wiring_body;
        let gitlab = include_str!("gitlab.rs");
        let flat = |body: String| body.split_whitespace().collect::<Vec<_>>().join(" ");
        let on_stdin = |body: &str| {
            body.contains("glab_write_fields(")
                && !body.contains("\"-f\"")
                && !body.contains("run_glab(")
        };
        for name in [
            "post_note_with_images",
            "edit_mr_in",
            "edit_issue_in",
            "create_issue_in",
            "create_mr",
            "comment_issue",
            "comment_mr",
            "commit_comment_create",
            "commit_comment_edit",
            "edit_mr_comment",
            "edit_issue_comment",
            "reply_thread",
            "create_release",
            "edit_release",
            "update_repo_settings",
        ] {
            let body = flat(wiring_body(gitlab, name));
            assert!(on_stdin(&body), "{name}\n{body}");
            let restored = format!("{body} run_glab(Some(repo_path), &[\"-f\"], t)");
            assert!(!on_stdin(&restored), "{name}: the control must flip");
        }
        let comment = flat(wiring_body(gitlab, "comment_mr"));
        assert!(comment.contains("(\"GITLAB_TOKEN\", "), "{comment}");
        assert!(comment.contains("REVIEW_TOKEN_HOST"), "{comment}");
    }

    /// A review's summary draft note sends its text as a JSON body and keeps its wrap;
    /// `bulk_publish` keeps its field-less `run_glab(`, so only `-f` is ruled out.
    #[test]
    fn review_summary_sends_its_note_as_a_json_body() {
        use crate::github::repo_meta::tests::wiring_body;
        let flat = |body: String| body.split_whitespace().collect::<Vec<_>>().join(" ");
        let body = flat(wiring_body(include_str!("gitlab.rs"), "review_submit"));
        let on_stdin = |body: &str| {
            !body.contains("\"-f\"")
                && body.contains(
                    "json_body_args(\"POST\", &draft_endpoint), \
                     Some(&glab_fields_json(&[(\"note\",",
                )
                && body.contains("The review summary couldn't be saved as a draft")
        };
        assert!(on_stdin(&body), "{body}");
        let restored = format!("{body} run_glab(Some(repo_path), &[\"-f\", &note_arg], t)");
        assert!(!on_stdin(&restored), "the control must flip");
        let elsewhere = body.replacen(
            "&draft_endpoint), Some(&glab_fields_json",
            "&endpoint), Some(&glab_fields_json",
            1,
        );
        assert!(!on_stdin(&elsewhere), "another endpoint must flip");
    }

    /// Each parenthesised review wrap embeds `paren_parts`' split of the step's error, bound
    /// between the error's binding and the wrap, so a multi-line cause closes the
    /// parenthesis on line one. The roster is every `({first}){rest}` wrap in `review_submit`
    /// and in `publish_step_error` and `verdict_step_error`, which take their step's error as
    /// their parameter.
    #[test]
    fn review_wraps_split_the_error_they_embed() {
        use crate::github::repo_meta::tests::wiring_body;
        const SPLIT: &str = "let (first, rest) = paren_parts(&e);";
        let rosters: [(&str, &[&str]); 3] = [
            (
                "review_submit",
                &["review comments as drafts before the failure"],
            ),
            (
                "publish_step_error",
                &["The review's draft notes couldn't be published"],
            ),
            (
                "verdict_step_error",
                &["The review was posted, but the {action} step failed"],
            ),
        ];
        let split = |body: &str, wrap: &str| {
            body.find(wrap).is_some_and(|at| {
                let before = &body[..at];
                let start = [
                    before.rfind("if let Err(e)"),
                    before.rfind("map_err(|e|"),
                    before.rfind("(e: AppError"),
                ]
                .into_iter()
                .flatten()
                .max();
                let tail = &body[at..];
                let end = tail.find("))").unwrap_or(tail.len());
                start.is_some_and(|s| {
                    let seg = &body[s..at];
                    seg.contains(SPLIT) && seg.matches("let (first, rest)").count() == 1
                }) && tail[..end].contains("({first}){rest}")
            })
        };
        for (name, wraps) in rosters {
            let body = wiring_body(include_str!("gitlab.rs"), name);
            for wrap in wraps {
                assert!(split(&body, wrap), "{wrap}\n{body}");
                let call = body[..body.find(wrap).unwrap()].rfind(SPLIT).unwrap();
                let unsplit = format!(
                    "{}let (first, rest) = (e.to_string(), String::new());{}",
                    &body[..call],
                    &body[call + SPLIT.len()..]
                );
                assert!(!split(&unsplit, wrap), "{wrap}: an unsplit error must flip");
            }
            assert_eq!(
                body.matches("({first}){rest}").count(),
                wraps.len(),
                "{name}: an unlisted parenthesised wrap"
            );
        }
    }

    /// Each caller hands the step's bound error to its wrap fn itself (read whitespace-free):
    /// the comment's binding straight into its call, the publish run's error straight into
    /// `publish_step_error`, and the verdict's past no `return`, `?` or `let e =` /
    /// `let mut e =` rebind into its own.
    #[test]
    fn review_callers_hand_the_error_to_their_wrap() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("gitlab.rs");
        let flat = |name: &str| wiring_body(source, name).replace(char::is_whitespace, "");
        let comment = "ifletErr(e)=comment_mr(repo_path,number,body,false).await{\
                       returnErr(change_request_comment_error(e));}";
        let changes = flat("request_changes_mr");
        assert!(changes.contains(comment), "{changes}");
        // No statement in the span may rebind `e` (a shadowing `let e =` / `let mut e =`).
        let rebinds = |span: &str| {
            ["{", ";", "}"].iter().any(|b| {
                span.contains(&format!("{b}lete=")) || span.contains(&format!("{b}letmute="))
            })
        };
        let reaches = |body: &str| {
            let from = body.find("ifletErr(e)=verdict_result{");
            let to = body.find("returnErr(verdict_step_error(e,action,&landed));}");
            from.zip(to).is_some_and(|(f, t)| {
                f < t && {
                    let span = &body[f..t];
                    !span.contains("return") && !span.contains('?') && !rebinds(span)
                }
            })
        };
        let submit = flat("review_submit");
        assert!(reaches(&submit), "{submit}");
        let publish =
            "&publish_endpoint],GLAB_NETWORK_TIMEOUT,).await.map_err(publish_step_error)?;";
        assert!(submit.contains(publish), "{submit}");
        // Controls: the publish error wrapped, replaced, or mapped before the hand-off.
        for (from, to) in [
            (
                "map_err(publish_step_error)",
                "map_err(|e|publish_step_error(AppError::Glab(e.to_string())))",
            ),
            (
                "map_err(publish_step_error)",
                "map_err(|_|publish_step_error(AppError::Timeout(150)))",
            ),
            (
                ".map_err(publish_step_error)",
                ".map_err(|e|AppError::Glab(e.to_string())).map_err(publish_step_error)",
            ),
        ] {
            let mutant = submit.replacen(from, to, 1);
            assert!(mutant != submit && !mutant.contains(publish), "{mutant}");
        }
        // Controls: the bound error wrapped before the hand-off, and an early return.
        let wrapped = "AppError::Glab(e.to_string())";
        let mutant = changes.replacen(
            "change_request_comment_error(e)",
            &format!("change_request_comment_error({wrapped})"),
            1,
        );
        assert!(mutant != changes && !mutant.contains(comment), "{mutant}");
        let mutant = submit.replacen(
            "verdict_step_error(e,",
            &format!("verdict_step_error({wrapped},"),
            1,
        );
        assert!(mutant != submit && !reaches(&mutant), "{mutant}");
        let early = submit.replacen(
            "ifletErr(e)=verdict_result{",
            "ifletErr(e)=verdict_result{returnErr(e);",
            1,
        );
        assert!(
            early != submit && !reaches(&early),
            "an early verdict return must flip"
        );
        for rebind in ["lete=AppError::Glab(e.to_string());", "letmute=e;"] {
            let shadowed = submit.replacen(
                "ifletErr(e)=verdict_result{",
                &format!("ifletErr(e)=verdict_result{{{rebind}"),
                1,
            );
            assert!(
                shadowed != submit && !reaches(&shadowed),
                "a rebind of the verdict error must flip: {rebind}"
            );
        }
    }

    /// An unanswered publish gets its may-or-may-not sentence with the CLI's timeout in its
    /// parentheses; any other failure keeps the not-submitted sentence over `paren_parts`.
    /// The tail is checked typed (fails when the shared CLI line changes), derived from
    /// `write_timed_out` + `timed_out_cause` (still passes then, so the change reads as that
    /// line's), and by source shape (fails when the fn stops reading the shared line).
    #[test]
    fn publish_step_error_names_the_cli_timeout() {
        let publish = |e: AppError| {
            let out = publish_step_error(e);
            assert!(matches!(out, AppError::Glab(_)), "{out:?}");
            out.to_string()
        };
        let timed_out = publish(AppError::Timeout(150));
        let shared = crate::forge::write_timed_out("GitLab", LandedWrite::Changed, 150);
        let cause = crate::forge::timed_out_cause(&shared).expect("a CLI line");
        assert_eq!(
            timed_out,
            format!(
                "GitLab didn't answer in time while publishing the review's draft notes, so \
                 the review may or may not have been submitted. Check the merge request on \
                 GitLab before retrying. ({cause})"
            )
        );
        assert_eq!(
            timed_out,
            "GitLab didn't answer in time while publishing the review's draft notes, so the \
             review may or may not have been submitted. Check the merge request on GitLab \
             before retrying. (GitLab CLI timed out after 150s.)"
        );
        assert!(
            !timed_out.contains("git operation timed out"),
            "{timed_out}"
        );
        assert!(!timed_out.contains('\n'), "{timed_out}");
        assert_eq!(
            publish(AppError::Glab("GitLab API error (500): boom".into())),
            "The review's draft notes couldn't be published, so the review \
             was not submitted. Check the merge request on GitLab before retrying. (GitLab API \
             error (500): boom)"
        );
        assert_eq!(
            publish(AppError::Glab(
                "GitLab API error (500): boom\nsecond line".into()
            )),
            "The review's draft notes couldn't be published, so the review \
             was not submitted. Check the merge request on GitLab before retrying. (GitLab API \
             error (500): boom)\nsecond line"
        );
        // Source shape: the cause comes from the shared line, never a local CLI literal.
        use crate::github::repo_meta::tests::wiring_body;
        let shared_cause = |body: &str| {
            body.contains(
                "crate::forge::write_timed_out(\"GitLab\", LandedWrite::Changed, seconds)",
            ) && body.contains("crate::forge::timed_out_cause(&timed_out)")
                && !body.contains("CLI timed out")
        };
        let body = wiring_body(include_str!("gitlab.rs"), "publish_step_error");
        assert!(shared_cause(&body), "{body}");
        let local = body.replacen(
            "let cause = crate::forge::timed_out_cause(&timed_out)",
            "let cause = Some(format!(\"GitLab CLI timed out after {seconds}s.\"))",
            1,
        );
        assert!(
            local != body && !shared_cause(&local),
            "a local CLI literal must flip"
        );
    }

    /// A timed-out verdict step or change-request comment gets its own may-or-may-not
    /// sentence, the timed-out write's cause in its parentheses (none when it carried
    /// none) and its hedge never repeated; any other failure keeps the old sentence.
    #[test]
    fn timed_out_review_steps_say_they_may_have_landed() {
        let timed_out = || crate::forge::write_timed_out("GitLab", LandedWrite::Changed, 150);
        let hedge = timed_out().to_string();
        let hedge = hedge.split('\n').next().unwrap().to_string();
        let landed =
            "the 3 review note(s) were already posted successfully — do NOT resubmit them; ";
        let verdict = |e: AppError, action: &str, landed: &str| {
            let out = verdict_step_error(e, action, landed);
            assert!(matches!(out, AppError::Glab(_)), "{out:?}");
            out.to_string()
        };
        let staged = verdict(timed_out(), "approve", landed);
        assert_eq!(
            staged,
            "The review was posted, but GitLab didn't answer in time on the approve step, so it \
             may or may not have gone through: the 3 review note(s) were already posted \
             successfully — do NOT resubmit them; check the merge request on GitLab before \
             running the approve action again. (GitLab CLI timed out after 150s.)"
        );
        // A verdict-only review posted nothing, so its sentence starts at the forge.
        assert_eq!(
            verdict(timed_out(), "approve", ""),
            "GitLab didn't answer in time on the approve step, so it may or may not have gone \
             through: check the merge request on GitLab before running the approve action \
             again. (GitLab CLI timed out after 150s.)"
        );
        assert_eq!(
            verdict(
                AppError::WriteTimedOut(hedge.clone()),
                "request changes",
                ""
            ),
            "GitLab didn't answer in time on the request changes step, so it may or may not \
             have gone through: check the merge request on GitLab before running the request \
             changes action again."
        );
        assert!(!staged.contains(&hedge), "{staged}");
        assert_eq!(
            verdict(
                AppError::Glab("GitLab API error (500): boom".into()),
                "approve",
                landed
            ),
            "The review was posted, but the approve step failed: the 3 review note(s) were \
             already posted successfully — do NOT resubmit them; only re-run the approve action \
             on GitLab. (GitLab API error (500): boom)"
        );
        assert!(verdict(AppError::Timeout(150), "approve", "").contains(" step failed: "));

        let comment = |e: AppError| {
            let out = change_request_comment_error(e);
            assert!(matches!(out, AppError::Glab(_)), "{out:?}");
            out.to_string()
        };
        let posted = comment(timed_out());
        assert_eq!(
            posted,
            "Changes were requested, but GitLab didn't answer in time on the comment, so it may \
             or may not have been posted. Check the merge request on GitLab before posting it \
             again. (GitLab CLI timed out after 150s.)"
        );
        assert!(!posted.contains(&hedge), "{posted}");
        assert_eq!(
            comment(AppError::WriteTimedOut(hedge)),
            "Changes were requested, but GitLab didn't answer in time on the comment, so it may \
             or may not have been posted. Check the merge request on GitLab before posting it \
             again."
        );
        assert_eq!(
            comment(AppError::Glab("GitLab API error (500): boom".into())),
            "Changes were requested, but posting the comment failed: GitLab API error (500): boom"
        );
    }

    /// The release and settings builders keep each member's key, value spelling and
    /// optional rule: GitLab's release `description` is never trimmed, and every settings
    /// value, the booleans included, is a JSON string.
    #[test]
    fn release_and_settings_fields_keep_their_members() {
        let own = |list: &[(&'static str, &str)]| -> Vec<(&'static str, String)> {
            list.iter().map(|(k, v)| (*k, (*v).to_string())).collect()
        };
        assert_eq!(
            release_create_fields("v1", "", "", "  "),
            own(&[("tag_name", "v1")])
        );
        let full = release_create_fields("v1", " main ", " T ", " notes\n");
        assert_eq!(
            full,
            own(&[
                ("tag_name", "v1"),
                ("ref", "main"),
                ("name", "T"),
                ("description", " notes\n"),
            ])
        );
        let untrimmed = |src: &str| {
            let body = crate::github::repo_meta::tests::wiring_body(src, "release_edit_fields");
            let flat = body.split_whitespace().collect::<Vec<_>>().join(" ");
            flat.contains("fields.push((\"description\", notes.to_string()));")
        };
        let src = include_str!("gitlab.rs");
        assert!(untrimmed(src));
        let trimmed = src.replacen(
            "(\"description\", notes.to_string())",
            "(\"description\", notes.trim().to_string())",
            1,
        );
        assert!(!untrimmed(&trimmed), "a trimmed description must flip");
        assert!(release_edit_fields("", " \n ", false).is_empty());
        assert_eq!(release_edit_fields(" T ", "", false), own(&[("name", "T")]));
        assert_eq!(
            release_edit_fields("", " N ", false),
            own(&[("description", " N ")])
        );
        // The clear signal sends an empty description, and only for empty notes.
        assert_eq!(
            release_edit_fields("", "", true),
            own(&[("description", "")])
        );
        assert_eq!(
            release_edit_fields("", "  ", true),
            own(&[("description", "")])
        );
        assert!(release_edit_fields("", "", false).is_empty());
        assert_eq!(
            release_edit_fields("T", " n ", true),
            own(&[("name", "T"), ("description", " n ")])
        );
        assert_eq!(
            release_edit_fields(" T ", "", true),
            own(&[("name", "T"), ("description", "")])
        );
        assert_eq!(
            glab_fields_json(&release_edit_fields("", "", true)),
            r#"{"description":""}"#
        );

        let input =
            |default_branch: Option<&str>, on: bool, topics: &[&str]| GitLabRepoSettingsInput {
                description: "line 1\nline 2".into(),
                topics: topics.iter().map(|t| (*t).to_string()).collect(),
                default_branch: default_branch.map(str::to_string),
                issues_access_level: "enabled".into(),
                merge_requests_access_level: "private".into(),
                wiki_access_level: "disabled".into(),
                snippets_access_level: "enabled".into(),
                forking_access_level: "private".into(),
                merge_method: "ff".into(),
                squash_option: "default_on".into(),
                remove_source_branch_after_merge: on,
                only_allow_merge_if_pipeline_succeeds: !on,
                only_allow_merge_if_all_discussions_are_resolved: on,
            };
        let members = |on: &str, off: &str, topics: &str| {
            own(&[
                ("description", "line 1\nline 2"),
                ("topics", topics),
                ("issues_access_level", "enabled"),
                ("merge_requests_access_level", "private"),
                ("wiki_access_level", "disabled"),
                ("snippets_access_level", "enabled"),
                ("forking_access_level", "private"),
                ("merge_method", "ff"),
                ("squash_option", "default_on"),
                ("remove_source_branch_after_merge", on),
                ("only_allow_merge_if_pipeline_succeeds", off),
                ("only_allow_merge_if_all_discussions_are_resolved", on),
            ])
        };
        assert_eq!(
            repo_settings_fields(&input(None, true, &[])),
            members("true", "false", "")
        );
        assert_eq!(
            repo_settings_fields(&input(None, false, &["one"])),
            members("false", "true", "one")
        );
        let mut branched = members("true", "false", "a b,c");
        branched.push(("default_branch", "main".to_string()));
        let fields = repo_settings_fields(&input(Some("main"), true, &["a b", "c"]));
        assert_eq!(fields, branched);
        let parsed: serde_json::Value = serde_json::from_str(&glab_fields_json(&fields)).unwrap();
        let object = parsed.as_object().unwrap();
        assert_eq!(object.len(), 13);
        assert!(
            object.values().all(serde_json::Value::is_string),
            "{parsed}"
        );
        assert_eq!(object["remove_source_branch_after_merge"], "true");
    }

    /// Every field becomes one string member of one object, whatever the text holds.
    #[test]
    fn glab_fields_json_sends_every_value_as_a_string() {
        let tricky = "say \"hi\" \\ C:\\x\r\nnext %NAME% \u{1F600} [bug, ui] \u{0}";
        let fields = vec![
            ("title", "[bug, ui]".to_string()),
            ("description", tricky.to_string()),
            ("milestone_id", "3".to_string()),
        ];
        let parsed: serde_json::Value = serde_json::from_str(&glab_fields_json(&fields)).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "title": "[bug, ui]",
                "description": tricky,
                "milestone_id": "3",
            })
        );
        assert_eq!(glab_fields_json(&[]), "{}");
    }

    /// The pure field builders give each member its key and value spelling, add optional
    /// members only when set, and carry the text whole in one member.
    #[test]
    fn gitlab_field_builders_send_only_the_members_given() {
        let own = |list: &[(&'static str, &str)]| -> Vec<(&'static str, String)> {
            list.iter().map(|(k, v)| (*k, (*v).to_string())).collect()
        };
        assert_eq!(note_fields("B"), own(&[("body", "B")]));
        assert_eq!(
            edit_issue_fields("T", "B"),
            own(&[("title", "T"), ("description", "B")])
        );
        let labels = vec!["bug".to_string(), "a,b".to_string()];
        assert_eq!(
            create_issue_fields("T", "B", &[], &[], None),
            own(&[("title", "T"), ("description", "B")])
        );
        assert_eq!(
            create_issue_fields("T", "B", &labels, &[7, 42], Some(3)),
            own(&[
                ("title", "T"),
                ("description", "B"),
                ("labels", "bug,a,b"),
                ("assignee_ids", "7,42"),
                ("milestone_id", "3"),
            ])
        );
        assert_eq!(
            create_issue_fields("T", "B", &[], &[7], None),
            own(&[("title", "T"), ("description", "B"), ("assignee_ids", "7")])
        );
        assert_eq!(
            create_mr_fields("feat", "main", "Draft: T", "B", &[], &[]),
            own(&[
                ("source_branch", "feat"),
                ("target_branch", "main"),
                ("title", "Draft: T"),
                ("description", "B"),
            ])
        );
        assert_eq!(
            create_mr_fields("feat", "main", "T", "B", &labels, &[7, 42]),
            own(&[
                ("source_branch", "feat"),
                ("target_branch", "main"),
                ("title", "T"),
                ("description", "B"),
                ("labels", "bug,a,b"),
                ("assignee_ids", "7,42"),
            ])
        );
        // A long text rides its one member whole and unchanged, and no other member.
        let long = "line\n".repeat(40_000);
        let whole = |fields: &[(&'static str, String)]| {
            let holders: Vec<(&str, &str)> = fields
                .iter()
                .filter(|(_, v)| v.contains("line\n"))
                .map(|(k, v)| (*k, v.as_str()))
                .collect();
            holders == [("description", long.as_str())]
        };
        let fields = edit_issue_fields("T", &long);
        assert!(whole(&fields));
        let mut cut = fields.clone();
        cut[1].1.truncate(10);
        assert!(!whole(&cut), "a shortened text must flip");
    }

    #[test]
    fn rewrite_body_replaces_every_reference() {
        let pairs = |list: &[(&str, &str)]| -> Vec<(String, String)> {
            list.iter()
                .map(|(n, u)| (n.to_string(), u.to_string()))
                .collect()
        };
        let body = "![a](image-1.png) text ![b](image-11.png) again [link](image-1.png)";
        assert_eq!(
            rewrite_body(
                body,
                &pairs(&[
                    ("image-1.png", "/uploads/aa/image-1.png"),
                    ("image-11.png", "/uploads/bb/image-11.png"),
                ])
            ),
            "![a](/uploads/aa/image-1.png) text ![b](/uploads/bb/image-11.png) again [link](/uploads/aa/image-1.png)"
        );
        // A prefix name never rewrites the longer one, in either order.
        assert_eq!(
            rewrite_body(
                "![x](image-11.png)",
                &pairs(&[("image-1.png", "/uploads/aa/image-1.png")])
            ),
            "![x](image-11.png)"
        );
        assert_eq!(
            rewrite_body(
                "![x](image-1.png) ![y](image-11.png)",
                &pairs(&[
                    ("image-11.png", "/uploads/bb/image-11.png"),
                    ("image-1.png", "/uploads/aa/image-1.png"),
                ])
            ),
            "![x](/uploads/aa/image-1.png) ![y](/uploads/bb/image-11.png)"
        );
        assert_eq!(rewrite_body("no refs", &[]), "no refs");
    }

    #[test]
    fn upload_reply_needs_a_project_upload_url() {
        let ok = r#"{"id":1,"alt":"image-1","url":"/uploads/0123abcd/image-1.png","full_path":"/-/project/1/uploads/0123abcd/image-1.png","markdown":"![image-1](/uploads/0123abcd/image-1.png)"}"#;
        assert_eq!(
            upload_outcome(UploadVerb::Posted, "image-1.png", &out(0, ok, "")).unwrap(),
            "/uploads/0123abcd/image-1.png"
        );
        for url in [
            "/uploads/0123456789abcdef0123456789abcdef/image-1.png",
            "/uploads/ab/a.b-c_d.webp",
            "/uploads/ab/..png",
            "/uploads/abc/a%20b.png",
        ] {
            assert!(upload_url_ok(url), "{url}");
        }
        let unreadable =
            "Nothing was posted. GitLab didn't accept image-1.png: GitLab's reply couldn't be read.";
        for reply in [
            "<html>Created</html>",
            "{}",
            r#"{"url":null}"#,
            r#"{"url":"https://evil.example/x.png"}"#,
            r#"{"url":"/uploads/a b.png"}"#,
            r#"{"url":"/uploads/a).png"}"#,
            r#"{"url":"/uploads/a(.png"}"#,
            r#"{"url":"uploads/x.png"}"#,
            r#"{"url":"/uploads/abc\\"}"#,
            r#"{"url":"/uploads/a\\b/x.png"}"#,
            r#"{"url":"/uploads/a<b/x.png"}"#,
            r#"{"url":"/uploads/ab/x>.png"}"#,
            r#"{"url":"/uploads/ab/x\u0000.png"}"#,
            r#"{"url":"/uploads/ab/x\u001b.png"}"#,
            r#"{"url":"/uploads/ab/x\u007f.png"}"#,
            r#"{"url":"/uploads/../../-/x"}"#,
            r#"{"url":"/uploads/ab/../x.png"}"#,
            r#"{"url":"/uploads/./x.png"}"#,
            r#"{"url":"/uploads/ab/.."}"#,
            r#"{"url":"/uploads/%2e%2e/%2e%2e/x"}"#,
            r#"{"url":"/uploads/.%2E/x"}"#,
            r#"{"url":"/uploads/%2E/x"}"#,
        ] {
            assert_eq!(
                glab_msg(upload_outcome(
                    UploadVerb::Posted,
                    "image-1.png",
                    &out(0, reply, "")
                )),
                unreadable,
                "{reply}"
            );
        }
    }

    #[test]
    fn upload_refusals_name_the_file_and_reason() {
        let refused = |stderr: &str| {
            glab_msg(upload_outcome(
                UploadVerb::Posted,
                "image-1.png",
                &out(1, "", stderr),
            ))
        };
        let too_large =
            "Nothing was posted. GitLab didn't accept image-1.png: it is larger than this project allows.";
        assert_eq!(
            refused("glab: Request Entity Too Large (HTTP 413)"),
            too_large
        );
        assert_eq!(refused("glab: HTTP 413\n"), too_large);
        assert_eq!(
            refused("glab: 403 Forbidden (HTTP 403)"),
            "Nothing was posted. GitLab didn't accept image-1.png: 403 Forbidden (HTTP 403)."
        );
        assert_eq!(
            refused("  glab: something broke.\n"),
            "Nothing was posted. GitLab didn't accept image-1.png: something broke."
        );
        assert_eq!(
            refused(""),
            "Nothing was posted. GitLab didn't accept image-1.png: glab exited with code 1."
        );
        assert!(matches!(
            upload_refusal(
                UploadVerb::Posted,
                "image-2.png",
                &AppError::GlabNotFound.to_string()
            ),
            AppError::Glab(ref m)
                if m == "Nothing was posted. GitLab didn't accept image-2.png: GitLab CLI (glab) not found."
        ));
    }

    // One builder, three verbs: a comment or create says "posted", an edit says "saved", and
    // a merge request whose branch is pushed says neither (the pushed lead wraps it).
    #[test]
    fn upload_refusals_lead_by_verb() {
        let refusal = |verb| match upload_refusal(verb, "image-1.png", UPLOAD_UNREADABLE) {
            AppError::Glab(m) => m,
            other => panic!("expected AppError::Glab, got {other:?}"),
        };
        assert_eq!(
            refusal(UploadVerb::Posted),
            "Nothing was posted. GitLab didn't accept image-1.png: GitLab's reply couldn't be read."
        );
        assert_eq!(
            refusal(UploadVerb::Saved),
            "Nothing was saved. GitLab didn't accept image-1.png: GitLab's reply couldn't be read."
        );
        assert_eq!(
            glab_msg(upload_outcome(
                UploadVerb::Saved,
                "image-1.png",
                &out(1, "", "glab: HTTP 413\n")
            )),
            "Nothing was saved. GitLab didn't accept image-1.png: it is larger than this project allows."
        );
        assert_eq!(
            refusal(UploadVerb::AfterPush),
            "GitLab didn't accept image-1.png: GitLab's reply couldn't be read."
        );
        assert_eq!(
            glab_msg(upload_outcome(
                UploadVerb::AfterPush,
                "image-1.png",
                &out(1, "", "glab: HTTP 413\n")
            )),
            "GitLab didn't accept image-1.png: it is larger than this project allows."
        );
    }

    /// Only `create_mr` passes the after-push verb, and it passes no other; every other
    /// route keeps its "Nothing was …" refusal.
    #[test]
    fn only_the_pushed_merge_request_uploads_with_the_after_push_verb() {
        let production = production_text(include_str!("gitlab.rs"));
        let pinned = |production: &str| {
            let bodies = fn_bodies(production);
            let naming: Vec<&str> = bodies
                .iter()
                .filter(|(_, body)| body.contains("::AfterPush"))
                .map(|(name, _)| name.as_str())
                .collect();
            let mr = bodies
                .iter()
                .find(|(name, _)| name == "create_mr")
                .map_or("", |(_, body)| body.as_str());
            naming == ["lead", "create_mr"]
                && mr.matches("UploadVerb::AfterPush").count() == 1
                && !mr.contains("UploadVerb::Posted")
        };
        assert!(pinned(&production));
        let posted = production.replacen("UploadVerb::AfterPush", "UploadVerb::Posted", 1);
        assert_ne!(posted, production);
        assert!(!pinned(&posted), "create_mr passing Posted must flip");
        let note = "staged, UploadVerb::Posted)";
        let shared = production.replacen(note, "staged, UploadVerb::AfterPush)", 1);
        assert_ne!(shared, production);
        assert!(
            !pinned(&shared),
            "post_note_with_images passing it must flip"
        );
    }

    /// The distinct functions of `production` that call the write helper, definition
    /// excluded.
    fn write_helper_callers(production: &str) -> Vec<String> {
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let mut callers: Vec<String> = production
            .match_indices("glab_write_fields(")
            .map(|(at, _)| &production[..at])
            .filter(|before| !before.ends_with("fn ") && !before.ends_with(ident))
            .map(enclosing_fn)
            .collect();
        callers.sort();
        callers.dedup();
        callers
    }

    /// A timed-out GitLab write says it may have landed: the helper maps its one run
    /// once, and each of its callers passes exactly its own write kind.
    #[test]
    fn every_gitlab_write_hedges_a_timeout_through_its_one_map() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("gitlab.rs");
        let helper = wiring_body(source, "glab_write_fields");
        let mapped = |body: &str| {
            body.matches("timed_out_write(").count() == 1
                && precedes(body, "run_glab_ex(", "timed_out_write(")
        };
        assert!(mapped(&helper), "{helper}");
        let deleted = helper.replacen("timed_out_write(", "mapped(", 1);
        assert!(!mapped(&deleted), "the delete control must flip");

        // Full tokens, noun included, so a caller passing another kind's noun goes red.
        let posted = "LandedWrite::Posted";
        let mr_saved = "LandedWrite::Saved(\"merge request\")";
        let issue_saved = "LandedWrite::Saved(\"issue\")";
        let issue_created = "LandedWrite::Created(\"issue\")";
        let mr_created = "LandedWrite::CreatedAfterPush(\"merge request\")";
        let comment_saved = "LandedWrite::Saved(\"comment\")";
        let release_created = "LandedWrite::Created(\"release\")";
        let release_saved = "LandedWrite::Saved(\"release\")";
        let settings_saved = "LandedWrite::Saved(\"project settings\")";
        let kinds = [
            posted,
            mr_saved,
            issue_saved,
            issue_created,
            mr_created,
            comment_saved,
            release_created,
            release_saved,
            settings_saved,
        ];
        // `commit_comment_create`'s positioned arm maps its own run, so it passes twice.
        let roster = [
            ("post_note_with_images", posted, 1),
            ("comment_mr", posted, 1),
            ("comment_issue", posted, 1),
            ("edit_mr_in", mr_saved, 1),
            ("edit_issue_in", issue_saved, 1),
            ("create_issue_in", issue_created, 1),
            ("create_mr", mr_created, 1),
            ("commit_comment_create", posted, 2),
            ("commit_comment_edit", comment_saved, 1),
            ("edit_mr_comment", comment_saved, 1),
            ("edit_issue_comment", comment_saved, 1),
            ("reply_thread", posted, 1),
            ("create_release", release_created, 1),
            ("edit_release", release_saved, 1),
            ("update_repo_settings", settings_saved, 1),
        ];
        let passes_only = |body: &str, kind: &str, count: usize| {
            kinds
                .iter()
                .all(|k| body.matches(k).count() == if *k == kind { count } else { 0 })
        };
        for (name, kind, count) in roster {
            let body = wiring_body(source, name);
            assert!(passes_only(&body, kind, count), "{name}: {body}");
        }
        let create_mr = wiring_body(source, "create_mr").replacen(
            "LandedWrite::CreatedAfterPush(",
            "LandedWrite::Created(",
            1,
        );
        let swapped = !passes_only(&create_mr, mr_created, 1);
        assert!(swapped, "the swap control must flip");
        let edit_mr = wiring_body(source, "edit_mr_in").replacen(mr_saved, issue_saved, 1);
        let renamed = !passes_only(&edit_mr, mr_saved, 1);
        assert!(renamed, "the noun control must flip");

        // Both commit-comment arms hedge: the positioned arm's own map follows its run.
        let flat = |body: String| body.split_whitespace().collect::<Vec<_>>().join(" ");
        let commit = flat(wiring_body(source, "commit_comment_create"));
        let arm_map =
            ".map_err(|e| crate::forge::timed_out_write(e, \"GitLab\", LandedWrite::Posted))";
        let both_arms = |body: &str| {
            passes_only(body, posted, 2)
                && body.contains(arm_map)
                && precedes(body, "run_glab_ex(", "timed_out_write(")
        };
        assert!(both_arms(&commit), "{commit}");
        let unmapped = commit.replacen(arm_map, "", 1);
        assert_ne!(unmapped, commit);
        assert!(!both_arms(&unmapped), "a dropped arm map must flip");

        let production = production_text(source);
        let mut names: Vec<&str> = roster.iter().map(|(name, _, _)| *name).collect();
        names.sort_unstable();
        assert_eq!(write_helper_callers(&production), names);
        let rogue = format!("{production}\nfn rogue() {{\n    glab_write_fields(x);\n}}\n");
        assert_ne!(
            write_helper_callers(&rogue),
            names,
            "an unlisted caller must flip"
        );
    }

    /// Calls of `token` (ending in `(`) in `body` that no identifier character precedes.
    fn calls(body: &str, token: &str) -> usize {
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        body.match_indices(token)
            .filter(|&(at, _)| !body[..at].ends_with(ident))
            .count()
    }

    /// Every function of `production` at any indent, as (name, body): its declaration line
    /// through the `}` line at its own indent, `//` lines dropped. A multi-line function
    /// with no such closing line panics, since where it ends is not known.
    fn fn_bodies(production: &str) -> Vec<(String, String)> {
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let lines: Vec<&str> = production.lines().collect();
        let mut found = Vec::new();
        for (at, line) in lines.iter().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("//") {
                continue;
            }
            let name = trimmed
                .match_indices("fn ")
                .filter(|&(i, _)| !trimmed[..i].ends_with(ident))
                .find_map(|(i, _)| {
                    let rest = &trimmed[i + 3..];
                    let name = &rest[..rest.find(|c: char| !ident(c)).unwrap_or(rest.len())];
                    let next = rest[name.len()..].chars().next();
                    (!name.is_empty() && matches!(next, Some('(' | '<'))).then_some(name)
                });
            let Some(name) = name else {
                continue;
            };
            let close = format!("{}}}", &line[..line.len() - trimmed.len()]);
            let end = if trimmed.ends_with('}') || trimmed.ends_with(';') {
                at
            } else {
                (at..lines.len())
                    .find(|&i| lines[i] == close)
                    .unwrap_or_else(|| panic!("no closing line for {name}"))
            };
            let body: Vec<&str> = lines[at..=end]
                .iter()
                .copied()
                .filter(|l| !l.trim_start().starts_with("//"))
                .collect();
            found.push((name.to_string(), body.join("\n")));
        }
        found
    }

    /// The functions of `production` whose body holds a write-method literal and a call
    /// of one of `runners`, sorted.
    fn write_fns(production: &str, runners: &[&str]) -> Vec<String> {
        let methods = ["\"POST\"", "\"PUT\"", "\"DELETE\"", "\"PATCH\""];
        let mut names: Vec<String> = fn_bodies(production)
            .into_iter()
            .filter(|(_, body)| {
                methods.iter().any(|m| body.contains(m))
                    && runners.iter().any(|r| calls(body, r) > 0)
            })
            .map(|(name, _)| name)
            .collect();
        names.sort();
        names.dedup();
        names
    }

    /// Every GitLab write run hedges a timeout or is listed as bare on purpose. The roster
    /// is closed by computing every production function that holds a write-method literal
    /// and a runner or helper call (`merge_mr_fields` builds fields and runs nothing, so it
    /// stays out). Out of its sight: a write with no method literal (the rows
    /// `set_mr_draft`, `upload_release_asset`, `request_changes_mr` and the call-site row
    /// `set_pr_reviewers` are pinned by name only) and a write outside gitlab.rs. The
    /// computed set holds only writes whose method token is a literal in their own function,
    /// so a porcelain subcommand, a GraphQL mutation or arguments built elsewhere are
    /// invisible to it.
    #[test]
    fn every_gitlab_write_route_hedges_or_is_listed() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("gitlab.rs");
        let production = production_text(source);

        // Full tokens, noun included, so a row passing another kind's noun goes red.
        let changed = "LandedWrite::Changed";
        let posted = "LandedWrite::Posted";
        let fork = "LandedWrite::Created(\"fork\")";
        let pipeline = "LandedWrite::Created(\"pipeline\")";
        let time_entry = "LandedWrite::Created(\"time entry\")";
        let hook_created = "LandedWrite::Created(\"webhook\")";
        let hook_saved = "LandedWrite::Saved(\"webhook\")";
        let kinds = [
            changed,
            posted,
            fork,
            pipeline,
            time_entry,
            hook_created,
            hook_saved,
        ];
        let runners = ["run_glab(", "run_glab_ex(", "run_glab_raw("];
        let map = ".map_err(|e| crate::forge::timed_out_write(";
        // A runner call is bare unless the map follows its `.await`.
        let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let bare_of = |body: &str, runners: &[&str]| -> usize {
            runners
                .iter()
                .flat_map(|r| body.match_indices(r))
                .filter(|&(at, _)| !body[..at].ends_with(ident))
                .filter(|&(at, _)| {
                    let rest = &body[at..];
                    !rest
                        .find(".await")
                        .is_some_and(|w| rest[w + 6..].trim_start().starts_with(map))
                })
                .count()
        };
        let bare = |body: &str| bare_of(body, &runners);
        let row_ok = |body: &str, passed: &[&str], hedges: usize, bare_runs: usize| {
            calls(body, "glab_write(") + calls(body, "timed_out_write(") == hedges
                && bare(body) == bare_runs
                && kinds
                    .iter()
                    .all(|k| body.matches(k).count() == passed.iter().filter(|p| *p == k).count())
        };

        // (name, kinds it passes, hedges, bare runner calls)
        type Row<'a> = (&'a str, &'a [&'a str], usize, usize);
        let hedged: &[Row] = &[
            ("commit_comment_delete", &[changed], 1, 0),
            ("set_mr_state", &[changed], 1, 0),
            ("set_mr_draft", &[changed], 1, 0),
            ("delete_mr_comment", &[changed], 1, 0),
            ("approve_pr", &[changed], 1, 0),
            ("unapprove_pr", &[changed], 1, 0),
            ("request_changes_mr", &[changed], 1, 0),
            ("cancel_auto_merge_mr", &[changed], 1, 0),
            ("set_issue_state", &[changed], 1, 0),
            ("delete_issue_comment", &[changed], 1, 0),
            ("lock_issue", &[changed], 1, 0),
            ("move_issue", &[changed], 1, 1),
            ("delete_issue", &[changed], 1, 0),
            ("set_issue_milestone", &[changed], 1, 0),
            ("set_issue_confidential", &[changed], 1, 0),
            ("set_issue_due_date", &[changed], 1, 0),
            ("resolve_thread", &[changed], 1, 0),
            ("add_reaction", &[changed], 1, 0),
            ("remove_reaction", &[changed], 1, 1),
            ("edit_labels", &[changed], 1, 0),
            ("set_target_assignees", &[changed], 1, 0),
            ("remove_fork_relationship", &[changed], 1, 0),
            ("repo_set_star", &[changed], 1, 0),
            ("retry_run", &[changed], 1, 0),
            ("cancel_run", &[changed], 1, 0),
            ("play_job", &[changed], 1, 0),
            ("retry_job", &[changed], 1, 0),
            ("delete_release", &[changed, changed], 2, 0),
            ("upload_release_asset", &[changed], 1, 0),
            ("delete_release_asset", &[changed], 1, 1),
            ("rename_repo", &[changed], 1, 0),
            ("set_archived", &[changed], 1, 0),
            ("set_visibility", &[changed], 1, 0),
            ("transfer_repo", &[changed], 1, 0),
            ("delete_repo", &[changed], 1, 0),
            ("add_member", &[changed], 1, 1),
            ("update_member", &[changed], 1, 0),
            ("remove_member", &[changed], 1, 0),
            ("delete_hook", &[changed], 1, 0),
            ("test_hook", &[changed], 1, 0),
            ("hook_event_resend", &[changed], 1, 0),
            ("delete_variable", &[changed], 1, 0),
            ("create_protected_branch", &[changed], 1, 0),
            ("update_protected_branch", &[changed], 1, 0),
            ("delete_protected_branch", &[changed], 1, 0),
            ("write_time", &[time_entry, changed], 1, 0),
            ("link_issue", &[changed], 1, 0),
            ("unlink_issue", &[changed], 1, 0),
            ("thread_create", &[posted], 1, 0),
            ("run_pipeline", &[pipeline], 1, 0),
            ("create_hook", &[hook_created], 1, 0),
            ("update_hook", &[hook_saved], 1, 0),
            ("set_variable", &[changed], 1, 0),
            ("merge_mr_inner", &[changed], 1, 1),
            ("fork_repo", &[fork], 1, 0),
            ("star_repo", &[changed], 1, 0),
            ("set_pr_reviewers", &[changed], 1, 0),
        ];
        // Bare on purpose: an upload is not the write, a review's draft notes and publish
        // step are the review's own wraps, and the reviewer helper is hedged only at
        // `set_pr_reviewers`' call (`request_changes_mr`'s add and two restores stay bare).
        let bare_rows: &[Row] = &[
            ("glab_upload", &[], 0, 1),
            ("review_submit", &[], 0, 3),
            ("set_mr_reviewer_ids", &[], 0, 1),
        ];
        for &(name, passed, hedges, bare_runs) in hedged.iter().chain(bare_rows) {
            let body = wiring_body(source, name);
            assert!(row_ok(&body, passed, hedges, bare_runs), "{name}: {body}");
        }
        assert_eq!(
            hedged.iter().map(|row| row.2).sum::<usize>(),
            58,
            "the hedged write runs"
        );
        // The reviewer write's map sits in the call's own statement, never on the read-back.
        let same_statement = |body: &str| {
            body.find("set_mr_reviewer_ids(").is_some_and(|call| {
                body[call..]
                    .find("timed_out_write(")
                    .is_some_and(|map| !body[call..call + map].contains(';'))
            })
        };
        let set_pr = wiring_body(source, "set_pr_reviewers");
        assert!(same_statement(&set_pr), "{set_pr}");
        let map =
            ".map_err(|e| crate::forge::timed_out_write(e, \"GitLab\", LandedWrite::Changed))";
        let unmapped = set_pr.replacen(map, "", 1);
        assert_ne!(unmapped, set_pr);
        let read_back = "mr_reviewers(repo_path, &enc, number)\n        .await";
        let moved = unmapped.replacen(read_back, &format!("{read_back}{map}"), 1);
        assert_ne!(moved, unmapped);
        assert!(!same_statement(&moved), "a map on the read-back must flip");
        assert!(precedes(&moved, "set_mr_reviewer_ids(", "timed_out_write("));
        let request = wiring_body(source, "request_changes_mr");
        assert_eq!(calls(&request, "set_mr_reviewer_ids("), 3, "{request}");

        // The roster is the computed set: the hedged-before rows, this test's rows with a
        // method literal, and the bare rows.
        let token_less = [
            "set_mr_draft",
            "upload_release_asset",
            "request_changes_mr",
            "set_pr_reviewers",
        ];
        let hedged_before = [
            "post_note_with_images",
            "comment_mr",
            "comment_issue",
            "edit_mr_in",
            "edit_issue_in",
            "create_issue_in",
            "create_mr",
            "commit_comment_create",
            "commit_comment_edit",
            "edit_mr_comment",
            "edit_issue_comment",
            "reply_thread",
            "create_release",
            "edit_release",
            "update_repo_settings",
        ];
        let mut expected: Vec<String> = hedged
            .iter()
            .chain(bare_rows)
            .map(|row| row.0)
            .filter(|name| !token_less.contains(name))
            .chain(hedged_before)
            .map(str::to_string)
            .collect();
        expected.sort();
        assert_eq!(expected.len(), 71);
        let tokens = [
            "run_glab(",
            "run_glab_ex(",
            "run_glab_raw(",
            "run_glab_raw_for_repo(",
            "run_glab_api_for_account(",
            "run_glab_api_for_host(",
            "run_glab_api_for_repo_host(",
            "glab_write_fields(",
            "glab_write(",
        ];
        assert_eq!(write_fns(&production, &tokens), expected);
        let rogue = format!(
            "{production}\nfn rogue() {{\n    run_glab(x, &[\"api\", \"--method\", \"POST\"]);\n}}\n"
        );
        assert_ne!(
            write_fns(&rogue, &tokens),
            expected,
            "an unlisted write must flip"
        );
        let blind: Vec<&str> = tokens
            .iter()
            .copied()
            .filter(|t| *t != "glab_write(")
            .collect();
        assert_ne!(
            write_fns(&production, &blind),
            expected,
            "a token set without the helper must flip"
        );

        // The helper maps its one run once.
        let helper = wiring_body(source, "glab_write");
        let mapped = |body: &str| {
            calls(body, "run_glab(") == 1
                && calls(body, "timed_out_write(") == 1
                && precedes(body, "run_glab(", "timed_out_write(")
        };
        assert!(mapped(&helper), "{helper}");
        let unmapped = helper.replacen("timed_out_write(", "mapped(", 1);
        assert!(!mapped(&unmapped), "a deleted helper map must flip");

        // Controls on the rows.
        let row = |name: &str| {
            *hedged
                .iter()
                .chain(bare_rows)
                .find(|row| row.0 == name)
                .unwrap()
        };
        let flips = |name: &str, from: &str, to: &str| {
            let (_, passed, hedges, bare_runs) = row(name);
            let body = wiring_body(source, name);
            let mutated = body.replacen(from, to, 1);
            assert_ne!(mutated, body, "{name}: {from}");
            !row_ok(&mutated, passed, hedges, bare_runs)
        };
        assert!(
            flips("retry_run", "glab_write(", "run_glab("),
            "a reverted write"
        );
        assert!(flips("fork_repo", fork, pipeline), "a swapped noun");
        assert!(
            flips("set_mr_reviewer_ids", "run_glab(", "glab_write("),
            "a hedged reviewer helper"
        );
        let review = ["review", "submit"].join("_");
        assert!(
            flips(&review, "run_glab(", "glab_write("),
            "a hedged review publish"
        );
        assert!(
            flips(&review, "run_glab(", "timed_out_write(run_glab("),
            "a mapped review publish"
        );

        // Rows with a bare run beside the hedged one: the hedge sits on the write. A read
        // comes first and stays on `run_glab(`, the write follows on `glab_write(`.
        let read_first = |body: &str| precedes(body, "run_glab(", "glab_write(");
        for name in [
            "move_issue",
            "remove_reaction",
            "delete_release_asset",
            "add_member",
        ] {
            let body = wiring_body(source, name);
            assert!(read_first(&body), "{name}: {body}");
            let swapped = swap_first(&body, "run_glab(", "glab_write(");
            assert!(row_ok(&swapped, &[changed], 1, 1), "{name}: counts hold");
            assert!(!read_first(&swapped), "{name}: a hedged read must flip");
        }
        // The merge's map follows its stdin-body run; the attribute PUT ahead of it stays bare.
        let merge_mapped = |body: &str| {
            bare_of(body, &["run_glab("]) == 1
                && bare_of(body, &["run_glab_ex(", "run_glab_raw("]) == 0
                && precedes(body, "run_glab_ex(", "timed_out_write(")
        };
        let merge = wiring_body(source, "merge_mr_inner");
        assert!(merge_mapped(&merge), "{merge}");
        let merge_map = concat!(
            ".map_err(|e| crate::forge::timed_out_write(",
            "e, \"GitLab\", LandedWrite::Changed))"
        );
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let merge = flat(&merge);
        assert!(merge.contains(merge_map), "{merge}");
        let put = merge.find("run_glab(").unwrap();
        let put_await = put + merge[put..].find(".await").unwrap() + ".await".len();
        let put_mapped = format!("{}{merge_map}{}", &merge[..put_await], &merge[put_await..]);
        let reword = ".map_err(|e| reword_merge_refusal(e, when_pipeline_succeeds))?";
        let moved = put_mapped.replacen(
            &format!(".await {merge_map} {reword}"),
            &format!(".await {reword}"),
            1,
        );
        assert!(row_ok(&moved, &[changed], 1, 1), "the counts hold: {moved}");
        assert!(!merge_mapped(&moved), "a map moved onto the PUT must flip");

        // The add-spent-time branch is the one that passes the time-entry kind.
        let time_kind = concat!(
            r#"let write = if suffix == "add_spent_time" { LandedWrite::Created("time entry") }"#,
            r#" else { LandedWrite::Changed };"#
        );
        let time = flat(&wiring_body(source, "write_time"));
        assert!(time.contains(time_kind), "{time}");
        let arms = swap_first(&time, time_entry, changed);
        assert!(
            row_ok(&arms, &[time_entry, changed], 1, 0),
            "the counts hold"
        );
        assert!(!arms.contains(time_kind), "swapped arms must flip");
    }

    /// A change request whose own run timed out may have landed, so the viewer it added
    /// stays a reviewer; any other failure removes them again.
    #[test]
    fn a_timed_out_change_request_keeps_its_reviewer() {
        use crate::github::repo_meta::tests::wiring_body;
        let guard = "!matches!(e, AppError::WriteTimedOut(_))";
        let restore = "let _ = set_mr_reviewer_ids(";
        let guarded = |body: &str| {
            body.split_once("if let Err(e) = mutation_result")
                .is_some_and(|(before, rest)| {
                    !before.contains("WriteTimedOut")
                        && rest
                            .find(guard)
                            .zip(rest.find(restore))
                            .is_some_and(|(g, r)| g < r)
                })
        };
        let body = wiring_body(include_str!("gitlab.rs"), "request_changes_mr");
        assert!(guarded(&body), "{body}");
        let unguarded = body.replacen(&format!(" && {guard}"), "", 1);
        assert_ne!(unguarded, body);
        assert!(!guarded(&unguarded), "a dropped guard must flip");
        let moved = unguarded.replacen(restore, &format!("if {guard} {{ {restore}"), 1);
        assert!(!guarded(&moved), "a guard on the earlier restore must flip");
    }

    /// An upload that timed out never ran the write, so it keeps "Nothing was posted",
    /// never the may-have-landed sentence.
    #[test]
    fn an_upload_timeout_keeps_the_nothing_was_posted_refusal() {
        use crate::github::repo_meta::tests::wiring_body;
        let reason = AppError::Timeout(120).to_string();
        assert_eq!(
            upload_refusal(UploadVerb::Posted, "image-1.png", &reason).to_string(),
            "Nothing was posted. GitLab didn't accept image-1.png: git operation timed out after 120s."
        );
        // After the push it is still a refusal, under the pushed lead.
        let refused = upload_refusal(UploadVerb::AfterPush, "image-1.png", &reason);
        let pushed = mr_post_error(refused);
        let want = "The branch was pushed, but creating the merge request failed: GitLab didn't accept image-1.png: git operation timed out after 120s.";
        assert!(
            matches!(&pushed, AppError::Glab(m) if m == want),
            "{pushed:?}"
        );
        let refuses =
            |body: &str| body.contains("upload_refusal(") && !body.contains("timed_out_write(");
        let upload = wiring_body(include_str!("gitlab.rs"), "glab_upload");
        assert!(refuses(&upload), "{upload}");
        let hedged = upload.replacen("upload_refusal(", "timed_out_write(", 1);
        assert!(!refuses(&hedged), "the control must flip");
    }

    /// The origin check compares the raw URLs, trimmed: a project path compare would pass
    /// a host or scheme change.
    #[test]
    fn the_origin_check_compares_the_raw_url() {
        let captured = "https://gitlab.example/g/p.git";
        for fresh in [
            captured,
            "https://gitlab.example/g/p.git\n",
            " https://gitlab.example/g/p.git \r\n",
        ] {
            assert!(origin_unchanged(captured, fresh), "{fresh:?}");
        }
        for fresh in [
            "https://gitlab.example/g/other.git",
            "https://gitlab.other/g/p.git",
            "git@gitlab.example:g/p.git",
            "ssh://git@gitlab.example/g/p.git",
            "",
        ] {
            assert!(!origin_unchanged(captured, fresh), "{fresh:?}");
        }
    }

    /// The origin check re-reads `origin` with git itself, never through the remote-URL
    /// cache, and drops the cached URL when it refuses.
    #[test]
    fn the_origin_check_reads_origin_uncached() {
        use crate::github::repo_meta::tests::wiring_body;
        let uncached = |body: &str| {
            calls(body, "run_git(") == 1
                && !body.contains("git_remote_url(")
                && precedes(body, "invalidate_remote_url_cache(", "MOVED_ORIGIN_REFUSAL")
        };
        let body = wiring_body(include_str!("gitlab.rs"), "refuse_moved_origin");
        assert!(uncached(&body), "{body}");
        let cached = body.replacen(
            "crate::git::runner::run_git(",
            "crate::git::remote::git_remote_url(",
            1,
        );
        assert_ne!(cached, body);
        assert!(!uncached(&cached), "a cached read must flip");
        let kept = body.replacen("invalidate_remote_url_cache(", "kept(", 1);
        assert!(!uncached(&kept), "a refusal that keeps the cache must flip");
    }

    /// git in a throwaway repo, on the test hang guard.
    async fn origin_git(repo: &str, args: &[&str]) {
        crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
    }

    /// With `origin` repointed behind the warm remote-URL cache, the check refuses with
    /// its sentence and drops the cached URL; an unchanged `origin` passes.
    #[tokio::test]
    async fn the_origin_check_refuses_a_repointed_origin() {
        let dir = tempfile::Builder::new()
            .prefix("gd-gitlab-origin-check-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        let (a, b) = (
            "https://gitlab.example/g/a.git",
            "https://gitlab.example/g/b.git",
        );
        origin_git(&repo, &["init", "-q", "-b", "main"]).await;
        origin_git(&repo, &["config", "user.name", "Test"]).await;
        origin_git(&repo, &["config", "user.email", "test@example.com"]).await;
        origin_git(&repo, &["remote", "add", "origin", a]).await;
        let read = || crate::git::remote::git_remote_url(repo.clone(), "origin".to_string());
        let captured = read().await.unwrap();
        assert_eq!(captured, a);
        refuse_moved_origin(&repo, &captured).await.unwrap();
        // A terminal `set-url`: the app's cache is not told.
        origin_git(&repo, &["remote", "set-url", "origin", b]).await;
        let refused = refuse_moved_origin(&repo, &captured).await;
        assert!(
            matches!(&refused, Err(AppError::Glab(m)) if m == MOVED_ORIGIN_REFUSAL),
            "{refused:?}"
        );
        assert_eq!(
            MOVED_ORIGIN_REFUSAL,
            "The origin remote doesn't match the one this merge request was prepared for, so nothing was pushed. Try again."
        );
        assert_eq!(read().await.unwrap(), b, "the refusal drops the cached URL");
        refuse_moved_origin(&repo, b).await.unwrap();
    }

    /// A failed re-read (no `origin`) says nothing was pushed under kind `glab`, never the
    /// refusal, never a `git` kind and never Ok.
    #[tokio::test]
    async fn the_origin_check_returns_a_failed_read_as_its_own_error() {
        let dir = tempfile::Builder::new()
            .prefix("gd-gitlab-origin-check-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        origin_git(&repo, &["init", "-q", "-b", "main"]).await;
        let failed = refuse_moved_origin(&repo, "https://gitlab.example/g/a.git").await;
        let lead = "Couldn't read the origin remote, so nothing was pushed: ";
        assert!(
            matches!(&failed, Err(AppError::Glab(m)) if m.starts_with(lead) && m.len() > lead.len()),
            "{failed:?}"
        );
    }
}

/// Post a comment (note) on a merge request. When `as_bot` is set and a review-bot
/// token is stored for this repo's GitLab host, the POST runs with the bot
/// `GITLAB_TOKEN` in the env (which overrides glab's configured auth); with no token
/// stored it falls back silently to the signed-in-user path and still succeeds.
pub async fn comment_mr(repo_path: &str, number: u64, body: &str, as_bot: bool) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/notes");
    let fields = note_fields(body);
    let write = LandedWrite::Posted;

    // Try the bot token only when asked AND one is stored for this repo's host.
    let bot_token = if as_bot {
        review_bot_token_for_host(repo_path).await
    } else {
        None
    };
    if let Some(token) = bot_token {
        let envs = [
            ("GITLAB_TOKEN", token.as_str()),
            ("GITLAB_HOST", REVIEW_TOKEN_HOST),
        ];
        glab_write_fields(repo_path, "POST", &endpoint, &fields, &envs, write).await?;
    } else {
        glab_write_fields(repo_path, "POST", &endpoint, &fields, &[], write).await?;
    }
    Ok(())
}

// ── Review-bot token (gitlab.com scope, v1) ───────────────────────────────────
//
// A project bot's PAT, stored so AI-review notes can be authored by the bot instead
// of the signed-in user. Keyring-namespaced under `forge/gitlab.com/*` (the same
// scheme Bitbucket uses), gitlab.com-only for v1. NEVER logged or echoed.

/// The host the review-bot token is scoped to (gitlab.com only, v1).
const REVIEW_TOKEN_HOST: &str = "gitlab.com";
const REVIEW_TOKEN_KEY: &str = "review_token";
const REVIEW_BOT_LOGIN_KEY: &str = "review_bot_login";

/// The stored review-bot token, but ONLY when this repo is on the token's host
/// (gitlab.com) — the v1 scope. `None` when off-host or nothing is stored (a
/// keyring read on a blocking thread; any failure → `None`, so `comment_mr` falls
/// back to the signed-in-user path).
async fn review_bot_token_for_host(repo_path: &str) -> Option<String> {
    let url = crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string())
        .await
        .ok()?;
    if crate::forge::glab::cwd_host(Some(&url)).as_deref() != Some(REVIEW_TOKEN_HOST) {
        return None;
    }
    tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::read_forge_secret(REVIEW_TOKEN_HOST, REVIEW_TOKEN_KEY)
            .ok()
            .flatten()
    })
    .await
    .ok()
    .flatten()
    .filter(|t| !t.is_empty())
}

/// The configured review-bot login, if any (`Some(bot_login)` when a token is
/// stored). A keyring existence read only (no network).
pub async fn review_token_status() -> AppResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::read_forge_secret(REVIEW_TOKEN_HOST, REVIEW_BOT_LOGIN_KEY)
    })
    .await
    .map_err(|e| AppError::Glab(format!("keyring task failed: {e}")))?
    .map(|opt| opt.filter(|s| !s.is_empty()))
}

/// Validate a review-bot token live (`glab api user` with the token in the env,
/// which overrides glab's configured auth — an invalid token 401s even when glab is
/// logged in), store the token + resolved login, and return the login. On validation
/// failure the error surfaces and NOTHING is stored. The token is never logged.
pub async fn review_token_set(token: String) -> AppResult<String> {
    if token.trim().is_empty() {
        return Err(AppError::InvalidArgument("a token is required".into()));
    }
    // Validate against the token's host with the token injected via env.
    let out = run_glab_ex(
        None,
        &["api", "user"],
        None,
        &[
            ("GITLAB_TOKEN", token.trim()),
            ("GITLAB_HOST", REVIEW_TOKEN_HOST),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let user: GlabUser = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("the user", format!("could not parse the GitLab user: {e}")))?;
    if user.username.is_empty() {
        return Err(AppError::Glab(
            "the token validated but returned no username.".into(),
        ));
    }
    let login = user.username.clone();
    let stored_token = token.trim().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        crate::secrets::set_forge_secret(REVIEW_TOKEN_HOST, REVIEW_TOKEN_KEY, &stored_token)?;
        crate::secrets::set_forge_secret(REVIEW_TOKEN_HOST, REVIEW_BOT_LOGIN_KEY, &login)
    })
    .await
    .map_err(|e| AppError::Glab(format!("keyring task failed: {e}")))??;
    Ok(user.username)
}

/// Clear the stored review-bot token + login (a missing entry is tolerated).
pub async fn review_token_clear() -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::delete_forge_secret(REVIEW_TOKEN_HOST, REVIEW_TOKEN_KEY)?;
        crate::secrets::delete_forge_secret(REVIEW_TOKEN_HOST, REVIEW_BOT_LOGIN_KEY)
    })
    .await
    .map_err(|e| AppError::Glab(format!("keyring task failed: {e}")))?
}

/// Close or reopen a merge request via the `state_event` field (`close` / `reopen`).
async fn set_mr_state(repo_path: &str, number: u64, event: &str) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}");
    let state_arg = format!("state_event={event}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &state_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

pub async fn close_mr(repo_path: &str, number: u64) -> AppResult<()> {
    set_mr_state(repo_path, number, "close").await
}

pub async fn reopen_mr(repo_path: &str, number: u64) -> AppResult<()> {
    set_mr_state(repo_path, number, "reopen").await
}

/// Set a merge request's draft state via `glab mr update <iid> --ready | --draft`.
/// A GitLab draft is a `Draft:` title prefix and `glab mr update` adds/strips it for
/// us — which is why this shells the `mr` subcommand instead of PATCHing the title.
/// The project resolves from the repo dir (matching the iid's scope); `number` is a
/// u64, so it's safe positionally.
pub async fn set_mr_draft(repo_path: &str, number: u64, draft: bool) -> AppResult<()> {
    let iid = number.to_string();
    let flag = if draft { "--draft" } else { "--ready" };
    glab_write(
        repo_path,
        &["mr", "update", &iid, flag],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Edit a merge request's title/description, and its target branch when `base` is
/// given. Mirrors `gh_pr_edit` (empty-title guard; an empty body clears the
/// description).
pub async fn edit_mr(
    repo_path: &str,
    number: u64,
    title: &str,
    body: &str,
    base: Option<&str>,
) -> AppResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "a merge request title is required".into(),
        ));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    edit_mr_in(repo_path, &enc, number, title, body, base).await
}

/// [`edit_mr`]'s PUT into the project `enc` (an attached edit passes the one it uploaded
/// to). The title is checked by the caller.
pub(crate) async fn edit_mr_in(
    repo_path: &str,
    enc: &str,
    number: u64,
    title: &str,
    body: &str,
    base: Option<&str>,
) -> AppResult<()> {
    let title = title.trim();
    let endpoint = format!("projects/{enc}/merge_requests/{number}");
    let fields = edit_mr_fields(title, body, base);
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &fields,
        &[],
        LandedWrite::Saved("merge request"),
    )
    .await?;
    Ok(())
}

/// Parse a comment id (a note id, sent as a string over IPC) to the numeric id
/// GitLab's notes endpoint takes — a pre-mutation guard, before any network call.
fn parse_note_id(comment_id: &str) -> AppResult<u64> {
    comment_id
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::InvalidArgument(format!("invalid comment id: {comment_id}")))
}

/// Edit a merge request note's body (`PUT …/merge_requests/{n}/notes/{id}`).
/// Empty-body guard + comment-id parse both run BEFORE the request.
pub async fn edit_mr_comment(
    repo_path: &str,
    number: u64,
    comment_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let note_id = parse_note_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/notes/{note_id}");
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &note_fields(body),
        &[],
        LandedWrite::Saved("comment"),
    )
    .await?;
    Ok(())
}

/// Delete a merge request note (`DELETE …/merge_requests/{n}/notes/{id}`).
/// Comment-id parse runs BEFORE the request.
pub async fn delete_mr_comment(repo_path: &str, number: u64, comment_id: &str) -> AppResult<()> {
    let note_id = parse_note_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/notes/{note_id}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Merge requests (approvals & reviewer states) ──────────────────────────────
//
// GitLab's approve/unapprove is a bodyless toggle with no GitHub analogue, gated on
// `implemented.mr_approve`; the approvals read drives it. `user_can_approve` is
// deliberately dropped from the neutral shape — GitLab reports it `false` on Free
// even when approving succeeds (it's a Premium approval-rules signal), so the toggle
// keys on `user_has_approved` and a real permission error surfaces via the toast.
// Request-changes (`implemented.mr_request_changes`) rides the same read: the
// reviewers endpoint carries a per-reviewer `state` (unreviewed / requested_changes
// / approved). Its WRITE is GraphQL-only (`mergeRequestRequestChanges`, works on
// Free) and needs the viewer to BE a reviewer first; approving clears the state,
// and the direct undo mutation is Premium-only ("Invalid license" on Free).

/// One entry of a GitLab MR's `approved_by` list.
#[derive(Deserialize)]
struct GlabApprovedBy {
    #[serde(default)]
    user: Option<GlabMrUser>,
}

/// The MR `/approvals` response (the fields we map onto `ApprovalState`).
#[derive(Deserialize)]
struct GlabApprovals {
    #[serde(default)]
    user_has_approved: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    approved_by: Vec<GlabApprovedBy>,
    #[serde(default)]
    approvals_required: u32,
    #[serde(default)]
    approvals_left: u32,
}

/// A reviewer's user object as the reviewers endpoint nests it (full user payload;
/// we keep the numeric id — needed to preserve existing reviewers on a PUT — and
/// the username).
#[derive(Deserialize)]
struct GlabReviewerUser {
    id: u64,
    username: String,
}

/// One entry of `GET …/merge_requests/<n>/reviewers`.
#[derive(Deserialize)]
struct GlabReviewer {
    #[serde(default)]
    user: Option<GlabReviewerUser>,
    /// `unreviewed` / `requested_changes` / `approved` (validated live).
    #[serde(default)]
    state: String,
}

/// The MR's reviewers with their review states.
async fn mr_reviewers(repo_path: &str, enc: &str, number: u64) -> AppResult<Vec<GlabReviewer>> {
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            // per_page=100: GitLab paginates at 20 by default, so a Premium MR with
            // 21+ reviewers would re-read truncated and misfire the tier-clamp warning.
            &format!("projects/{enc}/merge_requests/{number}/reviewers?per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "reviewers",
            format!("could not parse GitLab reviewers: {e}"),
        )
    })
}

/// The signed-in user's id + username (`glab api user`).
async fn current_user(repo_path: &str) -> AppResult<GlabReviewerUser> {
    let out = run_glab(Some(repo_path), &["api", "user"], GLAB_NETWORK_TIMEOUT).await?;
    serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("the user", format!("could not parse the GitLab user: {e}")))
}

/// The signed-in user's username, resolved TOLERANTLY for the read views — any
/// failure (glab error, parse error, empty username) yields `None`, so a comment's
/// `viewer_did_author` falls back to `false` (edit/delete hidden) rather than
/// failing the whole view. Never returns an empty string.
async fn current_user_login(repo_path: &str) -> Option<String> {
    current_user(repo_path)
        .await
        .ok()
        .map(|u| u.username)
        .filter(|u| !u.is_empty())
}

struct StatusLogin {
    login: String,
    resolved_at: Instant,
}

const STATUS_LOGIN_TTL: Duration = Duration::from_secs(120);
type StatusLoginCell = Arc<AsyncMutex<Option<StatusLogin>>>;
type StatusLoginCache = LazyLock<Mutex<HashMap<String, StatusLoginCell>>>;
/// Keyed by host rather than repo path; see [`cached_host_status_login`].
static HOST_STATUS_LOGINS: StatusLoginCache = LazyLock::new(|| Mutex::new(HashMap::new()));

fn status_login_cell(cache: &StatusLoginCache, key: &str) -> StatusLoginCell {
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(cache.entry(key.to_string()).or_default())
}

/// The signed-in login on `host`, shared by every repo on it: the frontend's
/// account-change reset compares logins per host (src/lib/account-change.ts), so two
/// repos reading separate entries would flip its baseline. `repo_path` must pin `host`.
/// Re-probe on the next request after two minutes to bound stale ownership after
/// reconnects or origin edits, at one spawn per host per window. Failures retry;
/// the per-host async lock coalesces concurrent successful probes.
async fn cached_host_status_login(host: &str, repo_path: &str) -> Option<String> {
    let cell = status_login_cell(&HOST_STATUS_LOGINS, host);
    resolve_status_login(&cell, current_user_login(repo_path)).await
}

async fn resolve_status_login(
    cell: &AsyncMutex<Option<StatusLogin>>,
    resolve: impl std::future::Future<Output = Option<String>>,
) -> Option<String> {
    let mut cached = cell.lock().await;
    if let Some(entry) = cached
        .as_ref()
        .filter(|entry| entry.resolved_at.elapsed() < STATUS_LOGIN_TTL)
    {
        return Some(entry.login.clone());
    }
    *cached = None;
    let login = resolve.await;
    *cached = login.clone().map(|login| StatusLogin {
        login,
        resolved_at: Instant::now(),
    });
    login
}

/// Whether a note's author is the signed-in viewer. Pure (testable): an unknown
/// viewer (`None`) or an empty author is never a match — the safe direction, which
/// only ever HIDES a comment's edit/delete, never exposes someone else's.
fn note_authored_by_viewer(author: &str, viewer: Option<&str>) -> bool {
    match viewer {
        Some(v) => !author.is_empty() && author == v,
        None => false,
    }
}

/// The viewer's + the MR's approval state, mapped onto the neutral `ApprovalState`.
/// Also folds in the viewer's requested-changes reviewer state — all three reads
/// must succeed (a wrong-but-confident review state is worse than a disabled
/// control, so no best-effort fallbacks here).
pub async fn pr_approvals(repo_path: &str, number: u64) -> AppResult<ApprovalState> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/merge_requests/{number}/approvals"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let a: GlabApprovals = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "approvals",
            format!("could not parse GitLab approvals: {e}"),
        )
    })?;
    let me = current_user(repo_path).await?;
    let viewer_requested_changes = mr_reviewers(repo_path, &enc, number)
        .await?
        .into_iter()
        .any(|r| {
            r.state == "requested_changes"
                && r.user.map(|u| u.username == me.username).unwrap_or(false)
        });
    Ok(ApprovalState {
        viewer_has_approved: a.user_has_approved,
        approved_by: a
            .approved_by
            .into_iter()
            .filter_map(|x| x.user.map(|u| u.username))
            .collect(),
        approvals_required: a.approvals_required,
        approvals_left: a.approvals_left,
        viewer_requested_changes,
    })
}

/// Approve a merge request as the signed-in user (bodyless POST).
pub async fn approve_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/approve");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Revoke the signed-in user's approval of a merge request.
pub async fn unapprove_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/unapprove");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// The GraphQL envelope for `mergeRequestRequestChanges` — mutation-level errors
/// come back inside `data`, query/auth-level errors at the top level.
#[derive(Deserialize)]
struct GlabGqlRequestChangesEnvelope {
    #[serde(default)]
    data: Option<GlabGqlRequestChangesData>,
    #[serde(default, deserialize_with = "null_to_default")]
    errors: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct GlabGqlRequestChangesData {
    #[serde(rename = "mergeRequestRequestChanges")]
    request_changes: Option<GlabGqlRequestChangesErrors>,
}

#[derive(Deserialize)]
struct GlabGqlRequestChangesErrors {
    #[serde(default, deserialize_with = "null_to_default")]
    errors: Vec<String>,
}

/// Replace the MR's reviewers with `ids` (`0` clears — the assignees CSV shape).
async fn set_mr_reviewer_ids(
    repo_path: &str,
    enc: &str,
    number: u64,
    ids: &[u64],
) -> AppResult<()> {
    let endpoint = format!("projects/{enc}/merge_requests/{number}");
    let ids_arg = format!(
        "reviewer_ids={}",
        if ids.is_empty() {
            "0".to_string()
        } else {
            ids.iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
                .join(",")
        }
    );
    run_glab(
        Some(repo_path),
        &["api", "--method", "PUT", &endpoint, "-f", &ids_arg],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    Ok(())
}

/// Request changes on a merge request (the blocking reviewer state), with an
/// optional comment. The GraphQL `mergeRequestRequestChanges` works on Free but
/// requires the viewer to BE a reviewer ("Reviewer not found"), so we add them
/// first, keeping existing reviewers AHEAD of the viewer in the PUT — Free allows
/// one reviewer and keeps only the FIRST id, so that order never displaces an
/// existing one; we re-read and error honestly when the viewer didn't stick.
/// Approving clears the state; the direct undo mutation is Premium-only.
pub async fn request_changes_mr(repo_path: &str, number: u64, body: &str) -> AppResult<()> {
    let path = project_path(repo_path).await?;
    // The path is embedded in a quoted GraphQL string; GitLab paths can't contain
    // quotes/backslashes, so reject rather than escape if one ever shows up.
    if path.contains('"') || path.contains('\\') {
        return Err(AppError::InvalidArgument(format!(
            "unexpected characters in project path: {path}"
        )));
    }
    let enc = encode_project(&path);

    // Make the viewer a reviewer if they aren't one yet (existing reviewers first).
    let me = current_user(repo_path).await?;
    let reviewers = mr_reviewers(repo_path, &enc, number).await?;
    let existing_ids: Vec<u64> = reviewers
        .iter()
        .filter_map(|r| r.user.as_ref().map(|u| u.id))
        .collect();
    let added_viewer = !existing_ids.contains(&me.id);
    if added_viewer {
        let mut ids = existing_ids.clone();
        ids.push(me.id);
        set_mr_reviewer_ids(repo_path, &enc, number, &ids).await?;
        let now = mr_reviewers(repo_path, &enc, number).await?;
        let now_ids: Vec<u64> = now
            .iter()
            .filter_map(|r| r.user.as_ref().map(|u| u.id))
            .collect();
        if !now_ids.contains(&me.id) {
            // Single-reviewer tier: the PUT kept only the FIRST id. With one
            // pre-existing reviewer nothing changed (ours was appended last); with
            // several (multi-reviewer data retained across a tier downgrade) it just
            // dropped the rest — attempt a restore and DISCLOSE the drop rather than
            // report a clean no-op (the restore hits the same keep-first filter, so
            // verification on GitLab is the honest ask).
            let lost: Vec<String> = reviewers
                .iter()
                .filter_map(|r| r.user.as_ref())
                .filter(|u| !now_ids.contains(&u.id))
                .map(|u| u.username.clone())
                .collect();
            if !lost.is_empty() {
                let _ = set_mr_reviewer_ids(repo_path, &enc, number, &existing_ids).await;
                return Err(AppError::Glab(format!(
                    "Couldn't add you as a reviewer (this GitLab tier allows one \
                     reviewer), and GitLab may have dropped reviewer(s) {} in the \
                     attempt — please verify the reviewers on GitLab.",
                    lost.join(", ")
                )));
            }
            return Err(AppError::Glab(
                "Couldn't add you as a reviewer (this GitLab tier allows one \
                 reviewer, and the merge request already has one) — request \
                 changes on GitLab instead."
                    .into(),
            ));
        }
    }

    // The mutation itself. On a failure other than a timeout, best-effort restore the
    // reviewer list we changed above so a failed action doesn't leave the viewer as a
    // reviewer.
    let query = format!(
        "mutation {{ mergeRequestRequestChanges(input: {{ projectPath: \"{path}\", iid: \"{number}\" }}) {{ errors }} }}"
    );
    let query_arg = format!("query={query}");
    let result = glab_write(
        repo_path,
        &["api", "graphql", "-f", &query_arg],
        LandedWrite::Changed,
    )
    .await;
    let mutation_result = result.and_then(|out| {
        let env: GlabGqlRequestChangesEnvelope = serde_json::from_str(&out.stdout_lossy())
            .map_err(|e| {
                gl_unreadable(
                    "the response",
                    format!("could not parse the GitLab response: {e}"),
                )
            })?;
        if !env.errors.is_empty() {
            let msgs: Vec<String> = env
                .errors
                .iter()
                .map(|e| {
                    e.get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("unknown GraphQL error")
                        .to_string()
                })
                .collect();
            return Err(AppError::Glab(msgs.join("; ")));
        }
        // With no top-level errors a compliant response always carries the
        // mutation payload — a missing/null one is an unexpected shape, not a
        // success (wrong-but-confident is worse than an error here).
        let payload = env.data.and_then(|d| d.request_changes).ok_or_else(|| {
            AppError::Glab("unexpected GitLab response (no mutation payload)".into())
        })?;
        if !payload.errors.is_empty() {
            return Err(AppError::Glab(payload.errors.join("; ")));
        }
        Ok(())
    });
    if let Err(e) = mutation_result {
        // A timed-out request may have landed, and removing the viewer would undo it.
        if added_viewer && !matches!(e, AppError::WriteTimedOut(_)) {
            let _ = set_mr_reviewer_ids(repo_path, &enc, number, &existing_ids).await;
        }
        return Err(e);
    }

    // The optional review comment rides as a plain note. The state change above
    // already stood, so a note failure must say so rather than read as a no-op.
    if !body.trim().is_empty() {
        if let Err(e) = comment_mr(repo_path, number, body, false).await {
            return Err(change_request_comment_error(e));
        }
    }
    Ok(())
}

/// `request_changes_mr`'s error for a comment that failed after the change request stood. A
/// timed-out comment may have been posted, so it is never told it failed; the parentheses
/// hold its cause, never its hedge a second time.
fn change_request_comment_error(e: AppError) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_)) {
        let cause = crate::forge::timed_out_cause(&e)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return AppError::Glab(format!(
            "Changes were requested, but GitLab didn't answer in time on the comment, so it \
             may or may not have been posted. Check the merge request on GitLab before posting \
             it again.{cause}"
        ));
    }
    AppError::Glab(format!(
        "Changes were requested, but posting the comment failed: {e}"
    ))
}

// ── Merge requests (merge) ────────────────────────────────────────────────────
//
// A SHARED control with GitHub's `gh pr merge`. GitLab's merge endpoint controls
// `squash` (the one genuine per-MR knob) + `should_remove_source_branch`; the
// merge-commit-vs-fast-forward shape is the PROJECT's `merge_method` setting, not a
// per-MR choice. So we offer only `merge` (asks squash=false) and `squash` (asks
// squash=true; a forced project policy decides what is sent, see `merge_mr_inner`)
// and reject `rebase` (GitLab has no per-MR rebase-merge — that's the project
// setting plus a separate async endpoint). The optional `sha` guards against merging
// a head the user never saw (GitLab 409s if it moved); that 409 and the 405 on an
// unmergeable MR both exit non-zero with a message, so they surface via the toast.
// The merge PUT always sends ONE JSON body on stdin, so a multi-line commit message
// stays off argv (with `--input`, glab moves any `-f` field to the query string).

/// Merge a merge request. `strategy` is `merge` or `squash` — `rebase` is rejected
/// (see the section note). A non-empty `sha` must match the source branch HEAD or
/// GitLab refuses: a stale-view safety guard. Each message in `messages` already
/// passed the shape checks; which slots the merge can use is checked here.
pub async fn merge_mr(
    repo_path: &str,
    number: u64,
    strategy: &str,
    delete_branch: bool,
    sha: Option<&str>,
    messages: &crate::forge::MergeMessages,
) -> AppResult<()> {
    merge_mr_inner(
        repo_path,
        number,
        strategy,
        delete_branch,
        sha,
        messages,
        false,
    )
    .await
}

/// The HTTP status behind a failed `glab api` call. glab writes either
/// `glab: <message> (HTTP <code>)` when the error body carried a `message`, or a bare
/// `glab: HTTP <code>` when it didn't (`internal/commands/api/api.go`). Read from the
/// LAST `HTTP ` in the text: GitLab's own message often opens with the code too, and
/// only the trailing one is glab's.
fn glab_http_status(stderr: &str) -> Option<u16> {
    const MARK: &str = "HTTP ";
    let idx = stderr.rfind(MARK)?;
    stderr[idx + MARK.len()..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>()
        .parse()
        .ok()
}

/// A refused merge PUT, in the app's own words — `None` for anything else, so an
/// unrecognized failure still surfaces glab's raw text. Only two of the statuses the
/// merge endpoint documents are reworded: `405 Method Not Allowed` ("The merge request
/// cannot merge") and `409` ("SHA does not match HEAD of source branch") — GitLab's
/// `doc/api/merge_requests.md`, "Merge a merge request".
///
/// `arming_auto_merge` holds the 405 arm back: on the arming path GitLab answers 405
/// only when no auto-merge strategy is available AND the head pipeline isn't passing
/// (a passing one merges immediately instead), per v19.3.0 `lib/api/merge_requests.rb`.
/// Which strategies exist is version- and edition-dependent, so glab's own text stays
/// the safer message there.
///
/// The 405 message deliberately doesn't name WHICH requirement is unmet: the
/// mergeability read owns that wording, and the refusal toast carries its line as a
/// note — one place for the reasons, not two that can drift.
fn classify_gl_merge_refusal(stderr: &str, arming_auto_merge: bool) -> Option<String> {
    match glab_http_status(stderr)? {
        405 if !arming_auto_merge => Some(
            "GitLab is blocking this merge — the merge request isn't in a mergeable state yet."
                .to_string(),
        ),
        409 => Some(
            "This merge request got new commits after it was loaded, so nothing was merged. Check them and merge again."
                .to_string(),
        ),
        _ => None,
    }
}

/// A failed merge run in the app's own words where the refusal is documented. The
/// runner's `Glab` error holds glab's stderr (or its exit-code fallback), which is all
/// the classifier reads; every other error passes through.
fn reword_merge_refusal(e: AppError, arming: bool) -> AppError {
    match e {
        AppError::Glab(text) => {
            AppError::Glab(classify_gl_merge_refusal(&text, arming).unwrap_or(text))
        }
        other => other,
    }
}

/// The merge PUT's JSON body fields, every value a string as `glab api -f` sends them.
/// `sha` is sent only when non-empty — an empty `sha` would itself be rejected. Arming
/// sends BOTH auto-merge params; the auto-merge section note below carries why. `squash`
/// is the value the project's policy makes of the strategy's ([`gl_policy_squash`]), or
/// the strategy's own when the settings read failed.
fn merge_mr_fields(
    squash: bool,
    delete_branch: bool,
    sha: Option<&str>,
    when_pipeline_succeeds: bool,
    messages: &crate::forge::MergeMessages,
) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("squash", squash.to_string()),
        ("should_remove_source_branch", delete_branch.to_string()),
    ];
    if let Some(s) = sha.filter(|s| !s.is_empty()) {
        fields.push(("sha", s.to_string()));
    }
    if when_pipeline_succeeds {
        fields.push(("merge_when_pipeline_succeeds", "true".to_string()));
        fields.push(("auto_merge", "true".to_string()));
    }
    if let Some(m) = &messages.squash {
        fields.push(("squash_commit_message", crate::forge::merge_message_text(m)));
    }
    if let Some(m) = &messages.merge {
        fields.push(("merge_commit_message", crate::forge::merge_message_text(m)));
    }
    fields
}

/// The project settings that decide which commits a merge writes. A null and an absent
/// field both read as `""`.
#[derive(Deserialize, Debug, PartialEq)]
struct GlMergeShape {
    #[serde(default, deserialize_with = "null_to_default")]
    merge_method: String,
    #[serde(default, deserialize_with = "null_to_default")]
    squash_option: String,
}

/// Reads the project's merge settings. Its own function so the write roster never sees
/// this GET inside the merge body.
async fn project_merge_shape(repo_path: &str, enc: &str) -> AppResult<GlMergeShape> {
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    merge_shape_from(&out.stdout_lossy())
}

const GL_CLOSED_REFUSAL: &str = "This merge request was closed on GitLab, so nothing was merged. Reopen it if you still want to merge it.";
const GL_MERGED_REFUSAL: &str =
    "This merge request was already merged on GitLab, so there was nothing left to merge.";
const GL_LOCKED_REFUSAL: &str = "This merge request is already being merged on GitLab, so this merge wasn't sent. Check it again in a moment to see the result.";
const GL_UNREACHABLE_LEAD: &str = "Couldn't reach GitLab to confirm this merge request is still open, so nothing was merged. Try again.";
const GL_UNCONFIRMED_LEAD: &str = "Couldn't confirm this merge request is still open on GitLab, so nothing was merged. Try again.";

/// Reads the merge request ahead of its first write. Its own function so the write
/// roster never sees this GET inside the merge body.
async fn mr_guard_read(repo_path: &str, enc: &str, number: u64) -> AppResult<GlabOutput> {
    run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/merge_requests/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
}

/// Reads GitLab's raw `state`, not `map_mr_state`'s neutral value:
/// `opened` or an unknown state lets the merge go; `closed`, `merged` and `locked`
/// refuse, and so does a read that failed or didn't answer with a JSON object.
fn gl_merge_guard_outcome(read: AppResult<GlabOutput>) -> AppResult<()> {
    let out = read.map_err(gl_merge_guard_failed)?;
    // Strict UTF-8: a lossy decode turns an invalid byte in `state` into an unknown state,
    // which would proceed.
    let value = match serde_json::from_slice::<serde_json::Value>(&out.stdout) {
        Ok(value) if value.is_object() => value,
        Ok(_) => {
            return Err(AppError::Glab(gl_error_message(
                GL_UNCONFIRMED_LEAD,
                "could not parse the merge request: the answer was not a JSON object".into(),
            )))
        }
        Err(e) => {
            return Err(AppError::Glab(gl_error_message(
                GL_UNCONFIRMED_LEAD,
                format!("could not parse the merge request: {e}"),
            )))
        }
    };
    let refusal = match value.get("state").and_then(serde_json::Value::as_str) {
        Some("closed") => GL_CLOSED_REFUSAL,
        Some("merged") => GL_MERGED_REFUSAL,
        Some("locked") => GL_LOCKED_REFUSAL,
        _ => return Ok(()),
    };
    Err(AppError::Glab(refusal.into()))
}

/// A failed state read refuses the merge. A transport cause leads with "Couldn't reach",
/// which the frontend's network rewrite keeps; a missing glab passes through as itself.
fn gl_merge_guard_failed(e: AppError) -> AppError {
    let (lead, detail) = match e {
        AppError::GlabNotFound => return e,
        AppError::Timeout(s) => (
            GL_UNREACHABLE_LEAD,
            format!("GitLab CLI timed out after {s}s."),
        ),
        AppError::Glab(text) => {
            let offline = matches!(
                crate::forge::session::classify_glab_failure(&text.to_lowercase()),
                crate::forge::session::GlabFailure::Offline
            );
            let lead = if offline {
                GL_UNREACHABLE_LEAD
            } else {
                GL_UNCONFIRMED_LEAD
            };
            (lead, text)
        }
        other => (GL_UNCONFIRMED_LEAD, crate::forge::error_detail(other)),
    };
    AppError::Glab(gl_error_message(lead, detail))
}

fn merge_shape_from(body: &str) -> AppResult<GlMergeShape> {
    serde_json::from_str(body)
        .map_err(|e| gl_unreadable("the project's merge settings", e.to_string()))
}

/// The squash a project's `squash_option` makes of a requested one: `always` and `never`
/// decide whatever the request says (GitLab refuses a merge that contradicts `always`
/// and ignores a squash under `never`); any other value, an unknown one included,
/// leaves the request. The merge sends this value.
fn gl_policy_squash(squash_option: &str, requested: bool) -> bool {
    match squash_option {
        "never" => false,
        "always" => true,
        _ => requested,
    }
}

/// Whether GitLab squashes this merge, refusing a `squash_option` this app doesn't know;
/// an absent option means a server without it.
fn effective_squash(squash_option: &str, requested: bool) -> AppResult<bool> {
    if squash_option.is_empty() || SQUASH_OPTIONS.contains(&squash_option) {
        Ok(gl_policy_squash(squash_option, requested))
    } else {
        Err(AppError::Glab(format!(
            "GitLab reported a squash setting this app doesn't know ({squash_option:?}), so it can't tell which commits the merge writes."
        )))
    }
}

/// The commits a merge writes, from the project's `merge_method` and the effective squash.
fn mr_message_commits(
    merge_method: &str,
    squash: bool,
) -> AppResult<Vec<crate::forge::MergeCommitKind>> {
    use crate::forge::MergeCommitKind::{Merge, Squash};
    match merge_method {
        "merge" | "rebase_merge" if squash => Ok(vec![Squash, Merge]),
        "merge" | "rebase_merge" => Ok(vec![Merge]),
        "ff" if squash => Ok(vec![Squash]),
        "ff" => Ok(Vec::new()),
        "" => Err(AppError::Glab(
            "GitLab didn't report this project's merge method, so this app can't tell which commits the merge writes."
                .into(),
        )),
        other => Err(AppError::Glab(format!(
            "GitLab reported a merge method this app doesn't know ({other:?}), so it can't tell which commits the merge writes."
        ))),
    }
}

/// The one commit-list derivation the defaults read and the merge-time check share, so
/// the dialog's rows and the slots a merge accepts can't disagree.
fn gl_merge_commits(
    shape: &GlMergeShape,
    requested_squash: bool,
) -> AppResult<Vec<crate::forge::MergeCommitKind>> {
    mr_message_commits(
        &shape.merge_method,
        effective_squash(&shape.squash_option, requested_squash)?,
    )
}

/// Refuses a message for a commit the merge won't write.
fn gl_message_slots_ok(
    kinds: &[crate::forge::MergeCommitKind],
    squash_option: &str,
    messages: &crate::forge::MergeMessages,
) -> AppResult<()> {
    use crate::forge::MergeCommitKind::{Merge, Squash};
    if messages.squash.is_some() && !kinds.contains(&Squash) {
        return Err(AppError::InvalidArgument(if squash_option == "never" {
            "This GitLab project never squashes merge requests, so there is no squash commit to take a message."
                .into()
        } else {
            crate::forge::MERGE_SLOT_UNUSED.into()
        }));
    }
    if messages.merge.is_some() && !kinds.contains(&Merge) {
        return Err(AppError::InvalidArgument(
            "This GitLab project fast-forwards its merges, so there is no merge commit to take a message."
                .into(),
        ));
    }
    Ok(())
}

/// The per-MR squash flag a strategy asks for. The merge and the defaults read share it,
/// so both refuse the same names with the same sentence.
fn gl_requested_squash(strategy: &str) -> AppResult<bool> {
    match strategy {
        "merge" => Ok(false),
        "squash" => Ok(true),
        other => Err(AppError::InvalidArgument(format!(
            "GitLab merges via the project's configured method; '{other}' isn't a per-MR option"
        ))),
    }
}

/// A merge carrying a message whose commit list couldn't be established.
fn merge_shape_unknown(e: AppError) -> AppError {
    AppError::Glab(format!(
        "Couldn't check which commits this merge writes, so nothing was merged. {}",
        crate::forge::error_detail(e)
    ))
}

/// The shared body behind `merge_mr` and `auto_merge_mr` — same endpoint, same
/// strategy validation, same `sha` guard. The only difference is the extra
/// auto-merge flags, so both wrappers can't drift apart.
async fn merge_mr_inner(
    repo_path: &str,
    number: u64,
    strategy: &str,
    delete_branch: bool,
    sha: Option<&str>,
    messages: &crate::forge::MergeMessages,
    when_pipeline_succeeds: bool,
) -> AppResult<()> {
    let squash = gl_requested_squash(strategy)?;
    let enc = encode_project(&project_path(repo_path).await?);
    // The project's settings decide which commits exist and which squash GitLab accepts,
    // so they are read before any write, and a message is checked against them. A merge
    // without a message falls back to the strategy's flag when the read fails: an
    // untouched merge must not gain a new way to fail.
    let read = project_merge_shape(repo_path, &enc).await;
    let shape = if messages.squash.is_some() || messages.merge.is_some() {
        let shape = read.map_err(merge_shape_unknown)?;
        let kinds = gl_merge_commits(&shape, squash).map_err(merge_shape_unknown)?;
        gl_message_slots_ok(&kinds, &shape.squash_option, messages)?;
        Some(shape)
    } else {
        read.ok()
    };
    // From here `squash` is the value sent, in both PUTs.
    let squash = shape.map_or(squash, |s| gl_policy_squash(&s.squash_option, squash));
    // The state guard is the last read before the first write, so the settings read's
    // wait can't widen the window in which the merge request closes unseen.
    gl_merge_guard_outcome(mr_guard_read(repo_path, &enc, number).await)?;
    // GitLab's merge-time `squash` / `should_remove_source_branch` params can SET but not
    // CLEAR the MR's persisted `squash` / `remove_source_branch` attributes (and the
    // deferred merge reads them inconsistently) — so the attributes are set first and a
    // failed PUT merges nothing. GitLab accepts the attribute under a forced squash policy
    // but refuses a merge whose squash contradicts a required one (422 "Branch cannot be
    // merged"), so the sent value follows the policy. The attribute is
    // `remove_source_branch`, not the merge endpoint's `should_remove_source_branch`.
    let mr_endpoint = format!("projects/{enc}/merge_requests/{number}");
    let attr_squash_arg = format!("squash={squash}");
    let attr_remove_arg = format!("remove_source_branch={delete_branch}");
    run_glab(
        Some(repo_path),
        &[
            "api",
            "--method",
            "PUT",
            &mr_endpoint,
            "-f",
            &attr_squash_arg,
            "-f",
            &attr_remove_arg,
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let endpoint = format!("projects/{enc}/merge_requests/{number}/merge");
    let fields = merge_mr_fields(squash, delete_branch, sha, when_pipeline_succeeds, messages);
    let out = run_glab_ex(
        Some(repo_path),
        &json_body_args("PUT", &endpoint),
        Some(&glab_fields_json(&fields)),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Changed))
    .map_err(|e| reword_merge_refusal(e, when_pipeline_succeeds))?;
    // GitLab can also refuse in a body with a ZERO exit — the shape that makes a cancel
    // look successful, and nothing about it is specific to that endpoint. A body without
    // the error marker is success, whatever else it holds.
    if let Some(message) = service_error_message(&out.stdout_lossy()) {
        return Err(AppError::Glab(message));
    }
    Ok(())
}

// ── Merge requests (auto-merge / merge-when-pipeline-succeeds) ─────────────────
//
// GitLab's "auto-merge" (MWPS) arms the merge endpoint to complete server-side once
// the head pipeline goes green — a GitLab-ONLY control (`mr_auto_merge`); GitHub has
// no in-app PR auto-merge here. Arm reuses the merge endpoint, sending BOTH
// `merge_when_pipeline_succeeds=true` (deprecated as a REQUEST param in 17.11) and its
// replacement `auto_merge=true`: pre-17.11 ignores the unknown `auto_merge` and honors
// MWPS, 17.11+ ORs the two into one variable so both-true arms exactly once, and
// `auto_merge` ALONE would merge a pre-17.11 MR immediately rather than arm it (v17.10
// `immediately_mergeable?` falls through to `mergeable_state?`). Only the request param
// moved: the RESPONSE field and the cancel endpoint's path both keep the MWPS name on
// current GitLab (v19.3.0), with no replacement to migrate to.
//
// The read exposes the armed flag + detailed merge status + head-pipeline summary so
// the UI can decide whether to offer it; cancel disarms. A stale `sha` → 409
// (propagates like merge); arming 405s only when no auto-merge strategy is available
// AND the head pipeline isn't passing — a passing one merges immediately instead
// (v19.3.0 `lib/api/merge_requests.rb`). Cancel's gotcha lives on
// `cancel_auto_merge_mr`.

/// The head pipeline of an MR, as the slim MR GET embeds it (present only when
/// the MR has a pipeline). Both scalars are null-tolerant — GitLab nulls fields.
#[derive(Deserialize)]
struct GlabHeadPipelineBrief {
    #[serde(default, deserialize_with = "null_to_default")]
    status: String,
    #[serde(default, deserialize_with = "null_to_default")]
    web_url: String,
}

/// The MR fields the auto-merge read needs, plus the raw state the list align reads
/// for the lock and the neutral state, from the slim `merge_requests/{iid}` GET (not
/// `/changes`). GitLab returns `null` for these scalars in some states, so each is
/// null-tolerant.
#[derive(Deserialize)]
struct GlabMrMergeState {
    #[serde(default, deserialize_with = "null_to_default")]
    merge_when_pipeline_succeeds: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    detailed_merge_status: String,
    #[serde(default)]
    head_pipeline: Option<GlabHeadPipelineBrief>,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
}

/// The auto-merge state the MR panel gates its affordance on: whether auto-merge
/// is armed, GitLab's detailed merge status, and the head pipeline's status +
/// web URL (empty strings when the MR has no pipeline). `locked` and `state` come
/// from the same read, so the list align can tell a mid-merge MR from a closed one
/// without a second read that could straddle the unlock.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabMrMergeState {
    /// MR.merge_when_pipeline_succeeds — whether auto-merge is armed.
    pub auto_merge_enabled: bool,
    /// MR.detailed_merge_status (e.g. "mergeable", "ci_still_running", "checking").
    pub detailed_merge_status: String,
    /// MR.head_pipeline.status ("running", "pending", "success", …); "" when the MR has no pipeline.
    pub pipeline_status: String,
    /// MR.head_pipeline.web_url; "" when no pipeline.
    pub pipeline_url: String,
    /// MR.state is "locked": GitLab holds the MR while a merge runs, and
    /// [`map_mr_state`] maps that state to MERGING.
    pub locked: bool,
    /// MR.state through [`map_mr_state`]; "" when GitLab sent none.
    pub state: String,
}

/// The public merge state of one slim MR read. Pure, so the field mapping (null
/// fallbacks included) is pinned without a live glab.
fn merge_state_from(mr: GlabMrMergeState) -> GitLabMrMergeState {
    let (pipeline_status, pipeline_url) = mr
        .head_pipeline
        .map(|p| (p.status, p.web_url))
        .unwrap_or_default();
    GitLabMrMergeState {
        auto_merge_enabled: mr.merge_when_pipeline_succeeds,
        detailed_merge_status: mr.detailed_merge_status,
        pipeline_status,
        pipeline_url,
        locked: mr.state == "locked",
        state: map_mr_state(&mr.state),
    }
}

/// Read the MR's auto-merge state (armed flag, detailed merge status, head
/// pipeline summary) from the slim MR GET, which also carries the MR's lock and
/// neutral state for the list align. `head_pipeline` is null when the MR has no
/// pipeline → the pipeline fields map to empty strings.
pub async fn mr_merge_state(repo_path: &str, number: u64) -> AppResult<GitLabMrMergeState> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/merge_requests/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let mr: GlabMrMergeState = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the merge state",
            format!("could not parse GitLab merge state: {e}"),
        )
    })?;
    Ok(merge_state_from(mr))
}

/// The MR fields a mergeability read needs, from the slim `merge_requests/{iid}`
/// GET or a list row. Every scalar is null-tolerant — GitLab nulls them while a
/// merge status is still being computed.
#[derive(Deserialize)]
struct GlabMrMergeability {
    #[serde(default, deserialize_with = "null_to_default")]
    iid: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
    #[serde(default, deserialize_with = "null_to_default")]
    has_conflicts: Option<bool>,
    #[serde(default, deserialize_with = "null_to_default")]
    detailed_merge_status: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_error: Option<String>,
}

/// Map an MR's state + conflict flags onto the neutral shape. EITHER conflict
/// signal is enough: `has_conflicts` outranks `detailed_merge_status` (which
/// reports the first blocking reason — CI, approvals — and can hide a conflict),
/// but GitLab nulls `has_conflicts` while recomputing, and then only the
/// `"conflict"` detailed status carries the truth.
fn map_gl_mergeability(
    state: &str,
    has_conflicts: Option<bool>,
    detailed_merge_status: &str,
    merge_error: Option<&str>,
) -> PrMergeability {
    let detail = merge_error
        .filter(|e| !e.is_empty())
        .map(str::to_string)
        .or_else(|| (!detailed_merge_status.is_empty()).then(|| detailed_merge_status.to_string()));
    if state != "opened" || detailed_merge_status == "not_open" {
        // No detail: "unavailable" means there is no server truth to be had, so a
        // leftover status string would describe a computation that no longer applies.
        return PrMergeability {
            state: "unavailable".to_string(),
            detail: None,
        };
    }
    let state = if has_conflicts == Some(true) || detailed_merge_status == "conflict" {
        "conflicting"
    } else if matches!(
        detailed_merge_status,
        "checking" | "unchecked" | "preparing" | "broken_status" | ""
    ) {
        // Empty included: GitLab has not answered yet, so never claim mergeable.
        // `broken_status` is GitLab's "cannot merge source into target, potential
        // conflict" — an honest "couldn't determine" (which the UI can retry)
        // beats leaning it toward a false all-clear.
        "checking"
    } else {
        "mergeable"
    };
    PrMergeability {
        state: state.to_string(),
        detail,
    }
}

/// One MR's mergeability, from the slim MR GET. Deliberately NO recheck parameter:
/// GitLab documents `with_merge_status_recheck` on the LIST endpoints only and
/// ignores it here. Reading the MR is itself what primes GitLab's asynchronous
/// mergeability check, so a stale status resolves on a later read — which is what
/// the `"checking"` state and the caller's re-poll are for.
pub async fn mr_mergeability(repo_path: &str, number: u64) -> AppResult<PrMergeability> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/merge_requests/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let mr: GlabMrMergeability = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the merge status",
            format!("could not parse GitLab merge status: {e}"),
        )
    })?;
    Ok(map_gl_mergeability(
        &mr.state,
        mr.has_conflicts,
        &mr.detailed_merge_status,
        mr.merge_error.as_deref(),
    ))
}

/// Mergeability for a whole MR-list page, keyed by iid. The list read carries the
/// same conflict fields as the single GET, so one call covers the page.
///
/// `with_merge_status_recheck` is valid HERE (the list endpoints document it, the
/// show endpoint does not): it requests — without guaranteeing — an asynchronous
/// recalculation, so rows sitting on a stale `unchecked` start recomputing.
pub async fn mr_list_mergeability(repo_path: &str, state: &str) -> AppResult<HashMap<u64, String>> {
    // Only "open" reaches any provider — `forge_pr_list_mergeability` short-circuits
    // every other filter to an empty map, because a closed/merged row has no live
    // mergeability to report.
    debug_assert_eq!(state, "open", "only the open filter reaches the providers");
    let enc = encode_project(&project_path(repo_path).await?);
    // Only the first 100 open MRs are read here. Rows past them get no conflict chip;
    // absence is no claim about mergeability.
    let endpoint = format!(
        "projects/{enc}/merge_requests?state=opened&per_page=100&with_merge_status_recheck=true"
    );
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let rows: Vec<GlabMrMergeability> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "merge requests",
            format!("could not parse GitLab merge requests: {e}"),
        )
    })?;
    let mut out_map: HashMap<u64, String> = HashMap::new();
    for r in rows {
        let m = map_gl_mergeability(
            &r.state,
            r.has_conflicts,
            &r.detailed_merge_status,
            r.merge_error.as_deref(),
        );
        out_map.insert(r.iid, m.state);
    }
    Ok(out_map)
}

/// Arm auto-merge (merge-when-pipeline-succeeds) — the merge endpoint with the MWPS
/// flag set. Same strategy / `sha` / delete-branch semantics as `merge_mr`.
pub async fn auto_merge_mr(
    repo_path: &str,
    number: u64,
    strategy: &str,
    delete_branch: bool,
    sha: Option<&str>,
    messages: &crate::forge::MergeMessages,
) -> AppResult<()> {
    merge_mr_inner(
        repo_path,
        number,
        strategy,
        delete_branch,
        sha,
        messages,
        true,
    )
    .await
}

/// The commits a merge with `strategy` would write and GitLab's default message for
/// each, with the head they were read under. The commit list comes from the project's
/// settings and fails loudly, as does the defaults read; an older GitLab whose schema
/// lacks the default fields still gets its rows, with unknown defaults.
pub async fn mr_merge_message_defaults(
    repo_path: &str,
    number: u64,
    strategy: &str,
) -> AppResult<crate::forge::MergeMessageDefaults> {
    use crate::forge::MergeMessageDefaults;
    let squash = gl_requested_squash(strategy)?;
    let path = project_path(repo_path).await?;
    let enc = encode_project(&path);
    let kinds = gl_merge_commits(&project_merge_shape(repo_path, &enc).await?, squash)?;
    if kinds.is_empty() {
        return Ok(MergeMessageDefaults {
            commits: Vec::new(),
            reason: Some(crate::forge::NoMergeMessageReason::GitlabFastForward),
            head_sha: None,
        });
    }
    let args = mr_defaults_args(&path, number);
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let run = run_glab(Some(repo_path), &argv, GLAB_NETWORK_TIMEOUT)
        .await
        .map(|out| out.stdout_lossy());
    let (defaults, head_sha) = mr_defaults_outcome(run)?;
    Ok(MergeMessageDefaults {
        commits: gl_default_commits(kinds, defaults),
        reason: None,
        head_sha,
    })
}

/// The defaults read's `glab` argv. The head rides the same document as the messages,
/// so it names the head they describe; the path and iid travel as raw `-f` variables,
/// so the document holds no caller value.
fn mr_defaults_args(path: &str, number: u64) -> Vec<String> {
    let query = "query($path:ID!,$iid:String!){ project(fullPath: $path){ mergeRequest(iid: $iid){ diffHeadSha defaultMergeCommitMessage defaultSquashCommitMessage } } }";
    vec![
        "api".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={query}"),
        "-f".into(),
        format!("path={path}"),
        "-f".into(),
        format!("iid={number}"),
    ]
}

/// GitLab's default (squash, merge) messages, each `None` when unknown.
type GlDefaultMessages = (
    Option<crate::forge::MergeMessage>,
    Option<crate::forge::MergeMessage>,
);

/// Decides the defaults read. A schema refusal of a selected field (an older GitLab;
/// glab exits 1 with `Field '<name>' doesn't exist on type '<type>'`) answers
/// "unknown" for both messages and the head; every other failed run, and an exit-0 body
/// that is not a JSON object with an object `data` (a service-error envelope, a null
/// `data`), stays an error so the dialog offers Retry instead of passing a failure off
/// as "no default". Below `data`, a null or absent member still answers "unknown".
fn mr_defaults_outcome(run: AppResult<String>) -> AppResult<(GlDefaultMessages, Option<String>)> {
    match run {
        Ok(body) => {
            let value = match serde_json::from_str::<serde_json::Value>(&body) {
                Ok(value) => value,
                Err(e) => {
                    return Err(gl_unreadable(
                        "the default commit messages",
                        format!("could not parse the defaults query: {e}"),
                    ));
                }
            };
            if !value.get("data").is_some_and(serde_json::Value::is_object) {
                return Err(gl_unreadable(
                    "the default commit messages",
                    "the defaults query carried no data".to_string(),
                ));
            }
            Ok((mr_default_messages_from(&body), mr_default_head_from(&body)))
        }
        Err(AppError::Glab(text)) if text.contains("doesn't exist on type") => {
            Ok(((None, None), None))
        }
        Err(e) => Err(e),
    }
}

/// The MR's `diffHeadSha` out of the GraphQL answer when it is a full object id (40 or
/// 64 hex); `None` otherwise, since only a full id can bind a merge to its head.
fn mr_default_head_from(body: &str) -> Option<String> {
    let value = serde_json::from_str::<serde_json::Value>(body).ok()?;
    value
        .pointer("/data/project/mergeRequest/diffHeadSha")
        .and_then(serde_json::Value::as_str)
        .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_string)
}

/// Pairs each commit the merge writes with GitLab's default message for that commit,
/// from the (squash, merge) pair [`mr_default_messages_from`] reads.
fn gl_default_commits(
    kinds: Vec<crate::forge::MergeCommitKind>,
    defaults: (
        Option<crate::forge::MergeMessage>,
        Option<crate::forge::MergeMessage>,
    ),
) -> Vec<crate::forge::MergeMessageCommit> {
    use crate::forge::MergeCommitKind;
    let (squash_default, merge_default) = defaults;
    kinds
        .into_iter()
        .map(|kind| crate::forge::MergeMessageCommit {
            kind,
            message: match kind {
                MergeCommitKind::Squash => squash_default.clone(),
                MergeCommitKind::Merge => merge_default.clone(),
            },
            exact: true,
        })
        .collect()
}

/// The (squash, merge) default messages out of the GraphQL answer; `None` for an
/// unreadable body or a null/missing field.
fn mr_default_messages_from(
    body: &str,
) -> (
    Option<crate::forge::MergeMessage>,
    Option<crate::forge::MergeMessage>,
) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return (None, None);
    };
    let read = |field: &str| {
        value
            .pointer(&format!("/data/project/mergeRequest/{field}"))
            .and_then(serde_json::Value::as_str)
            .and_then(crate::forge::split_merge_message)
    };
    (
        read("defaultSquashCommitMessage"),
        read("defaultMergeCommitMessage"),
    )
}

/// The GitLab service-error envelope glab can return in a body WITH a zero exit
/// (`{"message":"…","status":"error","http_status":406}`) — the shape that makes
/// a cancel look successful. Leniently parsed: both fields optional.
#[derive(Deserialize)]
struct GlabServiceError {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    status: Option<String>,
}

/// Detect GitLab's exit-0 service-error body. Returns the error message when the
/// body carries `status: "error"` (falling back to a generic message when the
/// `message` field is absent), else `None`. Any body without that marker — the
/// success shape, which is unspecified and must NOT be required to be MR-like —
/// is treated as success.
fn service_error_message(body: &str) -> Option<String> {
    let parsed: GlabServiceError = serde_json::from_str(body).ok()?;
    if parsed.status.as_deref() == Some("error") {
        Some(
            parsed
                .message
                .unwrap_or_else(|| "GitLab rejected the request".into()),
        )
    } else {
        None
    }
}

/// Cancel a merge request's armed auto-merge (disarm MWPS). CRITICAL: when there
/// is nothing to cancel, glab exits 0 and the failure lives ONLY in the response
/// body (`{"message":"Can't cancel the automatic merge","status":"error",…}`), so
/// a zero-exit body must be inspected for that error marker; a non-zero exit
/// already propagates via `run_glab`.
pub async fn cancel_auto_merge_mr(repo_path: &str, number: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint =
        format!("projects/{enc}/merge_requests/{number}/cancel_merge_when_pipeline_succeeds");
    let out = glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    if let Some(msg) = service_error_message(&out.stdout_lossy()) {
        return Err(AppError::Glab(msg));
    }
    Ok(())
}

// ── Issues (read) ─────────────────────────────────────────────────────────────
//
// The GitLab fields the still-unwired mutations would need (node id, lock reason,
// pinned, org issue type) are left EMPTY rather than mislabeled — the wired writes
// key on the iid, names, or global ids.

/// Map GitLab's issue state (`opened`/`closed`) onto the neutral `"OPEN"/"CLOSED"`
/// the frontend expects. (Issues, unlike MRs, never have a `merged` state.)
fn map_issue_state(state: &str) -> String {
    match state {
        "opened" => "OPEN".to_string(),
        "closed" => "CLOSED".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

/// An issue as `glab api …/issues` returns it (list shape).
#[derive(Deserialize)]
struct GlabIssue {
    iid: u64,
    web_url: String,
    title: String,
    state: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    labels: Vec<String>,
}

fn from_glab_issue(i: GlabIssue) -> IssueInfo {
    IssueInfo {
        number: i.iid,
        url: i.web_url,
        title: i.title,
        state: map_issue_state(&i.state),
        created_at: i.created_at,
        updated_at: i.updated_at,
        author: i.author.map(|a| PrAuthor { login: a.username }),
        labels: i
            .labels
            .into_iter()
            .map(|name| PrListLabel { name })
            .collect(),
    }
}

/// A GitLab milestone. We keep the GLOBAL `id`, not the `iid`: the milestone write
/// keys on `milestone_id`, and `iid` is project-scoped for project milestones but
/// group-scoped for group ones (a collision waiting to happen). The neutral
/// `Milestone.number` carries this id everywhere on GitLab.
#[derive(Deserialize)]
struct GlabMilestone {
    id: u64,
    title: String,
}

/// One issue as `glab api …/issues/{iid}` returns it (detail shape). GitLab's body
/// is `description`; `assignees`/`milestone` carry the sidebar metadata.
#[derive(Deserialize)]
struct GlabIssueDetail {
    iid: u64,
    web_url: String,
    title: String,
    #[serde(default)]
    description: Option<String>,
    state: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    labels: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    assignees: Vec<GlabMrUser>,
    #[serde(default)]
    milestone: Option<GlabMilestone>,
    // GitLab returns `null` (not `false`) here when the discussion isn't locked; a
    // present `null` would sink the whole detail parse. See `null_to_default`.
    #[serde(default, deserialize_with = "null_to_default")]
    discussion_locked: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    confidential: bool,
    /// "YYYY-MM-DD" or null.
    #[serde(default)]
    due_date: Option<String>,
}

/// The repo's issues for the Issues list. `state` is `"open"` or `"closed"`.
/// GitLab issue state is a single `opened`/`closed` axis (no `merged`); limits above
/// 100 walk newest-created pages up to 500 rows. `/issues` excludes merge requests.
///
/// A `filter` with an axis that applies to issues — assigned to me, author, label —
/// narrows the list SERVER-side through the same leg fan-out [`list_prs`] uses;
/// anything else keeps the unfiltered read below.
///
/// The flag is true only when the unfiltered walk stopped at its horizon short of
/// `limit`; the filtered read refuses truncation instead, so it reports false.
pub async fn list_issues_page(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    filter: Option<&RemoteListFilter>,
) -> AppResult<(Vec<IssueInfo>, bool)> {
    let enc = encode_project(&project_path(repo_path).await?);
    let gl_state = match state {
        "open" => "opened",
        "closed" => "closed",
        other => {
            return Err(AppError::InvalidArgument(format!(
                "unknown issue state filter: {other}"
            )));
        }
    };
    if let Some(filter) = filter.filter(|f| !f.is_empty()) {
        let viewer = filter_viewer(repo_path, filter, false).await?;
        if let Some(plan) = plan_filtered_list(
            &enc,
            "issues",
            &[gl_state],
            false,
            viewer.as_deref(),
            filter,
        )? {
            return Ok((filtered_issue_page(repo_path, &plan, limit).await?, false));
        }
    }
    unfiltered_issues_with(&enc, gl_state, limit, |url: String| async move {
        run_glab(Some(repo_path), &["api", &url], GLAB_NETWORK_TIMEOUT)
            .await
            .map(|out| out.stdout_lossy())
    })
    .await
}

/// [`list_issues_page`] without its cap flag, for callers that read rows only.
pub async fn list_issues(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    filter: Option<&RemoteListFilter>,
) -> AppResult<Vec<IssueInfo>> {
    list_issues_page(repo_path, state, limit, filter)
        .await
        .map(|(rows, _)| rows)
}

/// Small limits preserve the single request; larger ones retain server page order.
/// Only the walk past 100 can report capped (see [`unfiltered_pages_with`]).
async fn unfiltered_issues_with<F, Fut>(
    enc: &str,
    gl_state: &str,
    limit: Option<u32>,
    fetch: F,
) -> AppResult<(Vec<IssueInfo>, bool)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    if let Some(n) = limit.filter(|n| *n > FILTER_PAGE_SIZE) {
        let endpoint = format!(
            "projects/{enc}/issues?state={gl_state}&per_page={FILTER_PAGE_SIZE}&order_by=created_at&sort=desc"
        );
        let (issues, capped) = unfiltered_pages_with(
            &endpoint,
            n,
            "issues",
            "could not parse GitLab issues",
            |issue: &GlabIssue| issue.iid,
            fetch,
        )
        .await?;
        let mut rows: Vec<IssueInfo> = issues.into_iter().map(from_glab_issue).collect();
        rows.truncate(n as usize);
        return Ok((rows, capped));
    }
    let per_page = limit.map_or(100, |n| n.clamp(1, 100));
    let endpoint = format!("projects/{enc}/issues?state={gl_state}&per_page={per_page}");
    let body = fetch(endpoint).await?;
    let issues: Vec<GlabIssue> = serde_json::from_str(&body)
        .map_err(|e| gl_unreadable("issues", format!("could not parse GitLab issues: {e}")))?;
    Ok((issues.into_iter().map(from_glab_issue).collect(), false))
}

/// Full read view of one issue — core fields, labels (with colors), and comments,
/// mapped onto `IssueDetails`. GitHub-only sidebar fields (org issue type, pinned)
/// are left empty; issues have no diff so there's no `diff` counterpart.
pub async fn view_issue(repo_path: &str, number: u64) -> AppResult<IssueDetails> {
    let enc = encode_project(&project_path(repo_path).await?);

    // Core issue fields.
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/issues/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let issue: GlabIssueDetail = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("the issue", format!("could not parse GitLab issue: {e}")))?;

    // Resolve the signed-in user once (tolerant — a failure just hides every
    // comment's edit/delete; it must not fail the view). Drives the truthful
    // `viewer_did_author` below.
    let viewer = current_user_login(repo_path).await;

    // Comments — drop GitLab's system notes (auto "changed the milestone", etc.).
    let comments: Vec<PrThreadOut> = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/issues/{number}/notes?sort=asc&per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .ok()
    .and_then(|o| serde_json::from_str::<Vec<GlabNote>>(&o.stdout_lossy()).ok())
    .unwrap_or_default()
    .into_iter()
    .filter(|n| !n.system)
    .map(|n| {
        let (author, author_avatar_url) = n
            .author
            .map(|a| (a.username, a.avatar_url))
            .unwrap_or_default();
        PrThreadOut {
            viewer_did_author: note_authored_by_viewer(&author, viewer.as_deref()),
            author,
            author_avatar_url,
            state: String::new(),
            body: n.body,
            date: n.created_at,
            id: n.id.to_string(),
            url: String::new(),
            is_minimized: false,
            minimized_reason: String::new(),
            // GitLab doesn't model review objects — no owning review id.
            review_id: String::new(),
        }
    })
    .collect();

    let colors = project_label_colors(repo_path, &enc).await;
    let labels: Vec<RepoLabel> = issue
        .labels
        .into_iter()
        .map(|name| {
            let color = colors.get(&name).cloned().unwrap_or_default();
            RepoLabel {
                id: String::new(),
                name,
                color,
                // Detail-view labels come from the MR/issue payload (name + color
                // only), with no description in hand.
                description: None,
            }
        })
        .collect();

    // GitLab supplies the author's avatar directly; carry it so the header shows a
    // real photo instead of a login-derived (GitHub-only) URL.
    let (author, author_avatar_url) = issue
        .author
        .map(|a| (a.username, a.avatar_url))
        .unwrap_or_default();
    Ok(IssueDetails {
        // No GraphQL node id on GitLab; the GitLab mutations key on the iid
        // (labels by name), and the empty id doubles as the reactions "body"
        // subject (`forge_add_reaction` reads "" as the issue body). Sub-issue
        // mutations stay GitHub-only.
        id: String::new(),
        number: issue.iid,
        title: issue.title,
        body: issue.description.unwrap_or_default(),
        author,
        author_avatar_url,
        state: map_issue_state(&issue.state),
        created_at: issue.created_at,
        url: issue.web_url,
        assignees: issue
            .assignees
            .into_iter()
            .map(|a| ForgeUserRef {
                id: a.username.clone(),
                label: a.username,
                avatar_url: a.avatar_url,
                is_bot: false,
            })
            .collect(),
        // `number` is GitLab's GLOBAL milestone id (see `GlabMilestone`) — the same
        // key `list_milestones` returns and `set_issue_milestone` writes, so the
        // picker's current-value lookup matches the option list.
        milestone: issue.milestone.map(|m| Milestone {
            number: m.id,
            title: m.title,
        }),
        // GitLab's issue "type" (issue/incident/task) isn't GitHub's org-defined
        // issue type, and GitLab has no pinned-issue concept here — leave both unset
        // rather than mislabel.
        issue_type: None,
        is_pinned: false,
        locked: issue.discussion_locked,
        lock_unknown: false,
        active_lock_reason: None,
        confidential: issue.confidential,
        due_date: issue.due_date,
        comments,
        labels,
    })
}

// ── Issues (write) ────────────────────────────────────────────────────────────
//
// Comment (note), close/reopen, title/body edit, and milestone — mirroring the
// gh_issue_* commands and dispatching through forge_issue_* (labels/assignees/create
// live in their own sections below). GitLab has no close reason: the dispatch
// validates it like GitHub's, then closes without it. The writes here that
// still send `glab api -f key=value` fields (`set_issue_state`, `edit_issue_comment`,
// `lock_issue`, `move_issue`) rely on `-f` being a RAW string field (no `@file`
// interpretation, unlike `-F`), so a value starting with `@` is safe there; the text
// writes send one JSON body through `glab_write_fields` instead.

/// Post a comment (note) on an issue.
pub async fn comment_issue(repo_path: &str, number: u64, body: &str) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/notes");
    glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &note_fields(body),
        &[],
        LandedWrite::Posted,
    )
    .await?;
    Ok(())
}

/// Close or reopen an issue via the `state_event` field (`close` / `reopen`), at the
/// project path the caller resolved for its state read, so both name the same issue.
/// Returns whether GitLab's answer reads the issue as closed: it answers 200 while
/// keeping the old state when the caller's role may not change it (a locked
/// discussion blocks reopening). `None` when the answer is unreadable; the caller
/// then re-reads (`gl_issue_closed_after`).
async fn set_issue_state(
    repo_path: &str,
    enc: &str,
    number: u64,
    event: &str,
) -> AppResult<Option<bool>> {
    let endpoint = format!("projects/{enc}/issues/{number}");
    let state_arg = format!("state_event={event}");
    let out = glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &state_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(gl_issue_is_closed(&out.stdout_lossy()).ok())
}

/// GitLab answered a state change but kept the issue's old state.
fn gl_state_kept(number: u64, state: &str) -> AppError {
    AppError::Glab(format!(
        "GitLab kept issue #{number} {state}. Its discussion may be locked, or your role \
         can't change it."
    ))
}

/// Reads whether the issue is closed now: ahead of a close or reopen, since GitLab's
/// state PUT answers 200 when the issue is already in the asked-for state, and as
/// `gl_issue_closed_after`'s re-read when the PUT's answer can't be read. A change
/// racing another actor's after the first read still reports as done.
async fn gl_issue_closed_now(repo_path: &str, enc: &str, number: u64) -> AppResult<bool> {
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/issues/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    gl_issue_is_closed(&out.stdout_lossy())
}

/// Whether a GitLab issue body reads as closed. A missing or unknown state is an
/// error, so the write never proceeds on a guess.
fn gl_issue_is_closed(body: &str) -> AppResult<bool> {
    #[derive(Deserialize)]
    struct IssueState {
        #[serde(default)]
        state: Option<String>,
    }
    let issue: IssueState = serde_json::from_str(body)
        .map_err(|e| gl_unreadable("the issue", format!("could not parse GitLab issue: {e}")))?;
    match issue.state.as_deref() {
        Some("opened") => Ok(false),
        Some("closed") => Ok(true),
        other => Err(gl_unreadable(
            "the issue",
            format!("unexpected issue state: {other:?}"),
        )),
    }
}

/// Whether the issue is closed after a state PUT: GitLab's answer when it can be
/// read, else one re-read of the issue. A re-read that fails leaves the change
/// unconfirmed, reported with the shared may-be-saved sentence that the frontend's
/// `mayHaveLanded` reads.
async fn gl_issue_closed_after(
    repo_path: &str,
    enc: &str,
    number: u64,
    answer: Option<bool>,
) -> AppResult<bool> {
    match answer {
        Some(closed) => Ok(closed),
        None => gl_issue_closed_now(repo_path, enc, number)
            .await
            .map_err(|_| crate::forge::saved_reply_unreadable("GitLab", AppError::Glab)),
    }
}

/// Closes an issue. GitLab has no close reason, so a close records none.
pub async fn close_issue(repo_path: &str, number: u64) -> AppResult<IssueCloseOutcome> {
    let enc = encode_project(&project_path(repo_path).await?);
    if gl_issue_closed_now(repo_path, &enc, number).await? {
        return Ok(IssueCloseOutcome::AlreadyClosed);
    }
    let answer = set_issue_state(repo_path, &enc, number, "close").await?;
    if !gl_issue_closed_after(repo_path, &enc, number, answer).await? {
        return Err(gl_state_kept(number, "open"));
    }
    Ok(IssueCloseOutcome::Closed(None))
}

pub async fn reopen_issue(repo_path: &str, number: u64) -> AppResult<IssueReopenOutcome> {
    let enc = encode_project(&project_path(repo_path).await?);
    if !gl_issue_closed_now(repo_path, &enc, number).await? {
        return Ok(IssueReopenOutcome::AlreadyOpen);
    }
    let answer = set_issue_state(repo_path, &enc, number, "reopen").await?;
    if gl_issue_closed_after(repo_path, &enc, number, answer).await? {
        return Err(gl_state_kept(number, "closed"));
    }
    Ok(IssueReopenOutcome::Reopened)
}

/// Edit an issue's title/description. Mirrors `gh_issue_edit` (empty-title guard;
/// an empty body clears the description).
pub async fn edit_issue(repo_path: &str, number: u64, title: &str, body: &str) -> AppResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    edit_issue_in(repo_path, &enc, number, title, body).await
}

/// [`edit_issue`]'s PUT into the project `enc` (an attached edit passes the one it
/// uploaded to). The title is checked by the caller.
pub(crate) async fn edit_issue_in(
    repo_path: &str,
    enc: &str,
    number: u64,
    title: &str,
    body: &str,
) -> AppResult<()> {
    let title = title.trim();
    let endpoint = format!("projects/{enc}/issues/{number}");
    let fields = edit_issue_fields(title, body);
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &fields,
        &[],
        LandedWrite::Saved("issue"),
    )
    .await?;
    Ok(())
}

/// Edit an issue note's body (`PUT …/issues/{n}/notes/{id}`). Empty-body guard +
/// comment-id parse both run BEFORE the request.
pub async fn edit_issue_comment(
    repo_path: &str,
    number: u64,
    comment_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let note_id = parse_note_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/notes/{note_id}");
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &note_fields(body),
        &[],
        LandedWrite::Saved("comment"),
    )
    .await?;
    Ok(())
}

/// Delete an issue note (`DELETE …/issues/{n}/notes/{id}`). Comment-id parse runs
/// BEFORE the request.
pub async fn delete_issue_comment(repo_path: &str, number: u64, comment_id: &str) -> AppResult<()> {
    let note_id = parse_note_id(comment_id)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/notes/{note_id}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Lock or unlock an issue's conversation (`discussion_locked`). Validated
/// live. GitLab has no lock reasons — the shared UI hides the reason submenu
/// per provider, and the read side already maps `discussion_locked` → `locked`.
pub async fn lock_issue(repo_path: &str, number: u64, locked: bool) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}");
    let lock_arg = format!("discussion_locked={locked}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &lock_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// The destination project's numeric id, resolved from its full path for the move.
#[derive(Deserialize)]
struct GlabMoveTarget {
    id: u64,
}

/// The moved issue's URL, read back from the move response.
#[derive(Deserialize)]
struct GlabMovedIssue {
    web_url: String,
}

/// Move an issue to another project — GitLab's analogue of a GitHub transfer;
/// returns the moved issue's URL. GitLab closes the original with a "moved"
/// marker. `destination` is a full project path ("group/name"), resolved to the
/// numeric id the move endpoint requires. Validated live.
pub async fn move_issue(repo_path: &str, number: u64, destination: &str) -> AppResult<String> {
    let destination = destination.trim().trim_matches('/');
    if destination.is_empty() || destination.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a destination project is required".into(),
        ));
    }
    if !destination.contains('/') {
        return Err(AppError::InvalidArgument(
            "the destination must be a full project path (like group/name)".into(),
        ));
    }
    let dest_enc = encode_project(destination);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{dest_enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| {
        AppError::Glab(format!(
            "could not resolve the destination project \u{201c}{destination}\u{201d}: {e}"
        ))
    })?;
    let target: GlabMoveTarget = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the destination project",
            format!("could not parse the destination project: {e}"),
        )
    })?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/move");
    let target_arg = format!("to_project_id={}", target.id);
    let moved = glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint, "-f", &target_arg],
        LandedWrite::Changed,
    )
    .await
    .map_err(|e| match e {
        // GitLab folds several causes into this one message — a target project with
        // issues DISABLED, not just a permission gap. Spell out both.
        AppError::Glab(msg) if msg.contains("insufficient permissions") => AppError::Glab(
            "GitLab refused the move — this needs Reporter access on both projects, \
             and the destination must have issues enabled."
                .into(),
        ),
        other => other,
    })?;
    let issue: GlabMovedIssue = serde_json::from_str(&moved.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the moved issue",
            format!("could not parse the moved issue: {e}"),
        )
    })?;
    Ok(issue.web_url)
}

/// Project paths the viewer is a member of, ON THIS REPO'S HOST — the Move
/// dialog's destination suggestions. Runs in the repo so glab targets the
/// repo's own (possibly self-managed) instance, unlike the account-scoped
/// clone-browser listing which uses glab's default host.
pub async fn member_projects(repo_path: &str) -> AppResult<Vec<String>> {
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            "projects?membership=true&simple=true&archived=false&order_by=last_activity_at&per_page=100",
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    #[derive(Deserialize)]
    struct GlabProjectPath {
        path_with_namespace: String,
    }
    let projects: Vec<GlabProjectPath> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gl_unreadable(
                "the projects",
                format!("could not parse the GitLab projects: {e}"),
            )
        })?;
    Ok(projects
        .into_iter()
        .map(|p| p.path_with_namespace)
        .collect())
}

/// Permanently delete an issue. GitLab restricts this server-side to owners;
/// the API's error surfaces as-is when the viewer can't.
pub async fn delete_issue(repo_path: &str, number: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Milestones (read + write) ─────────────────────────────────────────────────
//
// Everything keys on GitLab's GLOBAL milestone id (see `GlabMilestone`): the list
// returns it as the neutral `Milestone.number`, the issue detail carries the same
// id, and the write sends it as `milestone_id`. `milestone_id=0` clears.

/// Active milestones for the milestone picker — project milestones plus ancestor
/// group milestones (`include_ancestor_groups=true`; GitLab issues commonly use a
/// group milestone, and the global-id write accepts either kind).
pub async fn list_milestones(repo_path: &str) -> AppResult<Vec<Milestone>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint =
        format!("projects/{enc}/milestones?state=active&include_ancestor_groups=true&per_page=100");
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let milestones: Vec<GlabMilestone> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gl_unreadable(
                "milestones",
                format!("could not parse GitLab milestones: {e}"),
            )
        })?;
    Ok(milestones
        .into_iter()
        .map(|m| Milestone {
            number: m.id,
            title: m.title,
        })
        .collect())
}

/// Set (`Some(global milestone id)`) or clear (`None` → `milestone_id=0`) an
/// issue's milestone.
pub async fn set_issue_milestone(
    repo_path: &str,
    number: u64,
    milestone: Option<u64>,
) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}");
    let milestone_arg = format!("milestone_id={}", milestone.unwrap_or(0));
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &milestone_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Mark an issue confidential (visible to project members only) or public again.
/// GitLab-only — GitHub has no confidential-issue concept.
pub async fn set_issue_confidential(
    repo_path: &str,
    number: u64,
    confidential: bool,
) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}");
    let arg = format!("confidential={confidential}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Set (`Some("YYYY-MM-DD")`) or clear (`None` → empty string, validated live) an
/// issue's due date. GitLab-only — GitHub has no issue due dates.
pub async fn set_issue_due_date(
    repo_path: &str,
    number: u64,
    due_date: Option<&str>,
) -> AppResult<()> {
    // The value rides a raw `-f due_date=…` field; keep the grammar strict so a
    // malformed date fails here with a clear message instead of a GitLab 400.
    if let Some(d) = due_date {
        let valid = d.len() == 10
            && d.bytes().enumerate().all(|(i, b)| match i {
                4 | 7 => b == b'-',
                _ => b.is_ascii_digit(),
            });
        if !valid {
            return Err(AppError::InvalidArgument(format!(
                "due date must be YYYY-MM-DD, got \"{d}\""
            )));
        }
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}");
    let arg = format!("due_date={}", due_date.unwrap_or(""));
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Reactions (award emoji) ───────────────────────────────────────────────────
//
// GitLab reactions are "award emoji" on issues, MRs, and notes, mapped onto the same
// neutral `IssueReactions`/`Reaction` shape as GitHub, with GitLab's award names
// translated to GitHub's ReactionContent enum (the 8 the ReactionBar knows); awards
// outside that set are dropped from our tallies and stay visible on GitLab itself.
// Reads: notes' awards come from ONE GraphQL query (`Note.awardEmoji`, with
// `currentUser` riding along) — per-note REST reads would be N+1 glab spawns; BODY
// awards come from GraphQL for MRs but REST for issues, because the GraphQL `Issue`
// type exposes NO `awardEmoji` field. Writes are REST: add = `POST …/award_emoji -f
// name=<award>` (a duplicate add 404s "has already been taken" = already-on),
// remove = list, find the viewer's award by name, DELETE by id.
// KNOWN CAP: every award list covers the first 100 awards per subject — past that
// tallies undercount and a remove beyond the page silently no-ops until a refetch.

/// GitLab award name → GitHub ReactionContent enum (the neutral vocabulary).
fn award_to_reaction(name: &str) -> Option<&'static str> {
    Some(match name {
        "thumbsup" => "THUMBS_UP",
        "thumbsdown" => "THUMBS_DOWN",
        "smile" => "LAUGH",
        "confused" => "CONFUSED",
        "heart" => "HEART",
        "tada" => "HOORAY",
        "rocket" => "ROCKET",
        "eyes" => "EYES",
        _ => return None,
    })
}

/// GitHub ReactionContent enum → GitLab award name (the toggle's direction).
fn reaction_to_award(content: &str) -> AppResult<&'static str> {
    Ok(match content {
        "THUMBS_UP" => "thumbsup",
        "THUMBS_DOWN" => "thumbsdown",
        "LAUGH" => "smile",
        "CONFUSED" => "confused",
        "HEART" => "heart",
        "HOORAY" => "tada",
        "ROCKET" => "rocket",
        "EYES" => "eyes",
        other => {
            return Err(AppError::InvalidArgument(format!(
                "unknown reaction: {other}"
            )));
        }
    })
}

/// One award as both the REST list and the GraphQL `awardEmoji.nodes` carry it.
#[derive(Deserialize)]
struct GlabAward {
    #[serde(default)]
    id: u64,
    name: String,
    #[serde(default)]
    user: Option<GlabMrUser>,
}

/// Fold a flat award list into the neutral per-content tallies, keeping only the
/// GitHub-8 vocabulary. `viewer` marks `viewer_reacted`.
fn tally_awards(awards: Vec<GlabAward>, viewer: &str) -> Vec<Reaction> {
    let mut out: Vec<Reaction> = Vec::new();
    for award in awards {
        let Some(content) = award_to_reaction(&award.name) else {
            continue;
        };
        let by_viewer = award
            .user
            .as_ref()
            .map(|u| u.username == viewer)
            .unwrap_or(false);
        if let Some(r) = out.iter_mut().find(|r| r.content == content) {
            r.count += 1;
            r.viewer_reacted = r.viewer_reacted || by_viewer;
        } else {
            out.push(Reaction {
                content: content.to_string(),
                count: 1,
                viewer_reacted: by_viewer,
            });
        }
    }
    out
}

// The GraphQL award-read envelope (shape validated live). Note ids come back as
// gids (`gid://gitlab/Note/<id>`); the numeric tail matches the REST note id the
// thread keys comments by.
#[derive(Deserialize)]
struct GqlAwardEnvelope {
    data: Option<GqlAwardData>,
}
#[derive(Deserialize)]
struct GqlAwardData {
    #[serde(rename = "currentUser")]
    current_user: Option<GlabUser>,
    project: Option<GqlAwardProject>,
}
#[derive(Deserialize)]
struct GqlAwardProject {
    issue: Option<GqlAwardTarget>,
    #[serde(rename = "mergeRequest")]
    merge_request: Option<GqlAwardTarget>,
}
#[derive(Deserialize)]
struct GqlAwardTarget {
    #[serde(rename = "awardEmoji")]
    award_emoji: Option<GqlAwardNodes>,
    notes: Option<GqlNoteNodes>,
}
#[derive(Deserialize)]
struct GqlAwardNodes {
    #[serde(default, deserialize_with = "null_to_default")]
    nodes: Vec<GlabAward>,
}
#[derive(Deserialize)]
struct GqlNoteNodes {
    #[serde(default, deserialize_with = "null_to_default")]
    nodes: Vec<GqlNote>,
}
#[derive(Deserialize)]
struct GqlNote {
    id: String,
    #[serde(default)]
    system: bool,
    #[serde(rename = "awardEmoji")]
    award_emoji: Option<GqlAwardNodes>,
}

/// Extract the numeric tail of a `gid://gitlab/Note/<id>` gid — the REST note id
/// the frontend's comment thread is keyed by.
fn gid_tail(gid: &str) -> String {
    gid.rsplit('/').next().unwrap_or(gid).to_string()
}

/// Run the one-shot GraphQL award read for an issue or MR and map it onto the
/// neutral shape. `body_awards_from_gql` is false for issues (no
/// `Issue.awardEmoji` in the schema — the caller fetches body awards via REST).
/// Returns the viewer's username too, so that caller can tally without another
/// `glab api user` spawn.
async fn award_read(
    repo_path: &str,
    path: &str,
    target_field: &str,
    number: u64,
    body_awards_from_gql: bool,
) -> AppResult<(IssueReactions, String)> {
    if path.contains('"') || path.contains('\\') {
        return Err(AppError::InvalidArgument(format!(
            "unexpected characters in project path: {path}"
        )));
    }
    let award_sel = if body_awards_from_gql {
        "awardEmoji { nodes { name user { username } } } "
    } else {
        ""
    };
    let query = format!(
        "{{ currentUser {{ username }} project(fullPath: \"{path}\") {{ {target_field}(iid: \"{number}\") {{ {award_sel}notes {{ nodes {{ id system awardEmoji {{ nodes {{ name user {{ username }} }} }} }} }} }} }} }}"
    );
    let query_arg = format!("query={query}");
    let out = run_glab(
        Some(repo_path),
        &["api", "graphql", "-f", &query_arg],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let env: GqlAwardEnvelope = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("awards", format!("could not parse GitLab awards: {e}")))?;
    let data = env
        .data
        .ok_or_else(|| AppError::Glab("could not load GitLab awards".into()))?;
    let viewer = data.current_user.map(|u| u.username).unwrap_or_default();
    let target = data
        .project
        .and_then(|p| {
            if target_field == "issue" {
                p.issue
            } else {
                p.merge_request
            }
        })
        .ok_or_else(|| AppError::Glab("GitLab returned no such issue/MR".into()))?;
    let body = tally_awards(
        target.award_emoji.map(|a| a.nodes).unwrap_or_default(),
        &viewer,
    );
    let mut comments = HashMap::new();
    for note in target.notes.map(|n| n.nodes).unwrap_or_default() {
        if note.system {
            continue;
        }
        let awards = note.award_emoji.map(|a| a.nodes).unwrap_or_default();
        if awards.is_empty() {
            continue;
        }
        comments.insert(gid_tail(&note.id), tally_awards(awards, &viewer));
    }
    Ok((IssueReactions { body, comments }, viewer))
}

/// Reactions for an issue: REST for the body awards (no `Issue.awardEmoji` in
/// GraphQL) + the GraphQL note read.
pub async fn issue_reactions(repo_path: &str, number: u64) -> AppResult<IssueReactions> {
    let path = project_path(repo_path).await?;
    let enc = encode_project(&path);
    let (mut reactions, viewer) = award_read(repo_path, &path, "issue", number, false).await?;
    let out = run_glab(
        Some(repo_path),
        &[
            "api",
            &format!("projects/{enc}/issues/{number}/award_emoji?per_page=100"),
        ],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let awards: Vec<GlabAward> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("awards", format!("could not parse GitLab awards: {e}")))?;
    reactions.body = tally_awards(awards, &viewer);
    Ok(reactions)
}

/// Reactions for a merge request: one GraphQL read covers body + notes.
pub async fn mr_reactions(repo_path: &str, number: u64) -> AppResult<IssueReactions> {
    let path = project_path(repo_path).await?;
    Ok(award_read(repo_path, &path, "mergeRequest", number, true)
        .await?
        .0)
}

// ── External (third-party) reviews ────────────────────────────────────────────
//
// Third-party AI reviewers post findings as MR discussion notes; each NON-system
// note maps onto the neutral `ExternalReviewItem` the frontend already consumes for
// GitHub, so its budgeting / prompt layers stay unchanged. GitLab REST authors carry
// NO bot flag (unlike GitHub's GraphQL `__typename`), so `is_bot` is NOT meaningful
// here — the frontend applies its `REVIEWER_BOTS` login allowlist to EVERY GitLab
// item regardless of kind (otherwise a human's inline comment would pose as an AI
// finding). GitHub, with a server-verified bot flag, still lets inline/review items
// bypass the list.

/// A note's `position` object as GitLab embeds it on diff (inline) notes; absent
/// or null for plain conversation notes. Every field is tolerated as
/// null/missing per the untrusted-JSON rule.
#[derive(Deserialize, Default)]
struct GlabNotePosition {
    #[serde(default, deserialize_with = "null_to_default")]
    new_path: String,
    #[serde(default)]
    new_line: Option<u32>,
    #[serde(default, deserialize_with = "null_to_default")]
    old_path: String,
    #[serde(default)]
    old_line: Option<u32>,
    #[serde(default, deserialize_with = "null_to_default")]
    head_sha: String,
    /// Present only on multi-line diff notes: the range's start/end line refs. We
    /// read the START line for `start_line`; a single-line note omits it. Every
    /// field is Option per the untrusted-JSON rule.
    #[serde(default)]
    line_range: Option<GlabLineRange>,
}

/// The neutral `(path, line, side)` anchor for a positioned diff note. Arm order:
/// new-line side, else old-line side, else path-only new, else path-only old (the
/// last arm labels `"old"` because the path came from the old side). Pure/testable.
fn gl_thread_anchor(position: &GlabNotePosition) -> (String, u32, &'static str) {
    if position.new_line.is_some() && !position.new_path.is_empty() {
        (
            position.new_path.clone(),
            position.new_line.unwrap_or(0),
            "new",
        )
    } else if position.old_line.is_some() && !position.old_path.is_empty() {
        (
            position.old_path.clone(),
            position.old_line.unwrap_or(0),
            "old",
        )
    } else if !position.new_path.is_empty() {
        (position.new_path.clone(), 0, "new")
    } else {
        (position.old_path.clone(), 0, "old")
    }
}

/// A diff note's multi-line range endpoints (`{start:{new_line,old_line}, …}`).
/// Only the start ref matters for the neutral `start_line`.
#[derive(Deserialize, Default)]
struct GlabLineRange {
    #[serde(default)]
    start: Option<GlabLineRangeRef>,
}

#[derive(Deserialize, Default)]
struct GlabLineRangeRef {
    #[serde(default)]
    new_line: Option<u32>,
    #[serde(default)]
    old_line: Option<u32>,
    /// `sha1_hex(file_path)_<old_pos>_<new_pos>` — GitLab's own multi-line highlight
    /// key. API-created ranges (ours pre-echo, or another client's) may carry ONLY
    /// this, with the explicit line field null, so it's a fallback source for the
    /// side-matched line. Option per the untrusted-JSON rule.
    #[serde(default)]
    line_code: Option<String>,
    /// The ref's side ("new"/"old"); present on API-created refs. We resolve the side
    /// from the note's anchor, not this field, so it's captured for shape-tolerance
    /// only (accepts GitLab's `type` key without erroring). Untrusted → Option.
    #[serde(default, rename = "type")]
    #[allow(dead_code)]
    ref_type: Option<String>,
}

/// Resolve a range ref's line for `side` ("new"/"old"): the explicit side-matched
/// field first (`new_line` for the new side, `old_line` for the old), else the
/// trailing `_<old_pos>_<new_pos>` parsed out of `line_code` (picking the old part
/// for the old side, the new part for the new side). `None` when neither yields a
/// value — a garbage or absent `line_code` and no explicit field. Pure (testable).
fn gl_range_ref_line(r: &GlabLineRangeRef, side: &str) -> Option<u32> {
    let explicit = if side == "old" {
        r.old_line
    } else {
        r.new_line
    };
    if explicit.is_some() {
        return explicit;
    }
    let code = r.line_code.as_deref()?;
    // The last two `_`-separated segments are `<old_pos>_<new_pos>`.
    let mut parts = code.rsplitn(3, '_');
    let new_pos = parts.next()?.parse::<u32>().ok()?;
    let old_pos = parts.next()?.parse::<u32>().ok()?;
    // Require a non-empty prefix (the sha1) so a bare `"_1_2"` isn't accepted.
    let prefix = parts.next()?;
    if prefix.is_empty() {
        return None;
    }
    Some(if side == "old" { old_pos } else { new_pos })
}

/// One note inside an MR discussion, as `…/merge_requests/<n>/discussions`
/// returns it. `type` is empty for plain notes and "DiffNote" for inline ones;
/// `resolved` is null unless the note is resolvable.
#[derive(Deserialize)]
struct GlabDiscussionNote {
    /// Numeric note id — used as the neutral comment id (stringified). Absent on
    /// no real note, but tolerated per the untrusted-JSON rule.
    #[serde(default)]
    id: u64,
    #[serde(default)]
    system: bool,
    #[serde(default)]
    body: String,
    #[serde(default)]
    author: Option<GlabMrUser>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    resolvable: bool,
    #[serde(default)]
    resolved: Option<bool>,
    #[serde(default)]
    position: Option<GlabNotePosition>,
}

/// A discussion (thread) as the discussions endpoint returns it. `id` is the
/// discussion's (string) id — the resolve/reply endpoints key on it.
#[derive(Deserialize)]
struct GlabDiscussion {
    #[serde(default, deserialize_with = "null_to_default")]
    id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    notes: Vec<GlabDiscussionNote>,
}

/// Maps a discussion note onto the neutral `ExternalReviewItem`, or `None` for a
/// system note (which must never enter the findings pipeline). Positioned (DiffNote)
/// notes become `kind == "inline"` with a path/line; everything else is `"comment"`.
/// `is_bot` is always true but NOT meaningful for GitLab (see the section note — the
/// frontend's `REVIEWER_BOTS` allowlist is the real gate). Per-item: a malformed
/// field falls back to a default rather than sinking the batch.
fn external_item_from_note(n: &GlabDiscussionNote) -> Option<ExternalReviewItem> {
    if n.system {
        return None;
    }
    // A positioned note with a usable path is an inline (line-anchored) finding;
    // fall back to the old_path/old_line side when the new side is absent.
    let position = n.position.as_ref();
    let (path, line) = match position {
        Some(p) if !p.new_path.is_empty() => (p.new_path.clone(), p.new_line.unwrap_or(0)),
        Some(p) if !p.old_path.is_empty() => (p.old_path.clone(), p.old_line.unwrap_or(0)),
        _ => (String::new(), 0),
    };
    let kind = if path.is_empty() { "comment" } else { "inline" };
    // `resolved` is only meaningful when the note is resolvable.
    let is_resolved = n.resolvable && n.resolved == Some(true);
    Some(ExternalReviewItem {
        kind: kind.into(),
        author: n
            .author
            .as_ref()
            .map(|a| a.username.clone())
            .unwrap_or_default(),
        // GitLab REST authors carry no bot flag — a placeholder that keeps the shared
        // shape non-empty; the frontend's `REVIEWER_BOTS` allowlist is the real gate.
        is_bot: true,
        body: n.body.clone(),
        path,
        line,
        // The commit the note was anchored to, when GitLab carries it (diff notes
        // do via `position.head_sha`); "" otherwise — used for staleness.
        commit_sha: position.map(|p| p.head_sha.clone()).unwrap_or_default(),
        // GitLab notes carry no submitted-review state (no APPROVED/CHANGES_REQUESTED
        // review-body concept on the discussions surface).
        state: String::new(),
        is_resolved,
        // GitLab has no per-thread "outdated" flag; staleness is inferred from
        // commit_sha vs head in the frontend.
        is_outdated: false,
        created_at: n.created_at.clone(),
    })
}

/// Maps a page of discussions to neutral review items, dropping system notes and
/// any note that fails to yield an item. Pure — unit-tested directly.
fn external_items_from_discussions(discussions: &[GlabDiscussion]) -> Vec<ExternalReviewItem> {
    discussions
        .iter()
        .flat_map(|d| d.notes.iter())
        .filter_map(external_item_from_note)
        .collect()
}

const DISCUSSIONS_PER_PAGE: usize = 100;
const MAX_DISCUSSION_PAGES: u32 = 5;

/// Fetch an MR's discussions up to five pages, reporting fetch or parse failures
/// alongside the pages read so far; each caller chooses whether to keep them.
/// A full final page signals potentially incomplete discussions.
async fn fetch_mr_discussions(
    repo_path: &str,
    enc: &str,
    number: u64,
) -> (Vec<GlabDiscussion>, AppResult<bool>) {
    mr_discussions_paged(|page| async move {
        let endpoint = format!(
            "projects/{enc}/merge_requests/{number}/discussions?per_page={DISCUSSIONS_PER_PAGE}&page={page}"
        );
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        Ok(out.stdout_lossy())
    })
    .await
}

async fn mr_discussions_paged<F, Fut>(mut fetch_page: F) -> (Vec<GlabDiscussion>, AppResult<bool>)
where
    F: FnMut(u32) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut all: Vec<GlabDiscussion> = Vec::new();
    let mut truncated = false;
    for page in 1..=MAX_DISCUSSION_PAGES {
        let batch: Vec<GlabDiscussion> = match fetch_page(page).await.and_then(|body| {
            serde_json::from_str(&body).map_err(|e| {
                gl_unreadable(
                    "the MR discussions",
                    format!("could not parse discussions: {e}"),
                )
            })
        }) {
            Ok(batch) => batch,
            Err(error) => return (all, Err(error)),
        };
        let done = batch.len() < DISCUSSIONS_PER_PAGE;
        truncated = page == MAX_DISCUSSION_PAGES && !done;
        all.extend(batch);
        if done {
            break;
        }
    }
    (all, Ok(truncated))
}

/// Third-party AI-reviewer findings on a merge request, mapped onto the same neutral
/// shape GitHub uses — every non-system note of the MR's discussions.
pub async fn external_reviews(repo_path: &str, number: u64) -> AppResult<ExternalReviewsOut> {
    let enc = encode_project(&project_path(repo_path).await?);
    let (discussions, outcome) = fetch_mr_discussions(repo_path, &enc, number).await;
    external_reviews_out(&discussions, outcome)
}

/// Callers choose tolerance: external reviews keep parsed pages on later failure,
/// flagged as possibly incomplete; a failure with nothing read stays a hard error.
fn external_reviews_out(
    discussions: &[GlabDiscussion],
    outcome: AppResult<bool>,
) -> AppResult<ExternalReviewsOut> {
    let items_truncated = match outcome {
        Ok(capped) => capped,
        Err(error) if discussions.is_empty() => return Err(error),
        Err(_) => true,
    };
    Ok(ExternalReviewsOut {
        items: external_items_from_discussions(discussions),
        items_truncated,
    })
}

/// File:line-anchored review threads on an MR — positioned diff-note discussions
/// mapped onto `ReviewThreadOut`. A thread is a discussion with at least one
/// non-system positioned note; path/line come from the first such note (see
/// `gl_thread_anchor`), resolution from the first resolvable one (GitLab resolves
/// whole discussions, not individual notes), `start_line` from a multi-line note's
/// `position.line_range` (0 when single-line). GitLab's flat discussions API exposes
/// no per-thread "outdated" bit nor a diff excerpt, so `is_outdated` is always false
/// and `diff_hunk` always empty.
pub async fn review_threads(repo_path: &str, number: u64) -> AppResult<ReviewThreadsOut> {
    let enc = encode_project(&project_path(repo_path).await?);
    let (discussions, outcome) = fetch_mr_discussions(repo_path, &enc, number).await;
    let threads_truncated = outcome?;

    // Resolve the signed-in user once, tolerantly — a failure just hides every
    // comment's edit/delete (drives `viewer_did_author`), it must not fail the read.
    let viewer = current_user_login(repo_path).await;

    let mut threads: Vec<ReviewThreadOut> = Vec::new();
    for d in &discussions {
        // Non-system notes only — a discussion is a thread when it carries at
        // least one positioned (diff-anchored) note.
        let notes: Vec<&GlabDiscussionNote> = d.notes.iter().filter(|n| !n.system).collect();
        let first_positioned = notes.iter().find(|n| n.position.is_some());
        let Some(anchor) = first_positioned else {
            continue;
        };
        let position = anchor.position.as_ref().expect("find matched .is_some()");
        let (path, line, side) = gl_thread_anchor(position);
        // Multi-line diff notes carry a `line_range`; its start line (on the same
        // side we anchored to) is the range's first line. Single-line notes have no
        // range → 0 (the frontend then uses `line` alone).
        let start_line = position
            .line_range
            .as_ref()
            .and_then(|r| r.start.as_ref())
            .and_then(|s| gl_range_ref_line(s, side))
            .unwrap_or(0);
        // GitLab resolves whole discussions; the resolvable notes share one state.
        let is_resolved = notes
            .iter()
            .find(|n| n.resolvable)
            .map(|n| n.resolved == Some(true))
            .unwrap_or(false);
        let comments: Vec<PrThreadOut> = notes
            .iter()
            .map(|n| {
                let (author, author_avatar_url) = n
                    .author
                    .as_ref()
                    .map(|a| (a.username.clone(), a.avatar_url.clone()))
                    .unwrap_or_default();
                PrThreadOut {
                    viewer_did_author: note_authored_by_viewer(&author, viewer.as_deref()),
                    author,
                    author_avatar_url,
                    state: String::new(),
                    body: n.body.clone(),
                    date: n.created_at.clone(),
                    id: n.id.to_string(),
                    url: String::new(),
                    is_minimized: false,
                    minimized_reason: String::new(),
                    // GitLab doesn't model review objects — no owning review id.
                    review_id: String::new(),
                }
            })
            .collect();
        if comments.is_empty() {
            continue;
        }
        threads.push(ReviewThreadOut {
            id: d.id.clone(),
            path,
            line,
            start_line,
            side: side.into(),
            is_resolved,
            // GitLab's flat discussions API has no cheap per-thread "outdated"
            // bit, so this is always false (staleness is inferred elsewhere).
            is_outdated: false,
            // No diff excerpt on the note — the frontend falls back to the MR diff
            // at the anchored line.
            diff_hunk: String::new(),
            // GitLab doesn't model review objects here (pr_view emits no reviews),
            // so there's no owning review id to attach.
            review_id: String::new(),
            comments,
        });
    }
    Ok(ReviewThreadsOut {
        threads,
        threads_truncated,
    })
}

/// Reply in an existing MR discussion (`POST …/discussions/{id}/notes`).
pub async fn reply_thread(
    repo_path: &str,
    number: u64,
    discussion_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a reply is required".into()));
    }
    if discussion_id.is_empty() {
        return Err(AppError::InvalidArgument("a thread id is required".into()));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint =
        format!("projects/{enc}/merge_requests/{number}/discussions/{discussion_id}/notes");
    glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &note_fields(body),
        &[],
        LandedWrite::Posted,
    )
    .await?;
    Ok(())
}

/// Resolve / unresolve an MR discussion (`PUT …/discussions/{id}`, `-f resolved`).
pub async fn resolve_thread(
    repo_path: &str,
    number: u64,
    discussion_id: &str,
    resolved: bool,
) -> AppResult<()> {
    if discussion_id.is_empty() {
        return Err(AppError::InvalidArgument("a thread id is required".into()));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/merge_requests/{number}/discussions/{discussion_id}");
    let resolved_arg = format!("resolved={resolved}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &resolved_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// The MR's `diff_refs` (`base_sha` / `start_sha` / `head_sha`) — the three SHAs a
/// positioned diff note anchors against.
#[derive(Deserialize)]
struct GlabDiffRefs {
    #[serde(default)]
    base_sha: String,
    #[serde(default)]
    start_sha: String,
    #[serde(default)]
    head_sha: String,
}

/// A string that reads as empty when null or not a string.
fn tolerant_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw
        .as_ref()
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string())
}

/// `diff_refs` that are absent, null or not an object read as None. Each sha reads on
/// its own, a missing or non-string one as empty, so a null unused field keeps the rest.
fn tolerant_diff_refs<'de, D>(deserializer: D) -> Result<Option<GlabDiffRefs>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.filter(serde_json::Value::is_object).map(|value| {
        let field = |name: &str| {
            value
                .get(name)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        GlabDiffRefs {
            base_sha: field("base_sha"),
            start_sha: field("start_sha"),
            head_sha: field("head_sha"),
        }
    }))
}

/// Fetch an MR's `diff_refs`. Errors clearly when GitLab omits them (a not-yet-diffable
/// MR), before any write.
async fn mr_diff_refs(repo_path: &str, enc: &str, number: u64) -> AppResult<GlabDiffRefs> {
    #[derive(Deserialize)]
    struct GlabMrDiffRefs {
        #[serde(default)]
        diff_refs: Option<GlabDiffRefs>,
    }
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/merge_requests/{number}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let mr: GlabMrDiffRefs = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the merge request",
            format!("could not parse the GitLab merge request: {e}"),
        )
    })?;
    mr.diff_refs.ok_or_else(|| {
        AppError::Glab("this merge request has no diff refs to anchor a comment against.".into())
    })
}

/// Create a NEW file:line-anchored review thread on an MR (`POST …/discussions` with
/// the nested `position` JSON via `--input -` — flat `-f position[x]=y` is SILENTLY
/// ignored by GitLab). `side` is `"new"`/`"old"` (old → `old_path`/`old_line`).
/// `start_line`, when set and different from `line`, makes it a MULTI-LINE range from
/// the MR's per-file diffs; an unresolvable file or line falls back to line_code-less
/// refs, so the post never fails over line_code. A single-line call sends the
/// identical payload it always has.
#[allow(clippy::too_many_arguments)]
pub async fn thread_create(
    repo_path: &str,
    number: u64,
    path: &str,
    line: u64,
    side: &str,
    start_line: Option<u64>,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    if path.is_empty() {
        return Err(AppError::InvalidArgument("a file path is required".into()));
    }
    if side != "new" && side != "old" {
        return Err(AppError::InvalidArgument(format!("invalid side: {side}")));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let refs = mr_diff_refs(repo_path, &enc, number).await?;
    let mut position = serde_json::json!({
        "base_sha": refs.base_sha,
        "start_sha": refs.start_sha,
        "head_sha": refs.head_sha,
        "position_type": "text",
    });
    if side == "old" {
        position["old_path"] = serde_json::Value::String(path.to_string());
        position["old_line"] = serde_json::Value::from(line);
    } else {
        position["new_path"] = serde_json::Value::String(path.to_string());
        position["new_line"] = serde_json::Value::from(line);
    }
    // Multi-line range: attach `line_range` computed from the MR's per-file diffs.
    if let Some(start) = start_line.filter(|s| *s != line) {
        let changes = fetch_mr_changes(repo_path, &enc, number).await;
        position["line_range"] = gl_range_from_changes(&changes, path, side, start, line);
    }
    let payload = serde_json::json!({ "body": body, "position": position });
    let endpoint = format!("projects/{enc}/merge_requests/{number}/discussions");
    run_glab_ex(
        Some(repo_path),
        &json_body_args("POST", &endpoint),
        Some(&payload.to_string()),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Posted))?;
    Ok(())
}

/// Submit a review on an MR — SEQUENTIAL (GitLab draft notes are invisible until
/// bulk-published, so we stage them, publish, then apply the verdict). The summary
/// (when present) is a plain draft note; each comment is a positioned draft note
/// (nested `position` JSON via `--input -`). Then `draft_notes/bulk_publish`, then
/// the verdict (approve / request-changes reuse the existing fns; comment does
/// nothing extra). Partial failure STOPS at the first error and discloses exactly
/// what landed (never claims success on partial state). Guards run in the dispatch.
pub async fn review_submit(
    repo_path: &str,
    number: u64,
    verdict: &str,
    summary: Option<&str>,
    comments: &[DraftCommentIn],
) -> AppResult<ReviewSubmitOut> {
    let enc = encode_project(&project_path(repo_path).await?);
    let draft_endpoint = format!("projects/{enc}/merge_requests/{number}/draft_notes");
    let total = comments.len() as u32;
    let has_summary = summary.map(str::trim).is_some_and(|s| !s.is_empty());
    // `bulk_publish` on an EMPTY draft set fails with a misleading error, so an
    // approve-only review (no summary, no comments) stages nothing and skips
    // straight to the verdict.
    let staged_any = has_summary || !comments.is_empty();

    // The diff refs anchor every positioned draft note; fetch once (only when there
    // are inline comments — a summary-only review needs no anchoring).
    let refs = if comments.is_empty() {
        None
    } else {
        Some(mr_diff_refs(repo_path, &enc, number).await?)
    };

    // Multi-line ranges need the MR's per-file diffs to compute `line_code`. Fetch
    // ONCE, lazily — only when at least one comment actually carries a range (a
    // `start_line` that differs from its `line`) — and reuse across every ranged
    // comment. Comments without a range keep byte-identical payloads.
    let changes = if comments
        .iter()
        .any(|c| c.start_line.is_some_and(|s| s != c.line))
    {
        Some(fetch_mr_changes(repo_path, &enc, number).await)
    } else {
        None
    };

    // The summary → a plain draft note. Failure here means nothing landed yet.
    // A draft note stays invisible until `bulk_publish`, so its timeout stays bare.
    if let Some(s) = summary.filter(|s| !s.trim().is_empty()) {
        run_glab_ex(
            Some(repo_path),
            &json_body_args("POST", &draft_endpoint),
            Some(&glab_fields_json(&[("note", s.to_string())])),
            &[],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .map_err(|e| {
            AppError::Glab(format!(
                "The review summary couldn't be saved as a draft, so the review was not \
                 submitted: {e}"
            ))
        })?;
    }

    // Each comment → a positioned draft note. Stop at the first failure and disclose.
    for (i, c) in comments.iter().enumerate() {
        let refs = refs.as_ref().expect("refs fetched when comments present");
        let mut position = serde_json::json!({
            "base_sha": refs.base_sha,
            "start_sha": refs.start_sha,
            "head_sha": refs.head_sha,
            "position_type": "text",
        });
        if c.side == "old" {
            position["old_path"] = serde_json::Value::String(c.path.clone());
            position["old_line"] = serde_json::Value::from(c.line);
        } else {
            position["new_path"] = serde_json::Value::String(c.path.clone());
            position["new_line"] = serde_json::Value::from(c.line);
        }
        // Multi-line range: attach `line_range` from the pre-fetched change set.
        if let Some(start) = c.start_line.filter(|s| *s != c.line) {
            let changes = changes.as_deref().unwrap_or(&[]);
            position["line_range"] =
                gl_range_from_changes(changes, &c.path, &c.side, start, c.line);
        }
        let payload = serde_json::json!({ "note": c.body, "position": position });
        if let Err(e) = run_glab_ex(
            Some(repo_path),
            &json_body_args("POST", &draft_endpoint),
            Some(&payload.to_string()),
            &[],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        {
            let (first, rest) = paren_parts(&e);
            return Err(AppError::Glab(format!(
                "Saved {} of {} review comments as drafts before the failure; the review was \
                 not submitted. Check the merge request on GitLab before retrying. ({first}){rest}",
                i, total
            )));
        }
    }

    // Publish all drafts at once — only when something was staged (see `staged_any`).
    // A failure here leaves the drafts staged (invisible); a timeout may have published them.
    if staged_any {
        let publish_endpoint = format!("{draft_endpoint}/bulk_publish");
        run_glab(
            Some(repo_path),
            &["api", "--method", "POST", &publish_endpoint],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .map_err(publish_step_error)?;
    }

    // Apply the verdict. Approve / request-changes reuse the existing fns; comment
    // needs nothing extra. The review CONTENT already published above, so a verdict
    // failure must disclose that — otherwise a retry double-posts every comment.
    let verdict_result = match verdict {
        "approve" => approve_pr(repo_path, number).await,
        "request_changes" => request_changes_mr(repo_path, number, "").await,
        _ => Ok(()),
    };
    if let Err(e) = verdict_result {
        let action = if verdict == "approve" {
            "approve"
        } else {
            "request changes"
        };
        // Only mention what actually landed (an approve-only review published nothing).
        let landed = if staged_any {
            let n = if has_summary { total + 1 } else { total };
            format!(
                "the {n} review note(s) were already posted successfully — do NOT resubmit \
                 them; "
            )
        } else {
            String::new()
        };
        return Err(verdict_step_error(e, action, &landed));
    }

    Ok(ReviewSubmitOut {
        posted: total,
        total,
        verdict_applied: verdict != "comment",
    })
}

/// `review_submit`'s error for a failed publish of the staged draft notes. An unanswered
/// publish may have submitted the review, so it never says it was not (a blind retry would
/// publish every note twice). The publish run is a bare `run_glab`, so its timeout is a plain
/// `Timeout`; the parentheses hold `write_timed_out`'s CLI line read back through
/// `timed_out_cause`, so that line has one spelling. The result stays kind `Glab`.
fn publish_step_error(e: AppError) -> AppError {
    if let AppError::Timeout(seconds) = e {
        let timed_out = crate::forge::write_timed_out("GitLab", LandedWrite::Changed, seconds);
        let cause = crate::forge::timed_out_cause(&timed_out)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return AppError::Glab(format!(
            "GitLab didn't answer in time while publishing the review's draft notes, so the \
             review may or may not have been submitted. Check the merge request on GitLab \
             before retrying.{cause}"
        ));
    }
    let (first, rest) = paren_parts(&e);
    AppError::Glab(format!(
        "The review's draft notes couldn't be published, so the review was not \
         submitted. Check the merge request on GitLab before retrying. ({first}){rest}"
    ))
}

/// `review_submit`'s error for a verdict step that failed after the review posted, with
/// `landed` naming what posted. A timed-out step may have applied the verdict, so it is
/// never told to re-run; the parentheses hold its cause, never its hedge a second time.
/// With nothing landed (a verdict-only review) the timed-out sentence claims no post.
fn verdict_step_error(e: AppError, action: &str, landed: &str) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_)) {
        let cause = crate::forge::timed_out_cause(&e)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        let posted = if landed.is_empty() {
            ""
        } else {
            "The review was posted, but "
        };
        return AppError::Glab(format!(
            "{posted}GitLab didn't answer in time on the {action} step, so \
             it may or may not have gone through: {landed}check the merge request on GitLab \
             before running the {action} action again.{cause}"
        ));
    }
    let (first, rest) = paren_parts(&e);
    AppError::Glab(format!(
        "The review was posted, but the {action} step failed: {landed}only re-run the \
         {action} action on GitLab. ({first}){rest}"
    ))
}

/// The award endpoint for a subject: the issue/MR body (`note_id` None) or one
/// of its notes. `target` is `"issue"` or `"mr"`.
fn award_endpoint(
    enc: &str,
    target: &str,
    number: u64,
    note_id: Option<&str>,
) -> AppResult<String> {
    let seg = match target {
        "issue" => "issues",
        "mr" => "merge_requests",
        other => {
            return Err(AppError::InvalidArgument(format!(
                "unknown reaction target: {other}"
            )));
        }
    };
    Ok(match note_id {
        Some(id) => format!("projects/{enc}/{seg}/{number}/notes/{id}/award_emoji"),
        None => format!("projects/{enc}/{seg}/{number}/award_emoji"),
    })
}

/// Add the viewer's award. A duplicate add (GitLab 404s "has already been
/// taken", validated live) means the state is already what the user wanted —
/// a no-op success, mirroring `remove_reaction`'s missing-award case; erroring
/// would roll back the optimistic chip and toast for nothing.
pub async fn add_reaction(
    repo_path: &str,
    target: &str,
    number: u64,
    note_id: Option<&str>,
    content: &str,
) -> AppResult<()> {
    let award = reaction_to_award(content)?;
    if let Some(id) = note_id {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(AppError::InvalidArgument(format!("invalid note id: {id}")));
        }
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = award_endpoint(&enc, target, number, note_id)?;
    let name_arg = format!("name={award}");
    match glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint, "-f", &name_arg],
        LandedWrite::Changed,
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(AppError::Glab(msg)) if msg.contains("already been taken") => Ok(()),
        Err(e) => Err(e),
    }
}

/// Remove the viewer's award: list the subject's awards, find the viewer's by
/// name, DELETE it by id. A missing award (already removed elsewhere) is a no-op
/// success — the state matches what the user asked for.
pub async fn remove_reaction(
    repo_path: &str,
    target: &str,
    number: u64,
    note_id: Option<&str>,
    content: &str,
) -> AppResult<()> {
    let award = reaction_to_award(content)?;
    if let Some(id) = note_id {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(AppError::InvalidArgument(format!("invalid note id: {id}")));
        }
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = award_endpoint(&enc, target, number, note_id)?;
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("{endpoint}?per_page=100")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let awards: Vec<GlabAward> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("awards", format!("could not parse GitLab awards: {e}")))?;
    let viewer = current_user(repo_path).await?.username;
    let Some(mine) = awards.into_iter().find(|a| {
        a.name == award
            && a.user
                .as_ref()
                .map(|u| u.username == viewer)
                .unwrap_or(false)
    }) else {
        return Ok(());
    };
    let del = format!("{endpoint}/{}", mine.id);
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &del],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Labels & assignees (read + write) ─────────────────────────────────────────
//
// Labels are a SHARED control on issues and MRs (GitHub keys them by node id, GitLab
// by name); issue assignees are a shared issue control. Writes apply a delta for
// labels (`add_labels`/`remove_labels` by name) and a full set for assignees
// (`assignee_ids=<comma-joined ids>`, `=0` clears). GitLab assigns by NUMERIC id, so
// the write resolves usernames→ids from the members list; the `assignee_ids[]=…`
// array form 400s through glab's `-f`, hence the comma form. On the Free tier GitLab
// keeps only the first id (reconciled by refetch). The same PUT works on MRs.

/// The project's labels for the label picker, as neutral `RepoLabel`s. GitLab has no
/// node id for a label (it addresses them by name), so `id` is left empty — the
/// frontend's GitLab path keys the write on the name instead.
pub async fn repo_labels(repo_path: &str) -> AppResult<Vec<RepoLabel>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/labels?per_page=100")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let labels: Vec<GlabLabel> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("labels", format!("could not parse GitLab labels: {e}")))?;
    Ok(labels
        .into_iter()
        .map(|l| RepoLabel {
            id: String::new(),
            name: l.name,
            color: l.color.trim_start_matches('#').to_string(),
            description: l.description,
        })
        .collect())
}

/// A GitLab project member (assignee candidate). `id` is required to SET assignees —
/// GitLab assigns by numeric id, not username, so the write resolves usernames→ids.
#[derive(Deserialize)]
struct GlabMember {
    id: u64,
    username: String,
    /// Profile image; GitLab sends `null` when unset, so coerce to "".
    #[serde(default, deserialize_with = "null_to_default")]
    avatar_url: String,
}

/// The project's members (`members/all` = direct + inherited group members), walked
/// up to `USER_LIST_CEILING`, with the walk's "stopped at the bound" flag.
async fn project_members(repo_path: &str) -> AppResult<(Vec<GlabMember>, bool)> {
    let enc = encode_project(&project_path(repo_path).await?);
    walk_members(|page| {
        let endpoint = member_page_endpoint(&enc, page);
        async move {
            let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
            Ok(out.stdout_lossy())
        }
    })
    .await
}

/// The members walk over `fetch_stdout` (one page's body per call), with one call's
/// `GLAB_NETWORK_TIMEOUT` as the whole walk's budget.
async fn walk_members<F, Fut>(mut fetch_stdout: F) -> AppResult<(Vec<GlabMember>, bool)>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    crate::forge::walk_numbered_pages(
        crate::forge::USER_LIST_PAGE_SIZE,
        crate::forge::USER_LIST_MAX_PAGES,
        GLAB_NETWORK_TIMEOUT,
        |page| {
            let stdout = fetch_stdout(page);
            async move { parse_member_page(&stdout.await?) }
        },
    )
    .await
}

fn member_page_endpoint(enc: &str, page: usize) -> String {
    let per_page = crate::forge::USER_LIST_PAGE_SIZE;
    format!("projects/{enc}/members/all?per_page={per_page}&page={page}")
}

fn parse_member_page(stdout: &str) -> AppResult<Vec<GlabMember>> {
    serde_json::from_str(stdout).map_err(|e| {
        gl_unreadable(
            "project members",
            format!("could not parse GitLab project members: {e}"),
        )
    })
}

/// Resolve assignee usernames to GitLab's numeric ids via the project members.
/// Errors when the members can't be fetched (a 403/timeout must not read as "no
/// match") or when ANY username fails to resolve (naming the misses) — an assignee
/// write must never silently drop someone (fail safe; shared by the set + create
/// paths). A miss is a picker-vs-submit race or a member past the walk's
/// `USER_LIST_CEILING`, which the error then names.
async fn resolve_assignee_ids(repo_path: &str, assignees: &[String]) -> AppResult<Vec<u64>> {
    let enc = encode_project(&project_path(repo_path).await?);
    resolve_assignee_ids_in(repo_path, &enc, assignees).await
}

/// [`resolve_assignee_ids`] against the project `enc` the caller already read, so a
/// create looks its assignees up in the project it writes to.
async fn resolve_assignee_ids_in(
    repo_path: &str,
    enc: &str,
    assignees: &[String],
) -> AppResult<Vec<u64>> {
    let (members, truncated) = walk_members_until_matched(assignees, |page| {
        let endpoint = member_page_endpoint(enc, page);
        async move {
            let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
            Ok(out.stdout_lossy())
        }
    })
    .await?;
    assignee_ids_from(&members, truncated, assignees)
}

/// [`walk_members`] for a write: the same pages, bound and budget, but it stops at the
/// first page after which every name in `wanted` has been read, so a write pays only
/// for the pages its names need. The bool is "stopped at the page bound with a name
/// still unmatched", the one case where the list may hold that name further on.
async fn walk_members_until_matched<F, Fut>(
    wanted: &[String],
    mut fetch_stdout: F,
) -> AppResult<(Vec<GlabMember>, bool)>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut missing: std::collections::HashSet<&str> = wanted.iter().map(String::as_str).collect();
    let start = Instant::now();
    let mut rows = Vec::new();
    for page in 1..=crate::forge::USER_LIST_MAX_PAGES {
        if page > 1 && start.elapsed() >= GLAB_NETWORK_TIMEOUT {
            return Err(AppError::Timeout(GLAB_NETWORK_TIMEOUT.as_secs()));
        }
        let batch = parse_member_page(&fetch_stdout(page).await?)?;
        let full = batch.len() >= crate::forge::USER_LIST_PAGE_SIZE;
        for member in &batch {
            missing.remove(member.username.as_str());
        }
        rows.extend(batch);
        if missing.is_empty() || !full {
            return Ok((rows, false));
        }
    }
    Ok((rows, true))
}

fn assignee_ids_from(
    members: &[GlabMember],
    truncated: bool,
    assignees: &[String],
) -> AppResult<Vec<u64>> {
    let by_name: HashMap<&str, u64> = members
        .iter()
        .map(|m| (m.username.as_str(), m.id))
        .collect();
    let mut ids = Vec::with_capacity(assignees.len());
    let mut missing: Vec<&str> = Vec::new();
    for u in assignees {
        match by_name.get(u.as_str()) {
            Some(id) => ids.push(*id),
            None => missing.push(u.as_str()),
        }
    }
    if !missing.is_empty() {
        let names = missing.join(", ");
        return Err(AppError::Glab(if truncated {
            format!(
                "could not match {names} to GitLab project members; the member list stops at the first {}",
                crate::forge::USER_LIST_CEILING
            )
        } else {
            format!("could not match {names} to GitLab project members")
        }));
    }
    Ok(ids)
}

/// Excludes nobody: the viewer stays assignable, and GitLab tolerates the author as a
/// reviewer. `members/all` can list a user twice (direct + inherited); `build` dedupes.
fn member_list_from(members: Vec<GlabMember>, truncated: bool) -> ForgeUserList {
    let refs = members
        .into_iter()
        .map(|m| ForgeUserRef {
            id: m.username.clone(),
            label: m.username,
            avatar_url: m.avatar_url,
            is_bot: false,
        })
        .collect();
    ForgeUserList::build(refs, "", truncated, crate::forge::USER_LIST_CEILING)
}

/// The project's assignable users (with avatars), mirroring the reviewer candidates.
pub async fn assignable_users(repo_path: &str) -> AppResult<ForgeUserList> {
    let (members, truncated) = project_members(repo_path).await?;
    Ok(member_list_from(members, truncated))
}

/// The reviewer picker's candidates for a GitLab MR: the project members, keyed by
/// username — the same id space the setter resolves and the MR-detail read fills.
/// GitLab tolerates the author as a reviewer, so `number` is unused (no author
/// exclusion, matching the assignee picker).
pub async fn reviewer_candidates(
    repo_path: &str,
    _number: Option<u64>,
) -> AppResult<ForgeUserList> {
    let (members, truncated) = project_members(repo_path).await?;
    Ok(member_list_from(members, truncated))
}

/// Replace an MR's reviewers with `desired` (usernames): resolve username→numeric
/// id via the project members and PUT `reviewer_ids` (empty clears). ⚠ GitLab's
/// Free tier keeps only the FIRST reviewer id (validated in `request_changes_mr`),
/// so a multi-reviewer request silently drops the rest — we re-read and DISCLOSE
/// any dropped reviewer rather than reporting a clean success (Premium keeps all).
pub async fn set_pr_reviewers(repo_path: &str, number: u64, desired: &[String]) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    // A resolution miss errors inside the resolver (fail safe — never a partial set).
    let ids: Vec<u64> = if desired.is_empty() {
        Vec::new()
    } else {
        resolve_assignee_ids(repo_path, desired).await?
    };
    set_mr_reviewer_ids(repo_path, &enc, number, &ids)
        .await
        .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Changed))?;
    if desired.is_empty() {
        return Ok(());
    }
    // Verify the write stuck (the Free single-reviewer tier drops extras).
    let now: std::collections::HashSet<String> = mr_reviewers(repo_path, &enc, number)
        .await?
        .into_iter()
        .filter_map(|r| r.user.map(|u| u.username))
        .collect();
    let dropped: Vec<String> = desired
        .iter()
        .filter(|d| !now.contains(*d))
        .cloned()
        .collect();
    if !dropped.is_empty() {
        return Err(AppError::Glab(format!(
            "GitLab didn't set reviewer(s) {} — this GitLab tier may allow only one \
             reviewer per merge request. Please verify the reviewers on GitLab.",
            dropped.join(", ")
        )));
    }
    Ok(())
}

/// Add/remove labels on an issue or MR by NAME (GitLab's `add_labels`/`remove_labels`
/// delta fields). `target` is `"issue"` or `"mr"`. An empty add+remove is a no-op.
pub async fn edit_labels(
    repo_path: &str,
    target: &str,
    number: u64,
    add: &[String],
    remove: &[String],
) -> AppResult<()> {
    if add.is_empty() && remove.is_empty() {
        return Ok(());
    }
    let path = match target {
        "issue" => "issues",
        "mr" => "merge_requests",
        other => {
            return Err(AppError::InvalidArgument(format!(
                "unknown label target: {other}"
            )));
        }
    };
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/{path}/{number}");
    let add_arg = format!("add_labels={}", add.join(","));
    let remove_arg = format!("remove_labels={}", remove.join(","));
    let mut args = vec!["api", "--method", "PUT", &endpoint];
    if !add.is_empty() {
        args.push("-f");
        args.push(&add_arg);
    }
    if !remove.is_empty() {
        args.push("-f");
        args.push(&remove_arg);
    }
    glab_write(repo_path, &args, LandedWrite::Changed).await?;
    Ok(())
}

/// Set an issue's or MR's assignees to the desired set of usernames — the two
/// endpoints differ only in the path segment. GitLab assigns by numeric id, so
/// resolve usernames→ids from the project members; an empty list clears all
/// assignees (`assignee_ids=0`). A non-empty request that resolves to no known
/// member errors rather than silently clearing.
async fn set_target_assignees(
    repo_path: &str,
    target_segment: &str,
    number: u64,
    assignees: &[String],
) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/{target_segment}/{number}");
    // A resolution miss errors inside the resolver — it must never turn an assign
    // into a partial assign or (worse) a clear.
    let ids: Vec<u64> = if assignees.is_empty() {
        Vec::new()
    } else {
        resolve_assignee_ids(repo_path, assignees).await?
    };
    // `assignee_ids=0` clears; otherwise the comma-joined id list (the `[]` array
    // form 400s through glab's `-f`).
    let value = if ids.is_empty() {
        "0".to_string()
    } else {
        ids.iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",")
    };
    let arg = format!("assignee_ids={value}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Set an issue's assignees (usernames; empty clears).
pub async fn set_issue_assignees(
    repo_path: &str,
    number: u64,
    assignees: &[String],
) -> AppResult<()> {
    set_target_assignees(repo_path, "issues", number, assignees).await
}

/// Set a merge request's assignees (usernames; empty clears). GitLab-only — GitHub
/// PRs have no assignee picker in this app.
pub async fn set_mr_assignees(repo_path: &str, number: u64, assignees: &[String]) -> AppResult<()> {
    set_target_assignees(repo_path, "merge_requests", number, assignees).await
}

// ── Repository actions & publish ──────────────────────────────────────────────
//
// View (web URL), star/unstar, and publishing a local repo to GitLab. Forking stays
// a web link-out for GitLab, and the admin-settings / branch-rule-import
// sub-surfaces stay GitHub-only — the frontend guards those on the provider, not
// just `repo_actions`. Re-starring returns HTTP 304 (treated as already-done).
// `glab repo create <name>` creates the project (visibility / description /
// repeated `-t` topics all land) but does NOT wire a remote — the publish flow adds
// `origin` itself and pushes with the one-shot glab credential helper.

/// The project fields the repo-action reads need.
#[derive(Deserialize)]
struct GlabProjectRef {
    web_url: String,
    http_url_to_repo: String,
}

/// The repo's web URL (project home) for "View on GitLab" — derived from the
/// `origin` remote alone, no `glab` call, so it resolves signed out too (mirrors
/// Bitbucket's `repo_url`, which has always worked this way).
pub async fn repo_url(repo_path: &str) -> AppResult<String> {
    let url =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await?;
    crate::forge::web_repo_url(&url).ok_or_else(|| {
        AppError::Glab("could not determine the repository's web URL from the origin remote".into())
    })
}

/// The project's visibility (`public` / `internal` / `private`, already
/// lowercase from GitLab) plus fork provenance. Reuses the same `projects/{enc}`
/// read the settings fetch uses, with a minimal shape — `forked_from_project` is
/// the upstream project embed GitLab returns for a fork (null otherwise), so
/// fork-ness rides the same round-trip.
#[derive(Deserialize)]
struct GlabProjectVisibility {
    #[serde(default)]
    visibility: String,
    #[serde(default)]
    forked_from_project: Option<GlabForkParent>,
}

/// The `forked_from_project` embed — only its full path is needed for the badge.
#[derive(Deserialize)]
struct GlabForkParent {
    #[serde(default)]
    path_with_namespace: Option<String>,
}

pub async fn repo_visibility(repo_path: &str) -> AppResult<crate::forge::RepoVisibilityRaw> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let p: GlabProjectVisibility = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the project",
            format!("could not parse the GitLab project: {e}"),
        )
    })?;
    let is_fork = p.forked_from_project.is_some();
    let parent = p
        .forked_from_project
        .and_then(|f| f.path_with_namespace)
        .filter(|s| !s.is_empty());
    Ok(crate::forge::RepoVisibilityRaw {
        visibility: p.visibility,
        is_fork,
        parent,
    })
}

/// Remove the project's fork relationship (`DELETE projects/{enc}/fork`). Requires
/// admin or project Owner — a non-Owner's 403 bubbles up as an honest toast. Side
/// effect: any open merge requests from the fork to the source are CLOSED, and stay
/// closed even if the relationship is later re-established.
pub async fn remove_fork_relationship(repo_path: &str) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &format!("projects/{enc}/fork")],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// One of the viewer's starred projects (only the path is needed).
#[derive(Deserialize)]
struct GlabStarredProject {
    path_with_namespace: String,
}

/// Whether the signed-in viewer has starred this project. Reads the VIEWER's
/// starred list filtered by the project name and matches the full path — the
/// project-side starrers list is unusable here (`search` also matches display
/// names and pages at 20, so a common username on a popular repo false-negatives
/// off page one, which the 304-tolerant star write would then turn into a
/// permanently dead button).
pub async fn repo_star_status(repo_path: &str) -> AppResult<bool> {
    let path = project_path(repo_path).await?;
    let me = current_user(repo_path).await?;
    let name = path.rsplit('/').next().unwrap_or(&path);
    // `search` also matches names/descriptions, so walk pages (capped) rather than
    // trust page 1.
    for page in 1..=10u32 {
        let endpoint = format!(
            "users/{}/starred_projects?search={}&per_page=100&page={page}",
            me.id,
            encode_query_value(name)
        );
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        let starred: Vec<GlabStarredProject> =
            serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
                gl_unreadable(
                    "starred projects",
                    format!("could not parse GitLab starred projects: {e}"),
                )
            })?;
        if starred.iter().any(|p| p.path_with_namespace == path) {
            return Ok(true);
        }
        if starred.len() < 100 {
            return Ok(false);
        }
    }
    // >1000 matching starred projects — beyond the cap, report unstarred rather
    // than keep walking (the star write is 304-tolerant either way).
    Ok(false)
}

/// Star or unstar the project. GitLab answers HTTP 304 when the state already
/// matches (validated live) — that's the outcome the user asked for, not an
/// error.
pub async fn repo_set_star(repo_path: &str, starred: bool) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let action = if starred { "star" } else { "unstar" };
    let endpoint = format!("projects/{enc}/{action}");
    match glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(AppError::Glab(msg)) if msg.contains("HTTP 304") => Ok(()),
        Err(e) => Err(e),
    }
}

/// Whether glab is installed + signed in — the "can this machine publish to
/// GitLab?" probe for repos with no hosted remote yet (there's nothing to detect
/// a provider from, so publish targets are asked for explicitly).
pub async fn cli_ready() -> bool {
    if run_glab_raw(None, &["--version"], GLAB_TIMEOUT)
        .await
        .map(|o| o.code == 0)
        .unwrap_or(false)
    {
        run_glab_raw(None, &["auth", "status"], GLAB_TIMEOUT)
            .await
            .map(|o| o.code == 0)
            .unwrap_or(false)
    } else {
        false
    }
}

// A create timeout can leave a project behind; other failures retain their kind.
fn gl_publish_create_error(name: &str, error: AppError) -> AppError {
    match error {
        AppError::Timeout(seconds) => AppError::Glab(format!(
            "GitLab CLI timed out after {seconds}s.\nThe GitLab project {name} may have been created before publishing failed. \
             Check your GitLab projects before retrying."
        )),
        other => other,
    }
}

/// The manual recovery a post-create failure hands the user, shared so every arm
/// below the create states the same one.
fn gl_created_project_hint(owner: &str, name: &str) -> String {
    format!(
        "the project WAS created at {owner}/{name} on GitLab — add it as a remote and \
         push manually, or delete it there and retry"
    )
}

/// Both callers run after creation, so every variant becomes Glab to put that
/// fact on line one, including git's remote-add failures. Unit variants cannot
/// carry it; only the label changes, while Display preserves the original detail.
fn gl_created_project_error(hint: &str, error: AppError) -> AppError {
    AppError::Glab(gl_error_message(
        &format!("Publishing didn't finish, but {hint}."),
        error.to_string(),
    ))
}

/// The created fact must ride line one, before parse detail, for the toast headline.
fn gl_created_project_unreadable(hint: &str, detail: String) -> AppError {
    AppError::Glab(gl_error_message(
        &format!("Couldn't read the new project back, but {hint}."),
        detail,
    ))
}

/// A publishing refusal at the push is the one push failure a retry can't get past, so it
/// leads with the project left behind (origin is wired by then); every other push error
/// passes through bare, since the Push button recovers it.
fn gl_publish_push_error(path: &str, error: AppError) -> AppError {
    if !crate::git::remote::is_publishing_refusal(&error) {
        return error;
    }
    AppError::Glab(gl_error_message(
        &format!(
            "Publishing didn't finish, but the project WAS created at {path} on GitLab and \
             added as the origin remote."
        ),
        error.to_string(),
    ))
}

/// Publish a local repo to GitLab: create the project (in the user's namespace),
/// add it as `origin`, and push the current branch with the one-shot glab
/// credential helper. Returns the project's web URL. GitLab has no homepage
/// field, and publishing into a group isn't wired yet — the dialog says so.
pub async fn publish_repo(
    state: &AppState,
    repo_path: &str,
    name: &str,
    private: bool,
    description: &str,
    topics: &[String],
) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a project name is required".into(),
        ));
    }
    if name.contains('/') {
        return Err(AppError::InvalidArgument(
            "Publishing into a GitLab group isn't supported yet — use a plain \
             project name (it lands in your namespace)."
                .into(),
        ));
    }
    let description = description.trim();
    // glab treats a lone "-" description as "open an editor" — never from an app.
    if description == "-" {
        return Err(AppError::InvalidArgument("invalid description".into()));
    }

    // Every local precondition is checked BEFORE the mutating create — a guard
    // that fires after it would strand an orphaned GitLab project whose name
    // then blocks every retry with "has already been taken".
    let branch = crate::git::remote::publish_branch(repo_path).await?;
    // An origin remote may have appeared since the UI's (cached) no-origin check.
    crate::git::remote::refuse_existing_origin(repo_path).await?;
    let me = current_user(repo_path).await?;

    let visibility = if private { "--private" } else { "--public" };
    let mut args: Vec<&str> = vec!["repo", "create", name, visibility];
    if !description.is_empty() {
        args.push("-d");
        args.push(description);
    }
    for topic in topics {
        // Topics are lowercased [a-z0-9-] upstream; skip anything flag-shaped.
        if !topic.is_empty() && !topic.starts_with('-') {
            args.push("-t");
            args.push(topic);
        }
    }
    let project_path = format!("{}/{name}", me.username);
    run_glab(Some(repo_path), &args, GLAB_NETWORK_TIMEOUT)
        .await
        .map_err(|e| gl_publish_create_error(&project_path, e))?;

    // The project now exists — from here on, any failure must SAY so, or a
    // retry (which re-creates) reads as an inexplicable "name already taken".
    let created_hint = gl_created_project_hint(&me.username, name);

    // `glab repo create` does not wire a remote (validated live) — resolve the
    // created project's URLs and do it ourselves, then push the current branch.
    let enc = encode_project(&project_path);
    let out = match run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    {
        Ok(out) => out,
        Err(e) => return Err(gl_created_project_error(&created_hint, e)),
    };
    let project: GlabProjectRef = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_created_project_unreadable(
            &created_hint,
            format!("could not parse the created project: {e}"),
        )
    })?;

    // The URL is API JSON, so it takes the validated add like any user-typed one.
    if let Err(e) = crate::git::remote::git_remote_add_core(
        state,
        repo_path.to_string(),
        "origin".into(),
        project.http_url_to_repo.clone(),
    )
    .await
    {
        // Line 1 already names the manual next step; a retry would re-create the project.
        let e = crate::git::remote::with_busy_tail(e, "the 'origin' remote wasn't added.");
        return Err(gl_created_project_error(&created_hint, e));
    }

    // A push failure after this point self-recovers: origin exists, so the repo
    // flips GitLab-ready and the normal Push button takes over. A publishing refusal
    // is the exception, disclosed under the created project, since a retry can't pass it.
    // A plain-http instance can only get inert `credential.https://…` entries, so skip
    // the injection — and with it a hard `GlabNotFound` that would block the push for
    // nothing. The https path keeps `?`: glab got us this far, so its absence is real.
    let config = if crate::forge::is_https_remote(&project.http_url_to_repo) {
        clone_credential_config(&project.http_url_to_repo).await?
    } else {
        Vec::new()
    };
    let mut push_args: Vec<&str> = Vec::new();
    for entry in &config {
        push_args.push("-c");
        push_args.push(entry);
    }
    let spec = crate::git::remote::publish_refspec(&branch);
    push_args.extend(["push", "-u", "origin", &spec]);
    // The NETWORK domain: a transfer runs for minutes on a large branch, and the
    // working-tree lock must stay free for staging and commits meanwhile. Empty
    // `cred` because `push_args` already carries the `-c` entries — that also keeps
    // the ambient-auth retry (gated on a non-empty slice) off.
    crate::git::remote::run_git_mutating_with_creds_for_branch(
        state,
        repo_path,
        &[],
        &push_args,
        crate::git::runner::NETWORK_TIMEOUT,
        &branch,
    )
    .await
    .map_err(|e| gl_publish_push_error(&project_path, e))?;

    Ok(project.web_url)
}

// ── Issues & merge requests (create) ──────────────────────────────────────────
//
// Both creates POST through `glab api` and return the same neutral `PrRef` the
// GitHub creates return, so the dialogs stay provider-agnostic. Issue create takes
// `labels=<csv>` (names), `assignee_ids=<csv>` (numeric ids resolved from
// usernames) and `milestone_id=<global id>`; MR create takes
// source/target/title/description, with **draft = the `Draft:` title prefix**
// (GitLab has no draft field on create — the response then carries `draft: true`).
// A created issue's `web_url` comes back in GitLab's newer `/-/work_items/<iid>` form.

/// The created issue's or MR's `iid` and `web_url`, each read on its own (0 and "" when
/// absent). An empty reply is created with both unknown; a reply that isn't JSON is the
/// `created_reply` error, since the item may exist but nothing proves it.
fn created_ref(stdout: &str, noun: &str, after_push: bool) -> AppResult<PrRef> {
    let reply = crate::forge::created_reply(stdout, Provider::GitLab, noun, after_push)?;
    Ok(PrRef {
        number: reply
            .get("iid")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0),
        url: reply
            .get("web_url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

/// Create an issue with optional labels (by name), assignees (by username —
/// resolved to GitLab's numeric ids via the project members, erroring rather than
/// silently dropping when none resolve), and milestone (by GLOBAL milestone id,
/// as `list_milestones` returns; validated live). GitHub's org issue type has no
/// GitLab analogue (the dialog hides that picker).
pub async fn create_issue(
    repo_path: &str,
    title: &str,
    body: &str,
    labels: &[String],
    assignees: &[String],
    milestone: Option<u64>,
) -> AppResult<PrRef> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "an issue title is required".into(),
        ));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let ids = create_assignee_ids(repo_path, &enc, assignees).await?;
    create_issue_in(repo_path, &enc, title, body, labels, &ids, milestone).await
}

/// Full resolution against the project `enc` or error, never a silently reduced set; no
/// assignees reads nothing.
pub(crate) async fn create_assignee_ids(
    repo_path: &str,
    enc: &str,
    assignees: &[String],
) -> AppResult<Vec<u64>> {
    if assignees.is_empty() {
        return Ok(Vec::new());
    }
    resolve_assignee_ids_in(repo_path, enc, assignees).await
}

/// [`create_issue`]'s POST into the project `enc` with assignee ids already resolved, so
/// an attached create decides both before its uploads. The title is checked by the caller.
pub(crate) async fn create_issue_in(
    repo_path: &str,
    enc: &str,
    title: &str,
    body: &str,
    labels: &[String],
    ids: &[u64],
    milestone: Option<u64>,
) -> AppResult<PrRef> {
    let title = title.trim();
    let endpoint = format!("projects/{enc}/issues");
    let fields = create_issue_fields(title, body, labels, ids, milestone);
    let out = glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &fields,
        &[],
        LandedWrite::Created("issue"),
    )
    .await?;
    created_ref(&out.stdout_lossy(), "issue", false)
}

/// Push `head` to origin, then open a merge request from `head` into `base`.
/// The push injects glab's token as a one-shot git credential helper (the same
/// trick as `forge_clone`) — git alone 401s on a private GitLab remote because
/// glab's token isn't in git's credential store.
#[allow(clippy::too_many_arguments)]
pub async fn create_mr(
    state: &AppState,
    repo_path: &str,
    base: &str,
    head: &str,
    title: &str,
    body: &str,
    draft: bool,
    labels: &[String],
    assignees: &[String],
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<PrRef> {
    for b in [base, head] {
        // The shared ref validator (empty / leading `-` / refspec metacharacters);
        // remapped so this surface keeps its own wording.
        crate::git::branches::validate_ref_name(b)
            .map_err(|_| AppError::InvalidArgument(format!("invalid branch: {b}")))?;
    }
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument("an MR title is required".into()));
    }
    let staged = glab_attach_checks(body, attachments, false).await?;

    // Every read the create needs runs before the push, so a miss pushes nothing; only the
    // uploads re-check their staged files after it. This one `origin` read fixes the project
    // path the glab endpoints use and the push credentials; glab's host routing and the push
    // still resolve `origin` on their own.
    let origin =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await?;
    // Same http gate as `publish_repo`: inert entries aren't worth a hard `GlabNotFound`.
    let config = if crate::forge::is_https_remote(&origin) {
        clone_credential_config(&origin).await?
    } else {
        Vec::new()
    };
    let enc = encode_project(&project_path_from_url(&origin)?);
    let assignee_ids = create_assignee_ids(repo_path, &enc, assignees).await?;
    // GitLab drafts are the `Draft:` title prefix (no field on create).
    let full_title = if draft && !title.to_ascii_lowercase().starts_with("draft:") {
        format!("Draft: {title}")
    } else {
        title.to_string()
    };

    // An MR needs the branch on the remote first.
    let mut push_args: Vec<&str> = Vec::new();
    for entry in &config {
        push_args.push("-c");
        push_args.push(entry);
    }
    let spec = crate::git::remote::publish_refspec(head);
    push_args.extend(["push", "-u", "origin", &spec]);
    refuse_moved_origin(repo_path, &origin).await?;
    // NETWORK domain (see `publish_repo`'s push): the `-c` entries ride `push_args`,
    // so the empty `cred` slice changes neither the command nor the ambient retry.
    crate::git::remote::run_git_mutating_with_creds_for_branch(
        state,
        repo_path,
        &[],
        &push_args,
        crate::git::runner::NETWORK_TIMEOUT,
        head,
    )
    .await?;

    // Uploads run after the push, so a failed push uploads nothing; a refused image
    // leaves the branch pushed, and the error says so.
    let body = match &staged {
        Some(s) => upload_and_rewrite(repo_path, &enc, body, s, UploadVerb::AfterPush)
            .await
            .map_err(mr_post_error)?,
        None => body.to_string(),
    };
    let endpoint = format!("projects/{enc}/merge_requests");
    let fields = create_mr_fields(head, base, &full_title, &body, labels, &assignee_ids);
    let out = glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &fields,
        &[],
        LandedWrite::CreatedAfterPush("merge request"),
    )
    .await
    .map_err(mr_post_error)?;
    // An unread reply keeps the staged images, as a timed-out POST does.
    let created = created_ref(&out.stdout_lossy(), "merge request", true)?;
    if let Some(s) = &staged {
        crate::attachments::release_posted(s, &[]).await;
    }
    Ok(created)
}

/// `create_mr`'s Err after the push (an upload or the POST), led by the push fact so a
/// retry needn't re-push. Only the POST passes a timeout (its may-have-landed sentence) or a
/// missing glab through: `glab_upload` makes every run error an `upload_refusal`, so an
/// upload's error always takes the lead. The frontend keys on the lead
/// (`BRANCH_PUSHED_FAILED_LEAD`); keep in step.
fn mr_post_error(e: AppError) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_) | AppError::GlabNotFound) {
        return e;
    }
    let detail = crate::forge::error_detail(e);
    AppError::Glab(format!(
        "The branch was pushed, but creating the merge request failed: {detail}"
    ))
}

/// `create_mr`'s refusal when `origin` no longer reads as the URL its project and push
/// credentials came from.
const MOVED_ORIGIN_REFUSAL: &str = "The origin remote doesn't match the one this merge request was prepared for, so nothing was pushed. Try again.";

/// `fresh` is the same `origin` as `captured`: the raw URLs, trimmed, are equal. A project
/// path compare would pass a host or scheme change that the push credentials depend on.
fn origin_unchanged(captured: &str, fresh: &str) -> bool {
    captured.trim() == fresh.trim()
}

/// Refuses the create when an uncached read of `origin` differs from `captured` (the
/// remote-URL cache could answer with the capture itself), dropping the cached URL so a
/// retry reads the new one. A failed or timed-out read reports "nothing was pushed" under
/// kind `glab`, so it never reads as a failed push. It narrows the window to the push's lock
/// wait and git's own read of `origin`, and cannot close it.
async fn refuse_moved_origin(repo_path: &str, captured: &str) -> AppResult<()> {
    let out = crate::git::runner::run_git(
        Some(repo_path),
        &["remote", "get-url", "origin"],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    .map_err(|e| {
        let detail = crate::forge::error_detail(e);
        AppError::Glab(format!(
            "Couldn't read the origin remote, so nothing was pushed: {detail}"
        ))
    })?;
    if origin_unchanged(captured, &out.stdout_lossy()) {
        return Ok(());
    }
    crate::git::remote::invalidate_remote_url_cache(repo_path, "origin");
    Err(AppError::Glab(MOVED_ORIGIN_REFUSAL.into()))
}

// ── Pipelines (CI, read) ──────────────────────────────────────────────────────
//
// GitLab pipelines map onto the neutral `WorkflowRun`/`RunDetail`/`RunJob` the
// GitHub Actions panels render. Two model gaps we bridge: GitLab has ONE `status`
// per pipeline/job where GitHub splits lifecycle from result (`map_ci_status`
// collapses one onto both); and GitLab is pipeline → jobs with no per-job steps via
// the API, so GitLab jobs map to neutral jobs with an empty `steps` list (logs are
// per-job, `/jobs/<id>/trace`). GitLab's retry restarts failed+canceled jobs only —
// there is no "re-run all" on an existing pipeline, so that control stays
// GitHub-only in the UI.

/// Failed-step logs can run to many MB; keep the tail (failures land at the end).
const CI_RUN_LOG_CAP: usize = 200_000;
/// Tighter per-job cap (a job log is also fed to the AI debugger).
const CI_JOB_LOG_CAP: usize = 60_000;

/// Collapse GitLab's single pipeline/job `status` onto GitHub's two-field model:
/// `(lifecycle status, conclusion)`. A run/job is "active" while `status` isn't
/// `"completed"`, so anything still in flight maps to a non-completed lifecycle and
/// an empty conclusion; finished states carry their result in `conclusion`.
fn map_ci_status(s: &str) -> (String, String) {
    let (status, conclusion) = match s {
        "success" => ("completed", "success"),
        "failed" => ("completed", "failure"),
        "canceled" | "cancelled" => ("completed", "cancelled"),
        "skipped" => ("completed", "skipped"),
        // A pipeline blocked on a manual job — closest neutral is "needs a human".
        "manual" => ("completed", "action_required"),
        "running" => ("in_progress", ""),
        "pending" => ("pending", ""),
        "created" | "preparing" => ("queued", ""),
        "waiting_for_resource" | "scheduled" | "waiting_for_callback" => ("waiting", ""),
        // Canceling must stay active so polling reaches the final canceled state.
        "canceling" => ("in_progress", ""),
        // Unknown/new GitLab state — treat as finished-neutral rather than guess.
        _ => ("completed", ""),
    };
    (status.to_string(), conclusion.to_string())
}

/// Map a GitLab job `status` onto the check-status vocabulary the PR-view rollup
/// keys on (`ChecksRollup.checkPresentation`, matched uppercased). `SKIPPED` is its
/// own muted bucket; everything unrecognized or in flight → PENDING, and `manual`
/// stays pending because it's blocked on a human, not skipped. Pure (unit-tested).
fn map_job_check_status(status: &str) -> String {
    match status {
        "success" => "SUCCESS",
        "failed" => "FAILURE",
        "canceled" | "cancelled" => "CANCELLED",
        "skipped" => "SKIPPED",
        // Anything else (running / pending / manual / created / a new state) →
        // the frontend's pending bucket.
        _ => "PENDING",
    }
    .to_string()
}

/// Failed or capped job reads leave checks unknown; consumers must not present
/// the list as complete. Cross-project checks omit action ids because those routes
/// use the target project; same-project ids are strings to preserve JS precision.
async fn pipeline_checks(
    repo_path: &str,
    enc: &str,
    pipeline_id: u64,
    cross_project_id: Option<u64>,
) -> AppResult<(Vec<PrCheckOut>, bool)> {
    let cross_project = cross_project_id.map(|id| id.to_string());
    let project = cross_project.as_deref().unwrap_or(enc);
    let (jobs, more_pages) = pipeline_jobs(repo_path, project, pipeline_id).await?;
    Ok((
        pipeline_checks_from(jobs, pipeline_id, cross_project_id.is_some()),
        more_pages,
    ))
}

fn pipeline_checks_from(
    jobs: Vec<GlabJob>,
    pipeline_id: u64,
    cross_project: bool,
) -> Vec<PrCheckOut> {
    let run_id = (!cross_project).then(|| pipeline_id.to_string());
    jobs.into_iter()
        .map(|j| PrCheckOut {
            name: j.name,
            status: map_job_check_status(&j.status),
            details_url: Some(j.web_url).filter(|u| !u.is_empty()),
            run_id: run_id.clone(),
            job_id: (!cross_project).then(|| j.id.to_string()),
            started_at: Some(j.started_at).filter(|s| !s.is_empty()),
            completed_at: Some(j.finished_at).filter(|s| !s.is_empty()),
            workflow: None,
        })
        .collect()
}

/// GitLab's pipeline `source` → a short label for the run's "workflow" slot
/// (GitLab has no per-workflow name; the whole `.gitlab-ci.yml` is the pipeline).
fn friendly_source(source: &str) -> String {
    match source {
        "push" => "Push",
        "web" => "Manual",
        "schedule" => "Schedule",
        "merge_request_event" => "Merge request",
        "trigger" => "Trigger",
        "pipeline" => "Multi-project",
        "api" => "API",
        "external" | "external_pull_request_event" => "External",
        "" => "Pipeline",
        other => other,
    }
    .to_string()
}

/// Keep at most `cap` bytes, preferring the tail (CI failures land at the end), on
/// a char boundary. Mirrors the GitHub log commands' truncation.
fn tail_cap(text: String, cap: usize) -> String {
    if text.len() <= cap {
        return text;
    }
    let mut start = text.len() - cap;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…(earlier output truncated)\n{}", &text[start..])
}

/// Clean a GitLab job trace into the plain text the log viewer expects: drop
/// GitLab's `section_start/end:<ts>:<name>` fold markers, ANSI CSI escapes, and
/// carriage returns — runner-formatting noise the GitHub `--log` path never emits.
fn clean_trace(raw: &str) -> String {
    // 1. Drop the markers FIRST, while the CR GitLab puts after the section name
    //    still delimits it from the visible content. (Stripping CRs first would
    //    fuse `…:prepare` into the following `Preparing…` and eat real output.)
    let mut without_markers = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(idx) = rest.find("section_") {
        without_markers.push_str(&rest[..idx]);
        let tail = &rest[idx..];
        let prefix = if tail.starts_with("section_start:") {
            "section_start:"
        } else if tail.starts_with("section_end:") {
            "section_end:"
        } else {
            // A "section_" that isn't a marker — keep it and move past.
            without_markers.push_str("section_");
            rest = &tail["section_".len()..];
            continue;
        };
        // Skip the prefix, the timestamp digits, ':' and the section name (which
        // ends at the CR before the content — non-`[A-Za-z0-9_.-]`).
        let after = &tail[prefix.len()..];
        let digits_end = after
            .char_indices()
            .find(|(_, ch)| !ch.is_ascii_digit())
            .map_or(after.len(), |(i, _)| i);
        let named = after[digits_end..]
            .strip_prefix(':')
            .unwrap_or(&after[digits_end..]);
        let name_end = named
            .char_indices()
            .find(|(_, ch)| !(ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-' || *ch == '.'))
            .map_or(named.len(), |(i, _)| i);
        rest = &named[name_end..];
    }
    without_markers.push_str(rest);

    // 2. Strip ANSI CSI escapes (ESC `[` … final byte 0x40–0x7E) and carriage returns.
    let mut out = String::with_capacity(without_markers.len());
    let mut it = without_markers.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                for n in it.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&n) {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        out.push(c);
    }
    out
}

/// A GitLab pipeline as `glab api …/pipelines` returns it (list + detail core).
#[derive(Deserialize)]
struct GlabPipeline {
    id: u64,
    #[serde(default)]
    iid: u64,
    #[serde(default)]
    sha: String,
    #[serde(rename = "ref", default)]
    git_ref: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    web_url: String,
    // GitLab 15.5+ pipeline name (from `workflow:name:`); usually absent.
    #[serde(default)]
    name: Option<String>,
}

fn from_glab_pipeline(p: GlabPipeline) -> WorkflowRun {
    let (status, conclusion) = map_ci_status(&p.status);
    let workflow_name = friendly_source(&p.source);
    let name = p.name.unwrap_or_default();
    let display_title = if name.is_empty() {
        format!("Pipeline #{}", p.iid)
    } else {
        name
    };
    WorkflowRun {
        id: p.id,
        number: p.iid,
        display_title,
        status,
        conclusion,
        workflow_name,
        // GitLab has no per-workflow entity; pipelines are re-run by their own id.
        workflow_database_id: 0,
        head_branch: p.git_ref,
        event: p.source,
        // GitLab's LIST payload has no per-run start time (only the detail
        // does), so created_at stands in for both — the Insights duration trend
        // (created → updated) then includes queue time, a slight overstatement
        // that's still an honest trend. Never leave it empty: the chart filters
        // on startedAt and would silently drop every GitLab pipeline.
        created_at: p.created_at.clone(),
        started_at: p.created_at,
        updated_at: p.updated_at,
        url: p.web_url,
        head_sha: p.sha,
        // The list payload carries no user.
        actor: None,
    }
}

/// The commit a job ran against — its title gives the pipeline detail a real header.
#[derive(Deserialize)]
struct GlabJobCommit {
    #[serde(default)]
    title: String,
}

/// One job as `glab api …/pipelines/<id>/jobs` returns it.
#[derive(Deserialize)]
struct GlabJob {
    id: u64,
    #[serde(default)]
    status: String,
    #[serde(default)]
    name: String,
    // GitLab sends `null` for a not-yet-started/finished job — absorb it.
    #[serde(default, deserialize_with = "null_to_default")]
    started_at: String,
    #[serde(default, deserialize_with = "null_to_default")]
    finished_at: String,
    #[serde(default)]
    web_url: String,
    #[serde(default)]
    commit: Option<GlabJobCommit>,
}

fn from_glab_job(j: GlabJob) -> RunJob {
    let (status, conclusion) = map_ci_status(&j.status);
    RunJob {
        id: j.id,
        name: j.name,
        status,
        conclusion,
        started_at: j.started_at,
        completed_at: j.finished_at,
        url: j.web_url,
        // GitLab exposes no per-job steps via the API — the job is the leaf unit.
        steps: Vec::new(),
        // GitLab job logs are addressed by the numeric job id, not a log ref.
        log_ref: None,
    }
}

/// GitLab has no per-workflow entity, so a workflow facet is refused before any
/// network rather than answered with every pipeline.
fn refuse_workflow_facet(filters: &RunFilters) -> AppResult<()> {
    if filters.workflow_id.is_some() {
        return Err(AppError::InvalidArgument(
            "GitLab pipelines have no workflow filter".into(),
        ));
    }
    Ok(())
}

/// One page of pipelines for this repo, newest first; optionally narrowed by
/// `filters` (event → `source`, actor → `username`). `page` is 1-based.
///
/// `total_count` stays `None`: GitLab reports totals in response HEADERS
/// (`X-Total`), and `glab api` hands back only the body. `has_more` is therefore a
/// full-page heuristic — worst case the user gets one more fetch that returns
/// nothing and ends paging there.
pub async fn run_page(
    repo_path: &str,
    limit: u32,
    page: u32,
    filters: RunFilters,
) -> AppResult<CiRunPage> {
    refuse_workflow_facet(&filters)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let per_page = limit.clamp(1, 100);
    let page = page.max(1);
    let mut endpoint = format!("projects/{enc}/pipelines?per_page={per_page}&page={page}");
    // Percent-encode every value: a query-significant char (`&`, `#`, `?`, `=`, `%`)
    // would otherwise corrupt the query and silently return the wrong (unfiltered)
    // pipeline set. `%2F` for `/` is accepted by GitLab's `ref`.
    for (key, value) in [
        ("ref", &filters.branch),
        ("source", &filters.event),
        ("status", &filters.status),
        ("username", &filters.actor),
    ] {
        if let Some(v) = value.as_deref().filter(|s| !s.is_empty()) {
            endpoint.push_str(&format!("&{key}={}", encode_query_value(v)));
        }
    }
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let pipelines: Vec<GlabPipeline> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "pipelines",
            format!("could not parse GitLab pipelines: {e}"),
        )
    })?;
    let has_more = pipelines.len() == per_page as usize;
    Ok(CiRunPage {
        runs: pipelines.into_iter().map(from_glab_pipeline).collect(),
        total_count: None,
        has_more,
    })
}

/// Recent pipelines for this repo, newest first; optionally scoped to one branch —
/// the first page of [`run_page`].
pub async fn list_runs(
    repo_path: &str,
    limit: u32,
    branch: Option<String>,
) -> AppResult<Vec<WorkflowRun>> {
    let filters = RunFilters {
        branch,
        ..Default::default()
    };
    Ok(run_page(repo_path, limit, 1, filters).await?.runs)
}

/// One pipeline with its jobs, mapped onto `RunDetail` (jobs have empty `steps`).
pub async fn view_run(repo_path: &str, run_id: u64) -> AppResult<RunDetail> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/pipelines/{run_id}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let p: GlabPipeline = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the pipeline",
            format!("could not parse GitLab pipeline: {e}"),
        )
    })?;

    // Jobs — GitLab returns newest-first; reverse to execution order (stage order),
    // matching how view_pr reorders commits oldest-first.
    let (mut jobs, _more_pages) = pipeline_jobs(repo_path, &enc, run_id).await?;
    jobs.reverse();

    // Prefer the commit subject (free, from the jobs) for the header; else the
    // pipeline name; else a stable "#iid".
    let commit_title = jobs
        .iter()
        .find_map(|j| j.commit.as_ref())
        .map(|c| c.title.clone())
        .filter(|t| !t.is_empty());
    let name = p.name.clone().unwrap_or_default();
    let display_title = commit_title
        .or_else(|| (!name.is_empty()).then_some(name))
        .unwrap_or_else(|| format!("Pipeline #{}", p.iid));

    let (status, conclusion) = map_ci_status(&p.status);
    let workflow_name = friendly_source(&p.source);
    Ok(RunDetail {
        id: p.id,
        number: p.iid,
        display_title,
        status,
        conclusion,
        workflow_name,
        head_branch: p.git_ref,
        event: p.source,
        created_at: p.created_at,
        url: p.web_url,
        head_sha: p.sha,
        jobs: jobs.into_iter().map(from_glab_job).collect(),
    })
}

/// A pipeline's jobs-list body, strictly: an unreadable body is an error, so no
/// caller can mistake it for a pipeline with no jobs. Pure — unit-tested.
fn pipeline_jobs_from(body: &str) -> AppResult<Vec<GlabJob>> {
    serde_json::from_str(body).map_err(|e| {
        gl_unreadable(
            "the pipeline's jobs",
            format!("could not parse GitLab pipeline jobs: {e}"),
        )
    })
}

/// GitLab caps a list page at 100.
const JOBS_PER_PAGE: usize = 100;
/// A fan-out pipeline's jobs can run past one page; three pages covers realistic
/// pipelines without an unbounded walk on a pathological one.
const MAX_JOB_PAGES: u32 = 3;

/// Every job of a pipeline in `project` (encoded path or numeric id), up to
/// [`MAX_JOB_PAGES`], in GitLab's newest-first order.
async fn pipeline_jobs(
    repo_path: &str,
    project: &str,
    pipeline_id: u64,
) -> AppResult<(Vec<GlabJob>, bool)> {
    pipeline_jobs_paged(|page| async move {
        let endpoint = format!(
            "projects/{project}/pipelines/{pipeline_id}/jobs?per_page={JOBS_PER_PAGE}&page={page}"
        );
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        Ok(out.stdout_lossy())
    })
    .await
}

/// Fetch or parse failures fail the whole read. A full final page at
/// [`MAX_JOB_PAGES`] sets `more_pages`: a heuristic with a false positive when the
/// total is exactly `JOBS_PER_PAGE * MAX_JOB_PAGES`. Newest jobs are retained.
async fn pipeline_jobs_paged<F, Fut>(mut fetch_page: F) -> AppResult<(Vec<GlabJob>, bool)>
where
    F: FnMut(u32) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut jobs = Vec::new();
    let mut more_pages = false;
    for page in 1..=MAX_JOB_PAGES {
        let batch = pipeline_jobs_from(&fetch_page(page).await?)?;
        let done = batch.len() < JOBS_PER_PAGE;
        more_pages = page == MAX_JOB_PAGES && batch.len() == JOBS_PER_PAGE;
        jobs.extend(batch);
        if done {
            break;
        }
    }
    Ok((jobs, more_pages))
}

/// One job's log (`/jobs/<id>/trace`), cleaned of ANSI + section markers, tail-capped.
pub async fn job_logs(repo_path: &str, job_id: u64) -> AppResult<String> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/jobs/{job_id}/trace")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let text = clean_trace(&out.stdout_lossy());
    let text = if text.trim().is_empty() {
        "This job produced no log output.".to_string()
    } else {
        text
    };
    Ok(tail_cap(text, CI_JOB_LOG_CAP))
}

fn pipeline_jobs_read_limit() -> usize {
    JOBS_PER_PAGE * MAX_JOB_PAGES as usize
}

fn no_failed_jobs_message(more_pages: bool) -> String {
    if more_pages {
        format!(
            "No failed jobs in the newest {} jobs checked; \
             the pipeline may have more.",
            pipeline_jobs_read_limit()
        )
    } else {
        "No failed jobs in this pipeline.".to_string()
    }
}

/// Append after tail-capping so the pagination limit remains visible.
fn append_jobs_read_limit(mut text: String, more_pages: bool) -> String {
    if more_pages {
        text.push_str(&format!(
            "\nThis pipeline may have more jobs than the newest {} checked.",
            pipeline_jobs_read_limit()
        ));
    }
    text
}

/// The failed jobs' logs for a pipeline, concatenated — GitLab's analogue of
/// `gh run view --log-failed` (which GitLab has no single endpoint for).
pub async fn run_failed_logs(repo_path: &str, run_id: u64) -> AppResult<String> {
    let enc = encode_project(&project_path(repo_path).await?);
    // A failed jobs read is an error, never "no failed jobs": the empty arm below
    // is a claim about the pipeline, and the frontend keeps cached logs on Err.
    let (jobs, more_pages) = pipeline_jobs(repo_path, &enc, run_id).await?;
    let failed: Vec<&GlabJob> = jobs.iter().filter(|j| j.status == "failed").collect();
    if failed.is_empty() {
        return Ok(no_failed_jobs_message(more_pages));
    }
    let mut text = String::new();
    let mut succeeded = 0;
    let mut last_failure = None;
    let mut failed_sections = Vec::new();
    for (index, job) in failed.iter().enumerate() {
        if text.len() > CI_RUN_LOG_CAP {
            text.push_str(&format!(
                "({} more failed jobs not shown)\n",
                failed.len() - index
            ));
            break;
        }
        let trace = run_glab(
            Some(repo_path),
            &["api", &format!("projects/{enc}/jobs/{}/trace", job.id)],
            GLAB_NETWORK_TIMEOUT,
        )
        .await
        .map(|o| clean_trace(&o.stdout_lossy()));
        let section_start = text.len();
        text.push_str(&format!("===== {} =====\n", job.name));
        match trace {
            Ok(trace) => {
                succeeded += 1;
                text.push_str(if trace.trim().is_empty() {
                    "This job produced no log output."
                } else {
                    trace.trim_end()
                });
                text.push_str("\n\n");
            }
            Err(e) => {
                last_failure = Some(e);
                text.push_str("(couldn't fetch this job's log)\n\n");
                failed_sections.push(section_start..text.len());
            }
        }
    }
    let text = failed_logs_outcome(
        text,
        succeeded,
        last_failure,
        &failed_sections,
        CI_RUN_LOG_CAP,
    )?;
    Ok(append_jobs_read_limit(text, more_pages))
}

fn failed_logs_outcome(
    text: String,
    succeeded: usize,
    last_failure: Option<AppError>,
    failed_sections: &[std::ops::Range<usize>],
    cap: usize,
) -> AppResult<String> {
    let text = crate::github::pr::ci_list_outcome(text, succeeded, last_failure)?;
    let mut start = text.len().saturating_sub(cap);
    let mut notices = String::new();
    // Failure notices survive tail truncation in job order, even when the cut
    // crosses a notice. The byte cap applies to log output, not these notices.
    for section in failed_sections {
        if section.start < start {
            notices.push_str(&text[section.clone()]);
            start = start.max(section.end);
        }
    }
    if start == notices.len() {
        // Notices exactly cover [0, start), so no real output was dropped and no marker is needed.
        notices.push_str(&text[start..]);
    } else {
        let remaining = text.len() - start;
        notices.push_str(&tail_cap(text, remaining));
    }
    Ok(notices)
}

/// Retry a pipeline (`run_id` = the global pipeline id the runs list carries).
/// GitLab restarts the failed + canceled jobs — the analogue of GitHub's "re-run
/// failed jobs" (see the section note).
pub async fn retry_run(repo_path: &str, run_id: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/pipelines/{run_id}/retry");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Cancel an in-flight pipeline. (GitLab treats cancel on an already-finished
/// pipeline as a no-op 200, so a stale view can't error here.)
pub async fn cancel_run(repo_path: &str, run_id: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/pipelines/{run_id}/cancel");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Play (start) a manual CI job — a pipeline job configured `when: manual`. The
/// job id is GitLab's global job id (from the run's job list), not an iid. A
/// non-manual (already-started) job → HTTP 400 "Unplayable Job", which `run_glab`
/// surfaces as an error (glab exits non-zero), so no body-sniffing is needed.
pub async fn play_job(repo_path: &str, job_id: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/jobs/{job_id}/play");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Retry a finished job only; GitLab mints a new job id for the attempt.
/// A rejected retry surfaces as glab's own error.
pub async fn retry_job(repo_path: &str, job_id: u64) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/jobs/{job_id}/retry");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// A key for a variable passed when running a pipeline manually — it becomes an
/// environment variable in the jobs, so `[A-Za-z_][A-Za-z0-9_]*` (no leading
/// digit). [`validate_variable_key`] shares the charset but guards the stored
/// project CI/CD variables, permits a leading digit, and caps length — that
/// difference is why the two aren't folded.
fn valid_pipeline_variable_key(k: &str) -> bool {
    !k.is_empty()
        && !k.starts_with(|c: char| c.is_ascii_digit())
        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The manual-pipeline body. `variables[]` is a nested array, the shape flat
/// `-f` fields can't express — which is why this request goes over stdin.
fn pipeline_body(git_ref: &str, vars: Vec<serde_json::Value>) -> serde_json::Value {
    serde_json::json!({ "ref": git_ref, "variables": vars })
}

/// Manually run a new pipeline on a ref — GitLab's analogue of a workflow
/// dispatch. `variables` POST as the REST `variables[]` array over stdin, so a
/// value a user typed never reaches argv (nor any flag-encoding rules).
pub async fn run_pipeline(
    repo_path: &str,
    git_ref: &str,
    variables: &HashMap<String, String>,
) -> AppResult<()> {
    if git_ref.is_empty() || git_ref.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid ref: {git_ref}")));
    }
    let mut vars = Vec::with_capacity(variables.len());
    for (k, v) in variables {
        if !valid_pipeline_variable_key(k) {
            return Err(AppError::InvalidArgument(format!(
                "invalid variable name: {k} (letters, digits and _ only)"
            )));
        }
        vars.push(serde_json::json!({ "key": k, "value": v }));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/pipeline");
    let body = pipeline_body(git_ref, vars);
    run_glab_ex(
        Some(repo_path),
        &json_body_args("POST", &endpoint),
        Some(&body.to_string()),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Created("pipeline")))?;
    Ok(())
}

// ── Releases (read) ───────────────────────────────────────────────────────────
//
// GitLab releases map onto the neutral `ReleaseInfo`/`ReleaseDetails` the GitHub
// Tags panel renders. Model gaps: GitLab has no draft or prerelease (both map to
// `false`); no per-release "latest" flag — the list comes back `released_at`-desc, so
// we mark the newest non-upcoming one; the release web URL is `_links.self`, not a
// top-level `web_url`; and assets are `links` (named URLs, no size/downloads) plus
// auto-generated source archives — we surface only the user `links`, mirroring `gh`,
// with size/downloads 0 so the UI renders plain external links. The GitHub-only
// draft / prerelease / latest toggles are dropped by the forge dispatch before
// reaching the writes at the end of this section.

#[derive(Deserialize)]
struct GlabReleaseAuthor {
    #[serde(default)]
    username: String,
}

/// One user-attached release asset link (`assets.links[]`). GitLab also returns
/// `direct_asset_url` (resolves through the project) — prefer it over the raw `url`.
#[derive(Deserialize)]
struct GlabReleaseLink {
    #[serde(default)]
    name: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    direct_asset_url: String,
}

#[derive(Deserialize, Default)]
struct GlabReleaseAssets {
    #[serde(default, deserialize_with = "null_to_default")]
    links: Vec<GlabReleaseLink>,
}

/// The `_links` block — we only need the release's own web URL (`self`).
#[derive(Deserialize, Default)]
struct GlabReleaseSelfLink {
    #[serde(rename = "self", default)]
    self_url: String,
}

/// A release as `glab api …/releases[/<tag>]` returns it (list + detail share one
/// shape). `description` is the markdown body; `released_at` is the publish time.
#[derive(Deserialize)]
struct GlabRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    description: String,
    #[serde(default)]
    released_at: String,
    #[serde(default)]
    created_at: String,
    /// A release scheduled for a future `released_at` (GitLab's nearest thing to an
    /// unpublished state); it's still listed, and is never the "latest".
    #[serde(default)]
    upcoming_release: bool,
    #[serde(default)]
    author: Option<GlabReleaseAuthor>,
    #[serde(default, deserialize_with = "null_to_default")]
    assets: GlabReleaseAssets,
    #[serde(rename = "_links", default, deserialize_with = "null_to_default")]
    links: GlabReleaseSelfLink,
}

fn from_glab_release_link(l: GlabReleaseLink) -> ReleaseAsset {
    ReleaseAsset {
        name: l.name,
        // GitLab asset links carry no size or download count.
        size: 0,
        download_count: 0,
        url: if l.direct_asset_url.is_empty() {
            l.url
        } else {
            l.direct_asset_url
        },
    }
}

/// The release's publish time — `released_at`, falling back to `created_at`.
fn release_published_at(r: &GlabRelease) -> String {
    if r.released_at.is_empty() {
        r.created_at.clone()
    } else {
        r.released_at.clone()
    }
}

/// Map a GitLab release onto the neutral list-row `ReleaseInfo`. `is_latest` is
/// decided by the caller (the newest non-upcoming release) since GitLab has no
/// per-release latest flag.
fn release_info(r: &GlabRelease, is_latest: bool) -> ReleaseInfo {
    ReleaseInfo {
        tag_name: r.tag_name.clone(),
        name: r.name.clone(),
        // GitLab has neither draft nor prerelease releases.
        is_draft: false,
        is_prerelease: false,
        is_latest,
        published_at: release_published_at(r),
    }
}

/// Mark the newest non-upcoming release "latest" (the list is `released_at`-desc);
/// every other row, and any upcoming one, stays non-latest.
fn releases_to_infos(releases: &[GlabRelease]) -> Vec<ReleaseInfo> {
    let latest_idx = releases.iter().position(|r| !r.upcoming_release);
    releases
        .iter()
        .enumerate()
        .map(|(i, r)| release_info(r, Some(i) == latest_idx))
        .collect()
}

/// Map a GitLab release onto the neutral detail `ReleaseDetails`.
fn release_details(r: GlabRelease) -> ReleaseDetails {
    let published_at = release_published_at(&r);
    ReleaseDetails {
        tag_name: r.tag_name,
        name: r.name,
        body: r.description,
        author: r.author.map(|a| a.username).unwrap_or_default(),
        published_at,
        is_draft: false,
        is_prerelease: false,
        // GitLab releases have no GitHub-style "target commitish" the read view acts
        // on (the tag's commit is implicit); leave empty (display-only on GitHub).
        target_commitish: String::new(),
        url: r.links.self_url,
        assets: r
            .assets
            .links
            .into_iter()
            .map(from_glab_release_link)
            .collect(),
    }
}

/// The repo's releases for the Tags panel (newest first), capped at 100 to match
/// the GitHub path (`gh release list --limit 100`).
pub async fn list_releases(repo_path: &str) -> AppResult<Vec<ReleaseInfo>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/releases?per_page=100")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let releases: Vec<GlabRelease> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("releases", format!("could not parse GitLab releases: {e}")))?;
    Ok(releases_to_infos(&releases))
}

/// Full read view of one release, by its tag, mapped onto `ReleaseDetails`.
pub async fn view_release(repo_path: &str, tag: &str) -> AppResult<ReleaseDetails> {
    if tag.is_empty() {
        return Err(AppError::InvalidArgument("a tag is required".into()));
    }
    crate::git::ops::validate_tag_name(tag)?;
    let enc = encode_project(&project_path(repo_path).await?);
    // The tag is a single path segment — percent-encode it so a `/` in a tag like
    // `release/1.0` (or any query-significant byte) can't break the endpoint path.
    let enc_tag = encode_query_value(tag);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/releases/{enc_tag}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let r: GlabRelease = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the release",
            format!("could not parse GitLab release: {e}"),
        )
    })?;
    Ok(release_details(r))
}

/// Publish a release; returns its web URL (`_links.self`). `target` is the ref to
/// create the tag from when the tag doesn't exist yet — the dialog only sends it
/// for a brand-new tag, and GitLab requires it then (a clear server error surfaces
/// if it's missing). Empty title/notes are simply omitted, mirroring the gh path.
pub async fn create_release(
    repo_path: &str,
    tag: &str,
    title: &str,
    notes: &str,
    target: &str,
) -> AppResult<String> {
    crate::git::ops::validate_tag_name(tag)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/releases");
    let out = glab_write_fields(
        repo_path,
        "POST",
        &endpoint,
        &release_create_fields(tag, target, title, notes),
        &[],
        LandedWrite::Created("release"),
    )
    .await?;
    created_release_url(&out.stdout_lossy())
}

/// A created release's `_links.self`, or "" when an empty or JSON reply doesn't carry it;
/// a reply that isn't JSON is the `created_reply` error, since the release may exist but
/// nothing proves it.
fn created_release_url(stdout: &str) -> AppResult<String> {
    let reply = crate::forge::created_reply(stdout, Provider::GitLab, "release", false)?;
    Ok(reply
        .pointer("/_links/self")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string())
}

/// Edit a release's title and/or notes. Empty fields are left unchanged, except that
/// `clear_notes` with empty notes empties them (as on the gh path); with nothing to
/// send it's a no-op.
pub async fn edit_release(
    repo_path: &str,
    tag: &str,
    title: &str,
    notes: &str,
    clear_notes: bool,
) -> AppResult<()> {
    if tag.is_empty() {
        return Err(AppError::InvalidArgument("a tag is required".into()));
    }
    crate::git::ops::validate_tag_name(tag)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let enc_tag = encode_query_value(tag);
    let endpoint = format!("projects/{enc}/releases/{enc_tag}");
    let fields = release_edit_fields(title, notes, clear_notes);
    if fields.is_empty() {
        return Ok(());
    }
    glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &fields,
        &[],
        LandedWrite::Saved("release"),
    )
    .await?;
    Ok(())
}

/// Delete a release; `cleanup_tag` also deletes the git tag afterwards (mirroring
/// `gh release delete --cleanup-tag` — GitLab's release delete never touches the tag).
pub async fn delete_release(repo_path: &str, tag: &str, cleanup_tag: bool) -> AppResult<()> {
    if tag.is_empty() {
        return Err(AppError::InvalidArgument("a tag is required".into()));
    }
    crate::git::ops::validate_tag_name(tag)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let enc_tag = encode_query_value(tag);
    let endpoint = format!("projects/{enc}/releases/{enc_tag}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    if cleanup_tag {
        let tag_endpoint = format!("projects/{enc}/repository/tags/{enc_tag}");
        glab_write(
            repo_path,
            &["api", "--method", "DELETE", &tag_endpoint],
            LandedWrite::Changed,
        )
        .await?;
    }
    Ok(())
}

/// Upload a file as a release asset via `glab release upload` — it uploads to the
/// project and attaches an asset link named after the file, with a direct download
/// URL. glab parses `#` in the file argument as its display-name separator
/// (`file#name#type`), so a `#`-bearing path can't be passed unambiguously — reject
/// it rather than upload under a mangled name.
pub async fn upload_release_asset(repo_path: &str, tag: &str, file_path: &str) -> AppResult<()> {
    crate::git::ops::validate_tag_name(tag)?;
    if file_path.is_empty() || file_path.starts_with('-') {
        return Err(AppError::InvalidArgument("a file is required".into()));
    }
    if file_path.contains('#') {
        return Err(AppError::InvalidArgument(
            "GitLab uploads can't handle a '#' in the file path — rename or move the file first."
                .into(),
        ));
    }
    glab_write(
        repo_path,
        &["release", "upload", tag, file_path],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Delete a release asset link by its display name. GitLab keys links by a
/// server-side id, so resolve the name against the release's links first; a
/// missing name errors (the view may be stale) rather than deleting the wrong link.
pub async fn delete_release_asset(repo_path: &str, tag: &str, asset_name: &str) -> AppResult<()> {
    #[derive(Deserialize)]
    struct Link {
        id: u64,
        #[serde(default)]
        name: String,
    }
    if tag.is_empty() {
        return Err(AppError::InvalidArgument("a tag is required".into()));
    }
    crate::git::ops::validate_tag_name(tag)?;
    if asset_name.is_empty() {
        return Err(AppError::InvalidArgument(
            "an asset name is required".into(),
        ));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let enc_tag = encode_query_value(tag);
    let list_endpoint = format!("projects/{enc}/releases/{enc_tag}/assets/links");
    let out = run_glab(
        Some(repo_path),
        &["api", &list_endpoint],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let links: Vec<Link> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "release assets",
            format!("could not parse GitLab release assets: {e}"),
        )
    })?;
    let link = links
        .into_iter()
        .find(|l| l.name == asset_name)
        .ok_or_else(|| AppError::Glab(format!("no release asset named {asset_name}")))?;
    let del_endpoint = format!("projects/{enc}/releases/{enc_tag}/assets/links/{}", link.id);
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &del_endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Repository settings & lifecycle ──────────────────────────────────────────
//
// The project-settings surface (`GET/PUT projects/:id` + the lifecycle endpoints).
// GitLab's settings model differs from GitHub's where it matters — per-feature
// ACCESS LEVELS (enabled/private/disabled) instead of has_* booleans, one
// `merge_method` enum instead of three allow-flags, a `squash_option` enum — so it
// travels as its own `GitLabRepoSettings` shape and the frontend renders a
// GitLab-shaped General section rather than a lossy mapping onto the GitHub types.
// The lifecycle actions DO share GitHub's parameter shapes and dispatch behind
// neutral `forge_repo_*` commands.

/// The viewer's effective access to this project, from `permissions` on the
/// project read: the max of the direct project grant and the inherited group
/// grant. 40 = Maintainer (can edit settings), 50 = Owner (can transfer /
/// delete / archive).
#[derive(Deserialize)]
struct GlabPermissions {
    #[serde(default, deserialize_with = "null_to_default")]
    project_access: Option<GlabAccessLevel>,
    #[serde(default, deserialize_with = "null_to_default")]
    group_access: Option<GlabAccessLevel>,
}

#[derive(Deserialize, Default)]
struct GlabAccessLevel {
    #[serde(default)]
    access_level: u8,
}

#[derive(Deserialize)]
struct GlabProjectPermissions {
    #[serde(default, deserialize_with = "null_to_default")]
    permissions: Option<GlabPermissions>,
}

/// The viewer's effective access level, plus why the membership fallback
/// couldn't answer when it failed. An unanswered fallback makes `level` a FLOOR
/// (the fallback only ever raises it), never a denial.
struct EffectiveAccess {
    level: u8,
    ambiguous: Option<String>,
}

/// Access uncertainty is rendered as plain text; omit AppError summaries and
/// flatten multiline CLI details before they enter the wire field.
fn access_error_detail(error: &AppError) -> String {
    let message = error.to_string();
    let detail = if message.starts_with("Couldn't read ") {
        message
            .split_once('\n')
            .map_or(message.as_str(), |(_, detail)| detail)
    } else {
        &message
    };
    detail.lines().collect::<Vec<_>>().join(" ")
}

/// The viewer's access level from the effective-membership endpoint:
/// `Ok(Some(level))` when it answered, `Ok(None)` on a 404 (GitLab saying the
/// viewer is genuinely not a member), `Err(reason)` when it couldn't answer.
async fn membership_access_level(repo_path: &str, enc: &str) -> Result<Option<u8>, String> {
    let user = current_user(repo_path).await.map_err(|e| {
        format!(
            "could not identify the signed-in GitLab user: {}",
            access_error_detail(&e),
        )
    })?;
    let endpoint = format!("projects/{enc}/members/all/{}", user.id);
    let out = run_glab_raw(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            format!(
                "could not read GitLab project membership: {}",
                access_error_detail(&e),
            )
        })?;
    if out.code != 0 {
        let stdout = out.stdout_lossy();
        if glab_output_is_404(&out.stderr, &stdout) {
            return Ok(None);
        }
        let msg = out.stderr.trim();
        return Err(if msg.is_empty() {
            format!(
                "glab exited with code {} reading project membership",
                out.code
            )
        } else {
            msg.lines().collect::<Vec<_>>().join(" ")
        });
    }
    serde_json::from_str::<GlabAccessLevel>(&out.stdout_lossy())
        .map(|m| Some(m.access_level))
        .map_err(|e| format!("could not parse GitLab project membership: {e}"))
}

/// The viewer's effective access level on the project (0 when they have none) —
/// the shared resolution behind the admin and write-access probes. `enc` is the
/// already-encoded project id, so a caller that needs the raw path doesn't
/// resolve it twice.
async fn effective_access_level(repo_path: &str, enc: &str) -> AppResult<EffectiveAccess> {
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let p: GlabProjectPermissions = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the project",
            format!("could not parse the GitLab project: {e}"),
        )
    })?;
    let mut level = p
        .permissions
        .map(|perms| {
            let project = perms.project_access.map_or(0, |a| a.access_level);
            let group = perms.group_access.map_or(0, |a| a.access_level);
            project.max(group)
        })
        .unwrap_or(0);
    // `permissions` only reflects a direct project/namespace-group grant —
    // access inherited from an ancestor group or an invited group reads as
    // null/null. Before concluding the viewer can't manage, ask the
    // effective-membership endpoint (a 404 there = genuinely not a member).
    let mut ambiguous = None;
    if level < 40 {
        match membership_access_level(repo_path, enc).await {
            Ok(Some(inherited)) => level = level.max(inherited),
            Ok(None) => {}
            Err(reason) => ambiguous = Some(reason),
        }
    }
    Ok(EffectiveAccess { level, ambiguous })
}

/// Whether the signed-in viewer can manage this project's settings
/// (Maintainer+) and whether they hold the Owner-only lifecycle powers. An
/// unanswered membership fallback reads as "not a member" here, as it always has.
pub async fn repo_admin(repo_path: &str) -> AppResult<(bool, bool)> {
    let enc = encode_project(&project_path(repo_path).await?);
    let level = effective_access_level(repo_path, &enc).await?.level;
    Ok((level >= 40, level >= 50))
}

/// A GitLab access level → `(can push, can triage, role label)`. Pure. Developer
/// (30) is the first level that can push and Reporter (20) the first that manages
/// issue/MR metadata; levels the app doesn't name (0 = none, 5 = minimal access,
/// any future tier) carry no label.
fn write_access_from_level(level: u8) -> (bool, bool, Option<String>) {
    let role = match level {
        50 => Some("owner"),
        40 => Some("maintainer"),
        30 => Some("developer"),
        20 => Some("reporter"),
        10 => Some("guest"),
        _ => None,
    };
    (level >= 30, level >= 20, role.map(str::to_string))
}

/// The write-access answer a resolved level implies. Pure; `repo` is left `None`
/// because the caller resolves that identity asynchronously.
///
/// An unanswered membership fallback leaves the level a FLOOR, so a threshold it
/// already clears stays affirmative while the ones it doesn't become unknown.
/// The tier label survives only alongside a granted push, and even then the
/// floor can understate it — nothing gates on the label.
fn write_access_fields(level: u8, ambiguous: Option<String>) -> crate::forge::ForgeRepoWriteAccess {
    let (can_push, can_triage, role) = write_access_from_level(level);
    let resolved = ambiguous.is_none();
    crate::forge::ForgeRepoWriteAccess {
        can_push: (can_push || resolved).then_some(can_push),
        can_triage: (can_triage || resolved).then_some(can_triage),
        role: if can_push || resolved { role } else { None },
        repo: None,
        unknown_reason: if can_push { None } else { ambiguous },
    }
}

/// Whether the signed-in viewer can push to this project — the write twin of
/// [`repo_admin`]. A resolved level is an affirmative answer even at 0 (the
/// endpoints replied), and a failed project read propagates as an error rather
/// than a guessed `false`.
pub async fn repo_write_access(repo_path: &str) -> AppResult<crate::forge::ForgeRepoWriteAccess> {
    let path = project_path(repo_path).await?;
    let access = effective_access_level(repo_path, &encode_project(&path)).await?;
    Ok(crate::forge::ForgeRepoWriteAccess {
        repo: Some(path),
        ..write_access_fields(access.level, access.ambiguous)
    })
}

/// The GitLab project settings the app manages, as the frontend consumes them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabRepoSettings {
    pub description: Option<String>,
    pub topics: Vec<String>,
    pub default_branch: Option<String>,
    /// "private" / "internal" / "public" (read-only here; changed in Danger zone).
    pub visibility: String,
    pub web_url: String,
    /// The full path ("group/name") — the Danger-zone confirm phrase.
    pub full_name: String,
    /// The URL slug (what a rename edits).
    pub path: String,
    /// The display name.
    pub name: String,
    pub archived: bool,
    /// Feature access levels: "enabled" / "private" (members only) / "disabled".
    pub issues_access_level: String,
    pub merge_requests_access_level: String,
    pub wiki_access_level: String,
    pub snippets_access_level: String,
    pub forking_access_level: String,
    /// "merge" / "rebase_merge" (semi-linear) / "ff".
    pub merge_method: String,
    /// "never" / "always" / "default_on" / "default_off".
    pub squash_option: String,
    pub remove_source_branch_after_merge: bool,
    pub only_allow_merge_if_pipeline_succeeds: bool,
    pub only_allow_merge_if_all_discussions_are_resolved: bool,
}

/// The raw project read for the settings surface. Optional scalars ride
/// `null_to_default` — GitLab nulls fields (e.g. `remove_source_branch_after_merge`)
/// rather than omitting them.
#[derive(Deserialize)]
struct GlabProjectSettings {
    #[serde(default, deserialize_with = "null_to_default")]
    description: String,
    #[serde(default, deserialize_with = "null_to_default")]
    topics: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    default_branch: String,
    #[serde(default, deserialize_with = "null_to_default")]
    visibility: String,
    #[serde(default, deserialize_with = "null_to_default")]
    web_url: String,
    #[serde(default, deserialize_with = "null_to_default")]
    path_with_namespace: String,
    #[serde(default, deserialize_with = "null_to_default")]
    path: String,
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    archived: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    issues_access_level: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_requests_access_level: String,
    #[serde(default, deserialize_with = "null_to_default")]
    wiki_access_level: String,
    #[serde(default, deserialize_with = "null_to_default")]
    snippets_access_level: String,
    #[serde(default, deserialize_with = "null_to_default")]
    forking_access_level: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_method: String,
    #[serde(default, deserialize_with = "null_to_default")]
    squash_option: String,
    #[serde(default, deserialize_with = "null_to_default")]
    remove_source_branch_after_merge: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    only_allow_merge_if_pipeline_succeeds: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    only_allow_merge_if_all_discussions_are_resolved: bool,
}

fn settings_from_project(p: GlabProjectSettings) -> GitLabRepoSettings {
    GitLabRepoSettings {
        description: (!p.description.is_empty()).then_some(p.description),
        topics: p.topics,
        default_branch: (!p.default_branch.is_empty()).then_some(p.default_branch),
        visibility: p.visibility,
        web_url: p.web_url,
        full_name: p.path_with_namespace,
        path: p.path,
        name: p.name,
        archived: p.archived,
        issues_access_level: p.issues_access_level,
        merge_requests_access_level: p.merge_requests_access_level,
        wiki_access_level: p.wiki_access_level,
        snippets_access_level: p.snippets_access_level,
        forking_access_level: p.forking_access_level,
        merge_method: p.merge_method,
        squash_option: p.squash_option,
        remove_source_branch_after_merge: p.remove_source_branch_after_merge,
        only_allow_merge_if_pipeline_succeeds: p.only_allow_merge_if_pipeline_succeeds,
        only_allow_merge_if_all_discussions_are_resolved: p
            .only_allow_merge_if_all_discussions_are_resolved,
    }
}

pub async fn repo_settings(repo_path: &str) -> AppResult<GitLabRepoSettings> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let p: GlabProjectSettings = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the project",
            format!("could not parse the GitLab project: {e}"),
        )
    })?;
    Ok(settings_from_project(p))
}

/// The settings the frontend sends back (everything the form manages).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabRepoSettingsInput {
    pub description: String,
    pub topics: Vec<String>,
    pub default_branch: Option<String>,
    pub issues_access_level: String,
    pub merge_requests_access_level: String,
    pub wiki_access_level: String,
    pub snippets_access_level: String,
    pub forking_access_level: String,
    pub merge_method: String,
    pub squash_option: String,
    pub remove_source_branch_after_merge: bool,
    pub only_allow_merge_if_pipeline_succeeds: bool,
    pub only_allow_merge_if_all_discussions_are_resolved: bool,
}

const ACCESS_LEVELS: [&str; 3] = ["enabled", "private", "disabled"];
const MERGE_METHODS: [&str; 3] = ["merge", "rebase_merge", "ff"];
const SQUASH_OPTIONS: [&str; 4] = ["never", "always", "default_on", "default_off"];

/// Batch-save the managed settings via one `PUT projects/:id` (topics ride the
/// same PUT as a comma-joined list — validated live). Enum fields are checked
/// here so a UI regression can't send GitLab a 400 with a cryptic message.
pub async fn update_repo_settings(
    repo_path: &str,
    input: GitLabRepoSettingsInput,
) -> AppResult<GitLabRepoSettings> {
    for (field, value, allowed) in [
        ("issues", &input.issues_access_level, &ACCESS_LEVELS[..]),
        (
            "merge requests",
            &input.merge_requests_access_level,
            &ACCESS_LEVELS[..],
        ),
        ("wiki", &input.wiki_access_level, &ACCESS_LEVELS[..]),
        ("snippets", &input.snippets_access_level, &ACCESS_LEVELS[..]),
        ("forking", &input.forking_access_level, &ACCESS_LEVELS[..]),
        ("merge method", &input.merge_method, &MERGE_METHODS[..]),
        ("squash option", &input.squash_option, &SQUASH_OPTIONS[..]),
    ] {
        if !allowed.contains(&value.as_str()) {
            return Err(AppError::InvalidArgument(format!(
                "invalid {field} setting: {value}"
            )));
        }
    }
    // GitLab topics may contain spaces; only commas separate them.
    if input.topics.iter().any(|t| t.contains(',')) {
        return Err(AppError::InvalidArgument(
            "topics must not contain commas".into(),
        ));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}");
    let out = glab_write_fields(
        repo_path,
        "PUT",
        &endpoint,
        &repo_settings_fields(&input),
        &[],
        LandedWrite::Saved("project settings"),
    )
    .await?;
    let p: GlabProjectSettings = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the updated project",
            format!("could not parse the updated project: {e}"),
        )
    })?;
    Ok(settings_from_project(p))
}

/// Preserve the origin's transport and authority verbatim, including self-hosted
/// hosts, credentials and ports. An unparseable origin must be left alone.
fn rewritten_origin_url(old_url: &str, new_project_path: &str) -> Option<String> {
    let old_url = old_url.trim();
    if old_url.chars().any(|c| c.is_whitespace() || c.is_control())
        || old_url.contains(['?', '#', '\\'])
    {
        return None;
    }
    let path = if let Some((_, rest)) = old_url.split_once("://") {
        let (authority, path) = rest.split_once('/')?;
        if authority.is_empty() {
            return None;
        }
        let parsed = tauri::Url::parse(old_url).ok()?;
        parsed.host_str()?;
        path
    } else {
        let rest = match old_url.split_once('@') {
            Some((user, rest)) if !user.is_empty() && !user.contains(['/', ':']) => rest,
            Some(_) => return None,
            None => old_url,
        };
        let (host, path) = if rest.starts_with('[') {
            let (host, path) = rest.split_once("]:")?;
            (format!("{host}]"), path)
        } else {
            let (host, path) = rest.split_once(':')?;
            (host.to_string(), path)
        };
        if !crate::forge::is_safe_authority(&host.replace('_', "-")) {
            return None;
        }
        path
    };
    let prefix = &old_url[..old_url.len() - path.len()];
    let path = path.strip_suffix('/').unwrap_or(path);
    if path
        .strip_suffix(".git")
        .unwrap_or(path)
        .trim_matches('/')
        .is_empty()
    {
        return None;
    }
    let suffix = if path.ends_with(".git") { ".git" } else { "" };
    Some(format!("{prefix}{new_project_path}{suffix}"))
}

fn displayed_origin_url(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let Some((_, host)) = authority.rsplit_once('@') else {
        return url.to_string();
    };
    let slash = if rest.contains('/') { "/" } else { "" };
    format!("{scheme}://{host}{slash}{path}")
}

fn exact_value_pattern(value: &str) -> String {
    let mut pattern = String::from("^");
    for c in value.chars() {
        if matches!(
            c,
            '^' | '.' | '[' | '$' | '(' | ')' | '|' | '*' | '+' | '?' | '{' | '\\'
        ) {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('$');
    pattern
}

fn origin_url_after(old_url: &str, old_path: &str, new_path: &str) -> Option<String> {
    // An insteadOf alias may supply part of the expanded project path.
    // Only replace the stored path when it already names that whole project.
    if crate::forge::remote_path(old_url).as_deref() != Some(old_path) {
        return None;
    }
    rewritten_origin_url(old_url, new_path).filter(|url| url != old_url.trim())
}

struct ProjectOrigin {
    stored_url: String,
    expanded_url: String,
    path: String,
}

#[derive(Clone, Copy)]
enum OriginMove {
    Rename,
    Transfer,
}

impl OriginMove {
    fn verb(self) -> &'static str {
        match self {
            Self::Rename => "Renamed",
            Self::Transfer => "Transferred",
        }
    }

    fn action(self) -> &'static str {
        match self {
            Self::Rename => "rename",
            Self::Transfer => "transfer",
        }
    }
}

fn first_stored_origin_url(output: &str) -> Option<&str> {
    output.lines().map(str::trim).find(|line| !line.is_empty())
}

async fn stored_origin_url(repo_path: &str) -> AppResult<String> {
    // get-url resolves the first URL; config --get returns the last.
    let out = crate::git::runner::run_git(
        Some(repo_path),
        &["config", "--get-all", "remote.origin.url"],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await?;
    first_stored_origin_url(&out.stdout_lossy())
        .map(str::to_string)
        .ok_or_else(|| AppError::Glab("the origin remote has no stored URL".into()))
}

async fn project_origin_before_move(repo_path: &str) -> AppResult<ProjectOrigin> {
    let expanded_url =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await?;
    let path = project_path_from_url(&expanded_url)?;
    let stored_url = stored_origin_url(repo_path).await?;
    Ok(ProjectOrigin {
        stored_url,
        expanded_url,
        path,
    })
}

fn origin_matches_snapshot(captured_url: &str, current_url: &str) -> bool {
    captured_url.trim() == current_url.trim()
}

async fn rewrite_origin_after(
    state: &AppState,
    repo_path: &str,
    origin: &ProjectOrigin,
    new_path: &str,
    operation: OriginMove,
) -> AppResult<()> {
    if new_path == origin.path {
        return Ok(());
    }
    let verb = operation.verb();
    let Some(new_url) = origin_url_after(&origin.stored_url, &origin.path, new_path) else {
        if origin.stored_url != origin.expanded_url {
            let suggested_url = rewritten_origin_url(&origin.expanded_url, new_path)
                .unwrap_or_else(|| format!("the URL for {new_path}"));
            let display_url = displayed_origin_url(&suggested_url);
            return Err(AppError::Glab(format!(
                "{verb} on GitLab, but the local 'origin' URL alias couldn't be updated — \
                 set it to {display_url} manually."
            )));
        }
        return Ok(());
    };
    let check_error = |e: AppError| {
        let display_url = displayed_origin_url(&new_url);
        let e = e
            .to_string()
            .replace(
                &origin.stored_url,
                &displayed_origin_url(&origin.stored_url),
            )
            .replace(
                &origin.expanded_url,
                &displayed_origin_url(&origin.expanded_url),
            )
            .replace(&new_url, &display_url);
        AppError::Glab(format!(
            "{verb} on GitLab, but the local 'origin' remote couldn't be checked — \
             set it to {display_url} manually. ({e})"
        ))
    };
    // Hold the working-tree lock across compare-and-set; use the plain runner
    // inside it because mutating runners would acquire the same lock again.
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = crate::git::runner::acquire_repo_lock(
        &domain,
        crate::git::runner::LOCK_WAIT_TIMEOUT,
        "a GitLab origin update",
    )
    .await
    .map_err(check_error)?;
    let current = stored_origin_url(repo_path).await.map_err(check_error)?;
    if !origin_matches_snapshot(&origin.stored_url, &current) {
        let display_url = displayed_origin_url(&new_url);
        let action = operation.action();
        return Err(AppError::Glab(format!(
            "{verb} on GitLab, but the local 'origin' remote was changed while the \
             {action} was in flight — set it to {display_url} manually."
        )));
    }
    let expected_url = rewritten_origin_url(&origin.expanded_url, new_path).ok_or_else(|| {
        AppError::Glab(format!(
            "{verb} on GitLab, but the new 'origin' destination couldn't be determined — \
             update it manually."
        ))
    })?;
    // --get-url expands insteadOf locally without opening a transport. A moved
    // stored path must still expand to the intended destination before it is saved.
    let expanded = crate::git::runner::run_git(
        Some(repo_path),
        &["ls-remote", "--get-url", &new_url],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    .map_err(check_error)?;
    if expanded.stdout_lossy().trim() != expected_url {
        let display_url = displayed_origin_url(&expected_url);
        return Err(AppError::Glab(format!(
            "{verb} on GitLab, but the local 'origin' URL alias no longer resolves to \
             the project's new path — set it to {display_url} manually."
        )));
    }
    // set-url matches expanded URLs; an anchored, escaped config value-pattern
    // targets the stored primary, leaving secondaries alone without requiring
    // Git 2.30's --fixed-value flag. The config-write mutex is a leaf below the held
    // domain; a lost config lock writes nothing, so its one retry re-runs the set.
    let old_pattern = exact_value_pattern(&origin.stored_url);
    let written = crate::git::runner::run_git_config_write(
        repo_path,
        &["config", "remote.origin.url", &new_url, &old_pattern],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    .and_then(crate::git::runner::GitOutput::exit_verdict);
    if let Err(e) = written {
        let display_url = displayed_origin_url(&new_url);
        let e = match e {
            // A lost lock wrote nothing, and git's own line would leak the lock path.
            AppError::Git { ref stderr, .. }
                if crate::git::runner::is_config_lock_contention(stderr) =>
            {
                crate::git::runner::config_lock_busy("the 'origin' remote wasn't changed.")
                    .to_string()
            }
            e => e
                .to_string()
                .replace(
                    &old_pattern,
                    &exact_value_pattern(&displayed_origin_url(&origin.stored_url)),
                )
                .replace(
                    &origin.stored_url,
                    &displayed_origin_url(&origin.stored_url),
                )
                .replace(&new_url, &display_url),
        };
        return Err(AppError::Glab(format!(
            "{verb} on GitLab, but the local 'origin' remote couldn't be updated — \
             set it to {display_url} manually. ({e})"
        )));
    }
    crate::git::remote::invalidate_remote_url_cache(repo_path, "origin");
    Ok(())
}

fn updated_project_path(stdout: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct UpdatedProject {
        path_with_namespace: Option<String>,
    }
    serde_json::from_slice::<UpdatedProject>(stdout)
        .ok()?
        .path_with_namespace
        .filter(|path| !path.trim().is_empty())
}

fn renamed_project_path(old_path: &str, new_name: &str) -> String {
    let new_name = new_name.trim();
    match old_path.rsplit_once('/') {
        Some((namespace, _)) => format!("{namespace}/{new_name}"),
        None => new_name.to_string(),
    }
}

fn transferred_project_path(old_path: &str, namespace: &str) -> String {
    let slug = old_path.rsplit('/').next().unwrap_or(old_path);
    let namespace = namespace.trim().trim_matches('/');
    format!("{namespace}/{slug}")
}

/// Rename both the display name and URL slug, then rewrite origin: GitLab's old
/// path redirects reads only; writes return 405 (measured 2026-10-05).
pub async fn rename_repo(state: &AppState, repo_path: &str, new_name: &str) -> AppResult<()> {
    let new_name = new_name.trim();
    // GitLab paths: alphanumeric start, then letters/digits/`.`/`-`/`_`.
    let valid = new_name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        && new_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    if !valid {
        return Err(AppError::InvalidArgument(
            "project names must start with a letter or digit and use only letters, digits, '.', '-' or '_'".into(),
        ));
    }
    let origin = project_origin_before_move(repo_path).await?;
    let enc = encode_project(&origin.path);
    let endpoint = format!("projects/{enc}");
    let name_arg = format!("name={new_name}");
    let path_arg = format!("path={new_name}");
    let out = glab_write(
        repo_path,
        &[
            "api", "--method", "PUT", &endpoint, "-f", &name_arg, "-f", &path_arg,
        ],
        LandedWrite::Changed,
    )
    .await?;
    let new_path = updated_project_path(&out.stdout)
        .unwrap_or_else(|| renamed_project_path(&origin.path, new_name));
    rewrite_origin_after(state, repo_path, &origin, &new_path, OriginMove::Rename).await
}

/// Archive / unarchive the project (their own POST endpoints, not a PUT field).
/// Validated live.
pub async fn set_archived(repo_path: &str, archived: bool) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let action = if archived { "archive" } else { "unarchive" };
    let endpoint = format!("projects/{enc}/{action}");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Change the project's visibility ("private" / "internal" / "public").
/// Validated live. gitlab.com restricts "internal" to legacy namespaces — that
/// error surfaces as-is.
pub async fn set_visibility(repo_path: &str, visibility: &str) -> AppResult<()> {
    if !matches!(visibility, "private" | "internal" | "public") {
        return Err(AppError::InvalidArgument(format!(
            "unknown visibility: {visibility}"
        )));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}");
    let vis_arg = format!("visibility={visibility}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &vis_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Transfer the project to another namespace (a group path or username the
/// viewer controls). Owner-only, enforced server-side.
pub async fn transfer_repo(state: &AppState, repo_path: &str, namespace: &str) -> AppResult<()> {
    let namespace = namespace.trim().trim_matches('/');
    if namespace.is_empty() || namespace.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a destination namespace is required".into(),
        ));
    }
    let origin = project_origin_before_move(repo_path).await?;
    let enc = encode_project(&origin.path);
    let ns = encode_query_value(namespace);
    let endpoint = format!("projects/{enc}/transfer?namespace={ns}");
    let out = glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    let new_path = updated_project_path(&out.stdout)
        .unwrap_or_else(|| transferred_project_path(&origin.path, namespace));
    rewrite_origin_after(state, repo_path, &origin, &new_path, OriginMove::Transfer).await
}

/// Permanently delete the project. Owner-only, enforced server-side; on
/// gitlab.com the deletion may be scheduled (delayed) rather than immediate.
pub async fn delete_repo(repo_path: &str) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Members ──────────────────────────────────────────────────────────────────
//
// The GitLab analogue of GitHub collaborators. Numeric access levels
// (10 Guest … 50 Owner) instead of role names; a member can be DIRECT (added
// on this project — editable here) or INHERITED from a group (read-only here).
// Reads cap at 100 per list (the settings dialog's working range).

/// A project member for the Members section. `id` is the GitLab user id, as a
/// string (large ints don't survive the JS IPC boundary).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabMember {
    pub id: String,
    pub username: String,
    pub avatar_url: String,
    /// 10 Guest / 15 Planner / 20 Reporter / 30 Developer / 40 Maintainer / 50 Owner.
    pub access_level: u8,
    /// Added on this project directly (editable) vs inherited from a group.
    pub direct: bool,
}

#[derive(Deserialize)]
struct GlabProjectMember {
    id: u64,
    username: String,
    #[serde(default, deserialize_with = "null_to_default")]
    avatar_url: String,
    #[serde(default)]
    access_level: u8,
}

/// All pages of a members endpoint (capped at 10 × 100 — misclassifying a
/// direct member past page 1 as inherited would hide their edit controls, so
/// this can't ride a single-page read).
async fn member_pages(repo_path: &str, enc: &str, path: &str) -> AppResult<Vec<GlabProjectMember>> {
    let mut members = Vec::new();
    for page in 1..=10 {
        let endpoint = format!("projects/{enc}/{path}?per_page=100&page={page}");
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        let batch: Vec<GlabProjectMember> =
            serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
                gl_unreadable("members", format!("could not parse GitLab members: {e}"))
            })?;
        let done = batch.len() < 100;
        members.extend(batch);
        if done {
            break;
        }
    }
    Ok(members)
}

/// All members (direct + inherited), with direct ones flagged editable. A user
/// can be BOTH direct and inherited — `members/all` reports their highest
/// level, but edits target the direct membership, so direct rows carry the
/// DIRECT record's level (what a re-role actually changes).
pub async fn list_members(repo_path: &str) -> AppResult<Vec<GitLabMember>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let all = member_pages(repo_path, &enc, "members/all").await?;
    let direct = member_pages(repo_path, &enc, "members").await?;
    let direct_levels: std::collections::HashMap<u64, u8> =
        direct.iter().map(|m| (m.id, m.access_level)).collect();
    Ok(all
        .into_iter()
        .map(|m| {
            let direct_level = direct_levels.get(&m.id).copied();
            GitLabMember {
                direct: direct_level.is_some(),
                id: m.id.to_string(),
                username: m.username,
                avatar_url: m.avatar_url,
                access_level: direct_level.unwrap_or(m.access_level),
            }
        })
        .collect())
}

/// The access levels the app offers (the classic five — Planner is newer and
/// not accepted by older self-managed instances).
fn validate_access_level(level: u8) -> AppResult<()> {
    if !matches!(level, 10 | 20 | 30 | 40 | 50) {
        return Err(AppError::InvalidArgument(format!(
            "unknown access level: {level}"
        )));
    }
    Ok(())
}

/// Add a member by username: resolve the user id (exact username match), then
/// POST the membership. GitLab has no pending-invitation state for existing
/// users — the grant is immediate.
pub async fn add_member(repo_path: &str, username: &str, access_level: u8) -> AppResult<()> {
    let username = username.trim();
    if username.is_empty() || username.starts_with('-') {
        return Err(AppError::InvalidArgument("a username is required".into()));
    }
    validate_access_level(access_level)?;
    let user_q = encode_query_value(username);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("users?username={user_q}")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    #[derive(Deserialize)]
    struct GlabUser {
        id: u64,
        username: String,
    }
    let users: Vec<GlabUser> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the user lookup",
            format!("could not parse the GitLab user lookup: {e}"),
        )
    })?;
    let user = users
        .into_iter()
        .find(|u| u.username.eq_ignore_ascii_case(username))
        .ok_or_else(|| AppError::Glab(format!("no GitLab user named {username}")))?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/members");
    let user_arg = format!("user_id={}", user.id);
    let level_arg = format!("access_level={access_level}");
    glab_write(
        repo_path,
        &[
            "api", "--method", "POST", &endpoint, "-f", &user_arg, "-f", &level_arg,
        ],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Change a direct member's access level.
pub async fn update_member(repo_path: &str, user_id: &str, access_level: u8) -> AppResult<()> {
    let user_id: u64 = user_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid member id".into()))?;
    validate_access_level(access_level)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/members/{user_id}");
    let level_arg = format!("access_level={access_level}");
    glab_write(
        repo_path,
        &["api", "--method", "PUT", &endpoint, "-f", &level_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Remove a direct member from the project.
pub async fn remove_member(repo_path: &str, user_id: &str) -> AppResult<()> {
    let user_id: u64 = user_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid member id".into()))?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/members/{user_id}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Webhooks ─────────────────────────────────────────────────────────────────
//
// Project hooks (`projects/:id/hooks`), all validated live. GitLab models
// events as per-hook boolean flags (no "send everything"); the secret token is
// write-only (never returned); a failing hook gets auto-disabled and reports it
// via `alert_status`. Delivery history is `hooks/:id/events` (request/response
// inline — no separate detail read), with a per-event resend.

/// The hook event flags the app manages, in display order.
const HOOK_EVENTS: [&str; 10] = [
    "push_events",
    "tag_push_events",
    "issues_events",
    "merge_requests_events",
    "note_events",
    "pipeline_events",
    "job_events",
    "wiki_page_events",
    "releases_events",
    "deployment_events",
];

/// A project webhook as the frontend renders it. `id` as a string (IPC).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabHook {
    pub id: String,
    pub url: String,
    /// The enabled event flags (the `HOOK_EVENTS` names).
    pub events: Vec<String>,
    pub enable_ssl_verification: bool,
    /// "executable", or "disabled"/"temporarily_disabled" once GitLab
    /// auto-disables a failing hook.
    pub alert_status: String,
    pub created_at: String,
}

fn hook_from_value(v: &serde_json::Value) -> Option<GitLabHook> {
    let id = v.get("id")?.as_u64()?;
    let events = HOOK_EVENTS
        .iter()
        .filter(|e| v.get(**e).and_then(|b| b.as_bool()).unwrap_or(false))
        .map(|e| e.to_string())
        .collect();
    Some(GitLabHook {
        id: id.to_string(),
        url: v.get("url")?.as_str().unwrap_or_default().to_string(),
        events,
        enable_ssl_verification: v
            .get("enable_ssl_verification")
            .and_then(|b| b.as_bool())
            .unwrap_or(true),
        alert_status: v
            .get("alert_status")
            .and_then(|s| s.as_str())
            .unwrap_or("executable")
            .to_string(),
        created_at: v
            .get("created_at")
            .and_then(|s| s.as_str())
            .unwrap_or_default()
            .to_string(),
    })
}

pub async fn list_hooks(repo_path: &str) -> AppResult<Vec<GitLabHook>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let out = run_glab(
        Some(repo_path),
        &["api", &format!("projects/{enc}/hooks?per_page=100")],
        GLAB_NETWORK_TIMEOUT,
    )
    .await?;
    let hooks: Vec<serde_json::Value> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gl_unreadable("webhooks", format!("could not parse GitLab webhooks: {e}")))?;
    // Per-item so one malformed hook doesn't sink the list.
    Ok(hooks.iter().filter_map(hook_from_value).collect())
}

/// What the frontend sends for create/update. `token: None` leaves an existing
/// secret unchanged on update (GitLab never returns it, so the form can't).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabHookInput {
    pub url: String,
    pub token: Option<String>,
    pub enable_ssl_verification: bool,
    pub events: Vec<String>,
}

/// The JSON body shared by hook create/update: url + SSL + every known event
/// flag set explicitly true/false (so unchecking sticks on update). It rides
/// stdin, so the secret token never reaches argv. Omitting `token` relies on the
/// hook PUT's documented partial-update semantics (omitted fields unchanged) —
/// the contract the form's blank-means-unchanged placeholder is written against.
fn hook_body(input: &GitLabHookInput) -> AppResult<serde_json::Value> {
    let url = input.url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::InvalidArgument(
            "the payload URL must start with http:// or https://".into(),
        ));
    }
    for e in &input.events {
        if !HOOK_EVENTS.contains(&e.as_str()) {
            return Err(AppError::InvalidArgument(format!(
                "unknown webhook event: {e}"
            )));
        }
    }
    if input.events.is_empty() {
        return Err(AppError::InvalidArgument(
            "select at least one event".into(),
        ));
    }
    let mut body = serde_json::Map::new();
    body.insert("url".to_string(), url.into());
    for e in HOOK_EVENTS {
        body.insert(e.to_string(), input.events.iter().any(|x| x == e).into());
    }
    body.insert(
        "enable_ssl_verification".to_string(),
        input.enable_ssl_verification.into(),
    );
    if let Some(token) = input.token.as_deref() {
        if !token.is_empty() {
            body.insert("token".to_string(), token.into());
        }
    }
    Ok(serde_json::Value::Object(body))
}

pub async fn create_hook(repo_path: &str, input: GitLabHookInput) -> AppResult<()> {
    let body = hook_body(&input)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks");
    run_glab_ex(
        Some(repo_path),
        &json_body_args("POST", &endpoint),
        Some(&body.to_string()),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Created("webhook")))?;
    Ok(())
}

pub async fn update_hook(repo_path: &str, hook_id: &str, input: GitLabHookInput) -> AppResult<()> {
    let hook_id: u64 = hook_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid webhook id".into()))?;
    let body = hook_body(&input)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks/{hook_id}");
    run_glab_ex(
        Some(repo_path),
        &json_body_args("PUT", &endpoint),
        Some(&body.to_string()),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Saved("webhook")))?;
    Ok(())
}

pub async fn delete_hook(repo_path: &str, hook_id: &str) -> AppResult<()> {
    let hook_id: u64 = hook_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid webhook id".into()))?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks/{hook_id}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Fire a test event at the hook. GitLab relays the endpoint's own failure as
/// an HTTP 422 whose body is the endpoint's response — the test FIRED in that
/// case, so it's reported as delivered-but-rejected rather than "test failed"
/// (seen live: a 405 HTML page from the target came back as the 422 message).
pub async fn test_hook(repo_path: &str, hook_id: &str, trigger: &str) -> AppResult<()> {
    let hook_id: u64 = hook_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid webhook id".into()))?;
    if !HOOK_EVENTS.contains(&trigger) {
        return Err(AppError::InvalidArgument(format!(
            "unknown webhook trigger: {trigger}"
        )));
    }
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks/{hook_id}/test/{trigger}");
    match glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await
    {
        Ok(_) => Ok(()),
        // GitLab answers 422 BOTH when the endpoint rejected a delivered event
        // (relaying its body — the event DID fire) and when the test couldn't fire
        // at all (e.g. "Ensure the project has commits"). Keep the original message
        // so the could-not-fire causes stay diagnosable, truncated — a relayed body
        // can be a whole HTML page.
        Err(AppError::Glab(msg)) if msg.contains("HTTP 422") => {
            let detail: String = msg.chars().take(200).collect();
            Err(AppError::Glab(format!(
                "GitLab returned an error for the test — if the endpoint itself rejected the \
                 event, it fired and appears in the delivery log. Details: {detail}"
            )))
        }
        Err(e) => Err(e),
    }
}

/// One recorded delivery of a hook (`hooks/:id/events` row). Payloads ride
/// along — GitLab returns them inline, so there's no separate detail read.
/// `id` as a string (11-digit ids are already near JS's comfort zone).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabHookDelivery {
    pub id: String,
    /// e.g. "push_hooks".
    pub trigger: String,
    /// The endpoint's HTTP status ("405") or a failure word ("internal error").
    pub response_status: String,
    pub created_at: String,
    /// Seconds.
    pub duration: f64,
    /// The request body, pretty-printed JSON.
    pub request_payload: String,
    /// The endpoint's response body.
    pub response_payload: String,
}

pub async fn hook_events(repo_path: &str, hook_id: &str) -> AppResult<Vec<GitLabHookDelivery>> {
    let hook_id: u64 = hook_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid webhook id".into()))?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks/{hook_id}/events?per_page=20");
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let events: Vec<serde_json::Value> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gl_unreadable(
                "the delivery log",
                format!("could not parse the delivery log: {e}"),
            )
        })?;
    Ok(events
        .iter()
        .filter_map(|v| {
            Some(GitLabHookDelivery {
                id: v.get("id")?.as_u64()?.to_string(),
                trigger: v
                    .get("trigger")
                    .and_then(|s| s.as_str())
                    .unwrap_or_default()
                    .to_string(),
                response_status: match v.get("response_status") {
                    Some(serde_json::Value::String(s)) => s.clone(),
                    Some(serde_json::Value::Number(n)) => n.to_string(),
                    _ => String::new(),
                },
                created_at: v
                    .get("created_at")
                    .and_then(|s| s.as_str())
                    .unwrap_or_default()
                    .to_string(),
                duration: v
                    .get("execution_duration")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or(0.0),
                request_payload: v
                    .get("request_data")
                    .map(|d| serde_json::to_string_pretty(d).unwrap_or_default())
                    .unwrap_or_default(),
                response_payload: v
                    .get("response_body")
                    .and_then(|s| s.as_str())
                    .unwrap_or_default()
                    .to_string(),
            })
        })
        .collect())
}

/// Re-deliver one recorded event. Validated live (returns the endpoint's new
/// response status, which the refreshed delivery log shows anyway).
pub async fn hook_event_resend(repo_path: &str, hook_id: &str, event_id: &str) -> AppResult<()> {
    let hook_id: u64 = hook_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid webhook id".into()))?;
    let event_id: u64 = event_id
        .parse()
        .map_err(|_| AppError::InvalidArgument("invalid delivery id".into()))?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/hooks/{hook_id}/events/{event_id}/resend");
    glab_write(
        repo_path,
        &["api", "--method", "POST", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── CI/CD variables ──────────────────────────────────────────────────────────
//
// Project variables (`projects/:id/variables`), validated live. Unlike GitHub's
// split secrets/variables stores, GitLab has ONE store where `masked` hides a
// value in job logs (the API still returns it to maintainers) and `protected`
// limits it to protected refs. Environment scoping is left at "*" (it's a
// Premium feature).

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabVariable {
    pub key: String,
    pub value: String,
    pub protected: bool,
    pub masked: bool,
    /// "*" for unscoped; a key can repeat with different scopes (a Premium
    /// feature the app displays but doesn't create), so writes filter on it.
    pub environment_scope: String,
}

#[derive(Deserialize)]
struct GlabVariable {
    key: String,
    #[serde(default, deserialize_with = "null_to_default")]
    value: String,
    #[serde(default)]
    protected: bool,
    #[serde(default)]
    masked: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    environment_scope: String,
}

pub async fn list_variables(repo_path: &str) -> AppResult<Vec<GitLabVariable>> {
    let enc = encode_project(&project_path(repo_path).await?);
    // Paginated (10 × 100 cap) — CI-heavy projects legitimately exceed 100
    // variables, and a missing row here would read as "safe to re-create".
    let mut vars: Vec<GlabVariable> = Vec::new();
    for page in 1..=10 {
        let endpoint = format!("projects/{enc}/variables?per_page=100&page={page}");
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        let batch: Vec<GlabVariable> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gl_unreadable(
                "variables",
                format!("could not parse GitLab variables: {e}"),
            )
        })?;
        let done = batch.len() < 100;
        vars.extend(batch);
        if done {
            break;
        }
    }
    Ok(vars
        .into_iter()
        .map(|v| GitLabVariable {
            key: v.key,
            value: v.value,
            protected: v.protected,
            masked: v.masked,
            environment_scope: if v.environment_scope.is_empty() {
                "*".to_string()
            } else {
                v.environment_scope
            },
        })
        .collect())
}

fn validate_variable_key(key: &str) -> AppResult<()> {
    let valid = !key.is_empty()
        && key.len() <= 255
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(AppError::InvalidArgument(
            "variable keys use only letters, digits, and underscores".into(),
        ));
    }
    Ok(())
}

/// The `filter[environment_scope]` query suffix that disambiguates a key that
/// exists at several scopes (without it, GitLab 409s "There are multiple
/// variables with provided parameters").
fn scope_filter(scope: &str) -> String {
    format!(
        "?filter%5Benvironment_scope%5D={}",
        encode_query_value(scope)
    )
}

/// The create/update body. `key` rides the body only on create — an update
/// addresses its key in the endpoint, and resending it there reads as a rename.
fn variable_body(
    create: bool,
    key: &str,
    value: &str,
    protected: bool,
    masked: bool,
) -> serde_json::Value {
    if create {
        serde_json::json!({ "key": key, "value": value, "protected": protected, "masked": masked })
    } else {
        serde_json::json!({ "value": value, "protected": protected, "masked": masked })
    }
}

/// Does this 400 mean GitLab refused to MASK the value (length ≥ 8, one line,
/// Base64-ish alphabet)? Measured: glab's stderr renders it as
/// `map[message:map[value:[is invalid]]]`; older GitLab wordings said "masked".
/// Both renderings are matched, raw JSON included.
fn is_mask_rejection(msg: &str) -> bool {
    msg.contains("masked") || (msg.contains("value") && msg.contains("is invalid"))
}

/// Create (`create: true`) or update a variable. Split endpoints on GitLab —
/// POST 400s on an existing key, PUT 404s on a missing one — and the form
/// knows which it's doing. Updates address the exact `scope` (a key can exist
/// at several environment scopes); creates land unscoped ("*").
pub async fn set_variable(
    repo_path: &str,
    key: &str,
    value: &str,
    protected: bool,
    masked: bool,
    create: bool,
    scope: &str,
) -> AppResult<()> {
    validate_variable_key(key)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let (method, endpoint) = if create {
        ("POST", format!("projects/{enc}/variables"))
    } else {
        (
            "PUT",
            format!("projects/{enc}/variables/{key}{}", scope_filter(scope)),
        )
    };
    // The value rides stdin, never argv: a masked variable readable in the
    // process table isn't masked at all.
    let body = variable_body(create, key, value, protected, masked);
    run_glab_ex(
        Some(repo_path),
        &json_body_args(method, &endpoint),
        Some(&body.to_string()),
        &[],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Changed))
    .map_err(|e| match e {
        // GitLab's curt 400 on an unmaskable value — spell out what it wants.
        AppError::Glab(msg) if masked && is_mask_rejection(&msg) => AppError::Glab(
            "GitLab can't mask this value — masked values need at least 8 characters on a single line, without most special characters".into(),
        ),
        other => other,
    })?;
    Ok(())
}

pub async fn delete_variable(repo_path: &str, key: &str, scope: &str) -> AppResult<()> {
    validate_variable_key(key)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/variables/{key}{}", scope_filter(scope));
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Protected branches ────────────────────────────────────────────────────────
//
// Project protected branches (`projects/:id/protected_branches`). Each protection
// carries per-action access-level lists (push/merge); on Free the levels are one of
// {0 = no one, 30 = developers + maintainers, 40 = maintainers}. Only
// `allow_force_push` is updatable on Free — access-level PATCH params are SILENTLY
// ignored — so no level-editing surface is exposed. `unprotect_access_levels` /
// `code_owner_approval_required` are Premium and deliberately not surfaced.

/// One entry in a protection's push/merge access-level list, projected onto the
/// camelCase shape the frontend consumes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabAccessLevelEntry {
    pub access_level: u8,
    /// GitLab's `access_level_description` verbatim (e.g. "Maintainers").
    pub description: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabProtectedBranch {
    /// Stringified — GitLab ids are large ints that lose precision as JS numbers.
    pub id: String,
    pub name: String,
    pub push_levels: Vec<GitLabAccessLevelEntry>,
    pub merge_levels: Vec<GitLabAccessLevelEntry>,
    pub allow_force_push: bool,
    pub inherited: bool,
}

#[derive(Deserialize)]
struct GlabProtectedAccessLevel {
    #[serde(default)]
    access_level: u8,
    #[serde(default, deserialize_with = "null_to_default")]
    access_level_description: String,
}

#[derive(Deserialize)]
struct GlabProtectedBranch {
    #[serde(default)]
    id: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    push_access_levels: Vec<GlabProtectedAccessLevel>,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_access_levels: Vec<GlabProtectedAccessLevel>,
    #[serde(default, deserialize_with = "null_to_default")]
    allow_force_push: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    inherited: bool,
}

fn map_protected_branch(pb: GlabProtectedBranch) -> GitLabProtectedBranch {
    let map_levels = |levels: Vec<GlabProtectedAccessLevel>| {
        levels
            .into_iter()
            .map(|l| GitLabAccessLevelEntry {
                access_level: l.access_level,
                description: l.access_level_description,
            })
            .collect()
    };
    GitLabProtectedBranch {
        id: pb.id.to_string(),
        name: pb.name,
        push_levels: map_levels(pb.push_access_levels),
        merge_levels: map_levels(pb.merge_access_levels),
        allow_force_push: pb.allow_force_push,
        inherited: pb.inherited,
    }
}

/// A protection's `name` must survive as a single path segment (`update`/`delete`
/// address it in the URL) and can't be blank.
fn validate_protection_name(name: &str) -> AppResult<()> {
    if name.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "a branch name or wildcard pattern is required".into(),
        ));
    }
    Ok(())
}

/// Push/merge access levels are constrained to the Free-tier set on create.
fn validate_protected_access_level(level: u8) -> AppResult<()> {
    if !matches!(level, 0 | 30 | 40) {
        return Err(AppError::InvalidArgument(
            "access level must be 0 (no one), 30 (developers + maintainers), or 40 (maintainers)"
                .into(),
        ));
    }
    Ok(())
}

pub async fn list_protected_branches(repo_path: &str) -> AppResult<Vec<GitLabProtectedBranch>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let mut branches: Vec<GlabProtectedBranch> = Vec::new();
    for page in 1..=10 {
        let endpoint = format!("projects/{enc}/protected_branches?per_page=100&page={page}");
        let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        let batch: Vec<GlabProtectedBranch> =
            serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
                gl_unreadable(
                    "protected branches",
                    format!("could not parse GitLab protected branches: {e}"),
                )
            })?;
        let done = batch.len() < 100;
        branches.extend(batch);
        if done {
            break;
        }
    }
    Ok(branches.into_iter().map(map_protected_branch).collect())
}

/// Protect a branch (or wildcard, e.g. `release/*`). Free tier accepts push/merge
/// levels from {0, 30, 40}. Ignores the 201 body — the list re-fetches.
pub async fn create_protected_branch(
    repo_path: &str,
    name: &str,
    push_access_level: u8,
    merge_access_level: u8,
    allow_force_push: bool,
) -> AppResult<()> {
    validate_protection_name(name)?;
    validate_protected_access_level(push_access_level)?;
    validate_protected_access_level(merge_access_level)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/protected_branches");
    let name_arg = format!("name={name}");
    let push_arg = format!("push_access_level={push_access_level}");
    let merge_arg = format!("merge_access_level={merge_access_level}");
    let force_arg = format!("allow_force_push={allow_force_push}");
    glab_write(
        repo_path,
        &[
            "api", "--method", "POST", &endpoint, "-f", &name_arg, "-f", &push_arg, "-f",
            &merge_arg, "-f", &force_arg,
        ],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Update a protection. On Free tier only `allow_force_push` takes effect —
/// access-level params are silently ignored by GitLab, so we don't send them.
pub async fn update_protected_branch(
    repo_path: &str,
    name: &str,
    allow_force_push: bool,
) -> AppResult<()> {
    validate_protection_name(name)?;
    let enc = encode_project(&project_path(repo_path).await?);
    // The name rides the URL as a single path segment — percent-encode it so
    // wildcards (`*`) and `/` in wildcard names survive.
    let endpoint = format!(
        "projects/{enc}/protected_branches/{}",
        encode_query_value(name)
    );
    let force_arg = format!("allow_force_push={allow_force_push}");
    glab_write(
        repo_path,
        &["api", "--method", "PATCH", &endpoint, "-f", &force_arg],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

pub async fn delete_protected_branch(repo_path: &str, name: &str) -> AppResult<()> {
    validate_protection_name(name)?;
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!(
        "projects/{enc}/protected_branches/{}",
        encode_query_value(name)
    );
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Time tracking (issues & merge requests) ───────────────────────────────────
//
// GitLab-only: estimate + spent time, with no GitHub analogue. The read
// (`time_stats`) and both writes (`time_estimate`/`add_spent_time`) return the SAME
// `time_stats` object, so every command resolves to a `GitLabTimeStats`; issue and
// MR endpoints are exactly symmetric. Durations are GitLab's human strings ("3h",
// "45m", even negative "-15m" — passed through for the server to validate), and an
// absent/blank duration routes to the matching reset endpoint.

/// The neutral time-tracking stats the frontend renders. GitLab returns
/// `human_*` as `null` when the underlying seconds are zero, so those map to "".
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabTimeStats {
    /// Estimated time, in seconds.
    pub time_estimate: u64,
    /// Total time spent, in seconds.
    pub total_time_spent: u64,
    /// GitLab's human-readable estimate ("3h"); "" when the estimate is zero.
    pub human_time_estimate: String,
    /// GitLab's human-readable total spent ("45m"); "" when zero.
    pub human_total_time_spent: String,
}

/// The raw `time_stats` payload GitLab returns from the read and both writes.
/// `human_*` come back `null` when the seconds are zero → the empty string.
#[derive(Deserialize)]
struct GlabTimeStats {
    #[serde(default)]
    time_estimate: u64,
    #[serde(default)]
    total_time_spent: u64,
    #[serde(default)]
    human_time_estimate: Option<String>,
    #[serde(default)]
    human_total_time_spent: Option<String>,
}

fn from_glab_time_stats(s: GlabTimeStats) -> GitLabTimeStats {
    GitLabTimeStats {
        time_estimate: s.time_estimate,
        total_time_spent: s.total_time_spent,
        human_time_estimate: s.human_time_estimate.unwrap_or_default(),
        human_total_time_spent: s.human_total_time_spent.unwrap_or_default(),
    }
}

/// Whether a target is an issue or a merge request, for the symmetric endpoints.
#[derive(Clone, Copy)]
enum TimeTarget {
    Issue,
    MergeRequest,
}

impl TimeTarget {
    /// The endpoint path segment (`issues` / `merge_requests`).
    fn segment(self) -> &'static str {
        match self {
            TimeTarget::Issue => "issues",
            TimeTarget::MergeRequest => "merge_requests",
        }
    }
}

/// Which time-tracking write action — set an estimate vs. add spent time. Pairs
/// each with its reset counterpart so [`time_write_endpoint`] can route a blank
/// duration to the reset endpoint (see the duration→endpoint routing rule).
#[derive(Clone, Copy)]
enum TimeWrite {
    Estimate,
    Spent,
}

/// Route a time-tracking write to its endpoint suffix based on the duration: a
/// non-empty (trimmed) duration hits the set/add endpoint; a `None` or
/// blank/whitespace-only duration hits the reset endpoint. Pure — unit-tested.
fn time_write_endpoint(action: TimeWrite, duration: Option<&str>) -> &'static str {
    let has_duration = duration.map(|d| !d.trim().is_empty()).unwrap_or(false);
    match (action, has_duration) {
        (TimeWrite::Estimate, true) => "time_estimate",
        (TimeWrite::Estimate, false) => "reset_time_estimate",
        (TimeWrite::Spent, true) => "add_spent_time",
        (TimeWrite::Spent, false) => "reset_spent_time",
    }
}

/// Read a target's time-tracking stats (`GET …/{target}/{n}/time_stats`).
async fn time_stats(
    repo_path: &str,
    target: TimeTarget,
    number: u64,
) -> AppResult<GitLabTimeStats> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/{}/{number}/time_stats", target.segment());
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let s: GlabTimeStats = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "time stats",
            format!("could not parse GitLab time stats: {e}"),
        )
    })?;
    Ok(from_glab_time_stats(s))
}

/// Apply a time-tracking write (set estimate / add spent — or their reset when
/// `duration` is blank) and return the updated stats. The set/add endpoints take
/// a raw `-f duration=…` field; the reset endpoints take none.
async fn write_time(
    repo_path: &str,
    target: TimeTarget,
    number: u64,
    action: TimeWrite,
    duration: Option<&str>,
) -> AppResult<GitLabTimeStats> {
    let enc = encode_project(&project_path(repo_path).await?);
    let suffix = time_write_endpoint(action, duration);
    let endpoint = format!("projects/{enc}/{}/{number}/{suffix}", target.segment());
    let is_reset = suffix.starts_with("reset_");
    let mut args = vec!["api", "--method", "POST", &endpoint];
    let duration_arg;
    if !is_reset {
        // Non-empty by construction (blank routed to reset above); trim so a
        // padded value doesn't reach the server verbatim.
        duration_arg = format!("duration={}", duration.unwrap_or("").trim());
        args.push("-f");
        args.push(&duration_arg);
    }
    let write = if suffix == "add_spent_time" {
        LandedWrite::Created("time entry")
    } else {
        LandedWrite::Changed
    };
    let out = glab_write(repo_path, &args, write).await?;
    if suffix == "add_spent_time" {
        return added_time_stats(&out.stdout_lossy());
    }
    let s: GlabTimeStats = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "time stats",
            format!("could not parse GitLab time stats: {e}"),
        )
    })?;
    Ok(from_glab_time_stats(s))
}

/// An accepted add-spent-time's reply: it adds an entry, so a reply that isn't time stats
/// is the create hedge (the entry may exist). The estimate and reset routes are edits, for
/// which that sentence would be false, so they keep `gl_unreadable`.
fn added_time_stats(stdout: &str) -> AppResult<GitLabTimeStats> {
    let reply = crate::forge::created_reply(stdout, Provider::GitLab, "time entry", false)?;
    let s: GlabTimeStats = serde_json::from_value(reply).map_err(|_| {
        crate::forge::created_reply_unreadable(Provider::GitLab, "time entry", false)
    })?;
    Ok(from_glab_time_stats(s))
}

/// An issue's time-tracking stats.
pub async fn issue_time_stats(repo_path: &str, number: u64) -> AppResult<GitLabTimeStats> {
    time_stats(repo_path, TimeTarget::Issue, number).await
}

/// A merge request's time-tracking stats.
pub async fn mr_time_stats(repo_path: &str, number: u64) -> AppResult<GitLabTimeStats> {
    time_stats(repo_path, TimeTarget::MergeRequest, number).await
}

/// Set (or, when blank, reset) an issue's time estimate; returns the new stats.
pub async fn issue_set_time_estimate(
    repo_path: &str,
    number: u64,
    duration: Option<&str>,
) -> AppResult<GitLabTimeStats> {
    write_time(
        repo_path,
        TimeTarget::Issue,
        number,
        TimeWrite::Estimate,
        duration,
    )
    .await
}

/// Add to (or, when blank, reset) an issue's spent time; returns the new stats.
pub async fn issue_add_spent_time(
    repo_path: &str,
    number: u64,
    duration: Option<&str>,
) -> AppResult<GitLabTimeStats> {
    write_time(
        repo_path,
        TimeTarget::Issue,
        number,
        TimeWrite::Spent,
        duration,
    )
    .await
}

/// Set (or, when blank, reset) a merge request's time estimate; returns new stats.
pub async fn mr_set_time_estimate(
    repo_path: &str,
    number: u64,
    duration: Option<&str>,
) -> AppResult<GitLabTimeStats> {
    write_time(
        repo_path,
        TimeTarget::MergeRequest,
        number,
        TimeWrite::Estimate,
        duration,
    )
    .await
}

/// Add to (or, when blank, reset) a merge request's spent time; returns new stats.
pub async fn mr_add_spent_time(
    repo_path: &str,
    number: u64,
    duration: Option<&str>,
) -> AppResult<GitLabTimeStats> {
    write_time(
        repo_path,
        TimeTarget::MergeRequest,
        number,
        TimeWrite::Spent,
        duration,
    )
    .await
}

// ── Related issues (issue links) ──────────────────────────────────────────────
//
// GitLab-only: link two issues as "related" (`issue_links`), no GitHub analogue.
// Links are SYMMETRIC — the same link shows on both issues. The list returns full
// issue objects each augmented with `issue_link_id` (needed for delete) and
// `link_type`. Create takes `target_project_id` = the PLAIN "owner/repo" path (NOT
// url-encoded) + `target_issue_iid`; delete keys on the `issue_link_id`.

/// One linked issue as `GET …/issues/{n}/links` returns it — a full issue object
/// augmented with the link's own id and type. Only the fields the neutral
/// `GitLabLinkedIssue` needs are deserialized; `state` is null-tolerant like the
/// other issue reads.
#[derive(Deserialize)]
struct GlabLinkedIssue {
    issue_link_id: u64,
    iid: u64,
    #[serde(default)]
    title: String,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
    #[serde(default)]
    link_type: String,
    #[serde(default)]
    web_url: String,
}

/// A related issue (issue link) as the frontend renders it. `link_id` is the
/// link's own id serialized as a string (repo rule: ids over IPC as strings);
/// `state` is the neutral UPPERCASE form.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabLinkedIssue {
    /// The `issue_link_id` (the link itself), as a string — passed back to unlink.
    pub link_id: String,
    /// The linked issue's iid.
    pub number: u64,
    pub title: String,
    /// Neutral UPPERCASE state ("OPEN" / "CLOSED").
    pub state: String,
    /// The link type, e.g. "relates_to".
    pub link_type: String,
    pub web_url: String,
}

fn from_glab_linked_issue(l: GlabLinkedIssue) -> GitLabLinkedIssue {
    GitLabLinkedIssue {
        link_id: l.issue_link_id.to_string(),
        number: l.iid,
        title: l.title,
        state: map_issue_state(&l.state),
        link_type: l.link_type,
        web_url: l.web_url,
    }
}

/// An issue's related issues (links).
pub async fn issue_links(repo_path: &str, number: u64) -> AppResult<Vec<GitLabLinkedIssue>> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/links");
    let out = run_glab(Some(repo_path), &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let links: Vec<GlabLinkedIssue> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "issue links",
            format!("could not parse GitLab issue links: {e}"),
        )
    })?;
    Ok(links.into_iter().map(from_glab_linked_issue).collect())
}

/// Link `number` to `target_number` (both iids in this project) as related. The
/// link is symmetric, so it shows on both issues afterward.
pub async fn link_issue(repo_path: &str, number: u64, target_number: u64) -> AppResult<()> {
    let path = project_path(repo_path).await?;
    let enc = encode_project(&path);
    let endpoint = format!("projects/{enc}/issues/{number}/links");
    let target_project_arg = format!("target_project_id={path}");
    let target_issue_arg = format!("target_issue_iid={target_number}");
    glab_write(
        repo_path,
        &[
            "api",
            "--method",
            "POST",
            &endpoint,
            "-f",
            &target_project_arg,
            "-f",
            &target_issue_arg,
        ],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

/// Remove an issue link by its `link_id` (the `issue_link_id` from the list).
pub async fn unlink_issue(repo_path: &str, number: u64, link_id: &str) -> AppResult<()> {
    let enc = encode_project(&project_path(repo_path).await?);
    let endpoint = format!("projects/{enc}/issues/{number}/links/{link_id}");
    glab_write(
        repo_path,
        &["api", "--method", "DELETE", &endpoint],
        LandedWrite::Changed,
    )
    .await?;
    Ok(())
}

// ── Explore: repo search / fork-by-name / star / README ───────────────────────
//
// The Explore view's GitLab backend, over the `glab api` REST escape hatch. Search
// uses `projects?search=…`; fork/star/readme address the project by its
// URL-encoded `owner%2Fname` path (which GitLab accepts in place of a numeric id).
// All owner/name values are grammar-validated before interpolation.

/// GitLab returns 30 projects per Explore search page; a full page is the
/// documented "more available" heuristic (we don't parse response headers).
const GL_SEARCH_PER_PAGE: usize = 30;

/// Map the neutral `sort` onto GitLab's `order_by`. `order_by` and `sort` are two
/// separate query params — a combined `order_by=stars_desc` 400s. `"best"` maps to
/// `star_count`, NOT `similarity`: similarity ordering is silently restricted to
/// projects the caller is a member of, so a public Explore search with it returns
/// an EMPTY set (live-verified on gitlab.com).
fn gitlab_order_by(sort: &str) -> &'static str {
    match sort {
        "stars" => "star_count",
        "updated" => "last_activity_at",
        // "best" → star_count (see the doc comment); also the defensive default.
        _ => "star_count",
    }
}

/// One search-result repo from an item of GitLab's `projects` response. Tolerant: a
/// missing `path_with_namespace` skips the item. This endpoint has no per-project
/// language field, so `language` is always `None`.
///
/// CRITICAL: `name` must be the URL SLUG (`path`), never GitLab's `name` field —
/// that's the DISPLAY name and can diverge. Every by-owner/name command (README,
/// fork, star) addresses `owner%2Fname`, so a display name there 404s. `owner` is
/// `path_with_namespace` minus its last segment (not `namespace.full_path`) so
/// `owner + "/" + name == full_name` ALWAYS holds.
fn gl_search_repo_from_value(item: &serde_json::Value) -> Option<ForgeSearchRepo> {
    use serde_json::Value;
    let full_name = item
        .get("path_with_namespace")
        .and_then(Value::as_str)?
        .to_string();
    if full_name.is_empty() {
        return None;
    }
    // Slug + owner, derived so `owner/name == full_name`.
    let (owner, name) = match full_name.rsplit_once('/') {
        Some((o, n)) => (o.to_string(), n.to_string()),
        // No namespace separator (shouldn't happen for a real project) — no owner.
        None => (String::new(), full_name.clone()),
    };
    let name = item
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(name);
    let str_field = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    Some(ForgeSearchRepo {
        owner,
        name,
        full_name,
        // visibility public|internal|private — anything but public shows the lock.
        private: item.get("visibility").and_then(Value::as_str) != Some("public"),
        archived: item
            .get("archived")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        // Presence of forked_from_project → this is a fork.
        fork: item
            .get("forked_from_project")
            .map(|v| !v.is_null())
            .unwrap_or(false),
        clone_url: str_field("http_url_to_repo").unwrap_or_default(),
        ssh_url: str_field("ssh_url_to_repo").unwrap_or_default(),
        description: str_field("description"),
        updated_at: str_field("last_activity_at"),
        stars: item.get("star_count").and_then(Value::as_u64),
        language: None,
        web_url: str_field("web_url"),
        default_branch: str_field("default_branch"),
    })
}

/// Search GitLab projects for the Explore view. An empty `query` is the
/// Popular/Discover feed (no `search`, ordered by star count). `has_more` is the
/// documented full-page heuristic (a returned page of exactly 30).
pub async fn search_repos(query: &str, sort: &str, page: u32) -> AppResult<ForgeSearchList> {
    let per_page = GL_SEARCH_PER_PAGE;
    let endpoint = if query.trim().is_empty() {
        // Popular mode: no search term, order by stars.
        format!("projects?order_by=star_count&sort=desc&per_page={per_page}&page={page}")
    } else {
        let enc = encode_query_value(query);
        let order_by = gitlab_order_by(sort);
        format!(
            "projects?search={enc}&order_by={order_by}&sort=desc&per_page={per_page}&page={page}"
        )
    };
    let out = run_glab(None, &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the project search results",
            format!("could not parse GitLab project search: {e}"),
        )
    })?;
    let items = value.as_array().cloned().unwrap_or_default();
    let returned = items.len();
    let repos = items.iter().filter_map(gl_search_repo_from_value).collect();
    Ok(ForgeSearchList {
        repos,
        has_more: returned == per_page,
        total: None,
    })
}

fn fork_failure(code: i32, stderr: &str) -> AppError {
    let scan = mask_host_tokens(stderr).to_ascii_lowercase();
    if scan.contains("409") || scan.contains("already") {
        return AppError::Glab("You already have a fork of this project on GitLab.".into());
    }
    let msg = stderr.trim();
    AppError::Glab(if msg.is_empty() {
        format!("glab exited with code {code} forking the project")
    } else {
        msg.to_string()
    })
}

/// An accepted fork's reply, which must name the new project: one that isn't JSON or
/// carries no `path_with_namespace` is the create hedge, since the fork may exist but
/// nothing proves which one.
fn forked_project(stdout: &str) -> AppResult<serde_json::Value> {
    let reply = crate::forge::created_reply(stdout, Provider::GitLab, "fork", false)?;
    let named = reply
        .get("path_with_namespace")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|p| !p.is_empty());
    if !named {
        return Err(crate::forge::created_reply_unreadable(
            Provider::GitLab,
            "fork",
            false,
        ));
    }
    Ok(reply)
}

/// Fork a GitLab project by `owner/name` into the caller's namespace. `glab api -X
/// POST projects/{enc}/fork` returns the new project; we poll `projects/{id}` until
/// `import_status == "finished"` (bounded 5×2s → `ready`). A 409 (already forked)
/// maps to a clear error rather than a fake success.
pub async fn fork_repo(owner: &str, name: &str) -> AppResult<ForgeForkResult> {
    use serde_json::Value;
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let enc = encode_project(&format!("{owner}/{name}"));
    let endpoint = format!("projects/{enc}/fork");
    // A conflict (already forked) exits non-zero with a 409 — surface a clear message
    // instead of an opaque glab error or a fabricated success.
    let out = run_glab_raw(
        None,
        &["api", "--method", "POST", &endpoint],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Created("fork")))?;
    if out.code != 0 {
        return Err(fork_failure(out.code, &out.stderr));
    }
    let fork = forked_project(&out.stdout_lossy())?;
    let full_name = fork
        .get("path_with_namespace")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let clone_url = fork
        .get("http_url_to_repo")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let web_url = fork
        .get("web_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    // Readiness: the fork's `import_status` starts non-"finished" while GitLab copies
    // the repository. Poll by numeric id (5×2s). A missing id → treat the initial
    // status as authoritative.
    let ready = match fork.get("id").and_then(Value::as_u64) {
        Some(id) => poll_fork_ready(id).await,
        None => fork.get("import_status").and_then(Value::as_str) == Some("finished"),
    };
    Ok(ForgeForkResult {
        full_name,
        clone_url,
        web_url,
        ready,
    })
}

/// Poll `projects/{id}` until `import_status == "finished"`, on the shared
/// [`FORK_POLL_ATTEMPTS`] / [`FORK_POLL_DELAY`] cadence. Returns `true` on the first
/// finished read, `false` if it never finished within the bound (not an error — the
/// fork exists).
async fn poll_fork_ready(id: u64) -> bool {
    let endpoint = format!("projects/{id}");
    for attempt in 0..FORK_POLL_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(FORK_POLL_DELAY).await;
        }
        if let Ok(out) = run_glab_raw(None, &["api", &endpoint], GLAB_TIMEOUT).await {
            if out.code == 0 {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&out.stdout_lossy()) {
                    if v.get("import_status").and_then(serde_json::Value::as_str)
                        == Some("finished")
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn star_result(code: i32, stderr: &str) -> AppResult<()> {
    // A 304 means the project was already in the desired star state — success.
    if code == 0 || mask_host_tokens(stderr).contains("304") {
        return Ok(());
    }
    let msg = stderr.trim();
    Err(AppError::Glab(if msg.is_empty() {
        format!("glab exited with code {code} toggling the star")
    } else {
        msg.to_string()
    }))
}

/// Star (`POST …/star`) or unstar (`POST …/unstar`) a GitLab project by name. A 304
/// (already in the desired state) is success.
pub async fn star_repo(owner: &str, name: &str, star: bool) -> AppResult<()> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let enc = encode_project(&format!("{owner}/{name}"));
    let action = if star { "star" } else { "unstar" };
    let endpoint = format!("projects/{enc}/{action}");
    let out = run_glab_raw(
        None,
        &["api", "--method", "POST", &endpoint],
        GLAB_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitLab", LandedWrite::Changed))?;
    star_result(out.code, &out.stderr)
}

/// Whether the signed-in user has starred `owner/name`. GitLab has no direct
/// "is this starred" endpoint, so we list the viewer's starred projects filtered by
/// the repo's name and check for an exact `path_with_namespace` match. Best-effort:
/// the query caps at 100 results (a very common name past 100 starred could miss).
pub async fn starred(owner: &str, name: &str) -> AppResult<bool> {
    use serde_json::Value;
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let want = format!("{owner}/{name}");
    let enc = encode_query_value(name);
    let endpoint = format!("projects?starred=true&search={enc}&per_page=100");
    let out = run_glab(None, &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
    let value: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "starred projects",
            format!("could not parse starred projects: {e}"),
        )
    })?;
    let hit = value
        .as_array()
        .map(|arr| {
            arr.iter().any(|p| {
                p.get("path_with_namespace").and_then(Value::as_str) == Some(want.as_str())
            })
        })
        .unwrap_or(false);
    Ok(hit)
}

/// Whether a failed `glab api` invocation's output looks like a 404 (Not Found) —
/// the signal that a candidate file is absent, as opposed to a transport/auth/
/// rate-limit failure that must be surfaced. glab prints the HTTP status to stderr
/// (`404 Not Found`); some builds echo the JSON body (`{"message":"404 ... Not
/// Found"}`) too, so scan both. Pure, so it's unit-testable.
pub(crate) fn glab_output_is_404(stderr: &str, stdout: &str) -> bool {
    let stderr = mask_host_tokens(stderr);
    let stdout = mask_host_tokens(stdout);
    let hay = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    hay.contains("404") || hay.contains("not found")
}

/// A GitLab project's raw README markdown, or `None` when absent. Tries a set of
/// candidate filenames via the repository-files raw endpoint at
/// `?ref={default_branch or "HEAD"}`; the first hit wins. Continues to the next
/// candidate ONLY on a 404 (that file doesn't exist); any other failure (auth,
/// rate-limit, network) surfaces as an error rather than silently reading "no README".
pub async fn repo_readme(
    owner: &str,
    name: &str,
    default_branch: Option<&str>,
) -> AppResult<Option<String>> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let enc = encode_project(&format!("{owner}/{name}"));
    let git_ref = default_branch.filter(|b| !b.is_empty()).unwrap_or("HEAD");
    let ref_enc = encode_query_value(git_ref);
    for candidate in README_CANDIDATES {
        let file_enc = encode_query_value(candidate);
        let endpoint = format!("projects/{enc}/repository/files/{file_enc}/raw?ref={ref_enc}");
        let out = run_glab_raw(None, &["api", &endpoint], GLAB_NETWORK_TIMEOUT).await?;
        if out.code == 0 {
            return Ok(Some(cap_readme(&out.stdout_lossy())));
        }
        // Only a 404 means "this candidate doesn't exist" — try the next one. Any
        // other failure is a real error worth surfacing, not "No README."
        if !glab_output_is_404(&out.stderr, &out.stdout_lossy()) {
            let msg = out.stderr.trim();
            return Err(AppError::Glab(if msg.is_empty() {
                format!("glab exited with code {} reading the README", out.code)
            } else {
                msg.to_string()
            }));
        }
    }
    Ok(None)
}

// ── Fork activity (Insights) ─────────────────────────────────────────────────

/// One fork row from a `projects/{id}/forks` item. Tolerant: a missing/empty
/// `path_with_namespace` skips the entry rather than sinking the list. An
/// unreadable visibility reads as private, matching `from_glab_project` — the lock
/// shows rather than a public claim we can't back.
fn fork_entry_from_project(item: &serde_json::Value) -> Option<ForgeForkEntry> {
    use serde_json::Value;
    let full_name = item
        .get("path_with_namespace")
        .and_then(Value::as_str)?
        .to_string();
    if full_name.is_empty() {
        return None;
    }
    let str_field = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    Some(ForgeForkEntry {
        full_name,
        web_url: str_field("web_url").unwrap_or_default(),
        active_at: str_field("last_activity_at"),
        stars: item.get("star_count").and_then(Value::as_u64),
        is_private: item.get("visibility").and_then(Value::as_str) != Some("public"),
        default_branch: str_field("default_branch"),
    })
}

/// The project's forks + total fork count for the Insights card. Two independent
/// reads, fanned out. GitLab sorts the forks endpoint server-side (it takes the
/// project-list params), so the page comes back most-recently-active first and needs
/// no client ranking. A failed project read leaves both totals `None` (the rows still
/// render, and no unmeasured count is reported); a failed LIST read surfaces.
pub async fn fork_activity(repo_path: &str) -> AppResult<ForgeForkActivity> {
    let enc = encode_project(&project_path(repo_path).await?);
    let project_endpoint = format!("projects/{enc}");
    let forks_endpoint =
        format!("projects/{enc}/forks?per_page={FORK_LIST_CAP}&order_by=last_activity_at");
    let project_args = ["api", project_endpoint.as_str()];
    let forks_args = ["api", forks_endpoint.as_str()];
    let (project, forks) = tokio::join!(
        run_glab(Some(repo_path), &project_args, GLAB_NETWORK_TIMEOUT),
        run_glab(Some(repo_path), &forks_args, GLAB_NETWORK_TIMEOUT),
    );
    let list: serde_json::Value = serde_json::from_str(&forks?.stdout_lossy()).map_err(|e| {
        gl_unreadable(
            "the fork list",
            format!("could not parse the GitLab fork list: {e}"),
        )
    })?;
    let forks: Vec<ForgeForkEntry> = list
        .as_array()
        .map(|items| items.iter().filter_map(fork_entry_from_project).collect())
        .unwrap_or_default();
    let project = project
        .ok()
        .and_then(|out| serde_json::from_str::<serde_json::Value>(&out.stdout_lossy()).ok());
    let (total_count, default_branch) = crate::forge::fork_totals_from_meta(project.as_ref());
    Ok(ForgeForkActivity {
        total_count,
        default_branch,
        forks,
    })
}

#[cfg(test)]
mod my_work_tests {
    use super::{
        my_work_column, my_work_hostname, my_work_item_from_value, my_work_project_from_web_url,
        reviewer_filter,
    };
    use crate::error::AppError;
    use crate::forge::model::Provider;
    use crate::forge::my_work::{MyWorkItem, MyWorkLeg};
    use serde_json::json;

    /// One host's legs, carrying a single item so the merge has something to fold.
    fn host_legs(url: &str) -> Vec<MyWorkLeg> {
        vec![MyWorkLeg {
            items: vec![MyWorkItem {
                provider: Provider::GitLab,
                number: 1,
                title: "t".into(),
                is_pull_request: true,
                is_draft: false,
                repo_full_name: "g/p".into(),
                repo_owner: "g".into(),
                repo_name: "p".into(),
                host: "gitlab.com".into(),
                url: url.into(),
                updated_at: "2026-09-05T00:00:00.000Z".into(),
                author_login: None,
            }],
            capped: false,
        }]
    }

    /// Hosts are isolated: a self-managed instance being down (or unaddressable
    /// because its config key carries a port glab's `--hostname` rejects) must not
    /// blank the gitlab.com items sitting right next to it.
    #[test]
    fn a_lost_host_keeps_the_others_and_marks_the_page_truncated() {
        let page = my_work_column(vec![
            Ok(host_legs("https://gitlab.com/g/p/-/merge_requests/1")),
            Err(AppError::Glab("host is down".into())),
        ])
        .expect("one healthy host still answers");
        assert_eq!(page.items.len(), 1, "the healthy host's items survive");
        assert!(
            page.truncated,
            "a lost host means items are missing — the page must not read complete"
        );

        // Order-independent: the failure arriving first changes nothing.
        let page = my_work_column(vec![
            Err(AppError::Glab("host is down".into())),
            Ok(host_legs("https://gitlab.com/g/p/-/merge_requests/1")),
        ])
        .expect("one healthy host still answers");
        assert_eq!(page.items.len(), 1);
        assert!(page.truncated);
    }

    /// The two arms that must NOT silently read as an empty inbox, and the one
    /// that legitimately does.
    #[test]
    fn every_attempted_host_failing_is_an_error_but_none_attempted_is_empty() {
        let all_failed = my_work_column(vec![
            Err(AppError::Glab("first".into())),
            Err(AppError::Glab("second".into())),
        ]);
        assert!(
            matches!(all_failed, Err(AppError::Glab(ref m)) if m == "second"),
            "no host answered → surface the failure, got {all_failed:?}",
        );

        // Every key was an unaddressable artifact, so nothing was ever attempted —
        // indistinguishable from having no GitLab host configured.
        let none_attempted = my_work_column(Vec::new()).expect("benign");
        assert!(none_attempted.items.is_empty());
        assert!(
            !none_attempted.truncated,
            "a skipped artifact key lost no items, so nothing is hidden"
        );

        // All healthy → the page is complete.
        let clean = my_work_column(vec![
            Ok(host_legs("https://gitlab.com/g/p/-/merge_requests/1")),
            Ok(host_legs("https://gitlab.acme.dev/g/p/-/issues/2")),
        ])
        .expect("healthy");
        assert_eq!(clean.items.len(), 2);
        assert!(!clean.truncated);
    }

    #[test]
    fn project_splits_a_web_url_at_the_dash_marker() {
        // Flat namespace: full path, owner, name.
        assert_eq!(
            my_work_project_from_web_url("https://gitlab.com/group/proj/-/merge_requests/12"),
            Some(("group/proj".into(), "group".into(), "proj".into()))
        );
        // Issues carry the same marker.
        assert_eq!(
            my_work_project_from_web_url("https://gitlab.com/group/proj/-/issues/5"),
            Some(("group/proj".into(), "group".into(), "proj".into()))
        );
        // Self-managed, ported host — the path is unaffected.
        assert_eq!(
            my_work_project_from_web_url("https://gitlab.acme.dev:8443/g/p/-/merge_requests/1"),
            Some(("g/p".into(), "g".into(), "p".into()))
        );
        // No marker, no project — an unrelated URL addresses nothing.
        assert_eq!(
            my_work_project_from_web_url("https://gitlab.com/group/proj"),
            None
        );
        // A single-segment path has neither owner nor name.
        assert_eq!(
            my_work_project_from_web_url("https://gitlab.com/proj/-/issues/1"),
            None
        );
        assert_eq!(my_work_project_from_web_url("not a url"), None);
    }

    /// The frontend's `matchLocalRepos` compares `repoOwner` against
    /// `RecentRepo.owner`, which `git::repo::parse_owner_host` fills. Called
    /// DIRECTLY here rather than asserted against a copied literal: a change to
    /// that function's owner rule would otherwise leave this side green while
    /// every nested-group GitLab row silently stopped matching its local clone.
    #[test]
    fn owner_and_name_agree_with_parse_owner_host() {
        // The clone URL and the MR web URL of ONE project — the two spellings the
        // match compares. Nested group first: the case where a whole-namespace
        // owner would diverge.
        for (clone_url, web_url) in [
            (
                "https://gitlab.com/group/sub/repo.git",
                "https://gitlab.com/group/sub/repo/-/merge_requests/3",
            ),
            (
                "https://gitlab.com/group/repo.git",
                "https://gitlab.com/group/repo/-/issues/9",
            ),
            (
                "git@gitlab.com:group/sub/deeper/repo.git",
                "https://gitlab.com/group/sub/deeper/repo/-/merge_requests/1",
            ),
            (
                "https://gitlab.acme.dev:8443/g/p.git",
                "https://gitlab.acme.dev:8443/g/p/-/merge_requests/2",
            ),
        ] {
            let (recent_owner, recent_host, recent_name) =
                crate::git::repo::parse_owner_host(clone_url);
            let (_, owner, name) =
                my_work_project_from_web_url(web_url).expect("project URL resolves");
            assert_eq!(
                Some(owner),
                recent_owner,
                "owner spelling must agree for {clone_url}"
            );
            assert_eq!(
                Some(name),
                recent_name,
                "repo name must agree for {clone_url}"
            );
            // The host halves are compared by the same match, so pin them too.
            let item_host = crate::forge::remote_host(web_url);
            assert_eq!(item_host, recent_host, "host must agree for {clone_url}");
        }

        // The full path stays the WHOLE namespace — the display spelling and what
        // the head-ref gate compares — so it is longer than `owner/name` rejoined.
        let (full_path, owner, name) =
            my_work_project_from_web_url("https://gitlab.com/group/sub/repo/-/merge_requests/3")
                .expect("resolves");
        assert_eq!(full_path, "group/sub/repo");
        assert_ne!(full_path, format!("{owner}/{name}"));
    }

    /// A degenerate identity must never widen the review scope. Measured on
    /// gitlab.com: `scope=all&reviewer_username=` returns a FULL page (100 items),
    /// exactly as if no filter were sent, while the real username returns 0 — so a
    /// blank filter would present a page of unrelated MRs as the user's own work.
    #[test]
    fn an_empty_username_fails_the_host_rather_than_widening_the_review_scope() {
        // A real username rides through; the encoder leaves the legal charset
        // (alphanumerics, dot, dash, underscore) untouched.
        assert_eq!(reviewer_filter("theBGuy").unwrap(), "theBGuy");
        assert_eq!(reviewer_filter("a.b-c_d").unwrap(), "a.b-c_d");
        // Anything query-significant is still encoded, never interpolated raw.
        assert_eq!(reviewer_filter("a b&x=1").unwrap(), "a%20b%26x%3D1");

        // The degenerate identities — including whitespace-only, which GitLab
        // also treats as no filter (`…=%20` returned the same full page).
        for degenerate in ["", " ", "   ", "\t", "\n", " \t\n "] {
            assert!(
                matches!(reviewer_filter(degenerate), Err(AppError::Glab(_))),
                "{degenerate:?} must fail the host, not widen the query",
            );
        }
    }

    /// A `hosts:` key is config-sourced argv: the authority charset admits a
    /// leading `-`, which glab would read as a flag. Such a key names no reachable
    /// instance, so it is skipped — the arm's error posture is for FETCH failures.
    /// gitlab.com is addressed EXPLICITLY like every other host, because an
    /// omitted `--hostname` resolves to glab's configured default, not gitlab.com.
    #[test]
    fn hostname_skips_unaddressable_hosts_and_names_gitlab_com() {
        assert_eq!(my_work_hostname("gitlab.com"), Some("gitlab.com"));
        assert_eq!(my_work_hostname("gitlab.acme.dev"), Some("gitlab.acme.dev"));
        // A bare bracketed IPv6 literal keeps the spelling `known_hosts` yields.
        assert_eq!(
            my_work_hostname("[2001:db8::1]"),
            Some("[2001:db8::1]"),
            "a literal's own colons are not a port"
        );

        // A PORT is unaddressable — glab refuses `--hostname host:8443` outright,
        // so the value names no instance this arm can reach. Unreachable via
        // `known_hosts` (it port-strips both config-key forms), so this pins the
        // contract rather than a live path: the gate, its doc and this test have
        // to agree on what a ported host means.
        assert_eq!(my_work_hostname("gitlab.acme.dev:8443"), None);
        assert_eq!(my_work_hostname("[2001:db8::1]:8443"), None);

        for bad in [
            "-oProxyCommand=evil",
            "--hostname",
            "gitlab.acme.dev;rm -rf /",
            "gitlab acme dev",
            "",
        ] {
            assert_eq!(my_work_hostname(bad), None, "{bad:?} must be skipped");
        }
    }

    #[test]
    fn maps_a_merge_request_payload() {
        let raw = json!({
            "iid": 42,
            "title": "feat: nested groups",
            "web_url": "https://gitlab.com/group/sub/proj/-/merge_requests/42",
            "updated_at": "2026-09-05T23:21:02.987Z",
            "author": {"username": "octo-cat"},
            "draft": true,
            "source_branch": "feat/x",
            "references": {"full": "group/sub/proj!42"}
        });
        let item = my_work_item_from_value(&raw, true).expect("maps");
        assert_eq!(item.provider, Provider::GitLab);
        assert_eq!(item.number, 42);
        assert!(item.is_pull_request);
        assert!(item.is_draft);
        assert_eq!(item.repo_full_name, "group/sub/proj");
        assert_eq!(item.repo_owner, "sub");
        assert_eq!(item.repo_name, "proj");
        assert_eq!(item.host, "gitlab.com");
        assert_eq!(item.author_login.as_deref(), Some("octo-cat"));
        // GitLab's milliseconds survive the fold to the merge's fixed width —
        // that precision is what breaks a same-second tie at the page cut.
        assert_eq!(item.updated_at, "2026-09-05T23:21:02.987Z");

        // The host comes from the item's own URL — a self-managed row keeps its
        // own instance, and its port drops the way every other host spelling does.
        let self_managed = json!({
            "iid": 1, "title": "t",
            "web_url": "https://gitlab.acme.dev:8443/g/p/-/issues/1",
            "updated_at": "2026-09-05T23:21:02Z",
            "draft": true
        });
        let item = my_work_item_from_value(&self_managed, false).expect("maps");
        assert_eq!(item.host, "gitlab.acme.dev");
        assert!(!item.is_pull_request);
        assert!(!item.is_draft);
        // A missing author is absence, not a fabricated login.
        assert_eq!(item.author_login, None);
    }

    /// One malformed record must never blank the page: each is judged on its own.
    #[test]
    fn skips_records_that_address_nothing() {
        let good = json!({
            "iid": 7, "title": "keeper",
            "web_url": "https://gitlab.com/g/p/-/merge_requests/7",
            "updated_at": "2026-09-05T00:00:00Z"
        });
        assert!(!my_work_item_from_value(&good, true).expect("maps").is_draft);
        for bad in [
            // No iid / title / web_url.
            json!({"title": "t", "web_url": "https://gitlab.com/g/p/-/merge_requests/1"}),
            json!({"iid": 1, "web_url": "https://gitlab.com/g/p/-/merge_requests/1"}),
            json!({"iid": 1, "title": "t"}),
            // Empty strings are absence too.
            json!({"iid": 1, "title": "", "web_url": "https://gitlab.com/g/p/-/merge_requests/1"}),
            json!({"iid": 1, "title": "t", "web_url": ""}),
            // A URL with no `/-/` marker names no project.
            json!({"iid": 1, "title": "t", "web_url": "https://gitlab.com/g/p"}),
            // A wrong-typed iid.
            json!({"iid": "seven", "title": "t", "web_url": "https://gitlab.com/g/p/-/issues/1"}),
        ] {
            assert!(
                my_work_item_from_value(&bad, true).is_none(),
                "should have skipped {bad}"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_close_state_read_refuses_guesses() {
        assert!(!gl_issue_is_closed(r#"{"state":"opened"}"#).unwrap());
        assert!(gl_issue_is_closed(r#"{"state":"closed"}"#).unwrap());
        for unreadable in ["{}", r#"{"state":"open"}"#, r#"{"state":null}"#, "not json"] {
            let refused = gl_issue_is_closed(unreadable);
            assert!(
                matches!(&refused, Err(AppError::Glab(_))),
                "{unreadable}: {refused:?}"
            );
        }
    }

    fn gitlab_rs_source() -> String {
        let src = include_str!("gitlab.rs").replace("\r\n", "\n");
        let src = src.split("\nmod tests {").next().unwrap().to_string();
        assert!(
            !src.contains("fn issue_close_reports_no_reason"),
            "tests stripped"
        );
        src
    }

    /// The state read and the write address one issue: the caller resolves the
    /// project once and hands it to both.
    #[test]
    fn issue_state_read_and_write_share_one_project() {
        use crate::github::issue::tests::{assert_mutants_fail, flat_body, in_order};
        let src = gitlab_rs_source();
        let pinned = |src: &str| {
            let read = flat_body(src, "gl_issue_closed_now");
            let write = flat_body(src, "set_issue_state");
            read.contains(
                "let out = run_glab( Some(repo_path), \
                 &[\"api\", &format!(\"projects/{enc}/issues/{number}\")], GLAB_NETWORK_TIMEOUT, )",
            ) && read.ends_with("gl_issue_is_closed(&out.stdout_lossy())")
                && !read.contains("project_path(")
                && in_order(
                    &write,
                    &[
                        "let endpoint = format!(\"projects/{enc}/issues/{number}\");",
                        "let state_arg = format!(\"state_event={event}\");",
                        "&[\"api\", \"--method\", \"PUT\", &endpoint, \"-f\", &state_arg],",
                    ],
                )
                && write.ends_with("Ok(gl_issue_is_closed(&out.stdout_lossy()).ok())")
                && !write.contains("project_path(")
        };
        assert_mutants_fail(
            &src,
            "async fn gl_issue_closed_now(",
            &[
                ("issues/{number}", "issues/1"),
                ("Some(repo_path),", "None,"),
                (
                    "gl_issue_is_closed(&out.stdout_lossy())\n}",
                    "gl_issue_is_closed(&out.stdout_lossy()).or(Ok(false))\n}",
                ),
            ],
            pinned,
        );
        assert_mutants_fail(
            &src,
            "async fn set_issue_state(",
            &[
                ("issues/{number}", "issues/1"),
                (
                    "&endpoint, \"-f\"",
                    "&format!(\"projects/{enc}/issues/1\"), \"-f\"",
                ),
                (
                    "Ok(gl_issue_is_closed(&out.stdout_lossy()).ok())",
                    "Ok(None)",
                ),
                // Appended after the intact expression, so only the tail check kills it.
                (
                    "Ok(gl_issue_is_closed(&out.stdout_lossy()).ok())\n}",
                    "Ok(gl_issue_is_closed(&out.stdout_lossy()).ok()).map(|_| None)\n}",
                ),
                ("state_event={event}", "state_event=close"),
            ],
            pinned,
        );
    }

    /// GitLab has no close reason: its close is never handed one, resolves the
    /// project once, reads the state before writing, and reports `Closed(None)`.
    #[test]
    fn issue_close_reports_no_reason() {
        use crate::github::issue::tests::{assert_mutants_fail, flat_body, in_order};
        let src = gitlab_rs_source();
        let pinned = |src: &str| {
            let flat = flat_body(src, "close_issue");
            flat.starts_with(
                "fn close_issue(repo_path: &str, number: u64) -> AppResult<IssueCloseOutcome> {",
            ) && in_order(
                &flat,
                &[
                    "let enc = encode_project(&project_path(repo_path).await?);",
                    "if gl_issue_closed_now(repo_path, &enc, number).await? { \
                     return Ok(IssueCloseOutcome::AlreadyClosed); }",
                    "let answer = set_issue_state(repo_path, &enc, number, \"close\").await?;",
                    "if !gl_issue_closed_after(repo_path, &enc, number, answer).await? { \
                     return Err(gl_state_kept(number, \"open\")); }",
                ],
            ) && flat.matches("Closed(").count() == 1
                && flat.matches("return ").count() == 2
                && flat.matches("let answer").count() == 1
                && flat.ends_with("Ok(IssueCloseOutcome::Closed(None))")
        };
        assert_mutants_fail(
            &src,
            "pub async fn close_issue(",
            &[
                (
                    "Closed(None)",
                    "Closed(Some(super::CloseReason::Completed))",
                ),
                (
                    "number: u64) -> AppResult<IssueCloseOutcome>",
                    "number: u64, _r: u8) -> AppResult<IssueCloseOutcome>",
                ),
                ("return Ok(IssueCloseOutcome::AlreadyClosed);", ""),
                ("&enc, number).await?", "&enc, 1).await?"),
                ("\"close\").await?", "\"close\").await.unwrap_or(None)"),
                ("if !gl_issue_closed_after(", "if gl_issue_closed_after("),
                ("number, answer)", "number, Some(true))"),
                (
                    "if !gl_issue_closed_after(",
                    "let answer = Some(true); if !gl_issue_closed_after(",
                ),
                (
                    "if !gl_issue_closed_after(",
                    "let answer = answer.or(Some(true)); if !gl_issue_closed_after(",
                ),
            ],
            pinned,
        );
    }

    /// The reopen resolves the project once, reads the state before writing, and
    /// refuses an answer that kept the issue closed.
    #[test]
    fn issue_reopen_reports_what_it_did() {
        use crate::github::issue::tests::{assert_mutants_fail, flat_body, in_order};
        let src = gitlab_rs_source();
        let pinned = |src: &str| {
            let flat = flat_body(src, "reopen_issue");
            flat.matches("return ").count() == 2
                && flat.matches("let answer").count() == 1
                && in_order(
                    &flat,
                    &[
                        "let enc = encode_project(&project_path(repo_path).await?);",
                        "if !gl_issue_closed_now(repo_path, &enc, number).await? { \
                         return Ok(IssueReopenOutcome::AlreadyOpen); }",
                        "let answer = set_issue_state(repo_path, &enc, number, \"reopen\").await?;",
                        "if gl_issue_closed_after(repo_path, &enc, number, answer).await? { \
                         return Err(gl_state_kept(number, \"closed\")); }",
                        "Ok(IssueReopenOutcome::Reopened)",
                    ],
                )
        };
        assert_mutants_fail(
            &src,
            "pub async fn reopen_issue(",
            &[
                ("if !gl_issue_closed_now(", "if gl_issue_closed_now("),
                ("return Ok(IssueReopenOutcome::AlreadyOpen);", ""),
                ("\"reopen\").await?", "\"reopen\").await.unwrap_or(None)"),
                ("if gl_issue_closed_after(", "if !gl_issue_closed_after("),
                ("number, answer)", "number, Some(false))"),
                (
                    "if gl_issue_closed_after(",
                    "let answer = Some(false); if gl_issue_closed_after(",
                ),
                (
                    "if gl_issue_closed_after(",
                    "let answer = answer.or(Some(false)); if gl_issue_closed_after(",
                ),
                (
                    "let enc =",
                    "return Ok(IssueReopenOutcome::Reopened); let enc =",
                ),
            ],
            pinned,
        );
    }

    /// An unreadable PUT answer is settled by re-reading the same issue, and a
    /// failed re-read is the shared may-be-saved error, never a guessed state.
    #[test]
    fn an_unreadable_state_answer_is_read_back() {
        use crate::github::issue::tests::{assert_mutants_fail, flat_body};
        let src = gitlab_rs_source();
        let pinned = |src: &str| {
            flat_body(src, "gl_issue_closed_after")
                == "fn gl_issue_closed_after( repo_path: &str, enc: &str, number: u64, \
                    answer: Option<bool>, ) -> AppResult<bool> { match answer { \
                    Some(closed) => Ok(closed), \
                    None => gl_issue_closed_now(repo_path, enc, number) .await \
                    .map_err(|_| crate::forge::saved_reply_unreadable(\"GitLab\", AppError::Glab)), }"
        };
        assert_mutants_fail(
            &src,
            "async fn gl_issue_closed_after(",
            &[
                ("Some(closed) => Ok(closed)", "Some(closed) => Ok(!closed)"),
                ("enc, number)\n", "enc, 1)\n"),
                (
                    ".await\n            .map_err(",
                    ".await\n            .or(Ok(true))\n            .map_err(",
                ),
                (
                    "None => gl_issue_closed_now",
                    "None => Ok(true), _ => gl_issue_closed_now",
                ),
                (
                    "crate::forge::saved_reply_unreadable(\"GitLab\", AppError::Glab)",
                    "AppError::Glab(\"unconfirmed\".into())",
                ),
            ],
            pinned,
        );
    }

    #[test]
    fn a_kept_state_names_the_issue_and_the_likely_cause() {
        let kept = gl_state_kept(7, "closed").to_string();
        assert!(kept.contains("GitLab kept issue #7 closed."), "{kept}");
        assert!(kept.contains("discussion may be locked"), "{kept}");
    }

    fn member(id: u64, username: &str) -> GlabMember {
        GlabMember {
            id,
            username: username.into(),
            avatar_url: String::new(),
        }
    }

    #[test]
    fn forge_user_list_member_endpoint_carries_page_size_and_page() {
        let endpoint = member_page_endpoint("g%2Fp", 3);
        assert_eq!(endpoint, "projects/g%2Fp/members/all?per_page=100&page=3");
        assert!(endpoint.contains(&format!("per_page={}", crate::forge::USER_LIST_PAGE_SIZE)));
    }

    #[test]
    fn forge_user_list_member_page_parses() {
        let rows = parse_member_page(
            r#"[{"id":7,"username":"amy","avatar_url":null},{"id":9,"username":"bob","avatar_url":"https://x/b.png"}]"#,
        )
        .expect("parses");
        assert_eq!(rows.len(), 2);
        let first = &rows[0];
        assert_eq!(first.id, 7);
        assert_eq!(first.username, "amy");
        assert_eq!(first.avatar_url, "", "a null avatar reads as empty");
        assert_eq!(rows[1].avatar_url, "https://x/b.png");
        assert!(parse_member_page("[]").expect("parses").is_empty());
        assert!(parse_member_page("not json").is_err());
    }

    /// Canned member page `page` (1-based) of `sizes[page - 1]` rows, named `u<page>-<i>`.
    fn canned_member_page(sizes: &[usize], page: usize) -> String {
        let rows = sizes.get(page - 1).copied().unwrap_or(0);
        let body: Vec<String> = (0..rows)
            .map(|i| format!(r#"{{"id":{i},"username":"u{page}-{i}"}}"#))
            .collect();
        format!("[{}]", body.join(","))
    }

    /// Walks canned member pages of `sizes[n]` rows each.
    async fn walk_canned_members(sizes: &[usize]) -> (Vec<GlabMember>, bool) {
        walk_members(|page| {
            let body = canned_member_page(sizes, page);
            async move { Ok(body) }
        })
        .await
        .expect("walks")
    }

    /// The resolver's walk over canned pages, with the number of pages it requested.
    async fn resolve_walk_canned(sizes: &[usize], wanted: &[&str]) -> (Vec<u64>, bool, usize) {
        let wanted: Vec<String> = wanted.iter().map(|w| w.to_string()).collect();
        let requests = std::cell::Cell::new(0);
        let (members, truncated) = walk_members_until_matched(&wanted, |page| {
            requests.set(requests.get() + 1);
            let body = canned_member_page(sizes, page);
            async move { Ok(body) }
        })
        .await
        .expect("walks");
        let ids = members.iter().map(|m| m.id).collect();
        (ids, truncated, requests.get())
    }

    #[tokio::test]
    async fn forge_user_list_resolver_walk_stops_at_the_last_requested_name() {
        let full = [100; 12];
        // Control: the picker's full walk over the same pages requests every page.
        let requests = std::cell::Cell::new(0);
        walk_members(|page| {
            requests.set(requests.get() + 1);
            let body = canned_member_page(&full, page);
            async move { Ok(body) }
        })
        .await
        .expect("walks");
        assert_eq!(requests.get(), crate::forge::USER_LIST_MAX_PAGES);

        let (ids, truncated, requests) = resolve_walk_canned(&full, &["u3-40", "u1-2"]).await;
        assert_eq!((ids.len(), truncated, requests), (300, false, 3));

        // A short page ends the list, matched or not.
        let (_, truncated, requests) = resolve_walk_canned(&[100, 7, 100], &["ghost"]).await;
        assert_eq!((truncated, requests), (false, 2));
    }

    /// A name past the cap still reaches the resolver as a miss on a cut list.
    #[tokio::test]
    async fn forge_user_list_resolver_walk_reports_a_miss_past_the_cap() {
        let (_, truncated, requests) = resolve_walk_canned(&[100; 12], &["u1-0", "u11-0"]).await;
        assert_eq!(
            (truncated, requests),
            (true, crate::forge::USER_LIST_MAX_PAGES)
        );

        let wanted: Vec<String> = vec!["u1-0".into(), "u11-0".into()];
        let (members, truncated) = walk_members_until_matched(&wanted, |page| {
            let body = canned_member_page(&[100; 12], page);
            async move { Ok(body) }
        })
        .await
        .expect("walks");
        let err = assignee_ids_from(&members, truncated, &wanted).expect_err("the miss fails");
        assert_eq!(
            err.to_string(),
            AppError::Glab(
                "could not match u11-0 to GitLab project members; the member list stops at the first 1000"
                    .into()
            )
            .to_string()
        );
    }

    #[tokio::test]
    async fn forge_user_list_gitlab_walk_carries_its_flag_to_the_members() {
        let (members, truncated) = walk_canned_members(&[100; 12]).await;
        assert_eq!((members.len(), truncated), (1000, true));

        let (members, truncated) = walk_canned_members(&[100, 7]).await;
        assert_eq!((members.len(), truncated), (107, false));
    }

    #[test]
    fn forge_user_list_gitlab_members_keep_every_username() {
        let list = member_list_from(
            vec![member(1, "me"), member(2, "amy"), member(1, "me")],
            false,
        );
        let ids: Vec<&str> = list.users.iter().map(|u| u.id.as_str()).collect();
        assert_eq!(ids, ["amy", "me"], "nobody excluded; deduped and sorted");
        assert!(!list.truncated);
        assert_eq!(list.ceiling, crate::forge::USER_LIST_CEILING);
        assert!(member_list_from(vec![member(1, "a")], true).truncated);
    }

    #[test]
    fn forge_user_list_resolver_names_misses_and_the_cap() {
        let members = [member(7, "amy"), member(9, "bob")];
        let all = assignee_ids_from(&members, false, &["bob".into(), "amy".into()]);
        assert_eq!(all.expect("all found"), [9, 7]);

        let one = assignee_ids_from(&members, false, &["amy".into(), "zed".into()])
            .expect_err("a miss fails the whole write");
        assert_eq!(
            one.to_string(),
            AppError::Glab("could not match zed to GitLab project members".into()).to_string()
        );

        let two = assignee_ids_from(&members, true, &["zed".into(), "amy".into(), "yan".into()])
            .expect_err("misses past the cap fail too");
        assert_eq!(
            two.to_string(),
            AppError::Glab(
                "could not match zed, yan to GitLab project members; the member list stops at the first 1000"
                    .into()
            )
            .to_string()
        );

        let none = assignee_ids_from(&members, true, &[]).expect("empty");
        assert!(none.is_empty());
    }

    #[test]
    fn rewritten_origin_preserves_transport_authority_and_git_suffix() {
        for (old_url, new_path, expected) in [
            (
                "https://gitlab.com/group/proj.git",
                "group/renamed",
                "https://gitlab.com/group/renamed.git",
            ),
            (
                "https://user@gitlab.example.com:8443/group/sub/proj",
                "group/sub/renamed",
                "https://user@gitlab.example.com:8443/group/sub/renamed",
            ),
            (
                "HTTPS://user:token@GitLab.Example.com:443/group/proj.git",
                "group/renamed",
                "HTTPS://user:token@GitLab.Example.com:443/group/renamed.git",
            ),
            (
                "ssh://git@gitlab.com/group/proj.git",
                "group/renamed",
                "ssh://git@gitlab.com/group/renamed.git",
            ),
            (
                "ssh://gitlab.com/group/proj.git",
                "group/renamed",
                "ssh://gitlab.com/group/renamed.git",
            ),
            (
                "ssh://git@GitLab.Example.com:2222/group/sub/proj",
                "group/sub/renamed",
                "ssh://git@GitLab.Example.com:2222/group/sub/renamed",
            ),
            (
                "git@gitlab.com:group/proj.git",
                "group/renamed",
                "git@gitlab.com:group/renamed.git",
            ),
            (
                "git@GitLab.Example.com:group/sub/proj",
                "group/sub/renamed",
                "git@GitLab.Example.com:group/sub/renamed",
            ),
            (
                "https://gitlab.com/group/sub/proj.git",
                "newgroup/proj",
                "https://gitlab.com/newgroup/proj.git",
            ),
            (
                "http://gitlab.example.com:8080/group/proj",
                "newgroup/proj",
                "http://gitlab.example.com:8080/newgroup/proj",
            ),
            (
                "ssh://git@[2001:db8::1]:2222/group/proj.git",
                "newgroup/proj",
                "ssh://git@[2001:db8::1]:2222/newgroup/proj.git",
            ),
            (
                "git@[2001:db8::1]:group/proj.git",
                "newgroup/proj",
                "git@[2001:db8::1]:newgroup/proj.git",
            ),
            ("gl:group/proj.git", "group/renamed", "gl:group/renamed.git"),
            (
                "git@gitlab_work:g/p.git",
                "g/renamed",
                "git@gitlab_work:g/renamed.git",
            ),
            (
                "gitlab_work:g/p.git",
                "g/renamed",
                "gitlab_work:g/renamed.git",
            ),
            (
                "https://host/g/p.git/",
                "g/renamed",
                "https://host/g/renamed.git",
            ),
            (
                "git+ssh://git@GitLab.Example.com:2222/group/proj.git",
                "group/renamed",
                "git+ssh://git@GitLab.Example.com:2222/group/renamed.git",
            ),
            (
                "git://GitLab.Example.com:9418/group/proj.git",
                "group/renamed",
                "git://GitLab.Example.com:9418/group/renamed.git",
            ),
            (
                "ssh+custom://host/g/p.git",
                "g/renamed",
                "ssh+custom://host/g/renamed.git",
            ),
        ] {
            assert_eq!(
                rewritten_origin_url(old_url, new_path).as_deref(),
                Some(expected),
                "{old_url}"
            );
        }
    }

    #[test]
    fn rewritten_origin_leaves_unparseable_urls_alone() {
        for old_url in [
            "",
            "garbage",
            "/local/path",
            "https://gitlab.com",
            "https://gitlab.com/",
            "https:///group/proj.git",
            "https://gitlab.com/.git",
            "https://gitlab.com:bad/group/proj",
            "ssh://git@gitlab.com/",
            "git@gitlab.com:",
            "git@:group/proj",
            "@gitlab.com:group/proj",
            "git@bad host:group/proj",
            "git@gitlab.com:group/proj\nother",
            "https://gitlab.com/group/proj?query",
            "https://gitlab.com/group/proj#fragment",
            "file:///group/proj",
        ] {
            assert_eq!(
                rewritten_origin_url(old_url, "group/new"),
                None,
                "{old_url}"
            );
        }
    }

    #[test]
    fn displayed_origin_removes_only_scheme_url_userinfo() {
        for (url, expected) in [
            (
                "https://oauth2:TOKEN@host:8443/g/p.git",
                "https://host:8443/g/p.git",
            ),
            ("https://user@host/g/p.git", "https://host/g/p.git"),
            ("https://host/g/p.git", "https://host/g/p.git"),
            ("ssh://git@host/g/p.git", "ssh://host/g/p.git"),
            ("git@host:g/p.git", "git@host:g/p.git"),
            ("gl:g/p.git", "gl:g/p.git"),
        ] {
            assert_eq!(displayed_origin_url(url), expected);
        }
    }

    #[test]
    fn origin_update_requires_the_expected_path_and_a_changed_url() {
        for (old_url, old_path, new_path, expected) in [
            (
                "https://host/g/p.git",
                "g/p",
                "g/new",
                Some("https://host/g/new.git"),
            ),
            ("gl:p.git", "g/p", "g/new", None),
            ("https://host/g/p.git", "g/other", "g/new", None),
            ("https://host/g/p.git", "g/p", "g/p", None),
            (" https://host/g/p.git ", "g/p", "g/p", None),
            (
                "git://host/g/p.git",
                "g/p",
                "g/new",
                Some("git://host/g/new.git"),
            ),
        ] {
            assert_eq!(
                origin_url_after(old_url, old_path, new_path).as_deref(),
                expected,
                "{old_url}"
            );
        }
    }

    #[test]
    fn origin_snapshot_comparison_trims_only_surrounding_whitespace() {
        let captured = "https://user@host/g/p.git";
        for (current, expected) in [
            (captured, true),
            (" https://user@host/g/p.git\r\n", true),
            ("https://user@host/other/p.git", false),
            ("https://user@other/g/p.git", false),
            ("https://other@host/g/p.git", false),
            ("ssh://user@host/g/p.git", false),
            ("", false),
        ] {
            assert_eq!(origin_matches_snapshot(captured, current), expected);
            assert_eq!(origin_matches_snapshot(current, captured), expected);
        }
    }

    #[test]
    fn exact_value_pattern_escapes_posix_ere_metacharacters() {
        for (value, expected) in [
            ("https://host/g/p.git", r"^https://host/g/p\.git$"),
            (
                "git+ssh://git@[2001:db8::1]:2222/g/p.git",
                r"^git\+ssh://git@\[2001:db8::1]:2222/g/p\.git$",
            ),
            (r"^.[$()|*+?{\]}", r"^\^\.\[\$\(\)\|\*\+\?\{\\]}$"),
        ] {
            assert_eq!(exact_value_pattern(value), expected);
        }
    }

    #[test]
    fn stored_origin_selects_the_first_nonempty_url() {
        for (output, expected) in [
            ("", None),
            (" \r\n\n", None),
            ("https://host/g/p.git\n", Some("https://host/g/p.git")),
            (
                " \r\n https://first/g/p.git \r\nhttps://second/g/p.git\n",
                Some("https://first/g/p.git"),
            ),
        ] {
            assert_eq!(first_stored_origin_url(output), expected);
        }
    }

    async fn origin_test_git(repo: &str, args: &[&str]) -> String {
        crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
            .trim()
            .to_string()
    }

    async fn origin_test_repo(url: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-gitlab-origin-move-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        origin_test_git(&repo, &["init", "-q"]).await;
        origin_test_git(&repo, &["remote", "add", "origin", url]).await;
        (dir, repo)
    }

    #[tokio::test]
    async fn origin_rewrite_updates_only_the_first_of_multiple_urls() {
        let (_dir, repo) = origin_test_repo("git+ssh://git@[2001:db8::1]:2222/g/p.git").await;
        origin_test_git(
            &repo,
            &[
                "config",
                "--add",
                "remote.origin.url",
                "https://second/g/p.git",
            ],
        )
        .await;
        let origin = project_origin_before_move(&repo).await.unwrap();
        assert_eq!(
            origin.stored_url,
            "git+ssh://git@[2001:db8::1]:2222/g/p.git"
        );
        assert_eq!(origin.expanded_url, origin.stored_url);
        rewrite_origin_after(
            &AppState::default(),
            &repo,
            &origin,
            "g/renamed",
            OriginMove::Rename,
        )
        .await
        .unwrap();
        let urls = origin_test_git(&repo, &["config", "--get-all", "remote.origin.url"]).await;
        assert_eq!(
            urls.lines().collect::<Vec<_>>(),
            [
                "git+ssh://git@[2001:db8::1]:2222/g/renamed.git",
                "https://second/g/p.git",
            ]
        );
    }

    #[tokio::test]
    async fn path_scoped_alias_allows_rename_but_discloses_transfer_outside_prefix() {
        let (dir, repo) = origin_test_repo("https://alias/g/p.git").await;
        origin_test_git(
            &repo,
            &[
                "config",
                "url.https://oauth2:TEST_TOKEN@host/g/.insteadOf",
                "https://alias/g/",
            ],
        )
        .await;
        let state = AppState::default();
        let origin = project_origin_before_move(&repo).await.unwrap();
        assert_eq!(origin.path, "g/p");
        rewrite_origin_after(&state, &repo, &origin, "g/renamed", OriginMove::Rename)
            .await
            .unwrap();
        assert_eq!(
            stored_origin_url(&repo).await.unwrap(),
            "https://alias/g/renamed.git"
        );
        let renamed = project_origin_before_move(&repo).await.unwrap();
        assert_eq!(
            renamed.expanded_url,
            "https://oauth2:TEST_TOKEN@host/g/renamed.git"
        );
        let before = std::fs::read(dir.path().join(".git/config")).unwrap();
        let error = rewrite_origin_after(
            &state,
            &repo,
            &renamed,
            "other/renamed",
            OriginMove::Transfer,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("Transferred on GitLab"));
        assert!(error.contains("set it to https://host/other/renamed.git manually"));
        assert!(!error.contains("TEST_TOKEN"));
        assert_eq!(
            std::fs::read(dir.path().join(".git/config")).unwrap(),
            before
        );
    }

    /// The compare-and-set write rides the config-write retry: a first-attempt loss
    /// still rewrites origin, and a lock held through the retry keeps the framed
    /// GitLab error, carrying the busy refusal instead of git's lock line, with origin
    /// untouched.
    #[tokio::test]
    async fn origin_rewrite_rides_out_a_lost_config_lock() {
        use crate::git::runner::{
            hold_config_lock, release_config_lock_before_attempt, CONFIG_LOCK_BUSY_LEAD,
            CONFIG_WRITE_ATTEMPT_HOOK,
        };
        let (dir, repo) = origin_test_repo("https://host/g/p.git").await;
        let lock = dir.path().join(".git").join("config.lock");
        let state = AppState::default();
        let origin = project_origin_before_move(&repo).await.unwrap();

        hold_config_lock(dir.path());
        let error = rewrite_origin_after(&state, &repo, &origin, "g/held", OriginMove::Rename)
            .await
            .unwrap_err()
            .to_string();
        std::fs::remove_file(&lock).unwrap();
        assert!(
            error.contains(
                "Renamed on GitLab, but the local 'origin' remote couldn't be updated — \
                 set it to https://host/g/held.git manually."
            ),
            "{error}"
        );
        assert!(
            error.contains(&format!(
                "({CONFIG_LOCK_BUSY_LEAD}the 'origin' remote wasn't changed.)"
            )),
            "{error}"
        );
        // Neither git's raw line nor any spelling of the lock's path reaches the copy.
        assert!(!error.contains("could not lock config file"), "{error}");
        assert!(!error.contains(".git/config"), "{error}");
        assert!(!error.contains(".git\\config"), "{error}");
        assert!(!error.contains("config.lock"), "{error}");
        assert!(
            !error.contains(&dir.path().to_string_lossy().into_owned()),
            "{error}"
        );
        assert_eq!(
            stored_origin_url(&repo).await.unwrap(),
            "https://host/g/p.git"
        );

        hold_config_lock(dir.path());
        let (hook, attempts) = release_config_lock_before_attempt(lock, 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                rewrite_origin_after(&state, &repo, &origin, "g/renamed", OriginMove::Rename),
            )
            .await
            .unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(
            stored_origin_url(&repo).await.unwrap(),
            "https://host/g/renamed.git"
        );
    }

    #[tokio::test]
    async fn origin_rewrite_preserves_a_concurrently_changed_origin() {
        let (_dir, repo) = origin_test_repo("https://host/g/p.git").await;
        let origin = project_origin_before_move(&repo).await.unwrap();
        let changed = "https://host/other/p.git";
        origin_test_git(&repo, &["remote", "set-url", "origin", changed]).await;
        let error = rewrite_origin_after(
            &AppState::default(),
            &repo,
            &origin,
            "g/renamed",
            OriginMove::Rename,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("changed while"));
        assert_eq!(stored_origin_url(&repo).await.unwrap(), changed);
    }

    #[tokio::test]
    async fn origin_rewrite_preserves_stored_url_and_invalidates_expanded_cache() {
        let (_dir, repo) = origin_test_repo("https://host/g/p.git").await;
        origin_test_git(
            &repo,
            &[
                "config",
                "url.https://oauth2:TEST_TOKEN@host/.insteadOf",
                "https://host/",
            ],
        )
        .await;
        let cached = crate::git::remote::git_remote_url(repo.clone(), "origin".into())
            .await
            .unwrap();
        assert_eq!(cached, "https://oauth2:TEST_TOKEN@host/g/p.git");
        let origin = project_origin_before_move(&repo).await.unwrap();
        assert_eq!(origin.stored_url, "https://host/g/p.git");
        assert_eq!(origin.expanded_url, cached);
        rewrite_origin_after(
            &AppState::default(),
            &repo,
            &origin,
            "newgroup/p",
            OriginMove::Transfer,
        )
        .await
        .unwrap();
        assert_eq!(
            stored_origin_url(&repo).await.unwrap(),
            "https://host/newgroup/p.git"
        );
        assert_eq!(
            crate::git::remote::git_remote_url(repo, "origin".into())
                .await
                .unwrap(),
            "https://oauth2:TEST_TOKEN@host/newgroup/p.git"
        );
    }

    #[tokio::test]
    async fn origin_rewrite_leaves_an_unchanged_project_untouched() {
        let (dir, repo) = origin_test_repo("https://host/g/p.git").await;
        let origin = project_origin_before_move(&repo).await.unwrap();
        let before = std::fs::read(dir.path().join(".git/config")).unwrap();
        rewrite_origin_after(
            &AppState::default(),
            &repo,
            &origin,
            "g/p",
            OriginMove::Rename,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(dir.path().join(".git/config")).unwrap(),
            before
        );
    }

    #[tokio::test]
    async fn origin_rewrite_discloses_an_alias_that_supplies_the_namespace() {
        let (_dir, repo) = origin_test_repo("gl:p.git").await;
        origin_test_git(
            &repo,
            &[
                "config",
                "url.https://oauth2:TEST_TOKEN@host/g/.insteadOf",
                "gl:",
            ],
        )
        .await;
        let origin = project_origin_before_move(&repo).await.unwrap();
        assert_eq!(origin.path, "g/p");
        let error = rewrite_origin_after(
            &AppState::default(),
            &repo,
            &origin,
            "g/renamed",
            OriginMove::Rename,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("Renamed on GitLab"));
        assert!(error.contains("set it to https://host/g/renamed.git manually"));
        assert!(!error.contains("TEST_TOKEN"));
        assert_eq!(stored_origin_url(&repo).await.unwrap(), "gl:p.git");
    }

    #[test]
    fn updated_project_path_reads_only_the_returned_full_path() {
        for (body, expected) in [
            (
                r#"{"path_with_namespace":"canonical/sub/project","id":42,"name":null}"#,
                Some("canonical/sub/project"),
            ),
            ("", None),
            ("not json", None),
            ("{}", None),
            (r#"{"path_with_namespace":null}"#, None),
            (r#"{"path_with_namespace":42}"#, None),
            (r#"{"path_with_namespace":""}"#, None),
            (r#"{"path_with_namespace":"  "}"#, None),
        ] {
            assert_eq!(updated_project_path(body.as_bytes()).as_deref(), expected);
        }
    }

    #[test]
    fn rename_fallback_replaces_only_the_last_segment() {
        for (old_path, new_name, expected) in [
            ("group/proj", "renamed", "group/renamed"),
            ("group/sub/proj", " renamed ", "group/sub/renamed"),
            ("group/sub/proj", "proj", "group/sub/proj"),
        ] {
            assert_eq!(renamed_project_path(old_path, new_name), expected);
        }
    }

    #[test]
    fn transfer_fallback_preserves_the_last_segment() {
        for (old_path, namespace, expected) in [
            ("group/sub/proj", "newgroup", "newgroup/proj"),
            ("group/proj", "newgroup/sub", "newgroup/sub/proj"),
            ("group/sub/proj", " /newgroup/sub/ ", "newgroup/sub/proj"),
        ] {
            assert_eq!(transferred_project_path(old_path, namespace), expected);
        }
    }

    #[test]
    fn an_unreachable_host_rejects_the_sign_in_probe_instead_of_signing_out() {
        let exit = |code: i32, stderr: &str| {
            Ok(GlabOutput {
                stdout: Vec::new(),
                stderr: stderr.to_string(),
                code,
            })
        };
        let unreachable = "Couldn't reach gitlab.example to check the GitLab sign-in.";
        for (label, probe, expected) in [
            ("signed in", exit(0, ""), Ok(true)),
            (
                "network stderr",
                exit(1, "dial tcp: lookup gitlab.example: no such host"),
                Err(unreachable),
            ),
            (
                "runner timeout",
                Err(AppError::Timeout(30)),
                Err(unreachable),
            ),
            (
                // Measured verbatim through a local 502 proxy.
                "502 proxy",
                exit(1, r#"Post "https://gitlab.com/oauth/token": Bad Gateway"#),
                Err(unreachable),
            ),
            (
                "503",
                exit(
                    1,
                    r#"Post "https://gitlab.com/oauth/token": Service Unavailable"#,
                ),
                Err(unreachable),
            ),
            (
                "revoked session",
                exit(
                    1,
                    r#"Post "https://gitlab.com/oauth/token": oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.""#,
                ),
                Ok(false),
            ),
            ("401", exit(1, "401 Unauthorized: invalid token"), Ok(false)),
            (
                "not logged in",
                exit(1, "x gitlab.example: not logged in"),
                Ok(false),
            ),
            (
                "rate limit",
                exit(1, "429 Too Many Requests: retry later"),
                Ok(false),
            ),
        ] {
            let outcome = gitlab_auth_outcome(probe, "gitlab.example");
            match expected {
                Ok(authenticated) => {
                    assert_eq!(outcome.ok(), Some(authenticated), "{label}");
                }
                Err(message) => {
                    assert!(
                        matches!(&outcome, Err(AppError::Glab(m)) if m == message),
                        "{label}: {outcome:?}"
                    );
                }
            }
        }
        // Any other runner failure is not reinterpreted.
        assert!(matches!(
            gitlab_auth_outcome(Err(AppError::GlabNotFound), "gitlab.example"),
            Err(AppError::GlabNotFound)
        ));
    }

    #[test]
    fn publish_create_timeout_keeps_timeout_first_and_appends_hedge() {
        let error = gl_publish_create_error("demo", AppError::Timeout(120));
        let AppError::Glab(message) = error else {
            panic!("a publish timeout must carry partial-publish guidance");
        };
        assert_eq!(
            message.lines().next(),
            Some("GitLab CLI timed out after 120s."),
        );
        let hedge = message.lines().last().unwrap();
        assert!(
            hedge.contains("project demo may have been created"),
            "{hedge}"
        );
        assert!(hedge.contains("Check your GitLab projects before retrying"));
        assert!(
            !message.to_ascii_lowercase().contains("was created"),
            "{message}"
        );
        assert!(matches!(
            gl_publish_create_error("demo", AppError::GlabNotFound),
            AppError::GlabNotFound,
        ));
    }

    /// `publish_repo`'s local guards precede its first network call, pinned by source:
    /// no test may run it (`glab api user` follows the origin check). The mutation
    /// controls run on the carved text.
    #[test]
    fn gitlab_publish_guards_precede_the_network_existing_origin() {
        fn guards_precede(body: &str) -> bool {
            let network = [
                "current_user(",
                "run_glab(",
                "clone_credential_config(",
                "run_git_mutating_with_creds_for_branch(",
            ]
            .iter()
            .filter_map(|marker| body.find(marker))
            .min();
            let origin = body.find("refuse_existing_origin(repo_path).await?;");
            let fail_open = body.lines().any(|line| {
                line.contains("refuse_existing_origin(")
                    && (line.contains("unwrap_or(") || line.contains(".ok()"))
            });
            match (body.find("publish_branch("), origin, network) {
                (Some(branch), Some(origin), Some(network)) => {
                    branch < network && origin < network && !fail_open
                }
                _ => false,
            }
        }
        fn without(body: &str, needle: &str) -> String {
            body.lines()
                .filter(|line| !line.contains(needle))
                .collect::<Vec<_>>()
                .join("\n")
        }
        fn moved_after(body: &str, needle: &str, anchor: &str) -> String {
            let moved = body.lines().find(|line| line.contains(needle)).unwrap();
            let mut out = Vec::new();
            for line in body.lines().filter(|line| !line.contains(needle)) {
                out.push(line);
                if line.contains(anchor) {
                    out.push(moved);
                }
            }
            out.join("\n")
        }
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("gitlab.rs"), "publish_repo");
        assert!(guards_precede(&body), "{body}");
        assert!(
            !body.contains("\"get-url\""),
            "the inline origin read is gone"
        );
        let mutants = [
            (
                "origin check deleted",
                without(&body, "refuse_existing_origin("),
            ),
            (
                "origin check after current_user",
                moved_after(&body, "refuse_existing_origin(", "current_user("),
            ),
            ("publish_branch deleted", without(&body, "publish_branch(")),
        ];
        for (what, mutant) in mutants {
            assert_ne!(mutant, body, "{what}: the mutation changed nothing");
            assert!(!guards_precede(&mutant), "{what}");
        }
    }

    /// A publishing refusal at the publish push leads with the created project on line
    /// one (kind glab), its own sentence on line two; any other push error passes bare.
    #[test]
    fn gl_publish_push_error_discloses_only_publishing_refusals() {
        const LEAD: &str = "Publishing didn't finish, but the project WAS created at me/demo \
                            on GitLab and added as the origin remote.";
        for refusal in [
            AppError::BranchKeptLocal {
                branch: "feat/x".into(),
            },
            AppError::BranchIsAgentSession {
                branch: "gd/session/x".into(),
            },
        ] {
            let own = refusal.to_string();
            let AppError::Glab(message) = gl_publish_push_error("me/demo", refusal) else {
                panic!("{own}: a refusal after the create is disclosed as glab");
            };
            let lines: Vec<&str> = message.lines().collect();
            assert_eq!(lines, [LEAD, own.as_str()], "{own}");
            assert!(lines[0].contains("WAS created"));
            for absent in ["push manually", "retry", "\u{2014}"] {
                assert!(!lines[0].contains(absent), "{absent}: {message}");
            }
        }
        for other in [
            AppError::Git {
                code: 128,
                stderr: "fatal: unable to access origin".into(),
            },
            AppError::Timeout(5),
        ] {
            let own = other.to_string();
            let passed = gl_publish_push_error("me/demo", other);
            assert!(
                matches!(
                    passed,
                    AppError::Git { code: 128, .. } | AppError::Timeout(5)
                ),
                "{own}: {passed:?}"
            );
            assert_eq!(passed.to_string(), own);
        }
    }

    /// `publish_repo`'s push maps its error through the disclosure helper, and the helper
    /// discloses only the shared publishing refusals; pinned by source (no test may run
    /// the route), with the mutation controls on the carved text.
    #[test]
    fn gitlab_publish_discloses_a_refusal_at_the_push() {
        use crate::github::repo_meta::tests::wiring_body;
        const RUNNER: &str = "run_git_mutating_with_creds_for_branch(";
        const MAP: &str = "gl_publish_push_error(&project_path, e)";
        fn mapped_after_the_push(body: &str) -> bool {
            let Some(push) = body.find(RUNNER) else {
                return false;
            };
            let tail = &body[push..];
            let ok = tail.find("Ok(").unwrap_or(tail.len());
            tail[..ok].contains(MAP)
        }
        fn helper_discloses(body: &str) -> bool {
            body.contains("is_publishing_refusal(&") && body.contains("added as the origin remote.")
        }
        let source = include_str!("gitlab.rs");
        let body = wiring_body(source, "publish_repo");
        let helper = wiring_body(source, "gl_publish_push_error");
        assert!(mapped_after_the_push(&body), "{body}");
        assert!(helper_discloses(&helper), "{helper}");

        let map_line = body.lines().find(|line| line.contains(MAP)).unwrap();
        let deleted: String = body
            .lines()
            .filter(|line| !line.contains(MAP))
            .collect::<Vec<_>>()
            .join("\n");
        let mut moved = Vec::new();
        for line in body.lines().filter(|line| !line.contains(MAP)) {
            if line.contains(RUNNER) {
                moved.push(map_line);
            }
            moved.push(line);
        }
        let moved = moved.join("\n");
        for (what, mutant) in [
            ("map_err deleted", deleted),
            ("map_err above the push", moved),
        ] {
            assert_ne!(mutant, body, "{what}: the mutation changed nothing");
            assert!(!mapped_after_the_push(&mutant), "{what}");
        }
        let blind = helper.replace("is_publishing_refusal(&", "matches_nothing(&");
        assert_ne!(blind, helper, "the helper mutation changed nothing");
        assert!(!helper_discloses(&blind), "refusal check removed");
    }

    #[test]
    fn created_project_cli_failures_keep_creation_on_line_one() {
        let hint = gl_created_project_hint("alice", "demo");
        for error in [
            AppError::Glab("HTTP 503\nupstream unavailable".into()),
            AppError::Git {
                code: 128,
                stderr: "fatal: could not add origin\npermission denied".into(),
            },
        ] {
            let detail = error.to_string();
            let message = gl_created_project_error(&hint, error).to_string();
            let first = message.lines().next().unwrap();
            assert!(first.contains("WAS created"), "{first}");
            assert!(first.contains("alice/demo"), "{first}");
            assert_eq!(
                message,
                format!("Publishing didn't finish, but {hint}.\n{detail}")
            );
        }
    }

    #[tokio::test]
    async fn publish_validation_failure_never_claims_creation() {
        let state = AppState::default();
        let error = publish_repo(&state, "", "", true, "", &[])
            .await
            .unwrap_err();
        let AppError::InvalidArgument(message) = error else {
            panic!("an empty project name must fail before creation");
        };
        assert_eq!(message, "a project name is required");
        assert!(!message.to_ascii_lowercase().contains("was created"));
    }

    #[test]
    fn access_uncertainty_keeps_only_single_line_technical_detail() {
        let error = gl_unreadable("the user", "could not parse the GitLab user: boom".into());
        let reason = format!(
            "could not identify the signed-in GitLab user: {}",
            access_error_detail(&error),
        );
        let access = write_access_fields(0, Some(reason));
        assert_eq!(
            access.unknown_reason.as_deref(),
            Some("could not identify the signed-in GitLab user: could not parse the GitLab user: boom"),
        );
        assert_eq!(
            access_error_detail(&AppError::Glab("HTTP 500\nupstream unavailable".into())),
            "HTTP 500 upstream unavailable",
        );
        assert_eq!(
            access_error_detail(&gl_unreadable("the user", "line one\nline two".into())),
            "line one line two",
        );
    }

    #[test]
    fn gitlab_unreadable_keeps_the_detail_on_its_own_line() {
        let detail = "could not parse GitLab response: boom";
        assert_eq!(
            gl_unreadable("the response", detail.into()).to_string(),
            "Couldn't read the response from GitLab.\ncould not parse GitLab response: boom"
        );
    }

    #[test]
    fn a_created_project_parse_failure_leads_with_the_was_created_fact() {
        let hint = gl_created_project_hint("alice", "demo");
        let message = gl_created_project_unreadable(
            &hint,
            "could not parse the created project: expected value at line 1 column 1".into(),
        )
        .to_string();
        let mut lines = message.lines();
        // The toast headline is line one alone (`firstMeaningfulLine`,
        // `src/lib/error-summary.ts`), so a user who stops reading there still learns
        // the project exists and a retry would collide with it.
        let first = lines.next().unwrap_or_default();
        assert!(first.contains("WAS created"), "first line: {first}");
        assert!(first.contains("alice/demo"), "first line: {first}");
        assert_eq!(
            lines.next(),
            Some("could not parse the created project: expected value at line 1 column 1"),
        );
    }

    #[tokio::test]
    async fn status_login_retries_failures_and_caches_success() {
        let cell = AsyncMutex::new(None);
        assert_eq!(resolve_status_login(&cell, async { None }).await, None);
        assert!(cell.lock().await.is_none());
        assert_eq!(
            resolve_status_login(&cell, async { Some("alice".to_string()) }).await,
            Some("alice".to_string()),
        );
        assert_eq!(
            resolve_status_login(&cell, async { panic!("cached login must not be probed") }).await,
            Some("alice".to_string()),
        );
    }

    #[tokio::test]
    async fn status_login_expiry_refreshes_the_viewer() {
        let cell = AsyncMutex::new(Some(StatusLogin {
            login: "alice".to_string(),
            resolved_at: Instant::now() - STATUS_LOGIN_TTL,
        }));
        assert_eq!(
            resolve_status_login(&cell, async { Some("bob".to_string()) }).await,
            Some("bob".to_string()),
        );
        assert_eq!(
            resolve_status_login(&cell, async { panic!("fresh login must be cached") }).await,
            Some("bob".to_string()),
        );
    }

    #[tokio::test]
    async fn status_login_failed_refresh_discards_stale_viewer_and_retries() {
        let cell = AsyncMutex::new(Some(StatusLogin {
            login: "alice".to_string(),
            resolved_at: Instant::now() - STATUS_LOGIN_TTL,
        }));
        assert_eq!(resolve_status_login(&cell, async { None }).await, None);
        assert!(cell.lock().await.is_none());
        assert_eq!(
            resolve_status_login(&cell, async { Some("bob".to_string()) }).await,
            Some("bob".to_string()),
        );
    }

    #[tokio::test]
    async fn host_status_login_is_shared_by_every_repo_on_the_host() {
        let host = "shared-login.test";
        *status_login_cell(&HOST_STATUS_LOGINS, host).lock().await = Some(StatusLogin {
            login: "alice".to_string(),
            resolved_at: Instant::now(),
        });
        for repo in ["C:/gd-missing/repo-a", "C:/gd-missing/repo-b"] {
            assert_eq!(
                cached_host_status_login(host, repo).await,
                Some("alice".to_string()),
                "{repo}",
            );
        }
    }

    /// The web URL resolves purely from `origin` — no `glab` spawn — for https,
    /// scp-style ssh, and a self-managed host with a subgroup path and a port (real
    /// repo, temp_dir, git on PATH).
    ///
    /// A FRESH temp repo per remote form — `git_remote_url`'s TTL cache is keyed by
    /// `(repo_path, name)`, and this test's raw `git remote add` bypasses the
    /// app-side commands that invalidate it, so reusing one path across iterations
    /// would serve the first remote's cached URL to every later assertion.
    #[tokio::test]
    async fn repo_url_resolves_from_origin_without_glab() {
        async fn run(repo: &str, args: &[&str]) {
            let _ = crate::git::runner::run_git(
                Some(repo),
                args,
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await;
        }

        for (tag, remote, want) in [
            (
                "https",
                "https://gitlab.com/group/sub/repo.git",
                "https://gitlab.com/group/sub/repo",
            ),
            (
                "scp",
                "git@gitlab.com:group/sub/repo.git",
                "https://gitlab.com/group/sub/repo",
            ),
            (
                "self-managed",
                "https://gitlab.acme.corp:8443/team/svc.git",
                "https://gitlab.acme.corp:8443/team/svc",
            ),
        ] {
            let dir = tempfile::Builder::new()
                .prefix(&format!("gd-gitlab-repo-url-{tag}-"))
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            let repo_s = repo.to_string_lossy().into_owned();
            run(&repo_s, &["init", "-q"]).await;
            run(&repo_s, &["remote", "add", "origin", remote]).await;
            assert_eq!(repo_url(&repo_s).await.unwrap(), want);
        }
    }

    /// The MR edit PUT sends `target_branch` only when retargeting — the no-base
    /// form must stay the title/description-only request.
    #[test]
    fn edit_mr_fields_carry_target_branch_only_when_given() {
        let plain = edit_mr_fields("T", "D", None);
        assert_eq!(
            plain,
            vec![("title", "T".to_string()), ("description", "D".to_string())]
        );

        let retarget = edit_mr_fields("T", "D", Some("main"));
        assert_eq!(retarget[..plain.len()], plain[..]);
        assert_eq!(
            retarget[plain.len()..],
            [("target_branch", "main".to_string())]
        );
    }

    /// The hook body carries the secret token only when the form supplied one:
    /// an absent/empty token must leave the key out entirely, or the request
    /// would clear GitLab's stored secret (it never returns it to re-send).
    /// Event flags are real JSON booleans; `-f` is `--raw-field`, so the old
    /// form sent the strings "true"/"false" — GitLab accepts either.
    #[test]
    fn hook_body_carries_the_token_only_when_set() {
        let input = |token: Option<&str>| GitLabHookInput {
            url: "https://example.com/hook".to_string(),
            token: token.map(str::to_string),
            enable_ssl_verification: true,
            events: vec!["push_events".to_string()],
        };

        let with = hook_body(&input(Some("s3cret"))).unwrap();
        assert_eq!(with["url"], "https://example.com/hook");
        assert_eq!(with["token"], "s3cret");
        assert_eq!(with["push_events"], serde_json::json!(true));
        assert_eq!(with["issues_events"], serde_json::json!(false));
        assert_eq!(with["enable_ssl_verification"], serde_json::json!(true));

        for absent in [
            hook_body(&input(None)).unwrap(),
            hook_body(&input(Some(""))).unwrap(),
        ] {
            assert!(
                absent.get("token").is_none(),
                "token key omitted entirely: {absent}"
            );
        }
    }

    /// A mask refusal gets the explanatory rewrite; the other measured 400s
    /// pass through with GitLab's own message (substring match, not exhaustive).
    #[test]
    fn mask_rejection_matches_measured_renderings() {
        assert!(is_mask_rejection(
            "glab: map[message:map[value:[is invalid]]]"
        ));
        assert!(is_mask_rejection("value is invalid"));
        assert!(is_mask_rejection(
            "masked variables must be at least 8 characters"
        ));
        assert!(!is_mask_rejection(
            "glab: map[message:map[key:[has already been taken]]]"
        ));
    }

    /// The manual-pipeline body: the ref plus the REST `variables[]` array.
    #[test]
    fn pipeline_body_carries_ref_and_variables_array() {
        let body = pipeline_body(
            "main",
            vec![serde_json::json!({ "key": "DEPLOY_ENV", "value": "prod" })],
        );
        assert_eq!(
            body,
            serde_json::json!({
                "ref": "main",
                "variables": [{ "key": "DEPLOY_ENV", "value": "prod" }],
            })
        );
    }

    /// The create body carries the key; an update addresses it in the endpoint,
    /// so repeating it in the body would read as a rename. Both flags are real
    /// JSON booleans, and the value itself never touches argv.
    #[test]
    fn variable_body_sends_the_key_on_create_only() {
        let created = variable_body(true, "DEPLOY_ENV", "s3cret", true, false);
        assert_eq!(created["key"], "DEPLOY_ENV");
        assert_eq!(created["value"], "s3cret");
        assert_eq!(created["protected"], serde_json::json!(true));
        assert_eq!(created["masked"], serde_json::json!(false));

        let updated = variable_body(false, "DEPLOY_ENV", "s3cret", false, true);
        assert!(
            updated.get("key").is_none(),
            "an update omits the key entirely: {updated}"
        );
        assert_eq!(updated["value"], "s3cret");
        assert_eq!(updated["protected"], serde_json::json!(false));
        assert_eq!(updated["masked"], serde_json::json!(true));
    }

    /// `(iid, position, size)` per MR, sorted — the readable shape of an inference.
    fn chain_of(open: &[(u64, &str, &str)]) -> Vec<(u64, String, u32, u32)> {
        let mut rows: Vec<(u64, String, u32, u32)> = infer_mr_stacks(open)
            .into_iter()
            .map(|(iid, (id, position, size))| (iid, id, position, size))
            .collect();
        rows.sort();
        rows
    }

    #[test]
    fn infer_mr_stacks_marks_a_linear_chain_bottom_first() {
        // A (feat-a → main) ← B (feat-b → feat-a): B targets A's source branch.
        let rows = chain_of(&[(7, "feat-a", "main"), (8, "feat-b", "feat-a")]);
        assert_eq!(
            rows,
            vec![(7, "mr-7".to_string(), 1, 2), (8, "mr-7".to_string(), 2, 2),]
        );
        // Three deep, and list order must not matter.
        let rows = chain_of(&[
            (30, "feat-c", "feat-b"),
            (10, "feat-a", "main"),
            (20, "feat-b", "feat-a"),
        ]);
        assert_eq!(
            rows,
            vec![
                (10, "mr-10".to_string(), 1, 3),
                (20, "mr-10".to_string(), 2, 3),
                (30, "mr-10".to_string(), 3, 3),
            ]
        );
    }

    #[test]
    fn infer_mr_stacks_leaves_ambiguous_shapes_unmarked() {
        // Branching stack: two open MRs both target feat-a. GitHub disallows the
        // shape, so the whole chain stays unmarked rather than picking an order.
        assert!(infer_mr_stacks(&[
            (1, "feat-a", "main"),
            (2, "feat-b", "feat-a"),
            (3, "feat-c", "feat-a"),
        ])
        .is_empty());
        // Two open MRs sharing a source branch identify no unique parent.
        assert!(infer_mr_stacks(&[
            (1, "feat-a", "main"),
            (2, "feat-a", "release"),
            (3, "feat-b", "feat-a"),
        ])
        .is_empty());
    }

    /// Rows as `list_prs` returns them: stacks already annotated, state in GitLab's
    /// uppercase neutral casing.
    fn row(number: u64, head: &str, base: &str, stack: Option<(&str, u32, u32)>) -> PrInfo {
        PrInfo {
            number,
            url: String::new(),
            title: format!("MR {number}"),
            base_ref_name: base.to_string(),
            head_ref_name: head.to_string(),
            is_draft: false,
            state: "OPEN".to_string(),
            author: None,
            labels: Vec::new(),
            created_at: String::new(),
            head_sha: String::new(),
            stack: stack.map(|(id, position, size)| PrStackInfo {
                id: id.to_string(),
                position,
                size,
            }),
            stack_unknown: false,
            cross_repository: false,
        }
    }

    /// The same row from a FORK: its source branch name is a coincidence, not a link.
    fn fork_row(number: u64, head: &str, base: &str) -> PrInfo {
        PrInfo {
            cross_repository: true,
            ..row(number, head, base, None)
        }
    }

    #[test]
    fn apply_mr_stacks_ignores_fork_rows() {
        // A fork MR whose source branch happens to be named `feat-a` — the same name
        // the real chain's bottom uses. Counted, it would make `feat-a` an ambiguous
        // parent and poison the whole chain.
        let mut prs = vec![
            fork_row(99, "feat-a", "main"),
            row(7, "feat-a", "main", None),
            row(8, "feat-b", "feat-a", None),
        ];
        apply_mr_stacks(&mut prs);
        // The fork row is never a member…
        assert!(prs[0].stack.is_none());
        // …and the real chain still marks, bottom→top.
        let bottom = prs[1].stack.as_ref().expect("MR 7 is the chain bottom");
        let top = prs[2].stack.as_ref().expect("MR 8 is the chain top");
        assert_eq!(
            (bottom.id.as_str(), bottom.position, bottom.size),
            ("mr-7", 1, 2)
        );
        assert_eq!((top.id.as_str(), top.position, top.size), ("mr-7", 2, 2));
    }

    #[test]
    fn mr_stack_from_rows_filters_by_id_sorts_and_lowercases_state() {
        // Two chains plus an unstacked MR; the chain rows are deliberately out of
        // position order in the list.
        let open = vec![
            row(2, "a2", "a1", Some(("mr-1", 2, 2))),
            row(9, "solo", "main", None),
            row(6, "b2", "b1", Some(("mr-5", 2, 2))),
            row(1, "a1", "main", Some(("mr-1", 1, 2))),
            row(5, "b1", "release", Some(("mr-5", 1, 2))),
        ];

        let (stack, members) = mr_stack_from_rows(&open, 2);
        let stack = stack.expect("MR 2 is in a chain");
        assert_eq!(
            (stack.id.as_str(), stack.position, stack.size),
            ("mr-1", 2, 2)
        );
        // Only the SAME chain's rows, sorted bottom→top — never the other chain's.
        assert_eq!(
            members.iter().map(|m| m.number).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(members[0].position, 1);
        assert_eq!(members[0].head_ref_name, "a1");
        assert_eq!(members[0].base_ref_name, "main");
        assert_eq!(members[0].title, "MR 1");
        // Provider-neutral lowercase, from GitLab's uppercase row state.
        assert_eq!(members[0].state, "open");

        // The other chain resolves independently.
        let (stack, members) = mr_stack_from_rows(&open, 6);
        assert_eq!(stack.expect("MR 6 is in a chain").id, "mr-5");
        assert_eq!(
            members.iter().map(|m| m.number).collect::<Vec<_>>(),
            vec![5, 6]
        );

        // An unstacked MR, and one absent from the list entirely.
        assert!(mr_stack_from_rows(&open, 9).0.is_none());
        assert!(mr_stack_from_rows(&open, 9).1.is_empty());
        assert!(mr_stack_from_rows(&open, 404).0.is_none());
    }

    // ── Server-side list filters ──────────────────────────────────────────────

    fn filter_of(
        assigned_to_me: bool,
        review_requested_me: bool,
        authors: &[&str],
        labels: &[&str],
    ) -> RemoteListFilter {
        let own = |v: &[&str]| v.iter().map(|s| (*s).to_string()).collect();
        RemoteListFilter {
            assigned_to_me,
            review_requested_me,
            teams: Vec::new(),
            authors: own(authors),
            labels: own(labels),
        }
    }

    fn plan(
        resource: &str,
        states: &[&str],
        is_pr: bool,
        filter: &RemoteListFilter,
    ) -> GlFilterPlan {
        plan_filtered_list("grp%2Fproj", resource, states, is_pr, Some("me"), filter)
            .expect("valid filter")
            .expect("an expressible filter yields a plan")
    }

    #[test]
    fn the_mine_group_fans_out_first_and_the_rest_stay_client_side() {
        // All three groups active: mine wins the server side, authors and labels
        // come back as client predicates over the union.
        let f = filter_of(true, true, &["octocat"], &["bug"]);
        assert_eq!(
            plan("merge_requests", &["opened"], true, &f),
            GlFilterPlan {
                endpoints: vec![
                    "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&assignee_username[]=me".to_string(),
                    "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&reviewer_username=me".to_string(),
                ],
                authors: vec!["octocat".to_string()],
                labels: vec!["bug".to_string()],
            }
        );
        // Only the TRUE mine members get a leg.
        let assignee_only = filter_of(true, false, &[], &[]);
        assert_eq!(
            plan("merge_requests", &["opened"], true, &assignee_only).endpoints,
            ["projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&assignee_username[]=me"]
        );
    }

    #[test]
    fn authors_then_labels_take_the_server_side_when_mine_is_off() {
        // Authors fan out, labels remain the client predicate.
        let f = filter_of(false, false, &["octocat", "dependabot"], &["bug"]);
        let p = plan("merge_requests", &["opened"], true, &f);
        assert_eq!(
            p.endpoints,
            [
                "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&author_username=octocat",
                "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&author_username=dependabot",
            ]
        );
        assert!(p.authors.is_empty());
        assert_eq!(p.labels, ["bug"]);
        // Labels alone fan out ONE label per leg — `labels=` is AND-of-all, so a csv
        // would intersect the values the UI unions.
        let labels_only = filter_of(false, false, &[], &["bug", "needs triage"]);
        let p = plan("merge_requests", &["opened"], true, &labels_only);
        assert_eq!(
            p.endpoints,
            [
                "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&labels=bug",
                // A space must be percent-encoded: glab forwards the endpoint verbatim
                // and GitLab answers a raw space with HTTP 400.
                "projects/grp%2Fproj/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc&labels=needs%20triage",
            ]
        );
        assert!(p.authors.is_empty() && p.labels.is_empty());
    }

    #[test]
    fn the_closed_pr_filter_doubles_every_leg_across_both_states() {
        let f = filter_of(false, false, &["octocat", "dependabot"], &[]);
        assert_eq!(
            plan("merge_requests", &["closed", "merged"], true, &f).endpoints,
            [
                "projects/grp%2Fproj/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc&author_username=octocat",
                "projects/grp%2Fproj/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc&author_username=dependabot",
                "projects/grp%2Fproj/merge_requests?state=merged&per_page=100&order_by=created_at&sort=desc&author_username=octocat",
                "projects/grp%2Fproj/merge_requests?state=merged&per_page=100&order_by=created_at&sort=desc&author_username=dependabot",
            ]
        );
    }

    #[test]
    fn the_issue_surface_drops_the_reviewer_leg() {
        // GitLab IGNORES `reviewer_username` on /issues rather than erroring, so a
        // review-request axis there must contribute nothing…
        let f = filter_of(true, true, &[], &[]);
        assert_eq!(
            plan("issues", &["opened"], false, &f).endpoints,
            ["projects/grp%2Fproj/issues?state=opened&per_page=100&order_by=created_at&sort=desc&assignee_username[]=me"]
        );
        // …and a review-only filter narrows nothing on issues, so the caller keeps
        // its unfiltered read instead of paying for an unnarrowed fan-out.
        let review_only = filter_of(false, true, &[], &[]);
        assert!(plan_filtered_list(
            "grp%2Fproj",
            "issues",
            &["opened"],
            false,
            Some("me"),
            &review_only
        )
        .unwrap()
        .is_none());
        // The same filter DOES narrow the PR surface.
        assert!(plan_filtered_list(
            "grp%2Fproj",
            "merge_requests",
            &["opened"],
            true,
            Some("me"),
            &review_only
        )
        .unwrap()
        .is_some());
    }

    #[test]
    fn a_filter_with_no_gitlab_axis_keeps_the_unfiltered_read() {
        // Teams are GitHub-only; a teams-only filter is non-empty yet expresses
        // nothing here.
        let teams_only = RemoteListFilter {
            teams: vec!["octo/reviewers".to_string()],
            ..RemoteListFilter::default()
        };
        assert!(plan_filtered_list(
            "grp%2Fproj",
            "merge_requests",
            &["opened"],
            true,
            None,
            &teams_only
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn the_member_cap_rejects_the_same_filter_on_both_tabs() {
        let many: Vec<String> = (0..=MAX_FILTER_MEMBERS)
            .map(|i| format!("user{i}"))
            .collect();
        let under = RemoteListFilter {
            authors: many[..MAX_FILTER_MEMBERS].to_vec(),
            ..RemoteListFilter::default()
        };
        // At the cap: accepted on BOTH tabs, and the closed tab simply doubles the
        // legs inside the same budget rather than against it.
        assert_eq!(
            plan("merge_requests", &["opened"], true, &under)
                .endpoints
                .len(),
            MAX_FILTER_MEMBERS
        );
        assert_eq!(
            plan("merge_requests", &["closed", "merged"], true, &under)
                .endpoints
                .len(),
            MAX_FILTER_MEMBERS * 2
        );
        // One over the cap: rejected on BOTH tabs identically — a legs×states cap
        // would have passed this on Open and failed it on Closed.
        let over = RemoteListFilter {
            authors: many,
            ..RemoteListFilter::default()
        };
        for states in [&["opened"][..], &["closed", "merged"][..]] {
            match plan_filtered_list("grp%2Fproj", "merge_requests", states, true, None, &over) {
                Err(AppError::InvalidArgument(msg)) => {
                    assert!(msg.contains("7 in one group"), "{msg}");
                    assert!(msg.contains(&MAX_FILTER_MEMBERS.to_string()), "{msg}");
                }
                other => panic!("expected an InvalidArgument rejection, got {other:?}"),
            }
        }
    }

    #[test]
    fn gitlab_magic_filter_values_are_rejected_on_labels_only() {
        // `labels=None` / `labels=Any` mean "unlabelled" / "labelled" server-side —
        // measured case-INSENSITIVELY on gitdesktop-gitlab-demo, so the guard folds
        // case too, or a repo label named `none` would still misfire.
        for magic in ["None", "Any", "none", "any", "NONE", "aNy"] {
            let f = filter_of(false, false, &[], &[magic]);
            match plan_filtered_list(
                "grp%2Fproj",
                "merge_requests",
                &["opened"],
                true,
                Some("me"),
                &f,
            ) {
                Err(AppError::InvalidArgument(msg)) => {
                    assert!(msg.contains("special"), "{magic}: {msg}");
                }
                other => panic!("{magic} should be rejected, got {other:?}"),
            }
            // The username params carry NO such magic (measured: `=None` returned [],
            // not the unassigned rows), so an author or viewer actually named `None`
            // or `Any` keeps their filter — guarding them would refuse a real name.
            let by_author = filter_of(false, false, &[magic], &[]);
            assert!(plan("merge_requests", &["opened"], true, &by_author)
                .endpoints
                .iter()
                .any(|e| e.ends_with(&format!("author_username={magic}"))));
            let mine = filter_of(true, false, &[], &[]);
            let p = plan_filtered_list(
                "grp%2Fproj",
                "merge_requests",
                &["opened"],
                true,
                Some(magic),
                &mine,
            )
            .expect("a viewer named after a magic word is a legitimate filter")
            .expect("the mine axis narrows this surface");
            assert!(p
                .endpoints
                .iter()
                .any(|e| e.ends_with(&format!("assignee_username[]={magic}"))));
        }
        // Names that merely CONTAIN a magic word stay filterable.
        for ok in ["nonexistent", "anything", "none-of-the-above"] {
            let f = filter_of(false, false, &[], &[ok]);
            assert!(plan("merge_requests", &["opened"], true, &f)
                .endpoints
                .iter()
                .any(|e| e.ends_with(&format!("labels={ok}"))));
        }
    }

    #[test]
    fn the_client_author_compare_folds_case_and_the_label_compare_does_not() {
        // GitLab usernames are case-insensitive, so a client-side author predicate
        // must match what the server leg would have matched.
        let f = filter_of(true, false, &["OctoCat"], &[]);
        let p = plan("merge_requests", &["opened"], true, &f);
        let kept = merge_filtered_mrs(
            vec![leg_row(1, "octocat", &[], "2026-01-01T00:00:00.000Z")],
            &p,
            None,
        );
        assert_eq!(kept.len(), 1);
        // Label matching is name-exact on GitLab, so the client side stays exact.
        let f = filter_of(true, false, &[], &["Bug"]);
        let p = plan("merge_requests", &["opened"], true, &f);
        assert!(merge_filtered_mrs(
            vec![leg_row(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z")],
            &p,
            None,
        )
        .is_empty());
        assert_eq!(
            merge_filtered_mrs(
                vec![leg_row(1, "octocat", &["Bug"], "2026-01-01T00:00:00.000Z")],
                &p,
                None,
            )
            .len(),
            1
        );
    }

    #[test]
    fn a_leg_deepens_while_a_deeper_page_could_still_enter_the_result() {
        let times = |n: usize| -> Vec<&'static str> {
            [
                "2026-05-01T00:00:00.000Z",
                "2026-04-01T00:00:00.000Z",
                "2026-03-01T00:00:00.000Z",
            ][..n]
                .to_vec()
        };
        // Short of `limit`: always deepen, whatever the page's oldest row was.
        assert!(leg_needs_deeper(
            &times(2),
            "2026-01-01T00:00:00.000Z",
            Some(3)
        ));
        // At `limit`, with this page's oldest row still NEWER than the cutoff (the
        // 3rd-newest kept) — a deeper page can still beat it.
        assert!(leg_needs_deeper(
            &times(3),
            "2026-04-15T00:00:00.000Z",
            Some(3)
        ));
        // At `limit`, with this page's oldest row TYING the cutoff — a deeper row at
        // the same instant can still outrank it on the id tiebreak.
        assert!(leg_needs_deeper(
            &times(3),
            "2026-03-01T00:00:00.000Z",
            Some(3)
        ));
        // Strictly older than the cutoff: everything deeper is older still, so it
        // could only be truncated away.
        assert!(!leg_needs_deeper(
            &times(3),
            "2026-02-01T00:00:00.000Z",
            Some(3)
        ));
        // Kept order must not matter — the rule sorts before reading the cutoff.
        let shuffled = vec![
            "2026-03-01T00:00:00.000Z",
            "2026-05-01T00:00:00.000Z",
            "2026-04-01T00:00:00.000Z",
        ];
        assert!(!leg_needs_deeper(
            &shuffled,
            "2026-02-15T00:00:00.000Z",
            Some(3)
        ));
        // No limit = walk the whole horizon; a zero limit can't define a cutoff.
        assert!(leg_needs_deeper(
            &times(3),
            "2020-01-01T00:00:00.000Z",
            None
        ));
        assert!(leg_needs_deeper(
            &times(3),
            "2020-01-01T00:00:00.000Z",
            Some(0)
        ));
        // An empty kept set is short of any limit.
        assert!(leg_needs_deeper(&[], "2026-01-01T00:00:00.000Z", Some(1)));
    }

    /// A page whose oldest timestamp the wire never supplied reads as `""`, which sorts
    /// below every real cutoff — vouching on it would stop a leg exactly where nothing
    /// is known about the rows behind it, so both unknown spellings deepen instead.
    #[test]
    fn an_unreadable_page_oldest_deepens_instead_of_vouching() {
        let full = [
            "2026-05-01T00:00:00.000Z",
            "2026-04-01T00:00:00.000Z",
            "2026-03-01T00:00:00.000Z",
        ];
        assert!(leg_wants_deeper(None, &full, Some(3)));
        assert!(leg_wants_deeper(Some(""), &full, Some(3)));
        // A readable timestamp delegates to the stop rule, both ways.
        assert!(leg_wants_deeper(
            Some("2026-03-01T00:00:00.000Z"),
            &full,
            Some(3)
        ));
        assert!(!leg_wants_deeper(
            Some("2026-02-01T00:00:00.000Z"),
            &full,
            Some(3)
        ));
    }

    /// A `created_at` tie at the page boundary is not a stop. GitLab's list documents
    /// no secondary key, so a tie group can straddle pages in any order, while the
    /// merge ranks ties by id DESCENDING — an unread same-instant row with a higher iid
    /// belongs ABOVE the kept one, and stopping there would ship a displaced page with
    /// no truncation flag to warn about it.
    #[test]
    fn a_tie_with_the_cutoff_keeps_the_leg_walking() {
        let tie = "2026-03-01T00:00:00.000Z";
        // A full page that filled `limit`, oldest row tying the cutoff.
        let page = vec![
            leg_row(7, "octocat", &[], "2026-05-01T00:00:00.000Z"),
            leg_row(8, "octocat", &[], "2026-04-01T00:00:00.000Z"),
            leg_row(9, "octocat", &[], tie),
        ];
        let kept: Vec<&str> = page.iter().map(|p| p.created_at.as_str()).collect();
        assert!(leg_needs_deeper(&kept, tie, Some(3)));
        // Why it matters: MR 42 sits on the next page at the same instant, and the
        // merged page ranks it above the row the leg already kept.
        let f = filter_of(true, false, &[], &[]);
        let p = plan("merge_requests", &["opened"], true, &f);
        let mut rows = page;
        rows.push(leg_row(42, "octocat", &[], tie));
        assert_eq!(
            merge_filtered_mrs(rows, &p, Some(3))
                .iter()
                .map(|p| p.number)
                .collect::<Vec<_>>(),
            vec![7, 8, 42]
        );
    }

    /// A fixed-width timestamp `n` seconds into 2026-01-01; a higher `n` is newer.
    fn walk_stamp(n: u32) -> String {
        format!(
            "2026-01-01T{:02}:{:02}:{:02}.000Z",
            n / 3600,
            n / 60 % 60,
            n % 60
        )
    }

    /// A page body as glab prints it: one MR per `(iid, stamp)`, in the given order.
    fn walk_page(rows: &[(u64, u32)]) -> String {
        serde_json::Value::Array(
            rows.iter()
                .map(|(iid, n)| {
                    serde_json::json!({
                        "iid": iid,
                        "web_url": "",
                        "title": "",
                        "target_branch": "main",
                        "source_branch": "head",
                        "state": "opened",
                        "author": { "username": "octocat" },
                        "labels": [],
                        "created_at": walk_stamp(*n),
                    })
                })
                .collect(),
        )
        .to_string()
    }

    fn closed_state_page(state: &str, rows: &[(u64, u32)]) -> String {
        let mut body: serde_json::Value = serde_json::from_str(&walk_page(rows)).unwrap();
        for row in body.as_array_mut().unwrap() {
            row["state"] = serde_json::json!(state);
        }
        body.to_string()
    }

    fn closed_state_pages(state: &str, first: u64, count: u32, newest: u32) -> Vec<String> {
        let rows: Vec<_> = (0..count)
            .map(|i| (first + u64::from(i), newest - i))
            .collect();
        rows.chunks(100)
            .map(|page| closed_state_page(state, page))
            .collect()
    }

    async fn read_closed_pages(
        limit: Option<u32>,
        closed: Vec<String>,
        merged: Vec<String>,
    ) -> (Vec<PrInfo>, Vec<String>, bool) {
        let requested = std::sync::Mutex::new(Vec::new());
        let (rows, capped) = unfiltered_closed_with("group%2Frepo", &["closed", "merged"], limit, |url: String| {
            let (endpoint, page) = url.split_once("&page=").map_or((url.as_str(), 1),
                |(endpoint, page)| (endpoint, page.parse::<usize>().unwrap()));
            let pages = match endpoint {
                "projects/group%2Frepo/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc" => &closed,
                "projects/group%2Frepo/merge_requests?state=merged&per_page=100&order_by=created_at&sort=desc" => &merged,
                _ => panic!("unexpected closed-list endpoint: {url}"),
            };
            let body = pages.get(page - 1).cloned().unwrap_or_else(|| "[]".into());
            requested.lock().unwrap().push(url);
            std::future::ready(Ok(body))
        })
        .await
        .unwrap();
        (rows, requested.into_inner().unwrap(), capped)
    }

    const OPEN_PAGE_ENDPOINT: &str =
        "projects/group%2Frepo/merge_requests?state=opened&per_page=100";
    const OPEN_WALK_ENDPOINT: &str =
        "projects/group%2Frepo/merge_requests?state=opened&per_page=100&order_by=created_at&sort=desc";
    const ISSUE_WALK_ENDPOINT: &str =
        "projects/group%2Frepo/issues?state=closed&per_page=100&order_by=created_at&sort=desc";

    fn page_responses(endpoint: &str, pages: Vec<String>) -> Vec<(String, String)> {
        pages
            .into_iter()
            .enumerate()
            .map(|(i, body)| (format!("{endpoint}&page={}", i + 1), body))
            .collect()
    }

    fn list_page_fetch<'a>(
        responses: &'a [(String, String)],
        requested: &'a std::sync::Mutex<Vec<String>>,
    ) -> impl Fn(String) -> std::future::Ready<AppResult<String>> + 'a {
        move |url| {
            let (_, body) = responses
                .iter()
                .find(|(endpoint, _)| endpoint == &url)
                .unwrap_or_else(|| panic!("unexpected list endpoint: {url}"));
            requested.lock().unwrap().push(url);
            std::future::ready(Ok(body.clone()))
        }
    }

    async fn read_open_pages(
        limit: Option<u32>,
        responses: Vec<(String, String)>,
    ) -> (Vec<PrInfo>, Vec<String>, bool) {
        let requested = std::sync::Mutex::new(Vec::new());
        let (rows, capped) = unfiltered_mr_page_with(
            "group%2Frepo",
            "open",
            mr_list_states("open").unwrap(),
            limit,
            list_page_fetch(&responses, &requested),
        )
        .await
        .unwrap();
        (rows, requested.into_inner().unwrap(), capped)
    }

    #[tokio::test]
    async fn open_mr_pages_up_to_100_keep_the_single_unpinned_request() {
        for (limit, count) in [(None, 100), (Some(1), 1), (Some(100), 100)] {
            let pages = closed_state_pages("opened", 1, 300, 5000);
            let (rows, urls, capped) =
                read_open_pages(limit, vec![(OPEN_PAGE_ENDPOINT.into(), pages[0].clone())]).await;
            assert_eq!(urls, [OPEN_PAGE_ENDPOINT]);
            assert_eq!(rows.len(), count);
            assert!(!capped);
        }
    }

    #[tokio::test]
    async fn open_mr_pages_walk_past_100_newest_first() {
        // Equal timestamps keep the served iid order across the page boundary.
        let corpus: Vec<_> = (1..=300)
            .map(|iid| (iid, 5000 - (iid as u32 / 10)))
            .collect();
        let responses = page_responses(
            OPEN_WALK_ENDPOINT,
            corpus.chunks(100).map(walk_page).collect(),
        );
        let expected_urls: Vec<_> = responses.iter().map(|(url, _)| url.clone()).collect();
        let (rows, urls, capped) = read_open_pages(Some(250), responses).await;
        assert_eq!(urls, expected_urls);
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=250).collect::<Vec<_>>()
        );
        assert!(!capped);
    }

    #[tokio::test]
    async fn open_mr_pages_stop_on_a_short_page() {
        let responses = page_responses(
            OPEN_WALK_ENDPOINT,
            closed_state_pages("opened", 1, 150, 5000),
        );
        let expected_urls: Vec<_> = responses.iter().map(|(url, _)| url.clone()).collect();
        let (rows, urls, capped) = read_open_pages(Some(400), responses).await;
        assert_eq!(urls, expected_urls);
        assert_eq!(rows.len(), 150);
        assert!(!capped);
    }

    #[tokio::test]
    async fn open_mr_pages_cap_at_the_horizon() {
        for (limit, expected_cap) in [(700, true), (500, false)] {
            let responses = page_responses(
                OPEN_WALK_ENDPOINT,
                closed_state_pages("opened", 1, 800, 5000),
            );
            let expected_urls: Vec<_> = responses
                .iter()
                .take(5)
                .map(|(url, _)| url.clone())
                .collect();
            let (rows, urls, capped) = read_open_pages(Some(limit), responses).await;
            assert_eq!(urls, expected_urls);
            assert_eq!(rows.len(), 500);
            assert_eq!(capped, expected_cap);
        }
    }

    /// Open pages where each row heads `b{iid}`, retargeted per `targets` (iid, base).
    fn open_stack_pages(count: u32, targets: &[(u64, &str)]) -> Vec<String> {
        closed_state_pages("opened", 1, count, 5000)
            .into_iter()
            .map(|body| {
                let mut rows: serde_json::Value = serde_json::from_str(&body).unwrap();
                for row in rows.as_array_mut().unwrap() {
                    let iid = row["iid"].as_u64().unwrap();
                    row["source_branch"] = serde_json::json!(format!("b{iid}"));
                    if let Some((_, base)) = targets.iter().find(|(t, _)| *t == iid) {
                        row["target_branch"] = serde_json::json!(base);
                    }
                }
                rows.to_string()
            })
            .collect()
    }

    /// A row's number, inferred `(id, position, size)`, and `stack_unknown` flag.
    type StackCell = (u64, Option<(String, u32, u32)>, bool);

    fn stack_cells(rows: &[PrInfo]) -> Vec<StackCell> {
        rows.iter()
            .map(|p| {
                let stack = p.stack.as_ref();
                let cell = stack.map(|s| (s.id.clone(), s.position, s.size));
                (p.number, cell, p.stack_unknown)
            })
            .collect()
    }

    #[tokio::test]
    async fn open_mr_pages_infer_stacks_over_the_first_page_only() {
        let pages = open_stack_pages(250, &[(7, "b3"), (150, "b5")]);
        let single_page = vec![(OPEN_PAGE_ENDPOINT.to_string(), pages[0].clone())];
        let (rows, urls, capped) =
            read_open_pages(Some(500), page_responses(OPEN_WALK_ENDPOINT, pages)).await;
        assert_eq!(urls.len(), 3);
        assert_eq!(rows.len(), 250);
        assert!(!capped);
        // The first page decorates exactly as the MR view's single-page read does.
        let (detail_rows, _, _) = read_open_pages(None, single_page).await;
        assert_eq!(stack_cells(&rows[..100]), stack_cells(&detail_rows));
        let row = |n: u64| rows.iter().find(|p| p.number == n).unwrap();
        let stack = row(7).stack.as_ref().unwrap();
        assert_eq!(
            (stack.id.as_str(), stack.position, stack.size),
            ("mr-3", 2, 2)
        );
        // A child past row 100 infers no chain at either end of the boundary.
        assert!(row(5).stack.is_none() && !row(5).stack_unknown);
        assert!(row(150).stack.is_none() && row(150).stack_unknown);
        assert!(rows[100..]
            .iter()
            .all(|p| p.stack.is_none() && p.stack_unknown));
    }

    #[tokio::test]
    async fn open_mr_pages_keep_a_first_page_stack_past_the_limit() {
        let pages = open_stack_pages(100, &[(50, "b5")]);
        let (rows, _, _) = read_open_pages(
            Some(20),
            vec![(OPEN_PAGE_ENDPOINT.into(), pages[0].clone())],
        )
        .await;
        assert_eq!(rows.len(), 20);
        assert!(!rows.iter().any(|p| p.number == 50));
        let stack = rows
            .iter()
            .find(|p| p.number == 5)
            .unwrap()
            .stack
            .as_ref()
            .unwrap();
        assert_eq!(
            (stack.id.as_str(), stack.position, stack.size),
            ("mr-5", 1, 2)
        );
        assert!(rows.iter().all(|p| !p.stack_unknown));
    }

    #[tokio::test]
    async fn open_mr_pages_dedupe_a_repeated_iid_and_read_on() {
        let mut pages = closed_state_pages("opened", 1, 300, 5000);
        let mut second: serde_json::Value = serde_json::from_str(&pages[1]).unwrap();
        second[0]["iid"] = serde_json::json!(5);
        second[0]["title"] = serde_json::json!("later duplicate");
        pages[1] = second.to_string();
        let responses = page_responses(OPEN_WALK_ENDPOINT, pages);
        let expected_urls: Vec<_> = responses.iter().map(|(url, _)| url.clone()).collect();
        let (rows, urls, capped) = read_open_pages(Some(200), responses).await;
        assert_eq!(urls, expected_urls);
        assert_eq!(rows.len(), 200);
        assert_eq!(rows.iter().filter(|p| p.number == 5).count(), 1);
        assert_eq!(rows[4].number, 5);
        assert!(rows[4].title.is_empty());
        assert!(!rows.iter().any(|p| p.number == 101));
        assert_eq!(rows[199].number, 201);
        assert!(!capped);
    }

    #[tokio::test]
    async fn unfiltered_issue_pages_count_unique_rows() {
        let mut pages = closed_state_pages("closed", 1, 300, 5000);
        let mut second: serde_json::Value = serde_json::from_str(&pages[1]).unwrap();
        second[0]["iid"] = serde_json::json!(7);
        pages[1] = second.to_string();
        let responses = page_responses(ISSUE_WALK_ENDPOINT, pages);
        let requested = std::sync::Mutex::new(Vec::new());
        let (rows, capped) = unfiltered_issues_with(
            "group%2Frepo",
            "closed",
            Some(200),
            list_page_fetch(&responses, &requested),
        )
        .await
        .unwrap();
        assert_eq!(rows.len(), 200);
        assert_eq!(rows.iter().filter(|i| i.number == 7).count(), 1);
        assert_eq!(requested.into_inner().unwrap().len(), 3);
        assert!(!capped);
    }

    #[tokio::test]
    async fn open_mr_pages_with_repeats_cap_at_the_horizon() {
        let mut pages = closed_state_pages("opened", 1, 800, 5000);
        let mut second: serde_json::Value = serde_json::from_str(&pages[1]).unwrap();
        second[0]["iid"] = serde_json::json!(5);
        pages[1] = second.to_string();
        let (rows, urls, capped) =
            read_open_pages(Some(500), page_responses(OPEN_WALK_ENDPOINT, pages)).await;
        assert_eq!(urls.len(), 5);
        assert_eq!(rows.len(), 499);
        assert!(capped);
    }

    #[tokio::test]
    async fn unfiltered_issue_pages_keep_todays_requests_up_to_100() {
        for (limit, count) in [(None, 100), (Some(50), 50)] {
            let endpoint = format!("projects/group%2Frepo/issues?state=opened&per_page={count}");
            let body = walk_page(
                &(1..=count)
                    .map(|iid| (iid, 5000 - iid as u32))
                    .collect::<Vec<_>>(),
            );
            let responses = vec![(endpoint.clone(), body)];
            let requested = std::sync::Mutex::new(Vec::new());
            let (rows, capped) = unfiltered_issues_with(
                "group%2Frepo",
                "opened",
                limit,
                list_page_fetch(&responses, &requested),
            )
            .await
            .unwrap();
            assert_eq!(rows.len(), count as usize);
            assert_eq!(requested.into_inner().unwrap(), [endpoint]);
            assert!(!capped);
        }
    }

    #[tokio::test]
    async fn unfiltered_issue_pages_walk_past_100() {
        for (count, limit, returned, pages_read, horizon) in
            [(260, 250, 250, 3, false), (900, 900, 500, 5, true)]
        {
            let responses = page_responses(
                ISSUE_WALK_ENDPOINT,
                closed_state_pages("closed", 1, count, 5000),
            );
            let requested = std::sync::Mutex::new(Vec::new());
            let (rows, capped) = unfiltered_issues_with(
                "group%2Frepo",
                "closed",
                Some(limit),
                list_page_fetch(&responses, &requested),
            )
            .await
            .unwrap();
            assert_eq!(
                rows.iter().map(|i| i.number).collect::<Vec<_>>(),
                (1..=returned).collect::<Vec<_>>()
            );
            assert!(rows.iter().all(|i| i.state == "CLOSED"));
            assert_eq!(capped, horizon, "limit {limit}");
            assert_eq!(
                requested.into_inner().unwrap(),
                responses
                    .iter()
                    .take(pages_read)
                    .map(|(url, _)| url.clone())
                    .collect::<Vec<_>>()
            );
        }
    }

    /// The cap flag reports a walk that stopped at its horizon short of the limit,
    /// and only that: a limit the horizon meets, a short page and a single request
    /// all report false.
    #[tokio::test]
    async fn unfiltered_issue_pages_report_the_horizon_cap() {
        for (count, limit, returned, capped_at) in [
            (500, 550, 500, true),
            (600, 550, 500, true),
            (500, 500, 500, false),
            (260, 400, 260, false),
        ] {
            let responses = page_responses(
                ISSUE_WALK_ENDPOINT,
                closed_state_pages("closed", 1, count, 5000),
            );
            let requested = std::sync::Mutex::new(Vec::new());
            let (rows, capped) = unfiltered_issues_with(
                "group%2Frepo",
                "closed",
                Some(limit),
                list_page_fetch(&responses, &requested),
            )
            .await
            .unwrap();
            assert_eq!(rows.len(), returned, "{count}/{limit}");
            assert_eq!(capped, capped_at, "{count}/{limit}");
        }
        let endpoint = "projects/group%2Frepo/issues?state=closed&per_page=100".to_string();
        for limit in [Some(100), Some(50), None] {
            let per_page = limit.unwrap_or(100);
            let endpoint = endpoint.replace("per_page=100", &format!("per_page={per_page}"));
            let rows: Vec<_> = (1..=u64::from(per_page)).map(|iid| (iid, 5000)).collect();
            let responses = vec![(endpoint, walk_page(&rows))];
            let requested = std::sync::Mutex::new(Vec::new());
            let (rows, capped) = unfiltered_issues_with(
                "group%2Frepo",
                "closed",
                limit,
                list_page_fetch(&responses, &requested),
            )
            .await
            .unwrap();
            assert_eq!(rows.len(), per_page as usize);
            assert!(!capped, "{limit:?}");
        }
    }

    #[tokio::test]
    async fn unfiltered_closed_orders_both_states_before_limiting() {
        for (limit, expected) in [(Some(10), vec![10, 9, 5, 8, 1]), (Some(3), vec![10, 9, 5])] {
            let (rows, urls, _) = read_closed_pages(
                limit,
                vec![closed_state_page("closed", &[(5, 500), (1, 100)])],
                vec![closed_state_page(
                    "merged",
                    &[(10, 1000), (9, 900), (8, 400)],
                )],
            )
            .await;
            assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
            assert_eq!(rows[0].state, "MERGED");
            assert_eq!(rows[2].state, "CLOSED");
            assert!(rows.iter().all(|p| p.stack.is_none() && !p.stack_unknown));
            assert_eq!(urls.len(), 2);
        }
    }

    #[tokio::test]
    async fn unfiltered_closed_pages_past_100_and_keeps_newer_merged_rows() {
        let (rows, urls, _) = read_closed_pages(
            Some(220),
            closed_state_pages("closed", 1, 225, 1000),
            vec![closed_state_page("merged", &[(1000, 1100)])],
        )
        .await;
        let expected: Vec<_> = std::iter::once(1000).chain(1..=219).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
        assert_eq!(urls.len(), 4);
        for page in 1..=3 {
            assert!(urls.contains(&format!(
                "projects/group%2Frepo/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc&page={page}"
            )));
        }
        assert!(rows.iter().all(|p| p.stack.is_none() && !p.stack_unknown));
    }

    #[tokio::test]
    async fn unfiltered_closed_deepens_a_boundary_tie_and_dedupes_before_limiting() {
        let mut closed = closed_state_pages("closed", 1, 100, 200);
        closed.push(closed_state_page(
            "closed",
            &[(100, 101), (900, 101), (901, 100)],
        ));
        let (rows, urls, _) = read_closed_pages(
            Some(100),
            closed,
            vec![closed_state_page("merged", &[(1000, 50)])],
        )
        .await;
        assert_eq!(urls.len(), 3);
        assert!(urls[2].contains("state=closed&"));
        assert!(urls[2].ends_with("&page=2"));
        let expected: Vec<_> = (1..=99).chain(std::iter::once(900)).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);

        let (rows, _, _) = read_closed_pages(
            Some(110),
            vec![
                closed_state_pages("closed", 1, 100, 200).remove(0),
                closed_state_page("closed", &[(100, 101), (900, 101), (901, 100)]),
            ],
            vec![],
        )
        .await;
        assert_eq!(rows.len(), 102);
        assert_eq!(rows.iter().filter(|p| p.number == 100).count(), 1);
        assert_eq!(rows[99].number, 900);
        assert_eq!(rows[100].number, 100);
    }

    #[tokio::test]
    async fn unfiltered_closed_without_limit_keeps_both_first_pages_only() {
        let (rows, urls, capped) = read_closed_pages(
            None,
            closed_state_pages("closed", 1, 150, 1000),
            closed_state_pages("merged", 1001, 40, 500),
        )
        .await;
        let expected: Vec<_> = (1..=100).chain(1001..=1040).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
        assert_eq!(urls.len(), 2);
        assert!(urls.iter().all(|url| !url.contains("&page=")));
        assert!(!capped);

        let (rows, _, capped) = read_closed_pages(
            None,
            vec![closed_state_page("closed", &[(1, 100), (1, 100)])],
            vec![closed_state_page("merged", &[(2, 200)])],
        )
        .await;
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), [2, 1]);
        assert!(!capped);
    }

    #[tokio::test]
    async fn unfiltered_closed_zero_limit_does_not_walk_to_the_horizon() {
        let (rows, urls, capped) = read_closed_pages(
            Some(0),
            closed_state_pages("closed", 1, 600, 1000),
            closed_state_pages("merged", 1001, 600, 2000),
        )
        .await;
        assert!(rows.is_empty());
        assert_eq!(urls.len(), 2);
        assert!(urls.iter().all(|url| url.ends_with("&page=1")));
        assert!(!capped);
    }

    #[tokio::test]
    async fn unfiltered_closed_horizon_returns_its_covered_prefix_without_refusing() {
        for limit in [600, 1000] {
            let (rows, urls, capped) = read_closed_pages(
                Some(limit),
                closed_state_pages("closed", 1, 600, 3000),
                closed_state_pages("merged", 1001, 300, 2000),
            )
            .await;
            assert_eq!(rows.len(), 499);
            let expected: Vec<_> = (1..=499).collect();
            assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
            assert!(urls.iter().any(|url| url.ends_with("&page=5")));
            assert!(urls.iter().all(|url| !url.ends_with("&page=6")));
            assert!(urls.len() <= 10);
            assert!(capped);
        }
    }

    #[tokio::test]
    async fn unfiltered_closed_limit_at_the_horizon_reports_capped() {
        let (rows, urls, capped) = read_closed_pages(
            Some(500),
            closed_state_pages("closed", 1, 600, 3000),
            closed_state_pages("merged", 1001, 300, 2000),
        )
        .await;
        let expected: Vec<_> = (1..=499).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
        assert!(urls.iter().any(|url| url.ends_with("&page=5")));
        assert!(capped);
    }

    #[tokio::test]
    async fn unfiltered_closed_all_tied_cut_keeps_the_pre_drop_prefix() {
        for (limit, count, expected_cap) in [(100, 100, false), (600, 500, true)] {
            let tied: Vec<_> = (1..=600).map(|iid| (iid, 1000)).collect();
            let closed = tied
                .chunks(100)
                .map(|page| closed_state_page("closed", page))
                .collect();
            let (rows, urls, capped) = read_closed_pages(Some(limit), closed, vec![]).await;
            assert!(urls.iter().any(|url| url.ends_with("&page=5")));
            assert!(urls.iter().all(|url| !url.ends_with("&page=6")));
            assert_eq!(
                rows.iter().map(|p| p.number).collect::<Vec<_>>(),
                (1..=500).rev().take(count).collect::<Vec<_>>()
            );
            assert_eq!(capped, expected_cap);
        }
    }

    fn horizon_tie_pages(state: &str) -> Vec<String> {
        let rows: Vec<_> = (1..=600)
            .map(|iid| (iid, if iid <= 498 { 5000 - iid as u32 } else { 1000 }))
            .collect();
        rows.chunks(100)
            .map(|page| closed_state_page(state, page))
            .collect()
    }

    #[tokio::test]
    async fn unfiltered_closed_horizon_drops_rows_tying_the_cut_boundary() {
        let (rows, urls, capped) =
            read_closed_pages(Some(600), horizon_tie_pages("closed"), vec![]).await;
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=498).collect::<Vec<_>>()
        );
        assert!(capped);
        assert!(urls.iter().all(|url| !url.ends_with("&page=6")));
    }

    #[tokio::test]
    async fn unfiltered_closed_horizon_keeps_the_full_cap_when_the_cut_is_above_the_boundary() {
        let (rows, _, capped) = read_closed_pages(
            Some(600),
            closed_state_pages("closed", 1, 600, 3000),
            closed_state_pages("merged", 1001, 100, 5000),
        )
        .await;
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1001..=1100).chain(1..=400).collect::<Vec<_>>()
        );
        assert!(capped);
    }

    #[tokio::test]
    async fn unfiltered_closed_single_state_slice_drops_the_boundary_tie() {
        let pages = horizon_tie_pages("merged");
        let requested = std::sync::Mutex::new(Vec::new());
        let (rows, capped) = unfiltered_closed_with(
            "group%2Frepo",
            &["merged"],
            Some(600),
            |url: String| {
                let (endpoint, page) = url.split_once("&page=").unwrap();
                assert_eq!(
                    endpoint,
                    "projects/group%2Frepo/merge_requests?state=merged&per_page=100&order_by=created_at&sort=desc"
                );
                let page = page.parse::<usize>().unwrap();
                assert!(page <= 5);
                let body = pages[page - 1].clone();
                requested.lock().unwrap().push(url);
                std::future::ready(Ok(body))
            },
        )
        .await
        .unwrap();
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=498).collect::<Vec<_>>()
        );
        assert!(capped);
        assert_eq!(requested.into_inner().unwrap().len(), 5);
    }

    #[tokio::test]
    async fn unfiltered_closed_horizon_with_no_readable_created_at_errors() {
        let pages: Vec<_> = closed_state_pages("closed", 1, 600, 3000)
            .into_iter()
            .map(|body| {
                let mut rows: serde_json::Value = serde_json::from_str(&body).unwrap();
                for row in rows.as_array_mut().unwrap() {
                    row["created_at"] = serde_json::json!("");
                }
                rows.to_string()
            })
            .collect();
        let result = unfiltered_closed_with(
            "group%2Frepo",
            &["closed"],
            Some(600),
            |url: String| {
                let (endpoint, page) = url.split_once("&page=").unwrap();
                assert_eq!(
                    endpoint,
                    "projects/group%2Frepo/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc"
                );
                std::future::ready(Ok(pages[page.parse::<usize>().unwrap() - 1].clone()))
            },
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn leg_walk_boundary_is_the_newest_cut_leg_oldest_stamp() {
        for count in [600, 150] {
            let pages = closed_state_pages("opened", 1, count, 5000);
            let walk = walk_legs_bounded_with(
                &walk_plan(2),
                Some(600),
                "merge requests",
                "could not parse GitLab merge requests",
                from_glab_mr,
                |p: &PrInfo| {
                    (
                        p.number,
                        p.created_at.as_str(),
                        p.author.as_ref(),
                        p.labels.as_slice(),
                    )
                },
                |url: String| {
                    let body = match walk_target(&url) {
                        (0, page) => pages
                            .get(page as usize - 1)
                            .cloned()
                            .unwrap_or_else(|| "[]".into()),
                        (1, 1) => walk_page(&[(1001, 1000)]),
                        _ => panic!("unexpected endpoint: {url}"),
                    };
                    std::future::ready(Ok(body))
                },
            )
            .await
            .unwrap();
            assert_eq!(walk.truncated, count == 600);
            assert_eq!(
                walk.boundary,
                if count == 600 {
                    Some(walk_stamp(4501))
                } else {
                    None
                }
            );
        }
    }

    #[tokio::test]
    async fn leg_walk_boundary_is_the_newest_of_several_cut_legs_oldest_stamps() {
        // Legs 0 and 1 are both cut at the horizon (oldest stamps 4501 and 4301); leg 2
        // is exhausted and newer than both, so it must not set the boundary.
        let leg_pages = |first: u64, newest: u32| closed_state_pages("opened", first, 500, newest);
        let (leg0, leg1) = (leg_pages(1, 5000), leg_pages(2001, 4800));
        let leg2 = walk_page(
            &(0..10)
                .map(|i| (3001 + i, 5100 - i as u32))
                .collect::<Vec<_>>(),
        );
        let walk = walk_legs_bounded_with(
            &walk_plan(3),
            Some(2000),
            "merge requests",
            "could not parse GitLab merge requests",
            from_glab_mr,
            |p: &PrInfo| {
                (
                    p.number,
                    p.created_at.as_str(),
                    p.author.as_ref(),
                    p.labels.as_slice(),
                )
            },
            |url: String| {
                let body = match walk_target(&url) {
                    (0, page) => leg0.get(page as usize - 1),
                    (1, page) => leg1.get(page as usize - 1),
                    (2, 1) => Some(&leg2),
                    _ => panic!("unexpected endpoint: {url}"),
                };
                std::future::ready(Ok(body.cloned().unwrap_or_else(|| "[]".into())))
            },
        )
        .await
        .unwrap();
        assert!(walk.truncated);
        let boundary = walk.boundary.expect("both cut legs have readable stamps");
        assert_eq!(boundary, walk_stamp(4501));
        let mut rows = walk.rows;
        sort_filtered_rows(&mut rows, |p| (p.created_at.as_str(), p.number));
        let covered: Vec<_> = rows
            .iter()
            .take_while(|p| p.created_at.as_str() > boundary.as_str())
            .collect();
        // Leg 2's 10 rows, leg 0's rows newer than its own oldest (499), and leg 1's
        // rows newer than the boundary (stamps 4800 to 4502).
        assert_eq!(covered.len(), 10 + 499 + 299);
        assert!(
            covered
                .iter()
                .all(|p| p.created_at.as_str() > walk_stamp(4501).as_str()),
            "the prefix holds nothing at or older than the boundary"
        );
        assert!(
            !covered.iter().any(|p| p.number == 2300 || p.number == 2500),
            "leg 1 rows at 4501 and older are outside the covered prefix"
        );
    }

    #[tokio::test]
    async fn unfiltered_closed_exhausted_states_can_return_more_than_500_overall() {
        let (rows, urls, capped) = read_closed_pages(
            Some(1000),
            closed_state_pages("closed", 1, 450, 1000),
            closed_state_pages("merged", 1001, 450, 2000),
        )
        .await;
        let expected: Vec<_> = (1001..=1450).chain(1..=450).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
        assert_eq!(urls.len(), 10);
        assert!(urls.iter().all(|url| !url.ends_with("&page=6")));
        assert!(!capped);
    }

    /// The unfiltered list read for one PR-list `state`, over a mock that serves only
    /// `server_state`'s walk endpoint and panics on any other, `state=opened` included.
    async fn read_single_state_pages(
        state: &str,
        server_state: &str,
        limit: Option<u32>,
        pages: Vec<String>,
    ) -> (Vec<PrInfo>, Vec<String>, bool) {
        let requested = std::sync::Mutex::new(Vec::new());
        let served = format!(
            "projects/group%2Frepo/merge_requests?state={server_state}&per_page=100&order_by=created_at&sort=desc"
        );
        let states = mr_list_states(state).unwrap();
        let (rows, capped) =
            unfiltered_mr_page_with("group%2Frepo", state, states, limit, |url: String| {
                let (endpoint, page) = url
                    .split_once("&page=")
                    .map_or((url.as_str(), 1), |(endpoint, page)| {
                        (endpoint, page.parse::<usize>().unwrap())
                    });
                assert_eq!(endpoint, served, "unexpected list endpoint: {url}");
                let body = pages.get(page - 1).cloned().unwrap_or_else(|| "[]".into());
                requested.lock().unwrap().push(url);
                std::future::ready(Ok(body))
            })
            .await
            .unwrap();
        (rows, requested.into_inner().unwrap(), capped)
    }

    #[test]
    fn mr_list_states_map_each_pr_list_state() {
        assert_eq!(mr_list_states("open").unwrap(), ["opened"]);
        assert_eq!(mr_list_states("closed").unwrap(), ["closed", "merged"]);
        assert_eq!(mr_list_states("merged").unwrap(), ["merged"]);
        assert_eq!(mr_list_states("unmerged").unwrap(), ["closed"]);
        for bad in ["all", "", "opened", "locked"] {
            assert!(matches!(
                mr_list_states(bad),
                Err(AppError::InvalidArgument(_))
            ));
        }
    }

    #[tokio::test]
    async fn unfiltered_closed_merged_only_without_limit_reads_the_first_page() {
        let (rows, urls, capped) = read_single_state_pages(
            "merged",
            "merged",
            None,
            closed_state_pages("merged", 1, 150, 1000),
        )
        .await;
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=100).collect::<Vec<_>>()
        );
        assert!(rows.iter().all(|p| p.state == "MERGED"));
        assert_eq!(urls.len(), 1);
        assert!(!urls[0].contains("&page="));
        assert!(!capped);
    }

    #[tokio::test]
    async fn unfiltered_closed_unmerged_walk_clamps_at_the_horizon() {
        for limit in [600, 1000] {
            let (rows, urls, capped) = read_single_state_pages(
                "unmerged",
                "closed",
                Some(limit),
                closed_state_pages("closed", 1, 600, 3000),
            )
            .await;
            assert_eq!(
                rows.iter().map(|p| p.number).collect::<Vec<_>>(),
                (1..=499).collect::<Vec<_>>()
            );
            assert!(urls.iter().any(|url| url.ends_with("&page=5")));
            assert!(urls.iter().all(|url| !url.ends_with("&page=6")));
            assert!(capped);
        }
    }

    #[tokio::test]
    async fn unfiltered_closed_unmerged_walk_below_the_horizon_is_not_capped() {
        let (rows, urls, capped) = read_single_state_pages(
            "unmerged",
            "closed",
            Some(300),
            closed_state_pages("closed", 1, 600, 3000),
        )
        .await;
        assert_eq!(
            rows.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=300).collect::<Vec<_>>()
        );
        assert!(urls.iter().all(|url| !url.ends_with("&page=5")));
        assert!(!capped);
    }

    #[test]
    fn plan_filtered_single_state_lists_request_only_their_own_state() {
        let f = filter_of(false, false, &["octocat"], &[]);
        assert_eq!(
            plan("merge_requests", mr_list_states("merged").unwrap(), true, &f).endpoints,
            ["projects/grp%2Fproj/merge_requests?state=merged&per_page=100&order_by=created_at&sort=desc&author_username=octocat"]
        );
        assert_eq!(
            plan("merge_requests", mr_list_states("unmerged").unwrap(), true, &f).endpoints,
            ["projects/grp%2Fproj/merge_requests?state=closed&per_page=100&order_by=created_at&sort=desc&author_username=octocat"]
        );
    }

    /// Endpoint prefixes `leg0?per_page=100`, `leg1?…`, with no client axes.
    fn walk_plan(legs: usize) -> GlFilterPlan {
        GlFilterPlan {
            endpoints: (0..legs).map(|i| format!("leg{i}?per_page=100")).collect(),
            authors: Vec::new(),
            labels: Vec::new(),
        }
    }

    /// A walk URL's `(leg, page)`, e.g. `leg3?per_page=100&page=2` → `(3, 2)`.
    fn walk_target(url: &str) -> (usize, u32) {
        let leg = url["leg".len()..url.find('?').unwrap()].parse().unwrap();
        let page = url.rsplit("&page=").next().unwrap().parse().unwrap();
        (leg, page)
    }

    /// The MR walk with `fetch` standing in for glab.
    async fn walk_mrs<F, Fut>(
        plan: &GlFilterPlan,
        limit: Option<u32>,
        fetch: F,
    ) -> AppResult<(Vec<PrInfo>, bool)>
    where
        F: Fn(String) -> Fut,
        Fut: std::future::Future<Output = AppResult<String>>,
    {
        walk_legs_with(
            plan,
            limit,
            "merge requests",
            "could not parse GitLab merge requests",
            from_glab_mr,
            |p: &PrInfo| {
                (
                    p.number,
                    p.created_at.as_str(),
                    p.author.as_ref(),
                    p.labels.as_slice(),
                )
            },
            fetch,
        )
        .await
    }

    /// Leg 1's stop rule must read the rows leg 0 kept this round even when leg 1's page
    /// lands first. Read in completion order, leg 1 would see only its own 100 rows,
    /// tie its own cutoff, and deepen.
    #[tokio::test]
    async fn a_round_reads_its_legs_in_endpoint_order_whatever_order_they_complete_in() {
        use std::sync::{Arc, Mutex};
        // Leg 0: 100 rows whose oldest ties the cutoff it alone sets. Leg 1: leg 0's
        // newest MR again (the viewer is assignee AND reviewer), then 99 rows strictly
        // older than leg 0's oldest.
        let leg0: Vec<(u64, u32)> = (0..100).map(|i| (1 + i as u64, 1000 - i)).collect();
        let mut leg1: Vec<(u64, u32)> = vec![(1, 1000)];
        leg1.extend((0..99).map(|i| (501 + i as u64, 500 - i)));
        let bodies = Arc::new([walk_page(&leg0), walk_page(&leg1)]);
        let requested = Arc::new(Mutex::new(Vec::<String>::new()));
        let completed = Arc::new(Mutex::new(Vec::<String>::new()));
        let fetch = {
            let (requested, completed) = (requested.clone(), completed.clone());
            move |url: String| {
                let (bodies, requested, completed) =
                    (bodies.clone(), requested.clone(), completed.clone());
                async move {
                    requested.lock().unwrap().push(url.clone());
                    let body = match walk_target(&url) {
                        (0, 1) => {
                            // Reversed completion: the FIRST leg answers last.
                            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                            bodies[0].clone()
                        }
                        (1, 1) => bodies[1].clone(),
                        _ => "[]".to_string(),
                    };
                    completed.lock().unwrap().push(url);
                    Ok(body)
                }
            }
        };
        let (rows, truncated) = walk_mrs(&walk_plan(2), Some(100), fetch).await.unwrap();
        // The premise: leg 1's page really did complete before leg 0's.
        assert_eq!(
            completed.lock().unwrap()[..2],
            [
                "leg1?per_page=100&page=1".to_string(),
                "leg0?per_page=100&page=1".to_string()
            ]
        );
        // Rows land in endpoint order, the shared MR in both legs' runs: the walk
        // returns raw rows and the merge dedupes.
        let expected: Vec<u64> = leg0.iter().chain(&leg1).map(|(iid, _)| *iid).collect();
        assert_eq!(rows.iter().map(|p| p.number).collect::<Vec<_>>(), expected);
        // Leg 0 tied its cutoff and deepened; leg 1, read after leg 0's 100 kept rows,
        // ended strictly older than the cutoff and stopped.
        let deeper: Vec<String> = requested
            .lock()
            .unwrap()
            .iter()
            .filter(|url| walk_target(url).1 == 2)
            .cloned()
            .collect();
        assert_eq!(deeper, ["leg0?per_page=100&page=2"]);
        assert!(!truncated);
    }

    /// The serial walk's deeper-round choice on a boundary tie, where only the
    /// cross-leg dedupe makes it a tie: leg 1 repeats 99 of leg 0's rows, so its one new
    /// row is the 101st kept and IS the cutoff. Counted twice, the repeats would push
    /// the cutoff newer and stop leg 1 short.
    #[tokio::test]
    async fn a_tie_reached_through_cross_leg_dedupe_deepens_both_legs_as_the_serial_walk_did() {
        use std::sync::{Arc, Mutex};
        let leg0: Vec<(u64, u32)> = (0..100).map(|i| (1 + i as u64, 1000 - i)).collect();
        let mut leg1: Vec<(u64, u32)> = leg0[..99].to_vec();
        leg1.push((900, 50));
        let bodies = Arc::new([walk_page(&leg0), walk_page(&leg1)]);
        let requested = Arc::new(Mutex::new(Vec::<String>::new()));
        let fetch = {
            let requested = requested.clone();
            move |url: String| {
                let (bodies, requested) = (bodies.clone(), requested.clone());
                async move {
                    requested.lock().unwrap().push(url.clone());
                    Ok(match walk_target(&url) {
                        (0, 1) => bodies[0].clone(),
                        (1, 1) => {
                            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                            bodies[1].clone()
                        }
                        _ => "[]".to_string(),
                    })
                }
            }
        };
        let (_, truncated) = walk_mrs(&walk_plan(2), Some(101), fetch).await.unwrap();
        // Leg 0 is short of the limit alone (100 < 101); leg 1's oldest row ties the
        // 101st-newest kept row. Serially both deepen, so both page 2s are read.
        let mut deeper: Vec<(usize, u32)> = requested
            .lock()
            .unwrap()
            .iter()
            .map(|url| walk_target(url))
            .filter(|(_, page)| *page == 2)
            .collect();
        deeper.sort_unstable();
        assert_eq!(deeper, [(0, 2), (1, 2)]);
        assert!(!truncated);
    }

    /// The request budget clamps a round, not just a walk: with 25 of 30 requests spent
    /// and 12 legs wanting page 3, exactly the first 5 in endpoint order are read and the
    /// walk reports the rest as truncated.
    #[tokio::test]
    async fn the_request_budget_clamps_a_round_to_the_pages_it_can_still_afford() {
        use std::sync::{Arc, Mutex};
        // Round 1: 13 legs, the last exhausted at once (13 spent); round 2: the other
        // 12 (25 spent); round 3: 12 legs, 5 requests left. No limit, so every full
        // page deepens.
        let requested = Arc::new(Mutex::new(Vec::<(usize, u32)>::new()));
        let fetch = {
            let requested = requested.clone();
            move |url: String| {
                let requested = requested.clone();
                async move {
                    let (leg, page) = walk_target(&url);
                    requested.lock().unwrap().push((leg, page));
                    if leg == 12 {
                        return Ok("[]".to_string());
                    }
                    let base = (leg as u64) * 1000 + u64::from(page) * 100;
                    let rows: Vec<(u64, u32)> = (0..100u32)
                        .map(|i| (base + u64::from(i), 50_000 - page * 1000 - i))
                        .collect();
                    Ok(walk_page(&rows))
                }
            }
        };
        let (_, truncated) = walk_mrs(&walk_plan(13), None, fetch).await.unwrap();
        let requested = requested.lock().unwrap();
        assert_eq!(requested.len(), MAX_FILTER_REQUESTS);
        let mut third: Vec<usize> = requested
            .iter()
            .filter(|(_, page)| *page == 3)
            .map(|(leg, _)| *leg)
            .collect();
        third.sort_unstable();
        assert_eq!(third, [0, 1, 2, 3, 4]);
        assert!(!requested.iter().any(|(_, page)| *page > 3));
        assert!(truncated);
    }

    #[tokio::test]
    async fn a_round_holds_no_more_than_six_glab_spawns_in_flight() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let fetch = {
            let (in_flight, peak, calls) = (in_flight.clone(), peak.clone(), calls.clone());
            move |_url: String| {
                let (in_flight, peak, calls) = (in_flight.clone(), peak.clone(), calls.clone());
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    Ok("[]".to_string())
                }
            }
        };
        let (_, truncated) = walk_mrs(&walk_plan(12), None, fetch).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 12);
        // At the cap, not under it: the round really is concurrent.
        assert_eq!(peak.load(Ordering::SeqCst), MAX_CONCURRENT_LEG_FETCHES);
        assert_eq!(MAX_CONCURRENT_LEG_FETCHES, 6);
        assert!(!truncated);
    }

    /// A joined round reports the error the serial walk would have hit first: the
    /// earliest failing leg in endpoint order, not the earliest to fail in time.
    #[tokio::test]
    async fn a_round_reports_the_first_error_in_endpoint_order() {
        let fetch = |url: String| async move {
            let failed: AppResult<String> = match walk_target(&url).0 {
                0 => {
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    Err(AppError::Glab("leg 0 failed".into()))
                }
                _ => Err(AppError::Glab("leg 1 failed".into())),
            };
            failed
        };
        let Err(error) = walk_mrs(&walk_plan(2), None, fetch).await else {
            panic!("both legs failed, so the round must too");
        };
        assert_eq!(error.to_string(), "leg 0 failed");
    }

    #[test]
    fn the_paging_horizon_is_the_documented_bound() {
        // The completeness claim in the module comment rests on these three, so a
        // change to any of them is a change to what the UI may promise.
        assert_eq!(FILTER_PAGE_SIZE, 100);
        assert_eq!(MAX_LEG_PAGES, 5);
        assert_eq!(FILTER_PAGE_SIZE * MAX_LEG_PAGES, 500);
        // The request budget must bind before the theoretical worst case does,
        // otherwise it isn't a guard at all.
        assert!(MAX_FILTER_REQUESTS < MAX_FILTER_MEMBERS * 2 * MAX_LEG_PAGES as usize);
        // Every plan endpoint must be a `&page=N`-appendable prefix.
        let f = filter_of(false, false, &["octocat"], &[]);
        for endpoint in plan("merge_requests", &["opened"], true, &f).endpoints {
            // No page of its own yet — the walker owns `&page=N`.
            assert!(
                endpoint.contains('?') && !endpoint.contains("&page="),
                "{endpoint}"
            );
            assert!(
                endpoint.contains(&format!("per_page={FILTER_PAGE_SIZE}")),
                "{endpoint}"
            );
            // Newest-first is PINNED, not inherited: `leg_needs_deeper`'s displacement
            // proof reads "everything deeper is older", so a GitLab default change
            // must not be able to invalidate it quietly.
            assert!(endpoint.contains("&order_by=created_at"), "{endpoint}");
            assert!(endpoint.contains("&sort=desc"), "{endpoint}");
        }
    }

    /// A cap-stopped walk has no completeness proof, so no page built from it can
    /// claim newest-first correctness — INCLUDING one that fills `limit`, since a
    /// capped leg only reached its cap while a deeper page could still have displaced
    /// rows the page already holds. The row count is deliberately not an input.
    #[test]
    fn a_truncated_walk_is_refused_whatever_it_collected() {
        // The kind is part of the contract: the frontend's list retry skips a re-walk on
        // InvalidArgument, and a transient-looking Glab would spend another round of
        // `glab` calls reaching the same horizon.
        match refuse_truncated_walk(true) {
            Err(AppError::InvalidArgument(msg)) => {
                // The copy has to name the bound and the remedy, or it leaves the user
                // with no next move. A narrow filter can hit the horizon too, so dropping
                // one of the combined filters has to be offered alongside narrowing.
                assert!(
                    msg.contains(&(FILTER_PAGE_SIZE * MAX_LEG_PAGES).to_string()),
                    "{msg}"
                );
                assert!(msg.contains("Narrow the filter"), "{msg}");
                assert!(msg.contains("per filter value"), "{msg}");
                assert!(msg.contains("drop one of the combined filters"), "{msg}");
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn an_untruncated_walk_is_never_refused() {
        // Exhausted and proven-complete legs together ARE the whole repo, so zero
        // matches is the answer — refusing here would turn an honest empty list into
        // an error.
        assert!(refuse_truncated_walk(false).is_ok());
    }

    #[test]
    fn an_empty_value_and_an_unresolvable_viewer_are_typed_errors() {
        // An empty value would encode to an empty param GitLab reads as no filter.
        for empty in [
            filter_of(false, false, &[""], &[]),
            filter_of(false, false, &[], &[""]),
        ] {
            assert!(matches!(
                plan_filtered_list(
                    "grp%2Fproj",
                    "merge_requests",
                    &["opened"],
                    true,
                    None,
                    &empty
                ),
                Err(AppError::InvalidArgument(_))
            ));
        }
        // A "mine" axis without a resolved viewer errors rather than listing
        // unnarrowed under an active filter badge.
        let mine = filter_of(true, false, &[], &[]);
        for viewer in [None, Some("")] {
            assert!(matches!(
                plan_filtered_list(
                    "grp%2Fproj",
                    "merge_requests",
                    &["opened"],
                    true,
                    viewer,
                    &mine
                ),
                Err(AppError::Glab(_))
            ));
        }
    }

    /// Rows as the legs return them, with the author/label/created_at fields the
    /// client predicates and the ordering read.
    fn leg_row(number: u64, author: &str, labels: &[&str], created_at: &str) -> PrInfo {
        PrInfo {
            author: Some(PrAuthor {
                login: author.to_string(),
            }),
            labels: labels
                .iter()
                .map(|name| PrListLabel {
                    name: (*name).to_string(),
                })
                .collect(),
            created_at: created_at.to_string(),
            ..row(number, "head", "main", None)
        }
    }

    #[test]
    fn the_merge_dedupes_applies_the_client_axes_orders_and_truncates() {
        let f = filter_of(true, true, &["octocat"], &["bug"]);
        let p = plan("merge_requests", &["opened"], true, &f);
        let rows = vec![
            // Assignee leg.
            leg_row(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z"),
            leg_row(2, "someone-else", &["bug"], "2026-03-01T00:00:00.000Z"),
            // Reviewer leg — MR 1 again (viewer is assignee AND reviewer), plus one
            // carrying the right author but the wrong label.
            leg_row(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z"),
            leg_row(3, "octocat", &["chore"], "2026-02-01T00:00:00.000Z"),
            leg_row(4, "octocat", &["chore", "bug"], "2026-04-01T00:00:00.000Z"),
        ];
        let merged = merge_filtered_mrs(rows, &p, None);
        // Wrong author (2) and wrong label (3) are dropped; 1 appears once; newest
        // created first.
        assert_eq!(
            merged.iter().map(|m| m.number).collect::<Vec<_>>(),
            vec![4, 1]
        );
        // `limit` narrows the MERGED page, after the predicates have run.
        let one = merge_filtered_mrs(
            vec![
                leg_row(4, "octocat", &["bug"], "2026-04-01T00:00:00.000Z"),
                leg_row(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z"),
            ],
            &p,
            Some(1),
        );
        assert_eq!(one.iter().map(|m| m.number).collect::<Vec<_>>(), vec![4]);
    }

    #[test]
    fn a_filtered_mr_page_reports_its_stack_membership_unknown() {
        // Chain inference reads the WHOLE open list, so a filtered subset can't
        // position rows — the decoration is unfetched, not absent.
        let f = filter_of(false, false, &["octocat"], &[]);
        let p = plan("merge_requests", &["opened"], true, &f);
        let mut stacked = leg_row(7, "octocat", &[], "2026-01-01T00:00:00.000Z");
        stacked.stack = Some(PrStackInfo {
            id: "mr-7".to_string(),
            position: 1,
            size: 2,
        });
        let merged = merge_filtered_mrs(vec![stacked], &p, None);
        assert!(merged[0].stack.is_none());
        assert!(merged[0].stack_unknown);
    }

    #[test]
    fn a_row_with_no_author_fails_an_active_author_predicate() {
        let f = filter_of(true, false, &["octocat"], &[]);
        let p = plan("merge_requests", &["opened"], true, &f);
        let mut anonymous = leg_row(5, "octocat", &[], "2026-01-01T00:00:00.000Z");
        anonymous.author = None;
        assert!(merge_filtered_mrs(vec![anonymous], &p, None).is_empty());
        // With no author predicate, the same row survives.
        let mine = filter_of(true, false, &[], &[]);
        let p = plan("merge_requests", &["opened"], true, &mine);
        let mut anonymous = leg_row(5, "octocat", &[], "2026-01-01T00:00:00.000Z");
        anonymous.author = None;
        assert_eq!(merge_filtered_mrs(vec![anonymous], &p, None).len(), 1);
    }

    #[test]
    fn the_issue_merge_shares_the_predicates_and_ordering() {
        let f = filter_of(true, false, &["octocat"], &["bug"]);
        let p = plan("issues", &["opened"], false, &f);
        let issue = |number: u64, author: &str, labels: &[&str], created_at: &str| IssueInfo {
            number,
            url: String::new(),
            title: format!("issue {number}"),
            state: "OPEN".to_string(),
            created_at: created_at.to_string(),
            updated_at: String::new(),
            author: Some(PrAuthor {
                login: author.to_string(),
            }),
            labels: labels
                .iter()
                .map(|name| PrListLabel {
                    name: (*name).to_string(),
                })
                .collect(),
        };
        let merged = merge_filtered_issues(
            vec![
                issue(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z"),
                issue(1, "octocat", &["bug"], "2026-01-01T00:00:00.000Z"),
                issue(2, "someone-else", &["bug"], "2026-05-01T00:00:00.000Z"),
                issue(3, "octocat", &["bug"], "2026-03-01T00:00:00.000Z"),
            ],
            &p,
            None,
        );
        assert_eq!(
            merged.iter().map(|i| i.number).collect::<Vec<_>>(),
            vec![3, 1]
        );
    }

    #[test]
    fn infer_mr_stacks_unmarks_the_whole_component_not_just_the_bad_link() {
        // A backport shape: !10 and !11 both source feat-a (onto main and release),
        // !12 stacks on feat-a, !13 on !12. !12's base is an ambiguous open-MR head,
        // so !12 is NOT a bottom — dropping only the bad link would re-root the
        // chain there and report [12, 13] as a stack. The ambiguity poisons the
        // whole component instead.
        assert!(infer_mr_stacks(&[
            (10, "feat-a", "main"),
            (11, "feat-a", "release"),
            (12, "feat-b", "feat-a"),
            (13, "feat-c", "feat-b"),
        ])
        .is_empty());
    }

    #[test]
    fn infer_mr_stacks_finds_nothing_without_a_chain() {
        // Independent MRs onto the trunk — a lone MR is not a stack of one.
        assert!(infer_mr_stacks(&[(1, "feat-a", "main"), (2, "feat-b", "main")]).is_empty());
        assert!(infer_mr_stacks(&[]).is_empty());
        // A self-targeting MR can't be its own parent.
        assert!(infer_mr_stacks(&[(1, "feat-a", "feat-a")]).is_empty());
        // A 2-cycle (each MR targets the other's source branch) has no parentless
        // bottom, so the component yields nothing rather than looping.
        assert!(infer_mr_stacks(&[(1, "feat-a", "feat-b"), (2, "feat-b", "feat-a")]).is_empty());
    }

    #[test]
    fn infer_mr_stacks_handles_two_independent_chains() {
        let rows = chain_of(&[
            (1, "a1", "main"),
            (2, "a2", "a1"),
            (5, "b1", "release"),
            (6, "b2", "b1"),
        ]);
        assert_eq!(
            rows,
            vec![
                (1, "mr-1".to_string(), 1, 2),
                (2, "mr-1".to_string(), 2, 2),
                (5, "mr-5".to_string(), 1, 2),
                (6, "mr-5".to_string(), 2, 2),
            ]
        );
    }

    #[test]
    fn gitlab_order_by_maps_each_sort() {
        assert_eq!(gitlab_order_by("stars"), "star_count");
        assert_eq!(gitlab_order_by("updated"), "last_activity_at");
        // "best" deliberately avoids `similarity` (member-scoped → empty public
        // searches); star_count is the relevance proxy.
        assert_eq!(gitlab_order_by("best"), "star_count");
    }

    #[test]
    fn star_result_rejects_a_304_in_the_request_url() {
        assert!(star_result(0, "").is_ok());
        assert!(star_result(1, "glab: 304 Not Modified").is_ok());
        let stderr = "Post \"https://gitlab.com/api/v4/projects/acme%2Fhttp-304-cache/star\": dial tcp: lookup gitlab.com: no such host";
        assert!(!mask_host_tokens(stderr).contains("304"));
        assert!(matches!(
            star_result(1, stderr),
            Err(AppError::Glab(detail)) if detail == stderr
        ));
    }

    #[test]
    fn star_result_rejects_a_304_in_the_host_port() {
        let stderr = "dial tcp 10.0.0.5:3040: connect: connection refused";
        assert!(!mask_host_tokens(stderr).contains("304"));
        assert!(matches!(
            star_result(1, stderr),
            Err(AppError::Glab(detail)) if detail == stderr
        ));
        assert!(matches!(
            star_result(1, "  "),
            Err(AppError::Glab(detail)) if detail == "glab exited with code 1 toggling the star"
        ));
    }

    #[test]
    fn fork_failure_keeps_transport_details_and_names_real_conflicts() {
        assert!(matches!(
            fork_failure(1, "glab: HTTP 409 Conflict"),
            AppError::Glab(detail) if detail == "You already have a fork of this project on GitLab."
        ));
        let stderr = "Post \"https://gitlab.example/api/v4/projects/acme%2F409-page/fork\": dial tcp 192.0.2.1:443: connect: connection refused";
        assert!(matches!(
            fork_failure(1, stderr),
            AppError::Glab(detail) if detail == stderr
        ));
    }

    #[test]
    fn glab_output_404_masks_transport_identifiers_in_both_streams() {
        for transport in [
            "Get \"https://gitlab.example/api/v4/projects/1/jobs/11404123456/artifacts\": connection refused",
            "dial tcp proxy-404.example:443: connect: connection refused",
        ] {
            assert!(!glab_output_is_404(transport, ""), "{transport}");
            assert!(!glab_output_is_404("", transport), "{transport}");
        }
        assert!(glab_output_is_404("404 Not Found", ""));
        assert!(glab_output_is_404(
            "",
            r#"{"message":"404 File Not Found"}"#
        ));
    }

    #[test]
    fn glab_output_404_distinguishes_absence_from_other_failures() {
        // glab's 404 shapes (stderr line and/or JSON body).
        assert!(glab_output_is_404("404 Not Found", ""));
        assert!(glab_output_is_404(
            "",
            "{\"message\":\"404 File Not Found\"}"
        ));
        // Auth / rate-limit / 5xx must surface, not read as "no README".
        assert!(!glab_output_is_404("401 Unauthorized", ""));
        assert!(!glab_output_is_404("429 Too Many Requests", ""));
        assert!(!glab_output_is_404("500 Internal Server Error", ""));
        assert!(!glab_output_is_404("", ""));
    }

    #[test]
    fn gl_search_repo_parses_and_skips_malformed() {
        let item = serde_json::json!({
            "path_with_namespace": "group/sub/repo",
            "path": "repo",
            "name": "repo",
            "namespace": { "full_path": "group/sub" },
            "visibility": "private",
            "archived": false,
            "forked_from_project": { "id": 5 },
            "http_url_to_repo": "https://gitlab.com/group/sub/repo.git",
            "ssh_url_to_repo": "git@gitlab.com:group/sub/repo.git",
            "description": "desc",
            "last_activity_at": "2026-01-01T00:00:00Z",
            "star_count": 42,
            "web_url": "https://gitlab.com/group/sub/repo",
            "default_branch": "main"
        });
        let r = gl_search_repo_from_value(&item).expect("parses");
        assert_eq!(r.full_name, "group/sub/repo");
        assert_eq!(r.owner, "group/sub");
        assert!(r.private);
        assert!(r.fork);
        assert_eq!(r.stars, Some(42));
        // No per-request language on this endpoint.
        assert!(r.language.is_none());
        assert_eq!(r.default_branch.as_deref(), Some("main"));
        // Missing path_with_namespace → skipped.
        assert!(gl_search_repo_from_value(&serde_json::json!({ "name": "x" })).is_none());
    }

    #[test]
    fn gl_search_repo_name_is_slug_not_display_name() {
        // GitLab's `name` is a DISPLAY name that can diverge from the URL slug
        // (`path`). `ForgeSearchRepo.name` must be the slug so
        // `owner + "/" + name == full_name` and by-owner/name commands address the
        // right project.
        let item = serde_json::json!({
            "path_with_namespace": "grp/pretty-name",
            "path": "pretty-name",
            "name": "Pretty Name",
            "web_url": "https://gitlab.com/grp/pretty-name"
        });
        let r = gl_search_repo_from_value(&item).expect("parses");
        assert_eq!(
            r.name, "pretty-name",
            "name must be the slug, not the display name"
        );
        assert_eq!(r.owner, "grp");
        assert_eq!(r.full_name, "grp/pretty-name");
        // The load-bearing identity every by-owner/name command relies on.
        assert_eq!(format!("{}/{}", r.owner, r.name), r.full_name);

        // Fallback: when `path` is absent, the slug is the last segment of
        // path_with_namespace (never the display `name`), and owner still holds.
        let no_path = serde_json::json!({
            "path_with_namespace": "a/b/pretty-name",
            "name": "Pretty Name"
        });
        let r2 = gl_search_repo_from_value(&no_path).expect("parses");
        assert_eq!(r2.name, "pretty-name");
        assert_eq!(r2.owner, "a/b");
        assert_eq!(format!("{}/{}", r2.owner, r2.name), r2.full_name);
    }

    #[test]
    fn credential_entries_are_reset_then_helper() {
        let entries = gitlab_credential_entries("gitlab.com", "/abs/glab");
        assert_eq!(entries.len(), 2);
        // entry[0] resets the helper chain: empty value, nothing after the `=`.
        assert_eq!(entries[0], "credential.https://gitlab.com.helper=");
        assert_eq!(
            entries[1],
            "credential.https://gitlab.com.helper=!\"/abs/glab\" auth git-credential"
        );
        // No host is special-cased: a port rides through on the canonical host too.
        let ported = gitlab_credential_entries("gitlab.com:8443", "/abs/glab");
        assert_eq!(ported[0], "credential.https://gitlab.com:8443.helper=");
    }

    #[test]
    fn credential_entries_substitute_self_managed_host() {
        let entries = gitlab_credential_entries("gitlab.example.com", "/abs/glab");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], "credential.https://gitlab.example.com.helper=");
        assert_eq!(
            entries[1],
            "credential.https://gitlab.example.com.helper=!\"/abs/glab\" auth git-credential"
        );
        // A ported instance keys on the authority — git won't match a portless key.
        let ported = gitlab_credential_entries("gitlab.example.com:8443", "/abs/glab");
        assert_eq!(
            ported[0],
            "credential.https://gitlab.example.com:8443.helper="
        );
        assert_eq!(
            ported[1],
            "credential.https://gitlab.example.com:8443.helper=!\"/abs/glab\" auth git-credential"
        );
        // git spells an IPv6 credential context bracketed (measured against git 2.51),
        // so the key must carry the brackets to match the request.
        let v6 = gitlab_credential_entries("[::1]:8443", "/abs/glab");
        assert_eq!(v6[0], "credential.https://[::1]:8443.helper=");
    }

    #[test]
    fn ported_remote_gates_on_bare_host_but_keys_on_authority() {
        // The trap `clone_credential_config` threads: glab's `hosts:` keys are
        // port-stripped, so the gate needs the bare host while the key needs the port.
        let url = "https://gitlab.example.com:8443/g/s/r.git";
        assert_eq!(
            crate::forge::remote_host(url).as_deref(),
            Some("gitlab.example.com")
        );
        assert_eq!(
            crate::forge::remote_authority(url).as_deref(),
            Some("gitlab.example.com:8443"),
        );
        let entries =
            gitlab_credential_entries(&crate::forge::remote_authority(url).unwrap(), "/abs/glab");
        assert_eq!(
            entries[0],
            "credential.https://gitlab.example.com:8443.helper="
        );
    }

    #[test]
    fn a_crafted_authority_emits_no_entries_at_all() {
        // Fail OPEN to ambient rather than installing an attacker's `!`-shell helper.
        assert!(gitlab_credential_entries("gitlab.com:443.helper=!evil #", "/abs/glab").is_empty());
        assert!(gitlab_credential_entries("gitlab.com;evil", "/abs/glab").is_empty());
    }

    #[test]
    fn job_status_maps_to_check_buckets() {
        // Only "success" reads as passed.
        assert_eq!(map_job_check_status("success"), "SUCCESS");
        // Terminal-failure states.
        assert_eq!(map_job_check_status("failed"), "FAILURE");
        assert_eq!(map_job_check_status("canceled"), "CANCELLED");
        assert_eq!(map_job_check_status("cancelled"), "CANCELLED");
        // Skipped jobs read as their own muted bucket, not pending.
        assert_eq!(map_job_check_status("skipped"), "SKIPPED");
        // Everything else (in-flight, manual, unknown) → pending bucket. `manual`
        // stays pending — it's blocked on a human, not skipped.
        for s in ["running", "pending", "manual", "created", "weird_new_state"] {
            assert_eq!(map_job_check_status(s), "PENDING", "status {s}");
        }
    }

    #[test]
    fn approval_notes_map_to_the_right_variant() {
        let a = || {
            gl_actor(Some(
                serde_json::from_str(
                    r#"{"username":"theBGuy","avatar_url":"https://gl/u/theBGuy.png"}"#,
                )
                .expect("user should parse"),
            ))
        };
        let d = || "2026-07-02T05:45:40.961Z".to_string();
        match map_approval_note("approved this merge request", a(), d()) {
            Some(ForgeTimelineEventOut::Approved { actor, .. }) => {
                // The username fills both id and label; the avatar rides along.
                assert_eq!(
                    (actor.id.as_str(), actor.label.as_str()),
                    ("theBGuy", "theBGuy")
                );
                assert_eq!(actor.avatar_url, "https://gl/u/theBGuy.png");
            }
            _ => panic!("expected Approved"),
        }
        assert!(matches!(
            map_approval_note("unapproved this merge request", a(), d()),
            Some(ForgeTimelineEventOut::Unapproved { .. })
        ));
        assert!(matches!(
            map_approval_note("requested changes", a(), d()),
            Some(ForgeTimelineEventOut::ChangesRequested { .. })
        ));
        // A non-approval system note (e.g. a time-tracking note) is not a timeline event.
        assert!(map_approval_note("added 3h of time spent", a(), d()).is_none());
        // Leading/trailing whitespace is tolerated.
        assert!(matches!(
            map_approval_note("  approved this merge request  ", a(), d()),
            Some(ForgeTimelineEventOut::Approved { .. })
        ));
        // A deleted-account note keeps its event with an all-empty actor.
        let ghost = gl_actor(None);
        assert!(ghost.label.is_empty() && ghost.avatar_url.is_empty());
        assert!(matches!(
            map_approval_note("approved this merge request", ghost, d()),
            Some(ForgeTimelineEventOut::Approved { .. })
        ));
    }

    #[test]
    fn label_event_color_is_stripped_to_bare_hex() {
        let ev = |json: &str| -> GlabLabelEvent {
            serde_json::from_str(json).expect("label event should parse")
        };
        // `resource_label_events` returns `color` with a leading `#`; the
        // `Labeled.color` contract is bare hex.
        match map_label_event(ev(
            r##"{"action":"add","created_at":"2026-06-30T00:35:46.215Z",
            "user":{"username":"theBGuy"},
            "label":{"name":"enhancement","color":"#5cb85c"}}"##,
        )) {
            Some(ForgeTimelineEventOut::Labeled {
                label,
                color,
                added,
                actor,
                ..
            }) => {
                assert_eq!((label.as_str(), color.as_str()), ("enhancement", "5cb85c"));
                assert!(added);
                assert_eq!(actor.id, "theBGuy");
            }
            _ => panic!("expected Labeled"),
        }
        // An already-bare color is unchanged (idempotent), and `remove` is a removal.
        assert!(matches!(
            map_label_event(ev(r##"{"action":"remove","created_at":"2026-06-30T00:35:46.215Z",
                "user":{"username":"theBGuy"},
                "label":{"name":"enhancement","color":"5cb85c"}}"##)),
            Some(ForgeTimelineEventOut::Labeled { color, added: false, .. }) if color == "5cb85c"
        ));
        // A deleted label leaves `label: null` — the entry is skipped.
        assert!(map_label_event(ev(
            r#"{"action":"add","created_at":"2026-06-30T00:35:46.215Z","label":null}"#
        ))
        .is_none());
        // An unknown or missing action is skipped, never rendered as a removal.
        for action in [r#""relabel""#, r#""""#] {
            assert!(
                map_label_event(ev(&format!(
                    r##"{{"action":{action},"created_at":"2026-06-30T00:35:46.215Z",
                        "label":{{"name":"enhancement","color":"#5cb85c"}}}}"##
                )))
                .is_none(),
                "action {action}"
            );
        }
        // `action` absent entirely (serde default) is the same skip.
        assert!(
            map_label_event(ev(r##"{"created_at":"2026-06-30T00:35:46.215Z",
                "label":{"name":"enhancement","color":"#5cb85c"}}"##))
            .is_none()
        );
    }

    #[test]
    fn issue_system_notes_map_to_the_right_variant() {
        let a = || {
            gl_actor(Some(
                serde_json::from_str(
                    r#"{"username":"theBGuy","avatar_url":"https://gl/u/theBGuy.png"}"#,
                )
                .expect("user should parse"),
            ))
        };
        let d = || "2026-08-23T05:45:40.961Z".to_string();

        match map_issue_system_note("assigned to @theBGuy", a(), d()) {
            Some(ForgeTimelineEventOut::Assigned {
                assignee,
                added,
                actor,
                ..
            }) => {
                assert_eq!(assignee, "theBGuy");
                assert!(added);
                assert_eq!(actor.id, "theBGuy");
            }
            _ => panic!("expected Assigned"),
        }
        assert!(matches!(
            map_issue_system_note("unassigned @theBGuy", a(), d()),
            Some(ForgeTimelineEventOut::Assigned { added: false, .. })
        ));
        // Multi-assignee bodies are skipped rather than half-parsed.
        assert!(map_issue_system_note("assigned to @a and @b", a(), d()).is_none());
        // A bare prefix with no username is not an event either.
        assert!(map_issue_system_note("assigned to @", a(), d()).is_none());

        match map_issue_system_note("mentioned in merge request !151", a(), d()) {
            Some(ForgeTimelineEventOut::CrossReferenced {
                source_kind,
                source_number,
                source_repo,
                will_close,
                ..
            }) => {
                assert_eq!((source_kind.as_str(), source_number), ("pr", 151));
                assert!(source_repo.is_empty() && !will_close);
            }
            _ => panic!("expected CrossReferenced"),
        }
        assert!(matches!(
            map_issue_system_note("mentioned in issue #150", a(), d()),
            Some(ForgeTimelineEventOut::CrossReferenced {
                source_number: 150,
                ..
            })
        ));
        // Cross-PROJECT mentions carry a project path the neutral shape can't
        // express — they must NOT match as a same-project reference.
        assert!(
            map_issue_system_note("mentioned in merge request group/proj!7", a(), d()).is_none()
        );
        assert!(map_issue_system_note("mentioned in issue group/proj#7", a(), d()).is_none());
        // A non-numeric tail is not a reference.
        assert!(map_issue_system_note("mentioned in issue #abc", a(), d()).is_none());

        match map_issue_system_note("marked this issue as a duplicate of #12", a(), d()) {
            Some(ForgeTimelineEventOut::MarkedAsDuplicate {
                canonical_kind,
                canonical_number,
                ..
            }) => assert_eq!((canonical_kind.as_str(), canonical_number), ("issue", 12)),
            _ => panic!("expected MarkedAsDuplicate"),
        }

        // gitlab.com's live wording, plus the short form kept for older instances.
        for body in ["locked the discussion in this issue", "locked this issue"] {
            assert!(
                matches!(
                    map_issue_system_note(body, a(), d()),
                    Some(ForgeTimelineEventOut::Locked { locked: true, .. })
                ),
                "body {body}"
            );
        }
        for body in [
            "unlocked the discussion in this issue",
            "unlocked this issue",
        ] {
            assert!(
                matches!(
                    map_issue_system_note(body, a(), d()),
                    Some(ForgeTimelineEventOut::Locked { locked: false, .. })
                ),
                "body {body}"
            );
        }
        // Leading/trailing whitespace is tolerated, like the approval matcher.
        assert!(matches!(
            map_issue_system_note("  locked the discussion in this issue  ", a(), d()),
            Some(ForgeTimelineEventOut::Locked { locked: true, .. })
        ));
        // Anything else GitLab writes as a system note is skipped, never guessed.
        assert!(map_issue_system_note("changed the description", a(), d()).is_none());
        assert!(map_issue_system_note("added 3h of time spent", a(), d()).is_none());
    }

    #[test]
    fn issue_milestone_events_map_or_skip() {
        let ev = |json: &str| -> GlabMilestoneEvent {
            serde_json::from_str(json).expect("milestone event should parse")
        };
        match map_issue_milestone_event(ev(r#"{"action":"add",
            "created_at":"2026-08-23T00:00:00Z","user":{"username":"theBGuy"},
            "milestone":{"title":"v1.0"}}"#))
        {
            Some(ForgeTimelineEventOut::Milestoned {
                milestone,
                added,
                actor,
                date,
            }) => {
                assert_eq!(milestone, "v1.0");
                assert!(added);
                assert_eq!(actor.id, "theBGuy");
                assert_eq!(date, "2026-08-23T00:00:00Z");
            }
            _ => panic!("expected Milestoned"),
        }
        assert!(matches!(
            map_issue_milestone_event(ev(r#"{"action":"remove",
                "created_at":"2026-08-23T00:00:00Z","user":{"username":"theBGuy"},
                "milestone":{"title":"v1.0"}}"#)),
            Some(ForgeTimelineEventOut::Milestoned { added: false, .. })
        ));
        // A deleted milestone leaves `milestone: null` — the entry is skipped.
        assert!(map_issue_milestone_event(ev(r#"{"action":"add",
            "created_at":"2026-08-23T00:00:00Z","user":{"username":"theBGuy"},
            "milestone":null}"#))
        .is_none());
        // An unknown or missing action is skipped, never rendered as a removal.
        for action in [r#""retitle""#, r#""""#] {
            assert!(
                map_issue_milestone_event(ev(&format!(
                    r#"{{"action":{action},"created_at":"2026-08-23T00:00:00Z",
                        "milestone":{{"title":"v1.0"}}}}"#
                )))
                .is_none(),
                "action {action}"
            );
        }
        // `action` absent entirely (serde default) is the same skip.
        assert!(map_issue_milestone_event(ev(
            r#"{"created_at":"2026-08-23T00:00:00Z","milestone":{"title":"v1.0"}}"#
        ))
        .is_none());
    }

    #[test]
    fn state_events_map_close_reopen_and_merge() {
        let ev = |state: &str| -> GlabStateEvent {
            serde_json::from_str(&format!(
                r#"{{"state":"{state}","created_at":"2026-08-23T00:00:00Z",
                    "user":{{"username":"theBGuy"}}}}"#
            ))
            .expect("state event should parse")
        };
        match map_state_event(ev("closed")) {
            Some(ForgeTimelineEventOut::Closed {
                state_reason,
                actor,
                date,
            }) => {
                // GitLab reports no close reason.
                assert!(state_reason.is_empty());
                assert_eq!(actor.id, "theBGuy");
                assert_eq!(date, "2026-08-23T00:00:00Z");
            }
            _ => panic!("expected Closed"),
        }
        assert!(matches!(
            map_state_event(ev("reopened")),
            Some(ForgeTimelineEventOut::Reopened { .. })
        ));
        // `merged` reaches this mapper only from the MR arm; GitLab never reports it
        // on an issue.
        assert!(matches!(
            map_state_event(ev("merged")),
            Some(ForgeTimelineEventOut::Merged {
                commit_oid: None,
                ..
            })
        ));
        // An unknown/new state is skipped rather than guessed.
        assert!(map_state_event(ev("weird_new_state")).is_none());
        assert!(map_state_event(ev("")).is_none());
    }

    #[test]
    fn timeline_sorts_ascending_by_date_empties_first() {
        let mut events = [
            ForgeTimelineEventOut::Merged {
                actor: gl_actor(None),
                commit_oid: None,
                date: "2026-07-02T00:00:00Z".into(),
            },
            ForgeTimelineEventOut::Approved {
                actor: gl_actor(None),
                date: String::new(),
            },
            ForgeTimelineEventOut::Closed {
                actor: gl_actor(None),
                state_reason: String::new(),
                date: "2026-07-01T00:00:00Z".into(),
            },
        ];
        events.sort_by_cached_key(timeline_event_instant);
        let dates: Vec<&str> = events.iter().map(timeline_event_date).collect();
        assert_eq!(
            dates,
            vec!["", "2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z"]
        );
    }

    #[test]
    fn timeline_sorts_by_instant_across_mixed_fractional_precision() {
        // GitLab stamps most timestamps with millis but not all endpoints agree, and
        // a string compare gets mixed widths backwards: '.' (0x2E) < 'Z' (0x5A), so
        // "…:03.613Z" sorts BEFORE "…:03Z" while being the LATER instant.
        let with_millis = "2026-07-01T00:00:03.613Z";
        let bare = "2026-07-01T00:00:03Z";
        assert!(with_millis < bare, "the string order is the trap");

        let ev = |date: &str| ForgeTimelineEventOut::Approved {
            actor: gl_actor(None),
            date: date.to_string(),
        };
        let mut events = [ev(with_millis), ev(bare), ev("")];
        events.sort_by_cached_key(timeline_event_instant);
        let dates: Vec<&str> = events.iter().map(timeline_event_date).collect();
        // Undated first, then true chronological order — the reverse of the strings
        // for the dated pair.
        assert_eq!(dates, vec!["", bare, with_millis]);
    }

    #[test]
    fn message_body_strips_title_and_separator() {
        // Title + blank separator + body → the body only.
        assert_eq!(
            message_body_from_full("Fix the thing\n\nDetails here\nMore details"),
            "Details here\nMore details"
        );
        // A single-line message has no body.
        assert_eq!(message_body_from_full("Just a title"), "");
        // No blank separator (title directly followed by body) still drops the title.
        assert_eq!(message_body_from_full("Title\nbody line"), "body line");
        // Trailing whitespace/newlines are trimmed.
        assert_eq!(message_body_from_full("Title\n\nbody\n\n"), "body");
        // Empty message → empty body.
        assert_eq!(message_body_from_full(""), "");
        // CRLF: the separator after the title's own "\r" line is consumed.
        assert_eq!(
            message_body_from_full("Title\r\n\r\nbody"),
            "body".trim_end()
        );
    }

    #[test]
    fn commit_comment_id_parses_and_rejects_malformed() {
        // Valid composite: opaque hex discussion id + numeric note id.
        assert_eq!(
            parse_commit_comment_id("abc123def:456").unwrap(),
            ("abc123def".to_string(), 456u64)
        );
        // No colon → rejected.
        assert!(parse_commit_comment_id("abc123").is_err());
        // Empty discussion id → rejected.
        assert!(parse_commit_comment_id(":456").is_err());
        // Non-numeric note id → rejected.
        assert!(parse_commit_comment_id("abc:notanumber").is_err());
        // Empty note id → rejected.
        assert!(parse_commit_comment_id("abc:").is_err());
    }

    #[test]
    fn commit_anchor_keeps_old_side_path_without_line() {
        // New side present → path + new line.
        let new_side = GlabCommitNotePosition {
            new_path: "src/main.rs".into(),
            new_line: Some(42),
            old_path: "src/main.rs".into(),
            line_range: None,
        };
        assert_eq!(
            gl_commit_anchor(&new_side),
            (Some("src/main.rs".to_string()), Some(42))
        );
        // Old-side-only (a comment on a removed line): keep old_path, but line stays
        // None — the old-side number must NOT be mapped into the new-side `line`.
        let old_side = GlabCommitNotePosition {
            new_path: String::new(),
            new_line: None,
            old_path: "src/old.rs".into(),
            line_range: None,
        };
        assert_eq!(
            gl_commit_anchor(&old_side),
            (Some("src/old.rs".to_string()), None)
        );
        // Neither side → whole-commit (no path, no line).
        let none = GlabCommitNotePosition {
            new_path: String::new(),
            new_line: None,
            old_path: String::new(),
            line_range: None,
        };
        assert_eq!(gl_commit_anchor(&none), (None, None));
    }

    #[test]
    fn external_reviews_drop_system_notes_and_map_kinds() {
        // A live-shaped discussions payload: a system note (must be dropped), a
        // plain conversation note (→ "comment"), and an inline DiffNote (→
        // "inline" with path/line/commit).
        let json = r#"[
            {
                "notes": [
                    {
                        "system": true,
                        "body": "approved this merge request",
                        "author": { "username": "someuser" },
                        "created_at": "2026-07-04T00:00:00Z",
                        "resolvable": false,
                        "resolved": null
                    }
                ]
            },
            {
                "notes": [
                    {
                        "system": false,
                        "body": "Consider extracting this helper.",
                        "author": { "username": "coderabbitai" },
                        "created_at": "2026-07-04T00:01:00Z",
                        "resolvable": false,
                        "resolved": null
                    }
                ]
            },
            {
                "notes": [
                    {
                        "system": false,
                        "body": "Off-by-one here.",
                        "author": { "username": "coderabbitai" },
                        "created_at": "2026-07-04T00:02:00Z",
                        "resolvable": true,
                        "resolved": true,
                        "position": {
                            "new_path": "src/main.rs",
                            "new_line": 42,
                            "old_path": "src/main.rs",
                            "old_line": 40,
                            "head_sha": "abc123"
                        }
                    }
                ]
            }
        ]"#;
        let discussions: Vec<GlabDiscussion> = serde_json::from_str(json).unwrap();
        let items = external_items_from_discussions(&discussions);
        // System note filtered out → only the two real notes survive.
        assert_eq!(items.len(), 2);

        let comment = &items[0];
        assert_eq!(comment.kind, "comment");
        assert_eq!(comment.author, "coderabbitai");
        assert!(comment.is_bot);
        assert_eq!(comment.path, "");
        assert_eq!(comment.line, 0);
        assert!(!comment.is_resolved);

        let inline = &items[1];
        assert_eq!(inline.kind, "inline");
        assert_eq!(inline.path, "src/main.rs");
        assert_eq!(inline.line, 42);
        assert_eq!(inline.commit_sha, "abc123");
        // resolvable && resolved == true.
        assert!(inline.is_resolved);
    }

    #[test]
    fn external_reviews_fall_back_to_old_path_and_ignore_unresolvable_resolved() {
        // No new_path (a deletion-side note): fall back to old_path/old_line.
        // `resolved` is meaningless without `resolvable`, so is_resolved stays false.
        let json = r#"[
            {
                "notes": [
                    {
                        "system": false,
                        "body": "This deleted line was load-bearing.",
                        "author": { "username": "copilot-pull-request-reviewer" },
                        "created_at": "2026-07-04T00:03:00Z",
                        "resolvable": false,
                        "resolved": true,
                        "position": {
                            "new_path": "",
                            "new_line": null,
                            "old_path": "src/old.rs",
                            "old_line": 7,
                            "head_sha": ""
                        }
                    }
                ]
            }
        ]"#;
        let discussions: Vec<GlabDiscussion> = serde_json::from_str(json).unwrap();
        let items = external_items_from_discussions(&discussions);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "inline");
        assert_eq!(items[0].path, "src/old.rs");
        assert_eq!(items[0].line, 7);
        assert_eq!(items[0].commit_sha, "");
        // resolved true but not resolvable → not resolved.
        assert!(!items[0].is_resolved);
    }

    #[test]
    fn gl_thread_anchor_picks_side_across_all_four_arms() {
        // Arm 1: new_line + new_path → new side, new line.
        let (path, line, side) = gl_thread_anchor(&GlabNotePosition {
            new_path: "src/main.rs".into(),
            new_line: Some(42),
            old_path: "src/old.rs".into(),
            old_line: Some(7),
            ..Default::default()
        });
        assert_eq!((path.as_str(), line, side), ("src/main.rs", 42, "new"));

        // Arm 2: no new_line, but old_line + old_path → old side, old line.
        let (path, line, side) = gl_thread_anchor(&GlabNotePosition {
            new_path: String::new(),
            new_line: None,
            old_path: "src/old.rs".into(),
            old_line: Some(9),
            ..Default::default()
        });
        assert_eq!((path.as_str(), line, side), ("src/old.rs", 9, "old"));

        // Arm 3: no lines, but a new_path present → new side, line 0.
        let (path, line, side) = gl_thread_anchor(&GlabNotePosition {
            new_path: "src/added.rs".into(),
            new_line: None,
            old_path: String::new(),
            old_line: None,
            ..Default::default()
        });
        assert_eq!((path.as_str(), line, side), ("src/added.rs", 0, "new"));

        // Arm 4 (the fixed fallback): no lines, only old_path → OLD side, line 0.
        let (path, line, side) = gl_thread_anchor(&GlabNotePosition {
            new_path: String::new(),
            new_line: None,
            old_path: "src/removed.rs".into(),
            old_line: None,
            ..Default::default()
        });
        assert_eq!((path.as_str(), line, side), ("src/removed.rs", 0, "old"));
    }

    #[test]
    fn external_reviews_tolerate_missing_and_null_fields() {
        // A note missing author/position/created_at and one with a null position
        // and null author must still map (defaults), not panic or drop the batch.
        let json = r#"[
            {
                "notes": [
                    { "body": "bare note, no other fields" }
                ]
            },
            {
                "notes": [
                    {
                        "system": false,
                        "body": "null author and position",
                        "author": null,
                        "position": null,
                        "created_at": "2026-07-04T00:04:00Z"
                    }
                ]
            }
        ]"#;
        let discussions: Vec<GlabDiscussion> = serde_json::from_str(json).unwrap();
        let items = external_items_from_discussions(&discussions);
        assert_eq!(items.len(), 2);
        // Both fall back to plain-comment kind with empty author.
        assert_eq!(items[0].kind, "comment");
        assert_eq!(items[0].author, "");
        assert_eq!(items[0].body, "bare note, no other fields");
        assert_eq!(items[1].kind, "comment");
        assert_eq!(items[1].author, "");
    }

    #[test]
    fn parses_project_permissions_with_null_group_access() {
        // The exact shape observed live: a direct project grant, no group.
        let json = r#"{
            "permissions": {
                "project_access": { "access_level": 50, "notification_level": 3 },
                "group_access": null
            }
        }"#;
        let p: GlabProjectPermissions = serde_json::from_str(json).unwrap();
        let perms = p.permissions.unwrap();
        assert_eq!(perms.project_access.map(|a| a.access_level), Some(50));
        assert!(perms.group_access.is_none());
    }

    #[test]
    fn maps_project_settings_with_nulled_fields() {
        // GitLab nulls optional fields rather than omitting them.
        let json = r#"{
            "description": null,
            "topics": ["alpha", "beta"],
            "default_branch": "main",
            "visibility": "private",
            "web_url": "https://gitlab.com/g/r",
            "path_with_namespace": "g/r",
            "path": "r",
            "name": "r",
            "archived": false,
            "issues_access_level": "enabled",
            "merge_requests_access_level": "private",
            "wiki_access_level": "disabled",
            "snippets_access_level": "enabled",
            "forking_access_level": "enabled",
            "merge_method": "ff",
            "squash_option": "default_off",
            "remove_source_branch_after_merge": null,
            "only_allow_merge_if_pipeline_succeeds": true,
            "only_allow_merge_if_all_discussions_are_resolved": false
        }"#;
        let s = settings_from_project(serde_json::from_str(json).unwrap());
        assert_eq!(s.description, None);
        assert_eq!(s.default_branch.as_deref(), Some("main"));
        assert_eq!(s.merge_requests_access_level, "private");
        assert_eq!(s.merge_method, "ff");
        assert!(!s.remove_source_branch_after_merge);
        assert!(s.only_allow_merge_if_pipeline_succeeds);
        assert_eq!(s.full_name, "g/r");
    }

    #[tokio::test]
    async fn settings_update_rejects_invalid_enums_and_comma_topics() {
        let valid = || GitLabRepoSettingsInput {
            description: "d".into(),
            topics: vec!["a".into()],
            default_branch: Some("main".into()),
            issues_access_level: "enabled".into(),
            merge_requests_access_level: "enabled".into(),
            wiki_access_level: "disabled".into(),
            snippets_access_level: "private".into(),
            forking_access_level: "enabled".into(),
            merge_method: "merge".into(),
            squash_option: "never".into(),
            remove_source_branch_after_merge: true,
            only_allow_merge_if_pipeline_succeeds: false,
            only_allow_merge_if_all_discussions_are_resolved: false,
        };
        let mut bad_enum = valid();
        bad_enum.merge_method = "octopus".into();
        assert!(update_repo_settings("C:/nonexistent", bad_enum)
            .await
            .is_err());
        let mut bad_topic = valid();
        bad_topic.topics = vec!["a,b".into()];
        assert!(update_repo_settings("C:/nonexistent", bad_topic)
            .await
            .is_err());
    }

    #[test]
    fn ready_gitlab_repo_has_repo_and_merge_request_support() {
        let s = gitlab_status(
            true,
            true,
            "gitlab.com",
            Some("group/repo".into()),
            Some("alice".into()),
        );
        assert_eq!(s.provider, Some(Provider::GitLab));
        assert_eq!(s.login.as_deref(), Some("alice"));
        assert_eq!(s.host.as_deref(), Some("gitlab.com"));
        assert!(s.installed && s.authenticated);
        // repo Some => forgeReady is true; MR reads are implemented…
        assert_eq!(s.repo.as_deref(), Some("group/repo"));
        assert!(s.implemented.pull_requests);
        // …issue reads, and CI pipeline reads.
        assert!(s.implemented.issues && s.implemented.ci);
        // GitLab capability profile (everything but Discussions).
        assert!(!s.capabilities.discussions && s.capabilities.labels);
    }

    #[test]
    fn missing_glab_reports_not_installed() {
        let s = gitlab_status(false, false, "gitlab.com", None, None);
        assert_eq!(s.provider, Some(Provider::GitLab));
        assert!(s.login.is_none());
        assert!(!s.installed && !s.authenticated && s.repo.is_none());
    }

    #[test]
    fn maps_glab_mr_to_neutral_pr() {
        let json = r#"{
            "iid": 7,
            "web_url": "https://gitlab.com/g/r/-/merge_requests/7",
            "title": "Add dark mode",
            "target_branch": "main",
            "source_branch": "feature/dark",
            "draft": false,
            "state": "merged",
            "author": { "username": "alice" },
            "labels": ["enhancement", "ui"],
            "created_at": "2026-07-01T10:00:00Z",
            "sha": "0123456789abcdef0123456789abcdef01234567"
        }"#;
        let p = from_glab_mr(serde_json::from_str(json).unwrap());
        assert_eq!(p.number, 7);
        assert_eq!(p.head_sha, "0123456789abcdef0123456789abcdef01234567");
        assert_eq!(p.base_ref_name, "main");
        assert_eq!(p.head_ref_name, "feature/dark");
        assert_eq!(p.state, "MERGED");
        assert_eq!(p.author.unwrap().login, "alice");
        assert_eq!(p.labels.len(), 2);
        // Opened-time maps through (CI status is a separate follow-up fetch).
        assert_eq!(p.created_at, "2026-07-01T10:00:00Z");
        // The fixture carries no project ids at all — absent must read as same-repo.
        assert!(!p.cross_repository);
    }

    /// A fork MR's source project differs from its target, or GitLab nulled it (a
    /// deleted fork); without a target id the row never reads as a fork.
    #[test]
    fn cross_repository_compares_mr_project_ids() {
        let mr = |ids: &str| -> PrInfo {
            let json = format!(
                r#"{{"iid":7,"web_url":"","title":"t","target_branch":"main",
                     "source_branch":"feat","state":"opened"{ids}}}"#
            );
            from_glab_mr(serde_json::from_str(&json).unwrap())
        };
        // Differing projects → a fork MR.
        assert!(mr(r#","source_project_id":42,"target_project_id":7"#).cross_repository);
        // Same project → a plain branch MR.
        assert!(!mr(r#","source_project_id":7,"target_project_id":7"#).cross_repository);
        // A null (or absent) source beside a target → a deleted fork.
        assert!(mr(r#","source_project_id":null,"target_project_id":7"#).cross_repository);
        assert!(mr(r#","target_project_id":7"#).cross_repository);
        // No target id → false rather than a guess.
        assert!(!mr(r#","source_project_id":42"#).cross_repository);
        assert!(!mr(r#","source_project_id":42,"target_project_id":null"#).cross_repository);
        // An absent or null head sha maps to the "" sentinel, never an error.
        assert_eq!(mr("").head_sha, "");
        assert_eq!(mr(r#","sha":null"#).head_sha, "");
    }

    #[test]
    fn pipeline_status_maps_to_ci_signal() {
        assert_eq!(pipeline_status_to_ci(Some("SUCCESS")), "passing");
        assert_eq!(pipeline_status_to_ci(Some("SKIPPED")), "passing");
        assert_eq!(pipeline_status_to_ci(Some("FAILED")), "failing");
        // A finished cancel has no verdict; one still cancelling is still running.
        assert_eq!(pipeline_status_to_ci(Some("CANCELED")), "neutral");
        assert_eq!(pipeline_status_to_ci(Some("canceled")), "neutral");
        assert_eq!(pipeline_status_to_ci(Some("CANCELING")), "pending");
        assert_eq!(pipeline_status_to_ci(Some("RUNNING")), "pending");
        assert_eq!(pipeline_status_to_ci(Some("PENDING")), "pending");
        assert_eq!(pipeline_status_to_ci(Some("PREPARING")), "pending");
        assert_eq!(
            pipeline_status_to_ci(Some("WAITING_FOR_RESOURCE")),
            "pending"
        );
        // Case-insensitive; unknown → pending (never a false green).
        assert_eq!(pipeline_status_to_ci(Some("running")), "pending");
        assert_eq!(pipeline_status_to_ci(Some("SOMETHING_NEW")), "pending");
        // Null / empty head pipeline → none.
        assert_eq!(pipeline_status_to_ci(None), "none");
        assert_eq!(pipeline_status_to_ci(Some("")), "none");
    }

    #[test]
    fn parse_mr_url_project_extracts_host_and_full_path() {
        // gitlab.com, single-level group.
        let (host, path) =
            parse_mr_url_project("https://gitlab.com/gitlab-org/gitlab/-/merge_requests/245499")
                .unwrap();
        assert_eq!(host, "gitlab.com");
        assert_eq!(path, "gitlab-org/gitlab");

        // Multi-level (nested sub-group) path is normal for GitLab.
        let (host, path) =
            parse_mr_url_project("https://gitlab.example.com/group/sub/project/-/merge_requests/3")
                .unwrap();
        assert_eq!(host, "gitlab.example.com");
        assert_eq!(path, "group/sub/project");

        // Malformed: not an MR url, too-shallow path, `-`-prefixed segment.
        assert!(parse_mr_url_project("https://gitlab.com/gitlab-org/gitlab/-/issues/1").is_err());
        assert!(parse_mr_url_project("https://gitlab.com/only/-/merge_requests/1").is_err());
        assert!(
            parse_mr_url_project("https://gitlab.com/-evil/project/-/merge_requests/1").is_err()
        );
        for url in [
            "https://gitlab.com/gitlab-org/gitlab/-/issues/1",
            "https://gitlab.com/only/-/merge_requests/1",
        ] {
            let AppError::InvalidArgument(message) = parse_mr_url_project(url).unwrap_err() else {
                panic!("expected the existing invalid-argument classification");
            };
            assert_eq!(
                message,
                format!("Couldn't make sense of the merge request link.\ncould not parse project path from MR url: {url}"),
            );
        }
        assert!(parse_mr_url_project("not a url").is_err());
    }

    #[test]
    fn mr_state_maps_to_neutral() {
        assert_eq!(map_mr_state("opened"), "OPEN");
        assert_eq!(map_mr_state("closed"), "CLOSED");
        assert_eq!(map_mr_state("locked"), "MERGING");
        assert_eq!(map_mr_state("merged"), "MERGED");
    }

    #[test]
    fn maps_mr_merge_state_with_head_pipeline() {
        // The live shape while armed with a running pipeline.
        let json = r#"{
            "iid": 6,
            "state": "opened",
            "merge_when_pipeline_succeeds": true,
            "detailed_merge_status": "ci_still_running",
            "head_pipeline": {
                "status": "running",
                "web_url": "https://gitlab.com/g/r/-/pipelines/42"
            }
        }"#;
        let s = merge_state_from(serde_json::from_str(json).unwrap());
        assert!(s.auto_merge_enabled);
        assert_eq!(s.detailed_merge_status, "ci_still_running");
        assert_eq!(s.pipeline_status, "running");
        assert_eq!(s.pipeline_url, "https://gitlab.com/g/r/-/pipelines/42");
        assert!(!s.locked);
        assert_eq!(s.state, "OPEN");
    }

    #[test]
    fn mr_merge_state_tolerates_nulls_and_missing_pipeline() {
        // GitLab nulls the scalars and sends a null head_pipeline for an MR with
        // no pipeline — every field falls back to false / "".
        let json = r#"{
            "iid": 6,
            "state": null,
            "merge_when_pipeline_succeeds": null,
            "detailed_merge_status": null,
            "head_pipeline": null
        }"#;
        let s = merge_state_from(serde_json::from_str(json).unwrap());
        assert!(!s.auto_merge_enabled);
        assert_eq!(s.detailed_merge_status, "");
        assert_eq!(s.pipeline_status, "");
        assert_eq!(s.pipeline_url, "");
        assert!(!s.locked);
        assert_eq!(s.state, "");
    }

    /// `locked` is the raw mid-merge state alone; `state` is the neutral mapping the
    /// slim merge-state read returns, so a locked MR says MERGING there.
    #[test]
    fn mr_merge_state_reports_the_lock_beside_the_neutral_state() {
        let read = |state: serde_json::Value| {
            merge_state_from(
                serde_json::from_value(serde_json::json!({"iid": 6, "state": state})).unwrap(),
            )
        };
        for (raw, locked, state) in [
            ("locked", true, "MERGING"),
            ("merged", false, "MERGED"),
            ("closed", false, "CLOSED"),
            ("opened", false, "OPEN"),
        ] {
            let s = read(serde_json::json!(raw));
            assert_eq!((s.locked, s.state.as_str()), (locked, state), "{raw}");
        }
        let s = read(serde_json::Value::Null);
        assert_eq!((s.locked, s.state.as_str()), (false, ""));
        let absent = merge_state_from(serde_json::from_str(r#"{"iid": 6}"#).unwrap());
        assert_eq!((absent.locked, absent.state.as_str()), (false, ""));
    }

    #[test]
    fn mr_merge_state_wire_keys_are_camel_case() {
        let s = merge_state_from(
            serde_json::from_str(
                r#"{"state": "locked", "head_pipeline": {"status": "running", "web_url": "u"}}"#,
            )
            .unwrap(),
        );
        let wire = serde_json::to_value(&s).unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "autoMergeEnabled",
                "detailedMergeStatus",
                "locked",
                "pipelineStatus",
                "pipelineUrl",
                "state",
            ]
        );
        assert_eq!(wire["locked"], serde_json::json!(true));
        assert_eq!(wire["state"], serde_json::json!("MERGING"));
    }

    /// `has_conflicts` OUTRANKS `detailed_merge_status`: the detailed status
    /// reports the first blocking reason (CI, approvals), so a conflicting MR can
    /// present as `ci_still_running` — which is exactly how a conflicting PR came
    /// to look clean.
    #[test]
    fn maps_gitlab_mergeability_conflicts_over_detailed_status() {
        let m = map_gl_mergeability("opened", Some(true), "ci_still_running", None);
        assert_eq!(m.state, "conflicting");
        assert_eq!(m.detail.as_deref(), Some("ci_still_running"));

        let m = map_gl_mergeability("opened", Some(false), "mergeable", None);
        assert_eq!(m.state, "mergeable");

        // GitLab NULLS has_conflicts while recomputing — the detailed status is
        // then the only carrier of the conflict, and must still be believed.
        assert_eq!(
            map_gl_mergeability("opened", None, "conflict", None).state,
            "conflicting"
        );
        assert_eq!(
            map_gl_mergeability("opened", Some(false), "conflict", None).state,
            "conflicting"
        );

        // Blocked-but-not-conflicting is still mergeable as far as CONFLICTS go —
        // this signal answers "would it merge cleanly", not "may it merge".
        assert_eq!(
            map_gl_mergeability("opened", Some(false), "not_approved", None).state,
            "mergeable"
        );

        // The still-computing set, empty string included (GitLab hasn't answered).
        // `broken_status` joins it deliberately: GitLab documents it as "cannot
        // merge the source into the target, potential conflict", so it must not
        // lean mergeable.
        for s in ["checking", "unchecked", "preparing", "broken_status", ""] {
            assert_eq!(
                map_gl_mergeability("opened", None, s, None).state,
                "checking",
                "detailed_merge_status={s:?}"
            );
        }

        // Not open (either spelling) ⇒ no live mergeability, and NO detail: a
        // leftover status would describe a computation that no longer applies.
        let m = map_gl_mergeability("merged", Some(true), "mergeable", None);
        assert_eq!(m.state, "unavailable");
        assert!(m.detail.is_none(), "got: {:?}", m.detail);
        let m = map_gl_mergeability("opened", Some(true), "not_open", Some("Merge conflict"));
        assert_eq!(m.state, "unavailable");
        assert!(m.detail.is_none(), "got: {:?}", m.detail);

        // merge_error wins the detail slot; an empty one falls back to the status.
        assert_eq!(
            map_gl_mergeability(
                "opened",
                Some(true),
                "broken_status",
                Some("Merge conflict")
            )
            .detail
            .as_deref(),
            Some("Merge conflict")
        );
        assert_eq!(
            map_gl_mergeability("opened", Some(true), "broken_status", Some(""))
                .detail
                .as_deref(),
            Some("broken_status")
        );
        assert_eq!(map_gl_mergeability("opened", None, "", None).detail, None);
    }

    /// GitLab sends `null` for these scalars while a status is being computed; a
    /// present `null` must not fail the whole parse (the negative control).
    #[test]
    fn mr_mergeability_tolerates_nulls() {
        let json = r#"{
            "iid": 6,
            "state": "opened",
            "has_conflicts": null,
            "detailed_merge_status": null,
            "merge_error": null
        }"#;
        let mr: GlabMrMergeability = serde_json::from_str(json).unwrap();
        assert_eq!(mr.iid, 6);
        assert_eq!(mr.has_conflicts, None);
        assert_eq!(mr.detailed_merge_status, "");
        assert_eq!(mr.merge_error, None);
        let m = map_gl_mergeability(
            &mr.state,
            mr.has_conflicts,
            &mr.detailed_merge_status,
            mr.merge_error.as_deref(),
        );
        assert_eq!(m.state, "checking");
        assert_eq!(m.detail, None);
    }

    #[test]
    fn mr_changes_head_pipeline_selects_only_a_known_different_project() {
        let base = r#""iid": 6, "web_url": "u", "title": "t", "target_branch": "main",
            "source_branch": "feat", "state": "opened", "source_project_id": 2"#;
        for (fields, expected) in [
            (
                r#""head_pipeline":{"id":42,"project_id":2},"target_project_id":1"#,
                Some(2),
            ),
            (
                r#""head_pipeline":{"id":42,"project_id":1},"target_project_id":1"#,
                None,
            ),
            (
                r#""head_pipeline":{"id":42,"project_id":null},"target_project_id":1"#,
                None,
            ),
            (r#""head_pipeline":{"id":42,"project_id":2}"#, None),
        ] {
            let mr: GlabMrChanges =
                serde_json::from_str(&format!("{{ {base}, {fields} }}")).unwrap();
            assert_eq!(
                mr.head_pipeline
                    .unwrap()
                    .cross_project_id(mr.target_project_id),
                expected,
                "{fields}"
            );
        }
    }

    #[test]
    fn mr_changes_overflow_true_false_null_and_missing() {
        let base = r#""iid":6,"web_url":"u","title":"t","target_branch":"main",
            "source_branch":"feat","state":"opened","changes":[]"#;
        for (field, expected) in [
            (r#", "overflow":true"#, true),
            (r#", "overflow":false"#, false),
            (r#", "overflow":null"#, false),
            ("", false),
        ] {
            let mr: GlabMrChanges = serde_json::from_str(&format!("{{{base}{field}}}")).unwrap();
            assert_eq!(mr.overflow, expected, "{field}");
        }

        // The async constructor has no pure fold seam; both flags must stay wired
        // directly to overflow to preserve PrDetails' truncated-implies-unknown contract.
        let constructor = include_str!("gitlab.rs")
            .split_once("pub async fn view_pr(")
            .unwrap()
            .1
            .split_once("\n}")
            .unwrap()
            .0;
        assert!(constructor.contains("files_unknown: mr.overflow,"));
        assert!(constructor.contains("files_truncated: mr.overflow,"));
    }

    #[test]
    fn mr_changes_discussion_locked_true_false_null_and_missing() {
        let base = r#""iid":6,"web_url":"u","title":"t","target_branch":"main",
            "source_branch":"feat","state":"opened","changes":[]"#;
        for (field, expected) in [
            (r#", "discussion_locked":true"#, true),
            (r#", "discussion_locked":false"#, false),
            (r#", "discussion_locked":null"#, false),
            ("", false),
        ] {
            let mr: GlabMrChanges = serde_json::from_str(&format!("{{{base}{field}}}")).unwrap();
            assert_eq!(mr.discussion_locked, expected, "{field}");
        }

        // The async constructor has no pure seam: the lock maps straight to `locked`,
        // and the createNote read runs only inside the locked arm.
        let constructor = include_str!("gitlab.rs")
            .split_once("pub async fn view_pr(")
            .unwrap()
            .1
            .split_once("\n}")
            .unwrap()
            .0;
        assert!(constructor.contains("locked: mr.discussion_locked,"));
        assert!(constructor.contains("viewer_can_react: viewer_can_comment,"));
        let locked_arm = constructor
            .split_once("let viewer_can_comment = if mr.discussion_locked {")
            .expect("the createNote read is gated on the lock")
            .1
            .split_once("} else {")
            .unwrap()
            .0;
        assert!(locked_arm.contains("mr_viewer_can_note("));
        assert_eq!(constructor.matches("mr_viewer_can_note(").count(), 1);
    }

    #[test]
    fn mr_create_note_envelope_true_false_null_and_missing() {
        use super::mr_create_note_from;
        let envelope = |perm: &str| {
            format!(
                r#"{{"data":{{"project":{{"mergeRequest":{{"userPermissions":{{{perm}}}}}}}}}}}"#
            )
        };
        assert_eq!(
            mr_create_note_from(&envelope(r#""createNote":true"#)),
            Some(true)
        );
        assert_eq!(
            mr_create_note_from(&envelope(r#""createNote":false"#)),
            Some(false)
        );
        assert_eq!(mr_create_note_from(&envelope(r#""createNote":null"#)), None);
        assert_eq!(mr_create_note_from(&envelope("")), None);
        assert_eq!(mr_create_note_from(r#"{"data":{"project":null}}"#), None);
        assert_eq!(
            mr_create_note_from(r#"{"data":{"project":{"mergeRequest":null}}}"#),
            None
        );
        assert_eq!(mr_create_note_from("not json"), None);
    }

    /// The view refuses what the diff proof tolerates: a null or omitted
    /// `target_branch` names no destination for the merge.
    #[test]
    fn the_mr_view_refuses_a_payload_naming_no_target_branch() {
        let core = r#""iid":6,"web_url":"u","title":"t","source_branch":"feat","state":"opened","changes":[]"#;
        for branch in [r#","target_branch":null"#, "", r#","target_branch":"""#] {
            let Err(err) = mr_view_changes(&format!("{{{core}{branch}}}")) else {
                panic!("{branch}: the view parsed");
            };
            let err = err.to_string();
            assert!(err.contains("named no target branch"), "{branch}: {err}");
        }
        let mr = mr_view_changes(&format!(r#"{{{core},"target_branch":"main"}}"#)).unwrap();
        assert_eq!(mr.target_branch, "main");
    }

    /// A null, omitted or non-string `target_branch` reads as unreadable, so the
    /// payload still parses and a contradicting head answers moved.
    #[test]
    fn an_unreadable_target_branch_keeps_the_head_contradiction() {
        let (head, other, base) = ("1".repeat(40), "2".repeat(40), "a".repeat(40));
        let refs =
            format!(r#""diff_refs":{{"base_sha":"{base}","start_sha":null,"head_sha":"{other}"}}"#);
        let core = r#""iid":6,"web_url":"u","title":"t","source_branch":"feat","state":"opened","#;
        for branch in [r#""target_branch":null,"#, "", r#""target_branch":7,"#] {
            let body = format!("{{{core}{branch}{refs}}}");
            let mr: GlabMrChanges = serde_json::from_str(&body).unwrap();
            assert_eq!(mr.target_branch, "");
            let proof = |want: &str| {
                changes_payload_at(&body, want, "main", Some(&base))
                    .unwrap()
                    .1
            };
            assert_eq!(proof(&head), HeadProof::Moved, "{branch}");
            // The head agrees, but the branch can't be read: nothing proves it.
            assert_eq!(proof(&other), HeadProof::Unproven, "{branch}");
        }
    }

    /// The `/changes` payload the MR view already fetches carries the conflict and
    /// project-id fields, so the detail view costs no extra HTTP.
    #[test]
    fn mr_changes_carries_mergeability_and_fork_ids() {
        let json = r#"{
            "iid": 6, "web_url": "u", "title": "t", "target_branch": "main",
            "source_branch": "feat", "state": "opened",
            "has_conflicts": true, "detailed_merge_status": "broken_status",
            "source_project_id": 2, "target_project_id": 1
        }"#;
        let mr: GlabMrChanges = serde_json::from_str(json).unwrap();
        assert_eq!(mr.has_conflicts, Some(true));
        assert_eq!(
            map_gl_mergeability(
                &mr.state,
                mr.has_conflicts,
                &mr.detailed_merge_status,
                mr.merge_error.as_deref()
            )
            .state,
            "conflicting"
        );
        assert_ne!(mr.source_project_id, mr.target_project_id);

        // Same project ⇒ not a fork; a missing id must NOT read as a fork.
        let same: GlabMrChanges = serde_json::from_str(
            r#"{"iid":6,"web_url":"u","title":"t","target_branch":"main",
                "source_branch":"feat","state":"opened",
                "source_project_id":1,"target_project_id":1}"#,
        )
        .unwrap();
        assert_eq!(same.source_project_id, same.target_project_id);
        let absent: GlabMrChanges = serde_json::from_str(
            r#"{"iid":6,"web_url":"u","title":"t","target_branch":"main",
                "source_branch":"feat","state":"opened"}"#,
        )
        .unwrap();
        assert_eq!(absent.source_project_id, None);
        assert_eq!(absent.target_project_id, None);

        // The fork verdict: a null source beside a target is a deleted fork.
        let cross =
            |m: &GlabMrChanges| mr_cross_repository(m.source_project_id, m.target_project_id);
        assert!(cross(&mr));
        assert!(!cross(&same));
        assert!(!cross(&absent));
        let gone: GlabMrChanges = serde_json::from_str(
            r#"{"iid":6,"web_url":"u","title":"t","target_branch":"main",
                "source_branch":"feat","state":"opened",
                "source_project_id":null,"target_project_id":1}"#,
        )
        .unwrap();
        assert!(cross(&gone));
        assert!(!mr_cross_repository(Some(2), None));
    }

    #[test]
    fn service_error_message_detects_cancel_error_body_only() {
        // The exact live exit-0 body when nothing is armed to cancel.
        let err =
            r#"{"message":"Can't cancel the automatic merge","status":"error","http_status":406}"#;
        assert_eq!(
            service_error_message(err).as_deref(),
            Some("Can't cancel the automatic merge")
        );
        // A plain success-ish body and empty input are NOT errors.
        assert_eq!(service_error_message(r#"{"iid": 6}"#), None);
        assert_eq!(service_error_message(""), None);
    }

    /// The merge PUT gets the same envelope treatment as the cancel: a refusal can
    /// ride a zero exit, and the success body is the MR object, which carries no
    /// marker and must stay success. The message/status pair is the one GitLab
    /// documents for a failed merge (`422 Branch cannot be merged`).
    #[test]
    fn a_merge_put_that_exits_zero_still_reports_an_error_envelope() {
        assert_eq!(
            service_error_message(
                r#"{"message":"Branch cannot be merged","status":"error","http_status":422}"#
            )
            .as_deref(),
            Some("Branch cannot be merged")
        );
        assert_eq!(
            service_error_message(
                r#"{"iid":7,"state":"merged","detailed_merge_status":"mergeable","merge_commit_sha":"abc"}"#
            ),
            None
        );
    }

    /// glab's two stderr forms for an API failure, pinned as fixtures: with a server
    /// `message` it writes `glab: <message> (HTTP <code>)`, without one a bare
    /// `glab: HTTP <code>` (`internal/commands/api/api.go`).
    #[test]
    fn reads_the_status_glab_reports_for_a_failed_call() {
        assert_eq!(
            glab_http_status("glab: 405 Method Not Allowed (HTTP 405)\n"),
            Some(405)
        );
        assert_eq!(glab_http_status("glab: HTTP 409\n"), Some(409));
        // The trailing occurrence is glab's; a code inside the server message is not.
        assert_eq!(
            glab_http_status("glab: 404 Project Not Found (HTTP 403)\n"),
            Some(403)
        );
        assert_eq!(glab_http_status("could not resolve host\n"), None);
        assert_eq!(glab_http_status(""), None);
    }

    /// Only the two statuses GitLab documents for the merge endpoint are reworded —
    /// 405 for an MR that can't be merged, 409 for a `sha` that no longer matches the
    /// source head. Everything else falls open to glab's own text.
    #[test]
    fn classifies_the_documented_merge_refusals() {
        assert_eq!(
            classify_gl_merge_refusal("glab: 405 Method Not Allowed (HTTP 405)\n", false)
                .as_deref(),
            Some(
                "GitLab is blocking this merge — the merge request isn't in a mergeable state yet."
            )
        );
        assert_eq!(
            classify_gl_merge_refusal(
                "glab: SHA does not match HEAD of source branch (HTTP 409)\n",
                false
            )
            .as_deref(),
            Some("This merge request got new commits after it was loaded, so nothing was merged. Check them and merge again.")
        );
        // A 405 on the arming path means no auto-merge strategy was available AND the
        // head pipeline isn't passing; which strategies exist is version- and
        // edition-dependent, so that arm keeps glab's own wording.
        assert_eq!(
            classify_gl_merge_refusal("glab: 405 Method Not Allowed (HTTP 405)\n", true),
            None
        );
        // The stale-sha guard means the same thing whichever wrapper armed it.
        assert!(classify_gl_merge_refusal("glab: HTTP 409\n", true).is_some());
    }

    /// Fail-open control: an unrecognized failure classifies to nothing, so the caller
    /// surfaces glab's raw stderr rather than an invented reason.
    #[test]
    fn leaves_an_unrecognized_merge_failure_alone() {
        for raw in [
            "",
            "glab: 401 Unauthorized (HTTP 401)\n",
            "glab: HTTP 500\n",
            "could not resolve host gitlab.example.com\n",
        ] {
            assert_eq!(classify_gl_merge_refusal(raw, false), None, "raw: {raw:?}");
        }
    }

    fn no_messages() -> crate::forge::MergeMessages {
        crate::forge::MergeMessages::default()
    }

    fn gl_msg(title: &str, body: &str) -> crate::forge::MergeMessage {
        crate::forge::MergeMessage {
            title: title.into(),
            body: body.into(),
        }
    }

    fn owned(fields: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
        fields.iter().map(|(k, v)| (*k, v.to_string())).collect()
    }

    /// A plain merge sends neither auto-merge field, and `sha` rides along only when
    /// non-empty — the stale-view guard is opt-in, an empty `sha` would be rejected.
    #[test]
    fn merge_mr_fields_send_no_auto_merge_params_unless_arming() {
        let plain = merge_mr_fields(true, false, None, false, &no_messages());
        assert_eq!(
            plain,
            owned(&[("squash", "true"), ("should_remove_source_branch", "false")])
        );
        assert!(!plain.iter().any(|(k, _)| k.contains("message")));

        let empty_sha = merge_mr_fields(true, false, Some(""), false, &no_messages());
        assert_eq!(empty_sha, plain);

        let guarded = merge_mr_fields(false, true, Some("abc123"), false, &no_messages());
        assert_eq!(
            guarded,
            owned(&[
                ("squash", "false"),
                ("should_remove_source_branch", "true"),
                ("sha", "abc123"),
            ])
        );
    }

    /// Arming sends BOTH `merge_when_pipeline_succeeds` (deprecated as a request param
    /// in 17.11) and `auto_merge`, so pre-17.11 instances still arm and 17.11+ ones OR
    /// the pair into a single arm. `auto_merge` alone would merge a pre-17.11 MR
    /// outright. Everything else must be byte-identical to the plain merge.
    #[test]
    fn merge_mr_fields_arm_with_both_auto_merge_params() {
        let plain = merge_mr_fields(false, true, Some("abc123"), false, &no_messages());
        let arming = merge_mr_fields(false, true, Some("abc123"), true, &no_messages());
        assert_eq!(arming[..plain.len()], plain[..]);
        assert_eq!(
            arming[plain.len()..],
            owned(&[
                ("merge_when_pipeline_succeeds", "true"),
                ("auto_merge", "true")
            ])[..]
        );
    }

    #[test]
    fn merge_mr_fields_carry_each_message_as_one_string() {
        let messages = crate::forge::MergeMessages {
            squash: Some(gl_msg("S", "sb")),
            merge: Some(gl_msg("M", "")),
        };
        let fields = merge_mr_fields(true, false, None, false, &messages);
        assert_eq!(
            fields[fields.len() - 2..],
            owned(&[
                ("squash_commit_message", "S\n\nsb"),
                ("merge_commit_message", "M")
            ])[..]
        );
        let json: serde_json::Value = serde_json::from_str(&glab_fields_json(&fields)).unwrap();
        assert_eq!(json["squash_commit_message"], "S\n\nsb");

        for (squash, merge, key, text) in [
            (
                Some(gl_msg("S", "sb")),
                None,
                "squash_commit_message",
                "S\n\nsb",
            ),
            (
                None,
                Some(gl_msg("M", "mb")),
                "merge_commit_message",
                "M\n\nmb",
            ),
        ] {
            let one = crate::forge::MergeMessages { squash, merge };
            let fields = merge_mr_fields(false, false, None, false, &one);
            assert_eq!(fields.last(), Some(&(key, text.to_string())), "{key}");
            let messages = fields
                .iter()
                .filter(|(k, _)| k.ends_with("_commit_message"));
            assert_eq!(messages.count(), 1, "{key}");
        }

        let arming = merge_mr_fields(true, false, None, true, &messages);
        for key in [
            "merge_when_pipeline_succeeds",
            "auto_merge",
            "squash_commit_message",
            "merge_commit_message",
        ] {
            assert!(arming.iter().any(|(k, _)| *k == key), "{key}");
        }
    }

    #[test]
    fn merge_shape_from_reads_null_and_absent_settings_as_empty() {
        let shape = merge_shape_from(r#"{"merge_method":"merge","squash_option":null}"#).unwrap();
        assert_eq!(shape.squash_option, "");
        assert_eq!(
            merge_shape_from(r#"{"merge_method":"ff"}"#)
                .unwrap()
                .squash_option,
            ""
        );
        let shape = merge_shape_from(r#"{"squash_option":"always"}"#).unwrap();
        assert_eq!(shape.merge_method, "");
        match gl_merge_commits(&shape, true) {
            Err(AppError::Glab(t)) => assert_eq!(
                t,
                "GitLab didn't report this project's merge method, so this app can't tell which commits the merge writes."
            ),
            other => panic!("{other:?}"),
        }
        assert!(merge_shape_from("not json").is_err());
    }

    #[test]
    fn effective_squash_lets_never_and_always_override_the_strategy() {
        for requested in [true, false] {
            assert!(!effective_squash("never", requested).unwrap());
            assert!(effective_squash("always", requested).unwrap());
            for option in ["default_on", "default_off", ""] {
                assert_eq!(effective_squash(option, requested).unwrap(), requested);
            }
        }
        assert!(matches!(
            effective_squash("sometimes", true),
            Err(AppError::Glab(_))
        ));
    }

    #[test]
    fn gl_policy_squash_sends_what_a_forced_policy_requires() {
        for requested in [false, true] {
            assert!(gl_policy_squash("always", requested), "always {requested}");
            assert!(!gl_policy_squash("never", requested), "never {requested}");
            for option in ["default_on", "default_off", "", "sometimes"] {
                assert_eq!(
                    gl_policy_squash(option, requested),
                    requested,
                    "{option} {requested}"
                );
            }
        }
    }

    #[test]
    fn gl_merge_commits_follow_the_project_settings() {
        use crate::forge::MergeCommitKind::{Merge, Squash};
        for method in ["merge", "rebase_merge", "ff"] {
            for option in ["never", "always", "default_on", "default_off", ""] {
                for requested in [true, false] {
                    let shape = GlMergeShape {
                        merge_method: method.into(),
                        squash_option: option.into(),
                    };
                    let squash = match option {
                        "never" => false,
                        "always" => true,
                        _ => requested,
                    };
                    let expected = match (method, squash) {
                        ("ff", true) => vec![Squash],
                        ("ff", false) => vec![],
                        (_, true) => vec![Squash, Merge],
                        (_, false) => vec![Merge],
                    };
                    assert_eq!(
                        gl_merge_commits(&shape, requested).unwrap(),
                        expected,
                        "{method} {option} {requested}"
                    );
                }
            }
        }
        // The settings outrank the strategy.
        let shape = |m: &str, o: &str| GlMergeShape {
            merge_method: m.into(),
            squash_option: o.into(),
        };
        assert_eq!(
            gl_merge_commits(&shape("merge", "never"), true).unwrap(),
            [Merge]
        );
        assert_eq!(
            gl_merge_commits(&shape("merge", "always"), false).unwrap(),
            [Squash, Merge]
        );
        match gl_merge_commits(&shape("fast_forward_only", ""), true) {
            Err(AppError::Glab(t)) => assert_eq!(
                t,
                "GitLab reported a merge method this app doesn't know (\"fast_forward_only\"), so it can't tell which commits the merge writes."
            ),
            other => panic!("{other:?}"),
        }
        match gl_merge_commits(&shape("", ""), true) {
            Err(AppError::Glab(t)) => {
                assert_eq!(
                    t,
                    "GitLab didn't report this project's merge method, so this app can't tell which commits the merge writes."
                );
                assert!(!t.contains('"'));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn gl_message_slots_ok_refuses_a_message_for_an_unwritten_commit() {
        use crate::forge::MergeCommitKind::{Merge, Squash};
        let squash = crate::forge::MergeMessages {
            squash: Some(gl_msg("s", "")),
            merge: None,
        };
        let merge = crate::forge::MergeMessages {
            squash: None,
            merge: Some(gl_msg("m", "")),
        };
        let both = crate::forge::MergeMessages {
            squash: Some(gl_msg("s", "")),
            merge: Some(gl_msg("m", "")),
        };
        let refusal = |r: AppResult<()>| match r {
            Err(AppError::InvalidArgument(t)) => t,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            refusal(gl_message_slots_ok(&[Merge], "never", &squash)),
            "This GitLab project never squashes merge requests, so there is no squash commit to take a message."
        );
        assert_eq!(
            refusal(gl_message_slots_ok(&[Merge], "default_off", &squash)),
            crate::forge::MERGE_SLOT_UNUSED
        );
        assert_eq!(
            refusal(gl_message_slots_ok(&[], "default_off", &squash)),
            crate::forge::MERGE_SLOT_UNUSED
        );
        let ff = "This GitLab project fast-forwards its merges, so there is no merge commit to take a message.";
        assert_eq!(refusal(gl_message_slots_ok(&[Squash], "", &merge)), ff);
        assert_eq!(refusal(gl_message_slots_ok(&[], "", &merge)), ff);
        assert!(gl_message_slots_ok(&[Squash, Merge], "", &both).is_ok());
        assert!(gl_message_slots_ok(&[Squash, Merge], "", &merge).is_ok());
        assert!(gl_message_slots_ok(&[Squash, Merge], "always", &squash).is_ok());
        assert!(gl_message_slots_ok(&[], "", &no_messages()).is_ok());
    }

    #[test]
    fn merge_shape_unknown_wraps_every_error_under_one_lead() {
        let lead = "Couldn't check which commits this merge writes, so nothing was merged. ";
        let unknown = mr_message_commits("weird", true).unwrap_err();
        let unknown_text = unknown.to_string();
        for e in [
            AppError::Timeout(30),
            AppError::GlabNotFound,
            AppError::Glab("x".into()),
            unknown,
        ] {
            let detail = e.to_string();
            match merge_shape_unknown(e) {
                AppError::Glab(t) => {
                    assert!(t.starts_with(lead), "{t}");
                    assert!(t.ends_with(&detail), "{t}");
                }
                other => panic!("{other:?}"),
            }
        }
        assert!(unknown_text.contains("weird"));
        match merge_shape_unknown(AppError::InvalidArgument("m".into())) {
            AppError::Glab(t) => assert_eq!(t, format!("{lead}m")),
            other => panic!("{other:?}"),
        }
    }

    /// A successful glab run that printed `stdout`, as `run_glab` returns it.
    fn glab_read(stdout: &[u8]) -> AppResult<GlabOutput> {
        Ok(GlabOutput {
            stdout: stdout.to_vec(),
            stderr: String::new(),
            code: 0,
        })
    }

    #[test]
    fn gl_merge_guard_outcome_refuses_all_but_an_open_or_unknown_merge_request() {
        let outcome = |body: &str| gl_merge_guard_outcome(glab_read(body.as_bytes()));
        let refused = |body: &str| match outcome(body) {
            Err(AppError::Glab(t)) => t,
            other => panic!("{body}: {other:?}"),
        };
        assert!(
            outcome(r#"{"iid":1,"state":"opened","detailed_merge_status":"mergeable"}"#).is_ok()
        );
        assert_eq!(
            refused(r#"{"iid":1,"state":"closed","detailed_merge_status":"not_open"}"#),
            GL_CLOSED_REFUSAL
        );
        assert_eq!(
            refused(r#"{"iid":1,"state":"merged","detailed_merge_status":"not_open"}"#),
            GL_MERGED_REFUSAL
        );
        assert_eq!(refused(r#"{"iid":1,"state":"locked"}"#), GL_LOCKED_REFUSAL);
        for body in [
            r#"{"state":"reopened"}"#,
            r#"{"state":null}"#,
            "{}",
            r#"{"state":5}"#,
            r#"{"state":"Closed"}"#,
        ] {
            assert!(outcome(body).is_ok(), "{body}");
        }
        for body in ["[]", "\"x\"", "null", "not json", ""] {
            let text = refused(body);
            assert_eq!(text.lines().next(), Some(GL_UNCONFIRMED_LEAD), "{body}");
            assert!(text.lines().nth(1).is_some_and(|l| !l.is_empty()), "{body}");
        }
    }

    /// An invalid UTF-8 byte anywhere in the body, the state value included, is a failed
    /// read, never an unknown state that proceeds.
    #[test]
    fn gl_merge_guard_outcome_refuses_a_body_that_is_not_utf8() {
        for body in [
            &b"{\"state\":\"clos\xFFed\"}"[..],
            b"{\"state\":\"opened\",\"title\":\"\xC3\"}",
        ] {
            match gl_merge_guard_outcome(glab_read(body)) {
                Err(AppError::Glab(t)) => {
                    assert_eq!(t.lines().next(), Some(GL_UNCONFIRMED_LEAD), "{body:?}")
                }
                other => panic!("{body:?}: {other:?}"),
            }
        }
    }

    #[test]
    fn gl_merge_guard_outcome_splits_unreachable_from_unconfirmed() {
        let refused = |e: AppError| match gl_merge_guard_outcome(Err(e)) {
            Err(AppError::Glab(t)) => t,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            refused(AppError::Timeout(30)),
            format!("{GL_UNREACHABLE_LEAD}\nGitLab CLI timed out after 30s.")
        );
        let offline = r#"Get "https://gitlab.com/api/v4/projects/1/merge_requests/1": dial tcp 140.82.112.6:443: i/o timeout"#;
        assert_eq!(
            refused(AppError::Glab(offline.into())),
            format!("{GL_UNREACHABLE_LEAD}\n{offline}")
        );
        // A throttle that also names a network failure is not a transport failure.
        let limited = "glab: 429 Too Many Requests: connection refused";
        assert_eq!(
            refused(AppError::Glab(limited.into())),
            format!("{GL_UNCONFIRMED_LEAD}\n{limited}")
        );
        let missing = "glab: 404 Not Found (HTTP 404)";
        assert_eq!(
            refused(AppError::Glab(missing.into())),
            format!("{GL_UNCONFIRMED_LEAD}\n{missing}")
        );
        assert_eq!(
            refused(AppError::Command("spawn failed".into())),
            format!("{GL_UNCONFIRMED_LEAD}\nspawn failed")
        );
        assert!(matches!(
            gl_merge_guard_outcome(Err(AppError::GlabNotFound)),
            Err(AppError::GlabNotFound)
        ));
    }

    /// Pins the refusal copy; the help guide's merge paragraph paraphrases it.
    #[test]
    fn gl_merge_refusal_consts_keep_their_text() {
        assert_eq!(GL_CLOSED_REFUSAL, "This merge request was closed on GitLab, so nothing was merged. Reopen it if you still want to merge it.");
        assert_eq!(
            GL_MERGED_REFUSAL,
            "This merge request was already merged on GitLab, so there was nothing left to merge."
        );
        assert_eq!(GL_LOCKED_REFUSAL, "This merge request is already being merged on GitLab, so this merge wasn't sent. Check it again in a moment to see the result.");
        assert_eq!(GL_UNREACHABLE_LEAD, "Couldn't reach GitLab to confirm this merge request is still open, so nothing was merged. Try again.");
        assert_eq!(GL_UNCONFIRMED_LEAD, "Couldn't confirm this merge request is still open on GitLab, so nothing was merged. Try again.");
    }

    const MR_GUARD: &str = "gl_merge_guard_outcome(mr_guard_read(repo_path, &enc, number).await)?;";
    const MR_ATTR_PUT: &str = "\"PUT\", &mr_endpoint";
    const MR_MERGE_PUT: &str = "json_body_args(\"PUT\", &endpoint)";

    /// Over a flattened merge body: the state guard runs, propagating its refusal, after
    /// the project-shape read and before the attributes PUT and the merge PUT.
    fn merge_body_guards_state_first(body: &str) -> bool {
        let at = |needle: &str| body.find(needle);
        let (Some(guard), Some(shape), Some(attr), Some(merge)) = (
            at(MR_GUARD),
            at("project_merge_shape("),
            at(MR_ATTR_PUT),
            at(MR_MERGE_PUT),
        ) else {
            return false;
        };
        body.matches(MR_GUARD).count() == 1
            && !body.contains(&format!("let _ = {}", MR_GUARD.trim_end_matches("?;")))
            && shape < guard
            && guard < attr
            && guard < merge
    }

    #[test]
    fn merge_mr_inner_reads_state_before_any_write() {
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let body = flat(&crate::github::repo_meta::tests::wiring_body(
            include_str!("gitlab.rs"),
            "merge_mr_inner",
        ));
        assert!(merge_body_guards_state_first(&body), "{body}");
        let removed = body.replacen(&format!("{MR_GUARD} "), "", 1);
        let moved_after = |anchor: &str| {
            let from = removed.find(anchor).unwrap();
            let at = from + removed[from..].find(';').unwrap() + 1;
            format!("{} {MR_GUARD}{}", &removed[..at], &removed[at..])
        };
        let shape_read = "let read = project_merge_shape(";
        let mutants = [
            ("removed", removed.clone()),
            (
                "before the shape read",
                removed.replacen(shape_read, &format!("{MR_GUARD} {shape_read}"), 1),
            ),
            ("after the attributes run", moved_after(MR_ATTR_PUT)),
            (
                "fail-open .ok()",
                body.replacen(MR_GUARD, &MR_GUARD.replace(")?;", ").ok();"), 1),
            ),
            (
                "fail-open let _",
                body.replacen(
                    MR_GUARD,
                    &format!("let _ = {};", MR_GUARD.trim_end_matches("?;")),
                    1,
                ),
            ),
        ];
        for (what, mutant) in mutants {
            assert_ne!(mutant, body, "{what}");
            assert!(!merge_body_guards_state_first(&mutant), "{what}: {mutant}");
        }
    }

    /// The merge body: the project read and the slot check run before the first write,
    /// the run takes a stdin JSON body, and the message text is only ever a field value.
    fn merge_body_checks_first(body: &str) -> bool {
        let Some(first_run) = body.find("run_glab(") else {
            return false;
        };
        body.contains("json_body_args(\"PUT\", &endpoint)")
            && body.contains("Some(&glab_fields_json(&fields))")
            && !body.contains("merge_commit_message")
            && !body.contains("squash_commit_message")
            && [
                "project_merge_shape(",
                "merge_shape_unknown",
                "gl_message_slots_ok(",
            ]
            .iter()
            .all(|c| body.find(c).is_some_and(|at| at < first_run))
    }

    #[test]
    fn merge_mr_inner_checks_messages_before_writing_and_sends_a_stdin_body() {
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("gitlab.rs"),
            "merge_mr_inner",
        );
        assert!(merge_body_checks_first(&body), "{body}");
        assert!(!merge_body_checks_first(&body.replacen(
            "json_body_args(\"PUT\", &endpoint)",
            "&[\"api\", \"--method\", \"PUT\", &endpoint]",
            1
        )));
        let call = "gl_message_slots_ok(&kinds, &shape.squash_option, messages)?;";
        assert!(body.contains(call), "{body}");
        let moved = body.replacen(call, "", 1);
        let at = moved.find("run_glab(").unwrap() + "run_glab(".len();
        let moved = format!("{}{call} {}", &moved[..at], &moved[at..]);
        assert!(moved.contains("run_glab("), "{moved}");
        assert!(!merge_body_checks_first(&moved));

        assert!(merge_body_wires_messages(&body), "{body}");
        for (from, to) in [
            (" || messages.merge", " && messages.merge"),
            (
                "gl_merge_commits(&shape, squash)",
                "gl_merge_commits(&shape, true)",
            ),
            (".map_err(merge_shape_unknown)", ""),
            (
                "when_pipeline_succeeds, messages)",
                "when_pipeline_succeeds, &crate::forge::MergeMessages::default())",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{from}");
            assert!(!merge_body_wires_messages(&mutant), "{from}");
        }
    }

    /// The message check reads both slots and the strategy's squash flag, wraps both
    /// reads under one lead, and the PUT's fields carry the caller's messages.
    fn merge_body_wires_messages(body: &str) -> bool {
        body.contains("if messages.squash.is_some() || messages.merge.is_some() {")
            && body.contains("gl_merge_commits(&shape, squash).map_err(merge_shape_unknown)?")
            && body.matches("map_err(merge_shape_unknown)").count() == 2
            && body.contains(
                "merge_mr_fields(squash, delete_branch, sha, when_pipeline_succeeds, messages)",
            )
    }

    const MERGE_SETTINGS_READ: &str = "let read = project_merge_shape(repo_path, &enc).await;";
    const MERGE_SENT_SQUASH: &str =
        "let squash = shape.map_or(squash, |s| gl_policy_squash(&s.squash_option, squash));";

    /// Over a whitespace-flattened merge body: the settings read precedes the first write,
    /// and `squash` is rebound to the policy's value once, ahead of the attribute PUT's
    /// argument and the merge PUT's fields.
    fn merge_body_sends_the_policy_squash(body: &str) -> bool {
        let at = |needle: &str| body.find(needle);
        let (Some(read), Some(sent), Some(put), Some(attr), Some(fields)) = (
            at(MERGE_SETTINGS_READ),
            at(MERGE_SENT_SQUASH),
            at("run_glab("),
            at("let attr_squash_arg = format!(\"squash={squash}\");"),
            at("merge_mr_fields(squash, delete_branch,"),
        ) else {
            return false;
        };
        body.matches("let squash =").count() == 2
            && read < sent
            && sent < attr
            && attr < put
            && sent < fields
    }

    /// Only a merge carrying a message refuses on a failed settings read; one without
    /// keeps the strategy's flag.
    fn merge_body_falls_back_without_a_message(body: &str) -> bool {
        body.contains("let shape = read.map_err(merge_shape_unknown)?;")
            && body.contains("Some(shape) } else { read.ok() };")
    }

    #[test]
    fn merge_mr_inner_sends_the_policy_squash_and_falls_back_without_a_message() {
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let body = flat(&crate::github::repo_meta::tests::wiring_body(
            include_str!("gitlab.rs"),
            "merge_mr_inner",
        ));
        assert!(merge_body_sends_the_policy_squash(&body), "{body}");
        assert!(merge_body_falls_back_without_a_message(&body), "{body}");

        // Moves `line` to just after the first `anchor`.
        let moved_after = |line: &str, anchor: &str| {
            let without = body.replacen(&format!("{line} "), "", 1);
            let at = without.find(anchor).unwrap() + anchor.len();
            format!("{} {line}{}", &without[..at], &without[at..])
        };
        let attr_arg = "let attr_squash_arg = format!(\"squash={squash}\");";
        let attr_put_done = "GLAB_NETWORK_TIMEOUT, ) .await?;";
        let mutants = [
            (
                "the attribute PUT sends the request",
                body.replacen(
                    attr_arg,
                    "let attr_squash_arg = format!(\"squash={}\", gl_requested_squash(strategy)?);",
                    1,
                ),
            ),
            (
                "the policy value bound after the attribute argument",
                moved_after(MERGE_SENT_SQUASH, attr_arg),
            ),
            (
                "the merge fields take the request",
                body.replacen(
                    "merge_mr_fields(squash, delete_branch,",
                    "merge_mr_fields(gl_requested_squash(strategy)?, delete_branch,",
                    1,
                ),
            ),
            (
                "the settings read after the attribute PUT",
                moved_after(MERGE_SETTINGS_READ, attr_put_done),
            ),
        ];
        for (what, mutant) in mutants {
            assert_ne!(mutant, body, "{what}");
            assert!(
                !merge_body_sends_the_policy_squash(&mutant),
                "{what}: {mutant}"
            );
        }
        let propagates = body.replacen("else { read.ok() }", "else { Some(read?) }", 1);
        assert_ne!(propagates, body);
        assert!(!merge_body_falls_back_without_a_message(&propagates));
    }

    #[test]
    fn gl_requested_squash_is_the_one_strategy_check() {
        assert!(!gl_requested_squash("merge").unwrap());
        assert!(gl_requested_squash("squash").unwrap());
        match gl_requested_squash("rebase") {
            Err(AppError::InvalidArgument(t)) => assert_eq!(
                t,
                "GitLab merges via the project's configured method; 'rebase' isn't a per-MR option"
            ),
            other => panic!("{other:?}"),
        }
        let source = include_str!("gitlab.rs");
        for name in ["merge_mr_inner", "mr_merge_message_defaults"] {
            let body = crate::github::repo_meta::tests::wiring_body(source, name);
            assert!(
                body.contains("let squash = gl_requested_squash(strategy)?;"),
                "{body}"
            );
            assert!(!body.contains("isn't a per-MR option"), "{body}");
        }
    }

    #[test]
    fn gl_default_commits_pairs_each_kind_with_its_own_default() {
        use crate::forge::MergeCommitKind::{Merge, Squash};
        let s = Some(gl_msg("squash text", "sb"));
        let m = Some(gl_msg("merge text", "mb"));
        let both = gl_default_commits(vec![Squash, Merge], (s.clone(), m.clone()));
        assert_eq!(both.len(), 2);
        assert_eq!((both[0].kind, both[0].message.clone()), (Squash, s.clone()));
        assert_eq!((both[1].kind, both[1].message.clone()), (Merge, m.clone()));
        assert!(both.iter().all(|c| c.exact));
        let merge_only = gl_default_commits(vec![Merge], (s.clone(), m.clone()));
        assert_eq!(merge_only.len(), 1);
        assert_eq!(merge_only[0].message, m);
        let squash_only = gl_default_commits(vec![Squash], (s.clone(), None));
        assert_eq!(squash_only[0].message, s);
        assert!(gl_default_commits(Vec::new(), (s, m)).is_empty());
        // The pair as the reader hands it to the call.
        let body = r#"{"data":{"project":{"mergeRequest":{"defaultMergeCommitMessage":"M","defaultSquashCommitMessage":"S"}}}}"#;
        let read = gl_default_commits(vec![Squash, Merge], mr_default_messages_from(body));
        assert_eq!(read[0].message, Some(gl_msg("S", "")));
        assert_eq!(read[1].message, Some(gl_msg("M", "")));
    }

    #[test]
    fn mr_default_messages_from_reads_each_field_on_its_own() {
        let live = r#"{"data":{"project":{"mergeRequest":{"defaultMergeCommitMessage":"Merge branch 'feature/dark-mode' into 'main'\n\nAdd dark mode toggle\n\nCloses #1\n\nSee merge request theBGuy/gitdesktop-gitlab-demo!1","defaultSquashCommitMessage":"Add dark mode toggle\n"}}}}"#;
        let (squash, merge) = mr_default_messages_from(live);
        assert_eq!(squash, Some(gl_msg("Add dark mode toggle", "")));
        assert_eq!(
            merge,
            Some(gl_msg(
                "Merge branch 'feature/dark-mode' into 'main'",
                "Add dark mode toggle\n\nCloses #1\n\nSee merge request theBGuy/gitdesktop-gitlab-demo!1"
            ))
        );
        let null_squash = r#"{"data":{"project":{"mergeRequest":{"defaultMergeCommitMessage":"M","defaultSquashCommitMessage":null}}}}"#;
        let (squash, merge) = mr_default_messages_from(null_squash);
        assert_eq!(squash, None);
        assert_eq!(merge, Some(gl_msg("M", "")));
        assert_eq!(
            mr_default_messages_from(r#"{"errors":[{"message":"no"}]}"#),
            (None, None)
        );
        assert_eq!(mr_default_messages_from("not json"), (None, None));
    }

    #[test]
    fn mr_default_head_from_reads_only_a_full_object_id() {
        let sha1 = "c3bcab13".repeat(5);
        let sha256 = "0123456789abcdef".repeat(4);
        let body = |head: &str| {
            format!(
                r#"{{"data":{{"project":{{"mergeRequest":{{"iid":"1"{head},"defaultSquashCommitMessage":"S"}}}}}}}}"#
            )
        };
        let present = body(&format!(r#","diffHeadSha":"{sha1}""#));
        assert_eq!(mr_default_head_from(&present), Some(sha1.clone()));
        let long = body(&format!(r#","diffHeadSha":"{sha256}""#));
        assert_eq!(mr_default_head_from(&long), Some(sha256));
        assert_eq!(mr_default_head_from(&body(r#","diffHeadSha":null"#)), None);
        assert_eq!(mr_default_head_from(&body("")), None);
        for bad in [
            "",
            "c3bcab13",
            "zz",
            &format!("{sha1}0"),
            &sha1.replace('c', "g"),
        ] {
            let malformed = body(&format!(r#","diffHeadSha":"{bad}""#));
            assert_eq!(mr_default_head_from(&malformed), None, "{bad}");
        }
        assert_eq!(
            mr_default_head_from(r#"{"data":{"project":{"mergeRequest":null}}}"#),
            None
        );
        assert_eq!(mr_default_head_from("not json"), None);
    }

    #[test]
    fn mr_defaults_outcome_errors_unless_the_schema_refused_a_field() {
        let sha = "c3bcab13".repeat(5);
        let good = format!(
            r#"{{"data":{{"project":{{"mergeRequest":{{"iid":"1","diffHeadSha":"{sha}","defaultMergeCommitMessage":"M","defaultSquashCommitMessage":"S"}}}}}}}}"#
        );
        let ((squash, merge), head) = mr_defaults_outcome(Ok(good)).unwrap();
        assert_eq!(squash, Some(gl_msg("S", "")));
        assert_eq!(merge, Some(gl_msg("M", "")));
        assert_eq!(head, Some(sha));
        let missing = r#"{"data":{"project":{"mergeRequest":null}}}"#.to_string();
        assert_eq!(
            mr_defaults_outcome(Ok(missing)).unwrap(),
            ((None, None), None)
        );
        let partial = r#"{"data":{"project":{"mergeRequest":{"diffHeadSha":null}}}}"#;
        assert_eq!(
            mr_defaults_outcome(Ok(partial.to_string())).unwrap(),
            ((None, None), None)
        );
        let no_project = r#"{"data":{"project":null}}"#;
        assert_eq!(
            mr_defaults_outcome(Ok(no_project.to_string())).unwrap(),
            ((None, None), None)
        );
        for body in ["not json", "", "{\"data\":"] {
            assert!(
                matches!(
                    mr_defaults_outcome(Ok(body.to_string())),
                    Err(AppError::Glab(t))
                        if t.starts_with("Couldn't read the default commit messages from GitLab.\n")
                ),
                "{body}"
            );
        }
        for body in [
            r#"{"status":"error","message":"Internal server error"}"#,
            r#"{"data":null}"#,
            r#"{"data":[]}"#,
            "[]",
            "null",
            "\"text\"",
        ] {
            assert!(
                matches!(
                    mr_defaults_outcome(Ok(body.to_string())),
                    Err(AppError::Glab(t))
                        if t.starts_with("Couldn't read the default commit messages from GitLab.\n")
                            && t.contains("the defaults query carried no data")
                ),
                "{body}"
            );
        }
        // glab 1.105.0's stderr for a field the server's schema lacks.
        let schema =
            "glab: Field 'defaultSquashCommitMessage' doesn't exist on type 'MergeRequest'";
        assert_eq!(
            mr_defaults_outcome(Err(AppError::Glab(schema.into()))).unwrap(),
            ((None, None), None)
        );
        assert!(matches!(
            mr_defaults_outcome(Err(AppError::Timeout(120))),
            Err(AppError::Timeout(120))
        ));
        let refused = "glab: connection refused";
        assert!(matches!(
            mr_defaults_outcome(Err(AppError::Glab(refused.into()))),
            Err(AppError::Glab(t)) if t == refused
        ));
    }

    /// The production read sends this argv: the head and both defaults in one
    /// document, and every caller value as a raw `-f` variable.
    #[test]
    fn mr_defaults_read_sends_its_values_as_raw_variables_and_selects_the_head() {
        use crate::github::repo_meta::tests::wiring_body;
        let args = mr_defaults_args("group/sub/proj", 42);
        let query = args[3].strip_prefix("query=").expect("query slot");
        assert!(!query.contains('"'), "{query}");
        assert!(
            query.contains("mergeRequest(iid: $iid){ diffHeadSha "),
            "{query}"
        );
        assert!(query.contains("defaultMergeCommitMessage"), "{query}");
        assert!(query.contains("defaultSquashCommitMessage"), "{query}");
        assert!(query.contains("$iid:String!"), "{query}");
        assert!(query.contains("query($path:ID!,"), "{query}");
        assert!(query.contains("project(fullPath: $path)"), "{query}");
        assert_eq!(
            args.iter().map(String::as_str).collect::<Vec<_>>(),
            vec![
                "api",
                "graphql",
                "-f",
                args[3].as_str(),
                "-f",
                "path=group/sub/proj",
                "-f",
                "iid=42"
            ]
        );
        let body = wiring_body(include_str!("gitlab.rs"), "mr_merge_message_defaults");
        assert!(body.contains("mr_defaults_args(&path, number)"), "{body}");
        assert!(body.contains("run_glab(Some(repo_path), &argv,"), "{body}");
        // The parsed head reaches the answer; only the fast-forward arm carries none.
        assert!(
            body.contains("let (defaults, head_sha) = mr_defaults_outcome(run)?;"),
            "{body}"
        );
        assert!(
            body.contains("reason: None,\n        head_sha,\n"),
            "{body}"
        );
        assert_eq!(body.matches("head_sha: None").count(), 1, "{body}");
    }

    #[test]
    fn reword_merge_refusal_rewords_only_documented_glab_refusals() {
        let text = |e: AppError| match e {
            AppError::Glab(t) => t,
            other => panic!("{other:?}"),
        };
        let blocked =
            "GitLab is blocking this merge — the merge request isn't in a mergeable state yet.";
        let r405 = "glab: 405 Method Not Allowed (HTTP 405)";
        assert_eq!(
            text(reword_merge_refusal(AppError::Glab(r405.into()), false)),
            blocked
        );
        assert_eq!(
            text(reword_merge_refusal(AppError::Glab(r405.into()), true)),
            r405
        );
        assert_eq!(
            text(reword_merge_refusal(AppError::Glab("glab: HTTP 409".into()), false)),
            "This merge request got new commits after it was loaded, so nothing was merged. Check them and merge again."
        );
        assert_eq!(
            text(reword_merge_refusal(
                AppError::Glab("glab exited with code 1".into()),
                false
            )),
            "glab exited with code 1"
        );
        assert!(matches!(
            reword_merge_refusal(AppError::Timeout(30), false),
            AppError::Timeout(30)
        ));
    }

    #[tokio::test]
    async fn auto_merge_rejects_invalid_strategy() {
        // The arm path shares merge_mr's strategy validation — "rebase" is not a
        // per-MR option and must fail before any remote call.
        let r = auto_merge_mr("C:/nonexistent", 1, "rebase", false, None, &no_messages()).await;
        assert!(matches!(r, Err(AppError::InvalidArgument(_))));
    }

    /// GitLab's own unknown-strategy refusal answers ahead of every slot row and read.
    #[tokio::test]
    async fn merge_refuses_an_unknown_strategy_before_its_message_checks() {
        let messages = crate::forge::MergeMessages {
            squash: Some(gl_msg("s", "")),
            merge: None,
        };
        match merge_mr("C:/nonexistent", 1, "rebase", false, None, &messages).await {
            Err(AppError::InvalidArgument(t)) => assert_eq!(
                t,
                "GitLab merges via the project's configured method; 'rebase' isn't a per-MR option"
            ),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn maps_glab_issue_to_neutral_issue() {
        let json = r#"{
            "iid": 3,
            "web_url": "https://gitlab.com/g/r/-/issues/3",
            "title": "Add dark mode toggle",
            "state": "opened",
            "created_at": "2026-06-30T00:36:04Z",
            "updated_at": "2026-06-30T01:00:00Z",
            "author": { "username": "alice" },
            "labels": ["enhancement"]
        }"#;
        let i = from_glab_issue(serde_json::from_str(json).unwrap());
        assert_eq!(i.number, 3);
        assert_eq!(i.url, "https://gitlab.com/g/r/-/issues/3");
        assert_eq!(i.state, "OPEN");
        assert_eq!(i.created_at, "2026-06-30T00:36:04Z");
        assert_eq!(i.updated_at, "2026-06-30T01:00:00Z");
        assert_eq!(i.author.unwrap().login, "alice");
        assert_eq!(i.labels.len(), 1);
        assert_eq!(i.labels[0].name, "enhancement");
    }

    #[test]
    fn issue_state_maps_to_neutral() {
        assert_eq!(map_issue_state("opened"), "OPEN");
        assert_eq!(map_issue_state("closed"), "CLOSED");
        // Unknown states upper-case rather than panic (issues never report merged).
        assert_eq!(map_issue_state("weird"), "WEIRD");
    }

    #[test]
    fn issue_detail_tolerates_null_collections_and_scalars() {
        // GitLab can send `null` (not `[]`/`false`/omitted) for any of these, and a
        // bare `#[serde(default)]` field fails the WHOLE parse on a present `null` —
        // `null_to_default` must absorb every one.
        let json = r#"{
            "iid": 2,
            "web_url": "https://gitlab.com/g/r/-/issues/2",
            "title": "Crash when cloning an empty repository",
            "description": "Steps to reproduce…",
            "state": "opened",
            "created_at": "2026-06-30T00:36:04.349Z",
            "author": { "username": "theBGuy" },
            "labels": null,
            "assignees": null,
            "milestone": null,
            "discussion_locked": null
        }"#;
        let issue: GlabIssueDetail = serde_json::from_str(json).unwrap();
        assert_eq!(issue.iid, 2);
        assert!(!issue.discussion_locked);
        assert!(issue.milestone.is_none());
        assert!(issue.labels.is_empty());
        assert!(issue.assignees.is_empty());
    }

    #[test]
    fn issue_detail_maps_populated_milestone_and_assignees() {
        // The happy path: a present milestone + assignees + labels deserialize and
        // carry through (locks the mapping the null test can't exercise).
        let json = r#"{
            "iid": 5,
            "web_url": "https://gitlab.com/g/r/-/issues/5",
            "title": "Polish onboarding",
            "description": "",
            "state": "closed",
            "created_at": "2026-06-30T00:00:00Z",
            "author": { "username": "alice" },
            "labels": ["enhancement", "ui"],
            "assignees": [{ "username": "bob" }, { "username": "carol" }],
            "milestone": { "id": 7495818, "iid": 3, "title": "v1.0" },
            "discussion_locked": true
        }"#;
        let issue: GlabIssueDetail = serde_json::from_str(json).unwrap();
        assert_eq!(
            issue.labels,
            vec!["enhancement".to_string(), "ui".to_string()]
        );
        assert_eq!(issue.assignees.len(), 2);
        assert_eq!(issue.assignees[0].username, "bob");
        let m = issue.milestone.as_ref().unwrap();
        // The GLOBAL id, not the project-scoped iid (the write keys on milestone_id).
        assert_eq!(m.id, 7495818);
        assert_eq!(m.title, "v1.0");
        assert!(issue.discussion_locked);
    }

    #[test]
    fn canceling_stays_active_across_ci_status_maps() {
        assert_eq!(map_job_check_status("canceling"), "PENDING");
        assert_eq!(pipeline_status_to_ci(Some("canceling")), "pending");
        assert_eq!(
            map_ci_status("canceling"),
            ("in_progress".into(), String::new())
        );
    }

    #[test]
    fn ci_status_documented_names_have_explicit_lifecycles() {
        for (name, status, conclusion) in [
            ("created", "queued", ""),
            ("waiting_for_resource", "waiting", ""),
            ("preparing", "queued", ""),
            ("waiting_for_callback", "waiting", ""),
            ("pending", "pending", ""),
            ("running", "in_progress", ""),
            ("success", "completed", "success"),
            ("failed", "completed", "failure"),
            ("canceling", "in_progress", ""),
            ("canceled", "completed", "cancelled"),
            ("skipped", "completed", "skipped"),
            ("manual", "completed", "action_required"),
            ("scheduled", "waiting", ""),
        ] {
            assert_eq!(
                map_ci_status(name),
                (status.into(), conclusion.into()),
                "{name}"
            );
        }
        assert_eq!(map_ci_status("cancelled"), map_ci_status("canceled"));
        assert_eq!(map_ci_status("novel"), ("completed".into(), "".into()));
    }

    #[test]
    fn ci_status_maps_to_neutral_two_field_model() {
        assert_eq!(
            map_ci_status("success"),
            ("completed".into(), "success".into())
        );
        assert_eq!(
            map_ci_status("failed"),
            ("completed".into(), "failure".into())
        );
        assert_eq!(
            map_ci_status("canceled"),
            ("completed".into(), "cancelled".into())
        );
        assert_eq!(
            map_ci_status("skipped"),
            ("completed".into(), "skipped".into())
        );
        assert_eq!(
            map_ci_status("manual"),
            ("completed".into(), "action_required".into())
        );
        // In-flight states map to a non-completed lifecycle (so the UI keeps polling).
        assert_eq!(
            map_ci_status("running"),
            ("in_progress".into(), String::new())
        );
        assert_eq!(map_ci_status("pending"), ("pending".into(), String::new()));
        assert_eq!(map_ci_status("created"), ("queued".into(), String::new()));
    }

    #[test]
    fn maps_glab_pipeline_to_neutral_run() {
        let json = r#"{
            "id": 999,
            "iid": 12,
            "sha": "abc123",
            "ref": "feature/dark-mode",
            "status": "failed",
            "source": "push",
            "created_at": "2026-06-30T00:35:25Z",
            "updated_at": "2026-06-30T00:35:53Z",
            "web_url": "https://gitlab.com/g/r/-/pipelines/999",
            "name": null
        }"#;
        let run = from_glab_pipeline(serde_json::from_str(json).unwrap());
        assert_eq!(run.id, 999);
        assert_eq!(run.number, 12);
        // No pipeline name → a stable "#iid" title.
        assert_eq!(run.display_title, "Pipeline #12");
        assert_eq!(run.workflow_name, "Push");
        assert_eq!(run.head_branch, "feature/dark-mode");
        assert_eq!(run.status, "completed");
        assert_eq!(run.conclusion, "failure");
        assert_eq!(run.head_sha, "abc123");
        assert!(run.actor.is_none(), "the list payload carries no user");
    }

    #[test]
    fn refuse_workflow_facet_refuses_only_a_workflow_id() {
        let workflow = RunFilters {
            workflow_id: Some(1),
            ..Default::default()
        };
        assert!(matches!(
            refuse_workflow_facet(&workflow),
            Err(AppError::InvalidArgument(_))
        ));
        let others = RunFilters {
            branch: Some("main".into()),
            event: Some("push".into()),
            status: Some("failed".into()),
            actor: Some("casey".into()),
            ..Default::default()
        };
        assert!(refuse_workflow_facet(&others).is_ok());
        assert!(refuse_workflow_facet(&RunFilters::default()).is_ok());
    }

    #[test]
    fn maps_glab_job_to_neutral_with_no_steps() {
        // A not-yet-started job sends `started_at: null` — must absorb, not sink.
        let json = r#"{
            "id": 5151,
            "status": "skipped",
            "stage": "build",
            "name": "build",
            "started_at": null,
            "finished_at": null,
            "web_url": "https://gitlab.com/g/r/-/jobs/5151"
        }"#;
        let job = from_glab_job(serde_json::from_str(json).unwrap());
        assert_eq!(job.id, 5151);
        assert_eq!(job.name, "build");
        assert_eq!(job.status, "completed");
        assert_eq!(job.conclusion, "skipped");
        assert_eq!(job.started_at, "");
        assert!(job.steps.is_empty());
    }

    /// The failed-logs pane's "No failed jobs" line is a claim about the pipeline,
    /// so an unreadable jobs body must surface as an error, never an empty list.
    #[test]
    fn pipeline_jobs_body_fails_loudly_rather_than_reading_as_no_jobs() {
        assert!(pipeline_jobs_from("").is_err());
        assert!(pipeline_jobs_from("<html>502 Bad Gateway</html>").is_err());
        assert!(pipeline_jobs_from(r#"{"message":"404 Not found"}"#).is_err());

        // A real answer, however short, still reads.
        assert!(pipeline_jobs_from("[]").unwrap().is_empty());
        let jobs = pipeline_jobs_from(r#"[{"id":7,"status":"failed","name":"test"}]"#).unwrap();
        assert_eq!((jobs[0].id, jobs[0].status.as_str()), (7, "failed"));
    }

    /// One jobs page through the same strict parse `pipeline_checks` applies.
    fn checks_from_body(
        body: &str,
        pipeline_id: u64,
        cross_project: bool,
    ) -> AppResult<Vec<PrCheckOut>> {
        pipeline_jobs_from(body).map(|jobs| pipeline_checks_from(jobs, pipeline_id, cross_project))
    }

    #[test]
    fn pipeline_checks_body_preserves_failed_and_empty_reads() {
        for body in [
            "",
            "<html>502 Bad Gateway</html>",
            r#"{"message":"404 Not found"}"#,
        ] {
            assert!(checks_from_body(body, 42, false).is_err(), "{body}");
        }
        assert!(checks_from_body("[]", 42, false).unwrap().is_empty());
        let checks =
            checks_from_body(r#"[{"id":7,"status":"failed","name":"test"}]"#, 42, false).unwrap();
        assert_eq!(checks[0].name, "test");
        assert_eq!(checks[0].status, "FAILURE");
        assert_eq!(checks[0].run_id.as_deref(), Some("42"));
        assert_eq!(checks[0].job_id.as_deref(), Some("7"));
    }

    /// A jobs page of `n` jobs with ids counting up from `first_id`.
    fn jobs_page(first_id: u64, n: usize) -> String {
        let jobs: Vec<serde_json::Value> = (0..n as u64)
            .map(|i| {
                serde_json::json!({
                    "id": first_id + i,
                    "status": "success",
                    "name": format!("job-{}", first_id + i),
                })
            })
            .collect();
        serde_json::Value::Array(jobs).to_string()
    }

    /// Drives the page walk with canned pages (`None` = that page's fetch fails),
    /// returning the outcome and the pages requested, in order.
    async fn walk_jobs(pages: Vec<Option<String>>) -> (AppResult<(Vec<GlabJob>, bool)>, Vec<u32>) {
        let mut requested = Vec::new();
        let result = pipeline_jobs_paged(|page| {
            requested.push(page);
            let body = pages.get(page as usize - 1).cloned().flatten();
            async move { body.ok_or_else(|| AppError::Glab("HTTP 502".into())) }
        })
        .await;
        (result, requested)
    }

    async fn walk_discussions(
        pages: Vec<Option<String>>,
    ) -> ((Vec<GlabDiscussion>, AppResult<bool>), Vec<u32>) {
        let mut requested = Vec::new();
        let result = mr_discussions_paged(|page| {
            requested.push(page);
            let body = pages.get(page as usize - 1).cloned().flatten();
            async move { body.ok_or_else(|| AppError::Glab("HTTP 502".into())) }
        })
        .await;
        (result, requested)
    }

    fn discussions_page(count: usize) -> String {
        let rows: Vec<_> = (0..count)
            .map(|id| serde_json::json!({"id": id.to_string(), "notes": []}))
            .collect();
        serde_json::to_string(&rows).unwrap()
    }

    #[tokio::test]
    async fn discussions_parse_or_transport_failure_retains_pages_with_an_error_outcome() {
        for failure in [Some("<html>502</html>".into()), None] {
            let ((discussions, outcome), requested) = walk_discussions(vec![failure.clone()]).await;
            assert!(outcome.is_err());
            assert!(discussions.is_empty());
            assert_eq!(requested, [1]);
            let ((discussions, outcome), requested) =
                walk_discussions(vec![Some(discussions_page(DISCUSSIONS_PER_PAGE)), failure]).await;
            assert!(outcome.is_err());
            assert_eq!(discussions.len(), DISCUSSIONS_PER_PAGE);
            assert_eq!(discussions[0].id, "0");
            assert_eq!(discussions[DISCUSSIONS_PER_PAGE - 1].id, "99");
            assert_eq!(requested, [1, 2]);
        }
    }

    #[tokio::test]
    async fn discussions_full_cap_is_truncated_but_underfull_final_page_is_complete() {
        for final_count in [0, DISCUSSIONS_PER_PAGE - 1, DISCUSSIONS_PER_PAGE] {
            let mut pages = vec![
                Some(discussions_page(DISCUSSIONS_PER_PAGE));
                MAX_DISCUSSION_PAGES as usize - 1
            ];
            pages.push(Some(discussions_page(final_count)));
            let (result, requested) = walk_discussions(pages).await;
            let (discussions, outcome) = result;
            let truncated = outcome.unwrap();
            assert_eq!(requested, (1..=MAX_DISCUSSION_PAGES).collect::<Vec<_>>());
            assert_eq!(
                discussions.len(),
                (MAX_DISCUSSION_PAGES as usize - 1) * DISCUSSIONS_PER_PAGE + final_count
            );
            assert_eq!(truncated, final_count == DISCUSSIONS_PER_PAGE);
        }
        let (result, requested) = walk_discussions(vec![Some("[]".into())]).await;
        let (discussions, outcome) = result;
        let truncated = outcome.unwrap();
        assert!(discussions.is_empty());
        assert!(!truncated);
        assert_eq!(requested, [1]);
    }

    #[tokio::test]
    async fn external_reviews_flag_cap_hits_and_partial_reads_but_not_clean_reads() {
        let full = || Some(discussions_page(DISCUSSIONS_PER_PAGE));
        let flagged = |(discussions, outcome): (Vec<GlabDiscussion>, AppResult<bool>)| {
            external_reviews_out(&discussions, outcome).map(|out| out.items_truncated)
        };

        let capped = vec![full(); MAX_DISCUSSION_PAGES as usize];
        assert!(flagged(walk_discussions(capped).await.0).unwrap());

        let (partial, requested) = walk_discussions(vec![full(), full(), None]).await;
        assert_eq!(requested, [1, 2, 3]);
        assert_eq!(partial.0.len(), 2 * DISCUSSIONS_PER_PAGE);
        assert!(flagged(partial).unwrap());

        let underfull = vec![full(), Some(discussions_page(DISCUSSIONS_PER_PAGE - 1))];
        assert!(!flagged(walk_discussions(underfull).await.0).unwrap());

        assert!(flagged(walk_discussions(vec![None]).await.0).is_err());
    }

    #[tokio::test]
    async fn pipeline_jobs_follow_a_full_page_and_fold_the_next() {
        let (jobs, requested) =
            walk_jobs(vec![Some(jobs_page(1, 100)), Some(jobs_page(101, 7))]).await;
        let (jobs, more_pages) = jobs.unwrap();
        assert!(!more_pages);
        assert_eq!(requested, [1, 2]);
        assert_eq!(jobs.len(), 107);
        // Server order survives the fold, so view_run's reverse stays oldest-first.
        assert_eq!((jobs[0].id, jobs[106].id), (1, 107));
    }

    #[tokio::test]
    async fn pipeline_jobs_stop_on_a_short_or_empty_first_page() {
        let (jobs, requested) = walk_jobs(vec![Some(jobs_page(1, 7))]).await;
        assert_eq!(jobs.unwrap().0.len(), 7);
        assert_eq!(requested, [1]);

        let (jobs, requested) = walk_jobs(vec![Some("[]".into())]).await;
        assert!(jobs.unwrap().0.is_empty());
        assert_eq!(requested, [1]);
    }

    #[tokio::test]
    async fn pipeline_jobs_fail_whole_when_a_later_page_fails() {
        let (jobs, requested) = walk_jobs(vec![Some(jobs_page(1, 100)), None]).await;
        assert!(jobs.is_err());
        assert_eq!(requested, [1, 2]);

        // An unreadable later page is the same failure, never a 100-job pipeline.
        let (jobs, _) = walk_jobs(vec![
            Some(jobs_page(1, 100)),
            Some("<html>502</html>".into()),
        ])
        .await;
        assert!(jobs.is_err());

        // Through the checks fold, a failed later page reads as unknown checks.
        let (jobs, _) = walk_jobs(vec![Some(jobs_page(1, 100)), None]).await;
        let (checks, unknown, truncated) = read_or_unknown(
            jobs.map(|(jobs, more_pages)| (pipeline_checks_from(jobs, 42, false), more_pages)),
        );
        assert!(checks.is_empty());
        assert_eq!((unknown, truncated), (true, false));
    }

    #[tokio::test]
    async fn pipeline_jobs_stop_at_the_page_ceiling() {
        // SYNTHETIC: exactly 300 jobs still signal more pages at the heuristic cap.
        let full = (0..3).map(|p| Some(jobs_page(p * 100 + 1, 100))).collect();
        let (jobs, requested) = walk_jobs(full).await;
        assert_eq!(requested, [1, 2, 3]);
        let (checks, unknown, truncated) = read_or_unknown(
            jobs.map(|(jobs, more_pages)| (pipeline_checks_from(jobs, 42, false), more_pages)),
        );
        assert_eq!(checks.len(), 300);
        assert_eq!((unknown, truncated), (true, true));
    }

    #[tokio::test]
    async fn pipeline_jobs_below_the_page_ceiling_are_known() {
        // SYNTHETIC: 299 jobs leave the final page one short of the cap.
        let (jobs, requested) = walk_jobs(vec![
            Some(jobs_page(1, 100)),
            Some(jobs_page(101, 100)),
            Some(jobs_page(201, 99)),
        ])
        .await;
        let (jobs, more_pages) = jobs.unwrap();
        assert_eq!(requested, [1, 2, 3]);
        assert_eq!(jobs.len(), 299);
        assert!(!more_pages);
    }

    #[test]
    fn failed_logs_limit_the_no_failures_claim_to_the_jobs_read() {
        // SYNTHETIC: the empty-failure branch receives either pagination verdict.
        assert_eq!(
            no_failed_jobs_message(true),
            "No failed jobs in the newest 300 jobs checked; \
             the pipeline may have more."
        );
        assert_eq!(
            no_failed_jobs_message(false),
            "No failed jobs in this pipeline."
        );
    }

    #[test]
    fn failed_logs_append_a_jobs_limit_note_only_for_capped_reads() {
        // SYNTHETIC: the same fetched trace with either pagination verdict.
        assert_eq!(append_jobs_read_limit("trace".into(), false), "trace");
        assert_eq!(
            append_jobs_read_limit("trace".into(), true),
            "trace\nThis pipeline may have more jobs than the newest 300 checked."
        );
    }

    #[test]
    fn failed_logs_keep_the_jobs_limit_note_after_tail_truncation() {
        // SYNTHETIC: a long trace loses its beginning before the note is appended.
        let raw = format!("earlier trace\n{}", "tail".repeat(20));
        let capped = failed_logs_outcome(raw, 1, None, &[], 8).unwrap();
        assert!(!capped.contains("earlier trace"));
        assert!(capped.ends_with("tailtail"));
        let output = append_jobs_read_limit(capped.clone(), true);
        assert!(output.starts_with(&capped));
        assert!(output.ends_with("\nThis pipeline may have more jobs than the newest 300 checked."));
    }

    #[test]
    fn mr_comments_measure_the_raw_cap_before_filtering() {
        // SYNTHETIC: system and positioned notes count toward the raw 100-note cap.
        for count in [99, 100] {
            let notes: Vec<_> = (0..count)
                .map(|id| match id {
                    0 => serde_json::json!({"id": id, "system": true}),
                    1 => serde_json::json!({"id": id, "position": {"new_line": 1}}),
                    _ => serde_json::json!({"id": id, "body": format!("note-{id}")}),
                })
                .collect();
            let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from(
                &serde_json::to_string(&notes).unwrap(),
                None,
            ));
            assert_eq!((unknown, truncated), (count == 100, count == 100));
            assert_eq!(comments.len(), count - 2);
            assert_eq!(comments[0].body, "note-2");
        }
    }

    #[test]
    fn fully_filtered_comments_still_report_a_successful_capped_read() {
        // SYNTHETIC: all 100 raw notes are either system or positioned notes.
        let notes: Vec<_> = (0..100)
            .map(|id| {
                if id < 50 {
                    serde_json::json!({"id": id, "system": true})
                } else {
                    serde_json::json!({"id": id, "position": {"new_line": 1}})
                }
            })
            .collect();
        let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from(
            &serde_json::to_string(&notes).unwrap(),
            None,
        ));
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (true, true));
    }

    #[test]
    fn mr_commits_retain_capped_reads_and_mark_failures_unknown() {
        // SYNTHETIC: empty, below-cap and exact-cap single-page commit bodies.
        for count in [0, 99, 100] {
            let commits: Vec<_> = (0..count)
                .map(|id| serde_json::json!({"id": format!("sha-{id}"), "title": "commit"}))
                .collect();
            let (commits, unknown, truncated) =
                read_or_unknown(mr_commits_from(&serde_json::to_string(&commits).unwrap()));
            assert_eq!((unknown, truncated), (count == 100, count == 100));
            assert_eq!(commits.len(), count);
            if count > 0 {
                assert_eq!(commits[0].oid, "sha-0");
            }
        }
        let (commits, unknown, truncated) = read_or_unknown(mr_commits_from("<html>502</html>"));
        assert!(commits.is_empty());
        assert_eq!((unknown, truncated), (true, false));
        let (commits, unknown, truncated) = read_or_unknown(Err::<(Vec<PrCommitOut>, bool), _>(
            AppError::Glab("HTTP 502".into()),
        ));
        assert!(commits.is_empty());
        assert_eq!((unknown, truncated), (true, false));
    }

    #[test]
    fn an_empty_mr_sha_takes_the_newest_commit_of_a_capped_first_page() {
        // SYNTHETIC: a full 100-row page, newest first, as the commits endpoint lists.
        let ids: Vec<String> = (0..100).map(|i| format!("{:040x}", 1000 - i)).collect();
        let page: Vec<_> = ids
            .iter()
            .map(|id| serde_json::json!({"id": id, "title": "commit"}))
            .collect();
        let (commits, unknown, truncated) =
            read_or_unknown(mr_commits_from(&serde_json::to_string(&page).unwrap()));
        assert_eq!((unknown, truncated), (true, true));
        let (commits, head) = mr_commits_and_head(String::new(), commits);
        assert_eq!(head.as_deref(), Some(ids[0].as_str()));
        assert_eq!(commits[0].oid, ids[99]);
        // A named sha wins over the list.
        let named = "f".repeat(40);
        let (_, head) = mr_commits_and_head(named.clone(), commits);
        assert_eq!(head, Some(named));
    }

    #[test]
    fn mr_reviewer_verdict_failures_are_unknown() {
        // SYNTHETIC: a failed read, a known empty list and an approved reviewer.
        let (states, unknown) = reviewer_states_or_unknown(Err(AppError::Glab("HTTP 502".into())));
        assert!(states.is_empty());
        assert!(unknown);
        let (states, unknown) = reviewer_states_or_unknown(Ok(Vec::new()));
        assert!(states.is_empty());
        assert!(!unknown);
        let reviewers = serde_json::from_value(serde_json::json!([
            {"user": {"id": 1, "username": "alice"}, "state": "approved"}
        ]))
        .unwrap();
        let (states, unknown) = reviewer_states_or_unknown(Ok(reviewers));
        assert_eq!(states.get("alice").map(String::as_str), Some("approved"));
        assert!(!unknown);
    }

    #[test]
    fn mr_comments_body_preserves_failed_and_empty_reads() {
        for body in [
            "",
            "<html>502 Bad Gateway</html>",
            r#"{"message":"404 Not found"}"#,
        ] {
            let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from(body, None));
            assert!(comments.is_empty(), "{body}");
            assert_eq!((unknown, truncated), (true, false), "{body}");
        }
        // A failed fetch folds the same way as an unreadable body.
        let (comments, unknown, truncated) = comments_or_unknown(
            Err::<(Vec<PrThreadOut>, bool), _>(AppError::Glab("HTTP 502".into())),
        );
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (true, false));

        // A read that succeeds empty, or holds only filtered notes, is a known empty list.
        let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from("[]", None));
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (false, false));
        let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from(
            r#"[{"id":1,"body":"assigned to @a","system":true}]"#,
            None,
        ));
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (false, false));

        let (comments, unknown, truncated) = comments_or_unknown(mr_comments_from(
            r#"[{"id":5,"body":"looks good","author":{"username":"alice"}}]"#,
            Some("alice"),
        ));
        assert_eq!((unknown, truncated), (false, false));
        assert_eq!(comments[0].id, "5");
        assert_eq!(comments[0].body, "looks good");
        assert!(comments[0].viewer_did_author);
    }

    #[test]
    fn pipeline_checks_from_cross_project_preserves_link_without_action_ids() {
        let checks = checks_from_body(
            r#"[{"id":7,"status":"failed","name":"test",
                 "web_url":"https://gitlab.com/fork/repo/-/jobs/7"}]"#,
            42,
            true,
        )
        .unwrap();
        assert_eq!(checks[0].status, "FAILURE");
        assert!(checks[0].run_id.is_none());
        assert!(checks[0].job_id.is_none());
        assert_eq!(
            checks[0].details_url.as_deref(),
            Some("https://gitlab.com/fork/repo/-/jobs/7")
        );
    }

    #[test]
    fn failed_logs_reject_total_failure_and_keep_partial_or_empty_success() {
        let failure = || Some(AppError::Glab("trace unavailable".into()));
        assert!(failed_logs_outcome(String::new(), 0, failure(), &[], 100).is_err());
        assert_eq!(
            failed_logs_outcome("trace".into(), 1, failure(), &[], 100).unwrap(),
            "trace"
        );
        assert_eq!(
            failed_logs_outcome(String::new(), 1, None, &[], 100).unwrap(),
            ""
        );
    }

    #[test]
    fn failed_log_notices_survive_tail_truncation_in_job_order() {
        let notice = "===== build =====\n(couldn't fetch this job's log)\n\n";
        let second = "===== test =====\n(couldn't fetch this job's log)\n\n";
        let text = format!("{notice}{second}===== deploy =====\n{}", "é".repeat(100));
        let sections = [0..notice.len(), notice.len()..notice.len() + second.len()];
        for cap in [20, text.len() - notice.len() / 2, text.len()] {
            let output = failed_logs_outcome(
                text.clone(),
                1,
                Some(AppError::Glab("trace unavailable".into())),
                &sections,
                cap,
            )
            .unwrap();
            assert!(output.starts_with(notice), "{output}");
            assert!(output.contains(second), "{output}");
            assert!(output.ends_with("éé"), "{output}");
            assert_eq!(output.matches("===== build =====").count(), 1);
            assert_eq!(output.contains("earlier output truncated"), cap == 20);
        }
    }

    #[test]
    fn cleans_gitlab_trace_of_ansi_and_section_markers() {
        let raw = "\u{1b}[0Ksection_start:1718000000:prepare\rPreparing\u{1b}[0;m\nsection_end:1718000000:prepare\r\u{1b}[32;1mDone\u{1b}[0m\n";
        let cleaned = clean_trace(raw);
        assert!(
            !cleaned.contains('\u{1b}'),
            "ANSI escapes remain: {cleaned:?}"
        );
        assert!(!cleaned.contains('\r'));
        assert!(!cleaned.contains("section_start"));
        assert!(!cleaned.contains("section_end"));
        assert!(cleaned.contains("Preparing"));
        assert!(cleaned.contains("Done"));
    }

    #[test]
    fn counts_added_and_deleted_lines() {
        let diff = "@@ -1,2 +1,3 @@\n context\n-old\n+new\n+extra\n";
        assert_eq!(count_diff_lines(diff), (2, 1));
    }

    #[test]
    fn counts_content_lines_that_start_with_plus_or_minus_runs() {
        // Hunk-only input: an added line whose content is `++x` and a deleted
        // `---` separator are real content, not file headers — both must count.
        let diff = "@@ -1,2 +1,2 @@\n+++added\n---\n context\n";
        assert_eq!(count_diff_lines(diff), (1, 1));
    }

    #[test]
    fn reconstructs_new_file_diff_with_git_header() {
        let c = GlabChange {
            old_path: "docs/x.md".into(),
            new_path: "docs/x.md".into(),
            new_file: true,
            deleted_file: false,
            diff: "@@ -0,0 +1 @@\n+hi".into(),
            ..Default::default()
        };
        let out = reconstruct_file_diff(&c);
        // The splitter keys on these lines, so they must be present and well-formed.
        assert!(out.starts_with("diff --git a/docs/x.md b/docs/x.md\nnew file mode 100644\n"));
        assert!(out.contains("--- /dev/null\n"));
        assert!(out.contains("+++ b/docs/x.md\n"));
        assert!(out.ends_with('\n'));
    }

    #[test]
    fn reconstructs_deleted_file_diff() {
        let c = GlabChange {
            old_path: "gone.txt".into(),
            new_path: "gone.txt".into(),
            new_file: false,
            deleted_file: true,
            diff: "@@ -1 +0,0 @@\n-bye\n".into(),
            ..Default::default()
        };
        let out = reconstruct_file_diff(&c);
        assert!(out.contains("--- a/gone.txt\n"));
        assert!(out.contains("+++ /dev/null\n"));
    }

    const DIFF_AT_HEAD: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const DIFF_AT_BASE: &str = "fedcba9876543210fedcba9876543210fedcba98";
    const DIFF_AT_OTHER: &str = "1111111111111111111111111111111111111111";

    fn changes_body(refs: &str, target: &str) -> String {
        format!(
            r#"{{"iid":6,"web_url":"u","title":"t","target_branch":"{target}",
            "source_branch":"feat","state":"opened"{refs},"changes":[
            {{"old_path":"a.txt","new_path":"a.txt","diff":"@@ -1 +1 @@\n-x\n+y\n"}},
            {{"old_path":"n.md","new_path":"n.md","new_file":true,"diff":"@@ -0,0 +1 @@\n+hi"}}]}}"#
        )
    }

    fn refs(base: &str, head: &str) -> String {
        format!(r#","diff_refs":{{"base_sha":"{base}","start_sha":"{base}","head_sha":"{head}"}}"#)
    }

    const CHANGES_TEXT: &str = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n\
        diff --git a/n.md b/n.md\nnew file mode 100644\n--- /dev/null\n+++ b/n.md\n@@ -0,0 +1 @@\n+hi\n";

    #[test]
    fn the_changes_rebuild_is_the_by_number_diff() {
        for refs in ["".to_string(), refs(DIFF_AT_BASE, DIFF_AT_HEAD)] {
            let mr: GlabMrChanges = serde_json::from_str(&changes_body(&refs, "main")).unwrap();
            assert_eq!(changes_diff(&mr), CHANGES_TEXT);
            let (text, _) =
                changes_payload_at(&changes_body(&refs, "main"), DIFF_AT_HEAD, "main", None)
                    .unwrap();
            assert_eq!(text, CHANGES_TEXT);
        }
    }

    #[test]
    fn diff_refs_prove_the_payload_only_for_the_callers_comparison() {
        let proof = |refs: &str, target: &str, head: &str, base_sha: Option<&str>| {
            let (text, proof) =
                changes_payload_at(&changes_body(refs, target), head, "main", base_sha).unwrap();
            assert_eq!(text.is_empty(), proof == HeadProof::Moved, "{refs}");
            proof
        };
        let full = refs(DIFF_AT_BASE, DIFF_AT_HEAD);
        for unreadable in [
            "".to_string(),
            r#","diff_refs":null"#.to_string(),
            r#","diff_refs":"x""#.to_string(),
            r#","diff_refs":{"base_sha":null,"head_sha":null}"#.to_string(),
            refs(DIFF_AT_BASE, ""),
            refs(DIFF_AT_BASE, "abc1234"),
        ] {
            assert_eq!(
                proof(&unreadable, "main", DIFF_AT_HEAD, None),
                HeadProof::Unproven,
                "{unreadable}"
            );
        }
        assert_eq!(proof(&full, "main", DIFF_AT_HEAD, None), HeadProof::Proven);
        assert_eq!(
            proof(
                &full,
                "main",
                &DIFF_AT_HEAD.to_ascii_uppercase(),
                Some(&DIFF_AT_BASE.to_ascii_uppercase())
            ),
            HeadProof::Proven
        );
        assert_eq!(proof(&full, "main", DIFF_AT_OTHER, None), HeadProof::Moved);
        assert_eq!(
            proof(&full, "develop", DIFF_AT_HEAD, None),
            HeadProof::Moved
        );
        assert_eq!(
            proof(&full, "main", DIFF_AT_HEAD, Some(DIFF_AT_OTHER)),
            HeadProof::Moved
        );
        // A defaulted target branch or base sha is missing evidence, never movement.
        assert_eq!(proof(&full, "", DIFF_AT_HEAD, None), HeadProof::Unproven);
        for base in ["", "abc1234"] {
            assert_eq!(
                proof(
                    &refs(base, DIFF_AT_HEAD),
                    "main",
                    DIFF_AT_HEAD,
                    Some(DIFF_AT_BASE)
                ),
                HeadProof::Unproven,
                "{base}"
            );
        }
        // A readable contradiction still wins over missing evidence elsewhere.
        assert_eq!(proof(&full, "", DIFF_AT_OTHER, None), HeadProof::Moved);
        for absent in ["".to_string(), r#","diff_refs":null"#.to_string()] {
            assert_eq!(
                proof(&absent, "develop", DIFF_AT_HEAD, None),
                HeadProof::Moved,
                "{absent}"
            );
        }
        // Each sha parses on its own: a null unused start_sha keeps a readable head.
        let null_start = format!(
            r#","diff_refs":{{"base_sha":"{DIFF_AT_BASE}","start_sha":null,"head_sha":"{DIFF_AT_HEAD}"}}"#
        );
        assert_eq!(
            proof(&null_start, "main", DIFF_AT_HEAD, Some(DIFF_AT_BASE)),
            HeadProof::Proven
        );
        assert_eq!(
            proof(&null_start, "main", DIFF_AT_OTHER, None),
            HeadProof::Moved
        );
    }

    /// The top-level `sha` is the head the view publishes: a readable one naming another
    /// head is movement whatever the refs say, while one that agrees proves nothing alone.
    #[test]
    fn the_top_level_sha_contradicts_but_never_proves_alone() {
        let proof = |top: &str, refs: &str, head: &str| {
            let sha = if top.is_empty() {
                String::new()
            } else {
                format!(r#","sha":"{top}""#)
            };
            let body = changes_body(&format!("{sha}{refs}"), "main");
            let mr: GlabMrChanges = serde_json::from_str(&body).unwrap();
            assert_eq!(mr.sha, top);
            changes_payload_at(&body, head, "main", None).unwrap().1
        };
        let null_refs = r#","diff_refs":null"#;
        assert_eq!(
            proof(DIFF_AT_OTHER, null_refs, DIFF_AT_HEAD),
            HeadProof::Moved
        );
        assert_eq!(
            proof(DIFF_AT_HEAD, null_refs, DIFF_AT_HEAD),
            HeadProof::Unproven
        );
        let full = refs(DIFF_AT_BASE, DIFF_AT_HEAD);
        assert_eq!(proof(DIFF_AT_OTHER, &full, DIFF_AT_HEAD), HeadProof::Moved);
        assert_eq!(proof(DIFF_AT_HEAD, &full, DIFF_AT_HEAD), HeadProof::Proven);
        // A top-level sha differing only in letter case is the same head.
        let mixed = DIFF_AT_MIXED_CASE_HEAD;
        assert_ne!(mixed, DIFF_AT_HEAD);
        assert_eq!(proof(mixed, &full, DIFF_AT_HEAD), HeadProof::Proven);
        assert_eq!(proof(mixed, null_refs, DIFF_AT_HEAD), HeadProof::Unproven);
        // An empty or abbreviated top-level sha is no evidence either way.
        for top in ["", "abc1234"] {
            assert_eq!(proof(top, &full, DIFF_AT_HEAD), HeadProof::Proven, "{top}");
            assert_eq!(
                proof(top, null_refs, DIFF_AT_HEAD),
                HeadProof::Unproven,
                "{top}"
            );
        }
    }

    const DIFF_AT_MIXED_CASE_HEAD: &str =
        "0123456789ABCDEF0123456789abcdef0123456789ABCDEF0123456789abcdef";

    /// The proof reads the raw payload before the typed decode: a field the decode
    /// refuses never hides a readable contradiction, and a matching payload with the same
    /// field malformed still fails the decode rather than proving a text it can't build.
    #[test]
    fn a_malformed_changes_field_never_hides_a_readable_contradiction() {
        let moved_refs = refs(DIFF_AT_BASE, DIFF_AT_OTHER);
        let own_refs = refs(DIFF_AT_BASE, DIFF_AT_HEAD);
        let core = |refs: &str, broken: (&str, &str)| {
            let mut fields = vec![
                ("iid", "6".to_string()),
                ("web_url", r#""u""#.to_string()),
                ("title", r#""t""#.to_string()),
                ("target_branch", r#""main""#.to_string()),
                ("source_branch", r#""feat""#.to_string()),
                ("state", r#""opened""#.to_string()),
                ("draft", "false".to_string()),
                ("sha", format!(r#""{DIFF_AT_HEAD}""#)),
                (
                    "changes",
                    r#"[{"old_path":"a","new_path":"a","diff":"@@ -1 +1 @@\n-x\n+y\n"}]"#
                        .to_string(),
                ),
            ];
            for field in &mut fields {
                if field.0 == broken.0 {
                    field.1 = broken.1.to_string();
                }
            }
            let body: Vec<String> = fields
                .iter()
                .map(|(k, v)| format!(r#""{k}":{v}"#))
                .collect();
            format!("{{{}{refs}}}", body.join(","))
        };
        let broken_change = r#"[{"old_path":"a","new_path":"a","diff":null}]"#;
        for broken in [
            ("sha", "7"),
            ("iid", "null"),
            ("web_url", "null"),
            ("title", "null"),
            ("source_branch", "null"),
            ("state", "null"),
            ("draft", "null"),
            ("changes", broken_change),
        ] {
            let proof = changes_payload_at(&core(&moved_refs, broken), DIFF_AT_HEAD, "main", None);
            assert_eq!(
                proof.unwrap(),
                (String::new(), HeadProof::Moved),
                "{broken:?}"
            );
            assert!(
                changes_payload_at(&core(&own_refs, broken), DIFF_AT_HEAD, "main", None).is_err(),
                "{broken:?}"
            );
        }
        let (text, proof) =
            changes_payload_at(&core(&own_refs, ("", "")), DIFF_AT_HEAD, "main", None).unwrap();
        assert_eq!(proof, HeadProof::Proven);
        assert!(text.contains("+y\n"), "{text}");
        assert!(changes_payload_at("not json", DIFF_AT_HEAD, "main", None).is_err());
    }

    /// A separate merge request read only contradicts: a matching payload, even one
    /// whose refs and top-level sha both name the head, never proves a text it didn't carry.
    #[test]
    fn the_separate_merge_request_read_is_contradiction_only() {
        let mr = |sha: &str, refs: &str, target: &str| -> AppResult<serde_json::Value> {
            Ok(serde_json::from_str(&format!(
                r#"{{"iid":6,"sha":{sha},"target_branch":{target}{refs}}}"#
            ))
            .unwrap())
        };
        let head = format!(r#""{DIFF_AT_HEAD}""#);
        let other = format!(r#""{DIFF_AT_OTHER}""#);
        let full = refs(DIFF_AT_BASE, DIFF_AT_HEAD);
        let read = |mr: &AppResult<serde_json::Value>, base: Option<&str>| {
            gl_head_read_proof(mr, DIFF_AT_HEAD, "main", base)
        };
        let base = Some(DIFF_AT_BASE);
        let main = r#""main""#;
        let mixed = format!(r#""{DIFF_AT_MIXED_CASE_HEAD}""#);
        for (sha, base) in [(&head, base), (&head, None), (&mixed, base)] {
            assert_eq!(read(&mr(sha, &full, main), base), HeadProof::Unproven);
        }
        // Every readable axis contradicts on its own, beside unreadable ones.
        let no_refs = r#","diff_refs":null"#.to_string();
        let moved_base = refs(DIFF_AT_OTHER, DIFF_AT_HEAD);
        for (sha, refs, target, base) in [
            (other.as_str(), full.clone(), main, base),
            ("null", refs(DIFF_AT_BASE, DIFF_AT_OTHER), main, base),
            ("null", no_refs, r#""develop""#, None),
            (head.as_str(), moved_base, "null", base),
            ("7", refs(DIFF_AT_BASE, DIFF_AT_OTHER), "7", None),
        ] {
            assert_eq!(
                read(&mr(sha, &refs, target), base),
                HeadProof::Moved,
                "{sha} {refs} {target}"
            );
        }
        // The refs head contradicts even when the top-level sha agrees.
        let refs_moved = refs(DIFF_AT_BASE, DIFF_AT_OTHER);
        assert_eq!(read(&mr(&head, &refs_moved, main), base), HeadProof::Moved);
        let failed = Err(AppError::Glab("down".into()));
        assert_eq!(read(&failed, base), HeadProof::Unproven);
        assert_eq!(read(&mr("null", "", "null"), base), HeadProof::Unproven);
    }

    // The three shape tests below assert header/rename/`+++` lines that match
    // shapes scripts/diff-split.test.mjs decodes; the forged-LF test relies on
    // diff-split.ts's C_ESCAPES decoding instead.

    #[test]
    fn quotes_non_ascii_names_as_octal_bytes() {
        let c = GlabChange {
            old_path: "src/modified-caf\u{e9}.txt".into(),
            new_path: "src/modified-caf\u{e9}.txt".into(),
            new_file: false,
            deleted_file: false,
            diff: "@@ -1 +1 @@\n-old\n+new\n".into(),
            ..Default::default()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git \"a/src/modified-caf\\303\\251.txt\" \"b/src/modified-caf\\303\\251.txt\"\n\
             --- \"a/src/modified-caf\\303\\251.txt\"\n\
             +++ \"b/src/modified-caf\\303\\251.txt\"\n\
             @@ -1 +1 @@\n-old\n+new\n",
        );
    }

    #[test]
    fn quotes_a_non_ascii_deletion_on_both_header_sides() {
        let c = GlabChange {
            old_path: "src/caf\u{e9}.txt".into(),
            new_path: "src/caf\u{e9}.txt".into(),
            new_file: false,
            deleted_file: true,
            diff: "@@ -1 +0,0 @@\n-removed\n".into(),
            ..Default::default()
        };
        let out = reconstruct_file_diff(&c);
        assert!(out.starts_with(
            "diff --git \"a/src/caf\\303\\251.txt\" \"b/src/caf\\303\\251.txt\"\n\
             deleted file mode 100644\n\
             --- \"a/src/caf\\303\\251.txt\"\n+++ /dev/null\n"
        ));
    }

    #[test]
    fn quotes_each_side_of_a_rename_independently() {
        let c = GlabChange {
            old_path: "old3.txt".into(),
            new_path: "\"escaped\".txt".into(),
            new_file: false,
            deleted_file: false,
            diff: "@@ -1 +1 @@\n-a\n+b\n".into(),
            ..Default::default()
        };
        let out = reconstruct_file_diff(&c);
        assert!(out.starts_with(
            "diff --git a/old3.txt \"b/\\\"escaped\\\".txt\"\n\
             --- a/old3.txt\n+++ \"b/\\\"escaped\\\".txt\"\n"
        ));
    }

    #[test]
    fn a_line_feed_in_a_path_cannot_forge_diff_structure() {
        let forged = "evil\n+++ b/ok.txt\ndiff --git a/ok.txt b/ok.txt";
        let c = GlabChange {
            old_path: forged.into(),
            new_path: forged.into(),
            new_file: false,
            deleted_file: true,
            diff: "@@ -1 +0,0 @@\n-bye\n".into(),
            ..Default::default()
        };
        let out = reconstruct_file_diff(&c);
        let quoted = "evil\\n+++ b/ok.txt\\ndiff --git a/ok.txt b/ok.txt";
        assert!(out.starts_with(&format!(
            "diff --git \"a/{quoted}\" \"b/{quoted}\"\ndeleted file mode 100644\n\
             --- \"a/{quoted}\"\n+++ /dev/null\n"
        )));
        assert_eq!(
            out.lines().filter(|l| l.starts_with("diff --git ")).count(),
            1
        );
        assert_eq!(out.lines().filter(|l| l.starts_with("+++ ")).count(), 1);
    }

    // Four header-only literals below are shared verbatim with
    // scripts/forge-diff-headers.test.mjs, which classifies them: the rename, the
    // mode-only change, the `.gitkeep` new empty file and the control-byte rename.
    // Keep both sides in step.

    /// A change whose server answered both suppression flags false, the only case
    /// where an empty `diff` reads as header-only.
    fn answered() -> GlabChange {
        GlabChange {
            collapsed: Some(false),
            too_large: Some(false),
            ..Default::default()
        }
    }

    #[test]
    fn renames_without_hunks_as_a_header_only_section() {
        let c = GlabChange {
            old_path: "old3.txt".into(),
            new_path: "\"escaped\".txt".into(),
            renamed_file: true,
            a_mode: "100644".into(),
            b_mode: "100644".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git a/old3.txt \"b/\\\"escaped\\\".txt\"\n\
             rename from old3.txt\n\
             rename to \"\\\"escaped\\\".txt\"\n",
        );
    }

    #[test]
    fn writes_a_mode_only_change_as_a_header_only_section() {
        let c = GlabChange {
            old_path: "bin/run.sh".into(),
            new_path: "bin/run.sh".into(),
            a_mode: "100644".into(),
            b_mode: "100755".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git a/bin/run.sh b/bin/run.sh\nold mode 100644\nnew mode 100755\n",
        );
    }

    #[test]
    fn writes_a_new_empty_file_as_a_header_only_section() {
        let c = GlabChange {
            old_path: ".gitkeep".into(),
            new_path: ".gitkeep".into(),
            new_file: true,
            a_mode: "0".into(),
            b_mode: "100644".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git a/.gitkeep b/.gitkeep\nnew file mode 100644\n",
        );
    }

    #[test]
    fn takes_new_and_deleted_modes_from_their_side_when_valid() {
        let added = GlabChange {
            old_path: "run.sh".into(),
            new_path: "run.sh".into(),
            new_file: true,
            a_mode: "0".into(),
            b_mode: "100755".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&added),
            "diff --git a/run.sh b/run.sh\nnew file mode 100755\n",
        );
        let deleted = GlabChange {
            old_path: "gone".into(),
            new_path: "gone".into(),
            deleted_file: true,
            a_mode: "0".into(),
            b_mode: "0".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&deleted),
            "diff --git a/gone b/gone\ndeleted file mode 100644\n",
        );
    }

    #[test]
    fn writes_a_mode_delta_riding_a_rename_in_git_order() {
        let c = GlabChange {
            old_path: "a.sh".into(),
            new_path: "b.sh".into(),
            renamed_file: true,
            a_mode: "100644".into(),
            b_mode: "100755".into(),
            diff: "@@ -1 +1 @@\n-a\n+b\n".into(),
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git a/a.sh b/b.sh\nold mode 100644\nnew mode 100755\n\
             rename from a.sh\nrename to b.sh\n\
             --- a/a.sh\n+++ b/b.sh\n@@ -1 +1 @@\n-a\n+b\n",
        );
    }

    #[test]
    fn writes_no_mode_lines_for_equal_or_malformed_modes() {
        for (a, b) in [
            ("100644", "100644"),
            ("0", "100755"),
            ("", "100755"),
            ("100644", "10075x"),
            ("100644", "1007550"),
            ("100644", "100755\n"),
        ] {
            let c = GlabChange {
                old_path: "f.txt".into(),
                new_path: "f.txt".into(),
                a_mode: a.into(),
                b_mode: b.into(),
                diff: "@@ -1 +1 @@\n-a\n+b\n".into(),
                ..answered()
            };
            assert_eq!(
                reconstruct_file_diff(&c),
                "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n",
                "modes {a:?} -> {b:?}",
            );
        }
    }

    /// An empty `diff` claims a header-only change only when both flags answered
    /// false; a set flag or an unknown (absent or null) one keeps this shape.
    #[test]
    fn a_suppressed_diff_keeps_the_header_and_body_shape() {
        let flags = [Some(true), Some(false), None];
        let pairs = flags
            .iter()
            .flat_map(|&c| flags.iter().map(move |&t| (c, t)));
        for (collapsed, too_large) in pairs.filter(|&p| p != (Some(false), Some(false))) {
            let c = GlabChange {
                old_path: "old.bin".into(),
                new_path: "new.bin".into(),
                renamed_file: true,
                a_mode: "100644".into(),
                b_mode: "100755".into(),
                collapsed,
                too_large,
                ..answered()
            };
            assert_eq!(
                reconstruct_file_diff(&c),
                "diff --git a/old.bin b/new.bin\n--- a/old.bin\n+++ b/new.bin\n\n",
                "collapsed {collapsed:?}, too_large {too_large:?}",
            );
        }
    }

    #[test]
    fn hostile_names_on_rename_lines_stay_quoted() {
        let c = GlabChange {
            old_path: "src/mixed.txt".into(),
            new_path: "src/mixed\rname.txt".into(),
            renamed_file: true,
            ..answered()
        };
        assert_eq!(
            reconstruct_file_diff(&c),
            "diff --git a/src/mixed.txt \"b/src/mixed\\rname.txt\"\n\
             rename from src/mixed.txt\n\
             rename to \"src/mixed\\rname.txt\"\n",
        );
        let forged = "evil\n+++ b/ok.txt\ndiff --git a/ok.txt b/ok.txt";
        let c = GlabChange {
            old_path: "plain.txt".into(),
            new_path: forged.into(),
            renamed_file: true,
            ..answered()
        };
        let out = reconstruct_file_diff(&c);
        let quoted = "evil\\n+++ b/ok.txt\\ndiff --git a/ok.txt b/ok.txt";
        assert!(out.ends_with(&format!("rename to \"{quoted}\"\n")));
        assert_eq!(
            out.lines().filter(|l| l.starts_with("diff --git ")).count(),
            1
        );
        assert_eq!(out.lines().filter(|l| l.starts_with("+++ ")).count(), 0);
    }

    #[test]
    fn deserializes_rename_mode_and_suppression_flags_tolerating_null() {
        let c: GlabChange = serde_json::from_str(
            r#"{"old_path":"a","new_path":"b","renamed_file":true,"a_mode":"100644",
                "b_mode":null,"collapsed":null,"too_large":true,"diff":""}"#,
        )
        .unwrap();
        assert!(c.renamed_file);
        assert_eq!((c.collapsed, c.too_large), (None, Some(true)));
        assert_eq!((c.a_mode.as_str(), c.b_mode.as_str()), ("100644", ""));
        // gitlab.com sends both flags on every /changes entry (measured); a server
        // that omits them, and the other new fields, must still parse.
        let bare: GlabChange =
            serde_json::from_str(r#"{"old_path":"a","new_path":"a","diff":""}"#).unwrap();
        assert!(!bare.renamed_file);
        assert_eq!((bare.collapsed, bare.too_large), (None, None));
        assert!(bare.a_mode.is_empty() && bare.b_mode.is_empty());
        let answered: GlabChange = serde_json::from_str(
            r#"{"old_path":"a","new_path":"a","collapsed":false,"too_large":false,"diff":""}"#,
        )
        .unwrap();
        assert_eq!(
            (answered.collapsed, answered.too_large),
            (Some(false), Some(false))
        );
    }

    #[test]
    fn encodes_nested_project_path() {
        assert_eq!(encode_project("group/sub/repo"), "group%2Fsub%2Frepo");
    }

    #[test]
    fn encodes_query_significant_chars_in_a_branch_ref() {
        // The plain branch name survives; `/` and query-significant chars encode so
        // `glab api`'s verbatim query can't be corrupted/split.
        assert_eq!(
            encode_query_value("feature/dark-mode"),
            "feature%2Fdark-mode"
        );
        assert_eq!(encode_query_value("fix_bug.v2"), "fix_bug.v2");
        assert_eq!(encode_query_value("a&b=c#d"), "a%26b%3Dc%23d");
    }

    // Sample JSON below mirrors the real `glab api projects` shape (validated live).
    #[test]
    fn maps_glab_project_to_neutral_repo() {
        let json = r#"{
            "name": "cli",
            "path_with_namespace": "gitlab-org/cli",
            "description": "The GitLab CLI",
            "visibility": "public",
            "archived": false,
            "http_url_to_repo": "https://gitlab.com/gitlab-org/cli.git",
            "ssh_url_to_repo": "git@gitlab.com:gitlab-org/cli.git",
            "last_activity_at": "2026-06-29T22:54:01Z",
            "namespace": { "full_path": "gitlab-org" },
            "forked_from_project": null
        }"#;
        let r = from_glab_project(serde_json::from_str(json).unwrap());
        assert_eq!(r.full_name, "gitlab-org/cli");
        assert_eq!(r.owner, "gitlab-org");
        assert_eq!(r.name, "cli");
        assert!(!r.private && !r.archived && !r.fork);
        assert_eq!(r.clone_url, "https://gitlab.com/gitlab-org/cli.git");
        assert_eq!(r.ssh_url, "git@gitlab.com:gitlab-org/cli.git");
        assert_eq!(r.pushed_at.as_deref(), Some("2026-06-29T22:54:01Z"));
    }

    #[test]
    fn detects_private_and_fork() {
        let json = r#"{
            "name": "x", "path_with_namespace": "me/x",
            "visibility": "private", "archived": true,
            "http_url_to_repo": "h", "ssh_url_to_repo": "s",
            "namespace": { "full_path": "me" },
            "forked_from_project": { "id": 1 }
        }"#;
        let r = from_glab_project(serde_json::from_str(json).unwrap());
        assert!(r.private && r.archived && r.fork);
    }

    // Sample JSON below mirrors the real `glab api …/releases` shape (validated live).
    #[test]
    fn maps_glab_release_to_neutral_info() {
        let json = r#"{
            "tag_name": "v1.0.0",
            "name": "v1.0.0 — stable",
            "description": "First **stable** release.",
            "released_at": "2026-06-30T07:06:16.417Z",
            "created_at": "2026-06-30T07:06:16.417Z",
            "upcoming_release": false,
            "author": { "username": "theBGuy" },
            "assets": { "links": [] },
            "_links": { "self": "https://gitlab.com/g/r/-/releases/v1.0.0" }
        }"#;
        let r: GlabRelease = serde_json::from_str(json).unwrap();
        let info = release_info(&r, true);
        assert_eq!(info.tag_name, "v1.0.0");
        assert_eq!(info.name, "v1.0.0 — stable");
        // GitLab has neither draft nor prerelease releases.
        assert!(!info.is_draft && !info.is_prerelease);
        assert!(info.is_latest);
        assert_eq!(info.published_at, "2026-06-30T07:06:16.417Z");
    }

    #[test]
    fn release_detail_maps_description_url_and_asset_links() {
        let json = r#"{
            "tag_name": "v1.0.0",
            "name": "v1.0.0",
            "description": "Body text",
            "released_at": "2026-06-30T07:06:16.417Z",
            "created_at": "2026-06-30T07:00:00Z",
            "upcoming_release": false,
            "author": { "username": "theBGuy" },
            "assets": { "links": [
                { "id": 1, "name": "Release notes (README)", "url": "https://x/u", "direct_asset_url": "https://x/direct", "link_type": "other" }
            ] },
            "_links": { "self": "https://gitlab.com/g/r/-/releases/v1.0.0" }
        }"#;
        let d = release_details(serde_json::from_str(json).unwrap());
        assert_eq!(d.body, "Body text");
        assert_eq!(d.author, "theBGuy");
        assert_eq!(d.url, "https://gitlab.com/g/r/-/releases/v1.0.0");
        assert!(!d.is_draft && !d.is_prerelease);
        assert_eq!(d.published_at, "2026-06-30T07:06:16.417Z");
        assert_eq!(d.assets.len(), 1);
        assert_eq!(d.assets[0].name, "Release notes (README)");
        // Asset links have no size/downloads; the direct asset URL is preferred.
        assert_eq!(d.assets[0].size, 0);
        assert_eq!(d.assets[0].download_count, 0);
        assert_eq!(d.assets[0].url, "https://x/direct");
    }

    #[test]
    fn release_tolerates_null_description_and_missing_links() {
        // No description / assets / `_links`: GitLab sends `null` for the body, which
        // `null_to_default` must absorb (same trap as the issue parse).
        let json = r#"{
            "tag_name": "v0.1.0",
            "name": "",
            "description": null,
            "released_at": "2026-06-30T00:00:00Z",
            "upcoming_release": false
        }"#;
        let d = release_details(serde_json::from_str(json).unwrap());
        assert_eq!(d.tag_name, "v0.1.0");
        assert_eq!(d.body, "");
        assert_eq!(d.url, "");
        assert!(d.assets.is_empty());
        // Falls back to released_at for the publish time.
        assert_eq!(d.published_at, "2026-06-30T00:00:00Z");
    }

    #[test]
    fn newest_non_upcoming_release_is_marked_latest() {
        // The list comes back released_at-desc; an upcoming (scheduled) release can
        // sit at the top but must NOT be "latest" — the first non-upcoming is.
        let mk = |tag: &str, upcoming: bool| -> GlabRelease {
            serde_json::from_str(&format!(
                r#"{{ "tag_name": "{tag}", "name": "{tag}", "released_at": "2026-06-30T00:00:00Z", "upcoming_release": {upcoming} }}"#
            ))
            .unwrap()
        };
        let list = vec![
            mk("v2.0.0-next", true),
            mk("v1.1.0", false),
            mk("v1.0.0", false),
        ];
        let infos = releases_to_infos(&list);
        assert!(!infos[0].is_latest, "an upcoming release is never latest");
        assert!(infos[1].is_latest, "the newest published release is latest");
        assert!(!infos[2].is_latest);
    }

    #[test]
    fn pipeline_variable_keys_reject_invalid_env_names() {
        // Env-var names only: no punctuation, no space, no leading digit.
        assert!(valid_pipeline_variable_key("DEPLOY_ENV"));
        assert!(valid_pipeline_variable_key("_private"));
        assert!(valid_pipeline_variable_key("key2"));
        assert!(!valid_pipeline_variable_key(""));
        assert!(!valid_pipeline_variable_key("has:colon"));
        assert!(!valid_pipeline_variable_key("has space"));
        assert!(!valid_pipeline_variable_key("2leading"));
        assert!(!valid_pipeline_variable_key("-flag"));
    }

    #[test]
    fn mr_changes_parse_assignees_present_null_and_missing() {
        // GitLab sends `assignees: []` normally, but nullable collections must
        // tolerate an explicit `null` (the null_to_default trap) and absence.
        let base = r#""iid": 1, "web_url": "u", "title": "t", "target_branch": "main",
            "source_branch": "f", "state": "opened""#;
        let with = format!(
            r#"{{ {base}, "assignees": [ {{ "username": "alice" }}, {{ "username": "bob" }} ] }}"#
        );
        let mr: GlabMrChanges = serde_json::from_str(&with).unwrap();
        let names: Vec<String> = mr.assignees.into_iter().map(|a| a.username).collect();
        assert_eq!(names, vec!["alice", "bob"]);

        let with_null = format!(r#"{{ {base}, "assignees": null }}"#);
        let mr: GlabMrChanges = serde_json::from_str(&with_null).unwrap();
        assert!(mr.assignees.is_empty());

        let missing = format!("{{ {base} }}");
        let mr: GlabMrChanges = serde_json::from_str(&missing).unwrap();
        assert!(mr.assignees.is_empty());
    }

    #[test]
    fn mr_changes_delete_source_branch_reads_only_booleans() {
        // A non-boolean flag reads as unknown and never fails the detail parse.
        let base = r#""iid": 1, "web_url": "u", "title": "t", "target_branch": "main",
            "source_branch": "f", "state": "opened""#;
        let read = |field: &str| {
            let mr: GlabMrChanges = serde_json::from_str(&format!("{{ {base}{field} }}"))
                .unwrap_or_else(|e| panic!("{field}: {e}"));
            delete_flag(mr.force_remove_source_branch.as_ref())
        };
        assert_eq!(read(r#", "force_remove_source_branch": true"#), Some(true));
        assert_eq!(
            read(r#", "force_remove_source_branch": false"#),
            Some(false)
        );
        assert_eq!(read(r#", "force_remove_source_branch": null"#), None);
        assert_eq!(read(""), None);
        for odd in [r#""yes""#, "1", "{}"] {
            assert_eq!(
                read(&format!(r#", "force_remove_source_branch": {odd}"#)),
                None
            );
        }
    }

    #[test]
    fn mr_poll_state_maps_locked_to_open() {
        // `locked` is a transient mid-merge state — the poll must treat it as OPEN,
        // NOT closed (map_mr_state maps it to MERGING for the detail view, but firing a
        // spurious "closed" notification while GitLab locks the MR to merge is wrong).
        assert_eq!(map_mr_poll_state("opened"), "OPEN");
        assert_eq!(map_mr_poll_state("locked"), "OPEN");
        assert_eq!(map_mr_poll_state("merged"), "MERGED");
        assert_eq!(map_mr_poll_state("closed"), "CLOSED");
        // An unrecognized state is uppercased, never silently dropped.
        assert_eq!(map_mr_poll_state("weird"), "WEIRD");
    }

    #[test]
    fn poll_mr_maps_full_sha_author_and_empty_rollups() {
        let json = r#"{
            "iid": 42,
            "web_url": "https://gitlab.com/g/r/-/merge_requests/42",
            "title": "Add feature",
            "state": "opened",
            "draft": true,
            "sha": "0123456789abcdef0123456789abcdef01234567",
            "author": { "username": "theBGuy" },
            "created_at": "2026-01-02T03:04:05Z"
        }"#;
        let info = from_glab_poll_mr(serde_json::from_str(json).unwrap());
        assert_eq!(info.number, 42);
        assert_eq!(info.state, "OPEN");
        assert!(info.is_draft);
        // Author = username (matches ForgeStatus.login for GitLab, so `mine` matches).
        assert_eq!(info.author, "theBGuy");
        // Full 40-char head OID drives pr-sync.
        assert_eq!(info.head_sha, "0123456789abcdef0123456789abcdef01234567");
        // The list carries neither an approval decision nor a check rollup (v1 limit).
        assert_eq!(info.review_decision, "");
        assert_eq!(info.checks_state, "");
        // Open time rides through for the missed-open catch-up's recency window.
        assert_eq!(info.created_at, "2026-01-02T03:04:05Z");
    }

    #[test]
    fn poll_mr_tolerates_null_sha_and_missing_author() {
        // A null `sha` (null_to_default) and an absent author must not sink the parse.
        let json = r#"{
            "iid": 7,
            "web_url": "u",
            "title": "t",
            "state": "merged",
            "sha": null
        }"#;
        let info = from_glab_poll_mr(serde_json::from_str(json).unwrap());
        assert_eq!(info.number, 7);
        assert_eq!(info.state, "MERGED");
        assert!(!info.is_draft);
        assert_eq!(info.author, "");
        assert_eq!(info.head_sha, "");
        // Absent `created_at` defaults to "" (the frontend fails closed on it).
        assert_eq!(info.created_at, "");
    }

    #[test]
    fn release_published_at_falls_back_to_created_at() {
        let r: GlabRelease = serde_json::from_str(
            r#"{ "tag_name": "v1", "name": "v1", "created_at": "2026-01-01T00:00:00Z" }"#,
        )
        .unwrap();
        assert_eq!(release_published_at(&r), "2026-01-01T00:00:00Z");
    }

    #[test]
    fn request_changes_envelope_parses_all_three_outcomes() {
        // Success, a mutation-level error (inside `data`), and a top-level GraphQL
        // error (bad query / auth / license) — all shapes seen live.
        let ok = r#"{"data":{"mergeRequestRequestChanges":{"errors":[]}}}"#;
        let env: GlabGqlRequestChangesEnvelope = serde_json::from_str(ok).unwrap();
        assert!(env.errors.is_empty());
        assert!(env.data.unwrap().request_changes.unwrap().errors.is_empty());

        let refused =
            r#"{"data":{"mergeRequestRequestChanges":{"errors":["Reviewer not found"]}}}"#;
        let env: GlabGqlRequestChangesEnvelope = serde_json::from_str(refused).unwrap();
        assert_eq!(
            env.data.unwrap().request_changes.unwrap().errors,
            vec!["Reviewer not found"]
        );

        let top = r#"{"errors":[{"message":"syntax error"}],"data":null}"#;
        let env: GlabGqlRequestChangesEnvelope = serde_json::from_str(top).unwrap();
        assert_eq!(env.errors.len(), 1);
        assert!(env.data.is_none());
    }

    #[test]
    fn awards_map_tally_and_round_trip() {
        // The GitHub-8 map both ways; anything else drops from the tally (GitLab
        // allows the full emoji palette — those stay visible on GitLab itself).
        for (award, content) in [
            ("thumbsup", "THUMBS_UP"),
            ("thumbsdown", "THUMBS_DOWN"),
            ("smile", "LAUGH"),
            ("confused", "CONFUSED"),
            ("heart", "HEART"),
            ("tada", "HOORAY"),
            ("rocket", "ROCKET"),
            ("eyes", "EYES"),
        ] {
            assert_eq!(award_to_reaction(award), Some(content));
            assert_eq!(reaction_to_award(content).unwrap(), award);
        }
        assert_eq!(award_to_reaction("bowtie"), None);
        assert!(reaction_to_award("SPARKLES").is_err());

        let awards: Vec<GlabAward> = serde_json::from_str(
            r#"[
                { "id": 1, "name": "thumbsup", "user": { "username": "alice" } },
                { "id": 2, "name": "thumbsup", "user": { "username": "me" } },
                { "id": 3, "name": "bowtie", "user": { "username": "me" } },
                { "id": 4, "name": "rocket", "user": { "username": "bob" } }
            ]"#,
        )
        .unwrap();
        let tally = tally_awards(awards, "me");
        assert_eq!(tally.len(), 2);
        let thumbs = tally.iter().find(|r| r.content == "THUMBS_UP").unwrap();
        assert_eq!(thumbs.count, 2);
        assert!(thumbs.viewer_reacted);
        let rocket = tally.iter().find(|r| r.content == "ROCKET").unwrap();
        assert_eq!(rocket.count, 1);
        assert!(!rocket.viewer_reacted);
    }

    #[test]
    fn award_gql_envelope_maps_notes_by_numeric_gid_tail() {
        // The live shape: note ids are gids; system notes and award-less notes
        // stay out of the comments map; currentUser drives viewer_reacted.
        let json = r#"{"data":{
            "currentUser":{"username":"me"},
            "project":{"mergeRequest":{
                "awardEmoji":{"nodes":[{"name":"heart","user":{"username":"me"}}]},
                "notes":{"nodes":[
                    {"id":"gid://gitlab/Note/111","system":false,
                     "awardEmoji":{"nodes":[{"name":"eyes","user":{"username":"bob"}}]}},
                    {"id":"gid://gitlab/Note/222","system":true,
                     "awardEmoji":{"nodes":[{"name":"eyes","user":{"username":"bob"}}]}},
                    {"id":"gid://gitlab/Note/333","system":false,
                     "awardEmoji":{"nodes":[]}}
                ]}
            }}
        }}"#;
        let env: GqlAwardEnvelope = serde_json::from_str(json).unwrap();
        let data = env.data.unwrap();
        assert_eq!(data.current_user.unwrap().username, "me");
        let mr = data.project.unwrap().merge_request.unwrap();
        assert_eq!(mr.award_emoji.as_ref().unwrap().nodes.len(), 1);
        let notes = mr.notes.unwrap().nodes;
        assert_eq!(notes.len(), 3);
        assert_eq!(gid_tail(&notes[0].id), "111");
        assert!(notes[1].system);
    }

    #[test]
    fn reviewers_parse_states_and_tolerate_missing_user() {
        // The reviewers endpoint nests full user payloads; `state` is the
        // per-reviewer review state (requested_changes drives the pressed UI).
        let json = r#"[
            { "user": { "id": 7, "username": "alice", "name": "Alice" }, "state": "requested_changes" },
            { "user": { "id": 9, "username": "bob" }, "state": "unreviewed" },
            { "state": "approved" }
        ]"#;
        let reviewers: Vec<GlabReviewer> = serde_json::from_str(json).unwrap();
        assert_eq!(reviewers.len(), 3);
        assert_eq!(reviewers[0].state, "requested_changes");
        assert_eq!(reviewers[0].user.as_ref().unwrap().id, 7);
        assert!(reviewers[2].user.is_none());
    }

    #[test]
    fn maps_protected_branch_from_live_shape() {
        // The exact object captured live from gitlab.com Free tier.
        let json = r#"{"id":267905477,"name":"main","push_access_levels":[{"id":325719801,"access_level":40,"access_level_description":"Maintainers","deploy_key_id":null,"user_id":null,"group_id":null}],"merge_access_levels":[{"id":290254592,"access_level":40,"access_level_description":"Maintainers","user_id":null,"group_id":null}],"allow_force_push":false,"unprotect_access_levels":[],"code_owner_approval_required":false,"inherited":false}"#;
        let pb: GlabProtectedBranch = serde_json::from_str(json).unwrap();
        let mapped = map_protected_branch(pb);
        assert_eq!(mapped.id, "267905477");
        assert_eq!(mapped.name, "main");
        assert_eq!(mapped.push_levels.len(), 1);
        assert_eq!(mapped.push_levels[0].access_level, 40);
        assert_eq!(mapped.push_levels[0].description, "Maintainers");
        assert_eq!(mapped.merge_levels.len(), 1);
        assert_eq!(mapped.merge_levels[0].access_level, 40);
        assert_eq!(mapped.merge_levels[0].description, "Maintainers");
        assert!(!mapped.allow_force_push);
        assert!(!mapped.inherited);
    }

    #[test]
    fn protected_branch_tolerates_null_and_missing_fields() {
        // GitLab nulls scalars rather than omitting them; missing collections/bools
        // must fall back to defaults so a single quirk doesn't sink the whole parse.
        let json = r#"{"id":1,"name":"main","push_access_levels":[],"allow_force_push":null}"#;
        let pb: GlabProtectedBranch = serde_json::from_str(json).unwrap();
        let mapped = map_protected_branch(pb);
        assert!(!mapped.allow_force_push);
        assert!(!mapped.inherited);
        assert!(mapped.merge_levels.is_empty());
    }

    #[tokio::test]
    async fn create_protected_branch_rejects_bad_access_level() {
        // The guard returns early, before any glab spawn or network access.
        let err = create_protected_branch("/repo", "main", 20, 40, false)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn protected_branch_ops_reject_blank_name() {
        let err = create_protected_branch("/repo", "   ", 40, 40, false)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)));
        let err = update_protected_branch("/repo", "", false)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)));
        let err = delete_protected_branch("/repo", "  ").await.unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)));
    }

    #[test]
    fn maps_time_stats_with_null_human_fields() {
        // The exact live shape after setting an estimate with no spent time:
        // human_total_time_spent is null, which must map onto "".
        let json = r#"{
            "time_estimate": 10800,
            "total_time_spent": 0,
            "human_time_estimate": "3h",
            "human_total_time_spent": null
        }"#;
        let s = from_glab_time_stats(serde_json::from_str(json).unwrap());
        assert_eq!(s.time_estimate, 10800);
        assert_eq!(s.total_time_spent, 0);
        assert_eq!(s.human_time_estimate, "3h");
        assert_eq!(s.human_total_time_spent, "");
    }

    #[test]
    fn maps_time_stats_all_zero_nulls_both_human_fields() {
        // A freshly reset target: both human fields null → "".
        let json = r#"{
            "time_estimate": 0,
            "total_time_spent": 0,
            "human_time_estimate": null,
            "human_total_time_spent": null
        }"#;
        let s = from_glab_time_stats(serde_json::from_str(json).unwrap());
        assert_eq!(s.human_time_estimate, "");
        assert_eq!(s.human_total_time_spent, "");
    }

    #[test]
    fn time_write_endpoint_routes_set_vs_reset() {
        // A real duration hits the set/add endpoint…
        assert_eq!(
            time_write_endpoint(TimeWrite::Estimate, Some("3h")),
            "time_estimate"
        );
        assert_eq!(
            time_write_endpoint(TimeWrite::Spent, Some("45m")),
            "add_spent_time"
        );
        // …negative durations are still real durations (server-validated).
        assert_eq!(
            time_write_endpoint(TimeWrite::Spent, Some("-15m")),
            "add_spent_time"
        );
        // None or blank/whitespace-only routes to the reset endpoint.
        assert_eq!(
            time_write_endpoint(TimeWrite::Estimate, None),
            "reset_time_estimate"
        );
        assert_eq!(
            time_write_endpoint(TimeWrite::Estimate, Some("")),
            "reset_time_estimate"
        );
        assert_eq!(
            time_write_endpoint(TimeWrite::Spent, Some("   ")),
            "reset_spent_time"
        );
    }

    #[test]
    fn maps_linked_issue_to_neutral() {
        // The live shape: a full issue object augmented with issue_link_id + link_type.
        let json = r#"{
            "issue_link_id": 812,
            "iid": 4,
            "title": "Related crash on startup",
            "state": "opened",
            "link_type": "relates_to",
            "web_url": "https://gitlab.com/g/r/-/issues/4"
        }"#;
        let l = from_glab_linked_issue(serde_json::from_str(json).unwrap());
        // issue_link_id serialized as a STRING (repo id-over-IPC rule).
        assert_eq!(l.link_id, "812");
        assert_eq!(l.number, 4);
        assert_eq!(l.title, "Related crash on startup");
        // opened → OPEN.
        assert_eq!(l.state, "OPEN");
        assert_eq!(l.link_type, "relates_to");
        assert_eq!(l.web_url, "https://gitlab.com/g/r/-/issues/4");
    }

    #[test]
    fn linked_issue_maps_closed_state() {
        let json = r#"{
            "issue_link_id": 900,
            "iid": 9,
            "title": "Fixed elsewhere",
            "state": "closed",
            "link_type": "relates_to",
            "web_url": "https://gitlab.com/g/r/-/issues/9"
        }"#;
        let l = from_glab_linked_issue(serde_json::from_str(json).unwrap());
        // closed → CLOSED.
        assert_eq!(l.state, "CLOSED");
    }

    // ── Multi-line range: parser refs, line_code, and read-side fallback ──────────

    #[test]
    fn diff_line_refs_new_file_added_lines() {
        // A brand-new file: `@@ -0,0 +1,6 @@`, only `+` lines. old never advances,
        // so line 2 ⇒ (0, 2) and line 4 ⇒ (0, 4) — GitLab's `_0_N` semantics.
        let diff = "@@ -0,0 +1,6 @@\n+one\n+two\n+three\n+four\n+five\n+six\n";
        assert_eq!(gl_diff_line_refs(diff, "new", 2), Some((0, 2)));
        assert_eq!(gl_diff_line_refs(diff, "new", 4), Some((0, 4)));
        // Line 1 is the hunk's first `+` line ⇒ (0, 1).
        assert_eq!(gl_diff_line_refs(diff, "new", 1), Some((0, 1)));
    }

    #[test]
    fn diff_line_refs_mixed_hunk_context_add_remove() {
        // A mixed hunk: context advances both counters, `-` advances old only,
        // `+` advances new only.
        let diff = "@@ -10,4 +10,4 @@\n ctx\n-gone\n+new\n a\n b\n";
        // New-side line 11 is the `+new` line ⇒ (12, 11) (old counter is 12 there).
        assert_eq!(gl_diff_line_refs(diff, "new", 11), Some((12, 11)));
        // New-side context line 12 ⇒ (12, 12).
        assert_eq!(gl_diff_line_refs(diff, "new", 12), Some((12, 12)));
        // Old-side line 11 is the removed `-gone` line ⇒ (11, 11).
        assert_eq!(gl_diff_line_refs(diff, "old", 11), Some((11, 11)));
        // Old-side context line 10 ⇒ (10, 10).
        assert_eq!(gl_diff_line_refs(diff, "old", 10), Some((10, 10)));
    }

    #[test]
    fn diff_line_refs_multi_hunk() {
        // Two hunks; a line only resolvable in the second hunk.
        let diff = "@@ -1,2 +1,2 @@\n a\n b\n@@ -50,2 +50,3 @@\n c\n+added\n d\n";
        // New line 51 is the `+added` line in the second hunk ⇒ (51, 51).
        assert_eq!(gl_diff_line_refs(diff, "new", 51), Some((51, 51)));
        // New line 2 is `b` in the first hunk ⇒ (2, 2).
        assert_eq!(gl_diff_line_refs(diff, "new", 2), Some((2, 2)));
    }

    #[test]
    fn diff_line_refs_skips_no_newline_marker() {
        // The `\ No newline at end of file` marker must not advance any counter.
        let diff = "@@ -0,0 +1,2 @@\n+first\n+second\n\\ No newline at end of file\n";
        assert_eq!(gl_diff_line_refs(diff, "new", 2), Some((0, 2)));
        // Nothing past line 2 exists.
        assert_eq!(gl_diff_line_refs(diff, "new", 3), None);
    }

    #[test]
    fn diff_line_refs_function_context_heading_with_arrow() {
        // The hunk carries a git function-context heading containing a `->` return
        // type. The `->` token must NOT clobber the old range start (it lives past the
        // closing `@@`). Line 41 (the `+` line) must still resolve — with a line_code.
        let diff = "@@ -40,3 +40,4 @@ fn foo() -> Result<T> {\n ctx\n+added\n more\n";
        // Walk from (40,40): " ctx" → (40,40), advance both → (41,41); "+added"
        // new=41 → (41,41). The `->` in the heading must not have broken the range.
        assert_eq!(gl_diff_line_refs(diff, "new", 41), Some((41, 41)));
        assert_eq!(gl_diff_line_refs(diff, "new", 40), Some((40, 40)));
    }

    #[test]
    fn diff_line_refs_heading_with_trailing_signed_number() {
        // A heading ending in a `+N`/`-N` token must NOT overwrite the real range
        // starts. Range starts stay 1/1; the heading's "+5"/"-3" are ignored.
        let plus = "@@ -1,2 +1,2 @@ label +5 items\n a\n b\n";
        assert_eq!(gl_diff_line_refs(plus, "new", 2), Some((2, 2)));
        assert_eq!(gl_diff_line_refs(plus, "old", 1), Some((1, 1)));
        let minus = "@@ -1,2 +1,2 @@ heading -3\n a\n b\n";
        assert_eq!(gl_diff_line_refs(minus, "new", 2), Some((2, 2)));
        assert_eq!(gl_diff_line_refs(minus, "old", 1), Some((1, 1)));
    }

    #[test]
    fn diff_line_refs_heading_with_literal_double_at() {
        // A Ruby-style `@@var` in the section heading, AFTER the closing `@@`. The
        // first-`@@`-cut isolates the true range; the second `@@` is untrusted text.
        let diff = "@@ -5,2 +5,3 @@ def m; @@count += 1\n ctx\n+new\n tail\n";
        // From (5,5): " ctx" → (5,5), advance both → (6,6); "+new" new=6 → (6,6). The
        // literal `@@` in the heading must not have confused the range parse.
        assert_eq!(gl_diff_line_refs(diff, "new", 6), Some((6, 6)));
        assert_eq!(gl_diff_line_refs(diff, "new", 5), Some((5, 5)));
    }

    #[test]
    fn parse_hunk_header_ignores_untrusted_heading() {
        // Direct unit coverage of the range/heading split (input is the text AFTER the
        // leading `@@`, as `gl_diff_line_refs` passes it).
        assert_eq!(
            parse_hunk_header(" -40,3 +40,4 @@ fn f() -> T"),
            Some((40, 40))
        );
        assert_eq!(parse_hunk_header(" -1,2 +1,2 @@ x +5"), Some((1, 1)));
        assert_eq!(parse_hunk_header(" -5,2 +5,3 @@ @@count"), Some((5, 5)));
        // A malformed range (no `+` start) is still None.
        assert_eq!(parse_hunk_header(" -1,2 @@ heading"), None);
    }

    #[test]
    fn diff_line_refs_line_not_in_diff_is_none() {
        let diff = "@@ -0,0 +1,2 @@\n+a\n+b\n";
        assert_eq!(gl_diff_line_refs(diff, "new", 99), None);
        assert_eq!(gl_diff_line_refs(diff, "old", 1), None);
        // Empty diff (unresolvable file) ⇒ None for any line → line_code-less fallback.
        assert_eq!(gl_diff_line_refs("", "new", 1), None);
    }

    #[test]
    fn line_code_matches_gitlab_new_file_shape() {
        // sha1_hex(file_path)_<old>_<new>; the sha1 of "a.txt" is stable and known.
        let code = gl_line_code("a.txt", 0, 2);
        assert!(code.ends_with("_0_2"), "code = {code}");
        // 40 hex chars + "_0_2".
        let sha = code.trim_end_matches("_0_2");
        assert_eq!(sha.len(), 40);
        assert!(sha.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn build_line_range_carries_line_code_and_type() {
        // A new-file range 2..=4: both refs carry type="new", the explicit new_line,
        // and a line_code resolved from the diff.
        let diff = "@@ -0,0 +1,6 @@\n+1\n+2\n+3\n+4\n+5\n+6\n";
        let range = gl_build_line_range(diff, "a.txt", "new", 2, 4);
        let start = &range["start"];
        let end = &range["end"];
        assert_eq!(start["type"], "new");
        assert_eq!(start["new_line"], 2);
        assert!(start["line_code"].as_str().unwrap().ends_with("_0_2"));
        assert_eq!(end["type"], "new");
        assert_eq!(end["new_line"], 4);
        assert!(end["line_code"].as_str().unwrap().ends_with("_0_4"));
    }

    #[test]
    fn build_line_range_falls_back_without_line_code() {
        // Unresolvable file (empty diff): refs keep type + line but NO line_code — the
        // accepted fallback form; a post must never fail over line_code.
        let range = gl_build_line_range("", "missing.txt", "old", 3, 5);
        let start = &range["start"];
        assert_eq!(start["type"], "old");
        assert_eq!(start["old_line"], 3);
        assert!(start.get("line_code").is_none());
        assert_eq!(range["end"]["old_line"], 5);
        assert!(range["end"].get("line_code").is_none());
    }

    #[test]
    fn range_ref_line_prefers_explicit_field_then_line_code() {
        // Explicit new_line wins on the new side.
        let explicit = GlabLineRangeRef {
            new_line: Some(7),
            old_line: None,
            line_code: Some("abc123_0_9".into()),
            ref_type: Some("new".into()),
        };
        assert_eq!(gl_range_ref_line(&explicit, "new"), Some(7));

        // line_code-only: parse the trailing `_<old>_<new>` — new side ⇒ new part.
        let code_only = GlabLineRangeRef {
            new_line: None,
            old_line: None,
            line_code: Some("deadbeef_4_11".into()),
            ref_type: Some("new".into()),
        };
        assert_eq!(gl_range_ref_line(&code_only, "new"), Some(11));
        // Old side of the same ref ⇒ the old part.
        assert_eq!(gl_range_ref_line(&code_only, "old"), Some(4));

        // Garbage line_code (no numeric tail) ⇒ None.
        let garbage = GlabLineRangeRef {
            new_line: None,
            old_line: None,
            line_code: Some("not-a-code".into()),
            ref_type: None,
        };
        assert_eq!(gl_range_ref_line(&garbage, "new"), None);
        // A bare `_1_2` (empty sha prefix) is rejected.
        let no_prefix = GlabLineRangeRef {
            new_line: None,
            old_line: None,
            line_code: Some("_1_2".into()),
            ref_type: None,
        };
        assert_eq!(gl_range_ref_line(&no_prefix, "new"), None);

        // Absent everything ⇒ None.
        let empty = GlabLineRangeRef::default();
        assert_eq!(gl_range_ref_line(&empty, "new"), None);
        assert_eq!(gl_range_ref_line(&empty, "old"), None);
    }

    #[test]
    fn file_diff_matches_by_side_path() {
        let changes = vec![GlabChange {
            old_path: "old_name.rs".into(),
            new_path: "new_name.rs".into(),
            new_file: false,
            deleted_file: false,
            diff: "@@ -1 +1 @@\n-a\n+b\n".into(),
            ..Default::default()
        }];
        // New side matches on new_path; old side on old_path.
        assert!(gl_file_diff(&changes, "new_name.rs", "new").is_some());
        assert!(gl_file_diff(&changes, "old_name.rs", "old").is_some());
        // Cross-side lookups miss (new_path on the old side, etc.).
        assert!(gl_file_diff(&changes, "new_name.rs", "old").is_none());
        assert!(gl_file_diff(&changes, "absent.rs", "new").is_none());
    }

    #[test]
    fn write_access_from_level_maps_push_triage_and_role() {
        let role = |level| write_access_from_level(level).2;
        assert_eq!(
            write_access_from_level(50),
            (true, true, Some("owner".into()))
        );
        assert_eq!(
            write_access_from_level(40),
            (true, true, Some("maintainer".into()))
        );
        assert_eq!(
            write_access_from_level(30),
            (true, true, Some("developer".into()))
        );
        // Reporter can't push but DOES manage issue/MR metadata.
        assert_eq!(
            write_access_from_level(20),
            (false, true, Some("reporter".into()))
        );
        assert_eq!(
            write_access_from_level(10),
            (false, false, Some("guest".into()))
        );
        // No membership resolved at all is an affirmative "no" on both axes.
        assert_eq!(write_access_from_level(0), (false, false, None));
        // Levels the app doesn't name (5 = minimal access) stay unlabeled.
        assert_eq!(role(5), None);
        assert_eq!(role(35), None);
    }

    #[test]
    fn write_access_fields_treat_an_unanswered_fallback_as_a_floor() {
        let fields = |level, ambiguous: Option<&str>| {
            let a = write_access_fields(level, ambiguous.map(str::to_string));
            (a.can_push, a.can_triage, a.role, a.repo, a.unknown_reason)
        };
        // Developer already clears both bars, so an unanswered fallback is moot.
        assert_eq!(
            fields(30, Some("502 Bad Gateway")),
            (Some(true), Some(true), Some("developer".into()), None, None)
        );
        // Reporter clears triage but not push: only the unmet axis — and the
        // label, which the floor can understate — goes unknown, with the reason.
        assert_eq!(
            fields(20, Some("502 Bad Gateway")),
            (None, Some(true), None, None, Some("502 Bad Gateway".into()))
        );
        // Nothing resolved and no answer from the fallback: both axes unknown.
        assert_eq!(
            fields(0, Some("502 Bad Gateway")),
            (None, None, None, None, Some("502 Bad Gateway".into()))
        );
        // An answered fallback (404 = not a member) is an affirmative "no".
        assert_eq!(
            fields(0, None),
            (Some(false), Some(false), None, None, None)
        );
    }

    #[test]
    fn fork_entry_from_project_maps_gitlab_fields() {
        let item = serde_json::json!({
            "path_with_namespace": "group/sub/hello",
            "web_url": "https://gitlab.com/group/sub/hello",
            "last_activity_at": "2026-08-24T09:15:00.000Z",
            "star_count": 4,
            "visibility": "public",
            "default_branch": "main"
        });
        let e = fork_entry_from_project(&item).expect("parses a well-formed fork");
        assert_eq!(e.full_name, "group/sub/hello");
        assert_eq!(e.web_url, "https://gitlab.com/group/sub/hello");
        assert_eq!(e.active_at.as_deref(), Some("2026-08-24T09:15:00.000Z"));
        assert_eq!(e.stars, Some(4));
        assert!(!e.is_private);
        assert_eq!(e.default_branch.as_deref(), Some("main"));
        // `internal` is members-only, so it locks like `private` does.
        let internal = serde_json::json!({
            "path_with_namespace": "group/internal",
            "visibility": "internal"
        });
        assert!(fork_entry_from_project(&internal).unwrap().is_private);
        let private = serde_json::json!({
            "path_with_namespace": "group/private",
            "visibility": "private"
        });
        assert!(fork_entry_from_project(&private).unwrap().is_private);
        // An unreadable visibility locks rather than claiming public.
        let unknown = serde_json::json!({ "path_with_namespace": "group/unknown" });
        let e = fork_entry_from_project(&unknown).unwrap();
        assert!(e.is_private);
        assert_eq!(e.stars, None);
        assert_eq!(e.active_at, None);
        // A malformed entry is skipped, never fatal.
        assert!(fork_entry_from_project(&serde_json::json!({ "web_url": "x" })).is_none());
        assert!(
            fork_entry_from_project(&serde_json::json!({ "path_with_namespace": "" })).is_none()
        );
    }
}

#[cfg(test)]
mod checkout_source_tests {
    use super::*;
    use crate::git::pr_checkout::{FetchFrom, SourceRef};

    /// The source fetches the MR's own head ref from origin, whatever the fork-ness.
    #[test]
    fn mr_checkout_source_fetches_the_merge_request_head() {
        let mr_head = |r: &SourceRef| matches!(r, SourceRef::MergeRequestHead(7));
        for (fork, owner) in [(false, None), (true, Some("grp/sub/proj".to_string()))] {
            let src = mr_checkout_source_from("feat".into(), fork, owner.clone(), 7);
            assert!(mr_head(&src.source_ref), "fork {fork}");
            assert!(matches!(src.from, FetchFrom::Remote("origin")));
            assert_eq!((src.fork, src.same_repo, src.owner), (fork, !fork, owner));
        }
        // The pin rejects the other namespaces.
        assert!(!mr_head(&SourceRef::PullHead(7)));
        assert!(!mr_head(&SourceRef::Branch("feat".into())));
    }

    /// Equal ids are same-project; a fork looks its owner up; a nulled source id is an
    /// ownerless fork that still fetches the MR head and lands on the bare name.
    #[test]
    fn mr_fork_routing_reads_a_null_source_as_an_ownerless_fork() {
        assert_eq!(mr_fork_routing(Some(9), 9), (false, None));
        assert_eq!(mr_fork_routing(Some(3), 9), (true, Some(3)));
        assert_eq!(mr_fork_routing(None, 9), (true, None));
        let body = r#"{"source_branch":"feat","source_project_id":null,"target_project_id":9}"#;
        let (head, source, target) = mr_checkout_fields(body).unwrap();
        let (fork, lookup) = mr_fork_routing(source, target);
        assert_eq!(lookup, None);
        let src = mr_checkout_source_from(head, fork, None, 7);
        assert!(matches!(src.source_ref, SourceRef::MergeRequestHead(7)));
        assert!(matches!(src.from, FetchFrom::Remote("origin")));
        assert_eq!((src.fork, src.same_repo, src.owner), (true, false, None));
        assert_eq!(
            crate::git::pr_checkout::pr_local_branch_name(&src.head, src.fork, None),
            "feat"
        );
    }

    #[test]
    fn mr_checkout_fields_need_branch_and_both_project_ids() {
        let ok = r#"{"source_branch":" feat ","source_project_id":3,"target_project_id":9}"#;
        assert_eq!(
            mr_checkout_fields(ok).unwrap(),
            ("feat".to_string(), Some(3), 9)
        );
        // A deleted fork's nulled source id reads as unknown; the key itself must exist.
        let gone = r#"{"source_branch":"feat","source_project_id":null,"target_project_id":9}"#;
        assert_eq!(
            mr_checkout_fields(gone).unwrap(),
            ("feat".to_string(), None, 9)
        );
        for body in [
            r#"{"source_branch":"","source_project_id":1,"target_project_id":1}"#,
            r#"{"source_branch":"   ","source_project_id":1,"target_project_id":1}"#,
            r#"{"source_project_id":1,"target_project_id":1}"#,
            r#"{"source_branch":"feat","target_project_id":1}"#,
            r#"{"source_branch":"feat","source_project_id":1}"#,
            r#"{"source_branch":"feat","source_project_id":1,"target_project_id":null}"#,
            r#"{"source_branch":"feat","source_project_id":"1","target_project_id":1}"#,
            r#"{"source_branch":"feat","source_project_id":1,"target_project_id":"1"}"#,
            r#"{"source_branch":"feat","source_project_id":-1,"target_project_id":1}"#,
            "not json",
        ] {
            let err = mr_checkout_fields(body).expect_err(body);
            assert!(
                err.to_string()
                    .starts_with("Couldn't read the merge request's branch from GitLab."),
                "{body}: {err}"
            );
            assert!(matches!(err, AppError::Glab(_)), "{body}");
        }
    }

    #[test]
    fn source_project_owner_reads_only_404_as_ownerless() {
        assert_eq!(
            source_project_owner(0, r#"{"path_with_namespace":"grp/sub/p"}"#, "").unwrap(),
            Some("grp/sub/p".to_string())
        );
        for stdout in [
            r#"{"path_with_namespace":"  "}"#,
            r#"{"path_with_namespace":null}"#,
            "{}",
            "garbage",
        ] {
            let err = source_project_owner(0, stdout, "").expect_err(stdout);
            assert!(matches!(err, AppError::Glab(_)), "{stdout}");
        }
        assert_eq!(source_project_owner(1, "", "404 Not Found").unwrap(), None);
        for stderr in ["429 Too Many Requests", "could not resolve host"] {
            let err = source_project_owner(1, "", stderr).expect_err(stderr);
            assert!(matches!(err, AppError::Glab(_)), "{stderr}");
            assert!(err.to_string().contains(stderr), "{err}");
        }
    }
}
