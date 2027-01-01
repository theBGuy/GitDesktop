//! The driver with a real process: this test binary, run again as a scripted CLI.

use std::io::{BufRead, Write as _};
use std::path::Path;

use tokio::sync::mpsc;

use super::super::Acp;
use super::*;
use crate::error::AppError;
use crate::live::contract::{Capabilities, Conversation};
use crate::live::driver::{DriverKind, DriverSink, Launch, OpenRequest, TurnInput};
use crate::proc_tree::test_support::{
    remove_when_free, started_within, wait_until, Holder, HostShell, Keeps, HANG_GUARD,
};

/// Tells the re-executed test binary what to be; a run without it does nothing.
const CHILD_MODE: &str = "GD_TEST_ACP_CHILD";
/// Where the child writes what it was started with.
const CHILD_NOTES: &str = "GD_TEST_ACP_NOTES";
const SNIPPET: &str = "GD_TEST_ACP_SNIPPET";

#[test]
#[ignore = "run by the other tests of this module"]
fn acp_child() {
    let Ok(mode) = std::env::var(CHILD_MODE) else {
        return;
    };
    let notes = std::env::var(CHILD_NOTES).unwrap();
    let arguments = std::env::args().skip_while(|argument| argument != "--");
    let arguments: Vec<_> = arguments.skip(1).collect();
    let set = ["COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL"];
    let set = set.map(|name| std::env::var(name).unwrap_or_default());
    let started = format!("{} {}", arguments.join(" "), set.join(" "));
    std::fs::write(notes, started).unwrap();
    if mode == "exit" {
        std::process::exit(1);
    }
    if mode == "tree" {
        start_holder(&std::env::var(SNIPPET).unwrap());
    }
    let mut out = std::io::stdout();
    // libtest leaves its own words at the start of the line.
    writeln!(out).unwrap();
    let mut say = |message: Value| {
        writeln!(out, "{message}").unwrap();
        out.flush().unwrap();
    };
    let options = json!([
        { "id": "mode", "currentValue": "x#agent", "options": [{ "value": "x#agent" }] },
        { "id": "allow_all", "currentValue": "off", "options": [{ "value": "off" }] },
    ]);
    for line in std::io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let result = match message["method"].as_str().unwrap_or_default() {
            "initialize" => json!({ "protocolVersion": 1, "agentInfo": { "version": "1.0.105" },
                "agentCapabilities": { "loadSession": true } }),
            "session/new" => json!({ "sessionId": SESSION, "configOptions": options }),
            "session/set_config_option" => json!({ "configOptions": options }),
            "session/prompt" => {
                if mode == "deaf" {
                    // More answers than a pipe holds, and nobody here reads them.
                    for id in 0..4_000 {
                        say(json!({ "id": id, "method": "fs/read_text_file", "params": {} }));
                    }
                }
                if mode == "fail" {
                    eprintln!("the end, with hush-token");
                    std::process::exit(7);
                }
                json!({ "stopReason": "end_turn" })
            }
            _ => continue,
        };
        say(json!({ "id": message["id"], "result": result }));
        if mode == "deaf" && message["method"] == "session/prompt" {
            std::thread::sleep(HANG_GUARD);
        }
    }
    std::process::exit(0);
}

fn start_holder(snippet: &str) {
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

#[cfg(windows)]
const HOST: HostShell = HostShell::Cmd;
#[cfg(not(windows))]
const HOST: HostShell = HostShell::Sh;

fn request(folder: &Path, mode: &str, snippet: &str) -> OpenRequest {
    let arguments = [
        "--exact",
        "live::acp::tests::process::acp_child",
        "--ignored",
        "--nocapture",
        "--test-threads=1",
        "--",
    ];
    let notes = folder.join("notes").to_string_lossy().into_owned();
    let mut settings = editing();
    settings.cwd = folder.into();
    settings.mcp = vec![server("a")];
    OpenRequest {
        driver: DriverKind::Acp,
        agent: Agent::Copilot,
        launch: Launch {
            program: std::env::current_exe().unwrap(),
            args: arguments.map(String::from).to_vec(),
            env: vec![
                (CHILD_MODE.into(), mode.into()),
                (CHILD_NOTES.into(), notes),
                (SNIPPET.into(), snippet.into()),
                ("COPILOT_ALLOW_ALL".into(), "true".into()),
                ("COPILOT_ASSISTED_APPROVAL".into(), "true".into()),
            ],
            cwd: folder.into(),
            container: None,
        },
        conversation: Conversation {
            id: "c".into(),
            native_id: None,
            cwd: String::new(),
            last_turn_id: None,
        },
        settings,
        instructions: String::new(),
        app: None,
    }
}

async fn open(
    folder: &Path,
    mode: &str,
    snippet: &str,
) -> (Acp, Capabilities, mpsc::Receiver<DriverEvent>) {
    let (sink, events) = DriverSink::channel();
    let opened = Acp::open(request(folder, mode, snippet), sink);
    let opened = tokio::time::timeout(HANG_GUARD, opened).await;
    let (driver, capabilities) = opened.expect("open returns").unwrap();
    (driver, capabilities, events)
}

fn input(folder: &Path) -> TurnInput {
    TurnInput {
        turn_id: "turn".into(),
        text: "Do it".into(),
        attachments: Vec::new(),
        held_files: Vec::new(),
        settings: request(folder, "", "").settings,
        instructions: None,
        when_flagged: Default::default(),
    }
}

/// Everything reported until the events end.
async fn rest(mut events: mpsc::Receiver<DriverEvent>) -> Vec<Value> {
    let mut seen = Vec::new();
    while let Some(event) = tokio::time::timeout(HANG_GUARD, events.recv())
        .await
        .expect("the events end")
    {
        seen.push(wire(&event));
    }
    seen
}

#[tokio::test]
async fn a_turn_over_real_pipes() {
    let folder = tempfile::tempdir().unwrap();
    let (mut driver, capabilities, mut events) = open(folder.path(), "serve", "").await;
    assert!(capabilities.live);
    let started = std::fs::read_to_string(folder.path().join("notes")).unwrap();
    assert_eq!(started, "--acp --disable-builtin-mcps false false");
    driver.start_turn(input(folder.path())).await.unwrap();
    let mut seen = Vec::new();
    while seen.last().is_none_or(|e: &Value| e["kind"] != "turnDone") {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        seen.push(wire(&event.unwrap().unwrap()));
    }
    assert_eq!(done(&seen)["outcome"], "done");
    driver.close().await;
    assert!(rest(events).await.is_empty(), "a close is no news");
    remove_when_free(folder);
}

/// What it was started with is hidden too, not only what its servers were given.
#[tokio::test]
async fn the_secrets_of_the_launch() {
    let folder = tempfile::tempdir().unwrap();
    let mut request = request(folder.path(), "fail", "");
    request.settings.mcp = Vec::new();
    request
        .launch
        .env
        .push(("ITS_TOKEN".into(), "hush-token".into()));
    let mut turn = input(folder.path());
    turn.settings = request.settings.clone();
    let (sink, events) = DriverSink::channel();
    let (mut driver, _) = Acp::open(request, sink).await.unwrap();
    driver.start_turn(turn).await.unwrap();
    let mut events = events;
    let tail = loop {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        let event = wire(&event.unwrap().expect("the exit is reported"));
        if event["kind"] == "exited" {
            break event["stderrTail"].as_str().unwrap().to_string();
        }
    };
    assert!(tail.contains("the end, with [hidden]"), "{tail}");
    drop(driver);
    remove_when_free(folder);
}

#[tokio::test]
async fn a_process_that_ends_at_once_is_not_live() {
    let folder = tempfile::tempdir().unwrap();
    let (sink, _events) = DriverSink::channel();
    let refused = Acp::open(request(folder.path(), "exit", ""), sink).await;
    let Err(AppError::Command(why)) = refused.map(|_| ()) else {
        panic!("the runner that takes over can't hold to this permission")
    };
    assert_eq!(why, "Copilot stopped before it was ready. Try again.");
    let mut full = request(folder.path(), "exit", "");
    full.settings.permission = Permission::Full;
    let (sink, events) = DriverSink::channel();
    let (_driver, capabilities) = Acp::open(full, sink).await.unwrap();
    assert!(!capabilities.live);
    assert!(rest(events).await.is_empty());
    remove_when_free(folder);
}

#[tokio::test]
async fn a_process_that_ends_in_a_turn() {
    let folder = tempfile::tempdir().unwrap();
    let (mut driver, _, mut events) = open(folder.path(), "fail", "").await;
    driver.start_turn(input(folder.path())).await.unwrap();
    let mut last = None;
    while last.as_ref().is_none_or(|e: &Value| e["kind"] != "exited") {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        last = Some(wire(&event.unwrap().expect("the exit is reported")));
    }
    let last = last.unwrap();
    assert_eq!(last["code"], 7);
    let tail = last["stderrTail"].as_str().unwrap();
    assert!(tail.contains("the end, with [hidden]"), "{tail}");
    drop(driver);
    assert!(rest(events).await.is_empty());
    remove_when_free(folder);
}

/// A CLI that has stopped reading must not stop the reader, which is what answers it.
#[tokio::test]
async fn answers_nobody_reads() {
    let folder = tempfile::tempdir().unwrap();
    let (mut driver, _, mut events) = open(folder.path(), "deaf", "").await;
    driver.start_turn(input(folder.path())).await.unwrap();
    let limit = HANG_GUARD / 2;
    loop {
        let event = tokio::time::timeout(limit, events.recv()).await;
        let event = event.expect("the turn ends although no answer is read");
        if matches!(event.unwrap(), DriverEvent::TurnDone { .. }) {
            break;
        }
    }
    driver.close().await;
    remove_when_free(folder);
}

#[tokio::test]
async fn a_dropped_driver_takes_the_tree_with_it() {
    let folder = tempfile::tempdir().unwrap();
    let holder = Holder::new(folder.path());
    let snippet = holder.launch_snippet(HOST, Keeps::Neither);
    let (driver, capabilities, events) = open(folder.path(), "tree", &snippet).await;
    assert!(capabilities.live);
    assert!(started_within(&holder, HANG_GUARD).await);
    assert!(holder.confirm_alive(HANG_GUARD));
    drop(driver);
    assert!(rest(events).await.is_empty());
    let gone = tokio::task::spawn_blocking(move || {
        let gone = wait_until(|| !holder.alive(), HANG_GUARD);
        holder.release();
        gone
    });
    assert!(gone.await.unwrap(), "what the CLI started is still running");
    remove_when_free(folder);
}

/// Opens the installed CLI named by `GD_ACP_LIVE` (`copilot` or `agy`, with its program in
/// `GD_ACP_PROGRAM` and, for `agy`, a home of its own in `GD_ACP_HOME`): one turn, one stop.
#[tokio::test]
#[ignore = "starts a real CLI; run by hand"]
async fn live_smoke() {
    let Ok(name) = std::env::var("GD_ACP_LIVE") else {
        return;
    };
    let folder = tempfile::tempdir().unwrap();
    let mut request = request(folder.path(), "", "");
    request.settings.mcp = Vec::new();
    request.launch.program = std::env::var("GD_ACP_PROGRAM").unwrap().into();
    request.launch.args = Vec::new();
    request.launch.env = Vec::new();
    if name == "agy" {
        let home = std::env::var("GD_ACP_HOME").unwrap();
        request.agent = Agent::Antigravity;
        request.launch.env = vec![("HOME".into(), home.clone()), ("USERPROFILE".into(), home)];
        request.settings.model = "gemini-4-hydrogen".into();
        request.settings.effort = "low".into();
    }
    let settings = request.settings.clone();
    let (sink, mut events) = DriverSink::channel();
    let (mut driver, capabilities) = Acp::open(request, sink).await.unwrap();
    assert!(capabilities.live, "{:?}", capabilities.notes);
    for (text, stop) in [
        ("Reply with exactly OK. No tools.", false),
        ("Write a 900 word essay about lighthouses. No tools.", true),
    ] {
        let mut turn = input(folder.path());
        turn.settings = settings.clone();
        turn.text = text.into();
        driver.start_turn(turn).await.unwrap();
        loop {
            let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
            match event.unwrap().unwrap() {
                DriverEvent::Item { .. } if stop => driver.interrupt().await.unwrap(),
                DriverEvent::TurnDone {
                    outcome,
                    error,
                    usage,
                    ..
                } => {
                    println!("{text} -> {outcome:?} {error:?} {usage:?}");
                    break;
                }
                _ => {}
            }
        }
    }
    driver.close().await;
    assert!(rest(events).await.is_empty());
    remove_when_free(folder);
}

/// Opens Copilot (`GD_ACP_PROGRAM`) to read the repository `GD_ACP_REPO` from an empty folder,
/// at each access that only reads, and sends it `GD_ACP_PROMPT`.
#[tokio::test]
#[ignore = "starts a real CLI; run by hand"]
async fn live_reading() {
    let Ok(repo) = std::env::var("GD_ACP_REPO") else {
        return;
    };
    for access in [Access::Plan, Access::Research] {
        let empty = tempfile::tempdir().unwrap();
        let mut request = request(empty.path(), "", "");
        request.launch.program = std::env::var("GD_ACP_PROGRAM").unwrap().into();
        request.launch.args = Vec::new();
        request.launch.env = Vec::new();
        request.launch.cwd = empty.path().into();
        request.settings = turn_settings(access, Permission::EditFreely);
        request.settings.cwd = repo.clone().into();
        let settings = request.settings.clone();
        let (sink, mut events) = DriverSink::channel();
        let (mut driver, capabilities) = Acp::open(request, sink).await.unwrap();
        assert!(capabilities.live, "{:?}", capabilities.notes);
        let mut turn = input(empty.path());
        turn.settings = settings;
        turn.text = std::env::var("GD_ACP_PROMPT").unwrap();
        driver.start_turn(turn).await.unwrap();
        loop {
            let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
            let event = wire(&event.unwrap().unwrap());
            println!("{access:?} {event}");
            if event["kind"] == "turnDone" {
                break;
            }
        }
        driver.close().await;
        assert_eq!(std::fs::read_dir(empty.path()).unwrap().count(), 0);
        remove_when_free(empty);
    }
}

/// Lets the CLI named by `GD_ACP_LIVE` (as in `live_smoke`) edit the repository `GD_ACP_REPO`
/// freely with `GD_ACP_PROMPT`. Every card gets a yes.
#[tokio::test]
#[ignore = "starts a real CLI; run by hand"]
async fn live_editing() {
    let Ok(repo) = std::env::var("GD_ACP_REPO") else {
        return;
    };
    let mut request = request(std::path::Path::new(&repo), "", "");
    request.settings.mcp = Vec::new();
    request.launch.program = std::env::var("GD_ACP_PROGRAM").unwrap().into();
    request.launch.args = Vec::new();
    request.launch.env = Vec::new();
    if std::env::var("GD_ACP_LIVE").as_deref() == Ok("agy") {
        let home = std::env::var("GD_ACP_HOME").unwrap();
        request.agent = Agent::Antigravity;
        request.launch.env = vec![("HOME".into(), home.clone()), ("USERPROFILE".into(), home)];
        request.settings.model = "gemini-4-hydrogen".into();
        request.settings.effort = "low".into();
    }
    let settings = request.settings.clone();
    let (sink, mut events) = DriverSink::channel();
    let (mut driver, capabilities) = Acp::open(request, sink).await.unwrap();
    assert!(capabilities.live, "{:?}", capabilities.notes);
    let mut turn = input(std::path::Path::new(&repo));
    turn.settings = settings;
    turn.text = std::env::var("GD_ACP_PROMPT").unwrap();
    driver.start_turn(turn).await.unwrap();
    loop {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        let event = event.unwrap().unwrap();
        println!("{}", wire(&event));
        match event {
            DriverEvent::Request { request } => {
                let option_id = "once".into();
                let yes = crate::live::contract::Reply::Approve { option_id };
                driver.reply(&request, &yes).await.unwrap();
            }
            DriverEvent::TurnDone { .. } => break,
            _ => {}
        }
    }
    driver.close().await;
}
