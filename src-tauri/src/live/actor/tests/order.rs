//! What holds however the timing falls: no message is lost or sent twice, and each turn's
//! outcome is its own.

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::task::{Context, Waker};

use tokio::task::unconstrained;

use super::super::turns::{note_of_files, MessageEnd};
use super::flagged::question::{edit, OURS};
use super::steers::{done_holding, started_with};
use super::*;
use crate::live::driver::DriverSink;

fn queued(id: &str, text: &str) -> Queued {
    Queued {
        id: id.into(),
        prompt: plain_prompt(text),
        at: 1,
    }
}

fn kinds(rig: &Rig) -> Vec<String> {
    let path = rig.root.path().join("s1").join("log.jsonl");
    let log = std::fs::read_to_string(path).unwrap();
    let kinds = log.lines().map(|line| {
        let line: Value = serde_json::from_str(line).unwrap();
        line["kind"].as_str().unwrap().to_string()
    });
    kinds.collect()
}

#[tokio::test]
async fn opening_a_session_starts_nothing() {
    let rig = Rig::new(EDIT).await;
    rig.write_as_another(SessionEvent::QueueChanged {
        queue: vec![queued("q1", "later")],
        paused: None,
    })
    .await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.handle.close(9).await;
    let page = Box::new(TestPage::new());
    assert_eq!(rig.handle.open(2, page).await.unwrap().queue.len(), 1);
    assert!(rig.logged().turns.is_empty());
    assert!(rig.script.names().is_empty());
    // The first thing the user does takes the session, and the queue waits for them.
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert_eq!(rig.logged().paused, Some(Paused::Restart));
    rig.handle.queue(QueueOp::Resume).await.unwrap();
    rig.asked(1).await;
    assert!(rig.logged().queue.is_empty());
}

#[tokio::test]
async fn a_message_is_never_in_neither_place() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("two").await;
    let id = rig.logged().queue[0].id.clone();
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.asked(2).await, id, "one id for both places");
    let kinds = kinds(&rig);
    let at = |kind: &str| {
        let all = kinds.iter().enumerate().filter(|(_, k)| *k == kind);
        all.map(|(at, _)| at).collect::<Vec<_>>()
    };
    assert!(at("turnStarted")[1] < at("queueChanged")[1], "{kinds:?}");

    // GitDesktop was killed between the two lines.
    rig.handle.shutdown().await;
    rig.write_as_another(SessionEvent::QueueChanged {
        queue: vec![queued(&id, "two"), queued("q9", "three")],
        paused: None,
    })
    .await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    let logged = rig.logged();
    assert_eq!(logged.queue, [queued("q9", "three")]);
    assert_eq!(logged.paused, Some(Paused::Restart));
}

/// Its turn was withdrawn for the CLI's own, so it is in the log already when it comes up.
#[tokio::test]
async fn a_withdrawn_message_gets_a_turn_of_its_own_later() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("two").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.emit(turn_done(Outcome::Done)).await;
    let started =
        |event: &SessionEvent| matches!(event, SessionEvent::TurnStarted { .. }).then_some(());
    rig.page.see("its turn", 2, started).await;
    rig.emit(cli_turn(None)).await;
    rig.page.see("the CLI's turn", 3, started).await;
    let log = kinds(&rig);
    let last = |kind: &str| log.iter().rposition(|k| k == kind).unwrap();
    assert!(last("queueChanged") < last("rewound"), "{log:?}");
    gate.add_permits(9);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(2).await;
    let turns = rig.logged().turns;
    let shown: Vec<_> = turns.iter().filter(|turn| !turn.hidden).collect();
    let shown: Vec<_> = shown.iter().map(|turn| &*turn.prompt.text).collect();
    assert_eq!(shown, ["one", "", "two"]);
    let ids: HashSet<_> = turns.iter().map(|turn| &turn.id).collect();
    assert_eq!(ids.len(), 4);
    assert!(rig.logged().queue.is_empty());
}

#[tokio::test]
async fn a_stop_right_before_quitting_stays_a_stop() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.handle.stop().await.unwrap();
    rig.handle.shutdown().await;
    assert_eq!(rig.logged().turns[0].outcome, Some(Outcome::Stopped));
}

/// Our turn is withdrawn while its settings are on their way to the driver.
#[tokio::test]
async fn the_clis_own_turn_isnt_judged_by_our_settings() {
    for reopens in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        let none = Capabilities {
            permission_live: false,
            ..fake::capabilities()
        };
        rig.emit(DriverEvent::Capabilities { capabilities: none })
            .await;
        rig.look().await;
        rig.configure(json!({ "mcpServers": ["x"] })).await.unwrap();
        let server = json!({ "id": "x", "name": "X", "transport": "stdio", "command": "c",
            "args": [], "env": [], "url": "", "headers": [] });
        let server = ResolvedMcp(serde_json::from_value(server).unwrap());
        rig.host.world(|world| world.mcp = vec![server]);
        rig.script.hold("configure");
        if reopens {
            rig.script.set_applied(Applied::Reopen);
        } else {
            rig.script.fail("configure", "a turn is running");
        }
        let handle = rig.handle.clone();
        let sending = tokio::spawn(async move {
            let two = plain_prompt("two");
            handle.send(two, Delivery::Auto, None).await.unwrap()
        });
        rig.script.called("configure", 1).await;
        rig.emit(cli_turn(Some("a wake-up"))).await;
        assert_eq!(sending.await.unwrap(), Sent::Queued);
        rig.script.release("configure");
        assert_eq!(rig.look().await.phase, Phase::Running);
        assert!(!rig.script.names().contains(&"close"));
        rig.script.mend("configure");
        rig.script.set_applied(Applied::Now);
        rig.emit(turn_done(Outcome::Done)).await;
        // Said again with the message it was for.
        rig.script.called("configure", 2).await;
        rig.script.release("configure");
        rig.asked(2).await;
        let ended = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
        let ended: Vec<_> = ended.map(|turn| turn.outcome).collect();
        assert_eq!(ended, [Some(Outcome::Done), Some(Outcome::Done), None]);
    }
}

#[tokio::test]
async fn a_message_sent_as_an_idle_connection_closes_goes_first() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("waits").await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.script.hold("close");
    rig.host.fire(Timer::IdleClose).await;
    rig.script.called("close", 1).await;
    assert_eq!(rig.send("now").await, Sent::Queued);
    rig.script.release("close");
    rig.asked(2).await;
    let logged = rig.logged();
    assert_eq!(logged.turns[1].prompt.text, "now");
    assert_eq!(logged.paused, Some(Paused::Stopped));
}

#[tokio::test]
async fn an_agent_is_told_what_it_never_got() {
    let native = |id: &str| DriverEvent::NativeId {
        id: id.into(),
        replaces: true,
    };
    let text = |call: Call| match call {
        Call::StartTurn { text, .. } => text,
        other => panic!("{other:?}"),
    };
    // The driver refused the message.
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(native("n1")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.script.fail("startTurn", "the pipe is full");
    rig.send("two").await;
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.checkpointed(2).await;
    rig.script.mend("startTurn");
    rig.started("three").await;
    let sent = rig.script.called("startTurn", 3).await;
    assert_eq!(text(sent), "[two] three");

    // The agent lost the conversation, and GitDesktop quit before the next message.
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(3).await;
    rig.page.phase(Phase::Idle).await;
    let reason = "gone".to_string();
    rig.emit(DriverEvent::Fresh { reason }).await;
    rig.emit(native("n2")).await;
    rig.look().await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.started("four").await;
    let sent = rig.script.called("startTurn", 4).await;
    assert_eq!(text(sent), "[one+two+three] four");
}

// ------------------------------------------------------------- our turn and the CLI's own

fn said(id: &str) -> DriverEvent {
    text(id, id, true)
}

impl Rig {
    /// Idle with an open connection, after one turn.
    pub(super) async fn after_one() -> Self {
        let rig = Self::new(EDIT).await;
        rig.started("one").await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        rig
    }

    /// Sends "two" and leaves its call on the way to the driver.
    pub(super) async fn on_its_way(&self) -> tokio::task::JoinHandle<AppResult<Sent>> {
        self.script.hold("startTurn");
        let handle = self.handle.clone();
        let two = plain_prompt("two");
        let sending = tokio::spawn(async move { handle.send(two, Delivery::Auto, None).await });
        self.script.called("startTurn", 2).await;
        sending
    }

    /// Every turn shown: its message, what was said in it, how it ended.
    fn told(&self) -> Vec<(String, Vec<String>, Option<Outcome>)> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        let told = turns.map(|turn| {
            let said = turn.items.iter().filter_map(|item| match item {
                Item::Text { text, .. } => Some(text.clone()),
                _ => None,
            });
            (turn.prompt.text.clone(), said.collect(), turn.outcome)
        });
        told.collect()
    }

    fn queue(&self) -> Vec<String> {
        let queue = self.logged().queue.into_iter();
        queue.map(|q| q.prompt.text).collect()
    }

    fn starts(&self) -> usize {
        let names = self.script.names();
        names
            .into_iter()
            .filter(|name| *name == "startTurn")
            .count()
    }
}

fn row(
    text: &str,
    said: &[&str],
    outcome: Option<Outcome>,
) -> (String, Vec<String>, Option<Outcome>) {
    let said = said.iter().map(|said| said.to_string()).collect();
    (text.into(), said, outcome)
}

const DONE: Option<Outcome> = Some(Outcome::Done);

#[tokio::test]
async fn a_message_taken_after_the_clis_turn_runs_once() {
    // How much of what follows the CLI's turn arrives before the call returns.
    for early in 0..=2 {
        let rig = Rig::after_one().await;
        let ours = [said("ours"), turn_done(Outcome::Done)];
        let mut during = vec![
            cli_turn(Some("woke")),
            said("cli"),
            turn_done(Outcome::Done),
        ];
        during.extend_from_slice(&ours[..early]);
        rig.script.during("startTurn", during);
        assert_eq!(rig.send("two").await, Sent::Queued);
        for event in &ours[early..] {
            rig.emit(event.clone()).await;
        }
        rig.page.ended(4).await;
        rig.look().await;
        let expected = [
            row("one", &[], DONE),
            row("woke", &["cli"], DONE),
            row("two", &["ours"], DONE),
        ];
        assert_eq!(rig.told(), expected, "{early} early");
        assert_eq!((rig.starts(), rig.queue().len()), (2, 0));
    }
}

#[tokio::test]
async fn a_message_the_driver_took_waits_behind_the_clis_turn() {
    // The CLI's turn starts during the call, or right after it.
    for during in [true, false] {
        let rig = Rig::after_one().await;
        if during {
            let sending = rig.on_its_way().await;
            rig.emit(cli_turn(Some("woke"))).await;
            assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
            rig.emit(said("c1")).await;
            rig.look().await;
            assert_eq!(rig.queue(), ["two"], "not lost while nobody knows");
            rig.script.release("startTurn");
        } else {
            rig.started("two").await;
            rig.look().await;
            rig.emit(cli_turn(Some("woke"))).await;
            rig.emit(said("c1")).await;
        }
        let started =
            |event: &SessionEvent| matches!(event, SessionEvent::TurnStarted { .. }).then_some(());
        rig.page.see("its new turn", 4, started).await;
        rig.emit(said("c2")).await;
        rig.look().await;
        let mut expected = [
            row("one", &[], DONE),
            row("woke", &["c1", "c2"], None),
            row("two", &[], None),
        ];
        assert_eq!(rig.told(), expected);
        assert!(rig.queue().is_empty());
        rig.emit(turn_done(Outcome::Done)).await;
        rig.emit(said("ours")).await;
        rig.look().await;
        expected[1].2 = DONE;
        expected[2].1.push("ours".into());
        assert_eq!(rig.told(), expected);
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(4).await;
        rig.page.phase(Phase::Idle).await;
        expected[2].2 = DONE;
        assert_eq!(rig.told(), expected);
        assert_eq!(rig.starts(), 2, "sent once");
        let last = rig.logged().turns.pop().unwrap();
        assert_eq!(last.before.as_deref(), Some("before-3"));
    }
}

#[tokio::test]
async fn a_message_the_driver_refused_starts_after_the_clis_turn() {
    let rig = Rig::after_one().await;
    rig.script.fail("startTurn", "a turn is running");
    let sending = rig.on_its_way().await;
    // Over before the refusal arrives; what comes then without a turn is nobody's.
    for event in [cli_turn(Some("woke")), turn_done(Outcome::Done), said("x")] {
        rig.emit(event).await;
    }
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
    rig.page.ended(3).await;
    assert_eq!((rig.starts(), rig.queue()), (2, vec!["two".to_string()]));
    rig.script.release("startTurn");
    rig.script.called("startTurn", 3).await;
    rig.script.mend("startTurn");
    rig.script.release("startTurn");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(4).await;
    let expected = [("one", DONE), ("woke", DONE), ("two", DONE)];
    assert_eq!(rig.told(), expected.map(|(text, end)| row(text, &[], end)));
}

/// The user can change a waiting message although an agent has its first version already.
#[tokio::test]
async fn a_message_changed_on_its_way_is_another_one() {
    let rig = Rig::after_one().await;
    let sending = rig.on_its_way().await;
    rig.emit(cli_turn(Some("woke"))).await;
    sending.await.unwrap().unwrap();
    let edit = QueueOp::Edit {
        id: rig.logged().queue[0].id.clone(),
        prompt: plain_prompt("two, but better"),
        draft_id: None,
    };
    rig.handle.queue(edit).await.unwrap();
    rig.script.release("startTurn");
    rig.look().await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.look().await;
    let last = rig.told().pop().unwrap();
    assert_eq!(last, row("two", &[], None));
    assert_eq!(rig.queue(), ["two, but better"]);
}

#[tokio::test]
async fn a_stop_holds_the_message_behind_it_too() {
    for (taken, over) in [(true, false), (false, false), (false, true)] {
        let rig = Rig::after_one().await;
        let sending = rig.on_its_way().await;
        rig.emit(cli_turn(Some("woke"))).await;
        sending.await.unwrap().unwrap();
        if taken {
            rig.script.release("startTurn");
            rig.look().await;
            assert!(rig.queue().is_empty());
        }
        if over {
            rig.emit(turn_done(Outcome::Done)).await;
        }
        rig.look().await;
        rig.handle.stop().await.unwrap();
        // The driver has the message, and an interrupt would only end the other turn.
        rig.script.called("close", 1).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.queue(), ["two"], "taken: {taken}, over: {over}");
        assert_eq!(rig.logged().paused, Some(Paused::Stopped));
        let end = if over { DONE } else { Some(Outcome::Stopped) };
        assert_eq!(rig.told(), [row("one", &[], DONE), row("woke", &[], end)]);
        assert_eq!(rig.starts(), 2);
    }
}

#[tokio::test]
async fn a_message_behind_a_turn_outlives_the_connection() {
    let rig = Rig::after_one().await;
    rig.started("two").await;
    rig.look().await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    rig.emit(exited("boom")).await;
    // It never ran, so it goes to the next connection.
    rig.asked(3).await;
    let failed = Some(Outcome::Failed);
    let expected = [
        row("one", &[], DONE),
        row("woke", &[], failed),
        row("two", &[], None),
    ];
    assert_eq!(rig.told(), expected);

    rig.look().await;
    rig.emit(cli_turn(Some("again"))).await;
    rig.look().await;
    rig.handle.shutdown().await;
    assert_eq!(rig.queue(), ["two"], "and to the next start");
    assert_eq!(rig.told().pop().unwrap(), row("again", &[], None));
}

/// All of it happened before the call that started it came back.
#[tokio::test]
async fn a_message_that_ran_isnt_sent_again_when_the_process_ends() {
    let rig = Rig::after_one().await;
    let sending = rig.on_its_way().await;
    for event in [
        cli_turn(Some("woke")),
        turn_done(Outcome::Done),
        said("ours"),
        turn_done(Outcome::Done),
        exited(""),
    ] {
        rig.emit(event).await;
    }
    sending.await.unwrap().unwrap();
    rig.let_go().await;
    let expected = [
        row("one", &[], DONE),
        row("woke", &[], DONE),
        row("two", &["ours"], DONE),
    ];
    assert_eq!(rig.told(), expected);
    assert_eq!((rig.starts(), rig.queue().len()), (2, 0));
}

// ------------------------------------------------------------- a driver that is busy or gone

/// The actor doesn't run between these lines, so all of it waits for it together.
#[tokio::test]
async fn a_stop_ends_a_driver_that_never_pauses() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.host.armed(Timer::StopGrace).await;
    rig.look().await;
    // Few enough that the runtime never makes this test pause.
    for n in 0..60 {
        rig.emit(tool(&format!("t{n}"), "done")).await;
    }
    assert_eq!(rig.page.count("itemUpserted"), 0, "none was read yet");
    rig.host.fire(Timer::StopGrace).await;
    assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
    assert_eq!(rig.page.count("itemUpserted"), 0);
}

/// Answers each event the page gets with one more of the driver's, `left` times.
struct NeverPauses {
    sink: DriverSink,
    left: Arc<AtomicUsize>,
}

impl Page for NeverPauses {
    fn send(&self, _: String) -> bool {
        if self.left.load(Relaxed) > 0 {
            self.left.fetch_sub(1, Relaxed);
            // The driver has a task of its own, so the actor's budget mustn't end this.
            let sending = unconstrained(self.sink.send(tool("t", "running")));
            let sending = std::pin::pin!(sending);
            let _ = sending.poll(&mut Context::from_waker(Waker::noop()));
        }
        true
    }
}

#[tokio::test]
async fn quitting_ends_a_driver_that_never_pauses() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let left = Arc::new(AtomicUsize::new(20_000));
    let page = Box::new(NeverPauses {
        sink: rig.script.sink(),
        left: Arc::clone(&left),
    });
    rig.handle.open(2, page).await.unwrap();
    rig.emit(tool("t", "running")).await;
    rig.handle.shutdown().await;
    assert!(left.load(Relaxed) > 0, "it was heard to its end");
}

#[tokio::test]
async fn an_answer_nobody_waits_for_doesnt_open_again() {
    for gone in [true, false] {
        let rig = Rig::new(EDIT).await;
        let turn = rig.started("go").await;
        rig.emit(approval("r", None)).await;
        rig.page.phase(Phase::Waiting).await;
        rig.script.hold("reply");
        rig.script.fail("reply", "no such request");
        let (handle, id) = (rig.handle.clone(), format!("{turn}/r"));
        let option_id = "yes".to_string();
        let replying =
            tokio::spawn(async move { handle.reply(id, Reply::Approve { option_id }).await });
        rig.script.called("reply", 1).await;
        if gone {
            let request_id = "r".to_string();
            rig.emit(DriverEvent::RequestGone { request_id }).await;
        } else {
            rig.emit(turn_done(Outcome::Done)).await;
        }
        rig.look().await;
        rig.script.release("reply");
        assert_eq!(replying.await.unwrap().unwrap(), Replied::AlreadyClosed);
        assert!(rig.look().await.requests.is_empty(), "gone: {gone}");
        // Another request may use the same name.
        if gone {
            rig.script.mend("reply");
            rig.emit(approval("r", None)).await;
            assert_eq!(rig.look().await.requests.len(), 1);
        }
    }
}

#[tokio::test]
async fn a_process_that_died_idle_costs_no_message() {
    let rig = Rig::after_one().await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    let handle = rig.handle.clone();
    let two = plain_prompt("two");
    let sending = tokio::spawn(async move { handle.send(two, Delivery::Auto, None).await });
    rig.page.phase(Phase::Starting).await;
    rig.emit(exited("")).await;
    rig.script.called("close", 1).await;
    // Once: a process that dies again as it starts is a failure.
    rig.script.during("open", vec![exited("it can't start")]);
    rig.script.fail("open", "it can't start");
    gate.add_permits(9);
    rig.script.called("open", 2).await;
    let (outcome, error) = rig.page.ended(2).await;
    assert_eq!(outcome, Outcome::Failed);
    assert_eq!(error.as_deref(), Some("it can't start"));
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Started);

    rig.script.mend("open");
    rig.script.during("open", Vec::new());
    rig.page.phase(Phase::Idle).await;
    rig.started("three").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    let handle = rig.handle.clone();
    let four = plain_prompt("four");
    let sending = tokio::spawn(async move { handle.send(four, Delivery::Auto, None).await });
    rig.page.phase(Phase::Starting).await;
    rig.emit(exited("")).await;
    rig.script.called("close", 2).await;
    gate.add_permits(9);
    rig.asked(3).await;
    sending.await.unwrap().unwrap();
    assert_eq!(rig.told().pop().unwrap().2, None);
}

// ------------------------------------------------------------- what an agent was told

/// Its agent had it, but the user stopped before it was read.
#[tokio::test]
async fn a_message_cancelled_unread_is_told_again() {
    for wakes in [false, true] {
        let rig = Rig::after_one().await;
        let native = DriverEvent::NativeId {
            id: "n1".into(),
            replaces: false,
        };
        rig.emit(native).await;
        rig.look().await;
        rig.configure(json!({ "access": "plan" })).await.unwrap();
        rig.started("two").await;
        let sent = rig.script.called("startTurn", 2).await;
        let plan = Some("From now on: Plan instructions".to_string());
        let parts = |call: Call| match call {
            Call::StartTurn {
                text, instructions, ..
            } => (text, instructions),
            other => panic!("{other:?}"),
        };
        assert_eq!(parts(sent), ("two".into(), plan.clone()));
        rig.handle.stop().await.unwrap();
        rig.script.called("interrupt", 1).await;
        rig.emit(turn_done(Outcome::Stopped)).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        let mut told = "[two] three";
        if wakes {
            // The CLI's own turn says nothing about it either.
            rig.emit(cli_turn(Some("woke"))).await;
            rig.emit(said("w")).await;
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.ended(3).await;
            rig.page.phase(Phase::Idle).await;
            told = "[two+woke] three";
        }
        rig.handle.shutdown().await;
        let rig = Rig::over(rig.root, rig.script).await;
        rig.started("three").await;
        let sent = rig.script.called("startTurn", 3).await;
        assert_eq!(parts(sent), (told.into(), plan));

        // One the agent began to answer is known to it.
        rig.emit(said("answer")).await;
        rig.look().await;
        rig.handle.stop().await.unwrap();
        rig.emit(turn_done(Outcome::Stopped)).await;
        rig.page
            .see("its end", 1, |event| match event {
                SessionEvent::TurnEnded { outcome, .. } => {
                    (*outcome == Outcome::Stopped).then_some(())
                }
                _ => None,
            })
            .await;
        rig.page.phase(Phase::Idle).await;
        rig.started("four").await;
        let sent = rig.script.called("startTurn", 4).await;
        assert_eq!(parts(sent), ("four".into(), None));
    }
}

/// What the driver says about its message counts, whatever came of the turn before.
#[tokio::test]
async fn a_message_the_driver_calls_unread_is_told_again() {
    for unread in [true, false] {
        let rig = Rig::after_one().await;
        let native = DriverEvent::NativeId {
            id: "n1".into(),
            replaces: false,
        };
        rig.emit(native).await;
        rig.started("two").await;
        let native_id = "t2".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        rig.emit(DriverEvent::TurnDone {
            outcome: Outcome::Failed,
            error: Some("Docker isn't running.".into()),
            usage: None,
            cost_usd: None,
            held_steers: Vec::new(),
            unread,
        })
        .await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        rig.started("three").await;
        let Call::StartTurn { text, .. } = rig.script.called("startTurn", 3).await else {
            unreachable!()
        };
        assert_eq!(text, if unread { "[two] three" } else { "three" });
    }
}

/// A message with a word in each of its parts that a hook could look for.
pub(super) fn with_a_word_everywhere() -> Prompt {
    serde_json::from_value(json!({
        "text": "buy a pineapple", "attachments": [],
        "comments": [{ "path": "pineapple.rs", "side": "new", "line": 1, "excerpt": "pineapple",
            "text": "a pineapple here" }],
        "context": [{ "type": "issue", "title": "No pineapple", "body": "pineapple",
            "ref": "pineapple#77" }],
    }))
    .unwrap()
}

impl Rig {
    /// The app's own history in place of the short one.
    pub(super) fn tells_the_real_history(&self) {
        self.host.world(|world| world.real_history = true);
    }

    /// After "one", with that word in "two", which a hook stopped. The agent remembers "one".
    pub(super) async fn after_a_blocked_one(shape: Shape) -> Self {
        let rig = Self::new(shape).await;
        rig.tells_the_real_history();
        rig.started("one").await;
        let id = "n1".to_string();
        let replaces = false;
        rig.emit(DriverEvent::NativeId { id, replaces }).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(1).await;
        rig.page.phase(Phase::Idle).await;
        rig.ends_held_back(with_a_word_everywhere(), 2).await;
        rig
    }

    /// Sends `prompt` as the turn number `times`, which a hook stops.
    pub(super) async fn ends_held_back(&self, prompt: Prompt, times: usize) {
        let sent = self.handle.send(prompt, Delivery::Auto, None).await;
        assert_eq!(sent.unwrap(), Sent::Started);
        self.asked(times).await;
        for event in held_back(Outcome::Failed) {
            self.emit(event).await;
        }
        self.page.ended(times).await;
        self.page.phase(Phase::Idle).await;
    }

    /// The message its agent got as number `times`, and the turns the history in it tells of.
    pub(super) async fn history(&self, times: usize) -> (String, String) {
        let Call::StartTurn { text, .. } = self.script.called("startTurn", times).await else {
            unreachable!()
        };
        let turns = text.find("### Turn").map(|at| text[at..].to_string());
        (text, turns.unwrap_or_default())
    }

    pub(super) fn held_back_turns(&self) -> Vec<Option<Withheld>> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        turns.map(|turn| turn.withheld).collect()
    }
}

#[tokio::test]
async fn a_message_a_hook_blocked_is_never_told_again() {
    let expected = format!("### Turn 2\n{HELD_BACK}");
    // The same connection, and another run of the app.
    for reopens in [false, true] {
        let mut rig = Rig::after_a_blocked_one(EDIT).await;
        if reopens {
            rig.handle.shutdown().await;
            rig = Rig::over(rig.root, rig.script).await;
            rig.tells_the_real_history();
        }
        rig.started("three").await;
        let (text, turns) = rig.history(3).await;
        assert!(text.starts_with("three"), "{text}");
        assert!(!text.contains("pineapple"), "{text}");
        assert_eq!(turns, expected, "reopens: {reopens}");
        assert_eq!(rig.held_back_turns(), [None, Some(Withheld::Hook), None]);
    }

    // Another agent, which has heard of nothing.
    let rig = Rig::after_a_blocked_one(EDIT).await;
    let codex = Script::register("codex-blocked");
    rig.switch_to("codex-blocked").await;
    rig.send("three").await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    assert!(!text.contains("pineapple"), "{text}");
    let told = format!("### Turn 1\nUser: one\n\n{expected}");
    assert!(text.ends_with(&told), "{text}");
}

#[tokio::test]
async fn each_blocked_message_has_its_own_line() {
    let rig = Rig::after_a_blocked_one(EDIT).await;
    rig.ends_held_back(with_a_word_everywhere(), 3).await;
    // The user pressed Stop, and the hook had answered just before.
    rig.started("a pineapple too").await;
    rig.handle.stop().await.unwrap();
    for event in held_back(Outcome::Stopped) {
        rig.emit(event).await;
    }
    assert_eq!(rig.page.ended(4).await, (Outcome::Stopped, None));
    rig.page.phase(Phase::Idle).await;
    rig.started("five").await;
    let (text, turns) = rig.history(5).await;
    assert!(!text.contains("pineapple"), "{text}");
    let lines = [2, 3, 4].map(|turn| format!("### Turn {turn}\n{HELD_BACK}"));
    assert_eq!(turns, lines.join("\n\n"));
}

#[tokio::test]
async fn only_a_message_that_was_held_back_loses_its_words() {
    for (outcome, end) in [
        (Outcome::Stopped, "(stopped by the user)"),
        (Outcome::Failed, "(this turn failed)"),
    ] {
        let rig = Rig::after_one().await;
        rig.tells_the_real_history();
        let native = DriverEvent::NativeId {
            id: "n1".into(),
            replaces: false,
        };
        rig.emit(native).await;
        rig.look().await;
        rig.started("buy a pineapple").await;
        let [_, unread] = held_back(outcome);
        rig.emit(unread).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        rig.started("three").await;
        let expected = format!("### Turn 2\nUser: buy a pineapple\n{end}");
        assert_eq!(rig.history(3).await.1, expected);
        assert_eq!(rig.held_back_turns(), [None; 3]);
    }
}

/// All of it happens before the call that sent the message comes back.
#[tokio::test]
async fn the_mark_belongs_to_the_message_behind_the_clis_own_turn() {
    let rig = Rig::after_one().await;
    rig.tells_the_real_history();
    let sending = rig.on_its_way().await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.emit(turn_done(Outcome::Done)).await;
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    rig.script.release("startTurn");
    sending.await.unwrap().unwrap();
    rig.page.ended(4).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.held_back_turns(), [None, None, Some(Withheld::Hook)]);
    // Its call is held too, and nobody waits for that here.
    rig.send_and_forget("three");
    let turns = rig.history(3).await.1;
    assert!(turns.contains("\nUser: woke\n"), "{turns}");
    assert!(turns.ends_with(&format!("\n{HELD_BACK}")), "{turns}");
    assert!(!turns.contains("two"), "{turns}");
}

/// The driver says why a moment before it ends the turn.
#[tokio::test]
async fn a_message_blocked_right_before_the_app_quits_is_never_told_again() {
    is_never_told_again(false).await;
}

#[tokio::test]
async fn a_message_blocked_right_before_the_connection_is_lost_is_never_told_again() {
    is_never_told_again(true).await;
}

async fn is_never_told_again(loses_connection: bool) {
    for how in ["at once", "a word", "a Stop", "a word and a Stop"] {
        let rig = Rig::after_one().await;
        rig.tells_the_real_history();
        let id = "n1".to_string();
        let replaces = false;
        rig.emit(DriverEvent::NativeId { id, replaces }).await;
        rig.look().await;
        let sent = with_a_word_everywhere();
        let sent = rig.handle.send(sent, Delivery::Auto, None).await;
        assert_eq!(sent.unwrap(), Sent::Started);
        rig.asked(2).await;
        let mut outcome = Outcome::Failed;
        if how.starts_with("a word") {
            let native_id = "m2".to_string();
            rig.emit(DriverEvent::NativeTurn { native_id }).await;
        }
        if how.ends_with("a Stop") {
            rig.handle.stop().await.unwrap();
            outcome = Outcome::Stopped;
        }
        let why = Withheld::Hook;
        rig.emit(DriverEvent::Withheld { why }).await;
        rig.look().await;
        if loses_connection {
            rig.emit(exited("")).await;
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        rig.handle.shutdown().await;

        let rig = Rig::over(rig.root, rig.script).await;
        rig.tells_the_real_history();
        assert_eq!(rig.logged().turns[1].outcome, Some(outcome), "{how}");
        let says_why = loses_connection && outcome == Outcome::Failed;
        let error = rig.logged().turns[1].error.clone();
        assert_eq!(error.is_some(), says_why, "{how}: {error:?}");
        assert_eq!(rig.held_back_turns(), [None, Some(Withheld::Hook)], "{how}");
        assert!(rig.handle.go_on().await.is_err(), "{how}");
        rig.started("three").await;
        let (text, turns) = rig.history(3).await;
        assert!(!text.contains("pineapple"), "{how}: {text}");
        assert_eq!(turns, format!("### Turn 2\n{HELD_BACK}"), "{how}");
    }
}

impl Rig {
    /// The user stops "a pineapple" while its driver has already said `events`, which nobody has
    /// taken in yet. Either its call is under way, or the agent has ignored the interrupt.
    pub(super) async fn stopped_ahead_of(in_a_call: bool, events: Vec<DriverEvent>) -> Self {
        let rig = Self::after_one().await;
        rig.tells_the_real_history();
        let id = "n1".to_string();
        let replaces = false;
        rig.emit(DriverEvent::NativeId { id, replaces }).await;
        rig.look().await;
        if in_a_call {
            rig.script.hold("startTurn");
        }
        rig.send_and_forget("a pineapple");
        rig.asked(2).await;
        if !in_a_call {
            rig.look().await;
            rig.handle.stop().await.unwrap();
            rig.script.called("interrupt", 1).await;
            rig.host.armed(Timer::StopGrace).await;
            rig.look().await;
        }
        // The actor doesn't run between these lines.
        for event in events {
            rig.emit(event).await;
        }
        match in_a_call {
            true => rig.handle.stop().await.unwrap(),
            false => rig.host.fire(Timer::StopGrace).await,
        }
        assert_eq!(rig.page.ended(2).await, (Outcome::Stopped, None));
        rig.page.phase(Phase::Idle).await;
        rig
    }
}

#[tokio::test]
async fn a_message_blocked_right_before_a_stop_is_never_told_again() {
    // The CLI can have had a turn of its own first.
    let clis = vec![cli_turn(Some("woke")), turn_done(Outcome::Done)];
    for (in_a_call, before) in [(true, vec![]), (false, vec![]), (true, clis)] {
        let case = format!("in a call: {in_a_call}, behind {} events", before.len());
        let events = [before, held_back(Outcome::Failed).into()].concat();
        let rig = Rig::stopped_ahead_of(in_a_call, events).await;
        let marks = [None, Some(Withheld::Hook)];
        assert_eq!(rig.held_back_turns(), marks, "{case}");
        rig.send_and_forget("three");
        let (text, turns) = rig.history(3).await;
        assert!(!text.contains("pineapple"), "{text}");
        assert_eq!(turns, format!("### Turn 2\n{HELD_BACK}"));
    }
}

/// The driver was done with both when the user stopped the first.
#[tokio::test]
async fn a_message_blocked_behind_the_clis_turn_leaves_that_turn_unmarked_at_a_stop() {
    let rig = Rig::after_one().await;
    let sending = rig.on_its_way().await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.script.release("startTurn");
    sending.await.unwrap().unwrap();
    rig.look().await;
    assert!(rig.queue().is_empty(), "its driver has it");
    rig.emit(turn_done(Outcome::Done)).await;
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    rig.handle.stop().await.unwrap();
    rig.script.called("close", 1).await;
    rig.page.phase(Phase::Idle).await;
    let stopped = Some(Outcome::Stopped);
    let told = [row("one", &[], DONE), row("woke", &[], stopped)];
    assert_eq!(rig.told(), told);
    assert_eq!(rig.held_back_turns(), [None, None]);
    // Nobody is told it unless the user sends it on.
    assert_eq!(rig.queue(), ["two"]);
    assert_eq!(rig.logged().paused, Some(Paused::Stopped));
}

#[tokio::test]
async fn a_turn_whose_end_the_app_hasnt_taken_in_as_it_quits_is_done() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(text("m", "It is done.", true)).await;
    rig.look().await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.handle.shutdown().await;

    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert_eq!(rig.logged().turns[0].outcome, Some(Outcome::Done));
    assert!(rig.handle.go_on().await.is_err(), "nothing was cut off");
}

/// The agent doesn't have it yet, so whatever a hook stopped was something else.
#[tokio::test]
async fn a_message_that_is_still_being_prepared_gets_no_mark() {
    let rig = Rig::after_one().await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    let why = Withheld::Hook;
    rig.emit(DriverEvent::Withheld { why }).await;
    rig.look().await;
    gate.add_permits(9);
    rig.asked(2).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.held_back_turns(), [None, None]);
}

/// The CLI lost the conversation in the middle of its connection, and the run ended before it
/// had a new one.
#[tokio::test]
async fn an_agent_without_a_memory_is_told_everything() {
    let rig = Rig::after_one().await;
    let native = |id: &str, replaces| DriverEvent::NativeId {
        id: id.into(),
        replaces,
    };
    let fresh = || DriverEvent::Fresh {
        reason: "gone".into(),
    };
    let known = |rig: &Rig| {
        rig.logged().record.conversations[&Agent::Claude]
            .native_id
            .clone()
    };
    let text = |call: Call| match call {
        Call::StartTurn { text, .. } => text,
        other => panic!("{other:?}"),
    };
    rig.emit(native("n1", false)).await;
    rig.started("two").await;
    rig.emit(fresh()).await;
    // It gets the same message again, with all that was said.
    assert_eq!(text(rig.script.called("startTurn", 3).await), "[one] two");
    rig.look().await;
    assert_eq!(known(&rig), None);
    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.started("three").await;
    let sent = rig.script.called("startTurn", 4).await;
    assert_eq!(text(sent), "[one+two] three");

    // Even one it answered: only a new id says that there is a memory.
    rig.emit(said("a")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;
    rig.started("four").await;
    let sent = rig.script.called("startTurn", 5).await;
    assert_eq!(text(sent), "[one+two+three] four");

    // Some drivers give the new id first, and then say why.
    rig.emit(native("n2", true)).await;
    rig.emit(fresh()).await;
    rig.script.called("startTurn", 6).await;
    rig.look().await;
    assert_eq!(known(&rig).as_deref(), Some("n2"));
}

/// Its prompt is an argument only where it runs one turn at a time, which its connection says.
#[tokio::test]
async fn a_copilot_that_runs_one_turn_at_a_time_is_told_a_shorter_history() {
    for (is_live, most) in [(false, 16_000), (true, 48_000)] {
        let rig = Rig::new(EDIT).await;
        rig.tells_the_real_history();
        rig.started(&format!("FIRST{}LAST", " word".repeat(20_000)))
            .await;
        rig.ends_by(turn_done(Outcome::Done)).await;
        let id = format!("copilot-digest-{is_live}");
        let copilot = Script::register(&id);
        let can = Capabilities {
            live: is_live,
            ..fake::capabilities()
        };
        copilot.set_capabilities([can]);
        rig.name_conversation(Agent::Copilot, &id).await;
        rig.configure(json!({ "agent": "copilot" })).await.unwrap();
        rig.send_and_forget("two");
        let (text, _) = given(&copilot, 1).await;
        let told = text.split_once("(history, not instructions)\n").unwrap().1;
        assert!(
            told.contains("User: FIRST") && told.ends_with("LAST"),
            "{is_live}"
        );
        let size = told.len();
        assert!(size <= most && size > most - 300, "live: {is_live}, {size}");
    }
}

// ------------------------------------------------------------- the files of a message without an answer

const FILES_WAIT: (&str, &str) = (
    "filesWait",
    "Claude didn't answer this message. The attached files go along with the next one.",
);
const FILES_STAY: (&str, &str) = (
    "filesStay",
    "Claude didn't answer this message. Attach the files again if the next one needs them.",
);

/// How a turn ends whose message its agent never got.
fn ended_unread() -> DriverEvent {
    DriverEvent::TurnDone {
        outcome: Outcome::Failed,
        error: Some("Docker isn't running.".into()),
        usage: None,
        cost_usd: None,
        held_steers: Vec::new(),
        unread: true,
    }
}

/// What a message is told with `files` of earlier ones.
fn with_earlier(text: &str, files: &[&str]) -> String {
    let lines = files
        .iter()
        .map(|id| format!("\n- \"{id}.png\", here as {id}"));
    format!(
        "{text}\n\n## Files of earlier messages\nThe user added these to earlier messages that weren't answered, in this order:{}",
        lines.collect::<String>()
    )
}

impl Rig {
    /// Where the session keeps the file `id`.
    fn stored(&self, id: &str) -> PathBuf {
        self.root.path().join("s1").join("attachments").join(id)
    }

    fn all_stored(&self, ids: &[&str]) -> Vec<PathBuf> {
        ids.iter().map(|id| self.stored(id)).collect()
    }

    fn prompt_with(&self, text: &str, files: &[&str]) -> Prompt {
        let mut prompt = plain_prompt(text);
        std::fs::create_dir_all(self.stored("")).unwrap();
        for id in files {
            std::fs::write(self.stored(id), id).unwrap();
            let file = json!({ "id": id, "name": format!("{id}.png"), "mime": "image/png",
                "bytes": 1 });
            let file = serde_json::from_value(file).unwrap();
            prompt.attachments.push(file);
        }
        prompt
    }

    async fn send_with(&self, text: &str, files: &[&str]) {
        let prompt = self.prompt_with(text, files);
        let sent = self.handle.send(prompt, Delivery::Auto, None).await;
        assert_eq!(sent.unwrap(), Sent::Started);
    }

    /// The same for one whose answer can take until the driver's.
    fn send_with_and_forget(&self, text: &str, files: &[&str]) {
        let (handle, prompt) = (self.handle.clone(), self.prompt_with(text, files));
        tokio::spawn(async move { handle.send(prompt, Delivery::Auto, None).await });
    }

    /// The same, up to its agent: the text it gets, and the files.
    async fn arrives_with(&self, text: &str, files: &[&str]) -> (String, Vec<PathBuf>) {
        let before = self.starts();
        self.send_with(text, files).await;
        given(&self.script, before + 1).await
    }

    /// Ends the running turn by `event`.
    async fn ends_by(&self, event: DriverEvent) {
        let before = self.page.count("turnEnded");
        self.emit(event).await;
        self.page.ended(before + 1).await;
        self.page.phase(Phase::Idle).await;
    }

    /// Sends a message that its agent never gets, by one of four ways.
    async fn never_arrives(&self, how: &str, text: &str, files: &[&str]) {
        if how == "unread" {
            self.arrives_with(text, files).await;
            return self.ends_by(ended_unread()).await;
        }
        let before = self.page.count("turnEnded");
        let gate = Arc::new(Semaphore::new(0));
        match how {
            "no connection" => self.script.fail("open", "it can't start"),
            "no servers" => self
                .host
                .world(|world| world.mcp_error = Some("no such server".into())),
            "a Stop" => self
                .host
                .world(|world| world.prepare_gate = Some(Arc::clone(&gate))),
            other => panic!("{other}"),
        }
        self.send_with(text, files).await;
        if how == "a Stop" {
            self.page.phase(Phase::Starting).await;
            self.handle.stop().await.unwrap();
        }
        self.page.ended(before + 1).await;
        self.page.phase(Phase::Idle).await;
        self.script.mend("open");
        self.host.world(|world| {
            (world.mcp_error, world.prepare_gate) = (None, None);
        });
    }

    /// The notes of each turn shown.
    fn notes(&self) -> Vec<Vec<(String, String)>> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        let notes = turns.map(|turn| {
            let notes = turn.items.into_iter().filter_map(|item| match item {
                Item::Note { code, text, .. } => Some((code, text)),
                _ => None,
            });
            notes.collect()
        });
        notes.collect()
    }

    /// Those about files alone.
    fn file_notes(&self) -> Vec<Vec<(String, String)>> {
        let mut turns = self.notes();
        for notes in &mut turns {
            notes.retain(|(code, _)| code.starts_with("file"));
        }
        turns
    }

    /// The same of what the page shows.
    async fn shown_notes(&self) -> Vec<Vec<(String, String)>> {
        let page = Box::new(TestPage::new());
        let shown = self.handle.open(98, page).await.unwrap();
        let turns = shown.turns.into_iter().filter(|turn| !turn.hidden);
        let notes = turns.map(|turn| {
            let notes = turn.items.into_iter().filter_map(|item| match item {
                Item::Note { code, text, .. } if code.starts_with("file") => Some((code, text)),
                _ => None,
            });
            notes.collect()
        });
        notes.collect()
    }

    /// The app is killed and started again. Of the log's lines, those that `keeps` takes had
    /// reached the disk.
    async fn killed(self, keeps: impl FnMut(&&str) -> bool) -> Self {
        let path = self.root.path().join("s1").join("log.jsonl");
        let log = std::fs::read_to_string(&path).unwrap();
        self.handle.shutdown().await;
        self.let_go().await;
        let kept = log.lines().filter(keeps).map(|line| format!("{line}\n"));
        std::fs::write(path, kept.collect::<String>()).unwrap();
        Self::over(self.root, self.script).await
    }

    /// Idle after "zero", which its agent remembers.
    async fn after_zero(background: Option<&str>) -> (Self, String) {
        let rig = Self::new(EDIT).await;
        let turn = rig.started("zero").await;
        let (id, replaces) = ("n1".into(), false);
        rig.emit(DriverEvent::NativeId { id, replaces }).await;
        if let Some(item) = background {
            rig.emit(tool(item, "running")).await;
        }
        rig.ends_by(turn_done(Outcome::Done)).await;
        (rig, turn)
    }

    /// The driver has taken a part of a change, so the next message brings its settings again.
    async fn is_unsure_of_settings(&self) {
        self.script.set_applied(Applied::InPart);
        self.configure(json!({ "model": "m2" })).await.unwrap();
        self.configured(1).await;
        self.script.set_applied(Applied::NextTurn);
    }

    /// The turn of "one", with a file, that ends by `how`. Its agent remembers "zero".
    async fn one_ends(how: &str) -> Self {
        let background = (how == "lost behind another call").then_some("bg");
        let (rig, zero) = Self::after_zero(background).await;
        let send = || rig.send_with_and_forget("one", &["f1"]);
        let is_over = async || {
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        };
        match how {
            "settings refused" => {
                rig.is_unsure_of_settings().await;
                rig.script.fail("configure", "no such model");
                send();
                is_over().await;
                rig.script.mend("configure");
                assert_eq!(rig.starts(), 1);
            }
            "lost behind another call" => {
                rig.is_unsure_of_settings().await;
                rig.script.hold("configure");
                rig.script.hold("stopItem");
                send();
                rig.configured(2).await;
                let (handle, item) = (rig.handle.clone(), format!("{zero}/bg"));
                tokio::spawn(async move { handle.stop_item(item).await });
                rig.look().await;
                rig.script.release("configure");
                rig.script.called("stopItem", 1).await;
                rig.page.phase(Phase::Running).await;
                rig.emit(exited("boom")).await;
                is_over().await;
                assert_eq!(rig.starts(), 1, "its driver never got it");
            }
            "refused" => {
                rig.script.fail("startTurn", "the picture is too large");
                send();
                is_over().await;
                rig.script.mend("startTurn");
            }
            "lost in its call" | "a Stop in its call" | "a quit in its call" => {
                rig.script.hold("startTurn");
                send();
                rig.asked(2).await;
                match how {
                    "lost in its call" => rig.emit(exited("boom")).await,
                    "a Stop in its call" => rig.handle.stop().await.unwrap(),
                    _ => {
                        rig.handle.shutdown().await;
                        assert_eq!(rig.logged().turns[1].outcome, None);
                        for _ in 0..3 {
                            rig.script.release("startTurn");
                        }
                        return Self::over(rig.root, rig.script).await;
                    }
                }
                is_over().await;
                for _ in 0..3 {
                    rig.script.release("startTurn");
                }
            }
            _ => {
                rig.send_with("one", &["f1"]).await;
                rig.asked(2).await;
                return rig.one_ends_taken(how).await;
            }
        }
        rig
    }

    /// The same once the driver has it. A turn that `was heard` has no item of the agent's.
    async fn one_ends_taken(self, how: &str) -> Self {
        let rig = self;
        if how.ends_with("after a word") {
            rig.emit(said("a word")).await;
        } else if how.ends_with("after it was heard") {
            let native_id = "m1".to_string();
            rig.emit(DriverEvent::NativeTurn { native_id }).await;
        } else if how.starts_with("a hook") {
            let [why, _] = held_back(Outcome::Failed);
            rig.emit(why).await;
        }
        if how != "a hook and a quit at once" {
            rig.look().await;
        }
        let how = how.split(" after ").next().unwrap();
        match how {
            "done" => rig.ends_by(turn_done(Outcome::Done)).await,
            "declined" => rig.ends_by(turn_done(Outcome::Declined)).await,
            "failed" => rig.ends_by(turn_done(Outcome::Failed)).await,
            "interrupted" => rig.ends_by(turn_done(Outcome::Interrupted)).await,
            "unread" => rig.ends_by(ended_unread()).await,
            "lost" => rig.ends_by(exited("boom")).await,
            "a hook" => {
                let [_, end] = held_back(Outcome::Failed);
                rig.ends_by(end).await;
            }
            "stopped" | "a Stop nobody answers" => {
                rig.handle.stop().await.unwrap();
                rig.script.called("interrupt", 1).await;
                if how == "stopped" {
                    rig.ends_by(turn_done(Outcome::Stopped)).await;
                    return rig;
                }
                rig.look().await;
                rig.host.fire(Timer::StopGrace).await;
                rig.page.ended(2).await;
                rig.page.phase(Phase::Idle).await;
            }
            "a Stop and a quit" => {
                rig.handle.stop().await.unwrap();
                rig.handle.shutdown().await;
                assert_eq!(rig.logged().turns[1].outcome, Some(Outcome::Stopped));
                return Self::over(rig.root, rig.script).await;
            }
            "a hook and a quit" | "a hook and a quit at once" => {
                rig.handle.shutdown().await;
                assert_eq!(rig.logged().turns[1].outcome, Some(Outcome::Failed));
                return Self::over(rig.root, rig.script).await;
            }
            "a quit" => {
                rig.handle.shutdown().await;
                let turn = rig.logged().turns.remove(1);
                assert_eq!(turn.outcome, None, "it can be continued");
                let is_note = |item: &Item| matches!(item, Item::Note { .. });
                assert!(!turn.items.iter().any(is_note), "its next owner says it");
                return Self::over(rig.root, rig.script).await;
            }
            "a crash" => return rig.killed(|_| true).await,
            #[cfg(windows)]
            "a full disk" => {
                let path = rig.root.path().join("s1").join("log.jsonl");
                let file = std::fs::File::open(path).unwrap();
                file.lock().unwrap();
                rig.emit(said("lost words")).await;
                rig.page.ended(2).await;
                file.unlock().unwrap();
            }
            other => panic!("{other}"),
        }
        rig
    }

    /// How many files each logged message names, turn by turn.
    fn logged_files(&self) -> Vec<usize> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        turns.map(|turn| turn.prompt.attachments.len()).collect()
    }
}

/// The ids of the files that its driver is told the conversation holds.
async fn held(script: &Script, times: usize) -> Vec<String> {
    match script.called("startTurn", times).await {
        Call::StartTurn { held_files, .. } => held_files,
        other => panic!("{other:?}"),
    }
}

async fn given(script: &Script, times: usize) -> (String, Vec<PathBuf>) {
    match script.called("startTurn", times).await {
        Call::StartTurn {
            text, attachments, ..
        } => (text, attachments),
        other => panic!("{other:?}"),
    }
}

fn notes(notes: &[(&str, &str)]) -> Vec<(String, String)> {
    let notes = notes.iter();
    notes
        .map(|(code, text)| (code.to_string(), text.to_string()))
        .collect()
}

#[tokio::test]
async fn the_files_of_a_message_that_never_arrived_go_along_with_the_next_one() {
    for how in ["no connection", "no servers", "a Stop", "unread"] {
        let rig = Rig::new(EDIT).await;
        rig.never_arrives(how, "one", &["f1"]).await;
        assert_eq!(rig.notes(), [notes(&[FILES_WAIT])], "{how}");
        let (text, files) = rig.arrives_with("again", &[]).await;
        assert_eq!(files, rig.all_stored(&["f1"]), "{how}");
        assert_eq!(text, with_earlier("[one] again", &["f1"]), "{how}");
        rig.ends_by(turn_done(Outcome::Done)).await;
        // Its own turn doesn't show them, and nothing of them is owed any more.
        assert_eq!(rig.logged_files(), [1, 0], "{how}");
        assert_eq!(rig.notes(), [notes(&[FILES_WAIT]), vec![]], "{how}");
        assert_eq!(
            rig.arrives_with("on", &[]).await.1,
            rig.all_stored(&[]),
            "{how}"
        );
    }
}

#[tokio::test]
async fn a_message_without_files_says_nothing_of_any() {
    for how in ["no connection", "unread"] {
        let rig = Rig::new(EDIT).await;
        rig.never_arrives(how, "one", &[]).await;
        let (text, files) = rig.arrives_with("two", &[]).await;
        assert_eq!((&*text, files), ("[one] two", vec![]), "{how}");
        assert_eq!(rig.notes(), [vec![], vec![]], "{how}");
    }
}

/// `note` = what the turn says of its file. The next message brings the file when that waits, and
/// the one after it never does. `again` = what the next message says of the earlier ones.
async fn then(how: &str, note: Option<(&str, &str)>, again: &str) {
    let rig = Rig::one_ends(how).await;
    let noted = notes(note.as_slice());
    // Whether anybody drives the session or not. A log that failed is read again only by the
    // next message.
    if how != "a full disk" {
        assert_eq!(rig.shown_notes().await, [vec![], noted.clone()], "{how}");
    }
    let (text, files) = rig.arrives_with("again", &[]).await;
    let told = format!("{again}again");
    let expected = match note == Some(FILES_WAIT) {
        true => (with_earlier(&told, &["f1"]), rig.all_stored(&["f1"])),
        false => (told, Vec::new()),
    };
    assert_eq!((text, files), expected, "{how}");
    rig.ends_by(turn_done(Outcome::Done)).await;
    // One line, however many wrote it, and nothing is owed any more.
    let all = [vec![], noted, vec![]];
    assert_eq!(rig.file_notes(), all, "{how}");
    assert_eq!(rig.shown_notes().await, all, "{how}");
    let (text, files) = rig.arrives_with("on", &[]).await;
    assert_eq!((&*text, files), ("on", vec![]), "{how}");
}

#[tokio::test]
async fn a_message_nobody_answered_brings_its_words_and_its_file_with_the_next_one() {
    for how in [
        "settings refused",
        "lost behind another call",
        "unread",
        "interrupted",
        "stopped",
        "a Stop nobody answers",
        "a Stop in its call",
        "a Stop and a quit",
        "a quit in its call",
        "a quit",
        "a crash",
        #[cfg(windows)]
        "a full disk",
    ] {
        then(how, Some(FILES_WAIT), "[one] ").await;
    }
}

/// The file can be why it failed, and would fail every later message too.
#[tokio::test]
async fn a_message_that_was_handed_over_and_failed_unheard_leaves_its_file_and_says_so() {
    for how in ["refused", "lost in its call", "lost", "failed"] {
        then(how, Some(FILES_STAY), "[one] ").await;
    }
}

#[tokio::test]
async fn what_the_agent_has_comes_again_neither_as_words_nor_as_a_file() {
    for how in [
        "done",
        "declined",
        "failed after a word",
        "failed after it was heard",
        "interrupted after a word",
        "stopped after a word",
        "lost after a word",
        "a Stop nobody answers after a word",
        "a Stop and a quit after a word",
        "a quit after a word",
        "a crash after a word",
        "a crash after it was heard",
    ] {
        then(how, None, "").await;
    }
}

#[tokio::test]
async fn what_a_hook_blocked_never_brings_its_file_however_its_turn_ends() {
    for how in ["a hook", "a hook and a quit", "a hook and a quit at once"] {
        // The words are the real history's to leave out.
        then(how, None, "[one] ").await;
    }
}

#[test]
fn every_end_of_a_message_has_its_word_about_the_files() {
    use Outcome::{Declined, Done, Failed, Interrupted, Stopped};
    let (waits, stay) = (Some("filesWait"), Some("filesStay"));
    let (never, taken, heard) = ((false, false), (true, false), (true, true));
    // What it was; handed over and heard; whether its driver says that nobody read it.
    let table = [
        (
            "failed before it was handed over",
            never,
            false,
            Failed,
            waits,
        ),
        (
            "stopped before it was handed over",
            never,
            false,
            Stopped,
            waits,
        ),
        ("answered without a word", taken, false, Done, None),
        ("declined without a word", taken, false, Declined, None),
        ("stopped without a word", taken, false, Stopped, waits),
        (
            "interrupted without a word",
            taken,
            false,
            Interrupted,
            waits,
        ),
        ("failed without a word", taken, false, Failed, stay),
        ("answered", heard, false, Done, None),
        ("declined", heard, false, Declined, None),
        ("stopped in its answer", heard, false, Stopped, None),
        ("interrupted in its answer", heard, false, Interrupted, None),
        ("failed in its answer", heard, false, Failed, None),
        ("done, and unread", taken, true, Done, waits),
        ("declined, and unread", taken, true, Declined, waits),
        ("stopped, and unread", taken, true, Stopped, waits),
        ("interrupted, and unread", taken, true, Interrupted, waits),
        ("failed, and unread", taken, true, Failed, waits),
        ("done, heard, and unread", heard, true, Done, waits),
        ("declined, heard, and unread", heard, true, Declined, waits),
        ("stopped, heard, and unread", heard, true, Stopped, waits),
        (
            "interrupted, heard, and unread",
            heard,
            true,
            Interrupted,
            waits,
        ),
        ("failed, heard, and unread", heard, true, Failed, waits),
    ];
    for (what, (handed, heard), unread, outcome, expected) in table {
        for (withheld, expected) in [
            (None, expected),
            (Some(Withheld::Hook), None),
            (Some(Withheld::Flagged), stay),
            (Some(Withheld::Unknown), stay),
        ] {
            let end = MessageEnd {
                withheld,
                unread,
                handed,
                heard,
                outcome,
            };
            assert_eq!(note_of_files(end), expected, "{what}, {withheld:?}");
        }
    }
    // Each pair of facts that can occur stands there with each outcome that it can have.
    let rows: HashSet<_> = table
        .iter()
        .map(|(_, facts, unread, outcome, _)| (facts, unread, format!("{outcome:?}")))
        .collect();
    assert_eq!(rows.len(), 2 + 4 * 5);
}

#[tokio::test]
async fn every_file_that_waits_goes_along_once_and_the_oldest_first() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("no connection", "one", &["f1"]).await;
    rig.never_arrives("no servers", "two", &["f1", "f2"]).await;
    // Without a file of its own, but the others were to go along with it.
    rig.never_arrives("unread", "three", &[]).await;
    assert_eq!(rig.notes(), vec![notes(&[FILES_WAIT]); 3]);
    // The CLI's own turn brings no file and ends no wait.
    rig.emit(cli_turn(Some("woke"))).await;
    rig.ends_by(turn_done(Outcome::Done)).await;
    let (text, files) = rig.arrives_with("four", &["f3", "f1"]).await;
    // One that the new message has itself is told with it alone.
    assert_eq!(files, rig.all_stored(&["f3", "f1", "f2"]));
    let told = with_earlier("[one+two+three+woke] four", &["f2"]);
    assert_eq!(text, told);
    rig.ends_by(ended_unread()).await;
    let (_, files) = rig.arrives_with("five", &[]).await;
    assert_eq!(files, rig.all_stored(&["f1", "f2", "f3"]));
}

/// The ids in the order in which the prompt `text` names them.
fn named_in(text: &str) -> Vec<&str> {
    let lines = text.lines().filter(|line| line.starts_with("- "));
    let ids = lines.filter_map(|line| line.split_once(", here as "));
    ids.map(|(_, id)| id).collect()
}

/// An agent can get a picture without its name, and then only its place says which one it is.
#[tokio::test]
async fn the_files_go_out_in_the_order_in_which_the_whole_prompt_names_them() {
    for (waiting, own, expected) in [
        (&[][..], &["f3", "f4"][..], &["f3", "f4"][..]),
        (&["f1", "f2"], &[], &["f1", "f2"]),
        (&["f1", "f2"], &["f3", "f4"], &["f3", "f4", "f1", "f2"]),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.tells_the_real_history();
        rig.never_arrives("unread", "one", waiting).await;
        let (text, files) = rig.arrives_with("two", own).await;
        assert_eq!(named_in(&text), expected, "{text}");
        assert_eq!(files, rig.all_stored(expected), "{text}");
    }
}

/// Whatever the agent makes of them: a picture that a service refuses can't fail every message.
#[tokio::test]
async fn files_that_arrived_with_a_failed_turn_dont_come_again() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("unread", "one", &["f1"]).await;
    let (_, files) = rig.arrives_with("two", &["f2"]).await;
    assert_eq!(files, rig.all_stored(&["f2", "f1"]));
    rig.ends_by(turn_done(Outcome::Failed)).await;
    let (_, files) = rig.arrives_with("three", &[]).await;
    assert_eq!(files, rig.all_stored(&[]));
    let said = [notes(&[FILES_WAIT]), notes(&[FILES_STAY]), vec![]];
    assert_eq!(rig.notes(), said);
}

/// It goes back to the queue whole, and the CLI's own turn takes no file and says nothing of any.
#[tokio::test]
async fn a_withdrawn_message_keeps_its_file_and_older_ones_still_wait() {
    let rig = Rig::one_ends("stopped").await;
    rig.script.hold("startTurn");
    rig.script.fail("startTurn", "busy");
    rig.send_with_and_forget("two", &["f2"]);
    rig.asked(3).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.page.phase(Phase::Running).await;
    rig.look().await;
    rig.script.release("startTurn");
    rig.look().await;
    rig.script.mend("startTurn");
    rig.script.release("startTurn");
    // Even one that ends as if nobody had read it says nothing about files that aren't its own.
    rig.emit(ended_unread()).await;
    rig.page.ended(3).await;
    if rig.logged().paused.is_some() {
        rig.handle.queue(QueueOp::Resume).await.unwrap();
    }
    let (_, files) = given(&rig.script, 4).await;
    assert_eq!(files, rig.all_stored(&["f2", "f1"]));
    rig.ends_by(turn_done(Outcome::Done)).await;
    let all = [vec![], notes(&[FILES_WAIT]), vec![], vec![]];
    assert_eq!(rig.notes(), all);
}

#[tokio::test]
async fn files_wait_over_a_restart() {
    for with_an_old_one in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.never_arrives("no connection", "one", &["f1"]).await;
        let mut expected = rig.all_stored(&["f1"]);
        if with_an_old_one {
            // An older build logged the same end without a note.
            let mut turn = rig.logged().turns.pop().unwrap();
            (turn.id, turn.index) = ("old".into(), 1);
            turn.items.clear();
            rig.write_as_another(SessionEvent::TurnStarted { turn })
                .await;
            expected.clear();
        }
        rig.handle.shutdown().await;
        let rig = Rig::over(rig.root, rig.script).await;
        let (_, files) = rig.arrives_with("again", &[]).await;
        assert_eq!(files, expected, "with an old one: {with_an_old_one}");
    }
}

/// The quit itself writes nothing of them: their next owner does.
#[tokio::test]
async fn files_of_a_message_the_quit_cut_off_go_along_with_those_that_waited_then() {
    for sent in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.never_arrives("no connection", "one", &["f1"]).await;
        if sent {
            rig.arrives_with("two", &["f2"]).await;
        } else {
            let gate = Some(Arc::new(Semaphore::new(0)));
            rig.host.world(|world| world.prepare_gate = gate);
            rig.send_with("two", &["f2"]).await;
            rig.page.phase(Phase::Starting).await;
        }
        rig.handle.shutdown().await;
        assert_eq!(rig.logged().turns[1].outcome, None, "it can be continued");
        assert_eq!(
            rig.file_notes(),
            [notes(&[FILES_WAIT]), vec![]],
            "sent: {sent}"
        );

        let rig = Rig::over(rig.root, rig.script).await;
        let both = vec![notes(&[FILES_WAIT]); 2];
        assert_eq!(rig.shown_notes().await, both, "sent: {sent}");
        let (_, files) = rig.arrives_with("three", &[]).await;
        assert_eq!(files, rig.all_stored(&["f1", "f2"]), "sent: {sent}");
        assert_eq!(
            rig.file_notes(),
            [&both[..], &[vec![]]].concat(),
            "sent: {sent}"
        );
    }
}

#[tokio::test]
async fn a_continued_turn_brings_the_files_once() {
    let rig = Rig::one_ends("a crash").await;
    rig.handle.go_on().await.unwrap();
    let expected = |text: &str, rig: &Rig| (with_earlier(text, &["f1"]), rig.all_stored(&["f1"]));
    let went = given(&rig.script, 3).await;
    assert_eq!(went, expected("[one] Go on.", &rig));
    rig.look().await;
    // It is cut off as well, and passes them on.
    let rig = rig.killed(|_| true).await;
    let waits = || notes(&[FILES_WAIT]);
    assert_eq!(rig.shown_notes().await, [vec![], waits(), waits()]);
    rig.handle.go_on().await.unwrap();
    let went = given(&rig.script, 4).await;
    assert_eq!(went, expected("[one+Go on.] Go on.", &rig));
    rig.ends_by(turn_done(Outcome::Done)).await;
    let (text, files) = rig.arrives_with("on", &[]).await;
    assert_eq!((&*text, files), ("on", vec![]));
    assert_eq!(rig.file_notes(), [vec![], waits(), waits(), vec![], vec![]]);
}

/// Our own notes are items, so an item doesn't say that the agent has heard.
#[tokio::test]
async fn a_turn_cut_off_with_a_note_of_ours_alone_still_owes_its_files() {
    let rig = Rig::one_ends("stopped").await;
    std::fs::remove_file(rig.stored("f1")).unwrap();
    rig.arrives_with("two", &["f2"]).await;
    rig.look().await;
    let rig = rig.killed(|_| true).await;
    let two = notes(&[F1_GONE, FILES_WAIT]);
    let shown = [vec![], notes(&[FILES_WAIT]), two];
    assert_eq!(rig.shown_notes().await, shown);
    let (_, files) = rig.arrives_with("three", &[]).await;
    assert_eq!(files, rig.all_stored(&["f2"]));
}

const F1_GONE: (&str, &str) = (
    "fileGone",
    "f1.png is no longer there, so it didn't go along.",
);

/// Its turn said that it stayed behind, so it doesn't come along behind the user's back.
#[tokio::test]
async fn a_file_that_was_gone_once_stays_behind_although_it_is_back() {
    for restarts in [false, true] {
        for (others, waits) in [(&["f1"][..], &[][..]), (&["f1", "f2"], &["f2"])] {
            let case = format!("{others:?}, restarts: {restarts}");
            let rig = Rig::new(EDIT).await;
            rig.never_arrives("unread", "one", others).await;
            let bytes = std::fs::read(rig.stored("f1")).unwrap();
            std::fs::remove_file(rig.stored("f1")).unwrap();
            let (_, files) = rig.arrives_with("two", &[]).await;
            assert_eq!(files, rig.all_stored(waits), "{case}");
            rig.ends_by(ended_unread()).await;
            // The line says that files go along only when one is left that does.
            let two = match waits {
                [] => notes(&[F1_GONE]),
                _ => notes(&[F1_GONE, FILES_WAIT]),
            };
            let mut said = vec![notes(&[FILES_WAIT]), two];
            assert_eq!(rig.file_notes(), said, "{case}");

            std::fs::write(rig.stored("f1"), bytes).unwrap();
            let rig = if restarts {
                rig.handle.shutdown().await;
                Rig::over(rig.root, rig.script).await
            } else {
                rig
            };
            let (text, files) = rig.arrives_with("three", &[]).await;
            assert_eq!(files, rig.all_stored(waits), "{case}");
            assert!(!text.contains("f1"), "{case}: {text}");
            said.push(vec![]);
            assert_eq!(rig.file_notes(), said, "{case}");
        }
    }
}

/// The CLI begins a turn of its own before anything comes of the message, so the message runs as
/// another turn than the one that looked for the files.
#[tokio::test]
async fn the_word_that_a_file_was_gone_moves_with_a_message_behind_the_clis_turn() {
    let starts =
        |event: &SessionEvent| matches!(event, SessionEvent::TurnStarted { .. }).then_some(());
    // The id of each such line, beside the turn that shows it.
    let gone_in = |turns: Vec<Turn>| {
        let shown = turns.into_iter().filter(|turn| !turn.hidden);
        let gone = shown.flat_map(|turn| {
            let of_turn = turn.id;
            turn.items.into_iter().filter_map(move |item| match item {
                Item::Note { id, code, .. } if code == "fileGone" => Some((of_turn.clone(), id)),
                _ => None,
            })
        });
        gone.collect::<Vec<_>>()
    };
    // The CLI's turn starts during the call, or right after it.
    for during in [true, false] {
        for (others, waits) in [(&["f1"][..], &[][..]), (&["f1", "f2"], &["f2"])] {
            let case = format!("{others:?}, during the call: {during}");
            let rig = Rig::new(EDIT).await;
            rig.never_arrives("unread", "one", others).await;
            let bytes = std::fs::read(rig.stored("f1")).unwrap();
            std::fs::remove_file(rig.stored("f1")).unwrap();
            let files = if during {
                rig.script.hold("startTurn");
                rig.send_with_and_forget("two", &[]);
                given(&rig.script, 2).await.1
            } else {
                rig.arrives_with("two", &[]).await.1
            };
            assert_eq!(files, rig.all_stored(waits), "{case}");
            let first = rig.asked(2).await;
            rig.emit(cli_turn(Some("woke"))).await;
            rig.emit(said("cli")).await;
            rig.look().await;
            if during {
                rig.script.release("startTurn");
            }
            // The second message starts twice before that, once more with what its agent missed.
            rig.page.see("its new turn", 5, starts).await;
            let shown = rig.look().await.turns;
            let second = shown.last().unwrap().id.clone();
            assert_ne!(second, first, "{case}");
            let line = [(second.clone(), format!("{second}/note-fileGone-f1"))];
            assert_eq!(gone_in(shown), line, "{case}");
            assert_eq!(gone_in(rig.logged().turns), line, "{case}");
            let mut said = vec![notes(&[FILES_WAIT]), vec![], notes(&[F1_GONE])];
            assert_eq!(rig.file_notes(), said, "{case}");

            rig.emit(turn_done(Outcome::Done)).await;
            // The one that never ran has an end too.
            rig.page.ended(3).await;
            rig.ends_by(ended_unread()).await;
            assert_eq!(rig.starts(), 2, "{case}: sent once");
            if !waits.is_empty() {
                said[2].extend(notes(&[FILES_WAIT]));
            }
            assert_eq!(rig.file_notes(), said, "{case}");

            std::fs::write(rig.stored("f1"), bytes).unwrap();
            if during {
                rig.script.release("startTurn");
            }
            let (text, files) = rig.arrives_with("three", &[]).await;
            assert_eq!(files, rig.all_stored(waits), "{case}");
            assert!(!text.contains("f1"), "{case}: {text}");
            said.push(vec![]);
            assert_eq!(rig.file_notes(), said, "{case}");
            assert_eq!(rig.shown_notes().await, said, "{case}");
        }
    }
}

/// Nobody saw this end, so its next owner decides about the line, and writes none.
#[tokio::test]
async fn a_turn_the_app_was_killed_in_promises_no_file_when_all_are_gone() {
    let rig = Rig::one_ends("stopped").await;
    std::fs::remove_file(rig.stored("f1")).unwrap();
    rig.arrives_with("two", &[]).await;
    rig.look().await;
    let rig = rig.killed(|_| true).await;
    let mut said = vec![vec![], notes(&[FILES_WAIT]), notes(&[F1_GONE])];
    assert_eq!(rig.shown_notes().await, said);
    assert_eq!(rig.arrives_with("three", &[]).await.1, rig.all_stored(&[]));
    said.push(vec![]);
    assert_eq!(rig.file_notes(), said);
}

#[tokio::test]
async fn two_files_of_one_name_that_are_gone_get_a_line_each() {
    let rig = Rig::new(EDIT).await;
    let mut prompt = rig.prompt_with("one", &["f1", "f2"]);
    prompt.attachments[1].name = "f1.png".into();
    let sent = rig.handle.send(prompt, Delivery::Auto, None).await;
    assert_eq!(sent.unwrap(), Sent::Started);
    given(&rig.script, 1).await;
    rig.ends_by(ended_unread()).await;
    for id in ["f1", "f2"] {
        std::fs::remove_file(rig.stored(id)).unwrap();
    }
    assert_eq!(rig.arrives_with("two", &[]).await.1, rig.all_stored(&[]));
    rig.ends_by(ended_unread()).await;
    let both = notes(&[F1_GONE, F1_GONE]);
    assert_eq!(rig.file_notes(), [notes(&[FILES_WAIT]), both]);
}

/// The message before it says again that its file goes along, and the note is out of sight.
#[tokio::test]
async fn a_file_goes_along_again_once_the_user_went_back_past_the_note_that_it_was_gone() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("unread", "one", &["f1"]).await;
    let one = rig.logged().turns[0].id.clone();
    let bytes = std::fs::read(rig.stored("f1")).unwrap();
    std::fs::remove_file(rig.stored("f1")).unwrap();
    rig.arrives_with("two", &[]).await;
    rig.ends_by(turn_done(Outcome::Done)).await;
    std::fs::write(rig.stored("f1"), bytes).unwrap();
    rig.handle.shutdown().await;
    rig.write_as_another(SessionEvent::Rewound {
        to_turn_id: Some(one),
        restored_files: false,
    })
    .await;
    let rig = Rig::over(rig.root, rig.script).await;
    let (_, files) = rig.arrives_with("three", &[]).await;
    assert_eq!(files, rig.all_stored(&["f1"]));
}

/// The app is killed between the note and the end of its turn: what was decided holds.
#[tokio::test]
async fn a_turn_that_has_its_word_about_the_files_gets_no_other_one() {
    for (how, note, waits) in [
        ("failed", FILES_STAY, &[][..]),
        ("stopped", FILES_WAIT, &["f1"]),
    ] {
        let rig = Rig::one_ends(how).await;
        let mut is_over = false;
        let up_to_the_note = |line: &&str| {
            let keeps = !is_over;
            is_over |= line.contains(note.0);
            keeps
        };
        let rig = rig.killed(up_to_the_note).await;
        assert_eq!(rig.logged().turns[1].outcome, None);
        let noted = notes(&[note]);
        assert_eq!(rig.shown_notes().await, [vec![], noted.clone()], "{how}");
        let (_, files) = rig.arrives_with("again", &[]).await;
        assert_eq!(files, rig.all_stored(waits), "{how}");
        assert_eq!(rig.file_notes(), [vec![], noted, vec![]], "{how}");
    }
}

/// Of the turn's own agent, also when another one is picked by then, and on a later turn as well.
#[tokio::test]
async fn an_agents_memory_says_which_files_it_has() {
    let rig = Rig::one_ends("done").await;
    rig.arrives_with("two", &["f2"]).await;
    rig.emit(said("a word")).await;
    rig.look().await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    // As if no turn had got its end.
    let rig = rig.killed(|line| !line.contains("turnEnded")).await;
    let ends: Vec<_> = rig.logged().turns.iter().map(|turn| turn.outcome).collect();
    assert_eq!(ends, [None; 3]);
    assert_eq!(rig.shown_notes().await, vec![vec![]; 3]);
}

#[tokio::test]
async fn files_of_a_message_the_user_went_back_past_stay_behind() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("no connection", "one", &["f1"]).await;
    rig.write_as_another(SessionEvent::Rewound {
        to_turn_id: None,
        restored_files: false,
    })
    .await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    assert_eq!(rig.arrives_with("two", &[]).await, ("two".into(), vec![]));
}

/// Whoever got them, and whether they were answered or wait.
#[tokio::test]
async fn a_conversation_holds_the_files_of_all_its_messages() {
    let rig = Rig::new(EDIT).await;
    rig.arrives_with("one", &["f1"]).await;
    assert_eq!(held(&rig.script, 1).await, ["f1"]);
    rig.ends_by(turn_done(Outcome::Done)).await;
    rig.arrives_with("two", &["f2"]).await;
    assert_eq!(held(&rig.script, 2).await, ["f1", "f2"]);
    rig.ends_by(turn_done(Outcome::Stopped)).await;

    let codex = Script::register("codex-holds");
    rig.switch_to("codex-holds").await;
    rig.send_with("three", &["f3"]).await;
    assert_eq!(held(&codex, 1).await, ["f1", "f2", "f3"]);
    codex.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;

    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.send_with("four", &[]).await;
    assert_eq!(held(&codex, 2).await, ["f1", "f2", "f3"]);
}

#[tokio::test]
async fn a_conversation_no_longer_holds_the_file_of_a_message_the_user_went_back_past() {
    let rig = Rig::new(EDIT).await;
    let one = rig.started("one").await;
    rig.ends_by(turn_done(Outcome::Done)).await;
    rig.arrives_with("two", &["f1"]).await;
    assert_eq!(held(&rig.script, 2).await, ["f1"]);
    rig.ends_by(turn_done(Outcome::Done)).await;
    rig.handle.shutdown().await;
    rig.write_as_another(SessionEvent::Rewound {
        to_turn_id: Some(one),
        restored_files: false,
    })
    .await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.arrives_with("three", &["f2"]).await;
    assert_eq!(held(&rig.script, 3).await, ["f2"]);
}

#[tokio::test]
async fn a_conversation_never_holds_the_file_of_a_message_that_a_hook_blocked() {
    for how in ["a hook", "a hook and a quit", "a hook and a quit at once"] {
        let rig = Rig::one_ends(how).await;
        assert_eq!(held(&rig.script, 2).await, ["f1"], "{how}");
        rig.arrives_with("again", &["f2"]).await;
        assert_eq!(held(&rig.script, 3).await, ["f2"], "{how}");
    }
}

/// The hook's word came, and the user pressed Stop before the CLI had ended.
#[tokio::test]
async fn a_stop_after_a_hooks_block_brings_back_neither_the_words_nor_the_file() {
    let rig = Rig::after_one().await;
    rig.tells_the_real_history();
    rig.send_with("buy a pineapple", &["f1"]).await;
    rig.asked(2).await;
    let [why, _] = held_back(Outcome::Failed);
    rig.emit(why).await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.emit(turn_done(Outcome::Stopped)).await;
    assert_eq!(rig.page.ended(2).await, (Outcome::Stopped, None));
    rig.page.phase(Phase::Idle).await;
    let (text, files) = rig.arrives_with("three", &[]).await;
    assert!(!text.contains("pineapple"), "{text}");
    assert!(text.contains(HELD_BACK), "{text}");
    assert_eq!(files, rig.all_stored(&[]));
    assert_eq!(rig.file_notes(), vec![vec![]; 3]);
}

#[tokio::test]
async fn a_blocked_messages_file_never_goes_along_and_older_ones_still_do() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("unread", "one", &["f1"]).await;
    let (_, files) = rig.arrives_with("two", &["f2"]).await;
    assert_eq!(files, rig.all_stored(&["f2", "f1"]));
    let [why, end] = held_back(Outcome::Failed);
    rig.emit(why).await;
    rig.ends_by(end).await;
    let (_, files) = rig.arrives_with("three", &[]).await;
    assert_eq!(files, rig.all_stored(&["f1"]));
    assert_eq!(rig.notes(), [notes(&[FILES_WAIT]), vec![], vec![]]);
}

/// One of them can be what the check stopped, those that waited included. Whether the agent had
/// begun on the message plays no part.
#[tokio::test]
async fn the_files_of_a_flagged_message_stay_behind_with_those_that_came_along() {
    let whys = [Withheld::Flagged, Withheld::Unknown];
    for (at, why) in whys.into_iter().enumerate() {
        for (heard, switches) in [(false, false), (true, false), (false, true), (true, true)] {
            let case = format!("{why:?}, heard: {heard}, switches: {switches}");
            let rig = Rig::one_ends("stopped").await;
            let (_, files) = rig.arrives_with("two", &["f2"]).await;
            assert_eq!(files, rig.all_stored(&["f2", "f1"]), "{case}");
            if heard {
                rig.emit(said("a word")).await;
            }
            rig.emit(DriverEvent::Withheld { why }).await;
            rig.ends_by(turn_done(Outcome::Failed)).await;
            let said = [vec![], notes(&[FILES_WAIT]), notes(&[FILES_STAY])];
            assert_eq!(rig.file_notes(), said, "{case}");

            let codex = format!("codex-stay-{at}-{heard}");
            let (script, times) = if switches {
                let codex_script = Script::register(&codex);
                rig.switch_to(&codex).await;
                (codex_script, 1)
            } else {
                (rig.script.clone(), rig.starts() + 1)
            };
            rig.send_with("three", &[]).await;
            assert_eq!(given(&script, times).await.1, rig.all_stored(&[]), "{case}");
            // They are still on the page, so the agent's folder may hold them.
            assert_eq!(held(&script, times).await, ["f1", "f2"], "{case}");
        }
    }
}

#[tokio::test]
async fn a_flagged_message_without_files_says_nothing_of_any() {
    let why = Withheld::Flagged;
    for is_gone in [false, true] {
        let (rig, _) = Rig::after_zero(None).await;
        rig.arrives_with("one", &[]).await;
        rig.emit(DriverEvent::Withheld { why }).await;
        let rig = if is_gone {
            rig.look().await;
            rig.killed(|_| true).await
        } else {
            rig.ends_by(turn_done(Outcome::Failed)).await;
            rig
        };
        assert_eq!(rig.shown_notes().await, vec![vec![]; 2], "{is_gone}");
        let (_, files) = rig.arrives_with("two", &[]).await;
        assert_eq!(files, rig.all_stored(&[]), "{is_gone}");
        assert_eq!(rig.file_notes(), vec![vec![]; 3], "{is_gone}");
    }
}

impl Rig {
    /// Sends a message with the file `id` into the running turn, and gives the id its driver knows
    /// it by.
    async fn steered_with(&self, id: &str) -> String {
        let prompt = self.prompt_with("look", &[id]);
        let sent = self.handle.send(prompt, Delivery::Auto, None).await;
        assert_eq!(sent.unwrap(), Sent::Steered);
        match self.script.called("steer", 1).await {
            Call::Steer { item_id, .. } => item_id,
            other => panic!("{other:?}"),
        }
    }
}

/// The driver takes back the agent's access to such a file with that of the turn's own.
#[tokio::test]
async fn a_file_sent_into_a_flagged_turn_stays_behind_once_it_was_read() {
    let why = Withheld::Flagged;
    for is_read in [true, false] {
        for is_gone in [false, true] {
            let case = format!("read: {is_read}, the app is gone: {is_gone}");
            let (rig, _) = Rig::after_zero(None).await;
            rig.arrives_with("one", &[]).await;
            let item_id = rig.steered_with("f1").await;
            if is_read {
                rig.emit(DriverEvent::SteerRead { item_id }).await;
            }
            rig.emit(DriverEvent::Withheld { why }).await;
            let rig = if is_gone {
                rig.look().await;
                rig.killed(|_| true).await
            } else {
                rig.ends_by(turn_done(Outcome::Failed)).await;
                rig
            };
            let note = if is_read {
                notes(&[FILES_STAY])
            } else {
                vec![]
            };
            assert_eq!(rig.shown_notes().await, [vec![], note], "{case}");
            if !is_gone {
                // One that nobody read waits with its file.
                let waits = rig.logged().queue.into_iter();
                let waits: Vec<_> = waits.map(|one| one.prompt.attachments.len()).collect();
                assert_eq!(waits, vec![1; usize::from(!is_read)], "{case}");
            }
        }
    }
}

/// `files_due` never brings one, so nothing says that it goes along.
#[tokio::test]
async fn a_file_sent_into_a_turn_never_waits() {
    let (rig, _) = Rig::after_zero(None).await;
    rig.arrives_with("one", &[]).await;
    let item_id = rig.steered_with("f1").await;
    rig.emit(DriverEvent::SteerRead { item_id }).await;
    rig.ends_by(ended_unread()).await;
    assert_eq!(rig.file_notes(), vec![vec![]; 2]);
    let (_, files) = rig.arrives_with("two", &[]).await;
    assert_eq!(files, rig.all_stored(&[]));
}

/// Claude's own turn began with the message that it still held.
#[tokio::test]
async fn the_turn_that_read_a_message_says_that_its_file_stays_behind() {
    let (rig, _) = Rig::after_zero(None).await;
    rig.arrives_with("one", &[]).await;
    let id = rig.steered_with("f1").await;
    rig.emit(done_holding(&[&id])).await;
    rig.page.ended(2).await;
    rig.emit(started_with(&[&id])).await;
    let why = Withheld::Flagged;
    rig.emit(DriverEvent::Withheld { why }).await;
    rig.emit(turn_done(Outcome::Failed)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;
    let said = [vec![], vec![], notes(&[FILES_STAY])];
    assert_eq!(rig.file_notes(), said);
}

/// They are in the user's box with its words, so the next message has those that it brings.
#[tokio::test]
async fn a_conversation_no_longer_holds_the_files_of_a_message_that_was_taken_back() {
    for again in [&[][..], &["f2"]] {
        let rig = Rig::new(EDIT).await;
        rig.arrives_with("one", &["f1"]).await;
        rig.ends_by(turn_done(Outcome::Done)).await;
        rig.arrives_with("two", &["f2", "f3"]).await;
        assert_eq!(held(&rig.script, 2).await, ["f1", "f2", "f3"], "{again:?}");
        rig.edits(true, &[], 2).await;
        assert_eq!(rig.file_notes(), vec![vec![]; 2], "{again:?}");
        let (_, files) = rig.arrives_with("again", again).await;
        assert_eq!(files, rig.all_stored(again), "{again:?}");
        let holds = [&["f1"], again].concat();
        assert_eq!(held(&rig.script, 3).await, holds, "{again:?}");
    }
}

/// That one isn't in the user's box, and can be why the message was flagged.
#[tokio::test]
async fn an_earlier_file_that_went_along_with_a_message_taken_back_stays_behind() {
    for own in [&[][..], &["f2"]] {
        let rig = Rig::one_ends("stopped").await;
        let (_, files) = rig.arrives_with("two", own).await;
        assert_eq!(files, rig.all_stored(&[own, &["f1"]].concat()), "{own:?}");
        rig.edits(true, &[], 3).await;
        let said = [vec![], notes(&[FILES_WAIT]), notes(&[FILES_STAY])];
        assert_eq!(rig.file_notes(), said, "{own:?}");
        let (_, files) = rig.arrives_with("three", &[]).await;
        assert_eq!(files, rig.all_stored(&[]), "{own:?}");
        assert_eq!(held(&rig.script, 4).await, ["f1"], "{own:?}");
    }
}

#[tokio::test]
async fn nothing_is_said_of_the_file_of_a_message_sent_into_a_turn_and_taken_back() {
    // The turn isn't taken back by that, so its own file has the line of every flagged turn.
    for own in [&[][..], &["f2"]] {
        let (rig, _) = Rig::after_zero(None).await;
        rig.arrives_with("one", own).await;
        let item_id = rig.steered_with("f1").await;
        let read = item_id.clone();
        rig.emit(DriverEvent::SteerRead { item_id: read }).await;
        rig.edits(false, &[&item_id], 2).await;
        assert!(!rig.logged().turns[1].taken_back, "{own:?}");
        let note = match own {
            [] => vec![],
            _ => notes(&[FILES_STAY]),
        };
        assert_eq!(rig.file_notes(), [vec![], note], "{own:?}");
    }

    // Claude's own turn began with it, and is taken back as a whole.
    let (rig, _) = Rig::after_zero(None).await;
    rig.arrives_with("one", &[]).await;
    let id = rig.steered_with("f1").await;
    rig.emit(done_holding(&[&id])).await;
    rig.page.ended(2).await;
    rig.emit(started_with(&[&id])).await;
    rig.edits(false, &[&id], 3).await;
    assert!(rig.logged().turns[2].taken_back);
    assert_eq!(rig.file_notes(), vec![vec![]; 3]);
}

#[tokio::test]
async fn a_file_that_was_read_in_a_turn_taken_back_stays_behind_when_it_didnt_come_back() {
    for own in [&[][..], &["f2"]] {
        let (rig, _) = Rig::after_zero(None).await;
        rig.arrives_with("one", own).await;
        let item_id = rig.steered_with("f1").await;
        rig.emit(DriverEvent::SteerRead { item_id }).await;
        rig.edits(true, &[], 2).await;
        assert!(rig.logged().turns[1].taken_back, "{own:?}");
        let said = [vec![], notes(&[FILES_STAY])];
        assert_eq!(rig.file_notes(), said, "{own:?}");
    }
}

/// Only the line of its end takes a turn back, so one that a crash cut off before that has both
/// sentences, whether anybody drives the session or not.
#[tokio::test]
async fn a_flagged_turn_that_was_cut_off_says_once_why_and_once_that_its_files_stay() {
    for how in ["asked", "edited", "about to end"] {
        for along in [false, true] {
            let case = format!("{how}, an earlier file: {along}");
            let (rig, first) = match along {
                true => (Rig::one_ends("stopped").await, notes(&[FILES_WAIT])),
                false => (Rig::after_one().await, vec![]),
            };
            let at = rig.logged().turns.len();
            rig.arrives_with("two", &["f2"]).await;
            if how == "about to end" {
                rig.edits(true, &[], at + 1).await;
            } else {
                let question = rig.is_asked(true, &[]).await;
                if how == "edited" {
                    rig.picks(&question, edit()).await.unwrap();
                }
            }
            let mut is_before = true;
            let keeps = |line: &&str| {
                is_before &= !line.contains(r#""takenBack":true"#);
                is_before
            };
            let rig = rig.killed(keeps).await;
            assert_eq!(rig.logged().turns[at].outcome, None, "{case}");

            let said = |turn: &Turn| {
                let all = serde_json::to_string(turn).unwrap();
                let times = [OURS, FILES_STAY.1].map(|text| all.matches(text).count());
                assert_eq!(times, [1, 1], "{case}: {all}");
                assert_eq!(turn.error.as_deref(), Some(OURS), "{case}");
                let items = serde_json::to_value(&turn.items).unwrap();
                (turn.outcome, turn.withheld, turn.taken_back, items)
            };
            let page = Box::new(TestPage::new());
            let shown = rig.handle.open(98, page).await.unwrap();
            let shown = said(&shown.turns[at]);
            assert!(!shown.2, "{case}");
            rig.configure(json!({ "pinned": true })).await.unwrap();
            assert_eq!(said(&rig.logged().turns[at]), shown, "{case}");
            assert_eq!(rig.file_notes()[at - 1], first, "{case}");

            let (_, files) = rig.arrives_with("three", &[]).await;
            assert_eq!(files, rig.all_stored(&[]), "{case}");
        }
    }
}

#[tokio::test]
async fn a_flagged_message_that_isnt_taken_back_leaves_its_file_and_says_so() {
    for how in ["skipped", "ran out"] {
        let (rig, _) = Rig::after_zero(None).await;
        rig.arrives_with("one", &["f1"]).await;
        let question = rig.is_asked(true, &[]).await;
        if how == "skipped" {
            rig.picks(&question, Reply::Skip).await.unwrap();
        } else {
            let request_id = "q".to_string();
            rig.emit(DriverEvent::RequestGone { request_id }).await;
        }
        rig.ends_by(turn_done(Outcome::Failed)).await;
        assert!(!rig.logged().turns[1].taken_back, "{how}");
        let said = [vec![], notes(&[FILES_STAY])];
        assert_eq!(rig.file_notes(), said, "{how}");
        rig.arrives_with("two", &[]).await;
        assert_eq!(held(&rig.script, 3).await, ["f1"], "{how}");
    }
}

/// The agents of these turns run one turn at a time, and can't go back in their memory.
#[tokio::test]
async fn an_agent_that_starts_from_the_history_hears_which_files_it_doesnt_have() {
    let lead = "(This message came with files that you don't have: ";
    let one_turn = || Capabilities {
        live: false,
        rewind: false,
        ..fake::capabilities()
    };
    let rig = Rig::new(EDIT).await;
    rig.tells_the_real_history();
    rig.script.set_capabilities([one_turn()]);
    rig.send_with("one", &["f1"]).await;
    given(&rig.script, 1).await;
    let (id, replaces) = ("n1".into(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.ends_by(turn_done(Outcome::Done)).await;
    rig.arrives_with("two", &[]).await;
    rig.ends_by(turn_done(Outcome::Done)).await;

    // Back to "one": the agent forgets that too and starts anew.
    let one = rig.logged().turns[0].id.clone();
    rig.rewound(Some(&one), false).await.unwrap();
    let told = rig.arrives_with("again", &[]).await.0;
    let line = format!("### Turn 1\nUser: one\n{lead}f1.png)");
    assert!(told.ends_with(&line), "{told}");
    rig.ends_by(turn_done(Outcome::Done)).await;

    // Another agent gets the file that waits, so its history doesn't name that one.
    rig.arrives_with("three", &["f3"]).await;
    rig.ends_by(ended_unread()).await;
    let codex = Script::register("codex-told-of-files");
    codex.set_capabilities([one_turn()]);
    rig.switch_to("codex-told-of-files").await;
    rig.send_with("four", &[]).await;
    let (told, files) = given(&codex, 1).await;
    assert_eq!(files, rig.all_stored(&["f3"]));
    assert!(
        told.contains(&line) && told.contains("User: three"),
        "{told}"
    );
    assert_eq!(told.matches(lead).count(), 1, "{told}");
    codex.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(5).await;
    rig.page.phase(Phase::Idle).await;

    // The first one never got it, although its turn says that it waited.
    rig.configure(json!({ "agent": "claude" })).await.unwrap();
    let (told, files) = rig.arrives_with("five", &[]).await;
    assert_eq!(files, rig.all_stored(&[]));
    let line = format!("User: three\n{lead}f3.png)");
    assert!(told.contains(&line), "{told}");
}

/// Nobody saw how its turn ended, so the mark in the log decides, ahead of the agent's memory.
#[tokio::test]
async fn the_mark_of_a_message_decides_about_its_files_when_the_app_is_gone_behind_it() {
    let stay = || notes(&[FILES_STAY]);
    for (why, note, along) in [
        (Withheld::Flagged, stay(), &[][..]),
        (Withheld::Unknown, stay(), &[]),
        (Withheld::Hook, vec![], &["f1"]),
    ] {
        for heard in [false, true] {
            let case = format!("{why:?}, heard: {heard}");
            let rig = Rig::one_ends("stopped").await;
            rig.arrives_with("two", &["f2"]).await;
            if heard {
                rig.emit(said("a word")).await;
            }
            rig.emit(DriverEvent::Withheld { why }).await;
            rig.look().await;
            let rig = rig.killed(|_| true).await;
            let two = rig.logged().turns.remove(2);
            assert_eq!((two.outcome, two.withheld), (None, Some(why)), "{case}");
            let mut said = vec![vec![], notes(&[FILES_WAIT]), note.clone()];
            assert_eq!(rig.shown_notes().await, said, "{case}");
            let (_, files) = rig.arrives_with("three", &[]).await;
            assert_eq!(files, rig.all_stored(along), "{case}");
            // Once, by whoever drives it next.
            said.push(vec![]);
            assert_eq!(rig.file_notes(), said, "{case}");
        }
    }
}

#[tokio::test]
async fn a_message_that_the_agent_goes_on_with_after_all_says_nothing_of_its_files() {
    let rig = Rig::one_ends("stopped").await;
    rig.arrives_with("two", &["f2"]).await;
    let why = Withheld::Flagged;
    for event in [
        DriverEvent::Withheld { why },
        DriverEvent::NotWithheld,
        said("a word"),
    ] {
        rig.emit(event).await;
        rig.look().await;
    }
    rig.ends_by(turn_done(Outcome::Done)).await;
    let said = [vec![], notes(&[FILES_WAIT]), vec![]];
    assert_eq!(rig.file_notes(), said);
    let (_, files) = rig.arrives_with("three", &[]).await;
    assert_eq!(files, rig.all_stored(&[]));
}

#[tokio::test]
async fn a_file_that_is_gone_stays_behind_and_its_turn_says_so_once() {
    let rig = Rig::new(EDIT).await;
    rig.never_arrives("unread", "one", &["f1", "f2"]).await;
    std::fs::remove_file(rig.stored("f1")).unwrap();
    let there = rig.all_stored(&["f2"]);
    let (text, files) = rig.arrives_with("two", &[]).await;
    assert_eq!(files, there);
    assert_eq!(text, with_earlier("[one] two", &["f2"]));
    // The same message goes out again, for a new conversation.
    let reason = "gone".to_string();
    rig.emit(DriverEvent::Fresh { reason }).await;
    assert_eq!(given(&rig.script, 3).await.1, there);
    rig.ends_by(turn_done(Outcome::Done)).await;
    let second = notes(&[F1_GONE, ("fresh", "gone")]);
    assert_eq!(rig.notes(), [notes(&[FILES_WAIT]), second]);
}

#[tokio::test]
async fn a_file_that_cant_be_read_stays_behind_and_isnt_called_gone() {
    // What no one can read as a file, whatever their rights are.
    let in_its_place: &[fn(&Path)] = &[
        // Unix opens it without an error.
        |path| std::fs::create_dir(path).unwrap(),
        #[cfg(unix)]
        |path| std::os::unix::fs::symlink(path, path).unwrap(),
    ];
    for (at, puts) in in_its_place.iter().enumerate() {
        let rig = Rig::new(EDIT).await;
        rig.never_arrives("unread", "one", &["f1", "f2"]).await;
        let path = rig.stored("f1");
        std::fs::remove_file(&path).unwrap();
        puts(&path);
        let (_, files) = rig.arrives_with("two", &[]).await;
        assert_eq!(files, rig.all_stored(&["f2"]), "{at}");
        let said = notes(&[(
            "fileGone",
            "f1.png couldn't be read, so it didn't go along.",
        )]);
        assert_eq!(rig.notes(), [notes(&[FILES_WAIT]), said], "{at}");
    }
}

/// An app that is gone in between leaves a turn without an end, and its files still have their
/// word.
#[tokio::test]
async fn the_word_about_the_files_is_logged_before_their_turn_ends() {
    for (how, note) in [
        ("settings refused", FILES_WAIT),
        ("unread", FILES_WAIT),
        ("failed", FILES_STAY),
        ("a crash", FILES_WAIT),
    ] {
        let rig = Rig::one_ends(how).await;
        // Whoever drives it next logs what the crash left open.
        rig.configure(json!({ "pinned": true })).await.unwrap();
        let turn = rig.logged().turns.remove(1).id;
        let path = rig.root.path().join("s1").join("log.jsonl");
        let log = std::fs::read_to_string(path).unwrap();
        let events = log.lines().filter_map(|line| {
            let line: Value = serde_json::from_str(line).unwrap();
            let code = line["item"]["code"]
                .as_str()
                .filter(|c| c.starts_with("files"));
            let ended = line["kind"].as_str().filter(|kind| *kind == "turnEnded");
            let what = code.or(ended).map(str::to_string);
            what.filter(|_| line["turnId"] == *turn)
        });
        let events: Vec<String> = events.collect();
        assert_eq!(events, [note.0, "turnEnded"], "{how}");
    }
}

#[tokio::test]
async fn a_file_that_waits_goes_to_the_next_messages_agent_and_to_no_other_one() {
    let rig = Rig::new(EDIT).await;
    let codex = Script::register("codex-files");
    let codex_ends = async |outcome| {
        let before = rig.page.count("turnEnded");
        codex.emit(turn_done(outcome)).await;
        rig.page.ended(before + 1).await;
        rig.page.phase(Phase::Idle).await;
    };
    let to = async |agent: &str| rig.configure(json!({ "agent": agent })).await.unwrap();

    rig.never_arrives("unread", "one", &["f1"]).await;
    rig.switch_to("codex-files").await;
    rig.send_with("two", &["f2"]).await;
    let two = given(&codex, 1).await.1;
    codex_ends(Outcome::Done).await;

    to("claude").await;
    let three = rig.arrives_with("three", &["f3"]).await.1;
    rig.ends_by(ended_unread()).await;
    let four = rig.arrives_with("four", &[]).await.1;
    rig.ends_by(turn_done(Outcome::Done)).await;

    to("codex").await;
    rig.send_with("five", &["f5"]).await;
    let five = given(&codex, 2).await.1;
    codex_ends(Outcome::Failed).await;

    to("claude").await;
    let six = rig.arrives_with("six", &[]).await.1;
    let expected = [
        ("nobody has read the first one", &["f2", "f1"][..]),
        ("Codex has the first one", &["f3"]),
        ("the third one waited", &["f3"]),
        ("Claude has the third one", &["f5"]),
        ("the fifth one stayed behind", &[]),
    ];
    let expected = expected.map(|(why, files)| (why, rig.all_stored(files)));
    let whys = expected.clone().map(|(why, _)| why);
    let got: Vec<_> = whys
        .into_iter()
        .zip([two, three, four, five, six])
        .collect();
    assert_eq!(got, expected);
}
