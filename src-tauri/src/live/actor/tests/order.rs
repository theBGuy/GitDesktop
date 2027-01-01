//! What holds however the timing falls: no message is lost or sent twice, and each turn's
//! outcome is its own.

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::task::{Context, Waker};

use tokio::task::unconstrained;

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
