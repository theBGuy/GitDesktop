//! Keep, resume, remove, discard, and the end of the app.

use super::again::{last_commit, tip};
use super::*;
use crate::git::runner::{run_git_raw, TEST_GIT_HANG_GUARD};
use crate::git::worktree::BranchCleanup;
use crate::live::checkpoint;
use crate::live::contract::{Checkpoint, ForkInput, Paused, WaitingFor};

pub(super) async fn folder_of(rig: &Rig, id: &str) -> Workspace {
    rig.manager.standing(id).await.unwrap().summary.workspace
}

pub(super) async fn side_chat(rig: &Rig, id: &str) -> String {
    let input = json!({ "id": id, "as": "side", "workspace": { "mode": "share" } });
    let input: ForkInput = serde_json::from_value(input).unwrap();
    rig.manager.fork(input).await.unwrap()
}

/// A fork that reads in the folder of the session.
pub(super) async fn fork_beside(rig: &Rig, id: &str) -> String {
    let input =
        json!({ "id": id, "as": "fork", "access": "plan", "workspace": { "mode": "share" } });
    let input: ForkInput = serde_json::from_value(input).unwrap();
    rig.manager.fork(input).await.unwrap()
}

/// Sends `text` to a session at rest, and waits until its agent has it.
pub(super) async fn asked(rig: &Rig, id: &str, text: &str) -> Script {
    let calls = |script: &Script| script.names().len();
    let before = rig.host.world(|world| world.scripts.get(id).map(calls));
    assert_eq!(rig.send(id, text).await.unwrap(), Sent::Started);
    guarded("the turn", async {
        loop {
            // A new connection has a script of its own.
            let script = rig.host.script(id).await;
            if script.names().last() == Some(&"startTurn") && Some(calls(&script)) != before {
                return script;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
}

#[tokio::test]
async fn a_kept_session_comes_back_with_its_work() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    let refused = rig.manager.keep(&id, true, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;

    // What git would delete without a word when the user's config hides new files.
    git(&rig.repo, &["config", "status.showUntrackedFiles", "no"]).await;
    let left = Path::new(&folder.path).join("left.txt");
    std::fs::write(&left, "left\n").unwrap();
    for squash in [false, true] {
        let refused = why(rig.manager.keep(&id, squash, None).await);
        assert!(refused.contains("1 file isn't committed"), "{refused}");
    }
    assert!(left.exists());
    std::fs::remove_file(left).unwrap();

    rig.manager.keep(&id, true, None).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
    let range = format!("{}..{}", folder.base, folder.branch);
    let commits = git(&rig.repo, &["log", "--format=%s", &range]).await;
    assert_eq!(
        commits, "Do it",
        "one commit, named after the first message"
    );
    let row = rig.page.row(&id, "kept", |row| row.kept).await;
    assert_eq!(row.phase, Phase::Idle);
    let tip = git(&rig.repo, &["rev-parse", &folder.branch]).await;
    let standing = rig.manager.standing(&id).await.unwrap();
    assert_eq!(
        standing.head,
        Some(tip),
        "the next turn is measured from it"
    );
    let sent = rig.send(&id, "Hello?").await;
    assert_eq!(code(sent), AgentSessionRefusal::Kept);
    let discarded = rig.manager.discard(&id, None, None).await;
    assert_eq!(code(discarded), AgentSessionRefusal::Kept);

    rig.manager.resume(&id).await.unwrap();
    assert!(Path::new(&folder.path).join("c.txt").exists());
    rig.page.row(&id, "resumed", |row| !row.kept).await;
    assert!(rig.manager.remove(&id).await.is_err(), "it isn't kept");
    rig.send(&id, "Hello?").await.unwrap();
    script.called("close", 1).await;
}

#[tokio::test]
async fn a_folder_on_another_branch_is_not_kept() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&folder.path, &["checkout", "-b", "elsewhere"]).await;
    let refused = why(rig.manager.keep(&id, true, None).await);
    assert!(refused.contains("on the branch elsewhere"), "{refused}");
    assert!(Path::new(&folder.path).exists());
    // It works on as before.
    git(&folder.path, &["checkout", &folder.branch]).await;
    rig.send(&id, "Go").await.unwrap();
}

/// A branch `side` that changes the same file as the last commit of `main`.
pub(super) async fn diverge(rig: &Rig) {
    git(&rig.repo, &["branch", "side"]).await;
    let file = Path::new(&rig.repo).join("a.txt");
    for (branch, text) in [("main", "ours\n"), ("side", "theirs\n")] {
        git(&rig.repo, &["checkout", "-q", branch]).await;
        std::fs::write(&file, text).unwrap();
        git(&rig.repo, &["commit", "-qam", branch]).await;
    }
    git(&rig.repo, &["checkout", "-q", "main"]).await;
}

pub(super) async fn conflicts(folder: &Path, how: &str) {
    let folder = folder.to_string_lossy();
    let out = run_git_raw(Some(&folder), &[how, "side"], TEST_GIT_HANG_GUARD).await;
    assert_ne!(out.unwrap().code, 0);
    assert_ne!(git(&folder, &["ls-files", "--unmerged"]).await, "");
}

pub(super) const LEFT_CONFLICTS: &str = "This turn left conflicts in 1 file, so it wasn't saved as a commit. Ask the agent to finish, or resolve them yourself.";

pub(super) fn unsaved(rig: &Rig, id: &str) -> String {
    match rig.logged(id).turns.pop().unwrap().checkpoint {
        Some(Checkpoint::None {
            detail: Some(why), ..
        }) => why,
        other => panic!("{other:?}"),
    }
}

/// The queue waits, Keep and going back refuse, Discard asks, a fork starts at the last commit,
/// and a restart changes none of that. The next turn finishes the merge.
#[tokio::test]
async fn a_merge_that_is_left_half_way_holds_the_session() {
    let rig = Rig::new().await.watched().await;
    diverge(&rig).await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    let at = Path::new(&folder.path);
    conflicts(at, "merge").await;
    let next = serde_json::from_value(prompt("Next")).unwrap();
    let sent = rig.manager.send(&id, next, Delivery::Queue, None).await;
    assert_eq!(sent.unwrap(), Sent::Queued);
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    let logged = rig.logged(&id);
    assert_eq!(logged.paused, Some(Paused::NotCommitted));
    assert_eq!(logged.queue.len(), 1);
    assert_eq!(unsaved(&rig, &id), LEFT_CONFLICTS);
    assert!(rig.manager.has_work(&id).await.unwrap(), "Discard asks");
    let says_so = |row: &SessionSummary| {
        let files = row.changes.as_ref().map(|changes| changes.files);
        row.not_committed.as_deref() == Some(LEFT_CONFLICTS) && files == Some(1)
    };
    rig.page.row(&id, "what isn't committed", says_so).await;

    let rig = {
        rig.shut_down().await;
        rig.another().watched().await
    };
    rig.page.row(&id, "what isn't committed", says_so).await;
    let first = rig.logged(&id).turns[0].id.clone();
    assert!(why(rig.manager.rewind(&id, None, true).await).contains("has conflicts in 1 file"));
    for squash in [false, true] {
        assert_eq!(
            why(rig.manager.keep(&id, squash, None).await),
            "This session's folder has conflicts in 1 file, so it can't be kept yet. Ask the agent to finish, or resolve them yourself, then keep it."
        );
        assert!(rig.logged(&id).record.removing_since.is_none());
    }
    assert!(rig.manager.has_work(&id).await.unwrap(), "Discard asks");
    assert_eq!(tip(&rig, &folder).await, folder.base);
    let marked = || std::fs::read_to_string(at.join("a.txt")).unwrap();
    assert!(marked().starts_with("<<<<<<<"));
    let copy =
        json!({ "id": id, "as": "fork", "workspace": { "mode": "worktree", "from": "main" } });
    let copy = rig
        .manager
        .fork(serde_json::from_value(copy).unwrap())
        .await;
    let copied = folder_of(&rig, &copy.unwrap()).await.path;
    let copied = std::fs::read_to_string(Path::new(&copied).join("a.txt")).unwrap();
    assert_eq!(copied.trim(), "ours");

    let script = asked(&rig, &id, "Finish the merge").await;
    assert!(marked().starts_with("<<<<<<<"));
    std::fs::write(at.join("a.txt"), "both\n").unwrap();
    git(&folder.path, &["add", "a.txt"]).await;
    script.emit(done()).await;
    let turns = |rig: &Rig| rig.logged(&id).turns;
    rig.page
        .row(&id, "its end", |row| {
            row.phase == Phase::Idle && turns(&rig).last().unwrap().checkpoint.is_some()
        })
        .await;
    assert_eq!(turns(&rig)[0].id, first);
    let is_over = |row: &SessionSummary| row.not_committed.is_none() && row.changes.is_some();
    rig.page.row(&id, "the merge's changes", is_over).await;
    let made = last_commit(&rig, &id).expect("the merge is finished");
    let parents = git(&rig.repo, &["log", "-1", "--format=%P", &made]).await;
    let theirs = git(&rig.repo, &["rev-parse", "side"]).await;
    assert_eq!(parents, format!("{} {theirs}", folder.base));
    rig.manager.keep(&id, false, None).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, made);
}

/// No turn follows that could say so. Where the user's answer is what the branch has, no file
/// differs, and only the commit ends the merge.
#[tokio::test]
async fn what_the_user_commits_by_hand_is_no_longer_uncommitted() {
    let rig = Rig::new().await.watched().await;
    diverge(&rig).await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    conflicts(Path::new(&folder.path), "merge").await;
    script.emit(done()).await;
    let says_so = |row: &SessionSummary| row.not_committed.is_some() && row.changes.is_some();
    rig.page.row(&id, "what isn't committed", says_so).await;
    git(&folder.path, &["checkout", "--ours", "a.txt"]).await;
    git(&folder.path, &["add", "a.txt"]).await;
    let branch = &folder.branch;
    assert!(!checkpoint::is_all_committed(&folder.path, branch).await);
    git(&folder.path, &["commit", "-qm", "By hand"]).await;
    assert!(checkpoint::is_all_committed(&folder.path, branch).await);

    let alive = || {
        let runtime = tokio::runtime::Handle::current();
        runtime.metrics().num_alive_tasks()
    };
    let before = alive();
    for _ in 0..3 {
        rig.manager.recount("nobody");
        rig.manager.recount(&id);
    }
    assert_eq!(alive(), before + 1, "one count at a time");
    let is_over = |row: &SessionSummary| row.not_committed.is_none() && row.phase == Phase::Idle;
    rig.page.row(&id, "the user's commit", is_over).await;
    // What the user writes next is no turn's, and any news of the session keeps it that way.
    std::fs::write(Path::new(&folder.path).join("mine.txt"), "x\n").unwrap();
    rig.manager
        .open(&id, 2, Box::new(TestPage::new()))
        .await
        .unwrap();
    let counts = |row: &SessionSummary| row.changes.as_ref().is_some_and(|it| it.files == 1);
    rig.page.row(&id, "the new file", counts).await;
    let pin = SessionPatch {
        pinned: Some(true),
        ..SessionPatch::default()
    };
    rig.manager
        .handle(&id)
        .await
        .unwrap()
        .patch(pin)
        .await
        .unwrap();
    let row = rig.page.row(&id, "the pin", |row| row.pinned).await;
    assert_eq!(row.not_committed, None);

    rig.shut_down().await;
    std::fs::remove_file(Path::new(&folder.path).join("mine.txt")).unwrap();
    let rig = rig.another().watched().await;
    rig.page.row(&id, "the same after a restart", is_over).await;
}

/// Git calls nothing of it a change of the branch's last commit that GitDesktop made.
#[tokio::test]
async fn the_agents_own_commit_and_the_conflict_after_it_both_count() {
    let rig = Rig::new().await.watched().await;
    diverge(&rig).await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    let at = Path::new(&folder.path);
    std::fs::write(at.join("own.txt"), "x\n").unwrap();
    git(&folder.path, &["add", "own.txt"]).await;
    git(&folder.path, &["commit", "-qm", "own"]).await;
    conflicts(at, "merge").await;
    script.emit(done()).await;
    let counts = |files: u32| {
        move |row: &SessionSummary| {
            row.not_committed.is_some() && row.changes.as_ref().is_some_and(|it| it.files == files)
        }
    };
    rig.page.row(&id, "both files", counts(2)).await;

    // The same refusal again, with more behind it.
    let script = asked(&rig, &id, "Go on").await;
    std::fs::write(at.join("more.txt"), "x\n").unwrap();
    script.emit(done()).await;
    rig.page.row(&id, "all three", counts(3)).await;

    // The agent gives the merge up. Its commit is all there is then.
    let script = asked(&rig, &id, "Leave it").await;
    git(&folder.path, &["merge", "--abort"]).await;
    std::fs::remove_file(at.join("more.txt")).unwrap();
    script.emit(done()).await;
    let is_over = |row: &SessionSummary| {
        row.not_committed.is_none() && row.changes.as_ref().is_some_and(|it| it.files == 1)
    };
    rig.page.row(&id, "its own commit", is_over).await;
}

/// What the user resolved is saved by Keep itself. One that began after the last turn was saved
/// is the user's to finish: git would drop it without a word.
#[tokio::test]
async fn keep_takes_a_resolved_merge_and_refuses_an_open_one() {
    let rig = Rig::new().await.watched().await;
    diverge(&rig).await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    let at = Path::new(&folder.path);
    conflicts(at, "merge").await;
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    std::fs::write(at.join("a.txt"), "both\n").unwrap();
    git(&folder.path, &["add", "a.txt"]).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let parents = git(&rig.repo, &["log", "-1", "--format=%P", &folder.branch]).await;
    assert_eq!(parents.split(' ').count(), 2);

    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let merge = ["merge", "-q", "-s", "ours", "--no-commit", "side"];
    git(&folder.path, &merge).await;
    for squash in [false, true] {
        assert_eq!(
            why(rig.manager.keep(&id, squash, None).await),
            "This session's folder is in the middle of a merge, so it can't be kept yet. Ask the agent to finish or cancel the merge, or do it yourself, then keep it."
        );
    }
    git(&folder.path, &["merge", "--abort"]).await;
    let file = Path::new(&folder.path).join("a.txt");
    git(&folder.path, &["checkout", "-qb", "elsewhere"]).await;
    conflicts(Path::new(&folder.path), "cherry-pick").await;
    std::fs::write(&file, "both\n").unwrap();
    git(&folder.path, &["add", "a.txt"]).await;
    let refused = why(rig.manager.keep(&id, true, None).await);
    assert!(
        refused.contains("finish or cancel the cherry-pick"),
        "{refused}"
    );
    git(&folder.path, &["cherry-pick", "--abort"]).await;
    git(&folder.path, &["checkout", "-q", &folder.branch]).await;
    conflicts(Path::new(&folder.path), "rebase").await;
    std::fs::write(Path::new(&folder.path).join("a.txt"), "both\n").unwrap();
    git(&folder.path, &["add", "a.txt"]).await;
    let refused = why(rig.manager.keep(&id, true, None).await);
    assert!(refused.contains("in the middle of a rebase"), "{refused}");
    assert!(rig.manager.has_work(&id).await.unwrap());
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
}

#[tokio::test]
async fn a_removed_session_leaves_its_branch() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    rig.manager.remove(&id).await.unwrap();
    rig.page.gone(&id).await;
    assert!(!rig.dir(&id).exists());
    let branch = git(&rig.repo, &["branch", "--list", &folder.branch]).await;
    assert_eq!(branch, folder.branch);
    assert_eq!(rig.host.world(|world| world.forgotten.len()), 1);
}

#[tokio::test]
async fn discard_deletes_all_of_a_session_once_nobody_reads_in_it() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let hidden = format!("refs/gitdesktop/checkpoints/{id}/0-replaced");
    git(&rig.repo, &["update-ref", &hidden, "HEAD"]).await;
    let copy = fork_beside(&rig, &id).await;
    let refused = rig.manager.discard(&id, None, None).await;
    assert!(why(refused).contains("\"Do it (fork)\" uses this session's folder"));
    assert!(Path::new(&folder.path).exists() && rig.dir(&id).exists());
    assert_eq!(rig.manager.discard(&copy, None, None).await.unwrap(), None);
    rig.page.gone(&copy).await;

    rig.send(&id, "Work").await.unwrap();
    script.called("startTurn", 2).await;
    let refused = rig.manager.discard(&id, None, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    std::fs::write(Path::new(&folder.path).join("dirty"), "").unwrap();
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    rig.page.gone(&id).await;
    assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
    let refs = ["for-each-ref", "--format=%(refname)"];
    assert_eq!(git(&rig.repo, &refs).await, "refs/heads/main");
    let gone = rig.send(&id, "Hello?").await;
    assert_eq!(code(gone), AgentSessionRefusal::UnknownSession);
}

#[tokio::test]
async fn discard_takes_a_resting_side_chat_along() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let side = side_chat(&rig, &id).await;
    let chat = asked(&rig, &side, "What is it?").await;
    let is_whole = || {
        let there = [Path::new(&folder.path), &rig.dir(&id), &rig.dir(&side)];
        there.iter().all(|one| one.exists())
    };
    let refused = why(rig.manager.discard(&id, None, None).await);
    assert!(
        refused.contains("a side chat of this session, is still working"),
        "{refused}"
    );
    assert!(is_whole() && rig.logged(&id).record.removing_since.is_none());
    chat.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    rig.page.row(&side, "its end", idle).await;

    // The session itself works, so its side chat is given back.
    rig.send(&id, "Work").await.unwrap();
    script.called("startTurn", 2).await;
    let refused = rig.manager.discard(&id, None, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    assert!(is_whole());
    let chat = asked(&rig, &side, "And now?").await;
    chat.emit(done()).await;
    script.emit(done()).await;
    rig.page.row(&side, "its second end", idle).await;
    rig.page.row(&id, "its end", idle).await;

    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    for gone in [&side, &id] {
        rig.page.gone(gone).await;
        assert!(!rig.dir(gone).exists());
    }
    assert!(!Path::new(&folder.path).exists());
    assert_eq!(rig.host.world(|world| world.forgotten.len()), 2);
}

/// Without a folder at stake it is the same, and one that works keeps the others too.
#[tokio::test]
async fn a_side_chat_that_works_holds_a_plan_session() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let mut chats = Vec::new();
    for _ in 0..3 {
        chats.push(side_chat(&rig, &id).await);
    }
    let rig = &rig;
    let finish = |id: String, script: Script| async move {
        script.emit(done()).await;
        rig.page
            .row(&id, "its end", |row| row.phase == Phase::Idle)
            .await;
    };
    // Whichever comes up first when the others are put away.
    for busy in &chats {
        let working = asked(rig, busy, "What is it?").await;
        let refused = rig.manager.discard(&id, None, None).await;
        assert_eq!(code(refused), AgentSessionRefusal::Running);
        for rests in chats.iter().chain([&id]).filter(|one| *one != busy) {
            let script = asked(rig, rests, "Hello?").await;
            finish(rests.clone(), script).await;
        }
        finish(busy.clone(), working).await;
    }
    assert_eq!(rig.manager.discard(&id, None, None).await.unwrap(), None);
    assert!(rig.manager.list().standings().is_empty());
}

#[tokio::test]
async fn a_session_of_a_deleted_repository_can_still_be_discarded() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    std::fs::rename(&rig.repo, rig.root.path().join("moved")).unwrap();
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::NotRequested.into()));
    assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
}

#[tokio::test]
async fn discarding_a_checkout_session_touches_no_file() {
    let rig = Rig::new().await.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, _) = rig.finished(checkout, "b.txt").await;
    let row = rig
        .page
        .row(&id, "its changes", |row| row.changes.is_some())
        .await;
    assert_eq!(row.changes.unwrap().files, 1);
    assert!(!rig.manager.has_work(&id).await.unwrap());
    assert_eq!(rig.manager.discard(&id, None, None).await.unwrap(), None);
    assert!(Path::new(&rig.repo).join("b.txt").exists());
    let refs = ["for-each-ref", "--format=%(refname)"];
    assert_eq!(git(&rig.repo, &refs).await, "refs/heads/main");
}

#[tokio::test]
async fn any_doubt_counts_as_work() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    let has_work = || async { rig.manager.has_work(&id).await.unwrap() };
    assert!(!has_work().await, "it is as it began");
    let file = Path::new(&folder.path).join("new");
    std::fs::write(&file, "").unwrap();
    assert!(has_work().await, "an uncommitted file");
    std::fs::remove_file(&file).unwrap();
    git(&folder.path, &["checkout", "--detach"]).await;
    assert!(has_work().await, "another branch");
    git(&folder.path, &["checkout", &folder.branch]).await;
    assert!(!has_work().await);
    rig.send(&id, "Work").await.unwrap();
    script.called("startTurn", 2).await;
    assert!(has_work().await, "a turn runs");
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    std::fs::rename(&folder.path, rig.root.path().join("away")).unwrap();
    assert!(has_work().await, "the folder can't be read");
}

// ------------------------------------------------------------- the row while it works

#[tokio::test]
async fn a_row_says_what_a_session_waits_for_and_since_when() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.started(plan()).await;
    let row = rig
        .page
        .row(&id, "running", |row| row.phase == Phase::Running)
        .await;
    let began = row.since.expect("since when it runs");
    let ask = |id: &str, action: &str, at: i64| {
        let request = json!({
            "type": "approval", "id": id, "turnId": "", "at": at, "action": action,
            "title": "Run it", "why": "",
            "options": [{ "id": "once", "effect": "allowOnce" }], "takesFeedback": false,
        });
        driver(json!({ "kind": "request", "request": request }))
    };
    script.emit(ask("r2", "network", 500)).await;
    script.emit(ask("r1", "command", 400)).await;
    let row = rig
        .page
        .row(&id, "two requests", |row| row.approvals == 2)
        .await;
    assert_eq!(row.phase, Phase::Waiting);
    assert_eq!(
        (row.since, row.waiting_for),
        (Some(400), Some(WaitingFor::Command))
    );
    assert!(row.unread);
    let requests = rig.logged(&id).requests;
    for request in requests.iter().filter_map(Request::id) {
        let yes = Reply::Approve {
            option_id: "once".into(),
        };
        rig.manager.reply(&id, request.into(), yes).await.unwrap();
    }
    let row = rig
        .page
        .row(&id, "running again", |row| row.phase == Phase::Running)
        .await;
    let asks = json!({
        "type": "approval", "id": "r3", "turnId": "", "at": 600, "action": "mcp",
        "title": "Let Claude ask Codex?", "why": "",
        "asks": { "agent": "codex", "task": "x" },
        "options": [{ "id": "once", "effect": "allowOnce" }], "takesFeedback": false,
    });
    script
        .emit(driver(json!({ "kind": "request", "request": asks })))
        .await;
    let asking = rig
        .page
        .row(&id, "another agent", |row| row.approvals == 1)
        .await;
    assert_eq!(json!(asking.waiting_for), "agent");
    let request = rig.logged(&id).requests[0].id().unwrap().into();
    let yes = Reply::Approve {
        option_id: "once".into(),
    };
    rig.manager.reply(&id, request, yes).await.unwrap();
    rig.page
        .row(&id, "running once more", |row| row.phase == Phase::Running)
        .await;
    assert!(row.since.unwrap() > began && row.waiting_for.is_none());

    script.emit(tool("job", "running")).await;
    script.emit(done()).await;
    let row = rig
        .page
        .row(&id, "background work", |row| row.background)
        .await;
    assert_eq!((row.phase, row.since), (Phase::Idle, None));
    assert_eq!(row.last.unwrap().outcome, Outcome::Done);
    let refused = rig.manager.discard(&id, None, None).await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    script.emit(tool("job", "done")).await;
    rig.page.row(&id, "its end", |row| !row.background).await;

    let seen = json!({ "seenSeq": u64::MAX >> 11 });
    let seen = serde_json::from_value(seen).unwrap();
    rig.manager.configure(&id, seen).await.unwrap();
    rig.page.row(&id, "seen", |row| !row.unread).await;
}

// ------------------------------------------------------------- the end of the app

#[tokio::test]
async fn an_end_before_the_first_look_does_nothing() {
    let rig = Rig::plain();
    write_session(&rig.dir("s1"), json!({}), &[cut_off_turn("t", 1)]);
    rig.host.world(|world| world.imports = true);
    let before = std::fs::read(rig.dir("s1").join("log.jsonl")).unwrap();
    rig.shut_down().await;
    assert!(!*rig.manager.0.loaded.lock().await, "it read the list");
    rig.watch().await;
    assert_eq!(rig.page.kinds(), ["all"], "a list is shown, nothing starts");
    assert!(!rig.manager.0.started.load(Ordering::SeqCst));
    let after = std::fs::read(rig.dir("s1").join("log.jsonl")).unwrap();
    assert_eq!(before, after);

    // The update didn't install.
    rig.manager.reopen();
    rig.watch().await;
    rig.page
        .until("the import", |events| {
            events.iter().any(|e| e["kind"] == "import").then_some(())
        })
        .await;
}

#[tokio::test]
async fn sessions_start_again_after_an_update_that_did_not_install() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.started(plan()).await;
    script.emit(native_id("n1")).await;
    rig.shut_down().await;
    assert!(rig.manager.create(rig.input(plan())).await.is_err());
    let page = || Box::new(TestPage::new());
    assert!(rig.manager.open(&id, 1, page()).await.is_err());
    let calls = script.names();
    rig.manager.reopen();
    let shown = rig.manager.open(&id, 1, page()).await.unwrap();
    assert_eq!(shown.turns[0].outcome, Some(Outcome::Interrupted));
    assert_eq!(script.names(), calls, "nothing goes on by itself");
    rig.manager.go_on(&id).await.unwrap();
    rig.host.script(&id).await.called("startTurn", 1).await;
    rig.started(plan()).await;
}

/// What comes back for a call with the session's own key; "" = nobody took it.
async fn answer_to(server: &ResolvedMcp) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let env = |at: usize| server.0.env[at].value.clone();
    let port: u16 = env(0).parse().unwrap();
    let Ok(mut stream) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
        return String::new();
    };
    let line = json!({ "v": 1, "key": env(1), "tool": "ask_agent", "input": {} });
    let _ = stream.write_all(format!("{line}\n").as_bytes()).await;
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer).await;
    answer
}

#[tokio::test]
async fn an_agents_call_is_answered_from_the_first_watch_to_the_end_and_after_a_reopen() {
    let heard = "{\"text\":\"GitDesktop doesn't understand this call.\",\"failed\":true}\n";
    let rig = Rig::plain();
    let door = rig.host.0.door.clone();
    rig.manager.reopen();
    assert!(door.server_for("s1").is_err(), "nobody watches yet");
    rig.watch().await;
    let server = door.server_for("s1").unwrap();
    assert_eq!(guarded("an answer", answer_to(&server)).await, heard);
    // A page that was loaded again.
    rig.watch().await;
    assert_eq!(guarded("an answer", answer_to(&server)).await, heard);

    rig.shut_down().await;
    assert_eq!(guarded("the end", answer_to(&server)).await, "");
    assert!(door.server_for("s1").is_err());
    // As when the end comes while the first watch still works.
    rig.manager.open_door();
    assert!(door.server_for("s1").is_err());
    rig.manager.reopen();
    let server = door.server_for("s1").unwrap();
    assert_eq!(guarded("an answer", answer_to(&server)).await, heard);
}

#[tokio::test]
async fn a_discarded_session_takes_its_key_along() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.started(plan()).await;
    script.emit(done()).await;
    rig.page.row(&id, "its end", |row| row.last.is_some()).await;
    let server = rig.host.0.door.server_for(&id).unwrap();
    assert!(!guarded("an answer", answer_to(&server)).await.is_empty());
    rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(guarded("the end", answer_to(&server)).await, "");
}

#[tokio::test]
async fn the_end_waits_for_a_folder_that_is_being_made() {
    let rig = Rig::new().await.watched().await;
    let moving = rig.manager.begin_move().await.unwrap();
    let ending = tokio::spawn({
        let manager = rig.manager.clone();
        async move { manager.shutdown().await }
    });
    let refused = guarded("the refusal", async {
        while rig.manager.may_start().is_ok() {
            tokio::task::yield_now().await;
        }
    });
    refused.await;
    assert!(!ending.is_finished(), "it didn't wait");
    drop(moving);
    guarded("the end", ending).await.unwrap();
}
