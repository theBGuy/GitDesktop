//! The Settings → About screen's diagnostics: OS/app info and the status of the
//! external command-line tools several features shell out to (git, gh, glab, and
//! the Claude/Codex agent CLIs). Reuses agent.rs's binary resolver + capture so
//! detection behaves identically to the AI-provider setup (PATH + login-shell
//! fallback, Windows `.cmd` shims, …).

use std::path::Path;

use serde::Serialize;

use crate::agent::{exit_code_auth, resolve_named, run_capture, AuthStatus, DETECT_TIMEOUT};
use crate::error::{AppError, AppResult};
use crate::forge::futures_join_all;
use crate::forge::glab::{
    account_authorities, account_hostname, is_addressable_host, run_glab_raw,
};
use crate::forge::session::{
    classify_glab_failure, classify_glab_failure_for_host, gh_cli_auth_status, worst_host_auth,
    GlabFailure,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    /// OS family name, e.g. "Windows", "Mac OS", "Ubuntu".
    os: String,
    /// OS version string, or "Unknown" when it can't be determined.
    os_version: String,
    /// The build's target architecture, e.g. "x86_64", "aarch64".
    arch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    /// Stable id the frontend maps to a label + install link ("git", "gh", …).
    id: String,
    found: bool,
    path: Option<String>,
    /// First line of `--version`, or null if it didn't report one.
    version: Option<String>,
    /// Login state for tools that have one (git is always `Unknown` = N/A).
    authed: AuthStatus,
    /// Why GitDesktop will not run this binary, as the sentence a run would be refused
    /// with. `None` when it is supported, is neither opencode nor Antigravity, or the
    /// `--version` check could not run. Off Windows the Antigravity row always carries its
    /// platform sentence, found or not.
    unsupported: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemHealth {
    system: SystemInfo,
    tools: Vec<ToolStatus>,
}

fn system_info() -> SystemInfo {
    let info = os_info::get();
    SystemInfo {
        os: info.os_type().to_string(),
        os_version: info.version().to_string(),
        arch: std::env::consts::ARCH.to_string(),
    }
}

/// The "we know nothing about this tool" status: it isn't installed, or its
/// probe didn't complete.
fn undetected(id: &str) -> ToolStatus {
    ToolStatus {
        id: id.to_string(),
        found: false,
        path: None,
        version: None,
        authed: AuthStatus::Unknown,
        unsupported: None,
    }
}

/// How one tool's sign-in state is read.
#[derive(Clone, Copy)]
enum AuthProbe {
    /// No login concept, or no non-interactive status command.
    None,
    /// A local status command whose exit code is the whole verdict.
    ExitCode(&'static [&'static str]),
    /// gh's per-account `--json` report, which tells an outage from a rejected token.
    Gh,
    /// `glab auth status` per configured host, each classified as session health's is.
    Glab,
}

/// One host's `glab auth status` verdict. The command validates online, so its
/// failure text decides between a rejected credential and an outage; a probe that
/// timed out is an outage too. The classifier's precedence assumes ONE host's
/// output; the one multi-host report it reads is the bare probe's, whose limit
/// [`glab_cli_auth`] documents. `host` is the probe's `--hostname` pin: its
/// mentions are masked so a host label can't supply classifier words or digits.
fn glab_auth(result: AppResult<(i32, String)>, host: Option<&str>) -> AuthStatus {
    match result {
        Ok((0, _)) => AuthStatus::Authed,
        Ok((_, output)) => {
            let lower = output.to_lowercase();
            let failure = match host {
                Some(host) => classify_glab_failure_for_host(&lower, host),
                None => classify_glab_failure(&lower),
            };
            match failure {
                GlabFailure::Offline | GlabFailure::RateLimited => AuthStatus::Unreachable,
                GlabFailure::NotConnected | GlabFailure::Broken => AuthStatus::NotAuthed,
            }
        }
        Err(AppError::Timeout(_)) => AuthStatus::Unreachable,
        Err(_) => AuthStatus::Unknown,
    }
}

/// The glab sign-in probes that cover every account: `--hostname` for each host
/// that flag can address, plus ONE bare probe (the `bool`) when a listed host or
/// glab's own routing target can't be addressed by name (a non-default port, which
/// `--hostname` refuses), or when nothing else would run. `hosts` must carry
/// authorities with their ports: the bare probe follows glab's native routing, so
/// a ported login is checked at its real authority with its own token, never as
/// its bare host.
fn glab_probe_plan(hosts: Vec<String>, target: &str) -> (Vec<String>, bool) {
    let listed = hosts.len();
    let pinned: Vec<String> = hosts
        .into_iter()
        .filter(|h| is_addressable_host(h))
        .collect();
    let bare = pinned.is_empty() || pinned.len() < listed || !is_addressable_host(target);
    (pinned, bare)
}

/// glab's sign-in across its accounts, probed concurrently (the load waits on the
/// slowest host, not their sum) and reduced by [`worst_host_auth`], as gh's row is.
/// The bare probe reads glab's combined multi-host report with single-host
/// precedence, so another host's connectivity wording in it can outrank a
/// bare-covered host's rejection: a limit inherited from that report, narrowed by
/// the pinned probes (whose rejections outrank it) and fixable by splitting the
/// report per host. Deliberately not `gitlab_accounts_health`: its expiry reads and
/// anti-flap re-probe sleep don't belong in this load.
async fn glab_cli_auth(binary: &Path) -> AuthStatus {
    let (pinned, bare) = glab_probe_plan(account_authorities().await, &account_hostname().await);
    // run_glab_raw strips the environment's token for every host that isn't its
    // own target, so a pinned probe never sends one host's token to another.
    let probes = pinned.iter().map(|host| async move {
        let args = ["auth", "status", "--hostname", host.as_str()];
        let out = run_glab_raw(None, &args, DETECT_TIMEOUT).await;
        glab_auth(
            out.map(|o| (o.code, format!("{}\n{}", o.stdout_lossy(), o.stderr))),
            Some(host.as_str()),
        )
    });
    // run_capture_parts already applies sanitize_child_env; only token stripping is
    // exempt here. Bare `glab auth status` follows glab's own precedence to the
    // token's target, so this probe cannot address a foreign host. It classifies
    // unhosted: its report spans every host, so no one host's mentions are masked.
    let bare_probe = async {
        if bare {
            Some(glab_auth(
                run_capture(binary, &["auth", "status"], DETECT_TIMEOUT).await,
                None,
            ))
        } else {
            None
        }
    };
    let (pinned_readings, bare_reading) = tokio::join!(futures_join_all(probes), bare_probe);
    worst_host_auth(pinned_readings.into_iter().chain(bare_reading))
}

/// Detect one CLI: resolve it, read `--version`, and (when it has a login) its
/// auth state.
async fn detect(id: &str, names: &[&str], auth: AuthProbe) -> ToolStatus {
    // Off Windows the Antigravity row reports its platform refusal whether or not a binary
    // resolves, so it is answered before any lookup.
    if id == "antigravity" {
        if let Some(refusal) = crate::agy::platform_refusal(cfg!(windows)) {
            return ToolStatus {
                unsupported: Some(refusal.to_string()),
                ..undetected(id)
            };
        }
    }
    let Some(binary) = resolve_named(names, None).await else {
        return undetected(id);
    };

    // For opencode's row the version and the refusal a run would meet are one
    // `--version` observation.
    let (printed, unsupported) = if id == "opencode" {
        let detection = Box::pin(crate::agent::opencode_detection(&binary)).await;
        (detection.printed, detection.unsupported)
    } else if id == "antigravity" {
        let detection = Box::pin(crate::agy::agy_detection(&binary)).await;
        (detection.printed, detection.unsupported)
    } else {
        let printed = run_capture(&binary, &["--version"], DETECT_TIMEOUT)
            .await
            .ok()
            .filter(|(code, _)| *code == 0)
            .map(|(_, out)| out);
        (printed, None)
    };
    let version = printed
        // `--version` is often multi-line (gh prints a release-notes URL); the
        // first line is the version we want.
        .and_then(|out| out.lines().next().map(|l| l.trim().to_string()))
        .filter(|s| !s.is_empty());

    let authed = match auth {
        AuthProbe::None => AuthStatus::Unknown,
        AuthProbe::ExitCode(args) => {
            exit_code_auth(run_capture(&binary, args, DETECT_TIMEOUT).await)
        }
        AuthProbe::Gh => gh_cli_auth_status().await,
        AuthProbe::Glab => glab_cli_auth(&binary).await,
    };

    ToolStatus {
        id: id.to_string(),
        found: true,
        path: Some(binary.to_string_lossy().into_owned()),
        version,
        authed,
        unsupported,
    }
}

/// One tool detection: id, candidate binary names, and how its sign-in is read.
type Probe = (&'static str, &'static [&'static str], AuthProbe);

/// Every CLI the About screen reports on, in the order it displays them. Copilot
/// has no non-interactive auth-status command (it authenticates via the OS
/// credential store / a token env var), so its login state stays Unknown; Antigravity
/// keeps its sign-in in the OS keyring with no status command wired, so its stays Unknown too.
static PROBES: [Probe; 8] = [
    ("git", &["git"], AuthProbe::None),
    ("gh", &["gh"], AuthProbe::Gh),
    ("glab", &["glab"], AuthProbe::Glab),
    (
        "claude",
        &["claude"],
        AuthProbe::ExitCode(&["auth", "status"]),
    ),
    (
        "codex",
        &["codex"],
        AuthProbe::ExitCode(&["login", "status"]),
    ),
    ("copilot", &["copilot"], AuthProbe::None),
    ("opencode", &["opencode"], AuthProbe::None),
    ("antigravity", &["agy"], AuthProbe::None),
];

/// OS/app info + the status of every external CLI, for Settings → About. The
/// per-tool detections (each spawns subprocesses) run concurrently. `fresh` (About's
/// Re-check) forgets the remembered login-shell misses, the short-lived CLI and
/// container-runtime lookups, and what GitDesktop remembered about each opencode binary,
/// before any detection starts.
#[tauri::command]
pub async fn system_health(fresh: Option<bool>) -> AppResult<SystemHealth> {
    if fresh == Some(true) {
        crate::agent::forget_cli_lookups();
    }
    // Each detection runs as its own task to keep this command's future tiny:
    // the invoke handler CONSTRUCTS a command future on the WebView2 UI-thread
    // stack before tauri's runtime polls it on a worker, and the seven detect
    // futures inlined here overflowed that stack in release builds (~721 KB
    // handler frame, v0.12.1 crash dump; the same future was 123,000 B in
    // debug and fit — why dev never crashed).
    let handles: Vec<_> = PROBES
        .iter()
        .map(|&(id, names, auth)| {
            let handle = tauri::async_runtime::spawn(detect(id, names, auth));
            (id, handle)
        })
        // collect() drives every spawn before the first await below; awaiting
        // inside one loop would serialize the probes, each up to three timed
        // subprocess legs (resolve, version, sign-in).
        .collect();

    let mut tools = Vec::with_capacity(handles.len());
    for (id, handle) in handles {
        // A panicked or cancelled probe degrades to that one tool being unknown;
        // an advisory panel must not go blank over it.
        tools.push(handle.await.unwrap_or_else(|_| undetected(id)));
    }

    Ok(SystemHealth {
        system: system_info(),
        tools,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::spliced;

    /// Guards the fix in `system_health`: the command future is constructed on
    /// the WebView2 UI-thread stack (see the comment there), so it must stay
    /// small. Pre-fix, the inline 7-way join measured 123,000 bytes in this
    /// (debug) profile and ~721 KB in the release handler frame. Building the
    /// future is enough to measure it; it is never polled here.
    #[test]
    fn system_health_future_stays_small() {
        let fut = system_health(None);
        let size = std::mem::size_of_val(&fut);
        assert!(
            size < 16 * 1024,
            "system_health() future is {size} bytes (debug layout); keep per-tool detections spawned so it stays under 16 KiB"
        );
    }

    #[test]
    fn antigravity_is_probed_by_its_binary_name() {
        let (index, &(_, names, auth)) = PROBES
            .iter()
            .enumerate()
            .find(|(_, (id, _, _))| *id == "antigravity")
            .expect("an antigravity row");
        assert_eq!(names, ["agy"]);
        assert!(matches!(auth, AuthProbe::None));
        assert_eq!(index, PROBES.len() - 1, "the antigravity row is the last");
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn antigravity_row_reports_the_platform_refusal_without_a_binary() {
        let status = detect("antigravity", &["gd-agy-missing-binary"], AuthProbe::None).await;
        assert!(!status.found);
        assert_eq!(
            status.unsupported.as_deref(),
            Some(crate::agy::AGY_WINDOWS_ONLY)
        );
    }

    const AGY_ID_COND: &str = "id == \"antigravity\"";

    fn agy_detect_arm(scan: &crate::source_scan::Scan) -> Result<(), String> {
        use crate::source_scan::{first_failing, Kind};
        let calls = scan.calls("agy_detection");
        let in_arm = scan.nodes().kind(Kind::If).iter().any(|i| {
            i.cond().is_some_and(|c| c.is(AGY_ID_COND))
                && i.body().is_some_and(|then| calls.within(&then).len() == 1)
        });
        first_failing(&[(
            calls.len() == 1 && in_arm,
            "the Antigravity arm reads its row through one `agy_detection` call",
        )])
    }

    #[test]
    fn antigravity_row_reads_one_agy_detection() {
        use crate::source_scan::{flips, open_text, respell_first_callee, Kind, Scan};
        let scan = Scan::of_fn("health.rs", include_str!("health.rs"), "detect");
        assert_eq!(agy_detect_arm(&scan), Ok(()));
        let clause = "the Antigravity arm reads its row through one `agy_detection` call";
        let open = open_text(&scan);
        let respelled =
            respell_first_callee(scan.label(), &open, "agy_detection", "opencode_detection");
        flips(
            &agy_detect_arm,
            &scan,
            &respelled,
            "callee respelled",
            clause,
        );
        let swapped = crate::agent::tests::then_else_swapped(&scan, &open, AGY_ID_COND);
        flips(
            &agy_detect_arm,
            &scan,
            &swapped,
            "then and else swapped",
            clause,
        );
        let call = scan.calls("agy_detection").expect_one();
        let arm_cond = scan
            .nodes()
            .kind(Kind::If)
            .iter()
            .filter(|i| i.at().start <= call.at().start && call.at().end <= i.at().end)
            .filter_map(|i| i.cond())
            .find(|c| c.is(AGY_ID_COND))
            .expect("the arm's condition")
            .at();
        flips(
            &agy_detect_arm,
            &scan,
            &spliced(&open, arm_cond, "id == \"codex\""),
            "arm condition respelled",
            clause,
        );
    }

    /// Breaches of Re-check's wiring in `src` (this file's text): `system_health`'s body,
    /// found by its header at a line start, comment lines dropped and whitespace removed,
    /// must forget the CLI lookups on `fresh` before its first spawn.
    fn recheck_clear_violations(src: &str) -> Vec<String> {
        let src = src.replace("\r\n", "\n");
        let Some(start) = src.find("\npub async fn system_health(") else {
            return vec!["no system_health at a line start".into()];
        };
        let Some(close) = src[start..].find("\n}\n") else {
            return vec!["system_health has no closing line".into()];
        };
        let body: String = src[start..start + close]
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .flat_map(|l| l.split_whitespace())
            .collect();
        let clear = "iffresh==Some(true){crate::agent::forget_cli_lookups();}";
        match (body.find(clear), body.find("spawn(")) {
            (Some(c), Some(s)) if c < s => Vec::new(),
            (Some(_), Some(_)) => vec!["the clear comes after the first spawn".into()],
            (None, _) => vec!["no clear on fresh".into()],
            (_, None) => vec!["no spawn".into()],
        }
    }

    /// Each control mutates the real text in memory and must add exactly the violation
    /// it names.
    #[test]
    fn the_recheck_clears_the_misses_before_the_first_spawn() {
        let src = include_str!("health.rs").replace("\r\n", "\n");
        assert_eq!(recheck_clear_violations(&src), Vec::<String>::new());
        let arm =
            "    if fresh == Some(true) {\n        crate::agent::forget_cli_lookups();\n    }\n";
        assert!(src.contains(arm), "the clear's lines moved");
        let removed = src.replacen(arm, "", 1);
        let collect = "        .collect();\n";
        let fn_at = removed
            .find("\npub async fn system_health(")
            .expect("the fn");
        let at = fn_at + removed[fn_at..].find(collect).expect("the collect") + collect.len();
        let moved = spliced(&removed, at..at, arm);
        for (text, mark) in [
            (&removed, "no clear on fresh"),
            (&moved, "the clear comes after the first spawn"),
        ] {
            assert_eq!(
                recheck_clear_violations(text),
                [mark],
                "the `{mark}` control"
            );
        }
        // The header renamed, the closing line gone, every spawn in the body respelled.
        let renamed = src.replace(
            "\npub async fn system_health(",
            "\npub async fn other_health(",
        );
        let start = src.find("\npub async fn system_health(").expect("the fn");
        let close = start + src[start..].find("\n}\n").expect("the close");
        let unclosed = format!(
            "{}{}",
            &src[..start],
            src[start..].replace("\n}\n", "\n} \n")
        );
        let unspawned = format!(
            "{}{}{}",
            &src[..start],
            src[start..close].replace("spawn(", "launch("),
            &src[close..]
        );
        for (text, mark) in [
            (&renamed, "no system_health at a line start"),
            (&unclosed, "system_health has no closing line"),
            (&unspawned, "no spawn"),
        ] {
            assert_ne!(text, &src, "the `{mark}` control must change the text");
            assert_eq!(
                recheck_clear_violations(text),
                [mark],
                "the `{mark}` control"
            );
        }
    }

    /// The About rows' wire shape: `unsupported` always ships, `null` when absent.
    #[test]
    fn tool_status_wire_shape_carries_unsupported() {
        let status = serde_json::to_value(undetected("opencode")).expect("ToolStatus serializes");
        let obj = status.as_object().expect("ToolStatus is a JSON object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["authed", "found", "id", "path", "unsupported", "version"]
        );
        assert_eq!(obj["unsupported"], serde_json::Value::Null);
    }

    #[test]
    fn glab_outage_reads_unreachable_never_signed_out() {
        for output in [
            "Get \"https://gitlab.com/api/v4/user\": dial tcp: lookup gitlab.com: no such host",
            "Post \"https://gitlab.com/oauth/token\": Bad Gateway",
            "context deadline exceeded",
            "429 Too Many Requests",
        ] {
            assert_eq!(
                glab_auth(Ok((1, output.to_string())), None),
                AuthStatus::Unreachable,
                "{output}"
            );
        }
        assert_eq!(
            glab_auth(Err(AppError::Timeout(20)), None),
            AuthStatus::Unreachable
        );
    }

    #[test]
    fn glab_rejected_or_missing_login_reads_signed_out() {
        for output in [
            "No token provided in configuration file",
            "gitlab.com: API call failed: 401 Unauthorized",
            // SYNTHETIC: a 429 host label cannot override a rejected-token verdict.
            "x gitlab-429.acme.com: 401 Unauthorized",
        ] {
            assert_eq!(
                glab_auth(Ok((1, output.to_string())), None),
                AuthStatus::NotAuthed,
                "{output}"
            );
        }
        assert_eq!(glab_auth(Ok((0, String::new())), None), AuthStatus::Authed);
        assert_eq!(
            glab_auth(Err(AppError::GlabNotFound), None),
            AuthStatus::Unknown
        );
    }

    #[test]
    fn glab_pinned_probe_masks_its_own_host_so_the_label_cannot_fake_an_outage() {
        // SYNTHETIC: invented host labels that spell classifier digits or words.
        for (host, output, pinned, unhosted) in [
            (
                "gitlab-429",
                "x gitlab-429: 401 Unauthorized",
                AuthStatus::NotAuthed,
                AuthStatus::Unreachable,
            ),
            (
                "gitlab-429:8443",
                "x gitlab-429:8443: 401 Unauthorized",
                AuthStatus::NotAuthed,
                AuthStatus::Unreachable,
            ),
            (
                "timeout",
                "x timeout: 401 Unauthorized",
                AuthStatus::NotAuthed,
                AuthStatus::Unreachable,
            ),
            // The host's own mention is masked; real throttle wording still reads.
            (
                "gitlab-429",
                "x gitlab-429: 429 Too Many Requests",
                AuthStatus::Unreachable,
                AuthStatus::Unreachable,
            ),
        ] {
            let read = |pin| glab_auth(Ok((1, output.to_string())), pin);
            assert_eq!(read(Some(host)), pinned, "{output} / {host}");
            assert_eq!(read(None), unhosted, "{output}");
        }
    }

    #[test]
    fn glab_ported_login_rides_the_bare_probe() {
        use crate::forge::glab::account_authorities_from;
        // Plans straight from the enumeration the probe really reads. `target` is
        // glab's routing target (`GITLAB_HOST`, else the config `host:`, else
        // gitlab.com), spelled out per case.
        let plan = |config: Option<&str>, env: Option<&str>, target: &str| {
            glab_probe_plan(account_authorities_from(config, env, Some("t")), target)
        };
        let signed_in = glab_auth(Ok((0, String::new())), None);
        let revoked = glab_auth(Ok((1, "401 Unauthorized".to_string())), None);

        // A ported saved key is never probed as its bare host: the bare probe covers
        // it whatever the default target is.
        let ported_key = "hosts:\n  gitlab.example:8443:\n    token: x\n";
        let (pinned, bare) = plan(Some(ported_key), None, "gitlab.com");
        assert!(!pinned.contains(&"gitlab.example".to_string()));
        assert!(bare);
        let ported_default =
            "host: gitlab.example:8443\nhosts:\n  gitlab.example:8443:\n    token: x\n";
        let (pinned, bare) = plan(Some(ported_default), None, "gitlab.example:8443");
        assert_eq!((pinned, bare), (Vec::<String>::new(), true));

        // Env-only login at a ported authority: the same shape.
        let (pinned, bare) = plan(
            None,
            Some("https://gitlab.example:8443"),
            "gitlab.example:8443",
        );
        assert!(pinned.is_empty());
        assert!(bare);

        // Mixed: the addressable host is probed by name and the ported one bare,
        // even when the default target is addressable; both readings reduce.
        let mixed = "hosts:\n  gitlab.com:\n  gitlab.example:8443:\n";
        let (pinned, bare) = plan(Some(mixed), None, "gitlab.com");
        assert_eq!(pinned, ["gitlab.com"]);
        assert!(bare);
        assert_eq!(worst_host_auth([revoked, signed_in]), AuthStatus::NotAuthed);
        assert_eq!(worst_host_auth([signed_in, signed_in]), AuthStatus::Authed);

        // Every account addressable: pinned probes only; none at all: bare only.
        let (pinned, bare) = plan(Some("hosts:\n  gitlab.com:\n"), None, "gitlab.com");
        assert_eq!(pinned, ["gitlab.com"]);
        assert!(!bare);
        assert_eq!(
            glab_probe_plan(account_authorities_from(None, None, None), "gitlab.com"),
            (Vec::new(), true)
        );
    }

    #[test]
    fn glab_rejected_host_outranks_an_unreachable_one() {
        let host = |output: &str| glab_auth(Ok((1, output.to_string())), None);
        let revoked = host("gitlab.com: API call failed: 401 Unauthorized");
        // One host rejects its token while another can't be reached: signed out.
        let offline = host("Get \"https://vpn.example/api/v4/user\": dial tcp: i/o timeout");
        assert_eq!(worst_host_auth([offline, revoked]), AuthStatus::NotAuthed);
        let throttled = host("429 Too Many Requests");
        assert_eq!(worst_host_auth([throttled, revoked]), AuthStatus::NotAuthed);
        // Every other host fine, one unreachable: can't reach.
        assert_eq!(
            worst_host_auth([AuthStatus::Authed, offline]),
            AuthStatus::Unreachable
        );
    }
}
