//! Nothing is deleted without a look: whose the files are in what a removal, a held file or a
//! moved repository left of a session's folder, and how the session gets out of it.

#[cfg(windows)]
use super::again::held_open;
use super::again::tip;
use super::cut_off::marked;
use super::end::{asked, folder_of, side_chat};
use super::life::Act;
use super::sides::{is_free, resting};
use super::*;
use crate::git::runner::acquire_repo_lock_unbounded;
use crate::git::worktree::BranchCleanup;
use crate::live::contract::{RemovingBy, ToldGone};
use crate::live::ignored::Told;
#[cfg(unix)]
use crate::live::rest::tests::reads_all;

/// A session whose turn wrote `b.txt`, in a repository that ignores `*.log` and has a file in
/// a folder.
struct Case {
    rig: Rig,
    id: String,
    folder: Workspace,
}

impl Case {
    async fn new() -> Self {
        let rig = Rig::new().await;
        let at = |name: &str| Path::new(&rig.repo).join(name);
        std::fs::create_dir(at("d")).unwrap();
        std::fs::write(at("d/x.txt"), "x\n").unwrap();
        std::fs::write(at(".gitignore"), "*.log\n").unwrap();
        git(&rig.repo, &["add", "-A"]).await;
        git(&rig.repo, &["commit", "-m", "more"]).await;
        let rig = rig.watched().await;
        let (id, _) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        Self { rig, id, folder }
    }

    fn at(&self, name: &str) -> PathBuf {
        Path::new(&self.folder.path).join(name)
    }

    fn write(&self, name: &str, text: &str) {
        std::fs::write(self.at(name), text).unwrap();
    }

    fn delete(&self, name: &str) {
        std::fs::remove_file(self.at(name)).unwrap();
    }

    fn read(&self, name: &str) -> Option<String> {
        let text = std::fs::read_to_string(self.at(name)).ok()?;
        Some(text.replace("\r\n", "\n"))
    }

    /// Git let go of the worktree, and the folder stayed.
    async fn let_go(&self) {
        marked(&self.rig, &self.id, RemovingBy::Keep).await;
        self.delete(".git");
        git(&self.rig.repo, &["worktree", "prune"]).await;
    }

    async fn keep(&self) -> AppResult<()> {
        self.rig.manager.keep(&self.id, true, None).await
    }

    async fn resume(&self) -> AppResult<()> {
        self.rig.manager.resume(&self.id).await
    }

    /// Git no longer lists the folder; its `.git` still says whose it is.
    fn unlist(&self) {
        let entry = format!(".git/worktrees/{}", self.id);
        std::fs::remove_dir_all(Path::new(&self.rig.repo).join(entry)).unwrap();
    }

    fn is_adrift(&self) -> bool {
        crate::live::rest::is_adrift(&self.folder.path)
    }

    fn is_marked(&self) -> bool {
        self.rig.logged(&self.id).record.removing_since.is_some()
    }

    fn mark(&self) -> Option<RemovingBy> {
        self.rig.logged(&self.id).record.removing_by
    }

    /// Keep and Resume refuse over \`files\`, tell the user to move them and to nothing else,
    /// and take nothing.
    async fn is_refused(&self, files: &[&str]) {
        let path = &self.folder.path;
        for (doing, refused) in [
            ("keeping", why(self.keep().await)),
            ("resuming", why(self.resume().await)),
        ] {
            let mut lines = refused.lines();
            let said = lines.next().unwrap();
            let expected = match files.len() {
                1 => format!("1 file in what is left of this session's folder ({path}) isn't on its branch, and {doing} it would delete that file. Move it somewhere else, then try again."),
                many => format!("{many} files in what is left of this session's folder ({path}) aren't on its branch, and {doing} it would delete them. Move them somewhere else, then try again."),
            };
            assert_eq!(said, expected);
            let mut named: Vec<&str> = lines.collect();
            named.truncate(files.len());
            named.sort_unstable();
            assert_eq!(named, files);
            assert!(!refused.contains("ommit"), "{refused}");
        }
        assert!(self.is_marked());
    }

    /// Moves \`files\` away as told, and keeps.
    async fn does_as_told(&self, files: &[&str]) {
        let before = tip(&self.rig, &self.folder).await;
        for file in files {
            let to = self.rig.root.path().join(file.replace('/', "-"));
            std::fs::rename(self.at(file), to).unwrap();
        }
        self.keep().await.unwrap();
        assert!(!Path::new(&self.folder.path).exists());
        assert_eq!(tip(&self.rig, &self.folder).await, before);
        assert!(self.rig.logged(&self.id).record.kept);
        self.resume().await.unwrap();
        assert_eq!(self.read("b.txt").as_deref(), Some("new\n"));
        assert_eq!(git(&self.folder.path, &["status", "--porcelain"]).await, "");
    }
}

// ------------------------------------------------------------- a folder git let go of

#[tokio::test]
async fn an_edit_in_a_folder_git_let_go_of_is_seen() {
    let case = Case::new().await;
    case.let_go().await;
    case.write("a.txt", "one\nmine\n");
    case.write("d/mine.txt", "mine\n");
    case.write("x.log", "nobody's\n");
    // What the removal took, with the rules of the ignored files.
    case.delete(".gitignore");
    case.delete("d/x.txt");
    case.is_refused(&["a.txt", "d/mine.txt"]).await;
    assert_eq!(case.read("a.txt").as_deref(), Some("one\nmine\n"));
    assert_eq!(case.read("d/mine.txt").as_deref(), Some("mine\n"));
    case.does_as_told(&["a.txt", "d/mine.txt"]).await;
    assert!(!case.at("x.log").exists());

    let case = Case::new().await;
    case.let_go().await;
    case.write("a.txt", "one\nmine\n");
    let discarded = case
        .rig
        .manager
        .discard(&case.id, None, None)
        .await
        .unwrap();
    assert_eq!(discarded, Some(BranchCleanup::Deleted.into()));
    assert!(!Path::new(&case.folder.path).exists());
}

/// Its end cut off, so all that is left of it is on the branch: only a build does that itself.
#[tokio::test]
async fn a_file_the_user_shortened_is_an_edit_of_theirs() {
    let case = Case::new().await;
    case.let_go().await;
    case.write("b.txt", "ne");
    case.is_refused(&["b.txt"]).await;
    case.does_as_told(&["b.txt"]).await;
}

#[tokio::test]
async fn a_branch_that_moved_meanwhile_no_longer_holds_the_files() {
    let case = Case::new().await;
    case.let_go().await;
    let moved = ["branch", "-f", &case.folder.branch, &case.folder.base];
    git(&case.rig.repo, &moved).await;
    case.is_refused(&["b.txt"]).await;
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
}

/// The name's letters are all that is lost then.
#[tokio::test]
async fn a_name_that_only_changed_its_case() {
    let case = Case::new().await;
    case.let_go().await;
    std::fs::rename(case.at("b.txt"), case.at("B.txt")).unwrap();
    let ignores_case = case.at("b.txt").exists();
    if ignores_case {
        case.keep().await.unwrap();
    } else {
        case.is_refused(&["B.txt"]).await;
    }
}

/// Nothing says any more which commits and edits in it are new.
#[tokio::test]
async fn a_submodule_with_files_in_it_is_somebodys() {
    for lets_go in [true, false] {
        let case = with_submodule().await;
        marked(&case.rig, &case.id, RemovingBy::Discard).await;
        case.write("sub/mine.txt", "mine\n");
        if lets_go {
            let entry = format!(".git/worktrees/{}", case.id);
            std::fs::remove_dir_all(Path::new(&case.rig.repo).join(entry)).unwrap();
        } else {
            // The removal had come to the submodule, and git looks into none without its link.
            case.delete("sub/.git");
        }
        case.delete("a.txt");
        let refused = why(case.keep().await);
        if lets_go {
            assert!(refused.contains("1 file in what is left"), "{refused}");
            let refused = why(case.resume().await);
            assert!(refused.contains("1 file in what is left"), "{refused}");
        } else {
            // It is whole again but for the submodule.
            let words = "sub holds files that git doesn't look at. Move them somewhere else, then try again.";
            assert_eq!(refused, words);
            assert_eq!(case.read("a.txt").as_deref(), Some("one\n"));
            case.resume().await.unwrap();
        }
        assert!(case.at("sub/mine.txt").exists());
        case.rig
            .manager
            .discard(&case.id, None, None)
            .await
            .unwrap();
    }
}

/// A new worktree has an empty folder for each. What is written there git can neither add nor
/// name, and its own removal deletes it.
#[tokio::test]
async fn files_in_a_submodule_that_isnt_checked_out_can_be_moved_away() {
    let case = with_submodule().await;
    let modules = format!(".git/worktrees/{}/modules", case.id);
    std::fs::remove_dir_all(Path::new(&case.rig.repo).join(modules)).unwrap();
    for file in ["sub/.git", "sub/s.txt"] {
        case.delete(file);
    }
    case.write("sub/mine.txt", "mine\n");
    let words =
        "sub holds files that git doesn't look at. Move them somewhere else, then try again.";
    assert_eq!(why(case.keep().await), words);
    assert_eq!(case.read("sub/mine.txt").as_deref(), Some("mine\n"));
    let to = case.rig.root.path().join("mine.txt");
    std::fs::rename(case.at("sub/mine.txt"), to).unwrap();
    case.keep().await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());
}

/// A session without a commit of its own, in a repository whose submodule nobody checked out
/// there, and that hides what is in it from git's status.
async fn beside_a_submodule() -> Case {
    let mut case = Case::new().await;
    let module = new_module(&case.rig).await;
    let add = [&LOCAL[..], &["add", &module, "sub"]].concat();
    git(&case.rig.repo, &add).await;
    let hides = ["config", "-f", ".gitmodules", "submodule.sub.ignore", "all"];
    git(&case.rig.repo, &hides).await;
    git(&case.rig.repo, &["add", "-A"]).await;
    git(&case.rig.repo, &["commit", "-m", "sub"]).await;
    let (id, _) = case.rig.finished(json!({}), "").await;
    case.folder = folder_of(&case.rig, &id).await;
    case.id = id;
    case
}

/// Git's own status is silent about each of these, and Discard deletes them.
#[tokio::test]
async fn work_in_a_submodule_is_work() {
    let case = beside_a_submodule().await;
    let has_work = async || case.rig.manager.has_work(&case.id).await.unwrap();
    assert!(!has_work().await, "it is as it began");
    case.write("sub/mine.txt", "mine\n");
    assert_eq!(git(&case.folder.path, &["status", "--porcelain"]).await, "");
    assert!(has_work().await, "nobody checked it out");
    case.delete("sub/mine.txt");

    let init = [&LOCAL[..], &["update", "--init"]].concat();
    git(&case.folder.path, &init).await;
    assert!(!has_work().await, "it is checked out");
    for (file, text) in [("sub/s.txt", "edit\n"), ("sub/new.txt", "new\n")] {
        let before = case.read(file);
        case.write(file, text);
        assert_eq!(git(&case.folder.path, &["status", "--porcelain"]).await, "");
        assert!(has_work().await, "{file}");
        let refused = why(case.keep().await);
        assert!(refused.starts_with("1 file isn't committed"), "{refused}");
        match before {
            Some(before) => case.write(file, &before),
            None => case.delete(file),
        }
    }
    assert!(!has_work().await);
}

/// What the user staged since stands on another commit, which only this branch has.
#[tokio::test]
async fn an_index_like_the_last_turns_takes_no_later_commit_away() {
    let case = Case::new().await;
    let last = tip(&case.rig, &case.folder).await;
    case.write("b.txt", "later\n");
    git(&case.folder.path, &["commit", "-a", "-m", "later"]).await;
    let later = tip(&case.rig, &case.folder).await;
    git(&case.folder.path, &["read-tree", &last]).await;
    let Workspace {
        path, branch, base, ..
    } = &case.folder;
    // As if a squash had stopped just before its end, and the user went on from there.
    for (name, to) in [("joining", &last), ("joining-from", base)] {
        let hidden = format!("refs/gitdesktop/checkpoints/{}/{name}", case.id);
        git(path, &["update-ref", &hidden, to]).await;
    }
    let state = case.rig.host.state();
    crate::git::worktree::undo_cut_off_squash(state, path, branch, &case.id, &last, "keep it")
        .await
        .unwrap();
    assert_eq!(tip(&case.rig, &case.folder).await, later);
}

/// The user's own checkout can leave files out, and says so to every git that is given its folder.
#[tokio::test]
async fn an_edit_in_a_file_that_a_sparse_checkout_leaves_out_is_seen() {
    let case = Case::new().await;
    case.let_go().await;
    let sparse = ["sparse-checkout", "set", "--no-cone", "/a.txt"];
    git(&case.rig.repo, &sparse).await;
    assert!(!Path::new(&case.rig.repo).join("d/x.txt").exists());
    case.write("d/x.txt", "mine\n");
    case.is_refused(&["d/x.txt"]).await;
    assert_eq!(case.read("d/x.txt").as_deref(), Some("mine\n"));
}

const LOCAL: [&str; 3] = ["-c", "protocol.file.allow=always", "submodule"];

/// A repository with one file, `s.txt`, to be a submodule of another one.
async fn new_module(rig: &Rig) -> String {
    let module = rig.root.path().join("module");
    let module = module.to_string_lossy().into_owned();
    std::fs::create_dir(&module).unwrap();
    git(&module, &["init", "-b", "main"]).await;
    std::fs::write(Path::new(&module).join("s.txt"), "s\n").unwrap();
    git(&module, &["add", "-A"]).await;
    let named = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
    git(&module, &[&named[..], &["commit", "-m", "s"]].concat()).await;
    module
}

async fn with_submodule() -> Case {
    let case = Case::new().await;
    let module = new_module(&case.rig).await;
    let add = [&LOCAL[..], &["add", &module, "sub"]].concat();
    git(&case.folder.path, &add).await;
    git(&case.folder.path, &["commit", "-m", "sub"]).await;
    assert!(case.at("sub/s.txt").exists());
    case
}

// ------------------------------------------------------------- a held file

/// The order a user does it in: Keep fails over the open file, they save and close it, and
/// choose Keep again as told.
#[cfg(windows)]
#[tokio::test]
async fn what_was_saved_in_the_file_that_stopped_a_keep_stays() {
    // One git deletes nothing before, and one it deletes others before.
    for held in [".claude/s.json", "m.txt"] {
        let rig = Rig::new().await.watched().await;
        let (id, script) = rig.finished(json!({}), "b.txt").await;
        let folder = folder_of(&rig, &id).await;
        let case = Case { rig, id, folder };
        case.rig.send(&case.id, "More").await.unwrap();
        script.called("startTurn", 2).await;
        std::fs::create_dir(case.at(".claude")).unwrap();
        for file in [".claude/s.json", "m.txt"] {
            case.write(file, "{}\n");
        }
        script.emit(done()).await;
        case.rig
            .page
            .row(&case.id, "its end", |row| row.phase == Phase::Idle)
            .await;
        let program = held_open(&case.at(held));
        let refused = why(case.keep().await);
        assert!(
            refused.contains("Close any program using that folder"),
            "{refused}"
        );
        case.write(held, "{ \"mine\": true }\n");
        drop(program);
        case.is_refused(&[held]).await;
        assert_eq!(case.read(held).as_deref(), Some("{ \"mine\": true }\n"));
        case.does_as_told(&[held]).await;
    }
}

/// `name` in the folder as Windows takes it word for word.
#[cfg(windows)]
fn odd(case: &Case, name: &str) -> PathBuf {
    let folder = std::fs::canonicalize(&case.folder.path).unwrap();
    assert!(folder.to_string_lossy().starts_with(r"\\?"), "{folder:?}");
    folder.join(name)
}

/// Lets the session work once more: `write` runs in the turn.
async fn works(case: &Case, write: impl FnOnce()) {
    let script = asked(&case.rig, &case.id, "Go on").await;
    write();
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle;
    case.rig.page.row(&case.id, "its end", idle).await;
}

/// Git only warns about `folder`, where `mine` is, so nobody knows what a Keep would delete.
async fn git_cant_look_into(case: &Case, folder: &str, mine: &Path) {
    let way_out = match cfg!(windows) {
        true => "Rename or move it",
        false => "Give yourself access to it",
    };
    let words = format!(
        "Git can't look into {folder}, so GitDesktop can't tell whether it holds files of yours. {way_out}, then try again."
    );
    let path = Path::new(&case.folder.path);
    assert_eq!(git(&case.folder.path, &["status", "--porcelain"]).await, "");
    assert!(case.rig.manager.has_work(&case.id).await.unwrap());
    assert_eq!(why(case.keep().await), words);
    assert!(mine.symlink_metadata().is_ok() && path.join("a.txt").exists());
    assert!(!case.is_marked());
    works(case, || case.write("c.txt", "c\n")).await;
    let saved = case.rig.logged(&case.id).turns.pop().unwrap().checkpoint;
    assert!(matches!(saved, Some(Checkpoint::Commit { .. })));
}

/// Its files would go with the folder.
#[cfg(windows)]
#[tokio::test]
async fn a_folder_that_ends_in_a_dot_stops_keep() {
    let case = Case::new().await;
    let shut = odd(&case, "d").join("dir.");
    std::fs::create_dir(&shut).unwrap();
    let mine = shut.join("mine.txt");
    std::fs::write(&mine, "mine\n").unwrap();
    git_cant_look_into(&case, "d/dir.", &mine).await;

    // The same once git let go of the folder, or removed a part of it.
    for lets_go in [false, true] {
        match lets_go {
            true => case.let_go().await,
            false => {
                marked(&case.rig, &case.id, RemovingBy::Keep).await;
                case.delete("a.txt");
            }
        }
        for refused in [why(case.keep().await), why(case.resume().await)] {
            assert!(
                refused.starts_with("Git can't look into d/dir., so"),
                "{refused}"
            );
        }
        assert_eq!(std::fs::read_to_string(&mine).unwrap(), "mine\n");
        assert!(case.at("b.txt").exists());
    }
    // As told.
    std::fs::rename(&shut, case.at("d/dir")).unwrap();
    case.is_refused(&["d/dir/mine.txt"]).await;
    std::fs::rename(case.at("d/dir"), &shut).unwrap();
    // The user was asked, since that has work in it.
    assert!(case.rig.manager.has_work(&case.id).await.unwrap());
    case.rig
        .manager
        .discard(&case.id, None, None)
        .await
        .unwrap();
    assert!(!Path::new(&case.folder.path).exists());
}

/// Windows leads git to the other folder then, so it doesn't even warn before its own removal.
#[cfg(windows)]
#[tokio::test]
async fn a_folder_that_reads_as_another_one_keeps_its_files() {
    let case = Case::new().await;
    std::fs::create_dir(case.at("dir")).unwrap();
    let shut = odd(&case, "dir.");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("mine.txt"), "mine\n").unwrap();
    let refused = why(case.keep().await);
    assert!(
        refused.starts_with("Git can't look into dir., so"),
        "{refused}"
    );
    let mine = std::fs::read_to_string(shut.join("mine.txt"));
    assert_eq!(mine.unwrap(), "mine\n");
    std::fs::rename(&shut, case.rig.root.path().join("away")).unwrap();
    case.keep().await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());
}

#[cfg(unix)]
#[tokio::test]
async fn a_folder_nobody_may_read_stops_keep() {
    use std::os::unix::fs::PermissionsExt;
    let case = Case::new().await;
    let shut = case.at("d/shut");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("mine.txt"), "mine\n").unwrap();
    let may = |mode| std::fs::set_permissions(&shut, PermissionsExt::from_mode(mode)).unwrap();
    may(0o000);
    if reads_all(&shut) {
        return;
    }
    git_cant_look_into(&case, "d/shut", &shut).await;
    case.let_go().await;
    for refused in [why(case.keep().await), why(case.resume().await)] {
        assert!(
            refused.starts_with("Git can't look into d/shut, so"),
            "{refused}"
        );
    }
    may(0o755);
    case.is_refused(&["d/shut/mine.txt"]).await;
    case.does_as_told(&["d/shut/mine.txt"]).await;
}

/// Git and GitDesktop delete the rest of the worktree and fail over it. No program is to blame.
#[cfg(unix)]
#[tokio::test]
async fn a_discard_says_which_folder_it_may_not_delete() {
    use std::os::unix::fs::PermissionsExt;
    let case = Case::new().await;
    let shut = case.at("d/shut");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("mine.txt"), "mine\n").unwrap();
    let may = |mode| std::fs::set_permissions(&shut, PermissionsExt::from_mode(mode)).unwrap();
    may(0o000);
    if reads_all(&shut) {
        return;
    }
    assert!(case.rig.manager.has_work(&case.id).await.unwrap());
    // The second one finds what the first left.
    for _ in 0..2 {
        let refused = why(case.rig.manager.discard(&case.id, None, None).await);
        assert_eq!(refused, "GitDesktop isn't allowed to delete what is in d/shut. Give yourself access to it, then try again.");
        assert!(shut.exists());
    }
    may(0o755);
    let discarded = case
        .rig
        .manager
        .discard(&case.id, None, None)
        .await
        .unwrap();
    assert_eq!(discarded, Some(BranchCleanup::Deleted.into()));
    assert!(!Path::new(&case.folder.path).exists());
    assert!(!case.rig.dir(&case.id).exists());
}

/// Package managers make hundreds of them, each below one that may be written to. The user's own
/// folders behind a link stay as they are.
#[cfg(unix)]
#[tokio::test]
async fn folders_that_may_only_be_read_go_in_one_press() {
    use std::os::unix::fs::PermissionsExt;
    for keeps in [true, false] {
        let case = Case::new().await;
        let elsewhere = case.rig.root.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("mine.txt"), "mine\n").unwrap();
        let shut = |folder: &Path| {
            std::fs::set_permissions(folder, PermissionsExt::from_mode(0o555)).unwrap()
        };
        // Two that git ignores, one in the other, and a committed one.
        for folder in ["x.log/a@v1/in", "x.log/b@v1"] {
            std::fs::create_dir_all(case.at(folder)).unwrap();
            case.write(&format!("{folder}/f"), "x");
        }
        // In one of those, or it would be gone before they are opened.
        std::os::unix::fs::symlink(&elsewhere, case.at("x.log/b@v1/link")).unwrap();
        let folders = ["x.log/a@v1/in", "x.log/a@v1", "x.log/b@v1", "d"];
        folders.iter().for_each(|folder| shut(&case.at(folder)));
        shut(&elsewhere);
        if std::fs::write(case.at("d/probe"), "").is_ok() {
            println!("skipped: this user may write everywhere");
            return;
        }
        match keeps {
            true => case.keep().await.unwrap(),
            false => {
                _ = case
                    .rig
                    .manager
                    .discard(&case.id, None, None)
                    .await
                    .unwrap()
            }
        }
        assert!(!Path::new(&case.folder.path).exists());
        let there = std::fs::metadata(&elsewhere).unwrap().permissions();
        assert_eq!(there.mode() & 0o777, 0o555);
        assert!(elsewhere.join("mine.txt").exists());
        std::fs::set_permissions(&elsewhere, PermissionsExt::from_mode(0o755)).unwrap();
    }
}

/// With its repository gone the folder is only a folder.
#[cfg(unix)]
#[tokio::test]
async fn the_same_without_a_repository() {
    use std::os::unix::fs::PermissionsExt;
    let case = Case::new().await;
    for folder in ["d", "x.log"] {
        std::fs::create_dir_all(case.at(folder)).unwrap();
        case.write(&format!("{folder}/f"), "x");
        let may = PermissionsExt::from_mode(0o555);
        std::fs::set_permissions(case.at(folder), may).unwrap();
    }
    std::fs::rename(&case.rig.repo, case.rig.root.path().join("moved")).unwrap();
    case.rig
        .manager
        .discard(&case.id, None, None)
        .await
        .unwrap();
    assert!(!Path::new(&case.folder.path).exists());
}

/// A folder git can't open, with a file in it, in `folder` of the session's.
fn shut_in(case: &Case, folder: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let shut = odd(case, folder).join("dir.");
    #[cfg(unix)]
    let shut = case.at(folder).join("dir.");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("mine.txt"), "mine\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o000)).unwrap();
        if reads_all(&shut) {
            return None;
        }
    }
    Some(shut)
}

/// So that the test's own folder can be deleted.
fn open_again(shut: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(shut, PermissionsExt::from_mode(0o755)).unwrap();
    }
    std::fs::remove_dir_all(shut).unwrap();
}

/// Git warns once, and any status that writes the index makes the next one silent.
#[tokio::test]
async fn a_folder_gits_cache_is_silent_about_is_seen() {
    let mut case = Case::new().await;
    let (id, _) = case.rig.finished(json!({}), "").await;
    case.folder = folder_of(&case.rig, &id).await;
    case.id = id;
    assert!(!case.rig.manager.has_work(&case.id).await.unwrap());
    for (name, value) in [
        ("core.untrackedCache", "true"),
        ("status.showUntrackedFiles", "all"),
    ] {
        git(&case.rig.repo, &["config", name, value]).await;
    }
    let Some(shut) = shut_in(&case, "d") else {
        return;
    };
    // As an agent's or an editor's git does it.
    let status = async || {
        let args = ["status", "--porcelain"];
        let (path, limit) = (Some(case.folder.path.as_str()), TEST_GIT_HANG_GUARD);
        let locks = [("GIT_OPTIONAL_LOCKS", "1")];
        let run = crate::git::runner::run_git_raw_env(path, &args, &locks, limit).await;
        run.unwrap().stderr
    };
    for takes in ["", "a.txt"] {
        if !takes.is_empty() {
            marked(&case.rig, &case.id, RemovingBy::Keep).await;
            case.delete(takes);
        }
        // Git trusts no folder that changed in the second it wrote its index.
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        status().await;
        assert_eq!(status().await, "", "the cache isn't silent");
        if takes.is_empty() {
            assert!(case.rig.manager.has_work(&case.id).await.unwrap());
        }
        let refused = why(case.keep().await);
        assert!(
            refused.starts_with("Git can't look into d/dir., so"),
            "{refused}"
        );
        assert!(shut.symlink_metadata().is_ok());
    }
    open_again(&shut);
}

/// The option for new files doesn't reach into one.
#[tokio::test]
async fn a_new_file_in_a_submodule_is_seen_whatever_the_settings_hide() {
    let case = with_submodule().await;
    let hide = ["config", "status.showUntrackedFiles", "no"];
    git(&case.at("sub").to_string_lossy(), &hide).await;
    case.write("sub/mine.txt", "mine\n");
    let refused = why(case.keep().await);
    assert!(refused.starts_with("1 file isn't committed"), "{refused}");
    assert_eq!(case.read("sub/mine.txt").as_deref(), Some("mine\n"));
    // The same in what a removal left.
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    case.delete("a.txt");
    let refused = why(case.keep().await);
    assert!(refused.starts_with("1 file isn't committed"), "{refused}");
    assert!(case.at("sub/mine.txt").exists());
}

/// Git names it from the top of the submodule, where the user would look for it in vain.
#[tokio::test]
async fn a_folder_in_a_submodule_is_said_to_be_in_one() {
    let case = with_submodule().await;
    std::fs::create_dir(case.at("sub/in")).unwrap();
    let Some(shut) = shut_in(&case, "sub/in") else {
        return;
    };
    let refused = why(case.keep().await);
    let words = "Git can't look into in/dir., which lies in a submodule, so GitDesktop can't tell";
    assert!(refused.starts_with(words), "{refused}");
    open_again(&shut);
}

/// What GitDesktop said in the turns about files git can't save.
#[cfg(windows)]
fn unsaved(case: &Case) -> Vec<String> {
    let turns = case.rig.logged(&case.id).turns;
    let items = turns.into_iter().flat_map(|turn| turn.items);
    let notes = items.filter_map(|item| match item {
        Item::Note { code, text, .. } if code == "unsavedNames" => Some(text),
        _ => None,
    });
    notes.collect()
}

/// The names of the last turn's saved files.
#[cfg(windows)]
async fn saved(case: &Case) -> String {
    let turn = case.rig.logged(&case.id).turns.pop().unwrap();
    let (from, to) = match turn.checkpoint {
        Some(Checkpoint::Commit { hash, parent, .. }) => (parent.unwrap(), hash),
        Some(Checkpoint::Snapshot { hash, parent, .. }) => (parent.unwrap(), hash),
        other => panic!("{other:?}"),
    };
    git(&case.rig.repo, &["diff", "--name-only", &from, &to]).await
}

/// One such file makes git take none of the others in, for this turn and every later one.
#[cfg(windows)]
#[tokio::test]
async fn a_file_called_nul_costs_no_turn_and_no_keep() {
    let case = Case::new().await;
    works(&case, || {
        case.write("a.txt", "one\ntwo\n");
        case.write("c.txt", "c\n");
        for name in ["nul", "d/NUL"] {
            let (folder, name) = name.rsplit_once('/').unwrap_or((".", name));
            let folder = std::fs::canonicalize(case.at(folder)).unwrap();
            std::fs::write(folder.join(name), "noise").unwrap();
        }
    })
    .await;
    assert_eq!(saved(&case).await, "a.txt\nc.txt");
    assert_eq!(unsaved(&case), [""; 0]);
    let before = tip(&case.rig, &case.folder).await;
    case.rig.manager.keep(&case.id, false, None).await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());
    assert_eq!(tip(&case.rig, &case.folder).await, before);

    // Nor does it keep a rest from going.
    for lets_go in [false, true] {
        case.resume().await.unwrap();
        assert_eq!(case.read("c.txt").as_deref(), Some("c\n"));
        match lets_go {
            true => case.let_go().await,
            false => {
                marked(&case.rig, &case.id, RemovingBy::Keep).await;
                case.delete("a.txt");
            }
        }
        std::fs::write(odd(&case, "nul"), "noise").unwrap();
        case.keep().await.unwrap();
        assert!(!Path::new(&case.folder.path).exists());
    }
    case.resume().await.unwrap();
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    case.delete("a.txt");
    std::fs::write(odd(&case, "nul"), "noise").unwrap();
    case.resume().await.unwrap();
    assert!(case.at("a.txt").exists() && odd(&case, "nul").symlink_metadata().is_err());
    // It isn't work either.
    let (id, _) = case.rig.finished(json!({}), "").await;
    let folder = folder_of(&case.rig, &id).await.path;
    let folder = std::fs::canonicalize(folder).unwrap();
    std::fs::write(folder.join("nul"), "noise").unwrap();
    assert!(!case.rig.manager.has_work(&id).await.unwrap());
}

#[cfg(windows)]
#[tokio::test]
async fn a_file_that_git_cant_save_is_named_once_and_stops_keep() {
    let case = Case::new().await;
    works(&case, || {
        case.write("c.txt", "c\n");
        for name in ["aux.txt", "nul"] {
            std::fs::write(odd(&case, name), "mine\n").unwrap();
        }
    })
    .await;
    const SAID: &str = "Windows keeps the name aux.txt for itself, so git can't save this file. The rest of the turn is saved.";
    assert_eq!(saved(&case).await, "c.txt");
    assert_eq!(unsaved(&case), [SAID]);
    works(&case, || case.write("e.txt", "e\n")).await;
    assert_eq!(saved(&case).await, "e.txt");
    // Also after a turn that changed nothing else.
    works(&case, || {}).await;
    assert_eq!(unsaved(&case), [SAID]);

    let words = "Windows keeps the name aux.txt for itself, so git can't save this file, and keeping the session would delete it. Rename or move it, for example in Git Bash, then try again.";
    case.write("loose.txt", "x\n");
    for squash in [false, true] {
        let kept = case.rig.manager.keep(&case.id, squash, None).await;
        assert_eq!(why(kept), words);
    }
    case.delete("loose.txt");
    let mine = odd(&case, "aux.txt");
    assert_eq!(std::fs::read_to_string(&mine).unwrap(), "mine\n");
    assert!(odd(&case, "nul").symlink_metadata().is_ok());
    assert!(case.rig.manager.has_work(&case.id).await.unwrap());
    // As told, with nothing lost.
    std::fs::rename(&mine, case.at("mine.txt")).unwrap();
    works(&case, || {}).await;
    assert_eq!(saved(&case).await, "mine.txt");
    // Another one of that name is said again.
    works(&case, || std::fs::write(&mine, "new\n").unwrap()).await;
    assert_eq!(unsaved(&case), [SAID, SAID]);
    std::fs::remove_file(&mine).unwrap();
    case.keep().await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());

    // In a folder git let go of it is named like any other file.
    case.resume().await.unwrap();
    case.let_go().await;
    std::fs::write(&mine, "mine\n").unwrap();
    case.is_refused(&["aux.txt"]).await;
    std::fs::remove_file(&mine).unwrap();
    case.keep().await.unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn the_users_checkout_is_saved_without_the_files_git_cant_take() {
    let rig = Rig::new().await.watched().await;
    let odd = |name: &str| std::fs::canonicalize(&rig.repo).unwrap().join(name);
    std::fs::write(odd("nul"), "noise").unwrap();
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (id, script) = rig.started(checkout).await;
    for (name, text) in [("a.txt", "two\n"), ("c.txt", "c\n"), ("aux.txt", "mine\n")] {
        std::fs::write(odd(name), text).unwrap();
    }
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle;
    rig.page.row(&id, "its end", idle).await;
    let folder = folder_of(&rig, &id).await;
    let case = Case { rig, id, folder };
    assert_eq!(saved(&case).await, "a.txt\nc.txt");
    let said = "Windows keeps the name aux.txt for itself, so git can't save this file. The rest of the turn is saved.";
    assert_eq!(unsaved(&case), [said]);
    let changes = |row: &SessionSummary| row.changes.is_some();
    case.rig.page.row(&case.id, "its changes", changes).await;
    works(&case, || case.write("e.txt", "e\n")).await;
    assert_eq!(saved(&case).await, "e.txt");
    assert_eq!(unsaved(&case), [said]);
    assert!(case.at("a.txt").exists() && case.at("c.txt").exists());
}

/// Shell tools on Windows leave files with names it keeps for itself. Git can't delete them.
#[cfg(windows)]
#[tokio::test]
async fn a_name_windows_keeps_for_itself_stops_no_keep() {
    let names = ["nul", "con.txt", "dot."];
    let case = Case::new().await;
    let exclude = Path::new(&case.rig.repo).join(".git/info/exclude");
    std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
    std::fs::write(exclude, names.join("\n")).unwrap();
    for name in names {
        std::fs::write(odd(&case, name), "x").unwrap();
    }
    let before = tip(&case.rig, &case.folder).await;
    case.rig.manager.keep(&case.id, false, None).await.unwrap();
    let folder = &case.folder.path;
    assert!(!Path::new(folder).exists());
    assert!(case.rig.logged(&case.id).record.kept);
    assert_eq!(tip(&case.rig, &case.folder).await, before);
    case.resume().await.unwrap();
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));

    // What git couldn't delete is left to a caller that looks at it itself.
    let nul = odd(&case, "nul");
    std::fs::write(&nul, "x").unwrap();
    let (state, repo) = (case.rig.host.state(), &case.rig.repo);
    let look = crate::git::worktree::Answered {
        last_look: Box::pin(async { Ok(()) }),
        leaves_rest: true,
    };
    let remove = crate::git::worktree::remove_worktree_after;
    let removed = remove(state, repo, folder, None, true, None, Some(look)).await;
    assert!(removed.is_err());
    assert!(nul.symlink_metadata().is_ok());
}

/// Git writes a path of any length, and so must what moves the file.
#[cfg(windows)]
#[tokio::test]
async fn a_long_path_is_put_back_too() {
    let case = Case::new().await;
    let (folder, file) = ("n".repeat(120), format!("{}.txt", "m".repeat(140)));
    let folder = odd(&case, &folder);
    std::fs::create_dir(&folder).unwrap();
    let long = folder.join(file);
    std::fs::write(&long, "long\n").unwrap();
    git(&case.folder.path, &["add", "-A"]).await;
    git(&case.folder.path, &["commit", "-m", "long"]).await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    std::fs::remove_file(&long).unwrap();
    std::fs::remove_dir(&folder).unwrap();
    case.write("mine.txt", "mine\n");
    let refused = why(case.keep().await);
    assert!(refused.starts_with("1 file isn't committed"), "{refused}");
    assert!(long.symlink_metadata().is_ok());
}

// ------------------------------------------------------------- a link that is broken

/// An older version's removal that stopped, or an imported session, has no mark.
#[tokio::test]
async fn a_folder_git_let_go_of_is_a_rest_without_a_mark_too() {
    for act in [Act::Keep, Act::Resume] {
        let case = Case::new().await;
        case.unlist();
        case.delete("a.txt");
        case.write("mine.txt", "mine\n");
        for refused in [why(case.keep().await), why(case.resume().await)] {
            assert!(refused.ends_with("then try again.\nmine.txt"), "{refused}");
        }
        assert!(!case.is_marked());
        case.delete("mine.txt");
        match act {
            Act::Keep => {
                case.keep().await.unwrap();
                assert!(!Path::new(&case.folder.path).exists());
                assert!(case.rig.logged(&case.id).record.kept);
            }
            Act::Resume => {
                case.resume().await.unwrap();
                assert_eq!(case.read("a.txt").as_deref(), Some("one\n"));
                assert_eq!(git(&case.folder.path, &["status", "--porcelain"]).await, "");
            }
        }
        assert!(!case.is_marked());
    }
    // With no `.git` either nothing says that it is the session's.
    let case = Case::new().await;
    case.unlist();
    case.delete(".git");
    for refused in [why(case.keep().await), why(case.resume().await)] {
        assert!(refused.contains("isn't this session's folder"), "{refused}");
    }
    assert!(case.at("b.txt").exists() && !case.is_marked());
    // While git has it on its list the link comes back, and the folder is one like any other.
    let case = Case::new().await;
    case.delete(".git");
    case.write("mine.txt", "mine\n");
    case.resume().await.unwrap();
    assert!(!case.is_adrift());
    assert_eq!(case.read("mine.txt").as_deref(), Some("mine\n"));
}

// ------------------------------------------------------------- ignored files nobody was told of

/// What a resume says over the ignored files it `named`, and `more` that it only counted.
fn over_ignored(case: &Case, named: &[&str], more: usize) -> String {
    let path = &case.folder.path;
    let mut words = format!("What is left of this session's folder ({path}) holds files that Git ignores. They aren't on its branch, and resuming it would delete them. Move them somewhere else, then try again.");
    for name in named {
        words += &format!("\n{name}");
    }
    if more > 0 {
        words += &format!("\nand {more} more");
    }
    words
}

const TRACKED: [&str; 4] = [".gitignore", "a.txt", "b.txt", "d/x.txt"];

/// Two resumes in a row refuse with `words`, take nothing of `there` and change no mark.
async fn refuses_to_resume(case: &Case, words: &str, there: &[&str]) {
    let mark = || {
        let record = case.rig.logged(&case.id).record;
        (record.removing_since, record.removing_by)
    };
    let before = mark();
    for press in ["first", "second"] {
        let resumed = case.resume().await;
        for name in there {
            assert!(case.at(name).exists(), "the {press} one deleted {name}");
        }
        assert_eq!(why(resumed), words, "the {press} one");
        assert_eq!(mark(), before, "the {press} one left a mark");
    }
}

/// The session's folder is one like any other.
async fn is_as_built(case: &Case) {
    assert!(!case.is_adrift() && !case.is_marked());
    for name in TRACKED {
        assert!(case.at(name).exists(), "{name} is missing");
    }
    assert_eq!(git(&case.folder.path, &["status", "--porcelain"]).await, "");
}

#[tokio::test]
async fn a_resume_deletes_no_ignored_file_that_nobody_was_told_of() {
    let case = Case::new().await;
    case.write("my notes.log", "mine\n");
    case.write("d/draft.log", "mine\n");
    case.unlist();
    let ignored = ["d/draft.log", "my notes.log"];
    let there = [&TRACKED[..], &ignored].concat();
    let words = over_ignored(&case, &ignored, 0);
    refuses_to_resume(&case, &words, &there).await;
    // As told.
    for name in ignored {
        let to = case.rig.root.path().join(name.replace('/', "-"));
        std::fs::rename(case.at(name), to).unwrap();
    }
    case.resume().await.unwrap();
    is_as_built(&case).await;
}

/// It asks nothing itself, so it names the file, whatever the user answered before the Keep.
#[tokio::test]
async fn a_refused_keep_lets_no_later_resume_delete() {
    let case = Case::new().await;
    case.write("x.log", "mine\n");
    case.unlist();
    let kept = case.rig.manager.keep(&case.id, true, told_of_none()).await;
    let words = "This session's folder isn't linked to its repository any more. Choose \"Repair links\" in the Worktrees dialog, then try again.";
    assert_eq!(why(kept), words);
    assert!(case.at("x.log").exists() && case.at("b.txt").exists());
    let words = over_ignored(&case, &["x.log"], 0);
    refuses_to_resume(&case, &words, &["x.log", "a.txt", "b.txt"]).await;
}

/// Git still has it on its list, so what is missing can come back.
#[tokio::test]
async fn a_resume_makes_a_folder_whole_that_holds_ignored_files() {
    for missing in ["a.txt", ".gitignore"] {
        let case = Case::new().await;
        case.write("my notes.log", "mine\n");
        case.write("d/draft.log", "mine\n");
        case.delete(".git");
        case.delete(missing);
        case.resume().await.unwrap();
        for name in ["my notes.log", "d/draft.log"] {
            let text = case.read(name);
            assert_eq!(text.as_deref(), Some("mine\n"), "{name} without {missing}");
        }
        is_as_built(&case).await;
        let sent = case.rig.send(&case.id, "Go on").await.unwrap();
        assert_eq!(sent, Sent::Started);
    }
}

/// `rules` for git in every worktree, which no branch holds.
fn ignores_too(case: &Case, rules: &str) {
    let exclude = Path::new(&case.rig.repo).join(".git/info/exclude");
    std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
    std::fs::write(exclude, rules).unwrap();
}

/// Programs make these again. The same once the `.gitignore` that names them is gone too.
#[tokio::test]
async fn a_resume_deletes_what_is_made_again() {
    for lacks_rules in [false, true] {
        let case = Case::new().await;
        std::fs::write(case.at(".gitignore"), "*.log\nnode_modules/\nbuild/\n").unwrap();
        git(&case.folder.path, &["commit", "-a", "-m", "rules"]).await;
        for folder in ["node_modules", "build"] {
            std::fs::create_dir(case.at(folder)).unwrap();
            case.write(&format!("{folder}/made.txt"), "x\n");
        }
        case.unlist();
        if lacks_rules {
            case.delete(".gitignore");
        }
        case.write("x.log", "mine\n");
        let words = over_ignored(&case, &["x.log"], 0);
        refuses_to_resume(&case, &words, &["x.log", "build/made.txt"]).await;
        case.delete("x.log");
        case.resume().await.unwrap();
        assert!(!case.at("node_modules").exists() && !case.at("build").exists());
        is_as_built(&case).await;
    }
}

#[tokio::test]
async fn a_resume_names_twenty_ignored_files_and_counts_the_others() {
    let case = Case::new().await;
    let files: Vec<String> = (10..33).map(|number| format!("{number}.log")).collect();
    let files: Vec<&str> = files.iter().map(String::as_str).collect();
    for file in &files {
        case.write(file, "mine\n");
    }
    case.unlist();
    let words = over_ignored(&case, &files[..20], 3);
    refuses_to_resume(&case, &words, &files).await;
}

/// Also where nobody could miss what git ignores there: no removal had begun.
#[tokio::test]
async fn a_resume_makes_a_folder_whole_that_only_holds_what_is_made_again() {
    let case = Case::new().await;
    ignores_too(&case, "node_modules/\n");
    std::fs::create_dir(case.at("node_modules")).unwrap();
    case.write("node_modules/made.txt", "x\n");
    case.delete(".git");
    case.delete("a.txt");
    case.resume().await.unwrap();
    assert_eq!(case.read("node_modules/made.txt").as_deref(), Some("x\n"));
    is_as_built(&case).await;
}

/// A look at it couldn't end, and none is needed.
#[tokio::test]
async fn a_resume_makes_a_folder_whole_with_an_ignored_folder_nobody_may_read() {
    let case = Case::new().await;
    ignores_too(&case, "dir*\n");
    let Some(shut) = shut_in(&case, "d") else {
        return;
    };
    case.delete(".git");
    case.delete("a.txt");
    case.resume().await.unwrap();
    assert!(shut.symlink_metadata().is_ok());
    is_as_built(&case).await;
    open_again(&shut);
}

/// Also where the one that stopped took the `.gitignore` that names it.
#[tokio::test]
async fn a_resume_deletes_no_ignored_file_that_came_after_one_stopped() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Resume).await;
    case.write("x.log", "mine\n");
    case.unlist();
    case.delete(".gitignore");
    let words = over_ignored(&case, &["x.log"], 0);
    refuses_to_resume(&case, &words, &["x.log", "a.txt", "b.txt"]).await;
    assert!(case.is_marked());
    case.delete("x.log");
    case.resume().await.unwrap();
    is_as_built(&case).await;
}

/// The same by the way a user comes to it.
#[cfg(windows)]
#[tokio::test]
async fn a_resume_that_a_held_file_stopped_deletes_no_later_ignored_file() {
    let case = Case::new().await;
    case.unlist();
    let program = held_open(&case.at("b.txt"));
    let refused = why(case.resume().await);
    assert!(refused.contains("couldn't be deleted"), "{refused}");
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
    drop(program);
    case.write("x.log", "mine\n");
    let words = over_ignored(&case, &["x.log"], 0);
    refuses_to_resume(&case, &words, &["x.log", "b.txt"]).await;
    case.delete("x.log");
    case.resume().await.unwrap();
    is_as_built(&case).await;
}

/// Under the mark of the Keep or Discard that stopped.
#[cfg(windows)]
#[tokio::test]
async fn a_resume_after_a_held_file_stopped_a_keep_or_discard_deletes_no_later_ignored_file() {
    for by in [RemovingBy::Keep, RemovingBy::Discard] {
        let case = Case::new().await;
        let program = held_open(&case.at("b.txt"));
        let stopped = match by {
            RemovingBy::Keep => case.keep().await,
            _ => {
                let discarded = case.rig.manager.discard(&case.id, None, None).await;
                discarded.map(|_| ())
            }
        };
        assert!(stopped.is_err(), "{by:?}");
        assert_eq!(case.mark(), Some(by));
        assert!(!case.at("a.txt").exists(), "{by:?} took nothing");
        drop(program);
        case.write("x.log", "mine\n");
        let words = over_ignored(&case, &["x.log"], 0);
        refuses_to_resume(&case, &words, &["x.log", "b.txt"]).await;
        assert_eq!(case.read("x.log").as_deref(), Some("mine\n"), "{by:?}");
        case.delete("x.log");
        case.resume().await.unwrap();
        is_as_built(&case).await;
    }
}

/// Nobody could miss what is there, so all of it goes, and no file is put back into it.
#[tokio::test]
async fn a_resume_after_a_keep_or_discard_began_builds_the_folder_again() {
    for by in [RemovingBy::Keep, RemovingBy::Discard] {
        for lets_go in [false, true] {
            let case = Case::new().await;
            ignores_too(&case, "node_modules/\n");
            marked(&case.rig, &case.id, by).await;
            std::fs::create_dir(case.at("node_modules")).unwrap();
            case.write("node_modules/made.txt", "x\n");
            case.delete("a.txt");
            if lets_go {
                case.unlist();
            }
            case.resume().await.unwrap();
            let is_there = case.at("node_modules").exists();
            assert!(!is_there, "{by:?}, let go: {lets_go}");
            is_as_built(&case).await;
        }
    }
}

/// As with a full disk: git can't write `b.txt` until the file this answers is gone.
async fn b_cant_be_written(case: &Case) -> PathBuf {
    git(&case.rig.repo, &["config", "filter.no.smudge", "exit 1"]).await;
    git(&case.rig.repo, &["config", "filter.no.required", "true"]).await;
    let rules = Path::new(&case.rig.repo).join(".git/info/attributes");
    std::fs::create_dir_all(rules.parent().unwrap()).unwrap();
    std::fs::write(&rules, "b.txt filter=no\n").unwrap();
    rules
}

/// A resume can't put `b.txt` back. It names what it would delete, and until another one is done
/// no message starts a turn, which would commit the file as deleted. `by` = the mark then, and
/// `unsent` = what a message is refused with under it.
async fn stays_half_gone(case: &Case, ignored: &[&str], by: RemovingBy, unsent: &str) {
    for press in ["first", "second"] {
        let refused = why(case.resume().await);
        let failed = "\nGitDesktop couldn't put the missing files back: ";
        let (said, reason) = refused.split_once(failed).expect(&refused);
        assert_eq!(said, over_ignored(case, ignored, 0), "the {press} one");
        assert!(!reason.is_empty());
        for name in [ignored, &["a.txt", "d/x.txt"]].concat() {
            assert!(case.at(name).exists(), "the {press} one deleted {name}");
        }
        let sent = case.rig.send(&case.id, "Go on").await;
        assert_eq!(why(sent), unsent, "after the {press} one");
        assert_eq!(case.mark(), Some(by), "the {press} one");
        assert_eq!(leftovers(case), 0);
    }
}

const PARTLY_THERE: &str =
    "This session's folder is only partly there. Choose Resume to restore it.";

/// Resumes, and goes on with a turn. No commit of the session deletes a file.
async fn is_whole_after_a_resume(case: &Case, ignored: &[&str]) {
    case.resume().await.unwrap();
    is_as_built(case).await;
    for name in ignored {
        assert_eq!(case.read(name).as_deref(), Some("mine\n"), "{name}");
    }
    works(case, || case.write("c.txt", "c\n")).await;
    let commits = format!("{}..{}", case.folder.base, case.folder.branch);
    let deletes = ["log", "--diff-filter=D", "--format=%h", &commits];
    assert_eq!(git(&case.rig.repo, &deletes).await, "");
}

#[tokio::test]
async fn a_resume_that_cant_make_the_folder_whole_deletes_no_ignored_file() {
    let case = Case::new().await;
    let cause = b_cant_be_written(&case).await;
    let ignored = ["d/draft.log", "my notes.log"];
    for name in ignored {
        case.write(name, "mine\n");
    }
    case.delete(".git");
    case.delete("b.txt");
    stays_half_gone(&case, &ignored, RemovingBy::HalfGone, PARTLY_THERE).await;
    std::fs::remove_file(cause).unwrap();
    is_whole_after_a_resume(&case, &ignored).await;
}

/// The same where a Keep or a Discard began. Its mark stays the one it left.
#[tokio::test]
async fn a_resume_that_cant_undo_a_keep_or_discard_deletes_no_ignored_file() {
    for (by, unsent) in [
        (
            RemovingBy::Keep,
            "Keep stopped half way. Choose Keep again to finish.",
        ),
        (
            RemovingBy::Discard,
            "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest.",
        ),
    ] {
        let case = Case::new().await;
        let cause = b_cant_be_written(&case).await;
        marked(&case.rig, &case.id, by).await;
        let since = case.rig.logged(&case.id).record.removing_since;
        case.write("x.log", "mine\n");
        case.delete("b.txt");
        stays_half_gone(&case, &["x.log"], by, unsent).await;
        assert_eq!(case.rig.logged(&case.id).record.removing_since, since);
        std::fs::remove_file(cause).unwrap();
        is_whole_after_a_resume(&case, &["x.log"]).await;
    }
}

#[tokio::test]
async fn a_refused_keep_that_cant_make_the_folder_whole_leaves_it_half_gone() {
    let case = Case::new().await;
    let cause = b_cant_be_written(&case).await;
    case.write("x.log", "mine\n");
    case.delete(".git");
    case.delete("b.txt");
    let kept = case.rig.manager.keep(&case.id, true, told_of_none()).await;
    assert_eq!(code(kept), AgentSessionRefusal::IgnoredLeft);
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
    let sent = case.rig.send(&case.id, "Go on").await;
    assert_eq!(why(sent), PARTLY_THERE);
    stays_half_gone(&case, &["x.log"], RemovingBy::HalfGone, PARTLY_THERE).await;
    std::fs::remove_file(cause).unwrap();
    is_whole_after_a_resume(&case, &["x.log"]).await;
}

/// A removal the user asked for had begun, so it is a Keep to finish.
#[cfg(windows)]
#[tokio::test]
async fn a_keep_that_stops_half_way_stays_a_keep() {
    let case = Case::new().await;
    b_cant_be_written(&case).await;
    case.delete(".git");
    case.delete("b.txt");
    let program = held_open(&case.at("a.txt"));
    let refused = why(case.keep().await);
    assert!(refused.contains("couldn't be deleted"), "{refused}");
    assert!(!case.is_adrift());
    let by = case.rig.logged(&case.id).record.removing_by;
    assert_eq!(by, Some(RemovingBy::Keep));
    drop(program);
    case.keep().await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());
}

/// A folder nobody may read. Its rights come back with the drop, or nobody could delete the test's
/// own folder.
struct Denied(PathBuf);

impl Denied {
    /// `None` = this user may read every folder.
    fn new(folder: PathBuf) -> Option<Self> {
        let denied = Self(folder);
        #[cfg(windows)]
        {
            let done = denied.rights(&["/deny", "*S-1-1-0:(RD)"]).unwrap();
            assert!(done.status.success(), "{done:?}");
            assert!(std::fs::read_dir(&denied.0).is_err());
        }
        #[cfg(unix)]
        {
            denied.rights(0o000).unwrap();
            if reads_all(&denied.0) {
                return None;
            }
        }
        Some(denied)
    }

    #[cfg(windows)]
    fn rights(&self, change: &[&str]) -> std::io::Result<std::process::Output> {
        let mut icacls = std::process::Command::new("icacls");
        icacls.arg(&self.0).args(change).output()
    }

    #[cfg(unix)]
    fn rights(&self, mode: u32) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&self.0, PermissionsExt::from_mode(mode))
    }
}

impl Drop for Denied {
    fn drop(&mut self) {
        #[cfg(windows)]
        let _ = self.rights(&["/remove:d", "*S-1-1-0"]);
        #[cfg(unix)]
        let _ = self.rights(0o755);
    }
}

/// None is needed once the files are back.
#[tokio::test]
async fn a_look_that_fails_keeps_no_later_resume_from_making_the_folder_whole() {
    let case = Case::new().await;
    ignores_too(&case, "shut/\n");
    let shut = case.at("d/shut");
    std::fs::create_dir(&shut).unwrap();
    std::fs::write(shut.join("mine.txt"), "mine\n").unwrap();
    let Some(denied) = Denied::new(shut) else {
        return;
    };
    let cause = b_cant_be_written(&case).await;
    case.delete(".git");
    case.delete("b.txt");
    let mut said = Vec::new();
    for press in ["first", "second"] {
        said.push(why(case.resume().await));
        assert_eq!(case.mark(), Some(RemovingBy::HalfGone), "the {press} one");
        let sent = case.rig.send(&case.id, "Go on").await;
        assert_eq!(why(sent), PARTLY_THERE, "after the {press} one");
        assert!(case.at("a.txt").exists() && denied.0.exists());
        assert!(!case.at("b.txt").exists());
    }
    // The look's own words, not a refusal over names.
    assert_eq!(said[0], said[1]);
    assert!(!said[0].contains("What is left"), "{}", said[0]);

    std::fs::remove_file(cause).unwrap();
    case.resume().await.unwrap();
    is_as_built(&case).await;
    drop(denied);
    assert_eq!(case.read("d/shut/mine.txt").as_deref(), Some("mine\n"));
}

/// The repository was moved, repaired there with git and moved back, so the folder's link leads
/// nowhere until the discard repairs it.
#[tokio::test]
async fn a_refused_discard_that_linked_a_folder_marks_it_half_gone() {
    let case = Case::new().await;
    let away = case.rig.root.path().join("elsewhere");
    std::fs::rename(&case.rig.repo, &away).unwrap();
    let repair = ["worktree", "repair", &case.folder.path];
    git(&away.to_string_lossy(), &repair).await;
    std::fs::rename(&away, &case.rig.repo).unwrap();
    assert!(case.is_adrift());
    case.write("x.log", "mine\n");
    case.delete("a.txt");
    let told = ToldGone {
        nothing: false,
        ignored: told_of_none(),
    };
    let discarded = case.rig.manager.discard(&case.id, None, Some(told)).await;
    assert_eq!(code(discarded), AgentSessionRefusal::ChangedSince);
    assert!(!case.is_adrift() && !case.at("a.txt").exists());
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
    let sent = case.rig.send(&case.id, "Go on").await;
    assert_eq!(why(sent), PARTLY_THERE);
    is_whole_after_a_resume(&case, &["x.log"]).await;
}

/// Whatever it refuses over.
#[tokio::test]
async fn a_refused_resume_over_an_edit_leaves_it_half_gone_too() {
    let case = Case::new().await;
    let cause = b_cant_be_written(&case).await;
    case.write("mine.txt", "mine\n");
    case.delete(".git");
    case.delete("b.txt");
    let refused = why(case.resume().await);
    assert!(refused.starts_with("1 file in what is left"), "{refused}");
    let sent = case.rig.send(&case.id, "Go on").await;
    assert_eq!(why(sent), PARTLY_THERE);
    std::fs::remove_file(cause).unwrap();
    case.resume().await.unwrap();
    assert_eq!(case.read("mine.txt").as_deref(), Some("mine\n"));
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
    assert!(!case.is_marked());
}

/// As the page says it when it found no ignored file.
fn told_of_none() -> Option<Told> {
    Some(Told {
        names: Vec::new(),
        key: String::new(),
    })
}

/// So the next turn commits none of the missing files as deleted.
#[tokio::test]
async fn a_refused_keep_leaves_a_folder_whole_that_lost_its_link() {
    let case = Case::new().await;
    case.write("x.log", "mine\n");
    case.delete(".git");
    case.delete("a.txt");
    let kept = case.rig.manager.keep(&case.id, true, told_of_none()).await;
    assert_eq!(code(kept), AgentSessionRefusal::IgnoredLeft);
    is_as_built(&case).await;
    case.resume().await.unwrap();
    assert_eq!(case.read("x.log").as_deref(), Some("mine\n"));
    is_as_built(&case).await;
}

// ------------------------------------------------------------- a folder only a resume completes

/// The answer of a user whom the page asked about `files`.
async fn told_of(case: &Case, files: &[&str]) -> Option<Told> {
    let asked = case.rig.manager.ignored(&case.id).await.unwrap();
    assert_eq!(asked.names, files);
    Some(Told {
        names: asked.names,
        key: asked.key,
    })
}

/// A folder without its link, the rules that hide `x.log` and a file that can't be put back. The
/// other answer is what keeps it from that.
async fn without_its_rules() -> (Case, PathBuf) {
    let case = Case::new().await;
    let cause = b_cant_be_written(&case).await;
    case.write("x.log", "mine\n");
    for name in [".git", ".gitignore", "b.txt"] {
        case.delete(name);
    }
    (case, cause)
}

/// The same after a resume that refused over `x.log`.
async fn half_gone_without_its_rules() -> (Case, PathBuf) {
    let (case, cause) = without_its_rules().await;
    let refused = why(case.resume().await);
    let named = over_ignored(&case, &["x.log"], 0);
    assert!(refused.starts_with(&format!("{named}\n")), "{refused}");
    (case, cause)
}

#[tokio::test]
async fn the_question_names_what_a_missing_gitignore_hid() {
    let (case, _) = half_gone_without_its_rules().await;
    told_of(&case, &["x.log"]).await;
    // As a Keep that had begun leaves it.
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    case.write("x.log", "mine\n");
    case.delete(".gitignore");
    told_of(&case, &["x.log"]).await;
}

#[tokio::test]
async fn a_keep_names_what_a_missing_gitignore_hid() {
    for was_resumed in [false, true] {
        let (case, _) = match was_resumed {
            true => half_gone_without_its_rules().await,
            false => without_its_rules().await,
        };
        let keep = |told| case.rig.manager.keep(&case.id, true, told);
        let refused = keep(told_of_none()).await;
        assert!(case.at("x.log").exists(), "resumed before: {was_resumed}");
        assert!(refused.as_ref().is_err_and(is_ignored_left));
        let refused = why(refused);
        let words = "x.log is in this session's folder since you were asked.";
        assert!(refused.starts_with(words), "{refused}");
        assert!(case.at("a.txt").exists());
        assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
        keep(told_of(&case, &["x.log"]).await).await.unwrap();
        assert!(!Path::new(&case.folder.path).exists());
        assert!(case.rig.logged(&case.id).record.kept);
    }
}

fn is_ignored_left(error: &AppError) -> bool {
    let left = AgentSessionRefusal::IgnoredLeft;
    matches!(error, AppError::AgentSession { code, .. } if *code == left)
}

#[tokio::test]
async fn a_discard_goes_by_the_rules_of_a_missing_gitignore_too() {
    let (case, _) = half_gone_without_its_rules().await;
    let discard = |ignored| {
        let told = ToldGone {
            nothing: false,
            ignored,
        };
        case.rig.manager.discard(&case.id, None, Some(told))
    };
    let refused = discard(told_of_none()).await;
    assert!(case.at("x.log").exists() && case.at("a.txt").exists());
    assert_eq!(code(refused), AgentSessionRefusal::ChangedSince);
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
    let told = told_of(&case, &["x.log"]).await;
    let discarded = discard(told).await.unwrap();
    assert_eq!(discarded, Some(BranchCleanup::Deleted.into()));
    assert!(!Path::new(&case.folder.path).exists());
}

/// No removal had begun there, so it is a folder like any other once its files are back.
#[tokio::test]
async fn a_keep_makes_a_half_gone_folder_whole_first() {
    let (case, cause) = half_gone_without_its_rules().await;
    std::fs::remove_file(cause).unwrap();
    let kept = case.rig.manager.keep(&case.id, true, told_of_none()).await;
    assert_eq!(code(kept), AgentSessionRefusal::IgnoredLeft);
    is_as_built(&case).await;
    assert_eq!(case.read("x.log").as_deref(), Some("mine\n"));
    let told = told_of(&case, &["x.log"]).await;
    case.rig.manager.keep(&case.id, true, told).await.unwrap();
    assert!(!Path::new(&case.folder.path).exists());
    assert!(case.rig.logged(&case.id).record.kept);
}

/// What a resume says over the one file `name` that isn't on the branch.
fn over_an_edit(case: &Case, name: &str) -> String {
    let path = &case.folder.path;
    format!("1 file in what is left of this session's folder ({path}) isn't on its branch, and resuming it would delete that file. Move it somewhere else, then try again.\n{name}")
}

/// Only a build that was cut off leaves the beginning of a file.
#[tokio::test]
async fn a_file_shortened_in_a_half_gone_folder_is_an_edit() {
    let (case, _) = half_gone_without_its_rules().await;
    case.delete("x.log");
    case.unlist();
    case.write("a.txt", "on");
    let words = over_an_edit(&case, "a.txt");
    refuses_to_resume(&case, &words, &["a.txt", "d/x.txt"]).await;
    assert_eq!(case.read("a.txt").as_deref(), Some("on"));
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
}

/// The same after a resume that stopped while it deleted.
#[cfg(windows)]
#[tokio::test]
async fn a_file_shortened_after_a_held_one_stopped_a_resume_is_an_edit() {
    let case = Case::new().await;
    case.unlist();
    let program = held_open(&case.at("b.txt"));
    let refused = why(case.resume().await);
    assert!(refused.contains("couldn't be deleted"), "{refused}");
    drop(program);
    case.write("b.txt", "ne");
    let words = over_an_edit(&case, "b.txt");
    refuses_to_resume(&case, &words, &["b.txt"]).await;
    assert_eq!(case.read("b.txt").as_deref(), Some("ne"));
    assert_eq!(case.mark(), Some(RemovingBy::HalfGone));
}

/// Only the build after it can leave half a file.
#[tokio::test]
async fn a_resume_marks_what_it_deletes_as_half_gone() {
    let case = Case::new().await;
    case.unlist();
    case.resume().await.unwrap();
    let log = std::fs::read_to_string(case.rig.dir(&case.id).join("log.jsonl")).unwrap();
    let marks = log.split("\"removingBy\":").skip(1);
    let marks: Vec<&str> = marks
        .filter_map(|rest| rest.split([',', '}']).next())
        .collect();
    assert_eq!(marks, ["\"halfGone\"", "\"resume\"", "null"]);
}

/// None of them says what the user knows of the ignored files that are there now.
#[tokio::test]
async fn no_mark_lets_a_resume_delete_an_ignored_file() {
    for by in [
        None,
        Some(RemovingBy::Unknown),
        Some(RemovingBy::Keep),
        Some(RemovingBy::Discard),
        Some(RemovingBy::Resume),
        Some(RemovingBy::HalfGone),
    ] {
        for lets_go in [true, false] {
            let case = Case::new().await;
            let mark = SessionPatch {
                removing_since: Some(Some(1)),
                removing_by: Some(by),
                ..SessionPatch::default()
            };
            let handle = case.rig.manager.handle(&case.id).await.unwrap();
            handle.patch(mark).await.unwrap();
            handle.shutdown().await;
            case.write("x.log", "mine\n");
            if lets_go {
                case.unlist();
                let words = over_ignored(&case, &["x.log"], 0);
                refuses_to_resume(&case, &words, &["x.log", "a.txt", "b.txt"]).await;
                assert_eq!(case.mark(), by);
                let to = case.rig.root.path().join("x.log");
                std::fs::rename(case.at("x.log"), to).unwrap();
                case.resume().await.unwrap();
            } else {
                case.delete("a.txt");
                case.resume().await.unwrap();
                assert_eq!(case.read("x.log").as_deref(), Some("mine\n"), "{by:?}");
            }
            is_as_built(&case).await;
        }
    }
}

/// Two looks that differ would refuse for ever.
#[tokio::test]
async fn a_removal_finds_the_ignored_files_the_question_named() {
    for has_submodule in [false, true] {
        for by in [RemovingBy::Resume, RemovingBy::HalfGone] {
            let mut ignored = vec!["d/y.log", "x.log"];
            let case = match has_submodule {
                true => with_submodule().await,
                false => Case::new().await,
            };
            if has_submodule {
                let info = format!(".git/worktrees/{}/modules/sub/info", case.id);
                let info = Path::new(&case.rig.repo).join(info);
                std::fs::create_dir_all(&info).unwrap();
                std::fs::write(info.join("exclude"), "*.log\n").unwrap();
                ignored.push("sub/z.log");
            }
            marked(&case.rig, &case.id, by).await;
            for name in &ignored {
                case.write(name, "mine\n");
            }
            case.delete("b.txt");
            let told = told_of(&case, &ignored).await;
            let manager = &case.rig.manager;
            if by == RemovingBy::Resume {
                manager.keep(&case.id, true, told).await.unwrap();
            } else {
                let told = ToldGone {
                    nothing: false,
                    ignored: told,
                };
                manager.discard(&case.id, None, Some(told)).await.unwrap();
            }
            assert!(!Path::new(&case.folder.path).exists());
        }
    }
}

/// The record a Keep or a Resume began with can be older than what it logged itself.
#[tokio::test]
async fn a_mark_that_is_in_the_log_already_stays() {
    let case = Case::new().await;
    let before = case.rig.logged(&case.id).record;
    case.delete("a.txt");
    let left = async || {
        let patch = case.rig.manager.left_half_gone(&before, true).await;
        patch.map(|patch| patch.removing_by.flatten())
    };
    assert_eq!(left().await, Some(Some(RemovingBy::HalfGone)));
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    assert_eq!(left().await, None);
}

#[tokio::test]
async fn a_folder_git_cant_look_at_counts_as_half_gone() {
    let case = Case::new().await;
    let before = case.rig.logged(&case.id).record;
    let is_marked = async || {
        let patch = case.rig.manager.left_half_gone(&before, true).await;
        patch.is_some()
    };
    assert!(!is_marked().await, "it is whole");
    let config = Path::new(&case.rig.repo).join(".git/config");
    let works = std::fs::read(&config).unwrap();
    std::fs::write(&config, "[broken\n").unwrap();
    let in_doubt = is_marked().await;
    std::fs::write(&config, works).unwrap();
    assert!(in_doubt);
}

/// One that comes between two of these would be deleted without having been seen, or a refusal
/// would leave a mark.
#[test]
fn a_rest_is_marked_only_after_the_look_at_ignored_files() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const LISTED: &str = "the list ahead of the look at ignored files";
    const LOOKED: &str = "the look at ignored files ahead of the mark";
    const MARKED: &str = "the mark ahead of the delete";
    let check = |scan: &Scan| {
        let (listed, looked) = (scan.calls("of"), scan.calls("untold"));
        let (marked, deleted) = (scan.methods("begins"), scan.methods("delete"));
        let are_one = |one: usize, other: usize| (one, other) == (1, 1);
        first_failing(&[
            (
                are_one(listed.len(), looked.len()) && scan.ordered(&[&listed, &looked]),
                LISTED,
            ),
            (
                marked.len() == 1 && scan.ordered(&[&looked, &marked]),
                LOOKED,
            ),
            (
                deleted.len() == 1 && scan.ordered(&[&marked, &deleted]),
                MARKED,
            ),
        ])
    };
    let scan = Scan::of_fn("life.rs", include_str!("../life.rs"), "clear");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let moved = |what: &str, ahead_of: &str| {
        for text in [what, ahead_of] {
            assert_eq!(open.matches(text).count(), 1, "{text}");
        }
        let without = open.replace(what, "");
        without.replace(ahead_of, &format!("{what} {ahead_of}"))
    };
    let list = "let contents = Contents::of(folder.path).await?;";
    let look = "let ignored = untold(record, act).await?;";
    let mark = "self.begins(handle, record, act.mark()).await?;";
    let act = "match is_free {";
    flips(&check, &scan, &moved(list, act), "a late list", LISTED);
    flips(&check, &scan, &moved(mark, look), "an early mark", LOOKED);
    let late = moved(mark, "let (state, repo_path)");
    flips(&check, &scan, &late, "a late mark", MARKED);
}

/// It reads there, and an open program would stop the delete half way.
#[tokio::test]
async fn a_resume_takes_no_folder_another_session_uses() {
    let case = Case::new().await;
    let side = side_chat(&case.rig, &case.id).await;
    let chat = asked(&case.rig, &side, "What is it?").await;
    case.unlist();
    let refused = case.resume().await;
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    let refused = why(case.resume().await);
    let words = "is still working in this session's folder. Stop it first.";
    assert!(refused.contains(words), "{refused}");
    assert!(case.at("a.txt").exists() && case.is_adrift());
    chat.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    case.rig.page.row(&side, "its end", idle).await;
    assert_ne!(chat.names().last(), Some(&"close"));
    case.resume().await.unwrap();
    assert_eq!(chat.names().last(), Some(&"close"));
    assert!(!case.is_adrift());
}

/// Nor one that a session comes into between its first look and its last.
#[tokio::test]
async fn a_resume_sees_the_side_chat_that_came_up_meanwhile() {
    let case = Case::new().await;
    let rig = &case.rig;
    let (_, closing) = resting(rig, &case.id).await;
    let unasked = side_chat(rig, &case.id).await;
    let let_go = async |id: &str| {
        rig.manager.handle(id).await.unwrap().leave().await.unwrap();
        is_free(rig, id).await;
    };
    let_go(&case.id).await;
    case.unlist();
    let other = rig.another().watched().await;
    let (manager, of) = (rig.manager.clone(), case.id.clone());
    let resuming = tokio::spawn(async move { manager.resume(&of).await });
    closing.called("close", 1).await;
    // In this window nothing starts there meanwhile.
    let sent = rig.send(&unasked, "What is it?").await;
    assert_eq!(code(sent), AgentSessionRefusal::Running);
    let late = side_chat(&other, &case.id).await;
    let script = asked(&other, &late, "Why?").await;
    is_free(rig, &case.id).await;
    closing.release("close");
    let refused = guarded("the resume", resuming).await.unwrap();
    assert_eq!(code(refused), AgentSessionRefusal::Running);
    assert!(case.at("a.txt").exists() && case.is_adrift());
    assert!(!case.is_marked());

    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    other.page.row(&late, "its end", idle).await;
    let chat = other.manager.handle(&late).await.unwrap();
    chat.leave().await.unwrap();
    is_free(rig, &late).await;
    case.resume().await.unwrap();
    assert!(!case.is_adrift());
    rig.send(&unasked, "And now?").await.unwrap();
}

/// From the first file that goes the folder is only a part, also for an app that ends meanwhile.
#[cfg(windows)]
#[tokio::test]
async fn a_rest_without_a_mark_gets_one_before_it_goes() {
    for act in [Act::Keep, Act::Resume] {
        let case = Case::new().await;
        case.unlist();
        let program = held_open(&case.at("b.txt"));
        let refused = why(match act {
            Act::Keep => case.keep().await,
            Act::Resume => case.resume().await,
        });
        assert!(refused.contains("couldn't be deleted"), "{refused}");
        assert!(case.is_marked());
        drop(program);
        case.keep().await.unwrap();
        assert!(!case.is_marked() && case.rig.logged(&case.id).record.kept);
    }
}

#[tokio::test]
async fn a_worktree_that_lost_its_link_gets_it_back() {
    for by in [RemovingBy::Keep, RemovingBy::Resume] {
        let case = Case::new().await;
        marked(&case.rig, &case.id, by).await;
        case.delete(".git");
        case.write("mine.txt", "mine\n");
        case.write("x.log", "x\n");
        let refused = why(case.keep().await);
        assert!(refused.contains("1 file isn't committed"), "{refused}");
        assert!(!case.is_marked(), "it is whole");
        marked(&case.rig, &case.id, by).await;
        case.delete(".git");
        case.resume().await.unwrap();
        assert_eq!(case.read("mine.txt").as_deref(), Some("mine\n"));
        assert!(case.at("x.log").exists() && !case.is_marked());
        assert_eq!(
            case.rig.send(&case.id, "Go on").await.unwrap(),
            Sent::Started
        );
    }
}

#[tokio::test]
async fn a_moved_repository_doesnt_make_a_folder_nobodys() {
    for git_forgot in [false, true] {
        let mut case = Case::new().await;
        marked(&case.rig, &case.id, RemovingBy::Keep).await;
        case.write("mine.txt", "mine\n");
        if git_forgot {
            // Nothing is there to repair then.
            std::fs::remove_dir_all(Path::new(&case.rig.repo).join(".git/worktrees")).unwrap();
        }
        let to = case.rig.root.path().join("elsewhere");
        std::fs::rename(&case.rig.repo, &to).unwrap();
        let gone = why(case.keep().await);
        let named = format!(
            "This session's repository is no longer at {}. Move it back there, then try again.",
            case.rig.repo
        );
        assert_eq!(gone, named);
        assert_eq!(why(case.resume().await), named);
        let to = to.to_string_lossy().into_owned();
        case.rig
            .manager
            .relocate(&case.rig.repo, &to)
            .await
            .unwrap();
        case.rig.repo = to;
        if git_forgot {
            case.is_refused(&["mine.txt"]).await;
            case.does_as_told(&["mine.txt"]).await;
        } else {
            let refused = why(case.keep().await);
            assert!(refused.contains("1 file isn't committed"), "{refused}");
            assert!(case.at("mine.txt").exists() && !case.is_marked());
        }
    }
}

// ------------------------------------------------------------- a folder that is half gone

/// A worktree without some of its files, in which somebody works.
#[tokio::test]
async fn a_half_removed_folder_somebody_works_in_is_made_whole() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    case.write("s.txt", "staged\n");
    git(&case.folder.path, &["add", "s.txt"]).await;
    std::fs::remove_dir_all(case.at("d")).unwrap();
    for file in ["b.txt", "s.txt", ".gitignore"] {
        case.delete(file);
    }
    case.write("a.txt", "mine\n");
    let refused = why(case.keep().await);
    // Nobody asks for one commit there, which would take along what is staged.
    assert!(refused.starts_with("2 files aren't committed"), "{refused}");
    for (file, text) in [
        ("a.txt", "mine\n"),
        ("b.txt", "new\n"),
        ("s.txt", "staged\n"),
        ("d/x.txt", "x\n"),
        (".gitignore", "*.log\n"),
    ] {
        assert_eq!(case.read(file).as_deref(), Some(text), "{file}");
    }
    assert!(!case.is_marked());
    assert_eq!(leftovers(&case), 0);
    // As told: nothing the removal took is committed as deleted.
    git(&case.folder.path, &["add", "-A"]).await;
    git(&case.folder.path, &["commit", "-m", "mine"]).await;
    case.keep().await.unwrap();
    for (file, text) in [("a.txt", "mine"), ("b.txt", "new"), ("d/x.txt", "x")] {
        let file = format!("{}:{file}", case.folder.branch);
        assert_eq!(git(&case.rig.repo, &["show", &file]).await, text);
    }
}

/// A merge with a conflict: git has no one version of that file to put back.
#[tokio::test]
async fn a_merge_in_a_half_removed_folder_goes_on() {
    let case = Case::new().await;
    std::fs::write(Path::new(&case.rig.repo).join("b.txt"), "theirs\n").unwrap();
    git(&case.rig.repo, &["add", "-A"]).await;
    git(&case.rig.repo, &["commit", "-m", "theirs"]).await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    let merged = run_git(
        Some(&case.folder.path),
        &["merge", "main"],
        TEST_GIT_HANG_GUARD,
    )
    .await;
    assert!(merged.is_err());
    case.delete("b.txt");
    case.delete("a.txt");
    let refused = why(case.keep().await);
    assert!(refused.contains("has conflicts in 1 file"), "{refused}");
    assert_eq!(case.read("a.txt").as_deref(), Some("one\n"));
    assert!(!case.at("b.txt").exists() && !case.is_marked());
}

/// Folders beside the session's that a restore made.
fn leftovers(case: &Case) -> usize {
    let above = Path::new(&case.folder.path).parent().unwrap();
    let all = std::fs::read_dir(above).unwrap().flatten();
    all.filter(|one| one.file_name().to_string_lossy().contains("back"))
        .count()
}

#[tokio::test]
async fn a_resume_of_a_half_removed_folder_keeps_the_edits_in_it() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Discard).await;
    case.delete("b.txt");
    case.write("mine.txt", "mine\n");
    case.resume().await.unwrap();
    assert_eq!(case.read("mine.txt").as_deref(), Some("mine\n"));
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
    assert!(!case.is_marked());

    // Commits that only this folder leads to.
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    git(&case.folder.path, &["checkout", "--detach"]).await;
    git(&case.folder.path, &["add", "-A"]).await;
    git(&case.folder.path, &["commit", "-m", "loose"]).await;
    case.delete("b.txt");
    let refused = why(case.keep().await);
    assert!(refused.contains("is on no branch"), "{refused}");
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
}

/// What stands where a missing file belongs is somebody's too.
#[tokio::test]
async fn nothing_is_put_over_what_is_there() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    std::fs::remove_dir_all(case.at("d")).unwrap();
    case.write("d", "a file now\n");
    case.delete("b.txt");
    case.is_refused(&["d"]).await;
    assert_eq!(case.read("d").as_deref(), Some("a file now\n"));
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
    case.does_as_told(&["d"]).await;
}

/// As with a full disk: git can't write one of the files.
#[tokio::test]
async fn files_that_cant_be_put_back_leave_the_folder_as_it_is() {
    let case = Case::new().await;
    git(&case.rig.repo, &["config", "filter.no.smudge", "exit 1"]).await;
    git(&case.rig.repo, &["config", "filter.no.required", "true"]).await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    let rules = Path::new(&case.rig.repo).join(".git/info/attributes");
    std::fs::create_dir_all(rules.parent().unwrap()).unwrap();
    std::fs::write(&rules, "b.txt filter=no\n").unwrap();
    case.delete("b.txt");
    case.delete("d/x.txt");
    case.write("mine.txt", "mine\n");
    case.is_refused(&["mine.txt"]).await;
    let refused = why(case.keep().await);
    assert!(
        refused.contains("\nGitDesktop couldn't put the missing files back: "),
        "{refused}"
    );
    assert!(!case.at("b.txt").exists() && !case.at("d/x.txt").exists());
    assert_eq!(leftovers(&case), 0);
    std::fs::remove_file(rules).unwrap();
    case.does_as_told(&["mine.txt"]).await;
}

/// The words for the case where it can't be made whole.
#[tokio::test]
async fn a_resume_on_another_branch_speaks_of_resuming() {
    let case = Case::new().await;
    git(&case.rig.repo, &["config", "filter.no.smudge", "exit 1"]).await;
    git(&case.rig.repo, &["config", "filter.no.required", "true"]).await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    let rules = Path::new(&case.rig.repo).join(".git/info/attributes");
    std::fs::create_dir_all(rules.parent().unwrap()).unwrap();
    std::fs::write(&rules, "b.txt filter=no\n").unwrap();
    git(&case.folder.path, &["checkout", "-b", "other"]).await;
    case.delete("b.txt");
    let refused = why(case.resume().await);
    assert!(
        refused.ends_with("Switch it back, then resume it."),
        "{refused}"
    );
    let refused = why(case.keep().await);
    assert!(
        refused.ends_with("Switch it back, then keep it."),
        "{refused}"
    );
    git(&case.folder.path, &["checkout", &case.folder.branch]).await;
    case.keep().await.unwrap();
}

/// The app can end at any moment of a look, or of putting files back.
#[tokio::test]
async fn what_a_killed_look_left_stops_no_later_one() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    let folder = Path::new(&case.folder.path);
    let name = folder.file_name().unwrap().to_str().unwrap();
    let beside = |of: &str| folder.with_file_name(format!("gitdesktop-back-{of}-x"));
    for of in [name, "another"] {
        std::fs::create_dir_all(beside(of).join("d")).unwrap();
        std::fs::write(beside(of).join("d/x.txt"), "x\n").unwrap();
    }
    let entry = Path::new(&case.rig.repo).join(format!(".git/worktrees/{}", case.id));
    std::fs::write(entry.join("gitdesktop-look.lock"), "").unwrap();
    // Without an index the look makes one.
    std::fs::remove_file(entry.join("index")).unwrap();
    case.keep().await.unwrap();
    assert!(!folder.exists() && !beside(name).exists());
    assert!(beside("another").join("d/x.txt").exists());
}

// ------------------------------------------------------------- somebody else's place

#[tokio::test]
async fn a_file_in_the_folders_place_is_named() {
    let case = Case::new().await;
    for mark in [false, true] {
        if mark {
            marked(&case.rig, &case.id, RemovingBy::Keep).await;
        }
        let path = &case.folder.path;
        let aside = case.rig.root.path().join("aside");
        std::fs::rename(path, &aside).unwrap();
        std::fs::write(path, "a file\n").unwrap();
        let words = format!(
            "{path} is a file, not this session's folder. Move it somewhere else, then try again."
        );
        assert_eq!(why(case.keep().await), words);
        assert_eq!(why(case.resume().await), words);
        assert_eq!(
            why(case.rig.manager.discard(&case.id, None, None).await),
            words
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), "a file\n");
        assert_eq!(case.is_marked(), mark);
        std::fs::remove_file(path).unwrap();
        std::fs::rename(&aside, path).unwrap();
    }
    case.keep().await.unwrap();
}

#[tokio::test]
async fn another_repository_in_the_folders_place_stays() {
    let case = Case::new().await;
    marked(&case.rig, &case.id, RemovingBy::Keep).await;
    let path = case.folder.path.clone();
    std::fs::remove_dir_all(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    git(&path, &["init", "-b", "main"]).await;
    let words = format!(
        "{path} is there already, and it isn't this session's folder. Move it somewhere else, then try again."
    );
    assert_eq!(why(case.keep().await), words);
    assert_eq!(why(case.resume().await), words);
    std::fs::remove_dir_all(&path).unwrap();

    // A worktree of another repository, whose link nothing may rewrite.
    let other = Rig::new().await;
    let add = ["worktree", "add", "-b", "theirs", &path];
    git(&other.repo, &add).await;
    let link = case.read(".git");
    assert_eq!(why(case.keep().await), words);
    assert_eq!(why(case.resume().await), words);
    assert_eq!(case.read(".git"), link);
    std::fs::rename(&path, case.rig.root.path().join("theirs")).unwrap();
    case.resume().await.unwrap();
    assert_eq!(case.read("b.txt").as_deref(), Some("new\n"));
}

#[tokio::test]
async fn a_whole_folder_without_its_branch() {
    let case = Case::new().await;
    // Git itself doesn't delete a branch that is checked out.
    let heads = Path::new(&case.rig.repo).join(".git/refs/heads");
    std::fs::remove_file(heads.join(&case.folder.branch)).unwrap();
    assert_eq!(
        why(case.keep().await),
        "This session's branch is gone from this repository. Its folder still has files: copy what you need, then Discard."
    );
    assert!(case.at("b.txt").exists());
    case.rig
        .manager
        .discard(&case.id, None, None)
        .await
        .unwrap();
}

// ------------------------------------------------------------- while it waits for its turn

/// What another program does while the removal waits behind others.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Meanwhile {
    Saves,
    /// With nothing uncommitted left, so git itself wouldn't mind.
    CommitsElsewhere,
    /// Which would read as the removal's own work under the mark.
    Deletes,
}

#[tokio::test]
async fn the_last_look_comes_once_the_removal_has_its_turn() {
    for meanwhile in [
        Meanwhile::Saves,
        Meanwhile::CommitsElsewhere,
        Meanwhile::Deletes,
    ] {
        let case = Case::new().await;
        let repo = case.rig.repo.clone();
        let domain = case.rig.host.state().worktree_admin_lock(&repo).await;
        let before_it = acquire_repo_lock_unbounded(&domain, "a test").await;
        let keeping = tokio::spawn({
            let (manager, id) = (case.rig.manager.clone(), case.id.clone());
            async move { manager.keep(&id, false, None).await }
        });
        guarded("the mark", async {
            while !case.is_marked() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        match meanwhile {
            Meanwhile::Deletes => case.delete("a.txt"),
            _ => case.write("mine.txt", "mine\n"),
        }
        if meanwhile == Meanwhile::CommitsElsewhere {
            git(&case.folder.path, &["checkout", "--detach"]).await;
            git(&case.folder.path, &["add", "-A"]).await;
            git(&case.folder.path, &["commit", "-m", "mine"]).await;
        }
        drop(before_it);
        let refused = why(guarded("the keep", keeping).await.unwrap());
        let expected = match meanwhile {
            Meanwhile::Saves | Meanwhile::Deletes => "1 file isn't committed",
            Meanwhile::CommitsElsewhere => "is on no branch",
        };
        assert!(refused.contains(expected), "{refused}");
        let is_deleted = meanwhile == Meanwhile::Deletes;
        assert_eq!(case.at("mine.txt").exists(), !is_deleted);
        assert_eq!(case.at("a.txt").exists(), !is_deleted);
        assert!(case.at("b.txt").exists() && !case.is_marked());
    }
}

/// A file that comes between the two would be listed for the delete without having been looked at.
#[test]
fn a_rest_is_listed_before_it_is_looked_at() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const FIRST: &str = "the list ahead of the look";
    let check = |scan: &Scan| {
        let (listed, looked) = (scan.calls("of"), scan.calls("rest_of"));
        let is_one = listed.len() == 1 && looked.len() == 1;
        first_failing(&[(is_one && scan.ordered(&[&listed, &looked]), FIRST)])
    };
    let scan = Scan::of_fn("life.rs", include_str!("../life.rs"), "clear");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let list = "let contents = Contents::of(folder.path).await?;";
    assert_eq!(open.matches(list).count(), 1);
    let later = open.replace(list, "");
    let later = later.replace("match is_free {", &format!("{list} match is_free {{"));
    flips(&check, &scan, &later, "listed after the look", FIRST);
}

/// The look at ignored files can take a minute. What is saved meanwhile only a later look sees.
#[test]
fn a_discard_looks_for_changes_last() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const LAST: &str = "the look for changes after the one at ignored files";
    let check = |scan: &Scan| {
        let (ignored, changes) = (scan.calls("look"), scan.calls("is_clean"));
        let is_one = ignored.len() == 1 && changes.len() == 1;
        first_failing(&[(is_one && scan.ordered(&[&ignored, &changes]), LAST)])
    };
    let scan = Scan::of_fn("life.rs", include_str!("../life.rs"), "goes_as_told");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let (first, look) = (
        "let mut is_so = true;",
        "is_clean(&record.workspace, record.isolation).await",
    );
    assert_eq!(
        (open.matches(first).count(), open.matches(look).count()),
        (1, 1)
    );
    let earlier = open.replace(look, "is_kept");
    let earlier = earlier.replace(first, &format!("let is_kept = {look}; {first}"));
    flips(&check, &scan, &earlier, "looked for changes first", LAST);
}

#[tokio::test]
async fn a_rest_is_looked_at_again_before_it_goes() {
    for lets_go in [true, false] {
        let case = Case::new().await;
        match lets_go {
            true => case.let_go().await,
            false => {
                marked(&case.rig, &case.id, RemovingBy::Keep).await;
                case.delete("b.txt");
            }
        }
        let record = case.rig.logged(&case.id).record;
        let manager = &case.rig.manager;
        let handle = manager.handle(&case.id).await.unwrap();
        let clear = || manager.clear(&handle, &record, Act::Keep, None);
        assert!(manager.is_a_rest(&record, Act::Keep).await.unwrap());
        case.write("mine.txt", "mine\n");
        let refused = why(clear().await);
        assert_eq!(
            refused,
            "Something in this session's folder changed just now, so it wasn't deleted. Try again."
        );
        assert_eq!(case.read("mine.txt").as_deref(), Some("mine\n"));
        assert_eq!(case.read("a.txt").as_deref(), Some("one\n"));
        case.delete("mine.txt");
        if !lets_go {
            git(&case.folder.path, &["checkout", "-b", "other"]).await;
            let refused = why(clear().await);
            assert!(refused.contains("is on the branch other"), "{refused}");
            git(&case.folder.path, &["checkout", &case.folder.branch]).await;
            // The checkout can bring the missing file back, and then it is no rest any more.
            let _ = std::fs::remove_file(case.at("b.txt"));
        }
        clear().await.unwrap();
        assert!(!Path::new(&case.folder.path).exists());
    }
}

/// A Keep deletes the folder, a link that pnpm made in it, and one that leads out of it, but
/// nothing of what that one leads to.
#[cfg(windows)]
#[tokio::test]
async fn a_keep_takes_the_links_in_the_folder_and_nothing_behind_them() {
    use crate::git::junctions::test_support::*;
    git_version().await;
    let case = Case::new().await;
    let base = case.rig.root.path();
    let held = case.at("links.log");
    let package = held.join(".pnpm").join("a");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("index.js"), "1").unwrap();
    link_inside(base, &held.join("a"), &package);
    let away = outside(base, "away");
    link_inside(base, &held.join("out"), &away);
    case.keep().await.unwrap();
    assert!(!is_there(Path::new(&case.folder.path)));
    assert_whole(&away);
}
