//! Side chats that come up, or go, while their session is put away.

use super::end::{asked, folder_of, side_chat};
use super::*;
use std::pin::Pin;

use crate::git::worktree::BranchCleanup;
use crate::live::contract::ForkInput;

type Asking = Pin<Box<dyn Future<Output = AppResult<String>> + Send>>;

fn beside(id: &str, question: Option<&str>) -> ForkInput {
    let mut input = json!({ "id": id, "as": "side", "workspace": { "mode": "share" } });
    if let Some(question) = question {
        input["prompt"] = prompt(question);
    }
    serde_json::from_value(input).unwrap()
}

/// Asks beside the session `id`. It has asked the session already and waits for the look at the
/// folders, which the test holds.
async fn asking(rig: &Rig, id: &str) -> Asking {
    making(rig, beside(id, Some("Why?"))).await
}

async fn making(rig: &Rig, input: ForkInput) -> Asking {
    let manager = rig.manager.clone();
    let mut asking: Asking = Box::pin(async move { manager.fork(input).await });
    tokio::select! {
        asked = &mut asking => panic!("it didn't wait: {asked:?}"),
        () = tokio::time::sleep(Duration::from_millis(200)) => {}
    }
    asking
}

async fn finish(rig: &Rig, id: &str, script: &Script) {
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    rig.page.row(id, "its end", idle).await;
}

/// A side chat whose connection is still open, so that putting it away takes until the test
/// releases `close`.
pub(super) async fn resting(rig: &Rig, id: &str) -> (String, Script) {
    let side = side_chat(rig, id).await;
    let script = asked(rig, &side, "What is it?").await;
    finish(rig, &side, &script).await;
    script.hold("close");
    (side, script)
}

/// Waits until no window runs the session.
pub(super) async fn is_free(rig: &Rig, id: &str) {
    guarded("the lock", async {
        while DriverLock::probe(&rig.dir(id)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
}

fn is_alone(rig: &Rig, ids: &[&String]) {
    let mut listed: Vec<_> = rig.manager.list().standings();
    let mut expected: Vec<_> = ids.iter().map(|id| id.to_string()).collect();
    listed.sort_by(|a, b| a.summary.id.cmp(&b.summary.id));
    expected.sort();
    let listed: Vec<_> = listed.into_iter().map(|one| one.summary.id).collect();
    assert_eq!(listed, expected);
    let folders = std::fs::read_dir(rig.root.path().join("sessions")).unwrap();
    assert_eq!(folders.count(), ids.len(), "a folder is left");
}

#[tokio::test]
async fn a_side_chat_whose_session_went_meanwhile_isnt_made() {
    let question = Some("Why?");
    for (how, question) in [
        ("discard", question),
        ("keep", question),
        ("remove", question),
        ("discard", None),
        ("keep", None),
    ] {
        let rig = Rig::new().await.watched().await;
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let held = rig.manager.0.folders.lock().await;
        let asking = making(&rig, beside(&id, question)).await;
        let expected = match how {
            "discard" => {
                rig.manager.discard(&id, None, None).await.unwrap();
                AgentSessionRefusal::UnknownSession
            }
            "remove" => {
                rig.manager.keep(&id, false, None).await.unwrap();
                rig.manager.remove(&id).await.unwrap();
                AgentSessionRefusal::UnknownSession
            }
            _ => {
                rig.manager.keep(&id, false, None).await.unwrap();
                AgentSessionRefusal::Kept
            }
        };
        drop(held);
        let refused = guarded("the refusal", asking).await;
        assert_eq!(code(refused), expected, "{how}");
        match how {
            "keep" => is_alone(&rig, &[&id]),
            _ => is_alone(&rig, &[]),
        }
    }
}

/// A plan session, which has no folder that would hold a chat up.
#[tokio::test]
async fn a_side_chat_whose_session_is_being_put_away_isnt_made() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.finished(plan(), "").await;
    let held = rig.manager.0.folders.lock().await;
    let asking = asking(&rig, &id).await;
    script.hold("close");
    let (manager, of) = (rig.manager.clone(), id.clone());
    let discarding = tokio::spawn(async move { manager.discard(&of, None, None).await });
    script.called("close", 1).await;
    drop(held);
    let refused = guarded("the refusal", asking).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    is_alone(&rig, &[&id]);
    script.release("close");
    let discarded = guarded("the discard", discarding).await.unwrap();
    assert_eq!(discarded.unwrap(), None);
    is_alone(&rig, &[]);
}

#[tokio::test]
async fn a_discard_sees_the_side_chat_that_came_up_meanwhile() {
    for works in [true, false] {
        let rig = Rig::plain().watched().await;
        let (id, _) = rig.finished(plan(), "").await;
        // The first look finds this one alone.
        let (first, closing) = resting(&rig, &id).await;
        let held = rig.manager.0.folders.lock().await;
        let asking = asking(&rig, &id).await;
        let (manager, of) = (rig.manager.clone(), id.clone());
        let discarding = tokio::spawn(async move { manager.discard(&of, None, None).await });
        closing.called("close", 1).await;
        drop(held);
        let late = guarded("the side chat", asking).await.unwrap();
        let script = rig.host.script(&late).await;
        script.called("startTurn", 1).await;
        if !works {
            finish(&rig, &late, &script).await;
        }
        closing.release("close");
        let discarded = guarded("the discard", discarding).await.unwrap();
        if !works {
            assert_eq!(discarded.unwrap(), None);
            is_alone(&rig, &[]);
            continue;
        }
        let refused = why(discarded);
        assert!(
            refused.contains("\"Why?\", a side chat of this session, is still working"),
            "{refused}"
        );
        is_alone(&rig, &[&id, &first, &late]);
        finish(&rig, &late, &script).await;
        for of_use in [&id, &first] {
            asked(&rig, of_use, "And now?").await;
        }
    }
}

/// In this window the folder that is going holds a new chat up. Another one doesn't know of it.
#[tokio::test]
async fn a_keep_sees_the_side_chat_that_came_up_meanwhile() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let (_, closing) = resting(&rig, &id).await;
    let let_go = || async {
        guarded("the lock", async {
            while DriverLock::probe(&rig.dir(&id)).await {
                tokio::task::yield_now().await;
            }
        })
        .await;
    };
    rig.manager
        .handle(&id)
        .await
        .unwrap()
        .leave()
        .await
        .unwrap();
    let_go().await;
    let other = rig.another().watched().await;
    let (manager, of) = (rig.manager.clone(), id.clone());
    let keeping = tokio::spawn(async move { manager.keep(&of, false, None).await });
    closing.called("close", 1).await;
    let late = side_chat(&other, &id).await;
    let script = asked(&other, &late, "Why?").await;
    let_go().await;
    closing.release("close");
    let refused = guarded("the keep", keeping).await.unwrap();
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    let record = rig.logged(&id).record;
    assert!(!record.kept && record.removing_since.is_none());
    assert!(Path::new(&folder.path).join("b.txt").exists());

    finish(&other, &late, &script).await;
    other
        .manager
        .handle(&late)
        .await
        .unwrap()
        .leave()
        .await
        .unwrap();
    guarded("the chat's lock", async {
        while DriverLock::probe(&rig.dir(&late)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
    rig.manager.keep(&id, false, None).await.unwrap();
}

/// Another window finds a new chat by its log alone. So one that was told that its session stays
/// before it had one could be made beside a session that is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_side_chat_another_window_makes_never_outlives_its_session() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let leave = rig.manager.handle(&id).await.unwrap();
    leave.leave().await.unwrap();
    let let_go = || async {
        guarded("the lock", async {
            while DriverLock::probe(&rig.dir(&id)).await {
                tokio::task::yield_now().await;
            }
        })
        .await;
    };
    let_go().await;
    let other = rig.another().watched().await;
    let ((there, is_there), (go, goes)) = (mpsc::channel(), mpsc::channel());
    other
        .host
        .world(|world| world.draft_gate = Some((there, goes)));
    let input = ForkInput {
        draft_id: Some("d1".into()),
        ..beside(&id, Some("Why?"))
    };
    let manager = other.manager.clone();
    let making = tokio::spawn(async move { manager.fork(input).await });
    let waits = tokio::task::spawn_blocking(move || is_there.recv_timeout(HANG_GUARD));
    waits.await.unwrap().unwrap();
    let_go().await;
    assert_eq!(rig.manager.discard(&id, None, None).await.unwrap(), None);
    go.send(()).unwrap();
    let made = guarded("the side chat", making).await.unwrap();
    assert_eq!(code(made), AgentSessionRefusal::UnknownSession);
    let folders = std::fs::read_dir(rig.root.path().join("sessions")).unwrap();
    assert_eq!(folders.count(), 0, "a chat without its session");
}

#[tokio::test]
async fn a_side_chat_that_is_gone_holds_nothing_up() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let (first, closing) = resting(&rig, &id).await;
    // They are lent in this order, so this one is looked for last.
    let last = loop {
        let one = side_chat(&rig, &id).await;
        if one > first {
            break one;
        }
        rig.manager.discard(&one, None, None).await.unwrap();
    };
    let other = rig.another().watched().await;
    let (manager, of) = (rig.manager.clone(), id.clone());
    let discarding = tokio::spawn(async move { manager.discard(&of, None, None).await });
    closing.called("close", 1).await;
    other.manager.discard(&last, None, None).await.unwrap();
    closing.release("close");
    let discarded = guarded("the discard", discarding).await.unwrap();
    assert_eq!(discarded.unwrap(), None);
    is_alone(&rig, &[]);
}

/// Nobody finds a side chat without its session, so they are of use again together.
#[tokio::test]
async fn a_discard_that_git_refuses_gives_the_side_chats_back() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let side = side_chat(&rig, &id).await;
    let (here, away) = (
        rig.root.path().join("repo/.git"),
        rig.root.path().join("git"),
    );
    std::fs::rename(&here, &away).unwrap();
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    std::fs::rename(&away, &here).unwrap();
    assert!(Path::new(&folder.path).join("b.txt").exists());
    let script = asked(&rig, &side, "What is it?").await;
    finish(&rig, &side, &script).await;
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    is_alone(&rig, &[]);
}

#[tokio::test]
async fn a_side_chat_that_cant_be_erased_gives_the_rest_back() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let mut sides = Vec::new();
    for _ in 0..3 {
        sides.push(side_chat(&rig, &id).await);
    }
    sides.sort();
    rig.host.world(|world| world.stuck = Some(sides[1].clone()));
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    rig.host.world(|world| world.stuck = None);
    let log = rig.dir(&sides[1]).join("log.jsonl");
    std::fs::remove_dir_all(&log).unwrap();
    std::fs::rename(log.with_extension("away"), &log).unwrap();
    is_alone(&rig, &[&id, &sides[1], &sides[2]]);
    for of_use in [&sides[2], &id] {
        let script = asked(&rig, of_use, "Still there?").await;
        finish(&rig, of_use, &script).await;
    }
    assert_eq!(rig.manager.discard(&id, None, None).await.unwrap(), None);
    is_alone(&rig, &[]);
}

/// It hangs on the one between them, which would lead nowhere without it.
#[tokio::test]
async fn a_side_chat_of_a_side_chat_doesnt_go_along() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let side = side_chat(&rig, &id).await;
    let script = asked(&rig, &side, "What is it?").await;
    finish(&rig, &side, &script).await;
    let below = side_chat(&rig, &side).await;
    let refused = why(rig.manager.discard(&id, None, None).await);
    assert!(refused.contains("uses this session's folder"), "{refused}");
    is_alone(&rig, &[&id, &side, &below]);
    rig.manager.discard(&side, None, None).await.unwrap();
    is_alone(&rig, &[&id]);
}

// ------------------------------------------------------------- who a row names

#[tokio::test]
async fn a_row_names_the_agent_that_works_while_another_one_is_picked() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.started(plan()).await;
    let pick = |agent: &str| {
        let patch = serde_json::from_value(json!({ "agent": agent })).unwrap();
        rig.manager.configure(&id, patch)
    };
    let row = rig
        .page
        .row(&id, "running", |row| row.phase == Phase::Running);
    assert_eq!(row.await.working_agent, None, "it is the picked one");
    pick("codex").await.unwrap();
    let picked = |row: &SessionSummary| row.agent == Agent::Codex;
    let row = rig.page.row(&id, "the other agent", picked).await;
    assert_eq!(row.working_agent, Some(Agent::Claude));

    let request = json!({ "type": "question", "id": "q", "turnId": "", "at": 1,
        "blocking": false, "questions": [] });
    let request = driver(json!({ "kind": "request", "request": request }));
    script.emit(request).await;
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    let row = rig.page.row(&id, "its end", idle).await;
    assert_eq!(row.questions, 1);
    assert_eq!(
        row.working_agent,
        Some(Agent::Claude),
        "its question is open"
    );
    let asked = rig.logged(&id).requests[0].id().unwrap().to_string();
    rig.manager.reply(&id, asked, Reply::Skip).await.unwrap();
    let answered = |row: &SessionSummary| row.questions == 0;
    let row = rig.page.row(&id, "the answer", answered).await;
    assert_eq!((row.agent, row.working_agent), (Agent::Codex, None));
}

/// Also while its changes are saved, a stop is under way or something it started still runs.
#[tokio::test]
async fn a_row_names_the_agent_that_worked_until_the_session_is_at_rest() {
    for stops in [false, true] {
        let rig = Rig::new().await.watched().await;
        let (id, script) = rig.started(json!({})).await;
        let patch = serde_json::from_value(json!({ "agent": "codex" })).unwrap();
        rig.manager.configure(&id, patch).await.unwrap();
        let folder = folder_of(&rig, &id).await;
        std::fs::write(Path::new(&folder.path).join("b.txt"), "new\n").unwrap();
        let mut during = Phase::Committing;
        if stops {
            rig.manager.stop(&id).await.unwrap();
            during = Phase::Stopping;
        } else {
            script.emit(tool("job", "running")).await;
        }
        script.emit(done()).await;
        let ended = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
        let row = rig.page.row(&id, "its end", ended).await;
        assert_eq!(row.background, !stops);
        if !stops {
            script.emit(tool("job", "done")).await;
            let rests = |row: &SessionSummary| row.phase == Phase::Idle && !row.background;
            rig.page.row(&id, "its rest", rests).await;
        }
        let rows = rig.page.rows(&id).into_iter();
        let rows: Vec<_> = rows.filter(|row| row.agent == Agent::Codex).collect();
        let saves = |row: &&SessionSummary| row.phase == during && row.last.is_some();
        assert!(rows.iter().any(|row| saves(&row)), "{during:?}");
        for row in rows {
            let works = row.phase != Phase::Idle || row.background;
            let what = (row.phase, row.background, row.last.is_some());
            let named = works.then_some(Agent::Claude);
            assert_eq!(row.working_agent, named, "{what:?}");
        }
    }
}

// ------------------------------------------------------------- what it is told to be

#[test]
fn a_side_chat_gets_its_own_instructions() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const PASSED: &str = "what it is there for is passed on";
    let host = Scan::of_fn("host.rs", include_str!("../host.rs"), "instructions");
    let prompts = include_str!("../../prompts.rs");
    let prompts = Scan::of_fn("prompts.rs", prompts, "instructions_for");
    for (scan, callee) in [(&host, "instructions_for"), (&prompts, "base_text")] {
        let check = |scan: &Scan| {
            let calls = scan.calls(callee);
            let last = calls.first().and_then(|call| call.last_arg());
            let is_passed = last.is_some_and(|last| last.is("role"));
            first_failing(&[(calls.len() == 1 && is_passed, PASSED)])
        };
        assert_eq!(check(scan), Ok(()), "{callee}");
        let open = open_text(scan);
        let mutant = open.replacen(", role)", ", Role::Session)", 1);
        flips(&check, scan, &mutant, "never one", PASSED);
    }
}
