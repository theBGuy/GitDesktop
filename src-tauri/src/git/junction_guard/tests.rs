//! Every test here asserts one thing of a route that writes a working tree: the folder a junction
//! leads to is whole afterwards. [`Bench::refused`] asserts the whole of a refusal, by following
//! the message's own advice.

#![cfg(windows)]

use std::collections::HashSet;
use std::fmt::Debug;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

use super::{refuse_stashing, refuse_switch, Ff, OwnStash, Writes};
use crate::error::{AppError, AppResult};
use crate::git::ignored_guard::tests::run;
use crate::git::junctions::test_support::{
    assert_linked, assert_whole, is_there, link_data, link_inside, outside, spawns_with,
};
use crate::git::runner::{run_git_raw, run_git_raw_input, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};
use crate::git::types::{CommitDate, RewriteStep};
use crate::git::{
    autostash, branches, commit, conflict, ops, pr_checkout, pull_guard, remote, submodule,
    update_marker, worktree,
};
use crate::live::checkpoint::Logged;
use crate::state::AppState;

/// How a junction stands in the way of what git writes.
#[derive(Clone, Copy)]
enum Shape {
    /// Git writes a file where the junction is.
    File,
    /// Git writes a folder there: one file has a name that is behind the junction too, one is new.
    Folder,
    /// Git writes a file where the folder is that holds the junction.
    Nested,
}

impl Shape {
    /// The name git writes, and the one the user ignores.
    fn name(self) -> &'static str {
        match self {
            Shape::File | Shape::Folder => "node_modules",
            Shape::Nested => "box",
        }
    }

    /// Puts what git tracks into the checkout `folder`.
    fn put(self, folder: &str) {
        match self {
            Shape::File | Shape::Nested => write(folder, self.name(), "tracked\n"),
            Shape::Folder => {
                write(folder, "node_modules/kept.txt", "tracked\n");
                write(folder, "node_modules/new.txt", "tracked\n");
            }
        }
    }
}

fn write(folder: &str, name: &str, text: &str) {
    let path = Path::new(folder).join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn read(folder: &str, name: &str) -> String {
    std::fs::read_to_string(Path::new(folder).join(name)).unwrap()
}

/// Commits all there is in `folder` and gives the commit.
async fn commit(folder: &str, subject: &str) -> String {
    run(folder, &["add", "-A"]).await;
    run(folder, &["commit", "-qm", subject]).await;
    run(folder, &["rev-parse", "HEAD"]).await
}

async fn identify(folder: &str) {
    run(folder, &["config", "user.name", "Test"]).await;
    run(folder, &["config", "user.email", "test@example.com"]).await;
}

/// Runs a git that has to stop on a conflict.
async fn stops(folder: &str, args: &[&str]) {
    let out = run_git_raw(Some(folder), args, TEST_GIT_HANG_GUARD).await;
    assert_ne!(out.unwrap().code, 0, "{args:?} didn't stop");
    let unmerged = run(folder, &["ls-files", "--unmerged"]).await;
    assert!(!unmerged.is_empty(), "{args:?} left no conflict");
}

/// A repository on `main` with one commit, and beside it the folder junctions lead to.
struct Bench {
    dir: tempfile::TempDir,
    repo: String,
    behind: PathBuf,
    state: AppState,
}

impl Bench {
    async fn new() -> Self {
        Self::made(&[]).await.expect("git makes one")
    }

    /// One that keeps its refs in a reftable. None = this git can't make one.
    async fn with_a_reftable() -> Option<Self> {
        Self::made(&["--ref-format=reftable"]).await
    }

    /// By `git init` with `options`. None = this git doesn't know them.
    async fn made(options: &[&str]) -> Option<Self> {
        let dir = tempfile::Builder::new()
            .prefix("gd-junction-guard-")
            .tempdir()
            .unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let repo = repo.to_string_lossy().into_owned();
        let init = [&["init", "-q", "-b", "main"], options].concat();
        let init = run_git_raw(Some(&repo), &init, TEST_GIT_HANG_GUARD).await;
        let init = init.unwrap();
        if init.code != 0 {
            let is_unknown = init.code == 129 || init.stderr.contains("unknown ref storage format");
            assert!(is_unknown, "{}", init.stderr);
            return None;
        }
        identify(&repo).await;
        write(&repo, "f.txt", "base\n");
        commit(&repo, "base").await;
        let behind = outside(dir.path(), "behind");
        Some(Self {
            dir,
            repo,
            behind,
            state: AppState::default(),
        })
    }

    fn beside(&self, name: &str) -> String {
        self.dir.path().join(name).to_string_lossy().into_owned()
    }

    /// Makes `name` in the checkout `folder` a junction to the folder behind.
    fn link(&self, folder: &str, name: &str) {
        let link = Path::new(folder).join(name);
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        link_inside(self.dir.path(), &link, &self.behind);
    }

    async fn ignore(&self, folder: &str, name: &str) {
        let args = [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/exclude",
        ];
        let exclude = PathBuf::from(run(folder, &args).await);
        std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        std::fs::write(exclude, format!("{name}\n")).unwrap();
    }

    /// The ignored junction of `shape` in the checkout `folder`, with nothing for git to list.
    async fn block_in(&self, folder: &str, shape: Shape) {
        let before = run(folder, &["status", "--porcelain"]).await;
        self.ignore(folder, shape.name()).await;
        match shape {
            Shape::File | Shape::Folder => self.link(folder, "node_modules"),
            Shape::Nested => {
                write(folder, "box/own.txt", "own\n");
                self.link(folder, "box/away");
            }
        }
        assert_eq!(run(folder, &["status", "--porcelain"]).await, before);
    }

    async fn block(&self, shape: Shape) {
        self.block_in(&self.repo, shape).await;
    }

    /// `other`, a commit after `main` that tracks the files of `shape`; `main` is checked out.
    async fn other(&self, shape: Shape) -> String {
        run(&self.repo, &["switch", "-qc", "other"]).await;
        shape.put(&self.repo);
        let tip = commit(&self.repo, "other").await;
        run(&self.repo, &["switch", "-q", "main"]).await;
        tip
    }

    /// The worktree `wt` on `branch`, made at `main` when it isn't there.
    async fn worktree(&self, branch: &str) -> String {
        let wt = self.beside("wt");
        let known = run(&self.repo, &["branch", "--list", branch]).await;
        let add: &[&str] = match known.is_empty() {
            true => &["worktree", "add", "-q", "-b", branch, &wt, "main"],
            false => &["worktree", "add", "-q", &wt, branch],
        };
        run(&self.repo, add).await;
        wt
    }

    /// A commit on `main` that `other` doesn't have.
    async fn own_commit(&self) -> String {
        write(&self.repo, "mine.txt", "mine\n");
        commit(&self.repo, "mine").await
    }

    /// An ignored junction is where the tracked file `name` was.
    async fn link_for(&self, name: &str) {
        std::fs::remove_file(Path::new(&self.repo).join(name)).unwrap();
        self.link(&self.repo, name);
        self.ignore(&self.repo, name).await;
    }

    /// The link is where it was, and the folder behind it whole.
    fn assert_passed_over(&self, link: &str) {
        self.assert_untouched(link);
        link_data(&Path::new(&self.repo).join(link));
    }

    /// Edits a tracked file, so that there is something to stash.
    fn edit(&self) {
        write(&self.repo, "f.txt", "edited\n");
    }

    /// `origin`, whose `branch` tracks the files of `shape` in one commit after `main`.
    async fn origin(&self, branch: &str, shape: Shape) {
        let (base, up) = (self.beside(""), self.beside("up"));
        run(&base, &["clone", "-q", &self.repo, &up]).await;
        identify(&up).await;
        if branch != "main" {
            run(&up, &["switch", "-qc", branch]).await;
        }
        shape.put(&up);
        commit(&up, "upstream").await;
        run(&self.repo, &["remote", "add", "origin", &up]).await;
        run(&self.repo, &["fetch", "-q", "origin"]).await;
        let tracks = ["branch", "-q", "--set-upstream-to=origin/main", "main"];
        run(&self.repo, &tracks).await;
    }

    /// The tracked file `x` is a folder on disk that holds an ignored junction.
    async fn folder_for_x(&self, folder: &str) {
        self.ignore(folder, "away").await;
        std::fs::remove_file(Path::new(folder).join("x")).unwrap();
        self.link(folder, "x/away");
    }

    /// `origin`, whose `main` deletes `name` in one commit after this one.
    async fn origin_without(&self, name: &str) {
        let (base, up) = (self.beside(""), self.beside("up"));
        run(&base, &["clone", "-q", &self.repo, &up]).await;
        identify(&up).await;
        run(&up, &["rm", "-qr", name]).await;
        commit(&up, "upstream").await;
        run(&self.repo, &["remote", "add", "origin", &up]).await;
        run(&self.repo, &["fetch", "-q", "origin"]).await;
        let tracks = ["branch", "-q", "--set-upstream-to=origin/main", "main"];
        run(&self.repo, &tracks).await;
    }

    /// `other`, a commit after `main` that deletes `name`; `main` is checked out.
    async fn other_without(&self, name: &str) {
        run(&self.repo, &["switch", "-qc", "other"]).await;
        run(&self.repo, &["rm", "-qr", name]).await;
        commit(&self.repo, "other").await;
        run(&self.repo, &["switch", "-q", "main"]).await;
    }

    async fn replaced_x(&self) {
        write(&self.repo, "x", "x\n");
        commit(&self.repo, "x").await;
        self.folder_for_x(&self.repo).await;
        assert_eq!(run(&self.repo, &["status", "--porcelain"]).await, "D x");
    }

    /// The files behind a junction git doesn't ignore are staged as new ones.
    async fn staged_through(&self) {
        self.link(&self.repo, "away");
        run(&self.repo, &["add", "-A"]).await;
        let staged = run(&self.repo, &["status", "--porcelain"]).await;
        assert_eq!(staged, "A  away/kept.txt\nA  away/sub/deep.txt");
    }

    /// A rebase of `main` onto `other` that stopped at a conflict, now resolved. The commit still
    /// to come tracks the file the junction is in the way of.
    async fn stopped_rebase(&self, options: &[&str]) {
        self.two_sides_of_f().await;
        Shape::File.put(&self.repo);
        commit(&self.repo, "two").await;
        stops(&self.repo, &[&["rebase"], options, &["other"]].concat()).await;
        self.resolve().await;
        self.block(Shape::File).await;
    }

    /// `other`, a commit after `main` that conflicts with the one that `main` then gets.
    async fn two_sides_of_f(&self) {
        run(&self.repo, &["switch", "-qc", "other"]).await;
        write(&self.repo, "f.txt", "other\n");
        commit(&self.repo, "other").await;
        run(&self.repo, &["switch", "-q", "main"]).await;
        write(&self.repo, "f.txt", "main\n");
        commit(&self.repo, "one").await;
    }

    async fn resolve(&self) {
        write(&self.repo, "f.txt", "both\n");
        run(&self.repo, &["add", "f.txt"]).await;
    }

    /// A commit that adds the files of `shape`, and one that deletes them.
    async fn added_and_deleted(&self, shape: Shape) -> (String, String) {
        shape.put(&self.repo);
        let adds = commit(&self.repo, "adds").await;
        run(&self.repo, &["rm", "-qr", shape.name()]).await;
        let deletes = commit(&self.repo, "deletes").await;
        assert!(!Path::new(&self.repo).join(shape.name()).exists());
        (adds, deletes)
    }

    /// A stash that holds a staged new file where the junction is now.
    async fn stashed_file(&self) {
        Shape::File.put(&self.repo);
        run(&self.repo, &["add", "-A"]).await;
        run(&self.repo, &["stash", "push", "-q"]).await;
        self.block(Shape::File).await;
    }

    /// A junction where [`Shape::File`] puts its file in the checkout `folder`, to a folder inside
    /// that, which is the one behind from now on.
    async fn block_from_inside(&mut self, folder: &str) {
        self.behind = outside(folder.as_ref(), "own");
        self.ignore(folder, "node_modules\nown").await;
        self.link(folder, "node_modules");
    }

    /// `sub`, a submodule whose clone also has the commit this gives, which tracks the file the
    /// junction in it is in the way of.
    async fn submodule(&self) -> String {
        let tip = self.submodule_behind(Shape::File).await;
        let sub = self.sub();
        run(&sub, &["fetch", "-q", "origin"]).await;
        self.block_in(&sub, Shape::File).await;
        tip
    }

    /// `sub`, a submodule whose remote has one more commit, which tracks the files of `shape` and
    /// which this gives.
    async fn submodule_behind(&self, shape: Shape) -> String {
        let (base, lib) = (self.beside(""), self.beside("lib"));
        run(&base, &["init", "-q", "-b", "main", "lib"]).await;
        identify(&lib).await;
        write(&lib, "l.txt", "lib\n");
        commit(&lib, "lib").await;
        run(&self.repo, &["submodule", "--quiet", "add", &lib, "sub"]).await;
        commit(&self.repo, "sub").await;
        shape.put(&lib);
        commit(&lib, "brings it").await
    }

    /// Stages `commit` as the one that `folder` records for its submodule `name`.
    async fn record(&self, folder: &str, name: &str, commit: &str) {
        let recorded = format!("160000,{commit},{name}");
        run(folder, &["update-index", "--cacheinfo", &recorded]).await;
    }

    fn sub(&self) -> String {
        format!("{}/sub", self.repo)
    }

    /// A plain ignored folder that is in nobody's way.
    async fn ignored_elsewhere(&self) {
        self.ignore(&self.repo, "elsewhere").await;
        write(&self.repo, "elsewhere/own.txt", "own\n");
    }

    fn assert_moved_past_the_folder(&self) {
        assert_eq!(read(&self.repo, "node_modules"), "tracked\n");
        assert_eq!(read(&self.repo, "elsewhere/own.txt"), "own\n");
    }

    #[track_caller]
    fn assert_untouched(&self, answer: impl Debug) {
        println!("answered: {answer:?}");
        assert_whole(&self.behind);
        assert_eq!(
            names_below(&self.behind),
            ["kept.txt", "sub", "sub/deep.txt"],
            "in {}",
            self.behind.display()
        );
    }

    /// Asserts that `call` refuses over a junction in the open checkout; see
    /// [`refused_in`](Self::refused_in).
    async fn refused<T: Debug>(&self, op: &str, call: impl AsyncFn(&Bench) -> AppResult<T>) {
        self.refused_in("repo", op, call).await;
    }

    /// Asserts that `call` refuses over a junction in the checkout `folder`, a name beside this
    /// bench's others, with nothing changed. Then deletes each link that a message names and calls
    /// again: the answer and what is left are to be those of a bench that never had the link. A
    /// `call` leaves the ids of commits it makes out of its answer.
    async fn refused_in<T: Debug>(
        &self,
        folder: &str,
        op: &str,
        call: impl AsyncFn(&Bench) -> AppResult<T>,
    ) {
        let twin = self.twin();
        let twin_checkout = twin.beside(folder);
        // Git remembers when each file was written, and a copy is newer.
        let refresh = ["update-index", "-q", "--refresh"];
        let refreshed = run_git_raw(Some(&twin_checkout), &refresh, TEST_GIT_HANG_GUARD).await;
        refreshed.unwrap();
        let checkout = self.beside(folder);
        let before = held(&checkout, "HEAD").await;
        let mut answer = call(self).await;
        self.assert_untouched(&answer);
        assert_eq!(held(&checkout, "HEAD").await, before);
        let mut links = Vec::new();
        while let Some(link) = self.named_link(&checkout, op, &answer) {
            assert_eq!(Path::new(&link).is_absolute(), folder != "repo", "{link}");
            assert!(links.len() < 3, "{links:?}");
            std::fs::remove_dir(Path::new(&checkout).join(&link)).unwrap();
            links.push(link);
            answer = call(self).await;
            self.assert_untouched(&answer);
        }
        assert!(!links.is_empty(), "no link is named: {answer:?}");
        let expected = call(&twin).await;
        assert_eq!(self.unplaced(&answer), twin.unplaced(&expected));
        assert_eq!(
            held(&checkout, "HEAD^{tree}").await,
            held(&twin_checkout, "HEAD^{tree}").await
        );
    }

    /// The link that a refusal of `op` says to delete. None = `answer` is no such refusal.
    fn named_link<T>(&self, checkout: &str, op: &str, answer: &AppResult<T>) -> Option<String> {
        let said = answer.as_ref().err()?.to_string();
        let (_, said) = said.split_once(&format!("{op} stopped: "))?;
        let (link, said) = said.split_once(" is a link to ")?;
        let (target, said) = said.split_once(", and Git would ").expect(said);
        let advice = "Nothing was changed. Delete the link itself, not the folder it leads to, \
                      then try again.";
        assert!(said.ends_with(advice), "{said}");
        assert_eq!(whole_path(target), whole_path(&self.behind));
        let kind = std::fs::symlink_metadata(Path::new(checkout).join(link)).expect(link);
        assert!(kind.file_type().is_symlink(), "{link}");
        Some(link.to_string())
    }

    /// `answer` without this bench's own folder in it.
    fn unplaced(&self, answer: &impl Debug) -> String {
        format!("{answer:?}").replace(&self.own_name(), "")
    }

    fn own_name(&self) -> String {
        let name = self.dir.path().file_name().unwrap();
        name.to_string_lossy().into_owned()
    }

    /// A copy of the bench as it stands, that never had a link.
    fn twin(&self) -> Bench {
        let prefix = "gd-junction-guard-";
        let dir = tempfile::Builder::new().prefix(prefix).tempdir().unwrap();
        let mut twin = Bench {
            repo: String::new(),
            behind: dir.path().join("behind"),
            state: AppState::default(),
            dir,
        };
        twin.repo = twin.beside("repo");
        // A reserved name is a file only in that form.
        let [from, to] =
            [&self.dir, &twin.dir].map(|dir| crate::fsops::verbatim_path(dir.path()).unwrap());
        copy_without_links(&from, &to, &self.own_name(), &twin.own_name());
        twin
    }
}

fn whole_path(path: impl AsRef<Path>) -> PathBuf {
    path.as_ref().canonicalize().unwrap()
}

/// Copies what is in `from` into `to`. The files by which git finds another folder get the new
/// name in place of the old one.
fn copy_without_links(from: &Path, to: &Path, old: &str, new: &str) {
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let (kind, to) = (entry.file_type().unwrap(), to.join(entry.file_name()));
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            std::fs::create_dir(&to).unwrap();
            copy_without_links(&entry.path(), &to, old, new);
            continue;
        }
        std::fs::copy(entry.path(), &to).unwrap();
        let name = entry.file_name();
        if [".git", "gitdir", "config"].iter().any(|one| name == *one) {
            let text = std::fs::read_to_string(&to).unwrap();
            std::fs::write(&to, text.replace(old, new)).unwrap();
        }
    }
}

/// What a refusal leaves as it is in the checkout `folder`, with `rev` as git reads it.
async fn held(folder: &str, rev: &str) -> Vec<String> {
    let asked: [&[&str]; 5] = [
        &["rev-parse", rev],
        &["symbolic-ref", "--quiet", "HEAD"],
        &["ls-files", "-s"],
        &["status", "--porcelain=v2", "--untracked-files=all"],
        &["stash", "list"],
    ];
    let mut held = Vec::new();
    for args in asked {
        let out = run_git_raw(Some(folder), args, TEST_GIT_HANG_GUARD).await;
        held.push(out.unwrap().stdout_lossy());
    }
    held
}

fn names_below(folder: &Path) -> Vec<String> {
    let mut names = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type().unwrap().is_dir() {
            let below = names_below(&entry.path()).into_iter();
            names.extend(below.map(|deeper| format!("{name}/{deeper}")));
        }
        names.push(name);
    }
    names.sort();
    names
}

// Switching.

async fn switch_branch(shape: Shape) {
    let b = Bench::new().await;
    b.other(shape).await;
    b.block(shape).await;
    b.refused("Switch", switch_to_other).await;
}

async fn switch_to_other(b: &Bench) -> AppResult<()> {
    branches::git_checkout_branch_core(&b.state, b.repo.clone(), "other".into()).await
}

#[tokio::test]
async fn switching_branches_to_a_file_where_the_junction_is() {
    switch_branch(Shape::File).await;
}

#[tokio::test]
async fn switching_branches_to_a_folder_where_the_junction_is() {
    switch_branch(Shape::Folder).await;
}

#[tokio::test]
async fn switching_branches_to_a_file_where_a_folder_holds_the_junction() {
    switch_branch(Shape::Nested).await;
}

#[tokio::test]
async fn switching_branches_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.ignored_elsewhere().await;
    let answer = branches::git_checkout_branch_core(&b.state, b.repo.clone(), "other".into()).await;
    answer.unwrap();
    b.assert_moved_past_the_folder();
}

#[tokio::test]
async fn switching_branches_with_two_junctions_in_the_way() {
    let b = Bench::new().await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    Shape::File.put(&b.repo);
    Shape::Nested.put(&b.repo);
    commit(&b.repo, "other").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    b.ignore(&b.repo, "box\nnode_modules").await;
    b.link(&b.repo, "node_modules");
    b.link(&b.repo, "box/away");
    let said = switch_to_other(&b).await.unwrap_err().to_string();
    assert!(said.contains(" Also in the way: box/away."), "{said}");
    b.refused("Switch", switch_to_other).await;
}

#[tokio::test]
async fn switching_branches_past_a_junction_git_tracks_files_through_works() {
    let b = Bench::new().await;
    write(&b.repo, "away/kept.txt", "kept\n");
    write(&b.repo, "away/sub/deep.txt", "deep\n");
    commit(&b.repo, "away").await;
    b.other(Shape::File).await;
    std::fs::remove_dir_all(Path::new(&b.repo).join("away")).unwrap();
    b.link(&b.repo, "away");
    switch_to_other(&b).await.unwrap();
    b.assert_untouched("");
    assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
}

#[tokio::test]
async fn switching_to_a_branch_git_makes_from_a_remotes_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("other", Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Switch", switch_to_other).await;
}

#[tokio::test]
async fn switching_without_a_guess_never_looks_at_a_remotes_branch() {
    let b = Bench::new().await;
    b.origin("other", Shape::File).await;
    b.block(Shape::File).await;
    let before = held(&b.repo, "HEAD").await;
    let (repo, name) = (b.repo.clone(), "other".to_string());
    let answer = autostash::switch_autostash(&b.state, repo, name, None, false, true).await;
    let expected = branches::no_longer_local("other").to_string();
    assert_eq!(answer.unwrap_err().to_string(), expected);
    let mut is_refused = Vec::new();
    for no_guess in [true, false] {
        let answer = refuse_switch(&b.repo, "Switch", "other", no_guess, false).await;
        is_refused.push(answer.is_err());
    }
    assert_eq!(is_refused, [false, true]);
    assert_eq!(held(&b.repo, "HEAD").await, before);
}

#[tokio::test]
async fn checking_out_a_commit_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let tip = b.other(Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Checkout", async |b| {
        ops::git_checkout_commit_core(&b.state, b.repo.clone(), tip.clone()).await
    })
    .await;
}

#[tokio::test]
async fn checking_out_a_remote_branch_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("other", Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Checkout", async |b| {
        let (repo, origin) = (b.repo.clone(), "origin".to_string());
        branches::git_checkout_remote_branch_core(&b.state, repo, origin, "other".into()).await
    })
    .await;
}

async fn create_at_other(b: &Bench, checkout: bool, no_track: bool) -> AppResult<()> {
    let (repo, start) = (b.repo.clone(), Some("other".to_string()));
    branches::git_create_branch_core(&b.state, repo, "new".into(), checkout, start, no_track).await
}

#[tokio::test]
async fn creating_a_branch_at_a_commit_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Checkout", async |b| create_at_other(b, true, true).await)
        .await;
}

#[tokio::test]
async fn creating_a_tracking_branch_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Checkout", async |b| create_at_other(b, true, false).await)
        .await;
}

/// The one merge base of `main` and `side` has the file that the junction is in the way of, and
/// neither of the last two commits of `main` has.
async fn past_the_merge_base() -> Bench {
    let b = Bench::new().await;
    Shape::File.put(&b.repo);
    commit(&b.repo, "adds").await;
    run(&b.repo, &["switch", "-qc", "side"]).await;
    write(&b.repo, "side.txt", "side\n");
    commit(&b.repo, "side").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    run(&b.repo, &["rm", "-q", "node_modules"]).await;
    commit(&b.repo, "deletes").await;
    b.own_commit().await;
    b.block(Shape::File).await;
    b
}

#[tokio::test]
async fn creating_a_branch_at_a_merge_base_with_a_file_where_the_junction_is() {
    let b = past_the_merge_base().await;
    b.refused("Checkout", async |b| {
        let (repo, start) = (b.repo.clone(), Some("main...side".to_string()));
        branches::git_create_branch_core(&b.state, repo, "new".into(), true, start, true).await
    })
    .await;
    assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
}

#[tokio::test]
async fn moving_commits_onto_a_merge_base_with_a_file_where_the_junction_is() {
    let b = past_the_merge_base().await;
    b.refused("Rebase", async |b| {
        ops::rebase_onto(&b.state, &b.repo, "main...side", "main~1").await
    })
    .await;
    assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
}

#[tokio::test]
async fn creating_a_branch_without_checking_it_out_works() {
    let b = Bench::new().await;
    let tip = b.other(Shape::File).await;
    b.block(Shape::File).await;
    create_at_other(&b, false, true).await.unwrap();
    b.assert_untouched("");
    assert_eq!(run(&b.repo, &["rev-parse", "new"]).await, tip);
    assert!(is_there(&Path::new(&b.repo).join("node_modules/kept.txt")));
}

async fn switch_with_a_stash(b: &Bench) -> AppResult<autostash::AutostashOutcome> {
    let (repo, name) = (b.repo.clone(), "other".to_string());
    autostash::switch_autostash(&b.state, repo, name, None, true, false).await
}

#[tokio::test]
async fn switching_with_a_stash_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.edit();
    b.block(Shape::File).await;
    b.refused("Switch", switch_with_a_stash).await;
}

#[tokio::test]
async fn switching_with_a_stash_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    b.replaced_x().await;
    run(&b.repo, &["branch", "other"]).await;
    b.refused("Switch", switch_with_a_stash).await;
}

#[tokio::test]
async fn switching_with_a_stash_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.edit();
    b.ignored_elsewhere().await;
    switch_with_a_stash(&b).await.unwrap();
    b.assert_moved_past_the_folder();
    assert_eq!(read(&b.repo, "f.txt"), "edited\n");
}

#[tokio::test]
async fn switching_with_a_stash_to_a_remotes_branch_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("other", Shape::File).await;
    b.edit();
    b.block(Shape::File).await;
    b.refused("Switch", async |b| {
        let (repo, name, origin) = (b.repo.clone(), "other".into(), Some("origin".into()));
        autostash::switch_autostash(&b.state, repo, name, origin, true, false).await
    })
    .await;
}

// Merging and pulling.

async fn merge(shape: Shape) {
    let b = Bench::new().await;
    b.other(shape).await;
    b.own_commit().await;
    b.block(shape).await;
    b.refused("Merge", merge_other).await;
}

async fn merge_other(b: &Bench) -> AppResult<()> {
    let (repo, name) = (b.repo.clone(), "other".to_string());
    ops::git_merge_core(&b.state, repo, name, false, false, "default".into()).await
}

async fn merge_other_with_a_stash(b: &Bench) -> AppResult<autostash::AutostashOutcome> {
    autostash::git_merge_autostash_core(&b.state, b.repo.clone(), "other".into()).await
}

#[tokio::test]
async fn merging_a_file_where_the_junction_is() {
    merge(Shape::File).await;
}

#[tokio::test]
async fn merging_a_folder_where_the_junction_is() {
    merge(Shape::Folder).await;
}

#[tokio::test]
async fn merging_a_file_where_a_folder_holds_the_junction() {
    merge(Shape::Nested).await;
}

#[tokio::test]
async fn merging_with_a_stash_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.own_commit().await;
    b.edit();
    b.block(Shape::File).await;
    b.refused("Merge", merge_other_with_a_stash).await;
}

#[tokio::test]
async fn merging_past_an_ignored_folder_elsewhere_works() {
    for stashes in [false, true] {
        let b = Bench::new().await;
        b.other(Shape::File).await;
        b.own_commit().await;
        b.ignored_elsewhere().await;
        if stashes {
            b.edit();
            merge_other_with_a_stash(&b).await.unwrap();
            assert_eq!(read(&b.repo, "f.txt"), "edited\n");
        } else {
            merge_other(&b).await.unwrap();
        }
        b.assert_moved_past_the_folder();
    }
}

/// `setting` is on, and git's own stash is the one step that writes where the junction is.
/// `is_contained`: `main` has all of `other`.
async fn with_gits_own_stash(setting: &str, is_contained: bool) -> Bench {
    let b = Bench::new().await;
    run(&b.repo, &["config", setting, "true"]).await;
    run(&b.repo, &["branch", "other"]).await;
    if !is_contained {
        run(&b.repo, &["switch", "-q", "other"]).await;
        b.own_commit().await;
        run(&b.repo, &["switch", "-q", "main"]).await;
    }
    b.replaced_x().await;
    b
}

#[tokio::test]
async fn merging_with_gits_own_stash_over_a_folder_that_holds_the_junction() {
    let b = with_gits_own_stash("merge.autoStash", false).await;
    b.refused("Merge", merge_other).await;
    let b = with_gits_own_stash("merge.autoStash", false).await;
    b.refused("Update", async |b| update_from_other(b, "main").await)
        .await;
    // Git stashes nothing for a merge that has nothing to do.
    let b = with_gits_own_stash("merge.autoStash", true).await;
    merge_other(&b).await.unwrap();
    b.assert_untouched("merged");
    b.assert_untouched(update_from_other(&b, "main").await.unwrap());
}

/// The app's stash comes first, whatever there is to merge.
#[tokio::test]
async fn merging_with_a_stash_over_a_folder_that_holds_the_junction() {
    for is_contained in [false, true] {
        let b = with_gits_own_stash("merge.autoStash", is_contained).await;
        b.refused("Merge", merge_other_with_a_stash).await;
    }
    let b = with_gits_own_stash("merge.autoStash", true).await;
    run(&b.repo, &["branch", "-qD", "other"]).await;
    b.refused("Merge", merge_other_with_a_stash).await;
}

/// `main` behind its upstream, and ahead of it too unless `mode` can only fast-forward.
async fn behind_upstream(mode: &str) -> Bench {
    let b = Bench::new().await;
    b.origin("main", Shape::File).await;
    if mode != "ff-only" {
        b.own_commit().await;
    }
    b
}

async fn pull(mode: &str) {
    let b = behind_upstream(mode).await;
    b.block(Shape::File).await;
    refused_pull(&b, mode, false).await;
}

/// Pulls, the changes stashed around it when `stashes`.
async fn pull_in(b: &Bench, mode: &str, stashes: bool) -> AppResult<()> {
    let (repo, mode) = (b.repo.clone(), mode.to_string());
    if !stashes {
        return remote::git_pull_core(&b.state, repo, mode).await;
    }
    let outcome = autostash::git_pull_autostash_core(&b.state, repo, mode).await?;
    println!("settled: {outcome:?}");
    Ok(())
}

async fn refused_pull(b: &Bench, mode: &str, stashes: bool) {
    println!("{mode}, stashes: {stashes}");
    b.refused("Pull", async |b| pull_in(b, mode, stashes).await)
        .await;
}

#[tokio::test]
async fn pulling_by_fast_forward_a_file_where_the_junction_is() {
    pull("ff-only").await;
}

#[tokio::test]
async fn pulling_by_merge_a_file_where_the_junction_is() {
    pull("merge").await;
}

#[tokio::test]
async fn pulling_by_rebase_a_file_where_the_junction_is() {
    pull("rebase").await;
}

async fn pull_with_a_stash(mode: &str) {
    let b = behind_upstream(mode).await;
    b.edit();
    b.block(Shape::File).await;
    refused_pull(&b, mode, true).await;
}

#[tokio::test]
async fn pulling_by_merge_with_a_stash_a_file_where_the_junction_is() {
    pull_with_a_stash("merge").await;
}

#[tokio::test]
async fn pulling_by_rebase_with_a_stash_a_file_where_the_junction_is() {
    pull_with_a_stash("rebase").await;
}

#[tokio::test]
async fn updating_the_current_branch_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.own_commit().await;
    b.block(Shape::File).await;
    b.refused("Update", async |b| update_from_other(b, "main").await)
        .await;
}

async fn update_from_other(b: &Bench, branch: &str) -> AppResult<String> {
    let none = HashSet::new();
    let done = branches::update_branch_from(&b.state, &b.repo, branch, "other", &none, None);
    Ok(done.await?.outcome)
}

/// Its update leaves a marker, so no other test uses the name.
const HELD: &str = "held-over-a-junction";

// The guard of the marker root spans the awaits:it keeps the process-wide override in place.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn updating_a_branch_held_elsewhere_with_a_file_where_the_junction_is() {
    let _serialized = update_marker::test_root_lock();
    for is_ahead in [false, true] {
        let b = Bench::new().await;
        let _override = update_marker::TestRootOverride::set(b.dir.path());
        b.other(Shape::File).await;
        let wt = b.worktree(HELD).await;
        if is_ahead {
            write(&wt, "mine.txt", "mine\n");
            commit(&wt, "mine").await;
        }
        b.block_in(&wt, Shape::File).await;
        b.refused_in("wt", "Update", async |b| update_from_other(b, HELD).await)
            .await;
    }
}

#[tokio::test]
async fn updating_a_branch_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.own_commit().await;
    b.ignored_elsewhere().await;
    update_from_other(&b, "main").await.unwrap();
    b.assert_moved_past_the_folder();
}

/// A pull that the app's own guard leaves to bare `git pull`: its fetch would write a branch.
async fn left_to_git(b: &Bench) {
    let copies = "refs/heads/main:refs/heads/copy";
    run(&b.repo, &["config", "--add", "remote.origin.fetch", copies]).await;
}

#[tokio::test]
async fn a_bare_pull_of_a_file_where_the_junction_is() {
    for mode in ["ff-only", "merge", "rebase"] {
        for stashes in [false, true] {
            let b = behind_upstream(mode).await;
            left_to_git(&b).await;
            if stashes {
                b.edit();
            }
            b.block(Shape::File).await;
            refused_pull(&b, mode, stashes).await;
        }
    }
}

/// The upstream has nothing new, and the file comes with the second branch of the merge.
#[tokio::test]
async fn a_bare_pull_of_two_branches_with_a_file_where_the_junction_is() {
    for stashes in [false, true] {
        let b = Bench::new().await;
        b.origin("feat", Shape::File).await;
        let second = ["config", "--add", "branch.main.merge", "refs/heads/feat"];
        run(&b.repo, &second).await;
        if stashes {
            b.edit();
        }
        b.block(Shape::File).await;
        refused_pull(&b, "merge", stashes).await;
    }
}

#[tokio::test]
async fn pulling_past_an_ignored_folder_elsewhere_works() {
    for mode in ["merge", "rebase"] {
        for is_left_to_git in [false, true] {
            for stashes in [false, true] {
                let b = behind_upstream(mode).await;
                if is_left_to_git {
                    left_to_git(&b).await;
                }
                if stashes {
                    b.edit();
                }
                b.ignored_elsewhere().await;
                pull_in(&b, mode, stashes).await.unwrap();
                b.assert_moved_past_the_folder();
                let text = if stashes { "edited\n" } else { "base\n" };
                assert_eq!(read(&b.repo, "f.txt"), text);
            }
        }
    }
}

/// With `submodule.recurse` the merge is the app's own, of what its one fetch brought.
#[tokio::test]
async fn pulling_with_recursion_on_a_file_where_the_junction_is() {
    for mode in ["ff-only", "merge"] {
        for stashes in [false, true] {
            let b = behind_upstream(mode).await;
            run(&b.repo, &["config", "submodule.recurse", "true"]).await;
            if stashes {
                b.edit();
            }
            b.block(Shape::File).await;
            refused_pull(&b, mode, stashes).await;
        }
    }
}

/// `main` as its upstream has it, the tracked file `x` replaced by a folder that holds the
/// junction, and git's own stash on in both modes.
async fn folder_for_x_with_an_upstream(recurses: bool) -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    b.origin("feat", Shape::File).await;
    run(&b.repo, &["config", "pull.autoStash", "true"]).await;
    if recurses {
        run(&b.repo, &["config", "submodule.recurse", "true"]).await;
    }
    b.folder_for_x(&b.repo).await;
    b
}

#[tokio::test]
async fn pulling_nothing_over_a_folder_that_holds_the_junction() {
    for recurses in [false, true] {
        for mode in ["ff-only", "merge"] {
            // Git stashes nothing for a merge that has nothing to do.
            let b = folder_for_x_with_an_upstream(recurses).await;
            pull_in(&b, mode, false).await.unwrap();
            b.assert_untouched(mode);
            refused_pull(&b, mode, true).await;
        }
        for stashes in [false, true] {
            let b = folder_for_x_with_an_upstream(recurses).await;
            refused_pull(&b, "rebase", stashes).await;
        }
    }
    let b = folder_for_x_with_an_upstream(false).await;
    left_to_git(&b).await;
    pull_in(&b, "merge", false).await.unwrap();
    b.assert_untouched("a bare pull");
    refused_pull(&b, "rebase", false).await;
}

/// `sub` stands before the commit that `main` records for it, which has a file where the junction
/// in it is, and nothing upstream touches it. A pull is left to bare `git pull`.
async fn submodule_off_its_commit(is_incoming: bool) -> (Bench, String) {
    let b = Bench::new().await;
    let tip = b.submodule().await;
    b.record(&b.repo, "sub", &tip).await;
    run(&b.repo, &["commit", "-qm", "sub moves"]).await;
    b.origin("feat", Shape::File).await;
    if is_incoming {
        let up = b.beside("up");
        run(&up, &["switch", "-q", "main"]).await;
        write(&up, "new.txt", "new\n");
        run(&up, &["add", "new.txt"]).await;
        run(&up, &["commit", "-qm", "new"]).await;
    }
    left_to_git(&b).await;
    (b, tip)
}

/// With `submodule.recurse` on, git ends its own pull by setting every submodule.
#[tokio::test]
async fn a_bare_pull_with_a_junction_in_a_submodule_it_doesnt_touch() {
    for (mode, stashes, is_incoming) in [
        ("ff-only", false, true),
        ("merge", false, false),
        ("merge", true, true),
        ("rebase", false, true),
        ("rebase", true, false),
    ] {
        println!("{mode}, stashes: {stashes}, incoming: {is_incoming}");
        let (b, tip) = submodule_off_its_commit(is_incoming).await;
        run(&b.repo, &["config", "submodule.recurse", "true"]).await;
        if stashes {
            b.edit();
        }
        refused_update(&b, "repo/sub", async |b| {
            let answer = pull_in(b, mode, stashes).await;
            if let Err(e) = &answer {
                let lead =
                    "Nothing was pulled, because a pull here also updates every submodule.\n";
                assert!(e.to_string().starts_with(lead), "{e}");
            }
            answer
        })
        .await;
        // The second call found no junction, and pulled.
        assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
        assert_eq!(is_there(&Path::new(&b.repo).join("new.txt")), is_incoming);
    }
}

#[tokio::test]
async fn a_bare_pull_with_submodules_and_nothing_in_the_way_works() {
    for (recurses, stashes) in [(false, false), (true, false), (true, true)] {
        let (b, tip) = submodule_off_its_commit(true).await;
        let before = run(&b.sub(), &["rev-parse", "HEAD"]).await;
        if recurses {
            run(&b.repo, &["config", "submodule.recurse", "true"]).await;
            std::fs::remove_dir(Path::new(&b.sub()).join("node_modules")).unwrap();
        }
        if stashes {
            b.edit();
        }
        pull_in(&b, "merge", stashes).await.unwrap();
        b.assert_untouched("");
        assert_eq!(read(&b.repo, "new.txt"), "new\n");
        // Without the setting git leaves the submodule, and the junction in it, as they are.
        let now = run(&b.sub(), &["rev-parse", "HEAD"]).await;
        assert_eq!(now, if recurses { tip } else { before });
    }
}

#[tokio::test]
async fn pulling_a_commit_with_gits_own_stash_over_a_folder_that_holds_the_junction() {
    for recurses in [false, true] {
        let b = folder_for_x_with_an_upstream(recurses).await;
        let up = b.beside("up");
        run(&up, &["switch", "-q", "main"]).await;
        write(&up, "new.txt", "new\n");
        commit(&up, "new").await;
        refused_pull(&b, "merge", false).await;
    }
}

#[tokio::test]
async fn pulling_without_an_upstream_gets_gits_own_answer() {
    let b = Bench::new().await;
    b.origin("feat", Shape::File).await;
    b.block(Shape::File).await;
    run(&b.repo, &["switch", "-qc", "lone"]).await;
    for mode in ["ff-only", "merge", "rebase"] {
        let said = pull_in(&b, mode, false).await.unwrap_err().to_string();
        assert!(said.contains("no tracking information"), "{mode}: {said}");
    }
    b.assert_untouched("");
}

/// The pull itself would move the submodule, to a commit with a file where the junction in it is.
#[tokio::test]
async fn pulling_a_submodule_commit_with_a_file_where_the_junction_is() {
    for (mode, stashes) in [
        ("ff-only", false),
        ("merge", true),
        ("merge", false),
        ("rebase", false),
        ("rebase", true),
    ] {
        let b = Bench::new().await;
        let tip = b.submodule().await;
        b.origin("feat", Shape::File).await;
        let up = b.beside("up");
        run(&up, &["switch", "-q", "main"]).await;
        let recorded = format!("160000,{tip},sub");
        run(&up, &["update-index", "--cacheinfo", &recorded]).await;
        run(&up, &["commit", "-qm", "moves sub"]).await;
        run(&b.repo, &["config", "submodule.recurse", "true"]).await;
        if stashes {
            b.edit();
        }
        refused_pull(&b, mode, stashes).await;
        assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
    }
}

/// `decision` is the user's answer to a pull by rebase that asked.
async fn pull_as_decided(b: &Bench, decision: &str, stashes: bool) -> AppResult<()> {
    let onto = run(&b.repo, &["rev-parse", "origin/main"]).await;
    let fork = run(&b.repo, &["merge-base", "origin/main", "HEAD"]).await;
    let tip = run(&b.repo, &["rev-parse", "HEAD"]).await;
    let (state, repo, branch) = (&b.state, b.repo.clone(), "main".to_string());
    let (keep, decision) = (onto.clone(), decision.to_string());
    if !stashes {
        return pull_guard::git_pull_rebase_decided_core(
            state, repo, branch, decision, onto, keep, fork, tip,
        )
        .await;
    }
    let outcome = pull_guard::git_pull_rebase_decided_autostash_core(
        state, repo, branch, decision, onto, keep, fork, tip,
    )
    .await?;
    println!("settled: {outcome:?}");
    Ok(())
}

#[tokio::test]
async fn pulling_as_decided_a_file_where_the_junction_is() {
    for decision in ["keep", "drop"] {
        for stashes in [false, true] {
            let b = behind_upstream("rebase").await;
            if stashes {
                b.edit();
            }
            b.block(Shape::File).await;
            b.refused("Pull", async |b| {
                pull_as_decided(b, decision, stashes).await
            })
            .await;
        }
    }
}

async fn merge_the_local_pull_request(b: &Bench) -> AppResult<String> {
    let tip = run(&b.repo, &["rev-parse", "other"]).await;
    let root = b.dir.path().join("resolve");
    let done = ops::merge_local_pr(
        &b.state, &b.repo, "main", "other", "", "merge", &tip, None, &root,
    );
    Ok(done.await?.status)
}

#[tokio::test]
async fn merging_a_local_pull_request_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Fast-forward", merge_the_local_pull_request)
        .await;
}

#[tokio::test]
async fn merging_a_local_pull_request_whose_base_is_elsewhere_over_a_junction() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    run(&b.repo, &["switch", "-qc", "work"]).await;
    let wt = b.beside("wt");
    run(&b.repo, &["worktree", "add", "-q", &wt, "main"]).await;
    b.block_in(&wt, Shape::File).await;
    b.refused_in("wt", "Fast-forward", merge_the_local_pull_request)
        .await;
}

#[tokio::test]
async fn merging_a_local_pull_request_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.ignored_elsewhere().await;
    merge_the_local_pull_request(&b).await.unwrap();
    b.assert_moved_past_the_folder();
}

// Replaying commits.

async fn rebase(shape: Shape) {
    let b = Bench::new().await;
    b.other(shape).await;
    b.own_commit().await;
    b.block(shape).await;
    b.refused("Rebase", rebase_onto_other).await;
}

async fn rebase_onto_other(b: &Bench) -> AppResult<()> {
    ops::git_rebase_core(&b.state, b.repo.clone(), "other".into(), None).await
}

#[tokio::test]
async fn rebasing_onto_a_pinned_commit_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let onto_tip = b.other(Shape::File).await;
    let head_tip = b.own_commit().await;
    b.block(Shape::File).await;
    let pin = ops::RebasePin {
        head_branch: Some("main".into()),
        head_tip,
        onto_tip,
    };
    b.refused("Rebase", async |b| {
        ops::git_rebase_core(&b.state, b.repo.clone(), "other".into(), Some(pin.clone())).await
    })
    .await;
}

#[tokio::test]
async fn moving_commits_onto_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    run(&b.repo, &["branch", "old-base"]).await;
    b.own_commit().await;
    b.block(Shape::File).await;
    b.refused("Rebase", async |b| {
        ops::rebase_onto(&b.state, &b.repo, "other", "old-base").await
    })
    .await;
}

#[tokio::test]
async fn gits_own_stash_is_looked_at_only_when_git_makes_one() {
    let b = Bench::new().await;
    run(&b.repo, &["branch", "old"]).await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    run(&b.repo, &["switch", "-qc", "new"]).await;
    b.own_commit().await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    b.folder_for_x(&b.repo).await;
    let merge = |from| Writes::Merge {
        from,
        ff: Ff::Unsaid,
        recurses: false,
    };
    let to_old = Writes::Move {
        to: "old",
        recurses: false,
    };
    let (new, old) = ([merge("new")], [merge("old")]);
    let moved = [to_old, merge("main")];
    let (merging, rebasing, pulling) = ("merge.autoStash", "rebase.autoStash", "pull.autoStash");
    let on = |key| (key, "true");
    let of_main = |options| ("branch.main.mergeoptions", options);
    let of_new = ("branch.new.mergeoptions", "--autostash");
    for (settings, own, writes, is_refused) in [
        (&[][..], OwnStash::Merge, &new[..], false),
        (&[on(merging)], OwnStash::Merge, &new, true),
        (&[on(merging)], OwnStash::Merge, &old, false),
        // Contained in HEAD, and not in the branch that is switched to first.
        (&[on(merging)], OwnStash::Merge, &moved, true),
        (&[on(rebasing)], OwnStash::Merge, &new, false),
        (&[of_main("--autostash")], OwnStash::Merge, &new, true),
        (&[of_main("--no-ff --autos")], OwnStash::Merge, &new, true),
        (&[of_main("--autostash")], OwnStash::Merge, &old, false),
        (&[of_new], OwnStash::Merge, &new, false),
        (
            &[of_main("--no-autostash"), on(merging)],
            OwnStash::Merge,
            &new,
            false,
        ),
        // Git dies over that one, and here the next setting counts.
        (
            &[of_main("--autostash --bogus")],
            OwnStash::Merge,
            &new,
            false,
        ),
        (&[of_main("--autostash")], OwnStash::PullMerge, &new, true),
        (
            &[(pulling, "false"), of_main("--autostash")],
            OwnStash::PullMerge,
            &new,
            false,
        ),
        (&[of_main("--autostash")], OwnStash::PullRebase, &[], false),
        (&[on(merging)], OwnStash::PullMerge, &new, true),
        (&[on(pulling)], OwnStash::PullMerge, &new, true),
        (&[on(pulling)], OwnStash::PullMerge, &old, false),
        (
            &[(pulling, "false"), on(merging)],
            OwnStash::PullMerge,
            &new,
            false,
        ),
        (&[on(pulling)], OwnStash::PullRebase, &[], true),
        (&[on(rebasing)], OwnStash::PullRebase, &[], true),
        (
            &[(pulling, "false"), on(rebasing)],
            OwnStash::PullRebase,
            &[],
            false,
        ),
    ] {
        for (key, value) in settings {
            run(&b.repo, &["config", key, value]).await;
        }
        let answer = refuse_stashing(&b.repo, "Pull", writes, own).await;
        assert_eq!(answer.is_err(), is_refused, "{settings:?} {own:?}");
        for (key, _) in settings {
            run(&b.repo, &["config", "--unset", key]).await;
        }
    }
    b.assert_untouched("");
}

/// Git's own stash is the one step here that writes where the junction is.
#[tokio::test]
async fn rebasing_with_gits_own_stash_over_a_folder_that_holds_the_junction() {
    for is_contained in [false, true] {
        let b = Bench::new().await;
        run(&b.repo, &["config", "rebase.autoStash", "true"]).await;
        run(&b.repo, &["branch", "other"]).await;
        if !is_contained {
            run(&b.repo, &["switch", "-q", "other"]).await;
            b.own_commit().await;
            run(&b.repo, &["switch", "-q", "main"]).await;
        }
        b.replaced_x().await;
        b.refused("Rebase", rebase_onto_other).await;
    }
}

#[tokio::test]
async fn rebasing_onto_a_file_where_the_junction_is() {
    rebase(Shape::File).await;
}

#[tokio::test]
async fn rebasing_onto_a_folder_where_the_junction_is() {
    rebase(Shape::Folder).await;
}

#[tokio::test]
async fn rebasing_onto_a_file_where_a_folder_holds_the_junction() {
    rebase(Shape::Nested).await;
}

#[tokio::test]
async fn rebasing_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    b.own_commit().await;
    b.ignored_elsewhere().await;
    let answer = ops::git_rebase_core(&b.state, b.repo.clone(), "other".into(), None).await;
    answer.unwrap();
    b.assert_moved_past_the_folder();
}

#[tokio::test]
async fn rebasing_with_a_stash_onto_a_file_where_the_junction_is() {
    for is_pinned in [false, true] {
        println!("pinned: {is_pinned}");
        let b = Bench::new().await;
        let onto_tip = b.other(Shape::File).await;
        let head_tip = b.own_commit().await;
        b.edit();
        b.block(Shape::File).await;
        let pin = is_pinned.then(|| ops::RebasePin {
            head_branch: Some("main".into()),
            head_tip,
            onto_tip,
        });
        b.refused("Rebase", async |b| {
            let (repo, name) = (b.repo.clone(), "other".to_string());
            autostash::git_rebase_autostash_core(&b.state, repo, name, pin.clone()).await
        })
        .await;
    }
}

#[tokio::test]
async fn moving_commits_with_a_stash_onto_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    run(&b.repo, &["branch", "old-base"]).await;
    b.own_commit().await;
    b.edit();
    b.block(Shape::File).await;
    b.refused("Rebase", async |b| {
        let (repo, onto, from) = (b.repo.clone(), "other".into(), "old-base".into());
        autostash::git_rebase_onto_autostash_core(&b.state, repo, onto, from).await
    })
    .await;
}

/// Each branch is asked for once for the look, and again for the rebase: the stash between them can
/// change what a name means.
#[tokio::test]
async fn rebasing_with_a_stash_asks_what_a_branch_is_for_the_look_and_the_run() {
    for is_part in [false, true] {
        let b = Bench::new().await;
        run(&b.repo, &["branch", "old-base"]).await;
        b.other(Shape::File).await;
        b.own_commit().await;
        b.edit();
        let (repo, onto) = (b.repo.clone(), "other".to_string());
        let rebasing = async {
            match is_part {
                false => autostash::git_rebase_autostash_core(&b.state, repo, onto, None).await,
                true => {
                    let from = "old-base".to_string();
                    autostash::git_rebase_onto_autostash_core(&b.state, repo, onto, from).await
                }
            }
        };
        let (answer, asked) = spawns_with(&["--symbolic-full-name"], || (), rebasing).await;
        let answer = answer.unwrap();
        assert!(matches!(
            answer,
            autostash::AutostashOutcome::Reapplied { .. }
        ));
        let asked: Vec<_> = asked.iter().map(|argv| argv[2].as_str()).collect();
        let once = &["other", "old-base"][..=usize::from(is_part)];
        assert_eq!(asked, [once, once].concat());
        assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
    }
}

async fn revert(shape: Shape) {
    let b = Bench::new().await;
    let (_, deletes) = b.added_and_deleted(shape).await;
    b.block(shape).await;
    b.refused("Revert", async |b| {
        ops::git_revert_core(&b.state, b.repo.clone(), deletes.clone(), None).await
    })
    .await;
}

#[tokio::test]
async fn reverting_the_deletion_of_a_file_where_the_junction_is() {
    revert(Shape::File).await;
}

#[tokio::test]
async fn reverting_the_deletion_of_a_folder_where_the_junction_is() {
    revert(Shape::Folder).await;
}

#[tokio::test]
async fn reverting_the_deletion_of_a_file_where_a_folder_holds_the_junction() {
    revert(Shape::Nested).await;
}

async fn cherry_pick(shape: Shape) {
    let b = Bench::new().await;
    let tip = b.other(shape).await;
    b.own_commit().await;
    b.block(shape).await;
    b.refused("Cherry-pick", async |b| {
        ops::git_cherry_pick_core(&b.state, b.repo.clone(), tip.clone(), None).await
    })
    .await;
}

#[tokio::test]
async fn cherry_picking_a_file_where_the_junction_is() {
    cherry_pick(Shape::File).await;
}

#[tokio::test]
async fn cherry_picking_a_folder_where_the_junction_is() {
    cherry_pick(Shape::Folder).await;
}

#[tokio::test]
async fn cherry_picking_a_file_where_a_folder_holds_the_junction() {
    cherry_pick(Shape::Nested).await;
}

#[tokio::test]
async fn cherry_picking_onto_a_branch_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.other(Shape::File).await;
    let mine = b.own_commit().await;
    b.block(Shape::File).await;
    let picked = [mine];
    b.refused("Cherry-pick", async |b| {
        let answer = ops::cherry_pick_onto(&b.state, &b.repo, &picked, "other", None).await;
        answer.map(|done| (done.applied, done.skipped))
    })
    .await;
}

/// The second parent of `merge` doesn't have the file that the first one has.
#[tokio::test]
async fn cherry_picking_a_merge_against_its_second_parent_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    run(&b.repo, &["branch", "target"]).await;
    run(&b.repo, &["switch", "-qc", "side"]).await;
    b.own_commit().await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    Shape::File.put(&b.repo);
    commit(&b.repo, "file").await;
    run(&b.repo, &["merge", "-q", "--no-ff", "-m", "merge", "side"]).await;
    let merge = run(&b.repo, &["rev-parse", "HEAD"]).await;
    run(&b.repo, &["switch", "-q", "target"]).await;
    b.block(Shape::File).await;
    b.refused("Cherry-pick", async |b| {
        ops::git_cherry_pick_core(&b.state, b.repo.clone(), merge.clone(), Some(2)).await
    })
    .await;
}

/// The commit that adds the file and the one that deletes it, `first` telling what to do with
/// the first.
fn plan(adds: String, deletes: String, first: RewriteStep) -> Vec<RewriteStep> {
    let first = RewriteStep {
        hashes: vec![adds],
        ..first
    };
    let second = RewriteStep {
        hashes: vec![deletes],
        ..Default::default()
    };
    vec![first, second]
}

#[tokio::test]
async fn rewriting_history_that_once_had_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let base = run(&b.repo, &["rev-parse", "HEAD"]).await;
    let (adds, deletes) = b.added_and_deleted(Shape::File).await;
    b.block(Shape::File).await;
    let first = RewriteStep {
        message: Some("adds it".into()),
        ..Default::default()
    };
    let steps = plan(adds, deletes, first);
    b.refused("Rewrite", async |b| {
        ops::rewrite_commits(&b.state, &b.repo, &base, &steps, &[]).await
    })
    .await;
}

#[tokio::test]
async fn rewriting_history_without_the_commits_that_had_a_file_where_the_junction_is_works() {
    for edits in [false, true] {
        println!("edits: {edits}");
        let b = Bench::new().await;
        let base = run(&b.repo, &["rev-parse", "HEAD"]).await;
        let (adds, deletes) = b.added_and_deleted(Shape::File).await;
        let mine = b.own_commit().await;
        b.block(Shape::File).await;
        let steps = vec![RewriteStep {
            hashes: vec![mine],
            ..Default::default()
        }];
        let dropped = vec![adds, deletes];
        let answer = match edits {
            true => {
                let (repo, base) = (b.repo.clone(), base.clone());
                ops::rebase_edit(&b.state, repo, base, steps, Some(dropped)).await
            }
            false => ops::rewrite_commits(&b.state, &b.repo, &base, &steps, &dropped).await,
        };
        answer.unwrap();
        b.assert_passed_over("node_modules");
        assert_eq!(run(&b.repo, &["rev-parse", "HEAD~1"]).await, base);
        assert_eq!(read(&b.repo, "mine.txt"), "mine\n");
    }
}

/// `x`, a junction on disk, is marked so that git doesn't look at it. Gives the commit before the
/// two that change one line one after the other, and these.
async fn marked_below_two_edits() -> (Bench, String, [String; 2]) {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    let base = commit(&b.repo, "x").await;
    write(&b.repo, "f.txt", "one\n");
    let one = commit(&b.repo, "one").await;
    write(&b.repo, "f.txt", "two\n");
    let two = commit(&b.repo, "two").await;
    b.link_for("x").await;
    run(&b.repo, &["update-index", "--assume-unchanged", "x"]).await;
    assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
    (b, base, [one, two])
}

/// Nothing is in the way of the commits that are kept, but the second one conflicts without the
/// first, and the way back resets `x` as well.
#[tokio::test]
async fn a_rewrite_that_conflicts_isnt_taken_back_over_a_junction() {
    let (b, base, [one, two]) = marked_below_two_edits().await;
    let steps = [RewriteStep {
        hashes: vec![two.clone()],
        ..Default::default()
    }];
    let dropped = [one];
    let answer = ops::rewrite_commits(&b.state, &b.repo, &base, &steps, &dropped).await;
    b.assert_passed_over("x");
    let said = answer.unwrap_err().to_string();
    println!("{said}");
    let lines: Vec<_> = said.lines().collect();
    assert_eq!(
        lines[..2],
        [
            "The rewrite failed and its automatic rollback also failed.".to_string(),
            format!("Your branch is left mid-rebase; its tip before this run was {two}."),
        ]
    );
    let abort = lines[2].strip_prefix("Fix what git reports below, then run git ");
    let abort = abort.and_then(|abort| abort.strip_suffix(" to restore it."));
    let link = lines[3].strip_prefix("Rollback stopped: x is a link to ");
    let (target, what) = link
        .and_then(|link| link.split_once(", and "))
        .expect(&said);
    assert_eq!(whole_path(target), whole_path(&b.behind));
    assert_eq!(
        what,
        "Git would delete everything in that folder to put its own file there."
    );
    assert_eq!(
        lines[4],
        "Delete the link itself, not the folder it leads to."
    );
    for word in ["nothing was changed", "try again"] {
        assert!(!said.to_lowercase().contains(word), "{said}");
    }
    let notes = Path::new(&b.repo).join(".git/rebase-merge");
    assert!(is_there(&notes));
    std::fs::remove_dir(Path::new(&b.repo).join("x")).unwrap();
    let abort: Vec<_> = abort.expect(&said).split(' ').collect();
    assert_eq!(abort, ["rebase", "--abort"]);
    run(&b.repo, &abort).await;
    assert!(!is_there(&notes));
    assert_eq!(run(&b.repo, &["rev-parse", "main"]).await, two);
    let now = run(&b.repo, &["symbolic-ref", "--short", "HEAD"]).await;
    assert_eq!(now, "main");
    assert_eq!(read(&b.repo, "x"), "x\n");
    b.assert_untouched("");
}

/// With an `edit` in the plan a conflict is left to the user, whose own abort looks as well.
#[tokio::test]
async fn an_edit_of_history_that_conflicts_past_a_junction_is_left_to_the_user() {
    let (b, base, [one, two]) = marked_below_two_edits().await;
    let steps = vec![RewriteStep {
        hashes: vec![two.clone()],
        edit: true,
        ..Default::default()
    }];
    let answer = ops::rebase_edit(&b.state, b.repo.clone(), base, steps, Some(vec![one])).await;
    answer.unwrap();
    b.assert_passed_over("x");
    assert!(is_there(&Path::new(&b.repo).join(".git/rebase-merge")));
    refused_paused(&b, "Abort", "rebase").await;
    assert_eq!(run(&b.repo, &["rev-parse", "main"]).await, two);
}

#[tokio::test]
async fn rewriting_history_without_a_conflict_past_a_junction_in_the_place_of_a_file_works() {
    for edits in [false, true] {
        println!("edits: {edits}");
        let (b, base, [one, two]) = marked_below_two_edits().await;
        let first = RewriteStep {
            message: Some("in other words".into()),
            ..Default::default()
        };
        let steps = plan(one, two, first);
        let answer = match edits {
            true => {
                let (repo, base) = (b.repo.clone(), base.clone());
                ops::rebase_edit(&b.state, repo, base, steps, None).await
            }
            false => ops::rewrite_commits(&b.state, &b.repo, &base, &steps, &[]).await,
        };
        answer.unwrap();
        b.assert_passed_over("x");
        let first = run(&b.repo, &["log", "-1", "--format=%s", "main~1"]).await;
        assert_eq!(first, "in other words");
        assert_eq!(read(&b.repo, "f.txt"), "two\n");
    }
}

#[tokio::test]
async fn editing_a_commit_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let base = run(&b.repo, &["rev-parse", "HEAD"]).await;
    let (adds, deletes) = b.added_and_deleted(Shape::File).await;
    b.block(Shape::File).await;
    let first = RewriteStep {
        edit: true,
        ..Default::default()
    };
    let steps = plan(adds, deletes, first);
    b.refused("Rebase", async |b| {
        let (repo, base, steps) = (b.repo.clone(), base.clone(), steps.clone());
        ops::rebase_edit(&b.state, repo, base, steps, None).await
    })
    .await;
}

// Operations that stopped, with the junction made since.

/// Asserts the refusal of the `--abort` or the `--continue` of the operation `op` that stopped.
async fn refused_paused(b: &Bench, word: &str, op: &str) {
    match word {
        "Abort" => {
            let abort = async |b: &Bench| ops::op_abort(&b.state, &b.repo, op).await;
            b.refused(word, abort).await;
        }
        _ => {
            let go_on = async |b: &Bench| ops::op_continue(&b.state, &b.repo, op, None).await;
            b.refused(word, go_on).await;
        }
    }
}

#[tokio::test]
async fn aborting_a_rebase_back_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.stopped_rebase(&[]).await;
    refused_paused(&b, "Abort", "rebase").await;
}

#[tokio::test]
async fn continuing_a_rebase_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.stopped_rebase(&[]).await;
    refused_paused(&b, "Continue", "rebase").await;
}

#[tokio::test]
async fn ending_a_rebase_by_patches_with_a_file_where_the_junction_is() {
    for word in ["Abort", "Continue"] {
        let b = Bench::new().await;
        b.stopped_rebase(&["--apply"]).await;
        refused_paused(&b, word, "rebase").await;
    }
}

/// The stash that git made itself comes back at either end, and nothing else is to come.
#[tokio::test]
async fn ending_a_rebase_whose_stash_has_a_file_where_the_junction_is() {
    for (word, backend) in [
        ("Abort", "--merge"),
        ("Continue", "--merge"),
        ("Continue", "--apply"),
    ] {
        let b = Bench::new().await;
        b.two_sides_of_f().await;
        Shape::File.put(&b.repo);
        run(&b.repo, &["add", "node_modules"]).await;
        stops(&b.repo, &["rebase", backend, "--autostash", "other"]).await;
        b.resolve().await;
        b.block(Shape::File).await;
        refused_paused(&b, word, "rebase").await;
    }
}

/// A rebase onto `other` that makes a merge of `side` again. It stopped at a commit of `side`, or
/// else at one of `main`, and then the merge still to come brings the file from `side`.
async fn stopped_rebase_of_a_merge(is_at_side: bool) -> Bench {
    let b = Bench::new().await;
    run(&b.repo, &["switch", "-qc", "side"]).await;
    match is_at_side {
        true => write(&b.repo, "f.txt", "side\n"),
        false => Shape::File.put(&b.repo),
    }
    commit(&b.repo, "side").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    match is_at_side {
        true => {
            run(&b.repo, &["switch", "-qc", "other"]).await;
            write(&b.repo, "f.txt", "other\n");
            commit(&b.repo, "other").await;
            run(&b.repo, &["switch", "-q", "main"]).await;
            b.own_commit().await;
        }
        false => b.two_sides_of_f().await,
    }
    let merge = ["merge", "-q", "--no-ff", "-m", "merge", "side"];
    run(&b.repo, &merge).await;
    stops(&b.repo, &["rebase", "--rebase-merges", "other"]).await;
    b.resolve().await;
    let todo = read(&b.repo, ".git/rebase-merge/git-rebase-todo");
    assert!(todo.contains("merge -C "), "{todo}");
    assert_eq!(todo.contains("reset "), is_at_side, "{todo}");
    b
}

#[tokio::test]
async fn continuing_a_rebase_that_makes_a_merge_again_with_a_file_where_the_junction_is() {
    let b = stopped_rebase_of_a_merge(false).await;
    b.block(Shape::File).await;
    refused_paused(&b, "Continue", "rebase").await;
}

#[tokio::test]
async fn continuing_a_rebase_that_makes_a_merge_again_past_a_junction_elsewhere_works() {
    let b = stopped_rebase_of_a_merge(true).await;
    b.block(Shape::File).await;
    let answer = ops::op_continue(&b.state, &b.repo, "rebase", None).await;
    assert_eq!(answer.unwrap(), ops::OpContinueOutcome::Completed);
    b.assert_untouched("");
    assert!(!Path::new(&b.repo).join(".git/rebase-merge").exists());
}

/// A merge of `other` that stopped, with git's own stash of a new file, and one file that the
/// merge deletes. Then `name` is a junction.
async fn stopped_merge(name: &str) -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "old", "old\n");
    commit(&b.repo, "old").await;
    b.two_sides_of_f().await;
    run(&b.repo, &["switch", "-q", "other"]).await;
    std::fs::remove_file(Path::new(&b.repo).join("old")).unwrap();
    commit(&b.repo, "deletes").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    write(&b.repo, "stashed", "stashed\n");
    run(&b.repo, &["add", "stashed"]).await;
    stops(&b.repo, &["merge", "-q", "--autostash", "other"]).await;
    b.resolve().await;
    b.ignore(&b.repo, name).await;
    b.link(&b.repo, name);
    b
}

#[tokio::test]
async fn aborting_a_merge_back_to_a_file_where_the_junction_is() {
    for name in ["old", "stashed"] {
        let b = stopped_merge(name).await;
        refused_paused(&b, "Abort", "merge").await;
    }
}

#[tokio::test]
async fn ending_a_merge_whose_stash_has_a_file_where_the_junction_is() {
    let b = stopped_merge("stashed").await;
    refused_paused(&b, "Continue", "merge").await;
    let b = stopped_merge("stashed").await;
    b.refused("Commit", commit_the_merge).await;
}

async fn commit_the_merge(b: &Bench) -> AppResult<()> {
    let (repo, title) = (b.repo.clone(), "merged".to_string());
    let answer = commit::git_commit_core(&b.state, repo, title, None, false).await;
    answer.map(|_| ())
}

#[tokio::test]
async fn ending_a_merge_past_a_junction_in_nobodys_way_works() {
    // The merge deletes `old`, which writes nothing there.
    let b = stopped_merge("old").await;
    commit_the_merge(&b).await.unwrap();
    b.assert_untouched("");
    assert_eq!(read(&b.repo, "stashed"), "stashed\n");
}

/// A `merge --squash` of `other` that stopped, with git's own stash of the new file `stashed`,
/// now resolved. Then `stashed` is a junction. Git keeps no `MERGE_HEAD` for it, so an amend
/// works.
async fn stopped_squash() -> Bench {
    stopped_squash_in(Bench::new().await).await
}

async fn stopped_squash_in(b: Bench) -> Bench {
    b.two_sides_of_f().await;
    write(&b.repo, "stashed", "stashed\n");
    run(&b.repo, &["add", "stashed"]).await;
    let squash = ["merge", "-q", "--autostash", "--squash", "other"];
    stops(&b.repo, &squash).await;
    b.resolve().await;
    b.ignore(&b.repo, "stashed").await;
    b.link(&b.repo, "stashed");
    b
}

/// The ways to commit in the open checkout that aren't the plain one.
const COMMITS: [&str; 4] = ["amend", "pinned amend", "dates", "turn"];

async fn commit_by(b: &Bench, way: &str) -> AppResult<()> {
    let (state, repo) = (&b.state, b.repo.clone());
    let head = run(&repo, &["rev-parse", "HEAD"]).await;
    let title = "again".to_string();
    match way {
        "amend" => commit::git_commit_core(state, repo, title, None, true)
            .await
            .map(|_| ()),
        "pinned amend" => {
            let (any, flags) = (commit::ExpectedRef::Any, commit::CommitFlags::default());
            commit::git_commit_core_expecting(
                state,
                repo,
                title,
                None,
                true,
                Some(head),
                any,
                flags,
            )
            .await
            .map(|_| ())
        }
        "dates" => {
            let date = CommitDate {
                epoch_seconds: 978_307_200,
                offset_minutes: 60,
            };
            ops::amend_commit_dates_core(state, &repo, &head, None, Some(date), None)
                .await
                .map(|_| ())
        }
        "turn" => {
            let taken = turn_in(b, &head).await;
            let said = serde_json::to_value(&taken.checkpoint).unwrap();
            match said["type"].as_str() {
                Some("commit") => Ok(()),
                _ => {
                    assert_eq!(said["reason"], "refused");
                    let why = said["detail"].as_str().unwrap();
                    Err(AppError::Command(why.to_string()))
                }
            }
        }
        way => panic!("{way}"),
    }
}

/// Ends a turn of an agent session whose folder is the open checkout.
async fn turn_in(b: &Bench, head: &str) -> crate::live::checkpoint::Taken {
    let of = Logged::plain(&b.repo, "main", "s1", head);
    crate::live::checkpoint::commit_worktree(&b.state, &of, head, "turn").await
}

#[tokio::test]
async fn every_commit_after_a_squash_whose_stash_has_a_file_where_the_junction_is() {
    let b = stopped_squash().await;
    b.refused("Commit", commit_the_merge).await;
    for way in COMMITS {
        println!("{way}");
        let b = stopped_squash().await;
        b.refused("Commit", async |b| commit_by(b, way).await).await;
        assert_eq!(read(&b.repo, "stashed"), "stashed\n");
    }
}

/// Git keeps that stash in the reftable, so no file tells of it.
#[tokio::test]
async fn a_commit_after_a_squash_whose_stash_is_in_a_reftable() {
    for way in ["plain"].into_iter().chain(COMMITS) {
        println!("{way}");
        let Some(b) = Bench::with_a_reftable().await else {
            eprintln!("note: this git can't make a reftable repository; skipping");
            return;
        };
        let b = stopped_squash_in(b).await;
        assert!(!is_there(&Path::new(&b.repo).join(".git/MERGE_AUTOSTASH")));
        let committing = async |b: &Bench| match way {
            "plain" => commit_the_merge(b).await,
            way => commit_by(b, way).await,
        };
        b.refused("Commit", committing).await;
        assert_eq!(read(&b.repo, "stashed"), "stashed\n");
    }
}

#[tokio::test]
async fn a_turn_that_ends_a_merge_whose_stash_has_a_file_where_the_junction_is() {
    let b = stopped_merge("stashed").await;
    let head = run(&b.repo, &["rev-parse", "HEAD"]).await;
    let taken = turn_in(&b, &head).await;
    assert_eq!(taken.changed, ["f.txt", "old"]);
    b.refused("Commit", async |b| commit_by(b, "turn").await)
        .await;
}

/// Every commit looks for the stash of a merge, by its file alone.
#[tokio::test]
async fn a_commit_without_a_stash_to_bring_back_runs_no_git_more() {
    let mut runs = Vec::new();
    for way in ["plain"].into_iter().chain(COMMITS) {
        let b = Bench::new().await;
        b.block(Shape::File).await;
        write(&b.repo, "own.txt", "own\n");
        run(&b.repo, &["add", "own.txt"]).await;
        let head = run(&b.repo, &["rev-parse", "HEAD"]).await;
        let verbs = verbs_of(async {
            match way {
                "plain" => commit_the_merge(&b).await,
                way => commit_by(&b, way).await,
            }
        })
        .await;
        assert_ne!(run(&b.repo, &["rev-parse", "HEAD"]).await, head, "{way}");
        b.assert_untouched(way);
        runs.push(format!("{way}: {verbs}"));
    }
    let expected = [
        "plain: rev-parse rev-parse rev-parse symbolic-ref rev-parse commit for-each-ref",
        "amend: rev-parse rev-parse rev-parse commit rev-parse",
        "pinned amend: rev-parse rev-parse rev-parse rev-parse commit rev-parse log log rev-parse",
        "dates: rev-parse rev-parse rev-parse rev-parse ls-files rev-parse -c rev-parse",
        // It finds the session's branch first, and looks for a join that was cut off.
        "turn: rev-parse rev-parse rev-parse for-each-ref config symbolic-ref symbolic-ref \
         for-each-ref symbolic-ref -c -c -c rev-parse -c rev-parse diff",
    ];
    assert_eq!(runs, expected);
}

#[tokio::test]
async fn aborting_what_isnt_there_gets_gits_own_answer() {
    let b = Bench::new().await;
    b.staged_through().await;
    for op in ["merge", "rebase", "cherry-pick", "revert"] {
        let answer = ops::op_abort(&b.state, &b.repo, op).await;
        let said = answer.unwrap_err().to_string();
        assert!(!said.contains(" stopped: "), "{said}");
        let answer = ops::op_continue(&b.state, &b.repo, op, None).await;
        let said = format!("{answer:?}");
        assert!(!said.contains(" stopped: "), "{said}");
    }
    b.assert_untouched("");
}

/// The first commit of the sequence deletes the file, and git goes back to before it.
#[tokio::test]
async fn aborting_a_sequence_back_to_a_file_where_the_junction_is() {
    for op in ["cherry-pick", "revert"] {
        let b = Bench::new().await;
        let ids = match op {
            "revert" => {
                write(&b.repo, "f.txt", "one\n");
                let edits = commit(&b.repo, "one").await;
                write(&b.repo, "f.txt", "two\n");
                commit(&b.repo, "two").await;
                Shape::File.put(&b.repo);
                [commit(&b.repo, "adds").await, edits]
            }
            _ => {
                Shape::File.put(&b.repo);
                commit(&b.repo, "adds").await;
                run(&b.repo, &["switch", "-qc", "other"]).await;
                run(&b.repo, &["rm", "-q", "node_modules"]).await;
                let deletes = commit(&b.repo, "deletes").await;
                write(&b.repo, "f.txt", "other\n");
                let edits = commit(&b.repo, "other").await;
                run(&b.repo, &["switch", "-q", "main"]).await;
                write(&b.repo, "f.txt", "main\n");
                commit(&b.repo, "main").await;
                [deletes, edits]
            }
        };
        let no_edit: &[&str] = match op {
            "revert" => &["--no-edit"],
            _ => &[],
        };
        stops(&b.repo, &[&[op], no_edit, &[&ids[0], &ids[1]]].concat()).await;
        b.block(Shape::File).await;
        refused_paused(&b, "Abort", op).await;
    }
}

/// One revert that conflicts, and that deletes the file.
#[tokio::test]
async fn aborting_a_revert_back_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    Shape::File.put(&b.repo);
    write(&b.repo, "f.txt", "one\n");
    let adds = commit(&b.repo, "adds").await;
    write(&b.repo, "f.txt", "two\n");
    commit(&b.repo, "two").await;
    stops(&b.repo, &["revert", "--no-edit", &adds]).await;
    b.block(Shape::File).await;
    refused_paused(&b, "Abort", "revert").await;
}

/// Against its second parent the merge still to come brings the file, against the first none.
#[tokio::test]
async fn continuing_a_cherry_pick_of_merges_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    run(&b.repo, &["branch", "target"]).await;
    let mut merges = Vec::new();
    for (side, name) in [("one", "f.txt"), ("two", "node_modules")] {
        run(&b.repo, &["branch", side]).await;
        write(&b.repo, name, "main\n");
        commit(&b.repo, name).await;
        run(&b.repo, &["switch", "-q", side]).await;
        write(&b.repo, side, "side\n");
        commit(&b.repo, side).await;
        run(&b.repo, &["switch", "-q", "main"]).await;
        run(&b.repo, &["merge", "-q", "--no-ff", "-m", "merge", side]).await;
        merges.push(run(&b.repo, &["rev-parse", "HEAD"]).await);
    }
    run(&b.repo, &["switch", "-q", "target"]).await;
    write(&b.repo, "f.txt", "target\n");
    commit(&b.repo, "target").await;
    let picks = ["cherry-pick", "-m", "2", &merges[0], &merges[1]];
    stops(&b.repo, &picks).await;
    b.resolve().await;
    b.block(Shape::File).await;
    refused_paused(&b, "Continue", "cherry-pick").await;
}

#[tokio::test]
async fn a_todo_line_that_git_cant_read_either_gets_gits_own_answer() {
    let b = Bench::new().await;
    b.stopped_rebase(&[]).await;
    let todo = Path::new(&b.repo).join(".git/rebase-merge/git-rebase-todo");
    std::fs::write(&todo, "conjure 0123456\n").unwrap();
    let before = run(&b.repo, &["rev-parse", "HEAD"]).await;
    let answer = ops::op_continue(&b.state, &b.repo, "rebase", None).await;
    let said = answer.unwrap_err().to_string();
    assert!(
        said.contains("conjure") && !said.contains("stopped:"),
        "{said}"
    );
    assert_eq!(run(&b.repo, &["rev-parse", "HEAD"]).await, before);
    b.assert_passed_over("node_modules");
}

#[tokio::test]
async fn continuing_a_rebase_past_a_comment_that_starts_with_a_letter_works() {
    let b = Bench::new().await;
    b.stopped_rebase(&[]).await;
    std::fs::remove_dir(Path::new(&b.repo).join("node_modules")).unwrap();
    run(&b.repo, &["config", "core.commentChar", "Z"]).await;
    let todo = Path::new(&b.repo).join(".git/rebase-merge/git-rebase-todo");
    let picks = std::fs::read_to_string(&todo).unwrap();
    let picks = picks.lines().filter(|line| line.starts_with("pick "));
    let picks: String = picks.map(|line| format!("{line}\n")).collect();
    assert!(!picks.is_empty());
    std::fs::write(&todo, format!("Z a comment\n{picks}")).unwrap();
    ops::op_continue(&b.state, &b.repo, "rebase", None)
        .await
        .unwrap();
    assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
    let onto = run(&b.repo, &["rev-parse", "other"]).await;
    assert_eq!(run(&b.repo, &["rev-parse", "HEAD~2"]).await, onto);
}

#[tokio::test]
async fn continuing_a_cherry_pick_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "f.txt", "other\n");
    let first = commit(&b.repo, "first").await;
    Shape::File.put(&b.repo);
    let second = commit(&b.repo, "second").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    write(&b.repo, "f.txt", "main\n");
    commit(&b.repo, "main").await;
    stops(&b.repo, &["cherry-pick", &first, &second]).await;
    b.resolve().await;
    b.block(Shape::File).await;
    refused_paused(&b, "Continue", "cherry-pick").await;
}

/// `x` is in HEAD, the step that stopped has deleted it, and the one still to come brings the same
/// `x` back.
async fn go_on_to_bring_back_x(op: &str) {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "f.txt", "other\n");
    run(&b.repo, &["rm", "-q", "x"]).await;
    let first = commit(&b.repo, "deletes").await;
    write(&b.repo, "x", "x\n");
    let second = commit(&b.repo, "brings back").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    write(&b.repo, "f.txt", "main\n");
    commit(&b.repo, "main").await;
    match op {
        "rebase" => stops(&b.repo, &["rebase", "main", "other"]).await,
        _ => stops(&b.repo, &["cherry-pick", &first, &second]).await,
    }
    b.resolve().await;
    assert_eq!(run(&b.repo, &["ls-files", "--", "x"]).await, "");
    assert_ne!(run(&b.repo, &["ls-tree", "HEAD", "x"]).await, "");
    b.ignore(&b.repo, "x").await;
    b.link(&b.repo, "x");
    refused_paused(&b, "Continue", op).await;
    assert_eq!(read(&b.repo, "x"), "x\n");
}

#[tokio::test]
async fn continuing_a_cherry_pick_that_brings_back_a_deleted_file_where_the_junction_is() {
    go_on_to_bring_back_x("cherry-pick").await;
}

#[tokio::test]
async fn continuing_a_rebase_that_brings_back_a_deleted_file_where_the_junction_is() {
    go_on_to_bring_back_x("rebase").await;
}

#[tokio::test]
async fn continuing_a_revert_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let (_, deletes) = b.added_and_deleted(Shape::File).await;
    write(&b.repo, "f.txt", "one\n");
    let edits = commit(&b.repo, "edits").await;
    write(&b.repo, "f.txt", "two\n");
    commit(&b.repo, "edits again").await;
    stops(&b.repo, &["revert", "--no-edit", &edits, &deletes]).await;
    b.resolve().await;
    b.block(Shape::File).await;
    refused_paused(&b, "Continue", "revert").await;
}

// Moves that throw work away.

async fn reset(shape: Shape) {
    let b = Bench::new().await;
    let tip = b.other(shape).await;
    b.block(shape).await;
    refused_reset(&b, &tip).await;
}

async fn refused_reset(b: &Bench, tip: &str) {
    b.refused("Reset", async |b| {
        let (repo, hard) = (b.repo.clone(), Some("hard".to_string()));
        ops::git_reset_core(&b.state, repo, tip.to_string(), hard).await
    })
    .await;
}

#[tokio::test]
async fn resetting_to_a_folder_where_a_junction_is_that_git_lists_as_new() {
    let b = Bench::new().await;
    let tip = b.other(Shape::Folder).await;
    b.link(&b.repo, "node_modules");
    refused_reset(&b, &tip).await;
}

#[tokio::test]
async fn resetting_the_index_alone_works_over_the_junction() {
    let b = Bench::new().await;
    let tip = b.other(Shape::File).await;
    b.block(Shape::File).await;
    let answer = ops::git_reset_core(&b.state, b.repo.clone(), tip.clone(), None).await;
    answer.unwrap();
    b.assert_untouched("");
    assert_eq!(run(&b.repo, &["rev-parse", "HEAD"]).await, tip);
    assert!(is_there(&Path::new(&b.repo).join("node_modules/kept.txt")));
}

#[tokio::test]
async fn resetting_to_a_file_where_the_junction_is() {
    reset(Shape::File).await;
}

#[tokio::test]
async fn resetting_to_a_folder_where_the_junction_is() {
    reset(Shape::Folder).await;
}

#[tokio::test]
async fn resetting_to_a_file_where_a_folder_holds_the_junction() {
    reset(Shape::Nested).await;
}

#[tokio::test]
async fn resetting_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    let tip = b.other(Shape::File).await;
    b.ignored_elsewhere().await;
    let hard = Some("hard".to_string());
    let answer = ops::git_reset_core(&b.state, b.repo.clone(), tip, hard).await;
    answer.unwrap();
    b.assert_moved_past_the_folder();
}

async fn discard_all(b: &Bench) -> AppResult<()> {
    let answer = ops::git_discard_all_core(&b.state, b.repo.clone()).await;
    b.assert_untouched(&answer);
    answer
}

/// Discards the files `tracked`, and the new ones `untracked`.
async fn discard(b: &Bench, tracked: &[&str], untracked: &[&str]) -> AppResult<()> {
    let all = tracked.iter().map(|path| (path, false));
    let all = all.chain(untracked.iter().map(|path| (path, true)));
    let paths = all.map(|(path, untracked)| ops::DiscardPath {
        path: path.to_string(),
        untracked,
    });
    let answer = ops::git_discard_paths_core(&b.state, b.repo.clone(), paths.collect()).await;
    b.assert_untouched(&answer);
    answer
}

async fn assert_discarded(b: &Bench, link: &str) {
    let head = run(&b.repo, &["rev-parse", "HEAD"]).await;
    assert_left(&b.repo, &head, link).await;
}

/// What the recycle bin has from the bench's own folder.
fn recycled(b: &Bench) -> Vec<String> {
    let own = whole_path(b.dir.path());
    let own = dunce::simplified(&own);
    let mut names = Vec::new();
    for item in trash::os_limited::list().unwrap() {
        if let Ok(place) = item.original_parent.join(&item.name).strip_prefix(own) {
            names.push(place.to_string_lossy().replace('\\', "/"));
        }
    }
    names.sort();
    names
}

#[tokio::test]
async fn discarding_everything_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    b.replaced_x().await;
    discard_all(&b).await.unwrap();
    assert_discarded(&b, "x/away").await;
}

#[tokio::test]
async fn discarding_everything_with_files_staged_through_the_junction() {
    let b = Bench::new().await;
    b.staged_through().await;
    discard_all(&b).await.unwrap();
    assert_discarded(&b, "away").await;
}

/// [`Bench::replaced_x`], with a second junction, `more`, that git lists as new. Gives the
/// folder that this one leads to.
async fn two_in_the_way(b: &Bench) -> PathBuf {
    b.replaced_x().await;
    let second = outside(b.dir.path(), "second");
    link_inside(b.dir.path(), &Path::new(&b.repo).join("more"), &second);
    second
}

#[tokio::test]
async fn discarding_everything_with_two_junctions_in_the_way() {
    let b = Bench::new().await;
    let second = two_in_the_way(&b).await;
    write(&b.repo, "own.txt", "own\n");
    discard_all(&b).await.unwrap();
    assert_whole(&second);
    assert_discarded(&b, "x/away").await;
    assert_discarded(&b, "more").await;
    assert_eq!(recycled(&b), ["repo/own.txt"]);
}

/// `discarding` fails over a lock that another git left, in the words it has without a junction.
/// The junctions at `links` are there again and nothing changed; without the lock it works.
async fn fail_to_discard(
    b: &Bench,
    links: &[&str],
    discarding: impl AsyncFn(&Bench) -> AppResult<()>,
) {
    let linked = |link: &&str| Path::new(&b.repo).join(link);
    let data: Vec<_> = links.iter().map(|link| link_data(&linked(link))).collect();
    let before = held(&b.repo, "HEAD").await;
    let lock = Path::new(&b.repo).join(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    let twin = b.twin();
    std::fs::create_dir_all(&twin.behind).unwrap();
    let answer = discarding(b).await;
    assert!(matches!(answer, Err(AppError::Git { .. })), "{answer:?}");
    let expected = discarding(&twin).await;
    assert_eq!(b.unplaced(&answer), twin.unplaced(&expected));
    for (link, data) in links.iter().zip(&data) {
        assert_linked(&linked(link), data);
    }
    std::fs::remove_file(lock).unwrap();
    assert_eq!(held(&b.repo, "HEAD").await, before);
    discarding(b).await.unwrap();
}

#[tokio::test]
async fn discarding_everything_that_fails_puts_both_junctions_back() {
    let b = Bench::new().await;
    let second = two_in_the_way(&b).await;
    fail_to_discard(&b, &["x/away", "more"], discard_all).await;
    assert_whole(&second);
    assert_discarded(&b, "x/away").await;
    assert_discarded(&b, "more").await;
}

#[tokio::test]
async fn discarding_everything_beside_a_file_the_recycle_bin_cant_take_puts_the_junction_back() {
    let b = Bench::new().await;
    b.replaced_x().await;
    write(&b.repo, "own.txt", "own\n");
    let link = Path::new(&b.repo).join("x/away");
    let (data, before) = (link_data(&link), held(&b.repo, "HEAD").await);
    let own = hold(Path::new(&b.repo).join("own.txt"));
    let error = discard_all(&b).await.unwrap_err();
    assert!(matches!(error, AppError::Io(_)), "{error:?}");
    drop(own);
    assert_linked(&link, &data);
    assert_eq!(held(&b.repo, "HEAD").await, before);
}

/// A junction taken out and put back would look the same after, so the git calls show that the
/// refusal comes before the look.
#[tokio::test]
async fn discarding_everything_during_a_merge_leaves_the_junction_where_it_is() {
    let b = Bench::new().await;
    b.two_sides_of_f().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    stops(&b.repo, &["merge", "other"]).await;
    b.folder_for_x(&b.repo).await;
    let link = Path::new(&b.repo).join("x/away");
    let (data, before) = (link_data(&link), held(&b.repo, "HEAD").await);
    let (answer, seen) = spawns_with(&[], || (), discard_all(&b)).await;
    let error = answer.unwrap_err().to_string();
    assert!(error.contains("while a merge is in progress"), "{error}");
    let verbs: Vec<_> = seen.iter().map(|argv| argv[0].as_str()).collect();
    assert_eq!(verbs, ["rev-parse"; 4]);
    assert_linked(&link, &data);
    assert_eq!(held(&b.repo, "HEAD").await, before);
}

#[tokio::test]
async fn discarding_everything_before_the_first_commit_takes_a_junction_out() {
    let b = Bench::new().await;
    run(&b.repo, &["switch", "-q", "--orphan", "empty"]).await;
    b.link(&b.repo, "away");
    write(&b.repo, "own.txt", "own\n");
    discard_all(&b).await.unwrap();
    assert!(!is_there(&Path::new(&b.repo).join("away")));
    assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
    assert_eq!(recycled(&b), ["repo/own.txt"]);
}

/// Git works through a junction that HEAD tracks files through, so it stays, and a new file behind
/// it is refused as ever. The junction in the way is out by then, and comes back.
#[tokio::test]
async fn discarding_everything_with_a_new_file_behind_a_junction_git_tracks_files_through() {
    let b = Bench::new().await;
    write(&b.repo, "tracked/kept.txt", "kept\n");
    commit(&b.repo, "tracked").await;
    std::fs::remove_dir_all(Path::new(&b.repo).join("tracked")).unwrap();
    b.link(&b.repo, "tracked");
    write(&b.repo, "x", "x\n");
    run(&b.repo, &["add", "x"]).await;
    run(&b.repo, &["commit", "-qm", "x"]).await;
    b.folder_for_x(&b.repo).await;
    let links = ["x/away", "tracked"].map(|link| Path::new(&b.repo).join(link));
    let data = links.each_ref().map(|link| link_data(link));
    let before = held(&b.repo, "HEAD").await;
    let error = discard_all(&b).await.unwrap_err().to_string();
    assert!(
        error.ends_with(
            "Can't discard tracked/sub/deep.txt — it's reached through a symbolic link or \
             junction. Nothing was discarded."
        ),
        "{error}"
    );
    for (link, data) in links.iter().zip(&data) {
        assert_linked(link, data);
    }
    assert_eq!(held(&b.repo, "HEAD").await, before);
}

/// Git lists such a junction itself as new, and nothing that is behind it.
#[tokio::test]
async fn discarding_everything_puts_back_a_file_behind_a_junction_git_tracks_files_through() {
    let b = Bench::new().await;
    write(&b.repo, "away/kept.txt", "kept\n");
    write(&b.repo, "away/sub/deep.txt", "deep\n");
    commit(&b.repo, "away").await;
    std::fs::remove_dir_all(Path::new(&b.repo).join("away")).unwrap();
    b.link(&b.repo, "away");
    let data = link_data(&Path::new(&b.repo).join("away"));
    write(&b.repo, "away/kept.txt", "edited\n");
    discard_all(&b).await.unwrap();
    assert_linked(&Path::new(&b.repo).join("away"), &data);
    assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
}

#[tokio::test]
async fn discarding_everything_with_a_junction_to_a_repository() {
    let b = Bench::new().await;
    let other = outside(b.dir.path(), "other");
    let folder = other.to_string_lossy().into_owned();
    run(&folder, &["init", "-q", "-b", "main"]).await;
    identify(&folder).await;
    commit(&folder, "one").await;
    let link = Path::new(&b.repo).join("away");
    link_inside(b.dir.path(), &link, &other);
    let status = ["status", "--porcelain", "--untracked-files=all"];
    assert_eq!(run(&b.repo, &status).await, "?? away/");
    discard_all(&b).await.unwrap();
    assert!(!is_there(&link));
    assert_whole(&other);
    assert_eq!(run(&folder, &["status", "--porcelain"]).await, "");
}

/// The verbs of the gits that `discarding` runs.
async fn verbs_of(discarding: impl std::future::Future<Output = AppResult<()>>) -> String {
    let (answer, seen) = spawns_with(&[], || (), discarding).await;
    answer.unwrap();
    let verbs = seen.iter().map(|argv| argv[0].as_str());
    verbs.collect::<Vec<_>>().join(" ")
}

/// Links that a package manager makes inside its own folder are in nobody's way.
#[tokio::test]
async fn discarding_without_a_junction_in_the_way_runs_nothing_but_the_look() {
    for all in [true, false] {
        let b = Bench::new().await;
        b.ignore(&b.repo, "node_modules").await;
        write(&b.repo, "node_modules/.pnpm/a/index.js", "own\n");
        let modules = Path::new(&b.repo).join("node_modules");
        let (link, target) = (modules.join("a"), modules.join(".pnpm/a"));
        let data = link_inside(b.dir.path(), &link, &target);
        b.edit();
        write(&b.repo, "own.txt", "own\n");
        let verbs = match all {
            true => verbs_of(discard_all(&b)).await,
            false => verbs_of(discard(&b, &["f.txt"], &["own.txt"])).await,
        };
        let expected = match all {
            true => {
                "rev-parse rev-parse rev-parse rev-parse status cat-file diff-index ls-files rev-parse reset"
            }
            false => "rev-parse rev-parse rev-parse status ls-files ls-files restore",
        };
        assert_eq!(verbs, expected);
        assert_linked(&link, &data);
        assert_eq!(read(&b.repo, "node_modules/a/index.js"), "own\n");
        assert_eq!(read(&b.repo, "f.txt"), "base\n");
        assert_eq!(recycled(&b), ["repo/own.txt"]);
    }
}

#[tokio::test]
async fn discarding_everything_past_an_ignored_folder_elsewhere_works() {
    let b = Bench::new().await;
    Shape::File.put(&b.repo);
    commit(&b.repo, "file").await;
    b.ignored_elsewhere().await;
    let file = Path::new(&b.repo).join("node_modules");
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    let answer = ops::git_discard_all_core(&b.state, b.repo.clone()).await;
    answer.unwrap();
    b.assert_moved_past_the_folder();
}

#[tokio::test]
async fn discarding_one_file_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.edit();
    discard(&b, &["x"], &[]).await.unwrap();
    assert_eq!(read(&b.repo, "f.txt"), "edited\n");
    discard(&b, &["f.txt"], &[]).await.unwrap();
    assert_discarded(&b, "x/away").await;
}

#[tokio::test]
async fn discarding_a_file_and_a_new_one_behind_the_junction_it_takes_out() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.ignore(&b.repo, "").await;
    write(&b.repo, "own.txt", "own\n");
    discard(&b, &["x"], &["own.txt", "x/away/kept.txt"])
        .await
        .unwrap();
    assert_discarded(&b, "x/away").await;
    assert_eq!(recycled(&b), ["repo/own.txt"]);
}

#[tokio::test]
async fn discarding_one_file_that_fails_puts_the_junction_back() {
    let b = Bench::new().await;
    b.replaced_x().await;
    let discarding = async |b: &Bench| discard(b, &["x"], &[]).await;
    fail_to_discard(&b, &["x/away"], discarding).await;
    assert_discarded(&b, "x/away").await;
}

/// More files than one git call takes.
#[tokio::test]
async fn discarding_many_files_takes_the_junction_out_once() {
    let b = Bench::new().await;
    let names: Vec<_> = (0..149).map(|n| format!("many/{n}.txt")).collect();
    for name in &names {
        write(&b.repo, name, "many\n");
    }
    b.replaced_x().await;
    std::fs::remove_dir_all(Path::new(&b.repo).join("many")).unwrap();
    let mut tracked: Vec<_> = names.iter().map(String::as_str).collect();
    tracked.push("x");
    let discarding = discard(&b, &tracked, &[]);
    let (answer, restores) = spawns_with(&["restore"], || (), discarding).await;
    answer.unwrap();
    assert_eq!(restores.len(), 2);
    assert_discarded(&b, "x/away").await;
}

async fn stash_everything(b: &Bench) -> AppResult<()> {
    ops::git_stash_all_core(&b.state, b.repo.clone()).await
}

async fn stash_x(b: &Bench) -> AppResult<bool> {
    ops::git_stash_paths_core(&b.state, b.repo.clone(), vec!["x".into()]).await
}

#[tokio::test]
async fn stashing_everything_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.refused("Stash", stash_everything).await;
}

#[tokio::test]
async fn stashing_everything_with_files_staged_through_the_junction() {
    let b = Bench::new().await;
    b.staged_through().await;
    b.refused("Stash", stash_everything).await;
}

#[tokio::test]
async fn stashing_over_a_junction_in_the_place_of_a_file() {
    for one in [false, true] {
        let b = Bench::new().await;
        write(&b.repo, "x", "x\n");
        commit(&b.repo, "x").await;
        std::fs::remove_file(Path::new(&b.repo).join("x")).unwrap();
        b.link(&b.repo, "x");
        match one {
            false => b.refused("Stash", stash_everything).await,
            true => b.refused("Stash", stash_x).await,
        }
    }
}

#[tokio::test]
async fn stashing_one_file_beside_a_junction_in_the_place_of_another_works() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.edit();
    let paths = vec!["f.txt".to_string()];
    let answer = ops::git_stash_paths_core(&b.state, b.repo.clone(), paths).await;
    assert!(answer.unwrap());
    b.assert_untouched("");
    assert_eq!(read(&b.repo, "f.txt"), "base\n");
}

#[tokio::test]
async fn stashing_one_file_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.refused("Stash", stash_x).await;
}

#[tokio::test]
async fn stashing_one_file_over_a_folder_that_holds_a_junction_git_doesnt_ignore() {
    let b = Bench::new().await;
    b.replaced_x().await;
    b.ignore(&b.repo, "").await;
    let asked = ["check-ignore", "-q", "x/away"];
    let ignored = run_git_raw(Some(&b.repo), &asked, TEST_GIT_HANG_GUARD).await;
    assert_eq!(ignored.unwrap().code, 1);
    b.refused("Stash", stash_x).await;
}

// Bringing a stash back.

#[tokio::test]
async fn popping_a_stash_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.stashed_file().await;
    b.refused("Stash pop", async |b| {
        ops::git_stash_pop_core(&b.state, b.repo.clone()).await
    })
    .await;
}

#[tokio::test]
async fn applying_a_stash_with_a_file_where_the_junction_is() {
    for (op, pops) in [("Stash apply", false), ("Stash pop", true)] {
        let b = Bench::new().await;
        b.stashed_file().await;
        b.refused(op, async |b| {
            ops::git_stash_apply_core(&b.state, b.repo.clone(), 0, pops).await
        })
        .await;
    }
}

#[tokio::test]
async fn restoring_a_dropped_stash_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.stashed_file().await;
    let sha = run(&b.repo, &["rev-parse", "stash@{0}"]).await;
    run(&b.repo, &["stash", "drop", "-q"]).await;
    b.refused("Stash restore", async |b| {
        ops::git_restore_orphaned_core(&b.state, b.repo.clone(), sha.clone()).await
    })
    .await;
}

// One side of a conflict.

/// A merge that stopped at a conflict in `x`.
async fn conflict_in_x() -> Bench {
    let b = Bench::new().await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "x", "other\n");
    commit(&b.repo, "other").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    write(&b.repo, "x", "main\n");
    commit(&b.repo, "main").await;
    stops(&b.repo, &["merge", "other"]).await;
    b
}

async fn take_theirs(b: &Bench) -> AppResult<()> {
    let (repo, side) = (b.repo.clone(), "theirs".to_string());
    conflict::git_checkout_conflict_side_core(&b.state, repo, "x".into(), side).await
}

#[tokio::test]
async fn taking_a_conflict_side_over_a_folder_that_holds_the_junction() {
    let b = conflict_in_x().await;
    b.folder_for_x(&b.repo).await;
    b.refused("Resolve", take_theirs).await;
}

#[tokio::test]
async fn taking_a_conflict_side_past_a_junction_elsewhere_works() {
    let b = conflict_in_x().await;
    b.block(Shape::File).await;
    take_theirs(&b).await.unwrap();
    b.assert_untouched("");
    assert_eq!(read(&b.repo, "x"), "other\n");
}

// Checking out a pull request.

/// The head `feat` of a pull request from the repository itself.
fn feat() -> pr_checkout::PrCheckoutSource {
    pr_checkout::PrCheckoutSource {
        head: "feat".into(),
        fork: false,
        same_repo: true,
        owner: None,
        from: pr_checkout::FetchFrom::Remote("origin"),
        source_ref: pr_checkout::SourceRef::Branch("feat".into()),
    }
}

async fn check_out_pull_request(b: &Bench) -> AppResult<String> {
    let head = pr_checkout::HeadRepo::default();
    pr_checkout::plain_checkout_core(&b.state, &b.repo, 7, "Bitbucket", &feat(), &head, &[]).await
}

#[tokio::test]
async fn checking_out_a_new_pull_request_with_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("feat", Shape::File).await;
    b.block(Shape::File).await;
    b.refused("Checkout", check_out_pull_request).await;
}

#[tokio::test]
async fn checking_out_a_pull_request_past_an_ignored_folder_elsewhere_works() {
    for is_known in [false, true] {
        let b = Bench::new().await;
        b.origin("feat", Shape::File).await;
        if is_known {
            tracked_feat(&b).await;
        }
        b.ignored_elsewhere().await;
        check_out_pull_request(&b).await.unwrap();
        b.assert_moved_past_the_folder();
    }
}

/// `feat` as an earlier checkout left it, at the commit of `main`.
async fn tracked_feat(b: &Bench) {
    run(&b.repo, &["branch", "-q", "feat"]).await;
    let tracks = ["branch", "-q", "--set-upstream-to=origin/feat", "feat"];
    run(&b.repo, &tracks).await;
}

#[tokio::test]
async fn fast_forwarding_a_pull_request_to_a_file_where_the_junction_is() {
    for is_open in [false, true] {
        let b = Bench::new().await;
        b.origin("feat", Shape::File).await;
        tracked_feat(&b).await;
        if is_open {
            run(&b.repo, &["switch", "-q", "feat"]).await;
        }
        b.block(Shape::File).await;
        b.refused("Checkout", check_out_pull_request).await;
    }
}

/// The checkout of the pull request into `wt`, by a reset when `is_forced`.
async fn check_out_in_worktree(b: &Bench, is_forced: bool) -> AppResult<()> {
    let (wt, head) = (b.beside("wt"), pr_checkout::HeadRepo::default());
    let at = run(&wt, &["rev-parse", "HEAD"]).await;
    let mode = match is_forced {
        true => worktree::CheckoutMode::Force { expected: &at },
        false => worktree::CheckoutMode::Sync,
    };
    let (source, forge) = (feat(), "Bitbucket");
    pr_checkout::worktree_checkout_core(&b.state, &b.repo, 7, forge, &source, &head, &[], &wt, mode)
        .await
}

#[tokio::test]
async fn resetting_a_pull_request_worktree_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("feat", Shape::File).await;
    let wt = b.worktree("feat").await;
    write(&wt, "mine.txt", "mine\n");
    commit(&wt, "mine").await;
    b.block_in(&wt, Shape::File).await;
    b.refused_in("wt", "Checkout", async |b| {
        check_out_in_worktree(b, true).await
    })
    .await;
}

#[tokio::test]
async fn updating_a_pull_request_worktree_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    b.origin("feat", Shape::File).await;
    let wt = b.worktree("feat").await;
    b.block_in(&wt, Shape::File).await;
    b.refused_in("wt", "Checkout", async |b| {
        check_out_in_worktree(b, false).await
    })
    .await;
}

/// The worktree is on another branch, so git first switches it.
#[tokio::test]
async fn switching_a_worktree_to_a_pull_request_with_a_file_where_the_junction_is() {
    for is_known in [false, true] {
        let b = Bench::new().await;
        b.origin("feat", Shape::File).await;
        if is_known {
            tracked_feat(&b).await;
        }
        let wt = b.worktree("side").await;
        b.block_in(&wt, Shape::File).await;
        b.refused_in("wt", "Checkout", async |b| {
            check_out_in_worktree(b, false).await
        })
        .await;
    }
}

/// The look ahead of gh's checkout into `folder`, of the commit `oid`.
async fn look_for_gh(b: &Bench, folder: &str, oid: &str, is_forced: bool) -> AppResult<()> {
    look_for_gh_at(b, folder, Some(oid), is_forced).await
}

/// [`look_for_gh`] with None for a pull request that gh names no commit of.
async fn look_for_gh_at(
    b: &Bench,
    folder: &str,
    oid: Option<&str>,
    is_forced: bool,
) -> AppResult<()> {
    let (wt, source) = (b.beside(folder), feat());
    pr_checkout::refuse_gh_worktree_over_links(
        &b.state, &b.repo, &wt, "feat", oid, is_forced, 7, &source,
    )
    .await
}

#[tokio::test]
async fn ghs_checkout_into_a_worktree_with_a_file_where_the_junction_is() {
    for (branch, is_forced) in [("feat", false), ("feat", true), ("side", false)] {
        let b = Bench::new().await;
        b.origin("feat", Shape::File).await;
        let tip = run(&b.repo, &["rev-parse", "origin/feat"]).await;
        let wt = b.worktree(branch).await;
        look_for_gh(&b, "wt", &tip, is_forced).await.unwrap();
        b.block_in(&wt, Shape::File).await;
        b.refused_in("wt", "Checkout", async |b| {
            look_for_gh(b, "wt", &tip, is_forced).await
        })
        .await;
        // Gh makes that folder.
        look_for_gh(&b, "none", &tip, is_forced).await.unwrap();
    }
}

/// Gh first switches the worktree to the local branch, which alone has the file.
#[tokio::test]
async fn ghs_checkout_by_way_of_a_branch_with_a_file_where_the_junction_is() {
    for is_forced in [false, true] {
        let b = Bench::new().await;
        b.other(Shape::File).await;
        run(&b.repo, &["branch", "-q", "feat", "other"]).await;
        let tip = b.own_commit().await;
        let wt = b.worktree("side").await;
        b.block_in(&wt, Shape::File).await;
        println!("forced: {is_forced}");
        b.refused_in("wt", "Checkout", async |b| {
            look_for_gh(b, "wt", &tip, is_forced).await
        })
        .await;
    }
}

#[tokio::test]
async fn ghs_checkout_with_gits_own_stash_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    run(&b.repo, &["config", "merge.autoStash", "true"]).await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    b.origin("feat", Shape::File).await;
    let tip = run(&b.repo, &["rev-parse", "origin/feat"]).await;
    let wt = b.worktree("feat").await;
    b.folder_for_x(&wt).await;
    b.refused_in("wt", "Checkout", async |b| {
        look_for_gh(b, "wt", &tip, false).await
    })
    .await;
}

/// The pull request got a commit that isn't here yet.
async fn feat_moved(b: &Bench) -> String {
    b.origin("feat", Shape::File).await;
    let up = b.beside("up");
    write(&up, "more.txt", "more\n");
    commit(&up, "more").await
}

async fn is_here(b: &Bench, oid: &str) -> bool {
    let asked = ["cat-file", "-e", oid];
    let out = run_git_raw(Some(&b.repo), &asked, TEST_GIT_HANG_GUARD).await;
    out.unwrap().code == 0
}

#[tokio::test]
async fn ghs_checkout_of_a_commit_that_isnt_here_yet_is_fetched_for_the_look() {
    for is_forced in [false, true] {
        let b = Bench::new().await;
        let tip = feat_moved(&b).await;
        let wt = b.worktree("feat").await;
        b.block_in(&wt, Shape::File).await;
        assert!(!is_here(&b, &tip).await);
        b.refused_in("wt", "Checkout", async |b| {
            look_for_gh(b, "wt", &tip, is_forced).await
        })
        .await;
        assert!(is_here(&b, &tip).await);
    }
}

#[tokio::test]
async fn ghs_checkout_without_a_named_commit_is_looked_at_by_the_pull_requests_own_tip() {
    for is_forced in [false, true] {
        let b = Bench::new().await;
        let tip = feat_moved(&b).await;
        let wt = b.worktree("feat").await;
        b.block_in(&wt, Shape::File).await;
        b.refused_in("wt", "Checkout", async |b| {
            look_for_gh_at(b, "wt", None, is_forced).await
        })
        .await;
        assert!(is_here(&b, &tip).await);
    }
}

/// Git empties the folder that the junction leads to wherever that is.
#[tokio::test]
async fn ghs_checkout_with_a_file_where_a_junction_to_a_folder_inside_is() {
    for (is_named, is_forced) in [(true, false), (true, true), (false, false), (false, true)] {
        println!("named: {is_named}, forced: {is_forced}");
        let mut b = Bench::new().await;
        let tip = feat_moved(&b).await;
        let wt = b.worktree("feat").await;
        b.block_from_inside(&wt).await;
        let oid = is_named.then_some(tip.as_str());
        b.refused_in("wt", "Checkout", async |b| {
            look_for_gh_at(b, "wt", oid, is_forced).await
        })
        .await;
    }
}

/// Gh's own fetch and message come next.
#[tokio::test]
async fn ghs_checkout_past_a_junction_to_a_folder_inside_leaves_a_missing_commit_to_gh() {
    let mut b = Bench::new().await;
    let tip = feat_moved(&b).await;
    let wt = b.worktree("feat").await;
    b.block_from_inside(&wt).await;
    let nowhere = b.beside("nowhere");
    run(&b.repo, &["remote", "set-url", "origin", &nowhere]).await;
    for oid in [Some(tip.as_str()), None] {
        for is_forced in [false, true] {
            look_for_gh_at(&b, "wt", oid, is_forced).await.unwrap();
        }
    }
    b.assert_untouched("");
}

#[tokio::test]
async fn ghs_checkout_without_a_junction_fetches_nothing_for_the_look() {
    let b = Bench::new().await;
    let tip = feat_moved(&b).await;
    b.worktree("feat").await;
    b.ignored_elsewhere().await;
    for oid in [Some(tip.as_str()), None] {
        look_for_gh_at(&b, "wt", oid, false).await.unwrap();
        // Gh makes that folder.
        look_for_gh_at(&b, "none", oid, false).await.unwrap();
        assert!(!is_here(&b, &tip).await);
    }
}

/// Gh fetches next, and could then bring it over the link.
#[tokio::test]
async fn ghs_checkout_stops_over_a_junction_when_the_fetch_for_the_look_fails() {
    let b = Bench::new().await;
    let tip = feat_moved(&b).await;
    let wt = b.worktree("feat").await;
    b.block_in(&wt, Shape::File).await;
    let nowhere = b.beside("nowhere");
    run(&b.repo, &["remote", "set-url", "origin", &nowhere]).await;
    let named = Some(tip.as_str());
    for (oid, is_forced) in [(named, false), (named, true), (None, false), (None, true)] {
        let looked = look_for_gh_at(&b, "wt", oid, is_forced).await;
        let said = looked.unwrap_err().to_string();
        let (lead, why) = said.split_once('\n').expect(&said);
        assert_eq!(lead, cant_check("Checkout"));
        assert!(why.contains("nowhere"), "{said}");
    }
    b.assert_untouched("");
    std::fs::remove_dir(Path::new(&wt).join("node_modules")).unwrap();
    look_for_gh(&b, "wt", &tip, false).await.unwrap();
}

fn cant_check(op: &str) -> String {
    format!(
        "{op} stopped: couldn't check for links that Git would write through, so nothing was \
         changed. Try again in a moment."
    )
}

// What git writes besides what a commit changed.

/// `main` and `other` have each gone on, and the tracked `x`, which both leave alone, is a
/// junction on disk. `other` changed `o` and `r`, which `main` has renamed to `r2`, and is new to `n`
/// and `deep/n`.
async fn apart() -> Bench {
    let b = Bench::new().await;
    for name in ["x", "o"] {
        write(&b.repo, name, "one\n");
    }
    write(&b.repo, "r", LINES);
    commit(&b.repo, "files").await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    for name in ["o", "n", "deep/n"] {
        write(&b.repo, name, "theirs\n");
    }
    write(&b.repo, "r", &LINES.replace("six", "SIX"));
    commit(&b.repo, "other").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    run(&b.repo, &["mv", "r", "r2"]).await;
    commit(&b.repo, "renamed").await;
    b.link_for("x").await;
    b
}

const LINES: &str = "one\ntwo\nthree\nfour\nfive\nsix\n";

/// Git resets the whole checkout before it says no.
#[tokio::test]
async fn a_merge_that_git_refuses_with_a_junction_in_the_place_of_a_file() {
    for name in ["o", "n", "deep", "r2", "f.txt"] {
        println!("in the way: {name}");
        let b = apart().await;
        write(&b.repo, name, "mine\n");
        if name == "f.txt" {
            // The merge doesn't write that one, so only staged it stops git.
            run(&b.repo, &["add", name]).await;
        }
        b.refused("Merge", merge_other).await;
    }
    let b = apart().await;
    std::fs::remove_file(Path::new(&b.repo).join("o")).unwrap();
    std::fs::create_dir(Path::new(&b.repo).join("o")).unwrap();
    b.refused("Merge", merge_other).await;
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    b.origin("main", Shape::File).await;
    b.own_commit().await;
    b.link_for("x").await;
    write(&b.repo, "node_modules", "mine\n");
    refused_pull(&b, "merge", false).await;
}

/// Git says that `x` is unchanged. What stops the merge is its deletion on the other side, which
/// `status` doesn't show, or a new file elsewhere.
#[tokio::test]
async fn a_merge_that_git_refuses_over_a_junction_in_the_place_of_an_unchanged_file() {
    for deletes in [true, false] {
        for (link, is_marked) in [("x", true), ("x/away", true), ("x", false)] {
            println!("deletes: {deletes}, {link}, marked: {is_marked}");
            let b = Bench::new().await;
            write(&b.repo, "x", "x\n");
            commit(&b.repo, "x").await;
            run(&b.repo, &["switch", "-qc", "other"]).await;
            match deletes {
                true => std::fs::remove_file(Path::new(&b.repo).join("x")).unwrap(),
                false => write(&b.repo, "n", "theirs\n"),
            }
            commit(&b.repo, "other").await;
            run(&b.repo, &["switch", "-q", "main"]).await;
            b.own_commit().await;
            std::fs::remove_file(Path::new(&b.repo).join("x")).unwrap();
            b.link(&b.repo, link);
            b.ignore(&b.repo, "/x").await;
            if is_marked {
                run(&b.repo, &["update-index", "--assume-unchanged", "x"]).await;
                assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
            }
            if !deletes {
                write(&b.repo, "n", "mine\n");
            }
            b.refused("Merge", merge_other).await;
        }
    }
}

/// `other` is ahead of `main` and leaves `x` alone, which is a junction on disk. An edit is staged.
async fn ahead(setting: Option<[&str; 2]>) -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    b.other(Shape::File).await;
    b.link_for("x").await;
    if let Some([key, value]) = setting {
        run(&b.repo, &["config", key, value]).await;
    }
    b.edit();
    run(&b.repo, &["add", "f.txt"]).await;
    b
}

async fn merge_ahead(b: &Bench, squash: bool, no_ff: bool) -> AppResult<()> {
    let (repo, name) = (b.repo.clone(), "other".to_string());
    ops::git_merge_core(&b.state, repo, name, squash, no_ff, "default".into()).await
}

#[tokio::test]
async fn a_refused_merge_that_isnt_to_fast_forward_with_a_junction_in_the_place_of_a_file() {
    let options = "branch.main.mergeoptions";
    for (no_ff, setting) in [
        (true, None),
        (true, Some(["merge.ff", "true"])),
        (false, Some(["merge.ff", "false"])),
        (false, Some([options, "--no-ff"])),
    ] {
        println!("{no_ff} {setting:?}");
        let b = ahead(setting).await;
        b.refused("Merge", async |b| merge_ahead(b, false, no_ff).await)
            .await;
    }
}

#[tokio::test]
async fn a_fast_forward_past_a_junction_in_the_place_of_a_file_works() {
    let options = "branch.main.mergeoptions";
    for (squash, setting) in [
        (false, None),
        (false, Some(["merge.ff", "only"])),
        (true, None),
    ] {
        println!("{squash} {setting:?}");
        let b = ahead(setting).await;
        merge_ahead(&b, squash, false).await.unwrap();
        b.assert_passed_over("x");
        assert_eq!(read(&b.repo, "node_modules"), "tracked\n");
    }
    // The branch's own options win over the setting.
    let b = ahead(Some(["merge.ff", "false"])).await;
    run(&b.repo, &["config", options, "--ff"]).await;
    merge_ahead(&b, false, false).await.unwrap();
    b.assert_passed_over("x");
}

/// The commit has what the stash brings, and the index has `x` deleted.
#[tokio::test]
async fn applying_a_stash_over_a_staged_deletion_where_the_junction_is() {
    for pops in [false, true] {
        let b = Bench::new().await;
        write(&b.repo, "x", "old\n");
        commit(&b.repo, "old").await;
        write(&b.repo, "x", "new\n");
        run(&b.repo, &["stash", "push", "-q"]).await;
        write(&b.repo, "x", "new\n");
        commit(&b.repo, "the same").await;
        run(&b.repo, &["rm", "-q", "x"]).await;
        b.link(&b.repo, "x");
        b.ignore(&b.repo, "x").await;
        let op = if pops { "Stash pop" } else { "Stash apply" };
        b.refused(op, async |b| {
            ops::git_stash_apply_core(&b.state, b.repo.clone(), 0, pops).await
        })
        .await;
    }
}

/// A sparse checkout leaves `out` out. `other` changed `out/x` there, which `main` has deleted when
/// `conflicts`, or is new to `out/new` when that is the `link`. `link` is a junction.
async fn left_out(conflicts: bool, link: &str) -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "out/x", "x\n");
    write(&b.repo, "in/a", "a\n");
    commit(&b.repo, "files").await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "in/a", "theirs\n");
    match link {
        "out/new" => write(&b.repo, "out/new", "theirs\n"),
        _ => write(&b.repo, "out/x", "theirs\n"),
    }
    commit(&b.repo, "other").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    if conflicts {
        run(&b.repo, &["rm", "-q", "out/x"]).await;
    }
    write(&b.repo, "in/mine", "mine\n");
    commit(&b.repo, "mine").await;
    run(&b.repo, &["sparse-checkout", "set", "in"]).await;
    b.link(&b.repo, link);
    b.ignore(&b.repo, "/out").await;
    b
}

async fn bring_other(b: &Bench, picks: bool) -> AppResult<()> {
    if !picks {
        return merge_other(b).await;
    }
    let tip = run(&b.repo, &["rev-parse", "other"]).await;
    let picked = ops::git_cherry_pick_core(&b.state, b.repo.clone(), tip, None).await;
    picked.map(|_| ())
}

#[tokio::test]
async fn a_conflict_over_a_junction_in_the_place_of_a_file_a_sparse_checkout_leaves_out() {
    for (op, picks) in [("Merge", false), ("Cherry-pick", true)] {
        for link in ["out/x", "out/x/deep"] {
            println!("{op}, {link}");
            let b = left_out(true, link).await;
            b.refused(op, async |b| bring_other(b, picks).await).await;
        }
    }
}

#[tokio::test]
async fn bringing_what_a_sparse_checkout_leaves_out_past_a_junction_works() {
    for picks in [false, true] {
        for link in ["out", "out/new"] {
            if !picks && link == "out/new" {
                // The look at ignored files stops that one.
                continue;
            }
            println!("picks: {picks}, {link}");
            let b = left_out(false, link).await;
            bring_other(&b, picks).await.unwrap();
            b.assert_passed_over(link);
            assert_eq!(read(&b.repo, "in/a"), "theirs\n");
        }
    }
}

/// The last of the picks conflicts, and the way back resets a file that git takes as unchanged.
#[tokio::test]
async fn rolling_a_cherry_pick_back_over_a_junction_in_the_place_of_a_file() {
    let b = marked_x().await;
    run(&b.repo, &["switch", "-qc", "source"]).await;
    write(&b.repo, "new", "new\n");
    run(&b.repo, &["add", "new"]).await;
    run(&b.repo, &["commit", "-qm", "new"]).await;
    let first = run(&b.repo, &["rev-parse", "HEAD"]).await;
    write(&b.repo, "f.txt", "source\n");
    run(&b.repo, &["commit", "-qam", "edit"]).await;
    let second = run(&b.repo, &["rev-parse", "HEAD"]).await;
    run(&b.repo, &["switch", "-qc", "target", "main"]).await;
    write(&b.repo, "f.txt", "target\n");
    run(&b.repo, &["commit", "-qam", "target"]).await;
    let tip = run(&b.repo, &["rev-parse", "HEAD"]).await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    b.assert_passed_over("x");
    let answer = ops::cherry_pick_onto(&b.state, &b.repo, &[first, second], "target", None).await;
    b.assert_passed_over("x");
    let said = answer.map(|done| done.applied).unwrap_err().to_string();
    println!("{said}");
    let lines: Vec<_> = said.lines().collect();
    assert_eq!(
        lines[..2],
        [
            "The cherry-pick failed and its automatic rollback also failed.".to_string(),
            format!(
                "target may still carry the commits applied so far; its tip before this run was \
                 {tip}."
            ),
        ]
    );
    let link = lines[2].strip_prefix("Rollback stopped: x is a link to ");
    let (target, what) = link
        .and_then(|link| link.split_once(", and "))
        .expect(&said);
    assert_eq!(whole_path(target), whole_path(&b.behind));
    assert_eq!(
        what,
        "Git would delete everything in that folder to put its own file there."
    );
    assert_eq!(
        lines[3],
        "Delete the link itself, not the folder it leads to."
    );
    let advice = lines[4].strip_prefix(
        "Only when no link is in the way, run git cherry-pick --abort if a pick is still in \
         progress, or git ",
    );
    let reset = advice.and_then(|advice| advice.strip_suffix(" on target to restore it."));
    let reset: Vec<_> = reset.expect(&said).split(' ').collect();
    for word in ["nothing was changed", "try again"] {
        assert!(!said.to_lowercase().contains(word), "{said}");
    }
    // As after any reset that failed: the picks stay, and the checkout is back.
    assert_eq!(run(&b.repo, &["rev-parse", "target~1"]).await, tip);
    let now = run(&b.repo, &["symbolic-ref", "--short", "HEAD"]).await;
    assert_eq!(now, "main");
    std::fs::remove_dir(Path::new(&b.repo).join("x")).unwrap();
    run(&b.repo, &["switch", "-q", "target"]).await;
    assert_eq!(reset, ["reset", "--hard", &tip]);
    run(&b.repo, &reset).await;
    assert_eq!(run(&b.repo, &["rev-parse", "target"]).await, tip);
    assert_eq!(read(&b.repo, "x"), "x\n");
    b.assert_untouched("");
}

#[tokio::test]
async fn a_merge_past_a_junction_in_the_place_of_a_file_it_leaves_alone_works() {
    for edited in ["f.txt", "own.txt", "nothing"] {
        let b = apart().await;
        match edited {
            // One that is gone stops no merge.
            "nothing" => std::fs::remove_file(Path::new(&b.repo).join("o")).unwrap(),
            name => write(&b.repo, name, "mine\n"),
        }
        merge_other(&b).await.unwrap();
        b.assert_passed_over("x");
        assert_eq!(read(&b.repo, "n"), "theirs\n");
        let tip = run(&b.repo, &["rev-parse", "other"]).await;
        assert_eq!(run(&b.repo, &["rev-parse", "HEAD^2"]).await, tip);
    }
}

/// The folder of a tracked file was replaced by a junction, and what `op` brings deletes that file.
/// `has_it`: the folder behind has a file of that name.
async fn file_that_goes(op: &str, has_it: bool) -> Bench {
    let b = Bench::new().await;
    let name = match has_it {
        true => "data/kept.txt",
        false => "data/x.csv",
    };
    write(&b.repo, name, "x\n");
    commit(&b.repo, "data").await;
    match op {
        "Pull" => b.origin_without("data").await,
        "Stash apply" => {
            run(&b.repo, &["rm", "-qr", "data"]).await;
            run(&b.repo, &["stash", "push", "-q"]).await;
        }
        _ => b.other_without("data").await,
    }
    if op == "Merge" {
        b.own_commit().await;
    }
    std::fs::remove_dir_all(Path::new(&b.repo).join("data")).unwrap();
    b.link(&b.repo, "data");
    b
}

async fn bring_the_deletion(b: &Bench, op: &str) -> AppResult<()> {
    match op {
        "Switch" => switch_to_other(b).await,
        "Pull" => pull_in(b, "ff-only", false).await,
        "Stash apply" => ops::git_stash_apply_core(&b.state, b.repo.clone(), 0, false).await,
        op => bring_other(b, op == "Cherry-pick").await,
    }
}

const BRINGS: [&str; 5] = ["Switch", "Merge", "Pull", "Cherry-pick", "Stash apply"];

#[tokio::test]
async fn deleting_a_file_that_isnt_behind_the_junction_works() {
    for op in BRINGS {
        println!("{op}");
        let b = file_that_goes(op, false).await;
        bring_the_deletion(&b, op).await.unwrap();
        b.assert_untouched(op);
        if op != "Stash apply" {
            // That one leaves the index as it is.
            let listed = run(&b.repo, &["ls-files", "--", "data/x.csv"]).await;
            assert_eq!(listed, "", "{op}");
        }
    }
}

#[tokio::test]
async fn deleting_a_file_that_has_a_namesake_behind_the_junction() {
    for op in BRINGS {
        println!("{op}");
        let b = file_that_goes(op, true).await;
        b.refused(op, async |b| bring_the_deletion(b, op).await)
            .await;
    }
}

/// The tracked `x`, which the other side deletes, is a folder by now, and everything is staged.
/// `link`: a junction, in the place of that folder or in it.
async fn staged_in_place_of_x(op: &str, link: Option<&str>) -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    match op {
        "Pull" => b.origin_without("x").await,
        _ => b.other_without("x").await,
    }
    std::fs::remove_file(Path::new(&b.repo).join("x")).unwrap();
    match link {
        Some(link) => b.link(&b.repo, link),
        None => write(&b.repo, "x/kept.txt", "own\n"),
    }
    run(&b.repo, &["add", "-A"]).await;
    let staged = run(&b.repo, &["ls-files", "--", "x/"]).await;
    assert!(staged.contains("kept.txt"), "{staged}");
    b
}

#[tokio::test]
async fn deleting_a_file_that_a_junction_with_staged_files_is_in_the_place_of() {
    for op in ["Switch", "Pull"] {
        for link in ["x", "x/away"] {
            println!("{op}, {link}");
            let b = staged_in_place_of_x(op, Some(link)).await;
            b.refused(op, async |b| bring_the_deletion(b, op).await)
                .await;
        }
    }
    let b = staged_in_place_of_x("Switch", Some("x")).await;
    b.refused("Switch", switch_with_a_stash).await;
}

#[tokio::test]
async fn deleting_a_file_that_a_real_folder_with_staged_files_is_in_the_place_of_works() {
    for op in ["Switch", "Pull"] {
        println!("{op}");
        let b = staged_in_place_of_x(op, None).await;
        bring_the_deletion(&b, op).await.unwrap();
        assert!(!is_there(&Path::new(&b.repo).join("x")));
        assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
    }
}

/// `main` has made the change of `x` that git is to bring, and a junction is in its place.
#[tokio::test]
async fn bringing_what_the_commit_has_already_over_a_junction_works() {
    for what in ["merge", "cherry-pick", "revert", "stash"] {
        println!("{what}");
        let b = Bench::new().await;
        write(&b.repo, "x", "old\n");
        commit(&b.repo, "old").await;
        run(&b.repo, &["switch", "-qc", "other"]).await;
        write(&b.repo, "x", "new\n");
        write(&b.repo, "theirs", "theirs\n");
        let tip = commit(&b.repo, "other").await;
        run(&b.repo, &["switch", "-q", "main"]).await;
        write(&b.repo, "x", "new\n");
        if what == "stash" {
            write(&b.repo, "f.txt", "stashed\n");
            run(&b.repo, &["stash", "push", "-q"]).await;
            write(&b.repo, "x", "new\n");
        }
        commit(&b.repo, "the same").await;
        write(&b.repo, "x", "back\n");
        write(&b.repo, "goes", "goes\n");
        let back = commit(&b.repo, "back").await;
        write(&b.repo, "x", "new\n");
        commit(&b.repo, "the same again").await;
        b.link_for("x").await;
        let repo = b.repo.clone();
        match what {
            "merge" => merge_other(&b).await.unwrap(),
            "cherry-pick" => {
                let picked = ops::git_cherry_pick_core(&b.state, repo, tip, None).await;
                picked.unwrap();
            }
            "revert" => {
                let reverted = ops::git_revert_core(&b.state, repo, back, None).await;
                reverted.unwrap();
            }
            _ => {
                let applied = ops::git_stash_apply_core(&b.state, repo, 0, false).await;
                applied.unwrap();
            }
        }
        b.assert_passed_over("x");
        let brought = match what {
            "revert" => !is_there(&Path::new(&b.repo).join("goes")),
            "stash" => read(&b.repo, "f.txt") == "stashed\n",
            _ => read(&b.repo, "theirs") == "theirs\n",
        };
        assert!(brought, "{what}");
    }
}

/// `x`, a junction on disk, is marked so that git doesn't look at it.
async fn marked_x() -> Bench {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit(&b.repo, "x").await;
    b.link_for("x").await;
    run(&b.repo, &["update-index", "--assume-unchanged", "x"]).await;
    assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
    b
}

#[tokio::test]
async fn a_file_that_git_takes_as_unchanged_with_a_junction_in_its_place() {
    let b = marked_x().await;
    let head = run(&b.repo, &["rev-parse", "HEAD"]).await;
    refused_reset(&b, &head).await;
    let b = marked_x().await;
    b.edit();
    b.refused("Stash", stash_everything).await;
    let b = marked_x().await;
    b.edit();
    let paths = vec!["f.txt".to_string()];
    let answer = ops::git_stash_paths_core(&b.state, b.repo.clone(), paths).await;
    assert!(answer.unwrap());
    b.assert_passed_over("x");
}

/// Git tracks files through the junction `lib`. In the folder it leads to, a second one is where git
/// has the file `lib/conf`, or in `other` the file `lib/new`.
async fn second_link(name: &str) -> Bench {
    let b = Bench::new().await;
    for name in ["lib/conf", "lib/a"] {
        write(&b.repo, name, "lib\n");
    }
    commit(&b.repo, "lib").await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "lib/new", "new\n");
    commit(&b.repo, "other").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    let real = b.beside("real");
    std::fs::rename(Path::new(&b.repo).join("lib"), &real).unwrap();
    let lib = Path::new(&b.repo).join("lib");
    link_inside(b.dir.path(), &lib, Path::new(&real));
    assert_eq!(run(&b.repo, &["status", "--porcelain"]).await, "");
    let second = Path::new(&real).join(name);
    if is_there(&second) {
        std::fs::remove_file(&second).unwrap();
    }
    b.link(&real, name);
    b.ignore(&b.repo, name).await;
    b
}

#[tokio::test]
async fn a_junction_behind_one_that_git_tracks_files_through_is_found() {
    for (op, name) in [("Stash", "conf"), ("Switch", "new"), ("Discard", "conf")] {
        println!("{op}");
        let b = second_link(name).await;
        let link = format!("lib/{name}");
        let call = async || match op {
            "Stash" => stash_everything(&b).await,
            "Switch" => switch_to_other(&b).await,
            _ => discard(&b, &["lib/conf"], &[]).await,
        };
        if op != "Discard" {
            let before = held(&b.repo, "HEAD").await;
            let answer = call().await;
            b.assert_passed_over(&link);
            let named = b.named_link(&b.repo, op, &answer);
            assert_eq!(named.as_deref(), Some(link.as_str()), "{answer:?}");
            assert_eq!(held(&b.repo, "HEAD").await, before);
            std::fs::remove_dir(Path::new(&b.repo).join(&link)).unwrap();
        }
        call().await.unwrap();
        b.assert_untouched(op);
        assert!(Path::new(&b.repo).join(&link).is_file(), "{op}");
        link_data(&Path::new(&b.repo).join("lib"));
    }
}

#[tokio::test]
async fn discarding_everything_with_a_junction_behind_one_that_git_tracks_files_through() {
    let b = second_link("conf").await;
    fail_to_discard(&b, &["lib/conf", "lib"], discard_all).await;
    assert_eq!(read(&b.repo, "lib/conf"), "lib\n");
    assert_eq!(read(&b.beside(""), "real/conf"), "lib\n");
    link_data(&Path::new(&b.repo).join("lib"));
}

/// Each side has merged the other before. Against either of the two merge bases alone one of the
/// two files is unchanged, and git, which merges the bases first, writes both.
#[tokio::test]
async fn a_merge_with_two_merge_bases_and_a_junction_for_each() {
    let b = Bench::new().await;
    for name in ["p", "q"] {
        write(&b.repo, name, "one\n");
    }
    commit(&b.repo, "files").await;
    run(&b.repo, &["switch", "-qc", "other"]).await;
    write(&b.repo, "p", "two\n");
    let theirs = commit(&b.repo, "theirs").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    write(&b.repo, "q", "two\n");
    let ours = commit(&b.repo, "ours").await;
    run(&b.repo, &["merge", "-q", "--no-edit", &theirs]).await;
    run(&b.repo, &["switch", "-q", "other"]).await;
    run(&b.repo, &["merge", "-q", "--no-edit", &ours]).await;
    for name in ["p", "q"] {
        write(&b.repo, name, "one\n");
    }
    commit(&b.repo, "both back").await;
    run(&b.repo, &["switch", "-q", "main"]).await;
    let bases = run(&b.repo, &["merge-base", "--all", "main", "other"]).await;
    assert_eq!(bases.lines().count(), 2);
    b.link_for("p").await;
    b.link_for("q").await;
    b.ignore(&b.repo, "p\nq").await;
    b.refused("Merge", merge_other).await;
}

#[tokio::test]
async fn a_merge_into_a_file_that_was_renamed_with_a_junction_at_its_new_name() {
    let b = apart().await;
    std::fs::remove_dir(Path::new(&b.repo).join("x")).unwrap();
    b.link_for("r2").await;
    b.refused("Merge", merge_other).await;
}

/// `away`, a junction that git doesn't ignore, so that it lists the files behind it as new; with
/// `is_tracked` it tracks one of them.
async fn new_files_behind(is_tracked: bool) -> Bench {
    let b = Bench::new().await;
    if is_tracked {
        write(&b.repo, "away/kept.txt", "kept\n");
        commit(&b.repo, "away").await;
        std::fs::remove_dir_all(Path::new(&b.repo).join("away")).unwrap();
    }
    b.link(&b.repo, "away");
    b.edit();
    b
}

async fn stash_these(b: &Bench, paths: &[&str]) -> AppResult<bool> {
    let paths = paths.iter().map(|path| path.to_string()).collect();
    ops::git_stash_paths_core(&b.state, b.repo.clone(), paths).await
}

#[tokio::test]
async fn stashing_a_new_file_that_is_behind_a_junction() {
    for is_tracked in [false, true] {
        let b = new_files_behind(is_tracked).await;
        assert!(stash_these(&b, &["f.txt"]).await.unwrap());
        b.assert_passed_over("away");
        // Two stashes of the same content in one second are one commit.
        write(&b.repo, "f.txt", "edited again\n");
        b.refused("Stash", async |b| {
            stash_these(b, &["f.txt", "away/sub/deep.txt"]).await
        })
        .await;
    }
}

/// With a name that git can't stash there, the app gives git a pathspec, and git then deletes the
/// files behind the link one by one.
#[tokio::test]
async fn stashing_everything_but_a_reserved_name_with_new_files_behind_a_junction() {
    for has_reserved in [true, false] {
        for merges in [false, true] {
            println!("reserved: {has_reserved}, merges: {merges}");
            let b = new_files_behind(false).await;
            run(&b.repo, &["branch", "other"]).await;
            if has_reserved {
                let reserved = Path::new(&b.repo).join("nul.txt");
                let reserved = crate::fsops::verbatim_path(&reserved).unwrap();
                std::fs::write(reserved, "own\n").unwrap();
            }
            let call = async |b: &Bench| match merges {
                false => stash_everything(b).await,
                true => merge_other_with_a_stash(b).await.map(|_| ()),
            };
            if has_reserved {
                b.refused("Stash", call).await;
                continue;
            }
            call(&b).await.unwrap();
            b.assert_untouched("");
            let text = if merges { "edited\n" } else { "base\n" };
            assert_eq!(read(&b.repo, "f.txt"), text);
        }
    }
}

#[tokio::test]
async fn merging_with_a_stash_by_the_branchs_own_options_over_a_folder_that_holds_the_junction() {
    let b = with_gits_own_stash("gd.none", false).await;
    let options = ["config", "branch.main.mergeoptions", "--no-ff --autostash"];
    run(&b.repo, &options).await;
    b.refused("Merge", merge_other).await;
}

// Submodules.

async fn update(b: &Bench, path: Option<&str>, remote: bool) -> AppResult<()> {
    let (repo, path) = (b.repo.clone(), path.map(str::to_string));
    submodule::git_submodule_update_core(&b.state, repo, path, remote).await
}

/// `updating` refuses over the junction in the checkout `folder`, and did nothing to the open
/// repository or to `sub`.
async fn refused_update(b: &Bench, folder: &str, updating: impl AsyncFn(&Bench) -> AppResult<()>) {
    let state = async || [held(&b.repo, "HEAD").await, held(&b.sub(), "HEAD").await];
    let before = state().await;
    let answer = updating(b).await;
    b.assert_untouched(&answer);
    assert!(answer.is_err());
    assert_eq!(state().await, before);
    b.refused_in(folder, "Submodule update", updating).await;
}

#[tokio::test]
async fn updating_a_submodule_to_a_file_where_the_junction_is() {
    let b = Bench::new().await;
    let tip = b.submodule().await;
    b.record(&b.repo, "sub", &tip).await;
    refused_update(&b, "repo/sub", async |b| {
        update(b, Some("sub"), false).await
    })
    .await;
    assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
}

/// The commit isn't there yet, so it is fetched before anything moves.
#[tokio::test]
async fn updating_every_submodule_to_a_commit_that_isnt_there_yet() {
    for shape in [Shape::File, Shape::Folder, Shape::Nested] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(shape).await;
        let sub = b.sub();
        b.record(&b.repo, "sub", &tip).await;
        b.block_in(&sub, shape).await;
        refused_update(&b, "repo/sub", async |b| update(b, None, false).await).await;
        assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
    }
}

#[tokio::test]
async fn updating_a_submodule_to_the_tip_of_its_branch() {
    for (path, shape) in [(Some("sub"), Shape::File), (None, Shape::Folder)] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(shape).await;
        let sub = b.sub();
        b.block_in(&sub, shape).await;
        refused_update(&b, "repo/sub", async |b| update(b, path, true).await).await;
        assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
    }
}

/// More branches than the commit picker lists, and git follows the one it lists last.
#[tokio::test]
async fn updating_a_submodule_with_many_branches_to_the_tip_of_its_own() {
    let b = Bench::new().await;
    let tip = b.submodule_behind(Shape::File).await;
    let sub = b.sub();
    let head = run(&sub, &["rev-parse", "HEAD"]).await;
    let refs: String = (0..501)
        .map(|n| format!("create refs/remotes/origin/a{n} {head}\n"))
        .collect();
    let make = ["update-ref", "--stdin"];
    let made = run_git_raw_input(Some(&sub), &make, Some(&refs), TEST_GIT_HANG_GUARD).await;
    assert_eq!(made.unwrap().code, 0);
    run(&sub, &["pack-refs", "--all"]).await;
    b.block_in(&sub, Shape::File).await;
    refused_update(&b, "repo/sub", async |b| update(b, Some("sub"), true).await).await;
    assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
}

/// Git's own fetch comes next, and could then bring the commit over the link.
#[tokio::test]
async fn updating_a_submodule_whose_new_commit_cant_be_fetched_for_the_look() {
    for (remote, has_remote) in [(false, true), (true, true), (false, false)] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        let sub = b.sub();
        if !remote {
            b.record(&b.repo, "sub", &tip).await;
        }
        b.block_in(&sub, Shape::File).await;
        let nowhere = b.beside("nowhere");
        match has_remote {
            true => run(&sub, &["remote", "set-url", "origin", &nowhere]).await,
            // No name of a remote, so there is nothing to fetch from.
            false => run(&sub, &["config", "branch.main.remote", "-none"]).await,
        };
        let before = held(&sub, "HEAD").await;
        let said = update(&b, None, remote).await.unwrap_err().to_string();
        b.assert_untouched(&said);
        assert_eq!(held(&sub, "HEAD").await, before);
        let (lead, why) = said.split_once('\n').expect(&said);
        assert_eq!(lead, cant_check("Submodule update"));
        match has_remote {
            true => assert!(why.contains("nowhere"), "{said}"),
            false => assert_eq!(
                why,
                format!("The commit {tip} of the submodule sub isn't there.")
            ),
        }
    }
}

/// What the look at every submodule runs before git's own update.
async fn runs_of_the_look(b: &Bench) -> usize {
    let update = submodule::SubmoduleUpdate {
        spec: None,
        inits: true,
        is_remote: false,
        mode: None,
    };
    let looking = submodule::refuse_update_over_links(&b.repo, &update);
    let (answer, spawns) = spawns_with(&[], || (), looking).await;
    answer.unwrap();
    spawns.len()
}

#[tokio::test]
async fn submodules_without_a_junction_or_a_move_cost_the_look_no_git_run_each() {
    let b = Bench::new().await;
    let tip = b.submodule_behind(Shape::Folder).await;
    for name in ["two", "three"] {
        let lib = b.beside("lib");
        run(&b.repo, &["submodule", "--quiet", "add", &lib, name]).await;
        let sub = format!("{}/{name}", b.repo);
        run(&sub, &["checkout", "-q", "--detach"]).await;
    }
    commit(&b.repo, "three").await;
    let sub = b.sub();
    run(&sub, &["checkout", "-q", "--detach"]).await;
    let at_theirs = runs_of_the_look(&b).await;
    b.record(&b.repo, "sub", &tip).await;
    let off = runs_of_the_look(&b).await;
    println!("runs: {at_theirs} at their commits, {off} with one off it");
    assert_eq!([at_theirs, off], [2, 2]);
    // One that leads inside the submodule may be in the way too.
    inner_link(&b).await;
    let with_a_link = runs_of_the_look(&b).await;
    println!("runs: {with_a_link} with a junction in that one");
    assert!(with_a_link > off);
    b.record(&b.repo, "sub", &run(&sub, &["rev-parse", "HEAD"]).await)
        .await;
    assert_eq!(runs_of_the_look(&b).await, 2);
}

/// The fetches that the app itself ran for `updating`.
async fn own_fetches(updating: impl std::future::Future<Output = AppResult<()>>) -> usize {
    let (answer, fetches) = spawns_with(&["fetch"], || (), updating).await;
    answer.unwrap();
    fetches.len()
}

#[tokio::test]
async fn updating_a_submodule_without_a_junction_fetches_nothing_ahead() {
    for remote in [false, true] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::Folder).await;
        let sub = b.sub();
        b.record(&b.repo, "sub", &tip).await;
        b.ignore(&sub, "own").await;
        write(&sub, "own/a/a.txt", "own\n");
        assert_eq!(own_fetches(update(&b, None, remote)).await, 0);
        assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
        assert_eq!(read(&sub, "own/a/a.txt"), "own\n");
    }
}

/// Makes a junction in `sub` that is in nobody's way and leads to a folder inside it, as pnpm's do.
async fn inner_link(b: &Bench) {
    let sub = b.sub();
    b.ignore(&sub, "own").await;
    write(&sub, "own/a/a.txt", "own\n");
    let (link, target) = (format!("{sub}/own/link"), format!("{sub}/own/a"));
    link_inside(b.dir.path(), link.as_ref(), target.as_ref());
}

/// `sub`, which is to go to a commit that isn't there yet, with an [`inner_link`].
async fn past_an_inner_link(b: &Bench) -> String {
    let tip = b.submodule_behind(Shape::Folder).await;
    b.record(&b.repo, "sub", &tip).await;
    inner_link(b).await;
    tip
}

#[tokio::test]
async fn updating_a_submodule_with_a_junction_to_a_folder_inside_fetches_for_the_look() {
    for remote in [false, true] {
        let b = Bench::new().await;
        let tip = past_an_inner_link(&b).await;
        assert_eq!(own_fetches(update(&b, None, remote)).await, 1);
        assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
        assert_eq!(read(&b.sub(), "own/link/a.txt"), "own\n");
    }
}

/// Git's own fetch and message come next.
#[tokio::test]
async fn an_update_past_a_junction_to_a_folder_inside_leaves_a_missing_commit_to_git() {
    for remote in [false, true] {
        let b = Bench::new().await;
        past_an_inner_link(&b).await;
        let (sub, nowhere) = (b.sub(), b.beside("nowhere"));
        run(&sub, &["remote", "set-url", "origin", &nowhere]).await;
        let said = update(&b, None, remote).await.unwrap_err().to_string();
        assert!(!said.contains("stopped: "), "{said}");
        assert!(said.contains("nowhere"), "{said}");
        assert_eq!(read(&sub, "own/link/a.txt"), "own\n");
    }
    // The app takes no remote of such a name to fetch from, and git does.
    let b = Bench::new().await;
    let (tip, sub) = (past_an_inner_link(&b).await, b.sub());
    let url = run(&sub, &["remote", "get-url", "origin"]).await;
    run(&sub, &["config", "remote.-none.url", &url]).await;
    let refs = "+refs/heads/*:refs/remotes/none/*";
    run(&sub, &["config", "remote.-none.fetch", refs]).await;
    run(&sub, &["config", "branch.main.remote", "-none"]).await;
    update(&b, None, false).await.unwrap();
    assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
}

/// Git empties the folder that the junction leads to wherever that is.
#[tokio::test]
async fn updating_a_submodule_to_a_file_where_a_junction_to_a_folder_inside_is() {
    for remote in [false, true] {
        println!("remote: {remote}");
        let mut b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        let sub = b.sub();
        if !remote {
            b.record(&b.repo, "sub", &tip).await;
        }
        b.block_from_inside(&sub).await;
        refused_update(&b, "repo/sub", async |b| update(b, None, remote).await).await;
        assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, tip);
    }
}

/// `deep` in `sub`, a submodule of a submodule with a junction in it, and the commit of `sub` that
/// moves it to the one that tracks a file there.
async fn nested(b: &Bench) -> (String, String) {
    let deep_tip = b.submodule_behind(Shape::File).await;
    let (lib, mid, sub) = (b.beside("lib"), b.beside("mid"), b.sub());
    run(&b.beside(""), &["init", "-q", "-b", "main", "mid"]).await;
    identify(&mid).await;
    run(&mid, &["submodule", "--quiet", "add", &lib, "deep"]).await;
    let deep = format!("{mid}/deep");
    run(&deep, &["checkout", "-q", "HEAD~1"]).await;
    let old = commit(&mid, "deep").await;
    run(&deep, &["checkout", "-q", &deep_tip]).await;
    let tip = commit(&mid, "deep moves").await;
    run(&b.repo, &["submodule", "deinit", "-q", "-f", "sub"]).await;
    run(&b.repo, &["rm", "-qf", "sub"]).await;
    std::fs::remove_dir_all(b.beside("repo/.git/modules/sub")).unwrap();
    run(&b.repo, &["submodule", "--quiet", "add", &mid, "sub"]).await;
    run(&sub, &["checkout", "-q", &old]).await;
    commit(&b.repo, "a submodule that has one").await;
    let update = ["submodule", "--quiet", "update", "--init", "--recursive"];
    run(&b.repo, &update).await;
    b.block_in(&format!("{sub}/deep"), Shape::File).await;
    (tip, deep_tip)
}

#[tokio::test]
async fn updating_a_submodule_whose_new_commit_moves_the_one_inside_it() {
    for remote in [false, true] {
        let b = Bench::new().await;
        let (tip, deep_tip) = nested(&b).await;
        if !remote {
            b.record(&b.repo, "sub", &tip).await;
        }
        let deep = format!("{}/deep", b.sub());
        refused_update(&b, "repo/sub/deep", async |b| update(b, None, remote).await).await;
        assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
        assert_eq!(run(&deep, &["rev-parse", "HEAD"]).await, deep_tip);
    }
}

/// Git goes by the index of a submodule that is at its commit already.
#[tokio::test]
async fn updating_a_submodule_with_a_staged_move_of_the_one_inside_it() {
    let b = Bench::new().await;
    let (_, deep_tip) = nested(&b).await;
    let deep = format!("{}/deep", b.sub());
    b.record(&b.sub(), "deep", &deep_tip).await;
    refused_update(&b, "repo/sub/deep", async |b| update(b, None, false).await).await;
    assert_eq!(run(&deep, &["rev-parse", "HEAD"]).await, deep_tip);
}

/// Git reads the file on disk first, then the index's copy.
#[tokio::test]
async fn updating_a_submodule_by_the_gitmodules_that_git_reads() {
    for case in ["gone from disk", "changed on disk", "only on disk"] {
        println!("{case}");
        let b = Bench::new().await;
        let (tip, deep_tip) = nested(&b).await;
        let sub = b.sub();
        let file = Path::new(&sub).join(".gitmodules");
        identify(&sub).await;
        run(&sub, &["checkout", "-q", &tip]).await;
        let update_is = |mode: &str| {
            let said = std::fs::read_to_string(&file).unwrap();
            let kept = said.lines().filter(|line| !line.contains("update"));
            let kept: Vec<_> = kept.collect();
            let said = format!("{}\n\tupdate = {mode}\n", kept.join("\n"));
            std::fs::write(&file, said).unwrap();
        };
        match case {
            "gone from disk" => std::fs::remove_file(&file).unwrap(),
            "changed on disk" => {
                update_is("none");
                run(&sub, &["commit", "-qm", "none", ".gitmodules"]).await;
                update_is("checkout");
            }
            _ => {
                run(&sub, &["rm", "-q", "--cached", ".gitmodules"]).await;
                run(&sub, &["commit", "-qm", "without"]).await;
            }
        }
        let at = run(&sub, &["rev-parse", "HEAD"]).await;
        b.record(&b.repo, "sub", &at).await;
        refused_update(&b, "repo/sub/deep", async |b| update(b, None, false).await).await;
        let deep = format!("{sub}/deep");
        assert_eq!(run(&deep, &["rev-parse", "HEAD"]).await, deep_tip);
    }
}

/// Only the user's own commit moves the nested one, and that commit stays in the result.
#[tokio::test]
async fn updating_a_submodule_by_rebase_or_merge_that_keeps_a_move_of_the_one_inside_it() {
    for mode in ["merge", "rebase"] {
        println!("{mode}");
        let b = Bench::new().await;
        let (_, deep_tip) = nested(&b).await;
        let (mid, sub) = (b.beside("mid"), b.sub());
        run(&mid, &["switch", "-qc", "other", "HEAD~1"]).await;
        write(&mid, "theirs.txt", "theirs\n");
        run(&mid, &["add", "theirs.txt"]).await;
        run(&mid, &["commit", "-qm", "theirs"]).await;
        let tip = run(&mid, &["rev-parse", "HEAD"]).await;
        run(&sub, &["fetch", "-q", "origin"]).await;
        identify(&sub).await;
        b.record(&sub, "deep", &deep_tip).await;
        run(&sub, &["commit", "-qm", "own"]).await;
        b.record(&b.repo, "sub", &tip).await;
        run(&b.repo, &["config", "submodule.sub.update", mode]).await;
        refused_update(&b, "repo/sub/deep", async |b| update(b, None, false).await).await;
        assert_eq!(read(&sub, "theirs.txt"), "theirs\n");
        let deep = format!("{sub}/deep");
        assert_eq!(run(&deep, &["rev-parse", "HEAD"]).await, deep_tip);
    }
}

/// The names in a commit are anybody's text, and Windows signs the user in to a server that it is
/// asked to open a path on. The hook fails the test before anything is opened.
#[tokio::test]
async fn a_nested_submodule_named_as_a_network_path_never_reaches_the_disk() {
    let b = Bench::new().await;
    b.submodule_behind(Shape::File).await;
    let sub = b.sub();
    identify(&sub).await;
    let base = run(&sub, &["rev-parse", "HEAD"]).await;
    let given = async |args: &[&str], input: &str| {
        let made = run_git_raw_input(Some(&sub), args, Some(input), TEST_GIT_HANG_GUARD).await;
        let made = made.unwrap();
        assert_eq!(made.code, 0, "{}", made.stderr);
        made.stdout_lossy().trim().to_string()
    };
    let name = r"\\server.invalid\share\x";
    let modules = "[submodule \"plain\"]\n\tpath = plain\n\turl = ./plain\n";
    let modules = given(&["hash-object", "-w", "--stdin"], modules).await;
    let mut tree = format!("100644 blob {modules}\t.gitmodules\0");
    for path in [name, "plain"] {
        tree.push_str(&format!("160000 commit {base}\t{path}\0"));
    }
    let tree = given(&["mktree", "-z"], &tree).await;
    let crafted = ["commit-tree", &tree, "-p", &base, "-m", "crafted"];
    let crafted = run(&sub, &crafted).await;
    let listed = run(&sub, &["ls-tree", "-z", &crafted]).await;
    assert!(listed.contains(name), "{listed:?}");
    b.record(&b.repo, "sub", &crafted).await;
    b.block_in(&sub, Shape::File).await;

    let looked = Arc::new(Mutex::new(Vec::new()));
    let log = looked.clone();
    let hook = move |path: &str| {
        assert!(!path.contains("server.invalid"), "about to open {path}");
        log.lock().unwrap().push(path.to_string());
    };
    let update = submodule::SubmoduleUpdate {
        spec: None,
        inits: true,
        is_remote: false,
        mode: None,
    };
    let looking = submodule::refuse_update_over_links(&b.repo, &update);
    let answer = submodule::LOOK_HOOK.scope(Box::new(hook), looking).await;
    answer.unwrap();
    assert_eq!(*looked.lock().unwrap(), ["sub", "plain"]);
}

#[tokio::test]
async fn every_submodule_is_looked_into_before_the_first_one_moves() {
    for remote in [false, true] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        let (lib, first) = (b.beside("lib"), format!("{}/first", b.repo));
        run(&b.repo, &["submodule", "--quiet", "add", &lib, "first"]).await;
        run(&first, &["checkout", "-q", "HEAD~1"]).await;
        commit(&b.repo, "first").await;
        for name in ["first", "sub"] {
            b.record(&b.repo, name, &tip).await;
        }
        b.block_in(&b.sub(), Shape::File).await;
        let before = held(&first, "HEAD").await;
        let answer = update(&b, None, remote).await;
        assert_eq!(held(&first, "HEAD").await, before, "{answer:?}");
        refused_update(&b, "repo/sub", async |b| update(b, None, remote).await).await;
        assert_eq!(run(&first, &["rev-parse", "HEAD"]).await, tip);
    }
}

#[tokio::test]
async fn updating_a_submodule_by_rebase_or_merge_to_a_file_where_the_junction_is() {
    for mode in ["rebase", "merge"] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        let sub = b.sub();
        b.record(&b.repo, "sub", &tip).await;
        run(&b.repo, &["config", "submodule.sub.update", mode]).await;
        identify(&sub).await;
        write(&sub, "own.txt", "own\n");
        commit(&sub, "own").await;
        b.block_in(&sub, Shape::File).await;
        println!("{mode}");
        refused_update(&b, "repo/sub", async |b| update(b, None, false).await).await;
        assert_eq!(read(&sub, "own.txt"), "own\n");
        assert_eq!(read(&sub, "node_modules"), "tracked\n");
    }
}

/// The stash writes the tracked file `x` back, over the folder that holds the junction.
#[tokio::test]
async fn updating_a_submodule_where_git_stashes_its_changes_itself() {
    for mode in ["rebase", "merge"] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        let sub = b.sub();
        run(&b.repo, &["config", "submodule.sub.update", mode]).await;
        identify(&sub).await;
        run(&sub, &["config", &format!("{mode}.autoStash"), "true"]).await;
        write(&sub, "x", "x\n");
        let own = commit(&sub, "x").await;
        b.folder_for_x(&sub).await;

        b.record(&b.repo, "sub", &own).await;
        update(&b, None, false).await.unwrap();
        b.assert_untouched("at its commit already");

        b.record(&b.repo, "sub", &tip).await;
        println!("{mode}");
        refused_update(&b, "repo/sub", async |b| update(b, None, false).await).await;
        assert_eq!(read(&sub, "node_modules"), "tracked\n");
    }
}

/// Asserts that an update refuses to fill a folder of `sub` that holds the junction `link`, and
/// that it works once that is deleted.
async fn refused_to_fill(b: &Bench, path: Option<&str>, link: &str) {
    let before = held(&b.repo, "HEAD").await;
    let said = update(b, path, false).await.unwrap_err().to_string();
    b.assert_untouched(&said);
    assert_eq!(held(&b.repo, "HEAD").await, before);
    let link = whole_path(b.sub()).join(link);
    let (named, rest) = said
        .strip_prefix("Submodule update stopped: ")
        .and_then(|said| said.split_once(" is a link to "))
        .expect(&said);
    assert_eq!(
        whole_path(Path::new(named).parent().unwrap()),
        link.parent().unwrap()
    );
    let (target, rest) = rest.split_once(", in ").expect(rest);
    assert_eq!(whole_path(target), whole_path(&b.behind));
    assert_eq!(
        rest,
        "a submodule's folder that Git is about to fill. Nothing was changed. Delete the link \
         itself, not the folder it leads to, then try again."
    );
    std::fs::remove_dir(named).unwrap();
    assert!(!is_there(&link));
    update(b, path, false).await.unwrap();
    assert_eq!(read(&b.sub(), "node_modules"), "tracked\n");
    b.assert_untouched("once the link is gone");
}

/// Git connects the folder again to the clone it kept, and writes everything there by force.
#[tokio::test]
async fn updating_a_submodule_that_was_taken_down_with_a_junction_made_in_its_folder() {
    for (path, link) in [(None, "node_modules"), (Some("sub"), "a/b")] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(Shape::File).await;
        b.record(&b.repo, "sub", &tip).await;
        run(&b.repo, &["submodule", "deinit", "-q", "-f", "sub"]).await;
        b.link(&b.sub(), link);
        refused_to_fill(&b, path, link).await;
    }
}

/// The clone's settings don't name the folder: git goes by where it runs, the app can't be sure.
async fn unread_submodule(b: &Bench) {
    let tip = b.submodule_behind(Shape::File).await;
    b.record(&b.repo, "sub", &tip).await;
    let config = b.beside("repo/.git/modules/sub/config");
    let unset = ["config", "--file", &config, "--unset", "core.worktree"];
    run(&b.repo, &unset).await;
}

#[tokio::test]
async fn updating_a_submodule_that_the_app_cant_read() {
    let b = Bench::new().await;
    unread_submodule(&b).await;
    assert_eq!(own_fetches(update(&b, None, false)).await, 0);
    assert_eq!(read(&b.sub(), "node_modules"), "tracked\n");

    let b = Bench::new().await;
    unread_submodule(&b).await;
    b.block_in(&b.sub(), Shape::File).await;
    refused_to_fill(&b, None, "node_modules").await;
}

/// The clone has no trees, and git fetches them as it goes.
async fn treeless_submodule(b: &Bench) -> String {
    let tip = b.submodule_behind(Shape::File).await;
    let (lib, sub) = (b.beside("lib"), b.sub());
    run(&lib, &["config", "uploadpack.allowFilter", "true"]).await;
    run(&lib, &["config", "uploadpack.allowAnySHA1InWant", "true"]).await;
    run(&b.repo, &["submodule", "deinit", "-q", "-f", "sub"]).await;
    std::fs::remove_dir_all(b.beside("repo/.git/modules/sub")).unwrap();
    // A clone by path takes no filter.
    let url = format!("file:///{}", lib.replace('\\', "/"));
    run(&b.repo, &["config", "submodule.sub.url", &url]).await;
    let update = [
        "submodule",
        "--quiet",
        "update",
        "--init",
        "--filter=tree:0",
    ];
    run(&b.repo, &update).await;
    run(&sub, &["fetch", "-q", "origin"]).await;
    let trees = ["rev-list", "--objects", "--missing=print", &tip, "--"];
    assert!(run(&sub, &trees).await.contains('?'), "nothing is missing");
    b.record(&b.repo, "sub", &tip).await;
    tip
}

#[tokio::test]
async fn updating_a_submodule_whose_clone_lacks_the_trees() {
    let b = Bench::new().await;
    treeless_submodule(&b).await;
    assert_eq!(own_fetches(update(&b, None, false)).await, 0);
    assert_eq!(read(&b.sub(), "node_modules"), "tracked\n");

    let b = Bench::new().await;
    treeless_submodule(&b).await;
    b.block_in(&b.sub(), Shape::File).await;
    let said = update(&b, None, false).await.unwrap_err().to_string();
    b.assert_untouched(&said);
    let what = "and Git would delete everything in that folder to put its own file there.";
    assert!(said.contains(what), "{said}");

    for is_there in [true, false] {
        let b = Bench::new().await;
        let tip = treeless_submodule(&b).await;
        inner_link(&b).await;
        if is_there {
            update(&b, None, false).await.unwrap();
            assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
        } else {
            std::fs::rename(b.beside("lib"), b.beside("nowhere")).unwrap();
            let said = update(&b, None, false).await.unwrap_err().to_string();
            assert!(!said.contains("stopped: "), "{said}");
        }
        assert_eq!(read(&b.sub(), "own/link/a.txt"), "own\n");
    }
}

/// What git leaves alone, or answers for itself, is as before with the junction in it.
#[tokio::test]
async fn an_update_that_leaves_the_submodule_alone_works_over_the_junction() {
    let cases: [(&str, &[&[&str]], bool); 5] = [
        ("none", &[&["submodule.sub.update", "none"]], false),
        ("none", &[&["submodule.sub.update", "none"]], true),
        ("inactive", &[&["submodule.active", "other"]], false),
        ("inactive", &[&["submodule.active", "other"]], true),
        ("a command", &[&["submodule.sub.update", "!true"]], false),
    ];
    for (case, settings, remote) in cases {
        println!("{case}, remote: {remote}");
        let b = Bench::new().await;
        let tip = b.submodule().await;
        let before = held(&b.sub(), "HEAD").await;
        b.record(&b.repo, "sub", &tip).await;
        for setting in settings {
            run(&b.repo, &[&["config"], *setting].concat()).await;
        }
        if case == "inactive" {
            run(&b.repo, &["config", "--unset", "submodule.sub.active"]).await;
        }
        assert_eq!(own_fetches(update(&b, None, remote)).await, 0);
        b.assert_untouched(case);
        assert_eq!(held(&b.sub(), "HEAD").await, before);
        if case == "inactive" {
            // Git activates one that is named.
            refused_update(&b, "repo/sub", async |b| {
                update(b, Some("sub"), remote).await
            })
            .await;
        }
    }
}

#[tokio::test]
async fn an_update_past_a_submodule_with_a_merge_conflict_works() {
    let b = Bench::new().await;
    let tip = b.submodule().await;
    let now = run(&b.sub(), &["rev-parse", "HEAD"]).await;
    let sides = format!("160000 {tip} 1\tsub\n160000 {now} 2\tsub\n160000 {tip} 3\tsub\n");
    let sides = format!("0 {} 0\tsub\n{sides}", "0".repeat(40));
    let args = ["update-index", "--index-info"];
    let out = run_git_raw_input(Some(&b.repo), &args, Some(&sides), TEST_GIT_HANG_GUARD).await;
    assert_eq!(out.unwrap().code, 0);
    update(&b, None, false).await.unwrap();
    b.assert_untouched("unmerged");
    assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, now);
}

/// Neither a folder that isn't there nor one that is the user's own link stops an update.
#[tokio::test]
async fn an_update_isnt_stopped_over_a_folder_that_is_gone_or_a_link() {
    let b = Bench::new().await;
    let tip = b.submodule_behind(Shape::File).await;
    b.record(&b.repo, "sub", &tip).await;
    std::fs::remove_dir_all(b.sub()).unwrap();
    update(&b, None, false).await.unwrap();
    assert_eq!(read(&b.sub(), "node_modules"), "tracked\n");

    let b = Bench::new().await;
    b.submodule().await;
    let elsewhere = b.beside("elsewhere");
    std::fs::rename(b.sub(), &elsewhere).unwrap();
    link_inside(b.dir.path(), b.sub().as_ref(), elsewhere.as_ref());
    let answer = update(&b, None, false).await;
    b.assert_untouched(&answer);
    assert!(!format!("{answer:?}").contains("stopped: "), "{answer:?}");
}

/// The submodule is at another commit than the one recorded, which tracks a file where the
/// junction is. The pull doesn't touch it, and setting every submodule comes after the pull.
#[tokio::test]
async fn pulling_with_a_submodule_elsewhere_that_has_a_file_where_the_junction_is() {
    let cases = [
        ("ff-only", false),
        ("merge", false),
        ("rebase", false),
        ("merge", true),
    ];
    for (mode, stashes) in cases {
        println!("{mode}, stashes: {stashes}");
        let b = Bench::new().await;
        let tip = b.submodule().await;
        b.record(&b.repo, "sub", &tip).await;
        run(&b.repo, &["commit", "-qm", "sub moves"]).await;
        b.origin("main", Shape::Folder).await;
        // The guarded rebase needs to have seen the branch before it moved.
        run(&b.repo, &["update-ref", "refs/remotes/origin/main", "main"]).await;
        if mode != "ff-only" {
            write(&b.repo, "mine.txt", "mine\n");
            run(&b.repo, &["add", "mine.txt"]).await;
            run(&b.repo, &["commit", "-qm", "mine"]).await;
        }
        if stashes {
            b.edit();
        }
        run(&b.repo, &["config", "submodule.recurse", "true"]).await;
        let before = held(&b.sub(), "HEAD").await;
        let said = pull_in(&b, mode, stashes).await.unwrap_err().to_string();
        b.assert_untouched(&said);
        let (landed, refusal) = said.split_once('\n').expect(&said);
        let expected = "The pull is done, but its submodules weren't updated.";
        assert_eq!(landed, expected);
        assert!(refusal.starts_with("Submodule update stopped: "), "{said}");
        assert_eq!(held(&b.sub(), "HEAD").await, before);
        assert_eq!(read(&b.repo, "node_modules/kept.txt"), "tracked\n");
        let refusal = AppResult::<()>::Err(AppError::Command(refusal.to_string()));
        let link = b.named_link(&b.sub(), "Submodule update", &refusal);
        std::fs::remove_dir(link.unwrap()).unwrap();
        pull_in(&b, mode, stashes).await.unwrap();
        assert_eq!(run(&b.sub(), &["rev-parse", "HEAD"]).await, tip);
        b.assert_untouched("once the link is gone");
    }
}

#[tokio::test]
async fn choosing_a_submodule_commit_with_a_file_or_a_folder_where_the_junction_is() {
    for shape in [Shape::File, Shape::Folder, Shape::Nested] {
        let b = Bench::new().await;
        let tip = b.submodule_behind(shape).await;
        let sub = b.sub();
        run(&sub, &["fetch", "-q", "origin"]).await;
        b.block_in(&sub, shape).await;
        let now = run(&sub, &["rev-parse", "HEAD"]).await;
        let (state, repo) = (&b.state, b.repo.as_str());
        let chosen = submodule::git_submodule_set_commit_core(state, repo, "sub", &tip, &now);
        b.assert_untouched(chosen.await);
        assert_eq!(run(&sub, &["rev-parse", "HEAD"]).await, now);
    }
}

// Going back in an agent session.

const SESSION_BRANCH: &str = "gd/session/s1";

/// A session's own worktree after one turn, with the commit it goes back to.
async fn session(b: &Bench) -> (String, String) {
    write(&b.repo, "x", "x\n");
    let start = commit(&b.repo, "x").await;
    let wt = b.beside("wt");
    let add = ["worktree", "add", "-q", "-b", SESSION_BRANCH, &wt];
    run(&b.repo, &add).await;
    write(&wt, "f.txt", "by the turn\n");
    commit(&wt, "turn").await;
    (wt, start)
}

async fn go_back(b: &Bench, wt: &str, to: &str) -> AppResult<()> {
    let of = Logged::plain(wt, SESSION_BRANCH, "s1", to);
    let answer = crate::live::checkpoint::restore_worktree(&b.state, &of, 1, to).await;
    let answer = answer.map(|_| ());
    b.assert_untouched(&answer);
    answer
}

/// Goes back past the junction at `link`: it is gone, and the checkout holds the files of the
/// commit alone.
async fn go_back_past(b: &Bench, wt: &str, to: &str, link: &str) {
    go_back(b, wt, to).await.unwrap();
    assert_left(wt, to, link).await;
}

/// The checkout `wt` is at the commit `to` and holds its files alone, without the junction at
/// `link`.
async fn assert_left(wt: &str, to: &str, link: &str) {
    let left = Path::new(wt).join(link).symlink_metadata();
    assert!(!left.is_ok_and(|left| left.is_symlink()), "{link} is there");
    assert_eq!(run(wt, &["rev-parse", "HEAD"]).await, to);
    assert_eq!(run(wt, &["status", "--porcelain", "--ignored"]).await, "");
    let mut names = names_below(Path::new(wt));
    let is_gits = |name: &str| name == ".git" || name.starts_with(".git/");
    names.retain(|name| !is_gits(name) && Path::new(wt).join(name).is_file());
    let tracked = run(wt, &["ls-tree", "-r", "--name-only", to]).await;
    assert_eq!(names, tracked.lines().collect::<Vec<_>>());
}

/// [`session`], with a folder `away` in the commit it goes back to: `kept`, a file that is behind
/// the junction too, and one that isn't. The turn deleted it, and now a junction is there.
async fn session_without_away(b: &Bench, kept: &str) -> (String, String) {
    write(&b.repo, "away/kept.txt", kept);
    write(&b.repo, "away/more.txt", "tracked\n");
    let (wt, start) = session(b).await;
    std::fs::remove_dir_all(Path::new(&wt).join("away")).unwrap();
    commit(&wt, "without it").await;
    b.link(&wt, "away");
    (wt, start)
}

#[tokio::test]
async fn going_back_in_a_session_over_a_junction_git_lists_as_new() {
    let b = Bench::new().await;
    let (wt, start) = session(&b).await;
    b.link(&wt, "away");
    go_back_past(&b, &wt, &start, "away").await;
    let kept = ["for-each-ref", "--format=%(objectname)", "refs/gitdesktop/"];
    let kept = run(&wt, &kept).await;
    let shown = run(&wt, &["show", &format!("{kept}:away/kept.txt")]).await;
    assert_eq!(shown, read(&b.beside("behind"), "kept.txt").trim());
}

#[tokio::test]
async fn going_back_in_a_session_over_a_folder_that_holds_the_junction() {
    let b = Bench::new().await;
    let (wt, start) = session(&b).await;
    b.folder_for_x(&wt).await;
    let link = Path::new(&wt).join("x/away");
    let (data, before) = (link_data(&link), held(&wt, "HEAD").await);
    let error = go_back(&b, &wt, &start).await.unwrap_err().to_string();
    assert_eq!(
        error,
        "Going back would replace x, which git ignores, so nothing was restored. Move or delete \
         that file first."
    );
    assert_linked(&link, &data);
    assert_eq!(held(&wt, "HEAD").await, before);
}

#[tokio::test]
async fn going_back_in_a_session_over_a_folder_with_a_new_file_and_the_junction() {
    let b = Bench::new().await;
    let (wt, start) = session(&b).await;
    b.folder_for_x(&wt).await;
    write(&wt, "x/new.txt", "new\n");
    go_back_past(&b, &wt, &start, "x/away").await;
}

#[tokio::test]
async fn going_back_in_a_session_brings_a_file_that_was_behind_the_junction_too() {
    for is_equal in [true, false] {
        let b = Bench::new().await;
        let kept = match is_equal {
            true => read(&b.beside("behind"), "kept.txt"),
            false => "tracked\n".to_string(),
        };
        let (wt, start) = session_without_away(&b, &kept).await;
        go_back_past(&b, &wt, &start, "away").await;
        assert_eq!(read(&wt, "away/kept.txt"), kept);
    }
}

/// Goes back while `act` breaks it right before the first git with all of `words`, and gives the
/// error. The junction `away` is there again and nothing else changed; without what broke it the
/// same call works.
async fn fail_to_go_back<T: Send + 'static>(
    words: &[&str],
    act: impl Fn(&str) -> T + Send + Sync + 'static,
    mend: impl FnOnce(&str, T),
) -> AppError {
    let b = Bench::new().await;
    let (wt, start) = session_without_away(&b, "tracked\n").await;
    write(&wt, "own.txt", "own\n");
    let link = Path::new(&wt).join("away");
    let (data, before) = (link_data(&link), held(&wt, "HEAD").await);
    let kept = Arc::new(Mutex::new(None));
    let (keep, folder) = (kept.clone(), wt.clone());
    let act = move || *keep.lock().unwrap() = Some(act(&folder));
    let (answer, seen) = spawns_with(words, act, go_back(&b, &wt, &start)).await;
    assert!(!seen.is_empty(), "no git had {words:?}");
    let error = answer.unwrap_err();
    assert_linked(&link, &data);
    mend(&wt, kept.lock().unwrap().take().unwrap());
    assert_eq!(held(&wt, "HEAD").await, before);
    assert_eq!(read(&wt, "own.txt"), "own\n");
    go_back_past(&b, &wt, &start, "away").await;
    error
}

/// Others can read the file, and neither delete nor replace it.
fn hold(file: impl AsRef<Path>) -> std::fs::File {
    let mut open = std::fs::OpenOptions::new();
    open.read(true).share_mode(FILE_SHARE_READ);
    open.open(file).unwrap()
}

#[tokio::test]
async fn going_back_that_fails_half_way_puts_the_junction_back() {
    let hold_f = |wt: &str| hold(Path::new(wt).join("f.txt"));
    let error = fail_to_go_back(&["add"], hold_f, |_, held| drop(held)).await;
    let AppError::Command(said) = error else {
        panic!("{error:?}");
    };
    let lead = "Going back failed, so the files are as they were. Git said: ";
    assert!(said.starts_with(lead), "{said}");
    assert!(!said.contains("led to"), "{said}");
}

#[tokio::test]
async fn going_back_over_a_file_that_just_changed_puts_the_junction_back() {
    let edit = |wt: &str| write(wt, "f.txt", "edited meanwhile\n");
    let mend = |wt: &str, _| write(wt, "f.txt", "by the turn\n");
    let error = fail_to_go_back(&["write-tree"], edit, mend).await;
    let AppError::Git { stderr, .. } = &error else {
        panic!("{error:?}");
    };
    assert!(stderr.contains("'f.txt' not uptodate"), "{stderr}");
    assert!(!stderr.contains("led to"), "{stderr}");
}

#[tokio::test]
async fn going_back_that_cant_move_the_branch_puts_the_junction_back() {
    let lock = |wt: &str| {
        let refs = Path::new(wt).join("../repo/.git/refs/heads");
        let lock = refs.join(format!("{SESSION_BRANCH}.lock"));
        std::fs::write(&lock, "").unwrap();
        lock
    };
    let mend = |_: &str, lock: PathBuf| std::fs::remove_file(lock).unwrap();
    let error = fail_to_go_back(&["update-ref", "--stdin"], lock, mend).await;
    assert!(matches!(error, AppError::Git { .. }), "{error:?}");
}

#[tokio::test]
async fn going_back_that_cant_write_the_index_puts_the_junction_back() {
    let hold_index = |wt: &str| hold(Path::new(wt).join("../repo/.git/worktrees/wt/index"));
    let error = fail_to_go_back(&["add"], hold_index, |_, held| drop(held)).await;
    assert!(matches!(error, AppError::Io(_)), "{error:?}");
}

#[tokio::test]
async fn going_back_tells_of_a_junction_it_couldnt_make_again() {
    let b = Bench::new().await;
    let (wt, start) = session(&b).await;
    b.link(&wt, "deep/away");
    let deep = Path::new(&wt).join("deep");
    let place = deep.join("away");
    // The folder that held it becomes a file, and what the move would replace changes.
    let act = {
        let wt = wt.clone();
        move || {
            std::fs::remove_dir(&deep).unwrap();
            std::fs::write(&deep, "a file\n").unwrap();
            write(&wt, "f.txt", "edited meanwhile\n");
        }
    };
    let (answer, _) = spawns_with(&["--force-remove"], act, go_back(&b, &wt, &start)).await;
    let AppError::Git { stderr, .. } = answer.unwrap_err() else {
        panic!("another kind");
    };
    let (gits, ours) = stderr.split_once('\n').unwrap();
    assert!(gits.contains("'f.txt' not uptodate"), "{gits}");
    let lead = format!("{} led to ", place.display()).replace('/', "\\");
    assert!(ours.starts_with(&lead), "{ours}");
    assert!(ours.ends_with("What it led to wasn't touched."), "{ours}");
    assert_eq!(read(&wt, "deep"), "a file\n");
}

#[tokio::test]
async fn going_back_that_is_dropped_puts_the_junction_back() {
    // The link is out before each of these: git drops names from the index, tries the move out
    // and moves.
    for word in ["--force-remove", "-n", "-u"] {
        let b = Bench::new().await;
        let (wt, start) = session(&b).await;
        b.link(&wt, "away");
        let link = Path::new(&wt).join("away");
        let data = link_data(&link);
        let was_out = Arc::new(Mutex::new(None));
        let reached = Arc::new(tokio::sync::Notify::new());
        let hook = {
            let (was_out, reached, link) = (was_out.clone(), reached.clone(), link.clone());
            Arc::new(move |args: &[&str]| {
                let is_it = args.contains(&word) && args.contains(&"-n") == (word == "-n");
                if is_it && was_out.lock().unwrap().is_none() {
                    *was_out.lock().unwrap() = Some(!is_there(&link));
                    reached.notify_one();
                }
            })
        };
        tokio::select! {
            biased;
            () = reached.notified() => {}
            answer = GIT_SPAWN_LOG.scope(hook, go_back(&b, &wt, &start)) => {
                panic!("ended before {word}: {answer:?}");
            }
        }
        assert_eq!(*was_out.lock().unwrap(), Some(true), "{word}");
        assert_linked(&link, &data);
        b.assert_untouched(word);
    }
}

/// The verbs of the gits that going back runs on its copy of the index, but for the dry run.
async fn verbs_of_going_back(b: &Bench, wt: &str, to: &str) -> String {
    let own = ["core.splitIndex=false"];
    let (answer, seen) = spawns_with(&own, || {}, go_back(b, wt, to)).await;
    answer.unwrap();
    let verb = |argv: &Vec<String>| {
        let at = argv.iter().position(|word| word == own[0]).unwrap();
        argv[at + 1].clone()
    };
    seen.iter().map(verb).collect::<Vec<_>>().join(" ")
}

#[tokio::test]
async fn going_back_without_a_junction_runs_nothing_but_the_look() {
    let b = Bench::new().await;
    let (wt, start) = session(&b).await;
    write(&wt, "own.txt", "own\n");
    let turn = run(&wt, &["rev-parse", "HEAD"]).await;
    let kept = "add write-tree commit-tree update-ref";
    let look = "cat-file config diff-index ls-files";
    assert_eq!(
        verbs_of_going_back(&b, &wt, &start).await,
        format!("{kept} {look} read-tree update-ref")
    );
    run(&wt, &["reset", "-q", "--hard", &turn]).await;
    write(&wt, "own.txt", "own\n");
    b.link(&wt, "away");
    assert_eq!(
        verbs_of_going_back(&b, &wt, &start).await,
        format!(
            "{kept} {look} cat-file config ls-files update-index write-tree read-tree update-ref"
        )
    );
}
