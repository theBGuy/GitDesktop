//! A session's work under a name and in words of the user's: by a Keep, and while the session goes
//! on.
#![allow(clippy::await_holding_lock)]

use super::again::{hook, last_commit, reopened, slow_commits, tip};
use super::branch::{
    a_turn, branch_at, ends, intends, is_on, joining, joins_half_way, kept_half_way, lock_of,
    mark_of, moved, note_join, renamed, unsaved, Gone, BOTH, NEW,
};
use super::end::folder_of;
use super::*;
use crate::git::runner::acquire_repo_lock_unbounded;
use crate::git::worktree::BranchCleanup;
use crate::live::checkpoint::BranchNote;
use crate::live::contract::{BranchDone, WhyNot};
use crate::local_prs::tests::{store_dir_lock, StoreDirOverride};

/// A rename moves the local pull requests too, in a store that is one for the whole process.
fn own_store() -> impl Sized {
    let lock = store_dir_lock();
    let dir = tempfile::tempdir().unwrap();
    // Dropped in this order.
    (StoreDirOverride::set(dir.path()), dir, lock)
}

/// The two commands that give a branch its name and its one commit.
#[derive(Debug, Clone, Copy, PartialEq)]
enum By {
    Keep,
    Branch,
}

const BOTH_WAYS: [By; 2] = [By::Keep, By::Branch];

impl By {
    async fn asks(self, rig: &Rig, id: &str, how: BranchWish) -> AppResult<BranchDone> {
        let how = as_shown(rig, id, how).await;
        let manager = &rig.manager;
        let asked = async {
            match self {
                Self::Keep => manager.keep_as(id, how, None).await,
                Self::Branch => manager.branch(id, how).await,
            }
        };
        guarded("the answer", asked).await
    }

    /// Says what the command left of the session's folder.
    async fn leaves(self, rig: &Rig, id: &str, folder: &Workspace, name: &str) {
        let record = rig.logged(id).record;
        assert_eq!(record.kept, self == Self::Keep);
        assert_eq!(record.workspace.branch, name, "{self:?}");
        assert_eq!((record.renaming_to, record.removing_since), (None, None));
        assert_eq!(Path::new(&folder.path).exists(), self == Self::Branch);
        if self == Self::Branch {
            assert_eq!(is_on(folder).await, name);
            let status = ["status", "--porcelain"];
            assert_eq!(git(&folder.path, &status).await, "");
        }
    }
}

fn named(name: &str) -> BranchWish {
    BranchWish {
        branch: Some(name.into()),
        join: None,
    }
}

fn words(title: &str, description: &str) -> CommitWords {
    CommitWords {
        title: title.into(),
        description: description.into(),
    }
}

/// One commit with `title`, of what the page shows by the time it is asked for.
fn joined(title: &str) -> BranchWish {
    BranchWish {
        branch: None,
        join: Some(of_now(title, "")),
    }
}

fn of_now(title: &str, description: &str) -> JoinWish {
    JoinWish {
        title: title.into(),
        description: description.into(),
        of: JoinOf {
            tip: String::new(),
            from: String::new(),
            staged: None,
        },
    }
}

/// `how` with the commits as they are now in an [`of_now`].
async fn as_shown(rig: &Rig, id: &str, mut how: BranchWish) -> BranchWish {
    if let Some(join) = how.join.as_mut().filter(|join| join.of.tip.is_empty()) {
        if let Ok(commits) = rig.manager.commits(id).await {
            join.of = shown_in(commits);
        }
    }
    how
}

fn plain_done(branch: &str, head: &str) -> BranchDone {
    BranchDone {
        branch: branch.into(),
        head: head.into(),
        joined: false,
        warning: None,
    }
}

async fn count(rig: &Rig, folder: &Workspace, branch: &str) -> String {
    let range = format!("{}..{branch}", folder.base);
    git(&rig.repo, &["rev-list", "--count", &range, "--"]).await
}

// ------------------------------------------------------------- as it is meant to go

#[tokio::test]
async fn a_session_gets_a_name_and_one_commit() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let name = format!("feat/{id}");
        let how = BranchWish {
            branch: Some(name.clone()),
            join: Some(of_now("Add two files", "Because.  \r\n\r\n\r\n# As asked")),
        };
        let done = by.asks(&rig, &id, how).await.unwrap();
        let made = branch_at(&rig, &name).await;
        let expected = BranchDone {
            joined: true,
            ..plain_done(&name, &made)
        };
        assert_eq!(done, expected, "{by:?}");
        by.leaves(&rig, &id, &folder, &name).await;
        assert_eq!(branch_at(&rig, &folder.branch).await, "");
        assert_eq!(mark_of(&rig, &name).await, id);
        assert_eq!(count(&rig, &folder, &name).await, "1");
        let message = git(&rig.repo, &["log", "-1", "--format=%B", &name]).await;
        assert_eq!(message, "Add two files\n\nBecause.\n\n# As asked");
        for file in ["b.txt", "c.txt"] {
            let file = format!("{name}:{file}");
            assert_eq!(git(&rig.repo, &["show", &file]).await, "new");
        }
        assert_eq!(last_commit(&rig, &id), Some(made));
        assert_eq!(joining(&rig, &id).await, "");
    }
}

/// What an agent left running goes on, and a turn goes on from there.
#[tokio::test]
async fn a_session_goes_on_under_its_new_name() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "Run the tests").await.unwrap();
    script.called("startTurn", 3).await;
    script.emit(tool("job", "running")).await;
    ends(&rig, &id, &script).await;
    let how = BranchWish {
        branch: Some(NEW.into()),
        ..joined("Add two files")
    };
    let done = By::Branch.asks(&rig, &id, how).await.unwrap();
    assert!(done.joined);
    assert!(!script.names().contains(&"close"));

    rig.send(&id, "And d.txt").await.unwrap();
    script.called("startTurn", 4).await;
    std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    let changed = ["show", "--format=%P", "--name-status", NEW];
    let changed = git(&rig.repo, &changed).await;
    assert_eq!(changed, format!("{}\n\nA\td.txt", done.head));
    assert_eq!(last_commit(&rig, &id), Some(branch_at(&rig, NEW).await));
}

/// What a turn that was cut off left is committed on top of what a join that was cut off took away.
#[tokio::test]
async fn an_empty_wish_commits_what_is_left_over_and_finds_the_branch() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "And half.txt").await.unwrap();
    script.called("startTurn", 3).await;
    std::fs::write(Path::new(&folder.path).join("half.txt"), "half\n").unwrap();
    rig.shut_down().await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    renamed(&rig, &folder, NEW).await;

    let next = rig.another();
    next.host.world(|world| world.continues = false);
    next.watch().await;
    let nothing = BranchWish::default();
    let done = By::Branch.asks(&next, &id, nothing).await.unwrap();
    let made = branch_at(&rig, NEW).await;
    assert_eq!(done, plain_done(NEW, &made));
    let changed = ["show", "--format=%P", "--name-status", NEW];
    let changed = git(&rig.repo, &changed).await;
    assert_eq!(changed, format!("{logged}\n\nA\thalf.txt"));
    assert_eq!(joining(&next, &id).await, "");
    let record = next.logged(&id).record;
    assert_eq!(record.workspace.branch, NEW);
    assert_eq!(record.renaming_to, None);
    let folder = folder_of(&next, &id).await;
    a_turn(&next, &id, &folder, "d.txt").await;
    assert_eq!(count(&next, &folder, NEW).await, "4");
}

#[tokio::test]
async fn a_keep_without_a_wish_changes_nothing_of_the_branch() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let before = tip(&rig, &folder).await;
    let done = By::Keep.asks(&rig, &id, BranchWish::default()).await;
    assert_eq!(done.unwrap(), plain_done(&folder.branch, &before));
    By::Keep.leaves(&rig, &id, &folder, &folder.branch).await;
}

// ------------------------------------------------------------- what is refused

/// Each leaves the session, its branch and its log as they were.
async fn refuses(rig: &Rig, id: &str, how: BranchWish, says: &str) {
    let before = rig.logged(id).record;
    let at = branch_at(rig, &before.workspace.branch).await;
    for by in BOTH_WAYS {
        let refused = by.asks(rig, id, how.clone()).await;
        assert_eq!(why(refused), says, "{by:?}");
        assert_eq!(rig.logged(id).record, before, "{by:?}");
        assert_eq!(branch_at(rig, &before.workspace.branch).await, at);
        assert_eq!(joining(rig, id).await, "");
    }
}

#[tokio::test]
async fn a_name_that_cant_be_given_is_refused_before_anything_changes() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    for name in ["taken", "up/there"] {
        git(&rig.repo, &["branch", name]).await;
    }
    for (name, says) in [
        ("taken", "A branch named taken already exists."),
        (
            "gd/session/x",
            "Names under gd/session/ are reserved for agent sessions.",
        ),
        (
            "GD/Session/x",
            "Names under gd/session/ are reserved for agent sessions.",
        ),
        ("a..b", "a..b isn't a valid branch name."),
        ("", " isn't a valid branch name."),
        ("x.lock", "x.lock isn't a valid branch name."),
        (
            "up",
            "up can't be used while a branch named up/there exists.",
        ),
        (
            "taken/x",
            "taken/x can't be used while a branch named taken exists.",
        ),
    ] {
        // With words that could be used, since those would be done first.
        let how = BranchWish {
            branch: Some(name.into()),
            ..joined("All of it")
        };
        refuses(&rig, &id, how.clone(), says).await;
        let refused = By::Branch.asks(&rig, &id, how).await;
        assert_eq!(code(refused), AgentSessionRefusal::BranchName, "{name}");
    }
}

#[tokio::test]
async fn a_branch_with_a_name_of_the_users_is_theirs_to_rename() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let done = By::Branch.asks(&rig, &id, named(NEW)).await.unwrap();
    let says =
        format!("This session's branch already has a name, {NEW}. Rename it from the branch menu.");
    refuses(&rig, &id, named("feat/other"), &says).await;
    // Its own name is no other.
    for by in [By::Branch, By::Keep] {
        let again = by.asks(&rig, &id, named(NEW)).await.unwrap();
        assert_eq!(again, done, "{by:?}");
    }
}

#[tokio::test]
async fn commits_that_cant_become_one_say_why() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&rig.repo, &["tag", "somebodys", &folder.branch]).await;
    let shared = "These commits stay as they are, since some of them are on a remote already or came from another branch.";
    refuses(&rig, &id, joined("One"), shared).await;
    git(&rig.repo, &["tag", "-d", "somebodys"]).await;
    for (title, description, says) in [
        (" ", "d", "A commit needs a title."),
        ("a\nb", "d", "A commit's title is one line."),
        (
            "a",
            &*"x".repeat(24_000),
            "This commit message is too long. Shorten the description.",
        ),
    ] {
        let how = BranchWish {
            branch: None,
            join: Some(of_now(title, description)),
        };
        refuses(&rig, &id, how, says).await;
    }

    let (empty, _) = rig.finished(json!({}), "").await;
    let nothing = "This session has no commits of its own to make one of.";
    refuses(&rig, &empty, joined("One"), nothing).await;
    let (plan, _) = rig.finished(plan(), "").await;
    let refused = By::Branch.asks(&rig, &plan, BranchWish::default()).await;
    let says = "Only a session with a worktree of its own has a branch.";
    assert_eq!(why(refused), format!("invalid argument: {says}"));
}

/// Its branch holds what matters, but nobody makes one commit of it without a folder.
#[tokio::test]
async fn without_a_folder_only_the_name_changes() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let says =
        "This session's folder isn't there, so its commits stay as they are. Resume it first.";
    for (by, gone) in [
        (By::Keep, Gone::Deleted),
        (By::Keep, Gone::HalfRemoved),
        (By::Branch, Gone::Deleted),
        (By::Branch, Gone::HalfRemoved),
    ] {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        gone.goes(&rig, &id, &folder).await;
        refuses(&rig, &id, joined("One"), says).await;
        let name = format!("feat/{id}");
        let done = by.asks(&rig, &id, named(&name)).await.unwrap();
        assert_eq!(done, plain_done(&name, &before), "{by:?} {gone:?}");
        let record = rig.logged(&id).record;
        assert_eq!(record.workspace.branch, name);
        assert_eq!(record.kept, by == By::Keep);
        if by == By::Keep {
            assert!(!Path::new(&folder.path).exists(), "{gone:?}");
        }
        rig.manager.resume(&id).await.unwrap();
        assert_eq!(is_on(&folder).await, name, "{by:?} {gone:?}");
    }

    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let refused = By::Branch.asks(&rig, &id, joined("One")).await;
    assert_eq!(why(refused), says);
    By::Branch.asks(&rig, &id, named(NEW)).await.unwrap();
    assert!(rig.logged(&id).record.kept);
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(is_on(&folder).await, NEW);
}

#[tokio::test]
async fn a_folder_that_isnt_ready_keeps_its_branch() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&folder.path, &["switch", "-c", "aside"]).await;
    let refused = why(By::Branch.asks(&rig, &id, named(NEW)).await);
    let branch = &folder.branch;
    assert_eq!(refused, format!("This session's folder is on the branch aside, not on {branch}. Switch it back, then try again."));
    git(&folder.path, &["switch", branch]).await;
    std::fs::write(Path::new(&rig.repo).join("e.txt"), "e\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "main's"]).await;
    git(&folder.path, &["merge", "--no-commit", "main"]).await;
    let refused = why(By::Branch.asks(&rig, &id, named(NEW)).await);
    assert_eq!(refused, "This session's folder is in the middle of a merge, so its branch stays as it is. Ask the agent to finish or cancel the merge, or do it yourself, then try again.");
}

// ------------------------------------------------------------- cut off in the middle

/// Where the app died in a join, as git has it then.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Died {
    /// What leads back was noted, and nothing else.
    BeforeTheReset,
    BeforeTheCommit,
    BeforeTheNote,
    AfterTheNote,
}

#[tokio::test]
async fn a_join_that_was_cut_off_is_settled_by_the_next_press() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let all = [
        Died::BeforeTheReset,
        Died::BeforeTheCommit,
        Died::BeforeTheNote,
        Died::AfterTheNote,
    ];
    for (by, died) in BOTH_WAYS
        .into_iter()
        .flat_map(|by| all.map(|died| (by, died)))
    {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = last_commit(&rig, &id).unwrap();
        match died {
            Died::BeforeTheReset => note_join(&rig, &id, &folder, &logged).await,
            _ => _ = joins_half_way(&rig, &id, &folder).await,
        }
        let has_landed = matches!(died, Died::BeforeTheNote | Died::AfterTheNote);
        if has_landed {
            git(&folder.path, &["commit", "-m", "All of it"]).await;
        }
        let made = tip(&rig, &folder).await;
        if died == Died::AfterTheNote {
            let note = BranchNote {
                head: Some(made.clone()),
                settles: true,
                ..BranchNote::default()
            };
            let handle = rig.manager.handle(&id).await.unwrap();
            handle.note_branch(note).await.unwrap();
        }
        let name = format!("feat/{id}");
        let how = match has_landed {
            // The same press again: the commit has these words already.
            true => BranchWish {
                branch: Some(name.clone()),
                ..joined("All of it")
            },
            false => named(&name),
        };
        let done = by.asks(&rig, &id, how).await.unwrap();
        let head = if has_landed { &made } else { &logged };
        assert_eq!(done, plain_done(&name, head), "{by:?} {died:?}");
        by.leaves(&rig, &id, &folder, &name).await;
        assert_eq!(last_commit(&rig, &id).as_ref(), Some(head));
        assert_eq!(joining(&rig, &id).await, "", "{by:?} {died:?}");
    }
}

/// The commits are one, and the name still to come.
#[tokio::test]
async fn a_press_after_the_join_only_names_the_branch() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let first = By::Branch.asks(&rig, &id, joined("One")).await.unwrap();
        assert!(first.joined);
        let name = format!("feat/{id}");
        let how = BranchWish {
            branch: Some(name.clone()),
            ..joined("One")
        };
        let done = by.asks(&rig, &id, how).await.unwrap();
        assert_eq!(done, plain_done(&name, &first.head), "{by:?}");
    }
}

/// Nothing of it can be written anew then, and its words are the ones that were asked for.
#[tokio::test]
async fn a_commit_that_a_remote_has_is_named_again_with_its_own_words() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let first = By::Branch.asks(&rig, &id, joined("One")).await.unwrap();
    git(&rig.repo, &["update-ref", "refs/remotes/o/x", &first.head]).await;
    let how = |title| BranchWish {
        branch: Some(NEW.into()),
        ..joined(title)
    };
    let refused = why(By::Branch.asks(&rig, &id, how("Two")).await);
    assert!(refused.starts_with("These commits stay"), "{refused}");
    let done = By::Branch.asks(&rig, &id, how("One")).await.unwrap();
    assert_eq!(done, plain_done(NEW, &first.head));
}

/// Where a rename of ours died: git's locks at that point, or none once git was done.
const DIED_AT: [Option<&str>; 4] = [None, Some("HEAD.lock"), Some("config.lock"), Some("done")];

fn git_lock(rig: &Rig, id: &str, lock: &str) -> PathBuf {
    let admin = Path::new(&rig.repo).join(".git");
    match lock {
        "HEAD.lock" => admin.join("worktrees").join(id).join(lock),
        _ => admin.join(lock),
    }
}

/// A rename of ours to `name` that died at `at`; the lock it met stays.
async fn dies_renaming(rig: &Rig, id: &str, folder: &Workspace, name: &str, at: Option<&str>) {
    let handle = rig.manager.handle(id).await.unwrap();
    handle.note_branch(intends(name)).await.unwrap();
    let Some(at) = at else { return };
    let rename = ["branch", "-m", "--", &folder.branch, name];
    if at == "done" {
        git(&rig.repo, &rename).await;
        return;
    }
    std::fs::write(git_lock(rig, id, at), "").unwrap();
    let died = run_git(Some(&rig.repo), &rename, TEST_GIT_HANG_GUARD).await;
    assert!(died.is_err(), "{at}");
}

#[tokio::test]
async fn a_rename_that_was_cut_off_is_settled_by_the_next_press() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for (by, at) in BOTH_WAYS
        .into_iter()
        .flat_map(|by| DIED_AT.map(|at| (by, at)))
    {
        for is_deleted in [false, true] {
            let (id, _) = rig.finished(json!({}), "b.txt").await;
            let folder = folder_of(&rig, &id).await;
            let before = tip(&rig, &folder).await;
            let name = format!("feat/{id}");
            if is_deleted {
                delete_when_free(&folder.path).await;
            }
            dies_renaming(&rig, &id, &folder, &name, at).await;
            if let Some(lock @ ("HEAD.lock" | "config.lock")) = at {
                std::fs::remove_file(git_lock(&rig, &id, lock)).unwrap();
            }
            let seen = (by, at, is_deleted);
            let done = by.asks(&rig, &id, BranchWish::default()).await.unwrap();
            let now = if at.is_some() { &name } else { &folder.branch };
            assert_eq!(done, plain_done(now, &before), "{seen:?}");
            assert_eq!(mark_of(&rig, now).await, id, "{seen:?}");
            let record = rig.logged(&id).record;
            assert_eq!(&record.workspace.branch, now, "{seen:?}");
            assert_eq!(record.renaming_to, None, "{seen:?}");
            if !is_deleted {
                by.leaves(&rig, &id, &folder, now).await;
            }
        }
    }
}

/// No branch has the old name by then, and that is no reason to say that the work is gone.
#[tokio::test]
async fn a_rename_that_cant_be_finished_yet_says_what_is_in_its_way() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let name = format!("feat/{id}");
        dies_renaming(&rig, &id, &folder, &name, Some("HEAD.lock")).await;
        let refused = why(by.asks(&rig, &id, BranchWish::default()).await);
        assert!(refused.contains("HEAD.lock"), "{by:?}: {refused}");
        let record = rig.logged(&id).record;
        assert_eq!(record.renaming_to.as_ref(), Some(&name));
        assert_eq!((record.kept, record.removing_since), (false, None));
        // It was given back.
        let handle = rig.manager.handle(&id).await.unwrap();
        handle.leave().await.unwrap();
        std::fs::remove_file(git_lock(&rig, &id, "HEAD.lock")).unwrap();
        by.asks(&rig, &id, BranchWish::default()).await.unwrap();
        by.leaves(&rig, &id, &folder, &name).await;
    }

    // A session that goes waits for nothing.
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    dies_renaming(&rig, &id, &folder, NEW, Some("HEAD.lock")).await;
    rig.manager.discard(&id, None, None).await.unwrap();
    assert!(!rig.dir(&id).exists());
}

/// Git said no, yet the branch has the name: the command goes on with it.
#[tokio::test]
async fn a_rename_that_fails_past_the_branch_goes_on_under_the_new_name() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let once = rig.root.path().join("once");
    std::fs::write(&once, "").unwrap();
    let spelled = once.to_string_lossy().replace('\\', "/");
    // The HEAD of the folder follows the branch in a transaction of its own.
    let body = format!(
        "[ \"$1\" = prepared ] && [ -f '{spelled}' ] && grep -q ' HEAD$' && rm '{spelled}' && exit 1\nexit 0"
    );
    hook(&rig, "reference-transaction", &body);
    let done = By::Branch.asks(&rig, &id, named(NEW)).await.unwrap();
    assert!(!once.exists(), "git didn't ask");
    let old = &folder.branch;
    let warning = format!("Some local pull requests may still point at {old}.");
    assert_eq!(done.warning, Some(warning));
    By::Branch.leaves(&rig, &id, &folder, NEW).await;
    assert_eq!(mark_of(&rig, NEW).await, id);
}

/// The log got the new name to the disk, and git's rename was lost with the power.
#[tokio::test]
async fn a_kept_session_whose_rename_was_lost_is_found_and_named_again() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let before = tip(&rig, &folder).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let note = BranchNote {
        branch: Some(NEW.into()),
        settles: true,
        ..BranchNote::default()
    };
    let handle = rig.manager.handle(&id).await.unwrap();
    handle.note_branch(note).await.unwrap();
    assert_eq!(rig.manager.find_branch(&id).await.unwrap(), folder.branch);
    let done = By::Branch.asks(&rig, &id, named(NEW)).await.unwrap();
    assert_eq!(done, plain_done(NEW, &before));
}

/// Nothing of the name was done, and what was done before it stays.
#[tokio::test]
async fn a_branch_that_cant_be_marked_keeps_its_name() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let name = format!("feat/{id}");
        let how = BranchWish {
            branch: Some(name.clone()),
            ..joined("One")
        };
        let lock = git_lock(&rig, &id, "config.lock");
        std::fs::write(&lock, "").unwrap();
        let refused = why(by.asks(&rig, &id, how.clone()).await);
        std::fs::remove_file(lock).unwrap();
        let old = &folder.branch;
        let says = format!(
            "GitDesktop couldn't mark {old} as this session's branch, so it wasn't renamed. "
        );
        assert!(refused.starts_with(&says), "{refused}");
        assert!(
            refused.ends_with(" Its commits are one now."),
            "{by:?}: {refused}"
        );
        let record = rig.logged(&id).record;
        assert_eq!((record.kept, record.renaming_to), (false, None));
        assert_eq!(count(&rig, &folder, old).await, "1");
        let made = tip(&rig, &folder).await;
        let done = by.asks(&rig, &id, how).await.unwrap();
        assert_eq!(done, plain_done(&name, &made), "{by:?}");
    }
}

// ------------------------------------------------------------- what the page showed

/// What came to a session's work after the page had shown it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Came {
    /// A commit made by hand.
    Commit,
    /// A remote has the first commit by now.
    Fetched,
    /// A file is staged, and none was.
    Staged,
    /// Another one is staged beside the first.
    StagedToo,
    /// The same one is staged again with other content.
    StagedAnew,
    /// The commits were made one by hand, with another file and the first one's words.
    Amended,
    /// The first commit is the only one left.
    TakenBack,
}

/// `wish` with the words that the session's first commit has.
async fn in_first_words(folder: &Workspace, wish: BranchWish) -> BranchWish {
    let read = async |part: &str| {
        let format = format!("--format={part}");
        git(&folder.path, &["log", "-1", &format, "HEAD~1"]).await
    };
    BranchWish {
        join: Some(of_now(&read("%s").await, &read("%b").await)),
        ..wish
    }
}

async fn stages(folder: &Workspace, name: &str, text: &str) {
    std::fs::write(Path::new(&folder.path).join(name), text).unwrap();
    git(&folder.path, &["add", name]).await;
}

/// Every ref of the repository, the hidden ones too, and what is staged in the folder.
async fn stands(rig: &Rig, folder: &Workspace) -> [String; 2] {
    let staged = ["diff-index", "--cached", "--raw", "HEAD"];
    [
        git(&rig.repo, &["for-each-ref"]).await,
        git(&folder.path, &staged).await,
    ]
}

fn refuses_as_changed(refused: AppResult<BranchDone>, case: &str) {
    let Err(AppError::AgentSession { code, message }) = refused else {
        panic!("{case}: {refused:?}");
    };
    assert_eq!(code, AgentSessionRefusal::ChangedSince, "{case}");
    let says = "This session's work changed since you opened this. Look at it, then try again.";
    assert_eq!(message, says, "{case}");
}

#[tokio::test]
async fn a_join_of_other_work_than_the_page_showed_changes_nothing() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    git(&rig.repo, &["remote", "add", "origin", &rig.repo]).await;
    let all = [
        Came::Commit,
        Came::Fetched,
        Came::Staged,
        Came::StagedToo,
        Came::StagedAnew,
        Came::Amended,
        Came::TakenBack,
    ];
    for (by, came) in BOTH_WAYS
        .into_iter()
        .flat_map(|by| all.map(|came| (by, came)))
    {
        let case = format!("{by:?} {came:?}");
        // Two sessions with the same work in the same second have the same commit.
        let (id, _) = rig.finished_twice(json!({}), &format!("{case}.txt")).await;
        let folder = folder_of(&rig, &id).await;
        if matches!(came, Came::StagedToo | Came::StagedAnew) {
            stages(&folder, "mine.txt", "mine\n").await;
        }
        let name = format!("feat/{id}");
        let mut wish = BranchWish {
            branch: Some(name.clone()),
            ..joined("One")
        };
        // By then one commit says it already.
        let says_it = matches!(came, Came::Amended | Came::TakenBack);
        if says_it {
            wish = in_first_words(&folder, wish).await;
        }
        let how = as_shown(&rig, &id, wish.clone()).await;
        match came {
            Came::Commit => {
                stages(&folder, "mine.txt", "mine\n").await;
                git(&folder.path, &["commit", "-m", "By hand"]).await;
            }
            Came::Fetched => {
                let theirs = format!("refs/remotes/origin/{id}");
                let first = format!("{}~1", folder.branch);
                git(&rig.repo, &["update-ref", &theirs, &first]).await;
                let to = format!("--set-upstream-to=origin/{id}");
                git(&rig.repo, &["branch", &to, &folder.branch]).await;
            }
            Came::Staged | Came::StagedToo => stages(&folder, "other.txt", "x\n").await,
            Came::StagedAnew => stages(&folder, "mine.txt", "new\n").await,
            Came::Amended => {
                git(&folder.path, &["reset", "--soft", "HEAD~1"]).await;
                stages(&folder, "mine.txt", "mine\n").await;
                git(&folder.path, &["commit", "--amend", "--no-edit"]).await;
            }
            Came::TakenBack => _ = git(&folder.path, &["reset", "--hard", "HEAD~1"]).await,
        }
        let before = (stands(&rig, &folder).await, rig.logged(&id).record);
        refuses_as_changed(by.asks(&rig, &id, how).await, &case);
        let after = (stands(&rig, &folder).await, rig.logged(&id).record);
        assert_eq!(after, before, "{case}");

        // Once the page shows that, it is what the words are for.
        let done = by.asks(&rig, &id, wish).await.unwrap();
        assert_eq!(done.joined, !says_it, "{case}");
        let left = if came == Came::Fetched { "2" } else { "1" };
        assert_eq!(count(&rig, &folder, &name).await, left, "{case}");
        by.leaves(&rig, &id, &folder, &name).await;
    }
}

/// The press of somebody who was shown two is about another one, although it has those words.
#[tokio::test]
async fn a_commit_that_a_remote_has_answers_only_a_wish_about_it() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), &format!("{by:?}.txt")).await;
        let folder = folder_of(&rig, &id).await;
        let name = format!("feat/{id}");
        let wish = in_first_words(&folder, named(&name)).await;
        let how = as_shown(&rig, &id, wish.clone()).await;
        git(&folder.path, &["reset", "--hard", "HEAD~1"]).await;
        let left = tip(&rig, &folder).await;
        let theirs = format!("refs/remotes/o/{id}");
        git(&rig.repo, &["update-ref", &theirs, &left]).await;

        let before = (stands(&rig, &folder).await, rig.logged(&id).record);
        let refused = why(by.asks(&rig, &id, how).await);
        assert_eq!(refused, "These commits stay as they are, since some of them are on a remote already or came from another branch.");
        let after = (stands(&rig, &folder).await, rig.logged(&id).record);
        assert_eq!(after, before, "{by:?}");

        let done = by.asks(&rig, &id, wish).await.unwrap();
        assert_eq!(done, plain_done(&name, &left), "{by:?}");
    }
}

#[tokio::test]
async fn what_isnt_staged_any_more_stops_no_join() {
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        stages(&folder, "mine.txt", "mine\n").await;
        let how = as_shown(&rig, &id, joined("One")).await;
        git(&folder.path, &["rm", "-f", "mine.txt"]).await;
        assert!(by.asks(&rig, &id, how).await.unwrap().joined, "{by:?}");
        let taken = ["show", "--format=", "--name-only", &folder.branch];
        assert_eq!(git(&rig.repo, &taken).await, "b.txt\nc.txt", "{by:?}");
    }
}

/// The press commits it before anything else, and nobody was shown that commit.
#[tokio::test]
async fn what_a_turn_left_over_stops_one_press_and_not_the_next() {
    for by in BOTH_WAYS {
        let rig = Rig::new().await.watched().await;
        let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let shown = tip(&rig, &folder).await;
        rig.send(&id, "And half.txt").await.unwrap();
        script.called("startTurn", 3).await;
        std::fs::write(Path::new(&folder.path).join("half.txt"), "half\n").unwrap();
        rig.shut_down().await;

        let next = rig.another();
        next.host.world(|world| world.continues = false);
        next.watch().await;
        let how = as_shown(&next, &id, joined("One")).await;
        refuses_as_changed(by.asks(&next, &id, how).await, &format!("{by:?}"));
        let now = tip(&rig, &folder).await;
        let changed = ["show", "--format=%P", "--name-status", &now];
        let changed = git(&rig.repo, &changed).await;
        assert_eq!(changed, format!("{shown}\n\nA\thalf.txt"), "{by:?}");
        assert_eq!(last_commit(&next, &id), Some(now), "{by:?}");
        assert_eq!(joining(&next, &id).await, "", "{by:?}");

        assert!(by.asks(&next, &id, joined("One")).await.unwrap().joined);
        assert_eq!(count(&rig, &folder, &folder.branch).await, "1", "{by:?}");
    }
}

/// The page hears of the commits as if it was undone, and the press undoes it first.
#[tokio::test]
async fn a_join_that_was_cut_off_is_made_by_the_first_press() {
    let rig = Rig::new().await.watched().await;
    for (by, has_more) in BOTH_WAYS
        .into_iter()
        .flat_map(|by| [false, true].map(|has_more| (by, has_more)))
    {
        let case = format!("{by:?}, more staged since: {has_more}");
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = joins_half_way(&rig, &id, &folder).await;
        if has_more {
            stages(&folder, "mine.txt", "mine\n").await;
        }
        let how = as_shown(&rig, &id, joined("One")).await;
        let of = &how.join.as_ref().unwrap().of;
        assert_eq!((&of.tip, &of.from), (&logged, &folder.base), "{case}");
        assert_eq!(of.staged.is_some(), has_more, "{case}");
        assert!(by.asks(&rig, &id, how).await.unwrap().joined, "{case}");
        assert_eq!(count(&rig, &folder, &folder.branch).await, "1", "{case}");
        assert_eq!(joining(&rig, &id).await, "", "{case}");
        let taken = ["show", "--format=", "--name-only", &folder.branch];
        let mine = if has_more { "\nmine.txt" } else { "" };
        let expected = format!("b.txt\nc.txt{mine}");
        assert_eq!(git(&rig.repo, &taken).await, expected, "{case}");
    }
}

// ------------------------------------------------------------- without a folder

/// The page reads the commits up to `tip`, and whether the branch lacks them.
async fn is_set_aside(rig: &Rig, id: &str, tip: &str, expected: bool) {
    let seen = rig.manager.commits(id).await.unwrap();
    assert_eq!((&*seen.tip, seen.set_aside), (tip, expected), "{id}");
}

#[tokio::test]
async fn a_name_without_a_folder_puts_the_commits_back_first() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for gone in [Gone::Deleted, Gone::HalfRemoved, Gone::Moved] {
        for by in BOTH_WAYS {
            let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
            let folder = folder_of(&rig, &id).await;
            let logged = joins_half_way(&rig, &id, &folder).await;
            gone.goes(&rig, &id, &folder).await;
            let name = format!("feat/{id}");
            is_set_aside(&rig, &id, &logged, true).await;
            let done = by.asks(&rig, &id, named(&name)).await.unwrap();
            is_set_aside(&rig, &id, &logged, gone == Gone::Moved).await;
            // Nobody moves a branch that another folder has open.
            let (at, left) = match gone {
                Gone::Moved => (&folder.base, BOTH),
                _ => (&logged, ""),
            };
            assert_eq!(done, plain_done(&name, at), "{by:?} {gone:?}");
            assert_eq!(&branch_at(&rig, &name).await, at);
            assert_eq!(joining(&rig, &id).await, left, "{by:?} {gone:?}");
            if gone == Gone::Moved {
                let there = Workspace {
                    path: moved(&folder),
                    ..folder
                };
                assert_eq!(is_on(&there).await, name);
            }
        }
    }
}

#[tokio::test]
async fn a_kept_session_gets_its_commits_back_with_its_name() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, folder, logged) = kept_half_way(&rig).await;
    let lock = lock_of(&rig, &folder);
    std::fs::write(&lock, "").unwrap();
    // What can't be put back is no reason to refuse, and stays for the next one.
    let nothing = BranchWish::default();
    let done = By::Branch.asks(&rig, &id, nothing).await.unwrap();
    assert_eq!(done, plain_done(&folder.branch, &folder.base));
    assert_eq!(joining(&rig, &id).await, BOTH);
    is_set_aside(&rig, &id, &logged, true).await;
    std::fs::remove_file(lock).unwrap();
    let done = By::Branch.asks(&rig, &id, named(NEW)).await.unwrap();
    is_set_aside(&rig, &id, &logged, false).await;
    assert_eq!(done, plain_done(NEW, &logged));
    assert_eq!(joining(&rig, &id).await, "");
    assert!(rig.logged(&id).record.kept);
}

// ------------------------------------------------------------- beside it

/// The rename waits for the repository while the log knows what it is about to do.
#[tokio::test]
async fn nobody_else_settles_a_rename_that_waits() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let domain = rig.host.state().working_tree_lock(&rig.repo).await;
    let held = acquire_repo_lock_unbounded(&domain, "a test").await;
    let asking = By::Branch.asks(&rig, &id, named(NEW));
    let beside = async {
        let renaming = || rig.logged(&id).record.renaming_to;
        guarded("the log's word", async {
            while renaming().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        let found = rig.manager.find_branch(&id).await.unwrap();
        assert_eq!(found, folder.branch);
        assert_eq!(rig.manager.commits(&id).await.unwrap().count, 1);
        assert!(rig.manager.has_work(&id).await.unwrap());
        // A turn that the CLI begins by itself.
        let begins = json!({ "kind": "turnStarted", "steerIds": [] });
        script.emit(driver(begins)).await;
        std::fs::write(Path::new(&folder.path).join("c.txt"), "new\n").unwrap();
        script.emit(done()).await;
        guarded("its commit", async {
            while count(&rig, &folder, &folder.branch).await != "2" {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert_eq!(renaming().as_deref(), Some(NEW));
        drop(held);
    };
    let (asked, ()) = tokio::join!(asking, beside);
    let asked = asked.unwrap();
    assert_eq!(asked.branch, NEW);
    assert_eq!(asked.head, branch_at(&rig, NEW).await);
    assert_eq!(count(&rig, &folder, NEW).await, "2");
    By::Branch.leaves(&rig, &id, &folder, NEW).await;
    assert_eq!(last_commit(&rig, &id), Some(asked.head));
}

/// The command can go at any time, as when its window closes.
#[tokio::test]
async fn a_session_goes_on_after_a_command_that_was_dropped() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = last_commit(&rig, &id).unwrap();
    let (there, _) = slow_commits(&rig);
    let how = as_shown(&rig, &id, joined("One")).await;
    let task = tokio::spawn({
        let (manager, id) = (rig.manager.clone(), id.clone());
        async move { manager.branch(&id, how).await }
    });
    appears(&there).await;
    let sent = rig.send(&id, "Me too").await;
    let Err(AppError::AgentSession { message, .. }) = sent else {
        panic!("{sent:?}");
    };
    let says = "GitDesktop is changing this session's branch. Try again in a moment.";
    assert_eq!(message, says);
    task.abort();
    assert!(task.await.is_err_and(|e| e.is_cancelled()));
    std::fs::remove_file(Path::new(&rig.repo).join(".git/hooks/pre-commit")).unwrap();

    rig.send(&id, "And d.txt").await.unwrap();
    script.called("startTurn", 3).await;
    std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    let changed = ["show", "--format=%P", "--name-status", &folder.branch];
    let changed = git(&rig.repo, &changed).await;
    assert_eq!(changed, format!("{logged}\n\nA\td.txt"));
}

// ------------------------------------------------------------- what the page reads

#[tokio::test]
async fn the_page_hears_which_commits_there_are() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let read = async || rig.manager.commits(&id).await.unwrap();
    let both = SessionCommits {
        branch: folder.branch.clone(),
        tip: tip(&rig, &folder).await,
        from: folder.base.clone(),
        count: 2,
        can_join: true,
        why_not: None,
        staged: None,
        words: None,
        all: 2,
        only: None,
        set_aside: false,
    };
    assert_eq!(read().await, both);
    // As the next press finds them.
    joins_half_way(&rig, &id, &folder).await;
    let both = SessionCommits {
        set_aside: true,
        ..both
    };
    assert_eq!(read().await, both);
    assert_eq!(joining(&rig, &id).await, BOTH, "it only looked");
    Gone::HalfRemoved.goes(&rig, &id, &folder).await;
    let unknown = SessionCommits {
        can_join: false,
        why_not: Some(WhyNot::Unknown),
        ..both.clone()
    };
    assert_eq!(read().await, unknown);
    assert_eq!(joining(&rig, &id).await, BOTH);
}

#[tokio::test]
async fn the_page_hears_the_words_of_a_single_commit() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&folder.path, &["commit", "--amend", "-m", "T", "-m", "D"]).await;
    let one = SessionCommits {
        branch: folder.branch.clone(),
        tip: tip(&rig, &folder).await,
        from: folder.base.clone(),
        count: 1,
        can_join: true,
        why_not: None,
        staged: None,
        words: Some(words("T", "D")),
        all: 1,
        only: Some(words("T", "D")),
        set_aside: false,
    };
    let read = async || rig.manager.commits(&id).await.unwrap();
    assert_eq!(read().await, one);
    // A remote has it, so its words stay, and they are still the branch's only ones.
    git(&rig.repo, &["update-ref", "refs/remotes/o/x", &one.tip]).await;
    let pushed = SessionCommits {
        can_join: false,
        why_not: Some(WhyNot::Shared),
        words: None,
        ..one
    };
    assert_eq!(read().await, pushed);

    let (id, _) = rig.finished(json!({}), "").await;
    let none = rig.manager.commits(&id).await.unwrap();
    assert_eq!((none.count, none.all), (0, 0));
    assert_eq!(none.why_not, Some(WhyNot::Nothing));
    assert_eq!((none.words, none.only), (None, None));
    let (id, _) = rig.finished(plan(), "").await;
    assert!(rig.manager.commits(&id).await.is_err());
}

/// What the page hears of the session's commits, which `count` counts.
async fn hears(rig: &Rig, id: &str, count: u32, expected: Option<CommitWords>, case: &str) {
    let seen = rig.manager.commits(id).await.unwrap();
    let heard = (seen.count, seen.can_join, seen.words, seen.only);
    assert_eq!(heard, (count, true, expected.clone(), expected), "{case}");
}

async fn title_of(folder: &Workspace) -> String {
    git(&folder.path, &["log", "-1", "--format=%B"]).await
}

/// A message of the chat is nobody's title for a commit.
#[tokio::test]
async fn the_page_hears_no_title_that_gitdesktop_chose() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    assert_eq!(title_of(&folder).await, "Do it");
    hears(&rig, &id, 1, None, "a turn's").await;
    for (message, expected) in [
        (&["-m", "Do it now"][..], Some(words("Do it now", ""))),
        (&["-m", "Do it", "-m", "Why"], Some(words("Do it", "Why"))),
        // The very same words say nothing of who chose them.
        (&["-m", "Do it"], None),
    ] {
        git(&folder.path, &[&["commit", "--amend"], message].concat()).await;
        hears(&rig, &id, 1, expected, &format!("amended: {message:?}")).await;
    }

    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    hears(&rig, &id, 2, None, "two turns'").await;
    let how = as_shown(&rig, &id, joined("Do it twice")).await;
    assert!(By::Branch.asks(&rig, &id, how).await.unwrap().joined);
    hears(&rig, &id, 1, Some(words("Do it twice", "")), "a joined one").await;

    // What a turn that was cut off left over is committed by the press.
    let (id, _) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await;
    std::fs::write(Path::new(&folder.path).join("b.txt"), "new\n").unwrap();
    rig.shut_down().await;
    let next = rig.another();
    next.host.world(|world| world.continues = false);
    next.watch().await;
    let pressed = By::Branch.asks(&next, &id, BranchWish::default()).await;
    assert_eq!(pressed.unwrap().head, tip(&next, &folder).await);
    assert_eq!(title_of(&folder).await, "Do it");
    hears(&next, &id, 1, None, "what was left over").await;
}

#[tokio::test]
async fn the_page_hears_the_title_of_a_commit_the_agent_made() {
    let rig = Rig::new().await.watched().await;
    for (title, expected) in [("Add b", Some(words("Add b", ""))), ("Do it", None)] {
        let (id, script) = rig.started(json!({})).await;
        let folder = folder_of(&rig, &id).await;
        std::fs::write(Path::new(&folder.path).join("b.txt"), "new\n").unwrap();
        git(&folder.path, &["add", "-A"]).await;
        git(&folder.path, &["commit", "-m", title]).await;
        script.emit(said("t", "It is done.")).await;
        ends(&rig, &id, &script).await;
        hears(&rig, &id, 1, expected, title).await;
    }
}

/// Neither the goal's text nor a plan's title is in the message of the turn that made the commit.
#[tokio::test]
async fn the_page_hears_no_title_of_a_goal_or_a_plan() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.started(json!({ "goal": true })).await;
    let folder = folder_of(&rig, &id).await;
    script.emit(said("m1", "GOAL NOT MET: more")).await;
    script.emit(done()).await;
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("b.txt"), "new\n").unwrap();
    script.emit(said("m2", "GOAL MET")).await;
    ends(&rig, &id, &script).await;
    assert_ne!(rig.logged(&id).turns[1].prompt.text, "Do it\nplease");
    assert_eq!(title_of(&folder).await, "Do it");
    hears(&rig, &id, 1, None, "a goal's").await;

    let (id, script) = rig.started(json!({ "access": "plan" })).await;
    let folder = folder_of(&rig, &id).await;
    let plan = json!({ "type": "plan", "id": "p", "title": "Add the b", "markdown": "m",
        "state": "ready", "missingPaths": [] });
    script
        .emit(driver(json!({ "kind": "item", "item": plan })))
        .await;
    ends(&rig, &id, &script).await;
    let edits = serde_json::from_value(json!({ "access": "edit" })).unwrap();
    rig.manager.configure(&id, edits).await.unwrap();
    rig.send(&id, "Go ahead with the plan.").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("b.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    assert_eq!(title_of(&folder).await, "Add the b");
    hears(&rig, &id, 1, None, "a plan's").await;
}

/// The release before cut a message at another place.
#[tokio::test]
async fn the_page_hears_no_title_of_an_imported_session() {
    let rig = Rig::new().await;
    let (crab, main) = ("\u{1f980}", branch_at(&rig, "main").await);
    let title = crab.repeat(36);
    for (id, is_imported) in [("old", true), ("own", false)] {
        let folder = rig.root.path().join(id).to_string_lossy().into_owned();
        let branch = format!("gd/session/{id}");
        git(&rig.repo, &["worktree", "add", "-b", &branch, &folder]).await;
        std::fs::write(Path::new(&folder).join("b.txt"), "new\n").unwrap();
        git(&folder, &["add", "-A"]).await;
        git(&folder, &["commit", "-m", &title]).await;
        let mut record = json!({
            "repoPath": rig.repo, "access": "edit",
            "workspace": { "mode": "worktree", "path": folder, "branch": branch, "base": main },
        });
        if is_imported {
            record["importedFrom"] = json!({ "store": "delegate", "at": 1 });
        }
        let turn = json!({
            "id": "t", "index": 0, "startedAt": 1, "trigger": "user",
            "prompt": prompt(&crab.repeat(50)), "agent": "claude", "model": "", "effort": "",
            "access": "edit", "permission": "editFreely", "items": [],
        });
        let started = serde_json::from_value(json!({ "kind": "turnStarted", "turn": turn }));
        let ended = json!({ "kind": "turnEnded", "turnId": "t", "outcome": "done" });
        let events = [started.unwrap(), serde_json::from_value(ended).unwrap()];
        write_session(&rig.dir(id), record, &events);
    }
    rig.watch().await;
    hears(&rig, "old", 1, None, "the release's").await;
    hears(
        &rig,
        "own",
        1,
        Some(words(&title, "")),
        "nobody imported it",
    )
    .await;
}

/// What the join takes along is told, and nothing else of the folder.
#[tokio::test]
async fn the_page_hears_what_is_staged_beside_the_commits() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let is_told = async || {
        let seen = rig.manager.commits(&id).await.unwrap();
        (seen.can_join, seen.staged.is_some())
    };
    assert_eq!(is_told().await, (true, false), "after finished turns");
    for name in ["b.txt", "mine.txt"] {
        std::fs::write(Path::new(&folder.path).join(name), "mine\n").unwrap();
    }
    assert_eq!(is_told().await, (true, false), "only edited");
    git(&folder.path, &["add", "mine.txt"]).await;
    assert_eq!(is_told().await, (true, true));
    let done = By::Branch.asks(&rig, &id, joined("Mine too")).await;
    assert!(done.unwrap().joined);
    let taken = ["show", "--format=%s", "--name-only", &folder.branch];
    let taken = git(&rig.repo, &taken).await;
    assert_eq!(taken, "Mine too\n\nb.txt\nc.txt\nmine.txt");
    let edited = format!("{}:b.txt", folder.branch);
    assert_eq!(git(&rig.repo, &["show", &edited]).await, "new");
    assert_eq!(is_told().await, (true, false), "it is in the commit");

    git(&folder.path, &["add", "b.txt"]).await;
    assert_eq!(is_told().await, (true, true));
    let shared = ["update-ref", "refs/remotes/o/x", &folder.branch];
    git(&rig.repo, &shared).await;
    assert_eq!(is_told().await, (false, false), "no join takes it along");
}

/// Wherever it was renamed: the log takes the name as somebody looks.
#[tokio::test]
async fn the_page_finds_a_branch_that_was_renamed() {
    let rig = Rig::new().await.watched().await;
    for reads_commits in [false, true] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let name = format!("feat/{id}");
        renamed(&rig, &folder, &name).await;
        let found = match reads_commits {
            true => rig.manager.commits(&id).await.unwrap().branch,
            false => rig.manager.find_branch(&id).await.unwrap(),
        };
        assert_eq!(found, name);
        let expected = Workspace {
            branch: name,
            ..folder
        };
        assert_eq!(rig.logged(&id).record.workspace, expected);
    }
}

// ------------------------------------------------------------- between git's two writes

fn hidden(id: &str, name: &str) -> String {
    format!("refs/gitdesktop/checkpoints/{id}/{name}")
}

/// The commit that is noted while a rename of ours runs.
async fn renaming(rig: &Rig, id: &str) -> String {
    let noted = hidden(id, "renaming");
    let args = ["for-each-ref", "--format=%(objectname)", &noted];
    git(&rig.repo, &args).await
}

/// A rename of ours that died once git had deleted the old name, with the new one still to be
/// written. The branch's last commit.
async fn dies_between(rig: &Rig, id: &str, folder: &Workspace, name: &str) -> String {
    let before = tip(rig, folder).await;
    let handle = rig.manager.handle(id).await.unwrap();
    handle.note_branch(intends(name)).await.unwrap();
    git(&rig.repo, &["update-ref", &hidden(id, "renaming"), &before]).await;
    let heads = Path::new(&rig.repo).join(".git/refs/heads");
    std::fs::remove_file(heads.join(&folder.branch)).unwrap();
    assert_eq!(branch_at(rig, &folder.branch).await, "");
    before
}

fn with_and_without_a_folder() -> impl Iterator<Item = (By, bool)> {
    let both = |by| [false, true].map(|is_deleted| (by, is_deleted));
    BOTH_WAYS.into_iter().flat_map(both)
}

#[tokio::test]
async fn a_branch_that_a_rename_lost_is_back_with_the_next_press() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for (by, is_deleted) in with_and_without_a_folder() {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        if is_deleted {
            delete_when_free(&folder.path).await;
        }
        let name = format!("feat/{id}");
        let before = dies_between(&rig, &id, &folder, &name).await;
        let old = &folder.branch;
        let seen = rig.manager.commits(&id).await.unwrap();
        assert_eq!(seen.why_not, Some(WhyNot::Unknown), "{by:?} {is_deleted}");
        assert_eq!(branch_at(&rig, old).await, "", "it only looked");
        assert_eq!(renaming(&rig, &id).await, before);

        let done = by.asks(&rig, &id, BranchWish::default()).await;
        let expected = plain_done(old, &before);
        assert_eq!(done.unwrap(), expected, "{by:?} {is_deleted}");
        assert_eq!(renaming(&rig, &id).await, "");
        assert_eq!(mark_of(&rig, old).await, id);
        let record = rig.logged(&id).record;
        assert_eq!((&record.workspace.branch, record.renaming_to), (old, None));
        if !is_deleted {
            by.leaves(&rig, &id, &folder, old).await;
        }
        let again = By::Branch.asks(&rig, &id, named(&name)).await.unwrap();
        assert_eq!(again, plain_done(&name, &before));
        assert_eq!(renaming(&rig, &id).await, "");
        assert_eq!(stays_as(&rig, &id).await, "");
    }
}

/// With a real git that is killed there. One that writes both names at once is stopped too, and
/// then the press finds one of them.
#[tokio::test]
async fn a_rename_that_is_killed_between_its_writes_loses_no_commit() {
    let _store = own_store();
    let mut rig = Rig::new().await.watched().await;
    for (by, is_deleted) in with_and_without_a_folder() {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        if is_deleted {
            delete_when_free(&folder.path).await;
        }
        let there = rig.root.path().join(format!("there-{id}"));
        let body = format!(
            "[ \"$1\" = committed ] || exit 0\ngrep -q ' {} refs/heads/gd/session/' || exit 0\ntouch '{}'\nsleep 600",
            "0".repeat(40),
            there.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")
        );
        let stops = hook(&rig, "reference-transaction", &body);
        let name = format!("feat/{id}");
        let task = tokio::spawn({
            let (manager, id, how) = (rig.manager.clone(), id.clone(), named(&name));
            async move {
                match by {
                    By::Keep => manager.keep_as(&id, how, None).await,
                    By::Branch => manager.branch(&id, how).await,
                }
            }
        });
        appears(&there).await;
        task.abort();
        assert!(task.await.is_err_and(|e| e.is_cancelled()));
        std::fs::remove_file(stops).unwrap();
        rig.shut_down().await;

        let next = rig.another().watched().await;
        let done = by.asks(&next, &id, BranchWish::default()).await.unwrap();
        let is_either = done.branch == name || done.branch == folder.branch;
        assert!(is_either, "{done:?}");
        assert_eq!(done, plain_done(&done.branch, &before), "{by:?}");
        assert_eq!(branch_at(&next, &done.branch).await, before);
        assert_eq!(mark_of(&next, &done.branch).await, id);
        assert_eq!(renaming(&next, &id).await, "");
        if !is_deleted {
            by.leaves(&next, &id, &folder, &done.branch).await;
        }
        rig = next;
    }
}

#[tokio::test]
async fn a_resume_builds_the_folder_on_a_branch_that_a_rename_lost() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let before = dies_between(&rig, &id, &folder, NEW).await;
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, before);
    assert_eq!(is_on(&folder).await, folder.branch);
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert_eq!(renaming(&rig, &id).await, "");
}

#[tokio::test]
async fn a_turn_and_going_back_find_a_branch_that_a_rename_lost() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let before = dies_between(&rig, &id, &folder, NEW).await;
    rig.shut_down().await;
    let next = rig.another().watched().await;
    a_turn(&next, &id, &folder, "d.txt").await;
    let changed = ["show", "--format=%P", "--name-status", &folder.branch];
    let changed = git(&next.repo, &changed).await;
    assert_eq!(changed, format!("{before}\n\nA\td.txt"));
    assert_eq!(renaming(&next, &id).await, "");

    dies_between(&next, &id, &folder, NEW).await;
    let first = next.logged(&id).turns.remove(0);
    let back = next.manager.rewind(&id, Some(first.id), true).await;
    back.unwrap();
    assert_eq!(tip(&next, &folder).await, before);
    assert_eq!(renaming(&next, &id).await, "");
    assert_eq!(next.logged(&id).record.renaming_to, None);
}

#[tokio::test]
async fn what_deletes_a_session_loses_no_branch_that_stays() {
    let rig = Rig::new().await.watched().await;
    for is_held in [false, true] {
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        rig.manager.keep(&id, false, None).await.unwrap();
        let before = dies_between(&rig, &id, &folder, NEW).await;
        let lock = lock_of(&rig, &folder);
        if is_held {
            std::fs::write(&lock, "").unwrap();
        }
        rig.manager.remove(&id).await.unwrap();
        assert!(!rig.dir(&id).exists());
        // Where it can't be made again, what leads to its commits stays.
        let (branch, noted) = match is_held {
            true => ("", before.as_str()),
            false => (before.as_str(), ""),
        };
        assert_eq!(branch_at(&rig, &folder.branch).await, branch, "{is_held}");
        assert_eq!(renaming(&rig, &id).await, noted, "{is_held}");
        let _ = std::fs::remove_file(lock);
    }

    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    dies_between(&rig, &id, &folder, NEW).await;
    let outcome = rig.manager.discard(&id, None, None).await.unwrap().unwrap();
    assert_eq!(outcome.branch_cleanup, BranchCleanup::Deleted);
    let all = ["for-each-ref", &hidden(&id, "")];
    assert_eq!(git(&rig.repo, &all).await, "");
}

/// The app died before git did anything, the user named the branch by hand, and the name that was
/// meant for it is another branch's.
#[tokio::test]
async fn a_name_that_was_only_meant_gives_way_to_the_sessions_own_mark() {
    let rig = Rig::new().await.watched().await;
    for act in ["message", "keep", "resume", "branch"] {
        let (id, script) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        if act == "resume" {
            rig.manager.keep(&id, false, None).await.unwrap();
        }
        let [meant, mine] = ["meant", "mine"].map(|name| format!("{name}/{id}"));
        let handle = rig.manager.handle(&id).await.unwrap();
        handle.note_branch(intends(&meant)).await.unwrap();
        renamed(&rig, &folder, &mine).await;
        git(&rig.repo, &["branch", &meant, "main"]).await;
        let others = branch_at(&rig, &meant).await;
        match act {
            "message" => {
                rig.send(&id, "And d.txt").await.unwrap();
                script.called("startTurn", 2).await;
                std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
                ends(&rig, &id, &script).await;
                let file = format!("{mine}:d.txt");
                assert_eq!(git(&rig.repo, &["show", &file]).await, "new");
            }
            "resume" => rig.manager.resume(&id).await.unwrap(),
            _ => {
                let by = if act == "keep" { By::Keep } else { By::Branch };
                let done = by.asks(&rig, &id, BranchWish::default()).await.unwrap();
                assert_eq!(done.branch, mine, "{act}");
            }
        }
        let record = rig.logged(&id).record;
        let found = (record.workspace.branch.as_str(), record.renaming_to);
        assert_eq!(found, (mine.as_str(), None), "{act}");
        assert_eq!(mark_of(&rig, &mine).await, id, "{act}");
        assert_eq!(mark_of(&rig, &meant).await, "", "{act}");
        assert_eq!(branch_at(&rig, &meant).await, others, "{act}");
        if act != "keep" {
            assert_eq!(is_on(&folder).await, mine, "{act}");
        }
    }
}

/// On a disk that can't keep `feat/` and `Feat/` apart: git would put the branch into the folder
/// that is there, and nothing would find it under the name that was asked for.
#[tokio::test]
async fn a_name_in_a_folder_of_other_letters_is_refused_before_anything_changes() {
    let rig = Rig::new().await.watched().await;
    if !crate::git::branches::refs_can_alias(&rig.repo).await {
        return;
    }
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    git(&rig.repo, &["branch", "Feat/x"]).await;
    for (name, says) in [
        (
            "feat/y",
            "Branches here are under Feat/, and this disk can't keep feat/ apart from that. Use Feat/y.",
        ),
        (
            "feat",
            "feat can't be used while a branch named Feat/x exists.",
        ),
        (
            "FEAT/X/y",
            "FEAT/X/y can't be used while a branch named Feat/x exists.",
        ),
    ] {
        let how = BranchWish {
            branch: Some(name.into()),
            ..joined("All of it")
        };
        refuses(&rig, &id, how.clone(), says).await;
        let refused = By::Branch.asks(&rig, &id, how).await;
        assert_eq!(code(refused), AgentSessionRefusal::BranchName, "{name}");
    }
}

// ------------------------------------------------------------- the commits from before a join

/// What git's own clean-up leaves once nothing but refs counts.
async fn cleans_up(rig: &Rig) {
    let expire = ["reflog", "expire", "--expire-unreachable=now", "--all"];
    git(&rig.repo, &expire).await;
    git(&rig.repo, &["gc", "-q", "--prune=now"]).await;
}

/// The hidden refs under which the session's old last commits stay.
async fn stays_as(rig: &Rig, id: &str) -> String {
    let format = "--format=%(refname:lstrip=4) %(objectname)";
    let refs = git(&rig.repo, &["for-each-ref", format, &hidden(id, "")]).await;
    let kept = ["joined-", "renamed-"];
    let stays = refs.lines();
    let stays = stays.filter(|line| kept.iter().any(|kind| line.starts_with(kind)));
    stays.collect::<Vec<_>>().join("\n")
}

fn as_joined(tip: &str) -> String {
    format!("joined-{} {tip}", &tip[..12])
}

#[tokio::test]
async fn a_turn_from_before_a_join_can_still_be_gone_back_to() {
    let rig = Rig::new().await.watched().await;
    for by in BOTH_WAYS {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let first = rig.logged(&id).turns.remove(0);
        let Some(Checkpoint::Commit { hash, .. }) = first.checkpoint else {
            panic!("it made no commit");
        };
        let before = tip(&rig, &folder).await;
        assert!(by.asks(&rig, &id, joined("One")).await.unwrap().joined);
        if by == By::Keep {
            rig.manager.resume(&id).await.unwrap();
        }
        cleans_up(&rig).await;
        let back = rig.manager.rewind(&id, Some(first.id), true).await;
        assert!(back.is_ok(), "{by:?}: {back:?}");
        assert_eq!(tip(&rig, &folder).await, hash, "{by:?}");
        assert!(!Path::new(&folder.path).join("c.txt").exists());
        assert_eq!(stays_as(&rig, &id).await, as_joined(&before), "{by:?}");
        rig.manager.discard(&id, None, None).await.unwrap();
        let all = ["for-each-ref", &hidden(&id, "")];
        assert_eq!(git(&rig.repo, &all).await, "");
    }
}

/// The user took the branch for an empty one and committed there, while a join that was cut off
/// had left the session's work off it.
#[tokio::test]
async fn a_commit_of_the_users_takes_no_commit_of_the_session_away() {
    let rig = Rig::new().await.watched().await;
    for commits in [1, 2] {
        let (id, folder, logged) = kept_half_way(&rig).await;
        git(&rig.repo, &["switch", &folder.branch]).await;
        for n in 0..commits {
            let message = format!("mine {n}");
            let commit = ["commit", "--allow-empty", "-m", &message];
            git(&rig.repo, &commit).await;
        }
        git(&rig.repo, &["switch", "main"]).await;
        let theirs = tip(&rig, &folder).await;
        rig.manager.resume(&id).await.unwrap();
        assert_eq!(tip(&rig, &folder).await, theirs);
        assert_eq!(joining(&rig, &id).await, "", "{commits}");
        assert_eq!(stays_as(&rig, &id).await, as_joined(&logged), "{commits}");
        cleans_up(&rig).await;
        git(&rig.repo, &["cat-file", "-e", &logged]).await;
    }
}

/// The join's commit was still nobody's news when the user went back behind it.
#[tokio::test]
async fn going_back_behind_a_join_that_landed_unseen_lasts() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    git(&folder.path, &["commit", "-m", "All of it"]).await;
    rig.shut_down().await;

    let next = rig.another().watched().await;
    let landed = tip(&next, &folder).await;
    let lock = Path::new(&rig.repo)
        .join(".git")
        .join(hidden(&id, "joining.lock"));
    std::fs::write(&lock, "").unwrap();
    let refused = next.manager.rewind(&id, None, true).await;
    assert!(why(refused).contains("joining.lock"));
    assert_eq!(tip(&next, &folder).await, landed);
    assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
    assert!(Path::new(&folder.path).join("c.txt").exists());
    std::fs::remove_file(lock).unwrap();

    next.manager.rewind(&id, None, true).await.unwrap();
    assert_eq!(tip(&next, &folder).await, folder.base);
    a_turn(&next, &id, &folder, "d.txt").await;
    let range = format!("{}..{}", folder.base, folder.branch);
    let files = ["log", "--format=", "--name-only", &range];
    assert_eq!(git(&next.repo, &files).await, "d.txt");
    for file in ["b.txt", "c.txt"] {
        assert!(!Path::new(&folder.path).join(file).exists(), "{file}");
    }
    assert_eq!(joining(&next, &id).await, "");
    assert_eq!(stays_as(&next, &id).await, as_joined(&logged));
}

/// The turn it went back to keeps its own commit, without what the join took along.
#[tokio::test]
async fn going_back_behind_a_join_that_landed_unseen_notes_nothing_of_it() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "Only look").await.unwrap();
    script.called("startTurn", 3).await;
    ends(&rig, &id, &script).await;
    let logged = joins_half_way(&rig, &id, &folder).await;
    stages(&folder, "mine.txt", "mine\n").await;
    git(&folder.path, &["commit", "-m", "All of it"]).await;
    rig.shut_down().await;

    let next = rig.another().watched().await;
    let second = next.logged(&id).turns[1].id.clone();
    for time in ["once", "once more"] {
        let back = next.manager.rewind(&id, Some(second.clone()), true).await;
        assert!(back.is_ok(), "{time}: {back:?}");
        assert_eq!(tip(&next, &folder).await, logged, "{time}");
        assert_eq!(last_commit(&next, &id).as_ref(), Some(&logged), "{time}");
        let has = |file: &str| Path::new(&folder.path).join(file).exists();
        assert!(has("b.txt") && has("c.txt") && !has("mine.txt"), "{time}");
    }
}

/// A turn the CLI began by itself before the join ends while that runs, and waits for the folder
/// with what it knew of the branch until then.
#[tokio::test]
async fn a_turn_beside_a_join_takes_nothing_of_it_for_its_own() {
    for writes in [false, true] {
        let rig = Rig::new().await.watched().await;
        let (id, script) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let before = tip(&rig, &folder).await;
        let (there, go) = slow_commits(&rig);
        // The command's first wait, so that the turn's look at the folder comes ahead of the join.
        let domain = rig.host.state().working_tree_lock(&folder.path).await;
        let held = acquire_repo_lock_unbounded(&domain, "a test").await;
        let beside = async {
            rig.page
                .row(&id, "the hold", |row| row.phase == Phase::Committing)
                .await;
            let begins = json!({ "kind": "turnStarted", "steerIds": [] });
            script.emit(driver(begins)).await;
            let turn = || rig.logged(&id).turns.get(2).cloned();
            guarded("its start", async {
                while turn().is_none() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            tokio::time::sleep(Duration::from_millis(500)).await;
            drop(held);
            appears(&there).await;
            assert_eq!(turn().unwrap().before, Some(before));
            if writes {
                std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
            }
            script.emit(done()).await;
            // Long enough for it to come to the lock.
            tokio::time::sleep(Duration::from_secs(1)).await;
            std::fs::write(&go, "").unwrap();
        };
        let asking = By::Branch.asks(&rig, &id, joined("One"));
        let (asked, ()) = tokio::join!(asking, beside);
        assert!(asked.unwrap().joined);
        let settled = || rig.logged(&id).turns.pop().unwrap().checkpoint;
        guarded("its commit", async {
            while settled().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        let range = format!("{}..{}", folder.base, folder.branch);
        let made = git(&rig.repo, &["rev-list", "--reverse", &range]).await;
        let made = made.lines().next().unwrap().to_string();
        match settled() {
            Some(Checkpoint::None { .. }) => assert!(!writes),
            Some(Checkpoint::Commit { parent, files, .. }) => {
                assert!(writes, "the join is no work of this turn's");
                assert_eq!((parent, files), (Some(made), Some(1)));
            }
            other => panic!("{other:?}"),
        }
    }
}

/// The commit it made is behind the session then, though a turn can begin where it began.
#[tokio::test]
async fn a_turn_after_going_back_behind_a_join_knows_nothing_of_it() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "").await;
    let folder = folder_of(&rig, &id).await;
    std::fs::write(Path::new(&folder.path).join("mine.txt"), "x\n").unwrap();
    git(&folder.path, &["add", "-A"]).await;
    git(&folder.path, &["commit", "-m", "mine"]).await;
    let done = By::Branch.asks(&rig, &id, joined("One")).await.unwrap();
    assert!(done.joined);
    rig.manager.rewind(&id, None, true).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, folder.base);

    // The agent of that turn is another one, which has read nothing of the first.
    rig.host.world(|world| world.scripts.remove(&id));
    rig.send(&id, "Look around").await.unwrap();
    let script = rig.host.script(&id).await;
    script.called("startTurn", 1).await;
    ends(&rig, &id, &script).await;
    let checkpoint = rig.logged(&id).turns.pop().unwrap().checkpoint;
    let is_none = matches!(checkpoint, Some(Checkpoint::None { .. }));
    assert!(is_none, "{checkpoint:?}");
}

/// Somebody made a branch of the name that was meant, while the session was kept.
#[tokio::test]
async fn a_resume_takes_no_branch_of_somebody_elses_for_the_sessions() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let before = dies_between(&rig, &id, &folder, NEW).await;
    git(&rig.repo, &["branch", NEW, "main"]).await;
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, before);
    assert_eq!(is_on(&folder).await, folder.branch);
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert_eq!(mark_of(&rig, NEW).await, "");
    assert_eq!(rig.logged(&id).record.renaming_to, None);
}

/// The name can't be made again, and a turn says why, not that git has no HEAD.
#[tokio::test]
async fn a_turn_says_what_keeps_its_branch_from_coming_back() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    dies_between(&rig, &id, &folder, NEW).await;
    std::fs::write(lock_of(&rig, &folder), "").unwrap();
    rig.send(&id, "And d.txt").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
    ends(&rig, &id, &script).await;
    let said = unsaved(&rig, &id);
    assert!(said.contains(".lock"), "{said}");
    assert_eq!(branch_at(&rig, &folder.branch).await, "");
}

// ------------------------------------------------------------- a later rename that was cut off

/// Where git was when it died in a rename of a branch that has a name of the user's.
#[derive(Debug, Clone, Copy, PartialEq)]
enum DiedWith {
    NoName,
    /// The new name is there, and the folder's HEAD has the old one.
    OldHead,
    /// Only the settings have the old one.
    OldMark,
}

const DIED_WITH: [DiedWith; 3] = [DiedWith::NoName, DiedWith::OldHead, DiedWith::OldMark];

/// A name of a session's branch, and the one that a rename was to give it.
type Names = [&'static str; 2];

const APART: Names = ["mine/ID", "theirs/ID"];
/// Git can't have both at once.
const UNDER_EACH_OTHER: [Names; 2] = [["topic/ID", "topic/ID/v2"], ["topic/ID/v2", "topic/ID"]];

fn with_id(name: &str, id: &str) -> String {
    name.replace("ID", id)
}

async fn on_a_users_name(rig: &Rig) -> (String, Workspace) {
    on_the_name(rig, APART[0]).await
}

/// A session on a branch of this name, which its log knows.
async fn on_the_name(rig: &Rig, name: &str) -> (String, Workspace) {
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(rig, &id).await;
    let branch = with_id(name, &id);
    renamed(rig, &folder, &branch).await;
    let found = By::Branch.asks(rig, &id, BranchWish::default()).await;
    assert_eq!(found.unwrap().branch, branch);
    (id, Workspace { branch, ..folder })
}

/// A rename of it to `new` that died, and the commit that was on it.
async fn dies_later(rig: &Rig, id: &str, folder: &Workspace, new: &str, with: DiedWith) -> String {
    let (old, new) = (&folder.branch, with_id(new, id));
    let before = branch_at(rig, old).await;
    git(&rig.repo, &["update-ref", &hidden(id, "renaming"), &before]).await;
    let lock = match with {
        DiedWith::NoName => {
            let heads = Path::new(&rig.repo).join(".git/refs/heads");
            std::fs::remove_file(heads.join(old)).unwrap();
            return before;
        }
        DiedWith::OldHead => "HEAD.lock",
        DiedWith::OldMark => "config.lock",
    };
    let lock = git_lock(rig, id, lock);
    std::fs::write(&lock, "").unwrap();
    let rename = ["branch", "-m", "--", old, &new];
    let died = run_git(Some(&rig.repo), &rename, TEST_GIT_HANG_GUARD).await;
    assert!(died.is_err(), "{with:?}");
    std::fs::remove_file(lock).unwrap();
    assert_eq!(branch_at(rig, old).await, "");
    assert_eq!(branch_at(rig, &new).await, before);
    before
}

/// What is said of it, and the command that it names.
fn cut_off_says(
    rig: &Rig,
    (id, folder): (&str, &Workspace),
    new: &str,
    with: DiedWith,
    tip: &str,
) -> (String, Vec<String>) {
    let old = folder.branch.clone();
    let command = match with {
        DiedWith::NoName => vec!["branch".into(), old, tip[..12].into()],
        _ => vec!["branch".into(), "-m".into(), with_id(new, id), old],
    };
    let says = format!(
        "A rename of this session's branch was cut off. Its commits are safe. To go on, run this in {}: git {}",
        rig.repo,
        command.join(" ")
    );
    (says, command)
}

async fn types(rig: &Rig, command: &[String]) {
    let command: Vec<_> = command.iter().map(String::as_str).collect();
    git(&rig.repo, &command).await;
}

async fn renames(rig: &Rig, from: &str, to: &str) -> AppResult<()> {
    let rename = crate::git::branches::git_rename_branch_core;
    let state = rig.host.state();
    let renamed = rename(state, rig.repo.clone(), from.into(), to.into());
    renamed.await.map(|_| ())
}

#[tokio::test]
async fn a_later_rename_that_was_cut_off_says_how_to_go_on() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for with in DIED_WITH {
        let (id, folder) = on_a_users_name(&rig).await;
        let before = dies_later(&rig, &id, &folder, APART[1], with).await;
        let (says, command) = cut_off_says(&rig, (&id, &folder), APART[1], with, &before);
        for by in BOTH_WAYS {
            let refused = by.asks(&rig, &id, BranchWish::default()).await;
            assert_eq!(why(refused), says, "{with:?} {by:?}");
        }
        // No commit, and none that begins a history of its own.
        let all = ["for-each-ref", "refs/heads"];
        let heads = git(&rig.repo, &all).await;
        rig.send(&id, "And d.txt").await.unwrap();
        // The Keep closed the first one.
        let script = reopened(&rig, &id).await;
        script.called("startTurn", 1).await;
        std::fs::write(Path::new(&folder.path).join("d.txt"), "new\n").unwrap();
        ends(&rig, &id, &script).await;
        assert_eq!(unsaved(&rig, &id), says, "{with:?}");
        assert_eq!(git(&rig.repo, &all).await, heads, "{with:?}");
        assert_eq!(renaming(&rig, &id).await, before);

        types(&rig, &command).await;
        rig.send(&id, "And e.txt").await.unwrap();
        script.called("startTurn", 2).await;
        std::fs::write(Path::new(&folder.path).join("e.txt"), "new\n").unwrap();
        ends(&rig, &id, &script).await;
        let since = format!("{before}..{}", folder.branch);
        let made = ["log", "--reverse", "--format=", "--name-only", &since];
        let made = git(&rig.repo, &made).await;
        assert_eq!(made, "d.txt\ne.txt", "{with:?}");
        let has_all = ["merge-base", "--is-ancestor", &before, &folder.branch];
        git(&rig.repo, &has_all).await;
        let again = format!("again/{id}");
        renames(&rig, &folder.branch, &again).await.unwrap();
        assert_eq!(renaming(&rig, &id).await, "");
        let done = By::Keep.asks(&rig, &id, BranchWish::default()).await;
        assert_eq!(done.unwrap().branch, again, "{with:?}");
    }
}

/// Making the branch again beside the other one fails there.
#[tokio::test]
async fn a_session_goes_on_from_a_name_that_lies_under_the_other_one() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    for [name, new] in UNDER_EACH_OTHER {
        for with in DIED_WITH {
            let case = format!("{name} {with:?}");
            let (id, folder) = on_the_name(&rig, name).await;
            let before = dies_later(&rig, &id, &folder, new, with).await;
            let (says, command) = cut_off_says(&rig, (&id, &folder), new, with, &before);
            let refused = By::Branch.asks(&rig, &id, BranchWish::default()).await;
            assert_eq!(why(refused), says, "{case}");
            types(&rig, &command).await;
            let old = &folder.branch;
            let done = By::Branch.asks(&rig, &id, BranchWish::default()).await;
            assert_eq!(done.unwrap(), plain_done(old, &before), "{case}");
            assert_eq!(
                (is_on(&folder).await, mark_of(&rig, old).await),
                (old.clone(), id.clone())
            );
            rig.send(&id, "And e.txt").await.unwrap();
            let script = rig.host.script(&id).await;
            script.called("startTurn", 2).await;
            std::fs::write(Path::new(&folder.path).join("e.txt"), "new\n").unwrap();
            ends(&rig, &id, &script).await;
            let made = git(&rig.repo, &["rev-parse", &format!("{old}^")]).await;
            assert_eq!(made, before, "{case}");
            let again = format!("again/{id}");
            renames(&rig, old, &again).await.unwrap();
            let done = By::Keep.asks(&rig, &id, BranchWish::default()).await;
            assert_eq!(done.unwrap().branch, again, "{case}");
        }
    }
}

#[tokio::test]
async fn a_kept_session_whose_later_rename_was_cut_off_goes_on_too() {
    let rig = Rig::new().await.watched().await;
    for [name, new] in [&[APART][..], &UNDER_EACH_OTHER].concat() {
        // No folder has an old HEAD.
        for with in [DiedWith::NoName, DiedWith::OldMark] {
            let (id, folder) = on_the_name(&rig, name).await;
            rig.manager.keep(&id, false, None).await.unwrap();
            let before = dies_later(&rig, &id, &folder, new, with).await;
            let (says, command) = cut_off_says(&rig, (&id, &folder), new, with, &before);
            assert_eq!(why(rig.manager.resume(&id).await), says, "{name} {with:?}");
            types(&rig, &command).await;
            rig.manager.resume(&id).await.unwrap();
            assert_eq!(is_on(&folder).await, folder.branch);
            assert!(Path::new(&folder.path).join("b.txt").exists());
        }
    }
}

/// Whatever the log says of a rename: nothing else leads to the commits.
#[tokio::test]
async fn a_session_that_goes_leaves_the_commit_of_a_later_rename() {
    let rig = Rig::new().await.watched().await;
    for is_kept in [false, true] {
        let (id, folder) = on_a_users_name(&rig).await;
        if is_kept {
            rig.manager.keep(&id, false, None).await.unwrap();
        }
        let before = dies_later(&rig, &id, &folder, APART[1], DiedWith::NoName).await;
        match is_kept {
            true => rig.manager.remove(&id).await.unwrap(),
            false => _ = rig.manager.discard(&id, None, None).await.unwrap(),
        }
        assert!(!rig.dir(&id).exists());
        assert_eq!(renaming(&rig, &id).await, before, "{is_kept}");
    }
}

/// The branch has the commit, and nobody needs a hidden ref to it.
#[tokio::test]
async fn a_session_that_goes_takes_along_what_its_branch_has() {
    let rig = Rig::new().await.watched().await;
    for name in ["renaming", "renamed-0a1b2c3d4e5f"] {
        let (id, folder) = on_a_users_name(&rig).await;
        let before = branch_at(&rig, &folder.branch).await;
        git(&rig.repo, &["update-ref", &hidden(&id, name), &before]).await;
        rig.manager.discard(&id, None, None).await.unwrap();
        assert_eq!(branch_at(&rig, &folder.branch).await, before);
        let all = ["for-each-ref", &hidden(&id, "")];
        assert_eq!(git(&rig.repo, &all).await, "", "{name}");
    }
}

/// The refs that lead to `commit`.
async fn leading_to(rig: &Rig, commit: &str) -> String {
    let args = ["for-each-ref", "--format=%(refname)", "--contains", commit];
    git(&rig.repo, &args).await
}

/// A commit in the folder gives the name that a rename lost a history of its own, and the mark counts
/// again. The session goes on with it, and nothing takes the last ref off what was there before.
#[tokio::test]
async fn a_branch_made_anew_takes_nothing_from_what_a_rename_lost() {
    let _store = own_store();
    for (is_renamed, is_kept) in [(true, true), (true, false), (false, true), (false, false)] {
        let case = format!("renamed {is_renamed}, kept {is_kept}");
        // Two sessions can make the same commit in one second.
        let rig = Rig::new().await.watched().await;
        let (id, folder) = on_a_users_name(&rig).await;
        let before = dies_later(&rig, &id, &folder, APART[1], DiedWith::NoName).await;
        git(&folder.path, &["commit", "-qm", "anew"]).await;
        let anew = branch_at(&rig, &folder.branch).await;
        let none = ["rev-list", "--count", &anew];
        assert_eq!(git(&rig.repo, &none).await, "1", "it has no parent");
        let mut branch = folder.branch.clone();
        if is_renamed {
            let again = format!("again/{id}");
            renames(&rig, &branch, &again).await.unwrap();
            assert_ne!(leading_to(&rig, &before).await, "", "{case}");
            branch = again;
        }
        if is_kept {
            rig.manager.keep(&id, false, None).await.unwrap();
            assert_ne!(leading_to(&rig, &before).await, "", "{case}");
            rig.manager.remove(&id).await.unwrap();
        } else {
            rig.manager.discard(&id, None, None).await.unwrap();
        }
        assert!(!rig.dir(&id).exists());
        assert_eq!(branch_at(&rig, &branch).await, anew, "{case}");
        let leads = hidden(&id, &format!("renamed-{}", &before[..12]));
        assert_eq!(leading_to(&rig, &before).await, leads, "{case}");
        cleans_up(&rig).await;
        git(&rig.repo, &["cat-file", "-e", &before]).await;
    }
}

/// Its note stayed, and the user rewrote the commit since.
#[tokio::test]
async fn a_rename_that_went_well_holds_nobody_up() {
    let rig = Rig::new().await.watched().await;
    let (id, folder) = on_a_users_name(&rig).await;
    let before = branch_at(&rig, &folder.branch).await;
    git(
        &rig.repo,
        &["update-ref", &hidden(&id, "renaming"), &before],
    )
    .await;
    git(&folder.path, &["commit", "-q", "--amend", "-m", "mine"]).await;
    let theirs = branch_at(&rig, &folder.branch).await;
    for _ in 0..2 {
        let done = By::Branch.asks(&rig, &id, BranchWish::default()).await;
        assert_eq!(done.unwrap(), plain_done(&folder.branch, &theirs));
        assert_eq!(renaming(&rig, &id).await, "");
        let stays = format!("renamed-{} {before}", &before[..12]);
        assert_eq!(stays_as(&rig, &id).await, stays);
    }
}

/// Git has the new name by then, and a hook keeps it from moving the folder along.
#[tokio::test]
async fn a_later_rename_that_git_stops_in_the_middle_keeps_its_commit() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, folder) = on_a_users_name(&rig).await;
    let before = branch_at(&rig, &folder.branch).await;
    let body = "[ \"$1\" = prepared ] && grep -q ' HEAD$' && exit 1\nexit 0";
    let stops = hook(&rig, "reference-transaction", body);
    let to = format!("theirs/{id}");
    assert!(renames(&rig, &folder.branch, &to).await.is_err());
    std::fs::remove_file(stops).unwrap();
    assert_eq!(branch_at(&rig, &folder.branch).await, "");
    assert_eq!(branch_at(&rig, &to).await, before);
    assert_eq!(renaming(&rig, &id).await, before);
    let (says, command) = cut_off_says(&rig, (&id, &folder), APART[1], DiedWith::OldHead, &before);
    let refused = By::Branch.asks(&rig, &id, BranchWish::default()).await;
    assert_eq!(why(refused), says);
    types(&rig, &command).await;
    let done = By::Branch.asks(&rig, &id, BranchWish::default()).await;
    assert_eq!(done.unwrap(), plain_done(&folder.branch, &before));
}

/// The note is over with the rename, however that ended.
#[tokio::test]
async fn a_later_rename_that_ends_leaves_no_note() {
    let _store = own_store();
    let rig = Rig::new().await.watched().await;
    let (id, folder) = on_a_users_name(&rig).await;
    git(&rig.repo, &["branch", "taken"]).await;
    let refused = renames(&rig, &folder.branch, "taken").await;
    assert!(refused.is_err());
    let noted = hidden(&id, "");
    assert_eq!(git(&rig.repo, &["for-each-ref", &noted]).await, "");
    renames(&rig, &folder.branch, NEW).await.unwrap();
    assert_eq!(git(&rig.repo, &["for-each-ref", &noted]).await, "");
    assert_eq!(mark_of(&rig, NEW).await, id);

    // One that can't be noted isn't begun.
    let lock = Path::new(&rig.repo)
        .join(".git")
        .join(hidden(&id, "renaming"));
    std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
    std::fs::write(lock.with_extension("lock"), "").unwrap();
    let refused = why(renames(&rig, NEW, "other").await);
    assert!(refused.contains("renaming.lock"), "{refused}");
    assert_ne!(branch_at(&rig, NEW).await, "");
    assert_eq!(branch_at(&rig, "other").await, "");
}

/// Everything was done by then, and nobody else would say so.
#[test]
fn a_keep_that_the_log_didnt_take_says_what_it_changed() {
    fn failed<T>(what: &str) -> AppResult<T> {
        Err(AppError::Command(what.into()))
    }
    let came_to = |done: AppResult<BranchDone>, given_back| {
        let came = crate::live::manager::life::came_to(done, given_back);
        came.map_err(|e| e.to_string())
    };
    let done = |joined, warning: Option<&str>| BranchDone {
        joined,
        warning: warning.map(String::from),
        ..plain_done(NEW, "made")
    };
    assert_eq!(came_to(Ok(done(true, None)), Ok(())), Ok(done(true, None)));
    for (joined, warning, says) in [
        (false, None, "disk full"),
        (true, None, "disk full. Its commits are one now."),
        (false, Some("Look."), "disk full. Look."),
        (
            true,
            Some("Look."),
            "disk full. Its commits are one now. Look.",
        ),
    ] {
        let came = came_to(Ok(done(joined, warning)), failed("disk full"));
        assert_eq!(came, Err(says.to_string()));
    }
    let came = came_to(failed("locked"), failed("disk full"));
    assert_eq!(came, Err("locked".to_string()));
}

/// The removal itself fails, which comes last.
#[tokio::test]
async fn what_fails_after_a_rename_tells_of_the_pull_requests_too() {
    let _store = own_store();
    // Nobody can read a folder as the store, so none is moved.
    std::fs::create_dir_all(crate::local_prs::store_path().unwrap()).unwrap();
    let rig = Rig::new().await.watched().await;
    // Two files, since two sessions with the same work in the same second have the same commit.
    for (joins, file) in [(false, "b.txt"), (true, "e.txt")] {
        let (id, _) = rig.finished_twice(json!({}), file).await;
        let folder = folder_of(&rig, &id).await;
        let lock = ["worktree", "lock", "--reason", "mine", &folder.path];
        git(&rig.repo, &lock).await;
        let name = format!("feat/{id}");
        let how = BranchWish {
            branch: Some(name.clone()),
            join: joins.then(|| of_now("One", "")),
        };
        let refused = why(By::Keep.asks(&rig, &id, how).await);
        assert!(refused.contains("locked"), "{refused}");
        let old = &folder.branch;
        let left = format!(" Some local pull requests may still point at {old}.");
        let one = " Its commits are one now.";
        let ends = if joins { format!("{one}{left}") } else { left };
        assert!(refused.ends_with(&ends), "{refused}");
        assert_eq!(refused.contains(one), joins);
        assert_eq!(rig.logged(&id).record.workspace.branch, name);
    }
}
