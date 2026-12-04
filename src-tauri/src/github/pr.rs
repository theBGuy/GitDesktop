use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::attachments::{
    attach_timeout, AttachForge, AttachmentRefs, CommentOutcome, EditOutcome, PrCreateOutcome,
    StagedRefs,
};
use crate::error::{AppError, AppResult};
use crate::forge::gitlab::null_to_default;
use crate::forge::model::{ForgeTimelineEventOut, ForgeUserRef};
use crate::forge::session::{classify_gh_failure, GhFailure};
use crate::forge::{c_quote_label, c_quote_path, validate_compare_branch};
use crate::git::runner::{run_git_raw, run_git_raw_input, DEFAULT_TIMEOUT, NETWORK_TIMEOUT};
use crate::github::issue::{map_reaction_groups, repo_owner_name, IssueReactions};
use crate::github::pr_search::{viewer_login_core, RawSearchAuthor};
use crate::github::project_item_edits::{graphql_input, GRAPHQL_INPUT_ARGS};
use crate::github::repo_meta::{
    invalidate_all_repo_meta_after, invalidate_repo_meta_after, write_was_attempted,
};
use crate::github::runner::{
    gh_auth_epoch_counter, gh_output_ok, run_gh, run_gh_input, run_gh_input_raw_on_host,
    run_gh_on_host, run_gh_raw, run_gh_raw_in_dir, run_gh_raw_on_host, GhOutput,
    GH_NETWORK_TIMEOUT, GH_TIMEOUT,
};
use crate::github::{gh_failure_reason, gh_unreadable};
use crate::state::AppState;

pub(crate) fn validate_branch(name: &str) -> AppResult<()> {
    // The shared ref validator (empty / leading `-` / refspec metacharacters);
    // remapped so this surface keeps its own wording.
    crate::git::branches::validate_ref_name(name)
        .map_err(|_| AppError::InvalidArgument(format!("invalid branch: {name}")))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhStatus {
    pub installed: bool,
    pub authenticated: bool,
    /// "owner/name" when this repo has a GitHub remote gh recognizes — or, signed
    /// out, a literal github.com origin, read locally.
    pub repo: Option<String>,
    /// The repo's GitHub host — "github.com" or an Enterprise server like
    /// "github.acme.com" — when it's a recognized GitHub repo. gh derives it
    /// from the repo's remote, so we don't assume github.com anywhere.
    pub host: Option<String>,
    /// The active account's login on this repo's host, when it can be determined.
    pub login: Option<String>,
    /// Set when the repo lookup failed on a positively-identified class.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_error: Option<crate::forge::model::ProbeError>,
    /// The GraphQL bucket's reset in Unix epoch seconds, present only beside
    /// `probeError: rateLimited` when the probe supplies a bounded future reset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepoView {
    name_with_owner: String,
    url: String,
}

/// The host of a repo URL like `https://github.acme.com/owner/repo` →
/// `github.acme.com`, lowercased. `None` when there's no parseable host.
///
/// Delegates to [`crate::forge::remote_host`] so this module's host spelling can't
/// drift from the one the rest of the app persists, gates and routes on — both
/// callers compare the result (against `gh auth status` hosts, and against the
/// `github.com` default that decides whether `--hostname` is passed), and two
/// spellings of one host compare unequal.
fn host_from_url(url: &str) -> Option<String> {
    crate::forge::remote_host(url)
}

/// Probes the GitHub CLI: present on PATH, logged in, and pointing at a
/// GitHub repo. Drives whether the PR features are offered at all. Host-aware:
/// resolves the repo's host (github.com or Enterprise) and the active login on
/// that host.
pub async fn gh_status(repo_path: String) -> AppResult<GhStatus> {
    match run_gh_raw(None, &["--version"], GH_TIMEOUT).await {
        Err(AppError::GhNotFound) => {
            return Ok(GhStatus {
                installed: false,
                authenticated: false,
                repo: None,
                host: None,
                login: None,
                probe_error: None,
                reset_at: None,
            });
        }
        Err(e) => return Err(e),
        Ok(_) => {}
    }

    // Sign-in is judged on the repo's own host, so a broken account on another gh
    // host can't gate this repo. The hint only keys the auth read — `host` below
    // stays canonical from the view URL.
    let host_hint = crate::forge::session::github_host_for_repo(&repo_path).await;
    // A probe that couldn't reach the host rejects rather than reading signed-out: the
    // frontend keeps its last good status through an outage instead of unmounting.
    let host_auth = crate::forge::session::github_auth_on_host(&host_hint).await?;

    // Fallback when per-host truth is unavailable (old gh without `--json`, an
    // inconclusive probe, an unregistered host): `gh auth status` exits non-zero when
    // ANY host's account errors, so this arm deliberately keeps the host-global gate.
    // Its report (stderr on old gh, stdout on newer) names the account(s) per host.
    let (authenticated, accounts) = match &host_auth {
        Some(auth) => (auth.authenticated, Vec::new()),
        None => {
            let out = run_gh_raw(None, &["auth", "status"], GH_TIMEOUT).await?;
            let report = format!("{}\n{}", out.stdout_lossy(), out.stderr);
            fallback_auth_outcome(out.code, &report)?
        }
    };

    // Pin the origin slug POSITIONALLY (`gh repo view <slug>` — the `repo` family
    // has no `-R`): a bare `gh repo view` on a fork with an `upstream` remote
    // resolves to the PARENT, so repo/host would name the upstream. Best-effort:
    // an unparseable origin leaves both unresolved.
    let (repo, host, probe_error) = if authenticated {
        match crate::github::gh_origin_slug(&repo_path).await {
            Ok(slug) => repo_view_outcome(
                run_gh_raw(
                    Some(&repo_path),
                    &["repo", "view", &slug, "--json", "nameWithOwner,url"],
                    GH_TIMEOUT,
                )
                .await,
            )?,
            Err(_) => (None, None, None),
        }
    } else {
        // Signed out, `gh repo view` can't answer, but a github.com origin names its
        // repo and host locally — so links keep working, as GitLab's and Bitbucket's do.
        match crate::git::remote::git_remote_url(repo_path.clone(), "origin".into()).await {
            Ok(url) => match local_github_repo(&url) {
                Some((repo, host)) => (Some(repo), Some(host), None),
                None => (None, None, None),
            },
            Err(_) => (None, None, None),
        }
    };

    let reset_at = if let Some(args) = graphql_reset_probe_args(probe_error, &host_hint) {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let probe = run_gh_raw(Some(&repo_path), &args, GH_TIMEOUT).await;
        graphql_reset_at(probe, chrono::Utc::now().timestamp())
    } else {
        None
    };

    // The active login on the repo's host (each host has its own active
    // account); the text fallback takes any active account when the host is unknown.
    // The JSON arm keys on `host_hint`, not the view-URL `host`, so under a
    // GH_HOST-style override the login and `host` can name different hosts.
    let login = match host_auth {
        Some(auth) => auth.login,
        None => accounts
            .iter()
            .find(|a| a.active && host.as_deref() == Some(a.host.as_str()))
            .or_else(|| accounts.iter().find(|a| a.active))
            .map(|a| a.login.clone()),
    };

    Ok(GhStatus {
        installed: true,
        authenticated,
        repo,
        host,
        login,
        probe_error,
        reset_at,
    })
}

fn graphql_reset_probe_args(
    probe_error: Option<crate::forge::model::ProbeError>,
    host_hint: &str,
) -> Option<[String; 4]> {
    if !matches!(
        probe_error,
        Some(crate::forge::model::ProbeError::RateLimited)
    ) || !crate::forge::is_safe_authority(host_hint)
        || host_hint.starts_with('-')
    {
        return None;
    }
    // The host comes from the origin URL, so it is gated above (host charset,
    // no leading `-`) and rides as ONE `--hostname=` argv, so its meaning never
    // depends on how a CLI parses a dash-led value in a separate argv.
    Some([
        "api".into(),
        "-i".into(),
        "rate_limit".into(),
        format!("--hostname={host_hint}"),
    ])
}

fn graphql_reset_at(result: AppResult<crate::github::runner::GhOutput>, now: i64) -> Option<i64> {
    let out = result.ok()?;
    if out.code != 0 {
        return None;
    }
    let response = out.stdout_lossy();
    let (_, body) = crate::github::runner::split_response(&response);
    let (remaining, reset) =
        crate::github::runner::probe_reading(body, crate::github::runner::Bucket::Graphql)?;
    (remaining == 0
        && reset > now
        && reset <= now.saturating_add(crate::github::runner::MAX_HOLD_SECS))
    .then_some(reset)
}

/// The `(owner/repo, host)` a remote URL names, read without gh or the network — only
/// for the literal github.com host ([`is_canonical_github_remote`]), since an
/// Enterprise host or an SSH alias can't be confirmed as GitHub from its URL. Pure.
fn local_github_repo(url: &str) -> Option<(String, String)> {
    if !is_canonical_github_remote(url) {
        return None;
    }
    let slug = crate::forge::remote_path(url)?;
    super::valid_github_slug(&slug).then(|| (slug, "github.com".to_string()))
}

/// The host-global `gh auth status` fallback's `(authenticated, accounts)`. A failing
/// report worded like a transport failure rejects under the same contract as the
/// per-host probe: the sign-in is unknown, never signed-out.
fn fallback_auth_outcome(code: i32, report: &str) -> AppResult<(bool, Vec<ParsedAccount>)> {
    if code != 0 {
        let transport_residue = crate::forge::session::gh_text_transport_residue(report);
        if crate::forge::session::gh_error_is_network(Some(&transport_residue)) {
            return Err(AppError::Gh(
                "Couldn't reach GitHub to check the sign-in.".to_string(),
            ));
        }
    }
    Ok((code == 0, parse_auth_accounts(report)))
}

enum RepoViewOutcome {
    Transport(AppError),
    RateLimited,
    Unresolved,
    Resolved(String, Option<String>),
}

fn classify_repo_view(result: AppResult<crate::github::runner::GhOutput>) -> RepoViewOutcome {
    let out = match result {
        Ok(out) => out,
        Err(error) => return RepoViewOutcome::Transport(error),
    };
    if out.code != 0 {
        return match classify_gh_failure(&out.stderr) {
            GhFailure::RateLimited => RepoViewOutcome::RateLimited,
            GhFailure::NotFound | GhFailure::Answered => RepoViewOutcome::Unresolved,
            GhFailure::Transport => RepoViewOutcome::Transport(AppError::Gh(
                "Couldn't reach GitHub to look up the repository.".to_string(),
            )),
        };
    }
    match serde_json::from_str::<RepoView>(&out.stdout_lossy()) {
        Ok(view) => {
            let host = host_from_url(&view.url);
            RepoViewOutcome::Resolved(view.name_with_owner, host)
        }
        Err(_) => RepoViewOutcome::Unresolved,
    }
}

/// Transport failures reject so status observers retain their last-good data.
/// Rate limits and unresolved repositories remain answered probes.
pub(crate) fn repo_view_outcome(
    result: AppResult<crate::github::runner::GhOutput>,
) -> AppResult<(
    Option<String>,
    Option<String>,
    Option<crate::forge::model::ProbeError>,
)> {
    match classify_repo_view(result) {
        RepoViewOutcome::Transport(error) => Err(error),
        RepoViewOutcome::RateLimited => Ok((
            None,
            None,
            Some(crate::forge::model::ProbeError::RateLimited),
        )),
        RepoViewOutcome::Unresolved => Ok((None, None, None)),
        RepoViewOutcome::Resolved(repo, host) => Ok((Some(repo), host, None)),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhRepo {
    pub name_with_owner: String,
    pub owner: String,
    pub name: String,
    pub private: bool,
    pub archived: bool,
    pub fork: bool,
    pub clone_url: String,
    pub ssh_url: String,
    pub description: Option<String>,
    /// ISO-8601 last-push time, for recency sorting.
    pub pushed_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhRepoList {
    /// The signed-in user's login, so the UI can list their own repos first.
    pub viewer: String,
    pub repos: Vec<GhRepo>,
}

/// Memoized 60s per auth epoch and shared by the repo list and the owned-namespace read;
/// fork lookup reads fresh through `gh_viewer_login_fresh`.
/// Errors when `gh` can't answer; an empty-but-successful answer passes through uncached,
/// so callers decide the fallout.
pub async fn gh_viewer_login() -> AppResult<String> {
    viewer_login_core(None, GH_TIMEOUT).await
}

/// A just-created fork must be located under the currently active account.
pub(crate) async fn gh_viewer_login_fresh() -> AppResult<String> {
    Ok(run_gh(None, &["api", "user", "-q", ".login"], GH_TIMEOUT)
        .await?
        .stdout_lossy()
        .trim()
        .to_string())
}

/// Every repository the signed-in user can access (owned, collaborator, and
/// org member), newest-push first, plus the viewer's login. Used by the
/// clone dialog's GitHub.com tab. `--paginate` merges all pages into one
/// JSON array.
#[tauri::command]
pub async fn gh_list_repos() -> AppResult<GhRepoList> {
    // The viewer's login is cheap and lets the UI group their repos first.
    let viewer = gh_viewer_login().await?;

    let out = run_gh(
        None,
        &[
            "api",
            "--paginate",
            "-X",
            "GET",
            "user/repos",
            "-f",
            "per_page=100",
            "-f",
            "affiliation=owner,collaborator,organization_member",
            "-f",
            "sort=pushed",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;

    #[derive(Deserialize)]
    struct ApiOwner {
        login: String,
    }
    #[derive(Deserialize)]
    struct ApiRepo {
        full_name: String,
        name: String,
        owner: ApiOwner,
        private: bool,
        archived: bool,
        fork: bool,
        clone_url: String,
        ssh_url: String,
        description: Option<String>,
        pushed_at: Option<String>,
    }
    let parsed: Vec<ApiRepo> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "your repositories",
            format!("could not parse your repositories: {e}"),
        )
    })?;
    let repos = parsed
        .into_iter()
        .map(|r| GhRepo {
            name_with_owner: r.full_name,
            owner: r.owner.login,
            name: r.name,
            private: r.private,
            archived: r.archived,
            fork: r.fork,
            clone_url: r.clone_url,
            ssh_url: r.ssh_url,
            description: r.description,
            pushed_at: r.pushed_at,
        })
        .collect();
    Ok(GhRepoList { viewer, repos })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhAccount {
    /// The host this account is signed in to ("github.com" or an Enterprise
    /// server). Accounts are grouped by host in the UI and switched per host.
    pub host: String,
    pub login: String,
    pub active: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhAccounts {
    /// gh's version (e.g. "2.18.1"), "" when gh isn't installed.
    pub version: String,
    pub accounts: Vec<GhAccount>,
}

/// gh's version from `gh --version`'s first line ("gh version 2.18.1 (2022-10-20)"
/// gives "2.18.1"), or "" when that line has no third token.
fn parse_gh_version(stdout: &str) -> String {
    stdout
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(2))
        .unwrap_or("")
        .to_string()
}

/// The gh CLI's signed-in accounts and version (account switching needs
/// gh ≥ 2.40).
#[tauri::command]
pub async fn gh_accounts() -> AppResult<GhAccounts> {
    let version = match run_gh_raw(None, &["--version"], GH_TIMEOUT).await {
        Err(AppError::GhNotFound) => {
            return Ok(GhAccounts {
                version: String::new(),
                accounts: Vec::new(),
            });
        }
        Err(e) => return Err(e),
        Ok(out) => parse_gh_version(&out.stdout_lossy()),
    };
    let accounts = match run_gh_raw(None, &["auth", "status"], GH_TIMEOUT).await {
        Ok(out) => {
            let report = format!("{}\n{}", out.stdout_lossy(), out.stderr);
            parse_auth_accounts(&report)
                .into_iter()
                .map(|a| GhAccount {
                    host: a.host,
                    login: a.login,
                    active: a.active,
                })
                .collect()
        }
        Err(_) => Vec::new(),
    };
    Ok(GhAccounts { version, accounts })
}

/// Switches the active gh account on a specific host (gh ≥ 2.40; older gh
/// errors, which the UI surfaces with an upgrade hint). The host is required so
/// switching works on Enterprise servers, not just github.com.
#[tauri::command]
pub async fn gh_switch_account(host: String, login: String) -> AppResult<()> {
    if login.is_empty() || !login.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(AppError::InvalidArgument(format!("invalid login: {login}")));
    }
    // A hostname: letters, digits, dots, hyphens (no slashes, spaces, or flags).
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err(AppError::InvalidArgument(format!("invalid host: {host}")));
    }
    run_gh(
        None,
        &["auth", "switch", "--hostname", &host, "--user", &login],
        GH_TIMEOUT,
    )
    .await?;
    Ok(())
}

/// One account from a `gh auth status` report.
pub(crate) struct ParsedAccount {
    pub(crate) host: String,
    pub(crate) login: String,
    pub(crate) active: bool,
}

/// Accounts from a `gh auth status` report, with the active one per host
/// flagged. Handles both formats: old gh prints "Logged in to <host> as
/// <login>", gh 2.40+ prints "Logged in to <host> account <login>" with a
/// separate "Active account: true" line per account.
pub(crate) fn parse_auth_accounts(report: &str) -> Vec<ParsedAccount> {
    let mut accounts: Vec<ParsedAccount> = Vec::new();
    for line in report.lines() {
        if let Some(after) = line.split_once("Logged in to ").map(|(_, rest)| rest) {
            // after = "<host> as <login> (...)" (old gh) or
            //         "<host> account <login> (...)" (gh 2.40+).
            let host = after.split_whitespace().next().unwrap_or("").to_string();
            let login = after
                .split_once(" as ")
                .or_else(|| after.split_once(" account "))
                .map(|(_, rest)| rest)
                .and_then(|rest| rest.split_whitespace().next())
                .unwrap_or("")
                .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                .to_string();
            if !host.is_empty() && !login.is_empty() {
                accounts.push(ParsedAccount {
                    host,
                    login,
                    active: false,
                });
            }
        } else if line.contains("Active account: true") {
            if let Some(last) = accounts.last_mut() {
                last.active = true;
            }
        }
    }
    // Old gh (<2.40) has no "Active account" line and one account per host —
    // each is the active account for its own host.
    if !accounts.is_empty() && !accounts.iter().any(|a| a.active) {
        for a in &mut accounts {
            a.active = true;
        }
    }
    accounts
}

// Failures that can leave a created repository behind need the hedge; failures
// that cannot must retain their original kind.
fn gh_publish_create_error(name: &str, error: AppError) -> AppError {
    match error {
        AppError::Gh(message) => AppError::Gh(format!(
            "{message}\nThe GitHub repository {name} may have been created before publishing failed. \
             Check your repositories on GitHub before retrying."
        )),
        AppError::Timeout(seconds) => AppError::Gh(format!(
            "GitHub CLI timed out after {seconds}s.\nThe GitHub repository {name} may have been created before publishing failed. \
             Check your repositories on GitHub before retrying."
        )),
        other => other,
    }
}

// Create and push succeeded, so every variant becomes Gh to lead with that fact;
// unit variants cannot carry it. The kind change affects only the label, while
// the original error's Display retains its information below the headline.
fn gh_publish_url_error(name: &str, error: AppError) -> AppError {
    AppError::Gh(format!(
        "The GitHub repository {name} was created and pushed, but its URL could not be read back.\n{error}"
    ))
}

// The push ran after the create, so every variant (Busy and Timeout included) must
// lead with the repository left behind, with no retry advice on a publishing refusal
// since a retry is refused again; the original error's Display follows.
fn gh_publish_push_error(name: &str, error: AppError) -> AppError {
    if crate::git::remote::is_publishing_refusal(&error) {
        return AppError::Gh(format!(
            "Publishing didn't finish, but the GitHub repository {name} WAS created and origin points at it.\n{error}"
        ));
    }
    AppError::Gh(format!(
        "The GitHub repository {name} WAS created and origin points at it — retry the push.\n{error}"
    ))
}

/// The local preconditions of a GitHub publish, all checked before `gh repo create`:
/// the branch the push will name (HEAD born, not detached, publishable), then no
/// existing `origin`, which gh would only discover after creating the repository.
async fn gh_publish_preflight(repo_path: &str) -> AppResult<String> {
    let branch = crate::git::remote::publish_branch(repo_path).await?;
    crate::git::remote::refuse_existing_origin(repo_path).await?;
    Ok(branch)
}

/// `gh repo create` WITHOUT `--push`: the push runs separately under the git network
/// bound, since a large first push outlasts gh's.
fn gh_publish_create_args<'a>(
    name: &'a str,
    private: bool,
    description: &'a str,
    homepage: &'a str,
) -> Vec<&'a str> {
    let visibility = if private { "--private" } else { "--public" };
    let mut args = vec![
        "repo", "create", name, "--source", ".", "--remote", "origin", visibility,
    ];
    if !description.is_empty() {
        args.push("--description");
        args.push(description);
    }
    if !homepage.is_empty() {
        args.push("--homepage");
        args.push(homepage);
    }
    args
}

/// Pushes the published branch to the origin `gh repo create` just added, through the
/// app's network-locked push under the long git bound. A publishing refusal at spawn lands
/// after the create, so it leads with the created repository and drops the retry advice.
async fn gh_publish_push(
    state: &AppState,
    repo_path: &str,
    branch: &str,
    name: &str,
) -> AppResult<()> {
    let pushed = async {
        let cred = crate::forge::credential_config_for_remote(repo_path, "origin").await?;
        let spec = crate::git::remote::publish_refspec(branch);
        crate::git::remote::run_git_mutating_with_creds_for_branch(
            state,
            repo_path,
            &cred,
            &["push", "-u", "origin", &spec],
            NETWORK_TIMEOUT,
            branch,
        )
        .await
    };
    pushed
        .await
        .map(|_| ())
        .map_err(|e| gh_publish_push_error(name, e))
}

/// Creates a GitHub repository from the local one, wires up `origin`, and
/// pushes the current branch — GitHub Desktop's "Publish repository". `name`
/// may be `repo` (under your account) or `owner/repo` (under an org).
pub async fn gh_publish_repo(
    state: &AppState,
    repo_path: String,
    name: String,
    private: bool,
    description: String,
    homepage: String,
    topics: Vec<String>,
) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(AppError::InvalidArgument(
            "a repository name is required".into(),
        ));
    }
    let branch = gh_publish_preflight(&repo_path).await?;
    let args = gh_publish_create_args(name, private, description.trim(), homepage.trim());
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| gh_publish_create_error(name, e))?;
    gh_publish_push(state, &repo_path, &branch, name).await?;

    // `gh repo create` can't set topics — apply them with a follow-up edit on origin.
    // Best-effort: the repo + push already landed, so a topic failure can't fail it.
    let topics: Vec<String> = topics
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if !topics.is_empty() {
        let mut edit_args: Vec<&str> = vec!["repo", "edit"];
        for t in &topics {
            edit_args.push("--add-topic");
            edit_args.push(t);
        }
        let _ = run_gh(Some(&repo_path), &edit_args, GH_NETWORK_TIMEOUT).await;
    }

    // gh's create output is human-prose on stderr; read back the canonical URL.
    // Origin: this is the repo just published, never an upstream.
    gh_repo_url(repo_path, None)
        .await
        .map_err(|e| gh_publish_url_error(name, e))
}

/// Owners the viewer can publish a new repository under: their own account plus
/// every org membership. GraphQL's `viewerCanCreateRepositories` folds the org
/// member-policy AND the viewer's role server-side (probed 2026-08-31: false on
/// a member-role org whose policy forbids member creation, true elsewhere).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubPublishOwners {
    pub viewer: String,
    pub orgs: Vec<GithubPublishOrg>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubPublishOrg {
    pub login: String,
    pub can_create: bool,
}

#[derive(Deserialize)]
struct RawOwnersBody {
    data: Option<RawOwnersData>,
}

#[derive(Deserialize)]
struct RawOwnersData {
    viewer: Option<RawOwnersViewer>,
}

#[derive(Deserialize)]
struct RawOwnersViewer {
    #[serde(default)]
    login: String,
    organizations: Option<RawOwnerOrgs>,
}

#[derive(Deserialize)]
struct RawOwnerOrgs {
    /// GraphQL connection nodes are nullable both as a list and per entry, so
    /// each layer stays optional rather than defaulting a shape we didn't get.
    nodes: Option<Vec<Option<RawOwnerOrg>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOwnerOrg {
    #[serde(default)]
    login: String,
    #[serde(default)]
    viewer_can_create_repositories: bool,
}

/// Response body → the publish owner list. Pure so it tests without a network.
/// A missing viewer login is an error (there is nothing to publish under);
/// null or login-less org entries are skipped rather than failing the list.
fn parse_publish_owners(body: &str) -> AppResult<GithubPublishOwners> {
    let parsed: RawOwnersBody = serde_json::from_str(body).map_err(|e| {
        gh_unreadable(
            "the available owners",
            format!("could not parse the owner query: {e}"),
        )
    })?;
    let viewer = parsed
        .data
        .and_then(|d| d.viewer)
        .filter(|v| !v.login.trim().is_empty())
        .ok_or_else(|| AppError::Gh("could not determine your GitHub account".into()))?;
    let orgs = viewer
        .organizations
        .and_then(|o| o.nodes)
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .filter(|o| !o.login.trim().is_empty())
        .map(|o| GithubPublishOrg {
            login: o.login,
            can_create: o.viewer_can_create_repositories,
        })
        .collect();
    Ok(GithubPublishOwners {
        viewer: viewer.login,
        orgs,
    })
}

/// The viewer's publishable owners, for the publish dialog's owner picker.
/// Account-scoped, so it runs with no repo dir; `first: 100` is a deliberate
/// unpaginated cap. It bounds the listing alone: a typed `owner/name` always
/// targets that owner, so an org past the cap stays publishable.
pub async fn gh_publish_owners() -> AppResult<GithubPublishOwners> {
    let query = "query { viewer { login organizations(first: 100) { nodes { login viewerCanCreateRepositories } } } }";
    let out = run_gh(
        None,
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    parse_publish_owners(&out.stdout_lossy())
}

/// Whether `url`'s host is the literal, canonical `github.com` — the ONE host
/// GitDesktop can trust as a real web address without a network round-trip. An
/// SSH-config alias (`Host github.com-work` in `~/.ssh/config`, the standard
/// multi-account pattern) or a `.gitconfig` `insteadOf` rewrite (`gh:owner/repo`)
/// both leave a DIFFERENT string in `git remote get-url` — one that resolves only
/// inside the user's own SSH client, never in a browser — so both correctly fail
/// this and fall back to `gh repo view`'s canonical resolution. GitHub Enterprise
/// hosts fail it too: unlike the literal `github.com` spelling, there is no way to
/// confirm an arbitrary domain is really a GHE instance without asking `gh`. Pure.
fn is_canonical_github_remote(url: &str) -> bool {
    crate::forge::remote_host(url).as_deref() == Some("github.com")
}

/// The repository's web URL (works for github.com and GitHub Enterprise).
/// Append paths like `/issues/new` for specific pages.
///
/// `lens` picks WHICH remote's repo answers: `None`/`Some("origin")` is the fork
/// itself, `Some("upstream")` the parent. A body rendered under the upstream lens
/// resolves its relative links against the parent, where those paths actually live.
///
/// The origin lens resolves purely from the `origin` remote — no `gh` call, so it
/// works signed out (mirrors Bitbucket's `repo_url`, always a local parse, and
/// GitLab's no-lens arm, moved the same day) — but ONLY for the literal `github.com`
/// host ([`is_canonical_github_remote`]); anything else (Enterprise, an SSH alias,
/// an `insteadOf` rewrite) keeps the `gh repo view` round-trip, same as the
/// upstream lens, since resolving a fork's parent is likewise a real API question
/// this app doesn't answer from local remote config alone.
pub async fn gh_repo_url(repo_path: String, lens: Option<String>) -> AppResult<String> {
    if matches!(lens.as_deref(), None | Some("origin")) {
        let url =
            crate::git::remote::git_remote_url(repo_path.clone(), "origin".to_string()).await?;
        if is_canonical_github_remote(&url) {
            return crate::forge::web_repo_url(&url).ok_or_else(|| {
                AppError::Gh(
                    "could not determine the repository's web URL from the origin remote".into(),
                )
            });
        }
    }
    // Pin the slug positionally (`gh repo view <slug>` — the `repo` family has no
    // `-R` flag): a bare `gh repo view` on a fork with an `upstream` remote
    // auto-resolves to the PARENT, so the lens would never be what decides.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &["repo", "view", &slug, "--json", "url", "-q", ".url"],
        GH_TIMEOUT,
    )
    .await?;
    let url = out.stdout_lossy().trim().to_string();
    if url.is_empty() {
        return Err(AppError::Gh(
            "could not determine the repository URL".into(),
        ));
    }
    Ok(url)
}

/// Whether the signed-in user has starred this repo.
/// `GET /user/starred/{owner}/{repo}` answers 204 (starred) or 404 (not),
/// which gh surfaces as exit 0 / non-zero — hence `run_gh_raw`, so a 404 reads
/// as "not starred" rather than erroring. Pinned to the origin slug (a bare
/// `gh api …/{owner}/{repo}` resolves to the PARENT on a fork) so the star
/// reflects the fork itself.
pub async fn gh_repo_star_status(repo_path: String) -> AppResult<bool> {
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let endpoint = format!("user/starred/{slug}");
    let out = run_gh_raw(
        Some(&repo_path),
        &["api", "--method", "GET", &endpoint],
        GH_TIMEOUT,
    )
    .await?;
    repo_star_status_outcome(Ok(out))
}

pub(crate) fn repo_star_status_outcome(
    result: AppResult<crate::github::runner::GhOutput>,
) -> AppResult<bool> {
    let out = result?;
    if out.code == 0 {
        return Ok(true);
    }
    match classify_gh_failure(&out.stderr) {
        GhFailure::NotFound => Ok(false),
        GhFailure::RateLimited | GhFailure::Transport | GhFailure::Answered => {
            Err(AppError::Gh(gh_failure_reason(&out)))
        }
    }
}

/// Stars (PUT) or unstars (DELETE) this repo for the signed-in user via
/// `/user/starred/{owner}/{repo}`. Both are idempotent on GitHub's side. Pinned
/// to the origin slug so a fork stars itself, not its parent.
pub async fn gh_repo_set_star(repo_path: String, starred: bool) -> AppResult<()> {
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let endpoint = format!("user/starred/{slug}");
    let method = if starred { "PUT" } else { "DELETE" };
    let result = run_gh(
        Some(&repo_path),
        &["api", "--method", method, &endpoint],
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrRef {
    pub number: u64,
    pub url: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrAuthor {
    pub login: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrListLabel {
    pub name: String,
}

/// A PR's membership in a stack — GitHub's first-class stacked PRs, and the
/// equivalent chain GitLab's arm infers from open MRs (GitLab exposes no stack
/// object). Bitbucket has no stack concept and never fills this.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PrStackInfo {
    /// Stack identity: GitHub's stack number as a string; GitLab synthesized
    /// "mr-<bottom-iid>". Stable within one inference pass — GitLab's re-roots
    /// when the bottom MR merges and leaves the open list.
    pub id: String,
    /// 1 = bottom of the stack (merges first).
    pub position: u32,
    pub size: u32,
}

/// One layer of a stack as the detail view lists it, bottom→top.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PrStackMember {
    pub number: u64,
    pub title: String,
    /// "open" | "merged" | "closed" — lowercase, provider-neutral.
    pub state: String,
    pub position: u32,
    pub head_ref_name: String,
    pub base_ref_name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrInfo {
    pub number: u64,
    pub url: String,
    pub title: String,
    pub base_ref_name: String,
    pub head_ref_name: String,
    pub is_draft: bool,
    pub state: String,
    // Defaults tolerate callers that don't request these fields.
    #[serde(default)]
    pub author: Option<PrAuthor>,
    #[serde(default)]
    pub labels: Vec<PrListLabel>,
    /// ISO-8601 timestamp of when the PR was opened; "" when the source didn't
    /// supply it. Populated by all three providers (GitHub `createdAt`, GitLab
    /// `created_at`, Bitbucket `created_on`) so the list row can show its age.
    #[serde(default)]
    pub created_at: String,
    /// The PR head commit's SHA; "" when the source didn't supply it. The full list
    /// arms fill it (GitHub from gh's `headRefOid`, hence the alias; GitLab `sha`;
    /// Bitbucket a short `source.commit.hash`, which also feeds its per-commit CI
    /// probe). Other GitHub reads leave "": the filtered search leg (`pr_search`),
    /// `gh_prs_for_branch`, and `rest_pull_to_pr_info`. Branch cleanup reads it as a
    /// merged PR's head hint.
    #[serde(default, alias = "headRefOid")]
    pub head_sha: String,
    /// Stack membership, when the PR is in one. No provider's list payload carries
    /// it (`gh pr list --json` has no stack field), so it defaults to `None` and is
    /// joined in from a supplementary call — hence the serde default.
    #[serde(default)]
    pub stack: Option<PrStackInfo>,
    /// This row's stack membership wasn't read, so `None` in `stack` proves
    /// nothing. GitHub sets it on every row when the list's stack probe fails;
    /// GitLab also on rows its chain inference doesn't read (past the first open
    /// page, or a filtered page's rows). `false` (the default) means it was read,
    /// empty or not. Callers that act on membership must treat `true` as "don't
    /// know", never as "not stacked".
    #[serde(default)]
    pub stack_unknown: bool,
    /// The head branch lives in a FORK, so this PR can never be a stack member
    /// (GitHub stacks are same-repo only) and its head name may collide with a
    /// same-repo branch. Every provider's list arm populates it — GitHub from gh's
    /// `isCrossRepository` (hence the alias), GitLab from differing project ids,
    /// Bitbucket from differing endpoint repo names. Absent = same-repo — except on
    /// the upstream-lens REST arm (`rest_pull_to_pr_info`), which serves fork→parent
    /// rows and reports false unconditionally; consumers there must not trust it.
    #[serde(default, alias = "isCrossRepository")]
    pub cross_repository: bool,
}

/// Submits a review: `action` is "approve", "comment", or "request_changes".
/// gh requires a body for comment/request-changes (it surfaces the error).
pub async fn gh_pr_review(
    repo_path: String,
    number: u64,
    action: String,
    body: String,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let flag = match action.as_str() {
        "approve" => "--approve",
        "comment" => "--comment",
        "request_changes" => "--request-changes",
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown review action: {action}"
            )));
        }
    };
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let args = ["pr", "review", &n, flag, "--repo", &slug];
    run_gh_text_write(&repo_path, &args, "--body-file", body.trim())
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// Adds a standalone comment to the PR conversation.
pub async fn gh_pr_comment(
    repo_path: String,
    number: u64,
    body: String,
    lens: Option<String>,
    staged: Option<StagedRefs>,
) -> AppResult<CommentOutcome> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let mut args = vec!["pr", "comment", &n, "--repo", &slug];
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
    .await
    .map_err(classify_gh_comment_refusal)?;
    let Some(s) = &staged else {
        return Ok(CommentOutcome::default());
    };
    let url = last_url_line(&out.stdout_lossy()).to_string();
    let failed = attach_failed_after(&repo_path, &slug, &out, s, Readback::Comment(&url)).await;
    crate::attachments::release_posted(s, &failed).await;
    Ok(CommentOutcome {
        failed_attachments: failed,
    })
}

/// The app's copy for GitHub refusing a comment on an ARCHIVED pull request. The
/// frontend latches the conversation read-only on an exact match, so the TS mirror
/// (`PR_ARCHIVED_READONLY_MESSAGE`) must stay byte-identical.
pub(crate) const GH_PR_ARCHIVED_READONLY: &str =
    "This pull request is archived, so its conversation is read-only.";

/// Maps the archived-PR comment refusal onto [`GH_PR_ARCHIVED_READONLY`]; any other
/// error passes through unchanged. GitHub exposes no read signal for a per-PR
/// archive, so this refusal (`GraphQL: Pull request is archived and its conversation
/// is read-only (addComment)`) is the only evidence the app gets.
fn classify_gh_comment_refusal(e: AppError) -> AppError {
    match e {
        AppError::Gh(msg) if msg.contains("is archived and its conversation is read-only") => {
            AppError::Gh(GH_PR_ARCHIVED_READONLY.to_string())
        }
        other => other,
    }
}

// ---------------------------------------------------------------------------
// Image attachments (`gh --attach`), shared by issue comments, PR comments and create
// ---------------------------------------------------------------------------

/// `gh --version` read as the health probe reads it, or `None` when the probe fails
/// for any reason.
async fn gh_version_line() -> Option<String> {
    let out = run_gh_raw(None, &["--version"], GH_TIMEOUT).await.ok()?;
    if out.code != 0 {
        return None;
    }
    crate::attachments::version_line(&out.stdout_lossy(), &out.stderr)
}

/// Every attachment check for a GitHub post. `None` (or no names) skips them all. The
/// host is the one gh is pinned to for this repo, so an SSH alias gh serves on
/// github.com passes; gh's own GHES refusal stays the backstop.
pub(crate) async fn gh_attach_checks(
    repo_path: &str,
    body: &str,
    refs: Option<AttachmentRefs>,
    as_bot: bool,
) -> AppResult<Option<StagedRefs>> {
    let Some(refs) = crate::attachments::normalize(refs) else {
        return Ok(None);
    };
    let host = crate::github::runner::gh_host_for_repo(repo_path).await;
    let version = gh_version_line().await;
    crate::attachments::attach_gate_verdict(
        AttachForge::GitHub,
        host.as_deref(),
        version.as_deref(),
        as_bot,
    )?;
    crate::attachments::checked_refs(body, refs).await
}

/// `--attach NAME` pairs, in `names` order.
pub(crate) fn attach_tail(names: &[String]) -> Vec<&str> {
    names
        .iter()
        .flat_map(|n| ["--attach", n.as_str()])
        .collect()
}

/// A text write's argv: `args` then `--body-file -`, so gh reads the text from stdin.
/// The choke point adds it on both arms, so no route can put the text on argv.
pub(crate) fn gh_write_argv<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut argv = args.to_vec();
    argv.extend(["--body-file", "-"]);
    argv
}

/// A porcelain text write's argv: `args` then `<flag> -` (gh reads the text from
/// stdin), or `args` alone for an empty text. One place decides both, since a file
/// flag over a null stdin saves EMPTY text and a piped text with no flag is ignored.
pub(crate) fn text_flag_argv<'a>(args: &[&'a str], flag: &'a str, text: &str) -> Vec<&'a str> {
    let mut argv = args.to_vec();
    if !text.is_empty() {
        argv.extend([flag, "-"]);
    }
    argv
}

/// Runs a porcelain write whose text rides stdin behind `flag` (`--body-file`,
/// `--notes-file`). An empty text sends neither flag nor stdin, so gh keeps its
/// omitted-flag meaning (`gh pr review` posts no body, `gh release create` sets no notes).
pub(crate) async fn run_gh_text_write(
    repo_path: &str,
    args: &[&str],
    flag: &str,
    text: &str,
) -> AppResult<GhOutput> {
    if text.is_empty() {
        return run_gh(Some(repo_path), args, GH_NETWORK_TIMEOUT).await;
    }
    let argv = text_flag_argv(args, flag, text);
    run_gh_input(Some(repo_path), &argv, text, GH_NETWORK_TIMEOUT).await
}

/// The last stdout line that starts with `http` (gh prints the created item's URL
/// last), or "".
pub(crate) fn last_url_line(stdout: &str) -> &str {
    stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with("http"))
        .unwrap_or_default()
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum GhAttachRun {
    Posted,
    Partial,
    Failed,
}

/// gh stops at the first failed upload but still posts, so for a comment or a create a
/// non-zero exit with the item's URL on stdout is a partial success, never a failure.
/// gh uploads first, returns before printing when the write fails, and prints the URL
/// only once the comment or PR exists (v2.99.0, v2.103.3: pkg/cmd/pr/shared/commentable.go
/// `createComment`, pkg/cmd/pr/create/create.go `submitPR`). Issue create relies on it
/// too, which holds only while no `--assignee` or `--type` rides `gh issue create`. An
/// edit also prints the URL after dropping the body, so edits classify through
/// [`classify_gh_edit_run`].
pub(crate) fn classify_gh_attach_run(code: i32, stdout: &str) -> GhAttachRun {
    if code == 0 {
        GhAttachRun::Posted
    } else if !last_url_line(stdout).is_empty() {
        GhAttachRun::Partial
    } else {
        GhAttachRun::Failed
    }
}

/// What a gh write run writes: it picks the failure sentence of an attached run that left
/// nothing, and the may-have-landed sentence of a timed-out run on either arm.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachedWrite {
    /// An issue create.
    Create,
    /// A pull request create, whose head branch is pushed before the run.
    PrCreate,
    /// A comment.
    Post,
    /// A pull request edit keeps gh's own error: gh may already have saved the title or
    /// base.
    PrEdit,
    /// An issue edit, kept like `PrEdit`.
    IssueEdit,
}

/// A write run's Err as the user should read it: a timeout says the write may have
/// landed, whatever the folder's state; a spawn that failed because the session folder
/// is gone says the file is no longer attached. Anything else is unchanged.
pub(crate) fn gh_write_error(
    e: AppError,
    write: AttachedWrite,
    staged_first: Option<&str>,
    dir_exists: bool,
) -> AppError {
    use crate::forge::LandedWrite;
    match (e, staged_first) {
        (AppError::Timeout(seconds), _) => {
            let landed = match write {
                AttachedWrite::Create => LandedWrite::Created("issue"),
                AttachedWrite::PrCreate => LandedWrite::CreatedAfterPush("pull request"),
                AttachedWrite::Post => LandedWrite::Posted,
                AttachedWrite::PrEdit => LandedWrite::Saved("pull request"),
                AttachedWrite::IssueEdit => LandedWrite::Saved("issue"),
            };
            crate::forge::write_timed_out("GitHub", landed, seconds)
        }
        // A session folder removed after the pre-run check fails the spawn: unix reports
        // it as a missing gh (NotFound), Windows as an Io error (ERROR_DIRECTORY).
        (AppError::GhNotFound | AppError::Io(_), Some(name)) if !dir_exists => {
            crate::attachments::no_longer_attached(name)
        }
        (other, _) => other,
    }
}

/// `body` travels on stdin (`--body-file -`) on both arms; `staged` None runs gh in the
/// repository, a non-zero exit being gh's stderr. With attachments gh runs in the
/// session folder (the body's relative names resolve there); Ok means gh exited and
/// either printed the item URL or exited 0, with stdout kept. An Err from a failed
/// process run can follow a post that landed. A run that timed out may still have
/// landed, so its Err says so (`gh_write_error`); it is never read as no longer attached.
pub(crate) async fn run_gh_maybe_attached(
    repo_path: &str,
    slug: &str,
    args: &[&str],
    body: &str,
    staged: Option<&StagedRefs>,
    write: AttachedWrite,
) -> AppResult<GhOutput> {
    // Every Err leaves this block, so `after_push_error` sees each exit exactly once.
    async {
        let Some(s) = staged else {
            let cwd = std::path::Path::new(repo_path);
            let run = run_gh_raw_in_dir(
                repo_path,
                cwd,
                &gh_write_argv(args),
                body,
                GH_NETWORK_TIMEOUT,
            )
            .await;
            let out = run.map_err(|e| gh_write_error(e, write, None, true))?;
            return gh_output_ok(out);
        };
        if !s.dir.is_dir() {
            return Err(crate::attachments::no_longer_attached(&s.names[0]));
        }
        let timeout = attach_timeout(s.names.len());
        let run = run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body, timeout).await;
        let out = run.map_err(|e| gh_write_error(e, write, Some(&s.names[0]), s.dir.is_dir()))?;
        match classify_gh_attach_run(out.code, &out.stdout_lossy()) {
            GhAttachRun::Failed => Err(attached_run_failure(out, slug, &s.names, write)),
            GhAttachRun::Posted | GhAttachRun::Partial => Ok(out),
        }
    }
    .await
    .map_err(|e| after_push_error(e, write))
}

/// A pull request create's Err after its push, led by the push fact so a retry needn't
/// re-push. A timeout keeps its may-have-landed sentence, the first-image refusal its own
/// lead, and a missing gh its install guidance; every other write kind is unchanged.
/// The frontend keys on the lead (`BRANCH_PUSHED_FAILED_LEAD`); keep in step.
fn after_push_error(e: AppError, write: AttachedWrite) -> AppError {
    if write != AttachedWrite::PrCreate {
        return e;
    }
    let detail = match e {
        AppError::WriteTimedOut(_) | AppError::GhNotFound => return e,
        AppError::Gh(m) if m.starts_with("The branch was pushed") => return AppError::Gh(m),
        other => crate::forge::error_detail(other),
    };
    AppError::Gh(format!(
        "The branch was pushed, but creating the pull request failed: {detail}"
    ))
}

/// Where a partial post's body is read back from.
pub(crate) enum Readback<'a> {
    /// A conversation comment, by the URL gh printed.
    Comment(&'a str),
    /// A pull request, by number.
    Pull(u64),
    /// An issue, by number.
    Issue(u64),
}

/// The digits after `#issuecomment-` to the end of the URL.
pub(crate) fn comment_id_from_url(url: &str) -> Option<&str> {
    let (_, id) = url.split_once("#issuecomment-")?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

/// `None` for an empty slug, one gh would expand as a `{}` placeholder, an unreadable
/// comment URL, or item number 0.
pub(crate) fn readback_endpoint(slug: &str, readback: Readback) -> Option<String> {
    if slug.is_empty() || slug.contains(['{', '}']) {
        return None;
    }
    match readback {
        Readback::Comment(url) => {
            comment_id_from_url(url).map(|id| format!("repos/{slug}/issues/comments/{id}"))
        }
        Readback::Pull(0) | Readback::Issue(0) => None,
        Readback::Pull(number) => Some(format!("repos/{slug}/pulls/{number}")),
        Readback::Issue(number) => Some(format!("repos/{slug}/issues/{number}")),
    }
}

/// The names whose reference is still in the posted body, in order.
fn failed_from_body(body: &str, names: &[String]) -> Vec<String> {
    names
        .iter()
        .filter(|n| crate::attachments::references(body, n))
        .cloned()
        .collect()
}

/// The position of the attached name gh's stderr reports as the failed upload. The path
/// sits after the first `upload ` up to the first `: ` or the end of that line (gh's
/// bare `could not upload <path>` has no colon); its last path segment must equal a
/// name exactly. `None` when there is no marker or no name matches.
fn failed_upload_index(stderr: &str, names: &[String]) -> Option<usize> {
    let at = stderr.find("upload ")?;
    let line = stderr[at + "upload ".len()..]
        .lines()
        .next()
        .unwrap_or_default();
    let path = line.split_once(": ").map_or(line, |(p, _)| p).trim();
    let last = path.rsplit(['/', '\\']).next().unwrap_or(path);
    names.iter().position(|n| n == last)
}

/// gh stops at the first failed upload, so the name its stderr reports and every
/// later one failed; an unreadable report counts every name as failed.
fn failed_from_stderr(stderr: &str, names: &[String]) -> Vec<String> {
    match failed_upload_index(stderr, names) {
        Some(i) => names[i..].to_vec(),
        None => names.to_vec(),
    }
}

/// The posted body when the read-back answered, else gh's stderr.
pub(crate) fn partial_failed(
    readback_body: Option<&str>,
    stderr: &str,
    names: &[String],
) -> Vec<String> {
    match readback_body {
        Some(body) => failed_from_body(body, names),
        None => failed_from_stderr(stderr, names),
    }
}

#[derive(Deserialize)]
struct ReadbackBody {
    body: Option<String>,
}

/// The failed names of an attached run that returned Ok: none on exit 0, else read
/// back from the forge. An empty list comes only from exit 0 or a read-back that
/// answered; a failed read-back falls back to stderr, never to "all posted".
pub(crate) async fn attach_failed_after(
    repo_path: &str,
    slug: &str,
    out: &GhOutput,
    staged: &StagedRefs,
    readback: Readback<'_>,
) -> Vec<String> {
    if out.code == 0 {
        return Vec::new();
    }
    let body = read_back_body(repo_path, slug, readback).await;
    partial_failed(body.as_deref(), &out.stderr, &staged.names)
}

/// The item's stored body by a direct GET (a list can lag a fresh write), or `None`
/// when there is no endpoint, the read fails, or the reply has no body.
async fn read_back_body(repo_path: &str, slug: &str, readback: Readback<'_>) -> Option<String> {
    let endpoint = readback_endpoint(slug, readback)?;
    let read = run_gh(Some(repo_path), &["api", &endpoint], GH_TIMEOUT)
        .await
        .ok()?;
    serde_json::from_slice::<ReadbackBody>(&read.stdout)
        .ok()
        .and_then(|b| b.body)
}

/// gh's refusals the app maps to its own sentences, by the stderr text gh prints.
const GH_WRITE_ACCESS_MARKER: &str = "attaching files requires write access";
const GH_AUTH_TYPE_MARKER: &str = "unsupported authentication type";
const GH_GHES_MARKER: &str = "not supported on GitHub Enterprise Server";

/// Whether stderr holds one of the refusals mapped above.
fn gh_refused(stderr: &str) -> bool {
    [GH_WRITE_ACCESS_MARKER, GH_AUTH_TYPE_MARKER, GH_GHES_MARKER]
        .iter()
        .any(|m| stderr.contains(m))
}

/// A failed attached run's error: gh's write-access, token-type and GHES refusals map
/// to the app's sentences; any other stderr gives `gh_output_ok`'s error, or "gh exited
/// with code N" when that is empty. The GHES one is reached only when the host gate had
/// no host to read, so its sentence names no host.
pub(crate) fn gh_attach_failure(out: GhOutput, slug: &str) -> AppError {
    if out.stderr.contains(GH_WRITE_ACCESS_MARKER) {
        return AppError::Gh(crate::attachments::write_access_refusal(slug));
    }
    if out.stderr.contains(GH_AUTH_TYPE_MARKER) {
        return AppError::Gh(crate::attachments::GH_AUTH_TYPE_REFUSAL.to_string());
    }
    if out.stderr.contains(GH_GHES_MARKER) {
        return AppError::Gh(crate::attachments::GHES_UNKNOWN_HOST_REFUSAL.to_string());
    }
    let code = out.code;
    gh_output_ok(out)
        .err()
        .unwrap_or_else(|| AppError::Gh(format!("gh exited with code {code}")))
}

/// How an attached `gh issue edit` / `gh pr edit` run ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum GhEditRun {
    Saved,
    /// Nothing to read as saved: no URL on stdout, or a mapped refusal that names no
    /// file after the first one.
    Failed,
    /// The first upload failed (or the report is unreadable), so gh dropped the typed
    /// body; the title and base may still have been saved. Holds the named file.
    BodyDropped(Option<String>),
    /// A later upload failed: these names, in order, are missing from the saved body.
    Partial(Vec<String>),
}

/// An edit prints the URL even after dropping the body, so the URL alone proves nothing
/// about the body: only stderr naming a file after the first one reads as partial.
/// Every ambiguous report is `BodyDropped`, which keeps the user's form untouched.
pub(crate) fn classify_gh_edit_run(
    code: i32,
    stdout: &str,
    stderr: &str,
    names: &[String],
) -> GhEditRun {
    if code == 0 {
        return GhEditRun::Saved;
    }
    if last_url_line(stdout).is_empty() {
        return GhEditRun::Failed;
    }
    // A refusal naming a LATER file still saved the body with the earlier images (gh
    // writes once any upload succeeded), so the named file outranks the marker.
    let index = failed_upload_index(stderr, names);
    if let Some(k @ 1..) = index {
        return GhEditRun::Partial(names[k..].to_vec());
    }
    if gh_refused(stderr) {
        return GhEditRun::Failed;
    }
    match index {
        Some(_) => GhEditRun::BodyDropped(Some(names[0].clone())),
        None => GhEditRun::BodyDropped(None),
    }
}

/// The error for an edit whose body gh dropped. The frontend keys on the first line's
/// "other changes were saved" clause, so that clause lives only here.
pub(crate) fn edit_body_dropped_text(name: Option<&str>, stderr: &str) -> String {
    let what = name.unwrap_or("an image");
    let mut text = format!(
        "The description wasn't saved because {what} didn't upload. Your other changes were saved. Save again to retry."
    );
    let detail = stderr.trim();
    if !detail.is_empty() {
        text.push('\n');
        text.push_str(detail);
    }
    text
}

/// The app's sentence only when the FIRST upload failed, since gh stops before the write
/// only then; any other run, and any edit, gets `gh_attach_failure`'s error. A pull
/// request create says its branch was pushed, since the push precedes the run. The
/// frontend keys on these leads (`NOTHING_EXISTS_DISCLOSURES`,
/// `BRANCH_PUSHED_DISCLOSURE`); keep in step.
fn attached_run_failure(
    out: GhOutput,
    slug: &str,
    names: &[String],
    write: AttachedWrite,
) -> AppError {
    let lead = match write {
        AttachedWrite::Create => "Nothing was created because",
        AttachedWrite::PrCreate => {
            "The branch was pushed, but the pull request wasn't created because"
        }
        AttachedWrite::Post => "Nothing was posted because",
        AttachedWrite::PrEdit | AttachedWrite::IssueEdit => return gh_attach_failure(out, slug),
    };
    if gh_refused(&out.stderr) || failed_upload_index(&out.stderr, names) != Some(0) {
        return gh_attach_failure(out, slug);
    }
    let mut text = format!("{lead} {} didn't upload. Try again.", names[0]);
    let detail = out.stderr.trim();
    if !detail.is_empty() {
        text.push('\n');
        text.push_str(detail);
    }
    AppError::Gh(text)
}

/// The read-back body of a partial edit, only when the names it still references are
/// exactly `failed`: a stale or contradicting read-back seeded into the form would
/// replace the user's text.
pub(crate) fn edit_partial_body(
    readback: Option<&str>,
    names: &[String],
    failed: &[String],
) -> Option<String> {
    readback
        .filter(|body| failed_from_body(body, names) == failed)
        .map(str::to_string)
}

/// An attached edit's outcome. Posted files are released only on an Ok; every Err
/// keeps them all for the next save.
pub(crate) async fn settle_attached_edit(
    repo_path: &str,
    slug: &str,
    out: GhOutput,
    staged: &StagedRefs,
    readback: Readback<'_>,
) -> AppResult<EditOutcome> {
    let run = classify_gh_edit_run(out.code, &out.stdout_lossy(), &out.stderr, &staged.names);
    let settled = match &run {
        GhEditRun::Saved => Ok(EditOutcome::default()),
        GhEditRun::Failed => Err(gh_attach_failure(out, slug)),
        GhEditRun::BodyDropped(name) => Err(AppError::Gh(edit_body_dropped_text(
            name.as_deref(),
            &out.stderr,
        ))),
        GhEditRun::Partial(failed) => {
            let read = read_back_body(repo_path, slug, readback).await;
            let body = edit_partial_body(read.as_deref(), &staged.names, failed);
            Ok(EditOutcome {
                failed_attachments: failed.clone(),
                body,
            })
        }
    };
    release_settled_edit(staged, &run).await;
    settled
}

/// Releases what a classified edit posted: every file on `Saved`, all but the failed
/// ones on `Partial`, and nothing on the arms that settle as an Err.
async fn release_settled_edit(staged: &StagedRefs, run: &GhEditRun) {
    match run {
        GhEditRun::Saved => crate::attachments::release_posted(staged, &[]).await,
        GhEditRun::Partial(failed) => crate::attachments::release_posted(staged, failed).await,
        GhEditRun::Failed | GhEditRun::BodyDropped(_) => {}
    }
}

#[cfg(test)]
mod attach_tests {
    use super::*;
    use crate::source_scan::{flips, respell_first_callee, spliced, tokens, Kind, Node, Scan};

    fn names() -> Vec<String> {
        (1..=3).map(|i| format!("image-{i}.png")).collect()
    }

    fn out(code: i32, stdout: &str, stderr: &str) -> GhOutput {
        GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    // A session folder gone before the spawn gives the attach sentence, not an OS error.
    #[tokio::test]
    async fn a_missing_session_folder_refuses_before_gh_runs() {
        let base = tempfile::tempdir().unwrap();
        let staged = StagedRefs {
            names: names(),
            dir: base.path().join("gone"),
        };
        let repo = base.path().to_string_lossy().into_owned();
        let r = run_gh_maybe_attached(
            &repo,
            "o/r",
            &["--version"],
            "text",
            Some(&staged),
            AttachedWrite::Post,
        )
        .await;
        let m = match r {
            Err(AppError::InvalidArgument(m)) => m,
            Err(e) => panic!("expected the attach sentence, got {e:?}"),
            Ok(_) => panic!("gh ran in a missing folder"),
        };
        assert_eq!(m, "image-1.png is no longer attached. Attach it again.");
    }

    #[test]
    fn a_text_write_reads_its_body_from_stdin_last() {
        let args = ["issue", "comment", "1", "--repo", "o/r"];
        assert_eq!(
            gh_write_argv(&args),
            ["issue", "comment", "1", "--repo", "o/r", "--body-file", "-"]
        );
        let names = names();
        let mut attached = args.to_vec();
        attached.extend(attach_tail(&names[..1]));
        let argv = gh_write_argv(&attached);
        assert_eq!(
            argv[argv.len() - 4..],
            ["--attach", "image-1.png", "--body-file", "-"]
        );
        assert_eq!(argv.iter().filter(|a| **a == "--body-file").count(), 1);
    }

    /// The calls passing `&["push", ..]` as a direct argument, in source order.
    fn push_calls<'s>(scan: &'s Scan) -> Vec<Node<'s>> {
        let calls = scan.reach("");
        calls
            .iter()
            .filter(|c| {
                c.args().iter().any(|a| {
                    a.kind() == Kind::Reference
                        && a.expr().is_some_and(|e| {
                            e.kind() == Kind::Array
                                && e.elem(0).and_then(|p| p.value()) == Some("push")
                        })
                })
            })
            .collect()
    }

    /// Every `"push"` literal in the body, one in macro input read by token shape included:
    /// exactly two, each the first element of an array passed by reference as a direct argument
    /// of a branch push call and followed by another element, so a push argv bound, built
    /// elsewhere or written in a macro counts.
    fn push_argvs_are_direct(scan: &Scan) -> Result<(), String> {
        let pushes = scan.lits().filter(|l| l.value() == Some("push"));
        if pushes.len() != 2 {
            return Err(format!("{} `\"push\"` literals, want 2", pushes.len()));
        }
        let direct = pushes.iter().all(|l| {
            let array = l
                .parent()
                .filter(|a| a.kind() == Kind::Array && a.elem(0) == Some(l));
            let held = array
                .and_then(|a| a.parent())
                .filter(|r| r.kind() == Kind::Reference);
            held.and_then(|r| r.parent().filter(|c| c.args().iter().any(|x| x == r)))
                .is_some_and(|c| {
                    c.kind() == Kind::Call
                        && c.path() == "crate::git::remote::run_git_mutating_with_creds_for_branch"
                })
        });
        if !direct {
            return Err(
                "a `[\"push\", ..]` array that is not a direct argument of a branch push call"
                    .into(),
            );
        }
        if pushes
            .iter()
            .any(|l| l.parent().and_then(|a| a.elem(1)).is_none())
        {
            return Err("a `[\"push\"]` array with nothing after its verb".into());
        }
        Ok(())
    }

    /// The `?` operators ending inside `from..to`: a Try's range ends just past its `?`.
    fn tries_between(scan: &Scan, from: usize, to: usize) -> usize {
        let tries = scan.nodes().kind(Kind::Try);
        let count = tries
            .iter()
            .filter(|t| from < t.at().end && t.at().end <= to)
            .count();
        count
    }

    /// A route hands the text to the choke point, never argv: no `"--body"` literal, and
    /// `calls` writes reach `run_gh_maybe_attached`.
    fn route_keeps_text_off_argv(scan: &Scan, calls: usize) -> Result<(), String> {
        if scan.lits().iter().any(|l| l.value() == Some("--body")) {
            return Err("a \"--body\" literal".into());
        }
        let writes = scan.reach("run_gh_maybe_attached").len();
        if writes != calls {
            return Err(format!(
                "{writes} run_gh_maybe_attached calls, want {calls}"
            ));
        }
        Ok(())
    }

    #[test]
    fn every_github_text_route_writes_through_the_stdin_choke_point() {
        let pr = include_str!("pr.rs");
        let issue = include_str!("issue.rs");
        let routes = [
            (pr, "gh_pr_comment", 1),
            (pr, "gh_pr_edit_attached", 1),
            (pr, "gh_pr_create_core", 2),
            (issue, "gh_issue_comment", 1),
            (issue, "gh_issue_create_attached", 1),
            (issue, "gh_issue_edit_attached", 1),
        ];
        for (source, name, calls) in routes {
            let body = crate::github::repo_meta::tests::wiring_body(source, name);
            let scan = Scan::body(name, &body);
            assert_eq!(route_keeps_text_off_argv(&scan, calls), Ok(()), "{name}");
            let leaked = body.replacen(
                "run_gh_maybe_attached(",
                "run_gh_maybe_attached(\"--body\", ",
                1,
            );
            assert_ne!(leaked, body);
            let why = route_keeps_text_off_argv(&Scan::body(name, &leaked), calls)
                .expect_err(&format!("{name}: a \"--body\" literal must flip"));
            assert_eq!(why, "a \"--body\" literal", "{name}: {why}");
            let extra = format!("{body};\n    run_gh_maybe_attached()");
            assert_ne!(extra, body);
            let why = route_keeps_text_off_argv(&Scan::body(name, &extra), calls)
                .expect_err(&format!("{name}: an extra write must flip"));
            assert_eq!(
                why,
                format!("{} run_gh_maybe_attached calls, want {calls}", calls + 1),
                "{name}: {why}"
            );
        }
    }

    /// The create's attach checks and the upstream metadata refusal precede both pushes,
    /// and each arm writes after its own push.
    fn create_orders_checks_pushes_and_writes(scan: &Scan) -> Result<(), String> {
        push_argvs_are_direct(scan)?;
        let pushes = push_calls(scan);
        let writes: Vec<Node> = scan.reach("run_gh_maybe_attached").iter().collect();
        let ([p1, p2], [w1, w2]) = (&pushes[..], &writes[..]) else {
            return Err(format!(
                "{} pushes and {} writes, want 2 and 2",
                pushes.len(),
                writes.len()
            ));
        };
        let checks = scan.reach("gh_attach_checks");
        if checks.len() != 1 {
            return Err(format!("{} gh_attach_checks calls, want 1", checks.len()));
        }
        let first_push = p1.at().start;
        if checks.first().is_none_or(|c| c.at().start >= first_push) {
            return Err("gh_attach_checks does not precede the first push".into());
        }
        let refusal = scan.calls("reject_upstream_create_metadata").first();
        if refusal.is_none_or(|c| c.at().start >= first_push) {
            return Err("reject_upstream_create_metadata does not precede the first push".into());
        }
        let starts = [p1, w1, p2, w2].map(|n| n.at().start);
        if !starts.windows(2).all(|w| w[0] < w[1]) {
            return Err("pushes and writes do not alternate push, write, push, write".into());
        }
        Ok(())
    }

    #[test]
    fn pr_create_checks_before_either_push_and_writes_after_each() {
        let name = "gh_pr_create_core";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let scan = Scan::body(name, &body);
        assert_eq!(
            create_orders_checks_pushes_and_writes(&scan),
            Ok(()),
            "{name}"
        );
        // Rule 7: a third write, the refusal renamed away, a write moved past the second push.
        for (mutant, clause) in [
            (
                format!("{body};\n    run_gh_maybe_attached(x)"),
                "2 pushes and 3 writes, want 2 and 2",
            ),
            (
                body.replace("reject_upstream_create_metadata(", "refusal_was_here("),
                "reject_upstream_create_metadata does not precede the first push",
            ),
            (
                format!(
                    "{};\n    run_gh_maybe_attached(x)",
                    body.replacen("run_gh_maybe_attached(", "other_write(", 1)
                ),
                "pushes and writes do not alternate push, write, push, write",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {clause}");
            let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {clause} must flip"));
            assert_eq!(why, clause, "{name}: {why}");
        }
        let moved = body
            .replacen("gh_attach_checks(", "checks_were_here(", 1)
            .replacen(
                "let result = run_gh_maybe_attached(",
                "gh_attach_checks();\n        let result = run_gh_maybe_attached(",
                1,
            );
        assert_ne!(moved, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &moved))
            .expect_err(&format!("{name}: moved checks must flip"));
        assert_eq!(
            why, "gh_attach_checks does not precede the first push",
            "{name}: {why}"
        );
        let again = format!("{body};\n    gh_attach_checks(x)");
        assert_ne!(again, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &again))
            .expect_err(&format!("{name}: a second gh_attach_checks must flip"));
        assert_eq!(why, "2 gh_attach_checks calls, want 1", "{name}: {why}");
        // An extra push through a bound argv, ahead of the checks.
        let bound = body.replacen(
            "let staged = gh_attach_checks(",
            "let early = &[\"push\", \"origin\", head.as_str()];\n    \
             run_git_mutating_with_creds_for_branch(state, &repo_path, &cred, early, NETWORK_TIMEOUT, &head).await?;\n    \
             let staged = gh_attach_checks(",
            1,
        );
        assert_ne!(bound, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &bound))
            .expect_err(&format!("{name}: a bound push argv must flip"));
        assert_eq!(why, "3 `\"push\"` literals, want 2", "{name}: {why}");
        // A third push argv in a `matches!` guard, read by token shape outside any call's
        // arguments.
        let guard = body.replacen(
            "let staged = gh_attach_checks(",
            "let _ = matches!(head, _ if [\"push\", \"origin\"] == x);\n    \
             let staged = gh_attach_checks(",
            1,
        );
        assert_ne!(guard, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &guard))
            .expect_err(&format!("{name}: a push in token-shape input must flip"));
        assert_eq!(why, "3 `\"push\"` literals, want 2", "{name}: {why}");
        // A third push written inside macro input, in a braced arm and in an unbraced one.
        let run = "run_git_mutating_with_creds_for_branch(state, &repo_path, &cred, \
                   &[\"push\", \"origin\", head.as_str()], NETWORK_TIMEOUT, &head).await?";
        for arm in [format!("{{ {run}; }}"), format!("{run},")] {
            let held = body.replacen(
                "let staged = gh_attach_checks(",
                &format!(
                    "tokio::select! {{ _ = std::future::ready(()) => {arm} }}\n    \
                     let staged = gh_attach_checks("
                ),
                1,
            );
            assert_ne!(held, body);
            let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &held))
                .expect_err(&format!("{name}: a push in macro input must flip: {arm}"));
            assert_eq!(why, "3 `\"push\"` literals, want 2", "{name}: {why}");
        }
        // The push literal heads an array: a second-position or tuple-held push argv is none.
        for (what, argv) in [
            (
                "a second-position push",
                "&[\"-u\", \"push\", \"origin\", &spec]",
            ),
            (
                "a tuple-held push",
                "&(\"push\", \"-u\", \"origin\", &spec)",
            ),
        ] {
            let moved = body.replacen("&[\"push\", \"-u\", \"origin\", &spec]", argv, 1);
            assert_ne!(moved, body);
            let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &moved))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "a `[\"push\", ..]` array that is not a direct argument of a branch push call",
                "{name}: {what}: {why}"
            );
        }
        let bare = body.replacen("&[\"push\", \"-u\", \"origin\", &spec]", "&[\"push\"]", 1);
        assert_ne!(bare, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &bare)).expect_err(
            &format!("{name}: a push argv holding only its verb must flip"),
        );
        assert_eq!(
            why, "a `[\"push\"]` array with nothing after its verb",
            "{name}: {why}"
        );
        let pattern = body.replacen(
            "crate::git::remote::run_git_mutating_with_creds_for_branch(",
            "if let argv_pat!(&[\"push\", ..]) = extra_argv { run_extra(extra_argv).await?; }\n        \
             crate::git::remote::run_git_mutating_with_creds_for_branch(",
            1,
        );
        assert_ne!(pattern, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &pattern))
            .expect_err(&format!("{name}: a push argv in a pattern macro must flip"));
        assert_eq!(why, "3 `\"push\"` literals, want 2", "{name}: {why}");
        // A push through another runner.
        let other = body.replacen(
            "crate::git::remote::run_git_mutating_with_creds_for_branch(",
            "crate::git::remote::run_git_mutating_with_creds(",
            1,
        );
        assert_ne!(other, body);
        let why = create_orders_checks_pushes_and_writes(&Scan::body(name, &other))
            .expect_err(&format!("{name}: a push through another runner must flip"));
        assert_eq!(
            why, "a `[\"push\", ..]` array that is not a direct argument of a branch push call",
            "{name}: {why}"
        );
    }

    /// Both arms of the choke point pipe the text through `run_gh_raw_in_dir`; neither calls
    /// `run_gh`.
    fn choke_point_pipes_both_arms(scan: &Scan) -> Result<(), String> {
        let runs = scan.reach("run_gh_raw_in_dir");
        if runs.len() != 2 {
            return Err(format!("{} run_gh_raw_in_dir calls, want 2", runs.len()));
        }
        let piped = |r: Node| {
            r.arg(2).is_some_and(|a| a.is("&gh_write_argv(args)"))
                && r.arg(3).is_some_and(|a| a.is("body"))
        };
        if !runs.iter().all(piped) {
            return Err("a run that does not pipe `body` after `&gh_write_argv(args)`".into());
        }
        if !runs
            .iter()
            .all(|r| r.kind() == Kind::Call && r.path() == "run_gh_raw_in_dir")
        {
            return Err("a run that is not a bare `run_gh_raw_in_dir` call".into());
        }
        let timed = |r: Node| {
            r.args().len() == 5
                && r.arg(4)
                    .is_some_and(|t| t.is("GH_NETWORK_TIMEOUT") || t.is("timeout"))
        };
        if !runs.iter().all(timed) {
            return Err("a run whose fifth and last argument is not its timeout".into());
        }
        // Each arm its own timeout: the unstaged run on `cwd` the network bound, the staged run
        // on `&s.dir` the attach bound its staged names compute.
        let arm_times = |dir: &str, timeout: &str| {
            runs.iter().any(|r| {
                r.arg(1).is_some_and(|d| d.is(dir)) && r.arg(4).is_some_and(|t| t.is(timeout))
            })
        };
        if !arm_times("cwd", "GH_NETWORK_TIMEOUT") || !arm_times("&s.dir", "timeout") {
            return Err("an arm whose timeout is not its own".into());
        }
        // The staged run's `timeout` is the attach bound: the last `timeout` binding before it
        // whose block holds the run, so a binding scoped to an inner block never counts.
        let attach = "let timeout = attach_timeout(s.names.len());";
        let staged = runs
            .iter()
            .find(|r| r.arg(1).is_some_and(|d| d.is("&s.dir")));
        let last = staged.and_then(|run| {
            scan.nodes()
                .kind(Kind::Local)
                .iter()
                .filter(|l| {
                    l.at().start < run.at().start
                        && l.parent().is_some_and(|b| {
                            b.at().start <= run.at().start && run.at().end <= b.at().end
                        })
                        && l.pat().is_some_and(|p| {
                            p.split(|c: char| !(c.is_alphanumeric() || c == '_'))
                                .any(|w| w == "timeout")
                        })
                })
                .max_by_key(|l| l.at().start)
        });
        if !last.is_some_and(|l| l.is(attach)) {
            return Err(format!(
                "the last `timeout` binding before the staged run is not `{attach}`"
            ));
        }
        // Every `gh_write_argv` call in the body, one in a bound tuple or array or in macro input
        // read by token shape included, is one of the two runs' piped argv.
        let argvs = scan.calls("gh_write_argv").len();
        if argvs != 2 {
            return Err(format!("{argvs} gh_write_argv calls, want 2"));
        }
        if !scan.reach("run_gh").is_empty() {
            return Err("a run_gh call".into());
        }
        Ok(())
    }

    #[test]
    fn the_choke_point_pipes_the_text_on_both_arms() {
        let name = "run_gh_maybe_attached";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(
            choke_point_pipes_both_arms(&Scan::body(name, &body)),
            Ok(()),
            "{name}"
        );
        let third = format!("{body};\n    run_gh_raw_in_dir(x)");
        assert_eq!(
            choke_point_pipes_both_arms(&Scan::body(name, &third)),
            Err("3 run_gh_raw_in_dir calls, want 2".into()),
            "{name}: a third run"
        );
        const ARM: &str =
            "run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body, timeout)";
        let alternate = body.replacen(
            ARM,
            "alternate::run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body)",
            1,
        );
        assert_ne!(alternate, body);
        for (what, mutant, clause) in [
            (
                "a qualified four-argument run",
                alternate,
                "a run that is not a bare `run_gh_raw_in_dir` call",
            ),
            (
                "a qualified run",
                body.replacen(ARM, &format!("alternate::{ARM}"), 1),
                "a run that is not a bare `run_gh_raw_in_dir` call",
            ),
            (
                "a method-form run",
                body.replacen(ARM, &format!("x.{ARM}"), 1),
                "a run that is not a bare `run_gh_raw_in_dir` call",
            ),
            (
                "a run without its timeout",
                body.replacen(
                    ARM,
                    "run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body)",
                    1,
                ),
                "a run whose fifth and last argument is not its timeout",
            ),
            (
                "a run with a sixth argument",
                body.replacen(
                    ARM,
                    "run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body, timeout, x)",
                    1,
                ),
                "a run whose fifth and last argument is not its timeout",
            ),
            (
                "a run with another fifth argument",
                body.replacen(
                    ARM,
                    "run_gh_raw_in_dir(repo_path, &s.dir, &gh_write_argv(args), body, x)",
                    1,
                ),
                "a run whose fifth and last argument is not its timeout",
            ),
            (
                "another attach bound",
                body.replacen(
                    "let timeout = attach_timeout(s.names.len());",
                    "let timeout = attach_timeout(1);",
                    1,
                ),
                "the last `timeout` binding before the staged run is not `let timeout = attach_timeout(s.names.len());`",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = choke_point_pipes_both_arms(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        // Each arm's timeout by its own nodes: the two runs' fifth arguments, swapped one at a
        // time, and the staged bound's argument.
        let scan = Scan::body(name, &body);
        let timeout_of = |dir: &str| {
            scan.reach("run_gh_raw_in_dir")
                .iter()
                .find(|r| r.arg(1).is_some_and(|d| d.is(dir)))
                .and_then(|r| r.arg(4))
                .unwrap_or_else(|| panic!("{name}: the run on `{dir}`"))
                .at()
        };
        let bound = scan
            .calls("attach_timeout")
            .expect_one()
            .arg(0)
            .unwrap_or_else(|| panic!("{name}: the attach bound's argument"))
            .at();
        let attach_let = scan
            .calls("attach_timeout")
            .expect_one()
            .stmt()
            .unwrap_or_else(|| panic!("{name}: the attach bound's statement"))
            .at();
        const LAST_BINDING: &str = "the last `timeout` binding before the staged run is not \
                                    `let timeout = attach_timeout(s.names.len());`";
        for (what, mutant, clause) in [
            (
                "the staged arm on the network bound",
                spliced(&body, timeout_of("&s.dir"), "GH_NETWORK_TIMEOUT"),
                "an arm whose timeout is not its own",
            ),
            (
                "the unstaged arm on the attach bound",
                spliced(&body, timeout_of("cwd"), "timeout"),
                "an arm whose timeout is not its own",
            ),
            (
                "an attach bound of one name",
                spliced(&body, bound, "1"),
                LAST_BINDING,
            ),
            (
                "a network bound shadowing the attach bound",
                spliced(
                    &body,
                    attach_let.end..attach_let.end,
                    "\n        let timeout = GH_NETWORK_TIMEOUT;",
                ),
                LAST_BINDING,
            ),
            (
                "the attach bound in an inner block under a network bound",
                format!(
                    "{}let timeout = GH_NETWORK_TIMEOUT;\n        {{ {} let _ = timeout; }}{}",
                    &body[..attach_let.start],
                    &body[attach_let.clone()],
                    &body[attach_let.end..]
                ),
                LAST_BINDING,
            ),
        ] {
            let why = choke_point_pipes_both_arms(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}");
        }
        let plain = "return run_gh(Some(repo_path), args, GH_NETWORK_TIMEOUT).await;";
        let at = body.find("let Some(s) = staged else {").unwrap();
        let reverted = spliced(&body, at..at, plain);
        assert_ne!(reverted, body);
        let why = choke_point_pipes_both_arms(&Scan::body(name, &reverted))
            .expect_err(&format!("{name}: a run_gh arm must flip"));
        assert_eq!(why, "a run_gh call", "{name}: {why}");
        let third = format!("{body};\n    run_gh_input(x, &gh_write_argv(args), body, t)");
        assert_ne!(third, body);
        let why = choke_point_pipes_both_arms(&Scan::body(name, &third))
            .expect_err(&format!("{name}: a third pipe must flip"));
        assert_eq!(why, "3 gh_write_argv calls, want 2", "{name}: {why}");
        let bound = format!(
            "{body};\n    let req = (&gh_write_argv(args), body, GH_NETWORK_TIMEOUT);\n    \
             run_gh_input(Some(repo_path), req.0, req.1, req.2)"
        );
        let why = choke_point_pipes_both_arms(&Scan::body(name, &bound))
            .expect_err(&format!("{name}: a tuple-bound pipe must flip"));
        assert_eq!(why, "3 gh_write_argv calls, want 2", "{name}: {why}");
        // A third argv-and-text pair in a `matches!` guard, read by token shape outside any
        // call's arguments.
        let guard =
            format!("{body};\n    let _ = matches!(t, _ if (&gh_write_argv(args), body, t) == x);");
        let why = choke_point_pipes_both_arms(&Scan::body(name, &guard))
            .expect_err(&format!("{name}: a pipe in token-shape input must flip"));
        assert_eq!(why, "3 gh_write_argv calls, want 2", "{name}: {why}");
        // A third pipe written inside macro input, in a braced arm and in an unbraced one.
        for arm in [
            "{ run_gh_input(Some(repo_path), &gh_write_argv(args), body, t).await?; }",
            "run_gh_input(Some(repo_path), &gh_write_argv(args), body, t).await?,",
        ] {
            let held =
                format!("{body};\n    tokio::select! {{ _ = std::future::ready(()) => {arm} }}");
            let why = choke_point_pipes_both_arms(&Scan::body(name, &held))
                .expect_err(&format!("{name}: a pipe in macro input must flip: {arm}"));
            assert_eq!(why, "3 gh_write_argv calls, want 2", "{name}: {why}");
        }
        // Each pinned position flips alone: the argv off argument 2, the text off 3.
        for (what, from, to) in [
            (
                "argv",
                "&s.dir, &gh_write_argv(args), body,",
                "&gh_write_argv(args), &s.dir, body,",
            ),
            (
                "text",
                "&gh_write_argv(args), body, timeout)",
                "&gh_write_argv(args), timeout, body)",
            ),
        ] {
            let moved = body.replacen(from, to, 1);
            assert_ne!(moved, body, "{what}");
            let why = choke_point_pipes_both_arms(&Scan::body(name, &moved))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "a run that does not pipe `body` after `&gh_write_argv(args)`",
                "{name}: {what}: {why}"
            );
        }
    }

    #[test]
    fn attach_tail_pairs_each_name_in_order() {
        assert!(attach_tail(&[]).is_empty());
        let ns = vec!["image-1.png".to_string(), "image-2.png".to_string()];
        assert_eq!(
            attach_tail(&ns),
            ["--attach", "image-1.png", "--attach", "image-2.png"]
        );
    }

    // The measured gh 2.103.3 fixtures.
    #[test]
    fn classify_reads_the_measured_runs() {
        let url = "https://github.com/o/r/issues/2#issuecomment-123";
        let stdout = format!("{url}\n");
        assert_eq!(last_url_line(&stdout), url);
        assert_eq!(classify_gh_attach_run(0, &stdout), GhAttachRun::Posted);
        // stderr for this run: `failed to upload image-2.png: open image-2.png: ...`
        assert_eq!(classify_gh_attach_run(1, &stdout), GhAttachRun::Partial);
        // stderr for this run ends `no comment was posted`.
        assert_eq!(classify_gh_attach_run(1, ""), GhAttachRun::Failed);
        assert_eq!(classify_gh_attach_run(0, ""), GhAttachRun::Posted);
    }

    #[test]
    fn stderr_names_the_first_failed_upload() {
        let ns = names();
        assert_eq!(
            failed_from_stderr(
                "failed to upload image-2.png: open image-2.png: The system cannot find the file specified.",
                &ns
            ),
            ["image-2.png", "image-3.png"]
        );
        assert_eq!(
            failed_from_stderr(
                "could not upload C:\\t\\image-2.png: open C:\\t\\image-2.png: x",
                &ns
            ),
            ["image-2.png", "image-3.png"]
        );
        assert_eq!(
            failed_from_stderr("failed to upload other.png: nope", &ns),
            ns
        );
        assert_eq!(failed_from_stderr("something else broke", &ns), ns);
    }

    #[test]
    fn body_keeps_only_the_failed_reference() {
        let body = "![a](https://github.com/user-attachments/assets/x) ![bad alt](image-2.png)";
        let ns = vec!["image-1.png".to_string(), "image-2.png".to_string()];
        assert_eq!(failed_from_body(body, &ns), ["image-2.png"]);
    }

    #[test]
    fn readback_endpoints() {
        assert_eq!(
            comment_id_from_url("https://github.com/o/r/issues/2#issuecomment-123"),
            Some("123")
        );
        assert_eq!(
            comment_id_from_url("https://github.com/o/r/pull/5#issuecomment-77"),
            Some("77")
        );
        assert_eq!(comment_id_from_url("https://github.com/o/r/issues/2"), None);
        assert_eq!(
            readback_endpoint(
                "o/r",
                Readback::Comment("https://x/o/r/pull/5#issuecomment-77")
            ),
            Some("repos/o/r/issues/comments/77".to_string())
        );
        assert_eq!(
            readback_endpoint("o/r", Readback::Pull(87)),
            Some("repos/o/r/pulls/87".to_string())
        );
        assert_eq!(readback_endpoint("{owner}/x", Readback::Pull(87)), None);
        assert_eq!(readback_endpoint("", Readback::Pull(87)), None);
        assert_eq!(readback_endpoint("o/r", Readback::Pull(0)), None);
    }

    #[test]
    fn attach_failures_map_to_the_app_sentences() {
        let e = gh_attach_failure(
            out(
                1,
                "",
                "attaching files requires write access to the repository",
            ),
            "parent/repo",
        );
        assert!(matches!(e, AppError::Gh(ref m)
            if m == "GitHub CLI only attaches images where you have write access, and you don't on parent/repo."));
        let e = gh_attach_failure(out(1, "", "unsupported authentication type"), "o/r");
        assert!(matches!(e, AppError::Gh(ref m) if m == crate::attachments::GH_AUTH_TYPE_REFUSAL));
        let e = gh_attach_failure(
            out(
                1,
                "",
                "attaching files is not supported on GitHub Enterprise Server\n",
            ),
            "o/r",
        );
        assert!(matches!(e, AppError::Gh(ref m)
            if m == "Image attachments need GitHub.com or GitHub Enterprise Cloud."));
        let e = gh_attach_failure(out(1, "", "  some other error \n"), "o/r");
        assert!(matches!(e, AppError::Gh(ref m) if m == "some other error"));
        let e = gh_attach_failure(out(1, "", ""), "o/r");
        assert!(matches!(e, AppError::Gh(ref m) if m == "gh exited with code 1"));
    }

    fn gh_message(e: AppError) -> String {
        match e {
            AppError::Gh(m) => m,
            other => panic!("expected a Gh error, got {other:?}"),
        }
    }

    #[test]
    fn a_named_failed_upload_on_a_create_leads_with_the_app_sentence() {
        let stderr = format!("failed to upload image-1.png: {}\r\n", lock(1));
        let m = gh_message(attached_run_failure(
            out(1, "", &stderr),
            "o/r",
            &names(),
            AttachedWrite::Create,
        ));
        assert_eq!(
            m,
            format!(
                "Nothing was created because image-1.png didn't upload. Try again.\n{}",
                stderr.trim()
            )
        );
    }

    #[test]
    fn a_named_failed_upload_on_a_post_says_posted() {
        let stderr = "could not upload image-1.png: boom\n";
        let m = gh_message(attached_run_failure(
            out(1, "", stderr),
            "o/r",
            &names(),
            AttachedWrite::Post,
        ));
        assert_eq!(
            m,
            "Nothing was posted because image-1.png didn't upload. Try again.\ncould not upload image-1.png: boom"
        );
    }

    /// New pull request pushes its branch before gh runs, so its first-image failure
    /// says the branch was pushed instead of "Nothing was created".
    #[test]
    fn a_named_failed_upload_on_a_pr_create_says_the_branch_was_pushed() {
        let stderr = format!("failed to upload image-1.png: {}\r\n", lock(1));
        let m = gh_message(attached_run_failure(
            out(1, "", &stderr),
            "o/r",
            &names(),
            AttachedWrite::PrCreate,
        ));
        assert_eq!(
            m,
            format!(
                "The branch was pushed, but the pull request wasn't created because image-1.png didn't upload. Try again.\n{}",
                stderr.trim()
            )
        );
    }

    #[test]
    fn a_later_failed_upload_keeps_the_gh_attach_failure_error() {
        let stderr = format!("failed to upload image-2.png: {}\n", lock(2));
        for write in [
            AttachedWrite::Create,
            AttachedWrite::PrCreate,
            AttachedWrite::Post,
        ] {
            let got = gh_message(attached_run_failure(
                out(1, "", &stderr),
                "o/r",
                &names(),
                write,
            ));
            let want = gh_message(gh_attach_failure(out(1, "", &stderr), "o/r"));
            assert_eq!(got, want, "{write:?}");
            assert!(!got.starts_with("Nothing was"), "{got}");
            assert!(!got.starts_with("The branch was pushed"), "{got}");
        }
    }

    /// A scan mentions `AttachedWrite::{kind}` exactly `count` times, and no other
    /// identifier path holds `AttachedWrite::` (a longer or prefixed path included).
    fn write_kind_mismatch(scan: &Scan, kind: &str, count: usize) -> Result<(), String> {
        let own = scan.paths(&format!("AttachedWrite::{kind}")).len();
        if own != count {
            return Err(format!("{own} `AttachedWrite::{kind}` paths, want {count}"));
        }
        let all = scan.idents("AttachedWrite::").len();
        if all != count {
            return Err(format!("{all} `AttachedWrite::` paths, want {count}"));
        }
        Ok(())
    }

    /// `name` passes `AttachedWrite::{kind}` exactly `count` times and no other write
    /// kind, so a swapped variant goes red.
    #[track_caller]
    fn assert_write_kind(source: &str, name: &str, kind: &str, count: usize) {
        let body = crate::github::repo_meta::tests::wiring_body(source, name);
        let scan = Scan::body(name, &body);
        assert_eq!(
            write_kind_mismatch(&scan, kind, count),
            Ok(()),
            "{}",
            scan.label()
        );
    }

    /// The exact-path count tells `PrCreate` from `Create`, so one arm passing the issue
    /// kind goes red.
    #[test]
    fn pr_create_passes_the_pr_create_kind_on_both_arms() {
        let source = include_str!("pr.rs");
        assert_write_kind(source, "gh_pr_create_core", "PrCreate", 2);
        let body = crate::github::repo_meta::tests::wiring_body(source, "gh_pr_create_core");
        let open = Scan::body("gh_pr_create_core", &body);
        let kind_check = |s: &Scan| write_kind_mismatch(s, "PrCreate", 2);
        let one_arm = body.replacen("AttachedWrite::PrCreate", "AttachedWrite::Create", 1);
        flips(
            &kind_check,
            &open,
            &one_arm,
            "one arm passing the issue kind",
            "1 `AttachedWrite::PrCreate` paths, want 2",
        );
        // A glob import spells `AttachedWrite::`, so a bare variant it lets in still counts.
        let globbed = body
            .replacen(
                "validate_branch(&base)?;",
                "use AttachedWrite::*;\n    validate_branch(&base)?;",
                1,
            )
            .replacen(
                "AttachedWrite::PrCreate",
                "if draft { Create } else { AttachedWrite::PrCreate }",
                1,
            );
        flips(
            &kind_check,
            &open,
            &globbed,
            "a glob-imported bare variant",
            "3 `AttachedWrite::` paths, want 2",
        );
        // Each of the two runs passes the kind as its write argument, so an alias spelling
        // another kind fails even while a spare mention keeps the counts.
        let direct = |scan: &Scan| -> Result<(), String> {
            let runs = scan.calls("run_gh_maybe_attached");
            if runs.len() != 2 {
                return Err("two `run_gh_maybe_attached` runs".into());
            }
            if !runs
                .iter()
                .all(|c| c.arg(5).is_some_and(|a| a.is("AttachedWrite::PrCreate")))
            {
                return Err("`AttachedWrite::PrCreate` as each run's write argument".into());
            }
            Ok(())
        };
        assert_eq!(direct(&open), Ok(()), "gh_pr_create_core\n{body}");
        flips(
            &direct,
            &open,
            &body.replacen("run_gh_maybe_attached(", "run_gh_other(", 1),
            "a run through another runner",
            "two `run_gh_maybe_attached` runs",
        );
        let aliased = body
            .replacen(
                "validate_branch(&base)?;",
                "use AttachedWrite as K;\n    let _spare = AttachedWrite::PrCreate;\n    validate_branch(&base)?;",
                1,
            )
            .replacen("        AttachedWrite::PrCreate,", "        K::Create,", 1);
        assert_eq!(
            kind_check(&Scan::body("gh_pr_create_core", &aliased)),
            Ok(()),
            "gh_pr_create_core: an aliased kind keeps the counts"
        );
        flips(
            &direct,
            &open,
            &aliased,
            "an aliased kind",
            "`AttachedWrite::PrCreate` as each run's write argument",
        );
    }

    #[test]
    fn pr_comment_passes_the_post_kind() {
        assert_write_kind(include_str!("pr.rs"), "gh_pr_comment", "Post", 1);
    }

    #[test]
    fn pr_edit_passes_the_edit_kind() {
        assert_write_kind(include_str!("pr.rs"), "gh_pr_edit_attached", "PrEdit", 1);
    }

    #[test]
    fn issue_create_passes_the_create_kind() {
        let source = include_str!("issue.rs");
        assert_write_kind(source, "gh_issue_create_attached", "Create", 1);
    }

    #[test]
    fn issue_comment_passes_the_post_kind() {
        assert_write_kind(include_str!("issue.rs"), "gh_issue_comment", "Post", 1);
    }

    #[test]
    fn issue_edit_passes_the_edit_kind() {
        let source = include_str!("issue.rs");
        assert_write_kind(source, "gh_issue_edit_attached", "IssueEdit", 1);
    }

    #[test]
    fn unnamed_or_refused_runs_keep_the_gh_attach_failure_error() {
        let refused =
            "attaching files requires write access to the repository\nfailed to upload image-1.png: x\n";
        let inputs = [
            (refused, "parent/repo"),
            ("  some other error \n", "o/r"),
            ("", "o/r"),
            ("failed to upload elsewhere.png: x\n", "o/r"),
        ];
        for write in [
            AttachedWrite::Create,
            AttachedWrite::PrCreate,
            AttachedWrite::Post,
        ] {
            for (stderr, slug) in inputs {
                let got = gh_message(attached_run_failure(
                    out(1, "", stderr),
                    slug,
                    &names(),
                    write,
                ));
                let want = gh_message(gh_attach_failure(out(1, "", stderr), slug));
                assert_eq!(got, want, "{write:?} {stderr:?}");
            }
        }
        let got = gh_message(attached_run_failure(
            out(1, "", refused),
            "parent/repo",
            &names(),
            AttachedWrite::Create,
        ));
        assert_eq!(
            got,
            "GitHub CLI only attaches images where you have write access, and you don't on parent/repo."
        );
    }

    #[test]
    fn an_edit_keeps_gh_attach_failure_even_for_a_named_upload() {
        let stderr = format!("failed to upload image-1.png: {}\n", lock(1));
        for write in [AttachedWrite::PrEdit, AttachedWrite::IssueEdit] {
            let got = gh_message(attached_run_failure(
                out(1, "", &stderr),
                "o/r",
                &names(),
                write,
            ));
            let want = gh_message(gh_attach_failure(out(1, "", &stderr), "o/r"));
            assert_eq!(got, want, "{write:?}");
            assert!(!got.starts_with("Nothing was"), "{got}");
        }
    }

    /// Every write kind's timeout says it may have landed, whatever the staging state;
    /// only a spawn failure with the session folder gone reads as no longer attached.
    #[test]
    fn a_write_error_hedges_a_timeout_and_names_a_vanished_folder() {
        use crate::forge::{write_timed_out, LandedWrite};
        let kinds = [
            (AttachedWrite::Create, LandedWrite::Created("issue")),
            (
                AttachedWrite::PrCreate,
                LandedWrite::CreatedAfterPush("pull request"),
            ),
            (AttachedWrite::Post, LandedWrite::Posted),
            (AttachedWrite::PrEdit, LandedWrite::Saved("pull request")),
            (AttachedWrite::IssueEdit, LandedWrite::Saved("issue")),
        ];
        let message = |e: AppError| match e {
            AppError::WriteTimedOut(m) => m,
            other => panic!("expected WriteTimedOut, got {other:?}"),
        };
        type WriteMap = dyn Fn(AppError, AttachedWrite, Option<&str>, bool) -> AppError;
        // Whether `map` turns every kind's timeout into its may-have-landed sentence.
        let hedges = |map: &WriteMap| {
            kinds.iter().all(|&(write, landed)| {
                let want = write_timed_out("GitHub", landed, 150).to_string();
                [Some("image-1.png"), None].into_iter().all(|staged| {
                    [true, false].into_iter().all(|dir| {
                        let got = map(AppError::Timeout(150), write, staged, dir);
                        matches!(&got, AppError::WriteTimedOut(m) if *m == want)
                    })
                })
            })
        };
        assert!(hedges(&gh_write_error));
        // Control: an identity mapper fails the timeout rows.
        assert!(!hedges(&|e, _, _, _| e), "the control must flip");
        let created = gh_write_error(AppError::Timeout(150), AttachedWrite::PrCreate, None, true);
        assert_eq!(
            message(created),
            message(write_timed_out(
                "GitHub",
                LandedWrite::CreatedAfterPush("pull request"),
                150
            ))
        );
        let gone = "image-1.png is no longer attached. Attach it again.";
        for e in [
            AppError::GhNotFound,
            AppError::Io(std::io::Error::other("x")),
        ] {
            let got = gh_write_error(e, AttachedWrite::Post, Some("image-1.png"), false);
            assert_eq!(got.to_string(), format!("invalid argument: {gone}"));
        }
        let unchanged = [
            (AppError::GhNotFound, None, false),
            (AppError::Io(std::io::Error::other("x")), None, false),
            (AppError::GhNotFound, Some("image-1.png"), true),
            (AppError::Gh("x".to_string()), Some("image-1.png"), false),
        ];
        for (e, staged, dir) in unchanged {
            let before = format!("{e:?}");
            let got = gh_write_error(e, AttachedWrite::Create, staged, dir);
            assert_eq!(format!("{got:?}"), before);
        }
    }

    /// Neither arm's run reaches a `?` before `gh_write_error` maps it.
    #[test]
    fn the_choke_point_maps_both_arms_run_errors() {
        let source = include_str!("pr.rs");
        let name = "run_gh_maybe_attached";
        let body = crate::github::repo_meta::tests::wiring_body(source, name);
        fn mapped(scan: &Scan) -> Result<(), String> {
            let runs = scan.reach("run_gh_raw_in_dir");
            if runs.len() != 2 {
                return Err(format!("{} run_gh_raw_in_dir calls, want 2", runs.len()));
            }
            let maps = scan.reach("gh_write_error");
            for (n, run) in runs.iter().enumerate() {
                let start = run.at().start;
                let Some(m) = maps.iter().find(|m| m.at().start > start) else {
                    return Err(format!("run {n} has no gh_write_error after it"));
                };
                // A method-form map's receiver is inside the window: it runs before the map.
                // A map read by token shape panics on its receiver read (none today), failing
                // closed.
                let end = if m.kind() == Kind::MethodCall {
                    m.receiver().map_or(m.at().start, |r| r.at().end)
                } else {
                    m.at().start
                };
                if tries_between(scan, start, end) != 0 {
                    return Err(format!("a `?` between run {n} and its gh_write_error"));
                }
            }
            Ok(())
        }
        assert_eq!(mapped(&Scan::body(name, &body)), Ok(()), "{name}");
        // A `?` on the run, on the map's receiver, or inside a method-form map's receiver.
        for (what, from, to) in [
            ("bare", ".await;", ".await?;"),
            ("tried", "run.map_err(", "run?.map_err("),
            (
                "method",
                "run.map_err(|e| gh_write_error(e, write, None, true))",
                "run?.gh_write_error(e, write, None, true)",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{name}: {what}");
            let why =
                mapped(&Scan::body(name, &mutant)).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "a `?` between run 0 and its gh_write_error",
                "{name}: {what}: {why}"
            );
        }
        let unmapped = body.replace("gh_write_error(", "other_error(");
        assert_ne!(unmapped, body);
        assert_eq!(
            mapped(&Scan::body(name, &unmapped)),
            Err("run 0 has no gh_write_error after it".into())
        );
        let third = format!("{body};\n    run_gh_raw_in_dir(x)");
        assert_eq!(
            mapped(&Scan::body(name, &third)),
            Err("3 run_gh_raw_in_dir calls, want 2".into())
        );
    }

    /// A pull request create's Err after the push leads with the push fact under kind
    /// `gh`; a timeout, the first-image refusal and a missing gh keep their own error, and
    /// every other write kind is unchanged.
    #[test]
    fn a_pr_create_error_after_the_push_says_the_branch_was_pushed() {
        use crate::forge::{write_timed_out, LandedWrite};
        let wrap = |detail: &str| {
            format!("The branch was pushed, but creating the pull request failed: {detail}")
        };
        let wrapped = |e: AppError| match after_push_error(e, AttachedWrite::PrCreate) {
            AppError::Gh(m) => m,
            other => panic!("expected kind gh, got {other:?}"),
        };
        assert_eq!(
            wrapped(AppError::Gh("gh: denied".into())),
            wrap("gh: denied")
        );
        assert_eq!(
            wrapped(crate::attachments::no_longer_attached("image-1.png")),
            "The branch was pushed, but creating the pull request failed: image-1.png is no longer attached. Attach it again."
        );
        let refusal = crate::attachments::write_access_refusal("o/r");
        assert_eq!(wrapped(AppError::Gh(refusal.clone())), wrap(&refusal));
        assert_eq!(
            wrapped(AppError::Io(std::io::Error::other("x"))),
            wrap("io error: x")
        );
        let git = AppError::Git {
            code: 128,
            stderr: "fatal: unable to access".into(),
        };
        assert_eq!(wrapped(git), wrap("fatal: unable to access"));
        // A bare timeout here never came from the create request, so it is no hedge.
        assert_eq!(
            wrapped(AppError::Timeout(120)),
            wrap("git operation timed out after 120s")
        );

        let first_image = "The branch was pushed, but the pull request wasn't created because image-1.png didn't upload. Try again.\nx";
        let kept = after_push_error(AppError::Gh(first_image.into()), AttachedWrite::PrCreate);
        assert!(
            matches!(&kept, AppError::Gh(m) if m == first_image),
            "{kept:?}"
        );
        let timed_out =
            || write_timed_out("GitHub", LandedWrite::CreatedAfterPush("pull request"), 150);
        let kept = after_push_error(timed_out(), AttachedWrite::PrCreate);
        assert_eq!(format!("{kept:?}"), format!("{:?}", timed_out()));
        let kept = after_push_error(AppError::GhNotFound, AttachedWrite::PrCreate);
        assert!(matches!(kept, AppError::GhNotFound), "{kept:?}");

        let others = [
            AttachedWrite::Create,
            AttachedWrite::Post,
            AttachedWrite::PrEdit,
            AttachedWrite::IssueEdit,
        ];
        for write in others {
            let rows = [
                AppError::Gh("gh: denied".into()),
                crate::attachments::no_longer_attached("image-1.png"),
                AppError::Io(std::io::Error::other("x")),
                AppError::Git {
                    code: 128,
                    stderr: "x".into(),
                },
                AppError::Timeout(120),
                timed_out(),
            ];
            for e in rows {
                let before = format!("{e:?}");
                assert_eq!(
                    format!("{:?}", after_push_error(e, write)),
                    before,
                    "{write:?}"
                );
            }
        }
    }

    /// Every Err `run_gh_maybe_attached` returns leaves one block that `after_push_error`
    /// maps once, so no exit skips the push lead.
    #[test]
    fn the_choke_point_maps_every_exit_after_the_push() {
        let name = "run_gh_maybe_attached";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        fn mapped(scan: &Scan) -> Result<(), String> {
            let tail = scan.stmts().last().filter(|s| !s.has_semi());
            let tail = tail.and_then(|s| s.expr()).ok_or("no tail expression")?;
            if !(tail.kind() == Kind::MethodCall && tail.name() == "map_err") {
                return Err("the tail is not a map_err".into());
            }
            if !tail
                .arg(0)
                .is_some_and(|a| a.is("|e| after_push_error(e, write)"))
            {
                return Err("the tail's map_err is not `|e| after_push_error(e, write)`".into());
            }
            let awaited = tail.receiver().filter(|r| r.kind() == Kind::Await);
            if !awaited
                .and_then(|r| r.expr())
                .is_some_and(|b| b.kind() == Kind::Async)
            {
                return Err("the tail does not map an awaited async block".into());
            }
            // `async {`: a `move` block would take the caller's values.
            let plain = awaited.and_then(|r| r.expr()).is_some_and(|b| {
                b.text()
                    .strip_prefix("async")
                    .is_some_and(|rest| rest.trim_start().starts_with('{'))
            });
            if !plain {
                return Err("the mapped block is no plain `async {`".into());
            }
            let mappers = scan.reach("after_push_error").len();
            if mappers != 1 {
                return Err(format!("{mappers} after_push_error calls, want 1"));
            }
            Ok(())
        }
        assert_eq!(mapped(&Scan::body(name, &body)), Ok(()), "{name}");
        let other_lead = body.replace("after_push_error(e, write)", "after_push_error(e, other)");
        assert_ne!(other_lead, body, "{name}");
        let why = mapped(&Scan::body(name, &other_lead))
            .expect_err(&format!("{name}: another lead must flip"));
        assert_eq!(
            why, "the tail's map_err is not `|e| after_push_error(e, write)`",
            "{name}: {why}"
        );
        let unmapped = body.replacen("\n    .map_err(|e| after_push_error(e, write))", "", 1);
        assert_ne!(unmapped, body);
        let why = mapped(&Scan::body(name, &unmapped))
            .expect_err(&format!("{name}: an unmapped tail must flip"));
        assert_eq!(why, "the tail is not a map_err", "{name}: {why}");
        let bypass = body.replacen(
            "    async {\n",
            "    fn x(e: AppError, write: AttachedWrite) -> AppError {\n        after_push_error(e, write)\n    }\n    async {\n",
            1,
        );
        assert_ne!(bypass, body);
        let why = mapped(&Scan::body(name, &bypass))
            .expect_err(&format!("{name}: a second mapper must flip"));
        assert_eq!(why, "2 after_push_error calls, want 1", "{name}: {why}");
        // The mapped receiver is the awaited async block: neither half may go.
        let unawaited = body.replacen("\n    .await\n    .map_err(", "\n    .map_err(", 1);
        let wrapped = body
            .replacen("    async {\n", "    wrap(async {\n", 1)
            .replacen("\n    }\n    .await\n", "\n    })\n    .await\n", 1);
        for (what, mutant) in [("unawaited", unawaited), ("wrapped", wrapped)] {
            assert_ne!(mutant, body, "{what}");
            let why =
                mapped(&Scan::body(name, &mutant)).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "the tail does not map an awaited async block",
                "{name}: {what}: {why}"
            );
        }
        let moved = body.replacen("    async {\n", "    async move {\n", 1);
        assert_ne!(moved, body);
        let why = mapped(&Scan::body(name, &moved))
            .expect_err(&format!("{name}: a `move` block must flip"));
        assert_eq!(
            why, "the mapped block is no plain `async {`",
            "{name}: {why}"
        );
        // The tail made a statement leaves the body no tail to map.
        assert_eq!(
            mapped(&Scan::body(name, &format!("{body};"))),
            Err("no tail expression".into())
        );
    }

    /// The two post-push sections of `gh_pr_create_core`: the upstream arm from its push
    /// statement to its `return Ok(PrCreateOutcome { .. })`, and the origin arm from its push
    /// statement to the end. The origin arm's pre-push reads sit between the two and are in
    /// neither. Each section's only `?` is the create's own `result?`, which
    /// `run_gh_maybe_attached` has already led with the push fact; this guards a future
    /// fallible step there, which would return its own kind without the lead.
    fn post_push_returns_only_the_create(scan: &Scan) -> Result<(), String> {
        push_argvs_are_direct(scan)?;
        let pushes = push_calls(scan);
        let [p1, p2] = pushes[..] else {
            return Err(format!("{} pushes, want 2", pushes.len()));
        };
        for (n, p) in [(1, p1), (2, p2)] {
            let argv = p
                .args()
                .iter()
                .any(|a| a.is("&[\"push\", \"-u\", \"origin\", &spec]"));
            if !argv {
                return Err(format!(
                    "push {n} does not pass `&[\"push\", \"-u\", \"origin\", &spec]`"
                ));
            }
            // The push anchors its section only as a whole `.await?` statement, and its own
            // arguments hold no `?`.
            let chain = p.chain();
            let Some(tried) = chain
                .get(1)
                .copied()
                .filter(|_| p.chain_names() == ["await", "?"])
            else {
                return Err(format!("push {n} is not `.await?`"));
            };
            let whole = tried.stmt().is_some_and(|s| {
                s.kind() == Kind::Stmt
                    && s.has_semi()
                    && s.expr().is_some_and(|e| e.at() == tried.at())
            });
            if !whole {
                return Err(format!("push {n} is not a whole `.await?` statement"));
            }
            if !scan.nodes().kind(Kind::Try).within(&p).is_empty() {
                return Err(format!("push {n} holds a `?` in its arguments"));
            }
        }
        // Implied by "push {n} is not a whole `.await?` statement": that statement holds the push.
        let (Some(s1), Some(s2)) = (p1.stmt(), p2.stmt()) else {
            return Err("a push outside a statement".into());
        };
        // Exact `Ok` (no turbofish) and `PrCreateOutcome` paths: a looser anchor could end
        // section 1 early and leave a later `?` uncounted.
        let outcome = |v: Node| {
            v.kind() == Kind::Call
                && v.path() == "Ok"
                && v.src().starts_with("Ok(")
                && v.arg(0)
                    .is_some_and(|s| s.kind() == Kind::Struct && s.path() == "PrCreateOutcome")
        };
        // Section 1 ends at the first outcome return after push 1, which comes before push 2.
        // A Return read by token shape panics on its `expr()` read (none today), failing
        // closed.
        let ret = scan
            .nodes()
            .kind(Kind::Return)
            .iter()
            .find(|r| r.at().start >= s1.at().end && r.expr().is_some_and(outcome))
            .filter(|r| r.at().start < p2.at().start)
            .ok_or("no `return Ok(PrCreateOutcome { .. })` between the pushes")?;
        // Section 1 takes the return itself, so a `?` inside the returned outcome counts.
        let sections = [
            (1, s1.at().end..ret.at().end),
            (2, s2.at().end..scan.text().len()),
        ];
        for (n, range) in sections {
            let tries = tries_between(scan, range.start, range.end);
            if tries != 1 {
                return Err(format!("section {n} holds {tries} `?`, want 1"));
            }
            let locals = scan.nodes().kind(Kind::Local).in_range(range);
            if !locals.iter().any(|l| l.is("let out = result?;")) {
                return Err(format!("section {n} holds no `let out = result?;`"));
            }
        }
        Ok(())
    }

    #[test]
    fn a_pr_create_returns_nothing_unled_after_either_push() {
        let name = "gh_pr_create_core";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let scan = Scan::body(name, &body);
        assert_eq!(post_push_returns_only_the_create(&scan), Ok(()), "{name}");
        let open = crate::source_scan::open_text(&scan);
        const PUSH: &str = "run_git_mutating_with_creds_for_branch(";
        let p = open.find(PUSH).expect("a push");
        let q = p + open[p..].find(".await?").expect("the push's await");
        // The push's path starts after the whitespace ahead of it.
        let path = open[..p].rfind(char::is_whitespace).map_or(0, |i| i + 1);
        for (mutant, clause) in [
            (
                spliced(&open, q..q + 7, ".await.ok()?"),
                "push 1 is not `.await?`",
            ),
            (
                spliced(&open, path..path, "let _p = "),
                "push 1 is not a whole `.await?` statement",
            ),
            (
                spliced(&open, p + PUSH.len()..p + PUSH.len(), "x()?, "),
                "push 1 holds a `?` in its arguments",
            ),
            (
                // Both push argvs in the first push call and the second made a pull: two
                // direct push argvs, one push call.
                {
                    const ARGV: &str = "&[\"push\", \"-u\", \"origin\", &spec]";
                    let second = open.rfind(ARGV).expect("the second push argv");
                    let pulled = spliced(&open, second + 2..second + 8, "\"pull\"");
                    let first = open.find(ARGV).expect("the first push argv") + ARGV.len();
                    spliced(&pulled, first..first, ", &[\"push\", \"x\"]")
                },
                "1 pushes, want 2",
            ),
        ] {
            assert_eq!(
                post_push_returns_only_the_create(&Scan::body(name, &mutant)),
                Err(clause.into()),
                "{name}: {clause}"
            );
        }
        let typed_exit = body.replacen(
            "return Ok(PrCreateOutcome {",
            "return Ok::<_, AppError>(PrCreateOutcome {",
            1,
        );
        assert_ne!(typed_exit, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &typed_exit))
            .expect_err(&format!("{name}: a turbofish exit must flip"));
        assert_eq!(
            why, "no `return Ok(PrCreateOutcome { .. })` between the pushes",
            "{name}: {why}"
        );
        let tried = body.replacen(
            "return Ok(PrCreateOutcome {",
            "validate_branch(&head)?;\n        return Ok(PrCreateOutcome {",
            1,
        );
        assert_ne!(tried, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &tried)).expect_err(
            &format!("{name}: an added `?` in the upstream arm must flip"),
        );
        assert_eq!(why, "section 1 holds 2 `?`, want 1", "{name}");
        let origin = body.rfind(PUSH).expect("the origin push");
        let pushed = origin + body[origin..].find(".await?;").expect("its `.await?;`") + 8;
        let in_macro = spliced(
            &body,
            pushed..pushed,
            "\n    macro_rules! read {\n        ($e:expr) => {\n            $e.await?\n        };\n    }\n    \
             let _pr = read!(gh_pr_view(&head));",
        );
        let why = post_push_returns_only_the_create(&Scan::body(name, &in_macro)).expect_err(
            &format!("{name}: a `?` in a local macro after the origin push must flip"),
        );
        assert_eq!(why, "section 2 holds 2 `?`, want 1", "{name}");
        // A fallible conversion inside the returned outcome, spliced at its field's value.
        let failed = scan
            .nodes()
            .kind(Kind::Return)
            .filter(|r| {
                r.expr().and_then(|ok| ok.arg(0)).is_some_and(|outcome| {
                    outcome.kind() == Kind::Struct && outcome.path() == "PrCreateOutcome"
                })
            })
            .expect_first()
            .expr()
            .and_then(|ok| ok.arg(0))
            .and_then(|outcome| outcome.field("failed_attachments"))
            .unwrap_or_else(|| panic!("{name}: the returned outcome's `failed_attachments`"))
            .at()
            .end;
        let converted = spliced(&body, failed..failed, "?");
        let why = post_push_returns_only_the_create(&Scan::body(name, &converted)).expect_err(
            &format!("{name}: a `?` inside the returned outcome must flip"),
        );
        assert_eq!(why, "section 1 holds 2 `?`, want 1", "{name}");
        // An exit ahead of the create's `result?` ends section 1 there.
        let early = body.replacen(
            "let out = result?;",
            "if matches!(&result, Err(AppError::WriteTimedOut(_))) {\n            \
             return Ok(PrCreateOutcome { pr: PrRef { number: 0, url: String::new() }, \
             failed_attachments: Vec::new(), followup_error: None });\n        }\n        \
             let out = result?;",
            1,
        );
        assert_ne!(early, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &early)).expect_err(
            &format!("{name}: an earlier exit in the upstream arm must flip"),
        );
        assert_eq!(why, "section 1 holds 0 `?`, want 1", "{name}");
        for nth in [0, 1] {
            let at = push_calls(&scan)[nth].stmt().unwrap().at().end;
            let read = spliced(&body, at..at, "\n    repo_base(repo_path).await?;");
            assert_ne!(read, body);
            let why = post_push_returns_only_the_create(&Scan::body(name, &read))
                .expect_err(&format!("{name}: a read after push {nth} must flip"));
            assert_eq!(
                why,
                format!("section {} holds 2 `?`, want 1", nth + 1),
                "{name}: a read after push {nth}: {why}"
            );
            // The section's `let` reads whole, so an annotated spelling is not it.
            let typed = format!(
                "{}{}",
                &body[..at],
                body[at..].replacen("let out = result?;", "let out: GhOutput = result?;", 1)
            );
            assert_ne!(typed, body);
            let why = post_push_returns_only_the_create(&Scan::body(name, &typed)).expect_err(
                &format!("{name}: an annotated `let out` after push {nth} must flip"),
            );
            assert_eq!(
                why,
                format!("section {} holds no `let out = result?;`", nth + 1),
                "{name}"
            );
            // The push is a whole `.await?` statement whose arguments hold no `?`.
            let (n, p) = (nth + 1, push_calls(&scan)[nth]);
            let st = p
                .stmt()
                .unwrap_or_else(|| panic!("{name}: push {n}'s statement"))
                .at();
            let q = p.chain()[1].at().end - 1;
            assert_eq!(&body[q..=q], "?", "{name}: push {n}");
            let last = p
                .last_arg()
                .unwrap_or_else(|| panic!("{name}: push {n}'s last argument"))
                .at();
            for (what, mutant, clause) in [
                (
                    "an unchecked push",
                    spliced(&body, q..q + 1, ".ok()"),
                    "is not `.await?`",
                ),
                (
                    "a bound unchecked push",
                    format!(
                        "{}let _ = {}{}",
                        &body[..st.start],
                        &body[st.start..q],
                        &body[q + 1..]
                    ),
                    "is not `.await?`",
                ),
                (
                    "a bound push",
                    spliced(&body, st.start..st.start, "let _ = "),
                    "is not a whole `.await?` statement",
                ),
                (
                    "a push as a block's tail",
                    format!(
                        "{}let _pushed = {{ {} }}{}",
                        &body[..st.start],
                        &body[st.start..=q],
                        &body[q + 1..]
                    ),
                    "is not a whole `.await?` statement",
                ),
                (
                    "a fallible step beside the push",
                    format!(
                        "{}({}, step()?){}",
                        &body[..st.start],
                        &body[st.start..=q],
                        &body[q + 1..]
                    ),
                    "is not a whole `.await?` statement",
                ),
                (
                    "a push argument holding a `?`",
                    format!(
                        "{}{{ step().await?; {} }}{}",
                        &body[..last.start],
                        &body[last.clone()],
                        &body[last.end..]
                    ),
                    "holds a `?` in its arguments",
                ),
                (
                    "a push argument holding a `?` in macro input",
                    format!(
                        "{}{{ tokio::select! {{ _ = std::future::ready(()) => step()?, }} {} }}{}",
                        &body[..last.start],
                        &body[last.clone()],
                        &body[last.end..]
                    ),
                    "holds a `?` in its arguments",
                ),
            ] {
                let why = post_push_returns_only_the_create(&Scan::body(name, &mutant))
                    .expect_err(&format!("{name}: push {n}: {what} must flip"));
                assert_eq!(why, format!("push {n} {clause}"), "{name}: {what}");
            }
        }
        let bound = body.replacen(
            "let staged = gh_attach_checks(",
            "let early = &[\"push\", \"origin\", head.as_str()];\n    \
             run_git_mutating_with_creds_for_branch(state, &repo_path, &cred, early, NETWORK_TIMEOUT, &head).await?;\n    \
             let staged = gh_attach_checks(",
            1,
        );
        assert_ne!(bound, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &bound))
            .expect_err(&format!("{name}: a bound push argv must flip"));
        assert_eq!(why, "3 `\"push\"` literals, want 2", "{name}");
        // A `?` directly ahead of the upstream return is still inside section 1.
        let ret = body.find("return Ok(PrCreateOutcome {").unwrap();
        let late = spliced(
            &body,
            ret..ret,
            "repo_base(repo_path).await?;\n            ",
        );
        assert_ne!(late, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &late))
            .expect_err(&format!("{name}: a late read must flip"));
        assert_eq!(why, "section 1 holds 2 `?`, want 1", "{name}: {why}");
        // The first push loses `-u`: its argv pin flips alone.
        let argv = "&[\"push\", \"-u\", \"origin\", &spec]";
        let untracked = body.replacen(argv, "&[\"push\", \"origin\", &spec]", 1);
        assert_ne!(untracked, body);
        let why = post_push_returns_only_the_create(&Scan::body(name, &untracked))
            .expect_err(&format!("{name}: an untracked push must flip"));
        assert_eq!(
            why, "push 1 does not pass `&[\"push\", \"-u\", \"origin\", &spec]`",
            "{name}: {why}"
        );
    }

    /// Both `gh api` write helpers map their run's timeout to the generic hedge before the
    /// exit check, once each; deleting either map must flip.
    #[test]
    fn the_gh_api_write_helpers_hedge_a_timeout() {
        let source = include_str!("pr.rs");
        let map =
            "crate::forge::timed_out_write(e, \"GitHub\", crate::forge::LandedWrite::Changed)";
        fn holds(scan: &Scan, run: &str) -> Result<(), String> {
            let maps = scan.reach("timed_out_write");
            let Some(map) = maps.first().filter(|_| maps.len() == 1) else {
                return Err(format!("{} timed_out_write calls, want 1", maps.len()));
            };
            let changed = ["e", "\"GitHub\"", "crate::forge::LandedWrite::Changed"];
            if !(map.kind() == Kind::Call
                && map.is_named("crate::forge::timed_out_write")
                && map.args_are(&changed))
            {
                return Err(
                    "the map is not `crate::forge::timed_out_write(e, .., Changed)`".into(),
                );
            }
            let result = scan.reach("gh_api_write_result");
            if !scan.ordered(&[&scan.calls(run), &maps, &result]) {
                return Err(format!(
                    "{run}, the map and gh_api_write_result out of order"
                ));
            }
            Ok(())
        }
        for (name, run) in [
            ("run_gh_api_write", "run_gh_raw"),
            ("run_gh_api_write_json", "run_gh_api_json"),
        ] {
            let body = crate::github::repo_meta::tests::wiring_body(source, name);
            assert_eq!(holds(&Scan::body(name, &body), run), Ok(()), "{name}");
            let unmapped = body.replace(map, "mapped(e)");
            assert_ne!(unmapped, body);
            let why = holds(&Scan::body(name, &unmapped), run)
                .expect_err(&format!("{name}: an unmapped run must flip"));
            assert_eq!(
                why, "0 timed_out_write calls, want 1",
                "{name}: control: {why}"
            );
            // The map's path and its argument list each flip alone; a method form fails the
            // path too, since a method call's path is its name.
            let posted = map.replace("Changed", "Posted");
            for (what, to) in [
                ("path", map.replacen("crate::forge::", "crate::other::", 1)),
                ("method", map.replacen("crate::forge::", "forge.", 1)),
                ("args", posted),
            ] {
                let mutant = body.replace(map, &to);
                assert_ne!(mutant, body, "{name}: {what}");
                let why = holds(&Scan::body(name, &mutant), run)
                    .expect_err(&format!("{name}: {what} must flip"));
                assert_eq!(
                    why, "the map is not `crate::forge::timed_out_write(e, .., Changed)`",
                    "{name}: {what}: {why}"
                );
            }
            // The result read hoisted to the body's start.
            let early = body.replacen('{', "{ gh_api_write_result(x);", 1);
            assert_eq!(
                holds(&Scan::body(name, &early), run),
                Err(format!(
                    "{run}, the map and gh_api_write_result out of order"
                ))
            );
        }
    }

    /// The REST pull request edit re-leads its timeout with its noun once, after the write
    /// and after the eviction. Its write helper already maps the timeout under `Changed`,
    /// and the eviction skips only `GhNotFound`, so it reads either form alike.
    #[test]
    fn the_rest_pr_edit_hedges_its_timeout_after_the_eviction() {
        let name = "gh_pr_edit";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        fn holds(scan: &Scan) -> Result<(), String> {
            let maps = scan.reach("timed_out_write");
            let Some(map) = maps.first().filter(|_| maps.len() == 1) else {
                return Err(format!("{} timed_out_write calls, want 1", maps.len()));
            };
            if map.kind() != Kind::Call || !map.is_named("timed_out_write") {
                return Err("the map is not a timed_out_write call".into());
            }
            let before = |n: Option<Node>| n.is_some_and(|n| n.at().start < map.at().start);
            if !before(scan.calls("run_gh_api_write_json").first()) {
                return Err("the write does not precede the map".into());
            }
            let evictions = scan.nodes().kind(Kind::Call);
            let eviction = evictions
                .iter()
                .find(|c| c.name().starts_with("invalidate_"));
            if !before(eviction) {
                return Err("the eviction does not precede the map".into());
            }
            let saved = scan.calls("LandedWrite::Saved");
            let noun = saved.iter().any(|c| {
                c.args().len() == 1 && c.arg(0).and_then(|a| a.value()) == Some("pull request")
            });
            if !noun {
                return Err("no `LandedWrite::Saved(\"pull request\")`".into());
            }
            Ok(())
        }
        assert_eq!(holds(&Scan::body(name, &body)), Ok(()), "{name}");
        let unwritten = body.replace("run_gh_api_write_json(", "other_write_json(");
        assert_ne!(unwritten, body, "{name}");
        assert_eq!(
            holds(&Scan::body(name, &unwritten)),
            Err("the write does not precede the map".into()),
            "{name}: no write"
        );
        let two_nouns = body.replacen(
            "Saved(\"pull request\")",
            "Saved(\"pull request\", \"issue\")",
            1,
        );
        assert_ne!(two_nouns, body);
        let why = holds(&Scan::body(name, &two_nouns))
            .expect_err(&format!("{name}: a second landed-write argument must flip"));
        assert_eq!(
            why, "no `LandedWrite::Saved(\"pull request\")`",
            "{name}: {why}"
        );
        let deleted = respell_first_callee(name, &body, "timed_out_write", "mapped");
        // A map put ahead of the eviction statement, found by the node `holds` reads, so a
        // comment or literal naming `invalidate_` never takes it.
        let ahead_of_eviction = |text: &str| {
            let at = Scan::body(name, text)
                .nodes()
                .kind(Kind::Call)
                .iter()
                .find(|c| c.name().starts_with("invalidate_"))
                .and_then(|c| c.stmt())
                .unwrap_or_else(|| panic!("{name}: the eviction statement"))
                .at()
                .start;
            spliced(text, at..at, "timed_out_write(); ")
        };
        let moved = ahead_of_eviction(&deleted);
        let first = Scan::body(name, &deleted).stmts().expect_first().at().start;
        let commented = ahead_of_eviction(&spliced(
            &deleted,
            first..first,
            "// invalidate_ names the eviction\n    ",
        ));
        let noun = body.replacen("\"pull request\"", "\"issue\"", 1);
        let map = "crate::forge::timed_out_write(";
        let longer = body.replacen(map, "crate::forge::xtimed_out_write(", 1);
        let method = body.replacen(map, "e.timed_out_write(", 1);
        for (mutant, clause) in [
            (moved, "the eviction does not precede the map"),
            (commented, "the eviction does not precede the map"),
            (deleted, "0 timed_out_write calls, want 1"),
            (noun, "no `LandedWrite::Saved(\"pull request\")`"),
            (longer, "the map is not a timed_out_write call"),
            (method, "the map is not a timed_out_write call"),
        ] {
            assert_ne!(mutant, body);
            let why = holds(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {clause} must flip"));
            assert_eq!(why, clause, "{name}: {why}");
        }
    }

    #[test]
    fn partial_failed_prefers_the_readback() {
        let ns = names();
        assert_eq!(
            partial_failed(
                Some("![x](image-3.png)"),
                "failed to upload image-1.png: x",
                &ns
            ),
            ["image-3.png"]
        );
        assert_eq!(
            partial_failed(
                None,
                "failed to upload image-2.png: open image-2.png: x",
                &ns
            ),
            ["image-2.png", "image-3.png"]
        );
        assert_eq!(
            partial_failed(None, "failed to upload C:/elsewhere/unknown.png: x", &ns),
            ns
        );
    }

    /// The one wrapper the follow-up may carry: the timeout hedge, which leaves every other
    /// error as it came back.
    const FOLLOWUP_HEDGE: &str =
        "|e| { crate::forge::timed_out_write(e, \"GitHub\", crate::forge::LandedWrite::Changed) }";
    const FOLLOWUP_CHAIN: &str =
        "the assignment is not `run_gh(..).await.map(drop).map_err(FOLLOWUP_HEDGE)`";

    /// The created PR's follow-up result reaches `created_outcome` as it came back, past
    /// only `FOLLOWUP_HEDGE`: no `?`, other wrapper or early return, so a failed follow-up
    /// is Ok with its cause. The bare identifier `followup` (not `followup_error`) appears
    /// only at its binding, its one assignment and as `created_outcome`'s last argument.
    fn followup_reaches_the_outcome(scan: &Scan) -> Result<(), String> {
        let locals = scan.nodes().kind(Kind::Local);
        let binds = locals.filter(|l| l.is("let mut followup = Ok(());"));
        if binds.len() != 1 {
            return Err(format!(
                "{} `let mut followup = Ok(());`, want 1",
                binds.len()
            ));
        }
        let assigns = scan.nodes().kind(Kind::Assign);
        let assigns = assigns.filter(|a| a.lhs().is_some_and(|l| l.is("followup")));
        let Some(assign) = assigns.first().filter(|_| assigns.len() == 1) else {
            return Err(format!("{} assignments to followup, want 1", assigns.len()));
        };
        let runs = scan.calls("run_gh").within(&assign);
        let Some(run) = runs.first().filter(|_| runs.len() == 1) else {
            return Err(format!(
                "{} run_gh calls in the assignment, want 1",
                runs.len()
            ));
        };
        if run.path() != "run_gh" {
            return Err("the follow-up run is not a bare `run_gh`".into());
        }
        let jumps = scan
            .nodes()
            .filter(|n| matches!(n.kind(), Kind::Stmt | Kind::Local | Kind::Return));
        if !jumps.within(&run).is_empty() {
            return Err("the follow-up run's arguments hold a statement or a `return`".into());
        }
        let chain = run.chain();
        if run.chain_names() != ["await", "map", "map_err"]
            || !chain.get(1).is_some_and(|m| m.args_are(&["drop"]))
            || !chain.get(2).is_some_and(|m| m.args_are(&[FOLLOWUP_HEDGE]))
            || chain.last().map(|n| n.at()) != assign.rhs().map(|r| r.at())
        {
            return Err(FOLLOWUP_CHAIN.into());
        }
        let outcomes = scan.calls("crate::attachments::created_outcome");
        let args = [
            "PrRef { number, url }",
            "staged.as_ref()",
            "failed",
            "followup",
        ];
        if !(outcomes.len() == 1 && outcomes.first().is_some_and(|c| c.args_are(&args))) {
            return Err("created_outcome does not take `followup` as it came back".into());
        }
        // Ahead of the count, which a shadowing `let` also moves, so its control names it.
        if locals.iter().any(|l| l.pat() == Some(tokens("followup"))) {
            return Err("a shadowing `let followup`".into());
        }
        let bare = scan.idents("followup").len() - scan.idents("followup_").len();
        if bare != 3 {
            return Err(format!("`followup` named {bare} times, want 3"));
        }
        Ok(())
    }

    #[test]
    fn pr_create_followup_failure_is_a_created_outcome() {
        let name = "gh_pr_create_core";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(
            followup_reaches_the_outcome(&Scan::body(name, &body)),
            Ok(()),
            "{name}"
        );
        let at = body
            .find("followup = run_gh(")
            .unwrap_or_else(|| panic!("{name}: the follow-up run"));
        let arg = body[at..]
            .find("&edit_args")
            .map(|n| at + n)
            .unwrap_or_else(|| panic!("{name}: the follow-up's `&edit_args`"));
        let held_arg = spliced(&body, arg..arg + "&edit_args".len(), "{ let args = &edit_args; if args.is_empty() { return Err(AppError::InvalidArgument(\"empty edit\".into())); } args }");
        let bind = "let mut followup = Ok(());";
        let annotated = body.replacen(bind, "let mut followup: _ = Ok(());", 1);
        let let_else = body.replacen(
            bind,
            "let mut followup = Ok(()) else { unreachable!() };",
            1,
        );
        for (what, mutant, clause) in [
            (
                "a statement in the run's argument",
                &held_arg,
                "the follow-up run's arguments hold a statement or a `return`",
            ),
            (
                "an annotated bind",
                &annotated,
                "0 `let mut followup = Ok(());`, want 1",
            ),
            (
                "a let-else bind",
                &let_else,
                "0 `let mut followup = Ok(());`, want 1",
            ),
        ] {
            assert_ne!(*mutant, body, "{name}: {what}");
            let why = followup_reaches_the_outcome(&Scan::body(name, mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        // The hedge's `.map_err(..)` and the `;` ending the assignment, by text after the run.
        let hedge = at
            + body[at..]
                .find(".map_err(")
                .unwrap_or_else(|| panic!("{name}: the follow-up's hedge"));
        let end = hedge
            + body[hedge..]
                .find(';')
                .unwrap_or_else(|| panic!("{name}: the assignment's `;`"));
        let outcome = "    Ok(crate::attachments::created_outcome(";
        let clauses = [
            FOLLOWUP_CHAIN,
            "created_outcome does not take `followup` as it came back",
            "`followup` named 4 times, want 3",
        ];
        for (mutated, clause) in [
            spliced(&body, hedge..end, ".map_err(wrap)"),
            body.replacen("        followup,\n    )", "        followup?,\n    )", 1),
            body.replacen(
                outcome,
                &format!("    if followup.is_err() {{\n        return Err(e);\n    }}\n{outcome}"),
                1,
            ),
        ]
        .into_iter()
        .zip(clauses)
        {
            assert_ne!(mutated, body);
            let why = followup_reaches_the_outcome(&Scan::body(name, &mutated))
                .expect_err(&format!("{name}: {clause} must flip"));
            assert_eq!(why, clause, "{name}: {why}");
        }
        // The hedge dropped, the chain, the assignment's value and the shadowing `let` each
        // flip alone.
        let shadow =
            "        let followup = followup;\n    Ok(crate::attachments::created_outcome(";
        for (what, mutant, clause) in [
            ("unhedged", spliced(&body, hedge..end, ""), FOLLOWUP_CHAIN),
            ("chain", spliced(&body, end..end, ".into()"), FOLLOWUP_CHAIN),
            ("value", spliced(&body, end..end, " == x"), FOLLOWUP_CHAIN),
            (
                "shadow",
                body.replacen(outcome, shadow, 1),
                "a shadowing `let followup`",
            ),
        ] {
            assert_ne!(mutant, body, "{what}");
            let why = followup_reaches_the_outcome(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        // The outcome's segment-aligned path, the bare run, and each "exactly one" pin.
        for (what, mutant, clause) in [
            (
                "outcome path",
                body.replacen(outcome, "    Ok(crate::other::created_outcome(", 1),
                "created_outcome does not take `followup` as it came back",
            ),
            (
                "run path",
                body.replacen("followup = run_gh(", "followup = gh::run_gh(", 1),
                "the follow-up run is not a bare `run_gh`",
            ),
            (
                "no run",
                body.replacen("followup = run_gh(", "followup = run_cli(", 1),
                "0 run_gh calls in the assignment, want 1",
            ),
            (
                "second binding",
                format!("{body};\n    let mut followup = Ok(());"),
                "2 `let mut followup = Ok(());`, want 1",
            ),
            (
                "second assignment",
                format!("{body};\n    followup = other"),
                "2 assignments to followup, want 1",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = followup_reaches_the_outcome(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    // Clean releases every posted file, partial keeps only the failed ones, and either
    // Err arm keeps them all for the next save.
    #[tokio::test]
    async fn settled_edits_release_exactly_the_posted_files() {
        use crate::attachments::tests::{entries, fill, private_root, SID};
        let all = ["image-1.png", "image-2.png", "image-3.png"];
        let failed = names()[1..].to_vec();
        let rows = [
            ("saved", GhEditRun::Saved, &[][..]),
            ("partial", GhEditRun::Partial(failed), &all[1..]),
            ("refused", GhEditRun::Failed, &all[..]),
            ("body dropped", GhEditRun::BodyDropped(None), &all[..]),
        ];
        for (label, run, kept) in rows {
            let root = private_root();
            let dir = root.path().join(SID);
            fill(&dir, 3);
            let staged = StagedRefs {
                names: names(),
                dir: dir.clone(),
            };
            release_settled_edit(&staged, &run).await;
            assert_eq!(entries(&dir), kept, "{label}");
        }
    }

    /// gh's file-lock stderr detail for `image-N.png`, as measured on Windows.
    fn lock(n: u8) -> String {
        format!(
            "open image-{n}.png: The process cannot access the file because it is being used by another process."
        )
    }

    // An edit prints the URL even after dropping the body: only stderr decides.
    #[test]
    fn edit_runs_classify_by_stderr_never_by_the_url() {
        use GhEditRun::{BodyDropped, Failed, Partial, Saved};
        let ns = names();
        let from = |k: usize| Partial(ns[k..].to_vec());
        let first = || BodyDropped(Some("image-1.png".to_string()));
        let url = "https://github.com/o/r/issues/91\n";
        let warned = format!("Warning: x\r\n{url}");
        let row3 = format!("failed to upload image-1.png: {}\r\n", lock(1));
        let row4 = format!("failed to upload image-2.png: {}\r\n", lock(2));
        let [refused_1, refused_2, refused_3, refused_path] = [
            "image-1.png",
            "image-2.png",
            "image-3.png",
            "C:\\t\\image-2.png",
        ]
        .map(refused);
        let rows = [
            (1, 0, url, "", Saved),
            (2, 0, "", "", Saved),
            (3, 1, url, row3.as_str(), first()),
            (4, 1, url, row4.as_str(), from(1)),
            (5, 1, url, "failed to upload image-3.png: x", from(2)),
            (
                6,
                1,
                url,
                "could not upload C:\\t\\image-2.png: open C:\\t\\image-2.png: x",
                from(1),
            ),
            (
                7,
                1,
                url,
                "could not upload C:\\t\\image-1.png: rate limited; wait and try again",
                first(),
            ),
            (8, 1, url, "could not upload image-2.png\n", from(1)),
            (9, 1, url, "failed to upload /tmp/x/image-2.png: x", from(1)),
            (10, 1, url, "failed to upload other.png: nope", BodyDropped(None)),
            (11, 1, url, "failed to upload IMAGE-2.PNG: x", BodyDropped(None)),
            (12, 1, url, "something else broke", BodyDropped(None)),
            (13, 1, url, "", BodyDropped(None)),
            (14, 1, warned.as_str(), row4.as_str(), from(1)),
            (15, 1, "", row3.as_str(), Failed),
            (
                16,
                1,
                "",
                "failed to update https://github.com/o/r/issues/91: HTTP 422",
                Failed,
            ),
            // A refusal on a LATER image: gh saved the body with the earlier ones.
            (
                17,
                1,
                url,
                "could not upload image-2.png: attaching files requires write access to the repository",
                from(1),
            ),
            (18, 1, url, "unsupported authentication type", Failed),
            (
                19,
                1,
                url,
                "attaching files is not supported on GitHub Enterprise Server",
                Failed,
            ),
            // gh's bare form ends at its line, CRLF or not, whatever follows it.
            (20, 1, url, "could not upload image-2.png\r\nnext: line\r\n", from(1)),
            (21, 1, url, refused_3.as_str(), from(2)),
            (22, 1, url, refused_path.as_str(), from(1)),
            // The first image refused keeps the mapped sentence: the body was dropped.
            (23, 1, url, refused_1.as_str(), Failed),
            (24, 1, "", refused_2.as_str(), Failed),
        ];
        for (row, code, stdout, stderr, want) in &rows {
            assert_eq!(
                &classify_gh_edit_run(*code, stdout, stderr, &ns),
                want,
                "T1 row {row}"
            );
        }
        // Control: the refusal marker checked before the named file reads row 17 as
        // Failed, so the order above is what turns it partial.
        let marker_first = |code: i32, stdout: &str, stderr: &str| {
            if code != 0 && gh_refused(stderr) {
                Failed
            } else {
                classify_gh_edit_run(code, stdout, stderr, &ns)
            }
        };
        let (row, code, stdout, stderr, _) = &rows[16];
        assert_eq!(*row, 17);
        assert_eq!(
            marker_first(*code, stdout, stderr),
            Failed,
            "row 17 control"
        );
    }

    /// gh's per-upload write-access refusal for `path`.
    fn refused(path: &str) -> String {
        format!("could not upload {path}: attaching files requires write access to the repository")
    }

    #[test]
    fn body_dropped_text_leads_with_the_contract_sentence() {
        let row3 = format!("failed to upload image-1.png: {}", lock(1));
        assert_eq!(
            edit_body_dropped_text(Some("image-1.png"), &format!("{row3}\n")),
            format!(
                "The description wasn't saved because image-1.png didn't upload. Your other changes were saved. Save again to retry.\n{row3}"
            )
        );
        let generic = "The description wasn't saved because an image didn't upload. Your other changes were saved. Save again to retry.";
        assert_eq!(
            edit_body_dropped_text(None, "something else broke\n"),
            format!("{generic}\nsomething else broke")
        );
        for blank in ["", " \r\n "] {
            assert_eq!(edit_body_dropped_text(None, blank), generic);
        }
    }

    #[test]
    fn partial_body_is_kept_only_when_it_agrees_with_stderr() {
        let ns = names();
        let failed = &ns[1..];
        let agreeing =
            "![a](https://github.com/user-attachments/assets/x) ![b](image-2.png) ![c](image-3.png)";
        assert_eq!(edit_partial_body(None, &ns, failed), None);
        assert_eq!(
            edit_partial_body(Some(agreeing), &ns, failed),
            Some(agreeing.to_string())
        );
        for disagreeing in [
            "the old description",
            "![a](image-1.png) ![b](image-2.png) ![c](image-3.png)",
            "![a](https://github.com/user-attachments/assets/x) ![b](image-2.png)",
        ] {
            assert_eq!(
                edit_partial_body(Some(disagreeing), &ns, failed),
                None,
                "{disagreeing}"
            );
        }
    }

    #[test]
    fn failed_upload_index_reads_the_path_up_to_its_line_end() {
        let ns = names();
        let row3 = format!("failed to upload image-1.png: {}\r\n", lock(1));
        let row4 = format!("failed to upload image-2.png: {}\r\n", lock(2));
        assert_eq!(failed_upload_index(&row3, &ns), Some(0));
        assert_eq!(failed_upload_index(&row4, &ns), Some(1));
        assert_eq!(failed_upload_index("something else broke", &ns), None);
        // The comment and PR-create fallback reads gh's bare form, which has no colon.
        for bare in [
            "could not upload image-2.png\n",
            "could not upload image-2.png\r\nnext: line\r\n",
        ] {
            assert_eq!(
                failed_from_stderr(bare, &ns),
                ["image-2.png", "image-3.png"],
                "{bare:?}"
            );
            assert_eq!(
                partial_failed(None, bare, &ns),
                ["image-2.png", "image-3.png"],
                "{bare:?}"
            );
        }
    }

    #[test]
    fn issue_readback_endpoints() {
        assert_eq!(
            readback_endpoint("o/r", Readback::Issue(91)),
            Some("repos/o/r/issues/91".to_string())
        );
        assert_eq!(readback_endpoint("o/r", Readback::Issue(0)), None);
        assert_eq!(readback_endpoint("{owner}/x", Readback::Issue(91)), None);
    }

    /// An issue create classifies like the other creates: a printed URL means it exists.
    #[test]
    fn issue_create_runs_classify_and_scrape_like_other_creates() {
        let url = "https://github.com/o/r/issues/91\n";
        assert_eq!(classify_gh_attach_run(0, url), GhAttachRun::Posted);
        assert_eq!(classify_gh_attach_run(1, url), GhAttachRun::Partial);
        assert_eq!(classify_gh_attach_run(1, ""), GhAttachRun::Failed);
        assert_eq!(
            scrape_pr_ref(url),
            (91, "https://github.com/o/r/issues/91".to_string())
        );
    }

    #[test]
    fn pr_edit_attach_argv_sends_the_trimmed_title_and_base_only_when_given() {
        let ns = vec!["image-1.png".to_string()];
        let tail = ["--attach", "image-1.png"];
        let lead = |title| ["pr", "edit", "5", "--repo", "o/r", "--title", title];
        let args = pr_edit_attach_args("5", "o/r", "  Title \n", None, &ns);
        assert_eq!(args, [&lead("Title")[..], &tail[..]].concat());
        let no_base = args;
        let args = pr_edit_attach_args("5", "o/r", "Title", Some("main"), &ns);
        assert_eq!(
            args,
            [&lead("Title")[..], &["--base", "main"][..], &tail[..]].concat()
        );
        for flag in [
            "--assignee",
            "--milestone",
            "--type",
            "--add-label",
            "--body",
            "--body-file",
        ] {
            assert!(!args.contains(&flag), "{flag}");
            assert!(!no_base.contains(&flag), "{flag}");
        }
    }

    /// The stack memo is evicted after the attempt and before its error propagates.
    fn evicts_after_the_attempt(scan: &Scan) -> Result<(), String> {
        let attempts = scan.calls("run_gh_maybe_attached").filter(|c| {
            c.path() == "run_gh_maybe_attached"
                && c.chain_names() == ["await"]
                && c.stmt().is_some_and(|s| {
                    s.kind() == Kind::Local
                        && s.text().starts_with(&tokens("let result ="))
                        && s.else_body().is_none()
                        && s.expr().map(|e| e.at()) == c.chain().last().map(|n| n.at())
                })
        });
        let Some(attempt) = attempts.first().filter(|_| attempts.len() == 1) else {
            return Err("no one `let result = run_gh_maybe_attached(..).await;`".into());
        };
        let evictions = scan.reach("invalidate_stack_memo_after");
        let Some(evict) = evictions.first().filter(|_| evictions.len() == 1) else {
            return Err(format!(
                "{} invalidate_stack_memo_after calls, want 1",
                evictions.len()
            ));
        };
        if !(evict.kind() == Kind::Call
            && evict.is_named("invalidate_stack_memo_after")
            && evict.args_are(&["&slug", "&result"]))
        {
            return Err("the eviction is not `invalidate_stack_memo_after(&slug, &result)`".into());
        }
        let own = |s: &Node| s.expr().is_some_and(|e| e.at() == evict.at());
        let Some(stmt) = evict.stmt().filter(|s| s.kind() == Kind::Stmt && own(s)) else {
            return Err("the eviction is not a statement of its own".into());
        };
        if stmt.prev().map(|p| p.at()) != attempt.stmt().map(|s| s.at()) {
            return Err("the eviction does not directly follow the attempt".into());
        }
        let later = scan.nodes().kind(Kind::Local).after(&stmt);
        if !later.iter().any(|l| l.is("let out = result?;")) {
            return Err("no `let out = result?;` after the eviction".into());
        }
        Ok(())
    }

    #[test]
    fn pr_edit_attached_evicts_the_stack_memo_after_the_attempt() {
        let name = "gh_pr_edit_attached";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(
            evicts_after_the_attempt(&Scan::body(name, &body)),
            Ok(()),
            "{name}"
        );
        let mutated = body.replacen("    invalidate_stack_memo_after(&slug, &result);\n", "", 1);
        assert_ne!(mutated, body);
        let why = evicts_after_the_attempt(&Scan::body(name, &mutated))
            .expect_err(&format!("{name}: a missing eviction must flip"));
        assert_eq!(
            why, "0 invalidate_stack_memo_after calls, want 1",
            "{name}: {why}"
        );
        // A `?` on the attempt, or an initializer that only holds it, has no one attempt.
        let attempt = "let result = run_gh_maybe_attached(";
        for (what, mutant) in [
            ("tried", body.replacen(".await;", ".await?;", 1)),
            (
                "wrapped",
                body.replacen(attempt, "let result = x + run_gh_maybe_attached(", 1),
            ),
            (
                "annotated",
                body.replacen(
                    attempt,
                    "let result: AppResult<_> = run_gh_maybe_attached(",
                    1,
                ),
            ),
            (
                "let-else",
                body.replacen(
                    ".await;",
                    ".await else {\n        return Ok(());\n    };",
                    1,
                ),
            ),
            (
                "qualified",
                body.replacen(
                    attempt,
                    "let result = crate::github::pr::run_gh_maybe_attached(",
                    1,
                ),
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = evicts_after_the_attempt(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "no one `let result = run_gh_maybe_attached(..).await;`",
                "{name}: {what}: {why}"
            );
        }
        // The eviction's own statement and its place right after the attempt flip alone.
        let evict = "    invalidate_stack_memo_after(&slug, &result);\n";
        for (what, to, clause) in [
            (
                "nested",
                "    drop(invalidate_stack_memo_after(&slug, &result));\n",
                "the eviction is not a statement of its own",
            ),
            (
                "apart",
                "    drop(());\n    invalidate_stack_memo_after(&slug, &result);\n",
                "the eviction does not directly follow the attempt",
            ),
            (
                "bound",
                "    let _ = invalidate_stack_memo_after(&slug, &result);\n",
                "the eviction is not a statement of its own",
            ),
            (
                "method",
                "    x.invalidate_stack_memo_after(&slug, &result);\n",
                "the eviction is not `invalidate_stack_memo_after(&slug, &result)`",
            ),
            (
                "args",
                "    invalidate_stack_memo_after(&slug, &result, x);\n",
                "the eviction is not `invalidate_stack_memo_after(&slug, &result)`",
            ),
            (
                "longer",
                "    xinvalidate_stack_memo_after(&slug, &result);\n",
                "the eviction is not `invalidate_stack_memo_after(&slug, &result)`",
            ),
        ] {
            let mutant = body.replacen(evict, to, 1);
            assert_ne!(mutant, body, "{name}: {what}");
            let why = evicts_after_the_attempt(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        // The `let out` reads whole, so an annotated spelling is not it.
        let typed = body.replacen("let out = result?;", "let out: GhOutput = result?;", 1);
        assert_ne!(typed, body);
        let why = evicts_after_the_attempt(&Scan::body(name, &typed))
            .expect_err(&format!("{name}: an annotated `let out` must flip"));
        assert_eq!(why, "no `let out = result?;` after the eviction", "{name}");
    }

    /// The edit routes never reach the create-side read-back-first heuristics, which
    /// would read a dropped body's old description as "everything posted".
    fn avoids_create_heuristics(scan: &Scan) -> Result<(), String> {
        if !scan.reach("attach_failed_after").is_empty() {
            return Err("an attach_failed_after call".into());
        }
        if !scan.reach("partial_failed").is_empty() {
            return Err("a partial_failed call".into());
        }
        Ok(())
    }

    #[test]
    fn attached_pr_edits_settle_through_the_edit_classifier() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        for (name, callee, renamed) in [
            (
                "settle_attached_edit",
                "classify_gh_edit_run(",
                "classify_run(",
            ),
            (
                "gh_pr_edit_attached",
                "settle_attached_edit(",
                "settle_edit(",
            ),
        ] {
            let body = wiring_body(source, name);
            let callee = callee.trim_end_matches('(');
            let calls_through = |body: &str| -> Result<(), String> {
                let scan = Scan::body(name, body);
                if scan.calls(callee).is_empty() {
                    return Err(format!("a `{callee}` call"));
                }
                Ok(())
            };
            assert_eq!(calls_through(&body), Ok(()), "{name}");
            let bypass = body.replacen(&format!("{callee}("), renamed, 1);
            assert_ne!(bypass, body);
            assert_eq!(
                calls_through(&bypass),
                Err(format!("a `{callee}` call")),
                "{name}: the presence control must flip"
            );
            let scan = Scan::body(name, &body);
            assert_eq!(avoids_create_heuristics(&scan), Ok(()), "{}", scan.label());
            for (mutated, clause) in [
                (
                    format!("{body};\n    attach_failed_after(x);"),
                    "an attach_failed_after call",
                ),
                (
                    format!("{body};\n    x.partial_failed(y);"),
                    "a partial_failed call",
                ),
            ] {
                assert_ne!(mutated, body, "{name}");
                let scan = Scan::body(name, &mutated);
                let why = avoids_create_heuristics(&scan)
                    .expect_err(&format!("{}: {clause} must flip", scan.label()));
                assert_eq!(why, clause, "{}: {why}", scan.label());
            }
        }
    }

    const DROPPED_MARKER: &str = "Your other changes were saved";

    /// The files holding the body-dropped marker anywhere but its one builder and this
    /// test module; the frontend reads the marker as "the title and base were saved".
    fn stray_marker_files(files: &[(String, String)]) -> Vec<String> {
        use crate::github::repo_meta::tests::wiring_body;
        let stray = |path: &str, text: &str| {
            let text = text.replace("\r\n", "\n");
            if !path.ends_with("github/pr.rs") {
                return text.contains(DROPPED_MARKER);
            }
            let start = text.find("mod attach_tests {").unwrap_or(text.len());
            let end = text[start..]
                .find("\n}\n")
                .map_or(text.len(), |e| start + e);
            let outside = text[..start].matches(DROPPED_MARKER).count()
                + text[end..].matches(DROPPED_MARKER).count();
            let builder = wiring_body(&text, "edit_body_dropped_text");
            outside != 1 || builder.matches(DROPPED_MARKER).count() != 1
        };
        files
            .iter()
            .filter(|(path, text)| stray(path, text))
            .map(|(path, _)| path.clone())
            .collect()
    }

    #[test]
    fn the_body_dropped_marker_lives_only_in_its_builder() {
        use crate::github::repo_meta::tests::rust_sources;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_sources(&root, &mut files);
        assert!(files.iter().any(|(p, _)| p.ends_with("github/pr.rs")));
        assert!(files.iter().any(|(p, _)| p.ends_with("forge/mod.rs")));
        assert!(
            stray_marker_files(&files).is_empty(),
            "{:?}",
            stray_marker_files(&files)
        );
        let copy = format!("const T: &str = \"{DROPPED_MARKER}\";\n");
        let mut elsewhere = files.clone();
        elsewhere.push(("src/x.rs".to_string(), copy.clone()));
        assert_eq!(stray_marker_files(&elsewhere), ["src/x.rs"]);
        let mut twice = files.clone();
        let pr = twice
            .iter_mut()
            .find(|(p, _)| p.ends_with("github/pr.rs"))
            .unwrap();
        pr.1 = format!("{copy}{}", pr.1);
        let path = pr.0.clone();
        assert_eq!(stray_marker_files(&twice), [path.as_str()]);
    }
}

/// The outcome of a successful merge — the merge was accepted; `cleanup_warning`
/// carries a human-readable caveat about what did NOT happen afterwards. Two
/// causes, both GitHub-only by construction (GitLab and Bitbucket fold deletion
/// into the atomic merge server-side): the post-merge remote head-branch cleanup
/// failed, or the merge was handed to a merge QUEUE (or, with cleanup asked for, GitHub
/// didn't report it merged in time), where cleanup is deliberately skipped. A merge
/// *failure* is still an `Err`, never an outcome with a warning.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrMergeOutcome {
    /// `Some(msg)` — accepted, but with a caveat the user must see (cleanup failed,
    /// or the merge is queued and the branch was left alone); `msg` always states
    /// what did happen. `None` — merged and cleaned up cleanly.
    pub cleanup_warning: Option<String>,
    /// The merge was handed to a merge QUEUE, or GitHub hadn't reported it merged
    /// when the head-branch cleanup gave up waiting, so it can't count as landed. State, not
    /// prose: `cleanup_warning` carries the human detail, but a programmatic caller
    /// (the MCP merge tool, the frontend) must branch on this rather than parse a
    /// message — and must not treat the PR as merged or its branch as deleted.
    pub queued: bool,
    /// The merge went through GitHub's stack path (merge-async), which merges or queues
    /// the layers below it too; false on every other path and forge.
    pub stacked: bool,
}

/// Drops the trailing ` (<path>)` go-gh appends to a GraphQL error message — the
/// mutation path is GitHub's plumbing, not something a reader acts on.
///
/// A GraphQL path is one token (`mergePullRequest`, `a.b.0`), so a parenthetical
/// holding a SPACE is the author's own aside and survives. And go-gh joins several
/// errors into one line (`m1 (p1), m2 (p2)`), where dropping only the last would leave
/// the first inline and read as mangled — so a message carrying more than one
/// path-shaped parenthetical rides through whole.
fn strip_graphql_path(msg: &str) -> &str {
    let msg = msg.trim();
    let mut found: Option<(usize, usize)> = None;
    let mut count = 0usize;
    let mut cursor = 0usize;
    while let Some(rel) = msg[cursor..].find(" (") {
        let open = cursor + rel;
        let inner = open + " (".len();
        let Some(rel_close) = msg[inner..].find(')') else {
            break;
        };
        let close = inner + rel_close;
        if !msg[inner..close].is_empty() && !msg[inner..close].contains(' ') {
            count += 1;
            found = Some((open, close));
        }
        cursor = close + 1;
    }
    match found {
        Some((open, close)) if count == 1 && close + 1 == msg.len() => msg[..open].trim_end(),
        _ => msg,
    }
}

/// A refused `gh pr merge`, in the app's own words — `None` for any stderr that isn't
/// one of the shapes below, so an unrecognized failure still surfaces gh's raw text.
///
/// Matching is per LINE, which is what drops gh's advice lines (`--auto`, `--admin`,
/// `gh pr checkout …` — flags and a flow this app doesn't offer) instead of showing
/// them. Within a line the reason is matched as a substring: cli/cli writes it as
/// `<FailureIcon> Pull request <owner>/<repo>#<n> is not mergeable: <reason>.`
/// (`pkg/cmd/pr/merge/merge.go`, `canMerge` + `blockedReason`), so the anchor sits
/// after a prefix that carries the repo slug and the PR number. A GraphQL refusal is
/// GitHub's own sentence, which go-gh formats as `GraphQL: <message> (<path>)`.
fn classify_gh_merge_refusal(stderr: &str) -> Option<String> {
    const GRAPHQL: &str = "GraphQL: ";
    for line in stderr.lines() {
        let line = line.trim();
        // pflag's refusal of the one flag that sets the floor for an edited merge; the
        // whole line must match, so cobra's usage echo can't.
        if line == "unknown flag: --match-head-commit" {
            return Some(GH_TOO_OLD_FOR_MESSAGE.to_string());
        }
        if line.contains("is not mergeable: the base branch policy prohibits the merge") {
            return Some(
                "GitHub is blocking this merge — branch protections aren't satisfied yet."
                    .to_string(),
            );
        }
        if line.contains("is not mergeable: the head branch is not up to date") {
            return Some(
                "The branch is behind its base — update the branch, then merge.".to_string(),
            );
        }
        if line.contains("is not mergeable: the merge commit cannot be cleanly created") {
            return Some(
                "The branch has conflicts with its base — resolve them, then merge.".to_string(),
            );
        }
        // GitHub's refusal of a `--match-head-commit` that no longer names the head.
        // `Base branch was modified` is a different refusal and keeps GitHub's words.
        if line.contains("Head branch was modified") {
            return Some(HEAD_MOVED_REFUSAL.to_string());
        }
        if let Some(idx) = line.find(GRAPHQL) {
            let msg = strip_graphql_path(&line[idx + GRAPHQL.len()..]);
            if !msg.is_empty() {
                return Some(msg.to_string());
            }
        }
    }
    None
}

/// A stack member merges through merge-async, which can land several PRs, so a custom
/// message is refused there rather than dropped.
fn stacked_message_refusal(
    stacked: bool,
    message: Option<&crate::forge::MergeMessage>,
) -> AppResult<()> {
    if stacked && message.is_some() {
        return Err(AppError::InvalidArgument(
            "A stacked pull request merges through its stack and can land several pull requests, so it can't take a custom commit message. Merge it without one."
                .into(),
        ));
    }
    Ok(())
}

/// The body gh reads from stdin (`--body-file -`); empty without a message.
fn gh_merge_stdin(message: Option<&crate::forge::MergeMessage>) -> String {
    message
        .map(|m| crate::forge::normalize_merge_body(&m.body))
        .unwrap_or_default()
}

const HEAD_MOVED_REFUSAL: &str = "This pull request got new commits after its commit message was loaded, so nothing was merged. Check the message and merge again.";
const ALREADY_MERGED_REFUSAL: &str =
    "This pull request was already merged, so your edited message wasn't used.";
const GH_TOO_OLD_FOR_MESSAGE: &str = "Merging with an edited message needs GitHub CLI 2.13 or newer, so nothing was merged. Update gh, then merge again.";

/// Whether an exit-0 `gh pr merge` that sent a message reported the pull request as
/// merged before this call, which then used no message: a stderr line whose text before
/// its first `Pull request ` holds nothing alphanumeric (gh's icon, never an echoed
/// `--subject` argument) and that ends with `#<number> was already merged`.
/// The number alone identifies it: gh prints the slug as it resolved it, which need not
/// match ours letter for letter.
fn merged_before_with_message(message_sent: bool, number: u64, stderr: &str) -> bool {
    let tail = format!("#{number} was already merged");
    let bare_lead = |lead: &str| !lead.chars().any(char::is_alphanumeric);
    message_sent
        && stderr.lines().any(|line| {
            let line = line.trim_end();
            let lead = line.split_once("Pull request ").map(|(lead, _)| lead);
            lead.is_some_and(bare_lead) && line.ends_with(&tail)
        })
}

/// A full GitHub commit id. GitHub refuses a shorter `expectedHeadOid` even when it
/// names the head, so nothing else may be sent as one.
pub(crate) fn is_github_head_oid(sha: &str) -> bool {
    sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The whole `gh pr merge` request: argv and stdin. The title rides argv as ONE
/// `--subject=` element (gh has no file flag for it, and the `=` form keeps a leading
/// `-` from parsing as a flag); the body always rides stdin, a blank one included.
/// A message always binds to its head through `--match-head-commit`, so one without a
/// full head id is refused; without a message the argv is exactly `base`.
fn gh_merge_request(
    base: &[&str],
    message: Option<&crate::forge::MergeMessage>,
    sha: Option<&str>,
) -> AppResult<(Vec<String>, String)> {
    let mut argv: Vec<String> = base.iter().map(|s| s.to_string()).collect();
    if let Some(m) = message {
        let Some(sha) = sha.filter(|s| is_github_head_oid(s)) else {
            return Err(crate::forge::unbound_message_refusal("pull request"));
        };
        argv.push("--match-head-commit".to_string());
        argv.push(sha.to_string());
        argv.push(format!("--subject={}", m.title.trim()));
        argv.push("--body-file".to_string());
        argv.push("-".to_string());
    }
    Ok((argv, gh_merge_stdin(message)))
}

/// Merges the PR with the given strategy ("merge"/"squash"/"rebase"). With
/// `delete_branch`, only the *remote* head branch is removed — local branch and
/// HEAD are untouched. Each message in `messages` already passed the shape checks;
/// the slot is chosen here, after this function's own strategy check. A message
/// travels with `sha`, a full head id; without a message `sha` is not sent (see
/// [`gh_merge_request`]).
///
/// Deliberately NOT `gh pr merge --delete-branch`: that also deletes the LOCAL
/// branch and moves HEAD to the default branch, diverging from GitLab/Bitbucket
/// (whose deletion is server-side and remote-only). We merge, then DELETE the
/// remote ref via the API.
///
/// Merge failure = `Err`. A successful [`PrMergeOutcome`] covers two non-clean
/// endings, both carrying `cleanup_warning` and neither an error: the merge landed
/// but branch cleanup failed, or the merge isn't confirmed landed (`queued`), in which
/// case cleanup is deliberately skipped — deleting the head branch of an open pull
/// request closes it and drops it from the queue. A plain `gh pr merge` exits 0 after
/// only enqueuing, so the plain path deletes only once GitHub reports the PR merged.
pub async fn gh_pr_merge(
    repo_path: String,
    number: u64,
    strategy: String,
    delete_branch: bool,
    sha: Option<String>,
    lens: Option<String>,
    messages: crate::forge::MergeMessages,
) -> AppResult<PrMergeOutcome> {
    let n = number.to_string();
    let method = match strategy.as_str() {
        "merge" => "--merge",
        "squash" => "--squash",
        "rebase" => "--rebase",
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown merge strategy: {strategy}"
            )));
        }
    };
    let message = crate::forge::single_commit_message(&strategy, &["rebase"], messages)?;
    // Every gh call of the merge, its confirm read and its cleanup runs on this one target,
    // built from one read of each remote URL, so an origin edit mid-merge can't pair a slug
    // with another URL's host. The upstream lens rides the origin host (see
    // `gh_host_for_repo`).
    let remote = crate::github::lens_remote(lens.as_deref())?;
    let url = crate::git::remote::git_remote_url(repo_path.clone(), remote.to_string()).await?;
    let slug = crate::github::slug_from_remote_url(remote, &url)?;
    let origin_url = if remote == "origin" {
        Some(url)
    } else {
        crate::git::remote::git_remote_url(repo_path.clone(), "origin".to_string())
            .await
            .ok()
    };
    let target = GhTarget {
        host: match origin_url {
            Some(origin_url) => crate::github::runner::gh_host_for_url(&origin_url).await,
            None => None,
        },
        slug: slug.clone(),
    };
    let outcome = async {
        // One read decides the state guard and the stack route: a failed read refuses
        // the merge, and an inconclusive `stack` in a readable body takes the legacy path.
        // A stack member rejects both `gh pr merge` and the plain REST merge endpoint, and
        // merging one also merges every unmerged layer below it.
        let stacked_probe = gh_merge_precheck(&repo_path, &target, number).await?;
        let mut queue_named = false;
        let mut stack_merged = None;
        let (queued, stacked) = if stacked_probe {
            stacked_message_refusal(true, message.as_ref())?;
            let result = gh_pr_merge_async(&repo_path, &target, number, &strategy).await?;
            let queued = result == StackedMergeResult::Queued;
            stack_merged = MergedPull::from_stack_merged(&target, number, result);
            (queued, true)
        } else {
            let (argv, stdin) = gh_merge_request(
                &["pr", "merge", &n, method, "--repo", &slug],
                message.as_ref(),
                sha.as_deref(),
            )?;
            let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
            let host = target.host.as_deref();
            let result =
                run_gh_input_raw_on_host(Some(&repo_path), host, &argv, &stdin, GH_NETWORK_TIMEOUT)
                    .await;
            invalidate_repo_meta_after(&slug, &result);
            invalidate_stack_memo_after(&slug, &result);
            let result = result.map_err(|e| {
                crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
            });
            let out = result?;
            if out.code != 0 {
                // Raw rather than `run_gh` only so the refusal can be reworded: gh's own
                // blob advises `--auto`/`--admin`/`gh pr checkout`, none of which this app
                // offers. Every unrecognized failure keeps `run_gh`'s exact fallback.
                let raw = out.stderr.trim();
                return Err(AppError::Gh(match classify_gh_merge_refusal(&out.stderr) {
                    Some(message) => message,
                    None if raw.is_empty() => format!("gh exited with code {}", out.code),
                    None => raw.to_string(),
                }));
            }
            // gh 2.103.3 exits 0 for a pull request merged before this call, matching head
            // or not, saying only `! Pull request <slug>#<n> was already merged` on stderr.
            if merged_before_with_message(message.is_some(), number, &out.stderr) {
                return Err(AppError::Gh(ALREADY_MERGED_REFUSAL.to_string()));
            }
            queue_named = gh_names_merge_queue(number, &out.stderr);
            (false, false)
        };
        // Merge accepted: from here a cleanup failure is a warning on success, never an error.
        // Only a merged witness reaches the delete; without one the branch stays and the
        // merge reads as not landed.
        let delete_head = async |merged: Option<MergedPull>| match merged {
            Some(merged) => {
                let deleted = gh_delete_remote_head_branch(&repo_path, &merged).await;
                (deleted.err().map(|e| e.to_string()), false)
            }
            None => (Some(format!("GitHub accepted the merge of #{number} but hasn't reported it merged yet, so the remote branch was left in place. It may be waiting in a merge queue.")), true),
        };
        let (cleanup_warning, not_landed) =
            match merge_cleanup(queued, queue_named, stacked, delete_branch) {
                MergeCleanup::Nothing => (None, false),
                MergeCleanup::Notice(notice) => {
                    let warning = match (notice, delete_branch) {
                        // gh's queue lines also cover auto-merge armed while checks are
                        // pending, so this can't claim the PR is in the queue yet.
                        (QueueNotice::QueueNamed, true) => format!("GitHub took the merge of #{number} for its merge queue or will merge it once its requirements pass, so the remote branch was left in place."),
                        (QueueNotice::QueueNamed, false) => format!("GitHub took the merge of #{number} for its merge queue or will merge it once its requirements pass."),
                        // A queued merge has NOT landed — deleting the head branch now would
                        // break the merge the queue is still holding.
                        (QueueNotice::StackQueued, true) => format!("Merging #{number} was queued on GitHub and will land when the queue completes. The remote branch was left in place for the queue."),
                        (QueueNotice::StackQueued, false) => format!("Merging #{number} was queued on GitHub and will land when the queue completes."),
                    };
                    (Some(warning), true)
                }
                MergeCleanup::DeleteConfirmed => delete_head(stack_merged).await,
                MergeCleanup::ConfirmThenDelete => {
                    let merged =
                        gh_reports_merged_within(&repo_path, &target, number, &MERGE_CONFIRM_DELAYS)
                            .await;
                    delete_head(merged).await
                }
            };
        Ok(PrMergeOutcome {
            cleanup_warning,
            queued: not_landed,
            stacked,
        })
    }
    .await;
    invalidate_repo_meta_after(&slug, &outcome);
    invalidate_stack_memo_after(&slug, &outcome);
    outcome
}

/// The repository one merge's gh calls target: `host` is the `GH_HOST` pin (`None` sends
/// none) and `slug` the base repository, both resolved once by [`gh_pr_merge`].
#[derive(Clone, Debug, PartialEq)]
struct GhTarget {
    host: Option<String>,
    slug: String,
}

/// What a merge does after GitHub accepted it, decided before any confirm read.
#[derive(Clone, Copy, Debug, PartialEq)]
enum MergeCleanup {
    Nothing,
    /// The merge hasn't landed: the branch stays and a notice says why.
    Notice(QueueNotice),
    /// Delete the head once GitHub reports the pull request merged.
    ConfirmThenDelete,
    /// Delete the head now: a stack `Merged` result already confirmed the merge.
    DeleteConfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum QueueNotice {
    /// gh named a merge queue (or auto-merge armed) on the plain path.
    QueueNamed,
    /// GitHub's async merge answered `enqueued`.
    StackQueued,
}

/// Total over every input: a queue flag wins over all else, since deleting the head of an
/// open pull request closes it and drops it from the queue. A plain `gh pr merge` exits 0
/// after only enqueuing, so its exit alone never proves the merge landed.
fn merge_cleanup(
    queued: bool,
    queue_named: bool,
    stacked: bool,
    delete_branch: bool,
) -> MergeCleanup {
    if queue_named {
        MergeCleanup::Notice(QueueNotice::QueueNamed)
    } else if queued {
        MergeCleanup::Notice(QueueNotice::StackQueued)
    } else if !delete_branch {
        MergeCleanup::Nothing
    } else if stacked {
        MergeCleanup::DeleteConfirmed
    } else {
        MergeCleanup::ConfirmThenDelete
    }
}

/// The witness the head delete takes: its fields are private to this module, so only a
/// read GitHub answered merged or a stack `Merged` result can mint one.
mod merged_pull {
    use super::{pull_reports_merged, GhTarget, StackedMergeResult};

    #[derive(Debug)]
    pub(super) struct MergedPull {
        target: GhTarget,
        number: u64,
    }

    impl MergedPull {
        pub(super) fn from_merged_read(
            target: &GhTarget,
            number: u64,
            body: &[u8],
        ) -> Option<Self> {
            (pull_reports_merged(body) == Some(true)).then(|| Self {
                target: target.clone(),
                number,
            })
        }

        pub(super) fn from_stack_merged(
            target: &GhTarget,
            number: u64,
            result: StackedMergeResult,
        ) -> Option<Self> {
            (result == StackedMergeResult::Merged).then(|| Self {
                target: target.clone(),
                number,
            })
        }

        pub(super) fn target(&self) -> &GhTarget {
            &self.target
        }

        pub(super) fn number(&self) -> u64 {
            self.number
        }
    }
}
use merged_pull::MergedPull;

/// The waits before each read of [`gh_reports_merged_within`]: GitHub was measured
/// reporting a pull request merged about 3 s after its merge call returned, so the
/// reads land at roughly 0, 1, 3 and 6 s.
const MERGE_CONFIRM_DELAYS: [std::time::Duration; 4] = [
    std::time::Duration::ZERO,
    std::time::Duration::from_secs(1),
    std::time::Duration::from_secs(2),
    std::time::Duration::from_secs(3),
];
/// Each confirm read's own budget, short so a hung read can't hold the merge's answer.
const MERGE_CONFIRM_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether gh's stderr says the merge went to a merge queue (gh 2.103.3,
/// `pkg/cmd/pr/merge/merge.go`): `warnf` prints, terminal or not, `! The merge strategy
/// for <base> is set by the merge queue` whenever a strategy flag meets a queue, and
/// `! Pull request <slug>#<n> is already queued to merge` before exiting 0. Its
/// "will be added to the merge queue" line goes through `infof`, which is silent
/// without a terminal, so it is never matched.
fn gh_names_merge_queue(number: u64, stderr: &str) -> bool {
    let already = format!("#{number} is already queued to merge");
    let bare_lead = |lead: &str| !lead.chars().any(char::is_alphanumeric);
    stderr.lines().any(|line| {
        let line = line.trim_end();
        let led = |anchor: &str| {
            line.split_once(anchor)
                .is_some_and(|(lead, _)| bare_lead(lead))
        };
        (led("The merge strategy for ") && line.ends_with(" is set by the merge queue"))
            || (led("Pull request ") && line.ends_with(&already))
    })
}

/// Reads the pull request on `target` after each wait in `delays` until GitHub reports it
/// merged. `None` when no read did: a failed or unreadable read counts as not merged, so
/// the caller leaves the head branch alone.
async fn gh_reports_merged_within(
    repo_path: &str,
    target: &GhTarget,
    number: u64,
    delays: &[std::time::Duration],
) -> Option<MergedPull> {
    let endpoint = format!("repos/{}/pulls/{number}", target.slug);
    let endpoint = endpoint.as_str();
    let host = target.host.as_deref();
    merged_within(target, number, delays, move || async move {
        run_gh_raw_on_host(
            Some(repo_path),
            host,
            &["api", endpoint],
            MERGE_CONFIRM_READ_TIMEOUT,
        )
        .await
    })
    .await
}

async fn merged_within<F, Fut>(
    target: &GhTarget,
    number: u64,
    delays: &[std::time::Duration],
    mut read: F,
) -> Option<MergedPull>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = AppResult<GhOutput>>,
{
    for delay in delays {
        if !delay.is_zero() {
            tokio::time::sleep(*delay).await;
        }
        let merged = read()
            .await
            .ok()
            .filter(|out| out.code == 0)
            .and_then(|out| MergedPull::from_merged_read(target, number, &out.stdout));
        if merged.is_some() {
            return merged;
        }
    }
    None
}

/// Whether a `repos/{slug}/pulls/{n}` body reports the pull request merged; `None` when
/// it isn't a JSON object (strict UTF-8, like the merge's precheck).
fn pull_reports_merged(body: &[u8]) -> Option<bool> {
    match serde_json::from_slice::<serde_json::Value>(body) {
        Ok(value) if value.is_object() => Some(pull_value_reports_merged(&value)),
        _ => None,
    }
}

/// A true `merged` or a non-blank `merged_at` string means merged, whatever `state` says.
fn pull_value_reports_merged(value: &serde_json::Value) -> bool {
    value.get("merged").and_then(serde_json::Value::as_bool) == Some(true)
        || value
            .get("merged_at")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|at| !at.trim().is_empty())
}

pub(crate) const GH_CLOSED_REFUSAL: &str = "This pull request was closed on GitHub, so nothing was merged. Reopen it if you still want to merge it.";
const GH_MERGED_REFUSAL: &str =
    "This pull request was already merged on GitHub, so there was nothing left to merge.";
const GH_UNREACHABLE_LEAD: &str = "Couldn't reach GitHub to confirm this pull request is still open, so nothing was merged. Try again.";
const GH_UNCONFIRMED_LEAD: &str =
    "Couldn't confirm this pull request is still open on GitHub, so nothing was merged. Try again.";

/// The merge's one read of the pull request, before anything is sent: `Ok(stacked)`
/// for an open (or unknown-state) one. Stack membership is read at merge time through
/// `pull_stack_ref_value`, the same parser the detail view uses.
async fn gh_merge_precheck(repo_path: &str, target: &GhTarget, number: u64) -> AppResult<bool> {
    let endpoint = format!("repos/{}/pulls/{number}", target.slug);
    let host = target.host.as_deref();
    let read = run_gh_raw_on_host(Some(repo_path), host, &["api", &endpoint], GH_TIMEOUT).await;
    gh_merge_precheck_outcome(read)
}

/// Merged (`merged` or a `merged_at`) wins over `state`; `closed` refuses; any other or
/// missing `state` lets the merge go, where GitHub decides. A failed read, or one that
/// isn't a JSON object, refuses; an inconclusive `stack` reads as not stacked.
fn gh_merge_precheck_outcome(read: AppResult<GhOutput>) -> AppResult<bool> {
    let out = read.map_err(gh_merge_precheck_failed)?;
    if out.code != 0 {
        let raw = out.stderr.trim();
        return Err(gh_merge_precheck_failed(AppError::Gh(if raw.is_empty() {
            format!("gh exited with code {}", out.code)
        } else {
            raw.to_string()
        })));
    }
    // Strict UTF-8: a lossy decode turns an invalid byte in `state` into an unknown state,
    // which would proceed.
    let value = match serde_json::from_slice::<serde_json::Value>(&out.stdout) {
        Ok(value) if value.is_object() => value,
        Ok(_) => {
            return Err(AppError::Gh(format!(
                "{GH_UNCONFIRMED_LEAD}\ncould not parse the pull request: the answer was not a JSON object"
            )))
        }
        Err(e) => {
            return Err(AppError::Gh(format!(
                "{GH_UNCONFIRMED_LEAD}\ncould not parse the pull request: {e}"
            )))
        }
    };
    if pull_value_reports_merged(&value) {
        return Err(AppError::Gh(GH_MERGED_REFUSAL.into()));
    }
    if value.get("state").and_then(serde_json::Value::as_str) == Some("closed") {
        return Err(AppError::Gh(GH_CLOSED_REFUSAL.into()));
    }
    Ok(pull_stack_ref_value(&value).is_some())
}

/// A failed state read refuses the merge. A transport cause leads with "Couldn't reach",
/// which the frontend's network rewrite keeps; a missing gh passes through as itself.
fn gh_merge_precheck_failed(e: AppError) -> AppError {
    let (lead, detail) = match e {
        AppError::GhNotFound => return e,
        AppError::Timeout(s) => (
            GH_UNREACHABLE_LEAD,
            format!("GitHub CLI timed out after {s}s."),
        ),
        AppError::Gh(text) => {
            // gh's transport errors quote the request URL, whose `/pulls/401` must not
            // read as an HTTP status.
            let words = crate::forge::session::mask_host_tokens(&text);
            let transport = !crate::forge::session::gh_error_is_rate_limit(Some(&words))
                && crate::forge::session::gh_error_is_network(Some(&words));
            let lead = if transport {
                GH_UNREACHABLE_LEAD
            } else {
                GH_UNCONFIRMED_LEAD
            };
            (lead, text)
        }
        other => (GH_UNCONFIRMED_LEAD, crate::forge::error_detail(other)),
    };
    AppError::Gh(format!("{lead}\n{detail}"))
}

/// The stack-membership read: `Ok(stacked)` when GitHub answered, `Err` when the
/// read was inconclusive (the run failed, gh exited non-zero, or the body was unreadable).
async fn gh_pr_stack_probe(repo_path: &str, slug: &str, number: u64) -> AppResult<bool> {
    let endpoint = format!("repos/{slug}/pulls/{number}");
    let read = run_gh_raw(Some(repo_path), &["api", &endpoint], GH_TIMEOUT).await;
    stack_probe_outcome(read)
}

/// Only a JSON object answers: no `stack` or a null one is "not stacked", a complete one
/// (the detail view's reading) is "stacked", and any other `stack` is inconclusive. A
/// failed run keeps its error and a non-zero exit carries gh's stderr.
fn stack_probe_outcome(read: AppResult<GhOutput>) -> AppResult<bool> {
    let out = read?;
    if out.code != 0 {
        let raw = out.stderr.trim();
        return Err(AppError::Gh(if raw.is_empty() {
            format!("gh exited with code {}", out.code)
        } else {
            raw.to_string()
        }));
    }
    let body = out.stdout_lossy();
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| {
        gh_unreadable(
            "the pull request stack",
            format!("could not parse the pull request: {e}"),
        )
    })?;
    if !value.is_object() {
        return Err(gh_unreadable(
            "the pull request stack",
            "could not parse the pull request: the answer was not a JSON object".into(),
        ));
    }
    if value.get("stack").is_none_or(serde_json::Value::is_null) {
        return Ok(false);
    }
    if pull_stack_ref(&body).is_none() {
        return Err(gh_unreadable(
            "the pull request stack",
            "the stack reference was incomplete".into(),
        ));
    }
    Ok(true)
}

/// A merge-async response — the `PUT` acknowledgement and every poll share it.
/// The state is the TOP-LEVEL `status`, with the tracking uuid and any message
/// nested under `details`; GitHub's published docs describe a different shape, so
/// this mirrors the live API. Every field optional: a shape drift reads as
/// "still pending" rather than a false verdict.
#[derive(Deserialize, Default)]
struct MergeAsyncStatus {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    details: Option<MergeAsyncDetails>,
}

#[derive(Deserialize, Default)]
struct MergeAsyncDetails {
    #[serde(default)]
    uuid: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

/// How a merge-async `status` ends the wait. `Enqueued` is NOT `Merged`: a merge
/// queue owns the merge from then on and the PR hasn't landed, which is why the
/// two are separate outcomes rather than one "done". Anything unrecognized keeps
/// polling, so a new server state never reads as a failure.
#[derive(PartialEq, Debug)]
enum MergeAsyncOutcome {
    Merged,
    Enqueued,
    Failed,
    Pending,
}

fn classify_merge_async(status: Option<&str>) -> MergeAsyncOutcome {
    match status.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("merged") => MergeAsyncOutcome::Merged,
        Some("enqueued") => MergeAsyncOutcome::Enqueued,
        Some("failed") => MergeAsyncOutcome::Failed,
        _ => MergeAsyncOutcome::Pending,
    }
}

/// Where a stacked merge ended up. `Queued` means accepted but NOT landed — the
/// caller must skip head-branch cleanup and disclose the wait.
#[derive(PartialEq, Debug)]
enum StackedMergeResult {
    Merged,
    Queued,
}

/// Polls every 2s; gives up after 90s with a "may still have landed" message
/// rather than claiming a failure (GitHub retains the result for 24h).
const MERGE_ASYNC_POLL: std::time::Duration = std::time::Duration::from_secs(2);
const MERGE_ASYNC_DEADLINE: std::time::Duration = std::time::Duration::from_secs(90);

/// Merges a stacked PR through GitHub's asynchronous merge API and waits for the
/// verdict. `strategy` is the already-validated "merge"/"squash"/"rebase". The
/// body is one string field, so `-f merge_method=…` suffices — no JSON on argv,
/// which Windows `.cmd` shims reject.
///
/// An `enqueued` status ends the wait immediately with [`StackedMergeResult::Queued`]:
/// a merge queue can take arbitrarily long, so polling on would false-fail at the
/// deadline for a merge that is progressing fine.
async fn gh_pr_merge_async(
    repo_path: &str,
    target: &GhTarget,
    number: u64,
    strategy: &str,
) -> AppResult<StackedMergeResult> {
    let slug = target.slug.as_str();
    let host = target.host.as_deref();
    let endpoint = format!("repos/{slug}/pulls/{number}/merge-async");
    let method_arg = format!("merge_method={strategy}");
    let result = run_gh_on_host(
        Some(repo_path),
        host,
        &["api", "--method", "PUT", &endpoint, "-f", &method_arg],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(slug, &result);
    invalidate_stack_memo_after(slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    let out = result?;
    // The PUT already succeeded, so the merge may be running — an unreadable
    // acknowledgement is uncertainty, not a failed merge, and must read that way.
    let mut current: MergeAsyncStatus =
        serde_json::from_str(&out.stdout_lossy()).map_err(|_| {
            AppError::Gh(format!(
                "GitHub accepted the merge of #{number} but its response couldn't be read — refresh the pull request to check whether it completed."
            ))
        })?;
    let uuid = current
        .details
        .as_ref()
        .and_then(|d| d.uuid.clone())
        .unwrap_or_default();
    let poll_endpoint = format!("{endpoint}/{uuid}");
    let deadline = std::time::Instant::now() + MERGE_ASYNC_DEADLINE;

    loop {
        match classify_merge_async(current.status.as_deref()) {
            MergeAsyncOutcome::Merged => return Ok(StackedMergeResult::Merged),
            MergeAsyncOutcome::Enqueued => return Ok(StackedMergeResult::Queued),
            MergeAsyncOutcome::Failed => {
                let message = current
                    .details
                    .and_then(|d| d.message)
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| format!("GitHub could not merge #{number}."));
                return Err(AppError::Gh(message));
            }
            MergeAsyncOutcome::Pending => {}
        }
        // No uuid = nothing to poll. That's a shape failure, not a slow merge, and
        // the two must not share a message.
        if uuid.is_empty() {
            return Err(AppError::Gh(format!(
                "GitHub accepted the merge of #{number} but didn't return a tracking id — refresh the pull request to check whether it completed."
            )));
        }
        if std::time::Instant::now() >= deadline {
            return Err(AppError::Gh(format!(
                "Merging #{number} is taking longer than expected. It may still complete on GitHub — refresh the pull request to check."
            )));
        }
        tokio::time::sleep(MERGE_ASYNC_POLL).await;
        // A transient poll failure must never read as a failed merge — stay pending
        // and let the deadline (whose message is honest about the uncertainty) end it.
        current = run_gh_on_host(
            Some(repo_path),
            host,
            &["api", &poll_endpoint],
            GH_NETWORK_TIMEOUT,
        )
        .await
        .ok()
        .and_then(|o| serde_json::from_str::<MergeAsyncStatus>(&o.stdout_lossy()).ok())
        .unwrap_or_default();
    }
}

/// The commit a GitHub merge with `strategy` writes and GitHub's default message for
/// it, from the viewer-merge fields, with the head they were read under. A rebase
/// writes no commit of its own and a stack member's merge can land several pull
/// requests, so neither takes a message. An inconclusive stack probe fails this read,
/// while the merge's own precheck (`gh_merge_precheck`) reads it as "not stacked": an
/// editor offered on that guess could be refused at the merge.
pub(crate) async fn gh_pr_merge_message_defaults(
    repo_path: &str,
    number: u64,
    strategy: &str,
    lens: Option<&str>,
) -> AppResult<crate::forge::MergeMessageDefaults> {
    use crate::forge::{MergeCommitKind, MergeMessageCommit, MergeMessageDefaults};
    let (kind, merge_type) = match strategy {
        "squash" => (MergeCommitKind::Squash, "SQUASH"),
        "merge" => (MergeCommitKind::Merge, "MERGE"),
        "rebase" => {
            return Ok(MergeMessageDefaults {
                commits: Vec::new(),
                reason: Some(crate::forge::NoMergeMessageReason::Rebase),
                head_sha: None,
            });
        }
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown merge strategy: {strategy}"
            )));
        }
    };
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    if gh_pr_stack_probe(repo_path, &slug, number).await? {
        return Ok(MergeMessageDefaults {
            commits: Vec::new(),
            reason: Some(crate::forge::NoMergeMessageReason::Stacked),
            head_sha: None,
        });
    }
    let (owner, name) = slug.split_once('/').unwrap_or((slug.as_str(), ""));
    let query = format!("query={}", merge_defaults_query(merge_type));
    let owner_arg = format!("owner={owner}");
    let name_arg = format!("name={name}");
    let number_arg = format!("number={number}");
    // `-F` sends the number typed (`Int!`); `-f` would send a string GitHub refuses.
    let out = run_gh_raw(
        Some(repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &query,
            "-f",
            &owner_arg,
            "-f",
            &name_arg,
            "-F",
            &number_arg,
        ],
        GH_TIMEOUT,
    )
    .await?;
    let stdout = out.stdout_lossy();
    let message = merge_message_default_outcome(out.code, &stdout, &out.stderr)?;
    Ok(MergeMessageDefaults {
        commits: vec![MergeMessageCommit {
            kind,
            message,
            exact: true,
        }],
        reason: None,
        head_sha: merge_defaults_head_from(&stdout),
    })
}

/// The defaults query for one merge type. The head and both viewer-merge fields share
/// one response, so the head is the one GitHub computed the default under.
fn merge_defaults_query(merge_type: &str) -> String {
    format!(
        "query($owner:String!,$name:String!,$number:Int!){{ repository(owner:$owner,name:$name){{ pullRequest(number:$number){{ headRefOid viewerMergeHeadlineText(mergeType:{merge_type}) viewerMergeBodyText(mergeType:{merge_type}) }} }} }}"
    )
}

/// The defaults response's `headRefOid` when it is a full commit id, else `None`.
fn merge_defaults_head_from(stdout: &str) -> Option<String> {
    let value = serde_json::from_str::<serde_json::Value>(stdout).ok()?;
    value
        .pointer("/data/repository/pullRequest/headRefOid")
        .and_then(serde_json::Value::as_str)
        .filter(|s| is_github_head_oid(s))
        .map(str::to_string)
}

/// Decides the default-message read: a server too old to have the viewer-merge fields
/// answers "unknown" (`Ok(None)`), and every other failure stays an error.
fn merge_message_default_outcome(
    code: i32,
    stdout: &str,
    stderr: &str,
) -> AppResult<Option<crate::forge::MergeMessage>> {
    if code != 0 {
        if matches!(classify_gh_failure(stderr), GhFailure::Answered)
            && stderr.contains("viewerMerge")
            && stderr.contains("doesn't exist")
        {
            return Ok(None);
        }
        let raw = stderr.trim();
        return Err(AppError::Gh(if raw.is_empty() {
            format!("gh exited with code {code}")
        } else {
            raw.to_string()
        }));
    }
    let value: serde_json::Value = serde_json::from_str(stdout)
        .map_err(|e| gh_unreadable("the default commit message", e.to_string()))?;
    let pr = value
        .pointer("/data/repository/pullRequest")
        .filter(|v| !v.is_null())
        .ok_or_else(|| {
            AppError::Gh("GitHub returned no pull request for the default commit message.".into())
        })?;
    let headline = pr
        .get("viewerMergeHeadlineText")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if headline.is_empty() {
        return Ok(None);
    }
    // Only a string body is known: a missing or mistyped one would read as an exact
    // blank body, which a title-only edit would then send in place of GitHub's.
    let Some(body) = pr
        .get("viewerMergeBodyText")
        .and_then(serde_json::Value::as_str)
    else {
        return Ok(None);
    };
    Ok(Some(crate::forge::MergeMessage {
        title: headline.to_string(),
        body: crate::forge::normalize_merge_body(body),
    }))
}

/// The slice of `gh pr view` needed to delete only the remote head branch after
/// a merge: the ref name plus the repository that branch lives in — the fork for
/// a cross-repository PR, the base repo otherwise. `headRepository` /
/// `headRepositoryOwner` name that repo either way, so we target it explicitly
/// rather than gh's `{owner}/{repo}` placeholders (which resolve to the *base*
/// repo and would risk deleting a same-named branch there for a fork PR).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMergeHead {
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    is_cross_repository: bool,
    head_repository_owner: Option<RawLogin>,
    head_repository: Option<RawRepoName>,
}

#[derive(Deserialize)]
struct RawRepoName {
    #[serde(default)]
    name: String,
}

/// Braces are refused because gh expands `{...}` in an endpoint; `%` then `#`
/// are escaped because gh parses the endpoint as a URL. `/` stays raw because
/// the endpoint reads the rest of the path as the ref. Twin of
/// `escape_branch_path` / `refuse_braced` in rulesets.rs.
fn escape_head_branch_path(branch: &str) -> Option<String> {
    if branch.contains('{') || branch.contains('}') {
        return None;
    }
    // `%` first: escaping it second would rewrite the `%` of the `%23` just written.
    Some(branch.replace('%', "%25").replace('#', "%23"))
}

/// Deletes only the *remote* head branch of a just-merged PR (see `gh_pr_merge`).
/// Best-effort and disclosing: every failure here becomes a "Merged #N, but …"
/// message folded into a successful outcome's `cleanup_warning`. An
/// already-gone branch (repo auto-deletes head branches) counts as success.
///
/// Host and slug are the target the merge resolved once, carried by its witness and never
/// re-resolved: a lens or origin change during the wait would otherwise read another
/// repository's PR. The DELETE below targets that PR's OWN head repository (see its note).
async fn gh_delete_remote_head_branch(repo_path: &str, merged: &MergedPull) -> AppResult<()> {
    let number = merged.number();
    let host = merged.target().host.as_deref();
    let out = run_gh_on_host(
        Some(repo_path),
        host,
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            &merged.target().slug,
            "--json",
            "headRefName,isCrossRepository,headRepositoryOwner,headRepository",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| {
        AppError::Gh(format!(
            "Merged #{number}, but couldn't clean up the remote head branch.\n{e}"
        ))
    })?;
    let head: RawMergeHead = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        AppError::Gh(format!(
            "Merged #{number}, but couldn't clean up the remote head branch.\n{e}"
        ))
    })?;

    let branch = head.head_ref_name.trim().to_string();
    if branch.is_empty() {
        return Ok(());
    }
    // The fork may have been deleted, or gh couldn't resolve the head repo —
    // either way there is no remote branch of ours left to remove.
    let (Some(owner), Some(repo)) = (
        head.head_repository_owner
            .map(|o| o.login)
            .filter(|s| !s.is_empty()),
        head.head_repository
            .map(|r| r.name)
            .filter(|s| !s.is_empty()),
    ) else {
        return Ok(());
    };

    // Prune the LOCAL remote-tracking ref too: the API delete never touches local
    // git, so `refs/remotes/origin/<branch>` lingers `[gone]` until a pruning fetch
    // and the sync bar keeps offering stale Push/Pull. Skipped for a cross-repo PR
    // (a fork head has no origin tracking ref of ours).
    // `run_git_raw` (no AppState): a single idempotent ref delete, same model as
    // `git_delete_remote_branch_core`.
    let prune_local_tracking = || async {
        if !head.is_cross_repository {
            let _ = run_git_raw(
                Some(repo_path),
                &["update-ref", "-d", &format!("refs/remotes/origin/{branch}")],
                DEFAULT_TIMEOUT,
            )
            .await;
        }
    };

    let Some(branch_path) = escape_head_branch_path(&branch) else {
        return Err(AppError::Gh(format!(
            "Merged #{number}, but the remote branch \"{branch}\" contains a brace. GitDesktop didn't delete it; remove it on GitHub if it's still there."
        )));
    };

    // INVARIANT — do NOT origin-pin this DELETE. `owner`/`repo` come from the PR's
    // OWN `headRepository[Owner]` (the fork side of a cross-repo PR), which is
    // exactly where the branch to delete lives. Substituting the origin slug here
    // would delete refs on the wrong repo for a cross-repository PR.
    let endpoint = format!("repos/{owner}/{repo}/git/refs/heads/{branch_path}");
    // Only a timeout is rewritten (to may-have-landed), so the text check below still
    // reads gh's own error.
    let deleted = run_gh_on_host(
        Some(repo_path),
        host,
        &["api", "--method", "DELETE", &endpoint],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed));
    match deleted {
        Ok(_) => {
            prune_local_tracking().await;
            Ok(())
        }
        Err(err) => {
            let lower = err.to_string().to_ascii_lowercase();
            // Only the explicit missing-ref case (GitHub's 422 "Reference does not
            // exist") is the desired end state — the branch is already gone (the repo
            // auto-deletes head branches, or a prior attempt removed it). A permission
            // failure can return 404 "Not found", so don't swallow that — let it surface.
            if lower.contains("reference does not exist") {
                prune_local_tracking().await;
                return Ok(());
            }
            Err(AppError::Gh(head_delete_warning(
                number,
                &branch,
                head.is_cross_repository,
                &err,
            )))
        }
    }
}

/// The cleanup warning for a head-branch DELETE that failed. A timed-out DELETE may have
/// landed, so it gets its own may-or-may-not sentence and never "could not be deleted".
fn head_delete_warning(number: u64, branch: &str, cross_repo: bool, err: &AppError) -> String {
    if let AppError::WriteTimedOut(_) = err {
        let cause = crate::forge::timed_out_cause(err)
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        return format!(
            "Merged #{number}, but GitHub didn't answer in time when deleting the remote branch \"{branch}\", so it may or may not have been deleted. Check the branch on GitHub.{cause}"
        );
    }
    let fork_note = if cross_repo {
        " (the branch is on a fork, where you may not have permission to delete it)"
    } else {
        ""
    };
    format!("Merged #{number}, but the remote branch \"{branch}\" could not be deleted: {err}{fork_note}")
}

pub async fn gh_pr_close(repo_path: String, number: u64, lens: Option<String>) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let result = run_gh(
        Some(&repo_path),
        &["pr", "close", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    invalidate_stack_memo_after(&slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    result?;
    Ok(())
}

/// Updates a PR's head branch with its base (`gh pr update-branch`) — merge by
/// default, `rebase` to rebase instead. Queued, not synchronous: the underlying PUT
/// answers 202 Accepted and GitHub runs the update afterwards, so `Ok` means the job
/// was accepted; a caller that needs the moved head has to poll for it.
#[tauri::command]
pub async fn gh_pr_update_branch(
    repo_path: String,
    number: u64,
    rebase: bool,
    lens: Option<String>,
) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let mut args = vec!["pr", "update-branch", n.as_str(), "--repo", slug.as_str()];
    if rebase {
        args.push("--rebase");
    }
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// How far a PR's head branch has drifted from its base.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrBaseDivergence {
    /// Commits on the head that the base lacks.
    pub ahead_by: u64,
    /// Commits on the base the head is missing — the update-branch driver.
    pub behind_by: u64,
}

/// The head/base refs a divergence compare addresses.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDivergenceRefs {
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    is_cross_repository: bool,
    head_repository_owner: Option<RawLogin>,
}

/// The compare endpoint for a PR's base…head. Every basehead segment goes
/// through the shared grammar first: all three arrive from `gh pr view`
/// and a fork's head ref and owner are attacker-chosen, while `gh api` expands
/// `{…}` placeholders and a URL parser truncates at `#`/`?` — either would answer
/// 200 for the WRONG refs. The owner rides the same validator because it occupies
/// the same path segment; one chokepoint keeps the class closed.
fn build_divergence_compare_path(slug: &str, refs: &RawDivergenceRefs) -> AppResult<String> {
    validate_compare_branch(&refs.base_ref_name)?;
    validate_compare_branch(&refs.head_ref_name)?;
    // A fork PR's head lives in another repo, so the compare must address it as
    // `owner:branch` — a bare branch name would resolve against the BASE repo and
    // silently count divergence against a same-named branch there. An absent or
    // empty owner on a cross-repo PR therefore refuses (the probe degrades to
    // "unknown") instead of falling back to the bare-head shape.
    let head = if refs.is_cross_repository {
        let owner = refs
            .head_repository_owner
            .as_ref()
            .map(|o| o.login.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::InvalidArgument("cross-repository PR carries no head owner".into())
            })?;
        validate_compare_branch(owner)?;
        // `%3A`, never a literal colon: `gh api` rewrites `:owner`/`:repo`/`:branch`
        // at a word boundary anywhere in the path, so a head like `repo-fix` would
        // be sent as the current repo's name.
        format!("{owner}%3A{}", refs.head_ref_name)
    } else {
        refs.head_ref_name.clone()
    };
    // Branch names ride the basehead unencoded: GitHub's capture is greedy and a
    // git ref name can never contain `..`, so the `...` separator stays
    // unambiguous even for slashed names (probed live 2026-08-11).
    Ok(format!(
        "repos/{slug}/compare/{}...{head}",
        refs.base_ref_name
    ))
}

/// `ahead_by`/`behind_by` from the REST compare payload (snake_case on the wire,
/// unlike the GraphQL surfaces gh's `--json` projections expose).
#[derive(Deserialize)]
struct RawCompare {
    #[serde(default)]
    ahead_by: u64,
    #[serde(default)]
    behind_by: u64,
}

/// How far a PR's head is ahead of / behind its base, for the update-branch
/// affordance. Two calls: `gh pr view` for the refs, then a REST compare.
#[tauri::command]
pub async fn gh_pr_base_divergence(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<PrBaseDivergence> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "pr",
            "view",
            &n,
            "--repo",
            &slug,
            "--json",
            "baseRefName,headRefName,isCrossRepository,headRepositoryOwner",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let refs: RawDivergenceRefs = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request",
            format!("could not parse gh pr view: {e}"),
        )
    })?;
    if refs.base_ref_name.is_empty() || refs.head_ref_name.is_empty() {
        return Err(AppError::Gh(format!(
            "GitHub reported no base/head refs for #{number}"
        )));
    }
    // Validated before the compare dispatch: the refs are API-sourced, so this is
    // the first point they can be checked.
    let endpoint = build_divergence_compare_path(&slug, &refs)?;
    let out = run_gh(Some(&repo_path), &["api", &endpoint], GH_NETWORK_TIMEOUT).await?;
    let compare: RawCompare = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the branch comparison",
            format!("could not parse compare: {e}"),
        )
    })?;
    Ok(PrBaseDivergence {
        ahead_by: compare.ahead_by,
        behind_by: compare.behind_by,
    })
}

/// An open cross-repository (fork) PR whose head commit the local branch already
/// contains — the maintainer is holding that PR's work locally and can push it
/// back to the contributor's fork.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkPrMatch {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// The branch name ON THE FORK — the push destination, which may differ from
    /// the local branch's name.
    pub head_ref_name: String,
    pub head_repo_owner: String,
    pub head_repo_name: String,
    /// The host of origin's URL as [`crate::forge::remote_host`] spells it, the forge the
    /// head repository lives on; empty when origin names none, which exempts no destination.
    pub head_repo_host: String,
    /// "Allow edits by maintainers"; unknown degrades to `false`, so the caller
    /// disables the push-to-fork route rather than promising a push that would 403.
    pub maintainer_can_modify: bool,
    /// Local commits on top of the PR head (0 = nothing new to push).
    pub ahead_count: u64,
}

const FORK_PR_LIST_FIELDS: &str = "number,title,url,headRefName,headRefOid,isCrossRepository,headRepositoryOwner,headRepository,maintainerCanModify";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawForkPr {
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default, deserialize_with = "null_to_default")]
    is_cross_repository: bool,
    head_repository_owner: Option<RawLogin>,
    head_repository: Option<RawRepoName>,
    #[serde(default)]
    maintainer_can_modify: Option<bool>,
}

/// Per-candidate presence from `git cat-file --batch-check` stdout, or `None` when
/// the stream doesn't line up with `expected` — an unparseable answer the caller
/// turns into an all-miss.
///
/// git emits one line per input line, in order. Presence is proved POSITIVELY, by
/// the `<oid> commit <size>` shape a resolved `^{commit}` probe produces, so every
/// other form falls closed: `<input> missing` for an absent object, `<input>
/// ambiguous` for a short rev with several candidates (with the `^{commit}` suffix
/// that case reports as missing instead), and anything unrecognized. Type errors go
/// to stderr and never reach this parse.
fn batch_check_present(stdout: &str, expected: usize) -> Option<Vec<bool>> {
    let lines: Vec<&str> = stdout.lines().collect();
    if lines.len() != expected {
        return None;
    }
    Some(
        lines
            .into_iter()
            .map(|line| {
                let mut parts = line.split_whitespace();
                let (Some(oid), Some("commit"), Some(size), None) =
                    (parts.next(), parts.next(), parts.next(), parts.next())
                else {
                    return false;
                };
                is_object_id(oid) && size.parse::<u64>().is_ok()
            })
            .collect(),
    )
}

/// Whether a value is a bare git object id — the gate before interpolating a
/// gh-supplied sha into git argv, where a `-`-leading value would read as a flag.
fn is_object_id(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// The tips of origin's remote-tracking refs, read before the forge call: the publish
/// this check guards updates them meanwhile, and a tip it moved must not veto the match.
/// `None` when the read failed or answered a line that is not an object id.
async fn origin_tracking_tips(repo_path: &str) -> Option<Vec<String>> {
    let out = run_git_raw(
        Some(repo_path),
        &[
            "for-each-ref",
            "--format=%(objectname)",
            "refs/remotes/origin/",
        ],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()
    .filter(|o| o.code == 0)?;
    out.stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| is_object_id(line).then(|| line.to_string()))
        .collect()
}

/// Whether `oid` sits OUTSIDE origin's graph as `tips` snapshot it — the evidence that a
/// fork PR's head is distinctive contributor work rather than a commit origin already has.
/// `rev-list -1 <oid> --stdin` with one `^<tip>` line per tip prints the oid when no tip
/// reaches it, and nothing when one does; no tips at all reach nothing.
///
/// Positive proof only: a spawn failure or non-zero exit answers `false`, leaving
/// the candidate suppressed — a false positive would offer a push to someone
/// else's fork, while a dropped match is a pre-accepted miss.
async fn oid_outside_origin_graph(repo_path: &str, oid: &str, tips: &[String]) -> bool {
    let excluded: String = tips.iter().map(|tip| format!("^{tip}\n")).collect();
    run_git_raw_input(
        Some(repo_path),
        &["rev-list", "-1", oid, "--stdin"],
        Some(&excluded),
        DEFAULT_TIMEOUT,
    )
    .await
    .is_ok_and(|o| o.code == 0 && !o.stdout_lossy().trim().is_empty())
}

/// The fork PR's head host from origin's URL ([`ForkPrMatch::head_repo_host`]). Pure.
fn fork_head_host(origin_url: Option<&str>) -> String {
    origin_url
        .and_then(crate::forge::remote_host)
        .unwrap_or_default()
}

/// The one match a set of surviving candidates anchors, or `None` when they
/// disagree. Never "the first one": `gh pr list` is newest-first, which is exactly
/// the slot an attacker controls, and candidates collide on a shared ANCESTOR
/// rather than a shared head — so a newer PR built on someone else's public commit
/// would shadow the real one.
///
/// Smallest `ahead_count` wins: the most-derived head is the most specific claim on
/// this branch, and for a stacked pair it names the deeper PR. A tie across
/// DIFFERENT head repos is genuinely ambiguous about where a push would land, and
/// an advisory guard must favor silence over aiming an outward push at the wrong
/// fork; a tie inside ONE fork (duplicate PRs) is unambiguous about the
/// destination, so the lowest number wins. Repo identity compares exactly — gh
/// reports canonical casing for every candidate in one response, and a difference
/// therefore means different repos.
fn select_fork_pr_match(matches: Vec<ForkPrMatch>) -> Option<ForkPrMatch> {
    let best = matches.iter().map(|m| m.ahead_count).min()?;
    let mut tied: Vec<ForkPrMatch> = matches
        .into_iter()
        .filter(|m| m.ahead_count == best)
        .collect();
    let (owner, name) = (
        tied[0].head_repo_owner.clone(),
        tied[0].head_repo_name.clone(),
    );
    if tied
        .iter()
        .any(|m| m.head_repo_owner != owner || m.head_repo_name != name)
    {
        return None;
    }
    tied.sort_by_key(|m| m.number);
    tied.into_iter().next()
}

/// A candidate's `(owner, name)` head identity, or `None` when GitHub reported an
/// incomplete one — a DELETED head fork nulls both, and a match built from those
/// renders "from /" and fails owner validation on the push path.
fn fork_head_identity(pr: &RawForkPr) -> Option<(String, String)> {
    let owner = pr.head_repository_owner.as_ref()?.login.clone();
    let name = pr.head_repository.as_ref()?.name.clone();
    (!owner.is_empty() && !name.is_empty() && !pr.head_ref_name.is_empty()).then_some((owner, name))
}

/// The open fork PR whose head `branch` already contains, or `None`.
///
/// Advisory by contract: every gh/network failure returns `Ok(None)` rather than
/// an error, because the only caller is a pre-push check that must never block a
/// publish on a forge outage.
pub(crate) async fn detect_fork_pr_for_branch(
    repo_path: &str,
    branch: &str,
) -> AppResult<Option<ForkPrMatch>> {
    crate::git::branches::validate_ref_name(branch)?;
    let head_ref = format!("refs/heads/{branch}");
    let out = run_git_raw(Some(repo_path), &["rev-parse", &head_ref], DEFAULT_TIMEOUT).await?;
    if out.code != 0 {
        return Ok(None); // no such local branch
    }
    let local_oid = out.stdout_lossy().trim().to_string();
    if !is_object_id(&local_oid) {
        return Ok(None);
    }
    let Some(origin_tips) = origin_tracking_tips(repo_path).await else {
        return Ok(None);
    };

    let Ok(slug) = crate::github::gh_origin_slug(repo_path).await else {
        return Ok(None);
    };
    let Ok(out) = run_gh(
        Some(repo_path),
        &[
            "pr",
            "list",
            "--repo",
            &slug,
            "--state",
            "open",
            "--limit",
            "50",
            "--json",
            FORK_PR_LIST_FIELDS,
        ],
        // The short timeout: this advisory read sits on the publish path behind the
        // Publish spinner, and a timeout folds to Ok(None) — publish proceeds.
        GH_TIMEOUT,
    )
    .await
    else {
        return Ok(None);
    };
    let Ok(prs) = serde_json::from_str::<Vec<RawForkPr>>(&out.stdout_lossy()) else {
        return Ok(None);
    };

    // Only candidates a complete match can be built from: cross-repo, a usable oid,
    // and a head identity GitHub still reports.
    let candidates: Vec<(RawForkPr, String, String)> = prs
        .into_iter()
        .filter(|p| p.is_cross_repository && is_object_id(&p.head_ref_oid))
        .filter_map(|p| {
            let (owner, name) = fork_head_identity(&p)?;
            Some((p, owner, name))
        })
        .collect();
    if candidates.is_empty() {
        return Ok(None);
    }

    // One batched probe, not a spawn per candidate: this runs in front of every
    // publish of an untracked branch. The fork head may never have been fetched into
    // this clone, and an unfetched candidate is a KNOWN, accepted miss, not a match.
    let probe: String = candidates
        .iter()
        .map(|(p, _, _)| format!("{}^{{commit}}\n", p.head_ref_oid))
        .collect();
    let Ok(out) = run_git_raw_input(
        Some(repo_path),
        &["cat-file", "--batch-check"],
        Some(&probe),
        DEFAULT_TIMEOUT,
    )
    .await
    else {
        return Ok(None);
    };
    let Some(present) = batch_check_present(&out.stdout_lossy(), candidates.len()) else {
        return Ok(None);
    };
    let origin_url = crate::git::remote::git_remote_url(repo_path.to_string(), "origin".into())
        .await
        .ok();
    let head_repo_host = fork_head_host(origin_url.as_deref());

    let mut survivors: Vec<ForkPrMatch> = Vec::new();
    for ((pr, head_repo_owner, head_repo_name), is_present) in candidates.into_iter().zip(present) {
        if !is_present {
            continue;
        }
        // `--is-ancestor` exits 0 for an ancestor AND for equal shas — a local branch
        // sitting exactly on the PR head still matches (with `ahead_count` 0). Runs
        // before the reachability veto: it is local and cheap, and rejects nearly
        // every candidate, so almost none reach the extra spawn below.
        let is_ancestor = run_git_raw(
            Some(repo_path),
            &["merge-base", "--is-ancestor", &pr.head_ref_oid, &local_oid],
            DEFAULT_TIMEOUT,
        )
        .await
        .is_ok_and(|o| o.code == 0);
        if !is_ancestor {
            continue;
        }
        // A match must rest on evidence the branch derives from the CONTRIBUTOR's own
        // work: every candidate field is attacker-supplied, and forks share an object
        // network, so a PR head pointing at a commit origin already has is an ancestor
        // of half the maintainer's branches and would claim unrelated publishes.
        // Silently inert on a clone whose origin fetch refspec maps PR refs into
        // `refs/remotes/origin/*` (`+refs/pull/*/head:refs/remotes/origin/pr/*` and
        // kin) — accepted, since that fail-open lands on pre-feature behavior and a
        // code fix would have to guess at namespace conventions.
        if !oid_outside_origin_graph(repo_path, &pr.head_ref_oid, &origin_tips).await {
            continue;
        }
        let ahead_count = run_git_raw(
            Some(repo_path),
            &[
                "rev-list",
                "--count",
                &format!("{}..{local_oid}", pr.head_ref_oid),
            ],
            DEFAULT_TIMEOUT,
        )
        .await
        .ok()
        .filter(|o| o.code == 0)
        .and_then(|o| o.stdout_lossy().trim().parse::<u64>().ok())
        .unwrap_or(0);
        survivors.push(ForkPrMatch {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            head_ref_name: pr.head_ref_name,
            head_repo_owner,
            head_repo_name,
            head_repo_host: head_repo_host.clone(),
            maintainer_can_modify: pr.maintainer_can_modify.unwrap_or(false),
            ahead_count,
        });
    }
    Ok(select_fork_pr_match(survivors))
}

/// Reopens a closed (not merged) pull request.
pub async fn gh_pr_reopen(repo_path: String, number: u64, lens: Option<String>) -> AppResult<()> {
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let result = run_gh(
        Some(&repo_path),
        &["pr", "reopen", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_repo_meta_after(&slug, &result);
    invalidate_stack_memo_after(&slug, &result);
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
    });
    result?;
    Ok(())
}

/// Edits a conversation comment by its GraphQL node id. `updateIssueComment`
/// operates on `IssueComment` nodes, which back BOTH PR and issue conversation
/// comments — so one fn serves both forge arms. GitHub allows only the author to
/// edit, so it's offered solely on the viewer's own comments.
pub async fn edit_comment(repo_path: &str, comment_id: &str, body: &str) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    run_gh_input(
        Some(repo_path),
        &GRAPHQL_INPUT_ARGS,
        &id_body_input(EDIT_COMMENT_MUTATION, comment_id, body),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Saved("comment"))
    })?;
    Ok(())
}

const EDIT_COMMENT_MUTATION: &str = "mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){issueComment{id}}}";

const EDIT_REVIEW_COMMENT_MUTATION: &str = "mutation($id:ID!,$body:String!){updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body}){pullRequestReviewComment{id}}}";

/// A GraphQL `{id, body}` write's stdin body; the text rides as a JSON variable, off
/// gh's command line, byte-for-byte.
fn id_body_input(document: &str, id: &str, body: &str) -> String {
    graphql_input(document, serde_json::json!({ "id": id, "body": body }))
}

/// Permanently deletes a conversation comment by its GraphQL node id. Like
/// [`edit_comment`], the `deleteIssueComment` mutation serves both PR and issue
/// conversation comments. Plain fn (called by the forge dispatch).
pub async fn delete_comment(repo_path: &str, comment_id: &str) -> AppResult<()> {
    run_gh(
        Some(repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}",
            "-f",
            &format!("id={comment_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Edits a file:line-anchored REVIEW-thread comment by its GraphQL node id (from
/// `gh_pr_review_threads`). These are `PullRequestReviewComment` nodes — a
/// DISTINCT type from [`edit_comment`]'s `IssueComment`s, which reject a
/// review-comment id — hence `updatePullRequestReviewComment`.
pub async fn edit_review_comment(repo_path: &str, comment_id: &str, body: &str) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    run_gh_input(
        Some(repo_path),
        &GRAPHQL_INPUT_ARGS,
        &id_body_input(EDIT_REVIEW_COMMENT_MUTATION, comment_id, body),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Saved("comment"))
    })?;
    Ok(())
}

/// Permanently deletes a review-thread comment by its GraphQL node id. Like
/// [`edit_review_comment`], these are `PullRequestReviewComment` nodes, so this uses
/// `deletePullRequestReviewComment` (not the IssueComment delete). Plain fn.
pub async fn delete_review_comment(repo_path: &str, comment_id: &str) -> AppResult<()> {
    run_gh(
        Some(repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){deletePullRequestReviewComment(input:{id:$id}){clientMutationId}}",
            "-f",
            &format!("id={comment_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Hides (minimizes) a comment with a reason. `classifier` is a GitHub
/// `ReportedContentClassifiers` value: SPAM, ABUSE, OFF_TOPIC, OUTDATED,
/// DUPLICATE, or RESOLVED.
#[tauri::command]
pub async fn gh_pr_minimize_comment(
    repo_path: String,
    comment_id: String,
    classifier: String,
) -> AppResult<()> {
    const VALID: [&str; 6] = [
        "SPAM",
        "ABUSE",
        "OFF_TOPIC",
        "OUTDATED",
        "DUPLICATE",
        "RESOLVED",
    ];
    if !VALID.contains(&classifier.as_str()) {
        return Err(AppError::InvalidArgument(format!(
            "invalid classifier: {classifier}"
        )));
    }
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!,$c:ReportedContentClassifiers!){minimizeComment(input:{subjectId:$id,classifier:$c}){minimizedComment{isMinimized}}}",
            "-f",
            &format!("id={comment_id}"),
            "-f",
            &format!("c={classifier}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Unhides (unminimizes) a previously hidden comment.
#[tauri::command]
pub async fn gh_pr_unminimize_comment(repo_path: String, comment_id: String) -> AppResult<()> {
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){unminimizeComment(input:{subjectId:$id}){unminimizedComment{isMinimized}}}",
            "-f",
            &format!("id={comment_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Discards an unsubmitted (PENDING) review by its GraphQL node id — the same id
/// [`RawReview::id`] already carries — so no repo slug or lens is involved and this
/// works through any remote. GitHub only ever returns a PENDING review to its own
/// author, so the caller can only reach (and delete) its own.
#[tauri::command]
pub async fn gh_pr_discard_pending_review(repo_path: String, review_id: String) -> AppResult<()> {
    if review_id.trim().is_empty() {
        return Err(AppError::InvalidArgument("a review id is required".into()));
    }
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){deletePullRequestReview(input:{pullRequestReviewId:$id}){clientMutationId}}",
            "-f",
            &format!("id={review_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// The `gh pr view` fields a checkout reads. Tolerant: gh output is untrusted, and a
/// read asking for fewer fields leaves the rest `None`.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PrHeadView {
    head_ref_name: Option<String>,
    is_cross_repository: Option<bool>,
    head_ref_oid: Option<String>,
    head_repository_owner: Option<HeadOwner>,
}

#[derive(Deserialize, Default)]
struct HeadOwner {
    login: Option<String>,
}

/// A checkout's mandatory view: the PR's head, trimmed and non-empty, beside the rest.
struct PrHead {
    head: String,
    view: PrHeadView,
}

/// Parses a checkout's `gh pr view` body. An unreadable body or a blank head is
/// refused, so every guard after it knows the branch.
fn pr_head_from(body: &str, n: &str) -> AppResult<PrHead> {
    let unreadable = || {
        AppError::Gh(format!(
            "Couldn't read pull request #{n}'s branch from GitHub."
        ))
    };
    let view: PrHeadView = serde_json::from_str(body).map_err(|_| unreadable())?;
    let head = match view.head_ref_name.as_deref().map(str::trim) {
        Some(h) if !h.is_empty() => h.to_string(),
        _ => return Err(unreadable()),
    };
    Ok(PrHead { head, view })
}

/// Reads a checkout's view; gh's own failure (offline, rate limit, no such PR)
/// propagates, since the checkout would fail on it too.
async fn read_pr_head(repo_path: &str, n: &str, slug: &str, fields: &str) -> AppResult<PrHead> {
    let out = run_gh(
        Some(repo_path),
        &["pr", "view", n, "--repo", slug, "--json", fields],
        GH_TIMEOUT,
    )
    .await?;
    pr_head_from(&out.stdout_lossy(), n)
}

/// The plain checkout's session refusal. gh names that branch itself, and whether it
/// prefixes a fork's owner hangs on its live default-branch read, which this side
/// can't know, so either spelling being reserved refuses (an owner literally named
/// `gd` is over-refused, deliberately).
fn refuse_plain_checkout_session_names(pr: &PrHead) -> AppResult<()> {
    refuse_session_head(&pr.head)?;
    refuse_session_head(&pr_local_branch(pr))
}

/// The local branch the worktree checkout names itself (`--branch`), so gh never
/// picks one: `<owner>/<head>` for a fork with a known owner, else the bare head. The
/// bare head CAN name the user's own branch for a deleted fork (no owner), so the
/// worktree gate refuses a bare-head namesake for every cross-repository PR.
fn pr_local_branch(pr: &PrHead) -> String {
    crate::git::pr_checkout::pr_local_branch_name(&pr.head, pr_is_fork(pr), head_owner(&pr.view))
}

/// Whether gh says the PR is cross-repository. An absent field counts as same-repo,
/// matching the local name it composes.
fn pr_is_fork(pr: &PrHead) -> bool {
    pr.view.is_cross_repository == Some(true)
}

/// The head repository owner's login, trimmed and non-empty.
fn head_owner(view: &PrHeadView) -> Option<&str> {
    head_owner_login(view.head_repository_owner.as_ref())
}

/// The one trim-and-non-empty reading of gh's `headRepositoryOwner`, shared by the
/// checkout view and the detail view so the two can't drift.
fn head_owner_login(owner: Option<&HeadOwner>) -> Option<&str> {
    owner
        .and_then(|o| o.login.as_deref())
        .map(str::trim)
        .filter(|l| !l.is_empty())
}

/// A full lowercase object id (SHA-1 or SHA-256): the only shape a forge-supplied
/// or confirmed sha may take before it reaches a git rev position.
pub(crate) fn is_full_lowercase_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The PR head's oid, or `None` when gh's value isn't a full lowercase id.
fn head_oid(view: &PrHeadView) -> Option<&str> {
    view.head_ref_oid
        .as_deref()
        .filter(|o| is_full_lowercase_oid(o))
}

/// The branch the update guard may name. Only a PR from this same repo checks out
/// under its own `headRefName`; gh gives a fork's branch a prefixed local name whose
/// shape has changed between gh versions, so a cross-repository PR keeps repo scope.
/// `isCrossRepository` must say false explicitly: an absent field proves nothing.
fn update_guard_branch(view: Option<&PrHeadView>) -> Option<&str> {
    view.filter(|v| v.is_cross_repository == Some(false))
        .and_then(|v| v.head_ref_name.as_deref())
        .map(str::trim)
        .filter(|b| !b.is_empty())
}

/// Refuses while an update holds the PR's branch, or any branch when the branch is
/// unknown.
async fn refuse_if_pr_branch_updating(
    state: &AppState,
    repo_path: &str,
    view: Option<&PrHeadView>,
) -> AppResult<()> {
    match update_guard_branch(view) {
        Some(branch) => {
            crate::git::update_marker::refuse_if_branch_updating(state, repo_path, branch).await
        }
        None => crate::git::update_marker::refuse_if_any_updating(state, repo_path).await,
    }
}

/// A forge-named head in `gd/session/` would land a branch every surface hides. Its
/// own wording: the shared refusal's "choose another name" is not the user's to act on.
pub(crate) fn refuse_session_head(head: &str) -> AppResult<()> {
    if crate::git::branches::is_session_branch_name(head) {
        return Err(AppError::InvalidArgument(format!(
            "\"{head}\" is in gd/session/, which is reserved for agent sessions, so this pull request's branch can't be checked out."
        )));
    }
    Ok(())
}

/// `gh pr checkout` needs a GitHub origin. Only a DETECTED GitLab or Bitbucket origin
/// refuses; an unknown provider is left to gh.
fn refuse_non_github(provider: Option<crate::forge::model::Provider>) -> AppResult<()> {
    use crate::forge::model::Provider;
    let name = match provider {
        Some(Provider::GitLab) => "GitLab",
        Some(Provider::Bitbucket) => "Bitbucket",
        Some(Provider::GitHub) | None => return Ok(()),
    };
    Err(AppError::InvalidArgument(format!(
        "Checking out with the GitHub CLI isn't available for a {name} repository."
    )))
}

/// The first gh release whose `pr checkout` takes `--worktree`.
const GH_WORKTREE_FLOOR: (u64, u64, u64) = (2, 98, 0);

/// (major, minor, patch) from a gh version. Each present part reads its leading ASCII
/// digits; a missing minor or patch is 0; a part with no leading digit is unparsable.
fn gh_version_triple(v: &str) -> Option<(u64, u64, u64)> {
    let part = |p: &str| -> Option<u64> {
        let digits = &p[..p.bytes().take_while(u8::is_ascii_digit).count()];
        digits.parse().ok()
    };
    let mut parts = v.split('.');
    let major = part(parts.next()?)?;
    let minor = parts.next().map_or(Some(0), part)?;
    let patch = parts.next().map_or(Some(0), part)?;
    Some((major, minor, patch))
}

/// Numeric, never lexical; an unparsable version fails closed.
fn gh_version_at_least(v: &str, min: (u64, u64, u64)) -> bool {
    gh_version_triple(v).is_some_and(|got| got >= min)
}

/// Refuses a gh older than the worktree floor, or one whose version can't be read.
fn refuse_gh_below_worktree_floor(version: &str) -> AppResult<()> {
    let (major, minor, _) = GH_WORKTREE_FLOOR;
    let version = version.trim();
    if gh_version_triple(version).is_none() {
        return Err(AppError::InvalidArgument(format!(
            "Checking out into a worktree needs GitHub CLI {major}.{minor} or newer (your gh version could not be read)."
        )));
    }
    if !gh_version_at_least(version, GH_WORKTREE_FLOOR) {
        return Err(AppError::InvalidArgument(format!(
            "Checking out into a worktree needs GitHub CLI {major}.{minor} or newer (you have {version})."
        )));
    }
    Ok(())
}

/// The worktree checkout's argv, and the only producer of `--worktree`: below the
/// floor (or on an unreadable version) no argv exists for a spawn to carry. `--branch`
/// composes with `--worktree` and only names the local branch (checkout.go:208-211,
/// :253-256), so gh never picks it.
fn worktree_checkout_args(
    version: &str,
    n: &str,
    slug: &str,
    path: &str,
    local: &str,
    force: bool,
) -> AppResult<Vec<String>> {
    refuse_gh_below_worktree_floor(version)?;
    let mut argv: Vec<String> = [
        "pr",
        "checkout",
        n,
        "--repo",
        slug,
        "--branch",
        local,
        "--worktree",
        path,
    ]
    .into_iter()
    .map(String::from)
    .collect();
    if force {
        argv.push("--force".to_string());
    }
    Ok(argv)
}

/// Whether a failed worktree checkout may be read as divergence. A rate-limit hold
/// returns gh-shaped stderr without spawning, and a not-found never fetched; transport
/// stays in, because its words false-fire on branch and slug names, and the state and
/// progress probes are the authority.
fn classifiable(err: &AppError) -> bool {
    matches!(
        err,
        AppError::Gh(stderr)
            if matches!(classify_gh_failure(stderr), GhFailure::Answered | GhFailure::Transport)
    )
}

/// gh's refusal of a non-empty folder that isn't a worktree, rewritten as the app's
/// sentence with gh's raw text kept below it for Details. gh refuses before it
/// fetches or writes anything, so there is nothing to classify.
fn worktree_not_empty(err: &AppError, path: &str) -> Option<AppError> {
    match err {
        AppError::Gh(raw)
            if raw.contains("--worktree path must be empty")
                || raw.lines().any(is_git_worktree_path_exists) =>
        {
            Some(AppError::Gh(worktree_not_empty_message(path, raw)))
        }
        _ => None,
    }
}

/// The not-empty refusal's text, shared by the gh and native worktree checkouts.
pub(crate) fn worktree_not_empty_message(path: &str, raw: &str) -> String {
    format!("{path} isn't empty — pick a new or empty folder.\n\n{raw}")
}

/// gh gained its own empty-folder check in 2.99; on the 2.98 floor `git worktree add`
/// reports the folder as `fatal: '<path>' already exists` instead. The quote right
/// after `fatal: ` keeps git's branch-collision line (`a branch named '…'`) out.
pub(crate) fn is_git_worktree_path_exists(line: &str) -> bool {
    line.trim()
        .strip_prefix("fatal: '")
        .and_then(|rest| rest.strip_suffix("' already exists"))
        .is_some_and(|quoted| !quoted.is_empty())
}

/// Checks out a PR's branch locally (handles fork-sourced PRs too).
#[tauri::command]
pub async fn gh_pr_checkout(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    refuse_non_github(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    )?;
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    // The head must be known before anything runs: the session refusal needs it, and
    // the update guard names the branch rather than holding every checkout in the
    // repo for an update's minutes-long window.
    let pr = read_pr_head(
        &repo_path,
        &n,
        &slug,
        "headRefName,isCrossRepository,headRepositoryOwner",
    )
    .await?;
    refuse_plain_checkout_session_names(&pr)?;
    refuse_if_pr_branch_updating(&state, &repo_path, Some(&pr.view)).await?;
    run_gh(
        Some(&repo_path),
        &["pr", "checkout", &n, "--repo", &slug],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    Ok(())
}

/// The worktree checkout's mode: a forced reset needs the full oid the user confirmed.
pub(crate) fn force_mode<'a>(
    force: bool,
    expected_head: Option<&'a str>,
) -> AppResult<crate::git::worktree::CheckoutMode<'a>> {
    use crate::git::worktree::CheckoutMode;
    let mode = if force {
        let expected = expected_head
            .filter(|h| is_full_lowercase_oid(h))
            .ok_or_else(|| {
                AppError::InvalidArgument(
                    "Resetting the worktree needs the commit you confirmed — run the checkout again."
                        .into(),
                )
            })?;
        CheckoutMode::Force { expected }
    } else {
        CheckoutMode::Sync
    };
    Ok(mode)
}

/// The GitHub arm of the native worktree checkout: the PR's head from the lens remote
/// (the PR's base repository). Same-repo only on gh's explicit `false`, so a PR whose
/// cross-repository flag is absent is named bare but never tracked.
pub(crate) async fn gh_pr_checkout_source(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<crate::git::pr_checkout::PrCheckoutSource> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let pr = read_pr_head(
        repo_path,
        &number.to_string(),
        &slug,
        "headRefName,isCrossRepository,headRepositoryOwner",
    )
    .await?;
    gh_checkout_source_from(pr, lens, number)
}

/// The GitHub source from gh's view, fetched from the remote `lens` names: the same
/// remote the view was read from.
fn gh_checkout_source_from(
    pr: PrHead,
    lens: Option<&str>,
    number: u64,
) -> AppResult<crate::git::pr_checkout::PrCheckoutSource> {
    use crate::git::pr_checkout::{FetchFrom, PrCheckoutSource, SourceRef};
    let remote = crate::github::lens_remote(lens)?;
    Ok(PrCheckoutSource {
        fork: pr_is_fork(&pr),
        same_repo: pr.view.is_cross_repository == Some(false),
        owner: head_owner(&pr.view).map(str::to_string),
        head: pr.head,
        from: FetchFrom::Remote(remote),
        source_ref: SourceRef::PullHead(number),
    })
}

/// Checks a PR out into a new or existing worktree at `path` (the final path, taken
/// verbatim) through `gh pr checkout --worktree`. An existing worktree re-syncs by
/// fast-forward; a diverged one returns `WorktreeDiverged`, and only a retry with
/// `force` and the confirmed `expected_head` resets it. Every refusal precedes the
/// checkout spawn.
#[tauri::command]
pub async fn gh_pr_checkout_worktree(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    number: u64,
    lens: Option<String>,
    path: String,
    force: bool,
    expected_head: Option<String>,
) -> AppResult<()> {
    use crate::git::worktree::{
        checkout_pre_spawn_gate, divergence_error, post_spawn_candidate, probe_worktree,
    };
    refuse_non_github(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    )?;
    let path = crate::git::worktree::worktree_path_arg(&path)?;
    crate::git::worktree::refuse_ambiguous_worktree_path(path, cfg!(windows))?;
    let n = number.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let version = parse_gh_version(
        &run_gh_raw(None, &["--version"], GH_TIMEOUT)
            .await?
            .stdout_lossy(),
    );
    refuse_gh_below_worktree_floor(&version)?;

    let pr = read_pr_head(
        &repo_path,
        &n,
        &slug,
        "headRefName,isCrossRepository,headRefOid,headRepositoryOwner",
    )
    .await?;
    let head = pr.head.as_str();
    refuse_session_head(head)?;
    validate_branch(head)?;
    // The local name is ours, so it passes the same refusals: an owner prefix can
    // spell a reserved `gd/session/` name the head alone doesn't.
    let local = pr_local_branch(&pr);
    let local = local.as_str();
    refuse_session_head(local)?;
    validate_branch(local)?;
    let argv = worktree_checkout_args(&version, &n, &slug, path, local, force)?;
    // Without a well-formed oid nothing is classified: gh still runs, and its own
    // error is the answer.
    let oid = head_oid(&pr.view);
    let resolved = crate::git::worktree::resolve_worktree_path(&repo_path, path);
    let mode = force_mode(force, expected_head.as_deref())?;
    let fork = pr_is_fork(&pr);
    refuse_if_pr_branch_updating(&state, &repo_path, Some(&pr.view)).await?;
    // Before the spawn, since the divergence arm below can create the worktree and still
    // Err; before the gate too, so no app-side await sits between its head check and gh.
    crate::git::worktree::exclude_if_inside_gitdesktop(&repo_path, &resolved).await;
    let pre =
        checkout_pre_spawn_gate(&repo_path, path, &resolved, oid, head, local, fork, mode).await?;

    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let err = match run_gh(Some(&repo_path), &argv, GH_NETWORK_TIMEOUT).await {
        Ok(_) => return Ok(()),
        Err(err) => err,
    };
    if let Some(not_empty) = worktree_not_empty(&err, path) {
        return Err(not_empty);
    }
    // A forced run, a timeout (gh's git children can outlive the kill) and every
    // failure without fresh state evidence keep gh's own error.
    let (Some(oid), Some(pre)) = (oid, pre.as_ref()) else {
        return Err(err);
    };
    if force || !classifiable(&err) {
        return Err(err);
    }
    let Ok(post) = probe_worktree(&repo_path, &resolved, Some(oid)).await else {
        return Err(err);
    };
    let Some(e) = post_spawn_candidate(pre, &post, local) else {
        return Err(err);
    };
    Err(divergence_error(&repo_path, path, e, oid)
        .await
        .unwrap_or(err))
}

/// "owner/repo" from a remote URL — handles https://host/owner/repo(.git)
/// and git@host:owner/repo(.git).
fn name_with_owner_from_url(url: &str) -> Option<String> {
    let cleaned = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let mut parts = cleaned.rsplitn(3, ['/', ':']);
    let repo = parts.next()?;
    let owner = parts.next()?;
    if repo.is_empty() || owner.is_empty() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

/// Forks the repo on GitHub. Remotes follow gh's default rewiring (the fork
/// becomes `origin`, the original `upstream`); `contribute_to_parent`
/// decides which of the two `gh repo set-default` points at — that's what
/// PR lists/creation, issues, and "View on GitHub" follow afterwards.
#[tauri::command]
pub async fn gh_repo_fork(repo_path: String, contribute_to_parent: bool) -> AppResult<String> {
    // Deliberately NOT origin-pinned: before forking, this read must resolve the
    // PARENT repo — pinning it would break fork creation.
    let parent = run_gh(
        Some(&repo_path),
        &[
            "repo",
            "view",
            "--json",
            "nameWithOwner",
            "-q",
            ".nameWithOwner",
        ],
        GH_TIMEOUT,
    )
    .await?
    .stdout_lossy()
    .trim()
    .to_string();

    let result = run_gh(
        Some(&repo_path),
        &["repo", "fork", "--remote"],
        GH_NETWORK_TIMEOUT,
    )
    .await;
    invalidate_all_repo_meta_after(&result);
    // `--remote` re-points origin at the fork and renames the parent's remote to
    // upstream, so neither cached URL holds; dropped even on a failure, which may
    // have rewritten them part-way.
    crate::git::remote::invalidate_remote_url_cache(&repo_path, "origin");
    crate::git::remote::invalidate_remote_url_cache(&repo_path, "upstream");
    let result = result.map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Created("fork"))
    });
    let out = result?;
    // gh prints progress to stderr; stdout carries the fork's URL when
    // creation succeeds (empty if the fork already existed).
    let fork_url = out.stdout_lossy().trim().to_string();

    let target = if contribute_to_parent {
        parent
    } else {
        // After --remote, origin points at the fork.
        let origin = crate::git::runner::run_git(
            Some(&repo_path),
            &["remote", "get-url", "origin"],
            crate::git::runner::DEFAULT_TIMEOUT,
        )
        .await?
        .stdout_lossy()
        .trim()
        .to_string();
        name_with_owner_from_url(&origin)
            .ok_or_else(|| AppError::Gh(format!("could not parse fork from {origin}")))?
    };
    run_gh(
        Some(&repo_path),
        &["repo", "set-default", &target],
        GH_TIMEOUT,
    )
    .await?;
    Ok(fork_url)
}

/// Sets a PR's draft state via `gh pr ready`; `ready = false` appends `--undo`
/// to convert an open PR back to a draft. Lens-aware. gh's plan-gating error
/// ("If supported by your plan") passes through — deliberately not pre-gated.
pub(crate) async fn gh_pr_set_ready(
    repo_path: &str,
    number: u64,
    ready: bool,
    lens: Option<&str>,
) -> AppResult<()> {
    let n = number.to_string();
    // Resolve the lens slug so the state change lands on the chosen repo.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let mut args = vec!["pr", "ready", &n, "--repo", &slug];
    if !ready {
        args.push("--undo");
    }
    run_gh(Some(repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// One entry of `GET /repos/{slug}/stacks` (and of `…/stacks/{number}`). Tolerant
/// serde over the untrusted payload. Two contracts the shape doesn't show:
/// `pull_requests` is ordered BOTTOM→TOP, and the endpoint also returns dissolved
/// stacks (`open: false`), so callers must filter on `open`.
#[derive(Deserialize)]
struct GhStackEntry {
    #[serde(default)]
    number: Option<u64>,
    #[serde(default)]
    open: Option<bool>,
    #[serde(default)]
    pull_requests: Vec<GhStackPr>,
}

/// A stack member as the stacks endpoint embeds it (a full PR object; only the
/// fields the stack panel needs are read).
#[derive(Deserialize)]
struct GhStackPr {
    #[serde(default)]
    number: Option<u64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    merged_at: Option<String>,
    #[serde(default)]
    head: Option<GhStackRef>,
    #[serde(default)]
    base: Option<GhStackRef>,
}

#[derive(Deserialize)]
struct GhStackRef {
    #[serde(rename = "ref", default)]
    ref_name: Option<String>,
}

/// The nullable `stack` object a REST pull payload carries: `{id, number,
/// position, size, base}`. `number` identifies the stack for the member fetch;
/// `position`/`size` are the server's own answer, so they're taken verbatim.
#[derive(Deserialize)]
struct GhPullStackRef {
    #[serde(default)]
    number: Option<u64>,
    #[serde(default)]
    position: Option<u32>,
    #[serde(default)]
    size: Option<u32>,
}

/// The `stack` triple (stack number, position, size) from a REST pull payload;
/// `None` when the PR is unstacked (the key is absent or JSON null) or the object
/// is incomplete or not an object (an array would deserialize positionally). The
/// detail view and the merge path decide "is this PR stacked?" with the same parser,
/// [`pull_stack_ref_value`]; membership can still change between their two reads.
/// Pure — unit-tested.
fn pull_stack_ref(body: &str) -> Option<(u64, u32, u32)> {
    pull_stack_ref_value(&serde_json::from_str(body).ok()?)
}

/// [`pull_stack_ref`] over an already-parsed payload.
fn pull_stack_ref_value(value: &serde_json::Value) -> Option<(u64, u32, u32)> {
    let stack = value.get("stack").filter(|s| s.is_object())?;
    let stack: GhPullStackRef = serde_json::from_value(stack.clone()).ok()?;
    Some((stack.number?, stack.position?, stack.size?))
}

/// Map a stack's `pull_requests` (bottom→top) onto neutral members with 1-based
/// positions. A merged layer stays a member and reads "merged" whatever its raw
/// `state` says. Pure — unit-tested.
fn stack_members_from(prs: &[GhStackPr]) -> Vec<PrStackMember> {
    let ref_name = |r: &Option<GhStackRef>| {
        r.as_ref()
            .and_then(|r| r.ref_name.clone())
            .unwrap_or_default()
    };
    prs.iter()
        .enumerate()
        .filter_map(|(idx, p)| {
            Some(PrStackMember {
                number: p.number?,
                title: p.title.clone().unwrap_or_default(),
                state: if p.merged_at.is_some() {
                    "merged".to_string()
                } else {
                    p.state.clone().unwrap_or_default().to_ascii_lowercase()
                },
                position: idx as u32 + 1,
                head_ref_name: ref_name(&p.head),
                base_ref_name: ref_name(&p.base),
            })
        })
        .collect()
}

/// Map a `GET /repos/{slug}/stacks` body onto a PR-number → membership map.
/// Per-item tolerant: one malformed entry drops itself, not the whole join.
///
/// A stack counts only when `open` is explicitly `true` — the endpoint returns
/// dissolved stacks too, and an ABSENT `open` fails CLOSED (unmarked) rather than
/// assuming liveness. Pure — unit-tested, because that fail-closed choice would
/// silently unmark every badge if the field were ever renamed.
fn stack_memberships_from(
    raw: Vec<serde_json::Value>,
) -> std::collections::HashMap<u64, PrStackInfo> {
    let mut map = std::collections::HashMap::new();
    for stack in raw
        .into_iter()
        .filter_map(|v| serde_json::from_value::<GhStackEntry>(v).ok())
    {
        if stack.open != Some(true) {
            continue;
        }
        let Some(id) = stack.number else {
            continue;
        };
        let size = stack.pull_requests.len() as u32;
        for (idx, pr) in stack.pull_requests.iter().enumerate() {
            if let Some(number) = pr.number {
                map.insert(
                    number,
                    PrStackInfo {
                        id: id.to_string(),
                        position: idx as u32 + 1,
                        size,
                    },
                );
            }
        }
    }
    map
}

/// Flatten `--paginate --slurp` output — an outer array of PAGES, each itself the
/// endpoint's own array — into one list. Pure: `--slurp` nests one level deeper
/// than an unpaginated body, so reading the outer array as the payload would drop
/// every stack.
fn flatten_slurped_pages(pages: Vec<Vec<serde_json::Value>>) -> Vec<serde_json::Value> {
    pages.into_iter().flatten().collect()
}

// 30s matches usePrList's staleTime, so a refetch inside that window reuses the
// last answer; an off-app stack change shows within 30s.
const STACK_MEMO_TTL: Duration = Duration::from_secs(30);
const STACK_MEMO_CAP: usize = 64;
type StackMemoKey = (String, String);
type StackMemberships = HashMap<u64, PrStackInfo>;

struct CachedStackMemberships {
    memberships: StackMemberships,
    epoch: u64,
    fetched: Instant,
}

#[derive(Default)]
struct StackState {
    entries: HashMap<StackMemoKey, CachedStackMemberships>,
    generation: u64,
}

#[derive(Default)]
struct StackMemo {
    inner: Mutex<StackState>,
}

#[derive(Clone, Copy)]
struct StackFetchStamp {
    epoch: u64,
    generation: u64,
}

fn stack_memo() -> &'static StackMemo {
    static MEMO: OnceLock<StackMemo> = OnceLock::new();
    MEMO.get_or_init(Default::default)
}

fn stack_memo_key(repo_path: &str, slug: &str) -> StackMemoKey {
    (repo_path.to_string(), slug.to_lowercase())
}

fn stack_memo_get(
    state: &StackState,
    key: &StackMemoKey,
    epoch: u64,
    ttl: Duration,
    now: Instant,
) -> Option<StackMemberships> {
    state
        .entries
        .get(key)
        .filter(|entry| entry.epoch == epoch && now.duration_since(entry.fetched) < ttl)
        .map(|entry| entry.memberships.clone())
}

fn stack_memo_put(
    state: &mut StackState,
    key: StackMemoKey,
    memberships: Option<&StackMemberships>,
    before: StackFetchStamp,
    current_epoch: u64,
    now: Instant,
) {
    let Some(memberships) = memberships else {
        return;
    };
    if state.generation != before.generation || current_epoch != before.epoch {
        return;
    }
    if !state.entries.contains_key(&key) && state.entries.len() >= STACK_MEMO_CAP {
        if let Some(oldest) = state
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.fetched)
            .map(|(key, _)| key.clone())
        {
            state.entries.remove(&oldest);
        }
    }
    state.entries.insert(
        key,
        CachedStackMemberships {
            memberships: memberships.clone(),
            epoch: before.epoch,
            fetched: now,
        },
    );
}

fn stack_memo_invalidate(state: &mut StackState, slug: &str) {
    state.generation += 1;
    let slug = slug.to_lowercase();
    state.entries.retain(|(_, key_slug), _| *key_slug != slug);
}

fn invalidate_stack_memo(slug: &str) {
    stack_memo_invalidate(
        &mut stack_memo().inner.lock().unwrap_or_else(|p| p.into_inner()),
        slug,
    );
}

fn invalidate_stack_memo_after<T>(slug: &str, result: &AppResult<T>) {
    if write_was_attempted(result) {
        invalidate_stack_memo(slug);
    }
}

async fn stack_memberships_with(
    memo: &StackMemo,
    key: StackMemoKey,
    epoch: &AtomicU64,
    ttl: Duration,
    fetch: impl Future<Output = Option<StackMemberships>>,
) -> Option<StackMemberships> {
    let before = {
        let state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        let epoch = epoch.load(Ordering::SeqCst);
        if let Some(memberships) = stack_memo_get(&state, &key, epoch, ttl, Instant::now()) {
            return Some(memberships);
        }
        StackFetchStamp {
            epoch,
            generation: state.generation,
        }
    };
    let memberships = fetch.await;
    stack_memo_put(
        &mut memo.inner.lock().unwrap_or_else(|p| p.into_inner()),
        key,
        memberships.as_ref(),
        before,
        epoch.load(Ordering::SeqCst),
        Instant::now(),
    );
    memberships
}

/// The repo's OPEN stacks as a PR-number → membership map, for the list join.
/// `None` is the tri-state the list needs: the probe FAILED (no such endpoint on
/// GHES, spawn error, non-zero exit, unparseable body — a caller-side
/// [`STACKS_TIMEOUT`] counts too), so rows may be stacked without showing it.
/// `Some(map)`, empty included, means the read answered.
///
/// Paginated because merge-dissolved stacks PERSIST in this list as `open: false`:
/// on a long-lived repo the residue fills the early pages and the live stacks the
/// join actually needs sit past them.
///
/// Answered maps, empty included, are memoized 30s per (repo_path, folded slug);
/// a failed probe never is.
async fn gh_open_stack_memberships(
    repo_path: &str,
    slug: &str,
) -> Option<std::collections::HashMap<u64, PrStackInfo>> {
    stack_memberships_with(
        stack_memo(),
        stack_memo_key(repo_path, slug),
        gh_auth_epoch_counter(),
        STACK_MEMO_TTL,
        async {
            let endpoint = format!("repos/{slug}/stacks?per_page=100");
            let out = run_gh_raw(
                Some(repo_path),
                &["api", "--paginate", "--slurp", &endpoint],
                GH_TIMEOUT,
            )
            .await
            .ok()?;
            if out.code != 0 {
                return None;
            }
            let pages =
                serde_json::from_str::<Vec<Vec<serde_json::Value>>>(&out.stdout_lossy()).ok()?;
            Some(stack_memberships_from(flatten_slurped_pages(pages)))
        },
    )
    .await
}

/// Decorate list rows with their stack membership. `stacks` is `None` when the
/// probe failed: every row is then marked `stack_unknown`, because an absent badge
/// would otherwise read as a firm "not stacked" and let a caller stack rows that
/// already are.
fn apply_stack_join(
    prs: &mut [PrInfo],
    stacks: Option<&std::collections::HashMap<u64, PrStackInfo>>,
) {
    match stacks {
        Some(map) => {
            for pr in prs {
                pr.stack = map.get(&pr.number).cloned();
            }
        }
        None => {
            for pr in prs {
                pr.stack_unknown = true;
            }
        }
    }
}

/// What the detail view learned about a PR's stack. `unknown` is the tri-state
/// the merge path depends on: the merge probe re-reads membership independently
/// and WILL cascade a stacked merge, so a detail view that failed to probe must
/// say "unknown", never render as confidently unstacked.
struct PrStackProbe {
    stack: Option<PrStackInfo>,
    members: Vec<PrStackMember>,
    /// The probe itself failed — membership is genuinely unknown, not absent.
    unknown: bool,
    /// Membership is known but the member fetch failed, so the empty `members`
    /// is a missing list, not a short stack.
    members_unknown: bool,
}

impl PrStackProbe {
    /// Probed successfully; this PR is in no stack.
    fn unstacked() -> Self {
        Self {
            stack: None,
            members: Vec::new(),
            unknown: false,
            members_unknown: false,
        }
    }
    /// The probe failed (spawn, non-zero exit, unparseable body, or timeout).
    fn unknown() -> Self {
        Self {
            stack: None,
            members: Vec::new(),
            unknown: true,
            members_unknown: false,
        }
    }
    /// Membership is settled; `members` is hop 2's outcome, where a timeout or a
    /// failed fetch leaves the member list unknown rather than empty. Pure —
    /// unit-tested.
    fn stacked(
        stack: PrStackInfo,
        members: Result<Option<Vec<PrStackMember>>, tokio::time::error::Elapsed>,
    ) -> Self {
        let (members, members_unknown) = match members {
            Ok(Some(members)) => (members, false),
            Ok(None) | Err(_) => (Vec::new(), true),
        };
        Self {
            stack: Some(stack),
            members,
            unknown: false,
            members_unknown,
        }
    }
}

/// This PR's stack membership plus the stack's members bottom→top, for the detail
/// view. Distinguishes "probe failed" from "not stacked" (see [`PrStackProbe`]).
/// The MEMBER fetch is best-effort within a KNOWN membership: failing it, timeout
/// included, keeps the membership the PR payload reported and flags the member
/// list `members_unknown` rather than passing an empty list off as the stack.
///
/// Each hop carries its OWN [`STACKS_TIMEOUT`] rather than one bound around both:
/// a single outer bound would discard a membership hop 1 had already established
/// just because hop 2 was still in flight, downgrading a firm "position 3 of 4"
/// into a hedge.
async fn gh_pr_stack(repo_path: &str, slug: &str, number: u64) -> PrStackProbe {
    let endpoint = format!("repos/{slug}/pulls/{number}");
    let Ok(Ok(out)) = tokio::time::timeout(
        STACKS_TIMEOUT,
        run_gh_raw(Some(repo_path), &["api", &endpoint], GH_TIMEOUT),
    )
    .await
    else {
        return PrStackProbe::unknown();
    };
    if out.code != 0 {
        return PrStackProbe::unknown();
    }
    let body = out.stdout_lossy();
    // An unreadable body is a failed probe; a readable body with no `stack` is a
    // genuine answer. Only the latter is "unstacked".
    if serde_json::from_str::<serde_json::Value>(&body).is_err() {
        return PrStackProbe::unknown();
    }
    let Some((id, position, size)) = pull_stack_ref(&body) else {
        return PrStackProbe::unstacked();
    };

    // Membership is settled from here — hop 2 can only add the member list or
    // mark it unknown.
    let members = tokio::time::timeout(STACKS_TIMEOUT, gh_stack_members(repo_path, slug, id)).await;
    PrStackProbe::stacked(
        PrStackInfo {
            id: id.to_string(),
            position,
            size,
        },
        members,
    )
}

/// One stack's members bottom→top, or `None` when the fetch failed (spawn,
/// non-zero exit, unparseable body, or an empty member list) — distinct from
/// a genuinely short list.
async fn gh_stack_members(
    repo_path: &str,
    slug: &str,
    stack_number: u64,
) -> Option<Vec<PrStackMember>> {
    let endpoint = format!("repos/{slug}/stacks/{stack_number}");
    let out = run_gh_raw(Some(repo_path), &["api", &endpoint], GH_TIMEOUT)
        .await
        .ok()?;
    stack_members_from_output(&out)
}

/// Read a stacks-endpoint response into members, `None` on a non-zero exit, an
/// unparseable body, or an empty member list. Hop 1 already proved this PR is a
/// member, so its own stack listing no usable member is a shape failure, never a
/// known-empty stack. Pure — unit-tested.
fn stack_members_from_output(out: &crate::github::runner::GhOutput) -> Option<Vec<PrStackMember>> {
    if out.code != 0 {
        return None;
    }
    serde_json::from_str::<GhStackEntry>(&out.stdout_lossy())
        .ok()
        .map(|entry| stack_members_from(&entry.pull_requests))
        .filter(|members| !members.is_empty())
}

/// What a stack create/add confirmed: the stack's number and its members
/// bottom→top, as the forge returned them.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StackWriteOutcome {
    pub stack_number: u64,
    pub members: Vec<u64>,
}

/// The `gh api` argv for the two stack-MEMBERSHIP writes. `-F` (typed), not `-f`:
/// the endpoint rejects string items. The values are formatted `u64`s, so gh's
/// leading-`@` file-read magic on `-F` is unreachable here.
fn stack_write_args(endpoint: &str, pull_requests: &[u64]) -> Vec<String> {
    let mut args = vec![
        "api".to_string(),
        "--method".to_string(),
        "POST".to_string(),
        endpoint.to_string(),
    ];
    for number in pull_requests {
        args.push("-F".to_string());
        args.push(format!("pull_requests[]={number}"));
    }
    args
}

/// Read a create/add response into [`StackWriteOutcome`]; `op` names the operation
/// in the error. An unreadable success body is an error, never a default outcome —
/// the caller reports these members back to the user as what the forge confirmed.
fn stack_write_outcome_from(body: &str, op: &str) -> AppResult<StackWriteOutcome> {
    let entry: GhStackEntry = serde_json::from_str(body).map_err(|e| {
        gh_unreadable(
            "the pull request stack",
            format!("could not parse the {op} response: {e}"),
        )
    })?;
    let Some(stack_number) = entry.number else {
        return Err(AppError::Gh(format!(
            "the {op} response carried no stack number"
        )));
    };
    let members: Vec<u64> = entry
        .pull_requests
        .iter()
        .filter_map(|p| p.number)
        .collect();
    if members.is_empty() {
        return Err(AppError::Gh(format!(
            "the {op} response listed no stack members"
        )));
    }
    Ok(StackWriteOutcome {
        stack_number,
        members,
    })
}

/// Group open PRs into a NEW stack (`POST /repos/{slug}/stacks`). `pull_requests`
/// is BOTTOM→TOP and the server neither sorts nor bridges it: each PR's base ref
/// must be the previous PR's head ref, and two members are the minimum.
pub async fn gh_stack_create(
    repo_path: String,
    pull_requests: Vec<u64>,
    lens: Option<String>,
) -> AppResult<StackWriteOutcome> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/stacks");
    let args = stack_write_args(&endpoint, &pull_requests);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = run_gh_api_write(&repo_path, &arg_refs).await;
    invalidate_stack_memo_after(&slug, &result);
    let body = result?;
    stack_write_outcome_from(&body, "stack create")
}

/// Append PRs to an existing stack (`POST /repos/{slug}/stacks/{n}/add`). TOP only:
/// the endpoint has no insert-in-the-middle form, and the same base-ref adjacency
/// rule as create applies to the joint.
pub async fn gh_stack_add(
    repo_path: String,
    stack_number: u64,
    pull_requests: Vec<u64>,
    lens: Option<String>,
) -> AppResult<StackWriteOutcome> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/stacks/{stack_number}/add");
    let args = stack_write_args(&endpoint, &pull_requests);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = run_gh_api_write(&repo_path, &arg_refs).await;
    invalidate_stack_memo_after(&slug, &result);
    let body = result?;
    stack_write_outcome_from(&body, "stack add")
}

/// Dissolve a stack (`POST /repos/{slug}/stacks/{n}/unstack`, 204). Sends NO body:
/// the endpoint ignores one and always unstacks the WHOLE stack, so naming members
/// would imply a partial-remove that doesn't exist. The PRs stay open on their
/// branches — only the grouping goes.
pub async fn gh_stack_dissolve(
    repo_path: String,
    stack_number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/stacks/{stack_number}/unstack");
    let result = run_gh_api_write(&repo_path, &["api", "--method", "POST", &endpoint]).await;
    invalidate_stack_memo_after(&slug, &result);
    result?;
    Ok(())
}

/// How long any supplementary STACK probe may take before its caller gives up and
/// renders without it. Bounds the four DECORATION reads — GitHub list, both hops
/// of the GitHub detail probe, and the GitLab detail's open-MR list — well inside
/// the underlying CLI timeouts (gh 30s, glab 120s), because stack data decorates a
/// view that must render regardless. Dropping a timed-out probe kills its child
/// process: both runners set `kill_on_drop`.
///
/// Deliberately NOT applied to [`gh_merge_precheck`]: that read is a merge-DECISION
/// input, not a decoration, so it keeps the full `GH_TIMEOUT`.
pub(crate) const STACKS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

const PR_LIST_FIELDS: &str = "number,url,title,baseRefName,headRefName,isDraft,state,author,\
     labels,createdAt,isCrossRepository,headRefOid";

/// PRs for the Pull Requests list. `state` is "open", "closed" (everything not
/// open, merged included, matching GitHub's own Closed tab), "merged", or
/// "unmerged" (closed without merging). [`pr_list_route`] picks the read: the
/// first three take [`gh_pr_list_args`]' argv, and "unmerged" reads the
/// `pullRequests` connection through GraphQL ([`gh_closed_pr_list`]), since the
/// search API that `gh pr list --search` routes to omits archived pull requests.
///
/// A non-empty `filter` narrows the list SERVER-side through `ISSUE_ADVANCED`
/// search instead (see [`crate::github::pr_search`]); an absent or empty one keeps
/// the unfiltered routes above. Every path gets the same stack join.
pub async fn gh_pr_list(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<Vec<PrInfo>> {
    gh_pr_list_page(repo_path, state, limit, lens, filter)
        .await
        .map(|(rows, _)| rows)
}

/// [`gh_pr_list`] with whether its read stopped at a cap: true only when the unfiltered
/// "unmerged" walk ran out of pages with a cursor still pending (see
/// [`closed_pr_pages_with`]); every other route answers false.
pub async fn gh_pr_list_page(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<crate::forge::model::RemoteListFilter>,
) -> AppResult<(Vec<PrInfo>, bool)> {
    // Resolve the lens slug so a fork lists the chosen repo's PRs (a bare
    // `gh pr list` on a fork auto-resolves to the upstream repo).
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    if let Some(q) = crate::github::pr_search::search_query(&slug, true, &state, filter.as_ref())? {
        return gh_pr_list_filtered(&repo_path, &slug, &state, limit, &q)
            .await
            .map(|rows| (rows, false));
    }
    if pr_list_route(&state)? == PrListRoute::ClosedGraphql {
        let (mut prs, capped) = gh_closed_pr_list(&repo_path, &slug, limit).await?;
        // A closed list describes merges already made, so it skips the stack probe.
        apply_stack_join(&mut prs, Some(&std::collections::HashMap::new()));
        return Ok((prs, capped));
    }
    let args = gh_pr_list_args(&slug, &state, limit)?;
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    // Stack membership needs its own endpoint (`gh pr list --json` has no stack
    // field) and depends only on the slug. Open rows only: a closed list describes
    // merges already made.
    let want_stacks = state == "open";
    let (out, stacks) = tokio::join!(run_gh(Some(&repo_path), &args, GH_TIMEOUT), async {
        if !want_stacks {
            // A closed list SKIPS the probe by design (it describes merges already
            // made) — an answer of "nothing to decorate", not a failed read.
            return Some(std::collections::HashMap::new());
        }
        // BOUNDED, not merely concurrent: the join removes the serial cost, the
        // timeout removes the stall. A decoration must never hold the list — but a
        // timed-out probe is UNKNOWN, so it collapses to `None`, not an empty map.
        tokio::time::timeout(STACKS_TIMEOUT, gh_open_stack_memberships(&repo_path, &slug))
            .await
            .unwrap_or_default()
    });
    let mut prs: Vec<PrInfo> = serde_json::from_str(&out?.stdout_lossy())
        .map_err(|e| gh_unreadable("pull requests", format!("could not parse gh pr list: {e}")))?;
    apply_stack_join(&mut prs, stacks.as_ref());
    Ok((prs, false))
}

/// The unfiltered `gh pr list` argv for the open, closed and merged states. Every
/// arm is a `--state` literal and never `--search`, which routes gh to the search
/// API and drops archived pull requests. gh reads `--state closed` as closed plus
/// merged, newest created first, where the search arm it replaces set no order;
/// every caller reads a newest-first window. "unmerged" errors here because it is
/// read through GraphQL ([`gh_closed_pr_list`]); any other state is unknown.
fn gh_pr_list_args(slug: &str, state: &str, limit: Option<u32>) -> AppResult<Vec<String>> {
    let scope: &[&str] = match state {
        "open" => &["--state", "open"],
        "closed" => &["--state", "closed"],
        "merged" => &["--state", "merged"],
        "unmerged" => {
            return Err(AppError::InvalidArgument(format!(
                "PR state filter {state} is not an argv arm: it is read through GraphQL"
            )));
        }
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown PR state filter: {state}"
            )));
        }
    };
    let mut args: Vec<String> = ["pr", "list", "--repo", slug]
        .into_iter()
        .chain(scope.iter().copied())
        .chain(["--json", PR_LIST_FIELDS])
        .map(str::to_string)
        .collect();
    // gh defaults to 30. Clamp to gh's accepted 1..=1000 (`--limit 0` errors at
    // runtime); `None` leaves gh's default untouched.
    if let Some(n) = limit {
        args.push("--limit".to_string());
        args.push(n.clamp(1, 1000).to_string());
    }
    Ok(args)
}

/// How [`gh_pr_list`] reads one unfiltered list state.
#[derive(Debug, PartialEq, Eq)]
enum PrListRoute {
    /// `gh pr list` with [`gh_pr_list_args`]' argv.
    Argv,
    /// [`gh_closed_pr_list`]: the `pullRequests` connection filtered to CLOSED.
    ClosedGraphql,
}

/// The read for one unfiltered list state. "unmerged" never reaches argv: gh has no
/// `--state` for closed-without-merging, and its search form omits archived PRs.
fn pr_list_route(state: &str) -> AppResult<PrListRoute> {
    match state {
        "open" | "closed" | "merged" => Ok(PrListRoute::Argv),
        "unmerged" => Ok(PrListRoute::ClosedGraphql),
        _ => Err(AppError::InvalidArgument(format!(
            "unknown PR state filter: {state}"
        ))),
    }
}

/// gh's `pr list` default of 30 rows and its page size of 100, under the app's 1..=1000
/// clamp on the limit; the read stops after ten pages, which reach that ceiling only
/// while no page repeats a row.
const CLOSED_PR_DEFAULT_LIMIT: u32 = 30;
const CLOSED_PR_MAX_LIMIT: u32 = 1000;
const CLOSED_PR_PAGE_SIZE: u32 = 100;
const CLOSED_PR_MAX_PAGES: usize = 10;

/// One page of closed-without-merging PRs, newest created first. The node selection
/// carries every [`PR_LIST_FIELDS`] member so a row matches the argv route's wire.
/// Owner, name and cursor ride variables sent raw through `-f`, so the query text
/// holds no quote for a Windows `.cmd` shim to split.
fn closed_pr_list_query(first: u32) -> String {
    format!(
        r#"query($owner:String!, $name:String!, $after:String){{ repository(owner:$owner, name:$name){{ pullRequests(first:{first}, after:$after, states:[CLOSED], orderBy:{{field:CREATED_AT, direction:DESC}}){{ pageInfo{{ hasNextPage endCursor }} nodes{{ number url title baseRefName headRefName isDraft state author{{ login __typename }} labels(first:100){{nodes{{name}}}} createdAt isCrossRepository headRefOid }} }} }} }}"#
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlPrListConnection {
    page_info: GqlPrListPageInfo,
    #[serde(default)]
    nodes: Option<Vec<Option<GqlPrListNode>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlPrListPageInfo {
    has_next_page: bool,
    #[serde(default)]
    end_cursor: Option<String>,
}

/// A `pullRequests` node. Non-null schema fields stay strict, so a node missing one
/// fails the page as unreadable; `author` and `labels` are nullable in the schema.
/// The author maps through the search route's conversion, which restores the `app/`
/// prefix gh's export layer gives a Bot login.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlPrListNode {
    number: u64,
    url: String,
    title: String,
    base_ref_name: String,
    head_ref_name: String,
    is_draft: bool,
    state: String,
    #[serde(default)]
    author: Option<RawSearchAuthor>,
    #[serde(default)]
    labels: Option<GqlPrListLabels>,
    created_at: String,
    is_cross_repository: bool,
    head_ref_oid: String,
}

#[derive(Deserialize)]
struct GqlPrListLabels {
    #[serde(default, deserialize_with = "null_to_default")]
    nodes: Vec<Option<PrListLabel>>,
}

/// One GraphQL page as list rows plus the cursor of the next page (`None` once
/// `hasNextPage` is false). A body without the connection or its `nodes` list, or one
/// that promises a next page with no cursor, is unreadable; null nodes and null labels
/// are skipped.
fn parse_closed_pr_page(body: &str) -> AppResult<(Vec<PrInfo>, Option<String>)> {
    let unreadable = |detail: String| gh_unreadable("pull requests", detail);
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| unreadable(format!("could not parse the closed PR list: {e}")))?;
    let connection = value
        .pointer("/data/repository/pullRequests")
        .filter(|v| v.is_object())
        .ok_or_else(|| unreadable("the closed PR list carried no pullRequests".into()))?;
    let page = GqlPrListConnection::deserialize(connection)
        .map_err(|e| unreadable(format!("could not parse the closed PR list: {e}")))?;
    let next = if page.page_info.has_next_page {
        match page.page_info.end_cursor.filter(|c| !c.is_empty()) {
            Some(cursor) => Some(cursor),
            None => {
                return Err(unreadable(
                    "the closed PR list reported a next page without a cursor".into(),
                ))
            }
        }
    } else {
        None
    };
    let Some(nodes) = page.nodes else {
        return Err(unreadable("the closed PR list carried no nodes".into()));
    };
    let prs = nodes
        .into_iter()
        .flatten()
        .map(|n| PrInfo {
            number: n.number,
            url: n.url,
            title: n.title,
            base_ref_name: n.base_ref_name,
            head_ref_name: n.head_ref_name,
            is_draft: n.is_draft,
            state: n.state,
            author: n.author.map(RawSearchAuthor::into_author),
            labels: n
                .labels
                .map(|l| l.nodes.into_iter().flatten().collect())
                .unwrap_or_default(),
            created_at: n.created_at,
            head_sha: n.head_ref_oid,
            stack: None,
            stack_unknown: false,
            cross_repository: n.is_cross_repository,
        })
        .collect();
    Ok((prs, next))
}

/// The paging loop behind [`gh_closed_pr_list`], over an injected page fetch
/// `(first, after)`. Limits follow `gh pr list` (30 by default, 1..=1000). A failed
/// run returns the fetch's own error, never a partial list. Like gh's lister, a
/// number seen on an earlier page is skipped and only unique rows count toward the
/// limit, so a list that shifts between requests never repeats a row. It can still
/// come back short of a limit near the cap: the page cap binds before the skipped
/// rows are made up. A continuation cursor that repeats fails the read whole: the
/// walk would re-read one page up to the cap and report a short list as complete.
/// The flag is true only when the page cap ended the walk with a cursor still pending
/// and the limit unfilled; it says the walk stopped, not that older rows exist.
async fn closed_pr_pages_with<F, Fut>(
    limit: Option<u32>,
    fetch: F,
) -> AppResult<(Vec<PrInfo>, bool)>
where
    F: Fn(u32, Option<String>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let limit = limit.map_or(CLOSED_PR_DEFAULT_LIMIT, |n| n.clamp(1, CLOSED_PR_MAX_LIMIT)) as usize;
    let mut prs: Vec<PrInfo> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut cursors = std::collections::HashSet::new();
    let mut after: Option<String> = None;
    for _ in 0..CLOSED_PR_MAX_PAGES {
        let first = (limit - prs.len()).min(CLOSED_PR_PAGE_SIZE as usize) as u32;
        let (rows, next) = parse_closed_pr_page(&fetch(first, after.take()).await?)?;
        prs.extend(rows.into_iter().filter(|pr| seen.insert(pr.number)));
        match next {
            Some(cursor) if prs.len() < limit => {
                if !cursors.insert(cursor.clone()) {
                    return Err(gh_unreadable(
                        "pull requests",
                        "the closed PR list repeated a page cursor".into(),
                    ));
                }
                after = Some(cursor);
            }
            _ => break,
        }
    }
    // Each page takes `after`, so it is still set only when the last page continued.
    let capped = after.is_some();
    prs.truncate(limit);
    Ok((prs, capped))
}

/// The `gh api graphql` argv for one closed-list page. Owner, name and cursor go
/// through `-f`, which sends them raw: `-F` would read a value starting with `@`
/// from a file. The first page carries no `after` at all.
fn closed_pr_page_args(owner: &str, name: &str, first: u32, after: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "api".to_string(),
        "graphql".to_string(),
        "-f".to_string(),
        format!("query={}", closed_pr_list_query(first)),
        "-f".to_string(),
        format!("owner={owner}"),
        "-f".to_string(),
        format!("name={name}"),
    ];
    if let Some(cursor) = after {
        args.extend(["-f".to_string(), format!("after={cursor}")]);
    }
    args
}

/// Closed-without-merging PRs from GitHub's `pullRequests` connection, which,
/// unlike the search API, includes archived pull requests; the flag is
/// [`closed_pr_pages_with`]'s page-cap stop.
async fn gh_closed_pr_list(
    repo_path: &str,
    slug: &str,
    limit: Option<u32>,
) -> AppResult<(Vec<PrInfo>, bool)> {
    let Some((owner, name)) = slug.split_once('/') else {
        return Err(AppError::Gh(
            "could not determine the repository owner".into(),
        ));
    };
    validate_graphql_embed(owner, "repository owner")?;
    validate_graphql_embed(name, "repository name")?;
    closed_pr_pages_with(limit, |first, after| async move {
        let args = closed_pr_page_args(owner, name, first, after.as_deref());
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        run_gh(Some(repo_path), &args, GH_TIMEOUT)
            .await
            .map(|out| out.stdout_lossy())
    })
    .await
}

/// The filtered PR list: the search read, joined with stack membership exactly as
/// [`gh_pr_list`] joins it — same bound, same unknown-on-timeout semantics — so a
/// filtered row is decorated no differently from an unfiltered one.
async fn gh_pr_list_filtered(
    repo_path: &str,
    slug: &str,
    state: &str,
    limit: Option<u32>,
    q: &str,
) -> AppResult<Vec<PrInfo>> {
    let want_stacks = state == "open";
    let (prs, stacks) = tokio::join!(
        crate::github::pr_search::filtered_pr_list(repo_path, q, limit),
        async {
            if !want_stacks {
                return Some(std::collections::HashMap::new());
            }
            tokio::time::timeout(STACKS_TIMEOUT, gh_open_stack_memberships(repo_path, slug))
                .await
                .unwrap_or_default()
        }
    );
    let mut prs = prs?;
    apply_stack_join(&mut prs, stacks.as_ref());
    Ok(prs)
}

/// One PR's rolled-up CI signal, keyed by number — the hydration payload for the
/// PR-list row icons. `ci_status` is one of `"passing" | "failing" | "pending" |
/// "neutral" | "none"`, mirrored by `CiStatus` in `src/lib/git/types/prs.ts`; every
/// forge arm producing this struct emits only those five.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCiStatus {
    pub number: u64,
    pub ci_status: String,
}

/// One PR reference the frontend hands `forge_pr_list_ci` to hydrate row CI icons:
/// the PR number plus its head SHA. The GitHub/GitLab arms need only the number
/// (they query by number / iid); the Bitbucket arm needs `head_sha` for its
/// per-commit statuses probe.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCiRefIn {
    pub number: u64,
    #[serde(default)]
    pub head_sha: String,
}

/// The verdict of a best-effort CI list read, shared by every forge's
/// `forge_pr_list_ci` arm: a read whose attempts ALL failed rejects with the last
/// failure, since an `Ok` of no rows would erase the icons the list already shows;
/// one successful chunk or probe keeps the partial rows, and no attempt is `Ok`.
pub(crate) fn ci_list_outcome<T>(
    rows: T,
    succeeded: usize,
    last_failure: Option<AppError>,
) -> AppResult<T> {
    match last_failure {
        Some(e) if succeeded == 0 => Err(e),
        _ => Ok(rows),
    }
}

/// Map GitHub's *precomputed* single-enum `statusCheckRollup.state` to the neutral
/// list-row CI signal. `None` = the rollup was null (no checks configured) → `"none"`;
/// an empty state string is treated the same. Unrecognized states bias to `"pending"`
/// (conservative — never a false green). Case-insensitive.
///
/// GitHub's own enum folds a cancelled check into FAILURE, so `"neutral"` comes only
/// from a confirmed CANCELLED: a red enum is re-derived over the head's contexts
/// collapsed to each check's latest run (see [`confirm_red_rollup`]), so neither a
/// superseded run nor a cancelled-only head holds a row red. Green and pending enums
/// are trusted without a fetch.
fn rollup_state_to_ci(state: Option<&str>) -> String {
    match state.map(|s| s.trim().to_ascii_uppercase()) {
        None => "none".to_string(),
        Some(s) if s.is_empty() => "none".to_string(),
        Some(s) => match s.as_str() {
            "SUCCESS" => "passing",
            "FAILURE" | "ERROR" => "failing",
            "PENDING" | "EXPECTED" => "pending",
            "CANCELLED" => "neutral",
            // A new/unknown state → pending, never falsely green.
            _ => "pending",
        }
        .to_string(),
    }
}

/// Parse `(host, owner, name)` from a PR html url. The url is the empirical truth
/// for which repo the PR numbers belong to — on a fork the PR list resolves to the
/// PARENT while origin is the fork, so the repo must NOT be re-derived from the
/// checkout. Strict on the PATH: two valid segments immediately followed by
/// `/pull/`, and a `-`-prefixed segment is rejected (flag-injection guard). The
/// HOST is only as strict as [`host_from_url`]'s shared parser, which takes
/// scheme-less and scp-form input, so the `/pull/` check is what actually admits
/// a url here.
fn parse_pr_url_repo(url: &str) -> AppResult<(String, String, String)> {
    let host = host_from_url(url)
        .ok_or_else(|| AppError::InvalidArgument(format!("not a PR url: {url}")))?;
    let after = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    // Drop the authority; keep the path.
    let path = after.split_once('/').map(|(_, p)| p).unwrap_or("");
    let mut segs = path.split('/');
    let owner = segs.next().unwrap_or("");
    let name = segs.next().unwrap_or("");
    let sep = segs.next().unwrap_or("");
    let valid_seg = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    // The host reaches `--hostname <host>` argv at both callers, so it takes the
    // shared authority gate (charset — `remote_host` lets `=`/`;`/`$`/spaces
    // through) plus the `-`-prefix arm the gate's charset admits.
    if sep != "pull"
        || !crate::forge::is_safe_authority(&host)
        || host.starts_with('-')
        || !valid_seg(owner)
        || !valid_seg(name)
    {
        return Err(AppError::InvalidArgument(format!(
            "could not parse owner/repo from PR url: {url}"
        )));
    }
    Ok((host, owner.to_string(), name.to_string()))
}

/// The precomputed CI rollup for a set of PR numbers in ONE repo — the GitHub arm
/// of `forge_pr_list_ci`. `gh_pr_list` deliberately fetches no rollup (a full
/// `statusCheckRollup` expansion 504s on large repos), so row icons hydrate here.
/// `sample_url` is any PR html url from the SAME list page: it fixes
/// owner/name/host, which is load-bearing for forks. Queries ≤50 numbers per call;
/// a chunk that errors is omitted, and only a read whose every chunk failed errors
/// (see [`ci_list_outcome`]). Red rows are then confirmed through
/// `gh_confirm_red_rollups`.
pub async fn gh_pr_list_ci(
    repo_path: &str,
    numbers: Vec<u64>,
    sample_url: &str,
) -> AppResult<Vec<PrCiStatus>> {
    if numbers.is_empty() {
        return Ok(Vec::new());
    }
    let (host, owner, name) = parse_pr_url_repo(sample_url)?;
    let hostname_arg = (host != "github.com").then_some(host);

    let mut result: Vec<PrCiStatus> = Vec::with_capacity(numbers.len());
    let mut red: Vec<RedRollupRow> = Vec::new();
    let mut succeeded = 0;
    let mut last_failure = None;
    for chunk in numbers.chunks(50) {
        // Numbers are u64 (digits only) → safe to embed directly. Owner/name are
        // passed as GraphQL variables (validated above), never interpolated.
        let aliases: String = chunk
            .iter()
            .map(|n| {
                format!(
                    "p{n}: pullRequest(number:{n}){{ number commits(last:1){{ nodes{{ commit{{ oid statusCheckRollup{{ state }} }} }} }} }} "
                )
            })
            .collect();
        let query = format!(
            "query($owner:String!,$name:String!){{ repository(owner:$owner,name:$name){{ {aliases}}} }}"
        );
        let query_arg = format!("query={query}");
        let owner_arg = format!("owner={owner}");
        let name_arg = format!("name={name}");
        let mut args: Vec<&str> = vec!["api", "graphql"];
        if let Some(h) = &hostname_arg {
            args.push("--hostname");
            args.push(h);
        }
        args.push("-f");
        args.push(&query_arg);
        args.push("-f");
        args.push(&owner_arg);
        args.push("-f");
        args.push(&name_arg);

        // Per-chunk tolerance: any failure drops this chunk's icons.
        let out = match run_gh(Some(repo_path), &args, GH_NETWORK_TIMEOUT).await {
            Ok(out) => out,
            Err(e) => {
                last_failure = Some(e);
                continue;
            }
        };
        let value = match serde_json::from_str::<serde_json::Value>(&out.stdout_lossy()) {
            Ok(value) => value,
            Err(e) => {
                last_failure = Some(gh_unreadable("the CI status", e.to_string()));
                continue;
            }
        };
        let Some(repo_obj) = value
            .pointer("/data/repository")
            .and_then(|v| v.as_object())
        else {
            last_failure = Some(gh_unreadable(
                "the CI status",
                "the response carried no repository".to_string(),
            ));
            continue;
        };
        succeeded += 1;
        for n in chunk {
            // Per-node guard: a missing/null alias (e.g. a number that isn't a PR
            // in this repo) is skipped, not defaulted to a misleading value.
            let Some(node) = repo_obj.get(&format!("p{n}")) else {
                continue;
            };
            if node.is_null() {
                continue;
            }
            // Null rollup (no checks configured) → "none".
            let state = node
                .pointer("/commits/nodes/0/commit/statusCheckRollup/state")
                .and_then(|s| s.as_str());
            if needs_red_confirm(state) {
                red.push(RedRollupRow {
                    number: *n,
                    head_oid: rollup_node_text(node, "/commits/nodes/0/commit/oid"),
                    state: state.unwrap_or_default().to_string(),
                });
            }
            result.push(PrCiStatus {
                number: *n,
                ci_status: rollup_state_to_ci(state),
            });
        }
    }
    if !red.is_empty() {
        let verdicts =
            gh_confirm_red_rollups(repo_path, hostname_arg.as_deref(), &owner, &name, &red).await;
        // Kept and Unobserved both leave the precomputed icon: a blip here is cosmetic.
        for row in &mut result {
            if let Some(RedVerdict::Confirmed(state)) = verdicts.get(&row.number) {
                row.ci_status = rollup_state_to_ci(Some(state));
            }
        }
    }
    ci_list_outcome(result, succeeded, last_failure)
}

/// Whether a precomputed rollup enum gets the red-row confirm fetch: a failing row
/// other than ERROR, so healthy rows never pay for it. ERROR is always kept as-is:
/// [`github_rollup_state`] never yields it, so its gate could never pass.
fn needs_red_confirm(state: Option<&str>) -> bool {
    rollup_state_to_ci(state) == "failing"
        && !state.is_some_and(|s| s.trim().eq_ignore_ascii_case("ERROR"))
}

/// A row whose precomputed enum read red, pinned to the head that enum describes.
struct RedRollupRow {
    number: u64,
    head_oid: String,
    state: String,
}

/// Per-request PR cap for the confirm fetch. Each PR expands up to 100 contexts: a
/// 50-PR page of the same contexts selection failed live on nodejs/node where a
/// 10-PR page answered (measured 2026-09).
const RED_CONFIRM_CHUNK: usize = 10;

/// The head contexts of each listed PR, aliased `p{n}`. Numbers are digits by type;
/// owner/name ride as GraphQL variables.
fn red_rollup_confirm_query(numbers: &[u64]) -> String {
    let aliases: String = numbers
        .iter()
        .map(|n| {
            format!(
                "p{n}: pullRequest(number:{n}){{ commits(last:1){{ nodes{{ commit{{ oid statusCheckRollup{{ state contexts(first:100){{ totalCount nodes{{ __typename ... on CheckRun{{ name startedAt status conclusion completedAt checkSuite{{ workflowRun{{ event workflow{{ name }} }} }} }} ... on StatusContext{{ state context }} }} }} }} }} }} }} }} "
            )
        })
        .collect();
    format!("query($owner:String!,$name:String!){{ repository(owner:$owner,name:$name){{ {aliases}}} }}")
}

/// The [`RedVerdict`] for each red row; a failed chunk reads `Unobserved` for its rows,
/// so no row ever loses its precomputed enum. No cross-call memo, unlike the
/// panel's events: a fixing re-run moves neither the head oid nor the
/// precomputed FAILURE, so no key available here would observe the fix. Cost
/// is bounded by the red rows and the callers' refetch cadence. Chunks run
/// concurrently under the panel's 30s `GH_TIMEOUT`, so a hung confirm holds the
/// caller's answer back by about one timeout, however many chunks there are.
async fn gh_confirm_red_rollups(
    repo_path: &str,
    hostname: Option<&str>,
    owner: &str,
    name: &str,
    red: &[RedRollupRow],
) -> std::collections::HashMap<u64, RedVerdict> {
    let owner_arg = format!("owner={owner}");
    let name_arg = format!("name={name}");
    let chunks = crate::forge::futures_join_all(red.chunks(RED_CONFIRM_CHUNK).map(|chunk| {
        let (owner_arg, name_arg) = (owner_arg.as_str(), name_arg.as_str());
        async move {
            let numbers: Vec<u64> = chunk.iter().map(|r| r.number).collect();
            let query_arg = format!("query={}", red_rollup_confirm_query(&numbers));
            let mut args: Vec<&str> = vec!["api", "graphql"];
            if let Some(h) = hostname {
                args.push("--hostname");
                args.push(h);
            }
            args.extend(["-f", query_arg.as_str(), "-f", owner_arg, "-f", name_arg]);
            let repo_obj = match run_gh_raw(Some(repo_path), &args, GH_TIMEOUT).await {
                Ok(out) if out.code == 0 => {
                    serde_json::from_str::<serde_json::Value>(&out.stdout_lossy())
                        .ok()
                        .and_then(|v| v.pointer("/data/repository").cloned())
                }
                _ => None,
            };
            chunk
                .iter()
                .map(|row| {
                    let contexts = repo_obj
                        .as_ref()
                        .and_then(|r| r.get(format!("p{}", row.number)))
                        .and_then(parse_red_rollup_contexts);
                    let verdict = confirm_red_rollup(&row.state, &row.head_oid, contexts);
                    (row.number, verdict)
                })
                .collect::<Vec<_>>()
        }
    }))
    .await;
    chunks.into_iter().flatten().collect()
}

/// One PR's head contexts from [`red_rollup_confirm_query`], with the rollup enum GitHub
/// computed over them in the same answer.
struct RedRollupContexts {
    head_oid: String,
    state: String,
    total: u64,
    checks: Vec<RawCheck>,
    events: Vec<CheckRunEvent>,
}

/// A `p{n}` alias of a confirm answer, or `None` when any part of it is missing.
fn parse_red_rollup_contexts(node: &serde_json::Value) -> Option<RedRollupContexts> {
    let commit = node.pointer("/commits/nodes/0/commit")?;
    let rollup = commit.get("statusCheckRollup")?;
    let contexts = rollup.get("contexts")?;
    let nodes = contexts.get("nodes")?.as_array()?;
    Some(RedRollupContexts {
        head_oid: commit.get("oid")?.as_str()?.to_string(),
        state: rollup.get("state")?.as_str()?.to_string(),
        total: contexts.get("totalCount")?.as_u64()?,
        checks: nodes.iter().map(rollup_node_check).collect(),
        events: check_run_events_of(nodes),
    })
}

/// A rollup context node in the collapse kernel's row shape. A StatusContext gets no
/// start, so the kernel never keys it: statuses aren't check runs and are always kept.
fn rollup_node_check(n: &serde_json::Value) -> RawCheck {
    let typename = rollup_node_text(n, "/__typename");
    let check_run_time = |path: &str| {
        (typename == "CheckRun")
            .then(|| rollup_node_text(n, path))
            .filter(|s| real_check_time(s))
    };
    let started_at = check_run_time("/startedAt");
    let completed_at = check_run_time("/completedAt");
    RawCheck {
        name: rollup_node_text(n, "/name"),
        context: rollup_node_text(n, "/context"),
        conclusion: rollup_node_text(n, "/conclusion"),
        state: rollup_node_text(n, "/state"),
        status: rollup_node_text(n, "/status"),
        details_url: None,
        target_url: None,
        started_at,
        completed_at,
        workflow_name: rollup_node_text(n, "/checkSuite/workflowRun/workflow/name"),
        typename,
    }
}

/// One context row's rollup class, in verdict rank order: a genuine failure outranks
/// work still in flight, which outranks a cancelled run.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum RollupClass {
    Success,
    Cancelled,
    Pending,
    Expected,
    Failure,
}

/// The worst class over context rows as a rollup enum, or `None` when any row can't
/// be classified. Modelled on live answers: a timed-out or action-required run and an
/// ERROR status read FAILURE, and skipped or neutral runs pass. `fold_cancelled`
/// reproduces GitHub's own enum, which ranks a cancelled run as FAILURE.
fn rollup_state_over(checks: &[RawCheck], fold_cancelled: bool) -> Option<&'static str> {
    use RollupClass::*;
    let mut worst: Option<RollupClass> = None;
    for c in checks {
        let class = match c.typename.as_str() {
            "CheckRun" => match c.status.to_ascii_uppercase().as_str() {
                "COMPLETED" => match c.conclusion.to_ascii_uppercase().as_str() {
                    "SUCCESS" | "NEUTRAL" | "SKIPPED" => Success,
                    "CANCELLED" if fold_cancelled => Failure,
                    "CANCELLED" => Cancelled,
                    "FAILURE" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => Failure,
                    _ => return None,
                },
                "QUEUED" | "IN_PROGRESS" | "WAITING" | "PENDING" | "REQUESTED" => Pending,
                _ => return None,
            },
            "StatusContext" => match c.state.to_ascii_uppercase().as_str() {
                "SUCCESS" => Success,
                "PENDING" => Pending,
                "EXPECTED" => Expected,
                "FAILURE" | "ERROR" => Failure,
                _ => return None,
            },
            _ => return None,
        };
        worst = worst.max(Some(class));
    }
    worst.map(|class| match class {
        Success => "SUCCESS",
        Cancelled => "CANCELLED",
        Pending => "PENDING",
        Expected => "EXPECTED",
        Failure => "FAILURE",
    })
}

/// GitHub's precomputed rollup enum over context rows — the model the confirm checks
/// against GitHub's own answer before trusting any derivation.
fn github_rollup_state(checks: &[RawCheck]) -> Option<&'static str> {
    rollup_state_over(checks, true)
}

/// The rollup verdict over context rows: GitHub's enum, except that a cancelled run
/// reads CANCELLED below anything still in flight, so only a genuine failure is red.
fn derive_rollup_state(checks: &[RawCheck]) -> Option<&'static str> {
    rollup_state_over(checks, false)
}

/// What a red row's confirm established. Both non-confirmed arms leave the row on its
/// precomputed enum; they differ in whether the next poll could answer otherwise.
#[derive(Debug, PartialEq)]
enum RedVerdict {
    /// The enum of the row's checks collapsed to each one's latest run.
    Confirmed(String),
    /// The gate refuses this head's contexts deterministically, so every retry
    /// repeats the refusal: the precomputed enum is the stable answer.
    Kept,
    /// No answer describing the row's own snapshot (no answer, or one from another
    /// head or rollup state): a retry could answer differently with nothing changed.
    Unobserved,
}

/// A red row's verdict: [`derive_rollup_state`] of its checks collapsed to each one's
/// latest run (superseded relics dropped too), but only once [`github_rollup_state`]
/// reproduces GitHub's own `precomputed` enum over the complete, raw context set of
/// the same head — GitHub's enum counts every row, relics included. A page short of
/// `totalCount` (the panel's join refusal), no contexts, or a model mismatch refuses as
/// `Kept`, so drift in the model degrades to GitHub's verdict.
fn confirm_red_rollup(
    precomputed: &str,
    head_oid: &str,
    contexts: Option<RedRollupContexts>,
) -> RedVerdict {
    let expected = precomputed.trim().to_ascii_uppercase();
    let Some(c) = contexts.filter(|c| {
        !head_oid.is_empty() && c.head_oid == head_oid && c.state.eq_ignore_ascii_case(&expected)
    }) else {
        return RedVerdict::Unobserved;
    };
    let trusted = c.total <= c.checks.len() as u64
        && github_rollup_state(&c.checks) == Some(expected.as_str());
    if !trusted {
        return RedVerdict::Kept;
    }
    let collapsed = collapse_superseded_checks(c.checks, Some(&c.events));
    let latest = drop_superseded_relics(collapsed, &c.events);
    derive_rollup_state(&latest).map_or(RedVerdict::Kept, |s| RedVerdict::Confirmed(s.to_string()))
}

/// Drops each CheckRun cancelled before it started (the collapse keeps it, having no
/// start to order it by) once a row of its name, workflow AND event started at or after
/// its real completion. Events resolve through `runs` on the collapse's (name, workflow,
/// start) join and must agree on one non-empty value: a push run and its pull_request
/// twin are independent, so retiring across them would read a cancelled run green. A
/// relic with no real completion or event stays. Stricter than `superseded()` in
/// checks-rerun.ts, which has no events and errs toward withholding the offer.
fn drop_superseded_relics(checks: Vec<RawCheck>, runs: &[CheckRunEvent]) -> Vec<RawCheck> {
    fn event_of<'a>(runs: &'a [CheckRunEvent], c: &RawCheck) -> Option<&'a str> {
        let mut hits = runs
            .iter()
            .filter(|r| joins_event(r, c))
            .map(|r| r.event.as_str());
        let event = hits.next().filter(|e| !e.is_empty())?;
        hits.all(|e| e == event).then_some(event)
    }
    let superseded = |i: usize, c: &RawCheck| -> bool {
        if c.typename != "CheckRun"
            || c.name.is_empty()
            || !c.conclusion.eq_ignore_ascii_case("CANCELLED")
            || check_started(c).is_some()
        {
            return false;
        }
        let Some(done) = c.completed_at.as_deref().filter(|s| real_check_time(s)) else {
            return false;
        };
        let Some(event) = event_of(runs, c) else {
            return false;
        };
        checks.iter().enumerate().any(|(j, other)| {
            j != i
                && other.name == c.name
                && other.workflow_name == c.workflow_name
                && check_started(other).is_some_and(|s| at_least_as_new(s, done))
                && event_of(runs, other) == Some(event)
        })
    };
    let keep: Vec<bool> = checks
        .iter()
        .enumerate()
        .map(|(i, c)| !superseded(i, c))
        .collect();
    checks
        .into_iter()
        .zip(keep)
        .filter_map(|(c, keep)| keep.then_some(c))
        .collect()
}

// NOTE: an edit without images goes through `gh api` (REST for title/body/base,
// GraphQL mutations for labels): `gh pr edit` on older gh selects the sunset
// Projects-classic `projectCards` field, which the API rejects. The image route,
// `gh pr edit --attach` (`gh_pr_edit_attached`), runs only behind the gh >= 2.99.0
// attach gate (`GH_ATTACH_FLOOR`).

/// The PATCH body for a PR edit: one JSON object of strings. `base` is a member ONLY
/// when retargeting: an absent field leaves the PR's base branch untouched.
fn pr_edit_payload(title: &str, body: &str, base: Option<&str>) -> String {
    let mut payload = serde_json::json!({ "title": title, "body": body });
    if let Some(base) = base {
        payload["base"] = serde_json::Value::from(base);
    }
    payload.to_string()
}

/// Build a failed `gh api` call's message from BOTH streams. `gh api` prints only
/// `gh: <top-level message> (HTTP <code>)` to stderr and leaves the per-field
/// explanation in the response body on stdout, which the stderr-only path discards —
/// a rejected base retarget would read "Validation Failed" with no reason. Details
/// already present in stderr are not repeated; an unreadable body degrades to the
/// stderr-only message.
fn gh_api_error_message(stderr: &str, stdout: &str, code: i32) -> String {
    let trimmed = stderr.trim();
    let mut message = if trimmed.is_empty() {
        format!("gh exited with code {code}")
    } else {
        trimmed.to_string()
    };
    let Ok(body) = serde_json::from_str::<serde_json::Value>(stdout) else {
        return message;
    };
    let details = body
        .get("errors")
        .and_then(|e| e.as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    for detail in details
        .iter()
        .filter_map(|e| e.get("message").and_then(|m| m.as_str()))
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        if !message.contains(detail) {
            message.push_str(" — ");
            message.push_str(detail);
        }
    }
    message
}

/// A `gh api` WRITE's result: its stdout body on exit 0. Unlike `run_gh`, a failure
/// carries BOTH streams through [`gh_api_error_message`] — these endpoints put the
/// reason for a 422 in the response body, which a stderr-only error discards.
fn gh_api_write_result(out: GhOutput) -> AppResult<String> {
    let stdout = out.stdout_lossy();
    if out.code != 0 {
        return Err(AppError::Gh(gh_api_error_message(
            &out.stderr,
            &stdout,
            out.code,
        )));
    }
    Ok(stdout)
}

/// Run a `gh api` WRITE whose fields ride argv; a timeout is the generic may-have-landed
/// hedge.
async fn run_gh_api_write(repo_path: &str, args: &[&str]) -> AppResult<String> {
    let out = run_gh_raw(Some(repo_path), args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    gh_api_write_result(out)
}

/// `gh api --method <method> <endpoint>` with `payload` as the JSON request body on
/// stdin, run in the repository; the raw output. User text sent this way never rides
/// argv, so its length and line breaks reach the API as written.
pub(crate) async fn run_gh_api_json(
    repo_path: &str,
    method: &str,
    endpoint: &str,
    payload: &str,
) -> AppResult<GhOutput> {
    let args = ["api", "--method", method, endpoint, "--input", "-"];
    let cwd = std::path::Path::new(repo_path);
    run_gh_raw_in_dir(repo_path, cwd, &args, payload, GH_NETWORK_TIMEOUT).await
}

/// [`run_gh_api_json`] read as a write: both streams on failure, and a timeout as the
/// generic may-have-landed hedge, which a caller with a noun re-leads.
pub(crate) async fn run_gh_api_write_json(
    repo_path: &str,
    method: &str,
    endpoint: &str,
    payload: &str,
) -> AppResult<String> {
    let out = run_gh_api_json(repo_path, method, endpoint, payload)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    gh_api_write_result(out)
}

/// Updates a PR's title and body via the REST API, and its base branch when `base`
/// is given. A STACKED PR's base is server-locked (422 "Cannot change the base
/// branch because the pull request is part of a stack.") — that explanation rides
/// `errors[]` in the response body, so this arm reads both streams via
/// [`gh_api_error_message`] rather than `run_gh`'s stderr-only path.
pub async fn gh_pr_edit(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
    base: Option<String>,
) -> AppResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument("a PR title is required".into()));
    }
    // Lens slug into a literal `repos/<slug>/…` path — `gh api` has no `-R` flag.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}");
    let payload = pr_edit_payload(title, &body, base.as_deref());
    let result = run_gh_api_write_json(&repo_path, "PATCH", &endpoint, &payload).await;
    invalidate_stack_memo_after(&slug, &result);
    let landed = crate::forge::LandedWrite::Saved("pull request");
    let result = result.map_err(|e| crate::forge::timed_out_write(e, "GitHub", landed));
    result?;
    Ok(())
}

/// `gh pr edit` argv for an edit carrying images, without the body (the choke point
/// pipes it). The title is sent trimmed, as the REST route sends it; `--base` only when
/// retargeting.
pub(crate) fn pr_edit_attach_args<'a>(
    n: &'a str,
    slug: &'a str,
    title: &'a str,
    base: Option<&'a str>,
    names: &'a [String],
) -> Vec<&'a str> {
    let mut args = vec!["pr", "edit", n, "--repo", slug, "--title", title.trim()];
    if let Some(base) = base {
        args.extend(["--base", base]);
    }
    args.extend(attach_tail(names));
    args
}

/// Updates a PR's title, body and (when given) base with `gh pr edit --attach`, run in
/// the staging folder. gh drops the typed body when the first upload fails while still
/// saving the title and base, so the outcome comes from [`settle_attached_edit`].
pub async fn gh_pr_edit_attached(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
    base: Option<String>,
    staged: StagedRefs,
) -> AppResult<EditOutcome> {
    if title.trim().is_empty() {
        return Err(AppError::InvalidArgument("a PR title is required".into()));
    }
    // The base reaches argv on this route, where REST sends it as a field.
    if let Some(base) = &base {
        validate_branch(base)?;
    }
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let n = number.to_string();
    let args = pr_edit_attach_args(&n, &slug, &title, base.as_deref(), &staged.names);
    let result = run_gh_maybe_attached(
        &repo_path,
        &slug,
        &args,
        &body,
        Some(&staged),
        AttachedWrite::PrEdit,
    )
    .await;
    invalidate_stack_memo_after(&slug, &result);
    let out = result?;
    settle_attached_edit(&repo_path, &slug, out, &staged, Readback::Pull(number)).await
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoLabel {
    /// GraphQL node id; needed for the label mutations. May be empty on
    /// labels embedded in `gh pr view` output.
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Hex without the leading '#', as GitHub returns it.
    #[serde(default)]
    pub color: String,
    /// The label's description (its stated purpose), when the source carries one.
    /// Threaded into the AI PR-description prompt so the model can judge a label
    /// by what it's for, not just its name.
    #[serde(default)]
    pub description: Option<String>,
}

/// GraphQL node ids and owner/repo names are embedded into query strings;
/// restrict them to their known-safe alphabets so quoting can't be escaped.
pub(crate) fn validate_graphql_embed(value: &str, what: &str) -> AppResult<()> {
    let ok = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '=' | '+' | '/'));
    if ok {
        Ok(())
    } else {
        Err(AppError::InvalidArgument(format!(
            "invalid {what}: {value}"
        )))
    }
}

/// The repository's labels with their GraphQL node ids, for the PR label
/// picker. (`gh label list --json id` returns empty ids on older gh.)
pub async fn gh_repo_labels(repo_path: String, lens: Option<String>) -> AppResult<Vec<RepoLabel>> {
    // Resolve the lens slug: an unpinned `gh repo view` on a fork with an `upstream`
    // remote auto-resolves to the PARENT, so the origin picker would show the
    // upstream's labels. `gh_lens_slug` returns "owner/repo".
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let Some((owner, name)) = slug.split_once('/') else {
        return Err(AppError::Gh(
            "could not determine the repository owner".into(),
        ));
    };
    validate_graphql_embed(owner, "repository owner")?;
    validate_graphql_embed(name, "repository name")?;

    let query = format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ labels(first:100){{ nodes{{ id name color description }} }} }} }}"#
    );
    let out = run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the labels",
            format!("could not parse the label query: {e}"),
        )
    })?;
    let nodes = value
        .pointer("/data/repository/labels/nodes")
        .cloned()
        .unwrap_or_else(|| serde_json::Value::Array(vec![]));
    serde_json::from_value(nodes).map_err(|e| {
        gh_unreadable(
            "the labels",
            format!("could not parse the label query: {e}"),
        )
    })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhBranchProtection {
    pub pattern: String,
    pub allows_deletions: bool,
    pub allows_force_pushes: bool,
    pub requires_linear_history: bool,
    pub requires_approving_reviews: bool,
}

/// The repo's GitHub branch protection rules (classic, pattern-based), for
/// importing into GitDesktop's own branch rules. Read-only — never writes to
/// GitHub. Reading protection settings needs repo-admin access, so a
/// non-admin viewer simply gets an empty list.
#[tauri::command]
pub async fn gh_branch_protections(repo_path: String) -> AppResult<Vec<GhBranchProtection>> {
    // Pin the origin slug: an unpinned `gh repo view` on a fork with an
    // `upstream` remote auto-resolves to the PARENT, so it would import the
    // upstream's branch protections. `gh_origin_slug` returns "owner/repo".
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let Some((owner, name)) = slug.split_once('/') else {
        return Err(AppError::Gh(
            "could not determine the repository owner".into(),
        ));
    };
    validate_graphql_embed(owner, "repository owner")?;
    validate_graphql_embed(name, "repository name")?;

    let query = format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ branchProtectionRules(first:100){{ nodes{{ pattern allowsDeletions allowsForcePushes requiresLinearHistory requiresApprovingReviews }} }} }} }}"#
    );
    let out = run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the branch protection rules",
            format!("could not parse the protection query: {e}"),
        )
    })?;
    let nodes = value
        .pointer("/data/repository/branchProtectionRules/nodes")
        .cloned()
        .unwrap_or_else(|| serde_json::Value::Array(vec![]));
    serde_json::from_value(nodes).map_err(|e| {
        gh_unreadable(
            "the branch protection rules",
            format!("could not parse the protection query: {e}"),
        )
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrPollInfo {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub is_draft: bool,
    pub author: String,
    pub review_decision: String,
    /// Rollup of the head commit's checks: SUCCESS/FAILURE/ERROR/PENDING/EXPECTED/"", or
    /// CANCELLED when the confirm finds cancelled runs and nothing failed or still
    /// in flight.
    pub checks_state: String,
    /// True when `checks_state` is a red enum this poll could not confirm (the confirm
    /// answer never described this snapshot), so it may flip back next poll: the
    /// poller holds its previous state for up to `MAX_UNCONFIRMED_POLLS` polls
    /// (pr-poll-baseline.ts) rather than notifying. GitHub only.
    pub checks_unconfirmed: bool,
    /// Head commit SHA — lets the poll detect when a PR receives new commits
    /// (drives pr-sync auto re-review for remote PRs, incl. non-local heads).
    pub head_sha: String,
    /// Count of conversation comments — a rise between polls signals a new
    /// comment on the PR. GitHub only; 0 for GitLab/Bitbucket.
    pub comment_count: u64,
    /// Login of the most recent conversation comment's author — lets the poller
    /// suppress a "new comment" notification for your OWN comment on your own PR
    /// (the count alone can't tell whose it is). GitHub only; "" elsewhere.
    pub last_comment_author: String,
    /// Count of submitted reviews — a rise WITHOUT a `review_decision` change to
    /// approved/changes-requested signals a plain "commented" review. GitHub
    /// only; 0 for GitLab/Bitbucket.
    pub review_count: u64,
    /// Login of the most recent review's author — same self-suppression as
    /// `last_comment_author`. GitHub only; "" elsewhere.
    pub last_review_author: String,
    /// Node id of the most recent review — the SAME `PRR_` id the detail view's
    /// review rows carry, so a review notification can land on that row. GitHub
    /// only; "" elsewhere.
    pub last_review_id: String,
    /// Logins currently requested to review this PR — the poller notifies you
    /// when you newly appear here. GitHub only; empty for GitLab/Bitbucket.
    pub review_requests: Vec<String>,
    /// Head branch name — lets per-action branch conditions match on remote PRs.
    /// "" when the provider can't supply it.
    pub head_ref_name: String,
    /// Base/target branch name — same per-action branch matching.
    /// "" when the provider can't supply it.
    pub base_ref_name: String,
    /// ISO-8601 timestamp of when the PR was opened — drives the missed-open
    /// catch-up's recency window on the frontend. Populated by all three
    /// providers (GitHub `createdAt`, GitLab `created_at`, Bitbucket
    /// `created_on`); "" when the source didn't supply it (frontend fails closed).
    pub created_at: String,
}

/// The poller's projection. Separate from its caller so a test can assert what
/// it asks for: every `PrPollInfo` field the frontend keys a notification on has
/// to be selected here, and a silently dropped selection reads as "no event".
/// Both embeds are validated by the caller before they reach this.
fn pr_poll_query(owner: &str, name: &str) -> String {
    format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ pullRequests(first:30, states:[OPEN, CLOSED, MERGED], orderBy:{{field:UPDATED_AT, direction:DESC}}){{ nodes{{ number title url state isDraft createdAt headRefName baseRefName author{{login}} reviewDecision comments(last:1){{ totalCount nodes{{ author{{ login }} }} }} reviews(last:1){{ totalCount nodes{{ id author{{ login }} }} }} reviewRequests(first:20){{ nodes{{ requestedReviewer{{ ... on User{{ login }} }} }} }} commits(last:1){{ nodes{{ commit{{ oid statusCheckRollup{{ state }} }} }} }} }} }} }} }}"#
    )
}

/// Lightweight snapshot of the repo's recently-updated PRs for the
/// notification poller — one GraphQL round trip including the check rollup
/// (reliable on old gh, unlike `pr list --json statusCheckRollup`), plus the red-row
/// confirm (`gh_confirm_red_rollups`) so a re-run fixing a failure reads SUCCESS.
pub async fn gh_pr_poll(repo_path: String) -> AppResult<Vec<PrPollInfo>> {
    // Pin the origin slug: an unpinned `gh repo view` on a fork with an `upstream`
    // remote auto-resolves to the PARENT, so PR notifications + background pr-sync
    // would poll the upstream's PRs. Pinned, the poller reads the fork's own PRs.
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let Some((owner, name)) = slug.split_once('/') else {
        return Err(AppError::Gh(
            "could not determine the repository owner".into(),
        ));
    };
    validate_graphql_embed(owner, "repository owner")?;
    validate_graphql_embed(name, "repository name")?;

    let query = pr_poll_query(owner, name);
    let out = run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("pull requests", format!("could not parse the PR poll: {e}")))?;
    let nodes = value
        .pointer("/data/repository/pullRequests/nodes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let str_at = |v: &serde_json::Value, p: &str| {
        v.pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut prs: Vec<PrPollInfo> = nodes
        .iter()
        .map(|n| PrPollInfo {
            number: n.pointer("/number").and_then(|x| x.as_u64()).unwrap_or(0),
            title: str_at(n, "/title"),
            url: str_at(n, "/url"),
            state: str_at(n, "/state"),
            is_draft: n
                .pointer("/isDraft")
                .and_then(|x| x.as_bool())
                .unwrap_or(false),
            author: str_at(n, "/author/login"),
            review_decision: str_at(n, "/reviewDecision"),
            checks_state: str_at(n, "/commits/nodes/0/commit/statusCheckRollup/state"),
            checks_unconfirmed: false,
            head_sha: str_at(n, "/commits/nodes/0/commit/oid"),
            comment_count: n
                .pointer("/comments/totalCount")
                .and_then(|x| x.as_u64())
                .unwrap_or(0),
            last_comment_author: str_at(n, "/comments/nodes/0/author/login"),
            review_count: n
                .pointer("/reviews/totalCount")
                .and_then(|x| x.as_u64())
                .unwrap_or(0),
            last_review_author: str_at(n, "/reviews/nodes/0/author/login"),
            last_review_id: str_at(n, "/reviews/nodes/0/id"),
            review_requests: n
                .pointer("/reviewRequests/nodes")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|rr| {
                            rr.pointer("/requestedReviewer/login")
                                .and_then(|l| l.as_str())
                                .map(String::from)
                        })
                        .collect()
                })
                .unwrap_or_default(),
            head_ref_name: str_at(n, "/headRefName"),
            base_ref_name: str_at(n, "/baseRefName"),
            created_at: str_at(n, "/createdAt"),
        })
        .filter(|p| p.number > 0)
        .collect();
    let red: Vec<RedRollupRow> = prs
        .iter()
        .filter(|p| needs_red_confirm(Some(&p.checks_state)))
        .map(|p| RedRollupRow {
            number: p.number,
            head_oid: p.head_sha.clone(),
            state: p.checks_state.clone(),
        })
        .collect();
    if !red.is_empty() {
        let mut verdicts = gh_confirm_red_rollups(&repo_path, None, owner, name, &red).await;
        for pr in &mut prs {
            if let Some(verdict) = verdicts.remove(&pr.number) {
                apply_red_verdict(pr, verdict);
            }
        }
    }
    Ok(prs)
}

/// Lands a red row's confirm on its poll row. Only `Unobserved` is flagged: a `Kept`
/// refusal repeats every poll, so its precomputed enum is as stable as a confirmed one.
fn apply_red_verdict(pr: &mut PrPollInfo, verdict: RedVerdict) {
    match verdict {
        RedVerdict::Confirmed(state) => pr.checks_state = state,
        RedVerdict::Kept => {}
        RedVerdict::Unobserved => pr.checks_unconfirmed = true,
    }
}

/// Where one PR's head branch lives.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrHeadRef {
    pub head_ref_name: String,
    /// "owner/name" of the PR's HEAD repository — lets a consumer tell a
    /// same-repo branch from a fork's identically-named branch. `""` when the
    /// provider can't supply it (GitHub nulls `headRepository` once the head
    /// fork is deleted).
    pub head_repo_full_name: String,
}

/// One PR's head projection, addressed BY NUMBER rather than read out of
/// [`pr_poll_query`]'s 30-PR window — a PR older than that window is invisible
/// to the poll, and this answer has to hold for any PR the user can name.
/// Separate from its caller so a test can assert what it asks for.
fn pr_head_ref_query(owner: &str, name: &str, number: u64) -> String {
    // `number` is a u64 — digits only, so it embeds without a validator; the
    // owner/name embeds are validated by the caller.
    format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ pullRequest(number:{number}){{ headRefName headRepository{{ nameWithOwner }} }} }} }}"#
    )
}

/// Read the head projection out of the GraphQL envelope. Every absence — a null
/// `headRepository`, a PR GitHub didn't return at all — maps to `""` rather than
/// an error: the caller's question is "which repo is this branch on", and
/// "unknown" is a usable answer where a failed call is not.
fn pr_head_ref_from_value(value: &serde_json::Value) -> PrHeadRef {
    let str_at = |p: &str| {
        value
            .pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    PrHeadRef {
        head_ref_name: str_at("/data/repository/pullRequest/headRefName"),
        head_repo_full_name: str_at("/data/repository/pullRequest/headRepository/nameWithOwner"),
    }
}

/// The head branch of ONE pull request, plus the repo that branch lives in.
///
/// Pins the slug of the `lens` remote (origin by default) like [`gh_pr_poll`]: an
/// unpinned `gh repo view` on a fork with an `upstream` remote auto-resolves to the
/// PARENT, which would answer for the upstream's PR of the same number. A lens other
/// than `origin`/`upstream` refuses before any spawn.
///
/// Not a command: the frontend reaches this through `forge_pr_head_ref`, which
/// dispatches on the item's provider — a My work row can name any repo.
pub async fn gh_pr_head_ref(
    repo_path: String,
    number: u64,
    lens: Option<&str>,
) -> AppResult<PrHeadRef> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens).await?;
    let Some((owner, name)) = slug.split_once('/') else {
        return Err(AppError::Gh(
            "could not determine the repository owner".into(),
        ));
    };
    validate_graphql_embed(owner, "repository owner")?;
    validate_graphql_embed(name, "repository name")?;

    let query = pr_head_ref_query(owner, name, number);
    let out = run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request's head branch",
            format!("could not parse the PR head ref: {e}"),
        )
    })?;
    Ok(pr_head_ref_from_value(&value))
}

/// Adds/removes labels on a PR via GraphQL mutations. `labelable_id` is the
/// PR's GraphQL node id; the label ids come from `gh_repo_labels`.
pub async fn gh_pr_edit_labels(
    repo_path: String,
    labelable_id: String,
    add_ids: Vec<String>,
    remove_ids: Vec<String>,
) -> AppResult<()> {
    if add_ids.is_empty() && remove_ids.is_empty() {
        return Ok(());
    }
    validate_graphql_embed(&labelable_id, "PR id")?;
    for id in add_ids.iter().chain(remove_ids.iter()) {
        validate_graphql_embed(id, "label id")?;
    }

    let quote_list = |ids: &[String]| {
        ids.iter()
            .map(|i| format!(r#""{i}""#))
            .collect::<Vec<_>>()
            .join(",")
    };
    let mut parts = Vec::new();
    if !add_ids.is_empty() {
        parts.push(format!(
            r#"a: addLabelsToLabelable(input:{{labelableId:"{labelable_id}", labelIds:[{}]}}){{ clientMutationId }}"#,
            quote_list(&add_ids)
        ));
    }
    if !remove_ids.is_empty() {
        parts.push(format!(
            r#"r: removeLabelsFromLabelable(input:{{labelableId:"{labelable_id}", labelIds:[{}]}}){{ clientMutationId }}"#,
            quote_list(&remove_ids)
        ));
    }
    let query = format!("mutation{{ {} }}", parts.join(" "));
    run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

// --- gh pr view: deserialize gh's JSON, then map to a clean frontend shape ---

#[derive(Deserialize)]
struct RawLogin {
    #[serde(default)]
    login: String,
}

/// One entry of `gh pr view --json reviewRequests` — a *pending* requested
/// reviewer. Each is a `User`, a `Bot` (e.g. Copilot), or a `Team`, disambiguated
/// by `__typename`; we keep Users and Bots (both carry a `login`), teams have none.
///
/// gh only added the `...on Bot` arm to its internal query in v2.94.0, so on older
/// gh a Copilot request arrives with an empty `login` — requiring a non-empty
/// login below degrades those to no chip, no error.
#[derive(Deserialize)]
struct RawReviewRequest {
    #[serde(rename = "__typename", default)]
    typename: String,
    #[serde(default)]
    login: String,
}

#[derive(Deserialize)]
struct RawCommitAuthor {
    #[serde(default)]
    name: String,
    #[serde(default)]
    login: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCommit {
    #[serde(default)]
    oid: String,
    #[serde(default)]
    message_headline: String,
    #[serde(default)]
    message_body: String,
    #[serde(default)]
    authored_date: String,
    #[serde(default)]
    authors: Vec<RawCommitAuthor>,
}

#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    path: String,
    #[serde(default)]
    additions: u32,
    #[serde(default)]
    deletions: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReview {
    #[serde(default)]
    id: String,
    author: Option<RawLogin>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    body: String,
    /// A PENDING review has no submit time; gh ≥2.94 spells that as literal JSON
    /// `null` and `#[serde(default)]` only fills an ABSENT key, so an explicit
    /// `null` needs `Option` or the whole `gh pr view` document fails to parse.
    #[serde(default)]
    submitted_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawComment {
    #[serde(default)]
    id: String,
    author: Option<RawLogin>,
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

/// statusCheckRollup is a union of CheckRun (name/conclusion/detailsUrl) and
/// StatusContext (context/state/targetUrl); accept any of the keys and normalize
/// below. `details_url`/`target_url` are the two arms' link fields (whichever is
/// present wins); `started_at` arrives on both arms (`gh` aliases a StatusContext's
/// creation time onto it), while `completed_at` is CheckRun-only.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCheck {
    #[serde(default)]
    name: String,
    #[serde(default)]
    context: String,
    #[serde(default)]
    conclusion: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    status: String,
    /// CheckRun link.
    #[serde(default)]
    details_url: Option<String>,
    /// StatusContext link.
    #[serde(default)]
    target_url: Option<String>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    completed_at: Option<String>,
    /// `CheckRun` or `StatusContext`. Deserialize-only: it feeds the superseded-run
    /// collapse and never reaches `PrCheckOut`.
    #[serde(default, rename = "__typename", deserialize_with = "null_to_default")]
    typename: String,
    /// The Actions workflow a CheckRun belongs to; "" for a third-party check run,
    /// and absent on a gh too old to export it (which leaves the row uncollapsed).
    /// Keys the collapse, and reaches `PrCheckOut::workflow` when non-empty.
    #[serde(default, rename = "workflowName", deserialize_with = "null_to_default")]
    workflow_name: String,
}

/// Extract `(run_id, job_id)` from a GitHub Actions check details URL of the form
/// `https://<host>/<owner>/<repo>/actions/runs/<runId>/job/<jobId>` (the job
/// segment is optional). Ids are kept as **strings** — GitHub run/job ids exceed
/// the JS safe-integer range, so they must never be parsed to a number. Any URL
/// that isn't an Actions run URL (Vercel, Netlify, empty, absent) yields
/// `(None, None)`.
fn parse_actions_run_job(url: &str) -> (Option<String>, Option<String>) {
    // Substring scan (no regex dep).
    let Some(rest) = url.split_once("/actions/runs/").map(|(_, r)| r) else {
        return (None, None);
    };
    let run_id: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if run_id.is_empty() {
        return (None, None);
    }
    let after_run = &rest[run_id.len()..];
    let job_id = after_run.strip_prefix("/job/").map(|j| {
        j.chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
    });
    // An empty job capture (e.g. ".../job/") is not a real id.
    let job_id = job_id.filter(|j| !j.is_empty());
    (Some(run_id), job_id)
}

/// Whether a timestamp is a real time. gh ≥2.94 emits a null GraphQL timestamp as
/// literal JSON `null` (the deserializers take `Option` for those fields); older gh
/// spelled it as Go's zero value (`"0001-01-01T00:00:00Z"`), so a still-running check
/// "has" a `completedAt` unless that sentinel is dropped along with "".
fn real_check_time(s: &str) -> bool {
    !s.is_empty() && !s.starts_with("0001-01-01")
}

/// A `gh pr view` date, cleared to `""` when absent or the Go-zero sentinel (see
/// `real_check_time`) so the frontend's `date &&` guards skip it.
fn real_time_or_empty(s: String) -> String {
    if real_check_time(&s) {
        s
    } else {
        String::new()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPr {
    /// GraphQL node id, used by the label mutations.
    #[serde(default)]
    id: String,
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    author: Option<RawLogin>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    head_ref_name: String,
    /// The head commit, straight from the PR. Deserialize-only: it pins the checks'
    /// event data to this head, where the commit list can stop short of it.
    #[serde(default, deserialize_with = "null_to_default")]
    head_ref_oid: String,
    /// The pull request's stored base commit (`baseRefOid`), not the live base tip;
    /// empty from a gh older than 2.63.0, which reads the view without it.
    #[serde(default, deserialize_with = "null_to_default")]
    base_ref_oid: String,
    #[serde(default)]
    additions: u32,
    #[serde(default)]
    deletions: u32,
    #[serde(default)]
    url: String,
    #[serde(default)]
    commits: Vec<RawCommit>,
    #[serde(default)]
    files: Vec<RawFile>,
    #[serde(default)]
    reviews: Vec<RawReview>,
    #[serde(default)]
    comments: Vec<RawComment>,
    #[serde(default)]
    status_check_rollup: Vec<RawCheck>,
    #[serde(default)]
    labels: Vec<RepoLabel>,
    #[serde(default)]
    assignees: Vec<RawLogin>,
    #[serde(default)]
    review_requests: Vec<RawReviewRequest>,
    /// GraphQL `MergeableState` — exactly one of MERGEABLE / CONFLICTING / UNKNOWN
    /// (UNKNOWN = GitHub is still computing; the read itself primes it). Both
    /// mergeability scalars ride the SHARED view projection, so a `null` must
    /// degrade to "" rather than fail the parse and blank the whole detail view.
    #[serde(default, deserialize_with = "null_to_default")]
    mergeable: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_state_status: String,
    #[serde(default, deserialize_with = "null_to_default")]
    is_cross_repository: bool,
    /// GitHub's own answer to "may the base repo's maintainers push to this fork
    /// head" — absent (`None`) on any provider or projection that doesn't supply
    /// it, which the frontend must not read as a denial.
    #[serde(default)]
    maintainer_can_modify: Option<bool>,
    /// `HeadOwner`, never `RawLogin`: a `{"login":null}` must not fail this one parse.
    #[serde(default)]
    head_repository_owner: Option<HeadOwner>,
}

/// Whether a merge/pull request can currently merge, provider-neutral. `state` is
/// one of `"conflicting" | "mergeable" | "checking" | "unavailable"`; `detail` is
/// the provider's own why-string, kept raw so the UI can show it verbatim without
/// this layer inventing a reason.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrMergeability {
    pub state: String,
    /// GitHub `mergeStateStatus`, GitLab `detailed_merge_status`/`merge_error`.
    /// `None` on Bitbucket and whenever the provider supplied nothing.
    pub detail: Option<String>,
}

impl PrMergeability {
    /// The honest "this provider can't tell us" value — Bitbucket Cloud's PR shape
    /// carries no mergeability field at all.
    pub fn unavailable() -> Self {
        PrMergeability {
            state: "unavailable".to_string(),
            detail: None,
        }
    }
}

/// Map a GitHub PR's `state` + `mergeable` + `mergeStateStatus` onto the neutral
/// shape. A non-OPEN PR has no live mergeability, and anything outside
/// MERGEABLE/CONFLICTING (i.e. UNKNOWN) means GitHub is still computing — never a
/// false "mergeable".
pub(crate) fn map_gh_mergeability(
    state: &str,
    mergeable: &str,
    merge_state_status: &str,
) -> PrMergeability {
    let detail = (!merge_state_status.is_empty()).then(|| merge_state_status.to_string());
    if !state.eq_ignore_ascii_case("OPEN") {
        // No detail: "unavailable" means there is no server truth to be had, so a
        // leftover `mergeStateStatus` would describe a state that no longer applies
        // (GitHub keeps reporting the last one on a merged PR).
        return PrMergeability {
            state: "unavailable".to_string(),
            detail: None,
        };
    }
    let state = match mergeable {
        "CONFLICTING" => "conflicting",
        "MERGEABLE" => "mergeable",
        _ => "checking",
    };
    PrMergeability {
        state: state.to_string(),
        detail,
    }
}

/// One row of a narrow mergeability projection, shared by the single-PR and the
/// list read (each ignores the fields its own `--json` didn't ask for). Every
/// scalar tolerates an explicit `null`, like [`RawPr`]'s.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhMergeabilityRow {
    #[serde(default, deserialize_with = "null_to_default")]
    number: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    mergeable: String,
    #[serde(default, deserialize_with = "null_to_default")]
    merge_state_status: String,
    #[serde(default, deserialize_with = "null_to_default")]
    state: String,
}

/// The narrow mergeability read for ONE PR — deliberately its own `gh pr view`
/// projection rather than the heavy `PR_VIEW_FIELDS` one, because the frontend
/// re-polls this while GitHub reports UNKNOWN.
pub async fn gh_pr_mergeability(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<PrMergeability> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let out = run_gh(
        Some(repo_path),
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            &slug,
            "--json",
            "mergeable,mergeStateStatus,state",
        ],
        GH_TIMEOUT,
    )
    .await?;
    let row: GhMergeabilityRow = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request",
            format!("could not parse gh pr view: {e}"),
        )
    })?;
    Ok(map_gh_mergeability(
        &row.state,
        &row.mergeable,
        &row.merge_state_status,
    ))
}

/// Mergeability for a whole PR-list page, keyed by number. Its own `gh pr list`
/// call by design: adding `mergeable` to [`PR_LIST_FIELDS`] measured 3–5s of extra
/// latency on large repos, so the list never waits on it.
///
/// A non-empty `filter` re-runs the LIST's search rather than the unfiltered page:
/// the unfiltered page's first rows can miss every filtered row, which would leave
/// the on-screen PRs with no chip at all.
pub async fn gh_pr_list_mergeability(
    repo_path: &str,
    state: &str,
    limit: Option<u32>,
    lens: Option<&str>,
    filter: Option<&crate::forge::model::RemoteListFilter>,
) -> AppResult<std::collections::HashMap<u64, String>> {
    const FIELDS: &str = "number,mergeable,state";
    // Only "open" reaches any provider — `forge_pr_list_mergeability` short-circuits
    // every other filter to an empty map, because a closed/merged row has no live
    // mergeability to report.
    debug_assert_eq!(state, "open", "only the open filter reaches the providers");
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    if let Some(q) = crate::github::pr_search::search_query(&slug, true, state, filter)? {
        return crate::github::pr_search::filtered_mergeability(repo_path, &q, limit).await;
    }
    let mut args: Vec<&str> = vec![
        "pr", "list", "--repo", &slug, "--state", "open", "--json", FIELDS,
    ];
    // gh's accepted range is 1..=1000 (`--limit 0` errors), mirroring `gh_pr_list`.
    let limit_str;
    if let Some(n) = limit {
        limit_str = n.clamp(1, 1000).to_string();
        args.push("--limit");
        args.push(&limit_str);
    }
    let out = run_gh(Some(repo_path), &args, GH_TIMEOUT).await?;
    let rows: Vec<GhMergeabilityRow> = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("pull requests", format!("could not parse gh pr list: {e}")))?;
    Ok(rows
        .into_iter()
        .map(|r| {
            (
                r.number,
                map_gh_mergeability(&r.state, &r.mergeable, "").state,
            )
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCommitOut {
    pub oid: String,
    pub headline: String,
    /// The commit message body (everything after the headline), empty when the
    /// commit has no body. GitHub carries it as `messageBody`; GitLab/Bitbucket
    /// derive it by stripping the title line from the full message.
    pub message_body: String,
    pub date: String,
    pub author: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFileOut {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrThreadOut {
    pub author: String,
    /// The comment author's avatar URL when the provider supplies one
    /// (GitLab/Bitbucket). Empty for GitHub, where it's login-derived on the
    /// frontend (`<host>/<login>.png`).
    pub author_avatar_url: String,
    pub state: String,
    pub body: String,
    pub date: String,
    /// GraphQL node id — set for conversation comments; for reviews (GitHub
    /// only) this carries the review's `PRR_…` node id. GitLab/Bitbucket emit
    /// no review entries, so it stays empty there.
    pub id: String,
    /// Permalink to the comment on GitHub ("" for reviews) — for "Copy link".
    pub url: String,
    /// Whether the signed-in user wrote it — drives the edit affordance.
    pub viewer_did_author: bool,
    /// Whether the comment is hidden (minimized), and GitHub's reason for it.
    pub is_minimized: bool,
    pub minimized_reason: String,
    /// The owning review's node id (GitHub `PRR_…`) when this row is a
    /// review-thread comment — populated per thread-comment from its own
    /// `pullRequestReview`. Empty for review/conversation rows and for the
    /// providers that don't model reviews (GitLab/Bitbucket). Lets the frontend
    /// tie GitHub's empty reply-wrapper reviews back to the thread they wrap.
    pub review_id: String,
}

/// A bounded review-thread read; consumers must not infer completeness from row count.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThreadsOut {
    pub threads: Vec<ReviewThreadOut>,
    pub threads_truncated: bool,
}

/// One file:line-anchored review thread, provider-neutral. GitHub: a GraphQL
/// PullRequestReviewThread; GitLab: an MR diff-note discussion; Bitbucket: an
/// inline comment and its reply chain.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThreadOut {
    /// Provider thread id: GitHub reviewThread node id; GitLab discussion id;
    /// Bitbucket root comment id (stringified — u64 ids must not cross IPC as numbers).
    pub id: String,
    pub path: String,
    /// 1-based anchored line; 0 = unknown (e.g. outdated GitHub threads with null line).
    pub line: u32,
    /// First line of a multi-line comment range (1-based); 0 = single-line (use `line`).
    pub start_line: u32,
    /// "new" (right side / added lines) or "old" (left side).
    pub side: String,
    pub is_resolved: bool,
    pub is_outdated: bool,
    /// The unified-diff hunk excerpt the thread anchors to (GitHub's `diffHunk`), for
    /// rendering the code context above the comment. Empty when the provider has no
    /// cheap excerpt (GitLab flat API, Bitbucket).
    pub diff_hunk: String,
    /// GraphQL id of the review this thread belongs to (GitHub `PRR_…`, from the
    /// first comment's `pullRequestReview`); "" when unknown or the provider
    /// doesn't model reviews (GitLab/Bitbucket emit no review entries).
    pub review_id: String,
    /// Full reply chain, oldest first, reusing the existing comment shape.
    pub comments: Vec<PrThreadOut>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrCheckOut {
    pub name: String,
    pub status: String,
    /// The check's link: CheckRun `detailsUrl` or StatusContext `targetUrl`,
    /// whichever is present. `None` when neither arm supplied one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details_url: Option<String>,
    /// GitHub Actions run id, parsed from a `.../actions/runs/<runId>/…`
    /// details URL (string — exceeds JS safe-int range). `None` for non-Actions
    /// checks (external CI like Vercel/Netlify, or a StatusContext).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// GitHub Actions job id, parsed from `.../actions/runs/<runId>/job/<jobId>`.
    /// `None` when the details URL has no job segment (or isn't an Actions URL).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    /// When the check began: a CheckRun `startedAt`, or a StatusContext's creation
    /// time, which `gh` aliases onto this same key — so both rollup arms carry one.
    /// `None` once the Go-zero sentinel is filtered (see `real_check_time`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// CheckRun `completedAt`. A StatusContext reports no completion at all, leaving
    /// start time the only key both rollup arms can be ordered by.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// The Actions workflow a CheckRun belongs to; `None` for a StatusContext, a
    /// third-party check run, and every GitLab or Bitbucket row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
}

/// One draft inline comment in a batched review submission, provider-neutral.
/// `side` is `"new"`/`"old"`; `start_line` (a multi-line range) is GitHub-only.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DraftCommentIn {
    pub path: String,
    pub line: u64,
    pub side: String,
    #[serde(default)]
    pub start_line: Option<u64>,
    pub body: String,
}

/// The outcome of a batched review submission. `posted` = inline comments that
/// landed, `total` = comments requested, `verdict_applied` = whether the
/// approve/request-changes verdict was applied (false for a plain comment review).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSubmitOut {
    pub posted: u32,
    pub total: u32,
    pub verdict_applied: bool,
}

/// One comment on a commit, provider-neutral. Whole-commit comments carry no
/// anchor (`path`/`line`/`position` all `None`); anchored ones carry a `path` plus
/// a `line` (new-side line, GitLab/Bitbucket) and/or a `position` (GitHub's
/// diff-position — GitHub anchored comments only).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitCommentOut {
    /// Provider comment id (GitHub/Bitbucket numeric-as-string; GitLab composite
    /// `"discussionId:noteId"`). Large ids must not cross IPC as numbers.
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    /// Whether the signed-in user wrote it — drives the edit/delete affordance.
    pub viewer_did_author: bool,
    /// Anchored file path (`None` = whole-commit comment).
    pub path: Option<String>,
    /// Anchored new-side line (`None` = whole-commit, or a GitHub comment whose
    /// `line` GitHub reported null).
    pub line: Option<u64>,
    /// First line of a multi-line range; `None` = single-line. GitLab only —
    /// GitHub/Bitbucket commit comments have no range concept.
    pub start_line: Option<u64>,
    /// GitHub diff-position (GitHub anchored comments only; `None` elsewhere).
    pub position: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDetails {
    /// GraphQL node id, used by the label mutations.
    pub id: String,
    pub number: u64,
    pub title: String,
    pub body: String,
    pub author: String,
    /// The author's avatar URL when the provider supplies one (GitLab/Bitbucket).
    /// Empty for GitHub, where it's login-derived on the frontend.
    pub author_avatar_url: String,
    pub state: String,
    pub is_draft: bool,
    pub base_ref_name: String,
    pub head_ref_name: String,
    /// GitHub's `headRefOid`, GitLab's MR `sha` (newest commit as fallback),
    /// Bitbucket's newest commit (its PR source hash is abbreviated);
    /// null when none could be read.
    pub head_sha: Option<String>,
    /// The pull request's stored base commit (GitHub's `baseRefOid`, GitLab's
    /// `diff_refs.base_sha`), not the live base tip: an identity for the diff read and
    /// never a merge base to compute with; null where the forge names none (Bitbucket,
    /// or a gh older than 2.63.0).
    pub base_sha: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub url: String,
    pub commits: Vec<PrCommitOut>,
    pub files: Vec<PrFileOut>,
    pub reviews: Vec<PrThreadOut>,
    pub comments: Vec<PrThreadOut>,
    pub checks: Vec<PrCheckOut>,
    pub labels: Vec<RepoLabel>,
    /// Assignees. GitHub and GitLab both fill this — the MR/PR-assignees picker is
    /// wired for both (`implemented.mrAssignees`); Bitbucket PRs have no assignee
    /// concept, so it stays empty there. Carries each user's avatar (GitLab supplies
    /// it; GitHub is login-derived) so chips render a photo without a candidate fetch.
    pub assignees: Vec<crate::forge::model::ForgeUserRef>,
    /// The reviewer list. All three providers fill this when `implemented.mr_reviewers`
    /// is true; the id is the provider's stable handle (GitHub login, GitLab username,
    /// Bitbucket the braced account uuid), the label the display name.
    pub reviewers: Vec<crate::forge::model::ForgeUserRef>,
    /// Reviewers who have submitted a verdict, supplied by the backend for providers
    /// that don't populate `reviews` (GitLab approvals, Bitbucket participant states).
    /// GitHub derives its completed reviewers on the frontend from `reviews`, so it
    /// leaves this empty.
    pub completed_reviewers: Vec<crate::forge::model::CompletedReviewerOut>,
    /// Whether the repository the PR lives in (its base/parent repo, not origin on a
    /// fork) allows the merge-commit method. GitHub only, best-effort — `None` means
    /// unknown (fetch failed, or GitLab/Bitbucket). The merge-method picker pre-gates
    /// on `false`; `None` never gates (the raw server error on merge is the fallback).
    pub merge_commit_allowed: Option<bool>,
    /// Whether the repository allows the squash-merge method. See `merge_commit_allowed`.
    pub squash_merge_allowed: Option<bool>,
    /// Whether the repository allows the rebase-merge method. See `merge_commit_allowed`.
    pub rebase_merge_allowed: Option<bool>,
    /// This PR's stack membership; `None` when it isn't stacked.
    pub stack: Option<PrStackInfo>,
    /// The whole stack bottom→top (empty when unstacked). A merged layer stays a
    /// member — GitHub does not shrink a stack on merge.
    pub stack_members: Vec<PrStackMember>,
    /// The stack probe FAILED, so `stack: None` means "unknown", not "unstacked".
    /// Load-bearing because the merge path re-probes membership independently and
    /// will cascade a stacked merge — a cached "not stacked" detail view would
    /// otherwise let that happen undisclosed. GitHub only: GitLab's inference
    /// failing open has no such consequence (each MR merges on its own, nothing
    /// cascades), and Bitbucket has no stacks, so both report `false`.
    pub stack_unknown: bool,
    /// `stack` is known but the member fetch failed, so an empty `stack_members`
    /// is a missing list, not a one-PR stack. GitHub only: GitLab derives members
    /// from the same rows as membership, and Bitbucket has no stacks.
    pub members_unknown: bool,
    /// True when the read failed or may be incomplete; consumers must not
    /// present the checks as complete. Partial checks may be retained.
    /// GitLab: failed or capped jobs read; false for no pipeline or a below-cap read.
    /// Bitbucket: failed statuses fetch/parse, remaining next page or unavailable head sha.
    /// GitHub: always false, read in the same call as the view.
    pub checks_unknown: bool,
    /// True when the read succeeded but hit a pagination cap, so the list may be partial.
    /// An exact-cap list can be complete; a refetch returns the same list.
    /// `checks_truncated` implies `checks_unknown`. Failed reads are unknown
    /// with `checks_truncated == false`; consumers must not infer this from row count.
    pub checks_truncated: bool,
    /// True when the read failed or may be incomplete; consumers must not
    /// present the comments as complete. Partial comments may be retained.
    /// GitLab: failed or capped notes read. Bitbucket: failed or truncated pages.
    /// GitHub: a failed REST top-up retains the GraphQL rows with an unknown list.
    pub comments_unknown: bool,
    /// True when the read succeeded but hit a pagination cap, so the list may be partial.
    /// An exact-cap list can be complete; a refetch returns the same list.
    /// `comments_truncated` implies `comments_unknown`. Failed reads are unknown
    /// with `comments_truncated == false`; consumers must not infer this from row count.
    pub comments_truncated: bool,
    /// True when the read failed or may be incomplete; consumers must not
    /// present the commits as complete. Partial commits may be retained.
    /// GitLab/Bitbucket: failed or capped read. GitHub: failed REST top-up or a list
    /// reaching the REST commit ceiling; failed top-ups retain the GraphQL rows.
    pub commits_unknown: bool,
    /// True when the read succeeded but hit a pagination cap, so the list may be partial.
    /// An exact-cap list can be complete; a refetch returns the same list.
    /// `commits_truncated` implies `commits_unknown`. Failed reads are unknown
    /// with `commits_truncated == false`; consumers must not infer this from row count.
    pub commits_truncated: bool,
    /// True when the files read failed or may be incomplete; partial files may remain.
    /// Consumers must not infer this from row count.
    pub files_unknown: bool,
    /// True when the read succeeded but hit a pagination cap; a retry returns the same list.
    /// Implies `files_unknown`; a failed read is unknown but never truncated.
    /// Consumers must not infer this from row count.
    pub files_truncated: bool,
    /// True when the read failed or may be incomplete; consumers must not
    /// present reviewer verdicts as complete or assume assigned reviewers are pending.
    /// The assigned `reviewers` list stays complete; only verdicts are unknown.
    /// GitLab: failed verdict read; false with no assigned reviewers.
    /// GitHub: a failed reviews top-up leaves `reviews` holding only the 100 GraphQL rows.
    /// Bitbucket: false, verdicts come from the core read.
    pub reviewers_unknown: bool,
    /// Whether the PR can merge right now, per the SERVER — never inferred locally.
    /// Bitbucket reports `"unavailable"` (its PR shape has no such field).
    pub mergeability: PrMergeability,
    /// Whether the head branch lives in a different repository (a fork PR). The
    /// resolve-conflicts flow pushes to origin, so it is gated on this being false.
    pub cross_repository: bool,
    /// Whether the base repo's maintainers may push to the fork's head branch
    /// ("allow edits by maintainers"). GitHub only — `None` means unknown
    /// (GitLab/Bitbucket, or a projection that didn't carry it), never "no".
    pub maintainer_can_modify: Option<bool>,
    /// The head repository owner's login (GitHub) or workspace slug (Bitbucket),
    /// trimmed. `None` when the forge can't name it: a deleted or unreadable fork,
    /// and always on GitLab, whose MR payload carries only the project id.
    pub head_repository_owner: Option<String>,
    /// The conversation is locked. GitHub: `pullRequest.locked` (false when unreadable,
    /// see `lock_unknown`); GitLab: the MR's `discussion_locked`; Bitbucket: false.
    pub locked: bool,
    /// GitHub only: the lock read failed or carried no readable `locked`, so `locked`
    /// reads false without being an answer. Always false on GitLab and Bitbucket.
    pub lock_unknown: bool,
    /// GitHub's lock reason, lowercased (off_topic/resolved/spam/too_heated); `None`
    /// elsewhere or when GitHub gave none.
    pub active_lock_reason: Option<String>,
    /// Whether the viewer may add to a LOCKED conversation. `Some(false)` only on an
    /// affirmative forge answer; `None` is unknown (including any unlocked PR) and
    /// never holds the composer. GitHub derives it from the viewer's permission,
    /// GitLab reads `userPermissions.createNote`; Bitbucket is always `None`.
    pub viewer_can_comment: Option<bool>,
    /// Whether the viewer may react. GitHub: `pullRequest.viewerCanReact` verbatim;
    /// GitLab: the same value as `viewer_can_comment`; Bitbucket: `None`.
    pub viewer_can_react: Option<bool>,
    /// The MR/PR's own delete-source-branch-on-merge choice: GitLab's
    /// `force_remove_source_branch`, Bitbucket's `close_source_branch`. `None` when
    /// unread or not a boolean, and always on GitHub, which has no per-PR flag.
    pub delete_source_branch: Option<bool>,
}

/// GitHub's pull-request commits endpoint returns at most 250 commits.
/// Source: <https://docs.github.com/en/rest/pulls/pulls#list-commits-on-a-pull-request>.
const GH_REST_PR_COMMITS_CEILING: usize = 250;

/// GitHub's pull-request files endpoint returns at most 3000 files.
/// Source: <https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files>.
const GH_REST_PR_FILES_CEILING: usize = 3000;

/// Failed files top-ups retain the base rows as unknown; successful reads may hit the REST cap.
fn gh_files_top_up_or_unknown<T, E>(
    graphql_rows: Vec<T>,
    top_up: Option<Result<Vec<T>, E>>,
) -> (Vec<T>, bool, bool) {
    gh_top_up_or_unknown(graphql_rows, top_up, Some(GH_REST_PR_FILES_CEILING))
}

/// A missing top-up means the GraphQL list was below 100 rows. Failed top-ups
/// retain those rows as unknown; successful REST reads may reach an endpoint cap.
fn gh_top_up_or_unknown<T, E>(
    graphql_rows: Vec<T>,
    top_up: Option<Result<Vec<T>, E>>,
    rest_ceiling: Option<usize>,
) -> (Vec<T>, bool, bool) {
    match top_up {
        None => (graphql_rows, false, false),
        Some(Ok(rows)) => {
            let capped = rest_ceiling.is_some_and(|ceiling| rows.len() >= ceiling);
            (rows, capped, capped)
        }
        Some(Err(_)) => (graphql_rows, true, false),
    }
}

/// Returns rows, unknown, truncated: failed reads are unknown but not truncated.
/// Successful capped reads retain their rows and always set both flags.
pub(crate) fn read_or_unknown<T, E>(read: Result<(Vec<T>, bool), E>) -> (Vec<T>, bool, bool) {
    match read {
        Ok((rows, truncated)) => (rows, truncated, truncated),
        Err(_) => (Vec::new(), true, false),
    }
}

/// Comments preserve the cap signal independently of the retained list's length.
pub(crate) fn comments_or_unknown<E>(
    read: Result<(Vec<PrThreadOut>, bool), E>,
) -> (Vec<PrThreadOut>, bool, bool) {
    read_or_unknown(read)
}

/// A merge/pull request's approval summary — who has approved and whether the
/// viewer has. Provider-neutral, produced by GitLab and Bitbucket: GitHub
/// surfaces approval through the review flow (`reviewDecision` + the Review menu),
/// not a bodyless toggle, so its forge arm errors and the approve/unapprove
/// control gates on `implemented.mrApprove` (false for GitHub).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalState {
    /// Whether the signed-in viewer has approved — the toggle's driver (Approve ↔
    /// Revoke). The reliable signal, unlike GitLab's `user_can_approve`, which it
    /// reports `false` on the Free tier even when approving succeeds (a Premium
    /// approval-rules concept), so a genuine permission error surfaces via the
    /// action's toast instead of pre-disabling the control.
    pub viewer_has_approved: bool,
    /// Usernames who have approved, for an "Approved by …" summary.
    pub approved_by: Vec<String>,
    /// Required approvals — a Premium approval-rules concept; `0` on Free.
    pub approvals_required: u32,
    /// Approvals still needed (`0` on Free).
    pub approvals_left: u32,
    /// Whether the signed-in viewer has a "requested changes" reviewer state on
    /// this MR — the Request-changes control's pressed state. Cleared server-side
    /// by approving (validated live) or by removing the viewer from the reviewers;
    /// GitLab's direct undo mutation is Premium-only.
    pub viewer_requested_changes: bool,
}

const PR_VIEW_FIELDS: &str = "id,number,title,body,author,state,isDraft,baseRefName,headRefName,headRefOid,baseRefOid,additions,deletions,url,commits,files,reviews,comments,statusCheckRollup,labels,assignees,reviewRequests,mergeable,mergeStateStatus,isCrossRepository,maintainerCanModify,headRepositoryOwner";

/// Never add review-level `viewerCannotUpdateReasons` here: it errors while a PR is
/// archived and would take the merge settings down with it. The top-level PR fields
/// below were measured readable on an archived PR.
const REPO_MERGE_SETTINGS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerPermission pullRequest(number:$number){ locked activeLockReason viewerCanReact } } }";

/// The three repository-level merge-method toggles (allow merge / squash / rebase),
/// each `None` when unknown, plus the PR's conversation lock state read in the same
/// call.
#[derive(Default)]
struct RepoMergeSettings {
    merge_commit_allowed: Option<bool>,
    squash_merge_allowed: Option<bool>,
    rebase_merge_allowed: Option<bool>,
    conversation: PrConversationState,
}

/// The PR's lock state as [`PrDetails`] carries it; see its field docs for meanings.
#[derive(Debug, PartialEq)]
struct PrConversationState {
    locked: bool,
    lock_unknown: bool,
    active_lock_reason: Option<String>,
    viewer_can_comment: Option<bool>,
    viewer_can_react: Option<bool>,
}

/// Unknown, never "unlocked": a failed side-call must not read as an answer.
impl Default for PrConversationState {
    fn default() -> Self {
        Self {
            locked: false,
            lock_unknown: true,
            active_lock_reason: None,
            viewer_can_comment: None,
            viewer_can_react: None,
        }
    }
}

/// The repository's server-side merge-method settings for the repo the PR LIVES IN.
/// `pr_url` is the PR's html url — always the BASE repo, so a fork's outgoing PR
/// reports the parent's settings, not origin's, and `number` is the PR there.
/// Best-effort by contract: the caller treats any `Err` as unknown (merge flags
/// `None`, lock state unknown).
async fn gh_repo_merge_settings(
    repo_path: &str,
    pr_url: &str,
    number: u64,
) -> AppResult<RepoMergeSettings> {
    let (host, owner, name) = parse_pr_url_repo(pr_url)?;
    let hostname_arg = (host != "github.com").then_some(host);

    let query_arg = format!("query={REPO_MERGE_SETTINGS_QUERY}");
    let owner_arg = format!("owner={owner}");
    let name_arg = format!("name={name}");
    // `-F` sends the number typed (`Int!`); `-f` would send a string GitHub refuses.
    let number_arg = format!("number={number}");
    let mut args: Vec<&str> = vec!["api", "graphql"];
    if let Some(h) = &hostname_arg {
        args.push("--hostname");
        args.push(h);
    }
    args.push("-f");
    args.push(&query_arg);
    args.push("-f");
    args.push(&owner_arg);
    args.push("-f");
    args.push(&name_arg);
    args.push("-F");
    args.push(&number_arg);

    let out = run_gh(Some(repo_path), &args, GH_NETWORK_TIMEOUT).await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the repository's merge settings",
            format!("could not parse merge settings: {e}"),
        )
    })?;
    Ok(repo_merge_settings_from(&value))
}

/// Parses the side-call's answer. Every field is null-tolerant and a miss degrades
/// only its own field.
fn repo_merge_settings_from(value: &serde_json::Value) -> RepoMergeSettings {
    let repo = value.pointer("/data/repository");
    // A field GitHub omits/nulls stays `None` (unknown) rather than defaulting to a
    // gating value — the picker never disables an option on unknown.
    let flag = |key: &str| {
        repo.and_then(|r| r.get(key))
            .and_then(serde_json::Value::as_bool)
    };
    RepoMergeSettings {
        merge_commit_allowed: flag("mergeCommitAllowed"),
        squash_merge_allowed: flag("squashMergeAllowed"),
        rebase_merge_allowed: flag("rebaseMergeAllowed"),
        conversation: pr_conversation_from(repo),
    }
}

/// GitHub has no viewer-can-comment field on a PR, so it is derived from its lock
/// rule: while locked, only people with write access (and owners/collaborators) may
/// comment. TRIAGE isn't settled by that rule and maps to unknown, like an
/// unreadable permission.
fn pr_conversation_from(repo: Option<&serde_json::Value>) -> PrConversationState {
    let pr = repo.and_then(|r| r.get("pullRequest"));
    let locked = pr
        .and_then(|p| p.get("locked"))
        .and_then(serde_json::Value::as_bool);
    let viewer_can_comment = match locked {
        Some(true) => match repo
            .and_then(|r| r.get("viewerPermission"))
            .and_then(serde_json::Value::as_str)
        {
            Some("READ") => Some(false),
            Some("WRITE" | "MAINTAIN" | "ADMIN") => Some(true),
            _ => None,
        },
        _ => None,
    };
    PrConversationState {
        locked: locked.unwrap_or(false),
        lock_unknown: locked.is_none(),
        // GraphQL spells the enum `TOO_HEATED`; the wire carries the REST form the
        // issue view already renders (`too_heated`).
        active_lock_reason: pr
            .and_then(|p| p.get("activeLockReason"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_ascii_lowercase),
        viewer_can_comment,
        viewer_can_react: pr
            .and_then(|p| p.get("viewerCanReact"))
            .and_then(serde_json::Value::as_bool),
    }
}

/// One CheckRun from [`check_run_events_query`]. Its `event` is the collapse-key part
/// `gh pr view --json` never exports; `name`/`started_at`/`workflow` are the join key
/// back onto the view's rows.
#[derive(Debug, Clone, PartialEq)]
struct CheckRunEvent {
    name: String,
    /// `None` when undated (queued / not yet started).
    started_at: Option<String>,
    event: String,
    workflow: String,
}

/// A [`check_run_events_query`] answer, pinned to the head commit it describes.
#[derive(Debug, Clone, PartialEq)]
struct CheckRunEvents {
    head_oid: String,
    events: Vec<CheckRunEvent>,
}

/// The head commit's rollup contexts for ONE PR. Single-PR scoped by design: the
/// tree-wide rollup expansion 504s on large repos (see [`gh_pr_list_ci`]). Both embeds
/// are validated by the caller; `number` is digits by type.
fn check_run_events_query(owner: &str, name: &str, number: u64) -> String {
    format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ pullRequest(number:{number}){{ commits(last:1){{ nodes{{ commit{{ oid statusCheckRollup{{ contexts(last:100){{ totalCount nodes{{ __typename ... on CheckRun{{ name startedAt checkSuite{{ workflowRun{{ event workflow{{ name }} }} }} }} }} }} }} }} }} }} }} }} }}"#
    )
}

/// The CheckRun rows of a [`check_run_events_query`] answer, or `None` when it can't be
/// trusted whole — unparseable, missing the head oid or the rollup, or holding more
/// contexts than the one page fetched: an omitted twin would make an included row's
/// join look unambiguous and key it under the wrong event.
fn parse_check_run_events(body: &str) -> Option<CheckRunEvents> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let commit = value.pointer("/data/repository/pullRequest/commits/nodes/0/commit")?;
    let head_oid = commit
        .get("oid")
        .and_then(serde_json::Value::as_str)
        .filter(|oid| !oid.is_empty())?
        .to_string();
    let contexts = commit.pointer("/statusCheckRollup/contexts")?;
    let nodes = contexts.get("nodes")?.as_array()?;
    let total = contexts.get("totalCount")?.as_u64()?;
    if total > nodes.len() as u64 {
        return None;
    }
    let events = check_run_events_of(nodes);
    Some(CheckRunEvents { head_oid, events })
}

/// The CheckRun context nodes of a rollup page as collapse events; other typenames are
/// skipped. Shared by the panel's events fetch and the list's red-row confirm.
fn check_run_events_of(nodes: &[serde_json::Value]) -> Vec<CheckRunEvent> {
    nodes
        .iter()
        .filter(|n| rollup_node_text(n, "/__typename") == "CheckRun")
        .map(|n| CheckRunEvent {
            name: rollup_node_text(n, "/name"),
            started_at: n
                .get("startedAt")
                .and_then(serde_json::Value::as_str)
                .filter(|s| real_check_time(s))
                .map(String::from),
            event: rollup_node_text(n, "/checkSuite/workflowRun/event"),
            workflow: rollup_node_text(n, "/checkSuite/workflowRun/workflow/name"),
        })
        .collect()
}

/// A string field of a rollup context node; absent or null reads "".
fn rollup_node_text(n: &serde_json::Value, pointer: &str) -> String {
    n.pointer(pointer)
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// The events to collapse with, or `None` unless they describe the view's own head.
/// A recalled entry from an older head never joins, and a fresh fetch racing a push is
/// dropped the same way: the oid guarantees it, where start-time uniqueness only
/// makes a cross-head join unlikely.
fn events_for_head(
    fetched: Option<CheckRunEvents>,
    head_oid: Option<&str>,
) -> Option<Vec<CheckRunEvent>> {
    let fetched = fetched?;
    (head_oid.is_some_and(|oid| !oid.is_empty() && oid == fetched.head_oid))
        .then_some(fetched.events)
}

/// The PR's CheckRun events for [`collapse_superseded_checks`], applied only through
/// [`events_for_head`]. Best-effort by contract, like [`gh_repo_merge_settings`]: a
/// failed fetch falls back to this PR's last successful one (see
/// [`remember_or_recall_check_run_events`]), else `None`, which leaves the check runs
/// exactly as `gh pr view` listed them.
async fn gh_check_run_events(repo_path: &str, slug: &str, number: u64) -> Option<CheckRunEvents> {
    let fetched = fetch_check_run_events(repo_path, slug, number).await;
    match check_run_events_memo().lock() {
        Ok(mut memo) => remember_or_recall_check_run_events(&mut memo, slug, number, fetched),
        // A poisoned memo is skipped, never fatal: the fetch result stands alone.
        Err(_) => fetched,
    }
}

async fn fetch_check_run_events(
    repo_path: &str,
    slug: &str,
    number: u64,
) -> Option<CheckRunEvents> {
    let (owner, name) = slug.split_once('/')?;
    validate_graphql_embed(owner, "repository owner").ok()?;
    validate_graphql_embed(name, "repository name").ok()?;
    let query = check_run_events_query(owner, name, number);
    let out = run_gh(
        Some(repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_TIMEOUT,
    )
    .await
    .ok()?;
    parse_check_run_events(&out.stdout_lossy())
}

type CheckRunEventsMemo = std::collections::HashMap<(String, u64), CheckRunEvents>;

/// Entries the memo holds before it starts over. Sized well past a PR list: row hover
/// and arrow keys prefetch the PR view, one key each, and a clear evicts the open PR's
/// entry and reopens the flap window the memo exists to close.
const CHECK_RUN_EVENTS_MEMO_CAP: usize = 256;

fn check_run_events_memo() -> &'static std::sync::Mutex<CheckRunEventsMemo> {
    static MEMO: std::sync::OnceLock<std::sync::Mutex<CheckRunEventsMemo>> =
        std::sync::OnceLock::new();
    MEMO.get_or_init(Default::default)
}

/// Records a successful fetch per (slug, number), or recalls the last one when the
/// fetch failed, so a flaky events read on one head can't flip the collapse (and the
/// failed count it feeds) between refetches. An entry carries its head oid and is
/// applied only through [`events_for_head`], so recall is same-head only; across heads
/// the degrade is no collapse until a fetch lands. Recalls need no undated filtering:
/// undated rows are never keyed (see [`collapse_superseded_checks`]).
fn remember_or_recall_check_run_events(
    memo: &mut CheckRunEventsMemo,
    slug: &str,
    number: u64,
    fetched: Option<CheckRunEvents>,
) -> Option<CheckRunEvents> {
    let key = (slug.to_string(), number);
    match fetched {
        Some(events) => {
            if memo.len() >= CHECK_RUN_EVENTS_MEMO_CAP && !memo.contains_key(&key) {
                memo.clear();
            }
            memo.insert(key, events.clone());
            Some(events)
        }
        None => memo.get(&key).cloned(),
    }
}

#[derive(PartialEq, Eq, Hash)]
enum SupersedeKey {
    /// (name, workflow, event) — `gh pr checks`' own duplicate key for a CheckRun.
    Run(String, String, String),
    /// A StatusContext's context string.
    Context(String),
}

/// Whether a row that started at `candidate` is at least as new as one that started
/// at `incumbent`; a tie goes to the later row. GitHub's timestamps are uniform
/// RFC 3339 UTC, so they order as strings.
fn at_least_as_new(candidate: &str, incumbent: &str) -> bool {
    candidate >= incumbent
}

/// A row's real start, or `None` when it is undated.
fn check_started(c: &RawCheck) -> Option<&str> {
    c.started_at.as_deref().filter(|s| real_check_time(s))
}

/// Whether an events row describes `c`: the (name, workflow, start) join through which
/// both [`collapse_superseded_checks`] and [`drop_superseded_relics`] resolve a
/// CheckRun's event. Each applies its own rule to how many rows may join.
fn joins_event(r: &CheckRunEvent, c: &RawCheck) -> bool {
    r.name == c.name && r.workflow == c.workflow_name && r.started_at.as_deref() == check_started(c)
}

/// Keeps only the newest row per [`SupersedeKey`], so a workflow re-triggered by PR
/// events reads as its latest run. Keying needs a real start: an undated row (queued,
/// or cancelled before it started) has no order, and `(name, workflow, no start)` names
/// no single run, so it could join a sibling's event; such rows are always kept. A
/// CheckRun is keyed only when its event joins unambiguously from `runs` and it names a
/// workflow and event: a degenerate key would merge a push run with its pull_request
/// twin. `runs` is a fresh fetch or a same-head recall (see [`events_for_head`]);
/// `None` (fetch failed, nothing to recall) keys no CheckRun.
fn collapse_superseded_checks(
    checks: Vec<RawCheck>,
    runs: Option<&[CheckRunEvent]>,
) -> Vec<RawCheck> {
    let keep: Vec<bool> = {
        let event_of = |c: &RawCheck| -> Option<String> {
            let mut hits = runs?.iter().filter(|r| joins_event(r, c));
            let hit = hits.next()?;
            hits.next().is_none().then(|| hit.event.clone())
        };
        let keys: Vec<Option<(SupersedeKey, &str)>> = checks
            .iter()
            .map(|c| {
                let start = check_started(c)?;
                let key = if !c.name.is_empty() {
                    if c.typename != "CheckRun" || c.workflow_name.is_empty() {
                        return None;
                    }
                    let event = event_of(c).filter(|e| !e.is_empty())?;
                    SupersedeKey::Run(c.name.clone(), c.workflow_name.clone(), event)
                } else if !c.context.is_empty() {
                    SupersedeKey::Context(c.context.clone())
                } else {
                    return None;
                };
                Some((key, start))
            })
            .collect();
        let mut winners: std::collections::HashMap<&SupersedeKey, (usize, &str)> =
            std::collections::HashMap::new();
        for (i, keyed) in keys.iter().enumerate() {
            if let Some((key, start)) = keyed {
                winners
                    .entry(key)
                    .and_modify(|w| {
                        if at_least_as_new(start, w.1) {
                            *w = (i, start);
                        }
                    })
                    .or_insert((i, start));
            }
        }
        keys.iter()
            .enumerate()
            .map(|(i, keyed)| keyed.as_ref().is_none_or(|(k, _)| winners[k].0 == i))
            .collect()
    };
    checks
        .into_iter()
        .zip(keep)
        .filter_map(|(c, keep)| keep.then_some(c))
        .collect()
}

/// One rollup row as the frontend sees it.
fn map_gh_check(c: RawCheck) -> PrCheckOut {
    let name = if c.name.is_empty() { c.context } else { c.name };
    let status = [c.conclusion, c.state, c.status]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    // Drop an empty string so an absent link stays None.
    let details_url = c.details_url.or(c.target_url).filter(|u| !u.is_empty());
    let (run_id, job_id) = details_url
        .as_deref()
        .map(parse_actions_run_job)
        .unwrap_or((None, None));
    // Drop empty AND Go-zero-value sentinel timestamps (see `real_check_time`) so a
    // still-running check reads as unfinished.
    PrCheckOut {
        name,
        status,
        details_url,
        run_id,
        job_id,
        started_at: c.started_at.filter(|s| real_check_time(s)),
        completed_at: c.completed_at.filter(|s| real_check_time(s)),
        workflow: Some(c.workflow_name).filter(|w| !w.is_empty()),
    }
}

/// The PR's `checks`, collapsed (best-effort: check runs only when events are
/// available) to each check's latest run before anything reads them — counts,
/// auto-open, the required-checks join, and the re-run offers.
fn map_gh_checks(rollup: Vec<RawCheck>, runs: Option<&[CheckRunEvent]>) -> Vec<PrCheckOut> {
    collapse_superseded_checks(rollup, runs)
        .into_iter()
        .map(map_gh_check)
        .collect()
}

fn graphql_reviews_to_out(raw: Vec<RawReview>) -> Vec<PrThreadOut> {
    raw.into_iter()
        .map(|r| PrThreadOut {
            author: r.author.map(|a| a.login).unwrap_or_default(),
            author_avatar_url: String::new(),
            state: r.state,
            body: r.body,
            date: real_time_or_empty(r.submitted_at.unwrap_or_default()),
            id: r.id,
            url: String::new(),
            viewer_did_author: false,
            is_minimized: false,
            minimized_reason: String::new(),
            // Reviews carry their own id in `id` (see `PrThreadOut::review_id`).
            review_id: String::new(),
        })
        .collect()
}

fn graphql_comments_to_out(raw: Vec<RawComment>) -> Vec<PrThreadOut> {
    raw.into_iter()
        .map(|c| PrThreadOut {
            author: c.author.map(|a| a.login).unwrap_or_default(),
            author_avatar_url: String::new(),
            state: String::new(),
            body: c.body,
            date: real_time_or_empty(c.created_at),
            id: c.id,
            url: c.url,
            viewer_did_author: c.viewer_did_author,
            is_minimized: c.is_minimized,
            minimized_reason: c.minimized_reason,
            // Conversation comments belong to no review.
            review_id: String::new(),
        })
        .collect()
}

async fn reviews_with_top_up(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
    raw: Vec<RawReview>,
) -> (Vec<PrThreadOut>, bool, bool) {
    let top_up = if raw.len() >= 100 {
        Some(gh_pr_reviews_paginated(repo_path, number, lens).await)
    } else {
        None
    };
    gh_top_up_or_unknown(graphql_reviews_to_out(raw), top_up, None)
}

async fn comments_with_top_up(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
    raw: Vec<RawComment>,
) -> (Vec<PrThreadOut>, bool, bool) {
    let top_up = if raw.len() >= 100 {
        Some(gh_pr_comments_paginated(repo_path, number, lens).await)
    } else {
        None
    };
    gh_top_up_or_unknown(graphql_comments_to_out(raw), top_up, None)
}

/// A PR's conversation (comments and review summaries) with their completeness flags.
pub struct PrConversation {
    pub comments: Vec<PrThreadOut>,
    pub comments_unknown: bool,
    pub comments_truncated: bool,
    pub reviews: Vec<PrThreadOut>,
    pub reviewers_unknown: bool,
}

#[derive(Deserialize)]
struct RawPrConversation {
    #[serde(default)]
    comments: Vec<RawComment>,
    #[serde(default)]
    reviews: Vec<RawReview>,
}

/// The MCP comments read shares gh_pr_view's mapping and top-ups so the
/// conversation has the same shape and completeness on both read paths.
pub async fn gh_pr_comments_view(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<PrConversation> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let n = number.to_string();
    let out = run_gh(
        Some(&repo_path),
        &[
            "pr",
            "view",
            &n,
            "--repo",
            &slug,
            "--json",
            "comments,reviews",
        ],
        GH_TIMEOUT,
    )
    .await?;
    let raw: RawPrConversation = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request",
            format!("could not parse gh pr view conversation: {e}"),
        )
    })?;
    let (reviews, reviewers_unknown, _) =
        reviews_with_top_up(&repo_path, number, lens.as_deref(), raw.reviews).await;
    let (comments, comments_unknown, comments_truncated) =
        comments_with_top_up(&repo_path, number, lens.as_deref(), raw.comments).await;
    Ok(PrConversation {
        comments,
        comments_unknown,
        comments_truncated,
        reviews,
        reviewers_unknown,
    })
}

/// The `gh pr view` argv over a caller's `--json` field list (a narrow list or
/// the full view's).
fn lean_pr_view_args<'a>(n: &'a str, slug: &'a str, fields: &'a str) -> [&'a str; 7] {
    ["pr", "view", n, "--repo", slug, "--json", fields]
}

const PR_NODE_ID_FIELDS: &str = "id";
const PR_TITLE_BODY_FIELDS: &str = "title,body";

#[derive(Deserialize)]
struct RawPrNodeId {
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
struct RawPrTitleBody {
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
}

async fn gh_pr_view_lean<T: serde::de::DeserializeOwned>(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
    fields: &str,
) -> AppResult<T> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let n = number.to_string();
    let out = run_gh(
        Some(repo_path),
        &lean_pr_view_args(&n, &slug, fields),
        GH_TIMEOUT,
    )
    .await?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request",
            format!("could not parse gh pr view {fields}: {e}"),
        )
    })
}

/// The PR's GraphQL node id, used by label mutations.
pub async fn gh_pr_node_id(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<String> {
    let raw: RawPrNodeId =
        gh_pr_view_lean(&repo_path, number, lens.as_deref(), PR_NODE_ID_FIELDS).await?;
    Ok(raw.id)
}

/// The current title and body an edit must preserve when either is omitted.
pub async fn gh_pr_title_body(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<(String, String)> {
    let raw: RawPrTitleBody =
        gh_pr_view_lean(&repo_path, number, lens.as_deref(), PR_TITLE_BODY_FIELDS).await?;
    Ok((raw.title, raw.body))
}

/// `gh pr view` over [`PR_VIEW_FIELDS`]. A gh older than 2.63.0 refuses the whole read
/// over `baseRefOid`, so that exact refusal re-runs the view without it (`baseSha` null).
async fn run_pr_view(repo_path: &str, n: &str, slug: &str) -> AppResult<GhOutput> {
    pr_view_retrying_base_oid(n, slug, |argv| async move {
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        run_gh(Some(repo_path), &argv, GH_TIMEOUT).await
    })
    .await
}

/// [`run_pr_view`]'s retry over any gh runner, so a test can sequence the two answers.
async fn pr_view_retrying_base_oid<F, Fut>(n: &str, slug: &str, mut run: F) -> AppResult<GhOutput>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = AppResult<GhOutput>>,
{
    let argv = |fields: &str| {
        lean_pr_view_args(n, slug, fields)
            .map(str::to_string)
            .to_vec()
    };
    let first = run(argv(PR_VIEW_FIELDS)).await;
    if !refuses_base_ref_oid(&first) {
        return first;
    }
    run(argv(&pr_view_fields_without_base_oid())).await
}

/// The view's stored base sha; an empty `baseRefOid` (an older gh's view) is unknown.
fn stored_base_sha(base_ref_oid: String) -> Option<String> {
    (!base_ref_oid.is_empty()).then_some(base_ref_oid)
}

/// gh names the unknown field on its first line, then lists the fields it knows.
fn refuses_base_ref_oid(result: &AppResult<GhOutput>) -> bool {
    matches!(result, Err(AppError::Gh(msg))
        if crate::github::issue::is_unknown_json_field(msg)
            && msg.lines().next().is_some_and(|line| line.contains("\"baseRefOid\"")))
}

fn pr_view_fields_without_base_oid() -> String {
    PR_VIEW_FIELDS
        .split(',')
        .filter(|field| *field != "baseRefOid")
        .collect::<Vec<_>>()
        .join(",")
}

/// Full details for one PR's read view.
pub async fn gh_pr_view(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<PrDetails> {
    // Resolve the lens slug so the PR number resolves against the chosen repo, not
    // the parent gh would auto-detect from an `upstream` remote. The REST top-ups
    // this fn calls (files/commits/reviews/comments) inherit the SAME lens so they
    // resolve to the SAME repo these PR numbers came from.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let n = number.to_string();
    // Stack membership rides alongside the view AND is bounded — per hop, inside
    // `gh_pr_stack`, so a slow member fetch can't discard a membership already
    // established. Timing out hop 1 is a FAILED probe, not "unstacked".
    // The check-run events ride alongside too, so the collapse adds no serial hop.
    let (out, probe, check_runs) = tokio::join!(
        run_pr_view(&repo_path, &n, &slug),
        gh_pr_stack(&repo_path, &slug, number),
        Box::pin(gh_check_run_events(&repo_path, &slug, number)),
    );
    let PrStackProbe {
        stack,
        members: stack_members,
        unknown: stack_unknown,
        members_unknown,
    } = probe;
    let out = out?;
    let raw: RawPr = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request",
            format!("could not parse gh pr view: {e}"),
        )
    })?;

    let login = |a: Option<RawLogin>| a.map(|x| x.login).unwrap_or_default();

    // `gh pr view --json files` caps at GitHub's GraphQL 100-item connection limit;
    // complete from the paginated REST files API when we hit it. Best-effort: a REST
    // failure keeps the 100 GraphQL entries rather than failing the view.
    let files_top_up = if raw.files.len() >= 100 {
        Some(
            gh_pr_files_paginated(&repo_path, number, lens.as_deref())
                .await
                .map(|complete| {
                    complete
                        .into_iter()
                        .map(|f| PrFileOut {
                            path: f.filename,
                            additions: f.additions,
                            deletions: f.deletions,
                        })
                        .collect()
                }),
        )
    } else {
        None
    };
    let graphql_files = raw
        .files
        .into_iter()
        .map(|f| PrFileOut {
            path: f.path,
            additions: f.additions,
            deletions: f.deletions,
        })
        .collect();
    let (files, files_unknown, files_truncated) =
        gh_files_top_up_or_unknown(graphql_files, files_top_up);

    // At 100 GraphQL rows, top up commits/reviews/comments from paginated REST.
    // A failed top-up retains the GraphQL rows and flags that list unknown.
    // The commits endpoint has its own ceiling even after successful pagination.
    let commits_top_up = if raw.commits.len() >= 100 {
        Some(gh_pr_commits_paginated(&repo_path, number, lens.as_deref()).await)
    } else {
        None
    };
    let graphql_commits: Vec<PrCommitOut> = raw
        .commits
        .into_iter()
        .map(|c| {
            let author = c
                .authors
                .into_iter()
                .next()
                .map(|a| if a.name.is_empty() { a.login } else { a.name })
                .unwrap_or_default();
            PrCommitOut {
                oid: c.oid,
                headline: c.message_headline,
                message_body: c.message_body,
                date: real_time_or_empty(c.authored_date),
                author,
            }
        })
        .collect();
    let (commits, commits_unknown, commits_truncated) = gh_top_up_or_unknown(
        graphql_commits,
        commits_top_up,
        Some(GH_REST_PR_COMMITS_CEILING),
    );

    let (reviews, reviewers_unknown, _reviews_truncated) =
        reviews_with_top_up(&repo_path, number, lens.as_deref(), raw.reviews).await;
    let (comments, comments_unknown, comments_truncated) =
        comments_with_top_up(&repo_path, number, lens.as_deref(), raw.comments).await;

    // Repo-level merge-method settings and the PR's lock state — one extra
    // `gh api graphql` call the `gh pr view --json` surface can't supply.
    // Best-effort: on failure the merge flags stay `None` (the picker gates exactly
    // as before) and the lock state is unknown.
    let merge_settings = gh_repo_merge_settings(&repo_path, &raw.url, raw.number)
        .await
        .unwrap_or_default();
    let conversation = merge_settings.conversation;

    // The list can stop at GH_REST_PR_COMMITS_CEILING or the GraphQL fallback;
    // use the view's head oid because the list's last entry may not be the head.
    let check_runs = events_for_head(check_runs, Some(raw.head_ref_oid.as_str()));

    // Free: `mergeable`/`mergeStateStatus` ride the same `gh pr view` call. The
    // narrow `gh_pr_mergeability` read exists for the frontend's re-poll.
    let mergeability = map_gh_mergeability(&raw.state, &raw.mergeable, &raw.merge_state_status);

    Ok(PrDetails {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        body: raw.body,
        author: login(raw.author),
        // GitHub avatar is login-derived on the frontend.
        author_avatar_url: String::new(),
        state: raw.state,
        is_draft: raw.is_draft,
        base_ref_name: raw.base_ref_name,
        head_ref_name: raw.head_ref_name,
        head_sha: (!raw.head_ref_oid.is_empty()).then_some(raw.head_ref_oid),
        base_sha: stored_base_sha(raw.base_ref_oid),
        additions: raw.additions,
        deletions: raw.deletions,
        url: raw.url,
        commits,
        files,
        files_unknown,
        files_truncated,
        reviews,
        comments,
        checks: map_gh_checks(raw.status_check_rollup, check_runs.as_deref()),
        labels: raw.labels,
        assignees: raw
            .assignees
            .into_iter()
            .map(|a| crate::forge::model::ForgeUserRef {
                id: a.login.clone(),
                label: a.login,
                // GitHub avatar is login-derived on the frontend.
                avatar_url: String::new(),
                is_bot: false,
            })
            .collect(),
        // Pending requested USER and BOT reviewers (id = login). User requests are
        // editable in the picker; bot requests (e.g. Copilot) are display-only
        // read-only chips (`is_bot`), never in the picker's managed set — mirroring
        // how team requests are preserved untouched (the setter leaves both alone).
        reviewers: raw
            .review_requests
            .into_iter()
            .filter(|r| (r.typename == "User" || r.typename == "Bot") && !r.login.is_empty())
            .map(|r| {
                let is_bot = r.typename == "Bot";
                // The raw bot login is unreadable in a chip, so prettify Copilot's;
                // `id` still carries the real login. Other bots show the login verbatim.
                let label = if r.login == "copilot-pull-request-reviewer" {
                    "Copilot".to_string()
                } else {
                    r.login.clone()
                };
                crate::forge::model::ForgeUserRef {
                    id: r.login,
                    label,
                    // GitHub avatar is login-derived on the frontend.
                    avatar_url: String::new(),
                    is_bot,
                }
            })
            .collect(),
        // GitHub derives its completed reviewers on the frontend from `reviews`.
        completed_reviewers: Vec::new(),
        merge_commit_allowed: merge_settings.merge_commit_allowed,
        squash_merge_allowed: merge_settings.squash_merge_allowed,
        rebase_merge_allowed: merge_settings.rebase_merge_allowed,
        stack,
        stack_members,
        stack_unknown,
        members_unknown,
        checks_unknown: false,
        comments_unknown,
        commits_unknown,
        reviewers_unknown,
        comments_truncated,
        commits_truncated,
        checks_truncated: false,
        mergeability,
        cross_repository: raw.is_cross_repository,
        maintainer_can_modify: raw.maintainer_can_modify,
        head_repository_owner: head_owner_login(raw.head_repository_owner.as_ref())
            .map(str::to_string),
        locked: conversation.locked,
        lock_unknown: conversation.lock_unknown,
        active_lock_reason: conversation.active_lock_reason,
        viewer_can_comment: conversation.viewer_can_comment,
        viewer_can_react: conversation.viewer_can_react,
        delete_source_branch: None,
    })
}

/// The PR's current PENDING requested reviewers that are USERS (logins). Teams
/// and bots (e.g. Copilot) are intentionally excluded — exactly like teams — so
/// [`set_pr_reviewers`] can preserve them untouched and never `--remove-reviewer`
/// a bot.
async fn current_requested_reviewer_logins(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<String>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Wrap {
        #[serde(default)]
        review_requests: Vec<RawReviewRequest>,
    }
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let out = run_gh(
        Some(repo_path),
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            &slug,
            "--json",
            "reviewRequests",
        ],
        GH_TIMEOUT,
    )
    .await?;
    let wrap: Wrap = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the review requests",
            format!("could not parse reviewRequests: {e}"),
        )
    })?;
    Ok(wrap
        .review_requests
        .into_iter()
        .filter(|r| r.typename == "User" && !r.login.is_empty())
        .map(|r| r.login)
        .collect())
}

/// The PR author's login (`gh pr view --json author`) — excluded from the reviewer
/// candidates, because GitHub rejects requesting a review from the author.
async fn pr_author_login(repo_path: &str, number: u64, lens: Option<&str>) -> AppResult<String> {
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let out = run_gh(
        Some(repo_path),
        // `// empty` so a GraphQL-null author (deleted account / some bots) yields an
        // empty string, not the literal "null" — otherwise the `!= author` candidate
        // filter compares against "null" and never excludes the real author.
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            &slug,
            "--json",
            "author",
            "-q",
            ".author.login // empty",
        ],
        GH_TIMEOUT,
    )
    .await?;
    Ok(out.stdout_lossy().trim().to_string())
}

/// Replace a PR's requested USER reviewers with `desired` (logins) by diffing
/// against the current pending user requests and running one `gh pr edit
/// --add-reviewer … --remove-reviewer …`. **Team** and **bot** requests are never
/// in the diff, so they can't be dropped. GitHub rejects requesting a review from
/// the PR author, and an already-submitted reviewer needs a *re-request*; both
/// surface as gh's error rather than being swallowed.
pub async fn set_pr_reviewers(
    repo_path: &str,
    number: u64,
    desired: &[String],
    lens: Option<&str>,
) -> AppResult<()> {
    use std::collections::HashSet;
    let current = current_requested_reviewer_logins(repo_path, number, lens).await?;
    let desired_set: HashSet<&str> = desired.iter().map(String::as_str).collect();
    let current_set: HashSet<&str> = current.iter().map(String::as_str).collect();
    let add: Vec<&str> = desired
        .iter()
        .map(String::as_str)
        .filter(|l| !l.is_empty() && !current_set.contains(l))
        .collect();
    let remove: Vec<&str> = current
        .iter()
        .map(String::as_str)
        .filter(|l| !desired_set.contains(l))
        .collect();
    if add.is_empty() && remove.is_empty() {
        return Ok(());
    }
    let num = number.to_string();
    let add_csv = add.join(",");
    let remove_csv = remove.join(",");
    // Same lens as `current_requested_reviewer_logins` above, so the diff and the
    // write agree on which repo's PR they target.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let mut args: Vec<&str> = vec!["pr", "edit", &num, "--repo", &slug];
    if !add.is_empty() {
        args.push("--add-reviewer");
        args.push(&add_csv);
    }
    if !remove.is_empty() {
        args.push("--remove-reviewer");
        args.push(&remove_csv);
    }
    run_gh(Some(repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// The reviewer picker's candidates for a GitHub PR: the repo's assignable users
/// (a close proxy for requestable reviewers — the overlap isn't exact, so a
/// non-requestable pick surfaces as a gh error on set), minus the user GitHub
/// would reject as a reviewer. For an existing PR (`Some`) that's the author; at
/// create time (`None`, no PR yet) it's the viewer. Sorted by login for a stable list.
pub async fn reviewer_candidates(
    repo_path: &str,
    number: Option<u64>,
    lens: Option<&str>,
) -> AppResult<crate::forge::model::ForgeUserList> {
    let (logins, truncated) =
        crate::github::issue::gh_assignable_users(repo_path.to_string(), lens.map(str::to_string))
            .await?;
    let exclude = match number {
        Some(n) => pr_author_login(repo_path, n, lens)
            .await
            .unwrap_or_default(),
        None => current_login(repo_path).await.unwrap_or_default(),
    };
    Ok(reviewer_list_from(logins, &exclude, truncated))
}

fn reviewer_list_from(
    logins: Vec<String>,
    exclude: &str,
    truncated: bool,
) -> crate::forge::model::ForgeUserList {
    let refs = logins
        .into_iter()
        .map(|l| crate::forge::model::ForgeUserRef {
            id: l.clone(),
            label: l,
            // GitHub avatar is login-derived on the frontend.
            avatar_url: String::new(),
            is_bot: false,
        })
        .collect();
    crate::forge::model::ForgeUserList::build(
        refs,
        exclude,
        truncated,
        crate::forge::USER_LIST_CEILING,
    )
}

const PR_REACTIONS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ reactionGroups{ content viewerHasReacted reactors{ totalCount } } comments(first:100){ nodes{ id reactionGroups{ content viewerHasReacted reactors{ totalCount } } } } } } }";

/// Reactions for a PR's body + each conversation comment (keyed by comment node
/// id). Same decoupled design as `gh_issue_reactions`: `viewerHasReacted` is
/// GraphQL-only, so this loads in parallel with the PR view and leaves
/// `gh_pr_view` untouched. Reuses the issue reaction types + mapper.
pub async fn gh_pr_reactions(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueReactions> {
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
            &format!("query={PR_REACTIONS_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the reactions", format!("could not parse reactions: {e}")))?;
    let pr = value.pointer("/data/repository/pullRequest");

    let body = map_reaction_groups(pr.and_then(|p| p.get("reactionGroups")));
    let mut comments = std::collections::HashMap::new();
    if let Some(nodes) = pr
        .and_then(|p| p.pointer("/comments/nodes"))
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

const PR_TIMELINE_QUERY: &str = r#"query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ timelineItems(last:100, itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT, LABELED_EVENT, UNLABELED_EVENT, REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, CLOSED_EVENT, REOPENED_EVENT, MERGED_EVENT, RENAMED_TITLE_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT, CONNECTED_EVENT, DISCONNECTED_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, LOCKED_EVENT, UNLOCKED_EVENT]){ nodes{ __typename ... on HeadRefForcePushedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt beforeCommit{oid} afterCommit{oid} } ... on LabeledEvent{ actor{login avatarUrl(size: 48) __typename} createdAt label{name color} } ... on UnlabeledEvent{ actor{login avatarUrl(size: 48) __typename} createdAt label{name color} } ... on ReviewRequestedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt requestedReviewer{ __typename ... on User{login} ... on Team{slug} } } ... on ReadyForReviewEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on ConvertToDraftEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on ClosedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on ReopenedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } ... on MergedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt commit{oid} } ... on RenamedTitleEvent{ actor{login avatarUrl(size: 48) __typename} createdAt previousTitle currentTitle } ... on AssignedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt assignee{ __typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Organization{login} } } ... on UnassignedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt assignee{ __typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Organization{login} } } ... on CrossReferencedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt willCloseTarget source{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} } } ... on ConnectedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt source{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} } subject{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} } } ... on DisconnectedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt source{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} } subject{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} } } ... on MilestonedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt milestoneTitle } ... on DemilestonedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt milestoneTitle } ... on LockedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt lockReason } ... on UnlockedEvent{ actor{login avatarUrl(size: 48) __typename} createdAt } } } } } }"#;

/// Map one `timelineItems` node onto a [`ForgeTimelineEventOut`], or `None` when the
/// `__typename` is missing/unrecognized (so one odd node can't break the batch).
/// Every string field defaults to `""` for nulls — ghost actor, gone commit, absent title.
///
/// Shared by the PR and issue timeline reads, so it classifies typenames the PR query
/// never asks for. A caller's query must select, on each fragment it does request:
/// `actor{login avatarUrl(size: 48) __typename}` (the unsized default is a 460px
/// asset for a 16px slot), and on the `source`/`subject`/`canonical`
/// entity fragments `number title repository{nameWithOwner}` — a reference can point
/// into another repository, so the number alone can't address it.
pub(crate) fn map_timeline_node(node: &serde_json::Value) -> Option<ForgeTimelineEventOut> {
    let s = |p: &str| {
        node.pointer(p)
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let typename = node.get("__typename").and_then(serde_json::Value::as_str)?;
    let actor = ForgeUserRef {
        id: s("/actor/login"),
        label: s("/actor/login"),
        avatar_url: s("/actor/avatarUrl"),
        is_bot: node
            .pointer("/actor/__typename")
            .and_then(serde_json::Value::as_str)
            == Some("Bot"),
    };
    let date = s("/createdAt");
    // A referenced PR/issue under `base` → (kind, number, title, owner/name).
    let entity = |base: &str| {
        let kind = match node
            .pointer(&format!("{base}/__typename"))
            .and_then(serde_json::Value::as_str)
        {
            Some("PullRequest") => "pr",
            Some("Issue") => "issue",
            _ => "",
        };
        (
            kind.to_string(),
            node.pointer(&format!("{base}/number"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
            s(&format!("{base}/title")),
            s(&format!("{base}/repository/nameWithOwner")),
        )
    };
    match typename {
        "HeadRefForcePushedEvent" => Some(ForgeTimelineEventOut::ForcePushed {
            before: s("/beforeCommit/oid"),
            after: s("/afterCommit/oid"),
            actor,
            date,
        }),
        "LabeledEvent" | "UnlabeledEvent" => Some(ForgeTimelineEventOut::Labeled {
            label: s("/label/name"),
            color: s("/label/color"),
            added: typename == "LabeledEvent",
            actor,
            date,
        }),
        "ReviewRequestedEvent" => {
            // requestedReviewer is a User (login) or a Team (slug); it can also be
            // null (the requested entity was deleted) → empty reviewer.
            let reviewer = {
                let user = s("/requestedReviewer/login");
                if user.is_empty() {
                    s("/requestedReviewer/slug")
                } else {
                    user
                }
            };
            Some(ForgeTimelineEventOut::ReviewRequested {
                reviewer,
                actor,
                date,
            })
        }
        "ReadyForReviewEvent" => Some(ForgeTimelineEventOut::ReadyForReview { actor, date }),
        "ConvertToDraftEvent" => Some(ForgeTimelineEventOut::ConvertToDraft { actor, date }),
        "ClosedEvent" => Some(ForgeTimelineEventOut::Closed {
            actor,
            // GraphQL sends COMPLETED / NOT_PLANNED / DUPLICATE on issues and nothing
            // on PRs; the wire contract is lowercase.
            state_reason: s("/stateReason").to_lowercase(),
            date,
        }),
        "ReopenedEvent" => Some(ForgeTimelineEventOut::Reopened { actor, date }),
        "MergedEvent" => {
            let commit_oid = node
                .pointer("/commit/oid")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            Some(ForgeTimelineEventOut::Merged {
                actor,
                commit_oid,
                date,
            })
        }
        "RenamedTitleEvent" => Some(ForgeTimelineEventOut::Renamed {
            previous: s("/previousTitle"),
            current: s("/currentTitle"),
            actor,
            date,
        }),
        "AssignedEvent" | "UnassignedEvent" => Some(ForgeTimelineEventOut::Assigned {
            assignee: s("/assignee/login"),
            added: typename == "AssignedEvent",
            actor,
            date,
        }),
        "MilestonedEvent" | "DemilestonedEvent" => Some(ForgeTimelineEventOut::Milestoned {
            milestone: s("/milestoneTitle"),
            added: typename == "MilestonedEvent",
            actor,
            date,
        }),
        "CrossReferencedEvent" => {
            let (source_kind, source_number, source_title, source_repo) = entity("/source");
            Some(ForgeTimelineEventOut::CrossReferenced {
                source_kind,
                source_number,
                source_title,
                source_repo,
                will_close: node
                    .pointer("/willCloseTarget")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false),
                actor,
                date,
            })
        }
        "ConnectedEvent" | "DisconnectedEvent" => {
            // Probed live: on a ConnectedEvent `source` is the issue the event sits on
            // and `subject` is the linked PR — so prefer `subject`, falling back to
            // `source` only when it carries no number.
            let subject = entity("/subject");
            let (source_kind, source_number, source_title, source_repo) = if subject.1 != 0 {
                subject
            } else {
                entity("/source")
            };
            Some(ForgeTimelineEventOut::Connected {
                source_kind,
                source_number,
                source_title,
                source_repo,
                added: typename == "ConnectedEvent",
                actor,
                date,
            })
        }
        "PinnedEvent" | "UnpinnedEvent" => Some(ForgeTimelineEventOut::Pinned {
            added: typename == "PinnedEvent",
            actor,
            date,
        }),
        "LockedEvent" => Some(ForgeTimelineEventOut::Locked {
            locked: true,
            // GraphQL's LockReason is an uppercase enum (OFF_TOPIC, TOO_HEATED,
            // RESOLVED, SPAM); the wire contract is lowercase, like `state_reason`.
            reason: s("/lockReason").to_lowercase(),
            actor,
            date,
        }),
        "UnlockedEvent" => Some(ForgeTimelineEventOut::Locked {
            locked: false,
            reason: String::new(),
            actor,
            date,
        }),
        "TransferredEvent" => Some(ForgeTimelineEventOut::Transferred {
            from_repo: s("/fromRepository/nameWithOwner"),
            actor,
            date,
        }),
        "MarkedAsDuplicateEvent" => {
            let (canonical_kind, canonical_number, _, canonical_repo) = entity("/canonical");
            Some(ForgeTimelineEventOut::MarkedAsDuplicate {
                canonical_kind,
                canonical_number,
                canonical_repo,
                actor,
                date,
            })
        }
        _ => None,
    }
}

/// The PR's activity timeline — force-pushes, label changes, review requests, state
/// changes — for the Conversation tab; GitHub's arm of `forge_pr_timeline`. Nodes
/// arrive oldest→newest and that order is preserved. GitHub never emits the
/// `Approved`/`ChangesRequested`/`Unapproved` kinds (its reviews render as cards),
/// so `map_timeline_node` has no arms for them.
pub async fn pr_timeline(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<ForgeTimelineEventOut>> {
    let (owner, name) = repo_owner_name(repo_path, lens).await?;
    let out = run_gh(
        Some(repo_path),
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
            &format!("query={PR_TIMELINE_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request timeline",
            format!("could not parse pr timeline: {e}"),
        )
    })?;
    let nodes = value
        .pointer("/data/repository/pullRequest/timelineItems/nodes")
        .and_then(serde_json::Value::as_array);
    Ok(nodes
        .map(|ns| ns.iter().filter_map(map_timeline_node).collect())
        .unwrap_or_default())
}

/// The PR's full unified diff (`gh pr diff`), capped for the webview; the frontend
/// splits it per file.
///
/// Past 300 files GitHub refuses the `.diff` media type with HTTP 406 `too_large`
/// and `gh pr diff` fails outright — on that specific failure we reconstruct from
/// the paginated files API (`gh_pr_diff_from_files`). Any other error propagates raw.
pub async fn gh_pr_diff(repo_path: String, number: u64, lens: Option<String>) -> AppResult<String> {
    // Lens slug for the diff; the files-API fallback inherits it via `gh_pr_diff_from_files`.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let out = match run_gh(
        Some(&repo_path),
        &["pr", "diff", &number.to_string(), "--repo", &slug],
        GH_TIMEOUT,
    )
    .await
    {
        Ok(out) => out,
        Err(e) if is_diff_too_large(&e.to_string()) => {
            // Reconstruct from the files API; if THAT fails, surface its error raw.
            return gh_pr_diff_from_files(&repo_path, number, lens.as_deref()).await;
        }
        Err(e) => return Err(e),
    };
    let (text, _) = crate::git::diff::truncate_at_char_boundary(out.stdout_lossy(), 2_000_000);
    Ok(text)
}

/// Validate a commit oid before it's interpolated into an API path — a hex sha
/// (git allows abbreviated ones, so length isn't fixed). Rejects empty / non-hex
/// values before any network call rather than passing a guessed path to gh.
fn validate_commit_oid(oid: &str) -> AppResult<()> {
    if oid.is_empty() || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::InvalidArgument(format!(
            "invalid commit id: {oid}"
        )));
    }
    Ok(())
}

/// The unified diff of ONE commit (`gh api repos/<slug>/commits/{oid}` with the
/// `application/vnd.github.diff` media type), capped like `gh_pr_diff`.
///
/// Origin-pinned (this fn takes no `lens`) even for an upstream-only SHA the History
/// tab surfaces on a fork: GitHub's fork-network storage serves ANY network SHA via
/// the fork's own commits endpoint, so the pin does not 404. The commit-comment ops
/// around it all resolve through the lens (default origin) instead — a comment lives
/// in one repo's namespace, so list/create/edit/delete must agree on which repo.
pub async fn commit_diff(repo_path: &str, oid: &str) -> AppResult<String> {
    validate_commit_oid(oid)?;
    let slug = crate::github::gh_origin_slug(repo_path).await?;
    let endpoint = format!("repos/{slug}/commits/{oid}");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "-H",
            "Accept: application/vnd.github.diff",
            &endpoint,
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let (text, _) = crate::git::diff::truncate_at_char_boundary(out.stdout_lossy(), 2_000_000);
    Ok(text)
}

fn optional_viewer_login(result: AppResult<String>) -> Option<String> {
    result
        .ok()
        .map(|login| login.trim().to_string())
        .filter(|login| !login.is_empty())
}

/// The signed-in user's login, resolved TOLERANTLY (`gh api user -q .login`) — any
/// failure yields `None`, so a commit comment's `viewer_did_author` falls back to
/// `false` (edit/delete hidden) rather than wrongly claiming authorship. Never
/// returns an empty string. Mirrors gitlab.rs's `current_user_login`.
async fn current_login(repo_path: &str) -> Option<String> {
    optional_viewer_login(viewer_login_core(Some(repo_path), GH_NETWORK_TIMEOUT).await)
}

/// One commit comment as the REST list returns it. Every field tolerant/defaulted
/// (untrusted API JSON) — `line` is often null (map as-is), `position` nullable.
#[derive(Deserialize)]
struct GhCommitComment {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    user: Option<RawLogin>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    line: Option<u64>,
    #[serde(default)]
    position: Option<u64>,
}

/// List a commit's comments (`GET repos/{o}/{r}/commits/{sha}/comments`, paginated
/// via the `--slurp` idiom). `viewer_did_author` compares each author against the
/// tolerantly-resolved current login.
pub async fn commit_comments(
    repo_path: &str,
    sha: &str,
    lens: Option<&str>,
) -> AppResult<Vec<CommitCommentOut>> {
    validate_commit_oid(sha)?;
    // Lens-resolved, default origin: a fork reads its OWN comment namespace, not the parent's.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let viewer = current_login(repo_path).await;
    let endpoint = format!("repos/{slug}/commits/{sha}/comments");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "--paginate",
            "--slurp",
            "-X",
            "GET",
            &endpoint,
            "-f",
            "per_page=100",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    // `--slurp` yields `[[...page1...],[...page2...]]`; flatten.
    let pages: Vec<Vec<GhCommitComment>> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the commit comments",
                format!("could not parse the commit comments: {e}"),
            )
        })?;
    Ok(pages
        .into_iter()
        .flatten()
        .map(|c| {
            let author = c.user.map(|u| u.login).unwrap_or_default();
            CommitCommentOut {
                viewer_did_author: viewer
                    .as_deref()
                    .is_some_and(|v| !author.is_empty() && author == v),
                id: c.id.to_string(),
                author,
                body: c.body,
                created_at: c.created_at,
                path: c.path,
                line: c.line,
                // GitHub commit comments have no multi-line range concept.
                start_line: None,
                position: c.position,
            }
        })
        .collect())
}

/// Post a comment on a commit (`POST repos/<slug>/commits/{sha}/comments`). A
/// whole-commit comment sends only `body`; an anchored one adds `path` + `position`
/// (GitHub's diff-position, computed by the frontend — `line` is ignored here).
/// Lens-resolved (default origin): on a fork, GitHub's fork-network storage lets you
/// comment on any network SHA and the thread is that repo's own.
pub async fn commit_comment_create(
    repo_path: &str,
    sha: &str,
    body: &str,
    path: Option<&str>,
    position: Option<u64>,
    lens: Option<&str>,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    validate_commit_oid(sha)?;
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/commits/{sha}/comments");
    let mut payload = serde_json::json!({ "body": body });
    if let (Some(p), Some(pos)) = (path, position) {
        payload["path"] = serde_json::Value::String(p.to_string());
        payload["position"] = serde_json::Value::from(pos);
    }
    run_gh_input(
        Some(repo_path),
        &["api", "-X", "POST", &endpoint, "--input", "-"],
        &payload.to_string(),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Posted))?;
    Ok(())
}

/// Edit a commit comment (`PATCH repos/{o}/{r}/comments/{id}`). Empty-body guard +
/// id parse run before the request.
pub async fn commit_comment_edit(
    repo_path: &str,
    comment_id: &str,
    body: &str,
    lens: Option<&str>,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let id: u64 = comment_id
        .trim()
        .parse()
        .map_err(|_| AppError::InvalidArgument(format!("invalid comment id: {comment_id}")))?;
    // A comment must be edited on the repo it was created on, so this inherits the same
    // lens resolution as list/create.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/comments/{id}");
    let payload = serde_json::json!({ "body": body });
    run_gh_input(
        Some(repo_path),
        &["api", "-X", "PATCH", &endpoint, "--input", "-"],
        &payload.to_string(),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Saved("comment"))
    })?;
    Ok(())
}

/// Delete a commit comment (`DELETE repos/{o}/{r}/comments/{id}`). Id parse runs
/// before the request.
pub async fn commit_comment_delete(
    repo_path: &str,
    comment_id: &str,
    lens: Option<&str>,
) -> AppResult<()> {
    let id: u64 = comment_id
        .trim()
        .parse()
        .map_err(|_| AppError::InvalidArgument(format!("invalid comment id: {comment_id}")))?;
    // A comment must be deleted on the repo it was created on, so this inherits the same
    // lens resolution as list/create.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/comments/{id}");
    run_gh(
        Some(repo_path),
        &["api", "-X", "DELETE", &endpoint],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Resolve a PR's head commit oid (`gh pr view {n} --json headRefOid`). Used to
/// anchor a new inline review comment/thread to the current head — the commits list
/// caps at 100, so this dedicated read is the reliable source.
async fn head_ref_oid(repo_path: &str, number: u64, lens: Option<&str>) -> AppResult<String> {
    // Inherit the lens so the PR resolves against the same repo as the write below.
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let out = run_gh(
        Some(repo_path),
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            &slug,
            "--json",
            "headRefOid",
            "-q",
            ".headRefOid",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let oid = out.stdout_lossy().trim().to_string();
    if oid.is_empty() {
        return Err(AppError::Gh(
            "could not resolve the pull request head commit".into(),
        ));
    }
    Ok(oid)
}

/// Map the neutral side `"new"`/`"old"` onto GitHub's `RIGHT`/`LEFT`.
fn gh_side(side: &str) -> AppResult<&'static str> {
    match side {
        "new" => Ok("RIGHT"),
        "old" => Ok("LEFT"),
        other => Err(AppError::InvalidArgument(format!("invalid side: {other}"))),
    }
}

/// Create a NEW file:line-anchored review thread on a PR (`POST
/// repos/{o}/{r}/pulls/{n}/comments` via `--input -`). `side` is `"new"`/`"old"`;
/// `start_line` (GitHub-only multi-line range) adds `start_line` + `start_side`.
/// The head oid is resolved internally. Plain fn (called by the forge dispatch).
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
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    if path.is_empty() {
        return Err(AppError::InvalidArgument("a file path is required".into()));
    }
    let gh_side = gh_side(side)?;
    let commit_id = head_ref_oid(repo_path, number, lens).await?;
    let mut payload = serde_json::json!({
        "body": body,
        "commit_id": commit_id,
        "path": path,
        "line": line,
        "side": gh_side,
    });
    if let Some(start) = start_line {
        payload["start_line"] = serde_json::Value::from(start);
        payload["start_side"] = serde_json::Value::String(gh_side.to_string());
    }
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}/comments");
    run_gh_input(
        Some(repo_path),
        &["api", "-X", "POST", &endpoint, "--input", "-"],
        &payload.to_string(),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Posted))?;
    Ok(())
}

/// Submit a review in ONE atomic call (`POST repos/{o}/{r}/pulls/{n}/reviews`).
/// `verdict` → GitHub `event` (COMMENT/APPROVE/REQUEST_CHANGES). The summary is
/// omitted when empty — GitHub's docs claim body is required for COMMENT, so we let
/// its 422 surface verbatim rather than substituting placeholder text. Verdict
/// guards run in the dispatch. GitHub is atomic → posted == total.
pub async fn review_submit(
    repo_path: &str,
    number: u64,
    verdict: &str,
    summary: Option<&str>,
    comments: &[DraftCommentIn],
    lens: Option<&str>,
) -> AppResult<ReviewSubmitOut> {
    let event = match verdict {
        "comment" => "COMMENT",
        "approve" => "APPROVE",
        "request_changes" => "REQUEST_CHANGES",
        other => {
            return Err(AppError::InvalidArgument(format!(
                "invalid verdict: {other}"
            )))
        }
    };
    // The head is read at submit time, like `thread_create`, so inline comments anchor
    // to the head the forge names then.
    let commit_id = head_ref_oid(repo_path, number, lens).await?;
    let mut payload = serde_json::json!({ "event": event, "commit_id": commit_id });
    if let Some(s) = summary.filter(|s| !s.trim().is_empty()) {
        payload["body"] = serde_json::Value::String(s.to_string());
    }
    let mut arr: Vec<serde_json::Value> = Vec::with_capacity(comments.len());
    for c in comments {
        let side = gh_side(&c.side)?;
        let mut o = serde_json::json!({
            "path": c.path,
            "line": c.line,
            "side": side,
            "body": c.body,
        });
        if let Some(start) = c.start_line {
            o["start_line"] = serde_json::Value::from(start);
            o["start_side"] = serde_json::Value::String(side.to_string());
        }
        arr.push(o);
    }
    if !arr.is_empty() {
        payload["comments"] = serde_json::Value::Array(arr);
    }
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}/reviews");
    run_gh_input(
        Some(repo_path),
        &["api", "-X", "POST", &endpoint, "--input", "-"],
        &payload.to_string(),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    let total = comments.len() as u32;
    Ok(ReviewSubmitOut {
        posted: total,
        total,
        verdict_applied: verdict != "comment",
    })
}

/// True when `gh pr diff` failed with GitHub's "diff exceeds 300 files" refusal
/// (HTTP 406 `too_large`). Matched generously within that family — but only that
/// family — so a real too-large diff degrades to the files-API fallback while
/// every other failure keeps propagating raw.
fn is_diff_too_large(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    m.contains("too_large")
        || m.contains("exceeded the maximum number of files")
        || m.contains("http 406")
        || m.contains("status code 406")
}

/// One entry from `repos/{owner}/{repo}/pulls/<n>/files`. Every field is
/// optional + defaulted so one malformed entry in the (CLI-produced) JSON can't
/// sink the whole reconstruction.
#[derive(Deserialize, Default)]
struct GhPrFile {
    #[serde(default, deserialize_with = "null_to_default")]
    filename: String,
    #[serde(default)]
    previous_filename: Option<String>,
    /// added / removed / modified / renamed / changed / copied / unchanged.
    #[serde(default, deserialize_with = "null_to_default")]
    status: String,
    /// The `@@` hunks only — GitHub omits this for binary or individually-huge
    /// files. We synthesize the `---`/`+++` header lines ourselves.
    #[serde(default)]
    patch: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    additions: u32,
    #[serde(default, deserialize_with = "null_to_default")]
    deletions: u32,
    /// The file's blob id (the pre-image's on a removal). The one field that tells
    /// an empty file from a binary: both arrive as 0/0 with no `patch`.
    #[serde(default, deserialize_with = "null_to_default")]
    sha: String,
}

/// git's id for the empty blob.
const EMPTY_BLOB_SHA: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/// Fetches changed files past the GraphQL 100-item cap via the paginated REST API.
/// REST stops at [`GH_REST_PR_FILES_CEILING`]; the view fold reports that ceiling.
/// Also used to reconstruct the diff when `gh pr diff` cannot serve it.
async fn gh_pr_files_paginated(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<GhPrFile>> {
    // Inherit the caller's lens — this top-up must resolve to the SAME repo
    // `gh_pr_view` resolved the PR number against. `--paginate` alone emits one JSON
    // array PER PAGE (unparseable as a single Vec); `--slurp` wraps them into an
    // array of arrays, which we flatten. (gh 2.44+.)
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}/files");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "--paginate",
            "--slurp",
            "-X",
            "GET",
            &endpoint,
            "-f",
            "per_page=100",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;

    // `--slurp` yields `[[...page1...],[...page2...]]`; flatten to the file list.
    let pages: Vec<Vec<GhPrFile>> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request's files",
            format!("could not parse the PR file list: {e}"),
        )
    })?;
    Ok(pages.into_iter().flatten().collect())
}

// --- PR-view list top-ups: commits / reviews / conversation comments -------
//
// `gh pr view --json {commits,reviews,comments}` reads GraphQL connections capped
// at 100, so a PR with more silently shows the first 100 as complete. Each helper
// completes the list from REST (best-effort), and a pure `*_to_out` mapper turns a
// REST row into the same Out shape the GraphQL arm produces.

/// One entry from `repos/{owner}/{repo}/pulls/<n>/commits`. Fields optional +
/// defaulted so one malformed row can't sink the reconstruction.
#[derive(Deserialize, Default)]
struct GhPrRestCommit {
    /// The commit's sha → the Out `oid`, matching the GraphQL arm. (Unlike reviews
    /// and comments, a commit's `node_id` plays no role in the Out shape.)
    #[serde(default)]
    sha: String,
    #[serde(default)]
    commit: GhPrRestCommitInner,
    /// The GitHub *account* that authored (may be null for a non-user commit);
    /// its `login` is the fallback display name.
    #[serde(default)]
    author: Option<RawLogin>,
}

#[derive(Deserialize, Default)]
struct GhPrRestCommitInner {
    #[serde(default)]
    message: String,
    #[serde(default)]
    author: GhPrRestCommitGitAuthor,
}

#[derive(Deserialize, Default)]
struct GhPrRestCommitGitAuthor {
    #[serde(default)]
    name: String,
    #[serde(default)]
    date: String,
}

/// One entry from `repos/{owner}/{repo}/pulls/<n>/reviews`.
#[derive(Deserialize, Default)]
struct GhPrRestReview {
    /// GraphQL node id — mapped into the Out `id` (matches the GraphQL arm's
    /// `PRR_…` review node id, which thread-comment rows point back at).
    #[serde(default)]
    node_id: String,
    #[serde(default)]
    user: Option<RawLogin>,
    /// Already APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED / PENDING —
    /// same vocabulary the GraphQL `state` arm carries, so it passes straight
    /// through.
    #[serde(default)]
    state: String,
    #[serde(default)]
    body: String,
    /// A PENDING review has no submit time, and GitHub REST spells that as literal
    /// JSON `null` — `#[serde(default)]` only fills an ABSENT key, so an explicit
    /// `null` needs `Option` to avoid failing the whole paginated deserialization.
    #[serde(default)]
    submitted_at: Option<String>,
}

/// One entry from `repos/{owner}/{repo}/issues/<n>/comments` — the PR's
/// conversation (issue) comments.
#[derive(Deserialize, Default)]
struct GhPrRestComment {
    /// GraphQL node id — mapped into the Out `id` (the ≤100 path uses GraphQL
    /// node ids).
    #[serde(default)]
    node_id: String,
    #[serde(default)]
    user: Option<RawLogin>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    html_url: String,
}

/// Map a REST commit row to the PR-view commit shape, mirroring the GraphQL arm:
/// message split by [`split_commit_message`], git author date, and the git author
/// name falling back to the GitHub account login.
fn rest_commit_to_out(c: GhPrRestCommit) -> PrCommitOut {
    let (headline, message_body) = split_commit_message(&c.commit.message);
    let git_name = c.commit.author.name;
    let author = if git_name.is_empty() {
        c.author.map(|a| a.login).unwrap_or_default()
    } else {
        git_name
    };
    PrCommitOut {
        oid: c.sha,
        headline,
        message_body,
        date: c.commit.author.date,
        author,
    }
}

/// Split a commit message into (headline, body) with GraphQL
/// messageHeadline/messageBody semantics: headline = first line; body = everything
/// after the first blank line (no blank line ⇒ no body, even if wrapped).
fn split_commit_message(message: &str) -> (String, String) {
    let headline = message.lines().next().unwrap_or("").to_string();
    let body = message
        .split_once("\n\n")
        .map(|(_, rest)| rest.trim_end_matches('\n').to_string())
        .unwrap_or_default();
    (headline, body)
}

/// Map a REST review row to the PR-view thread shape, mirroring the GraphQL
/// reviews arm (login → author, node_id → id, state/body/submitted_at through;
/// every other `PrThreadOut` field defaults exactly as the GraphQL arm does).
fn rest_review_to_out(r: GhPrRestReview) -> PrThreadOut {
    PrThreadOut {
        author: r.user.map(|u| u.login).unwrap_or_default(),
        author_avatar_url: String::new(),
        state: r.state,
        body: r.body,
        date: r.submitted_at.unwrap_or_default(),
        id: r.node_id,
        url: String::new(),
        viewer_did_author: false,
        is_minimized: false,
        minimized_reason: String::new(),
        review_id: String::new(),
    }
}

/// Map a REST conversation-comment row to the PR-view thread shape, mirroring the
/// GraphQL comments arm. `viewer_login` is the authenticated user's login
/// (resolved once per top-up); `viewer_did_author` is whether it wrote the
/// comment. REST issue comments carry no minimized state, so those default false.
fn rest_comment_to_out(c: GhPrRestComment, viewer_login: Option<&str>) -> PrThreadOut {
    let login = c.user.map(|u| u.login).unwrap_or_default();
    let viewer_did_author = viewer_login.is_some_and(|v| !v.is_empty() && v == login);
    PrThreadOut {
        author: login,
        author_avatar_url: String::new(),
        state: String::new(),
        body: c.body,
        date: c.created_at,
        id: c.node_id,
        url: c.html_url,
        viewer_did_author,
        is_minimized: false,
        minimized_reason: String::new(),
        // Conversation comments belong to no review.
        review_id: String::new(),
    }
}

/// Reads past the GraphQL 100-item cap in PR-view shape. REST pagination still
/// stops at [`GH_REST_PR_COMMITS_CEILING`]; the view fold reports that ceiling.
async fn gh_pr_commits_paginated(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<PrCommitOut>> {
    // Inherit the caller's lens — the SAME repo `gh_pr_view` resolved the number against (else 404).
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}/commits");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "--paginate",
            "--slurp",
            "-X",
            "GET",
            &endpoint,
            "-f",
            "per_page=100",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let pages: Vec<Vec<GhPrRestCommit>> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the pull request's commits",
                format!("could not parse the PR commit list: {e}"),
            )
        })?;
    Ok(pages
        .into_iter()
        .flatten()
        .map(rest_commit_to_out)
        .collect())
}

/// Completes the PR's review list via the paginated reviews REST API, past the
/// 100-item GraphQL cap. Returns rows in the PR-view thread shape.
async fn gh_pr_reviews_paginated(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<PrThreadOut>> {
    // Inherit the caller's lens — the SAME repo `gh_pr_view` resolved the number against (else 404).
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/pulls/{number}/reviews");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "--paginate",
            "--slurp",
            "-X",
            "GET",
            &endpoint,
            "-f",
            "per_page=100",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let pages: Vec<Vec<GhPrRestReview>> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the pull request's reviews",
                format!("could not parse the PR review list: {e}"),
            )
        })?;
    Ok(pages
        .into_iter()
        .flatten()
        .map(rest_review_to_out)
        .collect())
}

/// Completes the PR's conversation-comment list via the paginated issue-comments
/// REST API (a PR's conversation comments are issue comments), past the 100-item
/// GraphQL cap. Resolves the authenticated login once (best-effort) to set
/// `viewer_did_author`. Returns rows in the PR-view thread shape.
async fn gh_pr_comments_paginated(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<Vec<PrThreadOut>> {
    // Inherit the caller's lens — the SAME repo `gh_pr_view` resolved the number against (else 404).
    let slug = crate::github::gh_lens_slug(repo_path, lens).await?;
    let endpoint = format!("repos/{slug}/issues/{number}/comments");
    let out = run_gh(
        Some(repo_path),
        &[
            "api",
            "--paginate",
            "--slurp",
            "-X",
            "GET",
            &endpoint,
            "-f",
            "per_page=100",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let pages: Vec<Vec<GhPrRestComment>> =
        serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the pull request's comments",
                format!("could not parse the PR comment list: {e}"),
            )
        })?;
    // Resolve the viewer login once, only now that this top-up fired. Best-effort:
    // a failed probe leaves `viewer_did_author` false (no edit affordance).
    let viewer_login = optional_viewer_login(viewer_login_core(Some(repo_path), GH_TIMEOUT).await);
    Ok(pages
        .into_iter()
        .flatten()
        .map(|c| rest_comment_to_out(c, viewer_login.as_deref()))
        .collect())
}

/// Fetches the PR's changed files via the paginated files API and rebuilds a
/// unified diff from them, in the same `git`-style format `gh pr diff` produces
/// so the frontend diff viewer parses it identically. This is the >300-file
/// fallback for `gh_pr_diff`.
async fn gh_pr_diff_from_files(
    repo_path: &str,
    number: u64,
    lens: Option<&str>,
) -> AppResult<String> {
    let files = gh_pr_files_paginated(repo_path, number, lens).await?;
    let diff = reconstruct_pr_diff(&files);
    let (text, _) = crate::git::diff::truncate_at_char_boundary(diff, 2_000_000);
    Ok(text)
}

/// Rebuild a full unified diff from GitHub files-API entries in the same git-style
/// format `gh pr diff` produces, so the frontend splitter (which keys on
/// `diff --git` / `+++ b/<path>`) parses both identically. GitHub's `patch` carries
/// only the `@@` hunks, so the `diff --git`/`---`/`+++` headers are synthesized here.
fn reconstruct_pr_diff(files: &[GhPrFile]) -> String {
    let mut out = String::new();
    for f in files {
        if f.filename.is_empty() {
            continue;
        }
        let new_path = f.filename.as_str();
        let is_added = f.status == "added";
        let is_removed = f.status == "removed";
        let pair_kind = match f.status.as_str() {
            "renamed" => Some("rename"),
            "copied" => Some("copy"),
            _ => None,
        };
        // a/ side = pre-change path (previous filename on a rename or copy).
        let old_path = if pair_kind.is_some() {
            f.previous_filename.as_deref().unwrap_or(new_path)
        } else {
            new_path
        };
        let pair_kind = pair_kind.filter(|_| old_path != new_path);

        // Every name rides git's C-quoting, so a control byte in a path can't
        // break a line and forge a header the splitter would key on.
        let a_label = c_quote_label("a/", old_path);
        let b_label = c_quote_label("b/", new_path);
        out.push_str(&format!("diff --git {a_label} {b_label}\n"));
        if let Some(kind) = pair_kind {
            out.push_str(&format!(
                "{kind} from {}\n{kind} to {}\n",
                c_quote_path(old_path),
                c_quote_path(new_path)
            ));
        }
        if is_added {
            out.push_str("new file mode 100644\n");
        } else if is_removed {
            out.push_str("deleted file mode 100644\n");
        }

        // git names a missing side `/dev/null` in both the hunk header and the binary marker.
        let minus = if is_added {
            "/dev/null"
        } else {
            a_label.as_str()
        };
        let plus = if is_removed {
            "/dev/null"
        } else {
            b_label.as_str()
        };
        match &f.patch {
            Some(patch) if !patch.is_empty() => {
                out.push_str(&format!("--- {minus}\n+++ {plus}\n"));
                out.push_str(patch);
                if !patch.ends_with('\n') {
                    out.push('\n');
                }
            }
            // No hunks: a header-only change, a binary, or an individually-huge
            // file GitHub dropped the patch for. A 0/0 rename/copy and a provably
            // empty added/removed file stay header-only, as git writes them (a
            // renamed binary whose content also changed reads as a pure rename:
            // the API gives no pre-image sha to tell). Everything else, mode-only
            // changes included (the API carries no modes), keeps git's marker.
            _ => {
                let empty_blob = f.sha == EMPTY_BLOB_SHA;
                let header_only = (pair_kind.is_some() && f.additions == 0 && f.deletions == 0)
                    || (is_added && f.additions == 0 && empty_blob)
                    || (is_removed && f.deletions == 0 && empty_blob);
                if !header_only {
                    out.push_str(&format!("Binary files {minus} and {plus} differ\n"));
                }
            }
        }
    }
    out
}

/// One external (third-party) review item harvested from a GitHub PR — a submitted
/// review body, a line-anchored inline review comment, or a conversation comment —
/// with each author's bot flag. The frontend decides which authors count as AI
/// reviewers and how to format them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalReviewItem {
    /// "review" (PR-level review body), "inline" (line-anchored review comment),
    /// "reply" (a follow-up comment beneath an inline finding — e.g. a human triage
    /// refutation, inheriting its thread's path/line), or "comment" (top-level
    /// conversation comment).
    pub kind: String,
    /// The author's GitHub login (e.g. "coderabbitai", "copilot-pull-request-reviewer").
    pub author: String,
    /// Whether the author is a GitHub App / bot (GraphQL `__typename == "Bot"`).
    pub is_bot: bool,
    pub body: String,
    /// File path for `inline` items ("" otherwise).
    pub path: String,
    /// 1-based line for `inline` items (0 when unknown / the line is outdated).
    pub line: u32,
    /// The commit OID the item was made against ("" when unknown) — for staleness.
    pub commit_sha: String,
    /// Submitted-review state (APPROVED / CHANGES_REQUESTED / COMMENTED) for
    /// `review` items; "" otherwise.
    pub state: String,
    /// For `inline` items: GitHub's own thread flags. `is_outdated` means the
    /// anchored line moved since the comment was made.
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub created_at: String,
}

/// A bounded external-review read; consumers must not infer completeness from row
/// count. `items_truncated` means the list MAY be incomplete (an exact-cap list can be whole).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalReviewsOut {
    pub items: Vec<ExternalReviewItem>,
    pub items_truncated: bool,
}

/// Whether any connection the external-reviews harvest reads reported a further page:
/// the PR's reviews, review threads, and conversation comments, or any thread's inner
/// comments. Absent `pageInfo` reads as false. The inner arm deliberately over-discloses
/// for the external prompt section (which drops replies): the flag describes the items
/// payload, replies included, for the wire's own honesty and its future consumers.
fn external_reviews_truncated(pr: Option<&serde_json::Value>) -> bool {
    let Some(pr) = pr else {
        return false;
    };
    let more =
        |v: &serde_json::Value, p: &str| v.pointer(p).and_then(|x| x.as_bool()).unwrap_or(false);
    more(pr, "/reviews/pageInfo/hasNextPage")
        || more(pr, "/reviewThreads/pageInfo/hasNextPage")
        || more(pr, "/comments/pageInfo/hasNextPage")
        || pr
            .pointer("/reviewThreads/nodes")
            .and_then(|v| v.as_array())
            .is_some_and(|ts| ts.iter().any(|t| more(t, "/comments/pageInfo/hasNextPage")))
}

/// Map the `reviewThreads/nodes` array onto `ExternalReviewItem`s — the pure core of
/// `gh_pr_external_reviews`'s inline/reply harvest. Per thread: the first NON-EMPTY
/// comment is the opener (`inline`); every non-empty comment after it is a `reply`
/// inheriting the thread's path/line/isResolved/isOutdated. Empty bodies are skipped,
/// so an empty-bodied opener PROMOTES the first real comment rather than orphaning
/// replies with no opener.
fn external_items_from_thread_nodes(nodes: &[serde_json::Value]) -> Vec<ExternalReviewItem> {
    let str_at = |v: &serde_json::Value, p: &str| {
        v.pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let is_bot =
        |v: &serde_json::Value, p: &str| v.pointer(p).and_then(|x| x.as_str()) == Some("Bot");

    let mut items: Vec<ExternalReviewItem> = Vec::new();
    for t in nodes {
        let Some(comments) = t.pointer("/comments/nodes").and_then(|v| v.as_array()) else {
            continue;
        };
        // Convert to `u64` BEFORE the `originalLine` fallback — a present-but-null
        // `line` would otherwise swallow it (see `gh_pr_review_threads`).
        let line = t
            .pointer("/line")
            .and_then(|x| x.as_u64())
            .or_else(|| t.pointer("/originalLine").and_then(|x| x.as_u64()))
            .unwrap_or(0) as u32;
        let path = str_at(t, "/path");
        let is_resolved = t
            .pointer("/isResolved")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        let is_outdated = t
            .pointer("/isOutdated")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        // `saw_opener` flips only after the first PUSHED item (see the doc above).
        let mut saw_opener = false;
        for c in comments {
            let body = str_at(c, "/body");
            if body.trim().is_empty() {
                continue;
            }
            let commit_sha = {
                let latest = str_at(c, "/commit/oid");
                if latest.is_empty() {
                    str_at(c, "/originalCommit/oid")
                } else {
                    latest
                }
            };
            let kind = if saw_opener { "reply" } else { "inline" };
            saw_opener = true;
            items.push(ExternalReviewItem {
                kind: kind.into(),
                author: str_at(c, "/author/login"),
                is_bot: is_bot(c, "/author/__typename"),
                body,
                path: path.clone(),
                line,
                commit_sha,
                state: String::new(),
                is_resolved,
                is_outdated,
                created_at: str_at(c, "/createdAt"),
            });
        }
    }
    items
}

/// All review activity on a PR — submitted reviews, inline review-thread comments
/// (opener + replies), and conversation comments — in one GraphQL round trip, each
/// tagged with its author's bot flag. This harvest returns ALL replies; the frontend
/// narrows them (external-context drops every `reply`; own-context keeps only replies
/// carrying GitDesktop's footer anchor), so only GitDesktop's own triage dispositions
/// reach the re-review prompt.
pub async fn gh_pr_external_reviews(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<ExternalReviewsOut> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    validate_graphql_embed(&owner, "repository owner")?;
    validate_graphql_embed(&name, "repository name")?;

    // `number` is a u64 (digits only), so it's safe to embed directly.
    let query = format!(
        r#"query{{ repository(owner:"{owner}", name:"{name}"){{ pullRequest(number:{number}){{ reviews(first:50){{ pageInfo{{ hasNextPage }} nodes{{ author{{ login __typename }} body state submittedAt commit{{ oid }} }} }} reviewThreads(first:100){{ pageInfo{{ hasNextPage }} nodes{{ isResolved isOutdated path line originalLine comments(first:20){{ pageInfo{{ hasNextPage }} nodes{{ author{{ login __typename }} body createdAt commit{{ oid }} originalCommit{{ oid }} }} }} }} }} comments(first:100){{ pageInfo{{ hasNextPage }} nodes{{ author{{ login __typename }} body createdAt }} }} }} }} }}"#
    );
    let out = run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={query}")],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the pull request's reviews",
            format!("could not parse the PR reviews: {e}"),
        )
    })?;
    let pr = value.pointer("/data/repository/pullRequest");

    let str_at = |v: &serde_json::Value, p: &str| {
        v.pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let is_bot =
        |v: &serde_json::Value, p: &str| v.pointer(p).and_then(|x| x.as_str()) == Some("Bot");

    let mut items: Vec<ExternalReviewItem> = Vec::new();

    // Submitted reviews (PR-level bodies) — a bot reviewer's summary review.
    if let Some(nodes) = pr
        .and_then(|p| p.pointer("/reviews/nodes"))
        .and_then(|v| v.as_array())
    {
        for n in nodes {
            let body = str_at(n, "/body");
            if body.trim().is_empty() {
                continue;
            }
            items.push(ExternalReviewItem {
                kind: "review".into(),
                author: str_at(n, "/author/login"),
                is_bot: is_bot(n, "/author/__typename"),
                body,
                path: String::new(),
                line: 0,
                commit_sha: str_at(n, "/commit/oid"),
                state: str_at(n, "/state"),
                is_resolved: false,
                is_outdated: false,
                created_at: str_at(n, "/submittedAt"),
            });
        }
    }

    // Inline review-thread findings (opener + its replies, thread-grouped in order)
    // — see `external_items_from_thread_nodes` for the opener rule.
    if let Some(nodes) = pr
        .and_then(|p| p.pointer("/reviewThreads/nodes"))
        .and_then(|v| v.as_array())
    {
        items.extend(external_items_from_thread_nodes(nodes));
    }

    // Top-level conversation comments — CodeRabbit posts its walkthrough/summary
    // here. The frontend keeps these only from known reviewer bots (CI / deploy
    // bots also post on this surface).
    if let Some(nodes) = pr
        .and_then(|p| p.pointer("/comments/nodes"))
        .and_then(|v| v.as_array())
    {
        for n in nodes {
            let body = str_at(n, "/body");
            if body.trim().is_empty() {
                continue;
            }
            items.push(ExternalReviewItem {
                kind: "comment".into(),
                author: str_at(n, "/author/login"),
                is_bot: is_bot(n, "/author/__typename"),
                body,
                path: String::new(),
                line: 0,
                commit_sha: String::new(),
                state: String::new(),
                is_resolved: false,
                is_outdated: false,
                created_at: str_at(n, "/createdAt"),
            });
        }
    }

    Ok(ExternalReviewsOut {
        items,
        items_truncated: external_reviews_truncated(pr),
    })
}

/// One page of a review thread's remaining replies. Same comment field set the main
/// `reviewThreads` query selects, so a topped-up reply maps identically to a first-page one.
const THREAD_REPLIES_TOPUP_QUERY: &str = "query($id: ID!, $cursor: String){ node(id: $id){ ... on PullRequestReviewThread { comments(first: 100, after: $cursor){ pageInfo{ hasNextPage endCursor } nodes{ id author{ login } body createdAt url viewerDidAuthor isMinimized minimizedReason diffHunk pullRequestReview{ id } } } } } }";

/// Fetches the remaining replies of a review thread whose inner `comments(first:50)`
/// connection reported `hasNextPage`, one `fetch_page(thread_id, cursor)` call per page.
/// Bounded at 5 extra pages (500 replies) — past that the tail truncates rather than
/// looping. Returns the rows plus whether replies remain unread (the bound hit, a page
/// reported more without a cursor, or a page carried no comments connection). `map` is
/// the main query's per-comment mapper, so shapes agree. Best-effort: callers keep the
/// first 50 on any error.
async fn gh_thread_comment_replies_topup<G, Fut>(
    thread_id: &str,
    after: &str,
    fetch_page: &mut G,
    map: impl Fn(&serde_json::Value) -> PrThreadOut,
) -> AppResult<(Vec<PrThreadOut>, bool)>
where
    G: FnMut(String, String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let mut extra: Vec<PrThreadOut> = Vec::new();
    let mut cursor = after.to_string();
    let mut more = false;
    for _ in 0..5 {
        let page = fetch_page(thread_id.to_string(), cursor.clone()).await?;
        let value: serde_json::Value = serde_json::from_str(&page).map_err(|e| {
            gh_unreadable(
                "the review replies",
                format!("could not parse the review-thread replies: {e}"),
            )
        })?;
        // A page with no readable comments connection (e.g. `node: null`) can't say the
        // replies ended, so it fails safe: they count as remaining.
        let Some(comments) = value
            .pointer("/data/node/comments")
            .filter(|c| c.is_object())
        else {
            more = true;
            break;
        };
        if let Some(nodes) = comments.pointer("/nodes").and_then(|v| v.as_array()) {
            extra.extend(nodes.iter().map(&map));
        }
        let has_next = comments
            .pointer("/pageInfo/hasNextPage")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let end_cursor = comments
            .pointer("/pageInfo/endCursor")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        more = has_next;
        if !has_next || end_cursor.is_empty() {
            break;
        }
        cursor = end_cursor.to_string();
    }
    Ok((extra, more))
}

/// File:line-anchored review threads on a PR — GitHub's `reviewThreads` mapped onto
/// the neutral `ReviewThreadOut`, each with its full reply chain (oldest first).
/// Empty-comment threads are skipped; line falls back to `originalLine`, then 0.
/// Follows the cursor up to 5 pages (500 threads). A thread with >50 replies is
/// topped up via [`gh_thread_comment_replies_topup`]; replies it cannot read in full
/// report through `threads_truncated` as well.
pub async fn gh_pr_review_threads(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<ReviewThreadsOut> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    validate_graphql_embed(&owner, "repository owner")?;
    validate_graphql_embed(&name, "repository name")?;

    // owner/name are validated remote-parse values and `number` is a u64 (digits
    // only), so all three are safe to embed. The pagination `cursor` is server-opaque
    // text, so it travels as a GraphQL VARIABLE (never format!-embedded).
    let query = format!(
        r#"query($cursor: String){{ repository(owner:"{owner}", name:"{name}"){{ pullRequest(number:{number}){{ reviewThreads(first:100, after:$cursor){{ pageInfo{{ endCursor hasNextPage }} nodes{{ id isResolved isOutdated diffSide line originalLine startLine originalStartLine path comments(first:50){{ pageInfo{{ hasNextPage endCursor }} nodes{{ id author{{ login }} body createdAt url viewerDidAuthor isMinimized minimizedReason diffHunk pullRequestReview{{ id }} }} }} }} }} }} }} }}"#
    );

    gh_review_threads_paged(
        |cursor| {
            let repo_path = &repo_path;
            let query = &query;
            async move {
                // Omit the first cursor: an absent GraphQL variable is null.
                let mut args: Vec<String> = vec![
                    "api".into(),
                    "graphql".into(),
                    "-f".into(),
                    format!("query={query}"),
                ];
                if let Some(c) = cursor {
                    args.push("-f".into());
                    args.push(format!("cursor={c}"));
                }
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = run_gh(Some(repo_path), &arg_refs, GH_NETWORK_TIMEOUT).await?;
                Ok(out.stdout_lossy())
            }
        },
        |thread_id, cursor| {
            let repo_path = &repo_path;
            async move {
                // Node id and cursor are server-opaque, so both travel as GraphQL
                // VARIABLES, never `format!`-embedded into the query.
                let out = run_gh(
                    Some(repo_path),
                    &[
                        "api",
                        "graphql",
                        "-f",
                        &format!("query={THREAD_REPLIES_TOPUP_QUERY}"),
                        "-f",
                        &format!("id={thread_id}"),
                        "-f",
                        &format!("cursor={cursor}"),
                    ],
                    GH_NETWORK_TIMEOUT,
                )
                .await?;
                Ok(out.stdout_lossy())
            }
        },
    )
    .await
}

/// The paging core of [`gh_pr_review_threads`]: `fetch_page(cursor)` returns one
/// `reviewThreads` page, `fetch_replies_page(thread_id, cursor)` one top-up page of a
/// thread's replies — both injectable so the walk is testable without `gh`.
async fn gh_review_threads_paged<F, Fut, G, GFut>(
    mut fetch_page: F,
    mut fetch_replies_page: G,
) -> AppResult<ReviewThreadsOut>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
    G: FnMut(String, String) -> GFut,
    GFut: std::future::Future<Output = AppResult<String>>,
{
    let str_at = |v: &serde_json::Value, p: &str| {
        v.pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let bool_at =
        |v: &serde_json::Value, p: &str| v.pointer(p).and_then(|x| x.as_bool()).unwrap_or(false);
    // One review-thread comment node → the neutral `PrThreadOut`. Shared with the
    // >50-reply top-up so both map identically.
    let map_comment = |c: &serde_json::Value| PrThreadOut {
        author: str_at(c, "/author/login"),
        author_avatar_url: String::new(),
        state: String::new(),
        body: str_at(c, "/body"),
        date: str_at(c, "/createdAt"),
        id: str_at(c, "/id"),
        url: str_at(c, "/url"),
        viewer_did_author: bool_at(c, "/viewerDidAuthor"),
        is_minimized: bool_at(c, "/isMinimized"),
        minimized_reason: str_at(c, "/minimizedReason"),
        // The comment's own owning review (nullable — a reply outside a batched
        // review still carries the empty wrapper review GitHub auto-creates).
        // `str_at` maps a present-but-null value to "".
        review_id: str_at(c, "/pullRequestReview/id"),
    };

    let mut threads: Vec<ReviewThreadOut> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut threads_truncated = false;
    // Kept apart from `threads_truncated`, which every page reassigns: a partial reply
    // chain on an early page must survive the later pages. Folded in at the return.
    let mut replies_truncated = false;
    // Bounded at 5 pages (500 threads) — a larger PR truncates rather than looping.
    for _ in 0..5 {
        let value: serde_json::Value =
            serde_json::from_str(&fetch_page(cursor).await?).map_err(|e| {
                gh_unreadable(
                    "the review threads",
                    format!("could not parse the PR review threads: {e}"),
                )
            })?;

        let review_threads = value.pointer("/data/repository/pullRequest/reviewThreads");
        if let Some(nodes) = review_threads
            .and_then(|rt| rt.pointer("/nodes"))
            .and_then(|v| v.as_array())
        {
            for t in nodes {
                let mut comments: Vec<PrThreadOut> = t
                    .pointer("/comments/nodes")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().map(&map_comment).collect())
                    .unwrap_or_default();
                // A thread with no comments carries no content to anchor — skip it.
                if comments.is_empty() {
                    continue;
                }
                // >50 replies: top up from the thread's node id (see
                // `gh_thread_comment_replies_topup`). Best-effort — keep the first 50 on
                // error — but every way the rest goes unread is reported, never silent.
                if bool_at(t, "/comments/pageInfo/hasNextPage") {
                    let inner_cursor = str_at(t, "/comments/pageInfo/endCursor");
                    let thread_id = str_at(t, "/id");
                    if inner_cursor.is_empty() || thread_id.is_empty() {
                        replies_truncated = true;
                    } else {
                        match gh_thread_comment_replies_topup(
                            &thread_id,
                            &inner_cursor,
                            &mut fetch_replies_page,
                            &map_comment,
                        )
                        .await
                        {
                            Ok((extra, more)) => {
                                comments.extend(extra);
                                replies_truncated |= more;
                            }
                            Err(_) => replies_truncated = true,
                        }
                    }
                }
                // NOTE: for OUTDATED threads GitHub returns the key present but JSON
                // null (`"line": null`), and `serde_json`'s `pointer` returns
                // `Some(Value::Null)` for a present-but-null key — NOT `None`. So the
                // fallback must convert to `u64` BEFORE `.or_else`, or a null `line`
                // would swallow the `originalLine` fallback and render line 0.
                let line = t
                    .pointer("/line")
                    .and_then(|x| x.as_u64())
                    .or_else(|| t.pointer("/originalLine").and_then(|x| x.as_u64()))
                    .unwrap_or(0) as u32;
                let start_line = t
                    .pointer("/startLine")
                    .and_then(|x| x.as_u64())
                    .or_else(|| t.pointer("/originalStartLine").and_then(|x| x.as_u64()))
                    .unwrap_or(0) as u32;
                let side = if str_at(t, "/diffSide") == "LEFT" {
                    "old"
                } else {
                    "new"
                };
                // The diff excerpt lives on the individual comments; the thread's
                // opener (first comment) carries the anchor hunk.
                let diff_hunk = str_at(t, "/comments/nodes/0/diffHunk");
                // The owning review's id, off the first comment's nullable
                // `pullRequestReview` (`str_at` maps null → "").
                let review_id = str_at(t, "/comments/nodes/0/pullRequestReview/id");
                threads.push(ReviewThreadOut {
                    id: str_at(t, "/id"),
                    path: str_at(t, "/path"),
                    line,
                    start_line,
                    side: side.into(),
                    is_resolved: bool_at(t, "/isResolved"),
                    is_outdated: bool_at(t, "/isOutdated"),
                    diff_hunk,
                    review_id,
                    comments,
                });
            }
        }

        // Advance only while GitHub reports another page AND hands back a cursor.
        let has_next = review_threads
            .and_then(|rt| rt.pointer("/pageInfo/hasNextPage"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        threads_truncated = has_next;
        let end_cursor = review_threads
            .and_then(|rt| rt.pointer("/pageInfo/endCursor"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !has_next || end_cursor.is_empty() {
            break;
        }
        cursor = Some(end_cursor.to_string());
    }
    Ok(ReviewThreadsOut {
        threads,
        threads_truncated: threads_truncated || replies_truncated,
    })
}

/// Replies in an existing review thread, addressed by its GraphQL node id. The id
/// and body travel as GraphQL variables (never format!-embedded) — the
/// injection-safe idiom `edit_comment` uses.
pub async fn gh_pr_reply_review_thread(
    repo_path: String,
    thread_id: String,
    body: String,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a reply is required".into()));
    }
    run_gh_input(
        Some(&repo_path),
        &GRAPHQL_INPUT_ARGS,
        &id_body_input(REPLY_THREAD_MUTATION, &thread_id, &body),
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Posted))?;
    Ok(())
}

const REPLY_THREAD_MUTATION: &str = "mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}";

/// Resolves or unresolves a review thread by its GraphQL node id.
pub async fn gh_pr_resolve_review_thread(
    repo_path: String,
    thread_id: String,
    resolved: bool,
) -> AppResult<()> {
    let query = if resolved {
        "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}"
    } else {
        "query=mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id}}}"
    };
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            query,
            "-f",
            &format!("id={thread_id}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// A subset of the GitHub REST `GET /repos/{slug}/pulls` item, enough to build a
/// [`PrInfo`] for the upstream-lens duplicate probe (see [`gh_prs_for_branch`]).
/// Tolerant serde over the untrusted REST payload.
#[derive(Deserialize)]
struct GhPrRestPull {
    number: u64,
    html_url: String,
    #[serde(default)]
    title: String,
    base: GhPrRestPullRef,
    head: GhPrRestPullRef,
    #[serde(default)]
    draft: bool,
}

#[derive(Deserialize)]
struct GhPrRestPullRef {
    #[serde(rename = "ref", default)]
    ref_name: String,
}

/// Map a REST `pulls` item onto the [`PrInfo`] the frontend already consumes. The
/// caller queries `state=open`, so every item here is open by construction — hence
/// the `"OPEN"` casing (matching what `gh pr list --json state` emits for the
/// origin path). Only the fields the compare-panel probe needs are populated.
fn rest_pull_to_pr_info(p: GhPrRestPull) -> PrInfo {
    PrInfo {
        number: p.number,
        url: p.html_url,
        title: p.title,
        base_ref_name: p.base.ref_name,
        head_ref_name: p.head.ref_name,
        is_draft: p.draft,
        state: "OPEN".to_string(),
        author: None,
        labels: Vec::new(),
        created_at: String::new(),
        head_sha: String::new(),
        // The duplicate probe only needs identity — stack membership is the PR
        // list's and the detail view's job, so none of these are probed here.
        stack: None,
        stack_unknown: false,
        cross_repository: false,
    }
}

/// The `gh api` argv reading open requests in `repo_slug` headed on `owner`'s `head`,
/// `per_page` rows when given. The filter rides raw `-f` fields under an explicit GET,
/// never the endpoint path: gh rewrites `:owner`, `:repo` and `:branch` inside a path, and
/// encodes a field's value itself, so `owner` and `head` go in unencoded. Pure.
fn pulls_by_head_args(
    repo_slug: &str,
    owner: &str,
    head: &str,
    per_page: Option<usize>,
) -> Vec<String> {
    let mut args = vec![
        "api".to_string(),
        "--method".into(),
        "GET".into(),
        format!("repos/{repo_slug}/pulls"),
        "-f".into(),
        format!("head={owner}:{head}"),
        "-f".into(),
        "state=open".into(),
    ];
    if let Some(n) = per_page {
        args.push("-f".into());
        args.push(format!("per_page={n}"));
    }
    args
}

/// The upstream-lens duplicate probe's read of `parent_slug`'s requests headed on
/// `fork_owner`'s `head`. Pure.
fn upstream_pulls_args(parent_slug: &str, fork_owner: &str, head: &str) -> Vec<String> {
    pulls_by_head_args(parent_slug, fork_owner, head, None)
}

/// The projection for the branch duplicate probe. `isCrossRepository` is load-bearing:
/// `gh pr list --head <branch>` matches a FORK PR by bare head name, so without the
/// marker a contributor's same-named branch reads as your own open PR.
const PRS_FOR_BRANCH_FIELDS: &str =
    "number,url,title,baseRefName,headRefName,isDraft,state,isCrossRepository";

/// Open PRs whose head is `head` (at most one per base) — lets the UI offer "View
/// pull request" instead of "Create".
///
/// `lens`: `None`/`Some("origin")` probes the fork's own PRs; `Some("upstream")`
/// probes the PARENT (the fork-contribution "did I already open this?" check).
///
/// The upstream arm does NOT use `gh pr list --head`: it silently returns `[]` for
/// the owner-prefixed `owner:branch` head form even when the PR exists. We hit REST
/// instead (`GET repos/<parent>/pulls?head=<fork_owner>:<head>&state=open`), which
/// matches cross-fork heads; the `owner:` prefix is composed here from origin.
pub async fn gh_prs_for_branch(
    repo_path: String,
    head: String,
    lens: Option<String>,
) -> AppResult<Vec<PrInfo>> {
    if head.is_empty() || head.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid branch: {head}")));
    }
    if lens.as_deref() == Some("upstream") {
        let parent_slug = crate::github::gh_lens_slug(&repo_path, Some("upstream")).await?;
        let origin_slug = crate::github::gh_lens_slug(&repo_path, None).await?;
        let fork_owner = crate::github::fork_owner_of(&origin_slug);
        let args = upstream_pulls_args(&parent_slug, fork_owner, &head);
        let argv: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_gh(Some(&repo_path), &argv, GH_TIMEOUT).await?;
        let pulls: Vec<GhPrRestPull> = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "pull requests",
                format!("could not parse gh api pulls: {e}"),
            )
        })?;
        return Ok(pulls.into_iter().map(rest_pull_to_pr_info).collect());
    }
    // Pin the resolved slug so this "does a PR exist for this branch?" check reads the
    // fork's own PRs (consistent with `gh_pr_list`), not the parent's.
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let out = run_gh(
        Some(&repo_path),
        &prs_for_branch_argv(&slug, &head),
        GH_TIMEOUT,
    )
    .await?;
    parse_prs_for_branch(&out.stdout_lossy())
}

/// The duplicate probe's open-PR list argv for `head` in `slug`.
fn prs_for_branch_argv<'a>(slug: &'a str, head: &'a str) -> [&'a str; 10] {
    [
        "pr",
        "list",
        "--repo",
        slug,
        "--head",
        head,
        "--state",
        "open",
        "--json",
        PRS_FOR_BRANCH_FIELDS,
    ]
}

fn parse_prs_for_branch(stdout: &str) -> AppResult<Vec<PrInfo>> {
    serde_json::from_str(stdout)
        .map_err(|e| gh_unreadable("pull requests", format!("could not parse gh pr list: {e}")))
}

/// Rows per page the remote-branch lookup asks GitHub for.
pub(crate) const LOOKUP_PAGE: usize = 100;

/// The lookup's `pulls` read for requests in `repo_slug` headed on `owner`'s `head`, a
/// page of [`LOOKUP_PAGE`]: the owner filter runs on the server, so other owners'
/// same-named branches never take a slot. Pure.
fn lookup_pulls_args(repo_slug: &str, owner: &str, head: &str) -> Vec<String> {
    pulls_by_head_args(repo_slug, owner, head, Some(LOOKUP_PAGE))
}

/// The REST rows of a lookup read and how many of them wouldn't parse.
fn parse_lookup_rows<T: serde::de::DeserializeOwned>(
    rows: Vec<serde_json::Value>,
) -> (Vec<T>, usize) {
    let total = rows.len();
    let parsed: Vec<T> = rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect();
    let dropped = total - parsed.len();
    (parsed, dropped)
}

/// One lookup read of `args` on `host`, handed to [`lookup_scope_read`].
async fn lookup_pulls_read(
    repo_path: &str,
    host: &str,
    args: &[String],
    keep: impl FnOnce(Vec<serde_json::Value>) -> (Vec<crate::forge::RemoteBranchPull>, usize),
) -> AppResult<crate::forge::ScopeRead> {
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_gh_on_host(Some(repo_path), Some(host), &argv, GH_TIMEOUT).await?;
    lookup_scope_read(&out.stdout_lossy(), keep)
}

/// A lookup read's answer as one scope: the rows `keep` kept, incomplete when the RAW
/// page filled or a row was dropped as unreadable. Pure.
fn lookup_scope_read(
    stdout: &str,
    keep: impl FnOnce(Vec<serde_json::Value>) -> (Vec<crate::forge::RemoteBranchPull>, usize),
) -> AppResult<crate::forge::ScopeRead> {
    let rows: Vec<serde_json::Value> = serde_json::from_str(stdout).map_err(|e| {
        gh_unreadable(
            "pull requests",
            format!("could not parse gh api pulls: {e}"),
        )
    })?;
    let raw = rows.len();
    let (kept, dropped) = keep(rows);
    Ok(
        crate::forge::ScopeRead::paged(kept, raw, LOOKUP_PAGE).dropping(dropped, || {
            gh_unreadable(
                "pull requests",
                format!("could not parse {dropped} of the gh api pulls rows"),
            )
        }),
    )
}

/// The repository the lookup reads, as `repos/<slug>` names it: GitHub answers an old
/// name or owner with the moved repository, so these spellings, never the URL's, build
/// both scopes' reads. `parent` is the fork's parent, None when it is not a fork; its
/// `Err` holds the gh message of an unreadable fork answer and fails the parent scope alone.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct GhLookupRepo {
    full_name: String,
    owner: String,
    parent: Result<Option<String>, String>,
}

/// Reads `repos/<slug>` on `host` for both lookup scopes.
pub(crate) async fn gh_lookup_repo_on_host(
    repo_path: &str,
    host: &str,
    slug: &str,
) -> AppResult<GhLookupRepo> {
    let out = run_gh_on_host(
        Some(repo_path),
        Some(host),
        &["api", &format!("repos/{slug}")],
        GH_TIMEOUT,
    )
    .await?;
    let repo: GhRepoForkOf = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the repository",
            format!("could not parse gh api repos: {e}"),
        )
    })?;
    gh_lookup_repo(&repo)
}

/// The canonical name and owner of a `repos/<slug>` answer, validated as a parent's name
/// is, then the fork decision [`gh_fork_parent`] makes. Pure.
fn gh_lookup_repo(repo: &GhRepoForkOf) -> AppResult<GhLookupRepo> {
    let full_name = repo.full_name.as_deref().filter(|f| valid_full_name(f));
    let owner = repo
        .owner
        .as_ref()
        .and_then(|o| o.login.as_deref())
        .filter(|o| crate::forge::validate_owner(o).is_ok());
    let (Some(full_name), Some(owner)) = (full_name, owner) else {
        return Err(gh_unreadable(
            "the repository",
            "the answer carried no usable full_name or owner.login".into(),
        ));
    };
    Ok(GhLookupRepo {
        full_name: full_name.to_string(),
        owner: owner.to_string(),
        parent: gh_fork_parent(repo).map_err(|e| e.to_string()),
    })
}

/// `owner/name`, each part valid as GitHub spells it.
fn valid_full_name(full: &str) -> bool {
    full.split_once('/').is_some_and(|(owner, name)| {
        crate::forge::validate_owner(owner).is_ok()
            && crate::forge::validate_repo_name(name).is_ok()
    })
}

/// The repository scope's endpoint: requests in the canonical repository headed on its
/// canonical owner's `head`. Pure.
fn repository_pulls_args(repo: &GhLookupRepo, head: &str) -> Vec<String> {
    lookup_pulls_args(&repo.full_name, &repo.owner, head)
}

/// Open PRs in the repository itself headed on `head`, read on `host`, the host the
/// caller resolved from the remote's own URL: `run_gh` pins origin's host and would read
/// the repository on the wrong one.
pub(crate) async fn gh_open_prs_on_host(
    repo_path: &str,
    host: &str,
    repo: &GhLookupRepo,
    head: &str,
) -> AppResult<crate::forge::ScopeRead> {
    let args = repository_pulls_args(repo, head);
    lookup_pulls_read(repo_path, host, &args, |rows| {
        repository_rows_headed_on(rows, head, &repo.full_name)
    })
    .await
}

/// A REST `pulls` item as the repository scope reads it. The repositories stay loose
/// values so a missing id is counted, not a parse failure of the row.
#[derive(Deserialize)]
struct GhLookupPull {
    number: u64,
    html_url: String,
    #[serde(default)]
    title: String,
    head: GhLookupSide,
    #[serde(default)]
    base: Option<GhLookupSide>,
    #[serde(default)]
    draft: bool,
}

#[derive(Deserialize)]
struct GhLookupSide {
    #[serde(rename = "ref", default)]
    ref_name: Option<String>,
    #[serde(default)]
    repo: Option<serde_json::Value>,
}

impl GhLookupSide {
    /// The branch name, None when the row carries none (absent, null or empty).
    fn branch(&self) -> Option<&str> {
        self.ref_name.as_deref().filter(|r| !r.is_empty())
    }
}

/// The repository scope's rows: headed on `head` exactly, from the repository itself,
/// told by `head.repo.id == base.repo.id` (ids survive a rename or transfer; names don't).
/// A null head repository is a deleted fork's and is skipped; a row without a head branch,
/// and a matching row with either id missing, are counted with the rows that won't parse.
/// `repo` labels the kept rows. Pure.
fn repository_rows_headed_on(
    rows: Vec<serde_json::Value>,
    head: &str,
    repo: &str,
) -> (Vec<crate::forge::RemoteBranchPull>, usize) {
    let id_of = |r: &serde_json::Value| r.get("id").and_then(serde_json::Value::as_u64);
    let (pulls, unparsed) = parse_lookup_rows::<GhLookupPull>(rows);
    let mut missing_ids = 0;
    let mut kept = Vec::new();
    for p in pulls {
        let Some(branch) = p.head.branch() else {
            missing_ids += 1;
            continue;
        };
        if branch != head {
            continue;
        }
        let Some(head_repo) = p.head.repo.as_ref().filter(|r| !r.is_null()) else {
            continue;
        };
        let base_id = p
            .base
            .as_ref()
            .and_then(|b| b.repo.as_ref())
            .and_then(id_of);
        let (Some(head_id), Some(base_id)) = (id_of(head_repo), base_id) else {
            missing_ids += 1;
            continue;
        };
        if head_id != base_id {
            continue;
        }
        kept.push(crate::forge::RemoteBranchPull {
            number: p.number,
            title: p.title,
            url: p.html_url,
            is_draft: p.draft,
            scope: crate::forge::PullScope::Repository,
            repo: repo.to_string(),
        });
    }
    (kept, unparsed + missing_ids)
}

/// The fields the lookup reads from `repos/<slug>`. `fork` stays an `Option` so an answer
/// without it reads as unreadable, never as "not a fork".
#[derive(Deserialize)]
struct GhRepoForkOf {
    #[serde(default)]
    full_name: Option<String>,
    #[serde(default)]
    owner: Option<GhRepoOwner>,
    #[serde(default)]
    fork: Option<bool>,
    #[serde(default)]
    parent: Option<GhRepoForkParent>,
}

#[derive(Deserialize)]
struct GhRepoOwner {
    #[serde(default)]
    login: Option<String>,
}

#[derive(Deserialize)]
struct GhRepoForkParent {
    #[serde(default)]
    full_name: Option<String>,
}

/// The parent scope's endpoint: requests in the fork's parent headed on the fork's
/// canonical owner's `head`. None when the repository is not a fork. Pure.
fn parent_pulls_args(repo: &GhLookupRepo, head: &str) -> Option<Vec<String>> {
    let parent = repo.parent.as_ref().ok()?.as_deref()?;
    Some(lookup_pulls_args(parent, &repo.owner, head))
}

/// Open PRs in the repository `repo` was forked from whose head is `head` on this fork,
/// read on `host`. Not a fork: none. An unreadable fork answer fails this scope only.
pub(crate) async fn gh_parent_open_prs_on_host(
    repo_path: &str,
    host: &str,
    repo: &GhLookupRepo,
    head: &str,
) -> AppResult<crate::forge::ScopeRead> {
    let parent = match &repo.parent {
        Ok(parent) => parent.as_deref(),
        Err(message) => return Err(AppError::Gh(message.clone())),
    };
    let (Some(parent), Some(args)) = (parent, parent_pulls_args(repo, head)) else {
        return Ok(crate::forge::ScopeRead::default());
    };
    lookup_pulls_read(repo_path, host, &args, |rows| {
        parent_rows_headed_on(rows, head, parent)
    })
    .await
}

/// The parent slug of a fork: `Ok(None)` for a repository that is not one, an `Err` for an
/// answer without `fork` or a fork whose `parent.full_name` isn't a valid `owner/name`.
fn gh_fork_parent(repo: &GhRepoForkOf) -> AppResult<Option<String>> {
    match repo.fork {
        None => Err(gh_unreadable(
            "the repository",
            "the answer carried no fork marker".into(),
        )),
        Some(false) => Ok(None),
        Some(true) => {
            let parent = repo.parent.as_ref().and_then(|p| p.full_name.as_deref());
            match parent.and_then(|p| p.split_once('/').map(|(o, n)| (p, o, n))) {
                Some((full, owner, name))
                    if crate::forge::validate_owner(owner).is_ok()
                        && crate::forge::validate_repo_name(name).is_ok() =>
                {
                    Ok(Some(full.to_string()))
                }
                _ => Err(AppError::Gh(
                    "Couldn't read which repository this fork was forked from.".into(),
                )),
            }
        }
    }
}

/// A REST `pulls` item as the parent scope reads it.
#[derive(Deserialize)]
struct GhLookupParentPull {
    number: u64,
    html_url: String,
    #[serde(default)]
    title: String,
    head: GhLookupSide,
    #[serde(default)]
    draft: bool,
}

/// The parent scope's rows: the server's `head=<owner>:<head>` filter is the fork filter,
/// so this keeps rows headed on `head`, and counts the rows that won't parse or carry no
/// head branch instead of failing the whole list. Pure.
fn parent_rows_headed_on(
    rows: Vec<serde_json::Value>,
    head: &str,
    parent: &str,
) -> (Vec<crate::forge::RemoteBranchPull>, usize) {
    let (pulls, unparsed) = parse_lookup_rows::<GhLookupParentPull>(rows);
    let mut no_branch = 0;
    let mut kept = Vec::new();
    for p in pulls {
        match p.head.branch() {
            None => no_branch += 1,
            Some(branch) if branch == head => kept.push(crate::forge::RemoteBranchPull {
                number: p.number,
                title: p.title,
                url: p.html_url,
                is_draft: p.draft,
                scope: crate::forge::PullScope::Parent,
                repo: parent.to_string(),
            }),
            Some(_) => {}
        }
    }
    (kept, unparsed + no_branch)
}

#[cfg(test)]
mod remote_branch_pull_tests {
    use super::*;

    fn fork_of(body: serde_json::Value) -> AppResult<Option<String>> {
        gh_fork_parent(&serde_json::from_value(body).unwrap())
    }

    /// A fork with a usable parent names it; not a fork is none; a fork without a usable
    /// parent, or an answer without the marker, is an `Err` and so an unchecked scope.
    #[test]
    fn gh_fork_parent_is_unknown_without_a_usable_parent() {
        use serde_json::json;
        assert_eq!(
            fork_of(json!({"fork": true, "parent": {"full_name": "up/repo"}})).unwrap(),
            Some("up/repo".to_string())
        );
        assert_eq!(fork_of(json!({"fork": false})).unwrap(), None);
        assert_eq!(
            fork_of(json!({"fork": false, "parent": {"full_name": "up/repo"}})).unwrap(),
            None
        );
        for body in [
            json!({"fork": true}),
            json!({"fork": true, "parent": null}),
            json!({"fork": true, "parent": {}}),
            json!({"fork": true, "parent": {"full_name": "noslash"}}),
            json!({"fork": true, "parent": {"full_name": "own{er}/repo"}}),
            json!({"fork": true, "parent": {"full_name": "a/b/c"}}),
            json!({"parent": {"full_name": "up/repo"}}),
            json!({"fork": null}),
        ] {
            assert!(
                matches!(fork_of(body.clone()), Err(AppError::Gh(_))),
                "{body}"
            );
        }
    }

    /// The lookup reads under an explicit GET with the filter in raw `-f` fields and a full
    /// page of [`LOOKUP_PAGE`]; the endpoint path carries no value gh could rewrite (its
    /// `:owner`/`:repo`/`:branch` placeholders) or a `#` could cut.
    #[test]
    fn lookup_pulls_args_keep_the_filter_out_of_the_path() {
        assert_eq!(LOOKUP_PAGE, 100);
        assert_eq!(
            lookup_pulls_args("o/r", "o", "feat/x"),
            [
                "api",
                "--method",
                "GET",
                "repos/o/r/pulls",
                "-f",
                "head=o:feat/x",
                "-f",
                "state=open",
                "-f",
                "per_page=100"
            ]
        );
        for (owner, head) in [
            ("theBGuy", "branch-x"),
            ("theBGuy", "repo/x"),
            ("theBGuy", "owner"),
            ("theBGuy", "repo-fix"),
            ("ev&il{x}", "feat&state=all#{branch}"),
        ] {
            let args = lookup_pulls_args("o/r", owner, head);
            assert_eq!(
                args[..4],
                ["api", "--method", "GET", "repos/o/r/pulls"],
                "{head}"
            );
            assert_eq!(args[5], format!("head={owner}:{head}"), "{head}");
            assert_eq!(args.len(), 10, "{head}");
        }
    }

    /// The repository scope keeps a request on the branch exactly when its head and base
    /// repositories share an id, under any `full_name` spelling (a renamed or moved
    /// repository answers with its new one). Another repository's id, another head and a
    /// deleted fork (null or absent head repository) are skipped uncounted; a matching row
    /// with either id missing, and a row that won't parse, are counted.
    #[test]
    fn repository_rows_keep_this_repositorys_own_heads() {
        use serde_json::json;
        let row = |n: u64,
                   head: &str,
                   head_repo: serde_json::Value,
                   base_repo: serde_json::Value| {
            json!({"number": n, "html_url": format!("https://github.com/vercel/next.js/pull/{n}"),
                "title": format!("t{n}"), "head": {"ref": head, "repo": head_repo},
                "base": {"ref": "main", "repo": base_repo}, "draft": n == 2})
        };
        let own = |name: &str| json!({"id": 7, "full_name": name});
        let rows = vec![
            row(1, "feat", own("zeit/next.js"), own("vercel/next.js")),
            row(2, "feat", own("someone/else"), own("vercel/next.js")),
            row(
                3,
                "feat",
                json!({"id": 8, "full_name": "vercel/next.js"}),
                own("vercel/next.js"),
            ),
            row(4, "feat", json!(null), own("vercel/next.js")),
            json!({"number": 5, "html_url": "u", "head": {"ref": "feat"}, "base": {"repo": own("x")}}),
            row(6, "Feat", own("vercel/next.js"), own("vercel/next.js")),
            row(7, "other", own("vercel/next.js"), own("vercel/next.js")),
            row(
                8,
                "feat",
                json!({"full_name": "vercel/next.js"}),
                own("vercel/next.js"),
            ),
            row(
                9,
                "feat",
                own("vercel/next.js"),
                json!({"full_name": "vercel/next.js"}),
            ),
            json!({"number": 10, "html_url": "u", "head": {"ref": "feat", "repo": own("v/n")}}),
            row(11, "feat", json!({"id": "7"}), own("vercel/next.js")),
            row(12, "other", json!({}), json!(null)),
            json!({"number": "x"}),
            json!(42),
            json!({"number": 13, "html_url": "u", "head": {"repo": own("v/n")}}),
            json!({"number": 14, "html_url": "u", "head": {"ref": null, "repo": own("v/n")}}),
            row(15, "", own("vercel/next.js"), own("vercel/next.js")),
        ];
        let (kept, dropped) = repository_rows_headed_on(rows, "feat", "vercel/next.js");
        assert_eq!(kept.iter().map(|r| r.number).collect::<Vec<_>>(), [1, 2]);
        assert!(kept
            .iter()
            .all(|r| r.scope == crate::forge::PullScope::Repository && r.repo == "vercel/next.js"));
        assert!(!kept[0].is_draft && kept[1].is_draft);
        assert_eq!(kept[0].url, "https://github.com/vercel/next.js/pull/1");
        // 8, 9, 10 and 11 match the branch with an id missing; 13, 14 and 15 carry no
        // head branch; "x" and 42 won't parse.
        assert_eq!(dropped, 9);
    }

    /// The parent scope keeps rows on the branch and counts a row with no head branch
    /// (absent, null or empty) with the rows that won't parse.
    #[test]
    fn parent_rows_count_a_row_without_a_head_branch() {
        use serde_json::json;
        let row = |n: u64, head: serde_json::Value| {
            json!({"number": n, "html_url": format!("https://github.com/up/r/pull/{n}"),
                "title": "t", "head": head})
        };
        let rows = vec![
            row(1, json!({"ref": "feat"})),
            row(2, json!({"ref": "other"})),
            row(3, json!({})),
            row(4, json!({"ref": null})),
            row(5, json!({"ref": ""})),
            json!({"number": "x"}),
        ];
        let (kept, dropped) = parent_rows_headed_on(rows, "feat", "up/r");
        assert_eq!(kept.iter().map(|r| r.number).collect::<Vec<_>>(), [1]);
        assert_eq!(kept[0].scope, crate::forge::PullScope::Parent);
        assert_eq!(dropped, 4);
    }

    fn lookup_repo(body: serde_json::Value) -> AppResult<GhLookupRepo> {
        gh_lookup_repo(&serde_json::from_value(body).unwrap())
    }

    /// `repos/<slug>` gives the canonical name and owner (whatever the URL spelled) and
    /// the fork decision; an answer without a usable name or owner is an `Err`.
    #[test]
    fn the_repository_answer_gives_the_canonical_name_owner_and_parent() {
        use serde_json::json;
        let moved = json!({"full_name": "vercel/next.js", "owner": {"login": "vercel"},
            "fork": false});
        assert_eq!(
            lookup_repo(moved).unwrap(),
            GhLookupRepo {
                full_name: "vercel/next.js".into(),
                owner: "vercel".into(),
                parent: Ok(None),
            }
        );
        let fork = json!({"full_name": "me/next.js", "owner": {"login": "me"}, "fork": true,
            "parent": {"full_name": "vercel/next.js"}});
        assert_eq!(
            lookup_repo(fork).unwrap().parent,
            Ok(Some("vercel/next.js".to_string()))
        );
        // An unreadable fork answer keeps the repository scope and fails the parent alone.
        for body in [
            json!({"full_name": "o/r", "owner": {"login": "o"}}),
            json!({"full_name": "o/r", "owner": {"login": "o"}, "fork": true}),
        ] {
            let repo = lookup_repo(body.clone()).expect("the repository scope stays readable");
            assert_eq!(repo.full_name, "o/r", "{body}");
            assert!(repo.parent.is_err(), "{body}");
            assert_eq!(parent_pulls_args(&repo, "feat"), None, "{body}");
        }
        let unusable = [
            json!({"owner": {"login": "o"}, "fork": false}),
            json!({"full_name": null, "owner": {"login": "o"}, "fork": false}),
            json!({"full_name": "noslash", "owner": {"login": "o"}, "fork": false}),
            json!({"full_name": "o/r{x}", "owner": {"login": "o"}, "fork": false}),
            json!({"full_name": "o/r", "fork": false}),
            json!({"full_name": "o/r", "owner": null, "fork": false}),
            json!({"full_name": "o/r", "owner": {}, "fork": false}),
            json!({"full_name": "o/r", "owner": {"login": "o{x}"}, "fork": false}),
        ];
        for body in unusable {
            assert!(
                matches!(lookup_repo(body.clone()), Err(AppError::Gh(_))),
                "{body}"
            );
        }
    }

    /// Both scopes' endpoints spell the canonical repository and owner, never the URL's.
    #[test]
    fn the_lookup_endpoints_use_the_canonical_spelling() {
        // The remote URL names zeit/next.js; GitHub answers with the moved repository.
        let repo = GhLookupRepo {
            full_name: "vercel/next.js".into(),
            owner: "vercel".into(),
            parent: Ok(None),
        };
        assert_eq!(
            repository_pulls_args(&repo, "feat/x"),
            lookup_pulls_args("vercel/next.js", "vercel", "feat/x")
        );
        assert_eq!(
            repository_pulls_args(&repo, "feat/x")[5],
            "head=vercel:feat/x"
        );
        assert_eq!(parent_pulls_args(&repo, "feat/x"), None);
        let fork = GhLookupRepo {
            full_name: "newme/next.js".into(),
            owner: "newme".into(),
            parent: Ok(Some("vercel/next.js".into())),
        };
        assert_eq!(
            parent_pulls_args(&fork, "feat"),
            Some(lookup_pulls_args("vercel/next.js", "newme", "feat"))
        );
        assert_eq!(
            parent_pulls_args(&fork, "feat").unwrap()[3],
            "repos/vercel/next.js/pulls"
        );
    }

    /// An unreadable fork parent leaves the parent scope unchecked with its reason, before
    /// any gh call: never "checked, none".
    #[tokio::test]
    async fn an_unreadable_parent_is_an_unchecked_parent_scope() {
        let repo = GhLookupRepo {
            full_name: "me/fork".into(),
            owner: "me".into(),
            parent: Err("no fork marker".into()),
        };
        let read = gh_parent_open_prs_on_host("unused", "github.com", &repo, "feat").await;
        assert!(
            matches!(&read, Err(AppError::Gh(m)) if m == "no fork marker"),
            "{read:?}"
        );
    }

    /// A full page of other repositories' rows keeps no item and leaves the scope
    /// incomplete: the page is judged on the raw rows.
    #[test]
    fn a_full_page_of_other_repositories_is_incomplete() {
        use serde_json::json;
        let rows: Vec<serde_json::Value> = (1..=LOOKUP_PAGE as u64)
            .map(|n| {
                json!({"number": n, "html_url": "u", "title": "t",
                    "head": {"ref": "feat", "repo": {"id": 1000 + n}},
                    "base": {"ref": "main", "repo": {"id": 7}}})
            })
            .collect();
        let stdout = serde_json::to_string(&rows).unwrap();
        let read = lookup_scope_read(&stdout, |rows| {
            repository_rows_headed_on(rows, "feat", "o/r")
        })
        .unwrap();
        assert!(read.rows.is_empty());
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m))
                if m == "GitDesktop read only the first 100 matches."),
            "{:?}",
            read.incomplete
        );
        let short = serde_json::to_string(&rows[..LOOKUP_PAGE - 1]).unwrap();
        let read = lookup_scope_read(&short, |rows| {
            repository_rows_headed_on(rows, "feat", "o/r")
        })
        .unwrap();
        assert!(read.incomplete.is_none());
        assert!(matches!(
            lookup_scope_read("{}", |rows| repository_rows_headed_on(rows, "feat", "o/r")),
            Err(AppError::Gh(_))
        ));
    }

    /// The parent scope keeps rows headed on the branch and counts an unparsable row.
    #[test]
    fn parent_rows_keep_the_branch_and_survive_a_malformed_row() {
        use serde_json::json;
        let row = |n: u64, head: &str| {
            json!({"number": n, "html_url": format!("https://github.com/up/repo/pull/{n}"),
                "title": format!("t{n}"), "base": {"ref": "main"}, "head": {"ref": head},
                "draft": n == 2})
        };
        let rows = vec![
            row(1, "feat"),
            row(2, "feat"),
            row(3, "other"),
            json!({"number": "x"}),
            json!(42),
        ];
        let (kept, dropped) = parent_rows_headed_on(rows, "feat", "up/repo");
        assert_eq!(dropped, 2);
        assert_eq!(
            kept,
            [1, 2]
                .map(|n| crate::forge::RemoteBranchPull {
                    number: n,
                    title: format!("t{n}"),
                    url: format!("https://github.com/up/repo/pull/{n}"),
                    is_draft: n == 2,
                    scope: crate::forge::PullScope::Parent,
                    repo: "up/repo".into(),
                })
                .to_vec()
        );
    }

    /// One argv serves both readers, slug and head where the caller put them.
    #[test]
    fn prs_for_branch_argv_takes_slug_and_head() {
        assert_eq!(
            prs_for_branch_argv("o/r", "feat"),
            [
                "pr",
                "list",
                "--repo",
                "o/r",
                "--head",
                "feat",
                "--state",
                "open",
                "--json",
                PRS_FOR_BRANCH_FIELDS
            ]
        );
    }
}

/// Pushes `head` to origin, then opens a PR from `head` into `base`. Returns the new
/// PR's number and URL. Takes a plain `&AppState` rather than Tauri's `State` so it is
/// callable off the Tauri runtime (the MCP server routes here via
/// `forge_pr_create_core`).
///
/// `lens` selects the target repo:
/// - `None`/`Some("origin")`: a same-repo PR **on the fork itself**, created with an
///   explicit `-R <origin-slug>` — so create targets the same repo
///   `gh_prs_for_branch`/`gh_pr_list` check.
/// - `Some("upstream")`: the fork contribution flow — push `head` to origin (origin
///   IS the fork), then `gh pr create -R <parent> --head <fork_owner>:<head>`.
///   Labels/assignees/reviewers are rejected up front (v1 keeps this minimal). Per
///   gh's docs the `<user>:<branch>` head form does NOT support an org as `<user>`
///   (cli/cli#10093); gh's error is the disclosure surface.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn gh_pr_create_core(
    state: &AppState,
    repo_path: String,
    base: String,
    head: String,
    title: String,
    body: String,
    draft: bool,
    labels: Vec<String>,
    assignees: Vec<String>,
    lens: Option<String>,
    attachments: Option<AttachmentRefs>,
) -> AppResult<PrCreateOutcome> {
    // Pre-mutation guards: every local precondition is checked BEFORE the push, so
    // no remote mutation happens on an input we'd have rejected.
    validate_branch(&base)?;
    validate_branch(&head)?;
    if title.trim().is_empty() {
        return Err(AppError::InvalidArgument("a PR title is required".into()));
    }

    let upstream = lens.as_deref() == Some("upstream");
    if lens.is_some() && !matches!(lens.as_deref(), Some("origin") | Some("upstream")) {
        // Validate the lens before any remote work, mirroring `gh_lens_slug`.
        return Err(AppError::InvalidArgument(format!(
            "unknown remote lens: {}",
            lens.as_deref().unwrap_or_default()
        )));
    }
    let staged = gh_attach_checks(&repo_path, &body, attachments, false).await?;

    if upstream {
        // v1: the cross-repo create is minimal — no post-create edit — so reject
        // metadata up front rather than silently dropping it (pre-mutation guard).
        reject_upstream_create_metadata(&labels, &assignees)?;
        let parent_slug = crate::github::gh_lens_slug(&repo_path, Some("upstream")).await?;
        let origin_slug = crate::github::gh_lens_slug(&repo_path, None).await?;
        let fork_owner = crate::github::fork_owner_of(&origin_slug).to_string();

        let cross_head = format!("{fork_owner}:{head}");
        let mut args = vec![
            "pr",
            "create",
            "--repo",
            &parent_slug,
            "--base",
            &base,
            "--head",
            &cross_head,
            "--title",
            &title,
        ];
        if draft {
            args.push("--draft");
        }
        if let Some(s) = &staged {
            args.extend(attach_tail(&s.names));
        }

        // Push `head` to origin — origin IS the fork; the PR's head lives there.
        let cred = crate::forge::credential_config_for_remote(&repo_path, "origin").await?;
        let spec = crate::git::remote::publish_refspec(&head);
        crate::git::remote::run_git_mutating_with_creds_for_branch(
            state,
            &repo_path,
            &cred,
            &["push", "-u", "origin", &spec],
            NETWORK_TIMEOUT,
            &head,
        )
        .await?;

        let result = run_gh_maybe_attached(
            &repo_path,
            &parent_slug,
            &args,
            &body,
            staged.as_ref(),
            AttachedWrite::PrCreate,
        )
        .await;
        invalidate_repo_meta_after(&parent_slug, &result);
        let out = result?;
        let (number, url) = scrape_pr_ref(&out.stdout_lossy());
        let failed = match &staged {
            Some(s) => {
                attach_failed_after(&repo_path, &parent_slug, &out, s, Readback::Pull(number)).await
            }
            None => Vec::new(),
        };
        if let Some(s) = &staged {
            crate::attachments::release_posted(s, &failed).await;
        }
        return Ok(PrCreateOutcome {
            pr: PrRef { number, url },
            failed_attachments: failed,
            followup_error: None,
        });
    }

    // Origin lens (default): pin origin so this is a same-repo PR on the fork.
    let origin_slug = crate::github::gh_lens_slug(&repo_path, None).await?;

    let mut args = vec![
        "pr",
        "create",
        "--repo",
        &origin_slug,
        "--base",
        &base,
        "--head",
        &head,
        "--title",
        &title,
    ];
    if draft {
        args.push("--draft");
    }
    if let Some(s) = &staged {
        args.extend(attach_tail(&s.names));
    }

    // gh can only open a PR for a branch that exists on the remote.
    let cred = crate::forge::credential_config_for_remote(&repo_path, "origin").await?;
    let spec = crate::git::remote::publish_refspec(&head);
    crate::git::remote::run_git_mutating_with_creds_for_branch(
        state,
        &repo_path,
        &cred,
        &["push", "-u", "origin", &spec],
        NETWORK_TIMEOUT,
        &head,
    )
    .await?;

    // Labels/assignees are applied AFTER create, NOT via `gh pr create
    // --label/--assignee`: gh 2.94 records each value TWICE on the activity timeline
    // when passed at create time (create mutation + follow-up re-apply), so the feed
    // shows doubled "added the X label" rows. `gh pr edit --add-*` applies once.
    let result = run_gh_maybe_attached(
        &repo_path,
        &origin_slug,
        &args,
        &body,
        staged.as_ref(),
        AttachedWrite::PrCreate,
    )
    .await;
    invalidate_repo_meta_after(&origin_slug, &result);
    let out = result?;

    let (number, url) = scrape_pr_ref(&out.stdout_lossy());
    let failed = match &staged {
        Some(s) => {
            attach_failed_after(&repo_path, &origin_slug, &out, s, Readback::Pull(number)).await
        }
        None => Vec::new(),
    };
    let mut followup = Ok(());

    // Address the PR by NUMBER when the URL scrape yielded one (unambiguous, and the
    // only form `gh pr edit` accepts for a cross-fork `OWNER:BRANCH` head), else by
    // head BRANCH — so this never depends on the scrape succeeding. An unknown value
    // fails this edit AFTER the PR exists; the outcome's `followup_error` reports it.
    if !labels.is_empty() || !assignees.is_empty() {
        let pr_id = if number != 0 {
            number.to_string()
        } else {
            head.clone()
        };
        let mut edit_args = vec!["pr", "edit", pr_id.as_str(), "--repo", &origin_slug];
        for label in &labels {
            edit_args.push("--add-label");
            edit_args.push(label);
        }
        for assignee in &assignees {
            edit_args.push("--add-assignee");
            edit_args.push(assignee);
        }
        followup = run_gh(Some(&repo_path), &edit_args, GH_NETWORK_TIMEOUT)
            .await
            .map(drop)
            .map_err(|e| {
                crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
            });
    }
    // The PR exists, so a failed follow-up is the outcome's cause text, never an Err.
    Ok(crate::attachments::created_outcome(
        PrRef { number, url },
        staged.as_ref(),
        failed,
        followup,
    )
    .await)
}

/// Pre-mutation guard for the upstream-lens PR create: the v1 cross-repo flow has no
/// post-create `gh pr edit`, so labels/assignees are rejected before the branch push
/// rather than silently dropped. (Reviewers are rejected earlier, in the dispatch, but
/// the message names them so the surface reads consistently.)
fn reject_upstream_create_metadata(labels: &[String], assignees: &[String]) -> AppResult<()> {
    if !labels.is_empty() || !assignees.is_empty() {
        return Err(AppError::InvalidArgument(
            "Labels, assignees, and reviewers aren't supported when creating a pull request on the upstream repository.".into(),
        ));
    }
    Ok(())
}

/// Scrape the new item's number + URL from `gh pr create` / `gh issue create` stdout
/// (gh prints the URL as its last line); `(0, url)` when the number can't be read.
pub(crate) fn scrape_pr_ref(stdout: &str) -> (u64, String) {
    let url = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with("http"))
        .unwrap_or_default()
        .to_string();
    let number = url
        .rsplit('/')
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (number, url)
}

#[cfg(test)]
mod tests {
    use super::hostile_input::hostile_text;
    use super::{
        apply_stack_join, batch_check_present, build_divergence_compare_path,
        classify_gh_merge_refusal, classify_merge_async, closed_pr_list_query, closed_pr_page_args,
        closed_pr_pages_with, escape_head_branch_path, external_items_from_thread_nodes,
        external_reviews_truncated, fallback_auth_outcome, flatten_slurped_pages, fork_head_host,
        fork_head_identity, gh_api_error_message, gh_api_write_result,
        gh_pr_discard_pending_review, gh_pr_list_args, gh_repo_url, head_owner_login,
        host_from_url, is_canonical_github_remote, is_diff_too_large, is_object_id,
        map_gh_mergeability, map_timeline_node, oid_outside_origin_graph, origin_tracking_tips,
        parse_actions_run_job, parse_auth_accounts, parse_closed_pr_page, parse_pr_url_repo,
        parse_publish_owners, pr_edit_payload, pr_head_ref_from_value, pr_head_ref_query,
        pr_list_route, pr_poll_query, pull_stack_ref, real_check_time, real_time_or_empty,
        reconstruct_pr_diff, reject_upstream_create_metadata, rest_comment_to_out,
        rest_commit_to_out, rest_pull_to_pr_info, rest_review_to_out, rollup_state_to_ci,
        scrape_pr_ref, select_fork_pr_match, split_commit_message, stack_members_from,
        stack_members_from_output, stack_memberships_from, stack_write_args,
        stack_write_outcome_from, upstream_pulls_args, validate_branch, ForgeTimelineEventOut,
        ForkPrMatch, GhMergeabilityRow, GhPrFile, GhPrRestComment, GhPrRestCommit,
        GhPrRestCommitGitAuthor, GhPrRestCommitInner, GhPrRestPull, GhPrRestReview, GhStackEntry,
        MergeAsyncOutcome, MergeAsyncStatus, PrDetails, PrInfo, PrListRoute, PrMergeOutcome,
        PrMergeability, PrPollInfo, PrStackInfo, PrStackMember, PrStackProbe, RawDivergenceRefs,
        RawForkPr, RawLogin, RawPr, RawReview, EMPTY_BLOB_SHA, PRS_FOR_BRANCH_FIELDS,
        PR_LIST_FIELDS, PR_VIEW_FIELDS,
    };
    use crate::error::AppError;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
    use crate::github::test_support::{
        gh_output, ANSWERED_STDERR, HELD_REST_STDERR, NOT_FOUND_STDERR,
    };
    use crate::source_scan::{spliced, tokens, Kind, Node, Scan};

    #[test]
    fn forge_user_list_github_reviewers_drop_the_excluded_login() {
        let list = super::reviewer_list_from(vec!["me".into(), "amy".into()], "me", false);
        let ids: Vec<&str> = list.users.iter().map(|u| u.id.as_str()).collect();
        assert_eq!(ids, ["amy"]);
        assert_eq!(list.ceiling, crate::forge::USER_LIST_CEILING);
        // An unresolved author (empty exclude) drops nobody, as before.
        let kept = super::reviewer_list_from(vec!["me".into()], "", true);
        assert_eq!(kept.users.len(), 1);
    }

    #[test]
    fn graphql_reset_requires_current_bounded_exhaustion() {
        let now = 1_800_000_000;
        for (remaining, reset, expected) in [
            (0, now + 60, Some(now + 60)),
            (1, now + 60, None),
            (0, now - 1, None),
            (0, now, None),
            (0, now + 3660, Some(now + 3660)),
            (0, now + 3661, None),
        ] {
            let body = serde_json::to_string_pretty(&serde_json::json!({
                "resources": {"graphql": {"remaining": remaining, "reset": reset}}
            }))
            .unwrap();
            let response =
                format!("HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n{body}");
            assert_eq!(
                super::graphql_reset_at(gh_output(0, &response, ""), now),
                expected
            );
        }
        for body in [
            "",
            "garbage",
            "{}",
            r#"{"resources":{"core":{"remaining":0,"reset":1800000060}}}"#,
            r#"{"resources":{"graphql":{"remaining":"0","reset":1800000060}}}"#,
            r#"{"resources":{"graphql":{"remaining":0,"reset":"1800000060"}}}"#,
        ] {
            assert_eq!(super::graphql_reset_at(gh_output(0, body, ""), now), None);
        }
        let body = r#"{"resources":{"graphql":{"remaining":0,"reset":1800000060}}}"#;
        assert_eq!(
            super::graphql_reset_at(gh_output(1, body, HELD_REST_STDERR), now),
            None
        );
        assert_eq!(
            super::graphql_reset_at(Err(crate::error::AppError::Timeout(30)), now),
            None
        );
    }

    #[test]
    fn reset_probe_is_only_rate_limited_and_host_pinned() {
        use crate::forge::model::ProbeError;
        assert_eq!(super::graphql_reset_probe_args(None, "ghe.example"), None);
        for host in ["-x", "a b", "x;y", "", "host=evil"] {
            assert!(
                super::graphql_reset_probe_args(Some(ProbeError::RateLimited), host).is_none(),
                "{host}"
            );
        }
        for host in ["ghe.example", "ghe.acme.com:8443"] {
            let args =
                super::graphql_reset_probe_args(Some(ProbeError::RateLimited), host).unwrap();
            assert_eq!(
                args.as_slice(),
                ["api", "-i", "rate_limit", &format!("--hostname={host}")]
            );
        }
    }

    #[test]
    fn repo_star_status_treats_only_not_found_as_unstarred() {
        let absent = super::repo_star_status_outcome(gh_output(1, "", NOT_FOUND_STDERR)).unwrap();
        assert!(!absent);
        let loaded = super::repo_star_status_outcome(gh_output(0, "", "")).unwrap();
        assert!(loaded);
        for stderr in [
            "HTTP 403: API rate limit exceeded for user ID 4041234 (https://api.github.com/)",
            "gh: Not Found",
            HELD_REST_STDERR,
            "connection failed",
            "gh: API rate limit exceeded for user ID 12345 (HTTP 403)",
            ANSWERED_STDERR,
            "",
        ] {
            let error = super::repo_star_status_outcome(gh_output(1, "", stderr))
                .expect_err("failed read must reject");
            assert!(
                matches!(&error, crate::error::AppError::Gh(message) if message == &crate::github::gh_failure_reason(&gh_output(1, "", stderr).unwrap())),
                "{error}"
            );
            if stderr == HELD_REST_STDERR {
                assert!(error.to_string().contains("rate limit"));
            }
        }
        assert!(super::repo_star_status_outcome(Err(crate::error::AppError::Timeout(30))).is_err());
    }

    #[test]
    fn lean_pr_args_request_only_their_fields() {
        for (fields, expected) in [
            (super::PR_NODE_ID_FIELDS, "id"),
            (super::PR_TITLE_BODY_FIELDS, "title,body"),
        ] {
            assert_eq!(
                super::lean_pr_view_args("67", "o/r", fields),
                ["pr", "view", "67", "--repo", "o/r", "--json", expected]
            );
        }
    }

    #[test]
    fn lean_pr_twins_parse_and_default() {
        let id: super::RawPrNodeId = serde_json::from_str(r#"{"id":"PR_x"}"#).unwrap();
        assert_eq!(id.id, "PR_x");
        let id: super::RawPrNodeId = serde_json::from_str("{}").unwrap();
        assert_eq!(id.id, "");
        let text: super::RawPrTitleBody =
            serde_json::from_str(r#"{"title":"t","body":"b"}"#).unwrap();
        assert_eq!((text.title.as_str(), text.body.as_str()), ("t", "b"));
        let text: super::RawPrTitleBody = serde_json::from_str(r#"{"title":"t"}"#).unwrap();
        assert_eq!((text.title.as_str(), text.body.as_str()), ("t", ""));
    }

    #[test]
    fn graphql_review_mapping_preserves_exact_fields_and_null_defaults() {
        let raw = serde_json::from_value(serde_json::json!([
            {"id": "R1", "author": {"login": "reviewer"}, "state": "APPROVED",
             "body": "Looks good", "submittedAt": "2026-10-24T12:00:00Z"},
            {"state": "PENDING", "submittedAt": null},
            {}
        ]))
        .unwrap();
        let rows = super::graphql_reviews_to_out(raw);
        let expected = [
            (
                "reviewer",
                "APPROVED",
                "Looks good",
                "2026-10-24T12:00:00Z",
                "R1",
            ),
            ("", "PENDING", "", "", ""),
            ("", "", "", "", ""),
        ];
        assert_eq!(rows.len(), expected.len());
        for (row, (author, state, body, date, id)) in rows.iter().zip(expected) {
            assert_eq!(row.author, author);
            assert_eq!(row.author_avatar_url, "");
            assert_eq!(row.state, state);
            assert_eq!(row.body, body);
            assert_eq!(row.date, date);
            assert_eq!(row.id, id);
            assert_eq!(row.url, "");
            assert!(!row.viewer_did_author);
            assert!(!row.is_minimized);
            assert_eq!(row.minimized_reason, "");
            assert_eq!(row.review_id, "");
        }
    }

    #[test]
    fn graphql_comment_mapping_preserves_exact_fields_and_minimized_defaults() {
        let raw = serde_json::from_value(serde_json::json!([
            {"id": "C1", "author": {"login": "commenter"}, "body": "A comment",
             "createdAt": "2026-10-24T12:00:00Z", "url": "https://github.com/o/r/pull/1#C1",
             "viewerDidAuthor": true, "isMinimized": true, "minimizedReason": "OUTDATED"},
            {},
            {"author": null, "createdAt": "0001-01-01T00:00:00Z"}
        ]))
        .unwrap();
        let rows = super::graphql_comments_to_out(raw);
        assert_eq!(rows.len(), 3);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row.author, if i == 0 { "commenter" } else { "" });
            assert_eq!(row.author_avatar_url, "");
            assert_eq!(row.state, "");
            assert_eq!(row.body, if i == 0 { "A comment" } else { "" });
            assert_eq!(row.date, if i == 0 { "2026-10-24T12:00:00Z" } else { "" });
            assert_eq!(row.id, if i == 0 { "C1" } else { "" });
            assert_eq!(
                row.url,
                if i == 0 {
                    "https://github.com/o/r/pull/1#C1"
                } else {
                    ""
                }
            );
            assert_eq!(row.viewer_did_author, i == 0);
            assert_eq!(row.is_minimized, i == 0);
            assert_eq!(row.minimized_reason, if i == 0 { "OUTDATED" } else { "" });
            assert_eq!(row.review_id, "");
        }
    }

    fn repo_view_fixture(code: i32, stdout: &str, stderr: &str) -> crate::github::runner::GhOutput {
        crate::github::runner::GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    #[test]
    fn viewer_login_callers_preserve_optional_verdicts() {
        assert_eq!(super::optional_viewer_login(Ok(String::new())), None);
        assert_eq!(super::optional_viewer_login(Ok("  ".into())), None);
        assert_eq!(
            super::optional_viewer_login(Ok(" octocat\n".into())),
            Some("octocat".into())
        );
        assert_eq!(
            super::optional_viewer_login(Err(AppError::Timeout(1))),
            None
        );
        assert_eq!(
            super::optional_viewer_login(Err(AppError::Gh("failed".into()))),
            None
        );
    }

    #[test]
    fn viewer_login_routes_keep_timeouts_and_fork_freshness() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        fn core_with(scan: &Scan, args: &[&str]) -> Result<(), String> {
            let calls = scan.calls("viewer_login_core");
            let found = calls.iter().any(|c| c.args_are(args));
            if !found {
                return Err(format!("no `viewer_login_core({})`", args.join(", ")));
            }
            Ok(())
        }
        fn fresh_reads(scan: &Scan) -> Result<(), String> {
            let runs = scan.calls("run_gh");
            let plain = runs
                .iter()
                .any(|c| c.args().len() > 1 && c.arg(0).is_some_and(|a| a.is("None")));
            if !plain {
                return Err("no `run_gh(None, ..)`".into());
            }
            if !scan.idents("viewer_login_core").is_empty() {
                return Err("a viewer_login_core mention".into());
            }
            Ok(())
        }
        fn fork_reads_fresh(scan: &Scan) -> Result<(), String> {
            let calls = scan.calls("gh_viewer_login_fresh");
            let found = calls.iter().any(|c| {
                let chain = c.chain_names();
                c.args().is_empty() && chain.len() >= 2 && chain[0] == "await" && chain[1] == "?"
            });
            if !found {
                return Err("no `gh_viewer_login_fresh().await?`".into());
            }
            Ok(())
        }
        let fork_source = include_str!("../forge/github.rs");
        type Check = fn(&Scan) -> Result<(), String>;
        let rows: [(&str, &str, Check, (&str, &str)); 5] = [
            (
                "gh_viewer_login",
                source,
                |s| core_with(s, &["None", "GH_TIMEOUT"]),
                (
                    "viewer_login_core(None, GH_TIMEOUT)",
                    "viewer_login_core(None, GH_NETWORK_TIMEOUT)",
                ),
            ),
            (
                "current_login",
                source,
                |s| core_with(s, &["Some(repo_path)", "GH_NETWORK_TIMEOUT"]),
                (
                    "viewer_login_core(Some(repo_path), GH_NETWORK_TIMEOUT)",
                    "viewer_login_core(Some(repo_path), GH_TIMEOUT)",
                ),
            ),
            (
                "gh_pr_comments_paginated",
                source,
                |s| core_with(s, &["Some(repo_path)", "GH_TIMEOUT"]),
                (
                    "viewer_login_core(Some(repo_path), GH_TIMEOUT)",
                    "viewer_login_core(None, GH_TIMEOUT)",
                ),
            ),
            (
                "gh_viewer_login_fresh",
                source,
                fresh_reads,
                ("run_gh(None,", "run_gh(Some(repo_path),"),
            ),
            (
                "fork_repo",
                fork_source,
                fork_reads_fresh,
                ("gh_viewer_login_fresh()", "gh_viewer_login()"),
            ),
        ];
        for (name, file, holds, (from, to)) in rows {
            let body = wiring_body(file, name);
            assert_eq!(holds(&Scan::body(name, &body)), Ok(()), "{name}");
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{name}");
            let why = holds(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: the control must flip"));
            let want = match from {
                "run_gh(None," => "no `run_gh(None, ..)`".to_string(),
                "gh_viewer_login_fresh()" => "no `gh_viewer_login_fresh().await?`".to_string(),
                _ => format!("no `{from}`"),
            };
            assert_eq!(why, want, "{name}: {why}");
        }
        // The fresh read's one-argument run and a mention of the cached core each flip alone.
        let name = "gh_viewer_login_fresh";
        let body = wiring_body(source, name);
        let run = "run_gh(None, &[\"api\", \"user\", \"-q\", \".login\"], GH_TIMEOUT)";
        for (what, mutant, clause) in [
            (
                "one argument",
                body.replacen(run, "run_gh(None)", 1),
                "no `run_gh(None, ..)`",
            ),
            (
                "core named",
                format!("{body};\n    let _ = viewer_login_core;"),
                "a viewer_login_core mention",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = fresh_reads(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    #[test]
    fn stack_evictions_follow_every_write_attempt() {
        crate::github::repo_meta::tests::assert_stack_eviction_wiring();
    }

    fn stack_fixture() -> super::StackMemberships {
        std::collections::HashMap::from([(
            21,
            PrStackInfo {
                id: "22".into(),
                position: 1,
                size: 2,
            },
        )])
    }

    #[tokio::test]
    async fn stack_memo_caches_answered_empty_but_never_failed_probes() {
        use super::{stack_memberships_with, stack_memo_key, StackMemo, STACK_MEMO_TTL};
        let memo = StackMemo::default();
        let epoch = std::sync::atomic::AtomicU64::new(7);
        let key = stack_memo_key("repo", "Owner/Repo");
        assert!(
            stack_memberships_with(&memo, key.clone(), &epoch, STACK_MEMO_TTL, async { None })
                .await
                .is_none()
        );
        assert!(
            memo.inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entries
                .is_empty(),
            "a failed probe must not become Some(empty)"
        );
        assert!(
            stack_memberships_with(&memo, key.clone(), &epoch, STACK_MEMO_TTL, async {
                Some(std::collections::HashMap::new())
            })
            .await
            .unwrap()
            .is_empty()
        );
        assert!(
            stack_memberships_with(&memo, key, &epoch, STACK_MEMO_TTL, async {
                panic!("an answered empty map must be cached")
            })
            .await
            .unwrap()
            .is_empty()
        );
    }

    #[test]
    fn stack_memo_keys_ttl_and_epoch_gate_memberships() {
        use super::{
            stack_memo_get, stack_memo_key, stack_memo_put, StackFetchStamp, StackMemo,
            STACK_MEMO_TTL,
        };
        let memo = StackMemo::default();
        let mut state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        let now = std::time::Instant::now();
        let key = stack_memo_key("repo", "Owner/Repo");
        let before = StackFetchStamp {
            epoch: 7,
            generation: 0,
        };
        stack_memo_put(
            &mut state,
            key.clone(),
            Some(&stack_fixture()),
            before,
            7,
            now,
        );
        let folded = stack_memo_key("repo", "OWNER/REPO");
        let hit = stack_memo_get(&state, &folded, 7, STACK_MEMO_TTL, now).unwrap();
        assert_eq!(hit[&21].id, "22");
        assert!(
            stack_memo_get(&state, &key, 8, STACK_MEMO_TTL, now).is_none(),
            "a moved epoch must miss"
        );
        assert!(
            stack_memo_get(&state, &key, 7, STACK_MEMO_TTL, now + STACK_MEMO_TTL).is_none(),
            "the TTL boundary must miss"
        );
        for key in [
            stack_memo_key("other", "owner/repo"),
            stack_memo_key("repo", "owner/other"),
        ] {
            assert!(stack_memo_get(&state, &key, 7, STACK_MEMO_TTL, now).is_none());
        }
    }

    #[test]
    fn stack_memo_cap_keeps_all_but_the_oldest_entry() {
        use super::{
            stack_memo_get, stack_memo_key, stack_memo_put, StackFetchStamp, StackMemo,
            STACK_MEMO_TTL,
        };
        let memo = StackMemo::default();
        let mut state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        let now = std::time::Instant::now();
        let before = StackFetchStamp {
            epoch: 7,
            generation: 0,
        };
        for n in 0..65 {
            let key = stack_memo_key("repo", &format!("owner/repo{n}"));
            let fetched = now + std::time::Duration::from_millis(n);
            stack_memo_put(&mut state, key, Some(&stack_fixture()), before, 7, fetched);
        }
        let read_at = now + std::time::Duration::from_millis(65);
        let oldest = stack_memo_key("repo", "owner/repo0");
        assert!(stack_memo_get(&state, &oldest, 7, STACK_MEMO_TTL, read_at).is_none());
        for n in 1..65 {
            let key = stack_memo_key("repo", &format!("owner/repo{n}"));
            assert!(
                stack_memo_get(&state, &key, 7, STACK_MEMO_TTL, read_at).is_some(),
                "remaining key {n} must serve"
            );
        }
        let key = stack_memo_key("repo", "owner/repo1");
        let before = StackFetchStamp {
            epoch: 8,
            generation: 0,
        };
        stack_memo_put(
            &mut state,
            key.clone(),
            Some(&stack_fixture()),
            before,
            8,
            read_at,
        );
        assert_eq!(state.entries.len(), 64);
        assert!(stack_memo_get(&state, &key, 8, STACK_MEMO_TTL, read_at).is_some());
        assert!(state
            .entries
            .contains_key(&stack_memo_key("repo", "owner/repo2")));
    }

    #[tokio::test]
    async fn stack_memo_eviction_beats_an_in_flight_fill() {
        use super::{
            stack_memberships_with, stack_memo_invalidate, stack_memo_key, StackMemo,
            STACK_MEMO_TTL,
        };
        let memo = StackMemo::default();
        let epoch = std::sync::atomic::AtomicU64::new(7);
        let result = stack_memberships_with(
            &memo,
            stack_memo_key("repo", "owner/repo"),
            &epoch,
            STACK_MEMO_TTL,
            async {
                stack_memo_invalidate(
                    &mut memo.inner.lock().unwrap_or_else(|p| p.into_inner()),
                    "OWNER/REPO",
                );
                Some(stack_fixture())
            },
        )
        .await;
        assert!(result.is_some());
        let state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        assert!(state.entries.is_empty(), "eviction must beat the late fill");
        assert_eq!(state.generation, 1);
    }

    #[tokio::test]
    async fn stack_memo_account_change_drops_the_old_epoch_fill() {
        use super::{stack_memberships_with, stack_memo_key, StackMemo, STACK_MEMO_TTL};
        let memo = StackMemo::default();
        let epoch = std::sync::atomic::AtomicU64::new(7);
        let result = stack_memberships_with(
            &memo,
            stack_memo_key("repo", "owner/repo"),
            &epoch,
            STACK_MEMO_TTL,
            async {
                epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some(stack_fixture())
            },
        )
        .await;
        assert!(result.is_some());
        assert!(
            memo.inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entries
                .is_empty(),
            "an account change must discard the fill"
        );
    }

    #[test]
    fn repo_view_classifier_marks_transport_failures() {
        for stderr in [
            "dial tcp: lookup example.invalid: timeout",
            "HTTP 502: Bad Gateway",
            "HTTP 4040: connection failed",
            "XHTTP 404: connection failed",
        ] {
            assert!(matches!(
                super::classify_repo_view(Ok(repo_view_fixture(1, "", stderr))),
                super::RepoViewOutcome::Transport(AppError::Gh(_))
            ));
        }
        assert!(matches!(
            super::classify_repo_view(Err(AppError::Timeout(15))),
            super::RepoViewOutcome::Transport(AppError::Timeout(15))
        ));
        assert!(matches!(
            super::classify_repo_view(Err(AppError::GhNotFound)),
            super::RepoViewOutcome::Transport(AppError::GhNotFound)
        ));
        let spawn_error = std::io::Error::other("fake spawn failure");
        assert!(matches!(
            super::classify_repo_view(Err(AppError::Io(spawn_error))),
            super::RepoViewOutcome::Transport(AppError::Io(_))
        ));
    }

    #[test]
    fn repo_view_not_found_slugs_are_unresolved() {
        for stderr in [
            "GraphQL: Could not resolve to a Repository with the name 'acme/http-proxy'.",
            "GraphQL: Could not resolve to a Repository with the name 'acme/nginx-proxy'.",
            "GraphQL: Could not resolve to a Repository with the name 'acme/dns-lookup'.",
            "GraphQL: Could not resolve to a Repository with the name 'acme/connection-pool'.",
            "HTTP 404: Not Found (https://api.github.com/repos/acme/http-proxy)",
            "gh: Not Found (HTTP 404) (https://api.github.com/repos/acme/dns-lookup)",
        ] {
            assert!(
                matches!(
                    super::classify_repo_view(Ok(repo_view_fixture(1, "", stderr))),
                    super::RepoViewOutcome::Unresolved
                ),
                "{stderr}"
            );
        }
    }

    #[test]
    fn repo_view_classifier_preserves_answered_variants() {
        for stderr in [
            "GraphQL: API rate limit exceeded.",
            "HTTP 429: rate limit exceeded after timeout",
        ] {
            assert!(matches!(
                super::classify_repo_view(Ok(repo_view_fixture(1, "", stderr))),
                super::RepoViewOutcome::RateLimited
            ));
        }
        for stderr in ["HTTP 404: Not Found", "HTTP 401: Bad credentials", ""] {
            assert!(matches!(
                super::classify_repo_view(Ok(repo_view_fixture(1, "", stderr))),
                super::RepoViewOutcome::Unresolved
            ));
        }
        assert!(matches!(
            super::classify_repo_view(Ok(repo_view_fixture(0, "not json", ""))),
            super::RepoViewOutcome::Unresolved
        ));
        let body = r#"{"nameWithOwner":"owner/name","url":"https://github.com/owner/name"}"#;
        assert!(matches!(
            super::classify_repo_view(Ok(repo_view_fixture(0, body, ""))),
            super::RepoViewOutcome::Resolved(repo, host)
                if repo == "owner/name" && host.as_deref() == Some("github.com")
        ));
    }

    #[test]
    fn publish_url_failure_leads_with_created_and_pushed_fact() {
        let message = super::gh_publish_url_error(
            "alice/demo",
            crate::error::AppError::Gh("HTTP 503\nupstream unavailable".into()),
        )
        .to_string();
        let first = message.lines().next().unwrap();
        assert!(
            first.contains("alice/demo was created and pushed"),
            "{first}"
        );
        assert!(!first.contains("may have"), "{first}");
        assert!(message.ends_with("HTTP 503\nupstream unavailable"));
    }

    #[test]
    fn publish_create_failure_preserves_gh_not_found() {
        assert!(matches!(
            super::gh_publish_create_error("alice/demo", AppError::GhNotFound),
            AppError::GhNotFound,
        ));
    }

    #[test]
    fn publish_create_timeout_keeps_timeout_first_and_appends_hedge() {
        let error = super::gh_publish_create_error("alice/demo", AppError::Timeout(120));
        let AppError::Gh(message) = error else {
            panic!("a publish timeout must carry partial-publish guidance");
        };
        assert_eq!(
            message.lines().next(),
            Some("GitHub CLI timed out after 120s.")
        );
        let hedge = message.lines().last().unwrap();
        assert!(
            hedge.contains("alice/demo may have been created"),
            "{hedge}"
        );
        assert!(hedge.contains("Check your repositories on GitHub before retrying"));
        assert!(!message.contains("was created"), "{message}");
    }

    #[test]
    fn publish_create_failure_keeps_gh_reason_first_and_appends_hedge() {
        let reason = "name already exists\nGraphQL: Name has already been taken";
        let error = super::gh_publish_create_error("alice/demo", AppError::Gh(reason.into()));
        let AppError::Gh(message) = error else {
            panic!("a gh failure must retain its variant");
        };
        assert_eq!(message.lines().next(), Some("name already exists"));
        assert!(message.starts_with(&format!("{reason}\n")));
        let hedge = message.lines().last().unwrap();
        assert!(
            hedge.contains("alice/demo may have been created"),
            "{hedge}"
        );
        assert!(hedge.contains("Check your repositories on GitHub before retrying"));
        assert!(!message.contains("was created"), "{message}");
    }

    #[test]
    fn publish_create_args_leave_the_push_out() {
        let args = super::gh_publish_create_args("alice/demo", true, "", "");
        assert_eq!(
            args,
            [
                "repo",
                "create",
                "alice/demo",
                "--source",
                ".",
                "--remote",
                "origin",
                "--private"
            ]
        );
        let args = super::gh_publish_create_args("demo", false, "d e", "https://x.test");
        assert_eq!(
            args[7..],
            [
                "--public",
                "--description",
                "d e",
                "--homepage",
                "https://x.test"
            ]
        );
        assert!(!args.contains(&"--push"));
    }

    #[test]
    fn publish_push_failure_leads_with_the_created_repository() {
        let head = "The GitHub repository alice/demo WAS created and origin points at it — retry the push.";
        for error in [
            AppError::Git {
                code: 128,
                stderr: "fatal: unable to access".into(),
            },
            AppError::Busy {
                holder: "fetch".into(),
            },
            AppError::Timeout(600),
        ] {
            let detail = error.to_string();
            let wrapped = super::gh_publish_push_error("alice/demo", error);
            assert!(matches!(wrapped, AppError::Gh(_)), "{wrapped:?}");
            let message = wrapped.to_string();
            let (first, rest) = message.split_once('\n').unwrap();
            assert_eq!(first, head);
            assert_eq!(rest, detail);
        }
        let lead = "Publishing didn't finish, but the GitHub repository alice/demo WAS created and origin points at it.";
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
            let AppError::Gh(message) = super::gh_publish_push_error("alice/demo", refusal) else {
                panic!("{own}: a refusal after the create is disclosed as gh");
            };
            let lines: Vec<&str> = message.lines().collect();
            assert_eq!(lines, [lead, own.as_str()], "{own}");
            assert!(lines[0].contains("WAS created"));
            for absent in ["push manually", "retry", "\u{2014}"] {
                assert!(!lines[0].contains(absent), "{absent}: {message}");
            }
        }
    }

    fn publish_git(dir: &std::path::Path, args: &[&str]) -> String {
        use crate::git::runner::TestGitEnv;
        let out = std::process::Command::new("git")
            .test_git_env()
            .current_dir(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A repository on `feat/x` beside `gd/session/x` whose `origin` is a local bare
    /// repository behind a three-slash `file:///` URL pinned non-mirror. Nothing here
    /// runs gh: the tests below call only the preflight and the push half.
    fn publish_fixture() -> (tempfile::TempDir, String, std::path::PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-gh-publish-")
            .tempdir()
            .unwrap();
        let work = dir.path().join("work");
        let bare = dir.path().join("origin.git");
        std::fs::create_dir_all(&work).unwrap();
        publish_git(dir.path(), &["init", "-q", "--bare", "origin.git"]);
        publish_git(&work, &["init", "-q", "-b", "main"]);
        publish_git(&work, &["config", "user.name", "t"]);
        publish_git(&work, &["config", "user.email", "t@example.com"]);
        publish_git(&work, &["config", "commit.gpgsign", "false"]);
        publish_git(&work, &["commit", "-q", "--allow-empty", "-m", "seed"]);
        publish_git(&work, &["checkout", "-q", "-b", "feat/x"]);
        publish_git(&work, &["branch", "gd/session/x"]);
        let path = bare.to_string_lossy().replace('\\', "/");
        let url = format!("file:///{}", path.trim_start_matches('/'));
        publish_git(&work, &["config", "remote.origin.url", &url]);
        publish_git(&work, &["config", "remote.origin.mirror", "false"]);
        let work_s = work.to_string_lossy().into_owned();
        (dir, work_s, bare)
    }

    /// HEAD switched to a session or Keep local branch after the dispatch read is refused
    /// by the preflight's own guard, ahead of the existing-origin refusal.
    #[tokio::test]
    async fn head_switch_github_preflight_refuses_before_the_origin_copy() {
        let (_dir, work, _bare) = publish_fixture();
        let path = std::path::Path::new(&work);
        let origin_copy = "this repository already has an origin remote — push to it instead";
        match super::gh_publish_preflight(&work).await {
            Err(AppError::InvalidArgument(m)) => assert_eq!(m, origin_copy, "plain branch"),
            other => panic!("plain branch: expected the origin copy, got {other:?}"),
        }
        crate::git::branches::set_branch_keep_local_core(&work, "feat/x", true)
            .await
            .unwrap();
        match super::gh_publish_preflight(&work).await {
            Err(AppError::BranchKeptLocal { branch }) => assert_eq!(branch, "feat/x"),
            other => panic!("Keep local: expected BranchKeptLocal, got {other:?}"),
        }
        publish_git(path, &["checkout", "-q", "gd/session/x"]);
        match super::gh_publish_preflight(&work).await {
            Err(AppError::BranchIsAgentSession { branch }) => assert_eq!(branch, "gd/session/x"),
            other => panic!("session: expected the session refusal, got {other:?}"),
        }
        publish_git(path, &["checkout", "-q", "--detach"]);
        match super::gh_publish_preflight(&work).await {
            Err(AppError::InvalidArgument(m)) => {
                assert_eq!(m, "check out a branch before publishing (detached HEAD)")
            }
            other => panic!("detached: expected the detached refusal, got {other:?}"),
        }
    }

    /// The push half sends the branch by name with `-u` to the origin gh added, so the
    /// branch tracks it; the remote holds exactly the local tip.
    #[tokio::test]
    async fn publish_push_sends_the_branch_and_sets_its_upstream() {
        let (_dir, work, bare) = publish_fixture();
        let path = std::path::Path::new(&work);
        super::gh_publish_push(&crate::state::AppState::default(), &work, "feat/x", "demo")
            .await
            .unwrap();
        assert_eq!(
            publish_git(&bare, &["rev-parse", "refs/heads/feat/x"]),
            publish_git(path, &["rev-parse", "refs/heads/feat/x"])
        );
        assert_eq!(
            publish_git(path, &["config", "branch.feat/x.remote"]),
            "origin"
        );
        assert_eq!(
            publish_git(path, &["config", "branch.feat/x.merge"]),
            "refs/heads/feat/x"
        );
        let heads = publish_git(&bare, &["for-each-ref", "--format=%(refname)"]);
        assert_eq!(heads, "refs/heads/feat/x");
    }

    /// A push that fails after the create leads with the repository left behind, git's
    /// own failure below it. The origin is a missing local bare repository: no gh runs.
    #[tokio::test]
    async fn publish_push_failure_discloses_the_created_repository() {
        let (dir, work, _bare) = publish_fixture();
        let path = std::path::Path::new(&work);
        let missing = dir.path().join("missing.git");
        let missing = missing.to_string_lossy().replace('\\', "/");
        let url = format!("file:///{}", missing.trim_start_matches('/'));
        publish_git(path, &["config", "remote.origin.url", &url]);
        let err =
            super::gh_publish_push(&crate::state::AppState::default(), &work, "feat/x", "demo")
                .await
                .expect_err("a missing origin can't take the push");
        let AppError::Gh(message) = err else {
            panic!("expected AppError::Gh, got {err:?}");
        };
        let mut lines = message.lines();
        assert_eq!(
            lines.next(),
            Some(
                "The GitHub repository demo WAS created and origin points at it — retry the push."
            )
        );
        let git_line = lines.next().unwrap_or_default();
        assert!(
            git_line.contains("missing.git") || git_line.contains("does not appear"),
            "git's own failure follows: {message}"
        );
    }

    /// Order in `gh_publish_repo`, pinned by source: the name check, then the local
    /// preflight, then the first gh call; the preflight runs both guards with `?`. The
    /// mutation controls run on the carved text, never against gh.
    #[test]
    fn github_publish_guards_precede_the_network_existing_origin() {
        use crate::github::repo_meta::tests::wiring_body;
        fn guards_precede(scan: &Scan) -> Result<(), String> {
            // The first `is_empty` on a name (a path or field whose name ends with `name`)
            // anchors the check; the preflight orders are measured from its receiver.
            let tests = scan.methods("is_empty");
            let check = tests.iter().find(|m| {
                m.receiver().is_some_and(|r| {
                    matches!(r.kind(), Kind::Path | Kind::Field) && r.name().ends_with("name")
                })
            });
            let check = check.ok_or("no `name.is_empty()`")?;
            // The check is the condition of an `if` statement whose branch returns an Err.
            let rejects = check
                .stmt()
                .filter(|s| s.kind() == Kind::Stmt)
                .and_then(|s| s.expr())
                .filter(|i| i.kind() == Kind::If)
                .is_some_and(|i| {
                    i.cond().is_some_and(|c| {
                        c.at().start <= check.at().start && check.at().end <= c.at().end
                    }) && i.stmts().iter().any(|st| {
                        st.expr().is_some_and(|r| {
                            r.kind() == Kind::Return
                                && r.expr()
                                    .is_some_and(|e| e.kind() == Kind::Call && e.path() == "Err")
                        })
                    })
                });
            if !rejects {
                return Err("the name check is not an `if` that returns an Err".into());
            }
            // The preflight is the very next statement after the name check's, so no
            // gh-reaching helper can slip in ahead of it.
            let next = check.stmt().and_then(|s| s.next());
            let preflight =
                next.filter(|l| l.is("let branch = gh_publish_preflight(&repo_path).await?;"));
            let preflight = preflight.ok_or("the name check is not followed by the preflight")?;
            let earlier = scan.reach("gh_publish_preflight");
            if earlier.iter().any(|p| p.at().start < check.at().start) {
                return Err("a preflight call before the name check".into());
            }
            let networks = scan.reach("run_gh");
            if networks
                .first()
                .is_none_or(|n| n.at().start < preflight.at().end)
            {
                return Err("a gh call before the preflight".into());
            }
            if scan.lits().iter().any(|l| l.value() == Some("--push")) {
                return Err("a \"--push\" literal".into());
            }
            // The whole condition, so a weakened operator or a dropped half is no name check.
            let whole = check
                .stmt()
                .and_then(|s| s.expr())
                .and_then(|i| i.cond())
                .is_some_and(|c| c.is("name.is_empty() || name.starts_with('-')"));
            if !whole {
                return Err(
                    "the name check's condition is not `name.is_empty() || name.starts_with('-')`"
                        .into(),
                );
            }
            Ok(())
        }
        fn inserted_before(body: &str, needle: &str, line: &str) -> String {
            let mut out = Vec::new();
            for l in body.lines() {
                if l.contains(needle) {
                    out.push(line);
                }
                out.push(l);
            }
            out.join("\n")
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
        let source = include_str!("pr.rs");
        let name = "gh_publish_repo";
        let body = wiring_body(source, name);
        assert_eq!(guards_precede(&Scan::body(name, &body)), Ok(()), "{name}");
        // Both halves of the name check required, spliced at the condition's own operands.
        let scan = Scan::body(name, &body);
        let cond = scan
            .methods("is_empty")
            .filter(|m| m.receiver().is_some_and(|r| r.is("name")))
            .expect_first()
            .stmt()
            .and_then(|s| s.expr())
            .and_then(|i| i.cond())
            .unwrap_or_else(|| panic!("{name}: the name check's condition"));
        let (lhs, rhs) = (cond.lhs().unwrap(), cond.rhs().unwrap());
        let both = spliced(
            &body,
            cond.at().start..cond.at().end,
            &format!("{} && {}", lhs.src(), rhs.src()),
        );
        assert_eq!(
            guards_precede(&Scan::body(name, &both)),
            Err(
                "the name check's condition is not `name.is_empty() || name.starts_with('-')`"
                    .into()
            ),
            "{name}: a name check needing both halves must flip"
        );
        let asserted = body.replacen(
            "    if name.is_empty() || name.starts_with('-') {\n        return Err(AppError::InvalidArgument(\n            \"a repository name is required\".into(),\n        ));\n    }",
            "    debug_assert!(!name.is_empty() && !name.starts_with('-'));",
            1,
        );
        assert_ne!(asserted, body);
        let no_return = body.replacen(
            "        return Err(AppError::InvalidArgument(",
            "        let _ = Err::<(), _>(AppError::InvalidArgument(",
            1,
        );
        let ok_return = body.replacen(
            "        return Err(AppError::InvalidArgument(",
            "        return Ok(AppError::InvalidArgument(",
            1,
        );
        for (what, mutant) in [
            ("a debug_assert! check", &asserted),
            ("a check that returns no Err", &no_return),
            ("a check that returns an Ok", &ok_return),
        ] {
            assert_ne!(*mutant, body, "{name}: {what}");
            let why = guards_precede(&Scan::body(name, mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "the name check is not an `if` that returns an Err",
                "{name}: {what}: {why}"
            );
        }
        let adjacency = "the name check is not followed by the preflight";
        let mutants = [
            (
                "preflight deleted",
                without(&body, "gh_publish_preflight("),
                adjacency,
            ),
            (
                "preflight after the create",
                moved_after(
                    &body,
                    "gh_publish_preflight(",
                    ".map_err(|e| gh_publish_create_error(name, e))?;",
                ),
                adjacency,
            ),
            (
                "name check deleted",
                body.replacen("name.is_empty() || ", "", 1),
                "no `name.is_empty()`",
            ),
            (
                "a statement before the preflight",
                inserted_before(
                    &body,
                    "gh_publish_preflight(",
                    "    gh_wrapper(&repo_path).await?;",
                ),
                adjacency,
            ),
        ];
        for (what, mutant, clause) in mutants {
            assert_ne!(mutant, body, "{name}: {what}: the mutation changed nothing");
            let why = guards_precede(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        // Each order flips with adjacency intact: a gh call inside the name check, a
        // preflight ahead of it, and a preflight inside its condition ahead of the name.
        let refusal = "        return Err(AppError::InvalidArgument(";
        let gh_early = "        run_gh(None, &[], t).await?;";
        let preflight = "gh_publish_preflight(&repo_path).await?";
        let in_cond = format!("if {preflight}.is_empty() || name.is_empty() || ");
        for (what, mutant, clause) in [
            (
                "a gh call in the name check",
                inserted_before(&body, refusal, gh_early),
                "a gh call before the preflight",
            ),
            (
                "a preflight ahead of the name check",
                inserted_before(
                    &body,
                    "    let name = name.trim();",
                    &format!("    {preflight};"),
                ),
                "a preflight call before the name check",
            ),
            (
                "a preflight in the condition",
                body.replacen("if name.is_empty() || ", &in_cond, 1),
                "a preflight call before the name check",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = guards_precede(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }

        // Adjacency, the preflight's whole `let` and the `--push` literal each flip alone.
        for (what, mutant, clause) in [
            (
                "a gap before the preflight",
                inserted_before(&body, "gh_publish_preflight(", "    let pause = ();"),
                "the name check is not followed by the preflight",
            ),
            (
                "an annotated preflight",
                body.replacen(
                    "let branch = gh_publish_preflight(",
                    "let branch: String = gh_publish_preflight(",
                    1,
                ),
                "the name check is not followed by the preflight",
            ),
            (
                "a --push flag",
                format!("{body};\n    args.push(\"--push\")"),
                "a \"--push\" literal",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = guards_precede(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        fn preflight_orders_guards(scan: &Scan) -> Result<(), String> {
            let guard = |n: &Node| n.args_are(&["repo_path"]) && n.chain_names() == ["await", "?"];
            let branch = scan.calls("publish_branch").first().filter(guard);
            let branch = branch.ok_or("no `publish_branch(repo_path).await?`")?;
            let origin = scan.reach("refuse_existing_origin").first().filter(|n| {
                n.kind() == Kind::Call && n.is_named("refuse_existing_origin") && guard(n)
            });
            let origin = origin.ok_or("no `refuse_existing_origin(repo_path).await?` first")?;
            if branch.at().start >= origin.at().start {
                return Err("the origin guard runs before the branch read".into());
            }
            Ok(())
        }
        let name = "gh_publish_preflight";
        let preflight = wiring_body(source, name);
        assert_eq!(
            preflight_orders_guards(&Scan::body(name, &preflight)),
            Ok(()),
            "{name}"
        );
        let read = "let branch = crate::git::remote::publish_branch(repo_path).await?;";
        let guard = "crate::git::remote::refuse_existing_origin(repo_path).await?;";
        let unguarded = preflight.replacen(
            "refuse_existing_origin(repo_path).await?",
            "refuse_existing_origin(repo_path).await",
            1,
        );
        let swapped = preflight
            .replacen(read, "READ_SLOT", 1)
            .replacen(guard, read, 1)
            .replacen("READ_SLOT", guard, 1);
        // The first origin guard in reach is the one read: an earlier method or longer name
        // is no guard.
        let early = |line: &str| preflight.replacen(read, &format!("{read}\n    {line}"), 1);
        let method = early("x.refuse_existing_origin(repo_path).await?;");
        let longer = early("xrefuse_existing_origin(repo_path).await?;");
        for (mutant, clause) in [
            (
                unguarded,
                "no `refuse_existing_origin(repo_path).await?` first",
            ),
            (swapped, "the origin guard runs before the branch read"),
            (
                preflight.replacen(
                    "publish_branch(repo_path).await?",
                    "publish_branch(repo_path).await",
                    1,
                ),
                "no `publish_branch(repo_path).await?`",
            ),
            (
                method,
                "no `refuse_existing_origin(repo_path).await?` first",
            ),
            (
                longer,
                "no `refuse_existing_origin(repo_path).await?` first",
            ),
        ] {
            assert_ne!(mutant, preflight, "{name}");
            let why = preflight_orders_guards(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {clause} must flip"));
            assert_eq!(why, clause, "{name}: {why}");
        }

        fn push_rechecks_branch(scan: &Scan) -> Result<(), String> {
            let specs = scan.calls("publish_refspec");
            if !specs.iter().any(|c| c.args_are(&["branch"])) {
                return Err("no `publish_refspec(branch)`".into());
            }
            if !scan.idents("GH_NETWORK_TIMEOUT").is_empty() {
                return Err("a GH_NETWORK_TIMEOUT".into());
            }
            if scan.paths("NETWORK_TIMEOUT").is_empty() {
                return Err("no NETWORK_TIMEOUT".into());
            }
            let pushes = scan.calls("run_git_mutating_with_creds_for_branch");
            let Some(push) = pushes.first().filter(|_| pushes.len() == 1) else {
                return Err(format!("{} pushes, want 1", pushes.len()));
            };
            let n = push.args().len();
            let tail = n >= 2
                && push.arg(n - 2).is_some_and(|a| a.is("NETWORK_TIMEOUT"))
                && push.last_arg().is_some_and(|a| a.is("branch"));
            if !tail {
                return Err("the push does not end with `NETWORK_TIMEOUT, branch`".into());
            }
            Ok(())
        }
        let name = "gh_publish_push";
        let push = wiring_body(source, name);
        assert_eq!(
            push_rechecks_branch(&Scan::body(name, &push)),
            Ok(()),
            "{name}: the push re-checks the published branch at spawn"
        );
        for (mutant, clause) in [
            (
                push.replace("publish_refspec(branch)", "publish_refspec(name)"),
                "no `publish_refspec(branch)`",
            ),
            (
                push.replace("NETWORK_TIMEOUT", "OTHER_TIMEOUT"),
                "no NETWORK_TIMEOUT",
            ),
        ] {
            assert_ne!(mutant, push, "{name}: {clause}");
            assert_eq!(
                push_rechecks_branch(&Scan::body(name, &mutant)),
                Err(clause.into()),
                "{name}: {clause}"
            );
        }
        let gh_timeout = push.replacen("NETWORK_TIMEOUT,", "GH_NETWORK_TIMEOUT,", 1);
        let unpinned = push.replacen(
            "            branch,\n        )",
            "            name,\n        )",
            1,
        );
        // The timeout must be the second-to-last argument, not just present.
        let spaced = push.replacen(
            "            NETWORK_TIMEOUT,\n",
            "            NETWORK_TIMEOUT,\n            extra,\n",
            1,
        );
        let second = format!("{push};\n    run_git_mutating_with_creds_for_branch(x)");
        for (mutant, clause) in [
            (gh_timeout, "a GH_NETWORK_TIMEOUT"),
            (
                unpinned,
                "the push does not end with `NETWORK_TIMEOUT, branch`",
            ),
            (
                spaced,
                "the push does not end with `NETWORK_TIMEOUT, branch`",
            ),
            (second, "2 pushes, want 1"),
        ] {
            assert_ne!(mutant, push, "{name}");
            let why = push_rechecks_branch(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {clause} must flip"));
            assert_eq!(why, clause, "{name}: {why}");
        }
    }

    /// The three blobs `gh pr merge` writes to stderr when it refuses, assembled from
    /// cli/cli `pkg/cmd/pr/merge/merge.go` — `canMerge` writes the `is not mergeable`
    /// line plus the advice lines, `blockedReason` supplies the reason text. Fixtures
    /// rather than a live gh: reproducing them needs a protected repo, a stale branch
    /// and a conflicted one. The failure icon is a plain `X` under `NO_COLOR`
    /// (`iostreams::ColorScheme::FailureIcon`), which the runner sets.
    #[test]
    fn classifies_the_merge_refusals_gh_writes() {
        let blocked = "X Pull request theBGuy/GitDesktop#12 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.\nTo use administrator privileges to immediately merge the pull request, add the `--admin` flag.\n";
        assert_eq!(
            classify_gh_merge_refusal(blocked).as_deref(),
            Some("GitHub is blocking this merge — branch protections aren't satisfied yet.")
        );

        let behind = "X Pull request theBGuy/GitDesktop#12 is not mergeable: the head branch is not up to date with the base branch.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.\nTo use administrator privileges to immediately merge the pull request, add the `--admin` flag.\n";
        assert_eq!(
            classify_gh_merge_refusal(behind).as_deref(),
            Some("The branch is behind its base — update the branch, then merge.")
        );

        let dirty = "X Pull request theBGuy/GitDesktop#12 is not mergeable: the merge commit cannot be cleanly created.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.\nRun the following to resolve the merge conflicts locally:\n  gh pr checkout 12 && git fetch origin master && git merge origin/master\n";
        assert_eq!(
            classify_gh_merge_refusal(dirty).as_deref(),
            Some("The branch has conflicts with its base — resolve them, then merge.")
        );

        // The advice never survives into the rewritten message — it names flags and a
        // checkout flow the app doesn't offer.
        for raw in [blocked, behind, dirty] {
            let message = classify_gh_merge_refusal(raw).expect("classified");
            assert!(!message.contains("--auto"), "{message}");
            assert!(!message.contains("--admin"), "{message}");
            assert!(!message.contains("gh pr checkout"), "{message}");
        }
    }

    /// go-gh formats a GraphQL refusal as `GraphQL: <message> (<path>)`
    /// (`pkg/api/errors.go`). GitHub's own sentence is the useful part; the mutation
    /// path is plumbing.
    #[test]
    fn passes_a_graphql_refusal_through_without_its_plumbing() {
        assert_eq!(
            classify_gh_merge_refusal(
                "GraphQL: Pull Request is not mergeable (mergePullRequest)\n"
            )
            .as_deref(),
            Some("Pull Request is not mergeable")
        );
        // No path element — nothing to strip.
        assert_eq!(
            classify_gh_merge_refusal("GraphQL: Base branch was modified\n").as_deref(),
            Some("Base branch was modified")
        );
        // go-gh joins multiple errors with ", " and gives each its own path. Stripping
        // only the trailing one would leave `m1 (p1)` inline beside a bare `m2`, so the
        // whole line rides through as GitHub composed it.
        assert_eq!(
            classify_gh_merge_refusal(
                "GraphQL: Pull Request is not mergeable (mergePullRequest), Base branch was modified (mergePullRequest)\n"
            )
            .as_deref(),
            Some(
                "Pull Request is not mergeable (mergePullRequest), Base branch was modified (mergePullRequest)"
            )
        );
        // A parenthetical with a space in it is prose, not a path — a GraphQL path is
        // always one token, so the aside is kept.
        assert_eq!(
            classify_gh_merge_refusal(
                "GraphQL: Base branch was modified (review and try the merge again)\n"
            )
            .as_deref(),
            Some("Base branch was modified (review and try the merge again)")
        );
    }

    /// Fail-open control: an unrecognized failure must classify to nothing, so the
    /// caller surfaces gh's raw stderr rather than an invented reason.
    #[test]
    fn leaves_an_unrecognized_merge_failure_alone() {
        for raw in [
            "",
            "   \n\n",
            "gh: Not Found (HTTP 404)\n",
            "X Cannot use `-d` or `--delete-branch` when merge queue enabled\n",
            "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
        ] {
            assert_eq!(classify_gh_merge_refusal(raw), None, "raw: {raw:?}");
        }
    }

    /// Both PR branches ride a push refspec, so every character that could
    /// reshape one is refused before any remote work: `:` would retarget the
    /// push at an arbitrary remote ref, `*` would mirror-push every branch.
    #[test]
    fn validate_branch_rejects_refspec_metacharacters() {
        for bad in [
            "a:b", "a*b", "a?", "a[b", "a b", "a\\b", "a\u{7}b", "", "-x",
        ] {
            assert!(
                validate_branch(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
        for good in ["feat/x", "release-1.2", "v1.0.0"] {
            assert!(
                validate_branch(good).is_ok(),
                "expected {good:?} to be accepted"
            );
        }
    }

    /// A bare list row — only the identity the stack join reads is meaningful.
    fn pr_row(number: u64) -> PrInfo {
        PrInfo {
            number,
            url: String::new(),
            title: format!("PR {number}"),
            base_ref_name: "main".to_string(),
            head_ref_name: format!("feat-{number}"),
            is_draft: false,
            state: "OPEN".to_string(),
            author: None,
            labels: Vec::new(),
            created_at: String::new(),
            head_sha: String::new(),
            stack: None,
            stack_unknown: false,
            cross_repository: false,
        }
    }

    fn file(status: &str, filename: &str, patch: Option<&str>) -> GhPrFile {
        GhPrFile {
            filename: filename.to_string(),
            previous_filename: None,
            status: status.to_string(),
            patch: patch.map(str::to_string),
            additions: 0,
            deletions: 0,
            sha: String::new(),
        }
    }

    fn rest_commit(sha: &str, message: &str, git_name: &str, date: &str) -> GhPrRestCommit {
        GhPrRestCommit {
            sha: sha.to_string(),
            commit: GhPrRestCommitInner {
                message: message.to_string(),
                author: GhPrRestCommitGitAuthor {
                    name: git_name.to_string(),
                    date: date.to_string(),
                },
            },
            author: None,
        }
    }

    #[test]
    fn short_graphql_lists_are_complete_without_a_top_up() {
        // SYNTHETIC: empty and one-under-cap lists need no REST read.
        for count in [0, 99] {
            for ceiling in [None, Some(super::GH_REST_PR_COMMITS_CEILING)] {
                let expected: Vec<_> = (0..count).collect();
                let (rows, unknown, truncated) =
                    super::gh_top_up_or_unknown::<_, ()>(expected.clone(), None, ceiling);
                assert_eq!(rows, expected);
                assert_eq!((unknown, truncated), (false, false));
            }
        }
    }

    #[test]
    fn commit_top_ups_report_the_rest_ceiling() {
        // SYNTHETIC: below, exactly at and beyond the documented REST ceiling.
        let ceiling = super::GH_REST_PR_COMMITS_CEILING;
        for count in [ceiling - 1, ceiling, ceiling + 1] {
            let complete: Vec<_> = (0..count).collect();
            let (rows, unknown, truncated) = super::gh_top_up_or_unknown::<_, ()>(
                vec![usize::MAX; 100],
                Some(Ok(complete.clone())),
                Some(ceiling),
            );
            assert_eq!(rows, complete);
            assert_eq!((unknown, truncated), (count >= ceiling, count >= ceiling));
        }
    }

    #[test]
    fn successful_comment_and_review_top_ups_are_complete() {
        // SYNTHETIC: these REST lists have no commits-style endpoint ceiling.
        for count in [101, 250, 251] {
            let complete: Vec<_> = (0..count).collect();
            let (rows, unknown, truncated) = super::gh_top_up_or_unknown::<_, ()>(
                vec![usize::MAX; 100],
                Some(Ok(complete.clone())),
                None,
            );
            assert_eq!(rows, complete);
            assert_eq!((unknown, truncated), (false, false));
        }
    }

    #[test]
    fn failed_top_ups_retain_graphql_rows_and_mark_the_list_unknown() {
        // SYNTHETIC: commits, comments and reviewer verdicts retain 100 fallback rows.
        for ceiling in [None, Some(super::GH_REST_PR_COMMITS_CEILING)] {
            let fallback: Vec<_> = (0..100).collect();
            let (rows, unknown, truncated) = super::gh_top_up_or_unknown(
                fallback.clone(),
                Some(Err("REST read failed")),
                ceiling,
            );
            assert_eq!(rows, fallback);
            assert_eq!((unknown, truncated), (true, false));
        }
    }

    /// A `PrDetails` with everything empty but the stack fields — the wire shape
    /// is what these tests pin, not the payload.
    fn details_with_stack(
        stack: Option<PrStackInfo>,
        stack_members: Vec<PrStackMember>,
        stack_unknown: bool,
        members_unknown: bool,
    ) -> PrDetails {
        PrDetails {
            id: String::new(),
            number: 22,
            title: String::new(),
            body: String::new(),
            author: String::new(),
            author_avatar_url: String::new(),
            state: String::new(),
            is_draft: false,
            base_ref_name: String::new(),
            head_ref_name: String::new(),
            head_sha: None,
            base_sha: None,
            additions: 0,
            deletions: 0,
            url: String::new(),
            commits: Vec::new(),
            files: Vec::new(),
            files_unknown: false,
            files_truncated: false,
            reviews: Vec::new(),
            comments: Vec::new(),
            checks: Vec::new(),
            labels: Vec::new(),
            assignees: Vec::new(),
            reviewers: Vec::new(),
            completed_reviewers: Vec::new(),
            merge_commit_allowed: None,
            squash_merge_allowed: None,
            rebase_merge_allowed: None,
            stack,
            stack_members,
            stack_unknown,
            members_unknown,
            checks_unknown: false,
            comments_unknown: false,
            commits_unknown: false,
            reviewers_unknown: false,
            comments_truncated: false,
            commits_truncated: false,
            checks_truncated: false,
            mergeability: PrMergeability::unavailable(),
            cross_repository: false,
            maintainer_can_modify: None,
            head_repository_owner: None,
            locked: false,
            lock_unknown: false,
            active_lock_reason: None,
            viewer_can_comment: None,
            viewer_can_react: None,
            delete_source_branch: None,
        }
    }

    /// `deleteSourceBranch` is read by the TS mirror verbatim; unknown is an explicit null.
    #[test]
    fn delete_source_branch_serializes_camel_case() {
        let mut details = details_with_stack(None, Vec::new(), false, false);
        details.delete_source_branch = Some(true);
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["deleteSourceBranch"], true);
        assert!(v.get("delete_source_branch").is_none());

        let v = serde_json::to_value(details_with_stack(None, Vec::new(), false, false)).unwrap();
        assert!(v
            .get("deleteSourceBranch")
            .is_some_and(serde_json::Value::is_null));
    }

    /// The lock fields are read by the TS mirror verbatim, so their wire keys are
    /// pinned, and an unknown tri-state is an explicit null, never a missing key.
    #[test]
    fn conversation_fields_serialize_camel_case() {
        let mut details = details_with_stack(None, Vec::new(), false, false);
        details.locked = true;
        details.lock_unknown = false;
        details.active_lock_reason = Some("too_heated".to_string());
        details.viewer_can_comment = Some(false);
        details.viewer_can_react = Some(true);
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["locked"], true);
        assert_eq!(v["lockUnknown"], false);
        assert_eq!(v["activeLockReason"], "too_heated");
        assert_eq!(v["viewerCanComment"], false);
        assert_eq!(v["viewerCanReact"], true);
        for snake in [
            "lock_unknown",
            "active_lock_reason",
            "viewer_can_comment",
            "viewer_can_react",
        ] {
            assert!(v.get(snake).is_none(), "{snake}");
        }

        let v = serde_json::to_value(details_with_stack(None, Vec::new(), false, false)).unwrap();
        for key in ["activeLockReason", "viewerCanComment", "viewerCanReact"] {
            assert!(v.get(key).is_some_and(serde_json::Value::is_null), "{key}");
        }
    }

    #[test]
    fn archived_comment_refusal_maps_to_the_pinned_copy() {
        use super::{classify_gh_comment_refusal, GH_PR_ARCHIVED_READONLY};
        let archived = |e: AppError| matches!(e, AppError::Gh(m) if m == GH_PR_ARCHIVED_READONLY);
        // The measured refusal, verbatim.
        assert!(archived(classify_gh_comment_refusal(AppError::Gh(
            "GraphQL: Pull request is archived and its conversation is read-only (addComment)"
                .to_string()
        ))));
        // Inside a multi-line stderr.
        assert!(archived(classify_gh_comment_refusal(AppError::Gh(
            "warning: something first\nGraphQL: Pull request is archived and its conversation is read-only (addComment)\n"
                .to_string()
        ))));
        // Negative control: an unrelated refusal passes through unchanged.
        let other =
            "GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)";
        assert!(matches!(
            classify_gh_comment_refusal(AppError::Gh(other.to_string())),
            AppError::Gh(m) if m == other
        ));
        assert!(matches!(
            classify_gh_comment_refusal(AppError::Timeout(30)),
            AppError::Timeout(30)
        ));
        // The TS mirror matches this text byte for byte; it names the PR, never the repo.
        assert_eq!(
            GH_PR_ARCHIVED_READONLY,
            "This pull request is archived, so its conversation is read-only."
        );
    }

    #[test]
    fn side_call_lock_state_per_permission_and_null_field() {
        use super::{repo_merge_settings_from, PrConversationState};
        let answer =
            |repo: serde_json::Value| serde_json::json!({ "data": { "repository": repo } });
        let locked_with = |perm: serde_json::Value| {
            answer(serde_json::json!({
                "mergeCommitAllowed": true,
                "squashMergeAllowed": false,
                "rebaseMergeAllowed": true,
                "viewerPermission": perm,
                "pullRequest": {
                    "locked": true,
                    "activeLockReason": "TOO_HEATED",
                    "viewerCanReact": false
                }
            }))
        };
        for (perm, expected) in [
            (serde_json::json!("READ"), Some(false)),
            (serde_json::json!("TRIAGE"), None),
            (serde_json::json!("WRITE"), Some(true)),
            (serde_json::json!("MAINTAIN"), Some(true)),
            (serde_json::json!("ADMIN"), Some(true)),
            (serde_json::Value::Null, None),
            (serde_json::json!("SOMETHING_NEW"), None),
        ] {
            let s = repo_merge_settings_from(&locked_with(perm.clone()));
            assert_eq!(
                s.conversation,
                PrConversationState {
                    locked: true,
                    lock_unknown: false,
                    active_lock_reason: Some("too_heated".to_string()),
                    viewer_can_comment: expected,
                    viewer_can_react: Some(false),
                },
                "{perm}"
            );
            // Merge settings parse exactly as before.
            assert_eq!(
                (
                    s.merge_commit_allowed,
                    s.squash_merge_allowed,
                    s.rebase_merge_allowed
                ),
                (Some(true), Some(false), Some(true))
            );
        }

        // Each reason lowercases to the REST form; a null reason stays None.
        for (reason, expected) in [
            (serde_json::json!("OFF_TOPIC"), Some("off_topic")),
            (serde_json::json!("RESOLVED"), Some("resolved")),
            (serde_json::json!("SPAM"), Some("spam")),
            (serde_json::json!("TOO_HEATED"), Some("too_heated")),
            (serde_json::Value::Null, None),
        ] {
            let s = repo_merge_settings_from(&answer(serde_json::json!({
                "viewerPermission": "READ",
                "pullRequest": { "locked": true, "activeLockReason": reason, "viewerCanReact": true }
            })));
            assert_eq!(
                s.conversation.active_lock_reason.as_deref(),
                expected,
                "{reason}"
            );
            assert!(s.conversation.locked && !s.conversation.lock_unknown);
        }

        // Unlocked: never holds the composer, whatever the permission.
        let s = repo_merge_settings_from(&answer(serde_json::json!({
            "viewerPermission": "READ",
            "pullRequest": { "locked": false, "activeLockReason": null, "viewerCanReact": true }
        })));
        assert_eq!(
            s.conversation,
            PrConversationState {
                locked: false,
                lock_unknown: false,
                active_lock_reason: None,
                viewer_can_comment: None,
                viewer_can_react: Some(true),
            }
        );

        // viewerCanReact passes through verbatim, null as unknown.
        for (react, expected) in [
            (serde_json::json!(true), Some(true)),
            (serde_json::json!(false), Some(false)),
            (serde_json::Value::Null, None),
        ] {
            let s = repo_merge_settings_from(&answer(serde_json::json!({
                "viewerPermission": "WRITE",
                "pullRequest": { "locked": true, "activeLockReason": null, "viewerCanReact": react }
            })));
            assert_eq!(s.conversation.viewer_can_react, expected, "{react}");
            assert_eq!(s.conversation.viewer_can_comment, Some(true));
        }

        // locked unreadable: unknown, the other PR fields still read.
        let s = repo_merge_settings_from(&answer(serde_json::json!({
            "mergeCommitAllowed": true,
            "viewerPermission": "READ",
            "pullRequest": { "locked": null, "activeLockReason": null, "viewerCanReact": true }
        })));
        assert_eq!(
            s.conversation,
            PrConversationState {
                locked: false,
                lock_unknown: true,
                active_lock_reason: None,
                viewer_can_comment: None,
                viewer_can_react: Some(true),
            }
        );
        assert_eq!(s.merge_commit_allowed, Some(true));

        // pullRequest null: lock unknown, merge settings keep reading.
        let s = repo_merge_settings_from(&answer(serde_json::json!({
            "mergeCommitAllowed": false,
            "viewerPermission": "ADMIN",
            "pullRequest": null
        })));
        assert_eq!(s.conversation, PrConversationState::default());
        assert_eq!(s.merge_commit_allowed, Some(false));

        // repository null, or no data at all: everything unknown.
        for value in [answer(serde_json::Value::Null), serde_json::json!({})] {
            let s = repo_merge_settings_from(&value);
            assert_eq!(s.conversation, PrConversationState::default());
            assert_eq!(
                (
                    s.merge_commit_allowed,
                    s.squash_merge_allowed,
                    s.rebase_merge_allowed
                ),
                (None, None, None)
            );
        }

        // A failed side-call (the caller's unwrap_or_default) reads unknown, not unlocked.
        let failed = super::RepoMergeSettings::default();
        assert!(failed.conversation.lock_unknown && !failed.conversation.locked);
    }

    /// The query must select the lock fields, type `$number` as `Int!`, and never the
    /// review-level `viewerCannotUpdateReasons` (it errors on archived PRs).
    #[test]
    fn side_call_query_selects_lock_fields_and_stays_archive_safe() {
        let q = super::REPO_MERGE_SETTINGS_QUERY;
        assert!(q.contains("$number:Int!"));
        assert!(q.contains("viewerPermission"));
        assert!(q.contains("pullRequest(number:$number){ locked activeLockReason viewerCanReact }"));
        assert!(!q.contains("viewerCannotUpdateReasons"));
    }

    /// The frontend reads these keys verbatim; a serde rename slip here has
    /// silently produced `undefined` in TS before, so the wire shape is pinned.
    #[test]
    fn stack_fields_serialize_camel_case() {
        let details = details_with_stack(
            Some(PrStackInfo {
                id: "133465".to_string(),
                position: 1,
                size: 2,
            }),
            vec![PrStackMember {
                number: 21,
                title: "bottom".to_string(),
                state: "merged".to_string(),
                position: 1,
                head_ref_name: "feat-a".to_string(),
                base_ref_name: "main".to_string(),
            }],
            false,
            false,
        );
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["stack"]["id"], "133465");
        assert_eq!(v["stack"]["position"], 1);
        assert_eq!(v["stack"]["size"], 2);
        assert_eq!(v["stackMembers"][0]["number"], 21);
        assert_eq!(v["stackMembers"][0]["state"], "merged");
        assert_eq!(v["stackMembers"][0]["headRefName"], "feat-a");
        assert_eq!(v["stackMembers"][0]["baseRefName"], "main");
        // Snake-case keys must NOT appear.
        assert!(v.get("stack_members").is_none());
        assert!(v["stackMembers"][0].get("head_ref_name").is_none());

        assert_eq!(v["stackUnknown"], false);
        assert!(v.get("stack_unknown").is_none());
        assert_eq!(v["membersUnknown"], false);
        assert!(v.get("members_unknown").is_none());
        assert_eq!(v["checksUnknown"], false);
        assert!(v.get("checks_unknown").is_none());
        assert_eq!(v["commentsUnknown"], false);
        assert_eq!(v["commentsTruncated"], false);
        assert_eq!(v["commitsTruncated"], false);
        assert_eq!(v["checksTruncated"], false);
        assert!(v.get("comments_unknown").is_none());

        // Unstacked: an explicit null plus an empty array, never a missing key.
        let v = serde_json::to_value(details_with_stack(None, Vec::new(), false, false)).unwrap();
        assert!(v["stack"].is_null());
        assert_eq!(v["stackMembers"], serde_json::json!([]));
        assert_eq!(v["stackUnknown"], false);
        assert_eq!(v["membersUnknown"], false);

        // Probe failed: `stack` is null exactly as for an unstacked PR, so
        // `stackUnknown` is the ONLY signal separating the two — it must always be
        // present, never skipped.
        let v = serde_json::to_value(details_with_stack(None, Vec::new(), true, false)).unwrap();
        assert!(v["stack"].is_null());
        assert_eq!(v["stackUnknown"], true);

        // Member fetch failed: an empty `stackMembers` beside a known `stack` reads
        // exactly like a one-PR stack, so `membersUnknown` must always be present.
        let stack = PrStackInfo {
            id: "133465".to_string(),
            position: 1,
            size: 2,
        };
        let v =
            serde_json::to_value(details_with_stack(Some(stack), Vec::new(), false, true)).unwrap();
        assert_eq!(v["stackMembers"], serde_json::json!([]));
        assert_eq!(v["stackUnknown"], false);
        assert_eq!(v["membersUnknown"], true);

        let mut details = details_with_stack(None, Vec::new(), false, false);
        details.checks_unknown = true;
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["checks"], serde_json::json!([]));
        assert_eq!(v["checksUnknown"], true);
        assert!(v.get("checks_unknown").is_none());

        let mut details = details_with_stack(None, Vec::new(), false, false);
        details.comments_unknown = true;
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["comments"], serde_json::json!([]));
        assert_eq!(v["commentsUnknown"], true);
        assert!(v.get("comments_unknown").is_none());
    }

    #[test]
    fn detail_unknown_and_truncated_fields_serialize_camel_case() {
        // SYNTHETIC: complete, failed and capped reads exercise the IPC wire contract.
        for (unknown, truncated) in [(false, false), (true, false), (true, true)] {
            let mut details = details_with_stack(None, Vec::new(), false, false);
            details.comments_unknown = unknown;
            details.checks_unknown = unknown;
            details.commits_unknown = unknown;
            details.reviewers_unknown = unknown;
            details.files_unknown = unknown;
            details.files_truncated = truncated;
            details.head_sha = (!unknown).then(|| "a".repeat(40));
            details.comments_truncated = truncated;
            details.commits_truncated = truncated;
            details.checks_truncated = truncated;
            let v = serde_json::to_value(&details).unwrap();
            for field in ["comments", "commits", "checks", "files"] {
                assert_eq!(v[format!("{field}Unknown")], unknown);
                assert_eq!(v[format!("{field}Truncated")], truncated);
                assert!(v.get(format!("{field}_unknown")).is_none());
                assert!(v.get(format!("{field}_truncated")).is_none());
            }
            assert_eq!(v["reviewersUnknown"], unknown);
            assert!(v.get("reviewers_unknown").is_none());
            assert_eq!(v["headSha"], serde_json::json!(details.head_sha));
            assert!(v.get("head_sha").is_none());
        }
    }

    #[test]
    fn review_threads_wrapper_uses_camel_case() {
        for truncated in [false, true] {
            let value = serde_json::to_value(super::ReviewThreadsOut {
                threads: Vec::new(),
                threads_truncated: truncated,
            })
            .unwrap();
            assert_eq!(
                value,
                serde_json::json!({ "threads": [], "threadsTruncated": truncated })
            );
        }
    }

    async fn walk_review_threads(
        pages: Vec<(bool, &str)>,
    ) -> (super::ReviewThreadsOut, Vec<Option<String>>) {
        let mut pages = pages.into_iter();
        let mut requested = Vec::new();
        let result = super::gh_review_threads_paged(
            |cursor| {
                requested.push(cursor);
                let (has_next, end_cursor) = pages.next().expect("unexpected page request");
                let body = serde_json::json!({
                    "data": {"repository": {"pullRequest": {"reviewThreads": {
                        "pageInfo": {"hasNextPage": has_next, "endCursor": end_cursor},
                        "nodes": [{"id": end_cursor, "comments": {"nodes": [{"body": "comment"}]}}],
                    }}}}
                })
                .to_string();
                async move { Ok(body) }
            },
            |_, _| -> std::future::Ready<super::AppResult<String>> {
                panic!("unexpected reply top-up")
            },
        )
        .await
        .unwrap();
        (result, requested)
    }

    /// One complete threads page holding a single thread whose first reply page
    /// reports more (`inner_cursor`), with `replies(call)` standing in for each top-up
    /// page. Returns the read and every `(thread id, cursor)` the top-up requested.
    async fn walk_thread_with_more_replies(
        thread_id: &str,
        inner_cursor: &str,
        mut replies: impl FnMut(usize) -> super::AppResult<String>,
    ) -> (super::ReviewThreadsOut, Vec<(String, String)>) {
        let page = serde_json::json!({
            "data": {"repository": {"pullRequest": {"reviewThreads": {
                "pageInfo": {"hasNextPage": false, "endCursor": "t"},
                "nodes": [{"id": thread_id, "comments": {
                    "pageInfo": {"hasNextPage": true, "endCursor": inner_cursor},
                    "nodes": [{"body": "opener"}],
                }}],
            }}}}
        })
        .to_string();
        let mut requested = Vec::new();
        let result = super::gh_review_threads_paged(
            |_| std::future::ready(Ok(page.clone())),
            |id, cursor| {
                requested.push((id, cursor));
                std::future::ready(replies(requested.len()))
            },
        )
        .await
        .unwrap();
        (result, requested)
    }

    fn reply_page(has_next: bool, end_cursor: &str) -> super::AppResult<String> {
        Ok(serde_json::json!({"data": {"node": {"comments": {
            "pageInfo": {"hasNextPage": has_next, "endCursor": end_cursor},
            "nodes": [{"body": "reply"}],
        }}}})
        .to_string())
    }

    #[tokio::test]
    async fn review_threads_stay_complete_when_the_reply_top_up_finishes() {
        let (result, requested) =
            walk_thread_with_more_replies("T1", "c0", |_| reply_page(false, "")).await;
        assert!(!result.threads_truncated);
        assert_eq!(result.threads[0].comments.len(), 2);
        assert_eq!(requested, vec![("T1".into(), "c0".into())]);
    }

    #[tokio::test]
    async fn review_threads_report_replies_a_failed_top_up_left_unread() {
        let (result, requested) = walk_thread_with_more_replies("T1", "c0", |_| {
            Err(super::AppError::Gh("network".into()))
        })
        .await;
        assert!(result.threads_truncated);
        assert_eq!(result.threads[0].comments.len(), 1);
        assert_eq!(requested.len(), 1);
    }

    #[tokio::test]
    async fn review_threads_report_replies_a_top_up_page_could_not_read() {
        for page in [
            serde_json::json!({"data": {"node": null}}),
            serde_json::json!({"data": {"node": {"comments": null}}}),
            serde_json::json!({"data": {"node": {}}}),
        ] {
            let page = page.to_string();
            let (result, requested) =
                walk_thread_with_more_replies("T1", "c0", |_| Ok(page.clone())).await;
            assert!(result.threads_truncated, "{page}");
            assert_eq!(result.threads[0].comments.len(), 1);
            assert_eq!(requested.len(), 1);
        }
    }

    #[tokio::test]
    async fn review_threads_report_replies_without_a_cursor_or_thread_id() {
        for (thread_id, inner_cursor) in [("T1", ""), ("", "c0")] {
            let (result, requested) =
                walk_thread_with_more_replies(thread_id, inner_cursor, |_| {
                    panic!("unexpected reply top-up")
                })
                .await;
            assert!(result.threads_truncated);
            assert_eq!(result.threads[0].comments.len(), 1);
            assert!(requested.is_empty());
        }
    }

    #[tokio::test]
    async fn review_threads_report_replies_past_the_top_up_page_cap() {
        let (result, requested) =
            walk_thread_with_more_replies("T1", "c0", |call| reply_page(true, &format!("c{call}")))
                .await;
        assert!(result.threads_truncated);
        assert_eq!(result.threads[0].comments.len(), 6);
        let cursors: Vec<&str> = requested.iter().map(|(_, c)| c.as_str()).collect();
        assert_eq!(cursors, vec!["c0", "c1", "c2", "c3", "c4"]);
    }

    #[tokio::test]
    async fn review_threads_report_remaining_pages_at_the_five_page_cap() {
        let (result, requested) = walk_review_threads(vec![
            (true, "1"),
            (true, "2"),
            (true, "3"),
            (true, "4"),
            (true, "5"),
        ])
        .await;
        assert!(result.threads_truncated);
        assert_eq!(result.threads.len(), 5);
        assert_eq!(
            requested,
            vec![
                None,
                Some("1".into()),
                Some("2".into()),
                Some("3".into()),
                Some("4".into())
            ]
        );
    }

    #[tokio::test]
    async fn review_threads_are_complete_when_an_early_page_has_no_next() {
        let (result, requested) = walk_review_threads(vec![(true, "next"), (false, "done")]).await;
        assert!(!result.threads_truncated);
        assert_eq!(result.threads.len(), 2);
        assert_eq!(requested, vec![None, Some("next".into())]);
    }

    #[tokio::test]
    async fn review_threads_report_unread_pages_when_the_cursor_is_empty() {
        let (result, requested) = walk_review_threads(vec![(true, "")]).await;
        assert!(result.threads_truncated);
        assert_eq!(result.threads.len(), 1);
        assert_eq!(requested, vec![None]);
    }

    #[test]
    fn files_top_up_failure_retains_base_rows_as_unknown_without_truncation() {
        let base: Vec<_> = (0..100).collect();
        let (rows, unknown, truncated) =
            super::gh_files_top_up_or_unknown(base.clone(), Some(Err::<Vec<i32>, _>(())));
        assert_eq!(rows, base);
        assert_eq!((unknown, truncated), (true, false));
        for top_up in [None, Some(Ok::<_, ()>(vec![101]))] {
            let expected = if top_up.is_some() {
                vec![101]
            } else {
                base.clone()
            };
            let (rows, unknown, truncated) =
                super::gh_files_top_up_or_unknown(base.clone(), top_up);
            assert_eq!(rows, expected);
            assert_eq!((unknown, truncated), (false, false));
        }
    }

    #[test]
    fn files_top_ups_report_the_rest_ceiling() {
        for count in [0, 2999, 3000] {
            let expected: Vec<_> = (0..count).collect();
            let (rows, unknown, truncated) = super::gh_files_top_up_or_unknown(
                vec![0; 100],
                Some(Ok::<_, ()>(expected.clone())),
            );
            assert_eq!(rows, expected);
            assert_eq!((unknown, truncated), (count == 3000, count == 3000));
        }
    }

    #[test]
    fn truncated_reads_are_always_unknown_independent_of_row_count() {
        // SYNTHETIC: empty/full capped reads, complete reads and a failed read.
        for read in [
            Ok((Vec::new(), false)),
            Ok((vec![1], false)),
            Ok((Vec::new(), true)),
            Ok((vec![1], true)),
            Err(()),
        ] {
            let expected = match &read {
                Ok((_, truncated)) => (*truncated, *truncated),
                Err(_) => (true, false),
            };
            let (_, unknown, truncated) = super::read_or_unknown(read);
            assert_eq!((unknown, truncated), expected);
            assert!(!truncated || unknown);
        }
    }

    #[test]
    fn pr_info_stack_defaults_absent_and_round_trips() {
        // `gh pr list --json` never emits a stack field — it must default, not fail.
        let row: PrInfo = serde_json::from_str(
            r#"{"number":7,"url":"u","title":"t","baseRefName":"main","headRefName":"f",
                "isDraft":false,"state":"OPEN"}"#,
        )
        .unwrap();
        assert!(row.stack.is_none());
        assert!(serde_json::to_value(&row).unwrap()["stack"].is_null());
        // A list row carries no member list, so it has no `membersUnknown` either —
        // that flag belongs to the detail payload alone.
        assert!(serde_json::to_value(&row)
            .unwrap()
            .get("membersUnknown")
            .is_none());

        let joined: PrInfo = serde_json::from_str(
            r#"{"number":7,"url":"u","title":"t","baseRefName":"main","headRefName":"f",
                "isDraft":false,"state":"OPEN","stack":{"id":"9","position":2,"size":3}}"#,
        )
        .unwrap();
        let stack = joined.stack.expect("stack should round-trip");
        assert_eq!((stack.id.as_str(), stack.position, stack.size), ("9", 2, 3));
    }

    /// The single reading that decides stacked-or-not on BOTH the detail and the
    /// merge path — a drift here silently changes which PRs cascade on merge.
    #[test]
    fn pull_stack_ref_reads_the_nullable_stack_object() {
        // The live shape: `stack` on a plain REST pull read.
        assert_eq!(
            pull_stack_ref(
                r#"{"number":22,"stack":{"id":133465,"number":22,"position":1,"size":2,
                    "base":{"ref":"main","sha":"cafe"}}}"#
            ),
            Some((22, 1, 2))
        );
        // Unstacked, both spellings.
        assert_eq!(pull_stack_ref(r#"{"number":22,"stack":null}"#), None);
        assert_eq!(pull_stack_ref(r#"{"number":22}"#), None);
        // An incomplete triple is NOT a stack — the merge path must not cascade on
        // a membership the detail view couldn't render.
        assert_eq!(
            pull_stack_ref(r#"{"stack":{"number":22,"position":1}}"#),
            None
        );
        assert_eq!(pull_stack_ref(r#"{"stack":{"position":1,"size":2}}"#), None);
        assert_eq!(pull_stack_ref(r#"{"stack":{}}"#), None);
        // Garbage in, no verdict out.
        assert_eq!(pull_stack_ref("not json"), None);
        assert_eq!(pull_stack_ref(r#"{"stack":"yes"}"#), None);
    }

    #[test]
    fn stack_members_map_bottom_to_top_with_merged_layers() {
        // A stacks-endpoint entry: `pull_requests` bottom→top, and a merged layer
        // stays a member (GitHub doesn't shrink a stack on merge).
        let entry: GhStackEntry = serde_json::from_str(
            r#"{"id":133465,"number":22,"open":true,"base":{"ref":"main"},
                "pull_requests":[
                  {"number":21,"title":"bottom","state":"closed","merged_at":"2026-08-04T00:00:00Z",
                   "head":{"ref":"feat-a"},"base":{"ref":"main"}},
                  {"number":23,"title":"top","state":"OPEN","merged_at":null,
                   "head":{"ref":"feat-b"},"base":{"ref":"feat-a"}}
                ]}"#,
        )
        .unwrap();
        let members = stack_members_from(&entry.pull_requests);
        assert_eq!(members.len(), 2);
        assert_eq!((members[0].number, members[0].position), (21, 1));
        // merged_at wins over the raw "closed" state.
        assert_eq!(members[0].state, "merged");
        assert_eq!(members[0].head_ref_name, "feat-a");
        assert_eq!((members[1].number, members[1].position), (23, 2));
        // Provider-neutral lowercase.
        assert_eq!(members[1].state, "open");
        assert_eq!(members[1].base_ref_name, "feat-a");
    }

    /// `queued` is STATE the MCP merge tool and the frontend branch on — a caller
    /// must never have to parse `cleanupWarning`'s prose to learn the PR didn't land.
    #[test]
    fn merge_outcome_pins_queued_in_both_states() {
        // Landed cleanly: no caveat, not queued.
        let v = serde_json::to_value(PrMergeOutcome::default()).unwrap();
        assert_eq!(v["queued"], false);
        assert!(v["cleanupWarning"].is_null());
        assert!(v.get("cleanup_warning").is_none());

        // Queued: the flag carries the state, the warning only the detail text.
        let v = serde_json::to_value(PrMergeOutcome {
            cleanup_warning: Some("Merging #7 was queued on GitHub…".to_string()),
            queued: true,
            stacked: true,
        })
        .unwrap();
        assert_eq!(v["queued"], true);
        assert!(v["cleanupWarning"].is_string());

        // Merged but cleanup failed: a caveat WITHOUT the queued flag — the two
        // caveat causes must stay distinguishable.
        let v = serde_json::to_value(PrMergeOutcome {
            cleanup_warning: Some("Merged #7, but the remote branch…".to_string()),
            queued: false,
            stacked: false,
        })
        .unwrap();
        assert_eq!(v["queued"], false);
        assert!(v["cleanupWarning"].is_string());
    }

    /// The frontend reads these exact keys; `stacked` gates its patch of lower layers.
    #[test]
    fn merge_outcome_wire_keys_are_exact() {
        let keys = |v: &serde_json::Value| {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        let plain = serde_json::to_value(PrMergeOutcome::default()).unwrap();
        let stacked = serde_json::to_value(PrMergeOutcome {
            stacked: true,
            ..Default::default()
        })
        .unwrap();
        for (v, want) in [(&plain, false), (&stacked, true)] {
            assert_eq!(keys(v), ["cleanupWarning", "queued", "stacked"], "{v}");
            assert_eq!(v["stacked"], want, "{v}");
            assert!(v.get("cleanup_warning").is_none(), "{v}");
        }
    }

    /// The list join's whole payload contract. The `open`-absent arm is the one
    /// that matters most: it fails CLOSED, so a field rename upstream unmarks every
    /// badge rather than marking dissolved stacks as live.
    #[test]
    fn stack_memberships_skip_dissolved_and_open_absent_stacks() {
        let raw: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
              {"number":22,"open":true,"pull_requests":[{"number":21},{"number":23},{"number":25}]},
              {"number":30,"open":false,"pull_requests":[{"number":31},{"number":32}]},
              {"number":40,"pull_requests":[{"number":41},{"number":42}]},
              {"number":"not-a-number","open":true,"pull_requests":[{"number":51}]},
              {"number":60,"open":true,"pull_requests":[{"number":61},{"number":62}]}
            ]"#,
        )
        .unwrap();
        let map = stack_memberships_from(raw);

        // Open stack: 1-based positions, size = member count.
        assert_eq!(map[&21].position, 1);
        assert_eq!(map[&23].position, 2);
        assert_eq!(map[&25].position, 3);
        assert_eq!(map[&21].size, 3);
        assert_eq!(map[&21].id, "22");
        // A dissolved stack (`open: false`) contributes nothing.
        assert!(!map.contains_key(&31));
        assert!(!map.contains_key(&32));
        // `open` ABSENT is skipped too — fails closed, never assumed live.
        assert!(!map.contains_key(&41));
        assert!(!map.contains_key(&42));
        // One malformed entry (`number` a string) drops itself…
        assert!(!map.contains_key(&51));
        // …and does NOT poison the entries after it.
        assert_eq!(map[&61].position, 1);
        assert_eq!(map[&62].position, 2);
        assert_eq!(map[&62].id, "60");
        assert_eq!(map.len(), 5);
    }

    /// `--slurp` wraps each page in an outer array, so the join must flatten one
    /// level before parsing — a stack on page 2 is otherwise invisible.
    #[test]
    fn slurped_pages_flatten_into_one_stack_list() {
        let pages: Vec<Vec<serde_json::Value>> = serde_json::from_str(
            r#"[
              [{"number":10,"open":false,"pull_requests":[{"number":11},{"number":12}]}],
              [{"number":20,"open":true,"pull_requests":[{"number":21},{"number":22}]}]
            ]"#,
        )
        .unwrap();
        let raw = flatten_slurped_pages(pages);
        assert_eq!(raw.len(), 2);
        let map = stack_memberships_from(raw);
        // The live stack from the SECOND page is the one the join needs.
        assert_eq!(map[&21].id, "20");
        assert_eq!(map[&22].position, 2);
        // Page 1's dissolved residue still contributes nothing.
        assert!(!map.contains_key(&11));

        // An empty page list is a valid answer, not an error.
        assert!(flatten_slurped_pages(Vec::new()).is_empty());
    }

    /// The stack create/add body: repeated `-F pull_requests[]=` pairs in the given
    /// order (the server treats it as bottom→top and does not sort).
    #[test]
    fn stack_write_args_repeat_the_typed_array_field() {
        let args = stack_write_args("repos/o/r/stacks", &[7, 8, 9]);
        assert_eq!(
            args,
            vec![
                "api",
                "--method",
                "POST",
                "repos/o/r/stacks",
                "-F",
                "pull_requests[]=7",
                "-F",
                "pull_requests[]=8",
                "-F",
                "pull_requests[]=9",
            ]
        );
    }

    /// Both write shapes parse to the stack number plus its members bottom→top; an
    /// unreadable success body errors NAMING the operation rather than defaulting.
    #[test]
    fn stack_write_outcome_reads_the_live_response_shapes() {
        // Create returns the full stack object.
        let created = stack_write_outcome_from(
            r#"{"id":123,"number":22,"node_id":"S_kg","url":"https://api.github.com/…",
                "base":{"ref":"main"},"open":true,"created_at":"2026-08-05T00:00:00Z",
                "pull_requests":[{"number":21,"title":"a"},{"number":23,"title":"b"}]}"#,
            "stack create",
        )
        .unwrap();
        assert_eq!(created.stack_number, 22);
        assert_eq!(created.members, vec![21, 23]);

        // Add returns the UPDATED stack — the appended PR last (top).
        let extended = stack_write_outcome_from(
            r#"{"number":22,"open":true,
                "pull_requests":[{"number":21},{"number":23},{"number":25}]}"#,
            "stack add",
        )
        .unwrap();
        assert_eq!(extended.stack_number, 22);
        assert_eq!(extended.members, vec![21, 23, 25]);

        // `let else` rather than unwrap_err: the outcome is a wire type, not a Debug one.
        // Unparseable body: an error that names the operation.
        let Err(err) = stack_write_outcome_from("not json", "stack create") else {
            panic!("an unreadable body must not yield an outcome");
        };
        assert!(
            matches!(err, AppError::Gh(ref m) if m.contains("stack create")),
            "got: {err}"
        );

        // Readable but missing the number: still an error, never a zero stack.
        let Err(err) =
            stack_write_outcome_from(r#"{"pull_requests":[{"number":21}]}"#, "stack add")
        else {
            panic!("a numberless stack must not yield an outcome");
        };
        assert!(
            matches!(err, AppError::Gh(ref m) if m.contains("stack number")),
            "got: {err}"
        );

        // Readable with no members: the outcome would claim an empty stack.
        let memberless = r#"{"number":22,"pull_requests":[]}"#;
        let Err(err) = stack_write_outcome_from(memberless, "stack create") else {
            panic!("a memberless stack must not yield an outcome");
        };
        assert!(
            matches!(err, AppError::Gh(ref m) if m.contains("members")),
            "got: {err}"
        );
    }

    #[test]
    fn gh_pr_list_args_emit_each_state_arms_exact_argv() {
        let base = |scope: &[&str]| -> Vec<String> {
            ["pr", "list", "--repo", "o/r"]
                .into_iter()
                .chain(scope.iter().copied())
                .chain(["--json", PR_LIST_FIELDS])
                .map(str::to_string)
                .collect()
        };
        let cases: [(&str, &[&str]); 3] = [
            ("open", &["--state", "open"]),
            ("closed", &["--state", "closed"]),
            ("merged", &["--state", "merged"]),
        ];
        for (state, scope) in cases {
            assert!(
                !gh_pr_list_args("o/r", state, None)
                    .unwrap()
                    .iter()
                    .any(|a| a == "--search"),
                "{state}"
            );
            assert_eq!(
                gh_pr_list_args("o/r", state, None).unwrap(),
                base(scope),
                "{state}"
            );
            let mut low = base(scope);
            low.extend(["--limit".to_string(), "1".to_string()]);
            assert_eq!(
                gh_pr_list_args("o/r", state, Some(0)).unwrap(),
                low,
                "{state}"
            );
            let mut high = base(scope);
            high.extend(["--limit".to_string(), "1000".to_string()]);
            assert_eq!(
                gh_pr_list_args("o/r", state, Some(2000)).unwrap(),
                high,
                "{state}"
            );
            let mut mid = base(scope);
            mid.extend(["--limit".to_string(), "250".to_string()]);
            assert_eq!(
                gh_pr_list_args("o/r", state, Some(250)).unwrap(),
                mid,
                "{state}"
            );
        }
    }

    #[test]
    fn gh_pr_list_args_reject_an_unknown_state() {
        for state in ["all", "", "Merged", "is:merged"] {
            let err = gh_pr_list_args("o/r", state, Some(10)).unwrap_err();
            assert!(
                err.to_string().contains("unknown PR state filter"),
                "{state}: {err}"
            );
        }
    }

    #[test]
    fn gh_pr_list_args_refuse_unmerged_as_a_graphql_state() {
        let err = gh_pr_list_args("o/r", "unmerged", Some(10)).unwrap_err();
        assert!(
            matches!(
                err,
                AppError::InvalidArgument(ref m)
                    if m == "PR state filter unmerged is not an argv arm: it is read through GraphQL"
            ),
            "got: {err}"
        );
    }

    /// The pin that keeps "unmerged" off the search-backed argv: only the closed
    /// GraphQL read answers it.
    #[test]
    fn pr_list_route_answers_every_state() {
        for state in ["open", "closed", "merged"] {
            assert_eq!(pr_list_route(state).unwrap(), PrListRoute::Argv, "{state}");
        }
        assert_eq!(
            pr_list_route("unmerged").unwrap(),
            PrListRoute::ClosedGraphql
        );
        for state in ["all", "", "Unmerged", "is:closed"] {
            let err = pr_list_route(state).unwrap_err();
            assert!(
                matches!(err, AppError::InvalidArgument(ref m) if m == &format!("unknown PR state filter: {state}")),
                "{state}: {err}"
            );
        }
    }

    /// The `nodes{…}` selection of a closed-list query, braces balanced.
    fn closed_pr_node_selection(query: &str) -> &str {
        let start = query.find("nodes{").expect("nodes selection") + "nodes{".len();
        let mut depth = 1;
        for (i, c) in query[start..].char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &query[start..start + i];
                    }
                }
                _ => {}
            }
        }
        panic!("unbalanced nodes selection: {query}");
    }

    /// `PR_LIST_FIELDS` members missing from the node selection, matched as whole
    /// tokens so `states:[CLOSED]` outside it can't stand in for `state`.
    fn closed_pr_missing_fields(query: &str) -> Vec<&'static str> {
        let selection = closed_pr_node_selection(query);
        let words: Vec<&str> = selection
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|t| !t.is_empty())
            .collect();
        PR_LIST_FIELDS
            .split(',')
            .filter(|f| !words.contains(f))
            .collect()
    }

    #[test]
    fn closed_pr_list_query_selects_every_list_field() {
        let query = closed_pr_list_query(100);
        assert!(closed_pr_missing_fields(&query).is_empty(), "{query}");
        assert!(query.contains("states:[CLOSED]"), "{query}");
        assert!(
            query.contains("orderBy:{field:CREATED_AT, direction:DESC}"),
            "{query}"
        );
        assert!(query.contains("first:100, after:$after"), "{query}");
        assert!(
            query.starts_with("query($owner:String!, $name:String!, $after:String)"),
            "{query}"
        );
        assert!(
            query.contains("repository(owner:$owner, name:$name)"),
            "{query}"
        );
        // Mutation control: dropping `state` from the selection must be caught even
        // though `states:[CLOSED]` still sits in the query.
        let mutated = query.replacen(" isDraft state author", " isDraft author", 1);
        assert_ne!(mutated, query);
        assert_eq!(closed_pr_missing_fields(&mutated), ["state"]);
    }

    fn gql_pr_node(number: u64) -> serde_json::Value {
        serde_json::json!({
            "number": number,
            "url": format!("https://github.com/o/r/pull/{number}"),
            "title": format!("PR {number}"),
            "baseRefName": "main",
            "headRefName": format!("feat-{number}"),
            "isDraft": false,
            "state": "CLOSED",
            "author": {"login": "octo"},
            "labels": {"nodes": [{"name": "bug"}]},
            "createdAt": "2026-11-01T00:00:00Z",
            "isCrossRepository": false,
            "headRefOid": "a".repeat(40),
        })
    }

    fn gql_pr_page(
        numbers: impl IntoIterator<Item = u64>,
        has_next: bool,
        cursor: Option<&str>,
    ) -> String {
        serde_json::json!({"data": {"repository": {"pullRequests": {
            "pageInfo": {"hasNextPage": has_next, "endCursor": cursor},
            "nodes": numbers.into_iter().map(gql_pr_node).collect::<Vec<_>>(),
        }}}})
        .to_string()
    }

    #[test]
    fn parse_closed_pr_page_matches_the_argv_wire() {
        let node = serde_json::json!({
            "number": 7,
            "url": "https://github.com/o/r/pull/7",
            "title": "Seven",
            "baseRefName": "main",
            "headRefName": "feat",
            "isDraft": true,
            "state": "CLOSED",
            "author": {"login": "octo"},
            "labels": {"nodes": [{"name": "bug"}, null, {"name": "ui"}]},
            "createdAt": "2026-11-01T00:00:00Z",
            "isCrossRepository": true,
            "headRefOid": "b".repeat(40),
        });
        let mut ghost = node.clone();
        ghost["number"] = serde_json::json!(8);
        ghost["author"] = serde_json::Value::Null;
        ghost["labels"] = serde_json::Value::Null;
        // GraphQL spells a GitHub App's login bare; gh's JSON spells it `app/<login>`.
        let mut bot = node.clone();
        bot["number"] = serde_json::json!(9);
        bot["author"] = serde_json::json!({"login": "dependabot", "__typename": "Bot"});
        let body = serde_json::json!({"data": {"repository": {"pullRequests": {
            "pageInfo": {"hasNextPage": false, "endCursor": "c9"},
            "nodes": [node, null, ghost, bot],
        }}}})
        .to_string();
        let (prs, next) = parse_closed_pr_page(&body).unwrap();
        assert_eq!(next, None);
        assert_eq!(prs.iter().map(|p| p.number).collect::<Vec<_>>(), [7, 8, 9]);
        // The same rows as `gh pr list --json` would print them.
        let argv_rows: Vec<PrInfo> = serde_json::from_value(serde_json::json!([
            {
                "number": 7, "url": "https://github.com/o/r/pull/7", "title": "Seven",
                "baseRefName": "main", "headRefName": "feat", "isDraft": true,
                "state": "CLOSED", "author": {"login": "octo"},
                "labels": [{"name": "bug"}, {"name": "ui"}],
                "createdAt": "2026-11-01T00:00:00Z", "isCrossRepository": true,
                "headRefOid": "b".repeat(40),
            },
            {
                "number": 8, "url": "https://github.com/o/r/pull/7", "title": "Seven",
                "baseRefName": "main", "headRefName": "feat", "isDraft": true,
                "state": "CLOSED", "author": null, "labels": [],
                "createdAt": "2026-11-01T00:00:00Z", "isCrossRepository": true,
                "headRefOid": "b".repeat(40),
            },
            {
                "number": 9, "url": "https://github.com/o/r/pull/7", "title": "Seven",
                "baseRefName": "main", "headRefName": "feat", "isDraft": true,
                "state": "CLOSED", "author": {"login": "app/dependabot"},
                "labels": [{"name": "bug"}, {"name": "ui"}],
                "createdAt": "2026-11-01T00:00:00Z", "isCrossRepository": true,
                "headRefOid": "b".repeat(40),
            },
        ]))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&prs).unwrap(),
            serde_json::to_value(&argv_rows).unwrap()
        );
    }

    #[test]
    fn parse_closed_pr_page_reads_cursors_and_empty_connections() {
        let (prs, next) = parse_closed_pr_page(&gql_pr_page([1, 2], true, Some("c1"))).unwrap();
        assert_eq!(prs.len(), 2);
        assert_eq!(next.as_deref(), Some("c1"));
        let (prs, next) = parse_closed_pr_page(&gql_pr_page([], false, None)).unwrap();
        assert!(prs.is_empty());
        assert_eq!(next, None);
    }

    #[test]
    fn parse_closed_pr_page_rejects_unreadable_bodies() {
        let unreadable = |body: &str| {
            let Err(err) = parse_closed_pr_page(body) else {
                panic!("{body}: parsed");
            };
            assert!(
                matches!(err, AppError::Gh(ref m) if m.starts_with("Couldn't read pull requests from GitHub.\n")),
                "{body}: {err}"
            );
        };
        unreadable("not json");
        unreadable(
            r#"{"errors":[{"message":"Could not resolve to a Repository"}],"data":{"repository":null}}"#,
        );
        unreadable(r#"{"data":{"repository":{}}}"#);
        unreadable(r#"{"data":{"repository":{"pullRequests":{"nodes":[]}}}}"#);
        // A positional array would deserialize as a connection; only an object is one.
        let positional = r#"{"data":{"repository":{"pullRequests":[{"hasNextPage":false,"endCursor":null},[]]}}}"#;
        unreadable(positional);
        assert!(
            matches!(parse_closed_pr_page(positional), Err(AppError::Gh(ref m)) if m.contains("the closed PR list carried no pullRequests"))
        );
        // The `nodes` list itself is required; an explicit `[]` is an empty page.
        let page_info = r#""pageInfo":{"hasNextPage":false,"endCursor":null}"#;
        unreadable(&format!(
            r#"{{"data":{{"repository":{{"pullRequests":{{{page_info}}}}}}}}}"#
        ));
        unreadable(&format!(
            r#"{{"data":{{"repository":{{"pullRequests":{{{page_info},"nodes":null}}}}}}}}"#
        ));
        assert!(parse_closed_pr_page(&gql_pr_page([], false, None))
            .unwrap()
            .0
            .is_empty());
        unreadable(&gql_pr_page([1], true, None));
        unreadable(&gql_pr_page([1], true, Some("")));
        let mut node = gql_pr_node(1);
        node.as_object_mut().unwrap().remove("state");
        unreadable(
            &serde_json::json!({"data": {"repository": {"pullRequests": {
                "pageInfo": {"hasNextPage": false, "endCursor": null},
                "nodes": [node],
            }}}})
            .to_string(),
        );
    }

    /// Drives [`closed_pr_pages_with`] over canned pages, recording each `(first, after)`.
    async fn closed_pages(
        limit: Option<u32>,
        pages: Vec<crate::error::AppResult<String>>,
    ) -> (
        crate::error::AppResult<(Vec<PrInfo>, bool)>,
        Vec<(u32, Option<String>)>,
    ) {
        let pages = std::sync::Mutex::new(pages.into_iter());
        let calls = std::sync::Mutex::new(Vec::new());
        let result = closed_pr_pages_with(limit, |first, after| {
            calls.lock().unwrap().push((first, after));
            let page = pages
                .lock()
                .unwrap()
                .next()
                .expect("an unplanned page request");
            async move { page }
        })
        .await;
        (result, calls.into_inner().unwrap())
    }

    #[tokio::test]
    async fn closed_pr_pages_honour_the_limit() {
        let (prs, calls) = closed_pages(
            Some(130),
            vec![
                Ok(gql_pr_page(1..=100, true, Some("c1"))),
                Ok(gql_pr_page(101..=130, true, Some("c2"))),
            ],
        )
        .await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 130);
        assert!(!capped);
        assert_eq!(calls, [(100, None), (30, Some("c1".to_string()))]);

        let (prs, calls) = closed_pages(
            Some(250),
            vec![
                Ok(gql_pr_page(1..=100, true, Some("c1"))),
                Ok(gql_pr_page(101..=200, true, Some("c2"))),
                Ok(gql_pr_page(201..=250, true, Some("c3"))),
            ],
        )
        .await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(
            prs.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=250).collect::<Vec<_>>()
        );
        assert!(!capped);
        assert_eq!(
            calls.iter().map(|c| c.0).collect::<Vec<_>>(),
            [100, 100, 50]
        );

        let (prs, calls) =
            closed_pages(None, vec![Ok(gql_pr_page(1..=30, true, Some("c1")))]).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 30);
        assert!(!capped);
        assert_eq!(calls, [(30, None)]);

        let (prs, calls) =
            closed_pages(Some(0), vec![Ok(gql_pr_page(1..=5, true, Some("c1")))]).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 1);
        assert!(!capped);
        assert_eq!(calls, [(1, None)]);

        // A page answering more rows than asked is cut back to the limit.
        let (prs, _) = closed_pages(Some(3), vec![Ok(gql_pr_page(1..=5, false, None))]).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 3);
        assert!(!capped);
    }

    #[tokio::test]
    async fn closed_pr_pages_stop_at_the_last_page_and_the_page_cap() {
        let (prs, calls) =
            closed_pages(Some(200), vec![Ok(gql_pr_page(1..=40, false, None))]).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 40);
        assert!(!capped);
        assert_eq!(calls.len(), 1);

        // Pages that come back short keep the walk going only up to ten requests, and a
        // walk the cap stopped with a cursor pending says so.
        let short_pages = |last_next: bool| -> Vec<crate::error::AppResult<String>> {
            (0..10)
                .map(|i| {
                    let cursor = format!("c{i}");
                    let next = i < 9 || last_next;
                    Ok(gql_pr_page(
                        [i * 2 + 1, i * 2 + 2],
                        next,
                        next.then_some(cursor.as_str()),
                    ))
                })
                .collect()
        };
        let (prs, calls) = closed_pages(Some(1000), short_pages(true)).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 20);
        assert!(capped);
        assert_eq!(calls.len(), 10);

        // The tenth page ends the list: complete, not capped.
        let (prs, calls) = closed_pages(Some(1000), short_pages(false)).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 20);
        assert!(!capped);
        assert_eq!(calls.len(), 10);

        // The limit fills exactly on the tenth page with a cursor pending: not capped.
        let (prs, calls) = closed_pages(Some(20), short_pages(true)).await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(prs.len(), 20);
        assert!(!capped);
        assert_eq!(calls.len(), 10);
    }

    /// The Closed route's first return after its read hands that read's flag on.
    fn closed_route_reports_capped(scan: &Scan) -> Result<(), String> {
        let reads = scan.calls("gh_closed_pr_list");
        let bind = reads.first().and_then(|c| {
            c.stmt().filter(|s| {
                s.kind() == Kind::Local
                    && s.text().starts_with(&tokens("let (mut prs, capped) ="))
                    && c.path() == "gh_closed_pr_list"
                    && s.expr().is_some_and(|e| e.at().start == c.at().start)
            })
        });
        let bind = bind.ok_or("the Closed read is not bound to `(mut prs, capped)`")?;
        // Counted from the bind's start, so a return inside the read's own arguments is first.
        // A first return read by token shape panics on its `expr()` read (none today), failing
        // closed.
        let returns = scan
            .nodes()
            .kind(Kind::Return)
            .filter(|r| r.at().start > bind.at().start);
        // The handoff is a whole `;` statement of the bind's own block, so no branch holds it.
        let first = returns.first();
        let handoff = first.and_then(|r| r.stmt()).is_some_and(|st| {
            st.kind() == Kind::Stmt
                && st.has_semi()
                && st.parent() == bind.parent()
                && st.expr() == first
        });
        if !handoff {
            return Err(
                "the first return after the read is not a `;` statement of the read's block".into(),
            );
        }
        let first = first.and_then(|r| r.expr());
        if !first.is_some_and(|v| v.is("Ok((prs, capped))")) {
            return Err("the first return after the read does not hand `capped` on".into());
        }
        Ok(())
    }

    /// No seam reaches `gh_pr_list_page` without spawning gh, so its Closed route is
    /// pinned by shape.
    #[test]
    fn gh_pr_list_page_reports_the_closed_list_cap() {
        let name = "gh_pr_list_page";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let holds = |text: &str| closed_route_reports_capped(&Scan::body(name, text));
        assert_eq!(holds(&body), Ok(()), "{name}");
        let two_returns = body.replacen(
            "return Ok((prs, capped));",
            "if prs.is_empty() { return Ok((prs, capped)) } return Ok((prs, false));",
            1,
        );
        assert_ne!(two_returns, body);
        let nested = body.replacen(
            "return Ok((prs, capped));",
            "if prs.is_empty() { return Ok((prs, capped)); } return Ok((prs, false));",
            1,
        );
        let unsemi = body.replacen("return Ok((prs, capped));", "return Ok((prs, capped))", 1);
        for (what, mutant) in [
            ("a capped return inside an if", &two_returns),
            ("a capped `return ..;` inside an if", &nested),
            ("a return without its `;`", &unsemi),
        ] {
            assert_ne!(*mutant, body, "{name}: {what}");
            let why = holds(mutant).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "the first return after the read is not a `;` statement of the read's block",
                "{name}: {what}: {why}"
            );
        }
        for (what, from, to) in [
            (
                "qualified",
                "= gh_closed_pr_list(",
                "= alternate::gh_closed_pr_list(",
            ),
            (
                "annotated",
                "let (mut prs, capped) =",
                "let (mut prs, capped): _ =",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{name}: {what}");
            let why = holds(&mutant).expect_err(&format!("{name}: a {what} bind must flip"));
            assert_eq!(
                why, "the Closed read is not bound to `(mut prs, capped)`",
                "{name}: {what}: {why}"
            );
        }
        let bind = "let (mut prs, capped) = gh_closed_pr_list(";
        for (what, mutant, clause) in [
            (
                "dropped",
                body.replacen("return Ok((prs, capped));", "return Ok((prs, false));", 1),
                "the first return after the read does not hand `capped` on",
            ),
            (
                "unbound",
                body.replacen("let (mut prs, capped) =", "let (mut prs, _) =", 1),
                "the Closed read is not bound to `(mut prs, capped)`",
            ),
            (
                "wrapped",
                body.replacen(bind, "let (mut prs, capped) = x + gh_closed_pr_list(", 1),
                "the Closed read is not bound to `(mut prs, capped)`",
            ),
            (
                "an early return in the read's argument",
                body.replacen(
                    "&slug, limit).await?;",
                    "&slug, { if limit == Some(0) { return Ok((Vec::new(), false)); } limit }).await?;",
                    1,
                ),
                "the first return after the read is not a `;` statement of the read's block",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = holds(&mutant).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    #[tokio::test]
    async fn closed_pr_pages_fail_whole_on_a_repeated_cursor() {
        let (prs, calls) = closed_pages(
            Some(200),
            vec![
                Ok(gql_pr_page(1..=2, true, Some("c1"))),
                Ok(gql_pr_page(3..=4, true, Some("c1"))),
            ],
        )
        .await;
        assert_eq!(calls.len(), 2);
        assert!(
            matches!(prs, Err(AppError::Gh(ref m)) if m == "Couldn't read pull requests from GitHub.\nthe closed PR list repeated a page cursor"),
            "{:?}",
            prs.err().map(|e| e.to_string())
        );
    }

    #[tokio::test]
    async fn closed_pr_pages_fail_whole() {
        let limited = "GraphQL: API rate limit exceeded for user ID 1.";
        let (prs, calls) = closed_pages(
            Some(200),
            vec![
                Ok(gql_pr_page(1..=100, true, Some("c1"))),
                Err(AppError::Gh(limited.into())),
            ],
        )
        .await;
        assert_eq!(calls.len(), 2);
        assert!(
            matches!(prs, Err(AppError::Gh(ref m)) if m == limited),
            "a failed run keeps the runner's error: {:?}",
            prs.err().map(|e| e.to_string())
        );

        let (prs, calls) =
            closed_pages(Some(200), vec![Ok(gql_pr_page(1..=100, true, None))]).await;
        assert_eq!(calls.len(), 1);
        assert!(
            matches!(prs, Err(AppError::Gh(ref m)) if m.starts_with("Couldn't read pull requests from GitHub.\n")),
            "{:?}",
            prs.err().map(|e| e.to_string())
        );
    }

    /// A row that shifts onto the next page keeps its first sighting, and the limit
    /// is still filled from the pages after it.
    #[tokio::test]
    async fn closed_pr_pages_skip_a_repeated_number_and_read_on() {
        let (prs, calls) = closed_pages(
            Some(150),
            vec![
                Ok(gql_pr_page(1..=100, true, Some("c1"))),
                Ok(gql_pr_page(96..=145, true, Some("c2"))),
                Ok(gql_pr_page(146..=150, true, Some("c3"))),
            ],
        )
        .await;
        let (prs, capped) = prs.unwrap();
        assert_eq!(
            prs.iter().map(|p| p.number).collect::<Vec<_>>(),
            (1..=150).collect::<Vec<_>>()
        );
        assert!(!capped);
        assert_eq!(
            calls,
            [
                (100, None),
                (50, Some("c1".to_string())),
                (5, Some("c2".to_string())),
            ]
        );
    }

    /// A limit above 1000 reads as 1000: a page answering more rows than that is cut
    /// back to it.
    #[tokio::test]
    async fn closed_pr_pages_clamp_the_limit_to_1000() {
        for limit in [1001, 5000, u32::MAX] {
            let (prs, calls) =
                closed_pages(Some(limit), vec![Ok(gql_pr_page(1..=1001, false, None))]).await;
            let (prs, capped) = prs.unwrap();
            assert_eq!(prs.len(), 1000, "{limit}");
            assert!(!capped, "{limit}");
            assert_eq!(calls, [(100, None)], "{limit}");
        }
    }

    #[test]
    fn closed_pr_page_args_send_the_cursor_raw_and_only_after_page_one() {
        let query = format!("query={}", closed_pr_list_query(100));
        let args = closed_pr_page_args("o", "r", 100, None);
        assert_eq!(
            args,
            [
                "api",
                "graphql",
                "-f",
                query.as_str(),
                "-f",
                "owner=o",
                "-f",
                "name=r"
            ]
        );
        // Owner and name ride raw `-f` variables, so no argv element holds a quote.
        assert!(!args.iter().any(|a| a.contains('"')), "{args:?}");
        assert!(!args.iter().any(|a| a == "-F"), "{args:?}");
        let query = format!("query={}", closed_pr_list_query(30));
        assert_eq!(
            closed_pr_page_args("o", "r", 30, Some("@c1")),
            [
                "api",
                "graphql",
                "-f",
                query.as_str(),
                "-f",
                "owner=o",
                "-f",
                "name=r",
                "-f",
                "after=@c1"
            ]
        );
    }

    /// The PR edit PATCH body carries `base` only when retargeting: the no-base form
    /// must stay the title/body-only request. Every value is a JSON string, and a long
    /// text with quotes, backslashes and line breaks round-trips whole.
    #[test]
    fn pr_edit_payload_carries_base_only_when_given() {
        let parse = |text: String| serde_json::from_str::<serde_json::Value>(&text).unwrap();
        let plain = parse(pr_edit_payload("T", "B", None));
        assert_eq!(plain, serde_json::json!({ "title": "T", "body": "B" }));

        let retarget = parse(pr_edit_payload("T", "B", Some("main")));
        assert_eq!(
            retarget,
            serde_json::json!({ "title": "T", "body": "B", "base": "main" })
        );
        let members = retarget.as_object().unwrap();
        assert!(members.values().all(serde_json::Value::is_string));

        let line = "say \"hi\" \\\" %PATH% & ^ | \u{1F600}\r\n";
        let body = line.repeat(200_000 / line.chars().count() + 1);
        assert!(body.chars().count() >= 200_000);
        let long = parse(pr_edit_payload("T", &body, None));
        assert_eq!(long["body"].as_str(), Some(body.as_str()));
    }

    /// A failed `gh api` write reads BOTH streams (the stacked-base reason is in the
    /// response body); a successful one returns stdout.
    #[test]
    fn a_gh_api_write_result_reads_both_streams_on_failure() {
        let out = |code: i32, stdout: &str, stderr: &str| crate::github::runner::GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        };
        let ok = gh_api_write_result(out(0, r#"{"number":7}"#, "")).unwrap();
        assert_eq!(ok, r#"{"number":7}"#);

        let stderr = "gh: Validation Failed (HTTP 422)\n";
        let stdout = r#"{"message":"Validation Failed","errors":[{"message":"Cannot change the base branch because the pull request is part of a stack.","resource":"PullRequest","field":"base","code":"invalid"}]}"#;
        let Err(AppError::Gh(message)) = gh_api_write_result(out(1, stdout, stderr)) else {
            panic!("expected AppError::Gh");
        };
        assert_eq!(message, gh_api_error_message(stderr, stdout, 1));
        assert!(message.contains("part of a stack"), "{message}");
    }

    /// The REST PR edit sends its text in the JSON body, and its write keeps the
    /// both-streams error reading.
    #[test]
    fn the_rest_pr_edit_sends_its_text_as_a_json_body() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        let no_argv_text = |text: &str| -> Result<(), String> {
            let scan = Scan::body("gh_pr_edit", text);
            let lits = scan.lits();
            let found = lits
                .iter()
                .any(|l| l.value().is_some_and(|v| v == "-f" || v.contains("body=")));
            if found {
                return Err("no `-f` or `body=` literal".into());
            }
            Ok(())
        };
        let edit = wiring_body(source, "gh_pr_edit");
        assert_eq!(no_argv_text(&edit), Ok(()), "gh_pr_edit");
        let restored = edit.replacen("let payload", "let f = [\"-f\"]; let payload", 1);
        assert_ne!(restored, edit);
        assert_eq!(
            no_argv_text(&restored),
            Err("no `-f` or `body=` literal".into()),
            "gh_pr_edit: the control must flip"
        );

        let name = "run_gh_api_write_json";
        let both_streams = |text: &str| -> Result<(), String> {
            let scan = Scan::body(name, text);
            if scan.calls("run_gh_api_json").is_empty() {
                return Err("no run_gh_api_json call".into());
            }
            if scan.calls("gh_api_write_result").is_empty() {
                return Err("no gh_api_write_result call".into());
            }
            if !scan.reach("gh_output_ok").is_empty() {
                return Err("a gh_output_ok call".into());
            }
            Ok(())
        };
        let write = wiring_body(source, name);
        assert_eq!(both_streams(&write), Ok(()), "{name}");
        for (what, mutant, clause) in [
            (
                "stderr only",
                write.replacen("gh_api_write_result(out)", "gh_output_ok(out)", 1),
                "no gh_api_write_result call",
            ),
            (
                "another runner",
                write.replacen("run_gh_api_json(", "run_gh_api_other(", 1),
                "no run_gh_api_json call",
            ),
            (
                "an exit-only read beside",
                format!("{write};\n    x.gh_output_ok(out)"),
                "a gh_output_ok call",
            ),
        ] {
            assert_ne!(mutant, write, "{name}: {what}");
            assert_eq!(
                both_streams(&mutant),
                Err(clause.into()),
                "{name}: {what} must flip"
            );
        }
    }

    /// The three GraphQL edits send `{"query": DOC, "variables": {"id", "body"}}` on
    /// stdin, text byte-for-byte.
    #[test]
    fn id_body_input_carries_the_text_as_a_variable() {
        let text = hostile_text();
        for doc in [
            super::EDIT_COMMENT_MUTATION,
            super::EDIT_REVIEW_COMMENT_MUTATION,
            super::REPLY_THREAD_MUTATION,
        ] {
            assert!(doc.starts_with("mutation("), "{doc}");
            let sent: serde_json::Value =
                serde_json::from_str(&super::id_body_input(doc, "C_1", &text)).unwrap();
            assert_eq!(
                sent,
                serde_json::json!({"query": doc, "variables": {"id": "C_1", "body": text}})
            );
        }
    }

    /// Each GraphQL edit sends its own mutation document, and each document names
    /// the mutation its edit means.
    #[test]
    fn each_graphql_edit_sends_its_own_mutation() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        let source = source.split("\nmod tests {").next().unwrap();
        let docs = [
            "EDIT_COMMENT_MUTATION",
            "EDIT_REVIEW_COMMENT_MUTATION",
            "REPLY_THREAD_MUTATION",
        ];
        let sends_only = |name: &str, body: &str, own: &str| -> Result<(), String> {
            let scan = Scan::body(name, body);
            let sends = scan.calls("id_body_input");
            let sends_own = sends
                .iter()
                .any(|c| c.args().len() > 1 && c.arg(0).is_some_and(|a| a.is(own)));
            if !sends_own {
                return Err(format!("no `id_body_input({own}, ..)`"));
            }
            let reached = scan.reach("id_body_input");
            let others = docs
                .iter()
                .filter(|d| **d != own)
                .any(|d| reached.iter().any(|c| c.arg(0).is_some_and(|a| a.is(d))));
            if others {
                return Err("another edit's document".into());
            }
            Ok(())
        };
        let rows = [
            ("edit_comment", "EDIT_COMMENT_MUTATION"),
            ("edit_review_comment", "EDIT_REVIEW_COMMENT_MUTATION"),
            ("gh_pr_reply_review_thread", "REPLY_THREAD_MUTATION"),
        ];
        for (name, own) in rows {
            let body = wiring_body(source, name);
            assert_eq!(sends_only(name, &body, own), Ok(()), "{name}");
        }
        let body = wiring_body(source, "edit_comment");
        let swapped = body.replacen("EDIT_COMMENT_MUTATION", "EDIT_REVIEW_COMMENT_MUTATION", 1);
        assert_ne!(swapped, body, "edit_comment");
        let why = sends_only("edit_comment", &swapped, "EDIT_COMMENT_MUTATION")
            .expect_err("edit_comment: a swapped constant must flip");
        assert_eq!(
            why, "no `id_body_input(EDIT_COMMENT_MUTATION, ..)`",
            "edit_comment: {why}"
        );
        // Another edit's document anywhere flips alone, a one-argument method form included.
        for other in [
            "id_body_input(EDIT_REVIEW_COMMENT_MUTATION, id, body)",
            "x.id_body_input(REPLY_THREAD_MUTATION)",
        ] {
            let mutant = format!("{body};\n    {other}");
            assert_ne!(mutant, body, "edit_comment: {other}");
            let why = sends_only("edit_comment", &mutant, "EDIT_COMMENT_MUTATION")
                .expect_err(&format!("edit_comment: {other} must flip"));
            assert_eq!(
                why, "another edit's document",
                "edit_comment: {other}: {why}"
            );
        }
        assert!(super::EDIT_COMMENT_MUTATION.contains("{updateIssueComment("));
        assert!(super::EDIT_REVIEW_COMMENT_MUTATION.contains("{updatePullRequestReviewComment("));
        assert!(super::REPLY_THREAD_MUTATION.contains("{addPullRequestReviewThreadReply("));
    }

    /// Every GitHub GraphQL text write in this file sends one JSON body on stdin (no
    /// `-f` field, no argv spawn) and maps its timeout to the hedge exactly once.
    #[test]
    fn every_github_graphql_text_write_sends_one_json_body() {
        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        let source = source.split("\nmod tests {").next().unwrap();
        fn sends_json(scan: &Scan) -> Result<(), String> {
            // Exactly one run of any spelling ending in `run_gh_input`, and that one the
            // GraphQL stdin call.
            let inputs = scan.reach("run_gh_input");
            if inputs.len() != 1 {
                return Err(format!("{} run_gh_input calls, want 1", inputs.len()));
            }
            let run = inputs.expect_one();
            if run.kind() != Kind::Call || run.path() != "run_gh_input" {
                return Err("the run is not a `run_gh_input(..)` call".into());
            }
            if !run.arg(1).is_some_and(|a| a.is("&GRAPHQL_INPUT_ARGS")) {
                return Err("no `run_gh_input(_, &GRAPHQL_INPUT_ARGS, ..)`".into());
            }
            let lits = scan.lits();
            if lits
                .iter()
                .any(|l| l.value().is_some_and(|v| v == "-f" || v.contains("body=")))
            {
                return Err("a `-f` or `body=` literal".into());
            }
            if !scan.reach("run_gh").is_empty() {
                return Err("a run_gh call".into());
            }
            let maps = scan.reach("timed_out_write").len();
            if maps != 1 {
                return Err(format!("{maps} timed_out_write calls, want 1"));
            }
            Ok(())
        }
        for name in [
            "edit_comment",
            "edit_review_comment",
            "gh_pr_reply_review_thread",
        ] {
            let body = wiring_body(source, name);
            assert_eq!(sends_json(&Scan::body(name, &body)), Ok(()), "{name}");
            let argv = format!(
                "{body};\n    run_gh(Some(repo_path), &[\"-f\", &format!(\"body={{body}}\")], t)"
            );
            let retry = format!("{body};\n    retry_run_gh(x)");
            // The constant moved off the call, still named elsewhere in the body.
            let off_call = format!(
                "{};\n    let _ = &GRAPHQL_INPUT_ARGS;",
                body.replacen("&GRAPHQL_INPUT_ARGS,", "&other,", 1)
            );
            let second = format!(
                "{body};\n    run_gh_input(Some(&repo_path), &GRAPHQL_INPUT_ARGS, &x, \
                 GH_NETWORK_TIMEOUT).await?"
            );
            // Another function's run in the one run's place, spliced at its call span.
            let run_at = Scan::body(name, &body)
                .reach("run_gh_input")
                .expect_one()
                .at();
            let renamed = |lead: &str| spliced(&body, run_at.start..run_at.start, lead);
            for (what, mutant, clause) in [
                (
                    "a longer-named run",
                    renamed("x"),
                    "the run is not a `run_gh_input(..)` call",
                ),
                (
                    "a method-form run",
                    renamed("x."),
                    "the run is not a `run_gh_input(..)` call",
                ),
                (
                    "a second unmapped run",
                    second,
                    "2 run_gh_input calls, want 1",
                ),
                ("an argv field", argv, "a `-f` or `body=` literal"),
                ("a prefixed run_gh", retry, "a run_gh call"),
                (
                    "a second map",
                    format!("{body};\n    timed_out_write(x)"),
                    "2 timed_out_write calls, want 1",
                ),
                (
                    "the argv off the call",
                    off_call,
                    "no `run_gh_input(_, &GRAPHQL_INPUT_ARGS, ..)`",
                ),
            ] {
                assert_ne!(mutant, body, "{name}: {what}");
                let why = sends_json(&Scan::body(name, &mutant))
                    .expect_err(&format!("{name}: {what} must flip"));
                assert_eq!(why, clause, "{name}: {what}: {why}");
            }
        }
    }

    /// The porcelain text flag and the stdin text are decided in one place.
    #[test]
    fn text_flag_argv_adds_the_file_flag_only_with_text() {
        let args = ["pr", "review", "7", "--comment", "--repo", "o/r"];
        let text = hostile_text();
        let argv = super::text_flag_argv(&args, "--body-file", &text);
        assert_eq!(argv[..args.len()], args);
        assert_eq!(argv[args.len()..], ["--body-file", "-"]);
        assert_eq!(argv.iter().filter(|a| **a == "--body-file").count(), 1);
        assert!(argv.iter().all(|a| !a.contains("dash")), "{argv:?}");
        assert_eq!(super::text_flag_argv(&args, "--body-file", ""), args);

        use crate::github::repo_meta::tests::wiring_body;
        let source = include_str!("pr.rs");
        let source = source.split("\nmod tests {").next().unwrap();
        // Empty text runs the plain call; any other text takes the flag and stdin.
        fn one_choke_point(scan: &Scan) -> Result<(), String> {
            let guard = "if text.is_empty() { return run_gh(Some(repo_path), args, \
                         GH_NETWORK_TIMEOUT).await; }";
            let stdin = "run_gh_input(Some(repo_path), &argv, text, GH_NETWORK_TIMEOUT).await";
            let stmts = scan.stmts();
            let s1 = stmts.iter().find(|s| {
                s.expr()
                    .is_some_and(|e| e.kind() == Kind::If && e.is(guard))
            });
            let s1 = s1.ok_or("no body statement `if text.is_empty() { return run_gh(..) }`")?;
            // The whole Local, so an annotated or let-else binding is not it.
            let s2 = s1.next().filter(|s| {
                s.kind() == Kind::Local && s.is("let argv = text_flag_argv(args, flag, text);")
            });
            let s2 = s2.ok_or("the guard is not followed by `let argv = text_flag_argv(..);`")?;
            let tail = s2.next().filter(|s| !s.has_semi());
            if !tail.is_some_and(|s| s.expr().is_some_and(|e| e.is(stdin))) {
                return Err("the argv is not followed by the tail `run_gh_input(..).await`".into());
            }
            Ok(())
        }
        let name = "run_gh_text_write";
        let helper = wiring_body(source, name);
        assert_eq!(
            one_choke_point(&Scan::body(name, &helper)),
            Ok(()),
            "{name}"
        );
        let no_guard = "no body statement `if text.is_empty() { return run_gh(..) }`";
        let no_argv = "the guard is not followed by `let argv = text_flag_argv(..);`";
        for (what, mutant, clause) in [
            (
                "a flagless stdin arm",
                helper.replacen("text_flag_argv(args, flag, text)", "args.to_vec()", 1),
                no_argv,
            ),
            (
                "an inverted guard",
                helper.replacen("if text.is_empty()", "if !text.is_empty()", 1),
                no_guard,
            ),
            (
                "a statement between the guard and the argv",
                helper.replacen(
                    "    let argv = text_flag_argv(",
                    "    let pause = ();\n    let argv = text_flag_argv(",
                    1,
                ),
                no_argv,
            ),
            (
                "an annotated argv",
                helper.replacen(
                    "let argv = text_flag_argv(",
                    "let argv: Vec<&str> = text_flag_argv(",
                    1,
                ),
                no_argv,
            ),
            (
                "a let-else argv",
                helper.replacen(
                    "text_flag_argv(args, flag, text);",
                    "text_flag_argv(args, flag, text) else { unreachable!() };",
                    1,
                ),
                no_argv,
            ),
            (
                "a stdin run that is no tail",
                format!("{helper};\n    todo!()"),
                "the argv is not followed by the tail `run_gh_input(..).await`",
            ),
            (
                "the three statements in an inner block",
                format!(
                    "{}\n    }}",
                    helper.replacen(
                        "    if text.is_empty() {",
                        "    {\n    if text.is_empty() {",
                        1
                    )
                ),
                no_guard,
            ),
        ] {
            assert_ne!(mutant, helper, "{name}: {what}");
            let why = one_choke_point(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }

        fn on_stdin(scan: &Scan) -> Result<(), String> {
            let writes = scan.calls("run_gh_text_write");
            let Some(write) = writes.first().filter(|_| writes.len() == 1) else {
                return Err(format!("{} run_gh_text_write calls, want 1", writes.len()));
            };
            let piped = write.args().len() == 4
                && write.arg(2).and_then(|a| a.value()) == Some("--body-file")
                && write.arg(3).is_some_and(|a| a.is("body.trim()"));
            if !piped {
                return Err("the write does not end with `\"--body-file\", body.trim()`".into());
            }
            if scan.lits().iter().any(|l| l.value() == Some("--body")) {
                return Err("a \"--body\" literal".into());
            }
            if !scan.reach("run_gh").is_empty() {
                return Err("a run_gh call".into());
            }
            let maps = scan.reach("timed_out_write").len();
            if maps != 1 {
                return Err(format!("{maps} timed_out_write calls, want 1"));
            }
            Ok(())
        }
        let name = "gh_pr_review";
        let review = wiring_body(source, name);
        assert_eq!(on_stdin(&Scan::body(name, &review)), Ok(()), "{name}");
        let argv = format!(
            "{review};\n    args.push(\"--body\");\n    run_gh(Some(&repo_path), &args, t)"
        );
        let second = format!(
            "{review};\n    run_gh_text_write(&repo_path, &args, \"--body-file\", body.trim())"
        );
        for (what, mutant, clause) in [
            ("an argv body", argv, "a \"--body\" literal"),
            (
                "an untrimmed body",
                review.replacen("body.trim()", "body", 1),
                "the write does not end with `\"--body-file\", body.trim()`",
            ),
            (
                "a fifth argument",
                review.replacen("body.trim()", "body.trim(), extra", 1),
                "the write does not end with `\"--body-file\", body.trim()`",
            ),
            (
                "a second write",
                second,
                "2 run_gh_text_write calls, want 1",
            ),
            (
                "a method-form run_gh",
                format!("{review};\n    x.run_gh(y)"),
                "a run_gh call",
            ),
            (
                "a second map",
                format!("{review};\n    timed_out_write(x)"),
                "2 timed_out_write calls, want 1",
            ),
        ] {
            assert_ne!(mutant, review, "{name}: {what}");
            let why = on_stdin(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    /// gh puts only the top-level message on stderr and the REASON in the body's
    /// `errors[]`, so the edit arm must read both — the stacked-base rejection is
    /// unactionable otherwise.
    #[test]
    fn gh_api_error_message_recovers_the_body_detail() {
        // The probed stacked-base 422. (Line breaks sit BETWEEN tokens — one inside a
        // string value would make the fixture invalid JSON and silently test the
        // fallback arm instead.)
        let stacked = gh_api_error_message(
            "gh: Validation Failed (HTTP 422)\n",
            r#"{"message":"Validation Failed","errors":[{
                "message":"Cannot change the base branch because the pull request is part of a stack.",
                "resource":"PullRequest","field":"base","code":"invalid"}]}"#,
            1,
        );
        assert_eq!(
            stacked,
            "gh: Validation Failed (HTTP 422) — Cannot change the base branch because the pull \
             request is part of a stack."
        );

        // A top-level-message-only body adds nothing — no `errors[]`, no duplication.
        let plain = gh_api_error_message(
            "gh: Not Found (HTTP 404)",
            r#"{"message":"Not Found","documentation_url":"https://docs.github.com/…"}"#,
            1,
        );
        assert_eq!(plain, "gh: Not Found (HTTP 404)");

        // A detail gh already echoed on stderr is not appended twice.
        let echoed = gh_api_error_message(
            "gh: Validation Failed (HTTP 422) — Base branch was invalid",
            r#"{"errors":[{"message":"Base branch was invalid"}]}"#,
            1,
        );
        assert_eq!(
            echoed,
            "gh: Validation Failed (HTTP 422) — Base branch was invalid"
        );

        // Unparseable stdout degrades to today's stderr-only message.
        assert_eq!(
            gh_api_error_message("gh: Server Error (HTTP 500)", "<html>nope</html>", 1),
            "gh: Server Error (HTTP 500)"
        );

        // Empty stderr falls back the way `run_gh` does, and still gains the detail.
        let codeonly = gh_api_error_message("  \n", r#"{"errors":[{"message":"Nope."}]}"#, 22);
        assert_eq!(codeonly, "gh exited with code 22 — Nope.");

        // Two details each get their own separator.
        let multi = gh_api_error_message(
            "gh: Validation Failed (HTTP 422)",
            r#"{"errors":[{"message":"First."},{"message":"Second."}]}"#,
            1,
        );
        assert_eq!(multi, "gh: Validation Failed (HTTP 422) — First. — Second.");
    }

    /// The list join's tri-state. A FAILED probe must mark every row unknown: an
    /// absent badge would otherwise read as a firm "not stacked" and let a caller
    /// stack rows that already are.
    #[tokio::test]
    async fn stack_join_marks_every_row_unknown_only_when_the_probe_failed() {
        fn rows() -> Vec<PrInfo> {
            vec![pr_row(21), pr_row(23)]
        }

        // Probe failed: all rows unknown, none decorated.
        let mut failed = rows();
        apply_stack_join(&mut failed, None);
        assert!(failed.iter().all(|p| p.stack_unknown));
        assert!(failed.iter().all(|p| p.stack.is_none()));

        // Answered but empty (no stacks in the repo): nothing unknown.
        let empty = std::collections::HashMap::new();
        let mut none_stacked = rows();
        apply_stack_join(&mut none_stacked, Some(&empty));
        assert!(none_stacked.iter().all(|p| !p.stack_unknown));
        assert!(none_stacked.iter().all(|p| p.stack.is_none()));

        // Answered with a partial map: only the member is decorated, still no unknowns.
        let mut map = std::collections::HashMap::new();
        map.insert(
            21,
            PrStackInfo {
                id: "22".to_string(),
                position: 1,
                size: 2,
            },
        );
        let mut joined = rows();
        apply_stack_join(&mut joined, Some(&map));
        assert_eq!(joined[0].stack.as_ref().unwrap().id, "22");
        assert!(joined[1].stack.is_none());
        assert!(joined.iter().all(|p| !p.stack_unknown));

        let memo = super::StackMemo::default();
        let epoch = std::sync::atomic::AtomicU64::new(7);
        let key = super::stack_memo_key("repo", "owner/repo");
        super::stack_memberships_with(&memo, key.clone(), &epoch, super::STACK_MEMO_TTL, async {
            Some(stack_fixture())
        })
        .await
        .unwrap();
        let failed_refresh =
            super::stack_memberships_with(&memo, key, &epoch, std::time::Duration::ZERO, async {
                None
            })
            .await;
        let mut expired = rows();
        apply_stack_join(&mut expired, failed_refresh.as_ref());
        assert!(
            expired.iter().all(|pr| pr.stack_unknown),
            "an expired entry followed by failure stays unknown"
        );
    }

    /// The detail probe's hop-2 tri-state. A FAILED member fetch must flag the
    /// list unknown: an empty list beside a known membership otherwise reads as a
    /// one-PR stack, hiding that the lookup failed.
    #[tokio::test]
    async fn stack_probe_marks_members_unknown_only_when_the_member_fetch_failed() {
        use crate::github::runner::GhOutput;
        let info = || PrStackInfo {
            id: "22".to_string(),
            position: 1,
            size: 2,
        };
        let output = |code: i32, body: &str| GhOutput {
            stdout: body.as_bytes().to_vec(),
            stderr: String::new(),
            code,
        };

        // (a) The member fetch timed out.
        let elapsed = tokio::time::timeout(
            std::time::Duration::ZERO,
            std::future::pending::<Option<Vec<PrStackMember>>>(),
        )
        .await;
        let timed_out = PrStackProbe::stacked(info(), elapsed);
        assert!(timed_out.members_unknown);
        assert!(!timed_out.unknown);
        assert!(timed_out.members.is_empty());
        assert_eq!(timed_out.stack.as_ref().map(|s| s.size), Some(2));

        // (b) Non-zero exit, (c) an unparseable body, and a parseable body with no
        // usable member (the stack hop 1 placed this PR in can't be empty):
        // membership stays known, only the member list is unknown.
        for out in [
            output(1, r#"{"pull_requests":[]}"#),
            output(0, "not json"),
            output(0, "{}"),
            output(0, r#"{"pull_requests":[]}"#),
            output(0, r#"{"pull_requests":[{"title":"no number"}]}"#),
        ] {
            let probe = PrStackProbe::stacked(info(), Ok(stack_members_from_output(&out)));
            assert!(probe.members_unknown);
            assert!(!probe.unknown);
            assert!(probe.stack.is_some());
        }

        // (d) A genuine one-member answer is KNOWN, however short.
        let one = output(
            0,
            r#"{"number":22,"open":true,"pull_requests":[
                {"number":21,"title":"only","state":"OPEN","head":{"ref":"a"},"base":{"ref":"main"}}
            ]}"#,
        );
        let probe = PrStackProbe::stacked(info(), Ok(stack_members_from_output(&one)));
        assert!(!probe.members_unknown);
        assert_eq!(probe.members.len(), 1);

        // (e) Whole-probe failure is `unknown`, never `members_unknown`; unstacked
        // is neither.
        let failed = PrStackProbe::unknown();
        assert!(failed.unknown && !failed.members_unknown);
        let unstacked = PrStackProbe::unstacked();
        assert!(!unstacked.unknown && !unstacked.members_unknown);
    }

    /// `stackUnknown` rides the wire as a camelCase bool the frontend can read, and
    /// its serde default keeps every non-GitHub payload deserializing.
    #[test]
    fn pr_info_pins_stack_unknown_on_the_wire() {
        let mut row = pr_row(21);
        row.stack_unknown = true;
        let v = serde_json::to_value(&row).unwrap();
        assert_eq!(v["stackUnknown"], true);

        // A payload without the field (every pre-stack producer) reads as "answered".
        let parsed: PrInfo = serde_json::from_str(
            r#"{"number":21,"url":"","title":"t","baseRefName":"main","headRefName":"f",
                "isDraft":false,"state":"OPEN"}"#,
        )
        .unwrap();
        assert!(!parsed.stack_unknown);
    }

    /// `cross_repository` reads gh's `isCrossRepository` but ships to the frontend as
    /// `crossRepository` — the two names differ, so both directions are pinned. A
    /// silent mismatch here would mark every fork PR same-repo and let the chain
    /// detector build through it.
    #[test]
    fn pr_info_reads_gh_is_cross_repository_and_ships_camel_case() {
        // gh's list row spells it `isCrossRepository` (the alias).
        let fork: PrInfo = serde_json::from_str(
            r#"{"number":21,"url":"","title":"t","baseRefName":"main","headRefName":"main",
                "isDraft":false,"state":"OPEN","isCrossRepository":true}"#,
        )
        .unwrap();
        assert!(fork.cross_repository);

        // Serialization uses the camelCase field name the frontend contract pins.
        let v = serde_json::to_value(&fork).unwrap();
        assert_eq!(v["crossRepository"], true);
        assert!(v.get("isCrossRepository").is_none());

        // Absent (every non-GitHub producer, and gh rows predating the field) = same-repo.
        let same: PrInfo = serde_json::from_str(
            r#"{"number":21,"url":"","title":"t","baseRefName":"main","headRefName":"f",
                "isDraft":false,"state":"OPEN"}"#,
        )
        .unwrap();
        assert!(!same.cross_repository);
        assert_eq!(
            serde_json::to_value(&same).unwrap()["crossRepository"],
            false
        );
    }

    /// `head_sha` reads gh's `headRefOid` but ships as `headSha`, so both directions
    /// are pinned: without the alias the field silently stays "".
    #[test]
    fn pr_info_reads_gh_head_ref_oid_and_ships_head_sha() {
        let row: PrInfo = serde_json::from_str(
            r#"{"number":21,"url":"","title":"t","baseRefName":"main","headRefName":"f",
                "isDraft":false,"state":"MERGED",
                "headRefOid":"0123456789abcdef0123456789abcdef01234567"}"#,
        )
        .unwrap();
        assert_eq!(row.head_sha, "0123456789abcdef0123456789abcdef01234567");
        let v = serde_json::to_value(&row).unwrap();
        assert_eq!(v["headSha"], "0123456789abcdef0123456789abcdef01234567");
        assert!(v.get("headRefOid").is_none());
        assert!(v.get("head_sha").is_none());
    }

    /// The list query must actually ASK for the fork marker — the field defaults to
    /// false, so omitting it from the gh projection fails silently.
    #[test]
    fn pr_list_fields_request_the_fork_marker() {
        let fields: Vec<&str> = PR_LIST_FIELDS.split(',').collect();
        assert!(
            fields.contains(&"isCrossRepository"),
            "got: {PR_LIST_FIELDS}"
        );
        // So must the head sha: `head_sha` defaults to "" too.
        assert!(fields.contains(&"headRefOid"), "got: {PR_LIST_FIELDS}");
        // The line-continuation join must not have leaked whitespace into a field name.
        assert!(
            fields.iter().all(|f| f.trim() == *f && !f.is_empty()),
            "got: {PR_LIST_FIELDS}"
        );
    }

    /// The branch duplicate probe needs the marker just as much: `gh pr list --head`
    /// matches a fork PR by bare head name, so a missing field would silently let a
    /// contributor's same-named branch pose as your own open PR.
    #[test]
    fn prs_for_branch_fields_request_the_fork_marker() {
        let fields: Vec<&str> = PRS_FOR_BRANCH_FIELDS.split(',').collect();
        assert!(
            fields.contains(&"isCrossRepository"),
            "got: {PRS_FOR_BRANCH_FIELDS}"
        );
        assert!(
            fields.iter().all(|f| f.trim() == *f && !f.is_empty()),
            "got: {PRS_FOR_BRANCH_FIELDS}"
        );
    }

    /// The gate keeping a gh-supplied sha out of git argv, where a `-`-leading
    /// value reads as a flag. Hex-only and length-bounded; uppercase is accepted
    /// (git resolves it), which is the behavior this pins.
    #[test]
    fn is_object_id_accepts_hex_within_bounds_and_rejects_flags() {
        assert!(is_object_id("0123456789abcdef0123456789abcdef01234567"));
        assert!(is_object_id("ABCDEF0123456789ABCDEF0123456789ABCDEF01"));
        assert!(is_object_id("DEADBEEF"));
        // Boundaries: 7 and 64 in, 6 and 65 out.
        assert!(is_object_id(&"a".repeat(7)));
        assert!(is_object_id(&"a".repeat(64)));
        assert!(!is_object_id(&"a".repeat(6)));
        assert!(!is_object_id(&"a".repeat(65)));
        // A flag-shaped or prefixed value is never an oid.
        assert!(!is_object_id("-ffffff"));
        assert!(!is_object_id("0xabcdef"));
        assert!(!is_object_id(""));
        assert!(!is_object_id("refs/heads/main"));
    }

    /// A deleted head fork nulls `headRepositoryOwner`/`headRepository`; a match
    /// built from those renders "from /" and fails owner validation downstream, so
    /// the candidate must be dropped at the source.
    #[test]
    fn fork_head_identity_requires_owner_name_and_branch() {
        let parse = |json: &str| serde_json::from_str::<RawForkPr>(json).expect("parses");

        let complete = parse(
            r#"{"number":7,"headRefName":"feat","headRefOid":"abc1234",
                "isCrossRepository":true,"headRepositoryOwner":{"login":"contrib"},
                "headRepository":{"name":"proj"},"maintainerCanModify":true}"#,
        );
        assert_eq!(
            fork_head_identity(&complete),
            Some(("contrib".to_string(), "proj".to_string()))
        );

        // Deleted fork: both null.
        let deleted = parse(
            r#"{"number":7,"headRefName":"feat","headRefOid":"abc1234",
                "isCrossRepository":true,"headRepositoryOwner":null,
                "headRepository":null}"#,
        );
        assert_eq!(fork_head_identity(&deleted), None);

        // Present but empty, and a missing head branch — each alone disqualifies.
        for json in [
            r#"{"headRefName":"feat","headRepositoryOwner":{"login":""},
                "headRepository":{"name":"proj"}}"#,
            r#"{"headRefName":"feat","headRepositoryOwner":{"login":"contrib"},
                "headRepository":{"name":""}}"#,
            r#"{"headRefName":"","headRepositoryOwner":{"login":"contrib"},
                "headRepository":{"name":"proj"}}"#,
        ] {
            assert_eq!(fork_head_identity(&parse(json)), None, "json: {json}");
        }
    }

    /// Values that must never reach a compare basehead: `..` breaks the `...`
    /// separator, a leading `-` reads as a flag, `#`/`?`/`%` are URL-parser hazards,
    /// `{`/`}` expand as `gh api` placeholders, whitespace/control can't reach argv,
    /// and an empty segment addresses the wrong ref.
    const HOSTILE_COMPARE_REFS: [&str; 11] = [
        "",
        "-flag",
        "a..b",
        "feat#1",
        "a?b",
        "feat%2Fx",
        "{branch}",
        "a}b",
        "has space",
        "has\ttab",
        "has\nnewline",
    ];

    fn divergence_refs(base: &str, head: &str, owner: Option<&str>) -> RawDivergenceRefs {
        RawDivergenceRefs {
            base_ref_name: base.to_string(),
            head_ref_name: head.to_string(),
            is_cross_repository: owner.is_some(),
            head_repository_owner: owner.map(|login| RawLogin {
                login: login.to_string(),
            }),
        }
    }

    #[test]
    fn divergence_compare_path_pins_same_repo_and_fork_basehead() {
        assert_eq!(
            build_divergence_compare_path("octo/proj", &divergence_refs("main", "feature/x", None))
                .expect("valid refs"),
            "repos/octo/proj/compare/main...feature/x"
        );
        // Cross-repo: the head carries its owner, or it would resolve against the base.
        assert_eq!(
            build_divergence_compare_path(
                "octo/proj",
                &divergence_refs("main", "feature/x", Some("contrib"))
            )
            .expect("valid refs"),
            "repos/octo/proj/compare/main...contrib%3Afeature/x"
        );
        // A cross-repo PR with an absent or empty owner refuses: a bare head would
        // resolve against the BASE repo and count divergence against a same-named
        // branch there.
        let mut ownerless = divergence_refs("main", "dev", None);
        ownerless.is_cross_repository = true;
        for refs in [ownerless, divergence_refs("main", "dev", Some(""))] {
            let err = build_divergence_compare_path("octo/proj", &refs)
                .expect_err("cross-repo without owner");
            assert!(
                matches!(&err, AppError::InvalidArgument(m) if m.contains("no head owner")),
                "{err:?}"
            );
        }
        // Same-repo PRs report an owner too; only the cross-repo flag qualifies it.
        let mut same_repo = divergence_refs("main", "dev", Some("contrib"));
        same_repo.is_cross_repository = false;
        assert_eq!(
            build_divergence_compare_path("octo/proj", &same_repo).expect("valid refs"),
            "repos/octo/proj/compare/main...dev"
        );
    }

    /// Heads `gh api`'s legacy `:owner`/`:repo`/`:branch` rewrite would replace
    /// after a literal colon, plus an ordinary name.
    const COLON_PLACEHOLDER_HEADS: [&str; 5] =
        ["repo-fix", "owner", "branch-x", "repo/x", "feature"];

    #[test]
    fn divergence_compare_path_encodes_the_fork_colon() {
        for head in COLON_PLACEHOLDER_HEADS {
            let fork = build_divergence_compare_path(
                "octo/proj",
                &divergence_refs("main", head, Some("contrib")),
            )
            .expect("valid refs");
            assert_eq!(
                fork.strip_prefix("repos/octo/proj/compare/main...contrib%3A"),
                Some(head),
                "{fork}"
            );
            let same_repo =
                build_divergence_compare_path("octo/proj", &divergence_refs("main", head, None))
                    .expect("valid refs");
            for path in [&fork, &same_repo] {
                assert!(!path.contains(':'), "a literal colon reached {path}");
            }
        }
    }

    #[test]
    fn divergence_compare_path_refuses_hostile_refs_in_every_field() {
        let refuses = |refs: RawDivergenceRefs, label: String| {
            let err = build_divergence_compare_path("octo/proj", &refs).expect_err(&label);
            assert!(
                matches!(&err, AppError::InvalidArgument(m) if m.contains("invalid branch name")),
                "{label}: {err:?}"
            );
        };
        for hostile in HOSTILE_COMPARE_REFS {
            refuses(
                divergence_refs(hostile, "feature/x", None),
                format!("base {hostile:?}"),
            );
            refuses(
                divergence_refs("main", hostile, None),
                format!("head {hostile:?}"),
            );
            // The empty owner errors with its own message (pinned above), so only the
            // grammar table's non-empty rows apply to the owner field.
            if !hostile.is_empty() {
                refuses(
                    divergence_refs("main", "feature/x", Some(hostile)),
                    format!("owner {hostile:?}"),
                );
            }
        }
    }

    /// The `cat-file --batch-check` presence parse. Presence must be proved by the
    /// resolved `<oid> commit <size>` shape, so every other form git can emit — and
    /// anything unrecognized — leaves the candidate a miss.
    #[test]
    fn batch_check_present_proves_presence_positively() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        let other = "89abcdef0123456789abcdef0123456789abcdef";

        // Every input resolved.
        assert_eq!(
            batch_check_present(&format!("{sha} commit 131\n{other} commit 245\n"), 2),
            Some(vec![true, true])
        );
        // `missing` for an object this clone never fetched.
        assert_eq!(
            batch_check_present(
                &format!("{sha} commit 131\n{other}^{{commit}} missing\n"),
                2
            ),
            Some(vec![true, false])
        );
        // `ambiguous` — git's answer for a short rev with several candidates. Our
        // probe's `^{commit}` suffix reports that case as missing instead, so this
        // shape rides the unrecognized path rather than a case of its own.
        assert_eq!(
            batch_check_present(&format!("5d2c ambiguous\n{sha} commit 131\n"), 2),
            Some(vec![false, true])
        );
        // A truncated (or over-long) stream can't be mapped back to candidates.
        assert_eq!(batch_check_present(&format!("{sha} commit 131\n"), 2), None);
        assert_eq!(
            batch_check_present(&format!("{sha} commit 131\n{other} commit 1\n"), 1),
            None
        );
        assert_eq!(batch_check_present("", 0), Some(vec![]));
        assert_eq!(batch_check_present("", 1), None);
        // Shape guards: a non-commit type, a non-numeric size, a trailing field, and
        // a non-oid first token are each unrecognized.
        for bad in [
            format!("{sha} blob 131"),
            format!("{sha} commit huge"),
            format!("{sha} commit 131 extra"),
            format!("{sha} commit"),
            "refs/heads/main commit 131".to_string(),
        ] {
            assert_eq!(
                batch_check_present(&bad, 1),
                Some(vec![false]),
                "line: {bad}"
            );
        }
    }

    /// The selection rule behind the fork-PR guard. `gh pr list` is newest-first —
    /// the slot an attacker controls — and candidates collide on a shared ancestor,
    /// so "first match" is exactly the wrong rule.
    #[test]
    fn fork_pr_selection_prefers_the_most_derived_head_and_refuses_ambiguity() {
        let m = |number: u64, owner: &str, ahead_count: u64| ForkPrMatch {
            number,
            title: String::new(),
            url: String::new(),
            head_ref_name: "feat".to_string(),
            head_repo_owner: owner.to_string(),
            head_repo_name: "proj".to_string(),
            head_repo_host: "github.com".to_string(),
            maintainer_can_modify: false,
            ahead_count,
        };
        let pick = |v: Vec<ForkPrMatch>| select_fork_pr_match(v).map(|m| m.number);

        assert_eq!(pick(vec![]), None);
        assert_eq!(pick(vec![m(1, "contrib", 3)]), Some(1));
        // The deeper head wins regardless of list order — a newer shadowing PR sits
        // first in the response and must not win on position.
        assert_eq!(
            pick(vec![m(9, "attacker", 40), m(3, "contrib", 2)]),
            Some(3)
        );
        assert_eq!(
            pick(vec![m(3, "contrib", 2), m(9, "attacker", 40)]),
            Some(3)
        );
        // Tied at the minimum across DIFFERENT forks: no answer, rather than aiming a
        // push at whichever one happened to sort first.
        assert_eq!(pick(vec![m(9, "attacker", 2), m(3, "contrib", 2)]), None);
        // A losing candidate from another fork does not make the winner ambiguous.
        assert_eq!(pick(vec![m(9, "attacker", 5), m(3, "contrib", 2)]), Some(3));
        // Tied inside ONE fork is unambiguous about the destination — lowest number.
        assert_eq!(pick(vec![m(9, "contrib", 2), m(3, "contrib", 2)]), Some(3));
        // A different repo NAME on the same owner is still a different destination.
        let mut other_name = m(9, "contrib", 2);
        other_name.head_repo_name = "other".to_string();
        assert_eq!(pick(vec![other_name, m(3, "contrib", 2)]), None);
    }

    #[tokio::test]
    async fn discard_pending_review_rejects_an_empty_id_before_spawning_gh() {
        // The guard fires before any `gh` invocation, so a nonexistent repo path is
        // enough to prove nothing was spawned.
        for id in ["", "   "] {
            let r = gh_pr_discard_pending_review("C:/nonexistent".into(), id.into()).await;
            assert!(matches!(r, Err(AppError::InvalidArgument(_))));
        }
    }

    /// The anti-spoofing gate, against a real repo (temp_dir, git on PATH): a fork
    /// PR head that origin already reaches must never anchor a match, because forks
    /// share an object network and a crafted PR could otherwise claim unrelated
    /// local branches. Origin refs are fabricated with `update-ref`, so nothing is
    /// ever fetched.
    #[tokio::test]
    async fn origin_reachable_oids_are_not_distinctive_contributor_work() {
        async fn run(repo: &str, args: &[&str]) -> String {
            run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .stdout_lossy()
        }

        let dir = tempfile::Builder::new()
            .prefix("gd-pr-origin-graph-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();

        run(&repo_s, &["init", "-q"]).await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "c1"]).await;
        let upstream_oid = run(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "c2"]).await;
        let local_oid = run(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        let outside = |oid: String, tips: Vec<String>| {
            let repo_s = repo_s.clone();
            async move { oid_outside_origin_graph(&repo_s, &oid, &tips).await }
        };
        let tips = || async { origin_tracking_tips(&repo_s).await.expect("tips read") };

        // A folder git can't read as a repository gives no snapshot, never an empty one.
        let not_repo = dir.path().to_string_lossy().into_owned();
        assert_eq!(origin_tracking_tips(&not_repo).await, None);

        // Before any origin ref exists there is nothing to exclude, so both oids read
        // as outside origin's graph — the pre-fetch repo keeps its candidates.
        assert_eq!(tips().await, Vec::<String>::new());
        assert!(outside(upstream_oid.clone(), tips().await).await);

        // origin/main reaches c1 (and only c1).
        run(
            &repo_s,
            &["update-ref", "refs/remotes/origin/main", &upstream_oid],
        )
        .await;
        assert!(
            !outside(upstream_oid.clone(), tips().await).await,
            "a commit origin already has is upstream's work, never a match anchor"
        );
        assert!(
            outside(local_oid.clone(), tips().await).await,
            "a commit no origin ref reaches is a legitimate candidate"
        );

        // Scoped to ORIGIN: another remote's refs must not launder a candidate away.
        run(
            &repo_s,
            &["update-ref", "refs/remotes/fork/topic", &local_oid],
        )
        .await;
        assert!(
            outside(local_oid.clone(), tips().await).await,
            "only origin's refs decide this"
        );

        // origin advancing onto c2 after the snapshot (the guarded publish's own push)
        // leaves the snapshot's verdict standing; a fresh snapshot sees the move.
        let before = tips().await;
        run(
            &repo_s,
            &["update-ref", "refs/remotes/origin/main", &local_oid],
        )
        .await;
        assert!(
            outside(local_oid.clone(), before).await,
            "a tip that moved after the snapshot must not veto the match"
        );
        assert!(!outside(local_oid.clone(), tips().await).await);
    }

    /// The fork match's head host is origin's host as `remote_host` spells it, the
    /// spelling the frontend's `forgeUrlHost` compares against; no origin host is empty.
    #[test]
    fn the_fork_head_host_is_origins_remote_host() {
        for (url, host) in [
            (Some("https://host:8443/o/r.git"), "host"),
            (Some("git@host:o/r.git"), "host"),
            (Some("ssh://git@host:22/o/r.git"), "host"),
            (Some("https://GitHub.COM/o/r"), "github.com"),
            (Some("git@GitHub.COM:o/r.git"), "github.com"),
            (Some("https://[2001:DB8::1]:8443/o/r"), "[2001:db8::1]"),
            (Some("ssh://git@[2001:db8::1]:22/o/r"), "[2001:db8::1]"),
            (Some("git@[2001:db8::1]:o/r.git"), "[2001:db8::1]"),
            (None, ""),
        ] {
            assert_eq!(fork_head_host(url), host, "{url:?}");
        }
    }

    /// The fork match crosses IPC with `headRepoHost` in camelCase.
    #[test]
    fn the_fork_match_wire_shape_carries_the_head_host() {
        let m = ForkPrMatch {
            number: 1,
            title: String::new(),
            url: String::new(),
            head_ref_name: "feat".into(),
            head_repo_owner: "me".into(),
            head_repo_name: "proj".into(),
            head_repo_host: "github.com".into(),
            maintainer_can_modify: true,
            ahead_count: 0,
        };
        let wire = serde_json::to_value(&m).unwrap();
        assert_eq!(wire["headRepoHost"], "github.com");
        assert!(wire.get("head_repo_host").is_none(), "{wire}");
    }

    /// The no-lens arm resolves purely from `origin` — real repo, no `gh` spawn —
    /// for https and scp-style ssh. The upstream lens is untouched: with no
    /// `upstream` remote configured it still fails, proving the split didn't
    /// accidentally widen origin's derivation onto it.
    ///
    /// A FRESH temp repo per remote form — `git_remote_url`'s TTL cache is keyed by
    /// `(repo_path, name)`, and this test's raw `git remote add` bypasses the
    /// app-side commands that invalidate it, so reusing one path across iterations
    /// would serve the first remote's cached URL to every later assertion.
    #[tokio::test]
    async fn repo_url_no_lens_arm_resolves_from_origin_without_gh() {
        async fn run(repo: &str, args: &[&str]) {
            let _ = run_git(Some(repo), args, TEST_GIT_HANG_GUARD).await;
        }

        async fn repo_with_origin(tag: &str, remote: &str) -> (tempfile::TempDir, String) {
            let dir = tempfile::Builder::new()
                .prefix(&format!("gd-pr-repo-url-{tag}-"))
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            let repo_s = repo.to_string_lossy().into_owned();
            run(&repo_s, &["init", "-q"]).await;
            run(&repo_s, &["remote", "add", "origin", remote]).await;
            (dir, repo_s)
        }

        // GitHub Enterprise is deliberately NOT a local-success case here — see
        // `is_canonical_github_remote_admits_only_the_literal_host` below, which
        // pins that it takes the OTHER branch without needing a live `gh` call.
        for (tag, remote, want) in [
            (
                "https",
                "https://github.com/theBGuy/biome.git",
                "https://github.com/theBGuy/biome",
            ),
            (
                "scp",
                "git@github.com:theBGuy/biome.git",
                "https://github.com/theBGuy/biome",
            ),
        ] {
            let (_dir, repo_s) = repo_with_origin(tag, remote).await;
            assert_eq!(gh_repo_url(repo_s.clone(), None).await.unwrap(), want);
            assert_eq!(
                gh_repo_url(repo_s.clone(), Some("origin".into()))
                    .await
                    .unwrap(),
                want
            );
        }

        // No `upstream` remote exists — the lens arm still goes through
        // `gh_lens_slug`, which resolves the remote via `git remote get-url` first;
        // that fails (AppError::Git) before any `gh` spawn.
        let (_dir, repo_s) =
            repo_with_origin("no-upstream", "https://github.com/theBGuy/biome.git").await;
        let err = gh_repo_url(repo_s.clone(), Some("upstream".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Git { .. }));
    }

    /// The exact regression an app-review round caught: an SSH-config alias
    /// (`Host github.com-work` in `~/.ssh/config`, the standard multi-account
    /// pattern) or a `.gitconfig` `insteadOf` rewrite (`gh:owner/repo`) both
    /// leave a non-`github.com` string in `git remote get-url` — a host that
    /// resolves only inside the user's own SSH client or git config, never in a
    /// browser. Deriving a browser URL locally from either would open a dead
    /// page; only the literal canonical host is safe to resolve without asking
    /// `gh`. No live `gh` call needed to prove this — the point is exactly that
    /// these forms must NOT take the local-success path at all.
    #[test]
    fn is_canonical_github_remote_admits_only_the_literal_host() {
        for remote in [
            "https://github.com/theBGuy/biome.git",
            "git@github.com:theBGuy/biome.git",
            "ssh://git@github.com/theBGuy/biome.git",
        ] {
            assert!(
                is_canonical_github_remote(remote),
                "{remote} should be canonical"
            );
        }
        for remote in [
            // GitHub Enterprise — cannot be confirmed as GHE without asking `gh`.
            "https://github.example.com/team/svc.git",
            "https://github.example.com:8443/team/svc.git",
            // SSH-config alias (`Host github.com-work`), the multi-account pattern.
            "git@github.com-work:theBGuy/biome.git",
            "ssh://git@github.com-work/theBGuy/biome.git",
            // `.gitconfig` `insteadOf` rewrite (`url."git@github.com:".insteadOf =
            // "gh:"`) — `git remote get-url` returns the UNREWRITTEN value.
            "gh:theBGuy/biome",
        ] {
            assert!(
                !is_canonical_github_remote(remote),
                "{remote} should NOT be canonical"
            );
        }
    }

    /// Signed out, a github.com origin still names its repo and host — read locally,
    /// so nothing here may admit a URL the browser couldn't open as that repo.
    #[test]
    fn local_github_repo_reads_only_a_literal_github_com_owner_and_repo() {
        use super::local_github_repo;
        let named = |slug: &str| Some((slug.to_string(), "github.com".to_string()));
        // https form.
        assert_eq!(
            local_github_repo("https://github.com/theBGuy/biome"),
            named("theBGuy/biome")
        );
        // scp form.
        assert_eq!(
            local_github_repo("git@github.com:theBGuy/biome.git"),
            named("theBGuy/biome")
        );
        // A `.git` suffix is stripped, and the host compares case-folded.
        assert_eq!(
            local_github_repo("https://GitHub.com/theBGuy/biome.git"),
            named("theBGuy/biome")
        );
        // GitHub Enterprise and an SSH alias can't be confirmed from the URL.
        assert_eq!(
            local_github_repo("https://github.acme.com/team/svc.git"),
            None
        );
        assert_eq!(
            local_github_repo("git@github.com-work:theBGuy/biome.git"),
            None
        );
        // Path data that looks like userinfo: the authority is `tok`, not github.com,
        // and an `@` inside the path is no owner.
        assert_eq!(local_github_repo("https://tok/en@github.com/o/r"), None);
        assert_eq!(
            local_github_repo("https://github.com/x@evil.com/repo"),
            None
        );
        // No path, or a path that isn't exactly owner/repo.
        assert_eq!(local_github_repo("https://github.com"), None);
        assert_eq!(local_github_repo("https://github.com/"), None);
        assert_eq!(local_github_repo("git@github.com:"), None);
        assert_eq!(local_github_repo("https://github.com/owner"), None);
        assert_eq!(local_github_repo("https://github.com/a/b/c"), None);
    }

    /// gh's wording for a field its build lacks, as issue.rs measured it for `issueType`.
    #[test]
    fn only_a_base_ref_oid_refusal_reruns_the_view_without_it() {
        let refused = |field: &str| -> crate::error::AppResult<crate::github::runner::GhOutput> {
            Err(AppError::Gh(format!(
                "Unknown JSON field: \"{field}\"\nAvailable fields:\n  additions\n  baseRefName"
            )))
        };
        assert!(super::refuses_base_ref_oid(&refused("baseRefOid")));
        assert!(!super::refuses_base_ref_oid(&refused("issueType")));
        assert!(!super::refuses_base_ref_oid(&Err(AppError::Gh(
            "HTTP 502: baseRefOid".into()
        ))));
        assert!(!super::refuses_base_ref_oid(&Ok(
            crate::github::runner::GhOutput {
                stdout: b"{}".to_vec(),
                stderr: String::new(),
                code: 0,
            }
        )));
        let fields = super::pr_view_fields_without_base_oid();
        let mut expected: Vec<&str> = PR_VIEW_FIELDS.split(',').collect();
        expected.retain(|f| *f != "baseRefOid");
        assert_eq!(fields.split(',').collect::<Vec<_>>(), expected);
        assert!(PR_VIEW_FIELDS.split(',').any(|f| f == "baseRefOid"));
    }

    /// An older gh's refusal, then its answer to the narrowed view: two runs, the second
    /// without `baseRefOid`, and the view reads its base sha as unknown.
    #[tokio::test]
    async fn an_old_gh_view_is_read_again_without_the_base_oid() {
        let mut calls: Vec<Vec<String>> = Vec::new();
        let mut answers = vec![
            Err(AppError::Gh(
                "Unknown JSON field: \"baseRefOid\"\nAvailable fields:\n  additions".into(),
            )),
            Ok(crate::github::runner::GhOutput {
                stdout: br#"{"number":7,"state":"OPEN","baseRefName":"main"}"#.to_vec(),
                stderr: String::new(),
                code: 0,
            }),
        ];
        let out = super::pr_view_retrying_base_oid("7", "o/r", |argv| {
            calls.push(argv);
            let answer = answers.remove(0);
            async move { answer }
        })
        .await
        .unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0][6], PR_VIEW_FIELDS);
        assert_eq!(
            calls[1][..6],
            ["pr", "view", "7", "--repo", "o/r", "--json"]
        );
        assert_eq!(calls[1][6], super::pr_view_fields_without_base_oid());
        let raw: RawPr = serde_json::from_str(&out.stdout_lossy()).unwrap();
        assert_eq!(super::stored_base_sha(raw.base_ref_oid), None);
        assert_eq!(super::stored_base_sha("b".repeat(40)), Some("b".repeat(40)));
    }

    /// The detail view's mergeability rides the SAME `gh pr view` call, so the
    /// projection must ask for it; the LIST projection must keep NOT asking —
    /// `mergeable` measured 3–5s of extra latency there, which is why the list
    /// mergeability is a separate command.
    #[test]
    fn view_fields_request_mergeability_and_the_list_still_does_not() {
        let view: Vec<&str> = PR_VIEW_FIELDS.split(',').collect();
        for f in [
            "mergeable",
            "mergeStateStatus",
            "isCrossRepository",
            "headRefOid",
            "headRepositoryOwner",
        ] {
            assert!(view.contains(&f), "{f} missing from: {PR_VIEW_FIELDS}");
        }
        let list: Vec<&str> = PR_LIST_FIELDS.split(',').collect();
        assert!(
            !list.contains(&"mergeable") && !list.contains(&"mergeStateStatus"),
            "got: {PR_LIST_FIELDS}"
        );
    }

    /// A review notification carries the review's node id so the click-through
    /// lands on that review's card, and the id can only come from the poll's own
    /// `reviews(last:1)` slice — dropping it degrades silently to a PR-level jump.
    #[test]
    fn poll_query_requests_the_latest_review_id() {
        let q = pr_poll_query("owner", "repo");
        let after = q
            .split_once("reviews(last:1)")
            .expect("the poll must select the latest review")
            .1;
        // Up to the next sibling selection, so the assertion can't be satisfied
        // by an `id` somewhere else in the query.
        let selection = after
            .split_once("reviewRequests")
            .expect("reviewRequests follows the reviews selection")
            .0;
        assert!(
            selection.contains(" id "),
            "reviews nodes must select `id`, got: {selection}"
        );
    }

    /// Both fields are the whole point of the call — a dropped `headRepository`
    /// leaves a fork's PR indistinguishable from a same-repo one sharing the
    /// branch name, and reads as "unknown" rather than as an error.
    #[test]
    fn head_ref_query_selects_the_branch_and_its_repo() {
        let q = pr_head_ref_query("owner", "repo", 42);
        // Addressed by number, not by a recently-updated window.
        assert!(q.contains("pullRequest(number:42)"), "got: {q}");
        assert!(q.contains(" headRefName "), "got: {q}");
        assert!(q.contains("headRepository{ nameWithOwner }"), "got: {q}");
        assert!(
            q.contains(r#"repository(owner:"owner", name:"repo")"#),
            "got: {q}"
        );
    }

    #[test]
    fn head_ref_maps_a_null_head_repository_to_empty() {
        let full = serde_json::json!({"data": {"repository": {"pullRequest": {
            "headRefName": "feat/x",
            "headRepository": {"nameWithOwner": "contrib/proj"}
        }}}});
        let head = pr_head_ref_from_value(&full);
        assert_eq!(head.head_ref_name, "feat/x");
        assert_eq!(head.head_repo_full_name, "contrib/proj");

        // A deleted head fork nulls `headRepository` — "" (unknown), not an error.
        let deleted_fork = serde_json::json!({"data": {"repository": {"pullRequest": {
            "headRefName": "feat/x", "headRepository": serde_json::Value::Null
        }}}});
        let head = pr_head_ref_from_value(&deleted_fork);
        assert_eq!(head.head_ref_name, "feat/x");
        assert_eq!(head.head_repo_full_name, "");

        // A PR GitHub didn't return at all degrades the same way, both fields.
        let missing =
            serde_json::json!({"data": {"repository": {"pullRequest": serde_json::Value::Null}}});
        let head = pr_head_ref_from_value(&missing);
        assert_eq!(head.head_ref_name, "");
        assert_eq!(head.head_repo_full_name, "");

        // And so does an envelope carrying only errors.
        let errors =
            serde_json::json!({"errors": [{"message": "Could not resolve to a Repository"}]});
        let head = pr_head_ref_from_value(&errors);
        assert_eq!(head.head_ref_name, "");
        assert_eq!(head.head_repo_full_name, "");
    }

    /// The command's payload is read key-by-key in TypeScript, where a rename
    /// reads as `undefined` and silently disables the resolution it feeds.
    #[test]
    fn head_ref_serializes_camel_case_wire_names() {
        let v = serde_json::to_value(pr_head_ref_from_value(&serde_json::json!({
            "data": {"repository": {"pullRequest": {
                "headRefName": "topic", "headRepository": {"nameWithOwner": "contrib/repo"}
            }}}
        })))
        .expect("PrHeadRef serializes");
        assert_eq!(v.get("headRefName").and_then(|x| x.as_str()), Some("topic"));
        assert_eq!(
            v.get("headRepoFullName").and_then(|x| x.as_str()),
            Some("contrib/repo")
        );
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["headRefName", "headRepoFullName"]);
    }

    /// A lens outside `origin`/`upstream` refuses before any spawn: on a folder that
    /// does not exist, a spawned git would fail with a git error kind instead.
    #[tokio::test]
    async fn head_ref_refuses_an_unknown_lens_before_any_spawn() {
        let dir = tempfile::Builder::new()
            .prefix("gd-head-ref-lens-")
            .tempdir()
            .expect("create temp dir");
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        for junk in ["junk", "Upstream", "--upload-pack=x"] {
            let refused = super::gh_pr_head_ref(missing.clone(), 1, Some(junk)).await;
            assert!(
                matches!(refused, Err(crate::error::AppError::InvalidArgument(_))),
                "lens {junk:?}: {refused:?}",
            );
        }
    }

    /// The slug comes from the lens's own remote, origin by default. Both remotes
    /// here are nested paths no GitHub slug accepts, so each read fails before gh
    /// runs, naming the remote it resolved.
    #[tokio::test]
    async fn head_ref_resolves_its_slug_through_the_lens_remote() {
        let dir = tempfile::Builder::new()
            .prefix("gd-head-ref-slug-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        let guard = crate::git::runner::TEST_GIT_HANG_GUARD;
        for args in [
            vec!["init", "-q"],
            vec![
                "remote",
                "add",
                "origin",
                "https://github.com/fork/nested/x.git",
            ],
            vec![
                "remote",
                "add",
                "upstream",
                "https://github.com/parent/nested/y.git",
            ],
        ] {
            crate::git::runner::run_git(Some(&repo), &args, guard)
                .await
                .expect("set up the scratch repository");
        }
        for (lens, remote) in [
            (None, "origin"),
            (Some("origin"), "origin"),
            (Some("upstream"), "upstream"),
        ] {
            match super::gh_pr_head_ref(repo.clone(), 1, lens).await {
                Err(crate::error::AppError::Gh(message)) => assert!(
                    message.contains(&format!("the {remote} remote")),
                    "lens {lens:?}: {message}",
                ),
                other => panic!("lens {lens:?}: {other:?}"),
            }
        }
    }

    /// The poll payload is read field-by-field in TypeScript, where a renamed or
    /// dropped key reads as `undefined` and silently disables a notification
    /// branch. Pin the wire names the frontend keys on; the struct literal makes a
    /// future field a compile error here rather than a silent omission.
    #[test]
    fn poll_info_serializes_camel_case_wire_names() {
        let info = PrPollInfo {
            number: 7,
            title: "t".into(),
            url: "u".into(),
            state: "OPEN".into(),
            is_draft: false,
            author: "a".into(),
            review_decision: "APPROVED".into(),
            checks_state: "SUCCESS".into(),
            checks_unconfirmed: true,
            head_sha: "deadbeef".into(),
            comment_count: 1,
            last_comment_author: "c".into(),
            review_count: 2,
            last_review_author: "r".into(),
            last_review_id: "PRR_kwDO".into(),
            review_requests: vec!["v".into()],
            head_ref_name: "topic".into(),
            base_ref_name: "main".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
        };
        let v = serde_json::to_value(info).expect("PrPollInfo serializes");
        for key in [
            "isDraft",
            "reviewDecision",
            "checksState",
            "headSha",
            "commentCount",
            "lastCommentAuthor",
            "reviewCount",
            "lastReviewAuthor",
            "lastReviewId",
            "reviewRequests",
            "headRefName",
            "baseRefName",
            "createdAt",
        ] {
            assert!(v.get(key).is_some(), "{key} missing from: {v}");
        }
        assert_eq!(
            v.get("lastReviewId").and_then(|x| x.as_str()),
            Some("PRR_kwDO")
        );
        assert_eq!(
            v.get("checksUnconfirmed").and_then(|x| x.as_bool()),
            Some(true)
        );
    }

    #[test]
    fn maps_github_mergeability_states() {
        // The three live `MergeableState` values on an OPEN PR.
        let m = map_gh_mergeability("OPEN", "CONFLICTING", "DIRTY");
        assert_eq!(m.state, "conflicting");
        assert_eq!(m.detail.as_deref(), Some("DIRTY"));

        let m = map_gh_mergeability("OPEN", "MERGEABLE", "CLEAN");
        assert_eq!(m.state, "mergeable");
        assert_eq!(m.detail.as_deref(), Some("CLEAN"));

        // UNKNOWN = GitHub is still computing — never a false "mergeable".
        let m = map_gh_mergeability("OPEN", "UNKNOWN", "UNKNOWN");
        assert_eq!(m.state, "checking");

        // An unrecognized value is treated the same way, never as mergeable.
        assert_eq!(map_gh_mergeability("OPEN", "", "").state, "checking");
        assert_eq!(map_gh_mergeability("OPEN", "", "").detail, None);

        // A closed/merged PR has no live mergeability, whatever `mergeable` says —
        // and it carries NO detail: GitHub keeps reporting the last
        // `mergeStateStatus` on a merged PR, which would describe a state that no
        // longer applies ("unavailable" means no server truth to be had).
        let m = map_gh_mergeability("MERGED", "MERGEABLE", "CLEAN");
        assert_eq!(m.state, "unavailable");
        assert!(m.detail.is_none(), "got: {:?}", m.detail);
        let m = map_gh_mergeability("CLOSED", "CONFLICTING", "DIRTY");
        assert_eq!(m.state, "unavailable");
        assert!(m.detail.is_none(), "got: {:?}", m.detail);
    }

    /// `isCrossRepository` gates the resolve flow (it pushes to origin), so the
    /// view read must carry it through rather than defaulting to same-repo.
    #[test]
    fn raw_pr_reads_cross_repository_and_mergeability() {
        let raw: RawPr = serde_json::from_str(
            r#"{"number":7,"state":"OPEN","mergeable":"CONFLICTING",
                "mergeStateStatus":"DIRTY","isCrossRepository":true}"#,
        )
        .unwrap();
        assert!(raw.is_cross_repository);
        let m = map_gh_mergeability(&raw.state, &raw.mergeable, &raw.merge_state_status);
        assert_eq!(m.state, "conflicting");

        // Absent (an Enterprise host that omits them) → same-repo, still checking.
        let raw: RawPr = serde_json::from_str(r#"{"number":7,"state":"OPEN"}"#).unwrap();
        assert!(!raw.is_cross_repository);
        assert_eq!(
            map_gh_mergeability(&raw.state, &raw.mergeable, &raw.merge_state_status).state,
            "checking"
        );

        // An explicit null must degrade, not fail: these ride the SHARED view
        // projection, so a parse error here would blank the entire detail view.
        let raw: RawPr = serde_json::from_str(
            r#"{"number":7,"state":"OPEN","mergeable":null,
                "mergeStateStatus":null,"isCrossRepository":null}"#,
        )
        .unwrap();
        assert_eq!(raw.mergeable, "");
        assert_eq!(raw.merge_state_status, "");
        assert!(!raw.is_cross_repository);
        assert_eq!(
            map_gh_mergeability(&raw.state, &raw.mergeable, &raw.merge_state_status).state,
            "checking"
        );
    }

    /// The head owner rides the shared view parse, so no owner shape may fail it.
    #[test]
    fn raw_pr_head_owner_tolerates_null_and_blank_logins() {
        let owner = |body: &str| {
            let raw: RawPr = serde_json::from_str(body).unwrap();
            head_owner_login(raw.head_repository_owner.as_ref()).map(str::to_string)
        };
        for v in ["null", "{}", r#"{"login":null}"#, r#"{"login":"  "}"#] {
            let body = format!(r#"{{"number":7,"state":"OPEN","headRepositoryOwner":{v}}}"#);
            assert_eq!(owner(&body), None, "{v}");
        }
        assert_eq!(owner(r#"{"number":7,"state":"OPEN"}"#), None);
        assert_eq!(
            owner(r#"{"number":7,"state":"OPEN","headRepositoryOwner":{"login":" alice "}}"#),
            Some("alice".to_string())
        );
        // A deleted fork: gh nulls the owner while still reporting cross-repository.
        let raw: RawPr = serde_json::from_str(
            r#"{"number":7,"state":"OPEN","isCrossRepository":true,"headRepositoryOwner":null}"#,
        )
        .unwrap();
        assert!(raw.is_cross_repository);
        assert!(head_owner_login(raw.head_repository_owner.as_ref()).is_none());
    }

    /// The wire key the frontend reads: always present, `null` when unknown.
    #[test]
    fn head_repository_owner_serializes_camel_case() {
        let mut details = details_with_stack(None, Vec::new(), false, false);
        let v = serde_json::to_value(&details).unwrap();
        assert!(v.get("headRepositoryOwner").is_some_and(|o| o.is_null()));
        assert!(v.get("head_repository_owner").is_none());
        details.head_repository_owner = Some("alice".to_string());
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["headRepositoryOwner"], "alice");
        assert!(v.get("head_repository_owner").is_none());
    }

    /// The narrow poll projections take the same null tolerance as the shared
    /// view read — a `null` here would fail the whole poll, not one field.
    #[test]
    fn narrow_mergeability_rows_tolerate_nulls() {
        let row: GhMergeabilityRow = serde_json::from_str(
            r#"{"number":null,"mergeable":null,"mergeStateStatus":null,"state":null}"#,
        )
        .unwrap();
        assert_eq!(row.number, 0);
        assert_eq!(row.mergeable, "");
        assert_eq!(row.merge_state_status, "");
        assert_eq!(row.state, "");
        // An unknown state is never "mergeable".
        assert_eq!(
            map_gh_mergeability(&row.state, &row.mergeable, &row.merge_state_status).state,
            "unavailable"
        );

        // The live list shape still round-trips through the shared row.
        let row: GhMergeabilityRow =
            serde_json::from_str(r#"{"mergeable":"CONFLICTING","number":158,"state":"OPEN"}"#)
                .unwrap();
        assert_eq!(row.number, 158);
        assert_eq!(
            map_gh_mergeability(&row.state, &row.mergeable, "").state,
            "conflicting"
        );
    }

    /// The frontend reads these keys verbatim — a rename slip here reads as
    /// `undefined` in TS, which is exactly how a conflicting PR looked clean.
    #[test]
    fn mergeability_fields_serialize_camel_case() {
        let mut details = details_with_stack(None, Vec::new(), false, false);
        details.mergeability = PrMergeability {
            state: "conflicting".to_string(),
            detail: Some("DIRTY".to_string()),
        };
        details.cross_repository = true;
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["mergeability"]["state"], "conflicting");
        assert_eq!(v["mergeability"]["detail"], "DIRTY");
        assert_eq!(v["crossRepository"], true);
        assert!(v.get("cross_repository").is_none());

        // Absent detail is an explicit null, never a missing key.
        let details = details_with_stack(None, Vec::new(), false, false);
        let v = serde_json::to_value(&details).unwrap();
        assert_eq!(v["mergeability"]["state"], "unavailable");
        assert!(v["mergeability"]["detail"].is_null());
    }

    #[test]
    fn merge_async_parses_the_live_response_shapes() {
        // The PUT acknowledgement: top-level `status`, uuid nested under `details`
        // (GitHub's published docs describe `state`/top-level uuid — the live API
        // does not).
        let started: MergeAsyncStatus = serde_json::from_str(
            r#"{"status":"pending","details":{"message":"Merge request enqueued",
                "uuid":"6a1f-…","merge_method":"merge","merge_action":"default",
                "expected_head_sha":"deadbeef"}}"#,
        )
        .unwrap();
        assert_eq!(started.status.as_deref(), Some("pending"));
        assert_eq!(
            started.details.and_then(|d| d.uuid).as_deref(),
            Some("6a1f-…")
        );
        assert_eq!(
            classify_merge_async(Some("pending")),
            MergeAsyncOutcome::Pending
        );

        // Poll → merged.
        let merged: MergeAsyncStatus = serde_json::from_str(
            r#"{"status":"merged","details":{"message":"Merged","sha":"cafe"}}"#,
        )
        .unwrap();
        assert_eq!(
            classify_merge_async(merged.status.as_deref()),
            MergeAsyncOutcome::Merged
        );

        // Poll → failed, carrying the server's message verbatim.
        let failed: MergeAsyncStatus = serde_json::from_str(
            r#"{"status":"failed","details":{"message":"Base branch was modified"}}"#,
        )
        .unwrap();
        assert_eq!(
            classify_merge_async(failed.status.as_deref()),
            MergeAsyncOutcome::Failed
        );
        assert_eq!(
            failed.details.and_then(|d| d.message).as_deref(),
            Some("Base branch was modified")
        );

        // A merge queue owns an enqueued merge: accepted, but NOT merged — it must
        // stay distinct from Merged so the caller skips head-branch cleanup.
        assert_eq!(
            classify_merge_async(Some("ENQUEUED")),
            MergeAsyncOutcome::Enqueued
        );
        assert_ne!(
            classify_merge_async(Some("enqueued")),
            MergeAsyncOutcome::Merged
        );
        // Absent or unrecognized states keep polling, never a false verdict.
        assert_eq!(classify_merge_async(None), MergeAsyncOutcome::Pending);
        assert_eq!(
            classify_merge_async(Some("something_new")),
            MergeAsyncOutcome::Pending
        );
    }

    #[test]
    fn rollup_state_to_ci_maps_the_precomputed_states() {
        // The precomputed single-enum rollup states GitHub returns.
        assert_eq!(rollup_state_to_ci(Some("SUCCESS")), "passing");
        assert_eq!(rollup_state_to_ci(Some("FAILURE")), "failing");
        assert_eq!(rollup_state_to_ci(Some("ERROR")), "failing");
        assert_eq!(rollup_state_to_ci(Some("PENDING")), "pending");
        assert_eq!(rollup_state_to_ci(Some("EXPECTED")), "pending");
        // Only the red confirm yields CANCELLED; it takes the neutral icon.
        assert_eq!(rollup_state_to_ci(Some("CANCELLED")), "neutral");
        // Case-insensitive.
        assert_eq!(rollup_state_to_ci(Some("success")), "passing");
        // A null rollup (no checks configured) → none.
        assert_eq!(rollup_state_to_ci(None), "none");
        // Empty string (odd/absent state) → none, never a false green.
        assert_eq!(rollup_state_to_ci(Some("")), "none");
        // An unrecognized state biases to pending (conservative).
        assert_eq!(rollup_state_to_ci(Some("SOMETHING_NEW")), "pending");
    }

    #[test]
    fn ci_list_outcome_rejects_only_when_every_attempt_failed() {
        use super::ci_list_outcome;
        let offline = || Some(AppError::Gh("dial tcp: lookup api.github.com".to_string()));
        // No attempt (an empty page) is an empty success, never an error.
        assert!(matches!(
            ci_list_outcome(Vec::<u64>::new(), 0, None),
            Ok(rows) if rows.is_empty()
        ));
        // Every attempt failed: the last failure rejects, so the list keeps its icons.
        assert!(matches!(
            ci_list_outcome(Vec::<u64>::new(), 0, offline()),
            Err(AppError::Gh(msg)) if msg.contains("lookup")
        ));
        // First failed, second succeeded: the partial rows stay best-effort Ok.
        assert!(matches!(
            ci_list_outcome(vec![7_u64], 1, offline()),
            Ok(rows) if rows == [7]
        ));
        // Every attempt succeeded.
        assert!(matches!(
            ci_list_outcome(vec![7_u64, 8], 2, None),
            Ok(rows) if rows == [7, 8]
        ));
    }

    #[test]
    fn parse_pr_url_repo_extracts_host_owner_name() {
        // github.com PR url.
        let (host, owner, name) =
            parse_pr_url_repo("https://github.com/biomejs/biome/pull/10937").unwrap();
        assert_eq!(host, "github.com");
        assert_eq!(owner, "biomejs");
        assert_eq!(name, "biome");

        // GitHub Enterprise host, dotted/underscored/hyphened segments.
        let (host, owner, name) =
            parse_pr_url_repo("https://github.acme.com/my-org/my_repo.js/pull/42").unwrap();
        assert_eq!(host, "github.acme.com");
        assert_eq!(owner, "my-org");
        assert_eq!(name, "my_repo.js");

        // Trailing garbage after `/pull/N` is fine — owner/name are the two segments
        // before `/pull/`, so the merge-settings fetch still targets the right repo.
        let (host, owner, name) =
            parse_pr_url_repo("https://github.com/biomejs/biome/pull/10937/files#diff-1").unwrap();
        assert_eq!(host, "github.com");
        assert_eq!(owner, "biomejs");
        assert_eq!(name, "biome");

        // A mixed-case host folds down, so the `github.com` default check (which
        // decides whether `--hostname` is passed to gh) recognizes it.
        let (host, _, _) = parse_pr_url_repo("https://GitHub.COM/biomejs/biome/pull/1").unwrap();
        assert_eq!(host, "github.com");

        // A `-`-led host would ride the `--hostname` argv slot → Err, and a host
        // outside the authority charset (which `remote_host` passes through) → Err.
        assert!(parse_pr_url_repo("-evil.com/biomejs/biome/pull/1").is_err());
        assert!(parse_pr_url_repo("https://evil;host.com/biomejs/biome/pull/1").is_err());

        // Malformed / non-PR urls → Err.
        assert!(parse_pr_url_repo("https://github.com/biomejs/biome/issues/1").is_err());
        assert!(parse_pr_url_repo("https://github.com/onlyowner/pull/1").is_err());
        assert!(parse_pr_url_repo("not a url").is_err());
        // The shared host parser accepts scp form, but this one still won't: the
        // `/pull/` segment check is what makes a url a PR url.
        assert!(parse_pr_url_repo("git@github.com:owner/repo.git").is_err());
        assert!(parse_pr_url_repo("git@github.com:owner/repo/pull/1").is_err());
        // Empty string → Err (no host, no segments).
        assert!(parse_pr_url_repo("").is_err());
        // A `-`-prefixed segment (flag-injection guard) → Err.
        assert!(parse_pr_url_repo("https://github.com/-evil/repo/pull/1").is_err());
        assert!(parse_pr_url_repo("https://github.com/owner/-evil/pull/1").is_err());
    }

    #[test]
    fn split_commit_message_splits_headline_and_body() {
        // Standard: headline, blank line, then a multi-line body.
        let (h, b) = split_commit_message("Add feature\n\nBody line one\nBody line two\n");
        assert_eq!(h, "Add feature");
        assert_eq!(b, "Body line one\nBody line two");

        // No blank line → no body (even with a wrapped second line).
        let (h, b) = split_commit_message("Headline only\ntrailing line");
        assert_eq!(h, "Headline only");
        assert_eq!(b, "");

        // Single-line message → headline, empty body.
        let (h, b) = split_commit_message("Just a title");
        assert_eq!(h, "Just a title");
        assert_eq!(b, "");

        // Empty message → both empty.
        let (h, b) = split_commit_message("");
        assert_eq!(h, "");
        assert_eq!(b, "");
    }

    #[test]
    fn rest_commit_to_out_maps_fields_and_node_id() {
        let out = rest_commit_to_out(rest_commit(
            "abc123",
            "Fix bug\n\nDetailed explanation.",
            "Ada Lovelace",
            "2026-01-02T03:04:05Z",
        ));
        // sha → oid, matching the GraphQL arm.
        assert_eq!(out.oid, "abc123");
        assert_eq!(out.headline, "Fix bug");
        assert_eq!(out.message_body, "Detailed explanation.");
        assert_eq!(out.date, "2026-01-02T03:04:05Z");
        assert_eq!(out.author, "Ada Lovelace");
    }

    #[test]
    fn rest_commit_to_out_falls_back_to_account_login_when_git_name_empty() {
        let mut c = rest_commit("def456", "Tidy up", "", "2026-01-01T00:00:00Z");
        c.author = Some(RawLogin {
            login: "octocat".to_string(),
        });
        let out = rest_commit_to_out(c);
        assert_eq!(out.author, "octocat");
        // No blank line → no body.
        assert_eq!(out.message_body, "");

        // Empty git name AND no account → empty author (defaulted, not a panic).
        let empty = rest_commit_to_out(rest_commit("ghi", "msg", "", "d"));
        assert_eq!(empty.author, "");
    }

    #[test]
    fn rest_review_to_out_maps_login_state_and_node_id() {
        let out = rest_review_to_out(GhPrRestReview {
            node_id: "PRR_node".to_string(),
            user: Some(RawLogin {
                login: "reviewer".to_string(),
            }),
            state: "CHANGES_REQUESTED".to_string(),
            body: "Please fix".to_string(),
            submitted_at: Some("2026-02-03T00:00:00Z".to_string()),
        });
        assert_eq!(out.author, "reviewer");
        assert_eq!(out.state, "CHANGES_REQUESTED");
        assert_eq!(out.body, "Please fix");
        assert_eq!(out.date, "2026-02-03T00:00:00Z");
        // node_id passes through to `id` (the GraphQL review node id space).
        assert_eq!(out.id, "PRR_node");
        assert!(!out.viewer_did_author);
        assert_eq!(out.review_id, "");

        // Null user → empty author, defaulted.
        let anon = rest_review_to_out(GhPrRestReview {
            node_id: "PRR_x".to_string(),
            user: None,
            state: "COMMENTED".to_string(),
            body: String::new(),
            submitted_at: None,
        });
        assert_eq!(anon.author, "");
        assert_eq!(anon.id, "PRR_x");
    }

    #[test]
    fn rest_comment_to_out_maps_fields_and_viewer_authorship() {
        let make = || GhPrRestComment {
            node_id: "IC_node".to_string(),
            user: Some(RawLogin {
                login: "alice".to_string(),
            }),
            body: "A comment".to_string(),
            created_at: "2026-03-04T00:00:00Z".to_string(),
            html_url: "https://github.com/o/r/pull/1#issuecomment-1".to_string(),
        };
        let out = rest_comment_to_out(make(), Some("alice"));
        assert_eq!(out.author, "alice");
        assert_eq!(out.body, "A comment");
        assert_eq!(out.date, "2026-03-04T00:00:00Z");
        assert_eq!(out.url, "https://github.com/o/r/pull/1#issuecomment-1");
        // node_id → id (GraphQL node id space).
        assert_eq!(out.id, "IC_node");
        assert!(out.viewer_did_author);

        // A different viewer → not the author.
        assert!(!rest_comment_to_out(make(), Some("bob")).viewer_did_author);
        // Unknown viewer (probe failed) → default false.
        assert!(!rest_comment_to_out(make(), None).viewer_did_author);
        // Empty viewer login must not match an empty comment author.
        let anon = GhPrRestComment {
            node_id: "IC_x".to_string(),
            user: None,
            body: String::new(),
            created_at: String::new(),
            html_url: String::new(),
        };
        assert!(!rest_comment_to_out(anon, Some("")).viewer_did_author);
    }

    #[test]
    fn too_large_signature_matches_only_its_family() {
        assert!(is_diff_too_large(
            "GraphQL: PullRequest.diff too_large (repository.pullRequest.diff)"
        ));
        assert!(is_diff_too_large(
            "Sorry, the diff exceeded the maximum number of files (300)."
        ));
        assert!(is_diff_too_large("HTTP 406: too_large"));
        assert!(is_diff_too_large("gh: status code 406"));
        // Case-insensitive.
        assert!(is_diff_too_large("TOO_LARGE"));
        // Unrelated failures do NOT route to the fallback.
        assert!(!is_diff_too_large("HTTP 404: Not Found"));
        assert!(!is_diff_too_large("could not resolve to a PullRequest"));
        assert!(!is_diff_too_large("no pull requests found for branch"));
    }

    #[test]
    fn gh_pr_file_tolerates_explicit_nulls() {
        let page: Vec<GhPrFile> = serde_json::from_str(
            r#"[{"filename":"a","status":"added","sha":null,"additions":null,"deletions":null},{"filename":"b","status":"modified","sha":"abc","additions":2,"deletions":1}]"#,
        )
        .expect("a page with null fields still parses");
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].sha, "");
        assert_eq!((page[0].additions, page[0].deletions), (0, 0));
        assert_eq!(page[1].filename, "b");
        assert_eq!(page[1].sha, "abc");
    }

    #[test]
    fn reconstructs_modified_file() {
        let out = reconstruct_pr_diff(&[file(
            "modified",
            "src/main.rs",
            Some("@@ -1,2 +1,2 @@\n-old\n+new"),
        )]);
        assert!(out.contains("diff --git a/src/main.rs b/src/main.rs\n"));
        assert!(out.contains("--- a/src/main.rs\n"));
        assert!(out.contains("+++ b/src/main.rs\n"));
        assert!(out.contains("@@ -1,2 +1,2 @@\n"));
        // A patch without a trailing newline gets one appended.
        assert!(out.ends_with("+new\n"));
    }

    #[test]
    fn reconstructs_added_file() {
        let out = reconstruct_pr_diff(&[file("added", "new.txt", Some("@@ -0,0 +1 @@\n+hello\n"))]);
        assert!(out.contains("diff --git a/new.txt b/new.txt\n"));
        assert!(out.contains("new file mode 100644\n"));
        assert!(out.contains("--- /dev/null\n"));
        assert!(out.contains("+++ b/new.txt\n"));
    }

    #[test]
    fn reconstructs_removed_file() {
        let out =
            reconstruct_pr_diff(&[file("removed", "gone.txt", Some("@@ -1 +0,0 @@\n-bye\n"))]);
        assert!(out.contains("diff --git a/gone.txt b/gone.txt\n"));
        assert!(out.contains("deleted file mode 100644\n"));
        assert!(out.contains("--- a/gone.txt\n"));
        assert!(out.contains("+++ /dev/null\n"));
    }

    #[test]
    fn reconstructs_renamed_file_using_previous_filename() {
        let mut f = file("renamed", "src/new_name.rs", Some("@@ -1 +1 @@\n-a\n+b\n"));
        f.previous_filename = Some("src/old_name.rs".to_string());
        let out = reconstruct_pr_diff(&[f]);
        assert!(out.contains("diff --git a/src/old_name.rs b/src/new_name.rs\n"));
        assert!(out.contains("rename from src/old_name.rs\n"));
        assert!(out.contains("rename to src/new_name.rs\n"));
        // The a/ side of the hunk header uses the previous filename.
        assert!(out.contains("--- a/src/old_name.rs\n"));
        assert!(out.contains("+++ b/src/new_name.rs\n"));
    }

    #[test]
    fn omitted_patch_gets_binary_placeholder() {
        // GitHub drops `patch` for binary or individually-huge files.
        let out = reconstruct_pr_diff(&[file("modified", "assets/logo.png", None)]);
        assert!(out.contains("diff --git a/assets/logo.png b/assets/logo.png\n"));
        // The frontend keys on this exact `Binary files ` marker.
        assert!(out.contains("Binary files a/assets/logo.png and b/assets/logo.png differ\n"));
        // No hunk header was synthesized for a patch-less file.
        assert!(!out.contains("@@"));
        assert!(!out.contains("--- "));
    }

    // The three shape tests below assert header/rename/`+++` lines that match
    // shapes scripts/diff-split.test.mjs decodes; the forged-LF test relies on
    // diff-split.ts's C_ESCAPES decoding instead.

    #[test]
    fn quotes_only_the_rename_side_that_needs_it() {
        let mut f = file("renamed", "\"escaped\".txt", None);
        f.previous_filename = Some("old3.txt".to_string());
        let out = reconstruct_pr_diff(&[f]);
        assert!(out.contains("diff --git a/old3.txt \"b/\\\"escaped\\\".txt\"\n"));
        assert!(out.contains("rename from old3.txt\n"));
        assert!(out.contains("rename to \"\\\"escaped\\\".txt\"\n"));
        // A patch-less 0/0 rename is header-only, as git writes it.
        assert!(!out.contains("Binary files"));
    }

    #[test]
    fn quotes_the_marker_of_a_renamed_file_with_counts() {
        let mut f = file("renamed", "\"escaped\".txt", None);
        f.previous_filename = Some("old3.txt".to_string());
        f.additions = 1;
        let out = reconstruct_pr_diff(&[f]);
        assert!(out.contains("rename to \"\\\"escaped\\\".txt\"\n"));
        assert!(out.contains("Binary files a/old3.txt and \"b/\\\"escaped\\\".txt\" differ\n"));
    }

    // The fallback literals below are shared verbatim with
    // scripts/forge-diff-headers.test.mjs, which classifies them; keep both in step.

    #[test]
    fn a_patchless_pure_rename_is_header_only() {
        let mut f = file("renamed", "docs/new-name.md", Some(""));
        f.previous_filename = Some("docs/old.md".to_string());
        let out = reconstruct_pr_diff(&[f]);
        assert_eq!(
            out,
            "diff --git a/docs/old.md b/docs/new-name.md\n\
             rename from docs/old.md\n\
             rename to docs/new-name.md\n",
        );
        assert!(!out.contains("Binary files"));
    }

    #[test]
    fn a_patchless_copy_names_its_source() {
        let mut f = file("copied", "lib/copy.rs", None);
        f.previous_filename = Some("lib/orig.rs".to_string());
        let out = reconstruct_pr_diff(&[f]);
        assert_eq!(
            out,
            "diff --git a/lib/orig.rs b/lib/copy.rs\n\
             copy from lib/orig.rs\n\
             copy to lib/copy.rs\n",
        );
        // A copy with a patch keeps the source on its a/ side too.
        let mut f = file("copied", "lib/copy.rs", Some("@@ -1 +1 @@\n-a\n+b\n"));
        f.previous_filename = Some("lib/orig.rs".to_string());
        f.additions = 1;
        f.deletions = 1;
        let out = reconstruct_pr_diff(&[f]);
        assert!(out.contains("copy from lib/orig.rs\ncopy to lib/copy.rs\n--- a/lib/orig.rs\n"));
    }

    #[test]
    fn a_rename_or_copy_without_a_usable_pair_keeps_the_marker() {
        for status in ["renamed", "copied"] {
            let out = reconstruct_pr_diff(&[file(status, "same.txt", None)]);
            assert_eq!(
                out,
                "diff --git a/same.txt b/same.txt\n\
                 Binary files a/same.txt and b/same.txt differ\n",
                "{status}",
            );
            let mut f = file(status, "same.txt", None);
            f.previous_filename = Some("same.txt".to_string());
            assert!(
                reconstruct_pr_diff(&[f]).contains("Binary files "),
                "{status}"
            );
        }
    }

    #[test]
    fn an_empty_added_or_removed_file_is_header_only() {
        let mut added = file("added", ".gitkeep", None);
        added.sha = EMPTY_BLOB_SHA.to_string();
        let mut removed = file("removed", "old/.gitkeep", Some(""));
        removed.sha = EMPTY_BLOB_SHA.to_string();
        let out = reconstruct_pr_diff(&[added, removed]);
        assert_eq!(
            out,
            "diff --git a/.gitkeep b/.gitkeep\n\
             new file mode 100644\n\
             diff --git a/old/.gitkeep b/old/.gitkeep\n\
             deleted file mode 100644\n",
        );
        assert!(!out.contains("Binary files"));
    }

    #[test]
    fn a_patchless_file_without_the_empty_blob_keeps_the_marker() {
        // A real blob id or a missing sha: binary or too large, never claimed empty.
        for sha in ["", "4b763df1c9b6ec2a0d31a0fbbf8a1fa1e7f9a2b3"] {
            let mut added = file("added", "logo.png", None);
            added.sha = sha.to_string();
            let mut removed = file("removed", "old.png", None);
            removed.sha = sha.to_string();
            let out = reconstruct_pr_diff(&[added, removed]);
            assert!(out.contains("Binary files /dev/null and b/logo.png differ\n"));
            assert!(out.contains("Binary files a/old.png and /dev/null differ\n"));
        }
        // Counts with the empty blob's id are contradictory: keep the marker.
        let mut big = file("added", "big.txt", None);
        big.sha = EMPTY_BLOB_SHA.to_string();
        big.additions = 5;
        assert!(reconstruct_pr_diff(&[big]).contains("Binary files "));
        // A type change or mode-only change carries no evidence either way.
        let mut changed = file("changed", "link", None);
        changed.sha = EMPTY_BLOB_SHA.to_string();
        assert!(reconstruct_pr_diff(&[changed]).contains("Binary files a/link and b/link differ\n"));
    }

    #[test]
    fn header_only_sections_keep_hostile_names_quoted() {
        let forged = "evil\n+++ b/ok.txt\ndiff --git a/ok.txt b/ok.txt";
        let quoted = "evil\\n+++ b/ok.txt\\ndiff --git a/ok.txt b/ok.txt";
        let mut renamed = file("renamed", forged, None);
        renamed.previous_filename = Some("src/mixed\rname.txt".to_string());
        let mut added = file("added", forged, None);
        added.sha = EMPTY_BLOB_SHA.to_string();
        let out = reconstruct_pr_diff(&[renamed, added]);
        assert!(out.starts_with(&format!(
            "diff --git \"a/src/mixed\\rname.txt\" \"b/{quoted}\"\n\
             rename from \"src/mixed\\rname.txt\"\n\
             rename to \"{quoted}\"\n\
             diff --git \"a/{quoted}\" \"b/{quoted}\"\n\
             new file mode 100644\n"
        )));
        assert!(!out.contains('\r'));
        assert_eq!(
            out.lines().filter(|l| l.starts_with("diff --git ")).count(),
            2
        );
        assert_eq!(out.lines().filter(|l| l.starts_with("+++ ")).count(), 0);
    }

    #[test]
    fn quotes_a_control_byte_in_a_rename_destination() {
        let mut f = file(
            "renamed",
            "src/mixed\rname.txt",
            Some("@@ -1 +1 @@\n-a\n+b\n"),
        );
        f.previous_filename = Some("src/mixed.txt".to_string());
        let out = reconstruct_pr_diff(&[f]);
        assert!(out.contains("diff --git a/src/mixed.txt \"b/src/mixed\\rname.txt\"\n"));
        assert!(out.contains("rename to \"src/mixed\\rname.txt\"\n"));
        assert!(out.contains("--- a/src/mixed.txt\n+++ \"b/src/mixed\\rname.txt\"\n"));
        assert!(!out.contains('\r'));
    }

    #[test]
    fn quotes_a_non_ascii_deletion_as_octal_bytes() {
        let out = reconstruct_pr_diff(&[file(
            "removed",
            "src/caf\u{e9}.txt",
            Some("@@ -1 +0,0 @@\n-removed\n"),
        )]);
        assert_eq!(
            out,
            "diff --git \"a/src/caf\\303\\251.txt\" \"b/src/caf\\303\\251.txt\"\n\
             deleted file mode 100644\n\
             --- \"a/src/caf\\303\\251.txt\"\n\
             +++ /dev/null\n\
             @@ -1 +0,0 @@\n-removed\n",
        );
    }

    #[test]
    fn a_line_feed_in_a_path_cannot_forge_diff_structure() {
        let forged = "evil\n+++ b/ok.txt\ndiff --git a/ok.txt b/ok.txt";
        let out = reconstruct_pr_diff(&[
            file("modified", forged, Some("@@ -1 +1 @@\n-a\n+b\n")),
            file("removed", forged, None),
        ]);
        let quoted = "evil\\n+++ b/ok.txt\\ndiff --git a/ok.txt b/ok.txt";
        assert!(out.contains(&format!("diff --git \"a/{quoted}\" \"b/{quoted}\"\n")));
        assert!(out.contains(&format!("+++ \"b/{quoted}\"\n")));
        assert!(out.contains(&format!(
            "Binary files \"a/{quoted}\" and /dev/null differ\n"
        )));
        // Two files in, two sections and one +++ line out: nothing in the name broke a line.
        assert_eq!(
            out.lines().filter(|l| l.starts_with("diff --git ")).count(),
            2
        );
        assert_eq!(out.lines().filter(|l| l.starts_with("+++ ")).count(), 1);
        assert!(!out.contains("\n+++ b/ok.txt"));
    }

    #[test]
    fn host_from_url_handles_github_and_enterprise() {
        assert_eq!(
            host_from_url("https://github.com/owner/repo").as_deref(),
            Some("github.com")
        );
        assert_eq!(
            host_from_url("https://github.acme.com/owner/repo").as_deref(),
            Some("github.acme.com")
        );
        // userinfo + port are tolerated.
        assert_eq!(
            host_from_url("https://user@github.acme.com:8443/owner/repo").as_deref(),
            Some("github.acme.com")
        );
        // Case folds, so a host read off a URL compares equal to the same host
        // spelled by `gh auth status` or by the `github.com` default check.
        assert_eq!(
            host_from_url("https://GitHub.Acme.COM/owner/repo").as_deref(),
            Some("github.acme.com")
        );
        // scp form yields the bare host — that `:` is a path separator. The
        // shared parser accepts it; `parse_pr_url_repo` still rejects such a URL
        // on its own `/pull/` check.
        assert_eq!(
            host_from_url("git@github.com:owner/repo.git").as_deref(),
            Some("github.com")
        );
        // A bracketed IPv6 literal survives whole, with or without a port.
        assert_eq!(
            host_from_url("https://[2001:db8::1]:8443/o/r").as_deref(),
            Some("[2001:db8::1]")
        );
        assert_eq!(
            host_from_url("https://[2001:db8::1]/o/r").as_deref(),
            Some("[2001:db8::1]")
        );
        // A malformed bracket fails closed rather than yielding a truncated host.
        assert_eq!(host_from_url("https://[2001:db8::1/o/r"), None);
        assert_eq!(host_from_url("https://[]/o/r"), None);
        // So does a suffix after `]` that isn't a port.
        assert_eq!(host_from_url("https://[2001:db8::1]junk/o/r"), None);
    }

    #[test]
    fn parse_auth_accounts_groups_hosts_and_marks_active() {
        // gh 2.40+ format: per-account "Active account" lines, multi-host.
        let report = "\
github.com
  ✓ Logged in to github.com account alice (keyring)
  - Active account: true
  ✓ Logged in to github.com account bob (keyring)
  - Active account: false
github.acme.com
  ✓ Logged in to github.acme.com account alice-work (keyring)
  - Active account: true";
        let accounts = parse_auth_accounts(report);
        assert_eq!(accounts.len(), 3);
        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[0].login, "alice");
        assert!(accounts[0].active);
        assert_eq!(accounts[1].login, "bob");
        assert!(!accounts[1].active);
        assert_eq!(accounts[2].host, "github.acme.com");
        assert_eq!(accounts[2].login, "alice-work");
        assert!(accounts[2].active);
    }

    #[test]
    fn parse_auth_accounts_old_gh_marks_each_host_active() {
        // Old gh: "as <login>", no "Active account" lines → each host's lone
        // account is active.
        let report = "\
  ✓ Logged in to github.com as alice (oauth_token)
  ✓ Logged in to github.acme.com as alice-work (oauth_token)";
        let accounts = parse_auth_accounts(report);
        assert_eq!(accounts.len(), 2);
        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[1].host, "github.acme.com");
        assert!(accounts[0].active && accounts[1].active);
    }

    #[test]
    fn auth_fallback_rejects_a_transport_failure_but_not_a_sign_out() {
        // Inferred old-gh wording (from gh's source, not a live old gh): a timed-out
        // host beside a signed-in one exits non-zero.
        let timed_out = "\
  ✓ Logged in to github.com as alice (oauth_token)
  X Timeout trying to log in to github.acme.com account bob (keyring)";
        let err = fallback_auth_outcome(1, timed_out).err().expect("rejects");
        assert_eq!(
            err.to_string(),
            "Couldn't reach GitHub to check the sign-in."
        );
        // A genuine sign-out still resolves false.
        let signed_out = "You are not logged into any GitHub hosts. To log in, run: gh auth login";
        let (authed, accounts) = fallback_auth_outcome(1, signed_out).unwrap();
        assert!(!authed);
        assert!(accounts.is_empty());
        let invalid = "\
  X Failed to log in to github.com account alice (keyring)
  - The token in keyring is invalid.";
        assert!(!fallback_auth_outcome(1, invalid).unwrap().0);
        // A healthy report never rejects, whatever words it carries.
        let healthy = "  ✓ Logged in to git.network.example as alice (oauth_token)";
        assert!(fallback_auth_outcome(0, healthy).unwrap().0);
    }

    #[test]
    fn auth_fallback_masks_hostnames_and_login_slots_before_network_checks() {
        for report in [
            "X Failed to log in to timeout.acme.corp account alice (keyring)\nThe token is invalid.",
            "X Failed to log in to github.com account proxy (keyring)\nThe token is invalid.",
            "X Failed to log in to timeout using token (GH_TOKEN)\nThe token is invalid.",
            "Logged in to github.com as timeout\nActive account: proxy\nThe token is invalid.",
            "The token is invalid for https://proxy.acme.com/502",
        ] {
            assert!(!fallback_auth_outcome(1, report).unwrap().0, "{report}");
        }
        let report =
            "X Failed to log in to timeout.acme.corp account proxy (keyring)\nconnection refused";
        let err = fallback_auth_outcome(1, report).err().expect("rejects");
        assert_eq!(
            err.to_string(),
            "Couldn't reach GitHub to check the sign-in."
        );
    }

    #[test]
    fn parse_actions_run_job_extracts_both_ids() {
        // A real GitHub Actions details URL yields both ids as strings.
        let (run, job) = parse_actions_run_job(
            "https://github.com/cli/cli/actions/runs/28872299305/job/85638045238",
        );
        assert_eq!(run.as_deref(), Some("28872299305"));
        assert_eq!(job.as_deref(), Some("85638045238"));

        // An Actions run URL with no job segment → run id only.
        let (run, job) =
            parse_actions_run_job("https://github.com/cli/cli/actions/runs/28872299305");
        assert_eq!(run.as_deref(), Some("28872299305"));
        assert_eq!(job, None);

        // Enterprise host + trailing query/fragment still parses the run id and stops
        // the job id at the first non-digit.
        let (run, job) = parse_actions_run_job(
            "https://ghe.example.com/o/r/actions/runs/12/job/34?check_suite_focus=true",
        );
        assert_eq!(run.as_deref(), Some("12"));
        assert_eq!(job.as_deref(), Some("34"));
    }

    #[test]
    fn parse_actions_run_job_ignores_non_actions_urls() {
        // External CI (Vercel/Netlify), empty, and malformed URLs → neither id.
        assert_eq!(
            parse_actions_run_job("https://vercel.com/acme/proj/deployments/abc"),
            (None, None)
        );
        assert_eq!(parse_actions_run_job(""), (None, None));
        // The marker is present but no numeric run id follows.
        assert_eq!(
            parse_actions_run_job("https://github.com/o/r/actions/runs/"),
            (None, None)
        );
    }

    #[test]
    fn real_check_time_drops_empty_and_go_zero_value() {
        // An absent timestamp arrives as "" and must be dropped.
        assert!(!real_check_time(""));
        // gh serializes a null GraphQL time as Go's zero value — dropping it is
        // what lets a still-running check read as unfinished (no completedAt).
        assert!(!real_check_time("0001-01-01T00:00:00Z"));
        // A real ISO timestamp is kept.
        assert!(real_check_time("2026-07-18T12:34:56Z"));
    }

    #[test]
    fn real_time_or_empty_clears_go_zero_and_passes_real() {
        // Go-zero sentinel and "" both clear to "" (see `real_time_or_empty`).
        assert_eq!(real_time_or_empty("0001-01-01T00:00:00Z".into()), "");
        assert_eq!(real_time_or_empty(String::new()), "");
        // A real ISO timestamp passes through untouched.
        assert_eq!(
            real_time_or_empty("2026-07-18T12:34:56Z".into()),
            "2026-07-18T12:34:56Z"
        );
    }

    mod check_collapse {
        use super::super::{
            check_run_events_query, events_for_head, map_gh_check, map_gh_checks,
            parse_check_run_events, remember_or_recall_check_run_events, CheckRunEvent,
            CheckRunEvents, CheckRunEventsMemo, PrCheckOut, RawCheck, RawPr,
            CHECK_RUN_EVENTS_MEMO_CAP,
        };

        const HEAD_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const HEAD_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        fn pinned(head_oid: &str, events: Vec<CheckRunEvent>) -> CheckRunEvents {
            CheckRunEvents {
                head_oid: head_oid.into(),
                events,
            }
        }

        /// A CheckRun row as `gh pr view --json statusCheckRollup` exports it.
        fn run_row(
            name: &str,
            wf: &str,
            started: Option<&str>,
            conclusion: &str,
            run: u64,
        ) -> RawCheck {
            serde_json::from_value(serde_json::json!({
                "__typename": "CheckRun",
                "name": name,
                "workflowName": wf,
                "status": "COMPLETED",
                "conclusion": conclusion,
                "startedAt": started,
                "detailsUrl": format!("https://github.com/o/r/actions/runs/{run}/job/{run}0"),
            }))
            .unwrap()
        }

        fn context_row(context: &str, started: &str, state: &str) -> RawCheck {
            serde_json::from_value(serde_json::json!({
                "__typename": "StatusContext",
                "context": context,
                "state": state,
                "startedAt": started,
                "targetUrl": format!("https://ci.example/{started}"),
            }))
            .unwrap()
        }

        fn event(name: &str, wf: &str, started: Option<&str>, event: &str) -> CheckRunEvent {
            CheckRunEvent {
                name: name.into(),
                started_at: started.map(String::from),
                event: event.into(),
                workflow: wf.into(),
            }
        }

        fn run_ids(checks: &[PrCheckOut]) -> Vec<&str> {
            checks
                .iter()
                .map(|c| c.run_id.as_deref().unwrap_or(""))
                .collect()
        }

        const T1: &str = "2026-09-26T10:00:01Z";
        const T2: &str = "2026-09-26T10:00:02Z";
        const T3: &str = "2026-09-26T10:00:03Z";
        const T4: &str = "2026-09-26T10:00:04Z";
        const T5: &str = "2026-09-26T10:00:05Z";

        #[test]
        fn a_check_run_carries_its_workflow_to_the_frontend() {
            let run = map_gh_check(run_row("build", "ci", Some(T1), "CANCELLED", 1));
            assert_eq!(run.workflow.as_deref(), Some("ci"));
            let wire = serde_json::to_value(&run).unwrap();
            assert_eq!(wire["workflow"], "ci");
            // A third-party check run and a StatusContext carry none, and the
            // key is absent on the wire rather than an empty string.
            let third_party = map_gh_check(run_row("Cloudflare Pages", "", Some(T1), "SUCCESS", 2));
            assert_eq!(third_party.workflow, None);
            let status = map_gh_check(context_row("ci/prow", T1, "SUCCESS"));
            assert_eq!(status.workflow, None);
            assert!(serde_json::to_value(&status)
                .unwrap()
                .get("workflow")
                .is_none());
        }

        /// Five runs of one key, listed out of time order: 1 failure, 2 cancelled,
        /// 2 success, the newest a success.
        fn superseded_fragment_runs() -> (Vec<RawCheck>, Vec<CheckRunEvent>) {
            let rows = vec![
                run_row("fragment", "changelog", Some(T3), "SUCCESS", 3),
                run_row("fragment", "changelog", Some(T1), "FAILURE", 1),
                run_row("fragment", "changelog", Some(T5), "SUCCESS", 5),
                run_row("fragment", "changelog", Some(T2), "CANCELLED", 2),
                run_row("fragment", "changelog", Some(T4), "CANCELLED", 4),
            ];
            let events = [T1, T2, T3, T4, T5]
                .iter()
                .map(|t| event("fragment", "changelog", Some(t), "pull_request"))
                .collect();
            (rows, events)
        }

        #[test]
        fn superseded_runs_of_one_key_collapse_to_the_newest() {
            let (rows, events) = superseded_fragment_runs();
            let checks = map_gh_checks(rows, Some(&events));
            assert_eq!(checks.len(), 1);
            assert_eq!(checks[0].status, "SUCCESS");
            assert_eq!(checks[0].started_at.as_deref(), Some(T5));
            assert_eq!(run_ids(&checks), ["5"]);
        }

        #[test]
        fn push_and_pull_request_twins_are_both_kept() {
            let rows = vec![
                run_row("build", "ci", Some(T1), "FAILURE", 1),
                run_row("build", "ci", Some(T2), "SUCCESS", 2),
            ];
            let events = [
                event("build", "ci", Some(T1), "push"),
                event("build", "ci", Some(T2), "pull_request"),
            ];
            assert_eq!(run_ids(&map_gh_checks(rows, Some(&events))), ["1", "2"]);
        }

        #[test]
        fn same_name_in_different_workflows_is_kept() {
            let rows = vec![
                run_row("build", "frontend", Some(T1), "FAILURE", 1),
                run_row("build", "backend", Some(T2), "SUCCESS", 2),
            ];
            let events = [
                event("build", "frontend", Some(T1), "pull_request"),
                event("build", "backend", Some(T2), "pull_request"),
            ];
            assert_eq!(run_ids(&map_gh_checks(rows, Some(&events))), ["1", "2"]);
        }

        #[test]
        fn unkeyable_rows_are_kept_while_keyable_siblings_collapse() {
            let rows = vec![
                // No workflow (a third-party check run): never keyed, even when joined.
                run_row("Cloudflare Pages", "", Some(T1), "FAILURE", 1),
                run_row("Cloudflare Pages", "", Some(T2), "SUCCESS", 2),
                // Absent from the GraphQL answer.
                run_row("lint", "ci", Some(T1), "FAILURE", 3),
                run_row("lint", "ci", Some(T2), "SUCCESS", 4),
                // Ambiguous join: two answer rows share its name, workflow and start.
                run_row("test", "ci", Some(T1), "FAILURE", 5),
                run_row("test", "ci", Some(T2), "SUCCESS", 6),
                // Joined, but with an empty event.
                run_row("docs", "ci", Some(T1), "FAILURE", 7),
                run_row("docs", "ci", Some(T2), "SUCCESS", 8),
                // Keyable pair.
                run_row("fragment", "changelog", Some(T1), "FAILURE", 9),
                run_row("fragment", "changelog", Some(T2), "SUCCESS", 10),
            ];
            let events = [
                event("Cloudflare Pages", "", Some(T1), "pull_request"),
                event("Cloudflare Pages", "", Some(T2), "pull_request"),
                event("test", "ci", Some(T1), "pull_request"),
                event("test", "ci", Some(T1), "push"),
                event("test", "ci", Some(T2), "pull_request"),
                event("docs", "ci", Some(T1), ""),
                event("docs", "ci", Some(T2), "pull_request"),
                event("fragment", "changelog", Some(T1), "pull_request"),
                event("fragment", "changelog", Some(T2), "pull_request"),
            ];
            assert_eq!(
                run_ids(&map_gh_checks(rows, Some(&events))),
                ["1", "2", "3", "4", "5", "6", "7", "8", "10"]
            );
        }

        #[test]
        fn a_row_without_a_typename_or_workflow_field_is_never_keyed() {
            // An old gh exports neither `__typename` nor `workflowName`.
            let old = |started: &str, run: u64| -> RawCheck {
                serde_json::from_value(serde_json::json!({
                    "name": "fragment",
                    "conclusion": "FAILURE",
                    "startedAt": started,
                    "detailsUrl": format!("https://github.com/o/r/actions/runs/{run}"),
                }))
                .unwrap()
            };
            let events = [
                event("fragment", "", Some(T1), "pull_request"),
                event("fragment", "", Some(T2), "pull_request"),
            ];
            let checks = map_gh_checks(vec![old(T1, 1), old(T2, 2)], Some(&events));
            assert_eq!(run_ids(&checks), ["1", "2"]);
        }

        /// Undated rows are never keyed, so a queued re-run shows beside the failure it
        /// retries until it starts; the refetch after that collapses the pair.
        #[test]
        fn a_queued_rerun_stays_beside_its_dated_predecessor_until_it_starts() {
            for undated in [None, Some("0001-01-01T00:00:00Z")] {
                let mut queued = run_row("fragment", "changelog", undated, "", 2);
                queued.status = "QUEUED".into();
                let rows = vec![
                    queued,
                    run_row("fragment", "changelog", Some(T5), "FAILURE", 1),
                ];
                let events = [
                    event("fragment", "changelog", None, "pull_request"),
                    event("fragment", "changelog", Some(T5), "pull_request"),
                ];
                let checks = map_gh_checks(rows, Some(&events));
                assert_eq!(run_ids(&checks), ["2", "1"], "undated = {undated:?}");
            }
            // Once started, the re-run is dated and replaces the failure.
            const T6: &str = "2026-09-26T10:00:06Z";
            let rows = vec![
                run_row("fragment", "changelog", Some(T5), "FAILURE", 1),
                run_row("fragment", "changelog", Some(T6), "SUCCESS", 2),
            ];
            let events = [
                event("fragment", "changelog", Some(T5), "pull_request"),
                event("fragment", "changelog", Some(T6), "pull_request"),
            ];
            assert_eq!(run_ids(&map_gh_checks(rows, Some(&events))), ["2"]);
        }

        /// The events query and `gh pr view` run concurrently, so on one head the events
        /// can hold a queued run that was cancelled before the view saw its successor.
        /// A lone undated entry is then a false single hit; keying on it would file
        /// the new run under the old event and hide the dated failure of that event.
        #[test]
        fn an_undated_row_never_joins_even_a_single_undated_entry() {
            let mut queued = run_row("build", "ci", None, "", 2);
            queued.status = "QUEUED".into();
            let rows = vec![run_row("build", "ci", Some(T1), "FAILURE", 1), queued];
            let events = [
                event("build", "ci", Some(T1), "push"),
                event("build", "ci", None, "push"),
            ];
            let checks = map_gh_checks(rows, Some(&events));
            assert_eq!(run_ids(&checks), ["1", "2"]);
            assert_eq!(checks[0].status, "FAILURE");
        }

        /// A run cancelled while still queued never gains a start, so, like every
        /// undated row, it is never keyed and never drops or buries the run beside it.
        fn cancelled_before_start(undated: Option<&str>, completed: &str, run: u64) -> RawCheck {
            let mut relic = run_row("fragment", "changelog", undated, "CANCELLED", run);
            relic.completed_at = Some(completed.into());
            relic
        }

        #[test]
        fn a_run_cancelled_before_it_started_is_never_collapsed() {
            for undated in [None, Some("0001-01-01T00:00:00Z")] {
                // The relic predates the success that replaced it.
                let rows = vec![
                    run_row("fragment", "changelog", Some(T3), "SUCCESS", 2),
                    cancelled_before_start(undated, T2, 1),
                ];
                let events = [
                    event("fragment", "changelog", Some(T3), "pull_request"),
                    event("fragment", "changelog", None, "pull_request"),
                ];
                let checks = map_gh_checks(rows, Some(&events));
                assert_eq!(run_ids(&checks), ["2", "1"], "undated = {undated:?}");
            }
        }

        #[test]
        fn a_newer_cancelled_before_start_run_stays_beside_an_older_success() {
            for undated in [None, Some("0001-01-01T00:00:00Z")] {
                // The mirror: the cancellation is the newer attempt, and a required
                // check's outstanding cancel must stay visible beside the old success.
                let mut success = run_row("fragment", "changelog", Some(T1), "SUCCESS", 1);
                success.completed_at = Some(T2.into());
                let rows = vec![cancelled_before_start(undated, T4, 2), success];
                let events = [
                    event("fragment", "changelog", None, "pull_request"),
                    event("fragment", "changelog", Some(T1), "pull_request"),
                ];
                let checks = map_gh_checks(rows, Some(&events));
                assert_eq!(run_ids(&checks), ["2", "1"], "undated = {undated:?}");
                assert_eq!(checks[0].status, "CANCELLED");
            }
        }

        #[test]
        fn a_start_tie_goes_to_the_later_row() {
            let rows = vec![
                run_row("fragment", "changelog", Some(T1), "FAILURE", 1),
                run_row("fragment", "changelog", Some(T1), "SUCCESS", 2),
            ];
            // One answer row for the shared start keeps the join unambiguous.
            let events = [event("fragment", "changelog", Some(T1), "pull_request")];
            assert_eq!(run_ids(&map_gh_checks(rows, Some(&events))), ["2"]);
        }

        #[test]
        fn status_contexts_collapse_to_the_newest_per_context() {
            let rows = vec![
                context_row("CodeRabbit", T3, "SUCCESS"),
                context_row("CodeRabbit", T1, "FAILURE"),
                context_row("ci/jenkins", T2, "PENDING"),
            ];
            let checks = map_gh_checks(rows, None);
            let got: Vec<(&str, &str)> = checks
                .iter()
                .map(|c| (c.name.as_str(), c.status.as_str()))
                .collect();
            assert_eq!(got, [("CodeRabbit", "SUCCESS"), ("ci/jenkins", "PENDING")]);
        }

        #[test]
        fn a_failed_event_fetch_keeps_every_check_run_but_still_collapses_contexts() {
            // Check runs come through byte-identical to the per-row mapping; the
            // context arm keys on view data alone, so its duplicate still collapses.
            let (mut rows, _) = superseded_fragment_runs();
            rows.push(context_row("CodeRabbit", T1, "FAILURE"));
            rows.push(context_row("CodeRabbit", T2, "SUCCESS"));
            let baseline: Vec<PrCheckOut> = superseded_fragment_runs()
                .0
                .into_iter()
                .chain([context_row("CodeRabbit", T2, "SUCCESS")])
                .map(map_gh_check)
                .collect();
            assert_eq!(baseline.len(), 6);
            assert_eq!(
                serde_json::to_string(&map_gh_checks(rows, None)).unwrap(),
                serde_json::to_string(&baseline).unwrap()
            );
        }

        #[test]
        fn a_failed_fetch_on_the_same_head_collapses_from_the_memo() {
            let mut memo = CheckRunEventsMemo::new();
            let (rows, events) = superseded_fragment_runs();
            let fresh = remember_or_recall_check_run_events(
                &mut memo,
                "o/r",
                1,
                Some(pinned(HEAD_A, events)),
            );
            assert!(fresh.is_some());
            // The next refetch's events read fails on the same head: the memo stands
            // in, so the collapse (and the failed count it feeds) holds steady.
            let recalled = remember_or_recall_check_run_events(&mut memo, "o/r", 1, None);
            let events = events_for_head(recalled, Some(HEAD_A));
            assert_eq!(run_ids(&map_gh_checks(rows, events.as_deref())), ["5"]);
            // Keyed per PR: another PR's failed fetch recalls nothing.
            assert_eq!(
                remember_or_recall_check_run_events(&mut memo, "o/r", 2, None),
                None
            );
        }

        /// The rows reuse the memoed starts so that only the head oid can refuse the
        /// join.
        #[test]
        fn a_memo_from_another_head_never_collapses() {
            let mut memo = CheckRunEventsMemo::new();
            let (rows, events) = superseded_fragment_runs();
            remember_or_recall_check_run_events(&mut memo, "o/r", 1, Some(pinned(HEAD_A, events)));
            let recalled = remember_or_recall_check_run_events(&mut memo, "o/r", 1, None);
            assert!(recalled.is_some());
            let events = events_for_head(recalled, Some(HEAD_B));
            assert_eq!(events, None);
            assert_eq!(
                run_ids(&map_gh_checks(rows, events.as_deref())),
                ["3", "1", "5", "2", "4"]
            );
        }

        #[test]
        fn events_apply_only_to_a_known_matching_head() {
            let fetched = || Some(pinned(HEAD_A, Vec::new()));
            assert_eq!(events_for_head(fetched(), Some(HEAD_A)), Some(Vec::new()));
            assert_eq!(events_for_head(fetched(), Some(HEAD_B)), None);
            assert_eq!(events_for_head(fetched(), None), None);
            assert_eq!(events_for_head(fetched(), Some("")), None);
            assert_eq!(events_for_head(None, Some(HEAD_A)), None);
        }

        /// The gate reads the view's `headRefOid`; a view without one (absent or null)
        /// leaves an empty oid, which refuses even a same-head recall.
        #[test]
        fn the_view_head_oid_feeds_the_gate_and_its_absence_refuses() {
            let head_of = |json: &str| serde_json::from_str::<RawPr>(json).unwrap().head_ref_oid;
            let (rows, events) = superseded_fragment_runs();
            let mut memo = CheckRunEventsMemo::new();
            remember_or_recall_check_run_events(&mut memo, "o/r", 1, Some(pinned(HEAD_A, events)));
            let recall = |memo: &mut CheckRunEventsMemo| {
                remember_or_recall_check_run_events(memo, "o/r", 1, None)
            };

            let head = head_of(&format!(r#"{{"headRefOid":"{HEAD_A}"}}"#));
            let applied = events_for_head(recall(&mut memo), Some(head.as_str()));
            assert_eq!(run_ids(&map_gh_checks(rows, applied.as_deref())), ["5"]);

            for json in ["{}", r#"{"headRefOid":null}"#] {
                let head = head_of(json);
                assert_eq!(head, "", "json: {json}");
                assert_eq!(
                    events_for_head(recall(&mut memo), Some(head.as_str())),
                    None
                );
            }
        }

        #[test]
        fn the_events_memo_starts_over_at_its_cap() {
            let mut memo = CheckRunEventsMemo::new();
            let empty = || Some(pinned(HEAD_A, Vec::new()));
            for n in 0..CHECK_RUN_EVENTS_MEMO_CAP as u64 {
                remember_or_recall_check_run_events(&mut memo, "o/r", n, empty());
            }
            assert_eq!(memo.len(), CHECK_RUN_EVENTS_MEMO_CAP);
            // Overwriting a held key never evicts.
            remember_or_recall_check_run_events(&mut memo, "o/r", 0, empty());
            assert_eq!(memo.len(), CHECK_RUN_EVENTS_MEMO_CAP);
            // A new key past the cap clears, then records itself.
            remember_or_recall_check_run_events(&mut memo, "o/r", 999, empty());
            assert_eq!(memo.len(), 1);
            assert!(memo.contains_key(&("o/r".to_string(), 999)));
        }

        #[test]
        fn parses_check_run_events_and_skips_status_contexts() {
            let body = r#"{"data":{"repository":{"pullRequest":{"commits":{"nodes":[{"commit":{"oid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","statusCheckRollup":{"contexts":{"totalCount":3,"nodes":[
                {"__typename":"CheckRun","name":"fragment","startedAt":"2026-09-26T10:00:01Z","checkSuite":{"workflowRun":{"event":"pull_request","workflow":{"name":"changelog"}}}},
                {"__typename":"CheckRun","name":"Cloudflare Pages","startedAt":null,"checkSuite":{"workflowRun":null}},
                {"__typename":"StatusContext"}
            ]}}}}]}}}}}"#;
            assert_eq!(
                parse_check_run_events(body),
                Some(pinned(
                    HEAD_A,
                    vec![
                        event("fragment", "changelog", Some(T1), "pull_request"),
                        event("Cloudflare Pages", "", None, ""),
                    ]
                ))
            );
        }

        #[test]
        fn refuses_a_partial_or_unreadable_answer() {
            // More contexts than the one page fetched.
            let truncated = r#"{"data":{"repository":{"pullRequest":{"commits":{"nodes":[{"commit":{"oid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","statusCheckRollup":{"contexts":{"totalCount":101,"nodes":[]}}}}]}}}}}"#;
            assert_eq!(parse_check_run_events(truncated), None);
            assert_eq!(parse_check_run_events("not json"), None);
            assert_eq!(
                parse_check_run_events(r#"{"data":null,"errors":[{"message":"boom"}]}"#),
                None
            );
            // No rollup at all (a commit with no checks).
            let no_rollup = r#"{"data":{"repository":{"pullRequest":{"commits":{"nodes":[{"commit":{"oid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","statusCheckRollup":null}}]}}}}}"#;
            assert_eq!(parse_check_run_events(no_rollup), None);
            // No head oid: the answer can't be pinned to a head, so it can't be used.
            let no_oid = r#"{"data":{"repository":{"pullRequest":{"commits":{"nodes":[{"commit":{"statusCheckRollup":{"contexts":{"totalCount":0,"nodes":[]}}}}]}}}}}"#;
            assert_eq!(parse_check_run_events(no_oid), None);
            let with_oid = no_oid.replace(
                r#"{"commit":{"#,
                r#"{"commit":{"oid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","#,
            );
            assert_eq!(
                parse_check_run_events(&with_oid),
                Some(pinned(HEAD_A, Vec::new())),
                "the no-oid control differs only by the oid"
            );
        }

        #[test]
        fn the_event_query_is_single_pr_and_selects_the_join_key() {
            let q = check_run_events_query("o", "r", 412);
            assert!(q.contains(r#"repository(owner:"o", name:"r")"#), "{q}");
            assert!(q.contains("pullRequest(number:412)"), "{q}");
            for field in [
                "oid statusCheckRollup",
                "totalCount",
                "startedAt",
                "event",
                "workflow{ name }",
            ] {
                assert!(q.contains(field), "{field} missing from: {q}");
            }
            // gh rejects an unbalanced query at parse time, and the substring
            // asserts above cannot see a missing brace — balance is the contract.
            assert_eq!(
                q.matches('{').count(),
                q.matches('}').count(),
                "unbalanced braces in: {q}"
            );
        }

        /// The list icon's and poll's red-row confirm: the precomputed enum is
        /// re-derived through the same collapse kernel as the panel, behind the gate.
        mod red_rows {
            use super::super::super::{
                apply_red_verdict, check_run_events_of, confirm_red_rollup, derive_rollup_state,
                drop_superseded_relics, github_rollup_state, needs_red_confirm,
                parse_red_rollup_contexts, red_rollup_confirm_query, rollup_node_check,
                rollup_state_to_ci, PrPollInfo, RedVerdict,
            };
            use super::{HEAD_A, HEAD_B, T1, T2, T3};
            use serde_json::{json, Value};

            /// A CheckRun context node as the confirm query selects it; `wf` is
            /// `(workflow, event)`, `None` for a third-party app's run.
            fn cr(
                name: &str,
                wf: Option<(&str, &str)>,
                started: Option<&str>,
                status: &str,
                conclusion: Option<&str>,
            ) -> Value {
                json!({
                    "__typename": "CheckRun",
                    "name": name,
                    "startedAt": started,
                    "status": status,
                    "conclusion": conclusion,
                    "checkSuite": {
                        "workflowRun": wf.map(|(w, e)| json!({"event": e, "workflow": {"name": w}}))
                    },
                })
            }

            fn done(name: &str, started: &str, conclusion: &str) -> Value {
                cr(
                    name,
                    Some(("ci", "pull_request")),
                    Some(started),
                    "COMPLETED",
                    Some(conclusion),
                )
            }

            fn sc(context: &str, state: &str) -> Value {
                json!({"__typename": "StatusContext", "context": context, "state": state})
            }

            /// One `p{n}` alias of a confirm answer for head A.
            fn alias(state: &str, total: u64, nodes: Vec<Value>) -> Value {
                json!({"commits": {"nodes": [{"commit": {
                    "oid": HEAD_A,
                    "statusCheckRollup": {"state": state, "contexts": {
                        "totalCount": total, "nodes": nodes,
                    }},
                }}]}})
            }

            fn full(state: &str, nodes: Vec<Value>) -> Value {
                let total = nodes.len() as u64;
                alias(state, total, nodes)
            }

            fn outcome(precomputed: &str, answer: &Value) -> RedVerdict {
                confirm_red_rollup(precomputed, HEAD_A, parse_red_rollup_contexts(answer))
            }

            /// The enum the row ends up showing: both refusals keep `precomputed`.
            fn verdict(precomputed: &str, answer: &Value) -> String {
                match outcome(precomputed, answer) {
                    RedVerdict::Confirmed(state) => state,
                    RedVerdict::Kept | RedVerdict::Unobserved => precomputed.to_string(),
                }
            }

            #[test]
            fn only_red_enums_are_confirm_candidates() {
                for red in ["FAILURE", "failure", " FAILURE "] {
                    assert!(needs_red_confirm(Some(red)), "{red}");
                }
                for healthy in ["SUCCESS", "PENDING", "EXPECTED", "", "SOMETHING_NEW"] {
                    assert!(!needs_red_confirm(Some(healthy)), "{healthy}");
                }
                assert!(!needs_red_confirm(None));
                // ERROR stays red on the row but is never fetched: no derive yields it.
                for error in ["ERROR", "error", " ERROR "] {
                    assert_eq!(rollup_state_to_ci(Some(error)), "failing");
                    assert!(!needs_red_confirm(Some(error)), "{error}");
                }
            }

            #[test]
            fn a_superseded_failure_with_a_newer_pass_reads_passing() {
                let answer = full(
                    "FAILURE",
                    vec![
                        done("fragment", T1, "FAILURE"),
                        done("fragment", T2, "CANCELLED"),
                        done("fragment", T3, "SUCCESS"),
                        done("build", T1, "SUCCESS"),
                        cr(
                            "Cloudflare Pages",
                            None,
                            Some(T2),
                            "COMPLETED",
                            Some("SUCCESS"),
                        ),
                        sc("CodeRabbit", "SUCCESS"),
                    ],
                );
                let confirmed = verdict("FAILURE", &answer);
                assert_eq!(confirmed, "SUCCESS");
                assert_eq!(rollup_state_to_ci(Some(&confirmed)), "passing");
            }

            #[test]
            fn a_failing_latest_run_stays_failing() {
                let answer = full(
                    "FAILURE",
                    vec![
                        done("fragment", T1, "CANCELLED"),
                        done("fragment", T2, "SUCCESS"),
                        done("appimage", T2, "FAILURE"),
                    ],
                );
                assert_eq!(verdict("FAILURE", &answer), "FAILURE");
            }

            #[test]
            fn failure_outranks_pending_until_the_failure_is_superseded() {
                let rerun_in_flight = full(
                    "FAILURE",
                    vec![
                        done("fragment", T1, "FAILURE"),
                        cr(
                            "fragment",
                            Some(("ci", "pull_request")),
                            Some(T2),
                            "IN_PROGRESS",
                            None,
                        ),
                        done("build", T1, "SUCCESS"),
                    ],
                );
                assert_eq!(verdict("FAILURE", &rerun_in_flight), "PENDING");

                let still_failing = full(
                    "FAILURE",
                    vec![
                        done("build", T1, "FAILURE"),
                        cr(
                            "lint",
                            Some(("ci", "pull_request")),
                            Some(T2),
                            "IN_PROGRESS",
                            None,
                        ),
                    ],
                );
                assert_eq!(verdict("FAILURE", &still_failing), "FAILURE");
            }

            #[test]
            fn a_cancelled_latest_run_reads_cancelled() {
                let answer = full(
                    "FAILURE",
                    vec![
                        done("fragment", T1, "SUCCESS"),
                        done("fragment", T2, "CANCELLED"),
                    ],
                );
                let confirmed = verdict("FAILURE", &answer);
                assert_eq!(confirmed, "CANCELLED");
                assert_eq!(rollup_state_to_ci(Some(&confirmed)), "neutral");
            }

            #[test]
            fn a_cancelled_only_head_confirms_cancelled_not_failed() {
                // GitHub's enum folds every cancelled job into FAILURE; the contexts
                // show no genuine failure, so the row leaves red for neutral.
                let answer = full(
                    "FAILURE",
                    vec![
                        done("build", T1, "CANCELLED"),
                        done("lint", T1, "CANCELLED"),
                        done("docs", T1, "SKIPPED"),
                    ],
                );
                assert_eq!(
                    outcome("FAILURE", &answer),
                    RedVerdict::Confirmed("CANCELLED".into())
                );
                assert_eq!(rollup_state_to_ci(Some("CANCELLED")), "neutral");
                // With a success beside it, still cancelled.
                let with_pass = full(
                    "FAILURE",
                    vec![done("build", T1, "CANCELLED"), done("lint", T1, "SUCCESS")],
                );
                assert_eq!(verdict("FAILURE", &with_pass), "CANCELLED");
            }

            #[test]
            fn a_genuine_failure_or_running_job_outranks_cancelled() {
                let failed = full(
                    "FAILURE",
                    vec![done("build", T1, "CANCELLED"), done("lint", T1, "FAILURE")],
                );
                assert_eq!(verdict("FAILURE", &failed), "FAILURE");
                // A fresh attempt in flight beside the cancelled job reads pending.
                let running = full(
                    "FAILURE",
                    vec![
                        done("build", T1, "CANCELLED"),
                        cr(
                            "lint",
                            Some(("ci", "pull_request")),
                            Some(T2),
                            "IN_PROGRESS",
                            None,
                        ),
                    ],
                );
                assert_eq!(verdict("FAILURE", &running), "PENDING");
            }

            #[test]
            fn an_undated_relic_is_never_keyed() {
                // Cancelled before it started: no start, so the collapse keeps it, and
                // only a same-named run starting at or after its completion retires it.
                let relic =
                    |wf: &str, completed: Option<&str>| relic_on(wf, "pull_request", completed);
                let answer =
                    |row: Value| full("FAILURE", vec![row, done("fragment", T2, "SUCCESS")]);
                assert_eq!(
                    rollup_node_check(&cr("x", None, None, "QUEUED", None)).started_at,
                    None
                );
                // The later run passed: GitHub's enum still counts the relic (the gate
                // matches FAILURE over the raw set), but the verdict reads green.
                assert_eq!(
                    outcome("FAILURE", &answer(relic("ci", Some(T1)))),
                    RedVerdict::Confirmed("SUCCESS".into()),
                    "the poll lands SUCCESS too, so a passed notification can fire"
                );
                assert_eq!(
                    verdict("FAILURE", &answer(relic("ci", Some(T2)))),
                    "SUCCESS"
                );
                // No later start: the cancellation is the newest attempt.
                assert_eq!(
                    verdict("FAILURE", &answer(relic("ci", Some(T3)))),
                    "CANCELLED"
                );
                // Another workflow's same-named job retires nothing.
                assert_eq!(
                    verdict("FAILURE", &answer(relic("release", Some(T1)))),
                    "CANCELLED"
                );
                // No real completion to compare: the relic stays.
                for completed in [None, Some("0001-01-01T00:00:00Z")] {
                    assert_eq!(
                        verdict("FAILURE", &answer(relic("ci", completed))),
                        "CANCELLED",
                        "{completed:?}"
                    );
                }
                // completedAt is read for CheckRuns only.
                let mut status = sc("ci", "SUCCESS");
                status["completedAt"] = json!(T1);
                assert_eq!(rollup_node_check(&status).completed_at, None);
            }

            /// A `fragment` run of workflow `wf` on `event`, cancelled before it started.
            fn relic_on(wf: &str, event: &str, completed: Option<&str>) -> Value {
                let mut row = cr(
                    "fragment",
                    Some((wf, event)),
                    None,
                    "COMPLETED",
                    Some("CANCELLED"),
                );
                row["completedAt"] = json!(completed);
                row
            }

            #[test]
            fn a_relic_is_retired_only_by_a_later_run_of_its_own_event() {
                // `done` runs on pull_request: the push relic is an independent run.
                let later = || done("fragment", T2, "SUCCESS");
                let cross = full("FAILURE", vec![relic_on("ci", "push", Some(T1)), later()]);
                assert_eq!(verdict("FAILURE", &cross), "CANCELLED");
                let same = full(
                    "FAILURE",
                    vec![relic_on("ci", "pull_request", Some(T1)), later()],
                );
                assert_eq!(verdict("FAILURE", &same), "SUCCESS");
                // Two undated relics under one (name, workflow) disagree on the event,
                // so neither resolves and both stay.
                let ambiguous = full(
                    "FAILURE",
                    vec![
                        relic_on("ci", "push", Some(T1)),
                        relic_on("ci", "pull_request", Some(T1)),
                        later(),
                    ],
                );
                assert_eq!(verdict("FAILURE", &ambiguous), "CANCELLED");
                // A relic with no workflow run has no event to resolve.
                let mut unrun = cr("fragment", None, None, "COMPLETED", Some("CANCELLED"));
                unrun["completedAt"] = json!(T1);
                let no_event = full("FAILURE", vec![unrun, later()]);
                assert_eq!(verdict("FAILURE", &no_event), "CANCELLED");
            }

            #[test]
            fn no_events_keep_every_relic() {
                let nodes = vec![
                    relic_on("ci", "pull_request", Some(T1)),
                    done("fragment", T2, "SUCCESS"),
                ];
                let checks = || nodes.iter().map(rollup_node_check).collect::<Vec<_>>();
                assert_eq!(drop_superseded_relics(checks(), &[]).len(), 2);
                // Control: the same rows with their events retire the relic.
                let events = check_run_events_of(&nodes);
                assert_eq!(drop_superseded_relics(checks(), &events).len(), 1);
            }

            #[test]
            fn a_third_party_app_run_is_never_keyed() {
                // No workflow run → no (name, workflow, event) key: both rows count.
                let answer = full(
                    "FAILURE",
                    vec![
                        cr(
                            "Cloudflare Pages",
                            None,
                            Some(T1),
                            "COMPLETED",
                            Some("FAILURE"),
                        ),
                        cr(
                            "Cloudflare Pages",
                            None,
                            Some(T2),
                            "COMPLETED",
                            Some("SUCCESS"),
                        ),
                    ],
                );
                assert_eq!(verdict("FAILURE", &answer), "FAILURE");
            }

            #[test]
            fn status_contexts_are_kept_and_still_counted() {
                // A status-only head: an ERROR folds into GitHub's FAILURE.
                let errored = full(
                    "FAILURE",
                    vec![sc("ci/prow", "ERROR"), sc("lint", "SUCCESS")],
                );
                assert_eq!(verdict("FAILURE", &errored), "FAILURE");
                // Two statuses under one context are never collapsed into one.
                let twins = full("FAILURE", vec![sc("ci", "FAILURE"), sc("ci", "SUCCESS")]);
                assert_eq!(verdict("FAILURE", &twins), "FAILURE");
                assert_eq!(rollup_node_check(&sc("ci", "SUCCESS")).started_at, None);
                // Check runs collapse clean; the statuses beside them still decide.
                let superseded = || {
                    vec![
                        done("fragment", T1, "FAILURE"),
                        done("fragment", T2, "SUCCESS"),
                    ]
                };
                let mut failing = superseded();
                failing.push(sc("CodeRabbit", "FAILURE"));
                assert_eq!(verdict("FAILURE", &full("FAILURE", failing)), "FAILURE");
                let mut pending = superseded();
                pending.push(sc("CodeRabbit", "PENDING"));
                assert_eq!(verdict("FAILURE", &full("FAILURE", pending)), "PENDING");
            }

            /// The superseded-failure shape that confirms to SUCCESS when whole.
            fn fixable() -> Vec<Value> {
                vec![
                    done("fragment", T1, "FAILURE"),
                    done("fragment", T2, "SUCCESS"),
                ]
            }

            #[test]
            fn a_partial_page_keeps_the_precomputed_enum() {
                assert_eq!(verdict("FAILURE", &full("FAILURE", fixable())), "SUCCESS");
                let mut hundred = fixable();
                hundred.resize(100, done("build", T1, "SUCCESS"));
                assert_eq!(
                    verdict("FAILURE", &alias("FAILURE", 100, hundred.clone())),
                    "SUCCESS"
                );
                assert_eq!(
                    outcome("FAILURE", &alias("FAILURE", 150, hundred)),
                    RedVerdict::Kept
                );
            }

            #[test]
            fn a_model_mismatch_keeps_the_precomputed_enum() {
                // GitHub says FAILURE over rows the model reads as passing.
                // Every refusal here repeats on every poll of this head: Kept.
                let passing = full("FAILURE", vec![done("build", T1, "SUCCESS")]);
                assert_eq!(outcome("FAILURE", &passing), RedVerdict::Kept);
                // A conclusion or typename the model doesn't know.
                let mut stale = fixable();
                stale.push(done("lint", T1, "STALE"));
                assert_eq!(
                    outcome("FAILURE", &full("FAILURE", stale)),
                    RedVerdict::Kept
                );
                let mut unknown = fixable();
                unknown.push(json!({"__typename": "SomethingNew"}));
                assert_eq!(
                    outcome("FAILURE", &full("FAILURE", unknown)),
                    RedVerdict::Kept
                );
                // GitHub's rollup never reads ERROR where the model reads FAILURE.
                assert_eq!(
                    outcome("ERROR", &full("ERROR", fixable())),
                    RedVerdict::Kept
                );
            }

            #[test]
            fn empty_contexts_keep_the_precomputed_enum() {
                assert_eq!(
                    outcome("FAILURE", &full("FAILURE", Vec::new())),
                    RedVerdict::Kept
                );
            }

            #[test]
            fn a_missing_or_foreign_answer_is_unobserved() {
                // Failed fetch, null alias, no rollup.
                assert_eq!(
                    confirm_red_rollup("FAILURE", HEAD_A, None),
                    RedVerdict::Unobserved
                );
                assert_eq!(outcome("FAILURE", &Value::Null), RedVerdict::Unobserved);
                let no_rollup = json!({"commits": {"nodes": [{"commit": {
                    "oid": HEAD_A, "statusCheckRollup": null,
                }}]}});
                assert_eq!(outcome("FAILURE", &no_rollup), RedVerdict::Unobserved);
                // Another head than the row's (a push raced the two reads), or a row
                // with no head to pin.
                let answer = full("FAILURE", fixable());
                let contexts = || parse_red_rollup_contexts(&answer);
                assert_eq!(
                    confirm_red_rollup("FAILURE", HEAD_B, contexts()),
                    RedVerdict::Unobserved
                );
                assert_eq!(
                    confirm_red_rollup("FAILURE", "", contexts()),
                    RedVerdict::Unobserved
                );
                // The answer's own enum moved on since the row was read.
                let moved = full("PENDING", fixable());
                assert_eq!(outcome("FAILURE", &moved), RedVerdict::Unobserved);
                // Control: the same answer pinned to the row's head confirms.
                assert_eq!(
                    confirm_red_rollup("FAILURE", HEAD_A, contexts()),
                    RedVerdict::Confirmed("SUCCESS".into())
                );
            }

            #[test]
            fn only_an_unobserved_confirm_flags_the_poll_row() {
                let row = || PrPollInfo {
                    number: 400,
                    title: String::new(),
                    url: String::new(),
                    state: "OPEN".into(),
                    is_draft: false,
                    author: String::new(),
                    review_decision: String::new(),
                    checks_state: "FAILURE".into(),
                    checks_unconfirmed: false,
                    head_sha: HEAD_A.into(),
                    comment_count: 0,
                    last_comment_author: String::new(),
                    review_count: 0,
                    last_review_author: String::new(),
                    last_review_id: String::new(),
                    review_requests: Vec::new(),
                    head_ref_name: String::new(),
                    base_ref_name: String::new(),
                    created_at: String::new(),
                };
                let applied = |verdict| {
                    let mut pr = row();
                    apply_red_verdict(&mut pr, verdict);
                    (pr.checks_state, pr.checks_unconfirmed)
                };
                assert_eq!(
                    applied(RedVerdict::Confirmed("SUCCESS".into())),
                    ("SUCCESS".into(), false)
                );
                assert_eq!(applied(RedVerdict::Kept), ("FAILURE".into(), false));
                assert_eq!(applied(RedVerdict::Unobserved), ("FAILURE".into(), true));
            }

            #[test]
            fn a_cancelled_only_poll_row_lands_confirmed_cancelled() {
                // The poller notifies on SUCCESS/FAILURE only, so a confirmed
                // CANCELLED fires no "Checks failed".
                let answer = full(
                    "FAILURE",
                    vec![
                        done("build", T1, "CANCELLED"),
                        done("lint", T1, "CANCELLED"),
                    ],
                );
                let mut pr = PrPollInfo {
                    number: 400,
                    title: String::new(),
                    url: String::new(),
                    state: "OPEN".into(),
                    is_draft: false,
                    author: String::new(),
                    review_decision: String::new(),
                    checks_state: "FAILURE".into(),
                    checks_unconfirmed: false,
                    head_sha: HEAD_A.into(),
                    comment_count: 0,
                    last_comment_author: String::new(),
                    review_count: 0,
                    last_review_author: String::new(),
                    last_review_id: String::new(),
                    review_requests: Vec::new(),
                    head_ref_name: String::new(),
                    base_ref_name: String::new(),
                    created_at: String::new(),
                };
                let verdict = outcome(&pr.checks_state, &answer);
                apply_red_verdict(&mut pr, verdict);
                assert_eq!(pr.checks_state, "CANCELLED");
                assert!(!pr.checks_unconfirmed, "a confirmed terminal, never held");
            }

            #[test]
            fn derives_github_rollup_classes() {
                let checks_of =
                    |nodes: Vec<Value>| -> Vec<_> { nodes.iter().map(rollup_node_check).collect() };
                let derive = |nodes: Vec<Value>| derive_rollup_state(&checks_of(nodes));
                let github = |nodes: Vec<Value>| github_rollup_state(&checks_of(nodes));
                assert_eq!(derive(Vec::new()), None);
                for (conclusion, want) in [
                    ("SUCCESS", "SUCCESS"),
                    ("NEUTRAL", "SUCCESS"),
                    ("SKIPPED", "SUCCESS"),
                    ("FAILURE", "FAILURE"),
                    ("TIMED_OUT", "FAILURE"),
                    ("CANCELLED", "CANCELLED"),
                    ("ACTION_REQUIRED", "FAILURE"),
                    ("STARTUP_FAILURE", "FAILURE"),
                ] {
                    assert_eq!(
                        derive(vec![done("a", T1, conclusion)]),
                        Some(want),
                        "{conclusion}"
                    );
                }
                // GitHub's own enum, the confirm gate's model, folds cancelled into
                // FAILURE above pending; the verdict ranks it below pending.
                let cancelled = || done("a", T1, "CANCELLED");
                let running = || cr("b", None, None, "IN_PROGRESS", None);
                assert_eq!(github(vec![cancelled()]), Some("FAILURE"));
                assert_eq!(github(vec![cancelled(), running()]), Some("FAILURE"));
                assert_eq!(derive(vec![cancelled(), running()]), Some("PENDING"));
                assert_eq!(
                    derive(vec![cancelled(), done("b", T1, "FAILURE")]),
                    Some("FAILURE")
                );
                assert_eq!(
                    derive(vec![cancelled(), done("b", T1, "SUCCESS")]),
                    Some("CANCELLED")
                );
                assert_eq!(
                    derive(vec![cancelled(), sc("c", "EXPECTED")]),
                    Some("EXPECTED")
                );
                for status in ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"] {
                    let row = cr("a", None, None, status, None);
                    assert_eq!(derive(vec![row]), Some("PENDING"), "{status}");
                }
                for (state, want) in [
                    ("SUCCESS", "SUCCESS"),
                    ("PENDING", "PENDING"),
                    ("EXPECTED", "EXPECTED"),
                    ("FAILURE", "FAILURE"),
                    ("ERROR", "FAILURE"),
                ] {
                    assert_eq!(derive(vec![sc("c", state)]), Some(want), "{state}");
                }
                assert_eq!(
                    derive(vec![sc("c", "PENDING"), done("a", T1, "SUCCESS")]),
                    Some("PENDING")
                );
                assert_eq!(
                    derive(vec![sc("c", "PENDING"), sc("d", "ERROR")]),
                    Some("FAILURE")
                );
                assert_eq!(derive(vec![cr("a", None, None, "", None)]), None);
            }

            #[test]
            fn the_confirm_query_aliases_each_pr_and_selects_the_model_inputs() {
                let q = red_rollup_confirm_query(&[400, 401]);
                assert!(q.starts_with("query($owner:String!,$name:String!)"), "{q}");
                assert!(q.contains("p400: pullRequest(number:400)"), "{q}");
                assert!(q.contains("p401: pullRequest(number:401)"), "{q}");
                for field in [
                    "oid statusCheckRollup{ state contexts(first:100){ totalCount",
                    "__typename",
                    "... on CheckRun{ name startedAt status conclusion completedAt",
                    "workflowRun{ event workflow{ name } }",
                    "... on StatusContext{ state context }",
                ] {
                    assert!(q.contains(field), "{field} missing from: {q}");
                }
                // The substring asserts can't see a dropped brace; gh rejects one.
                assert_eq!(
                    q.matches('{').count(),
                    q.matches('}').count(),
                    "unbalanced braces in: {q}"
                );
            }
        }
    }

    #[test]
    fn rest_review_null_submitted_at_deserializes_to_empty_date() {
        // GitHub REST spells a PENDING review's submit time as literal JSON null;
        // `submitted_at: Option<String>` must accept it (a plain String field would
        // fail the whole paginated deserialization) and map to an empty date.
        let r: GhPrRestReview = serde_json::from_value(serde_json::json!({
            "node_id": "PRR_1",
            "user": {"login": "alice"},
            "state": "PENDING",
            "body": "",
            "submitted_at": null,
        }))
        .expect("null submitted_at must deserialize");
        assert_eq!(r.submitted_at, None);
        assert_eq!(rest_review_to_out(r).date, "");

        // A submitted review's real timestamp still passes straight through.
        let r2: GhPrRestReview = serde_json::from_value(serde_json::json!({
            "node_id": "PRR_2",
            "user": {"login": "bob"},
            "state": "APPROVED",
            "body": "lgtm",
            "submitted_at": "2026-07-18T12:34:56Z",
        }))
        .expect("real submitted_at must deserialize");
        assert_eq!(rest_review_to_out(r2).date, "2026-07-18T12:34:56Z");
    }

    #[test]
    fn graphql_review_null_submitted_at_deserializes_to_empty_date() {
        // gh ≥2.94 spells a PENDING review's submit time as literal JSON null; a
        // plain String field would fail the whole `gh pr view` document, so the PR
        // wouldn't load at all. Mirrors the reviews arm's mapping expression.
        let mapped = |r: RawReview| real_time_or_empty(r.submitted_at.unwrap_or_default());

        let pending: RawReview = serde_json::from_value(serde_json::json!({
            "id": "PRR_1",
            "author": {"login": "alice"},
            "state": "PENDING",
            "body": "",
            "submittedAt": null,
        }))
        .expect("null submittedAt must deserialize");
        assert_eq!(pending.submitted_at, None);
        assert_eq!(mapped(pending), "");

        // An absent key is the case `#[serde(default)]` already covered.
        let absent: RawReview = serde_json::from_value(serde_json::json!({
            "id": "PRR_2",
            "author": {"login": "bob"},
            "state": "PENDING",
            "body": "",
        }))
        .expect("absent submittedAt must deserialize");
        assert_eq!(absent.submitted_at, None);
        assert_eq!(mapped(absent), "");

        // Older gh spelled the same null as Go's zero value; it still clears.
        let sentinel: RawReview = serde_json::from_value(serde_json::json!({
            "id": "PRR_3",
            "state": "PENDING",
            "submittedAt": "0001-01-01T00:00:00Z",
        }))
        .expect("Go-zero submittedAt must deserialize");
        assert_eq!(
            sentinel.submitted_at.as_deref(),
            Some("0001-01-01T00:00:00Z")
        );
        assert_eq!(mapped(sentinel), "");

        // A submitted review's real timestamp passes straight through.
        let submitted: RawReview = serde_json::from_value(serde_json::json!({
            "id": "PRR_4",
            "author": {"login": "carol"},
            "state": "APPROVED",
            "body": "lgtm",
            "submittedAt": "2026-07-18T12:34:56Z",
        }))
        .expect("real submittedAt must deserialize");
        assert_eq!(mapped(submitted), "2026-07-18T12:34:56Z");
    }

    #[test]
    fn pr_timeline_query_selects_every_mapped_field() {
        let query = super::PR_TIMELINE_QUERY;
        let item_types: Vec<_> = query
            .split_once("itemTypes:[")
            .unwrap()
            .1
            .split_once(']')
            .unwrap()
            .0
            .split(',')
            .map(str::trim)
            .collect();
        assert_eq!(item_types.len(), 19);
        for item_type in [
            "HEAD_REF_FORCE_PUSHED_EVENT",
            "LABELED_EVENT",
            "UNLABELED_EVENT",
            "REVIEW_REQUESTED_EVENT",
            "READY_FOR_REVIEW_EVENT",
            "CONVERT_TO_DRAFT_EVENT",
            "CLOSED_EVENT",
            "REOPENED_EVENT",
            "MERGED_EVENT",
            "RENAMED_TITLE_EVENT",
            "ASSIGNED_EVENT",
            "UNASSIGNED_EVENT",
            "CROSS_REFERENCED_EVENT",
            "CONNECTED_EVENT",
            "DISCONNECTED_EVENT",
            "MILESTONED_EVENT",
            "DEMILESTONED_EVENT",
            "LOCKED_EVENT",
            "UNLOCKED_EVENT",
        ] {
            assert!(
                item_types.contains(&item_type),
                "itemTypes missing {item_type}"
            );
        }
        assert!(query.contains("timelineItems(last:100,"));

        // Pin each fragment: fields omitted by GraphQL become blank mapper values.
        let actor = "actor{login avatarUrl(size: 48) __typename}";
        let assignee = " assignee{ __typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Organization{login} }";
        let entity = "{ __typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}} }";
        let cross_reference = format!(" willCloseTarget source{entity}");
        let linked = format!(" source{entity} subject{entity}");
        for (typename, fields) in [
            ("AssignedEvent", assignee),
            ("UnassignedEvent", assignee),
            ("CrossReferencedEvent", cross_reference.as_str()),
            ("ConnectedEvent", linked.as_str()),
            ("DisconnectedEvent", linked.as_str()),
            ("MilestonedEvent", " milestoneTitle"),
            ("DemilestonedEvent", " milestoneTitle"),
            ("LockedEvent", " lockReason"),
            ("UnlockedEvent", ""),
        ] {
            let fragment = format!("... on {typename}{{ {actor} createdAt{fields} }}");
            assert!(query.contains(&fragment), "incomplete {typename} selection");
        }
        assert_eq!(
            query.matches('{').count(),
            query.matches('}').count(),
            "PR timeline query must have balanced braces"
        );
    }

    #[test]
    fn map_timeline_node_classifies_typenames() {
        let node = |v: serde_json::Value| map_timeline_node(&v);

        // Force-push → before/after oids + actor + date.
        match node(serde_json::json!({
            "__typename": "HeadRefForcePushedEvent",
            "actor": {"login": "alice", "avatarUrl": "https://a/alice.png", "__typename": "User"},
            "createdAt": "2026-05-12T12:01:23Z",
            "beforeCommit": {"oid": "aaa"},
            "afterCommit": {"oid": "bbb"},
        })) {
            Some(ForgeTimelineEventOut::ForcePushed {
                before,
                after,
                actor,
                date,
            }) => {
                assert_eq!((before, after), ("aaa".into(), "bbb".into()));
                // The login fills BOTH id and label (GitHub identifies users by login).
                assert_eq!((actor.id, actor.label), ("alice".into(), "alice".into()));
                assert_eq!(actor.avatar_url, "https://a/alice.png");
                assert!(!actor.is_bot);
                assert_eq!(date, "2026-05-12T12:01:23Z");
            }
            other => panic!("expected ForcePushed, got {:?}", other.is_some()),
        }

        // A GitHub App actor (`__typename: "Bot"`) is flagged as a bot.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "LabeledEvent",
                "actor": {"login": "dependabot", "avatarUrl": "u", "__typename": "Bot"},
                "createdAt": "d", "label": {"name": "deps", "color": "ededed"},
            })),
            Some(ForgeTimelineEventOut::Labeled { actor, .. }) if actor.is_bot
        ));

        // LABELED_EVENT → added = true; UNLABELED_EVENT → added = false.
        match node(serde_json::json!({
            "__typename": "LabeledEvent",
            "actor": {"login": "bot"},
            "createdAt": "d",
            "label": {"name": "bug", "color": "d73a4a"},
        })) {
            Some(ForgeTimelineEventOut::Labeled {
                label,
                color,
                added,
                ..
            }) => {
                assert_eq!((label, color, added), ("bug".into(), "d73a4a".into(), true));
            }
            _ => panic!("expected Labeled"),
        }
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "UnlabeledEvent",
                "actor": {"login": "bot"}, "createdAt": "d",
                "label": {"name": "bug", "color": "d73a4a"},
            })),
            Some(ForgeTimelineEventOut::Labeled { added: false, .. })
        ));

        // Review request: User login and Team slug both land in `reviewer`.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "ReviewRequestedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "requestedReviewer": {"__typename": "User", "login": "carol"},
            })),
            Some(ForgeTimelineEventOut::ReviewRequested { reviewer, .. }) if reviewer == "carol"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "ReviewRequestedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "requestedReviewer": {"__typename": "Team", "slug": "reviewers"},
            })),
            Some(ForgeTimelineEventOut::ReviewRequested { reviewer, .. }) if reviewer == "reviewers"
        ));
        // A null requestedReviewer (deleted entity) → empty reviewer, still classified.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "ReviewRequestedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "requestedReviewer": serde_json::Value::Null,
            })),
            Some(ForgeTimelineEventOut::ReviewRequested { reviewer, .. }) if reviewer.is_empty()
        ));

        // Merged with a commit oid; a ghost/null actor defaults to an empty ref.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "MergedEvent", "actor": serde_json::Value::Null, "createdAt": "d",
                "commit": {"oid": "deadbeef"},
            })),
            Some(ForgeTimelineEventOut::Merged { actor, commit_oid: Some(oid), .. })
                if actor.label.is_empty() && actor.avatar_url.is_empty() && oid == "deadbeef"
        ));

        // Rename carries both titles.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "RenamedTitleEvent", "actor": {"login": "a"}, "createdAt": "d",
                "previousTitle": "old", "currentTitle": "new",
            })),
            Some(ForgeTimelineEventOut::Renamed { previous, current, .. })
                if previous == "old" && current == "new"
        ));

        // Close: GraphQL's uppercase stateReason lands lowercased; a PR close (no
        // stateReason at all) leaves it empty.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "ClosedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "stateReason": "NOT_PLANNED",
            })),
            Some(ForgeTimelineEventOut::Closed { state_reason, .. })
                if state_reason == "not_planned"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "ClosedEvent", "actor": {"login": "a"}, "createdAt": "d",
            })),
            Some(ForgeTimelineEventOut::Closed { state_reason, .. }) if state_reason.is_empty()
        ));

        // Assign / unassign — the paired variant flips `added`.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "AssignedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "assignee": {"login": "carol"},
            })),
            Some(ForgeTimelineEventOut::Assigned { assignee, added: true, .. })
                if assignee == "carol"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "UnassignedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "assignee": {"login": "carol"},
            })),
            Some(ForgeTimelineEventOut::Assigned { added: false, .. })
        ));

        // Milestone / demilestone.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "MilestonedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "milestoneTitle": "v1.0",
            })),
            Some(ForgeTimelineEventOut::Milestoned { milestone, added: true, .. })
                if milestone == "v1.0"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "DemilestonedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "milestoneTitle": "v1.0",
            })),
            Some(ForgeTimelineEventOut::Milestoned { added: false, .. })
        ));

        // Cross-reference: the source's __typename maps to the neutral kind, and the
        // referring repo travels with it.
        match node(serde_json::json!({
            "__typename": "CrossReferencedEvent", "actor": {"login": "a"}, "createdAt": "d",
            "willCloseTarget": true,
            "source": {"__typename": "PullRequest", "number": 42, "title": "Fix it",
                       "repository": {"nameWithOwner": "octocat/other"}},
        })) {
            Some(ForgeTimelineEventOut::CrossReferenced {
                source_kind,
                source_number,
                source_title,
                source_repo,
                will_close,
                ..
            }) => {
                assert_eq!((source_kind.as_str(), source_number), ("pr", 42));
                assert_eq!(source_title, "Fix it");
                assert_eq!(source_repo, "octocat/other");
                assert!(will_close);
            }
            _ => panic!("expected CrossReferenced"),
        }
        // An Issue source, no willCloseTarget, and no repository selected → "issue",
        // false, and an empty repo (never a guessed one).
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "CrossReferencedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "source": {"__typename": "Issue", "number": 7, "title": "t"},
            })),
            Some(ForgeTimelineEventOut::CrossReferenced {
                source_kind, source_repo, will_close: false, ..
            }) if source_kind == "issue" && source_repo.is_empty()
        ));

        // Connected: `subject` is the LINKED entity and wins; `source` is the issue
        // the event sits on and is only the fallback.
        match node(serde_json::json!({
            "__typename": "ConnectedEvent", "actor": {"login": "a"}, "createdAt": "d",
            "source": {"__typename": "Issue", "number": 7, "title": "the issue",
                       "repository": {"nameWithOwner": "octocat/self"}},
            "subject": {"__typename": "PullRequest", "number": 9, "title": "the pr",
                        "repository": {"nameWithOwner": "octocat/other"}},
        })) {
            Some(ForgeTimelineEventOut::Connected {
                source_kind,
                source_number,
                source_repo,
                added,
                ..
            }) => {
                assert_eq!((source_kind.as_str(), source_number), ("pr", 9));
                assert_eq!(source_repo, "octocat/other");
                assert!(added);
            }
            _ => panic!("expected Connected"),
        }
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "DisconnectedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "source": {"__typename": "Issue", "number": 7, "title": "the issue"},
            })),
            Some(ForgeTimelineEventOut::Connected {
                source_number: 7,
                added: false,
                ..
            })
        ));

        // Pin / unpin, lock / unlock.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "PinnedEvent", "actor": {"login": "a"}, "createdAt": "d",
            })),
            Some(ForgeTimelineEventOut::Pinned { added: true, .. })
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "UnpinnedEvent", "actor": {"login": "a"}, "createdAt": "d",
            })),
            Some(ForgeTimelineEventOut::Pinned { added: false, .. })
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "LockedEvent", "actor": {"login": "a"}, "createdAt": "d",
                "lockReason": "TOO_HEATED",
            })),
            Some(ForgeTimelineEventOut::Locked { locked: true, reason, .. })
                if reason == "too_heated"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "UnlockedEvent", "actor": {"login": "a"}, "createdAt": "d",
            })),
            Some(ForgeTimelineEventOut::Locked { locked: false, reason, .. })
                if reason.is_empty()
        ));

        // Transfer + marked-as-duplicate carry the other repo / canonical entity.
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "TransferredEvent", "actor": {"login": "a"}, "createdAt": "d",
                "fromRepository": {"nameWithOwner": "octocat/old"},
            })),
            Some(ForgeTimelineEventOut::Transferred { from_repo, .. })
                if from_repo == "octocat/old"
        ));
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "MarkedAsDuplicateEvent", "actor": {"login": "a"}, "createdAt": "d",
                "canonical": {"__typename": "Issue", "number": 3,
                              "repository": {"nameWithOwner": "octocat/other"}},
            })),
            Some(ForgeTimelineEventOut::MarkedAsDuplicate {
                canonical_kind, canonical_number: 3, canonical_repo, ..
            }) if canonical_kind == "issue" && canonical_repo == "octocat/other"
        ));
        // A null canonical (deleted entity) → zeroed number + empty kind/repo, still
        // classified so the row can say "marked this as a duplicate".
        assert!(matches!(
            node(serde_json::json!({
                "__typename": "MarkedAsDuplicateEvent", "actor": {"login": "a"}, "createdAt": "d",
                "canonical": serde_json::Value::Null,
            })),
            Some(ForgeTimelineEventOut::MarkedAsDuplicate {
                canonical_kind, canonical_number: 0, canonical_repo, ..
            }) if canonical_kind.is_empty() && canonical_repo.is_empty()
        ));

        // An unrecognized/missing __typename is skipped (None), not a panic.
        assert!(node(serde_json::json!({ "__typename": "SomeOtherEvent" })).is_none());
        assert!(node(serde_json::json!({ "actor": {"login": "a"} })).is_none());
    }

    #[test]
    fn rest_pull_maps_onto_pr_info_as_open() {
        // A REST `GET /repos/{parent}/pulls?head=…&state=open` item, matching the
        // shape verified live against biomejs/biome#10965. Only the compare-panel
        // probe's fields need to survive the mapping; state is "OPEN" by construction.
        let raw: GhPrRestPull = serde_json::from_value(serde_json::json!({
            "number": 10965,
            "html_url": "https://github.com/biomejs/biome/pull/10965",
            "title": "feat: resolve globals from d.ts",
            "base": { "ref": "main" },
            "head": { "ref": "feat/resolve-globals-from-dts" },
            "draft": false,
        }))
        .expect("REST pull fixture deserializes");
        let info = rest_pull_to_pr_info(raw);
        assert_eq!(info.number, 10965);
        assert_eq!(info.url, "https://github.com/biomejs/biome/pull/10965");
        assert_eq!(info.title, "feat: resolve globals from d.ts");
        assert_eq!(info.base_ref_name, "main");
        assert_eq!(info.head_ref_name, "feat/resolve-globals-from-dts");
        assert!(!info.is_draft);
        // Open by construction → the same casing gh's `--json state` emits, so the
        // frontend's `pr.state === "OPEN"` checks fire identically on this path.
        assert_eq!(info.state, "OPEN");
    }

    #[test]
    fn rest_pull_tolerates_missing_optional_fields_and_draft() {
        // A draft PR with an absent title (tolerant serde: defaults to "").
        let raw: GhPrRestPull = serde_json::from_value(serde_json::json!({
            "number": 7,
            "html_url": "https://github.com/o/r/pull/7",
            "base": { "ref": "trunk" },
            "head": { "ref": "wip" },
            "draft": true,
        }))
        .expect("draft REST pull fixture deserializes");
        let info = rest_pull_to_pr_info(raw);
        assert_eq!(info.title, "");
        assert!(info.is_draft);
        assert_eq!(info.state, "OPEN");
    }

    #[test]
    fn upstream_create_rejects_labels_or_assignees() {
        let label = vec!["bug".to_string()];
        let assignee = vec!["octocat".to_string()];
        // Empty metadata is allowed on the upstream path.
        assert!(reject_upstream_create_metadata(&[], &[]).is_ok());
        // A non-empty label OR assignee list is rejected (pre-mutation, no push).
        for (labels, assignees) in [
            (label.as_slice(), [].as_slice()),
            ([].as_slice(), assignee.as_slice()),
            (label.as_slice(), assignee.as_slice()),
        ] {
            let err = reject_upstream_create_metadata(labels, assignees).unwrap_err();
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "expected InvalidArgument, got {err:?}"
            );
        }
    }

    #[test]
    fn escape_head_branch_path_escapes_url_reserved_characters() {
        for (branch, expected) in [
            ("feat#2", "feat%232"),
            ("100%done", "100%25done"),
            ("v%23", "v%2523"),
            ("a#b%c", "a%23b%25c"),
        ] {
            assert_eq!(escape_head_branch_path(branch), Some(expected.to_string()));
        }
    }

    #[test]
    fn escape_head_branch_path_keeps_slashes_and_plain_names() {
        for branch in ["release/1.0", "master", "feature/caf\u{e9}"] {
            assert_eq!(escape_head_branch_path(branch), Some(branch.to_string()));
        }
    }

    #[test]
    fn escape_head_branch_path_refuses_braced_names() {
        for branch in ["{branch}", "{owner}", "feat{x", "x}"] {
            assert_eq!(escape_head_branch_path(branch), None);
        }
    }

    /// A timed-out DELETE gets its own may-or-may-not sentence, with no fork note; any
    /// other failure keeps the could-not sentence. An unhedged timeout reads as a failure.
    #[test]
    fn head_delete_warning_never_calls_a_timed_out_delete_failed() {
        use crate::error::AppError;
        let hedged = crate::forge::timed_out_write(
            AppError::Timeout(120),
            "GitHub",
            crate::forge::LandedWrite::Changed,
        );
        let timed_out = "Merged #12, but GitHub didn't answer in time when deleting the remote branch \"feat\", so it may or may not have been deleted. Check the branch on GitHub. (GitHub CLI timed out after 120s.)";
        for cross in [false, true] {
            assert_eq!(
                super::head_delete_warning(12, "feat", cross, &hedged),
                timed_out
            );
        }
        let denied = AppError::Gh("HTTP 403: Resource not accessible".into());
        let could_not = "Merged #12, but the remote branch \"feat\" could not be deleted: HTTP 403: Resource not accessible";
        assert_eq!(
            super::head_delete_warning(12, "feat", false, &denied),
            could_not
        );
        assert_eq!(
            super::head_delete_warning(12, "feat", true, &denied),
            format!("{could_not} (the branch is on a fork, where you may not have permission to delete it)")
        );
        assert_eq!(
            super::head_delete_warning(12, "feat", false, &AppError::Timeout(120)),
            "Merged #12, but the remote branch \"feat\" could not be deleted: git operation timed out after 120s"
        );
    }

    /// The upstream probe's filter rides raw `-f` fields under an explicit GET, so a
    /// hostile refname can't add a query parameter and gh's `:owner`/`:repo`/`:branch`
    /// rewrite never reaches it: the endpoint path is the slug alone.
    #[test]
    fn upstream_pulls_args_keep_hostile_refnames_out_of_the_path() {
        assert_eq!(
            upstream_pulls_args("biomejs/biome", "PhoenixMputu", "feat/x"),
            [
                "api",
                "--method",
                "GET",
                "repos/biomejs/biome/pulls",
                "-f",
                "head=PhoenixMputu:feat/x",
                "-f",
                "state=open"
            ],
        );
        for head in [
            "feat&state=all",
            "a b%c",
            "branch-x",
            "repo/x",
            "owner",
            "x#y",
        ] {
            let args = upstream_pulls_args("o/r", "me", head);
            assert_eq!(args[3], "repos/o/r/pulls", "{head}");
            assert_eq!(args[5], format!("head=me:{head}"), "{head}");
            assert_eq!(args.len(), 8, "{head}");
        }
        assert_eq!(upstream_pulls_args("o/r", "ev&il", "b")[5], "head=ev&il:b");
    }

    #[test]
    fn scrape_pr_ref_reads_the_last_url_line() {
        // gh prints the new PR's URL as the last stdout line.
        let (number, url) = scrape_pr_ref("Warning: something\nhttps://github.com/o/r/pull/42\n");
        assert_eq!(number, 42);
        assert_eq!(url, "https://github.com/o/r/pull/42");
        // No URL line → number 0, empty url (create still returns Ok elsewhere).
        assert_eq!(scrape_pr_ref("no url here"), (0, String::new()));
    }

    #[test]
    fn external_items_single_comment_thread_is_one_inline() {
        let nodes = vec![serde_json::json!({
            "isResolved": false,
            "isOutdated": false,
            "path": "src/foo.rs",
            "line": 12,
            "comments": { "nodes": [
                { "author": { "login": "copilot", "__typename": "Bot" },
                  "body": "possible off-by-one", "createdAt": "2026-05-12T10:00:00Z",
                  "commit": { "oid": "abc123" } },
            ] },
        })];
        let items = external_items_from_thread_nodes(&nodes);
        assert_eq!(items.len(), 1);
        let it = &items[0];
        assert_eq!(it.kind, "inline");
        assert_eq!(it.author, "copilot");
        assert!(it.is_bot);
        assert_eq!(it.body, "possible off-by-one");
        assert_eq!(it.path, "src/foo.rs");
        assert_eq!(it.line, 12);
        assert_eq!(it.commit_sha, "abc123");
        assert_eq!(it.created_at, "2026-05-12T10:00:00Z");
        assert!(!it.is_resolved && !it.is_outdated);
    }

    #[test]
    fn external_items_opener_then_replies_are_ordered_and_inherit_thread() {
        let nodes = vec![serde_json::json!({
            "isResolved": true,
            "isOutdated": false,
            "path": "src/bar.rs",
            "line": 7,
            "comments": { "nodes": [
                { "author": { "login": "coderabbitai", "__typename": "Bot" },
                  "body": "finding", "createdAt": "t0", "commit": { "oid": "sha0" } },
                { "author": { "login": "alice", "__typename": "User" },
                  "body": "deferred by design", "createdAt": "t1",
                  "commit": { "oid": "sha1" } },
                { "author": { "login": "bob", "__typename": "User" },
                  "body": "agreed", "createdAt": "t2", "commit": { "oid": "sha2" } },
            ] },
        })];
        let items = external_items_from_thread_nodes(&nodes);
        assert_eq!(items.len(), 3);
        // Opener → inline; the two follow-ups → reply, in order.
        assert_eq!(items[0].kind, "inline");
        assert_eq!(items[1].kind, "reply");
        assert_eq!(items[2].kind, "reply");
        // Replies carry their OWN author/body/createdAt…
        assert_eq!(items[1].author, "alice");
        assert_eq!(items[1].body, "deferred by design");
        assert_eq!(items[1].created_at, "t1");
        assert_eq!(items[2].author, "bob");
        // …but INHERIT the thread's path/line/isResolved/isOutdated.
        for it in &items {
            assert_eq!(it.path, "src/bar.rs");
            assert_eq!(it.line, 7);
            assert!(it.is_resolved);
            assert!(!it.is_outdated);
        }
    }

    #[test]
    fn external_items_empty_opener_promotes_first_reply_to_inline() {
        // The opener's body is blank (a review-thread whose lead comment carried no
        // text); the first NON-EMPTY comment must be promoted to `inline`, not left
        // as an orphaned `reply` with no opener.
        let nodes = vec![serde_json::json!({
            "isResolved": false,
            "isOutdated": false,
            "path": "src/baz.rs",
            "line": 3,
            "comments": { "nodes": [
                { "author": { "login": "ghost", "__typename": "User" },
                  "body": "   ", "createdAt": "t0", "commit": { "oid": "sha0" } },
                { "author": { "login": "carol", "__typename": "User" },
                  "body": "real content", "createdAt": "t1",
                  "commit": { "oid": "sha1" } },
            ] },
        })];
        let items = external_items_from_thread_nodes(&nodes);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "inline");
        assert_eq!(items[0].author, "carol");
        assert_eq!(items[0].body, "real content");
    }

    #[test]
    fn external_items_null_line_falls_back_to_original_line() {
        // Outdated thread: `line` present but null → the `originalLine` fallback
        // must land on every item (opener and reply alike).
        let nodes = vec![serde_json::json!({
            "isResolved": false,
            "isOutdated": true,
            "path": "src/qux.rs",
            "line": serde_json::Value::Null,
            "originalLine": 42,
            "comments": { "nodes": [
                { "author": { "login": "copilot", "__typename": "Bot" },
                  "body": "opener", "createdAt": "t0", "commit": { "oid": "sha0" } },
                { "author": { "login": "dave", "__typename": "User" },
                  "body": "reply", "createdAt": "t1", "commit": { "oid": "sha1" } },
            ] },
        })];
        let items = external_items_from_thread_nodes(&nodes);
        assert_eq!(items.len(), 2);
        for it in &items {
            assert_eq!(it.line, 42);
            assert!(it.is_outdated);
        }
    }

    #[test]
    fn external_items_all_empty_thread_yields_nothing() {
        let nodes = vec![serde_json::json!({
            "isResolved": false,
            "isOutdated": false,
            "path": "src/empty.rs",
            "line": 1,
            "comments": { "nodes": [
                { "author": { "login": "x", "__typename": "User" }, "body": "",
                  "createdAt": "t0" },
                { "author": { "login": "y", "__typename": "User" }, "body": "   \n\t",
                  "createdAt": "t1" },
            ] },
        })];
        assert!(external_items_from_thread_nodes(&nodes).is_empty());
    }

    #[test]
    fn external_reviews_truncated_reads_each_connections_has_next_page() {
        let page = |more: bool| serde_json::json!({ "hasNextPage": more });
        let pr = |reviews: bool, threads: bool| {
            serde_json::json!({
                "reviews": { "pageInfo": page(reviews), "nodes": [] },
                "reviewThreads": { "pageInfo": page(threads), "nodes": [] },
                "comments": { "pageInfo": page(false), "nodes": [] },
            })
        };
        assert!(external_reviews_truncated(Some(&pr(true, false))));
        assert!(external_reviews_truncated(Some(&pr(false, true))));
        assert!(!external_reviews_truncated(Some(&pr(false, false))));

        let conversation = serde_json::json!({ "comments": { "pageInfo": page(true) } });
        assert!(external_reviews_truncated(Some(&conversation)));
        let inner = serde_json::json!({ "reviewThreads": {
            "pageInfo": page(false),
            "nodes": [
                { "comments": { "pageInfo": page(false), "nodes": [] } },
                { "comments": { "pageInfo": page(true), "nodes": [] } },
            ],
        } });
        assert!(external_reviews_truncated(Some(&inner)));
    }

    #[test]
    fn external_reviews_truncated_defaults_false_without_page_info() {
        let legacy = serde_json::json!({
            "reviews": { "nodes": [] },
            "reviewThreads": { "nodes": [{ "comments": { "nodes": [] } }] },
            "comments": { "nodes": [] },
        });
        assert!(!external_reviews_truncated(Some(&legacy)));
        assert!(!external_reviews_truncated(None));
    }

    /// Fixtures rather than a live gh: the false arm needs an org whose member
    /// policy forbids repository creation, which no test account can conjure.
    #[test]
    fn parses_publish_owners_with_orgs() {
        let body = r#"{"data":{"viewer":{"login":"theBGuy","organizations":{"nodes":[
            {"login":"acme","viewerCanCreateRepositories":true},
            {"login":"locked-co","viewerCanCreateRepositories":false}
        ]}}}}"#;
        let owners = parse_publish_owners(body).expect("parsed");
        assert_eq!(owners.viewer, "theBGuy");
        assert_eq!(owners.orgs.len(), 2);
        assert_eq!(owners.orgs[0].login, "acme");
        assert!(owners.orgs[0].can_create);
        assert_eq!(owners.orgs[1].login, "locked-co");
        assert!(!owners.orgs[1].can_create);
    }

    #[test]
    fn parses_publish_owners_with_no_orgs() {
        let body = r#"{"data":{"viewer":{"login":"solo","organizations":{"nodes":[]}}}}"#;
        assert!(parse_publish_owners(body).expect("parsed").orgs.is_empty());
        // A viewer without the connection at all is the same empty list.
        let bare = r#"{"data":{"viewer":{"login":"solo"}}}"#;
        let owners = parse_publish_owners(bare).expect("parsed");
        assert_eq!(owners.viewer, "solo");
        assert!(owners.orgs.is_empty());
    }

    #[test]
    fn skips_unusable_org_nodes_in_publish_owners() {
        let body = r#"{"data":{"viewer":{"login":"theBGuy","organizations":{"nodes":[
            null,
            {"login":"","viewerCanCreateRepositories":true},
            {"login":"acme","viewerCanCreateRepositories":true}
        ]}}}}"#;
        let owners = parse_publish_owners(body).expect("parsed");
        assert_eq!(owners.orgs.len(), 1);
        assert_eq!(owners.orgs[0].login, "acme");
    }

    #[test]
    fn refuses_publish_owners_without_a_viewer_login() {
        assert!(matches!(
            parse_publish_owners("not json at all"),
            Err(AppError::Gh(_))
        ));
        assert!(matches!(
            parse_publish_owners(r#"{"data":{"viewer":null}}"#),
            Err(AppError::Gh(_))
        ));
        assert!(matches!(
            parse_publish_owners(r#"{"data":{"viewer":{"login":""}}}"#),
            Err(AppError::Gh(_))
        ));
    }

    mod worktree_checkout {
        use super::super::{
            classifiable, gh_version_at_least, head_oid, head_owner, is_full_lowercase_oid,
            parse_gh_version, pr_head_from, pr_is_fork, pr_local_branch, refuse_non_github,
            refuse_plain_checkout_session_names, refuse_session_head, update_guard_branch,
            worktree_checkout_args, worktree_not_empty, PrHeadView, GH_WORKTREE_FLOOR,
        };
        use crate::error::AppError;
        use crate::forge::model::Provider;

        fn view(json: &str) -> PrHeadView {
            serde_json::from_str(json).unwrap()
        }

        fn invalid_argument<T: std::fmt::Debug>(result: Result<T, AppError>) -> String {
            match result {
                Err(AppError::InvalidArgument(message)) => message,
                other => panic!("expected InvalidArgument, got {other:?}"),
            }
        }

        #[test]
        fn parse_gh_version_reads_the_first_line_token() {
            assert_eq!(
                parse_gh_version(
                    "gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n"
                ),
                "2.103.3"
            );
            assert_eq!(parse_gh_version(""), "");
            assert_eq!(parse_gh_version("gh version"), "");
        }

        #[test]
        fn gh_version_at_least_compares_numerically() {
            for v in [
                "2.98.0",
                "2.98",
                "2.98.1",
                "2.100.0",
                "3",
                "3.0.0",
                "2.98.0-rc1",
            ] {
                assert!(gh_version_at_least(v, GH_WORKTREE_FLOOR), "{v:?} passes");
            }
            for v in [
                "2.97.9", "2.97", "2.9.99", "1.200.0", "", "DEV", "2.x", "2..1",
            ] {
                assert!(!gh_version_at_least(v, GH_WORKTREE_FLOOR), "{v:?} fails");
            }
        }

        /// The negative control: below the floor no argv exists, so `--worktree` can't
        /// reach a spawn on a gh that would misread it.
        #[test]
        fn worktree_checkout_args_never_carry_worktree_below_the_floor() {
            for v in ["2.97.0", "2.97.9"] {
                assert_eq!(
                    invalid_argument(worktree_checkout_args(v, "7", "o/r", "C:/wt", "feat", false)),
                    format!(
                        "Checking out into a worktree needs GitHub CLI 2.98 or newer (you have {v})."
                    )
                );
            }
            for v in ["", "DEV"] {
                let message =
                    invalid_argument(worktree_checkout_args(v, "7", "o/r", "C:/wt", "feat", true));
                assert_eq!(
                    message,
                    "Checking out into a worktree needs GitHub CLI 2.98 or newer (your gh version could not be read)."
                );
                assert!(!message.contains("you have )"), "{message}");
            }
            // The local name rides every argv, spelled exactly as pr_local_branch makes it.
            for (json, local) in [
                (
                    r#"{"headRefName":"feat","isCrossRepository":false,"headRepositoryOwner":{"login":"base"}}"#,
                    "feat",
                ),
                (
                    r#"{"headRefName":"main","isCrossRepository":true,"headRepositoryOwner":{"login":"alice"}}"#,
                    "alice/main",
                ),
                (
                    r#"{"headRefName":"main","isCrossRepository":true,"headRepositoryOwner":null}"#,
                    "main",
                ),
            ] {
                let pr = pr_head_from(json, "7").unwrap();
                assert_eq!(pr_local_branch(&pr), local, "{json}");
                let pinned = [
                    "pr",
                    "checkout",
                    "7",
                    "--repo",
                    "o/r",
                    "--branch",
                    local,
                    "--worktree",
                    "C:/wt",
                ];
                assert_eq!(
                    worktree_checkout_args("2.98.0", "7", "o/r", "C:/wt", local, false).unwrap(),
                    pinned
                );
                let mut forced = pinned.to_vec();
                forced.push("--force");
                assert_eq!(
                    worktree_checkout_args("2.98.0", "7", "o/r", "C:/wt", local, true).unwrap(),
                    forced
                );
            }
        }

        /// The gate gets the command's own derivations (`pr_local_branch`, `pr_is_fork`):
        /// a linked worktree on the bare head passes only for a same-repo PR, so a
        /// null-owner fork, whose local name is that bare head, still refuses.
        #[test]
        fn every_fork_refuses_a_worktree_on_its_bare_head() {
            for (json, local, refused) in [
                (
                    r#"{"headRefName":"feat","isCrossRepository":false,"headRepositoryOwner":{"login":"base"}}"#,
                    "feat",
                    false,
                ),
                (
                    r#"{"headRefName":"main","isCrossRepository":true,"headRepositoryOwner":{"login":"alice"}}"#,
                    "alice/main",
                    true,
                ),
                (
                    r#"{"headRefName":"main","isCrossRepository":true,"headRepositoryOwner":null}"#,
                    "main",
                    true,
                ),
            ] {
                let pr = pr_head_from(json, "7").unwrap();
                assert_eq!(pr_local_branch(&pr), local, "{json}");
                let own = crate::git::worktree::WtEntry {
                    is_main: false,
                    branch: pr.head.clone(),
                    head: "1".repeat(40),
                    detached: false,
                    path: "C:/wt".to_string(),
                };
                let gate = crate::git::worktree::refuse_own_head_namesake(
                    Some(&own),
                    "C:/wt",
                    &pr.head,
                    local,
                    pr_is_fork(&pr),
                );
                assert_eq!(gate.is_err(), refused, "{json}");
            }
        }

        /// A fork PR is always owner-prefixed, whatever gh's own default naming would
        /// pick; a same-repo PR, an unstated isCrossRepository and a deleted fork (no
        /// owner) keep the bare head.
        #[test]
        fn pr_local_branch_prefixes_only_a_fork_with_a_known_owner() {
            for (json, local) in [
                (
                    r#"{"headRefName":"feat","isCrossRepository":true,"headRepositoryOwner":{"login":" alice "}}"#,
                    "alice/feat",
                ),
                (
                    r#"{"headRefName":"feat","isCrossRepository":false,"headRepositoryOwner":{"login":"alice"}}"#,
                    "feat",
                ),
                (
                    r#"{"headRefName":"feat","headRepositoryOwner":{"login":"alice"}}"#,
                    "feat",
                ),
                (
                    r#"{"headRefName":"feat","isCrossRepository":true,"headRepositoryOwner":{"login":""}}"#,
                    "feat",
                ),
                (r#"{"headRefName":"feat","isCrossRepository":true}"#, "feat"),
            ] {
                assert_eq!(
                    pr_local_branch(&pr_head_from(json, "7").unwrap()),
                    local,
                    "{json}"
                );
            }
            // The prefix can spell a reserved name the head alone doesn't; the command
            // runs the session refusal on the composed name too.
            let pr = pr_head_from(
                r#"{"headRefName":"session/x","isCrossRepository":true,"headRepositoryOwner":{"login":"gd"}}"#,
                "7",
            )
            .unwrap();
            assert!(refuse_session_head(&pr.head).is_ok());
            assert!(refuse_session_head(&pr_local_branch(&pr)).is_err());
        }

        /// The plain checkout refuses when either spelling gh might pick is reserved:
        /// the bare head, or the `<owner>/<head>` it composes for a fork's default branch.
        #[test]
        fn plain_checkout_refuses_a_session_name_gh_could_compose() {
            let pr = |json: &str| pr_head_from(json, "7").unwrap();
            let composed = pr(
                r#"{"headRefName":"session/x","isCrossRepository":true,"headRepositoryOwner":{"login":"gd"}}"#,
            );
            assert_eq!(
                invalid_argument(refuse_plain_checkout_session_names(&composed)),
                "\"gd/session/x\" is in gd/session/, which is reserved for agent sessions, so this pull request's branch can't be checked out."
            );
            let bare = pr(r#"{"headRefName":"GD/Session/x","isCrossRepository":false}"#);
            assert!(refuse_plain_checkout_session_names(&bare).is_err());
            for json in [
                r#"{"headRefName":"session/x","isCrossRepository":false,"headRepositoryOwner":{"login":"gd"}}"#,
                r#"{"headRefName":"session/x","isCrossRepository":true,"headRepositoryOwner":{"login":"alice"}}"#,
                r#"{"headRefName":"feat","isCrossRepository":true,"headRepositoryOwner":{"login":"gd"}}"#,
            ] {
                assert!(
                    refuse_plain_checkout_session_names(&pr(json)).is_ok(),
                    "{json}"
                );
            }
        }

        #[test]
        fn update_guard_branch_names_only_same_repo_heads() {
            assert_eq!(update_guard_branch(None), None);
            let absent = view(r#"{"headRefName":"feat"}"#);
            assert_eq!(update_guard_branch(Some(&absent)), None);
            let cross = view(r#"{"headRefName":"feat","isCrossRepository":true}"#);
            assert_eq!(update_guard_branch(Some(&cross)), None);
            let blank = view(r#"{"headRefName":"  ","isCrossRepository":false}"#);
            assert_eq!(update_guard_branch(Some(&blank)), None);
            let padded = view(r#"{"headRefName":" feat ","isCrossRepository":false}"#);
            assert_eq!(update_guard_branch(Some(&padded)), Some("feat"));
        }

        #[test]
        fn pr_head_view_tolerates_missing_and_null_fields() {
            for json in [
                "{}",
                r#"{"headRefName":null,"isCrossRepository":null,"headRefOid":null,"headRepositoryOwner":null}"#,
                r#"{"headRepositoryOwner":{}}"#,
                r#"{"headRepositoryOwner":{"login":null}}"#,
                r#"{"headRepositoryOwner":{"login":"  "}}"#,
            ] {
                let v = view(json);
                assert!(v.head_ref_name.is_none() && v.is_cross_repository.is_none());
                assert_eq!(head_oid(&v), None, "{json}");
                assert_eq!(head_owner(&v), None, "{json}");
            }
            let v = view(r#"{"headRepositoryOwner":{"login":" alice ","id":"x"},"extra":1}"#);
            assert_eq!(head_owner(&v), Some("alice"));
        }

        #[test]
        fn head_oid_accepts_full_lowercase_hex_only() {
            let sha1 = "0123456789abcdef0123456789abcdef01234567";
            let sha256 = "a".repeat(64);
            for ok in [sha1, sha256.as_str()] {
                assert!(is_full_lowercase_oid(ok), "{ok}");
                let v = view(&format!(r#"{{"headRefOid":"{ok}"}}"#));
                assert_eq!(head_oid(&v), Some(ok));
            }
            let bad = [
                "0123456789ABCDEF0123456789ABCDEF01234567".to_string(),
                "0123456789abcdef".to_string(),
                format!("-x{}", "a".repeat(38)),
                "g".repeat(40),
                "a".repeat(41),
                String::new(),
            ];
            for bad in &bad {
                assert!(!is_full_lowercase_oid(bad), "{bad}");
                let v = view(&format!(r#"{{"headRefOid":"{bad}"}}"#));
                assert_eq!(head_oid(&v), None, "{bad}");
            }
        }

        #[test]
        fn session_head_refusal_is_case_insensitive_and_names_the_branch() {
            for head in ["GD/Session/x", "gd/session/x"] {
                let message = invalid_argument(refuse_session_head(head));
                assert_eq!(
                    message,
                    format!("\"{head}\" is in gd/session/, which is reserved for agent sessions, so this pull request's branch can't be checked out.")
                );
            }
            assert!(refuse_session_head("feat/gd/session").is_ok());
        }

        #[test]
        fn provider_guard_refuses_only_detected_gitlab_and_bitbucket() {
            assert!(refuse_non_github(None).is_ok());
            assert!(refuse_non_github(Some(Provider::GitHub)).is_ok());
            for (provider, name) in [
                (Provider::GitLab, "GitLab"),
                (Provider::Bitbucket, "Bitbucket"),
            ] {
                assert_eq!(
                    invalid_argument(refuse_non_github(Some(provider))),
                    format!(
                        "Checking out with the GitHub CLI isn't available for a {name} repository."
                    )
                );
            }
        }

        /// Both checkout commands refuse before any guard or spawn when the view can't
        /// name the head: no fail-open fallback to a repo-scoped guard remains.
        #[test]
        fn a_checkout_refuses_an_unreadable_view_or_a_blank_head() {
            let refused = "Couldn't read pull request #7's branch from GitHub.";
            for body in [
                "",
                "not json",
                "null",
                "{}",
                r#"{"headRefName":null}"#,
                r#"{"headRefName":"  ","isCrossRepository":false}"#,
                r#"{"headRefName":7}"#,
            ] {
                match pr_head_from(body, "7") {
                    Err(AppError::Gh(message)) => assert_eq!(message, refused, "{body:?}"),
                    Err(other) => panic!("{body:?}: {other:?}"),
                    Ok(pr) => panic!("{body:?} read head {:?}", pr.head),
                }
            }
            let pr =
                pr_head_from(r#"{"headRefName":" feat ","isCrossRepository":false}"#, "7").unwrap();
            assert_eq!(pr.head, "feat");
            assert_eq!(update_guard_branch(Some(&pr.view)), Some("feat"));
        }

        /// gh's raw refusal leads nothing: the app's sentence is the headline, and
        /// the raw line stays in the message for Details.
        #[test]
        fn a_non_empty_folder_refusal_reads_as_the_apps_sentence() {
            let raw = "--worktree path must be empty: C:\\wt\\pr-7";
            let Some(AppError::Gh(message)) =
                worktree_not_empty(&AppError::Gh(raw.into()), "C:/wt/pr-7")
            else {
                panic!("the refusal is mapped");
            };
            assert_eq!(
                message,
                format!("C:/wt/pr-7 isn't empty — pick a new or empty folder.\n\n{raw}")
            );
            for other in [
                AppError::Gh("fatal: 'x' is already used by worktree at 'C:/wt'".into()),
                AppError::InvalidArgument("--worktree path must be empty".into()),
                AppError::Timeout(120),
            ] {
                assert!(worktree_not_empty(&other, "C:/wt").is_none(), "{other:?}");
            }
        }

        /// gh 2.98 has no empty-folder check of its own, so git's refusal reaches the
        /// user; it maps to the same sentence with the raw lines kept below.
        #[test]
        fn gits_existing_folder_refusal_reads_as_the_apps_sentence() {
            let raw = "Preparing worktree (new branch 'feat')\r\nfatal: 'C:\\wt\\pr-7' already exists\r\n";
            let Some(AppError::Gh(message)) =
                worktree_not_empty(&AppError::Gh(raw.into()), "C:/wt/pr-7")
            else {
                panic!("git's refusal is mapped");
            };
            assert_eq!(
                message,
                format!("C:/wt/pr-7 isn't empty — pick a new or empty folder.\n\n{raw}")
            );
        }

        /// A branch-name collision means the claim layer was bypassed, so it keeps
        /// git's own loud error rather than the folder sentence.
        #[test]
        fn a_branch_name_collision_is_not_read_as_a_non_empty_folder() {
            for raw in [
                "fatal: a branch named 'feat' already exists",
                "Preparing worktree (new branch 'feat')\nfatal: a branch named 'feat' already exists\n",
                "fatal: A branch named 'feat' already exists.",
                "fatal: '' already exists",
                "error: 'C:/wt' already exists",
            ] {
                assert!(
                    worktree_not_empty(&AppError::Gh(raw.into()), "C:/wt").is_none(),
                    "{raw:?}"
                );
            }
        }

        #[test]
        fn classifiable_excludes_only_rate_limited_and_not_found() {
            let gh = |s: &str| AppError::Gh(s.to_string());
            for (err, expected) in [
                (gh("API rate limit exceeded for user ID 1."), false),
                (gh("HTTP 404: Not Found (https://api.github.com/repos/o/r/pulls/7)"), false),
                (gh("dial tcp: lookup api.github.com: no such host"), true),
                (gh("gh exited with code 1"), true),
                (
                    gh(" * branch fix/proxy-timeout -> FETCH_HEAD\nfatal: Not possible to fast-forward, aborting."),
                    true,
                ),
                (AppError::Timeout(120), false),
                (AppError::GhNotFound, false),
                (AppError::InvalidArgument("x".to_string()), false),
            ] {
                assert_eq!(classifiable(&err), expected, "{err:?}");
            }
        }
    }
}

#[cfg(test)]
mod checkout_source_tests {
    use super::*;
    use crate::git::pr_checkout::{FetchFrom, SourceRef};

    fn head(body: &str) -> PrHead {
        pr_head_from(body, "7").unwrap()
    }

    /// The fetch remote follows the lens, and the flags map onto naming and proof.
    #[test]
    fn gh_checkout_source_fetches_from_the_lens_remote() {
        let pull_head = |r: &SourceRef| matches!(r, SourceRef::PullHead(7));
        let same = r#"{"headRefName":" feat ","isCrossRepository":false}"#;
        for (lens, remote) in [
            (None, "origin"),
            (Some("origin"), "origin"),
            (Some("upstream"), "upstream"),
        ] {
            let src = gh_checkout_source_from(head(same), lens, 7).unwrap();
            assert!(
                matches!(src.from, FetchFrom::Remote(r) if r == remote),
                "{lens:?}"
            );
            assert_eq!(src.head, "feat");
            assert!(!src.fork && src.same_repo);
            assert!(pull_head(&src.source_ref), "{lens:?}");
        }
        // The pin rejects the other namespaces, which the fixtures publish at one commit.
        assert!(!pull_head(&SourceRef::MergeRequestHead(7)));
        assert!(!pull_head(&SourceRef::Branch("feat".into())));
        assert!(gh_checkout_source_from(head(same), Some("junk"), 7).is_err());

        let fork = r#"{"headRefName":"feat","isCrossRepository":true,"headRepositoryOwner":{"login":"alice"}}"#;
        let src = gh_checkout_source_from(head(fork), None, 7).unwrap();
        assert!(src.fork && !src.same_repo);
        assert_eq!(src.owner.as_deref(), Some("alice"));

        // An absent flag is named bare but never proven same-repo.
        let unknown = r#"{"headRefName":"feat"}"#;
        let src = gh_checkout_source_from(head(unknown), None, 7).unwrap();
        assert!(!src.fork && !src.same_repo);
    }

    /// The view is read through the same lens the fetch remote follows.
    #[test]
    fn gh_checkout_source_reads_the_view_through_the_lens() {
        use crate::source_scan::Scan;
        let name = "gh_pr_checkout_source";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let through_lens = |text: &str| -> Result<(), String> {
            let scan = Scan::body(name, text);
            let slugs = scan.calls("gh_lens_slug");
            if !slugs.iter().any(|c| c.args_are(&["repo_path", "lens"])) {
                return Err("no `gh_lens_slug(repo_path, lens)`".into());
            }
            let views = scan.calls("gh_checkout_source_from");
            if !views.iter().any(|c| c.args_are(&["pr", "lens", "number"])) {
                return Err("no `gh_checkout_source_from(pr, lens, number)`".into());
            }
            Ok(())
        };
        assert_eq!(through_lens(&body), Ok(()), "{name}");
        for (mutant, clause) in [
            (
                body.replace(
                    "gh_lens_slug(repo_path, lens)",
                    "gh_lens_slug(repo_path, None)",
                ),
                "no `gh_lens_slug(repo_path, lens)`",
            ),
            (
                body.replace(
                    "gh_checkout_source_from(pr, lens, number)",
                    "gh_checkout_source_from(pr, None, number)",
                ),
                "no `gh_checkout_source_from(pr, lens, number)`",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {clause}");
            assert_eq!(
                through_lens(&mutant),
                Err(clause.into()),
                "{name}: {clause}"
            );
        }
        for (from, to) in [
            (
                "gh_lens_slug(repo_path, lens)",
                "gh_lens_slug(repo_path, None)",
            ),
            (
                "gh_checkout_source_from(pr, lens, number)",
                "gh_checkout_source_from(pr, None, number)",
            ),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{name}");
            let why = through_lens(&mutant).expect_err(&format!("{name}: {to} must flip"));
            assert_eq!(why, format!("no `{from}`"), "{name}: {why}");
        }
    }
}

/// Test fixture text shared by this file's and `discussion.rs`'s write pins.
#[cfg(test)]
pub(crate) mod hostile_input {
    /// A 200,000-character multi-line text past every argv cap, carrying what a
    /// command line or a shell would mangle: quotes, a backslash run before a quote,
    /// CRLF, a 4-byte emoji, `%PATH%`, `& ^ |`, a leading `-`, a leading `@`, U+0000.
    pub(crate) fn hostile_text() -> String {
        let emoji = char::from_u32(0x1F600).unwrap();
        let nul = char::from(0);
        let line = format!("@at \"q\" \\\\\\\" %PATH% & ^ | {emoji} {nul} end\r\n");
        let text = format!("-dash\n{}", line.repeat(200_000 / line.chars().count() + 1));
        assert!(text.chars().count() > 200_000);
        text
    }
}

#[cfg(test)]
mod merge_message_tests {
    use super::*;
    use crate::forge::{MergeMessage, MergeMessages, NoMergeMessageReason};
    use crate::source_scan::{flips, spliced, tokens, Kind, Node, Nodes, Scan};

    /// The Tuple nodes that are `code` and the calls, methods and `(..)` macros whose argument
    /// list is `args`, in source order: a `[..]` or `{..}` macro input spells no `(..)` group.
    /// A macro whose input is not read as expressions panics on its `args()` read (none today),
    /// failing closed.
    fn group_like<'s>(scan: &'s Scan, code: &str, args: &[&str]) -> Nodes<'s> {
        scan.nodes().filter(|n| match n.kind() {
            Kind::Tuple => n.is(code),
            Kind::Call | Kind::MethodCall => n.args_are(args),
            Kind::Macro => n.src().ends_with(')') && n.args_are(args),
            _ => false,
        })
    }

    fn msg(title: &str, body: &str) -> MergeMessage {
        MergeMessage {
            title: title.into(),
            body: body.into(),
        }
    }

    const BASE: [&str; 6] = ["pr", "merge", "7", "--squash", "--repo", "o/r"];
    const BANNED: [&str; 6] = ["--body", "-b", "-t", "--subject", "--delete-branch", "-d"];

    /// The elements after the unchanged base, with no banned flag anywhere.
    fn extra(argv: &[String]) -> Vec<&str> {
        assert_eq!(&argv[..BASE.len()], &BASE[..]);
        for el in argv {
            assert!(!BANNED.contains(&el.as_str()), "{el}");
        }
        argv[BASE.len()..].iter().map(String::as_str).collect()
    }

    #[test]
    fn gh_merge_request_puts_the_title_in_one_element_and_the_body_on_stdin() {
        let (argv, stdin) = gh_merge_request(&BASE, None, None).unwrap();
        assert_eq!(argv, BASE.map(String::from).to_vec());
        assert_eq!(stdin, "");
        assert!(!argv.iter().any(|a| a == "--body-file"));

        let head = "3b04ca7".repeat(5) + "3b04c";
        let bound = |subject: &'static str| {
            [
                "--match-head-commit",
                head.as_str(),
                subject,
                "--body-file",
                "-",
            ]
        };
        let m = msg("  feat: x ", "");
        let (argv, stdin) = gh_merge_request(&BASE, Some(&m), Some(&head)).unwrap();
        assert_eq!(extra(&argv), bound("--subject=feat: x"));
        assert_eq!(stdin, "");

        let m = msg("feat: x", "the body");
        let (argv, stdin) = gh_merge_request(&BASE, Some(&m), Some(&head)).unwrap();
        assert_eq!(extra(&argv), bound("--subject=feat: x"));
        assert_eq!(stdin, "the body");

        let m = msg("feat: x", "\r\n\r\nline 1\r\nline 2  \r\n\r\n");
        let (argv, stdin) = gh_merge_request(&BASE, Some(&m), Some(&head)).unwrap();
        assert_eq!(extra(&argv), bound("--subject=feat: x"));
        assert_eq!(stdin, "line 1\nline 2");

        let m = msg("-d --admin", "");
        let (argv, _) = gh_merge_request(&BASE, Some(&m), Some(&head)).unwrap();
        assert_eq!(extra(&argv), bound("--subject=-d --admin"));
    }

    /// A message always binds to a full head id; one that can't is refused, never sent
    /// unbound.
    #[test]
    fn gh_merge_request_refuses_a_message_without_a_full_head_id() {
        let head = "3b04ca7".repeat(5) + "3b04c";
        assert_eq!(head.len(), 40);
        let m = msg("feat: x", "b");
        let (argv, stdin) = gh_merge_request(&BASE, Some(&m), Some(&head)).unwrap();
        assert_eq!(
            extra(&argv),
            [
                "--match-head-commit",
                head.as_str(),
                "--subject=feat: x",
                "--body-file",
                "-"
            ]
        );
        assert_eq!(stdin, "b");
        let sha256 = "a".repeat(64);
        let not_hex = "g".repeat(40);
        for sha in [
            None,
            Some("3b04ca7"),
            Some(""),
            Some(sha256.as_str()),
            Some(&head[..39]),
            Some(not_hex.as_str()),
        ] {
            match gh_merge_request(&BASE, Some(&m), sha) {
                Err(AppError::InvalidArgument(t)) => assert_eq!(
                    t,
                    "This edited message couldn't be tied to the pull request's current commits, so nothing was merged. Reload it and merge again.",
                    "{sha:?}"
                ),
                other => panic!("{sha:?}: {other:?}"),
            }
        }
        // An untouched merge keeps the base argv whatever sha it is handed.
        for sha in [None, Some(head.as_str()), Some("3b04ca7")] {
            let (argv, stdin) = gh_merge_request(&BASE, None, sha).unwrap();
            assert_eq!(argv, BASE.map(String::from).to_vec(), "{sha:?}");
            assert_eq!(stdin, "");
        }
    }

    #[test]
    fn head_moved_refusal_gets_one_sentence_and_base_moved_keeps_githubs() {
        let moved =
            "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n";
        assert_eq!(
            classify_gh_merge_refusal(moved).as_deref(),
            Some("This pull request got new commits after its commit message was loaded, so nothing was merged. Check the message and merge again.")
        );
        assert_eq!(
            classify_gh_merge_refusal("GraphQL: Base branch was modified\n").as_deref(),
            Some("Base branch was modified")
        );
        let short = "GraphQL: Variable $input of type MergePullRequestInput! was provided invalid value for expectedHeadOid (Could not coerce value \"3b04ca7\" to GitObjectID)\n";
        assert_ne!(
            classify_gh_merge_refusal(short).as_deref(),
            Some(HEAD_MOVED_REFUSAL)
        );
        assert_eq!(classify_gh_merge_refusal("some other failure\n"), None);
    }

    #[test]
    fn an_already_merged_answer_fails_a_merge_that_sent_a_message() {
        let measured = "! Pull request o/r#5 was already merged\n";
        let echoed = "--subject=Pull request o/r#5 was already merged\n";
        for (sent, stderr, expected) in [
            (true, measured, true),
            (true, "! Pull request o/r#5 was already merged\r\n", true),
            (true, "! Pull request o/r#5 was already merged\r", true),
            (true, "! Pull request o/r#4 was already merged\n", false),
            (true, "! Pull request o/r#15 was already merged\n", false),
            (true, "Pull request o/r#5 was already merged\n", true),
            (true, "* Pull request o/r#5 was already merged\n", true),
            (
                true,
                "--subject=Explain how Pull request o/r#5 was already merged\n",
                false,
            ),
            (true, echoed, false),
            (true, "", false),
            (true, "! warning: something unrelated\n", false),
            (false, measured, false),
        ] {
            assert_eq!(
                merged_before_with_message(sent, 5, stderr),
                expected,
                "{sent} {stderr:?}"
            );
        }
        let gh = "! Pull request Octo-Org/Hello-World#147 was already merged\r\n";
        assert!(merged_before_with_message(true, 147, gh));
    }

    const ALREADY_MERGED: &str =
        "merged_before_with_message(message.is_some(), number, &out.stderr)";

    /// The `if` nodes testing gh's already-merged answer.
    fn merged_checks<'s>(scan: &'s Scan) -> Nodes<'s> {
        scan.nodes()
            .kind(Kind::If)
            .filter(|i| i.cond().is_some_and(|c| c.is(ALREADY_MERGED)))
    }

    /// The already-merged check runs on the plain branch after gh answered, before the
    /// cleanup that would delete the head branch.
    /// The clause names the first group whose node does not follow the ones before it
    /// (`ordered` holds for every prefix of a chain it holds for).
    fn already_merged_before_cleanup(scan: &Scan) -> Result<(), String> {
        let run = scan.calls("run_gh_input_raw_on_host");
        let checks = merged_checks(scan);
        let plain = group_like(scan, "(false, false)", &["false", "false"]);
        let cleanup = scan.reach("gh_delete_remote_head_branch");
        let chain = [
            (&run, "a `run_gh_input_raw_on_host` run"),
            (&checks, "the already-merged check after the run"),
            (&plain, "the plain branch's pair after the check"),
            (&cleanup, "the head-branch cleanup after the plain branch"),
        ];
        for end in 1..=chain.len() {
            let groups: Vec<_> = chain[..end].iter().map(|(nodes, _)| *nodes).collect();
            if !scan.ordered(&groups) {
                return Err(chain[end - 1].1.into());
            }
        }
        Ok(())
    }

    #[test]
    fn gh_pr_merge_fails_an_already_merged_answer_before_its_cleanup() {
        let name = "gh_pr_merge";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let open = Scan::body(name, &body);
        assert_eq!(already_merged_before_cleanup(&open), Ok(()), "{name}");
        let check = |s: &Scan| already_merged_before_cleanup(s);
        let gone = body.replacen(ALREADY_MERGED, "false", 1);
        flips(
            &check,
            &open,
            &gone,
            "gone",
            "the already-merged check after the run",
        );
        flips(
            &check,
            &open,
            &body.replacen(PLAIN, BRACKETED, 1),
            "a bracket macro's pair",
            "the plain branch's pair after the check",
        );
        flips(
            &check,
            &open,
            &body.replace("run_gh_input_raw_on_host(", "run_gh_other("),
            "a merge through another runner",
            "a `run_gh_input_raw_on_host` run",
        );
        flips(
            &check,
            &open,
            &body.replace("gh_delete_remote_head_branch(", "gh_keep_head_branch("),
            "no head-branch cleanup",
            "the head-branch cleanup after the plain branch",
        );
        let late = gone.replacen(
            "Ok(PrMergeOutcome {",
            &format!(
                "if {ALREADY_MERGED} {{\n            return Err(AppError::Gh(ALREADY_MERGED_REFUSAL.to_string()));\n        }}\n        Ok(PrMergeOutcome {{"
            ),
            1,
        );
        assert_ne!(late, gone, "{name}");
        let scan = Scan::body(name, &late);
        assert_eq!(merged_checks(&scan).len(), 1, "{name}: the moved check");
        // The moved check lands past the plain pair, so the pair clause fails ahead of the cleanup one.
        flips(
            &check,
            &open,
            &late,
            "late",
            "the plain branch's pair after the check",
        );
    }

    /// All 16 input rows. A delete is decided only for a ticked delete with no queue flag,
    /// and only the plain path waits for a merged read first.
    #[test]
    fn merge_cleanup_deletes_only_a_ticked_unqueued_merge() {
        use MergeCleanup::{ConfirmThenDelete, DeleteConfirmed, Nothing, Notice};
        use QueueNotice::{QueueNamed, StackQueued};
        // (queued, queue_named, stacked, delete_branch) -> cleanup
        let rows = [
            (false, false, false, false, Nothing),
            (false, false, false, true, ConfirmThenDelete),
            (false, false, true, false, Nothing),
            (false, false, true, true, DeleteConfirmed),
            (false, true, false, false, Notice(QueueNamed)),
            (false, true, false, true, Notice(QueueNamed)),
            (false, true, true, false, Notice(QueueNamed)),
            (false, true, true, true, Notice(QueueNamed)),
            (true, false, false, false, Notice(StackQueued)),
            (true, false, false, true, Notice(StackQueued)),
            (true, false, true, false, Notice(StackQueued)),
            (true, false, true, true, Notice(StackQueued)),
            (true, true, false, false, Notice(QueueNamed)),
            (true, true, false, true, Notice(QueueNamed)),
            (true, true, true, false, Notice(QueueNamed)),
            (true, true, true, true, Notice(QueueNamed)),
        ];
        let inputs: std::collections::HashSet<_> =
            rows.iter().map(|&(a, b, c, d, _)| (a, b, c, d)).collect();
        assert_eq!(inputs.len(), 16);
        for (queued, queue_named, stacked, delete_branch, expected) in rows {
            let row = format!(
                "queued={queued} named={queue_named} stacked={stacked} delete={delete_branch}"
            );
            let cleanup = merge_cleanup(queued, queue_named, stacked, delete_branch);
            assert_eq!(cleanup, expected, "{row}");
            let deletes = matches!(cleanup, ConfirmThenDelete | DeleteConfirmed);
            assert_eq!(deletes, delete_branch && !queued && !queue_named, "{row}");
        }
    }

    /// Only a body GitHub answered merged, or a stack `Merged`, mints the witness, and it
    /// carries the target and number it was read under.
    #[test]
    fn merged_pull_mints_only_from_merged_evidence() {
        for target in [
            GhTarget {
                host: Some("ghe.example.com".into()),
                slug: "o/r".into(),
            },
            GhTarget {
                host: None,
                slug: "o/r".into(),
            },
        ] {
            let carries = |merged: MergedPull| merged.target() == &target && merged.number() == 7;
            for body in [
                r#"{"state":"closed","merged":true,"merged_at":null}"#,
                r#"{"state":"open","merged":false,"merged_at":"2026-11-19T00:00:00Z"}"#,
            ] {
                let merged = MergedPull::from_merged_read(&target, 7, body.as_bytes());
                assert!(merged.is_some_and(carries), "{body}");
            }
            for body in [
                OPEN_PULL,
                r#"{"state":"closed","merged":false,"merged_at":null}"#,
                r#"{"state":"closed","merged":"true","merged_at":" "}"#,
                r#"{"state":"open""#,
                "not json",
                "",
                "[]",
                "null",
                r#""merged""#,
                &format!("[{MERGED_PULL}]"),
            ] {
                assert!(
                    MergedPull::from_merged_read(&target, 7, body.as_bytes()).is_none(),
                    "{body}"
                );
            }
            let stacked = MergedPull::from_stack_merged(&target, 7, StackedMergeResult::Merged);
            assert!(stacked.is_some_and(carries));
            assert!(
                MergedPull::from_stack_merged(&target, 7, StackedMergeResult::Queued).is_none()
            );
        }
    }

    /// Every gh call of the merge flow runs on the target `gh_pr_merge` built from one read
    /// of each remote URL: no runner that resolves `GH_HOST` per call, no second URL, slug
    /// or host resolve, and every pinned call passes the target's host.
    #[test]
    fn merge_flow_runs_every_gh_call_on_its_one_target() {
        // runner.rs's runners that resolve the host from the repo on every call.
        const PER_CALL: [&str; 7] = [
            "run_gh",
            "run_gh_raw",
            "run_gh_input",
            "run_gh_input_raw",
            "run_gh_raw_in_dir",
            "run_gh_cached_get",
            "run_gh_cached_get_raw",
        ];
        // Whatever re-reads a remote or re-derives a slug or host.
        const RESOLVERS: [&str; 6] = [
            "git_remote_url",
            "slug_from_remote_url",
            "gh_host_for_url",
            "gh_host_for_repo",
            "gh_lens_slug",
            "gh_origin_slug",
        ];
        // gh_pr_merge's one read of the lens remote's URL, and of origin's only for upstream.
        const LENS_READ: &str = "let url = crate::git::remote::git_remote_url(repo_path.clone(), remote.to_string()).await?;";
        const ORIGIN_READ: &str = "let origin_url = if remote == \"origin\" { Some(url) } else { crate::git::remote::git_remote_url(repo_path.clone(), \"origin\".to_string()) .await .ok() };";
        let one_local = |scan: &Scan, stmt: &str| {
            scan.nodes().kind(Kind::Local).filter(|l| l.is(stmt)).len() == 1
        };
        let resolves_once = |scan: &Scan| -> Result<(), String> {
            if scan.label() != "gh_pr_merge" {
                return match RESOLVERS.iter().find(|r| !scan.reach(r).is_empty()) {
                    Some(r) => Err(format!("a {r} call")),
                    None => Ok(()),
                };
            }
            if !one_local(scan, LENS_READ) || !one_local(scan, ORIGIN_READ) {
                return Err("no one lens read and one origin read".into());
            }
            let one = |name: &str, args: &[&str]| {
                let calls = scan.reach(name);
                let n = calls.len();
                calls
                    .first()
                    .filter(|c| n == 1 && c.kind() == Kind::Call && c.args_are(args))
            };
            let reads = scan.reach("git_remote_url").len();
            if reads != 2 {
                return Err(format!("{reads} git_remote_url calls, want 2"));
            }
            let slug = one("slug_from_remote_url", &["remote", "&url"]);
            if slug.is_none_or(|c| c.chain_names() != ["?"]) {
                return Err("not one `slug_from_remote_url(remote, &url)?` call".into());
            }
            if one("gh_host_for_url", &["&origin_url"]).is_none() {
                return Err("not one `gh_host_for_url(&origin_url)` call".into());
            }
            let others = ["gh_host_for_repo", "gh_lens_slug", "gh_origin_slug"];
            if let Some(r) = others.iter().find(|r| !scan.reach(r).is_empty()) {
                return Err(format!("a {r} call"));
            }
            Ok(())
        };
        // Each `_on_host` call's host argument is `host`, bound once from the target.
        let passes_target_host = |scan: &Scan| -> Result<(), String> {
            let binding = if scan.label() == "gh_delete_remote_head_branch" {
                "merged.target().host.as_deref()"
            } else {
                "target.host.as_deref()"
            };
            // Every `host` binding, `let` or `if let`, counts toward the one.
            let hosts = scan.nodes().filter(|n| {
                matches!(n.kind(), Kind::Local | Kind::Let) && n.pat().as_deref() == Some("host")
            });
            if hosts.len() != 1 {
                return Err(format!("{} `host` bindings, want 1", hosts.len()));
            }
            if !hosts
                .first()
                .is_some_and(|h| h.is(&format!("let host = {binding};")))
            {
                return Err(format!("no `let host = {binding};`"));
            }
            let calls = scan.reach("_on_host");
            let pinned = calls.iter().all(|c| {
                c.arg(0)
                    .is_some_and(|a| a.is("Some(repo_path)") || a.is("Some(&repo_path)"))
                    && c.arg(1).is_some_and(|a| a.is("host"))
            });
            if !pinned {
                return Err("an `_on_host` call without the repo and `host`".into());
            }
            Ok(())
        };
        let pinned = |scan: &Scan| -> Result<(), String> {
            // Every identifier holding `run_gh` (a call, a method or a value) runs on a host.
            let text = scan.text();
            if !scan
                .idents("run_gh")
                .into_iter()
                .all(|r| text[r].ends_with("_on_host"))
            {
                return Err("a `run_gh` identifier not ending in `_on_host`".into());
            }
            if scan.reach("_on_host").is_empty() {
                return Err("no `_on_host` call".into());
            }
            // Implied by "a `run_gh` identifier not ending in `_on_host`": every PER_CALL name holds `run_gh` and ends otherwise.
            if let Some(r) = PER_CALL.iter().find(|r| !scan.reach(r).is_empty()) {
                return Err(format!("a per-call runner {r}"));
            }
            resolves_once(scan)?;
            passes_target_host(scan)
        };
        let source = include_str!("pr.rs");
        for name in [
            "gh_pr_merge",
            "gh_merge_precheck",
            "gh_pr_merge_async",
            "gh_reports_merged_within",
            "gh_delete_remote_head_branch",
        ] {
            let body = crate::github::repo_meta::tests::wiring_body(source, name);
            let scan = Scan::body(name, &body);
            assert_eq!(pinned(&scan), Ok(()), "{name}");
            let unhosted = body
                .replace("_on_host", "_at_host")
                .replace("run_gh", "gh_run");
            assert_eq!(
                pinned(&Scan::body(name, &unhosted)),
                Err("no `_on_host` call".into()),
                "{name}: no host call"
            );
            let per_call = body.replacen("_on_host(", "(", 1);
            assert_ne!(per_call, body, "{name}");
            let why = pinned(&Scan::body(name, &per_call))
                .expect_err(&format!("{name}: a per-call runner must flip"));
            assert_eq!(
                why, "a `run_gh` identifier not ending in `_on_host`",
                "{name}: {why}"
            );
            for (resolve, callee) in [
                ("gh_host_for_repo(repo_path)", "gh_host_for_repo"),
                ("gh_lens_slug(repo_path, None)", "gh_lens_slug"),
                (
                    "crate::git::remote::git_remote_url(repo_path.clone(), remote.to_string())",
                    "git_remote_url",
                ),
                ("x.gh_host_for_repo(repo_path)", "gh_host_for_repo"),
            ] {
                let again = format!("{body};\n    {resolve}");
                assert_ne!(again, body, "{name}: {resolve}");
                let why = pinned(&Scan::body(name, &again))
                    .expect_err(&format!("{name}: {resolve} must flip"));
                let want = if (name, callee) == ("gh_pr_merge", "git_remote_url") {
                    "3 git_remote_url calls, want 2".to_string()
                } else {
                    format!("a {callee} call")
                };
                assert_eq!(why, want, "{name}: {resolve}: {why}");
            }
            // The last pinned call (the ref DELETE in the cleanup) loses the target's host.
            let host = scan
                .reach("_on_host")
                .last()
                .and_then(|c| c.arg(1))
                .unwrap();
            let unpinned = spliced(&body, host.at().start..host.at().end, "None");
            assert_ne!(unpinned, body, "{name}");
            let why = pinned(&Scan::body(name, &unpinned))
                .expect_err(&format!("{name}: an unpinned host must flip"));
            assert_eq!(
                why, "an `_on_host` call without the repo and `host`",
                "{name}: {why}"
            );
        }
        // gh_pr_merge's one-resolve and one-binding clauses each flip alone.
        let name = "gh_pr_merge";
        let body = crate::github::repo_meta::tests::wiring_body(source, name);
        let binding = "let host = target.host.as_deref();";
        let host_url = "crate::github::runner::gh_host_for_url(&origin_url)";
        for (what, mutant, clause) in [
            (
                "a second slug resolve",
                format!("{body};\n    slug_from_remote_url(other, &x)"),
                "not one `slug_from_remote_url(remote, &url)?` call",
            ),
            (
                "a second host resolve",
                format!("{body};\n    gh_host_for_url(&x)"),
                "not one `gh_host_for_url(&origin_url)` call",
            ),
            (
                "a method-form host resolve",
                body.replacen(host_url, "origin_url.gh_host_for_url()", 1),
                "not one `gh_host_for_url(&origin_url)` call",
            ),
            (
                "a second host binding",
                format!("{body};\n    let host = None;"),
                "2 `host` bindings, want 1",
            ),
            (
                "an `if let` host binding",
                body.replacen(binding, "if let host = target.host.as_deref() {}", 1),
                "no `let host = target.host.as_deref();`",
            ),
            (
                "an annotated host binding",
                body.replacen(
                    binding,
                    "let host: Option<&str> = target.host.as_deref();",
                    1,
                ),
                "no `let host = target.host.as_deref();`",
            ),
            (
                "an annotated lens read",
                body.replacen("let url = crate::git", "let url: String = crate::git", 1),
                "no one lens read and one origin read",
            ),
            (
                "an annotated origin read",
                body.replacen(
                    "let origin_url = if",
                    "let origin_url: Option<String> = if",
                    1,
                ),
                "no one lens read and one origin read",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why =
                pinned(&Scan::body(name, &mutant)).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
        let runner = include_str!("runner.rs");
        let runs_on = |scan: &Scan| -> Result<(), String> {
            let pinned = if scan.label() == "run_gh_raw_on_host" {
                let runs = scan.calls("run_gh_raw_resolved");
                let args = ["&gh", "repo_path", "host", "args", "timeout"];
                let found = runs.iter().any(|c| c.args_are(&args));
                found
            } else {
                let lead = ["&gh", "host", "args", "rate_gate()", "epoch"];
                let runs = scan.calls("run_gh_gated");
                let found = runs.iter().any(|c| {
                    lead.iter()
                        .enumerate()
                        .all(|(i, a)| c.arg(i).is_some_and(|n| n.is(a)))
                });
                found
            };
            if !pinned {
                return Err("the run does not pass the caller's host".into());
            }
            if !scan.reach("gh_host_for_repo").is_empty() {
                return Err("a gh_host_for_repo call".into());
            }
            Ok(())
        };
        for (name, call) in [
            ("run_gh_raw_on_host", "run_gh_raw_resolved"),
            ("run_gh_input_raw_on_host", "run_gh_gated"),
        ] {
            let body = crate::github::repo_meta::tests::wiring_body(runner, name);
            let scan = Scan::body(name, &body);
            assert_eq!(runs_on(&scan), Ok(()), "{name}");
            let at = if call == "run_gh_gated" { 1 } else { 2 };
            let host = scan.calls(call).first().and_then(|c| c.arg(at)).unwrap();
            assert!(host.is("host"), "{name}");
            let unpinned = spliced(&body, host.at().start..host.at().end, "None");
            assert_ne!(unpinned, body, "{name}");
            let why = runs_on(&Scan::body(name, &unpinned))
                .expect_err(&format!("{name}: an unpinned host must flip"));
            assert_eq!(
                why, "the run does not pass the caller's host",
                "{name}: {why}"
            );
            let again = format!("{body};\n    gh_host_for_repo(repo_path)");
            assert_ne!(again, body, "{name}");
            let why = runs_on(&Scan::body(name, &again))
                .expect_err(&format!("{name}: a host resolve must flip"));
            assert_eq!(why, "a gh_host_for_repo call", "{name}: {why}");
        }
    }

    #[test]
    fn stack_probe_outcome_keeps_an_inconclusive_read_apart() {
        let out = |code: i32, stdout: &str, stderr: &str| -> AppResult<GhOutput> {
            Ok(GhOutput {
                stdout: stdout.as_bytes().to_vec(),
                stderr: stderr.into(),
                code,
            })
        };
        let stacked = r#"{"number":7,"stack":{"id":1,"number":7,"position":2,"size":3}}"#;
        assert!(
            pull_stack_ref(stacked).is_some(),
            "fixture must read as stacked"
        );
        assert!(stack_probe_outcome(out(0, stacked, "")).unwrap());
        assert!(!stack_probe_outcome(out(0, r#"{"number":7}"#, "")).unwrap());
        assert!(!stack_probe_outcome(out(0, r#"{"number":7,"stack":null}"#, "")).unwrap());
        let unreadable = |body: &str| match stack_probe_outcome(out(0, body, "")) {
            Err(AppError::Gh(t)) => t.starts_with("Couldn't read the pull request stack"),
            _ => false,
        };
        for body in [
            "not json",
            "",
            r#"{"number":7,"stack":{"id":1,"number":7,"position":2}}"#,
            r#"{"number":7,"stack":{}}"#,
            r#"{"number":7,"stack":"7"}"#,
            r#"{"number":7,"stack":[]}"#,
            r#"{"number":7,"stack":[7,2,3]}"#,
        ] {
            assert!(unreadable(body), "{body}");
        }
        // A positional array never reads as a stack, in the detail view either.
        assert_eq!(pull_stack_ref(r#"{"number":7,"stack":[7,2,3]}"#), None);
        for body in ["null", "[]", "\"text\"", &format!("[{stacked}]")] {
            assert!(
                matches!(
                    stack_probe_outcome(out(0, body, "")),
                    Err(AppError::Gh(t))
                        if t.starts_with("Couldn't read the pull request stack")
                            && t.contains("the answer was not a JSON object")
                ),
                "{body}"
            );
        }
        assert!(matches!(
            stack_probe_outcome(out(1, "", "gh: Not Found (HTTP 404)")),
            Err(AppError::Gh(t)) if t == "gh: Not Found (HTTP 404)"
        ));
        assert!(matches!(
            stack_probe_outcome(out(1, stacked, "")),
            Err(AppError::Gh(t)) if t == "gh exited with code 1"
        ));
        assert!(matches!(
            stack_probe_outcome(Err(AppError::Timeout(30))),
            Err(AppError::Timeout(30))
        ));
    }

    /// The defaults read propagates an inconclusive probe; the merge's own read treats an
    /// inconclusive `stack` as not stacked.
    #[test]
    fn defaults_read_fails_on_an_inconclusive_stack_probe() {
        const PROBE: &str = "gh_pr_stack_probe(repo_path, &slug, number).await?";
        fn pinned(scan: &Scan) -> Result<(), String> {
            let ifs = scan.nodes().kind(Kind::If);
            if !ifs.iter().any(|i| i.cond().is_some_and(|c| c.is(PROBE))) {
                return Err(format!("no `if {PROBE}`"));
            }
            let defaults = scan.reach("unwrap_or");
            if defaults.iter().any(|d| d.args_are(&["false"])) {
                return Err("an `unwrap_or(false)`".into());
            }
            Ok(())
        }
        let name = "gh_pr_merge_message_defaults";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(pinned(&Scan::body(name, &body)), Ok(()), "{name}");
        let collapsed = body.replacen(
            PROBE,
            "gh_pr_stack_probe(repo_path, &slug, number).await.unwrap_or(false)",
            1,
        );
        assert_ne!(collapsed, body, "{name}");
        let why = pinned(&Scan::body(name, &collapsed))
            .expect_err(&format!("{name}: collapsed must flip"));
        assert_eq!(
            why, "no `if gh_pr_stack_probe(repo_path, &slug, number).await?`",
            "{name}: {why}"
        );
        // The absence alone, through a method form elsewhere in the body.
        let elsewhere = format!("{body};\n    x.unwrap_or(false)");
        assert_ne!(elsewhere, body, "{name}");
        let why = pinned(&Scan::body(name, &elsewhere))
            .expect_err(&format!("{name}: an unwrap_or(false) must flip"));
        assert_eq!(why, "an `unwrap_or(false)`", "{name}: {why}");
    }

    fn gh_read(code: i32, stdout: &str, stderr: &str) -> AppResult<GhOutput> {
        Ok(GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.into(),
            code,
        })
    }

    /// The merge's own read: a readable object with an incomplete or positional `stack`
    /// is not stacked, a complete one is.
    #[test]
    fn merge_precheck_reads_an_inconclusive_stack_as_not_stacked() {
        let stacked =
            r#"{"number":7,"state":"open","stack":{"id":1,"number":7,"position":2,"size":3}}"#;
        assert!(gh_merge_precheck_outcome(gh_read(0, stacked, "")).unwrap());
        for body in [
            r#"{"number":7,"state":"open","stack":{"id":1,"number":7,"position":2}}"#,
            r#"{"number":7,"state":"open","stack":{}}"#,
            r#"{"number":7,"state":"open","stack":"7"}"#,
            r#"{"number":7,"state":"open","stack":[7,2,3]}"#,
            r#"{"number":7,"state":"open","stack":null}"#,
            r#"{"number":7,"state":"open"}"#,
        ] {
            assert!(
                !gh_merge_precheck_outcome(gh_read(0, body, "")).unwrap(),
                "{body}"
            );
        }
    }

    #[test]
    fn pull_reports_merged_reads_the_flag_or_a_merge_time() {
        for (body, expected) in [
            (
                r#"{"state":"closed","merged":true,"merged_at":null}"#,
                Some(true),
            ),
            (
                r#"{"state":"open","merged_at":"2026-11-19T00:00:00Z"}"#,
                Some(true),
            ),
            (
                r#"{"state":"open","merged":false,"merged_at":null}"#,
                Some(false),
            ),
            (
                r#"{"state":"closed","merged":false,"merged_at":null}"#,
                Some(false),
            ),
            (
                r#"{"state":"closed","merged":"true","merged_at":" "}"#,
                Some(false),
            ),
            (r#"{"state":"open""#, None),
            ("", None),
            ("[]", None),
            ("null", None),
            (r#""merged""#, None),
        ] {
            assert_eq!(pull_reports_merged(body.as_bytes()), expected, "{body}");
        }
        assert_eq!(
            pull_reports_merged(b"{\"merged\":true,\"x\":\"\xff\"}"),
            None
        );
    }

    /// Runs the confirm wait over scripted reads with no real delay; returns its verdict
    /// and how many reads it took.
    fn confirm_over(reads: Vec<AppResult<GhOutput>>) -> (bool, usize) {
        let count = std::sync::atomic::AtomicUsize::new(0);
        let reads = std::sync::Mutex::new(std::collections::VecDeque::from(reads));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let target = GhTarget {
            host: Some("github.com".into()),
            slug: "o/r".into(),
        };
        let delays = [std::time::Duration::ZERO; 4];
        let merged = rt.block_on(merged_within(&target, 7, &delays, || {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let next = reads.lock().unwrap().pop_front();
            async move { next.expect("read past the script") }
        }));
        let carries = |m: &MergedPull| m.target() == &target && m.number() == 7;
        assert!(merged.as_ref().is_none_or(carries));
        (merged.is_some(), count.into_inner())
    }

    const OPEN_PULL: &str = r#"{"state":"open","merged":false,"merged_at":null}"#;
    const MERGED_PULL: &str =
        r#"{"state":"closed","merged":true,"merged_at":"2026-11-19T00:00:00Z"}"#;

    #[test]
    fn merge_confirm_deletes_once_github_reports_merged() {
        assert_eq!(confirm_over(vec![gh_read(0, MERGED_PULL, "")]), (true, 1));
        assert_eq!(
            confirm_over(vec![
                gh_read(0, OPEN_PULL, ""),
                Err(AppError::Timeout(5)),
                gh_read(0, MERGED_PULL, ""),
            ]),
            (true, 3)
        );
    }

    #[test]
    fn merge_confirm_leaves_the_branch_when_never_reported_merged() {
        assert_eq!(
            confirm_over((0..4).map(|_| gh_read(0, OPEN_PULL, "")).collect()),
            (false, 4)
        );
    }

    #[test]
    fn merge_confirm_leaves_the_branch_when_every_read_fails() {
        let failed = || -> Vec<AppResult<GhOutput>> {
            vec![
                Err(AppError::Gh("HTTP 502".into())),
                gh_read(1, MERGED_PULL, "gh: rate limit"),
                gh_read(0, "not json", ""),
                Err(AppError::GhNotFound),
            ]
        };
        assert_eq!(confirm_over(failed()), (false, 4));
    }

    #[test]
    fn gh_names_merge_queue_matches_only_gh_queue_lines() {
        for (stderr, expected) in [
            (
                "! The merge strategy for main is set by the merge queue\n",
                true,
            ),
            (
                "! The merge strategy for release/1.x is set by the merge queue\r\n",
                true,
            ),
            ("! Pull request o/r#5 is already queued to merge\n", true),
            ("! Pull request o/r#55 is already queued to merge\n", false),
            ("! Pull request o/r#5 was already merged\n", false),
            (
                "--subject=The merge strategy for main is set by the merge queue\n",
                false,
            ),
            (
                "✓ Pull request o/r#5 will be added to the merge queue for main when ready\n",
                false,
            ),
            ("", false),
        ] {
            assert_eq!(gh_names_merge_queue(5, stderr), expected, "{stderr:?}");
        }
    }

    #[test]
    fn merge_precheck_outcome_refuses_all_but_an_open_or_unknown_pull_request() {
        let outcome = |body: &str| gh_merge_precheck_outcome(gh_read(0, body, ""));
        let refused = |body: &str| match outcome(body) {
            Err(AppError::Gh(t)) => t,
            other => panic!("{body}: {other:?}"),
        };
        assert!(
            !outcome(r#"{"number":7,"state":"open","merged":false,"merged_at":null}"#).unwrap()
        );
        assert!(outcome(
            r#"{"number":7,"state":"open","stack":{"id":1,"number":7,"position":2,"size":3}}"#
        )
        .unwrap());
        assert_eq!(
            refused(r#"{"state":"closed","merged":false,"merged_at":null}"#),
            GH_CLOSED_REFUSAL
        );
        for merged in [
            r#"{"state":"closed","merged":true,"merged_at":"2026-11-19T00:00:00Z"}"#,
            r#"{"state":"closed","merged_at":"2026-11-19T00:00:00Z"}"#,
            r#"{"state":"closed","merged":true}"#,
            r#"{"state":"open","merged":true}"#,
        ] {
            assert_eq!(refused(merged), GH_MERGED_REFUSAL, "{merged}");
        }
        // Not merged: a false flag, a blank or non-string `merged_at`, a non-bool flag.
        for body in [
            r#"{"state":"closed","merged":"true","merged_at":""}"#,
            r#"{"state":"closed","merged":false,"merged_at":" "}"#,
            r#"{"state":"closed","merged":false,"merged_at":5}"#,
        ] {
            assert_eq!(refused(body), GH_CLOSED_REFUSAL, "{body}");
        }
        // Unknown state goes to the forge.
        for body in [
            r#"{"number":7}"#,
            r#"{"state":5}"#,
            r#"{"state":null}"#,
            "{}",
            r#"{"state":"Closed"}"#,
            r#"{"state":"draft"}"#,
        ] {
            assert!(!outcome(body).unwrap(), "{body}");
        }
        // Not an object, or not JSON: the read didn't answer.
        for body in ["[]", "\"x\"", "null", "5", "not json", ""] {
            let text = refused(body);
            assert_eq!(text.lines().next(), Some(GH_UNCONFIRMED_LEAD), "{body}");
            assert!(text.lines().nth(1).is_some_and(|l| !l.is_empty()), "{body}");
        }
    }

    /// An invalid UTF-8 byte anywhere in the body, the state value included, is a failed
    /// read, never an unknown state that proceeds.
    #[test]
    fn merge_precheck_outcome_refuses_a_body_that_is_not_utf8() {
        for body in [
            &b"{\"state\":\"clos\xFFed\"}"[..],
            b"{\"state\":\"open\",\"title\":\"\xC3\"}",
        ] {
            let read = Ok(GhOutput {
                stdout: body.to_vec(),
                stderr: String::new(),
                code: 0,
            });
            match gh_merge_precheck_outcome(read) {
                Err(AppError::Gh(t)) => {
                    assert_eq!(t.lines().next(), Some(GH_UNCONFIRMED_LEAD), "{body:?}")
                }
                other => panic!("{body:?}: {other:?}"),
            }
        }
    }

    #[test]
    fn merge_precheck_outcome_splits_unreachable_from_unconfirmed() {
        let refused = |read: AppResult<GhOutput>| match gh_merge_precheck_outcome(read) {
            Err(AppError::Gh(t)) => t,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            refused(Err(AppError::Timeout(30))),
            format!("{GH_UNREACHABLE_LEAD}\nGitHub CLI timed out after 30s.")
        );
        let offline = "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com";
        assert_eq!(
            refused(gh_read(1, "", &format!("  {offline}\n"))),
            format!("{GH_UNREACHABLE_LEAD}\n{offline}")
        );
        let refused_conn = r#"Get "https://api.github.com/": dial tcp 140.82.112.6:443: connect: connection refused"#;
        assert_eq!(
            refused(Err(AppError::Gh(refused_conn.into()))),
            format!("{GH_UNREACHABLE_LEAD}\n{refused_conn}")
        );
        // A status-like number inside the quoted request URL is not an HTTP answer.
        for number in [401, 403] {
            let url_conn = format!(
                r#"Get "https://api.github.com/repos/o/r/pulls/{number}": dial tcp 140.82.112.6:443: connect: connection refused"#
            );
            assert_eq!(
                refused(gh_read(1, "", &url_conn)),
                format!("{GH_UNREACHABLE_LEAD}\n{url_conn}")
            );
        }
        // A real 401 answer stays unconfirmed, network words beside it or not.
        for denied in [
            "HTTP 401: Bad credentials (https://api.github.com/repos/o/r/pulls/7)",
            "HTTP 401: Bad credentials (https://api.github.com/repos/o/r/pulls/7)\nerror connecting to api.github.com",
        ] {
            assert_eq!(
                refused(gh_read(1, "", denied)),
                format!("{GH_UNCONFIRMED_LEAD}\n{denied}")
            );
        }
        // A rate limit that also carries network words is not a transport failure.
        let limited = "gh: API rate limit exceeded (HTTP 403)\nerror connecting to api.github.com";
        assert_eq!(
            refused(gh_read(1, "", limited)),
            format!("{GH_UNCONFIRMED_LEAD}\n{limited}")
        );
        assert_eq!(
            refused(gh_read(1, "", "gh: Not Found (HTTP 404)")),
            format!("{GH_UNCONFIRMED_LEAD}\ngh: Not Found (HTTP 404)")
        );
        assert_eq!(
            refused(gh_read(1, "", " ")),
            format!("{GH_UNCONFIRMED_LEAD}\ngh exited with code 1")
        );
        assert_eq!(
            refused(Err(AppError::InvalidArgument("bad".into()))),
            format!("{GH_UNCONFIRMED_LEAD}\nbad")
        );
        assert!(matches!(
            gh_merge_precheck_outcome(Err(AppError::GhNotFound)),
            Err(AppError::GhNotFound)
        ));
    }

    /// Pins the refusal copy; the help guide's merge paragraph paraphrases it.
    #[test]
    fn merge_refusal_consts_keep_their_text() {
        assert_eq!(GH_CLOSED_REFUSAL, "This pull request was closed on GitHub, so nothing was merged. Reopen it if you still want to merge it.");
        assert_eq!(
            GH_MERGED_REFUSAL,
            "This pull request was already merged on GitHub, so there was nothing left to merge."
        );
        assert_eq!(GH_UNREACHABLE_LEAD, "Couldn't reach GitHub to confirm this pull request is still open, so nothing was merged. Try again.");
        assert_eq!(GH_UNCONFIRMED_LEAD, "Couldn't confirm this pull request is still open on GitHub, so nothing was merged. Try again.");
        assert_eq!(GH_TOO_OLD_FOR_MESSAGE, "Merging with an edited message needs GitHub CLI 2.13 or newer, so nothing was merged. Update gh, then merge again.");
    }

    #[test]
    fn merge_refusal_names_a_gh_too_old_for_match_head_commit() {
        let too_old = Some(GH_TOO_OLD_FOR_MESSAGE.to_string());
        assert_eq!(
            classify_gh_merge_refusal("unknown flag: --match-head-commit"),
            too_old
        );
        assert_eq!(
            classify_gh_merge_refusal(
                "unknown flag: --match-head-commit\n\nUsage:  gh pr merge [<number> | <url> | <branch>] [flags]\n\nFlags:\n  -d, --delete-branch   Delete the local and remote branch after merge\n"
            ),
            too_old
        );
        assert_eq!(
            classify_gh_merge_refusal("  unknown flag: --match-head-commit \r\n"),
            too_old
        );
        for other in [
            "unknown flag: --merge",
            "unknown flag: --subject",
            "Usage: see unknown flag: --match-head-commit for details",
            "unknown flag: --match-head-commits",
        ] {
            assert_eq!(classify_gh_merge_refusal(other), None, "{other}");
        }
    }

    #[test]
    fn merge_defaults_query_asks_both_fields_for_its_own_type_and_the_head() {
        for (want, other) in [("SQUASH", "MERGE"), ("MERGE", "SQUASH")] {
            let q = merge_defaults_query(want);
            assert!(
                q.contains(&format!("viewerMergeHeadlineText(mergeType:{want})")),
                "{q}"
            );
            assert!(
                q.contains(&format!("viewerMergeBodyText(mergeType:{want})")),
                "{q}"
            );
            assert!(!q.contains(&format!("mergeType:{other}")), "{q}");
            assert!(
                q.contains("pullRequest(number:$number){ headRefOid viewerMergeHeadlineText"),
                "{q}"
            );
            assert!(!q.contains('"'), "{q}");
        }
    }

    /// The production read asks for its own strategy's merge type and reports the head
    /// that answer carried.
    #[test]
    fn defaults_read_queries_its_strategys_type_and_returns_the_parsed_head() {
        fn wired(scan: &Scan) -> Result<(), String> {
            arms_map_strategies(scan)?;
            let local = |stmt: &str| scan.nodes().kind(Kind::Local).iter().any(|l| l.is(stmt));
            if !local(r#"let query = format!("query={}", merge_defaults_query(merge_type));"#) {
                return Err("no `let query = format!(\"query={}\", ..(merge_type))`".into());
            }
            if !local("let stdout = out.stdout_lossy();") {
                return Err("no `let stdout = out.stdout_lossy()`".into());
            }
            let queries = scan.reach("merge_defaults_query").len();
            if queries != 1 {
                return Err(format!("{queries} merge_defaults_query calls, want 1"));
            }
            // No code identifier holds `head_sha` but the three field names.
            let named = scan.idents("head_sha").len();
            if named != 3 {
                return Err(format!("`head_sha` named {named} times, want 3"));
            }
            let structs = scan.nodes().kind(Kind::Struct);
            let heads: Vec<Node> = structs.iter().filter_map(|s| s.field("head_sha")).collect();
            let none = heads.iter().filter(|h| h.is("None")).count();
            let parsed = heads
                .iter()
                .filter(|h| h.is("merge_defaults_head_from(&stdout)"))
                .count();
            if (heads.len(), none, parsed) != (3, 2, 1) {
                return Err("the heads are not two `None` and the parsed one".into());
            }
            Ok(())
        }
        let name = "gh_pr_merge_message_defaults";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(wired(&Scan::body(name, &body)), Ok(()), "{name}");
        for (what, mutant, clause) in [
            (
                "head",
                body.replacen(
                    "head_sha: merge_defaults_head_from(&stdout)",
                    "head_sha: None",
                    1,
                ),
                "the heads are not two `None` and the parsed one",
            ),
            (
                "type",
                body.replacen(
                    "merge_defaults_query(merge_type)",
                    "merge_defaults_query(\"SQUASH\")",
                    1,
                ),
                "no `let query = format!(\"query={}\", ..(merge_type))`",
            ),
            (
                "arms",
                body.replacen("\"SQUASH\"),", "\"TMP\"),", 1)
                    .replacen("\"MERGE\"),", "\"SQUASH\"),", 1)
                    .replacen("\"TMP\"),", "\"MERGE\"),", 1),
                "no `\"squash\" => (MergeCommitKind::Squash, \"SQUASH\")` arm",
            ),
            (
                "a head_sha read",
                format!("{body};\n    x.head_sha"),
                "`head_sha` named 4 times, want 3",
            ),
            (
                "stdout",
                body.replacen("out.stdout_lossy()", "out.stdout_text()", 1),
                "no `let stdout = out.stdout_lossy()`",
            ),
            (
                "a second query",
                format!("{body};\n    merge_defaults_query(merge_type)"),
                "2 merge_defaults_query calls, want 1",
            ),
            (
                "an annotated query",
                body.replacen("let query = format!", "let query: String = format!", 1),
                "no `let query = format!(\"query={}\", ..(merge_type))`",
            ),
            (
                "an annotated stdout",
                body.replacen("let stdout = ", "let stdout: String = ", 1),
                "no `let stdout = out.stdout_lossy()`",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why =
                wired(&Scan::body(name, &mutant)).expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    #[test]
    fn merge_defaults_head_from_reads_only_a_full_id() {
        let head = "c3bcab13".repeat(5);
        let body = |field: &str| {
            format!(
                r#"{{"data":{{"repository":{{"pullRequest":{{{field}"viewerMergeHeadlineText":"t","viewerMergeBodyText":"b"}}}}}}}}"#
            )
        };
        assert_eq!(
            merge_defaults_head_from(&body(&format!(r#""headRefOid":"{head}","#))),
            Some(head.clone())
        );
        for field in [
            String::new(),
            r#""headRefOid":null,"#.to_string(),
            r#""headRefOid":"","#.to_string(),
            r#""headRefOid":"c3bcab1","#.to_string(),
            format!(r#""headRefOid":"{}","#, "a".repeat(64)),
            format!(r#""headRefOid":"{}","#, "z".repeat(40)),
            r#""headRefOid":42,"#.to_string(),
        ] {
            assert_eq!(merge_defaults_head_from(&body(&field)), None, "{field}");
        }
        assert_eq!(merge_defaults_head_from("not json"), None);
        assert_eq!(
            merge_defaults_head_from(r#"{"data":{"repository":{"pullRequest":null}}}"#),
            None
        );
    }

    #[test]
    fn gh_merge_stdin_normalises_the_body() {
        assert_eq!(gh_merge_stdin(None), "");
        assert_eq!(
            gh_merge_stdin(Some(&msg("t", "\r\n\nb\r\nc \t\r\n"))),
            "b\nc"
        );
        assert_eq!(gh_merge_stdin(Some(&msg("t", ""))), "");
    }

    #[test]
    fn stacked_message_refusal_refuses_only_a_stacked_message() {
        let m = msg("t", "");
        assert!(stacked_message_refusal(false, None).is_ok());
        assert!(stacked_message_refusal(false, Some(&m)).is_ok());
        assert!(stacked_message_refusal(true, None).is_ok());
        match stacked_message_refusal(true, Some(&m)) {
            Err(AppError::InvalidArgument(text)) => assert_eq!(
                text,
                "A stacked pull request merges through its stack and can land several pull requests, so it can't take a custom commit message. Merge it without one."
            ),
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn github_refuses_an_unknown_strategy_before_any_slot_row() {
        let messages = MergeMessages {
            squash: Some(msg("t", "")),
            merge: None,
        };
        match gh_pr_merge(
            "C:/nonexistent".into(),
            1,
            "fast_forward".into(),
            false,
            None,
            None,
            messages,
        )
        .await
        .map(|_| ())
        {
            Err(AppError::InvalidArgument(text)) => {
                assert_eq!(text, "unknown merge strategy: fast_forward")
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn defaults_read_answers_rebase_without_a_call_and_refuses_unknown_names() {
        let d = gh_pr_merge_message_defaults("C:/nonexistent", 1, "rebase", None)
            .await
            .unwrap();
        assert!(d.commits.is_empty());
        assert_eq!(d.reason, Some(NoMergeMessageReason::Rebase));
        assert!(matches!(
            gh_pr_merge_message_defaults("C:/nonexistent", 1, "octopus", None).await,
            Err(AppError::InvalidArgument(_))
        ));
    }

    #[test]
    fn merge_message_default_outcome_keeps_failures_apart_from_unknown() {
        let ok = r#"{"data":{"repository":{"pullRequest":{"viewerMergeHeadlineText":" feat: x (#7) ","viewerMergeBodyText":"* one\n* two\n"}}}}"#;
        assert_eq!(
            merge_message_default_outcome(0, ok, "").unwrap(),
            Some(msg("feat: x (#7)", "* one\n* two"))
        );
        let empty = r#"{"data":{"repository":{"pullRequest":{"viewerMergeHeadlineText":"  ","viewerMergeBodyText":"b"}}}}"#;
        assert_eq!(merge_message_default_outcome(0, empty, "").unwrap(), None);
        let null = r#"{"data":{"repository":{"pullRequest":{"viewerMergeHeadlineText":null,"viewerMergeBodyText":"b"}}}}"#;
        assert_eq!(merge_message_default_outcome(0, null, "").unwrap(), None);
        // A body that isn't a string is unknown, never an exact blank body.
        for body in [
            "",
            r#","viewerMergeBodyText":null"#,
            r#","viewerMergeBodyText":42"#,
            r#","viewerMergeBodyText":["b"]"#,
        ] {
            let stdout = format!(
                r#"{{"data":{{"repository":{{"pullRequest":{{"viewerMergeHeadlineText":"t"{body}}}}}}}}}"#
            );
            assert_eq!(
                merge_message_default_outcome(0, &stdout, "").unwrap(),
                None,
                "{stdout}"
            );
        }
        let blank = r#"{"data":{"repository":{"pullRequest":{"viewerMergeHeadlineText":"t","viewerMergeBodyText":""}}}}"#;
        assert_eq!(
            merge_message_default_outcome(0, blank, "").unwrap(),
            Some(msg("t", ""))
        );
        // A rate limit that also names the missing field stays a failure.
        let limited = "gh: Too Many Requests (HTTP 429)\ngh: Field 'viewerMergeHeadlineText' doesn't exist on type 'PullRequest'";
        assert!(matches!(
            merge_message_default_outcome(1, "", limited),
            Err(AppError::Gh(_))
        ));
        let null_pr = r#"{"data":{"repository":{"pullRequest":null}}}"#;
        assert!(matches!(
            merge_message_default_outcome(0, null_pr, ""),
            Err(AppError::Gh(t)) if t == "GitHub returned no pull request for the default commit message."
        ));
        assert!(matches!(
            merge_message_default_outcome(0, "not json", ""),
            Err(AppError::Gh(_))
        ));
        // The one non-zero exit that answers: a server without the viewer-merge fields.
        let old = "gh: Field 'viewerMergeHeadlineText' doesn't exist on type 'PullRequest'";
        assert_eq!(merge_message_default_outcome(1, "", old).unwrap(), None);
        // The exemption needs both halves: either one alone stays a failure.
        for half in [
            "gh: Field 'headRefOid' doesn't exist on type 'PullRequest'",
            "gh: Resource not accessible by integration (viewerMergeHeadlineText)",
        ] {
            assert!(
                matches!(classify_gh_failure(half), GhFailure::Answered),
                "{half}"
            );
            assert!(
                matches!(
                    merge_message_default_outcome(1, "", half),
                    Err(AppError::Gh(ref t)) if t == half.trim()
                ),
                "{half}"
            );
        }
        for stderr in [
            "gh: Too Many Requests (HTTP 429)",
            "error connecting to api.github.com: dial tcp: lookup api.github.com: no such host",
            "gh: Bad credentials (HTTP 401)",
        ] {
            assert!(
                matches!(
                    merge_message_default_outcome(1, "", stderr),
                    Err(AppError::Gh(_))
                ),
                "{stderr}"
            );
        }
        assert!(matches!(
            merge_message_default_outcome(1, "", ""),
            Err(AppError::Gh(t)) if t == "gh exited with code 1"
        ));
    }

    const RUN: [&str; 5] = [
        "Some(&repo_path)",
        "host",
        "&argv",
        "&stdin",
        "GH_NETWORK_TIMEOUT",
    ];

    /// The run is the one stdin runner, fed both halves of the built request.
    fn run_takes_the_request(scan: &Scan) -> Result<(), String> {
        // The bind's initializer is the request call's own outermost link, so no wrapper
        // reshapes the pair.
        let call = scan.calls("gh_merge_request").first();
        let request = call.and_then(|c| {
            let whole = c.chain().last().map_or(c.at(), |l| l.at());
            c.stmt().filter(|s| {
                s.kind() == Kind::Local
                    && s.text().starts_with(&tokens("let (argv, stdin) ="))
                    && c.path() == "gh_merge_request"
                    && s.expr().is_some_and(|e| e.at() == whole)
            })
        });
        let request = request.ok_or("no `let (argv, stdin) = gh_merge_request(..)`")?;
        for flag in ["--body", "-b", "--delete-branch"] {
            if scan.lits().iter().any(|l| l.value() == Some(flag)) {
                return Err(format!("a {flag:?} literal"));
            }
        }
        let runs = scan.reach("run_gh_input_raw_on_host");
        let Some(run) = runs.first().filter(|_| runs.len() == 1) else {
            return Err(format!(
                "{} run_gh_input_raw_on_host calls, want 1",
                runs.len()
            ));
        };
        let after = run.at().start > request.at().start;
        let named = run.kind() == Kind::Call && run.is_named("run_gh_input_raw_on_host");
        if !(named && after && run.args_are(&RUN)) {
            return Err("the run is not `run_gh_input_raw_on_host(.., &argv, &stdin, ..)` after the request".into());
        }
        if !scan.reach("run_gh_raw").is_empty() {
            return Err("a run_gh_raw call".into());
        }
        // Only the `?` follows the call: a method between them could reshape the pair.
        if call.is_some_and(|c| c.chain_names() != ["?"]) {
            return Err("the request is not `gh_merge_request(..)?`".into());
        }
        Ok(())
    }

    const SLOT: &str = "crate::forge::single_commit_message(&strategy, &[\"rebase\"], messages)?";

    /// Where a call names its callee: a method's name follows its receiver, so it sits after
    /// anything the receiver holds.
    /// A call or method read by token shape panics on its receiver read (none today), failing
    /// closed.
    fn named_at(n: Node<'_>) -> usize {
        n.receiver().map_or(n.at().start, |r| r.at().end)
    }

    fn slot_after_strategy(scan: &Scan) -> Result<(), String> {
        let rebase = scan.lits().filter(|l| l.value() == Some("--rebase"));
        let slots = scan.reach("single_commit_message").filter(|c| {
            c.args_are(&["&strategy", "&[\"rebase\"]", "messages"])
                && c.chain_names().first().map(String::as_str) == Some("?")
        });
        let order = (
            rebase.first().map(|l| l.at().start),
            slots.iter().map(named_at).min(),
            scan.reach("lens_remote").iter().map(named_at).min(),
        );
        if !matches!(order, (Some(a), Some(b), Some(c)) if a < b && b < c) {
            return Err("`--rebase`, the message slot and the lens remote out of order".into());
        }
        let locals = scan.nodes().kind(Kind::Local);
        if !locals
            .iter()
            .any(|l| l.is(&format!("let message = {SLOT};")))
        {
            return Err(format!("no `let message = {SLOT};`"));
        }
        Ok(())
    }

    fn stacked_refused_before_async(scan: &Scan) -> Result<(), String> {
        // The refusal is its own `;` statement, so a scrutinee or tail form never counts.
        let refusals = scan.reach("stacked_message_refusal").filter(|c| {
            c.args_are(&["true", "message.as_ref()"])
                && c.chain_names() == ["?"]
                && c.stmt().is_some_and(|s| {
                    s.has_semi() && s.expr().map(|e| e.at()) == c.chain().last().map(|t| t.at())
                })
        });
        let order = (
            scan.calls("gh_merge_precheck")
                .first()
                .map(|c| c.at().start),
            refusals.iter().map(named_at).min(),
            scan.reach("gh_pr_merge_async").iter().map(named_at).min(),
        );
        if !matches!(order, (Some(a), Some(b), Some(c)) if a < b && b < c) {
            return Err(
                "the precheck, the stacked refusal and the async merge out of order".into(),
            );
        }
        Ok(())
    }

    /// The request is built from the slot the merge chose, never from nothing, and from
    /// the sha the merge was handed.
    const REQUEST: [&str; 3] = [
        "&[\"pr\", \"merge\", &n, method, \"--repo\", &slug]",
        "message.as_ref()",
        "sha.as_deref()",
    ];

    fn request_from_the_slot(scan: &Scan) -> Result<(), String> {
        let Some(request) = scan.calls("gh_merge_request").first() else {
            return Err("a `gh_merge_request` call".into());
        };
        if !request.args_are(&REQUEST) {
            return Err("the first request built from the merge's slot and sha".into());
        }
        Ok(())
    }

    #[test]
    fn gh_pr_merge_sends_the_message_through_stdin_after_its_checks() {
        let name = "gh_pr_merge";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        let scan = Scan::body(name, &body);
        assert_eq!(run_takes_the_request(&scan), Ok(()), "{name}");
        for (what, from, to) in [
            (
                "qualified",
                "= gh_merge_request(",
                "= alternate::gh_merge_request(",
            ),
            ("annotated", "let (argv, stdin) =", "let (argv, stdin): _ ="),
        ] {
            let mutant = body.replacen(from, to, 1);
            assert_ne!(mutant, body, "{name}: {what}");
            let why = run_takes_the_request(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: a {what} bind must flip"));
            assert_eq!(
                why, "no `let (argv, stdin) = gh_merge_request(..)`",
                "{name}: {what}: {why}"
            );
        }
        assert_eq!(slot_after_strategy(&scan), Ok(()), "{name}");
        assert_eq!(stacked_refused_before_async(&scan), Ok(()), "{name}");
        assert_eq!(request_from_the_slot(&scan), Ok(()), "{name}");
        assert_eq!(stacked_on_its_branch(&scan), Ok(()), "{name}");
        let unbound = crate::source_scan::open_text(&scan)
            .replace("let (queued, stacked)", "let (queued, other)");
        assert_eq!(
            stacked_on_its_branch(&Scan::body(name, &unbound)),
            Err("no `let (queued, stacked)`".into()),
            "{name}: no pair"
        );

        // The runner controls splice the run's own nodes, so a reflowed call takes each edit too.
        let run_mutants = |text: &str| {
            let s = Scan::body(name, text);
            let run = s.calls("run_gh_input_raw_on_host").expect_first();
            let start = run.at().start;
            let first = run.arg(0).expect("the run's first argument").at().start;
            let stdin = run.arg(3).expect("the run's stdin argument").at();
            [
                (
                    "leaked",
                    spliced(text, first..first, "\"--body\", "),
                    "a \"--body\" literal",
                ),
                (
                    "stdin",
                    spliced(text, stdin.start..stdin.end, "\"\""),
                    "the run is not `run_gh_input_raw_on_host(.., &argv, &stdin, ..)` after the request",
                ),
                (
                    "a method-form run",
                    spliced(text, start..start, "x."),
                    "the run is not `run_gh_input_raw_on_host(.., &argv, &stdin, ..)` after the request",
                ),
                (
                    "a longer-named run",
                    spliced(text, start..start, "x"),
                    "the run is not `run_gh_input_raw_on_host(.., &argv, &stdin, ..)` after the request",
                ),
            ]
        };
        let call = scan.calls("run_gh_input_raw_on_host").expect_first().at();
        let reflowed = format!(
            "{}{}{}",
            &body[..call.start],
            body[call.clone()]
                .replacen('(', "(\n                ", 1)
                .replace(", ", ",\n                "),
            &body[call.end..]
        );
        assert_ne!(reflowed, body);
        assert_eq!(
            run_takes_the_request(&Scan::body(name, &reflowed)),
            Ok(()),
            "{name}: a reflowed run"
        );
        for base in [&body, &reflowed] {
            for (what, mutant, clause) in run_mutants(base) {
                assert_ne!(&mutant, base, "{name}: {what}");
                let why = run_takes_the_request(&Scan::body(name, &mutant))
                    .expect_err(&format!("{name}: {what} must flip"));
                assert_eq!(why, clause, "{name}: {what}: {why}");
            }
        }
        for (what, mutant, clause) in [
            (
                "runner",
                body.replacen("run_gh_input_raw_on_host(", "run_gh_raw_on_host(", 1),
                "0 run_gh_input_raw_on_host calls, want 1",
            ),
            (
                "a second run",
                format!("{body};\n    run_gh_input_raw_on_host(x)"),
                "2 run_gh_input_raw_on_host calls, want 1",
            ),
            (
                "the request after the run",
                format!(
                    "{};\n    let (argv, stdin) = gh_merge_request(x);",
                    body.replacen(
                        "let (argv, stdin) = gh_merge_request(",
                        "let (argv, stdin) = request(",
                        1
                    )
                ),
                "the run is not `run_gh_input_raw_on_host(.., &argv, &stdin, ..)` after the request",
            ),
            (
                "a run_gh_raw call",
                format!("{body};\n    run_gh_raw(x)"),
                "a run_gh_raw call",
            ),
            (
                "a request mapped before its bind",
                {
                    let c = scan.calls("gh_merge_request").expect_first().at();
                    format!(
                        "{}Result::map({}, |(argv, _)| (argv, String::new())){}",
                        &body[..c.start],
                        &body[c.clone()],
                        &body[c.end..]
                    )
                },
                "no `let (argv, stdin) = gh_merge_request(..)`",
            ),
            (
                "a request mapped by method before its `?`",
                {
                    let c = scan.calls("gh_merge_request").expect_first().at();
                    spliced(
                        &body,
                        c.end..c.end,
                        ".map(|(argv, _)| (argv, String::new()))",
                    )
                },
                "the request is not `gh_merge_request(..)?`",
            ),
            (
                "the request unpinned",
                body.replacen("let (argv, stdin)", "let (argv, input)", 1),
                "no `let (argv, stdin) = gh_merge_request(..)`",
            ),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = run_takes_the_request(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }

        let slot = format!("let message = {SLOT};\n    ");
        let moved = body.replacen(&slot, "", 1).replacen(
            "let method = match",
            &format!("{slot}let method = match"),
            1,
        );
        let renamed = body.replacen(
            "let message = crate::forge::",
            "let msg = crate::forge::",
            1,
        );
        let annotated = body.replacen(
            "let message = crate::forge::",
            "let message: Option<String> = crate::forge::",
            1,
        );
        // A slot method whose receiver holds the lens remote sits past that remote.
        let held = body.replacen(
            "let message = crate::forge::",
            "let _ = (lens_remote(x), 0).single_commit_message(&strategy, &[\"rebase\"], messages)?;\n    let message = crate::forge::",
            1,
        );
        for (what, mutant, clause) in [
            ("moved", moved, "`--rebase`, the message slot and the lens remote out of order"),
            ("renamed", renamed, "no `let message = crate::forge::single_commit_message(&strategy, &[\"rebase\"], messages)?;`"),
            ("annotated", annotated, "no `let message = crate::forge::single_commit_message(&strategy, &[\"rebase\"], messages)?;`"),
            ("receiver-held", held, "`--rebase`, the message slot and the lens remote out of order"),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = slot_after_strategy(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }

        let refusal = "            stacked_message_refusal(true, message.as_ref())?;\n";
        let attempt = "            let result = gh_pr_merge_async(&repo_path, &target, number, &strategy).await?;\n";
        let late =
            body.replacen(refusal, "", 1)
                .replacen(attempt, &format!("{attempt}{refusal}"), 1);
        let unflagged = body.replacen(
            "stacked_message_refusal(true,",
            "stacked_message_refusal(false,",
            1,
        );
        let scrutinee = body.replacen(
            refusal,
            "            match stacked_message_refusal(true, message.as_ref())? {\n                _ => {}\n            }\n",
            1,
        );
        // A refusal method whose receiver holds the async merge sits past that merge.
        let held = body.replacen(
            refusal,
            &format!(
                "            let _ = (gh_pr_merge_async(x), 0).stacked_message_refusal(true, message.as_ref())?;\n{refusal}"
            ),
            1,
        );
        for (what, mutant) in [
            ("late", late),
            ("unflagged", unflagged),
            ("a scrutinee", scrutinee),
            ("receiver-held", held),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = stacked_refused_before_async(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "the precheck, the stacked refusal and the async merge out of order",
                "{name}: {what}: {why}"
            );
        }

        let from_the_slot = |s: &Scan| request_from_the_slot(s);
        for slot in ["message.as_ref(),", "sha.as_deref(),"] {
            flips(
                &from_the_slot,
                &scan,
                &body.replacen(slot, "None,", 1),
                slot,
                "the first request built from the merge's slot and sha",
            );
        }
        flips(
            &from_the_slot,
            &scan,
            &body.replace("gh_merge_request(", "gh_other_request("),
            "a request from another builder",
            "a `gh_merge_request` call",
        );

        // `stacked` is true on the stack branch and false on the plain one.
        let swapped = body
            .replacen("(queued, true)", "(queued, @@)", 1)
            .replacen("(false, false)", "(false, true)", 1)
            .replacen("(queued, @@)", "(queued, false)", 1);
        assert_ne!(swapped, body, "{name}");
        let why = stacked_on_its_branch(&Scan::body(name, &swapped))
            .expect_err(&format!("{name}: swapped must flip"));
        assert_eq!(
            why, "the async merge, `(queued, true)`, the request and `(false, false)` out of order",
            "{name}: {why}"
        );
        // A request method whose receiver holds `(false, false)` sits past that tuple.
        let request = "let (argv, stdin) = gh_merge_request(";
        let held = body.replacen(
            request,
            &format!("let _ = ((false, false), 0).gh_merge_request(x);\n        {request}"),
            1,
        );
        assert_ne!(held, body, "{name}");
        let why = stacked_on_its_branch(&Scan::body(name, &held))
            .expect_err(&format!("{name}: a receiver-held request must flip"));
        assert_eq!(
            why, "the async merge, `(queued, true)`, the request and `(false, false)` out of order",
            "{name}: {why}"
        );
        let bracketed = body.replacen(PLAIN, BRACKETED, 1);
        assert_ne!(bracketed, body, "{name}: a bracket macro's pair");
        let why = stacked_on_its_branch(&Scan::body(name, &bracketed))
            .expect_err(&format!("{name}: a bracket macro's pair must flip"));
        assert_eq!(
            why, "the async merge, `(queued, true)`, the request and `(false, false)` out of order",
            "{name}: {why}"
        );
    }

    /// The plain merge arm's value, and a mutant whose `vec!` holds that pair while the arm
    /// returns another.
    const PLAIN: &str = "(false, false)\n";
    const BRACKETED: &str = "{ let _ = vec![false, false]; (true, false) }\n";

    const PRECHECK: &str = "gh_merge_precheck(&repo_path, &target, number).await?";

    /// The state read is the first statement of the captured attempt, ahead of both
    /// merge runs, and its verdict alone picks the stack branch.
    fn state_read_first(scan: &Scan) -> Result<(), String> {
        let is_read = |l: &Node| l.is(&format!("let stacked_probe = {PRECHECK};"));
        let asyncs = scan.nodes().kind(Kind::Async);
        // The attempt is the Local `let outcome = <async block>.await`, its own awaited operand.
        // A plain `async {` block: a `move` block would take the attempt's captures.
        let attempt = asyncs.iter().find(|a| {
            a.text()
                .strip_prefix("async")
                .is_some_and(|rest| rest.trim_start().starts_with('{'))
                && a.stmt().is_some_and(|s| {
                    s.kind() == Kind::Local
                        && s.text().starts_with(&tokens("let outcome ="))
                        && s.else_body().is_none()
                        && s.expr().is_some_and(|e| {
                            e.kind() == Kind::Await && e.expr().is_some_and(|x| x.at() == a.at())
                        })
                })
        });
        let attempt = attempt.ok_or("no `let outcome = async { .. }`")?;
        let read = attempt.stmts().first().filter(|s| is_read(s));
        let read = read.ok_or("the attempt does not open with the state read")?;
        let locals = scan.nodes().kind(Kind::Local);
        if locals.iter().find(|l| is_read(l)).map(|l| l.at()) != Some(read.at()) {
            return Err("a state read ahead of the attempt's".into());
        }
        let after = |name: &str| {
            let runs = scan.reach(name);
            runs.first().is_some_and(|r| read.at().start < r.at().start)
        };
        if !(after("gh_pr_merge_async") && after("run_gh_input_raw_on_host")) {
            return Err("a merge run ahead of the state read".into());
        }
        let picks = locals.iter().any(|l| {
            l.pat() == Some(tokens("(queued, stacked)"))
                && l.text().starts_with(&tokens("let (queued, stacked) ="))
                && l.expr().is_some_and(|e| {
                    e.kind() == Kind::If && e.cond().is_some_and(|c| c.is("stacked_probe"))
                })
        });
        if !picks {
            return Err("no `let (queued, stacked) = if stacked_probe { .. }`".into());
        }
        Ok(())
    }

    #[test]
    fn gh_pr_merge_reads_state_before_any_merge() {
        let name = "gh_pr_merge";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(state_read_first(&Scan::body(name, &body)), Ok(()), "{name}");
        let read = format!("        let stacked_probe = {PRECHECK};\n");
        let removed = body.replacen(&read, "", 1);
        let moved = {
            let run = removed.find("run_gh_input_raw_on_host(").unwrap();
            let at = run + removed[run..].find(";\n").unwrap() + 2;
            spliced(&removed, at..at, &read)
        };
        let fail_open = body.replacen(
            PRECHECK,
            "gh_merge_precheck(&repo_path, &target, number).await.unwrap_or(false)",
            1,
        );
        let annotated = body.replacen(
            "let stacked_probe = gh_merge",
            "let stacked_probe: bool = gh_merge",
            1,
        );
        for (what, mutant) in [
            ("removed", removed),
            ("moved", moved),
            ("fail-open", fail_open),
            ("annotated", annotated),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = state_read_first(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(
                why, "the attempt does not open with the state read",
                "{name}: {what}: {why}"
            );
        }
        let boxed = {
            let scan = Scan::body(name, &body);
            let block = scan
                .nodes()
                .kind(Kind::Async)
                .iter()
                .find(|a| {
                    a.stmt()
                        .is_some_and(|s| s.text().starts_with(&tokens("let outcome =")))
                })
                .unwrap_or_else(|| panic!("{name}: no `let outcome` async block"))
                .at();
            let inner = &body[block.clone()];
            spliced(&body, block.start..block.end, &format!("Box::pin({inner})"))
        };
        assert_ne!(boxed, body);
        let why = state_read_first(&Scan::body(name, &boxed))
            .expect_err(&format!("{name}: a boxed attempt must flip"));
        assert_eq!(why, "no `let outcome = async { .. }`", "{name}");
        // An annotated attempt and a let-else attempt are no plain `let outcome = ..;`.
        let local = Scan::body(name, &body)
            .nodes()
            .kind(Kind::Async)
            .iter()
            .find_map(|a| {
                a.stmt()
                    .filter(|s| s.text().starts_with(&tokens("let outcome =")))
            })
            .unwrap_or_else(|| panic!("{name}: no `let outcome` Local"))
            .at();
        assert!(body[local.clone()].ends_with(';'), "{name}");
        let annotated = body.replacen("let outcome = async {", "let outcome: _ = async {", 1);
        let let_else = spliced(&body, local.end - 1..local.end, " else { unreachable!() };");
        let moved_block = body.replacen("let outcome = async {", "let outcome = async move {", 1);
        for (what, mutant) in [
            ("an annotated attempt", annotated),
            ("a let-else attempt", let_else),
            ("a `move` attempt", moved_block),
        ] {
            assert_ne!(mutant, body, "{name}: {what}");
            let why = state_read_first(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, "no `let outcome = async { .. }`", "{name}: {what}");
        }
        // The stack pick reads whole up to its `=`, so an annotated binding is not it.
        let typed_pick = body.replacen(
            "let (queued, stacked) = if",
            "let (queued, stacked): (bool, bool) = if",
            1,
        );
        assert_ne!(typed_pick, body);
        let why = state_read_first(&Scan::body(name, &typed_pick))
            .expect_err(&format!("{name}: an annotated stack pick must flip"));
        assert_eq!(
            why, "no `let (queued, stacked) = if stacked_probe { .. }`",
            "{name}: an annotated stack pick"
        );
        // A read or a merge run ahead of the attempt, the attempt's own read kept.
        let attempt = "    let outcome = async {";
        let early_merge = "    gh_pr_merge_async(&repo_path, &target, number, &strategy).await?;\n";
        for (what, ahead, clause) in [
            (
                "an earlier read",
                format!("    let stacked_probe = {PRECHECK};\n"),
                "a state read ahead of the attempt's",
            ),
            (
                "an earlier merge",
                early_merge.to_string(),
                "a merge run ahead of the state read",
            ),
        ] {
            let mutant = body.replacen(attempt, &format!("{ahead}{attempt}"), 1);
            assert_ne!(mutant, body, "{name}: {what}");
            let why = state_read_first(&Scan::body(name, &mutant))
                .expect_err(&format!("{name}: {what} must flip"));
            assert_eq!(why, clause, "{name}: {what}: {why}");
        }
    }

    fn stacked_on_its_branch(scan: &Scan) -> Result<(), String> {
        let start = |n: Nodes| n.first().map(|x| x.at().start);
        let order = (
            start(scan.calls("gh_pr_merge_async")),
            start(group_like(scan, "(queued, true)", &["queued", "true"])),
            scan.reach("gh_merge_request").iter().map(named_at).min(),
            start(group_like(scan, "(false, false)", &["false", "false"])),
        );
        if !matches!(order, (Some(a), Some(b), Some(c), Some(d)) if a < b && b < c && c < d) {
            return Err(
                "the async merge, `(queued, true)`, the request and `(false, false)` out of order"
                    .into(),
            );
        }
        let locals = scan.nodes().kind(Kind::Local);
        if !locals
            .iter()
            .any(|l| l.pat() == Some(tokens("(queued, stacked)")))
        {
            return Err("no `let (queued, stacked)`".into());
        }
        Ok(())
    }

    #[test]
    fn forge_pr_merge_hands_its_sha_to_the_github_arm() {
        const ARM: [&str; 7] = [
            "repo_path",
            "number",
            "strategy",
            "delete_branch",
            "sha",
            "lens",
            "messages",
        ];
        let name = "forge_pr_merge";
        let hands_the_sha = |scan: &Scan| -> Result<(), String> {
            let arms = scan.calls("crate::github::pr::gh_pr_merge");
            if arms.is_empty() {
                return Err("a `crate::github::pr::gh_pr_merge` arm".into());
            }
            if !arms.iter().any(|c| c.args_are(&ARM)) {
                return Err("an arm handing on the merge's arguments, its sha included".into());
            }
            Ok(())
        };
        let body =
            crate::github::repo_meta::tests::wiring_body(include_str!("../forge/mod.rs"), name);
        let scan = Scan::body(name, &body);
        assert_eq!(hands_the_sha(&scan), Ok(()), "{name}");
        let arm = scan.calls("crate::github::pr::gh_pr_merge").first();
        let sha = arm.and_then(|c| c.arg(4)).unwrap();
        let dropped = spliced(&body, sha.at().start..sha.at().end, "None");
        flips(
            &hands_the_sha,
            &scan,
            &dropped,
            "a dropped sha",
            "an arm handing on the merge's arguments, its sha included",
        );
        flips(
            &hands_the_sha,
            &scan,
            &body.replace(
                "crate::github::pr::gh_pr_merge(",
                "crate::github::pr::gh_pr_land(",
            ),
            "another merge arm",
            "a `crate::github::pr::gh_pr_merge` arm",
        );
    }

    /// Each strategy maps to its own merge type through an unguarded arm of the first
    /// `match strategy`; an arm's trailing comma is no part of its body.
    fn arms_map_strategies(scan: &Scan) -> Result<(), String> {
        // Only that match's direct arms count, for the bodies and the order alike: a match
        // nested in an arm's body adds none, so a decoy there can't stand in for a strategy.
        let mut matches: Vec<_> = scan
            .nodes()
            .kind(Kind::Match)
            .filter(|m| m.expr().is_some_and(|e| e.is("strategy")))
            .iter()
            .collect();
        matches.sort_by_key(|m| m.at().start);
        let Some(m) = matches.first() else {
            return Err("no `match strategy`".into());
        };
        let mut arms: Vec<_> = scan
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.parent().as_ref() == Some(m))
            .iter()
            .collect();
        arms.sort_by_key(|a| a.at().start);
        for (pat, kind) in [
            ("\"squash\"", "(MergeCommitKind::Squash, \"SQUASH\")"),
            ("\"merge\"", "(MergeCommitKind::Merge, \"MERGE\")"),
        ] {
            let found = arms.iter().any(|a| {
                a.pat() == Some(tokens(pat))
                    && a.guard().is_none()
                    && a.body().is_some_and(|b| b.is(kind))
            });
            if !found {
                return Err(format!("no `{pat} => {kind}` arm"));
            }
        }
        // Exactly its four unguarded arms, in order, so no earlier or guarded arm can take a
        // strategy's merge type.
        let pats: Vec<_> = arms
            .iter()
            .map(|a| (a.pat(), a.guard().is_none()))
            .collect();
        if pats != STRATEGY_ARMS.map(|p| (Some(tokens(p)), true)) {
            return Err(STRATEGY_ORDER.into());
        }
        Ok(())
    }

    const STRATEGY_ARMS: [&str; 4] = ["\"squash\"", "\"merge\"", "\"rebase\"", "_"];
    const STRATEGY_ORDER: &str =
        "the `match strategy` arms are not \"squash\", \"merge\", \"rebase\", _, unguarded";

    #[test]
    fn defaults_read_maps_each_strategy_to_its_own_merge_type() {
        let name = "gh_pr_merge_message_defaults";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("pr.rs"), name);
        assert_eq!(
            arms_map_strategies(&Scan::body(name, &body)),
            Ok(()),
            "{name}"
        );
        let unmatched = body.replace("match strategy", "match other");
        assert_ne!(unmatched, body, "{name}");
        assert_eq!(
            arms_map_strategies(&Scan::body(name, &unmatched)),
            Err("no `match strategy`".into()),
            "{name}: no match"
        );
        let swapped = body
            .replacen("\"SQUASH\"),", "\"TMP\"),", 1)
            .replacen("\"MERGE\"),", "\"SQUASH\"),", 1)
            .replacen("\"TMP\"),", "\"MERGE\"),", 1);
        assert_ne!(swapped, body, "{name}");
        let why = arms_map_strategies(&Scan::body(name, &swapped))
            .expect_err(&format!("{name}: swapped must flip"));
        assert_eq!(
            why, "no `\"squash\" => (MergeCommitKind::Squash, \"SQUASH\")` arm",
            "{name}: {why}"
        );
        let guarded = body.replacen(
            "\"squash\" => (MergeCommitKind::Squash, \"SQUASH\"),",
            "\"squash\" if false => (MergeCommitKind::Squash, \"SQUASH\"),",
            1,
        );
        assert_ne!(guarded, body, "{name}");
        let why = arms_map_strategies(&Scan::body(name, &guarded))
            .expect_err(&format!("{name}: a guarded arm must flip"));
        assert_eq!(
            why, "no `\"squash\" => (MergeCommitKind::Squash, \"SQUASH\")` arm",
            "{name}: {why}"
        );
        let squash_arm = Scan::body(name, &body)
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("\"squash\"")))
            .expect_one()
            .at();
        let guarded_ahead = spliced(
            &body,
            squash_arm.start..squash_arm.start,
            "\"squash\" if true => (MergeCommitKind::Merge, \"MERGE\"),\n        ",
        );
        assert_eq!(
            arms_map_strategies(&Scan::body(name, &guarded_ahead)),
            Err(STRATEGY_ORDER.to_string()),
            "{name}: a guarded squash-to-merge arm ahead must flip"
        );
        let fallback = Scan::body(name, &body)
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("_")))
            .expect_first()
            .body()
            .unwrap_or_else(|| panic!("{name}: the `_` arm's body"))
            .at()
            .start
            + 1;
        let nested = spliced(
            &body,
            fallback..fallback,
            " match strategy.is_empty() { true => {} false => {} }",
        );
        assert_eq!(
            arms_map_strategies(&Scan::body(name, &nested)),
            Ok(()),
            "{name}: a match nested in the `_` arm must hold"
        );
        let decoy = spliced(
            &body,
            fallback..fallback,
            " match other { \"squash\" => (MergeCommitKind::Squash, \"SQUASH\"), _ => {} }",
        )
        .replacen(
            "\"squash\" => (MergeCommitKind::Squash, \"SQUASH\"),",
            "\"squash\" => (MergeCommitKind::Merge, \"MERGE\"),",
            1,
        );
        let why = arms_map_strategies(&Scan::body(name, &decoy)).expect_err(&format!(
            "{name}: a squash-to-merge arm behind a nested squash decoy must flip"
        ));
        assert_eq!(
            why, "no `\"squash\" => (MergeCommitKind::Squash, \"SQUASH\")` arm",
            "{name}: {why}"
        );
    }
}
