//! Another worktree inside a session's folder, when the folder goes: every way refuses, and
//! nothing of either is lost.

use super::again::{hook, tip};
use super::cut_off::marked;
use super::end::{asked, folder_of};
use super::*;
use crate::git::container_worktree::{base_dir, unmark};
use crate::git::nested_worktree::refuse_nested;
use crate::git::worktree::BranchCleanup;
use crate::live::contract::{RemovingBy, ToldGone};
use crate::live::manager::life::DiscardOutcome;

const FEAT: &str = ".claude/worktrees/feat";
const DRAFT: &str = "only here\n";

/// A checkout as Claude Code makes one, with a file no commit has. `from` = where git runs.
async fn checkout_from(from: &str, folder: &str, name: &str) -> PathBuf {
    let at = Path::new(folder).join(name);
    let at_s = at.to_string_lossy().into_owned();
    let made = ["worktree", "add", "-q", "-b", "worktree-feat", &at_s];
    git(from, &made).await;
    std::fs::write(at.join("draft.txt"), DRAFT).unwrap();
    at
}

async fn checkout_in(folder: &str) -> PathBuf {
    checkout_from(folder, folder, FEAT).await
}

/// A rig whose repository ignores the checkouts of agents, and `node_modules`.
async fn ignoring() -> Rig {
    let rig = Rig::new().await.watched().await;
    ignores(&rig).await;
    rig
}

async fn ignores(rig: &Rig) {
    let rules = Path::new(&rig.repo).join(".gitignore");
    std::fs::write(rules, ".claude/worktrees/\nnode_modules/\n").unwrap();
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-qm", "rules"]).await;
}

/// The refusal over the checkout at `inner`, which has to be there still.
fn refusal_over(inner: &Path) -> String {
    let at = dunce::canonicalize(inner).unwrap();
    format!(
        "Can't remove the worktree while another one is inside its folder — remove or move the \
         one at {} first.",
        at.display()
    )
}

#[track_caller]
fn is_refused<T: std::fmt::Debug>(result: AppResult<T>, inner: &Path) {
    match result {
        Err(AppError::InvalidArgument(text)) => assert_eq!(text, refusal_over(inner)),
        other => panic!("not refused over it: {other:?}"),
    }
}

/// The checkout with its draft, and git works in it.
async fn is_there(inner: &Path) {
    let draft = std::fs::read_to_string(inner.join("draft.txt")).unwrap();
    assert_eq!(draft, DRAFT);
    let status = git(&inner.to_string_lossy(), &["status", "--porcelain"]).await;
    assert_eq!(status, "?? draft.txt");
}

/// What the user does as told.
async fn remove_with_git(rig: &Rig, inner: &Path) {
    let at = inner.to_string_lossy();
    git(&rig.repo, &["worktree", "remove", "--force", &at]).await;
    assert!(!inner.exists());
}

/// Whether the session's log ever got a mark, one that was taken off again included.
fn was_marked(rig: &Rig, id: &str) -> bool {
    let log = std::fs::read_to_string(rig.dir(id).join("log.jsonl")).unwrap();
    log.contains("\"removingBy\":\"")
}

fn mark(rig: &Rig, id: &str) -> Option<RemovingBy> {
    let record = rig.logged(id).record;
    let has_time = record.removing_since.is_some();
    assert_eq!(has_time, record.removing_by.is_some());
    record.removing_by
}

async fn discard(rig: &Rig, id: &str) -> AppResult<Option<DiscardOutcome>> {
    guarded("the discard", rig.manager.discard(id, None, None)).await
}

/// Discards once nothing is in the way.
async fn is_discarded(rig: &Rig, id: &str, folder: &Workspace, cleanup: BranchCleanup) {
    let outcome = discard(rig, id).await.unwrap();
    assert_eq!(outcome, Some(cleanup.into()));
    assert!(!Path::new(&folder.path).exists() && !rig.dir(id).exists());
}

// ------------------------------------------------------------- Keep

#[tokio::test]
async fn a_keep_refuses_before_it_touches_the_commits() {
    for squash in [false, true] {
        let rig = ignoring().await;
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let path = folder.path.as_str();
        let inner = checkout_in(path).await;
        let script = asked(&rig, &id, "Go on").await;
        std::fs::write(Path::new(path).join("c.txt"), "c\n").unwrap();
        script.emit(done()).await;
        let idle = |row: &SessionSummary| row.phase == Phase::Idle;
        rig.page.row(&id, "its end", idle).await;
        let range = format!("{}..{}", folder.base, folder.branch);
        let commits = ["rev-list", "--count", &range];
        assert_eq!(git(&rig.repo, &commits).await, "2", "control");
        let before = tip(&rig, &folder).await;

        is_refused(rig.manager.keep(&id, squash, None).await, &inner);
        is_there(&inner).await;
        assert_eq!(tip(&rig, &folder).await, before);
        assert!(!was_marked(&rig, &id) && !rig.logged(&id).record.kept);
        assert!(Path::new(path).join("c.txt").exists());
        assert_eq!(git(path, &["status", "--porcelain"]).await, "");

        remove_with_git(&rig, &inner).await;
        // Its branch would keep the first commit from being joined.
        git(&rig.repo, &["branch", "-D", "worktree-feat"]).await;
        rig.manager.keep(&id, squash, None).await.unwrap();
        assert!(!Path::new(path).exists() && rig.logged(&id).record.kept);
        let left = if squash { "1" } else { "2" };
        assert_eq!(git(&rig.repo, &commits).await, left);
    }
}

/// A session with a finished turn and a checkout, which the turn made or somebody after it.
async fn with_checkout(rig: &Rig, in_turn: bool) -> (String, Workspace, PathBuf) {
    let (id, script) = rig.started(json!({})).await;
    let folder = folder_of(rig, &id).await;
    std::fs::write(Path::new(&folder.path).join("b.txt"), "b\n").unwrap();
    let mut inner = None;
    if in_turn {
        inner = Some(checkout_in(&folder.path).await);
    }
    script.emit(native_id("n1")).await;
    script.emit(said("t", "It is done.")).await;
    script.emit(done()).await;
    let has_ended = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    rig.page.row(&id, "the end of the turn", has_ended).await;
    let inner = match inner {
        Some(inner) => inner,
        None => checkout_in(&folder.path).await,
    };
    (id, folder, inner)
}

/// The look for uncommitted files comes first.
#[tokio::test]
async fn a_keep_counts_the_files_of_a_checkout_that_git_sees() {
    for in_turn in [true, false] {
        let rig = Rig::new().await.watched().await;
        let (id, _, inner) = with_checkout(&rig, in_turn).await;
        let refused = why(rig.manager.keep(&id, true, None).await);
        let expected = "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.";
        assert_eq!(refused, expected, "in_turn={in_turn}");
        is_there(&inner).await;
        assert!(!was_marked(&rig, &id) && !rig.logged(&id).record.kept);
    }
}

/// No look before the squash can see it, so the one under the lock counts.
#[tokio::test]
async fn a_checkout_that_a_squashs_hook_makes_stays() {
    let rig = ignoring().await;
    let (id, _) = rig.finished_twice(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let body = format!(
        "unset $(git rev-parse --local-env-vars)\n\
         git worktree add -q -b worktree-feat {FEAT} && echo 'only here' > {FEAT}/draft.txt"
    );
    let made = hook(&rig, "post-commit", &body);
    let refused = rig.manager.keep(&id, true, None).await;
    std::fs::remove_file(made).unwrap();
    let inner = Path::new(&folder.path).join(FEAT);
    match refused {
        Err(AppError::InvalidArgument(text)) => {
            let expected = format!("{} Its commits are one now.", refusal_over(&inner));
            assert_eq!(text, expected);
        }
        other => panic!("not refused over it: {other:?}"),
    }
    is_there(&inner).await;
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert!(mark(&rig, &id).is_none() && !rig.logged(&id).record.kept);
}

// ------------------------------------------------------------- Discard

#[tokio::test]
async fn a_discard_refuses_without_a_mark_and_works_once_the_checkout_is_gone() {
    for is_ignored in [true, false] {
        for in_turn in [true, false] {
            let case = format!("ignored={is_ignored} in_turn={in_turn}");
            let rig = Rig::new().await.watched().await;
            if is_ignored {
                ignores(&rig).await;
            }
            let (id, folder, inner) = with_checkout(&rig, in_turn).await;
            let before = tip(&rig, &folder).await;
            is_refused(discard(&rig, &id).await, &inner);
            is_there(&inner).await;
            assert!(!was_marked(&rig, &id), "{case}");
            assert_eq!(rig.logged(&id).turns.len(), 1, "{case}");
            assert_eq!(tip(&rig, &folder).await, before, "{case}");
            assert!(Path::new(&folder.path).join("b.txt").exists(), "{case}");

            remove_with_git(&rig, &inner).await;
            is_discarded(&rig, &id, &folder, BranchCleanup::Deleted).await;
        }
    }
}

/// No git removes the folder then.
#[tokio::test]
async fn a_discard_without_the_repository_leaves_the_checkout() {
    let rig = ignoring().await;
    let (id, folder, inner) = with_checkout(&rig, false).await;
    std::fs::rename(&rig.repo, rig.root.path().join("elsewhere")).unwrap();
    is_refused(discard(&rig, &id).await, &inner);
    assert!(inner.join("draft.txt").exists() && mark(&rig, &id).is_none());
    assert!(Path::new(&folder.path).join("b.txt").exists());

    let away = rig.root.path().join("feat");
    std::fs::rename(&inner, &away).unwrap();
    is_discarded(&rig, &id, &folder, BranchCleanup::NotRequested).await;
    assert!(away.join("draft.txt").exists());
}

/// Nor one without its `.git`, even by force.
#[tokio::test]
async fn a_second_discard_of_a_folder_git_cant_work_in_leaves_the_checkout() {
    let rig = ignoring().await;
    let (id, folder, inner) = with_checkout(&rig, false).await;
    marked(&rig, &id, RemovingBy::Discard).await;
    std::fs::remove_file(Path::new(&folder.path).join(".git")).unwrap();
    is_refused(discard(&rig, &id).await, &inner);
    is_there(&inner).await;
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert_eq!(mark(&rig, &id), Some(RemovingBy::Discard));

    remove_with_git(&rig, &inner).await;
    is_discarded(&rig, &id, &folder, BranchCleanup::Deleted).await;
}

/// What the session's folder was like before the discard that waits.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Was {
    /// A mark comes off a whole folder anyway, but not off one that lacks a committed file.
    WithoutAFile,
    /// The same with the mark of a Keep that stopped half way.
    HalfKept,
    /// Not being able to link it is an error of its own, once a removal failed.
    Unlisted,
}

/// A removal can wait for the lock for minutes.
#[tokio::test]
async fn a_checkout_that_came_while_the_discard_waited_stays() {
    for was in [Was::WithoutAFile, Was::HalfKept, Was::Unlisted] {
        let rig = ignoring().await;
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let at = |name: &str| Path::new(&folder.path).join(name);
        let before = (was == Was::HalfKept).then_some(RemovingBy::Keep);
        if let Some(by) = before {
            marked(&rig, &id, by).await;
        }
        match was {
            Was::Unlisted => {
                let entry = Path::new(&rig.repo).join(".git/worktrees").join(&id);
                std::fs::remove_dir_all(entry).unwrap();
            }
            _ => std::fs::remove_file(at("a.txt")).unwrap(),
        }
        let domain = rig.host.state().worktree_admin_lock(&rig.repo).await;
        let lock = domain.lock();
        let held = lock.lock().await;
        let (manager, of) = (rig.manager.clone(), id.clone());
        let discarding = tokio::spawn(async move { manager.discard(&of, None, None).await });
        guarded("the mark", async {
            while mark(&rig, &id) != Some(RemovingBy::Discard) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        let inner = checkout_from(&rig.repo, &folder.path, FEAT).await;
        #[cfg(unix)]
        let shut = {
            let shut = at("node_modules/x");
            std::fs::create_dir_all(&shut).unwrap();
            let mut may = shut.metadata().unwrap().permissions();
            may.set_readonly(true);
            std::fs::set_permissions(&shut, may).unwrap();
            shut
        };
        drop(held);
        is_refused(guarded("the discard", discarding).await.unwrap(), &inner);
        #[cfg(unix)]
        {
            let may = shut.metadata().unwrap().permissions();
            assert!(may.readonly(), "{was:?}: a second try opened it");
        }
        is_there(&inner).await;
        assert!(at("b.txt").exists(), "{was:?}");
        assert_eq!(mark(&rig, &id), before, "{was:?}");
    }
}

/// The compare can take a minute, in which a checkout can come.
#[test]
fn a_folder_is_deleted_without_git_only_right_after_a_look() {
    use crate::source_scan::{first_failing, flips, open_text, tokens, Kind, Scan};
    const LAST: &str = "the look after the compare and ahead of the delete";
    const ENDS: &str = "a refusal of the look ends it ahead of the delete";
    let source = include_str!("../life.rs");
    let check = |scan: &Scan| {
        let told = scan.methods("is_as_told");
        let looked = scan.calls("refuse_what_goes_along");
        let deleted = scan.calls("delete_folder");
        let is_one = looked.len() == 1 && deleted.len() == 1;
        let is_last = is_one && scan.ordered(&[&told, &looked, &deleted]);
        let on_refusal = scan.nodes().kind(Kind::If).filter(|branch| {
            let cond = branch.cond().filter(|cond| cond.kind() == Kind::Let);
            cond.is_some_and(|cond| {
                cond.pat() == Some(tokens("Err(refused)")) && looked.within(&cond).len() == 1
            })
        });
        let ends = on_refusal.filter(|branch| {
            let last = branch.stmts().last().and_then(|stmt| stmt.expr());
            last.is_some_and(|last| last.is("return Err(refused)"))
        });
        let ends = ends.len() == 1 && scan.ordered(&[&ends, &deleted]);
        first_failing(&[(is_last, LAST), (ends, ENDS)])
    };
    let scan = Scan::of_fn("life.rs", source, "delete_without_git");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let compare = "self.is_as_told(handle, record, told).await?;";
    assert_eq!(open.matches(compare).count(), 1);
    let late = open.replace(compare, "");
    let late = late.replace(
        "delete_folder(path)",
        &format!("{compare} delete_folder(path)"),
    );
    flips(&check, &scan, &late, "looked before the compare", LAST);
    let ends = "return Err(refused);";
    assert_eq!(open.matches(ends).count(), 1);
    let unread = open.replace(ends, "");
    flips(&check, &scan, &unread, "the refusal dropped", ENDS);
    let anyway = open.replace(ends, "return Ok(());");
    flips(&check, &scan, &anyway, "the refusal as a yes", ENDS);
    let whole = Scan::of_fn("life.rs", source, "delete_worktree");
    assert_eq!(whole.calls("delete_folder").len(), 0);
    assert_eq!(whole.methods("delete_without_git").len(), 2);
}

// ------------------------------------------------------------- the page's own look

/// What the page is told before it asks the user anything.
async fn foretold(rig: &Rig, id: &str) -> Option<String> {
    let told = rig.manager.nested_refusal(id).await.unwrap();
    told.map(|refusal| match refusal {
        AppError::InvalidArgument(text) => text,
        other => panic!("another kind: {other:?}"),
    })
}

#[tokio::test]
async fn the_page_is_told_of_a_checkout_in_a_sessions_own_folder() {
    let rig = ignoring().await;
    let (chat, _) = rig.finished(plan(), "").await;
    assert_eq!(foretold(&rig, &chat).await, None, "no worktree of its own");
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    assert_eq!(foretold(&rig, &id).await, None);
    let inner = checkout_in(&folder.path).await;
    let expected = Some(refusal_over(&inner));
    assert_eq!(foretold(&rig, &id).await, expected);
    is_refused(discard(&rig, &id).await, &inner);

    // Only git can say whose the folder is.
    let config = Path::new(&rig.repo).join(".git/config");
    let settings = std::fs::read(&config).unwrap();
    std::fs::write(&config, BAD).unwrap();
    let asked = rig.manager.nested_refusal(&id).await;
    std::fs::write(&config, settings).unwrap();
    cant_be_read(asked);

    // What a removal that was cut off left is the session's, though git doesn't know it.
    marked(&rig, &id, RemovingBy::Discard).await;
    std::fs::remove_file(Path::new(&folder.path).join(".git")).unwrap();
    let entry = Path::new(&rig.repo).join(".git/worktrees").join(&id);
    std::fs::remove_dir_all(entry).unwrap();
    assert_eq!(foretold(&rig, &id).await, expected);
}

/// The user moved the session's worktree with git, and put something else in its place.
#[tokio::test]
async fn a_checkout_in_a_folder_that_isnt_the_sessions_stops_no_discard() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let to = format!("{}-moved", folder.path);
    git(&rig.repo, &["worktree", "move", &folder.path, &to]).await;
    std::fs::create_dir(&folder.path).unwrap();
    let inner = checkout_from(&rig.repo, &folder.path, FEAT).await;
    let by_path = refuse_nested(&rig.repo, &folder.path).await;
    is_refused(by_path, &inner);

    assert_eq!(foretold(&rig, &id).await, None);
    let outcome = discard(&rig, &id).await.unwrap().unwrap();
    assert_eq!(outcome.folder_stayed, Some(folder.path));
    is_there(&inner).await;
    assert!(Path::new(&to).join("b.txt").exists() && !rig.dir(&id).exists());
}

/// Git's data for the worktree goes even when its folder is gone.
#[tokio::test]
async fn a_worktree_elsewhere_is_told_of_without_the_sessions_folder() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    std::fs::remove_dir_all(&folder.path).unwrap();
    assert_eq!(foretold(&rig, &id).await, None);
    let entry = Path::new(&rig.repo).join(".git/worktrees").join(&id);
    let record = entry.join("modules/dep/worktrees/far");
    let far = rig.root.path().join("far");
    std::fs::create_dir_all(&record).unwrap();
    std::fs::create_dir(&far).unwrap();
    let as_git = |at: &Path| at.display().to_string().replace('\\', "/");
    std::fs::write(record.join("gitdir"), format!("{}/.git\n", as_git(&far))).unwrap();
    std::fs::write(far.join(".git"), format!("gitdir: {}\n", as_git(&record))).unwrap();
    let told = foretold(&rig, &id).await.expect("told");
    assert!(told.contains("keeps its history in Git's data"), "{told}");
    match discard(&rig, &id).await {
        Err(AppError::InvalidArgument(text)) => assert_eq!(text, told),
        other => panic!("not refused over it: {other:?}"),
    }
    assert!(record.join("gitdir").exists());
}

// ------------------------------------------------------------- the other ways

/// A removal that was cut off is finished by a delete of its own.
#[tokio::test]
async fn a_half_removed_folder_with_a_checkout_in_it_stays() {
    let rig = ignoring().await;
    // A Resume names ignored files, but none in a folder that programs fill again.
    for name in [FEAT, "node_modules/feat"] {
        for keeps in [true, false] {
            let case = format!("{name} keeps={keeps}");
            let (id, _) = rig.finished(json!({}), "b.txt").await;
            let folder = folder_of(&rig, &id).await;
            marked(&rig, &id, RemovingBy::Keep).await;
            std::fs::remove_file(Path::new(&folder.path).join("a.txt")).unwrap();
            let inner = checkout_from(&rig.repo, &folder.path, name).await;
            let ended = match keeps {
                true => rig.manager.keep(&id, false, None).await,
                false => rig.manager.resume(&id).await,
            };
            if keeps || name != FEAT {
                is_refused(ended, &inner);
                assert_eq!(mark(&rig, &id), Some(RemovingBy::Keep), "{case}");
            } else {
                // It puts the missing files back in place of building the folder again.
                ended.unwrap();
                assert!(Path::new(&folder.path).join("a.txt").exists());
            }
            is_there(&inner).await;
            assert!(Path::new(&folder.path).join("b.txt").exists(), "{case}");
            assert!(!rig.logged(&id).record.kept, "{case}");
            remove_with_git(&rig, &inner).await;
            git(&rig.repo, &["branch", "-D", "worktree-feat"]).await;
        }
    }
}

/// Git itself doesn't mind an ignored one.
#[tokio::test]
async fn a_worktree_that_is_taken_back_leaves_the_checkout() {
    let rig = ignoring().await;
    let made = rig.host.new_worktree(&rig.repo, "main", Isolation::Host);
    let (made, _) = made.await.unwrap();
    let inner = checkout_in(&made.path).await;
    let dropped = rig.host.drop_worktree(&rig.repo, &made).await;
    is_refused(dropped, &inner);
    is_there(&inner).await;
    assert!(Path::new(&made.path).join("a.txt").exists());
    remove_with_git(&rig, &inner).await;
    rig.host.drop_worktree(&rig.repo, &made).await.unwrap();
    assert!(!Path::new(&made.path).exists());
}

/// The user reads why it stays in the middle of a sentence.
#[tokio::test]
async fn a_session_that_didnt_start_says_which_checkout_keeps_its_worktree() {
    let rig = ignoring().await;
    let body = format!(
        "[ -z \"$GD_INNER\" ] || exit 0\n\
         unset $(git rev-parse --local-env-vars)\n\
         export GD_INNER=1\n\
         git worktree add -q -b worktree-feat {FEAT} && echo 'only here' > {FEAT}/draft.txt"
    );
    let made = hook(&rig, "post-checkout", &body);
    let mut lost = prompt("Look");
    lost["attachments"] = json!([{
        "id": "gone", "name": "gone.png", "mime": "image/png", "bytes": 1,
    }]);
    let input = rig.input(json!({ "prompt": lost, "draftId": "d1" }));
    let refused = why(rig.manager.create(input).await);
    std::fs::remove_file(made).unwrap();
    let folder = rig.host.0.worktrees.join("w1");
    let inner = folder.join(FEAT);
    is_there(&inner).await;
    let (error, left) = refused.split_once('\n').unwrap();
    assert!(error.contains("gone.png is no longer there"), "{error}");
    let (path, why) = (folder.display(), refusal_over(&inner));
    let expected = format!("The worktree made for it is still at {path}: {why}");
    assert_eq!(left, expected);
}

// ------------------------------------------------------------- a repository git can't read

/// Sessions whose folders are where the app keeps a container's.
struct Contained(Rig);

impl Drop for Contained {
    fn drop(&mut self) {
        let worktrees = &self.0.host.0.worktrees;
        for folder in std::fs::read_dir(worktrees).into_iter().flatten().flatten() {
            unmark(&folder.path().to_string_lossy());
        }
        let _ = std::fs::remove_dir_all(worktrees);
    }
}

impl Contained {
    async fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let base = base_dir().unwrap();
        assert!(base.starts_with(std::env::temp_dir()), "{}", base.display());
        let place = base.join("worktrees");
        let Rig { root, repo, .. } = Rig::new().await;
        let host = TestHost::over(root.path(), place.join(format!("c0df{n:012x}")), "c");
        let rig = Rig::with(root, repo, host);
        ignores(&rig).await;
        Self(rig.watched().await)
    }
}

const BAD: &str = "[bad\n";

/// Whether git gave up over the repository's settings.
#[track_caller]
fn cant_be_read<T: std::fmt::Debug>(result: AppResult<T>) {
    let refused = why(result);
    assert!(refused.contains("bad config line 1"), "{refused}");
}

/// A discard deletes what it can there, but no checkout.
#[tokio::test]
async fn a_discard_of_a_container_session_whose_repository_cant_be_read() {
    let inside = Contained::new().await;
    let rig = &inside.0;
    let config = Path::new(&rig.repo).join(".git/config");
    let settings = std::fs::read_to_string(&config).unwrap();
    for has_checkout in [true, false] {
        let input = json!({ "isolation": "container" });
        let (id, _) = rig.finished(input, "b.txt").await;
        let folder = folder_of(rig, &id).await;
        let mut inner = None;
        if has_checkout {
            inner = Some(checkout_from(&rig.repo, &folder.path, FEAT).await);
        }
        marked(rig, &id, RemovingBy::Discard).await;
        std::fs::remove_file(Path::new(&folder.path).join(".git")).unwrap();
        std::fs::write(&config, BAD).unwrap();
        let refused = discard(rig, &id).await;
        std::fs::write(&config, &settings).unwrap();
        assert_eq!(mark(rig, &id), Some(RemovingBy::Discard));
        match inner {
            Some(inner) => {
                is_refused(refused, &inner);
                assert!(inner.join("draft.txt").exists());
                assert!(Path::new(&folder.path).join("b.txt").exists());
                remove_with_git(rig, &inner).await;
            }
            None => {
                cant_be_read(refused);
                assert!(!Path::new(&folder.path).exists());
            }
        }
        is_discarded(rig, &id, &folder, BranchCleanup::Deleted).await;
    }
}

/// Such a discard ends before the last look of the removal, which would compare.
#[tokio::test]
async fn a_repository_that_cant_be_read_hides_no_change_from_a_discard() {
    let inside = Contained::new().await;
    let rig = &inside.0;
    let config = Path::new(&rig.repo).join(".git/config");
    let (id, _) = rig
        .finished(json!({ "isolation": "container" }), "b.txt")
        .await;
    let folder = folder_of(rig, &id).await;
    std::fs::write(&config, BAD).unwrap();
    let nothing = ToldGone {
        nothing: true,
        ignored: None,
    };
    let refused = rig.manager.discard(&id, None, Some(nothing)).await;
    assert_eq!(code(refused), AgentSessionRefusal::ChangedSince);
    assert_eq!(mark(rig, &id), None);
    cant_be_read(discard(rig, &id).await);
    assert!(Path::new(&folder.path).join("b.txt").exists());
}

/// Whose the folder is only git can say then.
#[tokio::test]
async fn a_discard_without_the_repositorys_git_folder_deletes_nothing() {
    let rig = ignoring().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let folder = folder_of(&rig, &id).await;
    let git_dir = Path::new(&rig.repo).join(".git");
    std::fs::rename(git_dir, rig.root.path().join("away")).unwrap();
    let refused = why(discard(&rig, &id).await);
    assert!(refused.contains("not a git repository"), "{refused}");
    assert!(Path::new(&folder.path).join("b.txt").exists());
    assert!(!was_marked(&rig, &id));
}
