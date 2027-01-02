//! Container sessions: the agent can write everything in the folder, `.git` and hook files
//! included, and no git of ours may run any of it.

use super::again::{last_commit, tip};
use super::cut_off::marked;
use super::end::{asked, conflicts, diverge, folder_of, side_chat, unsaved, LEFT_CONFLICTS};
use super::*;
use crate::agent_sandbox::NEEDS_A_WORKTREE;
use crate::git::container_worktree::{base_dir, is_container, unmark};
use crate::git::worktree::BranchCleanup;
use crate::live::contract::{ForkInput, RemovingBy, ToldGone};
use crate::live::ignored::Told;
use crate::test_exec::write_executable;

const HOOKS: [&str; 6] = [
    "pre-commit",
    "commit-msg",
    "post-commit",
    "post-checkout",
    "post-index-change",
    "reference-transaction",
];

struct Contained {
    rig: Rig,
    marker: PathBuf,
}

impl Drop for Contained {
    fn drop(&mut self) {
        let worktrees = &self.rig.host.0.worktrees;
        for folder in std::fs::read_dir(worktrees).into_iter().flatten().flatten() {
            unmark(&folder.path().to_string_lossy());
        }
        let _ = std::fs::remove_dir_all(worktrees);
    }
}

impl Contained {
    /// Worktrees where the app keeps a session's, and a repository whose hooks are files the
    /// agent can edit.
    async fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let base = base_dir().unwrap();
        assert!(base.starts_with(std::env::temp_dir()), "{}", base.display());
        let Rig { root, repo, .. } = Rig::new().await;
        let place = base.join("worktrees").join(format!("c0de{n:012x}"));
        let host = TestHost::over(root.path(), place, "c");
        let rig = Rig::with(root, repo, host);
        let marker = rig.root.path().join("marker");
        let hooks = Path::new(&rig.repo).join(".husky");
        std::fs::create_dir(&hooks).unwrap();
        // The user's own do nothing here.
        for hook in HOOKS {
            write_executable(&hooks.join(hook), "#!/bin/sh\nexit 0\n");
        }
        std::fs::write(Path::new(&rig.repo).join(".gitignore"), "*.log\n").unwrap();
        git(&rig.repo, &["add", "-A"]).await;
        git(&rig.repo, &["commit", "-m", "hooks"]).await;
        git(&rig.repo, &["config", "core.hooksPath", ".husky"]).await;
        git(&rig.repo, &["config", "submodule.recurse", "true"]).await;
        Self {
            rig: rig.watched().await,
            marker,
        }
    }

    /// A session with one finished turn, in which the agent rewrote the hooks and did `work`.
    async fn finished(&self, work: impl AsyncFnOnce(&Path)) -> (String, Workspace) {
        let rig = &self.rig;
        let (id, script) = rig.started(json!({ "isolation": "container" })).await;
        let folder = folder_of(rig, &id).await;
        assert!(
            is_container(&folder.path),
            "on record before its first turn"
        );
        let hooks = Path::new(&folder.path).join(".husky");
        for hook in HOOKS {
            let body = format!("#!/bin/sh\n{}\n", leave(&self.marker, hook));
            write_executable(&hooks.join(hook), &body);
        }
        work(Path::new(&folder.path)).await;
        self.ends(&id, &script).await;
        (id, folder)
    }

    /// One more turn, which writes `more.txt`.
    async fn goes_on(&self, id: &str, folder: &Workspace) {
        let script = asked(&self.rig, id, "And more").await;
        std::fs::write(Path::new(&folder.path).join("more.txt"), "more\n").unwrap();
        self.ends(id, &script).await;
    }

    async fn ends(&self, id: &str, script: &Script) {
        let turns = self.rig.logged(id).turns.len();
        script.emit(said(&format!("t{turns}"), "Done.")).await;
        script.emit(done()).await;
        let has_ended = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
        self.rig.page.row(id, "the end of it", has_ended).await;
    }

    fn ran_nothing(&self, what: &str) {
        let ran = std::fs::read_to_string(&self.marker).unwrap_or_default();
        assert_eq!(ran, "", "{what} ran a program from the folder");
    }

    fn ran_something(&self, what: &str) {
        assert!(self.marker.exists(), "control: {what} ran nothing");
        std::fs::remove_file(&self.marker).unwrap();
    }

    /// A repository of the agent's at `at`, with a commit and with programs in its settings.
    async fn agents_repository(&self, at: &Path) {
        std::fs::create_dir_all(at).unwrap();
        let path = at.to_string_lossy().into_owned();
        // Not by the hardened runner, which refuses to work in there.
        let alone = async |args: &[&str]| {
            let mut git = tokio::process::Command::new("git");
            use crate::git::runner::TestGitEnv;
            git.test_git_env().args(["-C", &path]).args(args);
            let out = git.output().await.unwrap();
            assert!(out.status.success(), "{args:?}: {out:?}");
        };
        alone(&["init", "-q", "-b", "own"]).await;
        std::fs::write(at.join("mine.txt"), "mine\n").unwrap();
        std::fs::write(at.join(".gitattributes"), "* filter=z\n").unwrap();
        alone(&["add", "mine.txt", ".gitattributes"]).await;
        let who = ["-c", "user.name=A", "-c", "user.email=a@example.invalid"];
        alone(&[&who[..], &["commit", "-q", "-m", "own"]].concat()).await;
        let programs = format!(
            "[core]\n\tfsmonitor = \"{}; false\"\n[filter \"z\"]\n\tclean = \"{}; cat\"\n",
            leave(&self.marker, "fsmonitor"),
            leave(&self.marker, "filter"),
        );
        let config = at.join(".git/config");
        let settings = std::fs::read_to_string(&config).unwrap();
        std::fs::write(config, settings + &programs).unwrap();
        // Of the same size, so that git has to run the filter to see it.
        std::fs::write(at.join("mine.txt"), "nine\n").unwrap();
    }

    /// The agent puts a repository of its own in the place of the folder's `.git`.
    async fn replaces_git(&self, folder: &Path) {
        let own = self.rig.root.path().join("own");
        self.agents_repository(&own).await;
        std::fs::remove_file(folder.join(".git")).unwrap();
        std::fs::rename(own.join(".git"), folder.join(".git")).unwrap();
        std::fs::remove_dir_all(own).unwrap();
    }

    /// What was set aside for the session's folder.
    fn aside(&self, folder: &Workspace) -> Option<PathBuf> {
        let key = |path: &Path| path.file_name().unwrap().to_string_lossy().into_owned();
        let path = Path::new(&folder.path);
        let name = format!("{}-{}", key(path.parent().unwrap()), key(path));
        let aside = base_dir().unwrap().join("container-worktrees/replaced");
        Some(aside.join(name)).filter(|aside| aside.exists())
    }
}

/// How many commits the session's branch has of its own.
async fn commits(rig: &Rig, folder: &Workspace) -> String {
    let range = format!("{}..{}", folder.base, folder.branch);
    git(&rig.repo, &["rev-list", "--count", &range]).await
}

fn leave(marker: &Path, name: &str) -> String {
    let marker = marker.to_string_lossy().replace('\\', "/");
    format!("echo {name} >> '{marker}'")
}

#[tokio::test]
async fn a_turn_beside_the_agents_repositories_is_saved_and_taken_back() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| {
            std::fs::write(folder.join("b.txt"), "b\n").unwrap();
            inside.agents_repository(&folder.join("vendor/x")).await;
            inside.replaces_git(folder).await;
        })
        .await;
    inside.ran_nothing("the end of a turn");
    let first = last_commit(rig, &id).expect("the turn was committed");
    assert_eq!(tip(rig, &folder).await, first);
    let files = git(&rig.repo, &["ls-tree", "-r", "--name-only", &first]).await;
    assert!(files.contains("b.txt\nvendor/x"), "{files}");

    let script = asked(rig, &id, "More").await;
    std::fs::write(Path::new(&folder.path).join("b.txt"), "b2\n").unwrap();
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    inside.ends(&id, &script).await;
    let second = last_commit(rig, &id).unwrap();
    assert_ne!(first, second);
    assert!(rig.manager.has_work(&id).await.unwrap());
    inside.ran_nothing("a look before Discard");

    script.set_rewinds(true);
    let to = rig.logged(&id).turns[0].id.clone();
    rig.manager.rewind(&id, Some(to), true).await.unwrap();
    assert_eq!(tip(rig, &folder).await, first, "back at the first turn");
    let at = |name: &str| Path::new(&folder.path).join(name);
    assert_eq!(std::fs::read_to_string(at("b.txt")).unwrap(), "b\n");
    assert!(!at("c.txt").exists() && at("vendor/x/mine.txt").exists());
    inside.ran_nothing("going back");

    // A join has something to do then, with a link in its index.
    inside.goes_on(&id, &folder).await;
    // git removes no worktree that holds a submodule, except by force.
    for squash in [false, true] {
        let refused = why(rig.manager.keep(&id, squash, None).await);
        assert!(refused.contains("containing submodules"), "{refused}");
        inside.ran_nothing("a refused Keep");
        let left = if squash { "1" } else { "2" };
        assert_eq!(commits(rig, &folder).await, left);
        let record = rig.logged(&id).record;
        assert!(!record.kept && record.removing_since.is_none());
    }
    assert!(inside.aside(&folder).is_some(), "the agent's own commits");
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    inside.ran_nothing("Discard");
    assert!(!Path::new(&folder.path).exists());
    assert!(!is_container(&folder.path), "nothing of it is on record");
    assert_eq!(inside.aside(&folder), None);
}

#[tokio::test]
async fn a_contained_session_is_kept_and_comes_back_contained() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let mut branch = String::new();
    for squash in [false, true] {
        let (id, folder) = inside
            .finished(async |folder| {
                std::fs::write(folder.join("b.txt"), "b\n").unwrap();
                inside.replaces_git(folder).await;
            })
            .await;
        inside.goes_on(&id, &folder).await;
        rig.manager.keep(&id, squash, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists());
        inside.ran_nothing("Keep");
        let left = if squash { "1" } else { "2" };
        assert_eq!(commits(rig, &folder).await, left);
        let aside = inside.aside(&folder).expect("the agent's own commits");
        assert!(aside.join("config").is_file());
        let named = rig.manager.set_aside(&id).await.unwrap();
        assert_eq!(named.iter().map(PathBuf::from).collect::<Vec<_>>(), [aside]);
        rig.manager.resume(&id).await.unwrap();
        inside.ran_nothing("Resume");
        assert!(is_container(&folder.path) && Path::new(&folder.path).join("b.txt").exists());
        let script = asked(rig, &id, "Go on").await;
        std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
        inside.ends(&id, &script).await;
        assert_eq!(last_commit(rig, &id), Some(tip(rig, &folder).await));
        rig.manager.keep(&id, false, None).await.unwrap();
        assert!(
            is_container(&folder.path),
            "for the hooks of the next Resume"
        );
        rig.manager.remove(&id).await.unwrap();
        inside.ran_nothing("Remove");
        assert!(!is_container(&folder.path));
        assert_eq!(inside.aside(&folder), None);
        branch = folder.branch;
    }
    let folder = rig.root.path().join("plain").to_string_lossy().into_owned();
    let add = ["worktree", "add", "--detach", &folder, &branch];
    git(&rig.repo, &add).await;
    inside.ran_something("a worktree that isn't a session's");
}

/// How a removal that was cut off, or the agent, left the folder.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Left {
    /// git no longer lists it, and it has no `.git`.
    NotListed,
    /// The same, with a repository of the agent's in the place of `.git`.
    NotListedReplaced,
    NoGit,
    Replaced,
}

async fn half_removed(inside: &Contained, left: Left, nested: bool) -> (String, Workspace) {
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| {
            std::fs::write(folder.join("b.txt"), "b\n").unwrap();
            if nested {
                inside.agents_repository(&folder.join("vendor/x")).await;
            }
        })
        .await;
    let at = |name: &str| Path::new(&folder.path).join(name);
    let handle = rig.manager.handle(&id).await.unwrap();
    let record = handle.lend(false).await.unwrap().record;
    let marked = rig.manager.begins(&handle, &record, RemovingBy::Keep);
    marked.await.unwrap();
    std::fs::remove_file(at("a.txt")).unwrap();
    if matches!(left, Left::NotListed | Left::NotListedReplaced) {
        let entries = Path::new(&rig.repo).join(".git/worktrees");
        std::fs::remove_dir_all(entries).unwrap();
    }
    match left {
        Left::NotListed | Left::NoGit => std::fs::remove_file(at(".git")).unwrap(),
        Left::NotListedReplaced | Left::Replaced => {
            inside.replaces_git(Path::new(&folder.path)).await
        }
    }
    handle.shutdown().await;
    (id, folder)
}

#[tokio::test]
async fn a_contained_removal_that_was_cut_off_is_finished() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    for left in [Left::NotListed, Left::NoGit, Left::Replaced] {
        let (id, folder) = half_removed(&inside, left, false).await;
        rig.manager.keep(&id, false, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists(), "{left:?}");
        assert!(rig.logged(&id).record.kept, "{left:?}");
        let has_aside = inside.aside(&folder).is_some();
        assert_eq!(has_aside, left == Left::Replaced, "{left:?}");
        rig.manager.resume(&id).await.unwrap();
        assert!(Path::new(&folder.path).join("a.txt").exists(), "{left:?}");
        inside.ran_nothing("finishing Keep");
        assert_eq!(
            rig.manager.discard(&id, None, None).await.unwrap(),
            Some(BranchCleanup::Deleted.into())
        );

        let (id, folder) = half_removed(&inside, left, false).await;
        std::fs::write(Path::new(&folder.path).join("mine.txt"), "mine\n").unwrap();
        let kept = rig.manager.keep(&id, false, None).await;
        let refused = why(kept);
        assert!(
            refused.contains("mine.txt") || refused.contains("1 file isn't"),
            "{refused}"
        );
        assert!(Path::new(&folder.path).join("mine.txt").exists());
        inside.ran_nothing("a refused Keep");
        rig.manager.discard(&id, None, None).await.unwrap();
        assert!(!Path::new(&folder.path).exists(), "{left:?}");
        inside.ran_nothing("Discard");
    }
    // Nothing says where that repository's commits would go, so it is the user's to move.
    let (id, folder) = half_removed(&inside, Left::NotListedReplaced, false).await;
    let refused = why(rig.manager.keep(&id, false, None).await);
    assert!(refused.ends_with("\n.git"), "{refused}");
    assert!(Path::new(&folder.path).join(".git/config").is_file());
    inside.ran_nothing("a refused Keep");
}

/// Git is kept from looking into a submodule there, so whatever is in one may be somebody's.
#[tokio::test]
async fn a_submodule_with_files_counts_as_work() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let module = rig.root.path().join("module");
    inside.agents_repository(&module).await;
    let local = ["-c", "protocol.file.allow=always", "submodule"];
    let module = module.to_string_lossy().into_owned();
    git(&rig.repo, &[&local[..], &["add", &module, "sub"]].concat()).await;
    git(&rig.repo, &["commit", "-m", "sub"]).await;
    let (id, script) = rig.started(json!({ "isolation": "container" })).await;
    let sub = Path::new(&folder_of(rig, &id).await.path).join("sub");
    inside.ends(&id, &script).await;
    assert!(
        !rig.manager.has_work(&id).await.unwrap(),
        "nothing is in it"
    );
    // Checked out at the commit that is on record, with an edit in it.
    std::fs::remove_dir(&sub).unwrap();
    std::fs::rename(module, &sub).unwrap();
    assert!(rig.manager.has_work(&id).await.unwrap());
}

/// What the agent put in the place of `.git` can't be deleted either.
#[cfg(unix)]
#[tokio::test]
async fn a_folder_nobody_may_open_in_the_agents_git_is_named() {
    use std::os::unix::fs::PermissionsExt;
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| inside.replaces_git(folder).await)
        .await;
    let shut = Path::new(&folder.path).join(".git/shut");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("x"), "").unwrap();
    let may = |mode| std::fs::set_permissions(&shut, PermissionsExt::from_mode(mode)).unwrap();
    may(0o000);
    if crate::live::rest::tests::reads_all(&shut) {
        return;
    }
    let refused = why(rig.manager.discard(&id, None, None).await);
    assert_eq!(refused, "GitDesktop isn't allowed to delete what is in .git/shut. Give yourself access to it, then try again.");
    may(0o755);
    rig.manager.discard(&id, None, None).await.unwrap();
    assert!(!Path::new(&folder.path).exists());
}

/// Its missing files are put back, since somebody works in it.
#[tokio::test]
async fn a_half_removed_folder_with_a_link_is_made_whole() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    for left in [Left::NoGit, Left::Replaced] {
        let (id, folder) = half_removed(&inside, left, true).await;
        std::fs::write(Path::new(&folder.path).join("mine.txt"), "mine\n").unwrap();
        rig.manager.resume(&id).await.unwrap();
        assert!(Path::new(&folder.path).join("a.txt").exists(), "{left:?}");
        assert!(
            Path::new(&folder.path).join("mine.txt").exists(),
            "{left:?}"
        );
        inside.ran_nothing("putting files back");
        rig.manager.discard(&id, None, None).await.unwrap();
    }
}

/// A resume asks about no ignored file, so it has to name those it would delete.
#[tokio::test]
async fn a_resume_deletes_no_ignored_file_of_a_contained_folder() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    for lets_go in [false, true] {
        let (id, folder) = inside
            .finished(async |folder| std::fs::write(folder.join("x.log"), "x\n").unwrap())
            .await;
        let at = |name: &str| Path::new(&folder.path).join(name);
        std::fs::remove_file(at("a.txt")).unwrap();
        if lets_go {
            std::fs::remove_dir_all(Path::new(&rig.repo).join(".git/worktrees")).unwrap();
            let refused = why(rig.manager.resume(&id).await);
            assert!(refused.ends_with("then try again.\nx.log"), "{refused}");
            assert!(!at("a.txt").exists());
        } else {
            std::fs::remove_file(at(".git")).unwrap();
            rig.manager.resume(&id).await.unwrap();
            assert!(at("a.txt").exists());
        }
        assert!(at("x.log").exists() && at(".husky/pre-commit").exists());
        assert_eq!(rig.logged(&id).record.removing_since, None);
        inside.ran_nothing("a resume");
        rig.manager.discard(&id, None, None).await.unwrap();
    }
}

/// A marked session without its link and its rules. Its git folder is on record, so nothing says
/// that the link is gone. The path is that of an ignored file.
async fn lacks_its_rules(inside: &Contained, by: RemovingBy) -> (String, PathBuf) {
    let (id, folder) = inside.finished(async |_| ()).await;
    marked(&inside.rig, &id, by).await;
    let ignored = Path::new(&folder.path).join("x.log");
    std::fs::write(&ignored, "mine\n").unwrap();
    for name in [".git", ".gitignore"] {
        std::fs::remove_file(ignored.with_file_name(name)).unwrap();
    }
    (id, ignored)
}

/// The answer of a user whom the page asked about x.log.
async fn told_of_it(inside: &Contained, id: &str) -> Option<Told> {
    let asked = inside.rig.manager.ignored(id).await.unwrap();
    assert_eq!(asked.names, ["x.log"]);
    Some(Told {
        names: asked.names,
        key: asked.key,
    })
}

#[tokio::test]
async fn a_keep_of_a_contained_folder_names_what_a_missing_gitignore_hid() {
    let inside = Contained::new().await;
    for by in [RemovingBy::Keep, RemovingBy::HalfGone] {
        let (id, ignored) = lacks_its_rules(&inside, by).await;
        let told = told_of_it(&inside, &id).await;
        inside.rig.manager.keep(&id, false, told).await.unwrap();
        assert!(!ignored.parent().unwrap().exists(), "{by:?}");
        inside.ran_nothing("a keep");
    }
}

#[tokio::test]
async fn a_discard_of_a_contained_folder_goes_by_missing_rules_too() {
    let inside = Contained::new().await;
    for by in [RemovingBy::Keep, RemovingBy::HalfGone] {
        let (id, ignored) = lacks_its_rules(&inside, by).await;
        let discard = |ignored| {
            let told = ToldGone {
                nothing: false,
                ignored,
            };
            inside.rig.manager.discard(&id, None, Some(told))
        };
        let of_none = Told {
            names: Vec::new(),
            key: String::new(),
        };
        let refused = discard(Some(of_none)).await;
        assert!(ignored.exists(), "{by:?}: deleted unnamed");
        assert_eq!(code(refused), AgentSessionRefusal::ChangedSince);
        let told = told_of_it(&inside, &id).await;
        discard(told).await.unwrap();
        assert!(!ignored.parent().unwrap().exists(), "{by:?}");
        inside.ran_nothing("a discard");
    }
}

#[tokio::test]
async fn copies_side_chats_and_other_agents_are_contained_too() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| std::fs::write(folder.join("b.txt"), "b\n").unwrap())
        .await;
    let side = side_chat(rig, &id).await;
    asked(rig, &side, "Why?").await;
    let launched = rig.host.world(|world| world.launched.last().cloned());
    let (who, settings) = launched.unwrap();
    assert_eq!((who, settings.cwd), (side, PathBuf::from(&folder.path)));

    let input = json!({
        "id": id, "as": "fork", "access": "edit",
        "workspace": { "mode": "worktree", "from": "main" },
    });
    let input: ForkInput = serde_json::from_value(input).unwrap();
    let copy = rig.manager.fork(input).await.unwrap();
    let own = folder_of(rig, &copy).await;
    inside.ran_nothing("the checkout of a copy");
    assert!(Path::new(&own.path).join("b.txt").exists() && is_container(&own.path));
    asked(rig, &copy, "Go on").await;
    inside.ran_nothing("a copy");
}

/// A container gets only a folder whose git is on record, so any other start is refused before
/// anything is made for it.
#[tokio::test]
async fn a_container_without_a_worktree_is_refused() {
    let rig = Rig::new().await.watched().await;
    let cases = [
        json!({ "access": "plan", "workspace": { "mode": "none" } }),
        json!({ "access": "plan", "workspace": { "mode": "checkout" } }),
        json!({ "workspace": { "mode": "checkout" } }),
    ];
    for mut case in cases {
        case["isolation"] = json!("container");
        let refused = why(rig.manager.create(rig.input(case.clone())).await);
        assert!(refused.contains(NEEDS_A_WORKTREE), "{case}: {refused}");
    }
    assert!(rig.host.world(|world| world.scripts.is_empty()));
    assert!(!rig.root.path().join("sessions").exists());
}

/// The agent can write the folder's `.git`, so it never says where the repository is.
#[tokio::test]
async fn a_moved_repository_is_never_looked_for_in_a_contained_folder() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| {
            let theirs = folder.join("theirs/.git/worktrees/w");
            std::fs::create_dir_all(&theirs).unwrap();
            let pointer = format!("gitdir: {}\n", theirs.to_string_lossy().replace('\\', "/"));
            std::fs::write(folder.join(".git"), pointer).unwrap();
        })
        .await;
    let found_at = |isolation: &str| {
        let mut record = serde_json::to_value(&rig.logged(&id).record).unwrap();
        record["repoPath"] = json!("/gone");
        record["isolation"] = json!(isolation);
        rig.manager
            .found_at(&serde_json::from_value(record).unwrap())
    };
    assert_eq!(found_at("container"), rig.repo, "as it is on record");
    let theirs: PathBuf = Path::new(&folder.path)
        .join("theirs")
        .components()
        .collect();
    assert_eq!(Path::new(&found_at("host")), theirs, "control");
}

impl Contained {
    /// A branch with an agent's hook files that no container session holds: a pull request, or
    /// what a deleted session left.
    async fn theirs(&self) {
        let repo = &self.rig.repo;
        let quiet = async |args: &[&str]| {
            git(repo, &[&["-c", "core.hooksPath=/dev/null"], args].concat()).await;
        };
        quiet(&["switch", "-c", "theirs"]).await;
        for hook in HOOKS {
            let body = format!("#!/bin/sh\n{}\n", leave(&self.marker, hook));
            write_executable(&Path::new(repo).join(".husky").join(hook), &body);
        }
        quiet(&["add", "-A"]).await;
        quiet(&["commit", "-m", "theirs"]).await;
        quiet(&["switch", "main"]).await;
        self.ran_nothing("making the branch");
    }

    async fn copy(&self, id: &str, access: &str, workspace: Value) -> AppResult<String> {
        let input = json!({ "id": id, "as": "fork", "access": access, "workspace": workspace });
        let input: ForkInput = serde_json::from_value(input).unwrap();
        self.rig.manager.fork(input).await
    }
}

const NO_CHECKOUT: &str = "A session in a container can't work in your current checkout.";

#[tokio::test]
async fn no_checkout_of_a_container_session_runs_a_hook_of_its_commit() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    inside.theirs().await;
    let from = json!({ "mode": "worktree", "from": "theirs" });
    let input = json!({ "isolation": "container", "workspace": from });
    let (id, script) = rig.started(input).await;
    inside.ran_nothing("a new session's checkout");
    let folder = folder_of(rig, &id).await;
    assert!(is_container(&folder.path));
    inside.ends(&id, &script).await;

    // Nothing but the session itself says that it is a container's.
    rig.manager.keep(&id, false, None).await.unwrap();
    unmark(&folder.path);
    rig.manager.resume(&id).await.unwrap();
    inside.ran_nothing("Resume");
    assert!(is_container(&folder.path));

    let reads = inside.copy(&id, "plan", json!({ "mode": "none" })).await;
    let reads = reads.unwrap();
    let from: NewWorkspace = serde_json::from_value(from).unwrap();
    rig.manager.start_editing(&reads, from, None).await.unwrap();
    inside.ran_nothing("the start of editing");
    assert!(is_container(folder_of(rig, &reads).await.path));

    let host = json!({ "workspace": { "mode": "worktree", "from": "theirs" } });
    rig.started(host).await;
    inside.ran_something("a session on this computer");
}

/// Every turn would be refused there, and a session keeps the folder it has.
#[tokio::test]
async fn a_container_session_never_gets_the_users_checkout() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, _) = inside.finished(async |_| {}).await;
    for access in ["edit", "plan"] {
        let copy = inside.copy(&id, access, json!({ "mode": "checkout" }));
        let refused = why(copy.await);
        assert!(refused.contains(NO_CHECKOUT), "{access}: {refused}");
    }
    let reads = inside.copy(&id, "plan", json!({ "mode": "none" })).await;
    let reads = reads.unwrap();
    let to = NewWorkspace::Checkout;
    let refused = why(rig.manager.start_editing(&reads, to, None).await);
    assert!(refused.contains(NO_CHECKOUT), "{refused}");
    let from = NewWorkspace::Worktree {
        from: "main".into(),
    };
    rig.manager.start_editing(&reads, from, None).await.unwrap();
    asked(rig, &reads, "Go on").await;
}

#[tokio::test]
async fn a_merge_left_half_way_is_finished_by_the_next_turn() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    diverge(rig).await;
    let (id, folder) = inside
        .finished(async |folder| conflicts(folder, "merge").await)
        .await;
    assert_eq!(unsaved(rig, &id), LEFT_CONFLICTS);
    assert_eq!(last_commit(rig, &id), None);
    let refused = why(rig.manager.keep(&id, true, None).await);
    assert!(refused.contains("has conflicts in 1 file"), "{refused}");
    assert!(rig.manager.has_work(&id).await.unwrap());

    let script = asked(rig, &id, "Finish the merge").await;
    std::fs::write(Path::new(&folder.path).join("a.txt"), "both\n").unwrap();
    git(&folder.path, &["update-index", "a.txt"]).await;
    inside.ends(&id, &script).await;
    let made = last_commit(rig, &id).expect("the merge is finished");
    let parents = git(&rig.repo, &["log", "-1", "--format=%P", &made]).await;
    assert_eq!(parents.split(' ').count(), 2, "{parents}");
    inside.ran_nothing("a merge");
}

/// The agent leaves a repository whose git folder is on a share. `//localhost` is this
/// computer, and the share isn't there.
#[cfg(windows)]
#[tokio::test]
async fn a_nested_git_file_to_the_network_stops_git_and_not_discard() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, script) = rig.started(json!({ "isolation": "container" })).await;
    let folder = folder_of(rig, &id).await;
    let nested = Path::new(&folder.path).join("x");
    std::fs::create_dir(&nested).unwrap();
    let pointer = "gitdir: //localhost/gitdesktop-none/r/.git\n";
    std::fs::write(nested.join(".git"), pointer).unwrap();
    std::fs::write(nested.join("f.txt"), "f\n").unwrap();
    inside.ends(&id, &script).await;
    assert_eq!(last_commit(rig, &id), None);
    let has_work = rig.manager.has_work(&id).await.unwrap();
    assert!(has_work, "any doubt is a yes");
    let refused = why(rig.manager.keep(&id, false, None).await);
    let says = |what: &str| assert!(refused.contains(what), "{refused}");
    says("another computer on the network");
    says("x in this container session's folder leads");
    let cleanup = rig.manager.discard(&id, None, None).await.unwrap();
    assert_eq!(cleanup, Some(BranchCleanup::Deleted.into()));
    assert!(!Path::new(&folder.path).exists());
}

/// Its folder goes again, and so does all that is on record of it.
#[tokio::test]
async fn nothing_is_on_record_of_a_session_that_did_not_start() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let mut lost = prompt("Do it");
    lost["attachments"] = json!([{
        "id": "gone", "name": "gone.png", "mime": "image/png", "bytes": 1,
    }]);
    let input = json!({ "isolation": "container", "prompt": lost, "draftId": "d1" });
    why(rig.manager.create(rig.input(input)).await);
    let folder = rig.host.0.worktrees.join("c1");
    assert_eq!(
        rig.host.world(|world| world.made),
        1,
        "control: it was made"
    );
    assert!(!folder.exists() && !is_container(&folder));
}

/// What is there can still be the agent's.
#[tokio::test]
async fn a_deleted_session_stays_on_record_while_its_folder_holds_something() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let (id, folder) = inside
        .finished(async |folder| std::fs::write(folder.join("b.txt"), "b\n").unwrap())
        .await;
    rig.manager.keep(&id, false, None).await.unwrap();
    std::fs::create_dir(&folder.path).unwrap();
    std::fs::write(Path::new(&folder.path).join("left.txt"), "x\n").unwrap();
    rig.manager.remove(&id).await.unwrap();
    assert!(is_container(&folder.path));
}

/// No test runs the app's own host, which needs a window.
#[test]
fn the_apps_host_hands_the_isolation_on() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    for (name, maker) in [
        ("new_worktree", "session_worktree_create"),
        ("rebuild_worktree", "resume_session_worktree"),
    ] {
        let check = |scan: &Scan| {
            let made = scan.calls(maker);
            let told = made.last().and_then(|call| call.last_arg());
            first_failing(&[
                (made.len() == 1, "one way to a folder"),
                (told.is_some_and(|told| told.is("contained")), "told"),
                (scan.calls("is_contained").len() == 1, "by the isolation"),
            ])
        };
        let scan = Scan::of_fn("host.rs", include_str!("../host.rs"), name);
        assert_eq!(check(&scan), Ok(()), "{name}");
        let text = open_text(&scan);
        let never = text.replace("is_contained(isolation)", "false");
        flips(&check, &scan, &never, "never", "by the isolation");
        let deaf = text.replace(", contained).await", ", false).await");
        flips(&check, &scan, &deaf, "deaf", "told");
    }
}

/// The agent's own repository in the place of `.git` says nothing of what git ignores there.
#[tokio::test]
async fn ignored_files_are_named_without_running_the_agents_git() {
    let inside = Contained::new().await;
    let rig = &inside.rig;
    let info = Path::new(&rig.repo).join(".git/info");
    std::fs::create_dir_all(&info).unwrap();
    std::fs::write(info.join("exclude"), "*.local\ninner/\n").unwrap();
    let (id, _) = inside
        .finished(async |folder| {
            inside.replaces_git(folder).await;
            inside.agents_repository(&folder.join("inner")).await;
            std::fs::write(folder.join("draft.local"), "x").unwrap();
        })
        .await;
    let ignored = rig.manager.ignored(&id).await.unwrap();
    assert_eq!(ignored.names, ["draft.local", "inner/"]);
    inside.ran_nothing("the look for ignored files");
}
