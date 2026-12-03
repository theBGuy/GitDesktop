//! Bitbucket-only HTTP layer: GitHub stays on `gh` and GitLab on `glab`, so only
//! Bitbucket Cloud speaks direct HTTP. This is the credential + transport substrate
//! the [`bitbucket`](super::bitbucket) provider builds on — a shared
//! [`reqwest`](tauri_plugin_http::reqwest) client, keyring-backed credential loading,
//! and the JSON/raw GET helpers with Bitbucket's error-envelope parsing. Every call
//! authenticates with HTTP Basic (`{atlassian_account_email}:{api_token}`); app
//! passwords were removed 2026-07-28, so the API token is the only supported
//! credential.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use serde::Deserialize;
use tauri_plugin_http::reqwest::{self, Client};

use crate::error::{AppError, AppResult};
use crate::forge::LandedWrite;

/// Keep the summary on line one and the original detail available on line two.
pub(crate) fn bb_unreadable(what: &str, detail: String) -> AppError {
    // Diagnostic labels remain unchanged in detail; only the summary needs an article.
    let what = match what {
        "branch restriction" => "the branch restriction",
        "comment" => "the comment",
        "commit comment" => "the commit comment",
        "default reviewer" => "the default reviewer",
        "fork" => "the fork",
        "pipeline" => "the pipeline",
        "pipeline schedule" => "the pipeline schedule",
        "pipeline variable" => "the pipeline variable",
        "pull request" => "the pull request",
        "pull request activity" => "the pull request activity",
        "repository" => "the repository",
        "task" => "the task",
        "user" => "the user",
        "webhook" => "the webhook",
        "diffstat" => "the file changes",
        "pipelines config" => "the pipeline settings",
        _ => what,
    };
    AppError::Bitbucket(format!("Couldn't read {what} from Bitbucket.\n{detail}"))
}

/// The Bitbucket Cloud REST base. Every relative path the provider passes is
/// resolved against this; absolute URLs are accepted only on this base (see `resolve_url`).
pub const BB_API_BASE: &str = "https://api.bitbucket.org/2.0/";

/// The host these credentials are namespaced under in the keyring (`forge/<host>/…`).
pub const BB_HOST: &str = "bitbucket.org";

/// Keyring credential keys under `forge/bitbucket.org/*`.
pub const KEY_EMAIL: &str = "email";
pub const KEY_TOKEN: &str = "token";
pub const KEY_USERNAME: &str = "username";
pub const KEY_DISPLAY_NAME: &str = "display_name";

/// Mirror `GLAB_NETWORK_TIMEOUT` — the ceiling for a single request.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// A tighter connect timeout so an unreachable host fails fast, not after 120s.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The process-wide Bitbucket HTTP client (built once: connection pooling, one TLS
/// setup).
///
/// Redirect policy is reqwest's DEFAULT, and that default is LOAD-BEARING: PR `/diff`
/// 302s to a same-host raw-diff URL where reqwest KEEPS `Authorization`, while step
/// logs 307 to a pre-signed S3 URL on another host where reqwest STRIPS it (the URL
/// carries its own auth; sending our Basic creds to S3 would leak them). Don't
/// override the policy without preserving both behaviours.
static CLIENT: OnceLock<Client> = OnceLock::new();

fn client() -> &'static Client {
    CLIENT.get_or_init(|| {
        Client::builder()
            .user_agent(concat!("GitDesktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            // The builder only fails on a broken TLS backend, and `Client::new()` uses
            // the same backend — fall back rather than panic.
            .unwrap_or_else(|_| Client::new())
    })
}

/// The stored Bitbucket credentials (email + token), loaded from the OS keyring.
/// Never logged, never returned across IPC.
#[derive(Clone)]
pub struct BbCredentials {
    pub email: String,
    pub token: String,
}

/// Process cache of the loaded credentials: every keyring read pops a macOS
/// keychain-authorization prompt and this layer loads credentials on essentially every
/// REST request, so the keyring is read ONCE per session. Invalidated on
/// connect/disconnect via [`invalidate_credential_cache`].
static CREDENTIAL_CACHE: RwLock<Option<BbCredentials>> = RwLock::new(None);
/// Serializes the first (uncached) load so a burst of concurrent callers on repo
/// open triggers ONE keyring read (one prompt), not one per caller.
static CREDENTIAL_LOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Bumped by every invalidation. A cold load captures it before the keyring read and
/// only commits the read to the cache if it's unchanged — so a connect/disconnect
/// that races an in-flight read can't be clobbered by a stale re-warm (the
/// write-after-invalidate race). See [`load_credentials`] / [`invalidate_credential_cache`].
static CREDENTIAL_GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
static TEST_CREDENTIALS: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);

/// Returns the previous override so the caller can restore it on every path.
/// The slot is process-global with ONE consuming test today (the Bitbucket
/// no-token arm — nothing else in the crate reaches `load_credentials` under
/// test); a second concurrent consumer must serialize through a shared lock.
#[cfg(test)]
pub(crate) fn swap_test_credentials(
    credentials: Option<(String, String)>,
) -> Option<(String, String)> {
    let mut slot = TEST_CREDENTIALS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::replace(&mut *slot, credentials)
}

/// Load the stored credentials — from the process cache when warm, else the OS
/// keyring (blocking reads run on a blocking thread), caching the result.
/// `BitbucketNotConfigured` when no token is stored — the signal the read commands
/// turn into the "connect an account" state.
pub async fn load_credentials() -> AppResult<BbCredentials> {
    fn credentials_from_parts(
        email: Option<String>,
        token: Option<String>,
    ) -> AppResult<BbCredentials> {
        match (email, token) {
            (Some(email), Some(token)) if !email.is_empty() && !token.is_empty() => {
                Ok(BbCredentials { email, token })
            }
            _ => Err(AppError::BitbucketNotConfigured),
        }
    }

    // The test override precedes the cache fast-path and returns before cache writes,
    // so test credentials can never warm the process-global cache or read the keyring.
    #[cfg(test)]
    if let Some((email, token)) = TEST_CREDENTIALS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
    {
        return credentials_from_parts(Some(email), Some(token));
    }

    // Fast path: cached credential → no keyring read → no macOS prompt. Poison recovery
    // (`into_inner`) is safe — nothing fallible runs under these guards.
    if let Some(creds) = CREDENTIAL_CACHE
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
    {
        return Ok(creds);
    }
    // Serialize the cold load so concurrent first-callers don't each read the keyring.
    let _guard = CREDENTIAL_LOAD_LOCK.lock().await;
    if let Some(creds) = CREDENTIAL_CACHE
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
    {
        return Ok(creds); // another caller warmed the cache while we waited
    }
    // Fail closed under test: reaching the keyring read means no override is
    // installed, and tests never read the real OS keyring.
    if cfg!(test) {
        panic!("load_credentials in a test without swap_test_credentials installed");
    }
    // Capture the generation before the (slow) keyring read; if a connect/disconnect
    // invalidates while we read, we must NOT cache the now-stale value.
    let generation = CREDENTIAL_GENERATION.load(Ordering::Acquire);
    let (email, token) = tauri::async_runtime::spawn_blocking(|| {
        let email = crate::secrets::read_forge_secret(BB_HOST, KEY_EMAIL)?;
        let token = crate::secrets::read_forge_secret(BB_HOST, KEY_TOKEN)?;
        Ok::<_, AppError>((email, token))
    })
    .await
    .map_err(|e| AppError::Bitbucket(format!("keyring task failed: {e}")))??;
    let creds = credentials_from_parts(email, token)?;
    // Commit only if no invalidation raced in: check + write are held under
    // the cache write lock, and `invalidate` bumps the generation BEFORE
    // clearing under that lock, so a stale value is never left cached.
    {
        let mut cache = CREDENTIAL_CACHE.write().unwrap_or_else(|p| p.into_inner());
        if CREDENTIAL_GENERATION.load(Ordering::Acquire) == generation {
            *cache = Some(creds.clone());
        }
    }
    Ok(creds)
}

/// Drop the cached credential so the next [`load_credentials`] re-reads the keyring —
/// called on connect/disconnect (the stored token changed).
pub(crate) fn invalidate_credential_cache() {
    // Bump BEFORE clearing so an in-flight cold load skips caching its stale read.
    CREDENTIAL_GENERATION.fetch_add(1, Ordering::AcqRel);
    *CREDENTIAL_CACHE.write().unwrap_or_else(|p| p.into_inner()) = None;
}

/// Bitbucket's error envelope. The common shape is
/// `{"type":"error","error":{"message":…}}`, but some endpoints (e.g. an invalid
/// pipeline selector) drop the top-level `"type"` key and carry the useful text in
/// `error.detail` instead of `error.message`. The top-level `type` is never read, so
/// its absence is tolerated; parsing is best-effort and callers fall back to a
/// status-code message.
#[derive(Deserialize)]
struct BbErrorEnvelope {
    error: Option<BbErrorBody>,
}

#[derive(Deserialize)]
struct BbErrorBody {
    #[serde(default)]
    message: String,
    /// A more specific explanation on some envelopes (e.g. "Requested selector is not
    /// found in bitbucket-pipelines.yml."). Preferred over `message` when present.
    #[serde(default)]
    detail: String,
}

impl BbErrorBody {
    /// The best human message: `detail` when it's non-empty, else `message`.
    fn best_message(self) -> String {
        if self.detail.trim().is_empty() {
            self.message
        } else {
            self.detail
        }
    }
}

/// The write-family non-2xx error arm, including 401/429 guidance and API detail.
/// GET helpers take an explicit [`BbOpKind`]; callers inspecting a GET status use
/// [`bb_error_detail`] with `BbOpKind::Read`.
pub(crate) fn http_error(status: u16, body: &str) -> AppError {
    AppError::Bitbucket(bb_error_detail(status, body, BbOpKind::Write))
}

#[derive(Clone, Copy)]
pub(crate) enum BbOpKind {
    Read,
    Write,
}

/// Shared Bitbucket status guidance, API envelope detail, or a bounded text snippet.
/// `op` picks the 403 privilege-scope guidance: `Read` names repository, account,
/// or pipeline read access; `Write` names pull request, repository, or pipeline writes.
pub(crate) fn bb_error_detail(status: u16, body: &str, op: BbOpKind) -> String {
    // Prefer the API's own message when the body is the JSON error envelope.
    let api_msg = serde_json::from_str::<BbErrorEnvelope>(body)
        .ok()
        .and_then(|e| e.error)
        .map(BbErrorBody::best_message)
        .filter(|m| !m.trim().is_empty());
    match status {
        401 => {
            "Bitbucket rejected the request (401) — your API token may be expired or \
             revoked. Reconnect it in Settings → Accounts."
                .into()
        }
        429 => "Bitbucket rate limit reached (429). Wait a moment and try again.".into(),
        // A 403 whose body names Bitbucket's "privilege scopes" is a missing-scope
        // token (a bad token is a 401); other 403s fall through to the envelope message.
        403 if body.contains("privilege scopes") => {
            match op {
                BbOpKind::Read => {
                    "Bitbucket rejected the request (403) — your API token is missing a scope \
                     this read needs. Reconnect it in Settings → Accounts with repository, account, or pipeline read access."
                        .into()
                }
                BbOpKind::Write => {
                    "Bitbucket rejected the request (403) — your API token is missing a required \
                     write scope. Reconnect it in Settings → Accounts with pull request / \
                     repository / pipeline write scopes."
                        .into()
                }
            }
        }
        _ => api_msg.unwrap_or_else(|| {
            let trimmed = body.trim();
            if trimmed.is_empty() {
                format!("HTTP {status}")
            } else {
                // Plain-text (non-envelope) body — keep it short.
                let snippet: String = trimmed.chars().take(300).collect();
                format!("HTTP {status}: {snippet}")
            }
        }),
    }
}

/// Cause suffixes a failed send carries so the frontend's error classifier can tell
/// an unreachable host from a server answer. Cross-IPC contract: the literals are
/// matched in src/lib/error-summary.ts and pinned by scripts/error-summary.test.mjs.
pub(crate) const TRANSPORT_TIMED_OUT: &str = "request timed out";
pub(crate) const TRANSPORT_CONNECT_FAILED: &str = "connection failed";

/// Detect ConnectionReset, ConnectionAborted, or BrokenPipe in the error chain.
/// UnexpectedEof is excluded: a truncated body is not provably a transport failure.
fn has_connection_reset(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(error) = current {
        if error.downcast_ref::<std::io::Error>().is_some_and(|e| {
            matches!(
                e.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::BrokenPipe
            )
        }) {
            return true;
        }
        current = error.source();
    }
    false
}

pub(crate) fn is_transport_failure(e: &reqwest::Error) -> bool {
    e.is_timeout() || e.is_connect() || has_connection_reset(e)
}

/// Format send and body-read failures with a transport cause, including resets
/// reqwest does not flag. Send failures deliberately receive the reset suffix too.
/// Timeout takes precedence when a connect timeout satisfies both predicates.
pub(crate) fn transport_failure_message(prefix: &str, e: &reqwest::Error) -> String {
    let cause = if e.is_timeout() {
        Some(TRANSPORT_TIMED_OUT)
    } else if is_transport_failure(e) {
        // Resets reuse the existing cross-IPC literal matched by error-summary.ts.
        Some(TRANSPORT_CONNECT_FAILED)
    } else {
        None
    };
    match cause {
        Some(cause) => format!("{prefix}: {e}: {cause}"),
        None => format!("{prefix}: {e}"),
    }
}

fn bb_body_read_error(e: reqwest::Error) -> AppError {
    if is_transport_failure(&e) {
        AppError::Bitbucket(transport_failure_message(
            "could not read Bitbucket response",
            &e,
        ))
    } else {
        bb_unreadable(
            "the response",
            format!("could not read Bitbucket response: {e}"),
        )
    }
}

/// Relative paths join the API base; a `/2.0/`-rooted path resolves onto it.
/// An absolute URL is accepted only on `BB_API_BASE` because every request built
/// here attaches the stored Basic credentials.
fn resolve_url(path_or_url: &str) -> AppResult<String> {
    if path_or_url.starts_with("http://") || path_or_url.starts_with("https://") {
        if let Ok(url) = reqwest::Url::parse(path_or_url) {
            let url = url.to_string();
            if url.starts_with(BB_API_BASE)
                || (cfg!(test)
                    && (url.starts_with("http://127.0.0.1:")
                        || url.starts_with("http://127.0.0.1/")))
            {
                return Ok(url);
            }
        }
        Err(AppError::Bitbucket(format!(
            "Bitbucket returned a URL outside {BB_API_BASE}; GitDesktop sends your Bitbucket credentials only to that API."
        )))
    } else {
        let rel = path_or_url.trim_start_matches('/');
        let rel = rel.strip_prefix("2.0/").unwrap_or(rel);
        Ok(format!("{BB_API_BASE}{rel}"))
    }
}

/// GET a Bitbucket endpoint and return the raw `(status, body)` — following
/// redirects (the default policy — see [`CLIENT`]) — WITHOUT turning a non-2xx into
/// an error. Only a transport/read failure is an `Err`; the HTTP status is handed to
/// the caller so it can special-case one (e.g. a 404 from an expired pipeline log).
/// Callers that don't need that use [`bb_get_text`].
pub async fn bb_get_text_status(
    creds: &BbCredentials,
    path_or_url: &str,
) -> AppResult<(u16, String)> {
    bb_get_status(creds, path_or_url, false).await
}

async fn bb_get_status(
    creds: &BbCredentials,
    path_or_url: &str,
    json: bool,
) -> AppResult<(u16, String)> {
    let url = resolve_url(path_or_url)?;
    let mut req = client()
        .get(&url)
        .basic_auth(&creds.email, Some(&creds.token));
    if json {
        req = req.header(reqwest::header::ACCEPT, "application/json");
    }
    let resp = req.send().await.map_err(|e| {
        AppError::Bitbucket(transport_failure_message("Bitbucket request failed", &e))
    })?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(bb_body_read_error)?;
    Ok((status, body))
}

/// GET a Bitbucket endpoint and return the raw response body as text, following
/// redirects (the default policy — see [`CLIENT`]). Non-2xx → [`bb_error_detail`]. Used
/// for the PR `/diff` (raw unified diff) and step logs (raw octet-stream).
pub async fn bb_get_text(
    creds: &BbCredentials,
    path_or_url: &str,
    op: BbOpKind,
) -> AppResult<String> {
    let (status, body) = bb_get_text_status(creds, path_or_url).await?;
    if !(200..300).contains(&status) {
        return Err(AppError::Bitbucket(bb_error_detail(status, &body, op)));
    }
    Ok(body)
}

/// GET a Bitbucket endpoint expecting JSON, deserializing into `T` (HTTP Basic,
/// `Accept: application/json`, default redirect policy). Non-2xx → [`bb_error_detail`]; a
/// 2xx body that won't parse takes [`bb_unreadable`]'s summary on line one, with the
/// original serde error on line two. That summary reads `what` through the helper's
/// article map, so a listed label gains its article and any other passes through as
/// written.
pub async fn bb_get_json<T: serde::de::DeserializeOwned>(
    creds: &BbCredentials,
    path_or_url: &str,
    what: &str,
    op: BbOpKind,
) -> AppResult<T> {
    let (status, body) = bb_get_status(creds, path_or_url, true).await?;
    if !(200..300).contains(&status) {
        return Err(AppError::Bitbucket(bb_error_detail(status, &body, op)));
    }
    serde_json::from_str(&body)
        .map_err(|e| bb_unreadable(what, format!("could not parse Bitbucket {what}: {e}")))
}

/// A failed [`bb_get_json_bytes`], split on the client-observed reqwest error kind, so a
/// caller's copy never infers a transport failure from the error text.
#[derive(Debug)]
pub(crate) enum BbGetFailure {
    /// The connection failed, timed out or was reset, sending or reading the body.
    Transport(AppError),
    /// Anything else: a non-2xx whose body was read, a body that couldn't be read for a
    /// non-transport reason, or a URL refused before sending. A transport failure while
    /// reading a non-2xx body is `Transport`.
    Other(AppError),
}

/// [`bb_get_json`]'s request, auth and status mapping, returning a 2xx body's raw bytes
/// for a caller that decodes them strictly (`resp.text()` replaces invalid UTF-8).
pub(crate) async fn bb_get_json_bytes(
    creds: &BbCredentials,
    path_or_url: &str,
    op: BbOpKind,
) -> Result<Vec<u8>, BbGetFailure> {
    bb_get_json_bytes_with(client(), creds, path_or_url, op).await
}

/// [`bb_get_json_bytes`] over a given client, so a test fixture can pass one that
/// ignores proxy settings.
pub(crate) async fn bb_get_json_bytes_with(
    client: &Client,
    creds: &BbCredentials,
    path_or_url: &str,
    op: BbOpKind,
) -> Result<Vec<u8>, BbGetFailure> {
    let url = resolve_url(path_or_url).map_err(BbGetFailure::Other)?;
    let resp = client
        .get(&url)
        .basic_auth(&creds.email, Some(&creds.token))
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| {
            let error =
                AppError::Bitbucket(transport_failure_message("Bitbucket request failed", &e));
            if is_transport_failure(&e) {
                BbGetFailure::Transport(error)
            } else {
                BbGetFailure::Other(error)
            }
        })?;
    // Signals `BODY_READ_STARTED`, as `bb_send_split` does.
    #[cfg(test)]
    let _ = BODY_READ_STARTED.try_with(|started| {
        if let Some(started) = started.borrow_mut().take() {
            started.send(()).unwrap();
        }
    });
    let status = resp.status().as_u16();
    let body = resp.bytes().await.map_err(|e| {
        if is_transport_failure(&e) {
            BbGetFailure::Transport(bb_body_read_error(e))
        } else {
            BbGetFailure::Other(bb_body_read_error(e))
        }
    })?;
    if !(200..300).contains(&status) {
        let text = String::from_utf8_lossy(&body);
        return Err(BbGetFailure::Other(AppError::Bitbucket(bb_error_detail(
            status, &text, op,
        ))));
    }
    Ok(body.to_vec())
}

/// GET that returns (status, body) for ANY status instead of mapping non-2xx
/// to AppError — the Code Insights classifier discriminates on both.
pub async fn bb_get_classified(
    creds: &BbCredentials,
    path_or_url: &str,
) -> AppResult<(u16, String)> {
    bb_get_status(creds, path_or_url, true).await
}

/// A GET's raw `(status, location_header, body_text)` WITHOUT turning a non-2xx into an
/// error; the caller decides. A write calls [`bb_send_request_split`] instead, so a 2xx
/// whose body can't be read is never a transport failure.
pub async fn bb_send(
    creds: &BbCredentials,
    path_or_url: &str,
) -> AppResult<(u16, Option<String>, String)> {
    let (status, location, body) =
        bb_send_request_split(creds, reqwest::Method::GET, path_or_url, None).await?;
    Ok((status, location, body?))
}

pub(super) async fn bb_send_request_split(
    creds: &BbCredentials,
    method: reqwest::Method,
    path_or_url: &str,
    body: Option<&serde_json::Value>,
) -> AppResult<(u16, Option<String>, AppResult<String>)> {
    let url = resolve_url(path_or_url)?;
    let landed = (method != reqwest::Method::GET).then_some(LandedWrite::Changed);
    let mut req = client()
        .request(method, &url)
        .basic_auth(&creds.email, Some(&creds.token))
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(b) = body {
        // Serialize ourselves rather than `.json()` (which needs reqwest's `json`
        // feature — a new dep). `to_string` on a `Value` can't fail, so the empty-body
        // fallback is unreachable.
        let text = serde_json::to_string(b).unwrap_or_default();
        req = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(text);
    }
    bb_send_split(req, "Bitbucket request failed", landed).await
}

/// A send that reached the server and then ran out of time: a write may have landed. A
/// connect timeout never reached it, so it isn't one.
pub(crate) fn sent_write_timed_out(e: &reqwest::Error) -> bool {
    e.is_timeout() && !e.is_connect()
}

/// A failed send: a `landed` write that [`sent_write_timed_out`] is `host`'s hedge with the
/// transport text on line 2; anything else is `wrap` over that text.
pub(crate) fn send_error(
    e: &reqwest::Error,
    ctx: &str,
    host: &str,
    landed: Option<LandedWrite>,
    wrap: fn(String) -> AppError,
) -> AppError {
    let message = transport_failure_message(ctx, e);
    match landed {
        Some(write) if sent_write_timed_out(e) => {
            crate::forge::request_timed_out(host, write, &message)
        }
        _ => wrap(message),
    }
}

pub(super) async fn bb_send_split(
    req: reqwest::RequestBuilder,
    ctx: &str,
    landed: Option<LandedWrite>,
) -> AppResult<(u16, Option<String>, AppResult<String>)> {
    let resp = req
        .send()
        .await
        .map_err(|e| send_error(&e, ctx, "Bitbucket", landed, AppError::Bitbucket))?;
    #[cfg(test)]
    let _ = BODY_READ_STARTED.try_with(|started| {
        if let Some(started) = started.borrow_mut().take() {
            started.send(()).unwrap();
        }
    });
    let status = resp.status().as_u16();
    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp.text().await.map_err(bb_body_read_error);
    Ok((status, location, body))
}

/// Only a received 2xx establishes a write: its reply text, or `None` when that couldn't be
/// read. A non-2xx keeps [`http_error`], or the body read's own error.
fn bb_write_answer(status: u16, body: AppResult<String>) -> AppResult<Option<String>> {
    match body {
        Ok(text) if !(200..300).contains(&status) => Err(http_error(status, &text)),
        Err(e) if !(200..300).contains(&status) => Err(e),
        Ok(text) => Ok(Some(text)),
        Err(_) => Ok(None),
    }
}

/// POST JSON to a Bitbucket endpoint and deserialize the 2xx body into `T`.
/// `Accept`/`Content-Type: application/json`, HTTP Basic auth. Every caller is a
/// create, so the reply is read by [`bb_created_reply`], and an accepted reply that
/// couldn't be read is the same may-already-exist hedge.
pub async fn bb_post_json<T: serde::de::DeserializeOwned>(
    creds: &BbCredentials,
    path_or_url: &str,
    body: &serde_json::Value,
    what: &str,
) -> AppResult<T> {
    let (status, _, body) =
        bb_send_request_split(creds, reqwest::Method::POST, path_or_url, Some(body)).await?;
    match bb_write_answer(status, body)? {
        Some(text) => bb_created_reply(status, &text, what),
        None => Err(crate::forge::created_reply_unreadable(
            crate::forge::model::Provider::Bitbucket,
            what,
            false,
        )),
    }
}

/// A create's answer: non-2xx → [`http_error`]. An empty 2xx body is an accepted
/// create read as `Null`; a body that isn't JSON, or that `T` can't be read from, is
/// the may-already-exist hedge for `what`, since the forge took the request.
pub(crate) fn bb_created_reply<T: serde::de::DeserializeOwned>(
    status: u16,
    body: &str,
    what: &str,
) -> AppResult<T> {
    if !(200..300).contains(&status) {
        return Err(http_error(status, body));
    }
    let provider = crate::forge::model::Provider::Bitbucket;
    let value = crate::forge::created_reply(body, provider, what, false)?;
    serde_json::from_value(value)
        .map_err(|_| crate::forge::created_reply_unreadable(provider, what, false))
}

/// PUT JSON to a Bitbucket endpoint and deserialize the 2xx body into `T`. Non-2xx →
/// [`http_error`]; a parse failure takes [`bb_unreadable`]'s article-mapped summary on
/// line one, with the original serde error on line two. An accepted reply that couldn't
/// be read is [`crate::forge::saved_reply_unreadable`]'s may-be-saved sentence.
pub async fn bb_put_json<T: serde::de::DeserializeOwned>(
    creds: &BbCredentials,
    path_or_url: &str,
    body: &serde_json::Value,
    what: &str,
) -> AppResult<T> {
    let (status, _, body) =
        bb_send_request_split(creds, reqwest::Method::PUT, path_or_url, Some(body)).await?;
    let Some(text) = bb_write_answer(status, body)? else {
        return Err(crate::forge::saved_reply_unreadable(
            "Bitbucket",
            AppError::Bitbucket,
        ));
    };
    serde_json::from_str(&text)
        .map_err(|e| bb_unreadable(what, format!("could not parse Bitbucket {what}: {e}")))
}

/// POST to a Bitbucket endpoint with NO request body (decline / approve /
/// stopPipeline). Any 2xx (including a 200 participant echo or a 204) → `Ok`, read or
/// not, since the returned body is ignored. Non-2xx → [`http_error`].
pub async fn bb_post_empty(creds: &BbCredentials, path_or_url: &str) -> AppResult<()> {
    let (status, _, body) =
        bb_send_request_split(creds, reqwest::Method::POST, path_or_url, None).await?;
    bb_write_answer(status, body).map(drop)
}

/// DELETE a Bitbucket endpoint. Any 2xx (typically 204) → `Ok`, its body read or not.
/// Non-2xx → [`http_error`].
pub async fn bb_delete(creds: &BbCredentials, path_or_url: &str) -> AppResult<()> {
    let (status, _, body) =
        bb_send_request_split(creds, reqwest::Method::DELETE, path_or_url, None).await?;
    bb_write_answer(status, body).map(drop)
}

#[cfg(test)]
pub(super) async fn refused_connection_error() -> reqwest::Error {
    // Port zero cannot be claimed by another listener between setup and connect.
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap()
        .get("http://127.0.0.1:0/")
        .send()
        .await
        .unwrap_err()
}

// Accepts the connection and never answers, so only the client's deadline ends the send.
#[cfg(test)]
pub(super) async fn unanswered_send_error() -> reqwest::Error {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/fixture", listener.local_addr().unwrap());
    let error = Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(200))
        .build()
        .unwrap()
        .post(url)
        .send()
        .await
        .unwrap_err();
    drop(listener);
    error
}

// SYNTHETIC: headers arrive successfully, then the body stalls or ends early.
#[cfg(test)]
pub(super) async fn incomplete_body_error(timeout: bool) -> reqwest::Error {
    incomplete_body_error_mode(timeout, false).await
}

#[cfg(test)]
async fn incomplete_body_error_mode(timeout: bool, reset: bool) -> reqwest::Error {
    let (req, body_started, server) = incomplete_body_request(timeout, reset, false).await;
    let response = req.send().await.unwrap();
    if reset {
        body_started.send(()).unwrap();
    }
    let error = response.text().await.unwrap_err();
    server.abort();
    assert_eq!(error.is_timeout(), timeout);
    assert!(!error.is_connect());
    error
}

// A reset must follow receipt of headers so it fails the body read, not the send.
#[cfg(test)]
tokio::task_local! {
    static BODY_READ_STARTED: std::cell::RefCell<Option<tokio::sync::oneshot::Sender<()>>>;
}

#[cfg(test)]
pub(super) async fn incomplete_body_split(
    timeout: bool,
    reset: bool,
) -> (u16, Option<String>, AppResult<String>) {
    incomplete_split(timeout, reset, None).await
}

// The same truncated reply to a POST sent as a write that may land.
#[cfg(test)]
async fn incomplete_written_split(
    timeout: bool,
    reset: bool,
) -> (u16, Option<String>, AppResult<String>) {
    incomplete_split(timeout, reset, Some(LandedWrite::Changed)).await
}

#[cfg(test)]
async fn incomplete_split(
    timeout: bool,
    reset: bool,
    landed: Option<LandedWrite>,
) -> (u16, Option<String>, AppResult<String>) {
    let write = landed.is_some();
    let (req, body_started, server) = incomplete_body_request(timeout, reset, write).await;
    let result = BODY_READ_STARTED
        .scope(
            std::cell::RefCell::new(reset.then_some(body_started)),
            bb_send_split(req, "Bitbucket request failed", landed),
        )
        .await;
    server.abort();
    result.unwrap()
}

#[cfg(test)]
async fn incomplete_body_request(
    timeout: bool,
    reset: bool,
    write: bool,
) -> (
    reqwest::RequestBuilder,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/fixture", listener.local_addr().unwrap());
    let (body_started, wait_for_body) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
            .await
            .unwrap();
        if reset {
            // Wait for the client to receive headers so the RST fails the body read.
            wait_for_body.await.unwrap();
            stream.set_zero_linger().unwrap();
        } else if timeout {
            std::future::pending::<()>().await;
        }
    });
    let method = if write {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    let req = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap()
        .request(method, url);
    (req, body_started, server)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{Kind, Scan};

    /// Every `bb_post_json` create: JSON and an empty body are accepted, anything else
    /// the forge took is the may-already-exist hedge, under kind `bitbucket`.
    #[test]
    fn bb_create_replies_hedge_only_an_accepted_unreadable_body() {
        use serde_json::{json, Value};
        let hedge = crate::forge::created_reply_unreadable(
            crate::forge::model::Provider::Bitbucket,
            "comment",
            false,
        )
        .to_string();
        let read = |body: &str| bb_created_reply::<Value>(201, body, "comment");
        assert_eq!(read(r#"{"id":5}"#).unwrap(), json!({"id":5}));
        assert_eq!(read("{}").unwrap(), json!({}));
        assert_eq!(read("").unwrap(), Value::Null);
        assert_eq!(read(" \n").unwrap(), Value::Null);
        for body in ["<html><body>Log in</body></html>", r#"{"id":5,"#] {
            let e = read(body).unwrap_err();
            assert!(matches!(e, AppError::Bitbucket(_)), "{e:?}");
            assert_eq!(e.to_string(), hedge, "{body}");
        }
        // A typed reader that can't read its item from an accepted reply hedges too.
        #[derive(serde::Deserialize, Debug)]
        struct Typed {
            id: u64,
        }
        for body in ["", "{}", "null", r#"{"id":"x"}"#] {
            let e = bb_created_reply::<Typed>(201, body, "comment").unwrap_err();
            assert_eq!(e.to_string(), hedge, "{body}");
        }
        assert_eq!(
            bb_created_reply::<Typed>(201, r#"{"id":5}"#, "comment")
                .unwrap()
                .id,
            5
        );
        // A refusal stays the HTTP error.
        let refused = bb_created_reply::<Value>(400, "<html>", "comment").unwrap_err();
        assert!(
            !refused.to_string().contains("may already exist"),
            "{refused}"
        );
    }

    #[derive(Debug)]
    struct NestedError(Box<dyn std::error::Error>);

    impl std::fmt::Display for NestedError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("synthetic body error")
        }
    }

    impl std::error::Error for NestedError {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            Some(self.0.as_ref())
        }
    }

    fn nested_io_error(kind: std::io::ErrorKind) -> NestedError {
        NestedError(Box::new(NestedError(Box::new(std::io::Error::from(kind)))))
    }

    #[test]
    fn nested_connection_reset_is_transport() {
        assert!(has_connection_reset(&nested_io_error(
            std::io::ErrorKind::ConnectionReset
        )));
    }

    #[test]
    fn nested_connection_aborted_is_transport() {
        assert!(has_connection_reset(&nested_io_error(
            std::io::ErrorKind::ConnectionAborted
        )));
    }

    #[test]
    fn nested_broken_pipe_is_transport() {
        assert!(has_connection_reset(&nested_io_error(
            std::io::ErrorKind::BrokenPipe
        )));
    }

    #[test]
    fn nested_unexpected_eof_is_not_transport() {
        assert!(!has_connection_reset(&nested_io_error(
            std::io::ErrorKind::UnexpectedEof
        )));
        assert!(!has_connection_reset(&nested_io_error(
            std::io::ErrorKind::Other
        )));
        assert!(!has_connection_reset(&std::io::Error::other(
            "connection reset"
        )));
    }

    async fn forbidden_response(body: &'static str, json: bool, write: bool) -> String {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/fixture", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            assert!(request.starts_with(if write { b"POST " } else { b"GET " }));
            write!(
                stream,
                "HTTP/1.1 403 Forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            )
            .unwrap();
        });
        let creds = BbCredentials {
            email: "fixture@example.test".into(),
            token: "fixture".into(),
        };
        let error = if write {
            bb_post_empty(&creds, &url).await.unwrap_err()
        } else if json {
            bb_get_json::<serde_json::Value>(&creds, &url, "repository", BbOpKind::Read)
                .await
                .unwrap_err()
        } else {
            bb_get_text(&creds, &url, BbOpKind::Read).await.unwrap_err()
        };
        server.join().unwrap();
        error.to_string()
    }

    #[tokio::test]
    async fn get_helpers_use_read_scope_guidance_and_writes_keep_write_guidance() {
        let body = r#"{"error":{"message":"Your credentials lack required privilege scopes."}}"#;
        for json in [false, true] {
            let message = forbidden_response(body, json, false).await;
            assert!(
                message.contains("repository, account, or pipeline read access"),
                "{message}",
            );
            assert!(!message.contains("write scope"), "{message}");
        }
        let message = forbidden_response(body, false, true).await;
        assert!(message.contains("required write scope"), "{message}");
        assert!(
            !message.contains("repository, account, or pipeline read access"),
            "{message}",
        );
    }

    #[tokio::test]
    async fn get_helpers_keep_generic_403_details_without_privilege_scopes_marker() {
        let body = r#"{"error":{"message":"You do not have access to this repository."}}"#;
        for json in [false, true] {
            assert_eq!(
                forbidden_response(body, json, false).await,
                "You do not have access to this repository.",
            );
        }
    }

    /// Only a received 2xx establishes a write, read or not; a non-2xx keeps its error.
    #[test]
    fn bb_write_answer_trusts_only_a_received_2xx() {
        let read_failed = || AppError::Bitbucket("could not read Bitbucket response".into());
        assert_eq!(
            bb_write_answer(201, Ok("x".into())).unwrap(),
            Some("x".into())
        );
        for status in [200, 201, 204, 299] {
            assert_eq!(bb_write_answer(status, Err(read_failed())).unwrap(), None);
        }
        let envelope = r#"{"type":"error","error":{"message":"Repository not found"}}"#;
        assert_eq!(
            bb_write_answer(400, Ok(envelope.into()))
                .unwrap_err()
                .to_string(),
            http_error(400, envelope).to_string(),
        );
        for status in [199, 300, 400, 500] {
            match bb_write_answer(status, Err(read_failed())) {
                Err(AppError::Bitbucket(m)) => {
                    assert_eq!(m, "could not read Bitbucket response", "{status}")
                }
                other => panic!("{status}: {other:?}"),
            }
        }
    }

    /// Answers one request with `status` headers promising 100 bytes, sends 7 and closes its
    /// write half, so the client's body read fails after the status arrived.
    fn truncated_reply_server(status: u16) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/fixture", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            // Read the whole request body, so closing never resets the connection.
            let head = String::from_utf8_lossy(&request).to_ascii_lowercase();
            let length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |v| v.trim().parse::<usize>().unwrap());
            let mut body = vec![0; length];
            stream.read_exact(&mut body).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Length: 100\r\nConnection: close\r\n\r\npartial"
            )
            .unwrap();
            stream.shutdown(std::net::Shutdown::Write).unwrap();
        });
        (url, server)
    }

    /// Each typed write helper's result when its reply's body can't be read.
    async fn truncated_write_outcomes(status: u16) -> [AppResult<()>; 4] {
        use serde_json::{json, Value};
        let creds = BbCredentials {
            email: "fixture@example.test".into(),
            token: "fixture".into(),
        };
        let payload = json!({ "content": { "raw": "x" } });
        let (url, server) = truncated_reply_server(status);
        let posted = bb_post_json::<Value>(&creds, &url, &payload, "comment")
            .await
            .map(drop);
        server.join().unwrap();
        let (url, server) = truncated_reply_server(status);
        let put = bb_put_json::<Value>(&creds, &url, &payload, "comment")
            .await
            .map(drop);
        server.join().unwrap();
        let (url, server) = truncated_reply_server(status);
        let empty = bb_post_empty(&creds, &url).await;
        server.join().unwrap();
        let (url, server) = truncated_reply_server(status);
        let deleted = bb_delete(&creds, &url).await;
        server.join().unwrap();
        [posted, put, empty, deleted]
    }

    /// A 2xx whose body can't be read: a create is the may-already-exist hedge, an edit the
    /// may-be-saved sentence, and a write that discards its reply succeeds.
    #[tokio::test]
    async fn an_accepted_write_with_an_unreadable_reply_is_never_a_transport_error() {
        let [posted, put, empty, deleted] = truncated_write_outcomes(201).await;
        let hedge = crate::forge::created_reply_unreadable(
            crate::forge::model::Provider::Bitbucket,
            "comment",
            false,
        )
        .to_string();
        match posted {
            Err(AppError::Bitbucket(m)) => assert_eq!(m, hedge),
            other => panic!("{other:?}"),
        }
        match put {
            Err(AppError::Bitbucket(m)) => assert_eq!(
                m,
                "Bitbucket accepted the request but its reply couldn't be read, so the change may already be saved. Check before trying again."
            ),
            other => panic!("{other:?}"),
        }
        assert!(empty.is_ok(), "{empty:?}");
        assert!(deleted.is_ok(), "{deleted:?}");
        let [_, put, empty, deleted] = truncated_write_outcomes(200).await;
        assert!(matches!(put, Err(AppError::Bitbucket(_))), "{put:?}");
        assert!(empty.is_ok(), "{empty:?}");
        assert!(deleted.is_ok(), "{deleted:?}");
    }

    /// `bb_get_json_bytes` classifies by reqwest's error kind: a reset mid-body and a failed
    /// send are `Transport`, a body that just ends early is `Other`. The fixture client
    /// ignores proxy settings and every wait is bounded, so a broken setup fails, never hangs.
    #[tokio::test]
    async fn bb_get_json_bytes_splits_transport_from_other_failures() {
        const BOUND: Duration = Duration::from_secs(10);
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let creds = BbCredentials {
            email: "fixture".into(),
            token: "fixture".into(),
        };
        let url_of = |req: reqwest::RequestBuilder| req.build().unwrap().url().to_string();
        let read = |url: String| {
            let (client, creds) = (&client, &creds);
            async move {
                tokio::time::timeout(
                    BOUND,
                    bb_get_json_bytes_with(client, creds, &url, BbOpKind::Read),
                )
                .await
                .expect("the read hung")
            }
        };

        let (req, body_started, server) = incomplete_body_request(false, true, false).await;
        let reset = BODY_READ_STARTED
            .scope(
                std::cell::RefCell::new(Some(body_started)),
                read(url_of(req)),
            )
            .await;
        tokio::time::timeout(BOUND, server)
            .await
            .expect("the server hung")
            .unwrap();
        match reset {
            Err(BbGetFailure::Transport(AppError::Bitbucket(m))) => {
                assert!(m.contains("could not read Bitbucket response"), "{m}")
            }
            other => panic!("reset mid-body: {other:?}"),
        }

        let (req, _body_started, server) = incomplete_body_request(false, false, false).await;
        let early = read(url_of(req)).await;
        tokio::time::timeout(BOUND, server)
            .await
            .expect("the server hung")
            .unwrap();
        assert!(
            matches!(early, Err(BbGetFailure::Other(_))),
            "early close: {early:?}"
        );

        // Port zero cannot be claimed by another listener between setup and connect.
        let started = std::time::Instant::now();
        let refused = read("http://127.0.0.1:0/fixture".into()).await;
        assert!(
            matches!(
                refused,
                Err(BbGetFailure::Transport(AppError::Bitbucket(_)))
            ),
            "refused: {refused:?}"
        );
        assert!(started.elapsed() < BOUND, "{:?}", started.elapsed());
    }

    /// A refused write's unreadable body keeps the body read's own error.
    #[tokio::test]
    async fn a_refused_write_with_an_unreadable_reply_keeps_the_read_error() {
        for outcome in truncated_write_outcomes(500).await {
            match outcome {
                Err(AppError::Bitbucket(m)) => {
                    assert!(m.contains("could not read Bitbucket response"), "{m}");
                    assert!(!m.contains("accepted the request"), "{m}");
                    assert!(!m.contains("didn't answer"), "{m}");
                }
                other => panic!("{other:?}"),
            }
        }
    }

    #[test]
    fn bitbucket_unreadable_keeps_the_detail_on_its_own_line() {
        let detail = "could not parse Bitbucket response: boom";
        assert_eq!(
            bb_unreadable("the response", detail.into()).to_string(),
            "Couldn't read the response from Bitbucket.\ncould not parse Bitbucket response: boom"
        );
    }

    #[tokio::test]
    async fn bitbucket_body_read_timeout_carries_the_transport_marker() {
        let error = incomplete_body_error(true).await;
        let message = bb_body_read_error(error).to_string();
        assert!(message.ends_with(": request timed out"), "{message}");
    }

    #[tokio::test]
    // The synchronized RST was verified on Windows; other platforms are unprobed.
    #[cfg(windows)]
    async fn bitbucket_body_read_reset_carries_the_connect_marker() {
        let error = incomplete_body_error_mode(false, true).await;
        assert!(has_connection_reset(&error));
        let message = bb_body_read_error(error).to_string();
        assert!(message.ends_with(": connection failed"), "{message}");
        assert!(!message.contains("Couldn't read the response"), "{message}");
    }

    #[tokio::test]
    async fn bitbucket_other_body_read_errors_keep_the_unreadable_detail() {
        let error = incomplete_body_error(false).await;
        let expected = format!(
            "Couldn't read the response from Bitbucket.\ncould not read Bitbucket response: {error}"
        );
        assert_eq!(bb_body_read_error(error).to_string(), expected);
    }

    #[test]
    fn resolve_url_joins_relative_and_passes_absolute() {
        assert_eq!(
            resolve_url("workspaces").unwrap(),
            "https://api.bitbucket.org/2.0/workspaces"
        );
        // A leading slash on the relative path is tolerated (not doubled).
        assert_eq!(
            resolve_url("/repositories/ws").unwrap(),
            "https://api.bitbucket.org/2.0/repositories/ws"
        );
        // An absolute URL (a pagination `next`) is passed through untouched.
        let next = "https://api.bitbucket.org/2.0/repositories/ws?page=2";
        assert_eq!(resolve_url(next).unwrap(), next);
        let task = "https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/7/merge/task-status/fixture-task";
        assert_eq!(resolve_url(task).unwrap(), task);
    }

    #[test]
    fn resolve_url_refuses_absolute_urls_off_the_api_base() {
        for url in [
            "https://example.test/2.0/repositories/ws/repo",
            "http://api.bitbucket.org/2.0/repositories/ws/repo",
            "https://api.bitbucket.org:8443/2.0/repositories/ws/repo",
            "https://api.bitbucket.org.example.test/2.0/repositories/ws/repo",
            "https://api.bitbucket.org/repositories/ws/repo",
        ] {
            match resolve_url(url) {
                Err(AppError::Bitbucket(message)) => {
                    assert!(message.contains(BB_API_BASE));
                    assert!(!message.contains("example.test"));
                    assert!(!message.contains(url));
                }
                other => panic!("expected Bitbucket error, got {other:?}"),
            }
        }
    }

    #[test]
    fn resolve_url_checks_normalized_absolute_urls() {
        for url in [
            "https://api.bitbucket.org/2.0/../x",
            "https://api.bitbucket.org/2.0/%2e%2e/x",
            "https://api.bitbucket.org:invalid/2.0/workspaces",
        ] {
            match resolve_url(url) {
                Err(AppError::Bitbucket(message)) => {
                    assert!(message.contains(BB_API_BASE));
                    assert!(!message.contains(url));
                }
                other => panic!("expected Bitbucket error, got {other:?}"),
            }
        }
        assert_eq!(
            resolve_url("https://API.BITBUCKET.ORG:443/2.0/repositories/../workspaces").unwrap(),
            "https://api.bitbucket.org/2.0/workspaces"
        );
        assert_eq!(
            resolve_url("http://127.0.0.1:8080/a/../fixture").unwrap(),
            "http://127.0.0.1:8080/fixture"
        );
        assert_eq!(
            resolve_url("http://127.0.0.1:80/fixture").unwrap(),
            "http://127.0.0.1/fixture"
        );
    }

    #[test]
    fn resolve_url_roots_a_2_0_path_on_the_api_base() {
        assert_eq!(
            resolve_url("/2.0/repositories/ws/repo/pullrequests/7/merge/task-status/fixture-task")
                .unwrap(),
            "https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/7/merge/task-status/fixture-task"
        );
    }

    #[test]
    fn http_error_prefers_the_api_envelope_message() {
        let body = r#"{"type":"error","error":{"message":"Repository not found"}}"#;
        match http_error(404, body) {
            AppError::Bitbucket(m) => assert!(m.contains("Repository not found")),
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    #[test]
    fn http_error_uses_detail_over_message_when_present() {
        // The custom-pipeline-selector error drops the top-level "type" and carries the
        // useful text in error.detail (not error.message).
        let body = r#"{"error":{"message":"Bad request","detail":"Requested selector is not found in bitbucket-pipelines.yml.","data":{}}}"#;
        match http_error(400, body) {
            AppError::Bitbucket(m) => {
                assert!(m.contains("Requested selector is not found"));
                // The generic "Bad request" message is NOT what surfaces.
                assert!(!m.contains("Bad request"));
            }
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    #[test]
    fn http_error_typed_envelope_message_parses_exactly_as_before() {
        // Regression guard for the `detail`-over-`message` preference above: the typed
        // envelope (top-level "type" + error.message, no detail) still surfaces
        // `message` verbatim.
        let body = r#"{"type":"error","error":{"message":"Repository not found"}}"#;
        match http_error(404, body) {
            AppError::Bitbucket(m) => {
                assert!(m.contains("Repository not found"));
            }
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    #[test]
    fn http_error_falls_back_to_plain_text_body() {
        match http_error(500, "upstream boom") {
            AppError::Bitbucket(m) => {
                assert!(m.contains("500"));
                assert!(m.contains("upstream boom"));
            }
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    #[test]
    fn http_error_403_privilege_scopes_names_the_missing_scope() {
        let body = r#"{"type":"error","error":{"message":"Your credentials lack one or more required privilege scopes."}}"#;
        match http_error(403, body) {
            AppError::Bitbucket(m) => {
                assert!(m.contains("403"));
                assert!(m.to_lowercase().contains("scope"));
            }
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    #[test]
    fn http_error_other_403_falls_through_to_envelope_message() {
        // A 403 that is NOT a missing-scope error keeps the API's own message.
        let body =
            r#"{"type":"error","error":{"message":"You do not have access to this repository."}}"#;
        match http_error(403, body) {
            AppError::Bitbucket(m) => {
                assert!(m.contains("access to this repository"));
                assert!(!m.to_lowercase().contains("required write scope"));
            }
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }

    /// Canary for the frontend's transport markers: `error-summary.ts` matches these
    /// literals in Bitbucket and Jira errors (pinned by scripts/error-summary.test.mjs),
    /// so a reworded suffix here must change both sides together.
    #[test]
    fn transport_cause_literals_still_match_the_frontend_markers() {
        assert_eq!(TRANSPORT_TIMED_OUT, "request timed out");
        assert_eq!(TRANSPORT_CONNECT_FAILED, "connection failed");
    }

    #[tokio::test]
    async fn port_zero_fixture_is_a_connect_error_without_a_timeout() {
        let error = refused_connection_error().await;
        assert!(error.is_connect(), "{error:?}");
        assert!(!error.is_timeout(), "{error:?}");
    }

    #[tokio::test]
    async fn a_refused_connection_carries_the_connect_marker() {
        let error = refused_connection_error().await;
        let message = transport_failure_message("Bitbucket request failed", &error);
        assert!(
            message.starts_with("Bitbucket request failed: "),
            "{message}"
        );
        assert!(message.ends_with(": connection failed"), "{message}");
        // SYNTHETIC: a refused send supplies is_connect at the body-error seam.
        let message = bb_body_read_error(error).to_string();
        assert!(message.ends_with(": connection failed"), "{message}");
    }

    #[tokio::test]
    async fn a_request_past_its_deadline_carries_the_timeout_marker() {
        // Accepts the connection and never answers, so only the deadline ends it.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/fixture", listener.local_addr().unwrap());
        let client = Client::builder()
            .timeout(Duration::from_millis(200))
            .build()
            .unwrap();
        let error = client.get(url).send().await.unwrap_err();
        drop(listener);
        let message = transport_failure_message("Jira request failed", &error);
        assert!(message.ends_with(": request timed out"), "{message}");
        assert!(!message.contains(TRANSPORT_CONNECT_FAILED), "{message}");
    }

    /// A write sent and not answered is the hedge with the transport text on line 2; a read
    /// and a refused connection keep the plain transport error, and so does a marked write's
    /// body-read timeout. After a 2xx the caller answers by the status alone: success for a
    /// write that discards the reply, the write's own sentence for a create or an edit when
    /// its reply couldn't be read.
    #[tokio::test]
    async fn only_a_sent_write_that_timed_out_may_have_landed() {
        let unanswered = unanswered_send_error().await;
        assert!(sent_write_timed_out(&unanswered), "{unanswered:?}");
        let ctx = "Bitbucket request failed";
        let plain = transport_failure_message(ctx, &unanswered);
        let hedged = send_error(
            &unanswered,
            ctx,
            "Bitbucket",
            Some(LandedWrite::Changed),
            AppError::Bitbucket,
        );
        let AppError::WriteTimedOut(message) = &hedged else {
            panic!("{hedged:?}");
        };
        let (line1, line2) = message.split_once('\n').unwrap();
        assert_eq!(line1, "Bitbucket didn't answer in time, so your change may still have gone through. Check before trying again.");
        assert_eq!(line2, plain);
        assert!(line2.ends_with(": request timed out"), "{line2}");
        match send_error(&unanswered, ctx, "Bitbucket", None, AppError::Bitbucket) {
            AppError::Bitbucket(m) => assert_eq!(m, plain),
            other => panic!("{other:?}"),
        }
        let refused = refused_connection_error().await;
        assert!(!sent_write_timed_out(&refused));
        match send_error(
            &refused,
            ctx,
            "Bitbucket",
            Some(LandedWrite::Changed),
            AppError::Bitbucket,
        ) {
            AppError::Bitbucket(m) => assert!(m.ends_with(": connection failed"), "{m}"),
            other => panic!("{other:?}"),
        }
        // A marked write's body read runs after the send landed, so its timeout keeps the plain
        // transport text and kind `bitbucket`; the status decides what the caller makes of it.
        let (status, _, body) = incomplete_written_split(true, false).await;
        assert_eq!(status, 200);
        let m = match body {
            Err(AppError::Bitbucket(m)) => m,
            other => panic!("{other:?}"),
        };
        assert!(m.ends_with(": request timed out"), "{m}");
        let timed_out = || Err(AppError::Bitbucket(m.clone()));
        assert_eq!(bb_write_answer(status, timed_out()).unwrap(), None);
        match bb_write_answer(500, timed_out()) {
            Err(AppError::Bitbucket(kept)) => assert_eq!(kept, m),
            other => panic!("{other:?}"),
        }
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

    /// The rule is written once; deleting its connect arm must flip the pin. No inert fixture
    /// yields a connect TIMEOUT, so that arm is pinned by source only.
    #[test]
    fn the_sent_write_rule_excludes_a_connect_timeout() {
        let scan = Scan::of_fn(
            "forge/http.rs",
            include_str!("http.rs"),
            "sent_write_timed_out",
        );
        let holds = |s: &Scan| {
            s.nodes()
                .iter()
                .any(|n| n.is("e.is_timeout() && !e.is_connect()"))
        };
        let label = scan.label();
        assert!(holds(&scan), "{label}: no rule excluding a connect timeout");
        let body = open_text(&scan);
        let connect_dropped = body.replace(" && !e.is_connect()", "");
        assert_ne!(connect_dropped, body, "{label}: the connect arm");
        let dropped = Scan::body(label, &connect_dropped);
        assert!(
            !holds(&dropped),
            "{label}: a rule without its connect arm must flip"
        );
        // The rule spelled in a string literal is no rule.
        let decoy = appended(
            label,
            &connect_dropped,
            "let _ = \"e.is_timeout() && !e.is_connect()\"",
        );
        assert!(
            !holds(&Scan::body(label, &decoy)),
            "{label}: a literal rule must not hold"
        );
        // The rule is one whole node: an operand that goes on past it makes another rule.
        let longer = body.replacen("!e.is_connect()", "!e.is_connect().not()", 1);
        assert_ne!(longer, body, "{label}: a longer operand");
        assert!(
            !holds(&Scan::body(label, &longer)),
            "{label}: a longer operand must flip"
        );
        let src = include_str!("http.rs").replace("\r\n", "\n");
        let rule = src.split("\nmod tests {").next().unwrap();
        assert_eq!(rule.matches("is_timeout() && !").count(), 1);
    }

    /// A non-GET send through the split helper is a write; a GET is not.
    #[test]
    fn the_split_helper_marks_every_non_get_as_a_write() {
        /// `check` holds on the open text of `scan` edited to `mutant` no longer, and names
        /// `clause`.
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
        let scan = Scan::of_fn(
            "forge/http.rs",
            include_str!("http.rs"),
            "bb_send_request_split",
        );
        let marks = |s: &Scan| -> Result<(), String> {
            // `landed` itself holds the non-GET marker.
            // Parentheses around the comparison are seen through.
            let marked = s.nodes().kind(Kind::Local).iter().any(|l| {
                l.pat().as_deref() == Some("landed")
                    && l.expr().is_some_and(|e| {
                        e.name() == "then_some"
                            && e.args_are(&["LandedWrite::Changed"])
                            && e.receiver()
                                .is_some_and(|r| r.is("method != reqwest::Method::GET"))
                    })
            });
            if !marked {
                return Err("non-GET marks a write".into());
            }
            let passed = s
                .calls("bb_send_split")
                .iter()
                .any(|c| c.args_are(&["req", "\"Bitbucket request failed\"", "landed"]));
            if !passed {
                return Err("passes it on".into());
            }
            Ok(())
        };
        if let Err(clause) = marks(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        const MARKER: &str =
            "let landed = (method != reqwest::Method::GET).then_some(LandedWrite::Changed);";
        const IF_LET: &str =
            "if let landed = (method != reqwest::Method::GET).then_some(LandedWrite::Changed) {}";
        for (what, from, to, clause) in [
            ("an unmarked send", ", landed)", ", None)", "passes it on"),
            (
                "a GET marked as a write",
                "!= reqwest::Method::GET",
                "== reqwest::Method::GET",
                "non-GET marks a write",
            ),
            (
                "another landed write",
                "then_some(LandedWrite::Changed)",
                "then_some(LandedWrite::Posted)",
                "non-GET marks a write",
            ),
            (
                "another marking method",
                ".then_some(LandedWrite::Changed)",
                ".then(LandedWrite::Changed)",
                "non-GET marks a write",
            ),
            (
                "the marker bound to another name",
                "let landed = (method",
                "let landed = None;\n    let marked = (method",
                "non-GET marks a write",
            ),
            (
                "the marker in an `if let`",
                MARKER,
                IF_LET,
                "non-GET marks a write",
            ),
        ] {
            flips(&marks, &scan, &body.replacen(from, to, 1), what, clause);
        }
        // The marker and the send spelled in a string literal mark and pass nothing.
        let decoy = r##"let _ = r#"let landed = (method != reqwest::Method::GET).then_some(LandedWrite::Changed); bb_send_split(req, "Bitbucket request failed", landed)"#"##;
        let renamed = body.replacen("bb_send_split(", "other_split(", 1);
        flips(
            &marks,
            &scan,
            &appended(label, &renamed, decoy),
            "a literal send",
            "passes it on",
        );
        let rebound = body.replacen("let landed = (method", "let other = (method", 1);
        flips(
            &marks,
            &scan,
            &appended(label, &rebound, decoy),
            "a literal marker",
            "non-GET marks a write",
        );
        let decoyed = appended(label, &body, decoy);
        assert_eq!(
            marks(&Scan::body(label, &decoyed)),
            Ok(()),
            "{label}: a literal"
        );
    }

    #[test]
    fn http_error_special_cases_401_and_429() {
        match http_error(401, "") {
            AppError::Bitbucket(m) => assert!(m.contains("token") && m.contains("401")),
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
        match http_error(429, "") {
            AppError::Bitbucket(m) => assert!(m.to_lowercase().contains("rate limit")),
            other => panic!("expected Bitbucket error, got {other:?}"),
        }
    }
}
