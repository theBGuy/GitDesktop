//! A scripted opencode: a real child process that prints an address, and an HTTP server in
//! this process that answers there.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Notify};

use super::*;
use crate::live::contract::Conversation;
use crate::live::driver::{DriverKind, Launch};
use crate::proc_tree::test_support::HANG_GUARD;

/// Tells the re-executed test binary what to be; a run without it does nothing.
const CHILD: &str = "GD_TEST_OPENCODE_CHILD";
const SEEN: &str = "GD_TEST_OPENCODE_SEEN";
const PRINTS: &str = "GD_TEST_OPENCODE_PRINTS";
const SNIPPET: &str = "GD_TEST_OPENCODE_SNIPPET";

/// The child half: this binary, run again by `Rig`.
#[test]
#[ignore = "run by the other tests of this module"]
fn opencode_child() {
    use std::io::{Read as _, Write as _};
    let Ok(mode) = std::env::var(CHILD) else {
        return;
    };
    let arguments: Vec<String> = std::env::args().collect();
    let environment: HashMap<String, String> = std::env::vars().collect();
    let seen = json!({ "args": arguments, "env": environment }).to_string();
    let path = std::env::var(SEEN).unwrap();
    std::fs::write(format!("{path}.part"), seen).unwrap();
    std::fs::rename(format!("{path}.part"), path).unwrap();
    let password = std::env::var("OPENCODE_PASSWORD").unwrap();
    eprintln!("the password is {password}");
    if mode == "exits" {
        std::process::exit(3);
    }
    if let Ok(snippet) = std::env::var(SNIPPET) {
        #[cfg(windows)]
        let mut shell = {
            use std::os::windows::process::CommandExt;
            let mut shell = std::process::Command::new("cmd.exe");
            shell.raw_arg(format!("/d /s /c \"{snippet}\""));
            shell
        };
        #[cfg(unix)]
        let mut shell = {
            let mut shell = std::process::Command::new("sh");
            shell.arg("-c").arg(snippet);
            shell
        };
        assert!(shell.status().unwrap().success());
    }
    println!("\nstarting\n{}", std::env::var(PRINTS).unwrap());
    std::io::stdout().flush().unwrap();
    if mode == "dies" {
        std::process::exit(4);
    }
    let mut rest = Vec::new();
    std::io::stdin().read_to_end(&mut rest).unwrap();
    if mode == "stays" {
        std::thread::sleep(HANG_GUARD);
    }
    std::process::exit(0);
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Seen {
    pub(super) line: String,
    pub(super) body: Value,
    pub(super) auth: String,
}

#[derive(Clone)]
pub(super) enum Answer {
    Reply(u16, Value),
    /// Closes the connection without a word.
    Cut,
    /// Says nothing for as long as the test runs.
    Silent,
}

#[derive(Default)]
struct Script {
    seen: Vec<Seen>,
    /// Answers used up in order, by request line without the query.
    once: HashMap<String, Vec<Answer>>,
    always: HashMap<String, Answer>,
    unknown: Vec<String>,
    streams: Vec<mpsc::UnboundedSender<Vec<u8>>>,
    sessions: HashMap<String, Value>,
    inbox: HashMap<String, Vec<Value>>,
    servers: Vec<String>,
    /// The server is out of reach: every connection is dropped.
    down: bool,
    auto_load: bool,
}

pub(super) struct Fake {
    pub(super) address: String,
    script: Mutex<Script>,
    changed: Notify,
}

fn seg(line: &str) -> Vec<&str> {
    let path = line.split(' ').nth(1).unwrap_or_default();
    path.trim_start_matches("/api/").split('/').collect()
}

impl Fake {
    pub(super) async fn start() -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = Arc::new(Self {
            address: format!("http://{}", listener.local_addr().unwrap()),
            script: Mutex::new(Script {
                auto_load: true,
                ..Script::default()
            }),
            changed: Notify::new(),
        });
        let serving = Arc::downgrade(&fake);
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let Some(fake) = serving.upgrade() else {
                    return;
                };
                tokio::spawn(async move { fake.serve(socket).await });
            }
        });
        fake
    }

    fn script<R>(&self, change: impl FnOnce(&mut Script) -> R) -> R {
        let result = change(&mut self.script.lock().unwrap());
        self.changed.notify_waiters();
        result
    }

    async fn serve(self: Arc<Self>, mut socket: tokio::net::TcpStream) {
        let mut text = Vec::new();
        let head = loop {
            let mut chunk = [0; 4096];
            match socket.read(&mut chunk).await {
                Ok(read @ 1..) => text.extend_from_slice(&chunk[..read]),
                _ => return,
            }
            if let Some(end) = text.windows(4).position(|w| w == b"\r\n\r\n") {
                break end + 4;
            }
        };
        let header = String::from_utf8_lossy(&text[..head]).into_owned();
        let field = |name: &str| {
            let mut lines = header.lines().filter_map(|line| line.split_once(": "));
            let found = lines.find(|(key, _)| key.eq_ignore_ascii_case(name));
            found
                .map(|(_, value)| value.to_string())
                .unwrap_or_default()
        };
        let length: usize = field("content-length").parse().unwrap_or(0);
        while text.len() < head + length {
            let mut chunk = [0; 4096];
            match socket.read(&mut chunk).await {
                Ok(read @ 1..) => text.extend_from_slice(&chunk[..read]),
                _ => return,
            }
        }
        let line = header
            .lines()
            .next()
            .unwrap()
            .trim_end_matches(" HTTP/1.1")
            .to_string();
        let body: Value = serde_json::from_slice(&text[head..]).unwrap_or_default();
        if self.script(|script| script.down) {
            return;
        }
        let auth = field("authorization");
        self.script(|script| {
            script.seen.push(Seen {
                line: line.clone(),
                body: body.clone(),
                auth,
            });
        });
        if line == "GET /api/event" && !self.script(|script| script.always.contains_key(&line)) {
            let head = b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: {\"type\":\"server.connected\"}\n\n";
            let (sender, mut frames) = mpsc::unbounded_channel::<Vec<u8>>();
            if socket.write_all(head).await.is_err() {
                return;
            }
            self.script(|script| script.streams.push(sender));
            while let Some(frame) = frames.recv().await {
                if frame.is_empty() || socket.write_all(&frame).await.is_err() {
                    return;
                }
            }
            return;
        }
        let (status, reply) = match self.answer(&line, &body) {
            Answer::Reply(status, reply) => (status, reply),
            Answer::Cut => return,
            Answer::Silent => return std::future::pending().await,
        };
        let reply = if reply.is_null() {
            String::new()
        } else {
            reply.to_string()
        };
        let head = format!(
            "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nlocation: http://192.0.2.1/\r\nconnection: close\r\n\r\n",
            reply.len()
        );
        let _ = socket.write_all((head + &reply).as_bytes()).await;
    }

    fn answer(&self, line: &str, body: &Value) -> Answer {
        let bare = line.split('?').next().unwrap().to_string();
        let scripted = self.script(|script| {
            let once = script.once.get_mut(&bare).filter(|left| !left.is_empty());
            once.map(|left| left.remove(0))
                .or_else(|| script.always.get(&bare).cloned())
        });
        if let Some(answer) = scripted {
            return answer;
        }
        let ok = |data: Value| Answer::Reply(200, json!({ "data": data }));
        let done = Answer::Reply(204, Value::Null);
        let path = seg(&bare);
        let method = bare.split(' ').next().unwrap();
        let fixture = |name: &str| serde_json::from_str(&fixture(name)).unwrap();
        match (method, &path[..]) {
            ("GET", ["info"]) => Answer::Reply(200, json!({ "version": "2.6.6", "hostname": "h" })),
            ("GET", ["experimental", "migration", "v1"]) => {
                Answer::Reply(200, json!({ "status": "completed" }))
            }
            ("GET", ["location"]) => {
                if self.script(|script| script.auto_load) {
                    self.load();
                }
                Answer::Reply(200, json!({ "directory": FOLDER, "project": {} }))
            }
            ("GET", ["agent"]) => ok(fixture("agents.json")),
            ("GET", ["model"]) => ok(fixture("models.json")),
            ("GET", ["model", "default"]) => ok(json!({ "providerID": "fake", "id": "fake" })),
            ("GET", ["config"]) => Answer::Reply(200, json!([{ "type": "document", "info": {} }])),
            ("PUT", ["experimental", "mcp", name]) => {
                self.script(|script| script.servers.push(name.to_string()));
                done
            }
            ("GET", ["mcp"]) => ok(self.script(|script| {
                let connected =
                    |name: &String| json!({ "name": name, "status": { "status": "connected" } });
                script.servers.iter().map(connected).collect()
            })),
            ("POST", ["session"]) => {
                let mut session = body.clone();
                session["id"] = json!("ses_main");
                session["location"]["directory"] = json!(FOLDER);
                self.script(|s| s.sessions.insert("ses_main".into(), session.clone()));
                ok(session)
            }
            ("GET", ["session"]) => ok(json!([])),
            ("GET", ["session", "active"]) => ok(json!({})),
            ("GET", ["session", id]) => match self.script(|s| s.sessions.get(*id).cloned()) {
                Some(session) => ok(session),
                None => Answer::Reply(404, json!({ "_tag": "SessionNotFoundError" })),
            },
            ("PATCH", ["session", id]) => {
                self.script(|script| {
                    if let Some(session) = script.sessions.get_mut(*id) {
                        session["permissions"] = body["permissions"].clone();
                    }
                });
                done
            }
            ("POST", ["session", id, "move"]) => {
                self.script(|script| {
                    if let Some(session) = script.sessions.get_mut(*id) {
                        session["location"] = json!({ "directory": FOLDER });
                    }
                });
                done
            }
            ("POST", ["session", id, "prompt"]) => {
                let item = json!({ "id": body["id"], "type": "user" });
                self.script(|s| {
                    s.inbox
                        .entry(id.to_string())
                        .or_default()
                        .push(item.clone())
                });
                ok(item)
            }
            ("GET", ["session", id, "inbox"]) => ok(self
                .script(|s| s.inbox.get(*id).cloned().unwrap_or_default())
                .into()),
            ("DELETE", ["session", id, "inbox", item]) => {
                let found = self.script(|script| {
                    let inbox = script.inbox.entry(id.to_string()).or_default();
                    let before = inbox.len();
                    inbox.retain(|found| found["id"] != *item);
                    inbox.len() < before
                });
                if found {
                    done
                } else {
                    Answer::Reply(404, json!({ "_tag": "X" }))
                }
            }
            ("GET", ["session", _, "message"]) => {
                Answer::Reply(200, json!({ "data": [], "cursor": {} }))
            }
            ("GET", ["session", _, "permission" | "form"]) => ok(json!([])),
            ("POST", ["session", id, "interrupt"]) => {
                // As opencode does it: the answer first or the end first, never neither.
                self.event(
                    "session.execution.interrupted",
                    json!({ "sessionID": id, "reason": "user" }),
                );
                Answer::Reply(200, json!({ "interrupted": true }))
            }
            ("POST", ["session", _, "agent" | "model"])
            | ("POST", ["session", _, "permission" | "form", _, "reply"])
            | ("POST", ["session", _, "revert", "commit"])
            | ("DELETE", ["session", _, "revert"])
            | ("DELETE", ["session", _, "form", _])
            | ("DELETE", ["shell", _])
            | ("PUT", ["experimental", "session", _, "instructions", "entries", _]) => done,
            ("POST", ["session", _, "revert", "stage"]) => ok(json!({})),
            ("POST", ["session", _, "fork"]) => ok(json!({ "id": "ses_copy" })),
            _ => {
                self.script(|script| script.unknown.push(bare));
                Answer::Reply(500, Value::Null)
            }
        }
    }

    /// Says that the folder's settings are in.
    pub(super) fn load(&self) {
        let event = json!({
            "type": "plugin.updated", "data": {}, "location": { "directory": FOLDER },
        });
        self.send(&event);
    }

    pub(super) fn hold_loading(&self) {
        self.script(|script| script.auto_load = false);
    }

    pub(super) fn send(&self, event: &Value) {
        let frame = format!("data: {event}\n\n").into_bytes();
        self.raw(&frame);
    }

    pub(super) fn raw(&self, bytes: &[u8]) {
        self.script(|script| {
            if let Some(stream) = script.streams.last() {
                let _ = stream.send(bytes.to_vec());
            }
        });
    }

    pub(super) fn event(&self, name: &str, mut data: Value) {
        if data["sessionID"].is_null() {
            data["sessionID"] = json!("ses_main");
        }
        self.send(&json!({ "type": name, "data": data }));
    }

    /// The prompt, or a steer, leaves the inbox and is read.
    pub(super) fn deliver(&self, id: &str) {
        self.script(|script| {
            let inbox = script.inbox.entry("ses_main".into()).or_default();
            inbox.retain(|item| item["id"] != id);
        });
        self.event("session.inbox.delivered", json!({ "inboxID": id }));
    }

    pub(super) fn cut_stream(&self) {
        self.raw(b"");
    }

    pub(super) fn go_down(&self, down: bool) {
        self.script(|script| {
            script.down = down;
            if down {
                script.streams.clear();
            }
        });
    }

    pub(super) fn once(&self, line: &str, answer: Answer) {
        self.script(|script| {
            script.once.entry(line.into()).or_default().push(answer);
        });
    }

    pub(super) fn always(&self, line: &str, answer: Answer) {
        self.script(|script| script.always.insert(line.into(), answer));
    }

    pub(super) fn session(&self, id: &str, session: Value) {
        self.script(|script| script.sessions.insert(id.into(), session));
    }

    pub(super) fn stored(&self, id: &str) -> Value {
        self.script(|script| script.sessions[id].clone())
    }

    pub(super) fn put_in_inbox(&self, session: &str, item: Value) {
        self.script(|s| s.inbox.entry(session.into()).or_default().push(item));
    }

    pub(super) fn seen(&self) -> Vec<Seen> {
        // Without waking whoever waits for a request: `asked` itself reads this.
        self.script.lock().unwrap().seen.clone()
    }

    pub(super) fn lines(&self) -> Vec<String> {
        let seen = self.seen().into_iter();
        seen.map(|seen| seen.line.split('?').next().unwrap().to_string())
            .collect()
    }

    /// The bodies sent to `line`.
    pub(super) fn bodies(&self, line: &str) -> Vec<Value> {
        let seen = self.seen().into_iter();
        seen.filter(|seen| seen.line.split('?').next() == Some(line))
            .map(|seen| seen.body)
            .collect()
    }

    pub(super) fn count(&self, line: &str) -> usize {
        self.bodies(line).len()
    }

    /// Waits until `line` was asked for `times` times.
    pub(super) async fn asked(&self, line: &str, times: usize) {
        let asked = async {
            loop {
                let changed = self.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if self.count(line) >= times {
                    return;
                }
                changed.await;
            }
        };
        let within = tokio::time::timeout(HANG_GUARD, asked).await;
        assert!(within.is_ok(), "{line} x{times} in {:#?}", self.lines());
    }

    pub(super) fn assert_all_known(&self) {
        let unknown = self.script(|script| script.unknown.clone());
        assert!(unknown.is_empty(), "no answer for {unknown:?}");
    }
}

pub(super) struct Rig {
    pub(super) fake: Arc<Fake>,
    pub(super) request: OpenRequest,
    pub(super) version: Option<String>,
    pub(super) timing: Timing,
    folder: tempfile::TempDir,
}

/// Waits short enough that a test which needs one to run out stays quick.
fn quick() -> Timing {
    Timing {
        outage: Duration::from_secs(2),
        output_every: Duration::from_millis(20),
        recheck: Duration::from_millis(50),
        ..Timing::default()
    }
}

impl Rig {
    pub(super) async fn new() -> Self {
        let fake = Fake::start().await;
        let folder = tempfile::Builder::new()
            .prefix("gd-opencode-")
            .tempdir()
            .unwrap();
        let seen = folder.path().join("seen.json");
        let env = |name: &str, value: String| (name.to_string(), value);
        let launch = Launch {
            program: std::env::current_exe().unwrap(),
            args: [
                "--exact",
                "live::opencode::tests::rig::opencode_child",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
                "--",
            ]
            .map(String::from)
            .to_vec(),
            env: vec![
                env(CHILD, "serves".into()),
                env(SEEN, seen.to_string_lossy().into_owned()),
                env(PRINTS, json!({ "url": fake.address }).to_string()),
            ],
            cwd: folder.path().to_path_buf(),
            container: None,
        };
        let request = OpenRequest {
            driver: DriverKind::Opencode,
            agent: Agent::Opencode,
            launch,
            conversation: Conversation {
                id: "c".into(),
                native_id: None,
                cwd: String::new(),
                last_turn_id: None,
            },
            settings: TurnSettings {
                model: String::new(),
                effort: String::new(),
                access: Access::Edit,
                permission: Permission::AskAll,
                cwd: folder.path().to_path_buf(),
                mcp: Vec::new(),
                kept: Default::default(),
            },
            instructions: "Work well.".into(),
            app: None,
        };
        Self {
            fake,
            request,
            version: Some("opencode 2.6.6".into()),
            timing: quick(),
            folder,
        }
    }

    pub(super) fn set_env(&mut self, name: &str, value: &str) {
        self.request.launch.env.push((name.into(), value.into()));
    }

    pub(super) fn child(&mut self, mode: &str) {
        self.set_env(CHILD, mode);
    }

    pub(super) fn prints(&mut self, line: &str) {
        self.set_env(PRINTS, line);
    }

    pub(super) fn starts(&mut self, snippet: &str) {
        self.set_env(SNIPPET, snippet);
    }

    /// What the child was started with, if it was.
    pub(super) fn started(&self) -> Option<Value> {
        let text = std::fs::read_to_string(self.folder.path().join("seen.json")).ok()?;
        serde_json::from_str(&text).ok()
    }

    pub(super) fn path(&self) -> &std::path::Path {
        self.folder.path()
    }

    fn copy_of_request(&self) -> OpenRequest {
        let request = &self.request;
        OpenRequest {
            driver: request.driver,
            agent: request.agent,
            launch: request.launch.clone(),
            conversation: request.conversation.clone(),
            settings: request.settings.clone(),
            instructions: request.instructions.clone(),
            app: None,
        }
    }

    pub(super) async fn try_open(&self) -> AppResult<(Opened, Capabilities)> {
        let (sink, events) = DriverSink::channel();
        let version = self.version.as_deref();
        let request = self.copy_of_request();
        let open = Opencode::open_with(version, request, sink, self.timing, "gd-");
        let (driver, capabilities) = tokio::time::timeout(HANG_GUARD, open).await.unwrap()?;
        Ok((Opened { driver, events }, capabilities))
    }

    pub(super) async fn open(&self) -> Opened {
        let (opened, capabilities) = self.try_open().await.unwrap();
        assert!(capabilities.live);
        opened
    }

    pub(super) fn input(&self, text: &str) -> TurnInput {
        TurnInput {
            turn_id: "t".into(),
            text: text.into(),
            attachments: Vec::new(),
            held_files: Vec::new(),
            settings: self.request.settings.clone(),
            instructions: None,
            when_flagged: Default::default(),
        }
    }

    /// Opens, starts a turn and lets opencode read its prompt. Returns the prompt's id.
    pub(super) async fn working(&self) -> (Opened, String) {
        let mut opened = self.open().await;
        opened.driver.start_turn(self.input("hello")).await.unwrap();
        let prompt = self.fake.bodies(PROMPT)[0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        self.fake.event("session.execution.started", json!({}));
        self.fake.deliver(&prompt);
        (opened, prompt)
    }
}

pub(super) const PROMPT: &str = "POST /api/session/ses_main/prompt";

pub(super) struct Opened {
    pub(super) driver: Opencode,
    pub(super) events: tokio::sync::mpsc::Receiver<DriverEvent>,
}

impl Opened {
    pub(super) async fn next(&mut self) -> Value {
        let event = tokio::time::timeout(HANG_GUARD, self.events.recv()).await;
        shown(&event.expect("an event in time").expect("an event"))
    }

    /// Every event up to the first of `kind`.
    pub(super) async fn until(&mut self, kind: &str) -> Vec<Value> {
        let mut events = Vec::new();
        loop {
            events.push(self.next().await);
            if events.last().unwrap()["kind"] == kind {
                return events;
            }
        }
    }

    /// What has arrived so far.
    pub(super) fn so_far(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            events.push(shown(&event));
        }
        events
    }
}
