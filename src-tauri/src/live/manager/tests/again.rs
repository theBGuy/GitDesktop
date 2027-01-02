//! What was begun and not finished: a removal that stops half way, a squash that is refused, a
//! repository that moved, an app that ends meanwhile, and doing it again.

use super::end::{folder_of, side_chat};
use super::*;
#[cfg(windows)]
use crate::git::worktree::list_worktree_records;
use crate::git::worktree::BranchCleanup;
use crate::live::contract::{RemovingBy, Seen, ToldGone};
use crate::live::ignored::{Ignored, Told};
use crate::live::log::SYNCED;
use crate::test_exec::write_executable;

/// The hook of the repository and all its worktrees.
pub(super) fn hook(rig: &Rig, name: &str, body: &str) -> PathBuf {
    let hooks = Path::new(&rig.repo).join(".git").join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join(name);
    write_executable(&hook, &format!("#!/bin/sh\n{body}\n"));
    hook
}

/// The agent of a session whose first connection was closed.
pub(super) async fn reopened(rig: &Rig, id: &str) -> Script {
    guarded("the new connection", async {
        loop {
            let script = rig.host.script(id).await;
            if !script.names().contains(&"close") {
                return script;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
}

pub(super) fn last_commit(rig: &Rig, id: &str) -> Option<String> {
    let turns = rig.logged(id).turns;
    let mut turns = turns.iter().rev().filter(|turn| !turn.hidden);
    turns.find_map(|turn| match &turn.checkpoint {
        Some(Checkpoint::Commit { hash, .. }) => Some(hash.clone()),
        _ => None,
    })
}

pub(super) async fn tip(rig: &Rig, folder: &Workspace) -> String {
    git(&rig.repo, &["rev-parse", &folder.branch]).await
}

/// How a removal that was cut off can leave a folder.
#[derive(Debug, Clone, Copy)]
enum Left {
    /// Git no longer lists it, and its `.git` file is gone.
    NotListed,
    /// Git lists it, but its `.git` file is gone.
    NoLink,
    /// The same with a lock on it, which keeps git from ever calling it broken.
    NoLinkLocked,
    /// It is a worktree still, without the file that said what git ignores, so what that hid
    /// reads as new.
    FilesMissing,
}

/// A session with a commit and an ignored file, whose removal began and stopped at `left`.
async fn half_removed(rig: &Rig, left: Left) -> (String, Workspace) {
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    std::fs::write(at("ignored.log"), "x\n").unwrap();
    std::fs::write(at("rest.txt"), "").unwrap();
    if let Left::NoLinkLocked = left {
        git(&rig.repo, &["worktree", "lock", &folder.path]).await;
    }
    let handle = rig.manager.handle(&id).await.unwrap();
    let record = handle.lend(false).await.unwrap().record;
    let marked = rig.manager.begins(&handle, &record, RemovingBy::Keep);
    marked.await.unwrap();
    let mark = (rig.dir(&id).join("log.jsonl"), rig.logged(&id).seq);
    let is_synced = SYNCED.lock().unwrap().contains(&mark);
    assert!(is_synced, "a power cut can take the mark, not the files");
    std::fs::remove_file(at("rest.txt")).unwrap();
    match left {
        Left::NotListed => {
            std::fs::remove_file(at(".git")).unwrap();
            git(&rig.repo, &["worktree", "prune"]).await;
        }
        Left::NoLink | Left::NoLinkLocked => {
            std::fs::remove_file(at(".git")).unwrap();
            std::fs::remove_file(at("a.txt")).unwrap();
        }
        Left::FilesMissing => std::fs::remove_file(at(".gitignore")).unwrap(),
    }
    // The app was killed here.
    handle.shutdown().await;
    assert!(at("b.txt").exists() && at("ignored.log").exists());
    (id, folder)
}

async fn ignoring() -> Rig {
    let rig = Rig::new().await;
    std::fs::write(Path::new(&rig.repo).join(".gitignore"), "*.log\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "ignores"]).await;
    rig.watched().await
}

const LEFT: [Left; 4] = [
    Left::NotListed,
    Left::NoLink,
    Left::NoLinkLocked,
    Left::FilesMissing,
];

#[tokio::test]
async fn a_removal_that_was_cut_off_is_finished_by_keep() {
    let rig = ignoring().await;
    for left in LEFT {
        let (id, folder) = half_removed(&rig, left).await;
        let row = rig.manager.standing(&id).await.unwrap().summary;
        assert!(row.removing_since.is_some(), "{left:?}");
        let sent = rig.send(&id, "Hello?").await;
        assert_eq!(
            why(sent),
            "Keep stopped half way. Choose Keep again to finish."
        );
        assert!(rig.logged(&id).turns.len() == 1, "{left:?}: a turn began");
        let before = tip(&rig, &folder).await;
        rig.manager.keep(&id, true, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists(), "{left:?}");
        assert_eq!(tip(&rig, &folder).await, before, "{left:?}");
        let record = rig.logged(&id).record;
        assert!(record.kept && record.removing_since.is_none(), "{left:?}");
        rig.manager.resume(&id).await.unwrap();
        assert!(Path::new(&folder.path).join("b.txt").exists());
        assert_eq!(rig.send(&id, "Go on").await.unwrap(), Sent::Started);
    }
}

/// The ignored file stays. Where git no longer lists the worktree, the resume refuses and names it.
#[tokio::test]
async fn a_removal_that_was_cut_off_is_undone_by_resume() {
    let rig = ignoring().await;
    for left in LEFT {
        let (id, folder) = half_removed(&rig, left).await;
        let at = |name: &str| Path::new(&folder.path).join(name);
        if let Left::NotListed = left {
            let refused = why(rig.manager.resume(&id).await);
            assert!(
                refused.ends_with("then try again.\nignored.log"),
                "{refused}"
            );
            assert!(at("b.txt").exists() && at("ignored.log").exists());
            let record = rig.logged(&id).record;
            assert!(record.removing_since.is_some());
            assert_eq!(record.removing_by, Some(RemovingBy::Keep));
            std::fs::rename(at("ignored.log"), rig.root.path().join("moved.log")).unwrap();
        }
        rig.manager.resume(&id).await.unwrap();
        for file in [".git", ".gitignore", "a.txt", "b.txt"] {
            assert!(at(file).exists(), "{left:?}: {file}");
        }
        let is_there = at("ignored.log").exists();
        assert_eq!(is_there, !matches!(left, Left::NotListed), "{left:?}");
        assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
        assert_eq!(rig.logged(&id).record.removing_since, None, "{left:?}");
        assert_eq!(rig.send(&id, "Go on").await.unwrap(), Sent::Started);
    }
}

#[tokio::test]
async fn a_removal_that_was_cut_off_can_end_in_a_discard() {
    let rig = ignoring().await;
    for left in LEFT {
        let (id, folder) = half_removed(&rig, left).await;
        let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
        assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()), "{left:?}");
        assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
    }
}

/// Git refused before it took anything, or the app was killed before git began: the folder is
/// as it was, and what the user puts in it is theirs.
#[tokio::test]
async fn a_folder_whose_removal_took_nothing_is_a_folder_like_any_other() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&rig.repo, &["worktree", "lock", &folder.path]).await;
    let refused = why(rig.manager.keep(&id, false, None).await);
    assert!(refused.contains("locked"), "{refused}");
    assert_eq!(rig.logged(&id).record.removing_since, None);
    rig.send(&id, "Go on").await.unwrap();
    let script = reopened(&rig, &id).await;
    script.called("startTurn", 1).await;
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    git(&rig.repo, &["worktree", "unlock", &folder.path]).await;

    let handle = rig.manager.handle(&id).await.unwrap();
    let record = handle.lend(false).await.unwrap().record;
    let marked = rig.manager.begins(&handle, &record, RemovingBy::Keep);
    marked.await.unwrap();
    handle.shutdown().await;
    let mine = Path::new(&folder.path).join("mine.txt");
    std::fs::write(&mine, "mine\n").unwrap();
    let refused = why(rig.manager.keep(&id, false, None).await);
    assert!(refused.contains("1 file isn't committed"), "{refused}");
    assert!(mine.exists());
    let handle = rig.manager.handle(&id).await.unwrap();
    let record = handle.lend(false).await.unwrap().record;
    let marked = rig.manager.begins(&handle, &record, RemovingBy::Keep);
    marked.await.unwrap();
    handle.shutdown().await;
    rig.manager.resume(&id).await.unwrap();
    assert!(mine.exists(), "resuming a whole folder deletes nothing");
    assert_eq!(rig.logged(&id).record.removing_since, None);
}

/// Open the way most programs do, which keeps Windows from deleting it.
#[cfg(windows)]
pub(super) fn held_open(file: &Path) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    // Others may read and write, but not delete.
    let mut options = std::fs::OpenOptions::new();
    options.read(true).share_mode(3).open(file).unwrap()
}

#[cfg(windows)]
#[tokio::test]
async fn a_program_that_holds_a_file_stops_a_keep_only_until_it_lets_go() {
    let rig = Rig::new().await.watched().await;
    for again in ["keep", "resume", "discard"] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let file = Path::new(&folder.path).join("b.txt");
        let program = held_open(&file);
        let refused = why(rig.manager.keep(&id, true, None).await);
        assert!(
            refused.contains("Close any program using that folder"),
            "{refused}"
        );
        let listed = list_worktree_records(&rig.repo).await.unwrap();
        assert!(
            !listed.iter().any(|one| one.path.ends_with(&id)),
            "git let go of it: {listed:?}"
        );
        assert!(file.exists() && !Path::new(&folder.path).join("a.txt").exists());
        let row = rig
            .page
            .row(&id, "half removed", |row| row.removing_since.is_some())
            .await;
        assert_eq!((row.phase, row.kept), (Phase::Idle, false));
        let sent = rig.send(&id, "Hello?").await;
        assert_eq!(code(sent), AgentSessionRefusal::FolderGone);
        // As long as it is held nothing else helps either, and nothing is lost by trying.
        assert!(rig.manager.keep(&id, true, None).await.is_err());
        assert!(rig.manager.resume(&id).await.is_err());
        assert!(rig.manager.discard(&id, None, None).await.is_err());
        let branch = git(&rig.repo, &["branch", "--list", &folder.branch]).await;
        assert_eq!(branch, folder.branch);

        drop(program);
        match again {
            "keep" => {
                rig.manager.keep(&id, true, None).await.unwrap();
                assert!(rig.logged(&id).record.kept);
                assert!(!Path::new(&folder.path).exists());
            }
            "resume" => {
                rig.manager.resume(&id).await.unwrap();
                assert!(file.exists());
                rig.send(&id, "Go on").await.unwrap();
            }
            _ => {
                let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
                assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
                assert!(!Path::new(&folder.path).exists());
            }
        }
    }
}

/// Everything else of it is gone by then, so the second try finds only the log.
#[cfg(windows)]
#[tokio::test]
async fn a_discard_whose_log_is_held_can_be_done_again() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let program = held_open(&rig.dir(&id).join("log.jsonl"));
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    assert!(!Path::new(&folder.path).exists());
    let sent = rig.send(&id, "Hello?").await;
    assert_eq!(code(sent), AgentSessionRefusal::FolderGone, "it answers");
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    drop(program);
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::NotRequested.into()));
    rig.page.gone(&id).await;
    assert!(!rig.dir(&id).exists());
}

#[tokio::test]
async fn an_actor_that_ended_counts_as_none() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let dead = rig.manager.handle(&id).await.unwrap();
    dead.shutdown().await;
    assert!(dead.is_over());
    // What another window writes is seen again.
    let other = rig.another().watched().await;
    let named = serde_json::from_value(json!({ "title": "Better" })).unwrap();
    other.manager.configure(&id, named).await.unwrap();
    rig.host.look();
    rig.page
        .row(&id, "the new title", |row| row.title == "Better")
        .await;
    assert_eq!(rig.send(&id, "Hello?").await.unwrap(), Sent::Started);
}

// ------------------------------------------------------------- what the user wasn't told of

/// Another window had a turn in it between the question and the answer.
#[tokio::test]
async fn a_session_that_went_on_since_the_question_is_not_discarded() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let side = side_chat(&rig, &id).await;
    let seen = |row: SessionSummary| Seen {
        turns: row.turns,
        last_turn_id: row.last_turn_id,
    };
    let before = seen(rig.manager.standing(&id).await.unwrap().summary);
    let first = rig.logged(&id).turns[0].id.clone();
    assert_eq!((before.turns, &before.last_turn_id), (1, &Some(first)));
    let handle = rig.manager.handle(&id).await.unwrap();
    handle.shutdown().await;

    let other = rig.another().watched().await;
    other.send(&id, "More").await.unwrap();
    let script = other.host.script(&id).await;
    script.called("startTurn", 1).await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    let is_over = |row: &SessionSummary| row.phase == Phase::Idle && row.turns == 2;
    other.page.row(&id, "its end", is_over).await;
    other.shut_down().await;

    let refused = rig.manager.discard(&id, Some(before), None).await;
    assert_eq!(code(refused), AgentSessionRefusal::ChangedSince);
    assert!(Path::new(&folder.path).join("c.txt").exists());
    assert!(rig.dir(&id).exists() && rig.dir(&side).exists());
    let now = seen(rig.manager.standing(&id).await.unwrap().summary);
    assert_eq!(now.turns, 2);
    let same_number = Seen {
        last_turn_id: Some("another".into()),
        ..now.clone()
    };
    let refused = rig.manager.discard(&id, Some(same_number), None).await;
    assert_eq!(code(refused), AgentSessionRefusal::ChangedSince);
    let cleanup = rig.manager.discard(&id, Some(now), None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    assert!(!rig.dir(&id).exists() && !rig.dir(&side).exists());
}

/// What the page tells the user of, and hands back with the Keep.
async fn told(rig: &Rig, id: &str) -> Option<Told> {
    let Ignored { names, key, .. } = rig.manager.ignored(id).await.unwrap();
    Some(Told { names, key })
}

/// The same for a Discard.
async fn told_gone(rig: &Rig, id: &str) -> Option<ToldGone> {
    let ignored = rig.manager.ignored(id).await.ok();
    Some(ToldGone {
        nothing: !rig.manager.has_work(id).await.unwrap(),
        ignored: ignored.map(|Ignored { names, key, .. }| Told { names, key }),
    })
}

const FOLDER_CHANGED: &str = "This session's folder changed since you were asked, so it wasn't discarded. Look at it, then discard it again.";

/// Refused as changed, with nothing taken and no trace of the try.
async fn is_stopped(rig: &Rig, id: &str, told: Option<ToldGone>) {
    let refused = rig.manager.discard(id, None, told).await;
    let AppError::AgentSession { code, message } = refused.unwrap_err() else {
        panic!("another refusal");
    };
    assert_eq!(code, AgentSessionRefusal::ChangedSince);
    assert_eq!(message, FOLDER_CHANGED);
    let record = rig.logged(id).record;
    assert_eq!((record.removing_since, record.removing_by), (None, None));
}

#[tokio::test]
async fn what_came_after_no_changes_to_lose_is_not_discarded() {
    let rig = Rig::new().await.watched().await;
    // Without a file of its own the folder reads as half removed, and the mark goes all the same.
    for came in ["a file", "a commit", "a delete"] {
        let (id, _) = rig.finished(json!({}), "").await;
        let folder = folder_of(&rig, &id).await;
        let side = side_chat(&rig, &id).await;
        let told = told_gone(&rig, &id).await;
        assert!(told.as_ref().unwrap().nothing);
        let at = |name: &str| Path::new(&folder.path).join(name);
        match came {
            "a file" => std::fs::write(at("mine.txt"), "mine\n").unwrap(),
            "a commit" => commit_by_hand(&folder, "mine.txt").await,
            _ => std::fs::remove_file(at("a.txt")).unwrap(),
        }
        is_stopped(&rig, &id, told).await;
        assert_eq!(at("mine.txt").exists(), came != "a delete");
        let commit = tip(&rig, &folder).await;
        assert_eq!(commit != folder.base, came == "a commit");
        let script = super::end::asked(&rig, &side, "What is it?").await;
        script.emit(done()).await;
        let is_over = |row: &SessionSummary| row.phase == Phase::Idle;
        rig.page.row(&side, "its end", is_over).await;
        if came == "a commit" {
            let told = told_gone(&rig, &id).await;
            assert!(!told.as_ref().unwrap().nothing);
            let cleanup = rig.manager.discard(&id, None, told).await.unwrap();
            assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
            assert!(!at("mine.txt").exists() && !rig.dir(&id).exists());
        } else {
            assert_eq!(rig.send(&id, "Go on").await.unwrap(), Sent::Started);
        }
    }
}

/// The files that are there when the user is asked, those that are there after, and whether that
/// stops a Discard.
#[tokio::test]
async fn a_discard_takes_no_ignored_file_that_nobody_was_told_of() {
    let rig = ignoring().await;
    let cases: [(&[&str], &[&str], bool); 4] = [
        (&["a.log"], &["a.log", "b.log"], true),
        (&["a.log", "b.log"], &["a.log"], true),
        (&["a.log"], &[], false),
        (&["a.log"], &["a.log"], false),
    ];
    for (before, after, stops) in cases {
        let (id, _) = rig.finished(json!({}), "").await;
        let folder = folder_of(&rig, &id).await;
        let at = |name: &str| Path::new(&folder.path).join(name);
        let write = |name: &&str| std::fs::write(at(name), "x\n").unwrap();
        before.iter().for_each(write);
        let told = told_gone(&rig, &id).await;
        let known = told.as_ref().unwrap();
        assert!(known.nothing, "git's own look tells of none");
        assert_eq!(known.ignored.as_ref().unwrap().names, before);
        for name in before {
            std::fs::remove_file(at(name)).unwrap();
        }
        after.iter().for_each(write);
        if stops {
            is_stopped(&rig, &id, told).await;
            assert!(after.iter().all(|name| at(name).exists()), "{after:?}");
            // Nobody could look, and the user agreed to that.
            let unseen = ToldGone {
                nothing: true,
                ignored: None,
            };
            rig.manager.discard(&id, None, Some(unseen)).await.unwrap();
        } else {
            rig.manager.discard(&id, None, told).await.unwrap();
        }
        assert!(!Path::new(&folder.path).exists(), "{after:?}");
    }
}

/// A look that fails is no answer, so nothing goes on it.
#[tokio::test]
async fn a_failed_look_for_ignored_files_stops_a_discard() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    let told = told_gone(&rig, &id).await;
    let (repo, away) = (Path::new(&rig.repo), rig.root.path().join("away"));
    std::fs::rename(repo, &away).unwrap();
    let refused = rig.manager.discard(&id, None, told).await.unwrap_err();
    assert!(
        !matches!(refused, AppError::AgentSession { .. }),
        "{refused}"
    );
    assert!(at("b.txt").exists() && at("a.txt").exists());
    let record = rig.logged(&id).record;
    assert_eq!((record.removing_since, record.removing_by), (None, None));
    // Asked again, the user hears that nobody can look.
    let told = told_gone(&rig, &id).await;
    let known = told.as_ref().unwrap();
    assert!(!known.nothing && known.ignored.is_none());
    rig.manager.discard(&id, None, told).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

#[tokio::test]
async fn a_folder_that_is_only_partly_there_can_be_discarded_as_told() {
    let rig = ignoring().await;
    for left in LEFT {
        let (id, folder) = half_removed(&rig, left).await;
        let before = rig.logged(&id).record;
        let told = told_gone(&rig, &id).await;
        assert!(!told.as_ref().unwrap().nothing, "{left:?}");
        // One that is stopped is still what the earlier try made of it.
        let nothing = ToldGone {
            nothing: true,
            ignored: None,
        };
        let refused = rig.manager.discard(&id, None, Some(nothing)).await;
        assert_eq!(code(refused), AgentSessionRefusal::ChangedSince, "{left:?}");
        assert!(Path::new(&folder.path).join("ignored.log").exists());
        let after = rig.logged(&id).record;
        assert_eq!(after.removing_since, before.removing_since, "{left:?}");
        assert_eq!(after.removing_by, before.removing_by, "{left:?}");
        rig.manager.discard(&id, None, told).await.unwrap();
        assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
    }
}

#[cfg(windows)]
#[tokio::test]
async fn a_discard_that_stopped_half_way_is_finished_by_the_next() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    std::fs::write(at("held.log"), "x\n").unwrap();
    let program = held_open(&at("held.log"));
    let told = told_gone(&rig, &id).await;
    let failed = why(rig.manager.discard(&id, None, told).await);
    assert!(failed.contains("Close any program"), "{failed}");
    assert!(!at("a.txt").exists() && at("held.log").exists());
    drop(program);
    let told = told_gone(&rig, &id).await;
    rig.manager.discard(&id, None, told).await.unwrap();
    assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
}

/// The first try takes all but the folder that may only be read, so the second finds another
/// folder than the user was told of.
#[cfg(unix)]
#[tokio::test]
async fn a_discards_own_second_try_is_not_compared() {
    use std::os::unix::fs::PermissionsExt;
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    let shut = Path::new(&folder.path).join("x.log");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("f"), "x\n").unwrap();
    std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o555)).unwrap();
    if std::fs::write(shut.join("probe"), "").is_ok() {
        println!("skipped: this user may write everywhere");
        return;
    }
    let told = told_gone(&rig, &id).await;
    assert!(told.as_ref().unwrap().nothing);
    let mine = Path::new(&folder.path).join("mine.txt");
    std::fs::write(&mine, "mine\n").unwrap();
    is_stopped(&rig, &id, told.clone()).await;
    let mode = std::fs::metadata(&shut).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o555, "a refusal opens no folder");
    std::fs::remove_file(mine).unwrap();
    rig.manager.discard(&id, None, told).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

#[tokio::test]
async fn an_ignored_file_that_a_squash_leaves_is_asked_about() {
    let rig = ignoring().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(at("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    std::fs::write(at("known.log"), "x\n").unwrap();
    let made = hook(&rig, "post-commit", "echo mine > draft.log");
    let refused = rig.manager.keep(&id, true, told(&rig, &id).await).await;
    let AppError::AgentSession { code, message } = refused.unwrap_err() else {
        panic!("another refusal");
    };
    assert_eq!(code, AgentSessionRefusal::IgnoredLeft);
    assert!(message.starts_with("draft.log is in"), "{message}");
    let ends = message.ends_with("keeping the session would delete it.");
    assert!(ends, "the page says that itself: {message}");
    assert!(at("draft.log").exists() && at("known.log").exists());
    let record = rig.logged(&id).record;
    assert!(!record.kept && record.removing_since.is_none());
    let both = told(&rig, &id).await;
    std::fs::remove_file(made).unwrap();
    rig.manager.keep(&id, true, both).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
    let range = format!("{}..{}", folder.base, folder.branch);
    let commits = git(&rig.repo, &["log", "--format=%s", &range]).await;
    assert_eq!(commits, "Do it");
}

/// The rest of a folder goes with them too.
#[tokio::test]
async fn a_keep_of_what_a_removal_left_takes_no_other_ignored_file() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    std::fs::write(at("known.log"), "x\n").unwrap();
    super::cut_off::marked(&rig, &id, RemovingBy::Keep).await;
    std::fs::remove_file(at("a.txt")).unwrap();
    let mark = rig.logged(&id).record.removing_since;
    let one = told(&rig, &id).await;
    assert_eq!(one.as_ref().unwrap().names, ["known.log"]);
    std::fs::write(at("draft.log"), "x\n").unwrap();
    let refused = rig.manager.keep(&id, true, one).await;
    let AppError::AgentSession { code, message } = refused.unwrap_err() else {
        panic!("another refusal");
    };
    assert_eq!(code, AgentSessionRefusal::IgnoredLeft);
    assert!(message.starts_with("draft.log is in"), "{message}");
    assert!(at("draft.log").exists() && at("b.txt").exists());
    let record = rig.logged(&id).record;
    assert!(!record.kept && !at("a.txt").exists());
    assert_eq!((record.removing_since, mark.is_some()), (mark, true));
    let both = told(&rig, &id).await;
    rig.manager.keep(&id, true, both).await.unwrap();
    assert!(!Path::new(&folder.path).exists() && rig.logged(&id).record.kept);
}

const OTHERS: &str = "The files that Git ignores in this session's folder aren't the ones you were told of any more. No commit has them, and keeping the session would delete them.";

/// None of them came for sure since the question: the last look can have counted it only.
#[tokio::test]
async fn no_ignored_file_is_called_new_that_may_not_be() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |number: usize| Path::new(&folder.path).join(format!("{number}.log"));
    let refused = async |known| {
        let refused = rig.manager.keep(&id, false, known).await;
        match refused.unwrap_err() {
            AppError::AgentSession { message, .. } => message,
            other => panic!("{other}"),
        }
    };
    for number in [10, 11] {
        std::fs::write(at(number), "x\n").unwrap();
    }
    let two = told(&rig, &id).await;
    std::fs::remove_file(at(11)).unwrap();
    assert_eq!(refused(two.clone()).await, OTHERS, "one is gone");
    std::fs::write(at(12), "x\n").unwrap();
    let came = refused(two).await;
    assert!(came.starts_with("12.log is in this session's"), "{came}");
    for number in 11..35 {
        std::fs::write(at(number), "x\n").unwrap();
    }
    let many = told(&rig, &id).await;
    std::fs::remove_file(at(10)).unwrap();
    assert_eq!(refused(many).await, OTHERS, "30.log was counted");
}

#[tokio::test]
async fn ignored_files_that_are_all_gone_since_the_question_stop_no_keep() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let draft = Path::new(&folder.path).join("draft.log");
    std::fs::write(&draft, "x\n").unwrap();
    let one = told(&rig, &id).await;
    assert_eq!(one.as_ref().unwrap().names, ["draft.log"]);
    std::fs::remove_file(draft).unwrap();
    rig.manager.keep(&id, false, one).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

/// It comes after the twenty that are named, so no name says that it is there.
#[tokio::test]
async fn an_ignored_file_behind_the_named_ones_is_asked_about() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    for number in 10..30 {
        std::fs::write(at(&format!("{number}.log")), "x\n").unwrap();
    }
    hook(&rig, "post-commit", "echo mine > z.log");
    git(&folder.path, &["commit", "--allow-empty", "-qm", "by hand"]).await;
    std::fs::remove_file(at("z.log")).unwrap();
    let twenty = told(&rig, &id).await;
    assert_eq!(twenty.as_ref().unwrap().names.len(), 20);
    let refused = rig.manager.keep(&id, true, twenty).await;
    let AppError::AgentSession { code, message } = refused.unwrap_err() else {
        panic!("another refusal");
    };
    assert_eq!(code, AgentSessionRefusal::IgnoredLeft);
    assert_eq!(message, OTHERS);
    assert!(at("z.log").exists() && at("10.log").exists());
    assert!(!rig.logged(&id).record.kept);
    let all = told(&rig, &id).await;
    rig.manager.keep(&id, false, all).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

// ------------------------------------------------------------- a squash that fails

#[tokio::test]
async fn a_refused_squash_leaves_the_session_as_it_was() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    let (before, logged) = (tip(&rig, &folder).await, last_commit(&rig, &id));
    assert_eq!(logged.as_ref(), Some(&before));

    let refusing = hook(&rig, "pre-commit", "echo 'no squash today'\nexit 1");
    for _ in 0..2 {
        let refused = why(rig.manager.keep(&id, true, None).await);
        assert!(refused.contains("no squash today"), "{refused}");
        assert_eq!(tip(&rig, &folder).await, before, "the branch was rewound");
        assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
        assert_eq!(last_commit(&rig, &id), logged);
        assert_eq!(rig.logged(&id).record.removing_since, None);
    }
    std::fs::remove_file(refusing).unwrap();
    rig.manager.keep(&id, true, None).await.unwrap();
    let range = format!("{}..{}", folder.base, folder.branch);
    let commits = git(&rig.repo, &["log", "--format=%s", &range]).await;
    assert_eq!(commits, "Do it");
    assert_eq!(last_commit(&rig, &id), Some(tip(&rig, &folder).await));
}

/// The user took the turn's commit off the branch, and its edits out of the folder.
#[tokio::test]
async fn a_squash_with_nothing_to_do_changes_no_commit() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = last_commit(&rig, &id);
    git(&folder.path, &["reset", "--hard", &folder.base]).await;
    rig.manager.keep(&id, true, None).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, folder.base);
    assert_eq!(last_commit(&rig, &id), logged, "the base is no turn's work");
}

/// As the user does it in a terminal: the log hears nothing of it.
async fn commit_by_hand(folder: &Workspace, name: &str) {
    std::fs::write(Path::new(&folder.path).join(name), "mine\n").unwrap();
    git(&folder.path, &["add", name]).await;
    git(&folder.path, &["commit", "-qm", name]).await;
}

#[tokio::test]
async fn commits_made_by_hand_become_one_too() {
    let rig = Rig::new().await.watched().await;
    for file in ["", "b.txt"] {
        let (id, _) = rig.finished(json!({}), file).await;
        let folder = folder_of(&rig, &id).await;
        assert_eq!(last_commit(&rig, &id).is_none(), file.is_empty());
        commit_by_hand(&folder, "one.txt").await;
        if file.is_empty() {
            commit_by_hand(&folder, "two.txt").await;
        }
        rig.manager.keep(&id, true, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists());
        let range = format!("{}..{}", folder.base, folder.branch);
        let commits = git(&rig.repo, &["log", "--format=%s", &range]).await;
        assert_eq!(commits, "Do it", "{file:?}");
        let files = git(&rig.repo, &["diff", "--name-only", &range]).await;
        let expected = match file {
            "" => ["one.txt", "two.txt"],
            _ => ["b.txt", "one.txt"],
        };
        assert_eq!(files.lines().collect::<Vec<_>>(), expected);
        let made = tip(&rig, &folder).await;
        let logged = (!file.is_empty()).then_some(made);
        assert_eq!(last_commit(&rig, &id), logged);

        // The log can still be read, and the session kept once more.
        assert!(rig.logged(&id).record.kept);
        rig.manager.resume(&id).await.unwrap();
        assert_eq!(rig.send(&id, "Go on").await.unwrap(), Sent::Started);
        let script = reopened(&rig, &id).await;
        script.called("startTurn", 1).await;
        std::fs::write(Path::new(&folder.path).join("later.txt"), "x\n").unwrap();
        script.emit(done()).await;
        rig.page
            .row(&id, "its end", |row| row.phase == Phase::Idle)
            .await;
        rig.manager.keep(&id, true, None).await.unwrap();
        let count = git(&rig.repo, &["rev-list", "--count", &range]).await;
        assert_eq!(count, "1", "{file:?}");
        assert_eq!(last_commit(&rig, &id), Some(tip(&rig, &folder).await));
    }
}

/// A squash would take it along, but there is none without a commit.
#[tokio::test]
async fn a_staged_file_on_a_branch_without_commits_is_not_deleted() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    let mine = Path::new(&folder.path).join("mine.txt");
    std::fs::write(&mine, "mine\n").unwrap();
    git(&folder.path, &["add", "mine.txt"]).await;
    let refused = why(rig.manager.keep(&id, true, None).await);
    assert_eq!(refused, "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.");
    assert_eq!(std::fs::read_to_string(mine).unwrap().trim(), "mine");
    assert_eq!(tip(&rig, &folder).await, folder.base);
    assert_eq!(rig.logged(&id).record.removing_since, None);
}

// ------------------------------------------------------------- a repository that moved

/// The repository's folder under another name, as the user would rename it.
async fn move_repository(rig: &Rig) -> String {
    let to = rig.root.path().join("elsewhere");
    std::fs::rename(&rig.repo, &to).unwrap();
    to.to_string_lossy().into_owned()
}

#[tokio::test]
async fn a_worktree_session_works_on_after_its_repository_moved() {
    let rig = Rig::new().await.watched().await;
    let (open, script) = rig.finished(json!({}), "b.txt").await;
    let (kept, _) = rig.finished(json!({}), "k.txt").await;
    let (gone, _) = rig.finished(json!({}), "g.txt").await;
    let to = move_repository(&rig).await;
    let left = rig.manager.relocate(&rig.repo, &to).await.unwrap();
    assert!(left.is_empty());

    let folder = folder_of(&rig, &open).await;
    rig.send(&open, "More").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    rig.page
        .row(&open, "its end", |row| row.phase == Phase::Idle)
        .await;
    let commit = git(&to, &["log", "-1", "--format=%s", &folder.branch]).await;
    assert_eq!(commit, "More", "the turn was committed");

    rig.manager.keep(&kept, true, None).await.unwrap();
    rig.manager.resume(&kept).await.unwrap();
    let kept = folder_of(&rig, &kept).await;
    assert!(Path::new(&kept.path).join("k.txt").exists());
    let cleanup = rig.manager.discard(&gone, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
}

#[tokio::test]
async fn an_imported_session_works_on_after_its_repository_moved() {
    let rig = Rig::new().await;
    let (made, _) = rig
        .host
        .new_worktree(&rig.repo, "main", Isolation::Host)
        .await
        .unwrap();
    std::fs::write(Path::new(&made.path).join("new"), "").unwrap();
    let from = rig.repo.clone();
    let to = move_repository(&rig).await;
    // Once as the import maps the path itself, once with the old one.
    let old = |repo: &str| json!({ "repoPath": repo, "workspace": made, "access": "edit" });
    for (id, repo) in [("mapped", &to), ("unmapped", &from)] {
        let next = rig.another();
        std::fs::rename(&to, &from).unwrap();
        git(&from, &["worktree", "repair"]).await;
        std::fs::rename(&from, &to).unwrap();
        import::brings(&next, &[id], old(repo), ImportReport::default());
        std::fs::rename(next.dir(id), next.root.path().join(id)).unwrap();
        next.manager.relocate(&from, &to).await.unwrap();
        let gate = Arc::new(Semaphore::new(0));
        next.host
            .world(|world| world.import_gate = Some(Arc::clone(&gate)));
        next.watch().await;
        std::fs::rename(next.root.path().join(id), next.dir(id)).unwrap();
        gate.add_permits(1);
        let row = next
            .page
            .row(id, "its changes", |row| row.changes.is_some())
            .await;
        assert_eq!(row.repo_path, to);
        assert_eq!(
            git(&made.path, &["branch", "--show-current"]).await,
            made.branch
        );
        next.shut_down().await;
        std::fs::remove_dir_all(next.dir(id)).unwrap();
    }
}

#[tokio::test]
async fn a_worktree_that_could_not_be_linked_says_so() {
    for keeps in [false, true] {
        let rig = Rig::new().await.watched().await;
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        // Git knows nothing of the worktree any more, so there is nothing to repair.
        std::fs::remove_dir_all(Path::new(&rig.repo).join(".git/worktrees")).unwrap();
        let to = move_repository(&rig).await;
        let left = rig.manager.relocate(&rig.repo, &to).await.unwrap();
        assert!(left.is_empty(), "it moves along all the same");
        let refused = why(rig.send(&id, "Hello?").await);
        assert!(refused.contains("\"Repair links\""), "{refused}");
        assert!(Path::new(&folder.path).join("b.txt").exists());
        assert_eq!(rig.logged(&id).turns.len(), 1);
        // To git it is only a folder. Its branch holds all that is in it.
        match keeps {
            true => rig.manager.keep(&id, false, None).await.unwrap(),
            false => _ = rig.manager.discard(&id, None, None).await.unwrap(),
        }
        assert!(!Path::new(&folder.path).exists());
    }
}

// ------------------------------------------------------------- an app that ends meanwhile

#[tokio::test]
async fn a_keep_first_commits_what_a_cut_off_turn_left() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    std::fs::write(Path::new(&folder.path).join("half.txt"), "half\n").unwrap();
    rig.shut_down().await;

    let next = rig.another();
    next.host.world(|world| world.continues = false);
    next.watch().await;
    next.manager.keep(&id, false, None).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
    let file = format!("{}:half.txt", folder.branch);
    assert_eq!(git(&rig.repo, &["show", &file]).await, "half");
    let row = next.page.row(&id, "kept", |row| row.kept).await;
    assert_eq!(row.phase, Phase::Idle);
    assert_eq!(last_commit(&next, &id), Some(tip(&rig, &folder).await));
}

/// A git that waits until `go` is there.
pub(super) fn slow_commits(rig: &Rig) -> (PathBuf, PathBuf) {
    let [there, go] = ["there", "go"].map(|name| rig.root.path().join(name));
    let spelled = |path: &Path| path.to_string_lossy().replace('\\', "/");
    let body = format!(
        "touch '{}'\nwhile [ ! -f '{}' ]; do sleep 0.05; done",
        spelled(&there),
        spelled(&go)
    );
    hook(rig, "pre-commit", &body);
    (there, go)
}

#[tokio::test]
async fn a_keep_the_app_ends_in_is_logged_with_its_squash() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let (there, go) = slow_commits(&rig);
    let keeping = tokio::spawn({
        let (manager, id) = (rig.manager.clone(), id.clone());
        async move { manager.keep(&id, true, None).await }
    });
    appears(&there).await;
    let ending = tokio::spawn({
        let manager = rig.manager.clone();
        async move { manager.shutdown().await }
    });
    guarded("the end of the actor", async {
        while DriverLock::probe(&rig.dir(&id)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
    std::fs::write(go, "").unwrap();
    guarded("the keep", keeping).await.unwrap().unwrap();
    guarded("the end", ending).await.unwrap();
    assert!(rig.logged(&id).record.kept);
    assert_eq!(last_commit(&rig, &id), Some(tip(&rig, &folder).await));
}

#[tokio::test]
async fn the_end_waits_for_a_folder_only_so_long() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let (there, go) = slow_commits(&rig);
    let keeping = tokio::spawn({
        let (manager, id) = (rig.manager.clone(), id.clone());
        async move { manager.keep(&id, true, None).await }
    });
    appears(&there).await;
    rig.host.world(|world| world.quit_is_over = true);
    rig.shut_down().await;
    assert!(!keeping.is_finished());
    std::fs::write(go, "").unwrap();
    guarded("the keep", keeping).await.unwrap().unwrap();
}

// ------------------------------------------------------------- others in the same folder

#[tokio::test]
async fn nothing_starts_in_a_folder_that_is_going() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let side = side_chat(&rig, &id).await;
    rig.send(&side, "What is it?").await.unwrap();
    let script = rig.host.script(&side).await;
    script.called("startTurn", 1).await;
    let refused = rig.manager.keep(&id, false, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);

    // As its turn ends one more message waits, and the folder is just being taken.
    let next = serde_json::from_value(prompt("And then?")).unwrap();
    let queued = rig.manager.send(&side, next, Delivery::Queue, None);
    assert_eq!(queued.await.unwrap(), Sent::Queued);
    let away = rig.manager.put_away(&id).await.unwrap();
    script.emit(done()).await;
    rig.page
        .row(&side, "its end", |row| row.phase == Phase::Idle)
        .await;
    let sent = rig.send(&side, "Me too").await;
    assert_eq!(code(sent), AgentSessionRefusal::Running);
    let copy = json!({ "id": side, "as": "side", "workspace": { "mode": "share" } });
    let copied = rig
        .manager
        .fork(serde_json::from_value(copy).unwrap())
        .await;
    assert_eq!(code(copied), AgentSessionRefusal::Running);
    let names = script.names();
    let starts = names.iter().filter(|call| **call == "startTurn");
    assert_eq!(starts.count(), 1, "the waiting message went in there");
    // Time enough for whatever else the actor still had to do.
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(away);
    script.called("startTurn", 2).await;
    script.emit(done()).await;
    rig.page
        .row(&side, "the second end", |row| {
            row.phase == Phase::Idle && row.queued == 0
        })
        .await;

    // Its program waits in the folder for the next message, and Keep closes it first.
    assert_ne!(script.names().last(), Some(&"close"));
    rig.manager.keep(&id, false, None).await.unwrap();
    assert_eq!(script.names().last(), Some(&"close"));
}

/// The list is two seconds old at worst, and that is long enough for a side chat.
#[tokio::test]
async fn a_side_chat_another_window_just_made_counts() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let handle = rig.manager.handle(&id).await.unwrap();
    // As after its connection was closed.
    handle.leave().await.unwrap();
    guarded("the lock", async {
        while DriverLock::probe(&rig.dir(&id)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
    let other = rig.another().watched().await;
    let side = side_chat(&other, &id).await;
    other.send(&side, "What is it?").await.unwrap();
    other.host.script(&side).await.called("startTurn", 1).await;
    guarded("the other's lock", async {
        while DriverLock::probe(&rig.dir(&id)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
    let refused = why(rig.manager.discard(&id, None, None).await);
    assert!(
        refused.contains("a side chat of this session, is in use in another"),
        "{refused}"
    );
    let refused = rig.manager.keep(&id, false, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    assert!(Path::new(&folder.path).exists());
}

/// Nobody finds the side chat without its session, so neither may go alone.
#[cfg(windows)]
#[tokio::test]
async fn a_discard_that_a_held_file_stops_keeps_the_side_chats() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let (first, second) = (side_chat(&rig, &id).await, side_chat(&rig, &id).await);
    let program = held_open(&Path::new(&folder.path).join("b.txt"));
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    for side in [&first, &second] {
        // Its session's folder is on its way, so it reads in the repository's.
        let script = super::end::asked(&rig, side, "What is it?").await;
        script.emit(done()).await;
        rig.page
            .row(side, "its end", |row| row.phase == Phase::Idle)
            .await;
    }
    drop(program);

    // The folder can go now, but not what is kept of one side chat.
    let program = held_open(&rig.dir(&first).join("log.jsonl"));
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    assert!(!Path::new(&folder.path).exists());
    let sent = rig.send(&id, "Hello?").await;
    assert_eq!(code(sent), AgentSessionRefusal::FolderGone, "it answers");
    drop(program);
    rig.manager.discard(&id, None, None).await.unwrap();
    assert!(rig.manager.list().standings().is_empty());
    for gone in [&first, &second, &id] {
        assert!(!rig.dir(gone).exists());
    }
}

#[tokio::test]
async fn a_copy_of_a_copy_uses_the_folder_too() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let side = side_chat(&rig, &id).await;
    rig.send(&side, "What is it?").await.unwrap();
    let script = rig.host.script(&side).await;
    script.called("startTurn", 1).await;
    script.emit(done()).await;
    rig.page
        .row(&side, "its end", |row| row.phase == Phase::Idle)
        .await;
    let copy = json!({ "id": side, "as": "fork", "workspace": { "mode": "share" } });
    let copy = rig.manager.fork(serde_json::from_value(copy).unwrap());
    let copy = copy.await.unwrap();
    rig.send(&copy, "And this?").await.unwrap();
    let script = rig.host.script(&copy).await;
    match script.called("open", 1).await {
        Call::Open { .. } => {}
        other => panic!("{other:?}"),
    }
    script.called("startTurn", 1).await;

    let refused = rig.manager.keep(&id, false, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    let refused = why(rig.manager.discard(&side, None, None).await);
    assert!(
        refused.contains("works in the folder it shares with this session"),
        "{refused}"
    );
    script.emit(done()).await;
    rig.page
        .row(&copy, "its end", |row| row.phase == Phase::Idle)
        .await;
    for (gone, needed) in [(&id, true), (&side, true), (&copy, false)] {
        let discarded = rig.manager.discard(gone, None, None).await;
        assert_eq!(discarded.is_err(), needed, "{discarded:?}");
    }
    assert!(Path::new(&folder.path).exists());
    rig.manager.discard(&side, None, None).await.unwrap();
    rig.manager.discard(&id, None, None).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

/// It has no folder, so a fork finds its place without it. A side chat goes with it.
#[tokio::test]
async fn removing_a_kept_session_takes_only_its_side_chat_along() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let side = side_chat(&rig, &id).await;
    let copy = super::end::fork_beside(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let chat = super::end::asked(&rig, &side, "What was it?").await;
    let refused = rig.manager.remove(&id).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    assert!(rig.logged(&id).record.kept);
    chat.emit(done()).await;
    rig.page
        .row(&side, "its end", |row| {
            row.phase == Phase::Idle && row.last.is_some()
        })
        .await;
    rig.manager.remove(&id).await.unwrap();
    for gone in [&side, &id] {
        rig.page.gone(gone).await;
        assert!(!rig.dir(gone).exists());
    }
    assert!(rig.dir(&copy).exists());
}

// ------------------------------------------------------------- actors that aren't needed

#[tokio::test]
async fn a_row_can_be_changed_without_an_actor() {
    let rig = Rig::plain();
    let ended = json!({ "kind": "turnEnded", "turnId": "t", "outcome": "done" });
    let ended = serde_json::from_value(ended).unwrap();
    write_session(&rig.dir("s1"), json!({}), &[cut_off_turn("t", 1), ended]);
    write_session(&rig.dir("s2"), json!({}), &[cut_off_turn("t", 1)]);
    rig.watch().await;
    assert!(rig.page.rows("s1").pop().unwrap().unread);
    let change = |id: &'static str, change: Value| {
        let change = serde_json::from_value(change).unwrap();
        rig.manager.configure(id, change)
    };
    let told = change(
        "s1",
        json!({ "seenSeq": u64::MAX >> 11, "title": " Better " }),
    );
    let told = told.await.unwrap();
    assert_eq!(
        (told.now, told.next_turn.len()),
        (vec!["seenSeq".into(), "title".into()], 0)
    );
    change("s1", json!({ "pinned": true })).await.unwrap();
    let row = rig.page.rows("s1").pop().unwrap();
    assert_eq!(
        (row.unread, row.pinned, row.title),
        (false, true, "Better".into())
    );
    assert_eq!(rig.logged("s1").record.seen_seq, 3);
    assert!(change("s1", json!({ "title": " " })).await.is_err());
    assert!(change("s1", json!({ "kept": true })).await.is_err());
    // One that was cut off stays so for whoever continues it.
    change("s2", json!({ "pinned": true })).await.unwrap();
    assert_eq!(rig.logged("s2").turns[0].outcome, None);
    for id in ["s1", "s2"] {
        assert!(rig.manager.list().row(id).unwrap().handle.is_none(), "{id}");
        assert!(!DriverLock::probe(&rig.dir(id)).await);
    }
    let other = rig.another();
    let _held = DriverLock::acquire(&rig.dir("s1")).await.unwrap().unwrap();
    let name = serde_json::from_value(json!({ "title": "Mine" })).unwrap();
    let refused = other.manager.configure("s1", name).await;
    assert_eq!(code(refused), AgentSessionRefusal::HeldElsewhere);
}

#[tokio::test]
async fn an_actor_nobody_needs_ends() {
    let rig = Rig::plain().watched().await;
    let has_actor = |id: &str| rig.manager.list().row(id).unwrap().handle.is_some();
    let (id, script) = rig.finished(plan(), "").await;
    let page = TestPage::new();
    rig.manager.open(&id, 1, Box::new(page)).await.unwrap();
    assert!(has_actor(&id));
    rig.host.0.idle.add_permits(1);
    script.called("close", 1).await;
    guarded("the lock", async {
        while DriverLock::probe(&rig.dir(&id)).await {
            tokio::task::yield_now().await;
        }
    })
    .await;
    rig.manager.scan().await.unwrap();
    assert!(has_actor(&id), "a page shows it");
    rig.manager.close(&id, 1).await;
    guarded("its end", async {
        while has_actor(&id) {
            tokio::task::yield_now().await;
        }
    })
    .await;
    let row = rig.page.rows(&id).pop().unwrap();
    assert_eq!(
        (row.phase, row.last.unwrap().outcome),
        (Phase::Idle, Outcome::Done)
    );
    rig.send(&id, "Again").await.unwrap();
    rig.host.script(&id).await.called("startTurn", 1).await;
    rig.page
        .row(&id, "running", |row| row.phase == Phase::Running)
        .await;
}

#[tokio::test]
async fn a_count_between_two_commits_is_kept() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    let two = |row: &SessionSummary| row.changes.as_ref().is_some_and(|it| it.files == 2);
    rig.page.row(&id, "two files", two).await;
    rig.shut_down().await;
    // No git can answer now.
    std::fs::rename(&rig.repo, rig.root.path().join("away")).unwrap();
    std::fs::rename(&folder.path, rig.root.path().join("aside")).unwrap();
    let next = rig.another().watched().await;
    next.page.row(&id, "the kept count", two).await;
}

#[tokio::test]
async fn one_that_waits_for_an_answer_holds_no_other_back() {
    let rig = Rig::plain();
    let now = 1_000_000_000;
    let resumable = json!({
        "repoPath": rig.repo,
        "conversations": { "claude": { "id": "", "nativeId": "n", "cwd": "" } },
    });
    for age in 1..=5 {
        let mut one = resumable.clone();
        one["conversations"]["claude"]["id"] = json!(actor::new_id());
        let turn = cut_off_turn("t", now - age);
        write_session(&rig.dir(&format!("s{age}")), one, &[turn]);
    }
    rig.watch().await;
    let mut scripts = Vec::new();
    for id in ["s1", "s2", "s3"] {
        let script = rig.host.script(id).await;
        script.called("startTurn", 1).await;
        scripts.push(script);
    }
    let request = json!({
        "type": "approval", "id": "r", "turnId": "", "at": 1, "action": "command",
        "title": "Run it", "why": "",
        "options": [{ "id": "once", "effect": "allowOnce" }], "takesFeedback": false,
    });
    let ask = || driver(json!({ "kind": "request", "request": request }));
    scripts[0].emit(ask()).await;
    rig.host.script("s4").await.called("startTurn", 1).await;
    // Meanwhile the user switched it off.
    rig.host.world(|world| world.continues = false);
    scripts[1].emit(ask()).await;
    rig.page
        .row("s2", "its question", |row| row.phase == Phase::Waiting)
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rig.host.world(|world| world.scripts.len()), 4);
}
