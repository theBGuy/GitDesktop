//! Resolves a session's MCP server ids from settings, every turn.

use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Map, Value};

use super::contract::{Agent, Capabilities, Isolation, SessionRecord, AGENTS_ID, CAN_ASK};
use super::door::{Door, SERVER_NAME};
use super::driver::ResolvedMcp;
use super::redact::filled_in;
use crate::error::{AppError, AppResult};
use crate::mcp::{KeyValue, McpServerSpec};

type Settings = Map<String, Value>;

// ----------------------------------------------------------------- settings

/// The page's store truncates settings.json and then fills it, so an empty or half-written
/// file can be another window's save in progress.
const READ_ATTEMPTS: usize = 5;
const READ_PAUSE: Duration = Duration::from_millis(40);

/// The settings object of settings.json. Unlike `app_store`, a file that can't be read is an
/// error here: defaults would run the turn without the servers and rules the user set.
pub(super) async fn read_settings() -> Result<Settings, Unreadable> {
    let path = settings_path()?;
    settings_from(|| tokio::fs::read(&path)).await
}

/// Why the settings can't be read. Neither cause quotes the file: it holds header and variable
/// values.
#[derive(Debug)]
pub(super) enum Unreadable {
    /// The file can't be opened, which often passes.
    Closed(String),
    /// What it says can't be settings.
    Damaged(String),
}

impl From<Unreadable> for AppError {
    fn from(why: Unreadable) -> Self {
        let (Unreadable::Closed(cause) | Unreadable::Damaged(cause)) = why;
        settings_error(cause)
    }
}

/// Always an error in tests, so none of them can reach the user's own file.
fn settings_path() -> Result<PathBuf, Unreadable> {
    let none = |why: &str| Unreadable::Closed(why.into());
    if cfg!(test) {
        return Err(none("tests have no settings file"));
    }
    let data = dirs::data_dir().ok_or_else(|| none("no app data folder"))?;
    Ok(data
        .join(crate::local_prs::APP_IDENTIFIER)
        .join(format!("{}settings.json", super::manager::store_prefix())))
}

fn settings_error(cause: impl std::fmt::Display) -> AppError {
    AppError::Command(format!(
        "Couldn't read your settings, so this turn didn't start. Try again. ({cause})"
    ))
}

pub(super) async fn settings_from<F, R>(mut read: F) -> Result<Settings, Unreadable>
where
    F: FnMut() -> R,
    R: Future<Output = std::io::Result<Vec<u8>>>,
{
    let mut attempt = 1;
    let damaged = |why: &str| Unreadable::Damaged(why.into());
    let file: Value = loop {
        let why = match read().await {
            // Parsed to `Value` only: serde's errors about a typed field quote what they found.
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(value) => break value,
                Err(e) => Unreadable::Damaged(json_cause(&e)),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
            Err(e) => Unreadable::Closed(e.to_string()),
        };
        if attempt == READ_ATTEMPTS {
            return Err(why);
        }
        attempt += 1;
        tokio::time::sleep(READ_PAUSE).await;
    };
    let Value::Object(mut file) = file else {
        return Err(damaged("settings.json isn't an object"));
    };
    match file.remove("settings") {
        None => Ok(Map::new()),
        Some(Value::Object(settings)) => Ok(settings),
        Some(_) => Err(damaged("\"settings\" isn't an object")),
    }
}

fn json_cause(error: &serde_json::Error) -> String {
    use serde_json::error::Category;
    let what = match error.classify() {
        Category::Eof => "the file ends too early",
        Category::Syntax => "the file isn't valid JSON",
        Category::Io | Category::Data => "the file can't be read as JSON",
    };
    let (line, column) = (error.line(), error.column());
    format!("{what}, at line {line} column {column}")
}

/// The user's own instructions, "" when there are none.
pub(super) fn global_instructions(settings: &Settings) -> AppResult<&str> {
    match settings.get("globalInstructions") {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(text)) => Ok(text),
        Some(_) => Err(settings_error("\"globalInstructions\" isn't text")),
    }
}

/// On unless the user switched it off. Anything but a switch is no yes.
pub(super) fn is_on(setting: Option<&Value>) -> bool {
    match setting {
        None | Some(Value::Null) => true,
        Some(Value::Bool(on)) => *on,
        Some(_) => false,
    }
}

/// Whether agents may ask other agents.
pub(super) fn lets_agents_ask(settings: &Settings) -> bool {
    is_on(settings.get("letAgentsAskAgents"))
}

// ----------------------------------------------------------------- servers

/// The picked servers this turn can use, in the settings' order, with their secrets filled
/// in, and then our own when the session's agent may ask others. A container gets the same
/// list without ours. `can` = what is known of the agent.
pub(super) async fn resolve(
    record: &SessionRecord,
    can: Option<&Capabilities>,
    door: &Door,
) -> AppResult<Vec<ResolvedMcp>> {
    if record.mcp_servers.is_empty() {
        return Ok(Vec::new());
    }
    known_agent(record.agent)?;
    resolve_in(read_settings().await?, record, can, door).await
}

async fn resolve_in(
    settings: Settings,
    record: &SessionRecord,
    can: Option<&Capabilities>,
    door: &Door,
) -> AppResult<Vec<ResolvedMcp>> {
    let (ids, agent) = (record.mcp_servers.clone(), record.agent);
    let gets_ours = may_ask_others(&settings, record, can);
    let keys = repo_keys(&record.repo_path).await?;
    // The keychain blocks.
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let read_secret = crate::secrets::read_mcp_secret;
        resolve_from(&settings, &keys, &ids, agent, read_secret)
    })
    .await
    .map_err(|e| AppError::Command(format!("Couldn't read this session's MCP servers. {e}")))??;
    match gets_ours {
        true => with_ours(picked, door, &record.id),
        false => Ok(picked),
    }
}

/// Whether the user lets this session's agent ask others, and it can. In a container our helper
/// neither runs nor reaches the app; an agent without a live connection raises no request the
/// user could answer; and a side chat asks nobody, so nothing asks on in a chain.
fn may_ask_others(settings: &Settings, record: &SessionRecord, can: Option<&Capabilities>) -> bool {
    record.mcp_servers.iter().any(|id| id == AGENTS_ID)
        && record.isolation == Isolation::Host
        && CAN_ASK.contains(&record.agent)
        && !record.is_side_chat()
        && lets_agents_ask(settings)
        && can.is_none_or(|can| can.live)
}

/// Two servers of one name would be one to the agent's CLI, and a request says only the name.
fn with_ours(
    mut servers: Vec<ResolvedMcp>,
    door: &Door,
    session_id: &str,
) -> AppResult<Vec<ResolvedMcp>> {
    let taken = servers.iter().map(|server| &server.0.name);
    if let Some(name) = taken
        .into_iter()
        .find(|name| name.eq_ignore_ascii_case(SERVER_NAME))
    {
        return Err(AppError::Command(format!(
            "MCP server \"{name}\" has a name GitDesktop uses itself. Rename it in Settings → MCP servers."
        )));
    }
    servers.push(door.server_for(session_id)?);
    Ok(servers)
}

/// The ids a new session starts with: our own where the user lets `agent` ask others, then those
/// switched on in this repository that it can use. The page's own list (`composer/Tools.tsx`)
/// follows the same rule.
pub(super) async fn defaults(repo_path: &str, agent: Agent) -> AppResult<Vec<String>> {
    let settings = read_settings().await?;
    let keys = repo_keys(repo_path).await?;
    defaults_from(&settings, &keys, agent)
}

fn defaults_from(settings: &Settings, keys: &[String], agent: Agent) -> AppResult<Vec<String>> {
    let has_ours = CAN_ASK.contains(&agent) && lets_agents_ask(settings);
    let ours = has_ours.then(|| AGENTS_ID.to_owned()).into_iter();
    let stored = match settings.get("mcpServers") {
        None | Some(Value::Null) => return Ok(ours.collect()),
        Some(Value::Array(stored)) => stored,
        Some(_) => return Err(settings_error("\"mcpServers\" isn't a list")),
    };
    let servers = stored.iter().filter_map(Value::as_object);
    let on = servers.filter(|server| {
        let usable = agent != Agent::Codex || transport(server) == "stdio";
        let usable = usable && !has_our_id(server);
        let is_on = match own_state(server, keys) {
            Some(state) => state == "on",
            None => server.get("enabled") == Some(&Value::Bool(true)),
        };
        usable && is_on && is_offered(server, keys)
    });
    let ids = on.filter_map(|server| server.get("id")?.as_str().map(str::to_owned));
    Ok(ours.chain(ids).collect())
}

fn known_agent(agent: Agent) -> AppResult<()> {
    match agent {
        Agent::Unknown => Err(AppError::InvalidArgument(
            "this session's agent isn't one this version knows".into(),
        )),
        _ => Ok(()),
    }
}

/// What a stored scope or override may name this repository by, the preferred one last: the
/// path as given, then the identity every worktree of it shares.
async fn repo_keys(repo_path: &str) -> AppResult<Vec<String>> {
    let identity = crate::git::repo::repo_identity(repo_path).await?;
    let mut keys = vec![repo_path.to_owned()];
    if identity != repo_path {
        keys.push(identity);
    }
    Ok(keys)
}

fn resolve_from(
    settings: &Settings,
    keys: &[String],
    ids: &[String],
    agent: Agent,
    read_secret: impl Fn(&str, &str) -> AppResult<Option<String>>,
) -> AppResult<Vec<ResolvedMcp>> {
    let stored = match settings.get("mcpServers") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(stored)) => stored,
        Some(_) => return Err(settings_error("\"mcpServers\" isn't a list")),
    };
    let mut specs = Vec::new();
    for server in stored.iter().filter_map(Value::as_object) {
        let Some(id) = server.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !ids.iter().any(|picked| picked == id)
            || has_our_id(server)
            || !is_offered(server, keys)
            || (agent == Agent::Codex && transport(server) != "stdio")
        {
            continue;
        }
        let mut spec = read_spec(server, id)?;
        fill_secrets(&mut spec, &read_secret)?;
        specs.push(spec);
    }
    // Reads no keychain: `fill_secrets` left no secret key that an entry has.
    crate::mcp::validate_specs(&specs)?;
    Ok(specs.into_iter().map(ResolvedMcp).collect())
}

/// One written into the file by hand. It would pass for ours, whose calls are answered by
/// other rules.
fn has_our_id(server: &Settings) -> bool {
    server.get("id").and_then(Value::as_str) == Some(AGENTS_ID)
}

/// In scope for this repository and not switched off in it. `enabled` doesn't count: it is
/// the default for new sessions, and the user already picked this server for this one.
fn is_offered(server: &Settings, keys: &[String]) -> bool {
    let scope = match server.get("scope") {
        None | Some(Value::Null) => "",
        Some(Value::String(scope)) => scope.trim(),
        Some(_) => return false,
    };
    if !matches!(scope, "" | "global") {
        return keys.iter().any(|key| key == scope);
    }
    own_state(server, keys) != Some("off")
}

/// What this repository says of a server every repository has. One of a single repository
/// follows its own switch alone.
fn own_state<'a>(server: &'a Settings, keys: &[String]) -> Option<&'a str> {
    let scope = server.get("scope").and_then(Value::as_str);
    if !matches!(scope.unwrap_or_default().trim(), "" | "global") {
        return None;
    }
    let overrides = server.get("repoOverrides").and_then(Value::as_object)?;
    keys.iter()
        .rev()
        .filter_map(|key| overrides.get(key)?.as_str())
        .find(|state| matches!(*state, "on" | "optional" | "off"))
}

fn transport(server: &Settings) -> &'static str {
    match server.get("transport").and_then(Value::as_str) {
        Some("http") => "http",
        _ => "stdio",
    }
}

/// Field by field, so an error names the server and the field and never what it holds.
fn read_spec(server: &Settings, id: &str) -> AppResult<McpServerSpec> {
    let name = server
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| field_error(id, "name"))?;
    macro_rules! field {
        ($key:literal, $read:expr) => {
            match server.get($key) {
                None => Default::default(),
                Some(value) => $read(value).ok_or_else(|| field_error(name, $key))?,
            }
        };
    }
    Ok(McpServerSpec {
        id: id.to_owned(),
        name: name.to_owned(),
        transport: transport(server).to_owned(),
        command: field!("command", text),
        args: field!("args", texts),
        env: field!("env", pairs),
        url: field!("url", text),
        headers: field!("headers", pairs),
        secret_keys: field!("secretKeys", texts),
    })
}

fn field_error(server: &str, field: &str) -> AppError {
    AppError::Command(format!(
        "MCP server \"{server}\": its \"{field}\" can't be read. Fix it in Settings → MCP servers."
    ))
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn texts(value: &Value) -> Option<Vec<String>> {
    value.as_array()?.iter().map(text).collect()
}

fn pairs(value: &Value) -> Option<Vec<KeyValue>> {
    let pair = |entry: &Value| {
        Some(KeyValue {
            key: text(entry.get("key")?)?,
            value: text(entry.get("value")?)?,
        })
    };
    value.as_array()?.iter().map(pair).collect()
}

/// Puts the keychain's values in, then renames `secret_keys`, so nobody downstream looks one
/// up again and `redact` still knows which values are secret.
fn fill_secrets(
    spec: &mut McpServerSpec,
    read_secret: impl Fn(&str, &str) -> AppResult<Option<String>>,
) -> AppResult<()> {
    let secret_keys = std::mem::take(&mut spec.secret_keys);
    let entries = if spec.transport == "stdio" {
        &mut spec.env
    } else {
        &mut spec.headers
    };
    for entry in entries.iter_mut().filter(|e| secret_keys.contains(&e.key)) {
        entry.value = read_secret(&spec.id, &entry.key)?.ok_or_else(|| {
            AppError::Command(format!(
                "MCP server \"{}\": secret \"{}\" isn't set. Add it in Settings → MCP servers.",
                spec.name, entry.key
            ))
        })?;
    }
    spec.secret_keys = secret_keys.iter().map(|k| filled_in(k)).collect();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};
    use crate::live::redact::{redact, Part, Secrets};
    use serde_json::json;
    use std::cell::Cell;
    use std::path::Path;

    const SECRET: &str = "s3cret-value";
    const PATH_KEY: &str = r"C:\repos\app";
    const IDENTITY: &str = "C:/repos/app/.git";

    fn no_secret(_: &str, _: &str) -> AppResult<Option<String>> {
        panic!("looked a secret up")
    }

    fn settings(servers: Value) -> Settings {
        Map::from_iter([("mcpServers".to_owned(), servers)])
    }

    /// A server as the app stores it; an older one has no `scope`.
    fn stdio(id: &str) -> Value {
        json!({
            "id": id, "name": id, "description": "d", "enabled": false, "transport": "stdio",
            "command": "npx", "args": ["-y", "server"], "env": [], "url": "", "headers": [],
            "secretKeys": [],
        })
    }

    fn http(id: &str) -> Value {
        let server = with(&stdio(id), "transport", json!("http"));
        with(&server, "url", json!("https://example.com/mcp"))
    }

    fn with(server: &Value, field: &str, value: Value) -> Value {
        let mut server = server.clone();
        server[field] = value;
        server
    }

    /// The page's own rule: `isServerDefaultOn` and `mcpServerUsableBy` in its settings.
    #[test]
    fn a_new_session_starts_with_what_is_on_in_its_repository() {
        let on = |server: Value| with(&server, "enabled", json!(true));
        let of = |server: Value, key: &str, state: &str| {
            with(&server, "repoOverrides", json!({ key: state }))
        };
        let here = |server: Value| with(&server, "scope", json!(IDENTITY));
        let servers = json!([
            on(stdio("on")),
            stdio("not-on"),
            of(stdio("on-here"), IDENTITY, "on"),
            of(on(stdio("optional-here")), PATH_KEY, "optional"),
            of(on(stdio("off-here")), PATH_KEY, "off"),
            on(here(stdio("only-here"))),
            here(stdio("only-here-not-on")),
            // One of a single repository has no say of others.
            of(here(stdio("override-ignored")), IDENTITY, "on"),
            on(with(&stdio("elsewhere"), "scope", json!("C:/other/.git"))),
            on(http("http")),
        ]);
        let defaults = |agent| defaults_from(&settings(servers.clone()), &keys(), agent).unwrap();
        let on = [AGENTS_ID, "on", "on-here", "only-here", "http"];
        assert_eq!(defaults(Agent::Claude), on);
        assert_eq!(defaults(Agent::Codex), on[..4]);
    }

    #[test]
    fn a_new_session_can_ask_others_unless_the_user_switched_that_off() {
        let defaults = |settings: Value, agent| {
            let Value::Object(settings) = settings else {
                panic!("not an object")
            };
            defaults_from(&settings, &keys(), agent).unwrap()
        };
        for settings in [
            json!({}),
            json!({ "mcpServers": null }),
            json!({ "mcpServers": [] }),
        ] {
            for agent in CAN_ASK {
                assert_eq!(defaults(settings.clone(), agent), [AGENTS_ID], "{settings}");
            }
            assert!(defaults(settings, Agent::Unknown).is_empty());
        }
        for (setting, is_on) in [
            (json!(true), true),
            (json!(false), false),
            (json!(1), false),
        ] {
            let settings = json!({ "letAgentsAskAgents": setting });
            let found = defaults(settings, Agent::Claude);
            assert_eq!(!found.is_empty(), is_on, "{setting}");
        }
    }

    fn keys() -> Vec<String> {
        vec![PATH_KEY.into(), IDENTITY.into()]
    }

    fn resolved(servers: Value, ids: &[&str], agent: Agent) -> AppResult<Vec<ResolvedMcp>> {
        let ids: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
        resolve_from(&settings(servers), &keys(), &ids, agent, no_secret)
    }

    fn names(servers: Value, ids: &[&str], agent: Agent) -> Vec<String> {
        let servers = resolved(servers, ids, agent).unwrap();
        servers.into_iter().map(|server| server.0.id).collect()
    }

    /// The error's text, which must never hold the secret.
    fn message<T>(result: AppResult<T>) -> String {
        let text = result.err().expect("expected an error").to_string();
        assert!(!text.contains(SECRET), "{text}");
        text
    }

    // ------------------------------------------------------------- settings

    async fn read_file(path: &Path) -> AppResult<Settings> {
        Ok(settings_from(|| tokio::fs::read(path)).await?)
    }

    #[tokio::test]
    async fn a_missing_file_or_settings_key_is_empty_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(read_file(&path).await.unwrap(), Map::new());
        std::fs::write(&path, r#"{"other":1}"#).unwrap();
        assert_eq!(read_file(&path).await.unwrap(), Map::new());
        std::fs::write(&path, r#"{"settings":{"globalInstructions":"g"}}"#).unwrap();
        let read = read_file(&path).await.unwrap();
        assert_eq!(global_instructions(&read).unwrap(), "g");
    }

    #[tokio::test]
    async fn a_file_that_stays_unreadable_is_an_error_without_its_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        for (body, cause) in [
            ("", "the file ends too early, at line 1 column 0"),
            (
                r#"{"settings":{"token":"s3cret-value""#,
                "the file ends too early, at line 1 column 35",
            ),
            (
                r#"{"settings": s3cret-value}"#,
                "the file isn't valid JSON, at line 1 column 14",
            ),
            (r#"["s3cret-value"]"#, "settings.json isn't an object"),
            (
                r#"{"settings":["s3cret-value"]}"#,
                "\"settings\" isn't an object",
            ),
            (
                r#"{"settings":"s3cret-value"}"#,
                "\"settings\" isn't an object",
            ),
        ] {
            std::fs::write(&path, body).unwrap();
            let expected = format!(
                "Couldn't read your settings, so this turn didn't start. Try again. ({cause})"
            );
            assert_eq!(message(read_file(&path).await), expected);
        }
    }

    #[tokio::test]
    async fn a_save_in_progress_and_a_file_somebody_holds_are_waited_for() {
        let reads = Cell::new(0);
        let count = || reads.replace(reads.get() + 1);
        let whole = br#"{"settings":{"globalInstructions":"g"}}"#;
        let read = settings_from(|| {
            std::future::ready(Ok(match count() {
                0 => Vec::new(),
                1 => whole[..20].to_vec(),
                _ => whole.to_vec(),
            }))
        });
        assert_eq!(global_instructions(&read.await.unwrap()).unwrap(), "g");
        assert_eq!(reads.replace(0), 3);

        let read = settings_from(|| {
            count();
            std::future::ready(Ok(Vec::new()))
        });
        message(read.await.map_err(AppError::from));
        assert_eq!(reads.replace(0), READ_ATTEMPTS);

        let read = settings_from(|| {
            count();
            std::future::ready(Err(std::io::ErrorKind::PermissionDenied.into()))
        });
        let read = read.await.map_err(AppError::from);
        assert!(message(read).ends_with("(permission denied)"));
        assert_eq!(reads.replace(0), READ_ATTEMPTS);

        let read = settings_from(|| {
            std::future::ready(match count() {
                0 => Err(std::io::ErrorKind::PermissionDenied.into()),
                _ => Ok(whole.to_vec()),
            })
        });
        assert_eq!(global_instructions(&read.await.unwrap()).unwrap(), "g");
    }

    #[test]
    fn global_instructions_are_text_or_absent() {
        let read = |value: Value| {
            let settings = Map::from_iter([("globalInstructions".to_owned(), value)]);
            global_instructions(&settings).map(str::to_owned)
        };
        assert_eq!(global_instructions(&Map::new()).unwrap(), "");
        assert_eq!(read(Value::Null).unwrap(), "");
        assert_eq!(read(json!(" g ")).unwrap(), " g ");
        assert!(message(read(json!([SECRET]))).ends_with("(\"globalInstructions\" isn't text)"));
    }

    // -------------------------------------------------------------- servers

    fn record(change: Value) -> SessionRecord {
        let mut record = json!({
            "id": "s1", "createdAt": 1, "repoPath": PATH_KEY, "title": "", "titleSource": "prompt",
            "workspace": { "mode": "none", "path": "", "branch": "", "base": "" },
            "isolation": "host", "agent": "claude", "model": "", "effort": "", "access": "plan",
            "permission": "askAll", "mcpServers": [AGENTS_ID], "conversations": {}, "links": [],
            "kept": false, "pinned": false, "seenSeq": 0,
        });
        for (field, value) in change.as_object().unwrap() {
            record[field] = value.clone();
        }
        serde_json::from_value(record).unwrap()
    }

    /// In tests the settings lookup always fails, so an Ok here proves nothing was read.
    #[tokio::test]
    async fn no_picked_server_reads_nothing() {
        let door = Door::default();
        let resolve = |change| {
            let (record, door) = (record(change), door.clone());
            async move { super::resolve(&record, None, &door).await }
        };
        let none = resolve(json!({ "mcpServers": [] })).await;
        assert_eq!(none.unwrap(), []);
        let read = resolve(json!({ "mcpServers": ["a"] })).await;
        assert!(message(read).contains("tests have no settings file"));
        let unknown = resolve(json!({ "mcpServers": ["a"], "agent": "gemini" })).await;
        assert!(matches!(unknown, Err(AppError::InvalidArgument(_))));
    }

    #[test]
    fn an_agent_may_ask_others_only_where_all_of_it_holds() {
        let on = Settings::new();
        let live = crate::live::fake::capabilities();
        let not_live = Capabilities {
            live: false,
            ..live.clone()
        };
        let may = |change, can| may_ask_others(&on, &record(change), can);
        for agent in ["claude", "codex", "copilot", "opencode", "antigravity"] {
            assert!(may(json!({ "agent": agent }), Some(&live)), "{agent}");
        }
        assert!(may(json!({}), None), "nothing is known yet");
        assert!(!may(json!({}), Some(&not_live)));
        let link =
            |by_agent: bool| json!([{ "type": "sideOf", "sessionId": "p", "byAgent": by_agent }]);
        for change in [
            json!({ "mcpServers": ["a"] }),
            json!({ "isolation": "container" }),
            json!({ "isolation": "later" }),
            json!({ "agent": "gemini" }),
            json!({ "links": link(false) }),
            json!({ "links": link(true) }),
        ] {
            assert!(!may(change.clone(), Some(&live)), "{change}");
        }
        for (setting, expected) in [
            (Value::Null, true),
            (json!(true), true),
            (json!(false), false),
            (json!("yes"), false),
            (json!(1), false),
        ] {
            let settings = Map::from_iter([("letAgentsAskAgents".to_owned(), setting.clone())]);
            let may = may_ask_others(&settings, &record(json!({})), Some(&live));
            assert_eq!(may, expected, "{setting}");
        }
    }

    #[tokio::test]
    async fn our_server_comes_last_and_shares_its_name_with_none() {
        let door = Door::default();
        let _calls = door.open().unwrap();
        let picked = |name: &str| {
            let server = with(&stdio("a"), "name", json!(name));
            resolved(json!([server]), &["a"], Agent::Claude).unwrap()
        };
        let servers = with_ours(picked("mine"), &door, "s1").unwrap();
        let names: Vec<_> = servers.iter().map(|server| &*server.0.name).collect();
        assert_eq!(names, ["mine", "other-agents"]);
        // The same from a session's record and the settings.
        let stored = |on: bool| {
            let mut settings = settings(json!([stdio("a")]));
            settings.insert("letAgentsAskAgents".into(), json!(on));
            settings
        };
        let dir = tempfile::tempdir().unwrap();
        let record = record(json!({ "mcpServers": [AGENTS_ID, "a"], "repoPath": dir.path() }));
        for (on, expected) in [(true, &["a", "other-agents"][..]), (false, &["a"])] {
            let servers = resolve_in(stored(on), &record, None, &door).await.unwrap();
            let names: Vec<_> = servers.iter().map(|server| &*server.0.name).collect();
            assert_eq!(names, expected);
        }
        for name in ["other-agents", "Other-Agents"] {
            assert_eq!(
                message(with_ours(picked(name), &door, "s1")),
                format!("MCP server \"{name}\" has a name GitDesktop uses itself. Rename it in Settings → MCP servers.")
            );
        }
        door.close();
        let shut = message(with_ours(picked("mine"), &door, "s1"));
        assert!(shut.starts_with("This session's agent can't ask other agents right now"));
    }

    /// Its calls would be answered as if it were ours.
    #[test]
    fn a_stored_server_never_passes_for_ours() {
        let ours = with(&stdio(AGENTS_ID), "enabled", json!(true));
        let servers = json!([ours, with(&stdio("a"), "enabled", json!(true))]);
        let picked = names(servers.clone(), &[AGENTS_ID, "a"], Agent::Claude);
        assert_eq!(picked, ["a"]);
        let defaults = defaults_from(&settings(servers), &keys(), Agent::Claude);
        assert_eq!(defaults.unwrap(), [AGENTS_ID, "a"]);
    }

    #[test]
    fn the_server_list_is_a_list_or_absent() {
        let ids = ["a".to_owned()];
        let read =
            |settings: &Settings| resolve_from(settings, &keys(), &ids, Agent::Claude, no_secret);
        assert_eq!(read(&Map::new()).unwrap(), []);
        assert_eq!(read(&settings(Value::Null)).unwrap(), []);
        assert!(message(read(&settings(json!({ "a": 1 })))).ends_with("isn't a list)"));
    }

    #[test]
    fn picked_servers_come_in_the_settings_order() {
        let servers = json!([stdio("b"), stdio("other"), stdio("a")]);
        let found = names(servers, &["a", "gone", "b"], Agent::Claude);
        assert_eq!(found, ["b", "a"]);
    }

    #[test]
    fn a_malformed_server_nobody_picked_is_not_read() {
        let servers = json!([
            7,
            null,
            { "id": 7 },
            { "id": "other", "name": 7, "headers": "x" },
            stdio("a"),
        ]);
        assert_eq!(names(servers, &["a"], Agent::Claude), ["a"]);
    }

    #[test]
    fn scope_decides_which_repositories_see_a_server() {
        for (scope, seen) in [
            (Value::Null, true),
            (json!(""), true),
            (json!("  "), true),
            (json!("global"), true),
            (json!(" global "), true),
            (json!(PATH_KEY), true),
            (json!(IDENTITY), true),
            (json!(format!(" {IDENTITY} ")), true),
            (json!("C:/repos/other/.git"), false),
            (json!(7), false),
        ] {
            let servers = json!([with(&stdio("a"), "scope", scope.clone())]);
            let found = names(servers, &["a"], Agent::Claude);
            assert_eq!(!found.is_empty(), seen, "{scope}");
        }
    }

    #[test]
    fn an_override_can_switch_a_global_server_off_here() {
        for (overrides, seen) in [
            (json!({ PATH_KEY: "off" }), false),
            (json!({ IDENTITY: "off" }), false),
            (json!({ PATH_KEY: "off", IDENTITY: "on" }), true),
            (json!({ PATH_KEY: "on", IDENTITY: "off" }), false),
            (json!({ PATH_KEY: "off", IDENTITY: "optional" }), true),
            (json!({ PATH_KEY: "off", IDENTITY: "junk" }), false),
            (json!({ PATH_KEY: "off", IDENTITY: 7 }), false),
            (json!({ IDENTITY: "OFF" }), true),
            (json!({ "C:/repos/other/.git": "off" }), true),
            (json!("off"), true),
        ] {
            let server = with(&stdio("a"), "repoOverrides", overrides.clone());
            let found = names(json!([server]), &["a"], Agent::Claude);
            assert_eq!(!found.is_empty(), seen, "{overrides}");
        }
        let scoped = with(&stdio("a"), "scope", json!(IDENTITY));
        let scoped = with(&scoped, "repoOverrides", json!({ IDENTITY: "off" }));
        assert_eq!(names(json!([scoped]), &["a"], Agent::Claude), ["a"]);
    }

    #[test]
    fn codex_takes_no_http_server() {
        let servers = json!([http("web"), stdio("local")]);
        let ids = ["web", "local"];
        assert_eq!(names(servers.clone(), &ids, Agent::Codex), ["local"]);
        for agent in [
            Agent::Claude,
            Agent::Copilot,
            Agent::Opencode,
            Agent::Antigravity,
        ] {
            assert_eq!(names(servers.clone(), &ids, agent), ids);
        }
    }

    #[test]
    fn an_unknown_transport_reads_as_stdio() {
        for transport in [json!("sse"), json!(7), Value::Null] {
            let servers = json!([with(&stdio("a"), "transport", transport)]);
            let found = resolved(servers, &["a"], Agent::Codex).unwrap();
            assert_eq!(found[0].0.transport, "stdio");
        }
    }

    #[test]
    fn every_field_arrives_and_absent_ones_are_empty() {
        let full = with(&http("a"), "headers", json!([{ "key": "K", "value": "v" }]));
        let full = with(&full, "env", json!([{ "key": "E", "value": "w" }]));
        let bare = json!({ "id": "b", "name": "b", "transport": "stdio", "command": "c" });
        let found = resolved(json!([full, bare]), &["a", "b"], Agent::Claude).unwrap();
        let pair = |key: &str, value: &str| KeyValue {
            key: key.into(),
            value: value.into(),
        };
        let expected = McpServerSpec {
            id: "a".into(),
            name: "a".into(),
            transport: "http".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "server".into()],
            env: vec![pair("E", "w")],
            url: "https://example.com/mcp".into(),
            headers: vec![pair("K", "v")],
            secret_keys: vec![],
        };
        assert_eq!(found[0].0, expected);
        let expected = McpServerSpec {
            id: "b".into(),
            name: "b".into(),
            transport: "stdio".into(),
            command: "c".into(),
            args: vec![],
            env: vec![],
            url: String::new(),
            headers: vec![],
            secret_keys: vec![],
        };
        assert_eq!(found[1].0, expected);
    }

    #[test]
    fn a_wrong_type_names_the_server_and_the_field_only() {
        for (field, value) in [
            ("name", json!(4242)),
            ("name", json!("")),
            ("command", json!([SECRET])),
            ("url", json!(4242)),
            ("args", json!([4242])),
            ("args", json!(SECRET)),
            ("env", json!([{ "key": SECRET }])),
            ("headers", json!([{ "key": "Auth", "value": 4242 }])),
            ("headers", json!({ "Auth": SECRET })),
            ("secretKeys", json!([4242])),
        ] {
            let servers = json!([with(&http("a"), field, value)]);
            let expected = format!(
                "MCP server \"a\": its \"{field}\" can't be read. Fix it in Settings → MCP servers."
            );
            let found = message(resolved(servers, &["a"], Agent::Claude));
            assert_eq!(found, expected);
        }
    }

    #[test]
    fn a_server_that_cannot_start_is_an_error() {
        let check = |server: Value| message(resolved(json!([server]), &["a"], Agent::Claude));
        assert!(check(with(&stdio("a"), "command", json!(" "))).contains("no command"));
        assert!(check(with(&http("a"), "url", json!("ftp://x"))).contains("valid http(s) URL"));
        assert!(check(with(&stdio("a"), "name", json!("a b"))).contains("is invalid"));
    }

    // -------------------------------------------------------------- secrets

    #[test]
    fn secrets_are_filled_in_and_stay_out_of_every_print() {
        let entries = json!([{ "key": "TOKEN", "value": "" }, { "key": "PLAIN", "value": "p" }]);
        let secret_keys = json!(["TOKEN", "ABSENT"]);
        let local = with(&stdio("local"), "env", entries.clone());
        let web = with(&http("web"), "headers", entries);
        // The other transport's list is never sent, so its secret isn't needed.
        let web = with(&web, "env", json!([{ "key": "ABSENT", "value": "" }]));
        let servers = settings(json!([
            with(&local, "secretKeys", secret_keys.clone()),
            with(&web, "secretKeys", secret_keys),
        ]));
        let ids = ["local".to_owned(), "web".to_owned()];
        let stored = |id: &str, key: &str| {
            assert!(ids.iter().any(|known| known == id));
            Ok((key == "TOKEN").then(|| SECRET.to_owned()))
        };
        let found = resolve_from(&servers, &keys(), &ids, Agent::Claude, stored).unwrap();
        assert_eq!(found.len(), 2);
        for (server, filled) in [
            (&found[0], &found[0].0.env),
            (&found[1], &found[1].0.headers),
        ] {
            assert_eq!(filled[0].value, SECRET);
            assert_eq!(filled[1].value, "p");
            // No entry has such a name, so the check of a driver reads no keychain.
            assert_eq!(server.0.secret_keys, ["TOKEN=", "ABSENT="]);
            crate::mcp::validate_specs(std::slice::from_ref(&server.0)).unwrap();
            let hidden = Secrets::of(None, std::slice::from_ref(server));
            assert_eq!(redact(&hidden, SECRET, Part::Whole), "[hidden]");
            let shown = format!("{server:?}");
            assert!(!shown.contains(SECRET), "{shown}");
        }
    }

    #[test]
    fn a_secret_that_is_not_set_or_not_readable_stops_the_turn() {
        let entries = json!([{ "key": "OTHER", "value": SECRET }, { "key": "TOKEN", "value": "" }]);
        let server = with(&stdio("a"), "env", entries);
        let server = with(&server, "secretKeys", json!(["TOKEN"]));
        let servers = settings(json!([with(&server, "name", json!("Linear"))]));
        let ids = ["a".to_owned()];
        let unset = resolve_from(&servers, &keys(), &ids, Agent::Claude, |_, _| Ok(None));
        assert_eq!(
            message(unset),
            "MCP server \"Linear\": secret \"TOKEN\" isn't set. Add it in Settings → MCP servers."
        );
        let locked = resolve_from(&servers, &keys(), &ids, Agent::Claude, |_, _| {
            Err(AppError::Keyring("locked".into()))
        });
        assert!(matches!(locked, Err(AppError::Keyring(_))));
    }

    // ----------------------------------------------------------- repository

    async fn git(cwd: &Path, args: &[&str]) {
        run_git(cwd.to_str(), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_linked_worktree_sees_what_the_repository_does() {
        let dir = tempfile::tempdir().unwrap();
        let (main, linked) = (dir.path().join("main"), dir.path().join("linked"));
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]).await;
        git(&main, &["config", "user.name", "t"]).await;
        git(&main, &["config", "user.email", "t@example.com"]).await;
        git(&main, &["commit", "-q", "--allow-empty", "-m", "m"]).await;
        let linked = linked.to_str().unwrap();
        git(&main, &["worktree", "add", "-q", "-b", "side", linked]).await;

        let keys = repo_keys(linked).await.unwrap();
        let shared = repo_keys(main.to_str().unwrap()).await.unwrap();
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0], linked);
        assert_eq!(keys[1], shared[1]);

        let servers = settings(json!([with(&stdio("a"), "scope", json!(shared[1]))]));
        let ids = ["a".to_owned()];
        let found = resolve_from(&servers, &keys, &ids, Agent::Claude, no_secret).unwrap();
        assert_eq!(found.len(), 1);
    }

    #[tokio::test]
    async fn a_repository_that_cannot_be_identified_stops_the_turn() {
        let failed = crate::git::repo::TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(1), repo_keys(PATH_KEY))
            .await;
        assert!(matches!(failed, Err(AppError::Timeout(1))));
        let dir = tempfile::tempdir().unwrap();
        let plain = dir.path().to_str().unwrap();
        assert_eq!(repo_keys(plain).await.unwrap(), [plain]);
    }
}
