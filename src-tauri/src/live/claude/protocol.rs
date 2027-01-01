//! What GitDesktop tells Claude Code: launch flags, messages and settings changes. Pure.

use std::collections::BTreeSet;
use std::path::Path;

use base64::Engine as _;
use serde_json::{json, Value};

use super::super::contract::{Access, Permission};
use super::super::driver::{Launch, TurnSettings, WhenFlagged};
use super::super::places::{self, Hooks};
use crate::error::{AppError, AppResult};

/// The first version whose `initialize` reply names itself. Everything newer is read from
/// the capabilities the CLI lists, never from its version.
const MIN_LIVE_VERSION: (u32, u32, u32) = (2, 1, 296);

/// Longer instructions travel in the first message: Windows takes 32,767 characters for a
/// whole command line.
const APPENDED_MAX_CHARS: usize = 16_000;

/// The kind of dialog that asks what to do about a message Claude's safety check flagged. Claude Code
/// sends only the kinds an app names at the start.
pub const FLAGGED_DIALOG: &str = "refusal_fallback_prompt";

/// The API takes 5 MB for an image once it is base64.
const IMAGE_MAX_BYTES: usize = 3_932_160;
pub const PDF_MAX_BYTES: usize = 7 * 1024 * 1024;
const TEXT_MAX_BYTES: usize = 256 * 1024;

const RESEARCH_TOOLS: &str = "Read,Grep,Glob,WebSearch,WebFetch,AskUserQuestion";
const PLAN_TOOLS: &str = "Read,Grep,Glob,AskUserQuestion";
/// An allowlist, never `default` minus a deny list: a new CLI version can add tools that
/// reach outside the session.
const EDIT_TOOLS: &str = "Read,Grep,Glob,LSP,Edit,Write,NotebookEdit,Bash,PowerShell,Monitor,\
TaskStop,WebSearch,WebFetch,Agent,Skill,AskUserQuestion,ToolSearch,ListMcpResourcesTool,\
ReadMcpResourceTool,TaskCreate,TaskUpdate,TaskGet,TaskList";

/// Unreadable reads as too old.
pub fn supports_live(version: &str) -> bool {
    version_of(version).is_some_and(|version| version >= MIN_LIVE_VERSION)
}

/// The leading `major.minor.patch` of `2.1.354 (Claude Code)` or `3.0.0-beta.1`.
pub fn version_of(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.trim().splitn(3, '.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?;
    let digits = patch
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(patch.len());
    Some((major, minor, patch[..digits].parse().ok()?))
}

fn unknown_setting(what: &str) -> AppError {
    AppError::InvalidArgument(format!(
        "this version of GitDesktop doesn't know that {what}"
    ))
}

/// Research and plan are held by their tool list, and in this mode the servers' tools ask.
pub fn permission_mode(access: Access, permission: Permission) -> AppResult<&'static str> {
    let mode = match permission {
        Permission::AskAll => "default",
        Permission::EditFreely => "acceptEdits",
        Permission::Auto => "auto",
        Permission::Full => "bypassPermissions",
        Permission::Unknown => return Err(unknown_setting("permission")),
    };
    match access {
        Access::Research | Access::Plan => Ok("default"),
        Access::Edit => Ok(mode),
        Access::Unknown => Err(unknown_setting("access level")),
    }
}

/// The files Claude asks about although a session accepts edits: those that make programs run.
/// It has such a list of its own, which knows Claude's files and git's and no other agent's.
/// A rule holds for the tools that edit; what a command writes is up to Claude's own check.
pub fn ask_rules(hooks: &Hooks) -> Vec<String> {
    let of = |path: &str| [format!("Edit(**/{path})"), format!("Edit(**/{path}/**)")];
    let mut rules: Vec<String> = places::guarded_names().flat_map(|name| of(&name)).collect();
    match hooks {
        Hooks::Elsewhere => {}
        Hooks::Inside(path) if !path.is_empty() => {
            // A rule is a pattern, and a parenthesis would end it.
            let special = |c: char| "[]{}()*?!\\#".contains(c);
            rules.extend(of(&path.replace(special, "?")));
        }
        // Any file could be a hook.
        Hooks::Inside(_) | Hooks::Unknown => rules.push("Edit(**)".into()),
    }
    rules
}

/// Whether `ask_rules` are in force. A rule asks at every level, so at Auto it would take the
/// place of Claude's own check and the user's settings, and at Never asks it would ask.
pub fn is_guarded(settings: &TurnSettings) -> bool {
    let guarded = [Permission::AskAll, Permission::EditFreely];
    settings.access == Access::Edit && guarded.contains(&settings.permission)
}

fn asking(rules: &[String]) -> Value {
    json!({ "permissions": { "ask": rules } })
}

/// `manual` is the CLI's own name for the mode it reports as `default`.
pub fn same_mode(reported: Option<&str>, mode: &str) -> bool {
    reported == Some(mode) || (reported == Some("manual") && mode == "default")
}

/// How a process picks up its conversation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start<'a> {
    New,
    Resume(&'a str),
    /// A new conversation holding `from` up to and including the message `through`, or all
    /// of it.
    Copy {
        from: &'a str,
        through: Option<&'a str>,
    },
}

/// Claude's own flags, after the ones `Launch` carries (the MCP file is one of those: its
/// path differs in a container).
pub fn launch_args(
    settings: &TurnSettings,
    start: Start<'_>,
    appended: Option<&str>,
    ask: &[String],
) -> AppResult<Vec<String>> {
    let mode = permission_mode(settings.access, settings.permission)?;
    let (tools, allowed) = match settings.access {
        Access::Research => (RESEARCH_TOOLS, "WebSearch,WebFetch"),
        Access::Plan => (PLAN_TOOLS, ""),
        Access::Edit => (EDIT_TOOLS, ""),
        Access::Unknown => return Err(unknown_setting("access level")),
    };
    let read_only = settings.access != Access::Edit;
    let mut tools = vec![tools.to_string()];
    if read_only {
        // `--tools` only makes the servers' tools exist. None of them belongs in
        // `--allowedTools`, which would run it without asking.
        let servers: Vec<_> = settings.mcp.iter().map(|server| server.0.clone()).collect();
        tools.extend(crate::mcp::tool_allow_patterns(&servers));
    }

    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        // Permission requests and questions arrive on stdout and are answered on stdin.
        "--permission-prompt-tool",
        "stdio",
        // The session's own servers are the whole list, at every access level.
        "--strict-mcp-config",
    ]
    .map(String::from)
    .into();
    let mut flag = |name: &str, value: &str| args.extend([name.to_string(), value.to_string()]);
    flag("--tools", &tools.join(","));
    if read_only {
        // A repository's settings and hooks aren't the user's, and `-p` runs hooks without a
        // trust prompt.
        flag("--setting-sources", "user");
    }
    flag("--permission-mode", mode);
    if is_guarded(settings) && !ask.is_empty() {
        flag("--settings", &asking(ask).to_string());
    }
    if !allowed.is_empty() {
        flag("--allowedTools", allowed);
    }
    if !settings.model.trim().is_empty() {
        flag("--model", settings.model.trim());
    }
    if !settings.effort.trim().is_empty() {
        flag("--effort", settings.effort.trim());
    }
    // Without it the thinking blocks of current models arrive empty.
    flag("--thinking-display", "summarized");
    match start {
        Start::New => {
            if let Some(instructions) = appended {
                flag("--append-system-prompt", instructions);
            }
        }
        // The CLI keeps the system prompt it recorded and ignores a new one.
        Start::Resume(id) => flag("--resume", id),
        Start::Copy { from, through } => {
            flag("--resume", from);
            if let Some(message) = through {
                flag("--resume-session-at", message);
            }
            args.push("--fork-session".into());
        }
    }
    Ok(args)
}

/// The flags of a process that is only asked what it can do. It reads the user's own settings
/// and none of a repository's, and keeps no conversation. With `disableAllHooks` it ran none of
/// the user's hooks, `SessionStart` and `SessionEnd` included (measured on 2.1.354).
pub fn question_args(settings: &TurnSettings) -> AppResult<Vec<String>> {
    let mut args = launch_args(settings, Start::New, None, &[])?;
    let no_hooks = json!({ "disableAllHooks": true }).to_string();
    args.extend([
        "--no-session-persistence".into(),
        "--settings".into(),
        no_hooks,
    ]);
    Ok(args)
}

/// Whether the instructions fit on the command line. A batch shim refuses an argument that
/// holds a newline.
pub fn can_append(launch: &Launch, instructions: &str) -> bool {
    let batch = launch
        .program
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    !batch && instructions.chars().count() <= APPENDED_MAX_CHARS
}

// ----------------------------------------------------------------- messages

pub fn text_block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// `client_composed` because the text can hold an issue body or another agent's words:
/// without it a leading `/` runs a command and `@path` is expanded.
pub fn user_message(uuid: &str, content: Vec<Value>) -> Value {
    json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null,
        "uuid": uuid,
        "client_composed": true,
    })
}

/// Makes the CLI write a copied conversation without a model call. The text stays in the
/// copy, so the agent can read it.
pub fn copy_message(uuid: &str) -> Value {
    let mut message = user_message(uuid, vec![text_block("(The conversation continues here.)")]);
    message["shouldQuery"] = json!(false);
    message
}

pub fn control_request(id: &str, request: Value) -> Value {
    json!({ "type": "control_request", "request_id": id, "request": request })
}

pub fn control_answer(id: &str, response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": id, "response": response },
    })
}

pub fn control_error(id: &str, message: &str) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "error", "request_id": id, "error": message },
    })
}

pub fn deny(message: &str) -> Value {
    json!({ "behavior": "deny", "message": message })
}

// ----------------------------------------------------------------- attachments

/// The block that carries a file itself; `None` = the CLI gets its path instead.
pub fn attachment_block(name: &str, bytes: &[u8]) -> Option<Value> {
    let encoded = || base64::engine::general_purpose::STANDARD.encode(bytes);
    let block = |kind: &str, mime: &str| json!({ "type": kind, "source": { "type": "base64", "media_type": mime, "data": encoded() } });
    if let Some(mime) = image_type(bytes) {
        return (bytes.len() <= IMAGE_MAX_BYTES).then(|| block("image", mime));
    }
    if bytes.starts_with(b"%PDF-") {
        return (bytes.len() <= PDF_MAX_BYTES).then(|| block("document", "application/pdf"));
    }
    if bytes.len() > TEXT_MAX_BYTES || bytes.contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    Some(text_block(&format!("Attached file {name}:\n{text}")))
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

pub fn attachment_line(path: &Path) -> Value {
    text_block(&format!("Attached file: {}", path.display()))
}

// ----------------------------------------------------------------- settings changes

/// One setting the running process takes.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Model(String),
    Effort(String),
    Permission(Permission, &'static str),
    /// The rules of `ask_rules`, or none.
    AskAbout(Vec<String>),
}

impl Step {
    pub fn request(&self) -> Value {
        match self {
            Self::Model(model) => {
                let model = Some(model.trim()).filter(|m| !m.is_empty());
                json!({ "subtype": "set_model", "model": model.unwrap_or("default") })
            }
            Self::Effort(effort) => {
                let level = Some(effort.trim()).filter(|e| !e.is_empty());
                json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": level } })
            }
            Self::Permission(_, mode) => {
                json!({ "subtype": "set_permission_mode", "mode": mode })
            }
            Self::AskAbout(rules) => {
                json!({ "subtype": "apply_flag_settings", "settings": asking(rules) })
            }
        }
    }
}

/// What the process does with a flagged message. No `Step`: a process that doesn't take it stays
/// fit for its settings. `null` takes our earlier word back, so the user's own setting counts
/// again, and leaves the other keys alone (measured on 2.1.354).
pub fn when_flagged(choice: WhenFlagged) -> Value {
    let switches = match choice {
        WhenFlagged::AsInClaude => None,
        WhenFlagged::Ask => Some(false),
        WhenFlagged::Switch => Some(true),
    };
    json!({ "subtype": "apply_flag_settings", "settings": { "switchModelsOnFlag": switches } })
}

/// Asks for the size at which Claude works on the conversation. It calls no model, a message in
/// front of it or behind it goes out as fast as without, and a question about a flagged message
/// stays open (measured on 2.1.354). `summary` leaves out a count that nobody needs here. Without
/// `summary` no answer came in 40 s where the API was out of reach (2.1.296 and 2.1.354).
pub fn context_size() -> Value {
    json!({ "subtype": "get_context_usage", "detail": "summary" })
}

/// That size, from its answer: what Claude's own percentage is of.
pub fn size_in(answer: &Value) -> Option<u64> {
    let size = answer.get("maxTokens").and_then(Value::as_u64);
    size.filter(|size| *size > 0)
}

/// What a process has from its start until its end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Started {
    /// It runs at Never asks, or may return there.
    pub full: bool,
    /// Its command line holds `ask_rules`. No message takes those back.
    pub rules: bool,
}

impl Started {
    pub fn with(settings: &TurnSettings) -> Self {
        Self {
            full: settings.access == Access::Edit && settings.permission == Permission::Full,
            rules: is_guarded(settings),
        }
    }
}

/// How to get a running process from `applied` to `next`; `None` = only a new connection
/// can. Nothing is sent then, so a half-applied set can't exist.
pub fn changes(
    applied: &TurnSettings,
    next: &TurnSettings,
    started: Started,
    ask: &[String],
) -> AppResult<Option<Vec<Step>>> {
    let mode = permission_mode(next.access, next.permission)?;
    // Tools, setting sources, servers and the folder are launch flags.
    if applied.access != next.access || applied.cwd != next.cwd || applied.mcp != next.mcp {
        return Ok(None);
    }
    let held = permission_mode(applied.access, applied.permission)?;
    // The CLI refuses this mode on a process that wasn't started in it.
    if mode != held && next.permission == Permission::Full && !started.full {
        return Ok(None);
    }
    let guards = (is_guarded(applied), is_guarded(next));
    if started.rules && !guards.1 {
        return Ok(None);
    }
    let mut steps = Vec::new();
    let model_changes = applied.model.trim() != next.model.trim();
    if model_changes {
        steps.push(Step::Model(next.model.clone()));
    }
    if applied.effort.trim() != next.effort.trim() {
        steps.push(Step::Effort(next.effort.clone()));
    }
    // The rules are in force before the mode that needs them, and until after it. A process
    // started with them never leaves the levels they are for, so it gets neither message.
    if guards == (false, true) {
        steps.push(Step::AskAbout(ask.to_vec()));
    }
    // A model switch can move a session out of auto mode by itself.
    if mode != held || (model_changes && mode == "auto") {
        steps.push(Step::Permission(next.permission, mode));
    }
    if guards == (true, false) {
        steps.push(Step::AskAbout(Vec::new()));
    }
    Ok(Some(steps))
}

// ----------------------------------------------------------------- models

/// The names auto mode is for, from the `models` list of the `initialize` reply. A name counts
/// as its first entry says.
pub fn auto_models(models: &Value) -> Vec<String> {
    let entries = models.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut seen = BTreeSet::new();
    let mut auto = Vec::new();
    for entry in entries {
        let takes = entry.get("supportsAutoMode").and_then(Value::as_bool) == Some(true);
        for key in ["value", "resolvedModel"] {
            let name = entry.get(key).and_then(Value::as_str);
            let Some(name) = name.filter(|name| seen.insert(*name)) else {
                continue;
            };
            if takes {
                auto.push(name.to_string());
            }
        }
    }
    auto
}

/// Whether the list names this model, whatever it says of it.
pub fn is_listed(models: &Value, model: &str) -> bool {
    let is_it = |entry: &Value, key: &str| entry.get(key).and_then(Value::as_str) == Some(model);
    let mut entries = models.as_array().into_iter().flatten();
    entries.any(|entry| is_it(entry, "value") || is_it(entry, "resolvedModel"))
}

/// The list's own name for the model with this id, since the pickers and the check for Auto go by
/// that; the id where it has none. `default` names no model: what it stands for can change.
pub fn listed_name(models: &Value, id: &str) -> String {
    let named = models.as_array().into_iter().flatten().find_map(|entry| {
        let of = |key: &str| entry.get(key).and_then(Value::as_str);
        let is_it = of("resolvedModel") == Some(id) || of("value") == Some(id);
        of("value").filter(|value| is_it && *value != "default")
    });
    named.unwrap_or(id).to_string()
}

/// `Opus 4.8` for `claude-opus-4-8`, also with a provider in front, or a date or a `[…]` behind
/// it. An id that doesn't read that way stays as it is. KEEP IN SYNC with `modelName` in the page's
/// `composer/model-name.ts`, which says where it differs.
pub fn model_name(id: &str) -> String {
    short_name(id.trim()).unwrap_or_else(|| id.to_string())
}

/// The id without a `[…]` behind it, such as `[1m]`. Claude Code keeps that with its model and leaves
/// it out of what it asks the API for (read in 2.1.296), so a message can name its model without.
pub fn without_suffix(id: &str) -> &str {
    let id_of = |rest: &str| rest.rfind('[').map(|at| &id[..at]);
    id.strip_suffix(']').and_then(id_of).unwrap_or(id)
}

fn short_name(id: &str) -> Option<String> {
    let id = without_suffix(id);
    let (provider, name) = id.split_at(id.find("claude-")?);
    if !(provider.is_empty() || provider.ends_with(['.', '/'])) {
        return None;
    }
    let is_number = |part: &str, digits: std::ops::RangeInclusive<usize>| {
        digits.contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    let mut parts = name.split('-').skip(1).peekable();
    let family = parts.next()?;
    let mut version = Vec::new();
    while let Some(number) = parts.next_if(|part| version.len() < 2 && is_number(part, 1..=2)) {
        version.push(number);
    }
    // Its date.
    parts.next_if(|part| is_number(part, 8..=8));
    let is_whole = !version.is_empty() && parts.next().is_none();
    let is_word = family.bytes().all(|byte| byte.is_ascii_lowercase());
    let first = family.chars().next().filter(|_| is_whole && is_word)?;
    let (first, version) = (first.to_ascii_uppercase(), version.join("."));
    Some(format!("{first}{} {version}", &family[1..]))
}

/// Whether there is a list and it doesn't name the chosen model, so that only Claude itself can
/// say what that one can do. The list names the current models alone, and Claude goes to older
/// ones too. `default` is no model of its own.
pub fn is_unnamed(models: &Value, model: &str) -> bool {
    let model = model.trim();
    models.is_array() && !["", "default"].contains(&model) && !is_listed(models, model)
}

/// Whether the list says that the chosen model runs in auto mode. The page's `forModel`
/// (`composer/start-choices.ts`) offers by this alone: KEEP IN SYNC. The engine also takes
/// Claude's own word for a model that `is_unnamed`.
pub fn model_takes_auto(models: &Value, model: &str) -> bool {
    let wanted = match model.trim() {
        "" => "default",
        model => model,
    };
    auto_models(models).iter().any(|name| name == wanted)
}
