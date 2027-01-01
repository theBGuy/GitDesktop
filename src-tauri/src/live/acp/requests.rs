//! What the CLI asks: approvals and questions, as requests the user sees and as the answers
//! the CLI reads.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Map, Number, Value};

use super::super::contract::{
    Access, Answer, Approval, ApprovalAction, ApprovalEffect, ApprovalOption, Permission,
    ProposedChange, Question, QuestionOption, Reply, Request, SubQuestion, ToolKind,
};
use super::super::places::{self, are_ordinary, in_folder, Places};
use super::super::proposed::{self, OnDisk};
use super::super::shown::{shown_arguments, to_one_file};
use super::cli::{is_read_only, Cli};
use super::tools::{cut, plain_path, Shape, Tool};
use crate::error::{AppError, AppResult};

const TITLE_CHARACTERS: usize = 200;
/// What Antigravity says of every form.
const NO_MESSAGE: &str = "The agent has a question.";
/// Where a tool's input names a file or a folder; the source of a move goes ahead of its goal.
const PATH_KEYS: [&str; 14] = [
    "path",
    "Path",
    "paths",
    "fileName",
    "filePath",
    "file_path",
    "TargetFile",
    "AbsolutePath",
    "SearchPath",
    "DirectoryPath",
    "oldPath",
    "old_path",
    "newPath",
    "new_path",
];
/// Where a tool's input holds a patch as text.
const PATCH_KEYS: [&str; 3] = ["patch", "input", "diff"];

/// The session a request comes from.
pub(super) struct Around<'a> {
    pub cli: &'static Cli,
    pub access: Access,
    pub permission: Permission,
    pub cwd: &'a Path,
    /// Where a relative path starts, when that isn't `cwd`.
    pub started_in: Option<&'a Path>,
    pub servers: &'a [String],
    /// The CLI told of the tool before it asked, so its kind is the tool's own.
    pub announced: bool,
    /// The user can see the tool's item.
    pub shown: bool,
    /// Where the paths of a change lead, once that was looked up.
    pub places: Option<&'a Places>,
    /// What the user has said yes to in this turn: a tool's id and a file of its.
    pub agreed: Option<&'a HashSet<(String, String)>>,
    pub request_id: String,
    pub now: i64,
}

/// What an open request needs to be answered.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Asked {
    Permission {
        /// The CLI's own id for a no.
        reject: Option<String>,
        offered: Vec<Offer>,
        /// The files it would change, each spelled whole.
        changes: Vec<String>,
    },
    Form(Vec<Field>),
}

/// An option the user was offered, and the CLI's id it stands for.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Offer {
    id: String,
    sends: Option<String>,
    no: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Field {
    key: String,
    kind: FieldKind,
    /// The field beside it that takes the user's own words.
    other: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum FieldKind {
    Text,
    Integer,
    Number,
    YesNo,
    /// Labels and what each stands for.
    One(Vec<(String, Value)>),
    Many(Vec<(String, Value)>),
}

pub(super) enum Verdict {
    Ask(Box<Request>, Asked),
    /// The driver's own yes, with the CLI's id for it.
    Yes(String),
    /// These paths have to be looked up on the disk first.
    Look(Vec<String>),
    /// The session's access rules it out: a file change or a command.
    ReadOnly,
    /// The same, for something the CLI doesn't put a kind to.
    Unnamed,
    /// The same, for a read that leads out of the repository.
    Outside,
    /// Nothing says what a yes would allow.
    Unclear,
}

pub(super) fn cancelled(asked: &Asked) -> Value {
    match asked {
        Asked::Permission { .. } => json!({ "outcome": { "outcome": "cancelled" } }),
        Asked::Form(_) => json!({ "action": "cancel" }),
    }
}

/// The options of one kind, each with its name. An id is never read for its meaning.
fn choices_of(params: &Value, kind: &str) -> Vec<(String, String)> {
    let options = params["options"].as_array().into_iter().flatten();
    let options = options.filter(|option| option["kind"] == kind);
    let named = options.filter_map(|option| {
        let id = option["optionId"].as_str()?;
        let name = text(&[option], &["name"]).unwrap_or(id);
        Some((id.to_string(), cut(name, TITLE_CHARACTERS)))
    });
    named.collect()
}

/// A permission request before anything is offered.
pub(super) fn permission(params: &Value) -> Asked {
    let mut rejects = choices_of(params, "reject_once").into_iter();
    Asked::Permission {
        reject: rejects.next().map(|(id, _)| id),
        offered: Vec::new(),
        changes: Vec::new(),
    }
}

fn select(option: &Option<String>) -> Value {
    match option {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

pub(super) fn allowed(option: String) -> Value {
    select(&Some(option))
}

pub(super) fn rejected(asked: &Asked) -> Value {
    match asked {
        Asked::Permission { reject, .. } => select(reject),
        Asked::Form(_) => json!({ "action": "decline" }),
    }
}

fn unfit(cli: &Cli) -> AppError {
    AppError::InvalidArgument(format!("this answer doesn't fit what {} asked", cli.name))
}

/// What a reply sends back, and whether it was a no.
pub(super) fn answer(cli: &Cli, asked: &Asked, reply: &Reply) -> AppResult<(Value, bool)> {
    match (asked, reply) {
        (Asked::Permission { offered, .. }, Reply::Approve { option_id }) => {
            let offer = offered.iter().find(|offer| offer.id == *option_id);
            let offer = offer.ok_or_else(|| unfit(cli))?;
            Ok((select(&offer.sends), offer.no))
        }
        (Asked::Permission { .. }, Reply::Decline { .. }) => Ok((rejected(asked), true)),
        (Asked::Form(_), Reply::Skip | Reply::Decline { .. }) => Ok((rejected(asked), false)),
        (Asked::Form(fields), Reply::Answer { answers }) => {
            let content = form_content(fields, answers).ok_or_else(|| unfit(cli))?;
            Ok((json!({ "action": "accept", "content": content }), false))
        }
        _ => Err(unfit(cli)),
    }
}

// ----------------------------------------------------------------- approvals

/// `path` in the one spelling that two names of a file are compared in.
fn spelled(path: &str) -> String {
    let path = plain_path(path).replace('\\', "/");
    let path = path.trim_end_matches('/').to_string();
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

fn is_absolute(spelled: &str) -> bool {
    spelled.starts_with('/') || spelled.as_bytes().get(1) == Some(&b':')
}

/// Whether `path` is an address or starts in a home folder.
fn is_elsewhere(path: &str) -> bool {
    path.starts_with('~') || path.starts_with("file:") || path.contains("://")
}

/// Whether `path` stays inside `folder` by its spelling. A relative path is read from
/// `folder`; one with a `..` may leave it, and an address or a home folder is outside.
fn is_inside(folder: &Path, path: &str) -> bool {
    let (folder, path) = (spelled(&folder.to_string_lossy()), spelled(path));
    if is_elsewhere(&path) || path.split('/').any(|part| part == "..") {
        return false;
    }
    !is_absolute(&path)
        || path
            .strip_prefix(&folder)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Whether `path` ends up inside `repo` once every link on it is followed. A path that isn't
/// spelled inside it is never looked up: on Windows that could reach another computer.
fn leads_into(repo: &Path, path: &str, started_in: &Path) -> bool {
    let Ok(real_repo) = repo.canonicalize() else {
        return false;
    };
    let given = started_in.join(plain_path(path));
    let mut flat = PathBuf::new();
    for part in given.components() {
        match part {
            Component::ParentDir => drop(flat.pop()),
            part => flat.push(part),
        }
    }
    let spelling = flat.to_string_lossy();
    // Windows gives a looked-up path a prefix that nobody writes.
    let plain_repo = real_repo.to_string_lossy();
    let plain_repo = Path::new(plain_repo.strip_prefix(r"\\?\").unwrap_or(&plain_repo));
    if !is_inside(repo, &spelling) && !is_inside(plain_repo, &spelling) {
        return false;
    }
    // Behind a link, `..` means one folder by its spelling and another on disk, so both have to
    // be inside. What doesn't exist is judged by the folder it would be in.
    let ends_inside = |path: &Path| {
        let known = path.ancestors().find_map(|part| part.canonicalize().ok());
        known.is_some_and(|known| known.starts_with(&real_repo))
    };
    ends_inside(&given) && ends_inside(&flat)
}

fn text<'a>(values: &[&'a Value], keys: &[&str]) -> Option<&'a str> {
    for value in values {
        for key in keys {
            let found = value[*key].as_str().filter(|text| !text.trim().is_empty());
            if found.is_some() {
                return found;
            }
        }
    }
    None
}

/// The first of `values` that says something, as the user sees it.
fn arguments(values: [&Value; 2]) -> Option<String> {
    values.into_iter().find_map(shown_arguments)
}

/// What a request wants, in the user's terms.
struct Wanted {
    action: ApprovalAction,
    /// Completes "Copilot …".
    title: String,
    command: Option<String>,
    reason: Option<String>,
    /// What "for this session" would allow, in the exact width the engine remembers it.
    session: Option<&'static str>,
}

/// A permission request with everything that decides what its card says.
struct Seen<'a> {
    call: &'a Value,
    /// Its tool as already known, or as the request itself describes it.
    tool: &'a Tool,
    shape: Shape,
    files: Vec<Touched>,
    outside: bool,
    /// Copilot asks about a path of the tool, not about the tool.
    for_path: bool,
    /// The tool only reads. Copilot says "read" of any path outside the folder, so there only
    /// the tool's own word counts.
    reads: bool,
}

/// What a file change does beyond writing in place.
#[derive(Clone, Copy, PartialEq)]
enum Change {
    Edit,
    Delete,
    Move,
}

impl Seen<'_> {
    fn change(&self) -> Change {
        let is = |kind: &str| self.tool.kind == kind || self.call["kind"] == kind;
        if is("delete") {
            Change::Delete
        } else if is("move") {
            Change::Move
        } else {
            Change::Edit
        }
    }

    /// What a change does, when it is about one file.
    fn in_words(&self) -> Option<String> {
        let change = self.change();
        let file = match &self.files[..] {
            [file] => file,
            [from, to]
                if change == Change::Move && (&from.end, &to.end) == (&End::Stays, &End::Stays) =>
            {
                from
            }
            _ => return None,
        };
        let verb = match (change, &file.end) {
            (Change::Delete, _) | (_, End::Gone) => "delete",
            (Change::Move, _) | (_, End::MovedTo(_)) => "move",
            (Change::Edit, End::Stays) => "edit",
        };
        to_one_file(verb, &file.path)
    }

    fn plain_kind(&self) -> ToolKind {
        match self.shape {
            Shape::Plain(kind) => kind,
            _ => ToolKind::Other,
        }
    }
}

/// Reads a permission request, and settles by itself what the session doesn't allow.
pub(super) fn approval(params: &Value, tool: &Tool, around: Around<'_>) -> Verdict {
    let cli = around.cli;
    let call = &params["toolCall"];
    let shape = tool.asked_shape(call, cli, around.servers);
    let is_reader = matches!(
        shape,
        Shape::Plain(ToolKind::Read | ToolKind::Search | ToolKind::List)
    );
    // It asks to "read" a path only when that lies outside the folder, for a write too.
    let is_change = matches!(shape, Shape::Plain(ToolKind::Edit | ToolKind::Write));
    let (files, complete) = asked_files(call, tool, around.cwd, is_change);
    let for_path = cli.is_copilot() && call["kind"] == "read" && !files.is_empty();
    let is_command = shape == Shape::Plain(ToolKind::Run);
    let folder = text(&[&call["rawInput"], &tool.input], &["Cwd", "cwd"]);
    let folder = folder.filter(|_| is_command).map(plain_path);
    let read_only = is_read_only(around.access);
    let whole = |path: &str| in_folder(&around.cwd.to_string_lossy(), path);
    let mut disk = places::Seen::default();
    // For each file, where its paths really lead.
    let mut leads = vec![String::new(); files.len()];
    let outside = if is_change && complete && !read_only {
        let named = files.iter().flat_map(Touched::paths);
        let named = named.filter(|path| !is_elsewhere(path)).map(whole);
        let Some(places) = around.places else {
            return Verdict::Look(named.collect());
        };
        for (file, leads) in files.iter().zip(&mut leads) {
            for path in file.paths() {
                match is_elsewhere(path) {
                    true => disk.outside = true,
                    false => *leads += &disk.add(places, &[whole(path)]),
                }
            }
        }
        // Copilot found it outside, wherever its place seems to be.
        disk.outside |= for_path;
        disk.outside
    } else {
        let mut named = files
            .iter()
            .flat_map(Touched::paths)
            .chain(folder.as_deref());
        for_path || named.any(|path| !is_inside(around.cwd, path))
    };
    let seen = Seen {
        call,
        tool,
        shape,
        outside,
        files,
        for_path,
        reads: is_reader && (around.announced || !cli.is_copilot()),
    };
    if is_change && !complete {
        return Verdict::Unclear;
    }
    if cli.is_copilot() && read_only && seen.reads {
        // It starts outside the repository, so it asks for each read there.
        let started_in = around.started_in.unwrap_or(around.cwd);
        let leads_into = |path: &str| leads_into(around.cwd, path, started_in);
        let mut paths = seen.files.iter().flat_map(Touched::paths).peekable();
        let inside = complete && paths.peek().is_some() && paths.all(leads_into);
        let allow = choices_of(params, "allow_once").into_iter().next();
        return match allow.filter(|_| inside) {
            Some((id, _)) => Verdict::Yes(id),
            None => Verdict::Outside,
        };
    }
    let Some(wanted) = wanted(cli, &seen) else {
        return Verdict::Unclear;
    };
    let action = wanted.action;
    // Research may also use Copilot's own servers, which can't be told from anything else.
    let unknown = action == ApprovalAction::Other && around.access == Access::Plan;
    if cli.is_copilot() && unknown {
        return Verdict::Unnamed;
    }
    let outside = seen.outside;
    let changes = matches!(action, ApprovalAction::Command | ApprovalAction::Edit);
    let unknown_outside = action == ApprovalAction::Other && outside && !seen.reads;
    if read_only && changes {
        return Verdict::ReadOnly;
    }
    if read_only && unknown_outside {
        return Verdict::Unnamed;
    }
    let paths: Vec<String> = match (seen.change(), &seen.files[..]) {
        (Change::Move, [from, to])
            if is_change && from.end == End::Stays && to.end == End::Stays =>
        {
            let leads = leads.concat();
            vec![format!("{} (moved to {}){leads}", from.path, to.path)]
        }
        // Unless its patch says which of them goes where.
        (Change::Move, files) if is_change && files.iter().any(|file| file.goal().is_none()) => {
            return Verdict::Unclear
        }
        (change, files) => {
            let gone = is_change && change == Change::Delete;
            let shown = |(file, leads): (&Touched, &String)| match gone {
                true => format!("{} (deleted){leads}", file.path),
                false => file.shown() + leads,
            };
            files.iter().zip(&leads).map(shown).collect()
        }
    };
    let changed = seen.files.iter().filter(|_| is_change);
    let changed: Vec<&str> = changed.flat_map(Touched::paths).collect();
    if around.access == Access::Edit && around.permission == Permission::EditFreely {
        let is_ordinary = |path: &str| {
            let places = around.places.filter(|_| !for_path && !is_elsewhere(path));
            places.is_some_and(|places| are_ordinary(places, &[whole(path)]))
        };
        // Copilot asks twice about a file outside and once per file of a patch, while each
        // card shows all of them.
        let is_agreed = |path: &str| {
            let asked = (tool.id.clone(), spelled(&whole(path)));
            around.agreed.is_some_and(|agreed| agreed.contains(&asked))
        };
        let settled = |path: &&str| is_ordinary(path) || is_agreed(path);
        if let [(id, _)] = &choices_of(params, "allow_once")[..] {
            if !changed.is_empty() && changed.iter().all(settled) {
                return Verdict::Yes(id.clone());
            }
        }
    }

    let asks_all = around.access == Access::Edit && around.permission == Permission::AskAll;
    let found = disk.why();
    let why = if !found.is_empty() {
        &found
    } else if outside {
        "This is outside the session's folder."
    } else if changes && asks_all {
        "You asked to approve each command and edit."
    } else if action == ApprovalAction::Command {
        "Commands ask first."
    } else {
        ""
    };
    let session = wanted.session.filter(|_| !outside && found.is_empty());
    let (options, mut asked) = offers(params, session);
    if let Asked::Permission { changes, .. } = &mut asked {
        let whole = |path: &&str| spelled(&whole(path));
        *changes = changed.iter().map(whole).collect();
    }
    let approval = Approval {
        id: around.request_id,
        turn_id: String::new(),
        item_id: around.shown.then(|| tool.id.clone()),
        at: around.now,
        action,
        title: format!("{} {}", cli.name, wanted.title),
        why: why.into(),
        reason: wanted.reason.filter(|reason| !reason.trim().is_empty()),
        command: wanted.command,
        cwd: folder,
        paths: (!paths.is_empty()).then_some(paths),
        changes: (action == ApprovalAction::Edit).then(|| {
            let is_free = |path: &str| {
                let places = around.places;
                places.is_some_and(|places| places.is_free(&whole(path)))
            };
            let holds = |path: &str| {
                let places = around.places;
                places.map_or(OnDisk::Unknown, |places| places.holds(&whole(path)).clone())
            };
            proposed_changes(&seen, whole, is_free, holds)
        }),
        asks: None,
        options,
        takes_feedback: false,
    };
    Verdict::Ask(Box::new(Request::Approval(approval)), asked)
}

/// Whether a tool of Antigravity was told to write at each place its text stands, of which the
/// request shows one.
fn changes_every_place(input: &Value) -> bool {
    match input {
        Value::Object(fields) => fields.iter().any(|(name, value)| {
            (name == "AllowMultiple" && value == &Value::Bool(true)) || changes_every_place(value)
        }),
        Value::Array(items) => items.iter().any(changes_every_place),
        _ => false,
    }
}

/// What the request says of each file it would write: in its own content, in its tool's, or as
/// a patch in what the tool was given. `is_free` = nothing is lost by writing there, `holds` =
/// what stands there now.
fn proposed_changes(
    seen: &Seen<'_>,
    whole: impl Fn(&str) -> String,
    is_free: impl Fn(&str) -> bool,
    holds: impl Fn(&str) -> OnDisk,
) -> Vec<ProposedChange> {
    let (call, tool) = (seen.call, seen.tool);
    let everywhere = [&call["rawInput"], &tool.input];
    let everywhere = everywhere.into_iter().any(changes_every_place);
    let same = |a: &str, b: &str| spelled(&whole(a)) == spelled(&whole(b));
    // Each place was looked up in one of its spellings, and a patch has its own.
    let is_free = |path: &str| {
        let mut known = seen.files.iter().flat_map(Touched::paths);
        match &seen.files[..] {
            [file] if file.goal().is_none() => is_free(&file.path),
            _ => is_free(known.find(|known| same(known, path)).unwrap_or(path)),
        }
    };
    let told = |part: &Value| {
        let (path, new) = (part["path"].as_str()?, part["newText"].as_str()?);
        let path = plain_path(path);
        let old = part["oldText"].as_str().unwrap_or_default();
        let change = ProposedChange {
            is_cut: everywhere,
            places: proposed::places_of(old, &holds(&path)),
            ..proposed::replace(&path, old, new)
        };
        // Without an old text it would be a new file.
        Some(proposed::over(!old.is_empty() || is_free(&path), change))
    };
    let contents = [&call["content"], &tool.content].map(|content| {
        let parts = content.as_array().into_iter().flatten();
        let parts = parts.filter(|part| part["type"] == "diff");
        parts.filter_map(told).collect::<Vec<_>>()
    });
    let inputs = [&call["rawInput"], &tool.input].into_iter();
    let patches = inputs.flat_map(|input| {
        let named = PATCH_KEYS.iter().map(move |key| &input[*key]);
        std::iter::once(input)
            .chain(named)
            .filter_map(Value::as_str)
    });
    let patches = patches.map(|patch| proposed::patch(patch, is_free));
    let mut every = contents.into_iter().chain(patches);
    let changes = every.find(|changes| !changes.is_empty());
    let mut changes = changes.unwrap_or_default();
    if let ([change], [file]) = (&mut changes[..], &seen.files[..]) {
        // A patch spells it in its own way.
        change.path.clone_from(&file.path);
    }
    let moves = seen.files.iter();
    let moves = moves.filter_map(|file| Some((file.path.as_str(), file.goal()?)));
    let asked = match (seen.change(), &seen.files[..]) {
        (Change::Move, [from, to]) => Some((from.path.as_str(), to.path.as_str())),
        _ => None,
    };
    for (from, to) in moves.chain(asked).filter(|(_, to)| !is_free(to)) {
        let told = |change: &&mut ProposedChange| [from, to].iter().any(|p| same(&change.path, p));
        match changes.iter_mut().find(told) {
            Some(change) => change.is_cut = true,
            None => changes.push(proposed::untold(to)),
        }
    }
    if seen.change() != Change::Edit {
        return changes;
    }
    let stays = seen.files.iter().filter(|file| file.end == End::Stays);
    let untold = stays.filter(|file| !changes.iter().any(|told| same(&told.path, &file.path)));
    let untold: Vec<_> = untold.map(|file| proposed::untold(&file.path)).collect();
    changes.extend(untold);
    changes
}

/// What the user can answer. `session` is the label of the engine's own "for this session",
/// which it keeps for the identical request: the CLI only ever hears "once", because Copilot's
/// "always" covers every later edit.
fn offers(params: &Value, session: Option<&str>) -> (Vec<ApprovalOption>, Asked) {
    let allows = choices_of(params, "allow_once");
    let rejects = choices_of(params, "reject_once");
    let mut options = Vec::new();
    let mut offered = Vec::new();
    let mut offer = |id: &str, effect, label: Option<String>, sends: Option<String>| {
        options.push(ApprovalOption {
            id: id.into(),
            effect,
            label,
        });
        offered.push(Offer {
            id: id.into(),
            sends,
            no: effect == ApprovalEffect::Decline,
        });
    };
    let numbered = |id: &str, at: usize| match at {
        0 => id.to_string(),
        _ => format!("{id}-{}", at + 1),
    };
    // Two that do the same differ only in what the CLI calls them.
    let name = |choices: &[(String, String)], at: usize| {
        (choices.len() > 1).then(|| choices[at].1.clone())
    };
    for (at, (id, _)) in allows.iter().enumerate() {
        let label = name(&allows, at);
        offer(
            &numbered("once", at),
            ApprovalEffect::AllowOnce,
            label,
            Some(id.clone()),
        );
    }
    if let (Some(label), [(id, _)]) = (session, &allows[..]) {
        let effect = ApprovalEffect::AllowSession;
        offer("session", effect, Some(label.into()), Some(id.clone()));
    }
    for (at, (id, _)) in rejects.iter().enumerate() {
        let label = name(&rejects, at);
        offer(
            &numbered("no", at),
            ApprovalEffect::Decline,
            label,
            Some(id.clone()),
        );
    }
    if rejects.is_empty() {
        offer("no", ApprovalEffect::Decline, None, None);
    }
    let reject = rejects.into_iter().next().map(|(id, _)| id);
    let asked = Asked::Permission {
        reject,
        offered,
        changes: Vec::new(),
    };
    (options, asked)
}

/// `None` when the request doesn't say what it is for.
fn wanted(cli: &Cli, seen: &Seen<'_>) -> Option<Wanted> {
    let (call, tool, outside) = (seen.call, seen.tool, seen.outside);
    let inputs = [&call["rawInput"], &tool.input];
    let said = text(&inputs, &["description", "toolSummary"]).map(str::to_string);
    if let Shape::Server { server, tool } = &seen.shape {
        let given = match cli.is_copilot() {
            true => inputs,
            false => inputs.map(|input| &input["Arguments"]),
        };
        return (!server.is_empty() && !tool.is_empty()).then(|| Wanted {
            action: ApprovalAction::Mcp,
            title: format!("wants to use {server}"),
            // Names the tool, so that allowing it never allows another one.
            command: Some(format!("{server}/{tool}")),
            reason: arguments(given),
            session: Some("Allow this tool for this session"),
        });
    }
    Some(match seen.plain_kind() {
        ToolKind::Run => Wanted {
            action: ApprovalAction::Command,
            title: "wants to run a command".into(),
            command: Some(text(&inputs, &["command", "CommandLine"])?.into()),
            reason: said,
            session: Some("Allow this exact command for this session"),
        },
        ToolKind::Edit | ToolKind::Write => {
            let change = seen.change();
            let (one, several) = match change {
                Change::Edit => ("wants to edit a file", "wants to edit files"),
                Change::Delete => ("wants to delete a file", "wants to delete files"),
                Change::Move => ("wants to move a file", "wants to move a file"),
            };
            Wanted {
                action: ApprovalAction::Edit,
                title: match (outside, seen.in_words()) {
                    (true, _) => format!("{one} outside this folder"),
                    (false, Some(words)) => format!("wants to {words}"),
                    (false, None) => several.into(),
                },
                command: None,
                reason: said,
                session: match (seen.files.len(), change) {
                    (0, _) => return None,
                    _ if seen.files.iter().any(|file| file.end != End::Stays) => None,
                    (1, Change::Edit) => Some("Allow edits to this file for this session"),
                    (_, Change::Edit) => Some("Allow edits to these files for this session"),
                    _ => None,
                },
            }
        }
        ToolKind::WebFetch => {
            // Only a parser's reading of an address says which site it is.
            let page = tauri::Url::parse(text(&inputs, &["url", "Url"])?).ok()?;
            let web = matches!(page.scheme(), "http" | "https");
            let host = page.host_str().filter(|_| web)?;
            Wanted {
                action: ApprovalAction::Network,
                title: format!("wants to open a web page on {host}"),
                command: Some(page.to_string()),
                reason: said,
                session: None,
            }
        }
        _ if outside && seen.reads => Wanted {
            action: ApprovalAction::Other,
            title: "wants to read a file outside this folder".into(),
            command: None,
            reason: said,
            session: None,
        },
        _ => {
            let titles = [tool.title.as_str(), call["title"].as_str().unwrap_or("")];
            let title = titles.into_iter().find(|title| !title.trim().is_empty())?;
            let title = cut(title, TITLE_CHARACTERS);
            // A request about a path has only that path; the tool has all it was given.
            let given = match seen.for_path {
                true => [&tool.input, &call["rawInput"]],
                false => inputs,
            };
            Wanted {
                action: ApprovalAction::Other,
                title: "asks for permission".into(),
                command: None,
                reason: Some(match arguments(given) {
                    Some(arguments) => format!("{title} {arguments}"),
                    None => title,
                }),
                session: None,
            }
        }
    })
}

/// What a change leaves of a file.
#[derive(Debug, Clone, PartialEq)]
enum End {
    Stays,
    Gone,
    MovedTo(String),
}

#[derive(Debug, Clone, PartialEq)]
struct Touched {
    path: String,
    end: End,
}

impl Touched {
    fn goal(&self) -> Option<&str> {
        match &self.end {
            End::MovedTo(goal) => Some(goal),
            _ => None,
        }
    }

    fn paths(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.path.as_str()).chain(self.goal())
    }

    fn shown(&self) -> String {
        match &self.end {
            End::Stays => self.path.clone(),
            End::Gone => format!("{} (deleted)", self.path),
            End::MovedTo(goal) => format!("{} (moved to {goal})", self.path),
        }
    }
}

/// Every file the request and its tool name, each once, and whether all of them could be read.
fn asked_files(call: &Value, tool: &Tool, cwd: &Path, is_change: bool) -> (Vec<Touched>, bool) {
    let mut files: Vec<Touched> = Vec::new();
    let mut known: Vec<String> = Vec::new();
    let whole = |path: &str| {
        let spelling = spelled(path);
        match is_absolute(&spelling) {
            true => spelling,
            false => format!("{}/{spelling}", spelled(&cwd.to_string_lossy())),
        }
    };
    let mut add = |path: &str, end: End| {
        let path = plain_path(path.trim());
        let spelling = whole(&path);
        if path.is_empty() {
            return;
        }
        match known.iter().position(|other| *other == spelling) {
            Some(at) if end != End::Stays => files[at].end = end,
            Some(_) => {}
            None => {
                known.push(spelling);
                files.push(Touched { path, end });
            }
        }
    };
    let mut complete = true;
    let places = [&call["locations"], &tool.locations];
    let contents = [&call["content"], &tool.content];
    let places = places.into_iter().filter_map(Value::as_array).flatten();
    let contents = contents.into_iter().filter_map(Value::as_array).flatten();
    for part in places.chain(contents.filter(|part| part["type"] == "diff")) {
        match part["path"].as_str() {
            Some(path) => add(path, End::Stays),
            None => complete = false,
        }
    }
    for input in [&call["rawInput"], &tool.input] {
        for named in PATH_KEYS.iter().map(|key| &input[*key]) {
            let several = named.as_array().into_iter().flatten();
            for path in std::iter::once(named).chain(several) {
                add(path.as_str().unwrap_or_default(), End::Stays);
            }
        }
        let patches = PATCH_KEYS.iter().map(|key| &input[*key]);
        let patches = std::iter::once(input).chain(patches);
        for patch in patches.filter_map(Value::as_str).filter(|_| is_change) {
            let touched = patched_files(patch);
            complete &= !touched.is_empty() || patch.trim().is_empty();
            for file in touched {
                add(&file.path, file.end);
            }
        }
    }
    // A move names its goal already.
    let goals: Vec<String> = files.iter().filter_map(Touched::goal).map(whole).collect();
    files.retain(|file| file.end != End::Stays || !goals.contains(&whole(&file.path)));
    (files, complete)
}

/// The files a patch names in its headers: `*** Update File: a`, or git's `--- a/a`, `+++ b/a`.
fn patched_files(patch: &str) -> Vec<Touched> {
    let mut files: Vec<Touched> = Vec::new();
    let lines: Vec<&str> = patch.lines().collect();
    let git_path = |line: &str, lead: &str, side: &str| {
        let path = line.strip_prefix(lead)?.split('\t').next()?.trim_end();
        Some(path.strip_prefix(side).unwrap_or(path).to_string())
    };
    // Copilot puts the side ahead of it, as if it were a file.
    let is_nothing = |path: &str| matches!(path, "/dev/null" | "dev/null");
    let mut is_own = false;
    for (at, line) in lines.iter().enumerate() {
        let own = ["*** Add File: ", "*** Update File: ", "*** Delete File: "];
        is_own |= own.iter().any(|lead| line.starts_with(lead));
        // Behind git's names stands a hunk with its counts.
        let is_git = lines
            .get(at + 2)
            .is_some_and(|line| line.starts_with("@@ -"));
        let mut add = |path: &str, end: End| {
            let path = path.to_string();
            files.push(Touched { path, end });
        };
        let written = ["*** Add File: ", "*** Update File: "];
        let next = lines.get(at + 1).copied().unwrap_or_default();
        if let Some(path) = written.iter().find_map(|lead| line.strip_prefix(lead)) {
            add(path, End::Stays);
        } else if let Some(path) = line.strip_prefix("*** Delete File: ") {
            add(path, End::Gone);
        } else if let Some(goal) = line.strip_prefix("*** Move to: ") {
            if let Some(from) = files.last_mut() {
                from.end = End::MovedTo(goal.trim().into());
            }
        } else if is_own && !is_git {
            // Only such a line names a file here: git's two are a removed and an added line.
        } else if let (Some(from), Some(goal)) = (
            line.strip_prefix("rename from "),
            next.strip_prefix("rename to "),
        ) {
            add(from, End::MovedTo(goal.into()));
        } else if let (Some(old), Some(new)) =
            (git_path(line, "--- ", "a/"), git_path(next, "+++ ", "b/"))
        {
            match (old.as_str(), new.as_str()) {
                (old, new) if old == new => add(new, End::Stays),
                (old, new) if is_nothing(new) => add(old, End::Gone),
                (old, new) if is_nothing(old) => add(new, End::Stays),
                // A rename has said so itself, ahead of these two lines.
                (old, new) => {
                    add(old, End::MovedTo(new.into()));
                }
            }
        }
    }
    files
}

// ----------------------------------------------------------------- questions

/// Reads a form the CLI wants filled in; `None` when a part of it can't be shown, or there is
/// nothing to ask.
pub(super) fn question(params: &Value, request_id: String, now: i64) -> Option<(Request, Asked)> {
    let asked = params["requestedSchema"]["properties"].as_object()?;
    let is_own_words = |key: &str| {
        let main = key.strip_suffix("_other");
        main.is_some_and(|main| asked.contains_key(main))
    };
    // The map is sorted as text, where `q10` comes before `q2`.
    let mut properties: Vec<_> = asked.iter().collect();
    properties.sort_by_key(|(key, _)| {
        let name = key.trim_end_matches(|c: char| c.is_ascii_digit());
        (name, key[name.len()..].parse::<u64>().unwrap_or(0))
    });
    let mut fields = Vec::new();
    let mut questions = Vec::new();
    for (key, schema) in properties {
        if is_own_words(key) {
            continue;
        }
        let kind = field_kind(schema)?;
        let other = format!("{key}_other");
        let other = asked.contains_key(&other).then_some(other);
        let options = options(&kind, schema);
        let says = text(&[schema], &["title", "description"]);
        questions.push(SubQuestion {
            id: key.clone(),
            text: says.or_else(|| text(&[params], &["message"]))?.into(),
            multi: matches!(kind, FieldKind::Many(_)),
            allow_text: other.is_some() || options.is_empty(),
            options,
        });
        fields.push(Field {
            key: key.clone(),
            kind,
            other,
        });
    }
    let first = questions.first_mut()?;
    // What the form is about; each field says only its own part.
    let about = text(&[params], &["message"]).filter(|about| *about != NO_MESSAGE);
    if let Some(about) = about.filter(|about| !first.text.contains(about)) {
        first.text = format!("{about}\n\n{}", first.text);
    }
    let question = Question {
        id: request_id,
        turn_id: String::new(),
        item_id: None,
        at: now,
        blocking: true,
        questions,
        flagged: None,
    };
    Some((Request::Question(question), Asked::Form(fields)))
}

fn field_kind(schema: &Value) -> Option<FieldKind> {
    if schema["type"] == "array" {
        let listed = choices(&schema["items"]);
        return (!listed.is_empty()).then_some(FieldKind::Many(listed));
    }
    let listed = choices(schema);
    if !listed.is_empty() {
        return Some(FieldKind::One(listed));
    }
    match schema["type"].as_str() {
        Some("boolean") => Some(FieldKind::YesNo),
        Some("integer") => Some(FieldKind::Integer),
        Some("number") => Some(FieldKind::Number),
        Some("string") => Some(FieldKind::Text),
        _ => None,
    }
}

/// The choices of a schema by the label each shows. Two that share a title show their value
/// too, or an answer couldn't tell them apart.
fn choices(schema: &Value) -> Vec<(String, Value)> {
    let listed = |key: &str| schema[key].as_array().filter(|list| !list.is_empty());
    let plain = |value: &Value| match value.as_str() {
        Some(text) => text.to_string(),
        None => value.to_string(),
    };
    let choices: Vec<(String, Value)> = match listed("oneOf").or_else(|| listed("anyOf")) {
        Some(list) => list
            .iter()
            .filter(|choice| !choice["const"].is_null())
            .map(|choice| {
                let value = &choice["const"];
                let title = choice["title"].as_str().filter(|title| !title.is_empty());
                let title = title.map_or_else(|| plain(value), str::to_string);
                (title, value.clone())
            })
            .collect(),
        None => {
            let list = listed("enum").into_iter().flatten();
            list.map(|value| (plain(value), value.clone())).collect()
        }
    };
    let is_shared = |label: &str| choices.iter().filter(|(other, _)| other == label).count() > 1;
    let labelled = choices.iter().map(|(label, value)| {
        let label = match is_shared(label) {
            true => format!("{label} ({})", plain(value)),
            false => label.clone(),
        };
        (label, value.clone())
    });
    labelled.collect()
}

fn options(kind: &FieldKind, schema: &Value) -> Vec<QuestionOption> {
    let option = |label: &str, detail: Option<&str>| QuestionOption {
        label: label.into(),
        detail: detail.map(str::to_string),
        recommended: false,
    };
    let (listed, source) = match kind {
        FieldKind::YesNo => return vec![option("Yes", None), option("No", None)],
        FieldKind::One(listed) => (listed, schema),
        FieldKind::Many(listed) => (listed, &schema["items"]),
        _ => return Vec::new(),
    };
    let detail = |value: &Value| {
        ["oneOf", "anyOf"].iter().find_map(|key| {
            let mut list = source[*key].as_array().into_iter().flatten();
            list.find(|choice| choice["const"] == *value)?["description"].as_str()
        })
    };
    let options = listed.iter();
    options
        .map(|(label, value)| option(label, detail(value)))
        .collect()
}

/// `None` when an answer doesn't fit its question. A question without an answer is left out.
fn form_content(fields: &[Field], answers: &[Answer]) -> Option<Map<String, Value>> {
    let is_known = |answer: &Answer| fields.iter().any(|field| field.key == answer.question_id);
    if !answers.iter().all(is_known) {
        return None;
    }
    let mut content = Map::new();
    for field in fields {
        let answer = answers.iter().find(|a| a.question_id == field.key);
        let Some(answer) = answer else { continue };
        let typed = answer.text.as_deref().map(str::trim);
        let typed = typed.filter(|text| !text.is_empty());
        let picked = |listed: &[(String, Value)]| -> Option<Vec<Value>> {
            let value = |label: &String| {
                let found = listed.iter().find(|(shown, _)| shown == label);
                found.map(|(_, value)| value.clone())
            };
            answer.labels.iter().map(value).collect()
        };
        // The user's own words go beside the choice when the form has a place for them.
        if let (Some(words), Some(other)) = (typed, &field.other) {
            content.insert(other.clone(), json!(words));
        }
        let typed = typed.filter(|_| field.other.is_none());
        let value = match &field.kind {
            FieldKind::Many(listed) => {
                let picked = picked(listed)?;
                (!picked.is_empty()).then_some(Value::Array(picked))
            }
            FieldKind::One(listed) => {
                let mut picked = picked(listed)?;
                if picked.len() > 1 {
                    return None;
                }
                picked.pop()
            }
            FieldKind::YesNo => match &answer.labels[..] {
                [] => None,
                [label] if label == "Yes" => Some(json!(true)),
                [label] if label == "No" => Some(json!(false)),
                _ => return None,
            },
            _ if !answer.labels.is_empty() => return None,
            FieldKind::Text => typed.map(|words| json!(words)),
            FieldKind::Integer | FieldKind::Number => match typed {
                None => None,
                Some(words) => Some(Value::Number(number(words, &field.kind)?)),
            },
        };
        let takes_words = matches!(
            field.kind,
            FieldKind::Text | FieldKind::Integer | FieldKind::Number
        );
        if typed.is_some() && !takes_words {
            return None;
        }
        if let Some(value) = value {
            content.insert(field.key.clone(), value);
        }
    }
    Some(content)
}

fn number(words: &str, kind: &FieldKind) -> Option<Number> {
    if let Ok(whole) = words.parse::<i64>() {
        return Some(whole.into());
    }
    let number = words.parse::<f64>().ok()?;
    (*kind == FieldKind::Number).then(|| Number::from_f64(number))?
}
