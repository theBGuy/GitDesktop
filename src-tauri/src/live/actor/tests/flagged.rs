//! An agent that goes to another model by itself, because its safety check flagged something.

use super::asks::plan_item;
use super::changes::with_draft;
use super::moves::{code_of, input, native, side_by_side};
use super::order::with_a_word_everywhere;
use super::steers::{done_holding, started_with};
use super::*;
use crate::live::asks_text;
use crate::live::claude::tests::{
    a_tool_and_a_message_taken_back, look_launch, NO_AUTO, UNLISTED, VERSION,
};
use crate::live::contract::{GoalState, GoalWhy};

pub(super) mod question;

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

    /// The model that came with the last message.
    fn told_model(&self) -> String {
        let calls = self.script.calls().into_iter().rev();
        let mut models = calls.filter_map(|call| match call {
            Call::StartTurn { model, .. } => Some(model),
            _ => None,
        });
        models.next().expect("a message went out")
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

/// Its change waits behind another one, and what it names can be what the agent has right now.
#[tokio::test]
async fn a_pick_on_its_way_stays_the_users_whatever_the_agent_has() {
    // Back to where it was, while the agent goes on to a third one.
    let rig = Rig::working().await;
    rig.script.hold("configure");
    let first = rig.change(json!({ "model": "b" }));
    rig.configured(1).await;
    let second = rig.change(json!({ "model": "m" }));
    // The switch comes behind it.
    until(&rig.page.changed, "the second pick", || {
        (rig.logged().record.model == "m").then_some(())
    })
    .await;
    rig.switches("c").await;
    rig.look().await;
    rig.script.set_model("c");
    rig.script.release("configure");
    first.await.unwrap();
    assert_eq!(rig.configured(2).await.model, "m", "it still goes out");
    rig.script.set_model("m");
    rig.script.release("configure");
    second.await.unwrap();
    rig.marks(NONE).await;
    assert_eq!(rig.models().await.0, "m");
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.models().await, pair("m", "m"));

    // The agent goes there by itself and back again, before it answers.
    for (has, marks) in [("b", NONE), ("m", &["model"][..])] {
        let rig = Rig::working().await;
        rig.script.hold("configure");
        let pick = rig.change(json!({ "model": "b" }));
        rig.configured(1).await;
        rig.switches("b").await;
        rig.switches("m").await;
        rig.look().await;
        rig.script.set_model(has);
        rig.script.release("configure");
        pick.await.unwrap();
        rig.marks(marks).await;
        assert_eq!(rig.models().await.0, "b", "the agent has {has}");
    }
}

/// The driver has read of it, and its word is still on its way to the session.
#[tokio::test]
async fn a_call_without_a_model_never_takes_the_old_one_back() {
    // A change of the effort alone.
    let rig = Rig::working().await;
    rig.script.set_model("x");
    rig.script.hold("configure");
    let change = rig.change(json!({ "effort": "low" }));
    let told = rig.configured(1).await;
    assert_eq!((&*told.model, &*told.effort), ("x", "low"));
    rig.switches("x").await;
    rig.script.release("configure");
    assert_eq!(change.await.unwrap().now, ["effort"]);
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("x", "m"));

    // A message, and one with other settings than the driver has.
    for effort in [None, Some("low")] {
        let rig = Rig::working().await;
        rig.finish(1).await;
        rig.page.phase(Phase::Idle).await;
        if let Some(effort) = effort {
            // The driver doesn't take it now, so the message asks for it once more.
            rig.script.set_applied(Applied::Reopen);
            rig.configure(json!({ "effort": effort })).await.unwrap();
        }
        rig.script.set_applied(Applied::Now);
        rig.script.set_model("x");
        rig.started("two").await;
        assert_eq!(rig.told_model(), "x", "with {effort:?}");
        let told = rig.settings_told();
        assert_eq!(told.len(), if effort.is_some() { 2 } else { 0 });
        assert!(told.get(1).is_none_or(|told| told.model == "x"));
        rig.switches("x").await;
        rig.heard().await;
        rig.marks(NONE).await;
        assert_eq!(rig.models().await.0, "x");
    }

    // At Auto the level is asked for with it.
    let rig = Rig::at_auto(Agent::Claude).await;
    rig.script.set_model("x");
    let change = rig.configure(json!({ "effort": "low" })).await.unwrap();
    assert_eq!(change.now, ["effort"]);
    rig.switches("x").await;
    rig.marks(NONE).await;
    assert_eq!(rig.models().await.0, "x");
    let told = rig.settings_told();
    let is_so = |told: &TurnSettings| (&*told.model, told.permission) == ("x", Permission::Auto);
    assert!(told.len() > 2 && told[1..].iter().all(is_so), "{told:?}");

    // A pick is one, whatever the driver has by then.
    let rig = Rig::working().await;
    rig.script.set_model("x");
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m2" }));
    assert_eq!(rig.configured(1).await.model, "m2");
    rig.switches("x").await;
    rig.script.set_model("m2");
    rig.script.release("configure");
    pick.await.unwrap();
    assert_eq!(rig.models().await.0, "m2");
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
    // This message was prepared with the old one, which nobody picked.
    assert_eq!(rig.told_model(), "x");
    rig.marks(NONE).await;
}

/// It waits for a change that is still on its way, or for the connection's settings.
#[tokio::test]
async fn a_prepared_message_goes_with_the_model_the_agent_went_to() {
    for (pick, expected) in [("m", "x"), ("m2", "m2")] {
        let rig = Rig::working().await;
        rig.finish(1).await;
        rig.script.set_applied(Applied::Reopen);
        let pick = json!({ "effort": "low", "model": pick });
        rig.configure(pick).await.unwrap();
        rig.script.set_applied(Applied::Now);
        rig.script.hold("configure");
        rig.send_and_forget("two");
        assert_eq!(rig.configured(2).await.effort, "low");
        rig.switches("x").await;
        rig.look().await;
        rig.script.set_model(expected);
        rig.script.release("configure");
        rig.asked(2).await;
        assert_eq!(rig.told_model(), expected);
        assert_eq!(rig.models().await.0, expected);
    }
}

/// The job that prepares it has the model from before, and a pick made meanwhile waits for the
/// message after it.
#[tokio::test]
async fn a_message_being_prepared_goes_with_the_model_the_agent_went_to() {
    let pick = || json!({ "model": "m2" });
    for (picks_before, picks_after) in [(false, false), (true, false), (false, true)] {
        let rig = Rig::working().await;
        rig.finish(1).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.instructed_for = None;
            world.prepare_gate = Some(Arc::clone(&gate));
        });
        rig.send_and_forget("two");
        rig.is_preparing().await;
        if picks_before {
            assert_eq!(rig.configure(pick()).await.unwrap().next_turn, ["model"]);
        }
        rig.switches("x").await;
        rig.look().await;
        if picks_after {
            assert_eq!(rig.configure(pick()).await.unwrap().next_turn, ["model"]);
        }
        gate.add_permits(9);
        rig.asked(2).await;
        assert_eq!(rig.told_model(), "x", "{picks_before} {picks_after}");
        let told = rig.settings_told();
        assert!(told.iter().all(|told| told.model == "x"), "{told:?}");
        let next = if picks_before || picks_after {
            "m2"
        } else {
            "x"
        };
        // Its record keeps what it began with.
        assert_eq!(rig.models().await, pair(next, "m"));
        rig.finish(2).await;
        rig.started("three").await;
        assert_eq!(rig.told_model(), next, "{picks_before} {picks_after}");
        assert_eq!(rig.models().await, pair(next, next));
    }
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

/// When Claude goes to another model at Auto, ahead of a message at Manual.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Heard {
    /// While the message's settings wait behind another call.
    Waiting,
    /// Once they are told: the driver alone knew of it.
    Late,
    /// While they are told, and the message follows the switch.
    During,
    /// The same with a message that brings a model of its own.
    DuringAPick,
}

impl Rig {
    /// Idle at Auto. `pick` came while the message before was prepared, so it is for the next.
    async fn at_auto_before(pick: Value) -> Self {
        let rig = Self::at_auto(Agent::Claude).await;
        rig.finish(1).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.instructed_for = None;
            world.prepare_gate = Some(Arc::clone(&gate));
        });
        rig.send_and_forget("two");
        rig.is_preparing().await;
        assert_eq!(rig.configure(pick).await.unwrap().now, NONE);
        gate.add_permits(9);
        rig.asked(2).await;
        rig.finish(2).await;
        rig.host.world(|world| world.instructed_for = None);
        rig
    }

    async fn is_preparing(&self) {
        let is_preparing = || {
            let asked = self.host.world.lock().unwrap().instructed_for;
            asked.map(|_| ())
        };
        super::until(&self.host.changed, "the preparation", is_preparing).await;
    }

    /// Sends "three", and its settings wait behind a change of the effort, which is held.
    async fn waits_behind_an_effort(&self) {
        self.script.hold("configure");
        self.change(json!({ "effort": "low" }));
        self.configured(2).await;
        self.send_and_forget("three");
        self.is_preparing().await;
        for _ in 0..3 {
            self.look().await;
        }
    }

    fn release_all(&self) {
        for _ in 0..9 {
            self.script.release("configure");
        }
    }

    fn permissions_told(&self) -> Vec<Permission> {
        let told = self.settings_told().into_iter();
        told.map(|told| told.permission).collect()
    }
}

#[tokio::test]
async fn auto_isnt_asked_for_ahead_of_a_message_at_manual() {
    use Permission::{AskAll, Auto};
    for heard in [
        Heard::Waiting,
        Heard::Late,
        Heard::During,
        Heard::DuringAPick,
    ] {
        let mut pick = json!({ "permission": "askAll" });
        let model = match heard {
            Heard::DuringAPick => "m2",
            _ => "x",
        };
        if heard == Heard::DuringAPick {
            pick["model"] = json!(model);
        }
        let rig = Rig::at_auto_before(pick).await;
        let mut expected = vec![Auto, AskAll];
        match heard {
            Heard::Waiting => {
                rig.waits_behind_an_effort().await;
                expected.insert(1, Auto);
                rig.switches("x").await;
                rig.look().await;
                rig.release_all();
                rig.asked(3).await;
            }
            Heard::Late => {
                rig.script.set_model("x");
                rig.started("three").await;
                rig.switches("x").await;
            }
            Heard::During | Heard::DuringAPick => {
                rig.script.hold("configure");
                rig.send_and_forget("three");
                rig.configured(2).await;
                rig.switches("x").await;
                rig.look().await;
                rig.script.set_model(model);
                rig.release_all();
                rig.asked(3).await;
            }
        }
        rig.heard().await;
        rig.marks(NONE).await;
        assert_eq!(rig.permissions_told(), expected, "{heard:?}");
        let names = rig.script.names();
        let told = names.iter().rposition(|name| *name == "configure").unwrap();
        // One that nobody can say the model of gets a new connection.
        let to_the_start: &[&str] = match heard {
            Heard::During => &["close", "open", "startTurn"],
            _ => &["startTurn"],
        };
        assert_eq!(&names[told + 1..], to_the_start, "{heard:?}");
        assert_eq!(rig.told_model(), model, "{heard:?}");
        let turn = rig.look().await.turns.pop().unwrap();
        assert_eq!(turn.permission, AskAll, "{heard:?}");

        let change = rig.configure(json!({ "effort": "medium" })).await.unwrap();
        assert_eq!(change.now, ["effort"], "{heard:?}");
        let last = rig.settings_told().pop().unwrap();
        let last = (&*last.model, &*last.effort, last.permission);
        assert_eq!(last, (model, "medium", AskAll), "{heard:?}");
        rig.marks(NONE).await;
    }
}

/// The agent may have the stricter level although its driver didn't say so.
#[tokio::test]
async fn auto_isnt_asked_for_once_a_stricter_level_may_have_been_taken() {
    use Permission::{AskAll, Auto};
    for waits in [true, false] {
        let rig = Rig::at_auto_before(json!({ "permission": "askAll" })).await;
        let (expected, marks) = if waits {
            rig.waits_behind_an_effort().await;
            (vec![Auto, Auto, AskAll], &["effort", "permission"][..])
        } else {
            rig.script.hold("configure");
            rig.send_and_forget("three");
            rig.configured(2).await;
            (vec![Auto, AskAll], LEVEL)
        };
        rig.switches("x").await;
        rig.look().await;
        rig.script.fail("configure", "no answer");
        rig.release_all();
        assert_eq!(rig.page.ended(3).await.0, Outcome::Failed);
        rig.page.phase(Phase::Idle).await;
        rig.marks(marks).await;
        assert_eq!(rig.permissions_told(), expected, "{waits}");

        rig.script.mend("configure");
        rig.started("four").await;
        rig.marks(NONE).await;
        assert_eq!(rig.permissions_told()[expected.len()..], [AskAll]);
    }
}

/// The question waits for its turn while the user picks something stricter.
#[tokio::test]
async fn auto_isnt_asked_for_ahead_of_a_pick_behind_it() {
    use Permission::{AskAll, Auto};
    let rig = Rig::at_auto(Agent::Claude).await;
    rig.script.hold("configure");
    let effort = rig.change(json!({ "effort": "low" }));
    rig.configured(2).await;
    rig.switches("x").await;
    rig.look().await;
    let pick = rig.change(json!({ "permission": "askAll" }));
    rig.changed(2, |patch| patch.permission).await;
    rig.release_all();
    effort.await.unwrap();
    assert_eq!(pick.await.unwrap().now, LEVEL);
    // The switch came during the effort's call, so nobody knows whether that was taken.
    rig.marks(&["effort"]).await;
    assert_eq!(rig.permissions_told(), [Auto, Auto, AskAll]);
}

/// As a page does that sends both along. The switch isn't heard yet.
#[tokio::test]
async fn a_change_that_names_the_known_model_brings_it() {
    let rig = Rig::working().await;
    rig.script.set_model("x");
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m", "effort": "low" }));
    assert_eq!(rig.configured(1).await.model, "m");
    rig.switches("x").await;
    rig.look().await;
    rig.script.set_model("m");
    rig.script.release("configure");
    assert_eq!(pick.await.unwrap().now, ["effort", "model"]);
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("m", "m"));
}

#[tokio::test]
async fn a_pick_of_the_known_model_goes_out_once_the_driver_has_another() {
    let rig = Rig::working().await;
    rig.script.set_model("m");
    let pick = json!({ "model": "m" });
    let told = rig.configure(pick.clone()).await.unwrap();
    assert_eq!(
        (told.now, rig.settings_told().len()),
        (vec!["model".into()], 0)
    );

    // Nobody here has heard of that one.
    rig.script.set_model("x");
    rig.script.hold("configure");
    let pick = rig.change(pick);
    rig.changed(2, |patch| patch.model.clone()).await;
    rig.look().await;
    let told = rig.settings_told();
    let told: Vec<_> = told.iter().map(|told| &*told.model).collect();
    assert_eq!(told, ["m"]);
    rig.script.set_model("m");
    rig.script.release("configure");
    assert_eq!(pick.await.unwrap().now, ["model"]);
    rig.switches("x").await;
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("m", "m"));
}

/// The switch waits for the end of a turn whose plan is being read, and a pick overtakes it.
#[tokio::test]
async fn a_switch_from_before_a_pick_the_driver_took_is_over() {
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.artifact_gate = Some(Arc::clone(&gate)));
    rig.emit(text("p", "The plan.", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    super::until(&rig.host.changed, "the answer", || {
        (!rig.host.world.lock().unwrap().answers.is_empty()).then_some(())
    })
    .await;
    rig.emit(cli_turn(None)).await;
    rig.switches("x").await;
    rig.script.set_model("x");
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m2" }));
    assert_eq!(rig.configured(1).await.model, "m2");
    rig.script.set_model("m2");
    rig.release_all();
    assert_eq!(pick.await.unwrap().now, ["model"]);
    gate.add_permits(9);
    rig.page.ended(1).await;
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("m2", "m2"));

    rig.configure(json!({ "effort": "low" })).await.unwrap();
    let told = rig.configured(2).await;
    assert_eq!((&*told.model, &*told.effort), ("m2", "low"));
    rig.finish(2).await;
    rig.started("two").await;
    assert_eq!(rig.told_model(), "m2");
    assert_eq!(rig.models().await, pair("m2", "m2"));
}

#[tokio::test]
async fn a_switch_heard_during_a_later_call_is_over_too() {
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    let gate = rig.reads_a_plan().await;
    rig.emit(cli_turn(None)).await;
    rig.switches("x").await;
    rig.script.set_model("x");
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m2" }));
    assert_eq!(rig.configured(1).await.model, "m2");
    rig.script.set_model("m2");
    rig.script.release("configure");
    assert_eq!(pick.await.unwrap().now, ["model"]);

    let effort = rig.change(json!({ "effort": "low" }));
    let told = rig.configured(2).await;
    assert_eq!((&*told.model, &*told.effort), ("m2", "low"));
    gate.add_permits(9);
    rig.page.ended(1).await;
    rig.look().await;
    rig.script.release("configure");
    assert_eq!(effort.await.unwrap().now, ["effort"]);
    let found = rig.look().await;
    rig.finish(2).await;
    let told = rig.next_message().await;
    let models = [found.record.model, told, rig.models().await.0];
    let expected = (["m2"; 3].map(String::from), Vec::new());
    assert_eq!((models, found.next_turn), expected);
}

/// The switch waits behind the message whose driver has only just taken it, and which is over by now.
#[tokio::test]
async fn a_switch_kept_for_a_later_call_is_over_too() {
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    rig.finish(1).await;
    let gate = rig.gate_artifacts();
    let sending = rig.on_its_way().await;
    rig.emit(cli_turn(None)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.has_a_plan().await;
    rig.emit(cli_turn(None)).await;
    rig.switches("x").await;
    rig.script.set_model("x");
    rig.script.release("startTurn");
    sending.await.unwrap().unwrap();
    rig.reads_it().await;
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m2" }));
    assert_eq!(rig.configured(1).await.model, "m2");
    rig.script.set_model("m2");
    rig.script.release("configure");
    pick.await.unwrap();

    let effort = rig.change(json!({ "effort": "low" }));
    rig.configured(2).await;
    gate.add_permits(9);
    rig.page.ended(3).await;
    rig.look().await;
    rig.script.release("configure");
    effort.await.unwrap();
    rig.marks(NONE).await;
    assert_eq!(rig.models().await, pair("m2", "m2"));
}

/// The message was sent to plan, and the user lets the agent edit at Auto while its plan is read.
#[tokio::test]
async fn auto_isnt_asked_for_after_a_switch_that_is_over() {
    use Permission::Auto;
    for goes_on in [false, true] {
        let rig = Rig::new(Shape {
            access: Access::Plan,
            ..EDIT
        })
        .await;
        let mut can = fake::capabilities();
        can.permissions.push(Auto);
        rig.host
            .world(|world| world.previews.insert(Agent::Claude, Ok(can)));
        rig.started("one").await;
        let gate = rig.reads_a_plan().await;
        let level = json!({ "access": "edit", "permission": "auto" });
        rig.configure(level).await.unwrap();
        rig.emit(cli_turn(None)).await;
        rig.switches("x").await;
        rig.script.set_model("x");
        rig.script.hold("configure");
        let pick = rig.change(json!({ "model": "m2" }));
        assert_eq!(rig.configured(2).await.model, "m2");
        rig.script.set_model("m2");
        rig.script.release("configure");
        pick.await.unwrap();

        let effort = rig.change(json!({ "effort": "low" }));
        rig.configured(3).await;
        let mut expected = vec![("m", Auto), ("m2", Auto), ("m2", Auto)];
        if goes_on {
            rig.switches("y").await;
            rig.script.set_model("y");
            expected.push(("y", Auto));
        }
        gate.add_permits(9);
        rig.page.ended(1).await;
        rig.marks(NONE).await;
        rig.release_all();
        effort.await.unwrap();
        rig.look().await;
        // Nobody knows whether that was taken with "y", but Auto was.
        rig.marks(if goes_on { &["effort"] } else { NONE }).await;
        let told = rig.settings_told();
        let told: Vec<_> = told.iter().map(|t| (&*t.model, t.permission)).collect();
        assert_eq!(told, expected);
    }
}

/// What happens around a switch of the agent's own. All but `Switch` and `Read` have one order.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Step {
    /// The agent begins a turn of its own and goes to "x".
    Switch,
    /// The driver is told that the user picked "m2".
    Pick,
    /// The driver has it, and hasn't answered yet.
    Taken,
    Answer,
    Second,
    SecondAnswer,
    /// The plan has been read, for which every event waits. When it comes first, none ever does.
    Read,
    /// The agent goes on to "y".
    GoesOn,
    /// The agent's process ends.
    Exit,
    /// The user stops everything.
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum SecondCall {
    None,
    Effort,
    Permission,
    /// Of a tool, which tells the driver no settings.
    Stop,
    /// To a request of the agent's. It tells none either.
    Reply,
}

impl SecondCall {
    /// The driver's call for it.
    fn name(self) -> &'static str {
        match self {
            Self::Stop => "stopItem",
            Self::Reply => "reply",
            _ => "configure",
        }
    }

    /// A page's change. Where nobody knows which permission the agent has, only one that names it
    /// goes out before the next message.
    fn naming(self, mut patch: Value) -> Value {
        if self == Self::Permission {
            patch["permission"] = json!("askAll");
        }
        patch
    }
}

/// Every place of a switch and of the end of the reading.
fn orders(second: SecondCall) -> Vec<Vec<Step>> {
    use Step::{Answer, Pick, Read, Second, SecondAnswer, Switch, Taken};
    let mut calls = vec![Pick, Taken, Answer];
    if second != SecondCall::None {
        calls.extend([Second, SecondAnswer]);
    }
    let put = |step: Step, into: &[Step]| -> Vec<Vec<Step>> {
        let places = (0..=into.len()).map(|at| [&into[..at], &[step], &into[at..]].concat());
        places.collect()
    };
    let switched = put(Switch, &calls);
    switched.iter().flat_map(|one| put(Read, one)).collect()
}

/// What can be seen from outside once everything is answered and heard.
#[derive(Debug, PartialEq)]
struct Named {
    driver: String,
    record: String,
    /// The page shows that the session's model waits for the next message.
    waits: bool,
    /// The model of the turn that the CLI begins next, which is written from `cli_has`.
    cli_has: String,
    /// See `applied_model`.
    applied: String,
    next_change: String,
    next_message: String,
    /// Once that message is with its agent.
    record_then: String,
}

const UNSURE: &str = "unsure";

impl Rig {
    /// The turn that runs ends, and its plan is read until the gate opens.
    async fn reads_a_plan(&self) -> Arc<Semaphore> {
        let gate = self.gate_artifacts();
        self.has_a_plan().await;
        self.reads_it().await;
        gate
    }

    fn gate_artifacts(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        self.host
            .world(|world| world.artifact_gate = Some(Arc::clone(&gate)));
        gate
    }

    async fn has_a_plan(&self) {
        self.emit(text("p", "The plan.", true)).await;
        self.emit(turn_done(Outcome::Done)).await;
    }

    async fn reads_it(&self) {
        super::until(&self.host.changed, "the answer", || {
            (!self.host.world.lock().unwrap().answers.is_empty()).then_some(())
        })
        .await;
    }

    /// The model that comes with a new message. The driver takes what it is told ahead of it.
    async fn next_message(&self) -> String {
        let names = self.script.names();
        let next = |name| names.iter().filter(|one| **one == name).count() + 1;
        let (told, sent) = (next("configure"), next("startTurn"));
        self.script.set_applied(Applied::Now);
        self.script.hold("configure");
        self.send_and_forget("next");
        tokio::select! {
            told = self.configured(told) => {
                self.script.set_model(&told.model);
                self.script.release("configure");
            }
            _ = self.asked(sent) => {}
        }
        self.asked(sent).await;
        self.told_model()
    }

    /// The model in `applied`. A change of the effort can't show it, since it goes out with the
    /// driver's model. A pick of the one that both surely have tells the driver nothing.
    async fn applied_model(&self, second: SecondCall) -> String {
        self.script.set_applied(Applied::Reopen);
        self.release_all();
        for model in ["m", "m2", "x", "y"] {
            self.script.set_model(model);
            let told = self.settings_told().len();
            let pick = second.naming(json!({ "model": model }));
            self.configure(pick).await.unwrap();
            if self.settings_told().len() == told {
                return model.to_string();
            }
        }
        UNSURE.to_string()
    }

    /// Goes through `order`. Says which model the driver has then, and whether it couldn't say
    /// what became of the last settings it was told.
    async fn after(order: &[Step], second: SecondCall) -> (Self, &'static str, bool) {
        let rig = Self::new(PLAN).await;
        let turn = rig.started("one").await;
        if second == SecondCall::Stop {
            rig.emit(tool("t", "running")).await;
        }
        let mut holds = None;
        if order[0] == Step::Read {
            rig.finish(1).await;
        }
        if second == SecondCall::Reply {
            rig.emit(approval("r", None)).await;
        }
        if order[0] != Step::Read {
            holds = Some(rig.reads_a_plan().await);
        }
        for call in ["configure", "stopItem", "reply"] {
            rig.script.hold(call);
        }
        let mut is_closed = false;
        let mut driver = "m";
        let mut answer = None;
        // As Claude's driver: one that comes behind what a call told it leaves that in doubt.
        let (mut has_gone, mut in_part) = (false, false);
        for step in order {
            match step {
                Step::Switch => {
                    (driver, has_gone) = ("x", true);
                    rig.script.set_model(driver);
                    rig.emit(cli_turn(None)).await;
                    rig.switches(driver).await;
                }
                Step::GoesOn => {
                    (driver, has_gone) = ("y", true);
                    rig.script.set_model(driver);
                    rig.switches(driver).await;
                }
                Step::Exit => {
                    rig.emit(exited("")).await;
                    is_closed = true;
                }
                Step::Stop => {
                    rig.handle.stop().await.unwrap();
                    is_closed = true;
                }
                Step::Pick => {
                    let pick = rig.change(json!({ "model": "m2" }));
                    answer = Some(tokio::spawn(async move { pick.await.map(drop).unwrap() }));
                    assert_eq!(rig.configured(1).await.model, "m2");
                }
                Step::Taken => {
                    (driver, has_gone) = ("m2", false);
                    rig.script.set_model(driver);
                }
                Step::Second if second.name() == "configure" => {
                    let change = match second {
                        SecondCall::Effort => json!({ "effort": "low" }),
                        _ => second.naming(json!({})),
                    };
                    let change = rig.change(change);
                    answer = Some(tokio::spawn(async move { change.await.map(drop).unwrap() }));
                    let told = rig.configured(2).await.model;
                    let models = ["m", "m2", "x", "y"].into_iter();
                    driver = models.into_iter().find(|one| *one == told).unwrap();
                    rig.script.set_model(driver);
                    has_gone = false;
                }
                Step::Second => {
                    let (handle, turn) = (rig.handle.clone(), turn.clone());
                    answer = Some(tokio::spawn(async move {
                        if second == SecondCall::Stop {
                            return handle.stop_item(format!("{turn}/t")).await.unwrap();
                        }
                        let option_id = "yes".into();
                        let yes = Reply::Approve { option_id };
                        handle.reply(format!("{turn}/r"), yes).await.unwrap();
                    }));
                    rig.script.called(second.name(), 1).await;
                }
                Step::Answer | Step::SecondAnswer => {
                    if *step == Step::SecondAnswer && second.name() != "configure" {
                        rig.script.release(second.name());
                    } else {
                        in_part = has_gone;
                        rig.script.set_applied(match in_part {
                            true => Applied::InPart,
                            false => Applied::Now,
                        });
                        rig.script.release("configure");
                    }
                    answer.take().unwrap().await.unwrap();
                }
                Step::Read => {
                    if let Some(gate) = holds.take() {
                        gate.add_permits(9);
                        rig.page.ended(1).await;
                    }
                }
            }
            if holds.is_none() && !is_closed {
                rig.look().await;
            }
        }
        (rig, driver, in_part)
    }
}

/// What the session names after `order`, and what it should.
async fn named_after(order: &[Step], second: SecondCall) -> (Named, Named) {
    let (rig, driver, in_part) = Rig::after(order, second).await;
    let now = rig.look().await;
    rig.finish(2).await;
    rig.emit(cli_turn(None)).await;
    let cli_has = rig.models().await.1;
    rig.finish(3).await;
    let next_message = rig.next_message().await;
    let record_then = rig.look().await.record.model;

    // Again, since a message changes what the next change is built on.
    let (rig, ..) = Rig::after(order, second).await;
    let applied = rig.applied_model(second).await;
    rig.script.set_applied(Applied::Now);
    rig.script.set_model(driver);
    let effort = second.naming(json!({ "effort": "medium" }));
    rig.configure(effort).await.unwrap();
    let next_change = rig.settings_told().pop().unwrap().model;
    let found = Named {
        driver: driver.into(),
        record: now.record.model,
        waits: now.next_turn.iter().any(|field| field == "model"),
        cli_has,
        applied,
        next_change,
        next_message,
        record_then,
    };

    let at = |step| order.iter().position(|one| *one == step).unwrap();
    // Nobody can say whether the pick was meant with the switch, so it stays the user's.
    let waits = (at(Step::Taken)..at(Step::Answer)).contains(&at(Step::Switch));
    let last = match at(Step::Taken) < at(Step::Switch) {
        _ if order.contains(&Step::GoesOn) => "y",
        true => "x",
        false => "m2",
    };
    let sessions = if waits { "m2" } else { last };
    let expected = Named {
        driver: last.into(),
        record: sessions.into(),
        waits,
        cli_has: last.into(),
        applied: if in_part { UNSURE } else { last }.into(),
        next_change: last.into(),
        next_message: sessions.into(),
        record_then: sessions.into(),
    };
    (found, expected)
}

/// The orders of `second` after which something names another model than it should.
async fn wrong_after(second: SecondCall, counts: impl Fn(&[Step]) -> bool) -> Vec<String> {
    let mut wrong = Vec::new();
    for order in orders(second).iter().filter(|order| counts(order)) {
        let (found, expected) = named_after(order, second).await;
        if found != expected {
            wrong.push(format!(
                "{second:?} {order:?}\n   found {found:?}\nexpected {expected:?}"
            ));
        }
    }
    wrong
}

/// Whenever the switch is heard, everything names the model that the driver has in the end. Only
/// when the agent switches after its driver took the pick and before that one answers does the pick
/// stay the session's, and waits for the next message.
#[tokio::test]
async fn a_switch_and_a_pick_end_as_they_should_in_every_order() {
    let mut wrong = Vec::new();
    for second in [
        SecondCall::None,
        SecondCall::Effort,
        SecondCall::Permission,
        SecondCall::Stop,
        SecondCall::Reply,
    ] {
        wrong.extend(wrong_after(second, |_| true).await);
    }
    assert!(wrong.is_empty(), "{}:\n{}", wrong.len(), wrong.join("\n"));
}

/// Both are heard during the second call. Only the first is from before the pick.
#[tokio::test]
async fn a_switch_behind_one_that_is_over_counts() {
    use Step::{Answer, GoesOn, Pick, Read, Second, SecondAnswer, Switch, Taken};
    let before = [Switch, Pick, Taken, Answer];
    for second in [SecondCall::Effort, SecondCall::Stop, SecondCall::Reply] {
        for then in [[Second, GoesOn], [GoesOn, Second]] {
            let order = [&before[..], &then, &[Read, SecondAnswer]].concat();
            let (found, expected) = named_after(&order, second).await;
            assert_eq!(found, expected, "{second:?} {then:?}");
        }
    }
}

#[tokio::test]
async fn a_pick_outlives_a_connection_that_ends_in_a_later_call() {
    use Step::{Answer, Exit, Pick, Read, Second, Stop, Switch, Taken};
    for second in [SecondCall::Effort, SecondCall::Stop] {
        for end in [Exit, Stop] {
            for is_heard in [true, false] {
                if !is_heard && end == Stop && second != SecondCall::Stop {
                    // While a plan is read, only a tool in the background lets a Stop end it.
                    continue;
                }
                let then = if is_heard { [Read, end] } else { [end, Read] };
                let order = [&[Switch, Pick, Taken, Answer, Second][..], &then].concat();
                let (rig, ..) = Rig::after(&order, second).await;
                let case = format!("{second:?} {then:?}");
                rig.script.called("close", 1).await;
                rig.page.phase(Phase::Idle).await;
                assert_eq!(rig.logged().record.model, "m2", "{case}");
                rig.started("two").await;
                assert_eq!(rig.told_model(), "m2", "{case}");
                assert_eq!(rig.models().await, pair("m2", "m2"), "{case}");
            }
        }
    }
}

/// The driver says no to the pick or hears nothing of it, and nobody here knows yet of the switch
/// from before. After no answer it can want a new connection for the next message.
#[tokio::test]
async fn a_pick_that_fails_ahead_of_a_switch_goes_with_the_next_message() {
    for (how, then) in [("refused", Applied::Now), ("no answer", Applied::Reopen)] {
        let rig = Rig::new(PLAN).await;
        rig.started("one").await;
        let gate = rig.reads_a_plan().await;
        rig.emit(cli_turn(None)).await;
        rig.switches("x").await;
        rig.script.set_model("x");
        rig.script.hold("configure");
        rig.script.fail("configure", how);
        let pick = rig.change(json!({ "model": "m2" }));
        assert_eq!(rig.configured(1).await.model, "m2", "{how}");
        rig.script.release("configure");
        assert_eq!(pick.await.unwrap().next_turn, ["model"], "{how}");
        assert_eq!(rig.logged().record.model, "m2", "{how}");

        gate.add_permits(9);
        rig.page.ended(1).await;
        let found = rig.look().await;
        assert_eq!(found.record.model, "m2", "{how}");
        assert_eq!(found.next_turn, ["model"], "{how}");
        // The next turn of the agent's own has the model that its driver has.
        rig.finish(2).await;
        rig.emit(cli_turn(None)).await;
        assert_eq!(rig.models().await, pair("m2", "x"), "{how}");
        rig.finish(3).await;

        rig.script.mend("configure");
        rig.script.set_applied(then);
        rig.send_and_forget("two");
        assert_eq!(rig.configured(2).await.model, "m2", "{how}");
        rig.script.set_model("m2");
        rig.script.release("configure");
        rig.asked(2).await;
        assert_eq!(rig.told_model(), "m2", "{how}");
        let names = rig.script.names();
        let opened = names.iter().filter(|name| **name == "open").count();
        assert_eq!(opened, if then == Applied::Now { 1 } else { 2 });
        rig.heard().await;
        assert_eq!(rig.models().await, pair("m2", "m2"), "{how}");
    }
}

/// The same where every event is heard at once, and no other call follows.
#[tokio::test]
async fn a_switch_heard_at_once_and_a_pick_end_as_they_should() {
    let is_heard_at_once = |order: &[Step]| order[0] == Step::Read;
    let wrong = wrong_after(SecondCall::None, is_heard_at_once).await;
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[tokio::test]
async fn of_two_switches_in_a_row_the_last_one_counts() {
    // While a message is prepared.
    let rig = Rig::working().await;
    rig.finish(1).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.instructed_for = None;
        world.prepare_gate = Some(Arc::clone(&gate));
    });
    rig.send_and_forget("two");
    rig.is_preparing().await;
    rig.script.set_model("y");
    rig.switches("x").await;
    rig.switches("y").await;
    rig.look().await;
    gate.add_permits(9);
    rig.asked(2).await;
    rig.heard().await;
    rig.marks(NONE).await;
    assert_eq!(rig.told_model(), "y");
    assert_eq!(rig.models().await.0, "y");
    assert_eq!(rig.settings_told(), []);

    // While the connection opens, which hears the second one before or behind that.
    for is_late in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.script.hold("open");
        rig.send_and_forget("one");
        rig.script.called("open", 1).await;
        rig.script.set_model("y");
        rig.switches("x").await;
        if !is_late {
            rig.switches("y").await;
        }
        rig.look().await;
        rig.script.release("open");
        rig.asked(1).await;
        if is_late {
            rig.switches("y").await;
        }
        rig.heard().await;
        rig.marks(NONE).await;
        assert_eq!(rig.told_model(), "y", "{is_late}");
        assert_eq!(rig.models().await.0, "y", "{is_late}");
    }
}

/// The agent goes on to a third model while its driver asks for Auto with the second.
#[tokio::test]
async fn auto_is_asked_for_once_more_after_a_switch_during_that() {
    for never_sure in [false, true] {
        let rig = Rig::at_auto(Agent::Claude).await;
        rig.script.hold("configure");
        if never_sure {
            rig.script.set_applied(Applied::InPart);
        }
        rig.script.set_model("x");
        rig.switches("x").await;
        assert_eq!(rig.configured(2).await.model, "x");
        rig.script.set_model("y");
        rig.switches("y").await;
        rig.look().await;
        rig.release_all();
        let told = rig.configured(3).await;
        assert_eq!((&*told.model, told.permission), ("y", Permission::Auto));
        rig.look().await;
        rig.look().await;
        assert_eq!(rig.settings_told().len(), 3, "not in a circle");
        rig.marks(if never_sure { LEVEL } else { NONE }).await;
        let may = rig.call(Agent::Codex, "X").await;
        assert_eq!(may.is_err(), never_sure);
    }
}

/// Nobody knows what became of the pick when that is asked, and the driver has a third model by then.
#[tokio::test]
async fn auto_is_asked_for_with_the_drivers_own_model_behind_an_unsure_pick() {
    let rig = Rig::at_auto(Agent::Claude).await;
    rig.script.hold("configure");
    let pick = rig.change(json!({ "model": "m2" }));
    rig.configured(2).await;
    rig.switches("x").await;
    rig.look().await;
    rig.script.set_model("y");
    rig.script.release("configure");
    assert_eq!(pick.await.unwrap().next_turn, ["model"]);
    let told = rig.configured(3).await;
    assert_eq!((&*told.model, told.permission), ("y", Permission::Auto));
    rig.release_all();
    rig.switches("y").await;
    rig.marks(&["model"]).await;
    assert_eq!(rig.models().await.0, "m2");
}

/// As after a restart: no list names the model that Claude went to, and nothing is remembered. The
/// abilities have to offer what the open was accepted for, or the turn is refused all the same.
#[tokio::test]
async fn a_session_at_auto_opens_again_with_the_model_claude_went_to() {
    let lacks = "Claude Code can't run this session at “Auto”.";
    for (kind, model, version, error) in [
        ("switches", UNLISTED, "2.9.70", None),
        // Its list has no Auto at all. The session offers it all the same (`previews` below) as long
        // as the app's own look at the models hasn't answered.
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

/// What the history tells Claude in place of such a message, and behind that when it changed files.
/// Another agent finds the first one behind the message.
const FLAGGED: &str = "(Claude's safety check stopped this message, so it was not answered)";
const CHANGED: &str = "(Files were changed before that.)";

/// Claude says so before the turn is over, and can go on after it.
fn flagged_now() -> DriverEvent {
    let why = Withheld::Flagged;
    DriverEvent::Withheld { why }
}

/// How a turn ends whose message the safety check stopped.
fn declined() -> [DriverEvent; 2] {
    let mut end = turn_done(Outcome::Failed);
    if let DriverEvent::TurnDone { error, .. } = &mut end {
        *error = Some("No pineapple".into());
    }
    [flagged_now(), end]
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

/// What another agent is told of "two" of `after_a_flagged_one`.
fn told_in_full() -> String {
    let files = "(This message came with files that you don't have: pineapple.png)";
    let words = WORDS.replacen('\n', &format!("\n{files}\n"), 1);
    format!("### Turn 2\n{words}\n{FLAGGED}\nUser: a pineapple too\nAgent: (wrote a plan) T")
}

/// `with_a_word_everywhere`, as it is told.
const WORDS: &str = "User: buy a pineapple\n\
    User, on `pineapple.rs`, line 1: a pineapple here\nIssue: No pineapple (pineapple#77)";

impl Rig {
    /// What a side chat of `reader`'s is told that was opened at `turn_id`. It reads the log.
    fn hears(&self, reader: Agent, turn_id: &str) -> String {
        let (turns, asks, _) = fork::turns_until(&self.root.path().join("s1"), turn_id);
        let record = self.logged().record;
        match digest::build(&record, reads(reader), &turns, None, &asks).unwrap() {
            ContextBlock::Digest { body, .. } => body.split_once("\n\n").unwrap().1.to_string(),
            other => panic!("{other:?}"),
        }
    }

    /// The first message of a copy or a side chat made from `forked`, which `agent` works in, and
    /// what it is told with it.
    async fn copied(self, forked: fork::Forked, kind: ForkKind, agent: Agent) -> String {
        let access = Some(Access::Plan);
        let mut record = forked
            .record(
                &input(kind, ForkWorkspace::Share, access),
                "copy".into(),
                7,
                None,
            )
            .unwrap();
        let conversation = record.conversations.remove(&Agent::Claude).unwrap();
        let script = Script::register(&conversation.id);
        (record.agent, record.conversations) = (agent, [(agent, conversation)].into());
        let dir = self.root.path().join("copy");
        forked.create(&dir, &record).await.unwrap();
        // The parent goes on beside it.
        let Rig { root, handle, .. } = self;
        let copied = Rig::at(root, script, "copy").await;
        copied.tells_the_real_history();
        copied.started("next").await;
        handle.shutdown().await;
        copied.history(1).await.1
    }
}

fn is_silent(text: &str) {
    for word in ["pineapple", "The plan.", "Files touched"] {
        assert!(!text.contains(word), "{word}: {text}");
    }
}

#[tokio::test]
async fn a_flagged_message_is_told_to_another_agent_in_full() {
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
        assert!(
            text.contains("## The latest plan: T\n```\nThe plan.\n"),
            "{text}"
        );
        let told = format!(
            "### Turn 1\nUser: one\n\n{}\n\n### Turn 3\nUser: three\n\n\
             Files touched:\n- pineapple.rs (edited)",
            told_in_full()
        );
        assert!(text.ends_with(&told), "{text}");

        // Claude is told what the other one answered, and none of what that one was told.
        codex.emit(super::text("c", "Use an orange", true)).await;
        codex.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(if reopens { 2 } else { 4 }).await;
        rig.page.phase(Phase::Idle).await;
        rig.configure(json!({ "agent": "claude" })).await.unwrap();
        let expected =
            "### Turn 4\nUser: four\nHistory: Earlier in this session\nAgent: Use an orange";
        assert_eq!(rig.tells_next().await, expected);
    }
}

/// Its old one is gone, and with it what it had of the message. The user can have picked another agent
/// for the message after this one.
#[tokio::test]
async fn a_new_conversation_of_claudes_is_told_the_line() {
    for (changes_files, picks) in [(true, false), (false, false), (true, true)] {
        let rig = Rig::after_a_flagged_one(EDIT, changes_files).await;
        let rig = rig.over_again().await;
        let reason = "gone".to_string();
        rig.script
            .during("open", vec![DriverEvent::Fresh { reason }]);
        let mut expected = format!("### Turn 1\nUser: one\n\n{}", line_of(2));
        if changes_files {
            expected += &format!("\n{CHANGED}");
        }
        if picks {
            rig.script.hold("open");
            rig.send_and_forget("next");
            rig.script.called("open", 2).await;
            let codex = json!({ "agent": "codex" });
            rig.configure(codex).await.unwrap();
            rig.script.release("open");
            assert_eq!(rig.history(3).await.1, expected);
        } else {
            assert_eq!(rig.tells_next().await, expected);
        }
    }
}

/// It tries again, and that attempt breaks off with half an answer.
#[tokio::test]
async fn a_message_whose_second_attempt_breaks_off_stays_flagged() {
    let message = "declined, tried again and gone";
    let rig = Rig::new(EDIT).await;
    rig.tells_the_real_history();
    let launch = look_launch("cli", rig.root.path());
    rig.host.world(|world| world.claude = Some(launch));
    rig.send_and_forget(message);
    assert_eq!(rig.page.ended(1).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.held_back_turns(), [Some(Withheld::Flagged)]);
    rig.host.world(|world| world.claude = None);
    // Claude had nothing before it, so it starts anew.
    assert_eq!(rig.tells_next().await, line_of(1));
    rig.finish(2).await;
    let codex = Script::register("codex-second-attempt");
    rig.switch_to("codex-second-attempt").await;
    rig.send("three").await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    let told = format!(
        "### Turn 1\nUser: {message}\n{FLAGGED}\n\n\
         ### Turn 2\nUser: next\nHistory: Earlier in this session"
    );
    assert!(text.ends_with(&told), "{text}");
}

/// The attempt that ended the turn is what the queue waits for, and the message was flagged.
#[tokio::test]
async fn a_flagged_message_can_end_at_the_usage_limit() {
    let rig = Rig::that_goes_back().await;
    let one = rig.turned("one").await;
    rig.started("a pineapple").await;
    rig.later("later").await;
    let limit = DriverEvent::Note {
        code: "limit".into(),
        text: "Claude's usage limit was reached.".into(),
    };
    for event in [flagged_now(), limit, turn_done(Outcome::Failed)] {
        rig.emit(event).await;
    }
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.logged().paused, Some(Paused::Limit));
    assert_eq!(rig.held_back_turns(), [None, Some(Withheld::Flagged)]);
    assert_eq!(rig.memory(), memory("c2", &one));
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

    // Another agent that works there is told all of it.
    for kind in [ForkKind::Fork, ForkKind::Side] {
        let rig = Rig::after_a_flagged_one(PLAN, false).await;
        let forked = match kind {
            ForkKind::Side => rig.handle.side(None).await.unwrap(),
            _ => rig.handle.fork(None).await.unwrap(),
        };
        let told = rig.copied(forked, kind, Agent::Codex).await;
        let end = "\n\nFiles touched:\n- pineapple.rs (edited)";
        let expected = format!("### Turn 1\nUser: one\n\n{}{end}", told_in_full());
        assert_eq!(told, expected, "{kind:?}");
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

/// The agent goes on after it, and then the user stops.
#[tokio::test]
async fn a_mark_that_was_taken_back_counts_no_more() {
    let taken_back = || vec![flagged_now(), DriverEvent::NotWithheld];
    let again = || [taken_back(), vec![flagged_now()]].concat();
    for in_a_call in [true, false] {
        for (events, mark) in [(taken_back(), None), (again(), Some(Withheld::Flagged))] {
            let rig = Rig::stopped_ahead_of(in_a_call, events).await;
            assert_eq!(
                rig.held_back_turns(),
                [None, mark],
                "in a call: {in_a_call}"
            );
        }
    }

    // The same where the actor has heard both by then.
    let rig = Rig::that_goes_back().await;
    rig.turned("one").await;
    let two = rig.started("a pineapple").await;
    rig.heard().await;
    let marks = [None, Some(Withheld::Flagged)];
    for (event, marks) in [
        (flagged_now(), marks),
        (DriverEvent::NotWithheld, [None; 2]),
    ] {
        rig.emit(event).await;
        rig.look().await;
        assert_eq!(rig.held_back_turns(), marks);
        assert_eq!(rig.logged().turns[1].outcome, None, "it goes on");
    }
    rig.handle.stop().await.unwrap();
    rig.host.fire(Timer::StopGrace).await;
    assert_eq!(rig.page.ended(2).await.0, Outcome::Stopped);
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.held_back_turns(), [None, None]);
    assert_eq!(rig.memory(), memory("c1", &two));
}

/// None of these waits for what the agent's driver says at the turn's end.
#[tokio::test]
async fn a_turn_cut_off_after_the_refusal_is_flagged_all_the_same() {
    for how in ["no answer to the Stop", "gone", "quit", "quit after a Stop"] {
        let rig = Rig::that_goes_back().await;
        let one = rig.turned("one").await;
        let two = rig.started("a pineapple").await;
        rig.emit(flagged_now()).await;
        rig.look().await;
        let quits = how.starts_with("quit");
        if how.contains("Stop") {
            rig.handle.stop().await.unwrap();
        }
        match how {
            "gone" => rig.emit(exited("")).await,
            "no answer to the Stop" => rig.host.fire(Timer::StopGrace).await,
            _ => {}
        }
        if !quits {
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        let rig = rig.over_again().await;
        let last = rig.logged().turns.pop().unwrap();
        let outcome = match how.contains("Stop") {
            true => Outcome::Stopped,
            false => Outcome::Failed,
        };
        let ended = (last.withheld, last.outcome);
        assert_eq!(ended, (Some(Withheld::Flagged), Some(outcome)), "{how}");
        // A quit waits for no move.
        let (memory_is, told) = match quits {
            true => (memory("c1", &two), String::new()),
            false => (memory("c2", &one), line_of(2)),
        };
        assert_eq!(rig.memory(), memory_is, "{how}");
        assert_eq!(rig.tells_next().await, told, "{how}");
    }
}

/// With Claude's own driver, from its lines to the log.
#[tokio::test]
async fn claudes_driver_marks_the_turn_before_its_end() {
    for how in ["stop", "gone", "quit"] {
        let rig = Rig::new(EDIT).await;
        let launch = look_launch("cli", rig.root.path());
        rig.host.world(|world| world.claude = Some(launch));
        let gone = how == "gone";
        let text = if gone {
            "declined and gone"
        } else {
            "declined and waits"
        };
        rig.send_and_forget(text);
        let is_marked = |event: &SessionEvent| match event {
            SessionEvent::TurnStarted { turn } => turn.withheld,
            _ => None,
        };
        rig.page.see("the mark", 1, is_marked).await;
        if how == "stop" {
            rig.handle.stop().await.unwrap();
            rig.host.fire(Timer::StopGrace).await;
        }
        if how == "quit" {
            rig.handle.shutdown().await;
        } else {
            rig.page.ended(1).await;
            rig.page.phase(Phase::Idle).await;
            // It had nothing before that message.
            assert_eq!(rig.memory(), (None, None), "{how}");
        }
        assert_eq!(rig.held_back_turns(), [Some(Withheld::Flagged)], "{how}");
        rig.handle.shutdown().await;
    }
}

/// Only the refusal names the steer, and the process is gone before any result.
#[tokio::test]
async fn a_steer_that_claude_refused_was_read() {
    let rig = Rig::new(EDIT).await;
    let launch = look_launch("cli", rig.root.path());
    rig.host.world(|world| world.claude = Some(launch));
    rig.send_and_forget("wait");
    let is_answered = |event: &SessionEvent| match event {
        SessionEvent::ItemUpserted { item, .. } => matches!(item, Item::Text { .. }).then_some(()),
        _ => None,
    };
    rig.page.see("an answer", 1, is_answered).await;
    let sent = rig.send("declined unnamed and gone").await;
    assert_eq!(sent, Sent::Steered);
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    let logged = rig.logged();
    let turn = &logged.turns[0];
    assert_eq!(turn.withheld, Some(Withheld::Flagged));
    let steer = turn.items.iter().find_map(|item| match item {
        Item::Steer { state, .. } => Some(*state),
        _ => None,
    });
    assert_eq!(steer, Some(SteerState::Read));
    assert_eq!(logged.queue, []);
    assert_eq!(rig.memory().1.as_ref(), Some(&turn.id), "no going back");
    rig.handle.shutdown().await;
}

/// Claude can begin a turn by itself before the connection is there for ours.
#[tokio::test]
async fn a_turn_flagged_while_the_connection_opens_is_marked() {
    let rig = Rig::new(EDIT).await;
    rig.script.hold("open");
    rig.send_and_forget("one");
    rig.script.called("open", 1).await;
    for event in [cli_turn(Some("woke")), flagged_now(), exited("")] {
        rig.emit(event).await;
    }
    // Ours goes back to the queue first.
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    let turns = rig.logged().turns;
    let own = turns.iter().find(|turn| turn.trigger == Trigger::Agent);
    assert_eq!(own.unwrap().withheld, Some(Withheld::Flagged));
    rig.script.release("open");
}

/// The user stops while a call is under way, and the connection takes its time to close.
#[tokio::test]
async fn a_mark_that_nobody_had_heard_is_in_the_log_at_once() {
    for (events, mark) in [
        (vec![flagged_now()], Some(Withheld::Flagged)),
        (vec![flagged_now(), DriverEvent::NotWithheld], None),
    ] {
        let rig = Rig::after_one().await;
        rig.script.hold("startTurn");
        rig.script.hold("close");
        rig.send_and_forget("a pineapple");
        rig.asked(2).await;
        rig.look().await;
        // The actor doesn't run between these lines.
        for event in events {
            rig.emit(event).await;
        }
        rig.handle.stop().await.unwrap();
        rig.script.called("close", 1).await;
        rig.handle.side(None).await.unwrap();
        let two = rig.logged().turns.pop().unwrap();
        assert_eq!((two.outcome, two.withheld), (None, mark));
        rig.script.release("close");
        rig.page.ended(2).await;
        assert_eq!(rig.held_back_turns(), [None, mark]);
    }
}

/// What the driver had said of the turn's work when the connection was given up.
#[tokio::test]
async fn work_that_nobody_had_heard_of_keeps_the_agents_memory() {
    let in_front = || vec![DriverEvent::EndedInFront];
    let told = || {
        let report = text("w", "The report", true);
        vec![cli_turn(Some("woke")), report, turn_done(Outcome::Done)]
    };
    for (what, hears, forgets, is_kept_later) in [
        ("words", vec![text("h", "Half", true)], true, false),
        ("a tool", vec![tool("t", "done")], false, true),
        ("a tool that runs", vec![tool("t", "running")], false, true),
        ("a plan", vec![plan_item()], false, true),
        ("a steer", Vec::new(), false, true),
        ("a turn in front", in_front(), false, false),
        ("a turn in front, told", told(), false, false),
    ] {
        let rig = Rig::that_goes_back().await;
        let one = rig.turned("one").await;
        let two = rig.started("a pineapple").await;
        rig.heard().await;
        let mut hears = hears;
        if what == "a steer" {
            let item_id = rig.steered("a word").await;
            hears.push(DriverEvent::SteerRead { item_id });
        }
        rig.look().await;
        rig.handle.stop().await.unwrap();
        rig.script.called("interrupt", 1).await;
        rig.host.armed(Timer::StopGrace).await;
        rig.look().await;
        // The actor doesn't run between these lines.
        for event in hears.into_iter().chain([flagged_now()]) {
            rig.emit(event).await;
        }
        rig.host.fire(Timer::StopGrace).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        let expected = match forgets {
            true => memory("c2", &one),
            false => memory("c1", &two),
        };
        assert_eq!(rig.memory(), expected, "{what}");
        assert_eq!(rig.logged().queue, [], "{what}: nobody gets it again");
        if is_kept_later {
            // The turn itself says so from then on.
            rig.flagged().await;
            assert_eq!(rig.went_to(), Vec::<String>::new(), "{what}");
        }
    }
}

/// Claude goes to another model and takes back what the page already shows, and the connection is
/// given up before anybody hears of it.
#[tokio::test]
async fn words_taken_back_right_before_a_stop_are_gone() {
    for (in_a_call, is_flagged) in [(true, false), (true, true), (false, false), (false, true)] {
        let case = format!("in a call: {in_a_call}, flagged: {is_flagged}");
        let rig = Rig::that_goes_back().await;
        let one = rig.started("one").await;
        rig.emit(native("c1", false)).await;
        rig.emit(text("old", "Yes", true)).await;
        let native_id = "n1".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        rig.finish(1).await;
        if in_a_call {
            rig.script.hold("startTurn");
        }
        rig.send_and_forget("two");
        let two = rig.asked(2).await;
        rig.emit(text("h", "Half a pineapple", true)).await;
        rig.look().await;
        if !in_a_call {
            rig.handle.stop().await.unwrap();
            rig.script.called("interrupt", 1).await;
            rig.host.armed(Timer::StopGrace).await;
            rig.look().await;
        }
        // The actor doesn't run between these lines.
        for event in [
            text("new", "A whole pineapple", true),
            text("new", "", true),
            text("old", "", true),
            text("h", "", true),
        ] {
            rig.emit(event).await;
        }
        if is_flagged {
            rig.emit(flagged_now()).await;
        }
        match in_a_call {
            true => rig.handle.stop().await.unwrap(),
            false => rig.host.fire(Timer::StopGrace).await,
        }
        assert_eq!(rig.page.ended(2).await, (Outcome::Stopped, None), "{case}");
        rig.page.phase(Phase::Idle).await;
        // They are no work that it would lose with the turn.
        let expected = match is_flagged {
            true => memory("c2", &one),
            false => memory("c1", &two),
        };
        assert_eq!(rig.memory(), expected, "{case}");
        let left = [vec!["Yes".to_string()], vec![String::new()]];
        let page = Box::new(TestPage::new());
        let shown = rig.handle.open(99, page).await.unwrap();
        assert_eq!(said_in(&shown.turns), left, "{case}");

        let rig = rig.over_again().await;
        assert_eq!(said_in(&rig.logged().turns), left, "{case}");
        let id = format!("codex-taken-back-{in_a_call}-{is_flagged}");
        let codex = Script::register(&id);
        rig.switch_to(&id).await;
        rig.send_and_forget("three");
        let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
            unreachable!()
        };
        assert!(text.contains("### Turn 2\nUser: two\n"), "{case}: {text}");
        is_silent(&text);
    }
}

/// The texts of each turn.
fn said_in(turns: &[Turn]) -> Vec<Vec<String>> {
    let of_turn = |turn: &Turn| {
        let said = turn.items.iter().filter_map(|item| match item {
            Item::Text { text, .. } => Some(text.clone()),
            _ => None,
        });
        said.collect()
    };
    turns.iter().map(of_turn).collect()
}

/// A step of an earlier turn's in the background says nothing of this one, and is over by then.
#[tokio::test]
async fn an_earlier_turns_step_that_nobody_had_heard_of_stays_unheard() {
    let rig = Rig::that_goes_back().await;
    rig.started("one").await;
    rig.emit(tool("bg", "running")).await;
    rig.finish(1).await;
    rig.started("a pineapple").await;
    rig.heard().await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.host.armed(Timer::StopGrace).await;
    rig.look().await;
    // The actor doesn't run between these lines.
    for event in [tool("bg", "running"), flagged_now()] {
        rig.emit(event).await;
    }
    rig.host.fire(Timer::StopGrace).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let logged = serde_json::to_value(rig.logged().turns).unwrap();
    let steps = |turn: usize| logged[turn]["items"].as_array().unwrap().clone();
    let bg: Vec<_> = steps(0)
        .into_iter()
        .filter(|i| i["type"] == "tool")
        .collect();
    assert_eq!(bg.len(), 1);
    assert_ne!(bg[0]["status"], "running", "{bg:?}");
    assert!(steps(1).iter().all(|item| item["type"] != "tool"));
}

/// A turn of the CLI's own that ended before ours began, and that only its driver knew of.
#[tokio::test]
async fn a_turn_that_ended_in_front_keeps_the_agents_memory() {
    let rig = Rig::that_goes_back().await;
    rig.turned("one").await;
    let events = vec![text("w", "Good", true), DriverEvent::EndedInFront];
    let two = rig.stops_after(Trigger::User, events).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), memory("c1", &two));
    assert_eq!(rig.closed(), 0);
}

/// The app was killed. Nobody knows whether the message was answered in the end.
#[tokio::test]
async fn a_mark_outlives_a_crash() {
    let rig = Rig::new(EDIT).await;
    rig.turned("one").await;
    let goal = json!({ "text": "A pineapple", "state": "active" });
    rig.configure(json!({ "goal": goal })).await.unwrap();
    rig.asked(2).await;
    rig.emit(flagged_now()).await;
    rig.look().await;
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join("s1")).unwrap();
    for file in std::fs::read_dir(rig.root.path().join("s1")).unwrap() {
        let file = file.unwrap();
        if file.path().extension().is_some_and(|kind| kind == "jsonl") {
            std::fs::copy(file.path(), root.path().join("s1").join(file.file_name())).unwrap();
        }
    }
    let after = Rig::over(root, rig.script.clone()).await;
    let standing = after.host.world(|world| world.standings.last().cloned());
    let shown = standing.unwrap().summary.last.unwrap().outcome;
    assert_eq!(shown, Outcome::Failed, "nobody drives it yet");
    after.configure(json!({ "effort": "low" })).await.unwrap();
    let session = after.logged();
    let last = session.turns.last().unwrap();
    let ended = (last.withheld, last.outcome);
    let expected = (Some(Withheld::Flagged), Some(Outcome::Failed));
    assert_eq!(ended, expected);
    // As after a quit: neither the turn nor its goal goes on, with whichever agent.
    let goal = session.record.goal.unwrap();
    let ended = (goal.state, goal.why);
    assert_eq!(ended, (GoalState::Stopped, Some(GoalWhy::Failed)));
    assert!(after.handle.go_on().await.is_err());
}

/// The driver can find it long before the turn ends, while the connection closes.
#[tokio::test]
async fn a_hooks_mark_is_in_the_log_while_the_turn_still_runs() {
    let rig = Rig::new(PLAN).await;
    rig.tells_the_real_history();
    rig.turned("one").await;
    let two = rig.started("a pineapple").await;
    let [why, _] = held_back(Outcome::Failed);
    rig.emit(why).await;
    rig.look().await;
    let running = rig.logged().turns.pop().unwrap();
    assert_eq!(
        (running.withheld, running.outcome),
        (Some(Withheld::Hook), None)
    );
    for reader in [Agent::Claude, Agent::Codex] {
        let told = rig.hears(reader, &two);
        assert!(told.contains(HELD_BACK), "{told}");
        is_silent(&told);
    }
    // After a crash it ends as held back, not as cut off.
    let after = rig.crashed(usize::MAX).await;
    after.configure(json!({ "effort": "low" })).await.unwrap();
    let last = after.logged().turns.pop().unwrap();
    let ended = (last.withheld, last.outcome);
    assert_eq!(ended, (Some(Withheld::Hook), Some(Outcome::Failed)));
}

/// A side chat reads the turn that still runs in the log, whenever it was opened.
#[tokio::test]
async fn a_side_chat_beside_a_flagged_turn_is_told_the_line() {
    let (after, before) = ("opened after it", "opened before it");
    for (case, agent) in [
        (after, Agent::Claude),
        (before, Agent::Claude),
        ("answered after all", Agent::Claude),
        (after, Agent::Codex),
        (before, Agent::Codex),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.turned("one").await;
        rig.started("a pineapple").await;
        rig.emit(text("h", "Half a pineapple", true)).await;
        rig.emit(tool("pineapple", "running")).await;
        rig.emit(approval("pineapple?", None)).await;
        let forked = async || rig.handle.side(None).await.unwrap();
        let before = match case {
            "opened before it" => Some(forked().await),
            _ => None,
        };
        rig.emit(flagged_now()).await;
        rig.look().await;
        if case == "answered after all" {
            rig.emit(DriverEvent::NotWithheld).await;
            rig.look().await;
        }
        let forked = match before {
            Some(forked) => forked,
            None => forked().await,
        };
        let turns = rig.copied(forked, ForkKind::Side, agent).await;
        let line = match case {
            "answered after all" => String::new(),
            _ => format!("{FLAGGED}\n"),
        };
        let one = "### Turn 1\nUser: one\n\n";
        if line.is_empty() || agent == Agent::Codex {
            let start =
                format!("{one}### Turn 2\nUser: a pineapple\n{line}Agent: Half a pineapple");
            assert!(turns.starts_with(&start), "{turns}");
            assert!(turns.contains("Waiting for the user's answer: "), "{turns}");
        } else {
            assert_eq!(turns, format!("{one}{}", line_of(2)), "{case}");
        }
        assert_eq!(turns.ends_with("(not finished yet)"), line.is_empty());
    }
}

impl Rig {
    /// The turn that read each steer in the log, when it isn't the one it stands in.
    fn read_in(&self) -> Vec<Option<String>> {
        let steers = steers_in(&self.logged().turns).into_iter();
        steers.map(|(_, read_in)| read_in).collect()
    }

    /// The same session as after a crash that left the first `kept` lines of its log.
    async fn crashed(&self, kept: usize) -> Self {
        let root = tempfile::tempdir().unwrap();
        let (from, to) = (self.root.path().join("s1"), root.path().join("s1"));
        std::fs::create_dir(&to).unwrap();
        let log = std::fs::read_to_string(from.join("log.jsonl")).unwrap();
        let lines: Vec<&str> = log.lines().take(kept).collect();
        std::fs::write(to.join("log.jsonl"), lines.join("\n") + "\n").unwrap();
        let rig = Self::over(root, self.script.clone()).await;
        rig.tells_the_real_history();
        rig
    }

    /// The turn "one", and the CLI's own that it began with the messages it still held then: one
    /// with that word everywhere, and "more" too when there are two. Gives the ids of both turns.
    async fn that_holds(messages: usize) -> (Self, String, String) {
        let rig = Self::new(PLAN).await;
        rig.tells_the_real_history();
        let one = rig.started("one").await;
        rig.emit(native("c1", false)).await;
        let sent = rig
            .handle
            .send(with_a_word_everywhere(), Delivery::Auto, None);
        assert_eq!(sent.await.unwrap(), Sent::Steered);
        let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
            unreachable!()
        };
        let mut ids = vec![item_id];
        if messages > 1 {
            ids.push(rig.steered("more pineapple").await);
        }
        rig.emit(text("a", "Yes", true)).await;
        let native_id = "n1".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        let ids: Vec<_> = ids.iter().map(String::as_str).collect();
        rig.emit(done_holding(&ids)).await;
        rig.page.ended(1).await;
        rig.emit(started_with(&ids)).await;
        rig.look().await;
        let two = rig.logged().turns.pop().unwrap().id;
        (rig, one, two)
    }

    /// The second turn ends, flagged.
    async fn declines(&self) {
        for event in declined() {
            self.emit(event).await;
        }
        self.page.ended(2).await;
        self.page.phase(Phase::Idle).await;
    }
}

fn steers_in(turns: &[Turn]) -> Vec<(SteerState, Option<String>)> {
    let items = turns.iter().flat_map(|turn| &turn.items);
    let steers = items.filter_map(|item| match item {
        Item::Steer { state, read_in, .. } => Some((*state, read_in.clone())),
        _ => None,
    });
    steers.collect()
}

/// The turn "one" of `that_holds`, as it is told with the message in it and without.
fn one_with(words: &str) -> String {
    format!("### Turn 1\nUser: one{words}\nAgent: Yes")
}

/// Its words stand in the turn before, which was answered.
#[tokio::test]
async fn a_held_message_is_left_out_once_its_own_turn_is_flagged() {
    let words = format!("\n{WORDS}");
    let (with, without) = (one_with(&words), one_with(""));
    let (rig, one, two) = Rig::that_holds(1).await;
    let runs = "### Turn 2\n(not finished yet)";
    let hears = |reader, words: &str, second: &str| {
        assert_eq!(rig.hears(reader, &two), format!("{words}\n\n{second}"));
        // Up to there nobody had read it.
        assert_eq!(rig.hears(reader, &one), without, "the turn before alone");
        assert_eq!(rig.read_in(), [Some(two.clone())]);
    };
    hears(Agent::Claude, &with, runs);
    let line = line_of(2);
    for _ in 0..2 {
        rig.emit(flagged_now()).await;
        rig.look().await;
        hears(Agent::Claude, &without, &line);
        hears(Agent::Codex, &with, &line);
        // It is answered after all.
        rig.emit(DriverEvent::NotWithheld).await;
        rig.look().await;
        assert_eq!(rig.held_back_turns(), [None, None]);
        hears(Agent::Claude, &with, runs);
    }
    rig.declines().await;
    hears(Agent::Claude, &without, &line);
    hears(Agent::Codex, &with, &line);
}

#[tokio::test]
async fn a_held_message_stays_left_out_wherever_it_is_told() {
    let words = format!("\n{WORDS}");
    let (with, without) = (one_with(&words), one_with(""));
    let both = |first: &str| format!("{first}\n\n{}", line_of(2));
    for how in [
        "side",
        "copy",
        "rewound",
        "again",
        "side of another's",
        "copy of another's",
    ] {
        let (rig, one, _) = Rig::that_holds(1).await;
        if how.starts_with("side") {
            // While that turn still runs.
            rig.emit(flagged_now()).await;
            rig.look().await;
        } else {
            rig.declines().await;
        }
        let (told, expected) = match how {
            "side" | "side of another's" => {
                let forked = rig.handle.side(None).await.unwrap();
                let (agent, first) = match how {
                    "side" => (Agent::Claude, &without),
                    _ => (Agent::Codex, &with),
                };
                (rig.copied(forked, ForkKind::Side, agent).await, both(first))
            }
            "copy" | "copy of another's" => {
                let forked = rig.handle.fork(Some(one)).await.unwrap();
                assert_eq!(forked.turns.len(), 1, "the flagged turn isn't in it");
                let agent = match how {
                    "copy" => Agent::Claude,
                    _ => Agent::Codex,
                };
                let told = rig.copied(forked, ForkKind::Fork, agent).await;
                (told, without.clone())
            }
            "rewound" => {
                rig.rewound(Some(&one), false).await.unwrap();
                assert_eq!(rig.memory(), (None, None), "so it is told all of it");
                (rig.tells_next().await, without.clone())
            }
            _ => {
                let rig = rig.over_again().await;
                let reason = "gone".to_string();
                rig.script
                    .during("open", vec![DriverEvent::Fresh { reason }]);
                (rig.tells_next().await, both(&without))
            }
        };
        assert_eq!(told, expected, "{how}");
    }

    // The agent that takes over is told all of it.
    let (rig, ..) = Rig::that_holds(1).await;
    rig.declines().await;
    let codex = Script::register("codex-held");
    rig.switch_to("codex-held").await;
    rig.send("three").await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    assert!(text.ends_with(&both(&with)), "{text}");
}

#[tokio::test]
async fn every_message_that_a_flagged_turn_began_with_is_left_out() {
    let (rig, _, two) = Rig::that_holds(2).await;
    let words = format!("\n{WORDS}\nUser: more pineapple");
    let hears = |reader, words: &str, second: &str| {
        let expected = format!("{}\n\n{second}", one_with(words));
        assert_eq!(rig.hears(reader, &two), expected);
    };
    let runs = "### Turn 2\n(not finished yet)";
    assert_eq!(rig.read_in(), [Some(two.clone()), Some(two.clone())]);
    hears(Agent::Claude, &words, runs);
    rig.emit(flagged_now()).await;
    rig.look().await;
    hears(Agent::Claude, "", &line_of(2));
    hears(Agent::Codex, &words, &line_of(2));
    rig.emit(DriverEvent::NotWithheld).await;
    rig.look().await;
    hears(Agent::Claude, &words, runs);
}

/// One line marks the turn, and with it every message that it read.
#[tokio::test]
async fn a_crash_leaves_every_message_of_a_flagged_turn_marked_or_none() {
    let (rig, _, two) = Rig::that_holds(2).await;
    let before = rig.lines().len();
    rig.emit(flagged_now()).await;
    rig.look().await;
    let lines = rig.lines();
    assert_eq!(lines.len(), before + 1);
    assert_eq!(lines[before]["turn"]["withheld"], "flagged");
    let words = format!("\n{WORDS}\nUser: more pineapple");
    for (kept, words) in [(before, &*words), (before + 1, "")] {
        let after = rig.crashed(kept).await;
        let told = after.hears(Agent::Claude, &two);
        let first = format!("{}\n\n### Turn 2", one_with(words));
        assert!(told.starts_with(&first), "{kept}: {told}");
        // The same once the session goes on, and the turn has its end.
        after.configure(json!({ "effort": "low" })).await.unwrap();
        let told = after.hears(Agent::Claude, &two);
        assert!(told.starts_with(&first), "{kept}: {told}");
        assert_eq!(told.contains(FLAGGED), words.is_empty(), "{told}");
    }
}

/// Up to the end of such a copy nobody had read the message, whatever became of the turn that did.
#[tokio::test]
async fn a_copy_that_ends_before_a_message_was_read_has_it_unread() {
    let words = format!("\n{WORDS}");
    for (is_flagged, reader) in [
        (true, Agent::Claude),
        (false, Agent::Claude),
        (false, Agent::Codex),
    ] {
        let (rig, one, two) = Rig::that_holds(1).await;
        if is_flagged {
            rig.declines().await;
        } else {
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        let whole = rig.handle.fork(None).await.unwrap();
        let read = (SteerState::Read, Some(two));
        assert_eq!(steers_in(&whole.turns), [read]);
        let to_one = rig.handle.fork(Some(one)).await.unwrap();
        let unread = (SteerState::Returned, None);
        assert_eq!(steers_in(&to_one.turns), [unread]);
        let is_told = !is_flagged || reader == Agent::Codex;
        let told = if is_told { &*words } else { "" };
        let told_whole = rig.copied(whole, ForkKind::Fork, reader).await;
        let first = format!("{}\n\n### Turn 2", one_with(told));
        assert!(told_whole.starts_with(&first), "{told_whole}");
    }
}

/// Going back hides the turn that read it, in the session as in a side chat of it. A copy has no
/// hidden turns, so the message was read by nobody there.
#[tokio::test]
async fn a_message_read_by_a_hidden_turn_goes_by_that_turns_mark() {
    for is_flagged in [true, false] {
        let (rig, one, two) = Rig::that_holds(1).await;
        if is_flagged {
            rig.declines().await;
        } else {
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.ended(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        rig.rewound(Some(&one), false).await.unwrap();
        let three = rig.started("three").await;
        let words = match is_flagged {
            true => String::new(),
            false => format!("\n{WORDS}"),
        };
        let told = rig.hears(Agent::Claude, &three);
        assert!(told.starts_with(&one_with(&words)), "{told}");
        assert_eq!(rig.read_in(), [Some(two)]);
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(3).await;
        rig.page.phase(Phase::Idle).await;
        let copy = rig.handle.fork(None).await.unwrap();
        assert!(copy.turns.iter().all(|turn| !turn.hidden));
        assert_eq!(steers_in(&copy.turns), [(SteerState::Returned, None)]);
    }
}

/// The connection is given up before anybody heard of the mark, or of its end.
#[tokio::test]
async fn a_held_message_is_marked_by_what_nobody_had_heard() {
    for (heard, dropped, is_marked) in [
        (None, vec![flagged_now()], true),
        (None, vec![flagged_now(), DriverEvent::NotWithheld], false),
        (Some(flagged_now()), vec![DriverEvent::NotWithheld], false),
    ] {
        let (rig, _, two) = Rig::that_holds(1).await;
        if let Some(event) = heard {
            rig.emit(event).await;
        }
        rig.look().await;
        rig.handle.stop().await.unwrap();
        rig.script.called("interrupt", 1).await;
        rig.host.armed(Timer::StopGrace).await;
        rig.look().await;
        // The actor doesn't run between these lines.
        for event in dropped {
            rig.emit(event).await;
        }
        rig.host.fire(Timer::StopGrace).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.read_in(), [Some(two.clone())]);
        let words = if is_marked {
            String::new()
        } else {
            format!("\n{WORDS}")
        };
        let told = rig.hears(Agent::Claude, &two);
        let first = format!("{}\n\n### Turn 2", one_with(&words));
        assert!(told.starts_with(&first), "{told}");
        assert_eq!(told.contains(FLAGGED), is_marked, "{told}");
    }
}

/// Claude begins on what a task came to. The messages of the turn before are none of it, unless it
/// reads one on the way.
#[tokio::test]
async fn a_flagged_turn_marks_only_the_messages_it_read() {
    for reads in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        let first = rig.steered("a word").await;
        rig.emit(DriverEvent::SteerRead { item_id: first }).await;
        let held = rig.steered("another word").await;
        rig.emit(done_holding(&[&held])).await;
        rig.page.ended(1).await;
        rig.emit(cli_turn(Some("The task is done"))).await;
        if reads {
            let item_id = held.clone();
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
        rig.emit(flagged_now()).await;
        rig.look().await;
        let two = rig.logged().turns.pop().unwrap();
        assert_eq!(two.withheld, Some(Withheld::Flagged));
        assert_eq!(rig.read_in(), [None, reads.then_some(two.id)]);
    }
}

/// Claude's own turn ended with the message still held, and ours, which waited behind it, reads it.
#[tokio::test]
async fn a_flagged_turn_of_ours_marks_the_earlier_messages_it_read() {
    let words = format!("\n{WORDS}");
    for (how, agent, is_flagged) in [
        ("with its first request", Agent::Claude, true),
        ("with its first request", Agent::Codex, true),
        ("with a later one", Agent::Claude, true),
        ("with its first request", Agent::Claude, false),
    ] {
        let rig = Rig::new(PLAN).await;
        rig.tells_the_real_history();
        rig.turned("one").await;
        rig.script.hold("startTurn");
        rig.send_and_forget("three");
        rig.script.called("startTurn", 2).await;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.look().await;
        rig.script.release("startTurn");
        rig.look().await;
        let sent = rig
            .handle
            .send(with_a_word_everywhere(), Delivery::Auto, None);
        assert_eq!(sent.await.unwrap(), Sent::Steered);
        let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
            unreachable!()
        };
        rig.emit(text("w", "Good", true)).await;
        rig.emit(done_holding(&[&item_id])).await;
        // The second end is that of ours, which made way.
        rig.page.ended(3).await;
        if how == "with a later one" {
            rig.heard().await;
        }
        rig.emit(DriverEvent::SteerRead { item_id }).await;
        // One of its own is held back with the whole turn.
        let own = rig.steered("more pineapple").await;
        rig.emit(DriverEvent::SteerRead { item_id: own }).await;
        rig.emit(flagged_now()).await;
        rig.look().await;
        let mut shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
        let three = shown.next_back().unwrap();
        assert_eq!(three.prompt.text, "three", "{how}");
        assert_eq!(rig.read_in(), [Some(three.id), None], "{how}");
        if !is_flagged {
            rig.emit(DriverEvent::NotWithheld).await;
            // It is answered after all.
            rig.look().await;
        }
        let forked = rig.handle.side(None).await.unwrap();
        let told = rig.copied(forked, ForkKind::Side, agent).await;
        let words = match agent == Agent::Claude && is_flagged {
            true => "",
            false => &words,
        };
        let second = format!("\nUser: woke{words}\nAgent: Good\n\n");
        assert!(told.contains(&second), "{how} {agent:?}: {told}");
        if words.is_empty() {
            is_silent(&told);
        }
    }
}

impl Rig {
    /// The turn "one" with "a word" in it, and "two" on its way to the driver, which nobody knows yet
    /// to have it. Claude's own turn in front of that is over, and Claude reads "a word" only then.
    async fn that_reads_before_ours_is_known(
    ) -> (Self, tokio::task::JoinHandle<AppResult<Sent>>, String) {
        let rig = Self::that_goes_back().await;
        rig.started("one").await;
        rig.emit(native("c1", false)).await;
        let gate = rig.gate_checkpoints();
        let item_id = rig.steered("a word").await;
        // It goes back to the queue, where the user deletes it. The driver has it all the same.
        rig.emit(done_holding(&[])).await;
        rig.page.ended(1).await;
        let id = rig.logged().queue[0].id.clone();
        rig.handle.queue(QueueOp::Remove { id }).await.unwrap();
        gate.add_permits(9);
        rig.page.phase(Phase::Idle).await;
        let sending = rig.on_its_way().await;
        rig.emit(cli_turn(Some("woke"))).await;
        let native_id = "n2".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(3).await;
        let read = item_id.clone();
        rig.emit(DriverEvent::SteerRead { item_id: read }).await;
        rig.sees_it_read(1).await;
        let [Some(reader)] = &rig.read_in()[..] else {
            panic!("the line that says it is read names who read it")
        };
        let turns = rig.logged().turns;
        assert!(turns.iter().all(|turn| turn.id != *reader), "not one yet");
        (rig, sending, item_id)
    }

    async fn sees_it_read(&self, times: usize) {
        let is_read = |event: &SessionEvent| match event {
            SessionEvent::ItemUpserted { item, .. } => {
                let is_read = |state| state == SteerState::Read;
                matches!(item, Item::Steer { state, .. } if is_read(*state)).then_some(())
            }
            _ => None,
        };
        self.page.see("the message is read", times, is_read).await;
    }
}

#[tokio::test]
async fn an_earlier_message_read_before_our_turn_is_known_is_marked_too() {
    let (rig, sending, _) = Rig::that_reads_before_ours_is_known().await;
    rig.emit(flagged_now()).await;
    rig.script.release("startTurn");
    sending.await.unwrap().unwrap();
    rig.look().await;
    let mut shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
    let two = shown.next_back().unwrap();
    assert_eq!(
        (&*two.prompt.text, two.withheld),
        ("two", Some(Withheld::Flagged))
    );
    assert_eq!(rig.read_in(), [Some(two.id.clone())]);
    is_told_of(&rig, &two.id, false);
    for event in declined() {
        rig.emit(event).await;
    }
    rig.page.ended(4).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.went_to(), Vec::<String>::new());
    assert_eq!(rig.memory(), memory("c1", &two.id));
}

/// Whether Claude is told "a word" of `that_reads_before_ours_is_known` in a history up to `turn_id`.
fn is_told_of(rig: &Rig, turn_id: &str, is_told: bool) {
    let told = rig.hears(Agent::Claude, turn_id);
    assert_eq!(told.contains("User: a word"), is_told, "{told}");
}

/// The turn that would have read it never begins, so the message is one like any other.
#[tokio::test]
async fn a_message_read_by_a_turn_that_was_refused_is_told_and_keeps_nothing() {
    let (rig, sending, _) = Rig::that_reads_before_ours_is_known().await;
    rig.script.fail("startTurn", "busy");
    rig.script.release("startTurn");
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
    // It waited in the queue, and starts again from there.
    rig.script.called("startTurn", 3).await;
    rig.script.mend("startTurn");
    rig.script.release("startTurn");
    rig.heard().await;
    let mut shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
    let two = shown.next_back().unwrap();
    assert_eq!(two.prompt.text, "two");
    is_told_of(&rig, &two.id, true);
    let copy = rig.handle.side(None).await.unwrap();
    assert_eq!(steers_in(&copy.turns)[0].0, SteerState::Read);
    for event in declined() {
        rig.emit(event).await;
    }
    rig.page.ended(4).await;
    rig.page.phase(Phase::Idle).await;
    is_told_of(&rig, &two.id, true);
    assert_eq!(rig.went_to(), ["n2"]);
}

/// Claude begins another turn by itself before ours, on that same message.
#[tokio::test]
async fn a_message_read_before_our_turn_is_known_can_be_of_the_clis_next_one() {
    for names in [true, false] {
        let (rig, sending, item_id) = Rig::that_reads_before_ours_is_known().await;
        let steers: Vec<&str> = names.then_some(&*item_id).into_iter().collect();
        rig.emit(started_with(&steers)).await;
        if names {
            rig.sees_it_read(2).await;
        }
        rig.emit(text("w", "Pine", true)).await;
        rig.script.release("startTurn");
        sending.await.unwrap().unwrap();
        rig.look().await;
        let mut shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
        let (ours, own) = (shown.next_back().unwrap(), shown.next_back().unwrap());
        assert_eq!((&*ours.prompt.text, own.trigger), ("two", Trigger::Agent));
        let reader = if names { own.id } else { ours.id };
        assert_eq!(rig.read_in(), [Some(reader)], "{names}");
    }
}

/// Nothing says what became of it there, so only that turn's own agent may still know it.
#[tokio::test]
async fn a_failed_turn_that_read_an_earlier_message_is_never_gone_back_past() {
    for reads in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.script.hold("startTurn");
        rig.send_and_forget("three");
        rig.script.called("startTurn", 2).await;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.look().await;
        rig.script.release("startTurn");
        rig.look().await;
        let item_id = rig.steered("a word").await;
        if !reads {
            let item_id = item_id.clone();
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
        let native_id = "n2".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        let held = if reads { vec![&*item_id] } else { vec![] };
        rig.emit(done_holding(&held)).await;
        rig.page.ended(3).await;
        if reads {
            let item_id = item_id.clone();
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
        rig.emit(turn_done(Outcome::Failed)).await;
        rig.page.ended(4).await;
        rig.page.phase(Phase::Idle).await;
        let three = rig.logged().turns.pop().unwrap();
        assert_eq!((three.withheld, three.native_id), (None, None));
        rig.script.release("startTurn");
        let last = rig.flagged().await;
        if reads {
            assert_eq!(rig.went_to(), Vec::<String>::new());
            assert_eq!(rig.memory(), memory("c1", &last));
        } else {
            assert_eq!(rig.went_to(), ["n2"]);
        }
    }
}

/// It would be in no memory of Claude's then, which is told nothing of it either.
#[tokio::test]
async fn an_earlier_message_that_a_flagged_turn_read_keeps_the_agents_memory() {
    for (reads, has_end, reopens) in [
        (true, true, false),
        (true, true, true),
        (true, false, false),
        (true, false, true),
        (false, true, false),
        (false, true, true),
    ] {
        let case = format!("reads: {reads}, end: {has_end}, reopens: {reopens}");
        let mut rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.script.hold("startTurn");
        rig.send_and_forget("a pineapple");
        rig.script.called("startTurn", 2).await;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.look().await;
        rig.script.release("startTurn");
        rig.look().await;
        let item_id = rig.steered("a word").await;
        let native_id = "n2".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        if reads {
            rig.emit(done_holding(&[&item_id])).await;
        } else {
            // Claude's own turn has read it already.
            let item_id = item_id.clone();
            rig.emit(DriverEvent::SteerRead { item_id }).await;
            rig.emit(done_holding(&[])).await;
        }
        rig.page.ended(3).await;
        let woke = rig.memory().1.unwrap();
        if reads {
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
        if has_end {
            let native_id = "n3".to_string();
            rig.emit(DriverEvent::NativeTurn { native_id }).await;
        }
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(4).await;
        rig.page.phase(Phase::Idle).await;
        let ours = rig.logged().turns.pop().unwrap();
        assert_eq!(ours.withheld, Some(Withheld::Flagged), "{case}");
        let (went, is_now) = match reads {
            true => (vec![], memory("c1", &ours.id)),
            false => (vec!["n2"], memory("c2", &woke)),
        };
        assert_eq!(rig.went_to(), went, "{case}");
        assert_eq!(rig.memory(), is_now, "{case}");

        // The next message is stopped too.
        if reopens {
            rig = rig.over_again().await;
        }
        rig.goes_back_to("c3");
        rig.script.release("startTurn");
        let last = rig.flagged().await;
        let (to, is_now) = match (reads, has_end) {
            (true, true) => (Some("n3"), memory("c3", &ours.id)),
            (true, false) => (None, memory("c1", &last)),
            (false, _) => (Some("n2"), memory("c3", &woke)),
        };
        let went: Vec<_> = went.into_iter().chain(to).collect();
        assert_eq!(rig.went_to(), went, "{case}");
        assert_eq!(rig.memory(), is_now, "{case}");
    }
}

/// What a finished task said can be flagged too.
#[tokio::test]
async fn a_flagged_turn_of_the_clis_own_is_told_like_any_other() {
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
    let own = format!("### Turn 2\nUser: a pineapple is done\n{FLAGGED}");
    assert!(text.ends_with(&own), "{text}");
    let id = rig.logged().turns[1].id.clone();
    let told = rig.hears(Agent::Claude, &id);
    assert_eq!(told, format!("### Turn 1\nUser: one\n\n{}", line_of(2)));
}

/// The goal is most often the message that was flagged.
#[tokio::test]
async fn a_goal_ends_with_its_flagged_turn() {
    let rig = Rig::new(EDIT).await;
    rig.turned("one").await;
    let goal = json!({ "text": "A pineapple", "state": "active" });
    rig.configure(json!({ "goal": goal })).await.unwrap();
    rig.asked(2).await;
    rig.goes_back_to("c2");
    let gate = rig.gate_checkpoints();
    for event in declined() {
        rig.emit(event).await;
    }
    rig.checkpoints_begun(2).await;
    let goal = rig.logged().record.goal.map(|goal| goal.state);
    assert_eq!(goal, Some(GoalState::Stopped), "while the turn is saved");
    gate.add_permits(9);
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.went_to(), ["n1"]);
    assert_eq!(rig.asks_so_far(), 2, "nothing is sent again");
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

        // Whatever a newer build let such a turn end as.
        let rig = Rig::was_asked().await;
        rig.emit(text("a", "A pineapple", true)).await;
        for event in [DriverEvent::Withheld { why }, turn_done(Outcome::Done)] {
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

    // An older one stands in for it nowhere. A report is no plan, so it hides none.
    let plan = |title: &str| {
        json!({ "type": "plan", "id": "p", "title": title, "markdown": "m",
            "state": "ready", "missingPaths": [] })
    };
    let report = json!({ "type": "report", "id": "r", "title": "R", "markdown": "m",
        "sources": [] });
    for (held_back, subject) in [
        (json!([plan("Peel a pineapple")]), go),
        (json!([report]), "Slice an apple"),
        (json!([]), "Slice an apple"),
    ] {
        let flagged = json!({ "items": held_back, "withheld": "flagged" });
        let turns = [
            turn(
                "a",
                "An apple",
                json!({ "items": [plan("Slice an apple")] }),
            ),
            turn("b", "A pineapple", flagged.clone()),
            turn("c", go, json!({})),
        ];
        assert_eq!(turns[1].items.len(), held_back.as_array().unwrap().len());
        let named = super::super::goal::subject_of(&turns, "c");
        assert_eq!(named, subject, "{flagged}");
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

    /// A copy that is asked for while a held move works on the agent's memory. Lets both go on.
    async fn copied_behind_the_move(&self, turns: usize) -> fork::Forked {
        let previewed = || self.host.world(|world| world.previewed.len());
        let before = previewed();
        let mut copying = Box::pin(self.handle.fork(None));
        let asks = std::future::poll_fn(|cx| std::task::Poll::Ready(copying.as_mut().poll(cx)));
        assert!(asks.await.is_pending());
        // A side chat asks nothing of the agent. Its question came behind the copy's, so the copy
        // has reached the actor, which gets to it before this goes on.
        let side = tokio::time::timeout(HANG_GUARD, self.handle.side(None)).await;
        assert_eq!(side.expect("at once").unwrap().turns.len(), turns);
        assert_eq!(
            previewed(),
            before,
            "opening a conversation begins with that"
        );
        self.script.release("rewind");
        let forked = tokio::time::timeout(HANG_GUARD, copying).await;
        let forked = forked.expect("it is answered").unwrap();
        let names = self.script.names();
        let from = names.iter().position(|name| *name == "rewind").unwrap();
        assert_eq!(names[from..], ["rewind", "close", "open", "fork", "close"]);
        forked
    }

    fn closed(&self) -> usize {
        let calls = self.script.names();
        calls.iter().filter(|name| **name == "close").count()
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
        (Trigger::Asked, false),
        (Trigger::Goal, false),
        (Trigger::Continue, true),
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
    for (ends, stops, is_gone) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        // The process ends in that turn, and takes the task along.
        (false, false, true),
    ] {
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
        let [why, end] = declined();
        rig.emit(why).await;
        rig.emit(if is_gone { exited("") } else { end }).await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        let case = format!("ends: {ends}, stops: {stops}, gone: {is_gone}");
        let outlived = rig.logged().turns[1].outlived_others;
        assert_eq!(outlived, ends || is_gone, "{case}");
        assert_eq!(rig.memory(), memory("c1", &two), "{case}");
        assert_eq!(rig.went_to(), Vec::<String>::new(), "{case}");
        let closed = rig.script.names().contains(&"close");
        assert_eq!(closed, stops || is_gone, "{case}");
    }
}

/// What a tool did stays in the agent's memory, and nothing says any more where that turn ends there.
#[tokio::test]
async fn a_turn_whose_last_message_was_taken_back_has_no_end() {
    let rig = Rig::new(PLAN).await;
    rig.tells_the_real_history();
    rig.goes_back_to("c2");
    rig.script.set_forked(Some("copy"));
    let one = rig.turned("one").await;
    let two = rig.started("a pineapple").await;
    for event in a_tool_and_a_message_taken_back() {
        rig.emit(event).await;
    }
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let turn = rig.logged().turns.pop().unwrap();
    assert_eq!(
        (turn.withheld, turn.native_id),
        (Some(Withheld::Flagged), None)
    );
    let three = rig.flagged().await;
    assert_eq!(
        rig.went_to(),
        Vec::<String>::new(),
        "it would lose the work"
    );
    assert_eq!(rig.memory(), memory("c1", &three));

    // A copy has the turns before it in its memory, and is told of this one.
    let forked = rig.handle.fork(Some(two.clone())).await.unwrap();
    let Call::Fork { after } = rig.script.called("fork", 1).await else {
        unreachable!()
    };
    assert_eq!(after.as_deref(), Some("n1"));
    // So does the agent itself after a Go back.
    rig.rewound(Some(&two), false).await.unwrap();
    assert_eq!(rig.went_to(), ["n1"]);
    assert_eq!(rig.memory(), memory("c2", &one));
    assert_eq!(rig.shown(), ["one", "a pineapple"]);
    assert_eq!(rig.tells_next().await, line_of(2));
    let told = rig.copied(forked, ForkKind::Fork, Agent::Claude).await;
    assert_eq!(told, line_of(2));
}

/// Only the agent's own memory has what that work came to, also when a later message is flagged.
#[tokio::test]
async fn a_turn_that_outlived_other_work_is_never_gone_back_past() {
    let cases = ["a turn in front", "a task", "neither"].into_iter();
    let cases = cases.flat_map(|what| [(what, true), (what, false)]);
    for ((what, has_end), reopens) in cases.flat_map(|case| [(case, false), (case, true)]) {
        let case = format!("{what}, end: {has_end}, reopens: {reopens}");
        let mut rig = Rig::that_goes_back().await;
        let one = rig.started("one").await;
        rig.emit(native("c1", false)).await;
        if what == "a task" {
            rig.emit(tool("bg", "running")).await;
        }
        let native_id = "n1".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        rig.finish(1).await;
        let two = rig.started("a pineapple").await;
        match what {
            "a turn in front" => rig.emit(DriverEvent::EndedInFront).await,
            "a task" => rig.emit(tool("bg", "done")).await,
            // Its own move fails, so the next one can go past it.
            _ => rig.script.set_rewinds(false),
        }
        rig.look().await;
        let outlived = what != "neither";
        let running = rig.logged().turns.pop().unwrap();
        assert_eq!(running.outcome, None, "a crash now leaves that in the log");
        assert_eq!(running.outlived_others, outlived, "{case}");
        let lines = rig.lines();
        let of = |kind: &str| {
            let is_it = |line: &&Value| {
                line["kind"] == kind && (line["turn"]["id"] == *two || line["turnId"] == *two)
            };
            lines.iter().filter(is_it).collect::<Vec<_>>()
        };
        assert_eq!(of("turnStarted").len(), 1, "{case}: not all of it again");
        let patches = of("turnPatched").into_iter();
        let marks = patches.filter(|line| line["outlivedOthers"] == true);
        assert_eq!(marks.count(), usize::from(outlived), "{case}");
        if has_end {
            let native_id = "f2".to_string();
            rig.emit(DriverEvent::NativeTurn { native_id }).await;
        }
        rig.declines().await;
        assert_eq!(rig.memory(), memory("c1", &two), "{case}");
        if reopens {
            rig = rig.over_again().await;
        }
        let went = rig.went_to().len();
        assert_eq!(went, usize::from(!outlived), "{case}");
        rig.goes_back_to("c3");
        let three = rig.flagged().await;
        let (to, is_now) = match (outlived, has_end) {
            (true, true) => (Some("f2"), memory("c3", &two)),
            (true, false) => (None, memory("c1", &three)),
            (false, _) => (Some("n1"), memory("c3", &one)),
        };
        let to: Vec<_> = to.into_iter().map(String::from).collect();
        assert_eq!(rig.went_to()[went..], to, "{case}");
        assert_eq!(rig.memory(), is_now, "{case}");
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

/// What a task in the background came to is told nowhere else in full, so the turn that Claude began
/// on it stays in its memory, however it ended.
#[tokio::test]
async fn a_turn_the_agent_began_by_itself_is_never_forgotten() {
    let failed = || vec![turn_done(Outcome::Failed)];
    let own = || declined().to_vec();
    for (what, has_one, ends, native_id) in [
        ("failed", true, failed(), None),
        ("flagged", true, own(), None),
        ("failed, with nothing before it", false, failed(), None),
        ("flagged, with nothing before it", false, own(), None),
        ("flagged, with an end", true, own(), Some("woke")),
        (
            "flagged, with an end and nothing before it",
            false,
            own(),
            Some("woke"),
        ),
    ] {
        let rig = Rig::that_goes_back().await;
        if has_one {
            rig.turned("one").await;
        }
        let before = usize::from(has_one);
        // In front of ours, so that no other turn stands between the two.
        rig.script.hold("startTurn");
        rig.send_and_forget("a pineapple");
        rig.script.called("startTurn", before + 1).await;
        rig.emit(native("c1", false)).await;
        rig.emit(cli_turn(Some("The task is done"))).await;
        rig.emit(text("w", "Good", true)).await;
        rig.look().await;
        rig.script.release("startTurn");
        rig.look().await;
        if let Some(id) = native_id {
            let native_id = id.to_string();
            rig.emit(DriverEvent::NativeTurn { native_id }).await;
        }
        for event in ends {
            rig.emit(event).await;
        }
        rig.page.ended(before + 1).await;
        let (went, closed) = (rig.went_to().len(), rig.closed());
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(before + 2).await;
        rig.page.phase(Phase::Idle).await;
        let last = rig.logged().turns.pop().unwrap().id;
        if let Some(id) = native_id {
            // Its end is a point like any other.
            assert_eq!(rig.went_to()[went..], [id.to_string()], "{what}");
            assert_eq!(rig.memory().0.as_deref(), Some("c2"), "{what}");
        } else {
            assert_eq!(rig.went_to().len(), went, "{what}");
            assert_eq!(rig.closed(), closed, "{what}");
            assert_eq!(rig.memory(), memory("c1", &last), "{what}");
        }
    }
}

/// Another agent asks in a session of its own, and lets it go once it has its answer.
#[tokio::test]
async fn an_asked_session_forgets_its_flagged_message_too() {
    let stopped = || First::Failed("Claude's safety check stopped the request".into());
    // The first message there: the conversation starts anew.
    let rig = Rig::was_asked().await;
    rig.tells_the_real_history();
    rig.emit(native("c1", false)).await;
    for event in declined() {
        rig.emit(event).await;
    }
    assert_eq!(rig.first().await, stopped());
    rig.handle.let_go().await.unwrap();
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), (None, None));
    assert_eq!(rig.script.names(), ["open", "startTurn", "close"]);
    assert_eq!(rig.tells_next().await, line_of(1));

    // Behind one that was answered, whoever asked lets it go while the agent goes back.
    let rig = Rig::new(PLAN).await;
    rig.tells_the_real_history();
    rig.goes_back_to("c2");
    let asking = rig.handle.begin(plain_prompt("One"), Trigger::Asked, false);
    asking.await.unwrap();
    rig.asked(1).await;
    rig.emit(native("c1", false)).await;
    let native_id = "n1".to_string();
    rig.emit(DriverEvent::NativeTurn { native_id }).await;
    rig.emit(text("a", "Yes", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    let one = rig.logged().turns[0].id.clone();
    rig.script.hold("rewind");
    rig.stops_after(Trigger::Asked, Vec::new()).await;
    rig.script.called("rewind", 1).await;
    rig.handle.let_go().await.unwrap();
    rig.script.release("rewind");
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.memory(), memory("c2", &one));
    assert_eq!(rig.asks_so_far(), 2, "nothing is sent again");
    let logged = rig.logged();
    assert_eq!(logged.paused, None);
    assert_eq!(logged.turns[1].outcome, Some(Outcome::Failed));
    assert_eq!(rig.tells_next().await, line_of(2));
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

/// The user's files can't be brought back, so nothing changes, and the agent still has the message.
#[tokio::test]
async fn a_going_back_that_fails_leaves_the_agents_own_move_to_be_made() {
    for how in ["works", "fails", "has no commit", "fails as the app quits"] {
        let rig = Rig::that_goes_back().await;
        let one = rig.turned("one").await;
        if how == "has no commit" {
            // It is tried once more ahead of the next turn.
            let refused = || none(NoCheckpoint::Refused, Some("a hook said no")).into();
            let refused = [refused(), refused()];
            rig.host.world(|world| world.checkpoints.extend(refused));
        }
        let two = rig.turned("two").await;
        rig.script.hold("rewind");
        let three = rig.stops_after(Trigger::User, Vec::new()).await;
        rig.script.called("rewind", 1).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.move_gate = Some(Arc::clone(&gate));
            world.restore_error = how
                .starts_with("fails")
                .then(|| "a file is in the way".into());
        });
        let to = if how == "has no commit" { &two } else { &one };
        let (handle, to) = (rig.handle.clone(), Some(to.clone()));
        let going = tokio::spawn(async move { handle.rewind(to, true).await });
        if how != "has no commit" {
            let begun = || {
                rig.host
                    .world(|world| (!world.restored.is_empty()).then_some(()))
            };
            until(&rig.host.changed, "the files are brought back", begun).await;
        }
        let quits = how.ends_with("quits");
        let quitting = quits.then(|| {
            let handle = rig.handle.clone();
            tokio::spawn(async move { handle.shutdown().await })
        });
        if quits {
            rig.host.armed(Timer::QuitCheckpoint).await;
        }
        gate.add_permits(9);
        if let Some(quitting) = quitting {
            let quits = tokio::time::timeout(HANG_GUARD, quitting);
            quits.await.expect("it ends").unwrap();
        } else {
            rig.script.called("rewind", 2).await;
            rig.script.release("rewind");
        }
        let going = tokio::time::timeout(HANG_GUARD, going);
        let going = going.await.expect("it is answered").unwrap();
        assert_eq!(going.is_ok(), how == "works", "{how}: {going:?}");
        if quits {
            assert_eq!(rig.went_to(), ["n2"], "given up, as every quit does");
            assert_eq!(rig.memory(), memory("c1", &three));
            continue;
        }
        rig.page.phase(Phase::Idle).await;
        let (to, is_now, shown) = match how {
            "works" => ("n1", memory("c2", &one), 1),
            _ => ("n2", memory("c2", &two), 3),
        };
        assert_eq!(rig.went_to(), ["n2", to], "{how}");
        assert_eq!(rig.memory(), is_now, "{how}");
        assert_eq!(rig.shown().len(), shown, "{how}");
    }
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
    let forked = rig.copied_behind_the_move(2).await;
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

/// Two processes in one conversation: each would write into what the other one reads.
#[tokio::test]
async fn a_copy_waits_for_a_move_of_the_users_too() {
    let rig = Rig::that_goes_back().await;
    rig.script.set_forked(Some("copy"));
    let one = rig.turned("one").await;
    rig.turned("two").await;
    rig.script.hold("rewind");
    let (handle, to) = (rig.handle.clone(), Some(one.clone()));
    let going = tokio::spawn(async move { handle.rewind(to, false).await });
    rig.script.called("rewind", 1).await;
    let forked = rig.copied_behind_the_move(2).await;
    assert_eq!(
        forked.turns.len(),
        2,
        "both were there when it was asked for"
    );
    going.await.unwrap().unwrap();
    assert_eq!(rig.shown(), ["one"]);
    assert_eq!(rig.memory(), memory("c2", &one));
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
