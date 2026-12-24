//! One GitDesktop turn over the protocol: every prompt that is still unanswered, and what the
//! last answer makes of it.

use std::collections::HashSet;

use serde_json::Value;

use super::super::contract::{Outcome, Usage};
use super::cli::Cli;
use super::client::CallError;

/// How much of the CLI's own words an error shows, once its secrets are hidden.
pub(super) const ERROR_CHARACTERS: usize = 300;
const FAILURE_LEAD: &str = "Error: ";
/// A longer text is an answer, and isn't kept from the user any longer.
const HELD_CHARACTERS: usize = 4_000;

pub(super) struct Prompt {
    pub call: u64,
    /// The message's item id, for one sent into the running turn.
    pub steer: Option<String>,
    pub read: bool,
    pub answered: bool,
    /// Model calls that ended since the prompt before this one was answered.
    pub calls_since: u8,
}

pub(super) struct Text {
    pub id: String,
    pub text: String,
    pub thinks: bool,
    /// Not shown yet: it may turn out to be Copilot's way of saying the turn failed.
    pub held: bool,
    /// It is also a subagent's answer, so it goes once the main agent has said something after it.
    pub doubled: bool,
}

#[derive(Default)]
pub(super) struct Turn {
    pub prompts: Vec<Prompt>,
    pub stopping: bool,
    /// Something in this turn got a no.
    pub declined: bool,
    /// The user said it, and the engine ends the turn as declined.
    pub refused: bool,
    pub texts: Vec<Text>,
    /// The text that a next piece may add to.
    pub writing: Option<usize>,
    /// Paths the CLI named, which Copilot repeats as a line of text.
    pub paths: Vec<String>,
    pub noted_read_only: bool,
    /// The files the user said yes to, by the tool that asked for them.
    pub agreed: HashSet<(String, String)>,
    pub last_answer: Option<Result<Value, CallError>>,
    pub usage: Option<Usage>,
}

/// What a prompt's reply counts.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct Tokens {
    input: u64,
    output: u64,
    read: u64,
    write: u64,
    total: u64,
}

impl Tokens {
    pub fn read(usage: &Value) -> Option<Self> {
        usage.as_object()?;
        let count = |key: &str| usage[key].as_u64().unwrap_or(0);
        Some(Self {
            input: count("inputTokens"),
            output: count("outputTokens"),
            read: count("cachedReadTokens"),
            write: count("cachedWriteTokens"),
            total: count("totalTokens"),
        })
    }

    /// What was used since `earlier`, which counted from the same start.
    pub fn since(self, earlier: Self) -> Self {
        Self {
            input: self.input.saturating_sub(earlier.input),
            output: self.output.saturating_sub(earlier.output),
            read: self.read.saturating_sub(earlier.read),
            write: self.write.saturating_sub(earlier.write),
            total: self.total.saturating_sub(earlier.total),
        }
    }

    /// Input without the cached tokens. A total that is only input and output says that the
    /// input still holds them.
    pub fn usage(self) -> Usage {
        let cached = self.read + self.write;
        let holds_cached = cached > 0 && self.total == self.input + self.output;
        Usage {
            input: match holds_cached {
                true => self.input.saturating_sub(cached),
                false => self.input,
            },
            output: self.output,
            cache_read: self.read,
            cache_write: self.write,
        }
    }
}

pub(super) fn add(sum: &mut Option<Usage>, more: Usage) {
    let sum = sum.get_or_insert(Usage {
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
    });
    sum.input += more.input;
    sum.output += more.output;
    sum.cache_read += more.cache_read;
    sum.cache_write += more.cache_write;
}

/// How a turn ended, before its texts are looked at.
pub(super) fn outcome(cli: &Cli, turn: &Turn) -> (Outcome, Option<String>) {
    let failed = |text: String| (Outcome::Failed, Some(text));
    let says = |text: &str| failed(format!("{} {text}", cli.name));
    if turn.stopping {
        return (Outcome::Stopped, None);
    }
    let reply = match &turn.last_answer {
        Some(Ok(reply)) => reply,
        Some(Err(error)) => return failed(call_error(cli, error)),
        None => return says("ended this turn early."),
    };
    match reply["stopReason"].as_str() {
        Some("end_turn") => (Outcome::Done, None),
        Some("max_tokens") => {
            says("reached the length limit of one answer. Send another message to go on.")
        }
        Some("max_turn_requests") => {
            says("reached its limit of steps for one message. Send another message to go on.")
        }
        Some("refusal") => says("wouldn't answer this message."),
        _ => says("ended this turn early."),
    }
}

/// A failed call in the user's terms, in full: whoever shows it hides the secrets and cuts.
pub(super) fn call_error(cli: &Cli, error: &CallError) -> String {
    match error {
        CallError::Refused { code: -32000, .. } => cli.signed_out(),
        CallError::Refused { message, .. } if !message.trim().is_empty() => message.trim().into(),
        CallError::Refused { .. } => format!("{} reported an error.", cli.name),
        CallError::NoTurn => format!("{} has no turn that can take a message.", cli.name),
        CallError::TimedOut => format!("{} didn't answer in time.", cli.name),
        CallError::Ended => format!("{} stopped running.", cli.name),
    }
}

/// Whether `text`, as far as it has come, could still become a failure line.
pub(super) fn may_be_failure(text: &str) -> bool {
    let started = FAILURE_LEAD.starts_with(text) || text.starts_with(FAILURE_LEAD);
    started && text.chars().count() <= HELD_CHARACTERS
}

/// Copilot tells a failure as its answer, in a shape of its own. A text that only starts like
/// one, in a turn that used tokens, is an answer.
pub(super) fn failure_line(text: &str, used_tokens: bool) -> Option<&str> {
    let line = text.trim();
    let said = line
        .strip_prefix(FAILURE_LEAD)
        .filter(|_| may_be_failure(line))?;
    let mut lines = said.lines().map(str::trim_end);
    let named = lines.any(|line| line.ends_with(')') && line.contains(" (Request ID: "));
    let gave_up = said.starts_with("Failed to get response from the AI model; retried ");
    (named || gave_up || !used_tokens).then_some(said)
}

pub(super) fn is_usage_limit(line: &str) -> bool {
    let line = line.to_lowercase();
    ["quota", "rate limit", "usage limit", "credits"]
        .iter()
        .any(|word| line.contains(word))
}
