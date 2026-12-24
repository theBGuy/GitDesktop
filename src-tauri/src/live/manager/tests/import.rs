//! Sessions of older versions, and repositories that moved.

use super::*;
use crate::live::contract::ImportStore;
use crate::live::import::ImportFailure;

fn imports(page: &TestPage) -> Vec<Value> {
    let events = page.events().into_iter();
    events.filter(|event| event["kind"] == "import").collect()
}

fn said_of_import(running: bool, failed: u32, unreadable: Value) -> Value {
    json!({
        "kind": "import", "running": running, "stopped": false, "failed": failed,
        "unreadable": unreadable,
    })
}

/// A run that brings `sessions`, written as the import would.
pub(super) fn brings(rig: &Rig, ids: &[&str], change: Value, report: ImportReport) {
    let mut change = change;
    change["importedFrom"] = json!({ "store": "plan", "at": 1 });
    let folders = ids.iter().map(|id| rig.dir(id));
    let sessions = folders.map(|dir| write_session(&dir, change.clone(), &[]));
    let run = (sessions.collect(), report);
    rig.host.world(|world| {
        world.imports = true;
        world.runs.push_back(run);
    });
}

async fn over(rig: &Rig) -> Value {
    rig.page
        .until("the end of the import", |events| {
            let last = events.iter().rfind(|event| event["kind"] == "import")?;
            (last["running"] == false).then(|| last.clone())
        })
        .await
}

#[tokio::test]
async fn the_first_list_never_waits_for_the_import() {
    let rig = Rig::plain();
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.import_gate = Some(Arc::clone(&gate)));
    let report = ImportReport {
        failed: 2,
        unreadable: vec![ImportStore::Research],
        ..ImportReport::default()
    };
    // Its folder is there only once the import has put it there.
    brings(&rig, &["old"], json!({}), report);
    let aside = rig.root.path().join("aside");
    std::fs::rename(rig.dir("old"), &aside).unwrap();
    rig.watch().await;
    rig.page
        .until("the import's start", |events| {
            (events.len() == 2).then_some(())
        })
        .await;
    assert_eq!(
        rig.page.events()[0],
        json!({ "kind": "all", "summaries": [] })
    );
    let running = said_of_import(true, 0, json!([]));
    assert_eq!(rig.page.events()[1], running);
    let early = TestPage::new();
    rig.manager.watch(Box::new(early.clone())).await.unwrap();
    assert_eq!(early.events()[1], running, "right after the list");
    rig.watch().await;

    std::fs::rename(&aside, rig.dir("old")).unwrap();
    gate.add_permits(1);
    let end = said_of_import(false, 2, json!(["research"]));
    assert_eq!(over(&rig).await, end);
    let row = rig.page.rows("old").pop().unwrap();
    assert!(row.imported && !row.unread);

    // A page that was loaded again hears the same.
    let again = TestPage::new();
    rig.manager.watch(Box::new(again.clone())).await.unwrap();
    assert_eq!(again.kinds(), ["all", "import"]);
    assert_eq!(again.events()[1], end);
    assert_eq!(rig.host.world(|world| world.import_runs), 1);
}

#[tokio::test]
async fn an_import_another_window_does_runs_again_after_it() {
    let rig = Rig::plain();
    let busy = || ImportReport {
        stopped: Some(ImportFailure::Busy),
        ..ImportReport::default()
    };
    rig.host.world(|world| {
        world.imports = true;
        world.runs = VecDeque::from([(Vec::new(), busy()), (Vec::new(), busy())]);
    });
    // The other window's, which never passes through `arrived`.
    let gate = Arc::new(Semaphore::new(2));
    rig.host
        .world(|world| world.import_gate = Some(Arc::clone(&gate)));
    rig.watch().await;
    write_session(&rig.dir("theirs"), json!({}), &[]);
    gate.add_permits(1);
    assert_eq!(over(&rig).await, said_of_import(false, 0, json!([])));
    assert_eq!(rig.page.rows("theirs").len(), 1);
    assert_eq!(rig.host.world(|world| world.import_runs), 3);
}

#[tokio::test]
async fn sessions_still_being_written_get_one_more_try() {
    let rig = Rig::plain();
    let late = || ImportReport {
        later: 1,
        ..ImportReport::default()
    };
    brings(&rig, &["one"], json!({}), late());
    brings(&rig, &["two"], json!({}), late());
    rig.watch().await;
    over(&rig).await;
    assert_eq!(rig.host.world(|world| world.import_runs), 1);
    rig.host.0.late.add_permits(5);
    rig.page
        .until("the second end", |events| {
            let of = events.iter().filter(|event| event["kind"] == "import");
            (of.count() == 3).then_some(())
        })
        .await;
    tokio::task::yield_now().await;
    assert_eq!(rig.host.world(|world| world.import_runs), 2, "once");
}

#[tokio::test]
async fn an_import_that_could_not_begin_says_so() {
    let rig = Rig::plain();
    let report = ImportReport {
        stopped: Some(ImportFailure::ListUnreadable),
        ..ImportReport::default()
    };
    brings(&rig, &[], json!({}), report);
    rig.watch().await;
    let mut stopped = said_of_import(false, 0, json!([]));
    stopped["stopped"] = json!(true);
    assert_eq!(over(&rig).await, stopped);
    assert_eq!(imports(&rig.page).len(), 2);
}

/// A window with a store of its own has none of the old sessions, and says nothing of them.
#[tokio::test]
async fn a_cold_start_window_does_not_import() {
    let rig = Rig::plain().watched().await;
    rig.finished(plan(), "").await;
    assert_eq!(imports(&rig.page), Vec::<Value>::new());
    assert_eq!(rig.host.world(|world| world.import_runs), 0);
}

// ------------------------------------------------------------- moved repositories

#[tokio::test]
async fn a_repository_can_move_before_the_first_look_and_during_the_import() {
    let rig = Rig::plain();
    let gate = Arc::new(Semaphore::new(0));
    let old = json!({ "repoPath": "/old" });
    write_session(&rig.dir("here"), old.clone(), &[]);
    let mut checkout = old.clone();
    checkout["workspace"] = json!({ "mode": "checkout", "path": "/old", "branch": "", "base": "" });
    write_session(&rig.dir("checkout"), checkout, &[]);
    write_session(&rig.dir("other"), json!({ "repoPath": "/older" }), &[]);
    let left = rig.manager.relocate("/old/", &rig.repo).await.unwrap();
    assert!(left.is_empty());
    assert_eq!(rig.logged("here").record.repo_path, rig.repo);
    assert_eq!(rig.logged("checkout").record.workspace.path, rig.repo);
    assert_eq!(rig.logged("other").record.repo_path, "/older");
    assert_eq!(rig.host.world(|world| world.import_runs), 0);

    brings(&rig, &["late"], old, ImportReport::default());
    let aside = rig.root.path().join("aside");
    std::fs::rename(rig.dir("late"), &aside).unwrap();
    rig.host.world(|world| {
        world.import_gate = Some(Arc::clone(&gate));
        world.asked_today = Some(("/older".into(), String::new()));
    });
    rig.watch().await;
    // It answers while the import runs.
    let to = rig
        .root
        .path()
        .join("sessions")
        .to_string_lossy()
        .into_owned();
    let moved = guarded("the answer", rig.manager.relocate("/older", &to));
    assert!(moved.await.unwrap().is_empty());
    std::fs::rename(&aside, rig.dir("late")).unwrap();
    gate.add_permits(1);
    over(&rig).await;
    let asked = rig.host.world(|world| world.asked_today.clone());
    assert_eq!(asked, Some(("/older".into(), to)));
    assert_eq!(rig.page.rows("late").pop().unwrap().repo_path, rig.repo);
    assert_eq!(rig.logged("late").record.repo_path, rig.repo);
}

#[tokio::test]
async fn a_running_session_moves_along_and_one_of_another_window_is_named() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.started(plan()).await;
    let other = rig.another().watched().await;
    let left = other.manager.relocate(&rig.repo, "/new").await.unwrap();
    assert_eq!(left, [id.as_str()]);
    let left = rig.manager.relocate(&rig.repo, "/new").await.unwrap();
    assert!(left.is_empty());
    rig.page
        .row(&id, "the new path", |row| row.repo_path == "/new")
        .await;
}

/// For one that moved before this run of the app: only its worktree may know.
#[tokio::test]
async fn a_worktree_that_was_repaired_names_its_repository() {
    let rig = Rig::new().await;
    let (made, _) = rig
        .host
        .new_worktree(&rig.repo, "main", Isolation::Host)
        .await
        .unwrap();
    let old = json!({ "repoPath": "/gone", "workspace": made });
    brings(&rig, &["old"], old.clone(), ImportReport::default());
    let mut lost = old;
    lost["workspace"]["path"] = json!("/gone-too");
    brings(&rig, &["lost"], lost, ImportReport::default());
    let (_, second) = rig.host.world(|world| {
        let mut runs = std::mem::take(&mut world.runs);
        let second = runs.pop_back().unwrap();
        world.runs = runs;
        ((), second)
    });
    rig.host.world(|world| world.runs[0].0.extend(second.0));
    rig.watch().await;
    over(&rig).await;
    let path = rig.page.rows("old").pop().unwrap().repo_path;
    assert_eq!(
        dunce::canonicalize(path).unwrap(),
        dunce::canonicalize(&rig.repo).unwrap()
    );
    assert_eq!(rig.page.rows("lost").pop().unwrap().repo_path, "/gone");
}

/// An old session's commits have no counts, and its edits may never have been committed.
#[tokio::test]
async fn git_counts_what_an_imported_session_changed() {
    let rig = Rig::new().await;
    let (made, _) = rig
        .host
        .new_worktree(&rig.repo, "main", Isolation::Host)
        .await
        .unwrap();
    std::fs::write(Path::new(&made.path).join("new"), "").unwrap();
    std::fs::write(Path::new(&made.path).join("a.txt"), "two\n").unwrap();
    let old = json!({ "repoPath": rig.repo, "workspace": made, "access": "edit" });
    brings(&rig, &["old"], old, ImportReport::default());
    rig.watch().await;
    let row = rig
        .page
        .row("old", "its changes", |row| row.changes.is_some());
    let changes = row.await.changes.unwrap();
    assert_eq!(
        (changes.files, changes.additions, changes.deletions),
        (2, 1, 1)
    );
}
