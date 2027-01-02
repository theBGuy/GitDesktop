//! What stands at a session's path isn't always its folder: the user can have moved the worktree
//! with git and put something else there.

use super::*;
use crate::git::branches::tests::is_aliased;
use crate::git::worktree::BranchCleanup;
use crate::live::manager::DiscardOutcome;

/// What the user made at the path of a worktree they moved.
#[derive(Debug, Clone, Copy, PartialEq)]
enum There {
    Folder,
    Repository,
    WorktreeOfTheirs,
    CopyOfTheSessions,
}

const THERE: [There; 4] = [
    There::Folder,
    There::Repository,
    There::WorktreeOfTheirs,
    There::CopyOfTheSessions,
];

async fn own_folder(rig: &Rig, id: &str) -> Workspace {
    rig.manager.standing(id).await.unwrap().summary.workspace
}

/// Moves a session's worktree with git. Answers where to.
async fn moved(rig: &Rig, folder: &Workspace) -> String {
    let to = format!("{}-moved", folder.path);
    git(&rig.repo, &["worktree", "move", &folder.path, &to]).await;
    to
}

async fn makes(rig: &Rig, there: There, folder: &Workspace, to: &str) -> PathBuf {
    let path = Path::new(&folder.path);
    match there {
        There::WorktreeOfTheirs => {
            let branch = format!("theirs-{}", path.file_name().unwrap().to_string_lossy());
            let add = ["worktree", "add", "-q", "-b", &branch, &folder.path];
            git(&rig.repo, &add).await;
        }
        There::CopyOfTheSessions => {
            std::fs::create_dir(path).unwrap();
            for file in [".git", "a.txt"] {
                std::fs::copy(Path::new(to).join(file), path.join(file)).unwrap();
            }
        }
        There::Repository => {
            std::fs::create_dir(path).unwrap();
            git(&folder.path, &["init", "-q"]).await;
        }
        There::Folder => std::fs::create_dir(path).unwrap(),
    }
    let mine = path.join("mine.txt");
    std::fs::write(&mine, "mine\n").unwrap();
    mine
}

fn stayed(folder: &Workspace, branch_cleanup: BranchCleanup) -> Option<DiscardOutcome> {
    Some(DiscardOutcome {
        branch_cleanup,
        folder_stayed: Some(folder.path.clone()),
        branch_stayed: None,
    })
}

fn ignores(rig: &Rig, rule: &str) {
    let info = Path::new(&rig.repo).join(".git/info");
    std::fs::create_dir_all(&info).unwrap();
    std::fs::write(info.join("exclude"), format!("{rule}\n")).unwrap();
}

#[tokio::test]
async fn a_discard_leaves_a_folder_that_took_the_worktrees_place() {
    let rig = Rig::new().await.watched().await;
    for there in THERE {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = own_folder(&rig, &id).await;
        let hidden = format!("refs/gitdesktop/checkpoints/{id}/0-replaced");
        git(&rig.repo, &["update-ref", &hidden, "HEAD"]).await;
        let to = moved(&rig, &folder).await;
        let mine = makes(&rig, there, &folder, &to).await;
        let ignored = rig.manager.ignored(&id).await.unwrap();
        assert!(ignored.names.is_empty(), "{there:?}");

        let outcome = rig.manager.discard(&id, None, None).await.unwrap();
        // The branch is out in the worktree that moved.
        let expected = stayed(&folder, BranchCleanup::SparedUnreadable);
        assert_eq!(outcome, expected, "{there:?}");
        assert_eq!(std::fs::read_to_string(&mine).unwrap(), "mine\n");
        assert!(Path::new(&to).join("b.txt").exists(), "{there:?}");
        let branch = git(&rig.repo, &["rev-parse", "--verify", &folder.branch]).await;
        assert!(!branch.is_empty());
        rig.page.gone(&id).await;
        assert!(!rig.dir(&id).exists());
        assert_eq!(git(&rig.repo, &["for-each-ref", &hidden]).await, "");
    }
}

/// Where the disk folds letter case another spelling is the same branch, in the worktree that moved
/// or in the user's. Elsewhere it is one of its own, and there is nothing to tell.
#[tokio::test]
async fn a_worktree_of_the_users_stays_beside_another_spelling() {
    let rig = Rig::new().await.watched().await;
    for is_theirs in [false, true] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = own_folder(&rig, &id).await;
        let twin = folder.branch.to_uppercase();
        if !is_aliased(&rig.repo, &twin).await {
            return;
        }
        let to = moved(&rig, &folder).await;
        let mine = makes(&rig, There::WorktreeOfTheirs, &folder, &to).await;
        let other = if is_theirs { &folder.path } else { &to };
        git(other, &["switch", &twin]).await;
        let outcome = rig.manager.discard(&id, None, None).await.unwrap();
        let expected = stayed(&folder, BranchCleanup::SparedUnreadable);
        assert_eq!(outcome, expected, "{is_theirs}");
        assert!(mine.exists() && Path::new(&to).join("b.txt").exists());
    }
}

/// No worktree has the branch out then, so it goes as it does with its folder.
#[tokio::test]
async fn the_branch_goes_when_no_worktree_has_it() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = own_folder(&rig, &id).await;
    let to = moved(&rig, &folder).await;
    let mine = makes(&rig, There::Folder, &folder, &to).await;
    git(&rig.repo, &["worktree", "remove", "--force", &to]).await;
    let outcome = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(outcome, stayed(&folder, BranchCleanup::Deleted));
    assert!(mine.exists());
}

/// A removal can wait for the lock for minutes.
#[tokio::test]
async fn a_folder_that_came_while_the_discard_waited_stays() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = own_folder(&rig, &id).await;
    let domain = rig.host.state().worktree_admin_lock(&rig.repo).await;
    let lock = domain.lock();
    let held = lock.lock().await;
    let (manager, of) = (rig.manager.clone(), id.clone());
    let discarding = tokio::spawn(async move { manager.discard(&of, None, None).await });
    guarded("the mark", async {
        while rig.logged(&id).record.removing_since.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let to = moved(&rig, &folder).await;
    let mine = makes(&rig, There::Folder, &folder, &to).await;
    drop(held);
    let outcome = guarded("the discard", discarding).await.unwrap().unwrap();
    assert_eq!(outcome, stayed(&folder, BranchCleanup::SparedUnreadable));
    assert!(mine.exists() && !rig.dir(&id).exists());
}

#[tokio::test]
async fn without_the_repository_only_the_sessions_own_folder_goes() {
    let rig = Rig::new().await.watched().await;
    let mut sessions = Vec::new();
    for there in [None, Some(There::Folder), Some(There::Repository)] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = own_folder(&rig, &id).await;
        let mut mine = None;
        if let Some(there) = there {
            let to = moved(&rig, &folder).await;
            mine = Some(makes(&rig, there, &folder, &to).await);
        }
        sessions.push((id, folder, mine));
    }
    std::fs::rename(&rig.repo, rig.root.path().join("elsewhere")).unwrap();
    for (id, folder, mine) in sessions {
        let outcome = rig.manager.discard(&id, None, None).await.unwrap();
        match mine {
            Some(mine) => {
                assert_eq!(outcome, stayed(&folder, BranchCleanup::NotRequested));
                assert!(mine.exists());
            }
            None => {
                assert_eq!(outcome, Some(BranchCleanup::NotRequested.into()));
                assert!(!Path::new(&folder.path).exists());
            }
        }
        assert!(!rig.dir(&id).exists());
    }
}

/// An agent can delete its folder's `.git`; as long as git lists the folder it is the session's.
#[tokio::test]
async fn a_folder_that_lost_its_link_goes_with_its_session() {
    let rig = Rig::new().await.watched().await;
    for keeps_entry in [true, false] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = own_folder(&rig, &id).await;
        if keeps_entry {
            std::fs::remove_file(Path::new(&folder.path).join(".git")).unwrap();
        } else {
            let entry = Path::new(&rig.repo).join(".git/worktrees").join(&id);
            std::fs::remove_dir_all(entry).unwrap();
        }
        let outcome = rig.manager.discard(&id, None, None).await.unwrap();
        assert_eq!(outcome, Some(BranchCleanup::Deleted.into()));
        assert!(!Path::new(&folder.path).exists(), "{keeps_entry}");
    }
}

/// All that isn't on the branch is a file git ignores, which `rest_of` doesn't see.
#[tokio::test]
async fn keep_and_resume_take_no_other_folder_either() {
    let rig = Rig::new().await.watched().await;
    ignores(&rig, "mine.txt");
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = own_folder(&rig, &id).await;
    let to = moved(&rig, &folder).await;
    let mine = makes(&rig, There::Folder, &folder, &to).await;
    std::fs::copy(Path::new(&to).join("a.txt"), mine.with_file_name("a.txt")).unwrap();
    for refused in [
        why(rig.manager.keep(&id, false, None).await),
        why(rig.manager.resume(&id).await),
    ] {
        assert!(refused.contains("isn't this session's folder"), "{refused}");
    }
    assert!(mine.exists() && rig.logged(&id).record.removing_since.is_none());
}

/// Nobody can say then whose the folder is. With a mark it would read as the rest of the
/// session's, and a Discard would delete it.
#[tokio::test]
async fn a_folder_in_the_worktrees_place_gets_no_mark_when_git_fails() {
    let rig = Rig::new().await.watched().await;
    let config = Path::new(&rig.repo).join(".git/config");
    let works = std::fs::read(&config).unwrap();
    for act in ["keep", "resume", "discard"] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = own_folder(&rig, &id).await;
        let to = moved(&rig, &folder).await;
        let mine = makes(&rig, There::Folder, &folder, &to).await;
        std::fs::write(&config, "[broken\n").unwrap();
        let failed = match act {
            "keep" => rig.manager.keep(&id, false, None).await,
            "resume" => rig.manager.resume(&id).await,
            _ => rig.manager.discard(&id, None, None).await.map(|_| ()),
        };
        std::fs::write(&config, &works).unwrap();
        let failed = why(failed);
        assert!(failed.contains("config"), "{act}: {failed}");
        let mark = rig.logged(&id).record.removing_by;

        let outcome = rig.manager.discard(&id, None, None).await.unwrap();
        assert!(mine.exists(), "deleted after a {act}, marked {mark:?}");
        assert_eq!(outcome, stayed(&folder, BranchCleanup::SparedUnreadable));
        assert_eq!(mark, None, "{act}");
    }
}

#[tokio::test]
async fn ignored_files_are_named_as_long_as_the_folder_is_there() {
    let rig = Rig::new().await.watched().await;
    ignores(&rig, "*.local");
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = own_folder(&rig, &id).await;
    let names = async || rig.manager.ignored(&id).await.unwrap().names;
    assert!(names().await.is_empty());
    std::fs::write(Path::new(&folder.path).join("draft.local"), "x").unwrap();
    assert_eq!(names().await, ["draft.local"]);
    rig.manager.keep(&id, false, None).await.unwrap();
    assert!(names().await.is_empty());
    let (chat, _) = rig.finished(plan(), "").await;
    assert!(rig.manager.ignored(&chat).await.unwrap().names.is_empty());
}
