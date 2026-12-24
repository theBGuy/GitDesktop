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
    assert_eq!(lent.first_prompt, "First words");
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
