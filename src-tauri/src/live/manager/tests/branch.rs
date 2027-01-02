//! A session finds its branch under any name, and puts it back after a join that was cut off.

use super::again::{last_commit, tip};
use super::cut_off::marked;
use super::end::{folder_of, fork_beside};
use super::*;
use crate::git::branches::exact_branch_tip;
use crate::git::branches::tests::is_aliased;
use crate::git::worktree::{list_worktree_records, BranchCleanup};
use crate::live::checkpoint::BranchNote;
use crate::live::contract::{RemovingBy, WhyNot};
use crate::live::manager::DiscardOutcome;

pub(super) const NEW: &str = "feat/mine";

pub(super) async fn note_join(rig: &Rig, id: &str, folder: &Workspace, logged: &str) {
    for (name, to) in [("joining", logged), ("joining-from", &folder.base)] {
        let hidden = format!("refs/gitdesktop/checkpoints/{id}/{name}");
        git(&rig.repo, &["update-ref", &hidden, to]).await;
    }
}

/// A join of the session's commits that died after its reset: the branch is where the session
/// began, and only the hidden refs lead to its commits. Gives the last of those.
pub(super) async fn joins_half_way(rig: &Rig, id: &str, folder: &Workspace) -> String {
    let logged = last_commit(rig, id).unwrap();
    note_join(rig, id, folder, &logged).await;
    git(&folder.path, &["reset", "--soft", &folder.base]).await;
    logged
}

/// The same for a session that is kept.
pub(super) async fn kept_half_way(rig: &Rig) -> (String, Workspace, String) {
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(rig, &id).await;
    let logged = last_commit(rig, &id).unwrap();
    rig.manager.keep(&id, false, None).await.unwrap();
    note_join(rig, &id, &folder, &logged).await;
    git(&rig.repo, &["branch", "-f", &folder.branch, &folder.base]).await;
    (id, folder, logged)
}

pub(super) const BOTH: &str = "joining\njoining-from";

/// What a join that was cut off left to tell of it.
pub(super) async fn joining(rig: &Rig, id: &str) -> String {
    let hidden = format!("refs/gitdesktop/checkpoints/{id}/joining*");
    let args = ["for-each-ref", "--format=%(refname:lstrip=4)", &hidden];
    git(&rig.repo, &args).await
}

pub(super) async fn branch_at(rig: &Rig, name: &str) -> String {
    let tip = exact_branch_tip(&rig.repo, name).await.unwrap();
    tip.unwrap_or_default()
}

pub(super) async fn mark_of(rig: &Rig, name: &str) -> String {
    let key = format!("branch.{name}.gitdesktopSession");
    git(&rig.repo, &["config", "--default", "", "--get", &key]).await
}

/// The user's own rename, as from a terminal.
pub(super) async fn renamed(rig: &Rig, folder: &Workspace, to: &str) {
    git(&rig.repo, &["branch", "-m", &folder.branch, to]).await;
}

pub(super) async fn is_on(folder: &Workspace) -> String {
    git(&folder.path, &["symbolic-ref", "--short", "HEAD"]).await
}

/// Holds the branch up for every git that wants to move it.
pub(super) fn lock_of(rig: &Rig, folder: &Workspace) -> PathBuf {
    let heads = Path::new(&rig.repo).join(".git/refs/heads");
    heads.join(format!("{}.lock", folder.branch))
}

/// The end of a turn that its agent has.
pub(super) async fn ends(rig: &Rig, id: &str, script: &Script) {
    script.emit(done()).await;
    rig.page
        .row(id, "the end of the turn", |row| row.phase == Phase::Idle)
        .await;
}

/// A turn that writes `file`, in a run of the app that has had none of this session yet.
pub(super) async fn a_turn(rig: &Rig, id: &str, folder: &Workspace, file: &str) {
    rig.send(id, "And one more").await.unwrap();
    let script = rig.host.script(id).await;
    script.called("startTurn", 1).await;
    std::fs::write(Path::new(&folder.path).join(file), "new\n").unwrap();
    ends(rig, id, &script).await;
}

/// Where a session's folder went after such a join.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Gone {
    Deleted,
    /// With git, so that another folder has the branch open.
    Moved,
    /// A Keep began to remove it.
    HalfRemoved,
}

impl Gone {
    pub(super) async fn goes(self, rig: &Rig, id: &str, folder: &Workspace) {
        let path = Path::new(&folder.path);
        match self {
            Self::Deleted => delete_when_free(&folder.path).await,
            Self::Moved => {
                let to = moved(folder);
                git(&rig.repo, &["worktree", "move", &folder.path, &to]).await;
            }
            Self::HalfRemoved => {
                marked(rig, id, RemovingBy::Keep).await;
                std::fs::remove_file(path.join(".git")).unwrap();
                std::fs::remove_file(path.join("a.txt")).unwrap();
            }
        }
    }
}

pub(super) fn moved(folder: &Workspace) -> String {
    format!("{}-moved", folder.path)
}

/// Something of the user's own at the path of a session's folder.
fn takes_the_place(folder: &Workspace) {
    std::fs::create_dir(&folder.path).unwrap();
    std::fs::write(Path::new(&folder.path).join("mine.txt"), "").unwrap();
}

// ------------------------------------------------------------- without a folder

#[tokio::test]
async fn a_resume_after_a_join_that_was_cut_off_loses_no_commit() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    rig.shut_down().await;
    delete_when_free(&folder.path).await;

    let next = rig.another().watched().await;
    next.manager.resume(&id).await.unwrap();
    a_turn(&next, &id, &folder, "d.txt").await;
    let changed = ["show", "--format=%P", "--name-status", &folder.branch];
    let changed = git(&rig.repo, &changed).await;
    assert_eq!(changed, format!("{logged}\n\nA\td.txt"));
    assert_eq!(last_commit(&next, &id), Some(tip(&next, &folder).await));
    assert_eq!(joining(&next, &id).await, "");
}

#[tokio::test]
async fn a_keep_without_a_folder_puts_the_commits_back() {
    let rig = Rig::new().await.watched().await;
    for gone in [Gone::Deleted, Gone::HalfRemoved, Gone::Moved] {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = joins_half_way(&rig, &id, &folder).await;
        gone.goes(&rig, &id, &folder).await;
        let kept = rig.manager.keep(&id, false, None).await;
        assert!(kept.is_ok(), "{gone:?}: {kept:?}");
        assert!(!Path::new(&folder.path).exists(), "{gone:?}");
        // Nobody moves a branch that another folder has open.
        let (at, left) = match gone {
            Gone::Moved => (&folder.base, BOTH),
            _ => (&logged, ""),
        };
        assert_eq!(&tip(&rig, &folder).await, at, "{gone:?}");
        assert_eq!(joining(&rig, &id).await, left, "{gone:?}");
    }
}

#[tokio::test]
async fn a_resume_puts_the_commits_back_before_it_builds_the_folder() {
    let rig = Rig::new().await.watched().await;
    for is_kept in [true, false] {
        let (id, folder, logged) = match is_kept {
            true => kept_half_way(&rig).await,
            false => {
                let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
                let folder = folder_of(&rig, &id).await;
                let logged = joins_half_way(&rig, &id, &folder).await;
                Gone::HalfRemoved.goes(&rig, &id, &folder).await;
                (id, folder, logged)
            }
        };
        rig.manager.resume(&id).await.unwrap();
        assert_eq!(tip(&rig, &folder).await, logged, "{is_kept}");
        assert_eq!(joining(&rig, &id).await, "", "{is_kept}");
        for file in ["a.txt", "b.txt", "c.txt"] {
            assert!(Path::new(&folder.path).join(file).exists(), "{is_kept}");
        }
        assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
    }
}

#[tokio::test]
async fn a_resume_builds_no_folder_while_the_commits_arent_back() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    Gone::Moved.goes(&rig, &id, &folder).await;
    let refused = why(rig.manager.resume(&id).await);
    let said = format!("{} is open in ", folder.branch);
    assert!(refused.starts_with(&said), "{refused}");
    let way_out = "-moved. Switch that folder to another branch, then resume.";
    assert!(refused.ends_with(way_out), "{refused}");
    assert!(!Path::new(&folder.path).exists());
    assert_eq!(joining(&rig, &id).await, BOTH);

    git(&moved(&folder), &["reset", "--hard"]).await;
    git(&moved(&folder), &["switch", "--detach"]).await;
    let lock = lock_of(&rig, &folder);
    std::fs::write(&lock, "").unwrap();
    assert!(rig.manager.resume(&id).await.is_err());
    assert!(!Path::new(&folder.path).exists());
    assert_eq!(joining(&rig, &id).await, BOTH);
    std::fs::remove_file(lock).unwrap();
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, logged);
    assert!(Path::new(&folder.path).join("c.txt").exists());
}

#[tokio::test]
async fn a_resume_names_the_folder_that_has_the_branch_open() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    git(&rig.repo, &["switch", &folder.branch]).await;
    let refused = why(rig.manager.resume(&id).await);
    let branch = &folder.branch;
    assert_eq!(refused, format!("{branch} is open in this repository's folder. Switch that folder to another branch, then resume."));
    let record = rig.logged(&id).record;
    assert!(record.kept && record.removing_since.is_none());
    git(&rig.repo, &["switch", "main"]).await;
    rig.manager.resume(&id).await.unwrap();
}

/// Sessions whose folders are under a link, as the temp folder of macOS is: git lists them without it.
async fn under_a_link() -> Rig {
    let Rig { root, repo, .. } = Rig::new().await;
    let (real, link) = (root.path().join("real"), root.path().join("link"));
    std::fs::create_dir(&real).unwrap();
    #[cfg(windows)]
    crate::test_junction::make_junction(&link, &real);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let host = TestHost::over(root.path(), link.join("worktrees"), "w");
    Rig::with(root, repo, host).watched().await
}

/// Git's entry for the session's worktree.
fn entry_of(rig: &Rig, id: &str) -> PathBuf {
    Path::new(&rig.repo).join(".git/worktrees").join(id)
}

/// The end of the app in the middle of a build: the folder is gone, and git's entry for it stays
/// locked, so that no list calls it prunable.
async fn goes_with_its_entry_locked(rig: &Rig, id: &str, path: &str) {
    marked(rig, id, RemovingBy::Resume).await;
    std::fs::write(entry_of(rig, id).join("locked"), "initializing").unwrap();
    delete_when_free(path).await;
    let listed = list_worktree_records(&rig.repo).await.unwrap();
    let own = listed.iter().find(|one| one.path.contains(id)).unwrap();
    assert!(own.prunable.is_none() && own.path != path, "{own:?}");
}

#[tokio::test]
async fn a_folder_that_is_gone_under_a_link_is_still_the_sessions() {
    let rig = under_a_link().await;
    for ends_in in [RemovingBy::Resume, RemovingBy::Keep, RemovingBy::Discard] {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = joins_half_way(&rig, &id, &folder).await;
        goes_with_its_entry_locked(&rig, &id, &folder.path).await;
        match ends_in {
            RemovingBy::Keep => rig.manager.keep(&id, false, None).await.unwrap(),
            RemovingBy::Discard => {
                let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
                assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
                assert!(!entry_of(&rig, &id).exists() && !rig.dir(&id).exists());
                assert_eq!(joining(&rig, &id).await, "");
                continue;
            }
            _ => {
                rig.manager.resume(&id).await.unwrap();
                for file in ["a.txt", "b.txt", "c.txt"] {
                    assert!(Path::new(&folder.path).join(file).exists(), "{file}");
                }
                assert!(!entry_of(&rig, &id).join("locked").exists());
                assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
            }
        }
        assert_eq!(tip(&rig, &folder).await, logged, "{ends_in:?}");
        assert_eq!(joining(&rig, &id).await, "", "{ends_in:?}");
        let is_built = Path::new(&folder.path).exists();
        assert_eq!(is_built, ends_in == RemovingBy::Resume);
        assert_eq!(entry_of(&rig, &id).exists(), is_built, "{ends_in:?}");
    }
}

/// Also one that is gone itself.
#[tokio::test]
async fn another_folder_under_a_link_still_has_the_branch_open() {
    let rig = under_a_link().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    Gone::Moved.goes(&rig, &id, &folder).await;
    for is_gone in [false, true] {
        if is_gone {
            goes_with_its_entry_locked(&rig, &id, &moved(&folder)).await;
        }
        let refused = why(rig.manager.resume(&id).await);
        let said = format!("{} is open in ", folder.branch);
        assert!(refused.starts_with(&said), "{is_gone}: {refused}");
        let way_out = "-moved. Switch that folder to another branch, then resume.";
        assert!(refused.ends_with(way_out), "{is_gone}: {refused}");
        assert!(!Path::new(&folder.path).exists(), "{is_gone}");
    }
}

/// Where the disk folds letter case git lets a second folder have the branch then. Elsewhere that
/// is a branch of its own.
#[tokio::test]
async fn a_resume_makes_no_second_folder_beside_another_spelling() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let twin = folder.branch.to_uppercase();
    let folds = is_aliased(&rig.repo, &twin).await;
    if !folds {
        git(&rig.repo, &["branch", &twin]).await;
    }
    git(&rig.repo, &["switch", &twin]).await;
    let resumed = rig.manager.resume(&id).await;
    assert_eq!(Path::new(&folder.path).exists(), !folds);
    if folds {
        let branch = &folder.branch;
        assert_eq!(why(resumed), format!("{branch} is open in this repository's folder. Switch that folder to another branch, then resume."));
        assert!(rig.logged(&id).record.kept);
        git(&rig.repo, &["switch", "main"]).await;
        rig.manager.resume(&id).await.unwrap();
    }
    assert_eq!(is_on(&folder).await, folder.branch);
}

/// Git lets nobody switch there until that is over.
#[tokio::test]
async fn a_resume_names_the_rebase_that_its_branch_is_part_of() {
    let rig = Rig::new().await.watched().await;
    for is_main in [true, false] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        rig.manager.keep(&id, false, None).await.unwrap();
        let branch = &folder.branch;
        let other = rig.root.path().join("other").to_string_lossy().into_owned();
        let (at, place) = match is_main {
            true => {
                git(&rig.repo, &["switch", branch]).await;
                (&rig.repo, "this repository's folder".to_string())
            }
            false => {
                git(&rig.repo, &["worktree", "add", &other, branch]).await;
                let listed = list_worktree_records(&rig.repo).await.unwrap();
                (&other, listed[1].path.clone())
            }
        };
        let rebase = ["rebase", "--exec", "exit 1", "HEAD~1"];
        let stopped = run_git(Some(at), &rebase, TEST_GIT_HANG_GUARD).await;
        assert!(stopped.is_err());
        let refused = why(rig.manager.resume(&id).await);
        assert_eq!(refused, format!("{branch} is part of a rebase or bisect in {place}. Finish or cancel that, then resume."));
        git(at, &["rebase", "--abort"]).await;
        let refused = why(rig.manager.resume(&id).await);
        assert_eq!(
            refused,
            format!(
                "{branch} is open in {place}. Switch that folder to another branch, then resume."
            )
        );
        git(at, &["switch", if is_main { "main" } else { "--detach" }]).await;
        rig.manager.resume(&id).await.unwrap();
    }
}

/// Nothing is open in a folder that is gone.
#[tokio::test]
async fn a_resume_minds_no_record_of_its_own_lost_folder() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    delete_when_free(&folder.path).await;
    let listed = list_worktree_records(&rig.repo).await.unwrap();
    let own = listed.iter().find(|one| one.path.ends_with(&id)).unwrap();
    assert!(own.prunable.is_some());
    rig.manager.resume(&id).await.unwrap();
    assert!(Path::new(&folder.path).join("b.txt").exists());
}

/// The last thing that leads to the commits goes only once they are on their branch again.
#[tokio::test]
async fn a_discard_puts_the_commits_of_a_users_branch_back() {
    let rig = Rig::new().await.watched().await;
    let all = [Gone::Deleted, Gone::HalfRemoved, Gone::Moved];
    for gone in [None].into_iter().chain(all.map(Some)) {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = joins_half_way(&rig, &id, &folder).await;
        let name = format!("feat/{id}");
        renamed(&rig, &folder, &name).await;
        if let Some(gone) = gone {
            gone.goes(&rig, &id, &folder).await;
        }
        let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
        assert_eq!(outcome.branch_cleanup, BranchCleanup::NotRequested);
        assert_eq!(outcome.branch_stayed.as_ref(), Some(&name), "{gone:?}");
        assert!(!rig.dir(&id).exists());
        assert_eq!(mark_of(&rig, &name).await, "", "{gone:?}");
        let (at, left) = match gone {
            Some(Gone::Moved) => (&folder.base, BOTH),
            _ => (&logged, ""),
        };
        assert_eq!(&branch_at(&rig, &name).await, at, "{gone:?}");
        assert_eq!(joining(&rig, &id).await, left, "{gone:?}");
    }
}

#[tokio::test]
async fn a_discard_keeps_what_leads_to_commits_that_arent_back() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    let other = format!("refs/gitdesktop/checkpoints/{id}/0-replaced");
    git(&rig.repo, &["update-ref", &other, "HEAD"]).await;
    Gone::Moved.goes(&rig, &id, &folder).await;
    takes_the_place(&folder);
    let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
    assert_eq!(outcome.branch_cleanup, BranchCleanup::SparedUnreadable);
    assert_eq!(outcome.branch_stayed, None, "it has a name of ours");
    assert_eq!(joining(&rig, &id).await, BOTH);
    let hidden = format!("refs/gitdesktop/checkpoints/{id}/joining");
    assert_eq!(git(&rig.repo, &["rev-parse", &hidden]).await, logged);
    assert_eq!(git(&rig.repo, &["for-each-ref", &other]).await, "");
    assert_eq!(mark_of(&rig, &folder.branch).await, "");
}

#[tokio::test]
async fn a_remove_puts_the_commits_back() {
    let rig = Rig::new().await.watched().await;
    for is_held in [false, true] {
        let (id, folder, logged) = kept_half_way(&rig).await;
        let lock = lock_of(&rig, &folder);
        if is_held {
            std::fs::write(&lock, "").unwrap();
        }
        rig.manager.remove(&id).await.unwrap();
        let (at, left) = match is_held {
            true => (&folder.base, BOTH),
            false => (&logged, ""),
        };
        assert_eq!(&tip(&rig, &folder).await, at, "{is_held}");
        assert_eq!(joining(&rig, &id).await, left, "{is_held}");
        assert_eq!(mark_of(&rig, &folder.branch).await, "");
        let _ = std::fs::remove_file(lock);
    }
}

/// What the join noted is all that leads to them then.
#[tokio::test]
async fn a_remove_keeps_the_commits_of_a_branch_that_is_gone() {
    let rig = Rig::new().await.watched().await;
    let (id, folder, logged) = kept_half_way(&rig).await;
    git(&rig.repo, &["branch", "-D", &folder.branch]).await;
    rig.manager.remove(&id).await.unwrap();
    assert!(!rig.dir(&id).exists());
    assert_eq!(joining(&rig, &id).await, BOTH);
    let hidden = format!("refs/gitdesktop/checkpoints/{id}/joining");
    assert_eq!(git(&rig.repo, &["rev-parse", &hidden]).await, logged);

    // Whoever discards a session wants them gone with its branch.
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    joins_half_way(&rig, &id, &folder).await;
    let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
    assert_eq!(outcome.branch_cleanup, BranchCleanup::Deleted);
    assert_eq!(joining(&rig, &id).await, "");
}

// ------------------------------------------------------------- turns

#[tokio::test]
async fn a_turn_after_a_join_that_was_cut_off_goes_on_from_the_commits() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    rig.shut_down().await;
    let next = rig.another().watched().await;
    a_turn(&next, &id, &folder, "d.txt").await;
    let changed = ["show", "--format=%P", "--name-status", &folder.branch];
    let changed = git(&rig.repo, &changed).await;
    assert_eq!(changed, format!("{logged}\n\nA\td.txt"));
    assert_eq!(joining(&next, &id).await, "");
}

/// The work stays in the folder while the earlier commits can't be put back below it.
#[tokio::test]
async fn a_turn_waits_with_its_commit_until_the_others_are_back() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    let lock = lock_of(&rig, &folder);
    std::fs::write(&lock, "").unwrap();
    rig.send(&id, "And d.txt").await.unwrap();
    script.called("startTurn", 3).await;
    std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    assert_eq!(tip(&rig, &folder).await, folder.base);
    assert_eq!(joining(&rig, &id).await, BOTH);
    let last = rig.logged(&id).turns.pop().unwrap().checkpoint;
    let Some(Checkpoint::None {
        detail: Some(why), ..
    }) = last
    else {
        panic!("{last:?}");
    };
    assert!(why.contains(".lock"), "{why}");

    std::fs::remove_file(lock).unwrap();
    rig.send(&id, "And e.txt").await.unwrap();
    script.called("startTurn", 4).await;
    std::fs::write(Path::new(&folder.path).join("e.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    assert_eq!(joining(&rig, &id).await, "");
    let range = format!("{}..{}", folder.base, folder.branch);
    let files = ["log", "--reverse", "--format=", "--name-only", &range];
    let files = git(&rig.repo, &files).await;
    assert_eq!(files, "b.txt\nc.txt\nd.txt\ne.txt");
    let is_there = ["merge-base", "--is-ancestor", &logged, &folder.branch];
    git(&rig.repo, &is_there).await;
    assert_eq!(last_commit(&rig, &id), Some(tip(&rig, &folder).await));
}

#[tokio::test]
async fn a_turn_over_a_join_that_landed_unseen_notes_its_commit() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    joins_half_way(&rig, &id, &folder).await;
    git(&folder.path, &["commit", "-m", "Do it"]).await;
    let landed = tip(&rig, &folder).await;
    assert_ne!(last_commit(&rig, &id).as_ref(), Some(&landed));
    rig.shut_down().await;

    let next = rig.another().watched().await;
    next.send(&id, "Go on").await.unwrap();
    let script = next.host.script(&id).await;
    script.called("startTurn", 1).await;
    assert_eq!(last_commit(&next, &id).as_ref(), Some(&landed));
    assert_eq!(joining(&next, &id).await, BOTH);
    ends(&next, &id, &script).await;
    assert_eq!(joining(&next, &id).await, "");
    let last = next.logged(&id).turns.pop().unwrap().checkpoint;
    let is_none = matches!(last, Some(Checkpoint::None { .. }));
    assert!(is_none, "the join is no work of this turn's: {last:?}");
    assert_eq!(tip(&next, &folder).await, landed);
}

#[tokio::test]
async fn a_turn_commits_on_a_branch_that_was_renamed_by_hand() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "And c.txt").await.unwrap();
    script.called("startTurn", 2).await;
    renamed(&rig, &folder, NEW).await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    let expected = Workspace {
        branch: NEW.into(),
        ..folder
    };
    assert_eq!(rig.logged(&id).record.workspace, expected);
    assert_eq!(last_commit(&rig, &id), Some(branch_at(&rig, NEW).await));
    let file = format!("{NEW}:c.txt");
    assert_eq!(git(&rig.repo, &["show", &file]).await, "new");
}

#[tokio::test]
async fn going_back_finds_the_branch_and_its_commits() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let first = rig.logged(&id).turns.remove(0);
    let Some(Checkpoint::Commit { hash, .. }) = first.checkpoint else {
        panic!("it made no commit");
    };
    joins_half_way(&rig, &id, &folder).await;
    renamed(&rig, &folder, NEW).await;
    rig.manager.rewind(&id, Some(first.id), true).await.unwrap();
    assert_eq!(branch_at(&rig, NEW).await, hash);
    assert_eq!(rig.logged(&id).record.workspace.branch, NEW);
    assert_eq!(joining(&rig, &id).await, "");
    let at = |name: &str| Path::new(&folder.path).join(name);
    assert!(at("b.txt").exists() && !at("c.txt").exists());
}

// ------------------------------------------------------------- whose branch it is

#[tokio::test]
async fn a_kept_session_resumes_on_its_branch_whatever_its_name() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    renamed(&rig, &folder, NEW).await;
    git(&rig.repo, &["branch", &folder.branch, "main"]).await;
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(is_on(&folder).await, NEW);
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert_eq!(rig.logged(&id).record.workspace.branch, NEW);
}

#[tokio::test]
async fn a_branch_of_another_session_is_never_taken() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    renamed(&rig, &folder, NEW).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    git(&rig.repo, &["branch", "-D", NEW]).await;
    git(&rig.repo, &["branch", &folder.branch, "main"]).await;
    let mark = set_branch_session(&rig.repo, &folder.branch, "w9").await;
    mark.unwrap();
    let refused = why(rig.manager.resume(&id).await);
    let says = format!("branch {NEW} is gone");
    assert!(refused.contains(&says), "{refused}");
    assert_eq!(rig.logged(&id).record.workspace.branch, NEW);
}

/// A session that is kept on the branch `name`.
async fn kept_on(rig: &Rig, name: &str) -> (String, Workspace) {
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(rig, &id).await;
    renamed(rig, &folder, name).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let branch = name.to_string();
    (id, Workspace { branch, ..folder })
}

/// The first session has lost its branch then.
#[tokio::test]
async fn a_name_that_another_session_has_by_now_is_that_ones() {
    let rig = Rig::new().await.watched().await;
    for is_open in [false, true] {
        let name = format!("feat/{is_open}");
        let (first, lost) = kept_on(&rig, &name).await;
        git(&rig.repo, &["branch", "-D", &name]).await;
        let (second, _) = kept_on(&rig, &name).await;
        let before = branch_at(&rig, &name).await;
        if is_open {
            rig.manager.resume(&second).await.unwrap();
        }
        let gone = format!("This session's branch {name} is gone from this repository. If you deleted it in GitDesktop, bring it back with Recover lost work. Otherwise make it again, or delete the session.");
        assert_eq!(why(rig.manager.resume(&first).await), gone);
        // What Create pull request asks.
        let pressed = rig.manager.branch(&first, BranchWish::default()).await;
        assert_eq!(why(pressed), gone);
        let seen = rig.manager.commits(&first).await.unwrap();
        assert_eq!((seen.why_not, seen.all), (Some(WhyNot::Unknown), 0));
        assert_eq!((seen.tip.as_str(), seen.only), ("", None));
        assert!(rig.logged(&first).record.kept && !Path::new(&lost.path).exists());

        // A join that the first one didn't finish is none of the other one's.
        let from = Workspace {
            base: before.clone(),
            ..lost
        };
        note_join(&rig, &first, &from, "main").await;
        rig.manager.remove(&first).await.unwrap();
        assert!(!rig.dir(&first).exists());
        assert_eq!(joining(&rig, &first).await, BOTH);
        assert_eq!(mark_of(&rig, &name).await, second);
        assert_eq!(branch_at(&rig, &name).await, before);

        if !is_open {
            rig.manager.resume(&second).await.unwrap();
        }
        let done = rig.manager.branch(&second, BranchWish::default()).await;
        assert_eq!(done.unwrap().head, before);
    }
}

/// Nobody else has the branch then, whoever worked on it.
#[tokio::test]
async fn the_mark_of_a_session_that_was_deleted_keeps_nobody_from_a_branch() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = kept_on(&rig, NEW).await;
    let mark = set_branch_session(&rig.repo, NEW, "deleted").await;
    mark.unwrap();
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(mark_of(&rig, NEW).await, id);
}

/// Somebody put the folder of the first session on the branch that the other one has by now.
#[tokio::test]
async fn a_folder_on_another_sessions_branch_changes_nothing_of_it() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    renamed(&rig, &folder, NEW).await;
    rig.manager
        .branch(&id, BranchWish::default())
        .await
        .unwrap();
    git(&folder.path, &["switch", "--detach"]).await;
    git(&rig.repo, &["branch", "-D", NEW]).await;
    let (second, _) = kept_on(&rig, NEW).await;
    git(&folder.path, &["switch", NEW]).await;
    let before = branch_at(&rig, NEW).await;

    rig.send(&id, "And d.txt").await.unwrap();
    script.called("startTurn", 3).await;
    std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    let says = |undone: &str| {
        format!("{NEW} belongs to another agent session now, so nothing was {undone}. Copy what you need from this session's folder.")
    };
    assert_eq!(unsaved(&rig, &id), says("committed"));
    let first = rig.logged(&id).turns.remove(0);
    let back = rig.manager.rewind(&id, Some(first.id), true).await;
    assert_eq!(why(back), says("put back"));
    let kept = rig.manager.keep(&id, false, None).await;
    assert_eq!(why(kept), says("changed"));
    let pressed = rig.manager.branch(&id, BranchWish::default()).await;
    assert_eq!(why(pressed), says("changed"));
    let seen = rig.manager.commits(&id).await.unwrap();
    assert!(!seen.can_join && seen.all == 0, "{seen:?}");
    let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
    assert_eq!(outcome.branch_stayed, None, "it has none");
    assert_eq!(branch_at(&rig, NEW).await, before);
    assert_eq!(mark_of(&rig, NEW).await, second);
}

/// One with a name of ours too, with the folder and beside one that isn't the session's.
#[tokio::test]
async fn a_discard_deletes_no_branch_that_another_session_has() {
    let rig = Rig::new().await.watched().await;
    let (second, _) = kept_on(&rig, NEW).await;
    for is_lost in [false, true] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        let mark = set_branch_session(&rig.repo, &folder.branch, &second).await;
        mark.unwrap();
        if is_lost {
            Gone::Moved.goes(&rig, &id, &folder).await;
            let remove = ["worktree", "remove", "--force", &moved(&folder)];
            git(&rig.repo, &remove).await;
            takes_the_place(&folder);
        }
        rig.manager.discard(&id, None, None).await.unwrap();
        assert!(!rig.dir(&id).exists());
        assert_eq!(branch_at(&rig, &folder.branch).await, before, "{is_lost}");
        assert_eq!(mark_of(&rig, &folder.branch).await, second);
    }
}

/// Why the last turn has no commit.
pub(super) fn unsaved(rig: &Rig, id: &str) -> String {
    let last = rig.logged(id).turns.pop().unwrap().checkpoint;
    let Some(Checkpoint::None {
        detail: Some(why), ..
    }) = last
    else {
        panic!("{last:?}");
    };
    why
}

/// In both places that delete one: with the folder, and beside one that isn't the session's.
#[tokio::test]
async fn a_discard_deletes_no_branch_that_has_a_users_name() {
    let rig = Rig::new().await.watched().await;
    for (is_lost, name) in [
        (false, NEW),
        (true, "feat/other"),
        (false, "gd/session/other"),
    ] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        renamed(&rig, &folder, name).await;
        if is_lost {
            Gone::Moved.goes(&rig, &id, &folder).await;
            let remove = ["worktree", "remove", "--force", &moved(&folder)];
            git(&rig.repo, &remove).await;
            takes_the_place(&folder);
        }
        let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
        assert_eq!(branch_at(&rig, name).await, before, "{name}");
        assert_eq!(outcome.branch_stayed.as_deref(), Some(name));
        assert_eq!(outcome.folder_stayed.is_some(), is_lost, "{name}");
        assert_eq!(mark_of(&rig, name).await, "", "{name}");
    }
}

/// It is named after its folder, which is younger than the session.
#[tokio::test]
async fn a_branch_from_start_editing_is_ours_and_is_found() {
    let rig = Rig::new().await.watched().await;
    for renames in [false, true] {
        let (id, _) = rig.finished(plan(), "").await;
        let from = NewWorkspace::Worktree {
            from: "main".into(),
        };
        rig.manager.start_editing(&id, from, None).await.unwrap();
        let folder = folder_of(&rig, &id).await;
        assert!(!folder.branch.contains(&id));
        assert_eq!(mark_of(&rig, &folder.branch).await, id);
        if renames {
            renamed(&rig, &folder, NEW).await;
        }
        let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
        let stayed = renames.then(|| NEW.to_string());
        assert_eq!(outcome.branch_stayed, stayed);
        assert_eq!(branch_at(&rig, &folder.branch).await, "");
        assert_eq!(branch_at(&rig, NEW).await.is_empty(), !renames);
    }
}

#[tokio::test]
async fn a_rename_by_hand_is_no_work_to_lose() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    assert!(!rig.manager.has_work(&id).await.unwrap());
    renamed(&rig, &folder, NEW).await;
    assert!(!rig.manager.has_work(&id).await.unwrap());
    assert_eq!(rig.logged(&id).record.workspace, folder, "it only looked");
}

// ------------------------------------------------------------- a rename of ours

pub(super) fn intends(name: &str) -> BranchNote {
    BranchNote {
        renaming_to: Some(Some(name.into())),
        settles: true,
        ..BranchNote::default()
    }
}

#[tokio::test]
async fn a_keep_finishes_a_rename_that_died_half_way() {
    let rig = Rig::new().await.watched().await;
    for lock in ["HEAD.lock", "config.lock"] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        let name = format!("feat/{id}");
        let handle = rig.manager.handle(&id).await.unwrap();
        handle.note_branch(intends(&name)).await.unwrap();
        let logged = rig.logged(&id).record;
        assert_eq!(logged.renaming_to.as_ref(), Some(&name));
        let admin = Path::new(&rig.repo).join(".git");
        let held = match lock {
            "HEAD.lock" => admin.join("worktrees").join(&id).join(lock),
            _ => admin.join(lock),
        };
        std::fs::write(&held, "").unwrap();
        let rename = ["branch", "-m", "--", &folder.branch, &name];
        let died = run_git(Some(&rig.repo), &rename, TEST_GIT_HANG_GUARD).await;
        assert!(died.is_err(), "{lock}");
        std::fs::remove_file(held).unwrap();
        assert_eq!(branch_at(&rig, &name).await, before, "{lock}");

        let kept = rig.manager.keep(&id, false, None).await;
        let record = rig.logged(&id).record;
        assert_eq!(record.workspace.branch, name, "{lock}: {kept:?}");
        kept.unwrap();
        assert_eq!((record.kept, record.renaming_to), (true, None), "{lock}");
        assert_eq!(mark_of(&rig, &name).await, id, "{lock}");
        rig.manager.resume(&id).await.unwrap();
        assert_eq!(is_on(&folder).await, name, "{lock}");
    }
}

/// Between the log's word and git's rename nobody but the one who renames can say that it failed.
#[tokio::test]
async fn only_whoever_holds_the_session_says_what_came_of_a_rename() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    std::fs::write(Path::new(&folder.path).join("half.txt"), "half\n").unwrap();
    rig.shut_down().await;

    let next = rig.another();
    next.host.world(|world| world.continues = false);
    next.watch().await;
    let handle = next.manager.handle(&id).await.unwrap();
    handle.note_branch(intends(NEW)).await.unwrap();
    // What the turn left is committed by a job of a turn's, beside the command.
    handle.lend(true).await.unwrap();
    assert_eq!(last_commit(&next, &id), Some(tip(&next, &folder).await));
    assert!(next.manager.has_work(&id).await.unwrap());
    let renaming_to = next.logged(&id).record.renaming_to;
    assert_eq!(renaming_to.as_deref(), Some(NEW));
    let nothing = SessionPatch::default();
    handle.give_back(nothing).await.unwrap();

    next.manager.keep(&id, false, None).await.unwrap();
    let record = next.logged(&id).record;
    assert_eq!(record.renaming_to, None);
    assert_eq!(record.workspace.branch, folder.branch);
}

#[tokio::test]
async fn a_turn_says_what_came_of_a_rename_when_no_command_runs() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let handle = rig.manager.handle(&id).await.unwrap();
    handle.note_branch(intends(NEW)).await.unwrap();
    rig.send(&id, "Go on").await.unwrap();
    script.called("startTurn", 2).await;
    assert_eq!(rig.logged(&id).record.renaming_to, None);
}

#[tokio::test]
async fn a_copy_doesnt_take_over_its_parents_rename() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let handle = rig.manager.handle(&id).await.unwrap();
    handle.note_branch(intends(NEW)).await.unwrap();
    let copy = fork_beside(&rig, &id).await;
    assert_eq!(rig.logged(&copy).record.renaming_to, None);
}

/// The end of the app takes the actor away from under a command that still runs.
#[tokio::test]
async fn a_name_is_logged_when_the_actor_has_ended() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let handle = rig.manager.handle(&id).await.unwrap();
    handle.shutdown().await;
    let note = BranchNote {
        branch: Some(NEW.into()),
        renaming_to: Some(None),
        head: Some("made".into()),
        settles: true,
    };
    rig.manager.note_branch(&handle, &id, note).await.unwrap();
    assert_eq!(last_commit(&rig, &id).as_deref(), Some("made"));
    let expected = Workspace {
        branch: NEW.into(),
        ..folder
    };
    assert_eq!(rig.logged(&id).record.workspace, expected);
}

#[test]
fn a_discard_tells_the_page_which_branch_stayed() {
    let outcome = DiscardOutcome {
        branch_stayed: Some(NEW.into()),
        ..BranchCleanup::NotRequested.into()
    };
    let expected = json!({
        "branchCleanup": "notRequested", "folderStayed": null, "branchStayed": NEW,
    });
    assert_eq!(serde_json::to_value(outcome).unwrap(), expected);
}
