//! A session with a goal: which turns start by themselves, and what each end of one means.

use super::*;
use crate::live::contract::{Goal, GoalState, GoalWhy};

const GOAL: &str = "All tests pass";
/// What the scripted host makes of the first turn's prompt, and of a later one's.
const FIRST: &str = "<All tests pass> All tests pass";
const GO_ON: &str = "Go on with the goal.";
const NOT_MET: &str = "GOAL NOT MET: two left";

type Ended = (GoalState, Option<GoalWhy>);

fn stopped(why: GoalWhy) -> Ended {
    (GoalState::Stopped, Some(why))
}

fn question(id: &str) -> DriverEvent {
    let request = json!({
        "type": "question", "id": id, "turnId": "", "at": 1, "blocking": false,
        "questions": [{
            "id": "q", "text": "Which one?", "multi": false, "allowText": true, "options": [],
        }],
    });
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

impl Rig {
    /// Idle with an open connection, after one turn of the user's.
    async fn after_a_turn() -> Self {
        let rig = Self::new(EDIT).await;
        rig.started("one").await;
        rig.has_a_memory().await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        rig
    }

    /// At the goal's first turn, which its agent has. Every turn changes a file.
    async fn at_the_goal() -> Self {
        let rig = Self::new(EDIT).await;
        rig.each_turn_commits();
        rig.goal_is(GOAL, "active").await.unwrap();
        rig.asked(1).await;
        rig.has_a_memory().await;
        rig
    }

    /// Its agent isn't told again what it has heard.
    async fn has_a_memory(&self) {
        let (id, replaces) = ("n1".into(), false);
        self.emit(DriverEvent::NativeId { id, replaces }).await;
    }

    fn each_turn_commits(&self) {
        self.host.world(|world| {
            let commits = (0..20).map(|n| committed(&format!("c{n}")).into());
            world.checkpoints = commits.collect();
        });
    }

    async fn goal_is(&self, text: &str, state: &str) -> AppResult<ConfigureResult> {
        let goal = json!({ "goal": { "text": text, "state": state } });
        self.configure(goal).await
    }

    async fn stop_goal(&self) {
        self.goal_is(GOAL, "stopped").await.unwrap();
    }

    /// The running turn's answer, and its end.
    async fn answers(&self, line: &str) {
        self.emit(text(&format!("m{}", new_id()), line, true)).await;
        self.emit(turn_done(Outcome::Done)).await;
    }

    fn goal(&self) -> Goal {
        self.logged().record.goal.expect("it has a goal")
    }

    fn how(&self) -> Ended {
        let goal = self.goal();
        (goal.state, goal.why)
    }

    /// Waits for the end of the goal, and then for the session to be idle.
    async fn goal_ends(&self) -> Ended {
        let ended = |event: &SessionEvent| match event {
            SessionEvent::SessionPatched { patch } => {
                let goal = patch.goal.clone()??;
                (goal.state != GoalState::Active).then_some((goal.state, goal.why))
            }
            _ => None,
        };
        let ended = self.page.see("the goal's end", 1, ended).await;
        self.page.phase(Phase::Idle).await;
        ended
    }

    /// The text of the turn its agent got as number `times`.
    async fn asks(&self, times: usize) -> String {
        match self.script.called("startTurn", times).await {
            Call::StartTurn { text, .. } => text,
            other => panic!("{other:?}"),
        }
    }

    fn begun(&self) -> usize {
        let names = self.script.names().into_iter();
        names.filter(|name| *name == "startTurn").count()
    }

    fn settings_read(&self) -> usize {
        self.host.world(|world| world.settings_read)
    }

    /// The messages of the turns that are shown.
    fn messages(&self) -> Vec<String> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        turns.map(|turn| turn.prompt.text).collect()
    }

    /// Takes the session's folder away, or gives it back.
    fn lend_folder(&self, is_lent: bool) {
        let folder = LentFolders::spellings(&self.logged().record.workspace.path);
        self.host.world(|world| {
            let lends = world.lends.as_ref().unwrap();
            lends.send_modify(|lent| match is_lent {
                true => lent.add(&folder),
                false => lent.remove(&folder),
            });
        });
    }

    /// Between the goal's first turn and its second, which waits for the folder.
    async fn between_turns() -> Self {
        let rig = Self::at_the_goal().await;
        rig.lend_folder(true);
        rig.answers(NOT_MET).await;
        rig.page.checkpointed(1).await;
        rig.look().await;
        rig
    }

    async fn let_go_after_idle(&self) {
        self.host.fire(Timer::IdleClose).await;
        self.let_go().await;
    }

    /// Like `look`, with or without a connection.
    async fn look_at_rest(&self) -> Snapshot {
        let page = Box::new(TestPage::new());
        self.handle.open(98, page).await.unwrap()
    }

    /// The end after the one the new owner logged.
    async fn goal_ends_after_restart(&self) -> Ended {
        let ended = |event: &SessionEvent| match event {
            SessionEvent::SessionPatched { patch } => {
                let goal = patch.goal.clone()??;
                let is_new = goal.state != GoalState::Active && goal.why != Some(GoalWhy::Restart);
                is_new.then_some((goal.state, goal.why))
            }
            _ => None,
        };
        self.page.see("the goal's end", 1, ended).await
    }
}

#[tokio::test]
async fn a_goal_starts_one_turn_and_ends_with_it() {
    let rig = Rig::new(EDIT).await;
    let told = rig.goal_is(GOAL, "active").await.unwrap();
    assert_eq!(told.now, ["goal"]);
    assert_eq!(rig.asks(1).await, FIRST);
    let goal = rig.goal();
    assert_eq!((goal.from, goal.max_turns), (0, 10));
    rig.answers("Done.\n\nGOAL MET").await;
    assert_eq!(rig.goal_ends().await, (GoalState::Met, None));
    let phases = [
        Phase::Starting,
        Phase::Running,
        Phase::Committing,
        Phase::Idle,
    ];
    assert_eq!(rig.page.phases(), phases);
    assert_eq!(rig.script.names(), ["open", "startTurn"]);
    let logged = rig.logged();
    assert_eq!(logged.turns.len(), 1);
    assert_eq!(logged.turns[0].trigger, Trigger::User);
    assert_eq!(logged.record.goal.unwrap().turns, Some(1));
    rig.let_go_after_idle().await;
}

/// A log is read by its commits: none is called by words that GitDesktop wrote.
#[test]
fn a_commit_is_called_by_what_the_turn_is_for() {
    let turn = |id: &str, trigger: Trigger, text: &str, more: Value| -> Turn {
        let mut turn = json!({
            "id": id, "index": 0, "trigger": trigger, "agent": "claude", "model": "",
            "effort": "", "access": "edit", "permission": "editFreely", "items": [],
            "prompt": { "text": text, "attachments": [], "comments": [], "context": [] },
        });
        if more["type"] == "plan" {
            turn["items"] = json!([more]);
        } else if more["type"] == "goal" {
            turn["prompt"]["context"] = json!([more]);
        } else if more == "hidden" {
            turn["hidden"] = json!(true);
        } else if more == "withheld" {
            turn["withheld"] = json!("hook");
        }
        serde_json::from_value(turn).unwrap()
    };
    let plan = |title: &str| {
        json!({ "type": "plan", "id": "p", "title": title, "markdown": "m",
            "state": "ready", "missingPaths": [] })
    };
    let goal = || json!({ "type": "goal", "title": "Goal", "body": "Tests pass\nand lint" });
    let go = "Go ahead with the plan.";
    let (user, cont) = (Trigger::User, Trigger::Continue);
    let first = |title: &str| turn("a", user, "Plan this:\nadd x", plan(title));
    let none = || Value::Null;
    let hidden = || json!("hidden");
    let withheld = || json!("withheld");
    for (turns, subject) in [
        (vec![turn("a", user, "Fix it\nnow", none())], "Fix it"),
        (
            vec![first("feat: add x"), turn("b", user, go, none())],
            "feat: add x",
        ),
        (
            vec![first("Plan"), turn("b", user, go, none())],
            "Plan this:",
        ),
        (vec![first(""), turn("b", user, go, none())], "Plan this:"),
        (
            vec![
                first("feat: add x"),
                turn("b", user, "Only the first step", none()),
            ],
            "Only the first step",
        ),
        (
            vec![turn("a", user, "Hi", none()), turn("b", user, go, none())],
            go,
        ),
        (
            vec![turn("a", Trigger::Goal, "Go on.", goal())],
            "Tests pass",
        ),
        // The user's own message under a goal keeps its words.
        (
            vec![turn("a", user, "And the docs", goal())],
            "And the docs",
        ),
        (
            vec![
                turn("a", user, "Fix it", none()),
                turn("b", cont, "It was cut off.", none()),
            ],
            "Fix it",
        ),
        (
            vec![
                first("feat: add x"),
                turn("b", user, go, none()),
                turn("c", cont, "It was cut off.", none()),
            ],
            "feat: add x",
        ),
        (
            vec![
                turn("a", Trigger::Goal, "Go on.", goal()),
                turn("b", cont, "It was cut off.", goal()),
                turn("c", user, "Never ran", hidden()),
                turn("d", cont, "It was cut off.", goal()),
            ],
            "Tests pass",
        ),
        (
            vec![turn("a", cont, "It was cut off.", none())],
            "It was cut off.",
        ),
        // An agent reads these in git's log, so none has the words that were held back.
        (vec![turn("a", user, "Fix it", withheld())], "Agent turn"),
        (
            vec![
                turn("a", user, "Fix it", withheld()),
                turn("b", cont, "It was cut off.", none()),
            ],
            "Agent turn",
        ),
    ] {
        let last = turns.last().unwrap().id.clone();
        assert_eq!(super::super::goal::subject_of(&turns, &last), subject);
        // And known again by it. A description is somebody's, and so are other words.
        let named = |message: &str| is_named_by_us(&turns, false, message);
        assert!(named(subject), "{subject}");
        for other in [format!("{subject}\n\nWhy"), format!("{subject} now")] {
            assert!(!named(&other), "{other}");
        }
    }
    // Going back behind a plan hides it, and its commit can stay.
    let gone = |mut turn: Turn| {
        turn.hidden = true;
        turn
    };
    let plan_and_go = || {
        vec![
            gone(first("feat: add x")),
            gone(turn("b", user, go, none())),
        ]
    };
    let older = turn("o", user, "Plan y", plan("feat: add y"));
    for turns in [plan_and_go(), [vec![older], plan_and_go()].concat()] {
        assert!(is_named_by_us(&turns, false, "feat: add x"));
        assert!(!is_named_by_us(&turns, false, "feat: add z"));
    }
    assert!(!is_named_by_us(&[first("Plan")], false, "Plan"));
    let turns = [turn(
        "a",
        user,
        &format!("{}!", "\u{1f980}".repeat(80)),
        none(),
    )];
    let [now, released] = [72, 36].map(|count| "\u{1f980}".repeat(count));
    for (message, is_ours) in [(&now, [true, true]), (&released, [false, true])] {
        let named = [false, true].map(|is_imported| is_named_by_us(&turns, is_imported, message));
        assert_eq!(named, is_ours, "{message}");
    }
    // What the release called the one commit of a session without words.
    assert!(is_named_by_us(&turns, true, "Agent session"));
    assert!(!is_named_by_us(&[], true, "Some session"));
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let page = root.join("src/features/agent/composer/use-send.ts");
    let page = std::fs::read_to_string(page).unwrap();
    assert!(
        page.contains(&format!("const GO_AHEAD = {go:?};")),
        "the page's words"
    );
}

#[tokio::test]
async fn ten_turns_and_no_eleventh() {
    let rig = Rig::at_the_goal().await;
    for turn in 1..=10 {
        let text = rig.asks(turn).await;
        let is_first = text == FIRST;
        assert_eq!(is_first, turn == 1, "{text}");
        assert!(is_first || text.contains(GO_ON), "{text}");
        assert_eq!(rig.how(), (GoalState::Active, None));
        rig.answers(NOT_MET).await;
    }
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Turns));
    let logged = rig.logged();
    assert_eq!((rig.begun(), logged.turns.len()), (10, 10));
    assert!(logged.turns[1..]
        .iter()
        .all(|turn| turn.trigger == Trigger::Goal));
    let places = rig.host.world(|world| world.checkpointed.clone());
    assert!(places.iter().all(|place| place.subject == GOAL));
    let goal = logged.record.goal.unwrap();
    assert_eq!(
        (goal.said.as_deref(), goal.turns),
        (Some("two left"), Some(10))
    );

    // The list hears "idle" once, when all of it is over.
    let standings = rig.host.world(|world| world.standings.clone());
    let rows = standings.iter().map(|one| &one.summary);
    let of_goal = |row: &&crate::live::contract::SessionSummary| {
        let goal = row.goal.as_ref();
        goal.is_some_and(|goal| goal.state == GoalState::Active && goal.turn > 0)
    };
    let busy: Vec<_> = rows.filter(of_goal).collect();
    assert!(busy.len() > 20, "{}", busy.len());
    assert!(busy.iter().all(|row| row.phase != Phase::Idle));
    assert_eq!(busy.last().unwrap().goal.as_ref().unwrap().turn, 10);
}

#[tokio::test]
async fn an_answer_without_the_line_is_asked_for_it_once() {
    let rig = Rig::at_the_goal().await;
    rig.answers("I did a part.").await;
    assert!(rig.asks(2).await.contains("didn't end with the line"));
    rig.answers("And another one.").await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Unclear));
    assert_eq!(rig.begun(), 2);
}

#[tokio::test]
async fn nothing_starts_beside_an_approval() {
    for allows in [true, false] {
        let rig = Rig::at_the_goal().await;
        rig.emit(approval("r1", None)).await;
        rig.page.phase(Phase::Waiting).await;
        rig.look().await;
        assert_eq!((rig.begun(), rig.settings_read()), (1, 1));
        let id = format!("{}/r1", rig.logged().turns[0].id);
        let reply = match allows {
            true => Reply::Approve {
                option_id: "yes".into(),
            },
            false => Reply::Decline { feedback: None },
        };
        rig.handle.reply(id, reply).await.unwrap();
        if allows {
            rig.answers(NOT_MET).await;
            assert!(rig.asks(2).await.contains(GO_ON));
            continue;
        }
        rig.emit(turn_done(Outcome::Done)).await;
        assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Declined));
        assert_eq!(rig.begun(), 1);
    }
}

/// The agent went on without the answer. Its next turn isn't the goal's to start.
#[tokio::test]
async fn a_question_that_outlives_its_turn_holds_the_goal() {
    let rig = Rig::at_the_goal().await;
    rig.emit(question("q1")).await;
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    rig.look().await;
    assert_eq!((rig.begun(), rig.how()), (1, (GoalState::Active, None)));
    // Also when the connection closes and the lock is free meanwhile.
    rig.let_go_after_idle().await;
    let id = format!("{}/q1", rig.logged().turns[0].id);
    rig.handle.reply(id, Reply::Skip).await.unwrap();
    assert!(rig.asks(2).await.contains(GO_ON));
}

#[tokio::test]
async fn the_users_messages_go_first() {
    let rig = Rig::at_the_goal().await;
    rig.later("mine").await;
    rig.answers(NOT_MET).await;
    assert_eq!(rig.asks(2).await, "<All tests pass> mine");
    rig.answers(NOT_MET).await;
    assert!(rig.asks(3).await.contains(GO_ON));
    // It counts, and its answer can close the goal.
    rig.later("this too").await;
    rig.answers(NOT_MET).await;
    rig.asks(4).await;
    rig.answers("GOAL MET").await;
    assert_eq!(rig.goal_ends().await, (GoalState::Met, None));
    assert_eq!(rig.goal().turns, Some(4));
}

#[tokio::test]
async fn a_goal_goes_past_a_paused_queue() {
    let rig = Rig::new(EDIT).await;
    rig.each_turn_commits();
    rig.started("one").await;
    rig.later("two").await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.asks(2).await;
    rig.answers(NOT_MET).await;
    rig.asks(3).await;
    let logged = rig.logged();
    assert_eq!(
        (logged.queue.len(), logged.paused),
        (1, Some(Paused::Stopped))
    );
    rig.answers("GOAL MET").await;
    assert_eq!(rig.goal_ends().await, (GoalState::Met, None));
    assert_eq!((rig.begun(), rig.logged().queue.len()), (3, 1));
}

/// Its turn would be the last one then, and nobody would hear how the goal ended.
#[tokio::test]
async fn a_queued_message_doesnt_hide_how_the_goal_ended() {
    for (line, how) in [
        ("GOAL MET", (GoalState::Met, None)),
        ("GOAL BLOCKED: a key", stopped(GoalWhy::Blocked)),
    ] {
        let rig = Rig::at_the_goal().await;
        rig.later("mine").await;
        rig.answers(line).await;
        // Written before the end, so it is no answer to it.
        assert_eq!(rig.asks(2).await, "mine");
        assert_eq!(rig.how(), how);
        rig.answers("Yes.").await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!((rig.begun(), rig.how()), (2, how));
        assert_eq!(
            rig.goal().turns,
            Some(1),
            "the message isn't one of its turns"
        );
        // A turn came in between, so what the user writes now is no answer either.
        rig.send("It is 7").await;
        assert_eq!(rig.asks(3).await, "It is 7");
        assert_eq!(rig.logged().record.goal, None);
        rig.answers(NOT_MET).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.begun(), 3);
    }
}

/// The CLI never read it, and gives it back only some time after the end.
#[tokio::test]
async fn a_message_sent_into_the_goals_last_turn_doesnt_answer_its_end() {
    for (line, how) in [
        ("GOAL MET", (GoalState::Met, None)),
        ("GOAL BLOCKED: a key", stopped(GoalWhy::Blocked)),
    ] {
        let rig = Rig::at_the_goal().await;
        assert_eq!(rig.send("quick").await, Sent::Steered);
        let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
            unreachable!()
        };
        rig.emit(text("m", line, true)).await;
        let mut done = turn_done(Outcome::Done);
        if let DriverEvent::TurnDone { held_steers, .. } = &mut done {
            held_steers.push(item_id);
        }
        rig.emit(done).await;
        rig.page.checkpointed(1).await;
        rig.host.fire(Timer::HeldSteer).await;
        assert_eq!(rig.asks(2).await, "quick");
        assert_eq!(rig.how(), how);
    }
}

/// The user gave that goal up, so nothing starts by itself.
#[tokio::test]
async fn going_back_past_a_blocked_goal_leaves_it() {
    let rig = Rig::after_a_turn().await;
    rig.each_turn_commits();
    let first = rig.logged().turns[0].id.clone();
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.asks(2).await;
    rig.answers("GOAL BLOCKED: a key").await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Blocked));
    rig.handle.rewind(Some(first), false).await.unwrap();
    rig.send("Something else").await;
    let text = rig.asks(3).await;
    assert!(
        text.ends_with("Something else") && !text.contains('<'),
        "{text}"
    );
    assert_eq!(rig.logged().record.goal, None);
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.begun(), 3);
}

#[tokio::test]
async fn an_answer_takes_a_blocked_goal_up_again() {
    // Sent once the session is idle, or while the last turn's work is still being saved.
    for early in [false, true] {
        let rig = Rig::at_the_goal().await;
        let gate = early.then(|| rig.gate_checkpoints());
        rig.answers("GOAL BLOCKED: a key").await;
        match gate {
            Some(gate) => {
                rig.checkpoints_begun(1).await;
                assert_eq!(rig.send("It is 7").await, Sent::Queued);
                gate.add_permits(9);
            }
            None => {
                assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Blocked));
                assert_eq!(rig.goal().said.as_deref(), Some("a key"));
                rig.send("It is 7").await;
            }
        }
        assert_eq!(rig.asks(2).await, "<All tests pass> It is 7");
        let goal = rig.goal();
        assert_eq!((goal.state, goal.why), (GoalState::Active, None));
        assert_eq!((goal.from, goal.turns), (1, None), "with new counts");
        rig.answers(NOT_MET).await;
        assert!(rig.asks(3).await.contains(GO_ON));
    }
}

#[tokio::test]
async fn a_message_after_any_other_end_leaves_the_goal() {
    let rig = Rig::at_the_goal().await;
    rig.answers("GOAL MET").await;
    rig.goal_ends().await;
    rig.send("thanks").await;
    assert_eq!(rig.asks(2).await, "thanks");
    assert_eq!(rig.logged().record.goal, None);
    rig.answers("GOAL NOT MET").await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.begun(), 2);
}

// ------------------------------------------------------------- the CLI's own turn

/// The CLI starts a turn of its own while the goal's is on its way to it. The goal's is never
/// queued: it comes again, or not at all once the goal is over.
#[tokio::test]
async fn a_goals_turn_goes_with_its_goal_when_the_cli_was_first() {
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Driver {
        /// It refuses the message, since its own turn runs.
        Refuses,
        /// It takes it, for after its own turn.
        TakesDuring,
        /// It takes it once its own turn is over.
        TakesAfter,
    }
    use Driver::*;
    for later in [false, true] {
        for stops in [false, true] {
            for driver in [Refuses, TakesDuring, TakesAfter] {
                let case = format!("later {later}, stops {stops}, {driver:?}");
                let rig = Rig::after_a_turn().await;
                rig.each_turn_commits();
                let mut before = 1;
                if later {
                    rig.goal_is(GOAL, "active").await.unwrap();
                    rig.asks(2).await;
                    before = 2;
                }
                rig.script.hold("startTurn");
                match later {
                    true => rig.answers(NOT_MET).await,
                    false => _ = rig.goal_is(GOAL, "active").await.unwrap(),
                }
                let text = rig.asks(before + 1).await;
                rig.emit(cli_turn(Some("woke"))).await;
                rig.look().await;
                assert!(rig.logged().queue.is_empty(), "{case}");
                if stops {
                    rig.stop_goal().await;
                }
                match driver {
                    Refuses => {
                        rig.script.fail("startTurn", "a turn is running");
                        rig.script.release("startTurn");
                    }
                    TakesDuring => {
                        rig.script.release("startTurn");
                        rig.look().await;
                    }
                    TakesAfter => {}
                }
                rig.emit(text_of("cli")).await;
                rig.emit(turn_done(Outcome::Done)).await;
                match driver {
                    Refuses => {
                        rig.look().await;
                        rig.script.mend("startTurn");
                    }
                    TakesDuring => {}
                    TakesAfter => {
                        rig.look().await;
                        rig.script.release("startTurn");
                    }
                }
                if stops {
                    rig.page.phase(Phase::Idle).await;
                    rig.look_at_rest().await;
                    let logged = rig.logged();
                    assert!(logged.queue.is_empty(), "{case}");
                    assert_eq!(rig.begun(), before + 1, "{case}");
                    assert_eq!(rig.how(), stopped(GoalWhy::User), "{case}");
                    assert_eq!(rig.messages().last().unwrap(), "woke", "{case}");
                    continue;
                }
                if driver == Refuses {
                    // The hold is still there for the turn that comes again.
                    let again = rig.asks(before + 2).await;
                    assert_eq!(again, text, "{case}");
                    rig.script.release("startTurn");
                }
                rig.look().await;
                rig.answers("GOAL MET").await;
                assert_eq!(rig.goal_ends().await, (GoalState::Met, None), "{case}");
                let shown = rig.messages();
                assert_eq!(shown[before], "woke", "{case}");
                assert_eq!(shown.len(), before + 2, "it comes again once: {case}");
                let starts = before + 1 + usize::from(driver == Refuses);
                assert_eq!(rig.begun(), starts, "{case}");
            }
        }
    }
}

/// The goal's turn is with the driver already, and nobody has looked at the CLI's own yet.
#[tokio::test]
async fn how_the_clis_own_turn_ended_comes_before_the_goals_next() {
    let says = |line: &str| vec![text("cli", line, true), turn_done(Outcome::Done)];
    let mut dear = turn_done(Outcome::Done);
    if let DriverEvent::TurnDone { cost_usd, .. } = &mut dear {
        *cost_usd = Some(10.0);
    }
    let limit = DriverEvent::Note {
        code: "limit".into(),
        text: "Your limit is reached.".into(),
    };
    let ends = [
        (
            stopped(GoalWhy::Declined),
            vec![turn_done(Outcome::Declined)],
        ),
        (stopped(GoalWhy::Failed), vec![turn_done(Outcome::Failed)]),
        (
            stopped(GoalWhy::Failed),
            vec![turn_done(Outcome::Interrupted)],
        ),
        (
            stopped(GoalWhy::Limit),
            vec![limit, turn_done(Outcome::Failed)],
        ),
        (stopped(GoalWhy::Cost), vec![dear]),
        ((GoalState::Met, None), says("GOAL MET")),
        (stopped(GoalWhy::Blocked), says("GOAL BLOCKED: a key")),
        // The tenth turn that counts.
        (stopped(GoalWhy::Turns), says("The build is through.")),
    ];
    for (how, events) in ends {
        // The driver takes the goal's turn during the CLI's own, or once that is over.
        for during in [true, false] {
            let case = format!("{how:?}, during {during}");
            let rig = Rig::at_the_goal().await;
            let before = match how.1 {
                Some(GoalWhy::Turns) => 9,
                _ => 1,
            };
            for turn in 2..=before {
                rig.answers(NOT_MET).await;
                rig.asks(turn).await;
            }
            rig.script.hold("startTurn");
            rig.answers(NOT_MET).await;
            rig.asks(before + 1).await;
            rig.emit(cli_turn(Some("woke"))).await;
            rig.look().await;
            if during {
                rig.script.release("startTurn");
                rig.look().await;
            }
            for event in &events {
                rig.emit(event.clone()).await;
            }
            if !during {
                rig.look().await;
                rig.script.release("startTurn");
            }
            assert_eq!(rig.goal_ends().await, how, "{case}");
            assert_eq!(rig.begun(), before + 1, "{case}");
            assert_eq!(rig.messages().last().unwrap(), "woke", "{case}");
            let turns = rig.goal().turns;
            assert_eq!(turns, u32::try_from(before + 1).ok(), "{case}");
        }
    }
}

/// The CLI's own turn starts while the work of the one the user said no in is being saved.
#[tokio::test]
async fn a_no_ends_the_goal_whatever_the_cli_starts_after_it() {
    let rig = Rig::at_the_goal().await;
    let gate = rig.gate_checkpoints();
    rig.emit(approval("r1", None)).await;
    rig.page.phase(Phase::Waiting).await;
    let id = format!("{}/r1", rig.logged().turns[0].id);
    let no = Reply::Decline { feedback: None };
    rig.handle.reply(id, no).await.unwrap();
    rig.emit(turn_done(Outcome::Done)).await;
    rig.checkpoints_begun(1).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.answers(NOT_MET).await;
    // Both turns are over before the first one's work is saved.
    rig.look().await;
    gate.add_permits(9);
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Declined));
    assert_eq!(rig.begun(), 1);
}

/// Only what the goal asks for goes with it: the user wrote this one.
#[tokio::test]
async fn a_no_in_the_clis_own_turn_leaves_the_users_message() {
    let rig = Rig::at_the_goal().await;
    rig.later("mine").await;
    rig.script.hold("startTurn");
    rig.answers(NOT_MET).await;
    rig.asks(2).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    rig.script.release("startTurn");
    rig.look().await;
    rig.emit(turn_done(Outcome::Declined)).await;
    rig.answers(NOT_MET).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Declined));
    assert_eq!(rig.messages()[1..], ["woke", "mine"]);
    assert_eq!(rig.script.names(), ["open", "startTurn", "startTurn"]);
}

/// It ran, so what it did is shown and saved like any other turn's.
#[tokio::test]
async fn a_goals_turn_that_has_begun_stays_after_stop_goal() {
    let rig = Rig::at_the_goal().await;
    rig.script.hold("startTurn");
    rig.answers(NOT_MET).await;
    rig.asks(2).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    rig.stop_goal().await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.look().await;
    // Its first words are here before its call has returned.
    rig.emit(text("ours", "Two are left.", true)).await;
    rig.script.release("startTurn");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(4).await;
    rig.page.phase(Phase::Idle).await;
    let last = rig.logged().turns.pop().unwrap();
    assert!(last.prompt.text.starts_with(GO_ON) && !last.hidden);
    assert_eq!((last.outcome, last.items.len()), (Some(Outcome::Done), 1));
    assert_eq!(rig.how(), stopped(GoalWhy::User));
    assert_eq!(rig.script.names(), ["open", "startTurn", "startTurn"]);
}

fn text_of(id: &str) -> DriverEvent {
    text(id, id, true)
}

/// The same before its driver was asked at all.
#[tokio::test]
async fn a_goals_turn_that_is_being_prepared_comes_again_too() {
    let rig = Rig::after_a_turn().await;
    rig.each_turn_commits();
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.page.phase(Phase::Starting).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    assert!(rig.logged().queue.is_empty());
    gate.add_permits(9);
    rig.emit(turn_done(Outcome::Done)).await;
    // The CLI's own turn told nobody of the goal.
    assert_eq!(rig.asks(2).await, FIRST);
    assert_eq!(rig.messages(), ["one", "woke", GOAL]);
}

// ------------------------------------------------------------- the user ends it

#[tokio::test]
async fn stop_goal_drops_a_turn_its_agent_hasnt_got() {
    for again in [false, true] {
        let rig = Rig::new(EDIT).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host
            .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
        rig.goal_is(GOAL, "active").await.unwrap();
        rig.page.phase(Phase::Starting).await;
        rig.stop_goal().await;
        assert_eq!(rig.how(), stopped(GoalWhy::User));
        if again {
            rig.goal_is("Another one", "active").await.unwrap();
        }
        gate.add_permits(9);
        if again {
            assert_eq!(rig.asks(1).await, "<Another one> Another one");
            assert_eq!(rig.messages(), ["Another one"]);
            continue;
        }
        rig.page.phase(Phase::Idle).await;
        let logged = rig.logged();
        assert!(logged.queue.is_empty() && rig.messages().is_empty());
        assert_eq!(rig.begun(), 0);
    }
}

#[tokio::test]
async fn stop_goal_lets_the_agent_finish_its_turn() {
    let rig = Rig::at_the_goal().await;
    rig.stop_goal().await;
    rig.look().await;
    assert_eq!(rig.page.phases().last(), Some(&Phase::Running));
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.logged().turns[0].outcome, Some(Outcome::Done));
    assert_eq!((rig.begun(), rig.how()), (1, stopped(GoalWhy::User)));
}

#[tokio::test]
async fn a_stop_ends_the_goal_at_any_moment() {
    // During a turn.
    let rig = Rig::at_the_goal().await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::User));
    assert_eq!(rig.begun(), 1);

    // While its work is being saved.
    let rig = Rig::at_the_goal().await;
    let gate = rig.gate_checkpoints();
    rig.answers(NOT_MET).await;
    rig.checkpoints_begun(1).await;
    rig.handle.stop().await.unwrap();
    gate.add_permits(9);
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::User));
    assert_eq!(rig.begun(), 1);

    // Between two turns.
    let rig = Rig::between_turns().await;
    assert_eq!(rig.page.phases().last(), Some(&Phase::Committing));
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::User));
    rig.lend_folder(false);
    rig.look().await;
    assert_eq!((rig.begun(), rig.messages().len()), (1, 1));

    // While the settings are read for the next one.
    let rig = Rig::at_the_goal().await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.settings_gate = Some(Arc::clone(&gate)));
    rig.answers(NOT_MET).await;
    let read = || (rig.settings_read() == 2).then_some(());
    until(&rig.host.changed, "the look at the settings", read).await;
    let handle = rig.handle.clone();
    let stopping = tokio::spawn(async move { handle.stop().await });
    // It is with the actor before that gets its answer.
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    gate.add_permits(9);
    stopping.await.unwrap().unwrap();
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::User));
    assert_eq!(rig.begun(), 1);
}

#[tokio::test]
async fn going_back_and_leaving_edit_end_the_goal() {
    let rig = Rig::between_turns().await;
    rig.lend_folder(false);
    rig.asks(2).await;
    rig.configure(json!({ "access": "plan" })).await.unwrap();
    assert_eq!(rig.how(), stopped(GoalWhy::User));
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.begun(), 2);

    let rig = Rig::at_the_goal().await;
    rig.emit(question("q1")).await;
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    rig.handle.rewind(None, false).await.unwrap();
    assert_eq!(rig.how(), stopped(GoalWhy::User));
    rig.page.phase(Phase::Idle).await;
    assert!(rig.messages().is_empty());
    assert_eq!(rig.begun(), 1);
}

// ------------------------------------------------------------- what else ends it

#[tokio::test]
async fn a_turn_that_fails_ends_the_goal() {
    let rig = Rig::at_the_goal().await;
    rig.emit(turn_done(Outcome::Failed)).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Failed));
    assert_eq!(rig.begun(), 1);

    let rig = Rig::at_the_goal().await;
    let (code, text) = ("limit".into(), "Your limit is reached.".into());
    rig.emit(DriverEvent::Note { code, text }).await;
    rig.emit(turn_done(Outcome::Failed)).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Limit));

    // Its agent gave it up, and GitDesktop was there all the time.
    let rig = Rig::at_the_goal().await;
    rig.emit(turn_done(Outcome::Interrupted)).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Failed));

    // Its process went away.
    let rig = Rig::at_the_goal().await;
    rig.emit(exited("out of memory")).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Failed));
    assert_eq!(rig.begun(), 1);

    // It never reached its agent.
    let rig = Rig::new(EDIT).await;
    rig.host
        .world(|world| world.mcp_error = Some("no such server".into()));
    rig.goal_is(GOAL, "active").await.unwrap();
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Failed));
    assert_eq!(rig.logged().turns.len(), 1);
    assert!(rig.script.names().is_empty());
}

/// Its message holds the goal's own words.
#[tokio::test]
async fn a_blocked_goal_ends_and_isnt_told_again() {
    let rig = Rig::at_the_goal().await;
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Failed));
    rig.host.world(|world| world.real_history = true);
    rig.started("two").await;
    let text = rig.asks(2).await;
    assert!(
        text.ends_with(&format!("### Turn 1\n{HELD_BACK}")),
        "{text}"
    );
    assert!(!text.contains(GOAL), "{text}");
}

/// The request keeps the goal from its next step, not the user from their next message.
#[tokio::test]
async fn a_blocked_goal_isnt_told_while_a_subagent_asks() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("one").await;
    rig.has_a_memory().await;
    let kid = json!({ "type": "subagent", "id": "kid", "name": "kid", "status": "running" });
    let item = serde_json::from_value(kid).unwrap();
    rig.emit(DriverEvent::Item { item }).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.asked(2).await;
    rig.emit(approval("r", Some("kid"))).await;
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    let asks = rig.look().await.requests;
    let asks: Vec<_> = asks.iter().filter_map(|request| request.id()).collect();
    assert_eq!(asks, [format!("{first}/r")]);

    rig.host.world(|world| world.real_history = true);
    rig.started("two").await;
    let text = rig.asks(3).await;
    assert!(!text.contains(GOAL), "{text}");
    assert!(
        text.ends_with(&format!("### Turn 2\n{HELD_BACK}")),
        "{text}"
    );
    let logged = rig.logged();
    let mut context = logged.turns[2].prompt.context.iter();
    assert!(!context.any(|block| matches!(block, ContextBlock::Goal { .. })));
    assert_eq!(logged.record.goal, None, "the message left it");
}

#[tokio::test]
async fn a_blocked_message_from_before_the_goal_leaves_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.has_a_memory().await;
    rig.goal_is(GOAL, "active").await.unwrap();
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    rig.page.ended(1).await;
    assert!(rig.asks(2).await.ends_with(FIRST));
    assert_eq!(rig.how(), (GoalState::Active, None));
}

#[tokio::test]
async fn a_refused_commit_ends_the_goal() {
    let rig = Rig::at_the_goal().await;
    let refused = none(NoCheckpoint::Refused, Some("the hook said no"));
    rig.host
        .world(|world| world.checkpoints = [refused.into()].into());
    rig.answers("GOAL MET").await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::NotCommitted));
    assert_eq!(rig.begun(), 1);
}

#[tokio::test]
async fn hidden_ai_starts_nothing_more() {
    let rig = Rig::at_the_goal().await;
    rig.host.world(|world| world.hides_ai = true);
    rig.look().await;
    assert_eq!(
        rig.page.phases().last(),
        Some(&Phase::Running),
        "it goes on"
    );
    rig.answers(NOT_MET).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Hidden));
    assert_eq!(rig.begun(), 1);
    // How it ended is said all the same.
    let rig = Rig::at_the_goal().await;
    rig.host.world(|world| world.hides_ai = true);
    rig.answers("GOAL MET").await;
    assert_eq!(rig.goal_ends().await, (GoalState::Met, None));
}

#[tokio::test]
async fn a_folder_that_is_put_away_holds_the_goal() {
    let rig = Rig::between_turns().await;
    for _ in 0..5 {
        rig.look().await;
    }
    assert_eq!((rig.begun(), rig.settings_read()), (1, 1));
    assert_eq!(rig.how(), (GoalState::Active, None));
    // It isn't done with its connection, nor with this actor.
    assert!(!rig.host.is_armed(Timer::IdleClose));
    rig.lend_folder(false);
    assert!(rig.asks(2).await.contains(GO_ON));

    // It is put away only while the settings are read for the next turn.
    let rig = Rig::at_the_goal().await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.settings_gate = Some(Arc::clone(&gate)));
    rig.answers(NOT_MET).await;
    let read = || (rig.settings_read() == 2).then_some(());
    until(&rig.host.changed, "the look at the settings", read).await;
    rig.lend_folder(true);
    gate.add_permits(9);
    rig.look().await;
    assert_eq!((rig.begun(), rig.how()), (1, (GoalState::Active, None)));
    rig.lend_folder(false);
    assert!(rig.asks(2).await.contains(GO_ON));

    // It is gone, or the session was kept.
    for kept in [false, true] {
        let rig = Rig::between_turns().await;
        match kept {
            true => {
                let patch = SessionPatch {
                    kept: Some(true),
                    ..SessionPatch::default()
                };
                rig.handle.patch(patch).await.unwrap();
            }
            false => std::fs::remove_dir(&rig.logged().record.workspace.path).unwrap(),
        }
        rig.lend_folder(false);
        assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Folder), "{kept}");
        assert_eq!(rig.begun(), 1);
    }
}

#[tokio::test]
async fn a_goal_that_cant_be_set_changes_nothing() {
    let rig = Rig::new(PLAN).await;
    let refused = rig.goal_is(GOAL, "active").await;
    assert!(matches!(refused, Err(AppError::InvalidArgument(_))));
    let rig = Rig::new(EDIT).await;
    for text in [" ", &"x".repeat(4_001)] {
        assert!(rig.goal_is(text, "active").await.is_err());
    }
    assert!(rig.goal_is(GOAL, "met").await.is_err());
    std::fs::remove_dir(&rig.logged().record.workspace.path).unwrap();
    assert!(rig.goal_is(GOAL, "active").await.is_err(), "said at once");
    let logged = rig.logged();
    assert_eq!((logged.record.goal, logged.turns.len()), (None, 0));
}

#[tokio::test]
async fn a_goal_waits_for_the_turn_that_runs() {
    let rig = Rig::new(EDIT).await;
    rig.each_turn_commits();
    rig.started("one").await;
    rig.has_a_memory().await;
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.look().await;
    assert_eq!((rig.begun(), rig.goal().from), (1, 1));
    // What that turn says isn't about the goal.
    rig.answers("GOAL MET").await;
    assert_eq!(rig.asks(2).await, FIRST);
}

/// The turn before it waited for the user for longer than a goal may take.
#[tokio::test]
async fn a_goal_whose_time_is_up_before_its_first_turn_starts_none() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.host.world(|world| world.now += 2 * 60 * 60 * 1000);
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Time));
    assert_eq!((rig.begun(), rig.goal().turns), (1, Some(0)));
}

/// The computer slept while the settings were read for the next turn.
#[tokio::test]
async fn a_goal_whose_time_runs_out_before_its_turn_begins_starts_none() {
    let rig = Rig::at_the_goal().await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.settings_gate = Some(Arc::clone(&gate)));
    rig.answers(NOT_MET).await;
    let read = || (rig.settings_read() == 2).then_some(());
    until(&rig.host.changed, "the look at the settings", read).await;
    rig.host.world(|world| world.now += 2 * 60 * 60 * 1000);
    gate.add_permits(9);
    assert_eq!(rig.goal_ends().await, stopped(GoalWhy::Time));
    assert_eq!(rig.begun(), 1);
}

// ------------------------------------------------------------- without a connection

/// An agent that has no connection between two turns would lose the session there.
#[tokio::test]
async fn the_session_stays_its_own_between_two_turns() {
    let rig = Rig::between_turns().await;
    rig.emit(exited("")).await;
    let closed = || {
        let ended = !rig.host.world.lock().unwrap().ended.is_empty();
        ended.then_some(())
    };
    until(&rig.host.changed, "the connection's end", closed).await;
    rig.look_at_rest().await;
    assert!(DriverLock::probe(&rig.root.path().join("s1")).await);
    rig.lend_folder(false);
    assert!(rig.asks(2).await.contains(GO_ON));
    assert_eq!(rig.how(), (GoalState::Active, None));
}

#[tokio::test]
async fn a_new_owner_starts_nothing_and_continue_goes_on() {
    let rig = Rig::between_turns().await;
    rig.lend_folder(false);
    rig.asks(2).await;
    rig.handle.shutdown().await;
    let set = rig.goal();
    assert_eq!(set.state, GoalState::Active, "nobody was there to end it");
    let last = rig.host.world(|world| world.standings.last().cloned());
    let row = last.unwrap().summary.goal.unwrap();
    assert_eq!((row.state, row.why), stopped(GoalWhy::Restart));
    assert_eq!(row.turn, 2);

    let rig = Rig::over(rig.root, rig.script).await;
    let shown = rig.look_at_rest().await.record.goal.unwrap();
    assert_eq!((shown.state, shown.why), stopped(GoalWhy::Restart));
    rig.configure(json!({ "model": "other" })).await.unwrap();
    assert_eq!(rig.how(), stopped(GoalWhy::Restart), "its owner logs it");
    rig.look_at_rest().await;
    assert_eq!((rig.begun(), rig.settings_read()), (2, 0));

    rig.each_turn_commits();
    rig.host.world(|world| world.now += 1_000);
    rig.handle.go_on().await.unwrap();
    assert!(rig.asks(3).await.ends_with("Go on."));
    let goal = rig.goal();
    assert_eq!(
        (goal.state, goal.from, goal.turns),
        (GoalState::Active, 0, None)
    );
    assert!(
        goal.since > set.since + 500,
        "the time it lay still isn't its own"
    );
    for turn in 3..=10 {
        rig.asks(turn).await;
        rig.answers(NOT_MET).await;
    }
    assert_eq!(rig.goal_ends_after_restart().await, stopped(GoalWhy::Turns));
    assert_eq!(rig.begun(), 10, "the turns before count on");
}

/// Nothing was cut off then, so nothing can be continued.
#[tokio::test]
async fn an_app_that_closed_between_two_turns_leaves_the_goal_stopped() {
    let rig = Rig::between_turns().await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    let shown = rig.look_at_rest().await.record.goal.unwrap();
    assert_eq!((shown.state, shown.why), stopped(GoalWhy::Restart));
    assert_eq!(rig.how(), (GoalState::Active, None), "nobody drives it yet");
    assert!(rig.handle.go_on().await.is_err());
    assert_eq!(rig.how(), stopped(GoalWhy::Restart));
    assert_eq!((rig.begun(), rig.settings_read()), (1, 0));
    // The user can set it again, with new counts.
    rig.goal_is(GOAL, "active").await.unwrap();
    rig.asks(2).await;
    assert_eq!(rig.goal().from, 1);
}

/// The user went on with the queue and not with the goal.
#[tokio::test]
async fn a_goal_that_a_restart_ended_stays_so_once_something_else_ran() {
    let rig = Rig::at_the_goal().await;
    rig.later("mine").await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.handle.queue(QueueOp::Resume).await.unwrap();
    assert!(rig.asks(2).await.ends_with("mine"));
    // It was written before that end, so it leaves it as it is.
    assert_eq!(rig.how(), stopped(GoalWhy::Restart));
    rig.handle.shutdown().await;

    let rig = Rig::over(rig.root, rig.script).await;
    rig.each_turn_commits();
    rig.handle.go_on().await.unwrap();
    assert!(rig.asks(3).await.ends_with("Go on."));
    assert_eq!(rig.how(), stopped(GoalWhy::Restart));
    rig.answers(NOT_MET).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.begun(), 3);
}

/// Only whoever drives the session decides, and the others see that it goes on.
#[tokio::test]
async fn another_window_starts_and_ends_nothing() {
    let rig = Rig::between_turns().await;
    rig.handle.shutdown().await;
    let dir = rig.root.path().join("s1");
    let held = DriverLock::acquire(&dir).await.unwrap().unwrap();
    let rig = Rig::over(rig.root, rig.script).await;
    let shown = rig.look_at_rest().await;
    assert_eq!(shown.phase, Phase::Committing);
    assert_eq!(shown.record.goal.unwrap().state, GoalState::Active);
    rig.handle.stop().await.unwrap();
    for state in ["active", "stopped"] {
        let refused = rig.goal_is(GOAL, state).await;
        assert!(matches!(
            refused,
            Err(AppError::AgentSession {
                code: AgentSessionRefusal::HeldElsewhere,
                ..
            })
        ));
    }
    assert_eq!((rig.begun(), rig.settings_read()), (1, 0));
    assert_eq!(rig.how(), (GoalState::Active, None));
    drop(held);
}

#[tokio::test]
async fn a_stop_after_a_restart_isnt_a_second_end() {
    let rig = Rig::between_turns().await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.how(), (GoalState::Active, None), "nobody drives it");
    rig.stop_goal().await;
    assert_eq!(rig.how(), stopped(GoalWhy::Restart));
}

impl Rig {
    fn choose(&self, choice: WhenFlagged) {
        self.host.world(|world| world.when_flagged = choice);
    }

    /// The choice that came with message `times`, and how often the settings were read for it by
    /// then.
    async fn chosen(&self, times: usize) -> (WhenFlagged, usize) {
        let chosen = match self.script.called("startTurn", times).await {
            Call::StartTurn { when_flagged, .. } => when_flagged,
            other => panic!("{other:?}"),
        };
        (chosen, self.host.world(|world| world.choice_read))
    }
}

/// What starts by itself goes by it as a message of the user's does, and each turn by the
/// newest one.
#[tokio::test]
async fn a_goals_turns_and_a_side_chat_go_by_the_choice_about_flagged_messages() {
    let rig = Rig::new(EDIT).await;
    rig.each_turn_commits();
    rig.choose(WhenFlagged::Ask);
    rig.goal_is(GOAL, "active").await.unwrap();
    assert_eq!(rig.chosen(1).await, (WhenFlagged::Ask, 1));
    rig.has_a_memory().await;
    rig.choose(WhenFlagged::Switch);
    rig.answers(NOT_MET).await;
    assert_eq!(rig.chosen(2).await, (WhenFlagged::Switch, 2));
    rig.answers("GOAL MET").await;
    rig.goal_ends().await;

    let forked = rig.handle.side(None).await.unwrap();
    let chat = super::moves::side_by_side(rig, &forked).await;
    chat.choose(WhenFlagged::Ask);
    chat.started("why?").await;
    assert_eq!(chat.chosen(1).await, (WhenFlagged::Ask, 1));
}

#[tokio::test]
async fn another_agent_isnt_told_the_choice_and_nobody_reads_it() {
    let rig = Rig::after_a_turn().await;
    rig.choose(WhenFlagged::Switch);
    let codex = Script::register("codex-choice");
    rig.switch_to("codex-choice").await;
    assert_eq!(rig.send("two").await, Sent::Started);
    let Call::StartTurn { when_flagged, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    assert_eq!(when_flagged, WhenFlagged::AsInClaude);
    let read = rig.host.world(|world| world.choice_read);
    assert_eq!(read, 1, "for Claude's own turn");
}
