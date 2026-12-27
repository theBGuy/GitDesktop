//! No test here starts Codex. `fixtures/` holds lines captured from codex-cli 0.177.4, cut to
//! the fields that are read plus an unknown one; an `out` line marks what GitDesktop sent.

mod driver;
mod mapping;
mod requests;
mod reviews;
mod settings;
mod shell_line;

use std::path::PathBuf;

use serde_json::{json, Value};

use super::mapping::Mapper;
use crate::live::contract::{Access, Permission};
use crate::live::driver::{DriverEvent, ResolvedMcp, TurnSettings};
use crate::live::redact::Secrets;

const NOTHING: [Value; 0] = [];

fn turn_settings(access: Access, permission: Permission) -> TurnSettings {
    TurnSettings {
        model: String::new(),
        effort: String::new(),
        access,
        permission,
        cwd: PathBuf::from("/work/app"),
        mcp: Vec::new(),
        kept: Default::default(),
    }
}

/// A local server with one secret variable and one short plain one, as the engine hands it
/// over: with its values filled in and nothing left that names the secret ones.
fn server(name: &str, token: &str) -> ResolvedMcp {
    let spec = json!({
        "id": name, "name": name, "transport": "stdio", "command": "node", "args": ["server.mjs"],
        "env": [{ "key": "TOKEN", "value": token }, { "key": "PORT", "value": "1" }],
        "secretKeys": [],
    });
    ResolvedMcp(serde_json::from_value(spec).unwrap())
}

/// A conversation in `thread-1` with no turn running.
fn conversation() -> Mapper {
    let mut mapper = Mapper::new(Access::Edit, Permission::EditFreely);
    mapper.thread = Some("thread-1".into());
    mapper
}

/// The same with our turn `turn-1` running, and its start already reported.
fn running() -> Mapper {
    let mut mapper = conversation();
    mapper.starting(Access::Edit, Permission::EditFreely);
    mapper.accepted("turn-1");
    mapper.take();
    mapper
}

/// The same with `picked` as its servers, beside a `linear` of the user's own.
fn running_with(picked: &[ResolvedMcp]) -> Mapper {
    let mut mapper = running();
    mapper.servers = super::settings::servers(picked, &["linear".into()]).unwrap();
    mapper.secrets = Secrets::of(None, picked);
    mapper
}

fn wire(event: &DriverEvent) -> Value {
    serde_json::to_value(event).unwrap()
}

fn events(mapper: &mut Mapper) -> Vec<Value> {
    mapper.take().0.iter().map(wire).collect()
}

/// Hands one notification to `mapper` and returns what it reports.
fn told(mapper: &mut Mapper, method: &str, params: Value) -> Vec<Value> {
    mapper.handle(json!({ "method": method, "params": params }));
    events(mapper)
}

/// `params` in our thread and `turn-1`.
fn ours(mut params: Value) -> Value {
    params["threadId"] = json!("thread-1");
    params["turnId"] = json!("turn-1");
    params
}

fn item(mapper: &mut Mapper, method: &str, item: Value) -> Vec<Value> {
    told(mapper, method, ours(json!({ "item": item })))
}

/// The item of a single `Item` event.
fn only_item(events: Vec<Value>) -> Value {
    match &events[..] {
        [event] if event["kind"] == "item" => event["item"].clone(),
        _ => panic!("not one item: {events:?}"),
    }
}

/// The params of `turn/completed`.
fn ended(turn: &str, status: &str) -> Value {
    json!({ "threadId": "thread-1", "turn": { "id": turn, "status": status, "error": null } })
}

/// Plays a captured conversation and returns every event, and every answer sent back.
fn replay(mapper: &mut Mapper, lines: &str) -> (Vec<Value>, Vec<Value>) {
    for line in lines.lines() {
        let message: Value = serde_json::from_str(line).unwrap();
        match message["out"].as_str() {
            Some("turn/start") => mapper.starting(Access::Edit, Permission::EditFreely),
            Some("turn/interrupt") => assert!(mapper.interrupt().is_some()),
            Some("turn/steer") => mapper.steer_sent(message["item"].as_str().unwrap()),
            Some(other) => panic!("no such line: {other}"),
            None if message.get("method").is_some() => mapper.handle(message),
            None => {
                if let Some(turn) = message["result"]["turn"]["id"].as_str() {
                    mapper.accepted(turn);
                }
            }
        }
    }
    let (events, answers) = mapper.take();
    (events.iter().map(wire).collect(), answers)
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["kind"] == kind)
        .collect()
}
