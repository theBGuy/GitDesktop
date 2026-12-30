//! An agent that asks others: what counts as the user's yes, and the end of whoever was asked.

use super::*;
use crate::live::asks_text;
use crate::live::contract::{Approval, AGENTS_ID};
use crate::live::shown::shown_arguments;
use crate::mcp::McpServerSpec;

fn server(id: &str) -> ResolvedMcp {
    ResolvedMcp(McpServerSpec {
        id: id.into(),
        name: "other-agents".into(),
        transport: "stdio".into(),
        command: "gitdesktop".into(),
        args: vec!["agents".into()],
        env: Vec::new(),
        url: String::new(),
        headers: Vec::new(),
        secret_keys: Vec::new(),
    })
}

/// A request to use a tool of "other-agents", as the drivers send it.
fn card(id: &str, tool: &str, input: &Value) -> DriverEvent {
    card_of(id, tool, shown_arguments(input).unwrap(), "mcp")
}

fn card_of(id: &str, tool: &str, reason: String, action: &str) -> DriverEvent {
    let request = json!({
        "type": "approval", "id": id, "turnId": "", "at": 1, "action": action,
        "title": format!("Use {tool} from other-agents?"), "why": "",
        "command": format!("other-agents/{tool}"), "reason": reason,
        "options": [
            { "id": "yes", "effect": "allowOnce" }, { "id": "always", "effect": "allowSession" },
            { "id": "no", "effect": "decline" },
        ],
        "takesFeedback": true,
    });
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

fn input(agent: &str, task: &str) -> Value {
    json!({ "agent": agent, "task": task })
}

fn asking(agent: Agent, task: &str) -> Asking {
    let task = task.into();
    Asking { agent, task }
}

impl Rig {
    /// A session whose connection has our server, at its first turn.
    async fn with_ours(shape: Shape) -> (Self, String) {
        Self::with_server(shape, AGENTS_ID).await
    }

    async fn with_server(shape: Shape, id: &str) -> (Self, String) {
        let rig = Self::new(shape).await;
        rig.host.world(|world| world.mcp = vec![server(id)]);
        let turn = rig.started("go").await;
        (rig, turn)
    }

    /// Emits a request and waits until the user can see it.
    async fn show(&self, card: DriverEvent) -> Approval {
        let before = self.page.count("requestOpened");
        self.emit(card).await;
        let opened = |event: &SessionEvent| match event {
            SessionEvent::RequestOpened {
                request: Request::Approval(card),
            } => Some(card.clone()),
            _ => None,
        };
        self.page.see("the request", before + 1, opened).await
    }

    async fn press(&self, card: &Approval, option: &str) -> AppResult<Replied> {
        let reply = Reply::Approve {
            option_id: option.into(),
        };
        self.handle.reply(card.id.clone(), reply).await
    }

    /// The user reads the request for `task` and presses `option`.
    async fn answer(&self, id: &str, task: &str, option: &str) -> AppResult<Replied> {
        let card = self.show(card(id, ASK, &input("codex", task))).await;
        self.press(&card, option).await
    }

    pub(super) async fn call(&self, agent: Agent, task: &str) -> Result<Start, String> {
        let may = async {
            let Some(turn_id) = self.handle.turn_that_asks().await.unwrap() else {
                // So does a call that came while it still ran.
                let last = self.logged().turns.last().unwrap().id.clone();
                let may = self
                    .handle
                    .may_ask(last, asking(agent, task), "child".into());
                return may.await.unwrap();
            };
            let may = self
                .handle
                .may_ask(turn_id, asking(agent, task), "child".into());
            may.await.unwrap()
        };
        let may = tokio::time::timeout(HANG_GUARD, may).await;
        may.expect("the call is answered")
    }

    pub(super) async fn refused(&self, agent: Agent, task: &str) -> String {
        match self.call(agent, task).await {
            Ok(start) => panic!("{} started", start.item_id),
            Err(why) => why,
        }
    }

    async fn ends(&self, start: &Start) {
        let done = SubagentStatus::Done;
        let ended = self
            .handle
            .other_ended(start.item_id.clone(), done, "fine".into());
        ended.await.unwrap();
    }

    fn others(&self) -> Vec<(SubagentStatus, Option<String>)> {
        others_in(&self.logged())
    }
}

fn others_in(session: &LoadedSession) -> Vec<(SubagentStatus, Option<String>)> {
    let items = session.turns.iter().flat_map(|turn| &turn.items);
    let others = items.filter_map(|item| match item {
        Item::Subagent {
            status, summary, ..
        } => Some((*status, summary.clone())),
        _ => None,
    });
    others.collect()
}

async fn is_over(start: &mut Start) {
    let over = tokio::time::timeout(HANG_GUARD, &mut start.over).await;
    assert!(over.expect("it is told").is_err());
}

fn full() -> Capabilities {
    let mut can = fake::capabilities();
    can.permissions.push(Permission::Auto);
    can
}

// ------------------------------------------------------------- the yes

#[tokio::test]
async fn a_yes_is_good_for_one_start_of_what_its_request_showed() {
    let (rig, turn) = Rig::with_ours(EDIT).await;
    let nobody =
        "Claude didn't ask in GitDesktop, probably because a rule of its own allows this tool.";
    assert_eq!(rig.refused(Agent::Codex, "X").await, nobody);
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    // Nothing starts while it is open.
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    rig.press(&shown, "yes").await.unwrap();
    for (agent, task) in [
        (Agent::Codex, "Y"),
        (Agent::Claude, "X"),
        (Agent::Codex, "X "),
        (Agent::Codex, "x"),
    ] {
        assert_eq!(rig.refused(agent, task).await, no, "{agent:?} {task}");
    }
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!((start.access, &start.turn_id), (Access::Plan, &turn));
    assert_eq!(rig.refused(Agent::Codex, "X").await, no, "it is used up");

    let logged = rig.logged();
    let expected = json!({
        "type": "subagent", "id": format!("{turn}/asked-1"), "name": "Codex: X",
        "status": "running", "sessionId": "child",
    });
    let items = logged.turns[0].items.iter();
    let items: Vec<_> = items.map(|item| json!(item)).collect();
    assert!(items.contains(&expected), "{items:?}");
}

#[tokio::test]
async fn a_no_and_a_second_answer_start_nothing() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    rig.press(&shown, "no").await.unwrap();
    // A second window, or a double click.
    let again = rig.press(&shown, "yes").await.unwrap();
    assert_eq!(again, Replied::AlreadyClosed);
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    let shown = rig.show(card("r2", ASK, &input("codex", "X"))).await;
    rig.press(&shown, "yes").await.unwrap();
    rig.press(&shown, "yes").await.unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

/// The drivers cut a long argument. JSON makes a quote, a backslash and a line break longer.
#[tokio::test]
async fn only_a_request_that_shows_all_of_it_counts() {
    let long = "\"\\\r\n".repeat(250);
    assert_eq!(long.chars().count(), asks_text::TASK_CHARS);
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", &long, "yes").await.unwrap();
    assert!(rig.call(Agent::Codex, &long).await.is_ok());

    let more = format!("{}y", "x".repeat(1_000));
    let whole = |input: Value| input.to_string();
    let twice = r#"{"agent":"codex","task":"X","task":"Y"}"#.to_string();
    let cut = format!("{} (1 more characters)", "x".repeat(1_000));
    for (n, (what, reason, action)) in [
        (
            "cut",
            shown_arguments(&input("codex", &more)).unwrap(),
            "mcp",
        ),
        ("too long", whole(input("codex", &more)), "mcp"),
        ("cut by opencode", whole(input("codex", &cut)), "mcp"),
        ("a field twice", twice, "mcp"),
        (
            "one more field",
            whole(json!({ "agent": "codex", "task": "X", "at": 1 })),
            "mcp",
        ),
        ("no task", whole(json!({ "agent": "codex" })), "mcp"),
        ("other words", "codex X".into(), "mcp"),
        ("a shell command", whole(input("codex", "X")), "command"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("s{n}");
        let shown = rig.show(card_of(&id, ASK, reason, action)).await;
        rig.press(&shown, "yes").await.unwrap();
        for task in ["X", "Y", &more, &"x".repeat(1_000), &cut] {
            let refused = rig.refused(Agent::Codex, task).await;
            assert_eq!(refused, asks_text::NOT_ALLOWED, "{what}: {task}");
        }
    }
}

#[tokio::test]
async fn an_answer_the_agent_never_got_is_no_yes() {
    for option in ["yes", "always"] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
        rig.script.fail("reply", "broken pipe");
        assert!(rig.press(&shown, option).await.is_err());
        let no = asks_text::NOT_ALLOWED;
        assert_eq!(rig.refused(Agent::Codex, "X").await, no, "{option}");
        // It is open again, and the second press is the only yes.
        rig.script.mend("reply");
        rig.press(&shown, "yes").await.unwrap();
        assert!(rig.call(Agent::Codex, "X").await.is_ok());
        assert_eq!(rig.refused(Agent::Codex, "X").await, no, "{option}");
    }
}

#[tokio::test]
async fn an_answer_a_stop_overtakes_is_no_yes() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    rig.script.hold("reply");
    let pressing = rig.press(&shown, "always");
    let stopping = async {
        rig.script.called("reply", 1).await;
        rig.handle.stop().await.unwrap();
    };
    let (pressed, ()) = tokio::join!(pressing, stopping);
    assert_eq!(pressed.unwrap(), Replied::AlreadyClosed);
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.started("again").await;
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

#[tokio::test]
async fn a_yes_counts_only_in_the_turn_it_was_given_in() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    let late = rig.show(card("r2", ASK, &input("codex", "Y"))).await;
    let later = rig.show(card("r3", ASK, &input("codex", "Z"))).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    let none = asks_text::NO_TURN;
    assert_eq!(rig.refused(Agent::Codex, "X").await, none);
    // Given while nothing runs, then during another turn, for the whole session even.
    rig.press(&late, "yes").await.unwrap();
    assert_eq!(rig.refused(Agent::Codex, "Y").await, none);
    rig.started("more").await;
    rig.press(&later, "always").await.unwrap();
    for task in ["X", "Y", "Z"] {
        let refused = rig.refused(Agent::Codex, task).await;
        assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
    }
}

#[tokio::test]
async fn no_yes_outlives_the_app() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    rig.answer("r2", "Y", "always").await.unwrap();
    let start = rig.call(Agent::Codex, "Y").await.ok().unwrap();
    rig.handle.shutdown().await;
    assert_eq!(rig.others(), [(SubagentStatus::Stopped, None)]);
    drop(start);
    let Rig { root, script, .. } = rig;
    let rig = Rig::over(root, script).await;
    rig.host.world(|world| world.mcp = vec![server(AGENTS_ID)]);
    let before = rig
        .script
        .names()
        .iter()
        .filter(|n| **n == "startTurn")
        .count();
    rig.send("go").await;
    rig.asked(before + 1).await;
    for task in ["X", "Y"] {
        let refused = rig.refused(Agent::Codex, task).await;
        assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
    }
}

#[tokio::test]
async fn a_yes_for_the_session_starts_four_a_turn_and_two_at_once() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "always").await.unwrap();
    let first = rig.call(Agent::Codex, "X").await.ok().unwrap();
    let second = rig.call(Agent::Claude, "anything").await.ok().unwrap();
    let two = asks_text::TWO_AT_WORK;
    assert_eq!(rig.refused(Agent::Codex, "Z").await, two);
    rig.ends(&first).await;
    let third = rig.call(Agent::Codex, "X").await.ok().unwrap();
    rig.ends(&second).await;
    rig.ends(&third).await;
    let fourth = rig.call(Agent::Opencode, "X").await.ok().unwrap();
    rig.ends(&fourth).await;
    let four = asks_text::FOUR_THIS_TURN;
    assert_eq!(rig.refused(Agent::Codex, "X").await, four);
    // The CLI may ask all the same, and nobody has to press again.
    let again = rig.show(card("r2", ASK, &input("codex", "W"))).await;
    let closed = |event: &SessionEvent| match event {
        SessionEvent::RequestClosed { request_id, .. } => Some(request_id.clone()),
        _ => None,
    };
    assert_eq!(rig.page.see("the answer", 2, closed).await, again.id);

    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    // An actor at rest would forget it.
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    assert_eq!(rig.host.world(|world| world.rested), 0);
    rig.started("more").await;
    assert!(
        rig.call(Agent::Codex, "X").await.is_ok(),
        "in the next turn"
    );
}

#[tokio::test]
async fn another_agent_gets_no_yes_that_was_given_to_the_first() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "always").await.unwrap();
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    let id = new_id();
    let codex = Script::register(&id);
    rig.switch_to(&id).await;
    rig.send("more").await;
    codex.called("startTurn", 1).await;
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.starts_with("Codex didn't ask"), "{refused}");
}

#[tokio::test]
async fn an_agent_picked_in_another_window_gets_no_yes_that_was_given_to_the_first() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "always").await.unwrap();
    rig.finish(1).await;
    let id = new_id();
    let codex = Script::register(&id);
    rig.had_elsewhere(&id, &[Agent::Codex]).await;
    rig.send("more").await;
    codex.called("startTurn", 1).await;
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.starts_with("Codex didn't ask"), "{refused}");
}

/// The level counts as the agent has it now, not as the next turn will.
#[tokio::test]
async fn a_change_of_the_level_counts_from_when_it_holds() {
    let to = |level: &str| json!({ "permission": level });
    for (applied, holds) in [(Applied::Now, true), (Applied::NextTurn, false)] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.script.set_applied(applied);
        rig.configure(to("full")).await.unwrap();
        let started = rig.call(Agent::Codex, "X").await;
        assert_eq!(started.is_ok(), holds, "{applied:?}");
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.phase(Phase::Idle).await;

        // The next turn runs with it either way, and back.
        rig.started("more").await;
        assert!(rig.call(Agent::Codex, "X").await.is_ok(), "{applied:?}");
        rig.configure(to("askAll")).await.unwrap();
        let started = rig.call(Agent::Codex, "Y").await;
        assert_eq!(started.is_err(), holds, "{applied:?}");
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.phase(Phase::Idle).await;
        rig.started("and more").await;
        assert!(rig.call(Agent::Codex, "Y").await.is_err(), "{applied:?}");
    }
}

/// What held in one turn says nothing of the next, which runs with what the user set for it.
#[tokio::test]
async fn a_change_in_one_turn_ends_with_it() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(json!({ "permission": "askAll" }))
        .await
        .unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    rig.started("more").await;
    assert!(rig.call(Agent::Codex, "X").await.is_err());
}

/// The agent may have the stricter level by now, although the turn's own says otherwise.
#[tokio::test]
async fn a_stricter_level_that_isnt_confirmed_needs_a_yes() {
    for fails in [true, false] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.configure(json!({ "permission": "full" }))
            .await
            .unwrap();
        rig.script.set_applied(Applied::InPart);
        if fails {
            rig.script.fail("configure", "no answer");
        }
        // At Never asks, unlike at Auto, the model says nothing of the level. Nobody knows which one
        // it has, so the mark stays when the first one is picked again.
        for model in ["m2", "m"] {
            rig.configure(json!({ "model": model })).await.unwrap();
            rig.marks(&["model"]).await;
        }
        assert!(rig.call(Agent::Codex, "X").await.is_ok(), "{fails}");
        rig.configure(json!({ "permission": "askAll" }))
            .await
            .unwrap();
        rig.marks(&["model", "permission"]).await;
        let refused = rig.refused(Agent::Codex, "Y").await;
        assert_eq!(refused, "The user hasn't allowed this in GitDesktop.");
        rig.answer("r1", "Y", "yes").await.unwrap();
        assert!(rig.call(Agent::Codex, "Y").await.is_ok(), "{fails}");
        // Nor which level.
        rig.configure(json!({ "permission": "full" }))
            .await
            .unwrap();
        rig.marks(&["model", "permission"]).await;
    }
}

/// A turn the CLI begins has what the connection had last, which is the looser level here.
#[tokio::test]
async fn a_level_that_isnt_confirmed_needs_a_yes_in_the_clis_own_turn_too() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    let clis_own = || async {
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.phase(Phase::Idle).await;
        rig.emit(cli_turn(None)).await;
        rig.page.phase(Phase::Running).await;
    };
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.script.fail("configure", "no answer");
    // Nobody knows which model it has, so the mark stays when the first one is picked again.
    for model in ["m2", "m"] {
        rig.configure(json!({ "model": model })).await.unwrap();
        rig.marks(&["model"]).await;
    }
    clis_own().await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());

    rig.script.mend("configure");
    rig.script.set_applied(Applied::InPart);
    rig.configure(json!({ "permission": "askAll" }))
        .await
        .unwrap();
    rig.marks(&["model", "permission"]).await;
    clis_own().await;
    let refused = rig.refused(Agent::Codex, "Y").await;
    assert_eq!(refused, "The user hasn't allowed this in GitDesktop.");
    rig.answer("r1", "Y", "always").await.unwrap();
    for task in ["Y", "Z"] {
        assert!(rig.call(Agent::Codex, task).await.is_ok(), "{task}");
    }
    // Nor which level.
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.marks(&["model", "permission"]).await;
}

/// A yes that wasn't needed is no second one once it is again.
#[tokio::test]
async fn a_start_uses_its_yes_up_also_where_it_needs_none() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.configure(json!({ "permission": "askAll" }))
        .await
        .unwrap();
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

#[tokio::test]
async fn only_a_session_that_edits_decides_by_itself() {
    for (level, access, starts) in [
        ("askAll", "edit", false),
        ("editFreely", "edit", false),
        ("auto", "edit", true),
        ("full", "edit", true),
        ("auto", "plan", false),
        ("full", "plan", false),
        ("full", "research", false),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.host.world(|world| {
            world.mcp = vec![server(AGENTS_ID)];
            world.previews.insert(Agent::Claude, Ok(full()));
        });
        rig.script.set_capabilities([full()]);
        let took = rig.configure(json!({ "permission": "editFreely", "access": "plan" }));
        took.await.unwrap();
        let level = json!({ "permission": level, "access": access });
        rig.configure(level.clone()).await.unwrap();
        rig.started("go").await;
        let started = rig.call(Agent::Codex, "X").await;
        assert_eq!(started.is_ok(), starts, "{level}");
    }
}

#[tokio::test]
async fn the_other_agent_has_the_web_only_where_the_request_said_so() {
    let research = Shape {
        access: Access::Research,
        ..PLAN
    };
    let (rig, _) = Rig::with_ours(research).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Research);

    let (rig, _) = Rig::with_ours(PLAN).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    rig.configure(json!({ "access": "research" }))
        .await
        .unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Plan);
    rig.answer("r2", "Y", "yes").await.unwrap();
    let start = rig.call(Agent::Codex, "Y").await.ok().unwrap();
    assert_eq!(start.access, Access::Research);
}

#[tokio::test]
async fn a_request_says_what_the_other_agent_can_do() {
    let research = Shape {
        access: Access::Research,
        ..PLAN
    };
    for (shape, web) in [(EDIT, false), (PLAN, false), (research, true)] {
        let (rig, _) = Rig::with_ours(shape).await;
        for (id, name, agent) in [
            ("r1", "codex", Agent::Codex),
            ("r2", "claude", Agent::Claude),
        ] {
            let shown = rig.show(card(id, ASK, &input(name, "X"))).await;
            assert_eq!(shown.why, asks_text::why(Some(agent), web));
        }
        let shown = rig.show(card_of("r3", ASK, "?".into(), "mcp")).await;
        assert_eq!(shown.why, asks_text::why(None, web));
    }
}

/// Each agent words the request for a tool in its own way.
#[tokio::test]
async fn a_request_for_another_agent_reads_the_same_from_every_agent() {
    let task = "Read \"a.rs\".\nThen say why.";
    let (rig, _) = Rig::with_ours(EDIT).await;
    for (id, title) in [
        ("r1", "Use ask_agent from other-agents?"),
        ("r2", "Codex wants to use other-agents"),
    ] {
        let mut request = card(id, ASK, &input("codex", task));
        let DriverEvent::Request {
            request: Request::Approval(sent),
        } = &mut request
        else {
            panic!("a request")
        };
        sent.title = title.into();
        let before = sent.clone();
        let shown = rig.show(request).await;
        assert_eq!(shown.title, "Let Claude ask Codex?");
        let asks = json!({ "agent": "codex", "task": task });
        assert_eq!(json!(shown.asks), asks);
        let labels: Vec<_> = shown
            .options
            .iter()
            .map(|one| one.label.as_deref())
            .collect();
        let whole = "Allow asking any agent for this session";
        assert_eq!(labels, [None, Some(whole), None]);
        // What the user allows is read from these.
        assert_eq!(
            (&shown.command, &shown.reason),
            (&before.command, &before.reason)
        );
        rig.press(&shown, "yes").await.unwrap();
        assert!(rig.call(Agent::Codex, task).await.is_ok());
        let answers = rig.logged().turns[0].items.clone().into_iter();
        let mut answers = answers.filter_map(|item| match item {
            Item::Answered { summary, .. } => Some(summary),
            _ => None,
        });
        assert_eq!(
            answers.next_back().unwrap(),
            "Let Claude ask Codex? Allowed"
        );
    }
    // What can't be read isn't put into other words.
    let shown = rig.show(card_of("r3", ASK, "?".into(), "mcp")).await;
    assert_eq!(
        (&*shown.title, shown.asks),
        ("Let Claude ask another agent?", None)
    );
    assert_eq!(shown.reason.as_deref(), Some("?"));
}

fn call_of(id: &str, title: &str, target: Option<&str>, status: &str) -> DriverEvent {
    let mut item = json!({
        "type": "tool", "id": id, "tool": "mcp", "title": title, "status": status,
        "stoppable": false,
    });
    if let Some(target) = target {
        item["target"] = json!(target);
    }
    let item = serde_json::from_value(item).unwrap();
    DriverEvent::Item { item }
}

/// The request and the other agent's row say it. Only a call that nothing else tells of is a step.
#[tokio::test]
async fn a_call_for_another_agent_is_no_step_of_its_own() {
    let ours = Some("other-agents");
    let marked = |rig: &Rig, id: &str| {
        let turns = rig.logged().turns;
        let mut items = turns.iter().flat_map(|turn| &turn.items);
        let found = items.find_map(|item| match item {
            Item::Tool {
                id: own,
                shown_elsewhere,
                ..
            } if own.ends_with(id) => Some(*shown_elsewhere),
            _ => None,
        });
        found.expect("it is logged")
    };
    let (rig, _) = Rig::with_ours(EDIT).await;
    for (id, title, target, status, expected) in [
        ("c1", "other-agents: ask_agent", None, "done", true),
        ("c2", "Use ask_agent", ours, "done", true),
        ("c3", "Use wait_for_agent", ours, "done", true),
        ("c4", "Use ask_agent", ours, "stopped", true),
        // GitDesktop refused it.
        ("c5", "Use ask_agent", ours, "failed", false),
        ("c6", "Use another", ours, "done", false),
        ("c7", "Use ask_agent", Some("mine"), "done", false),
    ] {
        rig.emit(call_of(id, title, target, "running")).await;
        rig.emit(call_of(id, title, target, status)).await;
        rig.look().await;
        assert_eq!(marked(&rig, id), expected, "{id}");
    }
    // A no is told as a failure by some agents, and the answered request says it.
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    rig.press(&shown, "no").await.unwrap();
    for (id, expected) in [("d1", true), ("d2", false)] {
        rig.emit(call_of(id, "Use ask_agent", ours, "failed")).await;
        rig.look().await;
        assert_eq!(marked(&rig, id), expected, "{id}");
    }
    let (rig, _) = Rig::with_server(EDIT, "mine").await;
    rig.emit(call_of("c1", "Use ask_agent", ours, "done")).await;
    rig.look().await;
    assert!(!marked(&rig, "c1"), "a server of the user's");
}

/// Only our own server is answered by our rules.
#[tokio::test]
async fn a_server_of_the_users_with_our_name_is_like_any_other() {
    let (rig, _) = Rig::with_server(EDIT, "mine").await;
    let shown = rig.show(card("w1", WAIT, &json!({ "id": "a" }))).await;
    let shown_ask = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    assert_eq!((&*shown.why, &*shown_ask.why), ("", ""));
    rig.press(&shown_ask, "always").await.unwrap();
    assert_eq!(closed_by(&rig.page).len(), 1, "the other one is still open");
    let off = asks_text::SWITCHED_OFF;
    assert_eq!(rig.refused(Agent::Codex, "X").await, off);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;

    // What the user allowed for theirs says nothing of ours.
    rig.host.world(|world| world.mcp = vec![server(AGENTS_ID)]);
    rig.started("more").await;
    let shown = rig.show(card("r2", ASK, &input("codex", "X"))).await;
    rig.look().await;
    let closed = closed_by(&rig.page);
    assert!(closed.iter().all(|(id, _)| *id != shown.id), "{closed:?}");
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

/// Nor does it say anything of ours when that comes back.
#[tokio::test]
async fn what_was_allowed_for_ours_goes_with_it() {
    for is_late in [false, true] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        let next = async |text: &str, id: &str| {
            rig.host.world(|world| world.mcp = vec![server(id)]);
            rig.started(text).await;
        };
        let ends = async || {
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.phase(Phase::Idle).await;
        };
        let stays_open = async |card: DriverEvent| {
            let shown = rig.show(card).await;
            rig.look().await;
            let closed = closed_by(&rig.page);
            assert!(closed.iter().all(|(id, _)| *id != shown.id), "{closed:?}");
        };
        let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
        if is_late {
            // It counts for no call of ours any more, and the rule is made all the same.
            ends().await;
        }
        rig.press(&shown, "always").await.unwrap();
        if !is_late {
            ends().await;
        }
        // An actor at rest keeps it, and so does one without a connection.
        next("more", "mine").await;
        stays_open(card("r2", ASK, &input("codex", "X"))).await;
        ends().await;
        next("and more", AGENTS_ID).await;
        stays_open(card("r3", ASK, &input("codex", "X"))).await;
        assert!(rig.call(Agent::Codex, "X").await.is_err());
    }
}

#[tokio::test]
async fn waiting_for_an_agent_asks_nobody() {
    let (rig, turn) = Rig::with_ours(EDIT).await;
    rig.show(card("w1", WAIT, &json!({ "id": "a" }))).await;
    match rig.script.called("reply", 1).await {
        Call::Reply { reply, .. } => {
            let once = Reply::Approve {
                option_id: "yes".into(),
            };
            assert_eq!(reply, once);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(
        closed_by(&rig.page),
        [(format!("{turn}/w1"), ClosedBy::User)]
    );
    // The same words as a shell command are one.
    let shell = card_of("w2", WAIT, "x".into(), "command");
    rig.show(shell).await;
    rig.page.phase(Phase::Waiting).await;
}

// ------------------------------------------------------------- the end of the turn

async fn at_work(shape: Shape) -> (Rig, String, Start) {
    let (rig, turn) = Rig::with_ours(shape).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    (rig, turn, start)
}

#[tokio::test]
async fn whoever_was_asked_stops_with_the_turn() {
    let (rig, _, mut start) = at_work(EDIT).await;
    rig.later("next").await;
    rig.emit(turn_done(Outcome::Done)).await;
    is_over(&mut start).await;
    rig.asked(2).await;
    // The connection stayed, and nothing reads as work in the background.
    assert_eq!(
        rig.script.names().iter().filter(|n| **n == "open").count(),
        1
    );
    assert!(!rig.script.names().contains(&"close"));
    let standings = rig.host.world(|world| world.standings.clone());
    assert!(standings.iter().all(|one| !one.summary.background));
    let logged = rig.logged();
    assert_eq!(others_in(&logged), [(SubagentStatus::Stopped, None)]);
    assert_eq!(logged.turns[0].outcome, Some(Outcome::Done));
}

#[tokio::test]
async fn whoever_was_asked_stops_however_the_turn_ends() {
    for how in ["stop", "exit", "log", "quit", "failed"] {
        if how == "log" && !cfg!(windows) {
            // Only there a lock keeps others from writing.
            continue;
        }
        let (rig, _, mut start) = at_work(EDIT).await;
        match how {
            "stop" => {
                rig.handle.stop().await.unwrap();
                // Before the agent has stopped.
                is_over(&mut start).await;
                assert_eq!(rig.page.count("turnEnded"), 0);
                rig.emit(turn_done(Outcome::Stopped)).await;
                rig.page.ended(1).await;
                assert!(!rig.script.names().contains(&"close"), "nothing is left");
            }
            "exit" => rig.emit(exited("boom")).await,
            "failed" => rig.emit(turn_done(Outcome::Failed)).await,
            "quit" => rig.handle.shutdown().await,
            _ => {
                let path = rig.root.path().join("s1").join("log.jsonl");
                let file = std::fs::File::open(path).unwrap();
                file.lock().unwrap();
                rig.emit(tool("t", "done")).await;
                is_over(&mut start).await;
                rig.page.ended(1).await;
                let stopped = |event: &SessionEvent| match event {
                    SessionEvent::ItemUpserted {
                        item: Item::Subagent { status, .. },
                        ..
                    } => (*status == SubagentStatus::Stopped).then_some(()),
                    _ => None,
                };
                rig.page.see("the item's end", 1, stopped).await;
                file.unlock().unwrap();
                continue;
            }
        }
        if how != "stop" {
            is_over(&mut start).await;
        }
        if how != "quit" {
            rig.page.phase(Phase::Idle).await;
        }
        assert_eq!(rig.others(), [(SubagentStatus::Stopped, None)], "{how}");
    }
}

/// The answer of a plan turn is still being read, and the turn is over.
#[tokio::test]
async fn a_turn_that_is_ending_asks_nobody_more() {
    let (rig, _, mut start) = at_work(PLAN).await;
    rig.answer("r2", "Y", "yes").await.unwrap();
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.artifact_gate = Some(Arc::clone(&gate)));
    rig.emit(text("m", "The plan.", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    until(&rig.host.changed, "the answer", || {
        (!rig.host.world.lock().unwrap().answers.is_empty()).then_some(())
    })
    .await;
    let none = asks_text::NO_TURN;
    assert_eq!(rig.refused(Agent::Codex, "Y").await, none);
    // There is nothing of the CLI's left to end.
    rig.handle.stop().await.unwrap();
    is_over(&mut start).await;
    gate.add_permits(1);
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    assert!(!rig.script.names().contains(&"close"));
}

/// Its agent decides itself when to ask, and is still finishing.
#[tokio::test]
async fn a_turn_that_was_stopped_asks_nobody_more() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.page.count("turnEnded"), 0);
    let none = asks_text::NO_TURN;
    assert_eq!(rig.refused(Agent::Codex, "X").await, none);
}

/// The disk refused a line, so nothing of the turn's end was told or written.
#[cfg(windows)]
#[tokio::test]
async fn a_turn_after_one_the_log_lost_asks_as_many_as_any() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.answer("r1", "X", "yes").await.unwrap();
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    for _ in 0..4 {
        let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
        rig.ends(&start).await;
    }
    let four = asks_text::FOUR_THIS_TURN;
    assert_eq!(rig.refused(Agent::Codex, "X").await, four);
    let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
    file.lock().unwrap();
    rig.emit(tool("t", "done")).await;
    rig.page.ended(1).await;
    file.unlock().unwrap();
    rig.let_go().await;
    rig.send("more").await;
    rig.asked(2).await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.configure(json!({ "permission": "askAll" }))
        .await
        .unwrap();
    let refused = rig.refused(Agent::Codex, "Y").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

/// What held in the user's turn says nothing of the one the CLI begins, which runs with what the
/// connection has.
#[tokio::test]
async fn a_change_in_one_turn_ends_with_it_before_the_clis_own_too() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(json!({ "permission": "askAll" }))
        .await
        .unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    rig.emit(cli_turn(None)).await;
    rig.page.phase(Phase::Running).await;
    assert!(rig.call(Agent::Codex, "X").await.is_err());
}

/// It is prepared with what the user set for it, whatever becomes of a change from before it.
#[tokio::test]
async fn a_change_from_before_a_turn_isnt_its_level() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.finish(1).await;
    rig.script.hold("configure");
    let first = rig.change(json!({ "permission": "full" }));
    rig.configured(1).await;
    let second = rig.change(json!({ "permission": "askAll" }));
    rig.changed(2, |patch| patch.permission).await;
    rig.send_and_forget("more");
    rig.page.phase(Phase::Starting).await;
    rig.script.release("configure");
    rig.configured(2).await;
    assert_eq!(first.await.unwrap().now, ["permission"]);
    rig.script.fail("configure", "refused");
    rig.script.release("configure");
    assert_eq!(second.await.unwrap().next_turn, ["permission"]);
    assert_eq!(rig.configured(3).await.permission, Permission::AskAll);
    rig.script.mend("configure");
    rig.script.release("configure");
    rig.asked(2).await;
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

/// Nobody asked for such a turn, so a level that waits can only make it stricter.
#[tokio::test]
async fn a_level_that_waits_loosens_no_turn_of_the_clis_own() {
    let to = |level: &str| json!({ "permission": level });
    for (runs, waits) in [("askAll", "full"), ("full", "askAll")] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.configure(to(runs)).await.unwrap();
        rig.script.set_applied(Applied::NextTurn);
        rig.configure(to(waits)).await.unwrap();
        let started = rig.call(Agent::Codex, "X").await;
        assert_eq!(started.is_ok(), runs == "full");
        rig.finish(1).await;
        rig.emit(cli_turn(None)).await;
        rig.page.phase(Phase::Running).await;
        let refused = rig.refused(Agent::Codex, "X").await;
        assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
        // It is shown at what it has all the same.
        let turn = rig.look().await.turns.pop().unwrap();
        assert_eq!(json!(turn.permission), runs);
        rig.marks(&["permission"]).await;
        rig.finish(2).await;
        rig.started("more").await;
        let started = rig.call(Agent::Codex, "X").await;
        assert_eq!(started.is_ok(), waits == "full", "the user's own");
    }
}

/// A message's settings can reach the agent after the CLI's own turn has taken its place, and that
/// turn's record goes on saying the level it began with.
#[tokio::test]
async fn a_stricter_level_that_arrives_in_a_turn_of_the_clis_own_counts_there() {
    let to = |level: &str| json!({ "permission": level });
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(to("full")).await.unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.finish(1).await;
    rig.script.set_applied(Applied::Reopen);
    rig.configure(to("askAll")).await.unwrap();
    rig.script.hold("configure");
    rig.send_and_forget("more");
    rig.configured(3).await;
    rig.emit(cli_turn(None)).await;
    rig.marks(&["permission"]).await;
    rig.script.set_applied(Applied::Now);
    rig.script.release("configure");
    rig.told_last(&[]).await;
    let turn = rig.look().await.turns.pop().unwrap();
    let has = (turn.trigger, turn.permission);
    assert_eq!(has, (Trigger::Agent, Permission::Full));
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

impl Rig {
    /// The connection has `had`, and a turn of the CLI's own begins while `sent`, which came with
    /// a message, is still on its way to it.
    async fn before_it_arrives(had: &str, sent: &str) -> Self {
        let to = |level: &str| json!({ "permission": level });
        let (rig, _) = Self::with_ours(EDIT).await;
        rig.configure(to(had)).await.unwrap();
        rig.finish(1).await;
        rig.script.set_applied(Applied::Reopen);
        rig.configure(to(sent)).await.unwrap();
        rig.script.hold("configure");
        rig.send_and_forget("more");
        rig.configured(3).await;
        rig.emit(cli_turn(None)).await;
        rig.marks(&["permission"]).await;
        rig
    }

    /// The driver says that the running turn has it now.
    async fn arrives(&self) {
        self.script.set_applied(Applied::Now);
        self.script.release("configure");
        self.told_last(&[]).await;
    }

    /// The connection has `had`, and a turn of the CLI's own begins while the message that brings
    /// `sent` is still on its way to it.
    async fn sent_meanwhile(shape: Shape, had: Value, sent: Value) -> Self {
        let (rig, _) = Self::with_ours(shape).await;
        rig.configure(had).await.unwrap();
        rig.finish(1).await;
        rig.script.set_applied(Applied::NextTurn);
        rig.configure(sent).await.unwrap();
        rig.script.hold("startTurn");
        rig.send_and_forget("more");
        rig.asked(2).await;
        rig.emit(cli_turn(None)).await;
        rig.look().await;
        rig
    }

    /// The driver has taken the message, so the running turn can have either level.
    async fn is_taken(&self) {
        self.script.release("startTurn");
        let is_behind = |event: &SessionEvent| match event {
            SessionEvent::TurnStarted { turn } => (turn.prompt.text == "more").then_some(()),
            _ => None,
        };
        self.page.see("ours behind it", 2, is_behind).await;
    }

    /// Both, and then the user picks `had` again, which waits.
    async fn taken_meanwhile(shape: Shape, had: Value, sent: Value) -> Self {
        let rig = Self::sent_meanwhile(shape, had.clone(), sent).await;
        rig.is_taken().await;
        rig.configure(had).await.unwrap();
        rig
    }

    fn sending(&self, text: &str) -> tokio::task::JoinHandle<Sent> {
        let (handle, prompt) = (self.handle.clone(), plain_prompt(text));
        tokio::spawn(async move { handle.send(prompt, Delivery::Auto, None).await.unwrap() })
    }

    /// Makes a change, the `times`th that the driver is told, and keeps its answer back until a
    /// `release`.
    async fn change_on_its_way(
        &self,
        times: usize,
        patch: Value,
    ) -> tokio::task::JoinHandle<ConfigureResult> {
        self.script.hold("configure");
        let change = self.change(patch);
        self.configured(times).await;
        change
    }
}

/// The turn has it and the user picked it, whatever its record says.
#[tokio::test]
async fn a_looser_level_that_arrives_in_a_turn_of_the_clis_own_counts_there() {
    let rig = Rig::before_it_arrives("askAll", "full").await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    rig.arrives().await;
    let turn = rig.look().await.turns.pop().unwrap();
    let has = (turn.trigger, turn.permission);
    assert_eq!(has, (Trigger::Agent, Permission::AskAll));
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
}

/// The turn keeps the stricter one, although it began at the level that is picked again.
#[tokio::test]
async fn a_stricter_level_that_arrived_stays_when_the_looser_one_waits() {
    for waits in [Applied::NextTurn, Applied::Reopen] {
        let rig = Rig::before_it_arrives("full", "askAll").await;
        rig.arrives().await;
        rig.script.set_applied(waits);
        rig.script.release("configure");
        let told = rig.configure(json!({ "permission": "full" })).await;
        assert_eq!(told.unwrap().next_turn, ["permission"], "{waits:?}");
        let refused = rig.refused(Agent::Codex, "X").await;
        assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
    }
}

/// The level is that other agent's then, so the connection never hears of it.
#[tokio::test]
async fn a_stricter_level_that_arrived_stays_when_another_agent_is_picked() {
    let rig = Rig::before_it_arrives("full", "askAll").await;
    rig.arrives().await;
    for patch in [json!({ "agent": "codex" }), json!({ "permission": "full" })] {
        rig.configure(patch).await.unwrap();
    }
    let told = rig.script.names();
    assert_eq!(told.iter().filter(|name| **name == "configure").count(), 3);
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

/// Nobody hears from when on the message's settings count.
#[tokio::test]
async fn a_turn_that_may_have_a_stricter_level_needs_a_yes() {
    let to = |level: &str| json!({ "permission": level });
    let rig = Rig::taken_meanwhile(EDIT, to("full"), to("askAll")).await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

#[tokio::test]
async fn whoever_a_turn_that_may_only_plan_asks_has_no_web() {
    let to = |access: &str| json!({ "access": access });
    let rig = Rig::taken_meanwhile(PLAN, to("research"), to("plan")).await;
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    assert_eq!(shown.why, asks_text::why(Some(Agent::Codex), false));
    rig.press(&shown, "yes").await.unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Plan);
}

/// The driver is sure of its settings again, but the turn may have the ones that failed.
#[tokio::test]
async fn a_stricter_level_that_failed_needs_a_yes_until_the_turn_ends() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    let stricter = json!({ "permission": "askAll" });
    rig.script.fail("configure", "no answer");
    rig.configure(stricter.clone()).await.unwrap();
    rig.script.mend("configure");
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(stricter).await.unwrap();
    rig.configured(3).await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

/// The driver may have taken the stricter level with the message all the same.
#[tokio::test]
async fn a_start_that_failed_leaves_the_clis_own_turn_with_an_unsure_level() {
    let to = |level: &str| json!({ "permission": level });
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(to("full")).await.unwrap();
    rig.finish(1).await;
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(to("askAll")).await.unwrap();
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("more");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.configure(to("full")).await.unwrap();
    rig.emit(cli_turn(None)).await;
    rig.page.phase(Phase::Running).await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    assert!(!rig.script.names().contains(&"close"));
}

/// The agent may go by the message's level from the moment it is sent, whatever is picked since.
#[tokio::test]
async fn a_stricter_level_on_its_way_with_a_message_needs_a_yes() {
    let to = |level: &str| json!({ "permission": level });
    let no = asks_text::NOT_ALLOWED;
    let rig = Rig::sent_meanwhile(EDIT, to("full"), to("askAll")).await;
    let again = rig.change(to("full"));
    rig.changed(3, |patch| patch.permission).await;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    rig.is_taken().await;
    again.await.unwrap();
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

#[tokio::test]
async fn a_stricter_level_on_its_way_before_a_message_needs_a_yes() {
    let rig = Rig::before_it_arrives("full", "askAll").await;
    rig.change(json!({ "permission": "full" }));
    rig.changed(3, |patch| patch.permission).await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
}

/// The answer decides whether the turn goes on at the level it had.
#[tokio::test]
async fn a_stricter_level_on_its_way_needs_a_yes_until_it_is_said_to_wait() {
    let to = |level: &str| json!({ "permission": level });
    for (answer, starts) in [(Applied::NextTurn, true), (Applied::Now, false)] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.configure(to("full")).await.unwrap();
        let change = rig.change_on_its_way(2, to("askAll")).await;
        let no = asks_text::NOT_ALLOWED;
        assert_eq!(rig.refused(Agent::Codex, "X").await, no, "{answer:?}");
        rig.script.set_applied(answer);
        rig.script.release("configure");
        change.await.unwrap();
        let started = rig.call(Agent::Codex, "X").await;
        assert_eq!(started.is_ok(), starts, "{answer:?}");
    }
}

#[tokio::test]
async fn a_looser_level_on_its_way_counts_once_it_is_in_force() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    let change = rig
        .change_on_its_way(1, json!({ "permission": "full" }))
        .await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    rig.script.release("configure");
    assert_eq!(change.await.unwrap().now, ["permission"]);
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
}

/// Its request doesn't mention the web either, also when the turn keeps it after all.
#[tokio::test]
async fn whoever_is_asked_while_a_plan_is_on_its_way_has_no_web() {
    let to = |access: &str| json!({ "access": access });
    let (rig, _) = Rig::with_ours(PLAN).await;
    rig.configure(to("research")).await.unwrap();
    rig.change_on_its_way(2, to("plan")).await;
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    assert_eq!(shown.why, asks_text::why(Some(Agent::Codex), false));
    rig.script.set_applied(Applied::NextTurn);
    // The answer to the request goes out behind the change.
    let released = async { rig.script.release("configure") };
    let (pressed, ()) = tokio::join!(rig.press(&shown, "yes"), released);
    pressed.unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Plan);

    // One that was asked for before it was sent.
    let (rig, _) = Rig::with_ours(PLAN).await;
    rig.configure(to("research")).await.unwrap();
    rig.answer("r1", "X", "yes").await.unwrap();
    rig.change_on_its_way(2, to("plan")).await;
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Plan);
}

/// A message whose start has no answer yet.
struct Unanswered {
    name: &'static str,
    /// Permissions: in force since the turn before, picked behind it, and picked meanwhile.
    had: &'static str,
    picked: Option<&'static str>,
    meanwhile: Option<&'static str>,
    /// What the user presses, and the task that is asked for then.
    yes: (&'static str, &'static str),
    /// What the message's own turn has, and whether that starts another agent.
    own: Permission,
    starts: bool,
}

const UNANSWERED: [Unanswered; 5] = [
    Unanswered {
        name: "a looser pick",
        had: "askAll",
        picked: Some("full"),
        meanwhile: None,
        yes: ("yes", "X"),
        own: Permission::Full,
        starts: true,
    },
    Unanswered {
        name: "a looser pick meanwhile",
        had: "askAll",
        picked: None,
        meanwhile: Some("full"),
        yes: ("yes", "X"),
        own: Permission::AskAll,
        starts: false,
    },
    Unanswered {
        name: "a stricter pick meanwhile",
        had: "full",
        picked: None,
        meanwhile: Some("askAll"),
        yes: ("yes", "X"),
        own: Permission::Full,
        starts: true,
    },
    Unanswered {
        name: "no pick",
        had: "full",
        picked: None,
        meanwhile: None,
        yes: ("yes", "X"),
        own: Permission::Full,
        starts: true,
    },
    Unanswered {
        name: "a yes for the session",
        had: "askAll",
        picked: None,
        meanwhile: None,
        yes: ("always", "another"),
        own: Permission::AskAll,
        starts: true,
    },
];

impl Rig {
    /// Nothing but a yes starts another agent. The driver gets the user's answer behind the start.
    async fn only_a_yes_starts(&self, case: &Unanswered) -> tokio::task::JoinHandle<Replied> {
        let Unanswered { name, yes, .. } = case;
        let started = self
            .call(Agent::Codex, "X")
            .await
            .map(|start| start.item_id);
        assert_eq!(started, Err(asks_text::NOT_ALLOWED.to_string()), "{name}");
        let shown = self.show(card("r1", ASK, &input("codex", "X"))).await;
        let (handle, option_id) = (self.handle.clone(), yes.0.to_string());
        let pressed = tokio::spawn(async move {
            let reply = Reply::Approve { option_id };
            handle.reply(shown.id, reply).await.unwrap()
        });
        let closed = |event: &SessionEvent| {
            matches!(event, SessionEvent::RequestClosed { .. }).then_some(())
        };
        self.page.see("the answer", 1, closed).await;
        assert!(self.call(Agent::Codex, yes.1).await.is_ok(), "{name}");
        pressed
    }

    /// The start is answered, so the message's own turn is the one that asks.
    async fn goes_by_its_own_level(&self, case: &Unanswered) {
        let turn = self.look().await.turns.pop().unwrap();
        let has = (turn.trigger, turn.permission);
        assert_eq!(has, (Trigger::User, case.own), "{}", case.name);
        let started = self.call(Agent::Codex, "Y").await;
        assert_eq!(started.is_ok(), case.starts, "{}", case.name);
    }
}

/// Until the start is answered, the turn that asks may be one that the CLI began.
#[tokio::test]
async fn only_a_yes_counts_while_the_message_is_on_its_way() {
    let to = |level: &str| json!({ "permission": level });
    for case in &UNANSWERED {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.configure(to(case.had)).await.unwrap();
        rig.finish(1).await;
        rig.script.set_applied(Applied::NextTurn);
        if let Some(picked) = case.picked {
            rig.configure(to(picked)).await.unwrap();
        }
        let gate = Arc::new(Semaphore::new(0));
        rig.host
            .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
        rig.script.hold("startTurn");
        let sending = rig.sending("more");
        rig.page.phase(Phase::Starting).await;
        if let Some(meanwhile) = case.meanwhile {
            rig.configure(to(meanwhile)).await.unwrap();
        }
        gate.add_permits(9);
        rig.asked(2).await;
        let pressed = rig.only_a_yes_starts(case).await;
        rig.script.release("startTurn");
        assert_eq!(sending.await.unwrap(), Sent::Started);
        pressed.await.unwrap();
        rig.goes_by_its_own_level(case).await;
    }
}

/// The start waits behind a call that has no answer yet, so the driver hasn't heard of it.
#[tokio::test]
async fn only_a_yes_counts_while_the_start_waits_for_another_call() {
    let to = |level: &str| json!({ "permission": level });
    for case in &UNANSWERED {
        let (rig, turn) = Rig::with_ours(EDIT).await;
        rig.configure(to(case.had)).await.unwrap();
        // So the message brings its settings again, and the other call comes between them and it.
        rig.script.set_applied(Applied::InPart);
        let mut patch = case.picked.map_or(json!({}), to);
        patch["model"] = json!("m2");
        rig.configure(patch).await.unwrap();
        rig.script.set_applied(Applied::NextTurn);
        rig.emit(tool("bg", "running")).await;
        rig.finish(1).await;
        rig.script.hold("configure");
        rig.script.hold("stopItem");
        let sending = rig.sending("more");
        rig.configured(3).await;
        let (handle, item) = (rig.handle.clone(), format!("{turn}/bg"));
        let stopping = tokio::spawn(async move { handle.stop_item(item).await });
        rig.look().await;
        rig.script.release("configure");
        rig.script.called("stopItem", 1).await;
        rig.page.phase(Phase::Running).await;
        let change = case.meanwhile.map(|level| rig.change(to(level)));
        if change.is_some() {
            rig.changed(2, |patch| patch.permission).await;
        }
        let pressed = rig.only_a_yes_starts(case).await;
        let starts = |name: &&&str| **name == "startTurn";
        assert_eq!(rig.script.names().iter().filter(starts).count(), 1);
        rig.script.release("stopItem");
        stopping.await.unwrap().unwrap();
        assert_eq!(sending.await.unwrap(), Sent::Started);
        if let Some(change) = change {
            rig.script.release("configure");
            assert_eq!(change.await.unwrap().next_turn, ["permission"]);
        }
        pressed.await.unwrap();
        rig.goes_by_its_own_level(case).await;
    }
}

/// At Auto it doesn't: Claude can leave that with its model.
#[tokio::test]
async fn a_model_on_its_way_leaves_never_asks_sure() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.change_on_its_way(2, json!({ "model": "m2" })).await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
}

impl Rig {
    /// The running turn is at Auto, by the first change that its driver was told.
    pub(super) async fn at_auto(agent: Agent) -> Self {
        let rig = Self::of(agent, EDIT).await;
        rig.host.world(|world| world.mcp = vec![server(AGENTS_ID)]);
        rig.started("go").await;
        rig.heard().await;
        let capabilities = full();
        rig.emit(DriverEvent::Capabilities { capabilities }).await;
        let can = |event: &SessionEvent| match event {
            SessionEvent::ConnectionChanged { capabilities, .. } => {
                (*capabilities == full()).then_some(())
            }
            _ => None,
        };
        rig.page.see("Auto", 1, can).await;
        let told = rig.configure(json!({ "permission": "auto" })).await;
        assert_eq!(told.unwrap().now, ["permission"]);
        rig
    }

    /// A session at Never asks whose agent has read a message. It has no open connection.
    async fn resting(agent: Agent) -> Self {
        let rig = Self::of(agent, EDIT).await;
        rig.host.world(|world| world.mcp = vec![server(AGENTS_ID)]);
        let level = json!({ "permission": "full" });
        rig.configure(level).await.unwrap();
        rig.reads_one_and_closes().await;
        rig
    }
}

/// Claude can leave Auto with its model, and its driver says whether it may have.
#[tokio::test]
async fn a_failed_model_change_that_may_have_ended_auto_needs_a_yes() {
    for is_unsure in [true, false] {
        let rig = Rig::at_auto(Agent::Claude).await;
        rig.script.set_unsure_of_permission(is_unsure);
        rig.script.fail("configure", "no answer");
        let marks: &[&str] = match is_unsure {
            true => &["model", "permission"],
            false => &["model"],
        };
        for model in ["m2", "m"] {
            rig.configure(json!({ "model": model })).await.unwrap();
            rig.marks(marks).await;
        }
        for turn in ["ours", "own"] {
            if is_unsure {
                let no = asks_text::NOT_ALLOWED;
                assert_eq!(rig.refused(Agent::Codex, "X").await, no, "{turn}");
                rig.answer(turn, "X", "yes").await.unwrap();
            }
            assert!(rig.call(Agent::Codex, "X").await.is_ok(), "{turn}");
            if turn == "ours" {
                rig.finish(1).await;
                rig.marks(marks).await;
                rig.emit(cli_turn(None)).await;
                rig.marks(marks).await;
            }
        }
        rig.script.mend("configure");
        rig.script.set_unsure_of_permission(false);
        let told = rig.configure(json!({ "model": "m2" })).await.unwrap();
        assert_eq!(told.now, ["model"]);
        rig.marks(&[]).await;
        assert!(rig.call(Agent::Codex, "Y").await.is_ok());
    }
}

/// Until its answer nobody knows whether Claude is still there.
#[tokio::test]
async fn a_model_on_its_way_to_claude_leaves_auto_unsure() {
    let model = || json!({ "model": "m2" });
    let rig = Rig::at_auto(Agent::Claude).await;
    let change = rig.change_on_its_way(2, model()).await;
    let wait = "The user is changing this session's model. Try again in a moment.";
    assert_eq!(rig.refused(Agent::Codex, "X").await, wait);
    rig.marks(&[]).await;
    rig.script.release("configure");
    assert_eq!(change.await.unwrap().now, ["model"]);
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    assert_eq!(rig.page.count("nextTurnChanged"), 0, "no mark ever came");

    for (agent, patch, expected) in [
        (Agent::Claude, json!({ "effort": "low" }), None),
        (Agent::Codex, model(), None),
        (
            Agent::Claude,
            json!({ "model": "m2", "permission": "askAll" }),
            Some(asks_text::NOT_ALLOWED),
        ),
    ] {
        let rig = Rig::at_auto(agent).await;
        rig.change_on_its_way(2, patch.clone()).await;
        let started = rig.call(Agent::Codex, "X").await;
        let refused = started.err();
        assert_eq!(refused.as_deref(), expected, "{agent:?} {patch}");
    }
}

/// Codex opens every conversation read-only and gets Edit with the first message. Claude is
/// started with it.
#[tokio::test]
async fn a_turn_codex_begins_before_the_first_message_needs_a_yes() {
    for agent in [Agent::Claude, Agent::Codex] {
        let rig = Rig::resting(agent).await;
        rig.overtaken_while_it_opens().await;
        rig.opens_at_last().await;
        if agent == Agent::Codex {
            rig.marks(&["effort", "access"]).await;
            let no = asks_text::NOT_ALLOWED;
            assert_eq!(rig.refused(Agent::Codex, "X").await, no);
            rig.answer("r1", "X", "yes").await.unwrap();
        } else {
            rig.marks(&[]).await;
        }
        assert!(rig.call(Agent::Codex, "X").await.is_ok(), "{agent:?}");
        let again = rig.configure(json!({ "access": "edit" })).await.unwrap();
        assert_eq!(again.now.is_empty(), agent == Agent::Codex, "{again:?}");
        rig.emit(turn_done(Outcome::Done)).await;
        rig.asked(2).await;
        rig.heard().await;
        rig.marks(&[]).await;
        assert!(rig.call(Agent::Codex, "Y").await.is_ok(), "{agent:?}");
        rig.finish(4).await;
        rig.emit(cli_turn(None)).await;
        rig.marks(&[]).await;
        assert!(rig.call(Agent::Codex, "Z").await.is_ok(), "{agent:?}");
    }
}

/// The one-shot runner finds out only when it has the message, which has brought the level by then.
#[tokio::test]
async fn a_conversation_that_starts_over_under_a_message_needs_no_yes() {
    let rig = Rig::resting(Agent::Codex).await;
    rig.started("two").await;
    rig.heard().await;
    let reason = "gone".to_string();
    rig.emit(DriverEvent::Fresh { reason }).await;
    rig.asked(3).await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
}

/// Whatever becomes of the message that Codex gets meanwhile.
#[tokio::test]
async fn a_turn_codex_began_read_only_stays_so_to_its_end() {
    for is_taken in [true, false] {
        let rig = Rig::resting(Agent::Codex).await;
        rig.script.hold("startTurn");
        if !is_taken {
            rig.script.fail("startTurn", "no");
        }
        rig.send_and_forget("two");
        rig.asked(2).await;
        rig.emit(cli_turn(None)).await;
        rig.marks(&["effort", "access"]).await;
        rig.script.release("startTurn");
        if is_taken {
            let is_behind = |event: &SessionEvent| match event {
                SessionEvent::TurnStarted { turn } => (turn.prompt.text == "two").then_some(()),
                _ => None,
            };
            rig.page.see("ours behind it", 2, is_behind).await;
        }
        rig.marks(&["effort", "access"]).await;
        let no = asks_text::NOT_ALLOWED;
        assert_eq!(rig.refused(Agent::Codex, "X").await, no, "{is_taken}");
        if !is_taken {
            // The message comes again and is refused again, so Codex still has less.
            rig.script.release("startTurn");
            rig.emit(turn_done(Outcome::Done)).await;
            assert_eq!(rig.page.ended(4).await.0, Outcome::Failed);
            rig.page.phase(Phase::Idle).await;
            rig.marks(&["effort", "access"]).await;
            rig.emit(cli_turn(None)).await;
            rig.marks(&["effort", "access"]).await;
            assert_eq!(rig.refused(Agent::Codex, "Y").await, no);
        }
    }
}

/// Codex's driver holds the report of such a turn back until our start is answered, so it can come
/// after that, and a call from the turn before it.
#[tokio::test]
async fn a_turn_codex_began_read_only_is_marked_when_it_is_named_late() {
    let rig = Rig::resting(Agent::Codex).await;
    rig.started("two").await;
    rig.page.phase(Phase::Running).await;
    rig.marks(&[]).await;
    let no = asks_text::NOT_ALLOWED;
    assert_eq!(rig.refused(Agent::Codex, "W").await, no);
    rig.emit(cli_turn(None)).await;
    rig.marks(&["effort", "access"]).await;
    rig.heard().await;
    rig.marks(&["effort", "access"]).await;
    assert_eq!(rig.refused(Agent::Codex, "X").await, no);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(3).await;
    rig.heard().await;
    rig.marks(&[]).await;
    assert!(rig.call(Agent::Codex, "Y").await.is_ok());
    rig.finish(4).await;
    rig.emit(cli_turn(None)).await;
    rig.marks(&[]).await;
    assert!(rig.call(Agent::Codex, "Z").await.is_ok());
}

/// Codex has the access from the message it took, also when nobody read that.
#[tokio::test]
async fn the_message_that_brings_codex_its_access_leaves_no_mark() {
    for is_resumed in [true, false] {
        let rig = match is_resumed {
            true => Rig::resting(Agent::Codex).await,
            false => Rig::of(Agent::Codex, EDIT).await,
        };
        let nth = usize::from(is_resumed) + 1;
        rig.script.hold("open");
        rig.script.hold("startTurn");
        rig.send_and_forget("on");
        rig.script.called("open", nth).await;
        rig.marks(&[]).await;
        rig.opens_at_last().await;
        rig.asked(nth).await;
        rig.marks(&[]).await;
        rig.script.release("startTurn");
        rig.page.phase(Phase::Running).await;
        rig.marks(&[]).await;
        rig.stops_unread(nth).await;
        rig.marks(&[]).await;
        rig.emit(cli_turn(None)).await;
        rig.marks(&[]).await;
    }
}

/// The driver had taken the stricter level for the next turn, so it may have that one by now.
#[tokio::test]
async fn a_level_picked_again_that_nobody_confirmed_needs_a_yes() {
    let to = |level: &str| json!({ "permission": level });
    for fails in [true, false] {
        let (rig, _) = Rig::with_ours(EDIT).await;
        rig.configure(to("full")).await.unwrap();
        rig.script.set_applied(Applied::NextTurn);
        rig.configure(to("askAll")).await.unwrap();
        assert!(rig.call(Agent::Codex, "X").await.is_ok(), "{fails}");
        rig.script.set_applied(Applied::InPart);
        if fails {
            rig.script.fail("configure", "no answer");
        }
        rig.configure(to("full")).await.unwrap();
        let no = asks_text::NOT_ALLOWED;
        assert_eq!(rig.refused(Agent::Codex, "Y").await, no, "{fails}");
        rig.answer("r1", "Y", "yes").await.unwrap();
        assert!(rig.call(Agent::Codex, "Y").await.is_ok(), "{fails}");
    }
}

/// It was sent at the looser level, and its record goes on saying so.
#[tokio::test]
async fn a_stricter_level_reaches_the_message_behind_the_clis_own_turn() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.finish(1).await;
    rig.started("more").await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    let told = rig.configure(json!({ "permission": "askAll" })).await;
    assert_eq!(told.unwrap().now, ["permission"]);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    let turn = rig.look().await.turns.pop().unwrap();
    let has = (turn.trigger, turn.permission, turn.outcome);
    assert_eq!(has, (Trigger::User, Permission::Full, None));
    let refused = rig.refused(Agent::Codex, "X").await;
    assert!(refused.contains("didn't ask in GitDesktop"), "{refused}");
}

/// Where both let it decide itself, it does.
#[tokio::test]
async fn a_turn_of_the_clis_own_asks_others_where_nothing_stricter_waits() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    rig.page.phase(Phase::Running).await;
    assert!(rig.call(Agent::Codex, "X").await.is_ok());
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(json!({ "access": "plan" })).await.unwrap();
    assert!(rig.call(Agent::Codex, "Y").await.is_err());
}

#[tokio::test]
async fn whoever_a_turn_of_the_clis_own_asks_has_no_web_that_waits() {
    for (runs, waits) in [("research", "plan"), ("plan", "research")] {
        let (rig, _) = Rig::with_ours(PLAN).await;
        rig.configure(json!({ "access": runs })).await.unwrap();
        rig.script.set_applied(Applied::NextTurn);
        rig.configure(json!({ "access": waits })).await.unwrap();
        rig.finish(1).await;
        rig.emit(cli_turn(None)).await;
        rig.page.phase(Phase::Running).await;
        let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
        assert_eq!(shown.why, asks_text::why(Some(Agent::Codex), false));
        rig.press(&shown, "yes").await.unwrap();
        let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
        assert_eq!(start.access, Access::Plan, "{runs} runs");
    }
}

/// The turn has the web again by the time of the yes, and the request didn't say so.
#[tokio::test]
async fn a_yes_brings_no_web_that_its_request_didnt_mention() {
    let to = |access: &str| json!({ "access": access });
    let (rig, _) = Rig::with_ours(PLAN).await;
    rig.configure(to("research")).await.unwrap();
    rig.finish(1).await;
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(to("plan")).await.unwrap();
    rig.emit(cli_turn(None)).await;
    rig.page.phase(Phase::Running).await;
    let shown = rig.show(card("r1", ASK, &input("codex", "X"))).await;
    assert_eq!(shown.why, asks_text::why(Some(Agent::Codex), false));
    rig.configure(to("research")).await.unwrap();
    rig.press(&shown, "yes").await.unwrap();
    let start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    assert_eq!(start.access, Access::Plan);

    rig.ends(&start).await;

    // The next request says so, and its yes counts no further than the level by then.
    for (id, task, by_then, expected) in [
        ("r2", "Y", "research", Access::Research),
        ("r3", "Z", "plan", Access::Plan),
    ] {
        let shown = rig.show(card(id, ASK, &input("codex", task))).await;
        assert_eq!(shown.why, asks_text::why(Some(Agent::Codex), true));
        rig.configure(to(by_then)).await.unwrap();
        rig.press(&shown, "yes").await.unwrap();
        let start = rig.call(Agent::Codex, task).await.ok().unwrap();
        assert_eq!(start.access, expected, "{task}");
    }
}

/// The CLI starts a turn of its own first, so ours never ran.
#[tokio::test]
async fn whoever_was_asked_stops_with_a_turn_that_is_withdrawn() {
    let (rig, _) = Rig::with_ours(EDIT).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    rig.configure(json!({ "permission": "full" }))
        .await
        .unwrap();
    rig.started("more").await;
    let mut start = rig.call(Agent::Codex, "X").await.ok().unwrap();
    rig.emit(cli_turn(None)).await;
    is_over(&mut start).await;
    rig.look().await;
    assert_eq!(rig.others(), [(SubagentStatus::Stopped, None)]);
}

#[tokio::test]
async fn the_end_of_another_agent_is_noted_in_its_turn() {
    let (rig, turn, start) = at_work(EDIT).await;
    rig.ends(&start).await;
    let fine = [(SubagentStatus::Done, Some("fine".into()))];
    assert_eq!(rig.others(), fine);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.others(), fine, "the end of the turn changes nothing");
    assert_eq!(start.turn_id, turn);
}

#[tokio::test]
async fn a_late_word_is_written_only_with_the_lock() {
    for is_held in [false, true] {
        let (rig, _, start) = at_work(EDIT).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.phase(Phase::Idle).await;
        rig.host.fire(Timer::IdleClose).await;
        rig.let_go().await;
        let dir = rig.root.path().join("s1");
        let lock = match is_held {
            true => DriverLock::acquire(&dir).await.unwrap(),
            false => None,
        };
        let before = SessionLog::length(&dir);
        rig.ends(&start).await;
        let expected = match is_held {
            true => (SubagentStatus::Stopped, None),
            false => (SubagentStatus::Done, Some("fine".into())),
        };
        assert_eq!(rig.others(), [expected]);
        assert_eq!(SessionLog::length(&dir) == before, is_held);
        drop(lock);
        rig.let_go().await;
    }
}

#[tokio::test]
async fn a_turn_that_waits_for_another_agent_isnt_quiet() {
    let (rig, _, start) = at_work(EDIT).await;
    rig.look().await;
    assert!(!rig.host.is_armed(Timer::Silence));
    rig.ends(&start).await;
    rig.host.armed(Timer::Silence).await;
}

// ------------------------------------------------------------- a session that was asked

impl Rig {
    /// A session at the turn another agent asked for.
    pub(super) async fn was_asked() -> Self {
        let rig = Self::new(PLAN).await;
        let sent = rig
            .handle
            .begin(plain_prompt("Look"), Trigger::Asked, false);
        assert_eq!(sent.await.unwrap(), Sent::Started);
        rig.asked(1).await;
        rig
    }

    pub(super) async fn first(&self) -> First {
        let first = tokio::time::timeout(HANG_GUARD, self.handle.first_answer()).await;
        first.expect("it ended").unwrap()
    }
}

fn note(code: &str) -> DriverEvent {
    DriverEvent::Note {
        code: code.into(),
        text: "x".into(),
    }
}

fn failed(error: &str) -> DriverEvent {
    match turn_done(Outcome::Failed) {
        DriverEvent::TurnDone {
            outcome,
            usage,
            cost_usd,
            held_steers,
            unread,
            ..
        } => DriverEvent::TurnDone {
            outcome,
            error: Some(error.into()),
            usage,
            cost_usd,
            held_steers,
            unread,
        },
        other => other,
    }
}

pub(super) fn plan_item() -> DriverEvent {
    let item = json!({
        "type": "plan", "id": "p", "title": "T", "markdown": "The plan.", "state": "ready",
        "missingPaths": [],
    });
    let item = serde_json::from_value(item).unwrap();
    DriverEvent::Item { item }
}

#[tokio::test]
async fn a_session_tells_how_the_turn_it_was_made_for_ended() {
    let done = || turn_done(Outcome::Done);
    let answer = |text: &str| First::Done(text.into());
    for (events, expected) in [
        (
            vec![text("a", "One", true), text("b", "Two", true), done()],
            answer("Two"),
        ),
        (vec![plan_item(), done()], answer("The plan.")),
        (
            vec![
                plan_item(),
                text("a", "Words", true),
                text("b", " ", true),
                done(),
            ],
            answer("Words"),
        ),
        (vec![done()], answer("")),
        (vec![note("limit"), failed("429")], First::Limited),
        (
            vec![failed("no such file")],
            First::Failed("no such file".into()),
        ),
        (vec![turn_done(Outcome::Declined)], First::Declined),
        (vec![turn_done(Outcome::Interrupted)], First::Interrupted),
        (vec![exited("boom")], First::Failed("boom".into())),
    ] {
        // Asked before it ends, and after.
        for is_early in [true, false] {
            let rig = Rig::was_asked().await;
            let ends = async {
                for event in events.clone() {
                    rig.emit(event).await;
                }
            };
            let first = if is_early {
                tokio::join!(biased; rig.first(), ends).0
            } else {
                ends.await;
                rig.page.ended(1).await;
                rig.first().await
            };
            assert_eq!(first, expected, "{events:?}");
        }
    }
}

/// The hook's words are for the user, whatever else the turn says.
#[tokio::test]
async fn whoever_asked_hears_plainly_that_a_hook_blocked_it() {
    for more in [None, Some(note("limit"))] {
        let rig = Rig::was_asked().await;
        for event in more.into_iter().chain(held_back(Outcome::Failed)) {
            rig.emit(event).await;
        }
        let expected = First::Failed("a hook of the user's blocked the request".into());
        assert_eq!(rig.first().await, expected);
        let error = rig.logged().turns[0].error.clone();
        assert_eq!(error.as_deref(), Some("blocked by hook"), "the session's");
    }
}

#[tokio::test]
async fn a_stopped_session_says_so_and_a_closed_one_answers_nobody() {
    let rig = Rig::was_asked().await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.first().await, First::Stopped);

    let rig = Rig::was_asked().await;
    let waits = tokio::spawn({
        let handle = rig.handle.clone();
        async move { handle.first_answer().await }
    });
    rig.look().await;
    rig.handle.shutdown().await;
    assert!(waits.await.unwrap().is_err());
}

/// The turn that asked ends as the one it asked for has just ended, and the user's next message is
/// under way by the time the Stop comes.
#[tokio::test]
async fn whoever_asked_stops_only_the_turn_it_asked_for() {
    let rig = Rig::was_asked().await;
    rig.later("Mine").await;
    rig.emit(text("a", "Yes", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(2).await;
    rig.handle.stop_first().await.unwrap();
    assert_eq!(rig.look().await.phase, Phase::Running);
    assert!(!rig.script.names().contains(&"interrupt"));
    assert_eq!(rig.first().await, First::Done("Yes".into()));
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.page.ended(2).await, (Outcome::Done, None));
}

#[tokio::test]
async fn a_message_of_the_users_goes_on_after_the_turn_that_was_asked_for() {
    for is_early in [true, false] {
        let rig = if is_early {
            // Its agent hasn't got the task yet.
            let rig = Rig::new(PLAN).await;
            let gate = Arc::new(Semaphore::new(0));
            rig.host
                .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
            let sent = rig
                .handle
                .begin(plain_prompt("Look"), Trigger::Asked, false);
            sent.await.unwrap();
            gate.add_permits(1);
            rig
        } else {
            Rig::was_asked().await
        };
        for mine in ["Mine", "And this"] {
            assert_eq!(rig.later(mine).await, Sent::Queued);
        }
        if is_early {
            rig.host.world(|world| world.prepare_gate = None);
        }
        rig.handle.stop_first().await.unwrap();
        if rig.script.names().contains(&"startTurn") && rig.logged().turns[0].outcome.is_none() {
            rig.emit(turn_done(Outcome::Stopped)).await;
        }
        assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
        assert_eq!(rig.first().await, First::Stopped);
        let mine = |text: &str| {
            let of = text.to_string();
            move |event: &SessionEvent| match event {
                SessionEvent::TurnStarted { turn } if turn.prompt.text == of => Some(()),
                _ => None,
            }
        };
        rig.page.see("the user's own", 1, mine("Mine")).await;
        let begun = || {
            let names = rig.script.names();
            names.iter().filter(|name| **name == "startTurn").count()
        };
        while rig.look().await.phase != Phase::Running {
            tokio::task::yield_now().await;
        }
        let before = begun();
        rig.emit(turn_done(Outcome::Done)).await;
        rig.asked(before + 1).await;
        assert_eq!(rig.logged().turns[2].prompt.text, "And this", "{is_early}");
    }
}

/// The user had stopped something there themselves: what waits since then waits for them.
#[tokio::test]
async fn a_queue_the_user_held_stays_held() {
    let rig = Rig::was_asked().await;
    rig.later("Mine").await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert_eq!(rig.logged().paused, Some(Paused::Restart));
    rig.handle.stop_first().await.unwrap();
    assert_eq!(rig.logged().turns.len(), 1);
    assert_eq!(rig.logged().paused, Some(Paused::Restart));
}

/// Their Stop is on its way to the agent when whoever asked ends too.
#[tokio::test]
async fn the_users_own_stop_holds_what_waits() {
    for goes_ahead in [false, true] {
        let rig = Rig::was_asked().await;
        rig.later("Mine").await;
        rig.handle.stop().await.unwrap();
        if goes_ahead {
            let id = rig.look().await.queue[0].id.clone();
            rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
        }
        rig.handle.stop_first().await.unwrap();
        rig.emit(turn_done(Outcome::Stopped)).await;
        assert_eq!(rig.first().await, First::Stopped);
        rig.look().await;
        if goes_ahead {
            // Their word after the Stop stands as well.
            rig.asked(2).await;
        } else {
            assert_eq!(rig.logged().paused, Some(Paused::Stopped));
            assert_eq!(rig.logged().turns.len(), 1);
        }
    }
}

#[tokio::test]
async fn an_agent_that_doesnt_start_fails_at_once() {
    let rig = Rig::new(PLAN).await;
    rig.script.fail("open", "not signed in");
    let begun = rig
        .handle
        .begin(plain_prompt("Look"), Trigger::Asked, false);
    begun.await.unwrap();
    rig.page.ended(1).await;
    assert_eq!(rig.first().await, First::Failed("not signed in".into()));
}

/// The CLI's own turn isn't the answer, and the request comes again after it as what it was.
#[tokio::test]
async fn a_turn_of_the_clis_own_is_no_answer() {
    // Its driver takes the request all the same, or it doesn't and the queue has it.
    for is_taken in [true, false] {
        let rig = Rig::new(PLAN).await;
        if !is_taken {
            rig.script.during("startTurn", vec![cli_turn(None)]);
            rig.script.fail("startTurn", "busy");
        }
        let begun = rig
            .handle
            .begin(plain_prompt("Look"), Trigger::Asked, false);
        begun.await.unwrap();
        rig.asked(1).await;
        if is_taken {
            rig.emit(cli_turn(None)).await;
        }
        let turns = async {
            rig.emit(text("a", "I woke up", true)).await;
            rig.look().await;
            rig.script.during("startTurn", Vec::new());
            rig.script.mend("startTurn");
            rig.emit(turn_done(Outcome::Done)).await;
            if !is_taken {
                rig.asked(2).await;
            }
            rig.emit(text("b", "Here", true)).await;
            rig.emit(turn_done(Outcome::Done)).await;
        };
        let (first, ()) = tokio::join!(rig.first(), turns);
        assert_eq!(first, First::Done("Here".into()), "{is_taken}");
        let turns = rig.logged().turns;
        let shown = turns.iter().filter(|turn| !turn.hidden);
        let shown: Vec<_> = shown.map(|turn| turn.trigger).collect();
        assert_eq!(shown, [Trigger::Agent, Trigger::Asked], "{is_taken}");
    }
}

/// It knows what it was told and nothing else, unlike a side chat of the user's.
#[tokio::test]
async fn whoever_was_asked_reads_nothing_of_the_conversation() {
    let rig = Rig::new(PLAN).await;
    let sessions = rig.root.path();
    for by_agent in [false, true] {
        let link = Link::SideOf {
            session_id: "p".into(),
            turn_id: Some("t".into()),
            by_agent,
        };
        let record = SessionRecord {
            links: vec![link],
            ..rig.logged().record
        };
        let from = fork::parent_turns_at(sessions, &record);
        let expected = (!by_agent).then(|| (sessions.join("p"), "t".to_string()));
        assert_eq!(from, expected);
    }
}

#[tokio::test]
async fn a_request_that_never_comes_again_was_cut_off() {
    let rig = Rig::was_asked().await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    assert_eq!(rig.first().await, First::Stopped);
}

#[tokio::test]
async fn a_message_into_the_turn_belongs_to_it() {
    let rig = Rig::was_asked().await;
    assert_eq!(rig.send("And there").await, Sent::Steered);
    rig.emit(text("a", "Both", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.first().await, First::Done("Both".into()));
}

#[tokio::test]
async fn what_works_on_behind_an_answer_ends_unless_it_works_for_the_user() {
    for by_user in [false, true] {
        let rig = Rig::was_asked().await;
        if by_user {
            rig.send("And there").await;
        }
        rig.emit(tool("cmd", "running")).await;
        rig.emit(text("a", "Yes", true)).await;
        rig.emit(turn_done(Outcome::Done)).await;
        assert_eq!(rig.first().await, First::Done("Yes".into()));
        rig.handle.let_go().await.unwrap();
        let is_closed = rig.script.names().contains(&"close");
        assert_eq!(is_closed, !by_user);
        let left = status_of(&rig.logged(), &format!("{}/cmd", rig.logged().turns[0].id));
        let expected = match by_user {
            true => ToolStatus::Running,
            false => ToolStatus::Stopped,
        };
        assert_eq!(left, Some(expected));
    }
}

/// One that is at rest gives its connection back in any case.
#[tokio::test]
async fn a_session_at_rest_is_let_go() {
    let rig = Rig::was_asked().await;
    rig.send("And there").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.first().await;
    // The steer nobody read goes out as the user's own next message.
    rig.asked(2).await;
    rig.handle.let_go().await.unwrap();
    assert!(!rig.script.names().contains(&"close"));
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.handle.let_go().await.unwrap();
    assert!(rig.script.names().contains(&"close"));
}
