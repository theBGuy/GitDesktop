//! The provider abstraction — one neutral interface over GitHub, GitLab, and
//! Bitbucket so hosted features (PRs/MRs, issues, CI, settings) work regardless
//! of where a repo is hosted.
//!
//! Transport per provider: GitHub shells `gh`, GitLab shells `glab`, Bitbucket
//! Cloud speaks direct HTTP — all behind the [`Forge`] trait. Each `forge_*`
//! command dispatches on the detected provider; which features are wired per
//! provider is declared in `model.rs::Implemented`.

pub mod background;
pub mod bitbucket;
pub mod bitbucket_findings;
pub mod github;
pub mod gitlab;
pub mod gitlab_findings;
pub mod glab;
pub mod http;
pub mod jira;
pub mod model;
pub mod my_work;
pub mod pr_content;
pub mod session;
pub mod web_links;

use crate::error::{AppError, AppResult};
use crate::forge::bitbucket::BitbucketForge;
use crate::forge::github::GitHubForge;
use crate::forge::gitlab::GitLabForge;
use crate::forge::model::{
    Capabilities, ForgeForkActivity, ForgeForkDivergence, ForgeForkResult, ForgeRepoList,
    ForgeSearchList, ForgeStatus, Implemented, Provider, ProviderFeatures,
};

/// A hosted-git provider GitDesktop can talk to — one method per hosted
/// capability. Called via static dispatch over concrete impls, so there's no
/// `dyn`/async-trait machinery.
#[allow(async_fn_in_trait)]
pub trait Forge {
    /// Whether the hosted integration is usable for this repo, on which host, as
    /// whom, and what it supports.
    async fn status(&self, repo_path: &str) -> AppResult<ForgeStatus>;
}

/// Split a leading bracketed IPv6 literal off an authority, yielding the `[…]` span
/// (brackets included) and whatever follows the `]`. `None` for an unterminated `[`,
/// an empty `[]`, or a `/` inside the span — no IPv6 literal carries one, and refusing
/// it here keeps callers that pre-split on `/` and callers that don't (`split_remote_url`'s
/// scp arm) agreeing on malformed spans. The URL-decomposition idioms, the authority
/// gate, and glab's hosts-key normalizer share it so a literal's own `:`s can never be
/// mistaken for a port or an scp path separator.
pub(crate) fn bracketed_split(rest: &str) -> Option<(&str, &str)> {
    let after_open = rest.strip_prefix('[')?;
    let close = after_open.find(']')?;
    if after_open[..close].contains('/') {
        return None;
    }
    // `[]` carries no address, so it's no host either.
    (close > 0).then(|| (&rest[..close + 2], &after_open[close + 1..]))
}

/// The host of a remote URL — both `https://host[:port]/…` and scp-style
/// `git@host:owner/…`. Lowercased; `None` when there's no parseable host (a local
/// path, say). Tolerates an optional `user@` and a `:port`.
///
/// Derived from [`remote_authority`] minus its port, so a URL has a host EXACTLY when it
/// has an authority: the session health probe reads the two side by side under paired
/// `unwrap_or_else` fallbacks, and any Some/None asymmetry there would probe one repo's
/// host against the github.com default.
///
/// A bracketed IPv6 literal keeps its brackets (`[2001:db8::1]`) — git's own
/// credential-context spelling (measured against git 2.51); a bare `2001:db8::1` would
/// read as host `2001` plus a garbage port to every downstream `host[:port]` splitter.
pub(crate) fn remote_host(url: &str) -> Option<String> {
    let authority = remote_authority(url)?;
    // A bracketed literal's host is its span; otherwise the first `:` opens the port.
    let host = bracketed_split(&authority).map_or_else(
        || authority.split(':').next().unwrap_or(&authority),
        |(span, _)| span,
    );
    Some(host.to_string())
}

/// A TCP port as a URL spells one: 1-5 ASCII digits. Deliberately not range-checked —
/// git and the CLIs reject an out-of-range port themselves; this only has to guarantee
/// the segment carries no config or shell syntax.
fn is_port(s: &str) -> bool {
    !s.is_empty() && s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit())
}

/// Whether a string is safe to interpolate as the authority of a `credential.https://…`
/// config key or a `--hostname` argv: host `[A-Za-z0-9.-]+`, or a bracketed IPv6 literal
/// whose interior is non-empty, drawn from `[0-9A-Fa-f:.]`, and carries at least one `:`
/// (RFC 3986 brackets are IPv6-only, so requiring the colon costs nothing and tightens
/// the gate); either form plus an optional numeric port. A zone id (`%eth0`) is
/// deliberately NOT admitted: `%` is encoding/config syntax in a credential key, and the
/// CLIs don't police it themselves (glab 1.105 accepts a zone-id hostname, measured), so
/// this gate is the layer that keeps it out of keys and argv. THE
/// reconnect/credential host grammar — `valid_reconnect_host` delegates here and
/// `isReconnectHostSafe` (`src/lib/git/host.ts`) mirrors it, so the three can't drift.
/// Needed because `remote_host`/`remote_authority` parse `/`, `:`, bracket spans,
/// and `?`/`#` boundaries for http/https/ftp/ftps, but can carry `=`, `;`, `$`, or
/// spaces through.
/// A charset gate, not an IPv6 validator: `[:]` passes both sides, and that's fine —
/// it's injection-safe garbage git will reject on its own.
pub(crate) fn is_safe_authority(value: &str) -> bool {
    // Bracketed literals resolve first: their own `:`s make a first-`:` split wrong.
    // Sharing `bracketed_split` keeps the gate's idea of the span identical to the
    // parsers' (it already refuses an unterminated `[` and an empty `[]`).
    if value.starts_with('[') {
        let Some((span, after)) = bracketed_split(value) else {
            return false;
        };
        let inner = &span[1..span.len() - 1];
        if !inner.contains(':')
            || !inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        return match after.strip_prefix(':') {
            Some(port) => is_port(port),
            None => after.is_empty(),
        };
    }
    let (host, port) = match value.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (value, None),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return false;
    }
    port.is_none_or(is_port)
}

/// Userinfo belongs only to the authority span; an `@` in the path is path data.
/// Returns the scheme flag, authority without userinfo, and optional path.
/// Deliberate divergence from git: in scp form and non-curl (http/https/ftp/ftps)
/// scheme form, an `@[` after the first `/` stays path data, where git's `host_end`
/// would read it as a bracketed host.
fn split_remote_url(url: &str) -> (bool, &str, Option<&str>) {
    let url = url.trim();
    let (scheme, rest) = match url.split_once("://") {
        Some((scheme, after)) => (Some(scheme), after),
        None => (None, url),
    };
    let had_scheme = scheme.is_some();
    let boundary = if let Some(scheme) = scheme {
        if ["http", "https", "ftp", "ftps"]
            .iter()
            .any(|curl_scheme| scheme.eq_ignore_ascii_case(curl_scheme))
        {
            rest.find(['/', '?', '#'])
        } else {
            rest.find('/')
        }
    } else {
        // The first `@[` before any `/`, else a leading `[`, opens a bracketed host
        // (git's host_end).
        // A span that doesn't close isn't host syntax, so the first `:` wins.
        let prefix = rest.split('/').next().unwrap_or(rest);
        let host_start = prefix.find("@[").map_or(0, |i| i + 1);
        let after_host =
            bracketed_split(&rest[host_start..]).map_or(0, |(span, _)| host_start + span.len());
        rest[after_host..].find(['/', ':']).map(|i| after_host + i)
    };
    let path_separator = if had_scheme { b'/' } else { b':' };
    let (authority, path) = match boundary {
        Some(i) => (
            &rest[..i],
            (rest.as_bytes()[i] == path_separator).then_some(&rest[i + 1..]),
        ),
        None => (rest, None),
    };
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    (had_scheme, authority, path)
}

/// The `host[:port]` AUTHORITY of a remote URL — [`remote_host`] plus the port it
/// drops, when that port is one (see [`is_port`]); a non-numeric segment is not a port
/// and yields the bare host. Host lowercased; `None` on no parseable host. Three
/// URL-decomposition idioms live here and each has one job: `remote_host` (bare host)
/// for gates, routing and detection; `remote_authority` for credential-helper keys;
/// [`fork_url_from_origin`]'s path-splice for preserving a whole URL.
///
/// scp form (`git@host:path`) yields the BARE host — that `:` is a path separator and
/// scp syntax has no port slot (ported SSH uses `ssh://`), and ssh remotes never reach
/// the https-gated credential paths anyway.
///
/// A real port is returned as written, no `:443` special-casing: measured against git
/// 2.51 (`git credential fill`, isolated config), a `host:port` key matches a ported
/// request, git normalizes the DEFAULT port both directions, and a portless key does NOT
/// match a `:8443` request — so the authority is the only key that always matches.
///
/// A bracketed IPv6 literal yields `[addr]` or `[addr]:port`, git's own spelling for
/// those requests (same measurement). After `]`, only the `:`-led port slot may follow;
/// any other remainder is no authority, in either regime. A scheme URL carries a real
/// port and drops a non-port to the bare host (same posture as the unbracketed arm);
/// in scp form the `:` after `]` opens the path, so the bare host comes back. An
/// unterminated `[` or an empty `[]` is no host.
pub(crate) fn remote_authority(url: &str) -> Option<String> {
    let (had_scheme, authority, _) = split_remote_url(url);
    if authority.starts_with('[') {
        let (host, after) = bracketed_split(authority)?;
        let host = host.to_ascii_lowercase();
        // Either regime: a remainder that isn't the `:`-led port slot is no authority.
        if !after.is_empty() && !after.starts_with(':') {
            return None;
        }
        // scp `git@[addr]:path` has no port slot — that `:` is the path separator.
        if !had_scheme || after.is_empty() {
            return Some(host);
        }
        let after = after.strip_prefix(':')?;
        // Same posture as the non-bracketed arm below: only a real port is carried.
        return Some(if is_port(after) {
            format!("{host}:{after}")
        } else {
            host
        });
    }
    let (host, port) = match authority.split_once(':') {
        // Only a real 1-5 digit port is carried. Anything else — an empty port, a mangled
        // IPv6 fragment, or a crafted `443.helper=!cmd #` — falls back to the bare host:
        // this string is interpolated into a `-c credential.https://…` key, and git splits
        // a `-c` at its FIRST `=`, so a non-numeric port smuggles an attacker-chosen
        // `!`-shell helper onto a key that still matches the real host.
        Some((h, p)) if is_port(p) => (h, Some(p)),
        Some((h, _)) => (h, None),
        None => (authority, None),
    };
    if host.is_empty() {
        return None;
    }
    let host = host.to_ascii_lowercase();
    Some(match port {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

/// The `owner/name` (or `group/subgroup/name`) path of a remote URL — the part
/// after the host, with any `.git` suffix and surrounding slashes trimmed.
/// Complements [`remote_host`]; `None` when there's no path. Handles both
/// `https://host[:port]/path` and scp-style `git@host:path`: with a scheme a `:`
/// is a port (path starts after the next `/`), without one it's the scp path
/// separator — counted past a bracketed IPv6 literal, whose own `:`s would otherwise
/// cut the host short. Used to address a repo on a provider's API (e.g. a GitLab
/// project).
///
/// For http/https/ftp/ftps (curl transports), a `?` or `#` before the first `/`
/// after `://` means no path, even when the authority exists. Other schemes end
/// the authority only at `/`.
///
/// Gated on [`remote_authority`]: a URL it refuses has no path either, so the pair
/// can't diverge — [`fork_url_from_origin`] splices from this path alone, and a
/// divergence would build a fork URL on a malformed origin.
pub(crate) fn remote_path(url: &str) -> Option<String> {
    remote_authority(url)?;
    let (_, _, path) = split_remote_url(url);
    let path = path?;
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!path.is_empty()).then(|| path.to_string())
}

/// A remote's web (browser) URL — `{scheme}://{authority}/{path}`. `None` when the
/// remote has no parseable host+path.
///
/// The scheme is preserved for an explicit `http://` origin — a self-managed
/// instance without TLS termination (the plain-HTTP Gitea case
/// [[push-failure-classification-task]] already handles) serves its web UI over
/// `http`, and forcing `https` would point the browser at a listener that never
/// answers there. Every other form — `https://`, any non-http(s) scheme, and
/// scp-style `git@host:path` (no scheme to read at all) — defaults to `https`: a
/// non-http(s) transport (`ssh://`, `git://`, `git+ssh://`, …) carries no
/// information about the web UI's scheme, so `https` is the reasonable
/// assumption, and matches what `https://` origins already say.
///
/// A non-http(s) scheme also carries its OWN transport port — a self-managed host
/// commonly exposes git-over-SSH on a non-default port (2222 is the standard
/// workaround when the host OS already owns 22) or git-daemon on 9418, while the
/// web UI stays on 443, so that port is dropped rather than reused as a bogus web
/// port ([`remote_host`], bare). The `http`/`https` schemes are the ONLY ones whose
/// port IS the web port: a self-managed instance conventionally serves
/// git-over-http(s) and the web UI on the SAME port ([`remote_authority`], kept).
/// scp-style `git@host:path` structurally carries no port to begin with, so which
/// branch it takes doesn't matter.
///
/// The authority is gated through [`is_safe_authority`]: unlike [`remote_path`]'s
/// callers (git argv, API path segments the CLI itself validates), this string is
/// handed to the OS URL opener, and neither `remote_host` nor `remote_authority`
/// charset-checks the host — only a malformed port falls back to the bare host. A
/// crafted origin (`https://evil.com;rm -rf /path`) would otherwise reach the opener
/// verbatim.
pub(crate) fn web_repo_url(remote_url: &str) -> Option<String> {
    let trimmed = remote_url.trim_start();
    let is_plain_http = trimmed
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("http://"));
    let is_https = trimmed
        .get(..8)
        .is_some_and(|s| s.eq_ignore_ascii_case("https://"));
    let has_non_web_scheme = !is_plain_http && !is_https && trimmed.contains("://");
    let scheme = if is_plain_http { "http" } else { "https" };
    let authority = if has_non_web_scheme {
        remote_host(remote_url)
    } else {
        remote_authority(remote_url)
    }
    .filter(|a| is_safe_authority(a))?;
    // Bare, either one would end the path in a browser and cut off a page added after it.
    let path = remote_path(remote_url)?
        .replace('?', "%3F")
        .replace('#', "%23");
    Some(format!("{scheme}://{authority}/{path}"))
}

/// A remote's WEB authority — `host[:port]` as the provider's own web URL would
/// spell it, lowercased, or `None` when there's no parseable host. The axis that
/// distinguishes two instances sharing a hostname on different ports, which
/// [`remote_host`] cannot see (it strips every port) and [`remote_authority`]
/// over-reports (it keeps `:443`, deliberately, for credential keys).
///
/// The port rules follow the scheme, matching [`web_repo_url`]'s reasoning:
///  - `https://` — `:443` elided, any other port kept.
///  - `http://` — `:80` elided, any other port kept.
///  - scp-style `git@host:path` — carries no port at all; that `:` opens the path.
///  - ANY other scheme (`ssh://`, `git://`, …) — the port is DROPPED, not kept: it
///    is a transport port, never the web port. A self-managed host commonly serves
///    git-over-SSH on 2222 while its web UI stays on 443, so carrying `:2222` here
///    would make that checkout fail to match its own instance's items.
///
/// The elision is what keeps this comparable with the FRONTEND's spelling: the
/// item side parses a provider web URL with the browser's `URL`, whose `host`
/// natively elides a scheme-default port (measured: `https://h:443/x` → `h`,
/// `https://h:8443/x` → `h:8443`). An un-elided `:443` here would mismatch every
/// default-port item.
pub(crate) fn web_authority(url: &str) -> Option<String> {
    let trimmed = url.trim_start();
    let is_plain_http = trimmed
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("http://"));
    let is_https = trimmed
        .get(..8)
        .is_some_and(|s| s.eq_ignore_ascii_case("https://"));
    // A non-web scheme's port belongs to its transport, so only the host survives.
    if !is_plain_http && !is_https && trimmed.contains("://") {
        return remote_host(url);
    }
    let authority = remote_authority(url)?;
    let default_port = if is_plain_http { ":80" } else { ":443" };
    Some(
        authority
            .strip_suffix(default_port)
            .map(str::to_string)
            .unwrap_or(authority),
    )
}

/// Percent-encode a value for an API query string (RFC-3986 unreserved kept,
/// everything else encoded) — an unencoded `&`/`#`/`?`/`=`/`%`/space corrupts the
/// query. Shared by the GitLab (`glab api`) and Bitbucket (HTTP) providers, which
/// interpolate untrusted branch names and search terms.
pub(crate) fn encode_query_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Whether git's `quote_c_style` quotes a name holding this byte under
/// `core.quotePath=true`: control bytes, `"`, `\`, DEL and all non-ASCII. Space never does.
fn c_quote_triggers(b: u8) -> bool {
    b < 0x20 || b == b'"' || b == b'\\' || b >= 0x7f
}

/// The body git writes between the quotes for `path`, or `None` when git writes
/// the name bare. Synthesized diff text must quote exactly as git does: the
/// frontend splitter (src/lib/git/diff-split.ts) decodes these tokens back to
/// section keys, and a raw TAB, CR or LF in a name truncates a key or forges a line.
pub(crate) fn c_quote_body(path: &str) -> Option<String> {
    c_quote_bytes(path, c_quote_triggers)
}

/// [`c_quote_body`] under `core.quotePath=false`, which the git runner sets on every call:
/// what isn't ASCII stays as it is, in quotes too.
pub(crate) fn c_quote_body_raw(path: &str) -> Option<String> {
    c_quote_bytes(path, |b| b.is_ascii() && c_quote_triggers(b))
}

fn c_quote_bytes(path: &str, triggers: fn(u8) -> bool) -> Option<String> {
    if !path.bytes().any(triggers) {
        return None;
    }
    let mut out = Vec::with_capacity(path.len() + 8);
    for b in path.bytes() {
        match b {
            0x07 => out.extend(b"\\a"),
            0x08 => out.extend(b"\\b"),
            b'\t' => out.extend(b"\\t"),
            b'\n' => out.extend(b"\\n"),
            0x0b => out.extend(b"\\v"),
            0x0c => out.extend(b"\\f"),
            b'\r' => out.extend(b"\\r"),
            b'"' => out.extend(b"\\\""),
            b'\\' => out.extend(b"\\\\"),
            b if triggers(b) => out.extend(format!("\\{b:03o}").bytes()),
            b => out.push(b),
        }
    }
    String::from_utf8(out).ok()
}

/// A name as git writes it on a `rename`/`copy from`/`to` line: quoted when
/// [`c_quote_body`] says so, else bare.
pub(crate) fn c_quote_path(path: &str) -> String {
    match c_quote_body(path) {
        Some(body) => format!("\"{body}\""),
        None => path.to_string(),
    }
}

/// A `diff --git`/`---`/`+++` name with its `a/`/`b/` prefix, which git puts
/// INSIDE the quotes (`"b/caf\303\251.txt"`). Each side quotes independently,
/// and a side quotes exactly when its [`c_quote_path`] rename line does.
pub(crate) fn c_quote_label(prefix: &str, path: &str) -> String {
    match c_quote_body(path) {
        Some(body) => format!("\"{prefix}{body}\""),
        None => format!("{prefix}{path}"),
    }
}

/// Whether a single repo/owner path *segment* is safe to interpolate into a CLI
/// arg or URL path. The character set is alphanumerics, dots, underscores, and
/// hyphens; the FIRST char may be an alphanumeric, a dot, or an underscore (so
/// legitimate config repos like `.github` / `.gitlab` and `_name` are allowed),
/// but NEVER a hyphen — a `-`-leading value would be read as a flag by gh/glab.
/// The two pure-traversal segments `.` and `..` are rejected outright, as is the
/// empty string. A `/` never appears in a segment (the caller splits on it).
fn is_valid_path_segment(seg: &str) -> bool {
    if seg.is_empty() || seg == "." || seg == ".." {
        return false;
    }
    let mut chars = seg.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() || c == '.' || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

/// Validate a repository `name` against the safe grammar, returning it on success
/// or an [`AppError::InvalidArgument`] otherwise. A name is a single segment (no
/// slashes) — used before interpolating into a `gh`/`glab` arg or an API URL path.
pub(crate) fn validate_repo_name(name: &str) -> AppResult<()> {
    if is_valid_path_segment(name) {
        Ok(())
    } else {
        Err(AppError::InvalidArgument(format!(
            "invalid repository name: {name}"
        )))
    }
}

/// Validate an `owner` against the safe grammar. A GitHub/Bitbucket owner is a
/// single segment; a GitLab owner may be a nested group path (`group/subgroup`),
/// so each `/`-separated segment is validated independently. An empty owner or any
/// segment that fails the grammar is rejected.
pub(crate) fn validate_owner(owner: &str) -> AppResult<()> {
    if !owner.is_empty() && owner.split('/').all(is_valid_path_segment) {
        Ok(())
    } else {
        Err(AppError::InvalidArgument(format!("invalid owner: {owner}")))
    }
}

/// Max README size returned to the frontend (~300 KB); larger bodies are
/// truncated on a char boundary by [`cap_readme`].
const README_CAP: usize = 300 * 1024;

/// README filenames each provider probes in order; the first that exists wins.
/// (GitHub is absent — its API serves the README from a dedicated endpoint.)
pub(crate) const README_CANDIDATES: &[&str] = &["README.md", "readme.md", "README.rst", "README"];

/// Fork-readiness poll cadence, shared by all three providers' `poll_fork_ready`:
/// a fork is freshly created and may not be gettable/populated yet, so each polls
/// its own readiness signal on this bound and reports `false` (never an error) when
/// it expires.
pub(crate) const FORK_POLL_ATTEMPTS: u32 = 5;
/// Delay between fork-readiness attempts (skipped before the first).
pub(crate) const FORK_POLL_DELAY: std::time::Duration = std::time::Duration::from_secs(2);

/// How many forks the Insights fork-activity card lists. Shared by all three
/// providers so the card's length is provider-independent: GitLab and Bitbucket ask
/// their server for exactly this many, GitHub ranks a larger page down to it (its
/// `/forks` endpoint can't sort by push date).
pub(crate) const FORK_LIST_CAP: usize = 10;

/// `text` without ANSI CSI escapes (ESC `[` … final byte 0x40–0x7E). An ESC that
/// opens no sequence is dropped on its own, and a sequence that breaks off takes only
/// its own bytes with it.
pub(crate) fn strip_ansi_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                while it.next_if(|n| ('0'..='?').contains(n)).is_some() {}
                while it.next_if(|n| (' '..='/').contains(n)).is_some() {}
                it.next_if(|n| ('@'..='~').contains(n));
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Cap a README body at [`README_CAP`] bytes, truncating on a UTF-8 `char`
/// boundary (never mid code-point).
pub(crate) fn cap_readme(body: &str) -> String {
    if body.len() <= README_CAP {
        return body.to_string();
    }
    let mut end = README_CAP;
    while end > 0 && !body.is_char_boundary(end) {
        end -= 1;
    }
    body[..end].to_string()
}

/// What a forge write that timed out may already have done. Each `&'static str` noun
/// names the item the user is told to check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LandedWrite {
    /// A create.
    Created(&'static str),
    /// A pull or merge request create, whose head branch was pushed before the write.
    CreatedAfterPush(&'static str),
    /// A conversation comment.
    Posted,
    /// An edit to an existing item.
    Saved(&'static str),
    /// Any other write, or one whose helper has no noun for it.
    Changed,
}

/// Line 1 of every may-have-landed sentence, never starting with `Timeout`'s lead (the
/// frontend's `mayHaveLanded` keys on that). scripts/attached-failure-leads.test.mjs reads
/// these literals; keep them plain `format!` strings.
fn landed_lead(host: &str, write: LandedWrite) -> String {
    match write {
        LandedWrite::Created(noun) => format!(
            "{host} didn't answer in time, so the {noun} may still have been created. Check for it before trying again."
        ),
        LandedWrite::CreatedAfterPush(noun) => format!(
            "{host} didn't answer in time. The branch was pushed, and the {noun} may still have been created. Check for it before trying again."
        ),
        LandedWrite::Posted => format!(
            "{host} didn't answer in time, so your comment may still have been posted. Check the conversation before posting again."
        ),
        LandedWrite::Saved(noun) => format!(
            "{host} didn't answer in time, so your changes may still have been saved. Check the {noun} before saving again."
        ),
        LandedWrite::Changed => format!(
            "{host} didn't answer in time, so your change may still have gone through. Check before trying again."
        ),
    }
}

/// A CLI write that timed out: the landed lead, then the CLI timeout on line 2.
pub(crate) fn write_timed_out(host: &str, write: LandedWrite, seconds: u64) -> AppError {
    let lead = landed_lead(host, write);
    AppError::WriteTimedOut(format!("{lead}\n{host} CLI timed out after {seconds}s."))
}

/// An HTTP write that was sent and not answered in time: the landed lead, then the
/// transport's own text.
pub(crate) fn request_timed_out(host: &str, write: LandedWrite, detail: &str) -> AppError {
    let lead = landed_lead(host, write);
    AppError::WriteTimedOut(format!("{lead}\n{detail}"))
}

/// A write's Err with a timeout turned into `write_timed_out`'s. A `WriteTimedOut` a
/// helper already built is re-led with this caller's sentence (line 2 kept), except
/// under `Changed`, which never replaces a lead; anything else is unchanged.
pub(crate) fn timed_out_write(e: AppError, host: &str, write: LandedWrite) -> AppError {
    match e {
        AppError::Timeout(seconds) => write_timed_out(host, write, seconds),
        AppError::WriteTimedOut(message) if write != LandedWrite::Changed => {
            let lead = landed_lead(host, write);
            AppError::WriteTimedOut(match message.split_once('\n') {
                Some((_, rest)) => format!("{lead}\n{rest}"),
                None => lead,
            })
        }
        other => other,
    }
}

/// An error's text for a sentence that wraps it: an `InvalidArgument`'s own message
/// (its Display lead `invalid argument: ` would read as a second headline), else Display.
pub(crate) fn error_detail(e: AppError) -> String {
    match e {
        AppError::InvalidArgument(m) => m,
        other => other.to_string(),
    }
}

/// The text after `{host}` in the unread-reply sentence: every builder of it fills this
/// one copy, so the frontend's `mayHaveLanded` match can't drift from any of them.
const UNREAD_REPLY_LEAD: &str = " accepted the request but its reply couldn't be read, so the ";

/// A create the forge accepted whose reply is neither empty nor JSON, so the item may
/// exist. It shares the forge's own kind, so the label is that forge's; the frontend's
/// `mayHaveLanded` keys on the text after `{host}`, and
/// scripts/attached-failure-leads.test.mjs reads these literals.
pub(crate) fn created_reply_unreadable(
    provider: Provider,
    noun: &str,
    after_push: bool,
) -> AppError {
    let host = match provider {
        Provider::GitHub => "GitHub",
        Provider::GitLab => "GitLab",
        Provider::Bitbucket => "Bitbucket",
    };
    let pushed = if after_push {
        "The branch was pushed. "
    } else {
        ""
    };
    let message = format!("{pushed}{host}{UNREAD_REPLY_LEAD}{noun} may already exist. Check before creating it again.");
    match provider {
        Provider::GitHub => AppError::Gh(message),
        Provider::GitLab => AppError::Glab(message),
        Provider::Bitbucket => AppError::Bitbucket(message),
    }
}

/// `created_reply_unreadable`'s sentence for a Jira create, under kind `jira`; Jira is no
/// `Provider`, and nothing is pushed before a Jira create.
pub(crate) fn jira_reply_unreadable(noun: &str) -> AppError {
    AppError::Jira(format!(
        "Jira{UNREAD_REPLY_LEAD}{noun} may already exist. Check before creating it again."
    ))
}

/// An edit `host` accepted whose reply couldn't be read, so the change may be saved, under
/// `wrap`'s kind (Jira is no `Provider`). The frontend's `mayHaveLanded` keys on the text
/// after `{host}`, and scripts/attached-failure-leads.test.mjs reads this literal.
pub(crate) fn saved_reply_unreadable(host: &str, wrap: fn(String) -> AppError) -> AppError {
    wrap(format!(
        "{host}{UNREAD_REPLY_LEAD}change may already be saved. Check before trying again."
    ))
}

/// An accepted create's reply: empty or whitespace is `Null` (created, fields unknown),
/// any JSON value is itself, and anything else is `created_reply_unreadable`'s error.
pub(crate) fn created_reply(
    reply: &str,
    provider: Provider,
    noun: &str,
    after_push: bool,
) -> AppResult<serde_json::Value> {
    if reply.trim().is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str::<serde_json::Value>(reply)
        .map_err(|_| created_reply_unreadable(provider, noun, after_push))
}

/// An error a wrap sets in parentheses, split so its first line goes inside them and
/// any further lines (a timed-out write's transport line) follow the closing one: line
/// one never ends inside an open parenthesis, and a one-line error reads `({e})`.
pub(crate) fn paren_parts(e: &AppError) -> (String, String) {
    let text = e.to_string();
    match text.split_once('\n') {
        Some((first, rest)) => (first.to_string(), format!("\n{rest}")),
        None => (text, String::new()),
    }
}

/// A timed-out write's technical cause (the first non-empty line after its hedge line,
/// trimmed: the CLI or transport text, never a paragraph appended after it), for a wrap
/// that says the hedge in its own words; None for any other error or for one with nothing
/// after its hedge.
pub(crate) fn timed_out_cause(e: &AppError) -> Option<&str> {
    match e {
        AppError::WriteTimedOut(message) => message
            .lines()
            .skip(1)
            .map(str::trim)
            .find(|line| !line.is_empty()),
        _ => None,
    }
}

/// Drive a set of futures CONCURRENTLY and collect their results in input order — a
/// tiny local `join_all` so we don't pull in the `futures` crate. All futures share
/// this task (no spawn), so they may borrow non-`'static` data; each poll advances
/// every not-yet-ready future. Shared by the forge providers (GitLab health probes,
/// Bitbucket per-workspace search).
pub(crate) async fn futures_join_all<F, T>(futures: impl IntoIterator<Item = F>) -> Vec<T>
where
    F: std::future::Future<Output = T>,
{
    use std::future::poll_fn;
    use std::pin::Pin;
    use std::task::Poll;

    let mut pinned: Vec<Pin<Box<F>>> = futures.into_iter().map(Box::pin).collect();
    let mut results: Vec<Option<T>> = (0..pinned.len()).map(|_| None).collect();

    poll_fn(|cx| {
        let mut all_done = true;
        for (i, fut) in pinned.iter_mut().enumerate() {
            if results[i].is_none() {
                match fut.as_mut().poll(cx) {
                    Poll::Ready(v) => results[i] = Some(v),
                    Poll::Pending => all_done = false,
                }
            }
        }
        if all_done {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;

    results
        .into_iter()
        .map(|r| r.expect("all futures ready"))
        .collect()
}

/// Route a remote host to a non-GitHub provider only when it's unmistakably
/// GitLab.com or Bitbucket Cloud. github.com, Enterprise, and unknown hosts return
/// `None` so `gh`'s own (Enterprise-aware) detection stays authoritative.
/// Self-managed GitLab is indistinguishable from GHE by host alone and is resolved
/// in [`detect_non_github`] via glab's signed-in host list.
pub(crate) fn provider_for_host(host: &str) -> Option<Provider> {
    match host {
        "gitlab.com" => Some(Provider::GitLab),
        "bitbucket.org" => Some(Provider::Bitbucket),
        _ => None,
    }
}

/// Detect a non-GitHub provider from `origin`, with its host. Canonical hosts match
/// directly; any other host glab is signed in to is self-managed GitLab (glab carries
/// per-host auth, so downstream `glab` calls just work there). Any failure — no
/// remote, git error, unparseable URL, unknown host — returns `None` so GitHub stays
/// the resilient default and `gh` decides readiness.
pub(crate) async fn detect_non_github(repo_path: &str) -> Option<(Provider, String)> {
    let url = crate::git::remote::git_remote_url(repo_path.to_string(), "origin".to_string())
        .await
        .ok()?;
    let host = remote_host(&url)?;
    if let Some(p) = provider_for_host(&host) {
        return Some((p, host));
    }
    // Skip the config read for the overwhelmingly common case.
    if host == "github.com" {
        return None;
    }
    if glab::known_hosts().await.contains(&host) {
        return Some((Provider::GitLab, host));
    }
    None
}

/// The one-shot `-c credential.https://<authority>.helper` entries authenticating a
/// network op on `remote`, resolved to the provider CLI's ABSOLUTE path. The
/// provider comes from the REQUESTED remote's own host, so a cross-forge
/// origin/upstream pair each gets the right CLI's helper.
///
/// The injection is a `[reset, helper]` PAIR (blank reset entry, then the CLI
/// helper — what `gh auth setup-git` writes): git stops at the first helper that
/// returns a complete credential, so an ambient osxkeychain/GCM entry holding a
/// stale-but-valid credential would otherwise shadow the CLI and act as the wrong
/// identity. The gates prove a credential EXISTS, not that it WORKS, so
/// [`crate::git::remote::run_git_mutating_with_creds`] retries once with ambient
/// auth on an auth-class failure. The CLONE path (`repo.rs` `extra_config`)
/// deliberately stays strict-injection with no fallback.
///
/// Empty (→ git's ambient behavior) for SSH remotes, a missing remote, and an absent
/// or unauthenticated provider CLI — fail-open, so a GCM user's fetches keep working.
/// An UNKNOWN HTTPS host takes the GitHub-default route, whose gh gate injects the
/// pair only when gh holds a token for that host — that is what makes a signed-in
/// GitHub Enterprise host work, and yields nothing otherwise.
///
/// Bitbucket has no CLI: it SEEDS git's credential store with the
/// `x-bitbucket-api-token-auth` sentinel ([`bitbucket::seed_git_credential`]) and,
/// on a successful seed only, returns [`bitbucket::bitbucket_credential_entries`]
/// (interactive-helper suppression + a transient `insteadOf` rewrite for `user@`
/// remotes).
pub async fn credential_config_for_remote(repo_path: &str, remote: &str) -> AppResult<Vec<String>> {
    let url =
        match crate::git::remote::git_remote_url(repo_path.to_string(), remote.to_string()).await {
            Ok(u) => u,
            Err(_) => return Ok(Vec::new()),
        };
    if !is_https_remote(&url) {
        return Ok(Vec::new()); // SSH → keys, not helpers
    }
    let Some(host) = remote_host(&url) else {
        return Ok(Vec::new());
    };
    // Classify by the REQUESTED remote's own host (mirrors `detect_non_github`);
    // only an unrecognized host pays for the glab-known-hosts config read.
    let provider = if host == "github.com" || provider_for_host(&host).is_some() {
        provider_for_remote_host(&host, &[])
    } else {
        // Any other host glab is signed in to is self-managed GitLab — mirrors detect_non_github.
        provider_for_remote_host(&host, &glab::known_hosts().await)
    };
    // Fail open when the CLI can't be resolved — ambient auth (e.g. GCM) must keep working.
    match provider {
        Some(Provider::GitLab) => Ok(gitlab::clone_credential_config(&url)
            .await
            .unwrap_or_default()),
        Some(Provider::Bitbucket) => {
            if bitbucket::seed_git_credential().await {
                Ok(bitbucket::bitbucket_credential_entries(&url))
            } else {
                Ok(Vec::new())
            }
        }
        _ => Ok(github::clone_credential_config(&url)
            .await
            .unwrap_or_default()),
    }
}

/// The provider a host maps to — like [`detect_non_github`] but for an arbitrary
/// remote's host. Canonical hosts match directly; any OTHER host in `glab_hosts` is
/// self-managed GitLab; github.com / GHE / unknown → `None` (gh-default routing).
/// Pure/sync for unit tests — the caller supplies `glab_hosts`.
fn provider_for_remote_host(host: &str, glab_hosts: &[String]) -> Option<Provider> {
    if let Some(p) = provider_for_host(host) {
        return Some(p);
    }
    if host != "github.com" && glab_hosts.iter().any(|h| h == host) {
        return Some(Provider::GitLab);
    }
    None
}

/// True when a remote URL uses HTTPS (credential helpers apply). SSH forms
/// (`git@host:…`, `ssh://…`) and others return false — as does plain `http://`,
/// since the helper entry we format keys on `credential.https://…` and would
/// never match an http remote anyway. The scheme is matched case-insensitively —
/// schemes are case-insensitive per RFC 3986, and a `HTTPS://` remote that read as
/// non-https would silently skip the helper injection.
fn is_https_remote(url: &str) -> bool {
    url.trim()
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
}

/// The provider tag the frontend keys labels on (`"github"`/`"gitlab"`/
/// `"bitbucket"`), or `None` for unrecognized hosts (the UI treats those as GitHub,
/// matching the routing above). `glab_hosts` is passed in so batch callers read the
/// config once.
pub(crate) fn provider_tag_for_host(host: &str, glab_hosts: &[String]) -> Option<&'static str> {
    match provider_for_host(host) {
        Some(Provider::GitLab) => Some("gitlab"),
        Some(Provider::Bitbucket) => Some("bitbucket"),
        Some(Provider::GitHub) | None => {
            if host == "github.com" {
                Some("github")
            } else if glab_hosts.iter().any(|h| h == host) {
                Some("gitlab")
            } else {
                None
            }
        }
    }
}

/// Resolve a repo's hosted-integration status behind the provider abstraction.
pub async fn resolve_status(repo_path: &str) -> AppResult<ForgeStatus> {
    if let Some((provider, host)) = detect_non_github(repo_path).await {
        return match provider {
            // GitLab probes glab install/auth; Bitbucket probes the keyring token
            // + `/user`. Unbuilt panels degrade via the `implemented` flags.
            Provider::GitLab => GitLabForge::new(host).status(repo_path).await,
            Provider::Bitbucket => BitbucketForge::new(host).status(repo_path).await,
            Provider::GitHub => GitHubForge.status(repo_path).await,
        };
    }
    GitHubForge.status(repo_path).await
}

/// Provider-neutral hosted-integration status for a repo. The frontend gates hosted
/// features on this (and its `capabilities`) instead of a GitHub-only readiness check.
#[tauri::command]
pub async fn forge_status(repo_path: String) -> AppResult<ForgeStatus> {
    resolve_status(&repo_path).await
}

// ── Bitbucket account (Settings → Accounts) ───────────────────────────────────
// Bitbucket Cloud has no CLI to carry credentials, so its token is managed here.
// It lives in the OS keyring and is NEVER returned to the frontend.

/// Connect a Bitbucket account: validate the Atlassian email + API token against
/// `GET /2.0/user` BEFORE persisting (nothing is stored if validation fails), then
/// keep email/token/username in the keyring. Returns the account info sans token.
#[tauri::command]
pub async fn forge_bb_set_account(
    email: String,
    token: String,
) -> AppResult<bitbucket::BbAccountInfo> {
    bitbucket::set_account(&email, &token).await
}

/// Disconnect the Bitbucket account (delete all stored entries; a missing entry is
/// tolerated).
#[tauri::command]
pub async fn forge_bb_clear_account() -> AppResult<()> {
    bitbucket::clear_account().await
}

/// The stored Bitbucket account, if any — a keyring existence read only (no
/// network). `None` when no token is stored.
#[tauri::command]
pub async fn forge_bb_account() -> AppResult<Option<bitbucket::BbAccountInfo>> {
    bitbucket::account().await
}

/// One Bitbucket pipeline step's log, by its `log_ref` (`"{pipeline_uuid}/{step_uuid}"`
/// with RAW braced UUIDs — the value a `RunJob.logRef` carries). Bitbucket steps have
/// no numeric id, so this is the step-log path (the numeric `forge_ci_job_logs` arm
/// errors for Bitbucket).
#[tauri::command]
pub async fn forge_bb_step_logs(repo_path: String, log_ref: String) -> AppResult<String> {
    bitbucket::step_logs(&repo_path, &log_ref).await
}

// ── Jira (linked issue provider) ───────────────────────────────────────────────
// Jira is a per-repo LINKED issue provider, orthogonal to the git-host detection
// every `forge_issue_*` command dispatches on: no repo has a Jira remote, so Jira is
// never detected — it's configured. The frontend stores the per-repo
// `{site, projectKey}` link and passes site/project_key in, keeping Rust stateless
// about linkage.

/// Connect a Jira account for a site: normalize + validate the site, validate the
/// (site, email, token) triple via `GET /rest/api/3/myself` BEFORE persisting (nothing
/// stored on failure), then keep email/token in the keyring under `forge/<site>/*`.
/// Returns the account info; the token is never returned.
#[tauri::command]
pub async fn jira_set_account(
    site: String,
    email: String,
    token: String,
) -> AppResult<jira::JiraAccountInfo> {
    jira::set_account(&site, &email, &token).await
}

/// Connect a Jira account for a site by REUSING the stored Bitbucket credentials
/// (Bitbucket Cloud shares the Atlassian API-token mechanism). Runs Rust-side because
/// tokens never cross IPC — the frontend can't read the Bitbucket token to pass it to
/// `jira_set_account`. Validates via `/myself` before persisting under the site host;
/// a 403 gets reuse-specific copy pointing at manual entry. The token is never returned.
#[tauri::command]
pub async fn jira_set_account_from_bitbucket(site: String) -> AppResult<jira::JiraAccountInfo> {
    jira::set_account_from_bitbucket(&site).await
}

/// The stored Jira account for a site (email only) — a keyring existence read (no
/// network). `None` when no token is stored.
#[tauri::command]
pub async fn jira_account(site: String) -> AppResult<Option<jira::JiraStoredAccount>> {
    jira::account(&site).await
}

/// Disconnect the Jira account for a site (delete both keyring entries; a missing entry
/// is tolerated).
#[tauri::command]
pub async fn jira_clear_account(site: String) -> AppResult<()> {
    jira::clear_account(&site).await
}

/// Validate the stored Jira creds for a site by probing `/myself` — distinct errors for
/// no-creds-stored / 401 / 403.
#[tauri::command]
pub async fn jira_validate(site: String) -> AppResult<jira::JiraAccountInfo> {
    jira::validate(&site).await
}

/// Search a site's Jira projects for the link picker (`GET
/// /rest/api/3/project/search`, single page).
#[tauri::command]
pub async fn jira_project_search(site: String, query: String) -> AppResult<Vec<jira::JiraProject>> {
    jira::project_search(&site, &query).await
}

/// A linked Jira project's issues. `state` ∈ `"open"` | `"closed"` | `"all"` (mapped
/// through `statusCategory`). One page of `POST /rest/api/3/search/jql`.
#[tauri::command]
pub async fn jira_issue_list(
    site: String,
    project_key: String,
    state: String,
) -> AppResult<Vec<jira::JiraIssueInfo>> {
    jira::issue_list(&site, &project_key, &state).await
}

/// Full details for one Jira issue's read view (ADF description + comments converted to
/// markdown).
#[tauri::command]
pub async fn jira_issue_view(site: String, key: String) -> AppResult<jira::JiraIssueDetails> {
    jira::issue_view(&site, &key).await
}

// ── Jira writes ────────────────────────────────────────────────────────────────

/// Add a comment to a Jira issue. `body_md` is markdown (converted to ADF Rust-side); a
/// whitespace-only body is rejected before any network call. Returns the created comment.
#[tauri::command]
pub async fn jira_issue_comment(
    site: String,
    key: String,
    body_md: String,
) -> AppResult<jira::JiraComment> {
    jira::issue_comment(&site, &key, &body_md).await
}

/// Close or reopen a Jira issue via its workflow. `direction` ∈ `"close"` | `"reopen"`.
/// Returns the issue's fresh status after the transition. Transition ids are per-project
/// workflow and are never hardcoded.
#[tauri::command]
pub async fn jira_issue_transition(
    site: String,
    key: String,
    direction: String,
) -> AppResult<jira::JiraTransitionResult> {
    jira::issue_transition(&site, &key, &direction).await
}

/// The full list of workflow transitions available for a Jira issue right now, for the
/// status picker (`GET /issue/<key>/transitions`, server order).
#[tauri::command]
pub async fn jira_issue_transitions(
    site: String,
    key: String,
) -> AppResult<Vec<jira::JiraTransitionOption>> {
    jira::issue_transitions(&site, &key).await
}

/// Execute a specific workflow transition on a Jira issue by its id (from
/// `jira_issue_transitions`). Returns the issue's fresh status after the transition.
#[tauri::command]
pub async fn jira_issue_transition_to(
    site: String,
    key: String,
    transition_id: String,
) -> AppResult<jira::JiraTransitionResult> {
    jira::issue_transition_to(&site, &key, &transition_id).await
}

/// Create a Jira issue. Needs `project_key`, `issue_type_id`, and a non-empty `summary`;
/// `description_md` (markdown → ADF) is optional. Returns the new issue's key + URL.
#[tauri::command]
pub async fn jira_issue_create(
    site: String,
    project_key: String,
    issue_type_id: String,
    summary: String,
    description_md: Option<String>,
) -> AppResult<jira::JiraCreatedIssue> {
    jira::issue_create(
        &site,
        &project_key,
        &issue_type_id,
        &summary,
        description_md.as_deref(),
    )
    .await
}

/// The available issue types for a project's create form (per-project `createmeta`
/// sub-endpoint). Returns all types including subtasks; the frontend filters.
#[tauri::command]
pub async fn jira_issue_types(
    site: String,
    project_key: String,
) -> AppResult<Vec<jira::JiraIssueType>> {
    jira::issue_types(&site, &project_key).await
}

/// Assign (or unassign) a Jira issue. `account_id = Some(id)` assigns; `None` unassigns.
#[tauri::command]
pub async fn jira_issue_assign(
    site: String,
    key: String,
    account_id: Option<String>,
) -> AppResult<()> {
    jira::issue_assign(&site, &key, account_id.as_deref()).await
}

/// Search users assignable to a Jira issue, for the assignee picker
/// (`GET /user/assignable/search`).
#[tauri::command]
pub async fn jira_user_search(
    site: String,
    key: String,
    query: String,
) -> AppResult<Vec<model::ForgeUserRef>> {
    jira::user_search(&site, &key, &query).await
}

/// The caller's per-project permissions, gating the Jira write actions
/// (`GET /rest/api/3/mypermissions`).
#[tauri::command]
pub async fn jira_permissions(
    site: String,
    project_key: String,
) -> AppResult<jira::JiraProjectPermissions> {
    jira::permissions(&site, &project_key).await
}

// ── Jira writes: due date / priority / labels / comment edit-delete + pickers ──

/// The site's priorities for the priority picker (`GET /rest/api/3/priority`).
#[tauri::command]
pub async fn jira_priorities(site: String) -> AppResult<Vec<jira::JiraPriority>> {
    jira::priorities(&site).await
}

/// The site's labels for the labels picker (first page of `GET /rest/api/3/label`; the UI
/// filters client-side — no server query param exists).
#[tauri::command]
pub async fn jira_labels(site: String) -> AppResult<Vec<String>> {
    jira::labels(&site).await
}

/// Set (or clear) a Jira issue's due date. `due_date = Some("YYYY-MM-DD")` sets it; `None`
/// clears it. The date grammar is validated before any network call.
#[tauri::command]
pub async fn jira_issue_set_due_date(
    site: String,
    key: String,
    due_date: Option<String>,
) -> AppResult<()> {
    jira::issue_set_due_date(&site, &key, due_date.as_deref()).await
}

/// Set a Jira issue's priority by id (from `jira_priorities`).
#[tauri::command]
pub async fn jira_issue_set_priority(
    site: String,
    key: String,
    priority_id: String,
) -> AppResult<()> {
    jira::issue_set_priority(&site, &key, &priority_id).await
}

/// Replace a Jira issue's labels wholesale. Each label is validated (non-empty, no
/// whitespace) before any network call; an empty vec clears all labels.
#[tauri::command]
pub async fn jira_issue_set_labels(
    site: String,
    key: String,
    labels: Vec<String>,
) -> AppResult<()> {
    jira::issue_set_labels(&site, &key, &labels).await
}

/// Edit one of your own comments on a Jira issue. `body_md` is markdown (converted to ADF);
/// a whitespace-only body and a non-numeric comment id are rejected before any network
/// call. Returns the updated comment.
#[tauri::command]
pub async fn jira_comment_edit(
    site: String,
    key: String,
    comment_id: String,
    body_md: String,
) -> AppResult<jira::JiraComment> {
    jira::comment_edit(&site, &key, &comment_id, &body_md).await
}

/// Delete one of your own comments on a Jira issue.
#[tauri::command]
pub async fn jira_comment_delete(site: String, key: String, comment_id: String) -> AppResult<()> {
    jira::comment_delete(&site, &key, &comment_id).await
}

// ── Jira writes: time tracking (estimates + worklogs) ──

/// Set (or clear) a Jira issue's original estimate. `estimate = Some("2d 4h")` sets it;
/// `None` clears it. The duration grammar is validated before any network call.
#[tauri::command]
pub async fn jira_issue_set_original_estimate(
    site: String,
    key: String,
    estimate: Option<String>,
) -> AppResult<()> {
    jira::issue_set_original_estimate(&site, &key, estimate.as_deref()).await
}

/// Set (or clear) a Jira issue's remaining estimate. `estimate = Some("2d 4h")` sets it;
/// `None` clears it. The duration grammar is validated before any network call.
#[tauri::command]
pub async fn jira_issue_set_remaining_estimate(
    site: String,
    key: String,
    estimate: Option<String>,
) -> AppResult<()> {
    jira::issue_set_remaining_estimate(&site, &key, estimate.as_deref()).await
}

/// Log work on a Jira issue. `time_spent` is a duration (e.g. "2d 4h 30m", validated before
/// any network call); `comment_md` is optional markdown (converted to ADF). Returns the
/// created worklog.
#[tauri::command]
pub async fn jira_worklog_add(
    site: String,
    key: String,
    time_spent: String,
    comment_md: Option<String>,
) -> AppResult<jira::JiraWorklog> {
    jira::worklog_add(&site, &key, &time_spent, comment_md.as_deref()).await
}

/// Edit one of your own worklog entries on a Jira issue. `comment_md = None` preserves the
/// existing note; a note can't be REMOVED via the API (an empty note is rejected). The
/// duration and the worklog id are validated before any network call. Returns the updated
/// worklog.
#[tauri::command]
pub async fn jira_worklog_update(
    site: String,
    key: String,
    worklog_id: String,
    time_spent: String,
    comment_md: Option<String>,
) -> AppResult<jira::JiraWorklog> {
    jira::worklog_update(&site, &key, &worklog_id, &time_spent, comment_md.as_deref()).await
}

/// Delete one of your own worklog entries on a Jira issue.
#[tauri::command]
pub async fn jira_worklog_delete(site: String, key: String, worklog_id: String) -> AppResult<()> {
    jira::worklog_delete(&site, &key, &worklog_id).await
}

/// The signed-in user's repositories on a provider, for the clone browser.
/// Dispatches by provider — GitHub via `gh`, GitLab via `glab`, Bitbucket via
/// direct HTTP. Account-scoped (no repo path), unlike `forge_status`.
#[tauri::command]
pub async fn forge_list_repos(provider: Provider) -> AppResult<ForgeRepoList> {
    match provider {
        Provider::GitHub => github::list_repos().await,
        Provider::GitLab => gitlab::list_repos().await,
        Provider::Bitbucket => bitbucket::list_repos().await,
    }
}

/// The namespaces the signed-in user owns on a provider — the only remote read the
/// Bitbucket Fork gate needs, without the repository list [`forge_list_repos`] fetches
/// to reach it (skipping a repo request per workspace). Each arm derives the set from
/// the same probe as that command's `owned_namespaces`, so independent calls agree
/// whenever their probes do — and a probe failure degrades exactly as it does there
/// (GitHub errors; GitLab, and Bitbucket pages past the first, drop to fail-open).
#[tauri::command]
pub async fn forge_owned_namespaces(provider: Provider) -> AppResult<Vec<String>> {
    match provider {
        Provider::GitHub => github::owned_namespaces().await,
        Provider::GitLab => gitlab::owned_namespaces().await,
        Provider::Bitbucket => bitbucket::owned_namespaces().await,
    }
}

/// Every open pull/merge request and issue involving the signed-in user — the "My
/// work" inbox's cross-repo page read. Account-scoped (no repo path), so it
/// dispatches on an explicit `provider` like the clone browser.
///
/// `repo_paths` serves the Bitbucket arm alone: Bitbucket retired every
/// account-scoped listing, so its inbox has to name the repos to ask. GitHub and
/// GitLab answer for the whole account and ignore it.
/// GitHub PRs found only by reviewed-by join through `forge_my_work_reviews` once the page has returned.
#[tauri::command]
pub async fn forge_my_work(
    provider: Provider,
    repo_paths: Option<Vec<String>>,
) -> AppResult<my_work::MyWorkPage> {
    match provider {
        Provider::GitHub => crate::github::my_work::my_work().await,
        Provider::GitLab => gitlab::gitlab_my_work().await,
        Provider::Bitbucket => bitbucket::bitbucket_my_work(repo_paths.unwrap_or_default()).await,
    }
}

/// Review facts for an already loaded provider page. Bitbucket supplies its review state with its rows.
#[tauri::command]
pub async fn forge_my_work_reviews(
    provider: Provider,
) -> AppResult<Option<my_work::MyWorkReviews>> {
    match provider {
        Provider::GitHub => Ok(Some(my_work::MyWorkReviews::Github(
            Box::pin(crate::github::my_work::my_work_reviews()).await?,
        ))),
        Provider::GitLab => Ok(Some(my_work::MyWorkReviews::Gitlab(
            Box::pin(gitlab::gitlab_my_work_reviews()).await,
        ))),
        Provider::Bitbucket => Ok(None),
    }
}

/// Which providers the "My work" inbox can currently ask — its availability
/// signal, kept out of `Implemented` because those flags are per-repo/per-provider
/// FEATURE support while this is about whether an ACCOUNT is configured at all.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyWorkSources {
    pub github: bool,
    pub gitlab: bool,
    pub bitbucket: bool,
}

/// Probe all three providers' account configuration concurrently. This command
/// never errors: each arm folds its OWN failure to `false`, so a broken probe
/// reads as "not configured" and the inbox simply doesn't offer that source —
/// safer than failing the whole picker over one provider.
///
/// Every arm is LOCAL — a config read, an env read, or a keyring read; no spawn
/// and no network. The results are returned together and the frontend gates its
/// first paint on them, so one slow arm would delay every provider's rows: the
/// GitHub arm reads gh's own config and token variables rather than running
/// `gh auth status`, which validates the token over the network behind a 30s
/// timeout. Each arm therefore answers "an account is configured", not "the
/// credential still works" — the fetch that follows reports a dead credential as
/// the error it is, where a probe that timed out would have silently hidden the
/// source instead.
#[tauri::command]
pub async fn forge_my_work_sources() -> AppResult<MyWorkSources> {
    let (github, gitlab, bitbucket) = tokio::join!(
        crate::github::auth::gh_has_configured_host(),
        // The SAME enumeration the GitLab fetch walks — a probe reading a
        // different set could offer a source that then answers empty.
        async { !glab::account_hosts().await.is_empty() },
        async { http::load_credentials().await.is_ok() },
    );
    Ok(MyWorkSources {
        github,
        gitlab,
        bitbucket,
    })
}

/// The head branch of ONE pull/merge request, plus the repo that branch lives in —
/// what the inbox's open path needs to prefer the worktree already holding that
/// branch. Dispatches on an explicit `provider` (the row carries it) rather than
/// re-detecting from `repo_path`, which the caller has already matched.
///
/// Every arm answers `""` for what its provider can't supply rather than erroring:
/// the caller's question is "which branch, on which repo", and the gate declines
/// on an unknown — a usable answer where a failed call is not.
///
/// `lens` (`origin` by default, or `upstream`) picks the remote whose repository
/// the number belongs to; only GitHub reads it, since only GitHub lands under the
/// Upstream view. Any other lens refuses before dispatch, on every provider.
#[tauri::command]
pub async fn forge_pr_head_ref(
    provider: Provider,
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::PrHeadRef> {
    crate::github::lens_remote(lens.as_deref())?;
    match provider {
        Provider::GitHub => {
            crate::github::pr::gh_pr_head_ref(repo_path, number, lens.as_deref()).await
        }
        Provider::GitLab => gitlab::pr_head_ref(&repo_path, number).await,
        Provider::Bitbucket => bitbucket::pr_head_ref(&repo_path, number).await,
    }
}

// ── Explore: repo search / fork-by-name / star / README / provider features ────
// Account-scoped (no repo path) — Explore browses arbitrary repos across a provider,
// so each command dispatches on an explicit `provider` argument. The frontend
// mirrors these signatures exactly.

/// Search a provider's repositories for the Explore view. `sort` is exactly
/// `"best" | "stars" | "updated"` (anything else → `InvalidArgument`); `page` is
/// 1-based. An empty `query` means the Popular/Discover feed on GitHub and GitLab;
/// Bitbucket rejects it (its search is workspace-scoped and needs a term — the
/// frontend never sends it).
#[tauri::command]
pub async fn forge_search_repos(
    provider: Provider,
    query: String,
    sort: String,
    page: u32,
) -> AppResult<ForgeSearchList> {
    if !matches!(sort.as_str(), "best" | "stars" | "updated") {
        return Err(AppError::InvalidArgument(format!("invalid sort: {sort}")));
    }
    // `page` is 1-based; page 0 is a client bug (every provider would treat it
    // inconsistently — GitHub 422s, GitLab clamps to 1), so reject it explicitly.
    if page == 0 {
        return Err(AppError::InvalidArgument(
            "page is 1-based; page 0 is invalid".into(),
        ));
    }
    match provider {
        Provider::GitHub => github::search_repos(&query, &sort, page).await,
        Provider::GitLab => gitlab::search_repos(&query, &sort, page).await,
        Provider::Bitbucket => {
            if query.trim().is_empty() {
                return Err(AppError::InvalidArgument(
                    "A search term is required on Bitbucket.".into(),
                ));
            }
            bitbucket::search_repos(&query, &sort, page).await
        }
    }
}

/// Fork a repo by its `owner/name` on a provider (Explore's Fork action). Returns
/// the fork's identity plus a best-effort readiness flag.
#[tauri::command]
pub async fn forge_fork_repo(
    provider: Provider,
    owner: String,
    name: String,
) -> AppResult<ForgeForkResult> {
    match provider {
        Provider::GitHub => github::fork_repo(&owner, &name).await,
        Provider::GitLab => gitlab::fork_repo(&owner, &name).await,
        Provider::Bitbucket => bitbucket::fork_repo(&owner, &name).await,
    }
}

/// Star (`star = true`) or unstar a repo by `owner/name`. Bitbucket Cloud has no
/// stars (`repo_star` false), so its arm errors — the frontend never calls it there.
#[tauri::command]
pub async fn forge_star_repo(
    provider: Provider,
    owner: String,
    name: String,
    star: bool,
) -> AppResult<()> {
    match provider {
        Provider::GitHub => github::star_repo(&owner, &name, star).await,
        Provider::GitLab => gitlab::star_repo(&owner, &name, star).await,
        Provider::Bitbucket => bitbucket::star_repo(&owner, &name, star).await,
    }
}

/// Whether the signed-in user has starred `owner/name`. Bitbucket always returns
/// `false` (no stars).
#[tauri::command]
pub async fn forge_starred(provider: Provider, owner: String, name: String) -> AppResult<bool> {
    match provider {
        Provider::GitHub => github::starred(&owner, &name).await,
        Provider::GitLab => gitlab::starred(&owner, &name).await,
        Provider::Bitbucket => bitbucket::starred(&owner, &name).await,
    }
}

/// A repo's raw README markdown for the Explore preview, or `None` when it has none
/// (absence is not an error). `default_branch` scopes GitLab/Bitbucket's file read
/// (GitHub resolves the default branch itself).
#[tauri::command]
pub async fn forge_repo_readme(
    provider: Provider,
    owner: String,
    name: String,
    default_branch: Option<String>,
) -> AppResult<Option<String>> {
    match provider {
        Provider::GitHub => github::repo_readme(&owner, &name).await,
        Provider::GitLab => gitlab::repo_readme(&owner, &name, default_branch.as_deref()).await,
        Provider::Bitbucket => bitbucket::repo_readme(&owner, &name).await,
    }
}

/// A provider's static feature profile (capabilities + implemented) — pure, no I/O.
/// Lets the Explore view gate its controls per provider without a repo in hand.
#[tauri::command]
pub async fn forge_provider_features(provider: Provider) -> AppResult<ProviderFeatures> {
    Ok(ProviderFeatures {
        capabilities: Capabilities::for_provider(provider),
        implemented: Implemented::for_provider(provider),
    })
}

/// The clone address of a repository object, only once the object proves it is the
/// repository asked for: its full name equals `full_name` and its web URL's authority
/// equals `authority`, since a host fallback can answer for a same-slug repository on
/// another instance. The address itself must be an absolute `https://` URL (git honours
/// a URL's transport even after `--`) on that same authority, whose repository path is
/// `full_name`, so an answer can't point the clone at another host or repository.
/// Comparisons ignore ASCII case. `Err` is the reason. Pure.
pub(crate) fn verified_clone_url(
    repo: crate::forge::model::ForgeSearchRepo,
    authority: &str,
    full_name: &str,
) -> Result<String, String> {
    if !repo.full_name.eq_ignore_ascii_case(full_name) {
        return Err(format!(
            "the answer named {} rather than {full_name}",
            repo.full_name
        ));
    }
    let web = repo.web_url.as_deref().and_then(web_authority);
    if !web.is_some_and(|a| a.eq_ignore_ascii_case(authority)) {
        return Err(format!("the answer's web address is not on {authority}"));
    }
    let url = repo.clone_url;
    let https = url
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
    let plain = !url.chars().any(|c| c.is_whitespace() || c.is_control());
    let (_, clone_host, _) = split_remote_url(&url);
    if url.is_empty() {
        return Err("the answer carried no clone address".into());
    }
    if !https || !plain || !is_safe_authority(clone_host) {
        return Err("the answer's clone address is not a valid HTTPS URL".into());
    }
    // A relative URL root (GitLab under `/gitlab`) also lands here: the sentence
    // claims only that the address didn't match, never that it names another repository.
    let elsewhere = || {
        format!(
            "GitDesktop couldn't match the clone address the forge reported to \
             {full_name} on {authority}"
        )
    };
    if !web_authority(&url).is_some_and(|a| a.eq_ignore_ascii_case(authority)) {
        return Err(elsewhere());
    }
    if !remote_path(&url).is_some_and(|p| p.eq_ignore_ascii_case(full_name)) {
        return Err(elsewhere());
    }
    Ok(url)
}

/// The authority a GitHub or GitLab clone answer must carry: `web_authority`, else
/// `host` (Bitbucket verifies against bitbucket.org whatever is passed). Refuses an
/// unsafe host or web authority before anything is dispatched, on every provider.
fn clone_web_authority<'a>(host: &'a str, web_authority: Option<&'a str>) -> AppResult<&'a str> {
    if !is_safe_authority(host) {
        return Err(AppError::InvalidArgument(format!("invalid host: {host}")));
    }
    let authority = web_authority.unwrap_or(host);
    if !is_safe_authority(authority) {
        return Err(AppError::InvalidArgument(format!(
            "invalid web authority: {authority}"
        )));
    }
    Ok(authority)
}

/// The https clone address the forge reports for `full_name`, read from its repository
/// object through the provider's Explore row mapper; an answer without one is an `Err`,
/// never a synthesized URL. `host` routes the read: GitHub takes an item URL's authority
/// and resolves it as every gh call does; GitLab takes the host the caller's own read
/// addressed and refuses one glab cannot address; Bitbucket ignores it. `web_authority`
/// is the item's own authority, which the answer's web and clone URLs must carry (a
/// self-managed GitLab's can include a port its glab key lacks); omitted, `host` stands
/// in. Bitbucket always verifies against bitbucket.org. An unsafe `host` or
/// `web_authority` refuses before any dispatch. A read: no write hedge, no cache.
#[tauri::command]
pub async fn forge_repo_clone_url(
    provider: Provider,
    host: String,
    full_name: String,
    web_authority: Option<String>,
) -> AppResult<String> {
    let authority = clone_web_authority(&host, web_authority.as_deref())?;
    match provider {
        Provider::GitHub => github::repo_clone_url(&host, &full_name, authority).await,
        Provider::GitLab => gitlab::repo_clone_url(&host, &full_name, authority).await,
        Provider::Bitbucket => bitbucket::repo_clone_url(&full_name).await,
    }
}

/// Clone a repo, supplying provider auth that plain `git clone` lacks. A private
/// GitLab repo needs glab's token, injected as a ONE-SHOT `git -c` credential helper
/// (no persistent config, no token in the URL); GitHub gets the same one-shot gh
/// helper. Both fall open to git's ambient auth when their CLI is absent. Returns the
/// path.
#[tauri::command]
pub async fn forge_clone(
    provider: Provider,
    url: String,
    parent_dir: String,
    dir_name: Option<String>,
    recurse_submodules: bool,
) -> AppResult<String> {
    // Bitbucket: on a SUCCESSFUL token seed, clone with the API URL's embedded `user@`
    // stripped — git scopes credential lookup by the URL username, so the bare host is
    // what finds the sentinel-account seed — and interactive helpers suppressed. No
    // stored token → URL and behavior untouched (ambient auth still works).
    let mut clone_url = url;
    // The helper entries key on `credential.https://…`, so a non-https URL can only get
    // inert config — the gate skips that plus the CLI-resolve probes. Both arms fail
    // open: ambient auth or a public repo must still clone when the CLI is absent.
    let https = is_https_remote(&clone_url);
    let extra = match provider {
        Provider::GitLab if https => gitlab::clone_credential_config(&clone_url)
            .await
            .unwrap_or_default(),
        Provider::GitHub if https => github::clone_credential_config(&clone_url)
            .await
            .unwrap_or_default(),
        Provider::GitLab | Provider::GitHub => Vec::new(),
        Provider::Bitbucket => {
            if bitbucket::seed_git_credential().await {
                clone_url = bitbucket::strip_https_userinfo(&clone_url);
                vec![bitbucket::CREDENTIAL_NONINTERACTIVE.to_string()]
            } else {
                Vec::new()
            }
        }
    };
    crate::git::repo::clone_repo_core(
        &clone_url,
        &parent_dir,
        dir_name,
        recurse_submodules,
        &extra,
    )
    .await
}

/// A repo's merge/pull requests, behind the provider abstraction. `state` is `"open"`,
/// `"closed"` (everything not open, merged included), `"merged"` (merged only), or
/// `"unmerged"` (closed without merging); any other value errors.
///
/// `lens` (`None`/`Some("origin")`/`Some("upstream")`) is threaded to the GitHub arm
/// ONLY: it selects whether a fork addresses its own PRs or the parent's. GitLab and
/// Bitbucket deliberately don't receive it (the frontend gates the lens UI to GitHub),
/// so a stray upstream lens there simply reads as origin. This note stands for every
/// `forge_*` PR/issue dispatcher below.
///
/// `filter` narrows the list whole-repo, server-side. Each provider answers it from
/// its own arm — GitHub from a search, GitLab from a fan-out over its single-valued
/// list params. Bitbucket's author axis is NOT wired: its PR rows expose an author
/// display name, which BBQL cannot filter on (`author.display_name` answers HTTP 400
/// "does not support filtering"), and the filterable `author.nickname` is a different
/// field that diverges from it. An empty or absent filter leaves every arm on its
/// legacy read. The `listFilterMine` / `listFilterTeam` [`model::Implemented`] flags
/// are what tell the frontend which filter controls a provider can offer. This note
/// likewise stands for every filtered `forge_*` dispatcher below.
#[tauri::command]
pub async fn forge_pr_list(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<Vec<crate::github::pr::PrInfo>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::list_prs(&repo_path, &state, limit, filter.as_ref()).await
        }
        Some((Provider::Bitbucket, _)) => bitbucket::list_prs(&repo_path, &state, limit).await,
        _ => github::list_prs(&repo_path, &state, limit, lens, filter).await,
    }
}

/// One [`forge_pr_list_page`] answer: the rows plus whether a read horizon cut them.
#[derive(serde::Serialize)]
pub struct PrListPage {
    pub rows: Vec<crate::github::pr::PrInfo>,
    /// True only when a GitLab unfiltered list walk stopped at its row horizon and the
    /// horizon clamped the requested limit, or GitHub's unfiltered "unmerged" walk stopped
    /// at its page cap with a cursor still pending; every other provider and read says
    /// false. It means the walk stopped there, never that older rows were proven to
    /// exist: a leg holding exactly its horizon's rows and nothing older still reports true.
    pub capped: bool,
}

/// [`forge_pr_list`] with the cap flag the list panel needs to tell a horizon-limited
/// page from a complete one. Same arguments, same lens rule (see [`forge_pr_list`]).
#[tauri::command]
pub async fn forge_pr_list_page(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<PrListPage> {
    let (rows, capped) = match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::list_prs_page(&repo_path, &state, limit, filter.as_ref()).await?
        }
        Some((Provider::Bitbucket, _)) => {
            (bitbucket::list_prs(&repo_path, &state, limit).await?, false)
        }
        _ => github::list_prs_page(&repo_path, &state, limit, lens, filter).await?,
    };
    Ok(PrListPage { rows, capped })
}

/// The viewer's own review state for the PRs a [`forge_pr_list`] call with the same
/// arguments would return — the input to the list's "not reviewed / updated since my
/// review / reviewed" grouping. A number ABSENT from the map means NOT reviewed, so
/// the caller subtracts rather than expecting a row per PR.
///
/// Short-circuits to an empty page for any non-open state and for every non-GitHub
/// provider, before any call: a closed PR's review state drives no grouping, and the
/// map rests on GitHub's `reviewed-by:` search qualifier, which has no GitLab or
/// Bitbucket analogue (`reviewGrouping` is false there).
#[tauri::command]
pub async fn forge_pr_review_state(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<crate::github::pr_search::ReviewStatePage> {
    if state != "open" {
        return Ok(crate::github::pr_search::ReviewStatePage::empty());
    }
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab | Provider::Bitbucket, _)) => {
            Ok(crate::github::pr_search::ReviewStatePage::empty())
        }
        _ => {
            github::pr_review_state(&repo_path, &state, limit, lens.as_deref(), filter.as_ref())
                .await
        }
    }
}

/// The viewer's teams in this repo's organization, org-qualified for the PR list's
/// team-review-request filter. GitHub-only: `team-review-requested:` has no GitLab or
/// Bitbucket analogue, so those arms error rather than returning an empty list a
/// caller could read as "you're in no teams" (the `forge_my_work` precedent).
#[tauri::command]
pub async fn forge_my_teams(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<crate::github::teams::MyTeams> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "Team filters aren't supported for GitLab yet.".into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Team filters aren't supported for Bitbucket yet.".into(),
        )),
        _ => github::my_teams(&repo_path, lens.as_deref()).await,
    }
}

/// The rolled-up CI signal for a PR-list page, keyed by number — fetched SEPARATELY
/// from `forge_pr_list` so a large repo's list never waits on (or 504s expanding)
/// per-check status. GitHub reads its precomputed `statusCheckRollup` by number,
/// GitLab `headPipeline.status` by iid (one batched call each); Bitbucket has no batch
/// endpoint and probes per-commit statuses by `head_sha`. `sample_url` fixes which
/// repo the numbers belong to — load-bearing for forks, where the list resolves to the
/// parent while origin points at the fork. Best-effort per PR: an unfetchable PR gets
/// no icon — but if every attempt fails the call errors, so callers keep cached rows.
#[tauri::command]
pub async fn forge_pr_list_ci(
    repo_path: String,
    prs: Vec<crate::github::pr::PrCiRefIn>,
    sample_url: String,
) -> AppResult<Vec<crate::github::pr::PrCiStatus>> {
    if prs.is_empty() {
        return Ok(Vec::new());
    }
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            let iids: Vec<u64> = prs.iter().map(|p| p.number).collect();
            gitlab::pr_list_ci(&repo_path, iids, &sample_url).await
        }
        Some((Provider::Bitbucket, _)) => bitbucket::pr_list_ci(&repo_path, &prs).await,
        _ => github::list_ci(&repo_path, &prs, &sample_url).await,
    }
}

/// A lightweight snapshot of recently-updated PRs for the notification poller + remote
/// pr-sync. GitLab/Bitbucket list responses carry no check rollup or review decision,
/// so those fields come back empty (the poller's checks/review branches never fire
/// there); `headSha` still drives pr-sync re-review.
#[tauri::command]
pub async fn forge_pr_poll(repo_path: String) -> AppResult<Vec<crate::github::pr::PrPollInfo>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::poll_prs(&repo_path).await,
        Some((Provider::Bitbucket, _)) => bitbucket::poll_prs(&repo_path).await,
        _ => github::poll_prs(&repo_path).await,
    }
}

/// The upstream lens is a GitHub-only fork affordance (Part B). Reject it before a
/// GitLab/Bitbucket dispatch so a stray upstream value can't be silently treated as
/// origin on those providers (the frontend gates the lens UI to GitHub anyway).
fn reject_upstream_on_non_github(lens: Option<&str>) -> AppResult<()> {
    if lens == Some("upstream") {
        return Err(AppError::InvalidArgument(
            "Creating a pull request on the upstream repository is currently supported for GitHub only.".into(),
        ));
    }
    Ok(())
}

/// Open merge/pull requests whose head is `head`, behind the abstraction — the
/// ComparePanel duplicate probe ("View" instead of "Create" once one exists).
/// `lens` is GitHub-only (see `forge_pr_list`).
#[tauri::command]
pub async fn forge_prs_for_branch(
    repo_path: String,
    head: String,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::pr::PrInfo>> {
    let provider = detect_non_github(&repo_path)
        .await
        .map(|(provider, _)| provider);
    if matches!(provider, Some(Provider::GitLab | Provider::Bitbucket)) {
        reject_upstream_on_non_github(lens.as_deref())?;
    }
    prs_for_branch_heads(&repo_path, &head, |name| {
        let (repo_path, lens) = (repo_path.clone(), lens.clone());
        async move {
            match provider {
                Some(Provider::GitLab) => gitlab::prs_for_branch(&repo_path, &name).await,
                Some(Provider::Bitbucket) => bitbucket::prs_for_branch(&repo_path, &name).await,
                _ => github::prs_for_branch(&repo_path, &name, lens).await,
            }
        }
    })
    .await
}

/// [`forge_prs_for_branch`]'s lookup: `head` and the names [`pr_lookup_heads`] adds, each
/// read by `read`.
async fn prs_for_branch_heads<F, Fut>(
    repo_path: &str,
    head: &str,
    read: F,
) -> AppResult<Vec<crate::github::pr::PrInfo>>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<crate::github::pr::PrInfo>>>,
{
    prs_for_heads(pr_lookup_heads(repo_path, head, None).await, read).await
}

/// [`forge_prs_for_branch`]'s lookup over `heads`, each name read by `read` and the
/// answers folded by [`fold_head_reads`].
async fn prs_for_heads<F, Fut>(
    heads: Vec<String>,
    read: F,
) -> AppResult<Vec<crate::github::pr::PrInfo>>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<crate::github::pr::PrInfo>>>,
{
    let mut reads = Vec::new();
    for name in heads {
        reads.push(read(name).await);
    }
    fold_head_reads(reads)
}

/// The head names' answers as one list: any rows found win over another name's failed
/// read (the caller then offers View instead of a create that would refuse); no rows and
/// a failure is that failure; otherwise none. Pure.
fn fold_head_reads(
    reads: Vec<AppResult<Vec<crate::github::pr::PrInfo>>>,
) -> AppResult<Vec<crate::github::pr::PrInfo>> {
    let mut found = Vec::new();
    let mut first_error = None;
    for read in reads {
        match read {
            Ok(rows) => found.push(rows),
            Err(e) => {
                first_error.get_or_insert(e);
            }
        }
    }
    let rows = unique_by_number(found);
    match first_error {
        Some(e) if rows.is_empty() => Err(e),
        _ => Ok(rows),
    }
}

/// Each head name's rows in lookup order, a request found under two names kept once, at
/// its first sighting. Pure.
fn unique_by_number(found: Vec<Vec<crate::github::pr::PrInfo>>) -> Vec<crate::github::pr::PrInfo> {
    let mut seen = std::collections::HashSet::new();
    found
        .into_iter()
        .flatten()
        .filter(|row| seen.insert(row.number))
        .collect()
}

/// The head names a pull request lookup for `head` asks under: `head`, then the name of
/// the origin branch it is a renamed copy of, unless that name is `base`. Network-free: with
/// no local remote HEAD the default stays unmeasured and does not exclude. A failed reflog
/// or upstream read is logged and gives `[head]`; a lookup never fails over it.
pub(crate) async fn pr_lookup_heads(
    repo_path: &str,
    head: &str,
    base: Option<&str>,
) -> Vec<String> {
    let mut heads = vec![head.to_string()];
    match crate::git::branches::renamed_copy_of(repo_path, head).await {
        Ok(Some(copy))
            if copy.remote == "origin" && Some(copy.upstream_branch.as_str()) != base =>
        {
            heads.push(copy.upstream_branch);
        }
        Ok(_) => {}
        Err(e) => {
            eprintln!("gitdesktop: renamed-copy read for {head} failed (looked up as is): {e}")
        }
    }
    heads
}

/// Open pull or merge requests on a remote branch, as a rename that deletes the branch
/// there reads them. `unchecked` lists every scope that could not be read: a failure is
/// never reported as "none open".
#[derive(Debug, serde::Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RemoteBranchPulls {
    /// The remote's URL names no host: nothing to look up.
    NoForge,
    /// A host the app cannot identify as a signed-in forge.
    Unidentified { host: String },
    Checked {
        provider: &'static str,
        items: Vec<RemoteBranchPull>,
        unchecked: Vec<UncheckedScope>,
    },
}

/// One open request headed on the branch; `repo` is the `owner/name` (or GitLab full path)
/// it lives in.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranchPull {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub is_draft: bool,
    pub scope: PullScope,
    pub repo: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UncheckedScope {
    pub scope: PullScope,
    pub error: AppError,
}

/// Where a request was looked up: the repository the remote points at, or the one it was
/// forked from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PullScope {
    Repository,
    Parent,
}

/// Which forge serves a remote, decided by [`remote_forge`].
#[derive(Debug, PartialEq, Eq)]
enum RemoteForge {
    NoForge,
    Unidentified(String),
    /// `host` is the host both scopes read on ([`lookup_host`]).
    GitHub {
        host: String,
    },
    GitLab,
    Bitbucket,
}

/// The host of a remote URL that names one, decided by its SHAPE before [`remote_host`]
/// (which reads `C:/x` as host `c`): a UNC or verbatim path (a leading `\\` or `//`), a
/// `file:` URL, a drive path on Windows, and anything without `://` that is not scp form
/// are paths. Scp form, git's rule: the first `:` comes before any `/`, is not a drive
/// letter's (on Windows only: one ASCII letter then `:`, decided on the whole string
/// before a `user@` is stripped), and leaves a host. Pure.
pub(crate) fn forge_url_host(url: &str) -> Option<String> {
    let url = url.trim();
    if url.starts_with(r"\\") || url.starts_with("//") {
        return None;
    }
    if url
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
    {
        return None;
    }
    if !url.contains("://") {
        let colon = url.find(':')?;
        if url.find('/').is_some_and(|slash| slash < colon) {
            return None;
        }
        // git's `has_dos_drive_prefix` exists on Windows only; elsewhere `c:x` is host `c`.
        if cfg!(windows) && colon == 1 && url.as_bytes()[0].is_ascii_alphabetic() {
            return None;
        }
        let host = url[..colon].rsplit('@').next().unwrap_or_default();
        if host.is_empty() {
            return None;
        }
    }
    remote_host(url)
}

/// The forge serving a remote at `url`, given glab's signed-in hosts and the host gh holds
/// a stored login for (`gh_host_for_url`). gitlab.com, bitbucket.org and glab's hosts map
/// to their forge; github.com is GitHub signed in or not; any other host is GitHub only
/// with a stored gh login, else unidentified. Pure.
fn remote_forge(url: &str, glab_hosts: &[String], gh_host: Option<&str>) -> RemoteForge {
    let Some(host) = forge_url_host(url) else {
        return RemoteForge::NoForge;
    };
    match provider_for_remote_host(&host, glab_hosts) {
        Some(Provider::GitLab) => RemoteForge::GitLab,
        Some(Provider::Bitbucket) => RemoteForge::Bitbucket,
        _ => match lookup_host(gh_host, &host) {
            Some(lookup) => RemoteForge::GitHub {
                host: lookup.to_string(),
            },
            None => RemoteForge::Unidentified(host),
        },
    }
}

/// One scope's answered read: the rows it kept, and an error when it may not have seen
/// every request (a full page, or rows that wouldn't parse), which leaves the scope
/// unchecked beside its rows.
#[derive(Debug, Default)]
pub(crate) struct ScopeRead {
    pub(crate) rows: Vec<RemoteBranchPull>,
    pub(crate) incomplete: Option<AppError>,
}

impl ScopeRead {
    /// `raw` rows answered a read that asked for `page` per page: a full page may hide more.
    pub(crate) fn paged(rows: Vec<RemoteBranchPull>, raw: usize, page: usize) -> Self {
        let incomplete = (raw >= page)
            .then(|| AppError::Command(format!("GitDesktop read only the first {page} matches.")));
        Self { rows, incomplete }
    }

    /// As [`Self::paged`], also incomplete when the forge said `more` pages follow; a short
    /// page that names more gets a sentence without a count.
    pub(crate) fn paged_more(
        rows: Vec<RemoteBranchPull>,
        raw: usize,
        page: usize,
        more: bool,
    ) -> Self {
        if more && raw < page {
            let incomplete =
                AppError::Command("GitDesktop read only the first page of matches.".to_string());
            return Self {
                rows,
                incomplete: Some(incomplete),
            };
        }
        Self::paged(rows, raw, page)
    }

    /// `dropped` rows wouldn't parse: `unreadable`'s error, which outranks a full page.
    pub(crate) fn dropping(
        mut self,
        dropped: usize,
        unreadable: impl FnOnce() -> AppError,
    ) -> Self {
        if dropped > 0 {
            self.incomplete = Some(unreadable());
        }
        self
    }
}

/// Fold the two scope reads into the answer: each read's rows, and each failed or
/// incomplete read as an unchecked scope, so neither hides the other. Pure.
fn fold_remote_branch_pulls(
    provider: &'static str,
    repository: AppResult<ScopeRead>,
    parent: AppResult<ScopeRead>,
) -> RemoteBranchPulls {
    let mut items = Vec::new();
    let mut unchecked = Vec::new();
    for (scope, read) in [
        (PullScope::Repository, repository),
        (PullScope::Parent, parent),
    ] {
        match read {
            Ok(read) => {
                items.extend(read.rows);
                if let Some(error) = read.incomplete {
                    unchecked.push(UncheckedScope { scope, error });
                }
            }
            Err(error) => unchecked.push(UncheckedScope { scope, error }),
        }
    }
    RemoteBranchPulls::Checked {
        provider,
        items,
        unchecked,
    }
}

/// The `Repository` scope's rows: requests headed on `branch` exactly whose head lives in
/// this repository, so a fork's same-named branch never counts. Pure.
pub(crate) fn repository_scope_rows(
    rows: Vec<crate::github::pr::PrInfo>,
    branch: &str,
    repo: &str,
) -> Vec<RemoteBranchPull> {
    rows.into_iter()
        .filter(|row| !row.cross_repository && row.head_ref_name == branch)
        .map(|row| RemoteBranchPull {
            number: row.number,
            title: row.title,
            url: row.url,
            is_draft: row.is_draft,
            scope: PullScope::Repository,
            repo: repo.to_string(),
        })
        .collect()
}

/// GitLab's repository scope from the rows a read of `page` per page answered: the page
/// is judged on the raw rows, before the filter. Pure.
fn repository_scope_read(
    rows: Vec<crate::github::pr::PrInfo>,
    branch: &str,
    repo: &str,
    page: usize,
) -> ScopeRead {
    let raw = rows.len();
    ScopeRead::paged(repository_scope_rows(rows, branch, repo), raw, page)
}

/// GitLab and Bitbucket resolve their project from origin, so another remote is not read.
fn origin_only(noun: &str) -> AppError {
    AppError::Command(format!("GitDesktop looks up {noun} on origin only."))
}

/// Open pull or merge requests on `remote`'s branch `branch`, in the repository the remote
/// points at and in the one it was forked from. The command's own `Err`s are an invalid
/// `remote` or `branch` and a remote with no URL; every forge failure is an unchecked
/// scope. GitLab and Bitbucket read origin only.
#[tauri::command]
pub async fn forge_prs_on_remote_branch(
    repo_path: String,
    remote: String,
    branch: String,
) -> AppResult<RemoteBranchPulls> {
    Box::pin(open_prs_on_remote_branch(&repo_path, &remote, &branch)).await
}

/// [`forge_prs_on_remote_branch`]'s body, the entry an MCP tool calls when one is added.
pub(crate) async fn open_prs_on_remote_branch(
    repo_path: &str,
    remote: &str,
    branch: &str,
) -> AppResult<RemoteBranchPulls> {
    crate::git::branches::validate_ref_name(remote)?;
    crate::git::branches::validate_ref_name(branch)?;
    // Asked of git and cached again, so the forge decision and origin's reads in the
    // GitLab and Bitbucket arms below answer for one fresh URL.
    let url = crate::git::remote::fresh_remote_url(repo_path, remote, false).await?;
    let Some(host) = forge_url_host(&url) else {
        return Ok(RemoteBranchPulls::NoForge);
    };
    // Each read below is paid only when an earlier answer leaves it open.
    let glab_hosts = if host == "github.com" || provider_for_host(&host).is_some() {
        Vec::new()
    } else {
        glab::known_hosts().await
    };
    let gh_host = match provider_for_remote_host(&host, &glab_hosts) {
        Some(Provider::GitLab | Provider::Bitbucket) => None,
        _ => crate::github::runner::gh_host_for_url(&url).await,
    };
    let is_origin = remote == "origin";
    let (provider, repository, parent): (&'static str, _, _) =
        match remote_forge(&url, &glab_hosts, gh_host.as_deref()) {
            RemoteForge::NoForge => return Ok(RemoteBranchPulls::NoForge),
            RemoteForge::Unidentified(host) => return Ok(RemoteBranchPulls::Unidentified { host }),
            RemoteForge::GitHub { host } => {
                let (repository, parent) =
                    Box::pin(github_scopes(repo_path, remote, &url, &host, branch)).await;
                ("github", repository, parent)
            }
            RemoteForge::GitLab if !is_origin => (
                "gitlab",
                Err(origin_only("merge requests")),
                Err(origin_only("merge requests")),
            ),
            RemoteForge::GitLab => {
                let repository = Box::pin(async {
                    let path = gitlab::project_path(repo_path).await?;
                    let rows = gitlab::prs_for_branch(repo_path, branch).await?;
                    Ok::<_, AppError>(repository_scope_read(
                        rows,
                        branch,
                        &path,
                        gitlab::SOURCE_BRANCH_PAGE,
                    ))
                });
                let parent = Box::pin(gitlab::parent_open_mrs(repo_path, branch));
                let (repository, parent) = tokio::join!(repository, parent);
                ("gitlab", repository, parent)
            }
            RemoteForge::Bitbucket if !is_origin => (
                "bitbucket",
                Err(origin_only("pull requests")),
                Err(origin_only("pull requests")),
            ),
            RemoteForge::Bitbucket => {
                let repository = Box::pin(bitbucket::repository_open_prs(repo_path, branch));
                let parent = Box::pin(bitbucket::parent_open_prs(repo_path, branch));
                let (repository, parent) = tokio::join!(repository, parent);
                ("bitbucket", repository, parent)
            }
        };
    Ok(fold_remote_branch_pulls(provider, repository, parent))
}

/// GitHub's two scopes, both on `host`, the remote's own host as [`lookup_host`] spells
/// it: `run_gh` pins origin's host and would read this remote's slug on the wrong one.
async fn github_scopes(
    repo_path: &str,
    remote: &str,
    url: &str,
    host: &str,
    branch: &str,
) -> (AppResult<ScopeRead>, AppResult<ScopeRead>) {
    let url_host = remote_host(url).unwrap_or_default();
    // Pure, so a failed read fails twice alike: one `Err` per scope (`AppError` isn't Clone).
    let slug_of = || crate::github::slug_from_remote_url(remote, url);
    let slug = match slug_of() {
        Ok(slug) => slug,
        Err(e) => {
            let again = slug_of().err().unwrap_or_else(|| gh_signed_out(&url_host));
            return (Err(e), Err(again));
        }
    };
    // GitHub answers an old name or owner with the moved repository, so both scopes read
    // its canonical spelling from this one answer, never the URL's.
    let repo = match Box::pin(crate::github::pr::gh_lookup_repo_on_host(
        repo_path, host, &slug,
    ))
    .await
    {
        Ok(repo) => repo,
        Err(e) => return failed_read_scopes(e),
    };
    let repository = Box::pin(crate::github::pr::gh_open_prs_on_host(
        repo_path, host, &repo, branch,
    ));
    let parent = Box::pin(crate::github::pr::gh_parent_open_prs_on_host(
        repo_path, host, &repo, branch,
    ));
    tokio::join!(repository, parent)
}

/// The host both GitHub scopes read on: gh's stored-login spelling, else github.com itself,
/// which an env token (never counted by the stored-login probe) also signs in; a failed
/// sign-in there is the read's own error. Any other host without a stored login: None. Pure.
fn lookup_host<'a>(gh_host: Option<&'a str>, url_host: &str) -> Option<&'a str> {
    gh_host.or_else(|| (url_host == "github.com").then_some("github.com"))
}

/// Both scopes of a repository read that failed: the same error on each. Pure.
fn failed_read_scopes(e: AppError) -> (AppResult<ScopeRead>, AppResult<ScopeRead>) {
    let twin = twin_read_error(&e);
    (Err(e), Err(twin))
}

/// The same failure for the second scope of one read (`AppError` isn't Clone): the
/// variants a gh read returns keep their kind; any other keeps its message as a gh error.
fn twin_read_error(e: &AppError) -> AppError {
    match e {
        AppError::GhNotFound => AppError::GhNotFound,
        AppError::Gh(m) => AppError::Gh(m.clone()),
        AppError::Timeout(s) => AppError::Timeout(*s),
        AppError::Command(m) => AppError::Command(m.clone()),
        AppError::InvalidArgument(m) => AppError::InvalidArgument(m.clone()),
        other => AppError::Gh(other.to_string()),
    }
}

fn gh_signed_out(host: &str) -> AppError {
    AppError::Gh(format!(
        "The GitHub CLI has no sign-in for {host}. To sign in, run: gh auth login --hostname {host}"
    ))
}

/// Full details for one merge/pull request's read view, behind the abstraction.
#[tauri::command]
pub async fn forge_pr_view(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::PrDetails> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::view_pr(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::view_pr(&repo_path, number).await,
        _ => github::view_pr(&repo_path, number, lens).await,
    }
}

/// Whether ONE merge/pull request can currently merge, behind the abstraction —
/// SERVER truth, never inferred here. Fetched separately from `forge_pr_view` so
/// the frontend can re-poll it while the provider is still computing (GitHub
/// answers `UNKNOWN` until something asks). Bitbucket has no such field and
/// answers `"unavailable"` without an HTTP call.
#[tauri::command]
pub async fn forge_pr_mergeability(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::PrMergeability> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::mr_mergeability(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Ok(crate::github::pr::PrMergeability::unavailable()),
        _ => github::pr_mergeability(&repo_path, number, lens.as_deref()).await,
    }
}

/// Mergeability for a PR-list page, keyed by number — the sibling of
/// `forge_pr_list_ci`, and separate from `forge_pr_list` for the same reason:
/// asking the list read for it measured 3–5s of extra latency on large repos.
/// Any non-open filter short-circuits to an empty map before any call, on every
/// arm: a closed/merged row has no live mergeability, and the only rendered state
/// is "conflicting" — so the Closed tab would pay GitHub's 3–5s for
/// guaranteed-zero chips. That gate is why the provider arms only ever see "open".
#[tauri::command]
pub async fn forge_pr_list_mergeability(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<std::collections::HashMap<u64, String>> {
    if state != "open" {
        return Ok(std::collections::HashMap::new());
    }
    match detect_non_github(&repo_path).await {
        // Unfiltered by design: this reads the first 100 open MRs, so a filtered row
        // outside that page gets no conflict chip — chip absence is no claim.
        Some((Provider::GitLab, _)) => gitlab::mr_list_mergeability(&repo_path, &state).await,
        Some((Provider::Bitbucket, _)) => Ok(std::collections::HashMap::new()),
        _ => {
            github::list_mergeability(&repo_path, &state, limit, lens.as_deref(), filter.as_ref())
                .await
        }
    }
}

/// The PR/MR activity timeline — state changes, label edits, approvals — behind the
/// abstraction. Each provider maps its own event source onto the neutral
/// `ForgeTimelineEventOut` union: GitHub `timelineItems`, GitLab resource/state/label
/// events + approval system-notes, Bitbucket PR `activity`. Events sort oldest→newest;
/// the frontend interleaves `pr.commits` itself, so no arm emits commit events.
#[tauri::command]
pub async fn forge_pr_timeline(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<Vec<crate::forge::model::ForgeTimelineEventOut>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::mr_timeline(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::pr_activity(&repo_path, number).await,
        _ => github::pr_timeline(&repo_path, number, lens.as_deref()).await,
    }
}

/// The unified diff for one merge/pull request, behind the abstraction.
#[tauri::command]
pub async fn forge_pr_diff(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<String> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::diff_pr(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::diff_pr(&repo_path, number).await,
        _ => github::diff_pr(&repo_path, number, lens).await,
    }
}

/// The unified diff of ONE commit within a merge/pull request, behind the
/// abstraction. GitHub uses the commit's `.diff` media type; GitLab rebuilds it
/// from the per-file commit-diff array; Bitbucket returns the raw commit diff.
#[tauri::command]
pub async fn forge_pr_commit_diff(
    repo_path: String,
    number: u64,
    oid: String,
) -> AppResult<String> {
    // `number` is part of the neutral contract (the diff is scoped to a PR in the
    // UI), but every provider addresses the commit by sha alone.
    let _ = number;
    // No lens param here (Part B): the commit is sha-addressed, and GitHub's
    // fork-network storage serves any network SHA via the fork's own endpoint, so an
    // origin/upstream distinction would make no difference to what's returned.
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::commit_diff(&repo_path, &oid).await,
        Some((Provider::Bitbucket, _)) => bitbucket::commit_diff(&repo_path, &oid).await,
        _ => github::commit_diff(&repo_path, &oid).await,
    }
}

/// A commit's comments, behind the abstraction. GitHub lists the commit-comments
/// REST endpoint; GitLab flattens its commit discussions (composite ids); Bitbucket
/// lists its commit comments.
#[tauri::command]
pub async fn forge_commit_comments(
    repo_path: String,
    sha: String,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::pr::CommitCommentOut>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::commit_comments(&repo_path, &sha).await,
        Some((Provider::Bitbucket, _)) => bitbucket::commit_comments(&repo_path, &sha).await,
        _ => github::commit_comments(&repo_path, &sha, lens.as_deref()).await,
    }
}

/// Post a comment on a commit, behind the abstraction. Whole-commit =
/// `path`/`line`/`position` all `None`. GitHub anchored uses `path` + `position`
/// (the frontend computes `position`; `line` is ignored); GitLab and Bitbucket
/// anchored use `path` + `line`. `start_line` (a multi-line range) is honored on
/// GitLab only — GitHub and Bitbucket commit comments have no range concept, so
/// their branches ignore it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_commit_comment_create(
    repo_path: String,
    sha: String,
    body: String,
    path: Option<String>,
    line: Option<u64>,
    start_line: Option<u64>,
    position: Option<u64>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::commit_comment_create(
                &repo_path,
                &sha,
                &body,
                path.as_deref(),
                line,
                start_line,
            )
            .await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::commit_comment_create(&repo_path, &sha, &body, path.as_deref(), line).await
        }
        _ => {
            github::commit_comment_create(
                &repo_path,
                &sha,
                &body,
                path.as_deref(),
                position,
                lens.as_deref(),
            )
            .await
        }
    }
}

/// Edit a commit comment's body, behind the abstraction. `comment_id`: GitHub /
/// Bitbucket numeric-as-string; GitLab composite `"discussionId:noteId"`.
#[tauri::command]
pub async fn forge_commit_comment_edit(
    repo_path: String,
    sha: String,
    comment_id: String,
    body: String,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::commit_comment_edit(&repo_path, &sha, &comment_id, &body).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::commit_comment_edit(&repo_path, &sha, &comment_id, &body).await
        }
        // GitHub edits by comment id alone (sha unused, but kept for the neutral shape);
        // `lens` is a GitHub fork-network concept, so only this arm consumes it.
        _ => github::commit_comment_edit(&repo_path, &comment_id, &body, lens.as_deref()).await,
    }
}

/// Delete a commit comment, behind the abstraction. Same `comment_id` carriage as
/// `forge_commit_comment_edit`.
#[tauri::command]
pub async fn forge_commit_comment_delete(
    repo_path: String,
    sha: String,
    comment_id: String,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::commit_comment_delete(&repo_path, &sha, &comment_id).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::commit_comment_delete(&repo_path, &sha, &comment_id).await
        }
        _ => github::commit_comment_delete(&repo_path, &comment_id, lens.as_deref()).await,
    }
}

/// Third-party AI-reviewer findings on a merge/pull request (Copilot/CodeRabbit/…).
/// GitHub delegates to `gh_pr_external_reviews`; GitLab maps MR discussion notes;
/// Bitbucket returns an empty list by design — no third-party AI-reviewer ecosystem
/// posts there, so there's nothing to fetch. The frontend decides which authors are
/// AI reviewers and folds their findings in as soft re-review context.
#[tauri::command]
pub async fn forge_pr_external_reviews(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::ExternalReviewsOut> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::external_reviews(&repo_path, number).await,
        // By design: no bot-review ecosystem posts on Bitbucket PRs — a permanent empty.
        Some((Provider::Bitbucket, _)) => Ok(crate::github::pr::ExternalReviewsOut {
            items: Vec::new(),
            items_truncated: false,
        }),
        _ => github::external_reviews(&repo_path, number, lens).await,
    }
}

/// File:line-anchored review threads on a merge/pull request, behind the
/// abstraction. GitHub maps `reviewThreads`; GitLab maps positioned MR
/// discussions; Bitbucket groups inline comments and their reply chains. Each
/// thread carries its full reply chain (oldest first).
#[tauri::command]
pub async fn forge_pr_review_threads(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::pr::ReviewThreadsOut> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::review_threads(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::review_threads(&repo_path, number).await,
        _ => github::review_threads(&repo_path, number, lens).await,
    }
}

/// Reply in an existing review thread, behind the abstraction. `thread_id` is the
/// provider's thread id (GitHub reviewThread node id / GitLab discussion id /
/// Bitbucket root comment id).
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_pr_thread_reply(
    repo_path: String,
    number: u64,
    thread_id: String,
    body: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::reply_thread(&repo_path, number, &thread_id, &body).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::reply_thread(&repo_path, number, &thread_id, &body).await
        }
        _ => github::reply_thread(&repo_path, &thread_id, &body).await,
    }
}

/// Create a NEW file:line-anchored review thread on a merge/pull request, behind
/// the abstraction. `side` is `"new"` (right/added) or `"old"` (left/removed).
/// `start_line` (a multi-line comment range) is honored on GitHub AND GitLab (both
/// send a real range); Bitbucket has no range API, so it anchors at the end `line`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_pr_thread_create(
    repo_path: String,
    number: u64,
    path: String,
    line: u64,
    side: String,
    start_line: Option<u64>,
    body: String,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::thread_create(&repo_path, number, &path, line, &side, start_line, &body).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::thread_create(&repo_path, number, &path, line, &side, start_line, &body)
                .await
        }
        _ => {
            github::thread_create(
                &repo_path,
                number,
                &path,
                line,
                &side,
                start_line,
                &body,
                lens.as_deref(),
            )
            .await
        }
    }
}

/// Submit a review on a merge/pull request — an optional summary + a batch of inline
/// comments + a verdict, behind the abstraction. `verdict` is `"comment"` /
/// `"approve"` / `"request_changes"`. GitHub submits atomically (one call); GitLab and
/// Bitbucket run sequentially and disclose partial state on failure. All
/// locally-checkable preconditions are validated HERE, before any remote call.
#[tauri::command]
pub async fn forge_pr_review_submit(
    repo_path: String,
    number: u64,
    verdict: String,
    summary: Option<String>,
    comments: Vec<crate::github::pr::DraftCommentIn>,
    lens: Option<String>,
) -> AppResult<crate::github::pr::ReviewSubmitOut> {
    // Pre-mutation guards.
    if !matches!(verdict.as_str(), "comment" | "approve" | "request_changes") {
        return Err(AppError::InvalidArgument(format!(
            "invalid review verdict: {verdict}"
        )));
    }
    if verdict == "request_changes" && summary.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Err(AppError::InvalidArgument(
            "A summary is required when requesting changes".into(),
        ));
    }
    let summary = summary.as_deref();
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::review_submit(&repo_path, number, &verdict, summary, &comments).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::review_submit(&repo_path, number, &verdict, summary, &comments).await
        }
        _ => {
            github::review_submit(
                &repo_path,
                number,
                &verdict,
                summary,
                &comments,
                lens.as_deref(),
            )
            .await
        }
    }
}

/// Resolve / unresolve a review thread, behind the abstraction. Bitbucket has no
/// thread-resolution surface wired (`mr_thread_resolve` false), so its arm errors.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_pr_thread_resolve(
    repo_path: String,
    number: u64,
    thread_id: String,
    resolved: bool,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::resolve_thread(&repo_path, number, &thread_id, resolved).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::resolve_thread(&repo_path, number, &thread_id, resolved).await
        }
        _ => github::resolve_thread(&repo_path, &thread_id, resolved).await,
    }
}

/// Post a comment on a merge/pull request, behind the abstraction. GitHub delegates
/// to `gh pr comment`; GitLab posts a note via `glab`; Bitbucket POSTs a PR comment.
/// `as_bot` (optional — existing callers omit it) is honored only by the GitLab arm:
/// with `Some(true)` and a review-bot token configured for this repo's GitLab host,
/// the note is authored by the project bot (else the signed-in user). GitHub and
/// Bitbucket ignore the flag.
#[tauri::command]
pub async fn forge_pr_comment(
    repo_path: String,
    number: u64,
    body: String,
    as_bot: Option<bool>,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<crate::attachments::CommentOutcome> {
    let detected = detect_non_github(&repo_path).await;
    let attachments = crate::attachments::normalize(attachments);
    // Every attachment check runs here, before any arm posts: `attach_gate_verdict`,
    // then `post_checks` on the staged files.
    if attachments.is_some() {
        match detected {
            Some((Provider::Bitbucket, _)) => return Err(attachments_refused_on_bitbucket()),
            Some((Provider::GitLab, _)) => {
                refuse_empty_comment(&body)?;
                let staged =
                    gitlab::glab_attach_checks(&body, attachments, as_bot == Some(true)).await?;
                if let Some(s) = staged {
                    let tail = format!("merge_requests/{number}/notes");
                    return gitlab::post_note_with_images(&repo_path, &tail, &body, &s).await;
                }
            }
            _ => {
                refuse_empty_comment(&body)?;
                crate::github::lens_remote(lens.as_deref())?;
                let staged = crate::github::pr::gh_attach_checks(
                    &repo_path,
                    &body,
                    attachments,
                    as_bot == Some(true),
                )
                .await?;
                return github::comment_pr(&repo_path, number, &body, lens, staged).await;
            }
        }
    }
    match detected {
        Some((Provider::GitLab, _)) => {
            gitlab::comment_mr(&repo_path, number, &body, as_bot.unwrap_or(false)).await
        }
        Some((Provider::Bitbucket, _)) => bitbucket::comment_pr(&repo_path, number, &body).await,
        _ => return github::comment_pr(&repo_path, number, &body, lens, None).await,
    }?;
    Ok(Default::default())
}

/// The cores' own empty-body refusal outranks every attachment check after the provider
/// gate, as it does on a post without attachments. The GitHub arms then check the lens,
/// the cores' next guard, the same way.
fn refuse_empty_comment(body: &str) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    Ok(())
}

/// The edit and create cores' empty-title refusal, raised the same way ahead of every
/// attachment check; `sentence` is that core's own wording.
fn refuse_empty_title(title: &str, sentence: &str) -> AppResult<()> {
    if title.trim().is_empty() {
        return Err(AppError::InvalidArgument(sentence.into()));
    }
    Ok(())
}

/// The provider check on Bitbucket, which refuses every attachment.
fn attachments_refused_on_bitbucket() -> AppError {
    use crate::attachments::{attach_gate_verdict, AttachForge, BITBUCKET_REFUSAL};
    attach_gate_verdict(AttachForge::Bitbucket, None, None, false)
        .err()
        .unwrap_or_else(|| AppError::InvalidArgument(BITBUCKET_REFUSAL.into()))
}

/// The configured GitLab review-bot login, if any (`Some(bot_login)` when a token is
/// stored). Account-scoped (no repo path); a keyring existence read only (no network).
/// gitlab.com scope (v1).
#[tauri::command]
pub async fn forge_gitlab_review_token_status() -> AppResult<Option<String>> {
    gitlab::review_token_status().await
}

/// Validate a GitLab review-bot token live, store it, and return the bot login. On
/// validation failure the error surfaces and nothing is stored. The token is never
/// logged or returned.
#[tauri::command]
pub async fn forge_gitlab_review_token_set(token: String) -> AppResult<String> {
    gitlab::review_token_set(token).await
}

/// Clear the stored GitLab review-bot token + login.
#[tauri::command]
pub async fn forge_gitlab_review_token_clear() -> AppResult<()> {
    gitlab::review_token_clear().await
}

/// Edit a merge/pull request conversation comment's body, behind the abstraction.
/// GitHub edits the IssueComment node (both PR and issue comments share the
/// mutation); GitLab PUTs the MR note; Bitbucket PUTs the PR comment. `comment_id`
/// is the id the thread already carries (GitHub node id / GitLab note id /
/// Bitbucket comment id). Gated on `implemented.mrCommentEdit`.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_pr_edit_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
    body: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_mr_comment(&repo_path, number, &comment_id, &body).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::edit_pr_comment(&repo_path, number, &comment_id, &body).await
        }
        _ => github::edit_comment(&repo_path, &comment_id, &body).await,
    }
}

/// Delete a merge/pull request conversation comment, behind the abstraction. Same
/// `comment_id` carriage as `forge_pr_edit_comment`.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_pr_delete_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::delete_mr_comment(&repo_path, number, &comment_id).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::delete_pr_comment(&repo_path, number, &comment_id).await
        }
        _ => github::delete_comment(&repo_path, &comment_id).await,
    }
}

/// Edit a file:line-anchored review-THREAD comment's body. Distinct from
/// `forge_pr_edit_comment` (flat conversation comments): GitHub review comments are
/// `PullRequestReviewComment` nodes with their own mutation, while GitLab positioned
/// notes and Bitbucket inline comments ARE the same objects as their conversation
/// notes, so those arms reuse the note/comment endpoints. Gated on
/// `implemented.mrThreadCommentEdit`.
#[tauri::command]
pub async fn forge_pr_edit_review_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
    body: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_mr_comment(&repo_path, number, &comment_id, &body).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::edit_pr_comment(&repo_path, number, &comment_id, &body).await
        }
        _ => github::edit_review_comment(&repo_path, &comment_id, &body).await,
    }
}

/// Delete a file:line-anchored review-thread comment, behind the abstraction. Same
/// `comment_id` carriage and per-provider routing as `forge_pr_edit_review_comment`.
#[tauri::command]
pub async fn forge_pr_delete_review_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::delete_mr_comment(&repo_path, number, &comment_id).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::delete_pr_comment(&repo_path, number, &comment_id).await
        }
        _ => github::delete_review_comment(&repo_path, &comment_id).await,
    }
}

/// Close a merge/pull request (not merge), behind the abstraction.
#[tauri::command]
pub async fn forge_pr_close(repo_path: String, number: u64, lens: Option<String>) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::close_mr(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::decline_pr(&repo_path, number).await,
        _ => github::close_pr(&repo_path, number, lens).await,
    }
}

/// Reopen a closed (not merged) merge/pull request, behind the abstraction.
#[tauri::command]
pub async fn forge_pr_reopen(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::reopen_mr(&repo_path, number).await,
        // A declined Bitbucket PR can't be reopened via API or web (BCLOUD-4954). The
        // frontend hides the button; this is defense-in-depth.
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket declined pull requests can't be reopened.".into(),
        )),
        _ => github::reopen_pr(&repo_path, number, lens).await,
    }
}

/// Request changes on a merge/pull request (the blocking reviewer state), with a
/// comment. Wired for all three providers: GitLab/Bitbucket via their reviewer
/// APIs, GitHub through `gh pr review --request-changes` (`gh_pr_review`), which
/// requires a non-empty body. The frontend still gates its own control on
/// `implemented.mrRequestChanges` (false for GitHub, so it uses GitHub's native
/// Review menu there); this arm serves the MCP `request_changes` tool.
#[tauri::command]
pub async fn forge_pr_request_changes(
    repo_path: String,
    number: u64,
    body: String,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::request_changes_mr(&repo_path, number, &body).await,
        Some((Provider::Bitbucket, _)) => {
            bitbucket::request_changes_pr(&repo_path, number, &body).await
        }
        _ => {
            crate::github::pr::gh_pr_review(
                repo_path,
                number,
                "request_changes".to_string(),
                body,
                lens,
            )
            .await
        }
    }
}

/// Revoke the viewer's requested-changes state. Bitbucket-only: its DELETE works on
/// every plan, so the control is a true toggle there — GitLab's direct undo is a
/// Premium feature (Free clears it by approving, or by dropping the reviewer on
/// GitLab), and GitHub reviews live in its own Review menu.
#[tauri::command]
pub async fn forge_pr_unrequest_changes(repo_path: String, number: u64) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::Bitbucket, _)) => {
            bitbucket::unrequest_changes_pr(&repo_path, number).await
        }
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "GitLab can only revoke a change request on Premium — approve instead, or remove yourself as a reviewer on GitLab.".into(),
        )),
        _ => Err(AppError::InvalidArgument(
            "GitHub requests changes through the Review menu.".into(),
        )),
    }
}

/// Toggle a merge/pull request's draft state, each provider via its own mechanism:
/// Bitbucket PUTs `draft`; GitLab shells `glab mr update --ready|--draft` (a draft is a
/// `Draft:` title prefix glab manages); GitHub shells `gh pr ready [--undo]`, so
/// `draft = true` appends `--undo`. `lens` is GitHub-only (see `forge_pr_list`). gh's
/// error on plans without draft conversion passes through as the actionable message.
#[tauri::command]
pub async fn forge_pr_set_draft(
    repo_path: String,
    number: u64,
    draft: bool,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::Bitbucket, _)) => bitbucket::set_pr_draft(&repo_path, number, draft).await,
        Some((Provider::GitLab, _)) => gitlab::set_mr_draft(&repo_path, number, draft).await,
        // gh takes a READY flag, so the draft state inverts (`ready = !draft`).
        _ => crate::github::pr::gh_pr_set_ready(&repo_path, number, !draft, lens.as_deref()).await,
    }
}

/// Replace a merge/pull request's reviewer list (ids from
/// [`forge_pr_reviewer_candidates`]). The setter takes the FULL desired list; each
/// arm reconciles it to the provider's API (GitHub diffs add/remove, GitLab/BB
/// PUT the list). Wired for all three (`implemented.mr_reviewers`).
#[tauri::command]
pub async fn forge_pr_set_reviewers(
    repo_path: String,
    number: u64,
    reviewers: Vec<String>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::Bitbucket, _)) => {
            bitbucket::set_pr_reviewers(&repo_path, number, &reviewers).await
        }
        Some((Provider::GitLab, _)) => {
            gitlab::set_pr_reviewers(&repo_path, number, &reviewers).await
        }
        _ => github::set_pr_reviewers(&repo_path, number, &reviewers, lens.as_deref()).await,
    }
}

/// The reviewer picker's candidates for a PR — the members who can be requested,
/// minus the user the provider would reject. For an existing PR (`Some(number)`)
/// that's the PR author (GitHub/Bitbucket exclude them; GitLab tolerates it); at
/// create time (`None`, no PR yet) it's the viewer. GitHub: assignable users;
/// GitLab: project members; Bitbucket: workspace members. Returns the walked list
/// with its `truncated` flag and the provider's `ceiling`.
#[tauri::command]
pub async fn forge_pr_reviewer_candidates(
    repo_path: String,
    number: Option<u64>,
    lens: Option<String>,
) -> AppResult<model::ForgeUserList> {
    match detect_non_github(&repo_path).await {
        Some((Provider::Bitbucket, _)) => bitbucket::reviewer_candidates(&repo_path, number).await,
        Some((Provider::GitLab, _)) => gitlab::reviewer_candidates(&repo_path, number).await,
        _ => github::reviewer_candidates(&repo_path, number, lens.as_deref()).await,
    }
}

/// Edit a merge/pull request's title/body, behind the abstraction — the shared
/// edit dialog. GitHub PATCHes the pull; GitLab PUTs title/description.
///
/// `base` retargets the request at its new base/target branch; `None` leaves it
/// alone on every provider (each arm omits its field rather than echoing the
/// current value). A stacked GitHub PR's base is server-locked — the 422 explaining
/// that passes through, so the stack must be dissolved first.
///
/// With `attachments`, GitHub runs `gh pr edit --attach` and may return a partial
/// save (`failedAttachments`, `body`); GitLab uploads first and saves all or nothing;
/// Bitbucket refuses. Without them every arm runs as before and returns the default.
#[tauri::command]
pub async fn forge_pr_edit(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
    base: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<crate::attachments::EditOutcome> {
    let detected = detect_non_github(&repo_path).await;
    let attachments = crate::attachments::normalize(attachments);
    if attachments.is_some() {
        match detected {
            Some((Provider::Bitbucket, _)) => return Err(attachments_refused_on_bitbucket()),
            Some((Provider::GitLab, _)) => {
                refuse_empty_title(&title, "a merge request title is required")?;
                let staged = gitlab::glab_attach_checks(&body, attachments, false).await?;
                if let Some(s) = staged {
                    let verb = gitlab::UploadVerb::Saved;
                    let enc = gitlab::encode_project(&gitlab::project_path(&repo_path).await?);
                    let body = gitlab::body_with_uploads(&repo_path, &enc, &body, &s, verb).await?;
                    let base = base.as_deref();
                    gitlab::edit_mr_in(&repo_path, &enc, number, &title, &body, base).await?;
                    crate::attachments::release_posted(&s, &[]).await;
                    return Ok(Default::default());
                }
            }
            _ => {
                refuse_empty_title(&title, "a PR title is required")?;
                crate::github::lens_remote(lens.as_deref())?;
                let staged =
                    crate::github::pr::gh_attach_checks(&repo_path, &body, attachments, false)
                        .await?;
                let base = base.as_deref();
                return github::edit_pr(&repo_path, number, &title, &body, lens, base, staged)
                    .await;
            }
        }
    }
    match detected {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_mr(&repo_path, number, &title, &body, base.as_deref()).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::edit_pr(&repo_path, number, &title, &body, base.as_deref()).await
        }
        _ => {
            let base = base.as_deref();
            return github::edit_pr(&repo_path, number, &title, &body, lens, base, None).await;
        }
    }?;
    Ok(Default::default())
}

/// Group open pull requests into a NEW stack, `pull_requests` bottom→top. GitHub
/// only: GitLab infers stacks from targeting alone and Bitbucket has no concept of
/// them, so both arms error rather than falling through to the gh path.
#[tauri::command]
pub async fn forge_stack_create(
    repo_path: String,
    pull_requests: Vec<u64>,
    lens: Option<String>,
) -> AppResult<crate::github::pr::StackWriteOutcome> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "GitLab detects stacks automatically when a merge request targets another open merge \
             request's branch — there's nothing to create here."
                .into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket doesn't support stacked pull requests.".into(),
        )),
        _ => crate::github::pr::gh_stack_create(repo_path, pull_requests, lens).await,
    }
}

/// Append pull requests to an existing stack, on TOP only. GitHub only, for the
/// same reason as [`forge_stack_create`].
#[tauri::command]
pub async fn forge_stack_add(
    repo_path: String,
    stack_number: u64,
    pull_requests: Vec<u64>,
    lens: Option<String>,
) -> AppResult<crate::github::pr::StackWriteOutcome> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "GitLab detects stacks automatically when a merge request targets another open merge \
             request's branch — there's nothing to add here."
                .into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket doesn't support stacked pull requests.".into(),
        )),
        _ => crate::github::pr::gh_stack_add(repo_path, stack_number, pull_requests, lens).await,
    }
}

/// Dissolve a stack — every member unstacks at once, and the pull requests stay
/// open on their branches. GitHub only, for the same reason as
/// [`forge_stack_create`].
#[tauri::command]
pub async fn forge_stack_dissolve(
    repo_path: String,
    stack_number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "GitLab detects stacks automatically when a merge request targets another open merge \
             request's branch — there's nothing to dissolve here."
                .into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket doesn't support stacked pull requests.".into(),
        )),
        _ => crate::github::pr::gh_stack_dissolve(repo_path, stack_number, lens).await,
    }
}

/// The viewer's + the MR's approval state, behind the abstraction. GitLab and
/// Bitbucket: GitHub surfaces approval through the review flow (`reviewDecision` +
/// the Review menu), so its arm errors — the frontend gates this on `implemented.mrApprove`
/// (false for GitHub), so it's never reached there.
#[tauri::command]
pub async fn forge_pr_approvals(
    repo_path: String,
    number: u64,
) -> AppResult<crate::github::pr::ApprovalState> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::pr_approvals(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::pr_approvals(&repo_path, number).await,
        _ => Err(AppError::InvalidArgument(
            "GitHub surfaces approval through the review flow, not this control.".into(),
        )),
    }
}

/// Approve a merge/pull request (a bodyless reviewer action). Wired for all three:
/// GitLab/Bitbucket via their reviewer APIs, GitHub via `gh pr review --approve`. The
/// frontend gates its own control on `implemented.mrApprove` (false for GitHub); this
/// arm serves the MCP `approve_pull_request` tool.
#[tauri::command]
pub async fn forge_pr_approve(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::approve_pr(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::approve_pr(&repo_path, number).await,
        _ => {
            crate::github::pr::gh_pr_review(
                repo_path,
                number,
                "approve".to_string(),
                String::new(),
                lens,
            )
            .await
        }
    }
}

/// Revoke the viewer's approval of a merge/pull request, behind the abstraction.
/// GitLab and Bitbucket; GitHub approvals go through the review flow, so its arm
/// errors.
#[tauri::command]
pub async fn forge_pr_unapprove(repo_path: String, number: u64) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::unapprove_pr(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => bitbucket::unapprove_pr(&repo_path, number).await,
        _ => Err(AppError::InvalidArgument(
            "GitHub approvals go through the review flow, not this control.".into(),
        )),
    }
}

/// A custom commit message for a merge: `title` is one non-empty line, `body` may be
/// `""` (an explicitly blank body).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMessage {
    pub title: String,
    pub body: String,
}

/// A commit a merge writes that can take a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeCommitKind {
    Squash,
    Merge,
}

/// Why a merge writes no commit that could take a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoMergeMessageReason {
    Rebase,
    FastForward,
    Stacked,
    GitlabFastForward,
}

/// One commit the merge writes, with its default message.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMessageCommit {
    pub kind: MergeCommitKind,
    /// `None` when the default is unknown.
    pub message: Option<MergeMessage>,
    /// True for the forge's own default text, false for a locally composed draft.
    pub exact: bool,
}

/// The commits a merge writes, in the forge's order (squash first, then merge).
/// `reason` is `Some` exactly when `commits` is empty.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMessageDefaults {
    pub commits: Vec<MergeMessageCommit>,
    pub reason: Option<NoMergeMessageReason>,
    /// The head commit the defaults were read under, from the same forge response;
    /// `None` when the forge gave none, so an edited message can't be bound to a head.
    pub head_sha: Option<String>,
}

/// The two message slots of one merge request, already shape-checked; not a wire type.
#[derive(Debug, Default)]
pub struct MergeMessages {
    pub squash: Option<MergeMessage>,
    pub merge: Option<MergeMessage>,
}

/// A message in a slot the merge does not write.
pub(crate) const MERGE_SLOT_UNUSED: &str =
    "The message was given for a commit this merge doesn't write.";

/// The message-shape checks every merge runs before its provider is detected. The
/// title is the one piece that rides argv on GitHub, hence its length cap.
pub(crate) fn validate_merge_message(m: &MergeMessage) -> AppResult<()> {
    if m.title.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "The commit title can't be empty.".into(),
        ));
    }
    if m.title.contains(['\n', '\r', '\0']) || m.body.contains('\0') {
        return Err(AppError::InvalidArgument(
            "The commit title must be a single line, and the message can't contain a NUL character."
                .into(),
        ));
    }
    let n = m.title.chars().count();
    if n > 1024 {
        return Err(AppError::InvalidArgument(format!(
            "The commit title is too long ({n} characters; the limit is 1,024)."
        )));
    }
    Ok(())
}

/// A message body as it is sent: CRLF to LF, every leading newline dropped, trailing
/// whitespace trimmed. The dialog's `normalizeBody` mirrors this exactly.
pub(crate) fn normalize_merge_body(body: &str) -> String {
    body.replace("\r\n", "\n")
        .trim_start_matches('\n')
        .trim_end()
        .to_string()
}

/// The one-string form GitLab and Bitbucket take: the trimmed title, then a blank line
/// and the normalised body when it is non-empty.
pub(crate) fn merge_message_text(m: &MergeMessage) -> String {
    let title = m.title.trim();
    let body = normalize_merge_body(&m.body);
    if body.is_empty() {
        title.to_string()
    } else {
        format!("{title}\n\n{body}")
    }
}

/// Splits a forge's one-string message into title and body; `None` without a title.
pub(crate) fn split_merge_message(text: &str) -> Option<MergeMessage> {
    let text = text.replace("\r\n", "\n");
    let (first, rest) = text.split_once('\n').unwrap_or((text.as_str(), ""));
    let title = first.trim();
    if title.is_empty() {
        return None;
    }
    Some(MergeMessage {
        title: title.to_string(),
        body: normalize_merge_body(rest),
    })
}

/// The slot check for forges that write at most one commit (GitHub, Bitbucket). Its
/// caller has already refused every strategy name it doesn't accept; `no_commit` holds
/// that forge's names for a merge that writes no commit of its own.
pub(crate) fn single_commit_message(
    strategy: &str,
    no_commit: &[&str],
    messages: MergeMessages,
) -> AppResult<Option<MergeMessage>> {
    let MergeMessages { squash, merge } = messages;
    let unused = || AppError::InvalidArgument(MERGE_SLOT_UNUSED.into());
    match strategy {
        "squash" if merge.is_some() => Err(unused()),
        "squash" => Ok(squash),
        "merge" if squash.is_some() => Err(unused()),
        "merge" => Ok(merge),
        _ if squash.is_none() && merge.is_none() => Ok(None),
        s if no_commit.contains(&s) => Err(AppError::InvalidArgument(
            "This merge method writes no commit of its own, so it can't take a commit message."
                .into(),
        )),
        // Unreachable through either caller; fails closed without naming a strategy.
        _ => Err(unused()),
    }
}

/// The refusal of a custom message that can't be tied to a head; `noun` names the
/// forge's item ("pull request" or "merge request").
pub(crate) fn unbound_message_refusal(noun: &str) -> AppError {
    AppError::InvalidArgument(format!(
        "This edited message couldn't be tied to the {noun}'s current commits, so nothing was merged. Reload it and merge again."
    ))
}

/// A custom message on GitHub (`provider` None) needs a full 40-hex head id and on GitLab
/// a non-blank `sha` (GitLab would refuse a blank one only after the merge's settings
/// update went out), so it only lands on the commits it was written for. Bitbucket has no
/// head check and is exempt; so is a merge without a message. Pure: it reads only the
/// provider already detected from local config.
pub(crate) fn merge_head_refusal(
    provider: Option<Provider>,
    messages: &MergeMessages,
    sha: Option<&str>,
) -> AppResult<()> {
    if messages.squash.is_none() && messages.merge.is_none() {
        return Ok(());
    }
    match provider {
        Some(Provider::Bitbucket) => Ok(()),
        Some(Provider::GitLab) if sha.is_some_and(|s| !s.trim().is_empty()) => Ok(()),
        Some(Provider::GitLab) => Err(unbound_message_refusal("merge request")),
        _ if sha.is_some_and(crate::github::pr::is_github_head_oid) => Ok(()),
        _ => Err(unbound_message_refusal("pull request")),
    }
}

/// Merge a merge/pull request. GitHub delegates to `gh pr merge`, which sends `sha` as a
/// head guard only with a custom message; GitLab merges via `glab` (merge/squash only),
/// sending `sha` whenever it is non-empty. A custom message on GitHub or GitLab needs
/// `sha` and is refused without one (see [`merge_head_refusal`]); Bitbucket has no head
/// check and drops it. `strategy` is merge/squash/rebase; rebase is GitHub-only. An
/// absent message leaves the forge's default, and one the merge can't use is refused
/// before anything is written.
///
/// `cleanup_warning` on the returned [`PrMergeOutcome`](crate::github::pr::PrMergeOutcome)
/// means the merge was accepted with a caveat: the PR merged but post-merge branch
/// cleanup failed, or (`queued`) the merge isn't confirmed landed (a merge queue took it,
/// it lands once its requirements pass, or GitHub hadn't reported it merged yet) and any
/// requested cleanup was skipped. Every caveat is GitHub-only: GitLab and Bitbucket fold
/// branch deletion into the server-side merge and have no merge queue here. A merge
/// FAILURE is still an `Err`.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // one flat arg per form field, IPC-shaped
pub async fn forge_pr_merge(
    repo_path: String,
    number: u64,
    strategy: String,
    delete_branch: bool,
    sha: Option<String>,
    lens: Option<String>,
    squash_message: Option<MergeMessage>,
    merge_message: Option<MergeMessage>,
) -> AppResult<crate::github::pr::PrMergeOutcome> {
    for m in [&squash_message, &merge_message].into_iter().flatten() {
        validate_merge_message(m)?;
    }
    let messages = MergeMessages {
        squash: squash_message,
        merge: merge_message,
    };
    let provider = detect_non_github(&repo_path).await.map(|(p, _)| p);
    merge_head_refusal(provider, &messages, sha.as_deref())?;
    match provider {
        Some(Provider::GitLab) => gitlab::merge_mr(
            &repo_path,
            number,
            &strategy,
            delete_branch,
            sha.as_deref(),
            &messages,
        )
        .await
        .map(|()| crate::github::pr::PrMergeOutcome::default()),
        // Bitbucket has no expected-hash guard, so `sha` is dropped.
        Some(Provider::Bitbucket) => {
            bitbucket::merge_pr(&repo_path, number, &strategy, delete_branch, messages)
                .await
                .map(|()| crate::github::pr::PrMergeOutcome::default())
        }
        _ => {
            crate::github::pr::gh_pr_merge(
                repo_path,
                number,
                strategy,
                delete_branch,
                sha,
                lens,
                messages,
            )
            .await
        }
    }
}

/// The commits a merge with `strategy` would write and each one's default message,
/// read for the merge dialog. An empty `commits` (with its `reason`) means the merge
/// writes no commit that could take a message, so `forge_pr_merge` refuses one.
#[tauri::command]
pub async fn forge_pr_merge_message_defaults(
    repo_path: String,
    number: u64,
    strategy: String,
    lens: Option<String>,
) -> AppResult<MergeMessageDefaults> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::mr_merge_message_defaults(&repo_path, number, &strategy).await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::merge_message_defaults(&repo_path, number, &strategy).await
        }
        _ => {
            crate::github::pr::gh_pr_merge_message_defaults(
                &repo_path,
                number,
                &strategy,
                lens.as_deref(),
            )
            .await
        }
    }
}

/// A repo's issues, behind the provider abstraction. GitHub delegates to the
/// existing `gh issue list`; GitLab maps `glab` issues onto the same neutral
/// [`IssueInfo`](crate::github::issue::IssueInfo). `state` is `"open"` or
/// `"closed"`.
#[tauri::command]
pub async fn forge_issue_list(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<Vec<crate::github::issue::IssueInfo>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::list_issues(&repo_path, &state, limit, filter.as_ref()).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::list_issues(&repo_path, &state, limit, lens, filter).await,
    }
}

/// One [`forge_issue_list_page`] answer: the rows plus whether a read horizon cut
/// them, the issue twin of [`PrListPage`].
#[derive(serde::Serialize)]
pub struct IssueListPage {
    pub rows: Vec<crate::github::issue::IssueInfo>,
    /// True only when a GitLab unfiltered issue walk stopped at its row horizon short
    /// of the requested limit; GitHub and every filtered read say false. Like
    /// [`PrListPage::capped`], it never proves older rows exist.
    pub capped: bool,
}

/// [`forge_issue_list`] with the cap flag the Issues panel needs to tell a
/// horizon-limited page from a complete one. Same arguments and provider arms.
#[tauri::command]
pub async fn forge_issue_list_page(
    repo_path: String,
    state: String,
    limit: Option<u32>,
    lens: Option<String>,
    filter: Option<model::RemoteListFilter>,
) -> AppResult<IssueListPage> {
    let (rows, capped) = match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::list_issues_page(&repo_path, &state, limit, filter.as_ref()).await?
        }
        Some((Provider::Bitbucket, _)) => {
            return Err(AppError::InvalidArgument(
                "Bitbucket issues aren't supported yet.".into(),
            ));
        }
        _ => (
            github::list_issues(&repo_path, &state, limit, lens, filter).await?,
            false,
        ),
    };
    Ok(IssueListPage { rows, capped })
}

/// Full details for one issue's read view, behind the abstraction.
#[tauri::command]
pub async fn forge_issue_view(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueDetails> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::view_issue(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::view_issue(&repo_path, number, lens).await,
    }
}

/// The issue's activity timeline — label, assignee and milestone changes,
/// cross-references and links, state changes — behind the abstraction, on the same
/// neutral `ForgeTimelineEventOut` union as the PR read. GitHub maps
/// `timelineItems`; GitLab maps its resource label/state/milestone events plus the
/// assignment/reference/lock system notes. Events sort oldest→newest.
#[tauri::command]
pub async fn forge_issue_timeline(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<Vec<crate::forge::model::ForgeTimelineEventOut>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::issue_timeline(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::issue_timeline(&repo_path, number, lens).await,
    }
}

/// A repo's CI runs, behind the provider abstraction. GitHub delegates to
/// `gh api repos/{slug}/actions/runs` via `gh_run_page`; GitLab maps `glab` pipelines
/// and Bitbucket maps `bitbucket::list_runs` onto the same neutral
/// [`WorkflowRun`](crate::github::actions::WorkflowRun).
/// `limit` caps the count; `branch` optionally scopes to one ref.
#[tauri::command]
pub async fn forge_ci_run_list(
    repo_path: String,
    limit: u32,
    branch: Option<String>,
) -> AppResult<Vec<crate::github::actions::WorkflowRun>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::list_runs(&repo_path, limit, branch).await,
        Some((Provider::Bitbucket, _)) => bitbucket::list_runs(&repo_path, limit, branch).await,
        _ => github::list_runs(&repo_path, limit, branch).await,
    }
}

/// One PAGE of a repo's CI runs, behind the provider abstraction — the whole run
/// history is reachable through it, unlike [`forge_ci_run_list`]'s newest-page-only
/// read. `page` is 1-based; `limit` is clamped to 1..=100 by each provider arm.
/// `total_count` is present only where the provider reports one (GitHub always,
/// Bitbucket usually, GitLab never), so a consumer must treat `None` as unknown
/// rather than zero. `filters` narrows the page server-side (a facet a provider can't
/// honour is refused); `branch` stays for callers that pass only it, and a non-empty
/// `filters.branch` wins over it.
#[tauri::command]
pub async fn forge_ci_run_page(
    repo_path: String,
    limit: u32,
    page: u32,
    branch: Option<String>,
    filters: Option<crate::github::actions::RunFilters>,
) -> AppResult<crate::github::actions::CiRunPage> {
    let page = page.max(1);
    let filters = crate::github::actions::merge_branch(branch, filters);
    crate::github::actions::validate_run_filters(&filters)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::run_page(&repo_path, limit, page, filters).await,
        Some((Provider::Bitbucket, _)) => {
            bitbucket::run_page(&repo_path, limit, page, filters).await
        }
        _ => github::run_page(&repo_path, limit, page, filters).await,
    }
}

/// Parse a CI run/job id out of its wire form; `kind` names it in the error
/// ("run" / "job"). Every CI id PARAM rides the wire as a string — JS clients lose
/// integer precision past 2^53 — while the provider arms that take a numeric id
/// address it as u64 (Bitbucket job logs ride a separate UUID path). Response ids
/// stay raw JSON numbers (see actions.rs).
fn parse_ci_id(kind: &str, raw: &str) -> AppResult<u64> {
    raw.parse()
        .map_err(|_| AppError::InvalidArgument(format!("Invalid {kind} id: {raw}")))
}

/// One CI run with its jobs, behind the abstraction.
#[tauri::command]
pub async fn forge_ci_run_view(
    repo_path: String,
    run_id: String,
) -> AppResult<crate::github::actions::RunDetail> {
    let run_id = parse_ci_id("run", &run_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::view_run(&repo_path, run_id).await,
        Some((Provider::Bitbucket, _)) => bitbucket::view_run(&repo_path, run_id).await,
        _ => github::view_run(&repo_path, run_id).await,
    }
}

/// The failed jobs' logs for one CI run, behind the abstraction.
#[tauri::command]
pub async fn forge_ci_run_failed_logs(repo_path: String, run_id: String) -> AppResult<String> {
    let run_id = parse_ci_id("run", &run_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::run_failed_logs(&repo_path, run_id).await,
        Some((Provider::Bitbucket, _)) => bitbucket::run_failed_logs(&repo_path, run_id).await,
        _ => github::run_failed_logs(&repo_path, run_id).await,
    }
}

/// One CI job's log, behind the abstraction.
#[tauri::command]
pub async fn forge_ci_job_logs(repo_path: String, job_id: String) -> AppResult<String> {
    let job_id = parse_ci_id("job", &job_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::job_logs(&repo_path, job_id).await,
        // Bitbucket steps are addressed by braced UUID, not a numeric id — the
        // frontend fetches their logs via `forge_bb_step_logs` using RunJob.logRef.
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket step logs are fetched by step reference.".into(),
        )),
        _ => github::job_logs(&repo_path, job_id).await,
    }
}

/// Re-run a finished CI run, behind the abstraction. GitHub re-runs all jobs or
/// (`failed`) just failed ones; GitLab retries failed and canceled jobs only,
/// ignoring `failed` (the UI offers only retry there; "re-run all" stays
/// GitHub-only). The lens is honored by the GitHub arm only.
#[tauri::command]
pub async fn forge_ci_run_rerun(
    repo_path: String,
    run_id: String,
    failed: bool,
    lens: Option<String>,
) -> AppResult<()> {
    let run_id = parse_ci_id("run", &run_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::retry_run(&repo_path, run_id).await,
        // Bitbucket has no rerun-failed-only; a re-run re-triggers the run's branch.
        Some((Provider::Bitbucket, _)) => bitbucket::rerun_run(&repo_path, run_id).await,
        _ => github::rerun_run(&repo_path, run_id, failed, lens).await,
    }
}

/// Re-run one CI job: GitHub includes its dependents; GitLab retries that job
/// alone. Bitbucket steps have no retry endpoint. The lens is honored by the
/// GitHub arm only.
#[tauri::command]
pub async fn forge_ci_job_rerun(
    repo_path: String,
    job_id: String,
    lens: Option<String>,
) -> AppResult<()> {
    let job_id = parse_ci_id("job", &job_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::retry_job(&repo_path, job_id).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Re-running a single job is GitHub/GitLab-only — Bitbucket pipeline steps have no retry endpoint.".into(),
        )),
        _ => github::rerun_job(&repo_path, job_id, lens).await,
    }
}

/// Approve a CI run GitHub is withholding pending maintainer approval (the gate on
/// a first-time contributor's fork PR). GitHub-only: GitDesktop surfaces run
/// approval nowhere else, so the other providers refuse rather than guess.
#[tauri::command]
pub async fn forge_ci_run_approve(
    repo_path: String,
    run_id: String,
    lens: Option<String>,
) -> AppResult<()> {
    let run_id = parse_ci_id("run", &run_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "Approving held runs is GitHub-only — GitDesktop has no run approval for GitLab pipelines.".into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Approving held runs is GitHub-only — GitDesktop has no run approval for Bitbucket pipelines.".into(),
        )),
        _ => crate::github::actions::gh_run_approve(repo_path, run_id, lens).await,
    }
}

/// Cancel an in-flight CI run, behind the abstraction.
#[tauri::command]
pub async fn forge_ci_run_cancel(repo_path: String, run_id: String) -> AppResult<()> {
    let run_id = parse_ci_id("run", &run_id)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::cancel_run(&repo_path, run_id).await,
        Some((Provider::Bitbucket, _)) => bitbucket::cancel_run(&repo_path, run_id).await,
        _ => github::cancel_run(&repo_path, run_id).await,
    }
}

/// Manually start a CI run, behind the abstraction. GitHub dispatches `workflow`
/// (id or file name) on `git_ref` with `inputs`; GitLab runs a new pipeline on the
/// ref with `inputs` as CI/CD variables — it has no per-workflow dispatch, so the
/// GitLab arm ignores `workflow` (the UI sends it empty there).
#[tauri::command]
pub async fn forge_ci_dispatch(
    repo_path: String,
    workflow: String,
    git_ref: String,
    inputs: std::collections::HashMap<String, String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::run_pipeline(&repo_path, &git_ref, &inputs).await,
        // Bitbucket triggers a branch pipeline; a non-empty `workflow` names a CUSTOM
        // pipeline (via a selector on the target), and `inputs` become pipeline variables.
        Some((Provider::Bitbucket, _)) => {
            bitbucket::dispatch_ci(&repo_path, &workflow, &git_ref, &inputs).await
        }
        _ => github::dispatch_ci(&repo_path, &workflow, &git_ref, inputs).await,
    }
}

/// The open fork PR whose head `branch` already contains, if any — what tells the
/// publish path that pushing this branch means pushing to a contributor's fork.
/// GitHub-only: it's the only provider where a PR's head can live in a repository
/// the maintainer doesn't own but may still push to.
#[tauri::command]
pub async fn forge_detect_fork_pr_for_branch(
    repo_path: String,
    branch: String,
) -> AppResult<Option<crate::github::pr::ForkPrMatch>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab | Provider::Bitbucket, _)) => Ok(None),
        _ => crate::github::pr::detect_fork_pr_for_branch(&repo_path, &branch).await,
    }
}

/// Normalize a remote URL to `(host, path)` for identity comparison — the same
/// fork is reachable as `https://…/o/r`, `https://…/o/r.git`, or a differently-cased
/// host, and all three name one remote.
pub(crate) fn remote_identity(url: &str) -> Option<(String, String)> {
    Some((remote_host(url)?, remote_path(url)?))
}

/// A fork's clone URL, spliced from `origin_url`: only the `owner/repo` path is
/// replaced, so scheme, userinfo, host and PORT all survive — deriving from a bare
/// host would drop `:8443` and collapse `ssh://` to scp form, yielding a remote git
/// adds happily and can never reach. `.git` rides along only when origin had it.
/// Userinfo carries over deliberately, embedded credential included: origin already
/// stores that secret in the same `.git/config`, and dropping it would break a
/// token-authed origin's fork remote.
pub(crate) fn fork_url_from_origin(origin_url: &str, owner: &str, repo: &str) -> Option<String> {
    let trimmed = origin_url.trim();
    let path = remote_path(trimmed)?;
    // `remote_path` trims trailing slashes then a `.git` suffix, so undoing both
    // leaves the path as an exact tail — no re-parsing of the URL grammar here.
    let body = trimmed.trim_end_matches('/');
    let (body, suffix) = match body.strip_suffix(".git") {
        Some(b) => (b, ".git"),
        None => (body, ""),
    };
    let start = body.len().checked_sub(path.len())?;
    if body.get(start..)? != path {
        return None;
    }
    Some(format!("{}{owner}/{repo}{suffix}", &body[..start]))
}

/// The name of a remote pointing at `owner/repo` on origin's host, adding one if
/// none exists. Idempotent: a second call finds the remote it added and returns
/// the same name.
///
/// The fork URL is spliced from ORIGIN's own URL ([`fork_url_from_origin`]) so the
/// new remote authenticates the way the repo already does. An existing remote whose
/// URL matches wins over the name derivation, so a user's own `fork`/`contrib`
/// remote is reused instead of duplicated.
#[tauri::command]
pub async fn forge_ensure_fork_remote(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    owner: String,
    repo: String,
) -> AppResult<String> {
    forge_ensure_fork_remote_core(&state, repo_path, owner, repo).await
}

pub(crate) async fn forge_ensure_fork_remote_core(
    state: &crate::state::AppState,
    repo_path: String,
    owner: String,
    repo: String,
) -> AppResult<String> {
    validate_owner(&owner)?;
    validate_repo_name(&repo)?;
    let origin_url =
        crate::git::remote::git_remote_url(repo_path.clone(), "origin".to_string()).await?;
    let Some(fork_url) = fork_url_from_origin(&origin_url, &owner, &repo) else {
        return Err(AppError::InvalidArgument(
            "This repository's 'origin' URL has no repository path to derive a fork URL from."
                .into(),
        ));
    };
    let want = remote_identity(&fork_url);

    let names = crate::git::remote::git_remotes(repo_path.clone()).await?;
    for name in &names {
        let Ok(url) = crate::git::remote::git_remote_url(repo_path.clone(), name.clone()).await
        else {
            continue;
        };
        if want.is_some() && remote_identity(&url) == want {
            return Ok(name.clone());
        }
    }

    // The URL isn't configured yet, so pick a free name: the owner, else an
    // `-fork` suffix. Both taken by OTHER URLs means the user has to resolve it —
    // silently retargeting one of theirs would break their remote.
    let suffixed = format!("{owner}-fork");
    let taken = |name: &str| names.iter().any(|n| n == name);
    let name = match (taken(&owner), taken(&suffixed)) {
        (true, true) => {
            return Err(AppError::InvalidArgument(format!(
                "The remote names '{owner}' and '{suffixed}' are both taken by other URLs — \
                 rename or remove one, then try again."
            )));
        }
        (true, false) => suffixed,
        (false, true) => owner,
        // A remote named like the folder a local branch lives under can give a tracking ref
        // that branch's short name, which git then calls ambiguous.
        (false, false) if has_branch_under(&repo_path, &owner).await? => suffixed,
        (false, false) => owner,
    };
    crate::git::remote::git_remote_add_core(state, repo_path, name.clone(), fork_url).await?;
    Ok(name)
}

/// Whether a local branch lives under `<folder>/`, in any letter case: a disk that folds
/// case reads another case's tracking ref for it too.
async fn has_branch_under(repo_path: &str, folder: &str) -> AppResult<bool> {
    let under = format!("{folder}/");
    let branches = crate::git::branches::stored_branch_names(repo_path).await?;
    Ok(branches.iter().any(|branch| {
        branch
            .get(..under.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(&under))
    }))
}

/// A repo's releases (list view), behind the provider abstraction. GitHub delegates
/// to `gh release list`; GitLab maps `glab` releases onto the same neutral
/// [`ReleaseInfo`](crate::github::release::ReleaseInfo).
#[tauri::command]
pub async fn forge_release_list(
    repo_path: String,
) -> AppResult<Vec<crate::github::release::ReleaseInfo>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::list_releases(&repo_path).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => github::list_releases(&repo_path).await,
    }
}

/// Full details for one release's read view, by its tag, behind the abstraction.
#[tauri::command]
pub async fn forge_release_view(
    repo_path: String,
    tag: String,
) -> AppResult<crate::github::release::ReleaseDetails> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::view_release(&repo_path, &tag).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => github::view_release(&repo_path, &tag).await,
    }
}

/// Publish a release, behind the abstraction; returns its web URL. The
/// draft / prerelease / latest toggles are GitHub concepts — GitLab has none of
/// the three, so its arm drops them (the create dialog hides those fields there,
/// like the issue dialog's milestone/type).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_release_create(
    repo_path: String,
    tag: String,
    title: String,
    notes: String,
    target: String,
    prerelease: bool,
    draft: bool,
    latest: bool,
) -> AppResult<String> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::create_release(&repo_path, &tag, &title, &notes, &target).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => {
            github::create_release(
                &repo_path, &tag, &title, &notes, &target, prerelease, draft, latest,
            )
            .await
        }
    }
}

/// Edit a release's title/notes (GitHub also its draft/prerelease/latest state),
/// behind the abstraction. The GitLab arm drops the GitHub-only toggles. Empty
/// notes keep the release's notes unless `clear_notes` is `Some(true)`, which
/// empties them; with non-empty notes it is ignored.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_release_save(
    repo_path: String,
    tag: String,
    title: String,
    notes: String,
    prerelease: bool,
    draft: bool,
    latest: Option<bool>,
    clear_notes: Option<bool>,
) -> AppResult<()> {
    let clear = clear_notes.unwrap_or(false);
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_release(&repo_path, &tag, &title, &notes, clear).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => {
            github::edit_release(
                &repo_path, &tag, &title, &notes, prerelease, draft, latest, clear,
            )
            .await
        }
    }
}

/// [`forge_release_save`] without the clear signal, for the MCP server, whose
/// `update_release` reads empty notes as "leave them unchanged".
pub async fn forge_release_edit(
    repo_path: String,
    tag: String,
    title: String,
    notes: String,
    prerelease: bool,
    draft: bool,
    latest: Option<bool>,
) -> AppResult<()> {
    forge_release_save(
        repo_path, tag, title, notes, prerelease, draft, latest, None,
    )
    .await
}

/// Sync a release's `latest.json` updater manifest to the edited notes. GitHub-only —
/// not for want of release assets (GitLab has those), but because the Tauri updater
/// feed this app ships is a `latest.json` attached to a GitHub release; a GitLab
/// release simply isn't where any installed app looks for its update.
#[tauri::command]
pub async fn forge_release_sync_updater_notes(
    repo_path: String,
    tag: String,
    notes: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "The updater manifest is published on GitHub releases only.".into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => crate::github::release::gh_release_sync_updater_notes(&repo_path, &tag, &notes).await,
    }
}

/// Delete a release (optionally its git tag too), behind the abstraction.
#[tauri::command]
pub async fn forge_release_delete(
    repo_path: String,
    tag: String,
    cleanup_tag: bool,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::delete_release(&repo_path, &tag, cleanup_tag).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => github::delete_release(&repo_path, &tag, cleanup_tag).await,
    }
}

/// Upload a file as a release asset, behind the abstraction. GitHub attaches a
/// binary; GitLab uploads to the project and links it as a release asset (its
/// assets are links, so the row renders as a link — no size/download stats).
#[tauri::command]
pub async fn forge_release_upload_asset(
    repo_path: String,
    tag: String,
    file_path: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::upload_release_asset(&repo_path, &tag, &file_path).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => github::upload_release_asset(&repo_path, &tag, &file_path).await,
    }
}

/// Delete a release asset by its display name, behind the abstraction. GitLab
/// assets are links with server-side ids, so its arm resolves the name to the
/// link id first.
#[tauri::command]
pub async fn forge_release_delete_asset(
    repo_path: String,
    tag: String,
    asset_name: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::delete_release_asset(&repo_path, &tag, &asset_name).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket releases aren't supported yet.".into(),
        )),
        _ => github::delete_release_asset(&repo_path, &tag, &asset_name).await,
    }
}

/// Post a comment on an issue, behind the provider abstraction. GitHub delegates to
/// `gh issue comment`; GitLab posts a note via `glab`.
#[tauri::command]
pub async fn forge_issue_comment(
    repo_path: String,
    number: u64,
    body: String,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<crate::attachments::CommentOutcome> {
    let detected = detect_non_github(&repo_path).await;
    let attachments = crate::attachments::normalize(attachments);
    // Every attachment check runs here, before any arm posts: `attach_gate_verdict`,
    // then `post_checks` on the staged files.
    // Bitbucket keeps its issues refusal first, so its arm below answers either way.
    if attachments.is_some() {
        match detected {
            Some((Provider::Bitbucket, _)) => {}
            Some((Provider::GitLab, _)) => {
                refuse_empty_comment(&body)?;
                let staged = gitlab::glab_attach_checks(&body, attachments, false).await?;
                if let Some(s) = staged {
                    let tail = format!("issues/{number}/notes");
                    return gitlab::post_note_with_images(&repo_path, &tail, &body, &s).await;
                }
            }
            _ => {
                refuse_empty_comment(&body)?;
                crate::github::lens_remote(lens.as_deref())?;
                let staged =
                    crate::github::pr::gh_attach_checks(&repo_path, &body, attachments, false)
                        .await?;
                return github::comment_issue(&repo_path, number, &body, lens, staged).await;
            }
        }
    }
    match detected {
        Some((Provider::GitLab, _)) => gitlab::comment_issue(&repo_path, number, &body).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => return github::comment_issue(&repo_path, number, &body, lens, None).await,
    }?;
    Ok(Default::default())
}

/// Edit an issue conversation comment's body, behind the abstraction. GitHub edits
/// the IssueComment node (the same mutation the PR path uses); GitLab PUTs the
/// issue note; Bitbucket's tracker is being retired, so its arm errors. Gated on
/// `implemented.issueCommentEdit` (GitLab true; Bitbucket false; GitHub true).
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_issue_edit_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
    body: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_issue_comment(&repo_path, number, &comment_id, &body).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::edit_comment(&repo_path, &comment_id, &body).await,
    }
}

/// Delete an issue conversation comment, behind the abstraction. Same `comment_id`
/// carriage as `forge_issue_edit_comment`; Bitbucket's arm errors.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_issue_delete_comment(
    repo_path: String,
    number: u64,
    comment_id: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::delete_issue_comment(&repo_path, number, &comment_id).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::delete_comment(&repo_path, &comment_id).await,
    }
}

/// An issue close reason, in the API's spelling (`completed` / `not_planned`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    Completed,
    NotPlanned,
}

impl CloseReason {
    /// Accepts the two API spellings, with an empty reason meaning `Completed`;
    /// anything else is refused.
    pub fn parse(reason: &str) -> AppResult<Self> {
        match reason {
            "" | "completed" => Ok(Self::Completed),
            "not_planned" => Ok(Self::NotPlanned),
            _ => Err(AppError::InvalidArgument(format!(
                "unknown close reason: {reason}"
            ))),
        }
    }

    pub fn as_api_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::NotPlanned => "not_planned",
        }
    }
}

/// Close an issue, behind the abstraction.
#[tauri::command]
pub async fn forge_issue_close(
    repo_path: String,
    number: u64,
    reason: String,
    lens: Option<String>,
) -> AppResult<()> {
    forge_issue_close_outcome(repo_path, number, reason, lens)
        .await
        .map(|_| ())
}

/// What an issue close did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IssueCloseOutcome {
    /// Closed now, with the reason the close recorded (`None` where the forge has no
    /// close reason).
    Closed(Option<CloseReason>),
    /// Already closed: nothing was written, and its existing reason is untouched.
    AlreadyClosed,
}

/// Closes an issue and reports what the close did. The reason parses before the
/// provider dispatch, so every forge refuses the same input. The GitLab arm never
/// receives the reason: GitLab has no close reason to record.
pub async fn forge_issue_close_outcome(
    repo_path: String,
    number: u64,
    reason: String,
    lens: Option<String>,
) -> AppResult<IssueCloseOutcome> {
    let reason = CloseReason::parse(&reason)?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::close_issue(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::close_issue(&repo_path, number, reason, lens).await,
    }
}

/// Reopen a closed issue, behind the abstraction.
#[tauri::command]
pub async fn forge_issue_reopen(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    forge_issue_reopen_outcome(repo_path, number, lens)
        .await
        .map(|_| ())
}

/// What an issue reopen did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IssueReopenOutcome {
    Reopened,
    /// Already open: nothing was written.
    AlreadyOpen,
}

/// Reopens an issue and reports what the reopen did.
pub async fn forge_issue_reopen_outcome(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<IssueReopenOutcome> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::reopen_issue(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::reopen_issue(&repo_path, number, lens).await,
    }
}

/// Edit an issue's title/body, behind the abstraction — the shared edit dialog.
/// GitHub PATCHes the issue; GitLab PUTs title/description. With `attachments`,
/// GitHub runs `gh issue edit --attach` and may return a partial save
/// (`failedAttachments`, `body`); GitLab uploads first and saves all or nothing.
#[tauri::command]
pub async fn forge_issue_edit(
    repo_path: String,
    number: u64,
    title: String,
    body: String,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<crate::attachments::EditOutcome> {
    let detected = detect_non_github(&repo_path).await;
    let attachments = crate::attachments::normalize(attachments);
    // Bitbucket keeps its issues refusal first, so its arm below answers either way.
    if attachments.is_some() {
        match detected {
            Some((Provider::Bitbucket, _)) => {}
            Some((Provider::GitLab, _)) => {
                refuse_empty_title(&title, "an issue title is required")?;
                let staged = gitlab::glab_attach_checks(&body, attachments, false).await?;
                if let Some(s) = staged {
                    let verb = gitlab::UploadVerb::Saved;
                    let enc = gitlab::encode_project(&gitlab::project_path(&repo_path).await?);
                    let body = gitlab::body_with_uploads(&repo_path, &enc, &body, &s, verb).await?;
                    gitlab::edit_issue_in(&repo_path, &enc, number, &title, &body).await?;
                    crate::attachments::release_posted(&s, &[]).await;
                    return Ok(Default::default());
                }
            }
            _ => {
                refuse_empty_title(&title, "an issue title is required")?;
                crate::github::lens_remote(lens.as_deref())?;
                let staged =
                    crate::github::pr::gh_attach_checks(&repo_path, &body, attachments, false)
                        .await?;
                return github::edit_issue(&repo_path, number, &title, &body, lens, staged).await;
            }
        }
    }
    match detected {
        Some((Provider::GitLab, _)) => gitlab::edit_issue(&repo_path, number, &title, &body).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => return github::edit_issue(&repo_path, number, &title, &body, lens, None).await,
    }?;
    Ok(Default::default())
}

/// Lock an issue's conversation, behind the abstraction. GitHub locks with an
/// optional reason; GitLab's `discussion_locked` has none, so its arm ignores
/// `reason` (the UI hides the reason submenu per provider — a stray reason must
/// not fail the lock).
#[tauri::command]
pub async fn forge_issue_lock(
    repo_path: String,
    number: u64,
    reason: Option<String>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::lock_issue(&repo_path, number, true).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::lock_issue(&repo_path, number, reason, lens).await,
    }
}

/// Unlock an issue's conversation, behind the abstraction.
#[tauri::command]
pub async fn forge_issue_unlock(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::lock_issue(&repo_path, number, false).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::unlock_issue(&repo_path, number, lens).await,
    }
}

/// Transfer (GitHub) / move (GitLab) an issue to another repository, behind the
/// abstraction; returns the issue's new URL. `destination` is "owner/repo" on
/// GitHub, a full "group/name" project path on GitLab.
#[tauri::command]
pub async fn forge_issue_transfer(
    repo_path: String,
    number: u64,
    destination: String,
    lens: Option<String>,
) -> AppResult<String> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::move_issue(&repo_path, number, &destination).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::transfer_issue(&repo_path, number, &destination, lens).await,
    }
}

/// Permanently delete an issue, behind the abstraction. Both providers restrict
/// this server-side (GitHub: admin/triage; GitLab: owner) — their errors
/// surface as-is.
#[tauri::command]
pub async fn forge_issue_delete(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::delete_issue(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::delete_issue(&repo_path, number, lens).await,
    }
}

/// The repo's open/active milestones for the milestone picker, behind the
/// abstraction. The neutral `Milestone.number` is GitHub's milestone number or
/// GitLab's GLOBAL milestone id — whichever key that provider's write takes.
#[tauri::command]
pub async fn forge_milestones(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::issue::Milestone>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::list_milestones(&repo_path).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket milestones aren't supported yet.".into(),
        )),
        _ => github::milestones(&repo_path, lens).await,
    }
}

/// Reactions for an issue + its comments, behind the abstraction. GitLab maps
/// award emoji onto the same shape (comments keyed by note id; GitHub keys them
/// by GraphQL node id — either way the id the thread already carries).
#[tauri::command]
pub async fn forge_issue_reactions(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueReactions> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::issue_reactions(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::issue_reactions(&repo_path, number, lens).await,
    }
}

/// Reactions for a merge/pull request + its comments, behind the abstraction.
#[tauri::command]
pub async fn forge_pr_reactions(
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<crate::github::issue::IssueReactions> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::mr_reactions(&repo_path, number).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket merge requests aren't supported yet.".into(),
        )),
        _ => github::pr_reactions(&repo_path, number, lens).await,
    }
}

/// Add the viewer's reaction, behind the abstraction. The subject is carried in
/// BOTH provider vocabularies (the shared-control different-identifiers rule):
/// GitHub uses `subject_id` (a GraphQL node id — body or comment) and ignores
/// `target`/`number`; GitLab uses `target` (`"issue"`/`"mr"`) + `number`, with
/// `subject_id` empty for the body or the note id for a comment. Discussions
/// (GitHub-only) ride the GitHub arm with `target: "discussion"`.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_add_reaction(
    repo_path: String,
    target: String,
    number: u64,
    subject_id: String,
    content: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            let note_id = (!subject_id.is_empty()).then_some(subject_id.as_str());
            gitlab::add_reaction(&repo_path, &target, number, note_id, &content).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket Cloud has no reactions.".into(),
        )),
        _ => github::add_reaction(&repo_path, &subject_id, &content).await,
    }
}

/// Remove the viewer's reaction, behind the abstraction (same subject carriage
/// as `forge_add_reaction`; GitLab resolves the award id server-side).
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
pub async fn forge_remove_reaction(
    repo_path: String,
    target: String,
    number: u64,
    subject_id: String,
    content: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            let note_id = (!subject_id.is_empty()).then_some(subject_id.as_str());
            gitlab::remove_reaction(&repo_path, &target, number, note_id, &content).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket Cloud has no reactions.".into(),
        )),
        _ => github::remove_reaction(&repo_path, &subject_id, &content).await,
    }
}

/// Set (or, with `None`, clear) an issue's milestone, behind the abstraction.
/// `milestone` is whatever `forge_milestones` returned as `number` for the
/// chosen entry.
#[tauri::command]
pub async fn forge_issue_set_milestone(
    repo_path: String,
    number: u64,
    milestone: Option<u64>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::set_issue_milestone(&repo_path, number, milestone).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => github::set_issue_milestone(&repo_path, number, milestone, lens).await,
    }
}

/// The repo's labels for the label picker, behind the abstraction. GitHub lists them
/// via GraphQL (each with a node id); GitLab lists project labels via `glab` (by name,
/// no id). Both walk every page to the `USER_LIST_*` bound; a list cut there comes
/// back unflagged. Used by both the issue and MR label pickers.
#[tauri::command]
pub async fn forge_repo_labels(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<Vec<crate::github::pr::RepoLabel>> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_labels(&repo_path).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket labels aren't supported yet.".into(),
        )),
        _ => github::repo_labels(&repo_path, lens).await,
    }
}

/// A refused duplicate label create on either forge. It holds no user text: the
/// frontend scans gh and glab messages for transport and rate-limit phrases, which a
/// label name could hold.
pub(crate) const LABEL_EXISTS: &str = "A label with that name already exists.";

/// A label create's inputs, checked before any spawn: the name trimmed, required and
/// free of commas, control characters and the Unicode line and paragraph separators
/// (GitHub refuses a comma with no message, GitLab accepts a line break, and either
/// would break a `Labels: a, b` line), the color exactly six ASCII hex digits without
/// `#`, and a blank description dropped.
pub(crate) fn label_create_input(
    name: &str,
    color: &str,
    description: Option<&str>,
) -> AppResult<(String, String, Option<String>)> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidArgument("a label name is required".into()));
    }
    if name
        .chars()
        .any(|c| matches!(c, ',' | '\u{2028}' | '\u{2029}') || c.is_control())
    {
        return Err(AppError::InvalidArgument(
            "a label name can't contain a comma, a line break or other control characters".into(),
        ));
    }
    if color.len() != 6 || !color.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::InvalidArgument(
            "a label color must be six hex digits, like d73a4a, without a leading #".into(),
        ));
    }
    let description = description
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    Ok((name.to_string(), color.to_string(), description))
}

/// Create a label, behind the abstraction, and return it in `forge_repo_labels`' shape
/// so the caller can add it to its list. GitHub creates on the repo the lens resolves
/// to; GitLab has no lens.
#[tauri::command]
pub async fn forge_create_label(
    repo_path: String,
    name: String,
    color: String,
    description: Option<String>,
    lens: Option<String>,
) -> AppResult<crate::github::pr::RepoLabel> {
    let (name, color, description) = label_create_input(&name, &color, description.as_deref())?;
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::create_label(&repo_path, &name, &color, description.as_deref()).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket labels aren't supported yet.".into(),
        )),
        _ => github::create_label(&repo_path, name, color, description, lens).await,
    }
}

/// Page size and page bound of the assignable-user, reviewer-candidate and label walks
/// on GitHub and GitLab. Bitbucket's walk keeps `bitbucket::BB_MAX_PAGES`.
pub(crate) const USER_LIST_PAGE_SIZE: usize = 100;
pub(crate) const USER_LIST_MAX_PAGES: usize = 10;
pub(crate) const USER_LIST_CEILING: usize = USER_LIST_PAGE_SIZE * USER_LIST_MAX_PAGES;

/// Walks a 1-based `page=N` list until a page comes back short or `max_pages` is spent.
/// The bool is "stopped at the bound with the last page full": the walk cannot prove the
/// list ended there, so it reports it cut. A failed page fails the whole walk. Pages
/// are awaited one at a time so the command future stays small.
///
/// `budget` (one page's own timeout) bounds the whole walk: it is checked before each
/// page after the first, and a spent budget fails the read as a timed-out page does.
/// A page in flight is never cancelled, so the worst case is the budget plus one page.
pub(crate) async fn walk_numbered_pages<T, F, Fut>(
    page_size: usize,
    max_pages: usize,
    budget: std::time::Duration,
    fetch_page: F,
) -> AppResult<(Vec<T>, bool)>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<T>>>,
{
    walk_numbered_pages_clocked(
        page_size,
        max_pages,
        budget,
        std::time::Instant::now,
        fetch_page,
    )
    .await
}

async fn walk_numbered_pages_clocked<T, F, Fut>(
    page_size: usize,
    max_pages: usize,
    budget: std::time::Duration,
    now: impl Fn() -> std::time::Instant,
    mut fetch_page: F,
) -> AppResult<(Vec<T>, bool)>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<T>>>,
{
    let start = now();
    let mut rows = Vec::new();
    for page in 1..=max_pages {
        if page > 1 && now().duration_since(start) >= budget {
            return Err(AppError::Timeout(budget.as_secs()));
        }
        let batch = fetch_page(page).await?;
        let full = batch.len() >= page_size;
        rows.extend(batch);
        if !full {
            return Ok((rows, false));
        }
    }
    Ok((rows, true))
}

/// The repo's assignable users for the assignee picker, behind the abstraction.
/// GitHub lists repo assignees (avatar login-derived); GitLab lists project members
/// (with their avatars). Returns the walked list with its `truncated` flag and the
/// provider's `ceiling`; nobody is excluded, the viewer included.
#[tauri::command]
pub async fn forge_assignable_users(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<model::ForgeUserList> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::assignable_users(&repo_path).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket assignees aren't supported yet.".into(),
        )),
        _ => github::assignable_users(&repo_path, lens).await,
    }
}

/// Add/remove labels on an issue or merge/pull request, behind the abstraction. A
/// SHARED control: GitHub keys labels by GraphQL node id (`add_ids`/`remove_ids` on
/// the `labelable_id`); GitLab keys them by name (`add_names`/`remove_names` on the
/// numeric `number`). `target` is `"issue"` or `"mr"`. The caller passes both id and
/// name deltas so each provider takes the pair it addresses by.
// No lens on the wire: the GitHub arm addresses by global node id (repo_path only
// picks the cwd/host) and the lens switcher is GitHub-only, so this write is
// lens-free by construction; lens support on another forge must thread one.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_edit_labels(
    repo_path: String,
    target: String,
    number: u64,
    labelable_id: String,
    add_ids: Vec<String>,
    remove_ids: Vec<String>,
    add_names: Vec<String>,
    remove_names: Vec<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::edit_labels(&repo_path, &target, number, &add_names, &remove_names).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket labels aren't supported yet.".into(),
        )),
        _ => {
            refuse_dropped_label_ids(&add_ids, &add_names, &remove_ids, &remove_names)?;
            github::edit_labels(&repo_path, &labelable_id, add_ids, remove_ids).await
        }
    }
}

pub(crate) const LABEL_ADD_IDS_MISSING: &str = "Some labels to add couldn't be matched to this repository's labels, so no labels were changed. Reload the labels and try again.";
pub(crate) const LABEL_REMOVE_IDS_MISSING: &str = "Some labels to remove couldn't be matched to this repository's labels, so no labels were changed. Reload the labels and try again.";

/// GitHub edits by node id, so a name the caller could not pair with an id would silently
/// drop out of the edit: fewer ids than names on either side refuses the whole edit unsent.
fn refuse_dropped_label_ids(
    add_ids: &[String],
    add_names: &[String],
    remove_ids: &[String],
    remove_names: &[String],
) -> AppResult<()> {
    if add_ids.len() < add_names.len() {
        return Err(AppError::InvalidArgument(LABEL_ADD_IDS_MISSING.into()));
    }
    if remove_ids.len() < remove_names.len() {
        return Err(AppError::InvalidArgument(LABEL_REMOVE_IDS_MISSING.into()));
    }
    Ok(())
}

/// Set an issue's assignees (the full desired set, by login), behind the abstraction.
/// GitHub PATCHes the issue with the login set; GitLab resolves logins→ids and PUTs
/// `assignee_ids`.
#[tauri::command]
pub async fn forge_issue_set_assignees(
    repo_path: String,
    number: u64,
    assignees: Vec<String>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::set_issue_assignees(&repo_path, number, &assignees).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket assignees aren't supported yet.".into(),
        )),
        _ => github::set_issue_assignees(&repo_path, number, assignees, lens).await,
    }
}

/// Set a merge/pull request's assignees, behind the abstraction. GitHub PRs are
/// issues under the hood, so the GitHub arm PATCHes the issues endpoint with the
/// login set (reusing the issue assignee-set path — a PR number is valid there);
/// GitLab resolves logins→ids and PUTs `assignee_ids`. Gated on
/// `implemented.mrAssignees` (GitHub true, GitLab true, Bitbucket false).
#[tauri::command]
pub async fn forge_mr_set_assignees(
    repo_path: String,
    number: u64,
    assignees: Vec<String>,
    lens: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            gitlab::set_mr_assignees(&repo_path, number, &assignees).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket assignees aren't supported yet.".into(),
        )),
        _ => github::set_issue_assignees(&repo_path, number, assignees, lens).await,
    }
}

/// Create an issue, behind the abstraction. GitHub sends the full field set; GitLab
/// takes everything but the org issue type (the dialog hides that picker). `milestone`
/// is whatever `forge_milestones` returned as `number`. With `attachments`, GitHub runs
/// `gh issue create --attach` and reports failed images and a failed follow-up
/// (`followupError`) on the created issue; GitLab uploads first and posts all or nothing.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_issue_create(
    repo_path: String,
    title: String,
    body: String,
    labels: Vec<String>,
    assignees: Vec<String>,
    milestone: Option<u64>,
    issue_type: Option<String>,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    use crate::attachments::created_outcome;
    let detected = detect_non_github(&repo_path).await;
    let attachments = crate::attachments::normalize(attachments);
    // Bitbucket keeps its issues refusal first, so its arm below answers either way.
    if attachments.is_some() {
        match detected {
            Some((Provider::Bitbucket, _)) => {}
            Some((Provider::GitLab, _)) => {
                refuse_empty_title(&title, "an issue title is required")?;
                let staged = gitlab::glab_attach_checks(&body, attachments, false).await?;
                if let Some(s) = staged {
                    let verb = gitlab::UploadVerb::Posted;
                    // Every lookup the create needs runs before the first upload, so a miss
                    // uploads nothing.
                    let enc = gitlab::encode_project(&gitlab::project_path(&repo_path).await?);
                    let ids = gitlab::create_assignee_ids(&repo_path, &enc, &assignees).await?;
                    let body = gitlab::body_with_uploads(&repo_path, &enc, &body, &s, verb).await?;
                    let pr = gitlab::create_issue_in(
                        &repo_path, &enc, &title, &body, &labels, &ids, milestone,
                    )
                    .await?;
                    return Ok(created_outcome(pr, Some(&s), Vec::new(), Ok(())).await);
                }
            }
            _ => {
                refuse_empty_title(&title, "an issue title is required")?;
                crate::github::lens_remote(lens.as_deref())?;
                let staged =
                    crate::github::pr::gh_attach_checks(&repo_path, &body, attachments, false)
                        .await?;
                return github::create_issue(
                    &repo_path, &title, &body, labels, assignees, milestone, issue_type, lens,
                    staged,
                )
                .await;
            }
        }
    }
    let pr = match detected {
        Some((Provider::GitLab, _)) => {
            gitlab::create_issue(&repo_path, &title, &body, &labels, &assignees, milestone).await
        }
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket issues aren't supported yet.".into(),
        )),
        _ => {
            return github::create_issue(
                &repo_path, &title, &body, labels, assignees, milestone, issue_type, lens, None,
            )
            .await;
        }
    }?;
    Ok(created_outcome(pr, None, Vec::new(), Ok(())).await)
}

/// The repo's web URL for "View on GitHub/GitLab", behind the abstraction.
#[tauri::command]
pub async fn forge_repo_url(repo_path: String, lens: Option<String>) -> AppResult<String> {
    match detect_non_github(&repo_path).await {
        // The remote lens is GitHub-fork-only in this app's model, so the other
        // two providers answer for their single repo whatever it says.
        Some((Provider::GitLab, _)) => gitlab::repo_url(&repo_path).await,
        Some((Provider::Bitbucket, _)) => bitbucket::repo_url(&repo_path).await,
        _ => github::repo_url(&repo_path, lens).await,
    }
}

/// Whether the signed-in viewer has starred this repo, behind the abstraction.
#[tauri::command]
pub async fn forge_repo_star_status(repo_path: String) -> AppResult<bool> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_star_status(&repo_path).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket repositories aren't supported yet.".into(),
        )),
        _ => github::repo_star_status(&repo_path).await,
    }
}

/// Star / unstar this repo, behind the abstraction.
#[tauri::command]
pub async fn forge_repo_set_star(repo_path: String, starred: bool) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_set_star(&repo_path, starred).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket repositories aren't supported yet.".into(),
        )),
        _ => github::repo_set_star(&repo_path, starred).await,
    }
}

// ── Fork activity (Insights) ─────────────────────────────────────────────────

/// The repo's most-recently-active forks plus the provider's total fork count, for
/// the Insights fork-activity card. Wired for all three providers.
#[tauri::command]
pub async fn forge_fork_activity(repo_path: String) -> AppResult<ForgeForkActivity> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::fork_activity(&repo_path).await,
        Some((Provider::Bitbucket, _)) => bitbucket::fork_activity(&repo_path).await,
        _ => github::fork_activity(&repo_path).await,
    }
}

/// The card's totals — `(total_count, default_branch)` — from the provider's repo
/// object, which GitHub and GitLab spell identically (`forks_count`,
/// `default_branch`). An absent or unparsed object yields `(None, None)`: the fork
/// rows still render, and a count the read couldn't measure stays absent rather than
/// standing in the fetched page's length, which is capped and would read as the total.
pub(crate) fn fork_totals_from_meta(
    meta: Option<&serde_json::Value>,
) -> (Option<u64>, Option<String>) {
    use serde_json::Value;
    (
        meta.and_then(|v| v.get("forks_count"))
            .and_then(Value::as_u64),
        meta.and_then(|v| v.get("default_branch"))
            .and_then(Value::as_str)
            .map(str::to_string),
    )
}

/// The owner of a fork's `owner/name`, with BOTH segments validated through the
/// shared path-segment grammar — the pair is interpolated into an API path. Exactly
/// two segments: a fork row addressed for compare is GitHub-only, where nested
/// namespaces don't exist.
fn fork_owner_from_full_name(full_name: &str) -> AppResult<String> {
    let mut parts = full_name.split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(owner), Some(name), None) => {
            validate_owner(owner)?;
            validate_repo_name(name)?;
            Ok(owner.to_string())
        }
        _ => Err(AppError::InvalidArgument(format!(
            "invalid fork repository: {full_name}"
        ))),
    }
}

/// Whether a branch name is safe to interpolate into a compare `basehead`. Slashes
/// stay legal (ordinary in ref names, and the greedy `...` capture handles them);
/// `..` is refused because it would make the separator ambiguous, a leading `-`
/// because it would read as a flag, and whitespace/control bytes because they can't
/// reach argv intact. `#`, `?` and `%` are refused because the endpoint goes through
/// a URL parser: each is git-legal in a ref yet would truncate the path at a fragment
/// or query, or decode to a different ref — and `{`/`}` because `gh api` expands
/// `{branch}`-style placeholders in the endpoint to local repo values. Any of these
/// would make the API answer 200 for the WRONG branch, which renders as a
/// confident number.
pub(crate) fn validate_compare_branch(branch: &str) -> AppResult<()> {
    if branch.is_empty()
        || branch.starts_with('-')
        || branch.contains("..")
        || branch.contains(['#', '?', '%', '{', '}'])
        || branch.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(AppError::InvalidArgument(format!(
            "invalid branch name: {branch}"
        )));
    }
    Ok(())
}

/// How far one fork's branch has diverged from a base branch on this repo. GitHub
/// only — the other arms error, and the frontend gates the control on the
/// `forkCompare` flag.
#[tauri::command]
pub async fn forge_fork_divergence(
    repo_path: String,
    fork_full_name: String,
    base_branch: String,
    fork_branch: String,
) -> AppResult<ForgeForkDivergence> {
    // Validate before ANY dispatch: all three values are interpolated into the
    // compare path.
    let fork_owner = fork_owner_from_full_name(&fork_full_name)?;
    validate_compare_branch(&base_branch)?;
    validate_compare_branch(&fork_branch)?;
    match detect_non_github(&repo_path).await {
        // GitLab's cross-project compare returns the full commit+diff payload
        // (85.9 MB / 49 s measured on a stale fork, probed 2026-08-26) and Bitbucket
        // has no cross-repo compare endpoint, so neither provider gets this read.
        Some((Provider::GitLab, _)) => Err(AppError::InvalidArgument(
            "Fork compare isn't available on GitLab.".into(),
        )),
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Fork compare isn't available on Bitbucket.".into(),
        )),
        _ => github::fork_divergence(&repo_path, &fork_owner, &base_branch, &fork_branch).await,
    }
}

/// Canonicalize a provider's raw visibility string to one of the three neutral
/// values (`public` / `private` / `internal`), case-insensitively — gh emits
/// uppercase, GitLab lowercase. An unrecognized/empty value maps to `None` so
/// the caller errors rather than passing a guessed value to the UI.
fn normalize_visibility(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "public" => Some("public"),
        "private" => Some("private"),
        "internal" => Some("internal"),
        _ => None,
    }
}

/// A provider's raw visibility probe result: the un-normalized visibility string
/// plus fork provenance, gathered in a SINGLE round-trip (each provider already
/// fetches the whole repo/project record, so fork-ness rides along for free —
/// never a second API call). `is_fork` is set only on positive API evidence; a
/// provider that can't say (no field, error) reports `false` + `parent: None`,
/// so the absence of a badge never lies.
pub struct RepoVisibilityRaw {
    pub visibility: String,
    pub is_fork: bool,
    /// The upstream repo as an `owner/repo` slug when the API supplies it; `None`
    /// when it's a fork but the parent slug isn't available.
    pub parent: Option<String>,
}

/// The normalized visibility probe result the frontend consumes — the canonical
/// visibility string plus fork provenance (camelCase over IPC). Backfilled onto
/// the recent-repo record alongside `visibility` and cleared with it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoVisibilityOut {
    pub visibility: String,
    pub is_fork: bool,
    pub parent: Option<String>,
}

/// The repo's remote visibility (`public`/`private`/`internal`) plus fork-ness, for
/// badging the repo list. Each arm returns a raw provider result whose visibility is
/// canonicalized here; an undeterminable visibility errors rather than guessing, and
/// fork-ness falls back to `false` (never a guess), so absence of the badge is honest.
#[tauri::command]
pub async fn forge_repo_visibility(repo_path: String) -> AppResult<RepoVisibilityOut> {
    let raw = match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_visibility(&repo_path).await?,
        Some((Provider::Bitbucket, _)) => bitbucket::repo_visibility(&repo_path).await?,
        _ => github::repo_visibility(&repo_path).await?,
    };
    let visibility = normalize_visibility(&raw.visibility)
        .map(str::to_string)
        .ok_or_else(|| {
            AppError::InvalidArgument(format!("unrecognized visibility: {}", raw.visibility))
        })?;
    Ok(RepoVisibilityOut {
        visibility,
        is_fork: raw.is_fork,
        parent: raw.parent,
    })
}

// ── Repository settings & lifecycle ──────────────────────────────────────────

/// Whether the signed-in viewer can manage this repo's settings (`admin`), and
/// whether they hold the owner-only lifecycle powers (`owner`). GitHub's admin
/// role implies both; GitLab distinguishes Maintainer (settings) from Owner
/// (transfer / delete / archive).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRepoAdmin {
    pub admin: bool,
    pub owner: bool,
}

/// The settings-management probe, behind the abstraction — gates the
/// "Repository settings…" surface.
#[tauri::command]
pub async fn forge_repo_admin(repo_path: String) -> AppResult<ForgeRepoAdmin> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => {
            let (admin, owner) = gitlab::repo_admin(&repo_path).await?;
            Ok(ForgeRepoAdmin { admin, owner })
        }
        Some((Provider::Bitbucket, _)) => {
            // Bitbucket has no owner/admin distinction here (role=owner matched 0
            // even for an admin), so owner := admin.
            let admin = bitbucket::repo_admin(&repo_path).await?;
            Ok(ForgeRepoAdmin {
                admin,
                owner: admin,
            })
        }
        _ => {
            let admin = crate::github::repo_settings::gh_repo_admin(repo_path).await?;
            Ok(ForgeRepoAdmin {
                admin,
                owner: admin,
            })
        }
    }
}

/// The viewer's push permission on a repo, as the frontend consumes it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRepoWriteAccess {
    /// Some(true/false) only when the provider AFFIRMATIVELY answered;
    /// None = unknown (failed/ambiguous probe) — the frontend fails OPEN on None.
    pub can_push: Option<bool>,
    /// Whether the viewer can manage issue/PR metadata (labels, assignees,
    /// milestones, review requests, hide-comments) — GitHub's triage tier and
    /// above; a tier BELOW push.
    pub can_triage: Option<bool>,
    /// The provider's tier label ("admin"/"maintain"/"write"/"triage"/"read" on
    /// GitHub, "owner"/"maintainer"/"developer"/… on GitLab). Diagnostic only —
    /// the two boolean axes do the gating; nothing on the frontend reads this.
    pub role: Option<String>,
    /// The probed repo identity ("owner/repo" / project path / "ws/slug") for UI copy.
    pub repo: Option<String>,
    pub unknown_reason: Option<String>,
}

/// Whether the signed-in viewer can PUSH to this repo — the viewer-PERMISSION
/// probe, distinct from the provider-capability flags (what this app implements
/// for a forge) and from the admin probe (who may manage settings). A `None`
/// `can_push` means the probe couldn't answer: callers keep write controls
/// ENABLED rather than hiding them on a guess.
///
/// `lens` is honored on the GitHub arm ONLY — a fork PR targets the PARENT repo,
/// so the parent's permission is what gates its controls. The GitLab and
/// Bitbucket surfaces in this app are origin-pinned (see `forge_pr_list`).
#[tauri::command]
pub async fn forge_repo_write_access(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<ForgeRepoWriteAccess> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_write_access(&repo_path).await,
        Some((Provider::Bitbucket, _)) => bitbucket::repo_write_access(&repo_path).await,
        _ => crate::github::repo_settings::gh_repo_write_access(repo_path, lens).await,
    }
}

/// The GitLab project-settings read. GitLab-only — its settings model (feature
/// access levels, one merge-method enum, a squash option) doesn't map onto
/// GitHub's `RepoSettings`, so each provider keeps its own shaped surface
/// (GitHub stays on `gh_repo_settings_get`).
#[tauri::command]
pub async fn forge_gl_repo_settings(repo_path: String) -> AppResult<gitlab::GitLabRepoSettings> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::repo_settings(&repo_path).await,
        _ => Err(AppError::InvalidArgument(
            "this repo isn't hosted on GitLab.".into(),
        )),
    }
}

/// Batch-save the GitLab project settings (the General section's Save).
#[tauri::command]
pub async fn forge_gl_repo_settings_update(
    repo_path: String,
    input: gitlab::GitLabRepoSettingsInput,
) -> AppResult<gitlab::GitLabRepoSettings> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::update_repo_settings(&repo_path, input).await,
        _ => Err(AppError::InvalidArgument(
            "this repo isn't hosted on GitLab.".into(),
        )),
    }
}

/// The GitLab-only settings sub-surfaces (Members, Webhooks, CI/CD variables).
/// Each guards on the detected provider like `forge_gl_repo_settings` — the
/// GitHub dialog keeps its own gh-backed sections.
macro_rules! gl_only {
    ($repo_path:expr, $call:expr) => {
        match detect_non_github(&$repo_path).await {
            Some((Provider::GitLab, _)) => $call.await,
            _ => Err(AppError::InvalidArgument(
                "this repo isn't hosted on GitLab.".into(),
            )),
        }
    };
}

/// The Bitbucket-only settings sub-surfaces (repo settings, default reviewers,
/// branch restrictions, pipelines config/variables/schedules, webhooks). Mirrors
/// [`gl_only!`] — each guards on the detected provider being Bitbucket.
macro_rules! bb_only {
    ($repo_path:expr, $call:expr) => {
        match detect_non_github(&$repo_path).await {
            Some((Provider::Bitbucket, _)) => $call.await,
            _ => Err(AppError::InvalidArgument(
                "this repo isn't hosted on Bitbucket.".into(),
            )),
        }
    };
}

/// Mark an issue confidential (members-only) or public again. GitLab-unique —
/// GitHub has no confidential-issue concept, so this is `gl_only` rather than a
/// neutral `forge_issue_*` dispatch.
#[tauri::command]
pub async fn forge_gl_issue_set_confidential(
    repo_path: String,
    number: u64,
    confidential: bool,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::set_issue_confidential(&repo_path, number, confidential)
    )
}

/// Set (`Some("YYYY-MM-DD")`) or clear an issue's due date. GitLab-unique —
/// GitHub issues have no due dates.
#[tauri::command]
pub async fn forge_gl_issue_set_due_date(
    repo_path: String,
    number: u64,
    due_date: Option<String>,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::set_issue_due_date(&repo_path, number, due_date.as_deref())
    )
}

#[tauri::command]
pub async fn forge_gl_members(repo_path: String) -> AppResult<Vec<gitlab::GitLabMember>> {
    gl_only!(repo_path, gitlab::list_members(&repo_path))
}

#[tauri::command]
pub async fn forge_gl_member_add(
    repo_path: String,
    username: String,
    access_level: u8,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::add_member(&repo_path, &username, access_level)
    )
}

#[tauri::command]
pub async fn forge_gl_member_update(
    repo_path: String,
    user_id: String,
    access_level: u8,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::update_member(&repo_path, &user_id, access_level)
    )
}

#[tauri::command]
pub async fn forge_gl_member_remove(repo_path: String, user_id: String) -> AppResult<()> {
    gl_only!(repo_path, gitlab::remove_member(&repo_path, &user_id))
}

#[tauri::command]
pub async fn forge_gl_hooks(repo_path: String) -> AppResult<Vec<gitlab::GitLabHook>> {
    gl_only!(repo_path, gitlab::list_hooks(&repo_path))
}

#[tauri::command]
pub async fn forge_gl_hook_create(
    repo_path: String,
    input: gitlab::GitLabHookInput,
) -> AppResult<()> {
    gl_only!(repo_path, gitlab::create_hook(&repo_path, input))
}

#[tauri::command]
pub async fn forge_gl_hook_update(
    repo_path: String,
    hook_id: String,
    input: gitlab::GitLabHookInput,
) -> AppResult<()> {
    gl_only!(repo_path, gitlab::update_hook(&repo_path, &hook_id, input))
}

#[tauri::command]
pub async fn forge_gl_hook_delete(repo_path: String, hook_id: String) -> AppResult<()> {
    gl_only!(repo_path, gitlab::delete_hook(&repo_path, &hook_id))
}

#[tauri::command]
pub async fn forge_gl_hook_test(
    repo_path: String,
    hook_id: String,
    trigger: String,
) -> AppResult<()> {
    gl_only!(repo_path, gitlab::test_hook(&repo_path, &hook_id, &trigger))
}

#[tauri::command]
pub async fn forge_gl_hook_events(
    repo_path: String,
    hook_id: String,
) -> AppResult<Vec<gitlab::GitLabHookDelivery>> {
    gl_only!(repo_path, gitlab::hook_events(&repo_path, &hook_id))
}

#[tauri::command]
pub async fn forge_gl_hook_resend(
    repo_path: String,
    hook_id: String,
    event_id: String,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::hook_event_resend(&repo_path, &hook_id, &event_id)
    )
}

#[tauri::command]
pub async fn forge_gl_variables(repo_path: String) -> AppResult<Vec<gitlab::GitLabVariable>> {
    gl_only!(repo_path, gitlab::list_variables(&repo_path))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // one flat arg per form field, IPC-shaped
pub async fn forge_gl_variable_set(
    repo_path: String,
    key: String,
    value: String,
    protected: bool,
    masked: bool,
    create: bool,
    scope: String,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::set_variable(&repo_path, &key, &value, protected, masked, create, &scope)
    )
}

#[tauri::command]
pub async fn forge_gl_variable_delete(
    repo_path: String,
    key: String,
    scope: String,
) -> AppResult<()> {
    gl_only!(repo_path, gitlab::delete_variable(&repo_path, &key, &scope))
}

/// The repo's protected branches, with per-action push/merge access levels.
#[tauri::command]
pub async fn forge_gl_protected_branches(
    repo_path: String,
) -> AppResult<Vec<gitlab::GitLabProtectedBranch>> {
    gl_only!(repo_path, gitlab::list_protected_branches(&repo_path))
}

/// Protect a branch (or wildcard). Access levels are the Free-tier set {0, 30, 40}.
#[tauri::command]
pub async fn forge_gl_protected_branch_create(
    repo_path: String,
    name: String,
    push_access_level: u8,
    merge_access_level: u8,
    allow_force_push: bool,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::create_protected_branch(
            &repo_path,
            &name,
            push_access_level,
            merge_access_level,
            allow_force_push,
        )
    )
}

/// Update a protection. Only `allow_force_push` takes effect on Free tier.
#[tauri::command]
pub async fn forge_gl_protected_branch_update(
    repo_path: String,
    name: String,
    allow_force_push: bool,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::update_protected_branch(&repo_path, &name, allow_force_push)
    )
}

/// Remove a branch protection.
#[tauri::command]
pub async fn forge_gl_protected_branch_delete(repo_path: String, name: String) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::delete_protected_branch(&repo_path, &name)
    )
}

/// Project paths the viewer is a member of on THIS repo's host — the Move
/// dialog's destination suggestions (host-correct for self-managed, unlike the
/// account-scoped clone-browser listing).
#[tauri::command]
pub async fn forge_gl_member_projects(repo_path: String) -> AppResult<Vec<String>> {
    gl_only!(repo_path, gitlab::member_projects(&repo_path))
}

/// Read a merge request's auto-merge state (armed flag, detailed merge status,
/// head-pipeline summary). GitLab-only — the frontend gates the auto-merge
/// affordance on this; GitHub has no in-app PR auto-merge control here.
#[tauri::command]
pub async fn forge_gl_mr_merge_state(
    repo_path: String,
    number: u64,
) -> AppResult<gitlab::GitLabMrMergeState> {
    gl_only!(repo_path, gitlab::mr_merge_state(&repo_path, number))
}

/// Arm auto-merge (merge-when-pipeline-succeeds) on a merge request. GitLab-only.
#[tauri::command]
pub async fn forge_gl_mr_auto_merge(
    repo_path: String,
    number: u64,
    strategy: String,
    delete_branch: bool,
    sha: Option<String>,
    squash_message: Option<MergeMessage>,
    merge_message: Option<MergeMessage>,
) -> AppResult<()> {
    for m in [&squash_message, &merge_message].into_iter().flatten() {
        validate_merge_message(m)?;
    }
    let messages = MergeMessages {
        squash: squash_message,
        merge: merge_message,
    };
    // Ahead of the GitLab-only gate: it reads no forge, and the frontend arms
    // auto-merge only on GitLab.
    merge_head_refusal(Some(Provider::GitLab), &messages, sha.as_deref())?;
    gl_only!(
        repo_path,
        gitlab::auto_merge_mr(
            &repo_path,
            number,
            &strategy,
            delete_branch,
            sha.as_deref(),
            &messages
        )
    )
}

/// Cancel a merge request's armed auto-merge. GitLab-only.
#[tauri::command]
pub async fn forge_gl_mr_cancel_auto_merge(repo_path: String, number: u64) -> AppResult<()> {
    gl_only!(repo_path, gitlab::cancel_auto_merge_mr(&repo_path, number))
}

/// Remove the project's fork relationship (detach from the fork network). GitLab-only.
#[tauri::command]
pub async fn forge_gl_remove_fork_relationship(repo_path: String) -> AppResult<()> {
    gl_only!(repo_path, gitlab::remove_fork_relationship(&repo_path))
}

/// The Findings tab's GitLab arm: security and quality reports read out of the
/// newest completed pipeline's job artifacts. GitLab-only — GitHub's findings come
/// from its own alert APIs (`github::security_findings`), not from CI artifacts.
#[tauri::command]
pub async fn forge_gl_pipeline_findings(
    repo_path: String,
    limit: Option<u32>,
) -> AppResult<gitlab_findings::GlFindingsOut> {
    gl_only!(
        repo_path,
        gitlab_findings::pipeline_findings(&repo_path, limit)
    )
}

/// Code Insights reports on the remote branch tip, with default-branch fallback.
#[tauri::command]
pub async fn forge_bb_commit_findings(
    repo_path: String,
    limit: Option<u32>,
) -> AppResult<bitbucket_findings::BbFindingsOut> {
    bb_only!(
        repo_path,
        bitbucket_findings::commit_findings(&repo_path, limit)
    )
}

/// Play (start) a manual CI job. GitLab-only — GitHub Actions has no per-job
/// manual play, so this is `gl_only` rather than a neutral forge dispatch.
#[tauri::command]
pub async fn forge_gl_ci_play_job(repo_path: String, job_id: String) -> AppResult<()> {
    let job_id = parse_ci_id("job", &job_id)?;
    gl_only!(repo_path, gitlab::play_job(&repo_path, job_id))
}

/// An issue's time-tracking stats (estimate + spent). GitLab-only — GitHub has no
/// native time tracking.
#[tauri::command]
pub async fn forge_gl_issue_time_stats(
    repo_path: String,
    number: u64,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(repo_path, gitlab::issue_time_stats(&repo_path, number))
}

/// A merge request's time-tracking stats (estimate + spent). GitLab-only.
#[tauri::command]
pub async fn forge_gl_mr_time_stats(
    repo_path: String,
    number: u64,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(repo_path, gitlab::mr_time_stats(&repo_path, number))
}

/// Set (or, when the duration is blank, reset) an issue's time estimate; returns
/// the updated stats. GitLab-only.
#[tauri::command]
pub async fn forge_gl_issue_set_time_estimate(
    repo_path: String,
    number: u64,
    duration: Option<String>,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(
        repo_path,
        gitlab::issue_set_time_estimate(&repo_path, number, duration.as_deref())
    )
}

/// Add to (or, when the duration is blank, reset) an issue's spent time; returns
/// the updated stats. GitLab-only.
#[tauri::command]
pub async fn forge_gl_issue_add_spent_time(
    repo_path: String,
    number: u64,
    duration: Option<String>,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(
        repo_path,
        gitlab::issue_add_spent_time(&repo_path, number, duration.as_deref())
    )
}

/// Set (or, when the duration is blank, reset) a merge request's time estimate;
/// returns the updated stats. GitLab-only.
#[tauri::command]
pub async fn forge_gl_mr_set_time_estimate(
    repo_path: String,
    number: u64,
    duration: Option<String>,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(
        repo_path,
        gitlab::mr_set_time_estimate(&repo_path, number, duration.as_deref())
    )
}

/// Add to (or, when the duration is blank, reset) a merge request's spent time;
/// returns the updated stats. GitLab-only.
#[tauri::command]
pub async fn forge_gl_mr_add_spent_time(
    repo_path: String,
    number: u64,
    duration: Option<String>,
) -> AppResult<gitlab::GitLabTimeStats> {
    gl_only!(
        repo_path,
        gitlab::mr_add_spent_time(&repo_path, number, duration.as_deref())
    )
}

/// An issue's related issues (links). GitLab-only — GitHub has no native issue
/// links.
#[tauri::command]
pub async fn forge_gl_issue_links(
    repo_path: String,
    number: u64,
) -> AppResult<Vec<gitlab::GitLabLinkedIssue>> {
    gl_only!(repo_path, gitlab::issue_links(&repo_path, number))
}

/// Link an issue to another issue (in this repo) as related. GitLab-only.
#[tauri::command]
pub async fn forge_gl_issue_link(
    repo_path: String,
    number: u64,
    target_number: u64,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::link_issue(&repo_path, number, target_number)
    )
}

/// Remove an issue link by its link id. GitLab-only.
#[tauri::command]
pub async fn forge_gl_issue_unlink(
    repo_path: String,
    number: u64,
    link_id: String,
) -> AppResult<()> {
    gl_only!(
        repo_path,
        gitlab::unlink_issue(&repo_path, number, &link_id)
    )
}

/// Rename the repository, behind the abstraction. GitHub redirects reads and writes.
/// GitLab redirects reads only; Bitbucket's old slug stops resolving entirely.
/// GitLab and Bitbucket rewrite origin so subsequent writes use the new path.
#[tauri::command]
pub async fn forge_repo_rename(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    new_name: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::rename_repo(&state, &repo_path, &new_name).await,
        Some((Provider::Bitbucket, _)) => {
            bitbucket::rename_repo(&state, &repo_path, &new_name).await
        }
        _ => crate::github::lifecycle::gh_repo_rename(repo_path, new_name).await,
    }
}

/// Archive / unarchive the repository, behind the abstraction.
#[tauri::command]
pub async fn forge_repo_set_archived(repo_path: String, archived: bool) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::set_archived(&repo_path, archived).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Bitbucket doesn't support archiving repositories.".into(),
        )),
        _ => crate::github::lifecycle::gh_repo_set_archived(repo_path, archived).await,
    }
}

/// Change the repository's visibility, behind the abstraction. All three take
/// "public" / "private"; "internal" is GitHub/GitLab-only — Bitbucket rejects it.
#[tauri::command]
pub async fn forge_repo_set_visibility(repo_path: String, visibility: String) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::set_visibility(&repo_path, &visibility).await,
        Some((Provider::Bitbucket, _)) => match visibility.as_str() {
            "public" => bitbucket::set_visibility(&repo_path, false).await,
            "private" => bitbucket::set_visibility(&repo_path, true).await,
            "internal" => Err(AppError::InvalidArgument(
                "Bitbucket has no internal visibility.".into(),
            )),
            other => Err(AppError::InvalidArgument(format!(
                "unknown visibility: {other}"
            ))),
        },
        _ => crate::github::lifecycle::gh_repo_set_visibility(repo_path, visibility).await,
    }
}

/// Transfer the repository to another owner/namespace, behind the abstraction.
/// GitHub takes a user/org (with an optional rename); GitLab a namespace path.
/// The state handle lets GitLab rewrite origin after the transfer.
#[tauri::command]
pub async fn forge_repo_transfer(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    new_owner: String,
    new_name: Option<String>,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::transfer_repo(&state, &repo_path, &new_owner).await,
        Some((Provider::Bitbucket, _)) => Err(AppError::InvalidArgument(
            "Transferring isn't available via the Bitbucket API — use the repository's settings on Bitbucket.".into(),
        )),
        _ => crate::github::lifecycle::gh_repo_transfer(repo_path, new_owner, new_name).await,
    }
}

/// Permanently delete the repository on its provider. After the remote is gone the
/// local `origin` is a dangling pointer, so it's removed — the repo then reads as
/// unpublished (the header's "Publish repository…" button reappears).
#[tauri::command]
pub async fn forge_repo_delete(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
) -> AppResult<()> {
    match detect_non_github(&repo_path).await {
        Some((Provider::GitLab, _)) => gitlab::delete_repo(&repo_path).await,
        Some((Provider::Bitbucket, _)) => bitbucket::delete_repo(&repo_path).await,
        _ => crate::github::lifecycle::gh_repo_delete(repo_path.clone()).await,
    }?;

    // Drop the local `origin` so the repo reads as unpublished. An already-absent
    // origin counts as success; any other failure AFTER the remote is gone discloses
    // the partial state rather than masking it.
    if let Err(e) = crate::git::remote::remove_remote(&state, &repo_path, "origin").await {
        let already_absent = matches!(
            &e,
            AppError::Git { stderr, .. } if stderr.contains("No such remote")
        );
        // origin is gone here; `e` carries the remote.pushDefault leftover and its fix.
        if crate::git::remote::is_push_default_left(&e) {
            crate::git::remote::invalidate_remote_url_cache(&repo_path, "origin");
            return Err(AppError::Command(format!(
                "The repository was deleted on the host and its local 'origin' remote \
                 removed. ({e})"
            )));
        }
        if !already_absent {
            let e = crate::git::remote::with_busy_tail(e, "it wasn't fully removed.");
            return Err(AppError::Command(format!(
                "The repository was deleted on the host, but the local 'origin' \
                 remote couldn't be removed — remove it manually. ({e})"
            )));
        }
    }
    // origin is gone (either just removed, or already absent) — drop any cached URL so a
    // forge query within the TTL sees the repo as unpublished instead of serving the stale
    // (now-deleted) remote URL.
    crate::git::remote::invalidate_remote_url_cache(&repo_path, "origin");
    Ok(())
}

/// Owners the viewer can publish under — the GitHub publish owner picker.
/// Account-scoped (no repo_path).
#[tauri::command]
pub async fn forge_gh_publish_owners() -> AppResult<crate::github::pr::GithubPublishOwners> {
    crate::github::pr::gh_publish_owners().await
}

// ── Bitbucket settings sub-surfaces ──

/// The viewer's Bitbucket workspaces — the publish target picker. Account-scoped
/// (no repo_path); creds come from the keyring.
#[tauri::command]
pub async fn forge_bb_workspaces() -> AppResult<Vec<bitbucket::BitbucketWorkspace>> {
    bitbucket::workspaces().await
}

/// The Bitbucket repository-settings read (Bitbucket repos only — its model is
/// provider-shaped, like GitLab's).
#[tauri::command]
pub async fn forge_bb_repo_settings(
    repo_path: String,
) -> AppResult<bitbucket::BitbucketRepoSettings> {
    bb_only!(repo_path, bitbucket::repo_settings(&repo_path))
}

/// Batch-save the Bitbucket repo settings (the General section's Save). Name and
/// visibility are deliberately not here — the Danger zone owns them.
#[tauri::command]
pub async fn forge_bb_repo_settings_update(
    repo_path: String,
    input: bitbucket::BitbucketRepoSettingsInput,
) -> AppResult<bitbucket::BitbucketRepoSettings> {
    bb_only!(
        repo_path,
        bitbucket::update_repo_settings(&repo_path, input)
    )
}

#[tauri::command]
pub async fn forge_bb_default_reviewers(repo_path: String) -> AppResult<Vec<model::ForgeUserRef>> {
    bb_only!(repo_path, bitbucket::default_reviewers(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_default_reviewer_add(repo_path: String, uuid: String) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::default_reviewer_add(&repo_path, &uuid)
    )
}

#[tauri::command]
pub async fn forge_bb_default_reviewer_remove(repo_path: String, uuid: String) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::default_reviewer_remove(&repo_path, &uuid)
    )
}

/// Workspace members WITHOUT the PR-author exclusion — the default-reviewers picker.
#[tauri::command]
pub async fn forge_bb_member_candidates(repo_path: String) -> AppResult<Vec<model::ForgeUserRef>> {
    bb_only!(repo_path, bitbucket::member_candidates(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_branch_restrictions(
    repo_path: String,
) -> AppResult<Vec<bitbucket::BitbucketBranchRestriction>> {
    bb_only!(repo_path, bitbucket::branch_restrictions(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_branch_restriction_create(
    repo_path: String,
    kind: String,
    pattern: String,
    value: Option<u32>,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::branch_restriction_create(&repo_path, &kind, &pattern, value)
    )
}

#[tauri::command]
pub async fn forge_bb_branch_restriction_update(
    repo_path: String,
    id: String,
    kind: String,
    pattern: String,
    value: Option<u32>,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::branch_restriction_update(&repo_path, &id, &kind, &pattern, value)
    )
}

#[tauri::command]
pub async fn forge_bb_branch_restriction_delete(repo_path: String, id: String) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::branch_restriction_delete(&repo_path, &id)
    )
}

#[tauri::command]
pub async fn forge_bb_pipelines_config(
    repo_path: String,
) -> AppResult<bitbucket::BitbucketPipelinesConfig> {
    bb_only!(repo_path, bitbucket::pipelines_config(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_pipelines_config_update(repo_path: String, enabled: bool) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipelines_config_update(&repo_path, enabled)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_variables(
    repo_path: String,
) -> AppResult<Vec<bitbucket::BitbucketPipelineVariable>> {
    bb_only!(repo_path, bitbucket::pipeline_variables(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_pipeline_variable_create(
    repo_path: String,
    key: String,
    value: String,
    secured: bool,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_variable_create(&repo_path, &key, &value, secured)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_variable_update(
    repo_path: String,
    uuid: String,
    value: String,
    secured: bool,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_variable_update(&repo_path, &uuid, &value, secured)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_variable_delete(repo_path: String, uuid: String) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_variable_delete(&repo_path, &uuid)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_schedules(
    repo_path: String,
) -> AppResult<Vec<bitbucket::BitbucketPipelineSchedule>> {
    bb_only!(repo_path, bitbucket::pipeline_schedules(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_pipeline_schedule_create(
    repo_path: String,
    ref_name: String,
    cron_pattern: String,
    enabled: bool,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_schedule_create(&repo_path, &ref_name, &cron_pattern, enabled)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_schedule_set_enabled(
    repo_path: String,
    uuid: String,
    enabled: bool,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_schedule_set_enabled(&repo_path, &uuid, enabled)
    )
}

#[tauri::command]
pub async fn forge_bb_pipeline_schedule_delete(repo_path: String, uuid: String) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pipeline_schedule_delete(&repo_path, &uuid)
    )
}

#[tauri::command]
pub async fn forge_bb_hooks(repo_path: String) -> AppResult<Vec<bitbucket::BitbucketHook>> {
    bb_only!(repo_path, bitbucket::hooks(&repo_path))
}

#[tauri::command]
pub async fn forge_bb_hook_create(
    repo_path: String,
    input: bitbucket::BitbucketHookInput,
) -> AppResult<()> {
    bb_only!(repo_path, bitbucket::hook_create(&repo_path, input))
}

#[tauri::command]
pub async fn forge_bb_hook_update(
    repo_path: String,
    uuid: String,
    input: bitbucket::BitbucketHookInput,
) -> AppResult<()> {
    bb_only!(repo_path, bitbucket::hook_update(&repo_path, &uuid, input))
}

#[tauri::command]
pub async fn forge_bb_hook_delete(repo_path: String, uuid: String) -> AppResult<()> {
    bb_only!(repo_path, bitbucket::hook_delete(&repo_path, &uuid))
}

// ── Bitbucket PR tasks + custom pipelines + environments ──

/// A pull request's task checklist, in list order (Bitbucket-only —
/// `implemented.pr_tasks`).
#[tauri::command]
pub async fn forge_bb_pr_tasks(
    repo_path: String,
    number: u64,
) -> AppResult<Vec<bitbucket::PrTask>> {
    bb_only!(repo_path, bitbucket::pr_tasks(&repo_path, number))
}

/// Create a PR task from free-text (empty text is rejected before the request).
#[tauri::command]
pub async fn forge_bb_pr_task_create(
    repo_path: String,
    number: u64,
    text: String,
) -> AppResult<bitbucket::PrTask> {
    bb_only!(
        repo_path,
        bitbucket::pr_task_create(&repo_path, number, &text)
    )
}

/// Edit a PR task's text (`task_id` is the numeric server id as a String).
#[tauri::command]
pub async fn forge_bb_pr_task_edit(
    repo_path: String,
    number: u64,
    task_id: String,
    text: String,
) -> AppResult<bitbucket::PrTask> {
    bb_only!(
        repo_path,
        bitbucket::pr_task_edit(&repo_path, number, &task_id, &text)
    )
}

/// Resolve / unresolve a PR task.
#[tauri::command]
pub async fn forge_bb_pr_task_set_state(
    repo_path: String,
    number: u64,
    task_id: String,
    resolved: bool,
) -> AppResult<bitbucket::PrTask> {
    bb_only!(
        repo_path,
        bitbucket::pr_task_set_state(&repo_path, number, &task_id, resolved)
    )
}

/// Delete a PR task.
#[tauri::command]
pub async fn forge_bb_pr_task_delete(
    repo_path: String,
    number: u64,
    task_id: String,
) -> AppResult<()> {
    bb_only!(
        repo_path,
        bitbucket::pr_task_delete(&repo_path, number, &task_id)
    )
}

/// The CUSTOM pipeline names declared in the working-tree `bitbucket-pipelines.yml`
/// (the custom-dispatch picker's options). Reads the local file only (no network); a
/// missing file yields an empty list.
#[tauri::command]
pub async fn forge_bb_custom_pipelines(repo_path: String) -> AppResult<Vec<String>> {
    bb_only!(repo_path, bitbucket::custom_pipelines(&repo_path))
}

/// The repo's deployment environments, sorted by rank ascending (Bitbucket-only).
#[tauri::command]
pub async fn forge_bb_environments(repo_path: String) -> AppResult<Vec<bitbucket::BbEnvironment>> {
    bb_only!(repo_path, bitbucket::environments(&repo_path))
}

/// Which providers this machine can publish a local repo to. A repo with no
/// hosted remote has nothing to detect a provider from, so the publish UI asks
/// explicitly and offers each ready target.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishTargets {
    pub github: bool,
    pub gitlab: bool,
    pub bitbucket: bool,
}

#[tauri::command]
pub async fn forge_publish_targets(repo_path: String) -> AppResult<PublishTargets> {
    let gh = crate::github::pr::gh_status(repo_path)
        .await
        .map(|s| s.installed && s.authenticated)
        .unwrap_or(false);
    let gl = gitlab::cli_ready().await;
    // Bitbucket is publishable iff an account is stored (keyring read, no network).
    let bb = bitbucket::account()
        .await
        .map(|a| a.is_some())
        .unwrap_or(false);
    Ok(PublishTargets {
        github: gh,
        gitlab: gl,
        bitbucket: bb,
    })
}

/// Publish a local repo, behind the abstraction. The PROVIDER IS EXPLICIT — a
/// not-yet-published repo has no remote to detect one from. GitHub creates via
/// `gh repo create` (which wires `origin`), then pushes through the app's own network
/// push; GitLab creates via `glab repo create`, wires `origin`, and pushes with the
/// one-shot credential helper. GitLab has no homepage field (the dialog hides it) and
/// drops it here.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors gh_publish_repo's field set + provider
pub async fn forge_publish_repo(
    state: tauri::State<'_, crate::state::AppState>,
    provider: Provider,
    repo_path: String,
    name: String,
    private: bool,
    description: String,
    homepage: String,
    topics: Vec<String>,
    // Optional — GitHub/GitLab arms ignore it; a missing arg deserializes to None.
    workspace: Option<String>,
) -> AppResult<String> {
    forge_publish_repo_core(
        &state,
        provider,
        repo_path,
        name,
        private,
        description,
        homepage,
        topics,
        workspace,
    )
    .await
}

// A `mod` item: the only test-only form gitlab.rs's source scans cut from this file.
#[cfg(test)]
mod publish_hook {
    pub(super) type Hook = std::sync::Arc<
        dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync,
    >;

    tokio::task_local! {
        /// Awaited in [`super::forge_publish_repo_core`] after the branch hold and its
        /// refusal, before the provider call, and again once the provider call returned
        /// while the hold is still in scope.
        pub(super) static PUBLISH_HELD_HOOK: Hook;
    }

    pub(super) async fn reached() {
        if let Ok(wait) = PUBLISH_HELD_HOOK.try_with(|hook| hook()) {
            wait.await;
        }
    }

    pub(super) async fn returned() {
        reached().await;
    }
}

#[cfg(not(test))]
mod publish_hook {
    pub(super) async fn reached() {}
    pub(super) async fn returned() {}
}

/// The provider-dispatch core of [`forge_publish_repo`], taking a plain `&AppState` so
/// the publishing refusal is testable off the Tauri runtime.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn forge_publish_repo_core(
    state: &crate::state::AppState,
    provider: Provider,
    repo_path: String,
    name: String,
    private: bool,
    description: String,
    homepage: String,
    topics: Vec<String>,
    workspace: Option<String>,
) -> AppResult<String> {
    // Every provider pushes HEAD's branch, so it is refused before the remote repository
    // is created; a detached HEAD leaves each provider's own refusal. The branch is held
    // against rename, delete and archive, registered before the refusal and released when
    // the provider call returns; a detached HEAD registers nothing.
    let _publishing = match crate::git::branches::current_branch_name(&repo_path).await? {
        Some(b) => {
            let held = crate::git::branches::hold_publishing_branch(&repo_path, &b).await;
            crate::git::remote::refuse_publishing_branch(&repo_path, &b).await?;
            Some(held)
        }
        None => None,
    };
    publish_hook::reached().await;
    let published = match provider {
        Provider::GitLab => {
            gitlab::publish_repo(state, &repo_path, &name, private, &description, &topics).await
        }
        // Bitbucket: homepage maps to `website`; topics are dropped (no topics on
        // Bitbucket); `workspace` names the target (required).
        Provider::Bitbucket => {
            bitbucket::publish_repo(
                state,
                &repo_path,
                &name,
                private,
                &description,
                &homepage,
                workspace,
            )
            .await
        }
        Provider::GitHub => {
            github::publish_repo(
                state,
                &repo_path,
                &name,
                private,
                &description,
                &homepage,
                topics,
            )
            .await
        }
    };
    publish_hook::returned().await;
    published
}

/// Create a merge/pull request, behind the abstraction. Every arm pushes the head
/// branch to origin first (an MR/PR needs it on the remote). GitHub and Bitbucket
/// route that push through `credential_config_for_remote` like `forge_clone`; the
/// GitLab arm injects glab's own one-shot helper (`clone_credential_config`).
/// GitHub then delegates to `gh pr create`; GitLab POSTs the MR with draft mapped to
/// the `Draft:` title prefix; Bitbucket POSTs after a duplicate-PR pre-guard (a
/// duplicate create silently overwrites there). Returns `{number, url,
/// failedAttachments, followupError}`. `creates`: the page found no branch named `head` on
/// origin, so the push refuses to move one; absent reads false.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_pr_create(
    state: tauri::State<'_, crate::state::AppState>,
    repo_path: String,
    base: String,
    head: String,
    title: String,
    body: String,
    draft: bool,
    reviewers: Option<Vec<String>>,
    labels: Option<Vec<String>>,
    assignees: Option<Vec<String>>,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
    creates: Option<bool>,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    // Deref the managed `State` and delegate to the dispatch core, which takes a plain
    // `&AppState` so the MCP server can reach it through `forge_pr_create_core`.
    forge_pr_create_with_attachments(
        &state,
        repo_path,
        base,
        head,
        title,
        body,
        draft,
        reviewers,
        labels,
        assignees,
        lens,
        attachments,
        creates.unwrap_or(false),
    )
    .await
}

/// The attachment-free entry to [`forge_pr_create_with_attachments`] for the MCP
/// server's `create_pull_request` tool, callable off the Tauri runtime. The outcome's
/// `followup_error` is how a created PR reports labels/assignees that may not have been
/// applied (the step failed or timed out).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn forge_pr_create_core(
    state: &crate::state::AppState,
    repo_path: String,
    base: String,
    head: String,
    title: String,
    body: String,
    draft: bool,
    reviewers: Option<Vec<String>>,
    labels: Option<Vec<String>>,
    assignees: Option<Vec<String>>,
    lens: Option<String>,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    forge_pr_create_with_attachments(
        state, repo_path, base, head, title, body, draft, reviewers, labels, assignees, lens, None,
        false,
    )
    .await
}

/// The provider-dispatch core of [`forge_pr_create`], taking a plain `&AppState` (not
/// a Tauri-managed `State`). It runs the provider gate; the GitHub and GitLab cores run
/// the rest of `attach_gate_verdict` and `post_checks` before their push.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn forge_pr_create_with_attachments(
    state: &crate::state::AppState,
    repo_path: String,
    base: String,
    head: String,
    title: String,
    body: String,
    draft: bool,
    reviewers: Option<Vec<String>>,
    labels: Option<Vec<String>>,
    assignees: Option<Vec<String>>,
    lens: Option<String>,
    attachments: Option<crate::attachments::AttachmentRefs>,
    creates: bool,
) -> AppResult<crate::attachments::PrCreateOutcome> {
    // Every arm pushes `head` to origin, so it is refused before any network call. A head
    // failing validation skips the guard and gets its provider's own wording.
    if crate::git::branches::validate_ref_name(&head).is_ok() {
        crate::git::remote::refuse_publishing_branch(&repo_path, &head).await?;
    }
    crate::git::status::refuse_mirror_push(
        &repo_path,
        crate::git::status::PushRemote::Named("origin"),
    )
    .await?;
    // A renamed copy of a non-base, non-default origin branch is refused before the
    // dispatch, so this one site covers every forge and the MCP tool.
    if let Some(copy) =
        crate::git::branches::renamed_copy_refusing_create(&repo_path, &head, &base).await?
    {
        return Err(AppError::PushUpstreamNameMismatch {
            branch: head,
            remote: copy.remote,
            remote_branch: copy.upstream_branch,
        });
    }
    let detected = detect_non_github(&repo_path).await;
    // The upstream lens (a fork contribution to the PARENT) is GitHub-only. Reject it
    // for GitLab/Bitbucket BEFORE any dispatch or remote work (`None`/`Some("origin")`
    // proceed as today; an unknown lens is caught in `gh_pr_create_core`).
    if lens.as_deref() == Some("upstream") && detected.is_some() {
        return Err(AppError::InvalidArgument(
            "Creating a pull request on the upstream repository is currently supported for GitHub only.".into(),
        ));
    }
    // Create-time reviewers are Bitbucket-only. GitHub/GitLab reject a non-empty list
    // BEFORE dispatching (existing callers omit the key → `None` → untouched behavior).
    if reviewers.as_deref().is_some_and(|r| !r.is_empty())
        && !matches!(detected, Some((Provider::Bitbucket, _)))
    {
        return Err(AppError::InvalidArgument(
            "Create-time reviewers aren't supported for this provider.".into(),
        ));
    }
    // Mirror case: Bitbucket PRs have no label/assignee concept, so reject a non-empty
    // list BEFORE dispatching.
    let labels = labels.unwrap_or_default();
    let assignees = assignees.unwrap_or_default();
    if (!labels.is_empty() || !assignees.is_empty())
        && matches!(detected, Some((Provider::Bitbucket, _)))
    {
        return Err(AppError::InvalidArgument(
            "Labels and assignees aren't supported for Bitbucket pull requests.".into(),
        ));
    }
    let attachments = crate::attachments::normalize(attachments);
    if attachments.is_some() && matches!(detected, Some((Provider::Bitbucket, _))) {
        return Err(attachments_refused_on_bitbucket());
    }
    let pr = match detected {
        Some((Provider::GitLab, _)) => {
            gitlab::create_mr(
                state,
                &repo_path,
                &base,
                &head,
                &title,
                &body,
                draft,
                &labels,
                &assignees,
                attachments,
                creates,
            )
            .await
        }
        Some((Provider::Bitbucket, _)) => {
            bitbucket::create_pr(
                state,
                &repo_path,
                &base,
                &head,
                &title,
                &body,
                draft,
                reviewers.as_deref().unwrap_or(&[]),
                creates,
            )
            .await
        }
        _ => {
            return crate::github::pr::gh_pr_create_core(
                state,
                repo_path,
                base,
                head,
                title,
                body,
                draft,
                labels,
                assignees,
                lens,
                attachments,
                creates,
            )
            .await;
        }
    }?;
    Ok(crate::attachments::PrCreateOutcome {
        pr,
        failed_attachments: Vec::new(),
        followup_error: None,
    })
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{appended, flips, holds, open_text, spliced, Kind, Node, Scan};

    #[test]
    fn strip_ansi_escapes_drops_whole_codes_and_only_the_bytes_of_a_broken_one() {
        for (text, want) in [
            ("\u{1b}[31;1mred \u{1b}[0m", "red "),
            ("a\u{1b}[0Kb", "ab"),
            ("a\u{1b}[?25lb", "ab"),
            ("a\u{1b}b", "ab"),
            ("a\u{1b}", "a"),
            ("a\u{1b}[", "a"),
            ("\u{1b}[31❌ failed", "❌ failed"),
            ("\u{1b}[31 404 error", "404 error"),
            ("\u{1b}[31 failed", "ailed"),
            ("a\u{1b}[2 qb", "ab"),
            ("\u{1b}[31\nnext", "\nnext"),
            ("\u{1b}[31\u{1b}[0mred", "red"),
        ] {
            assert_eq!(strip_ansi_escapes(text), want, "{text:?}");
        }
    }

    #[test]
    fn a_github_label_edit_refuses_names_without_ids() {
        let v = |n: &[&str]| n.iter().map(|s| s.to_string()).collect::<Vec<String>>();
        let (one, none) = (v(&["LA_1"]), v(&[]));
        let names = v(&["bug"]);
        let refusal =
            |add_ids: &[String], add: &[String], remove_ids: &[String], remove: &[String]| {
                match refuse_dropped_label_ids(add_ids, add, remove_ids, remove) {
                    Ok(()) => None,
                    Err(AppError::InvalidArgument(m)) => Some(m),
                    Err(other) => panic!("{other:?}"),
                }
            };
        assert_eq!(refusal(&one, &names, &one, &names), None, "all equal");
        assert_eq!(refusal(&none, &none, &none, &none), None, "empty");
        assert_eq!(
            refusal(&v(&["a", "b"]), &names, &v(&["c", "d"]), &names),
            None,
            "more ids than names"
        );
        let add = Some(LABEL_ADD_IDS_MISSING.to_string());
        let remove = Some(LABEL_REMOVE_IDS_MISSING.to_string());
        assert_eq!(refusal(&none, &names, &one, &names), add, "add short");
        assert_eq!(refusal(&one, &names, &none, &names), remove, "remove short");
        assert_eq!(refusal(&none, &names, &none, &names), add, "both short");
    }

    /// One `refuse_dropped_label_ids(..)?` statement inside the arm that holds the
    /// `github::edit_labels` call and ahead of it: GitLab edits by name and sends no ids, so
    /// the check anywhere else would refuse its every edit.
    fn backstop_guards_only_the_github_edit(scan: &Scan) -> Result<(), String> {
        let checks = scan.calls("refuse_dropped_label_ids");
        let Some(check) = checks.first() else {
            return Err("no `refuse_dropped_label_ids` call".into());
        };
        if checks.len() != 1 {
            return Err(format!(
                "{} `refuse_dropped_label_ids` calls, want 1",
                checks.len()
            ));
        }
        let edits = scan
            .calls("edit_labels")
            .filter(|c| c.path() == "github::edit_labels");
        let Some(edit) = edits.first().filter(|_| edits.len() == 1) else {
            return Err(format!(
                "{} `github::edit_labels` calls, want 1",
                edits.len()
            ));
        };
        let holds = |outer: std::ops::Range<usize>, inner: std::ops::Range<usize>| {
            outer.start <= inner.start && inner.end <= outer.end
        };
        let arms = scan.nodes().kind(Kind::Arm);
        let arm = arms.iter().filter(|a| holds(a.at(), edit.at())).last();
        if !arm.is_some_and(|a| holds(a.at(), check.at())) {
            return Err("the check is outside the GitHub arm".into());
        }
        if check.at().end > edit.at().start {
            return Err("the check is not ahead of `github::edit_labels`".into());
        }
        let chain = check.chain();
        let whole = check.chain_names() == ["?"]
            && chain.first().is_some_and(|tried| {
                tried.stmt().is_some_and(|s| {
                    s.kind() == Kind::Stmt
                        && s.has_semi()
                        && s.expr().is_some_and(|e| e.at() == tried.at())
                })
            });
        if !whole {
            return Err("the check is not a whole `?` statement".into());
        }
        Ok(())
    }

    #[test]
    fn the_label_id_backstop_guards_only_the_github_edit() {
        let name = "forge_edit_labels";
        let body = crate::github::repo_meta::tests::wiring_body(include_str!("mod.rs"), name);
        let scan = Scan::body(name, &body);
        assert_eq!(
            backstop_guards_only_the_github_edit(&scan),
            Ok(()),
            "{name}"
        );
        let open = open_text(&scan);
        let call = scan.calls("refuse_dropped_label_ids").expect_one();
        let stmt = call.stmt().expect("the check's statement");
        let hoisted = crate::source_scan::prepended(
            name,
            &spliced(&open, stmt.at(), ""),
            stmt.src().trim_end(),
        );
        let deleted = crate::source_scan::respell_first_callee(
            name,
            &body,
            "refuse_dropped_label_ids",
            "other",
        );
        let s = stmt.at();
        let q = s.start + open[s].rfind('?').expect("the check's `?`");
        let unchecked = spliced(&open, q..q + 1, "");
        for (what, mutant, clause) in [
            (
                "hoisted above the match",
                &hoisted,
                "the check is outside the GitHub arm",
            ),
            ("deleted", &deleted, "no `refuse_dropped_label_ids` call"),
            (
                "its `?` dropped",
                &unchecked,
                "the check is not a whole `?` statement",
            ),
        ] {
            flips(
                &backstop_guards_only_the_github_edit,
                &scan,
                mutant,
                what,
                clause,
            );
        }
    }

    /// The command's own host gate refuses an unsafe authority for every provider
    /// before dispatch, Bitbucket's (which ignores the host) included. GitLab leads:
    /// its arm would also refuse the host, but under its own sentence.
    #[tokio::test]
    async fn repo_clone_url_refuses_an_unsafe_host_before_dispatch() {
        for provider in [Provider::GitLab, Provider::GitHub, Provider::Bitbucket] {
            for host in [
                "evil.com;x",
                "github.com:443.helper=!evil #",
                "",
                "git hub.com",
            ] {
                match forge_repo_clone_url(provider, host.into(), "acme/app".into(), None).await {
                    Err(AppError::InvalidArgument(message)) => assert!(
                        message.starts_with("invalid host"),
                        "{provider:?} {host:?}: {message}",
                    ),
                    other => panic!("{provider:?} {host:?}: {other:?}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn repo_clone_url_refuses_an_unsafe_web_authority_before_dispatch() {
        for provider in [Provider::GitLab, Provider::GitHub, Provider::Bitbucket] {
            // The invalid slug keeps every provider offline if dispatch is reached.
            let result = forge_repo_clone_url(
                provider,
                "forge.invalid".into(),
                "invalid".into(),
                Some("bad/host".into()),
            )
            .await;
            assert!(
                matches!(result, Err(AppError::InvalidArgument(ref message)) if message == "invalid web authority: bad/host"),
                "{provider:?}: {result:?}"
            );
        }
    }

    /// A lens outside `origin`/`upstream` refuses as `InvalidArgument` before
    /// dispatch on every provider, the arms that ignore the lens included. The
    /// folder is missing, so no arm could reach a remote either way.
    #[tokio::test]
    async fn pr_head_ref_refuses_an_unknown_lens_on_every_provider() {
        let dir = tempfile::Builder::new()
            .prefix("gd-head-ref-lens-")
            .tempdir()
            .expect("create temp dir");
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        for provider in [Provider::GitLab, Provider::Bitbucket, Provider::GitHub] {
            for junk in ["junk", "Upstream", "", "--upload-pack=x"] {
                let refused =
                    forge_pr_head_ref(provider, missing.clone(), 7, Some(junk.into())).await;
                assert!(
                    matches!(refused, Err(AppError::InvalidArgument(_))),
                    "{provider:?} {junk:?}: {refused:?}",
                );
            }
        }
    }

    fn clone_row(
        full_name: &str,
        web_url: Option<&str>,
        clone_url: &str,
    ) -> crate::forge::model::ForgeSearchRepo {
        crate::forge::model::ForgeSearchRepo {
            full_name: full_name.into(),
            owner: String::new(),
            name: String::new(),
            private: false,
            archived: false,
            fork: false,
            clone_url: clone_url.into(),
            ssh_url: String::new(),
            description: None,
            updated_at: None,
            stars: None,
            language: None,
            web_url: web_url.map(str::to_string),
            default_branch: None,
        }
    }

    /// A clone address is used only from the repository asked for, on the authority
    /// asked for, and only as an absolute https URL naming a repository.
    #[test]
    fn verified_clone_url_admits_only_the_requested_repository_over_https() {
        let ok = "https://ghe.example:8443/Acme/App.git";
        let web = Some("https://GHE.example:8443/acme/app");
        assert_eq!(
            verified_clone_url(
                clone_row("Acme/App", web, ok),
                "ghe.example:8443",
                "acme/app"
            ),
            Ok(ok.to_string()),
        );
        // The scheme-default port is elided on both sides, as the item URL's is.
        assert!(verified_clone_url(
            clone_row(
                "acme/app",
                Some("https://gh.example:443/acme/app"),
                "https://gh.example:443/acme/app.git"
            ),
            "gh.example",
            "acme/app",
        )
        .is_ok());
        let refused = |row, authority, full_name| {
            verified_clone_url(row, authority, full_name).expect_err("refused")
        };
        // Another repository, or the same slug on another instance.
        assert!(refused(
            clone_row("acme/other", web, ok),
            "ghe.example:8443",
            "acme/app"
        )
        .contains("rather than"));
        for (web_url, authority) in [
            (Some("https://github.com/acme/app"), "ghe.example:8443"),
            (Some("https://ghe.example/acme/app"), "ghe.example:8443"),
            (Some("https://ghe.example:8443/acme/app"), "ghe.example"),
            (None, "ghe.example:8443"),
            (Some("not a url"), "ghe.example:8443"),
        ] {
            assert!(
                refused(clone_row("acme/app", web_url, ok), authority, "acme/app")
                    .contains("web address"),
                "{web_url:?} vs {authority}",
            );
        }
        // Anything but an absolute https URL with a safe authority and a path.
        for url in [
            "",
            "file:///tmp/acme/app",
            "ssh://git@ghe.example/acme/app.git",
            "git@ghe.example:acme/app.git",
            "http://ghe.example/acme/app.git",
            "ext::sh -c touch% /tmp/x",
            "/tmp/acme/app",
            "C:/repos/app",
            "acme/app",
            "https://",
            "https:///acme/app.git",
            "https://ghe.example",
            "https://ghe.ex;ample/acme/app.git",
            " https://ghe.example/acme/app.git",
            "https://ghe.example/acme/app.git\n",
        ] {
            assert!(
                refused(
                    clone_row("acme/app", web, url),
                    "ghe.example:8443",
                    "acme/app"
                )
                .contains("clone address"),
                "{url:?}",
            );
        }
    }

    /// The Issues panel reads `rows` and `capped` off this page, exactly as the PR
    /// panel reads [`PrListPage`].
    #[test]
    fn issue_list_page_wire_keys() {
        let page = IssueListPage {
            rows: vec![crate::github::issue::IssueInfo {
                number: 3,
                url: "u".into(),
                title: "t".into(),
                state: "OPEN".into(),
                created_at: String::new(),
                updated_at: String::new(),
                author: None,
                labels: Vec::new(),
            }],
            capped: true,
        };
        let wire = serde_json::to_value(&page).unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["capped", "rows"]);
        assert_eq!(wire["capped"], serde_json::json!(true));
        assert_eq!(wire["rows"][0]["number"], serde_json::json!(3));
        assert_eq!(wire["rows"][0]["createdAt"], serde_json::json!(""));
    }

    /// The MCP-facing edit is the save without the clear signal, so `update_release`
    /// with empty notes keeps them; only the save is a Tauri command.
    #[test]
    fn release_edit_is_the_save_without_a_clear() {
        let src = include_str!("mod.rs").replace("\r\n", "\n");
        let src = src.split("\nmod tests {").next().unwrap();
        let scan = Scan::of_fn("forge/mod.rs", src, "forge_release_edit");
        // The one save of any callee suffix is the plain call, handed no clear.
        let wrapper = |s: &Scan| -> Result<(), String> {
            let saves = s.reach("forge_release_save");
            if saves.len() != 1 {
                return Err("one save".into());
            }
            let plain = saves.first().is_some_and(|c| {
                c.kind() == Kind::Call
                    && c.is_named("forge_release_save")
                    && c.args_are(&[
                        "repo_path",
                        "tag",
                        "title",
                        "notes",
                        "prerelease",
                        "draft",
                        "latest",
                        "None",
                    ])
            });
            if !plain {
                return Err("the save without a clear".into());
            }
            Ok(())
        };
        if let Err(clause) = wrapper(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let save = "forge_release_save(";
        let decoy = "let _ = \"forge_release_save(repo_path, tag, None) forge_release_save(a)\"";
        for (what, mutant, clause) in [
            (
                "a wrapper that clears",
                body.replacen("latest, None,", "latest, Some(true),", 1),
                "the save without a clear",
            ),
            (
                "a second save",
                appended(label, &body, "forge_release_save(a)"),
                "one save",
            ),
            (
                "a suffixed second save",
                appended(label, &body, "x.forge_release_save(a)"),
                "one save",
            ),
            (
                "a method save",
                body.replacen(save, "x.forge_release_save(", 1),
                "the save without a clear",
            ),
            (
                "a longer-named save",
                body.replacen(save, "xforge_release_save(", 1),
                "the save without a clear",
            ),
            (
                "a literal save",
                appended(label, &body.replacen(save, "other_save(", 1), decoy),
                "one save",
            ),
        ] {
            flips(&wrapper, &scan, &mutant, what, clause);
        }
        holds(
            &wrapper,
            &scan,
            &appended(label, &body, decoy),
            "a literal save",
        );
        let head = |name: &str| {
            let at = src.find(&format!("pub async fn {name}(")).unwrap();
            src[..at].rsplit("\n\n").next().unwrap().to_string()
        };
        assert!(head("forge_release_save").contains("#[tauri::command]"));
        assert!(!head("forge_release_edit").contains("#[tauri::command]"));
    }

    /// An absent flag keeps the notes, and both forge arms get the save's own flag:
    /// a default of "clear" would let the MCP edit's empty notes wipe them.
    #[test]
    fn release_save_keeps_notes_unless_asked_and_hands_both_arms_the_flag() {
        let src = include_str!("mod.rs").replace("\r\n", "\n");
        let src = src.split("\nmod tests {").next().unwrap();
        let scan = Scan::of_fn("forge/mod.rs", src, "forge_release_save");
        let pinned = |s: &Scan| -> Result<(), String> {
            // The default is that whole statement: no annotation, no `mut`, no let-else.
            let default = s.nodes().iter().any(|n| {
                n.kind() == Kind::Local && n.is("let clear = clear_notes.unwrap_or(false);")
            });
            if !default {
                return Err("absent flag keeps".into());
            }
            // Each forge's one save, of any module prefix, is handed the default's flag.
            let one = |module: &str, args: &[&str]| {
                let saves = s
                    .nodes()
                    .kind(Kind::Call)
                    .filter(|c| c.path().ends_with(module));
                saves.len() == 1
                    && saves
                        .first()
                        .is_some_and(|c| c.is_named(module) && c.args_are(args))
            };
            let gitlab = ["&repo_path", "&tag", "&title", "&notes", "clear"];
            if !one("gitlab::edit_release", &gitlab) {
                return Err("gitlab arm".into());
            }
            let github = [
                "&repo_path",
                "&tag",
                "&title",
                "&notes",
                "prerelease",
                "draft",
                "latest",
                "clear",
            ];
            if !one("github::edit_release", &github) {
                return Err("github arm".into());
            }
            Ok(())
        };
        if let Err(clause) = pinned(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let gl = "gitlab::edit_release(";
        let decoy = "let _ = \"gitlab::edit_release(&repo_path, &tag, &title, &notes, clear)\"";
        for (what, mutant, clause) in [
            (
                "a default that clears",
                body.replacen("unwrap_or(false)", "unwrap_or(true)", 1),
                "absent flag keeps",
            ),
            (
                "an annotated default",
                body.replacen("let clear = ", "let clear: bool = ", 1),
                "absent flag keeps",
            ),
            (
                "the default as token-shape macro input",
                body.replacen(
                    "let clear = clear_notes.unwrap_or(false);",
                    "m!(=> f(let clear = clear_notes.unwrap_or(false);));",
                    1,
                ),
                "absent flag keeps",
            ),
            (
                "a GitLab save without the flag",
                body.replacen("&notes, clear)", "&notes, false)", 1),
                "gitlab arm",
            ),
            (
                "a GitHub save without the flag",
                body.replacen("latest, clear,", "latest, false,", 1),
                "github arm",
            ),
            (
                "a second GitLab save",
                appended(label, &body, "gitlab::edit_release(a)"),
                "gitlab arm",
            ),
            (
                "a second GitHub save",
                appended(label, &body, "github::edit_release(a)"),
                "github arm",
            ),
            (
                "a longer-named GitLab save",
                body.replacen(gl, "xgitlab::edit_release(", 1),
                "gitlab arm",
            ),
            (
                "a longer-named GitHub save",
                body.replacen("github::edit_release(", "xgithub::edit_release(", 1),
                "github arm",
            ),
            (
                "a literal GitLab save",
                appended(label, &body.replacen(gl, "gitlab::other(", 1), decoy),
                "gitlab arm",
            ),
            (
                "a second longer-named GitLab save",
                appended(label, &body, "xgitlab::edit_release(a)"),
                "gitlab arm",
            ),
        ] {
            flips(&pinned, &scan, &mutant, what, clause);
        }
        holds(
            &pinned,
            &scan,
            &appended(label, &body, decoy),
            "a literal save",
        );
    }

    /// Runs the walker over canned page sizes; returns its result and the pages asked for.
    async fn walk_canned(
        sizes: &[usize],
        fail_on: Option<usize>,
        max_pages: usize,
    ) -> (AppResult<(Vec<u32>, bool)>, Vec<usize>) {
        let requested = std::cell::RefCell::new(Vec::new());
        let budget = std::time::Duration::from_secs(30);
        let out = walk_numbered_pages(100, max_pages, budget, |page| {
            requested.borrow_mut().push(page);
            let rows = sizes.get(page - 1).copied().unwrap_or(0);
            async move {
                if fail_on == Some(page) {
                    Err(AppError::InvalidArgument(format!("page {page} failed")))
                } else {
                    Ok(vec![0u32; rows])
                }
            }
        })
        .await;
        (out, requested.into_inner())
    }

    #[tokio::test]
    async fn forge_user_list_walk_stops_on_a_short_page() {
        let (out, asked) = walk_canned(&[], None, 10).await;
        assert_eq!(out.expect("ok"), (vec![], false));
        assert_eq!(asked, [1]);

        let (out, asked) = walk_canned(&[37], None, 10).await;
        let (rows, truncated) = out.expect("ok");
        assert_eq!((rows.len(), truncated), (37, false));
        assert_eq!(asked, [1]);

        // A full page then an empty one is a complete list of exactly one page.
        let (out, asked) = walk_canned(&[100, 0], None, 10).await;
        let (rows, truncated) = out.expect("ok");
        assert_eq!((rows.len(), truncated), (100, false));
        assert_eq!(asked, [1, 2]);

        let (out, asked) = walk_canned(&[100, 100, 12], None, 10).await;
        let (rows, truncated) = out.expect("ok");
        assert_eq!((rows.len(), truncated), (212, false));
        assert_eq!(asked, [1, 2, 3]);
    }

    #[tokio::test]
    async fn forge_user_list_walk_reports_truncated_at_the_page_bound() {
        let (out, asked) = walk_canned(&[100; 12], None, 10).await;
        let (rows, truncated) = out.expect("ok");
        assert_eq!((rows.len(), truncated), (1000, true));
        assert_eq!(asked.len(), 10);

        // A page larger than the page size still reads full.
        let (out, asked) = walk_canned(&[150, 150], None, 2).await;
        let (rows, truncated) = out.expect("ok");
        assert_eq!((rows.len(), truncated), (300, true));
        assert_eq!(asked, [1, 2]);
    }

    #[tokio::test]
    async fn forge_user_list_walk_fails_whole_on_a_failed_page() {
        let (out, asked) = walk_canned(&[100, 100, 100], Some(2), 10).await;
        assert!(out.is_err(), "a mid-walk failure returns no partial list");
        assert_eq!(asked, [1, 2], "page 3 is never requested");
    }

    /// An empty comment carrying attachments keeps the cores' own refusal, ahead of
    /// every attachment check (which would report the missing staged file instead).
    #[tokio::test]
    async fn an_empty_comment_with_attachments_is_refused_before_its_checks() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        let refs = || {
            Some(crate::attachments::AttachmentRefs {
                session: "0123456789abcdef0123456789abcdef".into(),
                names: vec!["image-1.png".into()],
            })
        };
        fn required(r: &AppResult<crate::attachments::CommentOutcome>) -> bool {
            matches!(r, Err(AppError::InvalidArgument(m)) if m == "a comment is required")
        }
        for origin in ["https://github.com/o/r.git", "https://gitlab.com/o/r.git"] {
            let dir = tempfile::Builder::new()
                .prefix("gd-attach-empty-")
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().to_string_lossy().into_owned();
            run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            run_git(
                Some(&repo),
                &["remote", "add", "origin", origin],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            let pr = forge_pr_comment(repo.clone(), 1, " \n".into(), None, None, refs()).await;
            assert!(required(&pr), "{origin} PR comment: {pr:?}");
            let issue = forge_issue_comment(repo, 1, String::new(), None, refs()).await;
            assert!(required(&issue), "{origin} issue comment: {issue:?}");
        }
    }

    #[test]
    fn close_reason_parses_the_api_spellings_and_refuses_the_rest() {
        for (input, want) in [
            ("", CloseReason::Completed),
            ("completed", CloseReason::Completed),
            ("not_planned", CloseReason::NotPlanned),
        ] {
            assert_eq!(CloseReason::parse(input).unwrap(), want, "{input:?}");
        }
        for input in [
            "duplicate",
            "not planned",
            "NOT_PLANNED",
            " completed",
            "garbage",
        ] {
            let refused = CloseReason::parse(input);
            assert!(
                matches!(&refused, Err(AppError::InvalidArgument(m))
                    if *m == format!("unknown close reason: {input}")),
                "{input:?}: {refused:?}"
            );
        }
        assert_eq!(CloseReason::Completed.as_api_str(), "completed");
        assert_eq!(CloseReason::NotPlanned.as_api_str(), "not_planned");
    }

    /// The same unknown reason is refused on both forges, ahead of the dispatch. The
    /// remotes' owner and the issue number don't exist, so a regressed guard reaches
    /// no real issue.
    #[tokio::test]
    async fn an_unknown_close_reason_is_refused_on_every_forge() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        for origin in [
            "https://github.com/gd-test-no-such-owner/none.git",
            "https://gitlab.com/gd-test-no-such-owner/none.git",
        ] {
            let dir = tempfile::Builder::new()
                .prefix("gd-close-reason-")
                .tempdir()
                .expect("create temp dir");
            let repo = dir.path().to_string_lossy().into_owned();
            run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            run_git(
                Some(&repo),
                &["remote", "add", "origin", origin],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            let out = forge_issue_close(repo, 2_147_483_647, "garbage".into(), None).await;
            assert!(
                matches!(&out, Err(AppError::InvalidArgument(m))
                    if m == "unknown close reason: garbage"),
                "{origin}: {out:?}"
            );
        }
    }

    /// An unknown lens keeps its own refusal ahead of every attachment check on GitHub.
    #[tokio::test]
    async fn an_unknown_lens_with_attachments_is_refused_before_its_checks() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        let refs = || {
            Some(crate::attachments::AttachmentRefs {
                session: "0123456789abcdef0123456789abcdef".into(),
                names: vec!["image-1.png".into()],
            })
        };
        fn unknown(r: &AppResult<crate::attachments::CommentOutcome>) -> bool {
            matches!(r, Err(AppError::InvalidArgument(m)) if m == "unknown remote lens: bogus")
        }
        let dir = tempfile::Builder::new()
            .prefix("gd-attach-lens-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["remote", "add", "origin", "https://github.com/o/r.git"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let body = "![x](image-1.png)".to_string();
        let lens = || Some("bogus".to_string());
        let pr = forge_pr_comment(repo.clone(), 1, body.clone(), None, lens(), refs()).await;
        assert!(unknown(&pr), "PR comment: {pr:?}");
        let issue = forge_issue_comment(repo, 1, body, lens(), refs()).await;
        assert!(unknown(&issue), "issue comment: {issue:?}");
    }

    /// A temp repository whose only configuration is an `origin` URL.
    async fn origin_only_repo(origin: &str) -> tempfile::TempDir {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        let dir = tempfile::Builder::new()
            .prefix("gd-attach-edit-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["remote", "add", "origin", origin],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        dir
    }

    fn edit_refs() -> Option<crate::attachments::AttachmentRefs> {
        Some(crate::attachments::AttachmentRefs {
            session: "0123456789abcdef0123456789abcdef".into(),
            names: vec!["image-1.png".into()],
        })
    }

    fn refused_with(r: &AppResult<crate::attachments::EditOutcome>, sentence: &str) -> bool {
        matches!(r, Err(AppError::InvalidArgument(m)) if m == sentence)
    }

    /// An empty title on an edit carrying attachments keeps each core's own refusal,
    /// ahead of every attachment check (which would report the missing staged file).
    #[tokio::test]
    async fn an_empty_title_on_an_edit_with_attachments_is_refused_before_its_checks() {
        let body = || "![x](image-1.png)".to_string();
        for (origin, pr_sentence) in [
            ("https://github.com/o/r.git", "a PR title is required"),
            (
                "https://gitlab.com/o/r.git",
                "a merge request title is required",
            ),
        ] {
            let dir = origin_only_repo(origin).await;
            let repo = dir.path().to_string_lossy().into_owned();
            let pr = forge_pr_edit(
                repo.clone(),
                1,
                " \n".into(),
                body(),
                None,
                None,
                edit_refs(),
            )
            .await;
            assert!(refused_with(&pr, pr_sentence), "{origin} PR edit: {pr:?}");
            let issue = forge_issue_edit(repo, 1, " \n".into(), body(), None, edit_refs()).await;
            assert!(
                refused_with(&issue, "an issue title is required"),
                "{origin} issue edit: {issue:?}"
            );
        }
    }

    /// An unknown lens on a GitHub edit carrying attachments keeps its own refusal.
    #[tokio::test]
    async fn an_unknown_lens_on_an_edit_with_attachments_is_refused_before_its_checks() {
        let dir = origin_only_repo("https://github.com/o/r.git").await;
        let repo = dir.path().to_string_lossy().into_owned();
        let body = || "![x](image-1.png)".to_string();
        let lens = || Some("bogus".to_string());
        let unknown = "unknown remote lens: bogus";
        let pr = forge_pr_edit(
            repo.clone(),
            1,
            "T".into(),
            body(),
            lens(),
            None,
            edit_refs(),
        )
        .await;
        assert!(refused_with(&pr, unknown), "PR edit: {pr:?}");
        let issue = forge_issue_edit(repo, 1, "T".into(), body(), lens(), edit_refs()).await;
        assert!(refused_with(&issue, unknown), "issue edit: {issue:?}");
    }

    /// Bitbucket answers an edit carrying attachments before any call: the PR edit with
    /// the attachment refusal, the issue edit with its issues refusal.
    #[tokio::test]
    async fn bitbucket_edits_with_attachments_are_refused_before_any_call() {
        let dir = origin_only_repo("https://bitbucket.org/o/r.git").await;
        let repo = dir.path().to_string_lossy().into_owned();
        let body = || "![x](image-1.png)".to_string();
        let pr = forge_pr_edit(repo.clone(), 1, "T".into(), body(), None, None, edit_refs()).await;
        assert!(
            refused_with(&pr, crate::attachments::BITBUCKET_REFUSAL),
            "PR edit: {pr:?}"
        );
        let issue = forge_issue_edit(repo, 1, "T".into(), body(), None, edit_refs()).await;
        assert!(
            refused_with(&issue, "Bitbucket issues aren't supported yet."),
            "issue edit: {issue:?}"
        );
    }

    /// The refusal an issue create returned, if it is `InvalidArgument(sentence)`.
    fn create_refused_with(
        r: &AppResult<crate::attachments::PrCreateOutcome>,
        sentence: &str,
    ) -> bool {
        matches!(r, Err(AppError::InvalidArgument(m)) if m == sentence)
    }

    async fn create_issue_with_attachments(
        repo: String,
        title: &str,
        lens: Option<String>,
    ) -> AppResult<crate::attachments::PrCreateOutcome> {
        forge_issue_create(
            repo,
            title.into(),
            "![x](image-1.png)".into(),
            vec!["bug".into()],
            vec!["a".into()],
            Some(3),
            Some("Bug".into()),
            lens,
            edit_refs(),
        )
        .await
    }

    /// An empty title on an issue create carrying attachments keeps the core's own
    /// refusal on GitHub and GitLab, ahead of every attachment check.
    #[tokio::test]
    async fn an_empty_title_on_an_issue_create_with_attachments_is_refused_before_its_checks() {
        for origin in ["https://github.com/o/r.git", "https://gitlab.com/o/r.git"] {
            let dir = origin_only_repo(origin).await;
            let repo = dir.path().to_string_lossy().into_owned();
            let r = create_issue_with_attachments(repo, " \n", None).await;
            assert!(
                create_refused_with(&r, "an issue title is required"),
                "{origin}: {:?}",
                r.as_ref().err()
            );
        }
    }

    /// An unknown lens on a GitHub issue create carrying attachments keeps its own refusal.
    #[tokio::test]
    async fn an_unknown_lens_on_an_issue_create_with_attachments_is_refused_before_its_checks() {
        let dir = origin_only_repo("https://github.com/o/r.git").await;
        let repo = dir.path().to_string_lossy().into_owned();
        let r = create_issue_with_attachments(repo, "T", Some("bogus".into())).await;
        assert!(
            create_refused_with(&r, "unknown remote lens: bogus"),
            "{:?}",
            r.as_ref().err()
        );
    }

    /// Bitbucket answers an issue create carrying attachments with its issues refusal.
    #[tokio::test]
    async fn bitbucket_issue_create_with_attachments_is_refused_before_any_call() {
        let dir = origin_only_repo("https://bitbucket.org/o/r.git").await;
        let repo = dir.path().to_string_lossy().into_owned();
        let r = create_issue_with_attachments(repo, "T", None).await;
        assert!(
            create_refused_with(&r, "Bitbucket issues aren't supported yet."),
            "{:?}",
            r.as_ref().err()
        );
    }

    /// Runs the walker over full pages on a fake clock that each fetch moves `step`
    /// seconds; returns its result and the pages asked for.
    async fn walk_on_clock(
        step: u64,
        budget: u64,
        max_pages: usize,
    ) -> (AppResult<(Vec<u32>, bool)>, Vec<usize>) {
        let base = std::time::Instant::now();
        let elapsed = std::cell::Cell::new(0u64);
        let requested = std::cell::RefCell::new(Vec::new());
        let out = walk_numbered_pages_clocked(
            100,
            max_pages,
            std::time::Duration::from_secs(budget),
            || base + std::time::Duration::from_secs(elapsed.get()),
            |page| {
                requested.borrow_mut().push(page);
                elapsed.set(elapsed.get() + step);
                async { Ok(vec![0u32; 100]) }
            },
        )
        .await;
        (out, requested.into_inner())
    }

    #[tokio::test]
    async fn forge_user_list_walk_fails_once_its_budget_is_spent() {
        // Pages at 0s and 20s start inside a 30s budget; the third would start at 40s.
        let (out, asked) = walk_on_clock(20, 30, 10).await;
        assert!(
            matches!(out, Err(AppError::Timeout(30))),
            "a spent budget fails the read as a timed-out page does: {out:?}"
        );
        assert_eq!(asked, [1, 2], "no page starts after the budget is spent");

        // The first page always runs, however long it takes, and a walk inside its
        // budget reads to the bound.
        let (out, asked) = walk_on_clock(45, 30, 1).await;
        assert_eq!(out.expect("ok").0.len(), 100);
        assert_eq!(asked, [1]);
        let (out, asked) = walk_on_clock(1, 30, 10).await;
        assert_eq!(out.expect("ok"), (vec![0u32; 1000], true));
        assert_eq!(asked.len(), 10);
    }

    #[test]
    fn remote_host_parses_https_and_ssh_forms() {
        assert_eq!(
            remote_host("https://github.com/o/r").as_deref(),
            Some("github.com")
        );
        assert_eq!(
            remote_host("https://gitlab.acme.com:8443/g/s/r.git").as_deref(),
            Some("gitlab.acme.com"),
        );
        assert_eq!(
            remote_host("git@github.com:o/r.git").as_deref(),
            Some("github.com")
        );
        assert_eq!(
            remote_host("ssh://git@gitlab.com/g/r.git").as_deref(),
            Some("gitlab.com")
        );
        // Mixed case is normalized.
        assert_eq!(
            remote_host("https://GitLab.com/o/r").as_deref(),
            Some("gitlab.com")
        );
        // No host → None (local path).
        assert_eq!(remote_host("/local/path"), None);
    }

    #[test]
    fn remote_host_keeps_bracketed_ipv6_literals_whole() {
        // The brackets ride along — they're git's own spelling and the only form a
        // downstream `host[:port]` splitter reads correctly.
        assert_eq!(
            remote_host("https://[2001:db8::1]:8443/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        assert_eq!(
            remote_host("https://[2001:DB8::1]/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        assert_eq!(
            remote_host("ssh://git@[2001:db8::1]/g/r.git").as_deref(),
            Some("[2001:db8::1]"),
        );
        // scp form: the `:` after `]` is the path separator.
        assert_eq!(
            remote_host("git@[2001:db8::1]:o/r.git").as_deref(),
            Some("[2001:db8::1]"),
        );
        assert_eq!(
            remote_host("https://user@[2001:db8::1]:8443/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        // An unterminated bracket or an empty one is no host at all.
        assert_eq!(remote_host("https://[2001:db8::1/o/r"), None);
        assert_eq!(remote_host("https://[]/o/r"), None);
    }

    /// The session health probe reads host and authority side by side under paired
    /// github.com fallbacks, so a URL must yield both or neither.
    #[test]
    fn remote_host_and_authority_agree_on_having_a_host() {
        for url in [
            "https://[::1]junk/o/r",
            "git@[2001:db8::1]junk:o/r.git",
            "https://[::1/o]/r",
            "https://[::1",
            "https://[]",
            "/local/path",
        ] {
            assert_eq!(remote_host(url), None, "host {url}");
            assert_eq!(remote_authority(url), None, "authority {url}");
        }
    }

    #[test]
    fn remote_authority_keeps_the_port_remote_host_drops() {
        // The whole point: a non-default port survives, verbatim.
        assert_eq!(
            remote_authority("https://gitlab.acme.com:8443/g/s/r.git").as_deref(),
            Some("gitlab.acme.com:8443"),
        );
        // No port → identical to `remote_host`.
        assert_eq!(
            remote_authority("https://github.com/o/r").as_deref(),
            Some("github.com"),
        );
        // An explicit default port is kept as written — git normalizes it either way.
        assert_eq!(
            remote_authority("https://gitlab.acme.com:443/g/r.git").as_deref(),
            Some("gitlab.acme.com:443"),
        );
        // scp form: the `:` is a PATH separator, never a port.
        assert_eq!(
            remote_authority("git@github.com:o/r.git").as_deref(),
            Some("github.com"),
        );
        // Userinfo is dropped, port kept.
        assert_eq!(
            remote_authority("https://user@gitlab.acme.com:8443/g/r.git").as_deref(),
            Some("gitlab.acme.com:8443"),
        );
        // Scheme case doesn't matter; the host lowercases, the port rides along.
        assert_eq!(
            remote_authority("HTTPS://GitLab.Acme.com:8443/g/r").as_deref(),
            Some("gitlab.acme.com:8443"),
        );
        // A degenerate empty port drops the `:`, matching the gate's bare host.
        assert_eq!(
            remote_authority("https://gitlab.example.com:/g/r.git").as_deref(),
            Some("gitlab.example.com"),
        );
        // The full 5-digit range is a real port and survives.
        assert_eq!(
            remote_authority("https://gitlab.acme.com:65535/g/r.git").as_deref(),
            Some("gitlab.acme.com:65535"),
        );
        // A non-numeric port is not a port — fall back to the bare host.
        assert_eq!(
            remote_authority("https://gitlab.acme.com:8443x/g/r.git").as_deref(),
            Some("gitlab.acme.com"),
        );
        // No host → None (local path).
        assert_eq!(remote_authority("/local/path"), None);
        // Userinfo may contain an at-sign; its final at-sign precedes the host.
        assert_eq!(
            remote_authority("https://user:pa@ss@github.com/o/r").as_deref(),
            Some("github.com"),
        );
        // Scheme-form SSH carries a real port, unlike scp form.
        assert_eq!(
            remote_authority("ssh://git@host:2222/o/r").as_deref(),
            Some("host:2222"),
        );
        // The first colon ends the scp authority, even before a later at-sign.
        assert_eq!(
            remote_authority("user:pw@host:o/r").as_deref(),
            Some("user")
        );
        // Userinfo alone leaves no host in the authority.
        assert_eq!(remote_authority("https://user@/o/r"), None);
    }

    #[test]
    fn remote_authority_ends_before_a_query() {
        let url = "https://github.com?x@evil.com/repo";
        assert_eq!(remote_authority(url).as_deref(), Some("github.com"));
        assert_eq!(remote_path(url), None);
    }

    #[test]
    fn remote_authority_ends_before_a_fragment() {
        let url = "https://github.com#@evil.com/r";
        assert_eq!(remote_authority(url).as_deref(), Some("github.com"));
        assert_eq!(remote_path(url), None);
    }

    #[test]
    fn remote_authority_does_not_take_a_host_from_the_query() {
        assert_eq!(
            remote_authority("https://evil.com?x@github.com/repo").as_deref(),
            Some("evil.com"),
        );
    }

    #[test]
    fn remote_authority_ssh_question_mark_stays_in_authority() {
        let url = "ssh://evil.com?x@github.com/o/r";
        assert_eq!(remote_authority(url).as_deref(), Some("github.com"));
        assert_eq!(remote_path(url).as_deref(), Some("o/r"));
    }

    #[test]
    fn remote_authority_ssh_hash_stays_in_authority() {
        let url = "ssh://github.com#@evil.com/r";
        assert_eq!(remote_authority(url).as_deref(), Some("evil.com"));
        assert_eq!(remote_path(url).as_deref(), Some("r"));
    }

    #[test]
    fn remote_authority_scp_unclosed_bracket_uses_first_colon() {
        let url = "a:b@[x@github.com:o/r";
        assert_eq!(remote_authority(url).as_deref(), Some("a"));
        assert_eq!(remote_path(url).as_deref(), Some("b@[x@github.com:o/r"));
    }

    #[test]
    fn remote_authority_scp_first_bracketed_host_owns_path() {
        let url = "u@[2001:db8::1]:x@[2001:db8::2]:y";
        assert_eq!(remote_authority(url).as_deref(), Some("[2001:db8::1]"));
        assert_eq!(remote_path(url).as_deref(), Some("x@[2001:db8::2]:y"));
    }

    #[test]
    fn remote_authority_scp_userinfo_bracket_precedes_leading_bracket() {
        let url = "[::1]:o@[2001:db8::2]:r";
        assert_eq!(remote_authority(url).as_deref(), Some("[2001:db8::2]"));
        assert_eq!(remote_path(url).as_deref(), Some("r"));
    }

    #[test]
    fn remote_authority_bracket_after_slash_stays_path_data() {
        for (url, path) in [
            ("git@github.com:o/x@[2001:db8::2]:r", "o/x@[2001:db8::2]:r"),
            (
                "ssh://git@github.com/o/x@[2001:db8::2]/r",
                "o/x@[2001:db8::2]/r",
            ),
        ] {
            assert_eq!(
                remote_authority(url).as_deref(),
                Some("github.com"),
                "{url}"
            );
            assert_eq!(remote_path(url).as_deref(), Some(path), "{url}");
        }
    }

    #[test]
    fn remote_authority_scp_repeated_bracket_hosts_refuse_partial_authority() {
        let url = "u@[other]@[::1]:p";
        assert_eq!(remote_authority(url), None);
        assert_eq!(remote_path(url), None);
    }

    #[test]
    fn remote_authority_scp_userinfo_bracket_keeps_the_host_bare() {
        assert_eq!(remote_authority("u[@host:22/o/r").as_deref(), Some("host"));
    }

    #[test]
    fn remote_authority_scp_mid_host_bracket_keeps_the_host_bare() {
        assert_eq!(remote_authority("host[x:22/r").as_deref(), Some("host[x"));
    }

    #[test]
    fn remote_authority_scp_bracketed_host_follows_userinfo() {
        for (url, path) in [("user:pw@[::1]:o/r", "o/r"), ("x@y@[::1]:p", "p")] {
            assert_eq!(remote_authority(url).as_deref(), Some("[::1]"), "{url}");
            assert_eq!(remote_path(url).as_deref(), Some(path), "{url}");
        }
    }

    #[test]
    fn remote_authority_brackets_ipv6_hosts_and_their_ports() {
        assert_eq!(
            remote_authority("https://[2001:db8::1]:8443/o/r").as_deref(),
            Some("[2001:db8::1]:8443"),
        );
        assert_eq!(
            remote_authority("https://[2001:db8::1]/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        assert_eq!(
            remote_authority("HTTPS://[2001:DB8::1]:8443/o/r").as_deref(),
            Some("[2001:db8::1]:8443"),
        );
        assert_eq!(
            remote_authority("https://user@[::1]:8443/o/r").as_deref(),
            Some("[::1]:8443"),
        );
        // scp form: the `:` after `]` is the path separator, never a port.
        assert_eq!(
            remote_authority("git@[2001:db8::1]:o/r.git").as_deref(),
            Some("[2001:db8::1]"),
        );
        // A non-port segment falls back to the bare host, injection shapes included.
        assert_eq!(
            remote_authority("https://[2001:db8::1]:8443x/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        assert_eq!(
            remote_authority("https://[2001:db8::1]:443.helper=!evil/o/r").as_deref(),
            Some("[2001:db8::1]"),
        );
        // A remainder after `]` that isn't a `:port` is no authority, in either regime.
        assert_eq!(remote_authority("https://[2001:db8::1]junk/o/r"), None);
        assert_eq!(remote_authority("git@[2001:db8::1]junk:o/r.git"), None);
        assert_eq!(remote_authority("https://[::1"), None);
        assert_eq!(remote_authority("https://[]"), None);
        assert_eq!(
            remote_authority("https://[::1]:65535/o/r").as_deref(),
            Some("[::1]:65535"),
        );
    }

    #[test]
    fn a_crafted_port_segment_never_reaches_a_credential_key() {
        // A remote URL any opened repo's .git/config can carry. git splits a `-c` at its
        // FIRST `=`, so keeping this port verbatim would key an attacker-chosen `!`-shell
        // helper on `credential.https://github.com:443` — which matches plain github.com.
        let poisoned = "https://github.com:443.helper=!evil #/o/r.git";
        assert_eq!(remote_authority(poisoned).as_deref(), Some("github.com"));
        // The gate's own spelling is unchanged, so the two agree again.
        assert_eq!(remote_host(poisoned).as_deref(), Some("github.com"));
    }

    #[test]
    fn is_safe_authority_admits_hosts_and_numeric_ports_only() {
        assert!(is_safe_authority("github.com"));
        assert!(is_safe_authority("gitlab.acme-corp.com:8443"));
        assert!(is_safe_authority("gitlab.acme.com:65535"));
        // Config/shell syntax a crafted remote can carry through the URL parse.
        assert!(!is_safe_authority("github.com:443.helper=!evil #"));
        assert!(!is_safe_authority("github.com;rm -rf /"));
        assert!(!is_safe_authority("github.com:8443x"));
        assert!(!is_safe_authority("git hub.com"));
        assert!(!is_safe_authority("host:"));
        assert!(!is_safe_authority("host:123456"));
        assert!(!is_safe_authority(":8443"));
        assert!(!is_safe_authority(""));
    }

    #[test]
    fn is_safe_authority_admits_bracketed_ipv6_literals() {
        assert!(is_safe_authority("[2001:db8::1]"));
        assert!(is_safe_authority("[::1]"));
        assert!(is_safe_authority("[2001:db8::1]:8443"));
        assert!(is_safe_authority("[::ffff:192.0.2.1]"));
        assert!(is_safe_authority("[::1]:65535"));
        // Malformed brackets, and the unbracketed spelling no splitter reads right.
        assert!(!is_safe_authority("[]"));
        assert!(!is_safe_authority("[::1"));
        assert!(!is_safe_authority("::1]"));
        assert!(!is_safe_authority("2001:db8::1"));
        // Brackets are IPv6-only, so an interior without a `:` is not one.
        assert!(!is_safe_authority("[gh.com]"));
        // The port rules are the bare host's, applied after the bracket close.
        assert!(!is_safe_authority("[::1]:"));
        assert!(!is_safe_authority("[::1]:123456"));
        assert!(!is_safe_authority("[::1]:8443x"));
        assert!(!is_safe_authority("[::1]x"));
        assert!(!is_safe_authority("[::1] "));
        // Config/shell syntax stays out, and a zone id fails closed.
        assert!(!is_safe_authority("[::1];rm -rf /"));
        assert!(!is_safe_authority("[::1%25eth0]"));
        assert!(!is_safe_authority("[2001:db8::1]:443.helper=!evil #"));
    }

    /// The web authority's port rules, including the elision that has to agree
    /// with the browser `URL` spelling the item side is parsed with.
    #[test]
    fn web_authority_elides_only_the_scheme_default_web_port() {
        let a = |u: &str| web_authority(u).unwrap_or_default();

        // https: the default elides, anything else is the instance's identity.
        assert_eq!(a("https://gitlab.example/team/repo"), "gitlab.example");
        assert_eq!(a("https://gitlab.example:443/team/repo"), "gitlab.example");
        assert_eq!(
            a("https://gitlab.example:8443/team/repo"),
            "gitlab.example:8443"
        );
        // http keeps its own default.
        assert_eq!(a("http://gitea.example:80/team/repo"), "gitea.example");
        assert_eq!(
            a("http://gitea.example:8080/team/repo"),
            "gitea.example:8080"
        );
        // Case folds, so the two sides compare without either re-normalizing.
        assert_eq!(a("https://GitLab.EXAMPLE/team/repo"), "gitlab.example");

        // scp-style carries no port — that `:` opens the path.
        assert_eq!(a("git@gitlab.example:team/repo.git"), "gitlab.example");

        // A TRANSPORT port is dropped, never carried: ssh on 2222 beside a web UI
        // on 443 is the common self-managed shape, and keeping it would make the
        // checkout fail to match its own instance's items.
        assert_eq!(a("ssh://git@gitlab.example:22/team/repo"), "gitlab.example");
        assert_eq!(
            a("ssh://git@gitlab.example:2222/team/repo"),
            "gitlab.example"
        );
        assert_eq!(a("git://gitlab.example:9418/team/repo"), "gitlab.example");

        // A bracketed IPv6 literal keeps its brackets, and its default elides.
        assert_eq!(a("https://[2001:db8::1]:443/team/repo"), "[2001:db8::1]");
        assert_eq!(
            a("https://[2001:db8::1]:8443/team/repo"),
            "[2001:db8::1]:8443"
        );

        // No parseable host → unproven.
        assert_eq!(web_authority(""), None);
        assert_eq!(web_authority("   "), None);
        // A Windows drive-path remote reads as host "c" here, exactly as
        // `remote_host`/`remote_authority` already spell it — harmless for an
        // identity proof, since no provider item can present that authority.
        assert_eq!(a("C:/local/path"), "c");
    }

    #[test]
    fn is_https_remote_distinguishes_https_from_ssh() {
        assert!(is_https_remote("https://github.com/o/r.git"));
        assert!(!is_https_remote("git@github.com:o/r.git"));
        assert!(!is_https_remote("ssh://git@github.com/o/r.git"));
        // Plain http never matches the https-keyed helper entry we format.
        assert!(!is_https_remote("http://github.example.com/o/r.git"));
        // Schemes are case-insensitive; `HTTPS://` is still https.
        assert!(is_https_remote("HTTPS://github.com/o/r.git"));
        assert!(is_https_remote("  HttPs://github.com/o/r.git  "));
        assert!(!is_https_remote("HTTP://github.example.com/o/r.git"));
    }

    #[test]
    fn provider_for_remote_host_classifies_by_requested_host() {
        let glab_hosts = vec!["gitlab.acme.com".to_string()];
        // Canonical hosts route directly, no glab config needed.
        assert_eq!(
            provider_for_remote_host("gitlab.com", &[]),
            Some(Provider::GitLab)
        );
        assert_eq!(
            provider_for_remote_host("bitbucket.org", &[]),
            Some(Provider::Bitbucket)
        );
        // github.com → None (gh-default routing), even if it somehow appears in glab_hosts.
        assert_eq!(provider_for_remote_host("github.com", &glab_hosts), None);
        // A glab-known custom host is self-managed GitLab.
        assert_eq!(
            provider_for_remote_host("gitlab.acme.com", &glab_hosts),
            Some(Provider::GitLab)
        );
        // An unknown host (GHE or otherwise) → None.
        assert_eq!(
            provider_for_remote_host("github.example.com", &glab_hosts),
            None
        );
    }

    #[test]
    fn only_canonical_hosts_route_away_from_github() {
        assert_eq!(provider_for_host("gitlab.com"), Some(Provider::GitLab));
        assert_eq!(
            provider_for_host("bitbucket.org"),
            Some(Provider::Bitbucket)
        );
        // GitHub.com + Enterprise + self-managed GitLab → None: gh's own detection stays
        // authoritative for GitHub; self-managed GitLab resolves later in `detect_non_github`.
        assert_eq!(provider_for_host("github.com"), None);
        assert_eq!(provider_for_host("github.acme.com"), None);
        assert_eq!(provider_for_host("gitlab.acme.com"), None);
    }

    #[test]
    fn remote_path_extracts_project_path() {
        // A raw slash ends the authority, so the later at-sign belongs to the path.
        let url = "https://tok/en@github.com/o/r";
        assert_eq!(remote_authority(url).as_deref(), Some("tok"));
        assert_eq!(remote_path(url).as_deref(), Some("en@github.com/o/r"));
        for (url, authority, path) in [
            (
                "https://github.com/x@evil.com/repo",
                "github.com",
                "x@evil.com/repo",
            ),
            ("https://github.com/o/a@b.git", "github.com", "o/a@b"),
            (
                "ssh://git@host:2222/o/a@evil.com/r",
                "host:2222",
                "o/a@evil.com/r",
            ),
            ("https://host:443.helper=!evil/o/a@b.git", "host", "o/a@b"),
            (
                "git@github.com:x@evil.com/repo.git",
                "github.com",
                "x@evil.com/repo",
            ),
            ("github.com:o/a@b.git", "github.com", "o/a@b"),
            ("https://github.com/@", "github.com", "@"),
        ] {
            assert_eq!(
                remote_authority(url).as_deref(),
                Some(authority),
                "authority {url}"
            );
            assert_eq!(remote_path(url).as_deref(), Some(path), "path {url}");
        }
        assert_eq!(
            remote_path("https://user@github.com/o/r.git").as_deref(),
            Some("o/r")
        );
        assert_eq!(
            remote_path("git@github.com:o/r.git").as_deref(),
            Some("o/r")
        );
        // https, with and without .git, default and custom port.
        assert_eq!(
            remote_path("https://gitlab.com/group/repo.git").as_deref(),
            Some("group/repo")
        );
        assert_eq!(
            remote_path("https://gitlab.com/group/repo").as_deref(),
            Some("group/repo")
        );
        assert_eq!(
            remote_path("https://gitlab.acme.com:8443/g/sub/repo.git").as_deref(),
            Some("g/sub/repo"),
        );
        // scp form keeps the nested group path.
        assert_eq!(
            remote_path("git@gitlab.com:group/sub/repo.git").as_deref(),
            Some("group/sub/repo")
        );
        assert_eq!(
            remote_path("ssh://git@gitlab.com/group/repo.git").as_deref(),
            Some("group/repo")
        );
        // GitHub `owner/repo` slug (what `gh_origin_slug` passes to `gh -R`),
        // in https and scp forms with and without `.git`.
        assert_eq!(
            remote_path("https://github.com/theBGuy/biome.git").as_deref(),
            Some("theBGuy/biome")
        );
        assert_eq!(
            remote_path("git@github.com:theBGuy/biome.git").as_deref(),
            Some("theBGuy/biome")
        );
        assert_eq!(
            remote_path("https://github.com/theBGuy/biome").as_deref(),
            Some("theBGuy/biome")
        );
        // host only → no path.
        assert_eq!(remote_path("https://gitlab.com"), None);
        assert_eq!(remote_path("/local/path"), None);
    }

    #[test]
    fn remote_path_parses_bracketed_hosts_and_refuses_malformed_ones() {
        for url in [
            "https://[2001:DB8::1]/o/a@b.git",
            "https://user@[2001:DB8::1]/o/a@b.git",
            "[2001:DB8::1]:o/a@b.git",
            "git@[2001:DB8::1]:o/a@b.git",
        ] {
            assert_eq!(
                remote_authority(url).as_deref(),
                Some("[2001:db8::1]"),
                "{url}"
            );
            assert_eq!(remote_host(url).as_deref(), Some("[2001:db8::1]"), "{url}");
            assert_eq!(remote_path(url).as_deref(), Some("o/a@b"), "{url}");
        }
        for url in ["https://[::1/o@evil.com/r", "file:///o@evil.com/r"] {
            assert_eq!(remote_authority(url), None, "authority {url}");
            assert_eq!(remote_path(url), None, "path {url}");
        }
        assert_eq!(
            remote_path("git@[2001:db8::1]:group/sub/repo.git").as_deref(),
            Some("group/sub/repo"),
        );
        assert_eq!(
            remote_path("https://[2001:db8::1]:8443/g/r.git").as_deref(),
            Some("g/r"),
        );
        // Host and separator but no path.
        assert_eq!(remote_path("git@[::1]:"), None);
        // The scp arm's own fail-closed refusals: an unterminated bracket, and a `/`
        // inside the span (no IPv6 literal has one — remote_authority refuses it too,
        // so the pair can't disagree and feed fork_url_from_origin a half-parse).
        assert_eq!(remote_path("git@[::1:o/r"), None);
        assert_eq!(remote_path("git@[2001:db8::1/path]:group/repo"), None);
        // The remote_authority gate: URLs it refuses yield no path from either arm,
        // so fork_url_from_origin can't splice onto a malformed origin.
        assert_eq!(
            remote_path("https://[2001:db8::1/path]:8443/group/repo"),
            None
        );
        assert_eq!(remote_path("git@[::1]junk:group/repo"), None);
        // The gate also refuses an EMPTY authority, so a file:// remote no longer
        // yields its filesystem path as a bogus owner/repo slug.
        assert_eq!(remote_path("file:///srv/repos/x"), None);
    }

    #[test]
    fn web_repo_url_derives_a_browser_link_from_any_remote_form() {
        // https, with and without `.git`.
        assert_eq!(
            web_repo_url("https://github.com/theBGuy/biome.git").as_deref(),
            Some("https://github.com/theBGuy/biome"),
        );
        assert_eq!(
            web_repo_url("https://github.com/theBGuy/biome").as_deref(),
            Some("https://github.com/theBGuy/biome"),
        );
        // scp-style ssh.
        assert_eq!(
            web_repo_url("git@github.com:theBGuy/biome.git").as_deref(),
            Some("https://github.com/theBGuy/biome"),
        );
        // `ssh://` scheme.
        assert_eq!(
            web_repo_url("ssh://git@gitlab.com/group/repo.git").as_deref(),
            Some("https://gitlab.com/group/repo"),
        );
        // GitLab subgroup — no per-provider path knowledge needed, `remote_path`
        // already keeps the whole nested path.
        assert_eq!(
            web_repo_url("https://gitlab.com/group/sub/repo.git").as_deref(),
            Some("https://gitlab.com/group/sub/repo"),
        );
        // Self-managed host with a port, both https and scp form.
        assert_eq!(
            web_repo_url("https://gitlab.acme.com:8443/g/r.git").as_deref(),
            Some("https://gitlab.acme.com:8443/g/r"),
        );
        assert_eq!(
            web_repo_url("git@git.corp.internal:team/svc.git").as_deref(),
            Some("https://git.corp.internal/team/svc"),
        );
        // A query or fragment sign in the path stays part of the path.
        assert_eq!(
            web_repo_url("https://github.com/o/r?x#y").as_deref(),
            Some("https://github.com/o/r%3Fx%23y"),
        );
        // Host-only (no path) → nothing to open.
        assert_eq!(web_repo_url("https://github.com"), None);
        // A host string carrying config/shell-injection characters is refused by
        // the safety gate rather than handed to the OS URL opener.
        assert_eq!(web_repo_url("https://evil.com;rm -rf /path"), None);
        // `ssh://` on a NON-default port is a transport port, not a web port — a
        // self-managed host commonly runs git-over-SSH on 2222 (the standard move
        // when the OS already owns 22) while the web UI stays on 443. Keeping the
        // port here would send "View on Host" to the SSH listener.
        assert_eq!(
            web_repo_url("ssh://git@gitlab.acme.com:2222/group/repo.git").as_deref(),
            Some("https://gitlab.acme.com/group/repo"),
        );
        // The https-scheme sibling of the same host+port DOES keep the port: a
        // self-managed instance conventionally serves git-over-https and the web UI
        // on the same port, unlike SSH.
        assert_eq!(
            web_repo_url("https://gitlab.acme.com:2222/group/repo.git").as_deref(),
            Some("https://gitlab.acme.com:2222/group/repo"),
        );
        // An explicit `http://` origin (a self-managed instance with no TLS
        // termination, the plain-HTTP Gitea shape) keeps its scheme — forcing
        // `https` would point the browser at a listener that never answers there.
        assert_eq!(
            web_repo_url("http://gitea.internal:3000/group/repo.git").as_deref(),
            Some("http://gitea.internal:3000/group/repo"),
        );
        // `ssh://` still defaults to `https` (no web-scheme information in an SSH
        // transport URL) even though it's checked in the same branch as `http://`.
        assert_eq!(
            web_repo_url("ssh://git@gitea.internal/group/repo.git").as_deref(),
            Some("https://gitea.internal/group/repo"),
        );
        // The port-dropping branch is keyed on "any non-http(s) scheme", not on a
        // literal `ssh://` allowlist — `git+ssh://` and ported `git://`
        // (git-daemon's default 9418) are transport ports too, and must drop them
        // the same way `ssh://` does.
        assert_eq!(
            web_repo_url("git+ssh://git@gitea.internal:2222/group/repo.git").as_deref(),
            Some("https://gitea.internal/group/repo"),
        );
        assert_eq!(
            web_repo_url("git://gitea.internal:9418/group/repo.git").as_deref(),
            Some("https://gitea.internal/group/repo"),
        );
        // `split_remote_url` strips userinfo only from the authority, so embedded
        // credentials never reach the OS URL opener and at-signs in paths survive.
        assert_eq!(
            web_repo_url("https://user@bitbucket.org/ws/repo.git").as_deref(),
            Some("https://bitbucket.org/ws/repo"),
        );
        assert_eq!(
            web_repo_url("https://oauth2:glpat-fake@gitlab.com/g/r.git").as_deref(),
            Some("https://gitlab.com/g/r"),
        );
        assert_eq!(
            web_repo_url("https://github.com/x@evil.com/repo").as_deref(),
            Some("https://github.com/x@evil.com/repo"),
        );
    }

    #[test]
    fn fork_totals_stay_absent_when_the_repo_read_fails() {
        // Both providers spell the repo object's keys the same way.
        let meta = serde_json::json!({ "forks_count": 137, "default_branch": "main" });
        assert_eq!(
            fork_totals_from_meta(Some(&meta)),
            (Some(137), Some("main".to_string()))
        );
        // The degrade path: no repo object at all (a failed or unparsed read).
        assert_eq!(fork_totals_from_meta(None), (None, None));
        // A repo object missing either field reports that field absent, not zero
        // and not an empty branch name.
        let sparse = serde_json::json!({ "name": "hello" });
        assert_eq!(fork_totals_from_meta(Some(&sparse)), (None, None));
        // A zero total is a real measurement and must survive as Some(0).
        let unforked = serde_json::json!({ "forks_count": 0, "default_branch": "trunk" });
        assert_eq!(
            fork_totals_from_meta(Some(&unforked)),
            (Some(0), Some("trunk".to_string()))
        );
    }

    #[test]
    fn fork_owner_requires_exactly_two_safe_segments() {
        assert_eq!(
            fork_owner_from_full_name("octocat/hello").unwrap(),
            "octocat"
        );
        // A leading dot/underscore repo is legitimate and still passes the grammar.
        assert_eq!(
            fork_owner_from_full_name("octocat/.github").unwrap(),
            "octocat"
        );
        // A space, a traversal segment, or a flag-leading segment is refused.
        assert!(fork_owner_from_full_name("bad owner/x").is_err());
        assert!(fork_owner_from_full_name("../x").is_err());
        assert!(fork_owner_from_full_name("-flag/x").is_err());
        assert!(fork_owner_from_full_name("owner/-flag").is_err());
        // Not exactly two segments: a bare name, a nested path, an empty segment.
        assert!(fork_owner_from_full_name("octocat").is_err());
        assert!(fork_owner_from_full_name("group/sub/name").is_err());
        assert!(fork_owner_from_full_name("octocat/").is_err());
        assert!(fork_owner_from_full_name("").is_err());
    }

    #[test]
    fn compare_branch_admits_slashes_and_refuses_separator_breakers() {
        assert!(validate_compare_branch("main").is_ok());
        // Slashes are ordinary in ref names and must not be rejected.
        assert!(validate_compare_branch("feature/slashed-branch").is_ok());
        // `..` would make the `...` basehead separator ambiguous.
        assert!(validate_compare_branch("a/b..c").is_err());
        assert!(validate_compare_branch("..").is_err());
        assert!(validate_compare_branch("").is_err());
        assert!(validate_compare_branch("-flag").is_err());
        assert!(validate_compare_branch("has space").is_err());
        assert!(validate_compare_branch("has\ttab").is_err());
        assert!(validate_compare_branch("has\nnewline").is_err());
        assert!(validate_compare_branch("has\u{0}null").is_err());
        // `gh api` expands `{…}` placeholders to local repo values (probed live
        // 2026-08-26: `branches/{branch}` resolved to the current branch).
        assert!(validate_compare_branch("{branch}").is_err());
        assert!(validate_compare_branch("a{b").is_err());
        assert!(validate_compare_branch("a}b").is_err());
        // URL-parser hazards: `#` truncates at the fragment and `?` at the query, so
        // the compare would silently answer for a DIFFERENT ref; `%` decodes into one.
        assert!(validate_compare_branch("feat#1").is_err());
        assert!(validate_compare_branch("a?b").is_err());
        assert!(validate_compare_branch("feat%2Fx").is_err());
    }

    #[test]
    fn visibility_normalizes_case_insensitively_and_rejects_garbage() {
        // gh's uppercase, GitLab's lowercase, and mixed case all canonicalize.
        assert_eq!(normalize_visibility("PUBLIC"), Some("public"));
        assert_eq!(normalize_visibility("public"), Some("public"));
        assert_eq!(normalize_visibility("Private"), Some("private"));
        assert_eq!(normalize_visibility("INTERNAL"), Some("internal"));
        // Surrounding whitespace (e.g. a trailing newline from a CLI) is tolerated.
        assert_eq!(normalize_visibility(" public\n"), Some("public"));
        // Anything else → None so the caller errors rather than guessing.
        assert_eq!(normalize_visibility("garbage"), None);
        assert_eq!(normalize_visibility(""), None);
    }

    #[test]
    fn repo_name_grammar_accepts_safe_names_and_rejects_injection() {
        // Ordinary and punctuated names.
        assert!(validate_repo_name("rust-lang").is_ok());
        assert!(validate_repo_name("a.b_c-d").is_ok());
        assert!(validate_repo_name("Repo123").is_ok());
        // Legitimate dot/underscore-leading config repos (`.github`, `.gitlab`) and
        // underscore-leading names are accepted.
        assert!(validate_repo_name(".github").is_ok());
        assert!(validate_repo_name(".gitlab").is_ok());
        assert!(validate_repo_name("_name").is_ok());
        // Leading `-` would be read as a flag by gh/glab.
        assert!(validate_repo_name("-evil").is_err());
        // A `;` (or any shell/query metachar) is rejected.
        assert!(validate_repo_name("foo;bar").is_err());
        // The two pure-traversal segments and empties are rejected.
        assert!(validate_repo_name(".").is_err());
        assert!(validate_repo_name("..").is_err());
        assert!(validate_repo_name("").is_err());
        // A name is a single segment — a slash is never allowed.
        assert!(validate_repo_name("owner/name").is_err());
    }

    #[test]
    fn owner_grammar_allows_nested_groups_but_validates_each_segment() {
        // Single owner and a GitLab nested group path.
        assert!(validate_owner("rust-lang").is_ok());
        assert!(validate_owner("group/subgroup").is_ok());
        assert!(validate_owner("a/b/c").is_ok());
        // A bad segment anywhere in the path fails the whole owner.
        assert!(validate_owner("group/-evil").is_err());
        assert!(validate_owner("-evil/group").is_err());
        assert!(validate_owner("group/..").is_err());
        // Empty owner and empty segments (leading/trailing/double slash) are rejected.
        assert!(validate_owner("").is_err());
        assert!(validate_owner("/group").is_err());
        assert!(validate_owner("group/").is_err());
        assert!(validate_owner("a//b").is_err());
    }

    #[tokio::test]
    async fn search_rejects_bad_sort_and_zero_page_before_dispatch() {
        // Both guards fire before any provider dispatch (no CLI / network needed).
        let bad_sort =
            forge_search_repos(Provider::GitHub, "rust".into(), "nonsense".into(), 1).await;
        assert!(matches!(bad_sort, Err(AppError::InvalidArgument(_))));
        // page is 1-based; 0 is rejected.
        let zero_page = forge_search_repos(Provider::GitHub, "rust".into(), "best".into(), 0).await;
        assert!(matches!(zero_page, Err(AppError::InvalidArgument(_))));
    }

    /// The one dispatch outcome reachable without a CLI or network: the Bitbucket
    /// arm with no repos to ask answers a benign empty page rather than erroring
    /// or spending a credential read. The GitHub and GitLab arms shell out, so
    /// their dispatch is covered by their own modules' tests, not here.
    #[tokio::test]
    async fn my_work_bitbucket_with_no_repos_is_a_benign_empty_page() {
        let empty = forge_my_work(Provider::Bitbucket, None).await;
        let page = empty.expect("no repo paths is a benign empty page, not an error");
        assert!(page.items.is_empty());
        assert!(!page.truncated);
        assert!(
            forge_my_work(Provider::Bitbucket, Some(Vec::new()))
                .await
                .is_ok(),
            "an explicitly empty repo list is the same benign case",
        );
    }

    #[tokio::test]
    async fn my_work_reviews_bitbucket_has_no_optional_read() {
        assert!(forge_my_work_reviews(Provider::Bitbucket)
            .await
            .unwrap()
            .is_none());
        let page = forge_my_work(Provider::Bitbucket, None).await.unwrap();
        assert_eq!(
            serde_json::to_value(page.review_seed).unwrap(),
            serde_json::to_value(my_work::MyWorkReviewSeed::default()).unwrap()
        );
    }

    #[test]
    fn my_work_reviews_command_future_stays_small() {
        let future = forge_my_work_reviews(Provider::GitLab);
        assert!(std::mem::size_of_val(&future) < 16 * 1024);
    }

    /// `futures_join_all`'s ORDER contract. Both `my_work` folds report the LAST
    /// error of a set of concurrent fetches, so input order is what makes that
    /// error deterministic rather than a race — and the primitive has five call
    /// sites, so the contract is pinned here rather than at each of them.
    #[tokio::test]
    async fn futures_join_all_returns_input_order_not_completion_order() {
        use std::cell::RefCell;

        // Ready after `yields` re-polls, recording the order the futures ACTUALLY
        // finish in. `yield_now` wakes the task itself, so that order is
        // deterministic without betting on a timer.
        async fn ready_after(yields: usize, value: usize, done: &RefCell<Vec<usize>>) -> usize {
            for _ in 0..yields {
                tokio::task::yield_now().await;
            }
            done.borrow_mut().push(value);
            value
        }

        let done = RefCell::new(Vec::new());
        let out = futures_join_all([
            ready_after(4, 0, &done),
            ready_after(0, 1, &done),
            ready_after(2, 2, &done),
        ])
        .await;
        // Recorded first, so the assertion below can't pass vacuously: the two
        // orders provably differ, and only one of them is the contract.
        assert_eq!(
            done.into_inner(),
            [1, 2, 0],
            "the futures really do finish out of order"
        );
        assert_eq!(out, [0, 1, 2], "yet results must follow INPUT order");

        // A future that is already ready must not cause a slower sibling to be
        // dropped — every input produces exactly one output.
        let done = RefCell::new(Vec::new());
        let out = futures_join_all([ready_after(0, 10, &done), ready_after(3, 11, &done)]).await;
        assert_eq!(out, [10, 11]);
        assert_eq!(done.into_inner().len(), 2, "both futures ran to completion");

        // Empty input yields empty output rather than tripping the
        // `expect("all futures ready")` arm.
        let done = RefCell::new(Vec::new());
        let none: Vec<_> = (0..0).map(|i| ready_after(0, i, &done)).collect();
        assert!(futures_join_all(none).await.is_empty());
    }

    /// The picker keys each source by name, so the wire shape is pinned here
    /// rather than trusted to the `rename_all` attribute. (The command itself
    /// probes gh, glab and the keyring — machine state, not a unit test.)
    #[test]
    fn my_work_sources_serializes_one_flag_per_provider() {
        let wire = serde_json::to_value(MyWorkSources {
            github: true,
            gitlab: false,
            bitbucket: true,
        })
        .unwrap();
        assert_eq!(
            wire,
            serde_json::json!({"github": true, "gitlab": false, "bitbucket": true})
        );
    }

    #[test]
    fn cap_readme_leaves_small_bodies_and_truncates_on_char_boundary() {
        // A short body is returned unchanged.
        assert_eq!(cap_readme("hello"), "hello");
        // Pad so the cap lands two bytes into a trailing 4-byte emoji — a naive byte
        // slice would split the code point.
        let pad_len = README_CAP - 2;
        let mut body = "a".repeat(pad_len);
        body.push('😀'); // 4 bytes; the cap at README_CAP falls inside it
        let capped = cap_readme(&body);
        // Never longer than the cap, and always valid UTF-8 ending on a boundary
        // (the partial emoji is dropped, so the result is all the `a`s).
        assert!(capped.len() <= README_CAP);
        assert_eq!(capped.len(), pad_len);
        assert!(capped.chars().all(|c| c == 'a'));
    }

    /// `forge_ensure_fork_remote_core` against a real repo (temp_dir, git on PATH):
    /// it must be idempotent, must build the fork URL in origin's own scheme, and
    /// must prefer an EXISTING remote whose URL already points at the fork over
    /// minting an owner-named one.
    #[tokio::test]
    async fn ensure_fork_remote_is_idempotent_and_prefers_a_url_match() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

        async fn run(repo: &str, args: &[&str]) -> String {
            run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .stdout_lossy()
        }
        async fn remotes(repo: &str) -> Vec<String> {
            run(repo, &["remote"])
                .await
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect()
        }

        let dir = tempfile::Builder::new()
            .prefix("gd-forge-fork-remote-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        run(&repo_s, &["init", "-q"]).await;
        run(
            &repo_s,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/base/proj.git",
            ],
        )
        .await;

        let state = crate::state::AppState::default();
        let first =
            forge_ensure_fork_remote_core(&state, repo_s.clone(), "contrib".into(), "proj".into())
                .await
                .expect("first call adds the remote");
        assert_eq!(first, "contrib");
        assert_eq!(
            run(&repo_s, &["remote", "get-url", "contrib"]).await.trim(),
            "https://github.com/contrib/proj.git",
            "the fork URL follows origin's https scheme"
        );

        let second =
            forge_ensure_fork_remote_core(&state, repo_s.clone(), "contrib".into(), "proj".into())
                .await
                .expect("second call is a no-op");
        assert_eq!(second, "contrib");
        assert_eq!(
            remotes(&repo_s).await,
            vec!["contrib".to_string(), "origin".to_string()],
            "no duplicate remote on the second call"
        );

        // A user's own remote already pointing at another fork wins over the
        // owner-derived name — matched despite the missing `.git` and cased host.
        run(
            &repo_s,
            &["remote", "add", "mine", "https://GitHub.com/other/proj"],
        )
        .await;
        let matched =
            forge_ensure_fork_remote_core(&state, repo_s.clone(), "other".into(), "proj".into())
                .await
                .expect("url match wins");
        assert_eq!(matched, "mine");
        assert!(
            !remotes(&repo_s).await.iter().any(|n| n == "other"),
            "a URL match must not mint an owner-named remote"
        );

        // Origin's own URL shape is spliced, not rebuilt from a bare host: scheme,
        // userinfo and PORT must survive, or the remote git happily adds is one it
        // can never reach.
        for (tag, origin, expected) in [
            (
                "scp",
                "git@github.com:base/proj.git",
                "git@github.com:contrib/proj.git",
            ),
            (
                "ssh-port",
                "ssh://git@ghe.acme.com:2222/base/proj.git",
                "ssh://git@ghe.acme.com:2222/contrib/proj.git",
            ),
            (
                "https-port",
                "https://ghe.acme.com:8443/base/proj.git",
                "https://ghe.acme.com:8443/contrib/proj.git",
            ),
            // No `.git` on origin ⇒ none on the fork URL either.
            (
                "no-suffix",
                "https://ghe.acme.com:8443/base/proj",
                "https://ghe.acme.com:8443/contrib/proj",
            ),
        ] {
            let sub = dir.path().join(tag);
            std::fs::create_dir_all(&sub).unwrap();
            let sub_s = sub.to_string_lossy().into_owned();
            run(&sub_s, &["init", "-q"]).await;
            run(&sub_s, &["remote", "add", "origin", origin]).await;
            forge_ensure_fork_remote_core(&state, sub_s.clone(), "contrib".into(), "proj".into())
                .await
                .unwrap_or_else(|e| panic!("{tag}: {e:?}"));
            assert_eq!(
                run(&sub_s, &["remote", "get-url", "contrib"]).await.trim(),
                expected,
                "origin {origin}"
            );
        }
    }

    /// The name of the remote it adds: the owner's, `-fork` when that is taken or a local
    /// branch lives under it, and the owner's again when only `-fork` is taken. A remote
    /// with the fork's URL wins over all of it.
    #[tokio::test]
    async fn ensure_fork_remote_keeps_clear_of_a_local_branch_folder() {
        use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
        const OTHER: &str = "https://github.com/someone/else.git";
        const FORK: &str = "https://github.com/contrib/proj.git";
        const BOTH_TAKEN: &str = "The remote names 'contrib' and 'contrib-fork' are both taken \
            by other URLs — rename or remove one, then try again.";
        type Case = (
            &'static str,
            &'static [&'static str],
            &'static [(&'static str, &'static str)],
            Result<&'static str, &'static str>,
        );
        let cases: [Case; 9] = [
            ("free", &["contrib-x/y", "contributor"], &[], Ok("contrib")),
            ("under", &["contrib/feature"], &[], Ok("contrib-fork")),
            ("under-case", &["Contrib/feature"], &[], Ok("contrib-fork")),
            (
                "owner-taken",
                &[],
                &[("contrib", OTHER)],
                Ok("contrib-fork"),
            ),
            ("fork-taken", &[], &[("contrib-fork", OTHER)], Ok("contrib")),
            (
                "under-fork-taken",
                &["contrib/feature"],
                &[("contrib-fork", OTHER)],
                Ok("contrib"),
            ),
            (
                "both-taken",
                &["contrib/feature"],
                &[("contrib", OTHER), ("contrib-fork", OTHER)],
                Err(BOTH_TAKEN),
            ),
            (
                "url-is-owner",
                &["contrib/feature"],
                &[("contrib", FORK)],
                Ok("contrib"),
            ),
            (
                "url-is-mine",
                &["contrib/feature"],
                &[("contrib", OTHER), ("contrib-fork", OTHER), ("mine", FORK)],
                Ok("mine"),
            ),
        ];
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-fork-remote-name-")
            .tempdir()
            .expect("create temp dir");
        let state = crate::state::AppState::default();
        for (case, branches, remotes, want) in cases {
            let repo = dir.path().join(case);
            std::fs::create_dir_all(&repo).unwrap();
            let repo = repo.to_string_lossy().into_owned();
            let git = |args: Vec<String>| {
                let repo = repo.clone();
                async move {
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                        .await
                        .unwrap()
                        .stdout_lossy()
                }
            };
            let words = |line: &str| line.split(' ').map(str::to_string).collect::<Vec<_>>();
            git(words("init -q")).await;
            git(words("config user.email t@t.local")).await;
            git(words("config user.name T")).await;
            git(words("commit -q --allow-empty -m seed")).await;
            git(words("remote add origin https://github.com/base/proj.git")).await;
            for branch in branches {
                git(words(&format!("branch {branch}"))).await;
            }
            for (name, url) in remotes {
                git(words(&format!("remote add {name} {url}"))).await;
            }
            let got = forge_ensure_fork_remote_core(
                &state,
                repo.clone(),
                "contrib".into(),
                "proj".into(),
            )
            .await;
            match want {
                Ok(name) => {
                    assert_eq!(
                        got.unwrap_or_else(|e| panic!("{case}: {e}")),
                        name,
                        "{case}"
                    );
                    let url = git(words(&format!("remote get-url {name}"))).await;
                    assert_eq!(url.trim(), FORK, "{case}");
                }
                Err(text) => assert!(
                    matches!(&got, Err(AppError::InvalidArgument(m)) if m == text),
                    "{case}: {got:?}"
                ),
            }
        }
    }

    #[test]
    fn fork_url_splices_the_path_and_keeps_scheme_userinfo_and_port() {
        let f = |url: &str| fork_url_from_origin(url, "contrib", "proj");
        assert_eq!(
            f("https://user:pa@ss@github.com:8443/x@evil.com/repo.git/").as_deref(),
            Some("https://user:pa@ss@github.com:8443/contrib/proj.git")
        );
        assert_eq!(
            f("https://ghe.acme.com:8443/base/proj.git").as_deref(),
            Some("https://ghe.acme.com:8443/contrib/proj.git")
        );
        assert_eq!(
            f("ssh://git@ghe.acme.com:2222/base/proj.git").as_deref(),
            Some("ssh://git@ghe.acme.com:2222/contrib/proj.git")
        );
        assert_eq!(
            f("git@github.com:base/proj.git").as_deref(),
            Some("git@github.com:contrib/proj.git")
        );
        // A GitLab subgroup path is replaced whole — the fork lives at the top level.
        assert_eq!(
            f("https://gitlab.com/group/sub/proj.git").as_deref(),
            Some("https://gitlab.com/contrib/proj.git")
        );
        // `.git` and a trailing slash ride only when origin carried them.
        assert_eq!(
            f("https://github.com/base/proj").as_deref(),
            Some("https://github.com/contrib/proj")
        );
        assert_eq!(
            f("https://github.com/base/proj.git/").as_deref(),
            Some("https://github.com/contrib/proj.git")
        );
        // No repo path to splice → None, so the caller errors instead of guessing.
        assert_eq!(f("https://github.com"), None);
        assert_eq!(f(""), None);
    }

    #[test]
    fn fork_url_splices_a_bracketed_ipv6_origin() {
        assert_eq!(
            fork_url_from_origin("https://[2001:db8::1]:8443/old/repo.git", "owner", "repo")
                .as_deref(),
            Some("https://[2001:db8::1]:8443/owner/repo.git"),
        );
    }

    /// The frontend keys off these exact names, and an unknown probe must travel
    /// as a JSON `null` (not an omitted field) so it reads as "fails open".
    #[test]
    fn write_access_serializes_camel_case_wire_keys() {
        let known = serde_json::to_value(ForgeRepoWriteAccess {
            can_push: Some(false),
            can_triage: Some(true),
            role: Some("triage".into()),
            repo: Some("o/r".into()),
            unknown_reason: None,
        })
        .unwrap();
        assert_eq!(
            known,
            serde_json::json!({
                "canPush": false,
                "canTriage": true,
                "role": "triage",
                "repo": "o/r",
                "unknownReason": null,
            })
        );

        let unknown = serde_json::to_value(ForgeRepoWriteAccess {
            can_push: None,
            can_triage: None,
            role: None,
            repo: Some("o/r".into()),
            unknown_reason: Some("HTTP 404".into()),
        })
        .unwrap();
        assert_eq!(
            unknown,
            serde_json::json!({
                "canPush": null,
                "canTriage": null,
                "role": null,
                "repo": "o/r",
                "unknownReason": "HTTP 404",
            })
        );
    }

    #[test]
    fn parse_ci_id_pins_the_observable_error_text() {
        // These strings cross the IPC boundary to the UI, so they are behavior, not
        // diagnostics: the eight CI command sites — `forge_ci_*` plus
        // `forge_gl_ci_play_job` — must keep emitting them verbatim.
        let msg = |kind, raw| match parse_ci_id(kind, raw).unwrap_err() {
            AppError::InvalidArgument(s) => s,
            other => panic!("expected InvalidArgument, got {other}"),
        };
        assert_eq!(msg("run", "abc"), "Invalid run id: abc");
        assert_eq!(msg("job", "not-a-number"), "Invalid job id: not-a-number");
        // Empty and negative both fail the u64 parse, and the raw input echoes back as-is.
        assert_eq!(msg("run", ""), "Invalid run id: ");
        assert_eq!(msg("job", "-1"), "Invalid job id: -1");
        // 2^53 + 1 — not representable as an f64, so a JSON-number param would round it
        // to 2^53. Surviving intact is the reason the params ride the wire as strings.
        assert_eq!(
            parse_ci_id("run", "9007199254740993").unwrap(),
            9_007_199_254_740_993
        );
    }

    #[test]
    fn c_quote_body_uses_git_letter_escapes() {
        for (raw, escaped) in [
            ("\x07", "\\a"),
            ("\x08", "\\b"),
            ("\t", "\\t"),
            ("\n", "\\n"),
            ("\x0b", "\\v"),
            ("\x0c", "\\f"),
            ("\r", "\\r"),
            ("\"", "\\\""),
            ("\\", "\\\\"),
        ] {
            assert_eq!(
                c_quote_body(&format!("x{raw}y")).as_deref(),
                Some(format!("x{escaped}y").as_str()),
                "escape for byte {:#04x}",
                raw.as_bytes()[0],
            );
        }
    }

    #[test]
    fn c_quote_body_octal_escapes_other_bytes_per_utf8_byte() {
        assert_eq!(
            c_quote_body("caf\u{e9}.txt").as_deref(),
            Some("caf\\303\\251.txt")
        );
        assert_eq!(c_quote_body("del\x7f").as_deref(), Some("del\\177"));
        assert_eq!(
            c_quote_body("nul\x00esc\x1b").as_deref(),
            Some("nul\\000esc\\033")
        );
        // Line/paragraph separators would split a JS `m`-mode line if left raw.
        assert_eq!(c_quote_body("\u{2028}").as_deref(), Some("\\342\\200\\250"));
    }

    #[test]
    fn c_quote_body_leaves_clean_names_bare() {
        assert_eq!(c_quote_body("src/main.rs"), None);
        assert_eq!(c_quote_body("docs/space name.txt"), None);
        assert_eq!(c_quote_body(""), None);
        // Space never triggers, but rides along inside a quoted name.
        assert_eq!(c_quote_body("a b\t").as_deref(), Some("a b\\t"));
        assert_eq!(c_quote_path("docs/space name.txt"), "docs/space name.txt");
        assert_eq!(
            c_quote_label("b/", "docs/space name.txt"),
            "b/docs/space name.txt"
        );
    }

    #[test]
    fn c_quote_label_puts_the_prefix_inside_and_quotes_each_side_alone() {
        assert_eq!(
            c_quote_label("b/", "caf\u{e9}.txt"),
            "\"b/caf\\303\\251.txt\""
        );
        assert_eq!(c_quote_path("\"q\".txt"), "\"\\\"q\\\".txt\"");
        assert_eq!(
            format!(
                "{} {}",
                c_quote_label("a/", "old.txt"),
                c_quote_label("b/", "\"q\".txt")
            ),
            "a/old.txt \"b/\\\"q\\\".txt\"",
        );
    }

    fn keep_local_git(dir: &std::path::Path, args: &[&str]) {
        use crate::git::runner::TestGitEnv;
        let out = std::process::Command::new("git")
            .test_git_env()
            .current_dir(dir)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A repository on `feat/x` whose only `origin` is a local three-slash `file:///` URL
    /// pinned non-mirror, so a global `remote.origin.*` can't define a hostless origin.
    /// NETWORK BAN: that URL has an empty authority, so `detect_non_github` answers None
    /// before any host read, and every call below carries an input the GitHub arm
    /// refuses locally (an empty publish `name`, an empty PR `title`), so a removed guard
    /// ends in that local refusal, never a network call. Nothing here pushes.
    fn keep_local_hostless_origin_repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-keep-local-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        let nowhere = p.join("nowhere.git").to_string_lossy().replace('\\', "/");
        let url = format!("file:///{}", nowhere.trim_start_matches('/'));
        keep_local_git(p, &["init", "-q", "-b", "main"]);
        keep_local_git(p, &["config", "user.name", "t"]);
        keep_local_git(p, &["config", "user.email", "t@example.com"]);
        keep_local_git(p, &["config", "remote.origin.url", &url]);
        keep_local_git(p, &["config", "remote.origin.mirror", "false"]);
        keep_local_git(p, &["commit", "-q", "--allow-empty", "-m", "seed"]);
        keep_local_git(p, &["checkout", "-q", "-b", "feat/x"]);
        keep_local_git(p, &["branch", "gd/session/x"]);
        let repo = p.to_string_lossy().into_owned();
        (dir, repo)
    }

    /// Every address is one that can't exist (a reserved host, an owner longer than GitHub
    /// allows), so a create whose push isn't refused still opens nothing.
    #[tokio::test]
    async fn a_create_that_found_no_branch_leaves_one_that_is_there_alone() {
        use crate::git::remote::older_branch::OlderBranch;
        let state = crate::state::AppState::default();
        let text = |text: &str| text.to_string();
        let gitlab = OlderBranch::new("ssh://git@gitlab.invalid/group/project.git").await;
        let created = gitlab::create_mr(
            &state,
            &gitlab.work,
            "main",
            "feat",
            "title",
            "",
            false,
            &[],
            &[],
            None,
            true,
        );
        let created = created.await.map(|made| made.url);
        gitlab.assert_refused(created, "GitLab").await;
        let url = format!("ssh://git@github.invalid/{}/r.git", "o".repeat(60));
        let github = OlderBranch::new(&url).await;
        for lens in [None, Some("upstream")] {
            let created = crate::github::pr::gh_pr_create_core(
                &state,
                github.work.clone(),
                text("main"),
                text("feat"),
                text("title"),
                String::new(),
                false,
                Vec::new(),
                Vec::new(),
                lens.map(text),
                None,
                true,
            );
            let row = format!("GitHub, {lens:?}");
            let created = created.await.map(|made| made.pr.url);
            github.assert_refused(created, &row).await;
        }
    }

    /// `creates` reaches the push of every forge, and the MCP's own entry never claims it.
    #[test]
    fn every_create_hands_creates_to_its_push() {
        use crate::github::repo_meta::tests::wiring_body;
        const PUSH: &str = "leased_run_git_mutating_with_creds_for_branch";
        const THREADED: &str = "forge_pr_create_with_attachments";
        let (forge, pr) = (include_str!("mod.rs"), include_str!("../github/pr.rs"));
        let (gitlab, bitbucket) = (include_str!("gitlab.rs"), include_str!("bitbucket.rs"));
        // The function, the call in it, how many there are, and which argument from the end.
        let rows = [
            (gitlab, "create_mr", PUSH, 1, 1, "creates"),
            (bitbucket, "create_pr", PUSH, 1, 1, "creates"),
            (pr, "gh_pr_create_core", PUSH, 2, 1, "creates"),
            (forge, THREADED, "create_mr", 1, 0, "creates"),
            (forge, THREADED, "create_pr", 1, 0, "creates"),
            (forge, THREADED, "gh_pr_create_core", 1, 0, "creates"),
            (
                forge,
                "forge_pr_create",
                THREADED,
                1,
                0,
                "creates.unwrap_or(false)",
            ),
            (forge, "forge_pr_create_core", THREADED, 1, 0, "false"),
        ];
        for (source, name, call, count, from_end, word) in rows {
            let body = wiring_body(source, name);
            let scan = Scan::body(name, &body);
            let handed = |s: &Scan| -> Result<(), String> {
                let calls = s.calls(call);
                if calls.len() != count {
                    return Err(format!("{} `{call}` calls, want {count}", calls.len()));
                }
                for (nth, call) in calls.iter().enumerate() {
                    let at = call.args().len() - 1 - from_end;
                    if !call.arg(at).is_some_and(|arg| arg.is(word)) {
                        return Err(format!("call {nth} doesn't hand over `{word}`"));
                    }
                }
                Ok(())
            };
            assert_eq!(handed(&scan), Ok(()), "{name}: {call}");
            for nth in 0..count {
                let found = scan.calls(call).iter().nth(nth).unwrap();
                let at = found.arg(found.args().len() - 1 - from_end).unwrap().at();
                let other = if word == "false" { "true" } else { "false" };
                let mutant = spliced(&open_text(&scan), at, other);
                let clause = format!("call {nth} doesn't hand over `{word}`");
                flips(&handed, &scan, &mutant, call, &clause);
            }
        }
    }

    /// GitHub with an EMPTY name: `gh_publish_repo` refuses it as its first statement.
    async fn publish_with_empty_name(repo: &str) -> AppResult<String> {
        forge_publish_repo_core(
            &crate::state::AppState::default(),
            Provider::GitHub,
            repo.to_string(),
            String::new(),
            true,
            String::new(),
            String::new(),
            Vec::new(),
            None,
        )
        .await
    }

    /// An EMPTY title on a hostless-origin fixture: the GitHub arm refuses it locally.
    async fn pr_create_with_empty_title(repo: &str, head: &str) -> AppResult<()> {
        pr_create_into(repo, head, "main").await
    }

    /// [`pr_create_with_empty_title`] into `base`.
    async fn pr_create_into(repo: &str, head: &str, base: &str) -> AppResult<()> {
        forge_pr_create_core(
            &crate::state::AppState::default(),
            repo.to_string(),
            base.into(),
            head.into(),
            String::new(),
            String::new(),
            false,
            None,
            None,
            None,
            None,
        )
        .await
        .map(|_| ())
    }

    fn is_local_refusal<T: std::fmt::Debug>(result: AppResult<T>, expected: &str, row: &str) {
        match result {
            Err(AppError::InvalidArgument(m)) if m == expected => {}
            other => panic!("{row}: expected the provider's local refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn keep_local_refuses_publish_repository_before_the_provider() {
        let (_dir, repo) = keep_local_hostless_origin_repo();
        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", true)
            .await
            .unwrap();
        match publish_with_empty_name(&repo).await {
            Err(AppError::BranchKeptLocal { branch }) => assert_eq!(branch, "feat/x"),
            other => panic!("expected the Keep local refusal, got {other:?}"),
        }
        keep_local_git(
            std::path::Path::new(&repo),
            &["checkout", "-q", "gd/session/x"],
        );
        match publish_with_empty_name(&repo).await {
            Err(AppError::BranchIsAgentSession { branch }) => assert_eq!(branch, "gd/session/x"),
            other => panic!("expected the session refusal, got {other:?}"),
        }
        // A detached HEAD skips the branch check.
        keep_local_git(
            std::path::Path::new(&repo),
            &["checkout", "-q", "--detach", "feat/x"],
        );
        let required = "a repository name is required";
        is_local_refusal(publish_with_empty_name(&repo).await, required, "detached");
        keep_local_git(std::path::Path::new(&repo), &["checkout", "-q", "feat/x"]);
        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", false)
            .await
            .unwrap();
        is_local_refusal(
            publish_with_empty_name(&repo).await,
            required,
            "unmarked twin",
        );
    }

    #[tokio::test]
    async fn keep_local_refuses_pr_create_before_any_network_call() {
        let (_dir, repo) = keep_local_hostless_origin_repo();
        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", true)
            .await
            .unwrap();
        match pr_create_with_empty_title(&repo, "feat/x").await {
            Err(AppError::BranchKeptLocal { branch }) => assert_eq!(branch, "feat/x"),
            other => panic!("expected the Keep local refusal, got {other:?}"),
        }
        match pr_create_with_empty_title(&repo, "gd/session/x").await {
            Err(AppError::BranchIsAgentSession { branch }) => assert_eq!(branch, "gd/session/x"),
            other => panic!("expected the session refusal, got {other:?}"),
        }
        let required = "a PR title is required";
        // Where refs can alias, Keep local holds for a case variant of the marked branch;
        // on a case-sensitive disk the variant is another branch and reaches the provider.
        let variant = pr_create_with_empty_title(&repo, "Feat/X").await;
        if crate::git::branches::refs_can_alias(&repo).await {
            match variant {
                Err(AppError::BranchKeptLocal { branch }) => assert_eq!(branch, "feat/x"),
                other => panic!("case: a folding store refuses the variant, got {other:?}"),
            }
        } else {
            is_local_refusal(variant, required, "case");
        }
        // An invalid head skips the guard and gets the provider's own wording.
        is_local_refusal(
            pr_create_with_empty_title(&repo, "feat x").await,
            "invalid branch: feat x",
            "invalid head",
        );
        crate::git::branches::set_branch_keep_local_core(&repo, "feat/x", false)
            .await
            .unwrap();
        is_local_refusal(
            pr_create_with_empty_title(&repo, "feat/x").await,
            required,
            "unmarked twin",
        );
    }

    /// A mirror `origin` refuses Create PR before any network call, whatever the head;
    /// with the mirror off the same call ends in the provider's local refusal.
    #[tokio::test]
    async fn mirror_refusal_refuses_pr_create_before_any_network_call() {
        let (_dir, repo) = keep_local_hostless_origin_repo();
        let url = crate::git::remote::git_remote_url(repo.clone(), "origin".into())
            .await
            .unwrap();
        assert_eq!(
            remote_host(&url),
            None,
            "the fixture origin has no host: {url}"
        );
        keep_local_git(
            std::path::Path::new(&repo),
            &["config", "remote.origin.mirror", "true"],
        );
        for head in ["feat/x", "main"] {
            match pr_create_with_empty_title(&repo, head).await {
                Err(AppError::PushRemoteIsMirror { remote }) => assert_eq!(remote, "origin"),
                other => panic!("{head}: expected the mirror refusal, got {other:?}"),
            }
        }
        keep_local_git(
            std::path::Path::new(&repo),
            &["config", "remote.origin.mirror", "false"],
        );
        let required = "a PR title is required";
        is_local_refusal(
            pr_create_with_empty_title(&repo, "feat/x").await,
            required,
            "twin",
        );
    }

    /// A work repository whose `origin` is a bare repository behind a `file:///` URL (so
    /// `detect_non_github` answers None before any host read; every create below carries
    /// an empty title, so nothing is pushed), with `followRemoteHEAD=never` and only
    /// push-minted tracking refs, so no `refs/remotes/origin/HEAD` exists until a row pins
    /// one. Branches: `new` renamed from `old`; `feat` renamed from `main` (checked out);
    /// `stacked` and `hotfix` created from `origin/develop` and `origin/release`;
    /// `fromorigin` created from `origin/main`; `forkcopy` renamed from `other`, which
    /// tracks `fork`.
    fn renamed_copy_fixture() -> (tempfile::TempDir, String, String, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-renamed-copy-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        let work = p.join("work");
        std::fs::create_dir_all(&work).unwrap();
        keep_local_git(p, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        let bare = p.join("origin.git").to_string_lossy().replace('\\', "/");
        let url = format!("file:///{}", bare.trim_start_matches('/'));
        let git = |args: &[&str]| keep_local_git(&work, args);
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "core.logAllRefUpdates", "true"]);
        git(&["commit", "-q", "--allow-empty", "-m", "seed"]);
        for (remote, mirror) in [("origin", "false"), ("fork", "false")] {
            git(&["remote", "add", remote, &url]);
            git(&["config", &format!("remote.{remote}.mirror"), mirror]);
            git(&[
                "config",
                &format!("remote.{remote}.followRemoteHEAD"),
                "never",
            ]);
        }
        for branch in ["old", "develop", "release", "other"] {
            git(&["branch", branch]);
        }
        git(&["push", "-q", "origin", "main", "old", "develop", "release"]);
        git(&["push", "-q", "fork", "other"]);
        git(&["branch", "-q", "-u", "origin/old", "old"]);
        git(&["branch", "-m", "old", "new"]);
        git(&["branch", "-q", "-u", "fork/other", "other"]);
        git(&["branch", "-m", "other", "forkcopy"]);
        git(&["branch", "-q", "--track", "stacked", "origin/develop"]);
        git(&["branch", "-q", "--track", "hotfix", "origin/release"]);
        git(&["branch", "-q", "--track", "fromorigin", "origin/main"]);
        git(&["branch", "-q", "-u", "origin/main", "main"]);
        git(&["branch", "-m", "main", "feat"]);
        let work = work.to_string_lossy().into_owned();
        (dir, work, bare, url)
    }

    fn pin_origin_head(work: &str, target: Option<&str>) {
        use crate::git::runner::TestGitEnv;
        let dir = std::path::Path::new(work);
        match target {
            Some(t) => keep_local_git(
                dir,
                &[
                    "symbolic-ref",
                    "refs/remotes/origin/HEAD",
                    &format!("refs/remotes/origin/{t}"),
                ],
            ),
            None => {
                let _ = std::process::Command::new("git")
                    .test_git_env()
                    .current_dir(dir)
                    .args(["symbolic-ref", "-d", "refs/remotes/origin/HEAD"])
                    .output();
            }
        }
        let present = std::process::Command::new("git")
            .test_git_env()
            .current_dir(dir)
            .args(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
            .output()
            .unwrap()
            .status
            .success();
        assert_eq!(present, target.is_some(), "the remote-HEAD pin");
    }

    fn expect_renamed_copy_refusal(result: AppResult<()>, branch: &str, upstream: &str, row: &str) {
        match result {
            Err(AppError::PushUpstreamNameMismatch {
                branch: b,
                remote,
                remote_branch,
            }) => assert_eq!(
                (b.as_str(), remote.as_str(), remote_branch.as_str()),
                (branch, "origin", upstream),
                "{row}"
            ),
            other => panic!("{row}: expected the renamed-copy refusal, got {other:?}"),
        }
    }

    /// Create PR refuses a renamed copy of a non-base, non-default origin branch before the
    /// dispatch (so one test covers every forge), measuring the default from the local
    /// remote HEAD, else live; a failed live read fails the create with that read's error.
    #[tokio::test]
    async fn create_pr_refuses_a_renamed_copy_of_a_non_default_branch() {
        let (_dir, work, bare, url) = renamed_copy_fixture();
        let required = "a PR title is required";
        pin_origin_head(&work, Some("main"));
        expect_renamed_copy_refusal(
            pr_create_into(&work, "new", "main").await,
            "new",
            "old",
            "present",
        );
        for (head, base) in [
            ("new", "old"),
            ("stacked", "main"),
            ("hotfix", "develop"),
            ("feat", "main"),
            ("feat", "develop"),
            ("forkcopy", "main"),
        ] {
            let row = format!("present {head} into {base}");
            is_local_refusal(pr_create_into(&work, head, base).await, required, &row);
        }
        pin_origin_head(&work, None);
        // (i) the live read answers main, the upstream itself.
        is_local_refusal(
            pr_create_into(&work, "feat", "develop").await,
            required,
            "(i)",
        );
        keep_local_git(
            std::path::Path::new(&bare),
            &["symbolic-ref", "HEAD", "refs/heads/develop"],
        );
        expect_renamed_copy_refusal(
            pr_create_into(&work, "feat", "develop").await,
            "feat",
            "main",
            "(i) control",
        );
        keep_local_git(
            std::path::Path::new(&bare),
            &["symbolic-ref", "HEAD", "refs/heads/main"],
        );
        // (ii)
        expect_renamed_copy_refusal(
            pr_create_into(&work, "new", "main").await,
            "new",
            "old",
            "(ii)",
        );
        // (iii) a failed live read is the create's error, and no push runs after it.
        let missing = format!("{url}-missing");
        keep_local_git(
            std::path::Path::new(&work),
            &["config", "remote.origin.url", &missing],
        );
        let spawned = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log = {
            let spawned = spawned.clone();
            std::sync::Arc::new(move |args: &[&str]| {
                spawned
                    .lock()
                    .unwrap()
                    .push(args.first().copied().unwrap_or("").to_string());
            })
        };
        let created = crate::git::runner::GIT_SPAWN_LOG
            .scope(log, pr_create_into(&work, "new", "main"))
            .await;
        match created {
            Err(AppError::Git { .. }) => {}
            other => panic!("(iii): expected the live read's git error, got {other:?}"),
        }
        let verbs = spawned.lock().unwrap().clone();
        assert!(!verbs.iter().any(|v| v == "push"), "(iii): {verbs:?}");
        assert_eq!(
            verbs.iter().filter(|v| *v == "ls-remote").count(),
            1,
            "(iii): {verbs:?}"
        );
        keep_local_git(
            std::path::Path::new(&work),
            &["config", "remote.origin.url", &url],
        );
        // (iv)
        is_local_refusal(
            pr_create_into(&work, "fromorigin", "develop").await,
            required,
            "(iv) start point",
        );
        is_local_refusal(
            pr_create_into(&work, "feat", "main").await,
            required,
            "(iv) into its upstream",
        );
        // A head failing branch validation reaches its provider as today, whose own
        // branch refusal answers word for word.
        is_local_refusal(
            pr_create_into(&work, "a~1", "main").await,
            "invalid branch name: a~1",
            "invalid head reaches the provider",
        );
    }

    /// Lookups add the origin name a head is a renamed copy of, unless it is the base;
    /// every other shape, and every failed read, looks up the head alone. Network-free.
    #[tokio::test]
    async fn pr_lookup_heads_adds_the_renamed_copys_upstream_name() {
        let (dir, work, _bare, _url) = renamed_copy_fixture();
        let heads = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        pin_origin_head(&work, Some("main"));
        assert_eq!(
            pr_lookup_heads(&work, "new", None).await,
            heads(&["new", "old"])
        );
        assert_eq!(
            pr_lookup_heads(&work, "new", Some("main")).await,
            heads(&["new", "old"])
        );
        assert_eq!(
            pr_lookup_heads(&work, "new", Some("old")).await,
            heads(&["new"])
        );
        for head in [
            "stacked",
            "hotfix",
            "feat",
            "fromorigin",
            "forkcopy",
            "nosuch",
            "a~1",
        ] {
            assert_eq!(
                pr_lookup_heads(&work, head, None).await,
                heads(&[head]),
                "{head}"
            );
        }
        let nowhere = dir.path().to_string_lossy().into_owned();
        assert_eq!(
            pr_lookup_heads(&nowhere, "new", None).await,
            heads(&["new"])
        );
        // Unmeasured, the default's renamed copy is looked up under the default too.
        pin_origin_head(&work, None);
        assert_eq!(
            pr_lookup_heads(&work, "feat", None).await,
            heads(&["feat", "main"])
        );
    }

    /// The branch lookup reads the names `pr_lookup_heads` adds: a request only the
    /// renamed copy's origin name has is found. Network-free.
    #[tokio::test]
    async fn the_branch_lookup_reads_the_renamed_copys_origin_name() {
        let (_dir, work, _bare, _url) = renamed_copy_fixture();
        pin_origin_head(&work, Some("main"));
        let found = prs_for_branch_heads(&work, "new", |name| async move {
            Ok(if name == "old" {
                vec![serde_json::from_value(serde_json::json!({
                    "number": 7, "url": "u7", "title": "t", "baseRefName": "main",
                    "headRefName": "old", "isDraft": false, "state": "OPEN",
                    "isCrossRepository": false,
                }))
                .unwrap()]
            } else {
                Vec::new()
            })
        })
        .await
        .unwrap();
        assert_eq!(found.iter().map(|p| p.number).collect::<Vec<_>>(), [7]);
    }

    #[test]
    fn forge_url_host_refuses_unc_and_verbatim_paths() {
        for path in [
            r"\\?\C:\repos\parent",
            r"\\server\share\repo",
            "//server/share/repo",
        ] {
            assert_eq!(forge_url_host(path), None, "{path}");
        }
    }

    /// Which forge serves a remote, by URL shape first: a path is no forge, and so is a
    /// drive spelling on Windows (`remote_host` alone reads `C:/x` as host `c`); an
    /// ssh-config alias is an unidentified host, and an unknown host is GitHub only with a
    /// stored gh login.
    #[test]
    fn remote_forge_decides_by_url_shape_then_host() {
        let glab = vec!["git.corp.example".to_string()];
        let github = |host: &str| RemoteForge::GitHub { host: host.into() };
        // A drive letter is a path only on Windows; elsewhere git reads ssh to host `c`.
        let drive = || {
            if cfg!(windows) {
                RemoteForge::NoForge
            } else {
                github("c")
            }
        };
        let rows: [(&str, Option<&str>, RemoteForge); 24] = [
            ("git@h:o/r.git", None, RemoteForge::Unidentified("h".into())),
            ("C@h:o/r.git", None, RemoteForge::Unidentified("h".into())),
            ("C:/x", Some("c"), drive()),
            ("C:\\x", Some("c"), drive()),
            ("c:/Users/me/repo.git", Some("c"), drive()),
            ("../x.git", None, RemoteForge::NoForge),
            ("/srv/x.git", None, RemoteForge::NoForge),
            ("/srv/a:b/x.git", Some("srv"), RemoteForge::NoForge),
            ("./dir:x", Some("dir"), RemoteForge::NoForge),
            ("../x:y", Some("x"), RemoteForge::NoForge),
            ("file:///x", Some("x"), RemoteForge::NoForge),
            ("file://server/share", Some("server"), RemoteForge::NoForge),
            ("FILE:///C:/x", Some("c"), RemoteForge::NoForge),
            (
                "github-work:org/repo",
                None,
                RemoteForge::Unidentified("github-work".into()),
            ),
            ("https://github.com/o/r.git", None, github("github.com")),
            (
                "git@github.com:o/r.git",
                Some("github.com"),
                github("github.com"),
            ),
            (
                "https://gitlab.com/g/p.git",
                Some("gitlab.com"),
                RemoteForge::GitLab,
            ),
            ("git@bitbucket.org:w/r.git", None, RemoteForge::Bitbucket),
            (
                "https://git.corp.example/g/p.git",
                None,
                RemoteForge::GitLab,
            ),
            ("git@git.corp.example:g/p.git", None, RemoteForge::GitLab),
            (
                "https://ghe.corp.example/o/r.git",
                Some("ghe.corp.example"),
                github("ghe.corp.example"),
            ),
            (
                "https://ghe.corp.example/o/r.git",
                None,
                RemoteForge::Unidentified("ghe.corp.example".into()),
            ),
            (
                "git@host.example:org/repo",
                None,
                RemoteForge::Unidentified("host.example".into()),
            ),
            (
                "ssh://git@host.example:2222/org/repo.git",
                None,
                RemoteForge::Unidentified("host.example".into()),
            ),
        ];
        for (url, gh, expected) in rows {
            assert_eq!(remote_forge(url, &glab, gh), expected, "{url} (gh {gh:?})");
        }
    }

    fn pull(number: u64, scope: PullScope) -> RemoteBranchPull {
        RemoteBranchPull {
            number,
            title: format!("t{number}"),
            url: format!("https://example.test/{number}"),
            is_draft: false,
            scope,
            repo: "o/r".into(),
        }
    }

    /// A failed scope is always an unchecked entry carrying its error, never an empty list,
    /// and never hides the other scope's rows.
    #[test]
    fn fold_keeps_each_scopes_rows_and_reports_each_failure() {
        let err = || Err(AppError::Command("offline".into()));
        let ok = |n: u64, s: PullScope| {
            Ok(ScopeRead {
                rows: vec![pull(n, s)],
                incomplete: None,
            })
        };
        let read = |r: RemoteBranchPulls| match r {
            RemoteBranchPulls::Checked {
                provider,
                items,
                unchecked,
            } => (
                provider,
                items.iter().map(|i| i.number).collect::<Vec<_>>(),
                unchecked
                    .iter()
                    .map(|u| {
                        assert!(matches!(&u.error, AppError::Command(m) if m == "offline"));
                        u.scope
                    })
                    .collect::<Vec<_>>(),
            ),
            other => panic!("expected checked, got {other:?}"),
        };
        use PullScope::{Parent, Repository};
        assert_eq!(
            read(fold_remote_branch_pulls(
                "gitlab",
                ok(1, Repository),
                ok(2, Parent)
            )),
            ("gitlab", vec![1, 2], vec![])
        );
        assert_eq!(
            read(fold_remote_branch_pulls("github", err(), ok(2, Parent))),
            ("github", vec![2], vec![Repository])
        );
        assert_eq!(
            read(fold_remote_branch_pulls("github", ok(1, Repository), err())),
            ("github", vec![1], vec![Parent])
        );
        assert_eq!(
            read(fold_remote_branch_pulls("bitbucket", err(), err())),
            ("bitbucket", vec![], vec![Repository, Parent])
        );
        assert_eq!(
            read(fold_remote_branch_pulls(
                "github",
                Ok(ScopeRead::default()),
                Ok(ScopeRead::default())
            )),
            ("github", vec![], vec![])
        );
        // An incomplete read keeps its rows AND leaves its scope unchecked.
        let partial = |n: u64, s: PullScope| {
            Ok(ScopeRead {
                rows: vec![pull(n, s)],
                incomplete: Some(AppError::Command("offline".into())),
            })
        };
        assert_eq!(
            read(fold_remote_branch_pulls(
                "gitlab",
                partial(1, Repository),
                ok(2, Parent)
            )),
            ("gitlab", vec![1, 2], vec![Repository])
        );
        assert_eq!(
            read(fold_remote_branch_pulls(
                "github",
                ok(1, Repository),
                partial(2, Parent)
            )),
            ("github", vec![1, 2], vec![Parent])
        );
    }

    /// A read whose raw row count reaches the page it asked for keeps its rows and is
    /// unchecked, on every forge's page size; a short page is complete.
    #[test]
    fn a_full_page_leaves_the_scope_unchecked_beside_its_rows() {
        let pages = [
            ("github", crate::github::pr::LOOKUP_PAGE, 100),
            ("gitlab", gitlab::SOURCE_BRANCH_PAGE, 100),
            ("bitbucket", bitbucket::SOURCE_BRANCH_PAGELEN, 50),
        ];
        for (provider, page, expected) in pages {
            assert_eq!(page, expected, "{provider}");
            let short = ScopeRead::paged(vec![pull(1, PullScope::Repository)], page - 1, page);
            assert!(short.incomplete.is_none(), "{provider}");
            let full = ScopeRead::paged(vec![pull(1, PullScope::Repository)], page, page);
            match fold_remote_branch_pulls(provider, Ok(full), Ok(ScopeRead::default())) {
                RemoteBranchPulls::Checked {
                    items, unchecked, ..
                } => {
                    assert_eq!(items, [pull(1, PullScope::Repository)], "{provider}");
                    assert_eq!(unchecked.len(), 1, "{provider}");
                    assert_eq!(unchecked[0].scope, PullScope::Repository, "{provider}");
                    let want = format!("GitDesktop read only the first {expected} matches.");
                    assert!(
                        matches!(&unchecked[0].error, AppError::Command(m) if *m == want),
                        "{provider}: {:?}",
                        unchecked[0].error
                    );
                }
                other => panic!("{provider}: expected checked, got {other:?}"),
            }
        }
        // Rows that wouldn't parse outrank a full page, and none dropped changes nothing.
        let unreadable = || AppError::Gh("unreadable".into());
        let both = ScopeRead::paged(Vec::new(), 100, 100).dropping(1, unreadable);
        assert!(matches!(both.incomplete, Some(AppError::Gh(m)) if m == "unreadable"));
        let none = ScopeRead::paged(Vec::new(), 3, 100).dropping(0, unreadable);
        assert!(none.incomplete.is_none());
    }

    /// GitLab's repository scope: a full page of other repositories' rows keeps no item
    /// and is incomplete, since the page is judged on the raw rows.
    #[test]
    fn a_full_repository_page_of_forks_is_incomplete() {
        let fork_rows = |n: usize| -> Vec<crate::github::pr::PrInfo> {
            (1..=n as u64)
                .map(|number| {
                    serde_json::from_value(serde_json::json!({
                        "number": number, "url": "u", "title": "t", "baseRefName": "main",
                        "headRefName": "feat", "isDraft": false, "state": "OPEN",
                        "isCrossRepository": true,
                    }))
                    .unwrap()
                })
                .collect()
        };
        let page = gitlab::SOURCE_BRANCH_PAGE;
        let read = repository_scope_read(fork_rows(page), "feat", "o/r", page);
        assert!(read.rows.is_empty(), "gitlab");
        let want = format!("GitDesktop read only the first {page} matches.");
        assert!(
            matches!(&read.incomplete, Some(AppError::Command(m)) if *m == want),
            "gitlab: {:?}",
            read.incomplete
        );
        let short = repository_scope_read(fork_rows(page - 1), "feat", "o/r", page);
        assert!(short.incomplete.is_none(), "gitlab");
    }

    /// The second scope of a failed read carries the same kind and message.
    #[test]
    fn twin_read_error_keeps_the_kind_and_message() {
        let twins = [
            (AppError::GhNotFound, "ghNotFound"),
            (AppError::Gh("no".into()), "gh"),
            (AppError::Timeout(30), "timeout"),
            (AppError::Command("c".into()), "command"),
            (AppError::InvalidArgument("i".into()), "invalidArgument"),
        ];
        for (error, kind) in twins {
            let twin = twin_read_error(&error);
            assert_eq!(twin.to_string(), error.to_string());
            let v = serde_json::to_value(&twin).unwrap();
            assert_eq!(v["kind"], kind, "{error:?}");
        }
        let io = AppError::Io(std::io::Error::other("disk"));
        assert!(matches!(twin_read_error(&io), AppError::Gh(m) if m == io.to_string()));
    }

    /// A request found under both head names is listed once, at its first sighting.
    #[test]
    fn unique_by_number_keeps_the_first_sighting() {
        let row = |number: u64, title: &str| -> crate::github::pr::PrInfo {
            serde_json::from_value(serde_json::json!({
                "number": number, "url": format!("u{number}"), "title": title,
                "baseRefName": "main", "headRefName": "feat", "isDraft": false,
                "state": "OPEN", "isCrossRepository": false,
            }))
            .unwrap()
        };
        let rows = unique_by_number(vec![
            vec![row(1, "a"), row(2, "first")],
            vec![row(2, "second"), row(3, "c")],
        ]);
        let seen: Vec<(u64, &str)> = rows.iter().map(|r| (r.number, r.title.as_str())).collect();
        assert_eq!(seen, [(1, "a"), (2, "first"), (3, "c")]);
        assert!(unique_by_number(Vec::new()).is_empty());
    }

    /// A renamed copy's lookup asks under both names: one name's rows survive the other
    /// name's failed read; no rows and a failure is the failure; nothing found is none.
    #[tokio::test]
    async fn the_head_lookup_keeps_one_names_rows_over_the_others_failure() {
        let row = |number: u64, head: &str| -> crate::github::pr::PrInfo {
            serde_json::from_value(serde_json::json!({
                "number": number, "url": format!("u{number}"), "title": "t",
                "baseRefName": "main", "headRefName": head, "isDraft": false,
                "state": "OPEN", "isCrossRepository": false,
            }))
            .unwrap()
        };
        let heads = || vec!["new".to_string(), "old".to_string()];
        let numbers = |r: AppResult<Vec<crate::github::pr::PrInfo>>| {
            r.map(|rows| rows.iter().map(|p| p.number).collect::<Vec<_>>())
        };
        // Only the old name has the request.
        let only_old = prs_for_heads(heads(), |name| async move {
            Ok(if name == "old" {
                vec![row(7, "old")]
            } else {
                Vec::new()
            })
        })
        .await;
        assert_eq!(numbers(only_old).unwrap(), [7]);
        // The new name's read fails; the old name's row still comes back.
        let new_fails = prs_for_heads(heads(), |name| async move {
            if name == "new" {
                Err(AppError::Gh("boom".into()))
            } else {
                Ok(vec![row(7, "old")])
            }
        })
        .await;
        assert_eq!(numbers(new_fails).unwrap(), [7]);
        // No rows anywhere and one failure: the failure, never "none open".
        let failed = prs_for_heads(heads(), |name| async move {
            if name == "old" {
                Err(AppError::Gh("boom".into()))
            } else {
                Ok(Vec::new())
            }
        })
        .await;
        assert!(matches!(failed, Err(AppError::Gh(m)) if m == "boom"));
        let none = prs_for_heads(heads(), |_| async { Ok(Vec::new()) }).await;
        assert!(none.unwrap().is_empty());
        // Both names are asked, in order.
        let asked = std::sync::Mutex::new(Vec::new());
        let _ = prs_for_heads(heads(), |name| {
            asked.lock().unwrap().push(name);
            async { Ok(Vec::new()) }
        })
        .await;
        assert_eq!(*asked.lock().unwrap(), ["new", "old"]);
    }

    /// github.com reads without a stored login (an env token signs gh in there); any other
    /// host needs one.
    #[test]
    fn the_lookup_reads_github_com_without_a_stored_login() {
        assert_eq!(lookup_host(None, "github.com"), Some("github.com"));
        assert_eq!(
            lookup_host(Some("GitHub.com"), "github.com"),
            Some("GitHub.com")
        );
        assert_eq!(lookup_host(Some("ghe.test"), "ghe.test"), Some("ghe.test"));
        assert_eq!(lookup_host(None, "ghe.test"), None);
        assert_eq!(lookup_host(None, "github.com.evil.test"), None);
        assert_eq!(lookup_host(None, ""), None);
    }

    /// A gh that isn't installed, met at the repository read, is `GhNotFound` on both
    /// scopes of the answer.
    #[test]
    fn a_missing_gh_is_gh_not_found_on_both_scopes() {
        let (repository, parent) = failed_read_scopes(AppError::GhNotFound);
        let RemoteBranchPulls::Checked {
            items, unchecked, ..
        } = fold_remote_branch_pulls("github", repository, parent)
        else {
            panic!("a folded read is checked");
        };
        assert!(items.is_empty());
        let scopes: Vec<PullScope> = unchecked
            .iter()
            .map(|u| {
                assert!(matches!(u.error, AppError::GhNotFound), "{:?}", u.error);
                u.scope
            })
            .collect();
        assert_eq!(scopes, [PullScope::Repository, PullScope::Parent]);
    }

    /// The repository scope keeps only requests headed on the branch exactly from this
    /// repository: a fork's same-named head and another head are dropped.
    #[test]
    fn repository_scope_rows_drop_forks_and_other_heads() {
        let row = |number: u64, head: &str, cross: bool| -> crate::github::pr::PrInfo {
            serde_json::from_value(serde_json::json!({
                "number": number, "url": format!("u{number}"), "title": format!("t{number}"),
                "baseRefName": "main", "headRefName": head, "isDraft": number == 4,
                "state": "OPEN", "isCrossRepository": cross,
            }))
            .unwrap()
        };
        let rows = vec![
            row(1, "feat", false),
            row(2, "feat", true),
            row(3, "Feat", false),
            row(4, "feat", false),
            row(5, "feat/x", false),
        ];
        assert_eq!(
            repository_scope_rows(rows, "feat", "o/r"),
            vec![
                RemoteBranchPull {
                    number: 1,
                    title: "t1".into(),
                    url: "u1".into(),
                    is_draft: false,
                    scope: PullScope::Repository,
                    repo: "o/r".into(),
                },
                RemoteBranchPull {
                    number: 4,
                    title: "t4".into(),
                    url: "u4".into(),
                    is_draft: true,
                    scope: PullScope::Repository,
                    repo: "o/r".into(),
                },
            ]
        );
    }

    /// The wire shape the TS mirror (`types/remote-rename.ts`) reads, key for key.
    #[test]
    fn remote_branch_pulls_wire_shape() {
        let v = serde_json::to_value(RemoteBranchPulls::NoForge).unwrap();
        assert_eq!(v, serde_json::json!({"status": "noForge"}));
        let v = serde_json::to_value(RemoteBranchPulls::Unidentified {
            host: "github-work".into(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"status": "unidentified", "host": "github-work"})
        );
        let mut draft = pull(9, PullScope::Parent);
        draft.is_draft = true;
        let v = serde_json::to_value(RemoteBranchPulls::Checked {
            provider: "gitlab",
            items: vec![draft],
            unchecked: vec![UncheckedScope {
                scope: PullScope::Repository,
                error: AppError::Command("x".into()),
            }],
        })
        .unwrap();
        let keys = |o: &serde_json::Value| {
            let mut k: Vec<String> = o.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        assert_eq!(keys(&v), ["items", "provider", "status", "unchecked"]);
        assert_eq!(v["status"], "checked");
        assert_eq!(v["provider"], "gitlab");
        let item = &v["items"][0];
        assert_eq!(
            keys(item),
            ["isDraft", "number", "repo", "scope", "title", "url"]
        );
        assert!(item.get("is_draft").is_none());
        assert_eq!(item["isDraft"], true);
        assert_eq!(item["scope"], "parent");
        assert_eq!(item["number"], 9);
        let unchecked = &v["unchecked"][0];
        assert_eq!(keys(unchecked), ["error", "scope"]);
        assert_eq!(unchecked["scope"], "repository");
        assert_eq!(unchecked["error"]["kind"], "command");
    }

    /// The command's own refusals and the hostless remotes answer before any forge is
    /// asked: a `file://` origin and a path remote are no forge.
    #[tokio::test]
    async fn a_hostless_remote_is_no_forge_without_any_forge_read() {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-remote-pulls-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        keep_local_git(p, &["init", "-q", "-b", "main"]);
        let bare = p.join("x.git").to_string_lossy().replace('\\', "/");
        let file_url = format!("file:///{}", bare.trim_start_matches('/'));
        keep_local_git(p, &["remote", "add", "origin", &file_url]);
        keep_local_git(p, &["remote", "add", "local", &bare]);
        let repo = p.to_string_lossy().into_owned();
        for remote in ["origin", "local"] {
            assert!(
                matches!(
                    open_prs_on_remote_branch(&repo, remote, "feat").await,
                    Ok(RemoteBranchPulls::NoForge)
                ),
                "{remote}"
            );
        }
        assert!(matches!(
            open_prs_on_remote_branch(&repo, "origin", "-feat").await,
            Err(AppError::InvalidArgument(_))
        ));
        assert!(matches!(
            open_prs_on_remote_branch(&repo, "-x", "feat").await,
            Err(AppError::InvalidArgument(_))
        ));
        assert!(open_prs_on_remote_branch(&repo, "nosuch", "feat")
            .await
            .is_err());
    }

    /// The lookup reads the remote's URL uncached: a `set-url` made after a cached read
    /// is the URL it answers for. Network-free: a non-origin gitlab.com remote makes no
    /// forge call.
    #[tokio::test]
    async fn the_lookup_reads_the_remote_url_uncached() {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-remote-pulls-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        keep_local_git(p, &["init", "-q", "-b", "main"]);
        keep_local_git(p, &["remote", "add", "fork", "../x.git"]);
        let repo = p.to_string_lossy().into_owned();
        let cached = crate::git::remote::git_remote_url(repo.clone(), "fork".into())
            .await
            .unwrap();
        assert_eq!(cached, "../x.git");
        keep_local_git(
            p,
            &["remote", "set-url", "fork", "https://gitlab.com/o/r.git"],
        );
        let read = open_prs_on_remote_branch(&repo, "fork", "feat").await;
        assert!(
            matches!(
                read,
                Ok(RemoteBranchPulls::Checked {
                    provider: "gitlab",
                    ..
                })
            ),
            "{read:?}"
        );
    }

    /// The lookup re-seeds the cached URL it read, so origin's later cached reads (the
    /// GitLab and Bitbucket arms' project and slug) answer for the same fresh URL.
    /// Network-free: a path is no forge.
    #[tokio::test]
    async fn the_lookup_reseeds_the_cached_remote_url() {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-remote-pulls-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        keep_local_git(p, &["init", "-q", "-b", "main"]);
        keep_local_git(p, &["remote", "add", "origin", "../a.git"]);
        let repo = p.to_string_lossy().into_owned();
        let cached = crate::git::remote::git_remote_url(repo.clone(), "origin".into())
            .await
            .unwrap();
        assert_eq!(cached, "../a.git");
        keep_local_git(p, &["remote", "set-url", "origin", "../b.git"]);
        let read = open_prs_on_remote_branch(&repo, "origin", "feat").await;
        assert!(matches!(read, Ok(RemoteBranchPulls::NoForge)), "{read:?}");
        let after = crate::git::remote::git_remote_url(repo.clone(), "origin".into())
            .await
            .unwrap();
        assert_eq!(after, "../b.git");
    }

    /// A non-origin GitLab or Bitbucket remote answers both scopes unchecked with the
    /// origin-only error. Their canonical hosts skip the glab host read and the gh login
    /// probe, and the arm makes no forge call, so nothing leaves the machine.
    #[tokio::test]
    async fn a_non_origin_gitlab_or_bitbucket_remote_is_origin_only() {
        let dir = tempfile::Builder::new()
            .prefix("gd-forge-remote-pulls-")
            .tempdir()
            .unwrap();
        let p = dir.path();
        keep_local_git(p, &["init", "-q", "-b", "main"]);
        keep_local_git(p, &["remote", "add", "fork", "https://gitlab.com/o/r.git"]);
        keep_local_git(p, &["remote", "add", "bb", "https://bitbucket.org/o/r.git"]);
        let repo = p.to_string_lossy().into_owned();
        for (remote, provider, noun) in [
            ("fork", "gitlab", "merge requests"),
            ("bb", "bitbucket", "pull requests"),
        ] {
            match open_prs_on_remote_branch(&repo, remote, "feat").await {
                Ok(RemoteBranchPulls::Checked {
                    provider: got,
                    items,
                    unchecked,
                }) => {
                    assert_eq!(got, provider);
                    assert!(items.is_empty(), "{remote}");
                    let want = format!("GitDesktop looks up {noun} on origin only.");
                    let scopes: Vec<PullScope> = unchecked
                        .iter()
                        .map(|u| {
                            assert!(
                                matches!(&u.error, AppError::Command(m) if *m == want),
                                "{remote}: {:?}",
                                u.error
                            );
                            u.scope
                        })
                        .collect();
                    assert_eq!(scopes, [PullScope::Repository, PullScope::Parent]);
                }
                other => panic!("{remote}: expected checked, got {other:?}"),
            }
        }
    }

    /// The repository publish holds HEAD's branch from before its refusal until the
    /// provider call returns, so a rename or delete of it is `Busy` meanwhile: sampled
    /// before the provider call and again after it returned.
    #[tokio::test]
    async fn the_repository_publish_holds_its_branch_through_the_provider_call() {
        let (_dir, repo) = keep_local_hostless_origin_repo();
        let busy = std::sync::Arc::new(std::sync::Mutex::new(Vec::<bool>::new()));
        let hook: publish_hook::Hook = {
            let (repo, busy) = (repo.clone(), busy.clone());
            std::sync::Arc::new(move || {
                let (repo, busy) = (repo.clone(), busy.clone());
                Box::pin(async move {
                    let held = crate::git::branches::refuse_while_publishing(&repo, "feat/x").await;
                    busy.lock().unwrap().push(matches!(
                        held,
                        Err(AppError::Busy { ref holder }) if holder == "a repository publish"
                    ));
                })
            })
        };
        let result = publish_hook::PUBLISH_HELD_HOOK
            .scope(hook, publish_with_empty_name(&repo))
            .await;
        is_local_refusal(result, "a repository name is required", "after the hook");
        assert_eq!(
            *busy.lock().unwrap(),
            [true, true],
            "the branch must be held before the provider call and until it returns"
        );
        crate::git::branches::refuse_while_publishing(&repo, "feat/x")
            .await
            .expect("the hold is released once the publish returns");
    }

    /// Each write kind's line 1 is the approved sentence, word for word; line 2 names the
    /// CLI and the seconds; nothing reads as a bare git timeout.
    #[test]
    fn a_timed_out_write_says_it_may_have_landed() {
        let rows = [
            (
                LandedWrite::Created("issue"),
                "{host} didn't answer in time, so the issue may still have been created. Check for it before trying again.",
            ),
            (
                LandedWrite::CreatedAfterPush("pull request"),
                "{host} didn't answer in time. The branch was pushed, and the pull request may still have been created. Check for it before trying again.",
            ),
            (
                LandedWrite::CreatedAfterPush("merge request"),
                "{host} didn't answer in time. The branch was pushed, and the merge request may still have been created. Check for it before trying again.",
            ),
            (
                LandedWrite::Posted,
                "{host} didn't answer in time, so your comment may still have been posted. Check the conversation before posting again.",
            ),
            (
                LandedWrite::Saved("issue"),
                "{host} didn't answer in time, so your changes may still have been saved. Check the issue before saving again.",
            ),
            (
                LandedWrite::Saved("pull request"),
                "{host} didn't answer in time, so your changes may still have been saved. Check the pull request before saving again.",
            ),
            (
                LandedWrite::Saved("merge request"),
                "{host} didn't answer in time, so your changes may still have been saved. Check the merge request before saving again.",
            ),
        ];
        for host in ["GitHub", "GitLab"] {
            for (write, line1) in rows {
                let AppError::WriteTimedOut(message) = write_timed_out(host, write, 150) else {
                    panic!("{write:?}: not a WriteTimedOut");
                };
                let lines: Vec<&str> = message.split('\n').collect();
                assert_eq!(lines.len(), 2, "{host} {write:?}");
                assert_eq!(lines[0], line1.replace("{host}", host), "{write:?}");
                assert_eq!(lines[1], format!("{host} CLI timed out after 150s."));
                assert!(!lines[0].starts_with("git operation timed out"));
            }
        }
    }

    /// Only a Timeout is rewritten; every other error passes through as it was.
    #[test]
    fn timed_out_write_maps_only_a_timeout() {
        let write = LandedWrite::Saved("issue");
        assert_eq!(
            timed_out_write(AppError::Timeout(120), "GitLab", write).to_string(),
            write_timed_out("GitLab", write, 120).to_string()
        );
        assert!(matches!(
            timed_out_write(AppError::Timeout(120), "GitLab", write),
            AppError::WriteTimedOut(_)
        ));
        for e in [
            AppError::Gh("x".to_string()),
            AppError::Glab("x".to_string()),
            AppError::GhNotFound,
        ] {
            let before = format!("{e:?}");
            assert_eq!(format!("{:?}", timed_out_write(e, "GitHub", write)), before);
        }
    }

    /// The generic sentence under every host, and an HTTP write's twin keeping the
    /// transport's own text on line 2.
    #[test]
    fn a_changed_write_and_a_request_share_the_landed_lead() {
        let generic = "{host} didn't answer in time, so your change may still have gone through. Check before trying again.";
        for host in ["GitHub", "GitLab", "Bitbucket", "Jira"] {
            let line1 = generic.replace("{host}", host);
            assert_eq!(
                write_timed_out(host, LandedWrite::Changed, 30).to_string(),
                format!("{line1}\n{host} CLI timed out after 30s.")
            );
            let detail = format!("{host} request failed: error sending request: request timed out");
            for (write, lead) in [
                (LandedWrite::Changed, line1.clone()),
                (
                    LandedWrite::Created("worklog"),
                    format!("{host} didn't answer in time, so the worklog may still have been created. Check for it before trying again."),
                ),
            ] {
                let e = request_timed_out(host, write, &detail);
                assert!(matches!(e, AppError::WriteTimedOut(_)), "{e:?}");
                assert_eq!(e.to_string(), format!("{lead}\n{detail}"));
            }
        }
    }

    /// A helper's generic hedge takes its caller's noun with line 2 kept, byte-equal to the
    /// caller building it itself; `Changed` never re-leads, and a one-line hedge can't panic.
    #[test]
    fn timed_out_write_re_leads_a_helper_hedge() {
        let helper = write_timed_out("GitHub", LandedWrite::Changed, 150);
        let saved = LandedWrite::Saved("issue");
        assert_eq!(
            format!("{:?}", timed_out_write(helper, "GitHub", saved)),
            format!("{:?}", write_timed_out("GitHub", saved, 150))
        );
        let nouned = write_timed_out("GitHub", saved, 150);
        let before = format!("{nouned:?}");
        assert_eq!(
            format!(
                "{:?}",
                timed_out_write(nouned, "GitHub", LandedWrite::Changed)
            ),
            before
        );
        let bare = AppError::WriteTimedOut("x".into());
        assert_eq!(
            timed_out_write(bare, "Bitbucket", LandedWrite::Created("repository")).to_string(),
            "Bitbucket didn't answer in time, so the repository may still have been created. Check for it before trying again."
        );
    }

    #[test]
    fn error_detail_drops_only_the_invalid_argument_lead() {
        assert_eq!(
            error_detail(AppError::InvalidArgument("image-1.png is gone".into())),
            "image-1.png is gone"
        );
        for e in [
            AppError::Bitbucket("Bitbucket API error (400): x".into()),
            AppError::Timeout(120),
            AppError::Git {
                code: 128,
                stderr: "fatal: x".into(),
            },
        ] {
            let display = e.to_string();
            assert_eq!(error_detail(e), display);
        }
    }

    /// The may-already-exist sentence, filled the way the builder must fill it.
    fn unreadable_sentence(host: &str, noun: &str, after_push: bool) -> String {
        let lead = if after_push {
            "The branch was pushed. "
        } else {
            ""
        };
        format!(
            "{lead}{host} accepted the request but its reply couldn't be read, so the {noun} may already exist. Check before creating it again."
        )
    }

    /// Each forge's sentence rides that forge's own variant and kind, on one line.
    #[test]
    fn created_reply_unreadable_rides_each_forge_kind() {
        let forges = [
            (Provider::GitHub, "GitHub", "gh"),
            (Provider::GitLab, "GitLab", "glab"),
            (Provider::Bitbucket, "Bitbucket", "bitbucket"),
        ];
        for (provider, host, kind) in forges {
            for after_push in [false, true] {
                let e = created_reply_unreadable(provider, "pull request", after_push);
                let want = unreadable_sentence(host, "pull request", after_push);
                let variant_ok = match (&e, provider) {
                    (AppError::Gh(m), Provider::GitHub)
                    | (AppError::Glab(m), Provider::GitLab)
                    | (AppError::Bitbucket(m), Provider::Bitbucket) => m == &want,
                    _ => false,
                };
                assert!(variant_ok, "{provider:?} {after_push}: {e:?}");
                assert!(!want.contains('\n'));
                assert_eq!(
                    serde_json::to_value(&e).unwrap(),
                    serde_json::json!({ "kind": kind, "message": want }),
                );
            }
        }
    }

    /// Jira's sentence is the same template with host Jira and no push lead, kind `jira`.
    #[test]
    fn jira_reply_unreadable_is_the_template_under_kind_jira() {
        for noun in ["issue", "comment", "worklog"] {
            let e = jira_reply_unreadable(noun);
            assert_eq!(
                serde_json::to_value(&e).unwrap(),
                serde_json::json!({
                    "kind": "jira",
                    "message": unreadable_sentence("Jira", noun, false),
                }),
            );
        }
    }

    /// An edit's sentence is one line on the shared lead, under the kind its host's wrap gives.
    #[test]
    fn saved_reply_unreadable_rides_the_hosts_kind() {
        type Wrap = fn(String) -> AppError;
        let hosts = [
            ("GitLab", AppError::Glab as Wrap, "glab"),
            ("Bitbucket", AppError::Bitbucket, "bitbucket"),
            ("Jira", AppError::Jira, "jira"),
        ];
        for (host, wrap, kind) in hosts {
            let want = format!(
                "{host} accepted the request but its reply couldn't be read, so the change may already be saved. Check before trying again."
            );
            assert!(!want.contains('\n'));
            assert!(want.starts_with(&format!("{host}{UNREAD_REPLY_LEAD}")));
            assert_eq!(
                serde_json::to_value(saved_reply_unreadable(host, wrap)).unwrap(),
                serde_json::json!({ "kind": kind, "message": want }),
            );
        }
    }

    /// A one-line error reads as it did before the split; a further line follows the
    /// closing parenthesis. Both forges whose compound wraps embed through it are covered.
    #[test]
    fn paren_parts_keeps_a_one_line_error_as_it_was() {
        type Wrap = fn(String) -> AppError;
        for wrap in [AppError::Bitbucket as Wrap, AppError::Glab] {
            let one = wrap("API error (500): boom".into());
            let (first, rest) = paren_parts(&one);
            assert_eq!(
                format!("retrying. ({first}){rest}"),
                format!("retrying. ({one})")
            );
            let two = wrap("didn't answer in time.\nrequest timed out".into());
            let text = two.to_string();
            let (line1, line2) = text.split_once('\n').unwrap();
            let (first, rest) = paren_parts(&two);
            assert_eq!(
                format!("retrying. ({first}){rest}"),
                format!("retrying. ({line1})\n{line2}")
            );
        }
    }

    /// Only a timed-out write has a cause, and only the first non-empty line after its hedge.
    #[test]
    fn timed_out_cause_is_the_first_non_empty_line_after_the_hedge() {
        let cli = write_timed_out("GitLab", LandedWrite::Changed, 150);
        assert_eq!(
            timed_out_cause(&cli),
            Some("GitLab CLI timed out after 150s.")
        );
        // A recovery paragraph appended after the cause line stays out of it.
        let paragraphs =
            AppError::WriteTimedOut(format!("{cli}\n\nRun the upload again.\nThen check."));
        assert_eq!(
            timed_out_cause(&paragraphs),
            Some("GitLab CLI timed out after 150s.")
        );
        assert_eq!(
            timed_out_cause(&AppError::WriteTimedOut("hedge\n\n  cause  \n".into())),
            Some("cause")
        );
        for one_line in ["hedge only", "hedge only\n  ", "hedge only\n\n \n"] {
            assert_eq!(
                timed_out_cause(&AppError::WriteTimedOut(one_line.into())),
                None
            );
        }
        let other = AppError::Glab("didn't answer in time.\nrequest timed out".into());
        assert_eq!(timed_out_cause(&other), None);
        assert_eq!(timed_out_cause(&AppError::Timeout(150)), None);
    }

    /// Empty and JSON replies are values; any other non-empty reply is the hedge.
    #[test]
    fn created_reply_splits_three_ways() {
        let hedge = unreadable_sentence("GitLab", "issue", false);
        let full = r#"{"iid":12,"web_url":"https://gitlab.com/g/p/-/merge_requests/12"}"#;
        let values: [(&str, serde_json::Value); 8] = [
            ("", serde_json::Value::Null),
            ("   \r\n\t ", serde_json::Value::Null),
            ("null", serde_json::Value::Null),
            ("[]", serde_json::json!([])),
            ("\"created\"", serde_json::json!("created")),
            ("{}", serde_json::json!({})),
            ("7", serde_json::json!(7)),
            (full, serde_json::from_str(full).unwrap()),
        ];
        for (reply, want) in &values {
            let got = created_reply(reply, Provider::GitLab, "issue", false);
            assert_eq!(got.ok().as_ref(), Some(want), "{reply:?}");
        }
        let hedged = [
            "{\"iid\":12,\"web_url\":\"https://gitlab.com/g/p/-/merge_",
            "<!DOCTYPE html><html><head><title>Sign in</title></head><body><form method=\"post\"></form></body></html>",
            "<html><body>502 Bad Gateway</body></html>",
            "warning: token expires soon\n{\"iid\":12}",
        ];
        for reply in hedged {
            let got = created_reply(reply, Provider::GitLab, "issue", false);
            assert_eq!(
                got.map_err(|e| e.to_string()),
                Err(hedge.clone()),
                "{reply:?}"
            );
            // Control: the tolerant rule this replaces reads every hedge row as created.
            let lenient: serde_json::Value = serde_json::from_str(reply).unwrap_or_default();
            assert_eq!(lenient, serde_json::Value::Null, "{reply:?}");
        }
        // Control: a bare parse errs on the empty rows, so the empty arm is needed.
        assert!(serde_json::from_str::<serde_json::Value>("").is_err());
        assert!(serde_json::from_str::<serde_json::Value>("   \r\n\t ").is_err());
        // The error carries the caller's provider, noun and lead.
        let html = hedged[2];
        for (provider, host, noun, after_push) in [
            (Provider::GitHub, "GitHub", "discussion", false),
            (Provider::Bitbucket, "Bitbucket", "pull request", true),
        ] {
            let got = created_reply(html, provider, noun, after_push).map_err(|e| e.to_string());
            assert_eq!(got, Err(unreadable_sentence(host, noun, after_push)));
        }
    }

    fn mm(title: &str, body: &str) -> MergeMessage {
        MergeMessage {
            title: title.into(),
            body: body.into(),
        }
    }

    fn invalid(r: AppResult<impl std::fmt::Debug>) -> String {
        match r {
            Err(AppError::InvalidArgument(t)) => t,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn validate_merge_message_refuses_each_shape_with_its_sentence() {
        let v1 = "The commit title can't be empty.";
        let v2 = "The commit title must be a single line, and the message can't contain a NUL character.";
        for title in ["", "   "] {
            assert_eq!(invalid(validate_merge_message(&mm(title, "b"))), v1);
        }
        for m in [
            mm("a\nb", ""),
            mm("a\rb", ""),
            mm("a\0b", ""),
            mm("a", "b\0c"),
        ] {
            assert_eq!(invalid(validate_merge_message(&m)), v2, "{m:?}");
        }
        assert!(validate_merge_message(&mm(&"x".repeat(1024), "")).is_ok());
        let long = invalid(validate_merge_message(&mm(&"é".repeat(1025), "")));
        assert_eq!(
            long,
            "The commit title is too long (1025 characters; the limit is 1,024)."
        );
        assert!(validate_merge_message(&mm("t", "")).is_ok());
    }

    #[test]
    fn merge_message_text_rules_round_trip() {
        for (text, title, body) in [
            ("t", "t", ""),
            ("t\n\nb", "t", "b"),
            ("t\r\n\r\nb\r\n", "t", "b"),
            ("t\n\n\nb", "t", "b"),
            ("t\n\nb\n\n  \n", "t", "b"),
            (
                "Merge branch 'feature/dark-mode' into 'main'\n\nAdd dark mode toggle\n\nCloses #1\n\nSee merge request theBGuy/gitdesktop-gitlab-demo!1",
                "Merge branch 'feature/dark-mode' into 'main'",
                "Add dark mode toggle\n\nCloses #1\n\nSee merge request theBGuy/gitdesktop-gitlab-demo!1",
            ),
        ] {
            assert_eq!(split_merge_message(text), Some(mm(title, body)), "{text:?}");
        }
        assert_eq!(normalize_merge_body("\r\n\n\nb\r\nc \t\r\n"), "b\nc");
        assert_eq!(merge_message_text(&mm("t", "")), "t");
        assert_eq!(merge_message_text(&mm(" t ", "b")), "t\n\nb");
        for m in [mm("t", ""), mm("t", "b"), mm("t", "b\n\nc")] {
            assert_eq!(split_merge_message(&merge_message_text(&m)), Some(m));
        }
        assert_eq!(split_merge_message(""), None);
        assert_eq!(split_merge_message("\n\nbody"), None);
        assert_eq!(merge_message_text(&mm("t", " \n\t ")), "t");
        // The trims use Rust's whitespace set, which the dialog mirrors: NEL (U+0085) is
        // whitespace and trimmed, BOM (U+FEFF) is not and stays.
        let nel = char::from(0x85u8);
        let bom = char::from_u32(0xFEFF).unwrap();
        let samples = [
            (
                format!("t{nel}\n\nb{nel}"),
                "t".to_string(),
                "b".to_string(),
            ),
            (
                format!("t{bom}\n\nb{bom}"),
                format!("t{bom}"),
                format!("b{bom}"),
            ),
        ];
        for (text, title, body) in samples {
            assert_eq!(
                split_merge_message(&text),
                Some(mm(&title, &body)),
                "{text:?}"
            );
        }
    }

    #[test]
    fn single_commit_message_picks_each_forges_slot() {
        let v4 =
            "This merge method writes no commit of its own, so it can't take a commit message.";
        let s = || Some(mm("s", ""));
        let m = || Some(mm("m", ""));
        let messages = |squash: Option<MergeMessage>, merge: Option<MergeMessage>| MergeMessages {
            squash,
            merge,
        };
        for (no_commit, none_name) in [
            (&["rebase"][..], "rebase"),
            (&["fast_forward"][..], "fast_forward"),
        ] {
            let pick =
                |name: &str, sq, mg| single_commit_message(name, no_commit, messages(sq, mg));
            assert_eq!(pick("squash", None, None).unwrap(), None);
            assert_eq!(pick("squash", s(), None).unwrap(), s());
            assert_eq!(invalid(pick("squash", None, m())), MERGE_SLOT_UNUSED);
            assert_eq!(invalid(pick("squash", s(), m())), MERGE_SLOT_UNUSED);
            assert_eq!(pick("merge", None, None).unwrap(), None);
            assert_eq!(invalid(pick("merge", s(), None)), MERGE_SLOT_UNUSED);
            assert_eq!(pick("merge", None, m()).unwrap(), m());
            assert_eq!(invalid(pick("merge", s(), m())), MERGE_SLOT_UNUSED);
            assert_eq!(pick(none_name, None, None).unwrap(), None);
            assert_eq!(invalid(pick(none_name, s(), None)), v4);
            assert_eq!(invalid(pick(none_name, None, m())), v4);
            assert_eq!(invalid(pick(none_name, s(), m())), v4);
        }
    }

    /// The shape checks run ahead of every forge arm's own checks, so an empty title on a
    /// name no forge knows answers the empty-title refusal. A provider lookup moved ahead
    /// of them would still refuse here, so the order is pinned on the source below.
    #[tokio::test]
    async fn forge_pr_merge_checks_message_shape_first() {
        let r = forge_pr_merge(
            "C:/nonexistent".into(),
            1,
            "octopus".into(),
            false,
            None,
            None,
            Some(mm("", "b")),
            None,
        )
        .await;
        assert_eq!(invalid(r.map(|_| ())), "The commit title can't be empty.");
    }

    /// Validation precedes provider detection, so an invalid message spawns nothing.
    #[test]
    fn forge_pr_merge_validates_before_detecting_the_provider() {
        let scan = Scan::of_fn("forge/mod.rs", include_str!("mod.rs"), "forge_pr_merge");
        let ordered = |s: &Scan| -> Result<(), String> {
            // The first validation of any callee suffix is a whole `validate_merge_message(m)?;`.
            // A validation read by token shape panics on its chain read (none today), failing
            // closed.
            let check = s.reach("validate_merge_message").first().filter(|c| {
                c.kind() == Kind::Call
                    && c.is_named("validate_merge_message")
                    && c.args_are(&["m"])
                    && c.chain_names() == ["?"]
                    && c.stmt().is_some_and(|st| {
                        st.has_semi()
                            && st.else_body().is_none()
                            && st.expr().is_some_and(|e| {
                                c.chain().first().is_some_and(|q| e.at().end == q.at().end)
                            })
                    })
            });
            let Some(check) = check else {
                return Err("validates each message".into());
            };
            // The earliest detection of any callee suffix, by where its name sits: a method's
            // follows its receiver.
            // A call or method read by token shape panics on its receiver read (none today),
            // failing closed.
            let detect = s
                .reach("detect_non_github")
                .iter()
                .min_by_key(|d| named_at(*d))
                .filter(|d| d.args_are(&["&repo_path"]));
            let Some(detect) = detect else {
                return Err("detects the provider".into());
            };
            if check.at().start >= named_at(detect) {
                return Err("validation first".into());
            }
            Ok(())
        };
        if let Err(clause) = ordered(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let lead = "    for m in [";
        let ahead = |stmt: &str| body.replacen(lead, &format!("    {stmt}\n{lead}"), 1);
        // The validation statement replaced by `to`, found by span, so its spelling never decides
        // a control.
        let swap = |text: &str, to: &str| -> String {
            let st = Scan::body(label, text)
                .reach("validate_merge_message")
                .expect_one()
                .stmt()
                .unwrap_or_else(|| panic!("{label}: the validation is a statement"))
                .at();
            spliced(text, st.start..st.end, to)
        };
        // The body with the body statement holding the validation wrapped in `pre` and `post`,
        // found by span like `swap`.
        let around = |pre: &str, post: &str| -> String {
            let v = scan.reach("validate_merge_message").expect_one().at();
            let l = scan
                .stmts()
                .iter()
                .find(|st| st.at().start <= v.start && v.end <= st.at().end)
                .unwrap_or_else(|| panic!("{label}: the validation sits in a body statement"))
                .at();
            format!(
                "{}{pre}{}{post}{}",
                &body[..l.start],
                &body[l.clone()],
                &body[l.end..]
            )
        };
        let close = "\n    }\n    .detect_non_github(&repo_path);";
        // A detection whose receiver holds an earlier one, spanning the validation.
        let held = around("let _ = {\n    detect_non_github(&repo_path);\n    ", close);
        for (what, mutant, clause) in [
            (
                "a detection ahead of the validation",
                ahead("let found = detect_non_github(&repo_path).await;"),
                "validation first",
            ),
            (
                "a detection held in a later one's receiver",
                held,
                "validation first",
            ),
            (
                "an earlier method validation",
                ahead("x.validate_merge_message(m)?;"),
                "validates each message",
            ),
            (
                "an earlier longer-named validation",
                ahead("xvalidate_merge_message(m)?;"),
                "validates each message",
            ),
            (
                "another message validated",
                swap(&body, "validate_merge_message(x)?;"),
                "validates each message",
            ),
            (
                "a validation without `?`",
                swap(&body, "validate_merge_message(m);"),
                "validates each message",
            ),
            (
                "a validation without `;`",
                swap(&body, "validate_merge_message(m)?"),
                "validates each message",
            ),
            (
                "an awaited validation",
                swap(&body, "validate_merge_message(m).await;"),
                "validates each message",
            ),
            (
                "a wrapped validation",
                swap(&body, "drop(validate_merge_message(m)?);"),
                "validates each message",
            ),
            (
                "a let-else validation",
                swap(
                    &body,
                    "let () = validate_merge_message(m)? else { continue };",
                ),
                "validates each message",
            ),
            (
                "a literal validation",
                appended(
                    label,
                    &swap(&body, "other(m)?;"),
                    "let _ = \"validate_merge_message(m)?;\"",
                ),
                "validates each message",
            ),
            (
                "an earlier method detection",
                ahead("x.detect_non_github(&repo_path);"),
                "validation first",
            ),
            (
                "an earlier longer-named detection",
                ahead("xdetect_non_github(&repo_path);"),
                "validation first",
            ),
            (
                "another repository detected",
                body.replacen("detect_non_github(&repo_path)", "detect_non_github(&x)", 1),
                "detects the provider",
            ),
        ] {
            flips(&ordered, &scan, &mutant, what, clause);
        }
        // A comment inside the validation changes nothing, and the swaps still flip over it.
        let commented = swap(&body, "validate_merge_message(/* supplied */ m)?;");
        holds(
            &ordered,
            &scan,
            &commented,
            "a comment inside the validation",
        );
        for to in [
            "validate_merge_message(x)?;",
            "validate_merge_message(m);",
            "drop(validate_merge_message(m)?);",
        ] {
            let mutant = swap(&commented, to);
            flips(&ordered, &scan, &mutant, to, "validates each message");
        }
        // Both markers spelled in a string literal ahead of the validation reorder nothing.
        let decoy = ahead("let _ = \"detect_non_github(&repo_path) validate_merge_message(m)?;\";");
        holds(&ordered, &scan, &decoy, "a literal detection ahead");
        // A method detection whose receiver holds the validation names its callee after it.
        let wrapped = around("let _ = {\n    ", close);
        holds(
            &ordered,
            &scan,
            &wrapped,
            "a detection whose receiver holds the validation",
        );
    }

    /// Arming auto-merge runs the same shape checks ahead of its GitLab-only gate, whose
    /// own refusal is the same error kind, so the sentence tells them apart.
    #[tokio::test]
    async fn forge_gl_mr_auto_merge_checks_message_shape_first() {
        let r = forge_gl_mr_auto_merge(
            "C:/nonexistent".into(),
            1,
            "squash".into(),
            false,
            None,
            Some(mm("", "b")),
            None,
        )
        .await;
        assert_eq!(invalid(r), "The commit title can't be empty.");
    }

    /// A squash message on a merge is refused by the slot check, which only holds while
    /// the command hands each message to its own slot.
    #[tokio::test]
    async fn forge_pr_merge_keeps_each_message_in_its_own_slot() {
        let r = forge_pr_merge(
            "C:/nonexistent".into(),
            1,
            "merge".into(),
            false,
            Some("3b04ca7".repeat(5) + "3b04c"),
            None,
            Some(mm("t", "")),
            None,
        )
        .await;
        assert_eq!(invalid(r.map(|_| ())), MERGE_SLOT_UNUSED);
    }

    const UNBOUND_PR: &str = "This edited message couldn't be tied to the pull request's current commits, so nothing was merged. Reload it and merge again.";
    const UNBOUND_MR: &str = "This edited message couldn't be tied to the merge request's current commits, so nothing was merged. Reload it and merge again.";

    #[test]
    fn merge_head_refusal_binds_a_message_on_github_and_gitlab() {
        let full = "3b04ca7".repeat(5) + "3b04c";
        let sha256 = "a".repeat(64);
        let not_hex = "g".repeat(40);
        let shas = [
            None,
            Some(""),
            Some("3b04ca7"),
            Some(full.as_str()),
            Some(sha256.as_str()),
            Some(not_hex.as_str()),
        ];
        let slots = |squash: bool, merge: bool| MergeMessages {
            squash: squash.then(|| mm("s", "")),
            merge: merge.then(|| mm("m", "")),
        };
        for provider in [None, Some(Provider::GitLab), Some(Provider::Bitbucket)] {
            for (squash, merge) in [(false, false), (true, false), (false, true), (true, true)] {
                let messages = slots(squash, merge);
                for sha in shas {
                    let got = merge_head_refusal(provider, &messages, sha);
                    let at = format!("{provider:?} {squash} {merge} {sha:?}");
                    let has_message = squash || merge;
                    let want = match provider {
                        _ if !has_message => None,
                        Some(Provider::Bitbucket) => None,
                        Some(Provider::GitLab) if sha.is_some_and(|s| !s.is_empty()) => None,
                        Some(Provider::GitLab) => Some(UNBOUND_MR),
                        _ if sha == Some(full.as_str()) => None,
                        _ => Some(UNBOUND_PR),
                    };
                    match want {
                        None => assert!(got.is_ok(), "{at}: {got:?}"),
                        Some(text) => assert_eq!(invalid(got), text, "{at}"),
                    }
                }
            }
        }
        assert!(
            merge_head_refusal(Some(Provider::GitLab), &slots(true, false), Some("3b04ca7"))
                .is_ok()
        );
        assert_eq!(
            invalid(merge_head_refusal(
                None,
                &slots(true, false),
                Some("3b04ca7")
            )),
            UNBOUND_PR
        );
        // A GitLab head of whitespace binds nothing: refused with a message, and ignored
        // without one on every provider.
        for blank in ["   ", "\t\n"] {
            for (squash, merge) in [(false, false), (true, false), (false, true), (true, true)] {
                let messages = slots(squash, merge);
                let got = merge_head_refusal(Some(Provider::GitLab), &messages, Some(blank));
                let at = format!("{blank:?} {squash} {merge}");
                if squash || merge {
                    assert_eq!(invalid(got), UNBOUND_MR, "{at}");
                } else {
                    assert!(got.is_ok(), "{at}: {got:?}");
                }
            }
            for provider in [None, Some(Provider::Bitbucket)] {
                let got = merge_head_refusal(provider, &slots(false, false), Some(blank));
                assert!(got.is_ok(), "{provider:?} {blank:?}: {got:?}");
            }
        }
    }

    /// "C:/nonexistent" detects as GitHub, so the refusal comes from the head check,
    /// which runs before any call.
    #[tokio::test]
    async fn forge_pr_merge_refuses_an_unbound_message_before_any_call() {
        for sha in [None, Some("3b04ca7".to_string())] {
            let r = forge_pr_merge(
                "C:/nonexistent".into(),
                1,
                "squash".into(),
                false,
                sha.clone(),
                None,
                Some(mm("t", "")),
                None,
            )
            .await;
            assert_eq!(invalid(r.map(|_| ())), UNBOUND_PR, "{sha:?}");
        }
    }

    /// Without its head check the command would answer the GitLab-only gate's refusal.
    #[tokio::test]
    async fn forge_gl_mr_auto_merge_refuses_an_unbound_message() {
        let r = forge_gl_mr_auto_merge(
            "C:/nonexistent".into(),
            1,
            "squash".into(),
            false,
            None,
            Some(mm("t", "")),
            None,
        )
        .await;
        assert_eq!(invalid(r), UNBOUND_MR);
    }

    /// The head check answers first; the rebase's own no-message refusal comes once a
    /// head is given, still before any gh call.
    #[tokio::test]
    async fn forge_pr_merge_asks_for_the_head_before_the_no_message_refusal() {
        let merge = |sha: Option<String>| {
            forge_pr_merge(
                "C:/nonexistent".into(),
                1,
                "rebase".into(),
                false,
                sha,
                None,
                None,
                Some(mm("t", "")),
            )
        };
        assert_eq!(invalid(merge(None).await.map(|_| ())), UNBOUND_PR);
        assert_eq!(
            invalid(merge(Some("3b04ca7".repeat(5) + "3b04c")).await.map(|_| ())),
            "This merge method writes no commit of its own, so it can't take a commit message."
        );
    }

    /// Where a call names its callee: a method's name follows its receiver, so it sits after
    /// anything the receiver holds.
    /// A call or method read by token shape panics on its receiver read (none today), failing
    /// closed.
    fn named_at(n: Node<'_>) -> usize {
        n.receiver().map_or(n.at().start, |r| r.at().end)
    }

    /// Ok when the one head refusal is a whole top-level `..?;` statement after the provider
    /// detection and ahead of every forge arm; else the first unmet clause.
    /// A refusal read by token shape panics on its chain read (none today), failing closed.
    fn head_checked_before_every_arm(s: &Scan) -> Result<(), String> {
        let refusals = s.reach("merge_head_refusal");
        let check = refusals.first().filter(|c| {
            refusals.len() == 1
                && c.kind() == Kind::Call
                && c.is_named("merge_head_refusal")
                && c.args_are(&["provider", "&messages", "sha.as_deref()"])
                && c.chain_names() == ["?"]
                && c.stmt().is_some_and(|st| {
                    st.has_semi()
                        && st.else_body().is_none()
                        && st.expr().is_some_and(|e| {
                            c.chain().first().is_some_and(|q| e.at().end == q.at().end)
                        })
                })
        });
        let Some(check) = check else {
            return Err("one refusal".into());
        };
        let top = check
            .stmt()
            .is_some_and(|st| s.stmts().iter().any(|t| t.at() == st.at()));
        if !top {
            return Err("top level".into());
        }
        let detected = s
            .calls("detect_non_github")
            .first()
            .is_some_and(|d| d.at().start < check.at().start);
        if !detected {
            return Err("after detect".into());
        }
        // Each arm's earliest call of any module prefix or callee suffix.
        let module = |path: &str| {
            s.nodes()
                .kind(Kind::Call)
                .filter(|c| c.path().ends_with(path))
                .first()
                .map(|c| c.at().start)
        };
        let arms = [
            module("gitlab::merge_mr"),
            module("bitbucket::merge_pr"),
            s.reach("gh_pr_merge").iter().map(named_at).min(),
        ];
        if !arms
            .iter()
            .all(|a| a.is_some_and(|at| check.at().start < at))
        {
            return Err("before every arm".into());
        }
        Ok(())
    }

    #[test]
    fn forge_pr_merge_checks_the_head_before_every_arm() {
        let scan = Scan::of_fn("forge/mod.rs", include_str!("mod.rs"), "forge_pr_merge");
        if let Err(clause) = head_checked_before_every_arm(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let call = "merge_head_refusal(provider, &messages, sha.as_deref())?";
        let stmt = format!("    {call};\n");
        let without = body.replacen(&stmt, "", 1);
        let ahead = |line: &str| body.replacen(&stmt, &format!("    {line}\n{stmt}"), 1);
        let check = &head_checked_before_every_arm;
        let decoy = "let _ = \"gitlab::merge_mr( bitbucket::merge_pr( gh_pr_merge( merge_head_refusal(a) detect_non_github( merge_head_refusal(provider, &messages, sha.as_deref())?;\"";
        for (what, mutant, clause) in [
            (
                "a refusal after the arms",
                appended(label, &without, call),
                "before every arm",
            ),
            (
                "a refusal without the head",
                body.replacen(call, "merge_head_refusal(provider, &messages, None)?", 1),
                "one refusal",
            ),
            (
                "a refusal inside a block",
                body.replacen(&stmt, &format!("    if true {{\n    {call};\n    }}\n"), 1),
                "top level",
            ),
            (
                "a second refusal",
                appended(label, &body, "merge_head_refusal(a)"),
                "one refusal",
            ),
            (
                "a suffixed second refusal",
                appended(label, &body, "x.merge_head_refusal(a)"),
                "one refusal",
            ),
            (
                "a method refusal",
                body.replacen(call, &format!("x.{call}"), 1),
                "one refusal",
            ),
            (
                "a longer-named refusal",
                body.replacen(call, &format!("x{call}"), 1),
                "one refusal",
            ),
            (
                "a refusal without `?`",
                body.replacen(
                    &stmt,
                    "    merge_head_refusal(provider, &messages, sha.as_deref());\n",
                    1,
                ),
                "one refusal",
            ),
            (
                "an awaited refusal",
                body.replacen(
                    &stmt,
                    "    merge_head_refusal(provider, &messages, sha.as_deref()).await;\n",
                    1,
                ),
                "one refusal",
            ),
            (
                "a tail refusal",
                format!("{without};\n    {call}"),
                "one refusal",
            ),
            (
                "a wrapped refusal",
                body.replacen(&stmt, &format!("    drop({call});\n"), 1),
                "one refusal",
            ),
            (
                "a let-else refusal",
                body.replacen(
                    &stmt,
                    &format!("    let () = {call} else {{ unreachable!() }};\n"),
                    1,
                ),
                "one refusal",
            ),
            (
                "a literal refusal",
                appended(
                    label,
                    &body.replacen("merge_head_refusal(", "other(", 1),
                    decoy,
                ),
                "one refusal",
            ),
            (
                "a refusal ahead of the detection",
                without.replacen(
                    "    let provider = ",
                    &format!("{stmt}    let provider = "),
                    1,
                ),
                "after detect",
            ),
            (
                "a GitHub merge ahead of the refusal",
                ahead("x.gh_pr_merge(a);"),
                "before every arm",
            ),
            (
                "a GitLab merge ahead of the refusal",
                ahead("crate::forge::gitlab::merge_mr(a);"),
                "before every arm",
            ),
            (
                "a Bitbucket merge ahead of the refusal",
                ahead("bitbucket::merge_pr(a);"),
                "before every arm",
            ),
            (
                "a longer-named GitLab merge ahead of the refusal",
                ahead("xgitlab::merge_mr(a);"),
                "before every arm",
            ),
            (
                "a longer-named Bitbucket merge ahead of the refusal",
                ahead("xbitbucket::merge_pr(a);"),
                "before every arm",
            ),
        ] {
            flips(check, &scan, &mutant, what, clause);
        }
        // Markers spelled in a string literal ahead of the refusal reorder and count nothing.
        holds(
            check,
            &scan,
            &ahead(&format!("{decoy};")),
            "a literal arm ahead",
        );
    }

    /// Ok when the one `_` arm is exactly the GitHub page read's `?`, and no spelling of a GitHub
    /// list read is followed by a `false` before the next arm's body (or the fn's end), so that
    /// arm's pattern is still read; else the first unmet clause.
    /// A `github::list_prs_page` call read by token shape panics on its chain read (none today),
    /// failing closed.
    fn github_arm_reads_capped(s: &Scan) -> Result<(), String> {
        // Every `_` arm counts, a guarded one too (`pat()` leaves the guard out).
        // The one `_` arm has no guard: its text runs straight from `_` into `=>`.
        let wild = s
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat().as_deref() == Some("_"));
        let Some(arm) = wild
            .first()
            .filter(|a| wild.len() == 1 && a.text().starts_with("_ =>"))
        else {
            return Err("one `_` arm".into());
        };
        let reads = s
            .nodes()
            .kind(Kind::Call)
            .within(&arm)
            .filter(|c| c.path().ends_with("github::list_prs_page"));
        let page = reads.first().filter(|c| {
            reads.len() == 1
                && c.path() == "github::list_prs_page"
                && c.args_are(&["&repo_path", "&state", "limit", "lens", "filter"])
                && c.chain_names() == ["await", "?"]
        });
        let Some(page) = page else {
            return Err("github arm".into());
        };
        let whole = page
            .chain()
            .get(1)
            .is_some_and(|q| arm.body().is_some_and(|b| b.at() == q.at()));
        if !whole {
            return Err("arm is the read".into());
        }
        let falses = s.idents("false");
        let capped = s.idents("github::list_prs").iter().all(|read| {
            let limit = s
                .nodes()
                .kind(Kind::Arm)
                .iter()
                .find(|a| a.at().start > read.start)
                .and_then(|a| a.body())
                .map_or(s.text().len(), |b| b.at().start);
            !falses
                .iter()
                .any(|f| f.start >= read.start && f.end <= limit)
        });
        if !capped {
            return Err("no literal false".into());
        }
        Ok(())
    }

    /// The GitHub arm takes its cap flag from the read, never a literal `false`.
    #[test]
    fn forge_pr_list_page_reports_github_capped() {
        let scan = Scan::of_fn("forge/mod.rs", include_str!("mod.rs"), "forge_pr_list_page");
        if let Err(clause) = github_arm_reads_capped(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let arm = "_ => github::list_prs_page(&repo_path, &state, limit, lens, filter).await?,";
        let read = "github::list_prs_page(&repo_path, &state, limit, lens, filter)";
        let check = &github_arm_reads_capped;
        let old = "_ => (github::list_prs(&repo_path, &state, limit, lens, filter).await?, false),";
        // A list read named in a pattern ahead of the match, a `false` in that pattern.
        let lead = "    let (rows, capped) = ";
        let pattern = format!("    if let github::list_prs_x(false) = y {{}}\n{lead}");
        for (what, mutant, clause) in [
            (
                "the old list read",
                body.replacen(arm, old, 1),
                "github arm",
            ),
            (
                "the page's flag dropped",
                body.replacen(
                    arm,
                    &format!("_ => {read}.await.map(|(rows, _)| (rows, false))?,"),
                    1,
                ),
                "github arm",
            ),
            (
                "a second `_` arm",
                appended(label, &body, "match 0 { _ => 0 }"),
                "one `_` arm",
            ),
            (
                "swapped arguments",
                body.replacen(
                    "limit, lens, filter).await?",
                    "limit, filter, lens).await?",
                    1,
                ),
                "github arm",
            ),
            (
                "a longer-named read",
                body.replacen("_ => github::", "_ => xgithub::", 1),
                "github arm",
            ),
            (
                "a crate-qualified read",
                body.replacen("_ => github::", "_ => crate::github::", 1),
                "github arm",
            ),
            (
                "a guarded `_` arm",
                body.replacen("_ => github::", "_ if true => github::", 1),
                "one `_` arm",
            ),
            (
                "a second, guarded `_` arm ahead",
                body.replacen(
                    "_ => github::",
                    "_ if limit == Some(0) => (Vec::new(), false),\n        _ => github::",
                    1,
                ),
                "one `_` arm",
            ),
            (
                "a longer-named second read in the arm",
                body.replacen(
                    arm,
                    &format!("_ => {{ let r = {read}.await?; xgithub::list_prs_page(a); r }}"),
                    1,
                ),
                "github arm",
            ),
            (
                "a literal read",
                appended(
                    label,
                    &body.replacen("_ => github::list_prs_page(", "_ => github::other(", 1),
                    &format!("let _ = \"{arm}\""),
                ),
                "github arm",
            ),
            (
                "a second read in the arm",
                body.replacen(
                    arm,
                    &format!("_ => {{ let r = {read}.await?; github::list_prs_page(a); r }}"),
                    1,
                ),
                "github arm",
            ),
            (
                "a read wrapped in a block",
                body.replacen(arm, &format!("_ => {{ {read}.await? }}"), 1),
                "arm is the read",
            ),
            (
                "a later list read with a literal false",
                appended(label, &body, "let _ = github::list_prs(a, false)"),
                "no literal false",
            ),
            (
                "a `false` named in a type after a list read",
                appended(label, &body, "let _ = github::list_prs::<is_false>(a)"),
                "no literal false",
            ),
            (
                "a list read named in a pattern",
                body.replacen(lead, &pattern, 1),
                "no literal false",
            ),
            (
                "a `false` in the next arm's pattern",
                appended(
                    label,
                    &body,
                    "match x { y if github::list_prs_x => 0, false => 1 }",
                ),
                "no literal false",
            ),
        ] {
            flips(check, &scan, &mutant, what, clause);
        }
        // Both markers spelled in a string literal read nothing.
        let decoy = appended(
            label,
            &body,
            "let _ = \"_ => github::list_prs_page(a) github::list_prs(b, false)\"",
        );
        holds(check, &scan, &decoy, "a literal list read");
        // A page read outside the `_` arm is no read of that arm.
        let outside = appended(label, &body, "let _ = github::list_prs_page(a)");
        holds(check, &scan, &outside, "a page read outside the arm");
    }

    #[test]
    fn auto_merge_command_keeps_each_message_in_its_own_slot() {
        let scan = Scan::of_fn(
            "forge/mod.rs",
            include_str!("mod.rs"),
            "forge_gl_mr_auto_merge",
        );
        let slots = |s: &Scan| -> Result<(), String> {
            // The arm receives the struct itself, not an empty or partial copy.
            // The call is the GitLab gate's own last argument.
            // A `gl_only!` whose input is not read as expressions panics on its `args()` read
            // (none today), failing closed.
            let runs = s.reach("auto_merge_mr");
            let handed = runs.first().is_some_and(|c| {
                let n = c.args().len();
                runs.len() == 1
                    && c.is_named("gitlab::auto_merge_mr")
                    && s.macros("gl_only")
                        .iter()
                        .any(|m| m.last_arg().is_some_and(|a| a.at() == c.at()))
                    && n.checked_sub(2)
                        .and_then(|i| c.arg(i))
                        .is_some_and(|a| a.is("sha.as_deref()"))
                    && c.last_arg().is_some_and(|a| a.is("&messages"))
            });
            if !handed {
                return Err("handed over".into());
            }
            let built = s
                .nodes()
                .kind(Kind::Struct)
                .filter(|m| m.path().ends_with("MergeMessages"));
            let own = built.first().is_some_and(|m| {
                built.len() == 1
                    && m.is_named("MergeMessages")
                    && m.fields().len() == 2
                    && m.field("squash").is_some_and(|v| v.is("squash_message"))
                    && m.field("merge").is_some_and(|v| v.is("merge_message"))
            });
            if !own {
                return Err("own slots".into());
            }
            Ok(())
        };
        if let Err(clause) = slots(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let run = scan
            .reach("auto_merge_mr")
            .first()
            .unwrap_or_else(|| panic!("{label}: no auto-merge call"));
        let splice = |node: Option<Node<'_>>, to: &str| {
            let at = node
                .unwrap_or_else(|| panic!("{label}: no argument to splice"))
                .at();
            spliced(&body, at.start..at.end, to)
        };
        let last = run.last_arg();
        let sha = run.args().len().checked_sub(2).and_then(|i| run.arg(i));
        let am = "gitlab::auto_merge_mr(";
        let tail = "&messages\n        )\n";
        let merge = "        merge: merge_message,\n";
        for (what, mutant, clause) in [
            (
                "swapped slots",
                body.replacen(
                    "squash: squash_message,\n        merge: merge_message,",
                    "squash: merge_message,\n        merge: squash_message,",
                    1,
                ),
                "own slots",
            ),
            (
                "an empty copy",
                splice(last, "&MergeMessages::default()"),
                "handed over",
            ),
            (
                "a partial copy",
                splice(
                    last,
                    "&MergeMessages { squash: messages.squash, merge: None }",
                ),
                "handed over",
            ),
            ("an unpinned head", splice(sha, "None"), "handed over"),
            (
                "a second literal",
                appended(
                    label,
                    &body,
                    "let _ = MergeMessages { squash: None, merge: None }",
                ),
                "own slots",
            ),
            (
                "a second auto-merge call",
                appended(label, &body, "gitlab::auto_merge_mr(a)"),
                "handed over",
            ),
            (
                "a suffixed second auto-merge call",
                appended(label, &body, "x.auto_merge_mr(a)"),
                "handed over",
            ),
            (
                "a method auto-merge",
                body.replacen(am, "gitlab.auto_merge_mr(", 1),
                "handed over",
            ),
            (
                "another forge's auto-merge",
                body.replacen(am, "github::auto_merge_mr(", 1),
                "handed over",
            ),
            (
                "an auto-merge outside the GitLab gate",
                body.replacen("gl_only!(", "bb_only!(", 1),
                "handed over",
            ),
            (
                "an empty squash slot",
                body.replacen("squash: squash_message,", "squash: None,", 1),
                "own slots",
            ),
            (
                "an empty merge slot",
                body.replacen("merge: merge_message,", "merge: None,", 1),
                "own slots",
            ),
            (
                "a third slot",
                body.replacen(merge, &format!("{merge}        extra: None,\n"), 1),
                "own slots",
            ),
            (
                "a longer-named literal",
                body.replacen("MergeMessages {", "XMergeMessages {", 1),
                "own slots",
            ),
            (
                "a second longer-named literal",
                appended(
                    label,
                    &body,
                    "let _ = XMergeMessages { squash: None, merge: None }",
                ),
                "own slots",
            ),
            (
                "a literal hand-off",
                appended(
                    label,
                    &body.replacen(am, "gitlab::other(", 1),
                    "let _ = \"gitlab::auto_merge_mr(&repo_path, number, &strategy, delete_branch, sha.as_deref(), &messages)\"",
                ),
                "handed over",
            ),
            (
                "literal slots",
                appended(
                    label,
                    &body.replacen("MergeMessages {", "Other {", 1),
                    "let _ = \"MergeMessages { squash: squash_message, merge: merge_message }\"",
                ),
                "own slots",
            ),
            (
                "a hand-off chained inside the gate",
                body.replacen(tail, "&messages\n        ).map(f)\n", 1),
                "handed over",
            ),
            (
                "a hand-off wrapped inside the gate",
                body.replacen(am, &format!("wrap({am}"), 1)
                    .replacen(tail, "&messages\n        ))\n", 1),
                "handed over",
            ),
        ] {
            flips(&slots, &scan, &mutant, what, clause);
        }
        // Another struct literal is no slot copy.
        let other = appended(label, &body, "let _ = Other { a: 1 }");
        holds(&slots, &scan, &other, "another struct literal");
        // The struct and the hand-off spelled in a string literal count for nothing.
        let decoy = appended(
            label,
            &body,
            "let _ = \"MergeMessages { squash: None } gitlab::auto_merge_mr(&messages)\"",
        );
        holds(&slots, &scan, &decoy, "a literal hand-off");
    }

    #[test]
    fn merge_message_defaults_wire_shape_is_camel_case() {
        let one = MergeMessageDefaults {
            commits: vec![MergeMessageCommit {
                kind: MergeCommitKind::Squash,
                message: Some(mm("t", "b")),
                exact: true,
            }],
            reason: None,
            head_sha: Some("c3bcab13".into()),
        };
        assert_eq!(
            serde_json::to_value(&one).unwrap(),
            serde_json::json!({"commits":[{"kind":"squash","message":{"title":"t","body":"b"},"exact":true}],"reason":null,"headSha":"c3bcab13"})
        );
        let none = MergeMessageDefaults {
            commits: Vec::new(),
            reason: Some(NoMergeMessageReason::GitlabFastForward),
            head_sha: None,
        };
        let text = serde_json::to_string(&none).unwrap();
        assert_eq!(
            text,
            r#"{"commits":[],"reason":"gitlabFastForward","headSha":null}"#
        );
        let one_text = serde_json::to_string(&one).unwrap();
        let ff = serde_json::to_string(&NoMergeMessageReason::FastForward).unwrap();
        assert_eq!(ff, r#""fastForward""#);
        assert!(!one_text.contains("head_sha") && !text.contains("head_sha"));
        for snake in ["gitlab_fast_forward", "fast_forward"] {
            assert!(!text.contains(snake) && !ff.contains(snake));
        }
        let merge = serde_json::to_string(&MergeCommitKind::Merge).unwrap();
        assert_eq!(merge, r#""merge""#);
        let parsed: MergeMessage = serde_json::from_str(r#"{"title":"t","body":""}"#).unwrap();
        assert_eq!(parsed, mm("t", ""));
    }

    fn refused_input(name: &str, color: &str) -> String {
        match label_create_input(name, color, None) {
            Err(AppError::InvalidArgument(message)) => message,
            Err(e) => panic!("another kind: {e}"),
            Ok(input) => panic!("accepted {input:?}"),
        }
    }

    #[test]
    fn label_create_input_trims_and_checks_before_any_spawn() {
        assert_eq!(
            label_create_input("  bug  ", "D73a4A", Some("  ")).unwrap(),
            ("bug".to_string(), "D73a4A".to_string(), None)
        );
        let name = "@team \"q\" \\ no-break \u{1F41B}";
        let text = "@team \"q\" \\ line\nbreak \u{1F41B}";
        assert_eq!(
            label_create_input(name, "d73a4a", Some(&format!(" {text} "))).unwrap(),
            (
                name.to_string(),
                "d73a4a".to_string(),
                Some(text.to_string())
            ),
            "a description may hold a line break"
        );
        let unsplittable =
            "a label name can't contain a comma, a line break or other control characters";
        for name in [
            "a,b",
            "bug,",
            "line\nbreak",
            "line\r\nbreak",
            "cr\ronly",
            "tab\there",
            "nul\0x",
            "del\u{7f}x",
            "c1\u{85}x",
            "ls\u{2028}x",
            "ps\u{2029}x",
        ] {
            assert_eq!(refused_input(name, "d73a4a"), unsplittable, "{name:?}");
        }
        for description in [None, Some(""), Some(" \t ")] {
            assert_eq!(
                label_create_input("bug", "D73A4A", description).unwrap().2,
                None
            );
        }
        for name in ["", "   ", "\n\t"] {
            assert_eq!(refused_input(name, "d73a4a"), "a label name is required");
        }
        let bad_color = "a label color must be six hex digits, like d73a4a, without a leading #";
        // The last has six characters, one of them a non-ASCII digit.
        for color in ["#d73a4a", "d73a4", "d73a4a0", "gggggg", "", "d73a4\u{0663}"] {
            assert_eq!(refused_input("bug", color), bad_color, "{color:?}");
        }
    }

    /// The command checks its inputs before any other call, the provider detection
    /// included: `detect_non_github` reads a failed repository read as GitHub, so only the
    /// source order shows a detection moved above the check.
    #[test]
    fn forge_create_label_checks_its_inputs_before_any_other_call() {
        fn checks_first(scan: &Scan) -> Result<(), String> {
            let checks = scan.calls("label_create_input");
            let Some(check) = checks.first().filter(|_| checks.len() == 1) else {
                return Err("not one `label_create_input` call".into());
            };
            let start = check.at().start;
            match scan.reach("").iter().find(|c| c.at().start < start) {
                Some(early) => Err(format!("`{}` precedes the input check", early.name())),
                None => Ok(()),
            }
        }
        let scan = Scan::of_fn("forge/mod.rs", include_str!("mod.rs"), "forge_create_label");
        assert_eq!(checks_first(&scan), Ok(()));
        let body = open_text(&scan);
        let check = "    let (name, color, description) = label_create_input(&name, &color, description.as_deref())?;\n";
        let detected = body.replacen(
            &format!("{check}    match detect_non_github(&repo_path).await {{"),
            &format!(
                "    let detected = detect_non_github(&repo_path).await;\n{check}    match detected {{"
            ),
            1,
        );
        flips(
            &checks_first,
            &scan,
            &detected,
            "detection moved above the check",
            "`detect_non_github` precedes the input check",
        );
        let unchecked = body.replacen(check, "", 1);
        flips(
            &checks_first,
            &scan,
            &unchecked,
            "no input check",
            "not one `label_create_input` call",
        );
    }

    #[tokio::test]
    async fn forge_create_label_refuses_a_bad_name_without_reading_the_repository() {
        // A folder that doesn't exist, so a create that got past the check would fail with
        // another error; the order itself is pinned by the source scan above.
        let missing = std::env::temp_dir().join(format!(
            "gd-label-create-order-{}-missing",
            std::process::id()
        ));
        assert!(!missing.exists());
        let result = forge_create_label(
            missing.to_string_lossy().into_owned(),
            "a,b".to_string(),
            "d73a4a".to_string(),
            None,
            None,
        )
        .await;
        match result {
            Err(AppError::InvalidArgument(message)) => assert_eq!(
                message,
                "a label name can't contain a comma, a line break or other control characters"
            ),
            Err(e) => panic!("not the name refusal: {e}"),
            Ok(label) => panic!("created {:?}", label.name),
        }
    }
}
