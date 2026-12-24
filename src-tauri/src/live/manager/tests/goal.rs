//! A goal as the list and a new session know it. What it does is the actor's (`actor/tests/goal.rs`).

use super::*;
use crate::live::contract::{GoalState, GoalWhy};

fn set(text: &str) -> ConfigurePatch {
    let goal = json!({ "goal": { "text": text, "state": "active" } });
    serde_json::from_value(goal).unwrap()
}

#[tokio::test]
async fn a_session_can_be_made_with_a_goal() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.started(json!({ "goal": true })).await;
    let logged = rig.logged(&id);
    let goal = logged.record.goal.unwrap();
    assert_eq!(goal.text, "Do it\nplease");
    assert_eq!((goal.state, goal.from), (GoalState::Active, 0));
    // One turn, and it carries the goal.
    assert_eq!(logged.turns.len(), 1);
    assert_eq!(logged.turns[0].prompt.text, "Do it\nplease");
    let blocks = &logged.turns[0].prompt.context;
    assert!(matches!(blocks[..], [ContextBlock::Goal { .. }]));
    let row = rig
        .page
        .row(&id, "its goal", |row| row.goal.is_some())
        .await;
    assert_eq!(row.goal.unwrap().turn, 1);

    script.emit(said("m1", "GOAL NOT MET: more")).await;
    script.emit(done()).await;
    script.called("startTurn", 2).await;
    script.emit(said("m2", "GOAL MET")).await;
    script.emit(done()).await;
    let row = rig
        .page
        .row(&id, "the end", |row| row.phase == Phase::Idle)
        .await;
    let goal = row.goal.unwrap();
    assert_eq!((goal.state, goal.turn), (GoalState::Met, 2));
    let idle = rig.page.rows(&id);
    let idle = idle.iter().filter(|row| row.phase == Phase::Idle);
    assert!(idle
        .clone()
        .all(|row| row.goal.as_ref().unwrap().state == GoalState::Met));
}

#[tokio::test]
async fn a_session_that_cant_have_a_goal_isnt_made() {
    let rig = Rig::new().await.watched().await;
    let mut at_plan = plan();
    at_plan["goal"] = json!(true);
    for (change, expected) in [
        (at_plan, "needs Edit"),
        (
            json!({ "goal": true, "groupId": "g" }),
            "works with one agent",
        ),
        (
            json!({ "goal": true, "prompt": prompt(" ") }),
            "has to be true",
        ),
    ] {
        let refused = why(rig.manager.create(rig.input(change)).await);
        assert!(refused.contains(expected), "{refused}");
    }
    assert!(!rig.root.path().join("worktrees").exists());
    assert_eq!(rig.page.kinds(), ["all"]);
}

/// The change alone starts its first turn, so a session at rest gets its actor.
#[tokio::test]
async fn a_goal_wakes_a_session_at_rest() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    rig.shut_down().await;
    let next = rig.another().watched().await;
    next.manager.configure(&id, set("All green")).await.unwrap();
    let script = next.host.script(&id).await;
    script.called("startTurn", 1).await;
    assert_eq!(next.logged(&id).turns[1].prompt.text, "All green");
}

/// What another window reads in the log between two of its turns, and after that one is gone.
#[tokio::test]
async fn between_two_turns_the_row_says_that_it_goes_on() {
    let rig = Rig::plain();
    let dir = rig.dir("s1");
    std::fs::create_dir_all(&dir).unwrap();
    let turn = json!({
        "id": "t0", "index": 0, "startedAt": 5, "endedAt": 6, "trigger": "user",
        "prompt": prompt("Work"), "agent": "claude", "model": "", "effort": "", "access": "edit",
        "permission": "editFreely", "outcome": "done", "items": [],
    });
    let turn = json!({ "kind": "turnStarted", "turn": turn });
    let change = json!({
        "access": "edit",
        "workspace": { "mode": "checkout", "path": rig.repo, "branch": "", "base": "" },
        "goal": { "text": "g", "state": "active", "since": 1, "from": 0, "maxTurns": 10 },
    });
    write_session(&dir, change, &[serde_json::from_value(turn).unwrap()]);

    let held = DriverLock::acquire(&dir).await.unwrap().unwrap();
    let rig = rig.watched().await;
    let row = rig.page.rows("s1").pop().unwrap();
    assert!(row.held_elsewhere);
    assert_eq!(row.phase, Phase::Committing);
    assert_eq!(row.goal.unwrap().state, GoalState::Active);

    drop(held);
    rig.host.look();
    let row = rig
        .page
        .row("s1", "the free session", |row| !row.held_elsewhere)
        .await;
    assert_eq!(row.phase, Phase::Idle);
    assert_eq!(row.goal.unwrap().why, Some(GoalWhy::Restart));
    // Shown so, not written: that is its next owner's.
    let goal = rig.logged("s1").record.goal.unwrap();
    assert_eq!(goal.state, GoalState::Active);
}
