//! Optional **container isolation** for write-capable agent sessions.
//!
//! By default a session runs the agent CLI full-auto on the host, confined only
//! by its throwaway git worktree (a soft boundary). With container isolation on,
//! the same CLI runs in an ephemeral `--rm` container. The kernel confines its writes on the host
//! to the worktree, its home and its npm cache (the user's skills are read-only), so full-auto is
//! safe.
//! The host still drives git (the worktree `.git` is a file-pointer that doesn't
//! resolve in-container), and treats the folder as untrusted input: that pointer is
//! mounted read-only, and `git::container_worktree` hardens each git call on the folder.
//!
//! Auth: each CLI's credentials file is COPIED into a per-session, per-agent home
//! mounted read-write at the CLI's dotdir (`host_creds`/`agent_dotdir`) — the
//! container authenticates with no API key, refreshes its own token, and never
//! sees the host's real config. Every turn starts with the home cleared of all but
//! the agent's conversation, so `--resume` works, and opencode's sign-in (`clean_start`,
//! `stays`), and a discard removes it. The image's opencode (2.x) keeps
//! sign-ins in its own database: a 2.x host's are exported and piped into the
//! container on the session's first turn, unless an earlier copied `auth.json`
//! could not be removed (it would stay the active sign-in). A 1.x host's `auth.json` is
//! copied each turn and imported when that database is created, and once into one that
//! 1.x made; a 2.x host's is copied only beside a stored 1.x conversation, and only when
//! it is newer than the home's. Without any of them it runs free models. Copilot has none
//! to mount (OS keychain) and authenticates from a `COPILOT_GITHUB_TOKEN` passed by env.
//!
//! Every agent runs host or container; only Codex's **MCP** support is
//! container-only (see `mcp.rs`). Details: docs/agent-sandbox-docker.md.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tokio::process::Command;
use tokio::sync::Notify;

use crate::agent::{resolve_named, run_capture, run_capture_parts, DETECT_TIMEOUT};
use crate::error::{AppError, AppResult};
use crate::fsops::{is_led_away, off_thread, refuse_linked_file, refuse_off_thread, LED_AWAY};

/// The managed image: a small Node base with the user-selected agent CLIs, run
/// as non-root `node` (the CLIs refuse full-bypass as root). One fixed tag,
/// rebuilt in place; the built config is stamped as the `gdconfig` LABEL.
pub const IMAGE: &str = "gitdesktop-agent:latest";
const BUILD_TIMEOUT: Duration = Duration::from_secs(600);

/// Tag prefix for a per-repo DERIVED image — the managed base plus the repo's
/// `.gitdesktop/agent.Dockerfile` extra layers. The tag body is a content hash so a
/// changed Dockerfile (or a rebuilt base) becomes a new tag = "rebuild needed".
const CUSTOM_IMAGE_PREFIX: &str = "gitdesktop-agent-custom";
/// A repo's custom Dockerfile MUST start with this so the derived image inherits the
/// hardened managed base (non-root `node`, ca-certs, the agent CLIs). Everything after is
/// arbitrary — gated by confirm-to-build, never auto-run.
const CUSTOM_DOCKERFILE_FROM: &str = "FROM gitdesktop-agent:latest";

/// A randomly named, exclusively created dir under the system temp dir (0o700 on
/// unix), removed when the guard drops — a guessable name in a shared temp dir can be
/// pre-created or swapped by another local user before we write into it.
pub(crate) fn private_temp_dir(prefix: &str) -> std::io::Result<tempfile::TempDir> {
    owner_only(prefix).tempdir()
}

/// [`private_temp_dir`] in a folder of the app's own, for one that a later run may have to
/// clear away: in the system's, a name and an age don't prove that a folder is ours.
pub(crate) fn private_temp_dir_in(
    parent: &Path,
    prefix: &str,
) -> std::io::Result<tempfile::TempDir> {
    owner_only(prefix).tempdir_in(parent)
}

fn owner_only(prefix: &str) -> tempfile::Builder<'_, 'static> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder
}

/// Writes `body` to a fresh, exclusively created `<prefix><random><suffix>` temp file
/// and keeps it: its consumer (an interpreter or a terminal) opens it by path after we
/// return, so the handle is closed first and deletion is the caller's job. Unix mode
/// is 0o600, or 0o700 when `executable`.
pub(crate) fn write_temp_script(
    prefix: &str,
    suffix: &str,
    body: &str,
    executable: bool,
) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix).suffix(suffix);
    #[cfg(unix)]
    {
        if executable {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = executable;
    let mut file = builder.tempfile()?;
    file.as_file_mut().write_all(body.as_bytes())?;
    file.into_temp_path().keep().map_err(|e| e.error)
}

/// Passes a launcher's spawn result through, removing the kept script it was handed
/// when the spawn failed: nothing will ever read it. A launched script stays.
#[cfg(any(windows, target_os = "macos", debug_assertions, test))]
pub(crate) fn discard_script_on_err<T, E>(
    path: &std::path::Path,
    spawned: Result<T, E>,
) -> Result<T, E> {
    if spawned.is_err() {
        let _ = std::fs::remove_file(path);
    }
    spawned
}

/// npm package for a **container-capable** agent. `None` for an agent we can't run
/// in the container. opencode is pinned to major 2 (`@opencode/cli`; `opencode-ai`
/// is still 1.x): npm resolves the newest 2.x, and a new major needs its own label token.
fn agent_npm_package(agent: &str) -> Option<&'static str> {
    match agent {
        "claude" => Some("@anthropic-ai/claude-code"),
        "codex" => Some("@openai/codex"),
        "opencode" => Some("@opencode/cli@2"),
        // Copilot authenticates from an env token, not a mounted creds file.
        "copilot" => Some("@github/copilot"),
        _ => None,
    }
}

/// The container dir an agent's seeded home mounts at — where it keeps its creds +
/// session store. opencode uses an XDG data dir, `~/.local/share/opencode`, not a
/// top-level dotdir; on 2.x its database there also holds the credentials.
fn agent_dotdir(agent: &str) -> &'static str {
    match agent {
        "codex" => "/home/node/.codex",
        "opencode" => "/home/node/.local/share/opencode",
        // Copilot keeps its conversations here (`session-state`, with an index in
        // `session-store.db`), so the dir mounts even though there are no creds to seed.
        "copilot" => "/home/node/.copilot",
        _ => "/home/node/.claude",
    }
}

/// The MCP config an in-container agent reads, as `(home-relative filename,
/// absolute container path)`. The per-session home mounts at `agent_dotdir`, so
/// writing `<home>/<filename>` lands the file at the returned path. The seeded
/// home is clean, so this file is the ONLY MCP source. `None` = unknown agent.
pub(crate) fn container_mcp_config(agent: &str) -> Option<(&'static str, String)> {
    let dotdir = agent_dotdir(agent);
    let filename = match agent {
        "claude" => "mcp.json",
        "codex" => "config.toml",
        "copilot" => "mcp-config.json",
        "opencode" => "opencode-mcp.json",
        _ => return None,
    };
    Some((filename, format!("{dotdir}/{filename}")))
}

/// Where the in-container CLI reads GLOBAL skills — Claude reads only
/// `~/.claude/skills` (the host junctions it to the canonical store), every other
/// agent reads the vendor-neutral `~/.agents/skills` directly.
fn skills_target(agent: &str) -> &'static str {
    match agent {
        "claude" => "/home/node/.claude/skills",
        _ => "/home/node/.agents/skills",
    }
}

/// Digits-only Node major version (e.g. "24"), guarded so it can't inject into the
/// Dockerfile or the image label.
fn valid_node_version(v: &str) -> bool {
    !v.is_empty() && v.len() <= 3 && v.bytes().all(|b| b.is_ascii_digit())
}

/// The `gdconfig` label token for opencode: names the installed major, so an image
/// built with 1.x reads "rebuild needed" and fails the session gate.
const OPENCODE_IMAGE_TOKEN: &str = "opencode@2";

/// An agent's token in the `gdconfig` label. `@` never occurs in an agent name, so
/// the part before it is always the agent.
fn signature_token(agent: &str) -> &str {
    if agent == "opencode" {
        OPENCODE_IMAGE_TOKEN
    } else {
        agent
    }
}

/// A deterministic signature of the image config, stored as the `gdconfig` image
/// label — detect compares it to the current selection to decide "matches" vs
/// "rebuild needed". Providers are sorted + de-duped so order doesn't matter.
fn config_signature(node_version: &str, providers: &[String]) -> String {
    let mut p: Vec<&str> = providers.iter().map(|a| signature_token(a)).collect();
    p.sort_unstable();
    p.dedup();
    format!("node{node_version}-{}", p.join("-"))
}

/// Renders the Dockerfile for the chosen Node version + agent providers. Validates
/// inputs (digits-only version; every provider container-capable; ≥1 provider).
/// `node:<ver>-slim` lacks ca-certificates, so the agents' TLS to their APIs fails
/// ("no native root CA certificates found") — install them.
fn render_dockerfile(node_version: &str, providers: &[String]) -> AppResult<String> {
    if !valid_node_version(node_version) {
        return Err(AppError::InvalidArgument(format!(
            "invalid Node version: {node_version:?}"
        )));
    }
    let mut pkgs: Vec<&str> = Vec::new();
    let mut dirs: Vec<&str> = Vec::new();
    for a in providers {
        let pkg = agent_npm_package(a).ok_or_else(|| {
            AppError::InvalidArgument(format!("agent can't run in a container: {a:?}"))
        })?;
        pkgs.push(pkg);
        dirs.push(agent_dotdir(a));
    }
    pkgs.sort_unstable();
    pkgs.dedup();
    dirs.sort_unstable();
    dirs.dedup();
    if pkgs.is_empty() {
        return Err(AppError::InvalidArgument(
            "select at least one agent to install in the image".into(),
        ));
    }
    let pkgs = pkgs.join(" ");
    let dirs = dirs.join(" ");
    // `chown` the WHOLE home, not just `{dirs}`: opencode's dotdir is deep
    // (`~/.local/share/opencode`), so `mkdir -p` leaves `~/.local` root-owned and
    // `node` then can't create the sibling XDG dirs 2.x writes (`~/.config/opencode`,
    // `~/.local/state/opencode`, `~/.cache/opencode`; EACCES). Chowning /home/node
    // is a harmless superset for the shallow dotdirs.
    Ok(format!(
        "FROM node:{node_version}-slim\nRUN apt-get update \\\n && apt-get install -y --no-install-recommends ca-certificates \\\n && rm -rf /var/lib/apt/lists/* \\\n && npm install -g {pkgs} \\\n && mkdir -p {dirs} \\\n && chown -R node:node /home/node\nUSER node\nWORKDIR /workspace\n"
    ))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerStatus {
    /// "docker" | "podman", or null if neither is on PATH.
    pub runtime: Option<String>,
    /// The runtime is installed AND its daemon answers (`<rt> version` exit 0).
    pub ready: bool,
    /// The managed agent image has been built (any config).
    pub image_present: bool,
    /// The built image's `gdconfig` label matches the requested Node version +
    /// providers — `false` while `image_present` is true means "rebuild to apply".
    pub image_matches: bool,
    /// The built image has opencode but not the generation this build installs, so
    /// opencode sessions are refused until a rebuild. `false` when the label is unread.
    pub opencode_outdated: bool,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// The name of an agent's sign-in file, the same on the host and in a container home. An
/// allow-list: an agent it does not name gets no sign-in file (Copilot signs in from an
/// environment token, Antigravity from the operating system's keyring), so no agent is handed
/// Claude's.
fn sign_in_file(agent: &str) -> Option<&'static str> {
    match agent {
        "claude" => Some(".credentials.json"),
        "codex" | "opencode" => Some("auth.json"),
        _ => None,
    }
}

/// The host credentials file an agent's container home is seeded from, for the agents
/// [`sign_in_file`] names. opencode's is the 1.x `auth.json`, which the container's 2.x imports
/// when it creates its database, and once into one that 1.x made; a 2.x host may have none (its
/// sign-ins are exported).
fn host_creds(agent: &str) -> Option<PathBuf> {
    let name = sign_in_file(agent)?;
    let home = home_dir()?;
    let folder = match agent {
        "claude" => home.join(".claude"),
        "codex" => home.join(".codex"),
        "opencode" => home.join(".local").join("share").join("opencode"),
        _ => return None,
    };
    Some(folder.join(name))
}

/// Whether the agent CLI is logged in on the host (its creds file exists) — so a
/// container session can fail early with a clear "log in first" message instead
/// of a cryptic in-container auth error. For opencode it means only that a legacy
/// `auth.json` exists (the 1.x route); a 2.x host's sign-ins are read by the export.
pub(crate) fn host_logged_in(agent: &str) -> bool {
    host_creds(agent).is_some_and(|p| p.is_file())
}

/// The host's GLOBAL skills store (`~/.agents/skills`) to bind-mount read-only
/// into a container session. Without it a container sees only PROJECT skills
/// from the worktree, so a nudge to a global skill can't resolve.
pub(crate) fn global_skills_dir() -> Option<PathBuf> {
    home_dir()
        .map(|h| h.join(".agents").join("skills"))
        .filter(|p| p.is_dir())
}

/// Preference slots [`candidate_at`] can fill.
const RUNTIME_SLOTS: usize = 2;

/// How long a cached resolution is reused — by the runtime-candidate slots here, by
/// `agent.rs`'s per-kind CLI resolve cache, and by the settled-runtime memo, so tuning
/// it moves all three. It buys the one-shot callers (session discard, Test panel
/// mount, shell open) and a turn burst ONE resolution instead of one per call, which
/// matters because a binary only the login shell finds costs a spawn per resolution
/// on macOS/Linux. Matched to the sandbox status view's 15s recovery poll: a cached
/// MISS is what holds the "not installed" copy up, so a longer TTL would keep that
/// copy past the very tick meant to clear it once an engine is installed. An engine
/// only the login shell would find is held by the resolver's own miss instead, until
/// About > Re-check or a restart.
pub(crate) const CANDIDATE_TTL: Duration = Duration::from_secs(15);

type CandidateCache = [Option<(Instant, Option<(PathBuf, String)>)>; RUNTIME_SLOTS];

fn candidate_cache() -> &'static Mutex<CandidateCache> {
    static CACHE: OnceLock<Mutex<CandidateCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::array::from_fn(|_| None)))
}

/// Per-slot single-flight gate. Per SLOT, never one shared gate: the per-turn slot-0
/// path must not queue behind a slot-1 resolve, which can run to `DETECT_TIMEOUT`.
fn slot_lock(i: usize) -> &'static tokio::sync::Mutex<()> {
    static LOCKS: OnceLock<[tokio::sync::Mutex<()>; RUNTIME_SLOTS]> = OnceLock::new();
    &LOCKS.get_or_init(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())))[i]
}

/// Whether a cache entry stamped at `at` is still usable at `now`. Pure so the TTL
/// boundary is testable without waiting on a clock.
pub(crate) fn cache_entry_fresh(at: Instant, now: Instant, ttl: Duration) -> bool {
    now.saturating_duration_since(at) < ttl
}

/// The slot's still-fresh cached resolution. The nesting is meaningful: the outer
/// `None` is "cold or expired", the inner one is a cached "not installed". A poisoned
/// cache reads as cold, so resolution falls through rather than failing.
fn cached_slot(i: usize) -> Option<Option<(PathBuf, String)>> {
    let entry = {
        let guard = candidate_cache().lock().ok();
        guard.and_then(|c| c[i].clone())
    };
    let (at, value) = entry?;
    cache_entry_fresh(at, Instant::now(), CANDIDATE_TTL).then_some(value)
}

/// The installed runtime in preference slot `i` as `(binary, name)`, memoized for
/// [`CANDIDATE_TTL`]. Slots resolve INDEPENDENTLY: a turn's pick that settles on slot 0
/// never reaches slot 1, and [`clean_start`] waits only briefly for the other slot. A
/// cold slot resolves once no matter how many callers race it.
async fn candidate_at(i: usize) -> Option<(PathBuf, String)> {
    if i >= RUNTIME_SLOTS {
        return None;
    }
    if let Some(value) = cached_slot(i) {
        return value;
    }
    // Cold or expired: hold this slot's gate across the resolve and re-check, so N
    // racing callers spend one resolution rather than N login-shell spawns.
    let _flight = slot_lock(i).lock().await;
    if let Some(value) = cached_slot(i) {
        return value;
    }
    let resolved = resolve_slot(i).await;
    if let Ok(mut c) = candidate_cache().lock() {
        c[i] = Some((Instant::now(), resolved.clone()));
    }
    resolved
}

/// Empties every runtime slot (About > Re-check), so the next lookup resolves again. The
/// settled-runtime memo is kept: its expiry, never a refresh, re-prefers an engine.
pub(crate) fn forget_runtime_candidates() {
    if let Ok(mut c) = candidate_cache().lock() {
        c.fill(None);
    }
}

/// Held for its whole body by every test that seeds, reads or empties `candidate_cache`
/// or agent.rs's `resolve_cache`: a forget in one test would empty a slot another asserts
/// on.
#[cfg(test)]
pub(crate) static LOOKUP_MEMO_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Seeds runtime slot `i` as freshly resolved to `value`.
#[cfg(test)]
pub(crate) fn seed_runtime_candidate(i: usize, value: Option<(PathBuf, String)>) {
    candidate_cache().lock().unwrap()[i] = Some((Instant::now(), value));
}

/// Whether every runtime slot is empty, read raw: an expired entry still counts as held.
#[cfg(test)]
pub(crate) fn runtime_candidates_empty() -> bool {
    candidate_cache()
        .lock()
        .unwrap()
        .iter()
        .all(Option::is_none)
}

/// Resolves preference slot `i` for real: 0 is Docker on PATH, 1 is Podman on PATH,
/// else (Windows) Podman Desktop's install dir.
async fn resolve_slot(i: usize) -> Option<(PathBuf, String)> {
    match i {
        0 => resolve_named(&["docker"], None)
            .await
            .map(|bin| (bin, "docker".to_string())),
        1 => {
            let podman = resolve_named(&["podman"], None).await;
            // Windows: Podman Desktop installs here but isn't on PATH until the app
            // is relaunched after install — check the known location so a
            // just-installed Podman is found without a restart.
            #[cfg(windows)]
            let podman = podman.or_else(|| {
                let p = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
                    .join("Programs")
                    .join("Podman")
                    .join("podman.exe");
                p.is_file().then_some(p)
            });
            podman.map(|bin| (bin, "podman".to_string()))
        }
        _ => None,
    }
}

/// The engine's display name for user-facing copy. `resolve_slot` emits exactly
/// "docker"/"podman"; an unknown name deliberately reads as Docker, so a future slot
/// must be added here too rather than inheriting that default.
pub(crate) fn runtime_label(name: &str) -> &'static str {
    if name == "podman" {
        "Podman"
    } else {
        "Docker"
    }
}

/// The preferred installed runtime — the first filled slot, resolved no further.
pub(crate) async fn preferred_runtime() -> Option<(PathBuf, String)> {
    for i in 0..RUNTIME_SLOTS {
        if let Some(c) = candidate_at(i).await {
            return Some(c);
        }
    }
    None
}

type SettledMemo = Option<(Instant, (PathBuf, String))>;

/// The engine a turn-path fallback walk last settled on, with the stamp it settled at.
/// Set ONLY when the walk lands on [`RuntimePick::WithImage`], so a turn taking the
/// preferred engine stays byte-identical (one `image inspect`); a config whose preferred
/// engine is stopped then pays that doomed double-probe once per [`CANDIDATE_TTL`] window
/// instead of every turn, and expiry — never a refresh — re-prefers a recovered engine.
fn settled_runtime_memo() -> &'static Mutex<SettledMemo> {
    static MEMO: OnceLock<Mutex<SettledMemo>> = OnceLock::new();
    MEMO.get_or_init(|| Mutex::new(None))
}

/// The memoized settled engine while it is still fresh. A poisoned memo reads as absent,
/// so the caller falls through to the full walk rather than failing.
pub(crate) fn settled_runtime() -> Option<(PathBuf, String)> {
    let (at, engine) = {
        let guard = settled_runtime_memo().lock().ok();
        guard.and_then(|m| m.clone())
    }?;
    cache_entry_fresh(at, Instant::now(), CANDIDATE_TTL).then_some(engine)
}

/// Records the engine a fallback walk settled on. The stamp is taken here and never
/// refreshed on a later confirm — its expiry IS the recheck of the preferred engine.
pub(crate) fn remember_settled_runtime(bin: &Path, name: &str) {
    if let Ok(mut m) = settled_runtime_memo().lock() {
        *m = Some((Instant::now(), (bin.to_path_buf(), name.to_string())));
    }
}

/// Drops the memo wherever image presence or container state changes under our control,
/// so the next turn re-walks instead of confirming a pick that may no longer hold.
pub(crate) fn forget_settled_runtime() {
    if let Ok(mut m) = settled_runtime_memo().lock() {
        *m = None;
    }
}

/// Every installed runtime in preference order, for operations that must act on ALL
/// of them. A cold slot costs a real resolve (see [`candidate_at`]), so callers that
/// only need one runtime take [`pick_runtime`] or [`preferred_runtime`] instead.
pub(crate) async fn runtime_candidates() -> Vec<(PathBuf, String)> {
    let mut out: Vec<(PathBuf, String)> = Vec::new();
    for i in 0..RUNTIME_SLOTS {
        if let Some(c) = candidate_at(i).await {
            out.push(c);
        }
    }
    out
}

/// True when `<rt> version` exits 0 (engine reachable, not just the client).
pub(crate) async fn runtime_ready(bin: &Path) -> bool {
    matches!(
        run_capture(bin, &["version"], DETECT_TIMEOUT).await,
        Ok((0, _))
    )
}

pub(crate) async fn image_present(bin: &Path) -> bool {
    matches!(
        run_capture(bin, &["image", "inspect", IMAGE], DETECT_TIMEOUT).await,
        Ok((0, _))
    )
}

/// What a container operation that RUNS something should use.
#[derive(Debug, Clone)]
pub(crate) enum RuntimePick {
    /// Ready engine that has the managed image built.
    WithImage(PathBuf, String),
    /// Ready engine, but no candidate's engine holds the image.
    ReadyNoImage(PathBuf, String),
    /// Something is installed but no engine answered.
    NotReady(PathBuf, String),
    Missing,
}

/// Where the preference policy landed, as an index into the candidate list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Choice {
    WithImage(usize),
    ReadyNoImage(usize),
    NotReady(usize),
    Missing,
}

/// The preference policy over probed candidate states `(ready, has_image)`, in
/// candidate order. Images are per-engine (Docker's store isn't Podman's), so a
/// ready engine holding the managed image outranks a merely-ready one; with none
/// ready the first INSTALLED candidate names the "start your engine" message.
fn choose(states: &[(bool, bool)]) -> Choice {
    let mut first_ready = None;
    for (i, &(ready, has_image)) in states.iter().enumerate() {
        if !ready {
            continue;
        }
        if has_image {
            return Choice::WithImage(i);
        }
        first_ready.get_or_insert(i);
    }
    match first_ready {
        Some(i) => Choice::ReadyNoImage(i),
        None if states.is_empty() => Choice::Missing,
        None => Choice::NotReady(0),
    }
}

/// One candidate's `(ready, has_image)` state. `image inspect` needs the daemon, so
/// only a ready engine gets the second probe.
async fn probe_runtime(bin: &Path) -> (bool, bool) {
    let ready = runtime_ready(bin).await;
    (ready, ready && image_present(bin).await)
}

/// Maps a settled [`Choice`] back onto the candidate it indexes.
fn verdict(mut candidates: Vec<(PathBuf, String)>, states: &[(bool, bool)]) -> RuntimePick {
    match choose(states) {
        Choice::WithImage(i) => {
            let (bin, name) = candidates.swap_remove(i);
            RuntimePick::WithImage(bin, name)
        }
        Choice::ReadyNoImage(i) => {
            let (bin, name) = candidates.swap_remove(i);
            RuntimePick::ReadyNoImage(bin, name)
        }
        Choice::NotReady(i) => {
            let (bin, name) = candidates.swap_remove(i);
            RuntimePick::NotReady(bin, name)
        }
        Choice::Missing => RuntimePick::Missing,
    }
}

/// The runtime a container operation should run on, per [`choose`]. Both the
/// candidate resolution and its probes are lazy, so a ready Docker holding the image
/// costs one `version` plus one `image inspect` and never looks for Podman. Sweeps
/// that remove containers by their stable names take [`runtime_candidates`] instead:
/// a container created under one engine must still be cleaned up when a different
/// engine is picked later.
pub(crate) async fn pick_runtime() -> RuntimePick {
    let mut candidates: Vec<(PathBuf, String)> = Vec::new();
    let mut states: Vec<(bool, bool)> = Vec::new();
    for i in 0..RUNTIME_SLOTS {
        let Some(candidate) = candidate_at(i).await else {
            continue;
        };
        states.push(probe_runtime(&candidate.0).await);
        candidates.push(candidate);
        // Nothing later can beat a ready engine that already holds the image.
        if matches!(choose(&states), Choice::WithImage(_)) {
            break;
        }
    }
    verdict(candidates, &states)
}

/// [`pick_runtime`] over an already-resolved candidate list, so a caller holding one
/// doesn't pay [`candidate_at`]'s resolution a second time.
pub(crate) async fn pick_from(known: Vec<(PathBuf, String)>) -> RuntimePick {
    let mut candidates: Vec<(PathBuf, String)> = Vec::with_capacity(known.len());
    let mut states: Vec<(bool, bool)> = Vec::with_capacity(known.len());
    for candidate in known {
        states.push(probe_runtime(&candidate.0).await);
        candidates.push(candidate);
        if matches!(choose(&states), Choice::WithImage(_)) {
            break;
        }
    }
    verdict(candidates, &states)
}

/// The runtime to build an image on: the engine already holding the managed image
/// when there is one, so a rebuild lands where the image lives.
async fn runtime_for_build() -> AppResult<PathBuf> {
    match pick_runtime().await {
        RuntimePick::WithImage(bin, _) | RuntimePick::ReadyNoImage(bin, _) => Ok(bin),
        RuntimePick::NotReady(_, name) => Err(AppError::Command(format!(
            "{} is installed but its engine isn't running. Start it, then try again.",
            runtime_label(&name)
        ))),
        RuntimePick::Missing => Err(AppError::Command(
            "Docker or Podman is not installed.".into(),
        )),
    }
}

/// Reads the built image's `gdconfig` label (`None` if the image/label is absent).
async fn image_config_label(bin: &Path) -> Option<String> {
    match run_capture(
        bin,
        &[
            "image",
            "inspect",
            "--format",
            "{{index .Config.Labels \"gdconfig\"}}",
            IMAGE,
        ],
        DETECT_TIMEOUT,
    )
    .await
    {
        Ok((0, out)) => Some(out.trim().to_string()),
        _ => None,
    }
}

/// Whether a `gdconfig` label token names `agent`: the token itself, or its part
/// before the first `@` (the generation-tagged form, e.g. `opencode@2`).
fn token_names_agent(token: &str, agent: &str) -> bool {
    token == agent || token.split('@').next() == Some(agent)
}

/// Whether a `gdconfig` label lists `agent`. An empty label (an image built before
/// labels existed) reads as "has it": don't block, the run will tell.
fn label_has_agent(sig: &str, agent: &str) -> bool {
    sig.is_empty() || sig.split('-').any(|t| token_names_agent(t, agent))
}

/// Whether the built image includes `agent` (per its `gdconfig` label) — lets a
/// container session fail clearly if the user left that agent out of the image. An
/// unreadable label is also treated as "has it".
pub(crate) async fn image_has_agent(bin: &Path, agent: &str) -> bool {
    match image_config_label(bin).await {
        Some(sig) => label_has_agent(&sig, agent),
        None => true,
    }
}

/// The opencode generation of the built image, as the session gate reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpencodeImage {
    /// The label carries [`OPENCODE_IMAGE_TOKEN`].
    Current,
    /// Any other label, an empty or unlabelled image included: its opencode, if
    /// any, predates the 2.x install.
    Outdated,
    /// The label couldn't be read. Never treated as `Current`.
    Unreadable,
}

/// Classifies a `gdconfig` label read (`None` = the read failed). Only the exact
/// token counts: a bare `opencode` is a 1.x image, `opencode@3` a future one.
fn opencode_image_state(label: Option<&str>) -> OpencodeImage {
    match label {
        None => OpencodeImage::Unreadable,
        Some(sig) if sig.split('-').any(|t| t == OPENCODE_IMAGE_TOKEN) => OpencodeImage::Current,
        Some(_) => OpencodeImage::Outdated,
    }
}

/// The session gate for an opencode container run: one `image inspect`. Read
/// through the same label and token as [`agent_container_detect`], so Settings and
/// the refusal agree. It reads the BASE image's label: a repository's derived image
/// (`.gitdesktop/agent.Dockerfile`) can replace the opencode binary after it passed.
pub(crate) async fn image_opencode_state(bin: &Path) -> OpencodeImage {
    opencode_image_state(image_config_label(bin).await.as_deref())
}

/// Whether Settings should say the image's opencode needs a rebuild: the image is
/// present, its label was read, names opencode, and isn't the current generation.
fn opencode_outdated_from(image_present: bool, label: Option<&str>) -> bool {
    let Some(sig) = label.filter(|_| image_present) else {
        return false;
    };
    sig.split('-')
        .any(|t| t.split('@').next() == Some("opencode"))
        && opencode_image_state(label) != OpencodeImage::Current
}

/// Reports whether container isolation is usable on this machine and whether the
/// agent image still needs building. Drives the Settings affordance.
#[tauri::command]
pub async fn agent_container_detect(
    node_version: String,
    providers: Vec<String>,
) -> AppResult<ContainerStatus> {
    let (bin, name, ready, image_present) = match pick_runtime().await {
        RuntimePick::WithImage(bin, name) => (bin, name, true, true),
        RuntimePick::ReadyNoImage(bin, name) => (bin, name, true, false),
        RuntimePick::NotReady(bin, name) => (bin, name, false, false),
        RuntimePick::Missing => {
            return Ok(ContainerStatus {
                runtime: None,
                ready: false,
                image_present: false,
                image_matches: false,
                opencode_outdated: false,
            });
        }
    };
    let label = if image_present {
        image_config_label(&bin).await
    } else {
        None
    };
    let image_matches = image_present
        && label.as_deref() == Some(config_signature(&node_version, &providers).as_str());
    let opencode_outdated = opencode_outdated_from(image_present, label.as_deref());
    Ok(ContainerStatus {
        runtime: Some(name),
        ready,
        image_present,
        image_matches,
        opencode_outdated,
    })
}

/// Builds the managed agent image (`<rt> build -t IMAGE <ctx>` from a tiny temp
/// context dir). Idempotent + cached by the engine; a few minutes on first run.
#[tauri::command]
pub async fn agent_container_prepare(
    node_version: String,
    providers: Vec<String>,
    force: bool,
) -> AppResult<()> {
    let bin = runtime_for_build().await?;

    // Render + validate the Dockerfile for the selected Node version + providers,
    // and stamp the config as a label so detect can spot a stale image.
    let dockerfile = render_dockerfile(&node_version, &providers)?;
    let label = format!("gdconfig={}", config_signature(&node_version, &providers));

    // Write the Dockerfile into an empty temp context dir and build from it,
    // rather than piping it on stdin — `build -` reads stdin differently across
    // Docker and Podman, so a real (tiny) context dir is the portable form.
    let ctx = private_temp_dir("gd-agent-build-")?;
    std::fs::write(ctx.path().join("Dockerfile"), &dockerfile)?;
    let ctx_str = ctx.path().to_string_lossy().into_owned();

    let mut build_args: Vec<String> = vec![
        "build".into(),
        "-t".into(),
        IMAGE.into(),
        "--label".into(),
        label,
    ];
    // Rebuild ("update") pulls a fresh base + reinstalls the CLIs rather than
    // reusing cached layers, so newer CLI / Node releases are actually picked up.
    if force {
        build_args.push("--no-cache".into());
        build_args.push("--pull".into());
    }
    build_args.push(ctx_str);

    let result = run_build(&bin, &build_args).await;
    let _ = ctx.close(); // clean the context regardless
    result
}

/// Runs a `<rt> build …` with the build timeout, no console window on Windows,
/// and a tail of the build log on failure. Callers own their temp context dir.
async fn run_build(bin: &Path, build_args: &[String]) -> AppResult<()> {
    let mut cmd = Command::new(bin);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(build_args)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.kill_on_drop(true);
    let out = tokio::time::timeout(BUILD_TIMEOUT, cmd.output())
        .await
        .map_err(|_| AppError::Timeout(BUILD_TIMEOUT.as_secs()))?
        .map_err(AppError::Io)?;
    if !out.status.success() {
        let mut log = String::from_utf8_lossy(&out.stdout).into_owned();
        log.push_str(&String::from_utf8_lossy(&out.stderr));
        let tail: String = log
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(AppError::Command(format!(
            "Building the agent image failed:\n{tail}"
        )));
    }
    // A finished build changes which engine holds an image, so the settled pick a
    // turn would confirm is no longer trustworthy.
    forget_settled_runtime();
    Ok(())
}

// --- per-repo derived (custom) image -----------------------------------------
//
// A repo can layer extra tools onto the managed base via a committed
// `.gitdesktop/agent.Dockerfile` starting `FROM gitdesktop-agent:latest`. It is
// built into a per-repo image tagged by content hash, used by that repo's
// container sessions and Test shell. The build runs arbitrary commands from a
// possibly-untrusted repo, so it is ONLY ever user-initiated after review +
// confirm — never automatic. The tag's existence doubles as the "built" record.

/// The custom Dockerfile's path in its repository.
const CUSTOM_DOCKERFILE: &str = ".gitdesktop/agent.Dockerfile";
/// The most of it that is read.
const CUSTOM_DOCKERFILE_CAP: u64 = 1024 * 1024;

/// Reads a repo/worktree's custom agent Dockerfile. `Ok(None)`: nothing has its name, so the
/// repo uses the base image. `Err`: something has, and it can't be used. An agent can put
/// anything there, so what it is and where it lies is asked before it is opened.
fn read_custom_dockerfile(worktree_path: &str) -> std::io::Result<Option<String>> {
    use std::io::{Error, ErrorKind};
    let nothing = |e: &Error| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory);
    let file = Path::new(worktree_path).join(CUSTOM_DOCKERFILE);
    // A link of that name counts as something, whatever it leads to.
    if file.symlink_metadata().is_err_and(|e| nothing(&e)) {
        return Ok(None);
    }
    if is_led_away(worktree_path, Path::new(CUSTOM_DOCKERFILE))? {
        return Err(Error::other(LED_AWAY));
    }
    let read = || -> std::io::Result<String> {
        if !file.metadata()?.is_file() {
            return Err(Error::other("it isn't a plain file"));
        }
        let bytes = crate::hooks::read_if_regular(&file, Some(CUSTOM_DOCKERFILE_CAP))?
            .ok_or_else(|| Error::other("it's larger than 1 MB"))?;
        String::from_utf8(bytes).map_err(|_| Error::other("it isn't UTF-8 text"))
    };
    match read() {
        // It went in between.
        Err(e) if nothing(&e) => Ok(None),
        answer => answer.map(Some),
    }
}

/// [`read_custom_dockerfile`] on a blocking thread, its error as the sentence that is shown.
async fn custom_dockerfile(worktree_path: &str) -> Result<Option<String>, String> {
    let path = worktree_path.to_string();
    tokio::task::spawn_blocking(move || read_custom_dockerfile(&path))
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)))
        .map_err(|e| format!("Couldn't read {CUSTOM_DOCKERFILE}: {e}."))
}

/// The first non-blank, non-comment line of a Dockerfile — its `FROM`.
fn first_instruction(dockerfile: &str) -> Option<&str> {
    dockerfile
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
}

/// The name of a Docker **parser directive** (`syntax` / `escape`) in the leading
/// comment block. BuildKit processes these BEFORE any instruction, so
/// `# syntax=<image>` can fetch an arbitrary build frontend that ignores our
/// `FROM` boundary. Docker honours them only in the unbroken comment run at the
/// very top and only after a SINGLE `#`, so `##…` lines are ordinary comments.
fn leading_parser_directive(dockerfile: &str) -> Option<String> {
    for raw in dockerfile.lines() {
        let line = raw.trim();
        // A blank line or an instruction (no leading `#`) ends the directive block.
        let Some(rest) = line.strip_prefix('#') else {
            break;
        };
        // `##…` is an ordinary comment, not a directive.
        if rest.starts_with('#') {
            continue;
        }
        if let Some((name, _value)) = rest.trim().split_once('=') {
            let name = name.trim().to_ascii_lowercase();
            if name == "syntax" || name == "escape" {
                return Some(name);
            }
        }
    }
    None
}

/// Validates a repo's custom Dockerfile against the security contract, returning the
/// user-facing reason on failure: no build-altering parser directives (see
/// [`leading_parser_directive`]), and a first instruction of exactly
/// `FROM gitdesktop-agent:latest` (case-insensitive keyword, exact image) so the derived image
/// inherits the hardened managed base rather than an arbitrary one.
fn validate_custom_dockerfile(dockerfile: &str) -> Result<(), String> {
    if let Some(name) = leading_parser_directive(dockerfile) {
        return Err(format!(
            "Remove the `# {name}=` parser directive — BuildKit runs it before any instruction, so it can pull an arbitrary build frontend and bypass the managed base."
        ));
    }
    let valid_from = first_instruction(dockerfile).is_some_and(|line| {
        let mut toks = line.split_whitespace();
        matches!(toks.next(), Some(kw) if kw.eq_ignore_ascii_case("FROM"))
            && toks.next() == Some("gitdesktop-agent:latest")
            && toks.next().is_none()
    });
    if valid_from {
        Ok(())
    } else {
        Err(format!(
            "The first instruction must be `{CUSTOM_DOCKERFILE_FROM}` so the image builds on the managed base."
        ))
    }
}

/// Bool form of [`validate_custom_dockerfile`], for its test.
#[cfg(test)]
fn custom_dockerfile_valid(dockerfile: &str) -> bool {
    validate_custom_dockerfile(dockerfile).is_ok()
}

/// FNV-1a of the base image Id + the Dockerfile bytes → the derived image tag. A changed
/// Dockerfile OR a rebuilt base changes the hash (a new tag = rebuild needed).
/// Dependency-free, matching `test_container_name`; collision risk is negligible here.
fn derived_tag(base_image_id: &str, dockerfile: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in base_image_id
        .bytes()
        .chain(std::iter::once(0u8))
        .chain(dockerfile.bytes())
    {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{CUSTOM_IMAGE_PREFIX}:{hash:016x}")
}

/// The managed base image's content Id (`<rt> image inspect --format {{.Id}}`), or `None`
/// when the base isn't built (a derived image can't exist without it).
async fn base_image_id(bin: &Path) -> Option<String> {
    match run_capture(
        bin,
        &["image", "inspect", "--format", "{{.Id}}", IMAGE],
        DETECT_TIMEOUT,
    )
    .await
    {
        Ok((0, out)) if !out.trim().is_empty() => Some(out.trim().to_string()),
        _ => None,
    }
}

/// Whether an image with `tag` exists locally.
async fn image_exists(bin: &Path, tag: &str) -> bool {
    matches!(
        run_capture(bin, &["image", "inspect", tag], DETECT_TIMEOUT).await,
        Ok((0, _))
    )
}

/// The image a container session / Test shell should run for `worktree_path`: the repo's
/// per-repo derived image when it is valid AND built, else the managed base. Best-effort —
/// any missing piece falls back to the base so a session always launches. With the base comes
/// why the repo's Dockerfile can't be used, when it has one that can't.
pub(crate) async fn resolve_session_image(
    bin: &Path,
    worktree_path: &str,
) -> (String, Option<String>) {
    let base = |unusable| (IMAGE.to_string(), unusable);
    let dockerfile = match custom_dockerfile(worktree_path).await {
        Ok(Some(contents)) => contents,
        Ok(None) => return base(None),
        Err(reason) => return base(Some(reason)),
    };
    if let Err(reason) = validate_custom_dockerfile(&dockerfile) {
        return base(Some(reason));
    }
    if let Some(id) = base_image_id(bin).await {
        let tag = derived_tag(&id, &dockerfile);
        if image_exists(bin, &tag).await {
            return (tag, None);
        }
    }
    base(None)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImageStatus {
    /// "none" (no Dockerfile), "invalid" (one that can't be used), "needsBuild", or "built".
    pub state: &'static str,
    /// The Dockerfile's contents, for the review in Settings (present for every state
    /// except "none" and an "invalid" one that couldn't be read).
    pub dockerfile: Option<String>,
    /// A human explanation for the "invalid" state.
    pub error: Option<String>,
}

/// Reports the state of a repo's per-repo custom agent image (from its
/// `.gitdesktop/agent.Dockerfile`) for the Settings sandbox affordance. `none` when the
/// repo ships no custom Dockerfile — it uses the base image.
#[tauri::command]
pub async fn agent_custom_image_status(worktree_path: String) -> AppResult<CustomImageStatus> {
    let dockerfile = match custom_dockerfile(&worktree_path).await {
        Ok(Some(contents)) => contents,
        Ok(None) => {
            return Ok(CustomImageStatus {
                state: "none",
                dockerfile: None,
                error: None,
            });
        }
        Err(reason) => {
            return Ok(CustomImageStatus {
                state: "invalid",
                dockerfile: None,
                error: Some(reason),
            });
        }
    };
    if let Err(reason) = validate_custom_dockerfile(&dockerfile) {
        return Ok(CustomImageStatus {
            state: "invalid",
            dockerfile: Some(dockerfile),
            error: Some(reason),
        });
    }
    // Valid → is it built? Needs the runtime + the base image to compute the tag.
    let built = match pick_runtime().await {
        RuntimePick::WithImage(bin, _) => match base_image_id(&bin).await {
            Some(id) => image_exists(&bin, &derived_tag(&id, &dockerfile)).await,
            None => false,
        },
        // No ready engine holding the managed image to derive from (or nothing
        // answered, so it can't be confirmed) — report "needs build" either way.
        _ => false,
    };
    Ok(CustomImageStatus {
        state: if built { "built" } else { "needsBuild" },
        dockerfile: Some(dockerfile),
        error: None,
    })
}

/// Builds (or rebuilds with `force`) a repo's custom agent image from its
/// `.gitdesktop/agent.Dockerfile`, layered on the managed base. **User-initiated only** —
/// this runs the Dockerfile's arbitrary build-time commands, so the UI shows the file and
/// requires an explicit confirm before ever calling this (never automatic), the guard
/// against a cloned/untrusted repo.
#[tauri::command]
pub async fn agent_build_custom_image(
    worktree_path: String,
    expected_dockerfile: String,
    force: bool,
) -> AppResult<()> {
    let read = custom_dockerfile(&worktree_path).await;
    let Some(dockerfile) = read.map_err(AppError::Command)? else {
        return Err(AppError::InvalidArgument(
            "this repository has no .gitdesktop/agent.Dockerfile".into(),
        ));
    };
    // TOCTOU guard: build ONLY the exact bytes the user reviewed in the dialog. If the file
    // changed on disk since it was shown (e.g. a `git pull` in a terminal while the dialog was
    // open), refuse rather than silently building unreviewed content.
    if dockerfile != expected_dockerfile {
        return Err(AppError::InvalidArgument(
            "The Dockerfile changed since you reviewed it. Reopen the review to see the current contents, then build.".into(),
        ));
    }
    validate_custom_dockerfile(&dockerfile).map_err(AppError::InvalidArgument)?;
    let bin = runtime_for_build().await?;
    let id = base_image_id(&bin).await.ok_or_else(|| {
        AppError::Command(
            "Build the base agent image first (Settings → container isolation), then build the custom image."
                .into(),
        )
    })?;
    let tag = derived_tag(&id, &dockerfile);

    let ctx = private_temp_dir("gd-agent-custom-")?;
    std::fs::write(ctx.path().join("Dockerfile"), &dockerfile)?;
    let ctx_str = ctx.path().to_string_lossy().into_owned();

    // No `--pull`: the FROM is the LOCAL managed base, not a registry image (a pull would
    // fail). `--no-cache` on rebuild re-runs the RUN layers to pick up tool updates.
    let mut build_args: Vec<String> = vec![
        "build".into(),
        "-t".into(),
        tag,
        "--label".into(),
        "gdderived=1".into(),
    ];
    if force {
        build_args.push("--no-cache".into());
    }
    build_args.push(ctx_str);

    let result = run_build(&bin, &build_args).await;
    let _ = ctx.close();
    result
}

/// Writes a starter `.gitdesktop/agent.Dockerfile` into the repo for the user to edit +
/// commit (scaffold local, never auto-commit). Returns `false` without touching anything
/// if one already exists, reached through a link or not. Creates `.gitdesktop/` as needed.
#[tauri::command]
pub async fn agent_scaffold_custom_dockerfile(repo_path: String) -> AppResult<bool> {
    let dir = Path::new(&repo_path);
    if !dir.is_dir() {
        return Err(AppError::InvalidArgument(format!(
            "not a directory: {repo_path}"
        )));
    }
    let file = dir.join(CUSTOM_DOCKERFILE);
    if tokio::fs::try_exists(&file).await.unwrap_or(false) {
        return Ok(false);
    }
    refuse_off_thread(refuse_linked_file, &repo_path, CUSTOM_DOCKERFILE).await?;
    if let Some(parent) = file.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(&file, CUSTOM_DOCKERFILE_STARTER).await?;
    Ok(true)
}

/// The scaffolded starter — a valid, no-op derived Dockerfile (the example tool line is
/// commented out) that the user edits to add tools.
const CUSTOM_DOCKERFILE_STARTER: &str = concat!(
    "# Custom agent container image for this repository.\n",
    "#\n",
    "# GitDesktop builds this into a per-repo image layered on its managed agent base, and runs\n",
    "# containerized agent sessions (and the Test shell) for this repo inside it. It MUST start\n",
    "# with `FROM gitdesktop-agent:latest`. Everything below is yours to add — but note the\n",
    "# image is only ever (re)built after you review it and confirm, so a build runs your\n",
    "# commands. Switch to `USER root` to install system packages, then back to `USER node`.\n",
    "#\n",
    "# Example: add Playwright + Chromium for browser tests.\n",
    "FROM gitdesktop-agent:latest\n",
    "USER root\n",
    "# RUN npx -y playwright@latest install --with-deps chromium\n",
    "USER node\n",
);

// --- per-session claude-home (mounted, holds creds + transcript) -------------

fn agent_home_root(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
        .join("agent-home"))
}

/// A conversation's own npm cache, mounted at `~/.npm`, so an `npx` MCP server downloads once
/// in it rather than every turn. It goes with the conversation's folder. `None` when it can't
/// be made in real folders of the conversation's own, or when a cut-off install can't be moved
/// out of it: the session still runs, and npm uses the container's own folder. Call it after a
/// leftover container was told to go: it may delete the conversation's `npx` installs.
pub(crate) async fn npm_cache_dir(app: &AppHandle, session_id: &str) -> Option<PathBuf> {
    npm_cache_in(&agent_home_root(app).ok()?, session_id).await
}

/// Makes the cache in `homes`, gives its owner back the rights an agent can take away, and
/// drops its installs when the end of a turn cut one off. `None` when those can't be dropped:
/// mounted, the broken install would run. `None` too when a folder can't be made or is a link.
async fn npm_cache_in(homes: &Path, session_id: &str) -> Option<PathBuf> {
    crate::sessions::validate_id(session_id).ok()?;
    let home = homes.join(session_id);
    let dir = home.join("npm");
    for folder in [&home, &dir] {
        std::fs::create_dir_all(folder).ok()?;
        // Through a link, all that follows would happen in another folder.
        if !look(folder).ok()??.is_dir() {
            return None;
        }
    }
    crate::fsops::own_again(&dir);
    drop_cut_off_installs(&dir).await.then_some(dir)
}

/// Deletes `cache`'s `npx` installs when one of them was cut off: `npx` takes a half-written one
/// for whole and starts it. Finished downloads stay for the next install. The folder is moved out
/// of the mount first, so the removal goes only by names no container can change.
/// Answers whether the cache can be used: not when a cut-off install couldn't be moved, or when
/// the pass panicked. A leftover beside the cache that can't be deleted matters only when an
/// install has to be moved there.
async fn drop_cut_off_installs(cache: &Path) -> bool {
    let installs = cache.join("_npx");
    let aside = cache.with_file_name("npx-cut-off");
    let pass = move || {
        // What a removal that was stopped left.
        let _ = crate::fsops::remove_entry(&aside);
        // A folder closed to its owner can't be listed or moved.
        crate::fsops::own_again(&installs);
        if !holds_cut_off_install(&installs) {
            return true;
        }
        let moved = std::fs::rename(&installs, &aside).is_ok();
        if moved {
            let _ = crate::fsops::remove_entry(&aside);
        }
        moved
    };
    tokio::task::spawn_blocking(pass).await.unwrap_or(false)
}

/// Whether a real folder in the real folder `installs` holds an install that was cut off. What
/// can't be told counts as cut off, at every level, and no link is followed.
fn holds_cut_off_install(installs: &Path) -> bool {
    let holds = || -> std::io::Result<bool> {
        if !look(installs)?.is_some_and(|at| at.is_dir()) {
            return Ok(false);
        }
        for entry in std::fs::read_dir(installs)? {
            let install = entry?.path();
            if look(&install)?.is_some_and(|at| at.is_dir()) && is_cut_off(&install)? {
                return Ok(true);
            }
        }
        Ok(false)
    };
    holds().unwrap_or(true)
}

/// Whether the install in the folder `install` was cut off: always when npm's lock is there.
/// With neither the lock nor `node_modules` there is no install: `npx` makes the folder before it
/// decides whether to install. A finished one has npm's record. Its `package.json` can be missing,
/// since npm 10 may finish without one, but not empty: npm 11 can be stopped while it writes it,
/// and then fails on it for good.
fn is_cut_off(install: &Path) -> std::io::Result<bool> {
    if look(&install.join(NPX_LOCK))?.is_some() {
        return Ok(true);
    }
    let modules = install.join("node_modules");
    let Some(there) = look(&modules)? else {
        return Ok(false);
    };
    // Nothing is looked up beneath a link.
    if !there.is_dir() {
        return Ok(true);
    }
    let has_record = look(&modules.join(NPM_RECORD))?.is_some_and(|at| at.is_file());
    let package = look(&install.join("package.json"))?;
    let is_whole = package.is_none_or(|at| at.is_file() && at.len() > 0);
    Ok(!has_record || !is_whole)
}

/// What is at `path`, a link as a link. `None` only when nothing is there: any other failure
/// stays an error.
fn look(path: &Path) -> std::io::Result<Option<std::fs::Metadata>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        there => there.map(Some),
    }
}

/// npm's own record of an install, in the install's `node_modules`. npm 10 and 11 write it
/// whatever the project's `.npmrc` says about lock files, and npm 11 writes the install's
/// `package.json` once more after it.
const NPM_RECORD: &str = ".package-lock.json";

/// npm 11's own lock in an install's folder, held while `npx` looks at the install or makes it.
/// Only a hard stop leaves it, and the next `npx` waits until it is a minute old.
const NPX_LOCK: &str = "concurrency.lock";

/// Deletes the npm cache folder that containers no longer mount. Best-effort: an older GitDesktop
/// that runs beside this one mounts that folder and makes it again.
pub(crate) async fn forget_shared_npm_cache(app: &AppHandle) {
    if let Ok(data) = app.path().app_data_dir() {
        forget_shared_npm_cache_in(&data).await;
    }
}

async fn forget_shared_npm_cache_in(data: &Path) {
    let _ = crate::fsops::remove_off_thread(&data.join("agent-npm-cache")).await;
}

/// `<app_data>/agent-home/<session>/<agent>` — mounted at the container's
/// `~/.claude` or `~/.codex`. Session ids are app-generated hex; validated upstream.
fn session_home(app: &AppHandle, session_id: &str, agent: &str) -> AppResult<PathBuf> {
    Ok(agent_home_root(app)?.join(session_id).join(agent))
}

/// Ensures the per-session agent-home exists, with its owner's rights put back where the system
/// allows it, and returns the path to mount, copying nothing into it. A home that still can't be
/// written fails the write that follows. An opencode turn calls it directly, since it copies only
/// where it doesn't export: a legacy `auth.json` beside an export would be imported first and
/// stay the active sign-in.
pub(crate) fn prepare_session_home(
    app: &AppHandle,
    session_id: &str,
    agent: &str,
) -> AppResult<PathBuf> {
    crate::sessions::validate_id(session_id)?; // no path traversal into the home root
    let home = session_home(app, session_id, agent)?;
    ready_home(&home, agent)?;
    Ok(home)
}

/// Makes `home`, gives its owner back the rights an agent can take away, and removes a
/// temporary file of the two files written there, should one be left.
fn ready_home(home: &Path, agent: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(home)?;
    crate::fsops::own_again(home);
    let tools = container_mcp_config(agent).map(|(name, _)| name);
    let ours: Vec<&str> = sign_in_file(agent).into_iter().chain(tools).collect();
    sweep_temporaries(home, &ours);
    Ok(())
}

/// Deletes the tools file `agent` got in `home`, which holds resolved secrets, and what a crash
/// left of one. The sign-in stays. Behind a linked home or conversation folder, which a start
/// refuses, any such file is the user's own.
pub(crate) fn forget_tools_file(home: &Path, agent: &str) {
    let Some((name, _)) = container_mcp_config(agent) else {
        return;
    };
    let mut folders = home.parent().into_iter().chain([home]);
    if folders.any(|folder| real_folder(folder).is_err()) {
        return;
    }
    crate::fsops::own_again(home);
    let _ = std::fs::remove_file(home.join(name));
    sweep_temporaries(home, &[name]);
}

/// Removes the temporary files of `files` in `home`, of any age. Only a start that was stopped
/// can still be writing one, since a close waits for it no longer than its time limit: nobody
/// needs that file, because such a start ends before its agent runs.
fn sweep_temporaries(home: &Path, files: &[&str]) {
    for entry in std::fs::read_dir(home).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let left = name.to_str().is_some_and(|name| {
            files
                .iter()
                .any(|file| crate::fsops::is_temp_name(name, file, "tmp"))
        });
        if left {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Ensures the per-session agent-home exists and (re-)seeds the host's current
/// credentials for `agent` into it, so the container authenticates with the
/// user's live subscription and a refreshed token each run. Returns the home path
/// to mount, and what [`copy_sign_in`] answered.
pub(crate) async fn seed_session_home(
    app: &AppHandle,
    session_id: &str,
    agent: &str,
) -> AppResult<(PathBuf, std::io::Result<bool>)> {
    let home = prepare_session_home(app, session_id, agent)?;
    let copied = copy_sign_in(&home, agent).await;
    Ok((home, copied))
}

/// Copies this computer's sign-in for `agent` into `home`. `Ok(false)` = there is none.
/// Claude reads `~/.claude/.credentials.json`; Codex `~/.codex/auth.json`.
pub(crate) async fn copy_sign_in(home: &Path, agent: &str) -> std::io::Result<bool> {
    match host_creds(agent) {
        Some(src) => copy_sign_in_from(&src, home).await,
        None => Ok(false),
    }
}

/// An older copy in `home` stays as it is unless the new one is whole. A link to a regular file
/// is followed and that file copied, and one whose target can't be reached is an error. Anything
/// else that is there but no regular file counts as none: a read of a pipe would wait for its
/// writer.
async fn copy_sign_in_from(src: &Path, home: &Path) -> std::io::Result<bool> {
    let Some(name) = src.file_name() else {
        return Ok(false);
    };
    let gone = |e| {
        let at = src.to_path_buf();
        off_thread(move || known_gone(&at, e))
    };
    let at = src.to_path_buf();
    match off_thread(move || std::fs::metadata(at)).await {
        Ok(there) if there.is_file() => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return gone(e).await,
        Err(e) => return Err(e),
    }
    let read = crate::fsops::while_held_open(|| {
        let at = src.to_path_buf();
        off_thread(move || std::fs::read(at))
    });
    let body = match read.await {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return gone(e).await,
        other => other?,
    };
    crate::fsops::write_owner_only(&home.join(name), &body).await?;
    Ok(true)
}

/// `Ok(false)` = no sign-in is at `src`, which a look answered with `not_found`. A link to a
/// target that can't be reached and a drive that is away answer the same, but they don't say
/// that the user signed out: they are errors, and so is a file that is back by now.
fn known_gone(src: &Path, not_found: std::io::Error) -> std::io::Result<bool> {
    let stands = |at: &&Path| {
        let look = at.symlink_metadata();
        !look.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    };
    let folder = src.ancestors().find(stands).filter(|at| *at != src);
    folder.ok_or(not_found)?.metadata().map(|_| false)
}

/// Removes from `home` the sign-in file [`copy_sign_in`] copies for `agent`, and
/// nothing else. A missing file, or an agent that seeds nothing, is not an error.
pub(crate) fn remove_seeded_creds(home: &Path, agent: &str) -> std::io::Result<()> {
    let Some(file) = seeded_creds(home, agent) else {
        return Ok(());
    };
    match std::fs::remove_file(file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Whether a plain sign-in file for `agent` is in `home`.
pub(crate) fn has_seeded_creds(home: &Path, agent: &str) -> bool {
    seeded_creds(home, agent)
        .and_then(|file| file.symlink_metadata().ok())
        .is_some_and(|there| there.is_file())
}

/// Whether this computer's sign-in file for `agent` changed after the one in `home`. True as well
/// where nothing tells, so that a copy is tried rather than left out.
pub(crate) fn host_sign_in_is_newer(home: &Path, agent: &str) -> bool {
    match (host_creds(agent), seeded_creds(home, agent)) {
        (Some(host), Some(at)) => is_newer(&host, &at),
        _ => true,
    }
}

/// `host` is read through a link, as the copy reads it. In the home, all but a plain file counts
/// as none. Equal times aren't newer: a copy an earlier version made on Windows or macOS can
/// carry its source's time.
fn is_newer(host: &Path, in_home: &Path) -> bool {
    let there = in_home.symlink_metadata().ok();
    let there = there.filter(|there| there.is_file());
    let of_home = there.and_then(|there| there.modified().ok());
    let of_host = host.metadata().and_then(|host| host.modified()).ok();
    match (of_host, of_home) {
        (Some(of_host), Some(of_home)) => of_host > of_home,
        _ => true,
    }
}

/// Where [`copy_sign_in`] puts the sign-in for `agent`. It doesn't rest on [`host_creds`], which
/// names nothing without a home folder in the environment: an older copy can be there all the same.
fn seeded_creds(home: &Path, agent: &str) -> Option<PathBuf> {
    Some(home.join(sign_in_file(agent)?))
}

/// Removes a session's folder, its agents' homes and its npm cache (on discard / kept-record
/// delete), and force-removes any lingering container. Best-effort.
pub(crate) async fn agent_sandbox_cleanup(app: AppHandle, session_id: String) -> AppResult<()> {
    // This deletes a directory by id, so reject any traversal before touching FS.
    crate::sessions::validate_id(&session_id)?;
    let home = agent_home_root(&app).map(|r| r.join(&session_id)).ok();
    // No change of rights here: until the containers are told to go, a running agent could
    // close its folders again.
    if let Some(dir) = home.clone() {
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(dir)).await;
    }
    // Drop the generated MCP config too (it may hold resolved secrets).
    crate::mcp::cleanup_host_config(&app, &session_id);
    // Sweep every installed runtime: the container names are stable, so a session
    // created under one engine must still be removed when another is preferred now.
    let names = session_containers(&session_id);
    // One `rm -f` per name, run together: Podman's answer to a missing name in a
    // multi-name `rm -f` is unmeasured, and one `DETECT_TIMEOUT` bounds each runtime.
    let argvs = names.each_ref().map(|name| ["rm", "-f", name.as_str()]);
    for (bin, _) in runtime_candidates().await {
        let [run, probe, auth] = argvs
            .each_ref()
            .map(|argv| Box::pin(run_capture(&bin, argv, DETECT_TIMEOUT)));
        let _ = tokio::join!(run, probe, auth);
    }
    // Again, now that the containers were told to go: files one of them held open, or a folder
    // closed to its owner, kept the first removal from finishing.
    if let Some(dir) = home.filter(|dir| dir.exists()) {
        let _ = crate::fsops::remove_off_thread(&dir).await;
    }
    // Container state just changed under us; drop the settled pick so the next turn
    // re-walks rather than confirming a stale one.
    forget_settled_runtime();
    Ok(())
}

// --- clean start -------------------------------------------------------------

/// An installed runtime, as [`runtime_candidates`] answers it.
type Engine = (PathBuf, String);

/// What a command of an engine answered, as [`run_capture_parts`] does.
type Answer = AppResult<(i32, String, String)>;

/// How long a start waits for the engines its turn doesn't run on: many people have a second
/// one installed and switched off.
const OTHER_ENGINES_WAIT: Duration = Duration::from_secs(5);

/// How long a start waits for a container to go: on a busy computer one that was writing took
/// up to 19.4 s (Docker 29.9.2, 2026-12-30). Only the last pause and look can run past it.
const CONTAINER_GONE_WAIT: Duration = Duration::from_secs(30);

/// Between two looks for a container that was told to go. A look itself takes about 0.5 s.
const CONTAINER_LOOK_PAUSE: Duration = Duration::from_millis(250);

/// How long a start waits for a file that another program holds open, such as a virus scanner.
const HELD_FILE_WAIT: Duration = Duration::from_secs(2);

/// Between two tries to clear a home that holds such a file.
const HELD_FILE_PAUSE: Duration = Duration::from_millis(100);

/// The engines that still have to answer that no container of a session is left, to a look that
/// is waited for: a detached one's empty answer doesn't count. Entered by any look that lists a
/// container, and by a removal after a run that wasn't answered with 0. The session's container
/// name and the engine's, with the engine's program.
#[derive(Clone, Default)]
struct Unsettled(Arc<Mutex<BTreeMap<(String, String), PathBuf>>>);

/// Kept for this run of the app, since the next turn can run on another engine.
static UNSETTLED: LazyLock<Unsettled> = LazyLock::new(Unsettled::default);

impl Unsettled {
    fn entries(&self) -> MutexGuard<'_, BTreeMap<(String, String), PathBuf>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn remember(&self, session: &str, (bin, engine): &Engine) {
        let key = (session.to_string(), engine.clone());
        self.entries().insert(key, bin.clone());
    }

    fn settle(&self, session: &str, engine: &str) {
        self.entries()
            .remove(&(session.to_string(), engine.to_string()));
    }

    /// Those of `session` but for `own`, the engine of its turn. One whose program is gone is
    /// forgotten.
    async fn others(&self, session: &str, own: &str) -> Vec<Engine> {
        let entries = self.entries().clone();
        let mut others = Vec::new();
        for ((of, engine), bin) in entries {
            if of != session || engine == own {
                continue;
            }
            let at = bin.clone();
            let gone = off_thread(move || Ok(program_is_gone(&at))).await;
            if gone.unwrap_or(false) {
                self.settle(session, &engine);
            } else {
                others.push((bin, engine));
            }
        }
        others
    }
}

/// A link without its target counts as gone, a program on a drive that is away doesn't.
fn program_is_gone(bin: &Path) -> bool {
    match bin.metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bin.is_symlink() || known_gone(bin, e).is_ok()
        }
        _ => false,
    }
}

/// A container of a session, for its removal once the client that ran it was killed or ended
/// without proof that the container did: neither stops it.
pub(crate) struct SessionContainer {
    engine: Engine,
    session_id: String,
    pub(crate) name: String,
}

impl SessionContainer {
    pub(crate) fn new(runtime: &Path, runtime_name: &str, session_id: &str, name: String) -> Self {
        Self {
            engine: (runtime.to_path_buf(), runtime_name.to_string()),
            session_id: session_id.to_string(),
            name,
        }
    }

    pub(crate) async fn remove_after_kill(&self) {
        self.remove_with(ask_engine, &UNSETTLED).await;
    }

    /// Without an answer of 0 the container can still run, and the session's next turn can be on
    /// another engine.
    async fn remove_with<Fut>(
        &self,
        ask: impl Fn(PathBuf, Vec<String>, Duration) -> Fut,
        unsettled: &Unsettled,
    ) where
        Fut: Future<Output = Answer>,
    {
        let args = ["rm", "-f", &self.name].map(String::from).to_vec();
        let answer = ask(self.engine.0.clone(), args, DETECT_TIMEOUT).await;
        if !matches!(answer, Ok((0, ..))) {
            unsettled.remember(&container_name(&self.session_id), &self.engine);
        }
    }
}

#[derive(Clone, Copy)]
struct EngineLimits {
    /// For one command.
    call: Duration,
    others: Duration,
    gone: Duration,
    pause: Duration,
}

/// Makes sure that no container of the session is left on any engine that answers, then clears
/// `agent`'s home of all but what [`stays`], or makes an empty one, so that every turn starts
/// from the same state. Call it under the session's container hold. `None` = the turn was
/// stopped.
pub(crate) async fn clean_start(
    app: &AppHandle,
    runtime: &Path,
    runtime_name: &str,
    session_id: &str,
    agent: &str,
    cancel: &Notify,
) -> AppResult<Option<()>> {
    crate::sessions::validate_id(session_id)?;
    let home = session_home(app, session_id, agent)?;
    let own = (runtime.to_path_buf(), runtime_name.to_string());
    let limits = EngineLimits {
        call: DETECT_TIMEOUT,
        others: OTHER_ENGINES_WAIT,
        gone: CONTAINER_GONE_WAIT,
        pause: CONTAINER_LOOK_PAUSE,
    };
    let names = session_containers(session_id);
    let installed = runtime_candidates();
    let Some(()) = nothing_runs(
        own, installed, names, ask_engine, limits, &UNSETTLED, cancel,
    )
    .await?
    else {
        return Ok(None);
    };
    clear_home(&home, agent, HELD_FILE_WAIT, cancel).await
}

async fn ask_engine(bin: PathBuf, args: Vec<String>, limit: Duration) -> Answer {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    run_capture_parts(&bin, &args, limit).await
}

/// Removes the containers called `names` and waits until no engine lists one. `own` runs the
/// turn, so it has to answer, and so does one in `unsettled` as long as its program is there;
/// another one of `installed` is passed over when its first look gets no answer in time. `None`
/// = `cancel` fired.
async fn nothing_runs<F, Fut>(
    own: Engine,
    installed: impl Future<Output = Vec<Engine>> + Send + 'static,
    names: [String; 3],
    ask: F,
    limits: EngineLimits,
    unsettled: &Unsettled,
    cancel: &Notify,
) -> AppResult<Option<()>>
where
    F: Fn(PathBuf, Vec<String>, Duration) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Answer> + Send + 'static,
{
    let session = names[0].as_str();
    let remembered_ones_answer = |engines: Vec<Engine>| {
        let (ask, names) = (&ask, &names);
        async move {
            let answers = engines.iter().map(|engine| {
                has_to_answer(ask, engine, names, limits, unsettled, not_checked_elsewhere)
            });
            let answers = crate::forge::futures_join_all(answers).await;
            answers.into_iter().collect::<AppResult<()>>()
        }
    };
    let on_every_engine = async {
        let remembered = unsettled.others(session, &own.1).await;
        // It only looks: a removal sent late could hit a later turn's container. It is never
        // aborted, so that a slow lookup still fills its cache for the next turn.
        let look_at_the_rest = {
            let asked = remembered.iter().chain([&own]);
            let asked: Vec<String> = asked.map(|engine| engine.1.clone()).collect();
            let (names, ask, unsettled) = (names.clone(), ask.clone(), unsettled.clone());
            tokio::spawn(async move {
                let mut found = Vec::new();
                for engine in installed.await {
                    if !asked.contains(&engine.1) {
                        let limit = limits.call;
                        let listed = listed_on(&ask, &engine, &names, limit, &unsettled).await;
                        found.extend(listed.map(|listed| (engine, listed)));
                    }
                }
                found
            })
        };
        let on_own = has_to_answer(&ask, &own, &names, limits, unsettled, not_checked);
        let on_the_rest = async {
            let found = tokio::time::timeout(limits.others, look_at_the_rest).await;
            for (engine, listed) in found.ok().and_then(Result::ok).unwrap_or_default() {
                let unanswered = not_checked_elsewhere;
                until_gone(&ask, &engine, &names, listed, limits, unsettled, unanswered).await?;
            }
            Ok(())
        };
        tokio::try_join!(on_own, remembered_ones_answer(remembered), on_the_rest)?;
        // A look that ended after its time can have found a container meanwhile.
        loop {
            let late = unsettled.others(session, &own.1).await;
            if late.is_empty() {
                return Ok(());
            }
            remembered_ones_answer(late).await?;
        }
    };
    tokio::select! {
        biased;
        () = cancel.notified() => Ok(None),
        gone = on_every_engine => gone.map(Some),
    }
}

/// Looks at `engine` with the limit of a command, and removes what it lists. `unanswered` makes
/// the refusal for an engine that doesn't answer, here and in [`until_gone`].
async fn has_to_answer<F, Fut>(
    ask: &F,
    engine: &Engine,
    names: &[String; 3],
    limits: EngineLimits,
    unsettled: &Unsettled,
    unanswered: fn(&str) -> AppError,
) -> AppResult<()>
where
    F: Fn(PathBuf, Vec<String>, Duration) -> Fut,
    Fut: Future<Output = Answer>,
{
    let listed = listed_on(ask, engine, names, limits.call, unsettled).await;
    let listed = listed.ok_or_else(|| unanswered(&engine.1))?;
    until_gone(ask, engine, names, listed, limits, unsettled, unanswered).await
}

fn not_checked(engine: &str) -> AppError {
    AppError::Command(format!(
        "GitDesktop couldn't check whether a container of this session is still running, so this turn didn't start. Start or restart {}, then try again.",
        runtime_label(engine)
    ))
}

/// [`not_checked`] for an engine the turn doesn't run on: the user can be done with that one.
fn not_checked_elsewhere(engine: &str) -> AppError {
    let engine = runtime_label(engine);
    AppError::Command(format!(
        "GitDesktop couldn't check whether a container of this session is still running in {engine}, so this turn didn't start. Start or restart {engine}, then try again. If it no longer starts, restart GitDesktop."
    ))
}

/// Which of `names` the engine lists, running or not; one that lists any is `unsettled` from then
/// on. `None` = it gave no answer. Its warnings go to stderr and are no names, and the names are
/// compared here, since Docker and Podman read a name filter differently.
async fn listed_on<F, Fut>(
    ask: &F,
    engine: &Engine,
    names: &[String; 3],
    limit: Duration,
    unsettled: &Unsettled,
) -> Option<Vec<String>>
where
    F: Fn(PathBuf, Vec<String>, Duration) -> Fut,
    Fut: Future<Output = Answer>,
{
    let args = ["ps", "-a", "--format", "{{.Names}}"].map(String::from);
    let Ok((0, stdout, _)) = ask(engine.0.clone(), args.to_vec(), limit).await else {
        return None;
    };
    let printed: Vec<&str> = stdout
        .lines()
        .flat_map(|line| line.split(','))
        .map(str::trim)
        .collect();
    let listed = names.iter().filter(|name| printed.contains(&name.as_str()));
    let listed: Vec<String> = listed.cloned().collect();
    if !listed.is_empty() {
        unsettled.remember(&names[0], engine);
    }
    Some(listed)
}

/// Removes the containers `listed` on one engine until it lists none of `names`, which settles it.
async fn until_gone<F, Fut>(
    ask: &F,
    engine: &Engine,
    names: &[String; 3],
    mut listed: Vec<String>,
    limits: EngineLimits,
    unsettled: &Unsettled,
    unanswered: fn(&str) -> AppError,
) -> AppResult<()>
where
    F: Fn(PathBuf, Vec<String>, Duration) -> Fut,
    Fut: Future<Output = Answer>,
{
    let refuse_at = Instant::now() + limits.gone;
    while !listed.is_empty() {
        let left = refuse_at.saturating_duration_since(Instant::now());
        let removals = listed.iter().map(|name| {
            let args = ["rm", "-f", name].map(String::from).to_vec();
            ask(engine.0.clone(), args, limits.call.min(left))
        });
        // Only the next look tells: a removal that is under way makes this one fail.
        crate::forge::futures_join_all(removals).await;
        tokio::time::sleep(limits.pause).await;
        let look = listed_on(ask, engine, names, limits.call, unsettled).await;
        let is_answered = look.is_some();
        listed = look.unwrap_or(listed);
        if let Some(name) = listed.first().filter(|_| Instant::now() >= refuse_at) {
            // An older answer is enough for one more removal, but the container can be gone.
            if !is_answered {
                return Err(unanswered(&engine.1));
            }
            return Err(AppError::Command(format!(
                "A container of this session couldn't be removed, so this turn didn't start. Remove {name} in {}, then try again.",
                runtime_label(&engine.1)
            )));
        }
    }
    unsettled.settle(&names[0], &engine.1);
    Ok(())
}

/// Whether the entry `name` of `agent`'s home belongs to its conversation or is opencode's
/// sign-in: `auth.json`, which it imports itself and once only, and then its database. All else
/// goes, an unknown name too: it can be a setting of a later version. Names compare exactly, and
/// a link is no folder and no file.
fn stays(agent: &str, name: &str, there: &std::fs::Metadata) -> bool {
    if there.is_dir() {
        let folders: &[&str] = match agent {
            "claude" => &["projects"],
            "codex" => &["sessions", "generated_images", "rollout-images"],
            "copilot" => &["session-state"],
            "opencode" => &["storage", "shell", "tool-output", "blobs"],
            _ => &[],
        };
        return folders.contains(&name);
    }
    // What SQLite keeps beside a database: after a run that was killed while it wrote, the
    // database is broken or older without it.
    let beside = ["-shm", "-wal", "-journal"];
    let database = beside.iter().find_map(|end| name.strip_suffix(end));
    let database = database.unwrap_or(name);
    is_plain_file(there)
        && match agent {
            "codex" => is_codex_database(database),
            "copilot" => database == "session-store.db",
            "opencode" => name == "auth.json" || is_opencode_database(database),
            _ => false,
        }
}

/// Whether `name` is `state_<digits>.sqlite`, Codex's list of its conversations, or
/// `thread_history_<digits>.sqlite`, its index of what they say: without that one Codex reads
/// the whole transcript again in each turn. Its other databases hold more than the conversation.
fn is_codex_database(name: &str) -> bool {
    let name = name.strip_suffix(".sqlite").unwrap_or_default();
    let ours = ["state_", "thread_history_"];
    let digits = ours.iter().find_map(|start| name.strip_prefix(start));
    digits.is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}

/// On Windows a pipe or socket that a container made, which would hang whoever reads it, comes
/// as a file with the reparse attribute and length 0. The attribute alone doesn't tell: Windows
/// Server's deduplication puts it on ordinary files, whose length is their real one.
fn is_plain_file(there: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if there.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 && there.len() == 0 {
            return false;
        }
    }
    there.is_file()
}

/// Why a home isn't cleared, and the path to name.
enum NotCleared {
    Link(PathBuf),
    Refused(PathBuf, std::io::Error),
}

impl NotCleared {
    fn is_held(&self) -> bool {
        let held = |e: &std::io::Error| {
            crate::fsops::is_held_open(e) || e.kind() == std::io::ErrorKind::DirectoryNotEmpty
        };
        matches!(self, NotCleared::Refused(_, e) if held(e))
    }

    fn refusal(&self) -> AppError {
        AppError::Command(match self {
            NotCleared::Link(path) => format!(
                "GitDesktop couldn't clear the container's folder, so this turn didn't start: {} is a link to another place. Put a normal folder there, then try again.",
                path.display()
            ),
            NotCleared::Refused(path, _) if self.is_held() => format!(
                "GitDesktop couldn't clear the container's folder, so this turn didn't start. Close any program that has a file in that folder open, then try again. ({})",
                path.display()
            ),
            NotCleared::Refused(path, e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                format!(
                    "GitDesktop couldn't clear the container's folder, so this turn didn't start: you don't have permission to change {}.",
                    path.display()
                )
            }
            NotCleared::Refused(path, e) => format!(
                "GitDesktop couldn't clear the container's folder, so this turn didn't start. Try again. ({}: {e})",
                path.display()
            ),
        })
    }
}

/// Whether a folder is at `path` itself. Through a link, whatever follows would happen in another
/// place.
fn real_folder(path: &Path) -> Result<(), NotCleared> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let refused = |e| Err(NotCleared::Refused(path.to_path_buf(), e));
    match look(path) {
        Ok(Some(there)) if there.is_symlink() => Err(NotCleared::Link(path.into())),
        Ok(Some(there)) if there.is_dir() => Ok(()),
        Ok(Some(_)) => refused(NotADirectory.into()),
        Ok(None) => refused(NotFound.into()),
        Err(e) => refused(e),
    }
}

/// Clears `home` of all that doesn't stay, or makes it, and tries again for `wait` when another
/// program has a file in it open. `None` = `cancel` fired while it couldn't be cleared.
async fn clear_home(
    home: &Path,
    agent: &str,
    wait: Duration,
    cancel: &Notify,
) -> AppResult<Option<()>> {
    let mut give_up_at = None;
    loop {
        let (at, whose) = (home.to_path_buf(), agent.to_string());
        // Awaited to its end, also after a stop: a pass left alone would go on deleting while
        // the next turn writes.
        let pass = tokio::task::spawn_blocking(move || clear_once(&at, &whose)).await;
        let panicked = |e| NotCleared::Refused(home.to_path_buf(), std::io::Error::other(e));
        let Err(left) = pass.map_err(panicked).and_then(|cleared| cleared) else {
            return Ok(Some(()));
        };
        let give_up_at = *give_up_at.get_or_insert_with(|| Instant::now() + wait);
        let ends = !left.is_held() || Instant::now() >= give_up_at;
        let pause = if ends {
            Duration::ZERO
        } else {
            HELD_FILE_PAUSE
        };
        tokio::select! {
            biased;
            () = cancel.notified() => return Ok(None),
            () = tokio::time::sleep(pause) => {}
        }
        if ends {
            return Err(left.refusal());
        }
    }
}

/// One pass: makes `home` where there is none, then goes over its first level, where it goes on
/// after a failure and answers the first. The folder of all homes may be a link.
fn clear_once(home: &Path, agent: &str) -> Result<(), NotCleared> {
    let refused = |at: &Path, e| NotCleared::Refused(at.to_path_buf(), e);
    let no_text = || {
        let reason = "the path isn't valid Unicode";
        refused(home, std::io::Error::other(reason))
    };
    // The engine gets this path as text, and a changed one would name another folder.
    if home.to_str().is_none() {
        return Err(no_text());
    }
    // Made instead of looked for: a drive that is away says "not found" too, and once it is back,
    // a turn that took that for its first would run on an uncleared home.
    let conversation = home.parent();
    if let Some(homes) = conversation.and_then(Path::parent) {
        std::fs::create_dir_all(homes).map_err(|e| refused(homes, e))?;
    }
    for folder in conversation.into_iter().chain([home]) {
        match std::fs::create_dir(folder) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                return Err(refused(folder, e));
            }
            _ => real_folder(folder)?,
        }
    }
    crate::fsops::own_again(home);
    // A container can make `projects.`, which Windows reads as `projects` in a plain path. Not
    // `canonicalize`: on some virtual drives it fails.
    #[cfg(windows)]
    let real = crate::fsops::verbatim_path(home).ok_or_else(no_text)?;
    #[cfg(not(windows))]
    let real = home.to_path_buf();
    let (names, unread) = not_staying(&real, agent);
    let mut first = unread.map(|e| refused(home, e));
    for name in names {
        match crate::fsops::remove_entry(&real.join(&name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                first.get_or_insert_with(|| refused(&home.join(&name), e));
            }
            _ => {}
        }
    }
    if let Some(first) = first {
        return Err(first);
    }
    nothing_left(home, not_staying(&real, agent))
}

/// Whether `listed`, taken after the removals, says that `home` is cleared. A removed file
/// keeps its name while a program that allowed the removal has it open.
fn nothing_left(home: &Path, listed: NotStaying) -> Result<(), NotCleared> {
    match listed {
        (_, Some(e)) => Err(NotCleared::Refused(home.to_path_buf(), e)),
        (names, None) => names.first().map_or(Ok(()), |name| {
            let still_there = std::io::ErrorKind::DirectoryNotEmpty.into();
            Err(NotCleared::Refused(home.join(name), still_there))
        }),
    }
}

/// The names in a home that don't stay, and the first error of the listing or of an entry whose
/// kind it doesn't tell.
type NotStaying = (Vec<std::ffi::OsString>, Option<std::io::Error>);

/// Opens no entry.
fn not_staying(home: &Path, agent: &str) -> NotStaying {
    let entries = match std::fs::read_dir(home) {
        Ok(entries) => entries,
        Err(e) => return (Vec::new(), Some(e)),
    };
    let (mut names, mut first) = (Vec::new(), None);
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            // The listing ends here: on Windows it could answer the same error forever.
            Err(e) => {
                first.get_or_insert(e);
                break;
            }
        };
        let name = entry.file_name();
        match entry.metadata() {
            Ok(there) if name.to_str().is_some_and(|name| stays(agent, name, &there)) => {}
            Ok(_) => names.push(name),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                first.get_or_insert(e);
            }
        }
    }
    (names, first)
}

// --- launch ------------------------------------------------------------------

pub(crate) fn container_name(session_id: &str) -> String {
    format!("gd-agent-{session_id}")
}

/// The session's read-back container: the run's container execs its command at
/// start, so nothing can `exec` into it first, and a distinct name keeps the run's
/// cancel target its own.
pub(crate) fn probe_container_name(session_id: &str) -> String {
    format!("{}-probe", container_name(session_id))
}

/// The session's one-shot credential-import container (receives secrets on stdin).
pub(crate) fn auth_import_container_name(session_id: &str) -> String {
    format!("{}-auth", container_name(session_id))
}

/// Every container that mounts a session's home: killing its runtime client doesn't stop it, so
/// one can be left behind. The test terminal's doesn't mount it, and a start leaves it running.
fn session_containers(session_id: &str) -> [String; 3] {
    [
        container_name(session_id),
        probe_container_name(session_id),
        auth_import_container_name(session_id),
    ]
}

/// Whether `name` is that of a database of opencode's: `opencode.db`, or `opencode-<channel>.db`,
/// as 2.x names a channel's.
fn is_opencode_database(name: &str) -> bool {
    let channel = name.strip_prefix("opencode-");
    let channel = channel.and_then(|rest| rest.strip_suffix(".db"));
    name == "opencode.db" || channel.is_some_and(|channel| !channel.is_empty())
}

/// Whether `home` is a session home opencode has never run in: none of its databases is
/// there as a regular file.
/// A directory that can't be listed reads as NOT fresh: the credential import runs
/// once per home, and a home we can't list is not a first turn we can prove.
pub(crate) fn opencode_home_is_fresh(home: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(home) else {
        return false;
    };
    for entry in entries {
        let Ok(entry) = entry else {
            return false;
        };
        let name = entry.file_name();
        if is_opencode_database(&name.to_string_lossy())
            && entry.file_type().is_ok_and(|t| t.is_file())
        {
            return false;
        }
    }
    true
}

/// The import container's env: no project config (a repo's plugins would run in
/// the process that receives the secrets) and no models fetch.
fn auth_import_env() -> Vec<(&'static str, String)> {
    crate::opencode2::project_disable_env()
        .into_iter()
        .chain([("OPENCODE_DISABLE_MODELS_FETCH", "1".to_string())])
        .collect()
}

/// The `run …` argv of the credential-import container: same image, home mount,
/// user and cwd as the session's run, no skills, npm cache or MCP config. The
/// exported sign-ins go on its stdin (`-i`), so no parameter here can carry them.
pub(crate) fn auth_import_run_args(
    runtime: &str,
    workspace: &Workspace,
    home_path: &Path,
    session_id: &str,
    image: &str,
) -> Vec<String> {
    let env = auth_import_env();
    build_run_args_full(
        runtime,
        "opencode",
        workspace,
        home_path,
        &auth_import_container_name(session_id),
        image,
        None,
        None,
        &env,
        &[],
        &["auth".into(), "import".into(), "--standalone".into()],
    )
}

/// Counts the entries of the host's `opencode auth export --standalone` output (a
/// JSON array of objects with a string `integrationID`). The output holds secrets,
/// so the error is fixed text that never echoes the input or the parser's message.
pub(crate) fn credential_export_count(stdout: &[u8]) -> AppResult<usize> {
    let malformed = || {
        AppError::Command(
            "opencode's sign-in export wasn't in the expected format, so no sign-ins were copied into the container.".into(),
        )
    };
    let text = std::str::from_utf8(stdout).map_err(|_| malformed())?;
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| malformed())?;
    let entries = value.as_array().ok_or_else(malformed)?;
    if !entries.iter().all(|e| {
        e.get("integrationID")
            .is_some_and(serde_json::Value::is_string)
    }) {
        return Err(malformed());
    }
    Ok(entries.len())
}

/// Converts a host path to the `-v` source form the engine expects. The Windows
/// form is RUNTIME-SPECIFIC: Docker Desktop wants MSYS-style `//c/a/b`, Podman
/// (a WSL machine) wants `/mnt/c/a/b` and rejects `//c/...` with "no such file
/// or directory". On Linux/macOS both take the POSIX path as-is.
pub(crate) fn to_mount_source(path: &str, runtime: &str) -> String {
    #[cfg(windows)]
    {
        let bytes = path.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            let drive = (bytes[0] as char).to_ascii_lowercase();
            let rest = path[2..].replace('\\', "/");
            let rest = rest.trim_start_matches('/');
            return if runtime == "podman" {
                format!("/mnt/{drive}/{rest}")
            } else {
                format!("//{drive}/{rest}")
            };
        }
        path.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        let _ = runtime;
        path.to_string()
    }
}

/// A session folder that a container may mount: [`prepare_workspace`] made sure of git's
/// own pointer in it and put it on record as a container's. The run-args builders take
/// only this, so no start can skip either.
pub(crate) struct Workspace {
    path: String,
    /// The folder on this computer that is mounted at [`ATTACHMENTS`].
    attachments: Option<String>,
    /// Whether an agent's own container can't write to the folder.
    read_only: bool,
}

/// Where a container finds the files attached in its conversation.
pub(crate) const ATTACHMENTS: &str = "/attachments";

/// Why a container gets no other folder: what git reads in one is on record only for a
/// session's own worktree.
pub(crate) const NEEDS_A_WORKTREE: &str = "A container works only in a session's own worktree, and this session has none. Run it on this computer instead, or let it edit in a new worktree.";

pub(crate) const NO_CHECKOUT: &str =
    "A session in a container can't work in your current checkout.";

/// Readies and records the session folder at `worktree_path` for a container's start.
pub(crate) fn prepare_workspace(worktree_path: &str) -> AppResult<Workspace> {
    use crate::git::container_worktree::{mark, Start};
    let refusal = match mark(worktree_path)? {
        Start::NotASession => NEEDS_A_WORKTREE.to_string(),
        Start::Ready => {
            return Ok(Workspace {
                path: worktree_path.to_string(),
                attachments: None,
                read_only: false,
            })
        }
        Start::Unlinked => "The container didn't start: this session's folder isn't linked to its repository. Reconnect the drive or share the repository is on or, if the repository moved, use Repair links in Worktrees. If neither helps, copy the files you need out of the folder, then discard the session.".to_string(),
        Start::NotRestored(e) => format!(
            "The container didn't start: GitDesktop couldn't put back the .git file that links this session's folder to its repository. Close any program using that folder, then try again. ({e})"
        ),
        Start::NotRecorded(e) => format!(
            "The container didn't start: GitDesktop couldn't save its record of this session. Check that its data folder is writable, then try again. ({e})"
        ),
    };
    Err(AppError::Command(refusal))
}

/// [`prepare_workspace`] off the async runtime, since the wait for its record's lock blocks.
pub(crate) async fn ready_workspace(worktree_path: &str) -> AppResult<Workspace> {
    let path = worktree_path.to_string();
    crate::store_lock::locked_store_task(move || prepare_workspace(&path)).await
}

impl Workspace {
    /// A workspace at `path` as given, unchecked.
    #[cfg(test)]
    pub(crate) fn at(path: &str) -> Self {
        Self {
            path: path.to_string(),
            attachments: None,
            read_only: false,
        }
    }

    /// With `read_only`, an agent's own container gets the folder without the right to write to
    /// it. That is all that holds a CLI which runs there without limits of its own.
    pub(crate) fn mounted_read_only(self, read_only: bool) -> Self {
        Self { read_only, ..self }
    }

    /// Mounts `folder` read-only at [`ATTACHMENTS`]; `None` = no mount. Docker makes a folder that
    /// is missing, so pass only one that is there.
    pub(crate) fn with_attachments(self, folder: Option<&Path>) -> Self {
        Self {
            attachments: folder.map(|folder| folder.to_string_lossy().into_owned()),
            ..self
        }
    }

    /// [`Self::mounts`] for an agent's own container. A test shell always gets the folder for
    /// writing.
    fn agent_mounts(&self, runtime: &str) -> [String; 4] {
        let [flag, mut folder, git_flag, git_file] = self.mounts(runtime);
        if self.read_only {
            folder.push_str(":ro");
        }
        [flag, folder, git_flag, git_file]
    }

    /// The mount of the attached files, for an agent's own container: a test shell never gets it.
    fn attached_mount(&self, runtime: &str) -> Vec<String> {
        let mount = self.attachments.iter().flat_map(|folder| {
            let source = to_mount_source(folder, runtime);
            ["-v".to_string(), format!("{source}:{ATTACHMENTS}:ro")]
        });
        mount.collect()
    }

    /// The folder at `/workspace` for writing, then its `.git` file read-only over it. `--mount`
    /// fails the start when that file is gone, where `-v` would make a folder of it; but
    /// `--mount` needs quotes around a comma, which the external terminal's script can't
    /// carry, so such a path takes `-v`.
    fn mounts(&self, runtime: &str) -> [String; 4] {
        let source = to_mount_source(&self.path, runtime);
        let [flag, git_file] = if source.contains([',', '"']) {
            ["-v".into(), format!("{source}/.git:/workspace/.git:ro")]
        } else {
            [
                "--mount".into(),
                format!("type=bind,source={source}/.git,target=/workspace/.git,readonly"),
            ]
        };
        ["-v".into(), format!("{source}:/workspace"), flag, git_file]
    }
}

/// Whether a running container has its own mount over the workspace's `.git`, from
/// `inspect`'s list of mount targets; `None` when that couldn't be read.
fn mounts_git_file(inspected: &AppResult<(i32, String)>) -> Option<bool> {
    match inspected {
        Ok((0, targets)) => {
            let mut targets = targets.split_whitespace();
            Some(targets.any(|target| target == "/workspace/.git"))
        }
        _ => None,
    }
}

/// The refusal to open a shell in a running container, if any.
fn reconnect_refusal(inspected: &AppResult<(i32, String)>) -> Option<AppError> {
    let text = match mounts_git_file(inspected) {
        Some(true) => return None,
        Some(false) => "This container was started by an earlier version of GitDesktop. Choose Stop container, then open the shell again.",
        None => "GitDesktop couldn't check the container that is still running, so the shell didn't open. Try again.",
    };
    Some(AppError::Command(text.into()))
}

/// Validates a user-supplied port spec — a bare `PORT` or a `HOST:CONTAINER`
/// remap — into `(host, container)`. Everything parses as `u16` (1..=65535), so
/// nothing non-numeric can reach the engine argv, and a busy host port can be
/// sidestepped by remapping.
fn parse_port_spec(spec: &str) -> AppResult<(u16, u16)> {
    let spec = spec.trim();
    let (h, c) = spec.split_once(':').unwrap_or((spec, spec));
    let parse = |p: &str| p.trim().parse::<u16>().ok().filter(|&n| n > 0);
    match (parse(h), parse(c)) {
        (Some(host), Some(container)) => Ok((host, container)),
        _ => Err(AppError::InvalidArgument(format!(
            "invalid port {spec:?} — use a port like 5173, or host:container like 5174:5173"
        ))),
    }
}

/// A stable container name for a worktree's test shell — `gd-test-<hash>`, an
/// FNV-1a of the normalized path. Stable so re-opening **Test** finds (and can
/// reconnect to / stop) the same container instead of spawning a second one.
fn test_container_name(worktree_path: &str) -> String {
    let norm = worktree_path.replace('\\', "/").to_lowercase();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in norm.bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("gd-test-{hash:016x}")
}

/// Whether a container named `name` is currently *running* (not just present).
async fn container_running(bin: &Path, name: &str) -> bool {
    match run_capture(
        bin,
        &[
            "ps",
            "--filter",
            &format!("name=^{name}$"),
            "--filter",
            "status=running",
            "-q",
        ],
        DETECT_TIMEOUT,
    )
    .await
    {
        Ok((0, out)) => !out.trim().is_empty(),
        _ => false,
    }
}

/// Opens an **interactive shell inside a container** with a session's worktree
/// bind-mounted at `/workspace`, so the user can test a container session's
/// changes in the matching Linux environment (its deps are Linux builds). Reuses
/// the session image + the runtime-specific mount form, runs as the default user
/// so `pnpm`/`npm` behave as they did for the agent, and launches a real terminal
/// window because `run -it` needs a TTY.
///
/// The container is named per-worktree and `run -it` (not detached): closing its
/// terminal without `exit` leaves it — and any dev server — running and holding
/// ports, so re-open `exec`s a new shell into it instead of colliding on name +
/// ports. `agent_stop_test_container` shuts it down.
///
/// `ports` are the user's chosen dev-server ports (bare `PORT` or
/// `HOST:CONTAINER`) — a fixed list fails hard ("ports are not available") when
/// any one is already bound on the host.
#[tauri::command]
pub async fn agent_open_container_shell(
    worktree_path: String,
    ports: Vec<String>,
) -> AppResult<()> {
    if !Path::new(&worktree_path).is_dir() {
        return Err(AppError::InvalidArgument(format!(
            "not a directory: {worktree_path}"
        )));
    }
    let (bin, args, tip) = container_shell_command(&worktree_path, &ports).await?;
    launch_container_shell(&bin, &args, &tip)
}

/// Builds the docker/podman command that opens a shell for a worktree's test
/// container — `exec` into it when already running, else `run` a fresh named
/// container (clearing a stale same-name one first). Returns `(binary, args,
/// tip)`. Shared by the external-terminal launcher and the in-app PTY terminal,
/// so both use identical run-or-exec, port and cleanup logic.
pub(crate) async fn container_shell_command(
    worktree_path: &str,
    ports: &[String],
) -> AppResult<(String, Vec<String>, String)> {
    let candidates = runtime_candidates().await;
    let name = test_container_name(worktree_path);

    // Already running (its terminal was closed without `exit`) → reconnect a fresh
    // shell into it; its server + published ports are untouched. `exec` takes no
    // ports/mount — those belong to the original `run`. Asked of every candidate,
    // since it may sit on an engine other than the preferred one; `ps` on a stopped
    // engine already answers false, so no separate readiness probe.
    for (bin_path, _) in &candidates {
        if container_running(bin_path, &name).await {
            let targets = "{{range .Mounts}}{{.Destination}} {{end}}";
            let inspect = ["inspect", "--format", targets, &name];
            let inspected = run_capture(bin_path, &inspect, DETECT_TIMEOUT).await;
            if let Some(refusal) = reconnect_refusal(&inspected) {
                return Err(refusal);
            }
            let args = vec!["exec".into(), "-it".into(), name.clone(), "bash".into()];
            let bin = bin_path.to_string_lossy().to_string();
            return Ok((bin, args, RECONNECTED_TIP.to_string()));
        }
    }

    // The Test shell falls back to the base image, so a ready engine without the
    // managed image still launches; the terminal shows the engine's own error if
    // neither image is there.
    let (bin_path, rt) = match pick_from(candidates).await {
        RuntimePick::WithImage(bin, rt) | RuntimePick::ReadyNoImage(bin, rt) => (bin, rt),
        RuntimePick::NotReady(_, engine) => {
            return Err(AppError::Command(format!(
                "{} is installed but its engine isn't running. Start it, then try again.",
                runtime_label(&engine)
            )));
        }
        RuntimePick::Missing => {
            return Err(AppError::Command(
                "Docker or Podman not found on PATH — install one to test a container session."
                    .into(),
            ));
        }
    };
    let bin = bin_path.to_string_lossy().to_string();

    // Validate the ports before touching anything, so a bad spec fails before we
    // remove/start a container.
    let (port_args, host_ports) = published_ports(ports)?;

    let workspace = ready_workspace(worktree_path).await?;

    // Clear any stale stopped container with this name so `--name` can't collide.
    let _ = run_capture(&bin_path, &["rm", "-f", &name], DETECT_TIMEOUT).await;

    // Use the repo's per-repo custom image when it's built, else the managed base — so the
    // Test shell matches the environment a container session for this repo runs in.
    let (image, unusable) = resolve_session_image(&bin_path, worktree_path).await;
    let args = shell_run_args(&rt, &workspace, name, port_args, image);
    let tip = new_shell_tip(&host_ports, unusable.is_some());
    Ok((bin, args, tip))
}

const RECONNECTED_TIP: &str = "Tip: reconnected to the container that is still running - your server and ports are unchanged. Use Stop test container to shut it down.";

/// What a new test shell says first. A script echoes it as it is, so why the Dockerfile can't be
/// used stays out: that text holds quotes and the system's own words.
fn new_shell_tip(host_ports: &[u16], dockerfile_unusable: bool) -> String {
    let mut tip = if host_ports.is_empty() {
        "Tip: no ports were published - re-open with a port to reach a dev server from your browser.".to_string()
    } else {
        let urls = host_ports
            .iter()
            .map(|p| format!("localhost:{p}"))
            .collect::<Vec<_>>()
            .join(" / ");
        format!(
            "Tip: bind your dev server to 0.0.0.0 - e.g. pnpm dev --host - then open {urls} in your browser."
        )
    };
    if dockerfile_unusable {
        tip.push_str(" The agent Dockerfile of this repository cannot be used, so this shell runs in the base image.");
    }
    tip
}

/// The `-p` arguments for these specs, and the ports they take on this computer. An engine
/// refuses to give one of those out twice.
fn published_ports(specs: &[String]) -> AppResult<(Vec<String>, Vec<u16>)> {
    let mut args = Vec::new();
    let mut taken = Vec::new();
    for spec in specs {
        let (host, container) = parse_port_spec(spec)?;
        if taken.contains(&host) {
            return Err(AppError::InvalidArgument(format!(
                "Port {host} is listed twice. List each port of this computer once."
            )));
        }
        args.extend(["-p".to_string(), format!("127.0.0.1:{host}:{container}")]);
        taken.push(host);
    }
    Ok((args, taken))
}

/// The `run …` argv of a test shell. `port_args` publish the user's chosen dev-server
/// ports to the host's loopback, so a server in the container (bound to `0.0.0.0`, e.g.
/// Vite `--host`) answers at `localhost:<host>` and nothing is exposed to the LAN.
fn shell_run_args(
    runtime: &str,
    workspace: &Workspace,
    name: String,
    port_args: Vec<String>,
    image: String,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "run".into(),
        "-it".into(),
        "--rm".into(),
        "--name".into(),
        name,
    ];
    args.extend(port_args);
    args.extend(workspace.mounts(runtime));
    args.extend(["-w".into(), "/workspace".into(), image, "bash".into()]);
    args
}

/// Whether this worktree's test-shell container is currently running — lets the UI
/// offer to reconnect to it or stop it instead of starting a new one.
#[tauri::command]
pub async fn agent_test_container_running(worktree_path: String) -> AppResult<bool> {
    let name = test_container_name(&worktree_path);
    // The container may live on an engine other than the preferred one, so ask each
    // candidate; `ps` on a stopped engine answers false, and probes stop at the first hit.
    for (bin, _) in runtime_candidates().await {
        if container_running(&bin, &name).await {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Force-stops + removes this worktree's test-shell container, freeing its
/// published ports. Best-effort — a no-op if it isn't running / doesn't exist.
#[tauri::command]
pub async fn agent_stop_test_container(worktree_path: String) -> AppResult<()> {
    // Sweep every installed runtime — the name is stable, so the container may sit
    // on an engine other than the one a fresh Test shell would pick.
    let name = test_container_name(&worktree_path);
    for (bin, _) in runtime_candidates().await {
        let _ = run_capture(&bin, &["rm", "-f", &name], DETECT_TIMEOUT).await;
    }
    Ok(())
}

/// POSIX single-quote a token (mac/Linux launch scripts).
#[cfg(unix)]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `chcp` must precede every non-ASCII data byte in the script.
/// `DisableDelayedExpansion` overrides the registry-configurable default for every line
/// before a `(goto)` self-delete (`CMD_SCRIPT_SELF_DELETE`), which ends the `setlocal`.
#[cfg(any(windows, test))]
pub(crate) const CMD_SCRIPT_PRELUDE: &str =
    "@echo off\r\nchcp 65001 >nul\r\nsetlocal DisableDelayedExpansion\r\n";

/// Quotes a program path, a `cd /d` operand, or an argv element a cmd-interpreter
/// script reads via `%~N`.
/// Double quotes and U+0000..=U+001F are refused; `%` becomes `%%`.
/// With `CMD_SCRIPT_PRELUDE`, all other characters stay literal inside quotes.
/// Program-name, builtin, and `%~N` parsing keep trailing backslashes unchanged.
#[cfg(any(windows, test))]
pub(crate) fn cmd_script_quoted(value: &str) -> AppResult<String> {
    if value.chars().any(|c| c == '"' || c <= '\x1f') {
        return Err(AppError::InvalidArgument(format!("can't open an external terminal: {value:?} contains a double quote or a control character; remove or rename it and try again")));
    }
    Ok(format!("\"{}\"", value.replace('%', "%%")))
}

/// Quotes one argv element under the `cmd_script_quoted` contract.
/// MSVC parsing requires doubling trailing backslashes before the closing quote;
/// internal backslashes stay unchanged because embedded double quotes are refused.
#[cfg(any(windows, test))]
pub(crate) fn cmd_script_arg(value: &str) -> AppResult<String> {
    let mut quoted = cmd_script_quoted(value)?;
    let trailing = value.len() - value.trim_end_matches('\\').len();
    quoted.insert_str(quoted.len() - 1, &"\\".repeat(trailing));
    Ok(quoted)
}

/// `tip` must remain app-built ASCII text. The script deletes itself on its last
/// line, since cmd reads a batch file by offset and an earlier delete breaks the
/// lines after it; a window closed before that line leaves the script in temp.
#[cfg(any(windows, test))]
fn container_shell_script(bin: &str, args: &[String], tip: &str) -> AppResult<String> {
    let mut line = cmd_script_quoted(bin)?;
    for a in args {
        line.push(' ');
        line.push_str(&cmd_script_arg(a)?);
    }
    Ok(format!(
        "{CMD_SCRIPT_PRELUDE}title GitDesktop - container test shell\r\necho {tip}\r\necho.\r\n{line}\r\necho.\r\necho (container exited) Press any key to close...\r\npause >nul\r\n{CMD_SCRIPT_SELF_DELETE}"
    ))
}

/// A batch file's self-delete, then `exit`. `(goto)` ends the batch context, so the
/// `del` runs without cmd then failing to read the deleted file, and no later line of
/// the file is read: the `exit` must share this line to close the `cmd /K` console
/// `start` runs the script under (measured on Windows 10).
#[cfg(any(windows, test))]
const CMD_SCRIPT_SELF_DELETE: &str = "(goto) 2>nul & del \"%~f0\" & exit\r\n";

/// Windows: `start` a temp `.cmd` for a fresh, fully-wired console; a direct
/// spawn leaves stdio bound to ours, so it cannot take keyboard input.
/// Every program/argv value goes through `cmd_script_quoted` / `cmd_script_arg`
/// under their documented contract.
#[cfg(windows)]
fn launch_container_shell(bin: &str, args: &[String], tip: &str) -> AppResult<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = container_shell_script(bin, args, tip)?;
    let path =
        write_temp_script("gd-container-shell-", ".cmd", &script, false).map_err(AppError::Io)?;
    let mut c = Command::new("cmd");
    c.raw_arg(format!("/c start \"GitDesktop\" \"{}\"", path.display()));
    c.creation_flags(CREATE_NO_WINDOW);
    discard_script_on_err(&path, c.spawn().map(|_| ()).map_err(AppError::Io))
}

/// macOS: write a temp `.command` (Terminal.app runs it on `open`). It removes itself
/// first: bash keeps reading the open file, and the file goes even if the window
/// closes early.
#[cfg(target_os = "macos")]
fn launch_container_shell(bin: &str, args: &[String], tip: &str) -> AppResult<()> {
    use std::process::Command;

    let mut line = shell_quote(bin);
    for a in args {
        line.push(' ');
        line.push_str(&shell_quote(a));
    }
    let script = format!(
        "#!/bin/bash\nrm -f -- \"$0\"\necho 'GitDesktop — container test shell'\necho '{tip}'\n{line}\necho\necho '(container exited)'\n"
    );
    let path = write_temp_script("gd-container-shell-", ".command", &script, true)
        .map_err(AppError::Io)?;
    let spawned = Command::new("open").arg(&path).spawn();
    discard_script_on_err(&path, spawned.map(|_| ()).map_err(AppError::Io))
}

/// Linux: run the command in the first available terminal emulator (`-e bash -c`),
/// dropping into a shell afterwards so the window stays open.
#[cfg(all(unix, not(target_os = "macos")))]
fn launch_container_shell(bin: &str, args: &[String], tip: &str) -> AppResult<()> {
    use std::process::Command;

    let mut line = shell_quote(bin);
    for a in args {
        line.push(' ');
        line.push_str(&shell_quote(a));
    }
    let cmd = format!("echo '{tip}'; {line}; echo; echo '(container exited)'; exec bash");
    for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
        let mut term_cmd = Command::new(term);
        crate::agent::sanitize_child_env(&mut term_cmd);
        if term_cmd.args(["-e", "bash", "-c", &cmd]).spawn().is_ok() {
            return Ok(());
        }
    }
    Err(AppError::Io(std::io::Error::other(
        "no terminal emulator found",
    )))
}

/// Builds the full `run …` argv that wraps the inner agent invocation in an
/// ephemeral, worktree-confined container. The agent runs as `node`, cwd
/// `/workspace` (the bind-mounted worktree), with the seeded claude-home mounted +
/// (when present) the user's global skills mounted read-only so a nudged skill
/// resolves; `--rm` tears it down, resource + capability limits harden it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_run_args(
    runtime: &str,
    agent: &str,
    workspace: &Workspace,
    home_path: &Path,
    container_name: &str,
    // The image tag to run: the managed base, or a repo's derived custom image.
    image: &str,
    // Host path to the global skills store to mount read-only (None = don't mount).
    skills_src: Option<&str>,
    // Host path to the session's npm cache to mount at `~/.npm` (None = don't mount).
    npm_cache_src: Option<&str>,
    // Extra container env (`-e K=V`) — e.g. opencode's `OPENCODE_CONFIG`. Values are
    // non-secret (paths, feature flags); secrets and large values go by name.
    container_env: &[(&str, String)],
    inner: &[String],
) -> Vec<String> {
    build_run_args_full(
        runtime,
        agent,
        workspace,
        home_path,
        container_name,
        image,
        skills_src,
        npm_cache_src,
        container_env,
        &[],
        inner,
    )
}

/// [`build_run_args`] plus `env_by_name`: variables forwarded BY NAME (`-e NAME`,
/// no `=value`), so the runtime client passes its own env value through. That keeps a
/// value out of the client's argv (process listings) and a large document (opencode's
/// lock) under Windows' 32,767-char command line. It does not keep the value out of
/// `docker inspect`: the runtime stores it in the container's `Config.Env`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_run_args_full(
    runtime: &str,
    agent: &str,
    workspace: &Workspace,
    home_path: &Path,
    container_name: &str,
    image: &str,
    skills_src: Option<&str>,
    npm_cache_src: Option<&str>,
    container_env: &[(&str, String)],
    env_by_name: &[&'static str],
    inner: &[String],
) -> Vec<String> {
    // The agent-home mounts at the CLI's own dotdir so it finds its creds +
    // session transcript (Codex resumes via `--last` from its mounted ~/.codex).
    let home_target = agent_dotdir(agent);
    let home_mount = format!(
        "{}:{}",
        to_mount_source(&home_path.to_string_lossy(), runtime),
        home_target
    );
    let mut args: Vec<String> = vec![
        "run".into(),
        "--rm".into(),
        "-i".into(),
        "--name".into(),
        container_name.into(),
    ];
    // Copilot authenticates from a GitHub token instead of a mounted creds file. Pass
    // it through to the container BY NAME (no `=value`): the runtime client inherits
    // `COPILOT_GITHUB_TOKEN` from its own env (set in the `agent_session` container
    // branch), so the token stays out of this argv and process listings. The runtime
    // still stores it in the container's `Config.Env`, which `docker inspect` shows.
    if agent == "copilot" {
        args.push("-e".into());
        args.push("COPILOT_GITHUB_TOKEN".into());
    }
    // Extra container env (`-e K=V`), e.g. opencode's `OPENCODE_CONFIG`: non-secret
    // values (paths, feature flags); secrets and large values go by name.
    for (k, v) in container_env {
        args.push("-e".into());
        args.push(format!("{k}={v}"));
    }
    for name in env_by_name {
        debug_assert!(
            name.bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
            "env name must be [A-Za-z_][A-Za-z0-9_]*: {name}"
        );
        args.push("-e".into());
        args.push((*name).to_string());
    }
    // Rootless Podman on Linux maps the container's `node` (uid 1000) to a host
    // subuid, so it can't write the host-user-owned worktree (EACCES) and anything
    // it does write is unowned by the host user. `keep-id` maps the host user in as
    // `node`. Not needed for Docker nor the Podman-machine VMs on Windows/macOS,
    // and it assumes the host login uid is 1000.
    if cfg!(target_os = "linux") && runtime == "podman" {
        args.push("--userns=keep-id".into());
    }
    args.extend([
        "--user".into(),
        "node".into(),
        "-w".into(),
        "/workspace".into(),
    ]);
    args.extend(workspace.agent_mounts(runtime));
    args.extend(workspace.attached_mount(runtime));
    args.extend(["-v".into(), home_mount]);
    // Mount the user's GLOBAL skills read-only (the worktree carries only project
    // skills). Target is per-agent; for Claude it nests under the `~/.claude` home
    // mount, so it MUST come after it. `:ro` — never edit the user's store.
    if let Some(src) = skills_src {
        args.push("-v".into());
        args.push(format!(
            "{}:{}:ro",
            to_mount_source(src, runtime),
            skills_target(agent)
        ));
    }
    // Persistent npm cache (read-write) at `~/.npm` so an npx MCP server is fetched
    // once, not every turn. Sits beside the home mount (`~/.npm` ≠ the agent dotdir).
    if let Some(src) = npm_cache_src {
        args.push("-v".into());
        args.push(format!("{}:/home/node/.npm", to_mount_source(src, runtime)));
    }
    args.extend([
        // Hardening: drop Linux capabilities (a userland Node process needs
        // none), block privilege escalation, and cap resources.
        "--cap-drop".into(),
        "ALL".into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
        "--memory".into(),
        "4g".into(),
        "--pids-limit".into(),
        "1024".into(),
        image.into(),
    ]);
    // Name the agent CLI as the in-container command: the node base entrypoint
    // execs its args but PREPENDS `node` to a leading `-flag`, so the bare `-p …` /
    // `exec …` the `*_session_args` builders emit would run `node`. The CLIs install
    // on PATH under exactly these names.
    args.push(agent.into());
    args.extend(inner.iter().cloned());
    args
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsops::link_cases::{self, link, slashed, Room};
    use std::cell::Cell;

    #[test]
    fn discard_script_on_err_removes_only_an_unlaunched_script() {
        let kept = write_temp_script("gd-test-kept-", ".cmd", "x", false).unwrap();
        let ok: Result<(), ()> = Ok(());
        assert_eq!(discard_script_on_err(&kept, ok), Ok(()));
        assert!(kept.exists(), "a launched script stays for its reader");
        let _ = std::fs::remove_file(&kept);

        let failed = write_temp_script("gd-test-failed-", ".cmd", "x", true).unwrap();
        assert_eq!(
            discard_script_on_err(&failed, Err::<(), _>("spawn")),
            Err("spawn")
        );
        assert!(!failed.exists(), "a failed spawn leaves no script behind");
    }

    struct PrivateTempCleanup(Vec<PathBuf>);

    /// Creates the planted `path` exclusively, as a directory holding `Dockerfile` or
    /// as a file, and registers it in `cleanup` only once this test owns it. A stale
    /// leftover at `path` is neither owned nor deleted: returns false.
    fn plant(cleanup: &mut PrivateTempCleanup, path: &std::path::Path, dir: bool) -> bool {
        use std::io::Write;
        let exclusive = |file: &std::path::Path| {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(file)
        };
        let made: std::io::Result<Option<std::fs::File>> = if dir {
            std::fs::create_dir(path).map(|()| None)
        } else {
            exclusive(path).map(Some)
        };
        let handle = match made {
            Ok(handle) => handle,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return false,
            Err(e) => panic!("{}: {e}", path.display()),
        };
        cleanup.0.push(path.to_path_buf());
        let mut file = match handle {
            Some(file) => file,
            None => exclusive(&path.join("Dockerfile")).unwrap(),
        };
        file.write_all(b"PLANTED").unwrap();
        true
    }

    impl Drop for PrivateTempCleanup {
        fn drop(&mut self) {
            for path in &self.0 {
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(path);
                } else {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }

    #[test]
    fn private_temp_dir_is_fresh_owner_only_and_removed_on_drop() {
        let planted = std::env::temp_dir().join(format!("gd-agent-build-{}-0", std::process::id()));
        let mut cleanup = PrivateTempCleanup(Vec::new());
        let owned = plant(&mut cleanup, &planted, true);
        // A leftover at the planted path is neither owned nor registered for removal.
        let mut stale = PrivateTempCleanup(Vec::new());
        assert!(!plant(&mut stale, &planted, true));
        assert!(stale.0.is_empty());
        let first = private_temp_dir("gd-agent-build-").unwrap();
        let second = private_temp_dir("gd-agent-build-").unwrap();
        let first_path = first.path().to_path_buf();
        let second_path = second.path().to_path_buf();
        assert_ne!(first_path, second_path);
        for path in [&first_path, &second_path] {
            assert_ne!(path, &planted);
            assert!(path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("gd-agent-build-"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o700
                );
            }
        }
        drop(first);
        drop(second);
        assert!(!first_path.exists());
        assert!(!second_path.exists());
        if owned {
            assert_eq!(
                std::fs::read_to_string(planted.join("Dockerfile")).unwrap(),
                "PLANTED"
            );
        }
    }

    #[test]
    fn private_temp_script_keeps_suffix_body_and_mode() {
        let planted =
            std::env::temp_dir().join(format!("gd-task-task-abc-{}.mjs", std::process::id()));
        let mut cleanup = PrivateTempCleanup(Vec::new());
        let owned = plant(&mut cleanup, &planted, false);
        let mut stale = PrivateTempCleanup(Vec::new());
        assert!(!plant(&mut stale, &planted, false));
        assert!(stale.0.is_empty());
        let first = write_temp_script("gd-task-", ".mjs", "BODY", false).unwrap();
        cleanup.0.push(first.clone());
        let second = write_temp_script("gd-task-", ".mjs", "BODY", false).unwrap();
        cleanup.0.push(second.clone());
        let command = write_temp_script("gd-x-", ".command", "#!/bin/bash\n", true).unwrap();
        cleanup.0.push(command.clone());
        assert_ne!(first, second);
        assert_ne!(first, planted);
        assert_ne!(second, planted);
        for (path, suffix, body) in [
            (&first, ".mjs", "BODY"),
            (&second, ".mjs", "BODY"),
            (&command, ".command", "#!/bin/bash\n"),
        ] {
            assert!(path.exists());
            assert!(path.to_string_lossy().ends_with(suffix));
            assert_eq!(std::fs::read_to_string(path).unwrap(), body);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for (path, mode) in [(&first, 0o600), (&second, 0o600), (&command, 0o700)] {
                assert_eq!(
                    std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    mode
                );
            }
        }
        if owned {
            assert_eq!(std::fs::read_to_string(&planted).unwrap(), "PLANTED");
        }
    }

    #[test]
    fn mount_source_posix_is_unchanged() {
        // On non-Windows this is identity for either runtime.
        assert_eq!(to_mount_source("/home/u/wt", "docker"), "/home/u/wt");
        assert_eq!(to_mount_source("/home/u/wt", "podman"), "/home/u/wt");
    }

    #[cfg(windows)]
    #[test]
    fn mount_source_windows_form_is_runtime_specific() {
        // Docker Desktop wants //c/..., Podman (WSL) wants /mnt/c/...
        assert_eq!(to_mount_source("C:\\Temp\\x", "docker"), "//c/Temp/x");
        assert_eq!(to_mount_source("C:\\Temp\\x", "podman"), "/mnt/c/Temp/x");
        assert_eq!(to_mount_source("D:\\a\\b\\c", "podman"), "/mnt/d/a/b/c");
    }

    #[test]
    fn build_run_args_mounts_workspace_and_home_then_inner() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:\\data\\agent-home\\s1\\claude"
        } else {
            "/data/agent-home/s1/claude"
        });
        let inner = vec!["-p".to_string(), "--resume".to_string(), "s1".to_string()];
        let args = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "gd-agent-s1",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert_eq!(args[0], "run");
        assert!(args.contains(&"--rm".to_string()));
        assert!(args.contains(&"node".to_string())); // runs as non-root
        assert!(args.iter().any(|a| a.ends_with(":/workspace")));
        assert!(args.iter().any(|a| a.ends_with(":/home/node/.claude")));
        // Codex mounts its home at ~/.codex instead.
        let codex = build_run_args(
            "docker",
            "codex",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(codex.iter().any(|a| a.ends_with(":/home/node/.codex")));
        // opencode mounts its XDG data dir.
        let oc = build_run_args(
            "docker",
            "opencode",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(oc
            .iter()
            .any(|a| a.ends_with(":/home/node/.local/share/opencode")));
        assert!(args.contains(&IMAGE.to_string()));
        // After IMAGE: the agent CLI command name, then its inner args (the node base
        // entrypoint would otherwise run `node` on a bare `-p …`).
        let img = args.iter().position(|a| a == IMAGE).unwrap();
        assert_eq!(args[img + 1], "claude");
        assert_eq!(&args[img + 2..], &inner[..]);
    }

    #[test]
    fn copilot_passes_token_env_by_name_only() {
        let home = PathBuf::from("/data/agent-home/s1/copilot");
        let inner = vec!["-p".to_string(), "hi".to_string()];
        let cp = build_run_args(
            "docker",
            "copilot",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        // Token is passed through by NAME (no `=value`) so it never lands in argv.
        let e = cp.iter().position(|a| a == "-e").expect("has -e");
        assert_eq!(cp[e + 1], "COPILOT_GITHUB_TOKEN");
        assert!(!cp.iter().any(|a| a.contains("COPILOT_GITHUB_TOKEN=")));
        // Copilot's home mounts at ~/.copilot (for its session-store.db).
        assert!(cp.iter().any(|a| a.ends_with(":/home/node/.copilot")));
        // The CLI command name is prepended after IMAGE.
        let img = cp.iter().position(|a| a == IMAGE).unwrap();
        assert_eq!(cp[img + 1], "copilot");
        // Other agents get no token env passthrough.
        let claude = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(!claude.iter().any(|a| a == "COPILOT_GITHUB_TOKEN"));
    }

    #[test]
    fn mounts_global_skills_read_only_at_agent_dir() {
        let home = PathBuf::from("/data/agent-home/s1/x");
        let inner = vec!["-p".to_string()];
        let src = if cfg!(windows) {
            "C:\\Users\\u\\.agents\\skills"
        } else {
            "/home/u/.agents/skills"
        };
        // Claude reads only ~/.claude/skills; the mount is read-only.
        let cl = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            Some(src),
            None,
            &[],
            &inner,
        );
        assert!(cl
            .iter()
            .any(|a| a.ends_with(":/home/node/.claude/skills:ro")));
        // Every other agent reads the vendor-neutral ~/.agents/skills.
        let cx = build_run_args(
            "docker",
            "codex",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            Some(src),
            None,
            &[],
            &inner,
        );
        assert!(cx
            .iter()
            .any(|a| a.ends_with(":/home/node/.agents/skills:ro")));
        // No source → no skills mount at all.
        let none = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(!none.iter().any(|a| a.contains("/skills:ro")));
    }

    #[test]
    fn every_agents_run_mounts_the_npm_cache_ahead_of_the_image() {
        let home = PathBuf::from("/data/agent-home/s1/home");
        let inner = vec!["run".to_string()];
        let cache = if cfg!(windows) {
            "C:\\data\\agent-home\\s1\\npm"
        } else {
            "/data/agent-home/s1/npm"
        };
        let limit = ("MCP_TIMEOUT", "120000".to_string());
        let config = (
            "OPENCODE_CONFIG",
            "/home/node/.local/share/opencode/opencode-mcp.json".to_string(),
        );
        for runtime in ["docker", "podman"] {
            // Read-write (no :ro).
            let mount = format!("{}:/home/node/.npm", to_mount_source(cache, runtime));
            for (agent, filled) in [
                ("claude", [limit.clone()]),
                ("codex", [config.clone()]),
                ("copilot", [config.clone()]),
                ("opencode", [config.clone()]),
            ] {
                for env in [&filled[..0], &filled[..]] {
                    let a = build_run_args(
                        runtime,
                        agent,
                        &Workspace::at("/repos/wt"),
                        &home,
                        "n",
                        IMAGE,
                        None,
                        Some(cache),
                        env,
                        &inner,
                    );
                    let who = format!("{runtime}, {agent}, {env:?}: {a:?}");
                    let pair = a.windows(2).position(|w| w == ["-v", mount.as_str()]);
                    let image = a.iter().position(|arg| arg == IMAGE);
                    assert!(pair.is_some(), "no mount: {who}");
                    // The engine hands what follows the image to the command.
                    assert!(pair < image, "after the image: {who}");
                }
            }
        }
    }

    #[test]
    fn sets_container_env_and_mounts_no_npm_cache_without_a_source() {
        let home = PathBuf::from("/data/agent-home/s1/opencode");
        let inner = vec!["run".to_string()];
        let env = [(
            "OPENCODE_CONFIG",
            "/home/node/.local/share/opencode/opencode-mcp.json".to_string(),
        )];
        let a = build_run_args(
            "docker",
            "opencode",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &env,
            &inner,
        );
        // container env is `-e KEY=VALUE` (a path, in argv — it's not a secret).
        assert!(a
            .iter()
            .any(|m| m == "OPENCODE_CONFIG=/home/node/.local/share/opencode/opencode-mcp.json"));
        // None → neither appears.
        let none = build_run_args(
            "docker",
            "opencode",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(!none.iter().any(|m| m.ends_with(":/home/node/.npm")));
        assert!(!none.iter().any(|m| m.starts_with("OPENCODE_CONFIG=")));
    }

    #[test]
    fn container_mcp_config_paths_match_agent_dotdirs() {
        assert_eq!(
            container_mcp_config("claude").unwrap(),
            ("mcp.json", "/home/node/.claude/mcp.json".to_string())
        );
        assert_eq!(
            container_mcp_config("codex").unwrap(),
            ("config.toml", "/home/node/.codex/config.toml".to_string())
        );
        assert_eq!(
            container_mcp_config("copilot").unwrap(),
            (
                "mcp-config.json",
                "/home/node/.copilot/mcp-config.json".to_string()
            )
        );
        assert_eq!(
            container_mcp_config("opencode").unwrap(),
            (
                "opencode-mcp.json",
                "/home/node/.local/share/opencode/opencode-mcp.json".to_string()
            )
        );
        assert!(container_mcp_config("nope").is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_podman_adds_keep_id_docker_does_not() {
        let home = PathBuf::from("/data/agent-home/s1/claude");
        let inner = vec!["-p".to_string()];
        let podman = build_run_args(
            "podman",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(podman.iter().any(|a| a == "--userns=keep-id"));
        let docker = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        );
        assert!(!docker.iter().any(|a| a == "--userns=keep-id"));
    }

    #[test]
    fn choose_prefers_the_ready_engine_holding_the_image() {
        // The preferred candidate, ready and holding the image, wins outright.
        assert_eq!(choose(&[(true, true), (true, true)]), Choice::WithImage(0));
        // A stopped engine yields to a running one, image or not.
        assert_eq!(
            choose(&[(false, false), (true, true)]),
            Choice::WithImage(1)
        );
        assert_eq!(
            choose(&[(false, false), (true, false)]),
            Choice::ReadyNoImage(1)
        );
        // Between two ready engines the image decides — images are per-engine, so
        // running on the one that lacks it would launch nothing.
        assert_eq!(choose(&[(true, false), (true, true)]), Choice::WithImage(1));
        // No engine holds the image → the first ready one (build/Test shell land there).
        assert_eq!(
            choose(&[(true, false), (true, false)]),
            Choice::ReadyNoImage(0)
        );
        // Installed but nothing running → the first installed names the message.
        assert_eq!(
            choose(&[(false, false), (false, false)]),
            Choice::NotReady(0)
        );
        // Nothing installed at all.
        assert_eq!(choose(&[]), Choice::Missing);
    }

    #[test]
    fn verdict_carries_the_chosen_candidate_not_the_first() {
        // Stopped Docker beside a running Podman that holds the image: the pick must
        // carry slot 1's binary and name, so the run lands on the engine that answered.
        let candidates = vec![
            (PathBuf::from("dk"), "docker".to_string()),
            (PathBuf::from("pm"), "podman".to_string()),
        ];
        match verdict(candidates, &[(false, false), (true, true)]) {
            RuntimePick::WithImage(bin, name) => {
                assert_eq!(bin, PathBuf::from("pm"));
                assert_eq!(name, "podman");
            }
            other => panic!("expected WithImage(podman), got {other:?}"),
        }
    }

    #[test]
    fn cache_entry_expires_at_the_ttl_boundary() {
        let at = Instant::now();
        assert!(cache_entry_fresh(at, at, CANDIDATE_TTL));
        assert!(cache_entry_fresh(
            at,
            at + CANDIDATE_TTL - Duration::from_millis(1),
            CANDIDATE_TTL
        ));
        // The boundary is exclusive, so a just-installed engine is rediscovered no
        // later than the status view's next recovery poll.
        assert!(!cache_entry_fresh(at, at + CANDIDATE_TTL, CANDIDATE_TTL));
        // A clock that appears to move backwards reads as fresh, never as expired.
        assert!(cache_entry_fresh(
            at + Duration::from_secs(1),
            at,
            CANDIDATE_TTL
        ));
    }

    #[test]
    fn settled_runtime_memo_is_read_until_invalidated_or_expired() {
        remember_settled_runtime(Path::new("pm"), "podman");
        assert_eq!(
            settled_runtime(),
            Some((PathBuf::from("pm"), "podman".to_string()))
        );
        forget_settled_runtime();
        assert_eq!(settled_runtime(), None);
        // An entry older than the TTL reads as absent, so a stopped preferred engine is
        // re-probed on the next window rather than the fallback pick riding forever.
        let old = Instant::now()
            .checked_sub(CANDIDATE_TTL)
            .expect("host uptime exceeds the TTL, so the expiry arm must run");
        if let Ok(mut m) = settled_runtime_memo().lock() {
            *m = Some((old, (PathBuf::from("pm"), "podman".to_string())));
        }
        assert_eq!(settled_runtime(), None);
        forget_settled_runtime();
    }

    /// The forget empties a fresh cached miss and a fresh hit alike. Every read is of the
    /// raw slots, so no TTL decides either side of the forget.
    #[test]
    fn forgetting_the_runtime_candidates_leaves_every_slot_cold() {
        let _memos = LOOKUP_MEMO_TEST_LOCK.blocking_lock();
        seed_runtime_candidate(0, None);
        seed_runtime_candidate(1, Some((PathBuf::from("pm"), "podman".to_string())));
        let seeded: Vec<Option<bool>> = candidate_cache()
            .lock()
            .unwrap()
            .iter()
            .map(|s| s.as_ref().map(|(_, v)| v.is_some()))
            .collect();
        assert_eq!(
            seeded,
            [Some(false), Some(true)],
            "each slot holds its seeded value"
        );
        forget_runtime_candidates();
        assert!(runtime_candidates_empty(), "a runtime slot stayed cached");
    }

    #[test]
    fn runtime_label_names_the_engine() {
        assert_eq!(runtime_label("podman"), "Podman");
        assert_eq!(runtime_label("docker"), "Docker");
    }

    #[test]
    fn container_name_is_stable_and_prefixed() {
        assert_eq!(container_name("abc123"), "gd-agent-abc123");
    }

    #[test]
    fn test_container_name_is_stable_prefixed_and_path_normalized() {
        let a = test_container_name("C:\\repos\\wt");
        assert!(a.starts_with("gd-test-"));
        assert_eq!(a.len(), "gd-test-".len() + 16); // 16 hex chars

        // Deterministic across calls, and Windows/POSIX + case variants collapse
        // to the same name (so re-opening Test finds the same container).
        assert_eq!(a, test_container_name("C:\\repos\\wt"));
        assert_eq!(a, test_container_name("c:/repos/wt"));
        // Different worktrees get different names.
        assert_ne!(a, test_container_name("C:\\repos\\other"));
    }

    #[test]
    fn parse_port_spec_accepts_port_and_mapping() {
        // A bare port publishes host→container 1:1.
        assert_eq!(parse_port_spec("5173").unwrap(), (5173, 5173));
        // host:container remaps a busy host port; surrounding whitespace is trimmed.
        assert_eq!(parse_port_spec(" 5174:5173 ").unwrap(), (5174, 5173));
        // Reject port 0, out-of-range, non-numeric, and a half-bad mapping — none of
        // these may reach the engine argv.
        assert!(parse_port_spec("0").is_err());
        assert!(parse_port_spec("99999").is_err());
        assert!(parse_port_spec("abc").is_err());
        assert!(parse_port_spec("5173:abc").is_err());
        assert!(parse_port_spec("").is_err());
    }

    /// Docker gives a port of this computer out once, whatever it leads to.
    #[test]
    fn a_port_of_this_computer_is_published_once() {
        let of = |specs: &[&str]| {
            let specs: Vec<String> = specs.iter().map(|one| one.to_string()).collect();
            published_ports(&specs)
        };
        for (specs, port) in [
            (vec!["5173", "5173"], 5173),
            (vec!["5173:80", "3000", " 5173:81"], 5173),
            (vec!["8080:80", "8080"], 8080),
        ] {
            match of(&specs) {
                Err(AppError::InvalidArgument(why)) => assert_eq!(
                    why,
                    format!("Port {port} is listed twice. List each port of this computer once.")
                ),
                other => panic!("{specs:?}: {other:?}"),
            }
        }
        let (args, taken) = of(&["5173", "5174:5173"]).unwrap();
        assert_eq!(
            args,
            ["-p", "127.0.0.1:5173:5173", "-p", "127.0.0.1:5174:5173"]
        );
        assert_eq!(taken, [5173, 5174]);
        assert_eq!(of(&[]).unwrap(), (Vec::new(), Vec::new()));
    }

    #[test]
    fn render_dockerfile_selects_node_and_providers() {
        let df = render_dockerfile("24", &["claude".into(), "codex".into()]).unwrap();
        assert!(df.contains("FROM node:24-slim"));
        assert!(df.contains("@anthropic-ai/claude-code"));
        assert!(df.contains("@openai/codex"));
        assert!(df.contains("ca-certificates")); // TLS roots, else the agents fail

        // A codex-only image omits the claude package + its dotdir.
        let codex_only = render_dockerfile("22", &["codex".into()]).unwrap();
        assert!(codex_only.contains("FROM node:22-slim"));
        assert!(codex_only.contains("@openai/codex"));
        assert!(!codex_only.contains("claude-code"));
        // opencode is container-capable: its npm package + deep XDG dotdir, and the
        // whole-home chown that makes that deep dir usable by the `node` user.
        let oc = render_dockerfile("24", &["opencode".into()]).unwrap();
        assert!(oc.contains("npm install -g @opencode/cli@2 "));
        assert!(!oc.contains("opencode-ai"));
        // Mixed with others, the package list stays sorted and carries the 2.x pin.
        let mixed = render_dockerfile("24", &["opencode".into(), "claude".into()]).unwrap();
        assert!(mixed.contains("npm install -g @anthropic-ai/claude-code @opencode/cli@2 "));
        assert!(!mixed.contains("opencode-ai"));
        assert!(oc.contains("/home/node/.local/share/opencode"));
        assert!(oc.contains("chown -R node:node /home/node"));
        // Copilot is now container-capable too (npm package + its dotdir); it auths
        // from an env token rather than a mounted creds file.
        let cp = render_dockerfile("24", &["copilot".into()]).unwrap();
        assert!(cp.contains("@github/copilot"));
        assert!(cp.contains("/home/node/.copilot"));
        // Bad inputs rejected: non-numeric version, empty set, unknown agent.
        assert!(render_dockerfile("24; rm -rf /", &["claude".into()]).is_err());
        assert!(render_dockerfile("24", &[]).is_err());
        assert!(render_dockerfile("24", &["cursor".into()]).is_err());
    }

    #[test]
    fn config_signature_is_order_independent() {
        assert_eq!(
            config_signature("24", &["codex".into(), "claude".into()]),
            config_signature("24", &["claude".into(), "codex".into()])
        );
        assert_eq!(
            config_signature("24", &["claude".into(), "codex".into()]),
            "node24-claude-codex"
        );
    }

    #[test]
    fn config_signature_tags_opencode_with_its_generation() {
        assert_eq!(
            config_signature("24", &["opencode".into()]),
            "node24-opencode@2"
        );
        assert_eq!(
            config_signature("24", &["opencode".into(), "claude".into()]),
            "node24-claude-opencode@2"
        );
        assert_eq!(
            config_signature("24", &["claude".into(), "opencode".into()]),
            "node24-claude-opencode@2"
        );
        assert_eq!(
            config_signature("24", &["opencode".into(), "opencode".into()]),
            "node24-opencode@2"
        );
    }

    #[test]
    fn opencode_image_state_classifies_labels() {
        use OpencodeImage::*;
        for (label, want) in [
            (None, Unreadable),
            (Some(""), Outdated),
            (Some("<no value>"), Outdated),
            (Some("node24-opencode"), Outdated),
            (Some("node24-claude-opencode"), Outdated),
            (Some("node24-opencode@3"), Outdated),
            (Some("node24-claude"), Outdated),
            (Some("node24-claude-opencode@2"), Current),
            (Some("node24-opencode@2-codex"), Current),
            (Some("opencode@2-node24"), Current),
        ] {
            assert_eq!(opencode_image_state(label), want, "label {label:?}");
        }
    }

    #[test]
    fn label_token_rule_reads_generation_tagged_agents() {
        let sig = "node24-claude-opencode@2";
        assert!(label_has_agent(sig, "opencode"));
        assert!(label_has_agent(sig, "claude"));
        assert!(!label_has_agent(sig, "codex"));
        assert!(label_has_agent("node24-opencode", "opencode"));
        assert!(!label_has_agent("node24-opencodex", "opencode"));
        // An unlabelled image stays lenient for every agent.
        assert!(label_has_agent("", "codex"));
        assert!(label_has_agent("", "opencode"));
    }

    #[test]
    fn opencode_outdated_needs_a_read_label_naming_old_opencode() {
        assert!(!opencode_outdated_from(false, Some("node24-opencode")));
        assert!(!opencode_outdated_from(true, Some("node24-claude")));
        assert!(opencode_outdated_from(true, Some("node24-opencode")));
        assert!(opencode_outdated_from(
            true,
            Some("node24-claude-opencode@3")
        ));
        assert!(!opencode_outdated_from(true, Some("node24-opencode@2")));
        assert!(!opencode_outdated_from(true, Some("")));
        assert!(!opencode_outdated_from(true, None));
    }

    #[test]
    fn container_status_wire_keys_are_camel_case() {
        let status = ContainerStatus {
            runtime: Some("docker".into()),
            ready: true,
            image_present: true,
            image_matches: false,
            opencode_outdated: true,
        };
        let v = serde_json::to_value(&status).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "imageMatches",
                "imagePresent",
                "opencodeOutdated",
                "ready",
                "runtime"
            ]
        );
        assert_eq!(v["opencodeOutdated"], serde_json::Value::Bool(true));
        assert!(v.get("opencode_outdated").is_none());
        assert!(v.get("image_present").is_none());
    }

    #[test]
    fn run_args_full_forwards_env_by_name_after_valued_env() {
        let home = PathBuf::from("/data/agent-home/s1/opencode");
        let inner = vec!["run".to_string()];
        let env = [
            ("OPENCODE_CONFIG", "/x/opencode-mcp.json".to_string()),
            ("OPENCODE_DISABLE_MODELS_FETCH", "1".to_string()),
        ];
        for runtime in ["docker", "podman"] {
            for env in [&env[..], &[]] {
                let plain = build_run_args(
                    runtime,
                    "opencode",
                    &Workspace::at("/repos/wt"),
                    &home,
                    "n",
                    IMAGE,
                    None,
                    None,
                    env,
                    &inner,
                );
                let none = build_run_args_full(
                    runtime,
                    "opencode",
                    &Workspace::at("/repos/wt"),
                    &home,
                    "n",
                    IMAGE,
                    None,
                    None,
                    env,
                    &[],
                    &inner,
                );
                let mut want: Vec<&str> = vec!["run", "--rm", "-i", "--name", "n"];
                if !env.is_empty() {
                    want.extend([
                        "-e",
                        "OPENCODE_CONFIG=/x/opencode-mcp.json",
                        "-e",
                        "OPENCODE_DISABLE_MODELS_FETCH=1",
                    ]);
                }
                if cfg!(target_os = "linux") && runtime == "podman" {
                    want.push("--userns=keep-id");
                }
                want.extend([
                    "--user",
                    "node",
                    "-w",
                    "/workspace",
                    "-v",
                    "/repos/wt:/workspace",
                    "--mount",
                    "type=bind,source=/repos/wt/.git,target=/workspace/.git,readonly",
                    "-v",
                    "/data/agent-home/s1/opencode:/home/node/.local/share/opencode",
                    "--cap-drop",
                    "ALL",
                    "--security-opt",
                    "no-new-privileges",
                    "--memory",
                    "4g",
                    "--pids-limit",
                    "1024",
                    "gitdesktop-agent:latest",
                    "opencode",
                    "run",
                ]);
                assert_eq!(plain, want, "{runtime}");
                assert_eq!(none, want, "an empty by-name list adds nothing");
                let a = build_run_args_full(
                    runtime,
                    "opencode",
                    &Workspace::at("/repos/wt"),
                    &home,
                    "n",
                    IMAGE,
                    None,
                    None,
                    env,
                    &["OPENCODE_CONFIG_CONTENT"],
                    &inner,
                );
                let at: Vec<usize> = a
                    .iter()
                    .enumerate()
                    .filter(|(_, x)| *x == "OPENCODE_CONFIG_CONTENT")
                    .map(|(i, _)| i)
                    .collect();
                assert_eq!(at.len(), 1, "forwarded exactly once");
                let i = at[0];
                assert_eq!(a[i - 1], "-e");
                assert!(!a.iter().any(|x| x.contains("OPENCODE_CONFIG_CONTENT=")));
                for (k, v) in env {
                    let kv = a.iter().position(|x| *x == format!("{k}={v}")).unwrap();
                    assert!(kv < i, "after every K=V pair");
                }
                let user = a.iter().position(|x| x == "--user").unwrap();
                assert!(i < user, "before --user");
                if let Some(keep) = a.iter().position(|x| x == "--userns=keep-id") {
                    assert!(i < keep, "before the keep-id flag");
                }
                // Removing the pair gives back the plain argv.
                let mut stripped = a.clone();
                stripped.drain(i - 1..=i);
                assert_eq!(stripped, plain);
            }
        }
    }

    /// A container's whole argv over `workspace`.
    fn run_over(runtime: &str, workspace: Workspace) -> Vec<String> {
        let home = Path::new("/data/agent-home/s1/claude");
        let inner = ["-p".to_string()];
        build_run_args(
            runtime,
            "claude",
            &workspace,
            home,
            "n",
            IMAGE,
            None,
            None,
            &[],
            &inner,
        )
    }

    /// The whole argv with `folder` attached, `mount` right after the workspace's own mounts.
    fn assert_attached(runtime: &str, folder: &str, mount: &str) {
        let mut want: Vec<&str> = vec!["run", "--rm", "-i", "--name", "n"];
        if cfg!(target_os = "linux") && runtime == "podman" {
            want.push("--userns=keep-id");
        }
        want.extend([
            "--user",
            "node",
            "-w",
            "/workspace",
            "-v",
            "/repos/wt:/workspace",
            "--mount",
            "type=bind,source=/repos/wt/.git,target=/workspace/.git,readonly",
            "-v",
            mount,
            "-v",
            "/data/agent-home/s1/claude:/home/node/.claude",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--memory",
            "4g",
            "--pids-limit",
            "1024",
            IMAGE,
            "claude",
            "-p",
        ]);
        let workspace = Workspace::at("/repos/wt").with_attachments(Some(Path::new(folder)));
        assert_eq!(run_over(runtime, workspace), want, "{runtime}");
    }

    #[test]
    fn a_container_reads_its_attached_files_and_cant_change_them() {
        for runtime in ["docker", "podman"] {
            let folder = "/u/Doe, Jo/agent-attached/s1";
            assert_attached(runtime, folder, &format!("{folder}:/attachments:ro"));
            let plain = || Workspace::at("/repos/wt");
            let none = run_over(runtime, plain().with_attachments(None));
            assert_eq!(none, run_over(runtime, plain()), "{runtime}");
            let attached = plain().with_attachments(Some(Path::new(folder)));
            let shell = shell_run_args(runtime, &attached, "n".into(), Vec::new(), IMAGE.into());
            assert!(!shell.iter().any(|arg| arg.contains(ATTACHMENTS)));
        }
    }

    #[cfg(windows)]
    #[test]
    fn attached_files_on_a_windows_drive_are_mounted_as_each_engine_spells_it() {
        for (runtime, mount) in [
            ("docker", "//c/Users/Doe, Jo/s1:/attachments:ro"),
            ("podman", "/mnt/c/Users/Doe, Jo/s1:/attachments:ro"),
        ] {
            assert_attached(runtime, r"C:\Users\Doe, Jo\s1", mount);
        }
    }

    #[test]
    fn a_test_shell_can_always_write_to_the_folder() {
        for path in ["/repos/wt", "/u/Doe, Jo/wt"] {
            for runtime in ["docker", "podman"] {
                let shell = |workspace: Workspace| {
                    shell_run_args(runtime, &workspace, "n".into(), Vec::new(), IMAGE.into())
                };
                let held = shell(Workspace::at(path).mounted_read_only(true));
                assert!(held.contains(&format!("{path}:/workspace")), "{held:?}");
                assert_eq!(held, shell(Workspace::at(path)));
            }
        }
    }

    #[test]
    fn a_test_shell_mounts_the_git_file_read_only() {
        let wt = if cfg!(windows) { "C:\\d\\wt" } else { "/d/wt" };
        for (runtime, source) in [("docker", "//c/d/wt"), ("podman", "/mnt/c/d/wt")] {
            let source = if cfg!(windows) { source } else { "/d/wt" };
            let ports = vec!["-p".to_string(), "127.0.0.1:1:1".to_string()];
            let args = shell_run_args(
                runtime,
                &Workspace::at(wt),
                "gd-test-1".into(),
                ports,
                IMAGE.into(),
            );
            let folder = format!("{source}:/workspace");
            let git_file =
                format!("type=bind,source={source}/.git,target=/workspace/.git,readonly");
            let want = [
                "run",
                "-it",
                "--rm",
                "--name",
                "gd-test-1",
                "-p",
                "127.0.0.1:1:1",
                "-v",
                &folder,
                "--mount",
                &git_file,
                "-w",
                "/workspace",
                IMAGE,
                "bash",
            ];
            assert_eq!(args, want, "{runtime}");
        }
        // A path `--mount` would need quotes for.
        for wt in ["/u/Doe, Jo/wt", "/u/a\"b/wt"] {
            let want = [
                "-v".to_string(),
                format!("{wt}:/workspace"),
                "-v".to_string(),
                format!("{wt}/.git:/workspace/.git:ro"),
            ];
            assert_eq!(Workspace::at(wt).mounts("docker"), want);
        }
    }

    #[test]
    fn only_a_container_with_the_git_file_mounted_is_reconnected() {
        let read = |code, text: &str| Ok((code, text.to_string()));
        let mounted = |code, text: &str| mounts_git_file(&read(code, text));
        assert_eq!(mounted(0, "/workspace /workspace/.git \n"), Some(true));
        assert_eq!(mounted(0, "/workspace/.git /workspace \n"), Some(true));
        assert_eq!(mounted(0, "/workspace \n"), Some(false));
        assert_eq!(mounted(0, "/workspace /workspace/.github \n"), Some(false));
        assert_eq!(mounted(1, "/workspace /workspace/.git \n"), None);
        let no_engine = Err(AppError::Command("no engine".into()));
        assert_eq!(mounts_git_file(&no_engine), None);

        let refusal = |inspected| reconnect_refusal(&inspected).map(|e| e.to_string());
        assert_eq!(refusal(read(0, "/workspace/.git \n")), None);
        let older = refusal(read(0, "/workspace \n")).unwrap();
        assert!(
            older.contains("an earlier version of GitDesktop"),
            "{older}"
        );
        for failed in [read(1, "no such object\n"), Err(AppError::Timeout(20))] {
            let unknown = refusal(failed).unwrap();
            assert!(
                unknown.contains("couldn't check the container"),
                "{unknown}"
            );
        }
    }

    /// The mounts and the git layer against a real engine: the exact `.git` holds, a Test
    /// shell reconnects only to a container that has the mount, and a repository put in
    /// place through another spelling of the name runs nothing here.
    #[tokio::test]
    #[ignore = "live: starts Docker containers from node:20-slim; run it with --ignored"]
    async fn a_container_cannot_change_how_git_runs_here() {
        use crate::git::container_worktree::{base_dir, unmark};
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        use crate::git::worktree::remove_worktree;
        use crate::live::commit_turn;
        const NODE: &str = "node:20-slim";
        const STEP: Duration = Duration::from_secs(60);

        let candidates = runtime_candidates().await;
        let Some((docker, _)) = candidates.iter().find(|(_, rt)| rt == "docker") else {
            println!("skipped: Docker isn't installed");
            return;
        };
        if !matches!(
            run_capture(docker, &["image", "inspect", NODE], STEP).await,
            Ok((0, _))
        ) {
            println!("skipped: Docker isn't running, or {NODE} isn't on this computer");
            return;
        }
        let run = |flags: &[&str], workspace: &Workspace, script: &str| {
            let mut args: Vec<String> = ["run", "--rm", "--network", "none"]
                .iter()
                .chain(flags)
                .map(|s| s.to_string())
                .collect();
            args.extend(workspace.mounts("docker"));
            args.extend(["-w", "/workspace", NODE, "sh", "-c", script].map(String::from));
            async move {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                run_capture(docker, &args, STEP).await.unwrap()
            }
        };
        let git = |cwd: &str, args: &[&str]| {
            let (cwd, args) = (cwd.to_string(), args.join("\n"));
            async move {
                let args: Vec<&str> = args.split('\n').collect();
                run_git(Some(&cwd), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
                    .stdout_lossy()
                    .trim()
                    .to_string()
            }
        };

        let outer = tempfile::tempdir().unwrap();
        let repo = outer.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        let repo = repo.to_string_lossy().into_owned();
        let settle = |config: PathBuf, more: &str| {
            let mut text = std::fs::read_to_string(&config).unwrap();
            text.push_str("[user]\n\tname = Test\n\temail = test@example.com\n");
            text.push_str(more);
            std::fs::write(config, text).unwrap();
        };
        git(&repo, &["init", "-q", "-b", "main"]).await;
        settle(Path::new(&repo).join(".git/config"), "");
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-q", "-m", "base"]).await;
        let base = base_dir().unwrap();
        assert!(base.starts_with(std::env::temp_dir()), "{}", base.display());
        let wt = base.join("worktrees/00000000000011fe/11fe");
        let wt = wt.to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "-b", "s", &wt]).await;
        let pointer = std::fs::read_to_string(Path::new(&wt).join(".git")).unwrap();

        crate::git::container_worktree::session_made(&wt, &repo);
        let workspace = prepare_workspace(&wt).unwrap();
        let tries =
            "rm -f .git; echo rm=$?; mv .git x; echo mv=$?; (echo no > .git); echo write=$?; \
                     echo by-agent > new.txt; echo other=$?";
        for user in ["node", "root"] {
            let (_, said) = run(&["--user", user], &workspace, tries).await;
            println!("{user}: {}", said.replace('\n', " | "));
            for want in ["rm=1", "mv=1", "write=2", "other=0"] {
                assert!(said.contains(want), "{user}, {want}: {said}");
            }
        }
        assert_eq!(
            std::fs::read_to_string(Path::new(&wt).join(".git")).unwrap(),
            pointer
        );
        assert!(Path::new(&wt).join("new.txt").exists());

        // A Test shell: an older version's container, then one with the mount, then none.
        let name = test_container_name(&wt);
        let folder = format!("{}:/workspace", to_mount_source(&wt, "docker"));
        let [_, _, mount, git_file] = workspace.mounts("docker");
        for mounts in [vec!["-v", &folder], vec!["-v", &folder, &mount, &git_file]] {
            let mut start = vec!["run", "-d", "--rm", "--network", "none", "--name", &name];
            start.extend(&mounts);
            start.extend([NODE, "sleep", "60"]);
            let (code, said) = run_capture(docker, &start, STEP).await.unwrap();
            assert_eq!(code, 0, "{said}");
            let shell = container_shell_command(&wt, &[]).await;
            let _ = run_capture(docker, &["rm", "-f", &name], STEP).await;
            match (mounts.len(), shell) {
                (2, Err(e)) => {
                    println!("reconnect to an older container: {e}");
                    assert!(e.to_string().contains("an earlier version of GitDesktop"));
                }
                (4, Ok((_, args, _))) => assert_eq!(args[..2], ["exec", "-it"]),
                (n, got) => panic!("{n} mount words: {got:?}"),
            }
        }
        let (_, args, _) = container_shell_command(&wt, &[]).await.unwrap();
        assert_eq!(args.iter().filter(|a| **a == git_file).count(), 1);

        // Only a file system that ignores letter case has a second spelling.
        if cfg!(windows) {
            let state = crate::state::AppState::default();
            let marker = outer.path().join("marker");
            let own = outer.path().join("own");
            std::fs::create_dir(&own).unwrap();
            git(&own.to_string_lossy(), &["init", "-q", "-b", "own"]).await;
            let mark = marker.to_string_lossy().replace('\\', "/");
            let filter = format!("[filter \"z\"]\n\tclean = \"echo x >> '{mark}'; cat\"\n");
            settle(own.join(".git/config"), &filter);
            std::fs::create_dir_all(own.join(".git/info")).unwrap();
            std::fs::write(own.join(".git/info/attributes"), "* filter=z\n").unwrap();
            std::fs::rename(&own, Path::new(&wt).join("own")).unwrap();
            let swap = "rm -f .GIT; mv own/.git .GIT; echo swap=$?; rmdir own";
            let (_, said) = run(&["--user", "node"], &workspace, swap).await;
            println!("swap: {}", said.replace('\n', " | "));
            assert!(
                Path::new(&wt).join(".git").is_dir(),
                "control: the swap reached this computer: {said}"
            );

            let commit = commit_turn(&state, &wt, "turn").await.unwrap();
            assert!(!marker.exists(), "the commit ran the folder's filter");
            let tip = git(&repo, &["rev-parse", "refs/heads/s"]).await;
            assert_eq!(commit.as_deref(), Some(tip.as_str()));
            let files = git(&repo, &["ls-tree", "--name-only", &tip]).await;
            assert_eq!(files, "a.txt\nnew.txt");

            unmark(&wt);
            git(&wt, &["add", "-A"]).await;
            assert!(marker.exists(), "control: git alone runs the filter");
            println!("control: git alone ran the folder's filter");
            // Back on record through the main repository, as an earlier start left it.
            crate::git::container_worktree::known_container(&wt, &repo);
            // The next start puts the pointer back and keeps the agent's repository.
            let (_, args, _) = container_shell_command(&wt, &[]).await.unwrap();
            assert_eq!(args.iter().filter(|a| **a == git_file).count(), 1);
            let now = std::fs::read_to_string(Path::new(&wt).join(".git")).unwrap();
            assert_eq!(now, pointer);
            let aside = base.join("container-worktrees/replaced/00000000000011fe-11fe");
            assert!(aside.join("config").is_file());
            println!("a start put the pointer back");
            let gone = remove_worktree(&state, &repo, &wt, Some("s".into()), true, None).await;
            println!("discard: {gone:?}");
            assert!(gone.is_ok() && !Path::new(&wt).exists());
        }
        unmark(&wt);
        let _ = std::fs::remove_dir_all(Path::new(&wt).parent().unwrap());
    }

    #[test]
    fn session_side_container_names_are_distinct() {
        assert_eq!(probe_container_name("abc"), "gd-agent-abc-probe");
        assert_eq!(auth_import_container_name("abc"), "gd-agent-abc-auth");
        let names = [
            container_name("abc"),
            probe_container_name("abc"),
            auth_import_container_name("abc"),
        ];
        assert_ne!(names[0], names[1]);
        assert_ne!(names[0], names[2]);
        assert_ne!(names[1], names[2]);
    }

    #[test]
    fn auth_import_run_args_runs_the_import_in_the_session_setup() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:\\data\\agent-home\\abc\\opencode"
        } else {
            "/data/agent-home/abc/opencode"
        });
        let a = auth_import_run_args("docker", &Workspace::at("/repos/wt"), &home, "abc", IMAGE);
        let has_pair = |x: &str, y: &str| a.windows(2).any(|w| w[0] == x && w[1] == y);
        assert!(has_pair("--name", "gd-agent-abc-auth"));
        assert!(a.iter().any(|x| x == "-i"));
        assert!(has_pair("--user", "node"));
        assert!(has_pair("-w", "/workspace"));
        assert!(a
            .iter()
            .any(|x| x.ends_with(":/home/node/.local/share/opencode")));
        let env = auth_import_env();
        assert_eq!(env[..2], crate::opencode2::project_disable_env());
        assert_eq!(
            env[2..],
            [("OPENCODE_DISABLE_MODELS_FETCH", "1".to_string())]
        );
        let pairs: Vec<String> = env.iter().map(|(k, v)| format!("{k}={v}")).collect();
        let given: Vec<&str> = a
            .windows(2)
            .filter(|w| w[0] == "-e")
            .map(|w| w[1].as_str())
            .collect();
        assert_eq!(given, pairs);
        assert!(!a.iter().any(|x| x.starts_with("OPENCODE_CONFIG=")));
        assert!(!a.iter().any(|x| x.contains("/skills:ro")));
        assert!(!a.iter().any(|x| x.ends_with(":/home/node/.npm")));
        let tail: Vec<&str> = a[a.len() - 5..].iter().map(String::as_str).collect();
        assert_eq!(tail, [IMAGE, "opencode", "auth", "import", "--standalone"]);
    }

    const SENTINEL: &str = "GD-SENTINEL-NOT-A-KEY";

    #[test]
    fn credential_export_count_counts_well_formed_exports() {
        let one = format!(
            r#"[{{"id":"a","integrationID":"anthropic","label":"x","active":true,"value":{{"type":"key","key":"{SENTINEL}"}}}}]"#
        );
        assert_eq!(credential_export_count(one.as_bytes()).unwrap(), 1);
        let two = format!(
            r#"[{{"id":"a","integrationID":"anthropic","label":"x","active":true,"value":{{"type":"key","key":"{SENTINEL}"}}}},
               {{"id":"b","integrationID":"openai","label":"y","active":false,"value":{{"type":"oauth","access":"{SENTINEL}","refresh":"{SENTINEL}","expires":0}}}}]"#
        );
        assert_eq!(credential_export_count(two.as_bytes()).unwrap(), 2);
        assert_eq!(credential_export_count(b"[]").unwrap(), 0);
        assert_eq!(credential_export_count(b"  []\n").unwrap(), 0);
    }

    #[test]
    fn credential_export_count_errors_never_echo_the_payload() {
        let mut invalid_utf8 = vec![0xff, 0xfe, b'['];
        invalid_utf8.extend_from_slice(SENTINEL.as_bytes());
        let inputs: Vec<Vec<u8>> = vec![
            format!(r#"[{{"id":"a","integrationID":"x","value":"{SENTINEL}""#).into_bytes(),
            format!(r#"{{"id":"a","integrationID":"x","value":"{SENTINEL}"}}"#).into_bytes(),
            format!(r#"["{SENTINEL}"]"#).into_bytes(),
            invalid_utf8,
            format!(r#"[{{"id":"a","label":"x","value":"{SENTINEL}"}}]"#).into_bytes(),
            format!(r#"[{{"id":"a","integrationID":7,"value":"{SENTINEL}"}}]"#).into_bytes(),
            Vec::new(),
        ];
        for input in inputs {
            // Control: every non-empty row carries the sentinel, so an error that
            // echoed its input would fail the assertion below.
            if !input.is_empty() {
                assert!(String::from_utf8_lossy(&input).contains(SENTINEL));
            }
            let err = credential_export_count(&input).expect_err("malformed export");
            assert!(matches!(err, AppError::Command(_)));
            let text = err.to_string();
            assert!(!text.contains(SENTINEL), "error echoed the payload: {text}");
            assert!(text.contains("wasn't in the expected format"));
        }
    }

    #[test]
    fn remove_seeded_creds_removes_only_the_seeded_file() {
        let dir = private_temp_dir("gd-test-oc-home-").unwrap();
        let home = dir.path();
        let seeded = home.join("auth.json");
        // The file copy_sign_in writes for opencode.
        assert_eq!(
            host_creds("opencode").as_deref().and_then(Path::file_name),
            seeded.file_name()
        );
        std::fs::write(&seeded, "{}").unwrap();
        std::fs::write(home.join("opencode-mcp.json"), "{}").unwrap();
        std::fs::create_dir(home.join("nested")).unwrap();
        std::fs::write(home.join("nested").join("auth.json"), "{}").unwrap();
        assert!(opencode_home_is_fresh(home));
        assert!(remove_seeded_creds(home, "opencode").is_ok());
        assert!(!seeded.exists(), "the seeded file is gone");
        assert!(home.join("opencode-mcp.json").is_file());
        assert!(home.join("nested").join("auth.json").is_file());
        // A missing file is no error.
        assert!(remove_seeded_creds(home, "opencode").is_ok());
        // Copilot seeds nothing, so nothing is removed.
        std::fs::write(&seeded, "{}").unwrap();
        assert!(remove_seeded_creds(home, "copilot").is_ok());
        assert!(seeded.is_file());
        // A removal that fails for another reason reports it and leaves the entry.
        std::fs::remove_file(&seeded).unwrap();
        std::fs::create_dir(&seeded).unwrap();
        let err = remove_seeded_creds(home, "opencode").unwrap_err();
        assert_ne!(err.kind(), std::io::ErrorKind::NotFound);
        assert!(seeded.is_dir());
    }

    const NEW: &str = "the new content";

    /// A session's home for `agent` where a start is about to write the file `name`, this
    /// computer's sign-in in `host`, and a folder that no start may touch.
    struct Seat {
        dir: tempfile::TempDir,
        agent: &'static str,
        name: String,
        sign_in: bool,
    }

    /// One for each file a start writes: every agent's tools file, and the sign-in of those
    /// that have one.
    fn seats() -> Vec<Seat> {
        let mut seats = Vec::new();
        for agent in ["claude", "codex", "copilot", "opencode"] {
            let sign_in = sign_in_file(agent).map(|name| (name.to_string(), true));
            let tools = container_mcp_config(agent).map(|(name, _)| (name.to_string(), false));
            for (name, sign_in) in sign_in.into_iter().chain(tools) {
                let dir = private_temp_dir("gd-test-agent-home-").unwrap();
                for folder in ["home", "host", "outside"] {
                    std::fs::create_dir(dir.path().join(folder)).unwrap();
                }
                let seat = Seat {
                    dir,
                    agent,
                    name,
                    sign_in,
                };
                std::fs::write(seat.host(), NEW).unwrap();
                std::fs::write(seat.home().join("transcript"), "talk").unwrap();
                std::fs::write(seat.outside().join("kept"), "old").unwrap();
                seats.push(seat);
            }
        }
        assert_eq!(seats.len(), 7, "four tools files and three sign-ins");
        seats
    }

    impl Seat {
        fn home(&self) -> PathBuf {
            self.dir.path().join("home")
        }
        fn at(&self) -> PathBuf {
            self.home().join(&self.name)
        }
        fn host(&self) -> PathBuf {
            self.dir.path().join("host").join(&self.name)
        }
        fn outside(&self) -> PathBuf {
            self.dir.path().join("outside")
        }
        fn who(&self) -> String {
            format!("{}'s {}", self.agent, self.name)
        }
        fn in_home(&self) -> Vec<String> {
            let mut names: Vec<_> = std::fs::read_dir(self.home())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
        async fn put(&self) -> std::io::Result<()> {
            if self.sign_in {
                let copied = copy_sign_in_from(&self.host(), &self.home()).await?;
                assert!(copied, "{}: this computer has one", self.who());
                return Ok(());
            }
            crate::fsops::write_owner_only(&self.at(), NEW.as_bytes()).await
        }
        async fn start(&self) -> std::io::Result<()> {
            ready_home(&self.home(), self.agent)?;
            self.put().await
        }
        /// The new content is there as a plain file of its owner's, and nothing else changed.
        fn assert_written(&self, ended: std::io::Result<()>) {
            let who = self.who();
            let there = self.at().symlink_metadata().unwrap();
            assert!(there.is_file(), "{who}: not a plain file, {ended:?}");
            assert_eq!(std::fs::read_to_string(self.at()).unwrap(), NEW, "{who}");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(there.permissions().mode() & 0o777, 0o600, "{who}");
            }
            assert!(ended.is_ok(), "{who}: {ended:?}");
            let mut names = vec![self.name.clone(), "transcript".to_string()];
            names.sort();
            assert_eq!(self.in_home(), names, "{who}");
            let talk = std::fs::read_to_string(self.home().join("transcript")).unwrap();
            assert_eq!(talk, "talk", "{who}");
            let kept = std::fs::read_to_string(self.outside().join("kept")).unwrap();
            assert_eq!(kept, "old", "{who}");
        }
    }

    /// Links `at` to the folder `target`, on Windows as a junction, which needs no rights.
    fn link_to_folder(target: &Path, at: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_to_a_file_at_the_name_is_replaced_and_its_target_keeps_its_bytes() {
        for seat in seats() {
            let target = seat.outside().join("kept");
            std::os::unix::fs::symlink(&target, seat.at()).unwrap();
            let ended = seat.start().await;
            let bytes = std::fs::read_to_string(&target).unwrap();
            assert_eq!(bytes, "old", "{}: the target changed", seat.who());
            seat.assert_written(ended);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_to_nothing_at_the_name_is_replaced_and_its_target_is_not_made() {
        for seat in seats() {
            let target = seat.outside().join("missing");
            std::os::unix::fs::symlink(&target, seat.at()).unwrap();
            let ended = seat.start().await;
            assert!(!target.exists(), "{}: the target was made", seat.who());
            seat.assert_written(ended);
        }
    }

    #[tokio::test]
    async fn a_link_to_a_folder_at_the_name_is_replaced() {
        for seat in seats() {
            link_to_folder(&seat.outside(), &seat.at());
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[tokio::test]
    async fn a_folder_at_the_name_gives_way_and_a_link_in_it_is_not_followed() {
        for seat in seats() {
            let inner = seat.at().join("inner");
            std::fs::create_dir_all(&inner).unwrap();
            std::fs::write(inner.join("file"), "").unwrap();
            link_to_folder(&seat.outside(), &seat.at().join("link"));
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[tokio::test]
    async fn a_read_only_file_at_the_name_is_replaced() {
        for seat in seats() {
            std::fs::write(seat.at(), "older").unwrap();
            let mut rights = std::fs::metadata(seat.at()).unwrap().permissions();
            rights.set_readonly(true);
            std::fs::set_permissions(seat.at(), rights).unwrap();
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[tokio::test]
    async fn a_free_name_and_an_older_copy_both_get_the_new_content() {
        for seat in seats() {
            let ended = seat.start().await;
            seat.assert_written(ended);
            std::fs::write(seat.at(), "an older and longer copy, readable to others").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let wide = std::fs::Permissions::from_mode(0o644);
                std::fs::set_permissions(seat.at(), wide).unwrap();
            }
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_pipe_at_the_name_is_replaced() {
        for seat in seats() {
            let made = std::process::Command::new("mkfifo").arg(seat.at()).status();
            assert!(made.is_ok_and(|status| status.success()), "mkfifo");
            // Held open at both ends, so a write into it would end instead of waiting.
            let _open = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(seat.at())
                .unwrap();
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_home_without_the_right_to_write_is_written_by_the_next_start() {
        use std::os::unix::fs::PermissionsExt;
        if writes_anywhere() {
            return;
        }
        for seat in seats() {
            let closed = std::fs::Permissions::from_mode(NO_WRITE);
            std::fs::set_permissions(seat.home(), closed).unwrap();
            assert!(seat.put().await.is_err(), "{}: premise", seat.who());
            let ended = seat.start().await;
            seat.assert_written(ended);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_cannot_write_its_new_file_leaves_the_old_one_or_the_folder() {
        use std::os::unix::fs::PermissionsExt;
        if writes_anywhere() {
            return;
        }
        for seat in seats() {
            let who = seat.who();
            for folder in [false, true] {
                let old = if folder {
                    std::fs::remove_file(seat.at()).unwrap();
                    std::fs::create_dir(seat.at()).unwrap();
                    seat.at().join("inside")
                } else {
                    seat.at()
                };
                std::fs::write(&old, "old").unwrap();
                let before = seat.in_home();
                let closed = std::fs::Permissions::from_mode(NO_WRITE);
                std::fs::set_permissions(seat.home(), closed).unwrap();
                assert!(seat.put().await.is_err(), "{who}");
                crate::fsops::own_again(&seat.home());
                assert_eq!(std::fs::read_to_string(&old).unwrap(), "old", "{who}");
                assert_eq!(seat.in_home(), before, "{who}");
            }
        }
    }

    /// Opens `path` as a program that shares it with nobody.
    #[cfg(windows)]
    fn hold(path: &Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .unwrap()
    }

    /// The program never lets go, or it does while the write runs, maybe ahead of the first try:
    /// only the time that the first case takes shows the new tries.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_file_another_program_holds_at_the_name_is_tried_again_and_then_given_up() {
        for seat in seats() {
            let who = seat.who();
            std::fs::write(seat.at(), "older").unwrap();
            let held = hold(&seat.at());
            let start = Instant::now();
            let refused = seat.start().await.unwrap_err();
            assert!(
                matches!(refused.raw_os_error(), Some(5 | 32)),
                "{who}: {refused:?}"
            );
            assert!(start.elapsed() >= Duration::from_millis(71), "{who}");
            let mut names = vec![seat.name.clone(), "transcript".to_string()];
            names.sort();
            assert_eq!(seat.in_home(), names, "{who}: no temporary file is left");
            let (ended, ()) = tokio::join!(seat.start(), async move { drop(held) });
            seat.assert_written(ended);
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_sign_in_another_program_holds_is_copied_once_it_lets_go() {
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            let held = hold(&seat.host());
            assert!(std::fs::read(seat.host()).is_err(), "premise: held");
            let (ended, ()) = tokio::join!(seat.start(), async move { drop(held) });
            seat.assert_written(ended);
        }
    }

    #[tokio::test]
    async fn a_sign_in_that_cannot_be_read_is_an_error_and_the_older_copy_stays() {
        #[cfg(unix)]
        if writes_anywhere() {
            return;
        }
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            let who = seat.who();
            std::fs::write(seat.at(), "older").unwrap();
            #[cfg(windows)]
            let _held = hold(&seat.host());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let closed = std::fs::Permissions::from_mode(0o000);
                std::fs::set_permissions(seat.host(), closed).unwrap();
            }
            let start = Instant::now();
            let copied = copy_sign_in_from(&seat.host(), &seat.home()).await;
            assert!(copied.is_err(), "{who}: {copied:?}");
            let tried_for = Duration::from_millis(if cfg!(windows) { 71 } else { 0 });
            assert!(start.elapsed() >= tried_for, "{who}: not tried again");
            assert_eq!(std::fs::read_to_string(seat.at()).unwrap(), "older");
        }
    }

    #[tokio::test]
    async fn a_sign_in_that_is_gone_from_this_computer_is_no_error_and_no_copy() {
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            let who = seat.who();
            std::fs::remove_file(seat.host()).unwrap();
            let copied = copy_sign_in_from(&seat.host(), &seat.home()).await;
            assert!(!copied.unwrap(), "{who}");
            let never_used = seat.dir.path().join("no").join("such").join(&seat.name);
            let copied = copy_sign_in_from(&never_used, &seat.home()).await;
            assert!(!copied.unwrap(), "{who}: no folder for it either");
            assert_eq!(seat.in_home(), ["transcript"], "{who}");
        }
        let home = private_temp_dir("gd-test-agent-home-").unwrap();
        let copilot = copy_sign_in(home.path(), "copilot").await;
        assert!(!copilot.unwrap(), "Copilot has no sign-in file");
    }

    #[tokio::test]
    async fn a_sign_in_that_cannot_be_reached_is_an_error_and_the_older_copy_stays() {
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            std::fs::write(seat.at(), "older").unwrap();
            let missing = seat.outside().join("missing");
            let linked = seat.dir.path().join("linked");
            // The helper makes a junction only to a folder that is there.
            std::fs::create_dir(&missing).unwrap();
            link_to_folder(&missing, &linked);
            std::fs::remove_dir(&missing).unwrap();
            #[cfg(unix)]
            let elsewhere = {
                std::fs::remove_file(seat.host()).unwrap();
                std::os::unix::fs::symlink(&missing, seat.host()).unwrap();
                Some(seat.host())
            };
            #[cfg(windows)]
            let elsewhere = {
                let roots = ('A'..='Z').map(|letter| PathBuf::from(format!("{letter}:\\")));
                let away = |root: &PathBuf| {
                    let look = root.symlink_metadata().map_err(|e| e.kind());
                    matches!(look, Err(std::io::ErrorKind::NotFound))
                };
                let free = roots.rev().find(away);
                if free.is_none() {
                    eprintln!("skipped a drive that is away: every letter is in use");
                }
                free.map(|root| root.join("host").join(&seat.name))
            };
            let in_link = linked.join(&seat.name);
            let deeper = linked.join("deeper").join(&seat.name);
            for host in [in_link, deeper].into_iter().chain(elsewhere) {
                let who = format!("{} at {}", seat.who(), host.display());
                let copied = copy_sign_in_from(&host, &seat.home()).await;
                assert!(copied.is_err(), "{who}: {copied:?}");
                let left = std::fs::read_to_string(seat.at()).unwrap();
                assert_eq!(left, "older", "{who}");
            }
            let back = known_gone(&seat.at(), std::io::ErrorKind::NotFound.into());
            assert!(back.is_err(), "{}: a file that is back", seat.who());
        }
    }

    #[test]
    fn this_computers_sign_in_is_the_one_asked_whether_it_is_newer() {
        use crate::source_scan::{first_failing, flips, open_text, Scan};
        const THIS_FIRST: &str = "this computer's file comes before the home's";
        const ASKED: &str = "is_newer(&host, &at)";
        let source = include_str!("agent_sandbox.rs");
        let check = |scan: &Scan| {
            let calls = scan.calls("is_newer");
            let asked = calls.len() == 1 && calls.expect_one().is(ASKED);
            first_failing(&[(asked, THIS_FIRST)])
        };
        let scan = Scan::of_fn("agent_sandbox.rs", source, "host_sign_in_is_newer");
        assert_eq!(check(&scan), Ok(()));
        let swapped = open_text(&scan).replacen(ASKED, "is_newer(&at, &host)", 1);
        flips(&check, &scan, &swapped, "the two swapped", THIS_FIRST);
    }

    #[test]
    fn this_computers_sign_in_is_newer_only_when_it_changed_after_the_homes() {
        let dir = private_temp_dir("gd-test-newer-").unwrap();
        let (host, at) = (dir.path().join("host.json"), dir.path().join("auth.json"));
        let (then, step) = (std::time::SystemTime::now(), Duration::from_secs(10));
        let write = |file: &Path, time| {
            std::fs::write(file, "{}").unwrap();
            let open = std::fs::File::options().write(true).open(file).unwrap();
            open.set_modified(time).unwrap();
        };
        write(&host, then);
        assert!(is_newer(&host, &at), "none in the home");
        for (of_home, newer) in [(then - step, true), (then, false), (then + step, false)] {
            write(&at, of_home);
            assert_eq!(is_newer(&host, &at), newer, "{of_home:?} against {then:?}");
        }
        // The copy finds no file then, so this answer changes nothing.
        assert!(is_newer(&dir.path().join("gone.json"), &at), "none here");
        std::fs::remove_file(&at).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let (later, link) = (dir.path().join("later.json"), dir.path().join("link.json"));
            write(&later, then + step * 2);
            symlink(&later, &link).unwrap();
            write(&at, then + step);
            assert!(is_newer(&link, &at), "a link here is followed");
            std::fs::remove_file(&at).unwrap();
            symlink(&later, &at).unwrap();
            assert!(is_newer(&host, &at), "a link in the home isn't");
            std::fs::remove_file(&at).unwrap();
        }
        std::fs::create_dir(&at).unwrap();
        assert!(is_newer(&host, &at), "a folder in the home");
    }

    #[tokio::test]
    async fn a_folder_as_this_computers_sign_in_is_no_error_and_no_copy() {
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            std::fs::remove_file(seat.host()).unwrap();
            std::fs::create_dir(seat.host()).unwrap();
            let copied = copy_sign_in_from(&seat.host(), &seat.home()).await;
            assert!(!copied.unwrap(), "{}", seat.who());
            assert_eq!(seat.in_home(), ["transcript"], "{}", seat.who());
        }
    }

    /// On a thread of its own, since a read of a pipe holds its thread until somebody writes.
    #[cfg(unix)]
    #[test]
    fn a_pipe_as_this_computers_sign_in_is_no_error_and_no_copy() {
        for seat in seats().into_iter().filter(|seat| seat.sign_in) {
            let who = seat.who();
            std::fs::remove_file(seat.host()).unwrap();
            let made = std::process::Command::new("mkfifo")
                .arg(seat.host())
                .status();
            assert!(made.is_ok_and(|status| status.success()), "mkfifo");
            let (said, answer) = std::sync::mpsc::channel();
            let (host, home) = (seat.host(), seat.home());
            std::thread::spawn(move || {
                let copy = copy_sign_in_from(&host, &home);
                let _ = said.send(tauri::async_runtime::block_on(copy));
            });
            let copied = answer.recv_timeout(Duration::from_secs(10));
            let copied = copied.unwrap_or_else(|_| panic!("{who}: it waits for the pipe"));
            assert!(!copied.unwrap(), "{who}");
            assert_eq!(seat.in_home(), ["transcript"], "{who}");
        }
    }

    #[test]
    fn forgetting_the_tools_file_takes_what_a_crash_left_of_it_and_keeps_the_sign_in() {
        for seat in seats() {
            let who = seat.who();
            let left = crate::fsops::temp_name(&seat.name, "tmp");
            for name in [&seat.name, &left] {
                std::fs::write(seat.home().join(name), "").unwrap();
            }
            #[cfg(unix)]
            close(&seat.home(), NO_WRITE);
            forget_tools_file(&seat.home(), seat.agent);
            let mut stay = vec!["transcript".to_string()];
            if seat.sign_in {
                stay.extend([seat.name.clone(), left]);
            }
            stay.sort();
            assert_eq!(seat.in_home(), stay, "{who}");
        }
    }

    #[test]
    fn a_start_removes_the_temporary_files_a_crash_left_and_no_other() {
        for seat in seats() {
            let left = crate::fsops::temp_name(&seat.name, "tmp");
            let others = [
                crate::fsops::temp_name("another.json", "tmp"),
                crate::fsops::temp_name(&seat.name, "old"),
                format!(".{}.backup.tmp", seat.name),
            ];
            for name in others.iter().chain([&left]) {
                std::fs::write(seat.home().join(name), "").unwrap();
            }
            ready_home(&seat.home(), seat.agent).unwrap();
            let mut stay = others.to_vec();
            stay.push("transcript".to_string());
            stay.sort();
            assert_eq!(seat.in_home(), stay, "{}", seat.who());
        }
    }

    /// Whether this user is root, whom no folder's rights stop.
    #[cfg(unix)]
    fn writes_anywhere() -> bool {
        // SAFETY: geteuid has no preconditions and cannot fail.
        unsafe { libc::geteuid() == 0 }
    }

    #[cfg(unix)]
    const NO_WRITE: u32 = 0o555;
    #[cfg(unix)]
    const NO_RIGHTS: u32 = 0o000;

    #[cfg(unix)]
    fn mode_of(folder: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        folder.metadata().unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    fn close(folder: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// Fills `folder`: a file, a link to a closed folder outside that holds another closed one,
    /// and, when `nested`, a folder with a file in it that nobody may even list.
    #[cfg(unix)]
    fn fill_with_closed(seat: &Seat, folder: &Path, nested: bool) {
        let inner = seat.outside().join("inner");
        if !inner.exists() {
            std::fs::create_dir(&inner).unwrap();
            std::fs::write(inner.join("kept"), "old").unwrap();
            close(&inner, NO_WRITE);
            close(&seat.outside(), NO_WRITE);
        }
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(folder.join("file"), "").unwrap();
        link_to_folder(&seat.outside(), &folder.join("link"));
        if nested {
            let deeper = folder.join("nested");
            std::fs::create_dir(&deeper).unwrap();
            std::fs::write(deeper.join("file"), "").unwrap();
            close(&deeper, NO_RIGHTS);
        }
    }

    /// Checks that the folder outside kept its rights and content, then opens it for the
    /// removal of the test's own folder.
    #[cfg(unix)]
    fn assert_outside_kept(seat: &Seat) {
        let inner = seat.outside().join("inner");
        for folder in [&seat.outside(), &inner] {
            let who = format!("{}: {}", seat.who(), folder.display());
            assert_eq!(mode_of(folder), NO_WRITE, "{who}");
            let kept = std::fs::read_to_string(folder.join("kept")).unwrap();
            assert_eq!(kept, "old", "{who}");
        }
        close(&seat.outside(), 0o700 | NO_WRITE);
        close(&inner, 0o700 | NO_WRITE);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_closed_folder_at_the_name_gives_way() {
        for nested in [false, true] {
            for seat in seats() {
                fill_with_closed(&seat, &seat.at(), nested);
                close(&seat.at(), NO_WRITE);
                let ended = seat.start().await;
                seat.assert_written(ended);
                assert_outside_kept(&seat);
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn removing_a_home_takes_its_closed_folders_and_no_folder_outside() {
        for (closed_home, nested) in [(true, false), (false, true), (true, true)] {
            for seat in seats() {
                fill_with_closed(&seat, &seat.home(), nested);
                std::fs::write(seat.at(), NEW).unwrap();
                if closed_home {
                    close(&seat.home(), NO_WRITE);
                }
                let removed = crate::fsops::remove_off_thread(&seat.home()).await;
                let who = seat.who();
                assert!(removed.is_ok(), "{who}: {removed:?}");
                assert!(!seat.home().exists(), "{who}: still there");
                assert_outside_kept(&seat);
            }
        }
    }

    #[tokio::test]
    async fn removing_a_home_leaves_what_a_link_in_it_names() {
        for seat in seats() {
            link_to_folder(&seat.outside(), &seat.at());
            link_to_folder(&seat.outside(), &seat.home().join("link"));
            let removed = crate::fsops::remove_off_thread(&seat.home()).await;
            assert!(removed.is_ok(), "{}: {removed:?}", seat.who());
            assert!(!seat.home().exists(), "{}: still there", seat.who());
            let kept = std::fs::read_to_string(seat.outside().join("kept")).unwrap();
            assert_eq!(kept, "old", "{}", seat.who());
        }
    }

    /// Of the two removals, only the later one opens closed folders: before the engines were
    /// asked, a running agent could close them again.
    #[test]
    fn of_a_discards_two_removals_only_the_later_opens_closed_folders() {
        use crate::source_scan::{first_failing, flips, open_text, spliced, Kind, Scan};
        const FIRST: &str = "a plain removal before the engines are asked";
        const SECOND: &str = "a removal off the thread after the engines were asked";
        const ONE_PLAIN: &str = "one plain removal";
        const ONE_OFF: &str = "one removal off the thread";
        const RUNS: &str = "the removal off the thread is awaited";
        const FIRST_RUNS: &str = "the plain removal is awaited off the thread before the engines";
        const PLAIN: &str = "std::fs::remove_dir_all(dir)";
        const OFF: &str = "crate::fsops::remove_off_thread(&dir).await";
        const PLAIN_RUN: &str =
            "let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(dir)).await;";
        // The loop over the engines, whole.
        fn engines(scan: &Scan) -> std::ops::Range<usize> {
            let asked = scan.calls("run_capture").expect_one().at();
            let loops = scan.nodes().kind(Kind::ForLoop);
            loops
                .filter(|each| each.at().start < asked.start && asked.end <= each.at().end)
                .expect_one()
                .at()
        }
        let check = |scan: &Scan| {
            let engines = engines(scan);
            let plain = scan.calls("remove_dir_all");
            let off = scan.calls("remove_off_thread");
            let before = plain.iter().any(|call| call.at().end <= engines.start);
            let after = off.iter().any(|call| engines.end <= call.at().start);
            let lets = scan.nodes().kind(Kind::Local);
            let run = format!("let _ = {OFF};");
            let awaited = lets.iter().any(|stmt| stmt.is(&run));
            let first_awaited = lets
                .iter()
                .any(|stmt| stmt.is(PLAIN_RUN) && stmt.at().end <= engines.start);
            first_failing(&[
                (before, FIRST),
                (after, SECOND),
                (plain.len() == 1, ONE_PLAIN),
                (off.len() == 1, ONE_OFF),
                (awaited, RUNS),
                (first_awaited, FIRST_RUNS),
            ])
        };
        let source = include_str!("agent_sandbox.rs");
        let scan = Scan::of_fn("agent_sandbox.rs", source, "agent_sandbox_cleanup");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        let first = text.replacen(PLAIN, "crate::fsops::remove_off_thread(dir).await", 1);
        flips(&check, &scan, &first, "rights changed first", FIRST);
        let second = text.replacen(OFF, "std::fs::remove_dir_all(&dir)", 1);
        flips(&check, &scan, &second, "a plain second removal", SECOND);
        let never = text.replacen(OFF, "crate::fsops::remove_off_thread(&dir)", 1);
        flips(&check, &scan, &never, "a second one never run", RUNS);
        let at = engines(&scan).start;
        let early = spliced(
            &text.replacen(OFF, "()", 1),
            at..at,
            &format!("let _ = {OFF}; "),
        );
        flips(&check, &scan, &early, "the second moved ahead", SECOND);
        let twice = |removal: &str| spliced(&text, at..at, &format!("let _ = {removal}; "));
        flips(
            &check,
            &scan,
            &twice(PLAIN),
            "a second plain one",
            ONE_PLAIN,
        );
        flips(
            &check,
            &scan,
            &twice(OFF),
            "a second off the thread",
            ONE_OFF,
        );
        let unawaited = PLAIN_RUN.replacen(".await", "", 1);
        let left = text.replacen(PLAIN_RUN, &unawaited, 1);
        flips(&check, &scan, &left, "a first one not awaited", FIRST_RUNS);
        let bare = text.replacen(PLAIN_RUN, &format!("let _ = {PLAIN};"), 1);
        flips(
            &check,
            &scan,
            &bare,
            "a first one on the thread",
            FIRST_RUNS,
        );
    }

    #[tokio::test]
    async fn each_conversation_keeps_an_npm_cache_of_its_own() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let one = npm_cache_in(homes.path(), "one").await.unwrap();
        let two = npm_cache_in(homes.path(), "two").await.unwrap();
        let own = |id: &str| homes.path().join(id).join("npm");
        assert_eq!((&one, &two), (&own("one"), &own("two")));
        std::fs::write(one.join("tool"), "kept").unwrap();
        let again = npm_cache_in(homes.path(), "one").await;
        assert_eq!(again.as_ref(), Some(&one));
        let tool = std::fs::read_to_string(one.join("tool")).unwrap();
        assert_eq!(tool, "kept");
        assert_eq!(std::fs::read_dir(&two).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn an_id_that_is_no_folder_name_gets_no_npm_cache() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = dir.path().join("homes");
        std::fs::create_dir(&homes).unwrap();
        for id in ["../up", ""] {
            assert_eq!(npm_cache_in(&homes, id).await, None, "{id:?}");
        }
        assert_eq!(std::fs::read_dir(&homes).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn a_file_in_the_npm_caches_place_stays_and_there_is_no_cache() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let file = homes.path().join("one").join("npm");
        std::fs::create_dir(homes.path().join("one")).unwrap();
        std::fs::write(&file, "old").unwrap();
        assert_eq!(npm_cache_in(homes.path(), "one").await, None);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "old");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_closed_npm_cache_is_written_by_the_next_turn_and_goes_with_its_conversation() {
        if writes_anywhere() {
            return;
        }
        for mode in [NO_WRITE, NO_RIGHTS] {
            let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
            let cache = npm_cache_in(homes.path(), "one").await.unwrap();
            std::fs::write(cache.join("tool"), "").unwrap();
            close(&cache, mode);
            let control = std::fs::write(cache.join("more"), "");
            assert!(control.is_err(), "control: {mode:o} is closed");
            let again = npm_cache_in(homes.path(), "one").await;
            assert_eq!(again.as_ref(), Some(&cache));
            let written = std::fs::write(cache.join("more"), "");
            assert!(written.is_ok(), "{mode:o}: {written:?}");
            close(&cache, mode);
            let home = homes.path().join("one");
            let removed = crate::fsops::remove_off_thread(&home).await;
            assert!(removed.is_ok(), "{mode:o}: {removed:?}");
            assert!(look(&home).unwrap().is_none(), "{mode:o}: still there");
        }
    }

    /// Puts an install in `folder`, with npm's record of it when `finished`.
    fn put_install(folder: &Path, finished: bool) {
        let modules = folder.join("node_modules");
        std::fs::create_dir_all(modules.join("tool")).unwrap();
        std::fs::write(modules.join("tool").join("index.js"), "kept").unwrap();
        // Neither of these makes an install finished.
        std::fs::write(folder.join("package.json"), "{}").unwrap();
        std::fs::write(folder.join("package-lock.json"), "{}").unwrap();
        if finished {
            // By its literal name: a wrong one in the constant must show.
            std::fs::write(modules.join(".package-lock.json"), "{}").unwrap();
        }
    }

    fn assert_install_kept(folder: &Path) {
        let tool = folder.join("node_modules").join("tool").join("index.js");
        let kept = std::fs::read_to_string(&tool);
        assert_eq!(kept.ok().as_deref(), Some("kept"), "{}", tool.display());
    }

    /// Puts an npm cache for `id` in `homes` with `installs`, each a name and whether it is
    /// finished, and with a download and a file beside them.
    async fn put_cache(homes: &Path, id: &str, installs: &[(&str, bool)]) -> PathBuf {
        let cache = npm_cache_in(homes, id).await.unwrap();
        for (name, finished) in installs {
            put_install(&cache.join("_npx").join(name), *finished);
        }
        std::fs::create_dir(cache.join("_cacache")).unwrap();
        for other in ["_cacache/download", "file"] {
            std::fs::write(cache.join(other), "kept").unwrap();
        }
        cache
    }

    /// The next turn gets the same cache, with its downloads, and nothing stays aside.
    async fn assert_next_turn(homes: &Path, id: &str, cache: &Path) {
        assert_eq!(npm_cache_in(homes, id).await.as_deref(), Some(cache));
        for other in ["_cacache/download", "file"] {
            let kept = std::fs::read_to_string(cache.join(other)).unwrap();
            assert_eq!(kept, "kept", "{id}: {other}");
        }
        let beside = names_in(&homes.join(id));
        assert_eq!(beside, ["npm"], "{id}: only the cache is there");
    }

    /// The names in `folder`, sorted.
    fn names_in(folder: &Path) -> Vec<std::ffi::OsString> {
        let entries = std::fs::read_dir(folder).unwrap();
        let mut names: Vec<_> = entries.map(|entry| entry.unwrap().file_name()).collect();
        names.sort();
        names
    }

    fn assert_still_a_link(at: &Path) {
        let there = look(at).unwrap();
        let is_link = there.is_some_and(|there| there.is_symlink());
        assert!(is_link, "{}: the link stays", at.display());
    }

    fn assert_installs_gone(cache: &Path) {
        let there = look(&cache.join("_npx")).unwrap();
        assert!(there.is_none(), "{}: `_npx` is gone", cache.display());
    }

    #[tokio::test]
    async fn a_turn_drops_all_installs_when_one_was_cut_off_and_keeps_finished_ones() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = homes.path();
        let installs = [("first", true), ("cut", false), ("last", true)];
        let cut = put_cache(homes, "cut", &installs).await;
        assert_next_turn(homes, "cut", &cut).await;
        assert_installs_gone(&cut);

        let whole = put_cache(homes, "whole", &[("first", true), ("last", true)]).await;
        assert_next_turn(homes, "whole", &whole).await;
        for name in ["first", "last"] {
            let install = whole.join("_npx").join(name);
            assert_install_kept(&install);
            assert!(install.join("node_modules").join(NPM_RECORD).is_file());
        }
    }

    #[tokio::test]
    async fn a_folder_without_modules_holds_no_install_and_the_finished_ones_stay() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = homes.path();
        for (id, has_package) in [("empty", false), ("package", true)] {
            let cache = put_cache(homes, id, &[("finished", true)]).await;
            let bare = cache.join("_npx").join("bare");
            std::fs::create_dir(&bare).unwrap();
            if has_package {
                std::fs::write(bare.join("package.json"), "{}").unwrap();
            }
            assert_next_turn(homes, id, &cache).await;
            assert_install_kept(&cache.join("_npx").join("finished"));
            let inside = std::fs::read_dir(&bare).unwrap().count();
            assert_eq!(inside, usize::from(has_package), "{id}");
        }
    }

    #[tokio::test]
    async fn a_folder_that_holds_only_npms_lock_counts_as_cut_off() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = put_cache(homes.path(), "one", &[("finished", true)]).await;
        // By its literal name: a wrong one in the constant must show.
        let lock = cache.join("_npx").join("bare").join("concurrency.lock");
        std::fs::create_dir_all(&lock).unwrap();
        assert_next_turn(homes.path(), "one", &cache).await;
        assert_installs_gone(&cache);
    }

    #[tokio::test]
    async fn a_finished_install_that_holds_npms_lock_counts_as_cut_off() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = put_cache(homes.path(), "one", &[("finished", true)]).await;
        let install = cache.join("_npx").join("finished");
        std::fs::create_dir(install.join("concurrency.lock")).unwrap();
        assert_next_turn(homes.path(), "one", &cache).await;
        assert_installs_gone(&cache);
    }

    #[tokio::test]
    async fn an_install_whose_modules_are_a_file_counts_as_cut_off() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = put_cache(homes.path(), "one", &[("install", true)]).await;
        let modules = cache.join("_npx").join("install").join("node_modules");
        std::fs::remove_dir_all(&modules).unwrap();
        std::fs::write(&modules, "").unwrap();
        assert_next_turn(homes.path(), "one", &cache).await;
        assert_installs_gone(&cache);
    }

    #[tokio::test]
    async fn an_install_with_the_record_and_an_empty_package_json_counts_as_cut_off() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = put_cache(homes.path(), "one", &[("install", true)]).await;
        let package = cache.join("_npx").join("install").join("package.json");
        std::fs::write(&package, "").unwrap();
        assert_next_turn(homes.path(), "one", &cache).await;
        assert_installs_gone(&cache);
    }

    #[tokio::test]
    async fn an_install_with_the_record_and_no_package_json_is_finished() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = put_cache(homes.path(), "one", &[("install", true)]).await;
        let install = cache.join("_npx").join("install");
        std::fs::remove_file(install.join("package.json")).unwrap();
        assert_next_turn(homes.path(), "one", &cache).await;
        assert_install_kept(&install);
        assert!(install.join("node_modules").join(NPM_RECORD).is_file());
    }

    #[cfg(unix)]
    #[test]
    fn what_cannot_be_read_counts_as_cut_off() {
        if writes_anywhere() {
            return;
        }
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let installs = dir.path().join("_npx");
        let install = installs.join("install");
        put_install(&install, true);
        for closed in [&installs, &install] {
            close(closed, NO_RIGHTS);
            let answer = holds_cut_off_install(&installs);
            close(closed, 0o700);
            assert!(answer, "{} is closed", closed.display());
            assert!(!holds_cut_off_install(&installs), "open again");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_install_whose_package_json_is_a_link_counts_as_cut_off() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        std::fs::write(&outside, "kept").unwrap();
        let cache = put_cache(&homes, "one", &[("install", true)]).await;
        let package = cache.join("_npx").join("install").join("package.json");
        std::fs::remove_file(&package).unwrap();
        std::os::unix::fs::symlink(&outside, &package).unwrap();
        assert_next_turn(&homes, "one", &cache).await;
        assert_installs_gone(&cache);
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "kept");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cut_off_install_that_cannot_be_moved_leaves_the_turn_without_the_cache() {
        if writes_anywhere() {
            return;
        }
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = homes.path();
        let cache = put_cache(homes, "one", &[("install", false)]).await;
        let home = homes.join("one");
        close(&home, NO_WRITE);
        let answer = npm_cache_in(homes, "one").await;
        let install = cache.join("_npx").join("install");
        assert_eq!(answer, None, "the broken install would be mounted");
        assert_install_kept(&install);
        close(&home, 0o700);
        assert_next_turn(homes, "one", &cache).await;
        assert_installs_gone(&cache);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_leftover_that_cannot_be_deleted_keeps_no_finished_install_from_its_turn() {
        if writes_anywhere() {
            return;
        }
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = homes.path();
        for (id, has_leftover) in [("none", false), ("leftover", true)] {
            let cache = put_cache(homes, id, &[("install", true)]).await;
            let home = homes.join(id);
            let leftover = home.join("npx-cut-off");
            if has_leftover {
                put_install(&leftover.join("old"), false);
            }
            close(&home, NO_WRITE);
            let answer = npm_cache_in(homes, id).await;
            assert_eq!(answer.as_ref(), Some(&cache), "{id}");
            let there = look(&leftover).unwrap();
            assert_eq!(there.is_some(), has_leftover, "{id}");
            assert_install_kept(&cache.join("_npx").join("install"));
            close(&home, 0o700);
            assert_next_turn(homes, id, &cache).await;
        }
    }

    #[tokio::test]
    async fn an_install_whose_modules_are_a_link_counts_as_cut_off() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        put_install(&outside, true);
        let cache = put_cache(&homes, "one", &[]).await;
        let install = cache.join("_npx").join("install");
        std::fs::create_dir_all(&install).unwrap();
        // All else is as in a finished install, so only the link decides.
        std::fs::write(install.join("package.json"), "{}").unwrap();
        link_to_folder(&outside.join("node_modules"), &install.join("node_modules"));
        assert_next_turn(&homes, "one", &cache).await;
        assert_installs_gone(&cache);
        assert_install_kept(&outside);
        assert!(outside.join("node_modules").join(NPM_RECORD).is_file());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_install_whose_record_is_a_link_counts_as_cut_off() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        std::fs::write(&outside, "kept").unwrap();
        let cache = put_cache(&homes, "one", &[("install", false)]).await;
        let modules = cache.join("_npx").join("install").join("node_modules");
        std::os::unix::fs::symlink(&outside, modules.join(NPM_RECORD)).unwrap();
        assert_next_turn(&homes, "one", &cache).await;
        assert_installs_gone(&cache);
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "kept");
    }

    #[tokio::test]
    async fn dropping_cut_off_installs_follows_no_link() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        put_install(&outside.join("install"), false);
        let linked = put_cache(&homes, "linked", &[]).await;
        let holds = put_cache(&homes, "holds", &[]).await;
        std::fs::create_dir(holds.join("_npx")).unwrap();
        let links = [linked.join("_npx"), holds.join("_npx").join("link")];
        link_to_folder(&outside, &links[0]);
        link_to_folder(&outside.join("install"), &links[1]);
        for (id, cache, link) in [("linked", &linked, &links[0]), ("holds", &holds, &links[1])] {
            assert_next_turn(&homes, id, cache).await;
            assert_install_kept(&outside.join("install"));
            assert_still_a_link(link);
        }
    }

    #[tokio::test]
    async fn a_linked_npm_folder_is_no_cache_and_the_folder_it_names_stays_as_it_is() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        let install = outside.join("_npx").join("install");
        put_install(&install, false);
        let link = homes.join("one").join("npm");
        std::fs::create_dir_all(homes.join("one")).unwrap();
        link_to_folder(&outside, &link);
        assert_eq!(npm_cache_in(&homes, "one").await, None);
        assert_install_kept(&install);
        assert_eq!(names_in(&outside), ["_npx"]);
        assert_still_a_link(&link);
    }

    #[tokio::test]
    async fn a_linked_conversation_folder_gets_no_cache_and_what_it_names_stays_as_it_is() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        let install = outside.join("npm").join("_npx").join("install");
        let old = outside.join("npx-cut-off").join("old");
        put_install(&install, false);
        put_install(&old, false);
        let link = homes.join("one");
        std::fs::create_dir(&homes).unwrap();
        link_to_folder(&outside, &link);
        assert_eq!(npm_cache_in(&homes, "one").await, None);
        assert_install_kept(&install);
        assert_install_kept(&old);
        assert_eq!(names_in(&outside), ["npm", "npx-cut-off"]);
        assert_eq!(names_in(&outside.join("npm")), ["_npx"]);
        assert_still_a_link(&link);
    }

    #[tokio::test]
    async fn nothing_is_made_in_the_folder_a_linked_conversation_folder_names() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        for folder in [&homes, &outside] {
            std::fs::create_dir(folder).unwrap();
        }
        let link = homes.join("one");
        link_to_folder(&outside, &link);
        assert_eq!(npm_cache_in(&homes, "one").await, None);
        assert!(names_in(&outside).is_empty(), "something was made");
        assert_still_a_link(&link);
    }

    /// The app's data may be kept on another disk through a link.
    #[tokio::test]
    async fn conversations_kept_through_a_link_have_their_caches_as_always() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (homes, outside) = (dir.path().join("homes"), dir.path().join("outside"));
        std::fs::create_dir(&outside).unwrap();
        link_to_folder(&outside, &homes);
        let cache = put_cache(&homes, "one", &[("install", false)]).await;
        assert_next_turn(&homes, "one", &cache).await;
        assert_installs_gone(&cache);
        assert_still_a_link(&homes);
    }

    #[tokio::test]
    async fn what_a_stopped_removal_left_goes_at_the_next_turn() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let homes = homes.path();
        for (id, finished) in [("whole", true), ("cut", false)] {
            let cache = put_cache(homes, id, &[("install", finished)]).await;
            put_install(&homes.join(id).join("npx-cut-off").join("old"), false);
            assert_next_turn(homes, id, &cache).await;
            let there = look(&cache.join("_npx")).unwrap();
            assert_eq!(there.is_some(), finished, "{id}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cut_off_install_closed_to_its_owner_goes_too() {
        if writes_anywhere() {
            return;
        }
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        for (id, closed) in [("install", "_npx/install"), ("all", "_npx")] {
            let cache = put_cache(homes.path(), id, &[("install", false)]).await;
            close(&cache.join(closed), NO_RIGHTS);
            assert_next_turn(homes.path(), id, &cache).await;
            assert_installs_gone(&cache);
        }
    }

    #[tokio::test]
    async fn a_cache_without_a_folder_of_installs_is_returned_as_it_is() {
        let homes = private_temp_dir("gd-test-npm-cache-").unwrap();
        let cache = npm_cache_in(homes.path(), "one").await.unwrap();
        let again = npm_cache_in(homes.path(), "one").await;
        assert_eq!(again.as_ref(), Some(&cache));
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
        std::fs::write(cache.join("_npx"), "kept").unwrap();
        let again = npm_cache_in(homes.path(), "one").await;
        assert_eq!(again.as_ref(), Some(&cache));
        let file = std::fs::read_to_string(cache.join("_npx")).unwrap();
        assert_eq!(file, "kept");
    }

    #[tokio::test]
    async fn the_unused_npm_cache_goes_and_what_a_link_in_it_names_stays() {
        let dir = private_temp_dir("gd-test-npm-cache-").unwrap();
        let (data, outside) = (dir.path().join("data"), dir.path().join("outside"));
        let (old, neighbour) = (data.join("agent-npm-cache"), data.join("agent-home"));
        for folder in [&outside, &neighbour, &old.join("nested")] {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join("file"), "kept").unwrap();
        }
        std::fs::write(old.join("file"), "").unwrap();
        link_to_folder(&outside, &old.join("link"));
        // The second time there is no such folder.
        for _ in 0..2 {
            forget_shared_npm_cache_in(&data).await;
            assert!(look(&old).unwrap().is_none(), "the unused cache is gone");
            for folder in [&outside, &neighbour] {
                let kept = std::fs::read_to_string(folder.join("file")).unwrap();
                assert_eq!(kept, "kept", "{}", folder.display());
            }
            assert_eq!(std::fs::read_dir(&data).unwrap().count(), 1);
        }
    }

    #[test]
    fn the_apps_start_deletes_the_unused_npm_cache() {
        use crate::source_scan::{first_failing, flips, open_text, spliced, Kind, Scan};
        const ONCE: &str = "one removal of the unused cache";
        const RUNS: &str = "the removal is awaited";
        const SPAWNED: &str = "the removal is spawned";
        const SPAWN: &str = "tauri::async_runtime::spawn(async move { agent_sandbox::forget_shared_npm_cache(&app).await; });";
        const CALL: &str = "agent_sandbox::forget_shared_npm_cache(&app).await;";
        let check = |scan: &Scan| {
            let removals = scan.reach("forget_shared_npm_cache");
            let runs = removals
                .iter()
                .all(|call| call.parent().is_some_and(|by| by.kind() == Kind::Await));
            let spawned = scan
                .nodes()
                .kind(Kind::Stmt)
                .iter()
                .any(|stmt| stmt.is(SPAWN));
            first_failing(&[
                (removals.len() == 1, ONCE),
                (runs, RUNS),
                (spawned, SPAWNED),
            ])
        };
        let scan = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        assert_eq!(check(&scan), Ok(()));
        let without = open_text(&scan).replacen(CALL, "", 1);
        flips(&check, &scan, &without, "no removal", ONCE);
        let unawaited = CALL.replacen(".await", "", 1);
        let left = open_text(&scan).replacen(CALL, &unawaited, 1);
        flips(&check, &scan, &left, "not awaited", RUNS);
        let stmt = scan
            .nodes()
            .kind(Kind::Stmt)
            .filter(|stmt| stmt.is(SPAWN))
            .expect_one();
        let dropped = stmt
            .src()
            .replacen("tauri::async_runtime::spawn", "std::mem::drop", 1);
        let left = spliced(&open_text(&scan), stmt.at(), &dropped);
        flips(&check, &scan, &left, "dropped", SPAWNED);
    }

    #[test]
    fn the_npm_cache_functions_go_to_the_apps_own_folders() {
        use crate::source_scan::{first_failing, flips, open_text, Kind, Scan};
        const ONE: &str = "one call";
        const HOMES: &str = "the conversation's folder in the app's home root";
        const DATA: &str = "the app's data folder";
        const FOUND: &str = "let Ok(data) = app.path().app_data_dir()";
        let source = include_str!("agent_sandbox.rs");

        let cache = |scan: &Scan| {
            let calls = scan.reach("npm_cache_in");
            let own = calls
                .iter()
                .all(|call| call.args_are(&["&agent_home_root(app).ok()?", "session_id"]));
            first_failing(&[(calls.len() == 1, ONE), (own, HOMES)])
        };
        let scan = Scan::of_fn("agent_sandbox.rs", source, "npm_cache_dir");
        assert_eq!(cache(&scan), Ok(()));
        let other = open_text(&scan).replacen(", session_id)", ", other)", 1);
        flips(&cache, &scan, &other, "another id", HOMES);

        let forget = |scan: &Scan| {
            let calls = scan.reach("forget_shared_npm_cache_in");
            let ifs = scan.nodes().kind(Kind::If);
            let found = ifs.filter(|by| by.cond().is_some_and(|cond| cond.is(FOUND)));
            let own = found.first().is_some_and(|by| {
                let run = "forget_shared_npm_cache_in(&data).await;";
                by.stmts().iter().any(|stmt| stmt.is(run))
            });
            first_failing(&[(calls.len() == 1, ONE), (own, DATA)])
        };
        let scan = Scan::of_fn("agent_sandbox.rs", source, "forget_shared_npm_cache");
        assert_eq!(forget(&scan), Ok(()));
        let other = open_text(&scan).replacen("app_data_dir", "app_local_data_dir", 1);
        flips(&forget, &scan, &other, "another folder", DATA);
    }

    #[test]
    fn every_container_turn_asks_for_its_own_conversations_npm_cache() {
        use crate::source_scan::{first_failing, flips, open_text, Kind, Scan};
        const ONCE: &str = "one npm cache";
        const OWN: &str = "the npm cache of this conversation";
        const READY: &str = "the npm cache is awaited";
        const MOUNTED: &str = "the run gets that npm cache";
        const CALL: &str = "crate::agent_sandbox::npm_cache_dir(&app, &session_id)";
        const GIVEN: &str = "npm_cache.as_deref().and_then(Path::to_str)";
        // Where `build_run_args` takes the cache.
        const AT: usize = 7;
        // The one `let` of that name binds this code.
        let binds = |scan: &Scan, name: &str, code: &str| {
            let head = format!("let {name} ");
            let lets = scan.nodes().kind(Kind::Local);
            let lets = lets.filter(|stmt| stmt.src().starts_with(&head));
            lets.len() == 1 && lets.iter().all(|stmt| stmt.is(&format!("{head}= {code};")))
        };
        let check = |scan: &Scan| {
            let caches = scan.reach("npm_cache_dir");
            let own = caches
                .iter()
                .all(|call| call.args_are(&["&app", "&session_id"]));
            let ready = caches
                .iter()
                .all(|call| call.parent().is_some_and(|by| by.kind() == Kind::Await));
            // opencode 2's run is pinned to take `npm_cache_src` by a test of its own.
            let runs = scan.calls("build_run_args");
            let given = match runs.first() {
                Some(run) => runs.len() == 1 && run.arg(AT).is_some_and(|arg| arg.is(GIVEN)),
                None => binds(scan, "npm_cache_src", GIVEN),
            };
            let mounted = given && binds(scan, "npm_cache", &format!("{CALL}.await"));
            first_failing(&[
                (caches.len() == 1, ONCE),
                (own, OWN),
                (ready, READY),
                (mounted, MOUNTED),
            ])
        };
        let source = include_str!("agent.rs");
        for turn in ["agent_session", "opencode2_container_session"] {
            let scan = Scan::of_fn("agent.rs", source, turn);
            assert_eq!(check(&scan), Ok(()), "{turn}");
            let text = open_text(&scan);
            let other = text.replacen(CALL, "crate::agent_sandbox::npm_cache_dir(&app, &name)", 1);
            flips(&check, &scan, &other, "another folder", OWN);
            let awaited = format!("{CALL}.await");
            let without = text.replacen(&awaited, "None::<PathBuf>", 1);
            flips(&check, &scan, &without, "no cache", ONCE);
            let left = text.replacen(&awaited, CALL, 1);
            flips(&check, &scan, &left, "not awaited", READY);
            let dropped = text.replacen(GIVEN, "None", 1);
            flips(&check, &scan, &dropped, "a run without it", MOUNTED);
        }
    }

    /// `agent_session` dispatches opencode 2's turn after its removal, as a test in `agent.rs` pins.
    #[test]
    fn a_container_turns_npm_cache_is_made_ready_after_the_leftover_container_goes() {
        use crate::source_scan::{first_failing, flips, open_text, Scan};
        const ONE_REMOVAL: &str = "one removal of a leftover container";
        const ONE_CACHE: &str = "one npm cache";
        const AFTER: &str = "the npm cache after the leftover's removal";
        const REMOVAL: &str = r#"run_capture(&runtime, &["rm", "-f", &name], DETECT_TIMEOUT)"#;
        const CACHE: &str =
            "let npm_cache = crate::agent_sandbox::npm_cache_dir(&app, &session_id).await;";
        let check = |scan: &Scan| {
            let removals = scan.calls("run_capture").filter(|call| call.is(REMOVAL));
            let caches = scan.reach("npm_cache_dir");
            first_failing(&[
                (removals.len() == 1, ONE_REMOVAL),
                (caches.len() == 1, ONE_CACHE),
                (scan.ordered(&[&removals, &caches]), AFTER),
            ])
        };
        let scan = Scan::of_fn("agent.rs", include_str!("agent.rs"), "agent_session");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        let removal = format!("let _ = {REMOVAL}.await;");
        let without = text.replacen(&removal, "", 1);
        flips(&check, &scan, &without, "no removal", ONE_REMOVAL);
        let ahead = format!("{CACHE}{removal}");
        let early = text.replacen(CACHE, "", 1).replacen(&removal, &ahead, 1);
        flips(&check, &scan, &early, "the cache first", AFTER);
    }

    /// The read-back's container ends while a tool may still be installing.
    #[test]
    fn opencodes_run_mounts_the_npm_cache_and_its_read_back_does_not() {
        use crate::source_scan::{first_failing, flips, open_text, spliced, Scan};
        const TWO: &str = "a read-back and a run";
        const BACK: &str = "the read-back without the npm cache";
        const RUN: &str = "the run with the npm cache";
        const CACHE: &str = "npm_cache_src";
        // Where `build_run_args_full` takes the cache.
        const AT: usize = 7;
        let check = |scan: &Scan| {
            let calls = scan.calls("build_run_args_full");
            let takes = |nth: usize, code: &str| {
                let call = calls.iter().nth(nth);
                call.and_then(|call| call.arg(AT))
                    .is_some_and(|arg| arg.is(code))
            };
            first_failing(&[
                (calls.len() == 2, TWO),
                (takes(0, "None"), BACK),
                (takes(1, CACHE), RUN),
            ])
        };
        let source = include_str!("agent.rs");
        let scan = Scan::of_fn("agent.rs", source, "opencode2_container_session");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        let places: Vec<_> = scan
            .calls("build_run_args_full")
            .iter()
            .map(|call| call.arg(AT).unwrap().at())
            .collect();
        // The later place first, so that the earlier one's offsets still hold.
        let with = |back: &str, run: &str| {
            let text = spliced(&text, places[1].clone(), run);
            spliced(&text, places[0].clone(), back)
        };
        flips(&check, &scan, &with(CACHE, "None"), "swapped", BACK);
        flips(&check, &scan, &with(CACHE, CACHE), "both", BACK);
        flips(&check, &scan, &with("None", "None"), "neither", RUN);
    }

    #[test]
    fn listed_agents_get_their_sign_in_file_and_unlisted_ones_get_none() {
        assert_eq!(host_creds("antigravity"), None);
        assert_eq!(host_creds("copilot"), None);
        assert_eq!(host_creds("no-such-agent"), None);
        // Also proves home_dir() resolves here, so the None cases above are the arm's.
        let claude = host_creds("claude").expect("the test machine has a home folder");
        assert!(claude.ends_with(Path::new(".claude").join(".credentials.json")));
        for (agent, name) in [
            ("claude", Some(".credentials.json")),
            ("codex", Some("auth.json")),
            ("opencode", Some("auth.json")),
            ("copilot", None),
            ("antigravity", None),
            ("no-such-agent", None),
        ] {
            assert_eq!(sign_in_file(agent), name, "{agent}");
            let host = host_creds(agent);
            let of_host = host.as_deref().and_then(Path::file_name);
            assert_eq!(of_host, name.map(std::ffi::OsStr::new), "{agent}");
        }
    }

    #[test]
    fn a_session_homes_sign_in_file_is_named_without_a_home_folder_in_the_environment() {
        use crate::source_scan::{first_failing, flips, open_text, prepended, Scan};
        const NAMED: &str = "the name comes from the agent alone";
        const ALONE: &str = "the name asks for no home folder";
        let source = include_str!("agent_sandbox.rs");
        let alone = |scan: &Scan| {
            let asks = ["home_dir", "host_creds"];
            let none = asks.iter().all(|name| scan.paths(name).is_empty());
            first_failing(&[(none, ALONE)])
        };
        let scan = Scan::of_fn("agent_sandbox.rs", source, "sign_in_file");
        assert_eq!(alone(&scan), Ok(()));
        let asking = prepended(scan.label(), &open_text(&scan), "home_dir()?;");
        flips(&alone, &scan, &asking, "a home folder asked for", ALONE);
        let check = |scan: &Scan| {
            let named = scan.calls("sign_in_file").len() == 1;
            let by_path = !scan.paths("host_creds").is_empty();
            first_failing(&[(named && !by_path, NAMED)])
        };
        for name in ["seeded_creds", "ready_home"] {
            let scan = Scan::of_fn("agent_sandbox.rs", source, name);
            assert_eq!(check(&scan), Ok(()), "{name}");
            for by_path in [
                "host_creds(agent).and_then(|src| src.file_name())",
                "host_creds(agent).and(sign_in_file(agent))",
            ] {
                let mutant = open_text(&scan).replacen("sign_in_file(agent)", by_path, 1);
                flips(&check, &scan, &mutant, by_path, NAMED);
            }
        }
    }

    #[test]
    fn an_unlisted_agents_cleanup_removes_nothing() {
        let dir = private_temp_dir("gd-test-ag-home-").unwrap();
        let home = dir.path();
        let planted = home.join(".credentials.json");
        std::fs::write(&planted, "{}").unwrap();
        assert!(remove_seeded_creds(home, "antigravity").is_ok());
        assert!(planted.is_file(), "Claude's sign-in file stays");
    }

    #[test]
    fn antigravity_has_no_container_package_or_mcp_config() {
        assert_eq!(agent_npm_package("antigravity"), None);
        assert_eq!(container_mcp_config("antigravity"), None);
    }

    #[test]
    fn opencode_home_is_fresh_until_a_database_file_exists() {
        let dir = private_temp_dir("gd-test-oc-home-").unwrap();
        let home = dir.path();
        assert!(opencode_home_is_fresh(home), "empty home");
        std::fs::write(home.join("auth.json"), "{}").unwrap();
        for name in ["opencode-mcp.json", "opencode-.db", "opencode_2.db"] {
            std::fs::write(home.join(name), "{}").unwrap();
        }
        assert!(
            opencode_home_is_fresh(home),
            "seeded files are not a database"
        );
        std::fs::create_dir(home.join("opencode.db")).unwrap();
        assert!(
            opencode_home_is_fresh(home),
            "a directory is not a database"
        );
        std::fs::write(home.join("opencode-beta.db"), "").unwrap();
        assert!(!opencode_home_is_fresh(home), "a channel database");

        let dir2 = private_temp_dir("gd-test-oc-home-").unwrap();
        std::fs::write(dir2.path().join("opencode.db"), "").unwrap();
        assert!(!opencode_home_is_fresh(dir2.path()), "the default database");

        let missing = dir2.path().join("missing");
        assert!(
            !opencode_home_is_fresh(&missing),
            "an unlistable home is not fresh"
        );
    }

    // --- clean start ---

    /// A conversation's folder below the app's, and the path of `agent`'s home in it. Neither is
    /// made yet.
    fn home_to_clear(agent: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = private_temp_dir("gd-test-clean-start-").unwrap();
        let home = dir.path().join("agent-home").join("abc").join(agent);
        (dir, home)
    }

    /// Far longer than any test takes, for a wait that must not run out.
    const NEVER: Duration = Duration::from_secs(300);
    /// For a wait whose end is what is tested.
    const SHORT: Duration = Duration::from_millis(400);

    async fn clear(home: &Path, agent: &str) -> AppResult<Option<()>> {
        clear_home(home, agent, NEVER, &Notify::new()).await
    }

    #[track_caller]
    fn assert_cleared(cleared: AppResult<Option<()>>, who: &str) {
        assert!(matches!(cleared, Ok(Some(()))), "{who}: {cleared:?}");
    }

    #[track_caller]
    fn refusal_of(ended: AppResult<Option<()>>) -> String {
        match ended {
            Err(AppError::Command(said)) => said,
            other => panic!("no refusal: {other:?}"),
        }
    }

    /// Puts `name` into `home`: a file that holds its own name, or a folder with such a file.
    fn put(home: &Path, name: &str, is_folder: bool) {
        let at = home.join(name);
        let file = if is_folder { at.join("inside") } else { at };
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, name).unwrap();
    }

    const FOLDERS_OF_ALL: &[&str] = &[
        "backups",
        "debug",
        "plugins",
        "projects",
        "session-env",
        "sessions",
        "shell-snapshots",
        "skills",
        ".tmp",
        "tmp",
        "cache",
        "thread-writer-locks",
        "shell_snapshots",
        "generated_images",
        "rollout-images",
        "installed-plugins",
        "logs",
        "session-state",
        "log",
        "repos",
        "shell",
        "storage",
        "tool-output",
        "blobs",
        "snapshot",
        "bin",
        "commands",
        "agents",
        "rules",
        "prompts",
        "hooks",
    ];
    const FILES_OF_ALL: &[&str] = &[
        ".credentials.json",
        ".last-cleanup",
        "mcp.json",
        "auth.json",
        "config.toml",
        "installation_id",
        "models_cache.json",
        ".sandbox_migration",
        "config.json",
        "settings.json.lock",
        "opencode-mcp.json",
        "settings.json",
        "remote-settings.json",
        "CLAUDE.md",
        "AGENTS.md",
        "hooks.json",
        "mcp-config.json",
    ];
    const DATABASES_OF_ALL: &[&str] = &[
        "goals_1.sqlite",
        "logs_2.sqlite",
        "memories_1.sqlite",
        "queue_1.sqlite",
        "thread_history_1.sqlite",
        "state_5.sqlite",
        "session-store.db",
        "opencode.db",
        "opencode-next.db",
    ];

    /// What stays, written out by hand, in the order the names sort in.
    const STAYING: [(&str, &[&str]); 5] = [
        ("claude", &["projects"]),
        (
            "codex",
            &[
                "generated_images",
                "rollout-images",
                "sessions",
                "state_5.sqlite",
                "state_5.sqlite-journal",
                "state_5.sqlite-shm",
                "state_5.sqlite-wal",
                "thread_history_1.sqlite",
                "thread_history_1.sqlite-journal",
                "thread_history_1.sqlite-shm",
                "thread_history_1.sqlite-wal",
            ],
        ),
        (
            "copilot",
            &[
                "session-state",
                "session-store.db",
                "session-store.db-journal",
                "session-store.db-shm",
                "session-store.db-wal",
            ],
        ),
        (
            "opencode",
            &[
                "auth.json",
                "blobs",
                "opencode-next.db",
                "opencode-next.db-journal",
                "opencode-next.db-shm",
                "opencode-next.db-wal",
                "opencode.db",
                "opencode.db-journal",
                "opencode.db-shm",
                "opencode.db-wal",
                "shell",
                "storage",
                "tool-output",
            ],
        ),
        ("another", &[]),
    ];

    #[tokio::test]
    async fn a_start_leaves_each_agent_its_conversation_and_nothing_else() {
        for (agent, staying) in STAYING {
            let (_dir, home) = home_to_clear(agent);
            for name in FOLDERS_OF_ALL {
                put(&home, name, true);
            }
            for name in FILES_OF_ALL {
                put(&home, name, false);
            }
            for name in DATABASES_OF_ALL {
                for end in ["", "-shm", "-wal", "-journal"] {
                    put(&home, &format!("{name}{end}"), false);
                }
            }
            let put_in = FOLDERS_OF_ALL.len() + FILES_OF_ALL.len() + 4 * DATABASES_OF_ALL.len();
            assert_eq!(names_in(&home).len(), put_in, "{agent}: premise");
            assert_cleared(clear(&home, agent).await, agent);
            assert_eq!(names_in(&home), staying, "{agent}");
            for name in staying {
                let at = home.join(name);
                let file = if at.is_dir() { at.join("inside") } else { at };
                let kept = std::fs::read_to_string(file).unwrap();
                assert_eq!(kept, *name, "{agent}");
            }
        }
    }

    /// Each one alone in its home, since Windows takes two names for one when only the letter
    /// case differs.
    #[tokio::test]
    async fn a_name_that_is_nearly_one_that_stays_goes() {
        for (agent, name, is_folder) in [
            ("claude", "Projects", true),
            ("claude", "xprojects", true),
            ("claude", "projects2", true),
            ("codex", "Sessions", true),
            ("codex", "State_5.sqlite", false),
            ("codex", "state_5.sqlite.bak", false),
            ("codex", "xstate_5.sqlite", false),
            ("codex", "state_.sqlite", false),
            ("codex", "state_notes.sqlite", false),
            ("codex", "state_5b.sqlite", false),
            ("codex", "state_5", false),
            ("codex", "thread_history_.sqlite", false),
            ("codex", "thread_history_notes.sqlite", false),
            ("codex", "goals_1.sqlite", false),
            ("codex", "logs_2.sqlite", false),
            ("codex", "memories_1.sqlite", false),
            ("codex", "queue_1.sqlite", false),
            ("copilot", "session-store.db2", false),
            ("copilot", "Session-store.db", false),
            ("opencode", "opencode.db-old", false),
            ("opencode", "opencode-.db", false),
            ("opencode", "opencode2.db", false),
            ("opencode", "opencode_next.db", false),
            ("opencode", "OpenCode.db", false),
            ("opencode", "opencode.DB", false),
            ("opencode", "auth.json-wal", false),
            ("opencode", "Auth.json", false),
        ] {
            let (_dir, home) = home_to_clear(agent);
            put(&home, name, is_folder);
            assert_cleared(clear(&home, agent).await, name);
            assert!(names_in(&home).is_empty(), "{agent}: {name} is left");
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_name_that_is_no_text_goes() {
        use std::os::unix::ffi::OsStrExt;
        let (_dir, home) = home_to_clear("opencode");
        std::fs::create_dir_all(&home).unwrap();
        let name = std::ffi::OsStr::from_bytes(b"opencode-\xff.db");
        std::fs::write(home.join(name), "").unwrap();
        assert_cleared(clear(&home, "opencode").await, "no text");
        assert!(names_in(&home).is_empty());
    }

    #[tokio::test]
    async fn a_staying_name_of_another_kind_goes() {
        for (agent, staying) in STAYING.into_iter().filter(|(_, names)| !names.is_empty()) {
            let (_dir, home) = home_to_clear(agent);
            for name in staying {
                put(&home, name, !FOLDERS_OF_ALL.contains(name));
            }
            assert_cleared(clear(&home, agent).await, agent);
            assert!(names_in(&home).is_empty(), "{agent}: {:?}", names_in(&home));
            // opencode's turn removes this one itself, and tells the user when it can't.
            assert!(remove_seeded_creds(&home, agent).is_ok(), "{agent}");
        }
    }

    #[tokio::test]
    async fn a_link_with_a_staying_name_goes_and_its_target_stays_whole() {
        for (agent, staying) in STAYING {
            let (dir, home) = home_to_clear(agent);
            std::fs::create_dir_all(&home).unwrap();
            put(dir.path(), "outside", true);
            let outside = dir.path().join("outside");
            for name in staying.iter().chain(&["skills"]) {
                link_to_folder(&outside, &home.join(name));
            }
            assert_cleared(clear(&home, agent).await, agent);
            assert!(names_in(&home).is_empty(), "{agent}: {:?}", names_in(&home));
            #[cfg(unix)]
            {
                for name in staying {
                    std::os::unix::fs::symlink(outside.join("inside"), home.join(name)).unwrap();
                }
                assert_cleared(clear(&home, agent).await, agent);
                assert!(names_in(&home).is_empty(), "{agent}: {:?}", names_in(&home));
            }
            let kept = std::fs::read_to_string(outside.join("inside")).unwrap();
            assert_eq!(kept, "outside", "{agent}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_pipe_in_a_home_goes() {
        let (_dir, home) = home_to_clear("opencode");
        std::fs::create_dir_all(&home).unwrap();
        for name in ["opencode.db", "auth.json", "pipe"] {
            let made = std::process::Command::new("mkfifo")
                .arg(home.join(name))
                .status();
            assert!(made.is_ok_and(|status| status.success()), "mkfifo");
        }
        assert_cleared(clear(&home, "opencode").await, "pipes");
        assert!(names_in(&home).is_empty(), "{:?}", names_in(&home));
    }

    #[tokio::test]
    async fn opencodes_sign_in_keeps_its_bytes_and_its_time() {
        let (_dir, home) = home_to_clear("opencode");
        put(&home, "auth.json", false);
        put(&home, "opencode.db", false);
        put(&home, "snapshot", true);
        let file = home.join("auth.json");
        let long_ago = std::time::SystemTime::now() - Duration::from_secs(90_000);
        let open = std::fs::File::options().write(true).open(&file).unwrap();
        open.set_modified(long_ago).unwrap();
        drop(open);
        let before = file.metadata().unwrap().modified().unwrap();
        assert_cleared(clear(&home, "opencode").await, "opencode");
        assert_eq!(names_in(&home), ["auth.json", "opencode.db"]);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "auth.json");
        assert_eq!(file.metadata().unwrap().modified().unwrap(), before);
    }

    #[tokio::test]
    async fn what_lies_beside_a_home_stays() {
        let (_dir, home) = home_to_clear("claude");
        let conversation = home.parent().unwrap();
        for name in ["npm", "npx-cut-off", "codex"] {
            put(conversation, name, true);
        }
        put(&home, "skills", true);
        assert_cleared(clear(&home, "claude").await, "claude");
        assert!(names_in(&home).is_empty());
        let there = ["claude", "codex", "npm", "npx-cut-off"];
        assert_eq!(names_in(conversation), there);
        for name in ["npm", "npx-cut-off", "codex"] {
            assert_eq!(names_in(&conversation.join(name)), ["inside"], "{name}");
        }
    }

    #[tokio::test]
    async fn a_first_turn_gets_its_empty_home() {
        let (_dir, home) = home_to_clear("claude");
        let conversation = home.parent().unwrap();
        for (gone, what) in [
            (None, "no folder of homes"),
            (Some(conversation), "no conversation folder"),
            (Some(home.as_path()), "no home"),
        ] {
            if let Some(gone) = gone {
                std::fs::remove_dir_all(gone).unwrap();
            }
            assert_cleared(clear(&home, "claude").await, what);
            assert_eq!(names_in(conversation), ["claude"], "{what}");
            assert!(names_in(&home).is_empty(), "{what}");
        }
        assert_cleared(clear(&home, "claude").await, "an empty home");
        assert!(names_in(&home).is_empty());
    }

    /// On Windows what lies below a plain file is "not found", as on a drive that is away.
    #[tokio::test]
    async fn a_home_that_cannot_be_made_ends_the_start() {
        let dir = private_temp_dir("gd-test-clean-start-").unwrap();
        put(dir.path(), "file", false);
        let homes = dir.path().join("file").join("agent-home");
        let home = homes.join("abc").join("claude");
        #[cfg(windows)]
        assert!(matches!(look(&home), Ok(None)), "premise");
        let said = refusal_of(clear(&home, "claude").await);
        let expected = format!("{TRY_AGAIN}({}: ", homes.display());
        assert!(said.starts_with(&expected), "{said}");
    }

    const TRY_AGAIN: &str =
        "GitDesktop couldn't clear the container's folder, so this turn didn't start. Try again. ";

    fn link_refusal(link: &Path) -> String {
        format!(
            "GitDesktop couldn't clear the container's folder, so this turn didn't start: {} is a link to another place. Put a normal folder there, then try again.",
            link.display()
        )
    }

    /// Neither the start nor the close touches what is behind the link, a file with the name of
    /// our own included.
    #[tokio::test]
    async fn a_linked_home_or_conversation_folder_ends_the_start_and_its_target_stays() {
        for agent in ["claude", "codex", "copilot", "opencode"] {
            for link_the_home in [true, false] {
                let (dir, home) = home_to_clear(agent);
                let outside = dir.path().join("outside");
                let target = outside.join(if link_the_home { "" } else { agent });
                let (tools, _) = container_mcp_config(agent).unwrap();
                put(&target, "skills", true);
                put(&target, tools, false);
                put(&target, &crate::fsops::temp_name(tools, "tmp"), false);
                let there = names_in(&target);
                assert_eq!(there.len(), 3, "{agent}: premise");
                let link = if link_the_home {
                    home.as_path()
                } else {
                    home.parent().unwrap()
                };
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                link_to_folder(&outside, link);
                let said = refusal_of(clear(&home, agent).await);
                assert_eq!(said, link_refusal(link), "{agent}");
                forget_tools_file(&home, agent);
                let at_link = link.display();
                assert_eq!(names_in(&target), there, "{agent}: {at_link}");
                assert_eq!(names_in(&target.join("skills")), ["inside"], "{agent}");
            }
        }
    }

    #[tokio::test]
    async fn a_link_to_nothing_ends_the_start_and_its_target_is_not_made() {
        for link_the_home in [true, false] {
            let (dir, home) = home_to_clear("claude");
            let link = if link_the_home {
                home.as_path()
            } else {
                home.parent().unwrap()
            };
            let outside = dir.path().join("outside");
            std::fs::create_dir(&outside).unwrap();
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            link_to_folder(&outside, link);
            std::fs::remove_dir(&outside).unwrap();
            let said = refusal_of(clear(&home, "claude").await);
            assert_eq!(said, link_refusal(link));
            assert!(matches!(look(&outside), Ok(None)), "the target was made");
        }
    }

    #[tokio::test]
    async fn homes_kept_through_a_link_are_cleared_as_always() {
        let (dir, home) = home_to_clear("claude");
        let elsewhere = dir.path().join("elsewhere");
        let real = elsewhere.join("abc").join("claude");
        put(&real, "skills", true);
        put(&real, "projects", true);
        link_to_folder(&elsewhere, &dir.path().join("agent-home"));
        assert_cleared(clear(&home, "claude").await, "a linked folder of homes");
        assert_eq!(names_in(&real), ["projects"]);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_file_held_for_a_moment_is_waited_for() {
        let (_dir, home) = home_to_clear("claude");
        put(&home, "skills", true);
        put(&home, "projects", true);
        put(&home, "settings.json", false);
        let held = [
            home.join("skills").join("inside"),
            home.join("settings.json"),
        ];
        let held = held.map(|file| hold(&file));
        let start = Instant::now();
        let lets_go = async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(held);
        };
        let clearing = async { (clear(&home, "claude").await, start.elapsed()) };
        let ((cleared, took), ()) = tokio::join!(clearing, lets_go);
        assert_cleared(cleared, "held for a moment");
        assert!(took >= Duration::from_millis(300), "{took:?}");
        assert_eq!(names_in(&home), ["projects"]);
    }

    /// The other entries go all the same, those listed after the held one too.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_file_held_for_good_ends_the_start_and_the_conversation_stays_whole() {
        for (agent, staying) in STAYING {
            let (_dir, home) = home_to_clear(agent);
            for name in staying {
                put(&home, name, FOLDERS_OF_ALL.contains(name));
            }
            for name in ["a-first", "held", "z-last"] {
                put(&home, name, true);
            }
            let _held = hold(&home.join("held").join("inside"));
            let start = Instant::now();
            let ended = clear_home(&home, agent, SHORT, &Notify::new()).await;
            let said = refusal_of(ended);
            assert!(start.elapsed() >= SHORT, "{agent}");
            let expected = format!(
                "GitDesktop couldn't clear the container's folder, so this turn didn't start. Close any program that has a file in that folder open, then try again. ({})",
                home.join("held").display()
            );
            assert_eq!(said, expected, "{agent}");
            let mut left = [staying, &["held"]].concat();
            left.sort_unstable();
            assert_eq!(names_in(&home), left, "{agent}");
            for name in staying {
                let at = home.join(name);
                let file = if at.is_dir() { at.join("inside") } else { at };
                assert_eq!(std::fs::read_to_string(file).unwrap(), *name, "{agent}");
            }
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_stop_while_a_held_file_is_waited_for_ends_the_start_without_a_refusal() {
        let (_dir, home) = home_to_clear("claude");
        put(&home, "held", false);
        let _held = hold(&home.join("held"));
        let cancel = Notify::new();
        let start = Instant::now();
        let stops = async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            cancel.notify_one();
        };
        let (ended, ()) = tokio::join!(clear_home(&home, "claude", NEVER, &cancel), stops);
        assert!(matches!(ended, Ok(None)), "{ended:?}");
        assert!(start.elapsed() < NEVER);
    }

    #[tokio::test]
    async fn a_stop_before_a_refusal_ends_the_start_without_it() {
        let (dir, home) = home_to_clear("claude");
        put(dir.path(), "outside", true);
        std::fs::create_dir_all(home.parent().unwrap()).unwrap();
        link_to_folder(&dir.path().join("outside"), &home);
        let cancel = Notify::new();
        cancel.notify_one();
        let ended = clear_home(&home, "claude", NEVER, &cancel).await;
        assert!(matches!(ended, Ok(None)), "{ended:?}");
        // Without a refusal the stop is left for whoever asks next.
        let another = home.with_file_name("codex");
        std::fs::create_dir(&another).unwrap();
        cancel.notify_one();
        let cleared = clear_home(&another, "codex", NEVER, &cancel).await;
        assert_cleared(cleared, "codex");
        let kept = tokio::time::timeout(Duration::from_secs(5), cancel.notified()).await;
        assert!(kept.is_ok(), "the stop was spent");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closed_folders_in_a_home_go_and_what_a_link_names_keeps_its_rights() {
        for closed_home in [false, true] {
            for seat in seats() {
                let who = seat.who();
                fill_with_closed(&seat, &seat.home(), true);
                for (name, mode) in [("none", NO_RIGHTS), ("no-write", NO_WRITE)] {
                    fill_with_closed(&seat, &seat.home().join(name), true);
                    close(&seat.home().join(name), mode);
                }
                if closed_home {
                    close(&seat.home(), NO_RIGHTS);
                }
                assert_cleared(clear(&seat.home(), seat.agent).await, &who);
                // Root clears a closed home too, so the rights are looked at themselves.
                assert_eq!(mode_of(&seat.home()) & 0o700, 0o700, "{who}");
                assert!(seat.in_home().is_empty(), "{who}: {:?}", seat.in_home());
                assert_outside_kept(&seat);
            }
        }
    }

    /// A container can make them, and in a plain path Windows takes each for another name.
    #[cfg(windows)]
    #[tokio::test]
    async fn names_that_windows_reads_as_others_go() {
        let (_dir, home) = home_to_clear("claude");
        std::fs::create_dir_all(&home).unwrap();
        let real = crate::fsops::verbatim_path(&home).unwrap();
        for name in ["x.", "nul"] {
            std::fs::write(real.join(name), "").unwrap();
        }
        for name in ["projects", "projects."] {
            std::fs::create_dir(real.join(name)).unwrap();
            std::fs::write(real.join(name).join("con"), name).unwrap();
        }
        let premise = ["nul", "projects", "projects.", "x."];
        assert_eq!(names_in(&home), premise, "premise");
        let cleared = clear(&home, "claude").await;
        let kept = std::fs::read_to_string(real.join("projects").join("con"));
        assert_eq!(kept.unwrap_or_default(), "projects");
        assert_cleared(cleared, "odd names");
        assert_eq!(names_in(&home), ["projects"]);
    }

    /// macOS refuses a name that isn't valid Unicode.
    #[cfg(any(windows, target_os = "linux"))]
    #[tokio::test]
    async fn a_home_whose_path_is_no_text_is_left_as_it_is() {
        let dir = private_temp_dir("gd-test-clean-start-").unwrap();
        #[cfg(windows)]
        let odd: std::ffi::OsString = std::os::windows::ffi::OsStringExt::from_wide(&[0xD800]);
        #[cfg(target_os = "linux")]
        let odd: std::ffi::OsString = std::os::unix::ffi::OsStringExt::from_vec(vec![b'a', 0xff]);
        let home = dir.path().join(odd).join("abc").join("claude");
        put(&home, "skills", true);
        let said = refusal_of(clear(&home, "claude").await);
        let expected = format!("GitDesktop couldn't clear the container's folder, so this turn didn't start. Try again. ({}: the path isn't valid Unicode)", home.display());
        assert_eq!(said, expected);
        assert_eq!(names_in(&home.join("skills")), ["inside"]);
    }

    #[test]
    fn what_kept_a_home_from_being_cleared_is_said_with_its_path() {
        let start = "GitDesktop couldn't clear the container's folder, so this turn didn't start";
        let held =
            "Close any program that has a file in that folder open, then try again. (skills)";
        let said = |e: std::io::Error| {
            let left = NotCleared::Refused("skills".into(), e);
            (refusal_of(Err(left.refusal())), left.is_held())
        };
        use std::io::ErrorKind::{DirectoryNotEmpty, PermissionDenied};
        let not_empty = said(DirectoryNotEmpty.into());
        assert_eq!(not_empty, (format!("{start}. {held}"), true));
        let denied = said(PermissionDenied.into());
        let rights = format!("{start}: you don't have permission to change skills.");
        assert_eq!(denied, (rights, false));
        let full = said(std::io::Error::other("no space"));
        let other = format!("{start}. Try again. (skills: no space)");
        assert_eq!(full, (other, false));
        #[cfg(windows)]
        for code in [5, 32] {
            let raw = said(std::io::Error::from_raw_os_error(code));
            assert_eq!(raw, (format!("{start}. {held}"), true), "{code}");
        }
    }

    /// Turns the empty file `at` into what a pipe of a container is on NTFS: a reparse point with
    /// WSL's tag for one, and no data.
    #[cfg(windows)]
    fn become_pipe(at: &Path) {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        use windows_sys::Win32::System::{Ioctl::FSCTL_SET_REPARSE_POINT, IO::DeviceIoControl};
        const PIPE_TAG: u32 = 0x8000_0024;
        let mut options = std::fs::OpenOptions::new();
        let options = options
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        let file = options.open(at).unwrap();
        // The tag, then the length of the data and a reserved field, two bytes each.
        let header = [PIPE_TAG, 0];
        let mut written = 0;
        // SAFETY: `file` keeps the handle open for the call, `header` is given with its own
        // length, and without an OVERLAPPED the call is over once it returns.
        let is_done = unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                FSCTL_SET_REPARSE_POINT,
                header.as_ptr().cast(),
                std::mem::size_of_val(&header) as u32,
                std::ptr::null_mut(),
                0,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(is_done, 0, "{}", std::io::Error::last_os_error());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_containers_pipe_with_a_staying_name_goes_and_an_empty_file_stays() {
        for (agent, name) in [
            ("codex", "state_5.sqlite"),
            ("copilot", "session-store.db"),
            ("opencode", "opencode.db"),
            ("opencode", "auth.json"),
        ] {
            let (_dir, home) = home_to_clear(agent);
            std::fs::create_dir_all(&home).unwrap();
            let at = home.join(name);
            std::fs::write(&at, "").unwrap();
            assert_cleared(clear(&home, agent).await, name);
            assert_eq!(names_in(&home), [name], "{agent}: an empty file");
            become_pipe(&at);
            let there = at.symlink_metadata().unwrap();
            let premise = (there.is_file(), there.len());
            assert_eq!(premise, (true, 0), "{agent}: premise");
            assert_cleared(clear(&home, agent).await, name);
            assert_eq!(names_in(&home), [""; 0], "{agent}: a pipe");
        }
    }

    #[test]
    fn a_home_is_cleared_when_the_listing_after_the_removals_says_so() {
        use crate::source_scan::{first_failing, flips, open_text, Scan};
        let home = Path::new("home");
        assert!(nothing_left(home, (Vec::new(), None)).is_ok());
        let said = |listed| {
            let left = nothing_left(home, listed).unwrap_err();
            (left.is_held(), refusal_of(Err(left.refusal())))
        };
        let names = || vec!["skills".into(), "tmp".into()];
        let (is_held, refusal) = said((names(), None));
        assert!(is_held, "it is waited for: {refusal}");
        let path = home.join("skills").display().to_string();
        assert!(refusal.ends_with(&format!("({path})")), "{refusal}");
        for names in [Vec::new(), names()] {
            let (is_held, refusal) = said((names, Some(std::io::Error::other("no answer"))));
            assert!(!is_held, "{refusal}");
            assert!(refusal.ends_with("(home: no answer)"), "{refusal}");
        }

        const LISTED: &str = "a pass ends with what a second listing says";
        const LAST: &str = "nothing_left(home, not_staying(&real, agent))";
        let check = |scan: &Scan| {
            let last = scan.stmts().last().is_some_and(|stmt| stmt.is(LAST));
            first_failing(&[(last, LISTED)])
        };
        let source = include_str!("agent_sandbox.rs");
        let scan = Scan::of_fn("agent_sandbox.rs", source, "clear_once");
        assert_eq!(check(&scan), Ok(()));
        let unlisted = open_text(&scan).replacen(LAST, "Ok(())", 1);
        flips(&check, &scan, &unlisted, "no second listing", LISTED);
    }

    #[tokio::test]
    async fn a_file_in_place_of_a_home_or_conversation_folder_ends_the_start() {
        let (_dir, home) = home_to_clear("claude");
        let conversation = home.parent().unwrap();
        for at in [home.as_path(), conversation] {
            let _ = std::fs::remove_dir_all(conversation);
            let name = at.file_name().unwrap().to_str().unwrap();
            put(at.parent().unwrap(), name, false);
            let said = refusal_of(clear(&home, "claude").await);
            assert_eq!(
                said,
                format!("{TRY_AGAIN}({}: not a directory)", at.display())
            );
            assert_eq!(std::fs::read_to_string(at).unwrap(), name);
        }
    }

    #[test]
    fn a_home_that_cannot_be_listed_is_not_taken_for_an_empty_one() {
        let (_dir, home) = home_to_clear("claude");
        put(home.parent().unwrap(), "claude", false);
        let (names, unread) = not_staying(&home, "claude");
        assert!(names.is_empty() && unread.is_some(), "{unread:?}");
    }

    const RUN: &str = "gd-agent-abc";
    const PROBE: &str = "gd-agent-abc-probe";
    const AUTH: &str = "gd-agent-abc-auth";

    /// What an engine answers to a look.
    #[derive(Clone)]
    enum Look {
        /// Exit 0 with this on stdout and on stderr.
        Lists(String, &'static str),
        Fails,
        /// The command stands until its limit ends it.
        Hangs,
        /// Exit 0 with nothing listed, once this is notified.
        Waits(Arc<Notify>),
    }

    /// A look's answer, by the engine and the number of its look, counted from 1.
    type Script = dyn Fn(&str, usize) -> Look + Send + Sync;

    /// Engines that answer by a script. Every `rm` answers that a removal is already under way,
    /// or stands until its limit ends it.
    #[derive(Clone)]
    struct Engines {
        script: Arc<Script>,
        asked: Arc<Mutex<Vec<String>>>,
        /// The engine and the time limit of each look, in order.
        look_limits: Arc<Mutex<Vec<(String, Duration)>>>,
        rm_hangs: bool,
        /// The engine of the turn, and its session.
        own: &'static str,
        session: &'static str,
        unsettled: Unsettled,
        /// Holds each engine's program.
        programs: Arc<tempfile::TempDir>,
    }

    impl Engines {
        fn new(script: impl Fn(&str, usize) -> Look + Send + Sync + 'static) -> Self {
            let programs = tempfile::tempdir().unwrap();
            for name in ["docker", "podman"] {
                std::fs::write(programs.path().join(name), "").unwrap();
            }
            Self {
                programs: Arc::new(programs),
                script: Arc::new(script),
                asked: Arc::default(),
                look_limits: Arc::default(),
                rm_hangs: false,
                own: "docker",
                session: "abc",
                unsettled: Unsettled::default(),
            }
        }
        /// These engines in a later start of the same run of the app.
        fn after(self, earlier: &Engines) -> Self {
            Self {
                unsettled: earlier.unsettled.clone(),
                programs: earlier.programs.clone(),
                ..self
            }
        }
        /// The engine `name` with its program.
        fn installed(&self, name: &str) -> Engine {
            (self.programs.path().join(name), name.into())
        }
        /// `podman` answers every look with `podmans`, Docker with nothing.
        fn podman(podmans: impl Fn(usize) -> Look + Send + Sync + 'static) -> Self {
            Self::new(move |engine, nth| match engine {
                "podman" => podmans(nth),
                _ => nothing(),
            })
        }
        async fn answer(self, bin: PathBuf, args: Vec<String>, limit: Duration) -> Answer {
            let engine = bin.file_name().unwrap().to_str().unwrap().to_string();
            let is_look = args[0] == "ps";
            if is_look {
                let mut limits = self.look_limits.lock().unwrap();
                limits.push((engine.clone(), limit));
            }
            let nth = {
                let mut asked = self.asked.lock().unwrap();
                asked.push(format!("{engine} {}", args.join(" ")));
                let looks = format!("{engine} ps ");
                asked.iter().filter(|a| a.starts_with(&looks)).count()
            };
            if !is_look && self.rm_hangs {
                tokio::time::sleep(limit).await;
                return Err(AppError::Timeout(limit.as_secs()));
            }
            if !is_look {
                let under_way = "removal of container is already in progress";
                return Ok((1, String::new(), under_way.into()));
            }
            match (self.script)(&engine, nth) {
                Look::Lists(stdout, stderr) => Ok((0, stdout, stderr.into())),
                Look::Fails => Ok((125, String::new(), "no connection".into())),
                Look::Waits(gate) => {
                    gate.notified().await;
                    Ok((0, String::new(), String::new()))
                }
                Look::Hangs => {
                    tokio::time::sleep(limit).await;
                    Err(AppError::Timeout(limit.as_secs()))
                }
            }
        }
        /// A turn on Docker, with Podman installed too, that nobody stops and no limit ends.
        async fn start(&self) -> AppResult<Option<()>> {
            self.start_with(both(), PATIENT, &Notify::new()).await
        }
        async fn start_with(
            &self,
            installed: impl Future<Output = Vec<Engine>> + Send + 'static,
            limits: EngineLimits,
            cancel: &Notify,
        ) -> AppResult<Option<()>> {
            let engines = self.clone();
            let ask = move |bin, args, limit| engines.clone().answer(bin, args, limit);
            let (own, names) = (self.installed(self.own), session_containers(self.session));
            let programs = self.programs.path().to_path_buf();
            let installed = async move {
                let found = installed.await.into_iter();
                found.map(|(at, name)| (programs.join(at), name)).collect()
            };
            nothing_runs(own, installed, names, ask, limits, &self.unsettled, cancel).await
        }
        /// The removals asked for, in order.
        fn removals(&self) -> Vec<String> {
            let asked = self.asked.lock().unwrap();
            let looks = |a: &&String| !a.contains(" ps ");
            asked.iter().filter(looks).cloned().collect()
        }
        fn looks_at(&self, engine: &str) -> usize {
            let asked = self.asked.lock().unwrap();
            let look = format!("{engine} ps -a --format {{{{.Names}}}}");
            asked.iter().filter(|a| **a == look).count()
        }
    }

    const PATIENT: EngineLimits = EngineLimits {
        call: NEVER,
        others: NEVER,
        gone: NEVER,
        pause: Duration::from_millis(5),
    };

    async fn both() -> Vec<Engine> {
        ["docker", "podman"].map(engine).to_vec()
    }

    fn engine(name: &str) -> Engine {
        (name.into(), name.into())
    }

    fn nothing() -> Look {
        Look::Lists(String::new(), "")
    }

    fn lists(name: &str) -> Look {
        Look::Lists(format!("another\n{name}\n"), "")
    }

    fn still_there(name: &str, engine: &str) -> String {
        format!("A container of this session couldn't be removed, so this turn didn't start. Remove {name} in {engine}, then try again.")
    }

    fn no_answer(engine: &str) -> String {
        format!("GitDesktop couldn't check whether a container of this session is still running, so this turn didn't start. Start or restart {engine}, then try again.")
    }

    /// For an engine the turn doesn't run on.
    fn no_answer_elsewhere(engine: &str) -> String {
        format!("GitDesktop couldn't check whether a container of this session is still running in {engine}, so this turn didn't start. Start or restart {engine}, then try again. If it no longer starts, restart GitDesktop.")
    }

    #[test]
    fn a_session_has_three_containers() {
        assert_eq!(session_containers("abc"), [RUN, PROBE, AUTH]);
    }

    #[tokio::test]
    async fn a_start_without_a_leftover_container_looks_once_at_each_engine() {
        let engines = Engines::new(|_, _| nothing());
        assert_cleared(engines.start().await, "nothing listed");
        assert_eq!(engines.removals(), [""; 0]);
        assert_eq!(engines.looks_at("docker"), 1);
        assert_eq!(engines.looks_at("podman"), 1);
        assert_eq!(engines.asked.lock().unwrap().len(), 2);
    }

    /// A longer name that holds one of ours, another container's name in the same line, and what
    /// an engine says on stderr.
    #[tokio::test]
    async fn only_a_whole_name_on_stdout_is_a_container_of_the_session() {
        let engines = Engines::new(|_, _| {
            let others = "gd-agent-abc2\ngd-agent-abc-probe2,xgd-agent-abc\n";
            Look::Lists(others.into(), "gd-agent-abc\n")
        });
        assert_cleared(engines.start().await, "none of ours");
        assert_eq!(engines.removals(), [""; 0]);
    }

    #[tokio::test]
    async fn each_of_the_sessions_containers_is_removed_by_its_name() {
        for name in [RUN, PROBE, AUTH] {
            for line in [name.to_string(), format!("web/{name},{name}\r")] {
                let engines = Engines::new(move |engine, nth| match (engine, nth) {
                    ("docker", 1) => lists(&line),
                    _ => nothing(),
                });
                assert_cleared(engines.start().await, name);
                assert_eq!(engines.removals(), [format!("docker rm -f {name}")]);
                assert_eq!(engines.looks_at("docker"), 2, "{name}");
            }
        }
    }

    #[tokio::test]
    async fn a_container_whose_removal_is_under_way_is_waited_for() {
        let engines = Engines::new(|engine, nth| match (engine, nth) {
            ("docker", 1) => lists(&format!("{RUN}\n{AUTH}")),
            ("docker", 2 | 4) => lists(RUN),
            // The answer before this one still counts.
            ("docker", 3) => Look::Fails,
            _ => nothing(),
        });
        assert_cleared(engines.start().await, "gone in the end");
        assert_eq!(engines.looks_at("docker"), 5);
        let removals = [RUN, AUTH, RUN, RUN, RUN].map(|name| format!("docker rm -f {name}"));
        assert_eq!(engines.removals(), removals);
    }

    #[tokio::test]
    async fn a_container_that_stays_ends_the_start_with_its_name_and_engine() {
        for (on, label) in [("docker", "Docker"), ("podman", "Podman")] {
            let engines = Engines::new(move |engine, _| match engine == on {
                true => lists(&format!("{AUTH}\n{PROBE}")),
                false => nothing(),
            });
            let limits = EngineLimits {
                gone: SHORT,
                ..PATIENT
            };
            let start = Instant::now();
            let ended = engines.start_with(both(), limits, &Notify::new()).await;
            assert_eq!(refusal_of(ended), still_there(PROBE, label));
            assert!(start.elapsed() >= SHORT, "{on}");
            let first_round = [PROBE, AUTH].map(|name| format!("{on} rm -f {name}"));
            let removals = engines.removals();
            assert!(removals.starts_with(&first_round), "{on}: {removals:?}");
            let other = if on == "docker" {
                "podman rm"
            } else {
                "docker rm"
            };
            let elsewhere = removals.iter().any(|a| a.starts_with(other));
            assert!(!elsewhere, "{on}: {removals:?}");
        }
    }

    /// Nobody knows then whether the container is still there.
    #[tokio::test]
    async fn an_engine_that_stops_answering_after_a_removal_is_named_and_no_container() {
        for (on, said) in [
            ("docker", no_answer("Docker")),
            ("podman", no_answer_elsewhere("Podman")),
        ] {
            let engines = Engines::new(move |engine, nth| match (engine == on, nth) {
                (true, 1) => lists(RUN),
                (true, _) => Look::Fails,
                _ => nothing(),
            });
            let limits = EngineLimits {
                gone: SHORT,
                ..PATIENT
            };
            let ended = engines.start_with(both(), limits, &Notify::new()).await;
            assert_eq!(refusal_of(ended), said);
            assert!(engines.looks_at(on) > 1, "{on}");
            let removals = engines.removals();
            let first_round = [format!("{on} rm -f {RUN}")];
            assert!(removals.starts_with(&first_round), "{on}: {removals:?}");
        }
    }

    #[tokio::test]
    async fn a_container_left_on_the_other_engine_is_removed_there() {
        let engines = Engines::podman(|nth| match nth {
            1 => lists(RUN),
            _ => nothing(),
        });
        assert_cleared(engines.start().await, "podman");
        assert_eq!(engines.removals(), [format!("podman rm -f {RUN}")]);
    }

    #[tokio::test]
    async fn a_turns_own_engine_that_gives_no_answer_ends_the_start() {
        let engines = Engines::new(|engine, _| match engine {
            "docker" => Look::Fails,
            _ => nothing(),
        });
        let said = refusal_of(engines.start().await);
        assert_eq!(said, no_answer("Docker"));
        assert_eq!(engines.removals(), [""; 0]);
    }

    #[tokio::test]
    async fn another_engine_that_gives_no_answer_is_passed_over() {
        for (look, others, what) in [(Look::Fails, NEVER, "fails"), (Look::Hangs, SHORT, "hangs")] {
            let engines = Engines::podman(move |_| look.clone());
            let limits = EngineLimits { others, ..PATIENT };
            let start = Instant::now();
            let ended = engines.start_with(both(), limits, &Notify::new()).await;
            assert_cleared(ended, what);
            assert!(start.elapsed() < NEVER, "{what}");
            assert_eq!(engines.looks_at("podman"), 1, "{what}");
            assert_eq!(engines.removals(), [""; 0], "{what}");
        }
    }

    const HASTY: EngineLimits = EngineLimits {
        call: SHORT,
        others: SHORT,
        gone: SHORT,
        ..PATIENT
    };

    /// A start whose waits end soon.
    async fn start_soon(engines: &Engines) -> AppResult<Option<()>> {
        engines.start_with(both(), HASTY, &Notify::new()).await
    }

    /// A start that was refused after Podman listed a container of the session.
    async fn refused_after_a_listing(then: Look) -> Engines {
        let engines = Engines::podman(move |nth| match nth {
            1 => lists(RUN),
            _ => then.clone(),
        });
        refusal_of(start_soon(&engines).await);
        engines
    }

    #[tokio::test]
    async fn an_engine_that_listed_a_container_has_to_say_that_it_is_gone() {
        for then in [Look::Fails, lists(RUN)] {
            let first = refused_after_a_listing(then).await;
            for look in [Look::Fails, Look::Hangs] {
                let silent = Engines::podman(move |_| look.clone()).after(&first);
                let said = refusal_of(start_soon(&silent).await);
                assert_eq!(said, no_answer_elsewhere("Podman"));
                assert_eq!(silent.looks_at("podman"), 1, "asked once");
            }
            let quiet = Engines::new(|_, _| nothing()).after(&first);
            assert_cleared(start_soon(&quiet).await, "Podman lists none");
            let silent = Engines::podman(|_| Look::Fails).after(&first);
            assert_cleared(start_soon(&silent).await, "settled");
        }
    }

    /// The lookup can take long, or miss an engine that is there.
    #[tokio::test]
    async fn a_remembered_engine_is_asked_whatever_the_lookup_says() {
        for is_missed in [false, true] {
            let first = refused_after_a_listing(Look::Fails).await;
            let start = |engines: Engines| async move {
                let installed = async move {
                    if !is_missed {
                        std::future::pending::<()>().await;
                    }
                    vec![engine("docker")]
                };
                engines.start_with(installed, HASTY, &Notify::new()).await
            };
            let silent = Engines::podman(|_| Look::Fails).after(&first);
            let said = refusal_of(start(silent).await);
            assert_eq!(said, no_answer_elsewhere("Podman"));
            let quiet = Engines::new(|_, _| nothing()).after(&first);
            assert_cleared(start(quiet.clone()).await, "Podman lists none");
            assert_eq!(quiet.looks_at("podman"), 1);
            assert_cleared(start(quiet.clone()).await, "nobody is remembered");
            assert_eq!(quiet.looks_at("podman"), 1, "asked once more");
        }
    }

    #[tokio::test]
    async fn a_remembered_engine_gets_longer_than_the_others() {
        let first = refused_after_a_listing(Look::Fails).await;
        let answers = Arc::new(Notify::new());
        let gate = answers.clone();
        let slow = Engines::podman(move |_| Look::Waits(gate.clone())).after(&first);
        let limits = EngineLimits {
            others: Duration::ZERO,
            ..PATIENT
        };
        let start = async { slow.start_with(both(), limits, &Notify::new()).await };
        let late = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            answers.notify_one();
        };
        let (ended, ()) = tokio::join!(start, late);
        assert_cleared(ended, "a slow answer");
        let mut looks = slow.look_limits.lock().unwrap().clone();
        looks.retain(|(engine, _)| engine == "podman");
        assert_eq!(looks, [("podman".to_string(), limits.call)]);
        let silent = Engines::podman(|_| Look::Fails).after(&first);
        assert_cleared(start_soon(&silent).await, "settled");
    }

    /// Runs `sequence`, which keeps in `awaited` what it waits for, and names that when it
    /// doesn't come.
    async fn in_time<T>(awaited: &Cell<&str>, sequence: impl Future<Output = T>) -> T {
        match tokio::time::timeout(Duration::from_secs(60), sequence).await {
            Ok(ended) => ended,
            Err(_) => panic!("never came: {}", awaited.get()),
        }
    }

    /// The other engines were passed over, and then a look at one ends ahead of the turn's own
    /// engine.
    #[tokio::test]
    async fn a_container_that_is_listed_late_counts_before_the_clearing() {
        for then_answers in [true, false] {
            let own_answers = Arc::new(Notify::new());
            let gate = own_answers.clone();
            let engines = Engines::new(move |engine, nth| match (engine, nth) {
                ("docker", _) => Look::Waits(gate.clone()),
                (_, 1) => lists(RUN),
                (_, 2) if then_answers => lists(RUN),
                _ if then_answers => nothing(),
                _ => Look::Fails,
            });
            let (found, lookup) = tokio::sync::oneshot::channel();
            let installed = async { lookup.await.unwrap() };
            let limits = EngineLimits {
                others: Duration::ZERO,
                ..PATIENT
            };
            let start = async { engines.start_with(installed, limits, &Notify::new()).await };
            let awaited = Cell::new("the look at Docker");
            let late = async {
                while engines.looks_at("docker") == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
                assert!(found.send(both().await).is_ok(), "the lookup was ended");
                awaited.set("the container that Podman lists");
                while engines.unsettled.entries().is_empty() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                assert_eq!(engines.removals(), [""; 0], "premise: only looked at");
                own_answers.notify_one();
                awaited.set("the end of the start");
            };
            let sequence = async { tokio::join!(start, late) };
            let (ended, ()) = in_time(&awaited, sequence).await;
            if then_answers {
                assert_cleared(ended, "removed on Podman");
                assert_eq!(engines.removals(), [format!("podman rm -f {RUN}")]);
            } else {
                assert_eq!(refusal_of(ended), no_answer_elsewhere("Podman"));
            }
        }
    }

    /// The turn ran on Podman and was stopped, and the next one runs on Docker.
    #[tokio::test]
    async fn a_removal_after_a_kill_counts_only_with_an_answer_of_0() {
        let answers: [(fn() -> Answer, bool); 3] = [
            (|| Ok((0, String::new(), String::new())), true),
            (|| Ok((125, String::new(), "no connection".into())), false),
            (|| Err(AppError::Timeout(15)), false),
        ];
        for name in [RUN, PROBE, AUTH] {
            for (answer, is_removed) in answers {
                let silent = Engines::podman(|_| Look::Fails);
                let (bin, engine) = silent.installed("podman");
                let killed = SessionContainer::new(&bin, &engine, "abc", name.into());
                let asked = Mutex::new(Vec::new());
                let ask = |bin: PathBuf, args: Vec<String>, _| {
                    asked.lock().unwrap().push((bin, args.join(" ")));
                    std::future::ready(answer())
                };
                killed.remove_with(ask, &silent.unsettled).await;
                let removal = (bin, format!("rm -f {name}"));
                assert_eq!(asked.into_inner().unwrap(), [removal]);
                let ended = start_soon(&silent).await;
                if is_removed {
                    assert_cleared(ended, name);
                    continue;
                }
                assert_eq!(refusal_of(ended), no_answer_elsewhere("Podman"), "{name}");
                let quiet = Engines::new(|_, _| nothing()).after(&silent);
                assert_cleared(start_soon(&quiet).await, name);
                assert_cleared(start_soon(&silent).await, "settled");
            }
        }
    }

    #[tokio::test]
    async fn a_turns_own_engine_that_listed_a_container_has_to_answer_the_next_turn_on_another() {
        let own = "podman";
        let on_podman = Engines {
            own,
            ..Engines::podman(|nth| match nth {
                1 => lists(RUN),
                _ => Look::Fails,
            })
        };
        assert_eq!(
            refusal_of(start_soon(&on_podman).await),
            no_answer("Podman")
        );
        let silent = Engines::podman(|_| Look::Fails).after(&on_podman);
        let said = refusal_of(start_soon(&silent).await);
        assert_eq!(said, no_answer_elsewhere("Podman"));
        let on_podman = Engines {
            own,
            ..Engines::new(|_, _| nothing()).after(&silent)
        };
        assert_cleared(start_soon(&on_podman).await, "its own engine lists none");
        assert_cleared(start_soon(&silent).await, "settled");
    }

    #[tokio::test]
    async fn an_engine_that_is_not_installed_any_more_is_forgotten() {
        let first = refused_after_a_listing(Look::Fails).await;
        let (program, _) = first.installed("podman");
        std::fs::remove_file(&program).unwrap();
        // One that the lookup finds in another place is like any other engine.
        let moved = async { vec![engine("docker"), ("elsewhere".into(), "podman".into())] };
        let elsewhere = Engines::new(|engine, _| match engine {
            "docker" => nothing(),
            _ => Look::Fails,
        });
        let elsewhere = elsewhere.after(&first);
        let ended = elsewhere.start_with(moved, HASTY, &Notify::new()).await;
        assert_cleared(ended, "Podman is gone");
        assert_eq!(elsewhere.looks_at("podman"), 0);
        assert_eq!(elsewhere.looks_at("elsewhere"), 1);
        std::fs::write(&program, "").unwrap();
        let silent = Engines::podman(|_| Look::Fails).after(&first);
        assert_cleared(start_soon(&silent).await, "installed again");
    }

    #[test]
    fn only_a_program_that_was_deleted_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("podman");
        assert!(program_is_gone(&program));
        assert!(program_is_gone(&dir.path().join("no").join("podman")));
        std::fs::write(&program, "").unwrap();
        assert!(!program_is_gone(&program));
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&program, &link).unwrap();
            assert!(!program_is_gone(&link));
            std::fs::remove_file(&program).unwrap();
            assert!(program_is_gone(&link), "without its target");
            let away = dir.path().join("away");
            std::os::unix::fs::symlink(dir.path().join("drive"), &away).unwrap();
            assert!(
                !program_is_gone(&away.join("podman")),
                "a drive that is away"
            );
        }
    }

    #[tokio::test]
    async fn what_an_engine_owes_one_session_is_nothing_to_another() {
        let first = refused_after_a_listing(Look::Fails).await;
        let of_another = |engines: Engines| Engines {
            session: "abd",
            ..engines.after(&first)
        };
        let silent = of_another(Engines::podman(|_| Look::Fails));
        assert_cleared(start_soon(&silent).await, "another session");
        let quiet = of_another(Engines::new(|_, _| nothing()));
        assert_cleared(start_soon(&quiet).await, "another session");
        let silent = Engines::podman(|_| Look::Fails).after(&first);
        let said = refusal_of(start_soon(&silent).await);
        assert_eq!(said, no_answer_elsewhere("Podman"));
    }

    #[tokio::test]
    async fn a_stop_settles_no_engine() {
        let listed = Engines {
            rm_hangs: true,
            ..Engines::podman(|_| lists(RUN))
        };
        let hangs = Engines::podman(|_| Look::Hangs).after(&listed);
        for (engines, what) in [(&listed, "a removal"), (&hangs, "the wait for an answer")] {
            let cancel = Notify::new();
            let stops = async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                cancel.notify_one();
            };
            let (ended, ()) = tokio::join!(engines.start_with(both(), PATIENT, &cancel), stops);
            assert!(matches!(ended, Ok(None)), "{what}: {ended:?}");
            let silent = Engines::podman(|_| Look::Fails).after(engines);
            let said = refusal_of(start_soon(&silent).await);
            assert_eq!(said, no_answer_elsewhere("Podman"), "{what}");
        }
        assert_eq!(listed.removals(), [format!("podman rm -f {RUN}")]);
    }

    /// By then the next turn can run in a container of the same name, so a late listing is only
    /// remembered.
    #[tokio::test]
    async fn an_engine_found_too_late_is_still_looked_at_and_nothing_is_removed_there() {
        let engines = Engines::podman(|_| lists(RUN));
        let (found, lookup) = tokio::sync::oneshot::channel();
        let late = async { lookup.await.unwrap() };
        let limits = EngineLimits {
            others: SHORT,
            ..PATIENT
        };
        let ended = engines.start_with(late, limits, &Notify::new()).await;
        assert_cleared(ended, "a slow lookup");
        let released = found.send(vec![engine("podman")]);
        assert!(released.is_ok(), "the lookup was ended with the start");
        let looked = async {
            while engines.looks_at("podman") == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let looked = tokio::time::timeout(NEVER, looked).await;
        assert!(looked.is_ok(), "no look at the engine found late");
        tokio::time::sleep(PATIENT.pause * 10).await;
        assert_eq!(engines.removals(), [""; 0]);
        let silent = Engines::podman(|_| Look::Fails).after(&engines);
        let said = refusal_of(start_soon(&silent).await);
        assert_eq!(said, no_answer_elsewhere("Podman"));
    }

    #[tokio::test]
    async fn an_empty_answer_that_comes_too_late_settles_nothing() {
        let engines = Engines::new(|_, _| nothing());
        let (found, lookup) = tokio::sync::oneshot::channel();
        let late = async { lookup.await.unwrap() };
        let awaited = Cell::new("the end of the start");
        let sequence = async {
            let ended = engines.start_with(late, HASTY, &Notify::new()).await;
            assert_cleared(ended, "a slow lookup");
            // As a later start does.
            let podman = engines.installed("podman");
            engines.unsettled.remember(RUN, &podman);
            assert!(found.send(vec![engine("podman")]).is_ok());
            awaited.set("the look at Podman");
            while engines.looks_at("podman") == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            tokio::time::sleep(PATIENT.pause * 10).await;
            awaited.set("the remembered engines");
            assert_eq!(engines.unsettled.others(RUN, "docker").await, [podman]);
        };
        in_time(&awaited, sequence).await;
    }

    #[tokio::test]
    async fn a_stop_ends_the_wait_for_the_engines_at_once() {
        let hangs = Engines::new(|_, _| Look::Hangs);
        let stays = Engines::new(|_, _| lists(RUN));
        let stands = Engines {
            rm_hangs: true,
            ..Engines::new(|engine, _| match engine {
                "docker" => lists(RUN),
                _ => nothing(),
            })
        };
        for (engines, what) in [
            (hangs, "a look"),
            (stays, "between two looks"),
            (stands.clone(), "a removal"),
        ] {
            let cancel = Notify::new();
            let start = Instant::now();
            let stops = async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                cancel.notify_one();
            };
            let (ended, ()) = tokio::join!(engines.start_with(both(), PATIENT, &cancel), stops);
            assert!(matches!(ended, Ok(None)), "{what}: {ended:?}");
            assert!(start.elapsed() < NEVER, "{what}");
        }
        assert_eq!(stands.removals(), [format!("docker rm -f {RUN}")]);
        assert_eq!(stands.looks_at("docker"), 1, "stopped in the removal");
        let cancel = Notify::new();
        cancel.notify_one();
        let engines = Engines::new(|_, _| lists(RUN));
        let ended = engines.start_with(both(), PATIENT, &cancel).await;
        assert!(matches!(ended, Ok(None)), "{ended:?}");
        assert_eq!(engines.removals(), [""; 0], "stopped before the start");
    }

    #[test]
    fn a_clean_start_asks_for_containers_before_it_clears() {
        use crate::source_scan::{first_failing, flips, open_text, Kind, Scan};
        const ONE: &str = "one check of the containers and one clearing";
        const FIRST: &str = "the containers are checked before the clearing";
        const ENDS: &str = "a refusal of the check, or a stop in it, ends the start";
        const ANSWERS: &str = "the clearing's answer is the start's";
        const VALID: &str = "the id is checked before it names a folder";
        const CHECK: &str = "let Some(()) = nothing_runs(own, installed, names, ask_engine, limits, &UNSETTLED, cancel,).await? else { return Ok(None); };";
        const CLEAR: &str = "clear_home(&home, agent, HELD_FILE_WAIT, cancel).await";
        const ID: &str = "crate::sessions::validate_id(session_id)?;";
        const WHOSE: &str = "the home is the one of this session and agent";
        const HOME: &str = "let home = session_home(app, session_id, agent)?;";
        let check = |scan: &Scan| {
            let (runs, clears) = (scan.reach("nothing_runs"), scan.reach("clear_home"));
            let lets = scan.nodes().kind(Kind::Local);
            let ends = lets.iter().any(|stmt| stmt.is(CHECK));
            let stmts = scan.stmts();
            let ids = scan.reach("validate_id");
            let homes = stmts.iter().filter(|stmt| stmt.is(HOME)).count();
            first_failing(&[
                (runs.len() == 1 && clears.len() == 1, ONE),
                (scan.ordered(&[&runs, &clears]), FIRST),
                (ends, ENDS),
                (stmts.last().is_some_and(|stmt| stmt.is(CLEAR)), ANSWERS),
                (
                    stmts.first().is_some_and(|stmt| stmt.is(ID))
                        && scan.ordered(&[&ids, &scan.reach("session_home")]),
                    VALID,
                ),
                (homes == 1 && scan.reach("session_home").len() == 1, WHOSE),
            ])
        };
        let source = include_str!("agent_sandbox.rs");
        let scan = Scan::of_fn("agent_sandbox.rs", source, "clean_start");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        let at = scan.nodes().kind(Kind::Local);
        let at = at.filter(|stmt| stmt.is(CHECK)).expect_one().at();
        let whole = &text[at.clone()];
        let without = text.replacen(whole, "", 1);
        flips(&check, &scan, &without, "no check", ONE);
        let late = without.replacen(CLEAR, &format!("let done = {CLEAR}; {whole} done"), 1);
        flips(&check, &scan, &late, "cleared first", FIRST);
        let goes_on = text.replacen(".await?", ".await.unwrap_or(Some(()))", 1);
        flips(&check, &scan, &goes_on, "a refusal passed over", ENDS);
        let unstopped = text.replacen("return Ok(None);", "return Ok(Some(()));", 1);
        flips(&check, &scan, &unstopped, "a stop passed over", ENDS);
        let dropped = text.replacen(CLEAR, &format!("let _ = {CLEAR}; Ok(Some(()))"), 1);
        flips(&check, &scan, &dropped, "its answer dropped", ANSWERS);
        let any_id = text.replacen(ID, "", 1);
        flips(&check, &scan, &any_id, "any id", VALID);
        let another = HOME.replacen("agent)", "\"claude\")", 1);
        let of_another = text.replacen(HOME, &another, 1);
        flips(&check, &scan, &of_another, "another agent's home", WHOSE);
        let twice = text.replacen(HOME, &format!("{HOME} {another}"), 1);
        flips(&check, &scan, &twice, "a second home", WHOSE);
    }

    #[test]
    fn a_sign_in_of_this_computer_is_read_off_the_async_thread() {
        use crate::source_scan::{first_failing, flips, open_text, Scan};
        const LOOK: &str = "one look off the thread";
        const READ: &str = "one read off the thread";
        const GONE: &str = "one look for what is gone off the thread";
        let off = |scan: &Scan, name: &str| {
            let calls = scan.calls(name);
            let mut above = calls.first().and_then(|call| call.parent());
            while let Some(node) = above.as_ref().filter(|node| !node.is_named("off_thread")) {
                above = node.parent();
            }
            calls.len() == 1 && above.is_some()
        };
        let check = |scan: &Scan| {
            first_failing(&[
                (off(scan, "metadata"), LOOK),
                (off(scan, "read"), READ),
                (off(scan, "known_gone"), GONE),
            ])
        };
        let source = include_str!("agent_sandbox.rs");
        let scan = Scan::of_fn("agent_sandbox.rs", source, "copy_sign_in_from");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        for (step, clause) in [
            ("std::fs::metadata(at)", LOOK),
            ("std::fs::read(at)", READ),
            ("known_gone(&at, e)", GONE),
        ] {
            let on = format!("off_thread(move || {step})");
            let mutant = text.replacen(&on, &format!("std::future::ready({step})"), 1);
            flips(&check, &scan, &mutant, step, clause);
        }
    }

    #[test]
    fn custom_dockerfile_valid_requires_managed_base_from() {
        assert!(custom_dockerfile_valid(
            "FROM gitdesktop-agent:latest\nRUN echo hi\n"
        ));
        // Leading comments + blank lines before FROM are fine; the keyword is case-insensitive.
        assert!(custom_dockerfile_valid(
            "# my tools\n\nfrom gitdesktop-agent:latest\n"
        ));
        // Wrong/arbitrary base, an extra token (multi-stage `AS`), or no FROM are rejected.
        assert!(!custom_dockerfile_valid("FROM node:24-slim\n"));
        assert!(!custom_dockerfile_valid(
            "FROM gitdesktop-agent:latest AS build\n"
        ));
        assert!(!custom_dockerfile_valid("RUN echo hi\n"));
        assert!(!custom_dockerfile_valid(""));
        // `# syntax=` / `# escape=` parser directives at the very top are rejected: BuildKit
        // runs them before any instruction and `# syntax=` can load an arbitrary build frontend
        // that bypasses the managed base — even though the `FROM` line itself looks correct.
        assert!(!custom_dockerfile_valid(
            "# syntax=docker/dockerfile:1\nFROM gitdesktop-agent:latest\n"
        ));
        assert!(!custom_dockerfile_valid(
            "# escape=`\nFROM gitdesktop-agent:latest\n"
        ));
        // A directive commented out with `##` is an ordinary comment (Docker ignores it as a
        // directive), so it's accepted — only a single-`#` `# syntax=`/`# escape=` is a real one.
        assert!(custom_dockerfile_valid(
            "## syntax=docker/dockerfile:1\nFROM gitdesktop-agent:latest\n"
        ));
        // An ordinary leading comment (no `key=value`) is fine, and a `key=value` line that
        // isn't in the top directive block (e.g. an `ENV`) doesn't trip the directive scan.
        assert!(custom_dockerfile_valid(
            "# tools for this repo\nFROM gitdesktop-agent:latest\nENV FOO=bar\n"
        ));
    }

    const USABLE: &str = "FROM gitdesktop-agent:latest\nRUN echo hi\n";
    const NO_PLAIN_FILE: &str = "it isn't a plain file";

    /// Makes the repository's `.gitdesktop` a link to a folder below the one that holds it.
    fn linked_folder(room: &Room, target: &str) {
        let target = room.base.join(target);
        std::fs::create_dir_all(&target).unwrap();
        link(&room.base.join("repo/.gitdesktop"), &target);
    }

    fn folder_linked_to_nothing(room: &Room) {
        linked_folder(room, "gone");
        std::fs::remove_dir(room.base.join("gone")).unwrap();
    }

    fn folder_linked_in_a_circle(room: &Room) {
        folder_linked_to_nothing(room);
        link(&room.base.join("gone"), &room.base.join("repo/.gitdesktop"));
    }

    fn put_dockerfile(room: &Room, folder: &str, text: impl AsRef<[u8]>) {
        let file = room.base.join(folder).join("agent.Dockerfile");
        link_cases::put(&file, "");
        std::fs::write(file, text).unwrap();
    }

    /// The file itself as a link, which needs a right on Windows.
    fn linked_file(room: &Room, target: &str) {
        std::fs::create_dir(room.base.join("repo/.gitdesktop")).unwrap();
        let file = room.base.join("repo").join(CUSTOM_DOCKERFILE);
        link(&file, &room.base.join(target));
    }

    #[tokio::test]
    async fn a_custom_dockerfile_is_used_or_every_reader_says_why_not() {
        type Case = (
            &'static str,
            fn(&Room),
            Result<Option<String>, &'static str>,
        );
        let usable = || Ok(Some(USABLE.to_string()));
        let mut cases: Vec<Case> = vec![
            ("nothing there", |_| {}, Ok(None)),
            (
                "a file in the folder's place",
                |room| link_cases::put(&room.base.join("repo/.gitdesktop"), ""),
                Ok(None),
            ),
            (
                "plain",
                |room| put_dockerfile(room, "repo/.gitdesktop", USABLE),
                usable(),
            ),
            (
                "the folder linked out",
                |room| {
                    linked_folder(room, "repo-other/place");
                    put_dockerfile(room, "repo-other/place", USABLE);
                },
                Err(LED_AWAY),
            ),
            (
                "the folder linked out, no Dockerfile there",
                |room| linked_folder(room, "repo-other/place"),
                Ok(None),
            ),
            (
                "the folder linked into .git",
                |room| {
                    linked_folder(room, "repo/.git/place");
                    put_dockerfile(room, "repo/.git/place", USABLE);
                },
                Err(LED_AWAY),
            ),
            (
                "the folder linked to nothing",
                folder_linked_to_nothing,
                Ok(None),
            ),
            (
                "the folder linked in a circle",
                folder_linked_in_a_circle,
                Err(LED_AWAY),
            ),
            (
                "the folder linked inside the repository",
                |room| {
                    linked_folder(room, "repo/tools/place");
                    put_dockerfile(room, "repo/tools/place", USABLE);
                },
                usable(),
            ),
            (
                "1 MB",
                |room| put_dockerfile(room, "repo/.gitdesktop", one_megabyte()),
                Ok(Some(one_megabyte())),
            ),
            (
                "a byte more than 1 MB",
                |room| put_dockerfile(room, "repo/.gitdesktop", one_megabyte() + "#"),
                Err("it's larger than 1 MB"),
            ),
            (
                "a folder of that name",
                |room| {
                    std::fs::create_dir_all(room.base.join("repo").join(CUSTOM_DOCKERFILE)).unwrap()
                },
                Err(NO_PLAIN_FILE),
            ),
            (
                "not UTF-8",
                |room| put_dockerfile(room, "repo/.gitdesktop", b"FROM \xff\n"),
                Err("it isn't UTF-8 text"),
            ),
        ];
        if cfg!(unix) {
            cases.extend::<[Case; 4]>([
                (
                    "the file linked out",
                    |room| {
                        put_dockerfile(room, "repo-other", USABLE);
                        linked_file(room, "repo-other/agent.Dockerfile");
                    },
                    Err(LED_AWAY),
                ),
                (
                    "the file linked to nothing",
                    |room| linked_file(room, "repo/gone"),
                    Err(LED_AWAY),
                ),
                (
                    "the file linked to itself",
                    |room| linked_file(room, "repo/.gitdesktop/agent.Dockerfile"),
                    Err(LED_AWAY),
                ),
                (
                    "the file linked inside the repository",
                    |room| {
                        put_dockerfile(room, "repo/tools", USABLE);
                        linked_file(room, "repo/tools/agent.Dockerfile");
                    },
                    usable(),
                ),
            ]);
        }
        #[cfg(unix)]
        cases.push((
            "a pipe that nobody writes to",
            |room| {
                use std::os::unix::ffi::OsStrExt;
                std::fs::create_dir(room.base.join("repo/.gitdesktop")).unwrap();
                let pipe = room.base.join("repo").join(CUSTOM_DOCKERFILE);
                let pipe = std::ffi::CString::new(pipe.as_os_str().as_bytes()).unwrap();
                // SAFETY: `pipe` is a string that ends in a zero and outlives the call.
                assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
            },
            Err(NO_PLAIN_FILE),
        ));
        let mut wrong = Vec::new();
        for (case, make, expected) in cases {
            let room = Room::empty();
            make(&room);
            let repo = slashed(&room.base.join("repo"));
            let mut compare = |reader: &str, got: String, expected: String| {
                if got != expected {
                    let cut = |text: &str| text.chars().take(200).collect::<String>();
                    let (got, expected) = (cut(&got), cut(&expected));
                    wrong.push(format!("{case}, {reader}: got {got}, not {expected}"));
                }
            };
            let sentence = expected
                .as_ref()
                .err()
                .map(|reason| format!("Couldn't read .gitdesktop/agent.Dockerfile: {reason}."));
            let read = read_custom_dockerfile(&repo).map_err(|e| e.to_string());
            compare("the read", format!("{read:?}"), format!("{expected:?}"));
            // No engine has this path, so a usable one counts as not built.
            let image = resolve_session_image(&room.base.join("no engine"), &repo).await;
            let of_session = (IMAGE.to_string(), sentence.clone());
            compare("a session", format!("{image:?}"), format!("{of_session:?}"));
            if matches!(expected, Ok(Some(_))) {
                // From here Settings and the build ask the engines of this computer.
                continue;
            }
            let status = agent_custom_image_status(repo.clone()).await.unwrap();
            let state = if sentence.is_some() {
                "invalid"
            } else {
                "none"
            };
            let of_settings = (state, None::<String>, sentence.clone());
            let status = (status.state, status.dockerfile, status.error);
            compare(
                "Settings",
                format!("{status:?}"),
                format!("{of_settings:?}"),
            );
            let build = agent_build_custom_image(repo, USABLE.into(), false).await;
            let of_build: AppResult<()> = Err(match sentence {
                Some(sentence) => AppError::Command(sentence),
                None => AppError::InvalidArgument(
                    "this repository has no .gitdesktop/agent.Dockerfile".into(),
                ),
            });
            compare("the build", format!("{build:?}"), format!("{of_build:?}"));
        }
        link_cases::assert_all_right(&wrong);
    }

    /// A usable Dockerfile of exactly 1 MB.
    fn one_megabyte() -> String {
        format!("{USABLE}{}", "#".repeat(1024 * 1024 - USABLE.len()))
    }

    #[tokio::test]
    async fn a_session_and_settings_say_what_is_wrong_with_the_first_instruction() {
        const BAD: &str = "FROM node:24-slim\n";
        let room = Room::empty();
        put_dockerfile(&room, "repo/.gitdesktop", BAD);
        let repo = slashed(&room.base.join("repo"));
        let reason = "The first instruction must be `FROM gitdesktop-agent:latest` so the image builds on the managed base.";
        let image = resolve_session_image(&room.base.join("no engine"), &repo).await;
        assert_eq!(image, (IMAGE.to_string(), Some(reason.to_string())));
        let status = agent_custom_image_status(repo).await.unwrap();
        assert_eq!(
            (status.state, status.dockerfile, status.error),
            ("invalid", Some(BAD.to_string()), Some(reason.to_string()))
        );
    }

    #[tokio::test]
    async fn a_scaffolded_dockerfile_lands_in_the_repository_or_is_refused() {
        type Case = (&'static str, fn(&Room));
        // What is opened as the repository, and the folder the file lands in.
        type Lands = (&'static str, fn(&Room), &'static str, &'static str);
        let mut wrong = Vec::new();
        let mut away: Vec<Case> = vec![
            ("the folder linked out", |room| {
                linked_folder(room, "repo-other/place")
            }),
            ("the folder linked into .git", |room| {
                linked_folder(room, "repo/.git/place")
            }),
            ("the folder linked to nothing", folder_linked_to_nothing),
            ("the folder linked in a circle", folder_linked_in_a_circle),
        ];
        if cfg!(unix) {
            away.extend::<[Case; 3]>([
                ("the file linked out", |room| {
                    linked_file(room, "repo-other/agent.Dockerfile")
                }),
                ("the file linked into .git", |room| {
                    linked_file(room, "repo/.git/agent.Dockerfile")
                }),
                ("the file linked to itself", |room| {
                    linked_file(room, "repo/.gitdesktop/agent.Dockerfile")
                }),
            ]);
        }
        for (case, make) in away {
            let room = Room::empty();
            make(&room);
            let repo = slashed(&room.base.join("repo"));
            let answer = async { agent_scaffold_custom_dockerfile(repo).await.map(drop) };
            wrong.extend(room.wrong_refusal(case, CUSTOM_DOCKERFILE, answer).await);
        }
        let lands: [Lands; 3] = [
            ("no folder yet", |_| {}, "repo", "repo/.gitdesktop"),
            (
                "the folder linked inside the repository",
                |room| linked_folder(room, "repo/tools/place"),
                "repo",
                "repo/tools/place",
            ),
            (
                "a linked repository",
                |room| link(&room.base.join("alias"), &room.base.join("repo")),
                "alias",
                "repo/.gitdesktop",
            ),
        ];
        for (case, make, opened, folder) in lands {
            let room = Room::empty();
            make(&room);
            let repo = slashed(&room.base.join(opened));
            let file = room.base.join(folder).join("agent.Dockerfile");
            let answer = agent_scaffold_custom_dockerfile(repo).await;
            let written = std::fs::read_to_string(file).ok();
            if !matches!(answer, Ok(true)) || written.as_deref() != Some(CUSTOM_DOCKERFILE_STARTER)
            {
                wrong.push(format!("{case}: answered {answer:?}, wrote {written:?}"));
            }
        }
        link_cases::assert_all_right(&wrong);
    }

    /// One that is there is never replaced, wherever a link leads.
    #[tokio::test]
    async fn a_scaffold_leaves_a_dockerfile_that_is_there() {
        for folder in ["repo/.gitdesktop", "repo/tools/place", "repo-other/place"] {
            let room = Room::empty();
            if folder != "repo/.gitdesktop" {
                linked_folder(&room, folder);
            }
            put_dockerfile(&room, folder, USABLE);
            let before = link_cases::snapshot(&room.base);
            let repo = slashed(&room.base.join("repo"));
            let answer = agent_scaffold_custom_dockerfile(repo).await;
            assert!(matches!(answer, Ok(false)), "{folder}: {answer:?}");
            assert_eq!(link_cases::snapshot(&room.base), before, "{folder}");
        }
    }

    #[test]
    fn derived_tag_is_deterministic_and_content_sensitive() {
        let df = "FROM gitdesktop-agent:latest\nRUN x\n";
        let t = derived_tag("sha256:abc", df);
        assert!(t.starts_with("gitdesktop-agent-custom:"));
        assert_eq!(t.len(), "gitdesktop-agent-custom:".len() + 16); // 16 hex chars
        assert_eq!(t, derived_tag("sha256:abc", df)); // deterministic

        // A changed Dockerfile OR a rebuilt base (new id) yields a different tag.
        assert_ne!(
            t,
            derived_tag("sha256:abc", "FROM gitdesktop-agent:latest\nRUN y\n")
        );
        assert_ne!(t, derived_tag("sha256:def", df));
    }

    #[test]
    fn build_run_args_uses_the_given_image() {
        let home = PathBuf::from("/data/agent-home/s1/claude");
        let inner = vec!["-p".to_string()];
        let tag = "gitdesktop-agent-custom:00ff00ff00ff00ff";
        let a = build_run_args(
            "docker",
            "claude",
            &Workspace::at("/repos/wt"),
            &home,
            "n",
            tag,
            None,
            None,
            &[],
            &inner,
        );
        // The given (custom) image tag is what runs, and the CLI command follows it.
        let img = a
            .iter()
            .position(|x| x == tag)
            .expect("custom image present");
        assert_eq!(a[img + 1], "claude");
        assert!(!a.iter().any(|x| x == IMAGE)); // the base tag is not used
    }

    #[test]
    fn cmd_script_preserves_path_characters() {
        for value in [
            "C:\\repos\\with spaces",
            "C:\\repos\\(copy)",
            "C:\\repos\\R&D",
            "C:\\repos\\caret^",
            "C:\\repos\\bang!",
            "C:\\repos\\José",
            "C:\\repos\\文件",
        ] {
            let expected = format!("\"{value}\"");
            assert_eq!(cmd_script_quoted(value).unwrap(), expected);
            assert_eq!(cmd_script_arg(value).unwrap(), expected);
        }
    }

    #[test]
    fn cmd_script_escapes_percent() {
        for (value, expected) in [
            ("C:\\repos\\rate 100%\\wt", "\"C:\\repos\\rate 100%%\\wt\""),
            ("C:\\repos\\a%b%c", "\"C:\\repos\\a%%b%%c\""),
            ("%%", "\"%%%%\""),
        ] {
            assert_eq!(cmd_script_quoted(value).unwrap(), expected);
            assert_eq!(cmd_script_arg(value).unwrap(), expected);
        }
    }

    #[test]
    fn cmd_script_handles_trailing_backslashes() {
        for (value, expected) in [
            ("out dir\\", "\"out dir\\\\\""),
            ("out dir\\\\", "\"out dir\\\\\\\\\""),
            ("C:\\a\\b", "\"C:\\a\\b\""),
            ("", "\"\""),
        ] {
            assert_eq!(cmd_script_arg(value).unwrap(), expected);
        }
        assert_eq!(cmd_script_quoted("C:\\").unwrap(), "\"C:\\\"");
        assert_eq!(cmd_script_quoted("").unwrap(), "\"\"");
    }

    #[test]
    fn cmd_script_refuses_quotes_and_controls() {
        for value in ["a\"b", "a\nb", "a\rb", "a\0b", "a\tb"] {
            for result in [cmd_script_quoted(value), cmd_script_arg(value)] {
                let Err(AppError::InvalidArgument(msg)) = result else {
                    panic!("expected InvalidArgument for {value:?}");
                };
                assert_eq!(
                    msg,
                    format!("can't open an external terminal: {value:?} contains a double quote or a control character; remove or rename it and try again")
                );
            }
        }
    }

    #[test]
    fn cmd_script_container_golden() {
        let bin = "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe";
        let args: Vec<String> = [
            "run",
            "-it",
            "--rm",
            "--name",
            "gd-test-0123456789abcdef",
            "-v",
            "//c/Users/José/rate 100%/wt (copy)!:/workspace",
            "-w",
            "/workspace",
            "gd-image:test",
            "bash",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let tip = "Tip: test tip.";
        let expected = concat!(
            "@echo off\r\n",
            "chcp 65001 >nul\r\n",
            "setlocal DisableDelayedExpansion\r\n",
            "title GitDesktop - container test shell\r\n",
            "echo Tip: test tip.\r\n",
            "echo.\r\n",
            "\"C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe\" \"run\" \"-it\" \"--rm\" \"--name\" \"gd-test-0123456789abcdef\" \"-v\" \"//c/Users/José/rate 100%%/wt (copy)!:/workspace\" \"-w\" \"/workspace\" \"gd-image:test\" \"bash\"\r\n",
            "echo.\r\n",
            "echo (container exited) Press any key to close...\r\n",
            "pause >nul\r\n",
            "(goto) 2>nul & del \"%~f0\" & exit\r\n",
        );
        let script = container_shell_script(bin, &args, tip).unwrap();
        assert_eq!(script, expected);
        // The self-delete must be the last line: cmd reads the file by offset.
        assert_eq!(
            script.trim_end_matches("\r\n").rsplit("\r\n").next(),
            Some("(goto) 2>nul & del \"%~f0\" & exit")
        );
    }

    /// A tip goes into the launch scripts as it is.
    #[test]
    fn every_tip_of_a_test_shell_is_plain_text() {
        const NO_PORTS: &str = "Tip: no ports were published - re-open with a port to reach a dev server from your browser.";
        const PORTS: &str = "Tip: bind your dev server to 0.0.0.0 - e.g. pnpm dev --host - then open localhost:3000 / localhost:65535 in your browser.";
        const UNUSED: &str = "The agent Dockerfile of this repository cannot be used, so this shell runs in the base image.";
        let ports = [3000, 65535];
        let tips = [
            new_shell_tip(&[], false),
            new_shell_tip(&ports, false),
            new_shell_tip(&[], true),
            new_shell_tip(&ports, true),
        ];
        let expected = [
            NO_PORTS.to_string(),
            PORTS.to_string(),
            format!("{NO_PORTS} {UNUSED}"),
            format!("{PORTS} {UNUSED}"),
        ];
        assert_eq!(tips, expected);
        for tip in tips.iter().map(String::as_str).chain([RECONNECTED_TIP]) {
            let odd = |c: char| !matches!(c, ' '..='~') || "'\"`%&<>|^!$\\".contains(c);
            assert_eq!(tip.find(odd), None, "{tip}");
        }
    }

    #[test]
    fn a_new_test_shell_is_told_of_an_unusable_dockerfile() {
        use crate::source_scan::{first_failing, flips, open_text, Scan};
        const IMAGE: &str = "one image, with why the Dockerfile isn't used";
        const TOLD: &str = "the tip knows whether there is a reason";
        const LEFT: &str = "a container that runs already has its own tip";
        const RESOLVED: &str =
            "let (image, unusable) = resolve_session_image(&bin_path, worktree_path).await;";
        const KNOWS: &str = "new_shell_tip(&host_ports, unusable.is_some())";
        let check = |scan: &Scan| {
            let image = scan.stmts().filter(|stmt| stmt.is(RESOLVED));
            let tips = scan.reach("new_shell_tip");
            let told = tips.len() == 1 && tips.expect_one().is(KNOWS);
            let own = scan.paths("RECONNECTED_TIP").len() == 1;
            first_failing(&[(image.len() == 1, IMAGE), (told, TOLD), (own, LEFT)])
        };
        let source = include_str!("agent_sandbox.rs");
        let scan = Scan::of_fn("agent_sandbox.rs", source, "container_shell_command");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        let dropped = text.replacen("(image, unusable)", "(image, _)", 1);
        flips(&check, &scan, &dropped, "the reason dropped", IMAGE);
        let quiet = text.replacen("unusable.is_some()", "false", 1);
        flips(&check, &scan, &quiet, "never told", TOLD);
        let other = text.replacen("RECONNECTED_TIP.to_string()", "String::new()", 1);
        flips(&check, &scan, &other, "another tip", LEFT);
    }

    #[test]
    fn cmd_script_container_refuses_args() {
        for value in ["a\"b", "a\nb", "a\rb", "a\0b", "a\tb"] {
            let args = vec!["run".to_string(), value.to_string()];
            assert!(matches!(
                container_shell_script("docker", &args, "Tip: test tip."),
                Err(AppError::InvalidArgument(_))
            ));
        }
    }

    #[test]
    fn cmd_script_container_refuses_bin() {
        assert!(matches!(
            container_shell_script("a\"b", &[], "Tip: test tip."),
            Err(AppError::InvalidArgument(_))
        ));
    }
}
