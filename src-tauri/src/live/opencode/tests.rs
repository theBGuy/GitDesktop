//! The driver against measured events and against a scripted server. No test here starts
//! opencode, `live_smoke` aside.

mod events;
mod pure;
mod rig;
mod wire;

use serde_json::{json, Value};

use super::rules::Level;
use super::state::{State, Todo};
use super::*;
use crate::live::driver::ResolvedMcp;
use crate::live::places::Places;
use crate::opencode2::Rule;

const FOLDER: &str = r"C:\work\app";
const BASH: &str = "C:/Program Files/Git/bin/bash.exe";

fn fixtures() -> PathBuf {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    folder.join("src/live/fixtures/opencode")
}

fn fixture(name: &str) -> String {
    std::fs::read_to_string(fixtures().join(name)).unwrap()
}

fn lines(name: &str) -> Vec<Value> {
    let text = fixture(&format!("{name}.jsonl"));
    text.lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn events(name: &str) -> Vec<Value> {
    let lines = lines(name).into_iter();
    lines
        .filter_map(|mut line| Some(line.get_mut("event")?.take()))
        .collect()
}

fn rule(action: &str, resource: &str, effect: Effect) -> Rule {
    Rule {
        action: action.into(),
        resource: resource.into(),
        effect,
    }
}

fn state(level: Level) -> State {
    let servers = Servers::new("gd-", vec!["gd-web".into(), "gd-local".into()]);
    let mut state = State::new(level, servers, Secrets::default());
    state.main = "ses_main".into();
    state.folder = FOLDER.into();
    state.shell = Some(BASH.into());
    let allows = json!([{ "action": "*", "resource": "*", "effect": "allow" }]);
    let reads = json!([{ "action": "edit", "resource": "*", "effect": "deny" }]);
    let agents = json!([
        { "id": "build", "permissions": allows }, { "id": "general", "permissions": allows },
        { "id": "reviewer", "permissions": reads },
    ]);
    state.set_agents("build", &agents);
    state.set_rules(vec![rule("shell", "*", Effect::Ask)]);
    state
}

/// Applies `event` and does what it asks for, as the pump would with a server that says yes.
/// Returns the rest of the work.
fn play(state: &mut State, event: &Value) -> Vec<Todo> {
    state.apply(event);
    work(state)
}

fn work(state: &mut State) -> Vec<Todo> {
    let mut left = Vec::new();
    while let Some(todo) = state.todo.pop_front() {
        match todo {
            Todo::Settle { item, end } => state.settle(&item, end, &Value::Null),
            Todo::EndTurn(end) => state.finish_turn(end, Vec::new()),
            Todo::Follow { .. } => {}
            // As if every path led where it says.
            Todo::Look { request } if !state.lacks_tool(&request) => {
                let places = Places::plain(FOLDER, state.paths_of(&request));
                state.permission_asked(&request, Some(&places));
            }
            other => left.push(other),
        }
    }
    left
}

/// What came out, as JSON without its times.
fn out(state: &mut State) -> Vec<Value> {
    state.out.drain(..).map(|event| shown(&event)).collect()
}

fn shown(event: &DriverEvent) -> Value {
    let mut value = serde_json::to_value(event).unwrap();
    for path in ["/item/startedAt", "/item/endedAt", "/request/at"] {
        if let Some(time) = value.pointer_mut(path) {
            *time = json!(0);
        }
    }
    value
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events.iter().map(|e| e["kind"].as_str().unwrap()).collect()
}

/// The one `turnDone` of `events`.
fn done(events: &[Value]) -> &Value {
    let mut done = events.iter().filter(|e| e["kind"] == "turnDone");
    let first = done.next().expect("a turnDone");
    assert!(done.next().is_none(), "one turnDone");
    first
}

fn server(name: &str, transport: &str) -> ResolvedMcp {
    let spec = json!({
        "id": name, "name": name, "transport": transport, "command": "/hush-command",
        "args": ["hush-arg"], "env": [{ "key": "TOKEN", "value": "hush-env" }],
        "url": "https://hush-url.example", "headers": [{ "key": "Auth", "value": "hush-header" }],
    });
    ResolvedMcp(serde_json::from_value(spec).unwrap())
}
