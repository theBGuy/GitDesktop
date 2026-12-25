//! No test here starts Copilot or Antigravity, but for one that is run by hand. The fixtures
//! hold lines captured from Copilot 1.0.105 and Antigravity 1.6.1, without anyone's data and
//! with an unknown field added to each.

mod driver;
mod mapping;
mod process;
mod requests;
mod settings;

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::Instant;

use super::cli::Cli;
use super::mapping::{Mapper, Moment};
use crate::live::contract::{Access, Agent, Permission};
use crate::live::driver::{DriverEvent, ResolvedMcp, TurnSettings};
use crate::live::places::Places;
use crate::live::redact::Secrets;

const SESSION: &str = "session-1";

fn work_folder() -> PathBuf {
    PathBuf::from(if cfg!(windows) {
        r"C:\work\app"
    } else {
        "C:/work/app"
    })
}

fn turn_settings(access: Access, permission: Permission) -> TurnSettings {
    TurnSettings {
        model: String::new(),
        effort: String::new(),
        access,
        permission,
        cwd: work_folder(),
        mcp: Vec::new(),
        kept: Default::default(),
    }
}

fn editing() -> TurnSettings {
    turn_settings(Access::Edit, Permission::EditFreely)
}

/// A local server with one secret variable and one short plain one.
fn server(name: &str) -> ResolvedMcp {
    let spec = json!({
        "id": name, "name": name, "transport": "stdio", "command": "node", "args": ["server.mjs"],
        "env": [{ "key": "TOKEN", "value": "hush-token" }, { "key": "PORT", "value": "1" }],
    });
    ResolvedMcp(serde_json::from_value(spec).unwrap())
}

fn wire(event: &DriverEvent) -> Value {
    serde_json::to_value(event).unwrap()
}

/// A conversation played by hand, a second apart from one update to the next.
struct Talk {
    mapper: Mapper,
    at: Instant,
    ms: i64,
    calls: u64,
}

impl Talk {
    fn new(agent: Agent, settings: &TurnSettings) -> Self {
        let mut mapper = Mapper::new(
            Cli::of(agent).unwrap(),
            settings,
            Secrets::of(None, &settings.mcp),
        );
        mapper.session = Some(SESSION.into());
        Self {
            mapper,
            at: Instant::now(),
            ms: 0,
            calls: 0,
        }
    }

    /// One with a prompt on its way.
    fn running(agent: Agent) -> Self {
        let mut talk = Self::new(agent, &editing());
        talk.prompt(None);
        talk
    }

    fn prompt(&mut self, steer: Option<&str>) -> u64 {
        self.calls += 1;
        self.mapper.prompted(self.calls, steer.map(str::to_string));
        self.calls
    }

    fn now(&mut self) -> Moment {
        self.wait(1_000)
    }

    fn wait(&mut self, ms: u64) -> Moment {
        self.at += Duration::from_millis(ms);
        self.ms += ms as i64;
        Moment {
            at: self.at,
            ms: self.ms,
        }
    }

    fn events(&mut self) -> Vec<Value> {
        self.mapper.take_events().iter().map(wire).collect()
    }

    fn told(&mut self, update: Value) -> Vec<Value> {
        let now = self.now();
        let params = json!({ "sessionId": SESSION, "update": update });
        self.mapper.notified("session/update", &params, now);
        self.events()
    }

    fn says(&mut self, text: &str) -> Vec<Value> {
        self.told(json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": text },
        }))
    }

    fn tool(&mut self, id: &str, mut fields: Value) -> Vec<Value> {
        fields["sessionUpdate"] = json!("tool_call");
        fields["toolCallId"] = json!(id);
        self.told(fields)
    }

    fn answered(&mut self, call: u64, reply: Value) -> Vec<Value> {
        let now = self.now();
        self.mapper.answered(call, Ok(reply), now);
        self.events()
    }

    /// Looks up what the driver would, as if every path led where it says.
    fn look(&mut self, now: Moment) {
        while let Some(look) = self.mapper.take_look() {
            let places = Places::plain(&look.folder, look.paths.clone());
            self.mapper.looked(look, &places, now);
        }
    }

    fn asks(&mut self, wire: Value, method: &str, mut params: Value) -> Vec<Value> {
        let now = self.now();
        params["sessionId"] = json!(SESSION);
        self.mapper.asked(wire, method, &params, now);
        self.look(now);
        self.events()
    }
}

/// The item of a single `Item` event.
fn only_item(events: Vec<Value>) -> Value {
    match &events[..] {
        [event] if event["kind"] == "item" => event["item"].clone(),
        _ => panic!("not one item: {events:?}"),
    }
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    let events = events.iter();
    events.filter(|event| event["kind"] == kind).collect()
}

/// The `TurnDone` that ends `events`.
fn done(events: &[Value]) -> &Value {
    let all = of_kind(events, "turnDone");
    assert_eq!(all.len(), 1, "{events:?}");
    assert_eq!(events.last(), Some(all[0]), "{events:?}");
    all[0]
}
