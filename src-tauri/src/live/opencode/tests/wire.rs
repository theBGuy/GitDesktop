//! The driver whole: a real process, and a scripted server that records what it is asked.

use super::rig::{Answer, Fake, Opened, Rig, PROMPT};
use super::*;
use crate::live::contract::{Approval, Conversation, Question};
use crate::live::opencode::server::Password;
use crate::proc_tree::test_support::{
    remove_when_free, started_within, wait_until, Holder, HostShell, Keeps, HANG_GUARD,
};

const SESSION: &str = "GET /api/session/ses_main";
const PATCH: &str = "PATCH /api/session/ses_main";
const STOP: &str = "POST /api/session/ses_main/interrupt";
const INBOX: &str = "GET /api/session/ses_main/inbox";
const STREAM: &str = "GET /api/event";
const MESSAGES: &str = "GET /api/session/ses_main/message";
const KID: &str = "PATCH /api/session/kid";
const STOP_KID: &str = "POST /api/session/kid/interrupt";
const ENTRY: &str = "PUT /api/experimental/session/ses_main/instructions/entries/gitdesktop";

fn refused(status: u16) -> Answer {
    Answer::Reply(
        status,
        json!({ "_tag": "X", "message": "hush C:/Users/someone" }),
    )
}

fn command_of(error: AppError) -> String {
    match error {
        AppError::Command(text) => text,
        other => panic!("{other:?}"),
    }
}

fn text_event(fake: &Fake, message: &str, text: &str) {
    let data = json!({ "assistantMessageID": message, "ordinal": 0, "text": text });
    fake.event("session.text.ended", data);
}

fn tool_event(fake: &Fake, session: &str, call: &str, name: &str, input: Value) {
    let data = json!({
        "sessionID": session, "assistantMessageID": "m1", "id": call, "name": name, "input": input,
    });
    fake.event("session.tool.input.started", data.clone());
    fake.event("session.tool.called", data);
}

fn ask(fake: &Fake, id: &str, call: &str) {
    let source = json!({ "messageID": "m1", "id": call });
    let data = json!({ "id": id, "action": "shell", "resources": ["x"], "source": source });
    fake.event("permission.asked", data);
}

/// A subagent the driver knows, with the rules the session has.
fn subagent(fake: &Fake, id: &str, parent: &str) {
    let rules = fake.stored("ses_main")["permissions"].clone();
    let data = json!({
        "sessionID": id, "parentID": parent, "agent": "general", "permissions": rules,
    });
    fake.session(
        id,
        json!({ "agent": "general", "permissions": rules, "location": { "directory": FOLDER } }),
    );
    fake.event("session.created", data);
}

fn approval(event: &Value) -> Request {
    let approval: Approval = serde_json::from_value(event["request"].clone()).unwrap();
    Request::Approval(approval)
}

fn once() -> Reply {
    Reply::Approve {
        option_id: "once".into(),
    }
}

async fn ended(opened: Opened) {
    let handle = opened.driver.0.as_ref().map(|live| live.process.handle());
    opened.driver.close().await;
    if let Some(handle) = handle {
        assert!(
            handle.wait(Duration::ZERO).await.is_some(),
            "the child is gone"
        );
    }
}

#[tokio::test]
async fn opening_asks_in_order_and_starts_the_server_on_this_computer_only() {
    let mut rig = Rig::new().await;
    rig.request.settings.mcp = vec![server("web", "http")];
    let mut agents: Vec<Value> = serde_json::from_str(&fixture("agents.json")).unwrap();
    let mut mine = agents[0].clone();
    mine["id"] = json!("mine");
    let secret = json!({ "action": "read", "resource": "secret/*", "effect": "deny" });
    mine["permissions"]
        .as_array_mut()
        .unwrap()
        .push(secret.clone());
    agents.insert(0, mine);
    let agents = Answer::Reply(200, json!({ "data": agents }));
    rig.fake.always("GET /api/agent", agents);
    let mut opened = rig.open().await;
    assert_eq!(
        rig.fake.lines(),
        [
            "GET /api/info",
            STREAM,
            "GET /api/experimental/migration/v1",
            "GET /api/location",
            "GET /api/agent",
            "PUT /api/experimental/mcp/gd-web",
            "GET /api/mcp",
            "GET /api/config",
            "GET /api/model/default",
            "GET /api/model",
            "POST /api/session",
            SESSION,
        ]
    );
    let created = &rig.fake.bodies("POST /api/session")[0];
    assert_eq!(created["title"], "GitDesktop session");
    assert_eq!(created["agent"], "mine", "the user's default agent");
    assert_eq!(created["location"]["directory"], FOLDER);
    let rules = created["permissions"].as_array().unwrap();
    assert_eq!(
        rules[0],
        json!({ "action": "*", "resource": "*", "effect": "ask" })
    );
    assert!(rules.contains(&secret), "the user's own no: {rules:?}");
    let own = opened.next().await;
    let id = json!({ "kind": "nativeId", "id": "oc2:w:ses_main", "replaces": false });
    assert_eq!(own, id);

    let started = rig.started().unwrap();
    let args: Vec<_> = started["args"].as_array().unwrap().iter().collect();
    let tail = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"];
    assert_eq!(args[args.len() - 6..], tail);
    let password = started["env"]["OPENCODE_PASSWORD"].as_str().unwrap();
    assert_eq!(started["env"]["OPENCODE_SERVER_PASSWORD"], password);
    assert_eq!(password.len(), 64);
    assert!(!started["args"].to_string().contains(password));
    assert!(!started["env"][crate::opencode2::CONTENT_ENV]
        .to_string()
        .contains("hush"));
    use base64::Engine as _;
    let pair = format!("opencode:{password}");
    let auth = base64::engine::general_purpose::STANDARD.encode(pair);
    for seen in rig.fake.seen() {
        assert_eq!(seen.auth, format!("Basic {auth}"), "{}", seen.line);
        assert!(!seen.line.contains(password));
        let named = seen.body.to_string().contains("hush");
        assert_eq!(named, seen.line.starts_with("PUT /api/experimental/mcp/"));
    }
    let config = &rig.fake.bodies("PUT /api/experimental/mcp/gd-web")[0]["config"];
    let expected = json!({
        "type": "remote", "url": "https://hush-url.example",
        "headers": { "Auth": "hush-header" }, "codemode": false,
    });
    assert_eq!(*config, expected);
    rig.fake.assert_all_known();
    ended(opened).await;
}

#[tokio::test]
async fn the_folder_is_waited_for_until_its_settings_are_in() {
    let rig = Rig::new().await;
    rig.fake.hold_loading();
    let open = rig.open();
    tokio::pin!(open);
    let asked = rig.fake.asked("GET /api/location", 1);
    tokio::select! {
        _ = &mut open => panic!("opened before the folder was loaded"),
        () = asked => {}
    }
    let early = tokio::time::timeout(Duration::from_millis(200), &mut open).await;
    assert!(early.is_err());
    assert_eq!(
        rig.fake.count("GET /api/agent"),
        0,
        "a list without the user's rules"
    );
    rig.fake.load();
    ended(open.await).await;
}

#[tokio::test]
async fn an_address_others_could_reach_is_refused_and_never_spoken_to() {
    let port = |fake: &Fake| fake.address.rsplit(':').next().unwrap().to_string();
    for host in [
        "http://0.0.0.0",
        "http://localhost",
        "https://127.0.0.1",
        "http://192.168.1.5",
    ] {
        let mut rig = Rig::new().await;
        let url = format!("{host}:{}", port(&rig.fake));
        rig.prints(&json!({ "url": url }).to_string());
        let error = rig.try_open().await.err().unwrap();
        let text = command_of(error);
        assert!(text.contains("other computers"), "{text}");
        assert!(!text.contains(&url) && rig.fake.seen().is_empty(), "{host}");
    }
}

#[tokio::test]
async fn an_opencode_that_cant_run_live_leaves_nothing_behind() {
    for version in ["1.19.5", "opencode 2.6.5", "opencode 3.0.0"] {
        let mut rig = Rig::new().await;
        rig.version = Some(version.into());
        let (mut opened, capabilities) = rig.try_open().await.unwrap();
        assert_eq!(capabilities, not_live(), "{version}");
        assert!(rig.started().is_none() && opened.so_far().is_empty());
        assert!(opened.driver.start_turn(rig.input("x")).await.is_err());
    }
    // A version that can't be read says nothing about its age.
    for version in [None, Some("what")] {
        let mut rig = Rig::new().await;
        rig.version = version.map(str::to_string);
        let text = command_of(rig.try_open().await.err().unwrap());
        assert_eq!(
            text,
            "GitDesktop couldn't read opencode's version. Try again."
        );
        assert!(rig.started().is_none());
    }
    let mut early = Rig::new().await;
    early.child("exits");
    let old = Rig::new().await;
    let info = json!({ "version": "2.6.5" });
    old.fake.always("GET /api/info", Answer::Reply(200, info));
    let never_ready = Rig::new().await;
    never_ready.fake.always("GET /api/info", refused(503));
    let mut late = Rig::new().await;
    late.child("dies");
    late.fake.go_down(true);
    for (mut rig, why) in [
        (
            early,
            Some("opencode stopped before it was ready. Try again."),
        ),
        (old, None),
        (
            never_ready,
            Some("opencode didn't start in time. Try again."),
        ),
        (
            late,
            Some("opencode stopped before it was ready. Try again."),
        ),
    ] {
        // The runner that takes over can't ask, so it never does where the user wants to be.
        rig.request.settings.permission = Permission::EditFreely;
        if let Some(why) = why {
            assert_eq!(command_of(rig.try_open().await.err().unwrap()), why);
        }
        rig.request.settings.permission = Permission::Full;
        let (mut opened, capabilities) = rig.try_open().await.unwrap();
        assert_eq!(capabilities, not_live());
        assert!(opened.so_far().is_empty(), "nothing is reported");
        assert!(rig.started().is_some());
    }
}

/// It takes the question and never says a word.
#[tokio::test]
async fn an_opencode_that_never_answers_didnt_start_in_time() {
    let mut rig = Rig::new().await;
    rig.fake.always("GET /api/info", Answer::Silent);
    rig.request.settings.permission = Permission::EditFreely;
    let why = command_of(rig.try_open().await.err().unwrap());
    assert_eq!(why, "opencode didn't start in time. Try again.");
}

#[tokio::test]
async fn a_container_and_a_missing_folder_start_nothing() {
    let mut rig = Rig::new().await;
    rig.request.launch.container = Some("box".into());
    let (sink, _events) = DriverSink::channel();
    let request = rig.request;
    let (_, capabilities) = Opencode::open(request, sink).await.unwrap();
    assert_eq!(capabilities, not_live());
    let mut rig = Rig::new().await;
    rig.request.launch.cwd = rig.path().join("gone");
    let error = rig.try_open().await.err().unwrap();
    let AppError::AgentSession { code, .. } = error else {
        panic!("{error:?}");
    };
    assert_eq!(code, AgentSessionRefusal::FolderGone);
}

#[tokio::test]
async fn no_prompt_leaves_while_the_rules_differ() {
    let create = "POST /api/session";
    let loose = |permissions: Value| json!({ "id": "ses_main", "permissions": permissions, "location": { "directory": FOLDER } });
    // The server drops the rules when the session is made, and takes them on the second try.
    let rig = Rig::new().await;
    rig.fake.once(
        SESSION,
        Answer::Reply(200, json!({ "data": loose(Value::Null) })),
    );
    let mut opened = rig.open().await;
    assert_eq!(rig.fake.count(PATCH), 1);

    // Another window changes them between two turns, for good.
    let all = json!([{ "action": "*", "resource": "*", "effect": "allow" }]);
    let mut reversed = rig.fake.stored("ses_main")["permissions"].clone();
    reversed.as_array_mut().unwrap().reverse();
    for list in [Value::Null, json!([]), all, reversed] {
        rig.fake
            .always(SESSION, Answer::Reply(200, json!({ "data": loose(list) })));
        let error = opened
            .driver
            .start_turn(rig.input("x"))
            .await
            .err()
            .unwrap();
        assert_eq!(command_of(error), NOT_ARMED);
    }
    assert_eq!(rig.fake.count(PROMPT), 0);
    ended(opened).await;

    // It never takes them: nothing is opened.
    let rig = Rig::new().await;
    rig.fake.always(
        SESSION,
        Answer::Reply(200, json!({ "data": loose(json!([])) })),
    );
    let error = rig.try_open().await.err().unwrap();
    assert_eq!(command_of(error), NOT_ARMED);
    assert_eq!(rig.fake.count(create), 1);
    assert_eq!(rig.fake.count(PROMPT), 0);
}

#[tokio::test]
async fn a_message_added_to_a_turn_needs_the_proof_too() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let elsewhere = json!({ "permissions": [], "location": { "directory": FOLDER } });
    rig.fake
        .always(SESSION, Answer::Reply(200, json!({ "data": elsewhere })));
    assert!(opened.driver.steer("i", "x", &[]).await.is_err());
    assert_eq!(rig.fake.count(PROMPT), 1);
    ended(opened).await;
}

#[tokio::test]
async fn a_turn_is_sent_with_its_instructions_once() {
    let rig = Rig::new().await;
    let (mut opened, prompt) = rig.working().await;
    assert_eq!(rig.fake.bodies(ENTRY), [json!({ "value": "Work well." })]);
    let sent = &rig.fake.bodies(PROMPT)[0];
    assert_eq!(sent["text"], "hello");
    assert_eq!(sent["delivery"], "steer");
    assert!(prompt.starts_with("msg_gd") && prompt.len() == 38);
    assert!(
        opened.driver.start_turn(rig.input("no")).await.is_err(),
        "busy"
    );
    text_event(&rig.fake, "m1", "hi");
    rig.fake.event("session.execution.succeeded", json!({}));
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "done");
    opened.driver.start_turn(rig.input("more")).await.unwrap();
    assert_eq!(rig.fake.count(ENTRY), 1, "told once");
    rig.fake.assert_all_known();
    ended(opened).await;
}

#[tokio::test]
async fn instructions_too_long_for_an_entry_go_in_front() {
    let rig = Rig::new().await;
    rig.fake.once(ENTRY, refused(413));
    let (opened, _) = rig.working().await;
    let sent = &rig.fake.bodies(PROMPT)[0];
    assert_eq!(sent["text"], "Work well.\n\nhello");
    ended(opened).await;
}

#[tokio::test]
async fn later_instructions_replace_those_of_a_refused_prompt() {
    // As an entry, and in front of the message.
    for fits in [true, false] {
        let rig = Rig::new().await;
        if !fits {
            rig.fake.always(ENTRY, refused(413));
        }
        let mut opened = rig.open().await;
        let with = |text: &str, instructions: &str| TurnInput {
            instructions: Some(instructions.into()),
            ..rig.input(text)
        };
        rig.fake.once(PROMPT, refused(500));
        let taken = opened.driver.start_turn(with("a", "Be brief.")).await;
        assert!(taken.is_err());
        let next = with("b", "Be exact.");
        opened.driver.start_turn(next).await.unwrap();
        let told = ["Be brief.", "Be exact."].map(|text| json!({ "value": text }));
        assert_eq!(rig.fake.bodies(ENTRY), told);
        let text = if fits { "b" } else { "Be exact.\n\nb" };
        assert_eq!(rig.fake.bodies(PROMPT)[1]["text"], text);
        ended(opened).await;
    }
}

#[tokio::test]
async fn a_prompt_that_isnt_taken_leaves_the_driver_idle() {
    for answer in [refused(500), Answer::Cut] {
        let rig = Rig::new().await;
        let mut opened = rig.open().await;
        rig.fake.once(PROMPT, answer);
        let error = opened
            .driver
            .start_turn(rig.input("a"))
            .await
            .err()
            .unwrap();
        assert!(!command_of(error).contains("hush"));
        opened.driver.start_turn(rig.input("b")).await.unwrap();
        ended(opened).await;
    }
    // Without an answer, but read: the turn goes on.
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    rig.fake.once(PROMPT, Answer::Cut);
    let mut input = rig.input("a");
    input.attachments = Vec::new();
    let start = opened.driver.start_turn(input);
    let deliver = async {
        rig.fake.asked(PROMPT, 1).await;
        let id = rig.fake.bodies(PROMPT)[0]["id"].clone();
        let messages = json!({ "data": [{ "id": id, "type": "user" }] });
        let list = "GET /api/session/ses_main/message";
        rig.fake.always(list, Answer::Reply(200, messages));
    };
    let (started, ()) = tokio::join!(start, deliver);
    started.unwrap();
    ended(opened).await;
}

#[tokio::test]
async fn attachments_are_read_before_anything_is_sent() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let write = |name: &str, bytes: &[u8]| {
        let path = rig.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    };
    let mut input = rig.input("see");
    let too_large = 3_932_160 + 1;
    let filled = |start: &[u8], size: usize| {
        let mut bytes = start.to_vec();
        bytes.resize(size, b'x');
        bytes
    };
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
    // The part that is read of the last text ends inside a character.
    let accents = [b"x".as_slice(), &[0xC3, 0xA9].repeat(too_large / 2)].concat();
    let (kind, text, picture) = (
        "opencode takes text files up to 256 KB and pictures up to 3.75 MB",
        "text file is too large: opencode takes text files up to 256 KB",
        "picture is too large: opencode takes pictures up to 3.75 MB (PNG, JPEG, GIF or WebP)",
    );
    for (name, bytes, why) in [
        ("pdf", b"%PDF-1.7\0".to_vec(), kind),
        ("large-pdf", filled(b"%PDF-1.7\0", too_large), kind),
        ("latin", b"caf\xe9".to_vec(), kind),
        ("long", vec![b'x'; 256 * 1024 + 1], text),
        ("longer", accents, text),
        ("picture", filled(PNG, too_large), picture),
    ] {
        input.attachments = vec![write(name, &bytes)];
        let error = opened.driver.start_turn(input.clone()).await.err().unwrap();
        let error = command_of(error);
        assert!(error.contains(why), "{name}: {error}");
    }
    let limits = [(PNG, too_large - 1), (b"x".as_slice(), 256 * 1024)];
    for (start, size) in limits {
        let path = write("most", &filled(start, size));
        let taken = super::super::server::files(&[path]).await;
        assert_eq!(taken.unwrap().len(), 1, "{size}");
    }
    assert_eq!(rig.fake.count(PROMPT), 0);
    let png = write("0123", b"\x89PNG\r\n\x1a\nrest");
    input.attachments = vec![png, write("0124", b"words")];
    opened.driver.start_turn(input).await.unwrap();
    let files = rig.fake.bodies(PROMPT)[0]["files"].clone();
    let image = files[0]["uri"].as_str().unwrap();
    assert!(image.starts_with("data:image/png;base64,"));
    assert!(files[1]["uri"].as_str().unwrap().starts_with("file:///"));
    assert_eq!(files[1]["name"], "0124");
    ended(opened).await;
}

#[tokio::test]
async fn steers_are_read_taken_back_or_still_held() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    for item in ["read", "back", "held"] {
        opened.driver.steer(item, item, &[]).await.unwrap();
    }
    let id = |at: usize| {
        rig.fake.bodies(PROMPT)[at]["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    rig.fake.deliver(&id(1));
    assert_eq!(
        opened.until("steerRead").await.pop().unwrap()["itemId"],
        "read"
    );
    let gone = format!("DELETE /api/session/ses_main/inbox/{}", id(3));
    rig.fake.always(&gone, refused(404));
    rig.fake.event("session.execution.succeeded", json!({}));
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["heldSteers"], json!(["held"]));
    let back = format!("DELETE /api/session/ses_main/inbox/{}", id(2));
    assert_eq!(rig.fake.count(&back), 1);
    // The one opencode still held starts a turn that names it.
    rig.fake.event("session.execution.started", json!({}));
    rig.fake.deliver(&id(3));
    text_event(&rig.fake, "m2", "x");
    let events = opened.until("turnStarted").await;
    assert_eq!(events.last().unwrap()["steerIds"], json!(["held"]));
    ended(opened).await;
}

#[tokio::test]
async fn a_stop_ends_the_deepest_first_and_empties_the_inbox_before_it_reports() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    for (id, parent) in [("kid", "ses_main"), ("grandkid", "kid")] {
        subagent(&rig.fake, id, parent);
        rig.fake
            .event("session.execution.started", json!({ "sessionID": id }));
    }
    opened.driver.steer("s", "never read", &[]).await.unwrap();
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    let reports = |of: &str, to: &str| {
        let metadata = json!({ "childID": of });
        let item = json!({ "id": format!("r-{of}"), "type": "synthetic", "payload": { "metadata": metadata } });
        rig.fake.put_in_inbox(to, item.clone());
        let data = json!({ "sessionID": to, "inboxID": format!("r-{of}"), "item": item });
        rig.fake.event("session.inbox.enqueued", data);
    };
    let play = async {
        rig.fake
            .asked("POST /api/session/grandkid/interrupt", 1)
            .await;
        reports("grandkid", "kid");
        rig.fake.asked("POST /api/session/kid/interrupt", 1).await;
        assert_eq!(rig.fake.count(STOP), 0);
        reports("kid", "ses_main");
        rig.fake.asked(INBOX, 1).await;
    };
    let from = rig.fake.lines().len();
    let (stopped, ()) = tokio::join!(opened.driver.interrupt(), play);
    stopped.unwrap();
    let steer = rig.fake.bodies(PROMPT)[1]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let order: Vec<_> = rig.fake.lines()[from..].to_vec();
    let at = |line: &str| {
        let found = order.iter().position(|seen| seen == line);
        found.unwrap_or_else(|| panic!("{line} in {order:#?}"))
    };
    let expected = [
        "POST /api/session/grandkid/interrupt".to_string(),
        "POST /api/session/kid/interrupt".into(),
        "DELETE /api/session/kid/inbox/r-grandkid".into(),
        STOP.into(),
        INBOX.into(),
        format!("DELETE /api/session/ses_main/inbox/{steer}"),
        "DELETE /api/session/ses_main/inbox/r-kid".into(),
    ];
    let places: Vec<_> = expected.iter().map(|line| at(line)).collect();
    assert!(places.is_sorted(), "{order:#?}");
    let events = opened.until("turnDone").await;
    let end = done(&events);
    assert_eq!(end["outcome"], "stopped");
    assert_eq!(end["heldSteers"], json!([]));
    opened.driver.interrupt().await.unwrap();
    assert_eq!(rig.fake.count(STOP), 1, "nothing is left to stop");
    ended(opened).await;
}

#[tokio::test]
async fn a_stop_before_the_prompt_is_read_takes_it_back() {
    let rig = Rig::new().await;
    rig.fake.always(ENTRY, refused(413));
    let mut opened = rig.open().await;
    opened.driver.start_turn(rig.input("x")).await.unwrap();
    rig.fake
        .always(STOP, Answer::Reply(200, json!({ "interrupted": false })));
    opened.driver.interrupt().await.unwrap();
    let id = rig.fake.bodies(PROMPT)[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let back = format!("DELETE /api/session/ses_main/inbox/{id}");
    assert_eq!(rig.fake.count(&back), 1);
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "stopped");
    assert_eq!(done(&events)["unread"], true);
    assert!(!kinds(&events).contains(&"nativeTurn"));
    // The message had the instructions in front of it.
    opened.driver.start_turn(rig.input("y")).await.unwrap();
    assert_eq!(rig.fake.bodies(PROMPT)[1]["text"], "Work well.\n\ny");
    ended(opened).await;
}

#[tokio::test]
async fn a_subagent_that_never_ends_stays_running_and_doesnt_hold_the_stop() {
    let mut rig = Rig::new().await;
    rig.timing.child_stop = Duration::from_millis(100);
    let (mut opened, _) = rig.working().await;
    tool_event(
        &rig.fake,
        "ses_main",
        "c1",
        "subagent",
        json!({ "description": "kid" }),
    );
    subagent(&rig.fake, "kid", "ses_main");
    let link =
        json!({ "assistantMessageID": "m1", "id": "c1", "metadata": { "sessionID": "kid" } });
    rig.fake.event("session.tool.progress", link);
    let stuck = Answer::Reply(200, json!({ "interrupted": true }));
    rig.fake.always("POST /api/session/kid/interrupt", stuck);
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    opened.driver.interrupt().await.unwrap();
    let events = opened.until("turnDone").await;
    let subagent = events.iter().rfind(|e| e["item"]["type"] == "subagent");
    assert!(subagent.is_none_or(|e| e["item"]["status"] == "running"));
    assert_eq!(done(&events)["outcome"], "stopped");
    ended(opened).await;
}

#[tokio::test]
async fn a_turn_that_wont_stop_ends_with_the_process() {
    let mut rig = Rig::new().await;
    rig.timing.stop = Duration::from_millis(200);
    let (mut opened, _) = rig.working().await;
    rig.fake
        .always(STOP, Answer::Reply(200, json!({ "interrupted": true })));
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    opened.driver.interrupt().await.unwrap();
    let events = opened.until("exited").await;
    assert!(!kinds(&events).contains(&"turnDone"));
    assert!(opened.driver.start_turn(rig.input("x")).await.is_err());
}

#[tokio::test]
async fn a_woken_turn_under_changed_rules_is_stopped() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let changed = json!({ "permissions": [], "location": { "directory": FOLDER } });
    rig.fake.session("ses_main", changed);
    rig.fake.event("session.execution.started", json!({}));
    let events = opened.until("turnDone").await;
    assert!(events.iter().any(|e| e["code"] == "rules"));
    assert_eq!(done(&events)["outcome"], "stopped");
    assert_eq!(rig.fake.count(STOP), 1);
    ended(opened).await;
}

/// A subagent whose list nobody here gave it.
fn stranger(fake: &Fake) {
    let place = json!({ "agent": "general", "location": { "directory": FOLDER } });
    fake.session("kid", place);
    let data = json!({ "sessionID": "kid", "parentID": "ses_main", "agent": "general" });
    fake.event("session.created", data);
}

#[tokio::test]
async fn a_subagent_under_foreign_rules_gets_ours_and_is_ended_once_it_begins() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let not_yet = Answer::Reply(200, json!({ "interrupted": false }));
    rig.fake.once(STOP_KID, not_yet.clone());
    rig.fake.once(STOP_KID, not_yet);
    stranger(&rig.fake);
    let events = opened.until("note").await;
    assert_eq!(events.last().unwrap()["code"], "rules");
    rig.fake.asked(STOP_KID, 3).await;
    let lines = rig.fake.lines();
    let at = |line: &str| lines.iter().position(|seen| seen == line);
    assert!(at(KID) < at(STOP_KID), "the rules first");
    let first = &rig.fake.stored("kid")["permissions"][0];
    assert_eq!(first["effect"], "ask");
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    sleep(Duration::from_millis(100)).await;
    assert_eq!(rig.fake.count(STOP_KID), 3, "one that landed is enough");
    ended(opened).await;
}

#[tokio::test]
async fn a_subagent_that_never_begins_or_takes_no_rules_ends_the_connection() {
    let mut rig = Rig::new().await;
    rig.timing.child_end = Duration::from_millis(200);
    let (mut opened, _) = rig.working().await;
    let nothing = Answer::Reply(200, json!({ "interrupted": false }));
    rig.fake.always(STOP_KID, nothing);
    stranger(&rig.fake);
    opened.until("exited").await;
    assert!(rig.fake.count(STOP_KID) > 1);

    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    rig.fake.always(KID, refused(500));
    stranger(&rig.fake);
    opened.until("exited").await;
    assert_eq!(rig.fake.count(KID), 2, "tried once more");

    // It says yes to the rules and doesn't take them.
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    rig.fake.always(KID, Answer::Reply(204, Value::Null));
    subagent(&rig.fake, "kid", "ses_main");
    let events = opened.until("exited").await;
    assert!(events.iter().any(|e| e["code"] == "rules"));
}

#[tokio::test]
async fn a_subagent_may_do_what_its_own_agent_may() {
    let rig = Rig::new().await;
    let mut agents: Vec<Value> = serde_json::from_str(&fixture("agents.json")).unwrap();
    rig.fake.once(
        "GET /api/agent",
        Answer::Reply(200, json!({ "data": agents })),
    );
    let denies = json!([{ "action": "edit", "resource": "*", "effect": "deny" }]);
    agents.push(json!({ "id": "new", "permissions": denies }));
    let (mut opened, _) = rig.working().await;
    // An agent the settings got since the folder was loaded.
    let later = Answer::Reply(200, json!({ "data": agents }));
    rig.fake.always("GET /api/agent", later);
    subagent(&rig.fake, "kid", "ses_main");
    rig.fake.asked(KID, 1).await;
    let other = json!({ "sessionID": "kid", "agent": "new" });
    rig.fake.event("session.agent.selected", other);
    rig.fake.asked(KID, 2).await;
    let sent = rig.fake.bodies(KID);
    let denied = |body: &Value| {
        let list = agent_rules(body).unwrap();
        rules::effect(&list, "edit", "a") == Effect::Deny
    };
    assert_eq!(sent.iter().map(denied).collect::<Vec<_>>(), [false, true]);
    text_event(&rig.fake, "m1", "x");
    let events = opened.until("item").await;
    assert_eq!(kinds(&events), ["nativeId", "item"], "no note, no stop");
    assert_eq!(rig.fake.count(STOP_KID), 0);
    ended(opened).await;
}

#[tokio::test]
async fn every_subagent_of_a_conversation_gets_its_rules_again() {
    let mut rig = Rig::new().await;
    rig.request.conversation = stored(Some("oc2:w:ses_main"));
    let place = json!({ "location": { "directory": FOLDER } });
    rig.fake.session("ses_main", place.clone());
    let page = |ids: std::ops::Range<usize>, next: &str| {
        let kids = ids.map(|n| json!({ "id": format!("kid{n}"), "agent": "general" }));
        Answer::Reply(
            200,
            json!({ "data": kids.collect::<Vec<_>>(), "cursor": { "next": next } }),
        )
    };
    const LIST: &str = "GET /api/session";
    rig.fake.once(LIST, page(0..100, "two"));
    rig.fake.once(LIST, page(100..103, "none"));
    rig.fake.once(LIST, page(200..201, "none"));
    let opened = rig.open().await;
    for kid in [0, 99, 100, 102, 200] {
        let line = format!("PATCH /api/session/kid{kid}");
        assert_eq!(rig.fake.count(&line), 1, "{kid}");
    }
    let seen = rig.fake.seen();
    let mut lists = seen
        .iter()
        .filter(|seen| seen.line.starts_with(LIST) && seen.line.contains('?'));
    assert!(lists.next().unwrap().line.contains("parentID=ses_main"));
    assert!(lists.next().unwrap().line.contains("cursor=two"));
    ended(opened).await;
}

#[tokio::test]
async fn an_edit_the_session_allows_is_answered_for_the_user() {
    let mut rig = Rig::new().await;
    rig.request.settings.permission = Permission::EditFreely;
    let folder = dunce::canonicalize(rig.path()).unwrap();
    let place = json!({ "directory": folder, "project": {} });
    rig.fake
        .always("GET /api/location", Answer::Reply(200, place));
    let loads =
        json!({ "type": "plugin.updated", "data": {}, "location": { "directory": folder } });
    let fake = rig.fake.clone();
    tokio::spawn(async move {
        fake.asked("GET /api/location", 1).await;
        fake.send(&loads);
    });
    let at = json!({ "id": "ses_main", "location": { "directory": folder } });
    rig.fake.session("ses_main", at);
    rig.request.conversation = stored(Some("oc2:w:ses_main"));
    let (mut opened, _) = rig.working().await;
    let asks = |id: &str, path: &str| {
        let files = json!({ "files": [{ "file": path, "status": "modified" }] });
        let data = json!({ "id": id, "action": "edit", "resources": [path], "metadata": files });
        rig.fake.event("permission.asked", data);
        format!("POST /api/session/ses_main/permission/{id}/reply")
    };
    let line = asks("r1", "src/a.rs");
    rig.fake.asked(&line, 1).await;
    assert_eq!(rig.fake.bodies(&line), [json!({ "decision": "once" })]);
    let guarded = asks("r2", ".git/config");
    let events = opened.until("request").await;
    assert_eq!(kinds(&events), ["request"], "nothing about the first");
    assert_eq!(events[0]["request"]["id"], "r2");
    assert_eq!(rig.fake.count(&guarded), 0);
    // A yes that doesn't get there is the user's to give.
    let lost = "POST /api/session/ses_main/permission/r3/reply";
    rig.fake.once(lost, refused(500));
    asks("r3", "src/b.rs");
    let asked = opened.until("request").await.pop().unwrap();
    assert_eq!(asked["request"]["id"], "r3");
    ended(opened).await;
}

#[tokio::test]
async fn a_model_that_cant_be_set_holds_up_no_stricter_permission() {
    let mut rig = Rig::new().await;
    rig.request.settings.permission = Permission::Full;
    let (mut opened, _) = rig.working().await;
    let mut next = rig.request.settings.clone();
    next.permission = Permission::AskAll;
    next.model = "fake/fake2".into();
    const MODEL: &str = "POST /api/session/ses_main/model";
    rig.fake.once(MODEL, refused(500));
    assert!(opened.driver.configure(&next).await.is_err());
    let asks = json!({ "action": "*", "resource": "*", "effect": "ask" });
    assert_eq!(rig.fake.stored("ses_main")["permissions"][0], asks);
    // The permission is done with, and the model still is to be sent.
    assert_eq!(opened.driver.configure(&next).await.unwrap(), Applied::Now);
    assert_eq!((rig.fake.count(PATCH), rig.fake.count(MODEL)), (1, 2));
    ended(opened).await;
}

#[tokio::test]
async fn a_turn_the_server_began_is_told_before_ours_is_refused() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    opened.so_far();
    rig.fake.event("session.execution.started", json!({}));
    rig.fake.asked(SESSION, 2).await;
    assert!(
        opened.so_far().is_empty(),
        "held back until it does something"
    );
    let error = opened
        .driver
        .start_turn(rig.input("x"))
        .await
        .err()
        .unwrap();
    assert_eq!(command_of(error), "opencode is already running a turn.");
    assert_eq!(kinds(&opened.so_far()), ["turnStarted"]);
    assert_eq!(rig.fake.count(PROMPT), 0);
    ended(opened).await;
}

#[tokio::test]
async fn a_stream_lost_while_idle_tells_no_old_turn_again() {
    let rig = Rig::new().await;
    let (mut opened, prompt) = rig.working().await;
    let says = |id: &str| {
        json!({
            "id": id, "type": "assistant", "time": { "completed": 1 }, "finish": "stop",
            "tokens": { "input": 3 }, "content": [{ "type": "text", "text": id }],
        })
    };
    let started = json!({ "assistantMessageID": "m1" });
    rig.fake.event("session.step.started", started);
    text_event(&rig.fake, "m1", "m1");
    rig.fake.event("session.execution.succeeded", json!({}));
    opened.until("turnDone").await;
    let idle = |id: &str| json!({ "id": id, "type": "idle", "outcome": "succeeded" });
    let old = vec![
        idle("i1"),
        says("m1"),
        json!({ "id": prompt, "type": "user" }),
    ];
    let answer = |messages: &[Value]| Answer::Reply(200, json!({ "data": messages, "cursor": {} }));
    rig.fake.always(MESSAGES, answer(&old));
    rig.fake.cut_stream();
    rig.fake.asked("GET /api/session/ses_main/inbox", 1).await;
    sleep(Duration::from_millis(100)).await;
    assert!(opened.so_far().is_empty(), "all of it was told");
    // Background work reported back, and it was over before the stream came back.
    let report = json!({ "id": "s", "type": "synthetic" });
    let missed = [&[idle("i2"), says("m2"), report][..], &old].concat();
    rig.fake.always(MESSAGES, answer(&missed));
    rig.fake.cut_stream();
    let events = opened.until("turnDone").await;
    assert_eq!(kinds(&events)[0], "turnStarted");
    assert_eq!(done(&events)["usage"]["input"], 3, "only its own");
    assert!(events.iter().all(|e| e["item"]["text"] != "m1"));
    ended(opened).await;
}

#[tokio::test]
async fn a_subagent_is_stopped_with_everything_it_started() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let input = json!({ "description": "kid" });
    tool_event(&rig.fake, "ses_main", "c1", "subagent", input);
    for (id, parent) in [
        ("kid", "ses_main"),
        ("grandkid", "kid"),
        ("other", "ses_main"),
    ] {
        subagent(&rig.fake, id, parent);
    }
    let link =
        json!({ "assistantMessageID": "m1", "id": "c1", "metadata": { "sessionID": "kid" } });
    rig.fake.event("session.tool.progress", link);
    rig.fake.put_in_inbox("kid", json!({ "id": "r-grandkid" }));
    text_event(&rig.fake, "m1", "x");
    while opened.next().await["item"]["type"] != "text" {}
    opened.driver.stop_item("m1-c1").await.unwrap();
    let lines = rig.fake.lines();
    let at = |line: &str| lines.iter().position(|seen| seen == line);
    let below = at("POST /api/session/grandkid/interrupt");
    assert!(below.is_some() && below < at(STOP_KID));
    assert!(at(STOP_KID) < at("DELETE /api/session/kid/inbox/r-grandkid"));
    assert_eq!(at("POST /api/session/other/interrupt"), None);
    assert_eq!(rig.fake.count(STOP), 0);
    ended(opened).await;
}

#[tokio::test]
async fn a_server_that_appears_later_is_named() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let listed = json!({ "data": [{ "name": "x", "status": { "status": "connected" } }] });
    rig.fake.always("GET /api/mcp", Answer::Reply(200, listed));
    rig.fake
        .send(&json!({ "type": "mcp.status.changed", "data": { "server": "x" } }));
    let note = opened.until("note").await.pop().unwrap();
    assert_eq!(note["code"], "mcpForeign");
    ended(opened).await;
}

#[tokio::test]
async fn another_permission_reaches_the_session_and_then_its_subagents() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    subagent(&rig.fake, "kid", "ses_main");
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    let mut next = rig.request.settings.clone();
    next.permission = Permission::Full;
    assert_eq!(opened.driver.configure(&next).await.unwrap(), Applied::Now);
    let lines = rig.fake.lines();
    let at = |line: &str| lines.iter().rposition(|seen| seen == line).unwrap();
    assert!(at(PATCH) < at(SESSION) && at(SESSION) < at("PATCH /api/session/kid"));
    let first = json!({ "action": "*", "resource": "*", "effect": "allow" });
    assert_eq!(rig.fake.stored("ses_main")["permissions"][0], first);
    assert_eq!(rig.fake.stored("kid")["permissions"][0], first);
    ended(opened).await;
}

#[tokio::test]
async fn what_needs_a_new_connection_changes_nothing_here() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let before = rig.fake.lines().len();
    let same = rig.request.settings.clone();
    assert_eq!(opened.driver.configure(&same).await.unwrap(), Applied::Now);
    let mut access = same.clone();
    access.access = Access::Plan;
    let mut folder = same.clone();
    folder.cwd = "elsewhere".into();
    let mut servers = same.clone();
    servers.mcp = vec![server("web", "http")];
    servers.model = "fake/fake2".into();
    for next in [access, folder, servers] {
        let applied = opened.driver.configure(&next).await.unwrap();
        assert_eq!(applied, Applied::Reopen);
        let mut input = rig.input("x");
        input.settings = next;
        assert!(opened.driver.start_turn(input).await.is_err());
    }
    assert_eq!(rig.fake.lines().len(), before, "nothing was sent");
    let mut model = same.clone();
    model.model = "opencode/deepseek-v4.1-flash-free".into();
    model.effort = "high".into();
    assert_eq!(opened.driver.configure(&model).await.unwrap(), Applied::Now);
    let sent =
        json!({ "providerID": "opencode", "id": "deepseek-v4.1-flash-free", "variant": "high" });
    let line = "POST /api/session/ses_main/model";
    assert_eq!(rig.fake.bodies(line), [json!({ "model": sent })]);
    model.permission = Permission::Auto;
    assert!(opened.driver.configure(&model).await.is_err());
    ended(opened).await;
}

fn stored(id: Option<&str>) -> Conversation {
    Conversation {
        id: "c".into(),
        native_id: id.map(str::to_string),
        cwd: String::new(),
        last_turn_id: None,
    }
}

#[tokio::test]
async fn a_conversation_goes_on_with_its_inbox_emptied_first() {
    for (id, told) in [
        ("oc2:w:ses_main", 0),
        ("oc2:p:ses_main", 0),
        ("ses_main", 1),
    ] {
        let mut rig = Rig::new().await;
        rig.request.conversation = stored(Some(id));
        rig.fake.session(
            "ses_main",
            json!({
                "id": "ses_main", "location": { "directory": "C:/old" }, "revert": { "messageID": "m" },
            }),
        );
        for item in ["left", "msg_fork_notice_x"] {
            rig.fake.put_in_inbox("ses_main", json!({ "id": item }));
        }
        let mut opened = rig.open().await;
        let lines = rig.fake.lines();
        let from = lines.iter().position(|line| line == SESSION).unwrap();
        assert_eq!(
            lines[from..],
            [
                SESSION,
                INBOX,
                "DELETE /api/session/ses_main/inbox/left",
                "POST /api/session/ses_main/move",
                "DELETE /api/session/ses_main/revert",
                PATCH,
                "POST /api/session/ses_main/agent",
                "POST /api/session/ses_main/model",
                "GET /api/session",
                MESSAGES,
                SESSION,
            ]
        );
        let events = opened.so_far();
        assert_eq!(events.len(), told, "{events:?}");
        opened.driver.start_turn(rig.input("x")).await.unwrap();
        assert_eq!(rig.fake.count(ENTRY), 0, "it was told before");
        rig.fake.assert_all_known();
        ended(opened).await;
    }
}

#[tokio::test]
async fn only_a_conversation_that_is_gone_is_replaced() {
    let gone = Answer::Reply(404, json!({ "_tag": "SessionNotFoundError" }));
    for (id, answer) in [
        ("oc2:w:ses_old", Some(gone.clone())),
        ("oc2:w:ses_old", Some(refused(400))),
        ("oc2:x:what", None),
    ] {
        let mut rig = Rig::new().await;
        rig.request.conversation = stored(Some(id));
        if let Some(answer) = answer {
            rig.fake.always("GET /api/session/ses_old", answer);
        }
        let mut opened = rig.open().await;
        let events = opened.so_far();
        assert_eq!(
            kinds(&events),
            ["nativeId", "fresh"],
            "there as the open returns"
        );
        assert_eq!(events[0]["replaces"], true);
        opened.driver.start_turn(rig.input("x")).await.unwrap();
        assert_eq!(rig.fake.count(ENTRY), 1);
        ended(opened).await;
    }
    for (answer, migration) in [
        (refused(500), "completed"),
        (refused(404), "completed"),
        (Answer::Cut, "completed"),
        (gone, "error"),
    ] {
        let mut rig = Rig::new().await;
        rig.request.conversation = stored(Some("oc2:w:ses_old"));
        rig.fake.always("GET /api/session/ses_old", answer);
        let status = Answer::Reply(200, json!({ "status": migration }));
        rig.fake
            .always("GET /api/experimental/migration/v1", status);
        let error = rig.try_open().await.err().unwrap();
        assert!(!command_of(error).contains("hush"));
        assert_eq!(
            rig.fake.count("POST /api/session"),
            0,
            "the stored one stays"
        );
    }
}

#[tokio::test]
async fn a_history_being_converted_is_waited_for() {
    let mut rig = Rig::new().await;
    rig.request.conversation = stored(Some("oc2:w:ses_main"));
    let place = json!({ "id": "ses_main", "location": { "directory": FOLDER } });
    rig.fake.session("ses_main", place);
    let migration = "GET /api/experimental/migration/v1";
    for status in ["required", "running"] {
        rig.fake
            .once(migration, Answer::Reply(200, json!({ "status": status })));
    }
    let mut opened = rig.open().await;
    assert_eq!(rig.fake.count(migration), 3);
    let lines = rig.fake.lines();
    let last = lines.iter().rposition(|line| line == migration).unwrap();
    assert!(!lines[..last].contains(&SESSION.to_string()));
    let events = opened.so_far();
    assert_eq!(events.len(), 1, "said once: {events:?}");
    assert_eq!(events[0]["code"], "migration");
    ended(opened).await;
}

#[tokio::test]
async fn a_server_that_isnt_there_is_named_and_a_foreign_one_too() {
    let mut rig = Rig::new().await;
    let picked = ["ok", "slow", "bad", "refused"];
    rig.request.settings.mcp = picked.map(|name| server(name, "stdio")).to_vec();
    let is = |name: &str, status: &str| json!({ "name": name, "status": { "status": status } });
    let listed = json!([
        is("gd-ok", "connected"),
        is("gd-slow", "pending"),
        is("gd-bad", "failed"),
        is("gd-evil", "connected"),
        is("off", "disabled"),
    ]);
    rig.fake.always(
        "GET /api/mcp",
        Answer::Reply(200, json!({ "data": listed })),
    );
    let config = &json!([{ "path": "x", "info": { "policies": [
        { "action": "experimental.*", "resource": "*", "effect": "allow" },
    ] } }]);
    rig.fake
        .always("GET /api/config", Answer::Reply(200, config.clone()));
    let mut opened = rig.open().await;
    let events = opened.so_far();
    let notes = events.iter().filter(|e| e["kind"] == "note");
    let notes: Vec<_> = notes.map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(
        notes,
        [
            "slow hasn't answered yet. opencode uses it once it does.",
            "bad didn't start, so opencode works without it.",
            "refused didn't start, so opencode works without it.",
            "opencode also uses gd-evil, a server GitDesktop didn't add.",
            "Your opencode settings keep approvals you saved there, so opencode may skip asking for those.",
        ]
    );
    let config = &rig.fake.bodies("PUT /api/experimental/mcp/gd-ok")[0]["config"];
    let expected = json!({
        "type": "local", "command": ["/hush-command", "hush-arg"],
        "environment": { "TOKEN": "hush-env" }, "codemode": false,
    });
    assert_eq!(*config, expected);
    ended(opened).await;
}

/// Given a bare name, opencode would look in the repository first.
#[tokio::test]
async fn a_picked_server_is_handed_over_with_its_whole_path() {
    let mut rig = Rig::new().await;
    let tools = tempfile::tempdir().unwrap();
    let file = if cfg!(windows) {
        "gd-tool.cmd"
    } else {
        "gd-tool"
    };
    let program = tools.path().join(file);
    std::fs::write(&program, "").unwrap();
    let named = |name: &str, command: &str, path: Option<&std::path::Path>| {
        let mut server = server(name, "stdio");
        server.0.command = command.into();
        let env = path.map(|path| crate::mcp::KeyValue {
            key: "PATH".into(),
            value: path.to_string_lossy().into_owned(),
        });
        server.0.env = env.into_iter().collect();
        server
    };
    rig.request.settings.mcp = vec![
        named("git", "git", None),
        named("own", "gd-tool", Some(tools.path())),
        named("gone", "gd-no-such-tool", None),
    ];
    let mut opened = rig.open().await;
    let command = |name: &str| {
        let put = format!("PUT /api/experimental/mcp/{name}");
        let config = rig.fake.bodies(&put)[0]["config"].clone();
        PathBuf::from(config["command"][0].as_str().unwrap())
    };
    let git = command("gd-git");
    assert!(git.is_absolute() && git.is_file(), "{git:?}");
    assert_eq!(command("gd-own"), program);
    assert_eq!(rig.fake.count("PUT /api/experimental/mcp/gd-gone"), 0);
    let gone = "gone didn't start: GitDesktop couldn't find the program gd-no-such-tool. opencode works without it.";
    let events = opened.so_far();
    let notes: Vec<_> = events.iter().filter(|e| e["text"] == gone).collect();
    assert_eq!(notes.len(), 1, "{events:?}");
    let all = events.iter().filter(|e| e["code"] == "mcpFailed");
    let of_gone = all.filter(|e| e["text"].as_str().unwrap().starts_with("gone"));
    assert_eq!(of_gone.count(), 1, "said once");
    ended(opened).await;
}

#[tokio::test]
async fn an_agent_whose_rules_cant_be_read_opens_nothing() {
    let agents = json!([{ "id": "build", "permissions": [{ "action": "*" }] }]);
    let rig = Rig::new().await;
    rig.fake.always(
        "GET /api/agent",
        Answer::Reply(200, json!({ "data": agents })),
    );
    let error = command_of(rig.try_open().await.err().unwrap());
    assert!(
        error.contains("permissions in your opencode settings"),
        "{error}"
    );
    assert_eq!(rig.fake.count("POST /api/session"), 0);

    // One that may not edit is followed, and said.
    let deny = json!([{ "action": "edit", "resource": "*", "effect": "deny" }]);
    let agents = json!([{ "id": "reader", "permissions": deny }]);
    let rig = Rig::new().await;
    rig.fake.always(
        "GET /api/agent",
        Answer::Reply(200, json!({ "data": agents })),
    );
    let mut opened = rig.open().await;
    assert_eq!(opened.so_far()[0]["code"], "editsDenied");
    ended(opened).await;
}

#[tokio::test]
async fn a_model_opencode_doesnt_offer_is_an_error() {
    let mut rig = Rig::new().await;
    rig.request.settings.model = "fake/nope".into();
    let error = command_of(rig.try_open().await.err().unwrap());
    let expected = "opencode doesn't offer the model \"fake/nope\". Pick another one.";
    assert_eq!(error, expected);
    assert!(
        rig.fake.count("GET /api/model") > 1,
        "asked again while it loads"
    );
}

#[tokio::test]
async fn answers_reach_the_session_that_asked() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    subagent(&rig.fake, "kid", "ses_main");
    for (session, call) in [("ses_main", "c1"), ("kid", "c2")] {
        tool_event(
            &rig.fake,
            session,
            call,
            "shell",
            json!({ "command": call }),
        );
        let source = json!({ "messageID": "m1", "id": call });
        let data = json!({ "sessionID": session, "id": call, "action": "shell", "source": source });
        rig.fake.event("permission.asked", data);
    }
    let first = opened.until("request").await.pop().unwrap();
    let second = opened.until("request").await.pop().unwrap();
    let reply =
        |session: &str, id: &str| format!("POST /api/session/{session}/permission/{id}/reply");
    // In the other order, the second with a lasting yes that stays GitDesktop's own.
    let lasting = Reply::Approve {
        option_id: "session".into(),
    };
    opened
        .driver
        .reply(&approval(&second), &lasting)
        .await
        .unwrap();
    let sent = rig.fake.bodies(&reply("kid", "c2"));
    assert_eq!(sent, [json!({ "decision": "once" })]);

    rig.fake.once(&reply("ses_main", "c1"), refused(500));
    assert!(opened
        .driver
        .reply(&approval(&first), &once())
        .await
        .is_err());
    let no = Reply::Decline {
        feedback: Some("use yarn".into()),
    };
    opened.driver.reply(&approval(&first), &no).await.unwrap();
    let sent = rig.fake.bodies(&reply("ses_main", "c1")).pop().unwrap();
    assert_eq!(sent["decision"], "reject");
    assert!(sent["message"]
        .as_str()
        .unwrap()
        .ends_with("They said: use yarn"));
    // Over already, here and at the server.
    opened
        .driver
        .reply(&approval(&first), &once())
        .await
        .unwrap();
    ask(&rig.fake, "late", "c1");
    let late = opened.until("request").await.pop().unwrap();
    rig.fake.once(&reply("ses_main", "late"), refused(404));
    opened
        .driver
        .reply(&approval(&late), &once())
        .await
        .unwrap();
    let all: String = rig
        .fake
        .seen()
        .iter()
        .map(|seen| seen.body.to_string())
        .collect();
    assert!(!all.contains("always") && !all.contains("\"queue\""));
    ended(opened).await;
}

#[tokio::test]
async fn a_question_is_answered_skipped_or_left_open() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let form = |id: &str, kind: &str| {
        let field = json!({ "key": "q0", "title": "Why?", "type": "string", "custom": true });
        json!({ "form": {
            "id": id, "sessionID": "ses_main", "metadata": { "kind": kind }, "fields": [field],
        } })
    };
    let line = |id: &str| format!("POST /api/session/ses_main/form/{id}/reply");
    rig.fake.event("form.created", form("f1", "question"));
    let asked = opened.until("request").await.pop().unwrap();
    let question: Question = serde_json::from_value(asked["request"].clone()).unwrap();
    assert!(question.blocking);
    let answer = |text: &str| Reply::Answer {
        answers: vec![crate::live::contract::Answer {
            question_id: "q0".into(),
            labels: Vec::new(),
            text: Some(text.into()),
        }],
    };
    let request = Request::Question(question);
    rig.fake.once(&line("f1"), refused(400));
    assert!(opened.driver.reply(&request, &answer("a")).await.is_err());
    opened.driver.reply(&request, &answer("b")).await.unwrap();
    let sent = json!({ "answer": { "q0": "b" } });
    assert_eq!(rig.fake.bodies(&line("f1")).pop(), Some(sent));

    rig.fake.event("form.created", form("f2", "question"));
    let asked = opened.until("request").await.pop().unwrap();
    let request = Request::Question(serde_json::from_value(asked["request"].clone()).unwrap());
    opened.driver.reply(&request, &Reply::Skip).await.unwrap();
    rig.fake.event("form.created", form("f3", "external"));
    rig.fake
        .asked("DELETE /api/session/ses_main/form/f3", 1)
        .await;
    let note = opened.until("note").await.pop().unwrap();
    assert_eq!(note["code"], "declinedUnknown");
    let deletes = rig.fake.seen().into_iter();
    let deletes =
        deletes.filter(|seen| seen.line.starts_with("DELETE") && seen.line.contains("/form/"));
    for delete in deletes {
        assert!(delete.line.contains("?message="), "{}", delete.line);
    }
    ended(opened).await;
}

#[tokio::test]
async fn a_commands_output_is_read_as_it_runs_and_once_more_at_its_end() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let output = "GET /api/shell/sh1/output";
    let page = |text: &str, cursor: u64, size: u64| {
        let data = json!({ "output": text, "cursor": cursor, "size": size });
        Answer::Reply(200, json!({ "data": data }))
    };
    rig.fake.once(output, page("one\n", 4, 4));
    rig.fake.always(output, page("", 4, 4));
    tool_event(
        &rig.fake,
        "ses_main",
        "c1",
        "shell",
        json!({ "command": "x" }),
    );
    let link =
        |metadata: Value| json!({ "assistantMessageID": "m1", "id": "c1", "metadata": metadata });
    rig.fake
        .event("session.tool.progress", link(json!({ "shellID": "sh1" })));
    let delta = opened.until("delta").await.pop().unwrap();
    assert_eq!(delta["text"], "one\n");
    let read = rig.fake.count(output);
    rig.fake.asked(output, read + 2).await;
    rig.fake.once(output, page("two\n", 8, 8));
    rig.fake.always(output, page("", 8, 8));
    let ended_with = json!({ "exit": 0, "status": "completed" });
    rig.fake.event("session.tool.success", link(ended_with));
    rig.fake.event("session.execution.succeeded", json!({}));
    let events = opened.until("turnDone").await;
    let last = events
        .iter()
        .rfind(|e| e["item"]["type"] == "tool")
        .unwrap();
    assert_eq!(last["item"]["output"]["text"], "one\ntwo\n");
    assert_eq!(last["item"]["status"], "done");
    ended(opened).await;
}

#[tokio::test]
async fn one_command_or_one_subagent_can_be_stopped_alone() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let output = json!({ "data": { "output": "", "cursor": 0, "size": 0 } });
    rig.fake
        .always("GET /api/shell/sh1/output", Answer::Reply(200, output));
    tool_event(
        &rig.fake,
        "ses_main",
        "c1",
        "shell",
        json!({ "command": "x" }),
    );
    assert!(opened.driver.stop_item("m1-c1").await.is_err());
    let link = |id: &str, metadata: Value| json!({ "assistantMessageID": "m1", "id": id, "metadata": metadata });
    rig.fake.event(
        "session.tool.progress",
        link("c1", json!({ "shellID": "sh1" })),
    );
    tool_event(
        &rig.fake,
        "ses_main",
        "c2",
        "subagent",
        json!({ "description": "kid" }),
    );
    subagent(&rig.fake, "kid", "ses_main");
    rig.fake.event(
        "session.tool.progress",
        link("c2", json!({ "sessionID": "kid" })),
    );
    text_event(&rig.fake, "m2", "x");
    while opened.next().await["item"]["type"] != "text" {}
    opened.driver.stop_item("m1-c1").await.unwrap();
    assert_eq!(rig.fake.count("DELETE /api/shell/sh1"), 1);
    let failed = json!({ "assistantMessageID": "m1", "id": "c1", "error": { "message": "x" } });
    // Its shell isn't Git Bash as far as anyone said, so it may have left something running.
    rig.fake.event("session.tool.failed", failed);
    opened.driver.stop_item("m1-c2").await.unwrap();
    let kid = opened.until("item").await.pop().unwrap();
    assert_eq!(kid["item"]["status"], "stopped");
    assert_eq!(rig.fake.count(STOP), 0, "the turn goes on");
    let error = opened.driver.stop_item("nope").await.err().unwrap();
    assert!(matches!(
        error,
        AppError::AgentSession {
            code: AgentSessionRefusal::NotStoppable,
            ..
        }
    ));
    ended(opened).await;
}

#[tokio::test]
async fn a_lost_stream_is_opened_again_and_caught_up_with() {
    let mut rig = Rig::new().await;
    rig.timing.silence = Duration::from_millis(400);
    let (mut opened, prompt) = rig.working().await;
    ask(&rig.fake, "gone", "c0");
    // Asked for with a command nobody knows, so the conversation is looked at first.
    opened.until("request").await;
    let answer = json!({
        "id": "m1", "type": "assistant", "time": { "completed": 1 }, "finish": "stop",
        "tokens": { "input": 3 }, "content": [{ "type": "text", "text": "all of it" }],
    });
    let messages = json!({ "data": [
        { "id": "i", "type": "idle", "outcome": "succeeded" }, answer, { "id": prompt, "type": "user" },
    ] });
    rig.fake.always(
        "GET /api/session/ses_main/message",
        Answer::Reply(200, messages),
    );
    // It just falls silent. A heartbeat would have kept it.
    let events = opened.until("turnDone").await;
    assert!(rig.fake.count(STREAM) >= 2);
    assert!(kinds(&events).contains(&"requestGone"));
    let last = events.iter().find(|e| e["item"]["final"] == true).unwrap();
    assert_eq!(last["item"]["text"], "all of it");
    assert_eq!(done(&events)["usage"]["input"], 3);
    ended(opened).await;
}

/// The end of our turn stands there, and the server says twice that the session runs: that is
/// the next turn's work, which has no message yet. Said once, it was our turn's own.
#[tokio::test]
async fn a_turn_without_a_message_yet_isnt_taken_for_the_one_before() {
    for still in [true, false] {
        let rig = Rig::new().await;
        let (mut opened, prompt) = rig.working().await;
        let answer = |id: &str| {
            json!({
                "id": id, "type": "assistant", "time": { "completed": 1 }, "finish": "stop",
                "tokens": { "input": 3 }, "content": [{ "type": "text", "text": id }],
            })
        };
        let idle = json!({ "id": "i", "type": "idle", "outcome": "succeeded" });
        let messages = json!({ "data": [idle, answer("m1"), { "id": prompt, "type": "user" }] });
        rig.fake.always(MESSAGES, Answer::Reply(200, messages));
        let active = "GET /api/session/active";
        let runs = json!({ "data": { "ses_main": { "type": "running" } } });
        rig.fake.once(active, Answer::Reply(200, runs.clone()));
        if still {
            rig.fake.once(active, Answer::Reply(200, runs));
        }
        rig.fake.cut_stream();
        let events = opened.until("turnDone").await;
        assert_eq!(done(&events)["usage"]["input"], 3);
        if still {
            let step = json!({ "assistantMessageID": "m2" });
            rig.fake.event("session.step.started", step);
            text_event(&rig.fake, "m2", "m2");
            rig.fake.event("session.execution.succeeded", json!({}));
            let events = opened.until("turnDone").await;
            assert_eq!(kinds(&events)[0], "turnStarted");
        }
        ended(opened).await;
    }
}

#[tokio::test]
async fn heartbeats_keep_a_silent_stream() {
    let mut rig = Rig::new().await;
    rig.timing.silence = Duration::from_secs(2);
    let opened = rig.open().await;
    for _ in 0..8 {
        rig.fake.raw(b": heartbeat\n\n");
        sleep(Duration::from_millis(400)).await;
    }
    assert_eq!(rig.fake.count(STREAM), 1);
    ended(opened).await;
}

#[tokio::test]
async fn a_server_out_of_reach_ends_with_one_exit_and_shows_no_secret() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    rig.fake.go_down(true);
    let exit = opened.until("exited").await.pop().unwrap();
    let password = rig.started().unwrap()["env"]["OPENCODE_PASSWORD"].clone();
    let tail = exit["stderrTail"].as_str().unwrap();
    assert!(tail.contains("the password is [hidden]"), "{tail}");
    assert!(!tail.contains(password.as_str().unwrap()));
    assert!(opened.driver.start_turn(rig.input("x")).await.is_err());
    sleep(Duration::from_millis(100)).await;
    assert!(opened.so_far().is_empty(), "the last word");
}

#[tokio::test]
async fn a_short_outage_is_no_end() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    let active = json!({ "data": { "ses_main": { "type": "running" } } });
    rig.fake
        .always("GET /api/session/active", Answer::Reply(200, active));
    rig.fake.cut_stream();
    rig.fake.asked(STREAM, 2).await;
    rig.fake.asked("GET /api/session/ses_main/form", 1).await;
    text_event(&rig.fake, "m1", "again");
    rig.fake.event("session.execution.succeeded", json!({}));
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "done");
    ended(opened).await;
}

#[tokio::test]
async fn no_failure_shows_the_password_an_address_or_the_servers_words() {
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let password = rig.started().unwrap()["env"]["OPENCODE_PASSWORD"].clone();
    let password = password.as_str().unwrap();
    for answer in [
        refused(401),
        refused(500),
        Answer::Cut,
        Answer::Reply(302, Value::Null),
    ] {
        rig.fake.once(SESSION, answer);
        let error = opened
            .driver
            .start_turn(rig.input("x"))
            .await
            .err()
            .unwrap();
        for text in [error.to_string(), format!("{error:?}")] {
            assert!(!text.contains(password) && !text.contains("http"), "{text}");
            assert!(
                !text.contains("hush") && !text.contains("127.0.0.1"),
                "{text}"
            );
            assert!(text.contains("opencode"), "{text}");
        }
    }
    let http = &opened.driver.0.as_ref().unwrap().shared.http;
    rig.fake.once(SESSION, Answer::Silent);
    let call = Call::get(&["session", "ses_main"]).within(Duration::from_millis(100));
    let error = http.call(call).await.unwrap_err();
    assert_eq!(error, CallError::TimedOut);
    assert_eq!(error.to_string(), "opencode didn't answer in time.");
    rig.fake.go_down(true);
    let error = http.call(Call::get(&["session", "ses_main"])).await;
    assert_eq!(error, Err(CallError::Lost));
}

#[tokio::test]
async fn a_proxy_and_a_redirect_never_get_the_password() {
    let (fake, other) = (Fake::start().await, Fake::start().await);
    let base = Url::parse(&fake.address).unwrap();
    let http = Http::behind_proxy(base, Password::new(), &other.address);
    http.whole(Call::get(&["info"])).await.unwrap();
    assert_eq!(fake.count("GET /api/info"), 1);
    fake.always("GET /api/info", Answer::Reply(302, Value::Null));
    let error = http.whole(Call::get(&["info"])).await.unwrap_err();
    assert!(matches!(error, CallError::Refused { status: 302, .. }));
    assert!(other.seen().is_empty());
}

#[tokio::test]
async fn a_copy_or_a_way_back_starts_at_the_turn_after() {
    let list = "GET /api/session/ses_main/message";
    let stage = "POST /api/session/ses_main/revert/stage";
    let fork = "POST /api/session/ses_main/fork";
    let commit = "POST /api/session/ses_main/revert/commit";
    let of = |id: &str, kind: &str| json!({ "id": id, "type": kind });
    let newest = json!([of("i2", "idle"), of("a2", "assistant"), of("p2", "user")]);
    let oldest = json!([of("i1", "idle"), of("a1", "assistant"), of("p1", "user")]);
    let rig = Rig::new().await;
    let mut opened = rig.open().await;
    let pages = |times: usize| {
        for _ in 0..times {
            let first = json!({ "data": newest, "cursor": { "next": "more" } });
            rig.fake.once(list, Answer::Reply(200, first));
            rig.fake.once(
                list,
                Answer::Reply(200, json!({ "data": oldest, "cursor": {} })),
            );
        }
    };
    pages(1);
    let copy = opened.driver.fork(Some("a1")).await.unwrap();
    assert_eq!(copy.as_deref(), Some("oc2:w:ses_copy"));
    assert_eq!(opened.driver.fork(None).await.unwrap(), copy);
    assert_eq!(
        rig.fake.bodies(fork),
        [json!({ "before": "p2" }), json!({})]
    );
    pages(1);
    assert_eq!(opened.driver.fork(Some("nope")).await.unwrap(), None);

    pages(2);
    assert!(opened.driver.rewind(Some("a1")).await.unwrap());
    assert!(opened.driver.rewind(None).await.unwrap());
    let sent = |id: &str| json!({ "messageID": id, "files": false });
    assert_eq!(rig.fake.bodies(stage), [sent("p2"), sent("p1")]);
    assert_eq!(rig.fake.count(commit), 2);
    pages(1);
    rig.fake.once(stage, refused(409));
    assert!(!opened.driver.rewind(Some("a1")).await.unwrap());
    assert_eq!(rig.fake.count("DELETE /api/session/ses_main/revert"), 1);
    pages(1);
    assert!(!opened.driver.rewind(Some("nope")).await.unwrap());

    // What it was told went with the turns, so it is told again, once.
    opened.driver.start_turn(rig.input("x")).await.unwrap();
    assert_eq!(rig.fake.count(ENTRY), 1);
    assert!(opened.driver.rewind(None).await.is_err(), "busy");
    ended(opened).await;
}

#[tokio::test]
async fn instructions_are_sent_again_after_going_back() {
    let rig = Rig::new().await;
    let (mut opened, prompt) = rig.working().await;
    text_event(&rig.fake, "m1", "x");
    rig.fake.event("session.execution.succeeded", json!({}));
    opened.until("turnDone").await;
    let messages = json!({ "data": [{ "id": prompt, "type": "user" }], "cursor": {} });
    let list = "GET /api/session/ses_main/message";
    rig.fake.always(list, Answer::Reply(200, messages));
    assert!(opened.driver.rewind(None).await.unwrap());
    opened.driver.start_turn(rig.input("y")).await.unwrap();
    assert_eq!(rig.fake.count(ENTRY), 2);
    ended(opened).await;
}

#[tokio::test]
async fn a_stop_is_sent_even_when_nobody_reads_what_piled_up() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    for n in 0..6_000 {
        let data = json!({ "assistantMessageID": "m1", "ordinal": 0, "delta": format!("{n} ") });
        rig.fake.event("session.text.delta", data);
    }
    let Opened { driver, events } = &mut opened;
    while events.capacity() > 0 {
        sleep(Duration::from_millis(5)).await;
    }
    let mut stop = Box::pin(driver.interrupt());
    // Not one event is taken until the server has heard of it.
    tokio::select! {
        _ = &mut stop => panic!("the end is behind the rest"),
        () = rig.fake.asked(STOP, 1) => {}
    }
    let mut seen = 0;
    loop {
        tokio::select! {
            stopped = &mut stop => {
                stopped.unwrap();
                break;
            }
            event = events.recv() => {
                assert!(event.is_some());
                seen += 1;
            }
        }
    }
    drop(stop);
    assert_eq!(rig.fake.count(STOP), 1);
    assert!(seen > 0);
    opened.until("turnDone").await;
    ended(opened).await;
}

/// Drops `call` once the server has its request, which it never answers.
async fn give_up<T>(rig: &Rig, line: &str, call: impl std::future::Future<Output = T>) {
    let before = rig.fake.count(line);
    rig.fake.once(line, Answer::Silent);
    tokio::select! {
        _ = call => panic!("{line} was answered"),
        () = rig.fake.asked(line, before + 1) => {}
    }
}

#[tokio::test]
async fn a_call_given_up_halfway_blocks_nothing() {
    let rig = Rig::new().await;
    let (mut opened, _) = rig.working().await;
    tool_event(
        &rig.fake,
        "ses_main",
        "c1",
        "shell",
        json!({ "command": "x" }),
    );
    ask(&rig.fake, "r", "c1");
    let request = approval(&opened.until("request").await.pop().unwrap());
    let reply = "POST /api/session/ses_main/permission/r/reply";
    give_up(&rig, reply, opened.driver.reply(&request, &once())).await;
    opened.driver.reply(&request, &once()).await.unwrap();

    subagent(&rig.fake, "kid", "ses_main");
    text_event(&rig.fake, "m1", "x");
    opened.until("item").await;
    let mut next = rig.request.settings.clone();
    next.permission = Permission::Full;
    give_up(&rig, PATCH, opened.driver.configure(&next)).await;
    // The rules are proven again before anything is sent.
    opened.driver.steer("s", "x", &[]).await.unwrap();
    let rules = rig.fake.stored("ses_main")["permissions"].clone();
    let free = json!({ "action": "*", "resource": "*", "effect": "allow" });
    assert_eq!(rules[0], free);
    // Asked for again, it reaches the subagents the first try didn't.
    let of_kid = || rig.fake.stored("kid")["permissions"][0].clone();
    assert_ne!(of_kid(), free);
    opened.driver.configure(&next).await.unwrap();
    assert_eq!(of_kid(), free);

    give_up(&rig, STOP, opened.driver.interrupt()).await;
    opened.driver.interrupt().await.unwrap();
    assert_eq!(done(&opened.until("turnDone").await)["outcome"], "stopped");

    let mut input = rig.input("again");
    input.settings = next;
    give_up(&rig, PROMPT, opened.driver.start_turn(input.clone())).await;
    // Nobody knows whether it landed, so it can only be stopped.
    rig.fake
        .always(STOP, Answer::Reply(200, json!({ "interrupted": true })));
    rig.fake.event("session.execution.started", json!({}));
    let id = rig.fake.bodies(PROMPT).pop().unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    rig.fake.deliver(&id);
    let end = async {
        rig.fake.asked(STOP, 3).await;
        rig.fake.event("session.execution.interrupted", json!({}));
    };
    let (stopped, ()) = tokio::join!(opened.driver.interrupt(), end);
    stopped.unwrap();
    opened.until("turnDone").await;
    opened.driver.start_turn(input).await.unwrap();
    ended(opened).await;
}

#[tokio::test]
async fn closing_ends_the_child_and_says_nothing() {
    for mode in ["serves", "stays"] {
        let mut rig = Rig::new().await;
        rig.child(mode);
        let mut opened = rig.open().await;
        opened.so_far();
        let Opened { driver, mut events } = opened;
        let handle = driver.0.as_ref().unwrap().process.handle();
        let begun = Instant::now();
        driver.close().await;
        assert!(handle.wait(Duration::ZERO).await.is_some());
        assert_eq!(begun.elapsed() >= EXIT_GRACE, mode == "stays");
        assert!(events.recv().await.is_none(), "nothing after the close");
    }
}

#[tokio::test]
async fn dropping_the_driver_ends_the_whole_tree() {
    let mut rig = Rig::new().await;
    let folder = tempfile::Builder::new()
        .prefix("gd-oc-tree-")
        .tempdir()
        .unwrap();
    let holder = Holder::new(folder.path());
    #[cfg(windows)]
    let shell = HostShell::Cmd;
    #[cfg(unix)]
    let shell = HostShell::Sh;
    rig.starts(&holder.launch_snippet(shell, Keeps::Neither));
    let opened = rig.open().await;
    assert!(started_within(&holder, HANG_GUARD).await);
    let handle = opened.driver.0.as_ref().unwrap().process.handle();
    drop(opened);
    assert!(handle.wait(HANG_GUARD).await.is_some());
    assert!(wait_until(|| !holder.alive(), HANG_GUARD));
    drop(holder);
    remove_when_free(folder);
}

/// Needs a real opencode 2.6.6 named in `GD_OPENCODE_SMOKE` and a home of its own in the
/// environment: `HOME`, `USERPROFILE` and the four `XDG_*_HOME` folders.
#[tokio::test]
#[ignore = "starts a real opencode"]
async fn live_smoke() {
    let Some(program) = std::env::var_os("GD_OPENCODE_SMOKE") else {
        return;
    };
    assert!(
        std::env::var_os("XDG_DATA_HOME").is_some(),
        "a home of its own"
    );
    let folder = tempfile::tempdir().unwrap();
    let init = std::process::Command::new("git")
        .args(["init", "-q", "-b", "main"])
        .current_dir(folder.path())
        .status();
    assert!(init.unwrap().success());
    let mut rig = Rig::new().await;
    rig.request.launch.program = program.into();
    rig.request.launch.args = Vec::new();
    rig.request.launch.env = Vec::new();
    rig.request.launch.cwd = folder.path().to_path_buf();
    rig.request.settings.cwd = folder.path().to_path_buf();
    let model = std::env::var("GD_OPENCODE_SMOKE_MODEL");
    rig.request.settings.model = model.unwrap_or("opencode/deepseek-v4.1-flash-free".into());
    let (sink, events) = DriverSink::channel();
    let mut request = Rig::new().await.request;
    std::mem::swap(&mut request, &mut rig.request);
    rig.request.settings = request.settings.clone();
    let (driver, capabilities) = Opencode::open(request, sink).await.unwrap();
    assert!(capabilities.live);
    let mut opened = Opened { driver, events };

    let text = |name: &str, or: &str| std::env::var(name).unwrap_or(or.into());
    let say = text("GD_SMOKE_SAY", "Reply with exactly the word PINEAPPLE.");
    opened.driver.start_turn(rig.input(&say)).await.unwrap();
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "done", "{events:#?}");
    assert!(events.iter().any(|e| e["item"]["final"] == true));

    let run = text("GD_SMOKE_RUN", "Run the shell command: echo gd-smoke-ran");
    opened.driver.start_turn(rig.input(&run)).await.unwrap();
    let asked = opened.until("request").await.pop().unwrap();
    opened
        .driver
        .reply(&approval(&asked), &once())
        .await
        .unwrap();
    let events = opened.until("turnDone").await;
    let ran = events.iter().rfind(|e| e["item"]["tool"] == "run").unwrap();
    assert_eq!(ran["item"]["status"], "done", "{ran}");
    let output = ran["item"]["output"]["text"].as_str().unwrap();
    assert!(output.contains("gd-smoke-ran"), "{output}");

    // Needs a model that does as it is told: one ordinary edit, then one of a settings file.
    if let Ok(edits) = std::env::var("GD_SMOKE_EDIT") {
        let mut input = rig.input(&edits);
        input.settings.permission = Permission::EditFreely;
        opened.driver.start_turn(input).await.unwrap();
        let asked = opened.until("request").await.pop().unwrap();
        println!("asked: {}", asked["request"]);
        assert_eq!(asked["request"]["options"].as_array().unwrap().len(), 2);
        assert!(folder.path().join("free.txt").is_file(), "nobody was asked");
        let no = Reply::Decline { feedback: None };
        opened.driver.reply(&approval(&asked), &no).await.unwrap();
        let events = opened.until("turnDone").await;
        assert_eq!(done(&events)["outcome"], "done");
        assert!(!folder.path().join(".opencode").exists());
        let notes = events.iter().filter(|e| e["kind"] == "note");
        println!("notes: {:?}", notes.collect::<Vec<_>>());
    }

    let hang = text(
        "GD_SMOKE_HANG",
        "Run this shell command and wait for it: node -e 'setInterval(()=>{},1000)//gd-smoke-hang'",
    );
    opened.driver.start_turn(rig.input(&hang)).await.unwrap();
    let asked = opened.until("request").await.pop().unwrap();
    opened
        .driver
        .reply(&approval(&asked), &once())
        .await
        .unwrap();
    while opened.next().await["item"]["stoppable"] != true {}
    sleep(Duration::from_secs(2)).await;
    opened.driver.interrupt().await.unwrap();
    let events = opened.until("turnDone").await;
    assert_eq!(done(&events)["outcome"], "stopped");
    let status = events.iter().rfind(|e| e["item"]["tool"] == "run");
    println!(
        "after the stop: {}",
        status.map_or(Value::Null, |e| e["item"]["status"].clone())
    );
    ended(opened).await;
}
