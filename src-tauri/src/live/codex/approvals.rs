//! What Codex asks for: each server request as a `Request` or an automatic no, and each
//! `Reply` as the answer Codex takes. Nothing unknown is ever answered with a yes.

use serde_json::{json, Map, Value};

use super::super::contract::{
    Answer, Approval, ApprovalAction, ApprovalEffect, ApprovalOption, ProposedChange, Question,
    QuestionOption, Reply, Request, SubQuestion,
};
use super::super::shown::shown_arguments;
use crate::error::{AppError, AppResult};

/// A request the user hasn't answered yet.
pub(super) struct Open {
    /// Echoed as it came: a number or a string.
    pub wire: Value,
    /// Codex's id of the turn that asked; "" when the request names none.
    pub turn: String,
    /// The thread that asked, when it is a subagent's.
    pub child: bool,
    pub asked: Asked,
}

/// Which request it is, with what its answer needs.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Asked {
    /// `session`: Codex offers to remember this command itself.
    Command {
        session: bool,
    },
    /// `root`: a yes lasts for the session, and only that is offered.
    Edit {
        root: bool,
    },
    /// `grant`: what a yes gives, all of it named in the request.
    Permissions {
        grant: Value,
    },
    Question {
        blocking: bool,
    },
    /// `session`: Codex offers to remember this tool itself.
    ServerTool {
        session: bool,
    },
}

pub(super) enum Verdict {
    Ask(Box<Request>, Asked),
    /// `note`: why, when the request itself is one GitDesktop knows.
    Refuse {
        answer: Refusal,
        note: Option<&'static str>,
    },
}

pub(super) enum Refusal {
    Result(Value),
    NotSupported,
}

/// What a request's texts need beyond the request.
pub(super) struct Around<'a> {
    pub id: String,
    /// Codex's id of the turn that asked.
    pub turn: &'a str,
    pub child: bool,
    pub ask_all: bool,
    pub sandbox_broken: bool,
    /// What the `fileChange` item of an edit request would change. `None` when some of it
    /// can't be read.
    pub changes: Option<Vec<String>>,
    /// The same in a few words, for the title.
    pub in_words: Option<String>,
    /// The same, as the user reads it.
    pub proposed: Option<Vec<ProposedChange>>,
    /// The name the user knows an MCP server by.
    pub server: &'a str,
    pub now: i64,
}

const SECRET_QUESTION: &str = "Codex asked for something secret. GitDesktop didn't show the question, because it keeps every answer in the session's history.";

pub(super) fn verdict(method: &str, params: &Value, around: Around<'_>) -> Verdict {
    let no = |answer: Value| Verdict::Refuse {
        answer: Refusal::Result(answer),
        note: None,
    };
    match method {
        "item/commandExecution/requestApproval" => command(params, around),
        "item/fileChange/requestApproval" => edit(params, around),
        "item/permissions/requestApproval" => permissions(params, around),
        "item/tool/requestUserInput" => questions(params, around),
        "mcpServer/elicitation/request" => server_tool(params, around),
        "item/tool/call" => no(json!({ "contentItems": [], "success": false })),
        "applyPatchApproval" | "execCommandApproval" => no(json!({
            "decision": { "denied": { "rejection": "GitDesktop can't show this request." } },
        })),
        _ => Verdict::Refuse {
            answer: Refusal::NotSupported,
            note: None,
        },
    }
}

fn ask(approval: Approval, asked: Asked) -> Verdict {
    Verdict::Ask(Box::new(Request::Approval(approval)), asked)
}

/// A no to a request whose effect can't be put into words. The user is never asked to allow
/// what isn't on screen.
fn unknown(answer: Value) -> Verdict {
    Verdict::Refuse {
        answer: Refusal::Result(answer),
        note: Some(UNKNOWN_ACCESS),
    }
}

fn edit(params: &Value, around: Around<'_>) -> Verdict {
    let root = &params["grantRoot"];
    let named = root.as_str().filter(|root| is_whole_path(root));
    let changes = around.changes.clone().filter(|paths| !paths.is_empty());
    let (Some(mut paths), true) = (changes, root.is_null() || named.is_some()) else {
        return unknown(json!({ "decision": "decline" }));
    };
    let in_words = around.in_words.as_deref();
    let mut approval = approval(
        params,
        &around,
        ApprovalAction::Edit,
        format!("Codex wants to {}", in_words.unwrap_or("edit files")),
        policy_reason(&around),
    );
    if let Some(root) = named {
        // Codex may write there for the rest of the session, so "once" would be untrue.
        paths.push(allowed(root, "write"));
        approval.options.retain(|option| option.id != "once");
        let label = format!("Allow writing in {root} and everything below it for this session");
        label_session(&mut approval, label);
    } else {
        // Codex remembers the paths, whatever it does there next.
        let label = match paths.len() {
            1 => "Allow every change to this file for this session",
            _ => "Allow every change to these files for this session",
        };
        label_session(&mut approval, label.into());
    }
    approval.paths = Some(paths);
    approval.changes = around.proposed;
    let root = named.is_some();
    ask(approval, Asked::Edit { root })
}

/// Says what a yes for the session covers, where that is more than the request shows.
fn label_session(approval: &mut Approval, label: String) {
    let session = approval.options.iter_mut().find(|o| o.id == "session");
    session.expect("every approval has it").label = Some(label);
}

/// Whether `path` is absolute and has no step back in it, so that it reads as where it leads.
fn is_whole_path(path: &str) -> bool {
    let start = path.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    let drive = path.len() - start.len() == 1 && start.starts_with(':');
    let rest = if drive { &start[1..] } else { path };
    rest.starts_with(['/', '\\']) && !steps_back(path)
}

/// Windows drops the dots and spaces at a name's end, so `.. ` is a step back too.
fn steps_back(path: &str) -> bool {
    path.split(['/', '\\'])
        .any(|name| name.starts_with("..") && name.chars().all(|c| matches!(c, '.' | ' ')))
}

fn approval(
    params: &Value,
    around: &Around<'_>,
    action: ApprovalAction,
    title: String,
    why: String,
) -> Approval {
    let option = |id: &str, effect| ApprovalOption {
        id: id.into(),
        effect,
        label: None,
    };
    let text = |key: &str| {
        params[key]
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_string)
    };
    Approval {
        id: around.id.clone(),
        turn_id: String::new(),
        item_id: item_id(params, around),
        at: params["startedAtMs"].as_i64().unwrap_or(around.now),
        action,
        title,
        why,
        reason: text("reason"),
        command: text("command"),
        cwd: text("cwd"),
        paths: None,
        changes: None,
        asks: None,
        options: vec![
            option("once", ApprovalEffect::AllowOnce),
            option("session", ApprovalEffect::AllowSession),
            option("no", ApprovalEffect::Decline),
        ],
        // The user's words go out as a steer, which only reaches the main conversation.
        takes_feedback: !around.child,
    }
}

fn item_id(params: &Value, around: &Around<'_>) -> Option<String> {
    let item = params["itemId"].as_str()?;
    (!around.turn.is_empty()).then(|| format!("{}/{item}", around.turn))
}

fn policy_reason(around: &Around<'_>) -> String {
    if around.ask_all {
        "You asked to approve each command and edit.".into()
    } else {
        "This needs more than the sandbox allows.".into()
    }
}

/// What a request asks for beyond the command itself.
#[derive(Default)]
struct Extra {
    network: bool,
    paths: Vec<String>,
}

const UNKNOWN_ACCESS: &str =
    "Codex asked for a kind of access GitDesktop can't show, so it answered no.";

/// The fields of `value` that are set; null has none. `None` when it isn't an object.
fn set_fields(value: &Value) -> Option<Vec<(&str, &Value)>> {
    if value.is_null() {
        return Some(Vec::new());
    }
    let fields = value.as_object()?.iter();
    let set = fields.filter(|(_, value)| !value.is_null());
    Some(set.map(|(key, value)| (key.as_str(), value)).collect())
}

/// Reads a permission profile whole. `None` when some part of it has no words here: the user
/// can't say yes to what the request doesn't show.
fn extra_access(profile: &Value) -> Option<Extra> {
    let mut extra = Extra::default();
    for (key, part) in set_fields(profile)? {
        match key {
            "network" => {
                for (key, on) in set_fields(part)? {
                    extra.network = (key == "enabled").then(|| on.as_bool())??;
                }
            }
            "fileSystem" => extra.paths = file_paths(part)?,
            _ => return None,
        }
    }
    Some(extra)
}

fn command(params: &Value, around: Around<'_>) -> Verdict {
    let no = || unknown(json!({ "decision": "decline" }));
    let Some(extra) = extra_access(&params["additionalPermissions"]) else {
        return no();
    };
    let filled = |value: &'_ Value| value.as_str().is_some_and(|text| !text.trim().is_empty());
    let host = &params["networkApprovalContext"]["host"];
    let host = host.as_str().filter(|_| filled(host));
    if host.is_none() && !filled(&params["command"]) {
        return no();
    }
    // No field says it. A command that leaves the sandbox brings the agent's reason, unless it
    // gave none, and is the only kind Codex asks about where the user doesn't approve each.
    let told = filled(&params["reason"]) || !around.ask_all || around.sandbox_broken;
    let outside = host.is_none() && !extra.network && extra.paths.is_empty() && told;
    let untold = host.is_none() && !told;
    let (action, mut title) = match host {
        Some(host) => (
            ApprovalAction::Network,
            format!("Codex wants to reach {host}"),
        ),
        None if params["kind"] == "writeStdin" => (
            ApprovalAction::Command,
            "Codex wants to send input to a running command".into(),
        ),
        None => (
            ApprovalAction::Command,
            "Codex wants to run a command".into(),
        ),
    };
    if outside {
        // In the title, which is part of what tells one session approval from another.
        title.push_str(" outside the sandbox");
    }
    if extra.network {
        title.push_str(", with access to the whole network");
    }
    let mut why = if around.sandbox_broken {
        "Codex's sandbox can't start a shell on this PC, so it asks to run this outside it.".into()
    } else if let Some(host) = host {
        format!("This command connects to {host}.")
    } else {
        policy_reason(&around)
    };
    if untold {
        why.push_str(" Codex doesn't say whether this runs inside its sandbox.");
    }
    let session = params["availableDecisions"]
        .as_array()
        .is_some_and(|decisions| decisions.iter().any(|d| d == "acceptForSession"));
    let mut approval = Approval {
        paths: (!extra.paths.is_empty()).then_some(extra.paths),
        ..approval(params, &around, action, title, why)
    };
    if untold {
        // The same command looks no different when it leaves the sandbox, so this yes passes it.
        let label = "Allow this command for this session, also outside the sandbox";
        label_session(&mut approval, label.into());
    }
    ask(approval, Asked::Command { session })
}

fn permissions(params: &Value, around: Around<'_>) -> Verdict {
    let wanted = &params["permissions"];
    let named = |extra: &Extra| extra.network || !extra.paths.is_empty();
    let Some(extra) = extra_access(wanted).filter(named) else {
        return unknown(json!({ "permissions": {}, "scope": "turn" }));
    };
    let (action, title) = match (extra.network, extra.paths.is_empty()) {
        (true, true) => (ApprovalAction::Network, "Codex wants to use the network"),
        (true, false) => (
            ApprovalAction::Other,
            "Codex wants more access, and the network",
        ),
        (false, _) => (ApprovalAction::Other, "Codex wants more access"),
    };
    let mut grant = json!({});
    if extra.network {
        grant["network"] = json!({ "enabled": true });
    }
    if !extra.paths.is_empty() {
        grant["fileSystem"] = wanted["fileSystem"].clone();
    }
    let approval = Approval {
        paths: (!extra.paths.is_empty()).then_some(extra.paths),
        ..approval(
            params,
            &around,
            action,
            title.into(),
            policy_reason(&around),
        )
    };
    ask(approval, Asked::Permissions { grant })
}

/// A place and what Codex may do there. Reading and writing it are two different requests,
/// also for a yes that lasts the session.
fn allowed(place: &str, access: &str) -> String {
    format!("{place} ({access})")
}

/// Every place of a file-access request, in both of the forms Codex sends. `None` when one
/// can't be read.
fn file_paths(files: &Value) -> Option<Vec<String>> {
    let mut paths: Vec<String> = Vec::new();
    for (key, part) in set_fields(files)? {
        match key {
            "read" | "write" => {
                for path in part.as_array()? {
                    paths.push(allowed(filled_path(path)?, key));
                }
            }
            "entries" => {
                for entry in part.as_array()? {
                    let access = match entry["access"].as_str()? {
                        "deny" => "no access",
                        access @ ("read" | "write") => access,
                        _ => return None,
                    };
                    paths.push(allowed(&place(&entry["path"])?, access));
                }
            }
            // How deep a pattern is followed.
            "globScanMaxDepth" => {}
            _ => return None,
        }
    }
    let mut seen = std::collections::HashSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    Some(paths)
}

fn filled_path(path: &Value) -> Option<&str> {
    path.as_str().filter(|path| !path.trim().is_empty())
}

/// A path that leads somewhere in the session's folder, whichever platform reads it.
fn is_inside(path: &str) -> bool {
    let drive = path.as_bytes().get(1) == Some(&b':');
    !drive && !path.starts_with(['/', '\\']) && !steps_back(path)
}

/// The words for one `FileSystemPath`.
fn place(path: &Value) -> Option<String> {
    let special = &path["value"];
    match path["type"].as_str()? {
        "path" => Some(filled_path(&path["path"])?.to_string()),
        "glob_pattern" => Some(filled_path(&path["pattern"])?.to_string()),
        "special" => Some(match special["kind"].as_str()? {
            "root" => "Every file on this computer".into(),
            "minimal" => "The system files programs need".into(),
            "project_roots" if special["subpath"].is_null() => "The session's folder".into(),
            "project_roots" => {
                let inside = filled_path(&special["subpath"]).filter(|path| is_inside(path))?;
                format!("{inside} in the session's folder")
            }
            "tmpdir" => "The folder for temporary files".into(),
            "slash_tmp" => "/tmp".into(),
            _ => return None,
        }),
        _ => None,
    }
}

fn questions(params: &Value, around: Around<'_>) -> Verdict {
    let asked = params["questions"].as_array().cloned().unwrap_or_default();
    let nothing = |note| Verdict::Refuse {
        answer: Refusal::Result(json!({ "answers": {} })),
        note,
    };
    if asked.iter().any(|question| question["isSecret"] == true) {
        return nothing(Some(SECRET_QUESTION));
    }
    let questions: Vec<SubQuestion> = asked
        .iter()
        .filter_map(|question| {
            let words = |key: &str| question[key].as_str().filter(|text| !text.is_empty());
            let options = options(&question["options"], |option| {
                let detail = option["description"].as_str().filter(|d| !d.is_empty());
                Some((option["label"].as_str()?, detail))
            });
            Some(SubQuestion {
                id: question["id"].as_str()?.to_string(),
                text: words("question").or(words("header"))?.to_string(),
                multi: false,
                allow_text: question["isOther"] == true || options.is_empty(),
                options,
            })
        })
        .collect();
    if questions.is_empty() {
        return nothing(None);
    }
    let blocking = params["isBlocking"] != false;
    let question = Question {
        item_id: item_id(params, &around),
        at: params["startedAtMs"].as_i64().unwrap_or(around.now),
        id: around.id,
        turn_id: String::new(),
        blocking,
        questions,
        flagged: None,
    };
    Verdict::Ask(
        Box::new(Request::Question(question)),
        Asked::Question { blocking },
    )
}

fn options<'a>(
    options: &'a Value,
    read: impl Fn(&'a Value) -> Option<(&'a str, Option<&'a str>)>,
) -> Vec<QuestionOption> {
    options
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|option| {
            let (label, detail) = read(option)?;
            Some(QuestionOption {
                label: label.to_string(),
                detail: detail.map(str::to_string),
                // Codex tells its model to mark the choice it recommends this way.
                recommended: label.ends_with("(Recommended)"),
            })
        })
        .collect()
}

/// The question an `agentMessage` item carries. It has no reply method: the answer is a
/// message to the running turn.
pub(super) fn message_question(id: String, item: &Value, now: i64) -> Option<Request> {
    let questions: Vec<SubQuestion> = item["questions"]
        .as_array()?
        .iter()
        .enumerate()
        .filter_map(|(index, question)| {
            Some(SubQuestion {
                id: index.to_string(),
                text: question["title"].as_str()?.to_string(),
                multi: false,
                allow_text: true,
                options: options(&question["options"], |option| {
                    Some((option.as_str()?, None))
                }),
            })
        })
        .collect();
    (!questions.is_empty()).then(|| {
        Request::Question(Question {
            id,
            turn_id: String::new(),
            item_id: None,
            at: item["completedAtMs"].as_i64().unwrap_or(now),
            blocking: false,
            questions,
            flagged: None,
        })
    })
}

fn server_tool(params: &Value, around: Around<'_>) -> Verdict {
    let meta = &params["_meta"];
    let tool = meta["tool_name"].as_str().filter(|tool| !tool.is_empty());
    let (Some(tool), true, true) = (
        tool,
        params["mode"] == "form",
        meta["codex_approval_kind"] == "mcp_tool_call",
    ) else {
        return Verdict::Refuse {
            answer: Refusal::Result(server_answer("decline")),
            note: None,
        };
    };
    let server = around.server;
    let approval = Approval {
        // Names the tool, so that allowing it for the session never allows another one.
        command: Some(format!("{server}/{tool}")),
        reason: shown_arguments(&meta["tool_params"]),
        ..approval(
            params,
            &around,
            ApprovalAction::Mcp,
            format!("Codex wants to use {server}"),
            String::new(),
        )
    };
    let session = meta["persist"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|scope| scope == "session"));
    ask(approval, Asked::ServerTool { session })
}

fn server_answer(action: &str) -> Value {
    json!({ "action": action, "content": null, "_meta": null })
}

/// The first `characters` of `text`.
pub(super) fn cut(text: &str, characters: usize) -> String {
    match text.char_indices().nth(characters) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

fn unfit() -> AppError {
    AppError::InvalidArgument("this answer doesn't fit what Codex asked".into())
}

impl Asked {
    /// The JSON-RPC result for `reply`. An answer that doesn't fit is an error, and the
    /// request stays open.
    pub fn answer(&self, reply: &Reply) -> AppResult<Value> {
        if let Self::Question { .. } = self {
            return match reply {
                Reply::Answer { answers } => Ok(json!({ "answers": given(answers) })),
                Reply::Skip => Ok(self.cancel()),
                _ => Err(unfit()),
            };
        }
        let for_session = match reply {
            Reply::Approve { option_id } => match option_id.as_str() {
                "once" if *self == (Self::Edit { root: true }) => return Err(unfit()),
                "once" => false,
                "session" => true,
                "no" => return Ok(self.decline()),
                _ => return Err(unfit()),
            },
            Reply::Decline { .. } => return Ok(self.decline()),
            _ => return Err(unfit()),
        };
        Ok(match self {
            // Where Codex offers no session answer, the engine keeps the rule itself.
            Self::Command { session } => match for_session && *session {
                true => json!({ "decision": "acceptForSession" }),
                false => json!({ "decision": "accept" }),
            },
            Self::Edit { .. } => match for_session {
                true => json!({ "decision": "acceptForSession" }),
                false => json!({ "decision": "accept" }),
            },
            Self::Permissions { grant } => json!({
                "permissions": grant,
                "scope": if for_session { "session" } else { "turn" },
            }),
            Self::ServerTool { session } => {
                // Never `always`, which would outlive the session.
                let keep = (for_session && *session).then(|| json!({ "persist": "session" }));
                json!({ "action": "accept", "content": {}, "_meta": keep })
            }
            Self::Question { .. } => return Err(unfit()),
        })
    }

    fn decline(&self) -> Value {
        match self {
            // Taken although Codex doesn't list it among the available decisions.
            Self::Command { .. } | Self::Edit { .. } => json!({ "decision": "decline" }),
            Self::ServerTool { .. } => server_answer("decline"),
            Self::Permissions { .. } | Self::Question { .. } => self.cancel(),
        }
    }

    /// The answer when the user stops the turn.
    pub fn cancel(&self) -> Value {
        match self {
            Self::Command { .. } | Self::Edit { .. } => json!({ "decision": "cancel" }),
            Self::Permissions { .. } => json!({ "permissions": {}, "scope": "turn" }),
            Self::Question { .. } => json!({ "answers": {} }),
            Self::ServerTool { .. } => server_answer("cancel"),
        }
    }

    pub fn blocking(&self) -> bool {
        !matches!(self, Self::Question { blocking: false })
    }
}

fn given(answers: &[Answer]) -> Map<String, Value> {
    answers
        .iter()
        .map(|answer| {
            let words: Vec<&str> = words(answer).collect();
            (answer.question_id.clone(), json!({ "answers": words }))
        })
        .collect()
}

fn words(answer: &Answer) -> impl Iterator<Item = &str> {
    let labels = answer.labels.iter().map(String::as_str);
    labels
        .chain(answer.text.as_deref())
        .filter(|word| !word.is_empty())
}

/// The message that answers a question Codex asked in passing: one line per question.
pub(super) fn answer_message(question: &Question, reply: &Reply) -> AppResult<String> {
    let answers = match reply {
        Reply::Answer { answers } => answers,
        Reply::Skip => {
            return Ok("The user skipped this question. Use your best judgment.".into());
        }
        _ => return Err(unfit()),
    };
    let lines: Vec<String> = question
        .questions
        .iter()
        .filter_map(|asked| {
            let answer = answers.iter().find(|a| a.question_id == asked.id)?;
            let words: Vec<&str> = words(answer).collect();
            (!words.is_empty()).then(|| format!("{}: {}", asked.text, words.join(", ")))
        })
        .collect();
    if lines.is_empty() {
        return Err(unfit());
    }
    Ok(lines.join("\n"))
}
