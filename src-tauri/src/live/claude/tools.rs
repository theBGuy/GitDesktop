//! Claude Code's tools: what each one looks like, what its approval says, and how its result
//! is read. Pure.

use std::path::Path;

use serde_json::{json, Map, Value};

use super::super::contract::{
    Answer, Approval, ApprovalAction, ApprovalEffect, ApprovalOption, FileChange, Flagged,
    ProposedChange, Question, QuestionOption, SubQuestion, TaskEntry, TaskStatus, ToolFile,
    ToolKind, ToolOutput, EDIT_MESSAGE, FLAGGED,
};
use super::super::log::cap_output;
use super::super::places::{self, in_folder, Place, Places, Seen};
use super::super::proposed::{self, OnDisk};
use super::super::shown::shown_arguments;

/// Past this the driver cuts the middle out, so one result can't fill memory on its way to
/// the actor's own cap.
const OUTPUT_HEAD: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 192 * 1024;

/// The tools that change files. A rule for `Edit` with a path in it covers all three.
const EDIT_FAMILY: [&str; 3] = ["Edit", "Write", "NotebookEdit"];

/// Folders the CLI asks about whatever a rule says. It marks such a request itself; the
/// names stand in where it doesn't.
const PROTECTED: [&str; 9] = [
    ".git",
    ".claude",
    ".vscode",
    ".idea",
    ".husky",
    ".cargo",
    ".devcontainer",
    ".yarn",
    ".mvn",
];

pub const ALLOW_ONCE: &str = "allowOnce";
pub const ALLOW_SESSION: &str = "allowSession";
pub const DECLINE: &str = "decline";

pub fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}

pub fn filled<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    str_of(value, key).filter(|text| !text.trim().is_empty())
}

// ----------------------------------------------------------------- what a call looks like

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Tool(ToolKind),
    Subagent,
    /// Kept in the one task list instead of a row of its own.
    Tasks,
    /// Shown by something else: a request, a plan, or the item it acts on.
    Hidden,
}

pub fn shape(name: &str) -> Shape {
    Shape::Tool(match name {
        "Read" => ToolKind::Read,
        "Grep" | "LSP" => ToolKind::Search,
        "Glob" => ToolKind::List,
        "Edit" | "NotebookEdit" => ToolKind::Edit,
        "Write" => ToolKind::Write,
        "Bash" | "PowerShell" | "Monitor" => ToolKind::Run,
        "WebFetch" => ToolKind::WebFetch,
        "WebSearch" => ToolKind::WebSearch,
        // One tool under two names: `Task` in the CLI's own list, `Agent` in its calls.
        "Agent" | "Task" => return Shape::Subagent,
        "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet" | "TodoWrite" => return Shape::Tasks,
        "ToolSearch" | "TaskStop" | "AskUserQuestion" | "ExitPlanMode" | "EnterPlanMode" => {
            return Shape::Hidden
        }
        _ if name.starts_with("mcp__") => ToolKind::Mcp,
        _ => ToolKind::Other,
    })
}

/// Whether a session that may only read can run it.
pub fn is_read_only(name: &str) -> bool {
    matches!(
        name,
        "Read" | "Grep" | "Glob" | "WebSearch" | "WebFetch" | "AskUserQuestion"
    ) || name.starts_with("mcp__")
}

/// Server and tool of `mcp__<server>__<tool>`.
fn mcp_parts(name: &str) -> Option<(&str, &str)> {
    name.strip_prefix("mcp__")?.split_once("__")
}

pub fn title(name: &str, input: &Value) -> String {
    if shape(name) == Shape::Tool(ToolKind::Run) {
        if let Some(description) = filled(input, "description") {
            return description.to_string();
        }
    }
    match mcp_parts(name) {
        Some((server, tool)) => format!("{server}: {tool}"),
        None => name.to_string(),
    }
}

pub fn subagent_name(input: &Value) -> String {
    filled(input, "subagent_type")
        .or_else(|| filled(input, "description"))
        .unwrap_or("Subagent")
        .to_string()
}

fn path_of(input: &Value) -> Option<&str> {
    ["file_path", "notebook_path", "path"]
        .iter()
        .find_map(|key| filled(input, key))
}

/// The last part of a path in either platform's spelling: a container's differ from ours.
fn file_name(path: &str) -> &str {
    let path = path.trim_end_matches(['/', '\\']);
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

// ----------------------------------------------------------------- results

/// The text of a `tool_result`'s content, a string or a list of blocks. `None` = nothing
/// to show.
pub fn output(content: &Value) -> Option<ToolOutput> {
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| match str_of(block, "type")? {
                "text" => Some(str_of(block, "text")?.to_string()),
                "image" => Some("[image]".to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    // The CLI's own stand-in for an empty result.
    if text.starts_with('(') && text.ends_with(" completed with no output)") {
        return None;
    }
    output_of(text)
}

pub fn output_of(text: String) -> Option<ToolOutput> {
    let mut output = ToolOutput {
        text,
        dropped_bytes: 0,
    };
    cap_output(&mut output, OUTPUT_HEAD, OUTPUT_TAIL);
    (!output.text.trim().is_empty()).then_some(output)
}

/// The end of a background command's output file, which the CLI closes with a line naming
/// the exit code. Any failure is no output: the command itself still settles.
pub fn read_output_file(path: &Path) -> (Option<ToolOutput>, Option<i64>) {
    use std::io::{Read, Seek, SeekFrom};
    let limit = (OUTPUT_HEAD + OUTPUT_TAIL) as u64;
    let read = || -> std::io::Result<(Vec<u8>, u64)> {
        let mut file = std::fs::File::open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let skipped = meta.len().saturating_sub(limit);
        file.seek(SeekFrom::Start(skipped))?;
        let mut bytes = Vec::new();
        file.take(limit).read_to_end(&mut bytes)?;
        Ok((bytes, skipped))
    };
    let Ok((bytes, skipped)) = read() else {
        return (None, None);
    };
    background_output(&bytes, skipped)
}

pub fn background_output(bytes: &[u8], skipped: u64) -> (Option<ToolOutput>, Option<i64>) {
    // A cut can land inside a character; its leftover bytes are dropped with the rest.
    let torn = match skipped {
        0 => 0,
        _ => bytes
            .iter()
            .take(3)
            .take_while(|byte| (**byte & 0xC0) == 0x80)
            .count(),
    };
    let text = String::from_utf8_lossy(&bytes[torn..]);
    let mut text = text.trim_end();
    let mut code = None;
    if let Some(at) = text.rfind("[exited with code ") {
        let number = text[at..]
            .strip_prefix("[exited with code ")
            .and_then(|rest| rest.strip_suffix(']')?.parse().ok());
        if number.is_some() {
            code = number;
            text = text[..at].trim_end();
        }
    }
    let output = output_of(text.to_string()).map(|output| ToolOutput {
        dropped_bytes: output.dropped_bytes + skipped + torn as u64,
        ..output
    });
    (output, code)
}

/// A command's exit code, absent when the result leaves room for doubt.
pub fn exit_code(is_error: bool, output: Option<&str>, detail: &Value) -> Option<i64> {
    if is_error {
        let first = output?.lines().next()?;
        return first.strip_prefix("Exit code ")?.trim().parse().ok();
    }
    let certain = detail.is_object()
        && detail.get("interrupted").and_then(Value::as_bool) != Some(true)
        // Set when a nonzero code means something other than a failure.
        && detail.get("returnCodeInterpretation").is_none();
    certain.then_some(0)
}

/// What a finished edit changed. A subagent's calls carry no `detail`, so only the path is
/// known there.
pub fn changed_files(name: &str, input: &Value, detail: &Value) -> Option<Vec<ToolFile>> {
    if !EDIT_FAMILY.contains(&name) {
        return None;
    }
    let path = filled(detail, "filePath").or_else(|| path_of(input))?;
    let created = str_of(detail, "type") == Some("create");
    let patch = detail.get("structuredPatch").and_then(Value::as_array);
    let count = |sign: char| {
        let lines = patch?
            .iter()
            .filter_map(|hunk| hunk.get("lines")?.as_array())
            .flatten()
            .filter(|line| line.as_str().is_some_and(|line| line.starts_with(sign)));
        u32::try_from(lines.count()).ok()
    };
    let (additions, deletions) = match (created, str_of(detail, "content")) {
        (true, Some(content)) => (u32::try_from(content.lines().count()).ok(), Some(0)),
        _ => (count('+'), count('-')),
    };
    Some(vec![ToolFile {
        path: path.to_string(),
        change: if created {
            FileChange::Add
        } else {
            FileChange::Edit
        },
        additions,
        deletions,
    }])
}

// ----------------------------------------------------------------- the task list

/// Claude's task list. It lives as long as the process, and is shown once per turn.
#[derive(Default)]
pub struct TaskBoard {
    tasks: Vec<(String, TaskEntry)>,
}

fn task_status(status: &str) -> TaskStatus {
    match status {
        "in_progress" => TaskStatus::Doing,
        "completed" => TaskStatus::Done,
        _ => TaskStatus::Todo,
    }
}

impl TaskBoard {
    /// Whether the list changed.
    pub fn apply(&mut self, name: &str, input: &Value, detail: &Value) -> bool {
        let before = self.entries();
        match name {
            "TaskCreate" => {
                if let Some(task) = detail.get("task") {
                    self.put(task, None);
                }
            }
            "TaskUpdate" => self.update(input, detail),
            "TaskGet" => {
                if let Some(task) = detail.get("task") {
                    self.put(task, str_of(task, "status"));
                }
            }
            "TaskList" => {
                if let Some(tasks) = detail.get("tasks").and_then(Value::as_array) {
                    self.tasks.clear();
                    for task in tasks {
                        self.put(task, str_of(task, "status"));
                    }
                }
            }
            "TodoWrite" => {
                let todos = detail.get("newTodos").or_else(|| input.get("todos"));
                if let Some(todos) = todos.and_then(Value::as_array) {
                    self.tasks = todos
                        .iter()
                        .enumerate()
                        .filter_map(|(index, todo)| {
                            let entry = TaskEntry {
                                text: str_of(todo, "content")?.to_string(),
                                status: task_status(str_of(todo, "status").unwrap_or_default()),
                            };
                            Some((index.to_string(), entry))
                        })
                        .collect();
                }
            }
            _ => {}
        }
        before != self.entries()
    }

    fn put(&mut self, task: &Value, status: Option<&str>) {
        let (Some(id), Some(subject)) = (str_of(task, "id"), str_of(task, "subject")) else {
            return;
        };
        let known = self.tasks.iter_mut().find(|(known, _)| known == id);
        match known {
            Some((_, entry)) => {
                entry.text = subject.to_string();
                if let Some(status) = status {
                    entry.status = task_status(status);
                }
            }
            None => self.tasks.push((
                id.to_string(),
                TaskEntry {
                    text: subject.to_string(),
                    status: task_status(status.unwrap_or_default()),
                },
            )),
        }
    }

    fn update(&mut self, input: &Value, detail: &Value) {
        if detail.get("success").and_then(Value::as_bool) == Some(false) {
            return;
        }
        let Some(id) = str_of(detail, "taskId").or_else(|| str_of(input, "taskId")) else {
            return;
        };
        let status = detail
            .get("statusChange")
            .and_then(|change| str_of(change, "to"))
            .or_else(|| str_of(input, "status"));
        if status == Some("deleted") {
            self.tasks.retain(|(known, _)| known != id);
            return;
        }
        let Some((_, entry)) = self.tasks.iter_mut().find(|(known, _)| known == id) else {
            return;
        };
        if let Some(subject) = filled(input, "subject") {
            entry.text = subject.to_string();
        }
        if let Some(status) = status {
            entry.status = task_status(status);
        }
    }

    pub fn entries(&self) -> Vec<TaskEntry> {
        self.tasks.iter().map(|(_, entry)| entry.clone()).collect()
    }
}

// ----------------------------------------------------------------- approvals

/// The session's side of an approval.
pub struct Setting<'a> {
    pub cwd: &'a str,
    /// Some of its permissions run edits in an added folder without a question.
    pub can_edit: bool,
    /// Where the paths of `paths_to_place` lead. `None` = nobody looked, as in a container.
    pub places: Option<&'a Places>,
    pub at: i64,
}

impl Setting<'_> {
    fn place(&self, path: &str) -> Option<&Place> {
        Some(self.places?.of(&in_folder(self.cwd, path)))
    }
}

/// The path that made the CLI ask. `None` = it didn't ask because of one, or doesn't say which.
fn blocked<'a>(name: &str, ask: &'a Value) -> Option<&'a str> {
    let of_input = || {
        // A pattern can lead elsewhere than the path beside it.
        let is_exact = EDIT_FAMILY.contains(&name) || name == "Read";
        path_of(&ask["input"]).filter(|_| is_exact)
    };
    let named = filled(ask, "blocked_path");
    // The CLI's own word for a file that can start programs.
    let is_marked = str_of(ask, "decision_reason_type") == Some("safetyCheck");
    named.or_else(|| of_input().filter(|_| is_marked || is_said_to_be_outside(ask)))
}

/// The CLI also says so of a path in the folder, for example when a command deletes it.
fn is_said_to_be_outside(ask: &Value) -> bool {
    filled(ask, "blocked_path").is_some()
        || str_of(ask, "decision_reason_type") == Some("workingDir")
}

/// The folders that a yes for the session would add.
fn added_folders(ask: &Value) -> impl Iterator<Item = &str> {
    let suggestions = ask.get("permission_suggestions").and_then(Value::as_array);
    let adds = suggestions.into_iter().flatten();
    let adds = adds.filter(|one| str_of(one, "type") == Some("addDirectories"));
    let folders = adds.filter_map(|one| one.get("directories")?.as_array());
    folders.flatten().filter_map(Value::as_str)
}

/// Every path of a request that has to be looked up before its words are right, spelled whole.
pub fn paths_to_place(ask: &Value, cwd: &str) -> Vec<String> {
    let name = str_of(ask, "tool_name").unwrap_or_default();
    let paths = blocked(name, ask).into_iter().chain(added_folders(ask));
    paths.map(|path| in_folder(cwd, path)).collect()
}

/// Why it needs an OK, when that is where it leads. The CLI's own `decision_reason` says no more
/// than the title does.
fn why(name: &str, ask: &Value, setting: &Setting<'_>) -> String {
    let (Some(path), Some(places)) = (blocked(name, ask), setting.places) else {
        return match is_said_to_be_outside(ask) {
            true => places::OUTSIDE.into(),
            false => String::new(),
        };
    };
    let mut seen = Seen::default();
    seen.add(places, &[in_folder(setting.cwd, path)]);
    // The CLI names one place of a command that can have more. `~` is no folder of the session's.
    let command = str_of(&ask["input"], "command");
    seen.unknown |= path.starts_with('~') || command.is_some_and(may_lead_elsewhere);
    seen.unknown &= !seen.outside;
    seen.why()
}

/// Whether a command's text can name a place out of the folder: by a whole path, a step up, a
/// home folder, or something only the shell fills in. In doubt it can.
fn may_lead_elsewhere(command: &str) -> bool {
    let ends_word = |c: char| c.is_whitespace() || "\"'=<>()|;&,{}[]@".contains(c);
    let is_whole = |word: &str| {
        // As in `-C/tmp` and `host:/tmp`.
        let in_option = word.starts_with('-') && word.contains(['/', '\\']);
        let behind_colon = word.contains(":/") || word.contains(":\\");
        places::is_absolute(word) || in_option || behind_colon
    };
    command.contains("..")
        || command.contains(['~', '$', '%', '`'])
        || command.split(ends_word).any(is_whole)
}

/// The request to show, and the rules to send back when the user allows it for the session.
/// `None` = it doesn't say what it would do, so there is nothing to put to the user.
pub fn approval(
    id: &str,
    ask: &Value,
    setting: &Setting<'_>,
) -> Option<(Approval, Option<Vec<Value>>)> {
    let name = filled(ask, "tool_name")?;
    let input = &ask["input"];
    let path = path_of(input);
    let mut command = None;
    let mut cwd = None;
    let mut paths = None;
    // The request's own `description` is the CLI's: a bare file name for an edit.
    let mut reason = filled(input, "description").map(String::from);
    let (action, title) = match shape(name) {
        Shape::Tool(ToolKind::Run) => {
            let socket = input.get("ws").and_then(|ws| filled(ws, "url"));
            match (filled(input, "command"), socket) {
                (Some(run), None) => {
                    command = Some(run.to_string());
                    cwd = Some(setting.cwd.to_string());
                    // In the title, which is part of what tells one session approval from
                    // another.
                    let title = match input.get("dangerouslyDisableSandbox") {
                        None | Some(Value::Null | Value::Bool(false)) => "Run this command?",
                        Some(_) => "Run this command outside the sandbox?",
                    };
                    (ApprovalAction::Command, title.to_string())
                }
                (None, Some(url)) => {
                    command = Some(url.to_string());
                    (ApprovalAction::Network, format!("Open {}?", host_of(url)?))
                }
                _ => return None,
            }
        }
        Shape::Tool(ToolKind::Edit | ToolKind::Write) => {
            let path = path?;
            paths = Some(vec![path.to_string()]);
            (ApprovalAction::Edit, format!("Change {}?", file_name(path)))
        }
        Shape::Tool(ToolKind::WebSearch) => {
            command = Some(filled(input, "query")?.to_string());
            (ApprovalAction::Network, "Search the web?".to_string())
        }
        _ if name == "WebFetch" || name == "SandboxNetworkAccess" => {
            let (shown, url) = match filled(input, "url") {
                Some(url) => (url, url.to_string()),
                None => {
                    let host = filled(input, "host")?;
                    (host, format!("https://{host}"))
                }
            };
            command = Some(shown.to_string());
            (ApprovalAction::Network, format!("Open {}?", host_of(&url)?))
        }
        Shape::Tool(ToolKind::Mcp) => {
            let (server, tool) = mcp_parts(name).unwrap_or(("an MCP server", name));
            // What tells one tool's session approval from another's.
            command = Some(format!("{server}/{tool}"));
            reason = shown_arguments(input);
            (ApprovalAction::Mcp, format!("Use {tool} from {server}?"))
        }
        Shape::Tool(ToolKind::Read | ToolKind::Search | ToolKind::List) if name != "LSP" => {
            if name != "Read" {
                filled(input, "pattern")?;
            }
            paths = path.map(|path| vec![path.to_string()]);
            // A pattern can lead to another folder than the path beside it, or name one alone.
            if name != "Read" || path.is_none() {
                command = call_in_words(name, input, path.is_some());
            }
            if paths.is_none() && command.is_none() {
                return None;
            }
            (
                ApprovalAction::Other,
                "Read outside the session's folder?".to_string(),
            )
        }
        _ if name == "Skill" => {
            let skill = filled(input, "skill")?;
            command = Some(match filled(input, "args") {
                Some(args) => format!("{skill} {args}"),
                None => skill.to_string(),
            });
            (ApprovalAction::Other, format!("Use the {skill} skill?"))
        }
        _ => {
            // Its arguments hold its own description too.
            reason = None;
            command = Some(call_in_words(name, input, false).unwrap_or_else(|| name.to_string()));
            (ApprovalAction::Other, format!("Let Claude use {name}?"))
        }
    };

    let rules = session_rules(action, ask, setting);
    let mut options = vec![ApprovalOption {
        id: ALLOW_ONCE.into(),
        effect: ApprovalEffect::AllowOnce,
        label: None,
    }];
    if let Some((_, label)) = &rules {
        options.push(ApprovalOption {
            id: ALLOW_SESSION.into(),
            effect: ApprovalEffect::AllowSession,
            label: Some(label.clone()),
        });
    }
    options.push(ApprovalOption {
        id: DECLINE.into(),
        effect: ApprovalEffect::Decline,
        label: None,
    });
    let approval = Approval {
        id: id.to_string(),
        turn_id: String::new(),
        item_id: str_of(ask, "tool_use_id").map(String::from),
        at: setting.at,
        action,
        title,
        why: why(name, ask, setting),
        reason,
        command,
        cwd,
        paths,
        changes: None,
        asks: None,
        options,
        takes_feedback: true,
    };
    Some((approval, rules.map(|(rules, _)| rules)))
}

/// The file that a call of the edit family is about.
pub fn edited<'a>(name: &str, input: &'a Value) -> Option<&'a Path> {
    let edits = matches!(name, "Write" | "Edit" | "NotebookEdit");
    path_of(input).filter(|_| edits).map(Path::new)
}

/// What a call of the edit family would do to its file. `read` = what the file holds now.
pub fn changes(name: &str, input: &Value, read: impl Fn(&Path) -> OnDisk) -> Vec<ProposedChange> {
    let Some(path) = path_of(input) else {
        return Vec::new();
    };
    let before = || read(Path::new(path));
    let change = match name {
        "Write" => str_of(input, "content").map(|text| proposed::write(path, &before(), text)),
        "Edit" => edit(path, input, before),
        "NotebookEdit" => cell_change(path, input, before),
        _ => None,
    };
    change.into_iter().collect()
}

/// In the file's whole lines where its text is there, else in the words the call gives.
fn edit(path: &str, input: &Value, before: impl Fn() -> OnDisk) -> Option<ProposedChange> {
    let plain = |text: &str| text.replace("\r\n", "\n");
    let old = plain(str_of(input, "old_string")?);
    let new = plain(str_of(input, "new_string")?);
    let everywhere = input.get("replace_all").and_then(Value::as_bool) == Some(true);
    // It names one place, and there may be more.
    let given = ProposedChange {
        is_cut: everywhere,
        ..proposed::replace(path, &old, &new)
    };
    let file = before();
    let given = ProposedChange {
        places: proposed::places_of(&old, &file).filter(|_| everywhere),
        ..given
    };
    let text = match file {
        OnDisk::Text(text) if !old.is_empty() => plain(&text),
        _ => return Some(given),
    };
    if !text.contains(&old) {
        return Some(given);
    }
    let times = if everywhere { usize::MAX } else { 1 };
    let whole = proposed::replace(path, &text, &text.replacen(&old, &new, times));
    if proposed::fits(&whole) || !everywhere {
        return Some(whole);
    }
    // Between the first place and the last there is too much to show.
    Some(given)
}

/// One cell of a notebook.
fn cell_change(path: &str, input: &Value, before: impl Fn() -> OnDisk) -> Option<ProposedChange> {
    let new = str_of(input, "new_source").unwrap_or_default();
    let mode = str_of(input, "edit_mode");
    if mode == Some("insert") {
        return Some(proposed::replace(path, "", new));
    }
    let source = || -> Option<String> {
        let OnDisk::Text(text) = before() else {
            return None;
        };
        let notebook: Value = serde_json::from_str(&text).ok()?;
        let id = str_of(input, "cell_id")?;
        let mut cells = notebook.get("cells")?.as_array()?.iter();
        let cell = cells.find(|cell| str_of(cell, "id") == Some(id))?;
        match cell.get("source")? {
            Value::String(source) => Some(source.clone()),
            lines => lines.as_array()?.iter().map(Value::as_str).collect(),
        }
    };
    match (source(), mode) {
        (Some(old), Some("delete")) => Some(proposed::replace(path, &old, "")),
        (Some(old), _) => Some(proposed::replace(path, &old, new)),
        (None, Some("delete")) => None,
        // The words that go can't be shown.
        (None, _) => Some(proposed::write(path, &OnDisk::Unknown, new)),
    }
}

/// A tool and what it was given; `None` = nothing. It is part of what a yes for the session is
/// remembered by, so it is never cut. `path_shown` = its path stands somewhere else.
fn call_in_words(name: &str, input: &Value, path_shown: bool) -> Option<String> {
    let given = input.as_object()?.iter();
    let given: Map<String, Value> = given
        .filter(|(key, _)| !path_shown || key.as_str() != "path")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    match (given.len(), given.get("pattern").and_then(Value::as_str)) {
        (0, _) => None,
        (1, Some(pattern)) => Some(format!("{name}: {pattern}")),
        _ => Some(format!("{name}: {}", Value::Object(given))),
    }
}

/// The host a browser would open, read by the parser it uses: `https://a.com\@b.com` is
/// a.com, and a guess at the text says b.com.
fn host_of(url: &str) -> Option<String> {
    let url = tauri::Url::parse(url).ok()?;
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

/// The permission updates that keep an approval for this session, and what they allow in
/// words; `None` when the words can't say all of it. The destination is always `session`:
/// the CLI's own writes a settings file into the folder. A `setMode` suggestion is never
/// used, since it would change the permission the user picked.
fn session_rules(
    action: ApprovalAction,
    ask: &Value,
    setting: &Setting<'_>,
) -> Option<(Vec<Value>, String)> {
    if ask
        .get("suppress_always_allow_rule")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return None;
    }
    if action == ApprovalAction::Edit {
        return edit_rule(ask, setting.cwd);
    }
    let suggestions = ask.get("permission_suggestions").and_then(Value::as_array);
    let mut updates = Vec::new();
    let mut words = Vec::new();
    for suggestion in suggestions.into_iter().flatten() {
        match str_of(suggestion, "type") {
            Some("addDirectories") => {
                let named = suggestion.get("directories").and_then(Value::as_array)?;
                let named = named.iter().filter_map(Value::as_str);
                // The session works in its own folder already.
                let is_new = |folder: &&str| {
                    !matches!(
                        setting.place(folder),
                        Some(Place::Found { outside: false, .. })
                    )
                };
                let named: Vec<&str> = named.filter(is_new).collect();
                // The grant outlives the current permission, so the words don't go by that.
                let what = if setting.can_edit {
                    "working in"
                } else {
                    "reading"
                };
                for folder in &named {
                    let folder = Parts::of(folder)?;
                    let whole = folder.names.is_empty();
                    if whole || folder.names.iter().any(|n| n.contains(char::is_control)) {
                        return None;
                    }
                    words.push(format!("{what} {}", folder.with_all_below(&folder.names)));
                }
                if !named.is_empty() {
                    updates.push(json!({
                        "type": "addDirectories",
                        "directories": named,
                        "destination": "session",
                    }));
                }
            }
            Some("addRules") if str_of(suggestion, "behavior") == Some("allow") => {
                let named = suggestion.get("rules").and_then(Value::as_array)?;
                let named: Vec<_> = named
                    .iter()
                    .filter_map(|rule| {
                        Some((str_of(rule, "toolName")?, str_of(rule, "ruleContent")))
                    })
                    .collect();
                let command = str_of(&ask["input"], "command");
                for (tool, content) in &named {
                    words.push(rule_words(command, tool, *content, setting.cwd)?);
                }
                if !named.is_empty() {
                    updates.push(allow_rules(&named));
                }
            }
            _ => {}
        }
    }
    let what = words.join(" and ");
    (!updates.is_empty()).then(|| (updates, format!("Allow {what} for this session")))
}

/// Edits for this session, always bound to a folder: a rule that is only a tool's name
/// approves it for the whole disk.
fn edit_rule(ask: &Value, cwd: &str) -> Option<(Vec<Value>, String)> {
    let file = Parts::of(path_of(&ask["input"])?)?;
    let checked = str_of(ask, "decision_reason_type");
    let inside = Parts::of(cwd).and_then(|cwd| file.below(&cwd));
    let protected = |part: &&str| PROTECTED.iter().any(|name| part.eq_ignore_ascii_case(name));
    if checked == Some("safetyCheck") || inside.unwrap_or(&file.names).iter().any(protected) {
        return None;
    }
    let (rule, label) = match inside {
        // By name it is in the session's folder, and a link in it leads elsewhere: the CLI
        // wants both places allowed.
        Some(_) if checked == Some("workingDir") => return None,
        Some(_) => (
            "/**".to_string(),
            // Writing, since a command that only writes there then runs unasked too.
            "Allow writing in this session's folder for this session".to_string(),
        ),
        None => {
            let (_, folder) = file.names.split_last()?;
            if folder.is_empty() {
                // Its rule would open the whole drive.
                return None;
            }
            let all = file.with_all_below(folder);
            let label = format!("Allow writing in {all} for this session");
            (file.folder_rule(folder)?, label)
        }
    };
    Some((vec![allow_rules(&[("Edit", Some(&rule))])], label))
}

/// Windows drops the dots and spaces at a name's end, so `.. ` is a step back too.
fn steps_back(name: &str) -> bool {
    name.starts_with("..") && name.chars().all(|c| matches!(c, '.' | ' '))
}

/// An absolute path in either platform's spelling.
struct Parts<'a> {
    drive: Option<char>,
    separator: char,
    names: Vec<&'a str>,
}

/// Whether a name stands for itself in a rule, which is a gitignore pattern.
fn is_plain(name: &&str) -> bool {
    const SPECIAL: [char; 9] = ['*', '?', '[', ']', '{', '}', '!', '#', '\\'];
    !name.contains(SPECIAL) && !name.contains(char::is_control)
}

impl<'a> Parts<'a> {
    /// `None` for a path no rule can name for sure: relative, on the network, or with a step
    /// back in it.
    fn of(path: &'a str) -> Option<Self> {
        let mut start = path.chars();
        let drive = match (start.next()?, start.next()) {
            (letter, Some(':')) if letter.is_ascii_alphabetic() => Some(letter),
            _ => None,
        };
        let rest = if drive.is_some() { &path[2..] } else { path };
        let slash = |c: char| c == '/' || (drive.is_some() && c == '\\');
        let rest = rest.strip_prefix(slash)?;
        if rest.starts_with(slash) {
            return None;
        }
        let names = rest.split(slash).filter(|name| !matches!(*name, "" | "."));
        let names: Vec<&str> = names.collect();
        let separator = match drive.is_some() && path.contains('\\') {
            true => '\\',
            false => '/',
        };
        (!names.iter().copied().any(steps_back)).then_some(Self {
            drive,
            separator,
            names,
        })
    }

    /// A front part of this path in full, and that it isn't all.
    fn with_all_below(&self, folder: &[&str]) -> String {
        let drive = self.drive.map(|letter| format!("{letter}:"));
        let mut path = drive.unwrap_or_default();
        for name in folder {
            path.push(self.separator);
            path.push_str(name);
        }
        format!("{path} and everything below it")
    }

    /// The rest of the path when it leads into `folder`.
    fn below(&self, folder: &Parts<'_>) -> Option<&[&'a str]> {
        let same = |a: &str, b: &str| match self.drive {
            Some(_) => a.eq_ignore_ascii_case(b),
            None => a == b,
        };
        let letter = |parts: &Parts<'_>| parts.drive.map(|letter| letter.to_ascii_lowercase());
        let depth = folder.names.len();
        let below = letter(self) == letter(folder)
            && self.names.len() > depth
            && self
                .names
                .iter()
                .zip(&folder.names)
                .all(|(a, b)| same(a, b));
        below.then(|| &self.names[depth..])
    }

    /// The rule for everything in `folder`, a front part of this path. A rule is a gitignore
    /// pattern, so a folder whose name reads as one would open another folder.
    fn folder_rule(&self, folder: &[&str]) -> Option<String> {
        if !folder.iter().all(is_plain) {
            return None;
        }
        // The CLI spells a drive `/c`, whatever the platform's own paths look like.
        let drive = self
            .drive
            .map(|letter| format!("{}/", letter.to_ascii_lowercase()));
        Some(format!(
            "//{}{}/**",
            drive.unwrap_or_default(),
            folder.join("/")
        ))
    }
}

fn allow_rules(rules: &[(&str, Option<&str>)]) -> Value {
    let rules: Vec<_> = rules
        .iter()
        .map(|(tool, content)| match content {
            Some(content) => json!({ "toolName": tool, "ruleContent": content }),
            None => json!({ "toolName": tool }),
        })
        .collect();
    json!({ "type": "addRules", "rules": rules, "behavior": "allow", "destination": "session" })
}

/// What a rule allows; `None` when that can't be said in a few words.
fn rule_words(
    command: Option<&str>,
    tool: &str,
    content: Option<&str>,
    cwd: &str,
) -> Option<String> {
    const SHOWN_MAX_CHARS: usize = 60;
    let edits = EDIT_FAMILY.contains(&tool);
    let Some(content) = content else {
        return match mcp_parts(tool) {
            Some((server, tool)) => Some(format!("{tool} from {server}")),
            None if edits => None,
            None => Some(format!("every use of {tool}")),
        };
    };
    if edits || tool == "Read" {
        let what = if edits { "writing in" } else { "reading" };
        return Some(format!("{what} {}", ruled_folder(content, cwd)?));
    }
    let content = content.strip_prefix("domain:").unwrap_or(content);
    if content.chars().count() <= SHOWN_MAX_CHARS && !content.contains(['\n', '\r', '`']) {
        // A command and a site are known by themselves, anything else only with its tool.
        let known = shape(tool) == Shape::Tool(ToolKind::Run) || tool == "WebFetch";
        return Some(match known {
            true => format!("`{content}`"),
            false => format!("{tool} with `{content}`"),
        });
    }
    // The command itself is on screen. How far a pattern reaches isn't.
    (command == Some(content) && !content.contains('*')).then(|| "this command".into())
}

/// The place a path rule opens, in full. `None` for a whole drive, and for a rule that isn't
/// absolute or that could reach another place than it seems to name.
fn ruled_folder(rule: &str, cwd: &str) -> Option<String> {
    let path = rule.strip_prefix('/')?;
    let mut folder = Parts::of(path.strip_suffix("/**").unwrap_or(path))?;
    let here = Parts::of(cwd)?;
    if here.drive.is_some() {
        // The CLI spells a drive `/c`, and on Windows there is nothing beside the drives.
        let mut letters = folder.names.first()?.chars();
        let letter = letters.next().filter(char::is_ascii_alphabetic)?;
        if letters.next().is_some() {
            return None;
        }
        folder.drive = Some(letter.to_ascii_uppercase());
        folder.separator = here.separator;
        folder.names.remove(0);
    }
    let named = !folder.names.is_empty() && folder.names.iter().all(is_plain);
    named.then(|| folder.with_all_below(&folder.names))
}

// ----------------------------------------------------------------- questions

/// What it takes to answer a question in the CLI's own words.
pub struct Asked {
    /// Per question: its text, and each shown label with the CLI's exact one.
    questions: Vec<(String, Vec<(String, String)>)>,
}

/// `None` = nothing in it can be shown.
pub fn question(id: &str, ask: &Value, at: i64) -> Option<(Question, Asked)> {
    const RECOMMENDED: &str = " (Recommended)";
    let mut shown = Vec::new();
    let mut asked = Vec::new();
    for raw in ask["input"].get("questions")?.as_array()? {
        let text = filled(raw, "question")?;
        let options = raw.get("options").and_then(Value::as_array);
        let options = options.map(Vec::as_slice).unwrap_or_default();
        let labels: Vec<&str> = options.iter().filter_map(|o| filled(o, "label")).collect();
        let mut pairs = Vec::new();
        let mut entries = Vec::new();
        for option in options {
            let Some(exact) = filled(option, "label") else {
                continue;
            };
            let plain = exact.strip_suffix(RECOMMENDED);
            // Kept as it is when the shorter one would read like another option.
            let label = plain.filter(|p| !labels.contains(p)).unwrap_or(exact);
            pairs.push((label.to_string(), exact.to_string()));
            entries.push(QuestionOption {
                label: label.to_string(),
                detail: filled(option, "description").map(String::from),
                recommended: plain.is_some(),
            });
        }
        shown.push(SubQuestion {
            id: asked.len().to_string(),
            text: text.to_string(),
            multi: raw.get("multiSelect").and_then(Value::as_bool) == Some(true),
            allow_text: true,
            options: entries,
        });
        asked.push((text.to_string(), pairs));
    }
    if shown.is_empty() {
        return None;
    }
    let question = Question {
        id: id.to_string(),
        turn_id: String::new(),
        item_id: str_of(ask, "tool_use_id").map(String::from),
        at,
        blocking: true,
        questions: shown,
        flagged: None,
    };
    Some((question, Asked { questions: asked }))
}

/// The question about a flagged message. `switch` = the label that lets another model answer.
pub fn about_flagged(id: &str, switch: &str, gives_back: Flagged, at: i64) -> Question {
    let option = |label: &str, detail: &str| QuestionOption {
        label: label.to_string(),
        detail: Some(detail.to_string()),
        recommended: false,
    };
    let detail = "Claude answers with it and stays on it until you pick another model.";
    let mut options = vec![option(switch, detail)];
    if gives_back != Flagged::default() {
        options.push(option(
            EDIT_MESSAGE,
            "You get your words back to change them.",
        ));
    }
    Question {
        id: id.to_string(),
        turn_id: String::new(),
        item_id: None,
        at,
        blocking: true,
        questions: vec![SubQuestion {
            id: "0".into(),
            text: FLAGGED.into(),
            multi: false,
            allow_text: false,
            options,
        }],
        flagged: Some(gives_back),
    }
}

impl Asked {
    /// The tool's input with the answers in it. No `answers` = the user skipped them all.
    /// `mark_skipped` when the CLI can tell a skip from an answer.
    pub fn answered(&self, input: &Value, answers: &[Answer], mark_skipped: bool) -> Value {
        let mut words = Map::new();
        let mut skipped = Map::new();
        for (index, (text, labels)) in self.questions.iter().enumerate() {
            let answer = answers
                .iter()
                .find(|answer| answer.question_id.parse() == Ok(index));
            let mut parts: Vec<String> = Vec::new();
            if let Some(answer) = answer {
                parts.extend(answer.labels.iter().map(|label| {
                    let exact = labels.iter().find(|(shown, _)| shown == label);
                    exact.map_or_else(|| label.clone(), |(_, exact)| exact.clone())
                }));
                let typed = answer.text.as_deref().map(str::trim);
                parts.extend(typed.filter(|t| !t.is_empty()).map(String::from));
            }
            if parts.is_empty() {
                parts.push("The user skipped this question".into());
                skipped.insert(text.clone(), json!({ "unanswered": "skipped" }));
            }
            words.insert(text.clone(), json!(parts.join(", ")));
        }
        let mut input = input.clone();
        input["answers"] = Value::Object(words);
        if mark_skipped && !skipped.is_empty() {
            input["annotations"] = Value::Object(skipped);
        }
        input
    }
}
