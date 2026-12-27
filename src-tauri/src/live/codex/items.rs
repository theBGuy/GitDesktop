//! Codex's items as GitDesktop's tool items.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

use super::super::artifacts::title_of;
use super::super::contract::{
    FileChange, Item, ProposedChange, ToolFile, ToolKind, ToolOutput, ToolStatus,
};
use super::super::proposed::{self, OnDisk};
use super::super::redact::{redact, Part, Secrets};
use super::super::shown::to_one_file;
use super::settings::Servers;
use super::shell_line::without_shell;

/// `Item::Tool`, as a type of its own so its fields can be filled in one at a time.
#[derive(Clone)]
pub(super) struct ToolItem {
    pub id: String,
    tool: ToolKind,
    title: String,
    target: Option<String>,
    pub status: ToolStatus,
    pub output: Option<ToolOutput>,
    exit_code: Option<i64>,
    files: Option<Vec<ToolFile>>,
    /// The same for an approval: every name a yes touches, or `None` when one can't be read.
    pub changes: Option<Vec<String>>,
    /// The changes of a `fileChange` item as Codex sent them.
    pub given: Value,
    /// What stood where it writes whole files, looked up before it did.
    pub there: HashMap<PathBuf, OnDisk>,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    pub parent_id: Option<String>,
    /// It runs as a terminal, which can outlive its turn.
    pub command: bool,
    /// The command without its shell, where `target` can be only what it reads or searches for.
    /// Not for an approval, which has to show exactly what runs.
    pub command_line: Option<String>,
}

impl ToolItem {
    pub fn into_item(self) -> Item {
        Item::Tool {
            id: self.id,
            tool: self.tool,
            title: self.title,
            target: self.target,
            status: self.status,
            output: self.output,
            exit_code: self.exit_code,
            files: self.files,
            started_at: self.started_at,
            ended_at: self.ended_at,
            parent_id: self.parent_id,
            stoppable: false,
            shown_elsewhere: false,
        }
    }

    /// Fills in the files of a `fileChange` item.
    pub fn set_changes(&mut self, changes: &Value) {
        let entries = changes.as_array();
        self.changes = entries.and_then(|entries| entries.iter().map(change_in_words).collect());
        self.given = changes.clone();
        let files: Vec<ToolFile> = entries
            .into_iter()
            .flatten()
            .filter_map(changed_file)
            .collect();
        let written = !files.is_empty() && files.iter().all(|f| f.change == FileChange::Add);
        self.tool = if written {
            ToolKind::Write
        } else {
            ToolKind::Edit
        };
        self.title = match (written, files.len()) {
            (true, 1) => "Write a file".into(),
            (true, n) => format!("Write {n} files"),
            (false, 0 | 1) => "Edit a file".into(),
            (false, n) => format!("Edit {n} files"),
        };
        self.target = match &files[..] {
            [file] => Some(file.path.clone()),
            _ => None,
        };
        self.files = Some(files);
        self.count_what_went();
    }

    /// Codex calls every whole file it writes a new one. Where another text stood, its lines
    /// count as gone.
    pub fn count_what_went(&mut self) {
        let changes = self.given.as_array().into_iter().flatten();
        for change in changes.filter_map(|change| Change::deserialize(change).ok()) {
            let path = change.path.as_str();
            let Some(new) = change
                .diff
                .as_str()
                .filter(|_| change.kind["type"] == "add")
            else {
                continue;
            };
            let Some(OnDisk::Text(old)) = self.there.get(Path::new(path)) else {
                continue;
            };
            let patch = proposed::replace(path, old, new).patch;
            // The same text is no change: it was looked up too late then.
            if patch.is_empty() {
                continue;
            }
            let count = |sign: char| patch.lines().filter(|line| line.starts_with(sign)).count();
            let mut files = self.files.iter_mut().flatten();
            if let Some(file) = files.find(|file| file.path == path) {
                file.change = FileChange::Edit;
                file.additions = Some(count('+') as u32);
                file.deletions = Some(count('-') as u32);
            }
        }
    }
}

pub(super) fn tool(
    id: String,
    item: &Value,
    done: bool,
    servers: &Servers,
    secrets: &Secrets,
) -> ToolItem {
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let mut tool = ToolItem {
        id,
        tool: ToolKind::Other,
        title: String::new(),
        target: None,
        status: status(&item["status"], done),
        output: None,
        exit_code: None,
        files: None,
        changes: None,
        given: Value::Null,
        there: HashMap::new(),
        started_at: item["startedAtMs"].as_i64(),
        ended_at: item["completedAtMs"].as_i64(),
        parent_id: None,
        command: false,
        command_line: None,
    };
    let kind = item["type"].as_str().unwrap_or_default();
    match kind {
        "commandExecution" => {
            tool.command = true;
            tool.command_line = command_line(item);
            (tool.tool, tool.title, tool.target) = command(item);
            tool.target = tool.target.or_else(|| tool.command_line.clone());
            tool.exit_code = item["exitCode"].as_i64();
            tool.output = done
                .then(|| text(&item["aggregatedOutput"]))
                .flatten()
                .map(output);
        }
        "fileChange" => tool.set_changes(&item["changes"]),
        "mcpToolCall" => {
            tool.tool = ToolKind::Mcp;
            tool.title = format!("Use {}", item["tool"].as_str().unwrap_or("a tool"));
            tool.target = text(&item["server"]).map(|name| servers.shown(&name).to_string());
            tool.output = parts(&item["result"]["content"])
                .or_else(|| text(&item["error"]["message"]))
                .map(|text| output(redact(secrets, &text, Part::Whole)));
        }
        "dynamicToolCall" => {
            tool.title = text(&item["tool"]).unwrap_or_else(|| "Use a tool".into());
            tool.output = parts(&item["contentItems"]).map(output);
        }
        "webSearch" => {
            let action = &item["action"];
            let opens = matches!(action["type"].as_str(), Some("openPage" | "findInPage"));
            (tool.tool, tool.title, tool.target) = if opens {
                (
                    ToolKind::WebFetch,
                    "Open a page".into(),
                    text(&action["url"]),
                )
            } else {
                (
                    ToolKind::WebSearch,
                    "Search the web".into(),
                    text(&item["query"]).or_else(|| text(&action["query"])),
                )
            };
        }
        "imageView" => {
            tool.tool = ToolKind::Read;
            tool.title = "Look at an image".into();
            tool.target = text(&item["path"]);
        }
        "sleep" => {
            tool.title = "Wait".into();
            tool.target = item["durationMs"].as_u64().map(|ms| match ms % 1000 {
                0 => format!("{} s", ms / 1000),
                _ => format!("{:.1} s", ms as f64 / 1000.0),
            });
        }
        "imageGeneration" => {
            tool.title = "Make an image".into();
            tool.target = text(&item["savedPath"]);
            // Its own status is a free word.
            tool.status = match (done, item["failure"].is_null()) {
                (false, _) => ToolStatus::Running,
                (true, true) => ToolStatus::Done,
                (true, false) => ToolStatus::Failed,
            };
        }
        kind => {
            tool.title = format!("Codex: {kind}");
            tool.status = status(&Value::Null, done);
        }
    }
    tool
}

fn status(status: &Value, done: bool) -> ToolStatus {
    match (status.as_str(), done) {
        (_, false) => ToolStatus::Running,
        (Some("failed"), true) => ToolStatus::Failed,
        (Some("declined"), true) => ToolStatus::Declined,
        (_, true) => ToolStatus::Done,
    }
}

fn output(text: String) -> ToolOutput {
    ToolOutput {
        text,
        dropped_bytes: 0,
    }
}

/// The text parts of a tool's result.
fn parts(content: &Value) -> Option<String> {
    let parts = content.as_array()?.iter();
    let parts: Vec<&str> = parts.filter_map(|part| part["text"].as_str()).collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// What a command does, from Codex's own reading of it. No target = the row shows the command.
fn command(item: &Value) -> (ToolKind, String, Option<String>) {
    let actions: Vec<&Value> = item["commandActions"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    let all = |kind: &str| !actions.is_empty() && actions.iter().all(|a| a["type"] == kind);
    let list = |key: &str| {
        let words: Vec<&str> = actions.iter().filter_map(|a| a[key].as_str()).collect();
        (!words.is_empty()).then(|| words.join(", "))
    };
    let (kind, title, target) = if all("read") {
        (ToolKind::Read, "Read", list("path"))
    } else if all("search") {
        (ToolKind::Search, "Search", list("query"))
    } else if all("listFiles") {
        (ToolKind::List, "List files", list("path"))
    } else {
        (ToolKind::Run, "Run a command", None)
    };
    (kind, title.into(), target)
}

/// Codex takes the shell off `commandActions` too, but outside its sandbox only once the command
/// has ended. Until then an action is the whole line; any other text has lost its shell already,
/// and one that is left runs inside it.
fn command_line(item: &Value) -> Option<String> {
    let actions = item["commandActions"].as_array().into_iter().flatten();
    let inner = actions.filter_map(|a| a["command"].as_str());
    let whole = item["command"].as_str();
    let inner = inner.map(|action| match Some(action) == whole {
        true => without_shell(action),
        false => action.to_string(),
    });
    let inner: Vec<String> = inner.collect();
    let inner = (!inner.is_empty()).then(|| inner.join("; "));
    inner.or_else(|| whole.map(without_shell))
}

/// What one entry of a `fileChange` item does to which files. `None` for a kind of change this
/// build doesn't know.
fn change_in_words(change: &Value) -> Option<String> {
    let filled =
        |value: &'_ Value| Some(value.as_str()?.to_string()).filter(|p| !p.trim().is_empty());
    let path = filled(&change["path"])?;
    let kind = &change["kind"];
    Some(match (kind["type"].as_str()?, &kind["move_path"]) {
        ("add", Value::Null) => path,
        ("delete", Value::Null) => format!("{path} (deleted)"),
        ("update", Value::Null) => path,
        ("update", new) => format!("{path} (moved to {})", filled(new)?),
        _ => return None,
    })
}

/// What an edit does, for a request's title: it names the file when there is only one.
pub(super) fn edit_in_words(changes: &Value) -> Option<String> {
    let changes = changes.as_array()?;
    let [change] = &changes[..] else {
        return (!changes.is_empty()).then(|| format!("edit {} files", changes.len()));
    };
    let kind = &change["kind"];
    let verb = match (kind["type"].as_str()?, &kind["move_path"]) {
        ("delete", _) => "delete",
        (_, Value::Null) => "edit",
        _ => "move",
    };
    to_one_file(verb, change["path"].as_str()?)
}

/// Where `changes` put a file. Codex writes over what is there, and doesn't say so.
pub(super) fn lands_on(changes: &Value) -> Vec<PathBuf> {
    let changes = changes.as_array().into_iter().flatten();
    let place = |change: &Value| {
        let kind = &change["kind"];
        let new = kind["move_path"].as_str();
        let new = new.or_else(|| change["path"].as_str().filter(|_| kind["type"] == "add"));
        new.map(PathBuf::from)
    };
    changes.filter_map(place).collect()
}

/// What an approval shows of each file. `there` = what a place of `lands_on` holds.
pub(super) fn proposed_changes(
    changes: &Value,
    there: impl Fn(&Path) -> OnDisk,
) -> Vec<ProposedChange> {
    let mut proposed = Vec::new();
    for change in changes.as_array().into_iter().flatten() {
        proposed.extend(proposed_change(change, &there));
        if let Some(goal) = change["kind"]["move_path"].as_str() {
            // The file that is there goes, whatever takes its place.
            let gone = proposed::write(goal, &there(Path::new(goal)), "");
            proposed.extend(Some(gone).filter(|gone| gone.is_cut || !gone.patch.is_empty()));
        }
    }
    proposed
}

/// A new file's diff is its bare content, and so is a deleted one's.
fn proposed_change(change: &Value, there: impl Fn(&Path) -> OnDisk) -> Option<ProposedChange> {
    let Change { path, diff, kind } = Change::deserialize(change).ok()?;
    let path = path.as_str();
    let Some(diff) = diff.as_str() else {
        return Some(proposed::untold(path));
    };
    // Codex adds these words to the diff of a file that moves.
    let moved = kind["move_path"].as_str();
    let moved = moved.map(|goal| format!("\n\nMoved to: {goal}"));
    let diff = moved.map_or(diff, |words| diff.strip_suffix(&words).unwrap_or(diff));
    Some(match kind["type"].as_str() {
        Some("add") => proposed::write(path, &there(Path::new(path)), diff),
        Some("delete") if diff.is_empty() => proposed::untold(path),
        Some("delete") if !diff.starts_with("@@ -") => proposed::replace(path, diff, ""),
        _ => proposed::diff(path, diff),
    })
}

/// One entry of a `fileChange` item. Only the path is needed to show it.
#[derive(Deserialize)]
struct Change {
    path: String,
    #[serde(default)]
    diff: Value,
    #[serde(default)]
    kind: Value,
}

fn changed_file(change: &Value) -> Option<ToolFile> {
    let Change { path, diff, kind } = Change::deserialize(change).ok()?;
    let path = path.as_str();
    let diff = diff.as_str().unwrap_or_default();
    // A new file's diff is its bare content, and so is a deleted one's.
    let lines = diff.lines().count() as u32;
    let (path, change, additions, deletions) = match kind["type"].as_str() {
        Some("add") => (path, FileChange::Add, lines, 0),
        Some("delete") if !diff.starts_with("@@ -") => (path, FileChange::Delete, 0, lines),
        Some("delete") => (path, FileChange::Delete, 0, hunk_lines(diff).1),
        _ => {
            let (added, removed) = hunk_lines(diff);
            match kind["move_path"].as_str() {
                Some(new) => (new, FileChange::Rename, added, removed),
                None => (path, FileChange::Edit, added, removed),
            }
        }
    };
    Some(ToolFile {
        path: path.to_string(),
        change,
        additions: Some(additions),
        deletions: Some(deletions),
    })
}

fn hunk_lines(diff: &str) -> (u32, u32) {
    let hunks = diff.lines().skip_while(|line| !line.starts_with("@@"));
    hunks.fold((0, 0), |(added, removed), line| match line.as_bytes() {
        [b'+', ..] => (added + 1, removed),
        [b'-', ..] => (added, removed + 1),
        _ => (added, removed),
    })
}

/// Whether Codex's Windows sandbox couldn't start a shell for this command. All four, so a
/// command that only prints the words doesn't count.
pub(super) fn sandbox_failed(item: &Value) -> bool {
    let output = item["aggregatedOutput"].as_str().unwrap_or_default();
    item["status"] == "failed"
        && item["exitCode"] == -1
        && output.starts_with("Failed to create unified exec process:")
        && output.contains("CreateProcessAsUserW")
}

/// The parts of a reasoning item's summary.
pub(super) fn summary(item: &Value) -> String {
    let parts = item["summary"].as_array().into_iter().flatten();
    let parts: Vec<&str> = parts
        .filter_map(Value::as_str)
        .filter(|part| !part.is_empty())
        .collect();
    parts.join("\n\n")
}

pub(super) fn plan_title(markdown: &str) -> String {
    markdown
        .lines()
        .filter(|line| line.starts_with('#'))
        .map(|line| title_of(line.trim_start_matches('#')))
        .find(|title| !title.is_empty())
        .unwrap_or_else(|| "Plan".into())
}
