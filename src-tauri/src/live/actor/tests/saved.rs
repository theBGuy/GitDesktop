//! What ends up saved: the files background work wrote, and the lines of the log.

use super::*;

fn commit(hash: &str, parent: &str) -> Taken {
    Checkpoint::Commit {
        hash: hash.into(),
        parent: Some(parent.into()),
        files: Some(1),
        additions: None,
        deletions: None,
    }
    .into()
}

fn refused(why: &str) -> Taken {
    none(NoCheckpoint::Refused, Some(why)).into()
}

fn notes(turn: &Turn) -> Vec<String> {
    let notes = turn.items.iter().filter_map(|item| match item {
        Item::Note { text, .. } => Some(text.clone()),
        _ => None,
    });
    notes.collect()
}

impl Rig {
    /// Each checkpoint so far: the turn it was for, and the commit it was measured from.
    fn measured(&self) -> Vec<(u32, String)> {
        self.host.world(|world| {
            let places = world.checkpointed.iter();
            let of = places.map(|place| (place.turn_index, place.known_head.clone()));
            of.collect()
        })
    }

    fn takes(&self, taken: impl IntoIterator<Item = Taken>) {
        self.host.world(|world| world.checkpoints.extend(taken));
    }

    /// Runs `text` to its end with a tool that goes on after it.
    async fn leaves_working(&self, text: &str, tool_id: &str, checkpoints: usize) -> String {
        let turn = self.started(text).await;
        self.emit(tool(tool_id, "running")).await;
        self.emit(turn_done(Outcome::Done)).await;
        self.page.checkpointed(checkpoints).await;
        self.page.phase(Phase::Idle).await;
        turn
    }

    async fn run(&self, text: &str, checkpoints: usize) {
        self.started(text).await;
        self.emit(turn_done(Outcome::Done)).await;
        self.page.checkpointed(checkpoints).await;
        self.page.phase(Phase::Idle).await;
    }

    async fn again(self) -> Self {
        let Rig { root, script, .. } = self;
        Rig::over(root, script).await
    }
}

/// Git would take what is missing from the folder for deleted.
#[tokio::test]
async fn nothing_is_saved_from_a_folder_that_is_half_gone() {
    for by in [None, Some(RemovingBy::Keep)] {
        let rig = Rig::new(EDIT).await;
        rig.takes([commit("c1", "base"), refused("no")]);
        rig.leaves_working("one", "bg", 1).await;
        rig.emit(tool("bg", "done")).await;
        rig.checkpoints_begun(2).await;
        rig.page.phase(Phase::Idle).await;
        let mark = SessionPatch {
            removing_since: by.map(|_| Some(1)),
            removing_by: by.map(Some),
            ..SessionPatch::default()
        };
        rig.handle.patch(mark).await.unwrap();
        rig.handle.shutdown().await;
        let rig = rig.again().await;
        assert!(rig.logged().unsaved);
        // As every Keep and Resume does.
        rig.handle.lend(false).await.unwrap();
        assert_eq!(rig.measured().len(), usize::from(by.is_none()));
    }
}

#[tokio::test]
async fn a_checkpoint_taken_again_corrects_its_notice() {
    let rig = Rig::new(EDIT).await;
    let changed = |hash: &str, files: &[&str]| Taken {
        changed: files.iter().map(|file| file.to_string()).collect(),
        ..commit(hash, "base")
    };
    let odd = format!(".mcp.json{}b", char::from_u32(0x2028).unwrap());
    rig.takes([
        changed("c1", &[".mcp.json"]),
        changed("c2", &[".mcp.json", &odd]),
        changed("c3", &[".mcp.json", &odd]),
    ]);
    rig.leaves_working("one", "bg", 1).await;
    let says = |files: &str| {
        format!("This turn changed files that can start programs on your computer: {files}.")
    };
    assert_eq!(notes(&rig.logged().turns[0]), [says("\".mcp.json\"")]);
    rig.emit(tool("bg", "done")).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    let both = says("\".mcp.json\", \".mcp.json?b\"");
    assert_eq!(notes(&rig.logged().turns[0]), [both]);
}

// ------------------------------------------------------------- background work

#[tokio::test]
async fn a_checkpoint_taken_again_keeps_the_turns_commit() {
    let rig = Rig::new(EDIT).await;
    // Nothing new was written, so git finds the same commit from the same parent.
    rig.takes([commit("c1", "base"), commit("c1", "base")]);
    rig.leaves_working("one", "bg", 1).await;
    rig.emit(tool("bg", "done")).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    let kept = rig.logged().turns[0].checkpoint.clone();
    assert_eq!(kept, Some(commit("c1", "base").checkpoint));
    rig.run("two", 3).await;
    let from = |turn: u32, head: &str| (turn, head.to_string());
    let expected = [from(0, "base"), from(0, "base"), from(1, "c1")];
    assert_eq!(rig.measured(), expected);
}

#[tokio::test]
async fn late_work_is_saved_with_the_newest_turn() {
    let rig = Rig::new(EDIT).await;
    rig.takes([commit("c1", "base"), commit("c2", "c1"), commit("c3", "c1")]);
    rig.leaves_working("one", "bg", 1).await;
    rig.run("two", 2).await;
    rig.emit(tool("bg", "done")).await;
    assert_eq!(
        rig.page.checkpointed(3).await,
        commit("c3", "c1").checkpoint
    );
    assert_eq!(rig.measured()[2], (1, "c1".to_string()));
    let turns = rig.logged().turns;
    let expected = [commit("c1", "base"), commit("c3", "c1")].map(|taken| Some(taken.checkpoint));
    let held: Vec<_> = turns.into_iter().map(|turn| turn.checkpoint).collect();
    assert_eq!(held, expected);
}

#[tokio::test]
async fn a_refusal_takes_no_commit_away() {
    let rig = Rig::new(EDIT).await;
    rig.takes([
        commit("c1", "base"),
        refused("hook says no"),
        refused("hook says no"),
        commit("c2", "base"),
    ]);
    rig.leaves_working("one", "bg", 1).await;
    rig.emit(tool("bg", "done")).await;
    rig.checkpoints_begun(2).await;
    rig.page.phase(Phase::Idle).await;
    let turn = rig.logged().turns.remove(0);
    assert_eq!(turn.checkpoint, Some(commit("c1", "base").checkpoint));
    let said = notes(&turn);
    assert!(said[0].contains("hook says no"), "{said:?}");
    // Nothing repeats by itself: it is tried again before each next turn, as that one's.
    rig.look().await;
    assert_eq!(rig.measured().len(), 2);
    rig.started("two").await;
    assert_eq!(rig.measured()[2], (0, "base".to_string()));
    assert_eq!(notes(&rig.logged().turns[0]).len(), 1, "said once");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
}

#[tokio::test]
async fn work_that_ends_while_a_checkpoint_runs_is_saved_too() {
    let rig = Rig::new(EDIT).await;
    let gate = rig.gate_checkpoints();
    rig.takes([commit("c1", "base"), commit("c2", "base")]);
    rig.started("one").await;
    rig.emit(tool("bg", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.checkpoints_begun(1).await;
    rig.emit(tool("bg", "done")).await;
    rig.look().await;
    gate.add_permits(2);
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.measured().len(), 2);
    let kept = rig.logged().turns[0].checkpoint.clone();
    assert_eq!(kept, Some(commit("c2", "base").checkpoint));
}

/// The message after it never reached its agent, so it changed nothing and saves nothing.
#[tokio::test]
async fn work_that_ends_during_a_turn_that_fails_to_start_is_saved() {
    let rig = Rig::new(EDIT).await;
    rig.takes([commit("c1", "base")]);
    rig.leaves_working("one", "bg", 1).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.prepare_gate = Some(Arc::clone(&gate));
    });
    let handle = rig.handle.clone();
    let sending =
        tokio::spawn(async move { handle.send(plain_prompt("two"), Delivery::Auto, None).await });
    rig.page.phase(Phase::Starting).await;
    rig.emit(tool("bg", "done")).await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Started);
    rig.checkpoints_begun(2).await;
    assert_eq!(rig.measured()[1], (0, "base".to_string()));
    gate.add_permits(9);
}

#[tokio::test]
async fn work_that_ends_with_its_connection_is_saved() {
    for how in ["stop", "exit", "quit", "crash"] {
        let rig = Rig::new(EDIT).await;
        rig.takes([commit("c1", "base"), commit("c2", "base")]);
        let turn = rig.leaves_working("one", "bg", 1).await;
        let item = format!("{turn}/bg");
        let rig = match how {
            "stop" => {
                rig.handle.stop().await.unwrap();
                rig
            }
            "exit" => {
                rig.emit(exited("")).await;
                rig
            }
            _ => {
                rig.handle.shutdown().await;
                assert_eq!(rig.measured().len(), 1, "quitting starts nothing");
                if how == "crash" {
                    // Killed while the work ran, which the log still says.
                    let checkpoint = commit("c1", "base").checkpoint;
                    let turn_id = turn.clone();
                    let taken = SessionEvent::Checkpointed {
                        turn_id: turn_id.clone(),
                        checkpoint,
                    };
                    rig.write_as_another(taken).await;
                    let mut item = rig.logged().turns.remove(0).items.remove(0);
                    if let Item::Tool { status, .. } = &mut item {
                        *status = ToolStatus::Running;
                    }
                    rig.write_as_another(SessionEvent::ItemUpserted { turn_id, item })
                        .await;
                }
                let rig = rig.again().await;
                rig.takes([commit("c2", "base")]);
                rig.configure(json!({ "pinned": true })).await.unwrap();
                rig
            }
        };
        let places = if matches!(how, "stop" | "exit") { 2 } else { 1 };
        rig.checkpoints_begun(places).await;
        let last = rig.measured().pop();
        assert_eq!(last, Some((0, "base".to_string())), "{how}");
        rig.page.phase(Phase::Idle).await;
        let logged = rig.logged();
        assert_ne!(status_of(&logged, &item), Some(ToolStatus::Running));
        let checkpoint = logged.turns[0].checkpoint.clone();
        assert_eq!(checkpoint, Some(commit("c2", "base").checkpoint), "{how}");
    }
}

#[tokio::test]
async fn a_stop_ends_what_an_earlier_turn_left_running() {
    // While a later turn runs, and while a turn's work is being saved.
    for commits in [false, true] {
        let rig = Rig::new(EDIT).await;
        let first = rig.leaves_working("one", "bg", 1).await;
        let gate = rig.gate_checkpoints();
        rig.started("two").await;
        if commits {
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.phase(Phase::Committing).await;
            rig.handle.stop().await.unwrap();
        } else {
            rig.handle.stop().await.unwrap();
            rig.script.called("interrupt", 1).await;
            rig.emit(turn_done(Outcome::Done)).await;
        }
        rig.script.called("close", 1).await;
        gate.add_permits(9);
        rig.page.phase(Phase::Idle).await;
        let bg = status_of(&rig.logged(), &format!("{first}/bg"));
        assert_eq!(bg, Some(ToolStatus::Stopped), "commits: {commits}");
    }
}

/// The user said no, and the command goes on all the same.
#[tokio::test]
async fn a_declined_turn_leaves_nothing_running() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(turn_done(Outcome::Declined)).await;
    rig.script.called("close", 1).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    let logged = rig.logged();
    assert_eq!(logged.turns[0].outcome, Some(Outcome::Declined));
    let cmd = status_of(&logged, &format!("{turn}/cmd"));
    assert_eq!(cmd, Some(ToolStatus::Stopped));
}

#[tokio::test]
async fn an_update_of_background_work_isnt_a_line_each() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.leaves_working("one", "bg", 1).await;
    let before = rig.logged().seq;
    let shown = rig.page.count("itemUpserted");
    for _ in 0..50 {
        rig.emit(tool("bg", "running")).await;
    }
    assert_eq!(rig.look().await.seq, before);
    assert_eq!(rig.page.count("itemUpserted"), shown + 50);
    rig.emit(tool("bg", "done")).await;
    rig.look().await;
    let status = status_of(&rig.logged(), &format!("{turn}/bg"));
    assert_eq!(status, Some(ToolStatus::Done));
}

/// Stopped before its folder's state was read, which waits for the last turn's checkpoint.
#[tokio::test]
async fn a_stopped_cli_turn_still_knows_where_it_began() {
    let rig = Rig::new(Shape {
        mode: WorkspaceMode::Checkout,
        access: Access::Edit,
    })
    .await;
    let gate = rig.gate_checkpoints();
    rig.started("one").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.checkpoints_begun(1).await;
    rig.emit(cli_turn(Some("a wake-up"))).await;
    rig.look().await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    gate.add_permits(9);
    rig.page.checkpointed(2).await;
    let before = rig.logged().turns[1].before.clone();
    assert_eq!(before.as_deref(), Some("before-1"));
    let place = rig.host.world(|world| world.checkpointed[1].clone());
    assert_eq!(place.before.as_deref(), Some("before-1"));
}

#[tokio::test]
async fn being_off_the_branch_is_said_once() {
    let rig = Rig::new(EDIT).await;
    let off = |text: &str| Taken {
        note: Some(CheckpointNote {
            code: "offBranch",
            text: text.into(),
        }),
        ..refused("not on it")
    };
    rig.takes([off("on x"), off("on x"), off("on x"), off("on y")]);
    rig.run("one", 1).await;
    // The first one's edits are tried again before the second starts.
    rig.run("two", 3).await;
    let turns = rig.logged().turns;
    assert_eq!(notes(&turns[0]), ["on x"]);
    assert_eq!(notes(&turns[1]), ["on x"]);
    rig.started("three").await;
    assert_eq!(notes(&rig.logged().turns[1]), ["on x", "on y"]);
}

// ------------------------------------------------------------- the log

/// The page and the disk say the same after another window drove the session.
#[tokio::test]
async fn a_page_learns_what_another_window_did() {
    let rig = Rig::new(EDIT).await;
    rig.run("one", 1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    let theirs = |id: &str, index| {
        let mut turn = rig.logged().turns.remove(0);
        (turn.id, turn.index) = (id.into(), index);
        turn.prompt = plain_prompt(id);
        SessionEvent::TurnStarted { turn }
    };
    rig.write_as_another(theirs("second", 1)).await;
    let opened = rig.handle.open(5, Box::new(TestPage::new())).await;
    let opened = opened.unwrap();
    assert_eq!(opened.turns.len(), 2, "a page opened now has all of it");
    assert_eq!(opened.seq, rig.logged().seq);
    assert_eq!(rig.page.count("turnStarted"), 2, "and the open one hears");

    rig.write_as_another(theirs("third", 2)).await;
    rig.started("four").await;
    let events = rig.page.events();
    let started = events.iter().filter_map(|(seq, event)| match event {
        SessionEvent::TurnStarted { turn } => Some((seq.unwrap(), turn.prompt.text.clone())),
        _ => None,
    });
    let (seqs, mut texts): (Vec<_>, Vec<_>) = started.unzip();
    // Its digest comes with a second line of the same turn.
    texts.dedup();
    assert_eq!(texts, ["one", "second", "third", "four"]);
    assert!(seqs.is_sorted());
}

#[tokio::test]
async fn a_power_cut_takes_no_message_and_no_end() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("two").await;
    rig.emit(tool("t", "done")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(2).await;
    let path = rig.root.path().join("s1").join("log.jsonl");
    let synced = super::super::super::log::SYNCED.lock().unwrap();
    let synced = synced.iter().filter(|(of, _)| *of == path);
    let synced: HashSet<u64> = synced.map(|(_, seq)| *seq).collect();
    let log = std::fs::read_to_string(&path).unwrap();
    let mut due = 0;
    for line in log.lines() {
        let line: Value = serde_json::from_str(line).unwrap();
        let kind = line["kind"].as_str().unwrap();
        let lasts = ["turnStarted", "turnEnded", "queueChanged"].contains(&kind);
        due += usize::from(lasts);
        let is = synced.contains(&line["seq"].as_u64().unwrap());
        assert_eq!(is, lasts, "{line}");
    }
    assert!(due >= 5, "{log}");
}

/// Windows only: elsewhere a lock doesn't keep the log from being written.
#[cfg(windows)]
#[tokio::test]
async fn a_queue_waits_after_a_line_that_wasnt_written() {
    for stops in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.later("two").await;
        if stops {
            rig.handle.stop().await.unwrap();
            rig.script.called("interrupt", 1).await;
            rig.host.armed(Timer::StopGrace).await;
        }
        rig.look().await;
        rig.script.hold("close");
        let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
        file.lock().unwrap();
        rig.emit(tool("t", "done")).await;
        rig.page.ended(1).await;
        file.unlock().unwrap();
        rig.script.called("close", 1).await;
        assert!(
            !rig.host.is_armed(Timer::StopGrace),
            "it is no later turn's"
        );
        // The user's next message, while the old process still ends, isn't written on top of
        // what the disk doesn't have.
        assert_eq!(rig.send("three").await, Sent::Queued);
        let logged = rig.logged();
        assert_eq!(logged.turns[0].outcome, Some(Outcome::Interrupted));
        assert_eq!(logged.paused, Some(Paused::Failed));
        rig.script.release("close");
        rig.asked(2).await;
        let texts: Vec<_> = rig
            .logged()
            .turns
            .into_iter()
            .map(|t| t.prompt.text)
            .collect();
        assert_eq!(texts, ["one", "three"]);
        assert_eq!(rig.logged().queue[0].prompt.text, "two");
    }
}

#[cfg(windows)]
#[tokio::test]
async fn nothing_starts_by_itself_after_a_line_that_wasnt_written() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("two").await;
    rig.look().await;
    let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
    file.lock().unwrap();
    rig.emit(tool("t", "done")).await;
    rig.page.ended(1).await;
    file.unlock().unwrap();
    rig.let_go().await;
    assert_eq!(rig.script.names(), ["open", "startTurn", "close"]);
    let shown = |event: &SessionEvent| match event {
        SessionEvent::QueueChanged { paused, .. } => *paused,
        _ => None,
    };
    let paused = rig.page.see("why it waits", 1, shown).await;
    assert_eq!(paused, Paused::Failed);
    rig.handle.queue(QueueOp::Resume).await.unwrap();
    rig.asked(2).await;
    assert_eq!(rig.logged().turns[0].outcome, Some(Outcome::Interrupted));
}

/// The worktree is there when the log refuses the line that names it.
#[cfg(windows)]
#[tokio::test]
async fn a_worktree_no_session_names_is_taken_away() {
    for stuck in [false, true] {
        let rig = Rig::new(PLAN).await;
        rig.started("plan it").await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(1).await;
        rig.page.phase(Phase::Idle).await;
        let folder = rig.root.path().join("w1").to_string_lossy().into_owned();
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.worktree.clone_from(&folder);
            world.move_gate = Some(Arc::clone(&gate));
            world.drop_error = stuck.then(|| "Another one is in it.".to_string());
        });
        let handle = rig.handle.clone();
        let from = "main".to_string();
        let editing = tokio::spawn(async move {
            let workspace = NewWorkspace::Worktree { from };
            handle.start_editing(workspace, None).await
        });
        let made = || rig.host.world.lock().unwrap().worktrees.pop();
        until(&rig.host.changed, "the worktree", made).await;
        let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
        // It can still be read: that is how the actor tells that no line names the worktree.
        file.lock_shared().unwrap();
        gate.add_permits(1);
        rig.page.see("the failure", 1, |event| {
            matches!(event, SessionEvent::PhaseChanged { detail: Some(d), .. } if d == "logFailed")
                .then_some(())
        })
        .await;
        file.unlock().unwrap();
        let error = editing.await.unwrap().unwrap_err().to_string();
        let dropped = rig.host.world(|world| world.dropped.clone());
        assert_eq!(dropped, std::slice::from_ref(&folder));
        let left = format!("The worktree made for it is still at {folder}: Another one is in it.");
        let told = error.split_once('\n').map(|(_, told)| told);
        assert_eq!(told, stuck.then_some(left.as_str()), "{error}");
        assert_eq!(rig.logged().record.workspace.path, "");
    }
}

/// Its command goes on in the background, and the user stops that while the plan is read.
#[tokio::test]
async fn a_plan_outlives_a_stop_of_what_runs_beside_it() {
    let rig = Rig::new(PLAN).await;
    let gate = Arc::new(Semaphore::new(0));
    let plan = Item::Plan {
        id: "p".into(),
        title: "P".into(),
        markdown: "m".into(),
        state: PlanState::Ready,
        missing_paths: Vec::new(),
    };
    rig.host.world(|world| {
        world.artifact = Some(plan);
        world.artifact_gate = Some(Arc::clone(&gate));
    });
    let turn = rig.started("plan it").await;
    rig.emit(tool("bg", "running")).await;
    rig.emit(text("m", "Title: P", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    let asked = || (!rig.host.world.lock().unwrap().answers.is_empty()).then_some(());
    until(&rig.host.changed, "the plan's reader", asked).await;
    rig.handle.stop().await.unwrap();
    rig.script.called("close", 1).await;
    // Its end reaches the actor before the plan does.
    let opened = rig.handle.open(9, Box::new(TestPage::new())).await;
    assert_eq!(opened.unwrap().turns[0].outcome, None);
    gate.add_permits(1);
    assert_eq!(rig.page.ended(1).await, (Outcome::Done, None));
    let logged = rig.logged();
    let items = &logged.turns[0].items;
    assert!(items.iter().any(|item| matches!(item, Item::Plan { .. })));
    let bg = status_of(&logged, &format!("{turn}/bg"));
    assert_eq!(bg, Some(ToolStatus::Stopped));
}

/// The log doesn't say that a checkpoint lacks a part, so only this run can make up for it.
#[tokio::test]
async fn work_that_ends_during_the_last_checkpoint_is_saved_before_the_end() {
    let rig = Rig::new(EDIT).await;
    let gate = rig.gate_checkpoints();
    rig.takes([commit("c1", "base"), commit("c2", "base")]);
    rig.started("one").await;
    rig.emit(tool("job", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.checkpoints_begun(1).await;
    // It stops with its connection, while the commit is being made.
    let handle = rig.handle.clone();
    let quit = tokio::spawn(async move { handle.shutdown().await });
    rig.script.called("close", 1).await;
    let stopped = |event: &SessionEvent| match event {
        SessionEvent::ItemUpserted { item, .. } if !is_running(item) => Some(()),
        _ => None,
    };
    rig.page.see("the stopped job", 1, stopped).await;
    gate.add_permits(2);
    tokio::time::timeout(HANG_GUARD, quit)
        .await
        .expect("the quit ends")
        .unwrap();
    assert_eq!(rig.measured().len(), 2);
    let session = rig.logged();
    assert!(!session.unsaved);
    assert!(matches!(
        &session.turns[0].checkpoint,
        Some(Checkpoint::Commit { hash, .. }) if hash == "c2"
    ));
}

/// They would show what was there before that turn, and call this one's old files its changes.
#[tokio::test]
async fn work_is_never_compared_with_the_files_another_turn_found() {
    let rig = Rig::new(EDIT).await;
    rig.takes([commit("c1", "base"), commit("c2", "base")]);
    rig.leaves_working("one", "bg", 1).await;
    rig.host.world(|world| world.mcp_error = Some("no".into()));
    let two = rig.handle.send(plain_prompt("two"), Delivery::Auto, None);
    assert_eq!(two.await.unwrap(), Sent::Started);
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.emit(tool("bg", "done")).await;
    rig.checkpoints_begun(2).await;
    let compared: Vec<_> = rig.host.world(|world| {
        let places = world.checkpointed.iter();
        let of = places.map(|place| (place.turn_index, place.guarded.is_some()));
        of.collect()
    });
    assert_eq!(compared, [(0, true), (0, false)]);
}

/// The files may have changed, and nobody will ever know. One turn says it for all in a row.
#[tokio::test]
async fn a_look_that_takes_too_long_is_said_once() {
    const SAID: &str =
        "GitDesktop couldn't check in time whether this turn changed files that can start programs.";
    let rig = Rig::new(EDIT).await;
    let compared = Taken {
        at_end: Some(Stamps::default()),
        ..commit("c", "base")
    };
    let too_long = Taken {
        is_unchecked: true,
        ..commit("c", "base")
    };
    rig.takes([
        // Its start isn't known.
        commit("c", "base"),
        too_long.clone(),
        compared,
        too_long,
    ]);
    let slow = |is_slow| rig.host.world(|world| world.looks_too_long = is_slow);
    slow(true);
    rig.run("one", 1).await;
    slow(false);
    for turn in 2..=4 {
        rig.run("more", turn).await;
    }
    let said: Vec<_> = rig.logged().turns.iter().map(notes).collect();
    assert_eq!(said, [vec![SAID], vec![], vec![], vec![SAID]]);

    // The turn says that it is off the branch.
    let rig = Rig::new(EDIT).await;
    rig.host.world(|world| world.looks_too_long = true);
    let off = Taken {
        is_elsewhere: true,
        ..commit("c", "base")
    };
    rig.takes([off]);
    rig.run("one", 1).await;
    assert_eq!(notes(&rig.logged().turns[0]), [""; 0]);
}

/// Its files were compared when it ended, so nothing about them is unknown.
#[tokio::test]
async fn a_turn_whose_work_was_refused_was_not_cut_off() {
    let rig = Rig::new(EDIT).await;
    rig.takes([refused("no")]);
    rig.run("one", 1).await;
    rig.handle.shutdown().await;
    let rig = rig.again().await;
    rig.started("two").await;
    assert_eq!(rig.measured().len(), 1, "it was tried again");
    let said = notes(&rig.logged().turns[0]);
    let closed = said.iter().filter(|text| text.contains("closed"));
    assert_eq!(closed.count(), 0, "{said:?}");
}

/// What the agent did first in it is measured from the last turn's end, when that is known.
#[tokio::test]
async fn a_slow_look_at_the_start_of_the_agents_own_turn() {
    let compared = Taken {
        at_end: Some(Stamps::default()),
        ..commit("c", "base")
    };
    for (first, said) in [(commit("c", "base"), 1), (compared, 0)] {
        let rig = Rig::new(EDIT).await;
        rig.takes([first, commit("d", "c")]);
        rig.run("one", 1).await;
        rig.host.world(|world| world.looks_too_long = true);
        rig.emit(cli_turn(None)).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.checkpointed(2).await;
        rig.page.phase(Phase::Idle).await;
        let turns = rig.logged().turns;
        assert_eq!(turns.len(), 2);
        assert_eq!(notes(&turns[0]), [""; 0]);
        let slow = notes(&turns[1]);
        assert_eq!(slow.len(), said, "{slow:?}");
        assert!(slow
            .iter()
            .all(|text| text.contains("couldn't check in time")));
    }
}

/// Beside a notice that names files nobody says that it isn't known whether there are any, and a
/// place nobody can find isn't a matter of time.
#[tokio::test]
async fn an_unchecked_turn_says_what_it_knows() {
    const LATE: &str =
        "GitDesktop couldn't check in time whether this turn changed files that can start programs.";
    const UNKNOWN: &str =
        "GitDesktop couldn't check whether this turn changed files that can start programs.";
    const MORE: &str =
        "GitDesktop couldn't check every file that can start programs, so there may be more.";
    const NAMED: &str =
        "This turn changed files that can start programs on your computer: \"package.json\".";
    let taken = |has_end: bool, changed: &[&str]| Taken {
        is_unchecked: true,
        at_end: has_end.then(Stamps::default),
        changed: changed.iter().map(|name| name.to_string()).collect(),
        ..commit("c", "base")
    };
    let some = ["package.json"];
    for (first, expected) in [
        (taken(false, &[]), vec![LATE]),
        (taken(true, &[]), vec![UNKNOWN]),
        (taken(false, &some), vec![NAMED, MORE]),
        (taken(true, &some), vec![NAMED, MORE]),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.takes([first]);
        rig.run("one", 1).await;
        assert_eq!(notes(&rig.logged().turns[0]), expected);
    }

    // An earlier turn in the row said it already, and no later one says it again in any words.
    let rig = Rig::new(EDIT).await;
    rig.takes([
        taken(false, &[]),
        taken(false, &[]),
        taken(true, &[]),
        taken(false, &some),
    ]);
    for turn in 1..=4 {
        rig.run("more", turn).await;
    }
    let said: Vec<_> = rig.logged().turns.iter().map(notes).collect();
    assert_eq!(said, [vec![LATE], vec![], vec![], vec![NAMED]]);

    // What background work of the turn left is saved later, and names one.
    let rig = Rig::new(EDIT).await;
    rig.takes([taken(false, &[]), taken(false, &some), taken(false, &some)]);
    rig.leaves_working("one", "bg", 1).await;
    assert_eq!(notes(&rig.logged().turns[0]), [LATE]);
    rig.emit(tool("bg", "done")).await;
    rig.page.checkpointed(2).await;
    rig.look().await;
    assert_eq!(notes(&rig.logged().turns[0]), [MORE, NAMED]);
}

/// The rest of the look counts, and the note comes once for all turns in a row.
#[tokio::test]
async fn a_look_that_missed_a_part_is_said_once() {
    let rig = Rig::new(EDIT).await;
    let compared = |is_unchecked| Taken {
        at_end: Some(Stamps::default()),
        is_unchecked,
        ..commit("c", "base")
    };
    rig.takes([true, true, false, true].map(compared));
    for turn in 1..=4 {
        rig.run("more", turn).await;
    }
    let turns = rig.logged().turns;
    let said: Vec<_> = turns.iter().map(|turn| notes(turn).len()).collect();
    assert_eq!(said, [1, 0, 0, 1]);
}

fn leaves(names: &[&str]) -> Taken {
    let names = names.iter().map(|name| name.to_string());
    commit("c", "base").leaving_out(names.collect())
}

/// By the files and not by the words, which name only five.
#[tokio::test]
async fn a_file_git_cant_save_is_said_again_once_it_was_gone() {
    let many = |last: &str| leaves(&["a.", "b.", "c.", "d.", "e.", last]);
    let rig = Rig::new(EDIT).await;
    let steps = [
        (leaves(&["aux"]), 1),
        (leaves(&["aux"]), 0),
        (leaves(&[]), 0),
        (leaves(&["aux"]), 1),
        (many("f."), 1),
        (many("f."), 0),
        (many("g."), 1),
        (leaves(&["g."]), 0),
    ];
    rig.takes(steps.iter().map(|(taken, _)| taken.clone()));
    for turn in 1..=steps.len() {
        rig.run("more", turn).await;
    }
    let expected = steps.map(|(_, said)| said);
    let of = |turn: &Turn| {
        notes(turn)
            .iter()
            .filter(|text| text.contains("git can't save"))
            .count()
    };
    let said: Vec<_> = rig.logged().turns.iter().map(of).collect();
    assert_eq!(said, expected);

    // A checkpoint that was refused says nothing of the file, and is tried again.
    let rig = Rig::new(EDIT).await;
    rig.takes([
        leaves(&["aux"]),
        refused("no"),
        leaves(&["aux"]),
        leaves(&["aux"]),
    ]);
    for (turn, checkpoints) in [(1, 1), (2, 2), (3, 4)] {
        rig.run("more", checkpoints).await;
        assert_eq!(
            rig.logged().turns.iter().map(of).sum::<usize>(),
            1,
            "{turn}"
        );
    }
    // Nor is it said again by the next run of the app.
    rig.handle.shutdown().await;
    let rig = rig.again().await;
    rig.takes([leaves(&["aux"]), leaves(&[]), leaves(&["aux"])]);
    for (turn, said) in [(1, 1), (2, 1), (3, 2)] {
        rig.run("more", turn).await;
        assert_eq!(
            rig.logged().turns.iter().map(of).sum::<usize>(),
            said,
            "{turn}"
        );
    }
}
