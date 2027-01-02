//! Git killed in the middle: a worktree half built, a squash half done, and whose the files are
//! that are there afterwards.

use super::again::{hook, last_commit, slow_commits, tip};
use super::end::{folder_of, side_chat};
use super::*;
use crate::git::worktree::{list_worktree_records, BranchCleanup, CutOff};
use crate::live::contract::RemovingBy;

/// Marks the session as `begins` does, and ends its actor as a kill would.
pub(super) async fn marked(rig: &Rig, id: &str, by: RemovingBy) {
    let handle = rig.manager.handle(id).await.unwrap();
    let record = handle.lend(false).await.unwrap().record;
    rig.manager.begins(&handle, &record, by).await.unwrap();
    handle.shutdown().await;
}

/// Runs `task` until its git has made the file `there`, then ends it with its git.
async fn killed_once<T: Send + 'static>(
    there: &Path,
    task: impl Future<Output = AppResult<T>> + Send + 'static,
) {
    ended(begun(there, task).await).await;
}

/// Runs `task` until its git has made the file `there`.
async fn begun<T: Send + 'static>(
    there: &Path,
    task: impl Future<Output = AppResult<T>> + Send + 'static,
) -> tokio::task::JoinHandle<AppResult<T>> {
    let task = tokio::spawn(task);
    appears(there).await;
    assert!(!task.is_finished());
    task
}

/// Ends `task` with its git.
async fn ended<T>(task: tokio::task::JoinHandle<AppResult<T>>) {
    task.abort();
    assert!(task.await.is_err_and(|e| e.is_cancelled()));
}

// ------------------------------------------------------------- a build

/// Where a `git worktree add`, or the app that took its work back, was when it was killed.
#[derive(Debug, Clone, Copy)]
enum Killed {
    /// Between two files: no index yet, and the entry locked as "initializing".
    BetweenFiles,
    /// While it wrote a file.
    InAFile,
    /// Before the entry had a HEAD.
    BeforeHead,
    /// The folder lost its `.git` as well.
    WithoutLink,
    /// After the last file, before it unlocked the entry.
    BeforeUnlock,
    /// Its checkout had died first, so it had unlocked the entry, and the deleting came next.
    Unlocked,
    /// Later in that: the entry goes before the folder, which has lost a file already.
    WithoutEntry,
    /// After that: the entry and the folder are gone.
    TakenBack,
    /// The build had run out of time, and the app died while it took that back, the folder
    /// first. The entry is still locked, so no prune takes it.
    WithoutFolder,
}

/// A repository whose worktrees stop being built at the file `z.txt` once `slow` is on.
async fn slow_to_build() -> Rig {
    let rig = Rig::new().await;
    let at = |name: &str| Path::new(&rig.repo).join(name);
    std::fs::write(at(".gitattributes"), "z.txt filter=slow\n").unwrap();
    std::fs::write(at("z.txt"), "z\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "slow"]).await;
    rig.watched().await
}

/// Stops a git and all it started, found by the process id that its filter wrote to `pid_file`.
/// A kill reaches one process after the other, and a git that outlives its child goes on:
/// `worktree add` then deletes all it built. Windows has no such stop, so the order stays
/// open there.
#[cfg(unix)]
fn stop_git(pid_file: &Path) {
    let pid = std::fs::read_to_string(pid_file).unwrap();
    let pid = pid.trim().parse().unwrap();
    // SAFETY: these calls take plain integers and touch no memory of ours.
    let (group, own) = unsafe { (libc::getpgid(pid), libc::getpgrp()) };
    assert!(group > 1 && group != own, "the group of {pid}: {group}");
    // SAFETY: as above.
    assert_eq!(unsafe { libc::killpg(group, libc::SIGSTOP) }, 0);
}

/// Deletes a folder. Windows can hold one for a moment after a process in it ended.
async fn deleted(folder: &Path) {
    let began = std::time::Instant::now();
    loop {
        let result = std::fs::remove_dir_all(folder);
        if crate::git::container_worktree::is_gone(folder) {
            return;
        }
        assert!(began.elapsed() < HANG_GUARD, "{folder:?}: {result:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Git's entry for the session's worktree. Git's list can leave out a damaged one.
fn entry_of(rig: &Rig, id: &str) -> PathBuf {
    Path::new(&rig.repo).join(".git/worktrees").join(id)
}

/// The session's worktree on git's list.
async fn listed(rig: &Rig, id: &str) -> Option<crate::git::worktree::WorktreeRecord> {
    let records = list_worktree_records(&rig.repo).await.unwrap();
    records.into_iter().find(|one| one.path.ends_with(id))
}

/// A kept session whose Resume was killed.
async fn half_built(rig: &Rig, killed: Killed) -> (String, Workspace) {
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    // Git runs it in the worktree. A whole path could hold what git or the shell reads as its own.
    let smudge = format!("echo $$ > ../{id}.pid; touch ../{id}.there; sleep 600");
    let beside = |end: &str| PathBuf::from(format!("{}.{end}", folder.path));
    git(&rig.repo, &["config", "filter.slow.smudge", &smudge]).await;
    let (manager, one) = (rig.manager.clone(), id.clone());
    let build = begun(&beside("there"), async move { manager.resume(&one).await }).await;
    #[cfg(unix)]
    stop_git(&beside("pid"));
    ended(build).await;
    git(&rig.repo, &["config", "--unset", "filter.slow.smudge"]).await;
    rig.manager.handle(&id).await.unwrap().shutdown().await;

    let at = |name: &str| Path::new(&folder.path).join(name);
    let admin = entry_of(rig, &id);
    let mut files = vec!["a.txt", "b.txt", "z.txt", ".git"];
    files.retain(|name| at(name).exists());
    let mut entry = vec!["HEAD", "locked", "index"];
    entry.retain(|name| admin.join(name).exists());
    let half = (vec!["a.txt", "b.txt", ".git"], vec!["HEAD", "locked"]);
    assert_eq!((files, entry), half, "what git left, before {killed:?}");
    let own = listed(rig, &id).await.unwrap();
    assert_eq!(own.locked.as_deref(), Some("initializing"));
    match killed {
        Killed::BetweenFiles => {}
        Killed::InAFile => std::fs::write(at("b.txt"), "ne").unwrap(),
        Killed::BeforeHead => {
            std::fs::remove_file(admin.join("HEAD")).unwrap();
            for file in [".gitattributes", "a.txt", "b.txt"] {
                std::fs::remove_file(at(file)).unwrap();
            }
        }
        Killed::WithoutLink => std::fs::remove_file(at(".git")).unwrap(),
        Killed::BeforeUnlock => {
            std::fs::remove_file(admin.join("index.lock")).unwrap();
            git(&folder.path, &["reset", "--hard"]).await;
        }
        Killed::Unlocked => std::fs::remove_file(admin.join("locked")).unwrap(),
        Killed::WithoutEntry => {
            deleted(&admin).await;
            std::fs::remove_file(at("a.txt")).unwrap();
        }
        Killed::TakenBack => {
            deleted(&admin).await;
            deleted(Path::new(&folder.path)).await;
        }
        Killed::WithoutFolder => deleted(Path::new(&folder.path)).await,
    }
    (id, folder)
}

const KILLED: [Killed; 9] = [
    Killed::BetweenFiles,
    Killed::InAFile,
    Killed::BeforeHead,
    Killed::WithoutLink,
    Killed::BeforeUnlock,
    Killed::Unlocked,
    Killed::WithoutEntry,
    Killed::TakenBack,
    Killed::WithoutFolder,
];

#[tokio::test]
async fn a_resume_that_was_killed_can_be_done_again() {
    let rig = slow_to_build().await;
    for killed in KILLED {
        let (id, folder) = half_built(&rig, killed).await;
        let row = rig.manager.standing(&id).await.unwrap().summary;
        assert_eq!(
            (row.kept, row.removing_by),
            (false, Some(RemovingBy::Resume)),
            "{killed:?}"
        );
        assert_eq!(
            why(rig.send(&id, "Hello?").await),
            "Resume stopped half way. Choose Resume again to finish."
        );
        rig.manager.resume(&id).await.unwrap();
        for file in ["a.txt", "b.txt", "z.txt"] {
            let file = Path::new(&folder.path).join(file);
            assert!(file.exists(), "{killed:?}: {file:?}");
        }
        let own = listed(&rig, &id).await.unwrap();
        assert_eq!((own.locked, own.prunable), (None, None), "{killed:?}");
        let lock = entry_of(&rig, &id).join("index.lock");
        assert!(!lock.exists(), "{killed:?}");
        assert_eq!(git(&folder.path, &["status", "--porcelain"]).await, "");
        let record = rig.logged(&id).record;
        assert_eq!((record.removing_since, record.removing_by), (None, None));
        assert!(!record.kept);
        assert_eq!(rig.send(&id, "Go on").await.unwrap(), Sent::Started);
    }
}

#[tokio::test]
async fn a_resume_that_was_killed_can_end_in_keep_or_discard() {
    let rig = slow_to_build().await;
    for killed in KILLED {
        let (id, folder) = half_built(&rig, killed).await;
        let before = tip(&rig, &folder).await;
        rig.manager.keep(&id, true, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists(), "{killed:?}");
        assert!(!entry_of(&rig, &id).exists(), "{killed:?}");
        assert_eq!(tip(&rig, &folder).await, before);
        assert!(rig.logged(&id).record.kept);
        rig.manager.resume(&id).await.unwrap();

        let (id, folder) = half_built(&rig, killed).await;
        let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
        assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()), "{killed:?}");
        assert!(!Path::new(&folder.path).exists() && !rig.dir(&id).exists());
        assert!(!entry_of(&rig, &id).exists(), "{killed:?}");
    }
}

#[tokio::test]
async fn what_the_user_did_in_a_half_built_folder_stays() {
    let rig = slow_to_build().await;
    let (id, folder) = half_built(&rig, Killed::BetweenFiles).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    std::fs::write(at("mine.txt"), "mine\n").unwrap();
    std::fs::write(at("a.txt"), "changed\n").unwrap();
    for refused in [
        why(rig.manager.resume(&id).await),
        why(rig.manager.keep(&id, false, None).await),
    ] {
        assert!(refused.starts_with("2 files in what is left"), "{refused}");
    }
    assert!(at("mine.txt").exists());
    let by = rig.logged(&id).record.removing_by;
    assert_eq!(by, Some(RemovingBy::Resume));
}

/// A build that git refuses by itself leaves nothing, so the session is kept as before.
#[tokio::test]
async fn a_resume_that_git_refuses_changes_nothing() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    git(&rig.repo, &["checkout", &folder.branch]).await;
    assert!(rig.manager.resume(&id).await.is_err(), "it is in use");
    let record = rig.logged(&id).record;
    assert!(record.kept && record.removing_since.is_none());

    // Somebody else's folder at its place is never taken for what a build left.
    std::fs::create_dir_all(&folder.path).unwrap();
    let foreign = Path::new(&folder.path).join("foreign.txt");
    std::fs::write(&foreign, "").unwrap();
    git(&rig.repo, &["checkout", "main"]).await;
    for _ in 0..2 {
        let refused = why(rig.manager.resume(&id).await);
        assert!(refused.contains("is there already"), "{refused}");
    }
    assert!(foreign.exists() && rig.logged(&id).record.kept);
    std::fs::remove_file(foreign).unwrap();
    rig.manager.resume(&id).await.unwrap();
}

/// The list of a second window still says "kept".
#[tokio::test]
async fn a_second_resume_finds_the_folder_as_it_is() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    rig.manager.handle(&id).await.unwrap().shutdown().await;
    let other = rig.another().watched().await;
    rig.manager.resume(&id).await.unwrap();
    rig.manager.handle(&id).await.unwrap().shutdown().await;
    let mine = Path::new(&folder.path).join("mine.txt");
    std::fs::write(&mine, "").unwrap();
    assert!(other.manager.standing(&id).await.unwrap().summary.kept);
    other.manager.resume(&id).await.unwrap();
    assert!(mine.exists());
    assert!(!other.logged(&id).record.kept);
}

// ------------------------------------------------------------- a branch that is gone

const NO_BRANCH: &str = "This session's branch is gone from this repository, so there is nothing to keep. Discard removes what is left.";

const WITH_FILES: &str = "This session's branch is gone from this repository. Its folder still has files: copy what you need, then Discard.";

#[tokio::test]
async fn nothing_is_kept_without_its_branch() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    marked(&rig, &id, RemovingBy::Discard).await;
    // As far as a discard came before the app was killed.
    std::fs::remove_file(Path::new(&folder.path).join(".git")).unwrap();
    git(&rig.repo, &["worktree", "prune"]).await;
    git(&rig.repo, &["branch", "-D", &folder.branch]).await;
    let left = Path::new(&folder.path).join("b.txt");
    assert_eq!(why(rig.manager.keep(&id, true, None).await), WITH_FILES);
    assert_eq!(why(rig.manager.resume(&id).await), WITH_FILES);
    assert!(left.exists() && !rig.logged(&id).record.kept);
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::NotRequested.into()));
    assert!(!left.exists() && !rig.dir(&id).exists());

    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    delete_when_free(&folder.path).await;
    git(&rig.repo, &["worktree", "prune"]).await;
    git(&rig.repo, &["branch", "-D", &folder.branch]).await;
    assert_eq!(why(rig.manager.keep(&id, false, None).await), NO_BRANCH);
    assert_eq!(why(rig.manager.resume(&id).await), NO_BRANCH);
}

/// Recover lost work makes it again, and nobody asked to keep anything.
#[tokio::test]
async fn a_kept_session_says_how_to_bring_its_branch_back() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let before = tip(&rig, &folder).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let branch = &folder.branch;
    git(&rig.repo, &["branch", "-D", branch]).await;
    let refused = why(rig.manager.resume(&id).await);
    assert_eq!(refused, format!("This session's branch {branch} is gone from this repository. If you deleted it in GitDesktop, bring it back with Recover lost work. Otherwise make it again, or delete the session."));
    let record = rig.logged(&id).record;
    assert!(record.kept && record.removing_since.is_none());

    git(&rig.repo, &["branch", branch, &before]).await;
    rig.manager.resume(&id).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, before);
    assert!(Path::new(&folder.path).join("b.txt").exists());
}

// ------------------------------------------------------------- a squash

#[tokio::test]
async fn a_keep_goes_on_after_a_squash_that_was_killed() {
    let rig = Rig::new().await.watched().await;
    let (there, _) = slow_commits(&rig);
    let hook = Path::new(&rig.repo).join(".git/hooks/pre-commit");
    let aside = hook.with_extension("aside");
    for squash in [true, false] {
        let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let logged = last_commit(&rig, &id).unwrap();
        let _ = std::fs::remove_file(&there);
        let (manager, one) = (rig.manager.clone(), id.clone());
        killed_once(&there, async move { manager.keep(&one, true, None).await }).await;
        rig.manager.handle(&id).await.unwrap().shutdown().await;
        assert_eq!(tip(&rig, &folder).await, folder.base, "between the two");
        std::fs::rename(&hook, &aside).unwrap();

        // What was staged since then stays on top of the turns, which are put back.
        let extra = Path::new(&folder.path).join("extra.txt");
        std::fs::write(&extra, "").unwrap();
        git(&folder.path, &["add", "-A"]).await;
        let refused = why(rig.manager.keep(&id, false, None).await);
        assert!(refused.contains("1 file isn't committed"), "{refused}");
        assert_eq!(tip(&rig, &folder).await, logged);
        git(&folder.path, &["rm", "-f", "extra.txt"]).await;

        // Made within the same second by the same author they would be one commit.
        git(&rig.repo, &["config", "user.name", "Later"]).await;
        rig.manager.keep(&id, squash, None).await.unwrap();
        let now = tip(&rig, &folder).await;
        assert_eq!(
            now == logged,
            !squash,
            "the turns' own commits or a new one"
        );
        let range = format!("{}..{}", folder.base, folder.branch);
        let commits = git(&rig.repo, &["rev-list", "--count", &range]).await;
        assert_eq!(commits, if squash { "1" } else { "2" });
        for file in ["b.txt", "c.txt"] {
            let file = format!("{}:{file}", folder.branch);
            assert_eq!(git(&rig.repo, &["show", &file]).await, "new");
        }
        assert_eq!(last_commit(&rig, &id), Some(now));
        std::fs::rename(&aside, &hook).unwrap();
    }
}

/// The app died after the join's commit and before the log took it.
#[tokio::test]
async fn a_keep_logs_the_commit_of_a_squash_that_landed_unseen() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let logged = last_commit(&rig, &id).unwrap();
    let hidden = |name: &str| format!("refs/gitdesktop/checkpoints/{id}/{name}");
    for (name, to) in [("joining", &logged), ("joining-from", &folder.base)] {
        git(&rig.repo, &["update-ref", &hidden(name), to]).await;
    }
    git(&folder.path, &["reset", "--soft", &folder.base]).await;
    git(&folder.path, &["commit", "-m", "Do it"]).await;
    let landed = tip(&rig, &folder).await;
    rig.manager.keep(&id, true, None).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, landed);
    assert_eq!(last_commit(&rig, &id), Some(landed));
    let refs = ["for-each-ref", "--format=%(refname)", &hidden("joining*")];
    assert_eq!(git(&rig.repo, &refs).await, "");
}

/// A commit that has another name too would stay there as it was, beside its copy.
#[tokio::test]
async fn commits_that_somebody_else_has_are_kept_as_they_are() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let before = tip(&rig, &folder).await;
    git(&rig.repo, &["tag", "somebodys", &before]).await;
    rig.manager.keep(&id, true, None).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, before);
    assert_eq!(last_commit(&rig, &id), Some(before));
    assert!(rig.logged(&id).record.kept);
}

#[tokio::test]
async fn turns_that_undo_each_other_are_kept_as_they_are() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    rig.send(&id, "Undo it").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::remove_file(Path::new(&folder.path).join("b.txt")).unwrap();
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    let before = tip(&rig, &folder).await;
    assert_ne!(before, folder.base);
    rig.manager.keep(&id, true, None).await.unwrap();
    assert_eq!(tip(&rig, &folder).await, before);
    assert_eq!(last_commit(&rig, &id), Some(before));
    assert!(!Path::new(&folder.path).exists());
}

/// The turns cancel out, but the user staged something since: that is what the commit is for.
#[tokio::test]
async fn staged_work_is_squashed_although_the_turns_undo_each_other() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    rig.send(&id, "Undo it").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::remove_file(at("b.txt")).unwrap();
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    // Back at the base with the last commit's own files: no squash was cut off there.
    git(&folder.path, &["reset", "--hard", &folder.base]).await;
    let state = rig.host.state();
    let last = last_commit(&rig, &id).unwrap();
    let undo = crate::git::worktree::undo_cut_off_squash;
    let undone = undo(state, &folder.path, &folder.branch, &id, &last, "keep it").await;
    assert_eq!(undone.unwrap(), CutOff::Nothing);
    assert_eq!(
        tip(&rig, &folder).await,
        folder.base,
        "the user's reset stands"
    );
    git(&folder.path, &["reset", "--hard", &last]).await;

    std::fs::write(at("mine.txt"), "mine\n").unwrap();
    git(&folder.path, &["add", "mine.txt"]).await;
    rig.manager.keep(&id, true, None).await.unwrap();
    let range = format!("{}..{}", folder.base, folder.branch);
    let commits = git(&rig.repo, &["log", "--format=%s", &range]).await;
    assert_eq!(commits, "Do it");
    let file = format!("{}:mine.txt", folder.branch);
    assert_eq!(git(&rig.repo, &["show", &file]).await, "mine");
}

/// Git's own refusal looks past what a user's config hides, so the look after the squash counts.
#[tokio::test]
async fn a_file_that_a_squashs_hook_left_is_not_deleted() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    git(&rig.repo, &["config", "status.showUntrackedFiles", "no"]).await;
    hook(&rig, "post-commit", "echo left > left.txt");
    let refused = why(rig.manager.keep(&id, true, None).await);
    let left = "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.";
    assert_eq!(refused, format!("{left} Its commits are one now."));
    assert!(Path::new(&folder.path).join("left.txt").exists());
    assert_eq!(last_commit(&rig, &id), Some(tip(&rig, &folder).await));
    assert_eq!(why(rig.manager.keep(&id, false, None).await), left);
}

/// Here the removal itself, which comes last.
#[tokio::test]
async fn whatever_fails_after_a_squash_says_that_the_commits_are_one() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let lock = ["worktree", "lock", "--reason", "mine", &folder.path];
    git(&rig.repo, &lock).await;
    for squash in [false, true] {
        let refused = why(rig.manager.keep(&id, squash, None).await);
        assert!(refused.contains("locked"), "{refused}");
        let says_so = refused.ends_with(" Its commits are one now.");
        assert_eq!(says_so, squash, "{refused}");
    }
    assert!(Path::new(&folder.path).join("b.txt").exists());
}

// ------------------------------------------------------------- the mark

#[tokio::test]
async fn a_refusal_says_what_stopped_half_way() {
    let rig = Rig::plain();
    let said = [
        ("keep", "Keep stopped half way. Choose Keep again to finish."),
        ("discard", "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest."),
        ("resume", "Resume stopped half way. Choose Resume again to finish."),
        ("halfGone", "This session's folder is only partly there. Choose Resume to restore it."),
    ];
    for (by, _) in said {
        let mark = json!({ "removingSince": 1, "removingBy": by });
        write_session(&rig.dir(by), mark, &[]);
    }
    rig.watch().await;
    for (by, words) in said {
        let row = serde_json::to_value(rig.page.rows(by).pop().unwrap()).unwrap();
        assert_eq!(row["removingBy"], by);
        let sent = rig.send(by, "Hello?").await;
        assert_eq!(why(sent), words);
    }
}

/// Nobody can tell then whether the folder is whole.
#[tokio::test]
async fn in_doubt_a_mark_stays() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let head = Path::new(&rig.repo).join(".git/HEAD");
    let aside = head.with_extension("aside");
    marked(&rig, &id, RemovingBy::Discard).await;
    std::fs::rename(&head, &aside).unwrap();
    assert!(rig.manager.discard(&id, None, None).await.is_err());
    let record = rig.logged(&id).record;
    assert_eq!(record.removing_by, Some(RemovingBy::Discard));
    assert!(rig.manager.keep(&id, false, None).await.is_err());
    assert!(rig.logged(&id).record.removing_since.is_some());
    assert!(Path::new(&folder.path).join("b.txt").exists());
    std::fs::rename(&aside, &head).unwrap();
    rig.manager.keep(&id, false, None).await.unwrap();
}

#[tokio::test]
async fn nothing_goes_on_in_a_folder_that_is_half_removed() {
    let rig = Rig::plain();
    let folder = rig.root.path().join("folder");
    std::fs::create_dir(&folder).unwrap();
    let session = |mark: Value| {
        let mut change = json!({
            "repoPath": rig.repo,
            "workspace": { "mode": "worktree", "path": folder, "branch": "b", "base": "" },
            "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
        });
        for (field, value) in mark.as_object().unwrap() {
            change[field] = value.clone();
        }
        change
    };
    let turn = || cut_off_turn("t", 1_000_000_000);
    let mark = json!({ "removingSince": 1, "removingBy": "keep" });
    write_session(&rig.dir("half"), session(mark), &[turn()]);
    write_session(&rig.dir("whole"), session(json!({})), &[turn()]);
    let continues = |id: &str| Standing::on_disk(rig.logged(id), false).cut_off.is_some();
    assert!(continues("whole") && !continues("half"));
    rig.watch().await;
    rig.host.script("whole").await.called("startTurn", 1).await;

    // A copy would work in the repository's own folder if it took this one for gone.
    for (of, expected) in [("half", Path::new(&rig.repo)), ("whole", &folder)] {
        let side = side_chat(&rig, of).await;
        rig.send(&side, "What is it?").await.unwrap();
        rig.host.script(&side).await.called("open", 1).await;
        let conversations = rig.logged(&side).record.conversations;
        let cwd = &conversations.values().next().unwrap().cwd;
        assert_eq!(Path::new(cwd), expected, "{of}");
    }
}

/// One that had to wait for its turn can be too old by the time it comes.
#[tokio::test]
async fn a_session_that_waited_too_long_is_not_continued() {
    let rig = Rig::plain();
    let now = 1_000_000_000;
    for age in 1..=4 {
        let one = json!({
            "repoPath": rig.repo,
            "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
        });
        let turn = cut_off_turn("t", now - age);
        write_session(&rig.dir(&format!("s{age}")), one, &[turn]);
    }
    rig.watch().await;
    for id in ["s1", "s2", "s3"] {
        rig.host.script(id).await.called("startTurn", 1).await;
    }
    rig.host.world(|world| world.now += 25 * 60 * 60 * 1000);
    rig.host.script("s1").await.emit(done()).await;
    rig.page
        .row("s1", "its end", |row| row.phase == Phase::Idle)
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rig.host.world(|world| world.scripts.len()), 3);
}

// ------------------------------------------------------------- files that start programs

fn notices(rig: &Rig, id: &str) -> Vec<String> {
    let turns = rig.logged(id).turns;
    let items = turns.iter().flat_map(|turn| &turn.items);
    let notices = items.filter_map(|item| match item {
        Item::Note { code, text, .. } if code == "guardedFiles" => Some(text.clone()),
        _ => None,
    });
    notices.collect()
}

/// Of the last turn; `None` = its work is in a commit.
fn why_unsaved(rig: &Rig, id: &str) -> Option<String> {
    match rig.logged(id).turns.pop().unwrap().checkpoint {
        Some(Checkpoint::Commit { .. }) => None,
        other => Some(format!("{other:?}")),
    }
}

/// Writes `files` as a shell command of the running turn would, then ends the turn.
async fn a_command_writes(rig: &Rig, id: &str, script: &Script, files: &[&str]) {
    let folder = folder_of(rig, id).await.path;
    script.emit(tool("run", "running")).await;
    for file in files {
        let file = Path::new(&folder).join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "x\n").unwrap();
    }
    script.emit(tool("run", "done")).await;
    script.emit(done()).await;
    rig.page
        .row(id, "its end", |row| row.phase == Phase::Idle)
        .await;
}

#[tokio::test]
async fn a_turn_says_which_files_that_start_programs_it_changed() {
    let rig = Rig::new().await.watched().await;
    git(&rig.repo, &["config", "core.hooksPath", "tools/hooks"]).await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    for change in [json!({}), checkout] {
        let (id, script) = rig.started(change).await;
        let written = ["src/a.rs", ".husky/pre-commit", "tools/hooks/pre-push"];
        a_command_writes(&rig, &id, &script, &written).await;
        let expected = "This turn changed files that can start programs on your computer: \".husky/pre-commit\", \"tools/hooks/pre-push\".";
        assert_eq!(notices(&rig, &id), [expected]);

        rig.send(&id, "More").await.unwrap();
        script.called("startTurn", 2).await;
        let many = [
            ".claude/settings.json",
            ".mcp.json",
            "a/.codex/config.toml",
            "b/.gemini/x",
            "c/.agents/x",
            "opencode.json",
            "z/.opencode/x",
        ];
        a_command_writes(&rig, &id, &script, &many).await;
        let said = notices(&rig, &id).pop().unwrap();
        assert!(
            said.ends_with(": \".claude/settings.json\", \".mcp.json\", \"a/.codex/config.toml\", \"b/.gemini/x\", \"c/.agents/x\" and 2 more."),
            "{said}"
        );
        rig.send(&id, "Something else").await.unwrap();
        script.called("startTurn", 3).await;
        a_command_writes(&rig, &id, &script, &["src/b.rs"]).await;
        assert_eq!(notices(&rig, &id).len(), 2);
        rig.manager.discard(&id, None, None).await.unwrap();
    }
}

#[tokio::test]
async fn a_file_the_user_allowed_is_not_named_again() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await.path;
    let whole = Path::new(&folder).join(".claude").join("settings.json");
    let ask = |id: &str, path: &str| {
        let request = json!({
            "type": "approval", "id": id, "turnId": "", "at": 1, "action": "edit",
            "title": "Edit it", "why": "", "paths": [path],
            "options": [{ "id": "once", "effect": "allowOnce" }], "takesFeedback": false,
        });
        driver(json!({ "kind": "request", "request": request }))
    };
    script.emit(ask("r1", &whole.to_string_lossy())).await;
    script.emit(ask("r2", "./src/../.mcp.json")).await;
    script.emit(ask("r3", ".husky/pre-commit")).await;
    rig.page
        .row(&id, "the cards", |row| row.approvals == 3)
        .await;
    for request in rig.logged(&id).requests.iter().filter_map(Request::id) {
        let reply = match request.ends_with("r3") {
            true => Reply::Decline { feedback: None },
            false => Reply::Approve {
                option_id: "once".into(),
            },
        };
        rig.manager.reply(&id, request.into(), reply).await.unwrap();
    }
    let written = [".claude/settings.json", ".mcp.json", ".husky/pre-commit"];
    a_command_writes(&rig, &id, &script, &written).await;
    let expected =
        "This turn changed files that can start programs on your computer: \".husky/pre-commit\".";
    assert_eq!(notices(&rig, &id), [expected]);

    // What was allowed was that turn's.
    rig.send(&id, "Again").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::remove_file(Path::new(&folder).join(".mcp.json")).unwrap();
    a_command_writes(&rig, &id, &script, &[]).await;
    assert_eq!(notices(&rig, &id).len(), 2);
}

fn started_programs(files: &str) -> String {
    format!("This turn changed files that can start programs on your computer: {files}.")
}

/// Git tells of neither: one it ignores, the other is in its own folder.
#[tokio::test]
async fn a_turn_also_names_what_git_doesnt_see() {
    let rig = Rig::new().await.watched().await;
    let repo = Path::new(&rig.repo).to_path_buf();
    std::fs::write(repo.join(".gitignore"), ".husky/_/\n.claude/*.local.json\n").unwrap();
    std::fs::create_dir_all(repo.join(".git/hooks")).unwrap();
    std::fs::write(repo.join(".git/hooks/pre-push"), "mine\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "ignores"]).await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    for (change, in_checkout) in [(json!({}), false), (checkout, true)] {
        let (id, script) = rig.started(change).await;
        let mut files = vec![".husky/_/pre-commit", ".claude/settings.local.json"];
        let mut named = "\".claude/settings.local.json\", \".husky/_/pre-commit\"".to_string();
        if in_checkout {
            files.push(".git/hooks/pre-push");
            named = named.replace(", ", ", \".git/hooks/pre-push\", ");
        }
        if cfg!(unix) {
            // Git lists a new link there. A junction to nothing it doesn't.
            named = named.replacen(", ", ", \".gemini\", ", 1);
        }
        // A guarded name that leads to nothing is no reason to look at none.
        let folder = PathBuf::from(folder_of(&rig, &id).await.path);
        dangling(&folder.join(".gemini"), &folder.join("nothing"));
        a_command_writes(&rig, &id, &script, &files).await;
        assert_eq!(notices(&rig, &id), [started_programs(&named)]);

        // As they were at the start of the next one.
        rig.send(&id, "More").await.unwrap();
        script.called("startTurn", 2).await;
        a_command_writes(&rig, &id, &script, &["src.txt"]).await;
        assert_eq!(notices(&rig, &id).len(), 1);
        rig.send(&id, "And more").await.unwrap();
        script.called("startTurn", 3).await;
        std::fs::remove_file(folder.join(".husky/_/pre-commit")).unwrap();
        a_command_writes(&rig, &id, &script, &[]).await;
        let last = notices(&rig, &id).pop().unwrap();
        assert_eq!(last, started_programs("\".husky/_/pre-commit\""));
        remove_link(&folder.join(".gemini"));
        rig.manager.discard(&id, None, None).await.unwrap();
    }
}

fn dangling(link: &Path, to: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, link).unwrap();
    #[cfg(windows)]
    {
        let plain = |path: &Path| path.to_string_lossy().replace('/', "\\");
        let mut mklink = std::process::Command::new("cmd");
        mklink.args(["/d", "/c", "mklink", "/J", &plain(link), &plain(to)]);
        assert!(mklink.output().unwrap().status.success());
    }
}

fn remove_link(link: &Path) {
    #[cfg(unix)]
    std::fs::remove_file(link).unwrap();
    #[cfg(windows)]
    std::fs::remove_dir(link).unwrap();
}

/// What a refused commit left is there when the next turn starts, so it isn't that one's.
#[tokio::test]
async fn a_turn_after_a_refused_commit_names_only_its_own_files() {
    let rig = Rig::new().await.watched().await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await.path;
    // Git can't commit without a name, and the files stay as they are.
    git(&rig.repo, &["config", "user.useConfigOnly", "true"]).await;
    git(&rig.repo, &["config", "--unset", "user.email"]).await;
    let written = [".mcp.json", "a/.codex/x", "c/.codex/z"];
    a_command_writes(&rig, &id, &script, &written).await;
    let first = started_programs("\".mcp.json\", \"a/.codex/x\", \"c/.codex/z\"");
    assert_eq!(notices(&rig, &id), [first.as_str()]);
    let refused = rig.logged(&id).turns[0].checkpoint.clone();
    assert!(
        matches!(refused, Some(Checkpoint::None { .. })),
        "{refused:?}"
    );
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    std::fs::write(Path::new(&folder).join("a/.codex/x"), "longer\n").unwrap();
    a_command_writes(&rig, &id, &script, &["b/.codex/y"]).await;
    let second = started_programs("\"a/.codex/x\", \"b/.codex/y\"");
    assert_eq!(notices(&rig, &id), [first, second]);
}

/// What differs between two branches is nobody's turn.
#[tokio::test]
async fn a_turn_that_ends_on_another_branch_names_no_files() {
    let rig = Rig::new().await;
    git(&rig.repo, &["checkout", "-b", "other"]).await;
    std::fs::write(Path::new(&rig.repo).join(".mcp.json"), "theirs\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "theirs"]).await;
    git(&rig.repo, &["checkout", "main"]).await;
    let rig = rig.watched().await;
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(&rig, &id).await.path;
    git(&folder, &["checkout", "other"]).await;
    a_command_writes(&rig, &id, &script, &["opencode.json"]).await;
    assert_eq!(notices(&rig, &id), [""; 0]);
}

/// In the user's checkout the branch is theirs to switch while a turn runs.
#[tokio::test]
async fn a_branch_switched_in_the_checkout_names_no_files_either() {
    let rig = Rig::new().await;
    git(&rig.repo, &["checkout", "-b", "other"]).await;
    std::fs::write(Path::new(&rig.repo).join(".mcp.json"), "theirs\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "theirs"]).await;
    git(&rig.repo, &["checkout", "main"]).await;
    let rig = rig.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, script) = rig.started(checkout).await;
    git(&rig.repo, &["checkout", "other"]).await;
    a_command_writes(&rig, &id, &script, &["src.txt"]).await;
    assert_eq!(notices(&rig, &id), [""; 0]);
    // A turn that begins there is measured there.
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    git(&rig.repo, &["config", "core.hooksPath", "tools"]).await;
    a_command_writes(&rig, &id, &script, &["opencode.json"]).await;
    let named = started_programs("\".git/config\", \"opencode.json\"");
    assert_eq!(notices(&rig, &id), [named]);
}

/// A branch holds none of git's own files, so those are the turn's on whichever it ends.
#[tokio::test]
async fn a_turn_that_makes_a_branch_still_names_gits_own_files() {
    let rig = Rig::new().await;
    std::fs::create_dir_all(Path::new(&rig.repo).join(".git/hooks")).unwrap();
    git(&rig.repo, &["config", "extensions.worktreeConfig", "true"]).await;
    let rig = rig.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, script) = rig.started(checkout).await;
    git(&rig.repo, &["switch", "-c", "feat"]).await;
    git(&rig.repo, &["config", "core.pager", "tools/pager"]).await;
    let own = ["config", "--worktree", "core.editor", "tools/editor"];
    git(&rig.repo, &own).await;
    let exclude = Path::new(&rig.repo).join(".git/info/exclude");
    std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
    std::fs::write(exclude, ".husky/_/\n").unwrap();
    let written = [".git/hooks/pre-commit", ".mcp.json", ".husky/_/h"];
    a_command_writes(&rig, &id, &script, &written).await;
    let named =
        started_programs("\".git/config\", \".git/config.worktree\", \".git/hooks/pre-commit\"");
    assert_eq!(notices(&rig, &id), [named]);
}

/// Git is silent about a tracked file the user told it not to look at, and about a repository in
/// the folder.
#[tokio::test]
async fn a_turn_names_what_git_was_told_to_pass_over() {
    let rig = Rig::new().await.watched().await;
    let repo = Path::new(&rig.repo).to_path_buf();
    std::fs::create_dir_all(repo.join(".husky/_")).unwrap();
    std::fs::write(repo.join(".gitignore"), ".husky/_/\n").unwrap();
    for file in [".mcp.json", "opencode.json", ".husky/_/h"] {
        std::fs::write(repo.join(file), "x\n").unwrap();
    }
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "settings"]).await;
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let folder = PathBuf::from(folder_of(&rig, &id).await.path);
    let path = folder.to_string_lossy().into_owned();
    let nested = folder.join(".claude/skills/own");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::create_dir_all(folder.join(".husky/_")).unwrap();
    std::fs::write(folder.join(".husky/_/h"), "x\n").unwrap();
    std::fs::write(nested.join("a.md"), "x\n").unwrap();
    let nested = nested.to_string_lossy().into_owned();
    git(&nested, &["init", "-b", "main"]).await;
    git(&nested, &["config", "user.name", "a"]).await;
    git(&nested, &["config", "user.email", "a@b"]).await;
    git(&nested, &["add", "-A"]).await;
    git(&nested, &["commit", "-m", "own"]).await;
    rig.send(&id, "Go on").await.unwrap();
    script.called("startTurn", 2).await;
    a_command_writes(&rig, &id, &script, &["c.txt"]).await;
    git(&path, &["update-index", "--skip-worktree", ".mcp.json"]).await;
    git(
        &path,
        &["update-index", "--assume-unchanged", "opencode.json"],
    )
    .await;
    let earlier = notices(&rig, &id).len();

    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 3).await;
    for file in [".mcp.json", "opencode.json", ".claude/skills/own/a.md"] {
        std::fs::write(folder.join(file), "longer\n").unwrap();
    }
    // An install writes its files again.
    a_command_writes(&rig, &id, &script, &[".husky/_/h", "d.txt"]).await;
    let named = started_programs("\".claude/skills/own/a.md\", \".mcp.json\", \"opencode.json\"");
    assert_eq!(notices(&rig, &id)[earlier..], [named]);
    assert_eq!(why_unsaved(&rig, &id), None);
}

/// Nobody can compare then: what the files were is gone with the app.
#[tokio::test]
async fn a_turn_the_app_closed_during_says_that_nothing_was_compared() {
    const CLOSED: &str = "GitDesktop closed during this turn, so it couldn't check the files that can start programs.";
    let rig = Rig::new().await;
    let one = json!({
        "repoPath": rig.repo, "access": "edit",
        "workspace": { "mode": "checkout", "path": rig.repo, "branch": "", "base": "" },
        "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
    });
    write_session(
        &rig.dir("closed"),
        one.clone(),
        &[cut_off_turn("t", 1_000_000_000)],
    );
    // This one ended elsewhere, long before.
    let mut other = one.clone();
    other["conversations"]["claude"]["id"] = json!(actor::new_id());
    other["importedFrom"] = json!({ "store": "delegate", "at": 3 });
    let ended = json!({ "kind": "turnEnded", "turnId": "t", "outcome": "done" });
    let ended: SessionEvent = serde_json::from_value(ended).unwrap();
    let events = [cut_off_turn("t", 1), ended.clone()];
    write_session(&rig.dir("other"), other, &events);
    // Two copies: one of a turn that ended before it was saved, one whose own turn was cut off.
    for (copy, last_copied) in [("copied", "t"), ("own", "an earlier one")] {
        let mut session = one.clone();
        session["conversations"]["claude"]["id"] = json!(actor::new_id());
        session["links"] =
            json!([{ "type": "forkOf", "sessionId": "closed", "turnId": last_copied }]);
        let began = cut_off_turn("t", 1);
        write_session(&rig.dir(copy), session, &[began, ended.clone()]);
    }
    rig.watch().await;
    let script = rig.host.script("closed").await;
    script.called("startTurn", 1).await;
    let said = |id: &str| -> Vec<String> {
        let turns = rig.logged(id).turns;
        let items = turns.iter().flat_map(|turn| &turn.items);
        let notes = items.filter_map(|item| match item {
            Item::Note { code, text, .. } if code == "guardedUnchecked" => Some(text.clone()),
            _ => None,
        });
        notes.collect()
    };
    assert_eq!(said("closed"), [CLOSED]);
    // The turns after it are compared again.
    a_command_writes(&rig, "closed", &script, &[".mcp.json"]).await;
    assert_eq!(notices(&rig, "closed"), [started_programs("\".mcp.json\"")]);
    assert_eq!(said("closed"), [CLOSED]);
    for (id, expected) in [("other", 0), ("copied", 0), ("own", 1)] {
        rig.send(id, "Go on").await.unwrap();
        let script = rig.host.script(id).await;
        script.called("startTurn", 1).await;
        assert_eq!(said(id), vec![CLOSED; expected], "{id}");
        script.emit(done()).await;
        rig.page
            .row(id, "its end", |row| row.phase == Phase::Idle)
            .await;
    }
}

/// The agent began it by itself, so what it did first was there when GitDesktop looked.
#[tokio::test]
async fn a_turn_the_agent_began_is_measured_from_the_last_ones_end() {
    let rig = Rig::new().await;
    std::fs::write(Path::new(&rig.repo).join(".gitignore"), ".husky/_/\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "ignores"]).await;
    let rig = rig.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    for change in [json!({}), checkout] {
        let (id, script) = rig.started(change).await;
        a_command_writes(&rig, &id, &script, &["b.txt"]).await;
        let folder = PathBuf::from(folder_of(&rig, &id).await.path);
        std::fs::create_dir_all(folder.join(".husky/_")).unwrap();
        std::fs::write(folder.join(".husky/_/pre-commit"), "first\n").unwrap();
        script
            .emit(driver(
                json!({ "kind": "turnStarted", "prompt": null, "steerIds": [] }),
            ))
            .await;
        rig.page
            .row(&id, "its start", |row| row.phase == Phase::Running)
            .await;
        a_command_writes(&rig, &id, &script, &["c.txt"]).await;
        let named = started_programs("\".husky/_/pre-commit\"");
        assert_eq!(notices(&rig, &id), [named]);
        rig.manager.discard(&id, None, None).await.unwrap();
        std::fs::remove_dir_all(Path::new(&rig.repo).join(".husky")).unwrap_or_default();
    }
}
