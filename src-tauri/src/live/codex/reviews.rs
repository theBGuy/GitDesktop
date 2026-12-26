//! What Codex's own reviewer decided, in GitDesktop's words. The payload is marked unstable, so
//! a field that is missing or reads oddly only makes the words vaguer.

use serde_json::Value;

use super::super::redact::{redact, Part, Secrets};
use super::approvals::cut;
use super::settings::Servers;
use super::shell_line::without_shell;

/// How much of a step and of a reason a note shows, in characters.
const STEP: usize = 80;
const REASON: usize = 300;
const FILES: usize = 3;

/// What a review is about.
pub(super) struct Step {
    words: String,
    /// It starts a program, so it runs. Everything else happens.
    runs: bool,
}

/// `row` = the command of the tool row that `action` belongs to, empty when the row has none.
pub(super) fn step(
    action: &Value,
    row: Option<&str>,
    servers: &Servers,
    secrets: &Secrets,
) -> Step {
    let kind = action["type"].as_str().unwrap_or_default();
    let brief = |text: &str| short(&redact(secrets, text, Part::Whole));
    let quoted = |text: &str| (!text.trim().is_empty()).then(|| format!("“{}”", brief(text)));
    let words = match kind {
        "command" => match row {
            Some(command) => quoted(command),
            None => filled(&action["command"]).and_then(|line| quoted(&without_shell(line))),
        },
        // Its row is the command that starts this program, and that one runs already.
        "execve" => program(action).and_then(|program| quoted(&program)),
        "writeStdin" => Some(match row.and_then(quoted) {
            Some(command) => format!("input to {command}"),
            None => "input to a running command".into(),
        }),
        "applyPatch" => files(&action["files"], secrets).map(|names| format!("an edit of {names}")),
        "networkAccess" => {
            filled(&action["host"]).map(|host| format!("a connection to {}", brief(host)))
        }
        "mcpToolCall" => filled(&action["server"])
            .zip(filled(&action["toolName"]))
            .map(|(server, tool)| brief(&format!("{}/{tool}", servers.shown(server)))),
        "requestPermissions" => Some("a request for more access".into()),
        _ => None,
    };
    Step {
        words: words.unwrap_or_else(|| "a step".into()),
        runs: matches!(kind, "command" | "execve"),
    }
}

/// `text` on one line, as far as a note shows it.
fn short(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    cut(&words.join(" "), STEP)
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

fn program(action: &Value) -> Option<String> {
    let argv = action["argv"].as_array().into_iter().flatten();
    let argv: Vec<&str> = argv.filter_map(Value::as_str).collect();
    Some(argv.join(" "))
        .filter(|argv| !argv.trim().is_empty())
        .or_else(|| filled(&action["program"]).map(str::to_string))
}

/// The files by name. Those that don't fit are counted, after the cut: a note never says less
/// than was asked.
fn files(files: &Value, secrets: &Secrets) -> Option<String> {
    let all = files.as_array()?;
    // Hidden in the whole path: a secret can hold a `/`, and its end alone isn't found.
    let paths = all.iter().filter_map(filled);
    let paths = paths.map(|path| redact(secrets, path, Part::Whole));
    let names = paths.filter_map(|path| {
        let name = path.rsplit(['/', '\\']).find(|name| !name.is_empty())?;
        Some(name.to_string())
    });
    let names: Vec<String> = names.take(FILES).collect();
    let more = match all.len() - names.len() {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    (!names.is_empty()).then(|| format!("{}{more}", short(&names.join(", "))))
}

pub(super) fn reason(review: &Value) -> Option<&str> {
    filled(&review["rationale"]).map(str::trim)
}

/// Whether `review` ended in a way this build has words for.
pub(super) fn is_known_end(review: &Value) -> bool {
    let status = review["status"].as_str().unwrap_or_default();
    matches!(status, "approved" | "denied" | "timedOut" | "aborted")
}

/// The code and the text of a review's note. `warning` = what Codex said of it, for an end
/// without words here.
pub(super) fn note(
    review: &Value,
    done: bool,
    step: &Step,
    warning: Option<&str>,
    secrets: &Secrets,
) -> (&'static str, String) {
    let Step { words, runs } = step;
    if !done {
        // It stands for good when the turn ends first, so it says nothing of what comes.
        return (
            "reviewing",
            format!("Codex asked its reviewer about {words}."),
        );
    }
    let didnt = if *runs { "run" } else { "happen" };
    let (code, text, why) = match review["status"].as_str() {
        Some("approved") => (
            "reviewAllowed",
            format!("Codex's reviewer allowed {words}."),
            reason(review),
        ),
        Some("denied") => (
            "reviewRefused",
            format!("Codex's reviewer refused {words}, so it didn't {didnt}."),
            reason(review),
        ),
        Some("timedOut") => (
            "reviewUndecided",
            format!("Codex's reviewer didn't answer in time about {words}, so it didn't {didnt}."),
            None,
        ),
        // The review was cancelled, or the request is too long for the reviewer and Codex asks
        // the user instead.
        Some("aborted") => (
            "reviewUndecided",
            format!("Codex's reviewer didn't decide about {words}."),
            reason(review),
        ),
        _ => (
            "reviewWarning",
            format!("Codex's reviewer finished with {words}."),
            warning,
        ),
    };
    let text = match why {
        Some(why) => format!("{text} {}", redact(secrets, why, Part::First(REASON))),
        None => text,
    };
    (code, text)
}

pub(super) fn warning(text: &str, secrets: &Secrets) -> String {
    let text = redact(secrets, text, Part::First(REASON));
    format!("Codex's reviewer says: {text}")
}
