//! One tool call as the CLI has described it so far, and the item it becomes.

use serde_json::{json, Value};

use super::super::contract::{
    FileChange, Item, SubagentStatus, TaskEntry, TaskStatus, ToolFile, ToolKind, ToolOutput,
    ToolStatus,
};
use super::super::log::cap_output;
use super::super::redact::{redact, Part, Secrets};
use super::cli::Cli;

const OUTPUT_HEAD: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 192 * 1024;
const TITLE_CHARACTERS: usize = 200;

/// Who ended a tool.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum EndedBy {
    Cli,
    Stop,
    /// Its turn ended first, so the CLI may still say how it went.
    Turn,
}

#[derive(Debug, Default)]
pub(super) struct Tool {
    pub id: String,
    name: String,
    pub title: String,
    pub kind: String,
    pub input: Value,
    pub locations: Value,
    pub content: Value,
    output: Value,
    /// The `agentId` Copilot marks a subagent's own tools with.
    pub agent: Option<String>,
    pub parent: Option<String>,
    pub status: Option<ToolStatus>,
    pub ended_by: Option<EndedBy>,
    pub declined: bool,
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

/// What a tool is, before it becomes an item.
#[derive(Debug, PartialEq)]
pub(super) enum Shape {
    /// Shown some other way, or not at all.
    Hidden,
    Steps,
    Subagent,
    /// A tool of an MCP server.
    Server {
        server: String,
        tool: String,
    },
    Plain(ToolKind),
}

pub(super) fn cut(text: &str, characters: usize) -> String {
    match text.char_indices().nth(characters) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

fn first_text<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let texts = keys.iter().filter_map(|key| value[*key].as_str());
    texts.into_iter().find(|text| !text.trim().is_empty())
}

/// Antigravity writes `C:\x` as `/C:/x` once a tool is done.
pub(super) fn plain_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let drive = bytes.len() > 2 && bytes[0] == b'/' && bytes[2] == b':';
    if drive && bytes[1].is_ascii_alphabetic() {
        path[1..].to_string()
    } else {
        path.to_string()
    }
}

/// Splits Copilot's `<server>-<tool>` at the longest server name the session has.
pub(super) fn server_tool(title: &str, servers: &[String]) -> Option<(String, String)> {
    let split = |server: &String| {
        let tool = title.strip_prefix(server.as_str())?.strip_prefix('-')?;
        (!tool.is_empty()).then(|| (server.clone(), tool.to_string()))
    };
    servers
        .iter()
        .filter_map(split)
        .max_by_key(|(server, _)| server.len())
}

/// Kinds whose title is words of the model's own, which must never decide what they are.
fn acts(kind: &str) -> bool {
    matches!(kind, "execute" | "edit" | "delete" | "move")
}

impl Tool {
    pub fn new(id: &str, now: i64) -> Self {
        Self {
            id: id.into(),
            started_at: now,
            status: Some(ToolStatus::Running),
            ..Self::default()
        }
    }

    /// Takes what `update` says. A field that is absent or null keeps its value.
    pub fn merge(&mut self, update: &Value) {
        let text = |field: &mut String, key: &str| {
            if let Some(value) = update[key].as_str() {
                *field = value.into();
            }
        };
        text(&mut self.name, "name");
        text(&mut self.title, "title");
        text(&mut self.kind, "kind");
        for (field, key) in [
            (&mut self.input, "rawInput"),
            (&mut self.locations, "locations"),
            (&mut self.content, "content"),
            (&mut self.output, "rawOutput"),
        ] {
            if !update[key].is_null() {
                *field = update[key].clone();
            }
        }
        if let Some(agent) = update["_meta"]["github.com/copilot"]["agentId"].as_str() {
            self.agent = Some(agent.into());
        }
    }

    pub fn is_open(&self) -> bool {
        self.ended_by.is_none()
    }

    pub fn shape(&self, cli: &Cli, servers: &[String]) -> Shape {
        if cli.is_copilot() && !acts(&self.kind) {
            if self.input["agent_type"].is_string() {
                return Shape::Subagent;
            }
            if let Some((server, tool)) = server_tool(&self.title, servers) {
                return Shape::Server { server, tool };
            }
        }
        match self.name.as_str() {
            "ask_question" => return Shape::Hidden,
            "update_steps" => return Shape::Steps,
            "call_mcp_tool" => {
                let part = |key: &str| self.input[key].as_str().unwrap_or_default().to_string();
                return Shape::Server {
                    server: part("ServerName"),
                    tool: part("ToolName"),
                };
            }
            _ => {}
        }
        Shape::Plain(self.plain_kind())
    }

    /// What a request for this tool is about. Copilot's request for a server's tool has the
    /// tool's bare name as its title; anything else is no server's tool.
    pub fn asked_shape(&self, call: &Value, cli: &Cli, servers: &[String]) -> Shape {
        let mut asked = Self::default();
        asked.merge(call);
        let shape = self.shape(cli, servers);
        let holds = match &shape {
            Shape::Server { tool, .. } if cli.is_copilot() => {
                call["title"] == tool.as_str() && !acts(&asked.kind)
            }
            Shape::Server { .. } => asked.name.is_empty() || asked.name == self.name,
            Shape::Plain(_) => false,
            _ => !acts(&asked.kind),
        };
        match holds {
            true => shape,
            false => Shape::Plain(self.asked_kind(&asked)),
        }
    }

    /// The kind of a request, where that says more than "it only reads": Copilot says that of a
    /// path outside the folder for a write too, and then the tool knows better.
    fn asked_kind(&self, asked: &Self) -> ToolKind {
        let known = self.plain_kind();
        let does = |kind: ToolKind| {
            matches!(
                kind,
                ToolKind::Run | ToolKind::Edit | ToolKind::Write | ToolKind::WebFetch
            )
        };
        match asked.plain_kind() {
            _ if asked.kind.is_empty() && asked.name.is_empty() => known,
            ToolKind::Read | ToolKind::Search | ToolKind::List => known,
            kind if does(kind) || !does(known) => kind,
            _ => known,
        }
    }

    pub fn is_command(&self) -> bool {
        self.plain_kind() == ToolKind::Run
    }

    /// The CLI's own name for the tool decides, then the protocol's kind.
    fn plain_kind(&self) -> ToolKind {
        match self.name.as_str() {
            "run_command" => ToolKind::Run,
            "edit_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "sed_file"
            | "write_file"
            | "write_to_file" => self.written(),
            "read_file" | "view_file" => ToolKind::Read,
            "grep_search" => ToolKind::Search,
            "list_dir" | "find_by_name" => ToolKind::List,
            "read_url_content" => ToolKind::WebFetch,
            "search_web" => ToolKind::WebSearch,
            "invoke_subagent" => ToolKind::Task,
            _ => match self.kind.as_str() {
                "execute" => ToolKind::Run,
                "edit" | "delete" | "move" => self.written(),
                "read" => ToolKind::Read,
                "search" => ToolKind::Search,
                "fetch" => ToolKind::WebFetch,
                _ => ToolKind::Other,
            },
        }
    }

    fn written(&self) -> ToolKind {
        let mut files = self.diffs().map(|diff| self.is_new(diff)).peekable();
        if files.peek().is_some() && files.all(|new| new) {
            ToolKind::Write
        } else {
            ToolKind::Edit
        }
    }

    fn diffs(&self) -> impl Iterator<Item = &Value> {
        let content = self.content.as_array().into_iter().flatten();
        content.filter(|part| part["type"] == "diff" && part["path"].is_string())
    }

    /// Copilot gives a new file an empty old text, and an empty file has one too: only its
    /// patch tells them apart, once there is one.
    fn is_new(&self, diff: &Value) -> bool {
        let patch = self.output["detailedContent"].as_str();
        match diff["oldText"].as_str() {
            None => true,
            Some("") => patch.is_none_or(|patch| patch.contains("create file mode")),
            Some(_) => false,
        }
    }

    pub fn title(&self, shape: &Shape) -> String {
        let plain = match shape {
            Shape::Server { tool, .. } => return format!("Use {}", cut(tool, TITLE_CHARACTERS)),
            Shape::Plain(kind) => kind,
            _ => &ToolKind::Other,
        };
        match plain {
            ToolKind::Run => "Run a command",
            ToolKind::Edit if self.kind == "delete" => "Delete a file",
            ToolKind::Edit if self.kind == "move" => "Move a file",
            ToolKind::Edit => "Edit a file",
            ToolKind::Write => "Create a file",
            ToolKind::Read => "Read",
            ToolKind::Search => "Search",
            ToolKind::List => "List files",
            ToolKind::WebFetch => "Open a page",
            ToolKind::WebSearch => "Search the web",
            ToolKind::Task => "Start a subagent",
            _ => {
                let own = [&self.name, &self.title];
                let own = own.into_iter().find(|text| !text.trim().is_empty());
                return own.map_or_else(|| "Use a tool".into(), |t| cut(t, TITLE_CHARACTERS));
            }
        }
        .into()
    }

    fn target(&self, shape: &Shape) -> Option<String> {
        if let Shape::Server { server, .. } = shape {
            return Some(server.clone());
        }
        let input = &self.input;
        // The shared reader knows lower-case keys only.
        let key = if self.name == "invoke_subagent" {
            ("Role", "prompt")
        } else if input["Path"].is_string() {
            ("Path", "path")
        } else if input["CommandLine"].is_string() {
            ("CommandLine", "command")
        } else if input["Url"].is_string() {
            ("Url", "url")
        } else {
            return crate::agent::tool_target(input);
        };
        crate::agent::tool_target(&json!({ key.1: input[key.0] }))
    }

    fn files(&self) -> Vec<ToolFile> {
        let single = self.diffs().count() == 1;
        let counts = self.output["detailedContent"]
            .as_str()
            .filter(|_| single)
            .map(count_lines);
        let file = |diff: &Value| ToolFile {
            path: plain_path(diff["path"].as_str().unwrap_or_default()),
            change: if self.is_new(diff) {
                FileChange::Add
            } else {
                FileChange::Edit
            },
            additions: counts.map(|counts| counts.0),
            deletions: counts.map(|counts| counts.1),
        };
        self.diffs().map(file).collect()
    }

    fn exit_code(&self) -> Option<i64> {
        let parts = self.output["contents"].as_array().into_iter().flatten();
        let mut parts = parts.filter(|part| part["type"] == "shell_exit");
        parts
            .find_map(|part| part["exitCode"].as_i64())
            .or_else(|| self.output["exit_code"].as_i64())
    }

    fn content_text(&self) -> String {
        let parts = self.content.as_array().into_iter().flatten();
        parts
            .filter(|part| part["type"] == "content" && part["content"]["type"] == "text")
            .filter_map(|part| part["content"]["text"].as_str())
            .collect()
    }

    /// What the tool printed, without the CLI's own words about how it ended.
    pub fn output_text(&self, cli: &Cli) -> String {
        let exit = self.exit_code();
        let text = if cli.is_copilot() {
            let text = self.content_text();
            match exit {
                Some(code) => without_shell_line(&text, code).to_string(),
                None => text,
            }
        } else {
            let text = self.output["output"].as_str().or(self.output.as_str());
            let text = text.unwrap_or_default();
            match exit {
                Some(code) => without_exit_lead(text, code).to_string(),
                None => text.to_string(),
            }
        };
        if text.is_empty() && self.status == Some(ToolStatus::Failed) {
            let why = self.output["message"].as_str().unwrap_or_default();
            return why.to_string();
        }
        text
    }

    fn output(&self, cli: &Cli, secrets: Option<&Secrets>) -> Option<ToolOutput> {
        // What stands there after a no is written for the model.
        if self.status == Some(ToolStatus::Declined) {
            return None;
        }
        let text = self.output_text(cli);
        let mut output = ToolOutput {
            text: match secrets {
                Some(secrets) => redact(secrets, &text, Part::Whole),
                None => text,
            },
            dropped_bytes: 0,
        };
        cap_output(&mut output, OUTPUT_HEAD, OUTPUT_TAIL);
        (!output.text.is_empty()).then_some(output)
    }

    /// Copilot answers for a background subagent at once and goes on with it.
    pub fn runs_in_background(&self) -> bool {
        self.input["mode"]
            .as_str()
            .is_some_and(|mode| mode != "sync")
    }

    /// The shell of a command that Copilot answered for while it still runs.
    pub fn started_shell(&self) -> Option<&str> {
        let said = self.output["content"].as_str()?;
        let (lead, id) = said.split_once("background with shellId: ")?;
        let id = id.trim_end().strip_suffix('>')?;
        let started = matches!(
            lead,
            "<command started in " | "<command started in detached "
        );
        (started && self.is_command() && self.exit_code().is_none()).then_some(id)
    }

    /// The shell whose end this tool has read.
    pub fn ended_shell(&self) -> Option<&str> {
        let shell = self.input["shellId"].as_str()?;
        self.exit_code().map(|_| shell)
    }

    /// Takes the result that `reader` has read for it.
    pub fn take_result(&mut self, content: Value, output: Value) {
        self.content = content;
        self.output = output;
    }

    pub fn result(&self) -> (Value, Value) {
        (self.content.clone(), self.output.clone())
    }

    /// The id Copilot names when it starts a subagent in the background.
    pub fn started_agent(&self) -> Option<&str> {
        let said = self.output["content"].as_str()?;
        let id = said.split_once("agent_id: ")?.1;
        let end = id.find(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        Some(&id[..end.unwrap_or(id.len())]).filter(|id| !id.is_empty())
    }

    /// `None` for a tool that has no item.
    pub fn item(
        &self,
        cli: &Cli,
        servers: &[String],
        secrets: &Secrets,
        steps_id: &str,
    ) -> Option<Item> {
        let status = self.status?;
        let shape = self.shape(cli, servers);
        match &shape {
            Shape::Hidden => return None,
            Shape::Steps => {
                let entries = entries(&self.input["steps"], "title");
                return (!entries.is_empty()).then(|| Item::Tasks {
                    id: steps_id.into(),
                    entries,
                });
            }
            Shape::Subagent => {
                let name = first_text(&self.input, &["name", "agent_type"]);
                let summary = self.output_text(cli);
                let settled = status != ToolStatus::Running;
                return Some(Item::Subagent {
                    id: self.id.clone(),
                    name: name.unwrap_or("subagent").into(),
                    status: match status {
                        ToolStatus::Running => SubagentStatus::Running,
                        ToolStatus::Done => SubagentStatus::Done,
                        ToolStatus::Stopped => SubagentStatus::Stopped,
                        _ => SubagentStatus::Failed,
                    },
                    summary: (settled && !summary.is_empty()).then_some(summary),
                    session_id: None,
                });
            }
            Shape::Server { .. } | Shape::Plain(_) => {}
        }
        let files = self.files();
        let is_server = matches!(shape, Shape::Server { .. });
        Some(Item::Tool {
            id: self.id.clone(),
            tool: match shape {
                Shape::Plain(kind) => kind,
                _ => ToolKind::Mcp,
            },
            title: self.title(&shape),
            target: self.target(&shape),
            status,
            // A server may print what it was started with.
            output: self.output(cli, is_server.then_some(secrets)),
            exit_code: self.exit_code(),
            files: (!files.is_empty()).then_some(files),
            started_at: Some(self.started_at),
            ended_at: self.ended_at,
            parent_id: self.parent.clone(),
            stoppable: false,
            shown_elsewhere: false,
        })
    }

    /// Takes the answer of the tool that read a background subagent as its summary.
    pub fn summarize(&mut self, text: &str) {
        let said = text.rsplit_once("\n[Turn ").map(|(_, turn)| turn);
        let said = said.and_then(|turn| turn.split_once("]\n")).map(|t| t.1);
        let text = said.unwrap_or_default().trim();
        self.content = json!([{ "type": "content", "content": { "type": "text", "text": text } }]);
    }

    /// Lets go of what only an open tool needs.
    pub fn forget_contents(&mut self) {
        self.content = Value::Null;
        self.output = Value::Null;
    }
}

/// The added and removed lines of one file's patch.
fn count_lines(patch: &str) -> (u32, u32) {
    let changed = patch.lines().skip_while(|line| !line.starts_with("@@"));
    changed.fold((0, 0), |(added, removed), line| {
        match line.as_bytes().first() {
            Some(b'+') => (added + 1, removed),
            Some(b'-') => (added, removed + 1),
            _ => (added, removed),
        }
    })
}

/// `text` less a last line `<shellId: n completed with exit code m>`.
fn without_shell_line(text: &str, code: i64) -> &str {
    let (before, last) = match text.rfind('\n') {
        Some(at) => (&text[..=at], &text[at + 1..]),
        None => ("", text),
    };
    let shell = last
        .strip_prefix("<shellId: ")
        .and_then(|rest| rest.strip_suffix(&format!(" completed with exit code {code}>")));
    match shell {
        Some(id) if !id.is_empty() && !id.contains(' ') => before,
        _ => text,
    }
}

/// `text` less what Antigravity writes ahead of a command's output.
fn without_exit_lead(text: &str, code: i64) -> &str {
    let timed = text.strip_prefix("Duration: ").and_then(|rest| {
        let (time, rest) = rest.split_once('\n')?;
        (!time.contains(' ')).then_some(rest)
    });
    let rest = timed.unwrap_or(text);
    let rest = rest
        .strip_prefix(&format!("Command exited with code {code}.\n\n"))
        .or_else(|| rest.strip_prefix("Command was terminated by signal or canceled.\n\n"));
    let Some(rest) = rest else { return text };
    match rest.strip_prefix("Command output:\n") {
        Some(output) => output,
        None if rest == "No output from the command." => "",
        None => text,
    }
}

/// A task list from entries that name their text in `key`.
pub(super) fn entries(list: &Value, key: &str) -> Vec<TaskEntry> {
    let list = list.as_array().into_iter().flatten();
    list.filter_map(|entry| {
        Some(TaskEntry {
            text: entry[key].as_str().filter(|text| !text.is_empty())?.into(),
            status: match entry["status"].as_str() {
                Some("in_progress") => TaskStatus::Doing,
                Some("done" | "completed") => TaskStatus::Done,
                _ => TaskStatus::Todo,
            },
        })
    })
    .collect()
}
