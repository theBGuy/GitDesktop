//! Messages into a running turn, and answers after one.

use super::*;

fn read(id: &str) -> DriverEvent {
    DriverEvent::SteerRead { item_id: id.into() }
}

pub(super) fn done_holding(ids: &[&str]) -> DriverEvent {
    DriverEvent::TurnDone {
        outcome: Outcome::Done,
        error: None,
        usage: None,
        cost_usd: None,
        held_steers: ids.iter().map(|id| id.to_string()).collect(),
        unread: false,
    }
}

pub(super) fn started_with(ids: &[&str]) -> DriverEvent {
    DriverEvent::TurnStarted {
        prompt: None,
        steer_ids: ids.iter().map(|id| id.to_string()).collect(),
    }
}

impl Rig {
    /// Sends `text` into the running turn, and gives the id its driver knows it by.
    pub(super) async fn steered(&self, text: &str) -> String {
        let before = self.script.names();
        let before = before.iter().filter(|name| **name == "steer").count();
        assert_eq!(self.send(text).await, Sent::Steered);
        let Call::Steer { item_id, text: got } = self.script.called("steer", before + 1).await
        else {
            unreachable!()
        };
        assert_eq!(got, text);
        item_id
    }

    /// Every steer in the log: its text and what became of it.
    fn steers(&self) -> Vec<(String, SteerState)> {
        let turns = self.logged().turns;
        let items = turns.into_iter().flat_map(|turn| turn.items);
        let steers = items.filter_map(|item| match item {
            Item::Steer { prompt, state, .. } => Some((prompt.text, state)),
            _ => None,
        });
        steers.collect()
    }

    /// When each waiting message was sent.
    fn times(&self) -> Vec<i64> {
        self.logged().queue.into_iter().map(|q| q.at).collect()
    }

    fn waiting(&self) -> Vec<String> {
        let queue = self.logged().queue;
        queue.into_iter().map(|q| q.prompt.text).collect()
    }

    fn prompts(&self) -> Vec<(String, Trigger)> {
        let turns = self.logged().turns.into_iter();
        turns.map(|turn| (turn.prompt.text, turn.trigger)).collect()
    }
}

#[tokio::test]
async fn a_steer_reaches_the_running_turn() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(tool("cmd", "running")).await;
    rig.look().await;
    let id = rig.steered("and the docs").await;
    assert_eq!(rig.steers(), [("and the docs".into(), SteerState::Sent)]);
    rig.emit(read(&id)).await;
    let look = rig.look().await;
    assert_eq!(rig.steers(), [("and the docs".into(), SteerState::Read)]);
    let items: Vec<_> = look.turns[0].items.iter().filter_map(Item::id).collect();
    assert_eq!(items, [format!("{turn}/cmd"), format!("{turn}/{id}")]);
    rig.emit(done_holding(&[])).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.prompts().len(), 1, "a steer that was read is no turn");
    assert!(rig.waiting().is_empty());
}

#[tokio::test]
async fn a_steer_as_the_turn_ends_that_nobody_holds() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.later("later").await;
    let gate = rig.gate_checkpoints();
    rig.steered("quick").await;
    rig.emit(done_holding(&[])).await;
    rig.checkpoints_begun(1).await;
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.waiting(), ["quick", "later"]);
    gate.add_permits(9);
    rig.asked(2).await;
    rig.emit(done_holding(&[])).await;
    rig.asked(3).await;
    let queue = Trigger::Queue;
    assert_eq!(
        rig.prompts()[1..],
        [("quick".to_string(), queue), ("later".into(), queue)]
    );
}

#[tokio::test]
async fn a_steer_the_cli_holds_starts_its_next_turn() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let one = rig.steered("one").await;
    let two = rig.steered("two").await;
    rig.later("later").await;
    rig.emit(done_holding(&[&one, &two])).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Starting).await;
    rig.host.armed(Timer::HeldSteer).await;
    assert_eq!(rig.waiting(), ["later"], "nothing starts meanwhile");
    assert_eq!(rig.send("and").await, Sent::Queued);

    // The turn names one of them; the other stays with the CLI until the turn's end.
    rig.emit(started_with(&[&one])).await;
    rig.page.phase(Phase::Running).await;
    assert!(!rig.host.is_armed(Timer::HeldSteer));
    let state = [
        ("one".into(), SteerState::Read),
        ("two".into(), SteerState::Sent),
    ];
    assert_eq!(rig.steers(), state);
    rig.emit(done_holding(&[&two])).await;
    rig.page.ended(2).await;
    rig.emit(started_with(&[&two])).await;
    rig.emit(done_holding(&[])).await;
    rig.page.ended(3).await;
    assert_eq!(rig.steers()[1].1, SteerState::Read);
    rig.asked(2).await;
    let triggers: Vec<_> = rig.prompts().into_iter().map(|(_, t)| t).collect();
    let agent = Trigger::Agent;
    assert_eq!(triggers, [Trigger::User, agent, agent, Trigger::Queue]);
    assert_eq!(rig.prompts()[3].0, "later");
}

#[tokio::test]
async fn a_held_steer_that_starts_nothing_goes_back_to_the_queue() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("one").await;
    rig.later("later").await;
    rig.emit(done_holding(&[&id])).await;
    rig.page.checkpointed(1).await;
    rig.script.hold("close");
    rig.host.fire(Timer::HeldSteer).await;
    rig.script.called("close", 1).await;
    rig.page.see("the queue", 2, queue_changed).await;
    assert_eq!(rig.waiting(), ["one", "later"]);
    assert_eq!(rig.steers(), [("one".into(), SteerState::Returned)]);
    rig.script.release("close");
    rig.asked(2).await;
    assert_eq!(rig.prompts()[1], ("one".into(), Trigger::Queue));
}

fn queue_changed(event: &SessionEvent) -> Option<()> {
    matches!(event, SessionEvent::QueueChanged { .. }).then_some(())
}

#[tokio::test]
async fn a_steer_the_driver_refuses_waits_first_in_the_queue() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.later("later").await;
    rig.script.fail("steer", "no turn is running");
    assert_eq!(rig.send("quick").await, Sent::Queued);
    assert_eq!(rig.waiting(), ["quick", "later"]);
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    rig.emit(done_holding(&[])).await;
    rig.asked(2).await;
    assert_eq!(rig.prompts()[1].0, "quick");
}

/// The turn ends while the driver still writes the message, and then the CLI says it has it.
#[tokio::test]
async fn a_steer_that_is_read_late_is_not_sent_twice() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let gate = rig.gate_checkpoints();
    rig.script.hold("steer");
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let quick = plain_prompt("quick");
        handle.send(quick, Delivery::Auto, None).await.unwrap()
    });
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.emit(done_holding(&[])).await;
    rig.page.ended(1).await;
    assert_eq!(rig.waiting(), ["quick"]);
    rig.script.release("steer");
    assert_eq!(sending.await.unwrap(), Sent::Queued);
    rig.emit(started_with(&[&item_id])).await;
    rig.page.phase(Phase::Running).await;
    assert!(rig.waiting().is_empty());
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Read)]);
    gate.add_permits(9);
    rig.emit(done_holding(&[])).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.prompts().len(), 2);
}

impl Rig {
    /// Every line of the log.
    pub(super) fn lines(&self) -> Vec<Value> {
        let path = self.root.path().join("s1").join("log.jsonl");
        let log = std::fs::read_to_string(path).unwrap();
        let lines = log.lines().map(|line| serde_json::from_str(line).unwrap());
        lines.collect()
    }

    /// What the page needs to put a returned message above its box: the queue without it, then
    /// its item.
    fn left_the_queue_before_it_returned(&self) {
        let lines = self.lines();
        let last = |is: &dyn Fn(&Value) -> bool| lines.iter().rposition(is).unwrap();
        let queue = last(&|line| line["kind"] == "queueChanged");
        let item = last(&|line| line["item"]["type"] == "steer");
        assert!(queue < item, "{lines:?}");
        assert_eq!(lines[item]["item"]["state"], "returned");
    }

    /// How often its driver was given a message, as a turn or into one.
    fn handed_over(&self) -> usize {
        let names = self.script.names().into_iter();
        names
            .filter(|name| ["startTurn", "steer"].contains(name))
            .count()
    }

    /// "quick" is back in the queue, as its turn ended while the driver still wrote it. Nothing
    /// starts before the gate opens.
    async fn after_a_late_steer() -> (Self, Arc<Semaphore>, String) {
        let rig = Self::new(EDIT).await;
        rig.started("go").await;
        let gate = rig.gate_checkpoints();
        rig.script.hold("steer");
        let handle = rig.handle.clone();
        let sending = tokio::spawn(async move {
            let quick = plain_prompt("quick");
            handle.send(quick, Delivery::Auto, None).await.unwrap()
        });
        let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
            unreachable!()
        };
        rig.emit(done_holding(&[])).await;
        rig.page.ended(1).await;
        rig.script.release("steer");
        assert_eq!(sending.await.unwrap(), Sent::Queued);
        assert_eq!(rig.waiting(), ["quick"]);
        (rig, gate, item_id)
    }
}

#[tokio::test]
async fn a_steer_that_is_refused_late_is_not_sent_again() {
    for is_removed in [false, true] {
        let (rig, gate, id) = Rig::after_a_late_steer().await;
        if is_removed {
            let id = id.clone();
            rig.handle.queue(QueueOp::Remove { id }).await.unwrap();
        }
        rig.emit(started_with(&[])).await;
        rig.look().await;
        let before = rig.lines().len();
        rig.emit(refused(&id)).await;
        rig.look().await;
        if is_removed {
            assert_eq!(rig.lines().len(), before, "the user took it out");
        } else {
            rig.left_the_queue_before_it_returned();
        }
        assert!(rig.waiting().is_empty());
        gate.add_permits(9);
        rig.emit(turn_done(Outcome::Failed)).await;
        rig.page.checkpointed(2).await;
        rig.page.phase(Phase::Idle).await;
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
        assert_eq!(rig.handed_over(), 2, "each message once");
        assert_eq!(rig.prompts().len(), 2);
    }
}

#[tokio::test]
async fn a_steer_the_user_rewrote_in_the_queue_outlives_its_refusal() {
    let (rig, gate, id) = Rig::after_a_late_steer().await;
    let edit = QueueOp::Edit {
        id: id.clone(),
        prompt: plain_prompt("quicker"),
        draft_id: None,
    };
    rig.handle.queue(edit).await.unwrap();
    for event in [started_with(&[]), refused(&id), done_holding(&[])] {
        rig.emit(event).await;
    }
    rig.look().await;
    gate.add_permits(9);
    rig.asked(2).await;
    assert_eq!(rig.prompts()[2], ("quicker".into(), Trigger::Queue));
}

#[tokio::test]
async fn a_steer_the_user_rewrote_in_the_queue_outlives_its_way_back_to_the_sender() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let _gate = rig.gate_checkpoints();
    rig.script.hold("steer");
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let quick = plain_prompt("quick");
        handle.send(quick, Delivery::Auto, None).await
    });
    let Call::Steer { item_id: id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.emit(done_holding(&[])).await;
    rig.page.ended(1).await;
    assert_eq!(rig.waiting(), ["quick"]);
    let edit = QueueOp::Edit {
        id,
        prompt: plain_prompt("quicker"),
        draft_id: None,
    };
    rig.handle.queue(edit).await.unwrap();
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.release("steer");
    assert!(sending.await.unwrap().is_err(), "it goes back");
    assert_eq!(rig.waiting(), ["quicker"]);
}

#[tokio::test]
async fn a_steer_the_user_rewrote_in_the_queue_outlives_the_reading_of_its_old_words() {
    for with_the_turn in [true, false] {
        let (rig, gate, id) = Rig::after_a_late_steer().await;
        let edit = QueueOp::Edit {
            id: id.clone(),
            prompt: plain_prompt("quicker"),
            draft_id: None,
        };
        rig.handle.queue(edit).await.unwrap();
        let reads = match with_the_turn {
            true => vec![started_with(&[&id])],
            false => vec![started_with(&[]), read(&id)],
        };
        for event in reads {
            rig.emit(event).await;
        }
        rig.look().await;
        assert_eq!(rig.steers(), [("quick".into(), SteerState::Read)]);
        assert_eq!(rig.waiting(), ["quicker"]);
        rig.emit(done_holding(&[])).await;
        gate.add_permits(9);
        rig.asked(2).await;
        assert_eq!(rig.prompts()[2], ("quicker".into(), Trigger::Queue));
        rig.emit(done_holding(&[])).await;
        rig.page.ended(3).await;
        rig.page.phase(Phase::Idle).await;
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.handed_over(), 3, "each message once");
    }
}

/// The driver has said it all, and the app has heard only the first of it.
#[tokio::test]
async fn a_steer_refused_as_the_app_quits_is_not_sent_again() {
    let (rig, gate, id) = Rig::after_a_late_steer().await;
    rig.emit(started_with(&[])).await;
    rig.look().await;
    rig.emit(refused(&id)).await;
    rig.emit(turn_done(Outcome::Failed)).await;
    gate.add_permits(9);
    rig.handle.shutdown().await;

    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert!(rig.waiting().is_empty());
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.logged().turns[1].outcome, Some(Outcome::Failed));
}

/// Until the next start the log tells the words of one that isn't marked to a side chat.
#[tokio::test]
async fn a_steer_refused_as_the_app_quits_is_marked_whoever_is_picked() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.emit(refused(&id)).await;
    rig.handle.shutdown().await;
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert!(rig.waiting().is_empty());
}

/// The driver has said it all when the failed turn ends the connection.
#[tokio::test]
async fn a_steer_refused_behind_a_failed_turn_is_not_sent_again() {
    for how in ["a tool runs", "nothing runs", "the app quits"] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        let id = rig.steered("quick").await;
        if how == "a tool runs" {
            rig.emit(tool("cmd", "running")).await;
        }
        rig.look().await;
        let failed = DriverEvent::TurnDone {
            outcome: Outcome::Failed,
            error: Some("overloaded".into()),
            usage: None,
            cost_usd: None,
            held_steers: vec![id.clone()],
            unread: false,
        };
        for event in [failed, started_with(&[]), refused(&id)] {
            rig.emit(event).await;
        }
        if how == "the app quits" {
            rig.handle.shutdown().await;
        } else {
            rig.page.checkpointed(1).await;
            rig.page.phase(Phase::Idle).await;
        }
        assert_eq!(rig.waiting(), Vec::<String>::new(), "{how}");
        assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
        assert_eq!(rig.logged().turns[0].outcome, Some(Outcome::Failed));
        assert_eq!(rig.prompts().len(), 1, "{how}: nothing starts any more");
    }
}

/// It is back in the queue already, and the agent ignores the interrupt.
#[tokio::test]
async fn a_steer_refused_late_as_its_connection_closes_leaves_the_queue() {
    let (rig, gate, id) = Rig::after_a_late_steer().await;
    rig.emit(started_with(&[])).await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.host.armed(Timer::StopGrace).await;
    rig.look().await;
    rig.emit(refused(&id)).await;
    rig.host.fire(Timer::StopGrace).await;
    gate.add_permits(9);
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), Vec::<String>::new());
    rig.left_the_queue_before_it_returned();
}

/// It waits in the queue that its failed turn paused, and the user goes on with another agent.
#[tokio::test]
async fn a_steer_refused_as_another_agent_takes_over_leaves_the_queue_at_once() {
    let rig = Rig::new(EDIT).await;
    let mut conversations = rig.logged().record.conversations;
    let own = Conversation {
        id: new_id(),
        ..conversations[&Agent::Claude].clone()
    };
    let codex = Script::register(&own.id);
    conversations.insert(Agent::Codex, own);
    let patch = SessionPatch {
        conversations: Some(conversations),
        ..SessionPatch::default()
    };
    rig.write_as_another(SessionEvent::SessionPatched { patch })
        .await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.emit(turn_done(Outcome::Failed)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), ["quick"]);
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    // The actor doesn't run between these two.
    rig.emit(refused(&id)).await;
    assert_eq!(rig.send("on").await, Sent::Started);
    codex.called("startTurn", 1).await;
    assert_eq!(rig.logged().turns[1].outcome, None, "it still runs");
    assert_eq!(rig.waiting(), Vec::<String>::new());
    rig.left_the_queue_before_it_returned();
}

/// Nobody knows yet whose the driver's last words are, and its call never returns.
#[tokio::test]
async fn a_steer_refused_among_words_that_nobody_has_taken_in_is_not_sent_again() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.emit(done_holding(&[])).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.script.hold("startTurn");
    rig.send_and_forget("mine");
    rig.asked(2).await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    rig.send_and_forget("quick");
    let steered = |event: &SessionEvent| match event {
        SessionEvent::ItemUpserted {
            item: Item::Steer { id, .. },
            ..
        } => Some(native_id(id).to_string()),
        _ => None,
    };
    let id = rig.page.see("the steer", 1, steered).await;
    rig.emit(done_holding(&[&id])).await;
    rig.host.armed(Timer::HeldSteer).await;
    let (code, text) = ("x".to_string(), "x".to_string());
    rig.emit(DriverEvent::Note { code, text }).await;
    rig.emit(refused(&id)).await;
    rig.host.fire(Timer::HeldSteer).await;
    rig.asked(3).await;
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.waiting(), Vec::<String>::new());
    assert_eq!(rig.prompts().pop().unwrap().0, "mine");
}

/// The first of the two turns waits for its plan when the app quits.
#[tokio::test]
async fn a_steer_read_behind_a_plan_as_the_app_quits_is_not_sent_again() {
    let rig = Rig::new(PLAN).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.emit(text("m", "Do it.", true)).await;
    rig.look().await;
    for event in [
        done_holding(&[&id]),
        started_with(&[&id]),
        done_holding(&[]),
    ] {
        rig.emit(event).await;
    }
    rig.handle.shutdown().await;

    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert!(rig.waiting().is_empty());
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Read)]);
    let turns = rig.logged().turns.into_iter();
    let ends: Vec<_> = turns.map(|turn| turn.outcome).collect();
    assert_eq!(ends, [Some(Outcome::Done); 2]);
}

/// Its first sending is still with the CLI while the user sends the new words into the next turn.
#[tokio::test]
async fn what_comes_of_a_steers_first_sending_says_nothing_of_the_rewritten_one() {
    for fails in [true, false] {
        let (rig, _gate, id) = Rig::after_a_late_steer().await;
        let edit = QueueOp::Edit {
            id: id.clone(),
            prompt: plain_prompt("quicker"),
            draft_id: None,
        };
        rig.handle.queue(edit).await.unwrap();
        rig.emit(started_with(&[])).await;
        rig.page.phase(Phase::Running).await;
        if fails {
            rig.script.fail("steer", "no");
        }
        rig.script.release("steer");
        let now = QueueOp::SendNow { id: id.clone() };
        rig.handle.queue(now).await.unwrap();
        let Call::Steer { item_id: again, .. } = rig.script.called("steer", 2).await else {
            unreachable!()
        };
        rig.look().await;
        if fails {
            assert_eq!(rig.waiting(), ["quicker"]);
            rig.emit(refused(&id)).await;
            rig.look().await;
            assert_eq!(rig.waiting(), ["quicker"], "no hook has judged it");
            continue;
        }
        rig.emit(refused(&again)).await;
        rig.emit(DriverEvent::SteerRead { item_id: id }).await;
        rig.look().await;
        let old = ("quick".to_string(), SteerState::Read);
        let new = ("quicker".to_string(), SteerState::Returned);
        assert_eq!(rig.steers(), [old, new]);
    }
}

/// The same words are the same message, however often they are sent.
#[tokio::test]
async fn a_steer_that_is_read_after_a_second_sending_failed_is_not_sent_again() {
    let (rig, gate, id) = Rig::after_a_late_steer().await;
    rig.emit(started_with(&[])).await;
    rig.page.phase(Phase::Running).await;
    rig.script.fail("steer", "no");
    rig.script.release("steer");
    let now = QueueOp::SendNow { id: id.clone() };
    rig.handle.queue(now).await.unwrap();
    rig.script.called("steer", 2).await;
    rig.look().await;
    assert_eq!(rig.waiting(), ["quick"]);
    rig.emit(DriverEvent::SteerRead { item_id: id }).await;
    rig.look().await;
    assert!(rig.waiting().is_empty());
    gate.add_permits(9);
    rig.emit(done_holding(&[])).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.prompts().len(), 2);
}

/// Its own turn is being prepared when the CLI, which has the message, says that a hook refused
/// it.
#[tokio::test]
async fn a_steer_refused_while_its_own_turn_is_prepared_withdraws_that_turn() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.emit(done_holding(&[])).await;
    rig.page.see("its turn", 2, turn_started).await;
    rig.emit(started_with(&[])).await;
    rig.emit(refused(&id)).await;
    rig.look().await;
    rig.left_the_queue_before_it_returned();
    gate.add_permits(9);
    rig.emit(turn_done(Outcome::Failed)).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert!(rig.waiting().is_empty());
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.handed_over(), 2, "each message once");
    let shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
    let shown: Vec<_> = shown.map(|turn| turn.trigger).collect();
    assert_eq!(shown, [Trigger::User, Trigger::Agent]);
}

/// Its own turn is being prepared when the CLI says it took the message after all.
#[tokio::test]
async fn a_steer_read_while_its_own_turn_is_prepared_withdraws_that_turn() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.emit(done_holding(&[])).await;
    rig.page.see("its turn", 2, turn_started).await;
    rig.emit(started_with(&[&id])).await;
    rig.page.phase(Phase::Running).await;
    gate.add_permits(9);
    rig.emit(done_holding(&[])).await;
    rig.page.phase(Phase::Idle).await;
    assert!(rig.waiting().is_empty());
    let shown = rig.logged().turns.into_iter().filter(|turn| !turn.hidden);
    let shown: Vec<_> = shown.map(|turn| turn.trigger).collect();
    assert_eq!(shown, [Trigger::User, Trigger::Agent]);
}

fn turn_started(event: &SessionEvent) -> Option<()> {
    matches!(event, SessionEvent::TurnStarted { .. }).then_some(())
}

#[tokio::test]
async fn a_stop_gives_unread_steers_back_to_the_user() {
    for held in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        let id = rig.steered("quick").await;
        rig.handle.stop().await.unwrap();
        let ids = [id.as_str()];
        rig.emit(done_holding(if held { &ids } else { &[] })).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
        assert!(rig.waiting().is_empty());
        let closed = rig.script.names().contains(&"close");
        assert_eq!(closed, held, "a CLI that holds one would start with it");
        assert_eq!(rig.prompts().len(), 1);
    }
}

#[tokio::test]
async fn a_stop_between_two_turns_ends_what_the_cli_holds() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.later("later").await;
    rig.emit(done_holding(&[&id])).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Starting).await;
    rig.handle.stop().await.unwrap();
    rig.script.called("close", 1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.waiting(), ["later"]);
    assert_eq!(rig.logged().paused, Some(Paused::Stopped));
}

fn refused(id: &str) -> DriverEvent {
    DriverEvent::SteerRefused { item_id: id.into() }
}

#[tokio::test]
async fn a_steer_that_is_refused_comes_back_at_once() {
    // With the agent that works, and with another one picked meanwhile.
    for switches in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        let id = rig.steered("quick").await;
        if switches {
            rig.configure(json!({ "agent": "codex" })).await.unwrap();
        }
        rig.emit(refused(&id)).await;
        rig.look().await;
        assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
        assert_eq!(rig.page.count("turnEnded"), 0, "the turn goes on");
        rig.emit(done_holding(&[])).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        assert!(!rig.host.is_armed(Timer::HeldSteer));
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.prompts().len(), 1);
    }
}

#[tokio::test]
async fn a_held_steer_that_is_refused_holds_nothing_up() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.emit(done_holding(&[&id])).await;
    rig.page.checkpointed(1).await;
    rig.host.armed(Timer::HeldSteer).await;
    rig.later("later").await;
    rig.emit(refused(&id)).await;
    rig.asked(2).await;
    assert!(!rig.host.is_armed(Timer::HeldSteer));
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(rig.prompts()[1], ("later".into(), Trigger::Queue));

    // The CLI opens a turn for it first, which fails with the hook's words.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.emit(done_holding(&[&id])).await;
    rig.host.armed(Timer::HeldSteer).await;
    for event in [started_with(&[]), refused(&id), turn_done(Outcome::Failed)] {
        rig.emit(event).await;
    }
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    assert!(!rig.host.is_armed(Timer::HeldSteer));
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert!(rig.waiting().is_empty());
}

#[tokio::test]
async fn a_steer_can_be_refused_before_its_call_returns() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.hold("steer");
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let quick = plain_prompt("quick");
        handle.send(quick, Delivery::Auto, None).await.unwrap()
    });
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.emit(refused(&item_id)).await;
    rig.look().await;
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    rig.script.release("steer");
    assert_eq!(sending.await.unwrap(), Sent::Steered);
    rig.emit(done_holding(&[])).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    assert!(!rig.host.is_armed(Timer::HeldSteer));
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert!(rig.waiting().is_empty());
}

/// Its agent still works, so the sender isn't told that it has finished.
#[tokio::test]
async fn a_refused_steer_goes_back_to_its_sender_when_another_agent_is_picked() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.hold("steer");
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let quick = plain_prompt("quick");
        handle.send(quick, Delivery::Steer, None).await
    });
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.emit(refused(&item_id)).await;
    rig.look().await;
    rig.script.release("steer");
    let why = sending.await.unwrap().unwrap_err().to_string();
    assert_eq!(why, "Claude didn't read this, so it came back to you.");
    assert_eq!(rig.logged().turns[0].outcome, None, "it still works");
    assert_eq!(rig.steers(), [("quick".into(), SteerState::Returned)]);
    assert!(rig.waiting().is_empty());
}

#[tokio::test]
async fn a_failed_turn_starts_nothing_with_the_steers_its_cli_holds() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let id = rig.steered("quick").await;
    rig.emit(DriverEvent::TurnDone {
        outcome: Outcome::Failed,
        error: Some("overloaded".into()),
        usage: None,
        cost_usd: None,
        held_steers: vec![id],
        unread: false,
    })
    .await;
    rig.script.called("close", 1).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), ["quick"]);
    assert_eq!(rig.logged().paused, Some(Paused::Failed));
}

#[tokio::test]
async fn an_unread_steer_outlives_its_process_and_ours() {
    // The agent's process ends.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.steered("quick").await;
    rig.emit(exited("gone")).await;
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), ["quick"]);
    assert_eq!(rig.logged().paused, Some(Paused::Failed));

    // GitDesktop quits.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.steered("quick").await;
    rig.handle.shutdown().await;
    assert_eq!(rig.waiting(), ["quick"]);

    // GitDesktop is killed: the log still says "sent".
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.handle.shutdown().await;
    let mut log = SessionLog::of_another(&rig.root.path().join("s1")).unwrap();
    let item = Item::Steer {
        id: format!("{turn}/s"),
        prompt: plain_prompt("quick"),
        state: SteerState::Sent,
        at: Some(-7),
        read_in: None,
    };
    let turn_id = turn.clone();
    log.append(&SessionEvent::ItemUpserted { turn_id, item })
        .unwrap();
    drop(log);
    let again = Rig::over(rig.root, rig.script).await;
    again.started("back").await;
    assert_eq!(again.steers(), [("quick".into(), SteerState::Returned)]);
    assert_eq!(
        (again.waiting(), again.times()),
        (vec!["quick".into()], vec![-7])
    );
    assert_eq!(again.logged().paused, Some(Paused::Restart));
}

/// What the user wrote before a turn ended isn't about how it ended, however late it comes back.
#[tokio::test]
async fn a_message_that_comes_back_keeps_the_time_it_was_sent() {
    // The agent never read it.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.steered("quick").await;
    let sent = rig.host.now_ms();
    let gate = rig.gate_checkpoints();
    rig.emit(done_holding(&[])).await;
    rig.checkpoints_begun(1).await;
    assert_eq!(rig.waiting(), ["quick"]);
    assert!(rig.times()[0] < sent, "{:?} {sent}", rig.times());
    drop(gate);

    // It waited in the queue first.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.later("quick").await;
    let queued = rig.times();
    let id = rig.logged().queue[0].id.clone();
    rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
    rig.script.called("steer", 1).await;
    assert!(rig.waiting().is_empty());
    let gate = rig.gate_checkpoints();
    rig.emit(done_holding(&[])).await;
    rig.checkpoints_begun(1).await;
    assert_eq!((rig.waiting(), rig.times()), (vec!["quick".into()], queued));
    drop(gate);

    // The CLI started a turn of its own first: before it took the message, or while it did.
    for (from_queue, taken) in [(false, false), (false, true), (true, false), (true, true)] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        let mut written = None;
        if from_queue {
            rig.later("mine").await;
            written = rig.times().pop();
        }
        rig.script.hold("startTurn");
        rig.emit(done_holding(&[])).await;
        rig.page.checkpointed(1).await;
        let handle = rig.handle.clone();
        let sending = tokio::spawn(async move {
            if !from_queue {
                let mine = plain_prompt("mine");
                handle.send(mine, Delivery::Auto, None).await.unwrap();
            }
        });
        rig.asked(2).await;
        let begun = rig.logged().turns[1].started_at;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.look().await;
        if taken {
            rig.script.release("startTurn");
            rig.look().await;
            assert!(rig.waiting().is_empty());
            // So that the app's end puts it back.
            rig.handle.shutdown().await;
        }
        assert_eq!(rig.waiting(), ["mine"], "{from_queue} {taken}");
        assert_eq!(rig.times().pop(), written.or(begun), "{from_queue} {taken}");
        rig.script.release("startTurn");
        sending.await.unwrap();
    }
}

#[tokio::test]
async fn sending_a_queued_message_now_steers_with_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.later("a").await;
    rig.later("b").await;
    let id = rig.logged().queue[1].id.clone();
    let now = QueueOp::SendNow { id: id.clone() };
    rig.handle.queue(now).await.unwrap();
    let Call::Steer { item_id, text } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    assert_eq!((item_id, text.as_str()), (id, "b"));
    assert_eq!(rig.waiting(), ["a"]);
}

#[tokio::test]
async fn a_message_queues_while_the_agent_cant_take_a_steer() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_capabilities([Capabilities {
        steer: false,
        ..fake::capabilities()
    }]);
    rig.started("go").await;
    assert_eq!(rig.send("quick").await, Sent::Queued);
    assert!(!rig.script.names().contains(&"steer"));

    // Nor while the turn's plan is being read, when its driver is done with it.
    let rig = Rig::new(PLAN).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.artifact_gate = Some(Arc::clone(&gate)));
    rig.started("plan").await;
    rig.emit(text("m", "Title: P", true)).await;
    rig.emit(done_holding(&[])).await;
    let read = || {
        let world = rig.host.world.lock().unwrap();
        (!world.answers.is_empty()).then_some(())
    };
    until(&rig.host.changed, "the reading", read).await;
    assert_eq!(rig.send("quick").await, Sent::Queued);
    gate.add_permits(9);
    rig.asked(2).await;
}

/// The CLI begins its next turn, or ends, while the plan of the last turn is still being read.
#[tokio::test]
async fn a_plan_lands_in_its_own_turn() {
    for goes_on in [true, false] {
        let rig = Rig::new(PLAN).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.artifact_gate = Some(Arc::clone(&gate));
            world.artifact = Some(plan("p1", PlanState::Ready));
        });
        let turn = rig.started("plan").await;
        let id = rig.steered("quick").await;
        rig.emit(text("m", "Title: P", true)).await;
        rig.emit(done_holding(&[&id])).await;
        rig.emit(if goes_on {
            started_with(&[&id])
        } else {
            exited("gone")
        })
        .await;
        let read = || {
            let world = rig.host.world.lock().unwrap();
            (!world.answers.is_empty()).then_some(())
        };
        until(&rig.host.changed, "the reading", read).await;
        gate.add_permits(1);
        let landed = |event: &SessionEvent| match event {
            SessionEvent::ItemUpserted {
                turn_id,
                item: Item::Plan { .. },
            } => Some(turn_id.clone()),
            _ => None,
        };
        assert_eq!(rig.page.see("the plan", 1, landed).await, turn);
        assert_eq!(rig.page.ended(1).await, (Outcome::Done, None));
        if goes_on {
            assert_eq!(rig.look().await.phase, Phase::Running);
            assert_eq!(rig.page.count("turnEnded"), 1);
        } else {
            // The steer nobody read starts the next turn, on a new connection.
            rig.asked(2).await;
        }
    }
}

pub(super) fn plan(id: &str, state: PlanState) -> Item {
    Item::Plan {
        id: id.into(),
        title: "P".into(),
        markdown: "m".into(),
        state,
        missing_paths: Vec::new(),
    }
}

// ------------------------------------------------------------- questions that outlive a turn

pub(super) fn question(id: &str) -> DriverEvent {
    let request = json!({
        "type": "question", "id": id, "turnId": "", "at": 1, "blocking": false,
        "questions": [
            { "id": "0", "text": "Which layout?", "multi": false, "allowText": true, "options": [] },
            { "id": "1", "text": "Which colours?", "multi": true, "allowText": true, "options": [] },
        ],
    });
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

fn answers() -> Reply {
    serde_json::from_value(json!({ "type": "answer", "answers": [
        { "questionId": "0", "labels": ["Tabs"], "text": " but wide " },
        { "questionId": "1", "labels": [] },
    ] }))
    .unwrap()
}

const ANSWERED: &str =
    "(You asked: Which layout?\nAnswer: Tabs, but wide\n\nYou asked: Which colours?\nAnswer: (skipped)) ";

#[tokio::test]
async fn a_question_answered_after_its_turn_starts_one() {
    let rig = Rig::new(PLAN).await;
    let turn = rig.started("go").await;
    rig.emit(question("q")).await;
    rig.emit(done_holding(&[])).await;
    rig.page.ended(1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    let id = format!("{turn}/q");
    assert_eq!(rig.logged().requests.len(), 1, "it stays open");

    let replied = rig.handle.reply(id.clone(), answers()).await.unwrap();
    assert_eq!(replied, Replied::Sent);
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 2).await else {
        unreachable!()
    };
    assert!(text.contains(ANSWERED), "{text}");
    assert!(!rig.script.names().contains(&"reply"));
    assert_eq!(closed_by(&rig.page), [(id.clone(), ClosedBy::User)]);
    let logged = rig.logged();
    let answer = &logged.turns[1].prompt.context[0];
    assert!(matches!(answer, ContextBlock::Answer { .. }));
    let said = logged.turns[0].items.last().unwrap();
    assert!(matches!(said, Item::Answered { request_id, .. } if *request_id == id));
    let again = rig.handle.reply(id, answers()).await.unwrap();
    assert_eq!(again, Replied::AlreadyClosed);
}

#[tokio::test]
async fn an_answer_goes_where_the_agent_is() {
    // Its turn still runs: the driver takes it.
    let rig = Rig::new(PLAN).await;
    let turn = rig.started("go").await;
    rig.emit(question("q")).await;
    rig.look().await;
    let id = format!("{turn}/q");
    rig.handle.reply(id, answers()).await.unwrap();
    rig.script.called("reply", 1).await;

    // A later turn runs: it goes in as a message.
    let rig = Rig::new(PLAN).await;
    let turn = rig.started("go").await;
    rig.emit(question("q")).await;
    rig.emit(done_holding(&[])).await;
    rig.page.ended(1).await;
    rig.started("on").await;
    let id = format!("{turn}/q");
    rig.handle.reply(id, answers()).await.unwrap();
    let Call::Steer { text, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    assert_eq!(text, ANSWERED);

    // Skipped: there is nothing to say.
    let rig = Rig::new(PLAN).await;
    let turn = rig.started("go").await;
    rig.emit(question("q")).await;
    rig.emit(done_holding(&[])).await;
    rig.page.ended(1).await;
    let id = format!("{turn}/q");
    rig.handle.reply(id, Reply::Skip).await.unwrap();
    assert!(rig.look().await.requests.is_empty());
    assert_eq!(rig.logged().turns.len(), 1);
}

#[tokio::test]
async fn an_answer_goes_to_the_agent_that_asked_while_it_works() {
    for steers in [true, false] {
        let rig = Rig::new(PLAN).await;
        rig.script.set_capabilities([Capabilities {
            steer: steers,
            ..fake::capabilities()
        }]);
        let turn = rig.started("go").await;
        rig.emit(question("q")).await;
        rig.emit(done_holding(&[])).await;
        rig.page.ended(1).await;
        rig.started("on").await;
        rig.configure(json!({ "agent": "codex" })).await.unwrap();
        let replied = rig.handle.reply(format!("{turn}/q"), answers()).await;
        assert_eq!(replied.unwrap(), Replied::Sent);
        if steers {
            let Call::Steer { text, .. } = rig.script.called("steer", 1).await else {
                unreachable!()
            };
            assert_eq!(text, ANSWERED);
        }
        assert_eq!(rig.waiting().len(), usize::from(!steers));
    }
}

/// The user goes on although the queue is paused, whether something runs or not.
#[tokio::test]
async fn a_message_goes_ahead_of_a_paused_queue() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_capabilities([Capabilities {
        steer: false,
        ..fake::capabilities()
    }]);
    rig.started("go").await;
    rig.later("old").await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.started("on").await;
    assert_eq!(rig.logged().paused, Some(Paused::Stopped));
    assert_eq!(rig.send("next").await, Sent::Queued);
    assert_eq!(rig.later("last").await, Sent::Queued);
    assert_eq!(rig.send("after that").await, Sent::Queued);
    assert_eq!(rig.waiting(), ["next", "after that", "old", "last"]);
    for times in [3, 4] {
        rig.emit(done_holding(&[])).await;
        rig.asked(times).await;
    }
    rig.emit(done_holding(&[])).await;
    rig.page.ended(4).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), ["old", "last"], "they wait for the user");
    let texts: Vec<_> = rig.prompts().into_iter().map(|(text, _)| text).collect();
    assert_eq!(texts, ["go", "on", "next", "after that"]);
}

impl Rig {
    /// A turn that runs with the paused queue ["old"].
    async fn beside_a_paused_queue(steers: bool) -> Self {
        let rig = Self::new(EDIT).await;
        rig.script.set_capabilities([Capabilities {
            steer: steers,
            ..fake::capabilities()
        }]);
        rig.started("go").await;
        rig.later("old").await;
        rig.handle.stop().await.unwrap();
        rig.emit(turn_done(Outcome::Stopped)).await;
        rig.page.ended(1).await;
        rig.page.phase(Phase::Idle).await;
        rig.started("on").await;
        rig
    }
}

/// As with a queue that isn't paused: what comes next would build on half done work, or run into
/// the same limit.
#[tokio::test]
async fn a_message_ahead_of_a_paused_queue_waits_after_a_failure() {
    for how in ["failed", "interrupted", "limit", "exited", "refused"] {
        let rig = Rig::beside_a_paused_queue(how == "refused").await;
        rig.script.fail("steer", "no turn is running");
        assert_eq!(rig.send("next").await, Sent::Queued);
        if how == "limit" {
            let (code, text) = ("limit".into(), "Your limit is reached.".into());
            rig.emit(DriverEvent::Note { code, text }).await;
        }
        rig.emit(match how {
            "exited" => exited("gone"),
            "interrupted" => turn_done(Outcome::Interrupted),
            _ => turn_done(Outcome::Failed),
        })
        .await;
        rig.page.ended(2).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.waiting(), ["next", "old"], "{how}");
        let why = match how {
            "limit" => Paused::Limit,
            _ => Paused::Failed,
        };
        assert_eq!(rig.logged().paused, Some(why));
        assert_eq!(rig.prompts().len(), 2, "{how}");
    }
}

#[tokio::test]
async fn a_failure_holds_every_message_that_was_let_ahead() {
    let rig = Rig::beside_a_paused_queue(false).await;
    for text in ["next", "after that", "by name"] {
        assert_eq!(rig.send(text).await, Sent::Queued);
    }
    rig.emit(done_holding(&[])).await;
    rig.asked(3).await;
    assert_eq!(rig.waiting(), ["after that", "by name", "old"]);
    // Asked for by name, it starts whatever became of the turn before it.
    let id = rig.logged().queue[1].id.clone();
    rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
    rig.emit(turn_done(Outcome::Failed)).await;
    rig.asked(4).await;
    assert_eq!(rig.prompts()[3].0, "by name");
    rig.emit(done_holding(&[])).await;
    rig.page.ended(4).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.waiting(), ["after that", "old"]);
}

/// As with a queue that isn't paused: nothing starts over changes that weren't saved.
#[tokio::test]
async fn a_message_ahead_of_a_paused_queue_waits_after_a_refused_checkpoint() {
    for by_name in [false, true] {
        let rig = Rig::beside_a_paused_queue(false).await;
        let refusal = none(NoCheckpoint::Refused, Some("hook says no"));
        rig.host
            .world(|world| world.checkpoints.push_back(refusal.into()));
        assert_eq!(rig.send("next").await, Sent::Queued);
        if by_name {
            let id = rig.logged().queue[0].id.clone();
            rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
        }
        rig.emit(done_holding(&[])).await;
        if by_name {
            rig.asked(3).await;
            assert_eq!(rig.prompts()[2].0, "next");
            continue;
        }
        rig.page.checkpointed(2).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.waiting(), ["next", "old"]);
        assert_eq!(rig.logged().paused, Some(Paused::NotCommitted));
        assert_eq!(rig.prompts().len(), 2);
    }
}

/// The CLI's own turn takes its place, and what failed there would fail it too.
#[tokio::test]
async fn a_message_let_ahead_that_came_back_still_waits_after_a_failure() {
    let started =
        |event: &SessionEvent| matches!(event, SessionEvent::TurnStarted { .. }).then_some(());
    for how in ["preparing", "twice", "refused", "behind", "behind alone"] {
        let rig = Rig::beside_a_paused_queue(false).await;
        assert_eq!(rig.send("next").await, Sent::Queued);
        let gate = Arc::new(Semaphore::new(0));
        match how {
            "refused" => rig.script.hold("startTurn"),
            "behind" | "behind alone" => {}
            _ => rig
                .host
                .world(|world| world.prepare_gate = Some(Arc::clone(&gate))),
        }
        rig.emit(done_holding(&[])).await;
        rig.page.see("its turn", 3, started).await;
        if !matches!(how, "preparing" | "twice") {
            rig.asked(3).await;
        }
        if how.starts_with("behind") {
            // Its driver has it.
            rig.look().await;
        }
        rig.emit(cli_turn(Some("woke"))).await;
        rig.page.see("the CLI's turn", 4, started).await;
        if how == "twice" {
            rig.emit(done_holding(&[])).await;
            rig.page.see("its next turn", 5, started).await;
            rig.emit(cli_turn(Some("again"))).await;
            rig.page.see("the CLI's next turn", 6, started).await;
        }
        if how == "refused" {
            rig.script.fail("startTurn", "a turn is running");
            rig.script.release("startTurn");
        }
        rig.look().await;
        if how == "behind alone" {
            let id = rig.logged().queue[0].id.clone();
            rig.handle.queue(QueueOp::Remove { id }).await.unwrap();
        }
        let ended = rig.page.count("turnEnded");
        let end = match how.starts_with("behind") {
            true => exited("gone"),
            false => turn_done(Outcome::Failed),
        };
        rig.emit(end).await;
        rig.page.ended(ended + 1).await;
        gate.add_permits(9);
        rig.page.phase(Phase::Idle).await;
        let waiting: &[&str] = match how {
            "behind alone" => &["next"],
            _ => &["next", "old"],
        };
        assert_eq!(rig.waiting(), waiting, "{how}");
        assert_eq!(rig.logged().paused, Some(Paused::Failed), "{how}");
        let turns = rig.logged().turns;
        let last = turns.iter().rfind(|turn| !turn.hidden).unwrap();
        assert_eq!(last.outcome, Some(Outcome::Failed), "{how}");
    }
}

// ------------------------------------------------------------- files

fn with_file(text: &str, id: &str) -> Prompt {
    let mut prompt = plain_prompt(text);
    prompt.attachments = vec![super::super::super::contract::Attachment {
        id: id.into(),
        name: format!("{id}.png"),
        mime: "image/png".into(),
        bytes: 1,
    }];
    prompt
}

#[tokio::test]
async fn a_messages_files_move_out_of_its_draft() {
    let rig = Rig::new(EDIT).await;
    let drafts = rig.root.path().join("drafts");
    let draft = drafts.join("d1");
    std::fs::create_dir_all(&draft).unwrap();
    for id in ["f1", "f2", "f3"] {
        std::fs::write(draft.join(id), id).unwrap();
    }
    rig.host.world(|world| world.drafts = drafts);
    let send = |prompt| {
        let draft = Some("d1".to_string());
        rig.handle.send(prompt, Delivery::Queue, draft)
    };
    send(with_file("go", "f1")).await.unwrap();
    let kept = rig.root.path().join("s1").join("attachments");
    assert_eq!(std::fs::read_to_string(kept.join("f1")).unwrap(), "f1");
    assert!(!draft.join("f1").exists());

    // One that is missing sends nothing, and the others stay in the draft.
    let mut both = with_file("two", "f2");
    both.attachments.extend(with_file("", "gone").attachments);
    let error = send(both).await.unwrap_err();
    assert!(error.to_string().contains("gone.png is no longer there"));
    assert!(draft.join("f2").exists());
    let outside = send(with_file("out", "../f2")).await;
    assert!(outside.is_err(), "an id is no path");

    // A queued message keeps the file it has and takes the new one along.
    send(with_file("later", "f2")).await.unwrap();
    let id = rig.logged().queue[0].id.clone();
    let mut edited = with_file("edited", "f2");
    edited.attachments.extend(with_file("", "f3").attachments);
    let edit = QueueOp::Edit {
        id,
        prompt: edited,
        draft_id: Some("d1".into()),
    };
    rig.handle.queue(edit).await.unwrap();
    assert!(kept.join("f2").exists() && kept.join("f3").exists());
    assert_eq!(rig.waiting(), ["edited"]);
}
