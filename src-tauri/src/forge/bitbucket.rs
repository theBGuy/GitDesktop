//! The Bitbucket Cloud [`Forge`](super::Forge) implementation, over direct HTTPS
//! (`api.bitbucket.org/2.0`) via the [`http`](super::http) layer. Like the GitLab impl,
//! every read maps Bitbucket's JSON onto the SAME neutral models the GitHub panels
//! render, so the frontend stays provider-agnostic. Absent by PLATFORM limitation:
//! issues (the native tracker is deleted platform-wide 2026-08-20) and
//! reactions/labels/milestones (Cloud has none).
//!
//! Auth is HTTP Basic (`{atlassian_account_email}:{api_token}`) for the REST API — app
//! passwords are dead — with the token in the OS keyring under `forge/bitbucket.org/*`.
//! git-over-HTTPS is the exception: it needs the literal `x-bitbucket-api-token-auth`
//! sentinel username (NOT the email) plus the same token, seeded into git's credential
//! store on STDIN by [`seed_git_credential`].
//!
//! Pagination default: one page at the endpoint's max `pagelen`, no `next`-following
//! (the PR-list endpoint caps at 50; repos/pipelines allow 100). Readers that DO follow
//! `next` go through [`bb_paginate`], or walk inline when they need a different failure
//! posture; [`BB_MAX_PAGES`] bounds them except the Failed two-stream walker, which
//! is bounded by page depth as stated at [`run_page`]. Other readers state their bound locally.

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{DateTime, FixedOffset};
use serde::{Deserialize, Serialize};
use tauri_plugin_http::reqwest;

use crate::error::{AppError, AppResult};
use crate::forge::encode_query_value;
use crate::forge::gitlab::{delete_flag, null_to_default};
use crate::forge::http::{
    self, BbCredentials, BbOpKind, BB_API_BASE, BB_HOST, KEY_DISPLAY_NAME, KEY_EMAIL, KEY_TOKEN,
    KEY_USERNAME,
};
use crate::forge::model::{
    namespace_set, Capabilities, CompletedReviewerOut, ForgeForkActivity, ForgeForkEntry,
    ForgeForkResult, ForgeRepo, ForgeRepoList, ForgeSearchList, ForgeSearchRepo, ForgeStatus,
    ForgeTimelineEventOut, ForgeUserList, ForgeUserRef, Implemented, Provider,
};
use crate::forge::my_work::{
    merge_legs, normalize_updated_at, MyWorkItem, MyWorkLeg, MyWorkPage, MyWorkReviewState,
    MY_WORK_LIMIT,
};
use crate::forge::Forge;
use crate::forge::{
    cap_readme, paren_parts, validate_owner, validate_repo_name, LandedWrite, FORK_LIST_CAP,
    FORK_POLL_ATTEMPTS, FORK_POLL_DELAY, README_CANDIDATES,
};
use crate::github::actions::{CiRunPage, RunActor, RunDetail, RunFilters, RunJob, WorkflowRun};
use crate::github::pr::{
    comments_or_unknown, read_or_unknown, ApprovalState, CommitCommentOut, DraftCommentIn,
    PrAuthor, PrCiRefIn, PrCiStatus, PrCommitOut, PrDetails, PrFileOut, PrHeadRef, PrInfo,
    PrListLabel, PrMergeability, PrPollInfo, PrRef, PrThreadOut, ReviewSubmitOut, ReviewThreadOut,
    ReviewThreadsOut,
};

/// Whether this process has SUCCESSFULLY seeded git's credential store this session
/// (the seed persists in the OS store, so re-seeding every op is wasteful). Set only
/// AFTER `git credential approve` exits 0 — a failed attempt leaves it false so a
/// later op retries. Re-armed by `reset_credential_seed` when the stored token
/// changes. See [`seed_git_credential`].
static CREDENTIAL_SEEDED: AtomicBool = AtomicBool::new(false);
/// Serializes concurrent seed attempts so the first ops of a session (e.g. fetches
/// on two repos at once) don't race: losers WAIT here until the winner's seed lands,
/// instead of proceeding unauthenticated into their git op.
static CREDENTIAL_SEED_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Failed-step logs can run to many MB; keep the tail (failures land at the end).
const CI_RUN_LOG_CAP: usize = 200_000;
/// Tighter per-step cap (a step log is also fed to the AI debugger).
const CI_STEP_LOG_CAP: usize = 60_000;
/// Cap the PR diff like the gh/gitlab paths so a pathological PR can't blow up the viewer.
const PR_DIFF_CAP: usize = 2_000_000;

/// Bitbucket Cloud, over HTTPS. Carries the repo's host (always `bitbucket.org` for
/// Cloud; Bitbucket Server is out of scope).
pub struct BitbucketForge {
    host: String,
}

impl BitbucketForge {
    pub fn new(host: String) -> Self {
        Self { host }
    }
}

// ── Status ────────────────────────────────────────────────────────────────────

/// Assemble the neutral status from the Bitbucket probes. Pure (testable), mirroring
/// `gitlab_status`: `installed` = a token is stored, `authenticated` = the `/user`
/// probe succeeded, `login` = the resolved username/display name, `repo` = the
/// workspace/slug from the origin remote (filled regardless of auth).
fn bitbucket_status(
    installed: bool,
    authenticated: bool,
    host: &str,
    repo: Option<String>,
    login: Option<String>,
) -> ForgeStatus {
    ForgeStatus {
        provider: Some(Provider::Bitbucket),
        installed,
        authenticated,
        repo,
        host: Some(host.to_string()),
        login,
        capabilities: Capabilities::for_provider(Provider::Bitbucket),
        implemented: Implemented::for_provider(Provider::Bitbucket),
        probe_error: None,
        reset_at: None,
    }
}

impl Forge for BitbucketForge {
    async fn status(&self, repo_path: &str) -> AppResult<ForgeStatus> {
        // The workspace/slug from the origin remote — filled regardless of auth,
        // mirroring GitLab (a recognized-but-signed-out repo still shows its slug).
        let repo = workspace_slug(repo_path)
            .await
            .ok()
            .map(|(w, s)| format!("{w}/{s}"));
        let account = account_status(&self.host).await?;
        Ok(ForgeStatus { repo, ..account })
    }
}

/// What [`account_status`] returns when no token is stored: not installed, no login.
pub(crate) fn no_token_status(host: &str) -> ForgeStatus {
    bitbucket_status(false, false, host, None, None)
}

/// The stored account's half of [`BitbucketForge::status`], with `repo` unset.
/// Bitbucket Cloud keeps one account for every repo, so the background tick probes
/// it once and shares the verdict across the batch.
pub(crate) async fn account_status(host: &str) -> AppResult<ForgeStatus> {
    // No token stored → installed:false and NO network call at all.
    let creds = match http::load_credentials().await {
        Ok(c) => c,
        Err(AppError::BitbucketNotConfigured) => return Ok(no_token_status(host)),
        Err(e) => return Err(e),
    };

    // Token present. Probe `/user`; a success authenticates and yields the login,
    // else the stored username labels the account.
    let (authenticated, login) =
        bitbucket_auth_outcome(http::bb_get_classified(&creds, "user").await)?;
    let login = match login {
        Some(login) => Some(login),
        None => read_stored_username().await,
    };
    Ok(bitbucket_status(true, authenticated, host, None, login))
}

/// `(authenticated, login)` from the `/user` probe, on `bitbucket_health`'s ladder.
/// A probe that never got an answer (the classified read errs only on transport) or
/// got a 5xx rejects: react-query keeps the last good status on a rejection, where
/// `false` would tell the user to reconnect a token nothing disproved. A 403 is a
/// valid scope-limited token; a 401 and a 429 read false (a rate limit is session
/// health's to report). A 2xx body that isn't a user also rejects, since unreadable
/// bytes prove nothing about the token; a parsed user without a name leaves the login
/// to the caller's stored-username fallback.
fn bitbucket_auth_outcome(probe: AppResult<(u16, String)>) -> AppResult<(bool, Option<String>)> {
    let (status, body) = probe.map_err(|e| {
        AppError::Bitbucket(format!(
            "Couldn't reach Bitbucket to check the sign-in.\n{e}"
        ))
    })?;
    match status {
        200..=299 => {
            let user = serde_json::from_str::<BbUser>(&body).map_err(|e| {
                http::bb_unreadable("user", format!("could not parse Bitbucket user: {e}"))
            })?;
            Ok((true, user.username.or(user.display_name)))
        }
        403 => Ok((true, None)),
        500..=599 => Err(AppError::Bitbucket(format!(
            "Couldn't reach Bitbucket to check the sign-in.\n{}",
            http::bb_error_detail(status, &body, BbOpKind::Read)
        ))),
        _ => Ok((false, None)),
    }
}

/// The workspace + repo slug (`{workspace}/{slug}`) from the repo's origin remote.
pub(super) async fn workspace_slug(repo_path: &str) -> AppResult<(String, String)> {
    let url =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await?;
    let path = crate::forge::remote_path(&url).ok_or_else(|| {
        AppError::Bitbucket(
            "could not determine the Bitbucket repository from the origin remote".into(),
        )
    })?;
    // Bitbucket repo paths are exactly `workspace/slug` (no nested groups).
    let mut parts = path.splitn(2, '/');
    match (parts.next(), parts.next()) {
        // A `.` or `..` part would resolve away in the request URL and read another API path.
        (Some(w), Some(s))
            if !w.is_empty()
                && !s.is_empty()
                && !matches!(w, "." | "..")
                && !matches!(s, "." | "..") =>
        {
            Ok((w.to_string(), s.to_string()))
        }
        _ => Err(AppError::Bitbucket(format!(
            "unexpected Bitbucket repository path: {path}"
        ))),
    }
}

/// Read the stored username from the keyring (best-effort, no network).
async fn read_stored_username() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::read_forge_secret(BB_HOST, KEY_USERNAME)
            .ok()
            .flatten()
    })
    .await
    .ok()
    .flatten()
    .filter(|s| !s.is_empty())
}

// ── Account commands (set / clear / read) ──────────────────────────────────────

/// The account info returned to the frontend after connecting (or when reading the
/// stored account). The TOKEN is never included — it stays in the keyring only.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BbAccountInfo {
    pub email: String,
    pub username: Option<String>,
    pub display_name: Option<String>,
}

/// A Bitbucket user (`/2.0/user`, or an embedded author object). For other users
/// `username` is absent (privacy) — only the authenticated self carries it, so the
/// stable cross-user identity is `uuid` (braced, present on every user object).
#[derive(Deserialize)]
struct BbUser {
    /// The braced account UUID (`{…}`) — the ONE identity field present on both the
    /// self object and other users' participant objects, so it's what reconciles the
    /// viewer against a PR participant.
    #[serde(default)]
    uuid: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    nickname: Option<String>,
    /// `links.avatar.href` — the profile image, for the reviewer picker. Present on
    /// the unfielded single-PR GET and default-reviewers; the workspace-members read
    /// requests it explicitly (its `fields=` filter would otherwise omit it).
    #[serde(default)]
    links: Option<BbUserLinks>,
}

#[derive(Deserialize)]
struct BbUserLinks {
    #[serde(default)]
    avatar: Option<BbUserLink>,
}

#[derive(Deserialize)]
struct BbUserLink {
    #[serde(default)]
    href: String,
}

/// Connect a Bitbucket account: validate the creds via `GET /2.0/user` BEFORE
/// persisting anything (a pre-mutation guard — nothing is written if validation
/// fails), then store email/token/username in the keyring and return the account
/// info (never the token). The error distinguishes a network failure from a 401
/// invalid-token ([`http::bb_error_detail`] with `BbOpKind::Read` special-cases 401).
pub async fn set_account(email: &str, token: &str) -> AppResult<BbAccountInfo> {
    let email = email.trim().to_string();
    let token = token.trim().to_string();
    if email.is_empty() || token.is_empty() {
        return Err(AppError::InvalidArgument(
            "an email and API token are both required".into(),
        ));
    }
    // Validate with the provided creds (not the stored ones) before writing.
    let creds = BbCredentials {
        email: email.clone(),
        token: token.clone(),
    };
    let user: BbUser = http::bb_get_json(&creds, "user", "user", BbOpKind::Read).await?;
    let username = user.username.clone();
    let display_name = user.display_name.clone();

    // Validated — persist all entries (blocking keyring writes off-thread).
    let (kr_email, kr_token, kr_username, kr_display_name) = (
        email.clone(),
        token.clone(),
        username.clone(),
        display_name.clone(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        crate::secrets::set_forge_secret(BB_HOST, KEY_EMAIL, &kr_email)?;
        crate::secrets::set_forge_secret(BB_HOST, KEY_TOKEN, &kr_token)?;
        // Store the username too (drives the signed-out `login` label); clear a
        // stale one if the account has no username.
        match &kr_username {
            Some(u) if !u.is_empty() => crate::secrets::set_forge_secret(BB_HOST, KEY_USERNAME, u)?,
            _ => crate::secrets::delete_forge_secret(BB_HOST, KEY_USERNAME)?,
        }
        // Persist the display name too (so `account()` can surface it after a
        // restart); clear a stale one when the account has none.
        match &kr_display_name {
            Some(d) if !d.is_empty() => {
                crate::secrets::set_forge_secret(BB_HOST, KEY_DISPLAY_NAME, d)?
            }
            _ => crate::secrets::delete_forge_secret(BB_HOST, KEY_DISPLAY_NAME)?,
        }
        Ok::<_, AppError>(())
    })
    .await
    .map_err(|e| AppError::Bitbucket(format!("keyring task failed: {e}")))??;

    // The stored token changed — drop the cached credential and re-arm the seed
    // latch so the next load reads the new token and the next git op re-seeds.
    // Taken UNDER the seed lock: once we hold it, no seed is in flight, so an
    // old-token seed that raced this connect has fully finished — our reset then
    // guarantees the next op re-seeds (upserting the store entry with the NEW
    // token) instead of fast-pathing on the stale latch.
    {
        let _seed_guard = CREDENTIAL_SEED_LOCK.lock().await;
        http::invalidate_credential_cache();
        reset_credential_seed();
    }

    Ok(BbAccountInfo {
        email,
        username,
        display_name,
    })
}

/// Disconnect the Bitbucket account — delete all keyring entries (a missing
/// entry is tolerated).
pub async fn clear_account() -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::delete_forge_secret(BB_HOST, KEY_EMAIL)?;
        crate::secrets::delete_forge_secret(BB_HOST, KEY_TOKEN)?;
        crate::secrets::delete_forge_secret(BB_HOST, KEY_USERNAME)?;
        crate::secrets::delete_forge_secret(BB_HOST, KEY_DISPLAY_NAME)?;
        Ok::<_, AppError>(())
    })
    .await
    .map_err(|e| AppError::Bitbucket(format!("keyring task failed: {e}")))??;
    // Drop the cached credential, re-arm the seed latch, and evict the seeded entry
    // from git's OS credential store — git's store is SEPARATE from our keyring, so
    // without the eviction a disconnected account keeps authenticating git ops until
    // the token expires. All UNDER the seed lock, so an in-flight seed can't land after
    // us and silently undo the reset + evict.
    let _seed_guard = CREDENTIAL_SEED_LOCK.lock().await;
    http::invalidate_credential_cache();
    reset_credential_seed();
    evict_git_credential().await;
    Ok(())
}

/// The stored account (keyring existence read ONLY — no network). `None` when no
/// token is stored. The token is never returned.
pub async fn account() -> AppResult<Option<BbAccountInfo>> {
    tauri::async_runtime::spawn_blocking(|| {
        let email = crate::secrets::read_forge_secret(BB_HOST, KEY_EMAIL)?;
        let token = crate::secrets::read_forge_secret(BB_HOST, KEY_TOKEN)?;
        let username = crate::secrets::read_forge_secret(BB_HOST, KEY_USERNAME)?;
        let display_name = crate::secrets::read_forge_secret(BB_HOST, KEY_DISPLAY_NAME)?;
        Ok::<_, AppError>(match (email, token) {
            (Some(email), Some(token)) if !email.is_empty() && !token.is_empty() => {
                Some(BbAccountInfo {
                    email,
                    username: username.filter(|u| !u.is_empty()),
                    display_name: display_name.filter(|d| !d.is_empty()),
                })
            }
            _ => None,
        })
    })
    .await
    .map_err(|e| AppError::Bitbucket(format!("keyring task failed: {e}")))?
}

// ── Shared JSON shapes ─────────────────────────────────────────────────────────

/// A Bitbucket link object (`{href}`); many are optional.
#[derive(Deserialize, Default, Clone)]
struct BbLink {
    #[serde(default)]
    href: String,
}

/// A named clone link (`{name: "https"|"ssh", href}`).
#[derive(Deserialize, Default)]
struct BbCloneLink {
    #[serde(default)]
    name: String,
    #[serde(default)]
    href: String,
}

/// A paginated envelope (`{values, next, …}`). `next` is an ABSOLUTE URL to the next
/// page; the readers that follow it go through [`bb_paginate`] or an inline walk under
/// the same bound — the many single-page reads deserialize the envelope and ignore it,
/// per the module's pagination policy.
#[derive(Deserialize)]
pub(super) struct BbPage<T> {
    #[serde(default = "Vec::new")]
    pub(super) values: Vec<T>,
    #[serde(default)]
    pub(super) next: Option<String>,
    /// Total items matching the query, on the endpoints that document one (pipelines
    /// does; several others omit it) — `None` everywhere it's absent.
    #[serde(default)]
    size: Option<u64>,
}

// A derived `Default` would demand `T: Default`, which no item type needs to satisfy.
impl<T> Default for BbPage<T> {
    fn default() -> Self {
        Self {
            values: Vec::new(),
            next: None,
            size: None,
        }
    }
}

/// Page bound shared by every next-following read. The shared walker reports a
/// remaining next page at the cap; callers using the list-only wrapper and inline
/// walkers may still discard that signal.
pub(super) const BB_MAX_PAGES: usize = 5;

/// `pagelen` of the workspace-members walk; with [`BB_MAX_PAGES`] it sets the ceiling
/// the reviewer picker reports.
const BB_MEMBER_PAGE_SIZE: usize = 100;
const BB_MEMBER_CEILING: usize = BB_MAX_PAGES * BB_MEMBER_PAGE_SIZE;

/// The next page's URL, or `None` when there is no page to follow. Three cases stop
/// the walk: an ABSENT `next`, an EMPTY one, and one pointing anywhere but
/// [`BB_API_BASE`] — the last because every request attaches the user's Basic
/// credentials, so a server-supplied URL must never carry them off-host. Pure.
pub(super) fn next_page_url(next: Option<String>) -> Option<String> {
    next.filter(|url| url.starts_with(BB_API_BASE))
}

/// Follow `next` from `first_url`, returning the raw `values` of every page up to
/// [`BB_MAX_PAGES`] in server order. Each `next` is used VERBATIM — it carries the
/// original request's `fields=`/`pagelen=`/trailing-slash form, so rebuilding the URL
/// from a base would silently change the query. A page that fails to fetch or parse
/// aborts the whole read; `what` names the endpoint in that error.
async fn bb_paginate<T: serde::de::DeserializeOwned>(
    creds: &BbCredentials,
    first_url: String,
    what: &str,
) -> AppResult<Vec<T>> {
    bb_paginate_with_truncation(creds, first_url, what)
        .await
        .map(|(rows, _)| rows)
}

async fn bb_paginate_with_truncation<T: serde::de::DeserializeOwned>(
    creds: &BbCredentials,
    first_url: String,
    what: &str,
) -> AppResult<(Vec<T>, bool)> {
    bb_walk_pages(first_url, |url| async move {
        http::bb_get_json::<BbPage<T>>(creds, &url, what, BbOpKind::Read).await
    })
    .await
}

/// Reports unread next pages at the cap or origin boundary exactly, unlike
/// GitLab's full-page heuristic. Followed URLs stay within the authenticated origin.
async fn bb_walk_pages<T, F, Fut>(first_url: String, fetch_page: F) -> AppResult<(Vec<T>, bool)>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<BbPage<T>>>,
{
    let (rows, outcome) = bb_walk_pages_retaining(first_url, fetch_page).await;
    outcome.map(|truncated| (rows, truncated))
}

/// Keep parsed pages alongside the outcome so callers choose whether to retain
/// them on failure. The successful outcome reports unread next pages.
async fn bb_walk_pages_retaining<T, F, Fut>(
    first_url: String,
    mut fetch_page: F,
) -> (Vec<T>, AppResult<bool>)
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<BbPage<T>>>,
{
    let mut url = first_url;
    let mut out: Vec<T> = Vec::new();
    for _ in 0..BB_MAX_PAGES {
        let page = match fetch_page(url).await {
            Ok(page) => page,
            Err(error) => return (out, Err(error)),
        };
        out.extend(page.values);
        let has_next = page.next.as_deref().is_some_and(|next| !next.is_empty());
        match next_page_url(page.next) {
            Some(next) => url = next,
            None => return (out, Ok(has_next)),
        }
    }
    (out, Ok(true))
}

// ── Repository listing (clone browser) ─────────────────────────────────────────

/// The nested `workspace_base` object inside a `/2.0/user/workspaces` membership
/// wrapper (also embedded on a repo object). Only the slug is needed; the base
/// shape carries no `name` field (unlike a full workspace object), so we never
/// depend on one. `#[serde(default)]` tolerates a missing slug (skipped downstream).
#[derive(Deserialize)]
struct BbWorkspace {
    #[serde(default)]
    slug: String,
}

/// One membership entry of `GET /2.0/user/workspaces` (a `workspace_access`
/// wrapper). The `workspace` is optional/tolerant — an entry with no nested
/// workspace or an empty slug is skipped rather than erroring.
#[derive(Deserialize)]
struct BbWorkspaceAccess {
    #[serde(default)]
    workspace: Option<BbWorkspace>,
}

/// The links block on a repo object (clone URLs).
#[derive(Deserialize, Default)]
struct BbRepoLinks {
    #[serde(default, deserialize_with = "null_to_default")]
    clone: Vec<BbCloneLink>,
}

/// A repository as `GET /2.0/repositories/{workspace}` returns it.
#[derive(Deserialize)]
struct BbRepo {
    #[serde(default)]
    name: String,
    #[serde(default)]
    full_name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    is_private: bool,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    updated_on: Option<String>,
    #[serde(default)]
    parent: Option<serde_json::Value>,
    #[serde(default)]
    links: Option<BbRepoLinks>,
    #[serde(default)]
    workspace: Option<BbWorkspace>,
}

fn from_bb_repo(r: BbRepo) -> ForgeRepo {
    let links = r.links.unwrap_or_default();
    let clone_url = links
        .clone
        .iter()
        .find(|c| c.name == "https")
        .map(|c| c.href.clone())
        .unwrap_or_default();
    let ssh_url = links
        .clone
        .iter()
        .find(|c| c.name == "ssh")
        .map(|c| c.href.clone())
        .unwrap_or_default();
    // Owner = the workspace slug; Bitbucket's full_name is already "workspace/slug".
    let owner = r
        .workspace
        .map(|w| w.slug)
        .filter(|s| !s.is_empty())
        .or_else(|| r.full_name.split('/').next().map(str::to_string))
        .unwrap_or_default();
    ForgeRepo {
        full_name: r.full_name,
        owner,
        name: r.name,
        private: r.is_private,
        // Bitbucket Cloud has no repository-archived concept.
        archived: false,
        fork: r.parent.is_some(),
        clone_url,
        ssh_url,
        description: r.description,
        pushed_at: r.updated_on,
    }
}

/// One step of the workspace walk: absorb a fetched page and answer with the next URL
/// to follow, `None` to stop, or an error to abort. Best-effort past the first page —
/// a later page failing costs some namespaces (the Fork gate then fails open on their
/// repos), while page one failing means no workspaces at all, a real error. No I/O, so
/// the fallback is testable without an HTTP seam.
fn best_effort_page_step<T>(
    fetched: AppResult<BbPage<T>>,
    out: &mut Vec<T>,
    is_first_page: bool,
) -> AppResult<Option<String>> {
    match fetched {
        Ok(page) => {
            out.extend(page.values);
            Ok(next_page_url(page.next))
        }
        Err(_) if !is_first_page => Ok(None),
        Err(e) => Err(e),
    }
}

/// The slugs of the workspaces the viewer belongs to (`GET /2.0/user/workspaces`, whose
/// items are `workspace_access` membership wrappers). Follows `next` like `workspaces()`
/// does (Explore search pages through it), but inline rather than via `bb_paginate` so a
/// later page's failure degrades instead of sinking the read: a short workspace list
/// drops a member workspace from `owned_namespaces`, and the Fork gate then fails open
/// on its repos. Bounded at [`BB_MAX_PAGES`] pages, so a member of more workspaces than
/// those pages hold silently loses the excess. Empty/absent slugs are skipped.
async fn workspace_slugs(creds: &BbCredentials) -> AppResult<Vec<String>> {
    let mut accesses: Vec<BbWorkspaceAccess> = Vec::new();
    let mut ws_url = "user/workspaces?pagelen=100".to_string();
    for page in 0..BB_MAX_PAGES {
        let fetched = http::bb_get_json::<BbPage<BbWorkspaceAccess>>(
            creds,
            &ws_url,
            "workspaces",
            BbOpKind::Read,
        )
        .await;
        match best_effort_page_step(fetched, &mut accesses, page == 0)? {
            Some(next) => ws_url = next,
            None => break,
        }
    }
    Ok(accesses
        .into_iter()
        .filter_map(|a| a.workspace.map(|w| w.slug).filter(|s| !s.is_empty()))
        .collect())
}

/// The viewer's owned namespaces for the Fork gate — the workspace slugs alone, with
/// none of `list_repos`' per-workspace repo pages. No `/user` probe either: Bitbucket's
/// namespace set never includes the viewer's username, only workspaces they belong to.
pub async fn owned_namespaces() -> AppResult<Vec<String>> {
    let creds = http::load_credentials().await?;
    Ok(namespace_set(workspace_slugs(&creds).await?))
}

// ── My work (cross-repo inbox) ────────────────────────────────────────────────
//
// Bitbucket has no account-scoped PR feed: `GET /2.0/pullrequests/{user}` is gone
// and the workspace/role listings retired with CHANGE-2770 (see `list_repos`). So
// the inbox is repo-scoped by necessity — it asks each of the user's KNOWN local
// Bitbucket repos, which is why this arm alone takes repo paths.

/// Page size for a My work repo query — Bitbucket's PR-list endpoint caps here.
const BB_MY_WORK_PAGELEN: u32 = 50;

/// How many recents resolve their origin remote at once — the bound on My work's
/// local PRELUDE only; the API legs that follow take [`BB_MY_WORK_CONCURRENCY`].
///
/// The caller hands over every recent repo, and that list is capped at 200
/// (`MAX_RECENT_REPOS`), so an unbounded fan-out is a 200-process storm — on
/// Windows each `git` is a shim plus the real binary. The gated resource here is
/// a SHORT-LIVED LOCAL spawn, not the rate-limited network probe
/// `DISPATCH_PROBE_CONCURRENCY` (4) protects, so this batch is deliberately wider
/// than that precedent: 16 keeps the round count down at the ceiling (13 batches
/// rather than 25 at 8) while holding peak spawns an order of magnitude under the
/// unbounded case.
///
/// This constant IS the guard — a concurrency bound has no seam a unit test can
/// observe, so nothing but this note keeps a later edit from unrolling the batch.
const REPO_RESOLVE_CONCURRENCY: usize = 16;

/// How many repos have their PR page in flight at once.
///
/// Every leg here is an authenticated API call, so the gated resource is the
/// account's REQUEST BUDGET, not a local process: a user with 40 Bitbucket
/// checkouts would otherwise open 40 simultaneous GETs, and the 429s that answers
/// fold into `truncated` — rows quietly missing with nothing on screen to explain
/// them. Sized to the network precedent (`DISPATCH_PROBE_CONCURRENCY`) rather than
/// to [`REPO_RESOLVE_CONCURRENCY`], whose 16 is deliberately wide because its
/// resource is a short-lived local spawn.
///
/// This constant IS the guard — a concurrency bound has no seam a unit test can
/// observe, so nothing but this note keeps a later edit from unrolling the batch.
const BB_MY_WORK_CONCURRENCY: usize = 4;

/// The BBQL filter selecting the viewer's open PRs in one repo. `uuid` is the
/// braced account UUID, escaped for the double-quoted literal like every other
/// BBQL embed; the whole string is percent-encoded by the caller.
fn my_work_query(uuid: &str) -> String {
    let uuid = bbql_escape(uuid);
    format!("state=\"OPEN\" AND (author.uuid=\"{uuid}\" OR reviewers.uuid=\"{uuid}\")")
}

fn my_work_list_path(ws: &str, slug: &str, q_enc: &str) -> String {
    format!(
        "repositories/{}/{}/pullrequests?q={q_enc}&sort=-updated_on&pagelen={BB_MY_WORK_PAGELEN}&fields=%2Bvalues.participants",
        encode_query_value(ws),
        encode_query_value(slug),
    )
}

fn my_work_review_state(raw: &serde_json::Value, uuid: &str) -> MyWorkReviewState {
    use serde_json::Value;
    if raw.pointer("/author/uuid").and_then(Value::as_str) == Some(uuid) {
        return MyWorkReviewState::None;
    }
    let Some(participants) = raw["participants"].as_array() else {
        return MyWorkReviewState::Unknown;
    };
    let Some(reviewer) = participants.iter().find(|entry| {
        entry["role"] == "REVIEWER"
            && entry.pointer("/user/uuid").and_then(Value::as_str) == Some(uuid)
    }) else {
        return MyWorkReviewState::Unknown;
    };
    if reviewer["approved"] == true
        || matches!(
            reviewer["state"].as_str(),
            Some("approved" | "changes_requested")
        )
    {
        MyWorkReviewState::Reviewed
    } else if reviewer.get("state") == Some(&Value::Null) && reviewer["approved"] == false {
        MyWorkReviewState::Requested
    } else {
        MyWorkReviewState::Unknown
    }
}

/// Narrow one raw PR element to a wire item, or `None` when it can't address
/// anything — a record without id, title, web link, or a splittable
/// `workspace/slug` has no usable link, so it is skipped rather than sinking the
/// repo's leg.
fn my_work_item_from_value(raw: &serde_json::Value, uuid: &str) -> Option<MyWorkItem> {
    use serde_json::Value;
    let number = raw.get("id").and_then(Value::as_u64)?;
    let title = raw
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())?
        .to_string();
    let url = raw
        .pointer("/links/html/href")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty())?
        .to_string();
    // The PR's DESTINATION repo is the one it belongs to; a fork's source repo
    // would file the row under someone else's clone.
    let repo_full_name = raw
        .pointer("/destination/repository/full_name")
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty())?
        .to_string();
    // Bitbucket paths are exactly `workspace/slug`, so the first `/` splits them.
    let (owner, name) = repo_full_name.split_once('/')?;
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    let repo_owner = owner.to_string();
    let repo_name = name.to_string();
    Some(MyWorkItem {
        provider: Provider::Bitbucket,
        number,
        title,
        // Bitbucket Cloud's native issue tracker is deleted platform-wide, so
        // every item this arm can produce is a pull request.
        is_pull_request: true,
        review_state: my_work_review_state(raw, uuid),
        is_draft: raw.get("draft").and_then(Value::as_bool).unwrap_or(false),
        repo_full_name,
        repo_owner,
        repo_name,
        host: BB_HOST.to_string(),
        url,
        updated_at: normalize_updated_at(
            raw.get("updated_on")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        // `nickname` is the display handle present on other users' objects too —
        // `username` is self-only (privacy).
        author_login: raw
            .pointer("/author/nickname")
            .and_then(Value::as_str)
            .filter(|l| !l.is_empty())
            .map(str::to_string),
    })
}

/// Every open pull request the signed-in Bitbucket user authored or is a reviewer
/// on, across the local repos in `repo_paths`.
///
/// One page per repo, fetched in bounded batches ([`BB_MY_WORK_CONCURRENCY`]).
/// Best-effort per repo — one erroring doesn't sink the rest, mirroring
/// [`search_repos`] — but a lost repo marks the page `truncated`
/// ([`my_work_column`]) so a partial answer can't read as a complete one, and if
/// EVERY repo fetch fails the last error surfaces rather than a misleading empty
/// inbox. A path whose origin isn't a Bitbucket remote is skipped, never an error:
/// the caller hands over every repo it knows about, whatever forge each one is on.
pub async fn bitbucket_my_work(repo_paths: Vec<String>) -> AppResult<MyWorkPage> {
    // Resolve the repos FIRST: with nothing to ask, the benign empty page must not
    // depend on a keyring read and a `/user` round trip that would answer
    // "not configured" instead.
    //
    // `workspace_slug` parses any origin's path, Bitbucket or not, so the provider
    // gate is what actually keeps a github.com clone from resolving to a plausible
    // (workspace, slug) pair and spending a 404 leg on it.
    //
    // Resolved in BOUNDED batches ([`REPO_RESOLVE_CONCURRENCY`]) — neither
    // serialized nor every recent at once. Each path bottoms out in a
    // `git remote get-url` spawn and `REMOTE_URL_TTL` is 5s, so these reads are
    // cold on open and cold again on every refetch: serializing would charge a
    // git process per recent against the caller's grace budget, while an
    // unbounded fan-out would spawn one per recent simultaneously. The `BTreeSet`
    // dedupes and orders the survivors, so neither batch nor completion order can
    // reach the result.
    let mut pairs: std::collections::BTreeSet<(String, String)> = std::collections::BTreeSet::new();
    for batch in repo_paths.chunks(REPO_RESOLVE_CONCURRENCY) {
        let resolved = crate::forge::futures_join_all(batch.iter().map(|path| async move {
            if !matches!(
                crate::forge::detect_non_github(path).await,
                Some((Provider::Bitbucket, _))
            ) {
                return None;
            }
            workspace_slug(path).await.ok()
        }))
        .await;
        pairs.extend(resolved.into_iter().flatten());
    }
    if pairs.is_empty() {
        return Ok(MyWorkPage::empty());
    }

    let creds = http::load_credentials().await?;
    let viewer: BbUser = http::bb_get_json(&creds, "user", "user", BbOpKind::Read).await?;
    let uuid = viewer
        .uuid
        .filter(|u| !u.is_empty())
        .ok_or_else(|| AppError::Bitbucket("Bitbucket did not report your account id.".into()))?;

    let q_enc = encode_query_value(&my_work_query(&uuid));
    // Batched like the prelude above, for the account's request budget rather than
    // for process count ([`BB_MY_WORK_CONCURRENCY`]). The `BTreeSet`'s order carries
    // into the Vec and batches are consumed in order, so the fold still sees its
    // legs in one deterministic sequence and reports a stable last error.
    let targets: Vec<(String, String)> = pairs.into_iter().collect();
    let mut pages = Vec::with_capacity(targets.len());
    for batch in targets.chunks(BB_MY_WORK_CONCURRENCY) {
        let fetched = crate::forge::futures_join_all(batch.iter().map(|(ws, slug)| {
            let creds = &creds;
            let q_enc = &q_enc;
            async move {
                // `sort=-updated_on` pins the ordering the page cap depends on rather
                // than trusting the endpoint's default, exactly as `poll_prs` does.
                let path = my_work_list_path(ws, slug, q_enc);
                http::bb_get_json::<BbPage<serde_json::Value>>(
                    creds,
                    &path,
                    "pull requests",
                    BbOpKind::Read,
                )
                .await
            }
        }))
        .await;
        pages.extend(fetched);
    }

    my_work_column(&uuid, pages)
}

/// Fold the per-repo pages into the column's one answer. Pure, so the branches
/// are pinned by tests rather than by a live multi-repo account.
///
/// A repo that failed contributes no leg, so the union's own length can never see
/// the loss: without the `truncated` mark, one 404 beside one empty-but-healthy
/// repo would render as a confident "nothing involves you". Mirrors the GitLab
/// arm's host fold — same meaning, one rung down (repo rather than host).
fn my_work_column(
    uuid: &str,
    pages: Vec<AppResult<BbPage<serde_json::Value>>>,
) -> AppResult<MyWorkPage> {
    let mut legs: Vec<MyWorkLeg> = Vec::new();
    let mut any_ok = false;
    let mut last_err: Option<AppError> = None;
    for page in pages {
        match page {
            Ok(page) => {
                any_ok = true;
                legs.push(MyWorkLeg {
                    items: page
                        .values
                        .iter()
                        .filter_map(|row| my_work_item_from_value(row, uuid))
                        .collect(),
                    // One page only, so a `next` is this repo's own truncation.
                    capped: page.next.is_some(),
                });
            }
            Err(e) => last_err = Some(e),
        }
    }
    if !any_ok {
        return Err(last_err.unwrap_or_else(|| {
            http::bb_unreadable(
                "your pull requests",
                "could not read your Bitbucket pull requests".into(),
            )
        }));
    }
    let mut page = merge_legs(legs, MY_WORK_LIMIT);
    page.truncated |= last_err.is_some();
    Ok(page)
}

/// The head branch of ONE pull request, plus the repo that branch lives in.
/// Bitbucket names the source repo inline, so a fork's head is addressable here
/// (unlike the GitLab arm). Absences map to `""` rather than an error — the
/// caller's question is "which repo is this branch on", and "unknown" is a usable
/// answer where a failed call is not.
pub async fn pr_head_ref(repo_path: &str, number: u64) -> AppResult<PrHeadRef> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    let creds = http::load_credentials().await?;
    let path = format!(
        "repositories/{}/{}/pullrequests/{number}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let pr: serde_json::Value =
        http::bb_get_json(&creds, &path, "pull request", BbOpKind::Read).await?;
    let str_at = |p: &str| {
        pr.pointer(p)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    Ok(PrHeadRef {
        head_ref_name: str_at("/source/branch/name"),
        head_repo_full_name: str_at("/source/repository/full_name"),
    })
}

/// The signed-in user's repositories, for the clone browser. Both `GET
/// /2.0/repositories?role=member` AND `GET /2.0/workspaces` were removed (CHANGE-2770,
/// Feb 2026); the replacement is `GET /2.0/user/workspaces` (CHANGE-3022). We walk the
/// viewer's workspaces, then read each one's member repos as a single page at the max
/// `pagelen` (100), sorted `-updated_on`, so repos past 100/workspace drop off.
pub async fn list_repos() -> AppResult<ForgeRepoList> {
    let creds = http::load_credentials().await?;
    let viewer = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok()
        .and_then(|u| u.username.or(u.display_name))
        .unwrap_or_default();

    // Bitbucket has no usable personal-workspace signal (`is_personal` reads false even
    // on it, and the user uuid 404s as a workspace), so "yours" here means a workspace
    // you belong to — these same slugs, which `owner` already carries.
    let slugs = workspace_slugs(&creds).await?;

    let mut repos = Vec::new();
    // Best-effort per workspace (one erroring shouldn't sink the others), but if EVERY
    // fetch fails, surface the last error rather than an empty "no repositories" list.
    // Membership, not fetch success, decides the namespace: a workspace you belong to
    // stays yours even if its repo page errors, and its repos can still reach the gate
    // via Explore search.
    let mut any_ok = false;
    let mut last_err: Option<AppError> = None;
    for slug in &slugs {
        let path = format!(
            "repositories/{}?role=member&sort=-updated_on&pagelen=100",
            encode_query_value(slug)
        );
        match http::bb_get_json::<BbPage<BbRepo>>(&creds, &path, "repositories", BbOpKind::Read)
            .await
        {
            Ok(page) => {
                any_ok = true;
                repos.extend(page.values.into_iter().map(from_bb_repo));
            }
            Err(e) => last_err = Some(e),
        }
    }
    if !slugs.is_empty() && !any_ok {
        // Every workspace fetch failed — return the last error, not an empty Ok.
        return Err(last_err.unwrap_or_else(|| {
            AppError::Bitbucket("could not list Bitbucket repositories".into())
        }));
    }
    Ok(ForgeRepoList {
        viewer,
        owned_namespaces: namespace_set(slugs),
        repos,
    })
}

// ── Pull requests (read) ───────────────────────────────────────────────────────

/// Map Bitbucket's PR state onto the neutral `"OPEN"/"MERGED"/"CLOSED"` the frontend
/// renders (DECLINED and SUPERSEDED both collapse to CLOSED).
fn map_bb_pr_state(state: &str) -> String {
    match state {
        "OPEN" => "OPEN".to_string(),
        "MERGED" => "MERGED".to_string(),
        "DECLINED" | "SUPERSEDED" => "CLOSED".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

/// A PR branch ref (`{branch:{name}, commit:{hash}, repository:{full_name}}`).
#[derive(Deserialize, Default)]
struct BbPrEndpoint {
    #[serde(default)]
    branch: Option<BbBranchRef>,
    /// The endpoint's head commit — its `hash` feeds the per-commit CI-status probe
    /// (Bitbucket has no batch pipeline endpoint). Short hash is fine for `.../statuses`.
    #[serde(default)]
    commit: Option<BbCommitRef>,
    /// The repo this endpoint lives in — differing `full_name`s across source and
    /// destination mark a fork PR.
    #[serde(default)]
    repository: Option<BbRepoRef>,
}

/// The repository stub embedded in a PR endpoint.
#[derive(Deserialize, Default)]
struct BbRepoRef {
    #[serde(default, deserialize_with = "null_to_default")]
    full_name: String,
}

#[derive(Deserialize, Default)]
struct BbBranchRef {
    #[serde(default)]
    name: String,
}

/// The `links.html.href` block shared by PRs, comments, etc.
#[derive(Deserialize, Default)]
struct BbHtmlLinks {
    #[serde(default)]
    html: Option<BbLink>,
}

/// A pull request as the list/detail endpoints return it. The list payload omits
/// reviewers/participants (single-PR GET only); the fields here are the common set.
#[derive(Deserialize)]
struct BbPr {
    #[serde(default)]
    id: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    title: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
    #[serde(default, deserialize_with = "null_to_default")]
    draft: bool,
    #[serde(default)]
    author: Option<BbUser>,
    #[serde(default)]
    source: Option<BbPrEndpoint>,
    #[serde(default)]
    destination: Option<BbPrEndpoint>,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
    /// The reviewer list (present on the unfielded single-PR GET) — feeds the
    /// reviewers picker. Distinct from `participants`, which also includes
    /// commenters/approvers who were never asked to review.
    #[serde(default, deserialize_with = "null_to_default")]
    reviewers: Vec<BbUser>,
    /// The participant list (present on the unfielded single-PR GET). Carries each
    /// participant's approval `state`, so `view_pr` derives completed reviewers without
    /// a second fetch. Wider than `reviewers`: includes commenters/approvers who were
    /// never asked to review.
    #[serde(default, deserialize_with = "null_to_default")]
    participants: Vec<BbParticipant>,
    /// ISO-8601 open time (`created_on`); "" when absent or null.
    #[serde(default, deserialize_with = "null_to_default")]
    created_on: String,
    /// The PR's own "Close source branch" choice. Raw JSON, read through `delete_flag`.
    #[serde(default)]
    close_source_branch: Option<serde_json::Value>,
}

fn view_head_sha(pr: &BbPr) -> &str {
    pr.source
        .as_ref()
        .and_then(|s| s.commit.as_ref())
        .map(|c| c.hash.as_str())
        .unwrap_or_default()
}

/// Best display login for a Bitbucket user: display_name else nickname (other users
/// carry no username — only the authenticated self does).
fn user_login(u: &BbUser) -> String {
    u.display_name
        .clone()
        .or_else(|| u.nickname.clone())
        .or_else(|| u.username.clone())
        .unwrap_or_default()
}

/// The user's avatar URL (`links.avatar.href`), or empty when absent.
fn user_avatar(u: &BbUser) -> String {
    u.links
        .as_ref()
        .and_then(|l| l.avatar.as_ref())
        .map(|a| a.href.clone())
        .unwrap_or_default()
}

/// The endpoint's repository `full_name` (`workspace/slug`), or empty when absent.
fn endpoint_repo(ep: &Option<BbPrEndpoint>) -> String {
    ep.as_ref()
        .and_then(|e| e.repository.as_ref())
        .map(|r| r.full_name.clone())
        .unwrap_or_default()
}

/// A fork PR's source repo differs from its destination; either name absent
/// (an unfielded payload) leaves this false rather than guessing.
fn cross_repo(source: &Option<BbPrEndpoint>, destination: &Option<BbPrEndpoint>) -> bool {
    let (src, dst) = (endpoint_repo(source), endpoint_repo(destination));
    !src.is_empty() && !dst.is_empty() && src != dst
}

/// The source repository's workspace (the `workspace` of `workspace/slug`), or None
/// when the source repo is absent or its name isn't two non-empty halves.
fn head_repo_owner(source: &Option<BbPrEndpoint>) -> Option<String> {
    repo_owner(&endpoint_repo(source))
}

/// The workspace of a `workspace/slug` repository name, or None unless both halves
/// are non-empty.
fn repo_owner(full: &str) -> Option<String> {
    let (owner, slug) = full.trim().split_once('/')?;
    let owner = owner.trim();
    (!owner.is_empty() && !slug.trim().is_empty()).then(|| owner.to_string())
}

/// The refusal for a pull request whose source repository is gone.
fn source_repo_gone() -> AppError {
    AppError::InvalidArgument(
        "The pull request's source repository is no longer available on Bitbucket, so its branch can't be checked out."
            .into(),
    )
}

/// The checkout's slice of a pull request: only its endpoints, every level
/// null-tolerant, so a null in a field the checkout never reads can't fail it.
#[derive(Deserialize)]
struct BbCheckoutPr {
    #[serde(default)]
    source: Option<BbCheckoutEndpoint>,
    #[serde(default)]
    destination: Option<BbCheckoutEndpoint>,
}

#[derive(Deserialize)]
struct BbCheckoutEndpoint {
    #[serde(default)]
    branch: Option<BbCheckoutBranch>,
    #[serde(default)]
    repository: Option<BbRepoRef>,
}

#[derive(Deserialize)]
struct BbCheckoutBranch {
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
}

impl BbCheckoutEndpoint {
    fn repo(ep: &Option<Self>) -> String {
        ep.as_ref()
            .and_then(|e| e.repository.as_ref())
            .map(|r| r.full_name.clone())
            .unwrap_or_default()
    }
}

/// The checkout's fields of a pull request: the trimmed source branch and both
/// endpoint repositories. A missing destination refuses as unreadable, so fork-ness
/// is never defaulted.
fn checkout_fields(pr: &BbCheckoutPr) -> AppResult<(String, String, String)> {
    let what = "the pull request's branch";
    let head = pr
        .source
        .as_ref()
        .and_then(|e| e.branch.as_ref())
        .map(|b| b.name.trim().to_string())
        .unwrap_or_default();
    if head.is_empty() {
        return Err(http::bb_unreadable(
            what,
            "the pull request has no source branch".into(),
        ));
    }
    let (src, dst) = (
        BbCheckoutEndpoint::repo(&pr.source),
        BbCheckoutEndpoint::repo(&pr.destination),
    );
    if src.trim().is_empty() {
        return Err(source_repo_gone());
    }
    if dst.trim().is_empty() {
        return Err(http::bb_unreadable(
            what,
            "the pull request has no destination repository".into(),
        ));
    }
    Ok((head, src, dst))
}

/// A fork's HTTPS clone URL from its repository body, userinfo stripped; only an
/// `https://` URL on bitbucket.org is accepted.
fn fork_clone_url(body: &str) -> AppResult<String> {
    use serde_json::Value;
    let what = "the pull request's source repository";
    let unreadable = |detail: &str| http::bb_unreadable(what, detail.to_string());
    let value: Value = serde_json::from_str(body).map_err(|e| unreadable(&e.to_string()))?;
    let href = value
        .get("links")
        .and_then(|l| l.get("clone"))
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|c| c.get("name").and_then(Value::as_str) == Some("https"))
                .and_then(|c| c.get("href").and_then(Value::as_str))
        })
        .ok_or_else(|| unreadable("the repository has no https clone link"))?;
    let url = strip_https_userinfo(href.trim());
    let https = url
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
    if !https || crate::forge::remote_host(&url).as_deref() != Some(BB_HOST) {
        return Err(unreadable(
            "the clone link isn't an https bitbucket.org URL",
        ));
    }
    // Schemes are case-insensitive (RFC 3986), so it goes out lowercase and no consumer
    // downstream ever meets an uppercase one.
    Ok(format!("https://{}", &url[8..]))
}

/// The native checkout's fresh read of a pull request: its source branch, whether the
/// source repository is the destination, and for a fork the URL to fetch it from.
pub(crate) async fn pr_checkout_source(
    repo_path: &str,
    number: u64,
) -> AppResult<crate::git::pr_checkout::PrCheckoutSource> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    let creds = http::load_credentials().await?;
    let path = format!(
        "repositories/{}/{}/pullrequests/{number}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let pr: BbCheckoutPr = http::bb_get_json(&creds, &path, "pull request", BbOpKind::Read).await?;
    let (head, src, dst) = checkout_fields(&pr)?;
    let fork = src != dst;
    if !fork {
        return Ok(bb_checkout_source(head, None));
    }
    let owner = repo_owner(&src).ok_or_else(|| {
        http::bb_unreadable(
            "the pull request's source repository",
            format!("unreadable repository name {src}"),
        )
    })?;
    let (src_ws, src_slug) = src.trim().split_once('/').unwrap_or_default();
    // A `.` or `..` part would resolve away in the request URL and read another API path.
    if [src_ws.trim(), src_slug.trim()]
        .iter()
        .any(|v| matches!(*v, "." | ".."))
    {
        return Err(http::bb_unreadable(
            "the pull request's source repository",
            format!("unreadable repository name {src}"),
        ));
    }
    let repo = format!(
        "repositories/{}/{}",
        encode_query_value(src_ws.trim()),
        encode_query_value(src_slug.trim()),
    );
    let (status, body) = http::bb_get_text_status(&creds, &repo).await?;
    if status == 404 {
        return Err(source_repo_gone());
    }
    if !(200..300).contains(&status) {
        return Err(http::http_error(status, &body));
    }
    let url = fork_clone_url(&body)?;
    Ok(bb_checkout_source(head, Some((owner, url))))
}

/// A Bitbucket source: the head branch itself, from origin for a same-repo PR or from
/// the fork's `(owner, clone url)`.
fn bb_checkout_source(
    head: String,
    fork: Option<(String, String)>,
) -> crate::git::pr_checkout::PrCheckoutSource {
    use crate::git::pr_checkout::{FetchFrom, PrCheckoutSource, SourceRef};
    let source_ref = SourceRef::Branch(head.clone());
    match fork {
        None => PrCheckoutSource {
            head,
            fork: false,
            same_repo: true,
            owner: None,
            from: FetchFrom::Remote("origin"),
            source_ref,
        },
        Some((owner, url)) => PrCheckoutSource {
            head,
            fork: true,
            same_repo: false,
            owner: Some(owner),
            from: FetchFrom::BitbucketUrl(url),
            source_ref,
        },
    }
}

fn branch_name(ep: &Option<BbPrEndpoint>) -> String {
    ep.as_ref()
        .and_then(|e| e.branch.as_ref())
        .map(|b| b.name.clone())
        .unwrap_or_default()
}

fn html_href(links: &Option<BbHtmlLinks>) -> String {
    links
        .as_ref()
        .and_then(|l| l.html.as_ref())
        .map(|h| h.href.clone())
        .unwrap_or_default()
}

fn from_bb_pr(p: BbPr) -> PrInfo {
    PrInfo {
        number: p.id,
        url: html_href(&p.links),
        title: p.title,
        base_ref_name: branch_name(&p.destination),
        head_ref_name: branch_name(&p.source),
        is_draft: p.draft,
        state: map_bb_pr_state(&p.state),
        author: p.author.as_ref().map(|a| PrAuthor {
            login: user_login(a),
        }),
        // Bitbucket PRs have no labels.
        labels: Vec::<PrListLabel>::new(),
        created_at: p.created_on,
        // The source (head) commit's hash, for the per-commit CI-status probe.
        head_sha: p
            .source
            .as_ref()
            .and_then(|s| s.commit.as_ref())
            .map(|c| c.hash.clone())
            .unwrap_or_default(),
        // Bitbucket has no stacked-PR concept — nothing to probe, so nothing unknown,
        // and no stack-membership gate for a fork head to inform.
        stack: None,
        stack_unknown: false,
        cross_repository: cross_repo(&p.source, &p.destination),
    }
}

/// The `state` query fragment for a PR-list filter: `"open"` → one `state=OPEN`,
/// `"closed"` → the repeatable-param merge of MERGED/DECLINED/SUPERSEDED, `"merged"`
/// → MERGED, `"unmerged"` → DECLINED/SUPERSEDED. Only the merged and unmerged
/// fragments pin newest-created first; open and closed keep Bitbucket's default
/// order. Unknown filters error (mirroring GitLab). Pure — validated before any I/O.
fn pr_state_filter(state: &str) -> AppResult<&'static str> {
    match state {
        "open" => Ok("state=OPEN"),
        "closed" => Ok("state=MERGED&state=DECLINED&state=SUPERSEDED"),
        "merged" => Ok("state=MERGED&sort=-created_on"),
        "unmerged" => Ok("state=DECLINED&state=SUPERSEDED&sort=-created_on"),
        other => Err(AppError::InvalidArgument(format!(
            "unknown PR state filter: {other}"
        ))),
    }
}

/// The repo's pull requests, one call per read. `state` is `"open"`, `"closed"`
/// (everything not open), `"merged"`, or `"unmerged"` (closed without merging); see
/// [`pr_state_filter`] for each query fragment. `pagelen` maxes at 50 for this
/// endpoint. Unknown filters error.
pub async fn list_prs(repo_path: &str, state: &str, limit: Option<u32>) -> AppResult<Vec<PrInfo>> {
    let states = pr_state_filter(state)?;
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    // Bitbucket returns one page; `pagelen` maxes at 50. Default to a full page, or
    // cap it to `limit` and truncate (a multi-state filter can over-return).
    let pagelen = limit.map_or(50, |n| n.clamp(1, 50));
    let path = format!(
        "repositories/{}/{}/pullrequests?{states}&pagelen={pagelen}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let page: BbPage<BbPr> =
        http::bb_get_json(&creds, &path, "pull requests", BbOpKind::Read).await?;
    let mut prs: Vec<PrInfo> = page.values.into_iter().map(from_bb_pr).collect();
    if let Some(n) = limit {
        prs.truncate(n as usize);
    }
    Ok(prs)
}

/// Open PRs whose source branch is `head` — the ComparePanel duplicate probe. Uses
/// Bitbucket's BBQL query filter. Rejects an empty/`-`-leading head (mirroring
/// GitLab) and a head containing `"` or `\` (which would break the quoted BBQL
/// value — reject rather than invent escaping); the value is percent-encoded.
pub async fn prs_for_branch(repo_path: &str, head: &str) -> AppResult<Vec<PrInfo>> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    if head.contains('"') || head.contains('\\') {
        return Err(AppError::InvalidArgument(format!(
            "unexpected characters in branch name: {head}"
        )));
    }
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let path = source_branch_path(&ws, &slug, head);
    let page: BbPage<BbPr> =
        http::bb_get_json(&creds, &path, "pull requests", BbOpKind::Read).await?;
    Ok(page.values.into_iter().map(from_bb_pr).collect())
}

/// The read of `ws/slug`'s open pull requests whose source branch is `head` (quotes and
/// backslashes already refused).
fn source_branch_path(ws: &str, slug: &str, head: &str) -> String {
    let query = format!(r#"source.branch.name="{head}" AND state="OPEN""#);
    format!(
        "repositories/{}/{}/pullrequests?q={}&pagelen={SOURCE_BRANCH_PAGELEN}",
        encode_query_value(ws),
        encode_query_value(slug),
        encode_query_value(&query),
    )
}

/// The remote-branch lookup's repository scope: open pull requests in origin's repository
/// sourced from its own `head`, read through [`lookup_scope_read`].
pub(crate) async fn repository_open_prs(
    repo_path: &str,
    head: &str,
) -> AppResult<crate::forge::ScopeRead> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    if head.contains('"') || head.contains('\\') {
        return Err(AppError::InvalidArgument(format!(
            "unexpected characters in branch name: {head}"
        )));
    }
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let path = source_branch_path(&ws, &slug, head);
    let page: BbLookupPage =
        http::bb_get_json(&creds, &path, "pull requests", BbOpKind::Read).await?;
    Ok(repository_scope_from_page(
        page,
        head,
        &format!("{ws}/{slug}"),
    ))
}

/// The repository scope from the page one read answered ([`lookup_scope_read`]). Pure.
fn repository_scope_from_page(
    page: BbLookupPage,
    head: &str,
    own: &str,
) -> crate::forge::ScopeRead {
    lookup_scope_read(page, |rows| {
        crate::forge::repository_scope_rows(rows.into_iter().map(from_bb_pr).collect(), head, own)
    })
}

/// A lookup read's page: `values` is required, so a `{}` answer is unreadable rather than
/// an empty page, and each row parses on its own. [`BbPage`] keeps its lenient default.
#[derive(Deserialize)]
struct BbLookupPage {
    values: Vec<serde_json::Value>,
    #[serde(default)]
    next: Option<String>,
}

/// A lookup page's rows, and how many wouldn't parse or carry no id, source branch or
/// source repository: such a row can't be shown as, or ruled out as, this branch's. A
/// `null` source repository (a deleted fork) is no repository the lookup asks for, so it
/// is skipped uncounted; an absent one still counts. Pure.
fn lookup_rows(values: Vec<serde_json::Value>) -> (Vec<BbPr>, usize) {
    let mut dropped = 0;
    let mut rows = Vec::new();
    for value in values {
        if value
            .get("source")
            .and_then(|source| source.get("repository"))
            .is_some_and(serde_json::Value::is_null)
        {
            continue;
        }
        match serde_json::from_value::<BbPr>(value) {
            Ok(p)
                if p.id != 0
                    && !branch_name(&p.source).is_empty()
                    && !endpoint_repo(&p.source).is_empty() =>
            {
                rows.push(p)
            }
            _ => dropped += 1,
        }
    }
    (rows, dropped)
}

/// One lookup scope from one page: the rows `keep` kept, incomplete when the RAW page
/// filled, Bitbucket named a next page, or a row was dropped. Pure.
fn lookup_scope_read(
    page: BbLookupPage,
    keep: impl FnOnce(Vec<BbPr>) -> Vec<crate::forge::RemoteBranchPull>,
) -> crate::forge::ScopeRead {
    let raw = page.values.len();
    let more = page.next.is_some();
    let (rows, dropped) = lookup_rows(page.values);
    crate::forge::ScopeRead::paged_more(keep(rows), raw, SOURCE_BRANCH_PAGELEN, more).dropping(
        dropped,
        || {
            http::bb_unreadable(
                "pull requests",
                format!("could not parse {dropped} of the Bitbucket pull request rows"),
            )
        },
    )
}

/// The fork field of `repositories/<ws>/<slug>`: the parent embed Bitbucket sends for a
/// fork.
#[derive(Deserialize)]
struct BbForkOf {
    #[serde(default)]
    parent: Option<BbForkParent>,
}

/// A fork's parent as `(workspace, slug)`: `Ok(None)` for a repository that is not a fork,
/// an `Err` for a parent whose `full_name` isn't `workspace/slug` (a `.` or `..` part
/// included). Pure.
fn bb_fork_parent(repo: &BbForkOf) -> AppResult<Option<(String, String)>> {
    let Some(parent) = repo.parent.as_ref() else {
        return Ok(None);
    };
    match parent.full_name.as_deref().and_then(|f| f.split_once('/')) {
        // A `.` or `..` part would resolve away in the request URL and read another API path.
        Some((ws, slug))
            if !ws.is_empty()
                && !slug.is_empty()
                && !slug.contains('/')
                && !matches!(ws, "." | "..")
                && !matches!(slug, "." | "..") =>
        {
            Ok(Some((ws.to_string(), slug.to_string())))
        }
        _ => Err(AppError::Bitbucket(
            "Couldn't read which repository this fork was forked from.".into(),
        )),
    }
}

/// `pagelen` of the source-branch pull request reads (the endpoint's maximum).
pub(crate) const SOURCE_BRANCH_PAGELEN: usize = 50;

/// Open PRs in the repository origin was forked from whose source is `head` on THIS fork.
/// Not a fork: none. The BBQL values are quoted, so a `"` or `\` in any of them is refused
/// as `prs_for_branch` refuses it.
pub(crate) async fn parent_open_prs(
    repo_path: &str,
    head: &str,
) -> AppResult<crate::forge::ScopeRead> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    let (ws, slug) = workspace_slug(repo_path).await?;
    let own = format!("{ws}/{slug}");
    if [head, own.as_str()]
        .iter()
        .any(|v| v.contains('"') || v.contains('\\'))
    {
        return Err(AppError::InvalidArgument(format!(
            "unexpected characters in branch or repository name: {head}, {own}"
        )));
    }
    let creds = http::load_credentials().await?;
    let base = format!(
        "repositories/{}/{}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let repo: BbForkOf = http::bb_get_json(&creds, &base, "repository", BbOpKind::Read).await?;
    let Some((parent_ws, parent_slug)) = bb_fork_parent(&repo)? else {
        return Ok(crate::forge::ScopeRead::default());
    };
    let query = format!(
        r#"source.branch.name="{head}" AND source.repository.full_name="{own}" AND state="OPEN""#
    );
    let path = format!(
        "repositories/{}/{}/pullrequests?q={}&pagelen={SOURCE_BRANCH_PAGELEN}",
        encode_query_value(&parent_ws),
        encode_query_value(&parent_slug),
        encode_query_value(&query),
    );
    let page: BbLookupPage =
        http::bb_get_json(&creds, &path, "pull requests", BbOpKind::Read).await?;
    Ok(parent_scope_read(
        page,
        &own,
        head,
        &format!("{parent_ws}/{parent_slug}"),
    ))
}

/// The parent scope from the page one read answered ([`lookup_scope_read`]). Pure.
fn parent_scope_read(
    page: BbLookupPage,
    own: &str,
    head: &str,
    parent: &str,
) -> crate::forge::ScopeRead {
    lookup_scope_read(page, |rows| fork_pr_rows(rows, own, head, parent))
}

/// The parent scope's rows: sourced from `own` (`workspace/slug`, compared ignoring case)
/// on the branch `head`, so another fork's same-named branch never counts. Pure.
fn fork_pr_rows(
    rows: Vec<BbPr>,
    own: &str,
    head: &str,
    parent: &str,
) -> Vec<crate::forge::RemoteBranchPull> {
    rows.into_iter()
        .filter(|p| endpoint_repo(&p.source).eq_ignore_ascii_case(own))
        .filter(|p| branch_name(&p.source) == head)
        .map(|p| crate::forge::RemoteBranchPull {
            number: p.id,
            url: html_href(&p.links),
            title: p.title,
            is_draft: p.draft,
            scope: crate::forge::PullScope::Parent,
            repo: parent.to_string(),
        })
        .collect()
}

#[cfg(test)]
mod remote_branch_pull_tests {
    use super::*;
    use serde_json::json;

    fn parent_of(body: serde_json::Value) -> AppResult<Option<(String, String)>> {
        bb_fork_parent(&serde_json::from_value(body).unwrap())
    }

    /// Not a fork is none; a fork whose parent isn't `workspace/slug` is an `Err`, so the
    /// scope reads unchecked, never empty.
    #[test]
    fn bb_fork_parent_is_unknown_without_a_usable_parent() {
        assert_eq!(
            parent_of(json!({"parent": {"full_name": "up/repo"}})).unwrap(),
            Some(("up".to_string(), "repo".to_string()))
        );
        assert_eq!(parent_of(json!({})).unwrap(), None);
        assert_eq!(parent_of(json!({"parent": null})).unwrap(), None);
        for body in [
            json!({"parent": {}}),
            json!({"parent": {"full_name": null}}),
            json!({"parent": {"full_name": "noslash"}}),
            json!({"parent": {"full_name": "/repo"}}),
            json!({"parent": {"full_name": "up/"}}),
            json!({"parent": {"full_name": "a/b/c"}}),
            json!({"parent": {"full_name": "../repo"}}),
            json!({"parent": {"full_name": "up/.."}}),
            json!({"parent": {"full_name": "./repo"}}),
            json!({"parent": {"full_name": "up/."}}),
        ] {
            assert!(
                matches!(parent_of(body.clone()), Err(AppError::Bitbucket(_))),
                "{body}"
            );
        }
        for (full_name, slug) in [("up/re.po", "re.po"), ("up/...", "...")] {
            assert_eq!(
                parent_of(json!({"parent": {"full_name": full_name}})).unwrap(),
                Some(("up".to_string(), slug.to_string())),
                "{full_name}"
            );
        }
    }

    /// The parent scope keeps only this fork's rows on the branch (the repository compared
    /// ignoring case); another fork's same-named branch and another branch are dropped.
    #[test]
    fn fork_pr_rows_keep_only_this_forks_rows() {
        let row = |id: u64, repo: &str, branch: &str| -> BbPr {
            serde_json::from_value(json!({
                "id": id, "title": format!("t{id}"), "draft": id == 2,
                "links": {"html": {"href": format!("https://bitbucket.org/up/repo/pull-requests/{id}")}},
                "source": {"branch": {"name": branch}, "repository": {"full_name": repo}},
                "destination": {"branch": {"name": "main"}, "repository": {"full_name": "up/repo"}}
            }))
            .unwrap()
        };
        let rows = vec![
            row(1, "me/fork", "feat"),
            row(2, "Me/Fork", "feat"),
            row(3, "other/fork", "feat"),
            row(4, "me/fork", "other"),
            row(5, "me/fork", "Feat"),
        ];
        let kept = fork_pr_rows(rows, "me/fork", "feat", "up/repo");
        let numbers: Vec<u64> = kept.iter().map(|r| r.number).collect();
        assert_eq!(numbers, [1, 2]);
        assert!(kept
            .iter()
            .all(|r| r.scope == crate::forge::PullScope::Parent && r.repo == "up/repo"));
        assert!(!kept[0].is_draft && kept[1].is_draft);
        assert_eq!(kept[0].url, "https://bitbucket.org/up/repo/pull-requests/1");
    }

    /// A full page of other forks' rows keeps no item and leaves the scope incomplete: the
    /// page is judged on the raw rows.
    #[test]
    fn a_full_parent_page_of_other_forks_is_incomplete() {
        let rows = |n: usize| -> BbLookupPage {
            let values = (1..=n as u64)
                .map(|id| {
                    json!({
                        "id": id, "title": "t", "links": {"html": {"href": "u"}},
                        "source": {"branch": {"name": "feat"}, "repository": {"full_name": "other/fork"}},
                        "destination": {"branch": {"name": "main"}, "repository": {"full_name": "up/repo"}}
                    })
                })
                .collect();
            BbLookupPage { values, next: None }
        };
        let read = parent_scope_read(rows(SOURCE_BRANCH_PAGELEN), "me/fork", "feat", "up/repo");
        assert!(read.rows.is_empty());
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first 50 matches."),
            "{:?}",
            read.incomplete
        );
        let short = parent_scope_read(
            rows(SOURCE_BRANCH_PAGELEN - 1),
            "me/fork",
            "feat",
            "up/repo",
        );
        assert!(short.incomplete.is_none());
        // A short page that names a next page is incomplete too.
        let mut more = rows(1);
        more.next = Some("https://api.bitbucket.org/2.0/next".into());
        let read = parent_scope_read(more, "me/fork", "feat", "up/repo");
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first page of matches."),
            "{:?}",
            read.incomplete
        );
    }

    /// The repository scope keeps only this repository's rows on the branch, judges the
    /// page on its raw rows, counts a row without a source repository, and skips one whose
    /// source repository is `null`.
    #[test]
    fn the_repository_scope_keeps_only_this_repositorys_rows() {
        let row = |id: u64, source: serde_json::Value| {
            json!({
                "id": id, "title": format!("t{id}"), "draft": false,
                "links": {"html": {"href": format!("u{id}")}},
                "source": source,
                "destination": {"branch": {"name": "main"}, "repository": {"full_name": "o/r"}}
            })
        };
        let from =
            |repo: &str| json!({"branch": {"name": "feat"}, "repository": {"full_name": repo}});
        let page = |values: Vec<serde_json::Value>, next: Option<&str>| BbLookupPage {
            values,
            next: next.map(str::to_string),
        };
        let numbers =
            |read: &crate::forge::ScopeRead| read.rows.iter().map(|r| r.number).collect::<Vec<_>>();
        // Own repository kept, another fork's same-named branch dropped, a null source
        // repository skipped without counting.
        let read = repository_scope_from_page(
            page(
                vec![
                    row(1, from("o/r")),
                    row(2, from("other/fork")),
                    row(3, json!({"branch": {"name": "feat"}, "repository": null})),
                ],
                None,
            ),
            "feat",
            "o/r",
        );
        assert_eq!(numbers(&read), [1]);
        assert!(read.incomplete.is_none(), "{:?}", read.incomplete);
        assert!(read
            .rows
            .iter()
            .all(|r| r.scope == crate::forge::PullScope::Repository && r.repo == "o/r"));
        // An absent source repository is counted as unreadable.
        let read = repository_scope_from_page(
            page(
                vec![
                    row(1, from("o/r")),
                    row(4, json!({"branch": {"name": "feat"}})),
                ],
                None,
            ),
            "feat",
            "o/r",
        );
        assert_eq!(numbers(&read), [1]);
        assert!(
            matches!(&read.incomplete, Some(AppError::Bitbucket(m))
                if m.ends_with("could not parse 1 of the Bitbucket pull request rows")),
            "{:?}",
            read.incomplete
        );
        // A full page of other forks' rows keeps nothing and is incomplete.
        let forks = (1..=SOURCE_BRANCH_PAGELEN as u64)
            .map(|id| row(id, from("other/fork")))
            .collect::<Vec<_>>();
        let read = repository_scope_from_page(page(forks, None), "feat", "o/r");
        assert!(read.rows.is_empty());
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first 50 matches."),
            "{:?}",
            read.incomplete
        );
        // A short page that names a next page is incomplete, without a count.
        let read = repository_scope_from_page(
            page(
                vec![row(1, from("o/r"))],
                Some("https://api.bitbucket.org/2.0/next"),
            ),
            "feat",
            "o/r",
        );
        assert_eq!(numbers(&read), [1]);
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first page of matches."),
            "{:?}",
            read.incomplete
        );
    }

    /// A lookup page needs its `values`: `{}` is unreadable, never an empty page.
    #[test]
    fn a_lookup_page_without_values_is_unreadable() {
        assert!(serde_json::from_value::<BbLookupPage>(json!({})).is_err());
        assert!(serde_json::from_value::<BbLookupPage>(json!({"values": null})).is_err());
        let page: BbLookupPage = serde_json::from_value(json!({"values": []})).unwrap();
        assert!(page.values.is_empty() && page.next.is_none());
    }

    /// A row that won't parse or has no id, source branch or source repository key is
    /// counted, so a short page of them never reads as "checked, none"; a `null` source
    /// repository is skipped (lookup_rows).
    #[test]
    fn lookup_rows_count_rows_without_identity() {
        let row = |source: serde_json::Value| json!({"id": 3, "title": "t", "links": {"html": {"href": "u"}}, "source": source});
        let page = BbLookupPage {
            values: vec![
                row(json!({"branch": {"name": "feat"}, "repository": {"full_name": "me/fork"}})),
                row(json!({"branch": {"name": "feat"}})),
                row(json!({"repository": {"full_name": "me/fork"}})),
                row(json!(null)),
                json!({"title": "no id", "source": {"branch": {"name": "feat"},
                    "repository": {"full_name": "me/fork"}}}),
                json!(42),
            ],
            next: None,
        };
        let read = parent_scope_read(page, "me/fork", "feat", "up/repo");
        assert_eq!(read.rows.iter().map(|r| r.number).collect::<Vec<_>>(), [3]);
        assert!(
            matches!(&read.incomplete, Some(AppError::Bitbucket(m))
                if m.ends_with("could not parse 5 of the Bitbucket pull request rows")),
            "{:?}",
            read.incomplete
        );
    }
}

// ── Pull-request poll (notifications + remote pr-sync) ─────────────────────────

/// A pull request as the poll endpoint returns it. `source.commit.hash` is the SHORT
/// 12-char head sha (not the full OID the list/detail source carries elsewhere);
/// `author.uuid` matches the viewer's uuid so an own-PR notification is suppressed.
#[derive(Deserialize)]
struct BbPollPr {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    state: String,
    #[serde(default, deserialize_with = "null_to_default")]
    draft: bool,
    #[serde(default)]
    author: Option<BbUser>,
    #[serde(default)]
    source: Option<BbPollEndpoint>,
    #[serde(default)]
    destination: Option<BbPollEndpoint>,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
    #[serde(default)]
    created_on: String,
}

/// The `source`/`destination` block of a poll PR — its head commit hash and
/// branch name matter here.
#[derive(Deserialize, Default)]
struct BbPollEndpoint {
    #[serde(default)]
    commit: Option<BbPollCommit>,
    #[serde(default)]
    branch: Option<BbBranchRef>,
}

#[derive(Deserialize, Default)]
struct BbPollCommit {
    #[serde(default)]
    hash: String,
}

/// Map a poll PR onto the neutral [`PrPollInfo`], resolving the author so the hook's
/// `mine` check (poll author == `ForgeStatus.login`) works despite Bitbucket's
/// privacy behavior: participant/author objects carry NO `username`, only `uuid` +
/// `nickname`. When the PR's `author.uuid` matches the viewer's, emit the stored
/// username (what `status().login` carries for Bitbucket) so the user isn't notified
/// about their own just-created PR; otherwise fall back to the author's nickname.
fn from_bb_poll_pr(p: BbPollPr, viewer_uuid: &str, viewer_login: &str) -> PrPollInfo {
    let author = match p.author.as_ref() {
        Some(a) if !viewer_uuid.is_empty() && a.uuid.as_deref() == Some(viewer_uuid) => {
            viewer_login.to_string()
        }
        Some(a) => a.nickname.clone().unwrap_or_default(),
        None => String::new(),
    };
    let poll_branch = |ep: &Option<BbPollEndpoint>| {
        ep.as_ref()
            .and_then(|e| e.branch.as_ref())
            .map(|b| b.name.clone())
            .unwrap_or_default()
    };
    let head_ref_name = poll_branch(&p.source);
    let base_ref_name = poll_branch(&p.destination);
    PrPollInfo {
        number: p.id,
        title: p.title,
        url: html_href(&p.links),
        state: map_bb_pr_state(&p.state),
        is_draft: p.draft,
        author,
        // Bitbucket's PR LIST carries no review decision or check rollup (both need the
        // single-PR / pipeline reads), so the poller's checks/review branches never
        // fire (a documented v1 limit).
        review_decision: String::new(),
        checks_state: String::new(),
        checks_unconfirmed: false,
        // The 12-char SHORT sha as-is; `sameSha` on the frontend prefix-matches it
        // against the full head sha seeded by pr-open events.
        head_sha: p
            .source
            .and_then(|s| s.commit)
            .map(|c| c.hash)
            .unwrap_or_default(),
        // New-comment / new-review / review-requested detection is GitHub-only in v1 —
        // Bitbucket's PR list carries none of these.
        comment_count: 0,
        last_comment_author: String::new(),
        review_count: 0,
        last_review_author: String::new(),
        last_review_id: String::new(),
        review_requests: Vec::new(),
        head_ref_name,
        base_ref_name,
        // PR open time — the missed-open catch-up's recency anchor.
        created_at: p.created_on,
    }
}

/// A lightweight snapshot of the repo's recently-updated PRs for the notification
/// poller — the Bitbucket analogue of `gh_pr_poll`. One list call ordered by
/// `-updated_on` across all states, plus one `GET /2.0/user` to resolve the viewer's
/// uuid (so own-PR notifications are suppressed). `head_sha` (the short head hash)
/// drives pr-sync re-review.
pub async fn poll_prs(repo_path: &str) -> AppResult<Vec<PrPollInfo>> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let path = format!(
        "repositories/{}/{}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&sort=-updated_on&pagelen=20",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let page: BbPage<BbPollPr> =
        http::bb_get_json(&creds, &path, "pull requests", BbOpKind::Read).await?;

    // Resolve the viewer's identity (uuid to match the author, login to emit as the
    // author when it's the viewer's own PR) — one GET, like `pr_approvals`.
    let self_user = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok();
    let viewer_uuid = self_user
        .as_ref()
        .and_then(|u| u.uuid.clone())
        .unwrap_or_default();
    let viewer_login = read_stored_username().await.unwrap_or_else(|| {
        self_user
            .as_ref()
            .and_then(|u| u.username.clone().or_else(|| u.display_name.clone()))
            .unwrap_or_default()
    });

    Ok(page
        .values
        .into_iter()
        .map(|p| from_bb_poll_pr(p, &viewer_uuid, &viewer_login))
        .collect())
}

/// A PR commit (`{hash, date, message, summary, author {raw, user}}`).
#[derive(Deserialize)]
struct BbCommit {
    #[serde(default)]
    hash: String,
    #[serde(default)]
    date: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    summary: Option<BbRendered>,
    #[serde(default)]
    author: Option<BbCommitAuthor>,
}

#[derive(Deserialize, Default)]
struct BbRendered {
    #[serde(default)]
    raw: String,
}

#[derive(Deserialize, Default)]
struct BbCommitAuthor {
    #[serde(default)]
    raw: String,
    #[serde(default)]
    user: Option<BbUser>,
}

/// A diffstat entry (`{status, lines_added, lines_removed, old:{path}|null, new:{path}|null}`).
#[derive(Deserialize)]
struct BbDiffstat {
    #[serde(default)]
    lines_added: u32,
    #[serde(default)]
    lines_removed: u32,
    #[serde(default)]
    old: Option<BbPathItem>,
    #[serde(default)]
    new: Option<BbPathItem>,
}

#[derive(Deserialize, Default)]
struct BbPathItem {
    #[serde(default)]
    path: String,
}

/// A PR comment (`{id, content:{raw}, user, created_on, deleted, pending, inline?,
/// parent?}`). A reply carries `parent: {id, links}`; only the ROOT inline comment
/// carries `inline` — replies anchor via `parent` alone. No `resolution` key was
/// present on any PROBED comment (general, inline, or reply), so thread-resolution is
/// unwired for Bitbucket (`mr_thread_resolve` false).
#[derive(Deserialize)]
struct BbComment {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    content: Option<BbRendered>,
    #[serde(default)]
    user: Option<BbUser>,
    #[serde(default)]
    created_on: String,
    #[serde(default, deserialize_with = "null_to_default")]
    deleted: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    pending: bool,
    /// Present only for inline (file) comments; general comments omit it. Only the
    /// root inline comment carries this — replies anchor via `parent` (probed).
    #[serde(default)]
    inline: Option<BbInline>,
    /// Present on replies — the id of the comment this one answers. Absent on roots.
    #[serde(default)]
    parent: Option<BbParent>,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
}

#[derive(Deserialize, Default)]
struct BbInline {
    #[serde(default)]
    path: String,
    #[serde(default)]
    to: Option<u64>,
    #[serde(default)]
    from: Option<u64>,
}

/// A comment's `parent` ref (present on replies). Only the id matters for
/// grouping a reply back to its thread root.
#[derive(Deserialize, Default)]
struct BbParent {
    #[serde(default)]
    id: u64,
}

/// A commit status (`{key, name, state, url, created_on, updated_on}`). These are
/// external build statuses (Pipelines or a third-party CI reporting in), so they
/// link out via `url` and carry no inline-log affordance (no run/job id).
#[derive(Deserialize)]
struct BbCommitStatus {
    #[serde(default)]
    key: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    state: String,
    /// The build's web link (`SUCCESSFUL` Pipeline result page, external CI URL, …).
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    created_on: Option<String>,
    #[serde(default)]
    updated_on: Option<String>,
}

/// Map a Bitbucket commit-status state onto the vocabulary `RemotePrView`'s
/// `checkPresentation` keys on. Bitbucket sends SUCCESSFUL/FAILED/INPROGRESS/STOPPED:
/// SUCCESSFUL → SUCCESS, FAILED → FAILURE, STOPPED → CANCELLED (finished without a
/// verdict), INPROGRESS and anything unknown → PENDING.
fn map_bb_check_state(state: &str) -> String {
    // Normalized like `reduce_bb_ci` reads the same field, so the two can't split
    // on a padded or lowercased value.
    match state.trim().to_ascii_uppercase().as_str() {
        "SUCCESSFUL" => "SUCCESS".to_string(),
        "FAILED" => "FAILURE".to_string(),
        "STOPPED" => "CANCELLED".to_string(),
        // INPROGRESS (and anything unknown) → the frontend's pending bucket.
        _ => "PENDING".to_string(),
    }
}

/// A non-empty next URL means this successful statuses read is incomplete.
fn checks_from_status_page(
    page: BbPage<BbCommitStatus>,
) -> (Vec<crate::github::pr::PrCheckOut>, bool) {
    let more = page.next.as_deref().is_some_and(|n| !n.is_empty());
    let checks = page
        .values
        .into_iter()
        .map(|s| crate::github::pr::PrCheckOut {
            name: s.name.filter(|n| !n.is_empty()).unwrap_or(s.key),
            status: map_bb_check_state(&s.state),
            details_url: s.url.filter(|u| !u.is_empty()),
            // External statuses have no Actions-style run/job id (link-out only).
            run_id: None,
            job_id: None,
            started_at: s.created_on.filter(|t| !t.is_empty()),
            completed_at: s.updated_on.filter(|t| !t.is_empty()),
            workflow: None,
        })
        .collect();
    (checks, more)
}

/// Reduce a commit's build-status states (Bitbucket `state`: SUCCESSFUL/FAILED/
/// INPROGRESS/STOPPED, plus any unknown) to one neutral list-row CI signal.
/// Precedence: any FAILED → failing; else any INPROGRESS or unrecognized state →
/// pending, since a still-running sibling outranks a stopped one (the head's verdict
/// is still forming) and an unknown value must never read as a false green; else any
/// STOPPED → neutral, a set that finished without a verdict; else all SUCCESSFUL →
/// passing; an empty status set → none (no checks reported).
fn reduce_bb_ci(states: &[String]) -> String {
    if states.is_empty() {
        return "none".to_string();
    }
    let up: Vec<String> = states
        .iter()
        .map(|s| s.trim().to_ascii_uppercase())
        .collect();
    if up.iter().any(|s| s == "FAILED") {
        return "failing".to_string();
    }
    if up.iter().any(|s| s != "SUCCESSFUL" && s != "STOPPED") {
        return "pending".to_string();
    }
    if up.iter().any(|s| s == "STOPPED") {
        return "neutral".to_string();
    }
    "passing".to_string()
}

/// The CI rollup for a set of PRs, keyed by number — the Bitbucket arm of
/// `forge_pr_list_ci`. Bitbucket has NO batch pipeline endpoint, so this probes each
/// PR's head commit `.../commit/{sha}/statuses` individually. Best-effort: refs with an
/// empty `head_sha` are skipped, the set is capped at the FIRST 50 PRs, a per-PR failure
/// just omits that icon unless every probe failed (see
/// [`crate::github::pr::ci_list_outcome`]), and the probes run SEQUENTIALLY (no
/// concurrency idiom in this module; a capped best-effort probe doesn't justify
/// inventing one).
pub async fn pr_list_ci(repo_path: &str, prs: &[PrCiRefIn]) -> AppResult<Vec<PrCiStatus>> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;

    let mut result: Vec<PrCiStatus> = Vec::new();
    let mut succeeded = 0;
    let mut last_failure = None;
    // Cap at the first 50 PRs (best-effort decoration; no N+1 blow-up on huge pages).
    for pr in prs.iter().filter(|p| !p.head_sha.is_empty()).take(50) {
        let path = format!(
            "repositories/{}/{}/commit/{}/statuses?pagelen=100",
            encode_query_value(&ws),
            encode_query_value(&slug),
            encode_query_value(&pr.head_sha),
        );
        // Per-call tolerance: a failed fetch just leaves this PR without an icon.
        let page = match http::bb_get_json::<BbPage<BbCommitStatus>>(
            &creds,
            &path,
            "statuses",
            BbOpKind::Read,
        )
        .await
        {
            Ok(page) => page,
            Err(e) => {
                last_failure = Some(e);
                continue;
            }
        };
        succeeded += 1;
        let states: Vec<String> = page.values.into_iter().map(|s| s.state).collect();
        result.push(PrCiStatus {
            number: pr.number,
            ci_status: reduce_bb_ci(&states),
        });
    }
    crate::github::pr::ci_list_outcome(result, succeeded, last_failure)
}

fn commit_headline(c: &BbCommit) -> String {
    // Prefer the summary raw; else the first line of the full message.
    if let Some(s) = &c.summary {
        if !s.raw.trim().is_empty() {
            return s.raw.lines().next().unwrap_or("").trim().to_string();
        }
    }
    c.message.lines().next().unwrap_or("").trim().to_string()
}

/// The commit-message body (everything after the headline), derived the same
/// title-strip way as GitLab's (`gitlab::message_body_from_full`). Empty when the
/// message is a single line.
fn commit_body(c: &BbCommit) -> String {
    crate::forge::gitlab::message_body_from_full(&c.message)
}

fn commit_author(c: &BbCommit) -> String {
    c.author
        .as_ref()
        .and_then(|a| {
            a.user
                .as_ref()
                .map(user_login)
                .filter(|s| !s.is_empty())
                .or_else(|| (!a.raw.is_empty()).then(|| a.raw.clone()))
        })
        .unwrap_or_default()
}

/// The PR source embeds a short hash; only the newest commit's full oid is usable.
/// Bitbucket walks commits newest-first: reversed to the neutral model's
/// oldest-first order, so the last row is the newest, which a truncated walk
/// still holds.
fn bb_commits_oldest_first(newest_first: Vec<BbCommit>) -> Vec<PrCommitOut> {
    let mut commits: Vec<PrCommitOut> = newest_first
        .into_iter()
        .map(|c| PrCommitOut {
            headline: commit_headline(&c),
            message_body: commit_body(&c),
            author: commit_author(&c),
            oid: c.hash,
            date: c.date,
        })
        .collect();
    commits.reverse();
    commits
}

fn full_head_oid(commits: &[PrCommitOut]) -> Option<String> {
    commits
        .last()
        .map(|c| &c.oid)
        .filter(|oid| matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()))
        .cloned()
}

/// Retain parsed pages on failure, with unknown but not truncated files.
async fn diffstat_paged<F, Fut>(first_url: String, fetch_page: F) -> (Vec<BbDiffstat>, bool, bool)
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<BbPage<BbDiffstat>>>,
{
    let (rows, outcome) = bb_walk_pages_retaining(first_url, fetch_page).await;
    match outcome {
        Ok(truncated) => (rows, truncated, truncated),
        Err(_) => (rows, true, false),
    }
}

/// Full read view of one pull request — the single PR GET (hard error) plus best-effort
/// sub-fetches (commits, diffstat, comments, statuses), mapped onto `PrDetails`.
/// `reviews` is empty: a Bitbucket "approved" participant has no body/state text to
/// render, so (like GitLab) participants who acted surface as `completed_reviewers`
/// verdict chips instead. Assignees/labels are always empty (Bitbucket has neither).
pub async fn view_pr(repo_path: &str, number: u64) -> AppResult<PrDetails> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let base = format!(
        "repositories/{}/{}/pullrequests/{number}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );

    // Core PR — a hard error (the view can't render without it).
    let pr: BbPr = http::bb_get_json(&creds, &base, "pull request", BbOpKind::Read).await?;

    let (commits, commits_unknown, commits_truncated) = read_or_unknown(
        bb_paginate_with_truncation::<BbCommit>(
            &creds,
            format!("{base}/commits?pagelen=100"),
            "commits",
        )
        .await
        .map(|(commits, more_pages)| (bb_commits_oldest_first(commits), more_pages)),
    );

    // Follow diffstat next links up to BB_MAX_PAGES, retaining parsed pages on failure.
    let (diffstat, files_unknown, files_truncated) =
        diffstat_paged(format!("{base}/diffstat?pagelen=100"), |url| {
            let creds = &creds;
            async move { http::bb_get_json(creds, &url, "diffstat", BbOpKind::Read).await }
        })
        .await;
    let mut additions = 0u32;
    let mut deletions = 0u32;
    let files: Vec<PrFileOut> = diffstat
        .into_iter()
        .map(|d| {
            additions += d.lines_added;
            deletions += d.lines_removed;
            // Prefer the new path; fall back to old (a delete has new=null).
            let path = d
                .new
                .map(|p| p.path)
                .filter(|p| !p.is_empty())
                .or_else(|| d.old.map(|p| p.path))
                .unwrap_or_default();
            PrFileOut {
                path,
                additions: d.lines_added,
                deletions: d.lines_removed,
            }
        })
        .collect();

    // Resolve the viewer's account uuid once (tolerant — a failure just leaves
    // every comment's edit/delete hidden; it must not fail the view). Drives the
    // truthful `viewer_did_author` below.
    let viewer_uuid = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok()
        .and_then(|u| u.uuid)
        .unwrap_or_default();

    // A failed walk leaves the view available with an explicitly unknown list;
    // `base` already carries the `/pullrequests/{number}` suffix.
    let (comments, comments_unknown, comments_truncated) = comments_or_unknown(
        fetch_all_pr_comments(&creds, &format!("{base}/comments"))
            .await
            .map(|(values, more_pages)| (conversation_comments(values, &viewer_uuid), more_pages)),
    );

    // The core PR's head scopes checks independently of the best-effort commits
    // fetch; `pullrequests/{id}/statuses` includes superseded commits. Missing head
    // or failed statuses leave checks unknown without failing the view.
    let head_sha = view_head_sha(&pr);
    let (checks, checks_unknown, checks_truncated) = if head_sha.is_empty() {
        (Vec::new(), true, false)
    } else {
        let checks = http::bb_get_json::<BbPage<BbCommitStatus>>(
            &creds,
            &format!(
                "repositories/{}/{}/commit/{}/statuses?pagelen=100",
                encode_query_value(&ws),
                encode_query_value(&slug),
                encode_query_value(head_sha),
            ),
            "statuses",
            BbOpKind::Read,
        )
        .await
        .map(checks_from_status_page);
        read_or_unknown(checks)
    };

    // Completed reviewers = participants who acted, derived from participant state
    // (Bitbucket has no review objects); the frontend de-dups them against pending
    // reviewers. `reviewers` below stays the FULL assigned set on purpose — it feeds the
    // picker's full-replacement PUT, so dropping an acted reviewer would un-assign them.
    let completed_reviewers = completed_reviewers_from(&pr.participants);

    Ok(PrDetails {
        // No node ids on Bitbucket.
        id: String::new(),
        number: pr.id,
        title: pr.title,
        body: pr.description.unwrap_or_default(),
        author: pr.author.as_ref().map(user_login).unwrap_or_default(),
        author_avatar_url: pr.author.as_ref().map(user_avatar).unwrap_or_default(),
        state: map_bb_pr_state(&pr.state),
        is_draft: pr.draft,
        base_ref_name: branch_name(&pr.destination),
        head_ref_name: branch_name(&pr.source),
        head_sha: full_head_oid(&commits),
        base_sha: None,
        additions,
        deletions,
        url: html_href(&pr.links),
        commits,
        files,
        files_unknown,
        files_truncated,
        reviews: Vec::new(),
        comments,
        checks,
        labels: Vec::new(),
        assignees: Vec::new(),
        // Identity = uuid (participant objects never carry `username`, and
        // nicknames aren't unique); label = the usual display fallback chain.
        reviewers: pr
            .reviewers
            .iter()
            .filter_map(|u| {
                let id = u.uuid.clone().unwrap_or_default();
                if id.is_empty() {
                    return None;
                }
                Some(ForgeUserRef {
                    id,
                    label: user_login(u),
                    avatar_url: user_avatar(u),
                    is_bot: false,
                })
            })
            .collect(),
        completed_reviewers,
        // Repository-level merge-method gating is a GitHub-only concept here; the
        // fields are honestly "unknown" for Bitbucket (the picker never gates on `None`).
        merge_commit_allowed: None,
        squash_merge_allowed: None,
        rebase_merge_allowed: None,
        // Bitbucket has no stacked-PR concept — never stacked, never unknown.
        stack: None,
        stack_members: Vec::new(),
        stack_unknown: false,
        members_unknown: false,
        checks_unknown,
        comments_unknown,
        comments_truncated,
        commits_truncated,
        checks_truncated,
        commits_unknown,
        // Reviewer verdicts arrive in the core PR read on Bitbucket.
        reviewers_unknown: false,
        // Bitbucket Cloud's PR payload carries no mergeability field, and its only
        // pre-check needs a write scope — so "unknown", never a guess.
        mergeability: PrMergeability::unavailable(),
        cross_repository: cross_repo(&pr.source, &pr.destination),
        // GitHub's "allow edits by maintainers" has no Bitbucket equivalent —
        // unknown, not denied.
        maintainer_can_modify: None,
        head_repository_owner: head_repo_owner(&pr.source),
        head_repository: None,
        // Bitbucket has no conversation lock, so nothing ever holds the composer.
        locked: false,
        lock_unknown: false,
        active_lock_reason: None,
        viewer_can_comment: None,
        viewer_can_react: None,
        delete_source_branch: delete_flag(pr.close_source_branch.as_ref()),
    })
}

/// One PR `activity` entry. Each carries exactly one of `update`/`approval`/
/// `changes_requested`/`comment` (comment activity is ignored — comments come from
/// the comments endpoint). Unknown/other entries deserialize with all-`None`.
#[derive(Deserialize, Default)]
struct BbActivity {
    #[serde(default)]
    update: Option<BbActivityUpdate>,
    #[serde(default)]
    approval: Option<BbActivityApproval>,
    #[serde(default)]
    changes_requested: Option<BbActivityApproval>,
}

/// An `update` activity: `state` is the PR's state AT that update ("OPEN"/"MERGED"/
/// "DECLINED"); `changes.status` is present only when the update *transitioned* the
/// state — the two together mark a merge/decline (an OPEN update with a `draft`/
/// `title` change is not a state event).
#[derive(Deserialize)]
struct BbActivityUpdate {
    #[serde(default)]
    state: String,
    #[serde(default)]
    date: String,
    #[serde(default)]
    author: Option<BbUser>,
    #[serde(default)]
    changes: Option<BbActivityChanges>,
}

/// The `changes` object on an `update`. Only `status`'s PRESENCE matters — it appears
/// when the update transitioned the PR state (merge/decline); its `{old, new}` values
/// are Bitbucket-internal (open/fulfilled/rejected), so we key the event off
/// `update.state` instead of parsing them.
#[derive(Deserialize)]
struct BbActivityChanges {
    #[serde(default)]
    status: Option<serde_json::Value>,
}

/// An `approval` or `changes_requested` activity: `{date, user}`.
#[derive(Deserialize)]
struct BbActivityApproval {
    #[serde(default)]
    date: String,
    #[serde(default)]
    user: Option<BbUser>,
}

/// The PR's activity timeline — state changes (merge/decline) and review verdicts
/// (approve / request-changes) — mapped onto the neutral `ForgeTimelineEventOut` union,
/// oldest→newest. Bitbucket's arm of `forge_pr_timeline`. Deliberately omits
/// `update`-commit events and `comment` activity (commits + comments come from
/// `pr.commits`/`pr.comments` on the frontend); Bitbucket has no label/reopen/draft/
/// review-request events. Best-effort: a failed fetch yields an empty timeline.
pub async fn pr_activity(repo_path: &str, number: u64) -> AppResult<Vec<ForgeTimelineEventOut>> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    // Bitbucket rejects pagelen > 50 on the activity endpoint ("Invalid pagelen").
    let path = format!(
        "repositories/{}/{}/pullrequests/{number}/activity?pagelen=50",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let page: BbPage<BbActivity> =
        http::bb_get_json(&creds, &path, "pull request activity", BbOpKind::Read)
            .await
            .unwrap_or_default();

    let mut events: Vec<ForgeTimelineEventOut> = page
        .values
        .into_iter()
        .filter_map(map_activity_entry)
        .collect();

    // Sort ascending by INSTANT, stably. Bitbucket stamps activity in the actor's
    // local offset ("…-04:00"), so a lexicographic compare of the raw strings puts
    // mixed offsets out of chronological order. Undated/unparseable events sort first.
    events.sort_by_cached_key(bb_timeline_instant);
    Ok(events)
}

/// Map one PR `activity` entry onto a timeline event, or `None` when it isn't a
/// state-change/verdict event (a comment, a non-state `update`, or an unknown shape).
/// Pure (unit-tested). An `update` is only an event when it carries a `changes.status`
/// transition AND landed on a terminal state — an OPEN update editing draft/title is
/// skipped; the `update.state` string (not the internal `status.new`) drives the kind.
fn map_activity_entry(entry: BbActivity) -> Option<ForgeTimelineEventOut> {
    if let Some(u) = entry.update {
        let changed = u.changes.and_then(|c| c.status).is_some();
        if !changed {
            return None;
        }
        let actor = bb_actor(u.author.as_ref());
        let date = u.date;
        match u.state.as_str() {
            "MERGED" => Some(ForgeTimelineEventOut::Merged {
                actor,
                commit_oid: None,
                date,
            }),
            // Bitbucket reports no close reason, so `state_reason` stays empty.
            "DECLINED" | "SUPERSEDED" => Some(ForgeTimelineEventOut::Closed {
                actor,
                state_reason: String::new(),
                date,
            }),
            _ => None,
        }
    } else if let Some(a) = entry.approval {
        Some(ForgeTimelineEventOut::Approved {
            actor: bb_actor(a.user.as_ref()),
            date: a.date,
        })
    } else if let Some(a) = entry.changes_requested {
        Some(ForgeTimelineEventOut::ChangesRequested {
            actor: bb_actor(a.user.as_ref()),
            date: a.date,
        })
    } else {
        None
    }
}

/// A Bitbucket timeline actor as a neutral user ref: the braced account `uuid` as
/// `id`, [`user_login`]'s display name as `label`. A uuid-less payload falls back
/// to the display name — a deliberate deviation from the pickers, which drop such
/// users: a timeline row still names whoever acted. A missing user yields an
/// all-empty ref, rendered as no actor.
fn bb_actor(u: Option<&BbUser>) -> ForgeUserRef {
    let login = u.map(user_login).unwrap_or_default();
    ForgeUserRef {
        id: u
            .and_then(|x| x.uuid.clone())
            .unwrap_or_else(|| login.clone()),
        label: login,
        avatar_url: u.map(user_avatar).unwrap_or_default(),
        is_bot: false,
    }
}

/// The date field of a `ForgeTimelineEventOut` produced by [`pr_activity`], verbatim.
/// Exhaustive over the union so a new variant can't silently read as "".
fn bb_timeline_date(e: &ForgeTimelineEventOut) -> &str {
    match e {
        ForgeTimelineEventOut::Merged { date, .. }
        | ForgeTimelineEventOut::Closed { date, .. }
        | ForgeTimelineEventOut::Approved { date, .. }
        | ForgeTimelineEventOut::ChangesRequested { date, .. }
        | ForgeTimelineEventOut::Unapproved { date, .. }
        | ForgeTimelineEventOut::Labeled { date, .. }
        | ForgeTimelineEventOut::Reopened { date, .. }
        | ForgeTimelineEventOut::ForcePushed { date, .. }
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

/// The sort key behind [`pr_activity`]'s ordering: the event's date as an INSTANT.
/// `None` for an empty or unparseable stamp, which `Option`'s ordering places before
/// every dated event. Comparing parsed instants is what makes the order correct across
/// Bitbucket's mixed local offsets — the raw strings don't sort chronologically.
fn bb_timeline_instant(e: &ForgeTimelineEventOut) -> Option<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(bb_timeline_date(e)).ok()
}

/// A PR's whole comment set as its flat conversation list: deleted, pending, and every
/// inline-thread comment (root or reply) dropped, in server order — inline threads
/// surface as `review_threads` with file/line context, so leaving replies here would
/// strip that context and double-render them. A reply carries `parent` but not
/// `inline`, so each comment is traced to its chain root; the input must be the WHOLE
/// comment set, because a page-2 reply's root can sit on page 1. Pure.
fn conversation_comments(values: Vec<BbComment>, viewer_uuid: &str) -> Vec<PrThreadOut> {
    let inline_ids = inline_thread_comment_ids(&values);
    values
        .into_iter()
        .filter(|c| !c.deleted && !c.pending && !inline_ids.contains(&c.id))
        .map(|c| from_bb_comment(c, viewer_uuid))
        .collect()
}

/// Map one non-deleted/non-pending comment onto a neutral thread. The body is the raw
/// content verbatim — inline comments carry file/line context structurally (via
/// `ReviewThreadOut.path`/`line`), not as a text prefix. `viewer_uuid` is the signed-in
/// user's braced account uuid; a missing/mismatched uuid maps `viewer_did_author` to
/// false — the safe direction (edit/delete hidden), never the reverse.
fn from_bb_comment(c: BbComment, viewer_uuid: &str) -> PrThreadOut {
    let body = c.content.map(|r| r.raw).unwrap_or_default();
    let viewer_did_author = comment_authored_by_viewer(c.user.as_ref(), viewer_uuid);
    PrThreadOut {
        author: c.user.as_ref().map(user_login).unwrap_or_default(),
        author_avatar_url: c.user.as_ref().map(user_avatar).unwrap_or_default(),
        state: String::new(),
        body,
        date: c.created_on,
        id: c.id.to_string(),
        url: html_href(&c.links),
        viewer_did_author,
        is_minimized: false,
        minimized_reason: String::new(),
        // Bitbucket doesn't model review objects — no owning review id.
        review_id: String::new(),
    }
}

/// Whether a comment's author is the signed-in viewer, by account uuid. Pure
/// (testable): an unknown viewer (empty uuid) or an author with no uuid is never
/// a match — the safe default (hides edit/delete), never exposes another user's.
fn comment_authored_by_viewer(user: Option<&BbUser>, viewer_uuid: &str) -> bool {
    if viewer_uuid.is_empty() {
        return false;
    }
    user.and_then(|u| u.uuid.as_deref()) == Some(viewer_uuid)
}

/// The unified diff for one PR. The `/diff` endpoint 302-redirects (same host) to
/// the raw unified diff; reqwest follows it keeping Authorization (see `http::CLIENT`).
/// Capped like the gh/gitlab paths.
pub async fn diff_pr(repo_path: &str, number: u64) -> AppResult<String> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let path = format!(
        "repositories/{}/{}/pullrequests/{number}/diff",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let diff = http::bb_get_text(&creds, &path, BbOpKind::Read).await?;
    let (text, _) = crate::git::diff::truncate_at_char_boundary(diff, PR_DIFF_CAP);
    Ok(text)
}

/// Validate a commit sha before it's interpolated into an API path — a hex value.
/// Rejects empty/non-hex before any network call.
fn validate_commit_sha(sha: &str) -> AppResult<()> {
    if sha.is_empty() || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::InvalidArgument(format!(
            "invalid commit id: {sha}"
        )));
    }
    Ok(())
}

/// The raw unified diff of ONE commit (`GET …/diff/{sha}` → raw diff text). Bitbucket
/// returns the unified diff directly, so no synthesis is needed. Sha validated first.
pub async fn commit_diff(repo_path: &str, sha: &str) -> AppResult<String> {
    validate_commit_sha(sha)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/diff/{sha}");
    let diff = http::bb_get_text(&creds, &path, BbOpKind::Read).await?;
    let (text, _) = crate::git::diff::truncate_at_char_boundary(diff, PR_DIFF_CAP);
    Ok(text)
}

// ── Commit comments ───────────────────────────────────────────────────────────
//
// Bitbucket commit comments live under `…/commit/{sha}/comments` — the same
// `BbComment` shape as PR comments (id / content.raw / user / inline.path+to). An
// anchored comment sends `inline: {path, to: line}`; a whole-commit one omits it.

/// List a commit's comments (`GET …/commit/{sha}/comments?pagelen=100`, deleted
/// filtered). `viewer_did_author` compares each author's uuid to the viewer's.
pub async fn commit_comments(repo_path: &str, sha: &str) -> AppResult<Vec<CommitCommentOut>> {
    validate_commit_sha(sha)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let viewer_uuid = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok()
        .and_then(|u| u.uuid)
        .unwrap_or_default();
    let page: BbPage<BbComment> = http::bb_get_json(
        &creds,
        &format!("{base}/commit/{sha}/comments?pagelen=100"),
        "commit comments",
        BbOpKind::Read,
    )
    .await?;
    Ok(page
        .values
        .into_iter()
        .filter(|c| !c.deleted)
        .map(|c| {
            let viewer_did_author = comment_authored_by_viewer(c.user.as_ref(), &viewer_uuid);
            let author = c.user.as_ref().map(user_login).unwrap_or_default();
            // `inline.path` is side-agnostic, so keep it whenever present — an
            // old-side-only anchor (a comment on a removed line) carries `from` but no
            // `to`. `line` is defined as the NEW-side line, so it stays `None` there
            // (mapping `from` into `line` would mis-anchor on the new side); the
            // comment still renders against its file rather than as whole-commit.
            let (path, line) = match &c.inline {
                Some(i) if !i.path.is_empty() => (Some(i.path.clone()), i.to),
                _ => (None, None),
            };
            CommitCommentOut {
                id: c.id.to_string(),
                author,
                body: c.content.map(|r| r.raw).unwrap_or_default(),
                created_at: c.created_on,
                viewer_did_author,
                path,
                line,
                // Bitbucket commit comments have no multi-line range concept.
                start_line: None,
                // Bitbucket has no GitHub-style diff position; anchoring is by line.
                position: None,
            }
        })
        .collect())
}

/// Post a comment on a commit (`POST …/commit/{sha}/comments`). Anchored comments
/// add `inline: {path, to: line}`; whole-commit ones send only `content.raw`.
pub async fn commit_comment_create(
    repo_path: &str,
    sha: &str,
    body: &str,
    path: Option<&str>,
    line: Option<u64>,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    validate_commit_sha(sha)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let endpoint = format!("{base}/commit/{sha}/comments");
    let mut payload = serde_json::json!({ "content": { "raw": body } });
    if let (Some(p), Some(l)) = (path, line) {
        payload["inline"] = serde_json::json!({ "path": p, "to": l });
    }
    http::bb_post_json::<serde_json::Value>(&creds, &endpoint, &payload, "commit comment").await?;
    Ok(())
}

/// Edit a commit comment (`PUT …/commit/{sha}/comments/{id}`). Empty-body guard +
/// id parse both run BEFORE the request.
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
    let cid = parse_bb_comment_id(comment_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/commit/{sha}/comments/{cid}");
    let payload = serde_json::json!({ "content": { "raw": body } });
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "commit comment").await?;
    Ok(())
}

/// Delete a commit comment (`DELETE …/commit/{sha}/comments/{id}`). Id parse runs
/// BEFORE the request.
pub async fn commit_comment_delete(repo_path: &str, sha: &str, comment_id: &str) -> AppResult<()> {
    validate_commit_sha(sha)?;
    let cid = parse_bb_comment_id(comment_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/commit/{sha}/comments/{cid}");
    http::bb_delete(&creds, &path).await
}

// ── Pipelines (CI, read) ───────────────────────────────────────────────────────

/// Collapse Bitbucket's pipeline/step state onto GitHub's two-field
/// `(status, conclusion)` model. States are PENDING/READY/IN_PROGRESS/COMPLETED;
/// completed results are SUCCESSFUL/FAILED/ERROR/STOPPED/NOT_RUN/EXPIRED.
/// `READY` and `NOT_RUN` are step-only state/result names, harmless on pipelines.
fn map_bb_pipeline_status(state_name: &str, result_name: &str) -> (String, String) {
    let (status, conclusion) = match state_name {
        "COMPLETED" => match result_name {
            "SUCCESSFUL" => ("completed", "success"),
            "FAILED" => ("completed", "failure"),
            "ERROR" => ("completed", "failure"),
            "STOPPED" => ("completed", "cancelled"),
            "NOT_RUN" => ("completed", "skipped"),
            "EXPIRED" => ("completed", "cancelled"),
            // COMPLETED with a missing/unknown result — finished, neutral.
            _ => ("completed", ""),
        },
        "IN_PROGRESS" => ("in_progress", ""),
        "PENDING" => ("queued", ""),
        "READY" => ("queued", ""),
        // Unknown/new Bitbucket state — treat as finished-neutral rather than guess.
        _ => ("completed", ""),
    };
    (status.to_string(), conclusion.to_string())
}

/// Bitbucket's pipeline trigger → a short label for the run's "workflow" slot.
fn friendly_trigger(name: &str) -> String {
    match name {
        "PUSH" => "Push",
        "MANUAL" => "Manual",
        "SCHEDULED" => "Scheduled",
        "PARENT_STEP" => "Parent step",
        "" => "Pipeline",
        other => other,
    }
    .to_string()
}

#[derive(Deserialize, Default)]
struct BbState {
    #[serde(default)]
    name: String,
    #[serde(default)]
    result: Option<BbNamed>,
}

#[derive(Deserialize, Default)]
struct BbNamed {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize, Default)]
struct BbTarget {
    #[serde(default)]
    ref_name: Option<String>,
    #[serde(default)]
    commit: Option<BbCommitRef>,
}

#[derive(Deserialize, Default)]
struct BbCommitRef {
    #[serde(default)]
    hash: String,
}

/// A pipeline as `GET …/pipelines/` returns it.
#[derive(Deserialize)]
struct BbPipeline {
    #[serde(default)]
    uuid: String,
    #[serde(default)]
    build_number: u64,
    #[serde(default)]
    state: Option<BbState>,
    #[serde(default)]
    target: Option<BbTarget>,
    #[serde(default)]
    trigger: Option<BbNamed>,
    #[serde(default)]
    created_on: String,
    #[serde(default)]
    completed_on: Option<String>,
    #[serde(default)]
    creator: Option<BbUser>,
}

/// A pipeline's creator as a run actor, keyed by the braced uuid the `creator.uuid`
/// facet filters on and named display_name → nickname → uuid; `None` without a uuid.
fn bb_run_actor(creator: BbUser) -> Option<RunActor> {
    let id = creator.uuid.filter(|u| !u.is_empty())?;
    let name = creator
        .display_name
        .filter(|n| !n.is_empty())
        .or(creator.nickname.filter(|n| !n.is_empty()))
        .unwrap_or_else(|| id.clone());
    Some(RunActor { name, id })
}

/// The state/result names of a pipeline or step (helper for the mapper).
fn state_and_result(state: &Option<BbState>) -> (String, String) {
    match state {
        Some(s) => (
            s.name.clone(),
            s.result
                .as_ref()
                .map(|r| r.name.clone())
                .unwrap_or_default(),
        ),
        None => (String::new(), String::new()),
    }
}

fn pipeline_url(ws: &str, slug: &str, build_number: u64) -> String {
    format!("https://bitbucket.org/{ws}/{slug}/pipelines/results/{build_number}")
}

fn from_bb_pipeline(p: BbPipeline, ws: &str, slug: &str) -> WorkflowRun {
    let (state_name, result_name) = state_and_result(&p.state);
    let (status, conclusion) = map_bb_pipeline_status(&state_name, &result_name);
    let ref_name = p
        .target
        .as_ref()
        .and_then(|t| t.ref_name.clone())
        .filter(|s| !s.is_empty());
    let head_sha = p
        .target
        .as_ref()
        .and_then(|t| t.commit.as_ref())
        .map(|c| c.hash.clone())
        .unwrap_or_default();
    let trigger = p.trigger.map(|t| t.name).unwrap_or_default();
    let display_title = ref_name
        .clone()
        .map(|r| format!("Pipeline #{} · {r}", p.build_number))
        .unwrap_or_else(|| format!("Pipeline #{}", p.build_number));
    WorkflowRun {
        id: p.build_number,
        number: p.build_number,
        display_title,
        status,
        conclusion,
        workflow_name: friendly_trigger(&trigger),
        // Bitbucket has no per-workflow entity; pipelines are re-run by build number.
        workflow_database_id: 0,
        head_branch: ref_name.unwrap_or_default(),
        event: trigger.to_ascii_lowercase(),
        created_at: p.created_on.clone(),
        // Never leave started_at empty — Insights filters on it (same rule as gitlab).
        started_at: p.created_on.clone(),
        updated_at: p
            .completed_on
            .filter(|s| !s.is_empty())
            .unwrap_or(p.created_on),
        url: pipeline_url(ws, slug, p.build_number),
        head_sha,
        actor: p.creator.and_then(bb_run_actor),
    }
}

/// Bitbucket has no per-workflow entity, so a workflow facet is refused before any
/// network rather than answered with every pipeline.
fn refuse_workflow_facet(filters: &RunFilters) -> AppResult<()> {
    if filters.workflow_id.is_some() {
        return Err(AppError::InvalidArgument(
            "Bitbucket pipelines have no workflow filter".into(),
        ));
    }
    Ok(())
}

fn bb_status_values(status: Option<&str>) -> Vec<&str> {
    match status {
        None | Some("") => Vec::new(),
        Some("FAILED") => vec!["FAILED", "ERROR"],
        Some(value) => vec![value],
    }
}

fn pipelines_list_path(
    ws: &str,
    slug: &str,
    pagelen: u32,
    page: u32,
    filters: &RunFilters,
    status: Option<&str>,
) -> String {
    let mut path = format!(
        "repositories/{}/{}/pipelines/?sort=-created_on&pagelen={pagelen}&page={page}",
        encode_query_value(ws),
        encode_query_value(slug),
    );
    for (key, value) in [
        ("target.branch", filters.branch.as_deref()),
        ("trigger_type", filters.event.as_deref()),
        ("status", status),
        ("creator.uuid", filters.actor.as_deref()),
    ] {
        if let Some(v) = value.filter(|s| !s.is_empty()) {
            path.push_str(&format!("&{key}={}", encode_query_value(v)));
        }
    }
    path
}

struct StatusStream {
    items: Vec<BbPipeline>,
    size: Option<u64>,
    more: bool,
}

async fn collect_status_stream<F, Fut>(need: usize, mut fetch: F) -> AppResult<StatusStream>
where
    F: FnMut(u32) -> Fut,
    Fut: std::future::Future<Output = AppResult<BbPage<BbPipeline>>>,
{
    let mut stream = StatusStream {
        items: Vec::new(),
        size: None,
        more: false,
    };
    let mut page_no = 1;
    loop {
        let page = fetch(page_no).await?;
        if page_no == 1 {
            stream.size = page.size;
        }
        let empty = page.values.is_empty();
        stream.more = !empty && page.next.is_some();
        stream.items.extend(page.values);
        if stream.items.len() >= need || page.next.is_none() || empty {
            return Ok(stream);
        }
        page_no += 1;
    }
}

fn merge_status_streams(
    streams: Vec<StatusStream>,
    per_page: usize,
    page_num: usize,
) -> (Vec<BbPipeline>, Option<u64>, bool) {
    let total = streams.iter().map(|stream| stream.size).sum();
    let more = streams.iter().any(|stream| stream.more);
    let mut items: Vec<_> = streams
        .into_iter()
        .flat_map(|stream| stream.items)
        .collect();
    let mut seen = std::collections::HashSet::new();
    // Both identity fields have serde defaults, so (0, "") cannot establish a duplicate.
    items.retain(|p| {
        (p.build_number == 0 && p.uuid.is_empty()) || seen.insert((p.build_number, p.uuid.clone()))
    });
    // Descending build numbers order by creation, avoiding varying-precision created_on strings.
    items.sort_by_key(|p| std::cmp::Reverse(p.build_number));
    let end = page_num.saturating_mul(per_page);
    let start = page_num.saturating_sub(1).saturating_mul(per_page);
    let has_more = items.len() > end || more;
    let page = items.into_iter().skip(start).take(per_page).collect();
    (page, total, has_more)
}

/// One page of pipelines, newest first; `page` is 1-based and filters retain their
/// wire values (event → `trigger_type`, actor → `creator.uuid`). Failed reads both
/// FAILED and ERROR because rows label them alike, at a cost growing with depth:
/// at most `2 * ceil(page * limit / 100)` requests with full pages after clamping page and limit.
/// Other statuses take one request. Paths keep the required `pipelines/` slash;
/// page numbers advance locally, never following the envelope's `next` URL.
pub async fn run_page(
    repo_path: &str,
    limit: u32,
    page: u32,
    filters: RunFilters,
) -> AppResult<CiRunPage> {
    refuse_workflow_facet(&filters)?;
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let per_page = limit.clamp(1, 100);
    let page_num = page.max(1);
    let statuses = bb_status_values(filters.status.as_deref());
    if let [first, second] = statuses[..] {
        let need = (per_page as usize).saturating_mul(page_num as usize);
        let collect_stream = |status| {
            let (creds, ws, slug, filters) = (&creds, &ws, &slug, &filters);
            collect_status_stream(need, move |stream_page| {
                let path = pipelines_list_path(ws, slug, 100, stream_page, filters, Some(status));
                async move { http::bb_get_json(creds, &path, "pipelines", BbOpKind::Read).await }
            })
        };
        let (failed, error) = tokio::try_join!(
            Box::pin(collect_stream(first)),
            Box::pin(collect_stream(second)),
        )?;
        let streams = vec![failed, error];
        let (items, total_count, has_more) =
            merge_status_streams(streams, per_page as usize, page_num as usize);
        return Ok(CiRunPage {
            total_count,
            has_more,
            runs: items
                .into_iter()
                .map(|p| from_bb_pipeline(p, &ws, &slug))
                .collect(),
        });
    }
    let path = pipelines_list_path(
        &ws,
        &slug,
        per_page,
        page_num,
        &filters,
        statuses.first().copied(),
    );
    let fetched: BbPage<BbPipeline> =
        http::bb_get_json(&creds, &path, "pipelines", BbOpKind::Read).await?;
    Ok(CiRunPage {
        total_count: fetched.size,
        has_more: fetched.next.is_some(),
        runs: fetched
            .values
            .into_iter()
            .map(|p| from_bb_pipeline(p, &ws, &slug))
            .collect(),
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

/// A pipeline step (`{uuid, name?, state{name, result{name}}, …}`). No numeric id.
#[derive(Deserialize)]
struct BbStep {
    #[serde(default)]
    uuid: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    state: Option<BbState>,
    #[serde(default, deserialize_with = "null_to_default")]
    started_on: String,
    #[serde(default, deserialize_with = "null_to_default")]
    completed_on: String,
}

/// Percent-encode a braced pipeline/step UUID for use in a path segment. Literal
/// braces 400; `{`→`%7B`, `}`→`%7D` (and any other reserved byte encoded too).
fn encode_uuid(uuid: &str) -> String {
    let mut out = String::with_capacity(uuid.len() + 6);
    for b in uuid.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Resolve one pipeline by build number: primary `GET …/pipelines/{n}`, falling back to
/// `GET …/pipelines/?q=build_number={n}` (taking the single value) when the primary 404s.
async fn resolve_pipeline(
    creds: &BbCredentials,
    ws: &str,
    slug: &str,
    build_number: u64,
) -> AppResult<BbPipeline> {
    let ws_e = encode_query_value(ws);
    let slug_e = encode_query_value(slug);
    let primary = format!("repositories/{ws_e}/{slug_e}/pipelines/{build_number}");
    // `bb_get_json` maps every non-2xx to `AppError::Bitbucket` with no status, so
    // the fallback must gate on the raw status: only a genuine 404 warrants the
    // second request (401/429/… should surface, not fire a doomed retry).
    let (status, body) = http::bb_get_text_status(creds, &primary).await?;
    if (200..300).contains(&status) {
        serde_json::from_str::<BbPipeline>(&body).map_err(|e| {
            http::bb_unreadable(
                "the pipeline",
                format!("could not parse Bitbucket pipeline: {e}"),
            )
        })
    } else if status == 404 {
        // Fallback: query by build_number and take the single match.
        let q = format!(
            "repositories/{ws_e}/{slug_e}/pipelines/?q=build_number={build_number}&pagelen=1"
        );
        let page: BbPage<BbPipeline> =
            http::bb_get_json(creds, &q, "pipeline", BbOpKind::Read).await?;
        page.values.into_iter().next().ok_or_else(|| {
            AppError::Bitbucket(format!(
                "no Bitbucket pipeline with build number {build_number}"
            ))
        })
    } else {
        Err(AppError::Bitbucket(http::bb_error_detail(
            status,
            &body,
            BbOpKind::Read,
        )))
    }
}

/// The pipeline's steps (`GET …/pipelines/{uuid}/steps/`). Braced UUID percent-encoded.
async fn pipeline_steps(
    creds: &BbCredentials,
    ws: &str,
    slug: &str,
    uuid: &str,
) -> AppResult<Vec<BbStep>> {
    let path = format!(
        "repositories/{}/{}/pipelines/{}/steps/?pagelen=100",
        encode_query_value(ws),
        encode_query_value(slug),
        encode_uuid(uuid),
    );
    http::bb_get_json::<BbPage<BbStep>>(creds, &path, "steps", BbOpKind::Read)
        .await
        .map(|p| p.values)
}

fn from_bb_step(index: usize, s: BbStep, pipeline_uuid: &str, url: &str) -> RunJob {
    let (state_name, result_name) = state_and_result(&s.state);
    let (status, conclusion) = map_bb_pipeline_status(&state_name, &result_name);
    let name = s
        .name
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("Step {}", index + 1));
    RunJob {
        // Synthetic — Bitbucket steps have no numeric id; this is only a UI key.
        id: (index + 1) as u64,
        name,
        status,
        conclusion,
        started_at: s.started_on,
        completed_at: s.completed_on,
        url: url.to_string(),
        steps: Vec::new(),
        // The real handle for fetching this step's log (raw braced UUIDs).
        log_ref: Some(format!("{pipeline_uuid}/{}", s.uuid)),
    }
}

/// One pipeline with its steps mapped onto `RunDetail`.
pub async fn view_run(repo_path: &str, run_id: u64) -> AppResult<RunDetail> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let p = resolve_pipeline(&creds, &ws, &slug, run_id).await?;
    let uuid = p.uuid.clone();
    let (state_name, result_name) = state_and_result(&p.state);
    let (status, conclusion) = map_bb_pipeline_status(&state_name, &result_name);
    let ref_name = p
        .target
        .as_ref()
        .and_then(|t| t.ref_name.clone())
        .filter(|s| !s.is_empty());
    let head_sha = p
        .target
        .as_ref()
        .and_then(|t| t.commit.as_ref())
        .map(|c| c.hash.clone())
        .unwrap_or_default();
    let trigger = p.trigger.map(|t| t.name).unwrap_or_default();
    let url = pipeline_url(&ws, &slug, run_id);
    let display_title = ref_name
        .clone()
        .map(|r| format!("Pipeline #{run_id} · {r}"))
        .unwrap_or_else(|| format!("Pipeline #{run_id}"));

    let steps = pipeline_steps(&creds, &ws, &slug, &uuid).await?;
    let jobs = steps
        .into_iter()
        .enumerate()
        .map(|(i, s)| from_bb_step(i, s, &uuid, &url))
        .collect();

    Ok(RunDetail {
        id: run_id,
        number: run_id,
        display_title,
        status,
        conclusion,
        workflow_name: friendly_trigger(&trigger),
        head_branch: ref_name.unwrap_or_default(),
        event: trigger.to_ascii_lowercase(),
        created_at: p.created_on,
        url,
        head_sha,
        jobs,
    })
}

/// Keep at most `cap` bytes, preferring the tail (CI failures land at the end), on a
/// char boundary. Mirrors the gitlab/gh log truncation.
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

/// Shown when a step's log has aged out — Bitbucket expires older pipeline logs, at
/// which point the log endpoint returns a plain 404 (no redirect). This is a normal
/// state for old pipelines, not an error, so it reads as informative text.
const EXPIRED_LOG_MESSAGE: &str =
    "Logs for this step are no longer available — Bitbucket expires older pipeline logs.";

/// Fetch one pipeline step's log from ALREADY-RESOLVED credentials + workspace/slug and
/// the bare uuids, so `run_failed_logs` can loop over failed steps without re-reading the
/// keyring and re-spawning `git remote get-url origin` once per step.
///
/// The `…/steps/{uuid}/log` endpoint 307-redirects CROSS-HOST to a pre-signed S3 URL;
/// reqwest strips Authorization on that hop (see `http::CLIENT`). Capped at 60_000 chars,
/// empty → placeholder. A 404 means the log EXPIRED (Bitbucket prunes old logs) — normal,
/// so it returns [`EXPIRED_LOG_MESSAGE`] as `Ok`; any other non-2xx errors.
async fn step_log_raw(
    creds: &BbCredentials,
    ws: &str,
    slug: &str,
    pipeline_uuid: &str,
    step_uuid: &str,
) -> AppResult<String> {
    let path = format!(
        "repositories/{}/{}/pipelines/{}/steps/{}/log",
        encode_query_value(ws),
        encode_query_value(slug),
        encode_uuid(pipeline_uuid),
        encode_uuid(step_uuid),
    );
    let (status, body) = http::bb_get_text_status(creds, &path).await?;
    if status == 404 {
        return Ok(EXPIRED_LOG_MESSAGE.to_string());
    }
    if !(200..300).contains(&status) {
        return Err(AppError::Bitbucket(http::bb_error_detail(
            status,
            &body,
            BbOpKind::Read,
        )));
    }
    let text = if body.trim().is_empty() {
        "This step produced no log output.".to_string()
    } else {
        body
    };
    Ok(tail_cap(text, CI_STEP_LOG_CAP))
}

/// Fetch one step's log via `log_ref` (`"{pipeline_uuid}/{step_uuid}"`, RAW braces) —
/// the single-step command entry point. Parses the ref, resolves credentials +
/// workspace/slug, then delegates to [`step_log_raw`].
pub async fn step_logs(repo_path: &str, log_ref: &str) -> AppResult<String> {
    let (pipeline_uuid, step_uuid) = log_ref
        .split_once('/')
        .ok_or_else(|| AppError::InvalidArgument("a step log reference is required".into()))?;
    if pipeline_uuid.is_empty() || step_uuid.is_empty() {
        return Err(AppError::InvalidArgument(
            "a step log reference is required".into(),
        ));
    }
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    step_log_raw(&creds, &ws, &slug, pipeline_uuid, step_uuid).await
}

/// The failed steps' logs for a pipeline, concatenated — Bitbucket's analogue of
/// `gh run view --log-failed`. Resolves the pipeline, lists steps, fetches the log of
/// each step whose result is FAILED/ERROR, with `===== {name} =====` separators.
pub async fn run_failed_logs(repo_path: &str, run_id: u64) -> AppResult<String> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let p = resolve_pipeline(&creds, &ws, &slug, run_id).await?;
    let uuid = p.uuid.clone();
    let steps = pipeline_steps(&creds, &ws, &slug, &uuid).await?;
    let failed: Vec<&BbStep> = steps
        .iter()
        .filter(|s| {
            let (_, result) = state_and_result(&s.state);
            result == "FAILED" || result == "ERROR"
        })
        .collect();
    if failed.is_empty() {
        return Ok("No failed steps in this pipeline.".to_string());
    }
    let mut text = String::new();
    let mut attempted = 0;
    let mut succeeded = 0;
    let mut last_failure = None;
    for (i, step) in steps.iter().enumerate() {
        let (_, result) = state_and_result(&step.state);
        if result != "FAILED" && result != "ERROR" {
            continue;
        }
        if text.len() > CI_RUN_LOG_CAP {
            text.push_str(&format!(
                "({} more failed steps not shown)\n",
                failed.len() - attempted
            ));
            break;
        }
        attempted += 1;
        let name = step
            .name
            .clone()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("Step {}", i + 1));
        // An expired log returns the placeholder (Ok), a hard failure an Err — either
        // way make the section say so rather than leave a bare header. Calls
        // `step_log_raw` directly to avoid re-resolving creds/ws/slug per step.
        let log = match step_log_raw(&creds, &ws, &slug, &uuid, &step.uuid).await {
            Ok(l) => {
                succeeded += 1;
                if l == EXPIRED_LOG_MESSAGE {
                    "(log unavailable — expired)".to_string()
                } else if l.trim().is_empty() {
                    "(log unavailable)".to_string()
                } else {
                    l
                }
            }
            Err(e) => {
                last_failure = Some(e);
                "(log unavailable)".to_string()
            }
        };
        text.push_str(&format!("===== {name} =====\n"));
        text.push_str(log.trim_end());
        text.push_str("\n\n");
    }
    crate::github::pr::ci_list_outcome(tail_cap(text, CI_RUN_LOG_CAP), succeeded, last_failure)
}

/// The repo's web URL for "View on Bitbucket".
pub async fn repo_url(repo_path: &str) -> AppResult<String> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    Ok(format!("https://bitbucket.org/{ws}/{slug}"))
}

// ── Pull requests (write) ───────────────────────────────────────────────────────

/// The `repositories/{ws}/{slug}` path prefix every write shares — resolve the
/// workspace/slug from the origin remote and percent-encode both segments.
async fn repo_base(repo_path: &str) -> AppResult<String> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    Ok(format!(
        "repositories/{}/{}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    ))
}

/// Post a comment on a pull request (`POST …/pullrequests/{n}/comments`,
/// `{"content":{"raw": body}}`). The created comment is ignored — the frontend
/// refetches the thread.
pub async fn comment_pr(repo_path: &str, number: u64, body: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/comments");
    let payload = serde_json::json!({ "content": { "raw": body } });
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "comment").await?;
    Ok(())
}

/// Parse a comment id (a comment id, sent as a string over IPC) to the numeric id
/// Bitbucket's comment endpoints take — a pre-mutation guard, before any network
/// call.
fn parse_bb_comment_id(comment_id: &str) -> AppResult<u64> {
    comment_id
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::InvalidArgument(format!("invalid comment id: {comment_id}")))
}

/// Edit a PR comment's body (`PUT …/pullrequests/{n}/comments/{cid}`,
/// `{"content":{"raw": body}}`). Empty-body guard + comment-id parse both run
/// BEFORE the request.
pub async fn edit_pr_comment(
    repo_path: &str,
    number: u64,
    comment_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let cid = parse_bb_comment_id(comment_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/comments/{cid}");
    let payload = serde_json::json!({ "content": { "raw": body } });
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "comment").await?;
    Ok(())
}

/// Delete a PR comment (`DELETE …/pullrequests/{n}/comments/{cid}`). Comment-id
/// parse runs BEFORE the request.
pub async fn delete_pr_comment(repo_path: &str, number: u64, comment_id: &str) -> AppResult<()> {
    let cid = parse_bb_comment_id(comment_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/comments/{cid}");
    http::bb_delete(&creds, &path).await
}

/// The set of comment ids whose parent-chain ROOT carries `inline` — i.e. every
/// comment that belongs to an inline (diff-anchored) thread, root or reply. Used
/// to exclude thread replies from the flat conversation list: a reply carries
/// `parent` but not `inline` (probed), so an `inline.is_none()` filter alone
/// leaks it into the timeline while `group_bb_threads` ALSO nests it in its
/// thread (double render). Walks the same bounded parent chain as
/// `group_bb_threads`/`root_for`, building the parent map from the same comment
/// set. A reply whose chain root is a plain (non-inline) comment is NOT in the
/// set — it stays in the flat list, unchanged.
fn inline_thread_comment_ids(comments: &[BbComment]) -> std::collections::HashSet<u64> {
    // Full-topology parent map (child id -> parent id) over ALL comments, so a
    // reply can still walk THROUGH a deleted/pending intermediate up to its root.
    let parent_of: std::collections::HashMap<u64, u64> = comments
        .iter()
        .filter_map(|c| c.parent.as_ref().map(|p| (c.id, p.id)))
        .collect();
    // Roots that anchor an inline thread — an inline comment with no parent.
    let inline_roots: std::collections::HashSet<u64> = comments
        .iter()
        .filter(|c| c.inline.is_some() && c.parent.is_none())
        .map(|c| c.id)
        .collect();
    let bound = comments.len().saturating_add(1);
    comments
        .iter()
        .filter(|c| {
            // Walk this comment's parent chain (bounded, cycle-safe): it belongs
            // to an inline thread iff the chain reaches an inline root.
            let mut id = c.id;
            for _ in 0..bound {
                if inline_roots.contains(&id) {
                    return true;
                }
                match parent_of.get(&id) {
                    Some(&pid) => id = pid,
                    None => return false,
                }
            }
            false
        })
        .map(|c| c.id)
        .collect()
}

/// Group a flat list of PR comments into file:line-anchored review threads. Pure
/// (unit-tested). A thread ROOT is an inline comment with no parent; replies
/// attach to their root by walking the `parent` chain (a reply's parent may itself
/// be a reply). Deleted / pending comments are dropped first. Threads and their
/// comments are ordered oldest-first (Bitbucket returns comments oldest-first).
/// `viewer_uuid` is the signed-in user's braced account uuid (empty = unknown → every
/// `viewer_did_author` false), compared per comment via [`comment_authored_by_viewer`].
fn group_bb_threads(comments: Vec<BbComment>, viewer_uuid: &str) -> Vec<ReviewThreadOut> {
    // Chain topology (child id -> parent id) is built from ALL fetched comments,
    // including deleted/pending ones: they still carry id + parent, so a live reply
    // whose INTERMEDIATE parent was deleted can still walk THROUGH it up to a
    // surviving root. We only RENDER live comments (below) — a reply whose chain
    // root is itself deleted/absent still drops (correct orphan handling).
    let parent_of: std::collections::HashMap<u64, u64> = comments
        .iter()
        .filter_map(|c| c.parent.as_ref().map(|p| (c.id, p.id)))
        .collect();
    let chain_len = comments.len();

    // Keep only real comments, preserving order — these are the ones we render.
    let live: Vec<BbComment> = comments
        .into_iter()
        .filter(|c| !c.deleted && !c.pending)
        .collect();

    // A thread root is a LIVE inline comment with no parent. Record its order so
    // threads come out in the order their roots appear.
    let mut root_order: Vec<u64> = Vec::new();
    let mut is_root: std::collections::HashSet<u64> = std::collections::HashSet::new();
    for c in &live {
        if c.inline.is_some() && c.parent.is_none() {
            root_order.push(c.id);
            is_root.insert(c.id);
        }
    }

    // Resolve any comment id to the root of its thread by walking parents through
    // the full-topology map (bounded by the full comment count, so a malformed
    // cycle can't loop forever).
    let root_for = |mut id: u64| -> Option<u64> {
        for _ in 0..chain_len.saturating_add(1) {
            if is_root.contains(&id) {
                return Some(id);
            }
            match parent_of.get(&id) {
                Some(&pid) => id = pid,
                None => return None,
            }
        }
        None
    };

    // Bucket each live comment under its root (roots include themselves).
    let mut buckets: std::collections::HashMap<u64, Vec<&BbComment>> =
        std::collections::HashMap::new();
    for c in &live {
        if let Some(root) = root_for(c.id) {
            buckets.entry(root).or_default().push(c);
        }
    }

    root_order
        .into_iter()
        .filter_map(|root_id| {
            let mut group = buckets.remove(&root_id)?;
            // Oldest-first within the thread — Bitbucket already returns comments
            // in ascending creation order, so sort by id to be robust to paging.
            group.sort_by_key(|c| c.id);
            let root = group.iter().find(|c| c.id == root_id)?;
            let inline = root.inline.as_ref()?;
            let (side, line) = match (inline.to, inline.from) {
                (Some(to), _) => ("new", to as u32),
                (None, Some(from)) => ("old", from as u32),
                (None, None) => ("new", 0u32),
            };
            let comments: Vec<PrThreadOut> = group
                .into_iter()
                .map(|c| PrThreadOut {
                    viewer_did_author: comment_authored_by_viewer(c.user.as_ref(), viewer_uuid),
                    author: c.user.as_ref().map(user_login).unwrap_or_default(),
                    author_avatar_url: c.user.as_ref().map(user_avatar).unwrap_or_default(),
                    state: String::new(),
                    body: c
                        .content
                        .as_ref()
                        .map(|r| r.raw.clone())
                        .unwrap_or_default(),
                    date: c.created_on.clone(),
                    id: c.id.to_string(),
                    url: html_href(&c.links),
                    is_minimized: false,
                    minimized_reason: String::new(),
                    // Bitbucket doesn't model review objects — no owning review id.
                    review_id: String::new(),
                })
                .collect();
            Some(ReviewThreadOut {
                id: root_id.to_string(),
                path: inline.path.clone(),
                line,
                // Bitbucket inline anchors are single-line (`to`/`from`), with no
                // multi-line range concept — always 0.
                start_line: 0,
                side: side.into(),
                // Bitbucket surfaced no `resolution` field on any probed comment
                // (three repos, incl. inline) — thread-resolution stays unwired.
                is_resolved: false,
                // No Bitbucket "outdated" concept on comments.
                is_outdated: false,
                // Bitbucket exposes no unified-diff excerpt on comments — empty.
                diff_hunk: String::new(),
                // Bitbucket doesn't model review objects here (pr_view emits no
                // reviews), so there's no owning review id to attach.
                review_id: String::new(),
                comments,
            })
        })
        .collect()
}

/// Fetch a PR's comments, following `next` up to 5 pages (500 at `pagelen=100`, the
/// `workspace_members`/`pr_tasks` idiom). `comments_path` is the `…/comments` endpoint
/// WITHOUT a query string, because `view_pr`'s base already carries the
/// `/pullrequests/{n}` suffix while `review_threads`' `repo_base` does not. Both readers
/// need ALL pages — they resolve parent chains / inline-thread roots across the full set,
/// so truncating at one page orphans reply chains and drops threads on busy PRs.
async fn fetch_all_pr_comments(
    creds: &http::BbCredentials,
    comments_path: &str,
) -> AppResult<(Vec<BbComment>, bool)> {
    bb_paginate_with_truncation(creds, format!("{comments_path}?pagelen=100"), "comments").await
}

/// File:line-anchored review threads on a PR — Bitbucket inline comments grouped with
/// their reply chains. Own fetch, kept separate from `view_pr`'s conversation read; reads
/// all comment pages because `group_bb_threads` walks parent chains across ALL comments.
pub async fn review_threads(repo_path: &str, number: u64) -> AppResult<ReviewThreadsOut> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;

    // Resolve the viewer's uuid once (tolerant — a failure just hides edit/delete; it
    // must not fail the read). Drives `viewer_did_author` in the grouping.
    let viewer_uuid = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok()
        .and_then(|u| u.uuid)
        .unwrap_or_default();

    // `repo_base` has no `/pullrequests/{n}` suffix, so add it for the endpoint.
    let (comments, threads_truncated) =
        fetch_all_pr_comments(&creds, &format!("{base}/pullrequests/{number}/comments")).await?;
    Ok(ReviewThreadsOut {
        threads: group_bb_threads(comments, &viewer_uuid),
        threads_truncated,
    })
}

/// Reply in an existing review thread (`POST …/comments`, `{"content":{"raw"},
/// "parent":{"id"}}`). `thread_id` is the root comment id.
pub async fn reply_thread(
    repo_path: &str,
    number: u64,
    thread_id: &str,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a reply is required".into()));
    }
    let parent_id: u64 = thread_id
        .parse()
        .map_err(|_| AppError::InvalidArgument(format!("invalid thread id: {thread_id}")))?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/comments");
    let payload = serde_json::json!({
        "content": { "raw": body },
        "parent": { "id": parent_id },
    });
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "reply").await?;
    Ok(())
}

/// Create a NEW file:line-anchored review thread on a PR (`POST
/// …/pullrequests/{n}/comments` with `inline: {path, to|from: line}`). `side` is
/// `"new"`/`"old"` — "new" anchors on the added side (`to`), "old" on the removed
/// side (`from`). `start_line` is GitHub-only (multi-line range); Bitbucket anchors
/// at `line`, so it's ignored.
#[allow(clippy::too_many_arguments)]
pub async fn thread_create(
    repo_path: &str,
    number: u64,
    path: &str,
    line: u64,
    side: &str,
    _start_line: Option<u64>,
    body: &str,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    if path.is_empty() {
        return Err(AppError::InvalidArgument("a file path is required".into()));
    }
    let inline = match side {
        "new" => serde_json::json!({ "path": path, "to": line }),
        "old" => serde_json::json!({ "path": path, "from": line }),
        other => {
            return Err(AppError::InvalidArgument(format!("invalid side: {other}")));
        }
    };
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let endpoint = format!("{base}/pullrequests/{number}/comments");
    let payload = serde_json::json!({ "content": { "raw": body }, "inline": inline });
    http::bb_post_json::<serde_json::Value>(&creds, &endpoint, &payload, "review comment").await?;
    Ok(())
}

/// Resolve / unresolve a review thread. Bitbucket surfaced no comment-resolution
/// field or endpoint on any probed comment (three repos), so this is unwired —
/// `mr_thread_resolve` is false for Bitbucket and the command errors if reached.
pub async fn resolve_thread(
    _repo_path: &str,
    _number: u64,
    _thread_id: &str,
    _resolved: bool,
) -> AppResult<()> {
    Err(AppError::Bitbucket(
        "resolving comment threads is not supported".into(),
    ))
}

/// Decline (close) a pull request (`POST …/pullrequests/{n}/decline`, no body). A
/// declined Bitbucket PR CANNOT be reopened (via API or web — BCLOUD-4954), so there
/// is no reopen counterpart; `forge_pr_reopen` errors for Bitbucket by design.
pub async fn decline_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/decline");
    http::bb_post_empty(&creds, &path).await
}

/// Map the neutral merge-strategy string onto Bitbucket's `merge_strategy` enum.
/// Pure (testable). Unknown strategies error rather than silently defaulting.
fn map_merge_strategy(strategy: &str) -> AppResult<&'static str> {
    match strategy {
        "merge" => Ok("merge_commit"),
        "squash" => Ok("squash"),
        "fast_forward" => Ok("fast_forward"),
        other => Err(AppError::InvalidArgument(format!(
            "unsupported Bitbucket merge strategy: {other}"
        ))),
    }
}

/// The `{task_status}` envelope of a merge poll (`GET {location}`).
#[derive(Deserialize)]
struct BbMergeTask {
    #[serde(default)]
    task_status: String,
}

/// The `message` a Bitbucket merge sends, refused over Bitbucket's 128 KiB cap.
fn bb_merge_message(m: &crate::forge::MergeMessage) -> AppResult<String> {
    let text = crate::forge::merge_message_text(m);
    if text.len() > 131_072 {
        return Err(AppError::InvalidArgument(format!(
            "Bitbucket limits a commit message to 128 KiB, and this one is {} KiB.",
            text.len().div_ceil(1024)
        )));
    }
    Ok(text)
}

/// The merge POST's body; without a message it is the three-key object Bitbucket
/// always received, so its own default message goes through.
fn merge_payload(
    merge_strategy: &str,
    close_source_branch: bool,
    message: Option<&str>,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "type": "pullrequest",
        "merge_strategy": merge_strategy,
        "close_source_branch": close_source_branch,
    });
    if let Some(message) = message {
        payload["message"] = serde_json::Value::from(message);
    }
    payload
}

const BB_DECLINED_REFUSAL: &str =
    "This pull request was declined on Bitbucket, so nothing was merged.";
const BB_SUPERSEDED_REFUSAL: &str =
    "This pull request was superseded on Bitbucket, so nothing was merged.";
const BB_MERGED_REFUSAL: &str =
    "This pull request was already merged on Bitbucket, so there was nothing left to merge.";
const BB_UNREACHABLE_LEAD: &str = "Couldn't reach Bitbucket to confirm this pull request is still open, so nothing was merged. Try again.";
const BB_UNCONFIRMED_LEAD: &str = "Couldn't confirm this pull request is still open on Bitbucket, so nothing was merged. Try again.";

/// The state-only read's request path.
fn pr_merge_state_path(base: &str, number: u64) -> String {
    format!("{base}/pullrequests/{number}?fields=state")
}

/// The state-only read ahead of the merge POST.
async fn pr_merge_state_read(
    creds: &BbCredentials,
    base: &str,
    number: u64,
) -> Result<Vec<u8>, http::BbGetFailure> {
    http::bb_get_json_bytes(creds, &pr_merge_state_path(base, number), BbOpKind::Read).await
}

/// `OPEN` or an unknown state lets the merge go; `DECLINED`, `SUPERSEDED` and `MERGED`
/// refuse (matched exactly, as `map_bb_pr_state` does), and so does a read that failed
/// or didn't answer with a JSON object.
fn bb_merge_guard_outcome(read: Result<Vec<u8>, http::BbGetFailure>) -> AppResult<()> {
    let body = read.map_err(bb_merge_guard_failed)?;
    // Strict UTF-8: a lossy decode turns an invalid byte in `state` into an unknown state,
    // which would proceed.
    let value = match serde_json::from_slice::<serde_json::Value>(&body) {
        Ok(value) if value.is_object() => value,
        Ok(_) => {
            return Err(AppError::Bitbucket(format!(
                "{BB_UNCONFIRMED_LEAD}\ncould not parse Bitbucket pull request: the answer was not a JSON object"
            )))
        }
        Err(e) => {
            return Err(AppError::Bitbucket(format!(
                "{BB_UNCONFIRMED_LEAD}\ncould not parse Bitbucket pull request: {e}"
            )))
        }
    };
    let refusal = match value.get("state").and_then(serde_json::Value::as_str) {
        Some("DECLINED") => BB_DECLINED_REFUSAL,
        Some("SUPERSEDED") => BB_SUPERSEDED_REFUSAL,
        Some("MERGED") => BB_MERGED_REFUSAL,
        _ => return Ok(()),
    };
    Err(AppError::Bitbucket(refusal.into()))
}

/// A failed state read refuses the merge. A transport failure (sending or reading the
/// body) leads with "Couldn't reach", which the frontend's network rewrite keeps; any
/// other failure, an HTTP answer included, leads with "Couldn't confirm"; a missing
/// account passes through as itself.
fn bb_merge_guard_failed(failure: http::BbGetFailure) -> AppError {
    let (lead, e) = match failure {
        http::BbGetFailure::Transport(e) => (BB_UNREACHABLE_LEAD, e),
        http::BbGetFailure::Other(e) => (BB_UNCONFIRMED_LEAD, e),
    };
    let detail = match e {
        AppError::BitbucketNotConfigured => return e,
        AppError::Bitbucket(text) => text,
        other => crate::forge::error_detail(other),
    };
    AppError::Bitbucket(format!("{lead}\n{detail}"))
}

/// Merge a pull request (`POST …/pullrequests/{n}/merge`). Bitbucket has no
/// expected-hash guard (the caller's `sha` is dropped upstream); `close_source_branch`
/// auto-deletes the source branch. Small repos merge SYNCHRONOUSLY (200); large/slow
/// merges return 202 with a `Location` task-status URL we poll until `SUCCESS`. Any other
/// status errors via [`http::http_error`] (an already-closed PR surfaces its 400), or the
/// body read's own error when that read failed. The body is never consulted on a 200
/// (merged) or a 202: a 202 with a non-empty `Location` is queued (the poll decides), and
/// one without errors. Each message in `messages` already passed the shape checks; the
/// slot is chosen after this function's own strategy check, before credentials load.
pub async fn merge_pr(
    repo_path: &str,
    number: u64,
    strategy: &str,
    delete_branch: bool,
    messages: crate::forge::MergeMessages,
) -> AppResult<()> {
    let merge_strategy = map_merge_strategy(strategy)?;
    let message = crate::forge::single_commit_message(strategy, &["fast_forward"], messages)?;
    let text = message.as_ref().map(bb_merge_message).transpose()?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    bb_merge_guard_outcome(pr_merge_state_read(&creds, &base, number).await)?;
    let path = format!("{base}/pullrequests/{number}/merge");
    let payload = merge_payload(merge_strategy, delete_branch, text.as_deref());
    let (status, location, body) =
        http::bb_send_request_split(&creds, reqwest::Method::POST, &path, Some(&payload)).await?;
    match merge_answer(status, location, body)? {
        // Asynchronous merge — poll the task-status URL from the Location header.
        Some(task_url) => poll_merge_task(&creds, &task_url).await,
        // Synchronous merge — done.
        None => Ok(()),
    }
}

/// A draft of Bitbucket's default merge message, composed locally (Bitbucket's API
/// doesn't expose it, so the reply marks it inexact). The squash draft keeps the PR
/// title paragraph and lists the commits oldest first; `Approved-by:` trailers aren't
/// reproduced.
fn bb_default_merge_draft(
    source_branch: &str,
    number: u64,
    pr_title: &str,
    commits: Option<&[String]>,
) -> crate::forge::MergeMessage {
    let mut body = pr_title.trim().to_string();
    if let Some(commits) = commits.filter(|c| !c.is_empty()) {
        body.push_str("\n\n");
        let lines: Vec<String> = commits.iter().map(|h| format!("* {h}")).collect();
        body.push_str(&lines.join("\n"));
    }
    crate::forge::MergeMessage {
        title: format!("Merged in {source_branch} (pull request #{number})"),
        body,
    }
}

/// The squash draft's commit list, oldest first, from the commits read. A failed read
/// stays an error (the dialog offers Retry); a truncated one is `Ok(None)`, an unknown
/// default, since a draft without its full list would misstate Bitbucket's message.
fn squash_draft_commits(read: AppResult<(Vec<BbCommit>, bool)>) -> AppResult<Option<Vec<String>>> {
    match read? {
        (_, true) => Ok(None),
        (commits, false) => Ok(Some(commits.iter().rev().map(commit_headline).collect())),
    }
}

/// The commit a Bitbucket merge with `strategy` writes and a draft of its default
/// message. Bitbucket's merge takes no head precondition, so no head is reported.
pub async fn merge_message_defaults(
    repo_path: &str,
    number: u64,
    strategy: &str,
) -> AppResult<crate::forge::MergeMessageDefaults> {
    use crate::forge::{MergeCommitKind, MergeMessageCommit, MergeMessageDefaults};
    let kind = match map_merge_strategy(strategy)? {
        "fast_forward" => {
            return Ok(MergeMessageDefaults {
                commits: Vec::new(),
                reason: Some(crate::forge::NoMergeMessageReason::FastForward),
                head_sha: None,
            });
        }
        "squash" => MergeCommitKind::Squash,
        _ => MergeCommitKind::Merge,
    };
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let base = format!(
        "repositories/{}/{}/pullrequests/{number}",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let pr: BbPr = http::bb_get_json(&creds, &base, "pull request", BbOpKind::Read).await?;
    // `known` is false for a squash whose commit list is truncated; the merge-commit
    // draft never lists commits.
    let (commits, known) = if kind == MergeCommitKind::Squash {
        let read = bb_paginate_with_truncation::<BbCommit>(
            &creds,
            format!("{base}/commits?pagelen=100"),
            "commits",
        )
        .await;
        let list = squash_draft_commits(read)?;
        let known = list.is_some();
        (list, known)
    } else {
        (None, true)
    };
    let source_branch = pr
        .source
        .as_ref()
        .and_then(|s| s.branch.as_ref())
        .map(|b| b.name.as_str())
        .filter(|name| !name.is_empty() && known);
    let message = source_branch
        .map(|branch| bb_default_merge_draft(branch, number, &pr.title, commits.as_deref()));
    Ok(MergeMessageDefaults {
        commits: vec![MergeMessageCommit {
            kind,
            message,
            exact: false,
        }],
        reason: None,
        head_sha: None,
    })
}

/// The merge POST's answer: 200 merged (`None`), 202 queued behind its `Location` task
/// URL for the caller to poll. The body only reports any other status, so a 200 or 202
/// answers the same whether or not it could be read.
fn merge_answer(
    status: u16,
    location: Option<String>,
    body: AppResult<String>,
) -> AppResult<Option<String>> {
    match status {
        200 => Ok(None),
        202 => location.filter(|l| !l.is_empty()).map(Some).ok_or_else(|| {
            AppError::Bitbucket(
                "Bitbucket accepted the merge but returned no task-status URL to poll.".into(),
            )
        }),
        _ => Err(match body {
            Ok(text) => http::http_error(status, &text),
            Err(e) => e,
        }),
    }
}

/// The accepted-merge sentence stays alone on line one: Bitbucket errors are
/// headlined from their first line, so a transport phrase there would replace
/// it in the toast.
fn merge_unconfirmed(err: AppError) -> AppError {
    AppError::Bitbucket(format!(
        "Bitbucket accepted the merge, but GitDesktop couldn't confirm completion.\n{err}"
    ))
}

/// Poll a Bitbucket merge task-status URL until it resolves. `PENDING` loops (bounded
/// to ~30 tries, 2s apart); `SUCCESS` → Ok; definite task failures carry the task
/// status with no accepted-merge lead. A non-2xx poll response errors via
/// [`http::bb_error_detail`] as a read (the poll GETs status; the merge POST's own
/// failures stay on the write arm).
/// `task_url` is the 202's `Location`, used as-is, and `http`'s `resolve_url`
/// refuses one outside the API base before any request.
async fn poll_merge_task(creds: &BbCredentials, task_url: &str) -> AppResult<()> {
    for _ in 0..30 {
        let (status, _, body) = http::bb_send(creds, task_url)
            .await
            .map_err(merge_unconfirmed)?;
        if !(200..300).contains(&status) {
            return Err(merge_unconfirmed(AppError::Bitbucket(
                http::bb_error_detail(status, &body, BbOpKind::Read),
            )));
        }
        let task: BbMergeTask = serde_json::from_str(&body).map_err(|e| {
            merge_unconfirmed(http::bb_unreadable(
                "the merge status",
                format!("could not parse Bitbucket merge status: {e}"),
            ))
        })?;
        match task.task_status.as_str() {
            "SUCCESS" => return Ok(()),
            "PENDING" | "" => {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            other => {
                return Err(AppError::Bitbucket(format!(
                    "Bitbucket merge did not complete (task status: {other})."
                )));
            }
        }
    }
    Err(merge_unconfirmed(AppError::Bitbucket(
        "Bitbucket merge is still processing — check the pull request on Bitbucket.".into(),
    )))
}

/// A minimal PR shape for the edit read-back — just the reviewer uuids we must echo.
#[derive(Deserialize, Default)]
struct BbPrReviewers {
    #[serde(default, deserialize_with = "null_to_default")]
    reviewers: Vec<BbReviewer>,
}

#[derive(Deserialize, Default)]
struct BbReviewer {
    #[serde(default)]
    uuid: String,
}

/// Build the reviewer-safe edit body: title + description + the existing reviewer
/// uuids, plus `destination` when retargeting. Pure (testable). Omitting
/// `reviewers` from a Bitbucket PR PUT WIPES them (Renovate-confirmed), so we
/// always echo the existing set; `destination` has no such semantics — omitting it
/// keeps the PR's current target branch.
fn build_edit_body(
    title: &str,
    body: &str,
    reviewer_uuids: &[String],
    base: Option<&str>,
) -> serde_json::Value {
    let reviewers: Vec<serde_json::Value> = reviewer_uuids
        .iter()
        .map(|u| serde_json::json!({ "uuid": u }))
        .collect();
    let mut payload = serde_json::json!({
        "title": title,
        "description": body,
        "reviewers": reviewers,
    });
    if let Some(base) = base {
        payload["destination"] = serde_json::json!({ "branch": { "name": base } });
    }
    payload
}

/// Read a PR's current reviewer uuids — the echo every mutating PR PUT needs
/// (omitting `reviewers` from a Bitbucket PR PUT WIPES them).
async fn read_reviewer_uuids(
    creds: &BbCredentials,
    base: &str,
    number: u64,
) -> AppResult<Vec<String>> {
    let read_path = format!("{base}/pullrequests/{number}?fields=reviewers.uuid");
    let existing: BbPrReviewers =
        http::bb_get_json(creds, &read_path, "pull request reviewers", BbOpKind::Read).await?;
    Ok(existing
        .reviewers
        .into_iter()
        .map(|r| r.uuid)
        .filter(|u| !u.is_empty())
        .collect())
}

/// Edit a pull request's title/body (`PUT …/pullrequests/{n}`), and its destination
/// branch when `base` is given. Only OPEN PRs are mutable. A Bitbucket PR PUT that
/// omits `reviewers` WIPES them, so we first read the existing reviewer uuids and
/// echo them back alongside the new title/description.
pub async fn edit_pr(
    repo_path: &str,
    number: u64,
    title: &str,
    body: &str,
    base: Option<&str>,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let api_base = repo_base(repo_path).await?;
    let uuids = read_reviewer_uuids(&creds, &api_base, number).await?;
    let payload = build_edit_body(title, body, &uuids, base);
    let path = format!("{api_base}/pullrequests/{number}");
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pull request").await?;
    Ok(())
}

/// Build the draft-toggle body. Pure (testable). Echoes the existing reviewers for
/// the same reason as [`build_edit_body`] — omitting `reviewers` from a PR PUT
/// wipes them.
fn build_draft_body(draft: bool, reviewer_uuids: &[String]) -> serde_json::Value {
    let reviewers: Vec<serde_json::Value> = reviewer_uuids
        .iter()
        .map(|u| serde_json::json!({ "uuid": u }))
        .collect();
    serde_json::json!({ "draft": draft, "reviewers": reviewers })
}

/// Toggle a pull request's draft state (`PUT …/pullrequests/{n}` with `{draft}`).
/// Bitbucket supports BOTH directions (validated live) — GitHub's `gh pr ready`
/// path stays one-way and untouched. Echoes the current reviewers like every other
/// PR PUT here.
pub async fn set_pr_draft(repo_path: &str, number: u64, draft: bool) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let uuids = read_reviewer_uuids(&creds, &base, number).await?;
    let payload = build_draft_body(draft, &uuids);
    let path = format!("{base}/pullrequests/{number}");
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pull request").await?;
    Ok(())
}

/// Build the set-reviewers body. Pure (testable).
fn build_reviewers_body(uuids: &[String]) -> serde_json::Value {
    let reviewers: Vec<serde_json::Value> = uuids
        .iter()
        .map(|u| serde_json::json!({ "uuid": u }))
        .collect();
    serde_json::json!({ "reviewers": reviewers })
}

/// Replace a pull request's reviewer list (`PUT …/pullrequests/{n}` with
/// `{reviewers:[{uuid}…]}`). The field is PROVIDED, so the omit-wipes gotcha doesn't
/// apply, and Bitbucket's partial-update semantics preserve the omitted
/// title/description (validated live). The server rejects the PR author as a
/// reviewer — [`reviewer_candidates`] filters the author out up front.
pub async fn set_pr_reviewers(repo_path: &str, number: u64, uuids: &[String]) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let payload = build_reviewers_body(uuids);
    let path = format!("{base}/pullrequests/{number}");
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pull request").await?;
    Ok(())
}

/// A workspace-membership wrapper (`{type, user, workspace}`) — only the user matters.
#[derive(Deserialize, Default)]
struct BbMembership {
    #[serde(default)]
    user: Option<BbUser>,
}

/// Author-uuid-only PR read: candidates must exclude the author, because Bitbucket
/// rejects the PR author as a reviewer server-side.
#[derive(Deserialize, Default)]
struct BbPrAuthorOnly {
    #[serde(default)]
    author: Option<BbUser>,
}

/// Map workspace members into picker candidates through `ForgeUserList::build`, which
/// drops uuid-less entries and the PR author and sorts by label, so the popover list
/// is stable across refetches. Pure.
fn reviewer_candidates_from(
    members: Vec<BbUser>,
    author_uuid: &str,
    truncated: bool,
) -> ForgeUserList {
    let refs = members
        .into_iter()
        .map(|u| ForgeUserRef {
            id: u.uuid.clone().unwrap_or_default(),
            label: user_login(&u),
            avatar_url: user_avatar(&u),
            is_bot: false,
        })
        .collect();
    ForgeUserList::build(refs, author_uuid, truncated, BB_MEMBER_CEILING)
}

fn workspace_members_url(ws: &str) -> String {
    // `next` is in the `fields` selector on purpose: omit it and the server omits the
    // link, silently truncating the walk to page 1.
    format!(
        "workspaces/{}/members?pagelen={BB_MEMBER_PAGE_SIZE}&fields=values.user.uuid,values.user.display_name,values.user.nickname,values.user.links.avatar.href,next",
        encode_query_value(ws),
    )
}

/// Walk a workspace's members, following `next` up to [`BB_MAX_PAGES`] pages of
/// [`BB_MEMBER_PAGE_SIZE`] — a larger workspace truncates (and says so in the flag)
/// rather than hanging the caller. Shared by [`reviewer_candidates`] (which then
/// filters the PR author) and [`member_candidates`] (which keeps everyone).
async fn workspace_members(creds: &BbCredentials, ws: &str) -> AppResult<(Vec<BbUser>, bool)> {
    walk_workspace_members(
        workspace_members_url(ws),
        std::time::Instant::now,
        |url| async move {
            http::bb_get_json::<BbPage<BbMembership>>(
                creds,
                &url,
                "workspace members",
                BbOpKind::Read,
            )
            .await
        },
    )
    .await
}

/// The members walk over `fetch_page`, with one request's timeout as the whole walk's
/// budget. The budget is checked before each page after the first; a spent one fails
/// the read as a timed-out request does, and a page in flight is never cancelled.
async fn walk_workspace_members<F, Fut>(
    first_url: String,
    now: impl Fn() -> std::time::Instant,
    fetch_page: F,
) -> AppResult<(Vec<BbUser>, bool)>
where
    F: Fn(String) -> Fut + Copy,
    Fut: std::future::Future<Output = AppResult<BbPage<BbMembership>>>,
{
    let budget = crate::forge::http::REQUEST_TIMEOUT;
    let start = now();
    let mut first_page = true;
    let (memberships, truncated) = bb_walk_pages(first_url, |url| {
        let later_page = !std::mem::replace(&mut first_page, false);
        let spent = later_page && now().duration_since(start) >= budget;
        async move {
            if spent {
                return Err(AppError::Bitbucket(format!(
                    "Bitbucket request failed: the workspace member list took longer than {}s: {}",
                    budget.as_secs(),
                    http::TRANSPORT_TIMED_OUT
                )));
            }
            fetch_page(url).await
        }
    })
    .await?;
    let users = memberships.into_iter().filter_map(|m| m.user).collect();
    Ok((users, truncated))
}

/// The reviewer picker's candidate list: the repo's WORKSPACE members, minus the user
/// the server would reject as a reviewer. For an EXISTING PR (`Some(number)`) that's
/// the PR author; at CREATE time (`None`, no PR yet) it's the VIEWER (the create body's
/// author, whom the server 400s "…is the author…").
pub async fn reviewer_candidates(repo_path: &str, number: Option<u64>) -> AppResult<ForgeUserList> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let exclude_uuid = match number {
        Some(n) => {
            let pr_path = format!("{base}/pullrequests/{n}?fields=author.uuid");
            let pr: BbPrAuthorOnly =
                http::bb_get_json(&creds, &pr_path, "pull request", BbOpKind::Read).await?;
            pr.author.and_then(|a| a.uuid).unwrap_or_default()
        }
        None => {
            // No PR yet — the viewer would be its author, so exclude them (the
            // pr_approvals `user` idiom).
            let me: BbUser = http::bb_get_json(&creds, "user", "user", BbOpKind::Read).await?;
            me.uuid.unwrap_or_default()
        }
    };

    let (ws, _slug) = workspace_slug(repo_path).await?;
    let (members, truncated) = workspace_members(&creds, &ws).await?;
    Ok(reviewer_candidates_from(members, &exclude_uuid, truncated))
}

/// A newly-created PR's identity (id + web link), for mapping onto [`PrRef`].
#[derive(Deserialize)]
struct BbCreatedPr {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
}

/// Build the create-PR body. Pure (testable). A non-empty `reviewers` (account uuids)
/// adds a `reviewers` array (`[{uuid},…]`); an EMPTY list OMITS the key entirely, which
/// preserves the server's default-reviewer auto-add (sending `reviewers: []` would
/// suppress it). The author must not appear (the server 400s "…is the author…").
fn build_create_body(
    base: &str,
    head: &str,
    title: &str,
    body: &str,
    draft: bool,
    reviewers: &[String],
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "title": title,
        "description": body,
        "source": { "branch": { "name": head } },
        "destination": { "branch": { "name": base } },
        "draft": draft,
    });
    if !reviewers.is_empty() {
        let list: Vec<serde_json::Value> = reviewers
            .iter()
            .map(|u| serde_json::json!({ "uuid": u }))
            .collect();
        payload["reviewers"] = serde_json::Value::Array(list);
    }
    payload
}

/// Find an existing OPEN PR from `head` into `base`. Pure (testable). `prs_for_branch`
/// already constrains source + OPEN but NOT the destination, so filter on
/// `base_ref_name == base` to catch only a genuine same-source→same-dest duplicate.
/// A fork PR is never YOUR duplicate — its source branch lives in another repository,
/// so a contributor's same-named branch must not block your create.
fn duplicate_pr_number(open_prs: &[PrInfo], base: &str) -> Option<u64> {
    open_prs
        .iter()
        .find(|p| p.base_ref_name == base && !p.cross_repository)
        .map(|p| p.number)
}

/// Seed git's credential store with the Bitbucket API token so a subsequent HTTPS
/// clone / fetch / pull / push authenticates non-interactively. Best-effort (no stored
/// token, a missing helper, or a non-zero exit are tolerated — the git op surfaces any
/// real auth failure); it only ever ADDS a credential. Seeds at most ONCE per process
/// (the seed persists in the OS store; the keyring READ is separately cached in
/// `http::load_credentials`, so the macOS keychain prompt does not re-pop after the
/// first), re-armed by [`reset_credential_seed`] when the stored token changes.
///
/// Runs `git credential approve` OUTSIDE any repo (`run_git_input(None, …)`) and takes
/// NO repo lock, so it stays safe to call from a context that already holds the per-repo
/// mutating lock. Do NOT switch this to a locking runner.
///
/// SECURITY: the token is fed on STDIN ONLY — never argv / env / git config. NOTE:
/// git-over-HTTPS REQUIRES the `x-bitbucket-api-token-auth` sentinel username; the
/// account email authenticates the REST API but NOT git (probe-validated with
/// `git ls-remote`). Changing the username to the email breaks auth.
///
/// Returns whether a credential is now in the store. Callers gate credential-dependent
/// `-c` entries (e.g. `credential.interactive=false`) on it, so an unconfigured user
/// keeps git's ambient — possibly interactive — behavior, fail-open.
pub async fn seed_git_credential() -> bool {
    // Fast path: a prior seed this session already succeeded (latch is set only
    // AFTER `approve` exits 0, so `true` means the credential is really stored).
    if CREDENTIAL_SEEDED.load(Ordering::Acquire) {
        return true;
    }
    // Serialize attempts: concurrent first ops WAIT here for the in-flight seed
    // (which may be blocked on the first macOS keychain prompt) instead of racing
    // ahead unauthenticated; each waiter re-checks once it holds the lock.
    let _guard = CREDENTIAL_SEED_LOCK.lock().await;
    if CREDENTIAL_SEEDED.load(Ordering::Acquire) {
        return true;
    }
    let Ok(creds) = http::load_credentials().await else {
        return false; // no stored token → nothing to seed; ambient auth unchanged
    };
    let approve_input = format!(
        "protocol=https\nhost={BB_HOST}\nusername=x-bitbucket-api-token-auth\npassword={}\n\n",
        creds.token
    );
    let seeded = crate::git::runner::run_git_input(
        None,
        &["credential", "approve"],
        Some(&approve_input),
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    .is_ok();
    if seeded {
        // Latch ONLY on success — a transient helper failure must not stop a later
        // op from retrying the seed.
        CREDENTIAL_SEEDED.store(true, Ordering::Release);
    }
    seeded
}

/// Re-arm the once-per-process seed latch so the next Bitbucket git op re-seeds git's
/// credential store — called whenever the stored token changes (connect / disconnect),
/// so a re-authenticated token replaces the persisted git credential.
pub(crate) fn reset_credential_seed() {
    CREDENTIAL_SEEDED.store(false, Ordering::Release);
}

/// Evict the seeded entry from git's OS credential store (`git credential reject`, same
/// protocol/host/username shape the seed wrote, no password — helpers match on those
/// fields, so ONLY our sentinel-account entry is erased; a user's own Bitbucket
/// credential under a different username is untouched). Called on disconnect, since git's
/// store is SEPARATE from our keyring. Best-effort.
async fn evict_git_credential() {
    let reject_input =
        format!("protocol=https\nhost={BB_HOST}\nusername=x-bitbucket-api-token-auth\n\n");
    let _ = crate::git::runner::run_git_input(
        None,
        &["credential", "reject"],
        Some(&reject_input),
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await;
}

/// Strip an embedded `user@` from an `https://` URL's authority so git's credential
/// lookup keys on the host alone and finds the seeded `x-bitbucket-api-token-auth` entry.
/// Bitbucket's clone links embed the account username; git SCOPES its credential lookup
/// by the URL username when present, so a `user@` URL asks for account=`user`, misses the
/// sentinel seed, and re-prompts — on Windows GCM as well as macOS osxkeychain.
/// Non-`https` URLs and URLs without userinfo pass through unchanged.
pub(crate) fn strip_https_userinfo(url: &str) -> String {
    // Scheme matched case-insensitively AND after trimming, in lockstep with
    // `forge::is_https_remote`: a remote that passed that gate but skipped this rewrite
    // would be seeded `credential.interactive=false` with no `insteadOf`, turning a
    // prompt into a hard auth failure.
    let trimmed = url.trim_start();
    let Some(rest) = trimmed
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &trimmed[8..])
    else {
        return url.to_string();
    };
    let (authority, path) = match rest.split_once('/') {
        Some((a, p)) => (a, Some(p)),
        None => (rest, None),
    };
    let Some((_userinfo, hostport)) = authority.rsplit_once('@') else {
        return url.to_string(); // no userinfo → unchanged
    };
    match path {
        Some(p) => format!("https://{hostport}/{p}"),
        None => format!("https://{hostport}"),
    }
}

/// The one-shot `-c` entries for a SEEDED Bitbucket network op (the Bitbucket analogue
/// of `github_credential_entries`). Pure/format-only:
///
///  - `credential.interactive=false` — the seeded credential answers the fill, so an
///    interactive helper GUI (e.g. GCM's dialog) must not pop on a stale token. Callers
///    apply these only when the seed SUCCEEDED, so an unconfigured user keeps ambient auth.
///  - For a userinfo remote (`https://user@bitbucket.org/…`): a transient
///    `url.<stripped>.insteadOf=<url>` rewrite so git's credential lookup resolves to the
///    bare host and finds the sentinel seed (see [`strip_https_userinfo`]). The stored
///    remote is never mutated. Safe as a `-c` key even for a crafted remote: the
///    immutable `url.` section prefix can never parse as `credential.*.helper`, and a
///    smuggled `=` only truncates into an inert `url.*` key or lands in the value.
pub(crate) fn bitbucket_credential_entries(url: &str) -> Vec<String> {
    let mut entries = vec![CREDENTIAL_NONINTERACTIVE.to_string()];
    let stripped = strip_https_userinfo(url);
    if stripped != url {
        entries.push(format!("url.{stripped}.insteadOf={url}"));
    }
    entries
}

/// The one-shot `-c` entry suppressing interactive credential-helper GUIs (e.g.
/// GCM's dialog — `GIT_TERMINAL_PROMPT=0` doesn't block those). Shared by
/// [`bitbucket_credential_entries`] and `forge_clone`'s Bitbucket arm so the
/// literal lives in one place.
pub(crate) const CREDENTIAL_NONINTERACTIVE: &str = "credential.interactive=false";

/// Push `head` to origin, then open a pull request from `head` into `base`. Mirrors
/// `gitlab::create_mr`, with one Bitbucket-specific hazard: a create POST for a
/// source→dest pair that already has an OPEN PR returns 201 with the EXISTING PR but ALSO
/// applies the payload (title overwritten, an omitted description wiped to ""). So the
/// duplicate pre-check runs FIRST (read-only) and errors naming that PR — nothing is
/// pushed or changed. Order: pre-check → validate → push → POST create; a POST failure
/// after a successful push discloses the partial state. The push routes through the shared
/// `credential_config_for_remote` funnel (STDIN-only token seed + one-shot `-c` entries) —
/// the token never reaches argv / env / git config.
#[allow(clippy::too_many_arguments)]
pub async fn create_pr(
    state: &crate::state::AppState,
    repo_path: &str,
    base: &str,
    head: &str,
    title: &str,
    body: &str,
    draft: bool,
    reviewers: &[String],
    creates: bool,
) -> AppResult<PrRef> {
    for b in [base, head] {
        // The shared ref validator (empty / leading `-` / refspec metacharacters);
        // remapped so this surface keeps its own wording.
        crate::git::branches::validate_ref_name(b)
            .map_err(|_| AppError::InvalidArgument(format!("invalid branch: {b}")))?;
    }
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument("a PR title is required".into()));
    }

    // Pre-mutation guard: a duplicate create is a silent overwrite on Bitbucket, so
    // refuse it before pushing or POSTing anything.
    let open_prs = prs_for_branch(repo_path, head).await?;
    if let Some(n) = duplicate_pr_number(&open_prs, base) {
        return Err(AppError::Bitbucket(format!(
            "Pull request #{n} already exists for {head} → {base} — creating another would \
             silently overwrite it, so nothing was changed. Open PR #{n} instead."
        )));
    }

    // A PR needs the branch on the remote first. Route the push's credentials through
    // the same `credential_config_for_remote` funnel every other network op uses; an
    // unconfigured user (or an SSH origin) gets no entries — fail-open.
    let cred = crate::forge::credential_config_for_remote(repo_path, "origin").await?;
    let spec = crate::git::remote::publish_refspec(head);
    let push_args = crate::git::remote::with_credentials(&cred, &["push", "-u", "origin", &spec]);
    let push_refs: Vec<&str> = push_args.iter().map(String::as_str).collect();
    // The NETWORK domain: a transfer runs for minutes on a large branch, and the
    // working-tree lock must stay free for staging and commits meanwhile. Empty
    // `cred` because the argv above already carries the entries — that also keeps the
    // ambient-auth retry (gated on a non-empty slice) off, as this funnel expects.
    crate::git::remote::leased_run_git_mutating_with_creds_for_branch(
        state,
        repo_path,
        &[],
        &push_refs,
        crate::git::runner::NETWORK_TIMEOUT,
        creates,
        head,
    )
    .await?;

    // Every step after the push sits in the wrap, the credential and remote reads included,
    // so each Err discloses the pushed branch.
    let reply = async {
        let creds = http::load_credentials().await?;
        let repo = repo_base(repo_path).await?;
        let path = format!("{repo}/pullrequests");
        let payload = build_create_body(base, head, title, body, draft, reviewers);
        let sent =
            http::bb_send_request_split(&creds, reqwest::Method::POST, &path, Some(&payload)).await;
        sent.and_then(|(status, _, body)| created_pr_response(status, body))
    }
    .await
    .map_err(pr_post_error)?;
    // Outside the wrap: an accepted create whose reply isn't JSON may exist, so its error
    // never says the create failed.
    created_pr_ref(&reply)
}

/// `create_pr`'s Err after the push, led by the push fact so the user knows a retry
/// needn't re-push. A timed-out write takes the after-push sentence; a bare `Timeout` came
/// from a git read before the send, so it wraps like any other Err. The frontend keys on
/// the lead (`BRANCH_PUSHED_FAILED_LEAD`); keep in step.
fn pr_post_error(e: AppError) -> AppError {
    let landed = LandedWrite::CreatedAfterPush("pull request");
    match e {
        e @ AppError::WriteTimedOut(_) => crate::forge::timed_out_write(e, "Bitbucket", landed),
        e => {
            let detail = crate::forge::error_detail(e);
            AppError::Bitbucket(format!(
                "The branch was pushed, but creating the pull request failed: {detail}"
            ))
        }
    }
}

/// A created pull request's id and web link, or (0, "") when an empty or JSON body doesn't
/// carry them; a body that isn't JSON is the `created_reply` error, since the pull request
/// may exist but nothing proves it.
fn created_pr_ref(body: &str) -> AppResult<PrRef> {
    let reply = crate::forge::created_reply(body, Provider::Bitbucket, "pull request", true)?;
    Ok(match serde_json::from_value::<BbCreatedPr>(reply) {
        Ok(created) => PrRef {
            number: created.id,
            url: html_href(&created.links),
        },
        Err(_) => PrRef {
            number: 0,
            url: String::new(),
        },
    })
}

/// Only a received 2xx establishes the create, and gives its body to classify ("" when the
/// body couldn't be read: created, number unknown); a non-2xx keeps its error.
fn created_pr_response(status: u16, body: AppResult<String>) -> AppResult<String> {
    match body {
        Ok(body) if !(200..300).contains(&status) => Err(http::http_error(status, &body)),
        Err(error) if !(200..300).contains(&status) => Err(error),
        Ok(body) => Ok(body),
        Err(_) => Ok(String::new()),
    }
}

/// Approve a pull request (`POST …/pullrequests/{n}/approve`, no body). The author CAN
/// self-approve on Bitbucket.
pub async fn approve_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/approve");
    http::bb_post_empty(&creds, &path).await
}

/// Revoke the viewer's approval (`DELETE …/pullrequests/{n}/approve`). Unapproving a
/// MERGED PR is rejected server-side (400 CANNOT_UNAPPROVED_MERGED_PR), surfacing via
/// [`http::http_error`].
pub async fn unapprove_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/approve");
    http::bb_delete(&creds, &path).await
}

/// Request changes on a pull request (`POST …/pullrequests/{n}/request-changes`).
/// The optional review comment rides as a plain PR comment AFTER the state change,
/// mirroring `gitlab::request_changes_mr` — if only the comment fails, the error
/// says the request itself stood rather than reading as a clean no-op.
pub async fn request_changes_pr(repo_path: &str, number: u64, body: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/request-changes");
    http::bb_post_empty(&creds, &path).await?;
    if !body.trim().is_empty() {
        if let Err(e) = comment_pr(repo_path, number, body).await {
            return Err(change_request_comment_error(e));
        }
    }
    Ok(())
}

/// `request_changes_pr`'s error for a comment that failed after the change request stood. A
/// timed-out comment may have been posted, so it is never told it failed; the parentheses
/// hold its cause, never its hedge a second time.
fn change_request_comment_error(e: AppError) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_)) {
        let cause = crate::forge::timed_out_cause(&e)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return AppError::Bitbucket(format!(
            "Changes were requested, but Bitbucket didn't answer in time on the comment, so it \
             may or may not have been posted. Check the pull request on Bitbucket before \
             posting it again.{cause}"
        ));
    }
    AppError::Bitbucket(format!(
        "Changes were requested, but posting the comment failed: {e}"
    ))
}

/// Submit a review on a PR — SEQUENTIAL. Bitbucket has NO invisible-draft flow that
/// can be cleared (a `pending:true` comment is stranded invisible — probed), so each
/// comment posts LIVE: the summary as a plain PR comment, each inline comment as an
/// anchored one, then the verdict (approve / request-changes reuse the existing fns;
/// comment does nothing extra). Partial failure STOPS at the first error and discloses
/// exactly what landed. Guards run in the dispatch.
pub async fn review_submit(
    repo_path: &str,
    number: u64,
    verdict: &str,
    summary: Option<&str>,
    comments: &[DraftCommentIn],
) -> AppResult<ReviewSubmitOut> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let endpoint = format!("{base}/pullrequests/{number}/comments");
    let total = comments.len() as u32;
    let has_summary = summary.map(str::trim).is_some_and(|s| !s.is_empty());

    // The summary → a plain PR comment. Failure here means nothing landed yet.
    if let Some(s) = summary.filter(|s| !s.trim().is_empty()) {
        let payload = serde_json::json!({ "content": { "raw": s } });
        http::bb_post_json::<serde_json::Value>(&creds, &endpoint, &payload, "review summary")
            .await
            .map_err(review_summary_error)?;
    }

    // Each comment → a LIVE anchored comment. Stop at the first failure and disclose.
    for (i, c) in comments.iter().enumerate() {
        let inline = match c.side.as_str() {
            "new" => serde_json::json!({ "path": c.path, "to": c.line }),
            "old" => serde_json::json!({ "path": c.path, "from": c.line }),
            other => {
                return Err(AppError::InvalidArgument(format!("invalid side: {other}")));
            }
        };
        let payload = serde_json::json!({ "content": { "raw": c.body }, "inline": inline });
        if let Err(e) =
            http::bb_post_json::<serde_json::Value>(&creds, &endpoint, &payload, "review comment")
                .await
        {
            return Err(review_comment_error(e, i, total));
        }
    }

    // Apply the verdict. Approve / request-changes reuse the existing fns. Every
    // comment (and the summary) already posted LIVE above, so a verdict failure must
    // disclose that — otherwise a retry double-posts every comment.
    let verdict_result = match verdict {
        "approve" => approve_pr(repo_path, number).await,
        "request_changes" => request_changes_pr(repo_path, number, "").await,
        _ => Ok(()),
    };
    if let Err(e) = verdict_result {
        let action = if verdict == "approve" {
            "approve"
        } else {
            "request changes"
        };
        // Only mention what actually landed (an approve-only review posted nothing).
        let landed = if has_summary || total > 0 {
            let n = if has_summary { total + 1 } else { total };
            format!(
                "the {n} review comment(s) were already posted successfully — do NOT resubmit \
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

/// `review_submit`'s error for a summary that failed before anything posted. A timed-out
/// summary may have been posted, so it is never told it failed; the parentheses hold its
/// cause, never its hedge a second time.
fn review_summary_error(e: AppError) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_)) {
        let cause = crate::forge::timed_out_cause(&e)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return AppError::Bitbucket(format!(
            "Bitbucket didn't answer in time on the review summary, so it may or may not have \
             been posted. No review comment and no verdict was sent. Check the pull request on \
             Bitbucket before retrying.{cause}"
        ));
    }
    AppError::Bitbucket(format!(
        "The review summary couldn't be posted, so the review was not submitted: {e}"
    ))
}

/// `review_submit`'s error for the review comment after the `i` of `total` that posted. A
/// timed-out comment may have been posted, so it is never told it failed; the parentheses
/// hold its cause, never its hedge a second time.
fn review_comment_error(e: AppError, i: usize, total: u32) -> AppError {
    if matches!(e, AppError::WriteTimedOut(_)) {
        let cause = crate::forge::timed_out_cause(&e)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return AppError::Bitbucket(format!(
            "Posted {} of {} review comments, then Bitbucket didn't answer in time on the next \
             one, so it may or may not have been posted. Nothing after it was sent. Check \
             the pull request on Bitbucket before retrying.{cause}",
            i, total
        ));
    }
    let (first, rest) = paren_parts(&e);
    AppError::Bitbucket(format!(
        "Posted {} of {} review comments before the failure; the review was not \
         submitted. Check the pull request on Bitbucket before \
         retrying. ({first}){rest}",
        i, total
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
        return AppError::Bitbucket(format!(
            "{posted}Bitbucket didn't answer in time on the {action} step, so it \
             may or may not have gone through: {landed}check the pull request on \
             Bitbucket before running the {action} action again.{cause}"
        ));
    }
    let (first, rest) = paren_parts(&e);
    AppError::Bitbucket(format!(
        "The review was posted, but the {action} step failed: {landed}only re-run the \
         {action} action on Bitbucket. ({first}){rest}"
    ))
}

/// Revoke the viewer's requested-changes state
/// (`DELETE …/pullrequests/{n}/request-changes`). Works on every Bitbucket plan —
/// unlike GitLab, whose direct undo is Premium-only — so the frontend renders the
/// request-changes control as a real toggle for Bitbucket.
pub async fn unrequest_changes_pr(repo_path: &str, number: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/request-changes");
    http::bb_delete(&creds, &path).await
}

/// A PR participant (`{user, approved, state}`) — the approval read source. `state` is
/// `"approved"` / `"changes_requested"` / null.
#[derive(Deserialize, Default)]
struct BbParticipant {
    #[serde(default)]
    user: Option<BbUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    approved: bool,
    #[serde(default)]
    state: Option<String>,
}

/// The participants block on a single-PR GET (for the approvals read).
#[derive(Deserialize, Default)]
struct BbPrParticipants {
    #[serde(default, deserialize_with = "null_to_default")]
    participants: Vec<BbParticipant>,
}

/// Display name for a PR participant: nickname → display_name → username (participant
/// objects carry no `username`, so in practice nickname then display_name). Used for
/// OTHER participants in `approved_by`; the viewer's own entry differs (see
/// [`build_approval_state`]).
fn participant_login(u: &BbUser) -> String {
    u.nickname
        .clone()
        .or_else(|| u.display_name.clone())
        .or_else(|| u.username.clone())
        .unwrap_or_default()
}

/// Build the neutral [`ApprovalState`] from a PR's participants. Pure (testable).
///
/// The viewer is matched on `participant.user.uuid`, NOT a name: participant user objects
/// never carry `username` (privacy), so a name match fails whenever the viewer's nickname
/// differs from their username.
///
/// `approved_by` mixes two derivations on purpose: other approvers get their
/// human-readable [`participant_login`], but the VIEWER's entry emits `viewer_login` —
/// the exact string `status().login` produces, which the frontend's optimistic
/// add/remove inserts into `approvedBy`. Anything else flickers/duplicates across the
/// optimistic window.
///
/// Bitbucket exposes no required-approval count here (it's a repo-settings merge check),
/// so `approvals_required`/`_left` are 0.
fn build_approval_state(
    participants: &[BbParticipant],
    viewer_uuid: &str,
    viewer_login: &str,
) -> ApprovalState {
    let is_viewer =
        |u: &BbUser| -> bool { !viewer_uuid.is_empty() && u.uuid.as_deref() == Some(viewer_uuid) };
    let approved_by: Vec<String> = participants
        .iter()
        .filter(|p| p.approved)
        .filter_map(|p| {
            p.user.as_ref().map(|u| {
                if is_viewer(u) {
                    viewer_login.to_string()
                } else {
                    participant_login(u)
                }
            })
        })
        .filter(|n| !n.is_empty())
        .collect();
    let viewer = participants
        .iter()
        .find(|p| p.user.as_ref().map(is_viewer).unwrap_or(false));
    let viewer_has_approved = viewer.map(|p| p.approved).unwrap_or(false);
    let viewer_requested_changes = viewer
        .and_then(|p| p.state.as_deref())
        .map(|s| s == "changes_requested")
        .unwrap_or(false);
    ApprovalState {
        viewer_has_approved,
        approved_by,
        approvals_required: 0,
        approvals_left: 0,
        viewer_requested_changes,
    }
}

/// The completed reviewers of a PR — every participant who cast a verdict. Bitbucket has
/// no review objects, so participant `state` IS the verdict; commenters (`null`) and
/// unrecognized states are skipped, as are participants with no braced uuid. Identity =
/// braced uuid (the one field on participant objects), matching the reviewers picker so
/// the caller can subtract these from pending. Pure (testable).
fn completed_reviewers_from(participants: &[BbParticipant]) -> Vec<CompletedReviewerOut> {
    participants
        .iter()
        .filter_map(|p| {
            let state = match p.state.as_deref() {
                Some("approved") => "APPROVED",
                Some("changes_requested") => "CHANGES_REQUESTED",
                // Commenters (null) and any unrecognized state didn't cast a verdict.
                _ => return None,
            };
            let u = p.user.as_ref()?;
            let id = u.uuid.clone().unwrap_or_default();
            if id.is_empty() {
                return None;
            }
            Some(CompletedReviewerOut {
                user: ForgeUserRef {
                    id,
                    label: user_login(u),
                    avatar_url: user_avatar(u),
                    is_bot: false,
                },
                state: state.to_string(),
            })
        })
        .collect()
}

/// The viewer's + the PR's approval state (`GET …/pullrequests/{n}` participants). The
/// viewer is resolved by a one-time `GET /2.0/user` (its braced `uuid` — the only
/// identity field present on both the self object and participant objects), then
/// matched against participants by UUID. The viewer's `approved_by` entry uses the
/// stored username (falling back to the self object's display name) so it equals
/// `status().login` and reconciles with the frontend's optimistic toggle.
pub async fn pr_approvals(repo_path: &str, number: u64) -> AppResult<ApprovalState> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}?fields=participants.user.uuid,participants.user.nickname,participants.user.display_name,participants.approved,participants.state");
    let pr: BbPrParticipants =
        http::bb_get_json(&creds, &path, "pull request participants", BbOpKind::Read).await?;

    // Resolve the viewer's uuid (for matching) and login (for the reconciling
    // approved_by entry) from the self object — one GET, like GitLab's approvals read.
    let self_user = http::bb_get_json::<BbUser>(&creds, "user", "user", BbOpKind::Read)
        .await
        .ok();
    let viewer_uuid = self_user
        .as_ref()
        .and_then(|u| u.uuid.clone())
        .unwrap_or_default();
    // `status().login` = username || display_name; the stored username is the same
    // value persisted at connect time, so prefer it and fall back to the self object.
    let viewer_login = read_stored_username().await.unwrap_or_else(|| {
        self_user
            .as_ref()
            .and_then(|u| u.username.clone().or_else(|| u.display_name.clone()))
            .unwrap_or_default()
    });
    Ok(build_approval_state(
        &pr.participants,
        &viewer_uuid,
        &viewer_login,
    ))
}

// ── Pull-request tasks (checklist) ───────────────────────────────────────────────
//
// Bitbucket PRs carry a native task checklist (`…/pullrequests/{id}/tasks`) — a
// Bitbucket-only surface (`implemented.pr_tasks`). A task is UNRESOLVED / RESOLVED with
// free-text content, optionally attached to a PR comment. Task/user ids are numeric on
// the wire and travel as Strings over IPC (the u64-precision rule); task user objects
// carry NO `username`, so the neutral shape reads display_name → nickname only.

/// A pull-request task, as the frontend consumes it. `id`/`commentId` are the numeric
/// server ids serialized as Strings (u64-precision rule); `state` is
/// `"UNRESOLVED"` / `"RESOLVED"`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PrTask {
    pub id: String,
    pub state: String,
    /// The task text (`content.raw`).
    pub text: String,
    /// The creator's display name (falls back to nickname, then ""). Never a username
    /// (task user objects don't carry one).
    pub creator: String,
    pub created_on: String,
    /// The display name of whoever resolved it, or `None` while unresolved.
    pub resolved_by: Option<String>,
    /// The id of the PR comment this task is attached to, or `None` for a standalone
    /// task. Numeric on the wire → String over IPC.
    pub comment_id: Option<String>,
    /// The task's web (`links.html.href`) URL, or "" when absent.
    pub url: String,
}

/// A task's `content` block (`{raw, html, markup}`) — only `raw` is consumed.
#[derive(Deserialize, Default)]
struct BbTaskContent {
    #[serde(default, deserialize_with = "null_to_default")]
    raw: String,
}

/// The PR comment a task is attached to (`{id, links}`) — only the numeric id matters.
#[derive(Deserialize, Default)]
struct BbTaskComment {
    #[serde(default)]
    id: Option<u64>,
}

/// A PR task as `…/tasks` returns it. All fields tolerated null/missing.
#[derive(Deserialize, Default)]
struct BbTask {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
    #[serde(default)]
    content: Option<BbTaskContent>,
    #[serde(default)]
    creator: Option<BbUser>,
    #[serde(default, deserialize_with = "null_to_default")]
    created_on: String,
    #[serde(default)]
    resolved_by: Option<BbUser>,
    #[serde(default)]
    comment: Option<BbTaskComment>,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
}

/// A task user's display name: display_name → nickname → "" (never a username — task
/// user objects don't carry one).
fn task_user_name(u: &BbUser) -> String {
    u.display_name
        .clone()
        .or_else(|| u.nickname.clone())
        .unwrap_or_default()
}

/// Map a raw Bitbucket task onto the neutral [`PrTask`]. Pure (testable).
fn from_bb_task(t: BbTask) -> PrTask {
    PrTask {
        id: t.id.map(|n| n.to_string()).unwrap_or_default(),
        state: t.state,
        text: t.content.map(|c| c.raw).unwrap_or_default(),
        creator: t.creator.as_ref().map(task_user_name).unwrap_or_default(),
        created_on: t.created_on,
        resolved_by: t.resolved_by.as_ref().map(task_user_name),
        comment_id: t.comment.and_then(|c| c.id).map(|n| n.to_string()),
        url: html_href(&t.links),
    }
}

/// A PR's task checklist, in list order. Follows `next` up to 5 pages (the
/// workspace_members idiom), so a long checklist is bounded rather than unbounded.
pub async fn pr_tasks(repo_path: &str, number: u64) -> AppResult<Vec<PrTask>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/pullrequests/{number}/tasks?pagelen=100");
    let tasks: Vec<BbTask> = bb_paginate(&creds, url, "pull request tasks").await?;
    Ok(tasks.into_iter().map(from_bb_task).collect())
}

/// Parse a task id from the String the frontend carries (numeric server id). A
/// non-numeric value is a client bug → `InvalidArgument` rather than a 4xx round-trip.
fn parse_task_id(task_id: &str) -> AppResult<u64> {
    task_id
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::InvalidArgument(format!("invalid task id: {task_id}")))
}

/// Create a PR task (`POST …/tasks`, `{content:{raw}}` → 201 full task). Empty /
/// whitespace-only text is rejected before the request (a pre-mutation guard).
pub async fn pr_task_create(repo_path: &str, number: u64, text: &str) -> AppResult<PrTask> {
    if text.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "a task description is required".into(),
        ));
    }
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/tasks");
    let payload = serde_json::json!({ "content": { "raw": text } });
    let created: BbTask = http::bb_post_json(&creds, &path, &payload, "task").await?;
    created_task(created)
}

/// The created task, which the caller acts on by id: an accepted reply without one is
/// the may-already-exist hedge.
fn created_task(created: BbTask) -> AppResult<PrTask> {
    if created.id.is_none() {
        return Err(crate::forge::created_reply_unreadable(
            Provider::Bitbucket,
            "task",
            false,
        ));
    }
    Ok(from_bb_task(created))
}

/// Edit a PR task's text (`PUT …/tasks/{id}`, `{content:{raw}}` → 200; state
/// survives). Empty text is rejected up front; a non-numeric `task_id` errors before
/// the request.
pub async fn pr_task_edit(
    repo_path: &str,
    number: u64,
    task_id: &str,
    text: &str,
) -> AppResult<PrTask> {
    if text.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "a task description is required".into(),
        ));
    }
    let id = parse_task_id(task_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/tasks/{id}");
    let payload = serde_json::json!({ "content": { "raw": text } });
    let edited: BbTask = http::bb_put_json(&creds, &path, &payload, "task").await?;
    Ok(from_bb_task(edited))
}

/// Resolve / unresolve a PR task (`PUT …/tasks/{id}`, `{state:…}` → 200; content
/// survives). Partial PUT is safe (no full-echo requirement — validated live).
pub async fn pr_task_set_state(
    repo_path: &str,
    number: u64,
    task_id: &str,
    resolved: bool,
) -> AppResult<PrTask> {
    let id = parse_task_id(task_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/tasks/{id}");
    let state = if resolved { "RESOLVED" } else { "UNRESOLVED" };
    let payload = serde_json::json!({ "state": state });
    let updated: BbTask = http::bb_put_json(&creds, &path, &payload, "task").await?;
    Ok(from_bb_task(updated))
}

/// Delete a PR task (`DELETE …/tasks/{id}` → 204).
pub async fn pr_task_delete(repo_path: &str, number: u64, task_id: &str) -> AppResult<()> {
    let id = parse_task_id(task_id)?;
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pullrequests/{number}/tasks/{id}");
    http::bb_delete(&creds, &path).await
}

// ── Pipelines (CI, write) ───────────────────────────────────────────────────────

/// Build the pipeline-trigger body for a ref. Pure (testable). `ref_type` is
/// `"branch"`/`"tag"` — the dispatch dialog's ref field is free-text ("Branch or tag"),
/// so the backend detects which it is. A non-empty `workflow` adds a `selector`
/// (`{type:"custom", pattern}`) INSIDE `target`, dispatching that named custom pipeline;
/// empty triggers the ref's default (the rerun path passes ""). A non-empty `inputs` adds
/// a top-level `variables` array (sibling of `target`); an empty map omits it.
fn build_trigger_body(
    git_ref: &str,
    ref_type: &str,
    workflow: &str,
    inputs: &std::collections::HashMap<String, String>,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "target": {
            "type": "pipeline_ref_target",
            "ref_type": ref_type,
            "ref_name": git_ref,
        }
    });
    if !workflow.is_empty() {
        body["target"]["selector"] = serde_json::json!({
            "type": "custom",
            "pattern": workflow,
        });
    }
    if !inputs.is_empty() {
        // Sort by key for a deterministic body (stable tests + reproducible requests).
        let mut keys: Vec<&String> = inputs.keys().collect();
        keys.sort();
        let variables: Vec<serde_json::Value> = keys
            .into_iter()
            .map(|k| serde_json::json!({ "key": k, "value": inputs[k] }))
            .collect();
        body["variables"] = serde_json::Value::Array(variables);
    }
    body
}

/// Cancel an in-flight pipeline (`POST …/pipelines/{uuid}/stopPipeline`). `run_id` is
/// the build number, resolved to the pipeline UUID first (reusing the read-side
/// resolution). A 400 "already completed" surfaces via [`http::http_error`].
pub async fn cancel_run(repo_path: &str, run_id: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let p = resolve_pipeline(&creds, &ws, &slug, run_id).await?;
    let path = format!(
        "repositories/{}/{}/pipelines/{}/stopPipeline",
        encode_query_value(&ws),
        encode_query_value(&slug),
        encode_uuid(&p.uuid),
    );
    http::bb_post_empty(&creds, &path).await
}

/// Re-run a finished pipeline. Bitbucket has no rerun endpoint, so "re-run" re-triggers
/// a fresh pipeline on the original run's branch (`run_id` is the build number →
/// resolve → its `target.ref_name` → trigger). The new pipeline is returned but ignored.
pub async fn rerun_run(repo_path: &str, run_id: u64) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let p = resolve_pipeline(&creds, &ws, &slug, run_id).await?;
    let branch = p
        .target
        .as_ref()
        .and_then(|t| t.ref_name.clone())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Bitbucket(format!(
                "could not determine the branch of Bitbucket pipeline #{run_id} to re-run"
            ))
        })?;
    let path = format!(
        "repositories/{}/{}/pipelines/",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    // Re-run re-triggers the branch's DEFAULT pipeline (no custom selector). A rerun
    // always targets the original run's BRANCH.
    let payload = build_trigger_body(&branch, "branch", "", &std::collections::HashMap::new());
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "pipeline").await?;
    Ok(())
}

/// Best-effort detection of whether `git_ref` names a TAG (vs a branch) in this repo,
/// by probing `GET repositories/{ws}/{slug}/refs/tags/{ref}` — a 200 means the tag
/// exists. Any error or non-200 (including a network hiccup, a 404 for a branch ref,
/// or an auth failure) resolves to `false` (treat as a branch): this only refines the
/// dispatch body's `ref_type`, so it must never sink the dispatch itself.
async fn ref_is_tag(creds: &BbCredentials, ws: &str, slug: &str, git_ref: &str) -> bool {
    let path = format!(
        "repositories/{}/{}/refs/tags/{}",
        encode_query_value(ws),
        encode_query_value(slug),
        encode_query_value(git_ref),
    );
    matches!(http::bb_get_text_status(creds, &path).await, Ok((200, _)))
}

/// Manually start a pipeline on `git_ref` (`POST …/pipelines/`), with `inputs` as
/// pipeline variables and a non-empty `workflow` selecting a named CUSTOM pipeline. The
/// dialog's ref field is free-text, so the ref type is detected ([`ref_is_tag`]). A 400
/// (pipelines disabled / missing yml / unknown selector) surfaces its raw message via
/// [`http::http_error`], which prefers the `error.detail` text.
pub async fn dispatch_ci(
    repo_path: &str,
    workflow: &str,
    git_ref: &str,
    inputs: &std::collections::HashMap<String, String>,
) -> AppResult<()> {
    if git_ref.is_empty() || git_ref.starts_with('-') {
        return Err(AppError::InvalidArgument(format!(
            "invalid branch: {git_ref}"
        )));
    }
    let creds = http::load_credentials().await?;
    let (ws, slug) = workspace_slug(repo_path).await?;
    let path = format!(
        "repositories/{}/{}/pipelines/",
        encode_query_value(&ws),
        encode_query_value(&slug),
    );
    let ref_type = if ref_is_tag(&creds, &ws, &slug, git_ref).await {
        "tag"
    } else {
        "branch"
    };
    let payload = build_trigger_body(git_ref, ref_type, workflow, inputs);
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "pipeline").await?;
    Ok(())
}

/// Parse the CUSTOM pipeline names declared in a `bitbucket-pipelines.yml`, in file
/// order. A hand-rolled line scanner (no YAML crate in the dep tree — kept that way):
/// find the top-level `pipelines:` key, then its child `custom:` mapping, and return
/// the immediate child key names. Handles full-line and trailing `#` comments,
/// single/double-quoted keys, blank lines, and an arbitrary consistent indent width
/// (measured from the first child rather than assumed). Ignores list items (`- `) and
/// deeper grandchildren; stops when a line dedents to `custom:`'s level or above. Bails
/// to `vec![]` (never errors) on anything it can't confidently read — tabs in
/// indentation, an inline flow value on `custom:` (`custom: {…`), etc. Capped at 50.
fn parse_custom_pipeline_names(yml: &str) -> Vec<String> {
    const MAX_NAMES: usize = 50;

    /// Strip a trailing ` # comment` (only when the `#` is preceded by whitespace or
    /// starts the token — a `#` inside an unquoted value is rare in keys, but the caller
    /// only ever passes the pre-colon key text here). Returns the trimmed-right remainder.
    fn strip_trailing_comment(s: &str) -> &str {
        match s.find(" #") {
            Some(i) => &s[..i],
            None => s,
        }
    }

    /// The indent width (count of leading spaces) of a line. A tab in the indentation
    /// returns `None` — the caller bails, since tab/space mixing makes levels ambiguous.
    fn indent_of(line: &str) -> Option<usize> {
        let mut n = 0;
        for c in line.chars() {
            match c {
                ' ' => n += 1,
                '\t' => return None,
                _ => break,
            }
        }
        Some(n)
    }

    /// Strip matching surrounding single/double quotes from a key name.
    fn unquote(s: &str) -> &str {
        let s = s.trim();
        let b = s.as_bytes();
        if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] {
            &s[1..s.len() - 1]
        } else {
            s
        }
    }

    // A "content line" is one with a non-comment, non-blank payload. We track the
    // top-level `pipelines:` block, then the `custom:` block within it.
    #[derive(PartialEq)]
    enum Phase {
        SeekPipelines,
        SeekCustom,
        InCustom,
    }
    let mut phase = Phase::SeekPipelines;
    let mut pipelines_indent = 0usize;
    let mut custom_indent = 0usize;
    let mut child_indent: Option<usize> = None;
    let mut out: Vec<String> = Vec::new();

    for raw_line in yml.lines() {
        // Skip full-line comments and blank lines.
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = match indent_of(raw_line) {
            Some(i) => i,
            // A tab in indentation → structure is ambiguous; bail entirely.
            None => return Vec::new(),
        };

        match phase {
            Phase::SeekPipelines => {
                // Only a top-level (indent 0) `pipelines:` key counts. Strip a trailing
                // comment first (`pipelines:  # ci config`) so it doesn't read as an
                // inline flow value and bail — mirroring the SeekCustom arm.
                let key = strip_trailing_comment(trimmed);
                if indent == 0 && (key == "pipelines:" || key.starts_with("pipelines:")) {
                    // Reject an inline flow value (`pipelines: {…}`) — can't read it.
                    let after = key["pipelines:".len()..].trim();
                    if key == "pipelines:" || after.is_empty() {
                        pipelines_indent = indent;
                        phase = Phase::SeekCustom;
                    } else {
                        return Vec::new();
                    }
                }
            }
            Phase::SeekCustom => {
                // Left the pipelines block without finding custom → nothing to collect.
                if indent <= pipelines_indent {
                    return out;
                }
                let key = strip_trailing_comment(trimmed);
                if key == "custom:" || key.starts_with("custom:") {
                    let after = key["custom:".len()..].trim();
                    // An inline flow value (`custom: {…`) can't be read → bail.
                    if !(key == "custom:" || after.is_empty()) {
                        return Vec::new();
                    }
                    custom_indent = indent;
                    phase = Phase::InCustom;
                }
                // Any other key under pipelines (e.g. `default:`, `branches:`) is skipped
                // until we either find `custom:` or dedent out.
            }
            Phase::InCustom => {
                // Dedent to custom:'s level or above → the custom block ended.
                if indent <= custom_indent {
                    return out;
                }
                // Establish the child indent from the FIRST child line.
                let ci = *child_indent.get_or_insert(indent);
                // Only immediate children at exactly the child indent are pipeline names;
                // deeper lines (steps, scripts) and shallower-but-still-inside lines are
                // grandchildren/structure and skipped.
                if indent != ci {
                    continue;
                }
                // A list item (`- …`) at the child level isn't a mapping key → skip.
                if trimmed.starts_with("- ") || trimmed == "-" {
                    continue;
                }
                // A pipeline name is a `key:` mapping entry. Take the text before the
                // first colon, drop a trailing comment, unquote. NOTE: a quoted key that
                // itself contains a colon (`"a:b":`) splits at the inner colon and yields
                // a wrong name — an exotic we accept as unsupported; dispatching it just
                // 400s with a legible `detail` ("selector not found") rather than misfiring.
                if let Some(colon) = trimmed.find(':') {
                    let name = unquote(strip_trailing_comment(&trimmed[..colon]));
                    if !name.is_empty() {
                        out.push(name.to_string());
                        if out.len() >= MAX_NAMES {
                            return out;
                        }
                    }
                }
            }
        }
    }
    out
}

/// The CUSTOM pipeline names declared in the WORKING-TREE `bitbucket-pipelines.yml`
/// (`<repo_path>/bitbucket-pipelines.yml`) — the custom-dispatch picker's options. A
/// missing file is not an error (returns `vec![]`, like `dependabot_get`); other io
/// errors propagate. No credentials / network — this reads the local file only.
pub async fn custom_pipelines(repo_path: &str) -> AppResult<Vec<String>> {
    let path = std::path::Path::new(repo_path).join("bitbucket-pipelines.yml");
    let yml = match tokio::fs::read_to_string(&path).await {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(AppError::Io(e)),
    };
    Ok(parse_custom_pipeline_names(&yml))
}

// ── Deployment environments (read) ───────────────────────────────────────────────

/// A deployment environment, as the frontend consumes it — minimal by design
/// (lock/category deliberately unmapped). `adminOnly` comes from
/// `restrictions.admin_only`; `environmentType` from `environment_type.name`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BbEnvironment {
    pub uuid: String,
    pub name: String,
    /// The environment tier name (`environment_type.name`, e.g. "Test" / "Production"),
    /// or "" when missing.
    pub environment_type: String,
    pub rank: i64,
    pub hidden: bool,
    /// Whether the environment is restricted to admins (`restrictions.admin_only`).
    pub admin_only: bool,
}

/// The `environment_type` sub-object (`{name, rank}`) — only the name is mapped.
#[derive(Deserialize, Default)]
struct BbEnvType {
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
}

/// The `restrictions` sub-object (`{admin_only}`).
#[derive(Deserialize, Default)]
struct BbEnvRestrictions {
    #[serde(default, deserialize_with = "null_to_default")]
    admin_only: bool,
}

/// A deployment environment as `…/environments/` returns it. All fields tolerated
/// null/missing.
#[derive(Deserialize, Default)]
struct BbRawEnvironment {
    #[serde(default, deserialize_with = "null_to_default")]
    uuid: String,
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
    #[serde(default)]
    environment_type: Option<BbEnvType>,
    #[serde(default, deserialize_with = "null_to_default")]
    rank: i64,
    #[serde(default, deserialize_with = "null_to_default")]
    hidden: bool,
    #[serde(default)]
    restrictions: Option<BbEnvRestrictions>,
}

fn from_bb_environment(e: BbRawEnvironment) -> BbEnvironment {
    BbEnvironment {
        uuid: e.uuid,
        name: e.name,
        environment_type: e.environment_type.map(|t| t.name).unwrap_or_default(),
        rank: e.rank,
        hidden: e.hidden,
        admin_only: e.restrictions.map(|r| r.admin_only).unwrap_or(false),
    }
}

/// The repo's deployment environments (`GET …/environments/`), sorted by rank
/// ascending. Follows `next` up to 5 pages. Note the TRAILING SLASH (required, like
/// `pipelines/`).
pub async fn environments(repo_path: &str) -> AppResult<Vec<BbEnvironment>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let raw: Vec<BbRawEnvironment> =
        bb_paginate(&creds, format!("{base}/environments/"), "environments").await?;
    let mut out: Vec<BbEnvironment> = raw.into_iter().map(from_bb_environment).collect();
    out.sort_by_key(|e| e.rank);
    Ok(out)
}

// ── Repository settings & lifecycle ──────────────────────────────────────────
//
// The Bitbucket repo-management surface: settings read/update, the admin probe, the
// lifecycle actions (rename / visibility / delete — archive and transfer are
// platform-impossible), default reviewers, branch restrictions, pipelines config /
// variables / schedules, and webhooks. Account UUIDs the app puts in paths are
// percent-encoded (braced) via [`encode_uuid`].

/// Whether the signed-in viewer is an admin of this repo. The old
/// `/user/permissions/repositories` endpoint is 410-GONE (CHANGE-2770); the
/// replacement is `GET /2.0/repositories/{ws}?role=admin&q=slug="{slug}"` — the
/// repo appears in `values` iff the viewer is an admin. `role=owner` matched 0 even
/// for an admin, so for Bitbucket owner := admin (the caller maps both). A slug
/// containing `"` is rejected up front (it would break the quoted BBQL value).
pub async fn repo_admin(repo_path: &str) -> AppResult<bool> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    if slug.contains('"') {
        return Err(AppError::Bitbucket(format!(
            "unexpected characters in repository slug: {slug}"
        )));
    }
    let creds = http::load_credentials().await?;
    // Bitbucket stores slugs lowercase and the BBQL `slug="…"` filter is case-sensitive
    // server-side — a mixed-case clone URL would match 0 rows and report a real admin as
    // non-admin. (`repo_admin_matches` below is case-insensitive.)
    let query = format!(r#"slug="{}""#, slug.to_ascii_lowercase());
    let path = format!(
        "repositories/{}?role=admin&q={}&pagelen=100",
        encode_query_value(&ws),
        encode_query_value(&query),
    );
    let page: BbPage<BbRepoSlug> =
        http::bb_get_json(&creds, &path, "repositories", BbOpKind::Read).await?;
    Ok(repo_admin_matches(&page.values, &slug))
}

/// Whether the signed-in viewer can push to this repo — the write twin of
/// [`repo_admin`], asking the same endpoint for `role=contributor` (Bitbucket's
/// write tier). The listing answering without the repo is an affirmative "no
/// write"; a credential/HTTP failure errors instead, so the caller can tell the
/// two apart.
pub async fn repo_write_access(repo_path: &str) -> AppResult<crate::forge::ForgeRepoWriteAccess> {
    let (ws, slug) = workspace_slug(repo_path).await?;
    if slug.contains('"') {
        return Err(AppError::Bitbucket(format!(
            "unexpected characters in repository slug: {slug}"
        )));
    }
    let creds = http::load_credentials().await?;
    // Lowercase the BBQL value — the server-side `slug="…"` filter is
    // case-sensitive, so a mixed-case clone URL would match 0 rows.
    let query = format!(r#"slug="{}""#, slug.to_ascii_lowercase());
    let path = format!(
        "repositories/{}?role=contributor&q={}&pagelen=100",
        encode_query_value(&ws),
        encode_query_value(&query),
    );
    let page: BbPage<BbRepoSlug> =
        http::bb_get_json(&creds, &path, "repositories", BbOpKind::Read).await?;
    let listed = repo_admin_matches(&page.values, &slug);
    Ok(crate::forge::ForgeRepoWriteAccess {
        can_push: Some(listed),
        // Bitbucket has no triage tier — issue/PR metadata rides on write.
        can_triage: Some(listed),
        role: listed.then(|| "contributor".to_string()),
        repo: Some(format!("{ws}/{slug}")),
        unknown_reason: None,
    })
}

/// A repo's slug only, for the role-scoped probes' slug match.
#[derive(Deserialize)]
struct BbRepoSlug {
    #[serde(default)]
    slug: String,
}

/// Whether a role-scoped repo list contains this slug (case-insensitive). Pure
/// (testable): the `q=slug="…"` filter is server-side, but we confirm the match
/// defensively rather than trusting a non-empty list.
fn repo_admin_matches(repos: &[BbRepoSlug], slug: &str) -> bool {
    repos.iter().any(|r| r.slug.eq_ignore_ascii_case(slug))
}

/// Delete the repository (`DELETE repositories/{ws}/{slug}`) → 204. Irreversible;
/// owner-scoped, enforced server-side.
pub async fn delete_repo(repo_path: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    http::bb_delete(&creds, &base).await
}

/// The origin remote's URL, so a rename can rewrite it preserving the scheme.
async fn origin_remote_url(repo_path: &str) -> AppResult<String> {
    crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await
}

/// Rewrite an `origin` remote URL to point at a new slug, preserving its scheme.
/// Pure (testable). Handles the three forms this app clones with: HTTPS
/// (`https://bitbucket.org/{ws}/{slug}.git`), `ssh://` SSH
/// (`ssh://git@bitbucket.org/{ws}/{slug}.git`), and scp-style SSH
/// (`git@bitbucket.org:{ws}/{slug}.git`). Returns `None` when the URL isn't a
/// recognized Bitbucket remote (so the caller leaves it alone).
fn rewritten_origin_url(old_url: &str, ws: &str, new_slug: &str) -> Option<String> {
    let trimmed = old_url.trim();
    if let Some(rest) = trimmed
        .strip_prefix("https://")
        .map(|r| ("https", r))
        .or_else(|| trimmed.strip_prefix("http://").map(|r| ("http", r)))
    {
        let (scheme, after_scheme) = rest;
        // Authority is everything up to the first '/'.
        let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
        // Strip an optional userinfo prefix (`user@`), then an optional `:port`.
        let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = host.split_once(':').map_or(host, |(h, _)| h);
        if !host.eq_ignore_ascii_case("bitbucket.org") {
            return None;
        }
        Some(format!("{scheme}://bitbucket.org/{ws}/{new_slug}.git"))
    } else if let Some(after_scheme) = trimmed.strip_prefix("ssh://") {
        // `ssh://git@bitbucket.org/ws/slug.git` — authority is up to the first '/',
        // preserving the userinfo (`git@`) prefix like the http(s) branch preserves
        // scheme. Only rewrite when the host is actually Bitbucket.
        let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
        // Split off an optional userinfo prefix (`user@`), keeping it to re-emit.
        let (userinfo, hostport) = match authority.rsplit_once('@') {
            Some((u, h)) => (format!("{u}@"), h),
            None => (String::new(), authority),
        };
        // Strip an optional `:port`.
        let host = hostport.split_once(':').map_or(hostport, |(h, _)| h);
        if !host.eq_ignore_ascii_case("bitbucket.org") {
            return None;
        }
        Some(format!("ssh://{userinfo}bitbucket.org/{ws}/{new_slug}.git"))
    } else if let Some((prefix, _rest)) = trimmed.split_once(':') {
        // scp-style `git@bitbucket.org:ws/slug.git` — keep the user@host prefix,
        // but only when the host is actually Bitbucket (a `git@github.com:…`
        // origin must be left alone).
        if prefix.eq_ignore_ascii_case("bitbucket.org")
            || prefix
                .rsplit_once('@')
                .is_some_and(|(_, h)| h.eq_ignore_ascii_case("bitbucket.org"))
        {
            Some(format!("{prefix}:{ws}/{new_slug}.git"))
        } else {
            None
        }
    } else {
        None
    }
}

/// Rename the repository and rewrite origin, as GitLab's arm does.
/// Bitbucket's old slug 404s outright; GitLab still redirects reads.
/// A local update failure discloses the completed rename and manual repair URL.
pub async fn rename_repo(
    state: &crate::state::AppState,
    repo_path: &str,
    new_name: &str,
) -> AppResult<()> {
    let new_name = new_name.trim();
    if new_name.is_empty() || new_name.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a repository name is required".into(),
        ));
    }
    let creds = http::load_credentials().await?;
    let (ws, _slug) = workspace_slug(repo_path).await?;
    let base = repo_base(repo_path).await?;
    let payload = serde_json::json!({ "name": new_name });
    let updated: BbRepoSlug = http::bb_put_json(&creds, &base, &payload, "repository").await?;
    let new_slug = updated.slug;
    if new_slug.is_empty() {
        return Err(AppError::Bitbucket(
            "Bitbucket renamed the repository but returned no new slug.".into(),
        ));
    }

    // Rewrite the local origin remote to the new slug (the old one 404s now). Best
    // effort on reading the current URL — if we can't read or recognize it, leave it.
    let old_url = origin_remote_url(repo_path).await.unwrap_or_default();
    if let Some(new_url) = rewritten_origin_url(&old_url, &ws, &new_slug) {
        if let Err(e) =
            crate::git::remote::set_remote_url(state, repo_path, "origin", &new_url).await
        {
            let e = crate::git::remote::with_busy_tail(e, "it wasn't updated.");
            return Err(AppError::Bitbucket(format!(
                "Renamed on Bitbucket, but the local 'origin' remote couldn't be updated — \
                 set it to {new_url} manually. ({e})"
            )));
        }
        // origin now points at the new slug — drop any cached (stale) URL so a forge query
        // within the TTL re-resolves it instead of hitting the old, now-404 URL.
        crate::git::remote::invalidate_remote_url_cache(repo_path, "origin");
    }
    Ok(())
}

/// Change visibility: `PUT {is_private}`. `is_private:false` can 400 with a clean
/// server message (e.g. "Public repositories must allow public forks.") — surface it
/// verbatim rather than pre-translating.
pub async fn set_visibility(repo_path: &str, is_private: bool) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let payload = serde_json::json!({ "is_private": is_private });
    http::bb_put_json::<serde_json::Value>(&creds, &base, &payload, "repository").await?;
    Ok(())
}

/// The Bitbucket repository settings the app manages, as the frontend consumes them.
/// Nullable scalars ride empty-string defaults (the established idiom).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketRepoSettings {
    pub name: String,
    pub slug: String,
    pub full_name: String,
    pub description: String,
    pub website: String,
    pub language: String,
    pub is_private: bool,
    /// "allow_forks" | "no_public_forks" | "no_forks".
    pub fork_policy: String,
    pub main_branch: String,
    pub web_url: String,
    pub project_key: String,
    pub project_name: String,
}

/// The raw repo read for the settings surface. Nullable scalars ride
/// `null_to_default` (Bitbucket nulls `description`/`website`/`language` rather than
/// omitting them).
#[derive(Deserialize, Default)]
struct BbRepoSettingsRaw {
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    slug: String,
    #[serde(default, deserialize_with = "null_to_default")]
    full_name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    description: String,
    #[serde(default, deserialize_with = "null_to_default")]
    website: String,
    #[serde(default, deserialize_with = "null_to_default")]
    language: String,
    #[serde(default, deserialize_with = "null_to_default")]
    is_private: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    fork_policy: String,
    #[serde(default)]
    mainbranch: Option<BbBranchRef>,
    #[serde(default)]
    project: Option<BbProject>,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
}

#[derive(Deserialize, Default)]
struct BbProject {
    #[serde(default, deserialize_with = "null_to_default")]
    key: String,
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
}

fn settings_from_repo(r: BbRepoSettingsRaw) -> BitbucketRepoSettings {
    let main_branch = r.mainbranch.map(|b| b.name).unwrap_or_default();
    let (project_key, project_name) = r
        .project
        .map(|p| (p.key, p.name))
        .unwrap_or_else(|| (String::new(), String::new()));
    let web_url = html_href(&r.links);
    BitbucketRepoSettings {
        name: r.name,
        slug: r.slug,
        full_name: r.full_name,
        description: r.description,
        website: r.website,
        language: r.language,
        is_private: r.is_private,
        fork_policy: r.fork_policy,
        main_branch,
        web_url,
        project_key,
        project_name,
    }
}

/// The repository settings read (`GET repositories/{ws}/{slug}`).
pub async fn repo_settings(repo_path: &str) -> AppResult<BitbucketRepoSettings> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let raw: BbRepoSettingsRaw =
        http::bb_get_json(&creds, &base, "repository", BbOpKind::Read).await?;
    Ok(settings_from_repo(raw))
}

/// The repo's `is_private` (→ neutral visibility string) plus fork provenance; Bitbucket
/// has no "internal" tier. Unlike the tolerant settings struct, `is_private` is STRICT
/// (`Option`, no default): a missing/null value is undeterminable and this probe must
/// error rather than guess "public". `parent` is the upstream embed Bitbucket returns for
/// a fork (null otherwise), so fork-ness rides the same round-trip.
#[derive(Deserialize)]
struct BbRepoVisibility {
    #[serde(default)]
    is_private: Option<bool>,
    #[serde(default)]
    parent: Option<BbForkParent>,
}

/// The `parent` embed on a fork — only its `full_name` ("workspace/slug") is
/// needed for the badge.
#[derive(Deserialize)]
struct BbForkParent {
    #[serde(default)]
    full_name: Option<String>,
}

pub async fn repo_visibility(repo_path: &str) -> AppResult<crate::forge::RepoVisibilityRaw> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let raw: BbRepoVisibility =
        http::bb_get_json(&creds, &base, "repository", BbOpKind::Read).await?;
    let is_private = raw.is_private.ok_or_else(|| {
        http::bb_unreadable(
            "the repository's visibility",
            "could not read the repository's visibility".into(),
        )
    })?;
    let is_fork = raw.parent.is_some();
    let parent = raw
        .parent
        .and_then(|p| p.full_name)
        .filter(|s| !s.is_empty());
    Ok(crate::forge::RepoVisibilityRaw {
        visibility: if is_private { "private" } else { "public" }.to_string(),
        is_fork,
        parent,
    })
}

/// The settings the General form sends back (the managed subset). Name and
/// visibility are deliberately absent — the Danger zone owns them (rename +
/// set-visibility).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketRepoSettingsInput {
    pub description: String,
    pub website: String,
    pub language: String,
    pub fork_policy: String,
    pub main_branch: String,
}

/// Build the settings-update PUT body. Pure (testable). `mainbranch` rides only when
/// a non-empty branch is chosen (an empty repo has none). `fork_policy` is only sent
/// when non-empty (an empty value would 400).
fn build_settings_update_body(input: &BitbucketRepoSettingsInput) -> serde_json::Value {
    let mut body = serde_json::json!({
        "description": input.description,
        "website": input.website,
        "language": input.language,
    });
    if !input.fork_policy.is_empty() {
        body["fork_policy"] = serde_json::Value::String(input.fork_policy.clone());
    }
    if !input.main_branch.is_empty() {
        body["mainbranch"] = serde_json::json!({ "type": "branch", "name": input.main_branch });
    }
    body
}

/// Batch-save the managed settings via one `PUT repositories/{ws}/{slug}`, returning
/// the fresh settings.
pub async fn update_repo_settings(
    repo_path: &str,
    input: BitbucketRepoSettingsInput,
) -> AppResult<BitbucketRepoSettings> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let payload = build_settings_update_body(&input);
    let raw: BbRepoSettingsRaw = http::bb_put_json(&creds, &base, &payload, "repository").await?;
    Ok(settings_from_repo(raw))
}

// ── Workspaces ───────────────────────────────────────────────────────────────

/// A workspace the viewer belongs to, for the publish target picker.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketWorkspace {
    pub slug: String,
    pub administrator: bool,
}

/// One `/2.0/user/workspaces` membership entry, with the `administrator` flag the
/// publish picker needs (distinct from the read-only [`BbWorkspaceAccess`] used for
/// the clone browser, which only needs the slug).
#[derive(Deserialize)]
struct BbWorkspaceMembership {
    #[serde(default)]
    workspace: Option<BbWorkspace>,
    #[serde(default, deserialize_with = "null_to_default")]
    administrator: bool,
}

/// Map one `/2.0/user/workspaces` membership onto a [`BitbucketWorkspace`] — `None`
/// for an entry with no nested workspace or an empty slug. Pure (testable).
fn from_bb_workspace_membership(m: BbWorkspaceMembership) -> Option<BitbucketWorkspace> {
    let administrator = m.administrator;
    m.workspace
        .map(|w| w.slug)
        .filter(|s| !s.is_empty())
        .map(|slug| BitbucketWorkspace {
            slug,
            administrator,
        })
}

/// The viewer's workspaces (`GET /2.0/user/workspaces`), account-scoped (no repo).
/// Follows `next` up to 5 pages. Skips entries with no nested workspace / empty slug.
pub async fn workspaces() -> AppResult<Vec<BitbucketWorkspace>> {
    let creds = http::load_credentials().await?;
    let memberships: Vec<BbWorkspaceMembership> = bb_paginate(
        &creds,
        "user/workspaces?pagelen=100".to_string(),
        "workspaces",
    )
    .await?;
    Ok(memberships
        .into_iter()
        .filter_map(from_bb_workspace_membership)
        .collect())
}

// ── Default reviewers ────────────────────────────────────────────────────────

/// The repo's default reviewers (`GET .../default-reviewers?pagelen=100`, follow
/// `next` ≤5 pages). Maps onto `ForgeUserRef` (id = uuid, label = display name).
pub async fn default_reviewers(repo_path: &str) -> AppResult<Vec<ForgeUserRef>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/default-reviewers?pagelen=100");
    let users: Vec<BbUser> = bb_paginate(&creds, url, "default reviewers").await?;
    Ok(users
        .into_iter()
        .filter_map(|u| {
            let id = u.uuid.clone().unwrap_or_default();
            if id.is_empty() {
                return None;
            }
            Some(ForgeUserRef {
                id,
                label: user_login(&u),
                avatar_url: user_avatar(&u),
                is_bot: false,
            })
        })
        .collect())
}

/// Add a default reviewer (`PUT .../default-reviewers/{pct-enc-braced-uuid}`, empty
/// body → 200). The repo owner CAN be a default reviewer (unlike PR reviewers).
pub async fn default_reviewer_add(repo_path: &str, uuid: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/default-reviewers/{}", encode_uuid(uuid));
    // PUT with an empty JSON object body (the endpoint takes no fields).
    let payload = serde_json::json!({});
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "default reviewer").await?;
    Ok(())
}

/// Remove a default reviewer (`DELETE .../default-reviewers/{pct-enc-braced-uuid}` →
/// 204).
pub async fn default_reviewer_remove(repo_path: &str, uuid: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/default-reviewers/{}", encode_uuid(uuid));
    http::bb_delete(&creds, &path).await
}

/// The workspace-member picker candidates for default reviewers — everyone in the
/// workspace, WITHOUT the PR-author exclusion `reviewer_candidates` applies.
pub async fn member_candidates(repo_path: &str) -> AppResult<Vec<ForgeUserRef>> {
    let creds = http::load_credentials().await?;
    let (ws, _slug) = workspace_slug(repo_path).await?;
    let (members, truncated) = workspace_members(&creds, &ws).await?;
    // Reuse the map/sort with an empty author filter (nothing excluded). This command's
    // wire shape is the bare array, so the walk flag and ceiling stop here.
    Ok(reviewer_candidates_from(members, "", truncated).users)
}

// ── Branch restrictions ──────────────────────────────────────────────────────

/// A branch restriction, as the frontend consumes it. The server `id` is numeric on
/// the wire; it travels as a String over IPC (the u64-precision rule).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketBranchRestriction {
    pub id: String,
    pub kind: String,
    pub pattern: String,
    pub branch_match_kind: String,
    pub value: Option<u32>,
}

/// The raw branch-restriction object (`id` numeric, `value` optional).
#[derive(Deserialize)]
struct BbBranchRestrictionRaw {
    #[serde(default)]
    id: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    kind: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pattern: String,
    #[serde(default, deserialize_with = "null_to_default")]
    branch_match_kind: String,
    #[serde(default)]
    value: Option<u32>,
}

fn from_bb_branch_restriction(r: BbBranchRestrictionRaw) -> BitbucketBranchRestriction {
    BitbucketBranchRestriction {
        id: r.id.to_string(),
        kind: r.kind,
        pattern: r.pattern,
        branch_match_kind: r.branch_match_kind,
        value: r.value,
    }
}

/// Build a branch-restriction create/update body. Pure (testable). Always sends the
/// FULL shape (`kind` + `branch_match_kind:"glob"` + `pattern` + empty `users`/
/// `groups` + `value`) — a partial PUT is rejected. `value` rides only when present.
fn build_branch_restriction_body(
    kind: &str,
    pattern: &str,
    value: Option<u32>,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "kind": kind,
        "branch_match_kind": "glob",
        "pattern": pattern,
        "users": [],
        "groups": [],
    });
    if let Some(v) = value {
        body["value"] = serde_json::json!(v);
    } else {
        body["value"] = serde_json::Value::Null;
    }
    body
}

/// The repo's branch restrictions (`GET .../branch-restrictions?pagelen=100`, follow
/// `next` ≤5 pages).
pub async fn branch_restrictions(repo_path: &str) -> AppResult<Vec<BitbucketBranchRestriction>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/branch-restrictions?pagelen=100");
    let raw: Vec<BbBranchRestrictionRaw> = bb_paginate(&creds, url, "branch restrictions").await?;
    Ok(raw.into_iter().map(from_bb_branch_restriction).collect())
}

/// Create a branch restriction (`POST .../branch-restrictions` → 201 with numeric id).
pub async fn branch_restriction_create(
    repo_path: &str,
    kind: &str,
    pattern: &str,
    value: Option<u32>,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/branch-restrictions");
    let payload = build_branch_restriction_body(kind, pattern, value);
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "branch restriction").await?;
    Ok(())
}

/// Update a branch restriction (`PUT .../branch-restrictions/{id}` with the FULL
/// shape → 200).
pub async fn branch_restriction_update(
    repo_path: &str,
    id: &str,
    kind: &str,
    pattern: &str,
    value: Option<u32>,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/branch-restrictions/{}", encode_query_value(id));
    let payload = build_branch_restriction_body(kind, pattern, value);
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "branch restriction").await?;
    Ok(())
}

/// Delete a branch restriction (`DELETE .../branch-restrictions/{id}` → 204).
pub async fn branch_restriction_delete(repo_path: &str, id: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/branch-restrictions/{}", encode_query_value(id));
    http::bb_delete(&creds, &path).await
}

// ── Pipelines config, variables & schedules ──────────────────────────────────

/// Whether Bitbucket Pipelines is enabled for the repo.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketPipelinesConfig {
    pub enabled: bool,
}

#[derive(Deserialize, Default)]
struct BbPipelinesConfigRaw {
    #[serde(default, deserialize_with = "null_to_default")]
    enabled: bool,
}

/// Parse a `pipelines_config` `(status, body)` into a [`BitbucketPipelinesConfig`].
/// A never-configured repo 404s → `{enabled:false}` (Bitbucket's error message wording
/// isn't guaranteed to mention "404"/"not found", so branch on the numeric status like
/// the expired-log path does); 2xx → parse the JSON; any other status → the normal
/// [`http::bb_error_detail`] read mapping so 401/403 messages stay identical to the
/// JSON helper.
fn parse_pipelines_config(status: u16, body: &str) -> AppResult<BitbucketPipelinesConfig> {
    if status == 404 {
        return Ok(BitbucketPipelinesConfig { enabled: false });
    }
    if !(200..300).contains(&status) {
        return Err(AppError::Bitbucket(http::bb_error_detail(
            status,
            body,
            BbOpKind::Read,
        )));
    }
    let raw: BbPipelinesConfigRaw = serde_json::from_str(body).map_err(|e| {
        http::bb_unreadable(
            "the pipeline settings",
            format!("could not parse Bitbucket pipelines config: {e}"),
        )
    })?;
    Ok(BitbucketPipelinesConfig {
        enabled: raw.enabled,
    })
}

/// The pipelines config (`GET .../pipelines_config`). A never-configured repo 404s →
/// map to `{enabled:false}` rather than surfacing an error.
pub async fn pipelines_config(repo_path: &str) -> AppResult<BitbucketPipelinesConfig> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config");
    let (status, body) = http::bb_get_text_status(&creds, &path).await?;
    parse_pipelines_config(status, &body)
}

/// Enable / disable Pipelines (`PUT .../pipelines_config {enabled}`).
pub async fn pipelines_config_update(repo_path: &str, enabled: bool) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config");
    let payload = serde_json::json!({ "enabled": enabled });
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pipelines config").await?;
    Ok(())
}

/// A pipeline variable. A secured variable's `value` is write-only (omitted from
/// reads) → `None`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketPipelineVariable {
    pub uuid: String,
    pub key: String,
    pub value: Option<String>,
    pub secured: bool,
}

#[derive(Deserialize)]
struct BbPipelineVariableRaw {
    #[serde(default)]
    uuid: String,
    #[serde(default, deserialize_with = "null_to_default")]
    key: String,
    #[serde(default)]
    value: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    secured: bool,
}

fn from_bb_pipeline_variable(v: BbPipelineVariableRaw) -> BitbucketPipelineVariable {
    // A secured variable never returns its value; force None so the frontend never
    // shows a stale/blank secured value as if it were the real one.
    let value = if v.secured { None } else { v.value };
    BitbucketPipelineVariable {
        uuid: v.uuid,
        key: v.key,
        value,
        secured: v.secured,
    }
}

/// The repo's pipeline variables (`GET .../pipelines_config/variables/?pagelen=100`,
/// follow `next` ≤5 pages). Note the TRAILING SLASH on `variables/`.
pub async fn pipeline_variables(repo_path: &str) -> AppResult<Vec<BitbucketPipelineVariable>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/pipelines_config/variables/?pagelen=100");
    let raw: Vec<BbPipelineVariableRaw> = bb_paginate(&creds, url, "pipeline variables").await?;
    Ok(raw.into_iter().map(from_bb_pipeline_variable).collect())
}

/// Create a pipeline variable (`POST .../pipelines_config/variables/` → 201).
pub async fn pipeline_variable_create(
    repo_path: &str,
    key: &str,
    value: &str,
    secured: bool,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/variables/");
    let payload = serde_json::json!({ "key": key, "value": value, "secured": secured });
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "pipeline variable").await?;
    Ok(())
}

/// Update a pipeline variable (`PUT .../pipelines_config/variables/{pct-enc-uuid}` →
/// 200). The key is immutable; only value + secured change.
pub async fn pipeline_variable_update(
    repo_path: &str,
    uuid: &str,
    value: &str,
    secured: bool,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/variables/{}", encode_uuid(uuid));
    let payload = serde_json::json!({ "value": value, "secured": secured });
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pipeline variable").await?;
    Ok(())
}

/// Delete a pipeline variable (`DELETE .../pipelines_config/variables/{pct-enc-uuid}`
/// → 204).
pub async fn pipeline_variable_delete(repo_path: &str, uuid: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/variables/{}", encode_uuid(uuid));
    http::bb_delete(&creds, &path).await
}

/// A pipeline schedule (a cron-triggered pipeline on a branch).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketPipelineSchedule {
    pub uuid: String,
    pub enabled: bool,
    /// QUARTZ-format cron (e.g. "0 0 12 * * ?").
    pub cron_pattern: String,
    pub ref_name: String,
}

#[derive(Deserialize)]
struct BbPipelineScheduleRaw {
    #[serde(default)]
    uuid: String,
    #[serde(default, deserialize_with = "null_to_default")]
    enabled: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    cron_pattern: String,
    #[serde(default)]
    target: Option<BbScheduleTarget>,
}

#[derive(Deserialize, Default)]
struct BbScheduleTarget {
    #[serde(default, deserialize_with = "null_to_default")]
    ref_name: String,
}

fn from_bb_pipeline_schedule(s: BbPipelineScheduleRaw) -> BitbucketPipelineSchedule {
    let ref_name = s.target.map(|t| t.ref_name).unwrap_or_default();
    BitbucketPipelineSchedule {
        uuid: s.uuid,
        enabled: s.enabled,
        cron_pattern: s.cron_pattern,
        ref_name,
    }
}

/// Build a schedule-create body. Pure (testable). The `selector.pattern` rides the
/// same `ref_name` as the target branch. `cron_pattern` is QUARTZ format (validated).
fn build_schedule_create_body(
    ref_name: &str,
    cron_pattern: &str,
    enabled: bool,
) -> serde_json::Value {
    serde_json::json!({
        "type": "pipeline_schedule",
        "enabled": enabled,
        "cron_pattern": cron_pattern,
        "target": {
            "type": "pipeline_ref_target",
            "ref_type": "branch",
            "ref_name": ref_name,
            "selector": {
                "type": "branches",
                "pattern": ref_name,
            },
        },
    })
}

/// The repo's pipeline schedules (`GET .../pipelines_config/schedules/?pagelen=100`,
/// follow `next` ≤5 pages). Note the TRAILING SLASH.
pub async fn pipeline_schedules(repo_path: &str) -> AppResult<Vec<BitbucketPipelineSchedule>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/pipelines_config/schedules/?pagelen=100");
    let raw: Vec<BbPipelineScheduleRaw> = bb_paginate(&creds, url, "pipeline schedules").await?;
    Ok(raw.into_iter().map(from_bb_pipeline_schedule).collect())
}

/// Create a pipeline schedule (`POST .../pipelines_config/schedules/` → 201).
pub async fn pipeline_schedule_create(
    repo_path: &str,
    ref_name: &str,
    cron_pattern: &str,
    enabled: bool,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/schedules/");
    let payload = build_schedule_create_body(ref_name, cron_pattern, enabled);
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "pipeline schedule").await?;
    Ok(())
}

/// Toggle a schedule's enabled state (`PUT .../schedules/{uuid} {enabled}` → 200).
pub async fn pipeline_schedule_set_enabled(
    repo_path: &str,
    uuid: &str,
    enabled: bool,
) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/schedules/{}", encode_uuid(uuid));
    let payload = serde_json::json!({ "enabled": enabled });
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "pipeline schedule").await?;
    Ok(())
}

/// Delete a schedule (`DELETE .../schedules/{uuid}` → 204).
pub async fn pipeline_schedule_delete(repo_path: &str, uuid: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/pipelines_config/schedules/{}", encode_uuid(uuid));
    http::bb_delete(&creds, &path).await
}

// ── Webhooks ─────────────────────────────────────────────────────────────────

/// A repository webhook. Bitbucket has no delivery-log API (no deliveries feature).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketHook {
    pub uuid: String,
    pub description: String,
    pub url: String,
    pub active: bool,
    pub events: Vec<String>,
    pub skip_cert_verification: bool,
}

#[derive(Deserialize)]
struct BbHookRaw {
    #[serde(default)]
    uuid: String,
    #[serde(default, deserialize_with = "null_to_default")]
    description: String,
    #[serde(default, deserialize_with = "null_to_default")]
    url: String,
    #[serde(default, deserialize_with = "null_to_default")]
    active: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    events: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    skip_cert_verification: bool,
}

fn from_bb_hook(h: BbHookRaw) -> BitbucketHook {
    BitbucketHook {
        uuid: h.uuid,
        description: h.description,
        url: h.url,
        active: h.active,
        events: h.events,
        skip_cert_verification: h.skip_cert_verification,
    }
}

/// What the webhook form sends. A PUT requires the FULL shape (a partial PUT 400s
/// with "You cannot create a webhook without any events").
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BitbucketHookInput {
    pub description: String,
    pub url: String,
    pub active: bool,
    pub events: Vec<String>,
    pub skip_cert_verification: bool,
}

/// Build a webhook create/update body. Pure (testable). Always the FULL shape.
fn build_hook_body(input: &BitbucketHookInput) -> serde_json::Value {
    serde_json::json!({
        "description": input.description,
        "url": input.url,
        "active": input.active,
        "events": input.events,
        "skip_cert_verification": input.skip_cert_verification,
    })
}

/// The repo's webhooks (`GET .../hooks?pagelen=100`, follow `next` ≤5 pages).
pub async fn hooks(repo_path: &str) -> AppResult<Vec<BitbucketHook>> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let url = format!("{base}/hooks?pagelen=100");
    let raw: Vec<BbHookRaw> = bb_paginate(&creds, url, "webhooks").await?;
    Ok(raw.into_iter().map(from_bb_hook).collect())
}

/// Create a webhook (`POST .../hooks` → 201).
pub async fn hook_create(repo_path: &str, input: BitbucketHookInput) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/hooks");
    let payload = build_hook_body(&input);
    http::bb_post_json::<serde_json::Value>(&creds, &path, &payload, "webhook").await?;
    Ok(())
}

/// Update a webhook (`PUT .../hooks/{pct-enc-uuid}` with the FULL shape → 200).
pub async fn hook_update(repo_path: &str, uuid: &str, input: BitbucketHookInput) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/hooks/{}", encode_uuid(uuid));
    let payload = build_hook_body(&input);
    http::bb_put_json::<serde_json::Value>(&creds, &path, &payload, "webhook").await?;
    Ok(())
}

/// Delete a webhook (`DELETE .../hooks/{pct-enc-uuid}` → 204).
pub async fn hook_delete(repo_path: &str, uuid: &str) -> AppResult<()> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/hooks/{}", encode_uuid(uuid));
    http::bb_delete(&creds, &path).await
}

// ── Publish ──────────────────────────────────────────────────────────────────

/// A slug-grammar check for a name that becomes a Bitbucket repo slug. Pure
/// (testable). The server lowercases the name into the slug, so the grammar allows
/// the mixed-case input: `^[A-Za-z0-9][A-Za-z0-9._-]*$`.
fn is_valid_repo_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Build the repo-create body. Pure (testable). Empty description/website are
/// omitted (Bitbucket accepts them, but omitting keeps the object clean).
fn build_publish_body(is_private: bool, description: &str, website: &str) -> serde_json::Value {
    let mut body = serde_json::json!({ "scm": "git", "is_private": is_private });
    if !description.is_empty() {
        body["description"] = serde_json::Value::String(description.to_string());
    }
    if !website.is_empty() {
        body["website"] = serde_json::Value::String(website.to_string());
    }
    body
}

/// A created repo's identity (slug + html link).
#[derive(Deserialize)]
struct BbCreatedRepo {
    #[serde(default)]
    slug: String,
    #[serde(default)]
    links: Option<BbHtmlLinks>,
}

/// Disclose a confirmed creation on line one when its body cannot be read.
/// Publishing stops before adding a remote or pushing, so include manual recovery.
fn created_repo_response(
    status: u16,
    body: AppResult<String>,
    url: &str,
) -> AppResult<BbCreatedRepo> {
    match body {
        Err(error) if !(200..300).contains(&status) => Err(AppError::Bitbucket(format!(
            "Bitbucket rejected the repository create (HTTP {status}) and the response couldn't be read.\n{error}"
        ))),
        Err(error) => Err(AppError::Bitbucket(format!(
            "The repository WAS created at {url} — add it as a remote and push manually, \
             or delete it there and retry.\n{error}"
        ))),
        Ok(body) => parse_created_repo(status, &body, url),
    }
}

/// Reject non-2xx responses normally; disclose creation when a read 2xx body won't parse.
/// The toast uses line one alone, so the creation fact and recovery belong there.
fn parse_created_repo(status: u16, body: &str, created_at_url: &str) -> AppResult<BbCreatedRepo> {
    if !(200..300).contains(&status) {
        return Err(http::http_error(status, body));
    }
    serde_json::from_str(body).map_err(|e| {
        AppError::Bitbucket(format!(
            "Couldn't read the new repository back, but it WAS created at \
             {created_at_url} — add it as a remote and push manually, or delete it \
             there and retry.\n\
             could not parse Bitbucket created repository: {e}"
        ))
    })
}

/// Leads with the repository left behind; a publishing refusal carries no retry advice,
/// since a retry is refused again.
fn created_repo_push_error(url: &str, error: AppError) -> AppError {
    if crate::git::remote::is_publishing_refusal(&error) {
        return AppError::Bitbucket(format!(
            "Publishing didn't finish, but the repository WAS created at {url} and origin points at it.\n{error}"
        ));
    }
    AppError::Bitbucket(format!(
        "The repository WAS created at {url} and origin points at it — retry the push.\n{error}"
    ))
}

/// Validate locally before creating, adding `origin`, and pushing; return the repo URL.
/// After a confirmed creation, errors disclose it via [`created_repo_response`] or the
/// later created-repository prefix, so recovery accounts for the repository left behind.
pub async fn publish_repo(
    state: &crate::state::AppState,
    repo_path: &str,
    name: &str,
    private: bool,
    description: &str,
    website: &str,
    workspace: Option<String>,
) -> AppResult<String> {
    // ── Pre-mutation guards (all before the create POST). ──
    let workspace = workspace.map(|w| w.trim().to_string()).unwrap_or_default();
    if workspace.is_empty() {
        return Err(AppError::InvalidArgument(
            "choose a Bitbucket workspace to publish into".into(),
        ));
    }
    let name = name.trim();
    if !is_valid_repo_name(name) {
        return Err(AppError::InvalidArgument(
            "repository names must start with a letter or digit and use only letters, digits, '.', '_' or '-'".into(),
        ));
    }
    let description = description.trim();
    let website = website.trim();

    // Current branch (unborn / detached HEAD → a clear error), validated for the
    // publish refspec — still before the create POST.
    let branch = crate::git::remote::publish_branch(repo_path).await?;

    // Origin must not already exist (an externally-added origin would strand an
    // orphaned repo when the post-create `remote add` fails).
    crate::git::remote::refuse_existing_origin(repo_path).await?;

    let creds = http::load_credentials().await?;

    // ── Create the repo (the slug is the lowercased name; the server assigns the
    //    project). ──
    let slug = name.to_ascii_lowercase();
    let create_path = format!(
        "repositories/{}/{}",
        encode_query_value(&workspace),
        encode_query_value(&slug),
    );
    let payload = build_publish_body(private, description, website);
    // The slug is ours before the server answers, so the disclosure exists before the
    // POST does — the create's own parse failure is already past the point of no return.
    let created_at_url = format!("https://bitbucket.org/{workspace}/{slug}");
    // Only a received 2xx can establish creation when the response body is unreadable.
    let landed = LandedWrite::Created("repository");
    let (status, _, body) =
        http::bb_send_request_split(&creds, reqwest::Method::POST, &create_path, Some(&payload))
            .await
            .map_err(|e| crate::forge::timed_out_write(e, "Bitbucket", landed))?;
    let created = created_repo_response(status, body, &created_at_url)?;
    let created_slug = if created.slug.is_empty() {
        slug.clone()
    } else {
        created.slug
    };
    let html_url = html_href(&created.links);
    let html_url = if html_url.is_empty() {
        format!("https://bitbucket.org/{workspace}/{created_slug}")
    } else {
        html_url
    };
    // From here on, any failure must disclose that the repo WAS created.
    let created_hint = format!("The repository WAS created at {html_url}, but ");

    // ── Seed git's credential store so the push authenticates non-interactively (see
    //    `seed_git_credential`). Best-effort — the push surfaces any auth failure. ──
    let _ = seed_git_credential().await;

    // ── Add origin, then push the current branch. ──
    let remote_url = format!("https://bitbucket.org/{workspace}/{created_slug}.git");
    if let Err(e) = crate::git::remote::git_remote_add_core(
        state,
        repo_path.to_string(),
        "origin".into(),
        remote_url.clone(),
    )
    .await
    {
        // Re-publishing would re-create the repository, so the busy refusal's next step
        // is the manual one.
        let e = crate::git::remote::with_busy_tail(
            e,
            &format!("it wasn't added — add {remote_url} as 'origin' and push manually."),
        );
        return Err(AppError::Bitbucket(format!(
            "{created_hint}adding the 'origin' remote failed: {e}"
        )));
    }

    let spec = crate::git::remote::publish_refspec(&branch);
    // NETWORK domain (see `create_pr`'s push): the credentials ride the argv, so the
    // empty `cred` slice leaves both the command and the ambient retry unchanged.
    if let Err(e) = crate::git::remote::run_git_mutating_with_creds_for_branch(
        state,
        repo_path,
        &[],
        &[
            "-c",
            "credential.interactive=false",
            "push",
            "-u",
            "origin",
            &spec,
        ],
        crate::git::runner::NETWORK_TIMEOUT,
        &branch,
    )
    .await
    {
        return Err(created_repo_push_error(&html_url, e));
    }

    Ok(html_url)
}

// ── Explore: repo search / fork-by-name / README ──────────────────────────────
//
// Bitbucket retired global repo search (`GET /2.0/repositories` → 410 Gone,
// CHANGE-2770), so Explore search is workspace-scoped by design: iterate the viewer's
// workspaces and run a `q=name~"…"` filter in each, aggregating. Fork and README address
// the repo by `owner/name` (grammar-validated). Bitbucket Cloud has no stars, so
// `star_repo`/`starred` are inert.

/// Bitbucket's single page cap for the workspace repo-search endpoint.
const BB_SEARCH_PAGELEN: u32 = 50;

/// Escape a user query for embedding inside a BBQL double-quoted string literal
/// (`name ~ "<escaped>"`). A backslash and a double-quote are the two characters
/// that would break out of the literal, so each is backslash-escaped. Pure, tested.
fn bbql_escape(query: &str) -> String {
    let mut out = String::with_capacity(query.len());
    for c in query.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out
}

/// One search-result repo from a `serde_json::Value` item of a workspace repo page.
/// Tolerant: a missing `full_name` skips the item. Bitbucket carries `language` and
/// `mainbranch`, but no star concept, so `stars` is always `None`.
///
/// CRITICAL: `name` must be the URL SLUG (`slug`), never Bitbucket's `name` field —
/// that's the DISPLAY name and can diverge from the slug. Every by-owner/name
/// command (README, fork) addresses `{owner}/{name}`, so a display name there 404s.
/// `owner` and the slug fallback are derived from `full_name` (`workspace/slug`) so
/// the identity `owner + "/" + name == full_name` ALWAYS holds.
fn bb_search_repo_from_value(item: &serde_json::Value) -> Option<ForgeSearchRepo> {
    use serde_json::Value;
    let full_name = item.get("full_name").and_then(Value::as_str)?.to_string();
    if full_name.is_empty() {
        return None;
    }
    // Clone URLs live in links.clone[] keyed by name ("https"/"ssh").
    let clone_link = |kind: &str| -> String {
        item.get("links")
            .and_then(|l| l.get("clone"))
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|c| c.get("name").and_then(Value::as_str) == Some(kind))
                    .and_then(|c| c.get("href").and_then(Value::as_str))
            })
            .unwrap_or("")
            .to_string()
    };
    // Owner and slug derived from full_name (`workspace/slug`) so `owner/name ==
    // full_name`. Prefer the explicit `slug` field for the slug; fall back to the
    // last `/`-segment of full_name (never the display `name` field).
    let (owner, name_from_full) = match full_name.rsplit_once('/') {
        Some((o, n)) => (o.to_string(), n.to_string()),
        None => (String::new(), full_name.clone()),
    };
    let name = item
        .get("slug")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(name_from_full);
    let str_field = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    // Bitbucket's `language` is often an empty string rather than absent — treat
    // empty as None so the UI doesn't render a blank language chip.
    let language = str_field("language").filter(|s| !s.is_empty());
    Some(ForgeSearchRepo {
        owner,
        name,
        full_name,
        private: item
            .get("is_private")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        // Bitbucket Cloud has no repo-archived concept.
        archived: false,
        fork: item.get("parent").map(|v| !v.is_null()).unwrap_or(false),
        clone_url: clone_link("https"),
        ssh_url: clone_link("ssh"),
        description: str_field("description"),
        updated_at: str_field("updated_on"),
        stars: None,
        language,
        web_url: item
            .get("links")
            .and_then(|l| l.get("html"))
            .and_then(|h| h.get("href"))
            .and_then(Value::as_str)
            .map(str::to_string),
        default_branch: item
            .get("mainbranch")
            .and_then(|b| b.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Search Bitbucket repositories for the Explore view — workspace-scoped by design
/// (global repo search was retired). Runs a `name ~ "<query>"` filter across the
/// viewer's workspaces CONCURRENTLY. `page` is ignored (no cross-workspace paging);
/// any `sort` maps to `-updated_on` (Bitbucket has no stars). An empty query is
/// rejected upstream by the dispatcher. Best-effort per workspace (one erroring
/// doesn't sink the others), but if EVERY workspace fetch fails, the last error
/// surfaces rather than an empty "no results" list — mirroring `list_repos`.
pub async fn search_repos(query: &str, _sort: &str, _page: u32) -> AppResult<ForgeSearchList> {
    let creds = http::load_credentials().await?;
    let bbql = format!("name ~ \"{}\"", bbql_escape(query));
    let q_enc = encode_query_value(&bbql);
    let ws_list = workspaces().await?;
    // Fetch every workspace's page concurrently (the local join_all — no futures crate).
    let pages = crate::forge::futures_join_all(ws_list.iter().map(|ws| {
        let creds = &creds;
        let q_enc = &q_enc;
        async move {
            let path = format!(
                "repositories/{}?q={q_enc}&sort=-updated_on&pagelen={BB_SEARCH_PAGELEN}",
                encode_query_value(&ws.slug),
            );
            http::bb_get_json::<BbPage<serde_json::Value>>(
                creds,
                &path,
                "repositories",
                BbOpKind::Read,
            )
            .await
        }
    }))
    .await;
    let mut repos: Vec<ForgeSearchRepo> = Vec::new();
    let mut any_ok = false;
    let mut last_err: Option<AppError> = None;
    for page in pages {
        match page {
            Ok(page) => {
                any_ok = true;
                repos.extend(page.values.iter().filter_map(bb_search_repo_from_value));
            }
            Err(e) => last_err = Some(e),
        }
    }
    // Every workspace fetch failed (and there was at least one) → surface the error
    // instead of a misleading empty result.
    if !ws_list.is_empty() && !any_ok {
        return Err(last_err.unwrap_or_else(|| {
            AppError::Bitbucket("could not search Bitbucket repositories".into())
        }));
    }
    Ok(ForgeSearchList {
        repos,
        has_more: false,
        total: None,
    })
}

/// The https clone address Bitbucket reports for `full_name` (`workspace/slug`),
/// mapped through Explore's row mapper so it is the value Explore's rows carry. Both
/// segments are validated, as fork-by-name validates them, before any request.
pub async fn repo_clone_url(full_name: &str) -> AppResult<String> {
    let (workspace, slug) = clone_url_slug(full_name)?;
    let creds = http::load_credentials().await?;
    let path = format!(
        "repositories/{}/{}",
        encode_query_value(workspace),
        encode_query_value(slug),
    );
    let repo: serde_json::Value =
        http::bb_get_json(&creds, &path, "repository", BbOpKind::Read).await?;
    clone_url_from_repo_value(&repo, full_name)
}

/// `workspace/slug` split and validated with fork-by-name's owner and name grammar.
/// Pure.
fn clone_url_slug(full_name: &str) -> AppResult<(&str, &str)> {
    let Some((workspace, slug)) = full_name.split_once('/') else {
        return Err(AppError::InvalidArgument(format!(
            "invalid repository: {full_name}"
        )));
    };
    validate_owner(workspace)?;
    validate_repo_name(slug)?;
    Ok((workspace, slug))
}

/// A repository object's https clone address, only once it names `full_name` and its
/// web and clone addresses are on bitbucket.org, the clone address at that path
/// (`crate::forge::verified_clone_url`; the fixed API base answers for that authority
/// alone), or an `Err`: the caller clones exactly what the forge reported for the
/// repository it asked for. Pure.
fn clone_url_from_repo_value(value: &serde_json::Value, full_name: &str) -> AppResult<String> {
    let repo = bb_search_repo_from_value(value).ok_or_else(|| {
        http::bb_unreadable(
            "the repository's clone address",
            "the repository answer carried no full_name".into(),
        )
    })?;
    crate::forge::verified_clone_url(repo, "bitbucket.org", full_name)
        .map_err(|why| http::bb_unreadable("the repository's clone address", why))
}

/// Fork a Bitbucket repo by `owner/name` — `POST repositories/{owner}/{name}/forks`
/// with an empty body, which leaves the destination workspace to Bitbucket. The
/// response is the new repo object (its `full_name` names where the fork actually
/// landed); readiness is a bounded `GET` poll on the fork (5×2s → ready on 200).
pub async fn fork_repo(owner: &str, name: &str) -> AppResult<ForgeForkResult> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let creds = http::load_credentials().await?;
    let path = format!(
        "repositories/{}/{}/forks",
        encode_query_value(owner),
        encode_query_value(name),
    );
    let reply: serde_json::Value =
        http::bb_post_json(&creds, &path, &serde_json::json!({}), "fork").await?;
    let mut fork = forked_repo(&reply)?;
    // Readiness: poll the fork by its full_name (5×2s) — 200 ⇒ ready. Bitbucket's
    // async fork semantics aren't documented-confirmed; the bounded poll covers
    // both a synchronous and an eventual-consistency case.
    fork.ready = poll_fork_ready(&creds, &fork.full_name).await;
    Ok(fork)
}

/// The fork an accepted reply names, not yet polled (`ready` false). A reply without
/// a readable `full_name` names no fork to poll or open, so it is the may-already-exist
/// hedge, as for a created task.
fn forked_repo(fork: &serde_json::Value) -> AppResult<ForgeForkResult> {
    use serde_json::Value;
    let full_name = fork
        .get("full_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if full_name.is_empty() {
        return Err(crate::forge::created_reply_unreadable(
            Provider::Bitbucket,
            "fork",
            false,
        ));
    }
    let clone_url = fork
        .get("links")
        .and_then(|l| l.get("clone"))
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|c| c.get("name").and_then(Value::as_str) == Some("https"))
                .and_then(|c| c.get("href").and_then(Value::as_str))
        })
        .unwrap_or("")
        .to_string();
    let web_url = fork
        .get("links")
        .and_then(|l| l.get("html"))
        .and_then(|h| h.get("href"))
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(ForgeForkResult {
        full_name,
        clone_url,
        web_url,
        ready: false,
    })
}

/// Poll `GET repositories/{full_name}` on the shared [`FORK_POLL_ATTEMPTS`] /
/// [`FORK_POLL_DELAY`] cadence; ready on the first 2xx. `false` if it never became
/// ready in the bound (not an error).
async fn poll_fork_ready(creds: &BbCredentials, full_name: &str) -> bool {
    let path = format!("repositories/{full_name}");
    for attempt in 0..FORK_POLL_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(FORK_POLL_DELAY).await;
        }
        if let Ok((status, _)) = http::bb_get_text_status(creds, &path).await {
            if (200..300).contains(&status) {
                return true;
            }
        }
    }
    false
}

/// A Bitbucket repo's raw README markdown, or `None` when absent. Resolves the
/// repo's `mainbranch.name`, then tries a candidate filename list via the `src`
/// endpoint; the first hit wins. Continues to the next candidate ONLY on a 404 (that
/// file doesn't exist); any other non-2xx (auth, rate-limit, 5xx) surfaces as an
/// error rather than silently reading "no README".
pub async fn repo_readme(owner: &str, name: &str) -> AppResult<Option<String>> {
    validate_owner(owner)?;
    validate_repo_name(name)?;
    let creds = http::load_credentials().await?;
    // Resolve the default branch from the repo object.
    let repo_path = format!(
        "repositories/{}/{}",
        encode_query_value(owner),
        encode_query_value(name),
    );
    #[derive(Deserialize)]
    struct RepoMain {
        #[serde(default)]
        mainbranch: Option<BbBranchRef>,
    }
    let repo: RepoMain =
        http::bb_get_json(&creds, &repo_path, "repository", BbOpKind::Read).await?;
    let branch = repo.mainbranch.map(|b| b.name).filter(|s| !s.is_empty());
    let Some(branch) = branch else {
        return Ok(None);
    };
    for candidate in README_CANDIDATES {
        let src_path = format!(
            "repositories/{}/{}/src/{}/{}",
            encode_query_value(owner),
            encode_query_value(name),
            encode_query_value(&branch),
            encode_query_value(candidate),
        );
        let (status, body) = http::bb_get_text_status(&creds, &src_path).await?;
        if (200..300).contains(&status) {
            return Ok(Some(cap_readme(&body)));
        }
        // Only a 404 means "this candidate doesn't exist" — try the next one. Any
        // other non-2xx is a real failure worth surfacing, not "No README."
        if status != 404 {
            return Err(AppError::Bitbucket(http::bb_error_detail(
                status,
                &body,
                BbOpKind::Read,
            )));
        }
    }
    Ok(None)
}

/// Star a Bitbucket repo — unsupported (Bitbucket Cloud has no stars). Inert: the
/// `repo_star` flag is false so the frontend never calls this; the dispatcher errors
/// as defense-in-depth.
pub async fn star_repo(_owner: &str, _name: &str, _star: bool) -> AppResult<()> {
    Err(AppError::InvalidArgument(
        "Bitbucket Cloud doesn't support starring repositories.".into(),
    ))
}

/// Whether a Bitbucket repo is starred — always `false` (Bitbucket Cloud has no
/// stars). Returned rather than erroring so a shared starred-state read is harmless.
pub async fn starred(_owner: &str, _name: &str) -> AppResult<bool> {
    Ok(false)
}

// ── Fork activity (Insights) ─────────────────────────────────────────────────

/// The `forks` page envelope. `size` is the repo's TOTAL fork count, which the
/// shared [`BbPage`] doesn't carry; items stay untyped so one malformed fork can't
/// sink the parse.
#[derive(Deserialize)]
struct BbForkPage {
    #[serde(default)]
    size: Option<u64>,
    #[serde(default = "Vec::new")]
    values: Vec<serde_json::Value>,
}

/// One fork row from a `repositories/{ws}/{slug}/forks` item. Tolerant: a missing/empty
/// `full_name` skips the entry. Bitbucket Cloud has no stars, so `stars` is always
/// `None` — the same posture as [`bb_search_repo_from_value`].
fn fork_entry_from_repo(item: &serde_json::Value) -> Option<ForgeForkEntry> {
    use serde_json::Value;
    let full_name = item.get("full_name").and_then(Value::as_str)?.to_string();
    if full_name.is_empty() {
        return None;
    }
    Some(ForgeForkEntry {
        full_name,
        web_url: item
            .get("links")
            .and_then(|l| l.get("html"))
            .and_then(|h| h.get("href"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        active_at: item
            .get("updated_on")
            .and_then(Value::as_str)
            .map(str::to_string),
        stars: None,
        is_private: item
            .get("is_private")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        default_branch: item
            .get("mainbranch")
            .and_then(|b| b.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// The repo's forks for the Insights card — one page at [`FORK_LIST_CAP`], server-sorted
/// most-recently-updated first, per the module's pagination policy. The envelope's `size`
/// is the total; Bitbucket omits it on some responses, and that absence rides through as
/// `None` rather than the page's own length (a capped page is not a total). The card's
/// top-level `default_branch` stays `None`: it exists to seed the per-fork compare, which
/// Bitbucket has no endpoint for, so resolving it would cost a repo read nothing consumes.
pub async fn fork_activity(repo_path: &str) -> AppResult<ForgeForkActivity> {
    let creds = http::load_credentials().await?;
    let base = repo_base(repo_path).await?;
    let path = format!("{base}/forks?pagelen={FORK_LIST_CAP}&sort=-updated_on");
    let page: BbForkPage = http::bb_get_json(&creds, &path, "forks", BbOpKind::Read).await?;
    let forks: Vec<ForgeForkEntry> = page
        .values
        .iter()
        .filter_map(fork_entry_from_repo)
        .collect();
    Ok(ForgeForkActivity {
        total_count: page.size,
        default_branch: None,
        forks,
    })
}

#[cfg(test)]
mod my_work_tests {
    use super::{
        my_work_column, my_work_item_from_value, my_work_list_path, my_work_query,
        my_work_review_state, BbPage, MyWorkReviewState,
    };
    use crate::error::AppError;
    use crate::forge::encode_query_value;
    use crate::forge::model::Provider;
    use serde_json::json;

    const VIEWER: &str = "{1a2b-3c4d}";

    #[test]
    fn list_path_expands_participants_and_keeps_the_open_pr_query() {
        let query = encode_query_value(&my_work_query(VIEWER));
        let path = my_work_list_path("acme", "tools", &query);
        assert_eq!(path, "repositories/acme/tools/pullrequests?q=state%3D%22OPEN%22%20AND%20%28author.uuid%3D%22%7B1a2b-3c4d%7D%22%20OR%20reviewers.uuid%3D%22%7B1a2b-3c4d%7D%22%29&sort=-updated_on&pagelen=50&fields=%2Bvalues.participants");
        assert!(!path.contains('+'));
    }

    fn participant(
        uuid: &str,
        role: &str,
        approved: bool,
        state: Option<&str>,
    ) -> serde_json::Value {
        json!({"type":"participant", "user":{"uuid":uuid}, "role":role,
               "approved":approved, "state":state, "participated_on":null})
    }

    #[test]
    fn own_pull_request_has_no_review_relation_even_with_a_verdict() {
        let raw = json!({"author":{"uuid":VIEWER}, "participants":[participant(VIEWER, "REVIEWER", true, Some("approved"))]});
        assert_eq!(my_work_review_state(&raw, VIEWER), MyWorkReviewState::None);
    }

    #[test]
    fn missing_or_unusable_participants_leave_the_review_unknown() {
        for raw in [
            json!({}),
            json!({"participants":null}),
            json!({"participants":{}}),
            json!({"participants":[]}),
            json!({"participants":[participant(VIEWER, "PARTICIPANT", true, Some("approved"))]}),
        ] {
            assert_eq!(
                my_work_review_state(&raw, VIEWER),
                MyWorkReviewState::Unknown,
                "{raw}"
            );
        }
    }

    #[test]
    fn only_the_viewers_reviewer_verdict_counts_and_a_reset_requests_review_again() {
        for (approved, state, expected) in [
            (true, None, MyWorkReviewState::Reviewed),
            (false, Some("approved"), MyWorkReviewState::Reviewed),
            (
                false,
                Some("changes_requested"),
                MyWorkReviewState::Reviewed,
            ),
            (false, None, MyWorkReviewState::Requested),
            (false, Some("future_state"), MyWorkReviewState::Unknown),
        ] {
            let raw = json!({"participants":[
                participant("{other}", "REVIEWER", true, Some("approved")),
                participant(VIEWER, "REVIEWER", approved, state)
            ]});
            assert_eq!(my_work_review_state(&raw, VIEWER), expected, "{raw}");
        }
        let mut reviewer = json!({"user":{"uuid":VIEWER},"role":"REVIEWER"});
        let state = |entry: &serde_json::Value| {
            my_work_review_state(&json!({"participants":[entry]}), VIEWER)
        };
        assert_eq!(state(&reviewer), MyWorkReviewState::Unknown);
        reviewer["state"] = json!(null);
        assert_eq!(state(&reviewer), MyWorkReviewState::Unknown);
        reviewer.as_object_mut().unwrap().remove("state");
        reviewer["approved"] = json!(false);
        assert_eq!(state(&reviewer), MyWorkReviewState::Unknown);
        reviewer["state"] = json!(null);
        reviewer["approved"] = json!("false");
        assert_eq!(state(&reviewer), MyWorkReviewState::Unknown);
    }

    /// One repo's page carrying `count` addressable PRs, and whether Bitbucket
    /// offered a `next` (this repo's own cap).
    fn repo_page(first_id: u64, count: u64, next: bool) -> BbPage<serde_json::Value> {
        BbPage {
            values: (0..count)
                .map(|i| {
                    let id = first_id + i;
                    json!({
                        "id": id,
                        "title": "t",
                        "updated_on": "2026-09-05T23:21:02+00:00",
                        "destination": {"repository": {"full_name": "acme/tools"}},
                        "links": {"html": {"href":
                            format!("https://bitbucket.org/acme/tools/pull-requests/{id}")}}
                    })
                })
                .collect(),
            next: next.then(|| format!("{}repositories/acme/tools?page=2", super::BB_API_BASE)),
            size: None,
        }
    }

    /// The concrete harm: one repo 404s while another answers EMPTY. Without the
    /// mark the page is `{items: [], truncated: false}` — which the screen renders
    /// as a confident "nothing involves you" about a repo it never managed to ask.
    #[test]
    fn a_failed_repo_cannot_leave_an_empty_page_claiming_to_be_complete() {
        let page = my_work_column(
            VIEWER,
            vec![
                Ok(repo_page(0, 0, false)),
                Err(AppError::Bitbucket("404 repository not found".into())),
            ],
        )
        .expect("one healthy repo still answers");
        assert!(page.items.is_empty());
        assert!(
            page.truncated,
            "an empty page beside a failed repo must not read as a complete inbox"
        );
    }

    /// Best-effort is unchanged — the healthy repos' items all survive — but the
    /// loss is now visible.
    #[test]
    fn a_failed_repo_keeps_the_others_and_marks_the_page_truncated() {
        let page = my_work_column(
            VIEWER,
            vec![
                Ok(repo_page(1, 2, false)),
                Err(AppError::Bitbucket("boom".into())),
                Ok(repo_page(10, 1, false)),
            ],
        )
        .expect("healthy repos still answer");
        assert_eq!(page.items.len(), 3, "one repo failing never sinks the rest");
        assert!(page.truncated);

        // Order-independent: the failure arriving first changes nothing.
        let page = my_work_column(
            VIEWER,
            vec![
                Err(AppError::Bitbucket("boom".into())),
                Ok(repo_page(1, 2, false)),
            ],
        )
        .expect("healthy repo still answers");
        assert_eq!(page.items.len(), 2);
        assert!(page.truncated);
    }

    /// The two arms that must NOT change: an all-healthy page stays complete, and
    /// a repo at its own `next` cap still reports truncation on its own.
    #[test]
    fn all_repos_healthy_leaves_the_page_untruncated() {
        let clean = my_work_column(
            VIEWER,
            vec![Ok(repo_page(1, 2, false)), Ok(repo_page(10, 1, false))],
        )
        .expect("healthy");
        assert_eq!(clean.items.len(), 3);
        assert!(!clean.truncated, "nothing was lost and nothing was capped");

        // A `next` on any repo is that repo's own cap — unchanged by this fold.
        let capped = my_work_column(VIEWER, vec![Ok(repo_page(1, 2, true))]).expect("healthy");
        assert!(capped.truncated);
    }

    /// Every repo failing still surfaces the error rather than an empty inbox —
    /// the best-effort contract's other half, deliberately untouched.
    #[test]
    fn every_repo_failing_is_still_an_error() {
        let all_failed = my_work_column(
            VIEWER,
            vec![
                Err(AppError::Bitbucket("first".into())),
                Err(AppError::Bitbucket("second".into())),
            ],
        );
        assert!(
            matches!(all_failed, Err(AppError::Bitbucket(ref m)) if m == "second"),
            "no repo answered → surface the failure, got {all_failed:?}",
        );
    }

    /// The one filter that still answers: the account-scoped
    /// `GET /2.0/pullrequests/{user}` is gone, so open-and-mine is a
    /// per-repo BBQL query over author OR reviewer.
    #[test]
    fn query_selects_open_prs_the_viewer_authored_or_reviews() {
        let q = my_work_query("{1a2b-3c4d}");
        assert_eq!(
            q,
            "state=\"OPEN\" AND (author.uuid=\"{1a2b-3c4d}\" OR reviewers.uuid=\"{1a2b-3c4d}\")"
        );
        // A uuid can't break out of the BBQL string literal — the same escape every
        // other embed here uses, before the whole query is percent-encoded.
        assert_eq!(
            my_work_query("a\"b\\c"),
            "state=\"OPEN\" AND (author.uuid=\"a\\\"b\\\\c\" OR reviewers.uuid=\"a\\\"b\\\\c\")"
        );
        // Query-significant bytes must not reach the wire raw.
        let enc = encode_query_value(&q);
        for raw in ['"', ' ', '{', '}', '(', ')', '&', '='] {
            assert!(!enc.contains(raw), "{raw:?} survived encoding: {enc}");
        }
        assert!(enc.contains("state%3D%22OPEN%22"));
    }

    /// A real `GET repositories/{ws}/{slug}/pullrequests` element, trimmed to the
    /// fields this surface reads.
    #[test]
    fn maps_a_pull_request_payload() {
        let mut raw = json!({
            "id": 17,
            "title": "fix(diff): raw preview toggle",
            "state": "OPEN",
            "updated_on": "2026-09-05T23:21:02.482913+00:00",
            "author": {"nickname": "octo-cat", "display_name": "Octo Cat",
                       "uuid": "{1a2b-3c4d}"},
            "source": {"branch": {"name": "fix/diff"},
                       "repository": {"full_name": "someone/fork"}},
            "destination": {"branch": {"name": "main"},
                            "repository": {"full_name": "acme/tools"}},
            "links": {"html": {"href": "https://bitbucket.org/acme/tools/pull-requests/17"}}
        });
        let item = my_work_item_from_value(&raw, VIEWER).expect("maps");
        assert_eq!(item.review_state, MyWorkReviewState::None);
        assert_eq!(item.provider, Provider::Bitbucket);
        assert_eq!(item.number, 17);
        assert!(item.is_pull_request, "Cloud has no native issues left");
        assert!(!item.is_draft);
        // The DESTINATION repo, not the fork the branch lives on.
        assert_eq!(item.repo_full_name, "acme/tools");
        assert_eq!(item.repo_owner, "acme");
        assert_eq!(item.repo_name, "tools");
        assert_eq!(item.host, "bitbucket.org");
        assert_eq!(
            item.url,
            "https://bitbucket.org/acme/tools/pull-requests/17"
        );
        // The `+00:00` offset folds to `Z` and the microseconds TRUNCATE to the
        // merge's fixed millisecond width (never round into the next second).
        assert_eq!(item.updated_at, "2026-09-05T23:21:02.482Z");
        assert_eq!(item.author_login.as_deref(), Some("octo-cat"));

        raw["draft"] = json!(true);
        assert!(
            my_work_item_from_value(&raw, VIEWER)
                .expect("maps draft")
                .is_draft
        );
    }

    #[test]
    fn skips_records_that_address_nothing() {
        let base = |patch: serde_json::Value| {
            let mut v = json!({
                "id": 1, "title": "t",
                "destination": {"repository": {"full_name": "ws/slug"}},
                "links": {"html": {"href": "https://bitbucket.org/ws/slug/pull-requests/1"}}
            });
            for (k, pv) in patch.as_object().unwrap() {
                v[k] = pv.clone();
            }
            v
        };
        assert!(my_work_item_from_value(&base(json!({})), VIEWER).is_some());
        for bad in [
            base(json!({"id": null})),
            base(json!({"title": ""})),
            base(json!({"links": {}})),
            // No destination repo — nothing to file the row under.
            base(json!({"destination": {}})),
            // A `workspace/slug` that won't split.
            base(json!({"destination": {"repository": {"full_name": "noslash"}}})),
            base(json!({"destination": {"repository": {"full_name": "/slug"}}})),
        ] {
            assert!(
                my_work_item_from_value(&bad, VIEWER).is_none(),
                "should have skipped {bad}"
            );
        }
        // A missing author is absence, not a fabricated login.
        assert_eq!(
            my_work_item_from_value(&base(json!({})), VIEWER)
                .unwrap()
                .author_login,
            None
        );
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{first_failing, flips, spliced, tokens, Kind, Node, Scan};

    /// The clone address is the Explore row's own `clone_url` (the `https` entry of
    /// `links.clone`); an object without one is an error, never an address built from
    /// the name.
    #[test]
    fn repo_clone_url_maps_the_repository_object_through_the_explore_mapper() {
        let repo = serde_json::json!({
            "full_name": "acme/app",
            "slug": "app",
            "links": {
                "html": { "href": "https://bitbucket.org/acme/app" },
                "clone": [
                    { "name": "ssh", "href": "git@bitbucket.org:acme/app.git" },
                    { "name": "https", "href": "https://someone@bitbucket.org/acme/app.git" },
                ],
            },
        });
        assert_eq!(
            clone_url_from_repo_value(&repo, "acme/app").unwrap(),
            "https://someone@bitbucket.org/acme/app.git",
        );
        assert_eq!(
            bb_search_repo_from_value(&repo).unwrap().clone_url,
            "https://someone@bitbucket.org/acme/app.git",
            "the Explore row carries the same value",
        );
        for clone_links in [
            serde_json::Value::Null,
            serde_json::json!([]),
            serde_json::json!([{ "name": "ssh", "href": "git@bitbucket.org:acme/app.git" }]),
            serde_json::json!([{ "name": "https", "href": "" }]),
        ] {
            let mut missing = repo.clone();
            missing["links"]["clone"] = clone_links;
            assert!(
                matches!(
                    clone_url_from_repo_value(&missing, "acme/app"),
                    Err(AppError::Bitbucket(_))
                ),
                "{missing}",
            );
        }
        for missing in [
            serde_json::json!({ "links": repo["links"] }),
            serde_json::json!({ "full_name": "acme/app", "links": { "clone": repo["links"]["clone"] } }),
            serde_json::json!([]),
        ] {
            assert!(
                matches!(
                    clone_url_from_repo_value(&missing, "acme/app"),
                    Err(AppError::Bitbucket(_))
                ),
                "{missing}",
            );
        }
    }

    /// The answered repository must be the one asked for (case-insensitively) and its
    /// clone address an https URL; anything else refuses under Bitbucket's kind.
    #[test]
    fn repo_clone_url_refuses_another_repository_or_a_non_https_address() {
        let repo = |full_name: &str, href: &str| {
            serde_json::json!({
                "full_name": full_name,
                "links": {
                    "html": { "href": format!("https://bitbucket.org/{full_name}") },
                    "clone": [{ "name": "https", "href": href }],
                },
            })
        };
        assert!(clone_url_from_repo_value(
            &repo("Acme/App", "https://bitbucket.org/Acme/App.git"),
            "acme/app",
        )
        .is_ok());
        for value in [
            repo("acme/app", "https://someone@other.example/acme/app.git"),
            repo("acme/app", "https://bitbucket.org/acme/other.git"),
            serde_json::json!({
                "full_name": "acme/app",
                "links": {
                    "html": {"href": "https://other.example/acme/app"},
                    "clone": [{"name": "https", "href": "https://bitbucket.org/acme/app.git"}],
                },
            }),
            repo("acme/other", "https://bitbucket.org/acme/other.git"),
            repo("acme/app", "file:///srv/acme/app"),
            repo("acme/app", "ssh://git@bitbucket.org/acme/app.git"),
            repo("acme/app", "../acme/app"),
        ] {
            assert!(
                matches!(
                    clone_url_from_repo_value(&value, "acme/app"),
                    Err(AppError::Bitbucket(_))
                ),
                "{value}",
            );
        }
    }

    /// A name that isn't `workspace/slug` in fork-by-name's grammar refuses before any
    /// credential read or request.
    #[tokio::test]
    async fn repo_clone_url_refuses_a_malformed_name_before_any_request() {
        for bad in [
            "",
            "acme",
            "acme/",
            "/app",
            "acme/app/x",
            "-acme/app",
            "acme/-app",
            "acme/..",
            "acme/a?b",
        ] {
            let refused = repo_clone_url(bad).await;
            assert!(
                matches!(refused, Err(AppError::InvalidArgument(_))),
                "{bad:?}: {refused:?}",
            );
        }
    }

    #[test]
    fn an_unanswered_sign_in_probe_rejects_instead_of_reading_signed_out() {
        let answered = |status: u16, body: &str| Ok((status, body.to_string()));
        let transport = || {
            Err(AppError::Bitbucket(
                "Bitbucket request failed: error sending request: connection failed".into(),
            ))
        };
        for (label, probe) in [
            ("transport", transport()),
            ("503", answered(503, "upstream unavailable")),
            ("500", answered(500, "")),
        ] {
            let outcome = bitbucket_auth_outcome(probe);
            assert!(
                matches!(&outcome, Err(AppError::Bitbucket(m))
                    if m.starts_with("Couldn't reach Bitbucket to check the sign-in.\n")),
                "{label}: {outcome:?}"
            );
        }
        let Err(AppError::Bitbucket(message)) = bitbucket_auth_outcome(transport()) else {
            unreachable!("asserted above");
        };
        assert!(message.ends_with("connection failed"), "{message}");
        // An answered 2xx whose body isn't a user proves nothing about the token.
        for body in ["not json", "", r#""a string""#, r#"{"username":42}"#] {
            let outcome = bitbucket_auth_outcome(answered(200, body));
            assert!(
                matches!(&outcome, Err(AppError::Bitbucket(m))
                    if m.starts_with("Couldn't read the user from Bitbucket.\n")),
                "{body:?}: {outcome:?}"
            );
        }
        for (label, probe, expected) in [
            (
                "200",
                answered(200, r#"{"username":"me","display_name":"Me"}"#),
                (true, Some("me".to_string())),
            ),
            (
                "200 display name only",
                answered(200, r#"{"display_name":"Me"}"#),
                (true, Some("Me".to_string())),
            ),
            // A parsed user without a name authenticates; `None` hands the login to
            // account_status's stored-username fallback.
            (
                "200 parsed user without a name",
                answered(200, r#"{"uuid":"{u}","username":null}"#),
                (true, None),
            ),
            ("401", answered(401, "expired"), (false, None)),
            ("403", answered(403, "privilege scopes"), (true, None)),
            ("429", answered(429, "rate limited"), (false, None)),
        ] {
            assert_eq!(
                bitbucket_auth_outcome(probe).ok(),
                Some(expected),
                "{label}"
            );
        }
    }

    #[test]
    fn read_error_summaries_use_natural_nouns_and_keep_raw_detail() {
        for (label, phrase) in [
            ("branch restriction", "the branch restriction"),
            ("comment", "the comment"),
            ("commit comment", "the commit comment"),
            ("default reviewer", "the default reviewer"),
            ("fork", "the fork"),
            ("pipeline", "the pipeline"),
            ("pipeline schedule", "the pipeline schedule"),
            ("pipeline variable", "the pipeline variable"),
            ("pull request", "the pull request"),
            ("pull request activity", "the pull request activity"),
            ("repository", "the repository"),
            ("task", "the task"),
            ("user", "the user"),
            ("webhook", "the webhook"),
            ("diffstat", "the file changes"),
            ("pipelines config", "the pipeline settings"),
            ("pull requests", "pull requests"),
            ("labels", "labels"),
            ("pipelines", "pipelines"),
        ] {
            let detail = format!("could not parse Bitbucket {label}: boom");
            assert_eq!(
                http::bb_unreadable(label, detail.clone()).to_string(),
                format!("Couldn't read {phrase} from Bitbucket.\n{detail}"),
            );
        }
    }

    /// The web URL resolves purely from `origin` for both https and scp-style ssh
    /// (real repo, temp_dir, git on PATH) — Bitbucket has no subgroup or
    /// self-managed host concept here, so `bitbucket.org` stays fixed.
    ///
    /// A FRESH temp repo per remote form — `git_remote_url`'s TTL cache is keyed by
    /// `(repo_path, name)`, and this test's raw `git remote add` bypasses the
    /// app-side commands that invalidate it, so reusing one path across iterations
    /// would serve the first remote's cached URL to every later assertion.
    #[tokio::test]
    async fn repo_url_resolves_from_origin() {
        async fn run(repo: &str, args: &[&str]) {
            let _ = crate::git::runner::run_git(
                Some(repo),
                args,
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await;
        }

        for (tag, remote) in [
            ("https", "https://bitbucket.org/thebguy1/dispatch-demo.git"),
            ("scp", "git@bitbucket.org:thebguy1/dispatch-demo.git"),
        ] {
            let dir = tempfile::Builder::new()
                .prefix(&format!("gd-bb-repo-url-{tag}-"))
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            let repo_s = repo.to_string_lossy().into_owned();
            run(&repo_s, &["init", "-q"]).await;
            run(&repo_s, &["remote", "add", "origin", remote]).await;
            assert_eq!(
                repo_url(&repo_s).await.unwrap(),
                "https://bitbucket.org/thebguy1/dispatch-demo"
            );
        }
    }

    /// A `.` or `..` origin part is refused before any request is built; a `.` inside a
    /// name stays legal. A fresh temp repo per row (`git_remote_url`'s TTL cache).
    #[tokio::test]
    async fn workspace_slug_refuses_a_dot_segment() {
        async fn run(repo: &str, args: &[&str]) {
            let _ = crate::git::runner::run_git(
                Some(repo),
                args,
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await;
        }

        let rows: [(&str, Option<(&str, &str)>); 6] = [
            ("https://bitbucket.org/ws/..", None),
            ("https://bitbucket.org/../repo.git", None),
            ("git@bitbucket.org:ws/..git", None),
            ("https://bitbucket.org/./repo", None),
            (
                "https://bitbucket.org/ws/my.repo.git",
                Some(("ws", "my.repo")),
            ),
            ("https://bitbucket.org/ws/....git", Some(("ws", "..."))),
        ];
        let mut wrong = Vec::new();
        for (i, (remote, want)) in rows.into_iter().enumerate() {
            let dir = tempfile::Builder::new()
                .prefix(&format!("gd-bb-dot-seg-{i}-"))
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            let repo_s = repo.to_string_lossy().into_owned();
            run(&repo_s, &["init", "-q"]).await;
            run(&repo_s, &["remote", "add", "origin", remote]).await;
            let got = workspace_slug(&repo_s).await;
            let ok = match (&got, want) {
                (Err(AppError::Bitbucket(_)), None) => true,
                (Ok((w, s)), Some((ww, ws))) => w == ww && s == ws,
                _ => false,
            };
            if !ok {
                wrong.push(format!("{remote}: {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Bitbucket Cloud's PR payload has no mergeability field and its only
    /// pre-check needs a write scope, so the honest answer is "unavailable" —
    /// mirroring how `merge_commit_allowed` stays `None` here.
    #[test]
    fn bitbucket_mergeability_is_unavailable() {
        let m = PrMergeability::unavailable();
        assert_eq!(m.state, "unavailable");
        assert_eq!(m.detail, None);
    }

    /// The head owner is the source workspace for every PR; an absent or malformed
    /// source name stays unknown.
    #[test]
    fn bb_head_repo_owner_is_the_source_workspace() {
        let owner = |source: &str| {
            let pr: BbPr =
                serde_json::from_str(&format!(r#"{{"id":7,"state":"OPEN"{source}}}"#)).unwrap();
            head_repo_owner(&pr.source)
        };
        let named = |name: &str| {
            owner(&format!(
                r#","source":{{"repository":{{"full_name":"{name}"}}}}"#
            ))
        };
        assert_eq!(named("someone/fork"), Some("someone".to_string()));
        assert_eq!(named("acme/tools"), Some("acme".to_string()));
        assert_eq!(named(""), None);
        assert_eq!(named("noslash"), None);
        assert_eq!(named(" /x"), None);
        assert_eq!(named("ws/"), None);
        assert_eq!(owner(r#","source":{"repository":null}"#), None);
        assert_eq!(owner(r#","source":{"branch":{"name":"feat"}}"#), None);
        assert_eq!(owner(""), None);
    }

    /// A non-boolean `close_source_branch` reads as unknown and never fails the parse.
    #[test]
    fn pr_close_source_branch_reads_only_booleans() {
        let read = |field: &str| {
            let pr: BbPr = serde_json::from_str(&format!(
                r#"{{"id":7,"state":"OPEN",
                    "source":{{"branch":{{"name":"feat"}}}},
                    "destination":{{"branch":{{"name":"main"}}}}{field}}}"#
            ))
            .unwrap_or_else(|e| panic!("{field}: {e}"));
            delete_flag(pr.close_source_branch.as_ref())
        };
        assert_eq!(read(r#","close_source_branch":true"#), Some(true));
        assert_eq!(read(r#","close_source_branch":false"#), Some(false));
        assert_eq!(read(r#","close_source_branch":null"#), None);
        assert_eq!(read(""), None);
        for odd in [r#""yes""#, "1", "{}"] {
            assert_eq!(read(&format!(r#","close_source_branch":{odd}"#)), None);
        }
    }

    /// A fork PR's source repo differs from its destination; an unfielded payload
    /// (either name absent) must read as same-repo, never as a fork.
    #[test]
    fn cross_repository_compares_endpoint_repo_names() {
        let fork: BbPr = serde_json::from_str(
            r#"{"id":7,"state":"OPEN",
                "source":{"branch":{"name":"feat"},"repository":{"full_name":"me/app"}},
                "destination":{"branch":{"name":"main"},"repository":{"full_name":"acme/app"}}}"#,
        )
        .unwrap();
        assert_eq!(endpoint_repo(&fork.source), "me/app");
        assert_ne!(
            endpoint_repo(&fork.source),
            endpoint_repo(&fork.destination)
        );

        let same: BbPr = serde_json::from_str(
            r#"{"id":7,"state":"OPEN",
                "source":{"branch":{"name":"feat"},"repository":{"full_name":"acme/app"}},
                "destination":{"branch":{"name":"main"},"repository":{"full_name":"acme/app"}}}"#,
        )
        .unwrap();
        assert_eq!(
            endpoint_repo(&same.source),
            endpoint_repo(&same.destination)
        );

        let absent: BbPr = serde_json::from_str(
            r#"{"id":7,"state":"OPEN","source":{"branch":{"name":"feat"}},
                "destination":{"branch":{"name":"main"},"repository":{"full_name":null}}}"#,
        )
        .unwrap();
        assert_eq!(endpoint_repo(&absent.source), "");
        assert_eq!(endpoint_repo(&absent.destination), "");

        // One-sided absence is what the emptiness guards exist for: a bare `src != dst`
        // would read the missing destination as a different repo and invent a fork.
        let one_sided: BbPr = serde_json::from_str(
            r#"{"id":7,"state":"OPEN",
                "source":{"branch":{"name":"feat"},"repository":{"full_name":"me/app"}},
                "destination":{"branch":{"name":"main"}}}"#,
        )
        .unwrap();
        assert_eq!(endpoint_repo(&one_sided.source), "me/app");
        assert_eq!(endpoint_repo(&one_sided.destination), "");

        // Both arms share `cross_repo`, so covering it covers the detail arm too.
        assert!(cross_repo(&fork.source, &fork.destination));
        assert!(!cross_repo(&same.source, &same.destination));
        assert!(!cross_repo(&absent.source, &absent.destination));
        assert!(!cross_repo(&one_sided.source, &one_sided.destination));

        // The list arm reads the same names off the same (unfielded) list payload.
        assert!(from_bb_pr(fork).cross_repository);
        assert!(!from_bb_pr(same).cross_repository);
        assert!(!from_bb_pr(absent).cross_repository);
        assert!(!from_bb_pr(one_sided).cross_repository);
    }

    #[test]
    fn bbql_escape_escapes_quote_and_backslash() {
        // A plain query is unchanged.
        assert_eq!(bbql_escape("hello world"), "hello world");
        // A double-quote is backslash-escaped so it can't close the BBQL literal.
        assert_eq!(bbql_escape("say \"hi\""), "say \\\"hi\\\"");
        // A backslash is doubled.
        assert_eq!(bbql_escape("a\\b"), "a\\\\b");
        // Both together: a backslash then a quote.
        assert_eq!(bbql_escape("x\\\"y"), "x\\\\\\\"y");
    }

    #[test]
    fn bb_search_repo_parses_and_skips_malformed() {
        let item = serde_json::json!({
            "full_name": "myws/repo",
            "slug": "repo",
            "name": "repo",
            "workspace": { "slug": "myws" },
            "is_private": true,
            "parent": { "full_name": "other/repo" },
            "description": "desc",
            "updated_on": "2026-01-01T00:00:00Z",
            "language": "python",
            "mainbranch": { "name": "main" },
            "links": {
                "clone": [
                    { "name": "https", "href": "https://bitbucket.org/myws/repo.git" },
                    { "name": "ssh", "href": "git@bitbucket.org:myws/repo.git" }
                ],
                "html": { "href": "https://bitbucket.org/myws/repo" }
            }
        });
        let r = bb_search_repo_from_value(&item).expect("parses");
        assert_eq!(r.full_name, "myws/repo");
        assert_eq!(r.owner, "myws");
        assert!(r.private);
        assert!(r.fork);
        assert!(r.stars.is_none());
        assert_eq!(r.language.as_deref(), Some("python"));
        assert_eq!(r.clone_url, "https://bitbucket.org/myws/repo.git");
        assert_eq!(r.ssh_url, "git@bitbucket.org:myws/repo.git");
        assert_eq!(
            r.web_url.as_deref(),
            Some("https://bitbucket.org/myws/repo")
        );
        assert_eq!(r.default_branch.as_deref(), Some("main"));
        // An empty language string is normalized to None.
        let no_lang = serde_json::json!({ "full_name": "w/r", "language": "" });
        assert!(bb_search_repo_from_value(&no_lang)
            .unwrap()
            .language
            .is_none());
        // Missing full_name → skipped.
        assert!(bb_search_repo_from_value(&serde_json::json!({ "name": "x" })).is_none());
    }

    #[test]
    fn bb_search_repo_name_is_slug_not_display_name() {
        // Bitbucket's `name` is a DISPLAY name that can diverge from the URL slug.
        // `ForgeSearchRepo.name` must be the slug so `owner + "/" + name == full_name`
        // and by-owner/name commands address the right repo.
        let item = serde_json::json!({
            "full_name": "ws/pretty-name",
            "slug": "pretty-name",
            "name": "Pretty Name"
        });
        let r = bb_search_repo_from_value(&item).expect("parses");
        assert_eq!(
            r.name, "pretty-name",
            "name must be the slug, not the display name"
        );
        assert_eq!(r.owner, "ws");
        assert_eq!(r.full_name, "ws/pretty-name");
        // The load-bearing identity every by-owner/name command relies on.
        assert_eq!(format!("{}/{}", r.owner, r.name), r.full_name);

        // Fallback: when `slug` is absent, the slug is the last segment of
        // full_name (never the display `name`), and owner still holds.
        let no_slug = serde_json::json!({
            "full_name": "ws/pretty-name",
            "name": "Pretty Name"
        });
        let r2 = bb_search_repo_from_value(&no_slug).expect("parses");
        assert_eq!(r2.name, "pretty-name");
        assert_eq!(r2.owner, "ws");
        assert_eq!(format!("{}/{}", r2.owner, r2.name), r2.full_name);
    }

    #[test]
    fn credential_entries_suppress_interactive_and_rewrite_userinfo_urls() {
        // user@ remote → interactive suppression + the transient insteadOf rewrite.
        assert_eq!(
            bitbucket_credential_entries("https://alice@bitbucket.org/ws/repo.git"),
            vec![
                "credential.interactive=false".to_string(),
                "url.https://bitbucket.org/ws/repo.git.insteadOf=https://alice@bitbucket.org/ws/repo.git"
                    .to_string(),
            ]
        );
        // Bare-host remote → suppression only, no rewrite entry.
        assert_eq!(
            bitbucket_credential_entries("https://bitbucket.org/ws/repo.git"),
            vec!["credential.interactive=false".to_string()]
        );
    }

    #[test]
    fn strip_https_userinfo_removes_embedded_username() {
        // Bitbucket's API clone link embeds the account username.
        assert_eq!(
            strip_https_userinfo("https://alice-admin@bitbucket.org/ws/repo.git"),
            "https://bitbucket.org/ws/repo.git"
        );
        // No userinfo → unchanged.
        assert_eq!(
            strip_https_userinfo("https://bitbucket.org/ws/repo.git"),
            "https://bitbucket.org/ws/repo.git"
        );
        // Authority only, no path → unchanged host.
        assert_eq!(
            strip_https_userinfo("https://bob@bitbucket.org"),
            "https://bitbucket.org"
        );
        // Non-https (scp-style SSH) → untouched.
        assert_eq!(
            strip_https_userinfo("git@bitbucket.org:ws/repo.git"),
            "git@bitbucket.org:ws/repo.git"
        );
        // Mixed-case scheme strips too — `forge::is_https_remote` admits it, so skipping
        // the rewrite here would seed a non-interactive op with no credential match.
        assert_eq!(
            strip_https_userinfo("HTTPS://alice@bitbucket.org/ws/repo.git"),
            "https://bitbucket.org/ws/repo.git"
        );
        // http:// is still not https.
        assert_eq!(
            strip_https_userinfo("http://alice@bitbucket.org/ws/repo.git"),
            "http://alice@bitbucket.org/ws/repo.git"
        );
        // Leading whitespace: `is_https_remote` trims before matching, so this must too —
        // otherwise the gate admits a remote whose rewrite silently no-ops.
        assert_eq!(
            strip_https_userinfo("  https://alice@bitbucket.org/ws/repo.git"),
            "https://bitbucket.org/ws/repo.git"
        );
    }

    #[test]
    fn mixed_case_https_still_gets_its_insteadof_rewrite() {
        // The regression the case-insensitive gate would otherwise open: interactive
        // suppressed with no rewrite = a hard auth failure instead of a prompt.
        let entries = bitbucket_credential_entries("HTTPS://alice@bitbucket.org/ws/repo.git");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], "credential.interactive=false");
        assert_eq!(
            entries[1],
            "url.https://bitbucket.org/ws/repo.git.insteadOf=HTTPS://alice@bitbucket.org/ws/repo.git"
        );
    }

    fn pr(json: &str) -> PrInfo {
        from_bb_pr(serde_json::from_str(json).expect("PR should parse"))
    }

    fn activity(json: &str) -> Option<ForgeTimelineEventOut> {
        map_activity_entry(serde_json::from_str(json).expect("activity should parse"))
    }

    #[test]
    fn activity_approval_maps_to_approved() {
        // Shape from the live `approval` activity entry.
        let ev = activity(
            r#"{"approval":{"date":"2026-07-03T21:12:55.697902-04:00",
                "user":{"display_name":"Casey Approver","uuid":"{0f39}",
                        "links":{"avatar":{"href":"https://bb/casey.png"}}}}}"#,
        )
        .expect("approval is a timeline event");
        match ev {
            ForgeTimelineEventOut::Approved { actor, date } => {
                assert_eq!(actor.id, "{0f39}");
                assert_eq!(actor.label, "Casey Approver");
                assert_eq!(actor.avatar_url, "https://bb/casey.png");
                assert_eq!(date, "2026-07-03T21:12:55.697902-04:00");
            }
            _ => panic!("expected Approved"),
        }
    }

    #[test]
    fn activity_changes_requested_maps_to_changes_requested() {
        let ev = activity(
            r#"{"changes_requested":{"date":"2026-07-03T21:00:00-04:00",
                "user":{"display_name":"Ada"}}}"#,
        )
        .expect("changes_requested is a timeline event");
        // No `links.avatar` → empty URL, never guessed; no `uuid` → id falls back
        // to the display name rather than shipping empty.
        assert!(matches!(
            ev,
            ForgeTimelineEventOut::ChangesRequested { actor, .. }
                if actor.id == "Ada" && actor.label == "Ada" && actor.avatar_url.is_empty()
        ));
    }

    #[test]
    fn activity_merge_update_maps_to_merged() {
        // A merge update: state MERGED + a changes.status transition (live shape).
        let ev = activity(
            r#"{"update":{"state":"MERGED","date":"2023-03-13T09:06:16-04:00",
                "author":{"display_name":"Ada"},
                "changes":{"status":{"old":"open","new":"fulfilled"}}}}"#,
        )
        .expect("a status-changing MERGED update is an event");
        assert!(matches!(ev, ForgeTimelineEventOut::Merged { .. }));
    }

    #[test]
    fn activity_declined_update_maps_to_closed() {
        let ev = activity(
            r#"{"update":{"state":"DECLINED","date":"2023-03-13T09:06:16-04:00",
                "author":{"display_name":"Ada"},
                "changes":{"status":{"old":"open","new":"rejected"}}}}"#,
        )
        .expect("a status-changing DECLINED update is an event");
        // Bitbucket reports no close reason.
        assert!(matches!(
            ev,
            ForgeTimelineEventOut::Closed { state_reason, .. } if state_reason.is_empty()
        ));
    }

    #[test]
    fn activity_non_state_update_and_comment_are_skipped() {
        // An OPEN update editing the draft flag (no status transition) → not an event.
        assert!(activity(
            r#"{"update":{"state":"OPEN","date":"2026-07-03T21:19:37-04:00",
                "author":{"display_name":"Ada"},"changes":{"draft":{"old":true,"new":false}}}}"#
        )
        .is_none());
        // A state MERGED but WITHOUT a changes.status is not a merge event.
        assert!(activity(
            r#"{"update":{"state":"MERGED","date":"x","author":{"display_name":"Ada"}}}"#
        )
        .is_none());
        // A comment activity carries neither update/approval/changes_requested.
        assert!(activity(r#"{"comment":{"id":1}}"#).is_none());
    }

    #[test]
    fn activity_sort_orders_by_instant_across_mixed_offsets() {
        // Bitbucket stamps in the actor's local offset, so string order and instant
        // order disagree: "…T21:00:00-04:00" is 01:00Z the NEXT day, later than
        // "…T23:00:00Z", yet it sorts first lexicographically.
        let local_evening = "2026-07-03T21:00:00-04:00";
        let utc_late = "2026-07-03T23:00:00Z";
        assert!(local_evening < utc_late, "the string order is the trap");

        let ev = |date: &str| ForgeTimelineEventOut::Approved {
            actor: bb_actor(None),
            date: date.to_string(),
        };
        let mut events = [ev(local_evening), ev(utc_late), ev("")];
        events.sort_by_cached_key(bb_timeline_instant);
        let dates: Vec<&str> = events.iter().map(bb_timeline_date).collect();
        // Undated first, then the true chronological order — the reverse of the
        // strings for the dated pair.
        assert_eq!(dates, vec!["", utc_late, local_evening]);
    }

    #[test]
    fn view_head_sha_reads_the_core_pr_or_stays_unavailable() {
        for (body, expected) in [
            (
                r#"{"source":{"commit":{"hash":"abc123def456"}}}"#,
                "abc123def456",
            ),
            (r#"{"source":{"commit":null}}"#, ""),
            ("{}", ""),
        ] {
            let pr: BbPr = serde_json::from_str(body).unwrap();
            assert_eq!(view_head_sha(&pr), expected, "{body}");
        }
    }

    #[test]
    fn pr_list_item_maps_to_pr_info_with_draft_and_branches() {
        let p = pr(r#"{
                "id": 42,
                "title": "Add feature",
                "state": "OPEN",
                "draft": true,
                "author": {"display_name": "Ada Lovelace", "nickname": "ada"},
                "source": {"branch": {"name": "feature/x"}, "commit": {"hash": "abc123def"}},
                "destination": {"branch": {"name": "main"}},
                "links": {"html": {"href": "https://bitbucket.org/ws/repo/pull-requests/42"}},
                "created_on": "2026-07-02T08:30:00.000000+00:00"
            }"#);
        assert_eq!(p.number, 42);
        assert_eq!(p.state, "OPEN");
        assert!(p.is_draft);
        assert_eq!(p.head_ref_name, "feature/x");
        assert_eq!(p.base_ref_name, "main");
        assert_eq!(p.author.unwrap().login, "Ada Lovelace");
        assert_eq!(p.url, "https://bitbucket.org/ws/repo/pull-requests/42");
        assert!(p.labels.is_empty());
        // Opened-time maps through (CI status is a separate follow-up fetch).
        assert_eq!(p.created_at, "2026-07-02T08:30:00.000000+00:00");
        // Head SHA maps from source.commit.hash, feeding the Bitbucket CI probe.
        assert_eq!(p.head_sha, "abc123def");
    }

    #[test]
    fn reduce_bb_ci_reduces_the_status_set() {
        // Empty → none.
        assert_eq!(reduce_bb_ci(&[]), "none");
        // All successful → passing.
        assert_eq!(
            reduce_bb_ci(&["SUCCESSFUL".into(), "SUCCESSFUL".into()]),
            "passing"
        );
        // Any FAILED dominates, a stopped sibling included.
        assert_eq!(
            reduce_bb_ci(&["SUCCESSFUL".into(), "FAILED".into()]),
            "failing"
        );
        assert_eq!(
            reduce_bb_ci(&["STOPPED".into(), "FAILED".into()]),
            "failing"
        );
        // Stopped without a failure → neutral: finished, no verdict.
        assert_eq!(reduce_bb_ci(&["STOPPED".into()]), "neutral");
        assert_eq!(
            reduce_bb_ci(&["SUCCESSFUL".into(), "STOPPED".into()]),
            "neutral"
        );
        // Still running outranks a stopped sibling — the verdict is still forming.
        assert_eq!(
            reduce_bb_ci(&["STOPPED".into(), "INPROGRESS".into()]),
            "pending"
        );
        // In-progress (no failure) → pending, not passing.
        assert_eq!(
            reduce_bb_ci(&["SUCCESSFUL".into(), "INPROGRESS".into()]),
            "pending"
        );
        // Unknown state (no failure) → pending (conservative), case-insensitive.
        assert_eq!(reduce_bb_ci(&["successful".into()]), "passing");
        assert_eq!(reduce_bb_ci(&["WEIRD".into()]), "pending");
    }

    #[test]
    fn pr_state_maps_all_four_bitbucket_states() {
        assert_eq!(map_bb_pr_state("OPEN"), "OPEN");
        assert_eq!(map_bb_pr_state("MERGED"), "MERGED");
        assert_eq!(map_bb_pr_state("DECLINED"), "CLOSED");
        assert_eq!(map_bb_pr_state("SUPERSEDED"), "CLOSED");
        // Unknown → uppercased passthrough.
        assert_eq!(map_bb_pr_state("weird"), "WEIRD");
    }

    #[test]
    fn pr_tolerates_null_merge_commit_author_and_description() {
        // A minimal declined PR with a null author and no description.
        let p = pr(r#"{
                "id": 7,
                "title": "Old",
                "state": "DECLINED",
                "author": null,
                "description": null,
                "merge_commit": null,
                "source": {"branch": {"name": "old"}},
                "destination": {"branch": {"name": "main"}}
            }"#);
        assert_eq!(p.state, "CLOSED");
        assert!(!p.is_draft);
        assert!(p.author.is_none());
        assert_eq!(p.url, "");
    }

    #[test]
    fn pipelines_config_404_maps_to_disabled() {
        // A repo that never enabled Pipelines 404s regardless of the message wording.
        let cfg =
            parse_pipelines_config(404, r#"{"type":"error","error":{"message":"Not found"}}"#)
                .expect("404 should map to disabled, not error");
        assert!(!cfg.enabled);
    }

    #[test]
    fn pipelines_config_200_parses_enabled() {
        let cfg =
            parse_pipelines_config(200, r#"{"enabled":true}"#).expect("200 body should parse");
        assert!(cfg.enabled);
        let cfg =
            parse_pipelines_config(200, r#"{"enabled":false}"#).expect("200 body should parse");
        assert!(!cfg.enabled);
    }

    #[test]
    fn unreadable_pipeline_config_and_empty_work_keep_the_detail() {
        let body = "not json";
        let detail = serde_json::from_str::<BbPipelinesConfigRaw>(body)
            .err()
            .unwrap();
        assert_eq!(
            parse_pipelines_config(200, body).err().unwrap().to_string(),
            format!("Couldn't read the pipeline settings from Bitbucket.\ncould not parse Bitbucket pipelines config: {detail}"),
        );
        assert_eq!(
            my_work_column("{viewer}", vec![]).err().unwrap().to_string(),
            "Couldn't read your pull requests from Bitbucket.\ncould not read your Bitbucket pull requests",
        );
    }

    #[test]
    fn pipelines_config_other_status_errors() {
        // A 401 must surface as an error, not a silently-disabled config.
        assert!(parse_pipelines_config(401, r#"{"type":"error"}"#).is_err());
    }

    #[test]
    fn diffstat_maps_to_pr_file_out_including_renames() {
        let page: BbPage<BbDiffstat> = serde_json::from_str(
            r#"{"values":[
                {"status":"modified","lines_added":3,"lines_removed":1,
                 "old":{"path":"src/a.rs"},"new":{"path":"src/a.rs"}},
                {"status":"removed","lines_added":0,"lines_removed":9,
                 "old":{"path":"src/gone.rs"},"new":null},
                {"status":"added","lines_added":5,"lines_removed":0,
                 "old":null,"new":{"path":"src/new.rs"}},
                {"status":"renamed","lines_added":0,"lines_removed":0,
                 "old":{"path":"src/old.rs"},"new":{"path":"src/renamed.rs"}}
            ]}"#,
        )
        .unwrap();
        let files: Vec<PrFileOut> = page
            .values
            .into_iter()
            .map(|d| {
                let path = d
                    .new
                    .map(|p| p.path)
                    .filter(|p| !p.is_empty())
                    .or_else(|| d.old.map(|p| p.path))
                    .unwrap_or_default();
                PrFileOut {
                    path,
                    additions: d.lines_added,
                    deletions: d.lines_removed,
                }
            })
            .collect();
        assert_eq!(files[0].path, "src/a.rs");
        // Removed file: new is null → falls back to old path.
        assert_eq!(files[1].path, "src/gone.rs");
        assert_eq!(files[1].deletions, 9);
        // Added file: old is null → new path.
        assert_eq!(files[2].path, "src/new.rs");
        // Renamed: prefers the new path.
        assert_eq!(files[3].path, "src/renamed.rs");
    }

    #[test]
    fn conversation_comments_drop_deleted_pending_and_inline() {
        // The flat conversation list keeps only non-deleted, non-pending comments
        // that don't belong to an inline thread. Inline roots AND their replies
        // (which carry `parent` but not `inline`) both surface as review threads;
        // a reply to a plain non-inline comment stays in the flat list.
        let page: BbPage<BbComment> = serde_json::from_str(
            r#"{"values":[
                {"id":1,"content":{"raw":"general note"},"user":{"display_name":"Bob"},
                 "created_on":"2026-01-01"},
                {"id":2,"content":{"raw":"needs fix"},"user":{"display_name":"Sue"},
                 "created_on":"2026-01-02","inline":{"path":"src/x.rs","to":12}},
                {"id":3,"content":{"raw":"gone"},"deleted":true,"created_on":"2026-01-03"},
                {"id":4,"content":{"raw":"draft"},"pending":true,"created_on":"2026-01-04"},
                {"id":5,"content":{"raw":"inline reply"},"user":{"display_name":"Amy"},
                 "created_on":"2026-01-05","parent":{"id":2}},
                {"id":6,"content":{"raw":"reply to general"},"user":{"display_name":"Cid"},
                 "created_on":"2026-01-06","parent":{"id":1}}
            ]}"#,
        )
        .unwrap();
        let inline_ids = inline_thread_comment_ids(&page.values);
        // The inline root (2) and its reply (5) are both flagged; nothing else is.
        assert!(inline_ids.contains(&2));
        assert!(inline_ids.contains(&5));
        assert!(!inline_ids.contains(&1));
        assert!(!inline_ids.contains(&6));
        let threads = conversation_comments(page.values, "");
        // Survivors: the general comment and its (non-inline) reply. The inline
        // root + its reply, plus deleted/pending, are excluded.
        assert_eq!(threads.len(), 2);
        assert_eq!(threads[0].body, "general note");
        assert_eq!(threads[0].author, "Bob");
        assert_eq!(threads[1].body, "reply to general");
        assert_eq!(threads[1].author, "Cid");
    }

    /// One comments page holding `ids`, linking to `next` when given.
    fn comments_page(ids: &[u64], next: Option<&str>) -> BbPage<BbComment> {
        let values: Vec<serde_json::Value> = ids
            .iter()
            .map(|id| serde_json::json!({"id": id, "content": {"raw": format!("c{id}")}}))
            .collect();
        serde_json::from_value(serde_json::json!({"values": values, "next": next})).unwrap()
    }

    /// Drives the comments walk with canned pages (`None` = that page fails) and
    /// folds it exactly as `view_pr` does.
    async fn fold_comment_pages(
        pages: Vec<Option<BbPage<BbComment>>>,
    ) -> (Vec<PrThreadOut>, bool, bool, usize) {
        let mut pages = pages.into_iter();
        let mut requested = 0;
        let read = bb_walk_pages(format!("{BB_API_BASE}c?pagelen=100"), |_url| {
            requested += 1;
            let page = pages.next().flatten();
            async move { page.ok_or_else(|| AppError::Bitbucket("HTTP 502".into())) }
        })
        .await;
        let (comments, unknown, truncated) = comments_or_unknown(
            read.map(|(values, more_pages)| (conversation_comments(values, ""), more_pages)),
        );
        (comments, unknown, truncated, requested)
    }

    #[tokio::test]
    async fn comments_fold_preserves_failed_and_empty_reads() {
        // A later page failing aborts the walk: page one's comments are NOT shown as
        // the whole conversation, the list is unknown.
        let next = format!("{BB_API_BASE}c?pagelen=100&page=2");
        let (comments, unknown, truncated, requested) =
            fold_comment_pages(vec![Some(comments_page(&[1, 2], Some(&next))), None]).await;
        assert_eq!(requested, 2);
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (true, false));

        // A failed first page is the same unknown list.
        let (comments, unknown, truncated, _) = fold_comment_pages(vec![None]).await;
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (true, false));

        // A read that succeeds empty is a known empty conversation.
        let (comments, unknown, truncated, requested) =
            fold_comment_pages(vec![Some(comments_page(&[], None))]).await;
        assert_eq!(requested, 1);
        assert!(comments.is_empty());
        assert_eq!((unknown, truncated), (false, false));

        // Every page landing folds them all, in server order.
        let (comments, unknown, truncated, _) = fold_comment_pages(vec![
            Some(comments_page(&[1, 2], Some(&next))),
            Some(comments_page(&[3], None)),
        ])
        .await;
        assert_eq!((unknown, truncated), (false, false));
        let ids: Vec<&str> = comments.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["1", "2", "3"]);
    }

    #[tokio::test]
    async fn comments_at_the_page_ceiling_are_unknown_only_with_a_remaining_next() {
        // SYNTHETIC: the same five pages differ only in the final next link.
        let next = format!("{BB_API_BASE}c?pagelen=100&page=6");
        for more_pages in [false, true] {
            let pages = (0..BB_MAX_PAGES)
                .map(|page| {
                    let next = (page + 1 < BB_MAX_PAGES || more_pages).then_some(next.as_str());
                    Some(comments_page(&[page as u64 + 1], next))
                })
                .collect();
            let (comments, unknown, truncated, requested) = fold_comment_pages(pages).await;
            assert_eq!(requested, BB_MAX_PAGES);
            assert_eq!((unknown, truncated), (more_pages, more_pages));
            assert_eq!(comments.len(), BB_MAX_PAGES);
            assert_eq!(comments[0].id, "1");
        }
    }

    #[tokio::test]
    async fn comments_keep_the_truncation_signal_when_next_is_off_origin() {
        // SYNTHETIC: off-origin pages stay unread; an empty next is exhausted.
        for (next, expected) in [("https://other.example/comments?page=2", true), ("", false)] {
            let (comments, unknown, truncated, requested) =
                fold_comment_pages(vec![Some(comments_page(&[1], Some(next)))]).await;
            assert_eq!(requested, 1);
            assert_eq!((unknown, truncated), (expected, expected));
            assert_eq!(comments.len(), 1);
            assert_eq!(comments[0].id, "1");
        }
    }

    #[test]
    fn status_pages_keep_remaining_next_as_a_truncation_signal() {
        // SYNTHETIC: the same status with a remaining, absent or empty next URL.
        for next in [
            Some("https://api.bitbucket.org/2.0/statuses?page=2"),
            None,
            Some(""),
        ] {
            let page: BbPage<BbCommitStatus> = serde_json::from_value(serde_json::json!({
                "values": [{"key": "ci", "name": "build", "state": "SUCCESSFUL"}],
                "next": next,
            }))
            .unwrap();
            let more = next.is_some_and(|n| !n.is_empty());
            let (checks, unknown, truncated) =
                read_or_unknown::<_, ()>(Ok(checks_from_status_page(page)));
            assert_eq!((unknown, truncated), (more, more));
            assert_eq!(checks.len(), 1);
            assert_eq!(checks[0].name, "build");
            assert_eq!(checks[0].status, "SUCCESS");
            assert!(checks[0].run_id.is_none());
            assert!(checks[0].job_id.is_none());
        }
    }

    #[test]
    fn failed_status_reads_are_unknown_without_claiming_truncation() {
        // SYNTHETIC: a failed statuses fetch has no successful capped page.
        let read: AppResult<BbPage<BbCommitStatus>> = Err(AppError::Bitbucket("HTTP 502".into()));
        let (checks, unknown, truncated) = read_or_unknown(read.map(checks_from_status_page));
        assert!(checks.is_empty());
        assert_eq!((unknown, truncated), (true, false));
    }

    async fn walk_diffstat(
        pages: Vec<Option<String>>,
    ) -> (Vec<BbDiffstat>, bool, bool, Vec<String>) {
        let mut pages = pages.into_iter();
        let mut requested = Vec::new();
        let (rows, unknown, truncated) = diffstat_paged(format!("{BB_API_BASE}diffstat"), |url| {
            requested.push(url);
            let page = pages.next().flatten();
            async move {
                let body = page.ok_or_else(|| AppError::Bitbucket("HTTP 502".into()))?;
                serde_json::from_str(&body).map_err(|e| AppError::Bitbucket(e.to_string()))
            }
        })
        .await;
        (rows, unknown, truncated, requested)
    }

    fn diffstat_page(path: &str, next: Option<&str>) -> String {
        serde_json::json!({
            "values": [{"new": {"path": path}, "lines_added": 2, "lines_removed": 1}],
            "next": next,
        })
        .to_string()
    }

    #[tokio::test]
    async fn diffstat_failed_reads_are_unknown_and_keep_preceding_pages() {
        let next = format!("{BB_API_BASE}diffstat?page=2");
        for failure in [None, Some("<html>502</html>".into())] {
            let (rows, unknown, truncated, requested) = walk_diffstat(vec![failure.clone()]).await;
            assert!(rows.is_empty());
            assert_eq!((unknown, truncated), (true, false));
            assert_eq!(requested.len(), 1);
            let (rows, unknown, truncated, requested) =
                walk_diffstat(vec![Some(diffstat_page("first.rs", Some(&next))), failure]).await;
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].new.as_ref().unwrap().path, "first.rs");
            assert_eq!((unknown, truncated), (true, false));
            assert_eq!(requested.len(), 2);
        }
        let (rows, unknown, truncated, _) =
            walk_diffstat(vec![Some(r#"{"values":[]}"#.into())]).await;
        assert!(rows.is_empty());
        assert_eq!((unknown, truncated), (false, false));
    }

    #[tokio::test]
    async fn diffstat_follows_next_verbatim_and_reports_the_page_cap() {
        let next = format!("{BB_API_BASE}diffstat?pagelen=100&page=2&fields=values,next");
        let (rows, unknown, truncated, requested) = walk_diffstat(vec![
            Some(diffstat_page("first.rs", Some(&next))),
            Some(diffstat_page("second.rs", None)),
        ])
        .await;
        assert_eq!(requested[1], next);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].new.as_ref().unwrap().path, "second.rs");
        assert_eq!((unknown, truncated), (false, false));
        for more in [false, true] {
            let pages = (0..BB_MAX_PAGES)
                .map(|page| {
                    Some(diffstat_page(
                        "file.rs",
                        (page + 1 < BB_MAX_PAGES || more).then_some(next.as_str()),
                    ))
                })
                .collect();
            let (rows, unknown, truncated, requested) = walk_diffstat(pages).await;
            assert_eq!(requested.len(), BB_MAX_PAGES);
            assert_eq!(rows.len(), BB_MAX_PAGES);
            assert_eq!((unknown, truncated), (more, more));
        }
    }

    #[test]
    fn detail_head_requires_the_newest_full_commit_oid() {
        assert_eq!(full_head_oid(&[]), None);
        let commit = |oid: String| PrCommitOut {
            oid,
            headline: String::new(),
            message_body: String::new(),
            date: String::new(),
            author: String::new(),
        };
        let full = "a".repeat(40);
        assert_eq!(
            full_head_oid(&[commit("b".repeat(40)), commit(full.clone())]),
            Some(full)
        );
        assert_eq!(
            full_head_oid(&[commit("a".repeat(40)), commit("b".repeat(12))]),
            None
        );
    }

    #[tokio::test]
    async fn a_truncated_newest_first_walk_still_names_the_newest_commit_as_head() {
        // SYNTHETIC: a bounded walk with a next link left, newest first, as Bitbucket lists.
        let hash = |n: usize| format!("{:040x}", 1000 - n);
        let mut requested = 0;
        let read = bb_walk_pages(format!("{BB_API_BASE}commits"), |_url| {
            requested += 1;
            let next = Some(format!("{BB_API_BASE}commits?page={}", requested + 1));
            let page: BbPage<BbCommit> = serde_json::from_value(serde_json::json!({
                "values": [{"hash": hash(requested), "message": "commit"}],
                "next": next
            }))
            .unwrap();
            async move { Ok(page) }
        })
        .await;
        let (commits, unknown, truncated) = read_or_unknown(read);
        assert_eq!((unknown, truncated), (true, true));
        let commits = bb_commits_oldest_first(commits);
        assert_eq!(commits.len(), BB_MAX_PAGES);
        assert_eq!(full_head_oid(&commits), Some(hash(1)));
        assert_eq!(commits[0].oid, hash(BB_MAX_PAGES));
    }

    #[tokio::test]
    async fn commit_walks_retain_partial_lists_and_mark_failed_reads_unknown() {
        // SYNTHETIC: full bounded walks with/without next, followed by a failed read.
        for more_pages in [false, true] {
            let mut requested = 0;
            let read = bb_walk_pages(format!("{BB_API_BASE}commits"), |_url| {
                requested += 1;
                let next = (requested < BB_MAX_PAGES || more_pages)
                    .then(|| format!("{BB_API_BASE}commits?page={}", requested + 1));
                let page: BbPage<BbCommit> = serde_json::from_value(serde_json::json!({
                    "values": [{"hash": format!("sha-{requested}"), "message": "commit"}],
                    "next": next
                }))
                .unwrap();
                async move { Ok(page) }
            })
            .await;
            let (commits, unknown, truncated) = read_or_unknown(read);
            assert_eq!((unknown, truncated), (more_pages, more_pages));
            assert_eq!(commits.len(), BB_MAX_PAGES);
            assert_eq!(commits[0].hash, "sha-1");
        }
        let read = bb_walk_pages::<BbCommit, _, _>(format!("{BB_API_BASE}commits"), |_url| async {
            Err(AppError::Bitbucket("HTTP 502".into()))
        })
        .await;
        let (commits, unknown, truncated) = read_or_unknown(read);
        assert!(commits.is_empty());
        assert_eq!((unknown, truncated), (true, false));
    }

    #[test]
    fn comment_authored_by_viewer_matches_uuid() {
        let mine = BbUser {
            uuid: Some("{me-uuid}".into()),
            username: None,
            display_name: Some("Me".into()),
            nickname: None,
            links: None,
        };
        let theirs = BbUser {
            uuid: Some("{other-uuid}".into()),
            username: None,
            display_name: Some("Them".into()),
            nickname: None,
            links: None,
        };
        let no_uuid = BbUser {
            uuid: None,
            username: None,
            display_name: Some("Anon".into()),
            nickname: None,
            links: None,
        };
        // Match → true.
        assert!(comment_authored_by_viewer(Some(&mine), "{me-uuid}"));
        // Different uuid → false.
        assert!(!comment_authored_by_viewer(Some(&theirs), "{me-uuid}"));
        // Author has no uuid → false.
        assert!(!comment_authored_by_viewer(Some(&no_uuid), "{me-uuid}"));
        // Unknown viewer (empty uuid) → false even for a real author.
        assert!(!comment_authored_by_viewer(Some(&mine), ""));
        // No author at all → false.
        assert!(!comment_authored_by_viewer(None, "{me-uuid}"));
    }

    #[test]
    fn parse_bb_comment_id_rejects_non_numeric() {
        assert_eq!(parse_bb_comment_id("42").unwrap(), 42);
        assert!(parse_bb_comment_id("").is_err());
        assert!(parse_bb_comment_id("abc").is_err());
        assert!(parse_bb_comment_id("{node}").is_err());
    }

    #[test]
    fn group_bb_threads_roots_replies_and_line_side() {
        // Two inline roots (one on the new side via `to`, one on the old side via
        // `from`), a nested reply chain, and deleted/pending/general noise that must
        // be excluded from threads.
        let page: BbPage<BbComment> = serde_json::from_str(
            r#"{"values":[
                {"id":10,"content":{"raw":"root A"},"user":{"display_name":"Ann"},
                 "created_on":"2026-01-01","inline":{"path":"a.rs","to":5}},
                {"id":11,"content":{"raw":"reply A1"},"user":{"display_name":"Bob"},
                 "created_on":"2026-01-02","parent":{"id":10}},
                {"id":12,"content":{"raw":"reply A2 (to A1)"},"user":{"display_name":"Cy"},
                 "created_on":"2026-01-03","parent":{"id":11}},
                {"id":20,"content":{"raw":"root B old-side"},"user":{"display_name":"Dee"},
                 "created_on":"2026-01-04","inline":{"path":"b.rs","from":9}},
                {"id":30,"content":{"raw":"general"},"created_on":"2026-01-05"},
                {"id":40,"content":{"raw":"gone"},"deleted":true,"created_on":"2026-01-06",
                 "inline":{"path":"c.rs","to":1}},
                {"id":50,"content":{"raw":"draft"},"pending":true,"created_on":"2026-01-07",
                 "inline":{"path":"d.rs","to":2}}
            ]}"#,
        )
        .unwrap();
        // Unknown viewer → every viewer_did_author stays false.
        let threads = group_bb_threads(page.values, "");
        assert_eq!(threads.len(), 2);

        // Thread A: root + two replies (the deeper reply walks parent→parent→root),
        // ordered oldest-first, new side, line 5.
        let a = &threads[0];
        assert_eq!(a.id, "10");
        assert_eq!(a.path, "a.rs");
        assert_eq!(a.line, 5);
        assert_eq!(a.side, "new");
        assert!(!a.is_resolved && !a.is_outdated);
        // Bitbucket has no multi-line range or diff excerpt.
        assert_eq!(a.start_line, 0);
        assert_eq!(a.diff_hunk, "");
        // Bitbucket doesn't model review objects, so no owning review id.
        assert_eq!(a.review_id, "");
        assert_eq!(a.comments.len(), 3);
        assert_eq!(a.comments[0].body, "root A");
        assert_eq!(a.comments[1].body, "reply A1");
        assert_eq!(a.comments[2].body, "reply A2 (to A1)");

        // Thread B: old side (from → "old"), line 9, single comment.
        let b = &threads[1];
        assert_eq!(b.id, "20");
        assert_eq!(b.side, "old");
        assert_eq!(b.line, 9);
        assert_eq!(b.comments.len(), 1);
    }

    #[test]
    fn group_bb_threads_walks_through_deleted_mid_chain_but_drops_deleted_root() {
        // Chains must walk THROUGH a deleted intermediate up to a surviving root (that
        // reply renders), but a chain whose ROOT is deleted has no live root, so its
        // reply drops (orphan handling).
        let page: BbPage<BbComment> = serde_json::from_str(
            r#"{"values":[
                {"id":100,"content":{"raw":"root live"},"user":{"display_name":"Ann"},
                 "created_on":"2026-01-01","inline":{"path":"a.rs","to":5}},
                {"id":101,"content":{"raw":"mid gone"},"deleted":true,
                 "created_on":"2026-01-02","parent":{"id":100}},
                {"id":102,"content":{"raw":"reply survives"},"user":{"display_name":"Bob"},
                 "created_on":"2026-01-03","parent":{"id":101}},
                {"id":200,"content":{"raw":"root gone"},"deleted":true,
                 "created_on":"2026-01-04","inline":{"path":"b.rs","to":8}},
                {"id":201,"content":{"raw":"orphan reply"},"user":{"display_name":"Cy"},
                 "created_on":"2026-01-05","parent":{"id":200}}
            ]}"#,
        )
        .unwrap();
        let threads = group_bb_threads(page.values, "");
        // Only the live-root thread survives; the deleted-root thread is gone.
        assert_eq!(threads.len(), 1);
        let t = &threads[0];
        assert_eq!(t.id, "100");
        // root + reply render; the deleted mid is walked through but NOT rendered.
        assert_eq!(t.comments.len(), 2);
        assert_eq!(t.comments[0].body, "root live");
        assert_eq!(t.comments[1].body, "reply survives");
    }

    #[test]
    fn group_bb_threads_marks_viewer_authored_on_root_and_reply() {
        // A root the viewer authored and a reply someone else authored: with the
        // viewer's uuid known, viewer_did_author is true for the root, false for the
        // reply — proving the flag is per-comment, on both roots and replies.
        let page: BbPage<BbComment> = serde_json::from_str(
            r#"{"values":[
                {"id":10,"content":{"raw":"my root"},
                 "user":{"display_name":"Me","uuid":"{me-uuid}"},
                 "created_on":"2026-01-01","inline":{"path":"a.rs","to":5}},
                {"id":11,"content":{"raw":"their reply"},
                 "user":{"display_name":"Them","uuid":"{other-uuid}"},
                 "created_on":"2026-01-02","parent":{"id":10}},
                {"id":12,"content":{"raw":"my reply"},
                 "user":{"display_name":"Me","uuid":"{me-uuid}"},
                 "created_on":"2026-01-03","parent":{"id":10}}
            ]}"#,
        )
        .unwrap();
        let threads = group_bb_threads(page.values, "{me-uuid}");
        assert_eq!(threads.len(), 1);
        let c = &threads[0].comments;
        assert_eq!(c.len(), 3);
        // Root authored by the viewer → true.
        assert!(c[0].viewer_did_author);
        // Reply by another user → false.
        assert!(!c[1].viewer_did_author);
        // Reply by the viewer → true (per-comment, works on replies too).
        assert!(c[2].viewer_did_author);
    }

    #[test]
    fn pipeline_status_matrix_documented_names_and_fallbacks() {
        for (state, result, status, conclusion) in [
            ("PENDING", "", "queued", ""),
            ("READY", "", "queued", ""),
            ("IN_PROGRESS", "", "in_progress", ""),
            ("COMPLETED", "SUCCESSFUL", "completed", "success"),
            ("COMPLETED", "FAILED", "completed", "failure"),
            ("COMPLETED", "ERROR", "completed", "failure"),
            ("COMPLETED", "STOPPED", "completed", "cancelled"),
            ("COMPLETED", "NOT_RUN", "completed", "skipped"),
            ("COMPLETED", "EXPIRED", "completed", "cancelled"),
            ("COMPLETED", "", "completed", ""),
            ("COMPLETED", "NOVEL", "completed", ""),
            ("NOVEL", "", "completed", ""),
        ] {
            assert_eq!(
                map_bb_pipeline_status(state, result),
                (status.into(), conclusion.into()),
                "{state}/{result}"
            );
        }
    }

    #[test]
    fn failed_status_expands_to_both_failure_conclusions() {
        for (input, expected) in [
            (None, vec![]),
            (Some(""), vec![]),
            (Some("FAILED"), vec!["FAILED", "ERROR"]),
            (Some("ERROR"), vec!["ERROR"]),
            (Some("failed"), vec!["failed"]),
            (Some("PASSED"), vec!["PASSED"]),
        ] {
            assert_eq!(bb_status_values(input), expected, "{input:?}");
        }
        for result in bb_status_values(Some("FAILED")) {
            assert_eq!(map_bb_pipeline_status("COMPLETED", result).1, "failure");
        }
    }

    #[test]
    fn pipelines_list_path_preserves_encoding_and_status_slot() {
        assert_eq!(
            pipelines_list_path("ws", "repo", 40, 2, &RunFilters::default(), None),
            "repositories/ws/repo/pipelines/?sort=-created_on&pagelen=40&page=2"
        );
        let filters = RunFilters {
            branch: Some("feature/a & b".into()),
            event: Some("MANUAL".into()),
            status: Some("FAILED".into()),
            actor: Some("{actor}".into()),
            ..Default::default()
        };
        assert_eq!(
            pipelines_list_path("ws", "repo", 40, 3, &filters, Some("FAILED")),
            "repositories/ws/repo/pipelines/?sort=-created_on&pagelen=40&page=3&target.branch=feature%2Fa%20%26%20b&trigger_type=MANUAL&status=FAILED&creator.uuid=%7Bactor%7D"
        );
        for status in bb_status_values(filters.status.as_deref()) {
            assert_eq!(
                pipelines_list_path("ws", "repo", 100, 2, &filters, Some(status)),
                format!("repositories/ws/repo/pipelines/?sort=-created_on&pagelen=100&page=2&target.branch=feature%2Fa%20%26%20b&trigger_type=MANUAL&status={status}&creator.uuid=%7Bactor%7D")
            );
        }
        assert_eq!(
            pipelines_list_path("ws", "repo", 1, 1, &RunFilters::default(), Some("")),
            "repositories/ws/repo/pipelines/?sort=-created_on&pagelen=1&page=1"
        );
    }

    fn status_pipeline(build_number: u64, uuid: &str) -> BbPipeline {
        serde_json::from_value(serde_json::json!({
            "build_number": build_number,
            "uuid": uuid,
        }))
        .unwrap()
    }

    fn status_stream(builds: &[u64], size: Option<u64>, more: bool) -> StatusStream {
        StatusStream {
            items: builds
                .iter()
                .map(|n| status_pipeline(*n, &n.to_string()))
                .collect(),
            size,
            more,
        }
    }

    #[test]
    fn status_merge_orders_and_slices_interleaved_streams() {
        for (limit, page, expected, more) in [
            (2, 1, vec![9, 8], true),
            (2, 2, vec![7, 4], true),
            (2, 3, vec![3], false),
            (2, 4, vec![], false),
            (1, 5, vec![3], false),
            (100, 1, vec![9, 8, 7, 4, 3], false),
        ] {
            let (items, total, has_more) = merge_status_streams(
                vec![
                    status_stream(&[9, 7, 3], Some(3), false),
                    status_stream(&[8, 4], Some(2), false),
                ],
                limit,
                page,
            );
            assert_eq!(
                items.iter().map(|p| p.build_number).collect::<Vec<_>>(),
                expected
            );
            assert_eq!(total, Some(5));
            assert_eq!(has_more, more);
        }
    }

    #[test]
    fn status_merge_empty_totals_and_stream_remainders() {
        for (failed, errors, total, more, expected) in [
            (
                status_stream(&[], Some(0), false),
                status_stream(&[8, 4], Some(2), false),
                Some(2),
                false,
                vec![8, 4],
            ),
            (
                status_stream(&[], Some(0), false),
                status_stream(&[], Some(0), false),
                Some(0),
                false,
                vec![],
            ),
            (
                status_stream(&[9], None, false),
                status_stream(&[8], Some(1), false),
                None,
                false,
                vec![9, 8],
            ),
            (
                status_stream(&[9], Some(9), true),
                status_stream(&[8], Some(1), false),
                Some(10),
                true,
                vec![9, 8],
            ),
        ] {
            let (items, count, has_more) = merge_status_streams(vec![failed, errors], 2, 1);
            assert_eq!(
                items.iter().map(|p| p.build_number).collect::<Vec<_>>(),
                expected
            );
            assert_eq!(count, total);
            assert_eq!(has_more, more);
        }
    }

    #[test]
    fn status_merge_deduplicates_identity_pairs() {
        let (items, _, more) = merge_status_streams(
            vec![
                status_stream(&[9, 7], Some(2), false),
                status_stream(&[9, 8], Some(2), false),
            ],
            3,
            1,
        );
        assert_eq!(
            items.iter().map(|p| p.build_number).collect::<Vec<_>>(),
            vec![9, 8, 7]
        );
        assert!(!more);
        let (items, _, _) = merge_status_streams(
            vec![StatusStream {
                items: vec![
                    status_pipeline(9, "a"),
                    status_pipeline(9, "b"),
                    status_pipeline(8, "a"),
                ],
                size: None,
                more: false,
            }],
            100,
            1,
        );
        assert_eq!(
            items.iter().map(|p| p.uuid.as_str()).collect::<Vec<_>>(),
            vec!["a", "b", "a"]
        );
    }

    #[test]
    fn status_merge_keeps_every_row_without_identity() {
        for across_streams in [false, true] {
            let mut streams = vec![StatusStream {
                items: vec![status_pipeline(0, "")],
                size: None,
                more: false,
            }];
            if across_streams {
                streams.push(StatusStream {
                    items: vec![status_pipeline(0, "")],
                    size: None,
                    more: false,
                });
            } else {
                streams[0].items.push(status_pipeline(0, ""));
            }
            let (items, _, more) = merge_status_streams(streams, 100, 1);
            assert_eq!(items.len(), 2, "across_streams={across_streams}");
            assert!(!more);
        }
    }

    fn status_page(builds: &[u64], size: Option<u64>, next: bool) -> AppResult<BbPage<BbPipeline>> {
        Ok(BbPage {
            values: status_stream(builds, size, next).items,
            size,
            next: next.then(|| "https://untrusted.invalid/ignored".into()),
        })
    }

    async fn scripted_status_stream(
        need: usize,
        pages: Vec<AppResult<BbPage<BbPipeline>>>,
    ) -> (AppResult<StatusStream>, Vec<u32>) {
        let mut pages = pages.into_iter();
        let mut calls = Vec::new();
        let result = collect_status_stream(need, |page| {
            calls.push(page);
            std::future::ready(pages.next().expect("fetch exceeded bounded page script"))
        })
        .await;
        (result, calls)
    }

    #[tokio::test]
    async fn status_collect_stops_at_need_and_exhaustion() {
        let hundred: Vec<_> = (1..=100).rev().collect();
        let (result, calls) =
            scripted_status_stream(100, vec![status_page(&hundred, Some(102), true)]).await;
        let stream = result.unwrap();
        assert_eq!(calls, vec![1]);
        assert_eq!(stream.items.len(), 100);
        assert!(stream.more);
        let (result, calls) = scripted_status_stream(
            101,
            vec![
                status_page(&hundred, Some(102), true),
                status_page(&[0], Some(999), false),
            ],
        )
        .await;
        let stream = result.unwrap();
        assert_eq!(calls, vec![1, 2]);
        assert_eq!(stream.items.len(), 101);
        assert_eq!(stream.size, Some(102));
        assert!(!stream.more);
        let (result, calls) =
            scripted_status_stream(101, vec![status_page(&[9], None, false)]).await;
        assert_eq!(calls, vec![1]);
        assert_eq!(result.unwrap().items.len(), 1);
    }

    #[tokio::test]
    async fn status_collect_stops_on_empty_page_with_next() {
        let (result, calls) = scripted_status_stream(
            101,
            vec![
                status_page(&[9], Some(1), true),
                status_page(&[], Some(99), true),
            ],
        )
        .await;
        let stream = result.unwrap();
        assert_eq!(calls, vec![1, 2]);
        assert_eq!(stream.items.len(), 1);
        assert_eq!(stream.size, Some(1));
        assert!(!stream.more);
    }

    #[tokio::test]
    async fn status_collect_propagates_page_errors() {
        let (result, calls) = scripted_status_stream(
            101,
            vec![
                status_page(&[9], Some(2), true),
                Err(AppError::InvalidArgument("scripted page error".into())),
            ],
        )
        .await;
        assert_eq!(calls, vec![1, 2]);
        assert!(
            matches!(result, Err(AppError::InvalidArgument(message)) if message == "scripted page error")
        );
    }

    #[test]
    fn pipeline_status_matrix_including_error_and_missing_result() {
        assert_eq!(
            map_bb_pipeline_status("COMPLETED", "SUCCESSFUL"),
            ("completed".into(), "success".into())
        );
        assert_eq!(
            map_bb_pipeline_status("COMPLETED", "FAILED"),
            ("completed".into(), "failure".into())
        );
        assert_eq!(
            map_bb_pipeline_status("COMPLETED", "ERROR"),
            ("completed".into(), "failure".into())
        );
        assert_eq!(
            map_bb_pipeline_status("COMPLETED", "STOPPED"),
            ("completed".into(), "cancelled".into())
        );
        // COMPLETED with no result → finished-neutral.
        assert_eq!(
            map_bb_pipeline_status("COMPLETED", ""),
            ("completed".into(), "".into())
        );
        assert_eq!(
            map_bb_pipeline_status("IN_PROGRESS", ""),
            ("in_progress".into(), "".into())
        );
        assert_eq!(
            map_bb_pipeline_status("PENDING", ""),
            ("queued".into(), "".into())
        );
    }

    #[test]
    fn pipeline_maps_to_workflow_run_with_nonempty_started_at() {
        let p: BbPipeline = serde_json::from_str(
            r#"{
                "uuid": "{abc-123}",
                "build_number": 17,
                "state": {"name": "COMPLETED", "result": {"name": "FAILED"}},
                "target": {"ref_name": "main", "commit": {"hash": "deadbeef"}},
                "trigger": {"name": "PUSH"},
                "created_on": "2026-02-01T00:00:00Z",
                "completed_on": "2026-02-01T00:05:00Z"
            }"#,
        )
        .unwrap();
        let run = from_bb_pipeline(p, "ws", "repo");
        assert_eq!(run.id, 17);
        assert_eq!(run.number, 17);
        assert_eq!(run.status, "completed");
        assert_eq!(run.conclusion, "failure");
        assert_eq!(run.workflow_name, "Push");
        assert_eq!(run.head_branch, "main");
        assert_eq!(run.event, "push");
        assert_eq!(run.head_sha, "deadbeef");
        // started_at must never be empty (Insights filters on it).
        assert!(!run.started_at.is_empty());
        assert_eq!(run.started_at, "2026-02-01T00:00:00Z");
        assert_eq!(run.updated_at, "2026-02-01T00:05:00Z");
        assert_eq!(
            run.url,
            "https://bitbucket.org/ws/repo/pipelines/results/17"
        );
    }

    #[test]
    fn maps_bb_pipeline_creator_to_actor() {
        let actor_of = |creator: &str| {
            let json = format!(
                r#"{{"uuid":"{{u1}}","build_number":7,"state":{{"name":"COMPLETED","result":{{"name":"SUCCESSFUL"}}}},"target":{{"ref_name":"main","commit":{{"hash":"abc"}}}},"trigger":{{"name":"PUSH"}},"created_on":"2026-01-01T00:00:00Z","creator":{creator}}}"#
            );
            let p: BbPipeline = serde_json::from_str(&json).unwrap();
            from_bb_pipeline(p, "ws", "repo").actor
        };
        let actor = |name: &str| {
            Some(RunActor {
                name: name.into(),
                id: "{u1}".into(),
            })
        };
        assert_eq!(
            actor_of(r#"{"uuid":"{u1}","display_name":"Casey","nickname":"casey"}"#),
            actor("Casey")
        );
        assert_eq!(
            actor_of(r#"{"uuid":"{u1}","nickname":"casey"}"#),
            actor("casey")
        );
        assert_eq!(actor_of(r#"{"uuid":"{u1}"}"#), actor("{u1}"));
        assert_eq!(
            actor_of(r#"{"uuid":"{u1}","display_name":"","nickname":"casey"}"#),
            actor("casey")
        );
        assert_eq!(actor_of("null"), None);
        assert_eq!(
            actor_of(r#"{"display_name":"Casey"}"#),
            None,
            "no uuid, no id"
        );

        // An absent creator key is the same as null.
        let p: BbPipeline = serde_json::from_str(r#"{"build_number":1}"#).unwrap();
        assert_eq!(from_bb_pipeline(p, "ws", "repo").actor, None);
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
            event: Some("PUSH".into()),
            status: Some("SUCCESSFUL".into()),
            actor: Some("{u1}".into()),
            ..Default::default()
        };
        assert!(refuse_workflow_facet(&others).is_ok());
        assert!(refuse_workflow_facet(&RunFilters::default()).is_ok());
    }

    #[test]
    fn pipeline_missing_completed_on_falls_back_to_created_on_for_updated_at() {
        let p: BbPipeline = serde_json::from_str(
            r#"{
                "uuid": "{x}",
                "build_number": 3,
                "state": {"name": "IN_PROGRESS"},
                "target": {"ref_name": "dev", "commit": {"hash": "aa"}},
                "trigger": {"name": "MANUAL"},
                "created_on": "2026-03-01T00:00:00Z"
            }"#,
        )
        .unwrap();
        let run = from_bb_pipeline(p, "ws", "repo");
        assert_eq!(run.updated_at, "2026-03-01T00:00:00Z");
        assert_eq!(run.started_at, "2026-03-01T00:00:00Z");
        assert_eq!(run.workflow_name, "Manual");
    }

    #[test]
    fn step_maps_to_run_job_with_synthetic_id_and_log_ref() {
        let s: BbStep = serde_json::from_str(
            r#"{
                "uuid": "{step-9}",
                "name": "Build",
                "state": {"name": "COMPLETED", "result": {"name": "SUCCESSFUL"}},
                "started_on": "2026-01-01T00:00:00Z",
                "completed_on": "2026-01-01T00:01:00Z"
            }"#,
        )
        .unwrap();
        let job = from_bb_step(
            0,
            s,
            "{pipe-1}",
            "https://bitbucket.org/ws/repo/pipelines/results/1",
        );
        // Synthetic 1-based id.
        assert_eq!(job.id, 1);
        assert_eq!(job.name, "Build");
        assert_eq!(job.status, "completed");
        assert_eq!(job.conclusion, "success");
        // log_ref carries the RAW braced UUIDs joined by '/'.
        assert_eq!(job.log_ref.as_deref(), Some("{pipe-1}/{step-9}"));
    }

    #[test]
    fn step_without_name_gets_synthetic_step_label() {
        let s: BbStep =
            serde_json::from_str(r#"{"uuid":"{s}","state":{"name":"PENDING"}}"#).unwrap();
        let job = from_bb_step(2, s, "{p}", "url");
        assert_eq!(job.name, "Step 3");
        assert_eq!(job.status, "queued");
    }

    #[test]
    fn repo_maps_clone_ssh_fork_and_private() {
        let r: BbRepo = serde_json::from_str(
            r#"{
                "name": "myrepo",
                "full_name": "ws/myrepo",
                "is_private": true,
                "description": "A repo",
                "updated_on": "2026-01-01",
                "parent": {"full_name": "other/myrepo"},
                "links": {
                    "clone": [
                        {"name": "https", "href": "https://bitbucket.org/ws/myrepo.git"},
                        {"name": "ssh", "href": "git@bitbucket.org:ws/myrepo.git"}
                    ]
                },
                "workspace": {"slug": "ws"}
            }"#,
        )
        .unwrap();
        let repo = from_bb_repo(r);
        assert_eq!(repo.full_name, "ws/myrepo");
        assert_eq!(repo.owner, "ws");
        assert_eq!(repo.name, "myrepo");
        assert!(repo.private);
        assert!(!repo.archived);
        assert!(repo.fork);
        assert_eq!(repo.clone_url, "https://bitbucket.org/ws/myrepo.git");
        assert_eq!(repo.ssh_url, "git@bitbucket.org:ws/myrepo.git");
    }

    #[test]
    fn repo_without_ssh_link_gets_empty_ssh_url_and_no_fork() {
        let r: BbRepo = serde_json::from_str(
            r#"{
                "name": "solo",
                "full_name": "ws/solo",
                "is_private": false,
                "links": {"clone": [{"name": "https", "href": "https://bitbucket.org/ws/solo.git"}]},
                "workspace": {"slug": "ws"}
            }"#,
        )
        .unwrap();
        let repo = from_bb_repo(r);
        assert!(!repo.private);
        assert!(!repo.fork);
        assert_eq!(repo.ssh_url, "");
    }

    /// The workspace walk degrades like the per-workspace loop: a page-2 failure keeps
    /// what page one produced, while a page-1 failure is a real error — no workspaces at
    /// all, so there is nothing to be best-effort about.
    #[test]
    fn a_later_workspace_page_failure_keeps_the_pages_already_read() {
        let next = "https://api.bitbucket.org/2.0/user/workspaces?page=2";
        let page_one = BbPage {
            values: vec!["alpha".to_string()],
            next: Some(next.to_string()),
            size: None,
        };
        let mut out: Vec<String> = Vec::new();
        assert_eq!(
            best_effort_page_step(Ok(page_one), &mut out, true).unwrap(),
            Some(next.to_string())
        );

        let failed: AppResult<BbPage<String>> = Err(AppError::Bitbucket("HTTP 500".into()));
        assert_eq!(
            best_effort_page_step(failed, &mut out, false).unwrap(),
            None
        );
        assert_eq!(out, vec!["alpha".to_string()]);

        let first_fails: AppResult<BbPage<String>> = Err(AppError::Bitbucket("HTTP 500".into()));
        let mut empty: Vec<String> = Vec::new();
        assert!(best_effort_page_step(first_fails, &mut empty, true).is_err());
        assert!(empty.is_empty());
    }

    #[test]
    fn user_workspaces_membership_wrappers_yield_slugs_and_skip_empty() {
        // The live CHANGE-3022 shape: `workspace_access` wrappers with a nested
        // `workspace_base` (uuid/slug/links, NO name). An entry with no nested
        // workspace or an empty slug is skipped.
        let page: BbPage<BbWorkspaceAccess> = serde_json::from_str(
            r#"{"values":[
                {"type":"workspace_access","administrator":true,
                 "workspace":{"type":"workspace_base","uuid":"{286b6e4c}","slug":"betabotsllc",
                              "links":{"avatar":{"href":"x"},"self":{"href":"y"}}}},
                {"type":"workspace_access","workspace":{"slug":""}},
                {"type":"workspace_access"}
            ]}"#,
        )
        .unwrap();
        let slugs: Vec<String> = page
            .values
            .into_iter()
            .filter_map(|a| a.workspace.map(|w| w.slug).filter(|s| !s.is_empty()))
            .collect();
        assert_eq!(slugs, vec!["betabotsllc".to_string()]);
    }

    #[test]
    fn uuid_percent_encoding_encodes_braces() {
        assert_eq!(encode_uuid("{abc-123}"), "%7Babc-123%7D");
        // Unreserved chars pass through.
        assert_eq!(encode_uuid("a.b-c_d~e"), "a.b-c_d~e");
    }

    #[test]
    fn check_state_maps_onto_frontend_vocabulary() {
        assert_eq!(map_bb_check_state("SUCCESSFUL"), "SUCCESS");
        assert_eq!(map_bb_check_state("FAILED"), "FAILURE");
        assert_eq!(map_bb_check_state("STOPPED"), "CANCELLED");
        assert_eq!(map_bb_check_state("INPROGRESS"), "PENDING");
        // Padded/lowercased values normalize the same way `reduce_bb_ci` reads them.
        assert_eq!(map_bb_check_state(" stopped "), "CANCELLED");
        assert_eq!(map_bb_check_state("successful"), "SUCCESS");
    }

    #[test]
    fn bitbucket_status_assembly_no_token_unauth_and_ready() {
        // No token: not installed, not authenticated, no login, repo still filled.
        let s = bitbucket_status(false, false, "bitbucket.org", Some("ws/r".into()), None);
        assert!(!s.installed && !s.authenticated);
        assert_eq!(s.repo.as_deref(), Some("ws/r"));
        assert!(s.login.is_none());
        assert!(s.implemented.pull_requests && s.implemented.ci && s.implemented.repo_actions);

        // Token but unauthenticated (expired): installed, not authenticated.
        let s = bitbucket_status(
            true,
            false,
            "bitbucket.org",
            Some("ws/r".into()),
            Some("me".into()),
        );
        assert!(s.installed && !s.authenticated);
        assert_eq!(s.login.as_deref(), Some("me"));

        // Ready: installed + authenticated.
        let s = bitbucket_status(
            true,
            true,
            "bitbucket.org",
            Some("ws/r".into()),
            Some("me".into()),
        );
        assert!(s.installed && s.authenticated);
        assert_eq!(s.host.as_deref(), Some("bitbucket.org"));
        assert_eq!(s.provider, Some(Provider::Bitbucket));
    }

    #[test]
    fn pr_state_filter_rejects_unknown_values() {
        assert_eq!(pr_state_filter("open").unwrap(), "state=OPEN");
        assert_eq!(
            pr_state_filter("closed").unwrap(),
            "state=MERGED&state=DECLINED&state=SUPERSEDED"
        );
        assert!(matches!(
            pr_state_filter("all"),
            Err(AppError::InvalidArgument(_))
        ));
    }

    #[test]
    fn pr_state_filter_pins_newest_first_on_the_merged_and_unmerged_lists_only() {
        assert_eq!(
            pr_state_filter("merged").unwrap(),
            "state=MERGED&sort=-created_on"
        );
        assert_eq!(
            pr_state_filter("unmerged").unwrap(),
            "state=DECLINED&state=SUPERSEDED&sort=-created_on"
        );
        for state in ["open", "closed"] {
            assert!(
                !pr_state_filter(state).unwrap().contains("sort="),
                "{state}"
            );
        }
        for bad in ["", "Merged", "declined", "superseded"] {
            assert!(matches!(
                pr_state_filter(bad),
                Err(AppError::InvalidArgument(_))
            ));
        }
    }

    #[tokio::test]
    async fn prs_for_branch_rejects_quote_backslash_empty_and_dash_heads() {
        // Each of these is rejected BEFORE any network/credential I/O, so a bogus
        // repo path never matters — the validation error fires first.
        for bad in ["", "-x", "has\"quote", "has\\backslash"] {
            match prs_for_branch("C:/nonexistent", bad).await {
                Err(AppError::InvalidArgument(_)) => {}
                Err(e) => panic!("expected InvalidArgument for head {bad:?}, got {e:?}"),
                Ok(_) => panic!("expected InvalidArgument for head {bad:?}, got Ok"),
            }
        }
    }

    #[test]
    fn user_login_prefers_display_name_then_nickname() {
        let full: BbUser = serde_json::from_str(
            r#"{"username":"u","display_name":"Full Name","nickname":"nick"}"#,
        )
        .unwrap();
        assert_eq!(user_login(&full), "Full Name");
        let no_display: BbUser = serde_json::from_str(r#"{"nickname":"nick"}"#).unwrap();
        assert_eq!(user_login(&no_display), "nick");
    }

    // ── Write-side unit tests (pure; no network) ────────────────────────────────

    #[test]
    fn merge_unconfirmed_keeps_acceptance_on_the_first_line() {
        let cause = format!(
            "Bitbucket request failed: x: {}",
            http::TRANSPORT_CONNECT_FAILED
        );
        let message = merge_unconfirmed(AppError::Bitbucket(cause.clone())).to_string();
        assert_eq!(
            message.lines().next(),
            Some("Bitbucket accepted the merge, but GitDesktop couldn't confirm completion.")
        );
        assert!(message.contains(&cause));
    }

    #[test]
    fn merge_strategy_maps_neutral_to_bitbucket_enum() {
        assert_eq!(map_merge_strategy("merge").unwrap(), "merge_commit");
        assert_eq!(map_merge_strategy("squash").unwrap(), "squash");
        assert_eq!(map_merge_strategy("fast_forward").unwrap(), "fast_forward");
        assert!(matches!(
            map_merge_strategy("rebase"),
            Err(AppError::InvalidArgument(_))
        ));
    }

    fn bb_msg(title: &str, body: &str) -> crate::forge::MergeMessage {
        crate::forge::MergeMessage {
            title: title.into(),
            body: body.into(),
        }
    }

    #[test]
    fn merge_payload_adds_only_the_message() {
        assert_eq!(
            merge_payload("squash", true, None),
            serde_json::json!({"type":"pullrequest","merge_strategy":"squash","close_source_branch":true})
        );
        assert_eq!(
            merge_payload("squash", true, Some("t\n\nb")),
            serde_json::json!({"type":"pullrequest","merge_strategy":"squash","close_source_branch":true,"message":"t\n\nb"})
        );
    }

    #[test]
    fn bb_merge_guard_outcome_refuses_all_but_an_open_or_unknown_pull_request() {
        let outcome = |body: &str| bb_merge_guard_outcome(Ok(body.as_bytes().to_vec()));
        let refused = |body: &str| match outcome(body) {
            Err(AppError::Bitbucket(t)) => t,
            other => panic!("{body}: {other:?}"),
        };
        assert!(outcome(r#"{"state":"OPEN"}"#).is_ok());
        assert_eq!(refused(r#"{"state":"DECLINED"}"#), BB_DECLINED_REFUSAL);
        assert_eq!(refused(r#"{"state":"SUPERSEDED"}"#), BB_SUPERSEDED_REFUSAL);
        assert_eq!(refused(r#"{"state":"MERGED"}"#), BB_MERGED_REFUSAL);
        for body in [
            r#"{"state":null}"#,
            "{}",
            r#"{"state":5}"#,
            r#"{"state":"Open"}"#,
            r#"{"state":"declined"}"#,
        ] {
            assert!(outcome(body).is_ok(), "{body}");
        }
        for body in ["[]", "\"x\"", "null", "not json", ""] {
            let text = refused(body);
            assert_eq!(text.lines().next(), Some(BB_UNCONFIRMED_LEAD), "{body}");
            assert!(text.lines().nth(1).is_some_and(|l| !l.is_empty()), "{body}");
        }
    }

    /// An invalid UTF-8 byte anywhere in the body, the state value included, is a failed
    /// read, never an unknown state that proceeds.
    #[test]
    fn bb_merge_guard_outcome_refuses_a_body_that_is_not_utf8() {
        for body in [
            &b"{\"state\":\"DECLIN\xFFED\"}"[..],
            b"{\"state\":\"OPEN\",\"title\":\"\xC3\"}",
        ] {
            match bb_merge_guard_outcome(Ok(body.to_vec())) {
                Err(AppError::Bitbucket(t)) => {
                    assert_eq!(t.lines().next(), Some(BB_UNCONFIRMED_LEAD), "{body:?}")
                }
                other => panic!("{body:?}: {other:?}"),
            }
        }
    }

    /// The lead follows the failure's variant, never its text: an HTTP answer whose
    /// message ends in a transport suffix still reads as unconfirmed.
    #[test]
    fn bb_merge_guard_outcome_splits_unreachable_from_unconfirmed() {
        use http::BbGetFailure::{Other, Transport};
        let refused = |f: http::BbGetFailure| match bb_merge_guard_outcome(Err(f)) {
            Err(AppError::Bitbucket(t)) => t,
            other => panic!("{other:?}"),
        };
        let sent = "Bitbucket request failed: error sending request: connection failed";
        assert_eq!(
            refused(Transport(AppError::Bitbucket(sent.into()))),
            format!("{BB_UNREACHABLE_LEAD}\n{sent}")
        );
        assert_eq!(
            refused(Other(AppError::Bitbucket(sent.into()))),
            format!("{BB_UNCONFIRMED_LEAD}\n{sent}")
        );
        assert_eq!(
            refused(Other(AppError::Command("spawn".into()))),
            format!("{BB_UNCONFIRMED_LEAD}\nspawn")
        );
        for failure in [
            Transport(AppError::BitbucketNotConfigured),
            Other(AppError::BitbucketNotConfigured),
        ] {
            assert!(matches!(
                bb_merge_guard_outcome(Err(failure)),
                Err(AppError::BitbucketNotConfigured)
            ));
        }
    }

    /// One-shot local server: checks the complete request target is the state-only read of
    /// pull request `number` in repository `w/r`, answers it with `response`, then closes.
    async fn serve_once(number: u64, response: Vec<u8>) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/repositories/w/r", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).await.unwrap();
                request.push(byte[0]);
            }
            let line = String::from_utf8_lossy(&request);
            let target = line.split(' ').nth(1).unwrap_or_default();
            assert_eq!(
                target,
                format!("/repositories/w/r/pullrequests/{number}?fields=state"),
                "request target"
            );
            stream.write_all(&response).await.unwrap();
            stream.shutdown().await.ok();
        });
        (base, server)
    }

    fn http_reply(status: &str, body: &[u8]) -> Vec<u8> {
        let mut reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        reply.extend_from_slice(body);
        reply
    }

    fn fixture_creds() -> BbCredentials {
        BbCredentials {
            email: "fixture".into(),
            token: "fixture".into(),
        }
    }

    /// Bounds every fixture wait, so a broken setup fails instead of hanging.
    const FIXTURE_BOUND: std::time::Duration = std::time::Duration::from_secs(10);

    /// The guard over a state read from `base`, through a client that ignores proxy
    /// settings so the read reaches the local fixture.
    async fn guard_over(base: &str, number: u64) -> (AppResult<()>, std::time::Duration) {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .unwrap();
        let url = pr_merge_state_path(base, number);
        let started = std::time::Instant::now();
        let read = tokio::time::timeout(
            FIXTURE_BOUND,
            http::bb_get_json_bytes_with(&client, &fixture_creds(), &url, BbOpKind::Read),
        )
        .await
        .expect("the state read hung");
        (bb_merge_guard_outcome(read), started.elapsed())
    }

    async fn join_server(server: tokio::task::JoinHandle<()>) {
        tokio::time::timeout(FIXTURE_BOUND, server)
            .await
            .expect("the fixture server hung")
            .unwrap();
    }

    /// Over the wire: a 400 whose server text ends in the transport suffix is an HTTP
    /// answer, and an invalid byte inside the state value refuses rather than proceeds.
    #[tokio::test]
    async fn bb_merge_guard_reads_answers_strictly_and_by_response() {
        let body = br#"{"type":"error","error":{"message":"upstream: connection failed"}}"#;
        let (base, server) = serve_once(1, http_reply("400 Bad Request", body)).await;
        let (outcome, _) = guard_over(&base, 1).await;
        join_server(server).await;
        match outcome {
            Err(AppError::Bitbucket(t)) => {
                assert_eq!(t.lines().next(), Some(BB_UNCONFIRMED_LEAD), "{t}");
                assert!(t.ends_with(": connection failed"), "{t}");
            }
            other => panic!("{other:?}"),
        }

        let (base, server) =
            serve_once(42, http_reply("200 OK", b"{\"state\":\"DECLIN\xFFED\"}")).await;
        let (outcome, _) = guard_over(&base, 42).await;
        join_server(server).await;
        match outcome {
            Err(AppError::Bitbucket(t)) => {
                assert_eq!(t.lines().next(), Some(BB_UNCONFIRMED_LEAD), "{t}")
            }
            other => panic!("{other:?}"),
        }

        for number in [1, 42] {
            let (base, server) =
                serve_once(number, http_reply("200 OK", br#"{"state":"OPEN"}"#)).await;
            let (outcome, _) = guard_over(&base, number).await;
            join_server(server).await;
            assert!(outcome.is_ok(), "{number}: {outcome:?}");
        }
    }

    /// A refused connection is unreachable. Port zero cannot be claimed by another
    /// listener between setup and connect.
    #[tokio::test]
    async fn bb_merge_guard_reads_no_response_as_unreachable() {
        let (outcome, elapsed) = guard_over("http://127.0.0.1:0/repositories/w/r", 1).await;
        match outcome {
            Err(AppError::Bitbucket(t)) => {
                assert_eq!(t.lines().next(), Some(BB_UNREACHABLE_LEAD), "{t}")
            }
            other => panic!("{other:?}"),
        }
        assert!(elapsed < FIXTURE_BOUND, "{elapsed:?}");
    }

    /// Pins the refusal copy; the help guide's merge paragraph paraphrases it.
    #[test]
    fn bb_merge_refusal_consts_keep_their_text() {
        assert_eq!(
            BB_DECLINED_REFUSAL,
            "This pull request was declined on Bitbucket, so nothing was merged."
        );
        assert_eq!(
            BB_SUPERSEDED_REFUSAL,
            "This pull request was superseded on Bitbucket, so nothing was merged."
        );
        assert_eq!(BB_MERGED_REFUSAL, "This pull request was already merged on Bitbucket, so there was nothing left to merge.");
        assert_eq!(BB_UNREACHABLE_LEAD, "Couldn't reach Bitbucket to confirm this pull request is still open, so nothing was merged. Try again.");
        assert_eq!(BB_UNCONFIRMED_LEAD, "Couldn't confirm this pull request is still open on Bitbucket, so nothing was merged. Try again.");
    }

    const BB_GUARD: &str =
        "bb_merge_guard_outcome(pr_merge_state_read(&creds, &base, number).await)?;";

    /// `node` is the whole expression of a statement ending in `;`, a `let` included, with no
    /// let-else `else`.
    fn ends_statement(node: &Node) -> bool {
        node.stmt().is_some_and(|s| {
            s.has_semi() && s.else_body().is_none() && s.expr().is_some_and(|e| e.at() == node.at())
        })
    }

    /// `node` is the whole expression of a `;`-ended expression statement, not a `let`.
    fn expression_statement(node: &Node) -> bool {
        ends_statement(node) && node.stmt().is_some_and(|s| s.kind() == Kind::Stmt)
    }

    /// `node`'s statement is one of the fn body's own, not one nested in a block under a
    /// condition.
    fn body_statement(scan: &Scan, node: &Node) -> bool {
        node.stmt()
            .is_some_and(|st| scan.stmts().iter().any(|s| s.at() == st.at()))
    }

    /// The call whose last argument is the string literal `label`.
    fn labelled_call<'s>(scan: &'s Scan, label: &str) -> Option<Node<'s>> {
        scan.lits()
            .iter()
            .filter(|l| l.value() == Some(label))
            .find_map(|l| {
                l.parent().filter(|c| {
                    matches!(c.kind(), Kind::Call | Kind::MethodCall)
                        && c.last_arg().is_some_and(|a| a.at() == l.at())
                })
            })
    }

    /// `body` with the call opened by `open` and closed by `close` (a `;`-ended text) set in
    /// parentheses, each edit asserted.
    fn parenthesised(label: &str, body: &str, open: &str, close: &str) -> String {
        let opened = body.replacen(open, &format!("({open}"), 1);
        assert_ne!(opened, body, "{label}: no `{open}`");
        let closed = opened.replacen(close, &close.replacen(';', ");", 1), 1);
        assert_ne!(closed, opened, "{label}: no `{close}`");
        closed
    }

    /// `merge_pr`'s state guard: the one call in reach, propagated by its own statement, after the
    /// repo base and before the payload and the POST.
    /// A guard call read by token shape panics on its `chain()` read (none today), failing closed.
    fn merge_pr_guards_state_first(scan: &Scan) -> Result<(), String> {
        let reach = scan.reach("bb_merge_guard_outcome");
        if reach.len() != 1 {
            return Err(format!(
                "expected one `bb_merge_guard_outcome` in reach, found {}",
                reach.len()
            ));
        }
        let Some(guard) = scan.calls("bb_merge_guard_outcome").first() else {
            return Err("the guard is not a path call of `bb_merge_guard_outcome`".into());
        };
        if !guard.args_are(&["pr_merge_state_read(&creds, &base, number).await"]) {
            return Err(
                "the guard does not read `pr_merge_state_read(&creds, &base, number).await`".into(),
            );
        }
        if guard.chain_names() != ["?"] {
            return Err("the guard's result is not propagated with `?`".into());
        }
        if !expression_statement(&guard.chain()[0]) {
            return Err("the guard's `?` is not its own statement".into());
        }
        if !body_statement(scan, &guard.chain()[0]) {
            return Err("the guard is not a statement of the fn body".into());
        }
        if scan
            .calls("repo_base")
            .first()
            .is_none_or(|b| b.at().start >= guard.at().start)
        {
            return Err("`repo_base` does not start before the guard".into());
        }
        for name in ["merge_payload", "bb_send_request_split"] {
            if scan
                .reach(name)
                .first()
                .is_none_or(|n| guard.at().start >= n.at().start)
            {
                return Err(format!(
                    "the guard does not start before the first `{name}` in reach"
                ));
            }
        }
        Ok(())
    }

    #[test]
    fn merge_pr_reads_state_before_the_merge_post() {
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("bitbucket.rs"), "merge_pr");
        let scan = Scan::body("bitbucket.rs: merge_pr", &body);
        if let Err(e) = merge_pr_guards_state_first(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let removed = body.replacen(BB_GUARD, "", 1);
        let moved = {
            let from = removed.find("bb_send_request_split(").unwrap();
            let at = from + removed[from..].find(';').unwrap() + 1;
            spliced(&removed, at..at, &format!("\n    {BB_GUARD}"))
        };
        let unpropagated = "the guard's result is not propagated with `?`";
        let guard_at = scan
            .reach("bb_merge_guard_outcome")
            .expect_one()
            .stmt()
            .unwrap()
            .at();
        let mutants = [
            (
                "under a condition",
                format!(
                    "{}if delete_branch {{ {} }}{}",
                    &body[..guard_at.start],
                    &body[guard_at.clone()],
                    &body[guard_at.end..]
                ),
                "the guard is not a statement of the fn body",
            ),
            (
                "removed",
                removed,
                "expected one `bb_merge_guard_outcome` in reach, found 0",
            ),
            (
                "after the POST",
                moved,
                "the guard does not start before the first `merge_payload` in reach",
            ),
            (
                "fail-open .ok()",
                body.replacen(BB_GUARD, &BB_GUARD.replace(")?;", ").ok();"), 1),
                unpropagated,
            ),
            (
                "fail-open let _",
                body.replacen(
                    BB_GUARD,
                    &format!("let _ = {};", BB_GUARD.trim_end_matches("?;")),
                    1,
                ),
                unpropagated,
            ),
            (
                "bound `?`",
                body.replacen(BB_GUARD, &format!("let _ = {BB_GUARD}"), 1),
                "the guard's `?` is not its own statement",
            ),
            (
                "ahead of the repo base",
                body.replacen(BB_GUARD, "", 1).replacen(
                    "let base = repo_base(",
                    &format!("{BB_GUARD}\n    let base = repo_base("),
                    1,
                ),
                "`repo_base` does not start before the guard",
            ),
            (
                "renamed",
                body.replacen(BB_GUARD, &format!("own_{BB_GUARD}"), 1),
                "the guard is not a path call of `bb_merge_guard_outcome`",
            ),
            (
                "a second in reach",
                format!("{body}\nx.bb_merge_guard_outcome(y)"),
                "expected one `bb_merge_guard_outcome` in reach, found 2",
            ),
            (
                "another read",
                body.replacen(BB_GUARD, &BB_GUARD.replace("number", "0"), 1),
                "the guard does not read `pr_merge_state_read(&creds, &base, number).await`",
            ),
            (
                "a send ahead of the guard",
                body.replacen(
                    BB_GUARD,
                    &format!("x.bb_send_request_split(y);\n    {BB_GUARD}"),
                    1,
                ),
                "the guard does not start before the first `bb_send_request_split` in reach",
            ),
        ];
        for (what, mutant, clause) in mutants {
            assert_ne!(mutant, body, "{}: {what}", scan.label());
            let got = merge_pr_guards_state_first(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{}: {what}", scan.label());
        }
    }

    #[test]
    fn bb_merge_message_refuses_over_128_kib() {
        // "t\n\n" plus the body: 3 bytes of title and separator.
        let at_cap = bb_msg("t", &"b".repeat(131_072 - 3));
        assert_eq!(bb_merge_message(&at_cap).unwrap().len(), 131_072);
        let over = bb_msg("t", &"b".repeat(131_073 - 3));
        match bb_merge_message(&over) {
            Err(AppError::InvalidArgument(t)) => assert_eq!(
                t,
                "Bitbucket limits a commit message to 128 KiB, and this one is 129 KiB."
            ),
            other => panic!("{other:?}"),
        }
        // The cap counts bytes: two-byte characters reach it at half the character count.
        let two_byte = char::from_u32(0xE9).unwrap().to_string();
        let at_cap = bb_msg("t", &format!("{}b", two_byte.repeat(65_534)));
        assert_eq!(bb_merge_message(&at_cap).unwrap().len(), 131_072);
        let over = bb_msg("t", &two_byte.repeat(65_535));
        let chars = crate::forge::merge_message_text(&over).chars().count();
        assert!(chars < 131_072, "{chars}");
        match bb_merge_message(&over) {
            Err(AppError::InvalidArgument(t)) => assert_eq!(
                t,
                "Bitbucket limits a commit message to 128 KiB, and this one is 129 KiB."
            ),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn bb_default_merge_draft_composes_the_documented_layout() {
        let merge = bb_default_merge_draft("feature/x", 7, " Add x ", None);
        assert_eq!(
            merge,
            bb_msg("Merged in feature/x (pull request #7)", "Add x")
        );
        let commits = ["a".to_string(), "b".to_string()];
        let squash = bb_default_merge_draft("feature/x", 7, "Add x", Some(&commits));
        assert_eq!(squash.body, "Add x\n\n* a\n* b");
        let none = bb_default_merge_draft("feature/x", 7, "Add x", Some(&[]));
        assert_eq!(none.body, "Add x");
    }

    #[test]
    fn squash_draft_commits_fails_on_error_and_is_unknown_when_truncated() {
        let commits: Vec<BbCommit> = serde_json::from_str(
            r#"[{"hash":"c3","message":"third\n\nbody"},{"hash":"c2","summary":{"raw":"second"}},{"hash":"c1","message":"first"}]"#,
        )
        .unwrap();
        assert_eq!(
            squash_draft_commits(Ok((commits, false))).unwrap(),
            Some(vec!["first".to_string(), "second".into(), "third".into()])
        );
        assert_eq!(
            squash_draft_commits(Ok((Vec::new(), false))).unwrap(),
            Some(Vec::new())
        );
        let page: Vec<BbCommit> = serde_json::from_str(r#"[{"hash":"c9","message":"x"}]"#).unwrap();
        assert_eq!(squash_draft_commits(Ok((page, true))).unwrap(), None);
        assert!(matches!(
            squash_draft_commits(Err(AppError::Timeout(30))),
            Err(AppError::Timeout(30))
        ));
        // A truncated squash list must reach the draft as an unknown message.
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("bitbucket.rs"),
            "merge_message_defaults",
        );
        // A matching `.filter(..)` read by token shape panics on its `stmt()` read (none today),
        // failing closed.
        fn unknown_when_truncated(scan: &Scan) -> Result<(), String> {
            let local = |stmt: &str| scan.nodes().kind(Kind::Local).iter().any(|l| l.is(stmt));
            if !local("let list = squash_draft_commits(read)?;") {
                return Err("no `let list = squash_draft_commits(read)?`".into());
            }
            if !local("let known = list.is_some();") {
                return Err("no `let known = list.is_some()`".into());
            }
            if !scan
                .nodes()
                .kind(Kind::Tuple)
                .iter()
                .any(|t| t.is("(list, known)"))
            {
                return Err("no `(list, known)` tuple".into());
            }
            if !scan.methods("filter").iter().any(|f| {
                f.arg(0)
                    .is_some_and(|a| a.is("|name| !name.is_empty() && known"))
                    && ends_statement(&f)
            }) {
                return Err(
                    "no statement-ending `.filter(|name| !name.is_empty() && known)`".into(),
                );
            }
            Ok(())
        }
        let scan = Scan::body("bitbucket.rs: merge_message_defaults", &body);
        if let Err(e) = unknown_when_truncated(&scan) {
            panic!("{}: {e}", scan.label());
        }
        for (from, to, clause) in [
            (
                "squash_draft_commits(read)?",
                "squash_draft_commits(read).ok().flatten()",
                "no `let list = squash_draft_commits(read)?`",
            ),
            (
                "let list = ",
                "let list: Option<Vec<String>> = ",
                "no `let list = squash_draft_commits(read)?`",
            ),
            (
                "squash_draft_commits(read)?;",
                "squash_draft_commits(read)? else { unreachable!() };",
                "no `let list = squash_draft_commits(read)?`",
            ),
            (
                "let known = list.is_some();",
                "let known = true;",
                "no `let known = list.is_some()`",
            ),
            (
                "let known = list.is_some();",
                "let known: bool = list.is_some();",
                "no `let known = list.is_some()`",
            ),
            ("(list, known)", "(list, true)", "no `(list, known)` tuple"),
            (
                "!name.is_empty() && known)",
                "!name.is_empty())",
                "no statement-ending `.filter(|name| !name.is_empty() && known)`",
            ),
            (
                "!name.is_empty() && known);",
                "!name.is_empty() && known).map(|n| n);",
                "no statement-ending `.filter(|name| !name.is_empty() && known)`",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{}: {from}", scan.label());
            let got = unknown_when_truncated(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{}: {from}", scan.label());
        }
    }

    #[tokio::test]
    async fn merge_message_defaults_answers_fast_forward_without_a_request() {
        let d = merge_message_defaults("C:/nonexistent", 1, "fast_forward")
            .await
            .unwrap();
        assert!(d.commits.is_empty());
        assert_eq!(
            d.reason,
            Some(crate::forge::NoMergeMessageReason::FastForward)
        );
        assert!(matches!(
            merge_message_defaults("C:/nonexistent", 1, "rebase").await,
            Err(AppError::InvalidArgument(_))
        ));
    }

    /// Bitbucket's own unknown-strategy text answers ahead of the slot rows, and the
    /// slot rows answer before credentials load.
    #[tokio::test]
    async fn merge_pr_refuses_strategy_then_slot_before_credentials() {
        let with_merge = || crate::forge::MergeMessages {
            squash: None,
            merge: Some(bb_msg("m", "")),
        };
        match merge_pr("C:/nonexistent", 1, "rebase", false, with_merge()).await {
            Err(AppError::InvalidArgument(t)) => {
                assert_eq!(t, "unsupported Bitbucket merge strategy: rebase")
            }
            other => panic!("{other:?}"),
        }
        match merge_pr("C:/nonexistent", 1, "fast_forward", false, with_merge()).await {
            Err(AppError::InvalidArgument(t)) => assert_eq!(
                t,
                "This merge method writes no commit of its own, so it can't take a commit message."
            ),
            other => panic!("{other:?}"),
        }
    }

    fn participants(json: &str) -> Vec<BbParticipant> {
        let page: BbPrParticipants = serde_json::from_str(json).unwrap();
        page.participants
    }

    #[test]
    fn approval_state_reflects_viewer_approval() {
        let ps = participants(
            r#"{"participants":[
                {"user":{"uuid":"{me}","nickname":"me"},"approved":true,"state":"approved"},
                {"user":{"uuid":"{other}","nickname":"other"},"approved":false,"state":null}
            ]}"#,
        );
        // Viewer matched by uuid; the viewer's approved_by entry is the passed login.
        let state = build_approval_state(&ps, "{me}", "me-login");
        assert!(state.viewer_has_approved);
        assert!(!state.viewer_requested_changes);
        assert_eq!(state.approved_by, vec!["me-login".to_string()]);
        assert_eq!(state.approvals_required, 0);
        assert_eq!(state.approvals_left, 0);
    }

    #[test]
    fn approval_state_matches_viewer_by_uuid_not_name() {
        // The viewer's nickname, username, and display_name are ALL different and the
        // participant object carries no username (Bitbucket privacy) — only uuid matching
        // works.
        let ps = participants(
            r#"{"participants":[
                {"user":{"uuid":"{viewer-uuid}","nickname":"nick","display_name":"Display Name"},
                 "approved":true,"state":"approved"},
                {"user":{"uuid":"{other-uuid}","nickname":"other"},"approved":true,"state":"approved"}
            ]}"#,
        );
        // viewer_uuid matches the first participant; viewer_login is the account
        // username (what status().login emits), distinct from nickname/display_name.
        let state = build_approval_state(&ps, "{viewer-uuid}", "myusername");
        assert!(state.viewer_has_approved);
        // The viewer's own entry uses the login string (reconciles with the optimistic
        // toggle); the OTHER approver keeps their human-readable nickname.
        assert_eq!(
            state.approved_by,
            vec!["myusername".to_string(), "other".to_string()]
        );
    }

    #[test]
    fn approval_state_reflects_another_reviewer_requested_changes() {
        let ps = participants(
            r#"{"participants":[
                {"user":{"uuid":"{me}","nickname":"me"},"approved":false,"state":null},
                {"user":{"uuid":"{rev}","nickname":"rev"},"approved":false,"state":"changes_requested"}
            ]}"#,
        );
        let state = build_approval_state(&ps, "{me}", "me-login");
        // The viewer neither approved nor requested changes.
        assert!(!state.viewer_has_approved);
        assert!(!state.viewer_requested_changes);
        assert!(state.approved_by.is_empty());
    }

    #[test]
    fn poll_pr_maps_state_short_sha_and_own_author_as_login() {
        // DECLINED collapses to CLOSED; the short (12-char) head hash rides through
        // as-is; the author is the VIEWER, so it emits the stored login (not nickname)
        // — that's how the hook suppresses a notification about the viewer's own PR.
        let json = r#"{
            "id": 12,
            "title": "My PR",
            "state": "DECLINED",
            "draft": false,
            "author": {"uuid": "{me}", "nickname": "me-nick"},
            "source": {"commit": {"hash": "abc123def456"}},
            "links": {"html": {"href": "https://bitbucket.org/w/r/pull-requests/12"}},
            "created_on": "2026-01-02T03:04:05.000000+00:00"
        }"#;
        let info = from_bb_poll_pr(serde_json::from_str(json).unwrap(), "{me}", "me-login");
        assert_eq!(info.number, 12);
        assert_eq!(info.state, "CLOSED");
        assert_eq!(info.url, "https://bitbucket.org/w/r/pull-requests/12");
        // Author == the viewer's login, so `pr.author === gh.login` matches → own PR.
        assert_eq!(info.author, "me-login");
        // The 12-char short sha is passed through untouched.
        assert_eq!(info.head_sha, "abc123def456");
        assert_eq!(info.review_decision, "");
        assert_eq!(info.checks_state, "");
        // `created_on` rides through as `created_at` for the missed-open catch-up.
        assert_eq!(info.created_at, "2026-01-02T03:04:05.000000+00:00");
    }

    #[test]
    fn poll_pr_other_author_uses_nickname() {
        // A PR by someone else: no username is available (Bitbucket privacy), so the
        // author falls back to the nickname — the hook then notifies (not the viewer).
        let json = r#"{
            "id": 3,
            "title": "Their PR",
            "state": "OPEN",
            "author": {"uuid": "{other}", "nickname": "other-nick"},
            "source": {"commit": {"hash": "000111222333"}}
        }"#;
        let info = from_bb_poll_pr(serde_json::from_str(json).unwrap(), "{me}", "me-login");
        assert_eq!(info.state, "OPEN");
        assert_eq!(info.author, "other-nick");
        assert_eq!(info.head_sha, "000111222333");
        // SUPERSEDED also collapses to CLOSED.
        assert_eq!(map_bb_pr_state("SUPERSEDED"), "CLOSED");
    }

    #[test]
    fn poll_pr_tolerates_missing_author_and_commit() {
        // A PR with no author object and no source commit must not sink the parse.
        let json = r#"{ "id": 9, "title": "t", "state": "MERGED" }"#;
        let info = from_bb_poll_pr(serde_json::from_str(json).unwrap(), "{me}", "me-login");
        assert_eq!(info.number, 9);
        assert_eq!(info.state, "MERGED");
        assert_eq!(info.author, "");
        assert_eq!(info.head_sha, "");
        // Absent `created_on` defaults to "" (the frontend fails closed on it).
        assert_eq!(info.created_at, "");
    }

    #[test]
    fn approval_state_reflects_viewer_requested_changes() {
        let ps = participants(
            r#"{"participants":[
                {"user":{"uuid":"{me}","nickname":"me"},"approved":false,"state":"changes_requested"}
            ]}"#,
        );
        let state = build_approval_state(&ps, "{me}", "me-login");
        assert!(!state.viewer_has_approved);
        assert!(state.viewer_requested_changes);
    }

    #[test]
    fn approval_state_empty_viewer_uuid_never_matches() {
        // Defensive: if the self /user probe failed (empty uuid), no participant is
        // mistaken for the viewer (an empty uuid must not match a missing uuid).
        let ps = participants(
            r#"{"participants":[
                {"user":{"nickname":"someone"},"approved":true,"state":"approved"}
            ]}"#,
        );
        let state = build_approval_state(&ps, "", "me-login");
        assert!(!state.viewer_has_approved);
        assert!(!state.viewer_requested_changes);
        // The approver is not the viewer, so their nickname (not the login) is used.
        assert_eq!(state.approved_by, vec!["someone".to_string()]);
    }

    #[test]
    fn completed_reviewers_maps_states_avatars_and_skips_commenters() {
        // approved → APPROVED (with avatar), changes_requested → CHANGES_REQUESTED,
        // null (a commenter) → skipped, unrecognized state → skipped.
        let ps = participants(
            r#"{"participants":[
                {"user":{"uuid":"{app}","display_name":"Approver",
                         "links":{"avatar":{"href":"https://avatars/app.png"}}},
                 "approved":true,"state":"approved"},
                {"user":{"uuid":"{cr}","nickname":"Reviewer"},
                 "approved":false,"state":"changes_requested"},
                {"user":{"uuid":"{c}","nickname":"Commenter"},"approved":false,"state":null},
                {"user":{"uuid":"{u}","nickname":"Unknown"},"approved":false,"state":"weird"}
            ]}"#,
        );
        let out = completed_reviewers_from(&ps);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].user.id, "{app}");
        assert_eq!(out[0].user.label, "Approver");
        assert_eq!(out[0].user.avatar_url, "https://avatars/app.png");
        assert!(!out[0].user.is_bot);
        assert_eq!(out[0].state, "APPROVED");
        assert_eq!(out[1].user.id, "{cr}");
        assert_eq!(out[1].user.label, "Reviewer");
        assert_eq!(out[1].state, "CHANGES_REQUESTED");
    }

    #[test]
    fn completed_reviewers_skips_participant_with_no_uuid() {
        // A participant with a verdict but no braced uuid can't round-trip, so it's
        // dropped rather than emitted with an empty id.
        let ps = participants(
            r#"{"participants":[
                {"user":{"nickname":"NoUuid"},"approved":true,"state":"approved"}
            ]}"#,
        );
        assert!(completed_reviewers_from(&ps).is_empty());
    }

    #[test]
    fn create_pr_maps_id_and_html_url_to_pr_ref() {
        let created: BbCreatedPr = serde_json::from_str(
            r#"{
                "id": 123,
                "title": "New feature",
                "links": {"html": {"href": "https://bitbucket.org/ws/repo/pull-requests/123"}}
            }"#,
        )
        .unwrap();
        let pr_ref = PrRef {
            number: created.id,
            url: html_href(&created.links),
        };
        assert_eq!(pr_ref.number, 123);
        assert_eq!(
            pr_ref.url,
            "https://bitbucket.org/ws/repo/pull-requests/123"
        );
    }

    #[test]
    fn duplicate_pr_number_matches_only_same_destination() {
        // `prs_for_branch` already constrains source==head + OPEN, so the fixtures here
        // are all open PRs from the same head; only the destination differs.
        let to_main = pr(r#"{"id":7,"title":"x","state":"OPEN",
            "source":{"branch":{"name":"feature/x"}},
            "destination":{"branch":{"name":"main"}}}"#);
        let to_develop = pr(r#"{"id":9,"title":"y","state":"OPEN",
            "source":{"branch":{"name":"feature/x"}},
            "destination":{"branch":{"name":"develop"}}}"#);
        // A PR into develop is not a duplicate of a create into main.
        assert_eq!(duplicate_pr_number(&[to_develop], "main"), None);
        // …but one already into main is.
        let list = vec![
            pr(r#"{"id":9,"title":"y","state":"OPEN",
                "source":{"branch":{"name":"feature/x"}},
                "destination":{"branch":{"name":"develop"}}}"#),
            to_main,
        ];
        assert_eq!(duplicate_pr_number(&list, "main"), Some(7));
        // Empty list → no duplicate.
        assert_eq!(duplicate_pr_number(&[], "main"), None);

        // A contributor's fork PR shares the source AND destination branch names but
        // is not yours — it must never block your own create.
        let from_fork = pr(r#"{"id":11,"title":"z","state":"OPEN",
            "source":{"branch":{"name":"feature/x"},"repository":{"full_name":"them/app"}},
            "destination":{"branch":{"name":"main"},"repository":{"full_name":"us/app"}}}"#);
        assert!(from_fork.cross_repository);
        assert_eq!(duplicate_pr_number(&[from_fork], "main"), None);
    }

    #[test]
    fn create_body_carries_source_destination_and_draft() {
        let body = build_create_body("main", "feature/x", "Title", "Body", true, &[]);
        assert_eq!(body["title"], "Title");
        assert_eq!(body["description"], "Body");
        assert_eq!(body["source"]["branch"]["name"], "feature/x");
        assert_eq!(body["destination"]["branch"]["name"], "main");
        assert_eq!(body["draft"], true);
        // Empty reviewers → the key is OMITTED (preserves the server's default-reviewer
        // auto-add; sending `[]` would suppress it).
        assert!(body.get("reviewers").is_none());
    }

    #[test]
    fn create_body_with_reviewers_maps_uuids() {
        let body = build_create_body(
            "main",
            "feature/x",
            "T",
            "B",
            false,
            &["{a}".to_string(), "{b}".to_string()],
        );
        let reviewers = body["reviewers"].as_array().unwrap();
        assert_eq!(reviewers.len(), 2);
        assert_eq!(reviewers[0]["uuid"], "{a}");
        assert_eq!(reviewers[1]["uuid"], "{b}");
    }

    #[test]
    fn edit_body_echoes_reviewers_alongside_title_and_description() {
        let body = build_edit_body(
            "T",
            "D",
            &["{uuid-1}".to_string(), "{uuid-2}".to_string()],
            None,
        );
        assert_eq!(body["title"], "T");
        assert_eq!(body["description"], "D");
        let reviewers = body["reviewers"].as_array().unwrap();
        assert_eq!(reviewers.len(), 2);
        assert_eq!(reviewers[0]["uuid"], "{uuid-1}");
        assert_eq!(reviewers[1]["uuid"], "{uuid-2}");
    }

    #[test]
    fn edit_body_with_no_reviewers_sends_empty_array_not_omitted() {
        let body = build_edit_body("T", "D", &[], None);
        // The reviewers key is present (an empty array), so we never accidentally omit
        // it — which would WIPE reviewers on a PR that had them.
        assert!(body["reviewers"].is_array());
        assert_eq!(body["reviewers"].as_array().unwrap().len(), 0);
    }

    /// `destination` rides the edit body only when retargeting: unlike `reviewers`,
    /// omitting it keeps the PR's current target branch.
    #[test]
    fn edit_body_carries_destination_only_when_retargeting() {
        let plain = build_edit_body("T", "D", &[], None);
        assert!(plain.get("destination").is_none());

        let retarget = build_edit_body("T", "D", &[], Some("main"));
        assert_eq!(retarget["destination"]["branch"]["name"], "main");
        // Every other field is untouched by the retarget.
        assert_eq!(retarget["title"], plain["title"]);
        assert_eq!(retarget["description"], plain["description"]);
        assert_eq!(retarget["reviewers"], plain["reviewers"]);
    }

    #[test]
    fn trigger_body_with_variables_adds_sorted_variables_array() {
        let mut inputs = std::collections::HashMap::new();
        inputs.insert("DEPLOY_ENV".to_string(), "staging".to_string());
        inputs.insert("VERSION".to_string(), "1.2.3".to_string());
        let body = build_trigger_body("main", "branch", "", &inputs);
        assert_eq!(body["target"]["type"], "pipeline_ref_target");
        assert_eq!(body["target"]["ref_type"], "branch");
        assert_eq!(body["target"]["ref_name"], "main");
        let vars = body["variables"].as_array().unwrap();
        assert_eq!(vars.len(), 2);
        // Sorted by key for determinism.
        assert_eq!(vars[0]["key"], "DEPLOY_ENV");
        assert_eq!(vars[0]["value"], "staging");
        assert_eq!(vars[1]["key"], "VERSION");
        assert_eq!(vars[1]["value"], "1.2.3");
        // No custom selector when workflow is empty.
        assert!(body["target"].get("selector").is_none());
    }

    #[test]
    fn trigger_body_without_variables_omits_the_array() {
        let body = build_trigger_body("dev", "branch", "", &std::collections::HashMap::new());
        assert_eq!(body["target"]["ref_name"], "dev");
        // No `variables` key at all when inputs are empty.
        assert!(body.get("variables").is_none());
        // No selector either (default pipeline).
        assert!(body["target"].get("selector").is_none());
    }

    #[test]
    fn trigger_body_with_tag_ref_type_sets_tag_target() {
        // A tag dispatch must carry `ref_type:"tag"` (the dialog's ref field is
        // free-text "Branch or tag", so the backend detects the type).
        let body = build_trigger_body("v1.2.3", "tag", "", &std::collections::HashMap::new());
        assert_eq!(body["target"]["ref_type"], "tag");
        assert_eq!(body["target"]["ref_name"], "v1.2.3");
    }

    #[test]
    fn trigger_body_with_workflow_adds_custom_selector_inside_target() {
        let body = build_trigger_body(
            "main",
            "branch",
            "w4-smoke",
            &std::collections::HashMap::new(),
        );
        assert_eq!(body["target"]["ref_name"], "main");
        assert_eq!(body["target"]["selector"]["type"], "custom");
        assert_eq!(body["target"]["selector"]["pattern"], "w4-smoke");
        // No variables when inputs are empty.
        assert!(body.get("variables").is_none());
    }

    #[test]
    fn trigger_body_selector_and_variables_combine() {
        let mut inputs = std::collections::HashMap::new();
        inputs.insert("W4_VAR".to_string(), "on".to_string());
        let body = build_trigger_body("dev", "branch", "w4-second", &inputs);
        assert_eq!(body["target"]["selector"]["pattern"], "w4-second");
        let vars = body["variables"].as_array().unwrap();
        assert_eq!(vars.len(), 1);
        assert_eq!(vars[0]["key"], "W4_VAR");
        assert_eq!(vars[0]["value"], "on");
    }

    // ── Custom-pipeline-name parser ─────────────────────────────────────────────

    #[test]
    fn custom_pipelines_parse_the_live_validated_yml() {
        let yml = "\
pipelines:
  custom:
    w4-smoke:
      - step:
          name: Smoke
          script:
            - echo \"w4 smoke $W4_VAR\"
    w4-second:
      - step:
          script:
            - echo second
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["w4-smoke".to_string(), "w4-second".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_strip_quotes_from_keys() {
        let yml = "\
pipelines:
  custom:
    \"quoted-one\":
      - step:
          script:
            - echo a
    'quoted-two':
      - step:
          script:
            - echo b
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["quoted-one".to_string(), "quoted-two".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_ignore_comments_full_line_and_trailing() {
        let yml = "\
# top comment
pipelines:
  # a comment inside pipelines
  custom:
    deploy:  # trailing comment on the key
      - step:
          script:
            - echo deploy

    # another comment
    smoke:
      - step:
          script:
            - echo smoke
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["deploy".to_string(), "smoke".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_tolerate_trailing_comment_on_pipelines_key() {
        // A trailing comment on `pipelines:` must not read as an inline flow value and
        // bail — the custom names still parse.
        let yml = "\
pipelines:  # ci config
  custom:
    w4-smoke:
      - step:
          script:
            - echo smoke
    w4-second:
      - step:
          script:
            - echo second
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["w4-smoke".to_string(), "w4-second".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_handle_four_space_indent() {
        // Indent width is measured from the first child, not assumed to be 2.
        let yml = "\
pipelines:
    custom:
        alpha:
            - step:
                  script:
                      - echo alpha
        beta:
            - step:
                  script:
                      - echo beta
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["alpha".to_string(), "beta".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_missing_custom_section_is_empty() {
        // A default-only pipelines block (no custom:).
        let yml = "\
pipelines:
  default:
    - step:
        script:
          - echo hi
  branches:
    main:
      - step:
          script:
            - echo main
";
        assert!(parse_custom_pipeline_names(yml).is_empty());
    }

    #[test]
    fn custom_pipelines_empty_input_is_empty() {
        assert!(parse_custom_pipeline_names("").is_empty());
        assert!(parse_custom_pipeline_names("   \n\n# just a comment\n").is_empty());
    }

    #[test]
    fn custom_pipelines_inline_flow_custom_bails() {
        // A flow-style custom mapping we can't confidently read → vec![].
        let yml = "\
pipelines:
  custom: { w4-smoke: [] }
";
        assert!(parse_custom_pipeline_names(yml).is_empty());
    }

    #[test]
    fn custom_pipelines_do_not_collect_grandchildren() {
        // Deeper keys (step, name, script) under a pipeline name must NOT be collected;
        // only the immediate custom children (the pipeline names).
        let yml = "\
pipelines:
  custom:
    only-one:
      - step:
          name: A step named like a pipeline
          deployment: production
          script:
            - echo one
";
        assert_eq!(
            parse_custom_pipeline_names(yml),
            vec!["only-one".to_string()]
        );
    }

    #[test]
    fn custom_pipelines_bail_on_tab_indentation() {
        // Tabs in indentation make levels ambiguous → bail to vec![].
        let yml = "pipelines:\n\tcustom:\n\t\ta-pipe:\n\t\t\t- step:\n";
        assert!(parse_custom_pipeline_names(yml).is_empty());
    }

    #[test]
    fn custom_pipelines_stop_at_sibling_top_level_key() {
        // A top-level key after pipelines (e.g. `definitions:`) ends the custom block.
        let yml = "\
pipelines:
  custom:
    one:
      - step:
          script:
            - echo one
definitions:
  caches:
    node: node_modules
";
        assert_eq!(parse_custom_pipeline_names(yml), vec!["one".to_string()]);
    }

    // ── PR tasks ────────────────────────────────────────────────────────────────

    #[test]
    fn from_bb_task_maps_ids_as_strings_and_prefers_display_name() {
        let raw: BbTask = serde_json::from_str(
            r#"{
                "id": 67881206,
                "state": "RESOLVED",
                "content": {"raw": "fix the thing", "html": "<p>fix</p>"},
                "creator": {"uuid": "{c}", "display_name": "Cre Ator", "nickname": "cre"},
                "created_on": "2026-07-04T00:00:00Z",
                "resolved_by": {"uuid": "{r}", "nickname": "resolver"},
                "comment": {"id": 42, "links": {}},
                "links": {"html": {"href": "https://bitbucket.org/x/tasks/1"}}
            }"#,
        )
        .unwrap();
        let t = from_bb_task(raw);
        // Numeric ids serialize as Strings (u64-precision rule).
        assert_eq!(t.id, "67881206");
        assert_eq!(t.comment_id.as_deref(), Some("42"));
        assert_eq!(t.state, "RESOLVED");
        assert_eq!(t.text, "fix the thing");
        // Creator prefers display_name; resolver falls back to nickname (no display_name).
        assert_eq!(t.creator, "Cre Ator");
        assert_eq!(t.resolved_by.as_deref(), Some("resolver"));
        assert_eq!(t.url, "https://bitbucket.org/x/tasks/1");
    }

    /// A created task is acted on by id, so an accepted reply without one is the hedge.
    #[test]
    fn a_created_task_without_an_id_may_already_exist() {
        let raw: BbTask = serde_json::from_str("{}").unwrap();
        let e = created_task(raw)
            .err()
            .expect("an id-less task is the hedge");
        assert!(matches!(e, AppError::Bitbucket(_)), "{e:?}");
        assert_eq!(
            e.to_string(),
            "Bitbucket accepted the request but its reply couldn't be read, so the task may already exist. Check before creating it again."
        );
        let raw: BbTask = serde_json::from_str(r#"{"id": 9}"#).unwrap();
        assert_eq!(created_task(raw).unwrap().id, "9");
        let src = include_str!("bitbucket.rs");
        let body = crate::github::repo_meta::tests::wiring_body(src, "pr_task_create");
        // The label pins the reply as the task's, whatever helper posts it.
        // A labelled call read by token shape panics on its `chain()` read (none today),
        // failing closed.
        fn hedged(scan: &Scan) -> Result<(), String> {
            let Some(post) = labelled_call(scan, "task") else {
                return Err("no call labelled `\"task\"`".into());
            };
            if post.chain_names() != ["await", "?"] || !ends_statement(&post.chain()[1]) {
                return Err("the `\"task\"` call is not `.await?` ending its statement".into());
            }
            if !scan
                .calls("created_task")
                .iter()
                .any(|c| c.args_are(&["created"]))
            {
                return Err("no `created_task(created)`".into());
            }
            Ok(())
        }
        let scan = Scan::body("bitbucket.rs: pr_task_create", &body);
        if let Err(e) = hedged(&scan) {
            panic!("{}: {e}", scan.label());
        }
        for (from, to, clause) in [
            ("\"task\")", "\"tasks\")", "no call labelled `\"task\"`"),
            (
                "\"task\").await?;",
                "\"task\").await;",
                "the `\"task\"` call is not `.await?` ending its statement",
            ),
            (
                "\"task\").await?;",
                "\"task\").await? else { return Err(x) };",
                "the `\"task\"` call is not `.await?` ending its statement",
            ),
            (
                "created_task(created)",
                "Ok(created)",
                "no `created_task(created)`",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{}: {from}", scan.label());
            let got = hedged(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{}: {from}", scan.label());
        }
        let mutant = parenthesised(
            scan.label(),
            &body,
            "http::bb_post_json(",
            "\"task\").await?;",
        );
        assert_eq!(
            hedged(&Scan::body(scan.label(), &mutant)),
            Err("the `\"task\"` call is not `.await?` ending its statement".to_string()),
            "{}: a parenthesised post",
            scan.label()
        );
    }

    /// A fork is polled and opened by its `full_name`, so an accepted reply without
    /// one (an empty body included) is the hedge.
    #[test]
    fn a_fork_reply_without_a_full_name_may_already_exist() {
        let hedge = "Bitbucket accepted the request but its reply couldn't be read, so the fork may already exist. Check before creating it again.";
        let full: serde_json::Value = http::bb_created_reply(
            201,
            r#"{"full_name":"me/app","links":{"clone":[{"name":"https","href":"https://bitbucket.org/me/app.git"}],"html":{"href":"https://bitbucket.org/me/app"}}}"#,
            "fork",
        )
        .unwrap();
        let fork = forked_repo(&full).unwrap();
        assert_eq!(fork.full_name, "me/app");
        assert_eq!(fork.clone_url, "https://bitbucket.org/me/app.git");
        assert_eq!(
            fork.web_url.as_deref(),
            Some("https://bitbucket.org/me/app")
        );
        assert!(!fork.ready);
        for body in ["", r#"{"links":{}}"#, r#"{"full_name":""}"#] {
            let reply: serde_json::Value = http::bb_created_reply(201, body, "fork").unwrap();
            let e = forked_repo(&reply).err().expect(body);
            assert!(matches!(e, AppError::Bitbucket(_)), "{body}: {e:?}");
            assert_eq!(e.to_string(), hedge, "{body}");
        }
        let src = include_str!("bitbucket.rs");
        let body = crate::github::repo_meta::tests::wiring_body(src, "fork_repo");
        // The label pins the reply as the fork's, whatever helper posts it.
        // A labelled call, or a `forked_repo(&reply)` call, read by token shape panics on its
        // `chain()` read (none today), failing closed.
        fn hedged(scan: &Scan) -> Result<(), String> {
            let Some(post) = labelled_call(scan, "fork") else {
                return Err("no call labelled `\"fork\"`".into());
            };
            if post.chain_names() != ["await", "?"] || !ends_statement(&post.chain()[1]) {
                return Err("the `\"fork\"` call is not `.await?` ending its statement".into());
            }
            if !scan.calls("forked_repo").iter().any(|c| {
                c.args_are(&["&reply"]) && c.chain_names().first().is_some_and(|n| n == "?")
            }) {
                return Err("no `forked_repo(&reply)?`".into());
            }
            Ok(())
        }
        let scan = Scan::body("bitbucket.rs: fork_repo", &body);
        if let Err(e) = hedged(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let awaited = "the `\"fork\"` call is not `.await?` ending its statement";
        for (from, to, clause) in [
            ("\"fork\")", "\"forks\")", "no call labelled `\"fork\"`"),
            ("\"fork\").await?;", "\"fork\").await;", awaited),
            (
                "forked_repo(&reply)?",
                "forked_repo(&reply).ok()",
                "no `forked_repo(&reply)?`",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{}: {from}", scan.label());
            let got = hedged(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{}: {from}", scan.label());
        }
        let mutant = parenthesised(
            scan.label(),
            &body,
            "http::bb_post_json(",
            "\"fork\").await?;",
        );
        assert_eq!(
            hedged(&Scan::body(scan.label(), &mutant)),
            Err(awaited.to_string()),
            "{}: a parenthesised post",
            scan.label()
        );
    }

    #[test]
    fn from_bb_task_tolerates_missing_optional_fields() {
        let raw: BbTask = serde_json::from_str(r#"{"id": 5, "state": "UNRESOLVED"}"#).unwrap();
        let t = from_bb_task(raw);
        assert_eq!(t.id, "5");
        assert_eq!(t.text, "");
        assert_eq!(t.creator, "");
        assert!(t.resolved_by.is_none());
        assert!(t.comment_id.is_none());
        assert_eq!(t.url, "");
    }

    #[test]
    fn parse_task_id_rejects_non_numeric() {
        assert_eq!(parse_task_id("42").unwrap(), 42);
        assert!(matches!(
            parse_task_id("nope"),
            Err(AppError::InvalidArgument(_))
        ));
    }

    // ── Environments ────────────────────────────────────────────────────────────

    #[test]
    fn from_bb_environment_maps_type_and_admin_only() {
        let raw: BbRawEnvironment = serde_json::from_str(
            r#"{
                "uuid": "{e1}",
                "name": "Production",
                "environment_type": {"name": "Production", "rank": 2},
                "rank": 2,
                "hidden": true,
                "restrictions": {"admin_only": true}
            }"#,
        )
        .unwrap();
        let e = from_bb_environment(raw);
        assert_eq!(e.uuid, "{e1}");
        assert_eq!(e.name, "Production");
        assert_eq!(e.environment_type, "Production");
        assert_eq!(e.rank, 2);
        assert!(e.hidden);
        assert!(e.admin_only);
    }

    #[test]
    fn from_bb_environment_defaults_when_fields_missing() {
        let raw: BbRawEnvironment =
            serde_json::from_str(r#"{"uuid": "{e2}", "name": "Test"}"#).unwrap();
        let e = from_bb_environment(raw);
        assert_eq!(e.environment_type, "");
        assert_eq!(e.rank, 0);
        assert!(!e.hidden);
        // admin_only defaults to false when restrictions is absent.
        assert!(!e.admin_only);
    }

    #[test]
    fn draft_body_flips_state_and_echoes_reviewers() {
        let body = build_draft_body(true, &["{uuid-1}".to_string()]);
        assert_eq!(body["draft"], true);
        assert_eq!(body["reviewers"][0]["uuid"], "{uuid-1}");
        // Ready direction, no reviewers: the key is still PRESENT (empty array) —
        // omitting it would wipe reviewers on a PR that had them.
        let body = build_draft_body(false, &[]);
        assert_eq!(body["draft"], false);
        assert!(body["reviewers"].is_array());
        assert_eq!(body["reviewers"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn reviewers_body_maps_uuids_and_carries_nothing_else() {
        let body = build_reviewers_body(&["{a}".to_string(), "{b}".to_string()]);
        let reviewers = body["reviewers"].as_array().unwrap();
        assert_eq!(reviewers.len(), 2);
        assert_eq!(reviewers[0]["uuid"], "{a}");
        assert_eq!(reviewers[1]["uuid"], "{b}");
        // Only the reviewers field rides — title/description omitted are preserved
        // by Bitbucket's partial-update semantics (validated live).
        assert_eq!(body.as_object().unwrap().len(), 1);
    }

    #[test]
    fn reviewer_candidates_drop_author_and_uuidless_and_sort_by_label() {
        let members: Vec<BbUser> = serde_json::from_str(
            r#"[
                {"uuid":"{zed}","display_name":"Zed"},
                {"uuid":"{author}","display_name":"The Author"},
                {"display_name":"No Uuid"},
                {"uuid":"{amy}","nickname":"amy"},
                {"uuid":"{bob}","display_name":"bob"}
            ]"#,
        )
        .unwrap();
        let out = reviewer_candidates_from(members, "{author}", false).users;
        // Author + uuid-less dropped; case-insensitive label sort; label falls back
        // to nickname when display_name is absent.
        let labels: Vec<&str> = out.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["amy", "bob", "Zed"]);
        assert_eq!(out[0].id, "{amy}");
    }

    #[test]
    fn forge_user_list_workspace_members_url_carries_pagelen_and_next() {
        let url = workspace_members_url("ws");
        assert!(url.starts_with("workspaces/ws/members?"));
        assert!(url.contains(&format!("pagelen={BB_MEMBER_PAGE_SIZE}&")));
        assert!(url.contains("pagelen=100&"));
        let fields = url.split("fields=").nth(1).expect("fields selector");
        assert!(fields.split(',').any(|f| f == "next"), "{fields}");
    }

    #[test]
    fn forge_user_list_bitbucket_candidates_carry_the_walk_flag_and_ceiling() {
        let members = || -> Vec<BbUser> {
            serde_json::from_str(r#"[{"uuid":"{amy}","display_name":"amy"}]"#).unwrap()
        };
        let cut = reviewer_candidates_from(members(), "", true);
        assert!(cut.truncated);
        assert_eq!(cut.ceiling, BB_MAX_PAGES * BB_MEMBER_PAGE_SIZE);
        assert_eq!(cut.ceiling, 500);
        let whole = reviewer_candidates_from(members(), "", false);
        assert!(!whole.truncated);
        assert_eq!(whole.ceiling, 500);
    }

    /// Walks canned member pages of `sizes[n]` users, each page but the last linking the
    /// next, on a fake clock that each fetch moves `step` seconds. Returns the walk and
    /// how many pages it asked for.
    async fn walk_canned_workspace(
        sizes: &[usize],
        step: u64,
    ) -> (AppResult<(Vec<BbUser>, bool)>, usize) {
        let base = std::time::Instant::now();
        let elapsed = std::cell::Cell::new(0u64);
        let requested = std::cell::Cell::new(0usize);
        let out = walk_workspace_members(
            format!("{BB_API_BASE}m?page=1"),
            || base + std::time::Duration::from_secs(elapsed.get()),
            |url: String| {
                let page: usize = url
                    .rsplit('=')
                    .next()
                    .and_then(|n| n.parse().ok())
                    .expect("page");
                requested.set(requested.get() + 1);
                elapsed.set(elapsed.get() + step);
                let rows = sizes.get(page - 1).copied().unwrap_or(0);
                let next =
                    (page < sizes.len()).then(|| format!("{BB_API_BASE}m?page={}", page + 1));
                async move {
                    let values = (0..rows)
                        .map(|i| BbMembership {
                            user: serde_json::from_value(
                                serde_json::json!({ "uuid": format!("p{page}u{i}") }),
                            )
                            .ok(),
                        })
                        .collect();
                    Ok(BbPage {
                        values,
                        next,
                        size: None,
                    })
                }
            },
        )
        .await;
        (out, requested.get())
    }

    #[tokio::test]
    async fn forge_user_list_bitbucket_walk_carries_its_flag_to_the_members() {
        // A next link left unread at the page bound reads cut.
        let (out, requested) = walk_canned_workspace(&[100; 6], 0).await;
        let (users, truncated) = out.expect("walks");
        assert_eq!(
            (users.len(), truncated, requested),
            (500, true, BB_MAX_PAGES)
        );

        let (out, requested) = walk_canned_workspace(&[100, 3], 0).await;
        let (users, truncated) = out.expect("walks");
        assert_eq!((users.len(), truncated, requested), (103, false, 2));
    }

    #[tokio::test]
    async fn forge_user_list_bitbucket_walk_fails_once_its_budget_is_spent() {
        // Pages start at 0s and 70s inside the 120s budget; the third would start at 140s.
        let (out, requested) = walk_canned_workspace(&[100; 6], 70).await;
        let Err(error) = out else {
            panic!("a spent budget fails the read");
        };
        let message = error.to_string();
        assert!(
            message.ends_with(crate::forge::http::TRANSPORT_TIMED_OUT),
            "{message}"
        );
        assert_eq!(requested, 2, "no page starts after the budget is spent");

        // The first page always runs, however long it takes.
        let (out, requested) = walk_canned_workspace(&[3], 500).await;
        assert_eq!(out.expect("walks").0.len(), 3);
        assert_eq!(requested, 1);
    }

    #[test]
    fn pr_reviewers_deserialize_from_the_reviewers_field() {
        let parsed: BbPr = serde_json::from_str(
            r#"{"id":4,"title":"t","state":"OPEN",
                "reviewers":[{"uuid":"{r1}","display_name":"Rev One"}]}"#,
        )
        .unwrap();
        assert_eq!(parsed.reviewers.len(), 1);
        assert_eq!(parsed.reviewers[0].uuid.as_deref(), Some("{r1}"));
        assert_eq!(user_login(&parsed.reviewers[0]), "Rev One");
    }

    // ── Publish + repo management unit tests ────────────────────────────────────

    #[test]
    fn publish_body_omits_empty_description_and_website() {
        let body = build_publish_body(true, "", "");
        assert_eq!(body["scm"], "git");
        assert_eq!(body["is_private"], true);
        assert!(body.get("description").is_none());
        assert!(body.get("website").is_none());

        let body = build_publish_body(false, "A repo", "https://x.dev");
        assert_eq!(body["is_private"], false);
        assert_eq!(body["description"], "A repo");
        assert_eq!(body["website"], "https://x.dev");
    }

    #[test]
    fn a_created_repository_that_wont_parse_leads_with_the_was_created_fact() {
        let url = "https://bitbucket.org/acme/demo";
        let Err(AppError::Bitbucket(message)) = parse_created_repo(200, "<html>proxy</html>", url)
        else {
            panic!("an unparseable 2xx body must be an error");
        };
        let mut lines = message.lines();
        // The toast headline is line one alone (`firstMeaningfulLine`,
        // `src/lib/error-summary.ts`), so the created fact has to ride it.
        let first = lines.next().unwrap_or_default();
        assert!(first.contains("WAS created"), "first line: {first}");
        assert!(first.contains(url), "first line: {first}");
        assert!(lines.next().is_some_and(|l| l.contains("could not parse")));

        // A refused create made nothing, so this arm must never claim otherwise.
        let Err(AppError::Bitbucket(rejected)) = parse_created_repo(
            400,
            r#"{"type":"error","error":{"message":"Repository with this Slug already exists."}}"#,
            url,
        ) else {
            panic!("a non-2xx create must be an error");
        };
        assert!(
            !rejected.to_ascii_lowercase().contains("was created"),
            "rejected create: {rejected}"
        );
        assert_eq!(rejected, "Repository with this Slug already exists.");
    }

    #[tokio::test]
    async fn created_repo_response_preserves_non_success_body_read_errors() {
        let url = "https://bitbucket.org/acme/demo";
        for status in [199, 300, 400, 403, 500] {
            let (_, _, body) = http::incomplete_body_split(false, false).await;
            let body_error = body.unwrap_err();
            let expected = body_error.to_string();
            let Err(AppError::Bitbucket(message)) =
                created_repo_response(status, Err(body_error), url)
            else {
                panic!("a non-2xx body-read failure must stay an error");
            };
            let (headline, detail) = message.split_once('\n').unwrap();
            assert_eq!(
                headline,
                format!(
                    "Bitbucket rejected the repository create (HTTP {status}) and the response couldn't be read."
                )
            );
            assert_eq!(detail, expected);
            assert!(!message.contains("WAS created"), "{message}");
        }
    }

    #[tokio::test]
    async fn created_repo_response_discloses_creation_and_preserves_body_read_detail() {
        let url = "https://bitbucket.org/acme/demo";
        for (timeout, reset, marker) in [
            (false, false, None),
            (true, false, Some(": request timed out")),
            (false, true, Some(": connection failed")),
        ] {
            let (status, _, body) = http::incomplete_body_split(timeout, reset).await;
            assert_eq!(status, 200);
            let body_error = body.unwrap_err();
            let expected = body_error.to_string();
            let Err(AppError::Bitbucket(message)) =
                created_repo_response(status, Err(body_error), url)
            else {
                panic!("a created repository with an unreadable body must be disclosed");
            };
            let (first, detail) = message.split_once('\n').unwrap();
            assert_eq!(
                first,
                format!(
                    "The repository WAS created at {url} — add it as a remote and push manually, \
                     or delete it there and retry."
                )
            );
            assert_eq!(detail, expected);
            if let Some(marker) = marker {
                assert!(detail.ends_with(marker), "{detail}");
            }
        }
    }

    #[test]
    fn created_repo_push_error_keeps_transport_detail_below_the_disclosure() {
        let url = "https://bitbucket.org/acme/demo";
        let stderr = "Could not resolve host: bitbucket.org";
        let error = AppError::Git {
            code: 128,
            stderr: stderr.into(),
        };
        let message = created_repo_push_error(url, error).to_string();
        let (headline, detail) = message.split_once('\n').unwrap();
        assert_eq!(
            headline,
            format!(
                "The repository WAS created at {url} and origin points at it — retry the push."
            )
        );
        assert!(headline.contains("WAS created"));
        assert!(!headline.contains("Could not resolve host"));
        assert_eq!(detail, stderr);
    }

    #[test]
    fn created_repo_push_error_discloses_refusals_without_retry_advice() {
        let url = "https://bitbucket.org/acme/demo";
        let lead = format!(
            "Publishing didn't finish, but the repository WAS created at {url} and origin points at it."
        );
        for refusal in [
            AppError::BranchKeptLocal {
                branch: "feat/x".into(),
            },
            AppError::BranchIsAgentSession {
                branch: "gd/session/x".into(),
            },
            AppError::PushRemoteIsMirror {
                remote: "origin".into(),
            },
        ] {
            let own = refusal.to_string();
            let AppError::Bitbucket(message) = created_repo_push_error(url, refusal) else {
                panic!("{own}: a refusal after the create is disclosed as bitbucket");
            };
            let lines: Vec<&str> = message.lines().collect();
            assert_eq!(lines, [lead.as_str(), own.as_str()], "{own}");
            assert!(lines[0].contains("WAS created"));
            for absent in ["push manually", "retry", "\u{2014}"] {
                assert!(!lines[0].contains(absent), "{absent}: {message}");
            }
        }
    }

    /// `publish_repo`'s local guards precede its first network or keyring call, pinned
    /// by source: no test may run it (the credential read and the create POST follow the
    /// origin check). The mutation controls run on the carved text.
    #[test]
    fn bitbucket_publish_guards_precede_the_network_existing_origin() {
        // The first network or keyring call: the three calls in reach, and any node or code
        // identifier whose path holds `bb_send_request` (a call, a method, a macro, a value or a
        // `use` under a longer name).
        // The origin check fails open when the outermost `;`-ended statement holding it discards
        // the refusal.
        // An origin check `refuse_existing_origin(repo_path)` read by token shape panics on its
        // `chain()` read (none today), failing closed.
        fn guards_precede(scan: &Scan) -> Result<(), String> {
            let firsts = [
                scan.reach("load_credentials").first(),
                scan.nodes()
                    .filter(|n| n.path().contains("bb_send_request"))
                    .first(),
                scan.reach("seed_git_credential").first(),
                scan.reach("run_git_mutating_with_creds_for_branch").first(),
            ];
            let send = scan.idents("bb_send_request").first().map(|r| r.start);
            let Some(network) = firsts
                .iter()
                .flatten()
                .map(|n| n.at().start)
                .chain(send)
                .min()
            else {
                return Err("no network or keyring call".into());
            };
            let Some(branch) = scan.calls("publish_branch").first() else {
                return Err("no `publish_branch` call".into());
            };
            let Some(origin) = scan.calls("refuse_existing_origin").iter().find(|c| {
                c.args_are(&["repo_path"])
                    && c.chain_names() == ["await", "?"]
                    && expression_statement(&c.chain()[1])
            }) else {
                return Err("no `refuse_existing_origin(repo_path).await?;` statement".into());
            };
            if !body_statement(scan, &origin.chain()[1]) {
                return Err("the origin check is not a statement of the fn body".into());
            }
            if branch.at().start >= network {
                return Err("`publish_branch` does not start before the network".into());
            }
            if origin.at().start >= network {
                return Err("the origin check does not start before the network".into());
            }
            let statements = scan
                .nodes()
                .filter(|n| matches!(n.kind(), Kind::Stmt | Kind::Local) && n.has_semi());
            let fail_open = scan.reach("refuse_existing_origin").iter().any(|r| {
                statements
                    .iter()
                    .find(|s| s.at().start <= r.at().start && r.at().end <= s.at().end)
                    .is_some_and(|s| {
                        !scan.reach("unwrap_or").in_range(s.at()).is_empty()
                            || !scan.methods("ok").in_range(s.at()).is_empty()
                    })
            });
            if fail_open {
                return Err("an origin check discards its refusal".into());
            }
            if scan.lits().iter().any(|l| l.value() == Some("get-url")) {
                return Err("an inline `get-url` origin read".into());
            }
            Ok(())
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
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("bitbucket.rs"),
            "publish_repo",
        );
        let scan = Scan::body("bitbucket.rs: publish_repo", &body);
        if let Err(e) = guards_precede(&scan) {
            panic!("{}: {e}", scan.label());
        }
        const ORIGIN: &str = "crate::git::remote::refuse_existing_origin(repo_path).await?;";
        let first = scan.stmts().expect_first().at().start;
        let mutants = [
            (
                "origin check under a condition",
                {
                    let o = scan
                        .reach("refuse_existing_origin")
                        .expect_one()
                        .stmt()
                        .unwrap()
                        .at();
                    format!(
                        "{}if private {{ {} }}{}",
                        &body[..o.start],
                        &body[o.clone()],
                        &body[o.end..]
                    )
                },
                "the origin check is not a statement of the fn body",
            ),
            (
                "origin check deleted",
                without(&body, "refuse_existing_origin("),
                "no `refuse_existing_origin(repo_path).await?;` statement",
            ),
            (
                "origin check after load_credentials",
                moved_after(&body, "refuse_existing_origin(", "load_credentials("),
                "the origin check does not start before the network",
            ),
            (
                "publish_branch deleted",
                without(&body, "publish_branch("),
                "no `publish_branch` call",
            ),
            (
                "a fail-open twin",
                body.replacen(
                    ORIGIN,
                    &format!(
                        "let _ = {}.ok();\n    {ORIGIN}",
                        ORIGIN.trim_end_matches("?;")
                    ),
                    1,
                ),
                "an origin check discards its refusal",
            ),
            (
                "an inline origin read",
                spliced(&body, first..first, "let _ = [\"get-url\"];\n    "),
                "an inline `get-url` origin read",
            ),
            (
                "a bound origin check",
                body.replacen(ORIGIN, &format!("let _ = {ORIGIN}"), 1),
                "no `refuse_existing_origin(repo_path).await?;` statement",
            ),
            (
                "an unwrap_or twin",
                body.replacen(
                    ORIGIN,
                    &format!(
                        "let _ = {}.unwrap_or(());\n    {ORIGIN}",
                        ORIGIN.trim_end_matches("?;")
                    ),
                    1,
                ),
                "an origin check discards its refusal",
            ),
            (
                "a twin discarding a block's refusal",
                body.replacen(
                    ORIGIN,
                    &format!(
                        "let _ = async {{ {} }}.await.ok();\n    {ORIGIN}",
                        ORIGIN.trim_end_matches("?;")
                    ),
                    1,
                ),
                "an origin check discards its refusal",
            ),
            (
                "publish_branch after load_credentials",
                moved_after(&body, "publish_branch(", "load_credentials("),
                "`publish_branch` does not start before the network",
            ),
            (
                "a send named ahead of the origin check",
                body.replacen(
                    "publish_branch(repo_path).await?;",
                    "publish_branch(repo_path).await?;\n    use crate::forge::http::bb_send_request_split;",
                    1,
                ),
                "the origin check does not start before the network",
            ),
            (
                "every network and keyring call renamed away",
                [
                    "load_credentials",
                    "bb_send_request",
                    "seed_git_credential",
                    "run_git_mutating_with_creds_for_branch",
                ]
                .iter()
                .fold(body.clone(), |text, name| text.replace(name, "offline_step")),
                "no network or keyring call",
            ),
        ];
        for (what, mutant, clause) in mutants {
            assert_ne!(mutant, body, "{}: {what}", scan.label());
            let got = guards_precede(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause.to_string()), "{}: {what}", scan.label());
        }
    }

    #[test]
    fn created_repo_response_parses_readable_bodies_as_before() {
        let url = "https://bitbucket.org/acme/demo";
        let body = r#"{"slug":"demo","links":{"html":{"href":"https://bitbucket.org/acme/demo"}}}"#;
        let created = created_repo_response(201, Ok(body.into()), url).unwrap();
        assert_eq!(created.slug, "demo");
        assert_eq!(html_href(&created.links), url);

        for (status, body) in [(200, "<html>proxy</html>"), (400, "rejected")] {
            let expected = parse_created_repo(status, body, url).err().unwrap();
            let actual = created_repo_response(status, Ok(body.into()), url)
                .err()
                .unwrap();
            assert_eq!(actual.to_string(), expected.to_string());
        }
    }

    #[test]
    fn created_pr_ref_reads_a_reply_or_gives_number_unknown() {
        let link = "https://bitbucket.org/w/r/pull-requests/12";
        let full = format!(r#"{{"id":12,"links":{{"html":{{"href":"{link}"}}}}}}"#);
        let got = created_pr_ref(&full).unwrap();
        assert_eq!((got.number, got.url.as_str()), (12, link));
        for body in ["{}", "", "null", "[]", "\"x\"", r#"{"id":"12"}"#] {
            let got = created_pr_ref(body).unwrap();
            assert_eq!((got.number, got.url.as_str()), (0, ""), "{body:?}");
        }
        let hedge = "The branch was pushed. Bitbucket accepted the request but its reply couldn't be read, so the pull request may already exist. Check before creating it again.";
        for body in ["<html>", "{\"id\":12,\"links\":{\"ht"] {
            let got = created_pr_ref(body).map(|_| ()).map_err(|e| e.to_string());
            assert_eq!(got, Err(hedge.to_string()), "{body:?}");
        }
        let reader = crate::github::repo_meta::tests::wiring_body(
            include_str!("bitbucket.rs"),
            "created_pr_ref",
        );
        // A reader fn classifies its reply through the one rule and parses nothing itself, the rule
        // the discussion.rs, gitlab.rs and issue.rs readers are held to: no `parse` method call and
        // no reader.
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
        let scan = Scan::body("bitbucket.rs: created_pr_ref", &reader);
        if let Err(e) = one_rule(&scan) {
            panic!("{}: {e}", scan.label());
        }
        assert!(
            !scan.calls("serde_json::from_value").is_empty(),
            "{}: no `serde_json::from_value` call",
            scan.label()
        );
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
            (format!("{reader};\nx.map(from_reader)"), parses),
            (format!("{reader};\nlet _ = from_reader;"), parses),
            (
                format!("{reader};\nx.map(serde_json::from_str)"),
                named_in_code,
            ),
            (
                format!("{reader};\nserde_json::from_bytes(x)"),
                named_in_code,
            ),
            (
                format!("{reader};\nuse serde_json::from_str;"),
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
                format!("{reader};\nx.parse::<Value>()"),
                "a `parse` method call",
            ),
            (format!("{reader};\nx.parse()"), "a `parse` method call"),
            (reader.replace("from_value", "from_slice"), named_in_code),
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
            assert_eq!(got, Err(clause.to_string()), "{}: {mutant}", scan.label());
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
        let unconverted = reader.replace("from_value", "from_slice");
        assert!(
            Scan::body(scan.label(), &unconverted)
                .calls("serde_json::from_value")
                .is_empty(),
            "{}: the `from_slice` mutant still converts",
            scan.label()
        );
    }

    /// A received 2xx establishes the create; its body is then classified (an unread body is
    /// created, number unknown; a non-JSON one is the hedge). A non-2xx keeps its error.
    #[test]
    fn a_created_pull_request_classifies_its_reply_after_the_status() {
        let link = "https://bitbucket.org/w/r/pull-requests/12";
        let full = format!(r#"{{"id":12,"links":{{"html":{{"href":"{link}"}}}}}}"#);
        let read_error = || AppError::Bitbucket("could not read the response body".into());
        let envelope = r#"{"type":"error","error":{"message":"source branch not found"}}"#;
        let hedge =
            crate::forge::created_reply_unreadable(Provider::Bitbucket, "pull request", true)
                .to_string();
        let bad_gateway = "<html>Bad Gateway</html>";
        type Expected = Result<(u64, String), String>;
        let created = |number: u64, url: &str| Ok((number, url.to_string()));
        let rows: Vec<(u16, AppResult<String>, Expected)> = vec![
            (201, Ok(full.clone()), created(12, link)),
            (201, Ok("{}".into()), created(0, "")),
            (200, Ok(String::new()), created(0, "")),
            (201, Ok("null".into()), created(0, "")),
            (201, Ok(r#"{"id":"12"}"#.into()), created(0, "")),
            (201, Err(read_error()), created(0, "")),
            (201, Ok("<html>".into()), Err(hedge.clone())),
            (201, Ok("{\"id\":12,\"links\":{".into()), Err(hedge.clone())),
            (
                400,
                Ok(envelope.into()),
                Err(http::http_error(400, envelope).to_string()),
            ),
            (
                502,
                Ok(bad_gateway.into()),
                Err(http::http_error(502, bad_gateway).to_string()),
            ),
            (502, Err(read_error()), Err(read_error().to_string())),
        ];
        let outcome = |got: AppResult<PrRef>| -> Expected {
            got.map(|pr| (pr.number, pr.url)).map_err(|e| e.to_string())
        };
        for (i, (status, body, expected)) in rows.into_iter().enumerate() {
            // Control: classifying before the status reads the 502 page as the hedge.
            let early = outcome(clone_body(&body).and_then(|b| created_pr_ref(&b)));
            let got = outcome(created_pr_response(status, body).and_then(|r| created_pr_ref(&r)));
            assert_eq!(got, expected, "row {i}");
            if i == 9 {
                assert_eq!(early, Err(hedge.clone()), "the control must flip");
                assert_ne!(early, got);
            }
        }
        let source = include_str!("bitbucket.rs");
        let body = crate::github::repo_meta::tests::wiring_body(source, "create_pr");
        let mapper = crate::github::repo_meta::tests::wiring_body(source, "pr_post_error");
        let mapper_scan = |text: &str| Scan::body("bitbucket.rs: pr_post_error", text);
        // The mapper is passed by name, so the token is its `map_err` call.
        let map = "map_err(pr_post_error)";
        let wrap = "The branch was pushed, but creating the pull request failed";
        fn wrapped<'s>(scan: &'s Scan) -> Option<Node<'s>> {
            scan.methods("map_err")
                .iter()
                .find(|m| m.arg(0).is_some_and(|a| a.is("pr_post_error")))
        }
        let split = |scan: &Scan, mapper: &Scan| -> Result<(), String> {
            for name in ["bb_send_request_split", "created_pr_response"] {
                if scan.calls(name).is_empty() {
                    return Err(format!("no `{name}` call"));
                }
            }
            for name in ["bb_post_json", "bb_send"] {
                if !scan.reach(name).is_empty() {
                    return Err(format!("`{name}` in reach"));
                }
            }
            if wrapped(scan).is_none() {
                return Err(format!("no `{map}`"));
            }
            // The wrap leads the format input of the mapper's returned `AppError::Bitbucket`.
            let led = mapper.calls("AppError::Bitbucket").iter().find(|c| {
                c.path() == "AppError::Bitbucket"
                    && c.arg(0).is_some_and(|f| {
                        f.kind() == Kind::Macro
                            && f.name() == "format"
                            && f.arg(0)
                                .and_then(|l| l.value())
                                .is_some_and(|v| v.starts_with(wrap))
                    })
            });
            let Some(led) = led else {
                return Err("the mapper lost its wrap sentence".into());
            };
            // The led error is the mapper's value: a `;`-less tail holding it whole, climbing
            // from an arm's body to its match, up to the mapper's last statement.
            let mut value = led;
            let returned = loop {
                let Some(tail) = value
                    .stmt()
                    .filter(|s| !s.has_semi() && s.expr().is_some_and(|e| e.at() == value.at()))
                else {
                    break false;
                };
                if mapper.stmts().last() == Some(tail) {
                    break true;
                }
                let arm = tail.parent().and_then(|block| {
                    block
                        .parent()
                        .filter(|a| a.kind() == Kind::Arm && a.body() == Some(block))
                });
                match arm.and_then(|a| a.parent()) {
                    Some(m) if m.kind() == Kind::Match => value = m,
                    _ => break false,
                }
            };
            if !returned {
                return Err("the wrap is not the mapper's returned error".into());
            }
            Ok(())
        };
        let scan = Scan::body("bitbucket.rs: create_pr", &body);
        if let Err(e) = split(&scan, &mapper_scan(&mapper)) {
            panic!("{}: {e}", scan.label());
        }
        let rescan = |mutant: &str| Scan::body(scan.label(), mutant);
        // The body ends in a tail expression, so an appended statement follows a `;`.
        for (mutant, clause) in [
            (
                format!("{body};\nbb_post_json(x)"),
                "`bb_post_json` in reach",
            ),
            (
                body.replace("bb_send_request_split(", "bb_send("),
                "no `bb_send_request_split` call",
            ),
            (format!("{body};\nbb_send(x)"), "`bb_send` in reach"),
            (format!("{body};\nx.bb_send(y)"), "`bb_send` in reach"),
            (body.replace(map, "plain()"), "no `map_err(pr_post_error)`"),
            (
                body.replacen(
                    "created_pr_response(status, body)",
                    "x.created_pr_response(status, body)",
                    1,
                ),
                "no `created_pr_response` call",
            ),
        ] {
            assert_ne!(mutant, body, "{}: {clause}", scan.label());
            assert_eq!(
                split(&rescan(&mutant), &mapper_scan(&mapper)),
                Err(clause.to_string()),
                "{}: {mutant}",
                scan.label()
            );
        }
        let reworded = mapper.replace(wrap, "The pull request failed");
        assert_eq!(
            split(&scan, &mapper_scan(&reworded)),
            Err("the mapper lost its wrap sentence".to_string()),
            "a reworded wrap must flip"
        );
        // The wrap kept only in an unused literal, or in an error the mapper does not return.
        let lead = format!("{wrap}: {{detail}}");
        let generic = mapper.replacen(&lead, "failed: {detail}", 1);
        assert_ne!(generic, mapper);
        let detail = "let detail = crate::forge::error_detail(e);";
        let at = mapper
            .find(detail)
            .unwrap_or_else(|| panic!("pr_post_error: no `{detail}`"))
            + detail.len();
        let decoy = spliced(
            &generic,
            at..at,
            &format!("\n            let _lead = {wrap:?};"),
        );
        let discarded = spliced(
            &generic,
            at..at,
            &format!("\n            let _ = AppError::Bitbucket(format!({lead:?}));"),
        );
        let led = mapper_scan(&mapper)
            .calls("AppError::Bitbucket")
            .expect_one()
            .at();
        let tail_block = spliced(
            &generic,
            at..at,
            &format!(
                "\n            let _discarded = {{ AppError::Bitbucket(format!({lead:?})) }};"
            ),
        );
        assert_eq!(
            split(&scan, &mapper_scan(&tail_block)),
            Err("the wrap is not the mapper's returned error".to_string()),
            "a led error discarded as a block's tail must flip"
        );
        let nested = format!(
            "{}other({}){}",
            &mapper[..led.start],
            &mapper[led.clone()],
            &mapper[led.end..]
        );
        for (what, mutant, clause) in [
            (
                "an unused lead literal",
                decoy,
                "the mapper lost its wrap sentence",
            ),
            (
                "a discarded led error",
                discarded,
                "the wrap is not the mapper's returned error",
            ),
            (
                "a led error inside the returned one",
                nested,
                "the wrap is not the mapper's returned error",
            ),
        ] {
            assert_eq!(
                split(&scan, &mapper_scan(&mutant)),
                Err(clause.to_string()),
                "{what} must flip"
            );
        }
        // The reply is classified outside the wrap, so the hedge never says the create failed.
        let outside = |scan: &Scan| -> Result<(), String> {
            let Some(m) = wrapped(scan) else {
                return Err(format!("no `{map}`"));
            };
            let Some(r) = scan.reach("created_pr_ref").first() else {
                return Err("no `created_pr_ref` in reach".into());
            };
            if r.at().start < m.at().end {
                return Err("`created_pr_ref` inside the wrap".into());
            }
            Ok(())
        };
        if let Err(e) = outside(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let unread = body.replacen("created_pr_ref(&reply)", "", 1);
        assert_ne!(unread, body, "{}: no reader to move", scan.label());
        let inside = unread.replacen(
            "sent.and_then(",
            "created_pr_ref(x);\n        sent.and_then(",
            1,
        );
        assert_ne!(inside, unread, "{}: no wrap to move into", scan.label());
        for (what, mutant, clause) in [
            (
                "a reader inside the wrap",
                inside,
                "`created_pr_ref` inside the wrap",
            ),
            (
                "no wrap",
                body.replacen(map, "plain()", 1),
                "no `map_err(pr_post_error)`",
            ),
            (
                "no reader",
                body.replace("created_pr_ref(", "pr_ref("),
                "no `created_pr_ref` in reach",
            ),
        ] {
            assert_ne!(mutant, body, "{}: {what}", scan.label());
            assert_eq!(
                outside(&rescan(&mutant)),
                Err(clause.to_string()),
                "{}: {what} must flip",
                scan.label()
            );
        }
    }

    /// A 200 merged and a 202 queues its task whether or not the body read; any other status
    /// reports its body, or the body read's own error.
    #[test]
    fn merge_answer_reads_only_the_status_on_success() {
        let read_failed = || {
            Err(AppError::Bitbucket(
                "could not read Bitbucket response".into(),
            ))
        };
        let task =
            "https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/7/merge/task-status/t";
        assert_eq!(merge_answer(200, None, read_failed()).unwrap(), None);
        assert_eq!(
            merge_answer(202, Some(task.into()), read_failed()).unwrap(),
            Some(task.to_string())
        );
        let no_task = "Bitbucket accepted the merge but returned no task-status URL to poll.";
        for (location, body) in [
            (None, read_failed()),
            (Some(String::new()), Ok("{}".into())),
        ] {
            match merge_answer(202, location, body) {
                Err(AppError::Bitbucket(m)) => assert_eq!(m, no_task),
                other => panic!("{other:?}"),
            }
        }
        let envelope = r#"{"type":"error","error":{"message":"Pull request already merged"}}"#;
        for status in [400, 201] {
            assert_eq!(
                merge_answer(status, None, Ok(envelope.into()))
                    .unwrap_err()
                    .to_string(),
                http::http_error(status, envelope).to_string(),
            );
        }
        match merge_answer(400, None, read_failed()) {
            Err(AppError::Bitbucket(m)) => assert_eq!(m, "could not read Bitbucket response"),
            other => panic!("{other:?}"),
        }
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("bitbucket.rs"), "merge_pr");
        let scan = Scan::body("bitbucket.rs: merge_pr", &body);
        let rescan = |mutant: &str| Scan::body(scan.label(), mutant);
        let split = |s: &Scan| -> Result<(), String> {
            for name in ["bb_send_request_split", "merge_answer"] {
                if s.calls(name).is_empty() {
                    return Err(format!("no `{name}` call"));
                }
            }
            if !s.reach("bb_send").is_empty() {
                return Err("`bb_send` in reach".into());
            }
            Ok(())
        };
        if let Err(e) = split(&scan) {
            panic!("{}: {e}", scan.label());
        }
        // The body ends in a block-like `match`, so a bare appended call parses.
        for (mutant, clause) in [
            (
                body.replace("bb_send_request_split(", "bb_send("),
                "no `bb_send_request_split` call",
            ),
            (format!("{body}\nbb_send(x)"), "`bb_send` in reach"),
            (
                body.replacen(
                    "merge_answer(status, location, body)",
                    "x.merge_answer(status, location, body)",
                    1,
                ),
                "no `merge_answer` call",
            ),
        ] {
            assert_ne!(mutant, body, "{}: {clause}", scan.label());
            assert_eq!(
                split(&rescan(&mutant)),
                Err(clause.to_string()),
                "{}: {mutant}",
                scan.label()
            );
        }

        // The payload carries the composed message, built and capped before credentials load: no
        // `load_credentials` starts ahead of the built call's receiver end.
        // A `.map(bb_merge_message)` read by token shape panics on its `chain()` read (none today),
        // failing closed.
        let message = |s: &Scan| -> Result<(), String> {
            let built = s.methods("map").filter(|m| {
                m.args_are(&["bb_merge_message"])
                    && m.chain_names()
                        .get(..2)
                        .is_some_and(|n| n == ["transpose", "?"])
            });
            let Some(built) = built.first().and_then(|m| m.receiver()) else {
                return Err("no `.map(bb_merge_message).transpose()?`".into());
            };
            if s.reach("load_credentials")
                .first()
                .is_none_or(|l| l.at().start < built.at().end)
            {
                return Err("the message is not built before the first `load_credentials`".into());
            }
            if !s
                .calls("merge_payload")
                .iter()
                .any(|c| c.args_are(&["merge_strategy", "delete_branch", "text.as_deref()"]))
            {
                return Err(
                    "no `merge_payload(merge_strategy, delete_branch, text.as_deref())`".into(),
                );
            }
            Ok(())
        };
        if let Err(e) = message(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let extra = body.replacen(".map(bb_merge_message)", ".map(bb_merge_message, extra)", 1);
        assert_ne!(extra, body, "{}: no map", scan.label());
        assert_eq!(
            message(&rescan(&extra)),
            Err("no `.map(bb_merge_message).transpose()?`".to_string()),
            "{}: an extra map argument must flip",
            scan.label()
        );
        let late = "the message is not built before the first `load_credentials`";
        let unloaded = body.replacen("let creds = http::load_credentials().await?;", "", 1);
        assert_ne!(unloaded, body, "{}: no credentials load", scan.label());
        let early = unloaded.replacen(
            "let merge_strategy",
            "let creds = http::load_credentials().await?; let merge_strategy",
            1,
        );
        assert_ne!(early, unloaded, "{}: no `let merge_strategy`", scan.label());
        for (mutant, clause) in [
            (
                body.replacen("text.as_deref())", "None)", 1),
                "no `merge_payload(merge_strategy, delete_branch, text.as_deref())`",
            ),
            (
                body.replacen(".map(bb_merge_message).transpose()?", "", 1),
                "no `.map(bb_merge_message).transpose()?`",
            ),
            (early, late),
            (
                body.replacen(
                    "message.as_ref().map(bb_merge_message)",
                    "pick(http::load_credentials(), message.as_ref()).map(bb_merge_message)",
                    1,
                ),
                late,
            ),
        ] {
            assert_ne!(mutant, body, "{}: {clause}", scan.label());
            assert_eq!(
                message(&rescan(&mutant)),
                Err(clause.to_string()),
                "{}: {mutant}",
                scan.label()
            );
        }
    }

    #[test]
    fn merge_message_defaults_maps_each_strategy_to_its_own_commit() {
        let body = crate::github::repo_meta::tests::wiring_body(
            include_str!("bitbucket.rs"),
            "merge_message_defaults",
        );
        // A `match` arm or `if` read by token shape is no node, so its clause stays unmet (fails
        // closed); this fn holds none.
        let kinds = |s: &Scan| -> Result<(), String> {
            // Only the direct arms of the first `match` on the mapped strategy count, for the
            // bodies and the order alike: a match nested in an arm's body adds none, so a decoy
            // there can't stand in for a strategy.
            let mut matches: Vec<_> = s
                .nodes()
                .kind(Kind::Match)
                .filter(|m| {
                    m.expr()
                        .is_some_and(|e| e.is("map_merge_strategy(strategy)?"))
                })
                .iter()
                .collect();
            matches.sort_by_key(|m| m.at().start);
            let Some(m) = matches.first() else {
                return Err("no `match map_merge_strategy(strategy)?`".into());
            };
            let mut arms: Vec<_> = s
                .nodes()
                .kind(Kind::Arm)
                .filter(|a| a.parent().as_ref() == Some(m))
                .iter()
                .collect();
            arms.sort_by_key(|a| a.at().start);
            let arm = |pat: &str, body: &str| {
                arms.iter().any(|a| {
                    a.pat() == Some(tokens(pat))
                        && a.guard().is_none()
                        && a.body().is_some_and(|b| b.is(body))
                })
            };
            if !arm("\"squash\"", "MergeCommitKind::Squash") {
                return Err("no `\"squash\" => MergeCommitKind::Squash` arm".into());
            }
            if !arm("_", "MergeCommitKind::Merge") {
                return Err("no `_ => MergeCommitKind::Merge` arm".into());
            }
            // Exactly its three unguarded arms, in order, so no earlier or guarded arm can take a
            // strategy's kind.
            let pats: Vec<_> = arms
                .iter()
                .map(|a| (a.pat(), a.guard().is_none()))
                .collect();
            if pats != ["\"fast_forward\"", "\"squash\"", "_"].map(|p| (Some(tokens(p)), true)) {
                return Err(
                    "the strategy `match` arms are not \"fast_forward\", \"squash\", _, unguarded"
                        .into(),
                );
            }
            if !s.nodes().kind(Kind::If).iter().any(|i| {
                i.cond()
                    .is_some_and(|c| c.is("kind == MergeCommitKind::Squash"))
            }) {
                return Err("no `if kind == MergeCommitKind::Squash`".into());
            }
            Ok(())
        };
        let scan = Scan::body("bitbucket.rs: merge_message_defaults", &body);
        let unmatched = crate::source_scan::open_text(&scan).replace(
            "match map_merge_strategy(strategy)?",
            "match map_merge_strategy(other)?",
        );
        flips(
            &kinds,
            &scan,
            &unmatched,
            "no strategy match",
            "no `match map_merge_strategy(strategy)?`",
        );
        if let Err(e) = kinds(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let squash_arm = scan
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("\"squash\"")))
            .expect_one()
            .at();
        let guarded_ahead = spliced(
            &body,
            squash_arm.start..squash_arm.start,
            "\"squash\" if true => MergeCommitKind::Merge,\n        ",
        );
        let block = scan
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("\"fast_forward\"")))
            .expect_one()
            .body()
            .filter(|b| b.kind() == Kind::Block)
            .unwrap_or_else(|| panic!("{}: the fast-forward arm's block", scan.label()))
            .at()
            .start
            + 1;
        let nested = spliced(&body, block..block, " match 0 { _ => {} }");
        assert_eq!(
            kinds(&Scan::body(scan.label(), &nested)),
            Ok(()),
            "{}: a match nested in the fast-forward arm must hold",
            scan.label()
        );
        // The outer squash arm sits after the fast-forward block, so it is respelled before the
        // decoy lands ahead of it.
        let respelled = body.replacen(
            "\"squash\" => MergeCommitKind::Squash,",
            "\"squash\" => MergeCommitKind::Merge,",
            1,
        );
        assert_ne!(respelled, body, "{}", scan.label());
        let decoy = spliced(
            &respelled,
            block..block,
            " match x { \"squash\" => MergeCommitKind::Squash, _ => MergeCommitKind::Merge };",
        );
        assert_eq!(
            kinds(&Scan::body(scan.label(), &decoy)),
            Err("no `\"squash\" => MergeCommitKind::Squash` arm".to_string()),
            "{}: a squash-to-merge arm behind a nested squash decoy must flip",
            scan.label()
        );
        let swapped = body
            .replacen(
                "\"squash\" => MergeCommitKind::Squash,",
                "\"squash\" => MergeCommitKind::Merge,",
                1,
            )
            .replacen(
                "_ => MergeCommitKind::Merge,",
                "_ => MergeCommitKind::Squash,",
                1,
            );
        for (what, mutant, clause) in [
            (
                "a guarded squash-to-merge arm ahead",
                guarded_ahead,
                "the strategy `match` arms are not \"fast_forward\", \"squash\", _, unguarded",
            ),
            (
                "swapped arms",
                swapped,
                "no `\"squash\" => MergeCommitKind::Squash` arm",
            ),
            (
                "a guarded squash arm",
                body.replacen(
                    "\"squash\" => MergeCommitKind::Squash,",
                    "\"squash\" if false => MergeCommitKind::Squash,",
                    1,
                ),
                "no `\"squash\" => MergeCommitKind::Squash` arm",
            ),
            (
                "a squash fallback",
                body.replacen(
                    "_ => MergeCommitKind::Merge,",
                    "_ => MergeCommitKind::Squash,",
                    1,
                ),
                "no `_ => MergeCommitKind::Merge` arm",
            ),
            (
                "an inverted `if`",
                body.replacen(
                    "if kind == MergeCommitKind::Squash",
                    "if kind != MergeCommitKind::Squash",
                    1,
                ),
                "no `if kind == MergeCommitKind::Squash`",
            ),
        ] {
            assert_ne!(mutant, body, "{}: {what}", scan.label());
            assert_eq!(
                kinds(&Scan::body(scan.label(), &mutant)),
                Err(clause.to_string()),
                "{}: {what}",
                scan.label()
            );
        }
    }

    /// Each compound wrap embeds the step's error, an unread-reply hedge included (a timed-out
    /// one is caught by the guard ahead of the wrap), with no `?` and no return ahead of it
    /// but a sentence inside that guard's block: the wrap carries the partial-state line (what
    /// already posted, do not resubmit) that a retry needs. The roster is every `{e}` wrap in
    /// the four wrap fns, each taking the step's error as its parameter, and their two callers
    /// hand each step's error straight to its fn; the parenthesised two embed it through
    /// `paren_parts`.
    #[test]
    fn compound_wraps_embed_every_error() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("bitbucket.rs");
        let roster = [
            (
                "change_request_comment_error",
                "Changes were requested, but posting the comment failed",
            ),
            (
                "review_summary_error",
                "The review summary couldn't be posted",
            ),
            ("review_comment_error", "review comments before the failure"),
            (
                "verdict_step_error",
                "The review was posted, but the {action} step failed",
            ),
        ];
        let paren = [
            "review comments before the failure",
            "The review was posted, but the {action} step failed",
        ];
        let token_of = |wrap: &str| {
            if paren.contains(&wrap) {
                "({first}){rest}"
            } else {
                "{e}"
            }
        };
        const SPLIT: &str = "let (first, rest) = paren_parts(&e);";
        // `AppError::Bitbucket(format!(..))`.
        fn bitbucket_format(n: &Node) -> bool {
            n.kind() == Kind::Call
                && n.is_named("AppError::Bitbucket")
                && n.arg(0)
                    .is_some_and(|a| a.kind() == Kind::Macro && a.name() == "format")
        }
        // The error is the wrap fn's parameter, so the span checked is the whole fn up to the
        // wrap's literal: no `?`, and every `return` is a sentence inside the timed-out guard's
        // block or the return of the wrap itself.
        // A `return` read by token shape counts too (its `expr()` read panics, failing closed, only
        // when it sits in the guard's block or holds the wrap); a `let` read by token shape is no
        // node, and the wrap fns hold none.
        let embeds = |scan: &Scan, wrap: &str| -> Result<(), String> {
            // The `e` the guard, the returns and the wrap read is the fn's own parameter.
            let sig = scan
                .nodes()
                .kind(Kind::Fn)
                .iter()
                .next()
                .and_then(|f| f.text().split_once('{').map(|(sig, _)| sig.to_string()))
                .unwrap_or_default();
            if !(sig.contains("( e : AppError") || sig.contains(", e : AppError")) {
                return Err("the error is not the parameter `e: AppError`".into());
            }
            let binds = scan
                .nodes()
                .filter(|n| matches!(n.kind(), Kind::Local | Kind::Let));
            if binds
                .iter()
                .any(|l| l.pat().is_some_and(|p| p.split(' ').any(|t| t == "e")))
            {
                return Err("a binding shadows the parameter `e`".into());
            }
            let wraps = scan
                .lits()
                .filter(|l| l.value().is_some_and(|v| v.contains(wrap)));
            if wraps.len() != 1 {
                return Err(format!(
                    "expected one literal holding the wrap, found {}",
                    wraps.len()
                ));
            }
            let w = wraps.expect_one();
            let token = token_of(wrap);
            if !w.value().is_some_and(|v| v.contains(token)) {
                return Err(format!("the wrap does not embed `{token}`"));
            }
            // The capture follows its lead, so the partial-state line leads the message.
            if !w
                .value()
                .is_some_and(|v| v.find(wrap).is_some_and(|i| v[i..].contains(token)))
            {
                return Err(format!("the wrap embeds `{token}` ahead of its lead"));
            }
            // Each name the token spells is a capture: an explicit argument overrides it.
            let names: &[&str] = if token == "{e}" {
                &["e"]
            } else {
                &["first", "rest"]
            };
            if names
                .iter()
                .any(|n| scan.paths(n).in_range(w.at()).is_empty())
            {
                return Err(format!("the wrap does not capture `{token}`"));
            }
            let ahead = |n: &Node| n.at().end <= w.at().start;
            if scan.nodes().kind(Kind::Try).iter().any(|t| ahead(&t)) {
                return Err("a `?` ahead of the wrap".into());
            }
            let guard = scan
                .nodes()
                .kind(Kind::If)
                .iter()
                .find(|i| {
                    i.cond()
                        .is_some_and(|c| c.is("matches!(e, AppError::WriteTimedOut(_))"))
                })
                .and_then(|i| i.body());
            let contains = |outer: &Node, inner: &Node| {
                outer.at().start <= inner.at().start && inner.at().end <= outer.at().end
            };
            let sentence = |r: &Node| {
                guard.is_some_and(|g| contains(&g, r))
                    && r.expr().is_some_and(|e| bitbucket_format(&e))
            };
            let wrapping = |r: &Node| {
                contains(r, &w)
                    && r.expr().is_some_and(|e| {
                        e.kind() == Kind::Call
                            && e.is_named("Err")
                            && e.arg(0).is_some_and(|a| bitbucket_format(&a))
                    })
            };
            let returns = scan.nodes().kind(Kind::Return);
            if returns
                .iter()
                .any(|r| r.at().start < w.at().start && !sentence(&r) && !wrapping(&r))
            {
                return Err("a `return` ahead of the wrap drops the error".into());
            }
            let split = scan
                .nodes()
                .kind(Kind::Local)
                .iter()
                .any(|l| l.at().start < w.at().start && l.is(SPLIT));
            if token != "{e}" && !split {
                return Err("no `let (first, rest) = paren_parts(&e)` ahead of the wrap".into());
            }
            Ok(())
        };
        let dropping = "a `return` ahead of the wrap drops the error";
        for (name, wrap) in roster {
            let body = wiring_body(source, name);
            let scan = Scan::body(&format!("bitbucket.rs: {name}"), &body);
            if let Err(e) = embeds(&scan, wrap) {
                panic!("{}: {e}", scan.label());
            }
            let token = token_of(wrap);
            let lead = body
                .find(wrap)
                .unwrap_or_else(|| panic!("{}: `{wrap}`", scan.label()));
            let capture = body[lead..]
                .find(token)
                .map(|n| lead + n)
                .unwrap_or_else(|| panic!("{}: `{wrap}` embeds no `{token}`", scan.label()));
            let front = format!(
                "{}{token}{}{}",
                &body[..lead],
                &body[lead..capture],
                &body[capture + token.len()..]
            );
            let why = embeds(&Scan::body(scan.label(), &front), wrap).expect_err(&format!(
                "{}: a capture ahead of its lead must flip",
                scan.label()
            ));
            assert_eq!(
                why,
                format!("the wrap embeds `{token}` ahead of its lead"),
                "{}: {why}",
                scan.label()
            );
            // An explicit argument naming any of the token's captures overrides it.
            let w = scan
                .lits()
                .filter(|l| l.value().is_some_and(|v| v.contains(wrap)))
                .expect_one();
            let lit_end = w.at().end;
            let named: &[&str] = if token == "{e}" {
                &["e"]
            } else {
                &["first", "rest"]
            };
            for arg in named {
                let overridden = spliced(&body, lit_end..lit_end, &format!(", {arg} = \"\""));
                let why = embeds(&Scan::body(scan.label(), &overridden), wrap)
                    .expect_err(&format!("{}: an explicit `{arg}` must flip", scan.label()));
                assert_eq!(
                    why,
                    format!("the wrap does not capture `{token}`"),
                    "{}: {why}",
                    scan.label()
                );
            }
            let check = |s: &Scan| embeds(s, wrap);
            let open = scan.stmts().expect_first().at().start;
            let insert = |at: usize, code: &str| spliced(&body, at..at, code);
            flips(
                &check,
                &scan,
                &insert(open, "return Err(e);\n    "),
                "an early return",
                dropping,
            );
            let renamed = insert(
                open,
                "let e = AppError::Bitbucket(source.to_string());\n    ",
            )
            .replacen("e: AppError", "source: AppError", 1);
            flips(
                &check,
                &scan,
                &renamed,
                "a renamed parameter",
                "the error is not the parameter `e: AppError`",
            );
            flips(
                &check,
                &scan,
                &insert(open, "let e = AppError::Bitbucket(e.to_string());\n    "),
                "a rebound error",
                "a binding shadows the parameter `e`",
            );
            flips(
                &check,
                &scan,
                &insert(open, "let _ = x?;\n    "),
                "an early `?`",
                "a `?` ahead of the wrap",
            );
            // An unbraced return in a `matches!` guard is read by token shape: its `expr()` read
            // panics, failing closed.
            let guarded = insert(
                open,
                "let _ = matches!(e, _ if return AppError::Bitbucket(format!(\"x\")));\n    ",
            );
            let read = Scan::body(scan.label(), &guarded);
            let ret = read.nodes().kind(Kind::Return).expect_first();
            let structured =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ret.expr().is_some()));
            assert!(
                structured.is_err(),
                "{}: the guard's return is read structurally",
                scan.label()
            );
            flips(
                &check,
                &scan,
                &guarded,
                "a return in a token-shape guard",
                dropping,
            );
            flips(
                &check,
                &scan,
                &insert(open, &format!("let _ = {wrap:?};\n    ")),
                "a second wrap literal",
                "expected one literal holding the wrap, found 2",
            );
            // A conditional bare return that drops `e`, ahead of the guard and after its block.
            let bare =
                "if e.to_string().is_empty() { return AppError::Bitbucket(format!(\"x\")); } ";
            let ctor = scan
                .calls("AppError::Bitbucket")
                .filter(|c| c.at().start <= w.at().start && w.at().end <= c.at().end)
                .expect_one()
                .at()
                .start;
            for cut in [open, ctor] {
                flips(
                    &check,
                    &scan,
                    &insert(cut, bare),
                    "a dropping return",
                    dropping,
                );
            }
            let dropped = format!(
                "{}{}{}",
                &body[..w.at().start],
                body[w.at()].replacen(token, "", 1),
                &body[w.at().end..]
            );
            flips(
                &check,
                &scan,
                &dropped,
                "a wrap without its error",
                &format!("the wrap does not embed `{token}`"),
            );
            if token != "{e}" {
                let unsplit = body.replacen(
                    SPLIT,
                    "let (first, rest) = (e.to_string(), String::new());",
                    1,
                );
                flips(
                    &check,
                    &scan,
                    &unsplit,
                    "an unsplit error",
                    "no `let (first, rest) = paren_parts(&e)` ahead of the wrap",
                );
                let refutable = body.replacen(
                    SPLIT,
                    "let (first, rest) = paren_parts(&e) else { unreachable!() };",
                    1,
                );
                flips(
                    &check,
                    &scan,
                    &refutable,
                    "a let-else split",
                    "no `let (first, rest) = paren_parts(&e)` ahead of the wrap",
                );
                let annotated = body.replacen(
                    SPLIT,
                    "let (first, rest): (String, String) = paren_parts(&e);",
                    1,
                );
                flips(
                    &check,
                    &scan,
                    &annotated,
                    "an annotated split",
                    "no `let (first, rest) = paren_parts(&e)` ahead of the wrap",
                );
            }
        }
        // Every `{e}` wrap in a caller or a listed fn is a roster entry of that fn.
        let all_listed = |name: &str, body: &str| -> Result<(), String> {
            let wraps = body.matches("{e}").count() + body.matches("({first}){rest}").count();
            let listed = roster.iter().filter(|(n, _)| *n == name).count();
            if wraps == listed {
                Ok(())
            } else {
                Err(format!(
                    "{name}: {wraps} `{{e}}` wraps, want the {listed} listed"
                ))
            }
        };
        let callers = ["request_changes_pr", "review_submit"];
        for name in callers.into_iter().chain(roster.map(|(n, _)| n)) {
            assert_eq!(
                all_listed(name, &wiring_body(source, name)),
                Ok(()),
                "{name}"
            );
        }
        let unlisted = format!(
            "{}\nlet _ = format!(\"{{e}}\");",
            wiring_body(source, "review_submit")
        );
        assert_eq!(
            all_listed("review_submit", &unlisted),
            Err("review_submit: 1 `{e}` wraps, want the 0 listed".to_string())
        );
        // Each caller hands the step's error to its wrap fn with nothing in between, and a
        // verdict error reaches its fn past no `return`, `?` or rebind.
        const CHANGE_REQUEST: &str = "if let Err(e) = comment_pr(repo_path, number, body).await \
            { return Err(change_request_comment_error(e)); }";
        const REVIEW_COMMENT: &str = "if let Err(e) = http::bb_post_json::<serde_json::Value>(\
            &creds, &endpoint, &payload, \"review comment\").await \
            { return Err(review_comment_error(e, i, total)); }";
        let has_if = |s: &Scan, code: &str| s.nodes().kind(Kind::If).iter().any(|i| i.is(code));
        // The summary's labelled call read by token shape panics on its `chain()` read (none
        // today), failing closed.
        let summary_handoff = |s: &Scan| -> Result<(), String> {
            let Some(c) = labelled_call(s, "review summary") else {
                return Err("a `review summary` post".to_string());
            };
            if c.chain_names() != ["await", "map_err", "?"] {
                return Err("the post's chain `.await.map_err(..)?`".into());
            }
            first_failing(&[
                (
                    c.chain()[1]
                        .arg(0)
                        .is_some_and(|a| a.is("review_summary_error")),
                    "the summary error handed to `review_summary_error`",
                ),
                (
                    expression_statement(&c.chain()[2]),
                    "the post's `?` as its statement's whole expression",
                ),
            ])
        };
        let handed = |code: &'static str, clause: &'static str| {
            move |s: &Scan| first_failing(&[(has_if(s, code), clause)])
        };
        let change_request = handed(
            CHANGE_REQUEST,
            "the comment error handed to `change_request_comment_error`",
        );
        let review_comment = handed(
            REVIEW_COMMENT,
            "the comment error handed to `review_comment_error`",
        );
        let request = wiring_body(source, "request_changes_pr");
        let request_scan = Scan::body("bitbucket.rs: request_changes_pr", &request);
        let submit = wiring_body(source, "review_submit");
        let submit_scan = Scan::body("bitbucket.rs: review_submit", &submit);
        let rescan = |mutant: &str| Scan::body(submit_scan.label(), mutant);
        assert_eq!(
            change_request(&request_scan),
            Ok(()),
            "{}",
            request_scan.label()
        );
        assert_eq!(
            summary_handoff(&submit_scan),
            Ok(()),
            "{}",
            submit_scan.label()
        );
        assert_eq!(
            review_comment(&submit_scan),
            Ok(()),
            "{}",
            submit_scan.label()
        );
        let unwrapped = request.replacen("Err(change_request_comment_error(e))", "Err(e)", 1);
        assert_ne!(
            unwrapped,
            request,
            "{}: no wrapped comment error",
            request_scan.label()
        );
        flips(
            &change_request,
            &request_scan,
            &unwrapped,
            "an unwrapped change-request comment error",
            "the comment error handed to `change_request_comment_error`",
        );
        const SUMMARY_POST: &str = "http::bb_post_json::<serde_json::Value>(&creds, &endpoint, \
            &payload, \"review summary\")";
        for (what, mutant, clause) in [
            (
                "an unmapped summary error",
                submit.replacen(".map_err(review_summary_error)", "", 1),
                "the post's chain `.await.map_err(..)?`",
            ),
            (
                "a bound summary post",
                submit.replacen(SUMMARY_POST, &format!("let _ = {SUMMARY_POST}"), 1),
                "the post's `?` as its statement's whole expression",
            ),
            (
                "a relabelled summary post",
                submit.replacen("\"review summary\")", "\"review summery\")", 1),
                "a `review summary` post",
            ),
            (
                "a summary error handed to another map",
                submit.replacen(
                    ".map_err(review_summary_error)",
                    ".map_err(review_error)",
                    1,
                ),
                "the summary error handed to `review_summary_error`",
            ),
        ] {
            flips(&summary_handoff, &submit_scan, &mutant, what, clause);
        }
        let bare = submit.replacen("review_comment_error(e, i, total)", "e", 1);
        assert_ne!(
            bare,
            submit,
            "{}: no wrapped review comment",
            submit_scan.label()
        );
        flips(
            &review_comment,
            &submit_scan,
            &bare,
            "an unwrapped review comment error",
            "the comment error handed to `review_comment_error`",
        );
        // A `let` or `if let` read by token shape is no node and is out of reach; a `return`
        // read by token shape is an unstructured Return node, whose structural reads panic.
        // review_submit holds none.
        let verdict_reaches = |s: &Scan| -> Result<(), String> {
            let Some(v) = s.nodes().kind(Kind::If).iter().find(|i| {
                i.cond().is_some_and(|c| {
                    c.kind() == Kind::Let
                        && c.pat() == Some(tokens("Err(e)"))
                        && c.expr().is_some_and(|x| x.is("verdict_result"))
                })
            }) else {
                return Err("no `if let Err(e) = verdict_result`".into());
            };
            let returns = s.nodes().kind(Kind::Return).within(&v);
            if returns.len() != 1 {
                return Err(format!(
                    "expected one `return` in the verdict arm, found {}",
                    returns.len()
                ));
            }
            let r = returns.expect_one();
            if !r.is("return Err(verdict_step_error(e, action, &landed))") {
                return Err(
                    "the verdict arm does not return its error through `verdict_step_error`".into(),
                );
            }
            if !expression_statement(&r) {
                return Err("the verdict `return` is not a `;`-ended statement".into());
            }
            let last = v.stmts().iter().last().map(|l| l.at());
            if r.stmt().is_none_or(|st| Some(st.at()) != last) {
                return Err("the verdict `return` is not the arm's last statement".into());
            }
            if !s.nodes().kind(Kind::Try).within(&v).is_empty() {
                return Err("a `?` in the verdict arm".into());
            }
            let rebinds = |kind: Kind, pats: &[&str]| {
                s.nodes()
                    .kind(kind)
                    .within(&v)
                    .iter()
                    .any(|l| pats.iter().any(|p| l.pat() == Some(tokens(p))))
            };
            if rebinds(Kind::Local, &["e", "mut e"]) {
                return Err("a `let` rebinds `e` in the verdict arm".into());
            }
            if rebinds(Kind::Let, &["mut e"]) {
                return Err("an `if let` or `while let` rebinds `mut e` in the verdict arm".into());
            }
            Ok(())
        };
        let unread = crate::source_scan::open_text(&submit_scan).replace(
            "if let Err(e) = verdict_result {",
            "if let Err(e) = other_result {",
        );
        flips(
            &verdict_reaches,
            &submit_scan,
            &unread,
            "no verdict arm",
            "no `if let Err(e) = verdict_result`",
        );
        if let Err(e) = verdict_reaches(&submit_scan) {
            panic!("{}: {e}", submit_scan.label());
        }
        const VERDICT: &str = "if let Err(e) = verdict_result {";
        const VERDICT_RETURN: &str = "return Err(verdict_step_error(e, action, &landed));";
        let rebound = "a `let` rebinds `e` in the verdict arm";
        for (from, to, clause) in [
            (
                VERDICT,
                format!("{VERDICT}\n        return Err(e);"),
                "expected one `return` in the verdict arm, found 2",
            ),
            (
                VERDICT,
                format!("{VERDICT}\n        let e = AppError::Bitbucket(e.to_string());"),
                rebound,
            ),
            (
                VERDICT,
                format!("{VERDICT}\n        let mut e = e;"),
                rebound,
            ),
            (
                VERDICT,
                format!("{VERDICT}\n        if let mut e = e {{}}"),
                "an `if let` or `while let` rebinds `mut e` in the verdict arm",
            ),
            (
                VERDICT,
                format!("{VERDICT}\n        approve_pr(repo_path, number).await?;"),
                "a `?` in the verdict arm",
            ),
            (
                VERDICT,
                format!(
                    "{VERDICT}\n        macro_rules! bail {{\n            ($err:expr) => {{\n                \
                     return Err($err)\n            }};\n        }}\n        \
                     if has_summary {{\n            bail!(e);\n        }}"
                ),
                "expected one `return` in the verdict arm, found 2",
            ),
            (
                VERDICT_RETURN,
                VERDICT_RETURN.replace("&landed", "\"\""),
                "the verdict arm does not return its error through `verdict_step_error`",
            ),
            (
                VERDICT_RETURN,
                format!("{VERDICT_RETURN}\n        drop(());"),
                "the verdict `return` is not the arm's last statement",
            ),
            (
                VERDICT_RETURN,
                VERDICT_RETURN.trim_end_matches(';').to_string(),
                "the verdict `return` is not a `;`-ended statement",
            ),
        ] {
            let mutant = submit.replacen(from, &to, 1);
            assert_ne!(mutant, submit, "{}: {to}", submit_scan.label());
            assert_eq!(
                verdict_reaches(&rescan(&mutant)),
                Err(clause.to_string()),
                "{}: {to}",
                submit_scan.label()
            );
        }
        // The verdict return nested under a condition, built from its statement's span.
        let ret = submit_scan
            .calls("verdict_step_error")
            .expect_one()
            .stmt()
            .unwrap()
            .at();
        let nested = format!(
            "{}if !landed.is_empty() {{ {} }}{}",
            &submit[..ret.start],
            &submit[ret.clone()],
            &submit[ret.end..]
        );
        assert_ne!(nested, submit, "{}", submit_scan.label());
        assert_eq!(
            verdict_reaches(&rescan(&nested)),
            Err("the verdict `return` is not the arm's last statement".to_string()),
            "{}: the verdict return under a condition",
            submit_scan.label()
        );
        // The repository create hedges its timeout with the created-repository noun.
        // A matching `.map_err(..)` read by token shape panics on its `chain()` read (none today),
        // failing closed.
        let publish = wiring_body(source, "publish_repo");
        let publish_scan = Scan::body("bitbucket.rs: publish_repo", &publish);
        let hedged = |s: &Scan| -> Result<(), String> {
            if !s
                .calls("LandedWrite::Created")
                .iter()
                .any(|c| c.arg(0).and_then(|a| a.value()) == Some("repository"))
            {
                return Err("no `LandedWrite::Created(\"repository\")`".into());
            }
            let mapped = s.methods("map_err").iter().any(|m| {
                m.arg(0).is_some_and(|a| {
                    a.is("|e| crate::forge::timed_out_write(e, \"Bitbucket\", landed)")
                }) && m.chain_names().first().is_some_and(|n| n == "?")
                    && ends_statement(&m.chain()[0])
            });
            if !mapped {
                return Err("no statement-ending `.map_err(|e| timed_out_write(..))?`".into());
            }
            Ok(())
        };
        if let Err(e) = hedged(&publish_scan) {
            panic!("{}: {e}", publish_scan.label());
        }
        for (from, to, clause) in [
            (
                "LandedWrite::Created(\"repository\")",
                "LandedWrite::Created(\"repo\")",
                "no `LandedWrite::Created(\"repository\")`",
            ),
            (
                "timed_out_write(",
                "mapped(",
                "no statement-ending `.map_err(|e| timed_out_write(..))?`",
            ),
            (
                "landed))?;",
                "landed))?.0;",
                "no statement-ending `.map_err(|e| timed_out_write(..))?`",
            ),
        ] {
            let mutant = publish.replacen(from, to, 1);
            assert_ne!(mutant, publish, "{}: {from}", publish_scan.label());
            assert_eq!(
                hedged(&Scan::body(publish_scan.label(), &mutant)),
                Err(clause.to_string()),
                "{}: {from}",
                publish_scan.label()
            );
        }
    }

    /// A timed-out review step gets its own may-or-may-not sentence under kind `bitbucket`,
    /// the request's transport line in its parentheses (none when it carried none) and its
    /// hedge never repeated; any other failure keeps the old sentence.
    #[test]
    fn timed_out_review_steps_say_they_may_have_landed() {
        const CAUSE: &str = "Bitbucket request failed: error sending request for url \
                             (https://api.bitbucket.org/2.0/x): request timed out";
        let timed_out =
            || crate::forge::request_timed_out("Bitbucket", LandedWrite::Changed, CAUSE);
        let hedge = timed_out().to_string();
        let hedge = hedge.split('\n').next().unwrap().to_string();
        let one_line = || AppError::WriteTimedOut(hedge.clone());
        let plain = || AppError::Bitbucket("Bitbucket API error (500): boom".into());
        let text = |out: AppError| {
            assert!(matches!(out, AppError::Bitbucket(_)), "{out:?}");
            let text = out.to_string();
            assert!(!text.contains(&hedge) && !text.contains('\n'), "{text}");
            text
        };
        let tail = format!(" ({CAUSE})");

        let comment =
            "Changes were requested, but Bitbucket didn't answer in time on the comment, \
                       so it may or may not have been posted. Check the pull request on Bitbucket \
                       before posting it again.";
        assert_eq!(
            text(change_request_comment_error(timed_out())),
            format!("{comment}{tail}")
        );
        assert_eq!(text(change_request_comment_error(one_line())), comment);
        assert_eq!(
            text(change_request_comment_error(plain())),
            "Changes were requested, but posting the comment failed: Bitbucket API error (500): \
             boom"
        );

        let summary = "Bitbucket didn't answer in time on the review summary, so it may or may \
                       not have been posted. No review comment and no verdict was sent. Check \
                       the pull request on Bitbucket before retrying.";
        assert_eq!(
            text(review_summary_error(timed_out())),
            format!("{summary}{tail}")
        );
        assert_eq!(text(review_summary_error(one_line())), summary);
        assert_eq!(
            text(review_summary_error(plain())),
            "The review summary couldn't be posted, so the review was not submitted: Bitbucket \
             API error (500): boom"
        );

        let next = "Posted 2 of 5 review comments, then Bitbucket didn't answer in time on the \
                    next one, so it may or may not have been posted. Nothing after it was \
                    sent. Check the pull request on Bitbucket before retrying.";
        assert_eq!(
            text(review_comment_error(timed_out(), 2, 5)),
            format!("{next}{tail}")
        );
        assert_eq!(text(review_comment_error(one_line(), 2, 5)), next);
        assert_eq!(
            text(review_comment_error(plain(), 2, 5)),
            "Posted 2 of 5 review comments before the failure; the review was not submitted. \
             Check the pull request on Bitbucket before retrying. (Bitbucket API error (500): \
             boom)"
        );

        let landed =
            "the 3 review comment(s) were already posted successfully — do NOT resubmit them; ";
        assert_eq!(
            text(verdict_step_error(timed_out(), "approve", landed)),
            format!(
                "The review was posted, but Bitbucket didn't answer in time on the approve step, \
                 so it may or may not have gone through: {landed}check the pull request on \
                 Bitbucket before running the approve action again.{tail}"
            )
        );
        // A verdict-only review posted nothing, so its sentence starts at the forge.
        assert_eq!(
            text(verdict_step_error(one_line(), "request changes", "")),
            "Bitbucket didn't answer in time on the request changes step, so it may or may not \
             have gone through: check the pull request on Bitbucket before running the request \
             changes action again."
        );
        assert_eq!(
            text(verdict_step_error(timed_out(), "approve", "")),
            format!(
                "Bitbucket didn't answer in time on the approve step, so it may or may not have \
                 gone through: check the pull request on Bitbucket before running the approve \
                 action again.{tail}"
            )
        );
        assert_eq!(
            text(verdict_step_error(plain(), "approve", landed)),
            format!(
                "The review was posted, but the approve step failed: {landed}only re-run the \
                 approve action on Bitbucket. (Bitbucket API error (500): boom)"
            )
        );
        assert!(
            text(verdict_step_error(AppError::Timeout(30), "approve", ""))
                .contains(" step failed: ")
        );
    }

    /// A pull request create's Err after the push leads with the push fact under kind
    /// `bitbucket`; a timed-out write keeps its may-have-landed sentence.
    #[test]
    fn a_failed_pr_post_says_the_branch_was_pushed() {
        let wrap = |detail: &str| {
            format!("The branch was pushed, but creating the pull request failed: {detail}")
        };
        let wrapped = |e: AppError| match pr_post_error(e) {
            AppError::Bitbucket(m) => m,
            other => panic!("expected kind bitbucket, got {other:?}"),
        };
        let git = AppError::Git {
            code: 128,
            stderr: "fatal: No such remote 'origin'".into(),
        };
        let not_configured = AppError::BitbucketNotConfigured.to_string();
        let rows = [
            (
                http::http_error(400, "source branch not found"),
                wrap(&http::http_error(400, "source branch not found").to_string()),
            ),
            (git, wrap("fatal: No such remote 'origin'")),
            (AppError::BitbucketNotConfigured, wrap(&not_configured)),
            (
                AppError::InvalidArgument("not a Bitbucket remote".into()),
                wrap("not a Bitbucket remote"),
            ),
            // A bare timeout came from a git read before the send, so it is no hedge.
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
                "Bitbucket",
                crate::forge::LandedWrite::CreatedAfterPush("pull request"),
                150,
            )
        };
        let kept = pr_post_error(timed_out());
        assert_eq!(format!("{kept:?}"), format!("{:?}", timed_out()));
        // The send's generic hedge takes the after-push sentence, line 2 kept.
        let generic =
            crate::forge::write_timed_out("Bitbucket", crate::forge::LandedWrite::Changed, 150);
        assert_eq!(
            format!("{:?}", pr_post_error(generic)),
            format!("{:?}", timed_out())
        );
        // Every other variant keeps the released text: the cause's own Display.
        for e in [
            AppError::Bitbucket("Bitbucket API error (400): x".into()),
            AppError::Io(std::io::Error::other("disk")),
            AppError::Keyring("locked".into()),
        ] {
            let display = e.to_string();
            assert_eq!(wrapped(e), wrap(&display));
        }
    }

    /// After its push, `create_pr` returns an Err only from the wrapped block and from its
    /// reply reader (a `bitbucket` hedge), so no `git`-kind error leaves once the branch is
    /// pushed: the credential and remote reads sit inside the wrap.
    #[test]
    fn create_pr_returns_nothing_unled_after_the_push() {
        use crate::github::repo_meta::tests::wiring_body;
        let pr = wiring_body(include_str!("bitbucket.rs"), "create_pr");
        // The statement after the push opens the wrapped `async` block and binds its result whole;
        // after it, only the reader, and no `?` (one whose `?` lies past the wrap counts wherever
        // it starts).
        // The first push in reach, read by token shape, panics on its `chain()` read (none today),
        // failing closed.
        fn led(scan: &Scan) -> Result<(), String> {
            let Some(push) = scan.reach("run_git_mutating_with_creds_for_branch").first() else {
                return Err("no push in reach".into());
            };
            if push.kind() != Kind::Call
                || !push.is_named("leased_run_git_mutating_with_creds_for_branch")
            {
                return Err(
                    "the first push is not a `leased_run_git_mutating_with_creds_for_branch` call"
                        .into(),
                );
            }
            if push.chain_names() != ["await", "?"] || !expression_statement(&push.chain()[1]) {
                return Err("the push is not an `.await?` statement".into());
            }
            if !scan.nodes().kind(Kind::Try).within(&push).is_empty() {
                return Err("the push holds a `?` in its arguments".into());
            }
            let Some(w) = push.chain()[1].stmt().and_then(|s| s.next()).filter(|w| {
                w.kind() == Kind::Local && w.text().starts_with(&tokens("let reply ="))
            }) else {
                return Err("the statement after the push is not `let reply`".into());
            };
            // Implied by "the statement after the push is not `let reply`": a local spelled `let reply =` has an initializer.
            let Some(init) = w.expr() else {
                return Err("`let reply` has no initializer".into());
            };
            if w.else_body().is_some() {
                return Err("`let reply` has a let-else `else`".into());
            }
            let wrapped = scan
                .nodes()
                .kind(Kind::Async)
                .iter()
                .find(|a| a.at().start == init.at().start)
                .is_some_and(|a| {
                    // `async {`: a `move` block would take the request's buffers.
                    a.text()
                        .strip_prefix("async")
                        .is_some_and(|rest| rest.trim_start().starts_with('{'))
                        && a.chain_names() == ["await", "map_err", "?"]
                        && a.chain()[1].arg(0).is_some_and(|g| g.is("pr_post_error"))
                        && a.chain()[2].at() == init.at()
                });
            if !wrapped {
                return Err(
                    "`let reply` is not `async { .. }.await.map_err(pr_post_error)?`".into(),
                );
            }
            let after = |n: &Node| n.at().start >= w.at().end;
            if scan
                .nodes()
                .kind(Kind::Try)
                .iter()
                .any(|t| t.at().end > w.at().end)
            {
                return Err("a `?` after the wrap".into());
            }
            if !scan
                .calls("created_pr_ref")
                .iter()
                .any(|c| c.args_are(&["&reply"]) && after(&c))
            {
                return Err("no `created_pr_ref(&reply)` after the wrap".into());
            }
            Ok(())
        }
        let scan = Scan::body("bitbucket.rs: create_pr", &pr);
        let unpushed = crate::source_scan::open_text(&scan)
            .replace("run_git_mutating_with_creds_for_branch", "other_push");
        flips(&led, &scan, &unpushed, "no push", "no push in reach");
        if let Err(e) = led(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let slot = scan
            .reach("run_git_mutating_with_creds_for_branch")
            .expect_one()
            .arg(1)
            .unwrap()
            .at();
        let in_arg = spliced(
            &pr,
            slot.start..slot.end,
            "{ repo_base(repo_path).await?; repo_path }",
        );
        assert_ne!(in_arg, pr);
        assert_eq!(
            led(&Scan::body("bitbucket.rs: create_pr", &in_arg)),
            Err("the push holds a `?` in its arguments".to_string()),
            "a `?` in the push's arguments must flip"
        );
        let let_else = pr.replacen(
            ".map_err(pr_post_error)?;",
            ".map_err(pr_post_error)? else { unreachable!() };",
            1,
        );
        assert_ne!(let_else, pr);
        assert_eq!(
            led(&Scan::body("bitbucket.rs: create_pr", &let_else)),
            Err("`let reply` has a let-else `else`".to_string()),
            "a let-else reply must flip"
        );
        for (what, from, to, clause) in [
            (
                "an annotated reply",
                "let reply = async {",
                "let reply: _ = async {",
                "the statement after the push is not `let reply`",
            ),
            (
                "a moving async block",
                "let reply = async {",
                "let reply = async move {",
                "`let reply` is not `async { .. }.await.map_err(pr_post_error)?`",
            ),
        ] {
            let mutant = pr.replacen(from, to, 1);
            assert_ne!(mutant, pr, "{what}");
            assert_eq!(
                led(&Scan::body("bitbucket.rs: create_pr", &mutant)),
                Err(clause.to_string()),
                "{what} must flip"
            );
        }
        let in_macro = pr.replacen(
            "    created_pr_ref(&reply)",
            "    macro_rules! read {\n        ($e:expr) => {\n            $e.await?\n        };\n    }\n    \
             read!(repo_base(repo_path));\n    created_pr_ref(&reply)",
            1,
        );
        assert_ne!(in_macro, pr, "a `?` in a local macro");
        assert_eq!(
            led(&Scan::body("bitbucket.rs: create_pr", &in_macro)),
            Err("a `?` after the wrap".to_string()),
            "a `?` in a local macro after the wrap must flip"
        );
        let push = pr.find("run_git_mutating_with_creds_for_branch(").unwrap();
        let at = pr[push..].find(".await?;").unwrap() + push + ".await?;".len();
        let read = spliced(&pr, at..at, "\n    repo_base(repo_path).await?;");
        let opens = scan
            .reach("run_git_mutating_with_creds_for_branch")
            .expect_first()
            .at()
            .start;
        let awaited = at - ".await?;".len();
        let unpushed = "the push is not an `.await?` statement";
        let unnamed =
            "the first push is not a `leased_run_git_mutating_with_creds_for_branch` call";
        let spelled = "crate::git::remote::leased_run_git_mutating_with_creds_for_branch(";
        for (what, mutant, clause) in [
            (
                "a method-form push",
                pr.replacen(
                    spelled,
                    "x.leased_run_git_mutating_with_creds_for_branch(",
                    1,
                ),
                unnamed,
            ),
            (
                "a longer-named push",
                pr.replacen(
                    spelled,
                    "crate::git::remote::xleased_run_git_mutating_with_creds_for_branch(",
                    1,
                ),
                unnamed,
            ),
            (
                "a read after the push",
                read,
                "the statement after the push is not `let reply`",
            ),
            (
                "a read after the wrap",
                pr.replacen(
                    "created_pr_ref(&reply)",
                    "repo_base(repo_path).await?; created_pr_ref(&reply)",
                    1,
                ),
                "a `?` after the wrap",
            ),
            (
                "another mapper",
                pr.replacen("map_err(pr_post_error)", "map_err(pr_failed)", 1),
                "`let reply` is not `async { .. }.await.map_err(pr_post_error)?`",
            ),
            (
                "another reply read",
                pr.replacen("created_pr_ref(&reply)", "created_pr_ref(&body)", 1),
                "no `created_pr_ref(&reply)` after the wrap",
            ),
            (
                "a bound push",
                spliced(&pr, opens..opens, "let _ = "),
                unpushed,
            ),
            (
                "a discarded push",
                spliced(&pr, awaited..at, ".await.ok();"),
                unpushed,
            ),
            (
                "a compared wrap",
                pr.replacen(
                    "map_err(pr_post_error)?;",
                    "map_err(pr_post_error)? == x;",
                    1,
                ),
                "`let reply` is not `async { .. }.await.map_err(pr_post_error)?`",
            ),
            (
                "a `?` past the wrap in a block opened before it",
                format!("{}async {{ {}\n}}\n.await?", &pr[..opens], &pr[opens..]),
                "a `?` after the wrap",
            ),
        ] {
            assert_ne!(mutant, pr, "{}: {what}", scan.label());
            let got = led(&Scan::body(scan.label(), &mutant));
            assert_eq!(
                got,
                Err(clause.to_string()),
                "{}: {what} must flip",
                scan.label()
            );
        }
    }

    fn clone_body(body: &AppResult<String>) -> AppResult<String> {
        match body {
            Ok(text) => Ok(text.clone()),
            Err(e) => Err(AppError::Bitbucket(e.to_string())),
        }
    }

    #[test]
    fn repo_name_grammar_matches_slug_rules() {
        assert!(is_valid_repo_name("MyRepo"));
        assert!(is_valid_repo_name("my-repo_1.2"));
        assert!(is_valid_repo_name("a"));
        // Must start with a letter or digit.
        assert!(!is_valid_repo_name("-lead"));
        assert!(!is_valid_repo_name(".dot"));
        assert!(!is_valid_repo_name(""));
        // No spaces or slashes (the server would slugify, but we reject up front).
        assert!(!is_valid_repo_name("has space"));
        assert!(!is_valid_repo_name("ws/repo"));
    }

    #[test]
    fn branch_restriction_body_carries_full_shape_with_and_without_value() {
        // `require_approvals_to_merge` with a value.
        let body = build_branch_restriction_body("require_approvals_to_merge", "main", Some(1));
        assert_eq!(body["kind"], "require_approvals_to_merge");
        assert_eq!(body["branch_match_kind"], "glob");
        assert_eq!(body["pattern"], "main");
        assert!(body["users"].as_array().unwrap().is_empty());
        assert!(body["groups"].as_array().unwrap().is_empty());
        assert_eq!(body["value"], 1);

        // `push` with no value → value is explicit null (not omitted).
        let body = build_branch_restriction_body("push", "release/*", None);
        assert_eq!(body["kind"], "push");
        assert_eq!(body["pattern"], "release/*");
        assert!(body["value"].is_null());
    }

    #[test]
    fn branch_restriction_maps_numeric_id_to_string() {
        let raw: BbBranchRestrictionRaw = serde_json::from_str(
            r#"{"id":123456789,"kind":"push","pattern":"main","branch_match_kind":"glob","value":null}"#,
        )
        .unwrap();
        let r = from_bb_branch_restriction(raw);
        assert_eq!(r.id, "123456789");
        assert_eq!(r.kind, "push");
        assert_eq!(r.pattern, "main");
        assert_eq!(r.value, None);

        let raw: BbBranchRestrictionRaw = serde_json::from_str(
            r#"{"id":42,"kind":"require_approvals_to_merge","pattern":"main","branch_match_kind":"glob","value":2}"#,
        )
        .unwrap();
        let r = from_bb_branch_restriction(raw);
        assert_eq!(r.id, "42");
        assert_eq!(r.value, Some(2));
    }

    #[test]
    fn schedule_create_body_rides_ref_name_into_selector() {
        let body = build_schedule_create_body("main", "0 0 12 * * ?", true);
        assert_eq!(body["type"], "pipeline_schedule");
        assert_eq!(body["enabled"], true);
        assert_eq!(body["cron_pattern"], "0 0 12 * * ?");
        assert_eq!(body["target"]["type"], "pipeline_ref_target");
        assert_eq!(body["target"]["ref_type"], "branch");
        assert_eq!(body["target"]["ref_name"], "main");
        // The selector pattern MUST equal the ref_name (validated live).
        assert_eq!(body["target"]["selector"]["type"], "branches");
        assert_eq!(body["target"]["selector"]["pattern"], "main");
    }

    #[test]
    fn hook_body_carries_full_shape() {
        let input: BitbucketHookInput = serde_json::from_str(
            r#"{"description":"CI","url":"https://x.dev/h","active":true,
                "events":["repo:push","pullrequest:created"],"skipCertVerification":false}"#,
        )
        .unwrap();
        let body = build_hook_body(&input);
        assert_eq!(body["description"], "CI");
        assert_eq!(body["url"], "https://x.dev/h");
        assert_eq!(body["active"], true);
        assert_eq!(body["events"][0], "repo:push");
        assert_eq!(body["events"][1], "pullrequest:created");
        assert_eq!(body["skip_cert_verification"], false);
    }

    #[test]
    fn settings_mapping_absorbs_null_scalars() {
        // Bitbucket nulls description/website/language rather than omitting them.
        let raw: BbRepoSettingsRaw = serde_json::from_str(
            r#"{
                "name":"My Repo","slug":"my-repo","full_name":"ws/my-repo",
                "description":null,"website":null,"language":null,
                "is_private":true,"fork_policy":"no_public_forks",
                "mainbranch":{"name":"main"},
                "project":{"key":"PROJ","name":"Project X"},
                "links":{"html":{"href":"https://bitbucket.org/ws/my-repo"}}
            }"#,
        )
        .unwrap();
        let s = settings_from_repo(raw);
        assert_eq!(s.name, "My Repo");
        assert_eq!(s.slug, "my-repo");
        assert_eq!(s.description, "");
        assert_eq!(s.website, "");
        assert_eq!(s.language, "");
        assert!(s.is_private);
        assert_eq!(s.fork_policy, "no_public_forks");
        assert_eq!(s.main_branch, "main");
        assert_eq!(s.project_key, "PROJ");
        assert_eq!(s.project_name, "Project X");
        assert_eq!(s.web_url, "https://bitbucket.org/ws/my-repo");
    }

    #[test]
    fn visibility_probe_reads_is_private_and_errors_when_undeterminable() {
        // Present → decodes to the boolean.
        let private: BbRepoVisibility = serde_json::from_str(r#"{"is_private":true}"#).unwrap();
        assert_eq!(private.is_private, Some(true));
        let public: BbRepoVisibility = serde_json::from_str(r#"{"is_private":false}"#).unwrap();
        assert_eq!(public.is_private, Some(false));
        // Missing OR explicit null → None, so the command errors rather than
        // guessing "public" for a repo whose visibility we can't read.
        let missing: BbRepoVisibility = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(missing.is_private, None);
        let null: BbRepoVisibility = serde_json::from_str(r#"{"is_private":null}"#).unwrap();
        assert_eq!(null.is_private, None);
    }

    #[test]
    fn settings_update_body_conditionally_includes_forkpolicy_and_mainbranch() {
        let input = BitbucketRepoSettingsInput {
            description: "d".into(),
            website: "w".into(),
            language: "rust".into(),
            fork_policy: "allow_forks".into(),
            main_branch: "develop".into(),
        };
        let body = build_settings_update_body(&input);
        assert_eq!(body["description"], "d");
        assert_eq!(body["website"], "w");
        assert_eq!(body["language"], "rust");
        assert_eq!(body["fork_policy"], "allow_forks");
        assert_eq!(body["mainbranch"]["type"], "branch");
        assert_eq!(body["mainbranch"]["name"], "develop");

        // Empty fork_policy / main_branch are omitted (an empty repo has no branch).
        let input = BitbucketRepoSettingsInput {
            description: "d".into(),
            website: "".into(),
            language: "".into(),
            fork_policy: "".into(),
            main_branch: "".into(),
        };
        let body = build_settings_update_body(&input);
        assert!(body.get("fork_policy").is_none());
        assert!(body.get("mainbranch").is_none());
    }

    #[test]
    fn secured_pipeline_variable_hides_its_value() {
        // An unsecured variable keeps its value.
        let raw: BbPipelineVariableRaw = serde_json::from_str(
            r#"{"uuid":"{v1}","key":"PLAIN","value":"hello","secured":false}"#,
        )
        .unwrap();
        let v = from_bb_pipeline_variable(raw);
        assert_eq!(v.value.as_deref(), Some("hello"));
        assert!(!v.secured);

        // A secured variable forces value to None even if the JSON carried one.
        let raw: BbPipelineVariableRaw =
            serde_json::from_str(r#"{"uuid":"{v2}","key":"SECRET","secured":true}"#).unwrap();
        let v = from_bb_pipeline_variable(raw);
        assert_eq!(v.value, None);
        assert!(v.secured);
    }

    #[test]
    fn repo_admin_matches_slug_exactly_and_case_insensitively() {
        let repos = vec![
            BbRepoSlug {
                slug: "other".into(),
            },
            BbRepoSlug {
                slug: "My-Repo".into(),
            },
        ];
        // Exact.
        assert!(repo_admin_matches(&repos, "My-Repo"));
        // Case-insensitive.
        assert!(repo_admin_matches(&repos, "my-repo"));
        // Not present.
        assert!(!repo_admin_matches(&repos, "nope"));
        // Empty list = not an admin.
        assert!(!repo_admin_matches(&[], "my-repo"));
    }

    #[test]
    fn rename_rewrites_https_and_scp_origin_urls_preserving_scheme() {
        // HTTPS form.
        assert_eq!(
            rewritten_origin_url("https://bitbucket.org/ws/old.git", "ws", "new"),
            Some("https://bitbucket.org/ws/new.git".to_string())
        );
        // HTTPS with an embedded user (some clones carry one) — the rebuilt URL is
        // the canonical host form.
        assert_eq!(
            rewritten_origin_url("https://user@bitbucket.org/ws/old.git", "ws", "new"),
            Some("https://bitbucket.org/ws/new.git".to_string())
        );
        // scp-style SSH form keeps the user@host prefix.
        assert_eq!(
            rewritten_origin_url("git@bitbucket.org:ws/old.git", "ws", "new"),
            Some("git@bitbucket.org:ws/new.git".to_string())
        );
        // `ssh://` form with userinfo preserves the `git@` prefix.
        assert_eq!(
            rewritten_origin_url("ssh://git@bitbucket.org/ws/old.git", "ws", "new"),
            Some("ssh://git@bitbucket.org/ws/new.git".to_string())
        );
        // `ssh://` form without userinfo emits the bare host.
        assert_eq!(
            rewritten_origin_url("ssh://bitbucket.org/ws/old.git", "ws", "new"),
            Some("ssh://bitbucket.org/ws/new.git".to_string())
        );
        // A non-Bitbucket `ssh://` host must NOT be clobbered.
        assert_eq!(
            rewritten_origin_url("ssh://git@example.com/ws/old.git", "ws", "new"),
            None
        );
        // An unrecognized URL is left alone (None).
        assert_eq!(rewritten_origin_url("/local/path", "ws", "new"), None);
        // A non-Bitbucket https host (e.g. a corporate proxy) must NOT be clobbered.
        assert_eq!(
            rewritten_origin_url("https://git-proxy.corp.example.com/ws/old.git", "ws", "new"),
            None
        );
        // A non-Bitbucket scp host (github) must NOT be clobbered.
        assert_eq!(
            rewritten_origin_url("git@github.com:ws/old.git", "ws", "new"),
            None
        );
    }

    #[test]
    fn workspace_membership_carries_administrator_flag() {
        let page: BbPage<BbWorkspaceMembership> = serde_json::from_str(
            r#"{"values":[
                {"administrator":true,"workspace":{"slug":"team-a"}},
                {"administrator":false,"workspace":{"slug":"team-b"}},
                {"administrator":true,"workspace":{"slug":""}},
                {"administrator":true}
            ]}"#,
        )
        .unwrap();
        let out: Vec<BitbucketWorkspace> = page
            .values
            .into_iter()
            .filter_map(from_bb_workspace_membership)
            .collect();
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].slug, "team-a");
        assert!(out[0].administrator);
        assert_eq!(out[1].slug, "team-b");
        assert!(!out[1].administrator);
    }

    #[test]
    fn page_envelope_reads_next_link() {
        let page: BbPage<BbWorkspace> = serde_json::from_str(
            r#"{"values":[{"slug":"team-a"}],
                "next":"https://api.bitbucket.org/2.0/user/workspaces?page=2"}"#,
        )
        .unwrap();
        assert_eq!(page.values.len(), 1);
        assert_eq!(
            page.next.as_deref(),
            Some("https://api.bitbucket.org/2.0/user/workspaces?page=2")
        );
    }

    #[test]
    fn next_page_url_follows_only_a_link_on_the_api_base() {
        // No `next` key at all — the last page.
        assert_eq!(next_page_url(None), None);
        // An EMPTY `next` is also end-of-pages; following it would re-GET the API base.
        assert_eq!(next_page_url(Some(String::new())), None);
        // Off-host: the request would hand this stranger the user's Basic credentials.
        assert_eq!(
            next_page_url(Some(
                "https://evil.example/2.0/user/workspaces?page=2".to_string()
            )),
            None
        );
        let link = "https://api.bitbucket.org/2.0/user/workspaces?page=2";
        assert_eq!(
            next_page_url(Some(link.to_string())),
            Some(link.to_string())
        );
    }

    #[test]
    fn page_envelope_without_next_is_the_last_page() {
        let page: BbPage<BbWorkspace> =
            serde_json::from_str(r#"{"values":[{"slug":"team-a"}]}"#).unwrap();
        assert_eq!(page.values.len(), 1);
        assert!(page.next.is_none());
    }

    #[test]
    fn hook_mapping_defaults_empty_events_and_flags() {
        let raw: BbHookRaw = serde_json::from_str(
            r#"{"uuid":"{h1}","description":"CI","url":"https://x.dev","active":true,
                "events":["repo:push"],"skip_cert_verification":false}"#,
        )
        .unwrap();
        let h = from_bb_hook(raw);
        assert_eq!(h.uuid, "{h1}");
        assert_eq!(h.events, vec!["repo:push".to_string()]);
        assert!(h.active);
        assert!(!h.skip_cert_verification);
    }

    #[test]
    fn fork_page_maps_values_and_skips_malformed() {
        let page: BbForkPage = serde_json::from_str(
            r#"{"size":37,"values":[
                {"full_name":"team-b/hello","is_private":true,
                 "updated_on":"2026-08-22T18:04:11.123456+00:00",
                 "mainbranch":{"name":"develop"},
                 "links":{"html":{"href":"https://bitbucket.org/team-b/hello"}}},
                {"is_private":false},
                {"full_name":"team-c/hello"}
            ]}"#,
        )
        .expect("a fork page with one malformed value still parses");
        assert_eq!(page.size, Some(37));
        let forks: Vec<ForgeForkEntry> = page
            .values
            .iter()
            .filter_map(fork_entry_from_repo)
            .collect();
        // The nameless value is skipped, not fatal.
        assert_eq!(forks.len(), 2);
        let first = &forks[0];
        assert_eq!(first.full_name, "team-b/hello");
        assert_eq!(first.web_url, "https://bitbucket.org/team-b/hello");
        assert_eq!(
            first.active_at.as_deref(),
            Some("2026-08-22T18:04:11.123456+00:00")
        );
        // Bitbucket Cloud has no stars, so the column is absent rather than zero.
        assert_eq!(first.stars, None);
        assert!(first.is_private);
        assert_eq!(first.default_branch.as_deref(), Some("develop"));
        // A sparse value keeps its identity and reports the rest as absent.
        assert_eq!(forks[1].full_name, "team-c/hello");
        assert_eq!(forks[1].active_at, None);
        assert_eq!(forks[1].default_branch, None);
        assert_eq!(forks[1].web_url, "");
        // A page without `size` is a NORMAL Bitbucket response, not an error — the
        // total rides through absent (`fork_activity` passes `page.size` straight to
        // `total_count`), never substituting the capped page's own length.
        let sizeless: BbForkPage =
            serde_json::from_str(r#"{"values":[{"full_name":"team-b/hello"}]}"#).unwrap();
        assert_eq!(sizeless.size, None);
        assert_eq!(sizeless.values.len(), 1);
    }
}

#[cfg(test)]
mod checkout_source_tests {
    use super::*;
    use crate::git::pr_checkout::{FetchFrom, SourceRef};

    /// Both arms fetch the head branch itself: from origin same-repo, from the fork's URL.
    #[test]
    fn bb_checkout_source_fetches_the_head_branch() {
        let branch = |r: &SourceRef| matches!(r, SourceRef::Branch(b) if b == "feat");
        let same = bb_checkout_source("feat".into(), None);
        assert!(branch(&same.source_ref));
        assert!(matches!(same.from, FetchFrom::Remote("origin")));
        assert!(!same.fork && same.same_repo && same.owner.is_none());
        let url = "https://bitbucket.org/alice/repo.git".to_string();
        let fork = bb_checkout_source("feat".into(), Some(("alice".into(), url.clone())));
        assert!(branch(&fork.source_ref));
        assert!(matches!(&fork.from, FetchFrom::BitbucketUrl(u) if *u == url));
        assert!(fork.fork && !fork.same_repo);
        assert_eq!(fork.owner.as_deref(), Some("alice"));
        // The pin rejects the other namespaces.
        assert!(!branch(&SourceRef::PullHead(7)));
        assert!(!branch(&SourceRef::MergeRequestHead(7)));
    }

    fn pr(source_repo: Option<&str>, dest_repo: Option<&str>, branch: &str) -> BbCheckoutPr {
        let repo = |r: Option<&str>| match r {
            Some(name) => serde_json::json!({ "full_name": name }),
            None => serde_json::Value::Null,
        };
        serde_json::from_value(serde_json::json!({
            "id": 7,
            "source": { "branch": { "name": branch }, "repository": repo(source_repo) },
            "destination": { "branch": { "name": "main" }, "repository": repo(dest_repo) },
        }))
        .expect("the fixture deserializes")
    }

    #[test]
    fn checkout_fields_refuse_a_missing_source_repository() {
        let fork = checkout_fields(&pr(Some("alice/repo"), Some("ws/repo"), "feat")).unwrap();
        assert_eq!(fork, ("feat".into(), "alice/repo".into(), "ws/repo".into()));
        let same = checkout_fields(&pr(Some("ws/repo"), Some("ws/repo"), " feat ")).unwrap();
        assert_eq!(same, ("feat".into(), "ws/repo".into(), "ws/repo".into()));

        let gone = checkout_fields(&pr(None, Some("ws/repo"), "feat")).unwrap_err();
        assert!(matches!(gone, AppError::InvalidArgument(_)));
        assert_eq!(
            gone.to_string(),
            "invalid argument: The pull request's source repository is no longer available on Bitbucket, so its branch can't be checked out."
        );
        let no_dst = checkout_fields(&pr(Some("ws/repo"), None, "feat")).unwrap_err();
        assert!(matches!(no_dst, AppError::Bitbucket(_)), "{no_dst:?}");
        let blank = checkout_fields(&pr(Some("ws/repo"), Some("ws/repo"), "  ")).unwrap_err();
        assert!(matches!(blank, AppError::Bitbucket(_)), "{blank:?}");
    }

    #[test]
    fn bb_pr_reads_null_reviewers_and_strings_as_defaults() {
        let read = |fields: &[&str]| {
            let mut body = serde_json::json!({ "id": 7 });
            for f in fields {
                body[*f] = serde_json::Value::Null;
            }
            serde_json::from_value::<BbPr>(body).unwrap_or_else(|e| panic!("{fields:?}: {e}"))
        };
        assert!(read(&["reviewers"]).reviewers.is_empty());
        assert_eq!(read(&["title"]).title, "");
        assert_eq!(read(&["state"]).state, "");
        assert_eq!(read(&["created_on"]).created_on, "");
        let all = read(&["reviewers", "title", "state", "created_on"]);
        assert_eq!(all.id, 7);
        assert!(all.reviewers.is_empty());
        assert_eq!(
            (all.title, all.state, all.created_on),
            (String::new(), String::new(), String::new())
        );
    }

    #[test]
    fn checkout_fields_ignore_nulls_in_fields_the_checkout_never_reads() {
        let body = serde_json::json!({
            "id": 7,
            "reviewers": null,
            "participants": null,
            "title": null,
            "source": {
                "branch": { "name": "feat" },
                "commit": null,
                "repository": { "full_name": "alice/repo" },
            },
            "destination": {
                "branch": null,
                "commit": { "hash": null },
                "repository": { "full_name": "ws/repo" },
            },
        });
        // The full PR shape still refuses this body for its null
        // `destination.commit.hash`, a field the checkout never reads; without that
        // nested commit it reads, so the top-level nulls pass.
        assert!(serde_json::from_value::<BbPr>(body.clone()).is_err());
        let mut no_commit = body.clone();
        no_commit["destination"]
            .as_object_mut()
            .unwrap()
            .remove("commit");
        assert!(serde_json::from_value::<BbPr>(no_commit).is_ok());
        let pr: BbCheckoutPr =
            serde_json::from_value(body).expect("nulls outside the checkout's fields deserialize");
        assert_eq!(
            checkout_fields(&pr).unwrap(),
            ("feat".into(), "alice/repo".into(), "ws/repo".into())
        );
        let null_name: BbCheckoutPr = serde_json::from_value(serde_json::json!({
            "source": { "branch": { "name": null }, "repository": null },
            "destination": null,
        }))
        .unwrap();
        assert!(matches!(
            checkout_fields(&null_name).unwrap_err(),
            AppError::Bitbucket(_)
        ));
    }

    #[test]
    fn fork_clone_url_requires_https_on_bitbucket_org() {
        let body = |links: serde_json::Value| serde_json::json!({ "links": links }).to_string();
        let ok = body(serde_json::json!({ "clone": [
            { "name": "ssh", "href": "git@bitbucket.org:alice/repo.git" },
            { "name": "https", "href": "https://alice@bitbucket.org/alice/repo.git" },
        ]}));
        assert_eq!(
            fork_clone_url(&ok).unwrap(),
            "https://bitbucket.org/alice/repo.git"
        );
        let upper = body(serde_json::json!({ "clone": [
            { "name": "https", "href": "HTTPS://bitbucket.org/alice/repo.git" },
        ]}));
        assert_eq!(
            fork_clone_url(&upper).unwrap(),
            "https://bitbucket.org/alice/repo.git"
        );
        let mixed = body(serde_json::json!({ "clone": [
            { "name": "https", "href": "HttpS://bitbucket.org/alice/repo.git" },
        ]}));
        assert_eq!(
            fork_clone_url(&mixed).unwrap(),
            "https://bitbucket.org/alice/repo.git"
        );
        for bad in [
            body(serde_json::json!({ "clone": [
                { "name": "ssh", "href": "git@bitbucket.org:alice/repo.git" },
            ]})),
            body(serde_json::json!({ "clone": [
                { "name": "https", "href": "https://evil.example/alice/repo.git" },
            ]})),
            body(serde_json::json!({ "clone": [
                { "name": "https", "href": "-uhttps://bitbucket.org/alice/repo.git" },
            ]})),
            body(serde_json::json!({})),
            "{}".to_string(),
            "not json".to_string(),
        ] {
            let err = fork_clone_url(&bad).expect_err(&bad);
            assert!(matches!(err, AppError::Bitbucket(_)), "{bad}: {err:?}");
        }
    }
}
