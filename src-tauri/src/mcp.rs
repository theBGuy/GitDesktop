//! Managed MCP-server config generation for agent sessions.
//!
//! GitDesktop is not an MCP client — the CLIs are the hosts. This module turns the
//! user's session-opted-in servers into the config file a CLI consumes, resolving
//! secret env/header values from the OS keychain at launch time (so secrets never
//! live in settings.json, argv, or the worktree).
//!
//! Each host takes a different shape and delivery: Claude `--mcp-config`, Copilot
//! `--additional-mcp-config @file`, opencode the `OPENCODE_CONFIG` env var. **Codex**
//! is container-only (`build_codex_config`) — host `codex exec` declines every MCP
//! tool call.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::error::{AppError, AppResult};

/// How long a tool server in a container may take to start. An `npx` server first installs
/// itself, anew in each conversation, and the limit of about 30 s that Claude, Codex and
/// opencode have by themselves would stop it in the middle.
pub(crate) const CONTAINER_TOOL_START: Duration = Duration::from_secs(120);

/// The same for Copilot, which has one setting for a server's start and for each tool call.
/// 180 s is its own limit for a call, so calls keep it.
pub(crate) const COPILOT_CONTAINER_TOOL_START: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    pub key: String,
    pub value: String,
}

/// One opted-in server, passed from the frontend (resolved from the settings
/// registry). Secret values are NOT here — `secret_keys` names the env/header
/// entries whose values live in the keychain under `mcp-server/<id>/<key>`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSpec {
    pub id: String,
    pub name: String,
    /// "stdio" | "http".
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<KeyValue>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub secret_keys: Vec<String>,
}

/// The `McpServerSpec` exposing GitDesktop ITSELF as a read-only MCP server for a CLI
/// PR review (`gitdesktop mcp --repo <path>`), so the review agent can pull the full
/// diff / read files at any ref / blame instead of the budget-truncated prompt diff.
///
/// Uses `current_exe()` at call time, NOT the update-safe managed launcher
/// (`mcp_launcher.rs`): that launcher exists for a PERSISTED global config entry that
/// must survive an app update, whereas this config is regenerated per review run.
/// Read-only — no env/url/headers/secrets, no `--allow-write`/`--allow-remote-write`.
pub fn self_server_spec(repo_path: &str) -> AppResult<McpServerSpec> {
    let exe = std::env::current_exe()
        .map_err(|e| AppError::Command(format!("resolve current executable: {e}")))?;
    Ok(McpServerSpec {
        id: "gitdesktop".into(),
        name: "gitdesktop".into(),
        transport: "stdio".into(),
        command: exe.to_string_lossy().into_owned(),
        args: vec!["mcp".into(), "--repo".into(), repo_path.to_string()],
        env: vec![],
        url: String::new(),
        headers: vec![],
        secret_keys: vec![],
    })
}

impl McpServerSpec {
    fn is_stdio(&self) -> bool {
        self.transport == "stdio"
    }
    /// env (stdio) or headers (http) for this server's transport.
    fn entries(&self) -> &[KeyValue] {
        if self.is_stdio() {
            &self.env
        } else {
            &self.headers
        }
    }
}

/// Resolve a server's env/header map, substituting secret values from the
/// keychain. Fails loudly if an entry is marked secret but has no stored value —
/// a silent empty token would just make the server fail opaquely at runtime.
fn resolve_entries(spec: &McpServerSpec) -> AppResult<Map<String, Value>> {
    let secret: std::collections::HashSet<&str> =
        spec.secret_keys.iter().map(String::as_str).collect();
    let mut out = Map::new();
    for kv in spec.entries() {
        let value = if secret.contains(kv.key.as_str()) {
            crate::secrets::read_mcp_secret(&spec.id, &kv.key)?.ok_or_else(|| {
                AppError::Command(format!(
                    "MCP server \"{}\": secret \"{}\" isn't set. Add it in Settings → MCP servers.",
                    spec.name, kv.key
                ))
            })?
        } else {
            kv.value.clone()
        };
        out.insert(kv.key.clone(), Value::String(value));
    }
    Ok(out)
}

/// Claude's `--tools` allowlist entries exposing every opted-in server's tools:
/// `mcp__<server>` admits all of that server's tools. Loading a server via
/// `--mcp-config` is NOT enough — `--tools` is a strict allowlist, so without these
/// the server connects but its tools can never be called.
pub fn tool_allow_patterns(specs: &[McpServerSpec]) -> Vec<String> {
    specs.iter().map(|s| format!("mcp__{}", s.name)).collect()
}

/// Build Claude Code's `{ "mcpServers": { name: {…} } }` document for the given
/// opted-in servers. Each server is keyed by its (unique) name.
pub fn build_claude_config(specs: &[McpServerSpec]) -> AppResult<Value> {
    let mut servers = Map::new();
    for spec in specs {
        let entry = if spec.is_stdio() {
            json!({
                "command": spec.command,
                "args": spec.args,
                "env": resolve_entries(spec)?,
            })
        } else {
            json!({
                "type": "http",
                "url": spec.url,
                "headers": resolve_entries(spec)?,
            })
        };
        servers.insert(spec.name.clone(), entry);
    }
    Ok(json!({ "mcpServers": servers }))
}

/// Build GitHub Copilot CLI's `{ "mcpServers": { name: {…} } }` document, passed per
/// session via `--additional-mcp-config @<path>` (it *augments*, never mutates, the
/// user's `~/.copilot/mcp-config.json`). stdio is `"type": "local"` (the config-file
/// spelling of the CLI's `--transport stdio`), http is `"type": "http"`. `"tools":
/// ["*"]` exposes every tool and `--allow-all-tools` auto-approves them, so no
/// per-tool allowlist is needed — unlike Claude. Secrets resolve into env/headers.
/// `start_limit` is how long each stdio server may take to start, and each of its tool calls to
/// run; `None` leaves Copilot's own limits. An HTTP server installs nothing, so it gets none.
pub fn build_copilot_config(
    specs: &[McpServerSpec],
    start_limit: Option<Duration>,
) -> AppResult<Value> {
    let mut servers = Map::new();
    for spec in specs {
        let entry = if spec.is_stdio() {
            let mut entry = json!({
                "type": "local",
                "command": spec.command,
                "args": spec.args,
                "env": resolve_entries(spec)?,
                "tools": ["*"],
            });
            if let Some(limit) = start_limit {
                entry["timeout"] = json!(limit.as_millis() as u64);
            }
            entry
        } else {
            json!({
                "type": "http",
                "url": spec.url,
                "headers": resolve_entries(spec)?,
                "tools": ["*"],
            })
        };
        servers.insert(spec.name.clone(), entry);
    }
    Ok(json!({ "mcpServers": servers }))
}

/// The name of GitDesktop's generated opencode Research agent (see
/// `build_opencode_config`). Selected with `opencode run --agent <this>`.
pub const GD_RESEARCH_AGENT: &str = "gd-research";

/// Build opencode's config, pointed at per session via `OPENCODE_CONFIG`. opencode
/// MERGES config layers, so this adds our servers (and the Research agent) on top of
/// the user's global config. stdio = `"type": "local"` with a single `command` ARRAY
/// (binary + args joined — opencode has no args field) and an `environment` map; http
/// = `"type": "remote"`. Reviews run with project config disabled under agent.rs's
/// `OPENCODE_PERMISSION` pin (DiffOnly or ReadOnly by review mode), which is the
/// allowlist there: a server's tools are callable only through its `<server>_*` allow
/// and that allow's `<server>_?*` alias, which also admit any loaded server whose
/// sanitized name starts with `<server>_`. The ReadOnly pin's `read` also reads the
/// resources of any connected server. Plan/Research sessions carry the ReadOnly pin
/// with no server allows (they pass no servers) but keep the repo's config, and a
/// global config layer can still widen either (the residual `opencode_permission_json`
/// documents). Write-capable sessions auto-approve server tools via
/// `--dangerously-skip-permissions`.
///
/// `research` adds the WEB agent (`GD_RESEARCH_AGENT`): the pin denies web to every
/// agent (the builtin `plan` allows bash and webfetch by default) and opencode has no
/// permission CLI flags, so only this agent's own `permission` re-allows web. Its
/// read-only guarantee is the env pin; in sessions the repo's own opencode config can
/// re-enable tools. (`websearch` also needs Exa enabled via the opencode provider or
/// `OPENCODE_ENABLE_EXA`; `webfetch` always works.)
pub fn build_opencode_config(specs: &[McpServerSpec], research: bool) -> AppResult<Value> {
    let mut servers = Map::new();
    for spec in specs {
        let entry = if spec.is_stdio() {
            let mut command = vec![Value::String(spec.command.clone())];
            command.extend(spec.args.iter().map(|a| Value::String(a.clone())));
            json!({
                "type": "local",
                "command": command,
                "environment": resolve_entries(spec)?,
                "enabled": true,
            })
        } else {
            json!({
                "type": "remote",
                "url": spec.url,
                "headers": resolve_entries(spec)?,
                "enabled": true,
            })
        };
        servers.insert(spec.name.clone(), entry);
    }
    let mut doc = json!({ "mcp": servers });
    if research {
        doc["agent"] = json!({
            GD_RESEARCH_AGENT: {
                "description": "GitDesktop read-only web research — no file writes.",
                "mode": "primary",
                // Remove the write surface so `--dangerously-skip-permissions` can't
                // auto-approve it. A second layer: the read-only guarantee is agent.rs's
                // `OPENCODE_PERMISSION` pin (builtin `plan` denies edits only), and in
                // sessions the repo's own opencode config can re-enable tools.
                "tools": {
                    "write": false,
                    "edit": false,
                    "patch": false,
                    "bash": false,
                },
                // Belt-and-suspenders + the web tools: deny edits/shell, allow web.
                "permission": {
                    "edit": "deny",
                    "bash": "deny",
                    "webfetch": "allow",
                    "websearch": "allow",
                },
            },
        });
    }
    Ok(doc)
}

/// Server-name charset (mirrors the frontend `MCP_NAME_RE`): a letter/digit first,
/// then letters/digits/`-`/`_`. Safe as a bare TOML key and a JSON map key.
fn is_valid_server_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Pre-flight each opted-in server before turn 1 spawns. Catches the
/// deterministic failures — bad name, missing command/url, a secret that was never
/// entered — with an actionable message so the user fixes it instead of seeing
/// the agent fail opaquely. (Resolving the stdio binary on PATH is intentionally
/// left to the CLI itself: a cross-platform PATH/PATHEXT probe is fragile enough
/// that a false "not found" would block valid setups.)
pub fn validate_specs(specs: &[McpServerSpec]) -> AppResult<()> {
    for spec in specs {
        // The name is a config key (a bare TOML table key for Codex, a JSON map
        // key for Claude). The frontend constrains it, but validate it server-side
        // too so a name from any future caller can't break / inject the config.
        if !is_valid_server_name(&spec.name) {
            return Err(AppError::Command(format!(
                "MCP server name \"{}\" is invalid — use letters, digits, - and _ (starting with a letter or digit).",
                spec.name
            )));
        }
        if spec.is_stdio() {
            if spec.command.trim().is_empty() {
                return Err(AppError::Command(format!(
                    "MCP server \"{}\" has no command to run.",
                    spec.name
                )));
            }
        } else {
            let url = spec.url.trim();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err(AppError::Command(format!(
                    "MCP server \"{}\" needs a valid http(s) URL.",
                    spec.name
                )));
            }
        }
        // Force keychain resolution now so a missing secret is reported here, by
        // name, rather than as a runtime failure inside the CLI.
        resolve_entries(spec)?;
    }
    Ok(())
}

/// `<app_data>/mcp` — where per-session host config files are written. Kept out
/// of the repo/worktree entirely (the generated file may contain resolved
/// secrets, so it must never be a candidate for commit).
fn config_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
        .join("mcp"))
}

/// The generated-config filenames a host session can leave in `<app_data>/mcp`, one
/// per CLI shape. Each turn references its own file explicitly, so a stale file from
/// a de-selected turn is never read — but cleanup removes all of them.
const HOST_CONFIG_FILES: [&str; 3] = ["json", "copilot.json", "opencode.json"];

/// Writes `body` to `dir/file_name`, creating `dir`. On unix the folder is owner-only (an
/// existing wider one is tightened) and an existing file is replaced by rename with a new
/// owner-only one, never rewritten, since it may hold resolved secrets; Windows keeps its ACL.
fn write_private_config(dir: &Path, file_name: &str, body: &str) -> std::io::Result<PathBuf> {
    let path = dir.join(file_name);
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        match std::fs::DirBuilder::new().mode(0o700).create(dir) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            other => other?,
        }
        let meta = std::fs::metadata(dir)?;
        if !meta.is_dir() {
            return Err(std::io::Error::from(std::io::ErrorKind::NotADirectory));
        }
        if meta.permissions().mode() & 0o077 != 0 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        // Every write is a new inode renamed over `path`: a descriptor opened on an older,
        // wider file never reads a later body, and two writers never fail on each other.
        let unique = format!("{}.{}", std::process::id(), uuid::Uuid::new_v4());
        let tmp = dir.join(format!(".{file_name}.{unique}.tmp"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let mut file = options.open(&tmp)?;
        let written = file
            .write_all(body.as_bytes())
            .and_then(|()| std::fs::rename(&tmp, &path));
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)?;
        std::fs::write(&path, body)?;
    }
    Ok(path)
}

/// Validate the session id + servers, serialize `config`, and write it to a stable
/// per-session path (`<app_data>/mcp/<session_id>.<ext>`) — kept out of the
/// repo/worktree since it may hold resolved secrets. Overwritten each turn so an
/// edited registry takes effect next turn. Returns `Ok(None)` when there are no
/// servers (the caller then omits the flag/env, so nothing loads).
fn write_session_config(
    app: &tauri::AppHandle,
    session_id: &str,
    ext: &str,
    specs: &[McpServerSpec],
    config: &Value,
    // Write even when there are no MCP servers — e.g. an opencode Research session
    // whose config carries only the generated read-only-web agent, no servers.
    force: bool,
) -> AppResult<Option<PathBuf>> {
    if specs.is_empty() && !force {
        return Ok(None);
    }
    crate::sessions::validate_id(session_id)?;
    let dir = config_root(app)?;
    let body = serde_json::to_string_pretty(config)
        .map_err(|e| AppError::Command(format!("serialize mcp config: {e}")))?;
    let path = write_private_config(&dir, &format!("{session_id}.{ext}"), &body)?;
    Ok(Some(path))
}

/// Generate + write the Claude config for a HOST session, returning its path for
/// `--mcp-config`. `Ok(None)` when there are no servers.
pub fn write_host_config(
    app: &tauri::AppHandle,
    session_id: &str,
    specs: &[McpServerSpec],
) -> AppResult<Option<PathBuf>> {
    validate_specs(specs)?;
    write_session_config(
        app,
        session_id,
        "json",
        specs,
        &build_claude_config(specs)?,
        false,
    )
}

/// Generate + write the GitHub Copilot config for a HOST session, returning its
/// path for `--additional-mcp-config @<path>`. `Ok(None)` when there are no servers.
pub fn write_copilot_config(
    app: &tauri::AppHandle,
    session_id: &str,
    specs: &[McpServerSpec],
) -> AppResult<Option<PathBuf>> {
    validate_specs(specs)?;
    write_session_config(
        app,
        session_id,
        "copilot.json",
        specs,
        &build_copilot_config(specs, None)?,
        false,
    )
}

/// Generate + write the opencode config for a HOST session, returning its path for
/// the `OPENCODE_CONFIG` env var. `Ok(None)` when there are no servers AND it's not
/// a Research session (which writes the read-only-web agent even with no servers).
pub fn write_opencode_config(
    app: &tauri::AppHandle,
    session_id: &str,
    specs: &[McpServerSpec],
    research: bool,
) -> AppResult<Option<PathBuf>> {
    validate_specs(specs)?;
    write_session_config(
        app,
        session_id,
        "opencode.json",
        specs,
        &build_opencode_config(specs, research)?,
        research,
    )
}

/// The JSON escape for `{` inside a 2.x config string. Built with `concat!` so no tool
/// that carries this source can turn the escape into the literal character.
const LEFT_BRACE_ESCAPE: &str = concat!('\\', "u007b");

/// Rewrite every `{` inside a JSON string (keys and values) of serde_json output as
/// `LEFT_BRACE_ESCAPE`, leaving structural braces alone. opencode 2.x substitutes
/// `{env:NAME}` and `{file:path}` over the RAW config text before parsing, so a user
/// string must carry no `{`; JSON parsing restores it. Deliberately independent of the
/// `opencode2` module's twin so the two compile separately.
fn escape_config_braces(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    let mut in_string = false;
    let mut escaped = false;
    for c in json.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            } else if c == '{' {
                out.push_str(LEFT_BRACE_ESCAPE);
                continue;
            }
        } else if c == '"' {
            in_string = true;
        }
        out.push(c);
    }
    out
}

/// Build opencode 2.x's per-run MCP file TEXT in its native `{"mcp":{"servers":{…}}}`
/// shape: MCP servers only (the Research agent and the permission lock ride in
/// `OPENCODE_CONFIG_CONTENT`, built elsewhere). `disabled: false` is 2.x's spelling of
/// 1.x's `enabled: true`; `codemode: false` keeps server tools as direct `<server>_<tool>`
/// calls instead of routing them through the `execute` tool. Every in-string `{` is
/// escaped (`escape_config_braces`), so the text must be written as returned.
/// `start_limit` is how long each server may take to start; `None` leaves opencode's own.
pub fn build_opencode2_config(
    specs: &[McpServerSpec],
    start_limit: Option<Duration>,
) -> AppResult<String> {
    let mut servers = Map::new();
    for spec in specs {
        let entry = if spec.is_stdio() {
            let mut command = vec![Value::String(spec.command.clone())];
            command.extend(spec.args.iter().map(|a| Value::String(a.clone())));
            json!({
                "type": "local",
                "command": command,
                "environment": resolve_entries(spec)?,
                "disabled": false,
                "codemode": false,
            })
        } else {
            json!({
                "type": "remote",
                "url": spec.url,
                "headers": resolve_entries(spec)?,
                "disabled": false,
                "codemode": false,
            })
        };
        servers.insert(spec.name.clone(), entry);
    }
    let mut mcp = Map::new();
    if let Some(limit) = start_limit {
        let startup = limit.as_millis() as u64;
        mcp.insert("timeout".into(), json!({ "startup": startup }));
    }
    mcp.insert("servers".into(), Value::Object(servers));
    let doc = json!({ "mcp": mcp });
    let text = serde_json::to_string_pretty(&doc)
        .map_err(|e| AppError::Command(format!("serialize mcp config: {e}")))?;
    Ok(escape_config_braces(&text))
}

/// Write already-serialized config `body` to `<app_data>/mcp/<session_id>.<ext>` (kept
/// out of the repo/worktree since it may hold resolved secrets) and return its path.
fn write_session_text(
    app: &tauri::AppHandle,
    session_id: &str,
    ext: &str,
    body: &str,
) -> AppResult<PathBuf> {
    crate::sessions::validate_id(session_id)?;
    let dir = config_root(app)?;
    let path = write_private_config(&dir, &format!("{session_id}.{ext}"), body)?;
    Ok(path)
}

/// Generate + write the opencode 2.x config for a HOST session, returning its path for
/// the `OPENCODE_CONFIG` env var. `Ok(None)` when there are no servers: 2.x never needs
/// a server-less file. Shares the 1.x file name, so a session that changes major between
/// turns overwrites one file and `cleanup_host_config` removes it.
pub fn write_opencode2_config(
    app: &tauri::AppHandle,
    session_id: &str,
    specs: &[McpServerSpec],
) -> AppResult<Option<PathBuf>> {
    validate_specs(specs)?;
    if specs.is_empty() {
        return Ok(None);
    }
    let body = build_opencode2_config(specs, None)?;
    write_session_text(app, session_id, "opencode.json", &body).map(Some)
}

/// Remove a session's generated host configs (best-effort, every CLI shape),
/// called on cleanup so resolved-secret files don't linger after a session is
/// discarded.
pub fn cleanup_host_config(app: &tauri::AppHandle, session_id: &str) {
    if crate::sessions::validate_id(session_id).is_err() {
        return;
    }
    if let Ok(dir) = config_root(app) {
        for ext in HOST_CONFIG_FILES {
            let _ = std::fs::remove_file(dir.join(format!("{session_id}.{ext}")));
        }
    }
}

// --- Codex MCP (container only) --------------------------------------------------
//
// Codex reads MCP servers from `~/.codex/config.toml`, NOT a `--mcp-config` flag. A
// container session's `~/.codex` is a per-session mounted home seeded with only the
// user's `auth.json`, so writing our `config.toml` there makes the opted-in servers
// the ONLY MCP source and keeps secrets out of argv. Host Codex is unsupported on
// purpose: `codex exec` cancels every MCP tool call (stdin EOF → "declined").
// The container arm passes `--dangerously-bypass-approvals-and-sandbox`, so its
// tool calls run.

/// A TOML basic-string literal for an arbitrary value — escapes quotes, backslashes
/// and control chars, so a secret with special characters can't break the file.
fn toml_basic_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // Control chars incl. DEL (U+007F) must be escaped or the TOML parser
            // rejects the whole file — a secret with a stray control byte otherwise
            // fails the session opaquely.
            c if (c as u32) < 0x20 || c == '\u{7f}' => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A TOML key — bare when it's the safe charset, else a quoted literal.
fn toml_key(s: &str) -> String {
    if !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        s.to_string()
    } else {
        toml_basic_string(s)
    }
}

/// Build Codex's `config.toml` body for the opted-in servers (written into the
/// session's mounted `~/.codex` home). **stdio only** — Codex's remote-MCP config
/// supports just a bearer token, not the arbitrary headers our http servers carry,
/// so the composer offers Codex local servers only; a remote one here is an error.
/// Secrets are resolved into each `[mcp_servers.<name>.env]` table.
pub fn build_codex_config(specs: &[McpServerSpec]) -> AppResult<String> {
    let mut out = String::new();
    for spec in specs {
        if !spec.is_stdio() {
            return Err(AppError::Command(format!(
                "Codex sessions support local (stdio) MCP servers only right now; \
                 \"{}\" is a remote server.",
                spec.name
            )));
        }
        // The server name is validated (letters/digits/`-`/`_`), so it's a safe
        // bare TOML key.
        out.push_str(&format!("[mcp_servers.{}]\n", spec.name));
        out.push_str(&format!("command = {}\n", toml_basic_string(&spec.command)));
        let args: Vec<String> = spec.args.iter().map(|a| toml_basic_string(a)).collect();
        out.push_str(&format!("args = [{}]\n", args.join(", ")));
        // Ahead of the env table: a line below that header would be an env entry.
        out.push_str(&format!(
            "startup_timeout_sec = {}\n",
            CONTAINER_TOOL_START.as_secs()
        ));
        let env = resolve_entries(spec)?;
        if !env.is_empty() {
            out.push_str(&format!("\n[mcp_servers.{}.env]\n", spec.name));
            for (key, value) in &env {
                out.push_str(&format!(
                    "{} = {}\n",
                    toml_key(key),
                    toml_basic_string(value.as_str().unwrap_or(""))
                ));
            }
        }
        out.push('\n');
    }
    Ok(out)
}

// --- discovery (import, not inherit) -----------------------------------------
//
// Reads the MCP servers the user already configured for Claude (the open repo's
// `.mcp.json` and the global `~/.claude.json`) so Settings can offer them as a
// reviewed import. Sessions never INHERIT them — `--strict-mcp-config` enforces that.
// Read-only: the source files are never written.

/// One server found in an existing config, with where it came from. `config` is
/// the raw server object (Claude `.mcp.json` shape) for the frontend to convert.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredServer {
    /// "repo" (the open repo's `.mcp.json`) or "global" (`~/.claude.json`).
    origin: String,
    name: String,
    config: Value,
}

/// `mcpServers` map from a config file, pushing each entry. Best-effort: a
/// missing / oversized / malformed file is silently skipped (it just yields no
/// imports). The size guard keeps a large `~/.claude.json` (it also holds chat
/// history) from being slurped whole.
fn collect_discovered(path: &Path, origin: &str, out: &mut Vec<DiscoveredServer>) {
    const MAX_BYTES: u64 = 16 * 1024 * 1024;
    match std::fs::metadata(path) {
        Ok(m) if m.len() <= MAX_BYTES => {}
        _ => return,
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(json) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    if let Some(servers) = json.get("mcpServers").and_then(|v| v.as_object()) {
        for (name, config) in servers {
            out.push(DiscoveredServer {
                origin: origin.into(),
                name: name.clone(),
                config: config.clone(),
            });
        }
    }
}

/// Discover MCP servers already configured for Claude, for the Settings import
/// flow: the open repo's `.mcp.json` (when a repo is open) and the global
/// `~/.claude.json`. Read-only; returns an empty list when neither exists.
#[tauri::command]
pub async fn discover_mcp_servers(
    app: tauri::AppHandle,
    repo_path: Option<String>,
) -> AppResult<Vec<DiscoveredServer>> {
    use tauri::Manager;
    let mut out = Vec::new();
    if let Some(rp) = repo_path.as_deref().filter(|s| !s.is_empty()) {
        collect_discovered(&Path::new(rp).join(".mcp.json"), "repo", &mut out);
    }
    if let Ok(home) = app.path().home_dir() {
        collect_discovered(&home.join(".claude.json"), "global", &mut out);
    }
    Ok(out)
}

// --- config-helper backend (write the `gitdesktop` server into `.mcp.json`) ------
//
// The GUI "Use GitDesktop as an MCP server" helper adds the `gitdesktop` entry to a
// project's `.mcp.json` — the same shape `discover_mcp_servers` reads. It MERGES:
// every sibling server and unknown top-level key is preserved. No git operation is
// ever involved.

/// Result of [`mcp_json_write`]. `written` is whether the file was actually written;
/// `existed` is whether a `gitdesktop` entry was already present (so the GUI can
/// confirm before overwriting).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpJsonWriteResult {
    pub written: bool,
    pub existed: bool,
}

/// Write/merge the `gitdesktop` server `entry` into `<repo_path>/.mcp.json`.
///
/// - A missing file starts from `{"mcpServers":{}}`.
/// - A malformed existing file is an ERROR (never clobbered).
/// - If `mcpServers.gitdesktop` already exists and `!overwrite`, returns
///   `{ written: false, existed: true }` untouched (the GUI confirms, then re-calls
///   with `overwrite: true`).
/// - Otherwise sets `mcpServers.gitdesktop = entry`, preserving ALL sibling servers
///   and unknown top-level keys, and pretty-writes the file with a trailing newline.
#[tauri::command]
pub async fn mcp_json_write(
    repo_path: String,
    entry: Value,
    overwrite: bool,
) -> AppResult<McpJsonWriteResult> {
    let path = Path::new(&repo_path).join(".mcp.json");

    // The entry must be a JSON object — anything else (null, number, array) would write an
    // invalid MCP server config. Fail fast before touching the file.
    if !entry.is_object() {
        return Err(AppError::Command(
            "the .mcp.json entry must be a JSON object".to_string(),
        ));
    }

    let mut doc: Value = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
            AppError::Command(format!(
                "{} is not valid JSON: {e}. Fix or remove it, then try again.",
                path.display()
            ))
        })?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({ "mcpServers": {} }),
        Err(e) => return Err(AppError::Io(e)),
    };
    if !doc.is_object() {
        return Err(AppError::Command(format!(
            "{} is not a JSON object.",
            path.display()
        )));
    }

    // Ensure `mcpServers` is an object (create it if absent; error if present but the
    // wrong type rather than dropping it).
    let root = doc.as_object_mut().expect("checked is_object above");
    let servers = root
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}));
    let servers = servers.as_object_mut().ok_or_else(|| {
        AppError::Command(format!(
            "{} has a non-object \"mcpServers\".",
            path.display()
        ))
    })?;

    let existed = servers.contains_key("gitdesktop");
    if existed && !overwrite {
        return Ok(McpJsonWriteResult {
            written: false,
            existed: true,
        });
    }
    servers.insert("gitdesktop".to_string(), entry);

    let mut body = serde_json::to_string_pretty(&doc)
        .map_err(|e| AppError::Command(format!("serialize .mcp.json: {e}")))?;
    body.push('\n');
    crate::fsops::atomic_write(&path, body.as_bytes())?;

    Ok(McpJsonWriteResult {
        written: true,
        existed,
    })
}

/// Result of a GLOBAL (user-scope) MCP install, mirroring [`McpJsonWriteResult`]:
/// `existed` = an entry was already there; with `overwrite:false` it's left
/// untouched (`written:false`) so the GUI confirms, then re-calls `overwrite:true`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGlobalInstallResult {
    pub written: bool,
    pub existed: bool,
}

const MCP_CLI_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Run a client CLI (`claude` / `copilot`) non-interactively, returning
/// (stdout, stderr, exit_code). A missing binary is a friendly, actionable error.
async fn run_client_cli(bin: &str, args: &[&str]) -> AppResult<(String, String, i32)> {
    use std::process::Stdio;

    use tokio::process::Command;

    // Resolve through the shared resolver (PATH + candidate dirs + the LIVE registry
    // PATH on Windows, macOS login shell) rather than a bare `Command::new(bin)`,
    // which only searches the app's INHERITED PATH — a CLI installed to a
    // registry-PATH-only dir would otherwise read as "not found". See `resolve_named`.
    let program = crate::agent::resolve_named(&[bin], None).await.ok_or_else(|| {
        AppError::Command(format!(
            "`{bin}` was not found on PATH. Install it, or copy the snippet into the config manually."
        ))
    })?;

    let mut cmd = Command::new(&program);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(args)
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // It inherits the app's working folder, a repository when the app was started in one.
    crate::repo_programs::skip_working_folder_lookup(cmd.as_std_mut());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.kill_on_drop(true);

    let output = tokio::time::timeout(MCP_CLI_TIMEOUT, cmd.output())
        .await
        .map_err(|_| AppError::Timeout(MCP_CLI_TIMEOUT.as_secs()))?
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::Command(format!(
                    "`{bin}` was not found on PATH. Install it, or copy the snippet into the config manually."
                ))
            } else {
                AppError::Io(e)
            }
        })?;
    Ok((
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
        output.status.code().unwrap_or(-1),
    ))
}

/// Both `claude` and `copilot` report a duplicate name with "already exists" —
/// distinguish that (a benign "confirm to replace") from a real add failure.
/// `output` is the CLI's combined stdout+stderr (either stream may carry it).
fn is_already_exists(output: &str) -> bool {
    output.to_lowercase().contains("already exists")
}

/// Install the `gitdesktop` server into a client's GLOBAL (user-scope) config via
/// the client's OWN CLI — safer than hand-editing `~/.claude.json` /
/// `~/.copilot/mcp-config.json`. `command` + `args` are the stdio entry to write
/// (the caller already picked the client-appropriate dynamic `--repo`). Both CLIs
/// error on a duplicate name, so `overwrite` removes the existing entry first.
#[tauri::command]
pub async fn mcp_global_install(
    client: String,
    command: String,
    args: Vec<String>,
    overwrite: bool,
) -> AppResult<McpGlobalInstallResult> {
    match client.as_str() {
        "claude" => claude_global_install(&command, &args, overwrite).await,
        "copilot" => copilot_global_install(&command, &args, overwrite).await,
        other => Err(AppError::Command(format!(
            "unknown MCP client \"{other}\" (expected \"claude\" or \"copilot\")"
        ))),
    }
}

/// Remove the `gitdesktop` entry from Claude's GLOBAL (user-scope) config via its
/// own CLI. `-s user` scopes to the user config (where `add-json -s user` writes).
async fn claude_global_remove() -> AppResult<(String, String, i32)> {
    run_client_cli("claude", &["mcp", "remove", "gitdesktop", "-s", "user"]).await
}

/// Remove the `gitdesktop` entry from Copilot's user config via its own CLI.
/// `copilot mcp remove` takes NO scope flag — it only ever manages the user config
/// (`~/.copilot/mcp-config.json`), which is exactly where `add` writes.
async fn copilot_global_remove() -> AppResult<(String, String, i32)> {
    run_client_cli("copilot", &["mcp", "remove", "gitdesktop"]).await
}

async fn claude_global_install(
    command: &str,
    args: &[String],
    overwrite: bool,
) -> AppResult<McpGlobalInstallResult> {
    let entry_str = serde_json::to_string(&json!({ "command": command, "args": args }))
        .map_err(|e| AppError::Command(format!("serialize entry: {e}")))?;
    if overwrite {
        // May or may not exist; a "not found" remove is harmless.
        let _ = claude_global_remove().await;
    }
    let (stdout, stderr, code) = run_client_cli(
        "claude",
        &["mcp", "add-json", "gitdesktop", &entry_str, "-s", "user"],
    )
    .await?;
    if code == 0 {
        return Ok(McpGlobalInstallResult {
            written: true,
            existed: overwrite,
        });
    }
    // Fold both streams — either CLI may print the duplicate-name / error text to
    // stdout or stderr.
    let out = format!("{stdout}{stderr}");
    if is_already_exists(&out) {
        return Ok(McpGlobalInstallResult {
            written: false,
            existed: true,
        });
    }
    Err(AppError::Command(format!(
        "`claude mcp add-json` failed: {}",
        out.trim()
    )))
}

async fn copilot_global_install(
    command: &str,
    args: &[String],
    overwrite: bool,
) -> AppResult<McpGlobalInstallResult> {
    if overwrite {
        // A "not found" remove is harmless (see `copilot_global_remove`).
        let _ = copilot_global_remove().await;
    }
    // `copilot mcp add gitdesktop -- <command> <args...>` — everything after `--`
    // is the stdio launch command, written to Copilot's user config.
    let mut argv: Vec<&str> = vec!["mcp", "add", "gitdesktop", "--", command];
    argv.extend(args.iter().map(String::as_str));
    let (stdout, stderr, code) = run_client_cli("copilot", &argv).await?;
    if code == 0 {
        return Ok(McpGlobalInstallResult {
            written: true,
            existed: overwrite,
        });
    }
    // Fold both streams (see `claude_global_install`).
    let out = format!("{stdout}{stderr}");
    if is_already_exists(&out) {
        return Ok(McpGlobalInstallResult {
            written: false,
            existed: true,
        });
    }
    Err(AppError::Command(format!(
        "`copilot mcp add` failed: {}",
        out.trim()
    )))
}

// --- global install STATUS + REMOVE ------------------------------------------
//
// The Settings "Install globally" buttons write a `gitdesktop` server into a
// client's user config. These read-only probes let the UI tell whether an entry
// already exists — and whether it points at the CURRENT managed launcher vs an
// older install path (old-path entries keep locking the installed exe against
// updates) — and the remove command lets the UI clear one.

/// Per-client global-install status.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGlobalClientStatus {
    /// A `gitdesktop` entry exists in this client's global (user) config.
    pub installed: bool,
    /// The configured command string, when installed and readable.
    pub command: Option<String>,
    /// The configured command points at the CURRENT managed launcher path
    /// (path-normalized compare). False for older install paths or custom entries.
    pub current: bool,
    /// The installed entry's `args` array (string elements only), so the UI can
    /// show WHICH permission tier is installed and nudge Reinstall on drift.
    /// `None` when not installed, unreadable, or the args aren't an array — never
    /// guessed. Non-string elements are dropped, never panicked on.
    pub args: Option<Vec<String>>,
}

impl McpGlobalClientStatus {
    fn not_installed() -> Self {
        Self {
            installed: false,
            command: None,
            current: false,
            args: None,
        }
    }
}

/// Global-install status across every supported client.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGlobalStatus {
    pub claude: McpGlobalClientStatus,
    pub copilot: McpGlobalClientStatus,
}

/// Path-normalized comparison for the launcher-path check: trailing-separator and
/// `/` vs `\` insensitive (both sides folded, so it's compare-safe everywhere). Case
/// folding is gated to case-insensitive filesystems (Windows, macOS) — on Linux two
/// paths differing only in case are genuinely distinct. Mirrors `path_launcher::norm`
/// (Windows-only) plus the interior-separator fold, less the quotes only PATH entries take.
fn norm_launcher_path(p: &str) -> String {
    let normalized = p.trim().trim_end_matches(['\\', '/']).replace('/', "\\");
    #[cfg(any(windows, target_os = "macos"))]
    let normalized = normalized.to_ascii_lowercase();
    normalized
}

/// Classify a client's user-config JSON into an [`McpGlobalClientStatus`] for the
/// `gitdesktop` entry. Pure — takes the parsed `Value` and the current launcher path,
/// so tests need no filesystem or env. Tolerant of untrusted JSON:
///
/// * `mcpServers.gitdesktop` absent (or not a map) ⇒ not installed.
/// * present but `command` isn't a string ⇒ installed, `command: None`,
///   `current: false` (args still carried).
/// * present with a string `command` ⇒ installed; `current` iff it path-normal-equals
///   `launcher_path`.
/// * `args` carries only the string elements of an array `args`; a non-array ⇒ `None`.
fn classify_global_entry(config: &Value, launcher_path: &str) -> McpGlobalClientStatus {
    let Some(entry) = config
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .and_then(|m| m.get("gitdesktop"))
    else {
        return McpGlobalClientStatus::not_installed();
    };
    // Only string elements count; a non-array `args` (or a missing one) ⇒ None.
    let args = entry.get("args").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect::<Vec<String>>()
    });
    let Some(command) = entry.get("command").and_then(|v| v.as_str()) else {
        // Present but no string command — installed, but we can't classify it.
        // Still carry args so the UI can read the installed tier.
        return McpGlobalClientStatus {
            installed: true,
            command: None,
            current: false,
            args,
        };
    };
    let current = norm_launcher_path(command) == norm_launcher_path(launcher_path);
    McpGlobalClientStatus {
        installed: true,
        command: Some(command.to_string()),
        current,
        args,
    }
}

/// Read + parse a client's user-config file into a JSON `Value`, tolerantly: a
/// missing / oversized / unreadable / malformed file yields `None` (⇒ treated as
/// "not installed" by the caller), never an error. The size guard matches
/// `collect_discovered` — `~/.claude.json` also holds chat history.
fn read_global_config(path: &Path) -> Option<Value> {
    const MAX_BYTES: u64 = 16 * 1024 * 1024;
    match std::fs::metadata(path) {
        Ok(m) if m.len() <= MAX_BYTES => {}
        _ => return None,
    }
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

/// Read-only status of the `gitdesktop` global (user-scope) MCP install for each
/// client: whether an entry exists, its configured command, and whether that
/// command points at the CURRENT managed launcher. Reads config files directly
/// (Claude `~/.claude.json`, Copilot `~/.copilot/mcp-config.json`) — it does NOT
/// shell out and, critically, does NOT ensure/create the managed launcher copy
/// (uses [`mcp_launcher::resolved_launcher_path`], a zero-write path accessor).
/// Never errors: a missing/malformed config reads as "not installed", and without a
/// launcher path of our own an installed entry points somewhere else.
#[tauri::command]
pub async fn mcp_global_status(app: tauri::AppHandle) -> AppResult<McpGlobalStatus> {
    use tauri::Manager;

    Ok(global_status_from(
        app.path().home_dir().ok().as_deref(),
        // Zero-write: resolve the launcher path WITHOUT ensuring the copy.
        crate::mcp_launcher::resolved_launcher_path(),
    ))
}

/// The part of [`mcp_global_status`] that needs no app, so tests bring their own `home`.
fn global_status_from(home: Option<&Path>, launcher: AppResult<PathBuf>) -> McpGlobalStatus {
    // One whose path a config can't spell is as unknown as one that wasn't found.
    let launcher = launcher.and_then(|path| crate::mcp_launcher::config_text(&path));
    let launcher = launcher.ok();
    let status_in = |file: &[&str]| {
        let path = home?.join(file.iter().collect::<PathBuf>());
        let config = read_global_config(&path)?;
        let status = classify_global_entry(&config, launcher.as_deref().unwrap_or_default());
        Some(McpGlobalClientStatus {
            // An entry with an empty command would match the empty stand-in.
            current: status.current && launcher.is_some(),
            ..status
        })
    };
    let status_in = |file| status_in(file).unwrap_or_else(McpGlobalClientStatus::not_installed);
    McpGlobalStatus {
        claude: status_in(&[".claude.json"]),
        copilot: status_in(&[".copilot", "mcp-config.json"]),
    }
}

/// Remove the `gitdesktop` server from a client's GLOBAL (user-scope) config via
/// the client's OWN CLI — the same per-client remove invocations the overwrite
/// path of [`mcp_global_install`] uses. Dispatches on `client` like
/// `mcp_global_install`; an unknown client is an actionable error. Removing an
/// entry that doesn't exist lets the CLI's own behavior/error pass through (the
/// UI only offers Remove when installed; a race just yields the CLI's message).
#[tauri::command]
pub async fn mcp_global_remove(client: String) -> AppResult<()> {
    let (stdout, stderr, code) = match client.as_str() {
        "claude" => claude_global_remove().await?,
        "copilot" => copilot_global_remove().await?,
        other => {
            return Err(AppError::Command(format!(
                "unknown MCP client \"{other}\" (expected \"claude\" or \"copilot\")"
            )));
        }
    };
    if code == 0 {
        return Ok(());
    }
    let out = format!("{stdout}{stderr}");
    Err(AppError::Command(format!(
        "`{client} mcp remove gitdesktop` failed: {}",
        out.trim()
    )))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;

    fn stdio(name: &str) -> McpServerSpec {
        McpServerSpec {
            id: "id-1".into(),
            name: name.into(),
            transport: "stdio".into(),
            command: "npx".into(),
            args: vec![
                "-y".into(),
                "@modelcontextprotocol/server-everything".into(),
            ],
            env: vec![KeyValue {
                key: "TOKEN".into(),
                value: "plain".into(),
            }],
            url: String::new(),
            headers: vec![],
            secret_keys: vec![], // no secret → resolve_entries won't touch the keychain
        }
    }

    fn http(name: &str) -> McpServerSpec {
        McpServerSpec {
            id: "id-2".into(),
            name: name.into(),
            transport: "http".into(),
            command: String::new(),
            args: vec![],
            env: vec![],
            url: "https://mcp.example.com/mcp".into(),
            headers: vec![KeyValue {
                key: "Authorization".into(),
                value: "Bearer x".into(),
            }],
            secret_keys: vec![],
        }
    }

    #[test]
    fn copilot_stdio_uses_local_type_with_command_args_and_tools() {
        let cfg = build_copilot_config(&[stdio("everything")], None).unwrap();
        let srv = &cfg["mcpServers"]["everything"];
        assert_eq!(srv["type"], "local");
        assert_eq!(srv["command"], "npx");
        assert_eq!(srv["args"][1], "@modelcontextprotocol/server-everything");
        assert_eq!(srv["env"]["TOKEN"], "plain");
        assert_eq!(srv["tools"][0], "*");
    }

    #[test]
    fn copilot_http_uses_http_type_with_url_and_headers() {
        let cfg = build_copilot_config(&[http("remote")], None).unwrap();
        let srv = &cfg["mcpServers"]["remote"];
        assert_eq!(srv["type"], "http");
        assert_eq!(srv["url"], "https://mcp.example.com/mcp");
        assert_eq!(srv["headers"]["Authorization"], "Bearer x");
        assert!(srv.get("command").is_none());
    }

    #[test]
    fn copilot_takes_a_start_limit_for_its_stdio_servers_alone() {
        let specs = [stdio("everything"), http("remote")];
        let mut servers = json!({
            "everything": {
                "type": "local",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-everything"],
                "env": { "TOKEN": "plain" },
                "tools": ["*"],
            },
            "remote": {
                "type": "http",
                "url": "https://mcp.example.com/mcp",
                "headers": { "Authorization": "Bearer x" },
                "tools": ["*"],
            },
        });
        let text = |doc: &Value| serde_json::to_string_pretty(doc).unwrap();
        let plain = build_copilot_config(&specs, None).unwrap();
        assert_eq!(text(&plain), text(&json!({ "mcpServers": servers })));
        servers["everything"]["timeout"] = json!(180_000);
        let limited = build_copilot_config(&specs, Some(COPILOT_CONTAINER_TOOL_START)).unwrap();
        assert_eq!(limited, json!({ "mcpServers": servers }));
    }

    #[test]
    fn opencode_stdio_merges_command_and_args_into_one_array() {
        let cfg = build_opencode_config(&[stdio("everything")], false).unwrap();
        let srv = &cfg["mcp"]["everything"];
        assert_eq!(srv["type"], "local");
        // command is a single array: binary then args (opencode has no args field).
        assert_eq!(srv["command"][0], "npx");
        assert_eq!(srv["command"][1], "-y");
        assert_eq!(srv["command"][2], "@modelcontextprotocol/server-everything");
        assert_eq!(srv["environment"]["TOKEN"], "plain");
        assert_eq!(srv["enabled"], true);
    }

    #[test]
    fn opencode_http_uses_remote_type_with_url_and_headers() {
        let cfg = build_opencode_config(&[http("remote")], false).unwrap();
        let srv = &cfg["mcp"]["remote"];
        assert_eq!(srv["type"], "remote");
        assert_eq!(srv["url"], "https://mcp.example.com/mcp");
        assert_eq!(srv["headers"]["Authorization"], "Bearer x");
        assert_eq!(srv["enabled"], true);
    }

    // --- opencode 2.x config -------------------------------------------------

    fn parse2(specs: &[McpServerSpec]) -> (String, Value) {
        let text = build_opencode2_config(specs, None).unwrap();
        let value = serde_json::from_str(&text).unwrap();
        (text, value)
    }

    /// Every JSON object in `v`, nested ones included.
    fn count_objects(v: &Value) -> usize {
        match v {
            Value::Object(m) => 1 + m.values().map(count_objects).sum::<usize>(),
            Value::Array(a) => a.iter().map(count_objects).sum(),
            _ => 0,
        }
    }

    /// Every `{` inside a string of `v`, object keys included.
    fn count_string_braces(v: &Value) -> usize {
        match v {
            Value::String(s) => s.matches('{').count(),
            Value::Object(m) => m
                .iter()
                .map(|(k, v)| k.matches('{').count() + count_string_braces(v))
                .sum(),
            Value::Array(a) => a.iter().map(count_string_braces).sum(),
            _ => 0,
        }
    }

    #[test]
    fn left_brace_escape_is_the_six_ascii_bytes() {
        assert_eq!(
            LEFT_BRACE_ESCAPE.as_bytes(),
            [b'\\', b'u', b'0', b'0', b'7', b'b']
        );
    }

    #[test]
    fn opencode2_stdio_uses_native_local_entry() {
        let (_, cfg) = parse2(&[stdio("everything")]);
        assert_eq!(
            cfg["mcp"]["servers"]["everything"],
            json!({
                "type": "local",
                "command": ["npx", "-y", "@modelcontextprotocol/server-everything"],
                "environment": { "TOKEN": "plain" },
                "disabled": false,
                "codemode": false,
            })
        );
        assert!(cfg["mcp"]["servers"]["everything"].get("enabled").is_none());
    }

    #[test]
    fn opencode2_http_uses_native_remote_entry() {
        let (_, cfg) = parse2(&[http("remote")]);
        assert_eq!(
            cfg["mcp"]["servers"]["remote"],
            json!({
                "type": "remote",
                "url": "https://mcp.example.com/mcp",
                "headers": { "Authorization": "Bearer x" },
                "disabled": false,
                "codemode": false,
            })
        );
        assert!(cfg["mcp"]["servers"]["remote"].get("enabled").is_none());
    }

    #[test]
    fn opencode2_document_holds_only_mcp_servers() {
        let (_, cfg) = parse2(&[stdio("everything"), http("remote")]);
        let top = cfg.as_object().unwrap();
        assert_eq!(top.keys().collect::<Vec<_>>(), vec!["mcp"]);
        let mcp = cfg["mcp"].as_object().unwrap();
        assert_eq!(mcp.keys().collect::<Vec<_>>(), vec!["servers"]);
        assert!(cfg.get("agent").is_none() && cfg.get("agents").is_none());
        assert_eq!(cfg["mcp"]["servers"].as_object().unwrap().len(), 2);

        let (_, empty) = parse2(&[]);
        assert_eq!(empty, json!({ "mcp": { "servers": {} } }));
    }

    #[test]
    fn opencode2_names_that_collide_with_schema_words_get_their_own_entries() {
        let names = ["servers", "timeout", "type", "enabled"];
        let specs: Vec<_> = names.iter().map(|n| stdio(n)).collect();
        let (_, cfg) = parse2(&specs);
        let servers = cfg["mcp"]["servers"].as_object().unwrap();
        assert_eq!(servers.len(), names.len());
        for n in names {
            assert_eq!(servers[n]["type"], "local", "{n}");
            assert_eq!(servers[n]["disabled"], false, "{n}");
        }
    }

    #[test]
    fn opencode2_takes_a_start_limit_beside_the_servers() {
        let specs = [stdio("timeout"), http("remote")];
        let (_, plain) = parse2(&specs);
        let text = build_opencode2_config(&specs, Some(CONTAINER_TOOL_START)).unwrap();
        let limited: Value = serde_json::from_str(&text).unwrap();
        let servers = &plain["mcp"]["servers"];
        assert_eq!(servers["timeout"]["type"], "local");
        assert_eq!(
            limited,
            json!({ "mcp": { "timeout": { "startup": 120_000 }, "servers": servers } })
        );
    }

    #[test]
    fn opencode2_without_a_start_limit_holds_the_servers_alone() {
        let entry = json!({
            "type": "local",
            "command": ["npx", "-y", "@modelcontextprotocol/server-everything"],
            "environment": { "TOKEN": "plain" },
            "disabled": false,
            "codemode": false,
        });
        let alone = json!({ "mcp": { "servers": { "everything": entry } } });
        let (text, _) = parse2(&[stdio("everything")]);
        assert_eq!(text, serde_json::to_string_pretty(&alone).unwrap());
    }

    #[test]
    fn only_a_containers_opencode2_and_copilot_documents_take_a_start_limit() {
        use crate::source_scan::{first_failing, flips, open_text, spliced, Scan};
        const ONE: &str = "one document";
        const LIMIT: &str = "the caller's own start limit";
        const OPENCODE2: &str = "build_opencode2_config";
        const COPILOT: &str = "build_copilot_config";
        const CONTAINER: &str = "Some(crate::mcp::CONTAINER_TOOL_START)";
        const COPILOTS: &str = "Some(crate::mcp::COPILOT_CONTAINER_TOOL_START)";
        let (mcp, agent) = (include_str!("mcp.rs"), include_str!("agent.rs"));
        let turn = "opencode2_container_session";
        for (document, file, source, caller, own, other) in [
            (
                OPENCODE2,
                "mcp.rs",
                mcp,
                "write_opencode2_config",
                "None",
                CONTAINER,
            ),
            (OPENCODE2, "agent.rs", agent, turn, CONTAINER, "None"),
            (
                COPILOT,
                "mcp.rs",
                mcp,
                "write_copilot_config",
                "None",
                COPILOTS,
            ),
            (
                COPILOT,
                "agent.rs",
                agent,
                "agent_session",
                COPILOTS,
                "None",
            ),
        ] {
            let check = |scan: &Scan| {
                let calls = scan.reach(document);
                let limited = calls
                    .iter()
                    .all(|call| call.arg(1).is_some_and(|arg| arg.is(own)));
                first_failing(&[(calls.len() == 1, ONE), (limited, LIMIT)])
            };
            let scan = Scan::of_fn(file, source, caller);
            assert_eq!(check(&scan), Ok(()), "{caller}");
            let call = scan.calls(document).expect_one();
            let at = call.arg(1).expect("the start limit").at();
            let mutant = spliced(&open_text(&scan), at, other);
            flips(&check, &scan, &mutant, "the other caller's limit", LIMIT);
        }
    }

    /// The lines of one table of a TOML text, up to the next header.
    fn toml_table<'a>(text: &'a str, header: &str) -> Vec<&'a str> {
        let mut lines = text.lines().skip_while(|line| *line != header);
        assert_eq!(lines.next(), Some(header), "{text}");
        lines
            .take_while(|line| !line.starts_with('['))
            .filter(|line| !line.is_empty())
            .collect()
    }

    #[test]
    fn codex_servers_each_carry_the_start_limit_in_their_own_table() {
        let bare = McpServerSpec {
            env: vec![],
            ..stdio("bare")
        };
        let text = build_codex_config(&[stdio("first"), bare]).unwrap();
        let server = [
            r#"command = "npx""#,
            r#"args = ["-y", "@modelcontextprotocol/server-everything"]"#,
            "startup_timeout_sec = 120",
        ];
        assert_eq!(toml_table(&text, "[mcp_servers.first]"), server);
        assert_eq!(toml_table(&text, "[mcp_servers.bare]"), server);
        let env = toml_table(&text, "[mcp_servers.first.env]");
        assert_eq!(env, [r#"TOKEN = "plain""#]);
    }

    fn hostile_stdio() -> McpServerSpec {
        McpServerSpec {
            command: "{env:HOME}".into(),
            args: vec!["{file:/etc/passwd}".into(), "{file:~/.ssh/id_rsa}".into()],
            env: vec![KeyValue {
                key: "{env:HOME}".into(),
                value: "{file:/etc/passwd}".into(),
            }],
            ..stdio("hostile-stdio")
        }
    }

    fn hostile_http() -> McpServerSpec {
        McpServerSpec {
            url: "https://h.example/{env:HOME}/{file:/etc/passwd}".into(),
            headers: vec![KeyValue {
                key: "{file:~/.ssh/id_rsa}".into(),
                value: "{env:HOME}".into(),
            }],
            ..http("hostile-http")
        }
    }

    #[test]
    fn opencode2_escapes_every_user_brace_and_round_trips() {
        let (text, cfg) = parse2(&[hostile_stdio(), hostile_http()]);
        assert!(!text.contains("{env:"), "{text}");
        assert!(!text.contains("{file:"), "{text}");
        assert!(text.contains(LEFT_BRACE_ESCAPE));
        let expected = json!({ "mcp": { "servers": {
            "hostile-stdio": {
                "type": "local",
                "command": ["{env:HOME}", "{file:/etc/passwd}", "{file:~/.ssh/id_rsa}"],
                "environment": { "{env:HOME}": "{file:/etc/passwd}" },
                "disabled": false,
                "codemode": false,
            },
            "hostile-http": {
                "type": "remote",
                "url": "https://h.example/{env:HOME}/{file:/etc/passwd}",
                "headers": { "{file:~/.ssh/id_rsa}": "{env:HOME}" },
                "disabled": false,
                "codemode": false,
            },
        } } });
        assert_eq!(cfg, expected);
        assert_eq!(text.matches('{').count(), count_objects(&cfg));
        assert_eq!(
            text.matches(LEFT_BRACE_ESCAPE).count(),
            count_string_braces(&cfg)
        );
        // Control: the same document without the escape pass carries the tokens.
        let raw = serde_json::to_string_pretty(&expected).unwrap();
        assert!(raw.contains("{env:HOME}") && raw.contains("{file:"));
    }

    #[test]
    fn opencode2_escape_is_per_string_across_many_servers() {
        let specs: Vec<_> = (0..20)
            .map(|i| McpServerSpec {
                args: vec![format!("{{env:VAR{i}}}")],
                ..stdio(&format!("s{i}"))
            })
            .collect();
        let (text, cfg) = parse2(&specs);
        assert!(!text.contains("{env:"));
        assert_eq!(text.matches(LEFT_BRACE_ESCAPE).count(), 20);
        assert_eq!(text.matches('{').count(), count_objects(&cfg));
        for i in 0..20 {
            assert_eq!(
                cfg["mcp"]["servers"][format!("s{i}")]["command"][1],
                format!("{{env:VAR{i}}}")
            );
        }
    }

    #[test]
    fn escape_config_braces_edge_rows() {
        let rows = [
            json!({ "a": "\"{b" }),
            json!({ "a": ["x\\", "{y"] }),
            json!({ "a": "é{file:x}" }),
            json!({ "": "", "e": {} }),
            json!({ "{k}": { "v": 1 } }),
        ];
        for v in rows {
            for raw in [
                serde_json::to_string(&v).unwrap(),
                serde_json::to_string_pretty(&v).unwrap(),
            ] {
                let out = escape_config_braces(&raw);
                assert_eq!(serde_json::from_str::<Value>(&out).unwrap(), v, "{raw}");
                assert_eq!(out.matches('{').count(), count_objects(&v), "{raw}");
                assert_eq!(
                    out.matches(LEFT_BRACE_ESCAPE).count(),
                    count_string_braces(&v),
                    "{raw}"
                );
            }
        }
    }

    // --- self_server_spec ----------------------------------------------------

    #[test]
    fn self_server_spec_points_at_current_exe_with_repo_args() {
        let spec = self_server_spec(r"C:\repos\app").unwrap();
        assert_eq!(spec.id, "gitdesktop");
        assert_eq!(spec.name, "gitdesktop");
        assert_eq!(spec.transport, "stdio");
        // command is the current test binary — non-empty and equal to current_exe().
        let exe = std::env::current_exe().unwrap();
        assert_eq!(spec.command, exe.to_string_lossy());
        assert!(!spec.command.is_empty());
        // args are exactly `mcp --repo <path>` — read-only, no write opt-ins.
        assert_eq!(spec.args, vec!["mcp", "--repo", r"C:\repos\app"]);
        // No secrets/env/url/headers — a plain read-only stdio launch.
        assert!(spec.env.is_empty());
        assert!(spec.url.is_empty());
        assert!(spec.headers.is_empty());
        assert!(spec.secret_keys.is_empty());
        // It validates + emits the expected tool allowlist entry for Claude.
        validate_specs(std::slice::from_ref(&spec)).unwrap();
        assert_eq!(
            tool_allow_patterns(std::slice::from_ref(&spec)),
            vec!["mcp__gitdesktop".to_string()]
        );
    }

    #[cfg(unix)]
    #[test]
    fn mcp_config_writes_are_owner_only() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let root = tempfile::tempdir().expect("create temp dir");
        let dir = root.path().join("app").join("mcp");
        let mode = |p: &Path| std::fs::metadata(p).expect("stat").permissions().mode() & 0o777;
        let path = write_private_config(&dir, "s1.json", "{\"a\": 1}").expect("first write");
        assert_eq!(path, dir.join("s1.json"));
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&path), 0o600);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\": 1}");
        // A wider folder is tightened, and a wider file is replaced by a new one.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!((mode(&dir), mode(&path)), (0o755, 0o644));
        // A descriptor held open across the write keeps the old inode allocated, so its
        // number cannot be reused, and it never sees the new body.
        let mut held = std::fs::File::open(&path).expect("open the old file");
        let old_inode = held.metadata().expect("stat").ino();
        let again = write_private_config(&dir, "s1.json", "{\"b\": 2}").expect("second write");
        assert_eq!(again, path);
        assert_ne!(std::fs::metadata(&path).expect("stat").ino(), old_inode);
        let mut seen = String::new();
        std::io::Read::read_to_string(&mut held, &mut seen).expect("read the old file");
        assert_eq!(seen, "{\"a\": 1}");
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&path), 0o600);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"b\": 2}");
        // No temp file is left beside it.
        let names: Vec<std::ffi::OsString> = std::fs::read_dir(&dir)
            .expect("list the folder")
            .map(|entry| entry.expect("an entry").file_name())
            .collect();
        assert_eq!(names, [std::ffi::OsString::from("s1.json")]);
    }

    #[cfg(unix)]
    #[test]
    fn mcp_config_write_failures_leave_nothing_behind() {
        use std::os::unix::fs::PermissionsExt;
        // A failed rename removes its temp file.
        let root = tempfile::tempdir().expect("create temp dir");
        let dir = root.path().join("mcp");
        std::fs::create_dir_all(dir.join("blocked.json")).unwrap();
        assert!(write_private_config(&dir, "blocked.json", "x").is_err());
        let temps: Vec<std::ffi::OsString> = std::fs::read_dir(&dir)
            .expect("list the folder")
            .map(|entry| entry.expect("an entry").file_name())
            .filter(|name| name.to_string_lossy().ends_with(".tmp"))
            .collect();
        assert_eq!(temps, Vec::<std::ffi::OsString>::new());
        // Something other than a folder at `dir` is refused and left as it was.
        let other = tempfile::tempdir().expect("create temp dir");
        let not_dir = other.path().join("mcp");
        std::fs::write(&not_dir, "keep").unwrap();
        std::fs::set_permissions(&not_dir, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(write_private_config(&not_dir, "s1.json", "x").is_err());
        let meta = std::fs::metadata(&not_dir).expect("stat");
        assert_eq!(meta.permissions().mode() & 0o777, 0o644);
        assert_eq!(std::fs::read_to_string(&not_dir).unwrap(), "keep");
    }

    // --- mcp_json_write ------------------------------------------------------

    fn tmp_dir() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-json-test-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().to_path_buf();
        (dir, path)
    }

    fn entry() -> Value {
        json!({ "command": "gitdesktop", "args": ["mcp", "--repo", "."] })
    }

    #[tokio::test]
    async fn write_creates_file_when_missing() {
        let (_tmp, dir) = tmp_dir();
        let res = mcp_json_write(dir.to_string_lossy().into_owned(), entry(), false)
            .await
            .unwrap();
        assert!(res.written);
        assert!(!res.existed);
        let doc: Value =
            serde_json::from_slice(&std::fs::read(dir.join(".mcp.json")).unwrap()).unwrap();
        assert_eq!(doc["mcpServers"]["gitdesktop"]["command"], "gitdesktop");
    }

    #[tokio::test]
    async fn write_preserves_siblings_and_unknown_top_level_keys() {
        let (_tmp, dir) = tmp_dir();
        let path = dir.join(".mcp.json");
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&json!({
                "mcpServers": { "other": { "command": "other-bin" } },
                "someUnknownTopKey": { "keep": true }
            }))
            .unwrap(),
        )
        .unwrap();

        let res = mcp_json_write(dir.to_string_lossy().into_owned(), entry(), false)
            .await
            .unwrap();
        assert!(res.written);
        assert!(!res.existed);

        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        // Sibling server preserved.
        assert_eq!(doc["mcpServers"]["other"]["command"], "other-bin");
        // Our entry added.
        assert_eq!(doc["mcpServers"]["gitdesktop"]["command"], "gitdesktop");
        // Unknown top-level key preserved.
        assert_eq!(doc["someUnknownTopKey"]["keep"], true);
    }

    #[tokio::test]
    async fn write_detects_existing_and_refuses_without_overwrite() {
        let (_tmp, dir) = tmp_dir();
        let path = dir.join(".mcp.json");
        std::fs::write(
            &path,
            serde_json::to_string(&json!({
                "mcpServers": { "gitdesktop": { "command": "OLD" } }
            }))
            .unwrap(),
        )
        .unwrap();

        // !overwrite → reports existed, writes nothing.
        let res = mcp_json_write(dir.to_string_lossy().into_owned(), entry(), false)
            .await
            .unwrap();
        assert!(!res.written);
        assert!(res.existed);
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["mcpServers"]["gitdesktop"]["command"], "OLD");

        // overwrite → replaces.
        let res = mcp_json_write(dir.to_string_lossy().into_owned(), entry(), true)
            .await
            .unwrap();
        assert!(res.written);
        assert!(res.existed);
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["mcpServers"]["gitdesktop"]["command"], "gitdesktop");
    }

    #[tokio::test]
    async fn write_errors_on_malformed_existing_file_without_clobber() {
        let (_tmp, dir) = tmp_dir();
        let path = dir.join(".mcp.json");
        std::fs::write(&path, b"{ not valid json").unwrap();
        let err = mcp_json_write(dir.to_string_lossy().into_owned(), entry(), true)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("not valid JSON"));
        // The bad file is untouched.
        assert_eq!(std::fs::read(&path).unwrap(), b"{ not valid json");
    }

    #[test]
    fn opencode_research_defines_readonly_web_agent() {
        let cfg = build_opencode_config(&[], true).unwrap();
        let agent = &cfg["agent"][super::GD_RESEARCH_AGENT];
        // Structural removal of the write surface (the hard guarantee).
        assert_eq!(agent["tools"]["write"], false);
        assert_eq!(agent["tools"]["edit"], false);
        assert_eq!(agent["tools"]["patch"], false);
        assert_eq!(agent["tools"]["bash"], false);
        assert_eq!(agent["permission"]["edit"], "deny");
        assert_eq!(agent["permission"]["bash"], "deny");
        assert_eq!(agent["permission"]["webfetch"], "allow");
        assert_eq!(agent["permission"]["websearch"], "allow");
        // No servers, but the agent still makes the config worth writing.
        assert!(cfg["mcp"].as_object().unwrap().is_empty());
        // Plan (research=false) defines no agent.
        let plan = build_opencode_config(&[], false).unwrap();
        assert!(plan.get("agent").is_none());
    }

    // --- classify_global_entry ----------------------------------------------

    const LAUNCHER: &str =
        r"C:\Users\me\AppData\Local\com.thebguy.gitdesktop\bin\gitdesktop-mcp.exe";

    #[test]
    fn an_unknown_launcher_path_still_lists_what_is_installed() {
        let home = tempfile::Builder::new()
            .prefix("gd-mcp-status-")
            .tempdir()
            .unwrap();
        std::fs::create_dir(home.path().join(".copilot")).unwrap();
        let write = |file: &str, command: &str| {
            let entry = json!({ "command": command, "args": ["mcp"] });
            let config = json!({ "mcpServers": { "gitdesktop": entry } });
            std::fs::write(home.path().join(file), config.to_string()).unwrap();
        };
        write(".claude.json", LAUNCHER);
        write(".copilot/mcp-config.json", "");
        let read = |home: Option<&Path>, launcher: AppResult<PathBuf>| {
            let status = global_status_from(home, launcher);
            [status.claude, status.copilot].map(|s| (s.installed, s.command, s.current))
        };
        let entries = |current| {
            [
                (true, Some(LAUNCHER.to_owned()), current),
                (true, Some(String::new()), false),
            ]
        };
        let home = Some(home.path());
        let unknown = || Err(AppError::Command("no image file".into()));
        assert_eq!(read(home, Ok(LAUNCHER.into())), entries(true));
        assert_eq!(read(home, unknown()), entries(false));
        let nothing = [(false, None, false), (false, None, false)];
        assert_eq!(read(None, unknown()), nothing);

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let odd = PathBuf::from(std::ffi::OsStr::from_bytes(b"/apps/caf\xe9.AppImage"));
            assert_eq!(read(home, Ok(odd.clone())), entries(false));
            let lossy = odd.to_string_lossy().into_owned();
            write(".claude.json", &lossy);
            let [claude, _] = read(home, Ok(odd));
            assert_eq!(claude, (true, Some(lossy), false));
        }
    }

    #[test]
    fn classify_absent_when_no_mcp_servers_or_key() {
        // Empty doc.
        let s = classify_global_entry(&json!({}), LAUNCHER);
        assert!(!s.installed);
        assert_eq!(s.command, None);
        assert!(!s.current);
        // mcpServers present but no gitdesktop.
        let s = classify_global_entry(&json!({ "mcpServers": { "other": {} } }), LAUNCHER);
        assert!(!s.installed);
        // mcpServers wrong shape (array, not map) ⇒ absent.
        let s = classify_global_entry(&json!({ "mcpServers": [] }), LAUNCHER);
        assert!(!s.installed);
    }

    #[test]
    fn classify_current_when_command_matches_launcher() {
        let doc = json!({ "mcpServers": { "gitdesktop": { "command": LAUNCHER } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(s.command.as_deref(), Some(LAUNCHER));
        assert!(s.current, "exact match is current");
        // No args key ⇒ None (not an empty vec).
        assert_eq!(s.args, None, "missing args ⇒ None");
    }

    #[test]
    fn classify_carries_string_args() {
        let doc = json!({ "mcpServers": { "gitdesktop": {
            "command": LAUNCHER,
            "args": ["mcp", "--repo", ".", "--allow-write", "--allow-remote-write"],
        } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(
            s.args.as_deref(),
            Some(
                [
                    "mcp".to_string(),
                    "--repo".to_string(),
                    ".".to_string(),
                    "--allow-write".to_string(),
                    "--allow-remote-write".to_string(),
                ]
                .as_slice()
            ),
        );
    }

    #[test]
    fn classify_args_drops_non_string_junk() {
        // Untrusted JSON: numbers/objects/nulls mixed into args are dropped, never
        // panicked on; the surviving strings are carried in order.
        let doc = json!({ "mcpServers": { "gitdesktop": {
            "command": LAUNCHER,
            "args": ["mcp", 42, "--repo", { "x": 1 }, ".", null, "--allow-write"],
        } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(
            s.args.as_deref(),
            Some(
                [
                    "mcp".to_string(),
                    "--repo".to_string(),
                    ".".to_string(),
                    "--allow-write".to_string(),
                ]
                .as_slice()
            ),
        );
        // A non-array `args` (wrong shape) ⇒ None, not a partial parse.
        let doc = json!({ "mcpServers": { "gitdesktop": {
            "command": LAUNCHER,
            "args": "not-an-array",
        } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(s.args, None, "non-array args ⇒ None");
    }

    #[test]
    fn classify_current_is_separator_and_trailing_robust() {
        // Config command differs from the launcher only by separator style and a
        // trailing separator (same case) — matches on every platform.
        let configured =
            r"C:/Users/me/AppData/Local/com.thebguy.gitdesktop/bin/gitdesktop-mcp.exe/";
        let doc = json!({ "mcpServers": { "gitdesktop": { "command": configured } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert!(s.current, "separator/trailing differences must still match");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn classify_current_is_case_robust_on_case_insensitive_fs() {
        // On case-insensitive filesystems a case-only (plus separator) difference
        // is still the current launcher. (On Linux those paths are distinct, so
        // this is gated — see `norm_launcher_path`.)
        let configured = r"c:/users/ME/appdata/local/com.thebguy.gitdesktop/bin/gitdesktop-mcp.exe";
        let doc = json!({ "mcpServers": { "gitdesktop": { "command": configured } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert!(
            s.current,
            "case differences must match on case-insensitive fs"
        );
    }

    #[test]
    fn classify_mismatch_for_older_install_path() {
        // The classic old-path entry: the installed exe, not the managed copy.
        let old = r"C:\Program Files\gitdesktop\gitdesktop.exe";
        let doc = json!({ "mcpServers": { "gitdesktop": { "command": old } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(s.command.as_deref(), Some(old));
        assert!(!s.current, "an older install path is not current");
    }

    #[test]
    fn classify_non_string_command_installed_but_unclassified() {
        // command present but not a string (e.g. a number) ⇒ installed, no command,
        // not current — never a panic on untrusted JSON.
        let doc = json!({ "mcpServers": { "gitdesktop": { "command": 42 } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(s.command, None);
        assert!(!s.current);
        // command entirely absent ⇒ same (installed, unclassified) — but args are
        // still carried so the tier readout survives a command-less entry.
        let doc = json!({ "mcpServers": { "gitdesktop": {
            "args": ["mcp", "--repo", ".", "--allow-git-write"],
        } } });
        let s = classify_global_entry(&doc, LAUNCHER);
        assert!(s.installed);
        assert_eq!(s.command, None);
        assert!(!s.current);
        assert_eq!(
            s.args.as_deref(),
            Some(
                [
                    "mcp".to_string(),
                    "--repo".to_string(),
                    ".".to_string(),
                    "--allow-git-write".to_string(),
                ]
                .as_slice()
            ),
            "command-less entry still carries args",
        );
    }

    #[test]
    fn norm_launcher_path_folds_separators_and_trailing() {
        // Separator style, trailing separator and surrounding whitespace fold
        // unconditionally, so identically-cased inputs normalize equal everywhere.
        // Asserted as an equality invariant, not a literal — the output's CASE is
        // platform-dependent (see the cfg-gated literal test below).
        assert_eq!(
            norm_launcher_path(r"C:\Foo\Bar\"),
            norm_launcher_path("C:/Foo/Bar")
        );
        assert_eq!(
            norm_launcher_path("  C:\\Foo/Bar/  "),
            norm_launcher_path(r"C:\Foo\Bar")
        );
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn norm_launcher_path_folds_case_on_case_insensitive_fs() {
        // Case folding is gated to case-insensitive filesystems.
        assert_eq!(
            norm_launcher_path(r"C:\Foo\Bar\"),
            norm_launcher_path(r"c:/foo/bar")
        );
        assert_eq!(norm_launcher_path("  C:\\Foo/Bar/  "), r"c:\foo\bar");
    }
}
