//! Forge session health — anti-flap classification of each hosted-git session (per
//! repo and per account), plus a cancellable `gh`/`glab` re-auth child driver.
//!
//! Anti-flap is load-bearing: a transiently-failing keyring/API makes `gh auth status`
//! report "token invalid" for a minute and then heal, so a `gh` `timeout` state is
//! NEVER Broken and a `gh` `error` must be confirmed by a second probe (~1.5s later);
//! the GitLab arm mirrors that. A rate-limit error is its own state and never
//! triggers a re-probe: another probe spends quota and can only confirm it. No
//! probe reads a credential value, and the reconnect driver truncates + redacts
//! every line it forwards.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::agent::AuthStatus;
use crate::error::{AppError, AppResult};
use crate::forge::glab::{run_glab_raw, GLAB_TIMEOUT};
use crate::forge::model::Provider;
use crate::github::runner::{
    gh_auth_epoch_counter, gh_output_ok, response_header_value, run_gh_raw, split_response,
    GhOutput, GH_TIMEOUT,
};

/// How long to wait before the confirming re-probe of a transient `error`/failure
/// (anti-flap). A single failing probe never yields Broken without this second look.
const REPROBE_DELAY: Duration = Duration::from_millis(1500);

/// Hard ceiling on a reconnect child — a device-flow login the user never completes
/// must not leave a `gh`/`glab` subprocess running forever.
const RECONNECT_TIMEOUT: Duration = Duration::from_secs(900);

// ── Contract types (pinned — serde camelCase, tag="type") ───────────────────────

/// The classification the frontend renders per session. `Offline` is the "don't
/// alarm" state: the frontend keeps its last known state and shows no error.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum SessionState {
    /// Signed in + the credential validates.
    Healthy,
    /// A credential is present but rejected (gh error confirmed twice; glab
    /// auth-failure; bb 401).
    Broken,
    /// No credential for this host at all.
    NotConnected,
    /// The `gh`/`glab` binary isn't installed (never for Bitbucket — it has no CLI).
    CliMissing,
    /// The probe was inconclusive (network/timeout). The frontend never alarms on this.
    Offline,
    /// The forge's API rate limit is in effect. The credential itself is not in
    /// question, so reconnecting cannot help; access resumes at `reset_at` when known.
    RateLimited,
}

/// One session's health. Provider-neutral; the frontend keys labels on `provider`.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionHealth {
    /// `"github"` | `"gitlab"` | `"bitbucket"`.
    pub provider: String,
    pub host: String,
    pub state: SessionState,
    pub login: Option<String>,
    /// `gh` accounts only; `None` elsewhere.
    pub active: Option<bool>,
    /// A short human reason for a broken, rate-limited, or offline session, minted in
    /// `sanitize_detail`'s register: one line, the forge's own words without CLI
    /// framing, NEVER token material.
    pub detail: Option<String>,
    /// `"oauth"` | `"pat"` | `"token"` | `None`.
    pub method: Option<String>,
    pub expires_at: Option<String>,
    pub days_left: Option<i64>,
    /// RateLimited only: when the limit resets, in epoch seconds (GitHub's
    /// `x-ratelimit-reset` header); `None` when unknown.
    pub reset_at: Option<i64>,
}

impl SessionHealth {
    /// A bare session with only provider/host/state set — the common starting point.
    fn new(provider: &str, host: impl Into<String>, state: SessionState) -> Self {
        SessionHealth {
            provider: provider.to_string(),
            host: host.into(),
            state,
            login: None,
            active: None,
            detail: None,
            method: None,
            expires_at: None,
            days_left: None,
            reset_at: None,
        }
    }
}

/// A streamed event from a reconnect child. `Code` carries the device-flow
/// verification URL and, once parsed, the one-time code. Emitted as soon as the URL is
/// known and re-emitted at most once more if the code is parsed afterwards, so a CLI
/// whose code wording we don't recognise still yields a usable URL. `Line` is any other
/// sanitized output line; `Finished` is terminal.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ReconnectEvent {
    Code {
        code: Option<String>,
        url: String,
    },
    /// A sanitized output line, ≤300 chars, token material redacted.
    Line {
        text: String,
    },
    Finished {
        ok: bool,
        login: Option<String>,
        message: Option<String>,
    },
}

// ── forge_session_health (per-repo) ─────────────────────────────────────────────

/// Resolve a repo's forge session health: which provider/host, whether we're signed
/// in, and whether the credential validates — with the anti-flap rules applied.
#[tauri::command]
pub async fn forge_session_health(repo_path: String) -> AppResult<SessionHealth> {
    // Provider + host. detect_non_github covers GitLab (canonical + self-managed)
    // and Bitbucket; everything else takes the GitHub arm.
    match crate::forge::detect_non_github(&repo_path).await {
        Some((Provider::GitLab, host)) => Ok(gitlab_health(&host).await),
        Some((Provider::Bitbucket, host)) => Ok(bitbucket_health(&host).await),
        // Provider::GitHub never comes back from detect_non_github (it returns None
        // for github.com / GHE / unknown), but route it to the GitHub arm anyway.
        Some((Provider::GitHub, host)) => Ok(github_health(&host).await),
        None => {
            let host = github_host_for_repo(&repo_path).await;
            Ok(github_health(&host).await)
        }
    }
}

/// The GitHub host for a repo, from its `origin` URL when parseable, else
/// `github.com` — as gh spells it, so a ported remote resolves to the `host:port`
/// authority gh registered it under. Deliberately no `gh repo view` — that's a network
/// round-trip this cheap health check must avoid; the extra probe on a ported remote is
/// gh's local-only, memoized `auth token`.
pub(crate) async fn github_host_for_repo(repo_path: &str) -> String {
    let Ok(url) =
        crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await
    else {
        return "github.com".to_string();
    };
    let host = crate::forge::remote_host(&url).unwrap_or_else(|| "github.com".to_string());
    let authority =
        crate::forge::remote_authority(&url).unwrap_or_else(|| "github.com".to_string());
    // Only the ported spelling is gated — it is the one this function SYNTHESIZES, and a
    // rejected one must fall back rather than be probed. The parsed host passes through as
    // read: substituting a default would report a different host's session as this repo's.
    if authority != host
        && crate::forge::is_safe_authority(&authority)
        && crate::forge::github::gh_authenticated(&authority).await
    {
        // gh registers a ported host under its full authority, so `--hostname <bare>`
        // would report a signed-in ported GHES as signed-out. The same string then keys
        // the `auth status --json hosts` map.
        return authority;
    }
    host
}

// ── forge_accounts_health (account-scoped) ──────────────────────────────────────

/// Account-scoped health: every signed-in `gh` account, every `glab` host, and the
/// Bitbucket account — each as its own `SessionHealth`. Output order is github,
/// gitlab, bitbucket.
#[tauri::command]
pub async fn forge_accounts_health() -> AppResult<Vec<SessionHealth>> {
    let mut out = Vec::new();
    out.extend(github_accounts_health().await);
    out.extend(gitlab_accounts_health().await);
    out.push(bitbucket_health(crate::forge::http::BB_HOST).await);
    Ok(out)
}

// ── GitHub ──────────────────────────────────────────────────────────────────────

/// One host's `hosts` entry from `gh auth status --json hosts`.
#[derive(Clone, serde::Deserialize)]
struct GhJsonAccount {
    #[serde(default)]
    state: String,
    #[serde(default)]
    active: bool,
    #[serde(default)]
    login: Option<String>,
    /// Present when `state` is error/timeout — detail on why. Never token material.
    #[serde(default)]
    error: Option<String>,
}

/// The outcome of a `gh auth status --json hosts` probe. `gh auth status --json` exits
/// 0 even on auth issues (per gh's own help), so a non-zero exit is NOT an auth signal:
/// it's either an old gh that doesn't know `--json` (→ text fallback) or a fatal/
/// environmental gh error (→ inconclusive, don't misclassify as an auth state).
#[derive(Clone)]
enum GhJsonProbe {
    /// Exit 0 with a readable body: the hosts map (`{"hosts":{}}` = logged out everywhere).
    Parsed(HashMap<String, Vec<GhJsonAccount>>),
    /// Non-zero because `--json` is an unknown flag (old gh) → use the text fallback.
    UnknownFlag,
    /// Any other non-zero exit (fatal/environmental), or an exit-0 body that doesn't
    /// parse → Offline, with a `sanitize_detail` stderr or a fixed note as the detail.
    Inconclusive(Option<String>),
}

/// Classify a non-zero `gh auth status --json` result from stderr alone: an old-gh
/// unknown-flag signature vs any other failure. `code` is unused — the discriminator
/// is the stderr text.
fn classify_gh_json_nonzero(_code: i32, stderr: &str) -> GhJsonProbe {
    if stderr.to_lowercase().contains("unknown flag") {
        GhJsonProbe::UnknownFlag
    } else {
        // A fatal/environmental gh error — surface it as Offline, not a fake auth state.
        let detail = sanitize_detail(stderr.trim());
        GhJsonProbe::Inconclusive((!detail.is_empty()).then_some(detail))
    }
}

#[derive(Default)]
struct ProbeCell {
    generation: AtomicU64,
    slot: AsyncMutex<ProbeSlot>,
}

#[derive(Default)]
struct ProbeSlot {
    last: Option<FlightReplay>,
}

struct FlightReplay {
    outcome: FlightOutcome,
    flight_epoch: u64,
    gen: u64,
}

#[derive(Clone)]
enum FlightOutcome {
    Probe(GhJsonProbe),
    ErrTimeout(u64),
    ErrGhNotFound,
    ErrIo(std::io::ErrorKind, String),
}

impl FlightOutcome {
    fn from_result(result: &AppResult<GhJsonProbe>) -> Option<Self> {
        match result {
            Ok(probe) => Some(Self::Probe(probe.clone())),
            Err(AppError::Timeout(seconds)) => Some(Self::ErrTimeout(*seconds)),
            Err(AppError::GhNotFound) => Some(Self::ErrGhNotFound),
            Err(AppError::Io(error)) => Some(Self::ErrIo(error.kind(), error.to_string())),
            Err(_) => None,
        }
    }

    fn replay(&self) -> AppResult<GhJsonProbe> {
        match self {
            Self::Probe(probe) => Ok(probe.clone()),
            Self::ErrTimeout(seconds) => Err(AppError::Timeout(*seconds)),
            Self::ErrGhNotFound => Err(AppError::GhNotFound),
            Self::ErrIo(kind, message) => {
                Err(AppError::Io(std::io::Error::new(*kind, message.clone())))
            }
        }
    }
}

/// The leader holds the slot lock across the spawn. Only completion writes `last`
/// and `generation`, so a dropped leader publishes nothing; replay requires the
/// flight's epoch to equal the caller's arrival epoch.
async fn gh_status_json_with(
    cell: &ProbeCell,
    epoch: &AtomicU64,
    resolve: impl Future<Output = AppResult<GhJsonProbe>>,
) -> AppResult<GhJsonProbe> {
    let arrival_epoch = epoch.load(Ordering::SeqCst);
    let arrival_generation = cell.generation.load(Ordering::SeqCst);
    let mut slot = cell.slot.lock().await;
    let generation = cell.generation.load(Ordering::SeqCst);
    if generation > arrival_generation {
        if let Some(last) = &slot.last {
            if last.flight_epoch == arrival_epoch && last.gen == generation {
                return last.outcome.replay();
            }
        }
    }
    let result = resolve.await;
    slot.last = FlightOutcome::from_result(&result).map(|outcome| FlightReplay {
        outcome,
        flight_epoch: arrival_epoch,
        gen: generation + 1,
    });
    cell.generation.fetch_add(1, Ordering::SeqCst);
    result
}

type ProbeKey = (Option<String>, bool);

fn gh_probe_cell(hostname: Option<&str>, active: bool) -> Arc<ProbeCell> {
    static CELLS: LazyLock<Mutex<HashMap<ProbeKey, Arc<ProbeCell>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    CELLS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry((hostname.map(str::to_string), active))
        .or_default()
        .clone()
}

fn gh_status_args(hostname: Option<&str>, active: bool) -> Vec<&str> {
    let mut args = vec!["auth", "status", "--json", "hosts"];
    if let Some(host) = hostname {
        args.extend(["--hostname", host]);
    }
    if active {
        args.push("--active");
    }
    args
}

/// Only queued callers share an outcome. A flight straddling an off-app `gh auth
/// switch` replays its pre-switch answer; the next focus refetch corrects it.
async fn gh_status_json(hostname: Option<&str>, active: bool) -> AppResult<GhJsonProbe> {
    gh_status_json_with(
        &gh_probe_cell(hostname, active),
        gh_auth_epoch_counter(),
        gh_status_json_fresh(hostname, active),
    )
    .await
}

/// Anti-flap retries must reach gh even while another status flight is running.
/// `Err(GhNotFound)` when gh isn't installed (caller -> CliMissing).
async fn gh_status_json_fresh(hostname: Option<&str>, active: bool) -> AppResult<GhJsonProbe> {
    let out = run_gh_raw(None, &gh_status_args(hostname, active), GH_TIMEOUT).await?;
    if out.code != 0 {
        return Ok(classify_gh_json_nonzero(out.code, &out.stderr));
    }
    Ok(classify_gh_json_ok(&out.stdout_lossy()))
}

/// Classify an exit-0 `gh auth status --json hosts` body. `{"hosts":{}}` is logged out
/// everywhere; a body that doesn't parse is Inconclusive, since no credential verdict
/// can be read from it. `hosts` is required: a body without the key is not a report.
fn classify_gh_json_ok(stdout: &str) -> GhJsonProbe {
    #[derive(serde::Deserialize)]
    struct HostsWrapper {
        hosts: HashMap<String, Vec<GhJsonAccount>>,
    }
    match serde_json::from_str::<HostsWrapper>(stdout) {
        Ok(parsed) => GhJsonProbe::Parsed(parsed.hosts),
        Err(_) => GhJsonProbe::Inconclusive(Some(
            "gh auth status returned output that couldn't be read".to_string(),
        )),
    }
}

/// Whether gh error text (an account's `error`, or a failed command's stderr)
/// names a rate limit (primary or secondary, or older GHES's "abuse detection"
/// wording for the latter), or is a 429. Substring matches, not exact ones:
/// go-gh wraps the API message as `HTTP <code>: <message> (<url>)`, and the
/// message wording varies by limit kind.
pub(crate) fn gh_error_is_rate_limit(error: Option<&str>) -> bool {
    error.is_some_and(|e| {
        let e = e.to_lowercase();
        e.contains("rate limit") || e.contains("abuse detection") || gh_error_has_429_signal(&e)
    })
}

/// Shared 429 signals keep rate-limit evidence and secondary backoff in agreement.
pub(crate) fn gh_error_has_429_signal(stderr: &str) -> bool {
    let lower = stderr.to_lowercase();
    lower.contains("http 429:")
        || lower.contains("(http 429)")
        || lower.contains("too many requests")
}

/// Transport-failure vocabulary shared by the gh and glab classifiers. "deadline
/// exceeded" is an exhausted context budget, never a credential verdict.
const NETWORKISH: [&str; 7] = [
    "timeout",
    "connection",
    "dial",
    "lookup",
    "network",
    "tls",
    "deadline exceeded",
];

const NOT_CONNECTED: [&str; 4] = ["not logged in", "no token", "no accounts", "no hosts"];

// Proxy/server outage status text (measured via a 502 proxy: `Post "…/oauth/token":
// Bad Gateway`) is Offline as for gh, in session health and the sign-in probe, never
// Broken. Multi-word only: this is a bare-substring match, and hostnames carry digits.
const OFFLINE_STATUS: [&str; 4] = [
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "proxy authentication required",
];

const GLAB_RATE_LIMIT_PHRASES: [&str; 2] = ["rate limit", "too many requests"];

/// gh-only additions, measured from `gh auth status --json` (gh 2.94.0) behind a
/// failing proxy, whose CONNECT refusals carry only the status TEXT: a dropped stream
/// reads `unexpected EOF`, and a refusing proxy `Bad Gateway`, `Service Unavailable`,
/// or `Proxy Authentication Required` (reconnecting to GitHub can't clear any of them);
/// Go prefixes a failed proxy dial with `proxyconnect`. The 5xx codes cover the
/// server's own outage answers, `HTTP 503: … (<url>)`.
const GH_NETWORKISH_EXTRA: [&str; 9] = [
    "eof",
    "bad gateway",
    "service unavailable",
    "proxy",
    "proxyconnect",
    "500",
    "502",
    "503",
    "504",
];

/// Whether gh error text (an account's `error`, or an old gh's text report) names a
/// transport or server failure: the request never reached a verdict on the
/// credential, so the session is Offline, not Broken. Deliberately narrow, in the
/// spirit of `git::remote::creds::is_auth_class_failure`: whole words only, and any text
/// naming a 401/403 answer is the server's credential verdict whatever its body says.
/// Callers check the rate limit first.
pub(crate) fn gh_error_is_network(error: Option<&str>) -> bool {
    error.is_some_and(|e| {
        let e = e.to_lowercase();
        if has_standalone_word(&e, "401") || has_standalone_word(&e, "403") {
            return false;
        }
        NETWORKISH
            .iter()
            .chain(GH_NETWORKISH_EXTRA.iter())
            .any(|w| has_standalone_word(&e, w))
    })
}

/// Only repository-resolution wording or a bounded HTTP 404 counts as not found.
pub(crate) fn gh_error_is_not_found(stderr: &str) -> bool {
    let stderr = stderr.to_ascii_lowercase();
    stderr.contains("could not resolve to a repository")
        || stderr.match_indices("http 404").any(|(index, matched)| {
            let before = stderr[..index].chars().next_back();
            let after = stderr[index + matched.len()..].chars().next();
            !before.is_some_and(|c| c.is_ascii_alphanumeric())
                && !after.is_some_and(|c| c.is_ascii_alphanumeric())
        })
}

/// Failure buckets for nonzero gh exits; `Answered` is the fallback without
/// evidence of rate limiting, a missing resource, or a transport failure.
pub(crate) enum GhFailure {
    RateLimited,
    NotFound,
    Transport,
    Answered,
}

/// Rate-limit and not-found evidence outrank transport words.
/// `Answered` covers any un-worded nonzero exit, including 401/403 and empty stderr.
pub(crate) fn classify_gh_failure(stderr: &str) -> GhFailure {
    let stderr = mask_host_tokens(stderr);
    // Check not-found before network: gh's 404 text embeds network-worded slugs.
    if gh_error_is_rate_limit(Some(&stderr)) {
        GhFailure::RateLimited
    } else if gh_error_is_not_found(&stderr) {
        GhFailure::NotFound
    } else if gh_error_is_network(Some(&stderr)) {
        GhFailure::Transport
    } else {
        GhFailure::Answered
    }
}

/// Whether a reading, on its own, earns the anti-flap re-probe: only Broken does. A
/// RateLimited reading never triggers one (it would spend another call against the
/// exhausted quota), though the accounts path's SHARED re-probe, fired by another
/// account's Broken, still re-reads every account on it.
fn needs_reprobe(state: SessionState) -> bool {
    state == SessionState::Broken
}

/// Classify the account list for one host into a state (no re-probe here — whether
/// to re-probe is the caller's policy). Picks the active account, else the first.
fn classify_gh_host(accounts: &[GhJsonAccount]) -> SessionHealth {
    // The `host` field is filled by the caller; this pure classifier leaves it "".
    let chosen = accounts
        .iter()
        .find(|a| a.active)
        .or_else(|| accounts.first());
    match chosen {
        Some(acct) => gh_account_health("", acct),
        // No entries for this host → not connected.
        None => SessionHealth::new("github", "", SessionState::NotConnected),
    }
}

/// Per-repo GitHub health for `host`, with the anti-flap re-probe on `error`, plus the
/// token expiry (Healthy) or rate-limit reset time (RateLimited).
async fn github_health(host: &str) -> SessionHealth {
    let json = match gh_status_json(Some(host), true).await {
        Ok(GhJsonProbe::Parsed(map)) => map,
        Ok(GhJsonProbe::UnknownFlag) => return github_health_text_fallback(Some(host)).await,
        Ok(GhJsonProbe::Inconclusive(detail)) => {
            let mut h = SessionHealth::new("github", host, SessionState::Offline);
            h.detail = detail;
            return h;
        }
        Err(AppError::GhNotFound) => {
            return SessionHealth::new("github", host, SessionState::CliMissing)
        }
        Err(_) => return SessionHealth::new("github", host, SessionState::Offline),
    };
    let accounts = json.get(host).map(Vec::as_slice).unwrap_or(&[]);
    let mut health = classify_gh_host(accounts);
    health.host = host.to_string();

    // ANTI-FLAP: a single `error` never yields Broken. Re-probe once ~1.5s later; the
    // re-probe's state wins (so a healed session reads Healthy). Only a confirmed
    // second error stays Broken.
    let mut disproved = false;
    if needs_reprobe(health.state) {
        tokio::time::sleep(REPROBE_DELAY).await;
        if let Ok(GhJsonProbe::Parsed(map2)) = gh_status_json_fresh(Some(host), true).await {
            let accounts2 = map2.get(host).map(Vec::as_slice).unwrap_or(&[]);
            let mut health2 = classify_gh_host(accounts2);
            health2.host = host.to_string();
            health = health2;
        }
        // A failed re-probe (Err/None) leaves the first Broken standing — the
        // credential really was rejected and we couldn't disprove it.
        if health.state == SessionState::Broken {
            health = disprove_broken_via_probe(health, host).await;
            disproved = health.state == SessionState::RateLimited;
        }
    }

    if health.state == SessionState::Healthy {
        apply_gh_expiry(&mut health, host).await;
    }
    // A disproved Broken already read its reset from the same response.
    if health.state == SessionState::RateLimited && !disproved {
        health.reset_at = gh_rate_limit_reset(host).await;
    }
    health
}

/// The confirmed-Broken disproof: gh words a REST secondary 403 as token-invalid.
/// `rate_limit` is exempt from the primary quota and rejects an invalid token, but it
/// also answers anonymous requests, so its success proves the credential only when gh
/// had a token to send. Anything else leaves Broken standing, the safe side.
fn disprove_broken(
    mut health: SessionHealth,
    token_present: bool,
    rate_limit: AppResult<crate::github::runner::GhOutput>,
) -> SessionHealth {
    if !token_present {
        return health;
    }
    let Ok(out) = rate_limit else {
        return health;
    };
    if out.code != 0 {
        return health;
    }
    health.state = SessionState::RateLimited;
    // gh's token-invalid wording is exactly the misdirect this reclassifies.
    health.detail = None;
    health.reset_at = rate_limit_reset_header(&out.stdout_lossy());
    health
}

/// The [`disprove_broken`] probes for `host`. The rate_limit read spawns only when gh
/// has a token to send: without one its answer proves nothing, so the verdict stays
/// Broken either way and the spawn would only delay it.
async fn disprove_broken_via_probe(health: SessionHealth, host: &str) -> SessionHealth {
    if !gh_token_present(host).await {
        return health;
    }
    disprove_broken(health, true, gh_rate_limit_probe(host).await)
}

/// Every known gh host's health from ONE `gh auth status --json hosts` spawn, keyed
/// by host as gh spells it (the active account per host, else the first). For the
/// background-sync poller, which gates each tick on it: one spawn per tick covers
/// every host gh has registered, instead of one probe per remote host. Poller-lite:
/// no expiry read, no reset fetch, no anti-flap re-probe — a transient misread costs
/// one skipped tick and heals on the next. An empty map means unknown (old gh
/// without `--json`, gh missing, an inconclusive probe, or no host signed in);
/// callers fall back rather than read it as a verdict.
pub(crate) async fn github_hosts_health_for_poller() -> HashMap<String, SessionHealth> {
    match gh_status_json(None, true).await {
        Ok(GhJsonProbe::Parsed(map)) => gh_hosts_health(&map),
        _ => HashMap::new(),
    }
}

/// One entry per host in a `gh auth status --json hosts` reading, classified like the
/// per-repo path (active account, else the first) but without any follow-up probe.
fn gh_hosts_health(map: &HashMap<String, Vec<GhJsonAccount>>) -> HashMap<String, SessionHealth> {
    map.iter()
        .map(|(host, accounts)| {
            let mut health = classify_gh_host(accounts);
            health.host = host.clone();
            (host.clone(), health)
        })
        .collect()
}

/// One gh host's sign-in verdict for `gh_status`: whether the host's session reads
/// Healthy, and its active login.
pub(crate) struct GhHostAuth {
    pub authenticated: bool,
    pub login: Option<String>,
}

/// Per-host gh auth verdict for `host`, or `Ok(None)` when per-host truth is unavailable
/// (old gh without `--json`, an inconclusive probe, or `host` absent from the map) —
/// the caller then falls back to the host-less exit-code probe. No anti-flap re-probe:
/// this backs a hot UI probe, and a transient Broken heals on its next refetch.
pub(crate) async fn github_auth_on_host(host: &str) -> AppResult<Option<GhHostAuth>> {
    gh_host_auth_from_result(gh_status_json(Some(host), true).await, host)
}

/// A probe that failed to run at all (timeout, spawn error) is an error, never a
/// signed-out verdict or `None`: the caller's react-query observers keep their last
/// good status on a rejection, and the fallback probe is network-bound too, so a hung
/// network would pay the gh timeout twice on this hot path.
fn gh_host_auth_from_result(
    probe: AppResult<GhJsonProbe>,
    host: &str,
) -> AppResult<Option<GhHostAuth>> {
    match probe {
        Ok(probe) => gh_host_auth(&probe, host),
        Err(AppError::Timeout(_)) => Err(unreachable_forge_error(host, None)),
        Err(e) => Err(e),
    }
}

/// The pure step behind [`github_auth_on_host`]. Only `host`'s own entry answers —
/// never another host's, as in background.rs `github_verdict` — because in `--json`
/// mode an absent key is the only "unknown host" signal (gh still exits 0). Only
/// Healthy authenticates: a RateLimited host reads false so the UI's rate-limit arm,
/// not every panel's 403s, owns that state. An Offline host is an error: its sign-in
/// is unknown, and reading it false would unmount every hosted panel for an outage.
fn gh_host_auth(probe: &GhJsonProbe, host: &str) -> AppResult<Option<GhHostAuth>> {
    let GhJsonProbe::Parsed(map) = probe else {
        return Ok(None);
    };
    let Some(accounts) = map.get(host) else {
        return Ok(None);
    };
    // A present key with no accounts classifies NotConnected, so it reads false.
    let health = classify_gh_host(accounts);
    if health.state == SessionState::Offline {
        return Err(unreachable_forge_error(host, health.detail));
    }
    Ok(Some(GhHostAuth {
        authenticated: health.state == SessionState::Healthy,
        login: health.login,
    }))
}

/// The error a sign-in probe that couldn't reach `host` rejects with.
fn unreachable_forge_error(host: &str, detail: Option<String>) -> AppError {
    AppError::Gh(match detail {
        Some(d) => format!("Couldn't reach {host} to check the GitHub sign-in: {d}"),
        None => format!("Couldn't reach {host} to check the GitHub sign-in."),
    })
}

/// gh's sign-in state across every host it holds, for Settings → About. Reads the
/// `--json` report because only its per-account `error` carries transport text: an
/// outage reads `Unreachable`, never signed out; `Unknown` when gh is missing or fails
/// for a reason that names no outage.
pub(crate) async fn gh_cli_auth_status() -> AuthStatus {
    match gh_cli_auth_from_probe(gh_status_json(None, false).await) {
        Some(status) => status,
        None => session_auth_status(github_health_text_fallback(None).await.state),
    }
}

/// The pure step behind [`gh_cli_auth_status`]; `None` defers to the old-gh text
/// fallback. Hosts reduce through [`worst_host_auth`].
fn gh_cli_auth_from_probe(probe: AppResult<GhJsonProbe>) -> Option<AuthStatus> {
    let map = match probe {
        Ok(GhJsonProbe::Parsed(map)) => map,
        Ok(GhJsonProbe::UnknownFlag) => return None,
        Ok(GhJsonProbe::Inconclusive(_)) => return Some(AuthStatus::Unknown),
        Err(AppError::Timeout(_)) => return Some(AuthStatus::Unreachable),
        Err(_) => return Some(AuthStatus::Unknown),
    };
    Some(worst_host_auth(map.values().map(|accounts| {
        session_auth_status(classify_gh_host(accounts).state)
    })))
}

/// One CLI's About-screen sign-in over its per-host readings, shared by the gh and
/// glab rows. The worst host wins (rejected, then unreachable, then unknown) since
/// "signed in" must hold for every host the CLI holds a login for; no host at all
/// reads signed out.
pub(crate) fn worst_host_auth(hosts: impl IntoIterator<Item = AuthStatus>) -> AuthStatus {
    let rank = |status: &AuthStatus| match status {
        AuthStatus::Authed => 0,
        AuthStatus::Unknown => 1,
        AuthStatus::Unreachable => 2,
        AuthStatus::NotAuthed => 3,
    };
    hosts
        .into_iter()
        .max_by_key(rank)
        .unwrap_or(AuthStatus::NotAuthed)
}

/// A session reading as the About screen's sign-in state. A rate limit is
/// `Unreachable`: the forge answered without a verdict on the credential.
fn session_auth_status(state: SessionState) -> AuthStatus {
    match state {
        SessionState::Healthy => AuthStatus::Authed,
        SessionState::Broken | SessionState::NotConnected => AuthStatus::NotAuthed,
        SessionState::Offline | SessionState::RateLimited => AuthStatus::Unreachable,
        SessionState::CliMissing => AuthStatus::Unknown,
    }
}

/// When the rate limit on `host` resets (epoch seconds), from the headers of
/// `gh api -i rate_limit`. That endpoint doesn't count against the primary limit,
/// and the headers are authoritative over the body, whose reset can disagree.
/// Headers are read even on a non-zero exit (gh prints them before erroring); any
/// failure yields `None`, never an error.
async fn gh_rate_limit_reset(host: &str) -> Option<i64> {
    let out = gh_rate_limit_probe(host).await.ok()?;
    rate_limit_reset_header(&out.stdout_lossy())
}

/// Whether gh resolves a token for `host`, from `gh auth token`'s exit code alone. A
/// probe that fails to run reads absent, so the disproof fails closed.
///
/// SECURITY: `gh auth token`'s stdout IS the user's token — only the exit code is
/// read; the output is dropped and never logged or formatted anywhere.
async fn gh_token_present(host: &str) -> bool {
    run_gh_raw(None, &["auth", "token", "--hostname", host], GH_TIMEOUT)
        .await
        .is_ok_and(|out| out.code == 0)
}

/// One `gh api -i rate_limit` call against `host`, raw.
async fn gh_rate_limit_probe(host: &str) -> AppResult<crate::github::runner::GhOutput> {
    run_gh_raw(None, &gh_api_host_args("rate_limit", host), GH_TIMEOUT).await
}

/// The argv for a host-scoped `gh api -i <endpoint>` read. `--hostname` is explicit
/// even for github.com: gh otherwise resolves its host from an ambient `GH_HOST`, and
/// the reading must describe the host it was asked about. Callers always pass a
/// resolved host; an empty one would fall back to gh's default.
fn gh_api_host_args<'a>(endpoint: &'a str, host: &'a str) -> Vec<&'a str> {
    let mut args: Vec<&str> = vec!["api", "-i", endpoint];
    if !host.is_empty() {
        args.push("--hostname");
        args.push(host);
    }
    args
}

/// The `x-ratelimit-reset` header as positive epoch seconds, kept ONLY when
/// `x-ratelimit-remaining` is exactly `0`: the headers describe the core window, and
/// a secondary limit or 429 with core quota left isn't tied to that reset. `None`
/// when either header is absent or unparseable.
fn rate_limit_reset_header(body: &str) -> Option<i64> {
    if response_header_value(body, "x-ratelimit-remaining").as_deref() != Some("0") {
        return None;
    }
    response_header_value(body, "x-ratelimit-reset")?
        .parse::<i64>()
        .ok()
        .filter(|t| *t > 0)
}

/// Degraded GitHub health via plain `gh auth status` (old gh without `--json`). Exit
/// 0 → Healthy (login via `parse_auth_accounts`); non-zero → Offline when the report
/// carries transport-failure words (a timeout line, say), else NotConnected with no
/// parsed accounts and Broken with some. No RateLimited: gh's text renderer prints the
/// same token-invalid line for every error, so no rate-limit signal exists.
async fn github_health_text_fallback(host: Option<&str>) -> SessionHealth {
    let host_str = host.unwrap_or("github.com");
    let mut args: Vec<&str> = vec!["auth", "status"];
    if let Some(h) = host {
        args.push("--hostname");
        args.push(h);
    }
    let out = match run_gh_raw(None, &args, GH_TIMEOUT).await {
        Ok(o) => o,
        Err(AppError::GhNotFound) => {
            return SessionHealth::new("github", host_str, SessionState::CliMissing)
        }
        Err(_) => return SessionHealth::new("github", host_str, SessionState::Offline),
    };
    let report = format!("{}\n{}", out.stdout_lossy(), out.stderr);
    classify_gh_text_report(out.code, &report, host_str)
}

/// Dotted hosts, tokens containing bracketed IPv6 spans, or scheme URLs.
/// Leading delimiters must preserve `(Client.Timeout` as a Go diagnostic;
/// only URL recognition may trim leading quotes and `(`.
fn is_host_or_url_token(word: &str) -> bool {
    let bare = trim_host_token_suffix(word);
    let host = bare.contains('.')
        && bare.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        });
    // Unlike TS's transport-position masking, Rust's undotted hosts need known-host
    // or login-report context; bracketed IPv6 spans count anywhere in a token.
    let ipv6 = word
        .split('[')
        .skip(1)
        .filter_map(|value| value.split_once(']'))
        .any(|(address, _)| {
            address.contains(':') && address.bytes().all(|c| c.is_ascii_hexdigit() || c == b':')
        });
    // Go errors wrap URLs in quotes; status text can wrap them in parentheses.
    let url = word
        .trim_start_matches(['"', '\'', '('])
        .split_once("://")
        .is_some_and(|(scheme, _)| {
            scheme.starts_with(|c: char| c.is_ascii_alphabetic())
                && scheme
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))
        });
    host || ipv6 || url
}

/// Trim only trailing punctuation and one numeric port; leading delimiters
/// preserve diagnostic tokens such as `(Client.Timeout`.
fn trim_host_token_suffix(word: &str) -> &str {
    let mut bare = word;
    let mut port_stripped = false;
    loop {
        let previous = bare;
        bare = bare.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '.');
        if !port_stripped {
            if let Some((host, _)) = bare
                .rsplit_once(':')
                .filter(|(_, port)| !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit()))
            {
                bare = host;
                port_stripped = true;
            }
        }
        bare = bare.trim_end_matches('.');
        if bare == previous {
            break;
        }
    }
    bare
}

/// Host and URL tokens cannot supply diagnostic words or status codes.
pub(crate) fn mask_host_tokens(text: &str) -> String {
    text.split_whitespace()
        .map(|word| if is_host_or_url_token(word) { "" } else { word })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Account metadata and positional login slots in gh text reports cannot
/// supply transport evidence; host and URL tokens are masked afterward.
pub(crate) fn gh_text_transport_residue(report: &str) -> String {
    let residue = report
        .lines()
        .filter(|line| !line.contains("Logged in to") && !line.contains("Active account:"))
        .flat_map(|line| {
            let mut words: Vec<_> = line.split_whitespace().collect();
            // Only gh's failed-login grammar gives undotted tokens account roles.
            if words.len() >= 9
                && matches!(words[0], "X" | "x")
                && words[1..6] == ["Failed", "to", "log", "in", "to"]
            {
                if words[7] == "account" {
                    words[6] = "";
                    words[8] = "";
                } else if words[7..9] == ["using", "token"] {
                    words[6] = "";
                }
            }
            words
        })
        .collect::<Vec<_>>()
        .join(" ");
    mask_host_tokens(&residue)
}

/// The pure step behind [`github_health_text_fallback`]: one plain `gh auth status`
/// result (exit code + combined report) classified for `host_str`.
fn classify_gh_text_report(code: i32, report: &str, host_str: &str) -> SessionHealth {
    let accounts = crate::github::pr::parse_auth_accounts(report);
    // Prefer the account matching this host, else any.
    let acct = accounts
        .iter()
        .find(|a| a.host == host_str)
        .or_else(|| accounts.first());
    let transport_residue = gh_text_transport_residue(report);
    // Transport words outrank the account count: a failed report can carry no
    // "Logged in" line at all, and reading that as NotConnected would sign the user
    // out for an outage.
    let state = if code == 0 {
        SessionState::Healthy
    } else if gh_error_is_network(Some(&transport_residue)) {
        SessionState::Offline
    } else if accounts.is_empty() {
        SessionState::NotConnected
    } else {
        SessionState::Broken
    };
    // With no parsed account (NotConnected, or an Offline report carrying none) there
    // is no login to report.
    let mut h = SessionHealth::new("github", host_str, state);
    h.login = acct.map(|a| a.login.clone());
    h.active = acct.map(|a| a.active);
    h
}

/// Account-scoped GitHub health — one entry PER account across all hosts. Uses ONE
/// shared re-probe (not per account) when any account reads Broken.
async fn github_accounts_health() -> Vec<SessionHealth> {
    let map = match gh_status_json(None, false).await {
        Ok(GhJsonProbe::Parsed(m)) => m,
        Ok(GhJsonProbe::UnknownFlag) => {
            // Old gh: a single degraded entry (text fallback can't enumerate per-host
            // states with anti-flap; the default-host reading is the useful signal).
            return vec![github_health_text_fallback(None).await];
        }
        // A fatal/environmental gh error → one Offline entry with the sanitized detail.
        Ok(GhJsonProbe::Inconclusive(detail)) => {
            let mut h = SessionHealth::new("github", "github.com", SessionState::Offline);
            h.detail = detail;
            return vec![h];
        }
        Err(AppError::GhNotFound) => {
            return vec![SessionHealth::new(
                "github",
                "github.com",
                SessionState::CliMissing,
            )]
        }
        Err(_) => {
            return vec![SessionHealth::new(
                "github",
                "github.com",
                SessionState::Offline,
            )]
        }
    };

    // ONE shared re-probe when anything looked transiently broken.
    let map = if gh_accounts_need_reprobe(&map) {
        tokio::time::sleep(REPROBE_DELAY).await;
        match gh_status_json_fresh(None, false).await {
            Ok(GhJsonProbe::Parsed(m2)) => m2,
            // A failed re-probe leaves the original reading (the error stands).
            _ => map,
        }
    } else {
        map
    };

    let mut out = Vec::new();
    // Deterministic order across hosts (HashMap iteration order is unspecified).
    let mut hosts: Vec<&String> = map.keys().collect();
    hosts.sort();
    for host in hosts {
        let accounts = &map[host];
        for acct in accounts {
            let mut h = gh_account_health(host, acct);
            match account_follow_up(h.state, acct.active) {
                AccountFollowUp::Expiry => apply_gh_expiry(&mut h, host).await,
                AccountFollowUp::ResetTime => h.reset_at = gh_rate_limit_reset(host).await,
                AccountFollowUp::Disprove => h = disprove_broken_via_probe(h, host).await,
                AccountFollowUp::None => {}
            }
            out.push(h);
        }
    }
    out
}

/// The follow-up probe one account's reading earns in the accounts list.
#[derive(Debug, PartialEq, Eq)]
enum AccountFollowUp {
    None,
    /// Healthy: read the token expiry.
    Expiry,
    /// RateLimited on its own reading: fetch the reset time.
    ResetTime,
    /// Broken after the shared re-probe: the rate_limit disproof, which reads its
    /// reset from the same response, so no separate reset fetch follows.
    Disprove,
}

/// Only the active account earns a follow-up: every probe spends the host's ACTIVE
/// token (`gh auth token` / `gh api --hostname`), so another account's result would
/// describe the wrong credential or quota.
fn account_follow_up(state: SessionState, active: bool) -> AccountFollowUp {
    if !active {
        return AccountFollowUp::None;
    }
    match state {
        SessionState::Healthy => AccountFollowUp::Expiry,
        SessionState::RateLimited => AccountFollowUp::ResetTime,
        SessionState::Broken => AccountFollowUp::Disprove,
        _ => AccountFollowUp::None,
    }
}

/// One gh account's health — the single classifier behind the per-repo path and the
/// poller's hosts map (both via `classify_gh_host`) and the accounts-scoped list. No
/// re-probe, no expiry: those are each caller's own policy.
fn gh_account_health(host: &str, acct: &GhJsonAccount) -> SessionHealth {
    let state = match acct.state.as_str() {
        "success" => SessionState::Healthy,
        "error" if gh_error_is_rate_limit(acct.error.as_deref()) => SessionState::RateLimited,
        // A request that never reached GitHub says nothing about the credential, and an
        // outage fails the anti-flap re-probe identically.
        "error" if gh_error_is_network(acct.error.as_deref().map(mask_host_tokens).as_deref()) => {
            SessionState::Offline
        }
        // Possibly transient: the per-repo and accounts paths confirm it with a
        // re-probe; the poller takes it as-is and re-reads next tick.
        "error" => SessionState::Broken,
        // Never Broken: an inconclusive probe.
        "timeout" => SessionState::Offline,
        // Unknown/empty state has no evidence of a connection or an outage.
        _ => SessionState::NotConnected,
    };
    let mut h = SessionHealth::new("github", host, state);
    h.login = acct.login.clone().filter(|s| !s.is_empty());
    h.active = Some(acct.active);
    if matches!(
        state,
        SessionState::Broken | SessionState::RateLimited | SessionState::Offline
    ) {
        h.detail = acct
            .error
            .as_ref()
            .map(|e| sanitize_detail(e))
            .filter(|s| !s.is_empty());
    }
    h
}

/// Whether any account in an accounts-scoped reading earns the shared re-probe.
fn gh_accounts_need_reprobe(map: &HashMap<String, Vec<GhJsonAccount>>) -> bool {
    map.iter().any(|(host, accounts)| {
        accounts
            .iter()
            .any(|a| needs_reprobe(gh_account_health(host, a).state))
    })
}

const GH_EXPIRY_TTL: Duration = Duration::from_secs(30 * 60);
type ExpiryKey = (String, Option<String>);

struct CachedExpiry {
    raw: Option<String>,
    epoch: u64,
    fetched: Instant,
}

#[derive(Default)]
struct ExpiryState {
    entries: HashMap<ExpiryKey, CachedExpiry>,
}

#[derive(Default)]
struct ExpiryMemo {
    inner: Mutex<ExpiryState>,
}

// Hosts times logins is a tiny population; epoch refreshes replace entries in place.
fn expiry_memo() -> &'static ExpiryMemo {
    static MEMO: LazyLock<ExpiryMemo> = LazyLock::new(ExpiryMemo::default);
    &MEMO
}

fn cacheable_expiry_answer(answer: &AppResult<Option<String>>, today: i64) -> bool {
    match answer {
        Ok(None) => true,
        Ok(Some(raw)) => days_left_from_date_prefix(raw, today).is_some_and(|days| days > 14),
        Err(_) => false,
    }
}

fn expiry_get(
    state: &ExpiryState,
    key: &ExpiryKey,
    epoch: u64,
    ttl: Duration,
    clock: (Instant, i64),
) -> Option<Option<String>> {
    let entry = state.entries.get(key)?;
    (entry.epoch == epoch
        && clock.0.duration_since(entry.fetched) < ttl
        && cacheable_expiry_answer(&Ok(entry.raw.clone()), clock.1))
    .then(|| entry.raw.clone())
}

fn expiry_put(
    state: &mut ExpiryState,
    key: ExpiryKey,
    raw: Option<String>,
    pre_fetch_epoch: u64,
    epoch: &AtomicU64,
    fetched: Instant,
) {
    if epoch.load(Ordering::SeqCst) != pre_fetch_epoch {
        return;
    }
    state.entries.insert(
        key,
        CachedExpiry {
            raw,
            epoch: pre_fetch_epoch,
            fetched,
        },
    );
}

async fn gh_expiry_with(
    memo: &ExpiryMemo,
    key: ExpiryKey,
    epoch: &AtomicU64,
    ttl: Duration,
    clock: (Instant, i64),
    fetch: impl Future<Output = AppResult<GhOutput>>,
) -> AppResult<Option<String>> {
    let pre_fetch_epoch = epoch.load(Ordering::SeqCst);
    {
        let state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(raw) = expiry_get(&state, &key, pre_fetch_epoch, ttl, clock) {
            return Ok(raw);
        }
    }
    let out = gh_output_ok(fetch.await?)?;
    let response = out.stdout_lossy();
    let (_, body) = split_response(&response);
    let login_matches = key.1.as_deref().is_some_and(|login| {
        serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .is_some_and(|user| {
                user.get("login").and_then(serde_json::Value::as_str) == Some(login)
            })
    });
    let answer = Ok(expiration_header_value(&response));
    if login_matches && cacheable_expiry_answer(&answer, clock.1) {
        if let Ok(raw) = &answer {
            expiry_put(
                &mut memo.inner.lock().unwrap_or_else(|p| p.into_inner()),
                key,
                raw.clone(),
                pre_fetch_epoch,
                epoch,
                clock.0,
            );
        }
    }
    answer
}

fn apply_expiry_answer(health: &mut SessionHealth, raw: Option<String>, today: i64) {
    if let Some(raw) = raw {
        health.expires_at = Some(raw.clone());
        health.method = Some("pat".to_string());
        health.days_left = days_left_from_date_prefix(&raw, today);
    } else {
        health.method = Some("oauth".to_string());
    }
}

/// Fill `method`/`expires_at`/`days_left` for a Healthy gh session by scanning the
/// `GitHub-Authentication-Token-Expiration` response header of `gh api -i user`. The
/// header appears only for PAT-backed sessions (absent for OAuth — the common case),
/// and is known-buggy for fine-grained PATs, so absence/garbage is tolerated and
/// never flips the already-decided Healthy state.
async fn apply_gh_expiry(health: &mut SessionHealth, host: &str) {
    let answer = gh_expiry_with(
        expiry_memo(),
        (host.to_string(), health.login.clone()),
        gh_auth_epoch_counter(),
        GH_EXPIRY_TTL,
        (Instant::now(), today_civil_days()),
        run_gh_raw(None, &gh_api_host_args("user", host), GH_TIMEOUT),
    )
    .await;
    if let Ok(raw) = answer {
        apply_expiry_answer(health, raw, today_civil_days());
    }
}

/// The value of the `GitHub-Authentication-Token-Expiration` header from an
/// `gh api -i` response.
fn expiration_header_value(body: &str) -> Option<String> {
    response_header_value(body, "github-authentication-token-expiration")
}

// ── GitLab ──────────────────────────────────────────────────────────────────────

/// Which failure bucket a `glab auth status` non-zero result falls into.
#[derive(PartialEq, Eq, Debug)]
pub(crate) enum GlabFailure {
    NotConnected,
    Offline,
    /// Never re-probed: another probe spends quota and can only confirm it.
    RateLimited,
    /// Neither clearly not-connected nor network-ish → needs the confirming re-probe;
    /// still failing → Broken with the carried detail.
    Broken,
}

/// Classify combined lowercased stdout+stderr from a failed `glab auth status`.
/// Unknown text degrades to `Broken` (never a panic) so an unrecognized glab message
/// still surfaces as an actionable "reconnect" rather than being swallowed.
pub(crate) fn classify_glab_failure(combined_lower: &str) -> GlabFailure {
    let transport_residue = mask_host_tokens(combined_lower);
    // Rate limits are checked first as the most specific signal. glab's exact wording
    // is unmeasured, so match phrases a GitLab throttle can carry (a 429 answers "Too Many
    // Requests" / "Retry later", with no "rate limit" in it).
    if GLAB_RATE_LIMIT_PHRASES
        .iter()
        .any(|phrase| transport_residue.contains(phrase))
        || has_standalone_429(&transport_residue)
    {
        GlabFailure::RateLimited
    } else if NOT_CONNECTED.iter().any(|n| transport_residue.contains(n)) {
        GlabFailure::NotConnected
    } else if NETWORKISH.iter().any(|n| {
        // INFERRED from glab 1.105.0/client-go v2.40.1: "context deadline exceeded"
        // can mean exhausted 429 retries with no rate-limit wording or status digits,
        // or a network hang; both read Offline.
        // Multi-word phrases match as substrings after host/URL tokens are masked.
        if n.contains(' ') {
            transport_residue.contains(n)
        } else {
            glab_has_transport_word(&transport_residue, n)
        }
    }) || OFFLINE_STATUS.iter().any(|n| transport_residue.contains(n))
    {
        GlabFailure::Offline
    } else {
        GlabFailure::Broken
    }
}

/// Mask identifiable host tokens while preserving ambiguous bare diagnostic words.
/// Input text is lowercased as for `classify_glab_failure`.
pub(crate) fn classify_glab_failure_for_host(combined_lower: &str, host: &str) -> GlabFailure {
    let host = host.to_ascii_lowercase();
    let bare_host = host
        .rsplit_once(':')
        .filter(|(_, port)| !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit()))
        .map_or(host.as_str(), |(bare, _)| bare);
    // Hosts named after any classifier word keep their bare mentions: masking
    // one word of a phrase could turn an outage into a signed-out verdict.
    let diagnostic_host = bare_host == "429"
        || NETWORKISH
            .iter()
            .chain(OFFLINE_STATUS.iter())
            .chain(NOT_CONNECTED.iter())
            .chain(GLAB_RATE_LIMIT_PHRASES.iter())
            .flat_map(|phrase| phrase.split_whitespace())
            .any(|word| word == bare_host);
    let residue = combined_lower
        .split_whitespace()
        .map(|word| {
            let trimmed = trim_host_token_suffix(word);
            if (trimmed.eq_ignore_ascii_case(&host) || trimmed.eq_ignore_ascii_case(bare_host))
                && (trimmed != word || !diagnostic_host)
            {
                // Keep the token slot so masking cannot join diagnostic phrases.
                // Punctuation supplies no classifier words or digits.
                "?"
            } else {
                word
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    classify_glab_failure(&residue)
}

/// Like `has_standalone_word`, but '-' also counts as a word character because
/// hyphens join hostname labels.
fn glab_has_transport_word(text: &str, word: &str) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '-';
    text.match_indices(word).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + word.len()..].chars().next();
        !before.is_some_and(is_word) && !after.is_some_and(is_word)
    })
}

/// Whether `429` appears as a standalone token, so a hash, id, or port that merely
/// contains the digits doesn't match.
fn has_standalone_429(text: &str) -> bool {
    has_standalone_word(text, "429")
}

/// Whether `word` appears with no ASCII letter or digit on either side.
fn has_standalone_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + word.len()..].chars().next();
        !before.is_some_and(|c| c.is_ascii_alphanumeric())
            && !after.is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

/// Parse a `Logged in to <host> as <login>` line from `glab auth status` output,
/// tolerating a leading marker (`✓`, `-`, whitespace). `None` when unparseable.
fn parse_glab_login(output: &str) -> Option<String> {
    for line in output.lines() {
        if let Some((_, after)) = line.split_once("Logged in to ") {
            // after = "<host> as <login> (...)"
            if let Some((_, rest)) = after.split_once(" as ") {
                let login = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
                    .to_string();
                if !login.is_empty() {
                    return Some(login);
                }
            }
        }
    }
    None
}

/// Per-host GitLab health, with the anti-flap re-probe on an ambiguous failure.
async fn gitlab_health(host: &str) -> SessionHealth {
    let out = match run_glab_raw(None, &["auth", "status", "--hostname", host], GLAB_TIMEOUT).await
    {
        Ok(o) => o,
        Err(AppError::GlabNotFound) => {
            return SessionHealth::new("gitlab", host, SessionState::CliMissing)
        }
        Err(_) => return SessionHealth::new("gitlab", host, SessionState::Offline),
    };
    if out.code == 0 {
        let combined = format!("{}\n{}", out.stdout_lossy(), out.stderr);
        let mut h = SessionHealth::new("gitlab", host, SessionState::Healthy);
        h.login = parse_glab_login(&combined);
        apply_glab_expiry(&mut h, host).await;
        return h;
    }
    let raw = format!("{}\n{}", out.stdout_lossy(), out.stderr);
    match classify_glab_failure_for_host(&raw.to_lowercase(), host) {
        GlabFailure::NotConnected => SessionHealth::new("gitlab", host, SessionState::NotConnected),
        GlabFailure::Offline => SessionHealth::new("gitlab", host, SessionState::Offline),
        GlabFailure::RateLimited => glab_rate_limited(host, &raw),
        GlabFailure::Broken => {
            // ANTI-FLAP: confirm an ambiguous failure with a second probe before Broken.
            tokio::time::sleep(REPROBE_DELAY).await;
            match run_glab_raw(None, &["auth", "status", "--hostname", host], GLAB_TIMEOUT).await {
                Ok(o2) if o2.code == 0 => {
                    let combined2 = format!("{}\n{}", o2.stdout_lossy(), o2.stderr);
                    let mut h = SessionHealth::new("gitlab", host, SessionState::Healthy);
                    h.login = parse_glab_login(&combined2);
                    apply_glab_expiry(&mut h, host).await;
                    h
                }
                Ok(o2) => {
                    let raw2 = format!("{}\n{}", o2.stdout_lossy(), o2.stderr);
                    match classify_glab_failure_for_host(&raw2.to_lowercase(), host) {
                        GlabFailure::NotConnected => {
                            SessionHealth::new("gitlab", host, SessionState::NotConnected)
                        }
                        GlabFailure::Offline => {
                            SessionHealth::new("gitlab", host, SessionState::Offline)
                        }
                        GlabFailure::RateLimited => glab_rate_limited(host, &raw2),
                        GlabFailure::Broken => {
                            let mut h = SessionHealth::new("gitlab", host, SessionState::Broken);
                            h.detail = glab_broken_detail(&o2.stderr);
                            h
                        }
                    }
                }
                // A re-probe that couldn't even run (CLI vanished / timeout) → Offline.
                Err(_) => SessionHealth::new("gitlab", host, SessionState::Offline),
            }
        }
    }
}

/// A RateLimited GitLab session. The detail comes from `combined` (stdout + stderr),
/// the same text the classifier matched, so the reason shown is the one that fired.
/// `reset_at` stays `None`: GitLab's reset time is not probed.
fn glab_rate_limited(host: &str, combined: &str) -> SessionHealth {
    let mut h = SessionHealth::new("gitlab", host, SessionState::RateLimited);
    h.detail = glab_broken_detail(combined);
    h
}

/// A ≤200-char detail in `sanitize_detail`'s register from glab `output`: stderr for a
/// Broken session, the combined stdout + stderr the classifier matched for a
/// RateLimited one.
fn glab_broken_detail(output: &str) -> Option<String> {
    let detail = normalize_detail(output, 200);
    (!detail.is_empty()).then_some(detail)
}

/// GitLab token expiry for a Healthy session: `glab api personal_access_tokens/self`.
/// A 404 under an OAuth token is EXPECTED (that endpoint 404s for OAuth) → `method =
/// "oauth"`, no expiry. A `--hostname` rejection (runtime-validate) retries once
/// without it.
async fn apply_glab_expiry(health: &mut SessionHealth, host: &str) {
    let with_host = run_glab_raw(
        None,
        &["api", "personal_access_tokens/self", "--hostname", host],
        GLAB_TIMEOUT,
    )
    .await;
    let out = match with_host {
        Ok(o) if o.code == 0 => o,
        Ok(o) => {
            // Non-zero. If `--hostname` was rejected as unknown, retry without it.
            if o.stderr.to_lowercase().contains("unknown flag")
                || o.stderr.to_lowercase().contains("unknown shorthand")
            {
                match run_glab_raw(None, &["api", "personal_access_tokens/self"], GLAB_TIMEOUT)
                    .await
                {
                    Ok(o2) if o2.code == 0 => o2,
                    // Any other non-zero (notably a 404 under OAuth) → oauth, no expiry.
                    _ => {
                        health.method = Some("oauth".to_string());
                        return;
                    }
                }
            } else {
                // 404 under OAuth is the expected non-zero here.
                health.method = Some("oauth".to_string());
                return;
            }
        }
        Err(_) => return, // transport/timeout: leave the decided health untouched.
    };
    #[derive(serde::Deserialize)]
    struct GlabPat {
        #[serde(default)]
        expires_at: Option<String>,
        #[serde(default)]
        #[allow(dead_code)]
        active: Option<bool>,
    }
    match serde_json::from_str::<GlabPat>(&out.stdout_lossy()) {
        Ok(pat) => {
            health.method = Some("pat".to_string());
            if let Some(exp) = pat.expires_at.filter(|s| !s.is_empty()) {
                health.days_left = days_left_from_date_prefix(&exp, today_civil_days());
                health.expires_at = Some(exp);
            }
        }
        // Unparseable body: still authenticated (we got here from a Healthy session),
        // just no expiry info. Don't overwrite state.
        Err(_) => {
            health.method = Some("pat".to_string());
        }
    }
}

/// Account-scoped GitLab health — one entry per host `glab` is signed in to, probed
/// concurrently. Installed but zero known hosts → a single NotConnected entry;
/// `glab` missing → a single CliMissing entry.
async fn gitlab_accounts_health() -> Vec<SessionHealth> {
    let hosts = crate::forge::glab::known_hosts().await;
    if hosts.is_empty() {
        // Distinguish "glab missing" from "installed, no hosts" with a cheap probe:
        // if a status probe reports glab missing, it's CliMissing.
        match run_glab_raw(None, &["auth", "status"], GLAB_TIMEOUT).await {
            Err(AppError::GlabNotFound) => {
                return vec![SessionHealth::new(
                    "gitlab",
                    "gitlab.com",
                    SessionState::CliMissing,
                )]
            }
            _ => {
                return vec![SessionHealth::new(
                    "gitlab",
                    "gitlab.com",
                    SessionState::NotConnected,
                )]
            }
        }
    }
    let futures = hosts.iter().map(|h| gitlab_health(h));
    crate::forge::futures_join_all(futures).await
}

// ── Bitbucket ───────────────────────────────────────────────────────────────────

/// Bitbucket health: the keyring token + a `GET /user` probe. No CLI, so never
/// CliMissing; no expiry (API tokens carry none we can read). `method = "token"`.
async fn bitbucket_health(host: &str) -> SessionHealth {
    let creds = match crate::forge::http::load_credentials().await {
        Ok(c) => c,
        // No token stored → not connected.
        Err(AppError::BitbucketNotConfigured) => {
            return SessionHealth::new("bitbucket", host, SessionState::NotConnected)
        }
        // A keyring/transport error is inconclusive, not "broken".
        Err(_) => return SessionHealth::new("bitbucket", host, SessionState::Offline),
    };
    let mut health = match crate::forge::http::bb_get_text_status(&creds, "user").await {
        Ok((status, _body)) => {
            let state = match status {
                s if (200..300).contains(&s) => SessionState::Healthy,
                401 => SessionState::Broken,
                // Authenticated but scope-limited — still a valid credential.
                403 => SessionState::Healthy,
                _ => SessionState::Offline,
            };
            SessionHealth::new("bitbucket", host, state)
        }
        // Transport failure → inconclusive.
        Err(_) => SessionHealth::new("bitbucket", host, SessionState::Offline),
    };
    health.method = Some("token".to_string());
    if health.state == SessionState::Healthy {
        // Login = the stored keyring username, else email. A blocking keyring read on
        // a blocking thread (like http.rs). The response body is never parsed.
        health.login = bitbucket_login().await;
    }
    health
}

/// The stored Bitbucket display login (username, else email) from the keyring.
async fn bitbucket_login() -> Option<String> {
    use crate::forge::http::{BB_HOST, KEY_EMAIL, KEY_USERNAME};
    tauri::async_runtime::spawn_blocking(|| {
        let username = crate::secrets::read_forge_secret(BB_HOST, KEY_USERNAME)
            .ok()
            .flatten()
            .filter(|s| !s.is_empty());
        username.or_else(|| {
            crate::secrets::read_forge_secret(BB_HOST, KEY_EMAIL)
                .ok()
                .flatten()
                .filter(|s| !s.is_empty())
        })
    })
    .await
    .ok()
    .flatten()
}

// ── Reconnect driver ────────────────────────────────────────────────────────────

/// The process-wide cancel registry: `session_id` → a `Notify` the cancel command
/// fires. The `session_id` is generated by the frontend (a uuid), so cancel needs no
/// round-trip to learn an id. Entries are removed on EVERY exit path (a leaked entry
/// per attempt would be a bug).
static RECONNECT_REGISTRY: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Register (or adopt) the cancel `Notify` for `session_id`. Uses
/// `entry().or_insert_with(...)`, NOT `insert`: a cancel that landed FIRST left a
/// tombstone holding a `notify_one` permit, and replacing it would orphan the child
/// (React StrictMode fires reconnect→cancel faster than resolve+spawn can register).
/// The adopted permit is consumed on the driver's first `.notified()` poll.
fn register_reconnect(session_id: &str) -> Arc<Notify> {
    RECONNECT_REGISTRY
        .lock()
        .expect("reconnect registry poisoned")
        .entry(session_id.to_string())
        .or_insert_with(|| Arc::new(Notify::new()))
        .clone()
}

/// Remove `session_id` from the registry (idempotent — safe on every exit path).
fn unregister_reconnect(session_id: &str) {
    RECONNECT_REGISTRY
        .lock()
        .expect("reconnect registry poisoned")
        .remove(session_id);
}

/// RAII cleanup for a registered reconnect: unregisters on drop, so every exit path
/// out of `forge_reconnect` after registration (including a panic) removes the entry.
/// Carries the `Notify` the driver waits on.
struct ReconnectGuard {
    session_id: String,
    notify: Arc<Notify>,
}

impl Drop for ReconnectGuard {
    fn drop(&mut self) {
        unregister_reconnect(&self.session_id);
    }
}

/// A reconnect host is a hostname, or a bracketed IPv6 literal, with an optional
/// numeric port — no scheme, no path, no shell syntax. The port is allowed because
/// `gh auth login --hostname host:8443` is exactly how a ported instance registers,
/// and the value becomes a `--hostname` argument the CLIs key their stored
/// credentials by. One grammar, shared with the credential-key guard so the two
/// can't drift.
fn valid_reconnect_host(host: &str) -> bool {
    crate::forge::is_safe_authority(host)
}

/// The most extra scopes one reconnect may request — a scope hint asks for one, and
/// a caller sending a long list is malformed rather than ambitious.
const MAX_RECONNECT_SCOPES: usize = 4;

/// The argv for a reconnect child, pure so the flag spelling and the scope rules are
/// pinned by tests rather than by a live CLI. `scopes` ride a GitHub *refresh* only:
/// that is the one gh flow that widens an existing token's grants (`gh auth refresh
/// -s <scope>`), while `auth login` re-runs the whole OAuth flow and glab has no
/// equivalent — so a scope arriving on any other arm is refused, never dropped
/// silently, since dropping it would hand back a session still missing the scope.
fn reconnect_args(
    provider: &str,
    mode: &str,
    host: &str,
    scopes: &[String],
) -> AppResult<Vec<String>> {
    if !scopes.is_empty() {
        if provider != "github" || mode != "refresh" {
            return Err(AppError::InvalidArgument(
                "scopes apply only to a GitHub refresh".into(),
            ));
        }
        if scopes.len() > MAX_RECONNECT_SCOPES {
            return Err(AppError::InvalidArgument(format!(
                "too many scopes: {}",
                scopes.len()
            )));
        }
        // `[a-z0-9_:]+` — the whole shape of an OAuth scope (`repo`,
        // `admin:repo_hook`, `delete_repo`); anything else can't be one.
        if let Some(bad) = scopes.iter().find(|s| {
            s.is_empty()
                || !s
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == ':')
        }) {
            return Err(AppError::InvalidArgument(format!("invalid scope: {bad}")));
        }
    }
    let mut args: Vec<String> = match (provider, mode) {
        ("github", "refresh") => vec!["auth", "refresh", "--hostname", host],
        ("github", _) => vec![
            "auth",
            "login",
            "--hostname",
            host,
            "--web",
            "--skip-ssh-key",
            "--git-protocol",
            "https",
        ],
        // glab has no `refresh` subcommand — login re-runs OAuth in both modes.
        ("gitlab", _) => vec!["auth", "login", "--hostname", host, "--web"],
        ("bitbucket", _) => {
            return Err(AppError::InvalidArgument(
                "Reconnect Bitbucket in Settings → Accounts.".into(),
            ))
        }
        (other, _) => {
            return Err(AppError::InvalidArgument(format!(
                "unknown provider: {other}"
            )))
        }
    }
    .into_iter()
    .map(String::from)
    .collect();
    for scope in scopes {
        args.push("-s".to_string());
        args.push(scope.clone());
    }
    Ok(args)
}

/// A cancellable `gh`/`glab` re-auth driver. Spawns the device-flow login/refresh
/// child, streams its stdout+stderr as sanitized `ReconnectEvent`s, and resolves when
/// the child exits or is cancelled. `session_id` is a frontend uuid; `mode` is
/// `"login"` | `"refresh"`; `provider` is `github` | `gitlab` (Bitbucket has no CLI
/// reconnect — it errors). `scopes` widen a GitHub refresh (see `reconnect_args`).
///
/// gh refreshes the host's ACTIVE account: on a multi-account host the granted scopes
/// land on whichever account `gh auth switch` last selected, not necessarily the one
/// whose missing scope prompted the call.
#[tauri::command]
pub async fn forge_reconnect(
    session_id: String,
    provider: String,
    host: String,
    mode: String,
    scopes: Option<Vec<String>>,
    on_event: Channel<ReconnectEvent>,
) -> AppResult<()> {
    // ── Validate every input before spawning anything ──
    if !valid_session_id(&session_id) {
        return Err(AppError::InvalidArgument("invalid session id".into()));
    }
    if !valid_reconnect_host(&host) {
        return Err(AppError::InvalidArgument(format!("invalid host: {host}")));
    }
    if !matches!(mode.as_str(), "login" | "refresh") {
        return Err(AppError::InvalidArgument(format!("invalid mode: {mode}")));
    }
    // Built before registering: a rejected provider/scope must not seed a registry
    // entry, and the build is sync — nothing can race in ahead of the registration.
    let args = reconnect_args(&provider, &mode, &host, scopes.as_deref().unwrap_or(&[]))?;
    let is_github = provider == "github";
    let bin_names: &[&str] = if is_github { &["gh"] } else { &["glab"] };

    // Register BEFORE the async resolve+spawn so a cancel racing ahead of them is
    // captured (see `register_reconnect`). The guard unregisters on every exit path
    // below, including the resolve/spawn error returns.
    let guard = ReconnectGuard {
        session_id: session_id.clone(),
        notify: register_reconnect(&session_id),
    };

    let Some(binary) = crate::agent::resolve_named(bin_names, None).await else {
        return Err(if is_github {
            AppError::GhNotFound
        } else {
            AppError::GlabNotFound
        });
    };

    // The driver waits on the guard's `Notify` (which may already carry a cancel
    // permit). The guard lives across this await and unregisters on return.
    bump_gh_epoch_after(
        is_github,
        run_reconnect_child(
            guard.notify.clone(),
            &binary,
            &args,
            is_github,
            &host,
            &on_event,
        ),
    )
    .await
}

/// A GitHub reconnect spawns gh outside its runner and may change the active account on
/// any outcome (a cancel or timeout leaves it unknown), so every return invalidates
/// memos keyed on the gh auth epoch.
async fn bump_gh_epoch_after<T>(is_github: bool, run: impl std::future::Future<Output = T>) -> T {
    let out = run.await;
    if is_github {
        crate::github::runner::bump_gh_auth_epoch();
    }
    out
}

// The frontend refetches on this event, so memos must already be invalid when it
// arrives; the wrapper's after-return bump covers every other exit.
fn send_reconnect_finished(is_github: bool, epoch: &AtomicU64, send: impl FnOnce()) {
    if is_github {
        epoch.fetch_add(1, Ordering::SeqCst);
    }
    send();
}

/// Cancel an in-flight reconnect by its frontend-generated `session_id`. Fires the
/// registered `Notify`; an id that isn't registered yet gets a tombstone the later
/// registration adopts (see `cancel_reconnect`).
#[tauri::command]
pub async fn forge_reconnect_cancel(session_id: String) -> AppResult<()> {
    // Validate before touching the registry — same grammar gate as `forge_reconnect`,
    // so a malformed id can't seed a tombstone.
    if !valid_session_id(&session_id) {
        return Err(AppError::InvalidArgument("invalid session id".into()));
    }
    cancel_reconnect(&session_id);
    Ok(())
}

/// Fire the cancel for `session_id` — adopting the registered `Notify` when present,
/// else creating a tombstone the later-registering flow adopts. `notify_one` stores a
/// permit, so a cancel is never lost whether it arrives mid-loop or pre-registration.
///
/// A tombstone this call CREATES may never be adopted (nothing ever registers, or the
/// session already finished), which would grow the map unbounded — so in that case
/// only, schedule `sweep_unadopted_tombstone` to reclaim it if it stays unadopted.
fn cancel_reconnect(session_id: &str) {
    use std::collections::hash_map::Entry;
    let mut map = RECONNECT_REGISTRY
        .lock()
        .expect("reconnect registry poisoned");
    let (notify, created) = match map.entry(session_id.to_string()) {
        // A live flow already registered here → adopt its Notify (do NOT sweep — the
        // flow's RAII guard removes the entry on drop).
        Entry::Occupied(e) => (e.get().clone(), false),
        // Absent → insert a tombstone the later-registering flow will adopt (or that
        // the sweep below reclaims if nothing ever does).
        Entry::Vacant(e) => (e.insert(Arc::new(Notify::new())).clone(), true),
    };
    drop(map);
    notify.notify_one();
    if created {
        let id = session_id.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(TOMBSTONE_SWEEP_DELAY).await;
            sweep_unadopted_tombstone(&id);
        });
    }
}

/// How long a cancel-created tombstone is kept before the sweep reclaims it if unadopted.
/// Comfortably longer than the resolve+spawn window a racing flow needs to adopt it.
const TOMBSTONE_SWEEP_DELAY: Duration = Duration::from_secs(60);

/// Remove `session_id` ONLY IF it's still an unadopted tombstone — i.e. the map holds
/// the sole `Arc` (`strong_count == 1` under the lock). A flow that adopted the entry
/// holds a clone via its RAII guard and removes it itself on drop, so any count above
/// 1 means the sweep must not touch it.
fn sweep_unadopted_tombstone(session_id: &str) {
    let mut map = RECONNECT_REGISTRY
        .lock()
        .expect("reconnect registry poisoned");
    if let Some(n) = map.get(session_id) {
        if Arc::strong_count(n) == 1 {
            map.remove(session_id);
        }
    }
}

/// Spawn + drive the reconnect child. Reads stdout AND stderr concurrently (the
/// one-time code can land on either), sanitizes every line, and emits at most two
/// `Code` events (see [`ReconnectParse::step`]). `host` is the already-validated flow
/// host every extracted URL is pinned to. Registry cleanup is the caller's
/// `ReconnectGuard`, not this fn.
async fn run_reconnect_child(
    cancel: Arc<Notify>,
    binary: &PathBuf,
    args: &[String],
    is_github: bool,
    host: &str,
    on_event: &Channel<ReconnectEvent>,
) -> AppResult<()> {
    let mut cmd = Command::new(binary);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(args.iter().map(String::as_str));
    // Non-interactive + quiet. Deliberately no GH_PROMPT_DISABLED — stdin-null
    // suffices and that env var's effect on the web flow is unvalidated.
    cmd.env("NO_COLOR", "1").env("CLICOLOR", "0");
    // gh's forced colour outranks NO_COLOR.
    cmd.env_remove("CLICOLOR_FORCE");
    if is_github {
        cmd.env("GH_NO_UPDATE_NOTIFIER", "1");
    } else {
        // Share glab's runner seam for token scoping and quiet CLI settings;
        // see glab::configure_child_env for the update switch's measured contract.
        super::glab::configure_reconnect_child(&mut cmd, args).await;
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            if is_github {
                AppError::GhNotFound
            } else {
                AppError::GlabNotFound
            }
        } else {
            AppError::Io(e)
        }
    })?;

    // Merge stdout + stderr line streams — the one-time code can land on either.
    let stdout = child.stdout.take().expect("stdout piped");
    let stderr = child.stderr.take().expect("stderr piped");
    let mut out_lines = BufReader::new(stdout).lines();
    let mut err_lines = BufReader::new(stderr).lines();

    let mut parse = ReconnectParse::default();
    let mut collected: Vec<String> = Vec::new();
    let mut cancelled = false;
    let mut timed_out = false;
    let mut send_failed = false;
    let mut out_done = false;
    let mut err_done = false;

    let deadline = tokio::time::sleep(RECONNECT_TIMEOUT);
    tokio::pin!(deadline);

    loop {
        if out_done && err_done {
            break;
        }
        tokio::select! {
            _ = &mut deadline => {
                timed_out = true;
                let _ = child.start_kill();
                break;
            }
            _ = cancel.notified() => {
                cancelled = true;
                let _ = child.start_kill();
                break;
            }
            line = out_lines.next_line(), if !out_done => {
                match line {
                    Ok(Some(l)) => {
                        if !handle_reconnect_line(
                            &l, host, &mut parse, &mut collected, on_event,
                        ) {
                            send_failed = true;
                            let _ = child.start_kill();
                            break;
                        }
                    }
                    _ => out_done = true,
                }
            }
            line = err_lines.next_line(), if !err_done => {
                match line {
                    Ok(Some(l)) => {
                        if !handle_reconnect_line(
                            &l, host, &mut parse, &mut collected, on_event,
                        ) {
                            send_failed = true;
                            let _ = child.start_kill();
                            break;
                        }
                    }
                    _ => err_done = true,
                }
            }
        }
    }

    // Registry cleanup is owned by `ReconnectGuard` in `forge_reconnect` (it drops on
    // every return path, including this one).

    let mut status = None;
    if !(cancelled || timed_out || send_failed) {
        match await_reconnect_exit(child.wait(), &cancel, deadline.as_mut()).await {
            ReconnectExit::Exited(s) => status = Some(s),
            ReconnectExit::Cancelled => cancelled = true,
            ReconnectExit::TimedOut => timed_out = true,
        }
    }

    if cancelled || timed_out || send_failed {
        // Ensure the child is gone (kill_on_drop is a backstop; be explicit).
        let _ = child.kill().await;
        if send_failed {
            // The frontend is gone — nothing to emit to.
            return Ok(());
        }
        let message = if cancelled { "cancelled" } else { "timed out" };
        send_reconnect_finished(is_github, gh_auth_epoch_counter(), || {
            let _ = on_event.send(ReconnectEvent::Finished {
                ok: false,
                login: None,
                message: Some(message.to_string()),
            });
        });
        return Ok(());
    }

    let ok = matches!(status, Some(Ok(s)) if s.success());
    if ok {
        let login = parse_reconnect_login(&collected);
        send_reconnect_finished(is_github, gh_auth_epoch_counter(), || {
            let _ = on_event.send(ReconnectEvent::Finished {
                ok: true,
                login,
                message: None,
            });
        });
    } else {
        // The last non-empty (already-sanitized) line as the failure message.
        let message = collected
            .iter()
            .rev()
            .find(|l| !l.trim().is_empty())
            .cloned();
        send_reconnect_finished(is_github, gh_auth_epoch_counter(), || {
            let _ = on_event.send(ReconnectEvent::Finished {
                ok: false,
                login: None,
                message,
            });
        });
    }
    Ok(())
}

/// How the reconnect child's post-stream wait ended.
enum ReconnectExit {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Wait for the child once both streams closed. A CLI can close stdio and stay alive,
/// and `kill_on_drop` can't fire while this future lives, so cancel and the deadline
/// stay armed here exactly as in the stream loop.
async fn await_reconnect_exit(
    wait: impl std::future::Future<Output = std::io::Result<std::process::ExitStatus>>,
    cancel: &Notify,
    deadline: std::pin::Pin<&mut tokio::time::Sleep>,
) -> ReconnectExit {
    // Biased toward the exit: a child that exited in the same poll a cancel or the
    // deadline fired must report its real outcome.
    tokio::select! {
        biased;
        status = wait => ReconnectExit::Exited(status),
        _ = cancel.notified() => ReconnectExit::Cancelled,
        _ = deadline => ReconnectExit::TimedOut,
    }
}

/// What one reconnect flow has parsed out of its output so far, and what it has
/// already told the frontend. Carried across every line of both streams.
#[derive(Default)]
struct ReconnectParse {
    code: Option<String>,
    url: Option<String>,
    url_emitted: bool,
    code_emitted: bool,
}

impl ReconnectParse {
    /// Fold one output line into the parse state and decide what it emits, in order:
    /// a `Code` event when known state improved, then the sanitized `Line`. `clean` is
    /// the sanitized (redacted, ≤300-char) text the `Line` carries; `raw` is the
    /// untruncated original, which only URL extraction reads. Empty lines emit nothing.
    ///
    /// A `Code` carrying the parsed code swallows its line — the code renders instead.
    /// A URL-ONLY `Code` does not: with no code parsed, the CLI's raw output is the
    /// primary UI, and the URL-bearing line is the one that explains what happened.
    ///
    /// `Code` re-emits only when known state IMPROVES — the URL as soon as it is known,
    /// then once more if the code's wording is recognised afterwards — so a flow emits
    /// at most two of them.
    fn step(&mut self, raw: &str, clean: &str, host: &str) -> Vec<ReconnectEvent> {
        if self.code.is_none() {
            self.code = find_one_time_code(clean);
        }
        if self.url.is_none() {
            self.url = find_flow_url(raw, host);
        }
        let mut out = Vec::new();
        let mut swallow_line = false;
        if let Some(url) = self.url.clone() {
            let have_code = self.code.is_some();
            if !self.url_emitted || (have_code && !self.code_emitted) {
                self.url_emitted = true;
                self.code_emitted = have_code;
                swallow_line = have_code;
                out.push(ReconnectEvent::Code {
                    code: self.code.clone(),
                    url,
                });
            }
        }
        if !swallow_line && !clean.trim().is_empty() {
            out.push(ReconnectEvent::Line {
                text: clean.to_string(),
            });
        }
        out
    }
}

/// Process one raw output line: sanitize it, fold it into `parse`, and send whatever
/// that step decided to emit, in order. Returns `false` when a channel send failed
/// (frontend gone) so the caller can tear down.
fn handle_reconnect_line(
    raw: &str,
    host: &str,
    parse: &mut ReconnectParse,
    collected: &mut Vec<String>,
    on_event: &Channel<ReconnectEvent>,
) -> bool {
    let clean = sanitize_line(raw);
    collected.push(clean.clone());
    // `all` short-circuits, so a failed send stops the rest of this line's events.
    parse
        .step(raw, &clean, host)
        .into_iter()
        .all(|event| on_event.send(event).is_ok())
}

/// A best-effort login from the collected reconnect output
/// (`Logged in as <login>` / `account <login>`).
fn parse_reconnect_login(lines: &[String]) -> Option<String> {
    for line in lines {
        let after = line
            .split_once("Logged in as ")
            .or_else(|| line.split_once(" account "))
            .map(|(_, rest)| rest);
        if let Some(rest) = after {
            let login = rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
                .to_string();
            if !login.is_empty() {
                return Some(login);
            }
        }
    }
    None
}

// ── Sanitization / parsing helpers (pure — unit-tested) ─────────────────────────

/// A `session_id` must match `[A-Za-z0-9-]{8,64}` (accommodates a uuid).
fn valid_session_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Sanitize a line for forwarding to the frontend: redact token-ish runs, then
/// truncate to ≤300 chars. Also used to bound a `detail` string.
fn sanitize_line(raw: &str) -> String {
    let redacted = redact_tokens(raw);
    // Truncate to 300 chars (char-boundary safe).
    redacted.chars().take(300).collect()
}

/// The register every `SessionHealth.detail` is minted in, capped at 300 chars (the
/// same bound as `sanitize_line`). See `normalize_detail`.
fn sanitize_detail(raw: &str) -> String {
    normalize_detail(raw, 300)
}

/// CLI wrappers that precede the forge's own message: glab's API-failure framing and
/// Go's oauth2 error prefix.
const DETAIL_WRAPPERS: [&str; 2] = ["API call failed:", "oauth2:"];

/// glab's styled failure banner, once trimmed of its padding.
const GLAB_ERROR_BANNER: &str = "ERROR";

/// glab's closing summary across every configured host, after its status glyph.
const GLAB_AGGREGATE_SUMMARY: &str =
    "could not authenticate to one or more of the configured GitLab instances";

/// glab's trailing banner and host-wide summary: they say THAT something failed,
/// never why, so they give way to any specific failure line.
fn is_aggregate_failure(text: &str) -> bool {
    text == GLAB_ERROR_BANNER
        || text
            .get(..GLAB_AGGREGATE_SUMMARY.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(GLAB_AGGREGATE_SUMMARY))
}

/// Redacts tokens, then reduces CLI output to the forge's own words on one line: host
/// header lines, status glyphs, announced `<host>:` prefixes and `DETAIL_WRAPPERS`
/// go, success (✓) lines and aggregate failure lines go while a specific failure
/// line remains, and an over-`cap` result is cut at a word with an ellipsis, never
/// leaving an unbalanced quote. At most `cap` chars.
fn normalize_detail(raw: &str, cap: usize) -> String {
    let redacted = redact_tokens(raw).replace('\r', "\n");
    let mut failures = Vec::new();
    let mut successes = Vec::new();
    let mut hosts = Vec::new();
    for line in redacted.lines().map(str::trim) {
        if line.is_empty() {
            continue;
        }
        if host_token_len(line) == Some(line.len()) {
            hosts.push(line.to_string());
            continue;
        }
        let (success, text) = strip_detail_framing(line, &mut hosts);
        match (text.is_empty(), success) {
            (true, _) => {}
            (false, true) => successes.push(text),
            (false, false) => failures.push(text),
        }
    }
    // Aggregate lines give way to a specific failure, then the bare banner to the summary.
    if failures.iter().any(|text| !is_aggregate_failure(text)) {
        failures.retain(|text| !is_aggregate_failure(text));
    } else if failures.iter().any(|text| text != GLAB_ERROR_BANNER) {
        failures.retain(|text| text != GLAB_ERROR_BANNER);
    }
    let kept = if failures.is_empty() {
        successes
    } else {
        failures
    };
    let mut joined = String::new();
    for text in kept {
        if !joined.is_empty() {
            if !joined.ends_with(['.', '!', '?', ':', ';']) {
                joined.push('.');
            }
            joined.push(' ');
        }
        joined.push_str(&text);
    }
    drop_unbalanced_quote(&truncate_at_word(&joined, cap))
}

/// One output line without its CLI framing, and whether it carried a success glyph.
/// `hosts` holds the hosts this output names as its own (a header line, or a host
/// leading a status glyph); only those lose a `<host>:` prefix, so a file name such as
/// `config.yml:` keeps its place in the message.
fn strip_detail_framing(line: &str, hosts: &mut Vec<String>) -> (bool, String) {
    let mut s = line;
    let mut success = false;
    loop {
        let before = s.len();
        if let Some(n) = host_token_len(s) {
            let (host, rest) = s.split_at(n);
            if rest.starts_with(char::is_whitespace) && status_glyph(rest.trim_start()).is_some() {
                // glab's host header run together with the status line under it.
                hosts.push(host.to_string());
                s = rest.trim_start();
            } else if let Some(after) = rest
                .strip_prefix(':')
                .filter(|a| a.starts_with(char::is_whitespace))
                .filter(|_| hosts.iter().any(|h| h.eq_ignore_ascii_case(host)))
            {
                s = after.trim_start();
            }
        }
        if let Some((ok, n)) = status_glyph(s) {
            success |= ok;
            s = s[n..].trim_start();
        }
        for wrapper in DETAIL_WRAPPERS {
            if s.get(..wrapper.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(wrapper))
            {
                s = s[wrapper.len()..].trim_start();
            }
        }
        if s.len() == before {
            return (success, unwrap_quoted_detail(s));
        }
    }
}

/// A leading CLI status glyph followed by whitespace: `(is_success, byte length)`.
fn status_glyph(s: &str) -> Option<(bool, usize)> {
    let mut chars = s.chars();
    let c = chars.next()?;
    if !chars.next().is_some_and(char::is_whitespace) {
        return None;
    }
    match c {
        '✓' | '✔' => Some((true, c.len_utf8())),
        '✗' | '✘' | '×' | 'x' | 'X' | '!' | '-' | '*' | '•' => Some((false, c.len_utf8())),
        _ => None,
    }
}

/// The byte length of a leading hostname (`gitlab.com`, `ghes.example:8443`): dotted
/// labels ending in an alphabetic TLD, so a version or decimal never reads as one.
fn host_token_len(s: &str) -> Option<usize> {
    let mut n = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .unwrap_or(s.len());
    let host = &s[..n];
    let tld = host.rsplit('.').next().unwrap_or("");
    if !host.contains('.') || tld.is_empty() || !tld.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    if let Some(port) = s[n..].strip_prefix(':') {
        let digits = port
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(port.len());
        if digits > 0 {
            n += 1 + digits;
        }
    }
    Some(n)
}

/// Go's oauth2 errors print as `"code" "description"` (`%q %q`): the description is the
/// forge's own sentence, the snake_case code is not. Text that isn't wholly quoted
/// segments passes through; an unterminated last segment (upstream truncation) keeps
/// what it holds.
fn unwrap_quoted_detail(s: &str) -> String {
    let mut segments: Vec<String> = Vec::new();
    let mut rest = s;
    while let Some(body) = rest.strip_prefix('"') {
        let mut segment = String::new();
        let mut end = None;
        let mut chars = body.char_indices();
        while let Some((i, c)) = chars.next() {
            match c {
                '\\' => segment.extend(chars.next().map(|(_, escaped)| escaped)),
                '"' => {
                    end = Some(i + 1);
                    break;
                }
                _ => segment.push(c),
            }
        }
        segments.push(segment);
        rest = end.map_or("", |e| body[e..].trim_start());
    }
    if segments.is_empty() || !rest.is_empty() {
        return s.to_string();
    }
    let sentence = segments
        .iter()
        .find(|seg| seg.contains(char::is_whitespace));
    sentence.or(segments.first()).cloned().unwrap_or_default()
}

/// `s` in at most `cap` chars: whole when it fits, else cut at the last word boundary
/// in the back half (a hard cut for one unbroken run) with an ellipsis.
fn truncate_at_word(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let head: String = s.chars().take(cap.saturating_sub(1)).collect();
    let cut = head
        .rfind(char::is_whitespace)
        .filter(|&i| head[..i].chars().count() >= cap / 2)
        .map_or(head.as_str(), |i| &head[..i]);
    let mut out = cut
        .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ':'))
        .to_string();
    out.push('…');
    out
}

/// `s` without its last `"` when the quotes don't pair — the opening of a quoted span
/// a cut ended inside.
fn drop_unbalanced_quote(s: &str) -> String {
    match s.rfind('"') {
        Some(i) if s.matches('"').count() % 2 == 1 => format!("{}{}", &s[..i], &s[i + 1..]),
        _ => s.to_string(),
    }
}

/// Replace any token-ish substring with `[redacted]`. Covers gh (`gho_`, `ghp_`,
/// `github_pat_`) and glab (`glpat-`) prefixes and the run of token characters that
/// follows. Defense-in-depth: no token material may ever reach an event, detail, or
/// log.
fn redact_tokens(input: &str) -> String {
    const PREFIXES: [&str; 4] = ["gho_", "ghp_", "github_pat_", "glpat-"];
    let mut result = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    'outer: while i < input.len() {
        // Only attempt a match at a char boundary.
        if input.is_char_boundary(i) {
            for pfx in PREFIXES {
                if input[i..].starts_with(pfx) {
                    // Consume the prefix + the following token run
                    // ([A-Za-z0-9_-]) as one redacted unit.
                    let mut j = i + pfx.len();
                    while j < bytes.len() {
                        let c = bytes[j];
                        if c.is_ascii_alphanumeric() || c == b'_' || c == b'-' {
                            j += 1;
                        } else {
                            break;
                        }
                    }
                    result.push_str("[redacted]");
                    i = j;
                    continue 'outer;
                }
            }
        }
        // Copy this byte's char through unchanged.
        let ch_len = utf8_char_len(bytes[i]);
        let end = (i + ch_len).min(input.len());
        result.push_str(&input[i..end]);
        i = end;
    }
    result
}

/// The byte length of a UTF-8 char from its lead byte (1..=4).
fn utf8_char_len(lead: u8) -> usize {
    if lead < 0x80 {
        1
    } else if lead >> 5 == 0b110 {
        2
    } else if lead >> 4 == 0b1110 {
        3
    } else if lead >> 3 == 0b11110 {
        4
    } else {
        1 // invalid lead — advance one byte to make progress.
    }
}

/// Extract a device one-time code like `3285-B415`. Requires the literal `one-time
/// code` (case-insensitive), then reads the next token across a run of `:`, `(`, and
/// whitespace, then gates it on the `<4+ alnum>-<4+ alnum>` shape — so gh's two known
/// punctuations both parse (`one-time code: XXXX-YYYY`, and with its clipboard default
/// on, `One-time code (XXXX-YYYY) copied to clipboard`) while prose following the
/// phrase does not. Deliberately narrow: the code is the ADJACENT token, never a
/// shape-match found elsewhere in the line. Hand-rolled (no regex dep).
fn find_one_time_code(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    let idx = lower.find("one-time code")?;
    let after = &line[idx + "one-time code".len()..];
    let after = after.trim_start_matches(|c: char| c == ':' || c == '(' || c.is_whitespace());
    // Read the first token: [A-Za-z0-9-] run.
    let token: String = after
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    // Must be `<4+ alnum>-<4+ alnum>` (a single hyphen splitting two groups).
    let mut parts = token.split('-');
    let (a, b, rest) = (parts.next(), parts.next(), parts.next());
    match (a, b, rest) {
        (Some(a), Some(b), None)
            if a.len() >= 4
                && b.len() >= 4
                && a.chars().all(|c| c.is_ascii_alphanumeric())
                && b.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            Some(token)
        }
        _ => None,
    }
}

/// The longest a verification URL may be. glab's OAuth authorize URL measured 377
/// chars, so the bound is generous; past it the candidate is REFUSED rather than
/// truncated — half a URL is worse than none.
const MAX_FLOW_URL: usize = 2048;

/// The verification URL carried by one output line, host-pinned to the flow's own
/// authority. Extracted from the REDACTED but UNTRUNCATED line, so a URL longer than
/// the 300-char `Line` cap survives intact (glab prints its 377-char authorize URL
/// inside a 405-char line). The pin is what makes the URL safe to open without a
/// click: a docs link in a CLI error message must never qualify, and
/// `ReconnectParse::url` being first-match-sticky means a stray URL would also block
/// the real one. The compare elides the scheme's default web port from both sides —
/// the rule [`crate::forge::web_authority`] pins — so a host registered `h:443` still
/// matches the portless URL gh prints for it; any other port stays, being the
/// instance's identity.
fn find_flow_url(raw: &str, host: &str) -> Option<String> {
    let url = find_url(&redact_tokens(raw))?;
    // Content gates run on the candidate AS FOUND: the punctuation trim below strips
    // a `]`, which would otherwise carry a redacted URL past this check.
    if url.chars().count() > MAX_FLOW_URL || url.contains("[redacted]") {
        return None;
    }
    // Prose punctuation around a URL rides the whitespace-terminated run into
    // `openUrl`, which now fires without a click.
    let url = url.trim_end_matches(['.', ',', ';', ':', ')', ']']);
    let authority = url_authority(url)?;
    // `user:pass@host` reads as the host to a human, and this URL is both displayed
    // and opened.
    if authority.contains('@') {
        return None;
    }
    let https = url.starts_with("https://");
    if !without_default_web_port(authority, https)
        .eq_ignore_ascii_case(without_default_web_port(host, https))
    {
        return None;
    }
    Some(url.to_string())
}

/// A `host[:port]` with the scheme's default web port elided (`:443` https, `:80`
/// http) — [`crate::forge::web_authority`]'s rule, applied to a bare authority.
fn without_default_web_port(authority: &str, https: bool) -> &str {
    let default_port = if https { ":443" } else { ":80" };
    authority.strip_suffix(default_port).unwrap_or(authority)
}

/// A URL's authority — everything between `://` and the first `/`, `?`, or `#`.
/// `None` for anything that isn't an `https`/`http` URL with a non-empty authority.
fn url_authority(url: &str) -> Option<&str> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    (!authority.is_empty()).then_some(authority)
}

/// Extract the first `http://` / `https://` URL from a line (runs until whitespace).
fn find_url(line: &str) -> Option<String> {
    for scheme in ["https://", "http://"] {
        if let Some(idx) = line.find(scheme) {
            let url: String = line[idx..]
                .chars()
                .take_while(|c| !c.is_whitespace())
                .collect();
            if url.len() > scheme.len() {
                return Some(url);
            }
        }
    }
    None
}

/// The number of days a `YYYY-MM-DD`-prefixed date string is from `today` (given as
/// days since the civil epoch). `None` when the leading date can't be parsed. A
/// trailing time / timezone after the date prefix is ignored.
fn days_left_from_date_prefix(value: &str, today_days: i64) -> Option<i64> {
    let date = value.trim();
    // Take the leading `YYYY-MM-DD`.
    let bytes = date.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let is_digit = |b: u8| b.is_ascii_digit();
    if !(is_digit(bytes[0])
        && is_digit(bytes[1])
        && is_digit(bytes[2])
        && is_digit(bytes[3])
        && bytes[4] == b'-'
        && is_digit(bytes[5])
        && is_digit(bytes[6])
        && bytes[7] == b'-'
        && is_digit(bytes[8])
        && is_digit(bytes[9]))
    {
        return None;
    }
    let year: i64 = date[0..4].parse().ok()?;
    let month: i64 = date[5..7].parse().ok()?;
    let day: i64 = date[8..10].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let target = days_from_civil(year, month, day);
    Some(target - today_days)
}

/// Days since the civil epoch (1970-01-01) for a proleptic-Gregorian date — Howard
/// Hinnant's `days_from_civil` algorithm (well-known, bounded, no external deps).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146097 + doe - 719468
}

/// Today as days since the civil epoch, from the wall clock (UTC).
fn today_civil_days() -> i64 {
    use chrono::Datelike;
    let now = chrono::Utc::now().date_naive();
    days_from_civil(now.year() as i64, now.month() as i64, now.day() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{Kind, Node, Scan, Seen};

    fn probe_signature(result: &AppResult<GhJsonProbe>) -> String {
        match result {
            Ok(GhJsonProbe::Parsed(map)) => serde_json::to_string(
                &map.iter()
                    .map(|(host, accounts)| {
                        (
                            host,
                            accounts
                                .iter()
                                .map(|a| (&a.state, a.active, &a.login, &a.error))
                                .collect::<Vec<_>>(),
                        )
                    })
                    .collect::<std::collections::BTreeMap<_, _>>(),
            )
            .unwrap(),
            Ok(GhJsonProbe::UnknownFlag) => "unknown flag".into(),
            Ok(GhJsonProbe::Inconclusive(detail)) => format!("inconclusive: {detail:?}"),
            Err(AppError::Io(error)) => format!(
                "{:?}: {}",
                error.kind(),
                AppError::Io(std::io::Error::new(error.kind(), error.to_string()))
            ),
            Err(error) => error.to_string(),
        }
    }

    #[tokio::test]
    async fn status_flight_shares_one_timeout_with_four_waiters() {
        use std::sync::atomic::AtomicUsize;
        let cell = ProbeCell::default();
        let epoch = AtomicU64::new(7);
        let spawns = AtomicUsize::new(0);
        let (release, gate) = tokio::sync::oneshot::channel();
        let leader = gh_status_json_with(&cell, &epoch, async {
            spawns.fetch_add(1, Ordering::SeqCst);
            gate.await.unwrap();
            Err(AppError::Timeout(30))
        });
        let waiter = || {
            gh_status_json_with(&cell, &epoch, async {
                spawns.fetch_add(1, Ordering::SeqCst);
                Err(AppError::Timeout(30))
            })
        };
        let (a, b, c, d, ()) = tokio::join!(biased; leader, waiter(), waiter(), waiter(), async {
            release.send(()).unwrap();
        });
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        for result in [a, b, c, d] {
            assert!(matches!(result, Err(AppError::Timeout(30))));
            assert_eq!(probe_signature(&result), AppError::Timeout(30).to_string());
        }
    }

    #[tokio::test]
    async fn status_flight_epoch_gate_uses_each_waiters_arrival_epoch() {
        use std::sync::atomic::AtomicUsize;
        for bump_before_arrival in [true, false] {
            let cell = ProbeCell::default();
            let epoch = AtomicU64::new(7);
            let spawns = AtomicUsize::new(0);
            let (release, gate) = tokio::sync::oneshot::channel();
            let leader = gh_status_json_with(&cell, &epoch, async {
                spawns.fetch_add(1, Ordering::SeqCst);
                gate.await.unwrap();
                Ok(GhJsonProbe::UnknownFlag)
            });
            let waiter = async {
                if bump_before_arrival {
                    epoch.fetch_add(1, Ordering::SeqCst);
                }
                gh_status_json_with(&cell, &epoch, async {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    Ok(GhJsonProbe::Inconclusive(None))
                })
                .await
            };
            let (_, result, ()) = tokio::join!(biased; leader, waiter, async {
                if !bump_before_arrival {
                    epoch.fetch_add(1, Ordering::SeqCst);
                }
                release.send(()).unwrap();
            });
            assert_eq!(
                spawns.load(Ordering::SeqCst),
                if bump_before_arrival { 2 } else { 1 }
            );
            assert_eq!(
                matches!(result, Ok(GhJsonProbe::UnknownFlag)),
                !bump_before_arrival
            );
        }
    }

    #[tokio::test]
    async fn status_flight_dropped_leader_publishes_nothing() {
        use std::sync::atomic::AtomicUsize;
        let cell = ProbeCell::default();
        let epoch = AtomicU64::new(7);
        let spawns = AtomicUsize::new(0);
        let mut leader = Box::pin(gh_status_json_with(&cell, &epoch, async {
            spawns.fetch_add(1, Ordering::SeqCst);
            std::future::pending().await
        }));
        let mut waiter = Box::pin(gh_status_json_with(&cell, &epoch, async {
            spawns.fetch_add(1, Ordering::SeqCst);
            Ok(GhJsonProbe::Inconclusive(Some(
                "waiter's own outcome".into(),
            )))
        }));
        std::future::poll_fn(|cx| {
            assert!(leader.as_mut().poll(cx).is_pending());
            assert!(waiter.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        drop(leader);
        let result = waiter.await;
        assert_eq!(spawns.load(Ordering::SeqCst), 2);
        assert_eq!(
            probe_signature(&result),
            "inconclusive: Some(\"waiter's own outcome\")"
        );
        assert_eq!(cell.generation.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn status_flight_replays_all_outcomes_but_never_later_calls() {
        use std::sync::atomic::AtomicUsize;
        let success = r#"{"state":"success","active":true,"host":"github.com","login":"viewer","scopes":"repo","tokenSource":"keyring","gitProtocol":"https"}"#;
        let mut outcomes = Vec::new();
        for accounts in [
            success.to_string(),
            format!(r#"{success},{{"state":"timeout","active":false,"login":"other"}}"#),
            r#"{"state":"error","active":true,"error":"dial tcp: network is unreachable"}"#.into(),
            r#"{"state":"error","active":true,"error":"invalid token"}"#.into(),
        ] {
            outcomes.push(Ok(classify_gh_json_ok(&format!(
                r#"{{"hosts":{{"github.com":[{accounts}]}}}}"#
            ))));
        }
        outcomes.extend([
            Ok(classify_gh_json_ok(r#"{"hosts":{}}"#)),
            Ok(GhJsonProbe::UnknownFlag),
            Ok(GhJsonProbe::Inconclusive(Some("offline".into()))),
            Err(AppError::Timeout(30)),
            Err(AppError::GhNotFound),
            Err(AppError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "probe denied",
            ))),
        ]);
        for outcome in outcomes {
            let expected = probe_signature(&outcome);
            let cell = ProbeCell::default();
            let epoch = AtomicU64::new(7);
            let spawns = AtomicUsize::new(0);
            let (release, gate) = tokio::sync::oneshot::channel();
            let leader = gh_status_json_with(&cell, &epoch, async {
                spawns.fetch_add(1, Ordering::SeqCst);
                gate.await.unwrap();
                outcome
            });
            let waiter = gh_status_json_with(&cell, &epoch, async {
                spawns.fetch_add(1, Ordering::SeqCst);
                Ok(GhJsonProbe::Inconclusive(None))
            });
            let (first, replay, ()) =
                tokio::join!(biased; leader, waiter, async { release.send(()).unwrap(); });
            assert_eq!(spawns.load(Ordering::SeqCst), 1, "{expected}");
            assert_eq!(probe_signature(&first), expected);
            assert_eq!(probe_signature(&replay), expected);
            let later = gh_status_json_with(&cell, &epoch, async {
                spawns.fetch_add(1, Ordering::SeqCst);
                Ok(GhJsonProbe::Inconclusive(Some("new probe".into())))
            })
            .await;
            assert_eq!(spawns.load(Ordering::SeqCst), 2, "{expected}");
            assert_eq!(probe_signature(&later), "inconclusive: Some(\"new probe\")");
        }
    }

    #[test]
    fn status_active_argv_and_fresh_reprobes_are_explicit() {
        for host in [None, Some("github.example")] {
            for active in [false, true] {
                let mut expected = vec!["auth", "status", "--json", "hosts"];
                if let Some(host) = host {
                    expected.extend(["--hostname", host]);
                }
                if active {
                    expected.push("--active");
                }
                assert_eq!(gh_status_args(host, active), expected);
            }
        }
        let source = include_str!("session.rs");
        for (name, host, active, retry) in [
            ("github_health", "Some(host)", "true", true),
            ("github_auth_on_host", "Some(host)", "true", false),
            ("github_hosts_health_for_poller", "None", "true", false),
            ("gh_cli_auth_status", "None", "false", false),
            ("github_accounts_health", "None", "false", true),
        ] {
            let scan = Scan::of_fn("forge/session.rs", source, name);
            let explicit = |s: &Scan| -> Result<(), String> {
                let probes =
                    |callee: &str| s.calls(callee).iter().any(|c| c.args_are(&[host, active]));
                if !probes("gh_status_json") {
                    return Err("status probe".into());
                }
                if retry && !probes("gh_status_json_fresh") {
                    return Err("retry must reach gh".into());
                }
                Ok(())
            };
            if let Err(clause) = explicit(&scan) {
                panic!("{}: {clause}", scan.label());
            }
            let body = open_text(&scan);
            let label = scan.label();
            let flipped = if active == "true" { "false" } else { "true" };
            let flip = |callee: &str| {
                body.replacen(
                    &format!("{callee}({host}, {active})"),
                    &format!("{callee}({host}, {flipped})"),
                    1,
                )
            };
            let status = flip("gh_status_json");
            flips(
                &explicit,
                &scan,
                &status,
                "the probe's flag flipped",
                "status probe",
            );
            flips(
                &explicit,
                &scan,
                &body.replacen("gh_status_json(", "xgh_status_json(", 1),
                "a longer-named probe",
                "status probe",
            );
            if retry {
                let fresh = flip("gh_status_json_fresh");
                flips(
                    &explicit,
                    &scan,
                    &fresh,
                    "the retry's flag flipped",
                    "retry must reach gh",
                );
                flips(
                    &explicit,
                    &scan,
                    &body.replacen("gh_status_json_fresh(", "xgh_status_json_fresh(", 1),
                    "a longer-named retry",
                    "retry must reach gh",
                );
                let decoy = format!("let _ = \"gh_status_json_fresh({host}, {active})\"");
                let renamed = body.replacen("gh_status_json_fresh(", "other_fresh(", 1);
                flips(
                    &explicit,
                    &scan,
                    &appended(label, &renamed, &decoy),
                    "a literal retry",
                    "retry must reach gh",
                );
            }
            // The probe spelled in a string literal probes nothing.
            let decoy = format!("let _ = \"gh_status_json({host}, {active})\"");
            let renamed = body.replacen("gh_status_json(", "other_status(", 1);
            let literal = appended(label, &renamed, &decoy);
            flips(
                &explicit,
                &scan,
                &literal,
                "a literal probe",
                "status probe",
            );
        }
    }

    fn expiry_output(raw: Option<&str>, code: i32) -> GhOutput {
        let header = raw
            .map(|raw| format!("GitHub-Authentication-Token-Expiration: {raw}\r\n"))
            .unwrap_or_default();
        GhOutput {
            stdout: format!("HTTP/2.0 200 OK\r\n{header}\r\n{{\"login\":\"viewer\"}}").into_bytes(),
            stderr: if code == 0 {
                String::new()
            } else {
                "gh: Not Found (HTTP 404)".into()
            },
            code,
        }
    }

    #[test]
    fn expiry_cacheable_answers_keep_the_remedy_window_live() {
        let today = days_from_civil(2026, 1, 1);
        for (answer, expected) in [
            (Ok(None), true),
            (Ok(Some("2026-01-16 12:00:00 +0000".into())), true),
            (Ok(Some("2026-01-15".into())), false),
            (Ok(Some("2026-01-01".into())), false),
            (Ok(Some("2025-12-31".into())), false),
            (Ok(Some("garbage".into())), false),
            (Err(AppError::Timeout(1)), false),
            (gh_output_ok(expiry_output(None, 1)).map(|_| None), false),
        ] {
            assert_eq!(
                cacheable_expiry_answer(&answer, today),
                expected,
                "{answer:?}"
            );
        }
    }

    #[tokio::test]
    async fn expiry_memo_answers_but_does_not_store_an_unmatched_login() {
        let memo = ExpiryMemo::default();
        let epoch = AtomicU64::new(7);
        let clock = (Instant::now(), days_from_civil(2026, 1, 1));
        let raw = "2026-02-01 12:00:00 +0000";
        for (login, body) in [
            (Some("viewer"), r#"{"login":"other"}"#),
            (Some("viewer"), "{}"),
            (None, "{}"),
            (Some("viewer"), r#"{"login":null}"#),
            (Some("viewer"), "not JSON"),
        ] {
            let mut out = expiry_output(Some(raw), 0);
            let mut stdout = out.stdout_lossy();
            stdout.truncate(stdout.find("\r\n\r\n").unwrap() + 4);
            stdout.push_str(body);
            out.stdout = stdout.into_bytes();
            let answer = gh_expiry_with(
                &memo,
                ("github.com".into(), login.map(str::to_string)),
                &epoch,
                GH_EXPIRY_TTL,
                clock,
                async { Ok(out) },
            )
            .await
            .unwrap();
            assert_eq!(answer.as_deref(), Some(raw));
            assert!(
                memo.inner
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .entries
                    .is_empty(),
                "unmatched response login must not be stored: {body}"
            );
        }
    }

    #[tokio::test]
    async fn expiry_memo_keys_host_login_epoch_and_recomputes_days() {
        let memo = ExpiryMemo::default();
        let epoch = AtomicU64::new(7);
        let key = ("github.com".into(), Some("viewer".into()));
        let clock = (Instant::now(), days_from_civil(2026, 1, 1));
        let raw = "2026-02-01 12:00:00 +0000";
        gh_expiry_with(&memo, key.clone(), &epoch, GH_EXPIRY_TTL, clock, async {
            Ok(expiry_output(Some(raw), 0))
        })
        .await
        .unwrap();
        let state = memo.inner.lock().unwrap_or_else(|p| p.into_inner());
        let cached = expiry_get(&state, &key, 7, GH_EXPIRY_TTL, clock).unwrap();
        assert_eq!(cached.as_deref(), Some(raw));
        for other in [
            ("github.example".into(), Some("viewer".into())),
            ("github.com".into(), Some("other".into())),
        ] {
            assert!(expiry_get(&state, &other, 7, GH_EXPIRY_TTL, clock).is_none());
        }
        assert!(expiry_get(&state, &key, 8, GH_EXPIRY_TTL, clock).is_none());
        assert!(expiry_get(&state, &key, 7, Duration::ZERO, clock).is_none());
        for offset in [0, 1] {
            let mut health = SessionHealth::new("github", "github.com", SessionState::Healthy);
            apply_expiry_answer(&mut health, cached.clone(), clock.1 + offset);
            assert_eq!(health.days_left, Some(31 - offset));
        }
    }

    #[tokio::test]
    async fn expiry_memo_caches_oauth_but_not_failures_or_cross_epoch_fills() {
        let memo = ExpiryMemo::default();
        let epoch = AtomicU64::new(7);
        let key = ("github.com".into(), Some("viewer".into()));
        let clock = (Instant::now(), days_from_civil(2026, 1, 1));
        for result in [
            Err(AppError::Timeout(1)),
            Ok(expiry_output(None, 1)),
            Ok(expiry_output(Some("2026-01-15"), 0)),
        ] {
            let _ = gh_expiry_with(&memo, key.clone(), &epoch, GH_EXPIRY_TTL, clock, async {
                result
            })
            .await;
            assert!(memo
                .inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entries
                .is_empty());
        }
        gh_expiry_with(&memo, key.clone(), &epoch, GH_EXPIRY_TTL, clock, async {
            epoch.fetch_add(1, Ordering::SeqCst);
            Ok(expiry_output(None, 0))
        })
        .await
        .unwrap();
        assert!(memo
            .inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entries
            .is_empty());
        gh_expiry_with(&memo, key.clone(), &epoch, GH_EXPIRY_TTL, clock, async {
            Ok(expiry_output(None, 0))
        })
        .await
        .unwrap();
        let cached = gh_expiry_with(&memo, key, &epoch, GH_EXPIRY_TTL, clock, async {
            panic!("OAuth answer should hit")
        })
        .await
        .unwrap();
        assert_eq!(cached, None);
    }

    #[tokio::test]
    async fn expiry_memo_rechecks_when_a_cached_pat_enters_the_remedy_window() {
        let memo = ExpiryMemo::default();
        let epoch = AtomicU64::new(7);
        let key = ("github.com".into(), Some("viewer".into()));
        let clock = (Instant::now(), days_from_civil(2026, 1, 1));
        gh_expiry_with(&memo, key.clone(), &epoch, GH_EXPIRY_TTL, clock, async {
            Ok(expiry_output(Some("2026-01-16"), 0))
        })
        .await
        .unwrap();
        assert!(expiry_get(
            &memo.inner.lock().unwrap_or_else(|p| p.into_inner()),
            &key,
            7,
            GH_EXPIRY_TTL,
            clock
        )
        .is_some());
        let refreshed = gh_expiry_with(
            &memo,
            key,
            &epoch,
            GH_EXPIRY_TTL,
            (clock.0, clock.1 + 1),
            async { Ok(expiry_output(Some("2026-03-01"), 0)) },
        )
        .await
        .unwrap();
        assert_eq!(refreshed.as_deref(), Some("2026-03-01"));
    }

    #[test]
    fn reconnect_finished_bumps_before_send_only_for_github() {
        let epoch = AtomicU64::new(7);
        let before = epoch.load(Ordering::SeqCst);
        send_reconnect_finished(true, &epoch, || {
            assert!(epoch.load(Ordering::SeqCst) > before);
        });
        let before = epoch.load(Ordering::SeqCst);
        send_reconnect_finished(false, &epoch, || {
            assert_eq!(epoch.load(Ordering::SeqCst), before)
        });
        assert_eq!(epoch.load(Ordering::SeqCst), before);
    }

    /// `body` with `stmt` as one more last statement; a tail expression takes a `;` first.
    /// `label` names the fn, so a body that does not parse panics naming it.
    fn appended(label: &str, body: &str, stmt: &str) -> String {
        match Scan::body(label, body).stmts().last() {
            Some(last) if !last.has_semi() => {
                let end = last.at().end;
                format!("{};{}\n{stmt};", &body[..end], &body[end..])
            }
            _ => format!("{body}\n{stmt};"),
        }
    }

    /// A tail followed by a line comment takes its `;` at the tail's own end.
    #[test]
    fn appended_closes_a_commented_tail() {
        let out = appended("t", "fn f() -> u8 {\n    a();\n    g() // tail", "b()");
        let last = Scan::body("t", &out)
            .stmts()
            .last()
            .map(|l| l.src().to_string());
        assert_eq!(last.as_deref(), Some("b();"), "{out}");
    }

    /// The open text of a one-fn scan: its raw slice without the closing `}` that `Scan::body`
    /// appends again.
    fn open_text(scan: &Scan) -> String {
        scan.text()
            .strip_suffix("\n}")
            .unwrap_or_else(|| panic!("{}: no closing brace", scan.label()))
            .to_string()
    }

    /// `check` holds on the open text of `scan` edited to `mutant` no longer, and names `clause`.
    fn flips(
        check: &dyn Fn(&Scan) -> Result<(), String>,
        scan: &Scan,
        mutant: &str,
        what: &str,
        clause: &str,
    ) {
        let label = scan.label();
        assert_ne!(mutant, open_text(scan), "{label}: {what}");
        let got =
            check(&Scan::body(label, mutant)).expect_err(&format!("{label}: {what} must flip"));
        assert_eq!(got, clause, "{label}: {what}");
    }

    #[test]
    fn reconnect_finished_constructions_are_inside_the_presend_helper() {
        let scan = Scan::of_fn(
            "forge/session.rs",
            include_str!("session.rs"),
            "run_reconnect_child",
        );
        let enclosed = |s: &Scan| -> Result<(), String> {
            let finished = |n: &Node<'_>| n.path().ends_with("ReconnectEvent::Finished");
            // A construction in token-shape macro input (a `select!` arm) is refused outright.
            // No send's closure in code can hold it.
            let in_tokens = s
                .nodes()
                .iter()
                .any(|n| n.seen() == Seen::MacroTokens && finished(&n));
            if in_tokens {
                return Err("none in macro tokens".into());
            }
            // Every send of any callee suffix takes the flag, the epoch and a no-argument closure.
            let sends = s.reach("send_reconnect_finished");
            let pinned = sends.len() == 3
                && sends.iter().all(|c| {
                    c.args().len() == 3
                        && c.arg(0).is_some_and(|a| a.is("is_github"))
                        && c.arg(1).is_some_and(|a| a.is("gh_auth_epoch_counter()"))
                        && c.arg(2).is_some_and(|a| a.text().starts_with("|| {"))
                });
            if !pinned {
                return Err("three sends".into());
            }
            let built = s.nodes().kind(Kind::Struct).filter(|n| finished(n));
            if built.len() != 3 {
                return Err("three constructions".into());
            }
            // No pattern or other spelling in code adds a fourth `ReconnectEvent::Finished {`.
            let braced = s
                .idents("ReconnectEvent::Finished")
                .into_iter()
                .filter(|at| s.text()[at.end..].trim_start().starts_with('{'))
                .count()
                == 3;
            if !braced {
                return Err("three braced spellings".into());
            }
            // Each send's closure holds a construction; each construction sits in one closure.
            // With three of each, that is one per closure.
            let holds_one = sends
                .iter()
                .all(|c| c.arg(2).is_some_and(|f| !built.within(&f).is_empty()));
            let in_one = built.iter().all(|b| {
                sends
                    .iter()
                    .filter(|c| {
                        c.arg(2)
                            .is_some_and(|f| built.within(&f).iter().any(|w| w.at() == b.at()))
                    })
                    .count()
                    == 1
            });
            if !(holds_one && in_one) {
                return Err("enclosed".into());
            }
            // Each construction's statement is one of its closure's own statements, with no
            // `return` or `?` ahead of it in the closure, so every run of the closure sends it.
            let exits = s
                .nodes()
                .filter(|n| matches!(n.kind(), Kind::Return | Kind::Try));
            let mut top = true;
            let mut clear = true;
            for f in sends.iter().filter_map(|c| c.arg(2)) {
                let block = f.body().filter(|b| b.kind() == Kind::Block);
                let Some(block) = block else {
                    return Err("a closure block".into());
                };
                for b in built.within(&f).iter() {
                    let stmt = b.stmt().filter(|st| block.stmts().iter().any(|t| t == *st));
                    let Some(stmt) = stmt else {
                        top = false;
                        continue;
                    };
                    let early = exits
                        .within(&block)
                        .iter()
                        .any(|e| e.at().start < stmt.at().start);
                    clear &= !early;
                }
            }
            if !top {
                return Err("a top-level send".into());
            }
            if !clear {
                return Err("no exit before the send".into());
            }
            // Each construction is the one argument of `on_event.send(..)`.
            let sent = built.iter().all(|b| {
                b.parent().is_some_and(|m| {
                    m.kind() == Kind::MethodCall
                        && m.is_named("send")
                        && m.receiver().is_some_and(|r| r.is("on_event"))
                        && m.args().len() == 1
                })
            });
            if !sent {
                return Err("a construction not sent through `on_event.send`".into());
            }
            Ok(())
        };
        if let Err(clause) = enclosed(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let send = "send_reconnect_finished(is_github, gh_auth_epoch_counter(), || {";
        let opened = format!("{}}});\n        bare(|| {{", send);
        let arm = "_ = &mut deadline => {";
        let early =
            "let _early = ReconnectEvent::Finished { ok: false, login: None, message: None };";
        let in_select = format!("{arm}\n                {early}");
        let fourth = "let _ = XReconnectEvent::Finished { ok: true, login: None, message: None }";
        let first_end = "        });\n        return Ok(());";
        let sends = scan.reach("send_reconnect_finished");
        let built = scan
            .nodes()
            .kind(Kind::Struct)
            .filter(|n| n.path().ends_with("ReconnectEvent::Finished"));
        let stmts: Vec<Node<'_>> = [
            built.first(),
            sends.iter().nth(1),
            sends.iter().nth(2),
            built.iter().nth(1),
        ]
        .into_iter()
        .map(|n| {
            n.and_then(|n| n.stmt())
                .unwrap_or_else(|| panic!("{label}: no construction or send to move"))
        })
        .collect();
        let (a, b, c, moved) = (stmts[0], stmts[1], stmts[2], stmts[3]);
        let hoisted = format!(
            "{}{}{}{}\n{}{}",
            &body[..a.at().start],
            b.src(),
            &body[a.at().end..b.at().start],
            &body[b.at().end..c.at().end],
            a.src(),
            &body[c.at().end..],
        );
        let into = sends
            .first()
            .and_then(|s| s.arg(2))
            .and_then(|f| f.body())
            .unwrap_or_else(|| panic!("{label}: no first closure"));
        let without = format!("{}{}", &body[..moved.at().start], &body[moved.at().end..]);
        let open = into.at().start + 1;
        let doubled = format!("{}\n{}{}", &without[..open], moved.src(), &without[open..]);
        let nested = sends
            .first()
            .and_then(|a| a.arg(2))
            .and_then(|f| f.body())
            .zip(sends.iter().nth(1).and_then(|b| b.stmt()))
            .map(|(into, moved)| {
                let at = moved.at();
                let without = format!("{}{}", &body[..at.start], &body[at.end..]);
                let open = into.at().start + 1;
                format!("{}\n{}{}", &without[..open], moved.src(), &without[open..])
            })
            .unwrap_or_else(|| panic!("{label}: no second send to nest"));
        // The success closure's send behind an exit, or inside a branch of its closure.
        let m = moved.at();
        let ahead = |lead: &str| {
            format!(
                "{}{lead}\n            {}",
                &body[..m.start],
                &body[m.start..]
            )
        };
        let returned = ahead(
            "let login = login.filter(|name| { !name.trim().is_empty() });\n            \
             if login.is_none() { return; }",
        );
        let tried = ahead("let login = Some(login.ok_or(())?);");
        let branched = format!(
            "{}if ready() {{ {} }}{}",
            &body[..m.start],
            moved.src(),
            &body[m.end..]
        );
        let first_built = built
            .iter()
            .min_by_key(|n| n.at().start)
            .unwrap_or_else(|| panic!("{label}: no construction"));
        let send_at = first_built
            .parent()
            .unwrap_or_else(|| panic!("{label}: the construction has a parent"))
            .at();
        let unsent = format!(
            "{}{}{}",
            &body[..send_at.start],
            first_built.src(),
            &body[send_at.end..]
        );
        let wrapped_send = format!(
            "{}std::convert::identity({}){}",
            &body[..send_at.start],
            first_built.src(),
            &body[send_at.end..]
        );
        for (what, mutant, clause) in [
            (
                "a construction built and dropped",
                unsent,
                "a construction not sent through `on_event.send`",
            ),
            (
                "a construction handed to another call",
                wrapped_send,
                "a construction not sent through `on_event.send`",
            ),
            (
                "a return ahead of the success send",
                returned,
                "no exit before the send",
            ),
            (
                "a `?` ahead of the success send",
                tried,
                "no exit before the send",
            ),
            ("the success send in a branch", branched, "a top-level send"),
            (
                "a send opened beside its construction",
                body.replacen(send, &opened, 1),
                "enclosed",
            ),
            (
                "a send on another epoch",
                body.replacen("gh_auth_epoch_counter()", "other_epoch()", 1),
                "three sends",
            ),
            (
                "a construction in a `select!` arm",
                body.replacen(arm, &in_select, 1),
                "none in macro tokens",
            ),
            (
                "a send of another flag",
                body.replacen(
                    "send_reconnect_finished(is_github,",
                    "send_reconnect_finished(true,",
                    1,
                ),
                "three sends",
            ),
            (
                "a `move` closure",
                body.replacen(
                    "gh_auth_epoch_counter(), || {",
                    "gh_auth_epoch_counter(), move || {",
                    1,
                ),
                "three sends",
            ),
            (
                "a closure with a parameter",
                body.replacen(
                    "gh_auth_epoch_counter(), || {",
                    "gh_auth_epoch_counter(), |e| {",
                    1,
                ),
                "three sends",
            ),
            (
                "a fourth argument",
                body.replacen(first_end, "        }, x);\n        return Ok(());", 1),
                "three sends",
            ),
            (
                "a fourth send",
                appended(label, &body, "x.send_reconnect_finished(a)"),
                "three sends",
            ),
            (
                "a renamed send",
                body.replacen("send_reconnect_finished(", "other_send(", 1),
                "three sends",
            ),
            (
                "a fourth construction",
                appended(label, &body, fourth),
                "three constructions",
            ),
            (
                "a renamed construction",
                body.replacen("ReconnectEvent::Finished {", "ReconnectEvent::Other {", 1),
                "three constructions",
            ),
            ("one send nested in another", nested, "enclosed"),
            (
                "a send nested in place of a construction hoisted out",
                hoisted,
                "enclosed",
            ),
            (
                "one closure holding two constructions, another none",
                doubled,
                "enclosed",
            ),
            (
                "a fourth spelling in a pattern",
                appended(
                    label,
                    &body,
                    "if let ReconnectEvent::Finished { .. } = x {}",
                ),
                "three braced spellings",
            ),
        ] {
            flips(&enclosed, &scan, &mutant, what, clause);
        }
        // The send and the construction spelled in a string literal count for nothing.
        let decoy = "let _ = \"send_reconnect_finished(a) ReconnectEvent::Finished { ok }\"";
        let decoyed = appended(label, &body, decoy);
        assert_ne!(decoyed, body, "{label}: a literal");
        assert_eq!(
            enclosed(&Scan::body(label, &decoyed)),
            Ok(()),
            "{label}: a literal"
        );
        // The event's path read as a value is no construction.
        let valued = appended(label, &body, "let _ = ReconnectEvent::Finished");
        assert_ne!(valued, body, "{label}: a path value");
        assert_eq!(
            enclosed(&Scan::body(label, &valued)),
            Ok(()),
            "{label}: a path value"
        );
    }

    // ── gh JSON parse fixtures ──
    fn parse_hosts(json: &str) -> HashMap<String, Vec<GhJsonAccount>> {
        let GhJsonProbe::Parsed(map) = classify_gh_json_ok(json) else {
            panic!("fixture must be a readable report: {json}");
        };
        map
    }

    #[test]
    fn gh_json_success_is_healthy() {
        // The exact live JSON a real `gh auth status --json hosts` returns.
        let json = r#"{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"theBGuy","tokenSource":"keyring","scopes":"gist, read:org, repo, workflow","gitProtocol":"https"}]}}"#;
        let hosts = parse_hosts(json);
        let health = classify_gh_host(&hosts["github.com"]);
        assert_eq!(health.state, SessionState::Healthy);
        assert_eq!(health.login.as_deref(), Some("theBGuy"));
        assert_eq!(health.active, Some(true));
    }

    /// One `gh auth status --json hosts` reading for github.com whose single active
    /// account carries `state` and (when given) `error`.
    fn one_account(state: &str, error: Option<&str>) -> HashMap<String, Vec<GhJsonAccount>> {
        let error = error
            .map(|e| format!(r#","error":{}"#, serde_json::to_string(e).unwrap()))
            .unwrap_or_default();
        parse_hosts(&format!(
            r#"{{"hosts":{{"github.com":[{{"state":"{state}","active":true,"host":"github.com","login":"theBGuy"{error}}}]}}}}"#
        ))
    }

    /// Both classifier paths — per-repo and accounts-scoped — for one reading, with
    /// each path's re-probe decision.
    fn classify_both(map: &HashMap<String, Vec<GhJsonAccount>>) -> [(SessionHealth, bool); 2] {
        let accounts = &map["github.com"];
        let repo = classify_gh_host(accounts);
        let repo_reprobe = needs_reprobe(repo.state);
        let acct = gh_account_health("github.com", &accounts[0]);
        [(repo, repo_reprobe), (acct, gh_accounts_need_reprobe(map))]
    }

    // go-gh renders an API failure as `HTTP %d: %s (%s)`. The 401 wording is gh's
    // real output; the rate-limit wordings are GitHub's documented messages, not
    // observed through gh live, which is why the classifier matches a substring.
    const GH_401: &str = "HTTP 401: Bad credentials (https://api.github.com/)";
    const GH_403_PRIMARY: &str =
        "HTTP 403: API rate limit exceeded for user ID 12345 (https://api.github.com/)";
    const GH_403_SECONDARY: &str = "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (https://api.github.com/)";
    const GH_429: &str = "HTTP 429: Too Many Requests (https://api.github.com/)";
    /// Older GHES's wording for a secondary limit.
    const GH_403_ABUSE: &str = "HTTP 403: You have triggered an abuse detection mechanism. Please wait a few minutes before you try again. (https://ghes.example/api/v3/)";

    #[test]
    fn gh_json_error_is_broken_before_reprobe() {
        let map = one_account("error", Some(GH_401));
        for (health, reprobe) in classify_both(&map) {
            // error→Broken, and the async callers confirm it with the anti-flap
            // re-probe before it stands.
            assert_eq!(health.state, SessionState::Broken);
            assert_eq!(health.detail.as_deref(), Some(GH_401));
            assert!(reprobe, "a Broken reading must earn the re-probe");
        }
    }

    #[test]
    fn gh_json_rate_limit_is_rate_limited_without_reprobe() {
        for error in [GH_403_PRIMARY, GH_403_SECONDARY, GH_429, GH_403_ABUSE] {
            let map = one_account("error", Some(error));
            for (health, reprobe) in classify_both(&map) {
                assert_eq!(health.state, SessionState::RateLimited, "{error}");
                assert_eq!(health.detail.as_deref(), Some(error));
                assert_eq!(health.login.as_deref(), Some("theBGuy"));
                // A re-probe spends another call against the exhausted quota.
                assert!(!reprobe, "RateLimited must not re-probe: {error}");
                assert_eq!(health.reset_at, None, "the pure classifier never fetches");
            }
        }
    }

    #[test]
    fn gh_json_rate_limit_match_is_case_insensitive() {
        let map = one_account("error", Some("HTTP 403: API RATE LIMIT EXCEEDED"));
        for (health, _) in classify_both(&map) {
            assert_eq!(health.state, SessionState::RateLimited);
        }
    }

    #[test]
    fn gh_json_error_without_detail_stays_broken() {
        let map = one_account("error", None);
        for (health, reprobe) in classify_both(&map) {
            assert_eq!(health.state, SessionState::Broken);
            assert_eq!(health.detail, None);
            assert!(reprobe);
        }
    }

    #[test]
    fn gh_json_timeout_is_offline_never_broken() {
        let json = r#"{"hosts":{"github.com":[{"state":"timeout","active":true,"host":"github.com","error":"context deadline exceeded"}]}}"#;
        let map = parse_hosts(json);
        for (health, reprobe) in classify_both(&map) {
            assert_eq!(health.state, SessionState::Offline);
            assert!(!reprobe);
        }
    }

    #[test]
    fn gh_json_unrecognized_state_is_not_connected_never_broken() {
        // SYNTHETIC: a state gh doesn't emit; its error text proves nothing either way.
        let map = one_account("degraded", Some(GH_401));
        for (health, reprobe) in classify_both(&map) {
            assert_eq!(health.state, SessionState::NotConnected);
            assert_eq!(health.detail, None);
            assert_eq!(health.login.as_deref(), Some("theBGuy"));
            assert!(!reprobe);
        }
    }

    #[test]
    fn gh_accounts_reprobe_fires_when_any_account_is_broken() {
        // One rate-limited host beside one broken host: the Broken one still earns
        // the shared re-probe.
        let json = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"error","active":true,"login":"a","error":{}}}],"ghes.example":[{{"state":"error","active":true,"login":"b","error":{}}}]}}}}"#,
            serde_json::to_string(GH_403_PRIMARY).unwrap(),
            serde_json::to_string(GH_401).unwrap(),
        );
        assert!(gh_accounts_need_reprobe(&parse_hosts(&json)));
    }

    #[test]
    fn poller_hosts_map_has_one_entry_per_host_from_its_active_account() {
        // The shape the default-host probe returns: every known host at once.
        let json = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"error","active":false,"login":"alt","error":{}}},{{"state":"success","active":true,"login":"main"}}],"ghes.example":[{{"state":"error","active":true,"login":"b","error":{}}}],"ghes.other":[{{"state":"error","active":true,"login":"c","error":{}}}]}}}}"#,
            serde_json::to_string(GH_401).unwrap(),
            serde_json::to_string(GH_403_PRIMARY).unwrap(),
            serde_json::to_string(GH_401).unwrap(),
        );
        let health = gh_hosts_health(&parse_hosts(&json));
        assert_eq!(health.len(), 3);
        let main = &health["github.com"];
        assert_eq!(main.host, "github.com");
        assert_eq!(main.state, SessionState::Healthy);
        assert_eq!(main.login.as_deref(), Some("main"));
        // Poller-lite: classified as-is, with no reset fetch and no expiry read.
        let limited = &health["ghes.example"];
        assert_eq!(limited.state, SessionState::RateLimited);
        assert_eq!(limited.reset_at, None);
        assert_eq!(health["ghes.other"].state, SessionState::Broken);
        assert_eq!(main.method, None);
    }

    // ── transport-failure wording (Offline, never Broken) ──
    /// Every NETWORKISH token, the gh-only additions, and realistic gh phrasings.
    /// MEASURED from `gh auth status --json` (gh 2.94.0): the `Get "https://…"` lines
    /// behind a local proxy that reset, closed, or refused the CONNECT (502/503/504/407),
    /// and the `HTTP 5xx: … (http://api.github.localhost/)` lines from a local origin
    /// answering 500/503. INFERRED (not reproduced): the `no such host`, `connection
    /// refused`, TLS-handshake, and `proxyconnect` lines, and the `non-200 OK status
    /// code: 503` shape, extrapolated from the measured 401 in that shape.
    const GH_NETWORK_ERRORS: [&str; 30] = [
        "timeout",
        "connection",
        "dial",
        "lookup",
        "network",
        "tls",
        "deadline exceeded",
        "EOF",
        "Bad Gateway",
        "Service Unavailable",
        "proxy",
        "proxyconnect",
        "500",
        "502",
        "503",
        "504",
        "Get \"https://api.github.com/\": dial tcp: lookup api.github.com: no such host",
        "Get \"https://api.github.com/\": dial tcp 140.82.112.6:443: connect: connection refused",
        "Get \"https://api.github.com/\": net/http: TLS handshake timeout",
        "Get \"https://api.github.com/\": proxyconnect tcp: dial tcp 10.0.0.1:8080: i/o timeout",
        "Get \"https://api.github.com/\": context deadline exceeded",
        "Get \"https://api.github.com/\": read tcp 127.0.0.1:50615->127.0.0.1:9902: wsarecv: An existing connection was forcibly closed by the remote host.",
        "Get \"https://api.github.com/\": unexpected EOF",
        "Get \"https://api.github.com/\": Bad Gateway",
        "Get \"https://api.github.com/\": Service Unavailable",
        "Get \"https://api.github.com/\": Gateway Timeout",
        "Get \"https://api.github.com/\": Proxy Authentication Required",
        "HTTP 503: Service Unavailable (http://api.github.localhost/)",
        "HTTP 500: Server Error (http://api.github.localhost/)",
        "non-200 OK status code: 503 Service Unavailable body: \"{}\"",
    ];

    #[test]
    fn gh_json_network_error_is_offline_never_broken() {
        for error in GH_NETWORK_ERRORS {
            assert!(gh_error_is_network(Some(error)), "{error}");
            let map = one_account("error", Some(error));
            for (health, reprobe) in classify_both(&map) {
                assert_eq!(health.state, SessionState::Offline, "{error}");
                assert!(
                    !reprobe,
                    "an outage fails the re-probe identically: {error}"
                );
                assert_eq!(health.login.as_deref(), Some("theBGuy"));
            }
        }
    }

    #[test]
    fn gh_json_host_and_url_tokens_cannot_supply_network_evidence() {
        for error in [
            "The token is invalid for https://proxy.acme.com/user",
            "The token is invalid for timeout.acme.corp",
            "The token is invalid for https://acme.com/502",
        ] {
            for (health, reprobe) in classify_both(&one_account("error", Some(error))) {
                assert_eq!(health.state, SessionState::Broken, "{error}");
                assert!(reprobe, "{error}");
                assert_eq!(health.detail.as_deref(), Some(error));
            }
        }
    }

    #[test]
    fn gh_json_transport_evidence_survives_auth_digits_in_urls() {
        for error in [
            "Get https://proxy.acme.com/user: connection refused",
            "Get https://acme.com/401: context deadline exceeded",
            "Get https://acme.com/403: unexpected EOF",
        ] {
            for (health, reprobe) in classify_both(&one_account("error", Some(error))) {
                assert_eq!(health.state, SessionState::Offline, "{error}");
                assert!(!reprobe, "{error}");
                assert_eq!(health.detail.as_deref(), Some(error));
            }
        }
    }

    #[test]
    fn gh_json_ipv6_401_hosts_are_offline() {
        for error in [
            "dial tcp [2001:db8::401]:443: connect: connection refused",
            "connect to [2001:db8::401]: connection refused",
        ] {
            for (health, reprobe) in classify_both(&one_account("error", Some(error))) {
                assert_eq!(health.state, SessionState::Offline, "{error}");
                assert!(!reprobe, "{error}");
            }
        }
    }

    #[test]
    fn gh_json_auth_refusal_stays_broken_despite_network_words() {
        // gh 2.94.0's live wording for a rejected token, measured with a bogus GH_TOKEN.
        let live_401 = "non-200 OK status code: 401 Unauthorized body: \"{\\r\\n  \\\"message\\\": \\\"Bad credentials\\\",\\r\\n  \\\"documentation_url\\\": \\\"https://docs.github.com/rest\\\",\\r\\n  \\\"status\\\": \\\"401\\\"\\r\\n}\"";
        for error in [
            GH_401,
            live_401,
            "The token in keyring is invalid.",
            // An answered 401/403 is a credential verdict whatever its body says.
            "HTTP 401: token revoked after a network policy change (https://api.github.com/)",
            "HTTP 403: Resource protected by organization SAML enforcement; connection denied",
            // Measured origin 401 (local `github.localhost` origin, gh 2.94.0).
            "HTTP 401: Bad credentials (http://api.github.localhost/)",
            // The 401/403 check runs before the 5xx and proxy words.
            "HTTP 401: Bad credentials from proxy 503 retry",
        ] {
            assert!(!gh_error_is_network(Some(error)), "{error}");
            for (health, reprobe) in classify_both(&one_account("error", Some(error))) {
                assert_eq!(health.state, SessionState::Broken, "{error}");
                assert!(
                    reprobe,
                    "Broken still earns the anti-flap re-probe: {error}"
                );
            }
        }
    }

    #[test]
    fn gh_network_match_is_whole_word_only() {
        for error in [
            "connections are fine but the token was rejected",
            "reconnection required",
            "a cordial refusal",
            "thereof",
            "networked credential store rejected the token",
            "port 5030 rejected the token",
            "request id 1503-a rejected",
        ] {
            assert!(!gh_error_is_network(Some(error)), "{error}");
        }
        assert!(!gh_error_is_network(None));
        assert!(
            gh_error_is_network(Some("i/o TIMEOUT")),
            "matching is case-insensitive"
        );
    }

    #[test]
    fn gh_failed_login_proxy_account_is_broken() {
        // SYNTHETIC: only the positional account name carries a transport word.
        let report = "  ✓ Logged in to github.com as alice\n  X Failed to log in to github.com account proxy (keyring)\n  - The token in keyring is invalid.";
        assert_eq!(
            classify_gh_text_report(1, report, "github.com").state,
            SessionState::Broken
        );
    }

    #[test]
    fn gh_failed_login_dotless_host_is_broken() {
        // SYNTHETIC: a dotless GHES host has the same positional protection.
        let report = "  ✓ Logged in to github.com as alice\n  X Failed to log in to proxy account bob (keyring)\n  - The token in keyring is invalid.";
        assert_eq!(
            classify_gh_text_report(1, report, "github.com").state,
            SessionState::Broken
        );
    }

    #[test]
    fn gh_using_token_dotless_host_is_broken() {
        // SYNTHETIC: only the host slot of the using-token grammar is masked.
        let report = "  ✓ Logged in to github.com as alice\n  X Failed to log in to proxy using token (keyring)";
        assert_eq!(
            classify_gh_text_report(1, report, "github.com").state,
            SessionState::Broken
        );
    }

    #[test]
    fn gh_using_token_free_prose_still_votes_offline() {
        // SYNTHETIC: matching words outside the exact grammar still vote.
        for detail in [
            "Failed to log in to proxy using token (keyring)",
            "proxy unavailable",
        ] {
            let report = format!(
                "  ✓ Logged in to github.com as alice\n  X Failed to log in to proxy using token (keyring)\n  - {detail}"
            );
            assert_eq!(
                classify_gh_text_report(1, &report, "github.com").state,
                SessionState::Offline,
                "{detail}"
            );
        }
    }

    #[test]
    fn gh_failed_login_free_prose_still_votes_offline() {
        // SYNTHETIC: masking is positional, never a ban on the account's spelling.
        for detail in ["proxy unavailable", "failed to log in to proxy account bob"] {
            let report = format!(
                "  ✓ Logged in to github.com as alice\n  X Failed to log in to proxy account proxy (keyring)\n  - {detail}"
            );
            assert_eq!(
                classify_gh_text_report(1, &report, "github.com").state,
                SessionState::Offline,
                "{detail}"
            );
        }
    }

    #[test]
    fn old_gh_text_report_reads_offline_only_on_transport_words() {
        /// SYNTHETIC: the dotted Go diagnostic carries the only transport verdict.
        // cli/cli v2.0.0 pkg/cmd/auth/status/status.go: CurrentLoginName uses "api call failed: %s".
        const CLIENT_TIMEOUT: &str = "\
  ✓ Logged in to github.com as alice
  x github.acme.com: api call failed: Get \"https://github.acme.com/\": net/http: request canceled (Client.Timeout exceeded while awaiting headers)";
        assert_eq!(
            classify_gh_text_report(1, CLIENT_TIMEOUT, "github.com").state,
            SessionState::Offline
        );
        // SYNTHETIC reports around the measured/inferred transport fixtures above.
        for error in GH_NETWORK_ERRORS {
            let report = format!(
                "  ✓ Logged in to github.com as alice\n  X Failed to log in to ghes.example.com account bob\n  - {error}"
            );
            assert_eq!(
                classify_gh_text_report(1, &report, "github.com").state,
                SessionState::Offline,
                "{error}"
            );
        }
        // SYNTHETIC: bare and Go-wrapped URLs cannot supply a transport verdict.
        for address in [
            "https://timeout.acme.com/",
            "\"https://timeout.acme.com/\":",
            "(http://timeout.acme.com/)",
        ] {
            let report = format!(
                "  ✓ Logged in to github.com as alice\n  X api call failed: {address} token invalid"
            );
            assert_eq!(
                classify_gh_text_report(1, &report, "github.com").state,
                SessionState::Broken,
                "{address}"
            );
        }
        // cli/cli v2.0.0 failure lines use the "X <host>: ..." shape.
        /// SYNTHETIC: a colon-suffixed proxy hostname carries no transport verdict.
        const PROXY_HOST_COLON: &str = "\
  ✓ Logged in to github.com as alice
  X proxy.acme.com: authentication failed";
        /// SYNTHETIC: a colon-suffixed timeout hostname carries no transport verdict.
        const TIMEOUT_HOST_COLON: &str = "\
  ✓ Logged in to github.com as alice
  X timeout.acme.com: authentication failed";
        for report in [PROXY_HOST_COLON, TIMEOUT_HOST_COLON] {
            assert_eq!(
                classify_gh_text_report(1, report, "github.com").state,
                SessionState::Broken,
                "{report}"
            );
        }
        /// SYNTHETIC: a successful account's hostname must not vote on transport.
        const NETWORK_HOST_SUCCESS: &str = "\
  ✓ Logged in to timeout.acme.com as alice
  X Failed to log in to github.acme.com account bob
  - The token in keyring is invalid.";
        let h = classify_gh_text_report(1, NETWORK_HOST_SUCCESS, "timeout.acme.com");
        assert_eq!(h.state, SessionState::Broken);
        assert_eq!(h.login.as_deref(), Some("alice"));
        /// SYNTHETIC: the failed host alone carries the transport word.
        const NETWORK_HOST_FAILED: &str = "\
  ✓ Logged in to github.com as alice
  X Failed to log in to timeout.acme.com account bob
  - The token in keyring is invalid.";
        assert_eq!(
            classify_gh_text_report(1, NETWORK_HOST_FAILED, "github.com").state,
            SessionState::Broken
        );
        /// SYNTHETIC: successful-account metadata is not a transport verdict.
        const NETWORK_ACCOUNT_METADATA: &str = "\
  ✓ Logged in to github.com as network
  - Active account: connection
  X Failed to log in to github.acme.com account bob
  - The token in keyring is invalid.";
        assert_eq!(
            classify_gh_text_report(1, NETWORK_ACCOUNT_METADATA, "github.com").state,
            SessionState::Broken
        );
        /// SYNTHETIC: the real transport word survives masking the dotted hostname.
        const NETWORK_HOST_TIMEOUT: &str =
            "X Timeout trying to log in to timeout.acme.com account bob";
        assert_eq!(
            classify_gh_text_report(1, NETWORK_HOST_TIMEOUT, "timeout.acme.com").state,
            SessionState::Offline
        );
        // Inferred old-gh wording (from gh's source, not a live old gh).
        let timed_out = "\
  ✓ Logged in to github.com as alice (oauth_token)
  X Timeout trying to log in to github.acme.com account bob (keyring)";
        let h = classify_gh_text_report(1, timed_out, "github.com");
        assert_eq!(h.state, SessionState::Offline);
        assert_eq!(h.login.as_deref(), Some("alice"));
        let invalid = "\
  ✓ Logged in to github.com as alice (oauth_token)
  X Failed to log in to github.acme.com account bob (keyring)
  - The token in keyring is invalid.";
        assert_eq!(
            classify_gh_text_report(1, invalid, "github.com").state,
            SessionState::Broken
        );
        assert_eq!(
            classify_gh_text_report(0, timed_out, "github.com").state,
            SessionState::Healthy
        );
        assert_eq!(
            classify_gh_text_report(1, "You are not logged into any GitHub hosts.", "github.com")
                .state,
            SessionState::NotConnected
        );
        // A transport failure can leave no account line to parse; it still reads
        // Offline, with no login to carry. Inferred wording, not a live old gh.
        let unreachable = "\
error connecting to api.github.com
check your internet connection or https://githubstatus.com";
        let h = classify_gh_text_report(1, unreachable, "github.com");
        assert_eq!(h.state, SessionState::Offline);
        assert_eq!(h.login, None);
        assert_eq!(h.active, None);
    }

    #[test]
    fn gh_rate_limit_outranks_network_words() {
        let error =
            "HTTP 403: API rate limit exceeded; connection throttled (https://api.github.com/)";
        for (health, _) in classify_both(&one_account("error", Some(error))) {
            assert_eq!(health.state, SessionState::RateLimited);
        }
    }

    // ── gh_status's per-host auth read ──
    fn host_auth(json: &str, host: &str) -> Option<GhHostAuth> {
        gh_host_auth(&GhJsonProbe::Parsed(parse_hosts(json)), host).expect("no Offline host")
    }

    #[test]
    fn host_auth_reads_the_repo_host_despite_a_broken_other_host() {
        let json = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"success","active":true,"login":"main"}}],"ghes.example":[{{"state":"error","active":true,"login":"b","error":{}}}]}}}}"#,
            serde_json::to_string(GH_401).unwrap(),
        );
        let auth = host_auth(&json, "github.com").expect("github.com is in the map");
        assert!(auth.authenticated);
        assert_eq!(auth.login.as_deref(), Some("main"));
        // The broken host still reads false for its own repos.
        let other = host_auth(&json, "ghes.example").expect("ghes.example is in the map");
        assert!(!other.authenticated);
        assert_eq!(other.login.as_deref(), Some("b"));
    }

    #[test]
    fn host_auth_rate_limited_reads_false() {
        // Deliberate: the UI's rate-limit arm owns this state; reading true would mount
        // every GitHub panel straight into 403s.
        let auth = host_auth_of(one_account("error", Some(GH_403_PRIMARY)));
        assert!(!auth.authenticated);
        assert_eq!(auth.login.as_deref(), Some("theBGuy"));
    }

    #[test]
    fn host_auth_broken_and_empty_accounts_read_false() {
        assert!(!host_auth_of(one_account("error", Some(GH_401))).authenticated);
        let empty = host_auth(r#"{"hosts":{"github.com":[]}}"#, "github.com")
            .expect("a present key answers even with no accounts");
        assert!(!empty.authenticated);
        assert_eq!(empty.login, None);
    }

    #[test]
    fn host_auth_offline_host_is_an_error_never_signed_out() {
        for map in [
            one_account("timeout", None),
            one_account(
                "error",
                Some("Get \"https://api.github.com/\": unexpected EOF"),
            ),
        ] {
            let err = gh_host_auth(&GhJsonProbe::Parsed(map), "github.com")
                .err()
                .expect("an Offline host rejects");
            assert!(
                err.to_string().starts_with("Couldn't reach github.com"),
                "{err}"
            );
        }
    }

    /// `gh_host_auth` for github.com over a reading that contains it.
    fn host_auth_of(map: HashMap<String, Vec<GhJsonAccount>>) -> GhHostAuth {
        gh_host_auth(&GhJsonProbe::Parsed(map), "github.com")
            .expect("no Offline host")
            .expect("github.com is in the map")
    }

    #[test]
    fn host_auth_is_unknown_when_the_host_is_absent() {
        let json = r#"{"hosts":{"github.com":[{"state":"success","active":true,"login":"main"}]}}"#;
        assert!(host_auth(json, "ghes.example").is_none());
    }

    #[test]
    fn host_auth_is_unknown_over_an_empty_map() {
        // gh prints this for an unregistered `--hostname` and still exits 0.
        assert!(host_auth(r#"{"hosts":{}}"#, "github.com").is_none());
    }

    #[test]
    fn host_auth_is_unknown_on_old_gh() {
        assert!(gh_host_auth(&GhJsonProbe::UnknownFlag, "github.com")
            .unwrap()
            .is_none());
    }

    #[test]
    fn host_auth_probe_error_rejects_without_a_fallback() {
        let timeout = gh_host_auth_from_result(Err(AppError::Timeout(15)), "github.com")
            .err()
            .expect("a timed-out probe rejects");
        assert_eq!(
            timeout.to_string(),
            "Couldn't reach github.com to check the GitHub sign-in."
        );
        for err in [
            AppError::Io(std::io::Error::other("spawn failed")),
            AppError::GhNotFound,
        ] {
            let expected = err.to_string();
            let got = gh_host_auth_from_result(Err(err), "github.com")
                .err()
                .expect("a failed probe rejects, so the fallback never spawns");
            assert_eq!(got.to_string(), expected);
        }
        // An Ok probe with no per-host truth still defers to the fallback.
        assert!(
            gh_host_auth_from_result(Ok(GhJsonProbe::UnknownFlag), "github.com")
                .unwrap()
                .is_none()
        );
        let healthy = gh_host_auth_from_result(
            Ok(GhJsonProbe::Parsed(one_account("success", None))),
            "github.com",
        )
        .unwrap()
        .expect("github.com is in the map");
        assert!(healthy.authenticated);
    }

    #[test]
    fn host_auth_is_unknown_on_an_inconclusive_probe() {
        let probe = GhJsonProbe::Inconclusive(Some("could not read config".into()));
        assert!(gh_host_auth(&probe, "github.com").unwrap().is_none());
        assert!(gh_host_auth(&GhJsonProbe::Inconclusive(None), "github.com")
            .unwrap()
            .is_none());
    }

    // ── the About screen's gh sign-in verdict ──
    fn cli_auth(json: &str) -> Option<AuthStatus> {
        gh_cli_auth_from_probe(Ok(GhJsonProbe::Parsed(parse_hosts(json))))
    }

    #[test]
    fn cli_auth_outage_reads_unreachable_never_signed_out() {
        for map in [
            one_account("timeout", None),
            one_account(
                "error",
                Some("Get \"https://api.github.com/\": unexpected EOF"),
            ),
            one_account("error", Some(GH_403_PRIMARY)),
        ] {
            assert_eq!(
                gh_cli_auth_from_probe(Ok(GhJsonProbe::Parsed(map))),
                Some(AuthStatus::Unreachable)
            );
        }
        assert_eq!(
            gh_cli_auth_from_probe(Err(AppError::Timeout(30))),
            Some(AuthStatus::Unreachable)
        );
    }

    #[test]
    fn cli_auth_signed_in_and_signed_out() {
        assert_eq!(
            gh_cli_auth_from_probe(Ok(GhJsonProbe::Parsed(one_account("success", None)))),
            Some(AuthStatus::Authed)
        );
        assert_eq!(
            gh_cli_auth_from_probe(Ok(GhJsonProbe::Parsed(one_account("error", Some(GH_401))))),
            Some(AuthStatus::NotAuthed)
        );
        assert_eq!(cli_auth(r#"{"hosts":{}}"#), Some(AuthStatus::NotAuthed));
        assert_eq!(
            cli_auth(r#"{"hosts":{"github.com":[]}}"#),
            Some(AuthStatus::NotAuthed)
        );
    }

    #[test]
    fn cli_auth_worst_host_wins() {
        let rejected = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"timeout","active":true,"login":"a"}}],"ghes.example":[{{"state":"error","active":true,"login":"b","error":{}}}]}}}}"#,
            serde_json::to_string(GH_401).unwrap(),
        );
        assert_eq!(cli_auth(&rejected), Some(AuthStatus::NotAuthed));
        let one_unreachable = r#"{"hosts":{"github.com":[{"state":"success","active":true,"login":"a"}],"ghes.example":[{"state":"timeout","active":true,"login":"b"}]}}"#;
        assert_eq!(cli_auth(one_unreachable), Some(AuthStatus::Unreachable));
        let all_healthy = r#"{"hosts":{"github.com":[{"state":"success","active":true,"login":"a"}],"ghes.example":[{"state":"success","active":true,"login":"b"}]}}"#;
        assert_eq!(cli_auth(all_healthy), Some(AuthStatus::Authed));
    }

    #[test]
    fn cli_auth_unknown_or_fallback_off_the_json_path() {
        assert_eq!(gh_cli_auth_from_probe(Ok(GhJsonProbe::UnknownFlag)), None);
        assert_eq!(
            gh_cli_auth_from_probe(Ok(GhJsonProbe::Inconclusive(None))),
            Some(AuthStatus::Unknown)
        );
        assert_eq!(
            gh_cli_auth_from_probe(Err(AppError::GhNotFound)),
            Some(AuthStatus::Unknown)
        );
    }

    #[test]
    fn worst_host_auth_ranks_rejected_then_unreachable_then_unknown() {
        use AuthStatus::{Authed, NotAuthed, Unknown, Unreachable};
        assert_eq!(worst_host_auth([]), NotAuthed);
        assert_eq!(worst_host_auth([Authed, Authed]), Authed);
        assert_eq!(worst_host_auth([Authed, Unknown]), Unknown);
        assert_eq!(worst_host_auth([Unknown, Unreachable, Authed]), Unreachable);
        assert_eq!(
            worst_host_auth([Unreachable, NotAuthed, Unknown]),
            NotAuthed
        );
    }

    #[test]
    fn gh_host_readings_are_never_unknown() {
        // gh's per-host readings never map to Unknown, so gh's row never reaches
        // the shared reducer's Unknown tier — its verdict stays a pure
        // rejected > unreachable > signed-in ranking.
        let mut readings: Vec<_> = [
            ("success", None),
            ("error", Some(GH_401)),
            ("error", Some(GH_403_PRIMARY)),
            (
                "error",
                Some("Get \"https://api.github.com/\": unexpected EOF"),
            ),
            ("timeout", None),
            ("", None),
            ("something_new", None),
        ]
        .into_iter()
        .map(|(state, error)| one_account(state, error))
        .collect();
        readings.push(parse_hosts(r#"{"hosts":{"github.com":[]}}"#));
        for map in readings {
            let status = session_auth_status(classify_gh_host(&map["github.com"]).state);
            assert_ne!(status, AuthStatus::Unknown);
        }
        for state in ["", "something_new"] {
            let map = one_account(state, None);
            for (health, reprobe) in classify_both(&map) {
                assert_eq!(session_auth_status(health.state), AuthStatus::NotAuthed);
                assert!(!reprobe);
            }
            let auth = gh_host_auth(&GhJsonProbe::Parsed(map), "github.com")
                .unwrap()
                .unwrap();
            assert!(!auth.authenticated);
        }
    }

    // ── github_health's confirmed-Broken disproof ──
    /// gh's auth probe words a REST secondary 403 like a dead token.
    const GH_TOKEN_INVALID: &str = "The token in keyring is invalid.";

    /// The per-repo reading after the anti-flap re-probe also came back Broken.
    fn confirmed_broken() -> SessionHealth {
        let first = classify_gh_host(&one_account("error", Some(GH_TOKEN_INVALID))["github.com"]);
        assert!(needs_reprobe(first.state));
        let second = classify_gh_host(&one_account("error", Some(GH_TOKEN_INVALID))["github.com"]);
        assert_eq!(second.state, SessionState::Broken);
        second
    }

    fn gh_out(code: i32, stdout: &str) -> crate::github::runner::GhOutput {
        crate::github::runner::GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: String::new(),
            code,
        }
    }

    #[test]
    fn disproof_reclassifies_broken_when_rate_limit_succeeds() {
        let exhausted = "HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1790000000\r\n\r\n{}";
        let health = disprove_broken(confirmed_broken(), true, Ok(gh_out(0, exhausted)));
        assert_eq!(health.state, SessionState::RateLimited);
        assert_eq!(health.reset_at, Some(1_790_000_000));
        assert_eq!(health.login.as_deref(), Some("theBGuy"));
        assert_eq!(
            health.detail, None,
            "the token-invalid wording must not ride along"
        );
        // A secondary limit leaves core quota, so no reset time is claimed.
        let secondary = "HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 4999\r\nX-Ratelimit-Reset: 1790000000\r\n\r\n{}";
        let health = disprove_broken(confirmed_broken(), true, Ok(gh_out(0, secondary)));
        assert_eq!(health.state, SessionState::RateLimited);
        assert_eq!(health.reset_at, None);
    }

    #[test]
    fn disproof_keeps_broken_when_no_token_was_sent() {
        // rate_limit answers anonymously, so a 200 without a token proves nothing.
        let anonymous = "HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 60\r\nX-Ratelimit-Remaining: 59\r\nX-Ratelimit-Reset: 1790000000\r\n\r\n{}";
        let health = disprove_broken(confirmed_broken(), false, Ok(gh_out(0, anonymous)));
        assert_eq!(health.state, SessionState::Broken);
        assert_eq!(health.detail.as_deref(), Some(GH_TOKEN_INVALID));
        assert_eq!(health.reset_at, None);
    }

    #[test]
    fn gh_api_reads_pin_the_host_even_for_github_com() {
        // An ambient GH_HOST must never redirect the disproof or the expiry read to
        // another host's token.
        for endpoint in ["rate_limit", "user"] {
            let hostname = |host| {
                let args = gh_api_host_args(endpoint, host);
                assert_eq!(args[..3], ["api", "-i", endpoint]);
                args.windows(2)
                    .find(|w| w[0] == "--hostname")
                    .map(|w| w[1].to_string())
            };
            assert_eq!(hostname("github.com").as_deref(), Some("github.com"));
            assert_eq!(hostname("ghes.example").as_deref(), Some("ghes.example"));
            assert_eq!(
                hostname("ghes.example:8443").as_deref(),
                Some("ghes.example:8443")
            );
            assert_eq!(gh_api_host_args(endpoint, ""), ["api", "-i", endpoint]);
        }
    }

    #[test]
    fn disproof_keeps_broken_when_rate_limit_fails() {
        let revoked = "HTTP/2.0 401 Unauthorized\r\n\r\n{\"message\":\"Bad credentials\"}";
        for probe in [
            Ok(gh_out(1, revoked)),
            Err(AppError::Timeout(15)),
            Err(AppError::GhNotFound),
        ] {
            let health = disprove_broken(confirmed_broken(), true, probe);
            assert_eq!(health.state, SessionState::Broken);
            assert_eq!(health.detail.as_deref(), Some(GH_TOKEN_INVALID));
            assert_eq!(health.reset_at, None);
        }
    }

    // ── github_accounts_health's per-account follow-up ──
    /// Each account's reading in the accounts list, paired with its follow-up.
    fn accounts_follow_ups(json: &str) -> Vec<(SessionHealth, AccountFollowUp)> {
        let map = parse_hosts(json);
        map["github.com"]
            .iter()
            .map(|a| {
                let h = gh_account_health("github.com", a);
                let follow_up = account_follow_up(h.state, a.active);
                (h, follow_up)
            })
            .collect()
    }

    #[test]
    fn accounts_disprove_only_the_active_accounts_broken_reading() {
        let json = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"error","active":false,"login":"alt","error":{e}}},{{"state":"error","active":true,"login":"main","error":{e}}}]}}}}"#,
            e = serde_json::to_string(GH_TOKEN_INVALID).unwrap(),
        );
        let [(alt, alt_follow_up), (main, main_follow_up)] =
            <[_; 2]>::try_from(accounts_follow_ups(&json)).ok().unwrap();
        // The probes would spend main's token, so alt's Broken stands unprobed.
        assert_eq!(alt.state, SessionState::Broken);
        assert_eq!(alt_follow_up, AccountFollowUp::None);
        assert_eq!(main.state, SessionState::Broken);
        assert_eq!(main_follow_up, AccountFollowUp::Disprove);

        let exhausted = "HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1790000000\r\n\r\n{}";
        let limited = disprove_broken(main.clone(), true, Ok(gh_out(0, exhausted)));
        assert_eq!(limited.state, SessionState::RateLimited);
        assert_eq!(limited.detail, None);
        assert_eq!(limited.reset_at, Some(1_790_000_000));
        let no_token = disprove_broken(main.clone(), false, Ok(gh_out(0, exhausted)));
        assert_eq!(no_token.state, SessionState::Broken);
        let failed = disprove_broken(main, true, Err(AppError::Timeout(15)));
        assert_eq!(failed.state, SessionState::Broken);
    }

    #[test]
    fn accounts_follow_up_is_one_probe_per_active_reading() {
        let json = format!(
            r#"{{"hosts":{{"github.com":[{{"state":"error","active":true,"login":"main","error":{}}}]}}}}"#,
            serde_json::to_string(GH_403_PRIMARY).unwrap(),
        );
        let (limited, follow_up) = accounts_follow_ups(&json).remove(0);
        assert_eq!(limited.state, SessionState::RateLimited);
        assert_eq!(follow_up, AccountFollowUp::ResetTime);

        assert_eq!(
            account_follow_up(SessionState::Healthy, true),
            AccountFollowUp::Expiry
        );
        for state in [
            SessionState::Healthy,
            SessionState::RateLimited,
            SessionState::Broken,
            SessionState::Offline,
        ] {
            assert_eq!(account_follow_up(state, false), AccountFollowUp::None);
        }
        assert_eq!(
            account_follow_up(SessionState::Offline, true),
            AccountFollowUp::None
        );
    }

    #[test]
    fn poller_hosts_map_is_empty_when_no_host_is_known() {
        assert!(gh_hosts_health(&parse_hosts(r#"{"hosts":{}}"#)).is_empty());
    }

    #[test]
    fn session_health_wire_shape_pins_rate_limited() {
        let mut h = SessionHealth::new("github", "github.com", SessionState::RateLimited);
        h.reset_at = Some(1_790_000_000);
        let v = serde_json::to_value(&h).unwrap();
        assert_eq!(v["state"], "rateLimited");
        assert_eq!(v["resetAt"], 1_790_000_000_i64);
        assert!(v.get("reset_at").is_none(), "fields serialize camelCase");
        // Absent reset time: the key is still present, as null (like `expiresAt`).
        let bare = serde_json::to_value(SessionHealth::new(
            "gitlab",
            "gitlab.com",
            SessionState::RateLimited,
        ))
        .unwrap();
        assert_eq!(bare["state"], "rateLimited");
        assert!(bare.get("resetAt").is_some());
        assert_eq!(bare["resetAt"], serde_json::Value::Null);
        assert_eq!(bare["expiresAt"], serde_json::Value::Null);
    }

    // ── rate-limit reset header ──
    #[test]
    fn rate_limit_reset_from_header() {
        let out = "HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1790000000\r\n\r\n{\"resources\":{}}";
        assert_eq!(rate_limit_reset_header(out), Some(1_790_000_000));
        // Lowercase (HTTP/2) spelling, as printed ahead of a failing request.
        let lower = "HTTP/2.0 403 Forbidden\nx-ratelimit-remaining: 0\nx-ratelimit-reset: 1790000123\n\n{\"message\":\"API rate limit exceeded\"}";
        assert_eq!(rate_limit_reset_header(lower), Some(1_790_000_123));
    }

    #[test]
    fn rate_limit_reset_needs_an_exhausted_core_window() {
        // Core quota left means the limit in force is a secondary one or a 429, which
        // this reset doesn't describe.
        let left =
            "HTTP/2.0 200 OK\nx-ratelimit-remaining: 4000\nx-ratelimit-reset: 1790000000\n\n{}";
        assert_eq!(rate_limit_reset_header(left), None);
        let missing = "HTTP/2.0 200 OK\nx-ratelimit-reset: 1790000000\n\n{}";
        assert_eq!(rate_limit_reset_header(missing), None);
        let exhausted =
            "HTTP/2.0 200 OK\nx-ratelimit-reset: 1790000000\nx-ratelimit-remaining: 0\n\n{}";
        assert_eq!(rate_limit_reset_header(exhausted), Some(1_790_000_000));
    }

    #[test]
    fn rate_limit_reset_ignores_the_body() {
        // The body's reset is never read — only the header is authoritative.
        let out = "HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nContent-Type: application/json\r\n\r\n{\"rate\":{\"reset\":1790000000}}\nx-ratelimit-reset: 1790000000";
        assert_eq!(rate_limit_reset_header(out), None);
    }

    #[test]
    fn rate_limit_reset_garbage_is_none() {
        assert_eq!(rate_limit_reset_header(""), None);
        for reset in ["soon", "-5", "0", ""] {
            let out = format!("x-ratelimit-remaining: 0\nx-ratelimit-reset: {reset}\n\n");
            assert_eq!(rate_limit_reset_header(&out), None, "{reset:?}");
        }
    }

    #[test]
    fn gh_json_empty_hosts_is_not_connected() {
        let hosts = parse_hosts(r#"{"hosts":{}}"#);
        let accounts = hosts.get("github.com").map(Vec::as_slice).unwrap_or(&[]);
        let health = classify_gh_host(accounts);
        assert_eq!(health.state, SessionState::NotConnected);
    }

    #[test]
    fn gh_json_multi_account_picks_active() {
        let json = r#"{"hosts":{"github.com":[{"state":"success","active":false,"login":"alt"},{"state":"success","active":true,"login":"main"}]}}"#;
        let hosts = parse_hosts(json);
        let health = classify_gh_host(&hosts["github.com"]);
        assert_eq!(health.login.as_deref(), Some("main"));
        assert_eq!(health.active, Some(true));
    }

    // ── expiration header parse ──
    #[test]
    fn expiration_header_present() {
        let body = "HTTP/2.0 200 OK\r\nGitHub-Authentication-Token-Expiration: 2026-08-01 00:00:00 +0000\r\n\r\n{\"login\":\"x\"}";
        assert_eq!(
            expiration_header_value(body).as_deref(),
            Some("2026-08-01 00:00:00 +0000")
        );
    }

    #[test]
    fn expiration_header_absent() {
        let body = "HTTP/2.0 200 OK\r\nX-OAuth-Scopes: repo\r\n\r\n{\"login\":\"x\"}";
        assert_eq!(expiration_header_value(body), None);
    }

    #[test]
    fn expiration_header_case_insensitive() {
        let body = "github-authentication-token-expiration: 2026-01-02\n\nbody";
        assert_eq!(expiration_header_value(body).as_deref(), Some("2026-01-02"));
    }

    // ── days_left derivation ──
    #[test]
    fn days_left_from_prefix_basic() {
        // 2026-01-11 is 10 days after 2026-01-01.
        let today = days_from_civil(2026, 1, 1);
        assert_eq!(days_left_from_date_prefix("2026-01-11", today), Some(10));
        // A trailing time is ignored.
        assert_eq!(
            days_left_from_date_prefix("2026-01-11 12:00:00 +0000", today),
            Some(10)
        );
        // A past date is negative.
        assert_eq!(days_left_from_date_prefix("2025-12-31", today), Some(-1));
    }

    #[test]
    fn days_left_garbage_is_none() {
        let today = days_from_civil(2026, 1, 1);
        assert_eq!(days_left_from_date_prefix("not-a-date", today), None);
        assert_eq!(days_left_from_date_prefix("2026/01/11", today), None);
        assert_eq!(days_left_from_date_prefix("2026-13-40", today), None);
        assert_eq!(days_left_from_date_prefix("", today), None);
    }

    #[test]
    fn days_from_civil_epoch() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(1970, 1, 2), 1);
        assert_eq!(days_from_civil(1969, 12, 31), -1);
        assert_eq!(days_from_civil(2000, 3, 1), 11017);
    }

    // ── glab failure classifier ──
    #[test]
    fn glab_ipv6_429_hosts_are_offline() {
        for error in [
            "dial tcp [2001:db8::429]:443: connect: connection refused",
            "connect to [2001:db8::429]: connection refused",
        ] {
            assert_eq!(
                classify_glab_failure(error),
                GlabFailure::Offline,
                "{error}"
            );
        }
        assert_eq!(
            classify_glab_failure("dial tcp [2001:db8::429]:443: HTTP 429"),
            GlabFailure::RateLimited
        );
    }

    #[test]
    fn glab_host_and_url_tokens_do_not_vote_for_auth_or_throttle() {
        // SYNTHETIC: host labels, ports and URL paths cannot supply a verdict.
        for (cell, expected) in [
            (
                "x gitlab-429.acme.com: 401 unauthorized",
                GlabFailure::Broken,
            ),
            (
                "x: not logged in to gitlab-429.acme.com",
                GlabFailure::NotConnected,
            ),
            ("dial tcp 10.0.0.1:429: refused", GlabFailure::Offline),
            (
                "get https://gitlab.com/api/v4/projects/429/...: 401",
                GlabFailure::Broken,
            ),
            ("x gitlab.firma.no token rejected", GlabFailure::Broken),
            (
                "gitlab-429.acme.com: 429 rate limit exceeded",
                GlabFailure::RateLimited,
            ),
            ("http 429", GlabFailure::RateLimited),
            ("status (429)", GlabFailure::RateLimited),
            ("429 Too Many Requests", GlabFailure::RateLimited),
            ("x: not logged in to gitlab.com", GlabFailure::NotConnected),
        ] {
            assert_eq!(
                classify_glab_failure(&cell.to_lowercase()),
                expected,
                "{cell}"
            );
        }
    }

    #[test]
    fn glab_classifier_buckets() {
        assert_eq!(
            classify_glab_failure("x: not logged in to gitlab.com"),
            GlabFailure::NotConnected
        );
        assert_eq!(
            classify_glab_failure("no token found"),
            GlabFailure::NotConnected
        );
        assert_eq!(
            classify_glab_failure("dial tcp: lookup gitlab.com: no such host"),
            GlabFailure::Offline
        );
        assert_eq!(
            classify_glab_failure("connection refused"),
            GlabFailure::Offline
        );
        assert_eq!(
            classify_glab_failure("tls handshake failure"),
            GlabFailure::Offline
        );
        // Unknown text degrades to Broken.
        assert_eq!(
            classify_glab_failure("401 unauthorized: bad credentials"),
            GlabFailure::Broken
        );
        assert_eq!(
            classify_glab_failure("something we've never seen"),
            GlabFailure::Broken
        );
        // SYNTHETIC fixtures: glab's real throttle wording is unmeasured, so these pin
        // the phrases the arm keys on, not a captured glab line. The arm wins over the
        // network-ish words a throttle message may share a line with.
        for throttled in [
            "get https://gitlab.com/api/v4/user: 429 rate limit exceeded",
            "retry later: connection rate limited",
            "get https://gitlab.com/api/v4/user: 429 {message: retry later}",
            "api call failed: too many requests",
            "http 429",
            "status (429)",
        ] {
            assert_eq!(
                classify_glab_failure(throttled),
                GlabFailure::RateLimited,
                "{throttled}"
            );
        }
        // `429` inside a hash, id, or port is not a status code.
        for not_throttled in [
            "token a429f0 rejected: 401 unauthorized",
            "project 14290 not found",
            "dial tcp 10.0.0.1:4290: refused",
        ] {
            assert_ne!(
                classify_glab_failure(not_throttled),
                GlabFailure::RateLimited,
                "{not_throttled}"
            );
        }
    }

    #[test]
    fn glab_transport_label_host_is_broken() {
        // SYNTHETIC: an entire hostname label is not a standalone diagnostic.
        for report in [
            "x timeout.acme.com: 401 unauthorized",
            "x timeout.acme.com:8443: 401 unauthorized",
        ] {
            assert_eq!(
                classify_glab_failure(report),
                GlabFailure::Broken,
                "{report}"
            );
        }
    }

    #[test]
    fn glab_known_undotted_host_cannot_supply_rate_limit_digits() {
        for (text, host) in [
            ("x gitlab-429: 401 unauthorized", "gitlab-429"),
            ("x gitlab-429: 401 unauthorized", "GITLAB-429"),
            ("x gitlab-429:8443),. 401 unauthorized", "gitlab-429"),
            ("x gitlab-429. 401 unauthorized", "gitlab-429"),
            ("x localhost:429 401 unauthorized", "localhost"),
            ("x gitlab-429:8443: 401 unauthorized", "gitlab-429:8443"),
            ("x gitlab-429 401 unauthorized", "gitlab-429:8443"),
            ("x gitlab-429:8443),. 401 unauthorized", "GITLAB-429:8443"),
        ] {
            assert_eq!(
                classify_glab_failure_for_host(text, host),
                GlabFailure::Broken,
                "{text} / {host}"
            );
            assert_eq!(
                classify_glab_failure(text),
                GlabFailure::RateLimited,
                "{text}"
            );
        }
        assert_eq!(
            classify_glab_failure_for_host("x gitlab-429: too many requests", "gitlab-429"),
            GlabFailure::RateLimited
        );
        assert_eq!(
            classify_glab_failure_for_host(
                "x gitlab-429:8443: too many requests",
                "gitlab-429:8443",
            ),
            GlabFailure::RateLimited
        );
        assert_eq!(
            classify_glab_failure_for_host("x gitlab-429: 429", "gitlab-429"),
            GlabFailure::RateLimited
        );
        assert_eq!(
            classify_glab_failure_for_host("x gitlab-429: 401 unauthorized", "gitlab"),
            GlabFailure::RateLimited
        );
    }

    #[test]
    fn glab_diagnostic_host_preserves_outages_and_masks_identifiable_host_tokens() {
        for (host, text, hosted, unhosted) in [
            (
                "timeout",
                "read tcp 10.0.0.5:443: i/o timeout",
                GlabFailure::Offline,
                GlabFailure::Offline,
            ),
            (
                "timeout",
                "x timeout: 401 unauthorized",
                GlabFailure::Broken,
                GlabFailure::Offline,
            ),
            (
                "timeout:8443",
                "x timeout:8443: 401 unauthorized",
                GlabFailure::Broken,
                GlabFailure::Offline,
            ),
            (
                "gitlab-429",
                "x gitlab-429: 401 unauthorized",
                GlabFailure::Broken,
                GlabFailure::RateLimited,
            ),
            (
                "timeout",
                "x https://timeout/user: 401 unauthorized",
                GlabFailure::Broken,
                GlabFailure::Broken,
            ),
        ] {
            assert_eq!(classify_glab_failure_for_host(text, host), hosted, "{text}");
            assert_eq!(classify_glab_failure(text), unhosted, "{text}");
        }
    }

    #[test]
    fn glab_bare_diagnostic_hosts_keep_each_single_token_signal() {
        for word in NETWORKISH.iter().filter(|word| !word.contains(' ')) {
            for host in [word.to_string(), format!("{word}:8443")] {
                assert_eq!(
                    classify_glab_failure_for_host(word, &host),
                    GlabFailure::Offline,
                    "{word} / {host}"
                );
            }
        }
        for host in ["429", "429:8443"] {
            assert_eq!(
                classify_glab_failure_for_host("429", host),
                GlabFailure::RateLimited
            );
        }
    }

    #[test]
    fn glab_bare_diagnostic_hosts_preserve_multi_word_phrases() {
        for (host, text, expected) in [
            (
                "gateway",
                r#"post "https://gateway/oauth/token": bad gateway"#,
                GlabFailure::Offline,
            ),
            (
                "deadline",
                "context deadline exceeded",
                GlabFailure::Offline,
            ),
            (
                "proxy",
                "407 proxy authentication required",
                GlabFailure::Offline,
            ),
            ("requests", "too many requests", GlabFailure::RateLimited),
            ("token", "no token", GlabFailure::NotConnected),
        ] {
            assert_eq!(
                classify_glab_failure_for_host(text, host),
                expected,
                "{text}"
            );
            assert_eq!(classify_glab_failure(text), expected, "{text}");
        }
    }

    #[test]
    fn glab_known_host_mask_keeps_phrase_words_separated() {
        let text = "not gitlab-429 logged in";
        assert_eq!(
            classify_glab_failure_for_host(text, "gitlab-429"),
            GlabFailure::Broken
        );
        assert_eq!(classify_glab_failure(text), GlabFailure::RateLimited);
    }

    #[test]
    fn glab_known_host_mask_preserves_leading_delimiters_and_transport_evidence() {
        for (text, host) in [
            ("(client.timeout", "client.timeout"),
            ("(timeout", "timeout"),
            ("x gitlab-429: connection refused", "gitlab-429"),
        ] {
            assert_eq!(
                classify_glab_failure_for_host(text, host),
                GlabFailure::Offline,
                "{text}"
            );
        }
    }

    #[test]
    fn bracketed_ipv6_spans_mask_the_whole_token() {
        for token in [
            "[::1]:52->[2001:db8::401]:443:",
            "peer=[2001:db8::401]:443:",
        ] {
            let error = format!("read tcp {token} read: connection reset by peer");
            let masked = mask_host_tokens(&error);
            assert!(!masked.contains("401"), "{masked}");
            assert!(!masked.contains('['), "{masked}");
            assert!(gh_error_is_network(Some(&masked)), "{masked}");
        }
        for token in ["index[401]", "gitlab-429"] {
            assert_eq!(mask_host_tokens(token), token);
        }
    }

    #[test]
    fn gh_bodyless_429_uses_the_shared_rate_limit_verdict() {
        for stderr in [
            "gh: Too Many Requests (HTTP 429)",
            "gh: rejected (HTTP 429)",
            "TOO MANY REQUESTS",
            "too many requests; connection throttled",
        ] {
            assert!(gh_error_is_rate_limit(Some(stderr)), "{stderr}");
            assert!(
                matches!(classify_gh_failure(stderr), GhFailure::RateLimited),
                "{stderr}"
            );
            for (health, _) in classify_both(&one_account("error", Some(stderr))) {
                assert_eq!(health.state, SessionState::RateLimited, "{stderr}");
            }
        }
        for stderr in [
            "gh: rejected (HTTP 4290)",
            "429 too many",
            "HTTP 403: Forbidden (https://api.github.com/repos/o/r)",
        ] {
            assert!(!gh_error_is_rate_limit(Some(stderr)), "{stderr}");
            assert!(
                matches!(classify_gh_failure(stderr), GhFailure::Answered),
                "{stderr}"
            );
        }
        assert!(!gh_error_is_rate_limit(None));
    }

    #[test]
    fn gh_failure_masks_identifiers_before_all_votes() {
        assert!(matches!(
            classify_gh_failure("dial tcp proxy-401.example:443: connect: connection refused"),
            GhFailure::Transport
        ));
        assert!(matches!(
            classify_gh_failure(
                "HTTP 501: Not Implemented (https://example.com/acme/network-tools)"
            ),
            GhFailure::Answered
        ));
        for stderr in [
            "http 429: connection throttled (https://example.com/acme/network-tools)",
            "rate limit exceeded on proxy-401.example: connection throttled",
        ] {
            assert!(matches!(
                classify_gh_failure(stderr),
                GhFailure::RateLimited
            ));
        }
        assert!(matches!(
            classify_gh_failure("http 404: Not Found (https://example.com/acme/network-tools)"),
            GhFailure::NotFound
        ));
    }

    #[test]
    fn trailing_host_punctuation_cells_are_masked() {
        // SYNTHETIC: trailing punctuation never supplies an outage verdict.
        for (cell, token) in [
            ("colon", "timeout.acme.com:"),
            ("comma", "timeout.acme.com,"),
            ("period", "timeout.acme.com."),
            ("semicolon", "timeout.acme.com;"),
            ("closing parenthesis", "timeout.acme.com)"),
            ("double quote", "timeout.acme.com\""),
            ("single quote", "timeout.acme.com'"),
            ("stacked delimiters", "timeout.acme.com),"),
            ("port and stacked delimiters", "timeout.acme.com:8443\","),
            ("port and sentence punctuation", "timeout.acme.com:8443\",."),
            ("dotted host before port", "timeout.acme.com.:8443),"),
        ] {
            assert!(is_host_or_url_token(token), "{cell}");
            assert_eq!(
                classify_glab_failure(&format!("x {token} 401 unauthorized")),
                GlabFailure::Broken,
                "{cell}"
            );
            let report = format!(
                "✓ Logged in to github.com as alice\nX api call failed: {token} token invalid"
            );
            assert_eq!(
                classify_gh_text_report(1, &report, "github.com").state,
                SessionState::Broken,
                "{cell}"
            );
        }
        assert_eq!(
            classify_glab_failure("can't reach timeout.acme.com."),
            GlabFailure::Broken
        );
    }

    #[test]
    fn trailing_host_punctuation_covers_the_character_class() {
        for punctuation in (b'!'..=b'~')
            .filter(|c| c.is_ascii_punctuation() && *c != b'-')
            .map(char::from)
            .chain(['…', '”', '’', '。'])
        {
            for token in [
                format!("timeout.acme.com{punctuation}"),
                format!("timeout.acme.com:8443{punctuation})."),
            ] {
                assert!(is_host_or_url_token(&token), "{token}");
            }
        }
    }

    #[test]
    fn trailing_host_punctuation_preserves_transport_voters_and_leading_delimiters() {
        // SYNTHETIC: leading delimiters and undotted verdicts stay diagnostic text.
        for token in [
            "(client.timeout",
            "timeout.",
            "connection.",
            "\"timeout.acme.com\".",
            "timeout.acme.com:8443:443",
        ] {
            assert!(!is_host_or_url_token(token), "{token}");
            assert_eq!(
                classify_glab_failure(token),
                GlabFailure::Offline,
                "{token}"
            );
            assert_eq!(
                classify_gh_text_report(1, token, "github.com").state,
                SessionState::Offline,
                "{token}"
            );
        }
    }

    #[test]
    fn glab_standalone_timeout_stays_offline() {
        // SYNTHETIC: the verdict word survives masking the hostname.
        assert_eq!(
            classify_glab_failure("x timeout.acme.com: timeout"),
            GlabFailure::Offline
        );
    }

    #[test]
    fn glab_proxy_and_server_outage_status_text_is_offline() {
        for outage in [
            // Measured verbatim through a local 502 proxy.
            r#"Post "https://gitlab.com/oauth/token": Bad Gateway"#,
            // SYNTHETIC: the same shape for the sibling statuses.
            r#"Post "https://gitlab.com/oauth/token": Service Unavailable"#,
            r#"Get "https://gitlab.com/api/v4/user": Gateway Timeout"#,
            r#"Get "https://gitlab.com/api/v4/user": Proxy Authentication Required"#,
            // SYNTHETIC: Go transport wording with punctuation around verdict words.
            r#"Get "https://gitlab.com/api/v4/user": net/http: TLS handshake timeout"#,
            r#"Get "https://gitlab.com/api/v4/user": dial tcp 10.0.0.1:443: i/o timeout"#,
            r#"Get "https://gitlab.com/api/v4/user": net/http: request canceled (Client.Timeout exceeded while awaiting headers)"#,
        ] {
            assert_eq!(
                classify_glab_failure(&outage.to_lowercase()),
                GlabFailure::Offline,
                "{outage}"
            );
        }
        // Negative controls: a revoked session still earns the reconnect prompt, and a
        // status number inside a hostname is not an outage.
        for credential in [
            r#"Post "https://gitlab.com/oauth/token": oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.""#,
            "x gitlab502.example.com: 401 unauthorized",
            "x gitlab503.example.com: api call failed",
            // SYNTHETIC: embedded transport words in hosts are not outage evidence.
            "x gitlab.mynetwork.com: 401 unauthorized; token revoked",
            "x gitlab.my-network.com: 401 unauthorized",
            "x gitlab.network-zone.com: 401 unauthorized",
            "x gitlab.mytimeout.com: 401 unauthorized; token revoked",
            "x gitlab.myconnection.com: 401 unauthorized; token revoked",
            "x gitlab.mydial.com: 401 unauthorized; token revoked",
            "x gitlab.mylookup.com: 401 unauthorized; token revoked",
            "x gitlab.mytls.com: 401 unauthorized; token revoked",
        ] {
            assert_eq!(
                classify_glab_failure(&credential.to_lowercase()),
                GlabFailure::Broken,
                "{credential}"
            );
        }
    }

    #[test]
    fn glab_deadline_exceeded_is_offline_never_broken() {
        // SYNTHETIC fixture: Go's context-budget wording, not a captured glab line. It
        // carries none of the network-ish words, so only its own match keeps it out of
        // Broken.
        for timed_out in [
            "get https://gitlab.com/api/v4/user: context deadline exceeded",
            "Context Deadline Exceeded",
        ] {
            assert_eq!(
                classify_glab_failure(&timed_out.to_lowercase()),
                GlabFailure::Offline,
                "{timed_out}"
            );
        }
    }

    #[test]
    fn glab_rate_limited_detail_comes_from_the_matched_text() {
        // The arm matched stdout here, so the detail must carry it even though stderr
        // holds only the generic trailer.
        let combined =
            "GET https://gitlab.com/api/v4/user: 429 Too Many Requests\nerror: request failed";
        let h = glab_rate_limited("gitlab.com", combined);
        assert_eq!(h.state, SessionState::RateLimited);
        assert_eq!(h.reset_at, None);
        let detail = h.detail.expect("a detail");
        assert!(detail.contains("429 Too Many Requests"), "{detail}");
    }

    #[test]
    fn glab_login_parse() {
        assert_eq!(
            parse_glab_login("✓ Logged in to gitlab.com as octocat (config)"),
            Some("octocat".to_string())
        );
        assert_eq!(
            parse_glab_login("  - Logged in to gitlab.example.com as some_user"),
            Some("some_user".to_string())
        );
        assert_eq!(parse_glab_login("not authenticated"), None);
    }

    // ── code / URL regex against the EXACT live lines ──
    #[test]
    fn one_time_code_from_live_line() {
        let line = "! First copy your one-time code: 3285-B415";
        assert_eq!(find_one_time_code(line).as_deref(), Some("3285-B415"));
    }

    #[test]
    fn one_time_code_rejects_non_matches() {
        assert_eq!(find_one_time_code("no code here"), None);
        // Too short a group.
        assert_eq!(find_one_time_code("one-time code: 32-B4"), None);
    }

    #[test]
    fn url_from_live_line() {
        let line = "Open this URL to continue in your web browser: https://github.com/login/device";
        assert_eq!(
            find_url(line).as_deref(),
            Some("https://github.com/login/device")
        );
    }

    // ── the measured CLI fixtures every arm below is driven with ──

    /// gh 2.94.0, one-time code with a colon.
    const GH_CODE_LINE_COLON: &str = "! First copy your one-time code: 5EF0-8E5F";
    /// gh 2.101.0, which ships `clipboard: enabled` as a config default and drops the
    /// colon from the wording entirely.
    const GH_CODE_LINE_CLIPBOARD: &str = "! One-time code (8155-C4E1) copied to clipboard";
    const GH_URL_LINE: &str =
        "Open this URL to continue in your web browser: https://github.com/login/device";
    const GH_DEVICE_URL: &str = "https://github.com/login/device";
    /// glab 1.105.0's browser-open failure: 405 chars carrying a 377-char authorize
    /// URL. The client-id and code-challenge values are stand-ins at their measured
    /// lengths (64 hex / 43 base64url); every other byte is as captured.
    const GLAB_BROWSER_FAIL_LINE: &str = "Failed opening a browser at https://gitlab.com/oauth/authorize?client_id=41d48f94c9b5e0a7d2f318b64e0cd5a913f7be2d84c06915ab73e2c8d140f6b9&code_challenge=Hs9Qk2Lm4Tz1XbPvR7aYcN0dFgJiKoWu3SeQxZlTyAB&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A7171%2Fauth%2Fredirect&response_type=code&scope=openid+profile+read_user+write_repository+api&state=sK4JTZBSHCVWtNQYXl0TE0fbQZUq1VHXlSvJRBRPsFA";

    #[test]
    fn one_time_code_from_gh_clipboard_wording() {
        // gh ≥ 2.101.0 — the wording that stranded the dialog with no code at all.
        assert_eq!(
            find_one_time_code(GH_CODE_LINE_CLIPBOARD).as_deref(),
            Some("8155-C4E1")
        );
    }

    #[test]
    fn one_time_code_from_gh_colon_wording() {
        assert_eq!(
            find_one_time_code(GH_CODE_LINE_COLON).as_deref(),
            Some("5EF0-8E5F")
        );
    }

    #[test]
    fn one_time_code_rejects_prose_after_the_phrase() {
        // The trim set crosses punctuation, not words: the next TOKEN is the code or
        // there is none.
        assert_eq!(
            find_one_time_code("could not read your one-time code from the clipboard"),
            None
        );
    }

    // ── the emission state machine, driven through the production fold ──

    /// Drive `ReconnectParse` exactly as `handle_reconnect_line` does — sanitize, then
    /// step — and collect what each line emitted. Only the Channel send is left out.
    fn drive(lines: &[&str], host: &str) -> Vec<ReconnectEvent> {
        let mut parse = ReconnectParse::default();
        lines
            .iter()
            .flat_map(|raw| parse.step(raw, &sanitize_line(raw), host))
            .collect()
    }

    fn line_texts(events: &[ReconnectEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                ReconnectEvent::Line { text } => Some(text.clone()),
                _ => None,
            })
            .collect()
    }

    fn code_events(events: &[ReconnectEvent]) -> Vec<(Option<String>, String)> {
        events
            .iter()
            .filter_map(|e| match e {
                ReconnectEvent::Code { code, url } => Some((code.clone(), url.clone())),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn code_then_url_emits_one_code_event_carrying_the_code() {
        // The mainline: gh prints the code line before the URL line.
        let events = drive(&[GH_CODE_LINE_CLIPBOARD, GH_URL_LINE], "github.com");
        let codes = code_events(&events);
        assert_eq!(codes.len(), 1, "one Code event, not a URL-only one first");
        assert_eq!(codes[0].0.as_deref(), Some("8155-C4E1"));
        assert_eq!(codes[0].1, GH_DEVICE_URL);
        // The code line reaches the frontend as progress output; the URL-bearing line
        // is swallowed, its content now rendering as the code + link.
        assert_eq!(
            line_texts(&events),
            vec![GH_CODE_LINE_CLIPBOARD.to_string()]
        );
    }

    #[test]
    fn a_url_alone_emits_a_code_event_with_no_code() {
        let events = drive(
            &["! wording we do not recognise", GH_URL_LINE],
            "github.com",
        );
        let codes = code_events(&events);
        assert_eq!(codes.len(), 1);
        assert_eq!(codes[0].0, None);
        assert_eq!(codes[0].1, GH_DEVICE_URL);
        // With no code parsed the raw output is the primary UI, so the URL-bearing
        // line is NOT swallowed — it is the one that says what the CLI was doing.
        assert_eq!(
            line_texts(&events),
            vec![
                "! wording we do not recognise".to_string(),
                GH_URL_LINE.to_string(),
            ]
        );
    }

    #[test]
    fn a_code_after_a_url_only_emit_upgrades_exactly_once() {
        let events = drive(
            &[
                GH_URL_LINE,
                GH_CODE_LINE_COLON,
                "still waiting",
                GH_URL_LINE,
            ],
            "github.com",
        );
        let codes = code_events(&events);
        assert_eq!(codes.len(), 2, "at most two Code events per flow, ever");
        assert_eq!(codes[0].0, None);
        assert_eq!(codes[1].0.as_deref(), Some("5EF0-8E5F"));
        assert_eq!(codes[1].1, GH_DEVICE_URL);
    }

    #[test]
    fn a_mismatched_host_emits_no_code_event_at_all() {
        // The pin's cost, stated: with no URL for this flow's host there is nothing
        // safe to show or open, so the lines pass through as progress output.
        let events = drive(&[GH_CODE_LINE_COLON, GH_URL_LINE], "ghes.example");
        assert!(code_events(&events).is_empty());
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ReconnectEvent::Line { .. }))
                .count(),
            2
        );
    }

    #[test]
    fn empty_lines_emit_nothing() {
        assert!(drive(&["", "   "], "github.com").is_empty());
    }

    // ── URL extraction: over-cap survival + the host pin ──

    #[test]
    fn an_over_cap_url_reaches_the_event_intact() {
        assert_eq!(GLAB_BROWSER_FAIL_LINE.chars().count(), 405);
        let codes = code_events(&drive(&[GLAB_BROWSER_FAIL_LINE], "gitlab.com"));
        assert_eq!(codes.len(), 1);
        assert_eq!(codes[0].0, None);
        assert_eq!(codes[0].1.chars().count(), 377);
        assert!(
            codes[0]
                .1
                .ends_with("&state=sK4JTZBSHCVWtNQYXl0TE0fbQZUq1VHXlSvJRBRPsFA"),
            "the trailing query params must survive the Line cap"
        );
        // The `Line` text's own 300-char bound is untouched.
        assert_eq!(sanitize_line(GLAB_BROWSER_FAIL_LINE).chars().count(), 300);
    }

    /// Drives the production call site, not just the fold: `drive()` shares
    /// `ReconnectParse::step` but passes `raw` itself, so only this pins that
    /// `handle_reconnect_line` hands URL extraction the UNTRUNCATED line.
    #[test]
    fn the_line_handler_sends_the_untruncated_url() {
        use tauri::ipc::InvokeResponseBody;

        let sent: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&sent);
        let channel = Channel::new(move |body: InvokeResponseBody| {
            if let InvokeResponseBody::Json(json) = body {
                captured.lock().expect("capture poisoned").push(json);
            }
            Ok(())
        });
        let mut parse = ReconnectParse::default();
        let mut collected = Vec::new();
        assert!(handle_reconnect_line(
            GLAB_BROWSER_FAIL_LINE,
            "gitlab.com",
            &mut parse,
            &mut collected,
            &channel,
        ));

        let wire = sent.lock().expect("capture poisoned");
        // The Code event, then the line itself (no code parsed → the output is the UI).
        assert_eq!(wire.len(), 2, "code event then its line");
        let event: serde_json::Value = serde_json::from_str(&wire[0]).unwrap();
        assert_eq!(event["type"], "code");
        let url = event["url"].as_str().expect("a url on the wire");
        assert_eq!(url.chars().count(), 377);
        assert!(url.ends_with("&state=sK4JTZBSHCVWtNQYXl0TE0fbQZUq1VHXlSvJRBRPsFA"));
    }

    #[test]
    fn a_url_off_the_flows_host_is_not_extracted() {
        assert_eq!(find_flow_url(GLAB_BROWSER_FAIL_LINE, "example.com"), None);
        // A docs link in an error message must never become the auto-opened URL.
        assert_eq!(
            find_flow_url("see https://cli.github.com/manual for help", "github.com"),
            None
        );
        // A ported instance matches on its full authority, and the compare is
        // ASCII-case-insensitive.
        assert_eq!(
            find_flow_url(
                "go to https://GHES.example:8443/login/device",
                "ghes.example:8443"
            )
            .as_deref(),
            Some("https://GHES.example:8443/login/device")
        );
        // A host registered with the scheme's default port is the same host the CLI
        // prints portless — either spelling, both directions.
        assert_eq!(
            find_flow_url(
                "go to https://ghes.example/login/device",
                "ghes.example:443"
            )
            .as_deref(),
            Some("https://ghes.example/login/device")
        );
        assert_eq!(
            find_flow_url(
                "go to https://ghes.example:443/login/device",
                "ghes.example"
            )
            .as_deref(),
            Some("https://ghes.example:443/login/device")
        );
        // The elision is that ONE port, not any-port-matches.
        assert_eq!(
            find_flow_url(
                "go to https://ghes.example:8443/login/device",
                "ghes.example"
            ),
            None
        );
        assert_eq!(
            find_flow_url(
                "go to https://ghes.example/login/device",
                "ghes.example:8443"
            ),
            None
        );
        // http has its own default, and https must not elide it.
        assert_eq!(
            find_flow_url("go to http://ghes.example:80/login/device", "ghes.example").as_deref(),
            Some("http://ghes.example:80/login/device")
        );
        assert_eq!(
            find_flow_url("go to https://ghes.example:80/login/device", "ghes.example"),
            None
        );
    }

    #[test]
    fn trailing_prose_punctuation_is_trimmed_off_the_url() {
        // The trimmed URL is what gets opened without a click, so a sentence-ending
        // period must not ride along.
        assert_eq!(
            find_flow_url("open https://github.com/login/device. now", "github.com").as_deref(),
            Some(GH_DEVICE_URL)
        );
        assert_eq!(
            find_flow_url("(see https://github.com/login/device).", "github.com").as_deref(),
            Some(GH_DEVICE_URL)
        );
    }

    #[test]
    fn a_credential_embedding_authority_is_refused() {
        assert_eq!(
            find_flow_url(
                "open https://github.com@evil.example/login/device",
                "github.com"
            ),
            None
        );
    }

    #[test]
    fn an_absurdly_long_url_is_refused_not_truncated() {
        let line = format!(
            "go to https://github.com/login/device?q={}",
            "x".repeat(2048)
        );
        assert_eq!(find_flow_url(&line, "github.com"), None);
    }

    #[test]
    fn an_empty_authority_is_refused() {
        // `find_url` only requires something after the scheme, so `https:///x` reaches
        // here with nothing to compare against the host.
        assert_eq!(find_flow_url("see https:///x now", "github.com"), None);
    }

    #[test]
    fn a_url_with_redaction_spliced_in_is_refused() {
        // Redaction lands inside the URL → the link is dead; offering to open it is
        // worse than offering nothing.
        let line = "open https://github.com/login/device?t=ghp_SECRETTOKEN0000 now";
        assert!(redact_tokens(line).contains("[redacted]"));
        assert_eq!(find_flow_url(line, "github.com"), None);
    }

    #[test]
    fn code_event_serializes_a_null_code() {
        // An omitted key reads as `undefined` on the TS side, which the dialog's
        // `code === null` check would miss.
        let v = serde_json::to_value(ReconnectEvent::Code {
            code: None,
            url: GH_DEVICE_URL.to_string(),
        })
        .unwrap();
        assert_eq!(v["type"], "code");
        assert!(v.get("code").is_some(), "the `code` key must be present");
        assert_eq!(v["code"], serde_json::Value::Null);
        assert_eq!(v["url"], GH_DEVICE_URL);
        let parsed = serde_json::to_value(ReconnectEvent::Code {
            code: Some("8155-C4E1".to_string()),
            url: GH_DEVICE_URL.to_string(),
        })
        .unwrap();
        assert_eq!(parsed["code"], "8155-C4E1");
    }

    // ── token redaction ──
    #[test]
    fn redact_all_token_prefixes() {
        assert_eq!(
            redact_tokens("token gho_ABCDEF1234567890 done"),
            "token [redacted] done"
        );
        assert_eq!(redact_tokens("ghp_deadBEEF00"), "[redacted]");
        assert_eq!(
            redact_tokens("using github_pat_11ABCDE_secretpart here"),
            "using [redacted] here"
        );
        assert_eq!(redact_tokens("glpat-xxxxxYYYYY"), "[redacted]");
        // No token → unchanged.
        assert_eq!(redact_tokens("plain harmless line"), "plain harmless line");
    }

    #[test]
    fn sanitize_line_truncates_to_300() {
        let long = "a".repeat(500);
        let out = sanitize_line(&long);
        assert_eq!(out.chars().count(), 300);
    }

    #[test]
    fn sanitize_line_redacts_before_truncating() {
        let line = "prefix gho_SECRETTOKEN suffix";
        let out = sanitize_line(line);
        assert!(!out.contains("gho_"));
        assert!(out.contains("[redacted]"));
    }

    // ── login parse from reconnect output ──
    #[test]
    fn reconnect_login_parse() {
        let lines = vec![
            "some noise".to_string(),
            "✓ Logged in as theBGuy".to_string(),
        ];
        assert_eq!(parse_reconnect_login(&lines).as_deref(), Some("theBGuy"));
    }

    // ── cancel-before-register race ──
    #[tokio::test]
    async fn cancel_before_register_delivers_permit() {
        // A unique id so this test can't collide with the shared global registry.
        let id = "race-test-cancel-before-register-0001";
        // Cancel FIRST, before any registration — the StrictMode double-mount /
        // fast-Esc race that orphaned the child live.
        cancel_reconnect(id);
        // The flow must ADOPT the cancel's tombstone (and its permit), not replace it.
        let notify = register_reconnect(id);
        // A zero-duration timeout still resolves ⇒ the permit was waiting.
        let got = tokio::time::timeout(Duration::ZERO, notify.notified()).await;
        assert!(
            got.is_ok(),
            "the cancel permit must be waiting for the later-registering flow"
        );
        // Cleanup (mirrors the guard's Drop).
        unregister_reconnect(id);
    }

    #[tokio::test]
    async fn register_then_cancel_delivers_permit() {
        // The ordinary order: register, then cancel — the permit is delivered too.
        let id = "race-test-register-then-cancel-0002";
        let notify = register_reconnect(id);
        cancel_reconnect(id);
        let got = tokio::time::timeout(Duration::ZERO, notify.notified()).await;
        assert!(got.is_ok(), "a post-register cancel must still deliver");
        unregister_reconnect(id);
    }

    // ── gh --json non-zero classification ──
    #[test]
    fn gh_json_nonzero_unknown_flag_is_unknown_flag() {
        // Old gh rejects `--json` on `auth status` → text fallback.
        assert!(matches!(
            classify_gh_json_nonzero(1, "unknown flag: --json"),
            GhJsonProbe::UnknownFlag
        ));
        // Case-insensitive.
        assert!(matches!(
            classify_gh_json_nonzero(2, "Error: Unknown Flag --json"),
            GhJsonProbe::UnknownFlag
        ));
    }

    #[test]
    fn gh_json_nonzero_other_is_inconclusive() {
        // Any other non-zero → Inconclusive with the sanitized detail (→ Offline).
        match classify_gh_json_nonzero(1, "could not connect to keyring service") {
            GhJsonProbe::Inconclusive(Some(detail)) => {
                assert_eq!(detail, "could not connect to keyring service");
            }
            _ => panic!("expected Inconclusive(Some), got a different variant"),
        }
        // Empty stderr → Inconclusive(None).
        assert!(matches!(
            classify_gh_json_nonzero(1, "   "),
            GhJsonProbe::Inconclusive(None)
        ));
    }

    #[test]
    fn gh_json_ok_unreadable_body_is_inconclusive_never_a_verdict() {
        for body in [
            "",
            "not json",
            "{\"hosts\":",
            "{\"hosts\":[1,2]}",
            "<html>502</html>",
            "{}",
            "{\"hosts\":null}",
        ] {
            let probe = classify_gh_json_ok(body);
            assert!(
                matches!(probe, GhJsonProbe::Inconclusive(Some(_))),
                "body {body:?} must not mint a credential verdict"
            );
            // Downstream it reads Unknown / no per-host answer, never signed out.
            assert_eq!(
                gh_cli_auth_from_probe(Ok(classify_gh_json_ok(body))),
                Some(AuthStatus::Unknown)
            );
            assert!(gh_host_auth(&probe, "github.com").unwrap().is_none());
        }
        // A readable empty report is still the logged-out-everywhere verdict.
        assert!(matches!(
            classify_gh_json_ok(r#"{"hosts":{}}"#),
            GhJsonProbe::Parsed(map) if map.is_empty()
        ));
        assert!(matches!(
            classify_gh_json_ok(r#"{"hosts":{"github.com":[{"state":"success","active":true,"login":"a"}]}}"#),
            GhJsonProbe::Parsed(map) if map.contains_key("github.com")
        ));
    }

    // ── post-EOF reconnect wait ──
    fn pending_exit() -> std::future::Pending<std::io::Result<std::process::ExitStatus>> {
        std::future::pending()
    }

    #[tokio::test]
    async fn reconnect_exit_wait_honors_cancel() {
        let cancel = Notify::new();
        cancel.notify_one();
        let deadline = tokio::time::sleep(RECONNECT_TIMEOUT);
        tokio::pin!(deadline);
        let exit = tokio::time::timeout(
            Duration::from_secs(5),
            await_reconnect_exit(pending_exit(), &cancel, deadline.as_mut()),
        )
        .await
        .expect("a cancel must end a wait on a child that never exits");
        assert!(matches!(exit, ReconnectExit::Cancelled));
    }

    #[tokio::test]
    async fn reconnect_exit_wait_honors_the_deadline() {
        let cancel = Notify::new();
        let deadline = tokio::time::sleep(Duration::from_millis(1));
        tokio::pin!(deadline);
        let exit = tokio::time::timeout(
            Duration::from_secs(5),
            await_reconnect_exit(pending_exit(), &cancel, deadline.as_mut()),
        )
        .await
        .expect("the deadline must end a wait on a child that never exits");
        assert!(matches!(exit, ReconnectExit::TimedOut));
    }

    /// Repeated because an unbiased select picks a ready arm at random.
    #[tokio::test]
    async fn a_real_exit_outranks_a_simultaneous_cancel_and_deadline() {
        for _ in 0..32 {
            let cancel = Notify::new();
            cancel.notify_one();
            let deadline = tokio::time::sleep(Duration::ZERO);
            tokio::pin!(deadline);
            (&mut deadline).await;
            let exit = await_reconnect_exit(
                std::future::ready(Err(std::io::Error::other("exited"))),
                &cancel,
                deadline.as_mut(),
            )
            .await;
            assert!(matches!(exit, ReconnectExit::Exited(_)));
        }
    }

    #[tokio::test]
    async fn a_github_reconnect_bumps_the_gh_auth_epoch_on_every_outcome() {
        use crate::github::runner::gh_auth_epoch;
        for outcome in [Ok(()), Err(AppError::InvalidArgument("cancelled".into()))] {
            let before = gh_auth_epoch();
            let out = bump_gh_epoch_after(true, std::future::ready(outcome)).await;
            assert!(gh_auth_epoch() > before, "{:?}", out.is_ok());
        }
    }

    #[tokio::test]
    async fn reconnect_exit_wait_returns_the_childs_exit() {
        let cancel = Notify::new();
        let deadline = tokio::time::sleep(RECONNECT_TIMEOUT);
        tokio::pin!(deadline);
        let exit = await_reconnect_exit(
            std::future::ready(Err(std::io::Error::other("wait failed"))),
            &cancel,
            deadline.as_mut(),
        )
        .await;
        assert!(matches!(exit, ReconnectExit::Exited(Err(_))));
    }

    // ── sanitize_detail bound ──
    #[test]
    fn sanitize_detail_caps_at_300() {
        let long = "a".repeat(500);
        assert_eq!(sanitize_detail(&long).chars().count(), 300);
        // Still redacts + collapses newlines within the bound.
        let with_token = format!("line1\nghp_SECRETTOKEN {}", "b".repeat(400));
        let out = sanitize_detail(&with_token);
        assert!(!out.contains("ghp_"));
        assert!(out.contains("[redacted]"));
        assert!(!out.contains('\n'));
        assert_eq!(out.chars().count(), 300);
    }

    // ── detail register ──

    /// The oauth2 description GitLab (Doorkeeper) returns for a dead grant.
    const GLAB_GRANT_DESCRIPTION: &str = "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.";

    fn assert_detail_register(detail: &str) {
        assert!(
            detail.matches('"').count().is_multiple_of(2),
            "unbalanced quote: {detail}"
        );
        assert!(!detail.contains('\n'), "{detail}");
        for framing in [
            "✓",
            "API call failed",
            "oauth2",
            "gitlab.com:",
            "invalid_grant",
        ] {
            assert!(!detail.contains(framing), "{framing} survived: {detail}");
        }
        assert!(!detail.starts_with("x "), "{detail}");
    }

    #[test]
    fn glab_grant_failure_reads_as_the_forge_sentence() {
        // Drive-measured chip text: the host header, a status glyph, the host prefix,
        // and two wrappers run together ahead of the quoted oauth2 pair.
        let measured = format!(
            r#"gitlab.com x gitlab.com: API call failed: oauth2: "invalid_grant" "{GLAB_GRANT_DESCRIPTION}""#
        );
        // A live `glab auth status --hostname gitlab.com` stderr (exit 1): success
        // lines, then a styled ERROR banner and a host-wide summary, both padded with
        // trailing spaces by glab's terminal styling.
        let pad = " ".repeat(40);
        let captured = [
            "gitlab.com".to_string(),
            format!(
                r#"  x gitlab.com: API call failed: oauth2: "invalid_grant" "{GLAB_GRANT_DESCRIPTION}""#
            ),
            "  ✓ Git operations for gitlab.com configured to use https protocol.".to_string(),
            "  ✓ API calls for gitlab.com are made over https protocol.".to_string(),
            "  ✓ REST API Endpoint: https://gitlab.com/api/v4/".to_string(),
            "  ✓ GraphQL Endpoint: https://gitlab.com/api/graphql/".to_string(),
            "  ✓ Token found: **************************".to_string(),
            String::new(),
            format!("   ERROR{pad}"),
            String::new(),
            format!(
                "  X could not authenticate to one or more of the configured GitLab instances.{pad}"
            ),
            String::new(),
        ]
        .join("\n");
        for raw in [measured.as_str(), captured.as_str()] {
            let detail = glab_broken_detail(raw).expect("a detail");
            assert_detail_register(&detail);
            assert_eq!(detail, GLAB_GRANT_DESCRIPTION);
        }
    }

    #[test]
    fn glab_aggregate_lines_stand_when_nothing_specific_remains() {
        let raw = "   ERROR   \n\n  X could not authenticate to one or more of the configured GitLab instances.  \n";
        assert_eq!(
            glab_broken_detail(raw).as_deref(),
            Some("could not authenticate to one or more of the configured GitLab instances.")
        );
    }

    #[test]
    fn glab_detail_cut_upstream_keeps_the_sentence_without_its_quote() {
        // A detail cut at 200 chars inside the quoted description.
        let cut: String = format!(
            r#"gitlab.com x gitlab.com: API call failed: oauth2: "invalid_grant" "{GLAB_GRANT_DESCRIPTION}""#
        )
        .chars()
        .take(200)
        .collect();
        let detail = glab_broken_detail(&cut).expect("a detail");
        assert_detail_register(&detail);
        assert!(
            detail.starts_with("The provided authorization grant is invalid, expired"),
            "{detail}"
        );
    }

    #[test]
    fn over_cap_detail_cuts_at_a_word_and_never_leaves_an_open_quote() {
        let raw = format!(r#"request rejected: "{}""#, "denied again ".repeat(30));
        let detail = normalize_detail(&raw, 60);
        assert!(detail.chars().count() <= 60, "{detail}");
        assert!(detail.ends_with('…'), "{detail}");
        assert!(detail.matches('"').count().is_multiple_of(2), "{detail}");
        // A word boundary, not a mid-word cut.
        let body = detail.trim_end_matches('…');
        assert!(
            body.ends_with("again") || body.ends_with("denied"),
            "{detail}"
        );
    }

    #[test]
    fn gh_details_keep_their_single_line_messages() {
        // The `--json` probe exits non-zero only on an environmental failure, whose
        // stderr is one line plus gh's trailing newline.
        let config = r"failed to read configuration: open C:\Users\me\AppData\Roaming\GitHub CLI\config.yml: Access is denied.";
        match classify_gh_json_nonzero(1, &format!("{config}\n")) {
            GhJsonProbe::Inconclusive(Some(detail)) => {
                assert_detail_register(&detail);
                assert_eq!(detail, config);
            }
            _ => panic!("expected Inconclusive(Some), got a different variant"),
        }
        // A Broken account's reason is its `error` field, already the forge's words.
        let map = one_account("error", Some(GH_TOKEN_INVALID));
        for (health, _) in classify_both(&map) {
            assert_eq!(health.detail.as_deref(), Some(GH_TOKEN_INVALID));
        }
        assert_eq!(sanitize_detail(GH_401), GH_401);
    }

    #[test]
    fn only_announced_hosts_lose_their_prefix() {
        // A dotted file name is not a host the output named, so it keeps its place.
        for raw in [
            "config.yml: permission denied",
            "hosts.yml: permission denied",
        ] {
            assert_eq!(sanitize_detail(raw), raw);
        }
        // A host the output announced as a header still loses its prefix.
        assert_eq!(
            sanitize_detail("gitlab.com\n  x gitlab.com: token expired"),
            "token expired"
        );
        // The match ignores case and takes a `:port` as part of the host.
        assert_eq!(
            sanitize_detail("GHES.Example:8443\n  x ghes.example:8443: token expired"),
            "token expired"
        );
    }

    // ── tombstone sweep ──
    #[test]
    fn sweep_removes_unadopted_tombstone() {
        // A cancel for an id nothing registered creates a tombstone (map-only Arc).
        let id = "sweep-test-unadopted-tombstone-000001";
        cancel_reconnect(id);
        assert!(RECONNECT_REGISTRY.lock().unwrap().contains_key(id));
        // Unadopted (strong_count == 1 under the lock) → the sweep reclaims it.
        sweep_unadopted_tombstone(id);
        assert!(!RECONNECT_REGISTRY.lock().unwrap().contains_key(id));
    }

    #[test]
    fn sweep_spares_adopted_entry() {
        // A flow registered (adopted) the entry — it holds a clone of the Arc, so the
        // sweep must be a no-op while that clone lives.
        let id = "sweep-test-adopted-entry-000002";
        let held = register_reconnect(id); // the flow's guard would hold this clone
        assert!(RECONNECT_REGISTRY.lock().unwrap().contains_key(id));
        sweep_unadopted_tombstone(id);
        // Still present — strong_count > 1 (map + `held`).
        assert!(RECONNECT_REGISTRY.lock().unwrap().contains_key(id));
        // Once the flow's clone drops, the entry is a bare tombstone again and can be
        // swept (mirrors the guard's own Drop, which unregisters directly).
        drop(held);
        sweep_unadopted_tombstone(id);
        assert!(!RECONNECT_REGISTRY.lock().unwrap().contains_key(id));
    }

    // ── session id validation ──
    #[test]
    fn session_id_grammar() {
        assert!(valid_session_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(valid_session_id("abcdefgh")); // exactly 8
        assert!(!valid_session_id("short")); // < 8
        assert!(!valid_session_id("has space in it here")); // space
        assert!(!valid_session_id(&"a".repeat(65))); // > 64
    }

    // ── reconnect argv seam ──
    fn args_of(provider: &str, mode: &str, scopes: &[&str]) -> Vec<String> {
        let scopes: Vec<String> = scopes.iter().map(|s| (*s).to_string()).collect();
        reconnect_args(provider, mode, "github.com", &scopes).unwrap()
    }

    #[test]
    fn reconnect_args_per_provider_and_mode() {
        assert_eq!(
            args_of("github", "refresh", &[]),
            ["auth", "refresh", "--hostname", "github.com"]
        );
        assert_eq!(
            args_of("github", "login", &[]),
            [
                "auth",
                "login",
                "--hostname",
                "github.com",
                "--web",
                "--skip-ssh-key",
                "--git-protocol",
                "https"
            ]
        );
        // glab has no refresh — both modes are the same `--web` login.
        for mode in ["login", "refresh"] {
            assert_eq!(
                args_of("gitlab", mode, &[]),
                ["auth", "login", "--hostname", "github.com", "--web"]
            );
        }
    }

    #[test]
    fn reconnect_args_emit_repeated_scope_flags() {
        assert_eq!(
            args_of("github", "refresh", &["admin:repo_hook", "delete_repo"]),
            [
                "auth",
                "refresh",
                "--hostname",
                "github.com",
                "-s",
                "admin:repo_hook",
                "-s",
                "delete_repo"
            ]
        );
    }

    #[test]
    fn reconnect_args_reject_scopes_off_the_github_refresh_arm() {
        let scopes = vec!["repo".to_string()];
        // Refused, never silently dropped — a dropped scope hands back a session
        // still missing it.
        assert!(reconnect_args("github", "login", "github.com", &scopes).is_err());
        assert!(reconnect_args("gitlab", "login", "gitlab.com", &scopes).is_err());
        assert!(reconnect_args("gitlab", "refresh", "gitlab.com", &scopes).is_err());
    }

    #[test]
    fn reconnect_args_reject_malformed_scopes() {
        let bad = [
            "Repo",           // uppercase
            "read-org",       // dash
            "repo workflow",  // space
            "",               // empty
            "repo;rm -rf /",  // shell-ish
            "--reset-scopes", // a flag posing as a scope
        ];
        for scope in bad {
            assert!(
                reconnect_args("github", "refresh", "github.com", &[scope.to_string()]).is_err(),
                "scope should be refused: {scope:?}"
            );
        }
        let too_many: Vec<String> = (0..MAX_RECONNECT_SCOPES + 1)
            .map(|i| format!("scope{i}"))
            .collect();
        assert!(reconnect_args("github", "refresh", "github.com", &too_many).is_err());
        let at_cap = &too_many[..MAX_RECONNECT_SCOPES];
        assert!(reconnect_args("github", "refresh", "github.com", at_cap).is_ok());
    }

    #[test]
    fn reconnect_args_reject_unsupported_providers() {
        assert!(reconnect_args("bitbucket", "login", "bitbucket.org", &[]).is_err());
        assert!(reconnect_args("codeberg", "login", "codeberg.org", &[]).is_err());
    }

    #[test]
    fn reconnect_host_grammar_allows_a_numeric_port_only() {
        assert!(valid_reconnect_host("github.com"));
        assert!(valid_reconnect_host("gitlab.example-corp.com"));
        // A ported instance registers with gh/glab under `host:port`, so the reconnect
        // flow must accept the same spelling the health check reports.
        assert!(valid_reconnect_host("gitlab.example.com:8443"));
        // A bracketed IPv6 literal is what the health check reports for such a remote.
        assert!(valid_reconnect_host("[2001:db8::1]:8443"));
        assert!(!valid_reconnect_host("[::1")); // unterminated bracket
        assert!(!valid_reconnect_host("")); // empty
        assert!(!valid_reconnect_host("gitlab.example.com:8443x")); // not a port
        assert!(!valid_reconnect_host("https://gitlab.example.com")); // scheme
        assert!(!valid_reconnect_host("gitlab.example.com/path")); // path
        assert!(!valid_reconnect_host("host --flag")); // argv injection
    }
}
