//! After a lost stream: opencode repeats nothing, so what happened meanwhile is read from the
//! sessions and told to the state as the events it missed.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde_json::{json, Value};

use super::mapping::text;
use super::server::{Call, CallError};
use super::state::State;
use super::stream::Shared;

const PAGE: &str = "100";
/// More than any turn between two streams.
const PAGES: usize = 20;
const SESSIONS: usize = 200;
const TRIES: usize = 3;

/// One session as it is now.
pub(super) struct Found {
    pub(super) id: String,
    pub(super) parent: Option<String>,
    /// Its own description, for a subagent.
    pub(super) session: Value,
    /// Turns that began and ended unseen, each with the mark at its end.
    pub(super) missed: Vec<(Vec<Value>, Value)>,
    /// The messages of its newest turn, oldest first.
    pub(super) messages: Vec<Value>,
    /// The mark at the end of its newest finished work, when nothing came after it.
    pub(super) idle: Option<Value>,
    pub(super) permissions: Value,
    pub(super) forms: Value,
    pub(super) inbox: Value,
}

/// The new stream's events wait in the queue until this returns.
pub(super) async fn run(shared: &Shared) {
    if shared.read(|state| state.main.is_empty()) {
        return;
    }
    for _ in 0..TRIES {
        if let Ok((active, found, shells)) = read(shared).await {
            shared.with(|state| apply(state, &active, &found, &shells));
            return;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    // What this connection shows can't be trusted any more.
    shared.kill().await;
}

async fn read(shared: &Shared) -> Result<(Value, Vec<Found>, Vec<Value>), CallError> {
    let get = |path: Vec<String>| async move {
        let path: Vec<&str> = path.iter().map(String::as_str).collect();
        shared.http.call(Call::get(&path)).await
    };
    let owned = |path: &[&str]| path.iter().map(|part| part.to_string()).collect::<Vec<_>>();
    let main = shared.read(|state| state.main.clone());
    let mut active = get(owned(&["session", "active"])).await?;
    let mut found = Vec::new();
    let mut left = vec![(main.clone(), None, Value::Null)];
    while let Some((id, parent, session)) = left.pop() {
        for child in shared.children(&id).await? {
            if let Some(child_id) = text(&child, "id").filter(|_| found.len() < SESSIONS) {
                left.push((child_id.to_string(), Some(id.clone()), child.clone()));
            }
        }
        // A subagent that ended before the stream was lost has nothing new to tell.
        let quiet = parent.is_some()
            && active.get(&id).is_none()
            && shared.read(|state| state.is_ours(&id) && !state.is_running(&id));
        if quiet {
            continue;
        }
        let from = shared.read(|state| match (state.turn_prompt(), state.seen()) {
            _ if id != main => From::Newest,
            (Some(prompt), _) => From::Prompt(prompt.into()),
            (None, Some(seen)) => From::After(seen.into()),
            (None, None) => From::Newest,
        });
        let found_now = messages(shared, &id, &from).await?;
        if id == main {
            shared.with(|state| describe(state, &found_now));
        }
        let runs = active.get(&id).is_some();
        let works = parent.is_some() || runs || shared.read(|state| !state.is_idle());
        let mut told = turns(found_now, &from, works, runs);
        if runs && parent.is_none() && told.2.is_some() {
            // The work it was asked about has ended since, or was newer than any message.
            let now = get(owned(&["session", "active"])).await?;
            if now.get(&id).is_some() {
                told = all_over(told);
            } else if let Some(active) = active.as_object_mut() {
                active.remove(&id);
            }
        }
        let (missed, messages, idle) = told;
        found.push(Found {
            permissions: get(owned(&["session", &id, "permission"])).await?,
            forms: get(owned(&["session", &id, "form"])).await?,
            inbox: get(owned(&["session", &id, "inbox"])).await?,
            id,
            parent,
            session,
            missed,
            messages,
            idle,
        });
    }
    let folder = shared.read(|state| state.folder.clone());
    let mut shells = Vec::new();
    for shell in shared.read(State::running_shells) {
        let path = ["shell", &shell];
        let call = Call::get(&path).query("location[directory]", &folder);
        match shared.http.call(call).await {
            Ok(shell) => shells.push(shell),
            Err(CallError::Refused { status: 404, .. }) => {
                shells.push(json!({ "id": shell, "status": "killed" }));
            }
            Err(error) => return Err(error),
        }
    }
    Ok((active, found, shells))
}

/// Where the messages begin that nobody here has told yet.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum From {
    /// With the message that began the turn.
    Prompt(String),
    /// Behind the last message of the turn before.
    After(String),
    /// With the newest work. Nothing older is known.
    Newest,
}

/// A session's messages, newest first, back to `from`.
async fn messages(shared: &Shared, session: &str, from: &From) -> Result<Vec<Value>, CallError> {
    let path = ["session", session, "message"];
    let mut newest_first = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..PAGES {
        let call = Call::get(&path).query("limit", PAGE);
        let call = match &cursor {
            Some(cursor) => call.query("cursor", cursor),
            None => call.query("order", "desc"),
        };
        let page = shared.http.whole(call).await?;
        newest_first.extend(page["data"].as_array().cloned().unwrap_or_default());
        cursor = text(&page["cursor"], "next").map(str::to_string);
        if cursor.is_none() || start_of(&newest_first, from).is_some() {
            break;
        }
    }
    Ok(newest_first)
}

/// Where, newest first, the messages from `from` on end.
fn start_of(newest_first: &[Value], from: &From) -> Option<usize> {
    let position = |id: &String| newest_first.iter().position(|m| m["id"] == id.as_str());
    match from {
        // Its own message counts, as the sign that it was read.
        From::Prompt(prompt) => position(prompt).map(|at| at + 1),
        From::After(message) => position(message),
        From::Newest => {
            let work = newest_first.iter().position(|m| m["type"] != "idle")?;
            let before = newest_first[work..]
                .iter()
                .position(|m| m["type"] == "idle");
            before.map(|at| work + at)
        }
    }
}

/// The turns that are over, then the newest one with the mark at its end if it has one.
type Turns = (Vec<(Vec<Value>, Value)>, Vec<Value>, Option<Value>);

/// The turns from `from` on. `works` tells whether anything runs, there or as far as anyone
/// here knows: what an idle session said before must not be told again. `runs` tells whether
/// the server said that this session does.
pub(super) fn turns(mut newest_first: Vec<Value>, from: &From, works: bool, runs: bool) -> Turns {
    let by_prompt = matches!(from, From::Prompt(_));
    let mut start = start_of(&newest_first, from);
    if start.is_none() && !by_prompt && works {
        start = start_of(&newest_first, &From::Newest).or(Some(newest_first.len()));
    }
    // A prompt that isn't there wasn't read yet, so none of this is its turn's.
    let known = works || *from != From::Newest;
    let Some(start) = start.filter(|_| known) else {
        return Turns::default();
    };
    newest_first.truncate(start);
    let mut over: Vec<(Vec<Value>, Value)> = Vec::new();
    let mut open = Vec::new();
    for message in newest_first.into_iter().rev() {
        match message["type"].as_str() {
            Some("idle") if open.is_empty() => {}
            Some("idle") => over.push((std::mem::take(&mut open), message)),
            Some("assistant" | "user" | "synthetic") => open.push(message),
            _ => {}
        }
    }
    // Work that began only after the server was asked what runs, which the new stream has whole,
    // or work cut off without a mark. What is known here to run is the turn before.
    if !runs && !over.is_empty() {
        open.clear();
    }
    if !open.is_empty() {
        // Nothing says how it ended, so only one that runs is told.
        let open = if works { open } else { Vec::new() };
        return (over, open, None);
    }
    match over.pop() {
        Some((turn, idle)) => (over, turn, Some(idle)),
        None => Turns::default(),
    }
}

/// Keeps what each piece of background work is about, for the turn that reads its report. The
/// new stream may have that turn without the report's arrival.
pub(super) fn describe(state: &mut State, messages: &[Value]) {
    for message in messages.iter().filter(|m| m["type"] == "synthetic") {
        if let Some(id) = text(message, "id") {
            state.describe(id, message);
        }
    }
}

/// The same where something newer runs that has no message yet.
pub(super) fn all_over((mut over, newest, idle): Turns) -> Turns {
    match idle {
        Some(idle) => {
            over.push((newest, idle));
            (over, Vec::new(), None)
        }
        None => (over, newest, None),
    }
}

fn event(name: &str, data: Value) -> Value {
    json!({ "type": name, "data": data })
}

pub(super) fn apply(state: &mut State, active: &Value, found: &[Found], shells: &[Value]) {
    state.history_ends(HashMap::new());
    let ends = found.iter().filter_map(|session| {
        let missed = session.missed.last().map(|(_, idle)| idle);
        let idle = session.idle.as_ref().or(missed)?;
        Some((session.id.clone(), idle["time"]["created"].as_i64()?))
    });
    let ends = ends.collect();
    // Parents first: a subagent is known by the tool that started it.
    for session in found {
        let running = active.get(&session.id).is_some();
        if let Some(parent) = &session.parent {
            let mut created = session.session.clone();
            created["sessionID"] = json!(session.id);
            created["parentID"] = json!(parent);
            state.apply(&event("session.created", created.clone()));
            state.apply(&event("session.agent.selected", created));
        } else {
            for (messages, idle) in &session.missed {
                begin(state, &session.id);
                let messages = messages.iter();
                messages.for_each(|message| apply_message(state, &session.id, message));
                state.apply(&ended(&session.id, idle));
                state.close_missed();
            }
            if running {
                // Also where a turn is known: the end of one it missed may stand before this.
                state.apply(&started(&session.id));
            } else if !session.messages.is_empty() {
                begin(state, &session.id);
            }
        }
        for item in session.inbox.as_array().into_iter().flatten() {
            let data = json!({ "sessionID": session.id, "inboxID": item["id"], "item": item });
            state.apply(&event("session.inbox.enqueued", data));
        }
        for message in &session.messages {
            apply_message(state, &session.id, message);
        }
        for request in session.permissions.as_array().into_iter().flatten() {
            state.permission_asked(request, None);
        }
        for form in session.forms.as_array().into_iter().flatten() {
            state.apply(&event("form.created", json!({ "form": form })));
        }
        let lists = [&session.permissions, &session.forms];
        let still: HashSet<String> = lists
            .into_iter()
            .filter_map(Value::as_array)
            .flatten()
            .filter_map(|request| text(request, "id").map(str::to_string))
            .collect();
        state.keep_requests(&session.id, &still);
    }
    for shell in shells.iter().filter(|shell| shell["status"] != "running") {
        state.apply(&event("shell.exited", shell.clone()));
    }
    // Deepest last in `found`, so a subagent ends before the session it reports to.
    for session in found.iter().rev() {
        if active.get(&session.id).is_some() {
            continue;
        }
        let idle = match &session.idle {
            Some(idle) => idle,
            // A subagent that isn't running has ended, also when nothing says how.
            None if session.parent.is_some() => &Value::Null,
            None => continue,
        };
        if session.parent.is_none() || state.is_running(&session.id) {
            state.apply(&ended(&session.id, idle));
        }
    }
    state.history_ends(ends);
}

/// A turn nobody here heard the beginning of.
fn begin(state: &mut State, session: &str) {
    if state.is_idle() {
        state.apply(&started(session));
    }
}

fn started(session: &str) -> Value {
    event("session.execution.started", json!({ "sessionID": session }))
}

/// The event that the mark at a turn's end stands for. The mark has that event's own time.
fn ended(session: &str, idle: &Value) -> Value {
    let name = match idle["outcome"].as_str() {
        Some("succeeded") => "session.execution.succeeded",
        Some("failed") => "session.execution.failed",
        _ => "session.execution.interrupted",
    };
    let mut ended = event(
        name,
        json!({ "sessionID": session, "error": idle["error"] }),
    );
    ended["created"] = idle["time"]["created"].clone();
    ended
}

fn apply_message(state: &mut State, session: &str, message: &Value) {
    let id = text(message, "id").unwrap_or_default();
    if state.is_over(id) {
        return;
    }
    if message["type"] != "assistant" {
        let data = json!({ "sessionID": session, "inboxID": id });
        state.apply(&event("session.inbox.delivered", data));
        return;
    }
    let tell = |state: &mut State, name: &str, mut data: Value| {
        data["sessionID"] = json!(session);
        data["assistantMessageID"] = json!(id);
        state.apply(&event(name, data));
    };
    tell(
        state,
        "session.step.started",
        json!({ "model": message["model"] }),
    );
    let whole = !message["time"]["completed"].is_null();
    let parts = message["content"].as_array().map_or(&[][..], Vec::as_slice);
    // opencode counts each kind of part by itself.
    let (mut texts, mut thoughts) = (0, 0);
    for (at, part) in parts.iter().enumerate() {
        let reasoning = part["type"] == "reasoning";
        if reasoning || part["type"] == "text" {
            let count = if reasoning { &mut thoughts } else { &mut texts };
            let data = json!({
                "assistantMessageID": id,
                "ordinal": *count,
                "text": part["text"],
            });
            *count += 1;
            if !whole && at + 1 == parts.len() {
                state.block_so_far(session, &data, reasoning);
            } else if reasoning {
                tell(state, "session.reasoning.ended", data);
            } else {
                tell(state, "session.text.ended", data);
            }
            continue;
        }
        let call = text(part, "id").unwrap_or_default();
        if part["type"] != "tool" || state.tool_is_over(id, call) {
            continue;
        }
        state.tool_found(session, id, part);
        let now = &part["state"];
        let data = json!({
            "id": call,
            "content": now["content"],
            "metadata": now["metadata"],
            "error": now["error"],
        });
        tell(state, "session.tool.progress", data.clone());
        match now["status"].as_str() {
            Some("completed") => tell(state, "session.tool.success", data),
            Some("error") => tell(state, "session.tool.failed", data),
            _ => {}
        }
    }
    if whole {
        let data = json!({
            "finish": message["finish"],
            "tokens": message["tokens"],
            "cost": message["cost"],
        });
        tell(state, "session.step.ended", data);
    }
}
