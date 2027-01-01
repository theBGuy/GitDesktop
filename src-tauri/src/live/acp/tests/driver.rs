//! The driver against a scripted CLI, in memory.

use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;

use super::super::client::{CallError, Client, Incoming, Means, Outgoing};
use super::super::turn::call_error;
use super::super::Acp;
use super::*;
use crate::error::AppResult;
use crate::live::contract::{Capabilities, Conversation, Reply, Request};
use crate::live::driver::{Applied, DriverKind, DriverSink, Launch, OpenRequest, TurnInput};
use crate::live::process::ExitInfo;
use crate::proc_tree::test_support::HANG_GUARD;

/// The lines a scripted CLI prints.
struct Script(mpsc::UnboundedReceiver<String>);

impl Incoming for Script {
    async fn next(&mut self) -> Option<String> {
        self.0.recv().await
    }

    async fn exit(self) -> ExitInfo {
        ExitInfo {
            code: Some(3),
            stderr_tail: format!("sh-token {}the end hush-token", "x ".repeat(600)),
        }
    }
}

struct Server {
    /// Prints a line as the CLI; dropping it ends the process.
    lines: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    sent: Arc<Mutex<Vec<Value>>>,
    events: mpsc::Receiver<DriverEvent>,
}

impl Server {
    fn print(&self, line: &str) {
        let lines = self.lines.lock().unwrap();
        lines.as_ref().unwrap().send(line.into()).unwrap();
    }

    fn say(&self, message: Value) {
        self.print(&message.to_string());
    }

    fn update(&self, update: Value) {
        let params = json!({ "sessionId": SESSION, "update": update });
        self.say(json!({ "method": "session/update", "params": params }));
    }

    fn text(&self, text: &str) {
        let content = json!({ "type": "text", "text": text });
        self.update(json!({ "sessionUpdate": "agent_message_chunk", "content": content, "messageId": text }));
    }

    fn end(&self) {
        self.lines.lock().unwrap().take();
    }

    fn sent(&self) -> Vec<Value> {
        self.sent.lock().unwrap().clone()
    }

    /// The params of every request for `method` so far.
    fn asked(&self, method: &str) -> Vec<Value> {
        let asked = self.sent().into_iter().filter(|m| m["method"] == method);
        asked.map(|m| m["params"].clone()).collect()
    }

    fn methods(&self) -> Vec<String> {
        let sent = self.sent().into_iter();
        sent.filter_map(|m| m["method"].as_str().map(str::to_string))
            .collect()
    }

    /// Answers the newest prompt.
    fn answer_prompt(&self, reply: Value) {
        let prompts = self.sent().into_iter().rev();
        let prompt = prompts
            .into_iter()
            .find(|m| m["method"] == "session/prompt");
        self.say(json!({ "id": prompt.unwrap()["id"], "result": reply }));
    }

    async fn next(&mut self) -> Option<Value> {
        let event = tokio::time::timeout(HANG_GUARD, self.events.recv()).await;
        event.expect("an event or the end").map(|e| wire(&e))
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
}

type Answer = dyn FnMut(&Value) -> Option<Vec<Value>> + Send;

fn result(message: &Value, result: Value) -> Vec<Value> {
    vec![json!({ "id": message["id"], "result": result })]
}

fn refused(message: &Value, code: i64, text: &str) -> Vec<Value> {
    vec![json!({ "id": message["id"], "error": { "code": code, "message": text } })]
}

/// The options a CLI starts with, as `config` keeps them.
fn config(agent: Agent) -> Vec<(&'static str, String, Vec<&'static str>)> {
    if agent == Agent::Copilot {
        vec![
            (
                "mode",
                "modes#agent".into(),
                vec!["modes#agent", "modes#plan"],
            ),
            ("model", "own".into(), vec!["own", "big"]),
            ("reasoning_effort", "medium".into(), vec!["low", "medium"]),
            ("allow_all", "off".into(), vec!["on", "off"]),
        ]
    } else {
        vec![
            ("model", "own".into(), vec!["own", "big"]),
            ("thought_level", "high".into(), vec!["low", "high"]),
            ("mode", "default".into(), vec!["default", "accept-edits"]),
        ]
    }
}

fn shown(config: &[(&'static str, String, Vec<&'static str>)]) -> Value {
    let option = |(id, current, values): &(&str, String, Vec<&str>)| {
        let options: Vec<_> = values
            .iter()
            .map(|value| json!({ "value": value }))
            .collect();
        json!({ "id": id, "currentValue": current, "options": options })
    };
    config.iter().map(option).collect::<Vec<_>>().into()
}

/// A CLI that does what it is asked, except where `answer` has something to say.
fn scripted(
    agent: Agent,
    mut answer: Box<Answer>,
) -> (Script, mpsc::UnboundedSender<Outgoing>, Server, DriverSink) {
    let (lines, script) = mpsc::unbounded_channel();
    let (out, mut requests) = mpsc::unbounded_channel::<Outgoing>();
    let (sink, events) = DriverSink::channel();
    let server = Server {
        lines: Arc::new(Mutex::new(Some(lines))),
        sent: Arc::default(),
        events,
    };
    let (lines, sent) = (server.lines.clone(), server.sent.clone());
    let mut config = config(agent);
    let name = if agent == Agent::Copilot {
        "1.0.105"
    } else {
        "1.6.1"
    };
    tokio::spawn(async move {
        while let Some(next) = requests.recv().await {
            let line = next.done();
            let message: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(message["jsonrpc"], "2.0");
            let params = &message["params"];
            let mut usual = || match message["method"].as_str().unwrap_or_default() {
                "initialize" => result(
                    &message,
                    json!({ "protocolVersion": 1, "agentInfo": { "version": name },
                        "agentCapabilities": { "loadSession": true } }),
                ),
                "session/new" => result(
                    &message,
                    json!({ "sessionId": SESSION, "configOptions": shown(&config) }),
                ),
                "session/load" | "session/resume" => {
                    result(&message, json!({ "configOptions": shown(&config) }))
                }
                "session/set_config_option" => {
                    let option = config.iter_mut().find(|o| params["configId"] == o.0);
                    option.unwrap().1 = params["value"].as_str().unwrap().into();
                    result(&message, json!({ "configOptions": shown(&config) }))
                }
                _ => Vec::new(),
            };
            let replies = answer(&message).unwrap_or_else(&mut usual);
            // Before its replies, so whoever sees one finds the request here.
            sent.lock().unwrap().push(message.clone());
            let lines = lines.lock().unwrap();
            for reply in replies {
                if let Some(lines) = lines.as_ref() {
                    let _ = lines.send(reply.to_string());
                }
            }
        }
    });
    (Script(script), out, server, sink)
}

fn open_request(agent: Agent, settings: TurnSettings) -> OpenRequest {
    OpenRequest {
        driver: DriverKind::Acp,
        agent,
        launch: Launch {
            program: "cli".into(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: PathBuf::from("/elsewhere"),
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

async fn try_open(
    request: OpenRequest,
    answer: impl FnMut(&Value) -> Option<Vec<Value>> + Send + 'static,
) -> (AppResult<(Acp, Capabilities)>, Server) {
    let agent = request.agent;
    let (script, out, server, sink) = scripted(agent, Box::new(answer));
    let cli = Cli::of(agent).unwrap();
    let opened = Acp::connect(cli, request, sink, script, out, None);
    let opened = tokio::time::timeout(HANG_GUARD, opened).await;
    (opened.expect("open returns"), server)
}

async fn open(agent: Agent, settings: TurnSettings) -> (Acp, Server) {
    let (opened, server) = try_open(open_request(agent, settings), |_| None).await;
    let (driver, capabilities) = opened.unwrap();
    assert!(capabilities.live);
    (driver, server)
}

#[tokio::test]
async fn a_session_that_opens_tells_of_its_repositorys_hooks() {
    let repo = tempfile::tempdir().unwrap();
    std::fs::create_dir(repo.path().join(".git")).unwrap();
    std::fs::create_dir(repo.path().join(".agents")).unwrap();
    for there in [false, true] {
        if there {
            std::fs::write(repo.path().join(".agents").join("hooks.json"), "{}").unwrap();
        }
        let mut settings = turn_settings(Access::Edit, Permission::EditFreely);
        settings.cwd = repo.path().to_path_buf();
        let request = open_request(Agent::Antigravity, settings);
        let (opened, _cli) = try_open(request, |_| None).await;
        let (driver, capabilities) = opened.unwrap();
        let said = "This repository's hooks run without asking.";
        let told = capabilities.notes.iter().any(|note| note.text == said);
        assert_eq!(told, there);
        driver.close().await;
    }
}

fn input(settings: TurnSettings) -> TurnInput {
    TurnInput {
        turn_id: "turn".into(),
        text: "Do it".into(),
        attachments: Vec::new(),
        held_files: Vec::new(),
        settings,
        instructions: None,
        when_flagged: Default::default(),
    }
}

fn texts(prompt: &Value) -> Vec<&str> {
    let blocks = prompt["prompt"].as_array().unwrap().iter();
    blocks
        .map(|block| block["text"].as_str().unwrap())
        .collect()
}

fn done_reply() -> Value {
    json!({ "stopReason": "end_turn" })
}

/// Everything set by `session/set_config_option`, in order.
fn changes(server: &Server) -> Vec<(String, String)> {
    let asked = server.asked("session/set_config_option").into_iter();
    let text = |value: &Value| value.as_str().unwrap().to_string();
    asked
        .map(|p| (text(&p["configId"]), text(&p["value"])))
        .collect()
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    let list = list.iter();
    list.map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

// ----------------------------------------------------------------- edits

/// The reader looks each path up on the disk before it says yes or shows a card.
#[tokio::test]
async fn an_edit_goes_by_the_real_place() {
    use crate::live::places::test_support::Folder;
    for agent in [Agent::Copilot, Agent::Antigravity] {
        let folder = Folder::new();
        let own = match agent {
            Agent::Copilot => ".github/hooks",
            _ => ".agents",
        };
        std::fs::create_dir_all(folder.0.path().join("app").join(own)).unwrap();
        folder.link("app/inner", &format!("app/{own}"));
        folder.link("app/away", "other");
        let mut settings = editing();
        settings.cwd = folder.app().into();
        let (mut driver, mut cli) = open(agent, settings.clone()).await;
        driver.start_turn(input(settings)).await.unwrap();
        cli.next().await;
        let outside = "This is outside the session's folder.";
        let runs = "What this file says can make programs run on your computer.";
        let mut asked = vec![
            ("note.txt", None),
            ("src/new/a.txt", None),
            ("NOTE.TXT", None),
            ("inner/a.json", Some(runs)),
            ("away/o.txt", Some(outside)),
            ("../other/o.txt", Some(outside)),
        ];
        let own = own.to_uppercase();
        let shouted = format!("{own}/a.json");
        asked.push((&shouted, Some(runs)));
        #[cfg(windows)]
        let short = folder.short_name("app/opencode.json");
        #[cfg(windows)]
        if let Some(short) = &short {
            asked.push((short, Some(runs)));
        }
        for (at, (path, why)) in asked.into_iter().enumerate() {
            let path = folder.0.path().join("app").join(path);
            let call = json!({ "toolCallId": format!("t{at}"), "kind": "edit", "locations": [{ "path": path }] });
            let options = json!([{ "optionId": "y", "kind": "allow_once" }, { "optionId": "n", "kind": "reject_once" }]);
            let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options });
            let wire = 100 + at;
            cli.say(
                json!({ "id": wire, "method": "session/request_permission", "params": params }),
            );
            // Said after it, so shown after it.
            cli.text(&format!("after {at}"));
            let events = cli.until("item").await;
            let shown = of_kind(&events, "request");
            let answers = cli.sent().into_iter().filter(|m| m["id"] == wire);
            let answers: Vec<Value> = answers.filter(|m| m["method"].is_null()).collect();
            match why {
                None => {
                    assert!(shown.is_empty(), "{path:?}");
                    let yes = json!({ "outcome": { "outcome": "selected", "optionId": "y" } });
                    assert_eq!(answers[0]["result"], yes, "{path:?}");
                }
                Some(why) => {
                    assert_eq!(shown[0]["request"]["why"], why, "{path:?}");
                    assert!(answers.is_empty(), "{path:?}");
                }
            }
        }
        drop(driver);
    }
}

// ----------------------------------------------------------------- opening

#[tokio::test]
async fn a_new_conversation() {
    let mut settings = editing();
    settings.mcp = vec![server("a")];
    let (mut copilot, mut cli) = open(Agent::Copilot, settings.clone()).await;
    let hello = &cli.asked("initialize")[0];
    assert_eq!(hello["protocolVersion"], 1);
    assert_eq!(
        hello["clientCapabilities"],
        json!({ "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false, "elicitation": { "form": {} } })
    );
    // Copilot drops a server it gets this way without a word.
    assert_eq!(
        cli.asked("session/new")[0],
        json!({ "cwd": work_folder(), "mcpServers": [] })
    );
    assert_eq!(changes(&cli), pairs(&[("mode", "modes#agent")]));
    copilot.start_turn(input(settings.clone())).await.unwrap();
    assert_eq!(
        texts(&cli.asked("session/prompt")[0]),
        ["Be brief.", "Do it"]
    );
    assert_eq!(
        cli.next().await.unwrap(),
        json!({ "kind": "nativeId", "id": SESSION, "replaces": false })
    );
    assert!(
        copilot.start_turn(input(settings.clone())).await.is_err(),
        "one at a time"
    );
    cli.answer_prompt(done_reply());
    cli.until("turnDone").await;
    copilot.start_turn(input(settings.clone())).await.unwrap();
    assert_eq!(texts(&cli.asked("session/prompt")[1]), ["Do it"]);

    let (_agy, cli) = open(Agent::Antigravity, settings).await;
    assert_eq!(cli.asked("session/new")[0]["mcpServers"][0]["name"], "a");
}

/// A cancelled message may never have been read, instructions and all.
#[tokio::test]
async fn instructions_go_again_after_a_turn_that_was_cut_off() {
    let (mut copilot, mut cli) = open(Agent::Copilot, editing()).await;
    for expected in [vec!["Be brief.", "Do it"], vec!["Be brief.", "Do it"]] {
        copilot.start_turn(input(editing())).await.unwrap();
        assert_eq!(texts(cli.asked("session/prompt").last().unwrap()), expected);
        copilot.interrupt().await.unwrap();
        cli.answer_prompt(json!({ "stopReason": "cancelled" }));
        cli.until("turnDone").await;
    }
    let mut switched = input(editing());
    switched.instructions = Some("Now edit.".into());
    copilot.start_turn(switched).await.unwrap();
    assert_eq!(
        texts(&cli.asked("session/prompt")[2]),
        ["Now edit.", "Do it"]
    );
    cli.answer_prompt(done_reply());
    cli.until("turnDone").await;
    copilot.start_turn(input(editing())).await.unwrap();
    assert_eq!(texts(&cli.asked("session/prompt")[3]), ["Do it"]);
}

fn earlier(agent: Agent, settings: TurnSettings) -> OpenRequest {
    let mut request = open_request(agent, settings);
    request.conversation.native_id = Some(SESSION.into());
    request
}

/// It starts in a folder of its own, so nothing but this text says where the repository is.
#[tokio::test]
async fn copilot_is_told_where_the_repository_is() {
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(repo.path().join("AGENTS.md"), "x").unwrap();
    let mut settings = turn_settings(Access::Plan, Permission::EditFreely);
    settings.cwd = repo.path().into();
    let start = work_folder().join("start");
    for resumed in [false, true] {
        let mut request = match resumed {
            true => earlier(Agent::Copilot, settings.clone()),
            false => open_request(Agent::Copilot, settings.clone()),
        };
        request.launch.cwd = start.clone();
        let (opened, mut cli) = try_open(request, |_| None).await;
        let mut copilot = opened.unwrap().0;
        let method = if resumed {
            "session/load"
        } else {
            "session/new"
        };
        assert_eq!(cli.asked(method)[0]["cwd"], json!(start));
        copilot.start_turn(input(settings.clone())).await.unwrap();
        let prompt = &cli.asked("session/prompt")[0];
        let sent = texts(prompt);
        let named = |path: &std::path::Path| sent[0].contains(&*path.to_string_lossy());
        assert!(named(repo.path()), "{sent:?}");
        assert_eq!(named(&repo.path().join("AGENTS.md")), !resumed, "{sent:?}");
        assert_eq!(sent.last().copied(), Some("Do it"));
        cli.answer_prompt(done_reply());
        cli.until("turnDone").await;
        copilot.start_turn(input(settings.clone())).await.unwrap();
        let again = &cli.asked("session/prompt")[1];
        assert_eq!(texts(again), ["Do it"], "said once");
    }
}

#[tokio::test]
async fn an_earlier_conversation() {
    for (agent, method, options) in [
        (
            Agent::Copilot,
            "session/load",
            [
                ("model", "big"),
                ("reasoning_effort", "low"),
                ("mode", "modes#agent"),
            ],
        ),
        (
            Agent::Antigravity,
            "session/resume",
            [
                ("model", "big"),
                ("thought_level", "low"),
                ("mode", "default"),
            ],
        ),
    ] {
        let mut settings = editing();
        settings.model = "big".into();
        settings.effort = "low".into();
        let replay = move |message: &Value| {
            let told = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "old" } });
            let told = json!({ "method": "session/update", "params": { "sessionId": SESSION, "update": told } });
            let reply = json!({ "id": message["id"], "result": { "configOptions": shown(&config(agent)) } });
            (message["method"] == method).then(|| vec![told, reply])
        };
        let (opened, mut cli) = try_open(earlier(agent, settings.clone()), replay).await;
        let mut driver = opened.unwrap().0;
        assert_eq!(cli.asked(method)[0]["sessionId"], SESSION);
        // Antigravity forgets all three on a resume.
        assert_eq!(changes(&cli), pairs(&options), "{agent:?}");
        driver.start_turn(input(settings)).await.unwrap();
        assert_eq!(texts(&cli.asked("session/prompt")[0]), ["Do it"]);
        cli.text("new");
        cli.answer_prompt(done_reply());
        let events = cli.until("turnDone").await;
        assert_eq!(events[0]["item"]["text"], "new", "{events:?}");
    }
}

#[tokio::test]
async fn a_conversation_that_is_gone() {
    for agent in [Agent::Copilot, Agent::Antigravity] {
        let (opened, mut cli) = try_open(earlier(agent, editing()), |message| {
            match message["method"].as_str() {
                Some("session/load") => Some(refused(message, -32002, "Session not found: x")),
                Some("session/resume") => Some(refused(
                    message,
                    -32603,
                    "Failed to read session x; retry, or load it with session/load",
                )),
                _ => None,
            }
        })
        .await;
        let mut driver = opened.unwrap().0;
        let id = cli.next().await.unwrap();
        assert_eq!(
            id,
            json!({ "kind": "nativeId", "id": SESSION, "replaces": true })
        );
        let fresh = cli.next().await.unwrap();
        assert_eq!(fresh["kind"], "fresh");
        let name = Cli::of(agent).unwrap().name;
        let reason = fresh["reason"].as_str().unwrap();
        assert!(
            reason.contains(&format!("the earlier {name} conversation")),
            "{reason}"
        );
        driver.start_turn(input(editing())).await.unwrap();
        assert_eq!(
            texts(&cli.asked("session/prompt")[0]),
            ["Be brief.", "Do it"]
        );
        cli.answer_prompt(done_reply());
        assert_eq!(cli.until("turnDone").await.len(), 1);
    }
}

#[tokio::test]
async fn a_resume_that_fails_keeps_the_conversation() {
    for (agent, method, code, text) in [
        (Agent::Copilot, "session/load", -32603, "disk"),
        (Agent::Antigravity, "session/resume", -32603, "disk"),
        (Agent::Antigravity, "session/load", -32603, "disk"),
        (
            Agent::Copilot,
            "session/load",
            -32000,
            "Authentication required",
        ),
    ] {
        let (opened, mut cli) = try_open(earlier(agent, editing()), move |message| {
            if message["method"] == method {
                Some(refused(message, code, text))
            } else if message["method"] == "session/resume" {
                Some(refused(message, -32603, "Failed to read session x"))
            } else {
                None
            }
        })
        .await;
        let error = opened.err().expect("an error").to_string();
        if code == -32000 {
            assert_eq!(
                error,
                "Copilot isn't signed in. Run \"copilot login\" in a terminal, then try again."
            );
        } else {
            assert_eq!(error, "disk");
        }
        assert!(cli.asked("session/new").is_empty());
        assert_eq!(cli.next().await, None, "nothing is reported");
    }
}

/// Antigravity's load may read what its resume couldn't.
#[tokio::test]
async fn a_resume_that_a_load_makes_good() {
    let (opened, mut cli) = try_open(earlier(Agent::Antigravity, editing()), |message| {
        (message["method"] == "session/resume")
            .then(|| refused(message, -32603, "Failed to read session x; retry"))
    })
    .await;
    let driver = opened.unwrap().0;
    assert!(cli.asked("session/new").is_empty());
    driver.close().await;
    assert_eq!(cli.next().await, None);
}

#[tokio::test]
async fn what_cant_run_live() {
    let hello = |version: &str, protocol: u64, load: bool| {
        json!({ "protocolVersion": protocol, "agentInfo": { "version": version },
            "agentCapabilities": { "loadSession": load } })
    };
    for (agent, reply) in [
        (Agent::Copilot, Some(hello("1.0.104", 1, true))),
        (Agent::Antigravity, Some(hello("1.6.0", 1, true))),
        (Agent::Copilot, Some(hello("1.0.105", 2, true))),
        (Agent::Copilot, Some(hello("1.0.105", 1, false))),
        (Agent::Copilot, None),
    ] {
        let what = format!("{agent:?} {reply:?}");
        // Only one that never answers the question fails where the runner can't take over.
        let settings = match reply {
            Some(_) => editing(),
            None => turn_settings(Access::Edit, Permission::Full),
        };
        let (opened, mut cli) = try_open(open_request(agent, settings), move |message| {
            (message["method"] == "initialize").then(|| {
                let mut lines = vec![json!({ "id": 1, "method": "fs/read", "params": {} })];
                lines.extend(match &reply {
                    Some(reply) => result(message, reply.clone()),
                    None => refused(message, -32603, "no"),
                });
                lines
            })
        })
        .await;
        let (mut driver, capabilities) = opened.unwrap();
        assert!(!capabilities.live, "{what}");
        assert!(driver.start_turn(input(editing())).await.is_err());
        assert!(driver.interrupt().await.is_err());
        assert!(driver.configure(&editing()).await.is_err());
        assert_eq!(cli.methods(), ["initialize"], "{what}");
        assert_eq!(cli.next().await, None, "{what}");
    }
}

/// The runner that takes over can't ask, so a session that asks never gets it.
#[tokio::test]
async fn a_start_that_fails_never_loosens_the_permission() {
    let refuses = |message: &Value| Some(refused(message, -32603, "no"));
    for (agent, name) in [
        (Agent::Copilot, "Copilot"),
        (Agent::Antigravity, "Antigravity"),
    ] {
        for permission in [Permission::EditFreely, Permission::AskAll] {
            let settings = turn_settings(Access::Edit, permission);
            let (opened, _cli) = try_open(open_request(agent, settings), refuses).await;
            assert_eq!(
                opened.err().expect("an error").to_string(),
                format!("{name} didn't start as a live session. Try again.")
            );
        }
    }
}

/// Never "too old": the one-shot runner offers only looser permissions.
#[tokio::test]
async fn a_version_that_cant_be_read() {
    for info in [
        json!({ "version": "" }),
        json!({ "version": "new" }),
        Value::Null,
    ] {
        let (opened, _cli) = try_open(open_request(Agent::Copilot, editing()), move |message| {
            let hello = json!({ "protocolVersion": 1, "agentInfo": info,
                "agentCapabilities": { "loadSession": true } });
            (message["method"] == "initialize").then(|| result(message, hello))
        })
        .await;
        assert_eq!(
            opened.err().expect("an error").to_string(),
            "Copilot didn't say which version it is. Try again."
        );
    }
}

/// Decided before anything starts, so the program isn't even looked for.
#[tokio::test]
async fn what_isnt_started_at_all() {
    let mut container = open_request(Agent::Copilot, editing());
    container.launch.container = Some("box".into());
    let read_only =
        |agent, access| open_request(agent, turn_settings(access, Permission::EditFreely));
    for request in [
        container,
        read_only(Agent::Copilot, Access::Plan),
        read_only(Agent::Copilot, Access::Research),
        read_only(Agent::Antigravity, Access::Plan),
        open_request(Agent::Antigravity, editing()),
    ] {
        let (sink, mut events) = DriverSink::channel();
        let (mut driver, capabilities) = Acp::open(request, sink).await.unwrap();
        assert!(!capabilities.live);
        assert!(driver.interrupt().await.is_err());
        assert_eq!(events.recv().await, None);
    }
    // With all the rules it needs, but started where the repository's hooks are.
    let home = tempfile::tempdir().unwrap();
    let file = super::super::cli::rules_file(home.path());
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let rules = crate::agy::agy_settings_json(crate::agy::AgyAccess::RepoRead);
    std::fs::write(file, rules).unwrap();
    let empty = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join("repo")).unwrap();
    for (cwd, starts) in [
        (empty.path().into(), true),
        (home.path().join("repo"), false),
    ] {
        let mut request = read_only(Agent::Antigravity, Access::Plan);
        request.settings.cwd = home.path().join("repo");
        let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let own = home.path().to_string_lossy().into_owned();
        request.launch.env = vec![(name.into(), own)];
        request.launch.program = "gd-no-such-program".into();
        request.launch.cwd = cwd;
        let (sink, _events) = DriverSink::channel();
        // The one that may start gets as far as looking for its program.
        assert_eq!(Acp::open(request, sink).await.is_err(), starts);
    }
    // Copilot needs no rules of ours in a home, but the same kind of folder.
    let repo = home.path().join("repo");
    let below = repo.join("below");
    std::fs::create_dir_all(&below).unwrap();
    for access in [Access::Plan, Access::Research] {
        for (cwd, starts) in [
            (empty.path().to_path_buf(), true),
            (repo.clone(), false),
            (below.clone(), false),
            (home.path().to_path_buf(), false),
            (home.path().join("missing"), false),
        ] {
            let mut request = read_only(Agent::Copilot, access);
            request.settings.cwd = repo.clone();
            request.launch.program = "gd-no-such-program".into();
            request.launch.cwd = cwd.clone();
            let (sink, _events) = DriverSink::channel();
            assert_eq!(Acp::open(request, sink).await.is_err(), starts, "{cwd:?}");
        }
    }
    let auto = turn_settings(Access::Edit, Permission::Auto);
    let (sink, _events) = DriverSink::channel();
    assert!(Acp::open(open_request(Agent::Copilot, auto), sink)
        .await
        .is_err());
}

// ----------------------------------------------------------------- settings

#[tokio::test]
async fn a_permission_that_doesnt_take() {
    // Says yes to everything and changes nothing.
    let stuck = |agent: Agent, start: &'static [(&'static str, &'static str)]| {
        move |message: &Value| {
            let mut config = config(agent);
            for (id, value) in start {
                config.iter_mut().find(|o| o.0 == *id).unwrap().1 = value.to_string();
            }
            let method = message["method"].as_str().unwrap_or_default();
            let options = json!({ "sessionId": SESSION, "configOptions": shown(&config) });
            matches!(method, "session/new" | "session/set_config_option")
                .then(|| result(message, options))
        }
    };
    let full = turn_settings(Access::Edit, Permission::Full);
    for (agent, settings, start) in [
        (Agent::Copilot, editing(), &[("allow_all", "on")][..]),
        (Agent::Copilot, editing(), &[("mode", "modes#plan")]),
        (Agent::Copilot, full, &[]),
        (Agent::Antigravity, editing(), &[("mode", "accept-edits")]),
    ] {
        let (opened, cli) = try_open(open_request(agent, settings), stuck(agent, start)).await;
        let error = opened.err().expect("an error").to_string();
        let name = Cli::of(agent).unwrap().name;
        assert_eq!(
            error,
            format!("{name} didn't switch to the permission you picked, so nothing was sent.")
        );
        assert!(cli.asked("session/prompt").is_empty());
    }
}

#[tokio::test]
async fn a_permission_that_moved_by_itself_is_set_back() {
    for (option, to, back) in [
        ("allow_all", "on", "off"),
        ("mode", "modes#plan", "modes#agent"),
    ] {
        let (mut copilot, cli) = open(Agent::Copilot, editing()).await;
        let mut moved = config(Agent::Copilot);
        moved.iter_mut().find(|o| o.0 == option).unwrap().1 = to.into();
        let options = shown(&moved);
        cli.update(json!({ "sessionUpdate": "config_option_update", "configOptions": options }));
        while copilot.0.as_ref().unwrap().current(option).as_deref() != Some(to) {
            tokio::task::yield_now().await;
        }
        copilot.start_turn(input(editing())).await.unwrap();
        assert_eq!(changes(&cli)[1..], pairs(&[(option, back)]));
        let order = cli.methods();
        assert_eq!(order.last().unwrap(), "session/prompt");
    }
}

#[tokio::test]
async fn full_access_of_each() {
    let full = turn_settings(Access::Edit, Permission::Full);
    let (_copilot, cli) = open(Agent::Copilot, full.clone()).await;
    assert_eq!(
        changes(&cli),
        pairs(&[("mode", "modes#agent"), ("allow_all", "on")])
    );
    let (_agy, cli) = open(Agent::Antigravity, full).await;
    assert_eq!(changes(&cli), pairs(&[("mode", "default")]));
}

#[tokio::test]
async fn settings_that_change() {
    let (mut agy, mut cli) = open(Agent::Antigravity, editing()).await;
    let before = changes(&cli).len();
    let mut next = editing();
    next.model = "big".into();
    next.effort = "low".into();
    next.permission = Permission::AskAll;
    assert_eq!(agy.configure(&next).await.unwrap(), Applied::Now);
    assert_eq!(
        changes(&cli)[before..],
        pairs(&[("model", "big"), ("thought_level", "low"),])
    );
    agy.start_turn(input(next.clone())).await.unwrap();
    assert_eq!(changes(&cli).len(), before + 2, "nothing is set twice");
    // While it runs, and back to what the CLI had by itself.
    assert_eq!(agy.configure(&editing()).await.unwrap(), Applied::NextTurn);
    let mut moved = editing();
    moved.cwd = "elsewhere".into();
    assert_eq!(agy.configure(&moved).await.unwrap(), Applied::Reopen);
    assert_eq!(changes(&cli).len(), before + 2);
    cli.answer_prompt(done_reply());
    cli.until("turnDone").await;
    assert!(
        agy.start_turn(input(moved)).await.is_err(),
        "needs a reopen"
    );
    agy.start_turn(input(editing())).await.unwrap();
    assert_eq!(
        changes(&cli)[before + 2..],
        pairs(&[("model", "own"), ("thought_level", "high")])
    );
    assert_eq!(cli.asked("session/prompt").len(), 2);
    let auto = turn_settings(Access::Edit, Permission::Auto);
    assert!(agy.configure(&auto).await.is_err());
}

#[tokio::test]
async fn a_model_or_an_effort_that_isnt_there() {
    let mut settings = editing();
    settings.model = "none".into();
    let (opened, _) = try_open(open_request(Agent::Copilot, settings), |_| None).await;
    let error = opened.err().expect("an error").to_string();
    assert_eq!(
        error,
        "Copilot doesn't offer the model \"none\". Pick another one."
    );

    let mut settings = editing();
    settings.effort = "max".into();
    let (mut copilot, mut cli) = open(Agent::Copilot, settings.clone()).await;
    let note = cli.next().await.unwrap();
    assert_eq!(note["code"], "effortIgnored");
    let efforts = |cli: &Server| {
        changes(cli)
            .iter()
            .filter(|c| c.0 == "reasoning_effort")
            .count()
    };
    assert_eq!(efforts(&cli), 0, "no neighbouring level");
    copilot.start_turn(input(settings)).await.unwrap();
    let next = cli.next().await.unwrap();
    assert_eq!(next["kind"], "nativeId", "said once");

    // Offered, but refused for this model.
    let mut settings = editing();
    settings.effort = "low".into();
    let (opened, mut cli) = try_open(open_request(Agent::Copilot, settings), |message| {
        (message["params"]["configId"] == "reasoning_effort")
            .then(|| refused(message, -32602, "This model does not support it."))
    })
    .await;
    assert!(opened.is_ok());
    assert_eq!(cli.next().await.unwrap()["code"], "effortIgnored");
}

/// The note says that Copilot uses its own, so the level picked before must not stay on.
#[tokio::test]
async fn an_effort_that_isnt_taken_ends_the_one_before() {
    let mut settings = editing();
    settings.effort = "low".into();
    let (mut copilot, mut cli) = open(Agent::Copilot, settings.clone()).await;
    settings.effort = "max".into();
    assert_eq!(copilot.configure(&settings).await.unwrap(), Applied::Now);
    assert_eq!(cli.next().await.unwrap()["code"], "effortIgnored");
    let live = copilot.0.as_ref().unwrap();
    assert_eq!(live.current("reasoning_effort").as_deref(), Some("medium"));
}

// ----------------------------------------------------------------- turns

#[tokio::test]
async fn a_message_into_the_running_turn() {
    let (mut agy, cli) = open(Agent::Antigravity, editing()).await;
    assert!(agy.steer("s", "x", &[]).await.is_err(), "nothing runs");
    agy.start_turn(input(editing())).await.unwrap();
    agy.steer("s", "And this", &[]).await.unwrap();
    assert_eq!(texts(&cli.asked("session/prompt")[1]), ["And this"]);
    assert!(agy.steer("s", " /plan now", &[]).await.is_err());
    agy.interrupt().await.unwrap();
    assert!(agy.steer("s", "x", &[]).await.is_err(), "it is stopping");
    assert_eq!(cli.asked("session/prompt").len(), 2);

    let (mut copilot, cli) = open(Agent::Copilot, editing()).await;
    copilot.start_turn(input(editing())).await.unwrap();
    assert!(copilot.steer("s", "And this", &[]).await.is_err());
    assert_eq!(cli.asked("session/prompt").len(), 1);
    cli.end();
}

/// The turn can end between the user's press and the write.
#[tokio::test]
async fn a_message_for_a_turn_that_has_just_ended() {
    let (mut agy, mut cli) = open(Agent::Antigravity, editing()).await;
    agy.start_turn(input(editing())).await.unwrap();
    cli.answer_prompt(done_reply());
    cli.until("turnDone").await;
    let client = agy.0.as_ref().unwrap().client.clone();
    let block = json!({ "type": "text", "text": "And this" });
    let sent = client.prompt(vec![block], Some("s")).await;
    assert_eq!(sent, Err(CallError::NoTurn));
    assert_eq!(cli.asked("session/prompt").len(), 1);
    assert!(!client.read(Mapper::is_running));
    let error = agy.steer("s", "x", &[]).await.unwrap_err().to_string();
    assert_eq!(error, "Antigravity has no turn that can take a message.");
}

/// It would hold the open up until its limit.
#[tokio::test]
async fn a_question_while_it_opens() {
    let (opened, mut cli) = try_open(open_request(Agent::Antigravity, editing()), |message| {
        let form = json!({ "requestId": 2, "mode": "form", "requestedSchema": {} });
        let ask = json!({ "id": "q", "method": "elicitation/create", "params": form });
        let opened =
            json!({ "sessionId": SESSION, "configOptions": shown(&config(Agent::Antigravity)) });
        if message["method"] == "session/new" {
            return Some(vec![ask]);
        }
        // It opens once it has its answer.
        (message["id"] == "q").then(|| vec![json!({ "id": 2, "result": opened })])
    })
    .await;
    assert!(opened.is_ok());
    let sent = cli.sent().into_iter().find(|m| m["id"] == "q").unwrap();
    assert_eq!(sent["result"], json!({ "action": "decline" }));
    assert_eq!(cli.next().await.unwrap()["code"], "declinedUnknown");
}

#[tokio::test]
async fn a_command_of_the_clis_own() {
    let (mut copilot, cli) = open(Agent::Copilot, editing()).await;
    let mut slash = input(editing());
    slash.text = "  /Allow-All on".into();
    let error = copilot.start_turn(slash).await.unwrap_err().to_string();
    assert_eq!(
        error,
        "invalid argument: \"/Allow-All\" can't be used here. Change it with the controls under the message instead."
    );
    assert!(cli.asked("session/prompt").is_empty());
}

#[tokio::test]
async fn an_attachment_that_is_gone_sends_nothing() {
    let (mut copilot, cli) = open(Agent::Copilot, editing()).await;
    let mut turn = input(editing());
    turn.attachments = vec!["/no/such/file".into()];
    assert!(copilot.start_turn(turn).await.is_err());
    assert!(cli.asked("session/prompt").is_empty());
    copilot.start_turn(input(editing())).await.unwrap();
}

#[tokio::test]
async fn stop_while_a_request_is_open() {
    let (mut copilot, mut cli) = open(Agent::Copilot, editing()).await;
    copilot.start_turn(input(editing())).await.unwrap();
    let call = json!({ "toolCallId": "t", "kind": "execute", "rawInput": { "command": "x" } });
    let options = json!([{ "optionId": "a", "kind": "allow_once" }]);
    let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options });
    cli.say(json!({ "id": 0, "method": "session/request_permission", "params": params }));
    let events = cli.until("request").await;
    let request = &events.last().unwrap()["request"];
    let request: Request = serde_json::from_value(request.clone()).unwrap();
    copilot.interrupt().await.unwrap();
    // The user's answer comes too late.
    let yes = Reply::Approve {
        option_id: "once".into(),
    };
    copilot.reply(&request, &yes).await.unwrap();
    cli.answer_prompt(done_reply());
    let events = cli.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "stopped");
    assert!(of_kind(&events, "requestGone").is_empty());
    let sent = cli.sent();
    let [cancel, answer] = &sent[sent.len() - 2..] else {
        panic!("{sent:?}")
    };
    assert_eq!(cancel["method"], "session/cancel");
    assert_eq!(answer["result"]["outcome"]["outcome"], "cancelled");
}

#[tokio::test]
async fn what_this_protocol_cant_do() {
    let (mut agy, _cli) = open(Agent::Antigravity, editing()).await;
    assert!(agy.stop_item("t").await.is_err());
    assert_eq!(agy.fork(None).await.unwrap(), None);
    assert!(!agy.rewind(None).await.unwrap());
}

// ----------------------------------------------------------------- the connection

#[tokio::test]
async fn a_dropped_call_leaves_no_entry() {
    let (opened, cli) = try_open(open_request(Agent::Antigravity, editing()), |message| {
        (message["params"]["value"] == "big").then(Vec::new)
    })
    .await;
    let mut agy = opened.unwrap().0;
    let mut next = editing();
    next.model = "big".into();
    {
        let mut call = std::pin::pin!(agy.configure(&next));
        while !changes(&cli).contains(&("model".into(), "big".into())) {
            assert!(futures_now(call.as_mut()).await.is_none());
        }
    }
    let live = agy.0.as_ref().unwrap();
    assert_eq!(live.client.waiting_calls(), 0);
    // Its late answer goes nowhere.
    cli.say(json!({ "id": 99, "result": {} }));
    cli.say(json!({ "id": cli.sent().last().unwrap()["id"], "result": {} }));
    assert_eq!(agy.configure(&editing()).await.unwrap(), Applied::Now);
}

/// Polls `call` once and lets the others run.
async fn futures_now<F: std::future::Future>(call: std::pin::Pin<&mut F>) -> Option<F::Output> {
    tokio::select! {
        biased;
        output = call => Some(output),
        () = tokio::task::yield_now() => None,
    }
}

#[tokio::test]
async fn a_cli_that_doesnt_answer() {
    let cli = Cli::of(Agent::Copilot).unwrap();
    let (out, _queue) = mpsc::unbounded_channel();
    let (sink, _events) = DriverSink::channel();
    let client = Client::new(Mapper::new(cli, &editing(), Secrets::default()), out, sink);
    let limit = Duration::from_millis(20);
    let called = client.call("initialize", json!({}), limit, Means::Nothing);
    assert_eq!(called.await, Err(CallError::TimedOut));
    assert_eq!(client.waiting_calls(), 0);
    let text = call_error(cli, &CallError::TimedOut);
    assert_eq!(text, "Copilot didn't answer in time.");
}

#[tokio::test]
async fn the_process_ends_with_everything_open() {
    let (opened, mut cli) = try_open(
        {
            let mut settings = editing();
            settings.mcp = vec![server("a")];
            open_request(Agent::Antigravity, settings)
        },
        |message| (message["params"]["value"] == "big").then(Vec::new),
    )
    .await;
    let mut agy = opened.unwrap().0;
    let mut settings = editing();
    settings.mcp = vec![server("a")];
    agy.start_turn(input(settings.clone())).await.unwrap();
    cli.text("half");
    cli.print("");
    cli.print("not json");
    cli.print("[1]");
    cli.print(r#"{"jsonrpc":"2.0","method":"session/upd"#);
    cli.end();
    let mut events = cli.until("exited").await;
    let exited = events.pop().unwrap();
    assert_eq!(
        exited,
        json!({ "kind": "exited", "code": 3,
            "stderrTail": format!("[hidden] {}the end [hidden]", "x ".repeat(600)) })
    );
    assert!(
        of_kind(&events, "turnDone").is_empty(),
        "the engine ends the turn"
    );
    assert!(events.iter().any(|e| e["item"]["text"] == "half"));
    for error in [
        agy.start_turn(input(settings.clone())).await.unwrap_err(),
        agy.interrupt().await.unwrap_err(),
        agy.configure(&settings).await.unwrap_err(),
    ] {
        assert_eq!(error.to_string(), "Antigravity stopped running.");
    }
    // A prompt that was written just before the end is announced after it.
    let announce = |mapper: &mut Mapper| {
        mapper.unannounced = true;
        mapper.announce();
    };
    agy.0.as_ref().unwrap().client.with(announce).await;
    drop(agy);
    assert_eq!(cli.next().await, None, "once, and last");
}

#[tokio::test]
async fn the_process_ends_during_a_call() {
    let (opened, cli) = try_open(open_request(Agent::Antigravity, editing()), |message| {
        (message["params"]["value"] == "big").then(Vec::new)
    })
    .await;
    let mut agy = opened.unwrap().0;
    let mut next = editing();
    next.model = "big".into();
    let ends = async {
        while !changes(&cli).contains(&("model".into(), "big".into())) {
            tokio::task::yield_now().await;
        }
        cli.end();
    };
    let (configured, ()) = tokio::join!(agy.configure(&next), ends);
    assert_eq!(
        configured.unwrap_err().to_string(),
        "Antigravity stopped running."
    );
}

#[tokio::test]
async fn a_secret_in_an_error() {
    let mut settings = editing();
    settings.mcp = vec![server("a")];
    let (opened, _cli) = try_open(open_request(Agent::Antigravity, settings), |message| {
        (message["method"] == "session/new")
            .then(|| refused(message, -32603, &format!("{} hush-token", "x".repeat(293))))
    })
    .await;
    assert_eq!(
        opened.err().expect("an error").to_string(),
        format!("{} [hidde…", "x".repeat(293))
    );
}

#[tokio::test]
async fn nothing_is_reported_after_a_close() {
    let (mut copilot, mut cli) = open(Agent::Copilot, editing()).await;
    copilot.start_turn(input(editing())).await.unwrap();
    assert_eq!(cli.next().await.unwrap()["kind"], "nativeId");
    copilot.close().await;
    assert_eq!(cli.next().await, None);
}

/// The reader waits for the engine, and a Stop must still get through.
#[tokio::test]
async fn a_stop_while_nobody_takes_the_events() {
    let (mut agy, mut cli) = open(Agent::Antigravity, editing()).await;
    agy.start_turn(input(editing())).await.unwrap();
    for at in 0..1_000 {
        cli.text(&format!("{at}"));
    }
    // The channel is full once the reader has filled it.
    while cli.events.len() < 256 {
        tokio::task::yield_now().await;
    }
    let stop = tokio::time::timeout(HANG_GUARD, agy.interrupt());
    stop.await.expect("the stop returns").unwrap();
    while !cli.methods().contains(&"session/cancel".to_string()) {
        tokio::task::yield_now().await;
    }
    cli.answer_prompt(done_reply());
    let events = cli.until("turnDone").await;
    let items = of_kind(&events, "item");
    assert_eq!(items.len(), 1_000);
    assert_eq!(done(&events)["outcome"], "stopped");
}
