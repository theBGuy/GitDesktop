//! Requests as the page and the driver know them, and what became of them in words.

use super::*;
use crate::live::contract::{picked, EDIT_MESSAGE};

pub(super) fn closed(request_id: &str, by: ClosedBy, reply: Option<Reply>) -> SessionEvent {
    SessionEvent::RequestClosed {
        request_id: request_id.to_string(),
        by,
        reply,
    }
}

pub(super) fn is_blocking(request: &Request) -> bool {
    match request {
        Request::Approval(_) => true,
        Request::Question(question) => question.blocking,
        Request::Unknown => false,
    }
}

pub(super) fn turn_of(request: &Request) -> Option<&String> {
    match request {
        Request::Approval(approval) => Some(&approval.turn_id),
        Request::Question(question) => Some(&question.turn_id),
        Request::Unknown => None,
    }
}

/// The driver's own id: ours without the turn in front of it.
pub(super) fn native_id(id: &str) -> &str {
    id.split_once('/').map_or(id, |(_, native)| native)
}

pub(super) fn as_native(request: &Request) -> Request {
    let mut request = request.clone();
    let (id, item_id) = match &mut request {
        Request::Approval(a) => (&mut a.id, &mut a.item_id),
        Request::Question(q) => (&mut q.id, &mut q.item_id),
        Request::Unknown => return request,
    };
    *id = native_id(id).to_string();
    if let Some(item) = item_id {
        *item = native_id(item).to_string();
    }
    request
}

pub(super) fn effect(request: &Request, option_id: &str) -> Option<ApprovalEffect> {
    match request {
        Request::Approval(approval) => {
            let mut options = approval.options.iter();
            options.find(|o| o.id == option_id).map(|o| o.effect)
        }
        _ => None,
    }
}

pub(super) fn declines(request: &Request, reply: &Reply) -> bool {
    match reply {
        Reply::Decline { .. } => true,
        Reply::Approve { option_id } => effect(request, option_id) == Some(ApprovalEffect::Decline),
        _ => false,
    }
}

/// What the question gives back that asks about a flagged message. `None` = another request.
pub(super) fn flagged_in(request: &Request) -> Option<&Flagged> {
    match request {
        Request::Question(question) => question.flagged.as_ref(),
        _ => None,
    }
}

/// Whether the user takes that back. An option of any other question can read the same, and an
/// answer that the driver refuses must not count.
pub(super) fn takes_back(request: &Request, reply: &Reply) -> bool {
    let (Request::Question(question), Reply::Answer { answers }) = (request, reply) else {
        return false;
    };
    let is_meant = |id: &str| answers.iter().all(|answer| answer.question_id == id);
    let mut asked = question
        .questions
        .iter()
        .filter(|asked| is_meant(&asked.id));
    question.flagged.is_some()
        && picked(answers) == Some(EDIT_MESSAGE)
        && asked.any(|asked| asked.options.iter().any(|one| one.label == EDIT_MESSAGE))
}

/// The question on one line, then what the user chose: it has to make sense far from the
/// request, in a list and in a digest.
pub(super) fn summary(request: &Request, reply: &Reply) -> String {
    let choice = match reply {
        Reply::Approve { option_id } => match effect(request, option_id) {
            Some(ApprovalEffect::AllowSession) => "Allowed for this session".into(),
            Some(ApprovalEffect::Decline) => "Declined".into(),
            _ => "Allowed".into(),
        },
        Reply::Decline { feedback: None } => "Declined".into(),
        Reply::Decline {
            feedback: Some(feedback),
        } => format!("Declined: {feedback}"),
        Reply::Answer { .. } | Reply::Skip | Reply::Unknown => "Skipped".to_string(),
    };
    let question = match request {
        Request::Approval(approval) => &approval.title,
        Request::Question(question) => {
            let answers = match reply {
                Reply::Answer { answers } => answers.as_slice(),
                _ => &[],
            };
            let said = question.questions.iter().map(|asked| {
                let answer = answers.iter().find(|a| a.question_id == asked.id);
                let mut parts = answer.map(|a| a.labels.clone()).unwrap_or_default();
                parts.extend(answer.and_then(|a| a.text.clone()));
                parts.retain(|part| !part.trim().is_empty());
                let chosen = if parts.is_empty() {
                    choice.clone()
                } else {
                    parts.join(", ")
                };
                format!("{} {chosen}", asked_line(&asked.text))
            });
            return said.collect::<Vec<_>>().join("; ");
        }
        Request::Unknown => return choice,
    };
    format!("{} {choice}", asked_line(question))
}

/// What the user allowed for the whole session: only what they saw, again. For an MCP call
/// that is the tool, which `command` names, and not the arguments, which are its `reason`.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Allowed {
    action: ApprovalAction,
    title: String,
    reason: Option<String>,
    command: Option<String>,
    cwd: Option<String>,
    paths: Option<Vec<String>>,
}

impl Allowed {
    pub(super) fn of(request: &Request) -> Option<Self> {
        let Request::Approval(approval) = request else {
            return None;
        };
        Some(Self {
            action: approval.action,
            title: approval.title.clone(),
            reason: approval
                .reason
                .clone()
                .filter(|_| approval.action != ApprovalAction::Mcp),
            command: approval.command.clone(),
            cwd: approval.cwd.clone(),
            paths: approval.paths.clone(),
        })
    }

    /// Whether it is a tool of the MCP server `server`.
    pub(super) fn is_for(&self, server: &str) -> bool {
        let named = self
            .command
            .as_deref()
            .and_then(|name| name.split_once('/'));
        self.action == ApprovalAction::Mcp && named.is_some_and(|(of, _)| of == server)
    }
}

/// The option that allows a request this once.
pub(super) fn allow_once(request: &Request) -> Option<Reply> {
    let Request::Approval(approval) = request else {
        return None;
    };
    let mut options = approval.options.iter();
    let once = options.find(|option| option.effect == ApprovalEffect::AllowOnce)?;
    Some(Reply::Approve {
        option_id: once.id.clone(),
    })
}

/// The message that carries an answer to an agent that no longer waits for it. `None` = the
/// user gave none.
pub(super) fn answer_prompt(request: &Request, reply: &Reply) -> Option<Prompt> {
    let (Request::Question(question), Reply::Answer { answers }) = (request, reply) else {
        return None;
    };
    let mut parts = Vec::new();
    for asked in &question.questions {
        let given = answers.iter().filter(|a| a.question_id == asked.id);
        let given = given.flat_map(|a| a.labels.iter().chain(&a.text));
        let given: Vec<&str> = given
            .map(|part| part.trim())
            .filter(|part| !part.is_empty())
            .collect();
        let given = if given.is_empty() {
            "(skipped)".to_string()
        } else {
            given.join(", ")
        };
        parts.push(format!("You asked: {}\nAnswer: {given}", asked.text.trim()));
    }
    let mut prompt = plain_prompt("");
    prompt.context.push(ContextBlock::Answer {
        title: "Answer to an earlier question".into(),
        body: parts.join("\n\n"),
    });
    Some(prompt)
}

pub(super) fn asked_line(question: &str) -> String {
    let line = question.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= QUESTION_CHARS {
        return line;
    }
    let cut: String = line.chars().take(QUESTION_CHARS - 1).collect();
    format!("{}…", cut.trim_end())
}
