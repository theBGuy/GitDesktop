//! What opencode's tools, permission requests and forms mean in the contract. Pure, and total
//! over what the server may send: a field that is missing or of another type is read as absent.

use std::collections::HashSet;

use serde_json::{json, Map, Value};
use tauri_plugin_http::reqwest::Url;

use super::super::contract::{
    Answer, Approval, ApprovalAction, ApprovalEffect, ApprovalOption, FileChange, ProposedChange,
    Question, QuestionOption, SubQuestion, TaskEntry, TaskStatus, ToolFile, ToolKind,
};
use super::super::places::{from_folder, in_folder, Places, Seen};
use super::super::proposed;
use super::rules::Level;

/// How much of a tool's arguments a request shows.
const SHOWN_ARGUMENTS: usize = 2_000;
const SHORTEST_ARGUMENT: usize = 100;
const MOST_ARGUMENTS: usize = 40;
pub(super) const TITLE: usize = 200;
const NAME: usize = 80;
const RECOMMENDED: &str = " (Recommended)";
const DELETED: &str = " (deleted)";

/// The first `characters` of `text`.
pub(super) fn cut(text: &str, characters: usize) -> String {
    match text.char_indices().nth(characters) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

/// A non-blank string field.
pub(super) fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.trim().is_empty())
}

/// The picked servers, by the names they run under.
#[derive(Debug, Clone, Default)]
pub(super) struct Servers {
    names: Vec<String>,
    /// What each of the names begins with. The user never sees it.
    mark: String,
}

impl Servers {
    pub(super) fn new(mark: &str, mut names: Vec<String>) -> Self {
        // Longest first: `gd-a_b` and `gd-a` both start the tool `gd-a_b_c`.
        names.sort_by_key(|name| std::cmp::Reverse(name.len()));
        Self {
            names,
            mark: mark.into(),
        }
    }

    pub(super) fn names(&self) -> &[String] {
        &self.names
    }

    /// The server's own name and its tool's, for a tool of a picked server.
    pub(super) fn tool<'a>(&'a self, name: &'a str) -> Option<(&'a str, &'a str)> {
        self.names.iter().find_map(|server| {
            let tool = name.strip_prefix(server.as_str())?.strip_prefix('_')?;
            Some((self.plain(server), tool))
        })
    }

    fn plain<'a>(&self, server: &'a str) -> &'a str {
        server.strip_prefix(&self.mark).unwrap_or(server)
    }

    /// The same for a row that only shows the call. The agent still knows the names of earlier
    /// connections from its history. A repository can take one of those, so what decides or asks
    /// goes by `tool`. The server is `None` when it isn't picked any more: where its name ends
    /// can't be told then.
    fn shown<'a>(&'a self, name: &'a str) -> Option<(Option<&'a str>, &'a str)> {
        if let Some((server, tool)) = self.tool(name) {
            return Some((Some(server), tool));
        }
        let call = super::server::past_mark(name)?;
        let known = self.names.iter().find_map(|server| {
            let server = self.plain(server);
            let tool = call.strip_prefix(server)?.strip_prefix('_')?;
            Some((Some(server), tool))
        });
        Some(known.unwrap_or((None, call)))
    }
}

/// One file of an edit request, as the user reads it.
struct Edited {
    name: String,
    shown: String,
    verb: &'static str,
    /// Every path it covers: a moved file has two.
    paths: Vec<String>,
}

/// `path` in `folder`, spelled so that two names of one file compare.
fn comparable(folder: &str, path: &str) -> String {
    let path = in_folder(folder, path).replace('\\', "/");
    if folder.contains('\\') {
        path.to_lowercase()
    } else {
        path
    }
}

fn names_before(file: &Value) -> Option<&str> {
    let patch = file["patch"].as_str().unwrap_or_default();
    patch.lines().next()?.strip_prefix("Index: ")
}

/// The name a moved file has until then.
fn moved_from<'a>(file: &'a Value, name: &str, folder: &str) -> Option<&'a str> {
    names_before(file).filter(|before| comparable(folder, before) != comparable(folder, name))
}

/// Every file an edit request touches; `None` when one can't be read, since the user would
/// approve it unseen. A moved file is listed under its new name only. Its old one is in the
/// patch's `Index:` line and among the resources.
fn edited(request: &Value, resources: &[&str], folder: &str) -> Option<Vec<Edited>> {
    let comparable = |path: &str| comparable(folder, path);
    let mut files: Vec<Edited> = Vec::new();
    for file in request["metadata"]["files"].as_array()? {
        let name = text(file, "file")?;
        let before = moved_from(file, name, folder);
        let path = in_folder(folder, name);
        let (shown, verb) = match (file["status"].as_str()?, before) {
            ("modified", Some(before)) => (moved(folder, before, name), "move"),
            ("modified", None) => (path, "edit"),
            ("added", None) => (path, "create"),
            ("deleted", None) => (format!("{path}{DELETED}"), "delete"),
            _ => return None,
        };
        let paths = before.into_iter().chain([name]);
        let paths = paths.map(|path| in_folder(folder, path)).collect();
        if !files.iter().any(|file| file.shown == shown) {
            files.push(Edited {
                name: file_name(before.unwrap_or(name)),
                shown,
                verb,
                paths,
            });
        }
    }
    let covered = |resource: &&str| {
        let resource = comparable(resource);
        let mut paths = files.iter().flat_map(|file| &file.paths);
        paths.any(|path| comparable(path) == resource)
    };
    (!files.is_empty() && resources.iter().all(covered)).then_some(files)
}

fn moved(folder: &str, before: &str, name: &str) -> String {
    let before = in_folder(folder, before);
    format!("{before} (moved to {})", from_folder(folder, name))
}

/// The files a patch names: each as it is shown, and the paths it covers.
fn patched(patch: &str, folder: &str) -> Option<Vec<(String, Vec<String>)>> {
    let mut files: Vec<(String, Vec<String>)> = Vec::new();
    let mut last = "";
    for line in patch.lines() {
        let Some((what, name)) = line.strip_prefix("*** ").and_then(|l| l.split_once(": ")) else {
            continue;
        };
        let name = name.trim();
        let path = in_folder(folder, name);
        match what {
            "Add File" | "Update File" => files.push((path.clone(), vec![path])),
            "Delete File" => files.push((format!("{path}{DELETED}"), vec![path])),
            "Move to" => {
                let file = files.last_mut()?;
                file.0 = moved(folder, last, name);
                file.1.push(path);
            }
            _ => continue,
        }
        last = name;
    }
    (!files.is_empty()).then_some(files)
}

fn file_name(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).find(|part| !part.is_empty());
    cut(name.unwrap_or(path), NAME)
}

// ----------------------------------------------------------------- tools

/// What a tool call is shown as.
#[derive(Debug, PartialEq)]
pub(super) enum Shown {
    Tool {
        kind: ToolKind,
        title: String,
        target: Option<String>,
    },
    Subagent {
        name: String,
    },
    Tasks,
    /// A question has a request of its own.
    Nothing,
}

pub(super) const CREATE: &str = "Create a file";

pub(super) fn shown(name: &str, input: &Value, servers: &Servers) -> Shown {
    if let Some((server, tool)) = servers.shown(name) {
        return Shown::Tool {
            kind: ToolKind::Mcp,
            title: format!("Use {}", cut(tool, NAME)),
            target: server.map(str::to_string),
        };
    }
    let (kind, title) = match name {
        "shell" => (ToolKind::Run, "Run a command"),
        "edit" | "patch" => (ToolKind::Edit, "Edit a file"),
        "write" => (ToolKind::Write, "Edit a file"),
        "read" => (ToolKind::Read, "Read"),
        "glob" => (ToolKind::List, "List files"),
        "grep" => (ToolKind::Search, "Search"),
        "webfetch" => (ToolKind::WebFetch, "Open a page"),
        "websearch" => (ToolKind::WebSearch, "Search the web"),
        "todowrite" => return Shown::Tasks,
        "question" => return Shown::Nothing,
        "subagent" => {
            let name = text(input, "description").unwrap_or("Subagent");
            return Shown::Subagent {
                name: cut(name, TITLE),
            };
        }
        other => (ToolKind::Other, other),
    };
    Shown::Tool {
        kind,
        title: cut(title, NAME),
        target: crate::agent::tool_target(input),
    }
}

/// The files a finished tool changed. `write` reports none, so its own path stands in.
pub(super) fn files(
    name: &str,
    input: &Value,
    metadata: &Value,
    folder: &str,
    created: bool,
) -> Option<Vec<ToolFile>> {
    let count = |file: &Value, key: &str| file[key].as_u64().and_then(|n| u32::try_from(n).ok());
    let reported: Vec<ToolFile> = metadata["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| {
            Some(ToolFile {
                path: from_folder(folder, text(file, "file")?),
                change: match file["status"].as_str() {
                    Some("added") => FileChange::Add,
                    Some("deleted") => FileChange::Delete,
                    Some("renamed") => FileChange::Rename,
                    _ => FileChange::Edit,
                },
                additions: count(file, "additions"),
                deletions: count(file, "deletions"),
            })
        })
        .collect();
    if !reported.is_empty() {
        return Some(reported);
    }
    let path = text(input, "path").filter(|_| name == "write")?;
    Some(vec![ToolFile {
        path: from_folder(folder, path),
        change: if created {
            FileChange::Add
        } else {
            FileChange::Edit
        },
        additions: None,
        deletions: None,
    }])
}

pub(super) fn first_text(content: &Value) -> Option<&str> {
    content
        .as_array()?
        .iter()
        .find_map(|part| text(part, "text"))
}

/// A command's result without the lines that say where opencode keeps the whole of it: they
/// name files in the user's own data folder.
pub(super) fn own_output(text: &str) -> String {
    let about_storage = |line: &&str| {
        ["(no output", "[no output", "[full output saved to "]
            .iter()
            .any(|lead| line.starts_with(lead))
    };
    let lines: Vec<&str> = text
        .split('\n')
        .filter(|line| !about_storage(line))
        .collect();
    lines.join("\n").trim_end_matches('\n').to_string()
}

pub(super) fn tasks(todos: &Value) -> Option<Vec<TaskEntry>> {
    let entries = todos.as_array()?.iter().filter_map(|todo| {
        let status = match todo["status"].as_str() {
            Some("cancelled") => return None,
            Some("in_progress") => TaskStatus::Doing,
            Some("completed") => TaskStatus::Done,
            _ => TaskStatus::Todo,
        };
        Some(TaskEntry {
            text: text(todo, "content")?.to_string(),
            status,
        })
    });
    Some(entries.collect())
}

// ----------------------------------------------------------------- approvals

/// A `permission.asked` and what is known around it.
pub(super) struct Asked<'a> {
    pub(super) request: &'a Value,
    /// The tool call it belongs to: its name and input.
    pub(super) tool: Option<(&'a str, &'a Value)>,
    /// Where its paths lead. Until that is known, and the tool call looked for, nothing is
    /// shown.
    pub(super) places: Option<&'a Places>,
    pub(super) item_id: Option<String>,
    pub(super) level: Level,
    pub(super) folder: &'a str,
    pub(super) servers: &'a Servers,
    pub(super) now: i64,
}

#[derive(Debug, PartialEq)]
pub(super) enum Verdict {
    Ask(Box<Approval>),
    /// Said no to without asking the user.
    Decline(Refusal),
    /// The command it is about, or where its paths lead, has to be found out first.
    Look,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Refusal {
    ReadOnly,
    /// It can't be described, and nobody can approve what isn't shown.
    Undescribed,
}

/// What one request comes to: the fields that differ between actions.
#[derive(Default)]
struct Part {
    action: Option<ApprovalAction>,
    title: String,
    why: String,
    reason: Option<String>,
    command: Option<String>,
    paths: Option<Vec<String>>,
    changes: Vec<ProposedChange>,
    /// The words of "allow for this session", when that is offered.
    session: Option<&'static str>,
}

const FOR_A_COMMAND: &str = "Allow this exact command for this session";
const FOR_A_FILE: &str = "Allow edits to this file for this session";
const FOR_THE_FILES: &str = "Allow edits to these files for this session";
const FOR_AN_ADDRESS: &str = "Allow this address for this session";
const FOR_A_TOOL: &str = "Allow this tool for this session";

/// Every path a request names, spelled whole.
pub(super) fn paths(request: &Value, input: &Value, folder: &str) -> Vec<String> {
    let strings = |list: &Value| -> Vec<String> {
        let list = list.as_array().into_iter().flatten();
        list.filter_map(Value::as_str).map(str::to_string).collect()
    };
    let mut names = strings(&request["resources"]);
    for name in &mut names {
        if let Some(inside) = name.strip_suffix("/*") {
            *name = inside.to_string();
        }
    }
    for file in request["metadata"]["files"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let of_file = text(file, "file").into_iter().chain(names_before(file));
        names.extend(of_file.map(str::to_string));
    }
    names.extend(text(input, "path").map(str::to_string));
    let patch = text(input, "patchText").and_then(|patch| patched(patch, folder));
    names.extend(patch.into_iter().flatten().flat_map(|(_, paths)| paths));
    names.retain(|name| !name.trim().is_empty() && name != "*");
    names.iter().map(|name| in_folder(folder, name)).collect()
}

pub(super) fn approval(asked: &Asked<'_>) -> Verdict {
    let request = asked.request;
    let (Some(id), Some(action)) = (text(request, "id"), text(request, "action")) else {
        return Verdict::Decline(Refusal::Undescribed);
    };
    if !asked
        .level
        .offers(action, asked.servers.tool(action).is_some())
    {
        return Verdict::Decline(Refusal::ReadOnly);
    }
    let settled = action != "edit" && action != "external_directory";
    let settled = settled && (action != "shell" || asked.tool.is_some());
    let nowhere = Places::default();
    let places = match asked.places {
        Some(places) => places,
        None if settled => &nowhere,
        None => return Verdict::Look,
    };
    let Some(part) = part(asked, action, places) else {
        return Verdict::Decline(Refusal::Undescribed);
    };
    let kind = part.action.unwrap_or(ApprovalAction::Other);
    let option = |id: &str, effect, label: Option<&str>| ApprovalOption {
        id: id.into(),
        effect,
        label: label.map(str::to_string),
    };
    let mut options = vec![option(ONCE, ApprovalEffect::AllowOnce, None)];
    if let Some(label) = part.session {
        options.push(option(SESSION, ApprovalEffect::AllowSession, Some(label)));
    }
    options.push(option(NO, ApprovalEffect::Decline, None));
    let cwd = (kind == ApprovalAction::Command).then(|| {
        let named = asked.tool.and_then(|(_, input)| text(input, "workdir"));
        named.map_or_else(
            || asked.folder.to_string(),
            |folder| in_folder(asked.folder, folder),
        )
    });
    let why = match kind {
        _ if !part.why.is_empty() => &part.why,
        ApprovalAction::Command | ApprovalAction::Edit if asked.level == Level::AskAll => {
            "You asked to approve each command and edit."
        }
        ApprovalAction::Command => "Commands ask first.",
        _ => "",
    };
    Verdict::Ask(Box::new(Approval {
        id: id.to_string(),
        turn_id: String::new(),
        item_id: asked.item_id.clone(),
        at: asked.now,
        action: kind,
        title: format!("opencode wants to {}", part.title),
        why: why.to_string(),
        reason: part.reason,
        command: part.command,
        cwd,
        paths: part.paths,
        changes: (!part.changes.is_empty()).then_some(part.changes),
        asks: None,
        options,
        takes_feedback: true,
    }))
}

pub(super) const ONCE: &str = "once";
pub(super) const SESSION: &str = "session";
pub(super) const NO: &str = "no";

/// What an edit request says of each file.
fn reported_changes(request: &Value, folder: &str, places: &Places) -> Vec<ProposedChange> {
    let files = request["metadata"]["files"]
        .as_array()
        .into_iter()
        .flatten();
    let change = |file: &Value| {
        let name = text(file, "file")?;
        let path = in_folder(folder, name);
        let lands = file["status"] == "added" || moved_from(file, name, folder).is_some();
        let change = match file["patch"].as_str() {
            Some(patch) => proposed::diff(&path, patch),
            None => proposed::untold(&path),
        };
        Some(proposed::over(!lands || places.is_free(&path), change))
    };
    files.filter_map(change).collect()
}

/// The same from what the tool was given, where the request is only about a folder.
fn given_changes(input: &Value, folder: &str, places: &Places) -> Vec<ProposedChange> {
    let word = |key: &str| input[key].as_str();
    let Some(path) = word("path").map(|path| in_folder(folder, path)) else {
        let is_free = |name: &str| places.is_free(&in_folder(folder, name));
        let files = word("patchText").map(|patch| proposed::patch(patch, is_free));
        let mut files = files.unwrap_or_default();
        for file in &mut files {
            file.path = in_folder(folder, &file.path);
        }
        return files;
    };
    vec![
        match (word("oldString"), word("newString"), word("content")) {
            // It names one place, and there may be more.
            (Some(old), Some(new), _) => {
                let change = ProposedChange {
                    is_cut: input["replaceAll"] == true,
                    places: proposed::places_of(old, places.holds(&path)),
                    ..proposed::replace(&path, old, new)
                };
                proposed::over(!old.is_empty() || places.is_free(&path), change)
            }
            (_, _, Some(text)) => {
                proposed::over(places.is_free(&path), proposed::replace(&path, "", text))
            }
            _ => proposed::untold(&path),
        },
    ]
}

/// `None` when nothing here says what would be approved.
fn part(asked: &Asked<'_>, action: &str, places: &Places) -> Option<Part> {
    let request = asked.request;
    let resources: Vec<&str> = request["resources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|resource| !resource.trim().is_empty())
        .collect();
    let named = || resources.iter().filter(|resource| **resource != "*");
    let input = asked.tool.map(|(_, input)| input).unwrap_or(&Value::Null);
    let absolute = |path: &str| in_folder(asked.folder, path);
    let own_path = || text(input, "path").map(absolute);
    let outside = || -> Vec<String> {
        let folders = named().map(|resource| absolute(resource.trim_end_matches("/*")));
        folders.collect()
    };
    // The resources leave out the parts of a command that need no rule, so the command the
    // tool was given is what the user reads.
    let whole = text(input, "command").map(str::to_string);
    let joined = || {
        let joined = named().copied().collect::<Vec<_>>().join("; ");
        (!joined.is_empty()).then_some(joined)
    };

    if let Some((server, tool)) = asked.servers.tool(action) {
        let arguments = request["metadata"]["input"].as_object();
        return Some(Part {
            action: Some(ApprovalAction::Mcp),
            title: format!("use {server}"),
            reason: arguments_shown(arguments.or(input.as_object())),
            // Names the tool, so that allowing it never allows another one.
            command: Some(format!("{server}/{tool}")),
            session: Some(FOR_A_TOOL),
            ..Part::default()
        });
    }
    Some(match action {
        "shell" => Part {
            action: Some(ApprovalAction::Command),
            title: "run a command".into(),
            session: whole.is_some().then_some(FOR_A_COMMAND),
            command: Some(whole.or_else(joined)?),
            ..Part::default()
        },
        "edit" => {
            let resources: Vec<&str> = named().copied().collect();
            let files = edited(request, &resources, asked.folder)?;
            let (title, session) = match files.as_slice() {
                [file] => (format!("{} {}", file.verb, file.name), FOR_A_FILE),
                several => (format!("edit {} files", several.len()), FOR_THE_FILES),
            };
            let covered: Vec<&String> = files.iter().flat_map(|file| &file.paths).collect();
            let spelled = |path: &String| comparable(asked.folder, path);
            let is_new = |path: &String| !covered.iter().any(|p| spelled(p) == spelled(path));
            // What the patch says and opencode's list leaves out.
            let patch = text(input, "patchText").and_then(|patch| patched(patch, asked.folder));
            let extra = patch.unwrap_or_default().into_iter();
            let extra = extra.filter(|(_, paths)| paths.iter().any(is_new));
            let extra: Vec<(String, Vec<String>)> = extra.collect();
            let listed = files
                .iter()
                .map(|file| (file.shown.clone(), file.paths.clone()));
            let mut seen = Seen::default();
            let shown = listed.chain(extra);
            let shown = shown.map(|(shown, paths)| shown + &seen.add(places, &paths));
            let shown: Vec<String> = shown.collect();
            let why = seen.why();
            let deletes = shown.iter().any(|file| file.contains(DELETED));
            Part {
                action: Some(ApprovalAction::Edit),
                title: if seen.outside {
                    format!("{title} outside this folder")
                } else {
                    title
                },
                paths: Some(shown),
                changes: reported_changes(request, asked.folder, places),
                session: (why.is_empty() && !deletes).then_some(session),
                why,
                ..Part::default()
            }
        }
        "external_directory" => {
            let (kind, title) = match asked.tool.map(|(name, _)| name) {
                Some("shell") => (
                    ApprovalAction::Command,
                    "run a command outside this folder".into(),
                ),
                Some("edit" | "write" | "patch") => (
                    ApprovalAction::Edit,
                    "edit a file outside this folder".into(),
                ),
                Some("read" | "glob" | "grep") => {
                    (ApprovalAction::Other, "read outside this folder".into())
                }
                // What it does there isn't known, so the title doesn't say it only reads.
                Some(other) => (
                    ApprovalAction::Other,
                    format!("use {} outside this folder", cut(other, NAME)),
                ),
                None => (
                    ApprovalAction::Other,
                    "use something outside this folder".to_string(),
                ),
            };
            let reason = arguments_shown(input.as_object())
                .filter(|_| kind == ApprovalAction::Other && !title.starts_with("read"));
            let mut files = match (own_path(), text(input, "patchText")) {
                (Some(path), _) => vec![(path.clone(), vec![path])],
                (None, Some(patch)) => patched(patch, asked.folder)?,
                (None, None) => Vec::new(),
            };
            // A folder it asks for that none of these is in: the path may be a link to it.
            for folder in outside() {
                let within = comparable(asked.folder, &format!("{folder}/"));
                let mut paths = files.iter().flat_map(|(_, paths)| paths);
                if !paths
                    .any(|path| comparable(asked.folder, &format!("{path}/")).starts_with(&within))
                {
                    files.push((folder.clone(), vec![folder]));
                }
            }
            let mut seen = Seen::default();
            let files = files.into_iter();
            let paths = files.map(|(shown, paths)| shown + &seen.add(places, &paths));
            let paths: Vec<String> = paths.collect();
            // opencode found it outside, wherever its place seems to be.
            let seen = Seen {
                outside: true,
                unknown: false,
                ..seen
            };
            let command = whole.filter(|_| kind == ApprovalAction::Command);
            if paths.is_empty() && command.is_none() {
                return None;
            }
            Part {
                action: Some(kind),
                title,
                why: seen.why(),
                reason,
                command,
                paths: Some(paths),
                changes: match kind {
                    ApprovalAction::Edit => given_changes(input, asked.folder, places),
                    _ => Vec::new(),
                },
                ..Part::default()
            }
        }
        "webfetch" => {
            let address = text(input, "url").or_else(|| named().next().copied())?;
            // A parser finds the host: by eye, `https://a.example\@b.example/` reads as b's.
            let host = Url::parse(address).ok()?.host_str()?.to_string();
            Part {
                action: Some(ApprovalAction::Network),
                title: format!("open a page on {}", cut(&host, TITLE)),
                command: Some(address.to_string()),
                session: Some(FOR_AN_ADDRESS),
                ..Part::default()
            }
        }
        "websearch" => Part {
            action: Some(ApprovalAction::Network),
            title: "search the web".into(),
            command: Some(text(input, "query").map(str::to_string).or_else(joined)?),
            session: Some("Allow this search for this session"),
            ..Part::default()
        },
        "read" => {
            let path = own_path().or_else(|| named().next().map(|path| absolute(path)))?;
            Part {
                title: format!("read {}", file_name(&path)),
                why: "This file may hold secrets.".into(),
                paths: Some(vec![path]),
                ..Part::default()
            }
        }
        "skill" => Part {
            title: format!("use the skill {}", cut(&joined()?, NAME)),
            ..Part::default()
        },
        other => {
            let reason = arguments_shown(input.as_object());
            let command = joined().map(|text| shortened(&text, SHOWN_ARGUMENTS));
            if reason.is_none() && command.is_none() {
                return None;
            }
            Part {
                title: format!("use {}", cut(other, NAME)),
                reason,
                command,
                ..Part::default()
            }
        }
    })
}

fn arguments_shown(arguments: Option<&Map<String, Value>>) -> Option<String> {
    let arguments = arguments.filter(|arguments| !arguments.is_empty())?;
    let room = (SHOWN_ARGUMENTS / arguments.len()).max(SHORTEST_ARGUMENT);
    let shown = arguments.iter().take(MOST_ARGUMENTS).map(|(name, value)| {
        let whole = value
            .as_str()
            .map_or_else(|| value.to_string(), str::to_string);
        let value = if whole.chars().count() > room {
            json!(shortened(&whole, room))
        } else {
            value.clone()
        };
        format!("{}:{value}", json!(shortened(name, NAME)))
    });
    let shown = shown.collect::<Vec<_>>().join(",");
    let more = arguments.len().saturating_sub(MOST_ARGUMENTS);
    Some(match more {
        0 => format!("{{{shown}}}"),
        more => format!("{{{shown}}} and {more} more"),
    })
}

/// The start of `text`, and how much of it is missing.
fn shortened(text: &str, characters: usize) -> String {
    match text.chars().count().checked_sub(characters) {
        None | Some(0) => text.to_string(),
        Some(more) => format!("{} ({more} more characters)", cut(text, characters)),
    }
}

// ----------------------------------------------------------------- questions

/// The questions of a form the `question` tool opened; `None` for any other form.
pub(super) fn question(form: &Value, item_id: Option<String>, now: i64) -> Option<Question> {
    if form["metadata"]["kind"] != "question" {
        return None;
    }
    let questions: Vec<SubQuestion> = form["fields"]
        .as_array()?
        .iter()
        .map(|field| {
            Some(SubQuestion {
                id: text(field, "key")?.to_string(),
                text: text(field, "description")
                    .or(text(field, "title"))?
                    .to_string(),
                multi: field["type"] == "multiselect",
                allow_text: field["custom"] == true,
                options: shown_options(field)
                    .into_iter()
                    .map(|(shown, _)| shown)
                    .collect(),
            })
        })
        // One field nobody can answer makes the whole form one the user can't.
        .collect::<Option<_>>()?;
    let answerable = |q: &SubQuestion| q.allow_text || !q.options.is_empty();
    if questions.is_empty() || !questions.iter().all(answerable) {
        return None;
    }
    Some(Question {
        id: text(form, "id")?.to_string(),
        turn_id: String::new(),
        item_id,
        at: now,
        blocking: true,
        questions,
        flagged: None,
    })
}

/// A field's options, each with the value that answers for it. The page tells options apart by
/// their labels alone, so no two of a field read the same.
fn shown_options(field: &Value) -> Vec<(QuestionOption, String)> {
    let options = field["options"].as_array().into_iter().flatten();
    let options: Vec<(&str, &Value)> = options
        .filter_map(|option| Some((text(option, "label")?, option)))
        .collect();
    let is_named = |name: &str| options.iter().any(|(label, _)| *label == name);
    let shorter: Vec<&str> = options
        .iter()
        .map(|(label, _)| {
            let plain = label.strip_suffix(RECOMMENDED);
            let plain = plain.filter(|plain| !plain.is_empty() && !is_named(plain));
            plain.unwrap_or(label)
        })
        .collect();
    let is_alone = |name: &str| shorter.iter().filter(|other| **other == name).count() == 1;
    let alone = shorter.iter().filter(|name| is_alone(name));
    let mut taken: HashSet<String> = alone.map(|name| name.to_string()).collect();
    let mut shown = Vec::new();
    for ((exact, option), name) in options.iter().zip(&shorter) {
        let value = option["value"].as_str().unwrap_or(exact);
        let mut label = name.to_string();
        if !is_alone(name) {
            if value != *exact {
                label = format!("{name} ({})", cut(value, NAME));
            }
            let (first, mut number) = (label.clone(), 2);
            while !taken.insert(label.clone()) {
                label = format!("{first} ({number})");
                number += 1;
            }
        }
        let option = QuestionOption {
            label,
            detail: text(option, "description").map(str::to_string),
            recommended: exact.ends_with(RECOMMENDED),
        };
        shown.push((option, value.to_string()));
    }
    shown
}

/// The form's answer: each option by its own value, which isn't always the label shown.
pub(super) fn answers(form: &Value, answers: &[Answer]) -> Value {
    let mut out = Map::new();
    for field in form["fields"].as_array().into_iter().flatten() {
        let Some(key) = text(field, "key") else {
            continue;
        };
        let Some(answer) = answers.iter().find(|answer| answer.question_id == key) else {
            continue;
        };
        let options = shown_options(field);
        let value_of = |label: &String| {
            let mut options = options.iter();
            let chosen = options.find(|(shown, _)| shown.label == *label);
            chosen.map_or(label, |(_, value)| value).clone()
        };
        let mut values: Vec<String> = answer.labels.iter().map(value_of).collect();
        let typed = answer
            .text
            .as_deref()
            .filter(|text| !text.trim().is_empty());
        if field["type"] == "multiselect" {
            values.extend(typed.map(str::to_string));
            if !values.is_empty() {
                out.insert(key.into(), json!(values));
            }
        } else if let Some(value) = typed.map(str::to_string).or(values.into_iter().next()) {
            out.insert(key.into(), json!(value));
        }
    }
    Value::Object(out)
}
