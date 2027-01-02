//! What the manager asks of a session, and what it is told.

use super::*;

impl Rig {
    fn ended(&self) -> Vec<usize> {
        self.host
            .world(|world| world.ended.iter().map(|(_, launches)| *launches).collect())
    }
}

/// The files of a launch hold secrets, and the next launch writes its own.
#[tokio::test]
async fn a_launch_is_forgotten_once_its_connection_has_closed() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    assert_eq!(rig.ended(), Vec::<usize>::new());
    rig.script.set_applied(Applied::Reopen);
    rig.configure(json!({ "model": "other" })).await.unwrap();
    rig.started("two").await;
    assert_eq!(rig.ended(), [1], "before the second launch");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    assert_eq!(rig.ended(), [1, 2]);
    rig.script.fail("open", "no way in");
    rig.send("three").await;
    assert_eq!(rig.page.ended(3).await.0, Outcome::Failed);
    assert_eq!(rig.ended(), [1, 2, 3], "one that never opened too");
}

#[tokio::test]
async fn a_lent_session_does_nothing_until_it_is_given_back() {
    let rig = Rig::new(EDIT).await;
    let lend = || async {
        let lent = tokio::time::timeout(HANG_GUARD, rig.handle.lend(false));
        lent.await.expect("an answer")
    };
    rig.started("First words").await;
    assert!(lend().await.is_err(), "a turn runs");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    let lent = lend().await.unwrap();
    assert_eq!(first_prompt(&rig.logged().turns), "First words");
    assert_eq!(lent.head, "base");
    assert_eq!(rig.script.names().last(), Some(&"close"));
    assert!(DriverLock::probe(&rig.root.path().join("s1")).await);
    assert!(lend().await.is_err(), "once at a time");
    let sent = rig
        .handle
        .send(plain_prompt("Me too"), Delivery::Auto, None);
    assert!(sent.await.is_err());
    let patch = SessionPatch {
        kept: Some(true),
        ..SessionPatch::default()
    };
    rig.handle.give_back(patch).await.unwrap();
    rig.let_go().await;
    assert!(rig.logged().record.kept);

    let lent = lend().await.unwrap();
    assert!(lent.record.kept);
    rig.handle.shutdown().await;
    assert!(rig.handle.give_back(SessionPatch::default()).await.is_err());
}

const HAS_ITS_BRANCH: &str = "GitDesktop is changing this session's branch. Try again in a moment.";

impl Rig {
    async fn borrow(&self, saves: bool) -> AppResult<Borrowed> {
        let borrowed = tokio::time::timeout(HANG_GUARD, self.handle.borrow(saves));
        borrowed.await.expect("an answer")
    }

    fn saves(&self) -> Vec<bool> {
        self.host
            .world(|world| world.checkpointed.iter().map(|at| at.settles).collect())
    }
}

/// A command that names the branch must not end what the agent left running.
#[tokio::test]
async fn a_borrowed_session_goes_on_with_what_runs_in_the_background() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("First words").await;
    let still = "The agent is still working. Stop it first.";
    assert_eq!(rig.borrow(true).await.unwrap_err().to_string(), still);
    rig.emit(tool("bg", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;

    let borrowed = rig.borrow(true).await.unwrap();
    assert_eq!(borrowed.lent.head, "base");
    assert_eq!(rig.saves(), [true], "it may be in the middle of a file");
    rig.page.phase(Phase::Committing).await;
    let refused = |refused: AppError| {
        let AppError::AgentSession { code, message } = refused else {
            panic!("{refused}");
        };
        assert_eq!(code, AgentSessionRefusal::Running);
        assert_eq!(message, HAS_ITS_BRANCH);
    };
    let handle = &rig.handle;
    let sent = handle.send(plain_prompt("Me too"), Delivery::Auto, None);
    refused(sent.await.unwrap_err());
    refused(handle.rewind(None, false).await.unwrap_err());
    refused(handle.fork(Some(first)).await.unwrap_err());
    refused(rig.borrow(false).await.unwrap_err());
    refused(handle.lend(false).await.unwrap_err());
    // What changes no folder goes on.
    rig.configure(json!({ "pinned": true })).await.unwrap();
    assert!(!rig.script.names().contains(&"close"));
    assert!(rig.page.phases().last() == Some(&Phase::Committing));

    handle.give_back(SessionPatch::default()).await.unwrap();
    rig.started("two").await;
    assert!(!rig.script.names().contains(&"close"));
}

/// Whoever gave it back goes by its row and its phase right after the answer.
#[tokio::test]
async fn a_session_that_is_given_back_is_idle_before_the_answer() {
    for (lends, is_refused) in [(true, true), (true, false), (false, true), (false, false)] {
        let case = format!("lent: {lends}, one refused meanwhile: {is_refused}");
        let rig = Rig::new(EDIT).await;
        let page = TestPage::new();
        let answered = Arc::new(Mutex::new(None::<oneshot::Receiver<AppResult<()>>>));
        let (tells, mut told) = mpsc::unbounded_channel();
        let (asked, shown) = (Arc::clone(&answered), page.clone());
        let tell = Box::new(move |news| {
            let News::Standing(standing) = news else {
                return;
            };
            // The first news after it was given back; the lock's end comes as another.
            let Some(mut answer) = asked.lock().unwrap().take() else {
                return;
            };
            let is_first = matches!(answer.try_recv(), Err(oneshot::error::TryRecvError::Empty));
            let row = standing.summary;
            let last = shown.phases().last().copied();
            let _ = tells.send(((is_first, row.phase, last, row.kept), answer));
        });
        let dir = rig.root.path().join("s1");
        let can = Some(fake::capabilities());
        let (_lends, lent) = watch::channel(LentFolders::default());
        let handle = spawn(Arc::clone(&rig.host), dir, None, can, lent, tell).unwrap();
        handle.open(1, Box::new(page.clone())).await.unwrap();
        let taken = async {
            match lends {
                true => handle.lend(false).await.map(|_| None),
                false => handle.borrow(false).await.map(Some),
            }
        };
        let taken = tokio::time::timeout(HANG_GUARD, taken).await;
        // Dropped, a borrowed one would be free by itself.
        let _borrowed = taken.expect("an answer").unwrap();
        page.phase(Phase::Committing).await;
        if is_refused {
            let sent = handle.send(plain_prompt("Me too"), Delivery::Auto, None);
            assert!(sent.await.is_err(), "{case}");
        } else {
            let named = SessionPatch {
                title: Some("named".into()),
                ..SessionPatch::default()
            };
            handle.note(named).await.unwrap();
        }

        let (answer, receiver) = oneshot::channel();
        *answered.lock().unwrap() = Some(receiver);
        let patch = Box::new(SessionPatch {
            kept: (!is_refused).then_some(true),
            ..SessionPatch::default()
        });
        let note = Command::Note {
            patch,
            gives_back: true,
            answer,
        };
        assert!(handle.commands.send(note).await.is_ok());
        let first = tokio::time::timeout(HANG_GUARD, told.recv()).await;
        let (first, answer) = first.expect("it is told").unwrap();
        let idle = (true, Phase::Idle, Some(Phase::Idle), !is_refused);
        assert_eq!(first, idle, "{case}");
        let answer = tokio::time::timeout(HANG_GUARD, answer).await;
        answer.expect("it is answered").unwrap().unwrap();
    }
}

/// A turn that the CLI begins by itself goes on beside it, and leaves a rename alone.
#[tokio::test]
async fn a_turn_beside_a_borrowed_session_settles_no_rename() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;
    assert!(rig.host.is_armed(Timer::IdleClose));
    let borrowed = rig.borrow(true).await.unwrap();
    rig.page.phase(Phase::Committing).await;
    assert!(!rig.host.is_armed(Timer::IdleClose));
    rig.emit(DriverEvent::TurnStarted {
        prompt: None,
        steer_ids: Vec::new(),
    })
    .await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    assert_eq!(rig.saves(), [true, false]);
    rig.page.phase(Phase::Committing).await;
    drop(borrowed);
    rig.page.phase(Phase::Idle).await;
    assert!(rig.host.is_armed(Timer::IdleClose));
}

/// Nobody gives back what a command had that was dropped, whenever that was.
#[tokio::test]
async fn a_borrowed_session_is_free_once_the_command_is_gone() {
    #[derive(Debug)]
    enum Gone {
        WhileItIsSaved,
        BeforeTheAnswerIsRead,
        AfterIt,
    }
    for gone in [
        Gone::WhileItIsSaved,
        Gone::BeforeTheAnswerIsRead,
        Gone::AfterIt,
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.handle.shutdown().await;
        let Rig { root, script, .. } = rig;
        // The turn was cut off, so its files are still to be saved.
        let rig = Rig::over(root, script).await;
        let gate = rig.gate_checkpoints();
        let mut asking = Box::pin(rig.handle.borrow(true));
        tokio::select! {
            biased;
            _ = &mut asking => panic!("nothing is saved yet"),
            () = rig.checkpoints_begun(1) => {}
        }
        rig.host.world(|world| world.checkpoint_gate = None);
        match gone {
            Gone::WhileItIsSaved => {
                drop(asking);
                gate.add_permits(1);
            }
            Gone::BeforeTheAnswerIsRead => {
                gate.add_permits(1);
                rig.page.checkpointed(1).await;
                // By then the answer is out, and nobody has taken it.
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert_eq!(rig.page.phases().last(), Some(&Phase::Committing));
                drop(asking);
            }
            Gone::AfterIt => {
                gate.add_permits(1);
                let borrowed = tokio::time::timeout(HANG_GUARD, asking).await;
                drop(borrowed.expect("an answer").unwrap());
            }
        }
        assert_eq!(rig.saves(), [false], "{gone:?}");
        rig.page.phase(Phase::Idle).await;
        rig.started("two").await;
    }
}

/// The commit that a session is kept as is named after the first message that wasn't blocked.
#[tokio::test]
async fn a_blocked_message_names_no_commit() {
    for (next, first_prompt, subject) in [
        (Some("Second words"), "Second words", "Second words"),
        (None, "", "Agent session"),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.ends_held_back(plain_prompt("First words"), 1).await;
        if let Some(next) = next {
            rig.started(next).await;
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.checkpointed(2).await;
            rig.page.phase(Phase::Idle).await;
        }
        let first = super::first_prompt(&rig.logged().turns);
        assert_eq!(first, first_prompt);
        // As the manager names it.
        let named = checkpoint::subject(&first, "Agent session");
        assert_eq!(named, subject);
    }
}

/// The words GitDesktop sends for a turn that was cut off are nobody's message.
#[tokio::test]
async fn going_on_after_a_blocked_message_names_no_commit() {
    let rig = Rig::new(EDIT).await;
    rig.started("First words").await;
    for event in held_back(Outcome::Interrupted) {
        rig.emit(event).await;
    }
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    rig.handle.go_on().await.unwrap();
    rig.asked(2).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    assert_eq!(first_prompt(&rig.logged().turns), "");
}

/// The page keeps the text when the change is refused, and drops it when it isn't.
#[tokio::test]
async fn a_message_that_has_left_the_queue_cant_be_changed() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("two").await;
    let id = rig.logged().queue[0].id.clone();
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(2).await;

    let draft = rig.root.path().join("drafts/d1");
    std::fs::create_dir_all(&draft).unwrap();
    std::fs::write(draft.join("f1"), "data").unwrap();
    rig.host
        .world(|world| world.drafts = rig.root.path().join("drafts"));
    let mut prompt = plain_prompt("two, better");
    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 4 });
    prompt.attachments = vec![serde_json::from_value(file).unwrap()];
    let edit = QueueOp::Edit {
        id: id.clone(),
        prompt,
        draft_id: Some("d1".into()),
    };
    let refused = rig.handle.queue(edit).await.unwrap_err().to_string();
    assert_eq!(refused, "That message has already been sent.");
    assert!(draft.join("f1").exists(), "its files stay with the draft");
    for quiet in [
        QueueOp::SendNow { id: id.clone() },
        QueueOp::Remove { id: id.clone() },
        QueueOp::Move {
            id,
            before_id: None,
        },
    ] {
        rig.handle.queue(quiet).await.unwrap();
    }
}
