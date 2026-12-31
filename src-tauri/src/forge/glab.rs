//! The GitLab CLI (`glab`) runner — the GitLab analogue of `github::runner`.
//!
//! Per the locked decision (`docs/multi-provider-support.md` §0), GitLab speaks
//! through `glab`, which mirrors `gh` (same porcelain + a `glab api` escape hatch)
//! and carries auth + self-managed hosts for free. So the GitLab `Forge` impl
//! shells out to `glab` exactly the way the GitHub impl uses `gh`.
//!
//! Each glab contract probed against a real binary names its version inline (glab
//! 1.105); one stated without a measured version or a glab-source citation is unprobed.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::OnceCell;

use crate::error::{AppError, AppResult};

pub const GLAB_TIMEOUT: Duration = Duration::from_secs(30);
pub const GLAB_NETWORK_TIMEOUT: Duration = Duration::from_secs(120);

pub struct GlabOutput {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
}

impl GlabOutput {
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// The resolved `glab` binary, memoized for the process lifetime.
///
/// A packaged GUI app on macOS doesn't inherit the user's shell PATH, so we
/// resolve `glab` via `crate::agent::resolve_named` (PATH + known install dirs +
/// a macOS login-shell fallback / the live Windows registry PATH) rather than a
/// bare `Command::new("glab")`, which reads "not found" when launched from
/// Finder/Dock. Cached exactly like the `git`/`gh` runners
/// (`git::runner::git_bin`): the login-shell fallback isn't free, and only a
/// *successful* resolution is cached, so a glab installed after launch is still
/// picked up on the next call, unless only the login shell can find it: the
/// resolver remembers that shell's miss (macOS/Linux) until the process
/// restarts, or in the app until About > Re-check.
static GLAB_BIN: OnceCell<PathBuf> = OnceCell::const_new();

async fn glab_bin() -> AppResult<PathBuf> {
    GLAB_BIN
        .get_or_try_init(|| async {
            crate::agent::resolve_named(&["glab"], None)
                .await
                .ok_or(AppError::GlabNotFound)
        })
        .await
        .cloned()
}

/// Runs `glab` and returns raw output regardless of exit code. Only a missing
/// `glab` binary or a timeout is an error here (mirrors `run_gh_raw`).
pub async fn run_glab_raw(
    repo_path: Option<&str>,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    if let Some(repo) = repo_path {
        return run_glab_raw_for_repo(repo, args, timeout).await;
    }
    let strip = match args.windows(2).find(|pair| pair[0] == "--hostname") {
        Some(pair) => token_vars_to_strip_for(pair[1]).await,
        None => &[],
    };
    run_glab_raw_scoped(repo_path, args, strip, timeout).await
}

/// API identity keeps non-default web ports but elides HTTPS :443 and SSH ports.
pub(crate) fn cwd_host(remote_url: Option<&str>) -> Option<String> {
    remote_url.and_then(crate::forge::web_authority)
}

enum RepoHost {
    Resolved(String),
    NoOrigin,
    Unresolved,
}

impl RepoHost {
    fn hostname(&self) -> Option<&str> {
        match self {
            Self::Resolved(host) => Some(host),
            Self::NoOrigin | Self::Unresolved => None,
        }
    }
}

async fn repo_host(repo_path: &str) -> RepoHost {
    match crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string()).await {
        Ok(url) => cwd_host(Some(&url)).map_or(RepoHost::Unresolved, RepoHost::Resolved),
        Err(_) => match crate::git::remote::git_remotes(repo_path.to_string()).await {
            Ok(remotes) if !remotes.iter().any(|remote| remote == "origin") => RepoHost::NoOrigin,
            _ => RepoHost::Unresolved,
        },
    }
}

/// The repo's pinned GitLab host (`repo_host`'s resolved arm); `None` when the
/// origin is missing or unresolvable, which callers read as "no pinned host".
pub(crate) async fn repo_pinned_host(repo_path: &str) -> Option<String> {
    repo_host(repo_path).await.hostname().map(str::to_owned)
}

/// Account reads follow glab's environment > config default > cloud precedence.
pub(crate) async fn account_hostname() -> String {
    let env_host = std::env::var("GITLAB_HOST").ok();
    account_hostname_from(&glab_config_paths(), env_host.as_deref()).await
}

async fn account_hostname_from(paths: &[PathBuf], env_host: Option<&str>) -> String {
    let text = if env_host.and_then(normalize_authority).is_none() {
        read_config_text(paths).await
    } else {
        None
    };
    token_target_from(text.as_deref(), env_host)
}

fn account_api_args<'a>(hostname: &'a str, args: &[&'a str]) -> Vec<&'a str> {
    let mut argv = vec!["api"];
    if is_addressable_host(hostname) {
        argv.extend(["--hostname", hostname]);
    }
    argv.extend_from_slice(args);
    argv
}

/// `hostname` must come from account_hostname. Ported defaults use glab's native
/// routing: the bare request and inherited token share that same account target.
pub async fn run_glab_api_for_account(
    hostname: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    run_glab(None, &account_api_args(hostname, args), timeout).await
}

fn credential_host(host: &str) -> Option<String> {
    if host.contains("://") {
        cwd_host(Some(host))
    } else {
        cwd_host(Some(&format!("https://{host}")))
    }
}

fn repo_token_vars_to_strip(
    repo: &RepoHost,
    has_saved_host: bool,
    token_target: &str,
    token: Option<&str>,
) -> &'static [&'static str] {
    if token.is_none_or(|t| t.trim().is_empty()) {
        return &[];
    }
    match repo {
        RepoHost::NoOrigin => &[], // Publish uses the same bare-call default as the token.
        RepoHost::Resolved(host)
            if !has_saved_host || credential_host(token_target).as_deref() == Some(host) =>
        {
            &[]
        }
        RepoHost::Resolved(_) | RepoHost::Unresolved => GLAB_TOKEN_VARS,
    }
}

async fn repo_token_vars_to_strip_for(repo: &RepoHost) -> &'static [&'static str] {
    let Some(token) = env_token() else {
        return &[];
    };
    let paths = glab_config_paths();
    let text = read_config_text(&paths).await;
    let env_host = std::env::var("GITLAB_HOST").ok();
    let target = token_target_from(text.as_deref(), env_host.as_deref());
    // known_hosts also includes GITLAB_HOST; only its saved-config half counts here.
    let saved = known_hosts_from_text(text.as_deref(), None);
    let has_saved_host = repo
        .hostname()
        .and_then(normalize_host)
        .is_some_and(|host| saved.contains(&host));
    // Keep env-only setups working. A cross-host token still reaches a host
    // without a saved credential, as it did before this policy.
    repo_token_vars_to_strip(repo, has_saved_host, &target, Some(&token))
}

/// Pin API and auth probes to the same origin used for token scoping. Porcelain
/// commands retain their cwd routing; they do not accept the API's hostname flag.
fn cwd_args<'a>(host: Option<&'a str>, args: &[&'a str]) -> Vec<&'a str> {
    let mut argv = args.to_vec();
    if let Some(host) = host.filter(|h| is_addressable_host(h)) {
        if args.first() == Some(&"api") || args.starts_with(&["auth", "status"]) {
            argv.extend(["--hostname", host]);
        }
    }
    argv
}

/// The cwd-routed sibling of [`run_glab_api_for_host`]. Resolve the remote before
/// deciding which environment tokens the child may inherit.
pub async fn run_glab_raw_for_repo(
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    let host = repo_host(repo_path).await;
    let strip = repo_token_vars_to_strip_for(&host).await;
    let argv = cwd_args(host.hostname(), args);
    run_glab_raw_scoped(Some(repo_path), &argv, strip, timeout).await
}

/// Reconnect keeps streaming/cancellation in session.rs and shares the runner's
/// account token policy. The caller must sanitize the child before setting env.
pub(crate) async fn configure_reconnect_child(cmd: &mut Command, args: &[String]) {
    let strip = match reconnect_hostname(args) {
        Some(host) => token_vars_to_strip_for(&host).await,
        None => GLAB_TOKEN_VARS,
    };
    configure_child_env(cmd, strip);
}

fn reconnect_hostname(args: &[String]) -> Option<String> {
    args.windows(2)
        .find(|pair| pair[0] == "--hostname")
        .and_then(|pair| credential_host(&pair[1]))
}

fn configure_child_env(cmd: &mut Command, strip_env: &[&str]) {
    // GLAB_CHECK_UPDATE is inverted relative to GH_NO_UPDATE_NOTIFIER:
    // cmd/glab/main.go isUpdateCheckEnabled checks for true (verified v1.105.0).
    // It uses strconv.ParseBool: an empty string logs a parse warning to stderr.
    // Use "false" so neither that warning nor update notices enter reconnect's
    // merged stderr scan for the one-time code, or ride a runner call's stderr
    // into an AppError::Glab message.
    cmd.env("GLAB_PAGER", "")
        .env("PAGER", "")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .env("GLAB_CHECK_UPDATE", "false");
    for var in strip_env {
        cmd.env_remove(var);
    }
}

// Stands in for the subprocess's output only, so the caller's exit handling still
// runs; a host-addressed call holding one also skips the token decision, which
// reads the environment and the user's glab config, so the test stays hermetic.
#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_GLAB_OUTPUT: std::cell::Cell<Option<GlabOutput>>;
}

#[cfg(test)]
fn test_glab_output_queued() -> bool {
    TEST_GLAB_OUTPUT
        .try_with(|cell| {
            let out = cell.take();
            let queued = out.is_some();
            cell.set(out);
            queued
        })
        .unwrap_or(false)
}

/// [`run_glab_raw`] with `strip_env` removed through the shared child environment
/// seam, keeping environment tokens scoped to their own instance.
async fn run_glab_raw_scoped(
    repo_path: Option<&str>,
    args: &[&str],
    strip_env: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    #[cfg(test)]
    if let Ok(out) = TEST_GLAB_OUTPUT.try_with(std::cell::Cell::take) {
        return Ok(out.expect("each scoped glab output answers one call"));
    }
    let glab = glab_bin().await?;
    let mut cmd = Command::new(&glab);
    crate::agent::sanitize_child_env(&mut cmd);
    configure_child_env(&mut cmd, strip_env);
    cmd.args(args);
    if let Some(repo) = repo_path {
        cmd.current_dir(repo);
    }
    glab_exchange(cmd, None, timeout).await
}

// ── Known hosts (self-managed GitLab detection) ─────────────────────────────
//
// A repo on a custom domain is indistinguishable from GitHub Enterprise by its
// remote URL alone. glab's own config is the authority: any host the user has
// signed glab in to (`glab auth login --hostname …`) appears as a key of the
// `hosts:` section of its config.yml. Detection reads that file directly — it
// runs on every forge command, so spawning `glab auth status` here would be far
// too slow, while a small local file read is negligible next to the git-remote
// lookup that precedes it.

/// Candidate glab config files, mirroring glab's own resolution
/// (gitlab-org/cli `config_file.go`): `GLAB_CONFIG_DIR` is EXCLUSIVE when set
/// (glab uses it even when empty — falling back would make the app claim a
/// host glab itself would ignore); otherwise the legacy `~/.config/glab-cli`
/// wins whenever its config exists (first-readable gives that for free), then
/// the platform XDG config home (Windows `%LOCALAPPDATA%`, macOS
/// `~/Library/Application Support`, Linux `~/.config` — the `adrg/xdg`
/// defaults glab links).
fn glab_config_paths() -> Vec<PathBuf> {
    let env_dir = |var: &str| -> Option<PathBuf> {
        std::env::var(var)
            .ok()
            .filter(|d| !d.trim().is_empty())
            .map(PathBuf::from)
    };
    if let Some(d) = env_dir("GLAB_CONFIG_DIR") {
        return vec![d.join("config.yml")];
    }
    #[cfg(windows)]
    let home = env_dir("USERPROFILE");
    #[cfg(not(windows))]
    let home = env_dir("HOME");

    let mut dirs: Vec<PathBuf> = Vec::new();
    // Legacy dir first: glab prefers it whenever its config.yml exists, and
    // known_hosts takes the first READABLE candidate.
    if let Some(h) = &home {
        dirs.push(h.join(".config").join("glab-cli"));
    }
    if let Some(x) = env_dir("XDG_CONFIG_HOME") {
        dirs.push(x.join("glab-cli"));
    }
    #[cfg(windows)]
    if let Some(d) = env_dir("LOCALAPPDATA") {
        dirs.push(d.join("glab-cli"));
    }
    #[cfg(target_os = "macos")]
    if let Some(h) = &home {
        dirs.push(
            h.join("Library")
                .join("Application Support")
                .join("glab-cli"),
        );
    }
    dirs.into_iter().map(|d| d.join("config.yml")).collect()
}

/// A bare lowercase hostname from a config value that may carry a scheme, a
/// port, or a path (`https://gitlab.example.com:8443/` → `gitlab.example.com`).
/// Ports are stripped to match what `remote_host` yields for remote URLs — a
/// bracketed IPv6 literal keeps its brackets for the same reason, and shares
/// `remote_host`'s span parser so the two spellings can compare equal. A malformed
/// bracket falls through to the plain split: the key then simply never matches.
fn normalize_host(value: &str) -> Option<String> {
    let rest = value.trim();
    let rest = rest.split_once("://").map_or(rest, |(_, after)| after);
    if let Some((span, _)) = crate::forge::bracketed_split(rest) {
        return Some(span.to_ascii_lowercase());
    }
    let host = rest.split(['/', ':']).next().unwrap_or("");
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// [`normalize_host`] with the PORT KEPT: a lowercase `host[:port]` with the scheme
/// and path removed (`https://GitLab.example:8443/x` → `gitlab.example:8443`).
///
/// The account layer identifies an instance by its authority, not by its host: a
/// token issued for `gitlab.example:8443` is not a credential for `gitlab.example`,
/// and resolving the two to one string would send it to an authority the user never
/// configured. Detection keeps using the port-blind [`normalize_host`], which is
/// what it wants — a `:8443` remote must still match a port-stripped saved key.
fn normalize_authority(value: &str) -> Option<String> {
    let rest = value.trim();
    let rest = rest.split_once("://").map_or(rest, |(_, after)| after);
    // A bracketed IPv6 literal carries its own `:`s, so its span resolves first and
    // the port slot is whatever follows it, up to the path.
    let authority = match crate::forge::bracketed_split(rest) {
        Some((span, after)) => {
            let port = after.split('/').next().unwrap_or("");
            format!("{span}{port}")
        }
        None => rest.split('/').next().unwrap_or("").to_string(),
    };
    (!authority.is_empty()).then(|| authority.to_ascii_lowercase())
}

/// True for the `hosts:` section header. Only a trailing comment may follow the
/// colon: `hosts2:` is a different key, and a flow-form `hosts: {…}` holds no
/// line-scannable entries.
fn is_hosts_header(trimmed: &str) -> bool {
    let Some(rest) = trimmed.strip_prefix("hosts:") else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    // YAML opens a comment only after whitespace, so `hosts:#x` is a plain
    // scalar value — a section header with a value holds no scannable entries.
    rest.starts_with(char::is_whitespace) && rest.trim_start().starts_with('#')
}

/// The line with a leading `<scheme>://` removed, so the first colon left is the
/// key's own. Guarded on the scheme's own shape: a bare `://` search would also
/// hit a URL in the line's VALUE (a trailing comment, a flow map) and eat the key.
fn strip_scheme(trimmed: &str) -> &str {
    match trimmed.split_once("://") {
        Some((scheme, after))
            if !scheme.is_empty()
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) =>
        {
            after
        }
        _ => trimmed,
    }
}

/// The flow-collection nesting depth after `text`, counting bracket characters
/// only — no value is read. Only ever runs on text already known to sit inside a
/// flow collection: the value that opened it, or a later continuation line. A
/// trailing comment is dropped first so a `{` in prose can't wedge it open.
fn flow_depth_after(depth: usize, text: &str) -> usize {
    let code = text
        .char_indices()
        .find(|&(i, c)| c == '#' && text[..i].ends_with(char::is_whitespace))
        .map_or(text, |(i, _)| &text[..i]);
    code.chars().fold(depth, |d, c| match c {
        '{' | '[' => d + 1,
        '}' | ']' => d.saturating_sub(1),
        _ => d,
    })
}

/// The key and value of a `key: value` line. A QUOTED key is unquoted here,
/// before any colon is looked for: YAML puts a colon inside the quotes (a port,
/// a scheme), where splitting at the first colon cuts the key in half and bakes a
/// quote into the hostname. An unbalanced quote yields None — the module's bias is
/// never to drop a host, but a line whose quoting is broken has no readable key,
/// and a corrupted entry (a junk account row Settings then probes) is worse than
/// one dropped hand-mangled line. Detection's key reader and flow-depth tracking
/// share this split, so a well-formed key ends in the same place for both
/// (`authority_from_key_line` instead ends an unquoted key at the YAML separator).
/// None means BOTH stand down: an unbalanced-quote line that also opens a
/// flow map has its depth left untracked, so its wrapped continuation can still be
/// scanned as a key — accepted, since only triple-mangled input reaches it.
///
/// Quote handling is YAML-spec-grounded (a reader unquotes keys) rather than
/// glab-source-verified: glab's own writer never emits a quoted key, so only a
/// hand-edited config reaches this branch.
fn split_key_value(trimmed: &str) -> Option<(&str, &str)> {
    if let Some(quote) = trimmed.chars().next().filter(|c| matches!(c, '\'' | '"')) {
        let rest = &trimmed[quote.len_utf8()..];
        let end = rest.find(quote)?;
        let after = rest[end + quote.len_utf8()..].trim_start();
        return Some((&rest[..end], after.strip_prefix(':')?));
    }
    // Unquoted: the FIRST colon, scheme term included — without it a
    // `https://host: {…}` line splits at the scheme and its flow map goes unseen,
    // so the wrapped continuation is read back as a host key.
    strip_scheme(trimmed).split_once(':')
}

/// The flow-collection depth a key line OPENS. Zero unless its value BEGINS with
/// `{`/`[` — that is the only place YAML starts a flow collection, so a bracket
/// inside a plain scalar (`token: abc[def`) must not latch the scanner shut.
fn flow_open_depth(trimmed: &str) -> usize {
    let Some((_, value)) = split_key_value(trimmed) else {
        return 0;
    };
    let value = value.trim_start();
    if value.starts_with(['{', '[']) {
        flow_depth_after(0, value)
    } else {
        0
    }
}

/// The host a line at host-key indent declares, if it declares one. Whatever
/// follows the colon is a value — an anchor, alias, flow map, or comment — and
/// is never inspected, so any `key:`-shaped line names a host except the YAML
/// merge key `<<`, which is a mapping directive. A key carrying whitespace or a
/// comma is never a hostname and is refused: that is the one shape a stray value
/// fragment (a mis-indented flow continuation) could otherwise arrive in.
fn host_from_key_line(trimmed: &str) -> Option<String> {
    let key = split_key_value(trimmed)?.0.trim();
    if key == "<<" || key.contains(char::is_whitespace) || key.contains(',') {
        return None;
    }
    // A quoted key arrives already unquoted; `normalize_host` strips whatever
    // scheme, port, or path the quotes were protecting.
    normalize_host(key)
}

/// [`host_from_key_line`] with the PORT KEPT. An unquoted key ends at the first
/// colon YAML reads as the separator (one followed by whitespace or the line end),
/// so `gitlab.example:8443:` keeps its port where the first-colon split cuts it;
/// a line with no such colon falls back to that split.
fn authority_from_key_line(trimmed: &str) -> Option<String> {
    let unquoted = !trimmed.starts_with(['\'', '"']);
    let yaml_key = unquoted
        .then(|| {
            let rest = strip_scheme(trimmed);
            rest.char_indices()
                .find(|&(i, c)| {
                    c == ':' && rest[i + 1..].chars().next().is_none_or(char::is_whitespace)
                })
                .map(|(i, _)| &rest[..i])
        })
        .flatten();
    let key = match yaml_key {
        Some(key) => key.trim(),
        None => split_key_value(trimmed)?.0.trim(),
    };
    if key == "<<" || key.contains(char::is_whitespace) || key.contains(',') {
        return None;
    }
    normalize_authority(key)
}

/// The port-blind host keys of the `hosts:` section, for detection.
fn hosts_from_config(text: &str) -> Vec<String> {
    config_host_keys(text, host_from_key_line)
}

/// The host keys of the `hosts:` section of a glab config.yml. A minimal line
/// scanner, not a YAML parser: it accepts the hand-written forms glab's own
/// writer never emits (anchors, aliases, comments, quoted keys) because a
/// dropped host silently disables GitLab detection for that config. The file
/// also holds live tokens — only key NAMES may leave this function, so values
/// are never inspected at all. A non-host key under `hosts:` (an anchor-definition
/// block, an alias key) is therefore reported as a host — parity with glab, which
/// unmarshals the section as host→config and reads that key as a host too.
///
/// Each key line is read by `host_of`, which must return the key name only:
/// port-blind for detection, [`authority_from_key_line`] for the About sign-in
/// probe, which must not collapse a ported login onto its bare host.
fn config_host_keys(text: &str, host_of: fn(&str) -> Option<String>) -> Vec<String> {
    let mut hosts = Vec::new();
    let mut in_hosts = false;
    let mut key_indent: Option<usize> = None;
    let mut flow_depth = 0usize;
    for line in text.lines() {
        let content = line.trim_end();
        let trimmed = content.trim_start();
        if trimmed.starts_with('#') || trimmed.is_empty() {
            continue;
        }
        let indent = content.len() - trimmed.len();
        if !in_hosts {
            in_hosts = indent == 0 && is_hosts_header(trimmed);
            continue;
        }
        // A line continuing an open flow collection is value text whatever its
        // indent, so it is never a key and never ends the section.
        if flow_depth > 0 {
            flow_depth = flow_depth_after(flow_depth, trimmed);
            continue;
        }
        // Any top-level key (or a dedent past the host level) ends the section.
        if indent == 0 {
            break;
        }
        let level = *key_indent.get_or_insert(indent);
        if indent > level {
            // A host's own sub-keys (token, api_host, …) — not hosts, but their
            // values can open a flow collection that wraps onto later lines.
            flow_depth = flow_open_depth(trimmed);
            continue;
        }
        if indent < level {
            break;
        }
        if let Some(host) = host_of(trimmed) {
            hosts.push(host);
        }
        flow_depth = flow_open_depth(trimmed);
    }
    hosts
}

/// The hosts of the first readable config in `paths`, plus `env_host` when set,
/// with the canonical non-GitLab hosts dropped. The env-free core of
/// [`known_hosts`]: every environment read lives in that wrapper, so this stays
/// testable without mutating process-global state.
async fn known_hosts_from(paths: &[PathBuf], env_host: Option<&str>) -> Vec<String> {
    let text = read_config_text(paths).await;
    known_hosts_from_text(text.as_deref(), env_host)
}

fn known_hosts_from_text(text: Option<&str>, env_host: Option<&str>) -> Vec<String> {
    let mut hosts = text.map(hosts_from_config).unwrap_or_default();
    if let Some(host) = env_host.and_then(normalize_host) {
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    hosts.retain(|h| is_gitlab_eligible_host(h));
    hosts
}

/// The GitLab hosts glab is configured for: the `hosts:` keys of the first
/// readable config.yml, plus `GITLAB_HOST` when set. Canonical non-GitLab hosts
/// are never claimed, whatever the config says. Missing/unreadable config →
/// just the env var (or empty), so the GitHub default stays authoritative.
pub async fn known_hosts() -> Vec<String> {
    let env_host = std::env::var("GITLAB_HOST").ok();
    known_hosts_from(&glab_config_paths(), env_host.as_deref()).await
}

// ── Account-scoped host enumeration (My work) ────────────────────────────────
//
// Detection asks "which host is THIS repo on" and answers from `known_hosts`.
// The account-scoped surfaces ask "which hosts should I fetch the signed-in
// user's work from", and a token in the environment authenticates glab with NO
// saved host at all — so they need their own enumeration, below.

/// The token variables glab authenticates from, per `glab auth login --help`:
/// they "take precedence over the stored credentials". `CI_JOB_TOKEN` is
/// deliberately absent — glab honors it only under CI auto-login, a runner mode
/// a desktop app is never in, and treating it as a credential here would light
/// the source up for a shell that merely inherited one.
const GLAB_TOKEN_VARS: &[&str] = &["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];

/// The host glab targets when nothing else names one.
const GLAB_DEFAULT_HOST: &str = "gitlab.com";

/// Whether a host may be claimed as GitLab at all. The canonical hosts of the
/// other two providers never are, whatever a config key or env var says — shared
/// by [`known_hosts_from`]'s filter and the token-target append so the two can't
/// drift into disagreeing about what counts as a GitLab host.
fn is_gitlab_eligible_host(host: &str) -> bool {
    host != "github.com" && host != "bitbucket.org"
}

/// Whether an account-scoped glab call can actually address `host`: a bare
/// authority this repo is willing to put in argv. A port disqualifies it — glab
/// rejects `--hostname host:8443` outright ("Error parsing --hostname: invalid
/// hostname", measured on 1.105) — as does a leading `-`, which glab would read as
/// a flag, and anything outside [`crate::forge::is_safe_authority`]'s charset. THE
/// addressability rule for this surface: `gitlab::my_work_hostname` gates its argv
/// on it and [`addressable_token_target`] gates the token on it, so a host the
/// fan-out cannot reach can never be one the token is kept for.
pub(crate) fn is_addressable_host(host: &str) -> bool {
    if !crate::forge::is_safe_authority(host) || host.starts_with('-') {
        return false;
    }
    // Bare authority only. A bracketed IPv6 literal carries its own `:`s, so the
    // port slot is whatever follows the span; everything else has a port iff it has
    // a colon at all (the charset gate already rejected any other use of one).
    match crate::forge::bracketed_split(host) {
        Some((_, after)) => after.is_empty(),
        None => !host.contains(':'),
    }
}

/// The instance an environment token authenticates against, in GLAB'S OWN routing
/// precedence: `GITLAB_HOST`, then the config file's top-level `host:`, then
/// gitlab.com. Ports survive source normalization; credential comparisons may
/// elide the default HTTPS port, which names the same authority.
fn env_token_target<'a>(env_host: Option<&'a str>, config_default: Option<&'a str>) -> &'a str {
    env_host.or(config_default).unwrap_or(GLAB_DEFAULT_HOST)
}

/// Resolve raw sources once; ports remain part of the token's authority.
fn token_target_from(config_text: Option<&str>, env_host: Option<&str>) -> String {
    let env_host = env_host.and_then(normalize_authority);
    let config_default = if env_host.is_none() {
        config_text.and_then(default_host_from_config)
    } else {
        None
    };
    env_token_target(env_host.as_deref(), config_default.as_deref()).to_string()
}

/// Enumeration and token scoping share the repository runner's authority
/// normalization: HTTPS `:443` equals the bare host. Non-default ports remain
/// unaddressable, and another provider's canonical host remains ineligible.
fn addressable_token_target(
    env_host: Option<&str>,
    config_default: Option<&str>,
) -> Option<String> {
    let target = credential_host(env_token_target(env_host, config_default))?;
    (is_gitlab_eligible_host(&target) && is_addressable_host(&target)).then_some(target)
}

/// The token variables a call addressing `hostname` must NOT inherit: all of
/// [`GLAB_TOKEN_VARS`] for any host other than the token's own target, nothing
/// otherwise.
///
/// glab applies an environment token to whatever host `--hostname` names rather
/// than to the host the token resolves to (measured on 1.105: with a placeholder
/// `GITLAB_TOKEN` and `GITLAB_HOST` naming an unrelated instance,
/// `glab api --hostname gitlab.com user` still 401'd over a working saved
/// gitlab.com credential). So a fan-out that asks every account host would both
/// disclose the token to instances it isn't meant for and shadow their stored
/// credentials. Every host here is lowercased at its source
/// (`normalize_host`/[`normalize_authority`], and the constant), so a plain compare
/// matches [`account_hosts_from`]'s dedupe.
fn token_vars_to_strip(
    hostname: &str,
    env_host: Option<&str>,
    config_default: Option<&str>,
    env_token: Option<&str>,
) -> &'static [&'static str] {
    if env_token.is_none_or(|t| t.trim().is_empty()) {
        return &[];
    }
    if addressable_token_target(env_host, config_default).as_deref() == Some(hostname) {
        return &[];
    }
    GLAB_TOKEN_VARS
}

/// A non-empty token from the environment, or `None`. Examined for EMPTINESS
/// only — the value never leaves this function.
fn env_token() -> Option<String> {
    GLAB_TOKEN_VARS
        .iter()
        .find_map(|var| std::env::var(var).ok().filter(|t| !t.trim().is_empty()))
}

/// A config VALUE, trimmed of a trailing comment and surrounding quotes. `None`
/// when nothing is left. Only ever applied to the top-level `host:` scalar, never
/// to anything inside the token-bearing `hosts:` section.
fn config_scalar(raw: &str) -> Option<&str> {
    let value = raw.trim();
    // A comment opens at `#` only after whitespace — or at the very start, which
    // means the key carries no value at all.
    let code = value
        .char_indices()
        .find(|&(i, c)| c == '#' && (i == 0 || value[..i].ends_with(char::is_whitespace)))
        .map_or(value, |(i, _)| &value[..i])
        .trim();
    let bytes = code.as_bytes();
    let unquoted = match (bytes.first(), bytes.last()) {
        (Some(b'"'), Some(b'"')) | (Some(b'\''), Some(b'\'')) if code.len() >= 2 => {
            &code[1..code.len() - 1]
        }
        _ => code,
    };
    (!unquoted.is_empty()).then_some(unquoted)
}

/// The default instance glab targets when nothing else names one: the TOP-LEVEL
/// `host:` key of its config. `None` when absent, unreadable, or not a safe
/// authority.
///
/// This is the same key a bare `glab` call resolves — measured on 1.105, a config
/// carrying `host: bogus-b.invalid` made `glab api user` (no cwd repo, no
/// `--hostname`) dial `https://bogus-b.invalid/api/v4/user` — so reading it here
/// makes the token-only enumeration match glab's OWN routing rather than assuming
/// gitlab.com.
///
/// Value-reading is confined to this one key: the `hosts:` section holds live
/// tokens and is never descended into. The result keeps its PORT
/// ([`normalize_authority`]: scheme and path stripped, lowercased) because it names
/// the instance a token belongs to; whether it is also ADDRESSABLE is
/// [`addressable_token_target`]'s call, so a ported default reports itself honestly
/// instead of collapsing onto a host the user never configured. Junk still yields
/// `None` here — [`crate::forge::is_safe_authority`] plus the leading-`-` rejection
/// the argv guard applies — so the caller falls back rather than building a request
/// around it.
fn default_host_from_config(text: &str) -> Option<String> {
    let mut flow_depth = 0usize;
    for line in text.lines() {
        let content = line.trim_end();
        let trimmed = content.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // A line continuing an open flow collection is value text whatever its
        // indent, so it can never be the top-level key.
        if flow_depth > 0 {
            flow_depth = flow_depth_after(flow_depth, trimmed);
            continue;
        }
        // Only column 0 carries the default; `hosts:` entries are indented.
        if content.len() != trimmed.len() {
            continue;
        }
        flow_depth = flow_open_depth(trimmed);
        let Some((key, value)) = split_key_value(trimmed) else {
            continue;
        };
        // `hosts` starts with `host`, so the key must match exactly.
        if key.trim() != "host" {
            continue;
        }
        let host = config_scalar(value).and_then(normalize_authority)?;
        return (crate::forge::is_safe_authority(&host) && !host.starts_with('-')).then_some(host);
    }
    None
}

/// The hosts an ACCOUNT-scoped surface should ask, given glab's saved hosts, the
/// config's default host, and whichever token variable the environment supplies.
/// The env-free core, so every arm is testable without mutating process-global
/// state.
///
/// A token's instance JOINS the saved hosts rather than replacing them: a user
/// signed in to a self-managed instance who also exports a token for the cloud
/// has work on BOTH, and enumerating only the saved list hides one of them
/// silently. Saved hosts keep their order and come first, so the fold's
/// "last error" stays deterministic; the default is appended once, never
/// duplicating a host already saved. `GITLAB_HOST` continues to arrive through
/// [`known_hosts`], so it lands in the saved half as before.
///
/// The token's target resolves in GLAB'S OWN routing precedence — `GITLAB_HOST`,
/// then the config file's `host:` key, then gitlab.com — because the token is
/// sent to wherever a bare glab call would go, and guessing a different host
/// would mail the user's credential to an instance they never configured
/// (measured on 1.105: a config naming `host: bogus-file.invalid` routes there,
/// and adding `GITLAB_HOST=bogus-env.invalid` re-routes to the env host, so env
/// beats file). `GITLAB_HOST` also joins [`known_hosts`], so when it is set the
/// target is already saved and the append is a no-op — no third host is contacted.
///
/// gitlab.com is the last resort, and the safe direction for an unreadable config:
/// a junk `host:` must not disable a source the user holds a working token for.
/// Measured: with an empty config dir and any one of the three variables set,
/// `glab api user --hostname gitlab.com` reaches gitlab.com and 401s on a
/// placeholder token, where the same call with none set refuses before any
/// request. A target that this surface cannot address — another provider's
/// canonical host, or a non-default port glab's `--hostname` refuses — is never
/// appended ([`addressable_token_target`]): the instance is unreachable here, and
/// substituting a spelling we CAN address would send the token somewhere else.
///
/// THE COST, so the trade is legible: the appended target is the ONLY host the
/// environment token reaches — [`token_vars_to_strip`] removes those variables
/// from every other host's call, so each saved host still authenticates from its
/// own stored credential. When the token fails against its own target, that one
/// host 401s, which the column isolates and reports through `truncated` — a quiet
/// partial rather than a lost column, and strictly better than never asking.
pub(crate) fn account_hosts_from(
    known: Vec<String>,
    env_host: Option<&str>,
    config_default: Option<&str>,
    env_token: Option<&str>,
) -> Vec<String> {
    let mut hosts = known;
    if env_token.is_some_and(|t| !t.trim().is_empty()) {
        // The append set and the keep-the-token set are the SAME resolution, so a
        // host can never be fetched with a credential it wasn't enumerated for.
        // Every host here is lowercased at its source (`normalize_host` /
        // `normalize_authority`, and the constant), so a plain compare dedupes.
        if let Some(target) = addressable_token_target(env_host, config_default) {
            if !hosts.contains(&target) {
                hosts.push(target);
            }
        }
    }
    hosts
}

/// The text of the first readable glab config, mirroring [`known_hosts_from`]'s
/// first-readable candidate walk.
async fn read_config_text(paths: &[PathBuf]) -> Option<String> {
    for path in paths {
        if let Ok(text) = tokio::fs::read_to_string(path).await {
            return Some(text);
        }
    }
    None
}

/// The hosts the "My work" inbox fetches from — the ONE enumeration its
/// availability probe and its fetch both read, so the two can never disagree
/// about whether GitLab has anything to offer.
///
/// Non-default ports on token targets remain unaddressable; HTTPS `:443` can
/// authenticate the bare host. Saved `hosts:` keys still arrive port-stripped
/// from detection's parser, so non-default-port logins may fail in isolation.
pub async fn account_hosts() -> Vec<String> {
    let token = env_token();
    // `GITLAB_HOST` outranks the config file for the token's target, and it keeps
    // its port: the token belongs to one authority, not to its host half.
    let raw_env_host = std::env::var("GITLAB_HOST").ok();
    let env_host = raw_env_host.as_deref().and_then(normalize_authority);
    // `known_hosts` is bypassed for the env half only — it port-strips, which is
    // right for detection and wrong here. Feeding it the addressable spelling (or
    // nothing) leaves detection's view untouched while keeping the phantom out.
    let env_known = env_host.as_deref().filter(|h| is_addressable_host(h));
    let known = known_hosts_from(&glab_config_paths(), env_known).await;
    // The file default is only consulted when a token exists AND no env host
    // outranks it, so an ordinary session never pays for the read.
    let text = if token.is_some() && env_host.is_none() {
        read_config_text(&glab_config_paths()).await
    } else {
        None
    };
    let target = token_target_from(text.as_deref(), raw_env_host.as_deref());
    account_hosts_from(known, Some(&target), None, token.as_deref())
}

/// The accounts the About screen's glab sign-in probe covers: the saved `hosts:`
/// keys and `GITLAB_HOST`, each with its PORT KEPT, plus the addressable token
/// target as [`account_hosts`] appends it. A ported authority never collapses onto
/// its bare host, so the probe can route it to glab's native resolution instead
/// of asking `--hostname` about a host that holds no login.
pub(crate) async fn account_authorities() -> Vec<String> {
    let env_host = std::env::var("GITLAB_HOST").ok();
    let text = read_config_text(&glab_config_paths()).await;
    account_authorities_from(text.as_deref(), env_host.as_deref(), env_token().as_deref())
}

/// The env-free core of [`account_authorities`].
pub(crate) fn account_authorities_from(
    config_text: Option<&str>,
    env_host: Option<&str>,
    env_token: Option<&str>,
) -> Vec<String> {
    let mut hosts = config_text
        .map(|text| config_host_keys(text, authority_from_key_line))
        .unwrap_or_default();
    if let Some(env) = env_host.and_then(normalize_authority) {
        if !hosts.contains(&env) {
            hosts.push(env);
        }
    }
    // Eligibility reads the bare host, so a ported spelling of another provider's
    // canonical host is refused like the bare one.
    hosts.retain(|h| normalize_host(h).is_some_and(|bare| is_gitlab_eligible_host(&bare)));
    let target = token_target_from(config_text, env_host);
    account_hosts_from(hosts, Some(&target), None, env_token)
}

/// [`token_vars_to_strip`] against the live environment: which variables a call
/// addressing `hostname` must not inherit. The config read is skipped whenever the
/// decision is already settled without it — no token, or a `GITLAB_HOST` that
/// outranks the file — so an ordinary session never pays for it.
///
/// A token session with no `GITLAB_HOST` does pay it PER CALL (six small local
/// reads per host per fetch). Deliberate: resolving once per fan-out would have to
/// thread the target through every leg, and a target passed in is one a caller can
/// get wrong — deriving it here is what makes the argv and the scrub decision
/// provably the same resolution, and the read sits behind a process spawn and a
/// network round trip either way.
async fn token_vars_to_strip_for(hostname: &str) -> &'static [&'static str] {
    let Some(token) = env_token() else {
        return &[];
    };
    let target = account_hostname().await;
    token_vars_to_strip(hostname, Some(&target), None, Some(&token))
}

/// Require a successful exit for host-addressed API calls that need a complete response.
pub async fn run_glab_api_for_host(
    hostname: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    require_success(run_glab_api_for_host_raw(hostname, args, timeout).await?)
}

/// Runs a HOST-ADDRESSED `glab api` call, the runner every account-scoped fan-out
/// leg goes through. It builds the `--hostname` flag itself so the host the argv
/// addresses and the host the token decision is made for cannot drift apart, and
/// drops the environment's token variables for any host that isn't the token's own
/// target ([`token_vars_to_strip`]). There is no repo cwd, so glab routes on
/// `--hostname` alone. A non-zero exit keeps stdout: glab prints a GraphQL body
/// that carries data beside field errors and then exits non-zero.
pub(super) async fn run_glab_api_for_host_raw(
    hostname: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    let mut argv: Vec<&str> = vec!["api", "--hostname", hostname];
    argv.extend_from_slice(args);
    #[cfg(test)]
    let strip: &[&str] = if test_glab_output_queued() {
        &[]
    } else {
        token_vars_to_strip_for(hostname).await
    };
    #[cfg(not(test))]
    let strip = token_vars_to_strip_for(hostname).await;
    run_glab_raw_scoped(None, &argv, strip, timeout).await
}

/// Pin a repository API read to its resolved host while applying repository
/// credential policy. `hostname` comes from the repository's own MR web URL;
/// env-only logins remain usable when that host has no saved credential.
pub async fn run_glab_api_for_repo_host(
    hostname: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    let mut argv: Vec<&str> = vec!["api", "--hostname", hostname];
    argv.extend_from_slice(args);
    let host = RepoHost::Resolved(hostname.to_string());
    let strip = repo_token_vars_to_strip_for(&host).await;
    require_success(run_glab_raw_scoped(None, &argv, strip, timeout).await?)
}

/// A non-zero exit turned into an error carrying glab's stderr.
fn require_success(out: GlabOutput) -> AppResult<GlabOutput> {
    if out.code != 0 {
        let msg = out.stderr.trim();
        return Err(AppError::Glab(if msg.is_empty() {
            format!("glab exited with code {}", out.code)
        } else {
            msg.to_string()
        }));
    }
    Ok(out)
}

/// Runs glab, treating any non-zero exit as an error carrying glab's stderr
/// (mirrors `run_gh`). For read ops where a failure should surface, not be empty.
pub async fn run_glab(
    repo_path: Option<&str>,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    require_success(run_glab_raw(repo_path, args, timeout).await?)
}

// An explicit API credential pins routing before origin resolution: a transient
// git failure must not change the identity used to post the caller's request.
async fn glab_ex_host(
    repo_path: Option<&str>,
    args: &[&str],
    envs: &[(&str, &str)],
) -> Option<RepoHost> {
    if args.first() == Some(&"api") && envs.iter().any(|(key, _)| GLAB_TOKEN_VARS.contains(key)) {
        if let Some(host) = envs
            .iter()
            .find(|(key, _)| *key == "GITLAB_HOST")
            .and_then(|(_, host)| credential_host(host))
            .filter(|host| is_addressable_host(host))
        {
            return Some(RepoHost::Resolved(host));
        }
    }
    match repo_path {
        Some(repo) => Some(repo_host(repo).await),
        None => None,
    }
}

fn apply_explicit_env(cmd: &mut Command, repo: Option<&RepoHost>, envs: &[(&str, &str)]) {
    let has_token = envs.iter().any(|(key, _)| GLAB_TOKEN_VARS.contains(key));
    let token_host = envs
        .iter()
        .find(|(key, _)| *key == "GITLAB_HOST")
        .and_then(|(_, host)| credential_host(host));
    let accepts_token = token_host
        .as_deref()
        .is_some_and(|host| repo.is_none_or(|repo| repo.hostname() == Some(host)));
    if has_token {
        // Remove competing inherited credentials before adding the explicit one.
        for var in GLAB_TOKEN_VARS {
            cmd.env_remove(var);
        }
    }
    for (key, value) in envs {
        if has_token && !accepts_token && (GLAB_TOKEN_VARS.contains(key) || *key == "GITLAB_HOST") {
            continue;
        }
        cmd.env(key, value);
    }
    if has_token && !accepts_token {
        cmd.env_remove("GITLAB_HOST");
    }
}

/// Runs glab with optional stdin `input` and optional extra environment variables,
/// treating a non-zero exit as an error (like `run_glab`). The additive variant
/// backing two needs the base `run_glab` signature can't serve without churning
/// every call site:
///  - `input` feeds a JSON body to `glab api --input -`: a nested one (flat `-f
///    position[x]=y` is SILENTLY IGNORED by GitLab — the known nested-JSON trap), or a
///    write's flat fields, kept off argv so long or multi-line text sends whole.
///  - `envs` carries a bot `GITLAB_TOKEN` (+ `GITLAB_HOST`) so a note is authored by
///    the project bot rather than the signed-in user (env overrides glab's config,
///    probe-proven). NEVER logged.
///
/// A caller supplying any token variable must also supply `GITLAB_HOST`.
/// API calls pin an addressable credential host, independent of origin lookup.
/// Otherwise, a missing, mismatched, or unresolved host drops the explicit family;
/// an accepted token replaces all inherited token variables.
pub async fn run_glab_ex(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&str>,
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GlabOutput> {
    let host = glab_ex_host(repo_path, args, envs).await;
    let strip = match &host {
        Some(host) => repo_token_vars_to_strip_for(host).await,
        None => &[],
    };
    let argv = cwd_args(host.as_ref().and_then(RepoHost::hostname), args);
    let glab = glab_bin().await?;
    let mut cmd = Command::new(&glab);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(&argv);
    if let Some(repo) = repo_path {
        cmd.current_dir(repo);
    }
    configure_child_env(&mut cmd, strip);
    apply_explicit_env(&mut cmd, host.as_ref(), envs);
    let out = glab_exchange(cmd, input, timeout).await?;
    if out.code != 0 {
        let msg = out.stderr.trim();
        return Err(AppError::Glab(if msg.is_empty() {
            format!("glab exited with code {}", out.code)
        } else {
            msg.to_string()
        }));
    }
    Ok(out)
}

/// Spawns `cmd` with its tree armed and runs its stdin exchange (the shared
/// [`crate::github::runner::exchange_with_stdin`]) inside the one `timeout`, returning
/// the raw output. Once glab is reaped its exit code and stderr are the result, whatever
/// became of the stdin write, so a glab that exits before reading reports its own error
/// rather than a broken pipe. A timed-out or dropped call kills glab's whole tree.
async fn glab_exchange(
    mut cmd: Command,
    input: Option<&str>,
    timeout: Duration,
) -> AppResult<GlabOutput> {
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    crate::proc_tree::TreeGuard::prepare(&mut cmd);
    cmd.kill_on_drop(true);

    // Spawn, exchange and reap all sit inside the one timeout. The guard is declared right
    // after `child` so it drops first, killing the tree while the leader is unreaped; only
    // a reaped call disarms.
    let exchange = async {
        let mut child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::GlabNotFound
            } else {
                AppError::Io(e)
            }
        })?;
        let guard = crate::proc_tree::TreeGuard::arm(&child);
        let output =
            crate::github::runner::exchange_with_stdin(&mut child, input.map(str::as_bytes))
                .await
                .map_err(AppError::Io)?;
        guard.disarm();
        Ok::<_, AppError>(output)
    };
    let output = tokio::time::timeout(timeout, exchange)
        .await
        .map_err(|_| AppError::Timeout(timeout.as_secs()))??;
    Ok(GlabOutput {
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        code: output.status.code().unwrap_or(-1),
    })
}

#[cfg(test)]
mod exchange_tests {
    use std::time::{Duration, Instant};

    use tokio::process::Command;

    use super::glab_exchange;

    /// A child that prints `refused` to stderr and exits 3 without reading stdin.
    #[cfg(unix)]
    fn refusing_child(_dir: &std::path::Path) -> Command {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo refused >&2; exit 3"]);
        cmd
    }

    #[cfg(windows)]
    fn refusing_child(dir: &std::path::Path) -> Command {
        let path = dir.join("refuse.cmd");
        std::fs::write(&path, "@echo refused 1>&2\r\n@exit /b 3\r\n").unwrap();
        Command::new(path)
    }

    /// The body is over 4 MiB, past tokio's 2 MiB Windows staging buffer and any unix
    /// pipe buffer, so the write to a child that never reads really fails.
    #[tokio::test]
    async fn a_glab_that_exits_unread_reports_its_own_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let line = format!("{}\n", "x".repeat(100));
        let text = line.repeat((4 << 20) / line.len() + 1);
        let started = Instant::now();
        let budget = Duration::from_secs(30);
        let out = glab_exchange(refusing_child(dir.path()), Some(&text), budget)
            .await
            .expect("a reaped child is Ok whatever the write returned");
        let took = started.elapsed();
        assert!(took < Duration::from_secs(10), "{took:?}");
        assert_eq!(out.code, 3);
        assert!(out.stderr.contains("refused"), "stderr: {}", out.stderr);
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod account_hosts_tests {
    use super::{
        account_api_args, account_hostname_from, account_hosts_from, apply_explicit_env, cwd_args,
        cwd_host, default_host_from_config, normalize_authority, repo_token_vars_to_strip,
        token_vars_to_strip, RepoHost, GLAB_TOKEN_VARS,
    };

    #[tokio::test]
    async fn token_target_precedence_agrees_across_account_repo_and_enumeration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yml");
        for port in ["", ":443", ":8443"] {
            let env_value = format!("https://GitLab.Env.Example{port}/");
            let config_value = format!("host: 'GitLab.Corp.Example{port}' # default\n");
            for text in ["", config_value.as_str(), "host: -invalid\n"] {
                std::fs::write(&path, text).unwrap();
                for env in [
                    None,
                    Some(""),
                    Some(env_value.as_str()),
                    Some("https://https://Host"),
                ] {
                    let normalized_env = env.and_then(normalize_authority);
                    let config_default = if normalized_env.is_none() {
                        default_host_from_config(text)
                    } else {
                        None
                    };
                    let expected = super::env_token_target(
                        normalized_env.as_deref(),
                        config_default.as_deref(),
                    );
                    let target = super::token_target_from(Some(text), env);
                    assert_eq!(target, expected);
                    assert_eq!(
                        account_hostname_from(std::slice::from_ref(&path), env).await,
                        target,
                    );
                    assert_eq!(
                        account_hosts_from(vec![], Some(&target), None, Some("t")),
                        account_hosts_from(
                            vec![],
                            normalized_env.as_deref(),
                            config_default.as_deref(),
                            Some("t"),
                        ),
                    );
                    for host in [
                        "gitlab.com",
                        "gitlab.env.example",
                        "gitlab.corp.example:8443",
                    ] {
                        let repo = RepoHost::Resolved(host.into());
                        for saved in [false, true] {
                            assert_eq!(
                                repo_token_vars_to_strip(&repo, saved, &target, Some("t")),
                                repo_token_vars_to_strip(&repo, saved, expected, Some("t")),
                            );
                        }
                    }
                }
            }
        }
        assert_eq!(super::token_target_from(None, None), "gitlab.com");
        assert_eq!(
            super::token_target_from(
                Some("host: gitlab.config.example\n"),
                Some("gitlab.env.example"),
            ),
            "gitlab.env.example",
        );
        assert_eq!(
            super::token_target_from(Some("host: gitlab.config.example\n"), None),
            "gitlab.config.example",
        );
    }

    #[test]
    fn reconnect_child_env_scopes_tokens_even_without_saved_credentials() {
        for target in ["gitlab.com", "gitlab.corp.example"] {
            // Empty saved-host input models connecting a new account.
            assert_eq!(
                account_hosts_from(vec![], Some(target), None, Some("t")),
                vec![target.to_string()],
            );
            for host in ["gitlab.com", "gitlab.corp.example", "gitlab.com:8443"] {
                for token in [None, Some("t")] {
                    let strip = token_vars_to_strip(host, Some(target), None, token);
                    let mut cmd = tokio::process::Command::new("unused-test-command");
                    for var in GLAB_TOKEN_VARS {
                        cmd.env(var, "placeholder");
                    }
                    super::configure_child_env(&mut cmd, strip);
                    let env: std::collections::BTreeMap<_, _> = cmd.as_std().get_envs().collect();
                    let should_strip = token.is_some() && host != target;
                    for var in GLAB_TOKEN_VARS {
                        assert_eq!(
                            env.get(std::ffi::OsStr::new(var)).unwrap().is_none(),
                            should_strip,
                            "{var}: host={host}, target={target}, token={token:?}",
                        );
                    }
                    assert_eq!(
                        env.get(std::ffi::OsStr::new("GLAB_CHECK_UPDATE")),
                        Some(&Some(std::ffi::OsStr::new("false"))),
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn reconnect_hostname_scan_fails_closed_when_absent_or_unparseable() {
        for (args, expected) in [
            (
                vec!["auth", "login", "--hostname", "GitLab.Example", "--web"],
                Some("gitlab.example"),
            ),
            (vec!["auth", "login", "--web"], None),
            (vec!["auth", "login", "--hostname", "https:///"], None),
            (vec!["auth", "login", "--hostname"], None),
        ] {
            let args: Vec<String> = args.into_iter().map(String::from).collect();
            assert_eq!(super::reconnect_hostname(&args).as_deref(), expected);
            if expected.is_none() {
                let mut cmd = tokio::process::Command::new("unused-test-command");
                for var in GLAB_TOKEN_VARS {
                    cmd.env(var, "placeholder");
                }
                super::configure_reconnect_child(&mut cmd, &args).await;
                let env: std::collections::BTreeMap<_, _> = cmd.as_std().get_envs().collect();
                for var in GLAB_TOKEN_VARS {
                    assert_eq!(env.get(std::ffi::OsStr::new(var)), Some(&None));
                }
            }
        }
    }

    async fn repo_fixture(remote: Option<(&str, &str)>) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().to_str().unwrap();
        let run = |args| {
            crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
        };
        run(&["init", "-q"]).await.unwrap();
        if let Some((name, url)) = remote {
            run(&["remote", "add", name, url]).await.unwrap();
        }
        dir
    }

    #[tokio::test]
    async fn repo_host_without_remotes_is_no_origin() {
        let dir = repo_fixture(None).await;
        assert!(matches!(
            super::repo_host(dir.path().to_str().unwrap()).await,
            RepoHost::NoOrigin
        ));
    }

    #[tokio::test]
    async fn repo_host_with_only_upstream_is_no_origin() {
        let dir = repo_fixture(Some(("upstream", "https://gitlab.com/group/repo.git"))).await;
        assert!(matches!(
            super::repo_host(dir.path().to_str().unwrap()).await,
            RepoHost::NoOrigin
        ));
    }

    #[tokio::test]
    async fn repo_host_with_unparseable_origin_is_unresolved() {
        let remote = "https:///group/repo.git";
        assert!(cwd_host(Some(remote)).is_none());
        let dir = repo_fixture(Some(("origin", remote))).await;
        assert!(matches!(
            super::repo_host(dir.path().to_str().unwrap()).await,
            RepoHost::Unresolved
        ));
    }

    #[test]
    fn cwd_calls_scope_tokens_to_the_resolved_remote_host() {
        for remote in [
            "git@gitlab.corp.example:group/repo.git",
            "https://GitLab.Corp.Example/group/repo.git",
            "ssh://git@gitlab.corp.example:2222/group/repo.git",
        ] {
            let repo = RepoHost::Resolved(cwd_host(Some(remote)).expect("remote host"));
            assert!(
                repo_token_vars_to_strip(&repo, true, "gitlab.corp.example", Some("t")).is_empty()
            );
            assert_eq!(
                repo_token_vars_to_strip(&repo, true, "gitlab.com", Some("t")),
                GLAB_TOKEN_VARS,
            );
            assert!(repo_token_vars_to_strip(&repo, false, "gitlab.com", Some("t")).is_empty());
            assert!(repo_token_vars_to_strip(&repo, true, "gitlab.com", None).is_empty());
        }
    }

    #[test]
    fn unresolved_cwd_never_inherits_an_environment_token() {
        let repo = cwd_host(Some("")).map_or(RepoHost::Unresolved, RepoHost::Resolved);
        assert_eq!(
            repo_token_vars_to_strip(&repo, false, "gitlab.com", Some("t")),
            GLAB_TOKEN_VARS,
        );
        assert!(repo_token_vars_to_strip(&repo, false, "gitlab.com", None).is_empty());
    }

    #[test]
    fn no_origin_keeps_the_bare_call_token_decision() {
        for target in ["gitlab.com", "gitlab.corp.example"] {
            assert_eq!(
                repo_token_vars_to_strip(&RepoHost::NoOrigin, false, target, Some("t")),
                token_vars_to_strip(target, Some(target), None, Some("t")),
            );
            assert!(
                repo_token_vars_to_strip(&RepoHost::NoOrigin, true, target, Some("t")).is_empty()
            );
        }
    }

    #[test]
    fn a_ported_remote_cannot_inherit_the_bare_hosts_token() {
        let host = cwd_host(Some("https://gitlab.com:8443/group/repo.git")).unwrap();
        let repo = RepoHost::Resolved(host);
        assert_eq!(
            repo_token_vars_to_strip(&repo, true, "gitlab.com", Some("t")),
            GLAB_TOKEN_VARS,
        );
        assert!(repo_token_vars_to_strip(&repo, true, "gitlab.com:8443", Some("t")).is_empty());
    }

    #[tokio::test]
    async fn account_hostname_reads_the_config_default_between_env_and_cloud() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yml");
        std::fs::write(&path, "host: gitlab.corp.example\n").unwrap();
        let paths = [path];
        assert_eq!(
            account_hostname_from(&paths, None).await,
            "gitlab.corp.example",
        );
        assert_eq!(
            account_hostname_from(&paths, Some("https://GitLab.Env.Example:8443")).await,
            "gitlab.env.example:8443",
        );
        assert_eq!(account_hostname_from(&[], None).await, "gitlab.com");
    }

    #[tokio::test]
    async fn ported_account_defaults_use_bare_api_calls() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yml");
        std::fs::write(&path, "host: gitlab.corp.example:8443\n").unwrap();
        let paths = [path];
        for env_host in [None, Some("gitlab.env.example:8443")] {
            let host = account_hostname_from(&paths, env_host).await;
            for endpoint in ["user", "projects?membership=true&per_page=100"] {
                assert_eq!(account_api_args(&host, &[endpoint]), ["api", endpoint]);
            }
        }
        assert_eq!(
            account_api_args("gitlab.corp.example", &["user"]),
            ["api", "--hostname", "gitlab.corp.example", "user"],
        );
    }

    fn explicit_env(
        repo: Option<&RepoHost>,
        envs: &[(&str, &str)],
    ) -> std::collections::BTreeMap<String, Option<String>> {
        let mut cmd = tokio::process::Command::new("unused-test-command");
        for var in GLAB_TOKEN_VARS {
            cmd.env(var, "inherited");
        }
        cmd.env("GITLAB_HOST", "inherited.example");
        apply_explicit_env(&mut cmd, repo, envs);
        cmd.as_std()
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect()
    }

    #[test]
    fn explicit_token_mismatch_or_missing_host_removes_the_whole_family() {
        for repo in [
            RepoHost::Resolved("gitlab.corp.example".into()),
            RepoHost::NoOrigin,
            RepoHost::Unresolved,
        ] {
            for envs in [
                vec![("GITLAB_TOKEN", "bot"), ("GITLAB_HOST", "gitlab.com")],
                vec![("GITLAB_TOKEN", "bot")],
            ] {
                let result = explicit_env(Some(&repo), &envs);
                for var in GLAB_TOKEN_VARS.iter().copied().chain(["GITLAB_HOST"]) {
                    assert_eq!(result.get(var), Some(&None), "{var}");
                }
            }
        }
    }

    #[tokio::test]
    async fn explicit_api_token_pins_its_host_independently_of_origin() {
        for remote in [
            None,
            Some(("origin", "https:///group/repo.git")),
            Some(("origin", "https://gitlab.corp.example/group/repo.git")),
        ] {
            let dir = repo_fixture(remote).await;
            for token_host in ["gitlab.com", "gitlab.com:443"] {
                let envs = [("GITLAB_TOKEN", "bot"), ("GITLAB_HOST", token_host)];
                let args = ["api", "projects/group%2Frepo/merge_requests/1/notes"];
                let host = super::glab_ex_host(Some(dir.path().to_str().unwrap()), &args, &envs)
                    .await
                    .unwrap();
                assert_eq!(host.hostname(), Some("gitlab.com"));
                let mut expected = args.to_vec();
                expected.extend(["--hostname", "gitlab.com"]);
                assert_eq!(cwd_args(host.hostname(), &args), expected);
                let result = explicit_env(Some(&host), &envs);
                assert_eq!(result["GITLAB_TOKEN"].as_deref(), Some("bot"));
                assert_eq!(result["GITLAB_ACCESS_TOKEN"], None);
                assert_eq!(result["OAUTH_TOKEN"], None);
            }
        }
    }

    #[test]
    fn explicit_token_replaces_competing_credentials_and_accepts_https_443() {
        for remote in [
            "https://gitlab.com/group/repo",
            "https://gitlab.com:443/group/repo",
        ] {
            let host = cwd_host(Some(remote)).unwrap();
            assert_eq!(host, "gitlab.com"); // The review-bot eligibility gate uses this too.
            let repo = RepoHost::Resolved(host);
            for token_var in GLAB_TOKEN_VARS {
                let result = explicit_env(
                    Some(&repo),
                    &[(token_var, "bot"), ("GITLAB_HOST", "gitlab.com")],
                );
                assert_eq!(result["GITLAB_HOST"].as_deref(), Some("gitlab.com"));
                for var in GLAB_TOKEN_VARS {
                    let expected = (var == token_var).then_some("bot");
                    assert_eq!(result[*var].as_deref(), expected, "{var}");
                }
            }
        }
        let result = explicit_env(
            None,
            &[("GITLAB_TOKEN", "bot"), ("GITLAB_HOST", "gitlab.com")],
        );
        assert_eq!(result["GITLAB_TOKEN"].as_deref(), Some("bot"));
        assert_eq!(result["OAUTH_TOKEN"], None);
    }

    #[test]
    fn explicit_noncredential_environment_is_preserved() {
        let result = explicit_env(None, &[("EXAMPLE", "value")]);
        assert_eq!(result["EXAMPLE"].as_deref(), Some("value"));
        assert_eq!(result["GITLAB_TOKEN"].as_deref(), Some("inherited"));
    }

    #[test]
    fn cwd_api_and_auth_args_pin_the_resolved_host() {
        for args in [&["api", "user"][..], &["auth", "status"][..]] {
            let mut expected = args.to_vec();
            expected.extend(["--hostname", "gitlab.corp.example"]);
            assert_eq!(cwd_args(Some("gitlab.corp.example"), args), expected);
        }
        let args = ["mr", "update", "1", "--ready"];
        assert_eq!(cwd_args(Some("gitlab.corp.example"), &args), args);
        let args = ["api", "user"];
        assert_eq!(cwd_args(Some("gitlab.corp.example:8443"), &args), args);
    }

    fn saved(hosts: &[&str]) -> Vec<String> {
        hosts.iter().map(|h| h.to_string()).collect()
    }

    /// One precedence-table row: label, `GITLAB_HOST`, the config default, and the
    /// host the enumeration is expected to append (`None` = nothing appended).
    type TargetCase = (
        &'static str,
        Option<&'static str>,
        Option<&'static str>,
        Option<&'static str>,
    );

    /// The regression this closes: glab authenticates from a token variable with
    /// NO saved host, so a saved-hosts-only enumeration hides every GitLab row.
    /// The probe and the fetch share this function, so both learn about it at
    /// once — a boolean that disagreed with the enumeration would offer a source
    /// that then answered empty.
    #[test]
    fn a_token_with_no_saved_host_enumerates_the_default_host() {
        // Config names a default → that instance, matching glab's own routing.
        assert_eq!(
            account_hosts_from(Vec::new(), None, Some("gitlab.acme.dev"), Some("t")),
            vec!["gitlab.acme.dev".to_string()],
        );
        // No default to read → glab's ultimate default.
        assert_eq!(
            account_hosts_from(Vec::new(), None, None, Some("t")),
            vec!["gitlab.com".to_string()],
        );
    }

    /// `GITLAB_HOST` names where a bare glab call routes, so it is where the
    /// token goes — it outranks the config file, matching glab's own precedence.
    ///
    /// Without this the append lands on gitlab.com and the inherited company
    /// token is mailed to an instance the user never named; the cloud 401 would
    /// then mark an otherwise-complete inbox truncated. Because `GITLAB_HOST`
    /// already joins `known_hosts`, the correct target is ALREADY saved and the
    /// append is a no-op — no third host is contacted at all.
    #[test]
    fn gitlab_host_is_the_token_target_and_outranks_the_config_default() {
        let env_saved = saved(&["gitlab.company.example"]);

        let hosts = account_hosts_from(
            env_saved.clone(),
            Some("gitlab.company.example"),
            None,
            Some("t"),
        );
        assert_eq!(
            hosts, env_saved,
            "the env host is already saved — no append"
        );
        assert!(
            !hosts.iter().any(|h| h == "gitlab.com"),
            "the company token must never be sent to the cloud",
        );

        let hosts = account_hosts_from(
            env_saved.clone(),
            Some("gitlab.company.example"),
            Some("gitlab.file.example"),
            Some("t"),
        );
        assert_eq!(
            hosts, env_saved,
            "env host outranks the config-file default"
        );
        assert!(
            !hosts.iter().any(|h| h == "gitlab.file.example"),
            "the outranked file default must not be appended",
        );
    }

    /// A target that is another provider's canonical host is never appended —
    /// `known_hosts` already refuses to claim those, and re-introducing one here
    /// would send the token to it.
    #[test]
    fn a_non_gitlab_target_is_never_appended() {
        for canonical in ["github.com", "bitbucket.org"] {
            assert!(
                account_hosts_from(Vec::new(), Some(canonical), None, Some("t")).is_empty(),
                "{canonical} must not be enumerated as GitLab",
            );
            let one = saved(&["gitlab.acme.dev"]);
            assert_eq!(
                account_hosts_from(one.clone(), None, Some(canonical), Some("t")),
                one,
                "{canonical} as a config default must not be appended either",
            );
        }
    }

    /// Without a token the saved list is returned untouched — the no-token
    /// session must be bit-identical to what it always was.
    #[test]
    fn saved_hosts_alone_are_returned_unchanged() {
        let one = saved(&["gitlab.acme.dev"]);
        assert_eq!(account_hosts_from(one.clone(), None, None, None), one);
        assert_eq!(
            account_hosts_from(one.clone(), None, Some("gitlab.com"), None),
            one,
            "a config default is inert without a token to use it",
        );
        assert_eq!(
            account_hosts_from(one.clone(), Some("gitlab.env.example"), None, None),
            one,
            "an env host is inert without a token to use it",
        );

        let many = saved(&["gitlab.acme.dev", "gitlab.other.dev"]);
        assert_eq!(account_hosts_from(many.clone(), None, None, None), many);
    }

    /// The cell this closes: signed in to a self-managed instance AND holding a
    /// token for another. Enumerating only the saved list hides the token's work
    /// entirely — so the token's instance JOINS the list rather than being
    /// skipped, saved hosts first so the fold's last-error stays deterministic.
    #[test]
    fn a_token_appends_its_instance_to_the_saved_hosts() {
        assert_eq!(
            account_hosts_from(saved(&["gitlab.acme.dev"]), None, None, Some("t")),
            saved(&["gitlab.acme.dev", "gitlab.com"]),
            "saved host kept and ordered first, token's default appended",
        );
        assert_eq!(
            account_hosts_from(
                saved(&["gitlab.acme.dev", "gitlab.other.dev"]),
                None,
                Some("gitlab.third.dev"),
                Some("t"),
            ),
            saved(&["gitlab.acme.dev", "gitlab.other.dev", "gitlab.third.dev"]),
            "the config default is what gets appended when one is readable",
        );
    }

    /// Appended ONCE: a saved list that already names the token's instance must
    /// not fetch it twice (the merge would dedupe the items, but the second fetch
    /// is wasted and doubles that host's failure weight in the fold).
    #[test]
    fn the_default_is_never_duplicated_into_the_saved_hosts() {
        let with_default = saved(&["gitlab.com", "gitlab.acme.dev"]);
        assert_eq!(
            account_hosts_from(with_default.clone(), None, None, Some("t")),
            with_default,
        );

        let with_config_default = saved(&["gitlab.acme.dev", "gitlab.other.dev"]);
        assert_eq!(
            account_hosts_from(
                with_config_default.clone(),
                None,
                Some("gitlab.other.dev"),
                Some("t"),
            ),
            with_config_default,
            "already-saved config default appends nothing",
        );
    }

    /// Neither source configured, and the blank-token boundary: an empty or
    /// whitespace-only variable is not a credential, so it must not conjure a
    /// host to fetch from — not even when the config names a default.
    #[test]
    fn neither_source_enumerates_nothing() {
        assert!(account_hosts_from(Vec::new(), None, None, None).is_empty());
        assert!(account_hosts_from(Vec::new(), None, Some("gitlab.acme.dev"), None).is_empty());
        for blank in ["", " ", "\t", "\n", "   \t "] {
            assert!(
                account_hosts_from(Vec::new(), None, None, Some(blank)).is_empty(),
                "{blank:?} is not a token",
            );
            assert!(
                account_hosts_from(Vec::new(), None, Some("gitlab.acme.dev"), Some(blank))
                    .is_empty(),
                "{blank:?} must not activate the config default either",
            );
            assert!(
                account_hosts_from(Vec::new(), Some("gitlab.env.example"), None, Some(blank))
                    .is_empty(),
                "{blank:?} must not activate the env host either",
            );
            // …and must not append anything to a saved list either.
            let one = saved(&["gitlab.acme.dev"]);
            assert_eq!(
                account_hosts_from(one.clone(), None, None, Some(blank)),
                one,
                "{blank:?} must not append the default to saved hosts",
            );
        }
    }

    /// The top-level `host:` scalar — the same key a bare glab call resolves.
    /// Never the `hosts:` section, which holds tokens.
    #[test]
    fn reads_the_top_level_default_host() {
        let cases: &[(&str, &str, Option<&str>)] = &[
            (
                "the real config shape",
                "git_protocol: ssh\nhost: gitlab.acme.dev\nhosts:\n    gitlab.acme.dev:\n        token: secret\n",
                Some("gitlab.acme.dev"),
            ),
            ("absent", "git_protocol: ssh\ncheck_update: true\n", None),
            (
                "`hosts:` must not satisfy the `host` key",
                "hosts:\n    gitlab.acme.dev:\n        token: secret\n",
                None,
            ),
            (
                "a nested `host:` is a host's own sub-key, not the default",
                "hosts:\n    gitlab.acme.dev:\n        host: nested.example.com\n",
                None,
            ),
            (
                "scheme and path normalize away, the PORT stays — it names the instance",
                "host: https://GitLab.Acme.dev:8443/gitlab\n",
                Some("gitlab.acme.dev:8443"),
            ),
            ("quoted", "host: \"gitlab.acme.dev\"\n", Some("gitlab.acme.dev")),
            (
                "trailing comment",
                "host: gitlab.acme.dev # work\n",
                Some("gitlab.acme.dev"),
            ),
            ("no value at all", "host:\n", None),
            ("value is only a comment", "host: # nothing\n", None),
            (
                "a wrapped flow map's continuation is a value, not the key",
                "custom: {a: 1,\nhost: evil.example.com}\n",
                None,
            ),
            ("CRLF", "host: gitlab.acme.dev\r\n", Some("gitlab.acme.dev")),
            // Unaddressable values yield None so the caller falls back to
            // gitlab.com rather than building a request around junk.
            ("a leading dash would be read as a flag", "host: -evil\n", None),
            ("config syntax", "host: evil.dev;rm -rf /\n", None),
        ];
        for (label, text, expected) in cases {
            assert_eq!(
                default_host_from_config(text).as_deref(),
                *expected,
                "case: {label}",
            );
        }
    }

    /// The disclosure this closes: glab applies an environment token to whatever
    /// host `--hostname` names, so a fan-out over every account host would mail one
    /// instance's credential to all the others AND shadow their stored logins
    /// (those hosts 401 and their work vanishes into `truncated`). Only the token's
    /// own target keeps the variables.
    #[test]
    fn only_the_token_target_keeps_the_environment_token() {
        // `GITLAB_HOST` names the target: the corporate instance keeps it, the
        // user's saved cloud login is not shadowed by it.
        let env = Some("gitlab.corp.example");
        assert!(token_vars_to_strip("gitlab.corp.example", env, None, Some("t")).is_empty());
        assert_eq!(
            token_vars_to_strip("gitlab.com", env, None, Some("t")),
            GLAB_TOKEN_VARS,
        );
        // Config default is the target when no env host outranks it.
        let cfg = Some("gitlab.file.example");
        assert!(token_vars_to_strip("gitlab.file.example", None, cfg, Some("t")).is_empty());
        assert_eq!(
            token_vars_to_strip("gitlab.acme.dev", None, cfg, Some("t")),
            GLAB_TOKEN_VARS,
        );
        // Neither source: the target is glab's ultimate default, and the
        // token-only session's single call must keep authenticating.
        assert!(token_vars_to_strip("gitlab.com", None, None, Some("t")).is_empty());
        assert_eq!(
            token_vars_to_strip("gitlab.acme.dev", None, None, Some("t")),
            GLAB_TOKEN_VARS,
        );
        // The env host outranks the file for the scrub exactly as it does for the
        // enumeration — otherwise the leg that keeps the token is the wrong one.
        assert!(token_vars_to_strip("gitlab.corp.example", env, cfg, Some("t")).is_empty());
        assert_eq!(
            token_vars_to_strip("gitlab.file.example", env, cfg, Some("t")),
            GLAB_TOKEN_VARS,
        );
    }

    #[test]
    fn ci_rollup_keeps_the_https_default_port_token() {
        // The CI rollup pins gitlab.com; both token-target sources must agree
        // with the repository runner even when the target spells out HTTPS :443.
        let repo = RepoHost::Resolved("gitlab.com".to_string());
        for (env_host, config_default) in [
            (Some("gitlab.com:443"), None),
            (None, Some("gitlab.com:443")),
        ] {
            let strip = token_vars_to_strip("gitlab.com", env_host, config_default, Some("t"));
            assert!(strip.is_empty());
            assert_eq!(
                strip,
                repo_token_vars_to_strip(&repo, true, "gitlab.com:443", Some("t")),
            );
            assert_eq!(
                token_vars_to_strip("gitlab.other.example", env_host, config_default, Some("t")),
                GLAB_TOKEN_VARS,
            );
        }
    }

    #[test]
    fn ci_rollup_keeps_env_only_self_managed_credentials() {
        let host = "gitlab.corp.example";
        let repo = RepoHost::Resolved(host.to_string());
        let target = super::env_token_target(None, None);
        assert!(repo_token_vars_to_strip(&repo, false, target, Some("t")).is_empty());
        assert_eq!(
            repo_token_vars_to_strip(&repo, true, target, Some("t")),
            GLAB_TOKEN_VARS,
        );
        // Account fan-out still scopes the same token to its account target.
        assert_eq!(
            token_vars_to_strip(host, None, None, Some("t")),
            GLAB_TOKEN_VARS
        );
    }

    /// No token in the environment means nothing to scope: the no-token session
    /// must spawn a bit-identical child to the one it always did. A blank variable
    /// is not a credential, matching the enumeration's own boundary.
    #[test]
    fn without_a_token_nothing_is_stripped() {
        assert!(token_vars_to_strip("gitlab.acme.dev", None, None, None).is_empty());
        assert!(
            token_vars_to_strip("gitlab.acme.dev", Some("gitlab.corp.example"), None, None)
                .is_empty()
        );
        for blank in ["", " ", "\t", "\n", "   \t "] {
            assert!(
                token_vars_to_strip("gitlab.acme.dev", None, None, Some(blank)).is_empty(),
                "{blank:?} is not a token",
            );
            assert!(
                token_vars_to_strip("gitlab.acme.dev", None, Some("gitlab.com"), Some(blank))
                    .is_empty(),
                "{blank:?} must not activate the config default either",
            );
        }
    }

    /// A stripped call drops EVERY variable glab authenticates from — leaving one
    /// behind would scope nothing, since glab reads whichever is set.
    #[test]
    fn a_stripped_call_drops_every_variable_glab_authenticates_from() {
        let stripped = token_vars_to_strip("gitlab.acme.dev", None, None, Some("t"));
        for var in ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] {
            assert!(
                stripped.contains(&var),
                "{var} must be removed from a foreign host's child",
            );
        }
        assert_eq!(
            stripped, GLAB_TOKEN_VARS,
            "the scrub list is the credential list, not a copy that can drift",
        );
    }

    /// Enumeration and token scoping must agree across precedence, casing, and
    /// default-port normalization, including targets that cannot be addressed.
    #[test]
    fn the_scrub_target_agrees_with_the_enumerated_target() {
        let cases: &[TargetCase] = &[
            ("neither source", None, None, Some("gitlab.com")),
            (
                "config default",
                None,
                Some("gitlab.file.example"),
                Some("gitlab.file.example"),
            ),
            (
                "env host",
                Some("gitlab.env.example"),
                None,
                Some("gitlab.env.example"),
            ),
            (
                "env host outranks the file",
                Some("gitlab.env.example"),
                Some("gitlab.file.example"),
                Some("gitlab.env.example"),
            ),
            (
                "authority normalization lowercases the target",
                None,
                Some("GitLab.COM"),
                Some("gitlab.com"),
            ),
            (
                "HTTPS default port in env host",
                Some("gitlab.com:443"),
                None,
                Some("gitlab.com"),
            ),
            (
                "HTTPS default port in config default",
                None,
                Some("gitlab.com:443"),
                Some("gitlab.com"),
            ),
            // Unaddressable targets append nothing, so nothing keeps the token.
            (
                "a ported env host",
                Some("gitlab.env.example:8443"),
                None,
                None,
            ),
            (
                "a ported config default",
                None,
                Some("gitlab.file.example:8443"),
                None,
            ),
            ("another provider's host", Some("github.com"), None, None),
        ];
        // Every spelling a leg could plausibly address, so "keeps the token" is
        // checked as a SET rather than only at the expected target.
        let probes = [
            "gitlab.acme.dev",
            "gitlab.com",
            "gitlab.com:443",
            "gitlab.env.example",
            "gitlab.env.example:8443",
            "gitlab.file.example",
            "gitlab.file.example:8443",
            "GitLab.COM",
            "github.com",
        ];
        for (label, env_host, config_default, target) in cases {
            let mut expected = saved(&["gitlab.acme.dev"]);
            expected.extend(target.map(str::to_string));
            assert_eq!(
                account_hosts_from(
                    saved(&["gitlab.acme.dev"]),
                    *env_host,
                    *config_default,
                    Some("t"),
                ),
                expected,
                "case: {label} — enumerated hosts",
            );
            for probe in probes {
                let keeps =
                    token_vars_to_strip(probe, *env_host, *config_default, Some("t")).is_empty();
                assert_eq!(
                    keeps,
                    *target == Some(probe),
                    "case: {label} — {probe} keeping the token must match its being enumerated",
                );
            }
        }
    }

    /// A non-default port identifies a different authority that `--hostname`
    /// cannot address; its token must never be sent to the bare host.
    #[test]
    fn a_ported_token_target_is_unaddressable_and_never_holds_the_token() {
        let saved_hosts = saved(&["gitlab.acme.dev", "gitlab.example"]);
        for (label, env_host, config_default) in [
            ("env host", Some("gitlab.example:8443"), None),
            ("config default", None, Some("gitlab.example:8443")),
        ] {
            assert_eq!(
                account_hosts_from(saved_hosts.clone(), env_host, config_default, Some("t")),
                saved_hosts,
                "case: {label} — a ported target must not be enumerated",
            );
            for probe in [
                "gitlab.example",
                "gitlab.example:8443",
                "gitlab.acme.dev",
                "gitlab.com",
            ] {
                assert_eq!(
                    token_vars_to_strip(probe, env_host, config_default, Some("t")),
                    GLAB_TOKEN_VARS,
                    "case: {label} — {probe} must not inherit a ported target's token",
                );
            }
        }
        // The regression guard: drop the port and the same inputs behave exactly as
        // they did — the instance is addressable, so it is enumerated and keeps the
        // token.
        assert_eq!(
            account_hosts_from(
                saved(&["gitlab.acme.dev"]),
                Some("gitlab.example"),
                None,
                Some("t"),
            ),
            saved(&["gitlab.acme.dev", "gitlab.example"]),
        );
        assert!(
            token_vars_to_strip("gitlab.example", Some("gitlab.example"), None, Some("t"))
                .is_empty()
        );
    }

    /// The account layer identifies an instance by its AUTHORITY: scheme and path
    /// go, case folds, the port stays. (`normalize_host`'s port-stripping is what
    /// detection wants and what this must not repeat.)
    #[test]
    fn the_account_normalizer_keeps_the_port() {
        let cases: &[(&str, Option<&str>)] = &[
            ("gitlab.com", Some("gitlab.com")),
            ("GitLab.Acme.dev", Some("gitlab.acme.dev")),
            (
                "https://GitLab.Acme.dev:8443/gitlab",
                Some("gitlab.acme.dev:8443"),
            ),
            ("https://gitlab.acme.dev/", Some("gitlab.acme.dev")),
            ("  gitlab.acme.dev:8443  ", Some("gitlab.acme.dev:8443")),
            // A bracketed IPv6 literal keeps its brackets AND its port; its own
            // colons must not be read as one.
            ("[2001:DB8::1]", Some("[2001:db8::1]")),
            ("https://[2001:db8::1]:8443/x", Some("[2001:db8::1]:8443")),
            ("", None),
            ("https://", None),
            ("/just/a/path", None),
        ];
        for (value, expected) in cases {
            assert_eq!(
                normalize_authority(value).as_deref(),
                *expected,
                "case: {value:?}",
            );
        }
    }
}

#[cfg(test)]
mod known_hosts_tests {
    use super::{hosts_from_config, known_hosts_from, normalize_host};

    /// Table driver: `(label, config, expected hosts)`.
    fn check(cases: &[(&str, &str, &[&str])]) {
        for (label, config, expected) in cases {
            assert_eq!(hosts_from_config(config), *expected, "case: {label}");
        }
    }

    #[test]
    fn account_authorities_keep_the_port_detection_strips() {
        use super::account_authorities_from;
        let config = "\
hosts:
  gitlab.com: # see https://docs.gitlab.com
    token: glpat-never-returned
  gitlab.example:8443:
    token: glpat-never-returned
  https://GitLab.Scheme:9443/:
    token: x
  \"gitlab.quoted:7443\": {token: x}
  github.com:8443:
    token: x
";
        // Detection's view collapses every ported key onto its bare host.
        assert_eq!(
            hosts_from_config(config),
            vec![
                "gitlab.com",
                "gitlab.example",
                "gitlab.scheme",
                "gitlab.quoted",
                "github.com"
            ]
        );
        // The About enumeration keeps each authority, unquoted, schemed or quoted;
        // another provider's canonical host stays refused whatever its port.
        let saved = vec![
            "gitlab.com",
            "gitlab.example:8443",
            "gitlab.scheme:9443",
            "gitlab.quoted:7443",
        ];
        assert_eq!(account_authorities_from(Some(config), None, None), saved);
        // A ported GITLAB_HOST keeps its port too, and a ported token target is
        // never appended (it can't be addressed by name).
        assert_eq!(
            account_authorities_from(None, Some("https://gitlab.env:8443"), Some("t")),
            vec!["gitlab.env:8443"]
        );
        // An addressable token target joins once, after the saved keys.
        assert_eq!(
            account_authorities_from(Some(config), None, Some("t")),
            saved
        );
        assert_eq!(
            account_authorities_from(None, None, Some("t")),
            vec!["gitlab.com"]
        );
        assert_eq!(
            account_authorities_from(Some("hosts:\n  gitlab.example:8443:\n"), None, Some("t")),
            vec!["gitlab.example:8443", "gitlab.com"]
        );
    }

    #[test]
    fn extracts_host_keys_only() {
        // Mirrors the real config shape: comments, top-level scalars, host
        // entries with their own nested keys (including token values that must
        // never be returned).
        let config = "\
# What protocol to use.
git_protocol: ssh
host: gitlab.com
hosts:
    gitlab.com:
        api_protocol: https
        token: !!null secret-token-value
        user: someone
    # an interspersed comment
    GitLab.ACME.dev:
        token: another-secret
check_update: true
";
        assert_eq!(
            hosts_from_config(config),
            vec!["gitlab.com".to_string(), "gitlab.acme.dev".to_string()]
        );
    }

    #[test]
    fn empty_or_missing_hosts_section() {
        assert!(hosts_from_config("git_protocol: ssh\n").is_empty());
        // An empty `hosts:` followed by another top-level key.
        assert!(hosts_from_config("hosts:\ncheck_update: true\n").is_empty());
    }

    #[test]
    fn never_treats_values_or_deep_keys_as_hosts() {
        let config = "\
hosts:
    gitlab.example.com:
        custom_headers:
            evil.example.com:
        api_host: gitlab.example.com
";
        assert_eq!(hosts_from_config(config), vec!["gitlab.example.com"]);
    }

    #[test]
    fn normalizes_schemes_ports_and_case() {
        assert_eq!(
            normalize_host("https://GitLab.Example.com:8443/gitlab"),
            Some("gitlab.example.com".into())
        );
        assert_eq!(
            normalize_host("gitlab.example.com"),
            Some("gitlab.example.com".into())
        );
        assert_eq!(normalize_host("  "), None);
        // A bracketed IPv6 key keeps its brackets, so it can compare equal to what
        // `remote_host` yields; a port after `]` still drops.
        assert_eq!(
            normalize_host("[2001:DB8::1]"),
            Some("[2001:db8::1]".into())
        );
        assert_eq!(
            normalize_host("[2001:db8::1]:8443"),
            Some("[2001:db8::1]".into())
        );
        // A malformed bracket folds exactly as it does today — it just never matches.
        assert_eq!(normalize_host("[2001"), Some("[2001".into()));
    }

    #[test]
    fn structural_forms_keep_scanning() {
        // The forms that already worked: they must survive the key-grammar
        // widening, which is otherwise free to swallow non-host lines.
        check(&[
            (
                "plain key",
                "hosts:\n  gitlab.example.com:\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "port in the key — split at the first colon, then normalized away",
                "hosts:\n  gitlab.example.com:443:\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "scheme on the key",
                "hosts:\n  https://gitlab.example.com:\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "scheme and port on the key",
                "hosts:\n  https://gitlab.example.com:8443:\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "a URL in the value must not be mistaken for the key's scheme",
                "hosts:\n  gitlab.example.com: # see https://docs.example.com\n",
                &["gitlab.example.com"],
            ),
            (
                "CRLF line endings",
                "hosts:\r\n  gitlab.example.com:\r\n    token: secret\r\n",
                &["gitlab.example.com"],
            ),
            (
                "document marker ahead of the section",
                "---\nhosts:\n  gitlab.example.com:\n",
                &["gitlab.example.com"],
            ),
            (
                "trailing whitespace on the header",
                "hosts:  \n  gitlab.example.com:\n",
                &["gitlab.example.com"],
            ),
            ("empty section", "hosts:\ncheck_update: true\n", &[]),
            (
                "the YAML merge key is a directive, not a host",
                "hosts:\n  <<: *defaults\n  gitlab.example.com:\n",
                &["gitlab.example.com"],
            ),
            (
                "a wrapped flow map's continuation lines are values, not keys",
                "hosts:\n  gitlab.example.com: {token: secret,\n  api_host: https://gitlab.example.com}\n",
                &["gitlab.example.com"],
            ),
            (
                "a sub-key's flow value wrapping onto later lines",
                "hosts:\n  gitlab.example.com:\n    custom_headers: {a: [1,\n  b: 2]}\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a scheme'd key opening a wrapped flow map",
                "hosts:\n  https://gitlab.example.com: {token: secret,\n  api_host: x}\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a bracket in a plain scalar is not a flow collection",
                "hosts:\n  gitlab.example.com:\n    token: abc[def\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a brace in a comment trailing a flow map must not wedge it open",
                "hosts:\n  gitlab.example.com: {token: secret} # a { brace\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a brace in a comment is not a flow collection either",
                "hosts:\n  gitlab.example.com: # a { brace\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a mis-indented value fragment is not a key",
                "hosts:\n  gitlab.example.com: >\n  a folded, continued: line\n",
                &["gitlab.example.com"],
            ),
            (
                "a host's own sub-keys",
                "hosts:\n  gitlab.example.com:\n    api_host: nested.example.com\n",
                &["gitlab.example.com"],
            ),
            (
                "a dedent past host level ends the section",
                "hosts:\n    gitlab.example.com:\n  stray.example.com:\n",
                &["gitlab.example.com"],
            ),
            (
                "a top-level key ends the section",
                "hosts:\n  gitlab.example.com:\ncheck_update: true\nstray.example.com:\n",
                &["gitlab.example.com"],
            ),
        ]);
    }

    #[test]
    fn reads_decorated_host_keys() {
        // glab's writer emits a bare `<host>:`, but a hand-edited config can
        // decorate the key or hang any value off it — dropping those hosts
        // disables GitLab detection silently.
        check(&[
            (
                "anchor",
                "hosts:\n  gitlab.example.com: &defaults\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "alias",
                "hosts:\n  gitlab.example.com: *defaults\n",
                &["gitlab.example.com"],
            ),
            (
                "trailing comment",
                "hosts:\n  gitlab.example.com: # work instance\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "flow map",
                "hosts:\n  gitlab.example.com: {token: secret}\n",
                &["gitlab.example.com"],
            ),
            (
                "quoted keys",
                "hosts:\n  \"gitlab.example.com\":\n  'other.example.com':\n",
                &["gitlab.example.com", "other.example.com"],
            ),
            (
                "a port inside the quotes — the colon is the key's, not a separator",
                "hosts:\n  \"gitlab.example.com:8443\":\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "a scheme inside the quotes",
                "hosts:\n  \"https://gitlab.example.com\":\n    token: secret\n",
                &["gitlab.example.com"],
            ),
            (
                "single quotes carry a port too",
                "hosts:\n  'gitlab.example.com:443':\n",
                &["gitlab.example.com"],
            ),
            (
                "an unbalanced quote has no readable key — skip the line",
                "hosts:\n  \"gitlab.example.com:\n  other.example.com:\n",
                &["other.example.com"],
            ),
            (
                "a quoted key opening a wrapped flow map",
                "hosts:\n  \"gitlab.example.com:8443\": {token: secret,\n  api_host: x}\n  other.example.com:\n",
                &["gitlab.example.com", "other.example.com"],
            ),
        ]);
    }

    #[test]
    fn reads_a_commented_hosts_header() {
        check(&[(
            "a comment on the header must not hide the whole section",
            "hosts: # my instances\n  gitlab.example.com:\n    token: secret\n",
            &["gitlab.example.com"],
        )]);
    }

    #[test]
    fn lookalike_headers_open_nothing() {
        check(&[
            ("a longer key", "hosts2:\n  stray.example.com:\n", &[]),
            (
                "a value, not a section",
                "hosts: mine\n  stray.example.com:\n",
                &[],
            ),
            (
                "`#` without leading whitespace is a scalar, not a comment",
                "hosts:#mine\n  stray.example.com:\n",
                &[],
            ),
            (
                "flow-form mapping",
                "hosts: {}\n  stray.example.com:\n",
                &[],
            ),
            (
                "not at top level",
                "  hosts:\n    stray.example.com:\n",
                &[],
            ),
        ]);
    }

    /// A config.yml in a throwaway dir, returned as the candidate-path list
    /// `known_hosts_from` takes — the seam that keeps this off process env.
    fn fixture_paths(body: &str) -> (tempfile::TempDir, Vec<std::path::PathBuf>) {
        let dir = tempfile::Builder::new()
            .prefix("gd-glab-cfg")
            .tempdir()
            .expect("tempdir");
        let path = dir.path().join("config.yml");
        std::fs::write(&path, body).expect("write config");
        (dir, vec![path])
    }

    #[tokio::test]
    async fn known_hosts_never_claims_github_or_bitbucket() {
        let (_dir, paths) =
            fixture_paths("hosts:\n  github.com:\n  bitbucket.org:\n  gitlab.example.com:\n");
        assert_eq!(
            known_hosts_from(&paths, None).await,
            vec!["gitlab.example.com"]
        );
        // GITLAB_HOST joins the list but is filtered by the same rule.
        assert_eq!(
            known_hosts_from(&paths, Some("https://GitLab.Other.dev:8443")).await,
            vec!["gitlab.example.com", "gitlab.other.dev"]
        );
        assert_eq!(
            known_hosts_from(&paths, Some("github.com")).await,
            vec!["gitlab.example.com"]
        );
    }

    #[tokio::test]
    async fn known_hosts_falls_back_past_unreadable_candidates() {
        let (_dir, paths) = fixture_paths("hosts:\n  gitlab.example.com:\n");
        let mut candidates = vec![std::path::PathBuf::from("no-such-dir/config.yml")];
        candidates.extend(paths);
        assert_eq!(
            known_hosts_from(&candidates, None).await,
            vec!["gitlab.example.com"]
        );
        // No readable config at all → just the env host, so GitHub stays default.
        assert!(known_hosts_from(&[], None).await.is_empty());
    }
}

#[cfg(test)]
mod tree_tests {
    use std::process::Stdio;
    use std::time::Duration;

    use super::glab_exchange;
    use crate::error::AppError;
    use crate::github::runner::tree_fixture::{unarmed_spawns, Wrapper};
    use crate::proc_tree::test_support::{
        remove_when_free, started_within, wait_until, Holder, Keeps, HANG_GUARD,
    };

    fn tree_dir(prefix: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(prefix)
            .tempdir()
            .expect("create temp dir")
    }

    /// Dropping an armed glab call kills everything its wrapper started. The holder keeps
    /// none of the runner's pipes, so only the Job Object (Windows) or the process group
    /// (unix) can reach it. The stdin text is never read, so the drop lands on an
    /// unfinished write.
    #[tokio::test]
    async fn an_abandoned_glab_call_kills_its_wrappers_whole_tree() {
        let dir = tree_dir("gd-glab-tree-");
        let holder = Holder::new(dir.path());
        let wrapper = Wrapper::new(dir.path(), "glab", &holder, Keeps::Neither);
        let line = format!("{}\n", "x".repeat(100));
        let text = line.repeat((4 << 20) / line.len() + 1);
        let mut run = Box::pin(glab_exchange(wrapper.command(), Some(&text), HANG_GUARD));
        // The first poll spawns and arms; only then may the wrapper start the holder.
        tokio::select! {
            biased;
            r = &mut run => panic!("the call settled before its gate: {:?}", r.map(|o| o.code)),
            () = std::future::ready(()) => {}
        }
        wrapper.mark_armed();
        tokio::select! {
            biased;
            r = &mut run => panic!("the call settled under its holder: {:?}", r.map(|o| o.code)),
            ok = started_within(&holder, HANG_GUARD) => assert!(ok, "the holder never started"),
        }
        drop(run);
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the holder outlived the abandoned glab call"
        );
        remove_when_free(dir);
    }

    /// The control for the kill test above: the same wrapper spawned the runner's way but
    /// never armed, killed directly with its read ends dropped, leaves the holder running.
    #[tokio::test]
    async fn a_direct_kill_alone_leaves_the_glab_wrappers_child_running() {
        let dir = tree_dir("gd-glab-direct-");
        let holder = Holder::new(dir.path());
        let wrapper = Wrapper::new(dir.path(), "glab", &holder, Keeps::Neither);
        let mut cmd = wrapper.command();
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        crate::proc_tree::TreeGuard::prepare(&mut cmd);
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("spawn the wrapper");
        wrapper.mark_armed();
        assert!(
            started_within(&holder, HANG_GUARD).await,
            "the holder never started"
        );
        child.kill().await.expect("kill the wrapper");
        drop(child.stdout.take());
        drop(child.stderr.take());
        assert!(
            holder.confirm_alive(HANG_GUARD),
            "the holder died with a wrapper killed alone"
        );
        holder.release();
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the released holder never exited"
        );
        remove_when_free(dir);
    }

    /// A reaped glab call disarms, so what it started keeps running. The holder keeps
    /// neither of the runner's pipes, so both reach EOF and the wrapper is reaped while
    /// the holder lives.
    #[tokio::test]
    async fn a_reaped_glab_call_leaves_what_it_started_running() {
        let dir = tree_dir("gd-glab-reaped-");
        let holder = Holder::new(dir.path());
        let wrapper = Wrapper::new(dir.path(), "glab", &holder, Keeps::Neither);
        let mut run = Box::pin(glab_exchange(wrapper.command(), None, HANG_GUARD));
        tokio::select! {
            biased;
            r = &mut run => panic!("the call settled before its gate: {:?}", r.map(|o| o.code)),
            () = std::future::ready(()) => {}
        }
        wrapper.mark_armed();
        tokio::select! {
            biased;
            r = &mut run => panic!("the call settled under its holder: {:?}", r.map(|o| o.code)),
            ok = started_within(&holder, HANG_GUARD) => assert!(ok, "the holder never started"),
        }
        wrapper.let_finish();
        let out = run.await.unwrap_or_else(|e| {
            let why = "the holder kept one of the runner's pipes (a Keeps::Neither failure)";
            panic!("{e:?}: {why}, or the wrapper never saw its finish gate")
        });
        assert_eq!(out.code, 0, "stderr: {}", out.stderr);
        assert!(out.stdout.is_empty(), "stdout: {:?}", out.stdout);
        assert!(out.stderr.is_empty(), "stderr: {}", out.stderr);
        assert!(
            holder.confirm_alive(HANG_GUARD),
            "the holder died with the reaped glab call"
        );
        holder.release();
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the released holder never exited"
        );
        remove_when_free(dir);
    }

    /// The Timeout mapping: a wrapper that never passes its first gate outlasts any
    /// budget, so the error kind is the only thing asserted.
    #[tokio::test]
    async fn a_glab_call_past_its_budget_is_a_timeout() {
        let dir = tree_dir("gd-glab-budget-");
        let holder = Holder::new(dir.path());
        let wrapper = Wrapper::new(dir.path(), "glab", &holder, Keeps::Neither);
        let res = glab_exchange(wrapper.command(), None, Duration::from_secs(1)).await;
        assert!(
            matches!(res, Err(AppError::Timeout(1))),
            "{:?}",
            res.map(|o| o.code)
        );
        remove_when_free(dir);
    }

    /// Every glab spawn in this file is tree-armed and nothing hides the Child. The
    /// property's controls live in github/runner.rs's `every_gh_spawn_is_tree_armed`.
    #[test]
    fn every_glab_spawn_is_tree_armed() {
        let src = include_str!("glab.rs").replace("\r\n", "\n");
        let (violations, roster) = unarmed_spawns(&src);
        assert!(violations.is_empty(), "{violations:#?}");
        assert_eq!(
            roster,
            ["glab_exchange"],
            "a new correctly armed spawning fn: add its name to this roster"
        );
        let unarmed = src.replacen("guard.disarm();", "", 1);
        assert_ne!(unarmed, src);
        // Every control pins its whole violation list, in the order the scan reports it.
        let f = "glab_exchange";
        let unprepared = format!(
            "fn `{f}` spawns without TreeGuard::prepare( and kill_on_drop(true), then \
             .spawn(), then TreeGuard::arm(, then .disarm()"
        );
        let miscount = |spawns: u8, arms: u8| {
            format!("fn `{f}` spawns {spawns} times and arms {arms} times, not once each")
        };
        let undisarmed =
            format!("fn `{f}`'s disarm is not one `guard.disarm();` right after its reap");
        let moved = format!("fn `{f}` moves or rebinds `child` after its one `let mut child =`");
        let awaited = format!("fn `{f}` awaits between its spawn and its arm");
        assert_eq!(
            unarmed_spawns(&unarmed).0,
            [unprepared.as_str(), undisarmed.as_str()],
            "a dropped disarm must trip"
        );
        // One control per body rule, each tripping that rule's own message alone.
        let arm = "let guard = crate::proc_tree::TreeGuard::arm(&child);";
        let below_arm = |text: &str| src.replacen(arm, &format!("{arm}\n{text}"), 1);
        let controls = [
            (
                src.replacen(arm, &format!("tokio::task::yield_now().await;\n{arm}"), 1),
                awaited,
            ),
            (
                src.replacen("guard.disarm();", "settle().await?;\nguard.disarm();", 1),
                undisarmed.clone(),
            ),
            (below_arm("let _ = cmd.spawn();"), miscount(2, 1)),
            (below_arm("let _ = TreeGuard::arm(&child);"), miscount(1, 2)),
            (
                src.replacen("guard.disarm();", "if ok { guard.disarm(); }", 1),
                undisarmed.clone(),
            ),
            (
                src.replacen("guard.disarm();", "guard.disarm();\nguard.disarm();", 1),
                undisarmed,
            ),
            (below_arm("let mut child = child;"), moved.clone()),
            (below_arm("consume(child);"), moved),
        ];
        for (text, want) in &controls {
            assert_ne!(text, &src, "the control for {want} must change the text");
            assert_eq!(
                unarmed_spawns(text).0,
                [want.as_str()],
                "a control for {want}"
            );
        }
    }
}
