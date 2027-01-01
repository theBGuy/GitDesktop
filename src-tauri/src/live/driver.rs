//! What a driver is: one open connection to one CLI. It reports through a `DriverSink` and
//! never writes the log, never commits and never touches the record.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

pub use super::contract::DeltaField;
use super::contract::{
    Access, Agent, Capabilities, Context, Conversation, Item, Outcome, Permission, RateLimit,
    Reply, Request, Usage, Withheld,
};
use super::places::Kept;
use crate::error::AppResult;

/// One MCP server, resolved from settings for one turn. Its values are ready to use: a
/// driver looks no secret up.
#[derive(Clone, PartialEq)]
pub struct ResolvedMcp(pub crate::mcp::McpServerSpec);

/// Names only: arguments, the URL, variables and headers can each hold a secret.
impl std::fmt::Debug for ResolvedMcp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedMcp")
            .field("id", &self.0.id)
            .field("name", &self.0.name)
            .field("transport", &self.0.transport)
            .finish_non_exhaustive()
    }
}

/// The command a driver runs, built by GitDesktop. A driver adds its own protocol flags and
/// nothing else. No `Debug`: `env` can hold secrets.
#[derive(Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
    /// The container's name, when the session runs in one.
    pub container: Option<String>,
}

/// Which driver `Connection::open` opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverKind {
    OneShot,
    Codex,
    Claude,
    Opencode,
    /// Copilot and Antigravity.
    Acp,
    #[cfg(test)]
    Fake,
}

pub struct OpenRequest {
    pub driver: DriverKind,
    /// The one-shot driver serves every agent, and the ACP driver two of them.
    pub agent: Agent,
    pub launch: Launch,
    pub conversation: Conversation,
    pub settings: TurnSettings,
    pub instructions: String,
    /// Read by the one-shot driver only; `None` in tests.
    pub app: Option<tauri::AppHandle>,
}

/// What a conversation is opened without, whatever its settings say: it comes with the first
/// message, and a turn that the CLI begins before that one may have something else.
#[derive(Default)]
pub struct OpenedWithout {
    pub model: bool,
    pub effort: bool,
    pub access: bool,
}

/// By agent, since the engine asks while there is no connection yet.
pub fn opened_without(agent: Agent, settings: &TurnSettings, is_resumed: bool) -> OpenedWithout {
    match agent {
        Agent::Codex => super::codex::opened_without(settings, is_resumed),
        _ => OpenedWithout::default(),
    }
}

/// Whether another model can take the agent out of Auto (`changes` in Claude's driver asks for
/// that again).
pub fn can_leave_auto_with_its_model(agent: Agent) -> bool {
    agent == Agent::Claude
}

/// Compared whole to tell whether a change needs the driver at all.
#[derive(Debug, Clone, PartialEq)]
pub struct TurnSettings {
    pub model: String,
    pub effort: String,
    pub access: Access,
    pub permission: Permission,
    pub cwd: PathBuf,
    pub mcp: Vec<ResolvedMcp>,
    /// Empty unless the agent takes it, may edit, and does so in a worktree of the session's
    /// own: what a CLI leaves on the files goes away with that one.
    pub kept: Kept,
}

#[derive(Debug, Clone)]
pub struct TurnInput {
    pub turn_id: String,
    pub text: String,
    /// In the order in which `text` names them, since an agent can get a picture without its name.
    pub attachments: Vec<PathBuf>,
    /// The ids of the files that this conversation holds: only these may be in the folder that an
    /// agent gets which runs one turn at a time.
    pub held_files: Vec<String>,
    pub settings: TurnSettings,
    pub instructions: Option<String>,
    /// Only Claude's driver reads it.
    pub when_flagged: WhenFlagged,
}

/// What Claude does when its safety check flags a message, as the user chose it for GitDesktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WhenFlagged {
    /// The user's own Claude setting counts.
    #[default]
    AsInClaude,
    Ask,
    Switch,
}

/// When a settings change takes effect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Applied {
    Now,
    NextTurn,
    /// Only on a new connection.
    Reopen,
    /// Only on a new connection, and a part of it may be in force already.
    InPart,
}

/// What a driver reports. Exactly one `TurnDone` per turn, whether GitDesktop or the CLI
/// started it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DriverEvent {
    /// The actor adds the turn.
    Item {
        item: Item,
    },
    Delta {
        item_id: String,
        field: DeltaField,
        text: String,
    },
    Request {
        request: Request,
    },
    RequestGone {
        request_id: String,
    },
    SteerRead {
        item_id: String,
    },
    /// Nobody will read this steer, and sending it again is up to the user.
    SteerRefused {
        item_id: String,
    },
    /// The CLI began a turn GitDesktop didn't start. `steer_ids` = the held steers it is
    /// reading.
    TurnStarted {
        prompt: Option<String>,
        steer_ids: Vec<String>,
    },
    /// `Turn::native_id`, at any point of the turn.
    NativeTurn {
        native_id: String,
    },
    /// The running turn's message is held back. Comes as soon as that is known, however the turn
    /// goes on from there, and can come once more before its `TurnDone`.
    Withheld {
        why: Withheld,
    },
    /// The agent goes on with the running turn's message after all, so an earlier `Flagged` no
    /// longer holds.
    NotWithheld,
    /// A turn of the CLI's own is over that nobody was told of, since the running one was on its way
    /// by then. What it was about is in the agent's memory alone.
    EndedInFront,
    TurnDone {
        outcome: Outcome,
        error: Option<String>,
        usage: Option<Usage>,
        cost_usd: Option<f64>,
        /// Steers the CLI still holds unread.
        held_steers: Vec<String>,
        /// The turn's own message never reached the agent, as far as the driver can tell: the run
        /// failed before the CLI started, it was stopped before the CLI said anything, or it was
        /// cancelled or blocked before it was read. Its instructions go out again with the next
        /// one, and so do its words unless `Withheld` came first. A run that an attached file
        /// kept from starting doesn't count, or that file would come with every later message.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        unread: bool,
    },
    Meter {
        context: Option<Context>,
        limits: Option<Vec<RateLimit>>,
        cost_usd: Option<f64>,
    },
    /// `replaces` = the old conversation is gone.
    NativeId {
        id: String,
        replaces: bool,
    },
    /// It should have resumed and couldn't.
    Fresh {
        reason: String,
    },
    Note {
        code: String,
        text: String,
    },
    /// The agent is on another model from here on, without anybody asking for it. `model` as the
    /// session's record names one.
    ModelSwitched {
        model: String,
    },
    /// What the connection can do changed while it was open: all of it, not the difference.
    Capabilities {
        capabilities: Capabilities,
    },
    Exited {
        code: Option<i32>,
        stderr_tail: String,
    },
}

/// A driver that outruns its actor waits here instead of growing memory.
const SINK_CAPACITY: usize = 256;

/// Where a driver sends its events. Clones feed the same actor.
#[derive(Clone)]
pub struct DriverSink {
    sender: mpsc::Sender<DriverEvent>,
}

impl DriverSink {
    pub fn channel() -> (Self, mpsc::Receiver<DriverEvent>) {
        let (sender, receiver) = mpsc::channel(SINK_CAPACITY);
        (Self { sender }, receiver)
    }

    /// Waits while the channel is full. An actor that has gone away takes the event with it,
    /// which is no error: the driver is being closed.
    pub async fn send(&self, event: DriverEvent) {
        let _ = self.sender.send(event).await;
    }
}

pub enum Connection {
    OneShot(super::one_shot::OneShot),
    Codex(super::codex::Codex),
    Claude(super::claude::Claude),
    Opencode(super::opencode::Opencode),
    Acp(super::acp::Acp),
    #[cfg(test)]
    Fake(super::fake::Fake),
}

macro_rules! each_driver {
    ($connection:expr, $driver:ident => $call:expr) => {
        match $connection {
            Connection::OneShot($driver) => $call,
            Connection::Codex($driver) => $call,
            Connection::Claude($driver) => $call,
            Connection::Opencode($driver) => $call,
            Connection::Acp($driver) => $call,
            #[cfg(test)]
            Connection::Fake($driver) => $call,
        }
    };
}

impl Connection {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        macro_rules! open {
            ($variant:ident, $driver:path) => {{
                let (driver, capabilities) = <$driver>::open(request, sink).await?;
                Ok((Self::$variant(driver), capabilities))
            }};
        }
        match request.driver {
            DriverKind::OneShot => open!(OneShot, super::one_shot::OneShot),
            DriverKind::Codex => open!(Codex, super::codex::Codex),
            DriverKind::Claude => open!(Claude, super::claude::Claude),
            DriverKind::Opencode => open!(Opencode, super::opencode::Opencode),
            DriverKind::Acp => open!(Acp, super::acp::Acp),
            #[cfg(test)]
            DriverKind::Fake => open!(Fake, super::fake::Fake),
        }
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        each_driver!(self, driver => driver.start_turn(input).await)
    }

    pub async fn steer(
        &mut self,
        item_id: &str,
        text: &str,
        attachments: &[PathBuf],
    ) -> AppResult<()> {
        each_driver!(self, driver => driver.steer(item_id, text, attachments).await)
    }

    pub async fn interrupt(&mut self) -> AppResult<()> {
        each_driver!(self, driver => driver.interrupt().await)
    }

    pub async fn stop_item(&mut self, item_id: &str) -> AppResult<()> {
        each_driver!(self, driver => driver.stop_item(item_id).await)
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        each_driver!(self, driver => driver.reply(request, reply).await)
    }

    /// Without `may_set_model` a driver whose agent can go to another model by itself keeps that
    /// one, whatever `next` names.
    pub async fn configure(
        &mut self,
        next: &TurnSettings,
        may_set_model: bool,
    ) -> AppResult<Applied> {
        match self {
            Self::OneShot(driver) => driver.configure(next).await,
            Self::Codex(driver) => driver.configure(next).await,
            Self::Claude(driver) => driver.configure(next, may_set_model).await,
            Self::Opencode(driver) => driver.configure(next).await,
            Self::Acp(driver) => driver.configure(next).await,
            #[cfg(test)]
            Self::Fake(driver) => driver.configure(next).await,
        }
    }

    /// Whether its process may run at another permission than the one it was last known to have.
    pub fn is_unsure_of_permission(&self) -> bool {
        match self {
            Self::Claude(driver) => driver.is_unsure_of_permission(),
            #[cfg(test)]
            Self::Fake(driver) => driver.is_unsure_of_permission(),
            _ => false,
        }
    }

    /// The model its process has, from a driver whose agent can go to another one by itself.
    pub fn model(&self) -> Option<String> {
        match self {
            Self::Claude(driver) => driver.model(),
            #[cfg(test)]
            Self::Fake(driver) => driver.model(),
            _ => None,
        }
    }

    /// The new conversation's native id; `None` = this CLI can't fork.
    pub async fn fork(&mut self, after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        each_driver!(self, driver => driver.fork(after_native_turn).await)
    }

    /// False = this CLI can't go back.
    pub async fn rewind(&mut self, to_native_turn: Option<&str>) -> AppResult<bool> {
        each_driver!(self, driver => driver.rewind(to_native_turn).await)
    }

    pub async fn close(self) {
        each_driver!(self, driver => driver.close().await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings() -> TurnSettings {
        TurnSettings {
            model: String::new(),
            effort: String::new(),
            access: Access::Plan,
            permission: Permission::AskAll,
            cwd: PathBuf::new(),
            mcp: Vec::new(),
            kept: Default::default(),
        }
    }

    fn open_request(driver: DriverKind) -> OpenRequest {
        OpenRequest {
            driver,
            agent: Agent::Codex,
            launch: Launch {
                program: PathBuf::from("codex"),
                args: Vec::new(),
                env: Vec::new(),
                cwd: PathBuf::new(),
                container: None,
            },
            conversation: Conversation {
                id: "c".into(),
                native_id: None,
                cwd: String::new(),
                last_turn_id: None,
            },
            settings: settings(),
            instructions: String::new(),
            app: None,
        }
    }

    /// The actor runs a connection inside a spawned task, so every future must be `Send`.
    #[test]
    fn connection_futures_can_be_spawned() {
        fn sendable<T: Send>(_: T) {}
        fn check(connection: &mut Connection, input: TurnInput, request: &Request, reply: &Reply) {
            sendable(connection.start_turn(input));
            sendable(connection.steer("", "", &[]));
            sendable(connection.interrupt());
            sendable(connection.stop_item(""));
            sendable(connection.reply(request, reply));
            sendable(connection.configure(&settings(), true));
            sendable(connection.fork(None));
            sendable(connection.rewind(None));
        }
        let _ = check;
        let (sink, _events) = DriverSink::channel();
        sendable(Connection::open(open_request(DriverKind::Codex), sink));
    }

    #[tokio::test]
    async fn a_send_after_the_actor_is_gone_is_dropped() {
        let note = || DriverEvent::Note {
            code: "c".into(),
            text: "t".into(),
        };
        let (sink, mut events) = DriverSink::channel();
        sink.clone().send(note()).await;
        assert_eq!(events.recv().await, Some(note()));
        drop(events);
        sink.send(note()).await;
    }

    /// Every field counts, a server's secret values included.
    #[test]
    fn settings_are_equal_only_when_every_field_is() {
        let server = json!({
            "id": "linear", "name": "Linear", "transport": "http", "command": "c", "args": ["a"],
            "env": [{ "key": "TOKEN", "value": "one" }], "url": "u",
            "headers": [{ "key": "Auth", "value": "one" }], "secretKeys": ["TOKEN"],
        });
        let with_server = |server: &serde_json::Value| TurnSettings {
            mcp: vec![ResolvedMcp(serde_json::from_value(server.clone()).unwrap())],
            ..settings()
        };
        assert!(with_server(&server) == with_server(&server));
        assert!(with_server(&server) != settings());
        for (field, value) in [
            ("env", json!([{ "key": "TOKEN", "value": "two" }])),
            ("headers", json!([{ "key": "Auth", "value": "two" }])),
            ("args", json!(["b"])),
            ("url", json!("v")),
        ] {
            let mut changed = server.clone();
            changed[field] = value;
            assert!(with_server(&changed) != with_server(&server), "{field}");
        }
        let model = TurnSettings {
            model: "m".into(),
            ..settings()
        };
        assert!(model != settings());
    }

    #[test]
    fn a_resolved_servers_debug_shows_no_value() {
        let spec = serde_json::from_value(json!({
            "id": "linear", "name": "Linear", "transport": "http", "command": "hush-command",
            "args": ["hush-arg"], "env": [{ "key": "TOKEN", "value": "hush-env" }],
            "url": "https://hush-url", "headers": [{ "key": "Auth", "value": "hush-header" }],
        }))
        .unwrap();
        let mut settings = settings();
        settings.mcp = vec![ResolvedMcp(spec)];
        let shown = format!("{settings:?}");
        assert!(shown.contains("Linear"));
        assert!(!shown.contains("hush"), "{shown}");
    }

    #[test]
    fn applied_wire_shape() {
        for (value, literal) in [
            (Applied::Now, "now"),
            (Applied::NextTurn, "nextTurn"),
            (Applied::Reopen, "reopen"),
            (Applied::InPart, "inPart"),
        ] {
            assert_eq!(serde_json::to_value(value).unwrap(), json!(literal));
            assert_eq!(
                serde_json::from_value::<Applied>(json!(literal)).unwrap(),
                value
            );
        }
    }

    #[test]
    fn driver_event_wire_shape() {
        let samples = [
            json!({ "kind": "item", "item": { "type": "reasoning", "id": "i", "text": "t" } }),
            json!({ "kind": "delta", "itemId": "i", "field": "output", "text": "t" }),
            json!({ "kind": "request", "request": {
                "type": "question", "id": "q", "turnId": "t", "at": 1, "blocking": true, "questions": [],
            } }),
            json!({ "kind": "requestGone", "requestId": "q" }),
            json!({ "kind": "steerRead", "itemId": "i" }),
            json!({ "kind": "steerRefused", "itemId": "i" }),
            json!({ "kind": "turnStarted", "prompt": null, "steerIds": ["s"] }),
            json!({ "kind": "nativeTurn", "nativeId": "n" }),
            json!({ "kind": "withheld", "why": "hook" }),
            json!({ "kind": "notWithheld" }),
            json!({ "kind": "endedInFront" }),
            json!({ "kind": "turnDone", "outcome": "failed", "error": "e",
                "usage": { "input": 1, "output": 2, "cacheRead": 3, "cacheWrite": 4 },
                "costUsd": 0.5, "heldSteers": ["s"], "unread": true }),
            json!({ "kind": "meter", "context": { "used": 1, "window": 2 },
                "limits": [{ "label": "l", "usedPercent": 1.5, "resetsAt": 3 }], "costUsd": 0.5 }),
            json!({ "kind": "nativeId", "id": "n", "replaces": true }),
            json!({ "kind": "fresh", "reason": "r" }),
            json!({ "kind": "note", "code": "c", "text": "t" }),
            json!({ "kind": "modelSwitched", "model": "opus" }),
            json!({ "kind": "capabilities", "capabilities": {
                "live": true, "steer": true, "interrupt": "clean", "stopItem": false,
                "approvals": true, "questions": "blocking", "declineFeedback": true,
                "permissions": ["askAll", "auto"], "permissionLive": true, "modelLive": true,
                "accessLive": true, "moveFolder": false, "fork": true, "rewind": true,
                "tasks": true, "subagents": true, "reasoning": true, "toolOutput": true,
                "attachments": { "images": true, "files": true }, "mcp": true, "web": true,
                "goal": false, "usage": true, "limits": true, "notes": [],
            } }),
            json!({ "kind": "exited", "code": 1, "stderrTail": "s" }),
        ];
        // Left out when it was read, so that no script has to name it.
        let read = json!({ "kind": "turnDone", "outcome": "done", "error": null, "usage": null,
            "costUsd": null, "heldSteers": [] });
        for sample in samples.iter().chain([&read]) {
            let event: DriverEvent = serde_json::from_value(sample.clone()).unwrap();
            assert_eq!(&serde_json::to_value(event).unwrap(), sample);
        }
        let file = syn::parse_file(include_str!("driver.rs")).unwrap();
        let variants = file.items.iter().find_map(|item| match item {
            syn::Item::Enum(e) if e.ident == "DriverEvent" => Some(e.variants.len()),
            _ => None,
        });
        assert_eq!(variants, Some(samples.len()));
    }
}
