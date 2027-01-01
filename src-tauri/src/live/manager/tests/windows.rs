//! Two windows over one folder of sessions.

use super::*;
use crate::live::contract::ForkInput;

async fn look(rig: &Rig) {
    rig.host.look();
}

/// Every command of a session that writes. Together with the ones that only read, and those
/// that aren't about one session, these are all there are.
const WRITES: [&str; 16] = [
    "send",
    "queue",
    "stop",
    "stop_item",
    "continue",
    "reply",
    "configure",
    "start_editing",
    "rewind",
    "fork",
    "keep",
    "branch",
    "discard",
    "resume",
    "remove",
    "relocate",
];
const READS: [&str; 10] = [
    "open",
    "recount",
    "close",
    "has_work",
    "ignored",
    "nested_refusal",
    "search",
    "set_aside",
    "commits",
    "find_branch",
];
const OTHERS: [&str; 8] = [
    "watch",
    "create",
    "attachment_add",
    "capabilities",
    "shutdown",
    "reopen",
    "schedule_create",
    "schedule_change",
];

fn commands() -> Vec<String> {
    let source = include_str!("../../commands.rs");
    let names = source.split("pub async fn agent_").skip(1);
    names
        .map(|rest| {
            let name = rest.split('(').next().unwrap().split('<').next().unwrap();
            let name = name.strip_prefix("sessions_").unwrap_or(name);
            name.strip_prefix("session_").unwrap_or(name).to_string()
        })
        .collect()
}

/// The page and the commands are typed apart from each other, and a name one of them spells
/// differently fails only when it is used.
#[test]
fn the_page_calls_every_command_by_its_name_and_arguments() {
    let from_crate = |path: &str| {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    };
    let page = from_crate("../src/features/agent/api.ts");
    let registered = from_crate("src/lib.rs");
    let source = include_str!("../../commands.rs");
    let mut called = 0;
    for rest in source.split("pub async fn ").skip(1) {
        let (head, _) = rest.split_once("-> ").unwrap();
        let (name, arguments) = head.split_once('(').unwrap();
        assert!(
            registered.contains(&format!("live::commands::{name},")),
            "{name} isn't registered"
        );
        let Some((_, call)) = page.split_once(&format!("\"{name}\"")) else {
            // The update path calls these two.
            let ends = ["agent_sessions_shutdown", "agent_sessions_reopen"];
            assert!(ends.contains(&name), "{name}");
            continue;
        };
        called += 1;
        let call = call.split("invoke").next().unwrap();
        let named = arguments
            .split(": ")
            .filter_map(|part| part.split_whitespace().last());
        let is_name = |word: &&str| word.chars().all(|c| c.is_ascii_lowercase() || c == '_');
        for argument in named.filter(is_name).filter(|name| *name != "sessions") {
            let mut words = argument.split('_');
            let mut camel = words.next().unwrap().to_string();
            for word in words {
                camel += &word[..1].to_uppercase();
                camel += &word[1..];
            }
            assert!(call.contains(&camel), "{name} isn't given {camel}: {call}");
        }
    }
    let ends = ["shutdown", "reopen"].map(|end| format!("\"agent_sessions_{end}\""));
    let ends = ends
        .iter()
        .filter(|end| page.contains(end.as_str()))
        .count();
    assert_eq!(called, 32 + ends);
    let all = page.matches("(\"agent_").count();
    assert_eq!(all, called, "the page calls a command that isn't there");
}

#[tokio::test]
async fn a_session_another_window_runs_can_only_be_read() {
    let mut all: Vec<String> = [&WRITES[..], &READS[..], &OTHERS[..]]
        .concat()
        .iter()
        .map(|name| name.to_string())
        .collect();
    let mut there = commands();
    all.sort();
    there.sort();
    assert_eq!(all, there, "say what the new command does here");

    let first = Rig::new().await.watched().await;
    let (id, script) = first.finished(json!({}), "b.txt").await;
    first.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    script.emit(tool("job", "running")).await;
    first
        .page
        .row(&id, "the tool", |row| row.activity.is_some())
        .await;

    let second = first.another().watched().await;
    let row = second.page.rows(&id).pop().unwrap();
    assert!(row.held_elsewhere);
    assert_eq!(row.phase, Phase::Running, "not cut off: it runs there");
    let page = TestPage::new();
    let shown = second.manager.open(&id, 1, Box::new(page)).await.unwrap();
    assert!(shown.held_elsewhere);
    assert_eq!((shown.phase, shown.turns.len()), (Phase::Running, 2));
    assert_eq!(shown.turns[1].outcome, None);

    let manager = &second.manager;
    let before = std::fs::read(first.dir(&id).join("log.jsonl")).unwrap();
    for name in WRITES {
        let gone = || "x".to_string();
        let result = match name {
            "send" => second.send(&id, "Me too").await.map(|_| ()),
            "queue" => manager.queue(&id, QueueOp::Resume).await,
            "stop" => manager.stop(&id).await,
            "stop_item" => manager.stop_item(&id, gone()).await,
            "continue" => manager.go_on(&id).await,
            "reply" => {
                // A request that isn't there reads as answered, whoever asks.
                let replied = manager.reply(&id, gone(), Reply::Skip).await.unwrap();
                assert_eq!(replied, Replied::AlreadyClosed);
                continue;
            }
            "configure" => {
                let patch = serde_json::from_value(json!({ "pinned": true })).unwrap();
                manager.configure(&id, patch).await.map(|_| ())
            }
            "start_editing" => {
                let here = NewWorkspace::Checkout;
                manager.start_editing(&id, here, None).await
            }
            "rewind" => manager.rewind(&id, None, false).await,
            "fork" => {
                let input = json!({ "id": id, "as": "side", "workspace": { "mode": "share" } });
                let input: ForkInput = serde_json::from_value(input).unwrap();
                manager.fork(input).await.map(|_| ())
            }
            "keep" => manager.keep(&id, false, None).await,
            "branch" => {
                let nothing = BranchWish::default();
                manager.branch(&id, nothing).await.map(|_| ())
            }
            "discard" => manager.discard(&id, None, None).await.map(|_| ()),
            // Neither is for a session that isn't kept.
            "resume" => {
                manager.resume(&id).await.unwrap();
                continue;
            }
            "remove" => {
                assert!(manager.remove(&id).await.is_err());
                continue;
            }
            "relocate" => {
                let left = manager.relocate(&first.repo, "/new").await.unwrap();
                assert_eq!(left, [id.as_str()]);
                continue;
            }
            other => panic!("no call for {other}"),
        };
        assert_eq!(code(result), AgentSessionRefusal::HeldElsewhere, "{name}");
    }
    let after = std::fs::read(first.dir(&id).join("log.jsonl")).unwrap();
    assert_eq!(before, after, "the other window's log was written to");
}

#[tokio::test]
async fn a_turn_of_another_window_has_the_folder_until_it_is_over() {
    let first = Rig::new().await.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, script) = first.started(checkout.clone()).await;
    let to_plan = serde_json::from_value(json!({ "access": "plan" })).unwrap();
    first.manager.configure(&id, to_plan).await.unwrap();

    let second = first.another().watched().await;
    let beside = || second.manager.create(second.input(checkout.clone()));
    assert_eq!(code(beside().await), AgentSessionRefusal::FolderBusy);
    script.emit(done()).await;
    let is_over = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    first.page.row(&id, "its end", is_over).await;
    beside().await.unwrap();
}

/// To open a session there is an actor of its own, which has no connection to see it by.
#[tokio::test]
async fn work_that_another_window_left_running_has_the_folder_when_it_is_opened_too() {
    let first = Rig::new().await.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, script) = first.started(checkout.clone()).await;
    script.emit(tool("job", "running")).await;
    script.emit(done()).await;
    let is_beside = |row: &SessionSummary| row.phase == Phase::Idle && row.background;
    first.page.row(&id, "the turn's end", is_beside).await;
    let to_plan = serde_json::from_value(json!({ "access": "plan" })).unwrap();
    first.manager.configure(&id, to_plan).await.unwrap();

    let second = first.another().watched().await;
    assert!(second.page.rows(&id).pop().unwrap().background);
    let page = Box::new(TestPage::new());
    let shown = second.manager.open(&id, 1, page).await.unwrap();
    assert!(shown.held_elsewhere);
    let beside = || second.manager.create(second.input(checkout.clone()));
    let says = "Something \"Do it\" started is still running in this folder. Stop it in that session, then try again.";
    assert_eq!(why(beside().await), says);
    script.emit(tool("job", "ok")).await;
    let is_over = |row: &SessionSummary| !row.background;
    first.page.row(&id, "the job's end", is_over).await;
    beside().await.unwrap();
}

/// The other window has read a message as sent, and its agent has read it since.
#[tokio::test]
async fn a_window_that_only_reads_a_session_leaves_nothing_in_it() {
    let first = Rig::plain().watched().await;
    let (id, script) = first.started(plan()).await;
    first.send(&id, "And the docs").await.unwrap();
    let Call::Steer { item_id, .. } = script.called("steer", 1).await else {
        unreachable!()
    };
    let second = first.another().watched().await;
    let page = Box::new(TestPage::new());
    let shown = second.manager.open(&id, 1, page).await.unwrap();
    assert!(shown.held_elsewhere);
    script
        .emit(driver(json!({ "kind": "steerRead", "itemId": item_id })))
        .await;
    guarded("the message is read", async {
        while !json!(first.logged(&id).turns)
            .to_string()
            .contains("\"read\"")
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    let log = first.dir(&id).join("log.jsonl");
    let before = std::fs::read(&log).unwrap();
    second.shut_down().await;
    assert!(before == std::fs::read(&log).unwrap(), "it was written to");
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle;
    first.page.row(&id, "its end", idle).await;
    let logged = first.logged(&id);
    assert_eq!((logged.turns.len(), logged.queue.len()), (1, 0));
}

/// A page tells of a turn that ended only when it ended in its own window.
#[tokio::test]
async fn a_window_hears_of_the_end_before_the_session_is_free() {
    let first = Rig::plain().watched().await;
    let (id, script) = first.started(plan()).await;
    let second = first.another().watched().await;
    let page = TestPage::new();
    second
        .manager
        .open(&id, 1, Box::new(page.clone()))
        .await
        .unwrap();
    script.emit(said("t", "Done here.")).await;
    script.emit(done()).await;
    first
        .page
        .row(&id, "its end", |row| row.last.is_some())
        .await;
    first.shut_down().await;

    // A child that another test starts can hold the lock a moment longer.
    guarded("the lock", async {
        while DriverLock::probe(&first.dir(&id)).await {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    look(&second).await;
    second
        .page
        .row(&id, "the release", |row| !row.held_elsewhere)
        .await;
    let rows = second.page.rows(&id);
    let told: Vec<_> = rows
        .iter()
        .map(|row| (row.last.is_some(), row.held_elsewhere))
        .collect();
    assert_eq!(told, [(false, true), (true, true), (true, false)]);
    // Its open page has the lines it missed.
    let ended = |event: &Value| event["kind"] == "turnEnded" && event["seq"].is_u64();
    assert!(page.events().iter().any(ended));
    second.send(&id, "My turn").await.unwrap();
}

#[tokio::test]
async fn sessions_of_another_window_come_change_and_go() {
    let first = Rig::plain().watched().await;
    let second = first.another().watched().await;
    let (id, script) = first.finished(plan(), "").await;
    look(&second).await;
    let row = second.page.row(&id, "the new one", |_| true).await;
    assert!(row.held_elsewhere, "its connection is still open there");
    let named = serde_json::from_value(json!({ "title": "Better" })).unwrap();
    first.manager.configure(&id, named).await.unwrap();
    look(&second).await;
    second
        .page
        .row(&id, "the new title", |row| row.title == "Better")
        .await;
    first.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(script.names().last(), Some(&"close"));
    look(&second).await;
    second.page.gone(&id).await;
}

/// A folder that holds no session is neither shown nor touched.
#[tokio::test]
async fn an_unreadable_log_stays_where_it_is() {
    let rig = Rig::plain();
    let broken = rig.dir("broken");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(broken.join("log.jsonl"), "nothing\n").unwrap();
    std::fs::create_dir_all(rig.dir("no-log")).unwrap();
    std::fs::write(rig.root.path().join("sessions/imported.json"), "{}").unwrap();
    write_session(&rig.dir("fine"), json!({}), &[]);
    rig.watch().await;
    let all = &rig.page.events()[0]["summaries"];
    assert_eq!(all.as_array().unwrap().len(), 1);
    assert!(broken.join("log.jsonl").exists());
    // Once it holds one, it is shown.
    std::fs::remove_dir_all(&broken).unwrap();
    write_session(&broken, json!({}), &[]);
    look(&rig).await;
    rig.page.row("broken", "the repaired one", |_| true).await;
}

#[tokio::test]
async fn a_new_watch_drops_what_the_old_page_had_open() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.started(plan()).await;
    let old = TestPage::new();
    let open = |page: &TestPage, name| rig.manager.open(&id, name, Box::new(page.clone()));
    open(&old, 1).await.unwrap();
    let next = Rig {
        page: TestPage::new(),
        manager: rig.manager.clone(),
        host: rig.host.clone(),
        root: Arc::clone(&rig.root),
        repo: rig.repo.clone(),
    };
    next.watch().await;
    let new = TestPage::new();
    open(&new, 2).await.unwrap();
    let (old_had, list_had) = (old.events().len(), rig.page.events().len());
    script.emit(said("t", "Hello")).await;
    script.emit(done()).await;
    new.until("the end", |events| {
        events
            .iter()
            .any(|e| e["kind"] == "turnEnded")
            .then_some(())
    })
    .await;
    next.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    assert_eq!(old.events().len(), old_had);
    assert_eq!(rig.page.events().len(), list_had);

    rig.manager.close(&id, 2).await;
    let had = new.events().len();
    rig.send(&id, "Again").await.unwrap();
    script.called("startTurn", 2).await;
    assert_eq!(new.events().len(), had, "a closed page hears nothing");
}
