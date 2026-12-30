//! An agent that goes to another model by itself, because its safety check flagged something.

use super::asks::plan_item;
use super::changes::with_draft;
use super::moves::{code_of, input, native, side_by_side};
use super::order::with_a_word_everywhere;
use super::*;
use crate::live::asks_text;
use crate::live::claude::tests::{look_launch, NO_AUTO, UNLISTED, VERSION};
use crate::live::contract::GoalState;

const NONE: &[&str] = &[];
const LEVEL: &[&str] = &["permission"];
const LACKS_AUTO: &str = "it can't run at Auto";

fn switched(model: &str) -> DriverEvent {
    let model = model.to_string();
    DriverEvent::ModelSwitched { model }
}

impl Rig {
    /// The agent works on a first message, with the model "m".
    async fn working() -> Self {
        let rig = Self::new(EDIT).await;
        rig.started("one").await;
        rig.heard().await;
        rig
    }

    async fn switches(&self, model: &str) {
        self.emit(switched(model)).await;
    }

    /// The session's model, and the one its newest turn says it has.
    async fn models(&self) -> (String, String) {
        let now = self.look().await;
        (now.record.model, now.turns.last().unwrap().model.clone())
    }

    fn settings_told(&self) -> Vec<TurnSettings> {
        let calls = self.script.calls().into_iter();
        let told = calls.filter_map(|call| match call {
            Call::Configure { settings } => Some(settings),
            _ => None,
        });
        told.collect()
    }
}

fn pair(session: &str, turn: &str) -> (String, String) {
    (session.to_string(), turn.to_string())
}

#[tokio::test]
async fn the_model_the_agent_went_to_becomes_the_sessions() {
    let rig = Rig::working().await;
    rig.switches("x").await;
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("x", "m"));
    rig.finish(1).await;
    // The CLI goes on with it by itself.
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.models().await, pair("x", "x"));
    rig.finish(2).await;
    rig.started("two").await;
    rig.heard().await;
    assert_eq!(rig.models().await, pair("x", "x"));
    rig.marks(NONE).await;
    assert_eq!(rig.page.count("nextTurnChanged"), 0, "no mark ever came");
    assert_eq!(rig.script.names(), ["open", "startTurn", "startTurn"]);
    // One pick goes back.
    let told = rig.configure(json!({ "model": "m" })).await.unwrap();
    assert_eq!(told.now, ["model"]);
    assert_eq!(rig.configured(1).await.model, "m");
    assert_eq!(rig.models().await, pair("m", "x"));
    rig.marks(NONE).await;
    // The agent can go back there itself, and that is followed the same way.
    rig.switches("x").await;
    rig.switches("m").await;
    assert_eq!(rig.models().await, pair("m", "x"));
    rig.switches("x").await;
    rig.finish(3).await;

    rig.close().await;
    let rig = Rig::over(rig.root, rig.script).await;
    assert_eq!(rig.logged().record.model, "x");
    rig.started("three").await;
    let turns = rig.logged().turns;
    let models: Vec<_> = turns.iter().map(|turn| turn.model.as_str()).collect();
    assert_eq!(models, ["m", "x", "x", "x"]);
}

#[tokio::test]
async fn a_model_picked_meanwhile_stays_the_users() {
    // On its way: the answer says that it came last, or that the switch may have.
    for (applied, marks) in [(Applied::Now, NONE), (Applied::InPart, &["model"])] {
        let rig = Rig::working().await;
        rig.script.set_applied(applied);
        rig.script.hold("configure");
        let pick = rig.change(json!({ "model": "m2" }));
        rig.configured(1).await;
        rig.switches("x").await;
        rig.marks(NONE).await;
        rig.script.release("configure");
        pick.await.unwrap();
        rig.marks(marks).await;
        assert_eq!(rig.models().await, pair("m2", "m"));
    }

    // It waits for the next turn.
    for applied in [Applied::NextTurn, Applied::Reopen] {
        let rig = Rig::working().await;
        rig.script.set_applied(applied);
        rig.configure(json!({ "model": "m2" })).await.unwrap();
        rig.switches("x").await;
        rig.marks(&["model"]).await;
        assert_eq!(rig.models().await, pair("m2", "m"));
    }

    // It is another agent's.
    let rig = Rig::working().await;
    for model in ["c", "m"] {
        let codex = json!({ "agent": "codex", "model": model });
        rig.configure(codex).await.unwrap();
        rig.switches("x").await;
        let record = rig.look().await.record;
        assert_eq!((record.agent, &*record.model), (Agent::Codex, model));
    }
    let back = json!({ "agent": "claude", "model": "m", "effort": "high" });
    rig.configure(back).await.unwrap();
    rig.marks(&["model"]).await;

    // Both are read back.
    for pick in [
        json!({ "model": "m2" }),
        json!({ "agent": "codex", "model": "m2" }),
    ] {
        let rig = Rig::working().await;
        rig.script.set_applied(Applied::NextTurn);
        rig.configure(pick).await.unwrap();
        rig.switches("x").await;
        let before = rig.look().await.record;
        let after = rig.over_again().await.logged().record;
        assert_eq!((&*after.model, after.agent), ("m2", before.agent));
    }
}

/// The driver knows which of the two came last: the model that a change brought, or the one the
/// agent went to during it.
#[tokio::test]
async fn the_driver_says_which_model_a_change_ended_with() {
    for (has, now, marks) in [("x", false, &["model"][..]), ("m2", true, NONE)] {
        let rig = Rig::at_auto(Agent::Claude).await;
        rig.script.hold("configure");
        let pick = rig.change(json!({ "model": "m2" }));
        assert_eq!(rig.configured(2).await.model, "m2");
        rig.switches("x").await;
        rig.look().await;
        rig.script.set_model(has);
        rig.script.release("configure");
        assert_eq!(pick.await.unwrap().now == ["model"], now, "{has}");
        if !now {
            // Nobody knows by now whether that one has Auto.
            rig.configured(3).await;
            rig.script.release("configure");
        }
        rig.look().await;
        let found = rig.look().await.next_turn;
        assert_eq!(found, marks, "{has}");
        assert_eq!(rig.models().await.0, "m2");
    }
}

/// Everything that names a model after a switch during an effort change names the same one.
#[tokio::test]
async fn an_effort_under_way_ends_with_one_model_everywhere() {
    let rig = Rig::working().await;
    rig.script.hold("configure");
    let pick = rig.change(json!({ "effort": "low" }));
    assert_eq!(rig.configured(1).await.model, "m");
    rig.switches("x").await;
    rig.look().await;
    rig.script.set_model("x");
    rig.script.release("configure");
    assert_eq!(pick.await.unwrap().next_turn, ["effort"]);
    // What the CLI begins by itself has this one, and the next pick is built on the applied one.
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    let (record, clis) = rig.models().await;
    let later = rig.change(json!({ "effort": "high" }));
    let applied = rig.configured(2).await.model;
    rig.script.release("configure");
    later.await.unwrap();
    assert_eq!([record, clis, applied], ["x"; 3]);
}

/// The driver took the switch over and then sent the model that the message came with.
#[tokio::test]
async fn a_start_that_took_the_old_model_back_is_marked() {
    for fails in [false, true] {
        let rig = Rig::working().await;
        rig.finish(1).await;
        rig.script.hold("startTurn");
        if fails {
            rig.script.fail("startTurn", "no");
        }
        rig.send_and_forget("two");
        rig.script.called("startTurn", 2).await;
        rig.switches("x").await;
        rig.look().await;
        rig.script.set_model("m");
        rig.script.release("startTurn");
        if fails {
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
            rig.script.mend("startTurn");
            rig.emit(cli_turn(None)).await;
        } else {
            rig.heard().await;
            assert_eq!(rig.models().await, pair("x", "m"));
        }
        rig.marks(&["model"]).await;
        let ended = rig.page.count("turnEnded");
        rig.finish(ended + 1).await;

        // The next message brings the one it went to.
        rig.script.set_model("x");
        rig.script.release("startTurn");
        rig.send_and_forget("three");
        rig.script.called("startTurn", 3).await;
        rig.heard().await;
        assert_eq!(rig.models().await, pair("x", "x"));
        rig.marks(NONE).await;
    }
}

/// What was told the driver has the model from before the switch in it.
#[tokio::test]
async fn an_effort_under_way_doesnt_bring_the_old_model_back() {
    for (applied, error) in [
        (Applied::InPart, None),
        (Applied::Now, None),
        (Applied::Now, Some("no answer")),
    ] {
        let rig = Rig::working().await;
        rig.script.set_applied(applied);
        if let Some(error) = error {
            rig.script.fail("configure", error);
        }
        rig.script.during("configure", vec![switched("x")]);
        rig.configure(json!({ "effort": "low" })).await.unwrap();
        rig.marks(&["effort"]).await;
        assert_eq!(rig.models().await, pair("x", "m"));
        rig.script.during("configure", Vec::new());
        rig.script.mend("configure");
        rig.script.set_applied(Applied::Now);
        rig.finish(1).await;
        rig.emit(cli_turn(None)).await;
        assert_eq!(rig.models().await, pair("x", "x"));
        let told = rig.configure(json!({ "model": "m" })).await.unwrap();
        assert_eq!(told.now, ["model"]);
        assert_eq!(rig.configured(2).await.model, "m");
    }
}

#[tokio::test]
async fn a_message_on_its_way_doesnt_bring_the_old_model_back() {
    let rig = Rig::new(EDIT).await;
    rig.script.during("startTurn", vec![switched("x")]);
    rig.started("one").await;
    rig.heard().await;
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("x", "m"));
    rig.finish(1).await;
    rig.marks(NONE).await;

    let rig = Rig::working().await;
    rig.finish(1).await;
    rig.script.during("startTurn", vec![switched("x")]);
    rig.script.fail("startTurn", "no");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.marks(NONE).await;
    rig.script.during("startTurn", Vec::new());
    rig.script.mend("startTurn");
    rig.started("three").await;
    assert_eq!(rig.models().await, pair("x", "x"));
    let told = rig.settings_told();
    assert!(told.iter().all(|told| told.model == "x"), "{told:?}");
}

/// Ours was handed over while the CLI's own turn began, in which it switched.
#[tokio::test]
async fn a_message_behind_the_clis_own_turn_has_its_model_too() {
    let rig = Rig::working().await;
    rig.finish(1).await;
    rig.script.hold("startTurn");
    rig.send_and_forget("two");
    rig.script.called("startTurn", 2).await;
    rig.emit(cli_turn(None)).await;
    rig.switches("x").await;
    rig.look().await;
    rig.script.release("startTurn");
    rig.look().await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.heard().await;
    rig.marks(NONE).await;
    rig.finish(3).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.models().await, pair("x", "x"));
}

#[tokio::test]
async fn a_switch_while_the_connection_opens_is_heard() {
    let rig = Rig::new(EDIT).await;
    rig.script.hold("open");
    rig.send_and_forget("one");
    rig.script.called("open", 1).await;
    rig.switches("x").await;
    rig.look().await;
    rig.script.release("open");
    rig.asked(1).await;
    rig.heard().await;
    assert_eq!(rig.models().await, pair("x", "m"));
    // This message was prepared with the old one.
    rig.marks(&["model"]).await;
}

#[tokio::test]
async fn auto_is_unsure_until_the_agent_has_it_with_its_new_model() {
    let rig = Rig::at_auto(Agent::Claude).await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.script.hold("configure");
    rig.switches("x").await;
    let asked = rig.configured(2).await;
    assert_eq!((&*asked.model, asked.permission), ("x", Permission::Auto));
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "Y").await, no);
    rig.marks(NONE).await;
    rig.script.release("configure");
    rig.marks(NONE).await;
    assert!(rig.call(Agent::Codex, "Y").await.is_ok());
    assert_eq!(rig.page.count("nextTurnChanged"), 0, "no mark ever came");
    rig.finish(1).await;
    rig.started("two").await;
    rig.look().await;
    assert_eq!(rig.settings_told().len(), 2, "nothing more to say");
}

#[tokio::test]
async fn auto_that_the_new_model_doesnt_have_ends_the_next_message() {
    for pick in [json!({ "permission": "askAll" }), json!({ "model": "m" })] {
        let rig = Rig::at_auto(Agent::Claude).await;
        rig.script.fail("configure", LACKS_AUTO);
        rig.script.set_unsure_of_permission(true);
        rig.switches("x").await;
        rig.configured(2).await;
        rig.marks(LEVEL).await;
        let no = asks_text::NOT_ALLOWED;
        assert_eq!(rig.refused(Agent::Codex, "X").await, no);
        rig.finish(1).await;
        rig.marks(LEVEL).await;
        rig.send_and_forget("two");
        let failed = (Outcome::Failed, Some(LACKS_AUTO.to_string()));
        assert_eq!(rig.page.ended(2).await, failed);
        rig.page.phase(Phase::Idle).await;
        rig.marks(LEVEL).await;

        rig.script.mend("configure");
        rig.script.set_unsure_of_permission(false);
        rig.configure(pick.clone()).await.unwrap();
        let told = rig.configured(4).await;
        let expected = match pick.get("model") {
            Some(_) => ("m", Permission::Auto),
            None => ("x", Permission::AskAll),
        };
        assert_eq!((&*told.model, told.permission), expected, "at once");
        rig.marks(NONE).await;
        rig.started("three").await;
    }
}

/// A pick says more than the level from before it.
#[tokio::test]
async fn auto_isnt_asked_for_over_a_pick_of_the_users() {
    let ask_all = || json!({ "permission": "askAll" });
    let rig = Rig::at_auto(Agent::Claude).await;
    rig.script.hold("configure");
    let pick = rig.change(ask_all());
    rig.configured(2).await;
    rig.switches("x").await;
    rig.look().await;
    rig.script.release("configure");
    // Nobody can say which of the two came last, so it is sure from the next message on.
    assert_eq!(pick.await.unwrap().next_turn, LEVEL);
    rig.marks(LEVEL).await;
    assert_eq!(rig.settings_told().len(), 2);

    // The agent may have taken it, although it didn't say so.
    let rig = Rig::at_auto(Agent::Claude).await;
    rig.script.fail("configure", "no answer");
    rig.configure(ask_all()).await.unwrap();
    rig.switches("x").await;
    rig.marks(LEVEL).await;
    assert_eq!(rig.settings_told().len(), 2);
    assert_eq!(rig.models().await, pair("x", "m"));
}

/// As after a restart: no list names the model that Claude went to, and nothing is remembered. The
/// abilities have to offer what the open was accepted for, or the turn is refused all the same.
#[tokio::test]
async fn a_session_at_auto_opens_again_with_the_model_claude_went_to() {
    let lacks = "Claude Code can't run this session at “Auto”.";
    for (kind, model, version, error) in [
        ("switches", UNLISTED, "2.9.70", None),
        ("no-autos", UNLISTED, "2.9.71", None),
        ("switches", NO_AUTO, "2.9.72", Some(lacks)),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.write_as_another(SessionEvent::SessionPatched {
            patch: SessionPatch {
                model: Some(model.into()),
                permission: Some(Permission::Auto),
                ..SessionPatch::default()
            },
        })
        .await;
        let mut launch = look_launch(kind, rig.root.path());
        launch.env.push((VERSION.into(), version.into()));
        let mut can = fake::capabilities();
        can.permissions.push(Permission::Auto);
        rig.host.world(|world| {
            world.claude = Some(launch);
            world.previews.insert(Agent::Claude, Ok(can));
        });
        rig.send_and_forget("Hello");
        let (outcome, said) = rig.page.ended(1).await;
        assert_eq!(said.as_deref(), error, "{kind} {model}");
        assert_eq!(outcome == Outcome::Done, error.is_none(), "{kind} {model}");
        rig.handle.shutdown().await;
    }
}

// ------------------------------------------------------------- a message that got no answer

/// What the history says in place of such a message, and behind that when it changed files.
const FLAGGED: &str = "(Claude's safety check stopped this message, so it was not answered)";
const CHANGED: &str = "(Files were changed before that.)";

/// How a turn ends whose message the safety check stopped.
fn declined() -> [DriverEvent; 2] {
    let mut end = turn_done(Outcome::Failed);
    if let DriverEvent::TurnDone { error, .. } = &mut end {
        *error = Some("No pineapple".into());
    }
    let why = Withheld::Flagged;
    [DriverEvent::Withheld { why }, end]
}

impl Rig {
    /// After "one", with a pineapple in every part of "two", which the safety check stopped when
    /// the agent had begun on it.
    async fn after_a_flagged_one(shape: Shape, changes_files: bool) -> Self {
        let rig = Self::new(shape).await;
        rig.tells_the_real_history();
        with_draft(&rig);
        rig.turned("one").await;
        if changes_files {
            let taken = committed("c2").into();
            rig.host.world(|world| world.checkpoints.push_back(taken));
        }
        let mut two = with_a_word_everywhere();
        let file = json!({ "id": "f1", "name": "pineapple.png", "mime": "image/png", "bytes": 4 });
        two.attachments = vec![serde_json::from_value(file).unwrap()];
        let sent = rig.handle.send(two, Delivery::Auto, Some("d1".into()));
        assert_eq!(sent.await.unwrap(), Sent::Started);
        rig.asked(2).await;
        let item_id = rig.steered("a pineapple too").await;
        rig.emit(DriverEvent::SteerRead { item_id }).await;
        rig.emit(plan_item()).await;
        let edit = json!({ "type": "tool", "id": "e", "tool": "edit", "title": "e",
            "target": "pineapple.rs", "status": "done", "stoppable": false });
        let item = serde_json::from_value(edit).unwrap();
        rig.emit(DriverEvent::Item { item }).await;
        rig.emit(text("h", "Half a pineapple", true)).await;
        let native_id = "n2".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        for event in declined() {
            rig.emit(event).await;
        }
        assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
        rig.page.phase(Phase::Idle).await;
        rig
    }

    async fn over_again(self) -> Self {
        self.handle.shutdown().await;
        let rig = Self::over(self.root, self.script).await;
        rig.tells_the_real_history();
        rig
    }
}

fn is_silent(text: &str) {
    for word in ["pineapple", "The plan.", "Files touched"] {
        assert!(!text.contains(word), "{word}: {text}");
    }
}

#[tokio::test]
async fn a_flagged_message_is_told_to_another_agent_as_one_line() {
    let cases = [(false, false), (true, false), (true, true)];
    for (at, (changes_files, reopens)) in cases.into_iter().enumerate() {
        let mut rig = Rig::after_a_flagged_one(EDIT, changes_files).await;
        if reopens {
            rig = rig.over_again().await;
        }
        assert_eq!(rig.held_back_turns(), [None, Some(Withheld::Flagged)]);
        let id = format!("codex-flagged-{at}");
        let codex = Script::register(&id);
        rig.started("three").await;
        // The page of the second run has seen none end.
        rig.finish(if reopens { 1 } else { 3 }).await;
        rig.switch_to(&id).await;
        rig.send("four").await;
        let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
            unreachable!()
        };
        is_silent(&text);
        let mut told = format!("### Turn 1\nUser: one\n\n### Turn 2\n{FLAGGED}");
        if changes_files {
            told += &format!("\n{CHANGED}");
        }
        told += "\n\n### Turn 3\nUser: three";
        assert!(text.ends_with(&told), "{text}");
    }
}

/// It has the message in its own conversation.
#[tokio::test]
async fn claude_itself_is_told_nothing_of_a_flagged_message() {
    for reopens in [false, true] {
        let mut rig = Rig::after_a_flagged_one(EDIT, true).await;
        if reopens {
            rig = rig.over_again().await;
        }
        rig.started("three").await;
        assert_eq!(rig.history(3).await, ("three".into(), String::new()));
    }
}

/// Neither has a memory of its own here, so each is told all that was said.
#[tokio::test]
async fn a_copy_behind_a_flagged_message_is_told_the_line() {
    let expected = format!("### Turn 1\nUser: one\n\n### Turn 2\n{FLAGGED}\n{CHANGED}");
    let rig = Rig::after_a_flagged_one(PLAN, false).await;
    let forked = rig.handle.fork(None).await.unwrap();
    let copy = input(ForkKind::Fork, ForkWorkspace::Share, None);
    let record = forked.record(&copy, "s2".into(), 7, None).unwrap();
    let dir = rig.root.path().join("s2");
    forked.create(&dir, &record).await.unwrap();
    let script = Script::register(&record.conversations[&Agent::Claude].id);
    let copied = Rig::at(rig.root, script, "s2").await;

    let rig = Rig::after_a_flagged_one(EDIT, true).await;
    let forked = rig.handle.side(None).await.unwrap();
    let chat = side_by_side(rig, &forked).await;
    let without = expected.replace(&format!("\n{CHANGED}"), "");
    for (rig, expected) in [(copied, without), (chat, expected)] {
        rig.tells_the_real_history();
        rig.started("on").await;
        let (text, turns) = rig.history(1).await;
        is_silent(&text);
        assert_eq!(turns, expected);
    }
}

/// Nothing of the agent's came before it, and Claude read the message all the same.
#[tokio::test]
async fn a_flagged_message_was_read_however_its_turn_ended() {
    for how in ["as said", "exit", "quit"] {
        let rig = Rig::new(EDIT).await;
        rig.turned("one").await;
        rig.started("a pineapple").await;
        let [why, end] = declined();
        rig.emit(why).await;
        match how {
            "as said" => rig.emit(end).await,
            "exit" => rig.emit(exited("")).await,
            _ => _ = rig.look().await,
        }
        if how != "quit" {
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        let rig = rig.over_again().await;
        let marks = [None, Some(Withheld::Flagged)];
        assert_eq!(rig.held_back_turns(), marks, "{how}");
        assert_eq!(rig.logged().turns[1].outcome, Some(Outcome::Failed));
        rig.started("three").await;
        let told = rig.history(3).await;
        assert_eq!(told, ("three".into(), String::new()), "{how}");
    }
}

#[tokio::test]
async fn a_message_flagged_right_before_a_stop_is_marked() {
    for in_a_call in [true, false] {
        let rig = Rig::stopped_ahead_of(in_a_call, declined().into()).await;
        let marks = [None, Some(Withheld::Flagged)];
        assert_eq!(rig.held_back_turns(), marks, "in a call: {in_a_call}");
        rig.send_and_forget("three");
        assert_eq!(rig.history(3).await, ("three".into(), String::new()));
    }
    // The CLI had a turn of its own first, and only that one was flagged.
    let woke = vec![cli_turn(Some("woke"))];
    let done = vec![turn_done(Outcome::Done)];
    let events = [woke, declined().into(), done].concat();
    let rig = Rig::stopped_ahead_of(true, events).await;
    assert_eq!(rig.held_back_turns(), [None, None]);
}

/// The driver was done with the CLI's own turn, and with ours behind it, when the user stopped.
#[tokio::test]
async fn a_mark_counts_only_up_to_the_end_of_its_turn() {
    let blocked = || held_back(Outcome::Failed).to_vec();
    let done = || vec![turn_done(Outcome::Done)];
    let flagged = || declined().to_vec();
    for (events, mark) in [
        ([flagged(), blocked()], Some(Withheld::Flagged)),
        ([done(), flagged()], None),
        ([blocked(), done()], None),
    ] {
        let rig = Rig::after_one().await;
        let sending = rig.on_its_way().await;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.script.release("startTurn");
        sending.await.unwrap().unwrap();
        rig.look().await;
        // The actor doesn't run between these lines.
        for event in events.concat() {
            rig.emit(event).await;
        }
        rig.handle.stop().await.unwrap();
        rig.script.called("close", 1).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.held_back_turns(), [None, mark]);
    }
}

/// What a finished task said can be flagged too.
#[tokio::test]
async fn a_flagged_turn_of_the_clis_own_is_told_as_the_line() {
    let rig = Rig::new(EDIT).await;
    rig.tells_the_real_history();
    rig.turned("one").await;
    rig.emit(cli_turn(Some("a pineapple is done"))).await;
    for event in declined() {
        rig.emit(event).await;
    }
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let codex = Script::register("codex-flagged-cli");
    rig.switch_to("codex-flagged-cli").await;
    rig.send("three").await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    is_silent(&text);
    assert!(text.ends_with(&format!("### Turn 2\n{FLAGGED}")), "{text}");
}

/// The goal is most often the message that was flagged.
#[tokio::test]
async fn a_goal_ends_with_its_flagged_turn() {
    let rig = Rig::new(EDIT).await;
    rig.turned("one").await;
    let goal = json!({ "text": "A pineapple", "state": "active" });
    rig.configure(json!({ "goal": goal })).await.unwrap();
    rig.asked(2).await;
    let _gate = rig.gate_checkpoints();
    for event in declined() {
        rig.emit(event).await;
    }
    rig.checkpoints_begun(2).await;
    let goal = rig.logged().record.goal.map(|goal| goal.state);
    assert_eq!(goal, Some(GoalState::Stopped), "while the turn is saved");
}

#[tokio::test]
async fn whoever_asked_hears_why_a_message_was_held_back() {
    let flagged = "Claude's safety check stopped the request";
    let unknown = "the request was held back";
    for (why, words) in [(Withheld::Flagged, flagged), (Withheld::Unknown, unknown)] {
        let rig = Rig::was_asked().await;
        let [_, end] = declined();
        for event in [DriverEvent::Withheld { why }, end] {
            rig.emit(event).await;
        }
        assert_eq!(rig.first().await, First::Failed(words.into()));
    }
}

#[test]
fn a_flagged_plan_names_no_commit() {
    let go = "Go ahead with the plan.";
    let turn = |id: &str, text: &str, more: Value| -> Turn {
        let mut turn = json!({
            "id": id, "index": 0, "trigger": "user", "agent": "claude", "model": "",
            "effort": "", "access": "edit", "permission": "editFreely", "items": [],
            "prompt": { "text": text, "attachments": [], "comments": [], "context": [] },
        });
        turn.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        serde_json::from_value(turn).unwrap()
    };
    for title in ["Peel a pineapple", ""] {
        let plan = json!({ "type": "plan", "id": "p", "title": title, "markdown": "m",
            "state": "ready", "missingPaths": [] });
        let flagged = json!({ "items": [plan], "withheld": "flagged" });
        let turns = [turn("a", "A pineapple", flagged), turn("b", go, json!({}))];
        assert_eq!(super::super::goal::subject_of(&turns, "b"), go);
    }
}

// ------------------------------------------------------------- the agent goes back to before it

/// Where the agent's own memory of the session is: its conversation, and the last turn in it.
type Memory = (Option<String>, Option<String>);

fn memory(id: &str, turn: &str) -> Memory {
    (Some(id.into()), Some(turn.into()))
}

impl Rig {
    /// A new session, whose agent goes back whenever it is asked to.
    async fn that_goes_back() -> Self {
        let rig = Self::new(EDIT).await;
        rig.tells_the_real_history();
        rig.goes_back_to("c2");
        rig
    }

    /// The id that its conversation has from the next time on.
    fn goes_back_to(&self, id: &str) {
        self.script.set_rewinds(true);
        self.script.during("rewind", vec![native(id, true)]);
    }

    fn asks_so_far(&self) -> usize {
        let calls = self.script.names();
        calls.iter().filter(|name| **name == "startTurn").count()
    }

    /// A turn that the safety check stops after `events`. It is over, and maybe not all that
    /// follows from it. Gives its id.
    async fn stops_after(&self, trigger: Trigger, events: Vec<DriverEvent>) -> String {
        let (ended, asked) = (self.page.count("turnEnded"), self.asks_so_far());
        let begun = self
            .handle
            .begin(plain_prompt("a pineapple"), trigger, false);
        assert_eq!(begun.await.unwrap(), Sent::Started);
        let id = self.asked(asked + 1).await;
        if self.memory().0.is_none() {
            self.emit(native("c1", false)).await;
        }
        for event in events {
            self.emit(event).await;
        }
        let native_id = format!("f{}", ended + 1);
        self.emit(DriverEvent::NativeTurn { native_id }).await;
        for event in declined() {
            self.emit(event).await;
        }
        self.page.ended(ended + 1).await;
        id
    }

    async fn flagged(&self) -> String {
        let id = self.stops_after(Trigger::User, Vec::new()).await;
        self.page.phase(Phase::Idle).await;
        id
    }

    fn memory(&self) -> Memory {
        let conversation = self.conversation(Agent::Claude);
        (conversation.native_id, conversation.last_turn_id)
    }

    /// Where it was asked to go back to, each time.
    fn went_to(&self) -> Vec<String> {
        let calls = self.script.calls().into_iter();
        let went = calls.filter_map(|call| match call {
            Call::Rewind { to } => to,
            _ => None,
        });
        went.collect()
    }

    /// The conversation that was opened last.
    fn opened(&self) -> Option<String> {
        let mut calls = self.script.calls().into_iter().rev();
        let last = calls.find_map(|call| match call {
            Call::Open { native_id, .. } => Some(native_id),
            _ => None,
        });
        last.expect("one was opened")
    }

    /// What the next message tells of the turns before it.
    async fn tells_next(&self) -> String {
        let asked = self.asks_so_far();
        self.started("next").await;
        let (text, turns) = self.history(asked + 1).await;
        is_silent(&text);
        turns
    }
}

fn line_of(turn: usize) -> String {
    format!("### Turn {turn}\n{FLAGGED}")
}

#[tokio::test]
async fn the_agent_forgets_a_message_that_was_flagged() {
    for (trigger, reopens) in [
        (Trigger::User, false),
        (Trigger::Queue, true),
        (Trigger::Schedule, false),
    ] {
        let mut rig = Rig::that_goes_back().await;
        let one = rig.turned("one").await;
        let half = text("h", "Half a pineapple", true);
        rig.stops_after(trigger, vec![half]).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.went_to(), ["n1"]);
        assert_eq!(rig.memory(), memory("c2", &one));
        assert_eq!(rig.shown(), ["one", "a pineapple"]);
        assert_eq!(rig.page.count("rewound"), 0);
        assert_eq!(rig.logged().paused, None);
        if reopens {
            rig = rig.over_again().await;
        }
        assert_eq!(rig.tells_next().await, line_of(2), "{trigger:?}");
        assert_eq!(rig.opened().as_deref(), Some("c2"));
    }
}

#[tokio::test]
async fn a_flagged_first_message_starts_the_conversation_anew() {
    for times in [1, 2] {
        let rig = Rig::that_goes_back().await;
        for _ in 0..times {
            rig.flagged().await;
            assert_eq!(rig.memory(), (None, None));
        }
        let calls = ["open", "startTurn", "close"].repeat(times);
        assert_eq!(rig.script.names(), calls, "no process for that");
        let lines: Vec<_> = (1..=times).map(line_of).collect();
        assert_eq!(rig.tells_next().await, lines.join("\n\n"));
        assert_eq!(rig.opened(), None);
    }
}

#[tokio::test]
async fn two_flagged_in_a_row_go_back_to_the_same_turn() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.flagged().await;
    rig.goes_back_to("c3");
    rig.flagged().await;
    assert_eq!(rig.went_to(), ["n1", "n1"]);
    assert_eq!(rig.memory(), memory("c3", &one));
    let lines = [line_of(2), line_of(3)].join("\n\n");
    assert_eq!(rig.tells_next().await, lines);
}

/// What the agent did stays in its memory, with the message that was flagged behind it.
#[tokio::test]
async fn a_flagged_turn_that_did_something_is_gone_back_to() {
    let rig = Rig::that_goes_back().await;
    rig.turned("one").await;
    let two = rig
        .stops_after(Trigger::User, vec![tool("t", "done")])
        .await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), memory("c1", &two));
    rig.flagged().await;
    assert_eq!(rig.went_to(), ["f2"]);
    assert_eq!(rig.memory(), memory("c2", &two));
    assert_eq!(rig.tells_next().await, line_of(3));
}

#[tokio::test]
async fn the_agent_keeps_what_it_would_lose() {
    let item = |item: Value| DriverEvent::Item {
        item: serde_json::from_value(item).unwrap(),
    };
    let subagent = json!({ "type": "subagent", "id": "s", "name": "s", "status": "done" });
    let tasks = json!({ "type": "tasks", "id": "l", "entries": [] });
    let user = Trigger::User;
    for (what, trigger, events) in [
        ("a tool", user, vec![tool("t", "done")]),
        ("a subagent", user, vec![item(subagent)]),
        ("a plan", user, vec![plan_item()]),
        ("a task list", user, vec![item(tasks)]),
        ("another agent's message", Trigger::Asked, vec![]),
        ("the goal's", Trigger::Goal, vec![]),
        ("to go on", Trigger::Continue, vec![]),
        ("the CLI's own", Trigger::Agent, vec![]),
    ] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        let two = rig.stops_after(trigger, events).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.memory(), memory("c1", &two), "{what}");
        let calls = ["open", "startTurn", "startTurn"];
        assert_eq!(rig.script.names(), calls, "{what}");
        assert_eq!(rig.tells_next().await, "", "{what}");
    }
}

/// One that wasn't read is nothing the agent could lose.
#[tokio::test]
async fn only_a_steer_that_was_read_keeps_the_message() {
    for is_read in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.started("a pineapple").await;
        let item_id = rig.steered("a word").await;
        if is_read {
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.went_to().len(), usize::from(!is_read));
        assert_eq!(rig.script.names().contains(&"close"), !is_read);
    }
}

/// The process ends for a move, and with it what an earlier turn left running there. What has just
/// ended is something its agent may not have heard yet.
#[tokio::test]
async fn work_of_an_earlier_turn_keeps_the_agents_memory() {
    for (ends, stops) in [(false, false), (true, false), (false, true)] {
        let rig = Rig::that_goes_back().await;
        rig.started("one").await;
        rig.emit(native("c1", false)).await;
        rig.emit(tool("bg", "running")).await;
        let native_id = "n1".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        rig.finish(1).await;
        let two = rig.started("a pineapple").await;
        if ends {
            rig.emit(tool("bg", "done")).await;
        }
        if stops {
            rig.look().await;
            rig.handle.stop().await.unwrap();
        }
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        let case = format!("ends: {ends}, stops: {stops}");
        assert_eq!(rig.memory(), memory("c1", &two), "{case}");
        assert_eq!(rig.went_to(), Vec::<String>::new(), "{case}");
        assert_eq!(rig.script.names().contains(&"close"), stops, "{case}");
    }
}

/// It has no end the agent could go back to, so going back would take its work away too.
#[tokio::test]
async fn work_without_an_end_of_its_own_keeps_the_agents_memory() {
    for works in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.started("two").await;
        if works {
            rig.emit(tool("t", "done")).await;
        }
        rig.emit(turn_done(Outcome::Failed)).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        rig.flagged().await;
        assert_eq!(rig.went_to().len(), usize::from(!works));
    }
}

#[tokio::test]
async fn nothing_is_opened_in_a_folder_that_goes_away() {
    let rig = Rig::that_goes_back().await;
    rig.turned("one").await;
    rig.started("a pineapple").await;
    let folder = rig.logged().record.workspace.path;
    rig.host.world(|world| {
        let lends = world.lends.as_ref().unwrap();
        lends.send_modify(|lent| lent.add(&LentFolders::spellings(&folder)));
    });
    for event in declined() {
        rig.emit(event).await;
    }
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.script.names(), ["open", "startTurn", "startTurn"]);
}

#[tokio::test]
async fn a_move_that_fails_leaves_the_agents_memory() {
    let no_rewind = Capabilities {
        rewind: false,
        ..fake::capabilities()
    };
    for case in ["says no", "fails", "can't", "lost it", "hangs", "no point"] {
        let rig = Rig::that_goes_back().await;
        if case == "no point" {
            rig.started("one").await;
            rig.emit(native("c1", false)).await;
            rig.finish(1).await;
        } else {
            rig.turned("one").await;
        }
        let script = &rig.script;
        match case {
            "says no" => script.set_rewinds(false),
            "fails" => script.fail("rewind", "refused"),
            "can't" => rig.host.world(|world| {
                world.previews.insert(Agent::Claude, Ok(no_rewind.clone()));
            }),
            "lost it" => {
                let reason = "gone".to_string();
                script.during("open", vec![DriverEvent::Fresh { reason }]);
            }
            "hangs" => script.hold("rewind"),
            _ => {}
        }
        let two = rig.stops_after(Trigger::User, Vec::new()).await;
        if case == "hangs" {
            rig.script.called("rewind", 1).await;
            rig.host.fire(Timer::NativeMove).await;
        }
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.memory(), memory("c1", &two), "{case}");
        rig.script.during("open", Vec::new());
        assert_eq!(rig.tells_next().await, "", "{case}");
        // Without a point nothing was closed.
        let expected = (case != "no point").then_some("c1");
        assert_eq!(rig.opened().as_deref(), expected, "{case}");
    }
}

/// The turn is saved first, and what waits comes last.
#[tokio::test]
async fn a_message_sent_during_the_move_goes_ahead_of_the_paused_queue() {
    for stops in [false, true] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.started("a pineapple").await;
        rig.later("later").await;
        let gate = rig.gate_checkpoints();
        rig.script.hold("rewind");
        for event in declined() {
            rig.emit(event).await;
        }
        rig.checkpoints_begun(2).await;
        assert_eq!(rig.send("early").await, Sent::Queued);
        assert!(!rig.script.names().contains(&"rewind"));
        gate.add_permits(9);
        rig.script.called("rewind", 1).await;
        assert_eq!(rig.send("after").await, Sent::Queued);
        if stops {
            rig.handle.stop().await.unwrap();
        }
        assert_eq!(rig.asks_so_far(), 2);
        rig.script.release("rewind");
        let (why, waiting) = if stops {
            rig.page.phase(Phase::Idle).await;
            assert_eq!(rig.asks_so_far(), 2);
            (Paused::Stopped, vec!["early", "after", "later"])
        } else {
            let (text, turns) = rig.history(3).await;
            assert!(text.contains("early"), "{text}");
            assert_eq!(turns, line_of(2));
            assert_eq!(rig.opened().as_deref(), Some("c2"));
            (Paused::Failed, vec!["after", "later"])
        };
        let logged = rig.logged();
        assert_eq!(logged.paused, Some(why));
        let queue: Vec<_> = logged.queue.iter().map(|q| &*q.prompt.text).collect();
        assert_eq!(queue, waiting);
        assert_eq!(rig.memory().0.as_deref(), Some("c2"));
    }
}

#[tokio::test]
async fn quitting_doesnt_wait_for_the_move() {
    for has_begun in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.script.hold("rewind");
        let gate = (!has_begun).then(|| rig.gate_checkpoints());
        let two = rig.stops_after(Trigger::User, Vec::new()).await;
        match has_begun {
            true => _ = rig.script.called("rewind", 1).await,
            false => rig.checkpoints_begun(2).await,
        }
        let handle = rig.handle.clone();
        let quitting = tokio::spawn(async move { handle.shutdown().await });
        if let Some(gate) = gate {
            rig.host.armed(Timer::QuitCheckpoint).await;
            gate.add_permits(9);
        }
        let quits = tokio::time::timeout(HANG_GUARD, quitting);
        quits.await.expect("it ends").unwrap();
        assert_eq!(rig.went_to().len(), usize::from(has_begun));
        let ended = rig.host.world(|world| world.ended.len());
        assert_eq!(ended, 1 + usize::from(has_begun), "no launch leaves a file");
        let rig = rig.over_again().await;
        assert_eq!(rig.memory(), memory("c1", &two));
        assert_eq!(rig.tells_next().await, "");
        assert_eq!(rig.opened().as_deref(), Some("c1"));
    }
}

#[tokio::test]
async fn going_back_takes_the_place_of_the_agents_own_move() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.turned("two").await;
    rig.script.hold("rewind");
    let gate = rig.gate_checkpoints();
    rig.stops_after(Trigger::User, Vec::new()).await;
    rig.checkpoints_begun(3).await;
    let running = AgentSessionRefusal::Running;
    let going = rig.rewound(Some(&one), false).await;
    assert_eq!(code_of(going), running, "the turn is still being saved");
    gate.add_permits(9);
    rig.script.called("rewind", 1).await;
    assert!(rig.rewound(Some("nope"), false).await.is_err());

    let (handle, to) = (rig.handle.clone(), Some(one.clone()));
    let going = tokio::spawn(async move { handle.rewind(to, false).await });
    rig.script.called("rewind", 2).await;
    assert_eq!(rig.went_to(), ["n2", "n1"]);
    rig.script.release("rewind");
    let going = tokio::time::timeout(HANG_GUARD, going);
    going.await.expect("it is answered").unwrap().unwrap();
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.shown(), ["one"]);
    assert_eq!(rig.memory(), memory("c2", &one));
    assert_eq!(rig.went_to().len(), 2);
    assert_eq!(rig.tells_next().await, "");
}

/// It changes no memory, so it doesn't take the place of the move that does.
#[tokio::test]
async fn going_back_to_the_flagged_turn_itself_leaves_the_agents_own_move() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.script.hold("rewind");
    let two = rig.stops_after(Trigger::User, Vec::new()).await;
    rig.script.called("rewind", 1).await;
    let refused = rig.rewound(Some(&two), false).await;
    assert_eq!(code_of(refused), AgentSessionRefusal::Running);
    let unknown = rig.rewound(Some("nope"), false).await.unwrap_err();
    assert!(unknown.to_string().contains("isn't in the conversation"));
    rig.script.release("rewind");
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), memory("c2", &one));
}

/// The end of the flagged turn is where the message is, so the agent goes back to before it.
#[tokio::test]
async fn going_back_to_a_flagged_turn_leaves_its_message_out() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.script.set_rewinds(false);
    let two = rig.flagged().await;
    rig.turned("three").await;
    rig.goes_back_to("c3");
    rig.rewound(Some(&two), false).await.unwrap();
    assert_eq!(rig.went_to(), ["n1", "n1"]);
    assert_eq!(rig.memory(), memory("c3", &one));
    assert_eq!(rig.shown(), ["one", "a pineapple"]);
    assert_eq!(rig.tells_next().await, line_of(2));
}

#[tokio::test]
async fn what_is_picked_during_the_move_counts_for_the_next_message() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.started("a pineapple").await;
    let pick = json!({ "effort": "low", "permission": "askAll" });
    rig.configure(pick).await.unwrap();
    rig.switches("x").await;
    rig.script.hold("rewind");
    for event in declined() {
        rig.emit(event).await;
    }
    rig.script.called("rewind", 1).await;
    let refused = rig.handle.leave().await;
    assert_eq!(code_of(refused), AgentSessionRefusal::Running);
    let change = rig.change(json!({ "effort": "medium" }));
    rig.script.release("rewind");
    change.await.unwrap();
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), memory("c2", &one));
    assert_eq!(rig.tells_next().await, line_of(2));
    let launched = rig.host.world(|world| world.launched_with.clone());
    let launched: Vec<_> = launched
        .iter()
        .map(|with| (&*with.model, &*with.effort, with.permission))
        .collect();
    let first = ("m", "high", Permission::EditFreely);
    let next = ("x", "medium", Permission::AskAll);
    assert_eq!(launched, [first, first, next]);

    // It is the first agent's memory, whoever is picked by now.
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.started("a pineapple").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    for event in declined() {
        rig.emit(event).await;
    }
    rig.script.called("rewind", 1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.logged().record.agent, Agent::Codex);
    assert_eq!(rig.memory(), memory("c2", &one));
}

#[tokio::test]
async fn starting_to_edit_is_refused_until_the_move_is_over() {
    let rig = Rig::new(PLAN).await;
    rig.goes_back_to("c2");
    rig.turned("one").await;
    rig.script.hold("rewind");
    rig.stops_after(Trigger::User, Vec::new()).await;
    rig.script.called("rewind", 1).await;
    let editing = rig.handle.start_editing(NewWorkspace::Checkout, None);
    assert_eq!(code_of(editing.await), AgentSessionRefusal::Running);
    rig.script.release("rewind");
    rig.page.phase(Phase::Idle).await;
    let editing = rig.handle.start_editing(NewWorkspace::Checkout, None);
    editing.await.unwrap();
    assert_eq!(rig.memory().0.as_deref(), Some("c2"));
}

/// The copy's memory ends before the flagged turn too, so it is told of that one.
#[tokio::test]
async fn a_copy_behind_a_flagged_turn_ends_before_it() {
    let rig = Rig::that_goes_back().await;
    rig.script.set_forked(Some("copy"));
    let one = rig.turned("one").await;
    rig.script.hold("rewind");
    rig.stops_after(Trigger::User, Vec::new()).await;
    rig.script.called("rewind", 1).await;
    let handle = rig.handle.clone();
    let forking = tokio::spawn(async move { handle.fork(None).await });
    // A side chat asks nothing of the agent.
    let side = tokio::time::timeout(HANG_GUARD, rig.handle.side(None)).await;
    assert_eq!(side.expect("at once").unwrap().turns.len(), 2);
    let copies = rig.script.names().into_iter();
    let opened = copies.filter(|name| *name == "open").count();
    assert_eq!(opened, 2, "the copy waits for the move");
    rig.script.release("rewind");
    let forked = forking.await.unwrap().unwrap();
    let Call::Fork { after } = rig.script.called("fork", 1).await else {
        unreachable!()
    };
    assert_eq!(after.as_deref(), Some("n1"));
    let copy = input(ForkKind::Fork, ForkWorkspace::Share, Some(Access::Plan));
    let record = forked.record(&copy, "s2".into(), 7, None).unwrap();
    let conversation = record.conversations[&Agent::Claude].clone();
    let copied = (conversation.native_id, conversation.last_turn_id);
    assert_eq!(copied, memory("copy", &one));

    // From an open connection, with the message still in the parent's memory.
    let rig = Rig::new(PLAN).await;
    rig.script.set_forked(Some("copy"));
    let one = rig.turned("one").await;
    rig.flagged().await;
    rig.started("three").await;
    let forked = rig.handle.fork(None).await.unwrap();
    let Call::Fork { after } = rig.script.called("fork", 1).await else {
        unreachable!()
    };
    assert_eq!(after.as_deref(), Some("n1"));
    let copy = input(ForkKind::Fork, ForkWorkspace::Share, None);
    let record = forked.record(&copy, "s2".into(), 7, None).unwrap();
    let dir = rig.root.path().join("s2");
    forked.create(&dir, &record).await.unwrap();
    let conversation = &record.conversations[&Agent::Claude];
    assert_eq!(conversation.last_turn_id.as_ref(), Some(&one));
    let script = Script::register(&conversation.id);
    let copied = Rig::at(rig.root, script, "s2").await;
    copied.tells_the_real_history();
    assert_eq!(copied.tells_next().await, line_of(2));
}

/// The message is in the agent's memory all the same.
#[tokio::test]
async fn a_flagged_turn_that_was_stopped_is_forgotten_too() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.started("a pineapple").await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    for event in declined() {
        rig.emit(event).await;
    }
    assert_eq!(rig.page.ended(2).await.0, Outcome::Stopped);
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.went_to(), ["n1"]);
    assert_eq!(rig.memory(), memory("c2", &one));
}
