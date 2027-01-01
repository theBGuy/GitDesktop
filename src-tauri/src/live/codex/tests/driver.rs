//! The driver against a scripted app-server, in memory but for the last test.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::super::transport::{CallError, Client, Incoming, Means};
use super::super::{is_gone, landed, Codex};
use super::*;
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::live::contract::{Agent, Capabilities, Conversation, Reply, Request};
use crate::live::driver::{Applied, DriverKind, DriverSink, Launch, OpenRequest, TurnInput};
use crate::live::places::{guarded_and_there, Kept};
use crate::live::process::ExitInfo;
use crate::proc_tree::test_support::HANG_GUARD;

/// What a scripted app-server prints, and how its end is told.
struct Script {
    lines: mpsc::UnboundedReceiver<String>,
    at_once: Arc<Mutex<Option<bool>>>,
}

impl Incoming for Script {
    async fn next(&mut self) -> Option<String> {
        self.lines.recv().await
    }

    async fn exit(self, at_once: bool) -> ExitInfo {
        *self.at_once.lock().unwrap() = Some(at_once);
        ExitInfo {
            code: Some(3),
            stderr_tail: format!("sh-hush {} the end hush-hush", "x".repeat(2000)),
        }
    }
}

struct Server {
    /// Prints a line as the app-server; dropping it ends the process.
    lines: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    sent: Arc<Mutex<Vec<Value>>>,
    events: mpsc::Receiver<DriverEvent>,
    /// Whether its end gave it no time, once it was ended.
    at_once: Arc<Mutex<Option<bool>>>,
}

impl Server {
    fn print(&self, line: &str) {
        let lines = self.lines.lock().unwrap();
        lines.as_ref().unwrap().send(line.into()).unwrap();
    }

    fn say(&self, method: &str, params: Value) {
        self.print(&json!({ "method": method, "params": params }).to_string());
    }

    fn end(&self) {
        self.lines.lock().unwrap().take();
    }

    /// The params of every request for `method` so far.
    fn asked(&self, method: &str) -> Vec<Value> {
        let sent = self.sent.lock().unwrap();
        let asked = sent.iter().filter(|message| message["method"] == method);
        asked.map(|message| message["params"].clone()).collect()
    }

    fn methods(&self) -> Vec<String> {
        let sent = self.sent.lock().unwrap();
        let methods = sent.iter().filter_map(|message| message["method"].as_str());
        methods.map(str::to_string).collect()
    }

    async fn next(&mut self) -> Option<Value> {
        let event = tokio::time::timeout(HANG_GUARD, self.events.recv()).await;
        event
            .expect("an event or the end")
            .map(|event| wire(&event))
    }

    /// Reads on until an event of `kind`, and returns it with what came before.
    async fn until(&mut self, kind: &str) -> Vec<Value> {
        let mut seen = Vec::new();
        loop {
            let event = self.next().await.expect("the events end too early");
            let found = event["kind"] == kind;
            seen.push(event);
            if found {
                return seen;
            }
        }
    }

    /// Everything reported so far, once every line printed so far has been read.
    async fn so_far(&mut self) -> Vec<Value> {
        // Its own words each time: Codex's warnings are passed on once.
        let mark = uuid::Uuid::new_v4().to_string();
        self.say("warning", json!({ "message": mark }));
        let mut seen = Vec::new();
        loop {
            let event = self.next().await.expect("the events end too early");
            if event["text"] == format!("Codex warns: {mark}") {
                return seen;
            }
            seen.push(event);
        }
    }
}

fn result(message: &Value, result: Value) -> Vec<Value> {
    vec![json!({ "id": message["id"], "result": result })]
}

fn refused(message: &Value, text: &str) -> Vec<Value> {
    vec![json!({ "id": message["id"], "error": { "code": -32600, "message": text } })]
}

/// A thread of one conversation that answers everything.
fn usual(message: &Value, turns: usize) -> Vec<Value> {
    let params = &message["params"];
    match message["method"].as_str().unwrap_or_default() {
        "initialize" => result(
            message,
            json!({ "userAgent": "gitdesktop/0.177.4 (Windows)", "codexHome": "/no/codex" }),
        ),
        "config/read" => result(
            message,
            json!({ "config": {
                "model": "user-model", "model_reasoning_effort": "medium",
                "mcp_servers": { "posts": { "url": "hush" } },
            }, "layers": [] }),
        ),
        "thread/start" => result(
            message,
            json!({
                "thread": { "id": "thread-1", "historyMode": "paginated" }, "model": "a-model",
                "approvalsReviewer": params["approvalsReviewer"],
                "approvalPolicy": params["approvalPolicy"],
            }),
        ),
        "thread/resume" => result(
            message,
            json!({
                "thread": { "id": params["threadId"], "historyMode": "paginated" },
                "approvalsReviewer": params["approvalsReviewer"],
                "approvalPolicy": params["approvalPolicy"],
            }),
        ),
        "thread/fork" => result(message, json!({ "thread": { "id": "fork-1" } })),
        "turn/start" => {
            let turn = json!({ "id": format!("turn-{turns}"), "status": "inProgress" });
            let mut messages = result(message, json!({ "turn": turn }));
            messages.push(json!({ "method": "turn/started", "params": {
                "threadId": params["threadId"], "turn": turn,
            } }));
            messages
        }
        _ if message.get("id").is_some() && message.get("method").is_some() => {
            result(message, json!({}))
        }
        _ => Vec::new(),
    }
}

/// An app-server that answers as `usual`, except where `answer` has something to say.
fn scripted(
    mut answer: impl FnMut(&Value) -> Option<Vec<Value>> + Send + 'static,
) -> (Script, mpsc::UnboundedSender<String>, Server, DriverSink) {
    let (lines, script) = mpsc::unbounded_channel();
    let (out, mut requests) = mpsc::unbounded_channel::<String>();
    let (sink, events) = DriverSink::channel();
    let server = Server {
        lines: Arc::new(Mutex::new(Some(lines))),
        sent: Arc::default(),
        events,
        at_once: Arc::default(),
    };
    let script = Script {
        lines: script,
        at_once: server.at_once.clone(),
    };
    let (lines, sent) = (server.lines.clone(), server.sent.clone());
    tokio::spawn(async move {
        let mut turns = 0;
        while let Some(line) = requests.recv().await {
            let message: Value = serde_json::from_str(&line).unwrap();
            turns += usize::from(message["method"] == "turn/start");
            let replies = answer(&message).unwrap_or_else(|| usual(&message, turns));
            // Before its replies, so whoever sees one finds the request here.
            sent.lock().unwrap().push(message);
            let lines = lines.lock().unwrap();
            for reply in replies {
                if let Some(lines) = lines.as_ref() {
                    let _ = lines.send(reply.to_string());
                }
            }
        }
    });
    (script, out, server, sink)
}

fn open_request(settings: TurnSettings) -> OpenRequest {
    OpenRequest {
        driver: DriverKind::Codex,
        agent: Agent::Codex,
        launch: Launch {
            program: "codex".into(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: PathBuf::from("/work/app"),
            container: None,
        },
        conversation: Conversation {
            id: "c".into(),
            native_id: None,
            cwd: String::new(),
            last_turn_id: None,
        },
        settings,
        instructions: "Be brief.".into(),
        app: None,
    }
}

fn editing() -> TurnSettings {
    turn_settings(Access::Edit, Permission::EditFreely)
}

async fn try_open(
    request: OpenRequest,
    answer: impl FnMut(&Value) -> Option<Vec<Value>> + Send + 'static,
) -> (AppResult<(Codex, Capabilities)>, Server) {
    let (script, out, server, sink) = scripted(answer);
    let opened = Codex::connect(request, sink, script, out, None);
    let opened = tokio::time::timeout(HANG_GUARD, opened).await;
    (opened.expect("open returns"), server)
}

async fn open(
    settings: TurnSettings,
    answer: impl FnMut(&Value) -> Option<Vec<Value>> + Send + 'static,
) -> (Codex, Server) {
    let (opened, server) = try_open(open_request(settings), answer).await;
    let (codex, capabilities) = opened.unwrap();
    assert!(capabilities.live);
    (codex, server)
}

fn prompt(settings: TurnSettings) -> TurnInput {
    TurnInput {
        turn_id: "gd-turn".into(),
        text: "Do it".into(),
        attachments: Vec::new(),
        held_files: Vec::new(),
        settings,
        instructions: None,
        when_flagged: Default::default(),
    }
}

fn text_part(text: &str) -> Value {
    json!({ "type": "text", "text": text, "text_elements": [] })
}

// ----------------------------------------------------------------- opening

#[tokio::test]
async fn a_new_conversation() {
    let mut settings = editing();
    settings.model = "gpt".into();
    let (mut codex, mut server) = open(settings.clone(), |_| None).await;
    codex.start_turn(prompt(settings)).await.unwrap();
    assert_eq!(
        server.methods(),
        [
            "initialize",
            "initialized",
            "config/read",
            "thread/start",
            "account/rateLimits/read",
            "turn/start"
        ]
    );
    let hello = &server.asked("initialize")[0];
    assert_eq!(hello["clientInfo"]["name"], "gitdesktop");
    assert_eq!(hello["capabilities"]["experimentalApi"], true);
    let mut config = json!({
        "features.apps": false, "features.plugins": false, "web_search": "cached",
        "mcp_servers": { "posts": { "enabled": false } },
    });
    if cfg!(windows) {
        config["windows"] = json!({ "sandbox": "unelevated" });
    }
    assert_eq!(
        server.asked("thread/start"),
        [json!({
            "cwd": "/work/app", "sandbox": "read-only", "approvalPolicy": "on-request",
            "approvalsReviewer": "user", "config": config, "model": "gpt",
            "historyMode": "paginated",
        })]
    );
    // Only a turn makes it a thread Codex can resume.
    assert_eq!(
        server.until("nativeId").await,
        [
            json!({ "kind": "nativeTurn", "nativeId": "turn-1" }),
            json!({ "kind": "nativeId", "id": "thread-1", "replaces": false }),
        ]
    );
}

fn resuming(settings: TurnSettings) -> OpenRequest {
    let mut request = open_request(settings);
    request.conversation.native_id = Some("old-1".into());
    request
}

#[tokio::test]
async fn an_earlier_conversation_goes_on() {
    let (opened, mut server) = try_open(resuming(editing()), |_| None).await;
    let (mut codex, _) = opened.unwrap();
    let resume = server.asked("thread/resume").remove(0);
    assert_eq!(resume["threadId"], "old-1");
    assert_eq!(resume["excludeTurns"], true);
    assert_eq!(resume["sandbox"], "read-only");
    assert_eq!(resume["approvalsReviewer"], "user");
    assert_eq!(resume["config"]["mcp_servers"]["posts"]["enabled"], false);
    codex.start_turn(prompt(editing())).await.unwrap();
    // Codex has both already.
    assert_eq!(
        server.asked("turn/start")[0]["input"],
        json!([text_part("Do it")])
    );
    let events = server.so_far().await;
    assert_eq!(
        events,
        [json!({ "kind": "nativeTurn", "nativeId": "turn-1" })]
    );
}

#[tokio::test]
async fn a_conversation_codex_lost_starts_again() {
    for text in [
        "no rollout found for thread id old-1",
        "invalid session id: x",
    ] {
        let gone = move |message: &Value| {
            (message["method"] == "thread/resume").then(|| refused(message, text))
        };
        let (opened, mut server) = try_open(resuming(editing()), gone).await;
        let (mut codex, _) = opened.unwrap();
        let events = server.so_far().await;
        assert_eq!(
            events,
            [
                json!({ "kind": "fresh", "reason": "GitDesktop could not continue the earlier Codex conversation, so this turn started a new one. The agent does not remember the earlier turns." }),
                json!({ "kind": "nativeId", "id": "thread-1", "replaces": true }),
            ]
        );
        codex.start_turn(prompt(editing())).await.unwrap();
        let input = &server.asked("turn/start")[0]["input"];
        assert_eq!(*input, json!([text_part("Be brief."), text_part("Do it")]));
    }
    assert!(!is_gone("server overloaded"));
}

#[tokio::test]
async fn a_resume_that_fails_otherwise_keeps_the_conversation() {
    let busy = |message: &Value| {
        (message["method"] == "thread/resume").then(|| refused(message, "not signed in"))
    };
    let (opened, mut server) = try_open(resuming(editing()), busy).await;
    let error = opened.err().unwrap().to_string();
    assert!(
        error.ends_with("Codex couldn't continue the conversation: not signed in"),
        "{error}"
    );
    assert!(server.asked("thread/start").is_empty());
    assert_eq!(
        server.next().await,
        None,
        "nothing is reported, and no exit"
    );
}

#[tokio::test]
async fn an_older_codex_is_left_to_the_one_shot_driver() {
    let agent = |user_agent: &'static str| {
        move |message: &Value| {
            let hello = message["method"] == "initialize";
            hello.then(|| result(message, json!({ "userAgent": user_agent })))
        }
    };
    let too_old = "Codex 0.177.3 is too old for live sessions.";
    let unknown = "Codex is too old for live sessions.";
    for (user_agent, note) in [
        ("gitdesktop/0.177.3 (Linux)", Some(too_old)),
        ("gitdesktop (Linux)", Some(unknown)),
        ("gitdesktop/0.177.4 (Linux)", None),
        ("gitdesktop/0.178.0-alpha.1 (Linux)", None),
        ("gitdesktop/1.0.0 (Linux)", None),
    ] {
        let (opened, server) = try_open(open_request(editing()), agent(user_agent)).await;
        let (codex, capabilities) = opened.unwrap();
        assert_eq!(capabilities.live, note.is_none(), "{user_agent}");
        if let Some(note) = note {
            is_not_live(codex, &capabilities, server, note).await;
        }
    }

    let refuses = |message: &Value| Some(refused(message, "unknown method"));
    let (opened, server) = try_open(open_request(editing()), refuses).await;
    let (codex, capabilities) = opened.unwrap();
    is_not_live(codex, &capabilities, server, unknown).await;

    // One that ends before it answers, with something to say first.
    let (script, out, server, sink) = scripted(|_| Some(Vec::new()));
    server.say("warning", json!({ "message": "what is app-server?" }));
    server.end();
    let opened = Codex::connect(open_request(editing()), sink, script, out, None).await;
    let (codex, capabilities) = opened.unwrap();
    is_not_live(codex, &capabilities, server, unknown).await;
}

/// It reports nothing at all, says why once, and refuses everything.
async fn is_not_live(
    mut codex: Codex,
    capabilities: &Capabilities,
    mut server: Server,
    note: &str,
) {
    assert!(!capabilities.live);
    assert_eq!(capabilities.notes.len(), 1);
    let text = &capabilities.notes[0].text;
    assert!(text.starts_with(note), "{text}");
    assert_eq!(server.next().await, None);
    assert!(codex.start_turn(prompt(editing())).await.is_err());
    assert!(codex.steer("s", "x", &[]).await.is_err());
    assert!(codex.interrupt().await.is_err());
    assert!(codex.stop_item("i").await.is_err());
    assert!(codex.reply(&Request::Unknown, &Reply::Skip).await.is_err());
    assert!(codex.configure(&editing()).await.is_err());
    assert!(codex.fork(None).await.is_err());
    assert!(codex.rewind(None).await.is_err());
    codex.close().await;
}

#[tokio::test]
async fn a_container_and_a_refused_permission_start_nothing() {
    let (sink, _events) = DriverSink::channel();
    let mut request = open_request(editing());
    request.launch.container = Some("box".into());
    let (_, capabilities) = Codex::open(request, sink.clone()).await.unwrap();
    assert!(!capabilities.live);

    let request = open_request(turn_settings(Access::Edit, Permission::Unknown));
    let error = Codex::open(request, sink).await.err().unwrap();
    assert!(matches!(
        error,
        AppError::AgentSession {
            code: AgentSessionRefusal::PermissionNotOffered,
            ..
        }
    ));
}

#[tokio::test]
async fn a_program_or_folder_that_isnt_there_is_said() {
    let home = tempfile::tempdir().unwrap();
    let (sink, _events) = DriverSink::channel();
    let mut request = open_request(editing());
    request.launch.program = home.path().join("gd-no-codex");
    request.launch.cwd = home.path().to_path_buf();
    let error = Codex::open(request, sink.clone()).await.err().unwrap();
    assert!(
        error.to_string().ends_with("Codex CLI not found."),
        "{error}"
    );

    let mut request = open_request(editing());
    request.launch.cwd = home.path().join("gone");
    let error = Codex::open(request, sink).await.err().unwrap();
    assert!(matches!(
        error,
        AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            ..
        }
    ));
}

/// The user's own servers can't be switched off by name without it.
#[tokio::test]
async fn no_thread_opens_without_the_users_config() {
    let broken = |message: &Value| {
        (message["method"] == "config/read").then(|| refused(message, "bad toml"))
    };
    let (opened, server) = try_open(open_request(editing()), broken).await;
    assert!(opened.is_err());
    assert!(server.asked("thread/start").is_empty());
}

// ----------------------------------------------------------------- turns

/// Codex's own workspace rules know its files and git's, and no other agent's.
#[tokio::test]
async fn a_turn_that_edits_freely_keeps_the_guarded_places() {
    let folder = tempfile::tempdir().unwrap();
    let there = [".husky", ".github/hooks", ".codex"];
    for name in there {
        std::fs::create_dir_all(folder.path().join(name)).unwrap();
    }
    std::fs::write(folder.path().join("opencode.json"), "{}").unwrap();
    let there = guarded_and_there(folder.path()).await;
    let with = |access, permission| TurnSettings {
        cwd: folder.path().into(),
        kept: there.clone(),
        ..turn_settings(access, permission)
    };
    let freely = with(Access::Edit, Permission::EditFreely);
    let (mut codex, mut server) = open(freely.clone(), |_| None).await;
    // Only what is there: Codex would make a folder of any other name.
    let profile = json!({ "gitdesktop": {
        "extends": ":workspace",
        "filesystem": { ":workspace_roots": {
            ".": "write", ".husky": "read", ".github/hooks": "read", "opencode.json": "read",
        } },
    } });
    assert_eq!(
        server.asked("thread/start")[0]["config"]["permissions"],
        profile
    );
    let turn = async |codex: &mut Codex, server: &mut Server, settings: &TurnSettings| {
        codex.start_turn(prompt(settings.clone())).await.unwrap();
        server.until("nativeTurn").await;
        let mut asked = server.asked("turn/start");
        let id = format!("turn-{}", asked.len());
        server.say("turn/completed", ended(&id, "completed"));
        server.until("turnDone").await;
        let started = asked.pop().unwrap();
        (
            started["permissions"].clone(),
            started["sandboxPolicy"]["type"].clone(),
        )
    };
    let kept = (json!("gitdesktop"), Value::Null);
    let workspace = (Value::Null, json!("workspaceWrite"));
    for _ in 0..2 {
        assert_eq!(turn(&mut codex, &mut server, &freely).await, kept);
    }
    let ask = with(Access::Edit, Permission::AskAll);
    let (mut asking, mut other) = open(ask.clone(), |_| None).await;
    assert_eq!(turn(&mut asking, &mut other, &ask).await, workspace);
    std::fs::remove_dir(folder.path().join(".husky")).unwrap();
    // Gone since the look: named, it would come back as a folder.
    assert_eq!(turn(&mut codex, &mut server, &freely).await, workspace);
    // The next turn's own look finds that out, and the others stay kept on a new connection.
    let mut fewer = with(Access::Edit, Permission::EditFreely);
    fewer.kept = guarded_and_there(folder.path()).await;
    assert_eq!(codex.configure(&fewer).await.unwrap(), Applied::Reopen);
    // It only matters to a turn that has the profile. A look that failed says nothing, but the
    // place is gone all the same.
    let mut looser = fewer.clone();
    looser.permission = Permission::Full;
    assert_eq!(codex.configure(&looser).await.unwrap(), Applied::NextTurn);
    let mut unsure = fewer.clone();
    unsure.kept = Kept {
        names: Vec::new(),
        is_unsure: true,
        is_unseen: true,
    };
    assert_eq!(codex.configure(&unsure).await.unwrap(), Applied::Reopen);
    std::fs::create_dir(folder.path().join(".husky")).unwrap();
    assert_eq!(codex.configure(&unsure).await.unwrap(), Applied::NextTurn);
    // What Codex keeps by itself is no difference.
    std::fs::create_dir(folder.path().join(".agents")).unwrap();
    let mut same = freely.clone();
    same.kept = guarded_and_there(folder.path()).await;
    assert_ne!(same.kept, freely.kept);
    assert_eq!(codex.configure(&same).await.unwrap(), Applied::NextTurn);
    // The thread still names the profile, and this turn has none.
    let full = with(Access::Edit, Permission::Full);
    let open_to_all = (Value::Null, json!("dangerFullAccess"));
    assert_eq!(turn(&mut codex, &mut server, &full).await, open_to_all);

    let plan = with(Access::Plan, Permission::EditFreely);
    let (_codex, server) = open(plan, |_| None).await;
    let config = &server.asked("thread/start")[0]["config"];
    assert_eq!(
        config["permissions"],
        Value::Null,
        "it writes nothing at all"
    );
    assert_eq!(config.get("default_permissions"), None);
}

/// Codex refuses every turn of a thread whose config has profiles and no default.
#[tokio::test]
async fn every_thread_that_names_the_profile_names_a_default_too() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::create_dir(folder.path().join(".husky")).unwrap();
    let bare = tempfile::tempdir().unwrap();
    for permission in [Permission::EditFreely, Permission::Auto] {
        for (at, default) in [(&folder, json!(":read-only")), (&bare, Value::Null)] {
            let settings = TurnSettings {
                cwd: at.path().into(),
                kept: guarded_and_there(at.path()).await,
                ..turn_settings(Access::Edit, permission)
            };
            let (mut codex, server) = open(settings.clone(), |_| None).await;
            codex.fork(None).await.unwrap();
            codex.start_turn(prompt(settings.clone())).await.unwrap();
            let turn = server.asked("turn/start").remove(0);
            let sandbox = turn.get("sandboxPolicy").is_some();
            assert_eq!(turn["permissions"].is_null(), default.is_null());
            assert_eq!(sandbox, default.is_null(), "never both");
            let (opened, resumed) = try_open(resuming(settings), |_| None).await;
            opened.unwrap();
            for (server, method) in [
                (&server, "thread/start"),
                (&server, "thread/fork"),
                (&resumed, "thread/resume"),
            ] {
                let config = &server.asked(method)[0]["config"];
                assert_eq!(config["default_permissions"], default, "{method}");
                assert_eq!(
                    config["permissions"].is_null(),
                    default.is_null(),
                    "{method}"
                );
            }
        }
    }
}

// ----------------------------------------------------------------- who answers

fn at(permission: Permission) -> TurnSettings {
    turn_settings(Access::Edit, permission)
}

const NO_REVIEWER: &str = "Codex didn't put its own reviewer in charge, so this session can't run at “Auto”. Pick another permission.";
const REVIEWER_ANSWERS: &str = "Codex's settings on this computer let its reviewer answer for you, so GitDesktop can't hold to this permission. Pick another one.";
const READS_ONLY: &str = "Codex's settings on this computer change what a session that only reads may do, so Codex can't run it here.";
const OTHER_POLICY: &str = "Codex's settings on this computer don't allow this permission, so GitDesktop can't hold to it. Pick another one.";

fn is_not_offered(error: AppError, sentence: &str) {
    let AppError::AgentSession { code, message } = error else {
        panic!("{error}");
    };
    assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
    assert_eq!(message, sentence);
}

/// Auto is what Accept edits sends, with Codex's reviewer in the user's place.
#[tokio::test]
async fn at_auto_only_who_answers_differs() {
    let mut sent = Vec::new();
    for permission in [Permission::EditFreely, Permission::Auto] {
        let (mut codex, server) = open(at(permission), |_| None).await;
        codex.start_turn(prompt(at(permission))).await.unwrap();
        codex.fork(None).await.unwrap();
        let (opened, resumed) = try_open(resuming(at(permission)), |_| None).await;
        opened.unwrap();
        sent.push([
            server.asked("thread/start").remove(0),
            resumed.asked("thread/resume").remove(0),
            server.asked("turn/start").remove(0),
            server.asked("thread/fork").remove(0),
        ]);
    }
    let [freely, auto] = &sent[..] else {
        panic!("two levels");
    };
    for (freely, auto) in freely.iter().zip(auto).take(3) {
        assert_eq!(freely["approvalsReviewer"], "user");
        let mut expected = freely.clone();
        expected["approvalsReviewer"] = json!("auto_review");
        assert_eq!(*auto, expected);
        assert_eq!(auto["approvalPolicy"], "on-request");
    }
    // A copy runs nothing, so nobody is asked in it.
    assert_eq!(auto[3], freely[3]);
    assert_eq!(auto[3]["approvalPolicy"], "never");
    assert_eq!(auto[3]["approvalsReviewer"], "user");
}

#[tokio::test]
async fn a_thread_opened_under_another_reviewer_fails_the_open() {
    let named = |name: Value| {
        move |message: &Value| {
            let id = match message["method"].as_str() {
                Some("thread/start") => "thread-1",
                Some("thread/resume") => "old-1",
                _ => return None,
            };
            let mut reply = json!({ "thread": { "id": id, "historyMode": "paginated" } });
            if !name.is_null() {
                reply["approvalsReviewer"] = name.clone();
            }
            Some(result(message, reply))
        }
    };
    for (permission, name, sentence) in [
        (Permission::Auto, json!("auto_review"), None),
        (Permission::Auto, json!("user"), Some(NO_REVIEWER)),
        (Permission::Auto, Value::Null, Some(NO_REVIEWER)),
        (
            Permission::AskAll,
            json!("auto_review"),
            Some(REVIEWER_ANSWERS),
        ),
        (
            Permission::EditFreely,
            json!("auto_review"),
            Some(REVIEWER_ANSWERS),
        ),
        (Permission::EditFreely, Value::Null, None),
        (Permission::Full, json!("auto_review"), None),
    ] {
        for request in [open_request(at(permission)), resuming(at(permission))] {
            let (opened, mut server) = try_open(request, named(name.clone())).await;
            assert_eq!(opened.is_err(), sentence.is_some(), "{permission:?} {name}");
            if let (Err(error), Some(sentence)) = (opened, sentence) {
                is_not_offered(error, sentence);
                assert_eq!(server.next().await, None, "and no exit");
            }
        }
    }
}

#[tokio::test]
async fn a_thread_opened_with_another_approval_policy_fails_the_open() {
    let answer = |message: &Value| {
        let opens = message["method"] == "thread/start" || message["method"] == "thread/resume";
        let mut lines = usual(message, 0);
        opens.then(|| {
            lines[0]["result"]["approvalPolicy"] = json!("on-request");
            lines
        })
    };
    let reads = |access| turn_settings(access, Permission::AskAll);
    for (settings, sentence) in [
        (at(Permission::AskAll), OTHER_POLICY),
        (reads(Access::Plan), READS_ONLY),
        (reads(Access::Research), READS_ONLY),
    ] {
        for request in [open_request(settings.clone()), resuming(settings)] {
            let (opened, mut server) = try_open(request, answer).await;
            is_not_offered(opened.err().unwrap(), sentence);
            assert_eq!(server.next().await, None, "and no exit");
        }
    }
}

/// The close after it goes by what the connection knows.
#[tokio::test]
async fn a_thread_opened_under_another_reviewer_is_marked_for_the_close() {
    let auto = at(Permission::Auto);
    for resumes in [false, true] {
        let mut opens = 0;
        let second_is_wrong = move |message: &Value| {
            let method = message["method"].as_str().unwrap_or_default();
            opens += usize::from(matches!(method, "thread/start" | "thread/resume"));
            let wrong = opens == 2 && method.starts_with("thread/");
            let thread = json!({ "id": "thread-1", "historyMode": "paginated" });
            let reply = json!({ "thread": thread, "approvalsReviewer": "user" });
            wrong.then(|| result(message, reply))
        };
        let (mut codex, _server) = open(auto.clone(), second_is_wrong).await;
        let live = codex.0.as_mut().unwrap();
        assert_eq!(live.client.contradiction(), None);
        let error = match resumes {
            true => live.resume("thread-1", &auto).await.err(),
            false => live.new_thread(&auto).await.err(),
        };
        is_not_offered(error.unwrap(), NO_REVIEWER);
        assert!(live.client.contradiction().is_some(), "resumes: {resumes}");
    }
}

/// The settings of `thread` as Codex reports them, with a policy that is right at every level.
fn reviewed_by(thread: &str, reviewer: &str) -> Value {
    json!({ "threadId": thread, "threadSettings": {
        "approvalPolicy": "untrusted", "approvalsReviewer": reviewer,
    } })
}

/// The same for our thread, with the right reviewer and another policy.
fn asking_by(permission: Permission, approval: &str) -> Value {
    let mut settings = reviewed_by("thread-1", codex_reviewer(permission));
    settings["threadSettings"]["approvalPolicy"] = json!(approval);
    settings
}

const SETTINGS: &str = "thread/settings/updated";

#[tokio::test]
async fn another_policy_ends_the_running_turn_and_then_the_connection() {
    let review = ours(json!({
        "reviewId": "r", "review": { "status": "inProgress" },
        "action": { "type": "command", "command": "npm i" },
    }));
    let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
    for (permission, method, params, sentence, before) in [
        (
            Permission::Auto,
            SETTINGS,
            reviewed_by("thread-1", "user"),
            NO_REVIEWER,
            0,
        ),
        (
            Permission::Auto,
            SETTINGS,
            reviewed_by("child-1", "user"),
            NO_REVIEWER,
            0,
        ),
        (
            Permission::AskAll,
            SETTINGS,
            reviewed_by("thread-1", "auto_review"),
            REVIEWER_ANSWERS,
            0,
        ),
        (
            Permission::EditFreely,
            SETTINGS,
            reviewed_by("child-1", "auto_review"),
            REVIEWER_ANSWERS,
            0,
        ),
        (
            Permission::AskAll,
            SETTINGS,
            asking_by(Permission::AskAll, "on-request"),
            OTHER_POLICY,
            0,
        ),
        (
            Permission::Auto,
            SETTINGS,
            asking_by(Permission::Auto, "never"),
            OTHER_POLICY,
            0,
        ),
        (
            Permission::AskAll,
            "item/autoApprovalReview/started",
            review.clone(),
            REVIEWER_ANSWERS,
            1,
        ),
        (
            Permission::EditFreely,
            "item/autoApprovalReview/completed",
            review,
            REVIEWER_ANSWERS,
            1,
        ),
    ] {
        let (mut codex, mut server) = open(at(permission), |_| None).await;
        codex.start_turn(prompt(at(permission))).await.unwrap();
        server.say("thread/started", json!({ "thread": child }));
        server.so_far().await;
        // What agrees, or is about a thread of nobody's, ends nothing.
        let right = codex_reviewer(permission);
        for (thread, reviewer) in [("thread-1", right), ("child-1", right), ("stranger", "who")] {
            server.say(SETTINGS, reviewed_by(thread, reviewer));
        }
        assert_eq!(server.so_far().await, NOTHING);

        server.say(method, params);
        // It would tell of a turn that runs on.
        server.say(
            "item/started",
            ours(json!({ "item": {
            "type": "commandExecution", "id": "later", "command": "x", "status": "inProgress",
        } })),
        );
        let seen = server.until("exited").await;
        let kinds: Vec<&str> = seen.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        let mut expected = vec!["item"; before];
        expected.extend(["turnDone", "exited"]);
        assert_eq!(kinds, expected, "{permission:?} {method}");
        assert_eq!(seen[before]["outcome"], "failed");
        assert_eq!(seen[before]["error"], sentence);
        if before == 1 {
            assert_eq!(seen[0]["item"]["type"], "note");
        }
        ended_at_once(&server, seen.last().unwrap(), sentence);
        let late = codex.start_turn(prompt(at(permission))).await;
        is_not_offered(late.unwrap_err(), sentence);
        codex.close().await;
        assert_eq!(server.next().await, None);
    }
}

/// `exited` has the reason, for a turn that is still open for the engine.
fn ended_at_once(server: &Server, exited: &Value, reason: &str) {
    assert_eq!(exited["stderrTail"], reason);
    assert_eq!(*server.at_once.lock().unwrap(), Some(true));
}

fn codex_reviewer(permission: Permission) -> &'static str {
    match permission {
        Permission::Auto => "auto_review",
        _ => "user",
    }
}

#[tokio::test]
async fn another_reviewer_before_the_turns_answer_fails_the_start_with_the_reason() {
    let review = ours(json!({ "reviewId": "r", "review": {}, "action": {} }));
    for (permission, method, params, sentence, notes) in [
        (
            Permission::Auto,
            SETTINGS,
            reviewed_by("thread-1", "user"),
            NO_REVIEWER,
            0,
        ),
        (
            Permission::AskAll,
            SETTINGS,
            reviewed_by("thread-1", "auto_review"),
            REVIEWER_ANSWERS,
            0,
        ),
        (
            Permission::AskAll,
            "item/autoApprovalReview/started",
            review,
            REVIEWER_ANSWERS,
            1,
        ),
    ] {
        let instead = move |message: &Value| {
            let told = json!({ "method": method, "params": params });
            (message["method"] == "turn/start").then(|| vec![told])
        };
        let (mut codex, mut server) = open(at(permission), instead).await;
        let started = codex.start_turn(prompt(at(permission)));
        let started = tokio::time::timeout(HANG_GUARD, started).await;
        is_not_offered(started.expect("at once").unwrap_err(), sentence);
        let seen = server.until("exited").await;
        assert_eq!(seen.len(), notes + 1, "{seen:?}");
        ended_at_once(&server, seen.last().unwrap(), sentence);
    }
}

#[tokio::test]
async fn another_reviewer_with_no_turn_ends_only_the_connection() {
    let (codex, mut server) = open(at(Permission::Auto), |_| None).await;
    server.say(SETTINGS, reviewed_by("thread-1", "user"));
    let seen = server.until("exited").await;
    assert_eq!(seen.len(), 1);
    ended_at_once(&server, &seen[0], NO_REVIEWER);
    codex.close().await;
}

/// The engine may be busy, and what Codex does meanwhile is done by the rejected policy.
#[tokio::test]
async fn another_policy_ends_the_process_while_its_last_events_wait() {
    let (script, out, mut server, sink) = scripted(|_| None);
    let request = open_request(at(Permission::AskAll));
    let opened = Codex::connect(request, sink.clone(), script, out, None).await;
    let (mut codex, _) = opened.unwrap();
    codex
        .start_turn(prompt(at(Permission::AskAll)))
        .await
        .unwrap();
    server.so_far().await;
    let mut waiting = 0;
    while server.events.capacity() > 0 {
        let text = String::new();
        let code = "filler".into();
        sink.send(DriverEvent::Note { code, text }).await;
        waiting += 1;
    }

    server.say(SETTINGS, asking_by(Permission::AskAll, "never"));
    let is_gone = async {
        while server.at_once.lock().unwrap().is_none() {
            tokio::task::yield_now().await;
        }
    };
    let gone = tokio::time::timeout(HANG_GUARD, is_gone).await;
    gone.expect("it still runs while its events wait");
    assert_eq!(server.events.capacity(), 0);
    let seen = server.until("exited").await;
    assert_eq!(seen.len(), waiting + 2);
    assert_eq!(seen[waiting]["error"], OTHER_POLICY);
    ended_at_once(&server, seen.last().unwrap(), OTHER_POLICY);
}

/// Its process is gone only when the test says so.
struct SlowToEnd {
    script: Script,
    may_end: Arc<tokio::sync::Notify>,
}

impl Incoming for SlowToEnd {
    async fn next(&mut self) -> Option<String> {
        self.script.next().await
    }

    async fn exit(self, at_once: bool) -> ExitInfo {
        let ended = self.script.exit(at_once).await;
        self.may_end.notified().await;
        ended
    }
}

#[tokio::test]
async fn nothing_overtakes_the_events_that_wait_for_the_process_to_end() {
    let (script, out, mut server, sink) = scripted(|_| Some(Vec::new()));
    let mut mapper = conversation();
    mapper.sent = Some(super::super::settings::policy(&at(Permission::AskAll)).unwrap());
    mapper.accepted("turn-1");
    mapper.take();
    let client = Client::new(mapper, out, sink);
    client.start_reporting();
    assert!(client.opened());
    let may_end = Arc::new(tokio::sync::Notify::new());
    let incoming = SlowToEnd {
        script,
        may_end: may_end.clone(),
    };
    let reader = tokio::spawn(super::super::transport::read(incoming, client.clone()));
    server.say(SETTINGS, asking_by(Permission::AskAll, "never"));
    let is_ending = async {
        while server.at_once.lock().unwrap().is_none() {
            tokio::task::yield_now().await;
        }
    };
    let ending = tokio::time::timeout(HANG_GUARD, is_ending).await;
    ending.expect("the process is ended");
    let later = client.with(|mapper| mapper.say("later", "Later.".into()));
    let mut later = std::pin::pin!(later);
    // It gets as far as it can.
    let waits = tokio::time::timeout(SOON, &mut later).await;
    assert!(waits.is_err(), "it waits for its turn");
    may_end.notify_one();
    later.await;
    reader.await.unwrap();
    assert_eq!(server.next().await.unwrap()["kind"], "turnDone");
}

/// The engine takes its turn for over with the answer, and Codex works on until its process is
/// gone.
#[tokio::test]
async fn a_start_that_waits_hears_of_another_policy_after_the_process_has_ended() {
    let silent = |message: &Value| (message["method"] == "turn/start").then(Vec::new);
    let (script, out, mut server, sink) = scripted(silent);
    let may_end = Arc::new(tokio::sync::Notify::new());
    let incoming = SlowToEnd {
        script,
        may_end: may_end.clone(),
    };
    let request = open_request(at(Permission::AskAll));
    let opened = Codex::connect(request, sink, incoming, out, None).await;
    let (mut codex, _) = opened.unwrap();
    let client = codex.0.as_ref().unwrap().client.clone();
    let mut start = std::pin::pin!(codex.start_turn(prompt(at(Permission::AskAll))));
    let is_ending = async {
        while server.asked("turn/start").is_empty() {
            tokio::time::sleep(SOON).await;
        }
        server.say(SETTINGS, asking_by(Permission::AskAll, "never"));
        while server.at_once.lock().unwrap().is_none() {
            tokio::time::sleep(SOON).await;
        }
        // Whoever waits could have heard of it by now.
        tokio::time::sleep(SOON).await;
    };
    tokio::select! {
        biased;
        early = &mut start => panic!("its process still runs: {early:?}"),
        ending = tokio::time::timeout(HANG_GUARD, is_ending) => ending.expect("it is ended"),
    }
    // A new call has nothing to wait for.
    let new = client.call("x", json!({}), HANG_GUARD, Means::Nothing);
    let new = tokio::time::timeout(HANG_GUARD / 2, new).await;
    let new = new.expect("at once").unwrap_err();
    is_not_offered(new.into_app_error("do it"), OTHER_POLICY);

    may_end.notify_one();
    let started = tokio::time::timeout(HANG_GUARD, start).await;
    is_not_offered(started.expect("it is gone").unwrap_err(), OTHER_POLICY);
    let seen = server.until("exited").await;
    ended_at_once(&server, seen.last().unwrap(), OTHER_POLICY);
}

/// The reader ends the connection a moment after the conversation has recorded why.
#[tokio::test]
async fn a_recorded_contradiction_already_refuses_a_call() {
    let (client, _reader, _server) = unanswered();
    let contradiction = super::super::settings::Contradiction::OtherPolicy;
    client
        .with(|mapper| mapper.contradicted(contradiction))
        .await;
    assert!(!client.is_ended());
    let refused = client.call("x", json!({}), SOON, Means::Nothing).await;
    assert_eq!(refused, Err(CallError::Contradicted(contradiction)));
}

/// A client whose app-server answers nothing and ends when told, with a turn about to be asked
/// for at Manual.
fn slow_to_end() -> (Arc<Client>, Server, DriverSink, Arc<tokio::sync::Notify>) {
    let (script, out, server, sink) = scripted(|_| Some(Vec::new()));
    let mut mapper = conversation();
    mapper.sent = Some(super::super::settings::policy(&at(Permission::AskAll)).unwrap());
    mapper.starting(Access::Edit, Permission::AskAll);
    let client = Client::new(mapper, out, sink.clone());
    client.start_reporting();
    assert!(client.opened());
    let may_end = Arc::new(tokio::sync::Notify::new());
    let incoming = SlowToEnd {
        script,
        may_end: may_end.clone(),
    };
    tokio::spawn(super::super::transport::read(incoming, client.clone()));
    (client, server, sink, may_end)
}

impl Server {
    /// Returns once its process is being ended.
    async fn is_ending(&self) {
        let ending = async {
            while self.at_once.lock().unwrap().is_none() {
                tokio::task::yield_now().await;
            }
        };
        let ending = tokio::time::timeout(HANG_GUARD, ending).await;
        ending.expect("the process is ended");
    }

    /// Leaves no room for another event.
    async fn fill(&self, sink: &DriverSink) {
        while self.events.capacity() > 0 {
            let text = String::new();
            let code = "filler".into();
            sink.send(DriverEvent::Note { code, text }).await;
        }
    }
}

/// Well below what a start waits for an end that hangs.
const AT_ONCE: Duration = Duration::from_secs(2);

/// Asserts that `call` is still waiting, well after a limit of `SOON`.
async fn waits_on(call: impl std::future::Future<Output = Result<Value, CallError>>) {
    let early = tokio::time::timeout(SOON * 10, call).await;
    assert!(early.is_err(), "its process still runs: {early:?}");
}

const OTHER: CallError =
    CallError::Contradicted(super::super::settings::Contradiction::OtherPolicy);

/// Polls `call` once, which sends its request, and goes no further: a second poll could find it
/// past its limit already.
async fn sent<F: std::future::Future>(call: F) -> std::pin::Pin<Box<F>> {
    let mut call = Box::pin(call);
    let first = std::future::poll_fn(|cx| std::task::Poll::Ready(call.as_mut().poll(cx))).await;
    assert!(first.is_pending(), "nothing answers it");
    call
}

#[tokio::test]
async fn a_call_that_starts_no_turn_waits_no_longer_for_a_process_that_is_being_ended() {
    let (client, server, _sink, _never) = slow_to_end();
    let call = sent(client.call("x", json!({}), SOON, Means::Nothing)).await;
    server.say(SETTINGS, asking_by(Permission::AskAll, "never"));
    server.is_ending().await;
    let ended = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(ended.expect("its limit is over"), Err(OTHER));
}

/// The engine takes the turn for over with the answer, and Codex could still work in it.
#[tokio::test]
async fn a_turns_start_outwaits_its_limit_until_the_process_is_gone() {
    let (client, server, _sink, may_end) = slow_to_end();
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    server.say(SETTINGS, asking_by(Permission::AskAll, "never"));
    server.is_ending().await;
    waits_on(&mut call).await;
    may_end.notify_one();
    let ended = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(ended.expect("it is gone"), Err(OTHER));
}

/// A turn that began under the wrong policy isn't handed over as ours, also before the reader
/// ends the process.
#[tokio::test]
async fn a_turns_start_waits_from_the_moment_a_contradiction_is_recorded() {
    let (client, mut server, _sink, may_end) = slow_to_end();
    let started = json!({ "threadId": "thread-1", "turn": { "id": "turn-7" } });
    server.say("turn/started", started);
    assert_eq!(server.so_far().await, NOTHING, "it waits for the reply");
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    let other = super::super::settings::Contradiction::OtherPolicy;
    client.with(|mapper| mapper.contradicted(other)).await;
    assert!(!client.is_ended());
    waits_on(&mut call).await;
    // Any line lets the reader see it.
    server.say("warning", json!({}));
    server.is_ending().await;
    waits_on(&mut call).await;
    may_end.notify_one();
    let ended = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(ended.expect("it is gone"), Err(OTHER));
}

/// The start is past its limit, and what comes ahead of it there is the contradiction.
#[tokio::test]
async fn a_contradiction_recorded_after_the_limit_still_holds_a_turns_start() {
    let (client, mut server, sink, may_end) = slow_to_end();
    server.fill(&sink).await;
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    // The reader can't pass this on, so everyone else has to wait.
    server.say("warning", json!({ "message": "full" }));
    let is_held = async {
        while tokio::time::timeout(SOON, client.with(|_| ()))
            .await
            .is_ok()
        {
            tokio::task::yield_now().await;
        }
    };
    let held = tokio::time::timeout(HANG_GUARD, is_held).await;
    held.expect("the reader holds everyone up");
    let other = super::super::settings::Contradiction::OtherPolicy;
    let record = sent(client.with(|mapper| mapper.contradicted(other))).await;
    waits_on(&mut call).await;
    assert_eq!(
        client.contradiction(),
        None,
        "past the limit, none is known"
    );

    server.next().await;
    record.await;
    waits_on(&mut call).await;
    server.say("warning", json!({}));
    server.is_ending().await;
    waits_on(&mut call).await;
    may_end.notify_one();
    let ended = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(ended.expect("it is gone"), Err(OTHER));
}

/// The reader has the answer in hand and is ahead of the start, which waits its turn to report.
#[tokio::test]
async fn an_answer_past_the_limit_counts_while_the_start_waits_its_turn() {
    let (client, mut server, sink, _never) = slow_to_end();
    server.fill(&sink).await;
    let blocked = sent(client.with(|mapper| mapper.say("m", "Full.".into()))).await;
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    let turn = json!({ "turn": { "id": "turn-7" } });
    server.print(&json!({ "id": 1, "result": turn }).to_string());
    // Nothing shows that the reader waits for the lock. This test has one thread, though, and the
    // reader is ready to run with nothing to wait for before the lock, so it gets there first.
    tokio::time::sleep(SOON).await;
    waits_on(&mut call).await;

    // Room for the one that waited, then for what the answer led to.
    server.next().await;
    blocked.await;
    server.next().await;
    let started = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(started.expect("its answer is there"), Ok(turn));
    assert!(!client.is_ended());
}

const ENDED_START: &str = "Codex couldn't start the turn: its process has ended.";

/// A start without an answer is never taken for accepted, whatever Codex told of a turn before it
/// ended by itself. The engine takes the turn for over with the error, so that waits for the end,
/// also when the start's limit passes meanwhile.
#[tokio::test]
async fn a_process_that_ends_by_itself_fails_a_waiting_start_whatever_began() {
    let in_turn = |mut params: Value| {
        params["threadId"] = json!("thread-1");
        params["turnId"] = json!("turn-7");
        params
    };
    let answer = json!({ "type": "agentMessage", "id": "m7", "text": "Done." });
    let cases = [(true, SOON), (false, SOON), (true, HANG_GUARD)];
    for (began, limit) in cases {
        let case = format!("{began} {limit:?}");
        let (client, mut server, sink, may_end) = slow_to_end();
        if began {
            let started = json!({ "threadId": "thread-1", "turn": { "id": "turn-7" } });
            server.say("turn/started", started);
            server.say("item/completed", in_turn(json!({ "item": answer })));
            server.say("turn/completed", ended("turn-7", "completed"));
            assert_eq!(server.so_far().await, NOTHING, "it waits for the reply");
        }
        server.fill(&sink).await;
        let blocked = sent(client.with(|mapper| mapper.say("m", "Full.".into()))).await;
        let mut call = sent(client.call("turn/start", json!({}), limit, Means::Turn)).await;
        waits_on(&mut call).await;
        server.end();
        server.is_ending().await;
        assert!(client.is_ended());

        // From here on the start could give up.
        server.next().await;
        blocked.await;
        waits_on(&mut call).await;
        may_end.notify_one();
        let start = tokio::time::timeout(AT_ONCE, call).await;
        assert_eq!(start.expect("it is gone"), Err(CallError::Ended), "{case}");
        // The filler and what was blocked are notes.
        let mut seen = server.until("exited").await;
        // The engine can hear of the exit first.
        assert_eq!(seen.pop().unwrap()["stderrTail"], ENDED_START, "{case}");
        seen.retain(|event| event["kind"] != "note");
        assert_eq!(seen, NOTHING, "{case}");
        assert_eq!(*server.at_once.lock().unwrap(), Some(false), "{case}");
    }
}

/// A session that only reads and has a server: of its flags, only the one for servers is on.
fn planning_with_a_server() -> TurnSettings {
    let mut settings = turn_settings(Access::Plan, Permission::AskAll);
    settings.mcp = vec![server("linear", "hush-hush")];
    settings
}

#[tokio::test]
async fn a_reading_session_with_a_server_opens_only_with_the_flags_it_sent() {
    for (approval, holds) in [
        (json!({ "granular": { "mcp_elicitations": true } }), true),
        (
            json!({ "granular": { "mcp_elicitations": true, "rules": true } }),
            false,
        ),
        (json!("on-request"), false),
        (json!("never"), false),
    ] {
        let reported = approval.clone();
        let answer = move |message: &Value| {
            let opens = message["method"] == "thread/start" || message["method"] == "thread/resume";
            let mut lines = usual(message, 0);
            opens.then(|| {
                lines[0]["result"]["approvalPolicy"] = reported.clone();
                lines
            })
        };
        let settings = planning_with_a_server();
        for request in [open_request(settings.clone()), resuming(settings)] {
            let (opened, _server) = try_open(request, answer.clone()).await;
            assert_eq!(opened.is_ok(), holds, "{approval}");
            if let Err(error) = opened {
                is_not_offered(error, READS_ONLY);
            }
        }
    }
}

#[tokio::test]
async fn a_flag_that_comes_on_ends_a_reading_session_with_a_server() {
    let settings = planning_with_a_server();
    let (mut codex, mut server) = open(settings.clone(), |_| None).await;
    codex.start_turn(prompt(settings.clone())).await.unwrap();
    server.so_far().await;
    let says = |flags: Value| {
        json!({ "threadId": "thread-1", "threadSettings": {
            "approvalPolicy": { "granular": flags }, "approvalsReviewer": "user",
        } })
    };
    server.say(
        SETTINGS,
        says(json!({ "mcp_elicitations": true, "someday": false })),
    );
    assert_eq!(server.so_far().await, NOTHING);
    server.say(
        SETTINGS,
        says(json!({ "mcp_elicitations": true, "sandbox_approval": true })),
    );
    let seen = server.until("exited").await;
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert_eq!(seen[0]["outcome"], "failed");
    assert_eq!(seen[0]["error"], READS_ONLY);
    ended_at_once(&server, &seen[1], READS_ONLY);
    let late = codex.start_turn(prompt(settings)).await;
    is_not_offered(late.unwrap_err(), READS_ONLY);
}

/// Nobody is asked at Never asks, so a reviewer can only make it stricter.
#[tokio::test]
async fn a_review_where_nobody_is_asked_is_only_told() {
    let (mut codex, mut server) = open(at(Permission::Full), |_| None).await;
    codex
        .start_turn(prompt(at(Permission::Full)))
        .await
        .unwrap();
    server.so_far().await;
    let mut settings = reviewed_by("thread-1", "auto_review");
    settings["threadSettings"]["approvalPolicy"] = json!("never");
    server.say(SETTINGS, settings);
    let review = ours(json!({ "reviewId": "r", "review": {}, "action": {} }));
    server.say("item/autoApprovalReview/started", review);
    let seen = server.so_far().await;
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["item"]["code"], "reviewing");
    codex.interrupt().await.unwrap();
}

#[tokio::test]
async fn an_open_says_what_it_couldnt_look_for() {
    let hooks = "Git couldn't say where this repository's hooks are, so Codex can change them without asking.";
    let all = "GitDesktop couldn't check this folder's settings files in time, so Codex can change them without asking.";
    for (is_unsure, is_unseen, said) in [
        (false, false, None),
        (true, false, Some(hooks)),
        (true, true, Some(all)),
    ] {
        let mut settings = turn_settings(Access::Edit, Permission::EditFreely);
        settings.kept = Kept {
            names: Vec::new(),
            is_unsure,
            is_unseen,
        };
        let (opened, _server) = try_open(open_request(settings), |_| None).await;
        let (codex, capabilities) = opened.unwrap();
        let notes = capabilities.notes.iter();
        let told = notes.filter(|note| [hooks, all].contains(&note.text.as_str()));
        let told: Vec<_> = told
            .map(|note| (note.feature.as_str(), note.text.as_str()))
            .collect();
        let levels = ["editFreely", "auto"].into_iter();
        let expected: Vec<_> = levels.filter_map(|level| Some((level, said?))).collect();
        assert_eq!(told, expected);
        codex.close().await;
    }
}

#[tokio::test]
async fn every_turn_carries_all_of_its_settings() {
    let mut edit = turn_settings(Access::Edit, Permission::AskAll);
    edit.cwd = PathBuf::from("/work/other");
    edit.model = "gpt".into();
    edit.effort = "xhigh".into();
    let mut full = turn_settings(Access::Edit, Permission::Full);
    full.effort = "low".into();
    let workspace = json!({
        "type": "workspaceWrite", "writableRoots": [], "networkAccess": false,
        "excludeTmpdirEnvVar": false, "excludeSlashTmp": false,
    });
    let read_only = json!({ "type": "readOnly", "networkAccess": false });
    let anything = json!({ "type": "dangerFullAccess" });
    let planning = [(
        turn_settings(Access::Plan, Permission::AskAll),
        "never",
        read_only,
        "plan",
        "/work/app",
        "user-model",
        "medium",
    )];
    let editing = [
        (
            edit,
            "untrusted",
            workspace,
            "default",
            "/work/other",
            "gpt",
            "high",
        ),
        (
            full,
            "never",
            anything,
            "default",
            "/work/app",
            "user-model",
            "low",
        ),
    ];
    // Another access is another connection.
    for cases in [planning.to_vec(), editing.to_vec()] {
        let (mut codex, mut server) = open(cases[0].0.clone(), |_| None).await;
        for (n, case) in cases.into_iter().enumerate() {
            let (settings, approval, sandbox, mode, cwd, model, effort) = case;
            codex.start_turn(prompt(settings)).await.unwrap();
            let mut sent = server.asked("turn/start").remove(n);
            let input = sent["input"].take();
            assert_eq!(
                sent,
                json!({
                    "threadId": "thread-1", "clientUserMessageId": "gd-turn", "input": null, "cwd": cwd,
                    "approvalPolicy": approval, "approvalsReviewer": "user", "sandboxPolicy": sandbox,
                    "summary": "auto", "model": model, "effort": effort,
                    "collaborationMode": { "mode": mode, "settings": {
                        "model": model, "reasoning_effort": effort, "developer_instructions": null,
                    } },
                })
            );
            // The first turn of a new conversation brings the instructions, and no later one.
            let brief = (n == 0).then(|| text_part("Be brief."));
            let expected: Vec<Value> = brief.into_iter().chain([text_part("Do it")]).collect();
            assert_eq!(input, json!(expected));
            server.say(
                "turn/completed",
                ended(&format!("turn-{}", n + 1), "completed"),
            );
            server.until("turnDone").await;
        }
    }
}

/// Without a model in the user's config, Codex's own choice for the thread is named.
#[tokio::test]
async fn an_unset_model_is_the_threads_own() {
    let bare = |message: &Value| {
        (message["method"] == "config/read").then(|| result(message, json!({ "config": {} })))
    };
    let (mut codex, server) = open(editing(), bare).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    let sent = &server.asked("turn/start")[0];
    assert_eq!(sent["model"], "a-model");
    assert_eq!(sent["collaborationMode"]["settings"]["model"], "a-model");
    assert_eq!(sent["effort"], Value::Null);
}

#[tokio::test]
async fn instructions_of_the_turn_replace_those_of_the_open_and_wait_for_a_turn_that_starts() {
    let mut attempts = 0;
    let first_fails = move |message: &Value| {
        attempts += usize::from(message["method"] == "turn/start");
        (message["method"] == "turn/start" && attempts == 1).then(|| refused(message, "busy"))
    };
    let (mut codex, mut server) = open(editing(), first_fails).await;
    let error = codex
        .start_turn(prompt(editing()))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        error.ends_with("Codex couldn't start the turn: busy"),
        "{error}"
    );
    codex.start_turn(prompt(editing())).await.unwrap();
    server.until("nativeTurn").await;
    server.say("turn/completed", ended("turn-2", "completed"));
    server.until("turnDone").await;
    let mut switched = prompt(editing());
    switched.instructions = Some("Now edit.".into());
    codex.start_turn(switched).await.unwrap();
    let firsts: Vec<Value> = server
        .asked("turn/start")
        .iter()
        .map(|sent| sent["input"][0]["text"].clone())
        .collect();
    assert_eq!(firsts, ["Be brief.", "Be brief.", "Now edit."]);
}

/// The first turn carried them, and going back past it takes them along.
#[tokio::test]
async fn a_conversation_that_starts_over_gets_its_instructions_again() {
    let (mut codex, mut server) = open(editing(), history).await;
    let mut firsts = Vec::new();
    for (back_to, turn) in [(None, 1), (Some(Some("a")), 2), (Some(None), 3)] {
        if let Some(kept) = back_to {
            assert!(codex.rewind(kept).await.unwrap());
        }
        codex.start_turn(prompt(editing())).await.unwrap();
        server.until("nativeTurn").await;
        server.say(
            "turn/completed",
            ended(&format!("turn-{turn}"), "completed"),
        );
        server.until("turnDone").await;
        let sent = server.asked("turn/start").pop().unwrap();
        firsts.push(sent["input"][0]["text"].clone());
    }
    assert_eq!(firsts, ["Be brief.", "Do it", "Be brief."]);

    // Also in a conversation that this connection only took up.
    let (opened, server) = try_open(resuming(editing()), history).await;
    let (mut codex, _) = opened.unwrap();
    assert!(codex.rewind(None).await.unwrap());
    codex.start_turn(prompt(editing())).await.unwrap();
    let sent = &server.asked("turn/start")[0];
    assert_eq!(sent["input"][0], text_part("Be brief."));
}

#[tokio::test]
async fn a_second_turn_and_a_turn_codex_doesnt_name_are_errors() {
    let (mut codex, server) = open(editing(), |_| None).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    assert!(codex.start_turn(prompt(editing())).await.is_err());
    assert_eq!(
        server.asked("turn/start").len(),
        1,
        "Codex would read it as a message"
    );

    let nameless =
        |message: &Value| (message["method"] == "turn/start").then(|| result(message, json!({})));
    let (mut codex, _server) = open(editing(), nameless).await;
    assert!(codex.start_turn(prompt(editing())).await.is_err());
}

#[tokio::test]
async fn an_image_goes_as_an_image_and_a_file_by_its_path() {
    let home = tempfile::tempdir().unwrap();
    let store = |name: &str, bytes: &[u8]| {
        let path = home.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    };
    let (mut codex, server) = open(editing(), |_| None).await;
    let mut input = prompt(editing());
    input.text = " ".into();
    input.attachments = vec![
        store("png", b"\x89PNG\r\n\x1a\n..."),
        store("jpeg", b"\xff\xd8\xff\xe0"),
        store("gif", b"GIF89a"),
        store("webp", b"RIFF....WEBPVP8 "),
        store("wav", b"RIFF....WAVEfmt "),
        store("empty", b""),
    ];
    let paths: Vec<String> = input
        .attachments
        .iter()
        .map(|p| p.display().to_string())
        .collect();
    codex.start_turn(input).await.unwrap();
    let image = |n: usize| json!({ "type": "localImage", "path": paths[n] });
    let file = |n: usize| text_part(&format!("Attached file: {}", paths[n]));
    assert_eq!(
        server.asked("turn/start")[0]["input"],
        json!([
            text_part("Be brief."),
            image(0),
            image(1),
            image(2),
            image(3),
            file(4),
            file(5)
        ])
    );

    let missing = [home.path().join("hush-gone")];
    let error = codex
        .steer("s", "look", &missing)
        .await
        .unwrap_err()
        .to_string();
    assert!(!error.contains("hush"), "{error}");
}

#[tokio::test]
async fn a_message_to_the_running_turn() {
    let too_late = |message: &Value| {
        let late = message["params"]["clientUserMessageId"] == "late";
        late.then(|| refused(message, "no active turn to steer"))
    };
    let (mut codex, mut server) = open(editing(), too_late).await;
    assert!(codex.steer("s-0", "early", &[]).await.is_err());
    codex.start_turn(prompt(editing())).await.unwrap();
    codex.steer("s-1", "also this", &[]).await.unwrap();
    assert!(codex.steer("late", "and this", &[]).await.is_err());
    assert_eq!(
        server.asked("turn/steer")[0],
        json!({
            "threadId": "thread-1", "expectedTurnId": "turn-1", "clientUserMessageId": "s-1",
            "input": [text_part("also this")],
        })
    );
    server.so_far().await;
    for id in ["late", "s-1", "s-1"] {
        let read = json!({ "type": "userMessage", "id": "u", "clientId": id });
        server.say("item/started", ours(json!({ "item": read })));
    }
    assert_eq!(
        server.so_far().await,
        [json!({ "kind": "steerRead", "itemId": "s-1" })]
    );

    // One nobody answered may have landed.
    assert!(landed(Err(CallError::TimedOut)).is_ok());

    // The user knows no turns by their ids.
    for (said, shown) in [
        ("no active turn to steer", "Codex has no turn running."),
        (
            "expected active turn id `t-1` but found `t-2`",
            "Codex has no turn running.",
        ),
        (
            "cannot steer a review turn",
            "Codex couldn't take the message: cannot steer a review turn",
        ),
    ] {
        let refused = CallError::Refused {
            message: said.into(),
        };
        assert_eq!(landed(Err(refused)).unwrap_err().to_string(), shown);
    }
    assert!(landed(Err(CallError::Ended)).is_err());
}

#[tokio::test]
async fn a_stop_is_sent_and_not_waited_for() {
    let silent = |message: &Value| (message["method"] == "turn/interrupt").then(Vec::new);
    let (mut codex, mut server) = open(editing(), silent).await;
    codex.interrupt().await.unwrap();
    codex.start_turn(prompt(editing())).await.unwrap();
    let stopped = tokio::time::timeout(HANG_GUARD, codex.interrupt()).await;
    stopped.expect("returns").unwrap();
    server.so_far().await;
    server.say("turn/completed", ended("turn-1", "interrupted"));
    assert_eq!(server.until("turnDone").await[0]["outcome"], "stopped");
    assert_eq!(
        server.asked("turn/interrupt"),
        [json!({ "threadId": "thread-1", "turnId": "turn-1" })]
    );
    let error = codex.stop_item("turn-1/i").await.unwrap_err();
    assert!(matches!(
        error,
        AppError::AgentSession {
            code: AgentSessionRefusal::NotStoppable,
            ..
        }
    ));
}

/// Codex can end the review before it answers the stop.
#[tokio::test]
async fn a_review_that_a_stop_cancels_is_no_news() {
    let review = |status: &str| {
        ours(json!({
            "reviewId": "r", "review": { "status": status },
            "action": { "type": "command", "command": "npm i" },
        }))
    };
    let params = review("aborted");
    let aborted = json!({ "method": "item/autoApprovalReview/completed", "params": params });
    let end = json!({ "method": "turn/completed", "params": ended("turn-1", "interrupted") });
    let cancels = move |message: &Value| {
        let stop = message["method"] == "turn/interrupt";
        stop.then(|| {
            let mut lines = vec![aborted.clone()];
            lines.extend(result(message, json!({})));
            lines.push(end.clone());
            lines
        })
    };
    let auto = at(Permission::Auto);
    let (mut codex, mut server) = open(auto.clone(), cancels).await;
    codex.start_turn(prompt(auto)).await.unwrap();
    server.say("item/autoApprovalReview/started", review("inProgress"));
    let asked = server.until("item").await.pop().unwrap();
    assert_eq!(asked["item"]["code"], "reviewing");
    codex.interrupt().await.unwrap();
    let seen = server.until("turnDone").await;
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0]["outcome"], "stopped");
}

#[tokio::test]
async fn when_a_change_of_settings_applies() {
    let mut start = editing();
    start.mcp = vec![server("linear", "hush-hush")];
    let (mut codex, _server) = open(start.clone(), |_| None).await;
    let with = |access, permission| TurnSettings {
        access,
        permission,
        ..start.clone()
    };
    let next_turn = Applied::NextTurn;
    let cases = || {
        let mut moved = start.clone();
        moved.cwd = PathBuf::from("/work/other");
        moved.model = "other".into();
        let mut token = start.clone();
        token.mcp = vec![server("linear", "hush-new")];
        let none = TurnSettings {
            mcp: Vec::new(),
            ..start.clone()
        };
        [
            (start.clone(), next_turn),
            (moved, next_turn),
            (with(Access::Edit, Permission::Full), next_turn),
            // Each has its own web search and hooks.
            (with(Access::Plan, Permission::Full), Applied::Reopen),
            (with(Access::Research, Permission::Full), Applied::Reopen),
            (token, Applied::Reopen),
            (none, Applied::Reopen),
            // Only the reply that opens a thread says who answers before a turn runs.
            (with(Access::Edit, Permission::Auto), Applied::Reopen),
        ]
    };
    // Between two turns no less: Codex hears of a change with the turn that starts.
    for (n, (next, applied)) in cases().into_iter().enumerate() {
        assert_eq!(codex.configure(&next).await.unwrap(), applied, "{n}");
        // A turn on the old servers would be a silent mistake.
        if applied == Applied::Reopen {
            assert!(codex.start_turn(prompt(next)).await.is_err(), "{n}");
        }
    }
    for refused in [
        with(Access::Edit, Permission::Unknown),
        with(Access::Unknown, Permission::Full),
    ] {
        assert!(codex.configure(&refused).await.is_err());
    }
    codex.start_turn(prompt(start.clone())).await.unwrap();
    for (n, (next, applied)) in cases().into_iter().enumerate() {
        assert_eq!(codex.configure(&next).await.unwrap(), applied, "{n}");
    }

    let auto = with(Access::Edit, Permission::Auto);
    let (mut codex, _server) = open(auto.clone(), |_| None).await;
    for running in [false, true] {
        if running {
            codex.start_turn(prompt(auto.clone())).await.unwrap();
        }
        for permission in [Permission::AskAll, Permission::EditFreely, Permission::Full] {
            let next = with(Access::Edit, permission);
            assert_eq!(codex.configure(&next).await.unwrap(), Applied::Reopen);
            assert!(codex.start_turn(prompt(next)).await.is_err());
        }
        assert_eq!(codex.configure(&auto).await.unwrap(), Applied::NextTurn);
    }
}

/// Codex leaves a subagent, and a turn that it began by itself, the policy they started with. Only
/// the connection's end takes that away, so a stricter one never follows on the same connection.
#[tokio::test]
async fn a_stricter_level_gets_a_connection_of_its_own() {
    let (full, asks) = (Permission::Full, Permission::AskAll);
    let freely = Permission::EditFreely;
    let (next, reopen) = (Applied::NextTurn, Applied::Reopen);
    let (none, runs, done) = (None, Some(true), Some(false));
    // The subagent, if there is one, and what the change answers, in the turn as well as once it
    // is over.
    for (from, to, subagent, applied) in [
        (full, asks, runs, reopen),
        (full, freely, runs, reopen),
        (freely, asks, runs, reopen),
        (full, asks, done, reopen),
        (full, asks, none, reopen),
        (full, freely, none, reopen),
        (freely, asks, none, reopen),
        (asks, full, runs, next),
        (asks, full, done, next),
        (asks, full, none, next),
        (asks, asks, runs, next),
    ] {
        let case = format!("{from:?} to {to:?}, runs {subagent:?}");
        let (mut codex, mut server) = open(at(from), |_| None).await;
        codex.start_turn(prompt(at(from))).await.unwrap();
        if subagent.is_some() {
            let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
            server.say("thread/started", json!({ "thread": child }));
        }
        if subagent == done {
            let turn = json!({ "id": "child-turn", "status": "completed" });
            let done = json!({ "threadId": "child-1", "turn": turn });
            server.say("turn/completed", done);
        }
        server.so_far().await;
        let answer = codex.configure(&at(to)).await.unwrap();
        assert_eq!(answer, applied, "{case}");
        server.say("turn/completed", ended("turn-1", "completed"));
        server.so_far().await;
        let answer = codex.configure(&at(to)).await.unwrap();
        assert_eq!(answer, applied, "{case}");
        let started = codex.start_turn(prompt(at(to))).await;
        assert_eq!(started.is_err(), applied == reopen, "{case}");
        let turns = server.asked("turn/start").len();
        assert_eq!(turns, if applied == reopen { 1 } else { 2 }, "{case}");
    }
}

/// Whatever came before it. After a refused start nobody knows whether Codex took its policy.
#[tokio::test]
async fn a_stricter_start_never_goes_out() {
    let (asks, full) = (at(Permission::AskAll), at(Permission::Full));
    for (opened_at, before) in [
        (&full, "nothing"),
        (&full, "a turn"),
        (&full, "a refused start"),
        (&full, "a turn of its own"),
        (&asks, "a looser turn"),
        (&asks, "a refused looser start"),
    ] {
        let refuses = move |message: &Value| {
            let is_refused = message["method"] == "turn/start" && before.contains("refused");
            is_refused.then(|| refused(message, "busy"))
        };
        let (mut codex, mut server) = open(opened_at.clone(), refuses).await;
        let turn = match before {
            "nothing" => None,
            "a turn of its own" => {
                let own = json!({ "threadId": "thread-1", "turn": { "id": "own-1" } });
                server.say("turn/started", own);
                Some("own-1")
            }
            _ => {
                let started = codex.start_turn(prompt(full.clone())).await;
                assert_eq!(started.is_err(), before.contains("refused"), "{before}");
                started.is_ok().then_some("turn-1")
            }
        };
        if let Some(turn) = turn {
            server.say("turn/completed", ended(turn, "completed"));
        }
        server.so_far().await;
        let sent = server.asked("turn/start").len();
        let answer = codex.configure(&asks).await.unwrap();
        assert_eq!(answer, Applied::Reopen, "{before}");
        let started = codex.start_turn(prompt(asks.clone())).await;
        let why = started.unwrap_err().to_string();
        assert!(why.contains("need a new connection to Codex"), "{why}");
        assert_eq!(server.asked("turn/start").len(), sent, "{before}");
    }
}

#[tokio::test]
async fn a_refused_start_goes_out_again_on_the_same_connection() {
    let mut attempts = 0;
    let first_fails = move |message: &Value| {
        attempts += usize::from(message["method"] == "turn/start");
        (message["method"] == "turn/start" && attempts == 1).then(|| refused(message, "busy"))
    };
    let asks = at(Permission::AskAll);
    let (mut codex, server) = open(asks.clone(), first_fails).await;
    assert!(codex.start_turn(prompt(asks.clone())).await.is_err());
    let answer = codex.configure(&asks).await.unwrap();
    assert_eq!(answer, Applied::NextTurn);
    codex.start_turn(prompt(asks)).await.unwrap();
    assert_eq!(server.asked("turn/start").len(), 2);
}

// ----------------------------------------------------------------- replies

fn as_request(event: &Value) -> Request {
    serde_json::from_value(event["request"].clone()).unwrap()
}

#[tokio::test]
async fn a_no_with_words_sends_both() {
    let mut steers = 0;
    let second_is_late = move |message: &Value| {
        steers += usize::from(message["method"] == "turn/steer");
        (message["method"] == "turn/steer" && steers == 2)
            .then(|| refused(message, "no active turn to steer"))
    };
    let (mut codex, mut server) = open(editing(), second_is_late).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    let no = Reply::Decline {
        feedback: Some("use pnpm".into()),
    };
    for wire_id in [0, 1] {
        let params = ours(json!({ "itemId": "i", "command": "npm i" }));
        let ask = json!({
            "id": wire_id, "method": "item/commandExecution/requestApproval", "params": params,
        });
        server.print(&ask.to_string());
        let asked = server.until("request").await.pop().unwrap();
        codex.reply(&as_request(&asked), &no).await.unwrap();
    }
    let sent = server.sent.lock().unwrap().clone();
    let answers: Vec<&Value> = sent.iter().filter(|m| m.get("result").is_some()).collect();
    let declined = |id: u64| json!({ "id": id, "result": { "decision": "decline" } });
    assert_eq!(answers, [&declined(0), &declined(1)]);
    let steer = &server.asked("turn/steer")[0];
    assert_eq!(steer["input"], json!([text_part("use pnpm")]));
    assert_eq!(steer["expectedTurnId"], "turn-1");
    // The second no landed, and its words didn't.
    let note = server.until("note").await.pop().unwrap();
    assert_eq!(note["code"], "feedback");
}

/// Codex writes over a file that is there, with an "add" and with a move, and says neither.
#[tokio::test]
async fn an_edit_is_shown_against_the_files_that_are_there() {
    let dir = tempfile::tempdir().unwrap();
    let at = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
    let (full, empty, none, odd) = (at("full"), at("empty"), at("none"), at("odd"));
    std::fs::write(&full, "old\nsame\n").unwrap();
    std::fs::write(&empty, "").unwrap();
    std::fs::write(&odd, b"a\0b").unwrap();
    let from = at("from");
    let add =
        |path: &str, text: &str| json!([{ "path": path, "kind": { "type": "add" }, "diff": text }]);
    let moved = |goal: &str| {
        let kind = json!({ "type": "update", "move_path": goal });
        let diff = format!("@@ -1 +1 @@\n-x\n+y\n\nMoved to: {goal}");
        json!([{ "path": from, "kind": kind, "diff": diff }])
    };
    let whole = |path: &str, patch: &str| json!({ "path": path, "patch": patch });
    let cut = |path: &str, patch: &str| json!({ "path": path, "patch": patch, "isCut": true });
    let new = "new\nsame\n";
    for (changes, expected) in [
        (add(&full, new), json!([whole(&full, "-old\n+new\n same")])),
        (add(&full, ""), json!([whole(&full, "-old\n-same")])),
        (add(&empty, new), json!([whole(&empty, "+new\n+same")])),
        (add(&none, new), json!([whole(&none, "+new\n+same")])),
        (add(&none, ""), json!([whole(&none, "")])),
        (add(&odd, new), json!([cut(&odd, "+new\n+same")])),
        // The page then says that nobody told what is written.
        (add(&odd, ""), Value::Null),
        (moved(&none), json!([whole(&from, "-x\n+y")])),
        (moved(&empty), json!([whole(&from, "-x\n+y")])),
        (
            moved(&full),
            json!([whole(&from, "-x\n+y"), whole(&full, "-old\n-same")]),
        ),
        (moved(&odd), json!([whole(&from, "-x\n+y"), cut(&odd, "")])),
    ] {
        // The item is known, or waits with its request for the answer to our own start.
        for is_held in [false, true] {
            let item = json!({ "type": "fileChange", "id": "i", "changes": changes });
            let started =
                json!({ "method": "item/started", "params": ours(json!({ "item": item })) });
            let method = "item/fileChange/requestApproval";
            let ask =
                json!({ "id": 9, "method": method, "params": ours(json!({ "itemId": "i" })) });
            let lines = [started, ask];
            let early = lines.clone();
            let (mut codex, mut server) = open(editing(), move |message| {
                let is_start = is_held && message["method"] == "turn/start";
                let turn = json!({ "turn": { "id": "turn-1" } });
                is_start.then(|| [&early[..], &result(message, turn)].concat())
            })
            .await;
            codex.start_turn(prompt(editing())).await.unwrap();
            for line in lines.iter().filter(|_| !is_held) {
                server.print(&line.to_string());
            }
            let asked = server.until("request").await.pop().unwrap();
            let shown = &asked["request"]["changes"];
            assert_eq!(*shown, expected, "{changes} held: {is_held}");
        }
    }
}

/// A drive behind `\\.\` is written as a share is, and needs no other computer.
#[cfg(windows)]
#[tokio::test]
async fn an_edit_on_the_sessions_own_share_is_shown_against_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let folder = PathBuf::from(format!(r"\\.\{}", dir.path().display()));
    let file = folder.join("a.txt").to_string_lossy().into_owned();
    std::fs::write(&file, "old\n").unwrap();
    let settings = TurnSettings {
        cwd: folder,
        ..editing()
    };
    let (mut codex, mut server) = open(settings.clone(), |_| None).await;
    codex.start_turn(prompt(settings)).await.unwrap();
    let changes = json!([{ "path": file, "kind": { "type": "add" }, "diff": "new\n" }]);
    let item = json!({ "type": "fileChange", "id": "i", "changes": changes });
    server.say("item/started", ours(json!({ "item": item })));
    let ask = json!({
        "id": 9, "method": "item/fileChange/requestApproval", "params": ours(json!({ "itemId": "i" })),
    });
    server.print(&ask.to_string());
    let asked = server.until("request").await.pop().unwrap();
    let expected = json!([{ "path": file, "patch": "-old\n+new" }]);
    assert_eq!(asked["request"]["changes"], expected);
}

#[tokio::test]
async fn a_question_in_passing_is_answered_with_a_message() {
    let (mut codex, mut server) = open(editing(), |_| None).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    let ask = json!({
        "type": "agentMessage", "id": "q", "delivery": "async", "text": "?",
        "questions": [{ "title": "Indent with?", "options": ["Tabs"] }],
    });
    server.say("item/completed", ours(json!({ "item": ask })));
    let asked = server.until("request").await.pop().unwrap();
    let request = as_request(&asked);
    codex.reply(&request, &Reply::Skip).await.unwrap();
    let steer = &server.asked("turn/steer")[0];
    let skipped = "The user skipped this question. Use your best judgment.";
    assert_eq!(steer["input"], json!([text_part(skipped)]));

    server.say("turn/completed", ended("turn-1", "completed"));
    server.until("turnDone").await;
    assert!(
        codex.reply(&request, &Reply::Skip).await.is_err(),
        "no turn reads it"
    );

    // An approval nobody waits for any more is no error, and says nothing.
    let gone = json!({ "request": {
        "type": "approval", "id": "turn-1/x", "turnId": "", "at": 1, "action": "command", "title": "",
        "why": "", "options": [], "takesFeedback": true,
    } });
    let yes = Reply::Approve {
        option_id: "once".into(),
    };
    let before = server.sent.lock().unwrap().len();
    codex.reply(&as_request(&gone), &yes).await.unwrap();
    assert_eq!(server.sent.lock().unwrap().len(), before);
}

// ----------------------------------------------------------------- forks and rewinds

#[tokio::test]
async fn a_fork_is_as_closed_as_the_conversation_it_came_from() {
    let (mut codex, server) = open(editing(), |_| None).await;
    assert_eq!(
        codex.fork(Some("turn-1")).await.unwrap(),
        Some("fork-1".into())
    );
    codex.fork(None).await.unwrap();
    let forks = server.asked("thread/fork");
    assert_eq!(forks[0]["lastTurnId"], "turn-1");
    assert_eq!(forks[1].get("lastTurnId"), None);
    let start = &server.asked("thread/start")[0];
    for fork in &forks {
        assert_eq!(fork["threadId"], "thread-1");
        assert_eq!(fork["sandbox"], "read-only");
        assert_eq!(fork["approvalsReviewer"], "user");
        assert_eq!(
            fork["config"], start["config"],
            "the user's servers stay off"
        );
    }
    assert_eq!(
        server.asked("thread/unsubscribe")[0],
        json!({ "threadId": "fork-1" })
    );

    let cant =
        |message: &Value| (message["method"] == "thread/fork").then(|| refused(message, "no"));
    let (mut codex, _server) = open(editing(), cant).await;
    assert_eq!(codex.fork(None).await.unwrap(), None);
}

/// Three turns over two pages.
fn history(message: &Value) -> Option<Vec<Value>> {
    if message["method"] != "thread/turns/list" {
        return None;
    }
    let turns = |ids: &[&str]| -> Value { ids.iter().map(|id| json!({ "id": id })).collect() };
    let page = match message["params"]["cursor"].as_str() {
        None => json!({ "data": turns(&["a", "b"]), "nextCursor": "2" }),
        Some(_) => json!({ "data": turns(&["c"]), "nextCursor": null }),
    };
    Some(result(message, page))
}

#[tokio::test]
async fn going_back_drops_what_follows_the_kept_turn() {
    for (keep, done, dropped_from) in [
        (Some("c"), true, None),
        (Some("b"), true, Some("c")),
        (Some("a"), true, Some("b")),
        (None, true, Some("a")),
        (Some("nobody"), false, None),
    ] {
        let (mut codex, server) = open(editing(), history).await;
        assert_eq!(codex.rewind(keep).await.unwrap(), done, "{keep:?}");
        let reverts = server.asked("thread/revert");
        let expected: Vec<Value> = dropped_from
            .map(|turn| json!({ "threadId": "thread-1", "beforeTurnId": turn }))
            .into_iter()
            .collect();
        assert_eq!(reverts, expected, "{keep:?}");
    }
}

#[tokio::test]
async fn a_history_without_an_end_isnt_read_for_ever() {
    let mut page = 0;
    let endless = move |message: &Value| {
        (message["method"] == "thread/turns/list").then(|| {
            page += 1;
            let turns = json!([{ "id": format!("turn-of-{page}") }]);
            let reply = json!({ "data": turns, "nextCursor": page.to_string() });
            result(message, reply)
        })
    };
    let (mut codex, server) = open(editing(), endless).await;
    let went = tokio::time::timeout(HANG_GUARD, codex.rewind(Some("nobody"))).await;
    assert!(!went.expect("it gives up").unwrap());
    assert_eq!(server.asked("thread/turns/list").len(), 200);
    assert!(server.asked("thread/revert").is_empty());
}

#[tokio::test]
async fn a_conversation_that_cant_go_back_says_so() {
    let legacy = |message: &Value| {
        (message["method"] == "thread/resume").then(|| {
            result(
                message,
                json!({ "thread": { "id": "old-1", "historyMode": "legacy" }, "model": "m" }),
            )
        })
    };
    let (opened, server) = try_open(resuming(editing()), legacy).await;
    let (mut codex, capabilities) = opened.unwrap();
    assert!(!capabilities.rewind);
    assert!(!codex.rewind(Some("a")).await.unwrap());
    assert!(server.asked("thread/turns/list").is_empty());

    let refuses = |message: &Value| {
        let revert = message["method"] == "thread/revert";
        history(message).or_else(|| revert.then(|| refused(message, "turn not found")))
    };
    let (mut codex, _server) = open(editing(), refuses).await;
    assert!(!codex.rewind(Some("a")).await.unwrap());
}

// ----------------------------------------------------------------- the connection

#[tokio::test]
async fn an_exit_ends_every_wait_and_is_reported_last_and_once() {
    let silent = |message: &Value| (message["method"] == "turn/steer").then(Vec::new);
    let mut settings = editing();
    settings.mcp = vec![server("linear", "hush-hush")];
    let (mut codex, mut server) = open(settings.clone(), silent).await;
    codex.start_turn(prompt(settings)).await.unwrap();
    // None of these is a message, and the last one is cut short.
    for line in [
        "not json",
        "",
        "[1]",
        "{\"id\":999,\"result\":{}}",
        "{\"id\":\"x\"}",
        "{\"method\":7}",
    ] {
        server.print(line);
    }
    server.say(
        "model/rerouted",
        ours(json!({ "fromModel": "a", "toModel": "b" })),
    );
    server.print("{\"method\":\"turn/comp");
    let ends = async {
        while server.asked("turn/steer").is_empty() {
            tokio::task::yield_now().await;
        }
        server.end();
    };
    let (steered, ()) = tokio::join!(codex.steer("s", "x", &[]), ends);
    let error = steered.unwrap_err().to_string();
    assert!(error.ends_with("its process has ended."), "{error}");

    let seen = server.until("exited").await;
    assert_eq!(seen[seen.len() - 2]["code"], "modelRerouted");
    assert_eq!(
        *seen.last().unwrap(),
        json!({ "kind": "exited", "code": 3, "stderrTail":
            format!("[hidden] {} the end [hidden]", "x".repeat(2000)) })
    );
    assert!(
        of_kind(&seen, "turnDone").is_empty(),
        "the engine ends the turn"
    );
    assert_eq!(*server.at_once.lock().unwrap(), Some(false));
    assert!(codex.interrupt().await.is_err());
    codex.close().await;
    assert_eq!(server.next().await, None);
}

#[tokio::test]
async fn a_close_reports_nothing() {
    let (mut codex, mut server) = open(editing(), |_| None).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    server.so_far().await;
    codex.close().await;
    server.end();
    assert_eq!(server.next().await, None);

    let (codex, mut server) = open(editing(), |_| None).await;
    drop(codex);
    assert_eq!(server.next().await, None);
}

/// A client whose app-server answers nothing, with a turn about to be asked for.
fn unanswered() -> (Arc<Client>, tokio::task::JoinHandle<()>, Server) {
    let (script, out, server, sink) = scripted(|_| Some(Vec::new()));
    let mut mapper = conversation();
    mapper.starting(Access::Edit, Permission::Full);
    let client = Client::new(mapper, out, sink);
    client.start_reporting();
    assert!(client.opened());
    let reader = tokio::spawn(super::super::transport::read(script, client.clone()));
    (client, reader, server)
}

const SOON: Duration = Duration::from_millis(20);

#[tokio::test]
async fn a_call_gives_up_in_time_and_a_late_answer_changes_nothing() {
    let (client, _reader, mut server) = unanswered();
    let late = client.call("x", json!({}), SOON, Means::Nothing).await;
    assert_eq!(late, Err(CallError::TimedOut));
    server.print("{\"id\":1,\"result\":{}}");
    assert_eq!(server.so_far().await, NOTHING);
    assert!(!client.is_ended());
}

const UNANSWERED: &str = "Codex couldn't start the turn: it didn't answer in time.";

/// Codex answers a start right after it has made the turn, so what ran beside the silence isn't
/// taken for ours.
#[tokio::test]
async fn a_turn_that_began_while_ours_was_unanswered_isnt_taken_for_ours() {
    let (client, mut server, _sink, may_end) = slow_to_end();
    let started = json!({ "threadId": "thread-1", "turn": { "id": "turn-7" } });
    server.say("turn/started", started);
    let asks = json!({
        "id": 9, "method": "item/commandExecution/requestApproval",
        "params": { "threadId": "thread-1", "turnId": "turn-7", "itemId": "i", "command": "x" },
    });
    server.print(&asks.to_string());
    assert_eq!(server.so_far().await, NOTHING, "it waits for the reply");
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    tokio::select! {
        biased;
        early = &mut call => panic!("its process still runs: {early:?}"),
        () = server.is_ending() => {}
    }
    assert_eq!(*server.at_once.lock().unwrap(), Some(true));
    assert!(client.is_ended(), "nothing more is sent");
    waits_on(&mut call).await;

    may_end.notify_one();
    let late = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(late.expect("it is gone"), Err(CallError::TimedOut));
    let seen = server.until("exited").await;
    assert_eq!(seen.len(), 1, "{seen:?}");
    // The engine can hear of the exit first.
    assert_eq!(seen[0]["stderrTail"], UNANSWERED);
    assert!(server.events.try_recv().is_err());
    assert_eq!(server.methods(), ["turn/start"]);
    let answers = server.sent.lock().unwrap().len() - 1;
    assert_eq!(answers, 0, "nobody was asked");
}

/// The reader has the answer in hand, but the start was ahead of it.
#[tokio::test]
async fn an_answer_counts_no_more_once_the_end_is_decided() {
    let (client, mut server, sink, may_end) = slow_to_end();
    server.fill(&sink).await;
    let blocked = sent(client.with(|mapper| mapper.say("m", "Full.".into()))).await;
    let mut call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    waits_on(&mut call).await;
    let answer = json!({ "id": 1, "result": { "turn": { "id": "turn-7" } } });
    server.print(&answer.to_string());
    // Time for the reader to wait behind the start.
    tokio::time::sleep(SOON).await;

    server.next().await;
    blocked.await;
    waits_on(&mut call).await;
    may_end.notify_one();
    let late = tokio::time::timeout(AT_ONCE, call).await;
    assert_eq!(late.expect("it is gone"), Err(CallError::TimedOut));
    let seen = server.until("exited").await;
    assert!(of_kind(&seen, "nativeTurn").is_empty(), "{seen:?}");
}

/// The engine takes what it was sent before a call returns ahead of the answer.
#[tokio::test]
async fn what_waited_for_an_answer_is_reported_ahead_of_it() {
    let turn = json!({ "turn": { "id": "turn-8" } });
    let refusal = CallError::Refused {
        message: "busy".into(),
    };
    for (answer, expected) in [
        (json!({ "id": 1, "result": turn }), Ok(turn)),
        (
            json!({ "id": 1, "error": { "message": "busy" } }),
            Err(refusal),
        ),
    ] {
        let (client, mut server, sink, _never) = slow_to_end();
        let started = json!({ "threadId": "thread-1", "turn": { "id": "turn-7" } });
        server.say("turn/started", started);
        assert_eq!(server.so_far().await, NOTHING, "it waits for the reply");
        server.fill(&sink).await;
        let mut call = sent(client.call("turn/start", json!({}), HANG_GUARD, Means::Turn)).await;
        server.print(&answer.to_string());
        let is_taken_in = async {
            while client.read(|mapper| mapper.running_turn().is_none()) {
                tokio::task::yield_now().await;
            }
        };
        let taken_in = tokio::time::timeout(HANG_GUARD, is_taken_in).await;
        taken_in.expect("the reader takes the answer in");
        // It has no room yet for what Codex began.
        let early = tokio::time::timeout(Duration::ZERO, &mut call).await;
        assert!(early.is_err(), "ahead of its events: {early:?}");

        let room = ["turnStarted", "nativeTurn"];
        for _ in room {
            server.next().await;
        }
        let answered = tokio::time::timeout(HANG_GUARD, call).await;
        assert_eq!(answered.expect("nothing holds it up"), expected);
        let mut seen = Vec::new();
        while let Ok(event) = server.events.try_recv() {
            seen.push(wire(&event));
        }
        let last = seen.split_off(seen.len() - room.len());
        let kinds = last.iter().map(|event| event["kind"].as_str().unwrap());
        assert_eq!(kinds.collect::<Vec<_>>(), room);
        assert_eq!(last[1]["nativeId"], "turn-7");
    }
}

/// Codex began it just before the start went out. The engine can end it with the words of the
/// exit, and they mustn't be about the start.
#[tokio::test]
async fn an_exit_beside_a_waiting_start_has_its_own_words_while_a_turn_runs() {
    for gives_up in [false, true] {
        let (client, mut server, _sink, may_end) = slow_to_end();
        let own = json!({ "threadId": "thread-1", "turn": { "id": "own-1" } });
        let begins = |mapper: &mut Mapper| {
            mapper.refused();
            mapper.handle(json!({ "method": "turn/started", "params": own }));
            mapper.starting(Access::Edit, Permission::AskAll);
        };
        client.with(begins).await;
        let (limit, error) = match gives_up {
            true => (SOON, CallError::TimedOut),
            false => (HANG_GUARD, CallError::Ended),
        };
        let mut call = sent(client.call("turn/start", json!({}), limit, Means::Turn)).await;
        if !gives_up {
            server.end();
        }
        tokio::select! {
            biased;
            early = &mut call => panic!("its process still runs: {early:?}"),
            () = server.is_ending() => {}
        }
        may_end.notify_one();
        assert_eq!(call.await, Err(error));
        let seen = server.until("exited").await;
        let said = seen.last().unwrap()["stderrTail"].as_str().unwrap();
        assert!(said.ends_with("the end hush-hush"), "{gives_up}: {said}");
    }
}

/// Nobody can tell whether it runs, so the process that may run it goes.
#[tokio::test]
async fn an_unanswered_turn_nobody_saw_ends_the_connection() {
    let (client, reader, mut server) = unanswered();
    let late = client
        .call("turn/start", json!({}), SOON, Means::Turn)
        .await;
    assert_eq!(late, Err(CallError::TimedOut));
    assert_eq!(*server.at_once.lock().unwrap(), Some(true), "it is gone");
    assert!(client.is_ended(), "nothing more is sent");
    let after = client
        .call("x", json!({}), HANG_GUARD, Means::Nothing)
        .await;
    assert_eq!(after, Err(CallError::Ended));
    assert_eq!(server.until("exited").await.len(), 1);
    tokio::time::timeout(HANG_GUARD, reader)
        .await
        .expect("the reader stops")
        .unwrap();
}

/// The engine reads events while it waits for a call, and far more than the sink holds can
/// come before the answer.
#[tokio::test]
async fn an_answer_behind_many_events_arrives() {
    const MANY: usize = 1_000;
    let flood = |message: &Value| {
        (message["method"] == "turn/steer").then(|| {
            let delta = ours(json!({ "itemId": "m", "delta": "x" }));
            let delta = json!({ "method": "item/agentMessage/delta", "params": delta });
            let mut lines = vec![delta; MANY];
            lines.extend(result(message, json!({ "turnId": "turn-1" })));
            lines
        })
    };
    let (mut codex, mut server) = open(editing(), flood).await;
    codex.start_turn(prompt(editing())).await.unwrap();
    let message = json!({ "type": "agentMessage", "id": "m", "text": "" });
    server.say("item/started", ours(json!({ "item": message })));
    server.so_far().await;
    let drain = async {
        for _ in 0..MANY {
            assert_eq!(server.next().await.unwrap()["kind"], "delta");
        }
    };
    let both = async { tokio::join!(codex.steer("s", "x", &[]), drain).0 };
    let steered = tokio::time::timeout(HANG_GUARD, both).await;
    steered.expect("nothing waits for ever").unwrap();
}

/// The app-server names its own folder, and the note goes with the open connection.
#[tokio::test]
async fn an_open_says_what_lets_commands_run_unasked() {
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join("rules")).unwrap();
    let inline = json!({ "hooks": { "PermissionRequest": [{}] } });
    let levels = &["askAll", "editFreely", "auto"][..];
    let editing = Access::Edit;
    // A file stays for the rows after it.
    for (access, file, config, layers, expected) in [
        // Nobody could look, so all of it may be there.
        (editing, "notes.md", json!({}), Value::Null, levels),
        (editing, "notes.md", json!({}), json!([]), &[]),
        (editing, "notes.md", inline, json!([]), levels),
        (editing, "hooks.json", json!({}), json!([]), levels),
        (Access::Plan, "hooks.json", json!({}), json!([]), &[]),
        (editing, "rules/default.rules", json!({}), json!([]), levels),
        (Access::Plan, "notes.md", json!({}), json!([]), &["plan"]),
    ] {
        std::fs::write(home.path().join(file), "").unwrap();
        let path = home.path().to_path_buf();
        let answer = move |message: &Value| match message["method"].as_str() {
            Some("initialize") => {
                let agent = "gitdesktop/0.177.4 (Windows)";
                let hello = json!({ "userAgent": agent, "codexHome": path });
                Some(result(message, hello))
            }
            Some("config/read") => {
                assert_eq!(message["params"]["includeLayers"], true);
                let reply = json!({ "config": config, "layers": layers });
                Some(result(message, reply))
            }
            _ => None,
        };
        let settings = turn_settings(access, Permission::EditFreely);
        let (opened, _server) = try_open(open_request(settings), answer).await;
        let (_codex, capabilities) = opened.unwrap();
        let said = capabilities.notes.iter();
        let said = said.filter(|note| note.text.contains("can run outside the sandbox"));
        let said: Vec<_> = said.map(|note| note.feature.as_str()).collect();
        assert_eq!(said, expected, "{access:?} {file}");
    }
}

/// The launcher shortens Codex's own PATH and gives commands the full one back where it fits.
#[tokio::test]
async fn a_path_that_stays_short_is_said() {
    let set = |name: &str| (name.to_string(), "C:/a".to_string());
    let back = "shell_environment_policy.set.PATH=\"C:/a;C:/b\"";
    let said = "GitDesktop couldn't give Codex's commands your full PATH, so they may not find programs from the Microsoft Store.";
    for (env, args, expected) in [
        (vec![set("TEMP")], vec![], vec![]),
        (vec![set("TEMP"), set("PATH")], vec!["-c", back], vec![]),
        (vec![set("TEMP"), set("PATH")], vec![], vec![said]),
    ] {
        let mut request = open_request(editing());
        request.launch.env = env;
        request.launch.args = args.into_iter().map(String::from).collect();
        let (opened, _server) = try_open(request, |_: &Value| None).await;
        let (_codex, capabilities) = opened.unwrap();
        let notes = capabilities.notes.iter().filter(|n| n.feature == "shell");
        let texts: Vec<&str> = notes.map(|note| note.text.as_str()).collect();
        assert_eq!(texts, expected);
    }
}

/// Codex can quote the config it was given.
#[tokio::test]
async fn no_error_shows_a_servers_secret() {
    let quotes = |message: &Value| {
        (message["method"] == "thread/start").then(|| refused(message, "bad env hush-hush here"))
    };
    let mut settings = editing();
    settings.mcp = vec![server("linear", "hush-hush")];
    let (opened, server) = try_open(open_request(settings), quotes).await;
    let error = opened.err().unwrap().to_string();
    assert!(error.contains("bad env [hidden] here"), "{error}");
    let config = &server.asked("thread/start")[0]["config"];
    assert_eq!(config["mcp_servers"]["linear"]["env"]["TOKEN"], "hush-hush");
}

// ----------------------------------------------------------------- a real process

/// Tells this test binary, run again, to play the app-server.
const PLAYS: &str = "GD_TEST_CODEX_SERVER";
const SNIPPET: &str = "GD_TEST_CODEX_SNIPPET";

/// It answers, starts a command of its own with the turn, and ignores the end of its input,
/// as Codex does while a command runs.
#[test]
#[ignore = "run by the test below"]
fn plays_the_app_server() {
    use std::io::{BufRead, Write};
    if std::env::var_os(PLAYS).is_none() {
        return;
    }
    let args: Vec<String> = std::env::args().collect();
    assert_eq!(args.last().map(String::as_str), Some("app-server"));
    assert!(
        !args.iter().any(|arg| arg.contains("hush")),
        "a secret in the arguments"
    );
    println!();
    for line in std::io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if message["method"] == "turn/start" {
            let snippet = std::env::var(SNIPPET).unwrap();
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
        let mut out = std::io::stdout();
        for reply in usual(&message, 1) {
            writeln!(out, "{reply}").unwrap();
        }
        out.flush().unwrap();
    }
    // Longer than any test waits, and an end all the same.
    std::thread::sleep(10 * HANG_GUARD);
}

fn real_launch(cwd: &Path, snippet: String) -> Launch {
    let args = [
        "--exact",
        "live::codex::tests::driver::plays_the_app_server",
    ];
    let args = args
        .into_iter()
        .chain(["--ignored", "--nocapture", "--test-threads=1"]);
    Launch {
        program: std::env::current_exe().unwrap(),
        args: args.map(str::to_string).collect(),
        env: vec![(PLAYS.into(), "1".into()), (SNIPPET.into(), snippet)],
        cwd: cwd.to_path_buf(),
        container: None,
    }
}

#[tokio::test]
async fn a_close_ends_a_command_codex_left_running() {
    use crate::proc_tree::test_support::{
        remove_when_free, started_within, wait_until, Holder, HostShell, Keeps,
    };
    let dir = tempfile::Builder::new()
        .prefix("gd-live-codex-")
        .tempdir()
        .unwrap();
    let holder = Holder::new(dir.path());
    #[cfg(windows)]
    let shell = HostShell::Cmd;
    #[cfg(unix)]
    let shell = HostShell::Sh;
    let mut settings = editing();
    settings.mcp = vec![server("linear", "hush-hush")];
    let mut request = open_request(settings.clone());
    // It holds none of the server's pipes, so only the kill can end it.
    request.launch = real_launch(dir.path(), holder.launch_snippet(shell, Keeps::Neither));
    let (sink, mut events) = DriverSink::channel();
    let opened = tokio::time::timeout(HANG_GUARD, Codex::open(request, sink)).await;
    let (mut codex, capabilities) = opened.expect("open returns").unwrap();
    assert!(capabilities.live);
    codex.start_turn(prompt(settings)).await.unwrap();
    // Taken before the close, which leaves what isn't read yet unread.
    for kind in ["nativeTurn", "nativeId"] {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        let event = event.expect("an event").expect("the events end too early");
        assert_eq!(wire(&event)["kind"], kind);
    }
    assert!(started_within(&holder, HANG_GUARD).await);
    assert!(holder.alive());

    let closed = tokio::time::timeout(HANG_GUARD, codex.close()).await;
    closed.expect("close returns");
    assert!(wait_until(|| !holder.alive(), HANG_GUARD));
    let after = tokio::time::timeout(HANG_GUARD, events.recv()).await;
    let after = after.expect("the events end");
    assert!(after.is_none(), "and no exit is reported");
    drop(holder);
    remove_when_free(dir);
}

/// The wrong reviewer could still allow something in the time an exit gets otherwise.
#[tokio::test]
async fn a_close_after_another_reviewer_gives_the_process_no_time() {
    use crate::proc_tree::test_support::remove_when_free;
    let dir = tempfile::Builder::new()
        .prefix("gd-live-codex-")
        .tempdir()
        .unwrap();
    let mut request = open_request(editing());
    request.launch = real_launch(dir.path(), "exit 0".into());
    let (sink, mut events) = DriverSink::channel();
    let opened = tokio::time::timeout(HANG_GUARD, Codex::open(request, sink)).await;
    let (mut codex, _) = opened.expect("open returns").unwrap();
    codex.start_turn(prompt(editing())).await.unwrap();
    // All it prints is read by then, so no closed pipe ends it.
    for kind in ["nativeTurn", "nativeId"] {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        let event = event.expect("an event").expect("the events end too early");
        assert_eq!(wire(&event)["kind"], kind);
    }
    let live = codex.0.as_ref().unwrap();
    // Held on to, so that only the close can end it.
    let process = live.process.clone().unwrap();
    let other = json!({ "method": SETTINGS, "params": reviewed_by("thread-1", "auto_review") });
    // Not as a line: the reader would end the process itself.
    live.client.with(|mapper| mapper.handle(other)).await;
    assert!(live.client.contradiction().is_some());

    // It is looked at once, and doesn't get to wait.
    let _ = tokio::time::timeout(Duration::ZERO, codex.close()).await;
    let exit = process.handle().wait(HANG_GUARD).await;
    assert!(exit.is_some(), "it still runs");
    remove_when_free(dir);
}

/// The engine takes the turn for over, and Codex may still work in it.
#[tokio::test]
async fn a_close_after_a_start_gave_up_gives_the_process_no_time() {
    use crate::proc_tree::test_support::remove_when_free;
    let dir = tempfile::Builder::new()
        .prefix("gd-live-codex-")
        .tempdir()
        .unwrap();
    // It doesn't answer the start for longer than this test waits.
    let busy = match cfg!(windows) {
        true => "ping -n 300 127.0.0.1 >nul",
        false => "sleep 300",
    };
    let mut request = open_request(editing());
    request.launch = real_launch(dir.path(), busy.into());
    let (sink, _events) = DriverSink::channel();
    let opened = tokio::time::timeout(HANG_GUARD, Codex::open(request, sink)).await;
    let (codex, _) = opened.expect("open returns").unwrap();
    let live = codex.0.as_ref().unwrap();
    // Held on to, so that only the close can end it.
    let (process, client) = (live.process.clone().unwrap(), live.client.clone());
    let call = sent(client.call("turn/start", json!({}), SOON, Means::Turn)).await;
    tokio::time::sleep(SOON * 2).await;
    // Nothing else runs from here to the close, or the reader would end the process itself.
    let _call = sent(call).await;
    assert!(client.is_ended(), "it has given up");

    // It is looked at once, and doesn't get to wait.
    let _ = tokio::time::timeout(Duration::ZERO, codex.close()).await;
    let exit = process.handle().wait(HANG_GUARD).await;
    assert!(exit.is_some(), "it still runs");
    remove_when_free(dir);
}
