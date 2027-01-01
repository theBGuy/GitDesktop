//! Going back, starting to edit, and copies of a session.

use super::steers::{plan, question};
use super::*;
use crate::live::contract::GoalState;

pub(super) fn native(id: &str, replaces: bool) -> DriverEvent {
    let id = id.to_string();
    DriverEvent::NativeId { id, replaces }
}

impl Rig {
    /// One finished turn whose end the agent can go back to. Gives its id.
    pub(super) async fn turned(&self, text: &str) -> String {
        let at = self.page.count("turnEnded") + 1;
        let id = self.started(text).await;
        if at == 1 {
            self.emit(native("c1", false)).await;
        }
        let native_id = format!("n{at}");
        self.emit(DriverEvent::NativeTurn { native_id }).await;
        self.emit(turn_done(Outcome::Done)).await;
        self.page.ended(at).await;
        self.page.phase(Phase::Idle).await;
        id
    }

    async fn close_idle(&self) {
        self.host.fire(Timer::IdleClose).await;
        self.let_go().await;
    }

    pub(super) async fn rewound(&self, to: Option<&str>, restore_files: bool) -> AppResult<()> {
        let rewound = self.handle.rewind(to.map(str::to_string), restore_files);
        let rewound = tokio::time::timeout(HANG_GUARD, rewound);
        rewound.await.expect("the rewind is answered")
    }

    pub(super) fn conversation(&self, agent: Agent) -> Conversation {
        self.logged().record.conversations[&agent].clone()
    }

    pub(super) fn shown(&self) -> Vec<String> {
        let turns = self.logged().turns.into_iter().filter(|turn| !turn.hidden);
        turns.map(|turn| turn.prompt.text).collect()
    }

    fn commits(&self, hashes: &[&str]) {
        let taken = hashes.iter().map(|hash| committed(hash).into());
        self.host.world(|world| world.checkpoints.extend(taken));
    }

    async fn started_with(&self, times: usize) -> (String, Option<String>) {
        match self.script.called("startTurn", times).await {
            Call::StartTurn {
                text, instructions, ..
            } => (text, instructions),
            other => panic!("{other:?}"),
        }
    }
}

pub(super) fn code_of<T: std::fmt::Debug>(result: AppResult<T>) -> AgentSessionRefusal {
    match result {
        Err(AppError::AgentSession { code, .. }) => code,
        other => panic!("{other:?}"),
    }
}

// ------------------------------------------------------------- going back

#[tokio::test]
async fn going_back_hides_the_later_turns_and_holds_the_queue() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    rig.script.during("rewind", vec![native("c2", true)]);
    let first = rig.turned("one").await;
    rig.turned("two").await;
    rig.turned("three").await;
    let gate = rig.gate_checkpoints();
    rig.started("four").await;
    for text in ["a", "b"] {
        rig.later(text).await;
    }
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    gate.add_permits(9);
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.logged().paused, Some(Paused::Stopped));

    rig.rewound(Some(&first), false).await.unwrap();
    assert_eq!(rig.shown(), ["one"]);
    let logged = rig.logged();
    assert_eq!(
        (logged.queue.len(), logged.paused),
        (2, Some(Paused::Rewound))
    );
    let Call::Rewind { to } = rig.script.called("rewind", 1).await else {
        unreachable!()
    };
    assert_eq!(to.as_deref(), Some("n1"));
    let conversation = rig.conversation(Agent::Claude);
    assert_eq!(conversation.native_id.as_deref(), Some("c2"));
    assert_eq!(conversation.last_turn_id, Some(first));
    assert!(rig.host.world(|world| world.restored.is_empty()));

    // It drains once the user says so, and the agent isn't told again what it knows.
    rig.handle.queue(QueueOp::Resume).await.unwrap();
    assert_eq!(rig.started_with(5).await, ("a".into(), None));
    let Call::Open { native_id, .. } = rig.script.called("open", 3).await else {
        unreachable!()
    };
    assert_eq!(native_id.as_deref(), Some("c2"));
}

#[tokio::test]
async fn an_agent_that_cant_go_back_is_told_the_rest_again() {
    let no_rewind = Capabilities {
        rewind: false,
        ..fake::capabilities()
    };
    let lost = DriverEvent::Fresh {
        reason: "gone".into(),
    };
    for (case, tries) in [("says no", 1), ("fails", 1), ("can't", 0), ("lost it", 0)] {
        let rig = Rig::new(EDIT).await;
        let first = rig.turned("one").await;
        rig.turned("two").await;
        match case {
            "fails" => rig.script.fail("rewind", "refused"),
            "can't" => rig.host.world(|world| {
                world.previews.insert(Agent::Claude, Ok(no_rewind.clone()));
            }),
            "lost it" => rig.script.during("open", vec![lost.clone()]),
            _ => {}
        }
        rig.rewound(Some(&first), false).await.unwrap();
        let conversation = rig.conversation(Agent::Claude);
        assert_eq!(conversation.native_id, None, "{case}");
        assert_eq!(conversation.last_turn_id, None, "{case}");
        let calls = rig.script.names();
        let rewinds = calls.iter().filter(|name| **name == "rewind").count();
        assert_eq!(rewinds, tries, "{case}");
        rig.started("again").await;
        assert_eq!(rig.started_with(3).await.0, "[one] again", "{case}");
    }
}

#[tokio::test]
async fn an_agent_that_hangs_while_it_goes_back_is_given_up() {
    let rig = Rig::new(EDIT).await;
    let first = rig.turned("one").await;
    rig.turned("two").await;
    rig.script.hold("rewind");
    let handle = rig.handle.clone();
    let going = tokio::spawn(async move { handle.rewind(Some(first), false).await });
    rig.script.called("rewind", 1).await;
    rig.handle.stop().await.unwrap();
    // A message sent meanwhile waits for it and then goes first.
    assert_eq!(rig.send("next").await, Sent::Queued);
    rig.host.fire(Timer::NativeMove).await;
    going.await.unwrap().unwrap();
    assert_eq!(rig.started_with(3).await.0, "[one] next");
}

#[tokio::test]
async fn going_back_to_before_the_first_turn_starts_over() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    rig.turned("one").await;
    rig.rewound(None, false).await.unwrap();
    assert!(rig.shown().is_empty());
    assert!(
        !rig.script.names().contains(&"rewind"),
        "nothing is left to keep"
    );
    rig.started("anew").await;
    assert_eq!(rig.started_with(2).await, ("anew".into(), None));
    let Call::Open { native_id, .. } = rig.script.called("open", 2).await else {
        unreachable!()
    };
    assert_eq!(native_id, None);
}

/// Each agent goes back in its own memory, to the last turn of its own that is kept.
#[tokio::test]
async fn going_back_changes_every_agents_memory() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    rig.turned("one").await;
    let kept = rig.turned("two").await;
    let codex = Script::register("codex-1");
    codex.set_rewinds(true);
    rig.switch_to("codex-1").await;
    rig.send("three").await;
    codex.called("startTurn", 1).await;
    codex.emit(native("x1", false)).await;
    codex.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;

    let first = rig.logged().turns[0].id.clone();
    rig.rewound(Some(&kept), false).await.unwrap();
    assert!(
        !rig.script.names().contains(&"rewind"),
        "it saw nothing later"
    );
    assert_eq!(rig.conversation(Agent::Codex).native_id, None);
    rig.rewound(Some(&first), false).await.unwrap();
    rig.script.called("rewind", 1).await;
    let conversation = rig.conversation(Agent::Claude);
    assert_eq!(conversation.native_id.as_deref(), Some("c1"));
    assert_eq!(conversation.last_turn_id, Some(first));
}

/// The user stopped a message on its way to the driver, which may have taken it all the same.
#[tokio::test]
async fn going_back_forgets_a_message_nobody_knows_was_taken() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    let first = rig.turned("one").await;
    rig.script.hold("startTurn");
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let secret = plain_prompt("a secret");
        handle.send(secret, Delivery::Auto, None).await.unwrap()
    });
    rig.script.called("startTurn", 2).await;
    rig.handle.stop().await.unwrap();
    rig.page.ended(2).await;
    sending.await.unwrap();
    rig.page.phase(Phase::Idle).await;
    let last = rig.conversation(Agent::Claude).last_turn_id;
    assert_eq!(last.as_ref(), Some(&first));
    rig.rewound(Some(&first), false).await.unwrap();
    rig.script.called("rewind", 1).await;
}

#[tokio::test]
async fn going_back_restores_the_files_after_saving_what_is_there() {
    let rig = Rig::new(EDIT).await;
    rig.commits(&["c1"]);
    rig.turned("one").await;
    // It changed nothing, so its files are those of the turn before it.
    let kept = rig.turned("two").await;
    rig.commits(&["c3", "c4"]);
    rig.turned("three").await;
    // The last one was cut off, and what it left is committed before anything is undone.
    rig.started("four").await;
    rig.handle.shutdown().await;
    let rig = Rig::over(rig.root, rig.script).await;
    rig.commits(&["left"]);
    rig.rewound(Some(&kept), true).await.unwrap();
    let logged = rig.logged();
    assert_eq!(logged.turns[3].checkpoint, Some(committed("left")));
    let restored = rig.host.world(|world| world.restored.clone());
    assert_eq!(restored.len(), 1);
    assert_eq!((&*restored[0].1, restored[0].0.turn_index), ("c1", 3));
    let rewound = |event: &SessionEvent| match event {
        SessionEvent::Rewound {
            restored_files: true,
            to_turn_id,
        } => Some(to_turn_id.clone()),
        _ => None,
    };
    assert_eq!(rig.page.see("rewound", 1, rewound).await, Some(kept));

    rig.rewound(None, true).await.unwrap();
    assert_eq!(rig.host.world(|world| world.restored[1].1.clone()), "base");
}

#[tokio::test]
async fn files_that_cant_be_restored_leave_everything_as_it_was() {
    // Git refuses.
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    let first = rig.turned("one").await;
    rig.turned("two").await;
    rig.host
        .world(|world| world.restore_error = Some("a file is in the way".into()));
    let error = rig.rewound(Some(&first), true).await.unwrap_err();
    assert!(error.to_string().contains("in the way"));
    assert_eq!(rig.shown(), ["one", "two"]);
    assert_eq!(
        rig.conversation(Agent::Claude).native_id.as_deref(),
        Some("c1")
    );
    assert!(!rig.script.names().contains(&"rewind"));
    rig.page.phase(Phase::Idle).await;

    // The kept turn was never committed on its own.
    let rig = Rig::new(EDIT).await;
    let refused = none(NoCheckpoint::Refused, Some("hook"));
    rig.host
        .world(|world| world.checkpoints.push_back(refused.clone().into()));
    let first = rig.turned("one").await;
    // The next turn tries it again, and is refused again.
    rig.host
        .world(|world| world.checkpoints.push_back(refused.into()));
    rig.turned("two").await;
    let code = code_of(rig.rewound(Some(&first), true).await);
    assert_eq!(code, AgentSessionRefusal::NoFileRestore);
    assert!(rig.host.world(|world| world.restored.is_empty()));
    assert_eq!(rig.shown(), ["one", "two"]);
    rig.rewound(Some(&first), false).await.unwrap();
}

#[tokio::test]
async fn going_back_refuses_what_it_cant_do() {
    // In the user's own checkout no file is ever touched.
    let checkout = Shape {
        mode: WorkspaceMode::Checkout,
        access: Access::Edit,
    };
    for shape in [checkout, PLAN] {
        let rig = Rig::new(shape).await;
        let first = rig.turned("one").await;
        rig.turned("two").await;
        let code = code_of(rig.rewound(Some(&first), true).await);
        assert_eq!(code, AgentSessionRefusal::NoFileRestore);
        assert_eq!(rig.shown(), ["one", "two"]);
        assert!(rig.host.world(|world| world.restored.is_empty()));
        rig.rewound(Some(&first), false).await.unwrap();
        // A turn that is hidden, or was never there.
        assert!(rig.rewound(Some("nope"), false).await.is_err());
        let hidden = rig.logged().turns[1].id.clone();
        assert!(rig.rewound(Some(&hidden), false).await.is_err());
    }
}

#[tokio::test]
async fn nothing_moves_while_something_runs() {
    let running = AgentSessionRefusal::Running;
    let rig = Rig::new(EDIT).await;
    let gate = rig.gate_checkpoints();
    rig.started("one").await;
    assert_eq!(code_of(rig.rewound(None, false).await), running);
    rig.emit(tool("bg", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Committing).await;
    assert_eq!(code_of(rig.rewound(None, false).await), running);
    gate.add_permits(9);
    rig.page.phase(Phase::Idle).await;
    // The turn is over, its command isn't.
    assert_eq!(code_of(rig.rewound(None, false).await), running);
    rig.emit(tool("bg", "done")).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.rewound(None, false).await.unwrap();

    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    let editing = rig.handle.start_editing(NewWorkspace::Checkout, None);
    assert_eq!(code_of(editing.await), running);
}

#[tokio::test]
async fn going_back_makes_the_newest_plan_shown_the_current_one() {
    let rig = Rig::new(PLAN).await;
    let mut turns = Vec::new();
    for (n, id) in ["p1", "p2", "p3"].into_iter().enumerate() {
        rig.host
            .world(|world| world.artifact = Some(plan(id, PlanState::Ready)));
        turns.push(rig.started("plan").await);
        rig.emit(text(&format!("m{n}"), "Title: P", true)).await;
        rig.emit(question(&format!("q{n}"))).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(n + 1).await;
        rig.page.phase(Phase::Idle).await;
    }
    let states = || {
        let turns = rig.logged().turns;
        let items = turns.into_iter().flat_map(|turn| turn.items);
        let plans = items.filter_map(|item| match item {
            Item::Plan { state, .. } => Some(state),
            _ => None,
        });
        plans.collect::<Vec<_>>()
    };
    let (ready, old) = (PlanState::Ready, PlanState::Superseded);
    assert_eq!(states(), [old, old, ready]);
    rig.rewound(Some(&turns[1]), false).await.unwrap();
    assert_eq!(
        states(),
        [old, ready, ready],
        "the hidden one isn't touched"
    );
    // What a hidden turn asked needs no answer any more.
    let last = (format!("{}/q2", turns[2]), ClosedBy::Agent);
    assert_eq!(closed_by(&rig.page), [last]);
    assert_eq!(rig.logged().requests.len(), 2);
}

#[tokio::test]
async fn quitting_waits_for_files_that_are_being_restored() {
    let rig = Rig::new(EDIT).await;
    let first = rig.turned("one").await;
    rig.turned("two").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.move_gate = Some(Arc::clone(&gate)));
    let handle = rig.handle.clone();
    let going = tokio::spawn(async move { handle.rewind(Some(first), true).await });
    let begun = || rig.host.world(|w| (!w.restored.is_empty()).then_some(()));
    until(&rig.page.changed, "nothing", || Some(())).await;
    while begun().is_none() {
        tokio::task::yield_now().await;
    }
    let handle = rig.handle.clone();
    let quitting = tokio::spawn(async move { handle.shutdown().await });
    rig.host.armed(Timer::QuitCheckpoint).await;
    assert!(!quitting.is_finished());
    gate.add_permits(1);
    going.await.unwrap().unwrap();
    quitting.await.unwrap();
    assert_eq!(rig.shown(), ["one"], "the log says what the folder is");
}

// ------------------------------------------------------------- starting to edit

impl Rig {
    /// A folder the scripted host gives out as the next new worktree.
    fn worktree(&self) -> String {
        let folder = self.root.path().join("w1");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = folder.to_string_lossy().into_owned();
        self.host.world(|world| world.worktree.clone_from(&folder));
        folder
    }
}

fn from(branch: &str) -> NewWorkspace {
    NewWorkspace::Worktree {
        from: branch.into(),
    }
}

#[tokio::test]
async fn a_plan_goes_on_in_a_worktree() {
    let rig = Rig::new(PLAN).await;
    rig.turned("plan it").await;
    let folder = rig.worktree();
    rig.handle.start_editing(from("main"), None).await.unwrap();
    let record = rig.logged().record;
    assert_eq!(record.access, Access::Edit);
    assert_eq!(record.workspace.path, folder);
    assert_eq!(record.workspace.base, "base-w1");
    rig.page.phase(Phase::Idle).await;

    // The same conversation goes on there, with new instructions and nothing told twice.
    rig.started("do it").await;
    let (text, instructions) = rig.started_with(2).await;
    assert_eq!(text, "do it");
    let instructions = instructions.expect("they changed");
    assert_eq!(instructions, "From now on: Edit instructions");
    let Call::Open { native_id, .. } = rig.script.called("open", 2).await else {
        unreachable!()
    };
    assert_eq!(native_id.as_deref(), Some("c1"));
    assert_eq!(rig.conversation(Agent::Claude).cwd, folder);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let places = rig.host.world(|world| world.checkpointed.clone());
    assert_eq!(places.len(), 1, "the plan's turn left nothing here");
    assert_eq!(places[0].path, folder);

    // A second press of the button.
    rig.handle.start_editing(from("main"), None).await.unwrap();
    assert_eq!(rig.host.world(|world| world.worktrees.clone()), ["main"]);
    assert_eq!(rig.logged().record.workspace.path, folder);
}

/// The branch can get another name while an agent is still asked what it can do.
#[tokio::test]
async fn editing_keeps_a_name_that_the_branch_got_meanwhile() {
    for is_first in [true, false] {
        let rig = Rig::new(Shape {
            mode: WorkspaceMode::Worktree,
            access: Access::Plan,
        })
        .await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host
            .world(|world| world.preview_gate = Some(Arc::clone(&gate)));
        let handle = rig.handle.clone();
        let editing =
            tokio::spawn(async move { handle.start_editing(NewWorkspace::None, None).await });
        let asked = || rig.host.world.lock().unwrap().previewed.pop();
        until(&rig.host.changed, "the look at the agent", asked).await;
        let renamed = || {
            rig.handle.note_branch(BranchNote {
                branch: Some("feat/x".into()),
                settles: true,
                ..BranchNote::default()
            })
        };
        if is_first {
            renamed().await.unwrap();
        }
        gate.add_permits(1);
        editing.await.unwrap().unwrap();
        if !is_first {
            renamed().await.unwrap();
        }
        let record = rig.logged().record;
        assert_eq!(record.access, Access::Edit);
        assert_eq!(record.workspace.branch, "feat/x", "{is_first}");
        assert_eq!(record.workspace.base, "base");
    }
}

/// A power cut must take none of what leads to a session's branch and its commits.
#[test]
fn what_leads_to_the_branch_is_on_the_disk_at_once() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const SYNCED: &str = "a patch of the workspace or of a rename is synced";
    const NOTED: &str = "a new head is synced after it is logged";
    const HANDLED: &str = "the command logs by that";
    let check = |scan: &Scan| {
        let macros = scan.macros("matches");
        let text: String = match macros.first() {
            Some(one) => one.src().split_whitespace().collect(),
            None => String::new(),
        };
        let fields = ["workspace:Some(_)", "renaming_to:Some(_)"];
        let is_there = fields.iter().all(|field| text.contains(field));
        first_failing(&[(is_there && scan.methods("sync").len() == 1, SYNCED)])
    };
    let scan = Scan::of_fn("actor.rs", include_str!("../../actor.rs"), "record");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to) in [
        ("workspace: Some(_)", "title: Some(_)"),
        ("renaming_to: Some(_)", "title: Some(_)"),
        ("log.sync()", "log.flush()"),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, SYNCED);
    }

    let commands = include_str!("../commands.rs");
    let check = |scan: &Scan| {
        let (logs, syncs) = (scan.methods("record"), scan.methods("sync"));
        let is_ordered = logs.len() == 1 && syncs.len() == 1 && scan.ordered(&[&logs, &syncs]);
        first_failing(&[(is_ordered, NOTED)])
    };
    let scan = Scan::of_fn("commands.rs", commands, "note_branch");
    assert_eq!(check(&scan), Ok(()));
    let mutant = open_text(&scan).replacen("log.sync()", "Ok(())", 1);
    flips(&check, &scan, &mutant, "no sync", NOTED);

    let check = |scan: &Scan| first_failing(&[(scan.methods("note_branch").len() == 1, HANDLED)]);
    let scan = Scan::of_fn("commands.rs", commands, "command");
    assert_eq!(check(&scan), Ok(()));
    let mutant = open_text(&scan).replacen("self.note_branch(", "self.forget(", 1);
    flips(&check, &scan, &mutant, "another call", HANDLED);
}

#[tokio::test]
async fn an_agent_that_cant_follow_is_told_what_was_said() {
    let rig = Rig::new(PLAN).await;
    rig.turned("plan it").await;
    rig.worktree();
    let stays = Capabilities {
        move_folder: false,
        ..fake::capabilities()
    };
    rig.host
        .world(|world| world.previews.insert(Agent::Claude, Ok(stays)));
    rig.handle.start_editing(from("main"), None).await.unwrap();
    rig.started("do it").await;
    assert_eq!(rig.started_with(2).await, ("[plan it] do it".into(), None));
}

#[tokio::test]
async fn a_level_the_agent_cant_hold_makes_no_worktree() {
    let rig = Rig::new(PLAN).await;
    rig.turned("plan it").await;
    let strict = Capabilities {
        permissions: vec![Permission::Full],
        ..fake::capabilities()
    };
    rig.host
        .world(|world| world.previews.insert(Agent::Codex, Ok(strict)));
    let editing = rig.handle.start_editing(from("main"), Some(Agent::Codex));
    let code = code_of(editing.await);
    assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
    let missing = AppError::Command("Copilot's version can't be read. Try again.".into());
    rig.host
        .world(|world| world.previews.insert(Agent::Copilot, Err(missing)));
    let editing = rig.handle.start_editing(from("main"), Some(Agent::Copilot));
    assert!(editing.await.unwrap_err().to_string().contains("Try again"));
    assert!(rig.host.world(|world| world.worktrees.is_empty()));
    let record = rig.logged().record;
    assert_eq!((record.access, record.agent), (Access::Plan, Agent::Claude));
    let nowhere = rig.handle.start_editing(NewWorkspace::None, None);
    assert_eq!(code_of(nowhere.await), AgentSessionRefusal::UseStartEditing);
}

#[tokio::test]
async fn editing_in_the_checkout_takes_no_snapshot_for_the_plan() {
    let rig = Rig::new(PLAN).await;
    rig.turned("plan it").await;
    let codex = Script::register("codex-2");
    rig.name_conversation(Agent::Codex, "codex-2").await;
    let checkout = NewWorkspace::Checkout;
    let editing = rig.handle.start_editing(checkout, Some(Agent::Codex));
    editing.await.unwrap();
    let record = rig.logged().record;
    assert_eq!(record.workspace.mode, WorkspaceMode::Checkout);
    assert_eq!(record.workspace.path, record.repo_path);
    assert_eq!(
        record.workspace.base, "",
        "the first turn's snapshot fills it"
    );
    assert_eq!((record.agent, &*record.model), (Agent::Codex, ""));
    rig.send("do it").await;
    codex.called("startTurn", 1).await;
    codex.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let places = rig.host.world(|world| world.checkpointed.clone());
    let turns: Vec<_> = places.iter().map(|place| place.turn_index).collect();
    assert_eq!(turns, [1], "the user's own edits are no plan's");
    assert_eq!(rig.logged().record.workspace.base, "before-1");
}

// ------------------------------------------------------------- copies

pub(super) fn input(r#as: ForkKind, workspace: ForkWorkspace, access: Option<Access>) -> ForkInput {
    ForkInput {
        id: "s1".into(),
        turn_id: None,
        r#as,
        access,
        workspace,
        prompt: None,
        draft_id: None,
    }
}

#[tokio::test]
async fn a_fork_holds_the_turns_and_the_memory_up_to_its_point() {
    let rig = Rig::new(EDIT).await;
    rig.commits(&["c1", "c2"]);
    rig.script.set_forked(Some("copy"));
    let first = rig.turned("one").await;
    let mut second = with_open_items(&rig).await;
    second.insert(0, first.clone());

    // While the next turn runs: its connection makes the copy.
    rig.started("three").await;
    let forked = rig.handle.fork(None).await.unwrap();
    let Call::Fork { after } = rig.script.called("fork", 1).await else {
        unreachable!()
    };
    assert_eq!(after.as_deref(), Some("n2"));
    let ids: Vec<_> = forked.turns.iter().map(|turn| turn.id.clone()).collect();
    assert_eq!(ids, second);
    assert_eq!(forked.start.as_deref(), Some("c2"));

    let worktree = Workspace {
        mode: WorkspaceMode::Worktree,
        path: rig.worktree(),
        branch: "gd/session/w1".into(),
        base: forked.parent.workspace.base.clone(),
        started_from: None,
    };
    let own = ForkWorkspace::Worktree { from: "c2".into() };
    let input = input(ForkKind::Fork, own, None);
    let record = forked
        .record(&input, "s2".into(), 7, Some(worktree))
        .unwrap();
    let dir = rig.root.path().join("s2");
    // Git can't be asked for the states then, and a copy without them is none.
    assert!(forked.create(&dir, &record).await.is_err());
    assert!(!dir.exists());
    let init = ["init", "-q"];
    let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
    let made = crate::git::runner::run_git(Some(&record.repo_path), &init, limit).await;
    made.unwrap();
    forked.create(&dir, &record).await.unwrap();

    let copy = load(&dir).unwrap().unwrap();
    assert_eq!(copy.record.id, "s2");
    assert_eq!(copy.record.workspace.base, "base");
    let link = Link::ForkOf {
        session_id: "s1".into(),
        turn_id: second.last().cloned(),
    };
    assert_eq!(copy.record.links, [link]);
    let conversation = &copy.record.conversations[&Agent::Claude];
    assert_eq!(conversation.native_id.as_deref(), Some("copy"));
    assert_eq!(conversation.last_turn_id, second.last().cloned());
    assert_ne!(conversation.id, rig.conversation(Agent::Claude).id);
    assert_eq!(copy.turns.len(), 2);
    assert_eq!(copy.turns[0].checkpoint, Some(committed("c1")));
    assert!(!copy.turns[1].items.iter().any(is_running));
    assert!(copy.queue.is_empty() && copy.requests.is_empty());
    assert_eq!(copy.news_seq, 0, "nothing in it is news");
    assert!(dir.join("attachments").join("f1").exists());

    // The parent and its files can go: the copy goes on by itself.
    let script = Script::register(&conversation.id);
    let copied = Rig::at(rig.root, script, "s2").await;
    copied.started("on").await;
    assert_eq!(copied.started_with(1).await, ("on".into(), None));
}

/// A second turn that has a file, and a command that outlives it.
async fn with_open_items(rig: &Rig) -> Vec<String> {
    let drafts = rig.root.path().join("drafts");
    std::fs::create_dir_all(drafts.join("d1")).unwrap();
    std::fs::write(drafts.join("d1").join("f1"), "x").unwrap();
    rig.host.world(|world| world.drafts = drafts);
    let mut prompt = plain_prompt("two");
    prompt.attachments = vec![super::super::super::contract::Attachment {
        id: "f1".into(),
        name: "f1.png".into(),
        mime: "image/png".into(),
        bytes: 1,
    }];
    let sent = rig.handle.send(prompt, Delivery::Auto, Some("d1".into()));
    sent.await.unwrap();
    let id = rig.asked(2).await;
    rig.emit(tool("bg", "running")).await;
    let native_id = "n2".to_string();
    rig.emit(DriverEvent::NativeTurn { native_id }).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    vec![id]
}

#[tokio::test]
async fn a_closed_conversation_is_opened_to_be_copied() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_forked(Some("copy"));
    let first = rig.turned("one").await;
    rig.turned("two").await;
    rig.close_idle().await;
    rig.script.hold("fork");
    let handle = rig.handle.clone();
    let of = Some(first.clone());
    let forking = tokio::spawn(async move { handle.fork(of).await });
    let Call::Fork { after } = rig.script.called("fork", 1).await else {
        unreachable!()
    };
    assert_eq!(after.as_deref(), Some("n1"));
    // Nothing opens the same conversation meanwhile.
    assert_eq!(rig.send("three").await, Sent::Queued);
    assert_eq!(rig.script.names().last(), Some(&"fork"));
    rig.script.release("fork");
    let forked = forking.await.unwrap().unwrap();
    assert_eq!(forked.turns.len(), 1);
    let own = ForkWorkspace::Worktree { from: "c1".into() };
    let input = input(ForkKind::Fork, own, None);
    let workspace = || Workspace {
        path: "C:/elsewhere".into(),
        ..forked.parent.workspace.clone()
    };
    let record = forked.record(&input, "s2".into(), 7, Some(workspace()));
    let conversation = record.unwrap().conversations[&Agent::Claude].clone();
    assert_eq!(conversation.native_id.as_deref(), Some("copy"));
    assert_eq!(conversation.last_turn_id, Some(first));
    rig.asked(3).await;

    // An agent whose memory stays in its folder starts afresh in another one.
    let mut stays = forked.clone();
    stays.moves_folder = false;
    let record = stays.record(&input, "s2".into(), 7, Some(workspace()));
    let conversation = record.unwrap().conversations[&Agent::Claude].clone();
    assert_eq!(
        (conversation.native_id, conversation.last_turn_id),
        (None, None)
    );
}

#[tokio::test]
async fn a_copy_says_no_before_anything_is_made() {
    let rig = Rig::new(EDIT).await;
    rig.turned("one").await;
    let forked = rig.handle.fork(None).await.unwrap();
    let share = || ForkWorkspace::Share;
    let (edit, plan) = (Some(Access::Edit), Some(Access::Plan));
    for (r#as, access, expected) in [
        (ForkKind::Side, None, Some(Access::Plan)),
        (ForkKind::Side, edit, None),
        (ForkKind::Fork, None, None),
        (ForkKind::Fork, plan, plan),
    ] {
        let result = forked.access(&input(r#as, share(), access));
        match expected {
            Some(expected) => assert_eq!(result.unwrap(), expected),
            None => assert_eq!(code_of(result), AgentSessionRefusal::UseStartEditing),
        }
    }
    let unknown = input(ForkKind::Unknown, share(), plan);
    assert!(forked.access(&unknown).is_err());
    assert!(rig.handle.fork(Some("nope".into())).await.is_err());
    assert!(rig.handle.side(Some("nope".into())).await.is_err());
}

#[tokio::test]
async fn a_side_chat_has_the_web_only_where_its_parent_does() {
    let rig = Rig::new(PLAN).await;
    rig.turned("one").await;
    let mut forked = rig.handle.side(None).await.unwrap();
    let side = input(ForkKind::Side, ForkWorkspace::Share, None);
    for (parent, expected) in [
        (Access::Edit, Access::Plan),
        (Access::Plan, Access::Plan),
        (Access::Research, Access::Research),
    ] {
        forked.parent.access = parent;
        forked.parent.research_style = Some(ResearchStyle::Deep);
        let record = forked.record(&side, "side".into(), 7, None).unwrap();
        assert_eq!((record.access, record.research_style), (expected, None));
        assert!(record.is_side_chat());
    }
}

/// Makes the side chat `forked` stands for, and an actor over it. Its parent's is over by then.
pub(super) async fn side_by_side(rig: Rig, forked: &Forked) -> Rig {
    let side = input(ForkKind::Side, ForkWorkspace::Share, None);
    let record = forked.record(&side, "side".into(), 7, None).unwrap();
    assert_eq!(record.workspace.mode, WorkspaceMode::None);
    let conversation = &record.conversations[&Agent::Claude];
    assert_eq!(conversation.native_id, None, "no copy of a memory");
    let dir = rig.root.path().join("side");
    forked.create(&dir, &record).await.unwrap();
    assert!(load(&dir).unwrap().unwrap().turns.is_empty());
    rig.handle.shutdown().await;

    // The repository's own folder isn't the parent's.
    let mut log = SessionLog::of_another(&dir).unwrap();
    let elsewhere = rig.root.path().to_string_lossy().into_owned();
    log.append(&SessionEvent::SessionPatched {
        patch: SessionPatch {
            repo_path: Some(elsewhere),
            ..SessionPatch::default()
        },
    })
    .unwrap();
    drop(log);
    let script = Script::register(&conversation.id);
    Rig::at(rig.root, script, "side").await
}

#[tokio::test]
async fn a_side_chat_knows_its_parent_and_works_in_its_folder() {
    for copies in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.script.set_forked(copies.then_some("copy"));
        rig.turned("one").await;
        let second = rig.turned("two").await;
        let forked = rig.handle.side(None).await.unwrap();
        assert_eq!(forked.turns.last().map(|turn| &turn.id), Some(&second));
        // The parent's later turns are no part of it.
        rig.turned("three").await;
        assert!(!rig.script.names().contains(&"fork"), "it asks no agent");
        let folder = forked.parent.workspace.path.clone();
        let chat = side_by_side(rig, &forked).await;

        chat.host.world(|world| {
            let plan = json!({ "type": "plan", "id": "p", "title": "", "markdown": "",
                "state": "ready", "missingPaths": [] });
            world.artifact = Some(serde_json::from_value(plan).unwrap());
        });
        chat.started("why?").await;
        let (text, instructions) = chat.started_with(1).await;
        assert_eq!((&*text, instructions), ("[one+two] why?", None));
        let Call::Open { instructions, .. } = chat.script.called("open", 1).await else {
            unreachable!()
        };
        assert_eq!(instructions, "Plan side instructions");
        let cwd = &chat.logged().record.conversations[&Agent::Claude].cwd;
        assert_eq!(*cwd, folder);

        chat.emit(super::text("m", "Because.", true)).await;
        chat.emit(turn_done(Outcome::Done)).await;
        assert_eq!(chat.page.ended(1).await, (Outcome::Done, None));
        let items = chat.logged().turns.remove(0).items;
        assert!(
            !items.iter().any(|item| matches!(item, Item::Plan { .. })),
            "its first answer became a plan"
        );
    }
}

#[tokio::test]
async fn a_side_chat_beside_a_first_turn_is_told_its_message_and_holds_nothing_up() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_forked(Some("copy"));
    rig.script.hold("fork");
    let first = rig.started("one").await;
    rig.emit(native("c1", false)).await;
    let native_id = "n1".to_string();
    rig.emit(DriverEvent::NativeTurn { native_id }).await;
    rig.emit(approval("r", None)).await;
    rig.page.phase(Phase::Waiting).await;

    let forked = tokio::time::timeout(HANG_GUARD, rig.handle.side(None));
    let forked = forked.await.expect("it waits for nothing").unwrap();
    let yes = Reply::Approve {
        option_id: "yes".into(),
    };
    let replied = rig.handle.reply(format!("{first}/r"), yes).await;
    assert_eq!(replied.unwrap(), Replied::Sent);
    rig.script.called("reply", 1).await;
    assert!(!rig.script.names().contains(&"fork"), "it asks no agent");
    assert_eq!(rig.page.count("turnEnded"), 0, "the turn goes on");

    let link = Link::SideOf {
        session_id: "s1".into(),
        turn_id: Some(first),
        by_agent: false,
    };
    let chat = side_by_side(rig, &forked).await;
    assert_eq!(chat.logged().record.links, [link]);
    chat.started("what is it doing?").await;
    let (text, _) = chat.started_with(1).await;
    assert_eq!(text, "[one] what is it doing?");
}

/// Neither has a memory of its own here, so each is told all that was said.
#[tokio::test]
async fn a_copy_behind_a_blocked_message_doesnt_tell_it_either() {
    let expected = format!("### Turn 1\nUser: one\n\n### Turn 2\n{HELD_BACK}");
    let rig = Rig::after_a_blocked_one(PLAN).await;
    let forked = rig.handle.fork(None).await.unwrap();
    let copy = input(ForkKind::Fork, ForkWorkspace::Share, None);
    let record = forked.record(&copy, "s2".into(), 7, None).unwrap();
    let dir = rig.root.path().join("s2");
    forked.create(&dir, &record).await.unwrap();
    let script = Script::register(&record.conversations[&Agent::Claude].id);
    let copied = Rig::at(rig.root, script, "s2").await;

    let rig = Rig::after_a_blocked_one(EDIT).await;
    let forked = rig.handle.side(None).await.unwrap();
    let chat = side_by_side(rig, &forked).await;
    for rig in [copied, chat] {
        rig.host.world(|world| world.real_history = true);
        rig.started("on").await;
        let (text, turns) = rig.history(1).await;
        assert!(!text.contains("pineapple"), "{text}");
        assert_eq!(turns, expected);
    }
}

/// Every turn after the first says only that GitDesktop asked the agent to go on.
#[tokio::test]
async fn a_side_chat_is_told_what_its_parent_works_toward() {
    let rig = Rig::new(EDIT).await;
    rig.turned("one").await;
    let goal = json!({ "text": "All tests pass", "state": "active" });
    rig.configure(json!({ "goal": goal })).await.unwrap();
    rig.asked(2).await;
    let forked = rig.handle.side(None).await.unwrap();
    let chat = side_by_side(rig, &forked).await;
    assert_eq!(chat.logged().record.goal, None, "it has none of its own");
    chat.started("why?").await;
    let (text, _) = chat.started_with(1).await;
    assert!(text.ends_with(" for All tests pass] why?"), "{text}");
    chat.emit(turn_done(Outcome::Done)).await;
    chat.page.ended(1).await;
    chat.page.phase(Phase::Idle).await;
    assert_eq!(chat.logged().turns.len(), 1, "nor does it work toward it");
}

/// Each opens while the blocked turn is being saved, and the app quits before that is over.
#[tokio::test]
async fn a_side_chat_beside_a_blocked_goal_isnt_told_it() {
    for behind_the_blocked_one in [true, false] {
        let rig = Rig::new(EDIT).await;
        let first = rig.turned("one").await;
        let goal = json!({ "text": "All tests pass", "state": "active" });
        rig.configure(json!({ "goal": goal })).await.unwrap();
        rig.asked(2).await;
        let _gate = rig.gate_checkpoints();
        for event in held_back(Outcome::Failed) {
            rig.emit(event).await;
        }
        rig.checkpoints_begun(2).await;
        let at = (!behind_the_blocked_one).then_some(first);
        let forked = rig.handle.side(at).await.unwrap();
        let host = Arc::clone(&rig.host);
        tokio::spawn(async move { host.fire(Timer::QuitCheckpoint).await });
        let chat = side_by_side(rig, &forked).await;
        chat.host.world(|world| world.real_history = true);
        chat.started("why?").await;
        let (text, turns) = chat.history(1).await;
        assert!(!text.contains("All tests pass"), "{text}");
        let mut expected = "### Turn 1\nUser: one".to_string();
        if behind_the_blocked_one {
            expected += &format!("\n\n### Turn 2\n{HELD_BACK}");
        }
        assert_eq!(turns, expected);
    }
}

/// The app was killed between the two lines, or the chat reads its parent's log just then.
#[tokio::test]
async fn a_blocked_goal_isnt_told_before_its_end_is_written() {
    for is_of_the_goal in [true, false] {
        let rig = Rig::new(EDIT).await;
        let first = rig.turned("one").await;
        let goal = json!({ "goal": { "text": "All tests pass", "state": "active" } });
        let blocked = match is_of_the_goal {
            true => {
                rig.configure(goal).await.unwrap();
                rig.asked(2).await
            }
            false => {
                let blocked = rig.started("two").await;
                rig.configure(goal).await.unwrap();
                blocked
            }
        };
        for event in held_back(Outcome::Failed) {
            rig.emit(event).await;
        }
        rig.page.ended(2).await;
        rig.handle.shutdown().await;

        let log = std::fs::read_to_string(rig.root.path().join("s1").join("log.jsonl")).unwrap();
        let lines: Vec<&str> = log.lines().collect();
        let is_end = |line: &&str| line.contains(r#""kind":"turnEnded""#);
        let ends: Vec<_> = (0..lines.len()).filter(|at| is_end(&lines[*at])).collect();
        let parent = rig.root.path().join("cut");
        std::fs::create_dir(&parent).unwrap();
        let cut = lines[..=ends[1]].join("\n") + "\n";
        std::fs::write(parent.join("log.jsonl"), cut).unwrap();
        let session = load(&parent).unwrap().unwrap();
        let state = session.record.goal.as_ref().map(|goal| goal.state);
        assert_eq!(state, Some(GoalState::Active), "its end isn't there");
        assert_eq!(session.turns[1].withheld, Some(Withheld::Hook));

        for (at, turns) in [(&blocked, 2), (&first, 1)] {
            let (told, _, goal) = crate::live::actor::fork::turns_until(&parent, at);
            assert_eq!(told.len(), turns);
            let goal = goal.map(|goal| goal.text);
            let expected = (!is_of_the_goal).then(|| "All tests pass".to_string());
            assert_eq!(goal, expected, "{is_of_the_goal} {turns}");
        }
    }
}

/// "Why does it want that?", asked over the first thing the agent wants.
#[tokio::test]
async fn a_side_chat_is_told_what_its_parent_waits_for_and_why() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("Fix the login").await;
    rig.emit(super::text("m", "I need to reset", false)).await;
    rig.emit(delta("m", " the database")).await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(tool("watch", "running")).await;
    let mut request = json!({
        "type": "approval", "id": "r", "turnId": "", "itemId": "cmd", "at": 1,
        "action": "command", "title": "Run this command?", "why": "", "command": "rm db.sqlite",
        "reason": "Its schema is\nthe old one", "takesFeedback": true,
        "options": [{ "id": "yes", "effect": "allowOnce" }],
    });
    let ask = |request: &Value| DriverEvent::Request {
        request: serde_json::from_value(request.clone()).unwrap(),
    };
    rig.emit(ask(&request)).await;
    rig.page.phase(Phase::Waiting).await;
    let forked = rig.handle.side(None).await.unwrap();

    let parent = rig.root.path().join("s1");
    let told = |last: &str| {
        let (turns, asks, _) = crate::live::actor::fork::turns_until(&parent, last);
        let digest = crate::live::digest::build(&forked.parent, Agent::Claude, &turns, None, &asks);
        match digest.unwrap() {
            ContextBlock::Digest { body, .. } => body,
            other => panic!("{other:?}"),
        }
    };
    let expected = "### Turn 1\nUser: Fix the login\nAgent: I need to reset the database\n\
         Waiting for the user's answer: Run this command? Command: rm db.sqlite \
         The agent's reason: Its schema is the old one\n\
         Running now: watch\n(not finished yet)";
    assert!(told(&first).ends_with(expected), "{}", told(&first));

    // What went to the log early is there once, on the page and after a restart.
    rig.emit(delta("m", " first")).await;
    rig.emit(super::text(
        "m",
        "I need to reset the database first.",
        true,
    ))
    .await;
    let yes = Reply::Approve {
        option_id: "yes".into(),
    };
    rig.handle.reply(format!("{first}/r"), yes).await.unwrap();
    rig.emit(tool("cmd", "done")).await;
    rig.emit(tool("watch", "done")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(1).await;
    let mut page = LoadedSession::new(forked.parent.clone());
    for (seq, event) in rig.page.events() {
        page.apply(seq, &event);
    }
    let items = rig.logged().turns.remove(0).items;
    assert_eq!(page.turns[0].items, items);
    let ids: Vec<_> = items.iter().filter_map(Item::id).collect();
    let expected = ["m", "cmd", "watch", "answered-r"].map(|id| format!("{first}/{id}"));
    assert_eq!(ids, expected);
    let is_whole = |item: &Item| {
        matches!(item, Item::Text { text, r#final: true, .. }
            if text == "I need to reset the database first.")
    };
    assert!(is_whole(&items[0]), "{:?}", items[0]);
    assert!(!told(&first).contains("Waiting"), "it is answered");

    // A chat about an earlier turn isn't told what a later one asks.
    rig.page.phase(Phase::Idle).await;
    let second = rig.started("And the tests").await;
    (request["id"], request["itemId"]) = (json!("r2"), json!("none"));
    rig.emit(ask(&request)).await;
    rig.page.phase(Phase::Waiting).await;
    assert!(told(&second).contains("Waiting"));
    assert!(!told(&first).contains("Waiting"));
}

/// A side chat has no style of its own, and anything else can't work at Research without one.
#[tokio::test]
async fn a_fork_of_a_side_chat_at_research_can_run() {
    let rig = Rig::new(PLAN).await;
    rig.turned("one").await;
    let mut forked = rig.handle.fork(None).await.unwrap();
    let copy = input(ForkKind::Fork, ForkWorkspace::Share, None);
    for (access, style, expected) in [
        (Access::Research, None, Some(ResearchStyle::Brainstorm)),
        (
            Access::Research,
            Some(ResearchStyle::Deep),
            Some(ResearchStyle::Deep),
        ),
        (Access::Plan, None, None),
    ] {
        (forked.parent.access, forked.parent.research_style) = (access, style);
        let record = forked.record(&copy, "copy".into(), 7, None).unwrap();
        assert_eq!((record.access, record.research_style), (access, expected));
    }
}

#[tokio::test]
async fn a_copy_that_cant_be_written_leaves_nothing() {
    let rig = Rig::new(PLAN).await;
    rig.turned("one").await;
    let forked = rig.handle.fork(None).await.unwrap();
    let side = input(ForkKind::Fork, ForkWorkspace::Share, None);
    let record = forked.record(&side, "s2".into(), 7, None).unwrap();
    let dir = rig.root.path().join("s2");
    std::fs::create_dir_all(dir.join("log.jsonl")).unwrap();
    assert!(forked.create(&dir, &record).await.is_err());
    assert!(!dir.exists());
}

/// Nobody reads a note in a turn the user went back from.
#[tokio::test]
async fn a_note_in_a_turn_that_is_hidden_now_is_said_again() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_rewinds(true);
    let left = || Taken::from(committed("c")).leaving_out(vec!["aux".into()]);
    let taken = [committed("c").into(), left(), left(), left()];
    rig.host.world(|world| world.checkpoints.extend(taken));
    let first = rig.turned("one").await;
    rig.turned("two").await;
    rig.rewound(Some(&first), false).await.unwrap();
    rig.turned("three").await;
    rig.turned("four").await;
    let turns = rig.logged().turns;
    let is_note = |item: &&Item| matches!(item, Item::Note { code, .. } if code == "unsavedNames");
    let said = turns
        .iter()
        .map(|turn| turn.items.iter().filter(is_note).count());
    assert_eq!(said.collect::<Vec<_>>(), [0, 1, 1, 0]);
}
