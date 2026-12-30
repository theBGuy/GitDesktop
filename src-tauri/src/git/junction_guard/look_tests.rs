//! What the look answers, over real repositories. Trees are made in an index of their own, so that
//! nothing but the test itself touches the checkout.

#![cfg(windows)]

use std::cell::RefCell;
use std::io::Error;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::on_windows::{
    look, steps_of, unanswered, unread, After, Eyes, Step, Through, What, Will,
};
use super::{
    patches_after, refuse, refuse_elsewhere, refuse_switch, refuse_with, take_out, take_out_with,
    Ff, Git, InFolder, ToCome, Writes,
};
use crate::error::{AppError, AppResult};
use crate::git::ignored_guard::tests::run;
use crate::git::junctions::test_support::{
    assert_linked, assert_whole, is_there, link_inside, outside,
};
use crate::git::junctions::{Disk, REAL};
use crate::git::runner::{
    run_git_raw_env, run_git_raw_input, run_git_raw_input_env, GitOutput, TEST_GIT_HANG_GUARD,
};

const FILE: &str = "100644";
const SUBMODULE: &str = "160000";
/// Takes a path out of the tree.
const GONE: &str = "0";

/// A commit that no repository here has.
const ELSEWHERE: &str = "0123456789012345678901234567890123456789";

type Entry<'a> = (&'a str, &'a str);

struct Bench {
    dir: tempfile::TempDir,
    repo: String,
    behind: PathBuf,
    /// The first commit: `f.txt` alone.
    base: String,
}

impl Bench {
    async fn new() -> Self {
        let dir = tempfile::Builder::new()
            .prefix("gd-junction-look-")
            .tempdir()
            .unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let repo = repo.to_string_lossy().into_owned();
        init(&repo).await;
        write(&repo, "f.txt", "base\n");
        let base = commit_all(&repo, "base").await;
        let behind = outside(dir.path(), "behind");
        Self {
            dir,
            repo,
            behind,
            base,
        }
    }

    async fn git(&self, args: &[&str]) -> String {
        run(&self.repo, args).await
    }

    fn at(&self, name: &str) -> PathBuf {
        Path::new(&self.repo).join(name)
    }

    /// Makes `name` a junction to the folder outside, and gives its bytes.
    fn link(&self, name: &str) -> Vec<u8> {
        self.link_to(name, &self.behind)
    }

    fn link_to(&self, name: &str, target: &Path) -> Vec<u8> {
        let link = self.at(name);
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        link_inside(self.dir.path(), &link, target)
    }

    /// A commit after `parents` whose tree is that of the first one, less and plus `entries`.
    async fn commit(&self, parents: &[&str], entries: &[Entry<'_>]) -> String {
        let index = self.dir.path().join("index-of-its-own");
        let index = index.to_string_lossy().into_owned();
        let _ = std::fs::remove_file(&index);
        let env = [("GIT_INDEX_FILE", index.as_str())];
        let git = async |args: &[&str], input: Option<&str>| {
            // Names that Windows can't hold are to get in.
            let args = [&["-c", "core.protectNTFS=false"], args].concat();
            let limit = TEST_GIT_HANG_GUARD;
            let out = run_git_raw_input_env(Some(&self.repo), &args, input, &env, limit).await;
            let out = out.unwrap().exit_verdict().unwrap();
            out.stdout_lossy().trim().to_string()
        };
        if let Some(first) = parents.first() {
            git(&["read-tree", first], None).await;
        }
        let blob = git(&["hash-object", "-w", "--stdin"], Some("tracked\n")).await;
        let line = |(mode, path): &Entry| {
            let id = match *mode {
                SUBMODULE => ELSEWHERE,
                _ => &blob,
            };
            format!("{mode} {id}\t{path}\0")
        };
        let lines: String = entries.iter().map(line).collect();
        git(&["update-index", "-z", "--index-info"], Some(&lines)).await;
        let tree = git(&["write-tree"], None).await;
        let parents = parents.iter().flat_map(|parent| ["-p", parent]);
        let args: Vec<_> = ["commit-tree", &tree, "-m", "made"]
            .into_iter()
            .chain(parents)
            .collect();
        git(&args, None).await
    }

    /// Adds `name` to the index alone.
    async fn stage(&self, mode: &str, name: &str) {
        let blob = self.git(&["rev-parse", "HEAD:f.txt"]).await;
        let id = match mode {
            SUBMODULE => ELSEWHERE,
            _ => &blob,
        };
        let entry = format!("{mode},{id},{name}");
        self.git(&["update-index", "--add", "--cacheinfo", &entry])
            .await;
    }

    /// Makes `commit` the current one. The checkout and its index stay.
    async fn head_is(&self, commit: &str) {
        self.git(&["update-ref", "HEAD", commit]).await;
    }

    async fn look(&self, writes: Writes<'_>) -> Vec<(String, What)> {
        self.answer(&[writes]).await.unwrap()
    }

    async fn answer(&self, writes: &[Writes<'_>]) -> AppResult<Vec<(String, What)>> {
        let hits = look(&InFolder(&self.repo), &self.repo, writes).await?;
        Ok(hits.into_iter().map(|h| (h.link.at, h.what)).collect())
    }

    /// The hits of a move from the first commit plus `before` to the first commit plus `after`.
    async fn moves(&self, before: &[Entry<'_>], after: &[Entry<'_>]) -> Vec<(String, What)> {
        let head = self.commit(&[&self.base], before).await;
        let to = self.commit(&[&self.base], after).await;
        self.head_is(&head).await;
        self.look(moving(&to)).await
    }

    async fn steps(&self, write: Writes<'_>) -> Vec<(After, Vec<(String, Will)>)> {
        let steps = steps_of(&InFolder(&self.repo), &write, false).await;
        let plain = |step: Step| (step.after, step.paths);
        steps.unwrap().into_iter().map(plain).collect()
    }
}

async fn init(folder: &str) {
    run(folder, &["init", "-q", "-b", "main"]).await;
    run(folder, &["config", "user.name", "Test"]).await;
    run(folder, &["config", "user.email", "test@example.com"]).await;
}

fn write(folder: &str, name: &str, text: &str) {
    let path = Path::new(folder).join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

async fn commit_all(folder: &str, subject: &str) -> String {
    run(folder, &["add", "-A"]).await;
    run(folder, &["commit", "-qm", subject]).await;
    run(folder, &["rev-parse", "HEAD"]).await
}

fn moving(to: &str) -> Writes<'_> {
    Writes::Move {
        to,
        recurses: false,
    }
}

fn merging(from: &str) -> Writes<'_> {
    Writes::Merge {
        from,
        ff: Ff::Unsaid,
        recurses: false,
    }
}

fn rebasing<'a>(onto: &'a str, upstream: &'a str) -> Writes<'a> {
    Writes::Rebase {
        onto,
        upstream,
        recurses: false,
    }
}

fn indexed(paths: &[String]) -> Writes<'_> {
    Writes::Indexed {
        paths,
        recurses: false,
    }
}

fn resetting(to: &str) -> Writes<'_> {
    Writes::Reset {
        to,
        only: &[],
        recurses: false,
    }
}

fn hit(link: &str, what: What) -> (String, What) {
    (link.to_string(), what)
}

fn in_folder(name: &str) -> What {
    What::InFolder(name.to_string())
}

fn files(paths: &[&str]) -> Vec<(String, Will)> {
    all(paths, Will::File)
}

fn all(paths: &[&str], will: Will) -> Vec<(String, Will)> {
    let one = |path: &&str| (path.to_string(), will.clone());
    paths.iter().map(one).collect()
}

fn tree(rev: &str) -> After {
    After::Tree(rev.to_string())
}

fn owned(texts: &[&str]) -> Vec<String> {
    texts.iter().map(|text| text.to_string()).collect()
}

// What counts.

#[tokio::test]
async fn a_junction_where_a_file_will_be_counts() {
    let b = Bench::new().await;
    b.link("away");
    let hits = b.moves(&[], &[(FILE, "away")]).await;
    assert_eq!(hits, [hit("away", What::File)]);
}

#[tokio::test]
async fn a_junction_above_a_path_counts_once() {
    let b = Bench::new().await;
    b.link("in/away");
    let after = [(FILE, "in/away/kept.txt"), (FILE, "in/away/deep/new.txt")];
    let hits = b.moves(&[], &after).await;
    assert_eq!(hits, [hit("in/away", What::Written)]);
}

#[tokio::test]
async fn a_junction_in_a_folder_that_becomes_a_file_counts() {
    let b = Bench::new().await;
    b.link("in/box/deep/away");
    let hits = b.moves(&[], &[(FILE, "in/box")]).await;
    assert_eq!(hits, [hit("in/box/deep/away", in_folder("in/box"))]);
}

#[tokio::test]
async fn a_checkout_without_a_junction_has_no_hits() {
    let b = Bench::new().await;
    write(&b.repo, "box/own.txt", "own\n");
    write(&b.repo, "plain.txt", "own\n");
    let after = [(FILE, "box"), (FILE, "plain.txt"), (FILE, "new/file")];
    assert_eq!(b.moves(&[], &after).await, []);
    // One that git doesn't come near.
    b.link("elsewhere/away");
    assert_eq!(b.moves(&[], &after).await, []);
}

/// As pnpm makes them, and as a workspace links another package of the project.
#[tokio::test]
async fn of_the_links_in_a_folder_only_those_that_lead_out_count() {
    let b = Bench::new().await;
    write(&b.repo, "node_modules/.pnpm/a/index.js", "1");
    write(&b.repo, "packages/b/index.js", "1");
    b.link_to("node_modules/a", &b.at("node_modules/.pnpm/a"));
    let after = [(FILE, "node_modules")];
    assert_eq!(b.moves(&[], &after).await, []);
    b.link_to("node_modules/b", &b.at("packages/b"));
    let hits = b.moves(&[], &after).await;
    assert_eq!(hits, [hit("node_modules/b", in_folder("node_modules"))]);
}

/// Git leaves a link at the place of a file that goes, and deletes files through one above it.
#[tokio::test]
async fn a_path_that_goes_counts_only_below_a_junction() {
    let b = Bench::new().await;
    b.link("x");
    assert_eq!(b.moves(&[(FILE, "x")], &[]).await, []);
    b.link("d");
    let hits = b.moves(&[(FILE, "d/kept.txt")], &[]).await;
    assert_eq!(hits, [hit("d", What::Deleted)]);
    // One link, in the way of three paths: the worst is what to say of it.
    let hits = b
        .moves(&[(FILE, "x/kept.txt"), (FILE, "x/z")], &[(FILE, "x")])
        .await;
    assert_eq!(hits, [hit("x", What::File)]);
}

#[tokio::test]
async fn a_submodule_is_no_file_to_put_there() {
    let b = Bench::new().await;
    write(&b.repo, "sub/own.txt", "own\n");
    b.link("sub/away");
    b.link("linked");
    let after = [(SUBMODULE, "sub"), (SUBMODULE, "linked")];
    assert_eq!(b.moves(&[], &after).await, []);
    // Git deletes the whole checkout of a submodule to put a file there (measured, 2.51.1).
    let hits = b.moves(&[(SUBMODULE, "sub")], &[(FILE, "sub")]).await;
    assert_eq!(hits, [hit("sub/away", in_folder("sub"))]);
    let hits = b.moves(&[], &[(SUBMODULE, "linked/sub")]).await;
    assert_eq!(hits, [hit("linked", What::Written)]);
}

#[tokio::test]
async fn a_path_in_another_letter_case_finds_the_junction() {
    let b = Bench::new().await;
    b.link("away");
    let hits = b.moves(&[], &[(FILE, "Away")]).await;
    assert_eq!(hits, [hit("Away", What::File)]);
    let both = [(FILE, "AWAY/new.txt"), (FILE, "Away/new.txt")];
    let hits = b.moves(&[], &both).await;
    assert_eq!(hits, [hit("AWAY", What::Written)], "one link is named once");
}

#[tokio::test]
async fn a_junction_that_git_tracks_files_through_counts_unless_it_stays_so() {
    let b = Bench::new().await;
    b.link("away");
    let (kept, new) = ((FILE, "away/kept.txt"), (FILE, "away/new.txt"));
    assert_eq!(b.moves(&[kept], &[kept, new]).await, [], "both");
    assert_eq!(b.moves(&[kept, new], &[new]).await, [], "both, one goes");
    let after = b.moves(&[], &[kept]).await;
    assert_eq!(after, [hit("away", What::Written)], "only after");
    let before = b.moves(&[kept], &[]).await;
    assert_eq!(before, [hit("away", What::Deleted)], "only before");
    let submodule = b.moves(&[(SUBMODULE, "away")], &[kept]).await;
    assert_eq!(submodule, [hit("away", What::Written)], "no folder before");
}

/// A tree from Linux can have such names. Nothing can stand there, and a colon opens a stream.
#[tokio::test]
async fn a_name_that_windows_cant_hold_is_no_hit_and_no_error() {
    let b = Bench::new().await;
    b.link("a");
    let long = "n".repeat(300);
    let after = [
        "a:b", "a*b", "a.", "con", "a ", "a|b/c", "a\"b", "a?/x", &long,
    ];
    let after = after.map(|name| (FILE, name));
    assert_eq!(b.moves(&[], &after).await, []);
}

/// Git takes the link itself out of the way, so what is behind one counts for nothing.
#[tokio::test]
async fn a_symbolic_link_is_no_way_to_a_junction() {
    const NO_PRIVILEGE: i32 = 1314;
    let b = Bench::new().await;
    link_inside(
        b.dir.path(),
        &b.behind.join("away"),
        &b.dir.path().join("repo"),
    );
    match std::os::windows::fs::symlink_dir(&b.behind, b.at("symbolic")) {
        Err(e) if e.raw_os_error() == Some(NO_PRIVILEGE) => {
            println!("skipped: this user can't make symbolic links");
            return;
        }
        made => made.unwrap(),
    }
    let after = [(FILE, "symbolic/away"), (FILE, "symbolic/away/x")];
    assert_eq!(b.moves(&[], &after).await, []);
    assert_eq!(b.moves(&[], &[(FILE, "symbolic")]).await, []);
}

#[tokio::test]
async fn a_path_that_a_sparse_checkout_leaves_out_is_no_hit() {
    let b = Bench::new().await;
    b.link("out/away");
    let to = b.commit(&[&b.base], &[(FILE, "out/away")]).await;
    let found = [hit("out/away", What::File)];
    assert_eq!(b.look(moving(&to)).await, found);
    for (rules, is_left_out) in [
        (&["--cone", "src"][..], true),
        (&["--cone", "src", "out"], false),
        (&["--no-cone", "/*", "!/out/"], true),
        (&["--no-cone", "/*", "!/src/"], false),
    ] {
        b.git(&[&["sparse-checkout", "set"], rules].concat()).await;
        let expected = if is_left_out { &[][..] } else { &found };
        assert_eq!(b.look(moving(&to)).await, expected, "{rules:?}");
    }
    b.git(&["sparse-checkout", "set", "--cone", "src"]).await;
    b.git(&["config", "--worktree", "core.sparseCheckout", "false"])
        .await;
    assert_eq!(b.look(moving(&to)).await, found, "switched off");
}

// Submodules that git moves along.

/// `sub`, a submodule at its first commit, which has `l.txt`. The second one, given with it, also
/// has `node_modules`, and is there.
async fn with_submodule(b: &Bench) -> (String, String) {
    let lib = b.dir.path().join("lib");
    std::fs::create_dir(&lib).unwrap();
    let lib = lib.to_string_lossy().into_owned();
    init(&lib).await;
    write(&lib, "l.txt", "lib\n");
    commit_all(&lib, "lib").await;
    b.git(&["submodule", "--quiet", "add", &lib, "sub"]).await;
    commit_all(&b.repo, "sub").await;
    write(&lib, "node_modules", "tracked\n");
    let tip = commit_all(&lib, "brings it").await;
    let sub = format!("{}/sub", b.repo);
    run(&sub, &["fetch", "-q", "origin"]).await;
    let pointer = |id: &str| format!("160000,{id},sub");
    b.git(&["update-index", "--cacheinfo", &pointer(&tip)])
        .await;
    b.git(&["commit", "-qm", "moves sub"]).await;
    let moves = b.git(&["rev-parse", "HEAD"]).await;
    b.git(&["reset", "-q", "--soft", "HEAD~1"]).await;
    b.git(&["reset", "-q"]).await;
    (sub, moves)
}

#[tokio::test]
async fn a_submodule_that_moves_along_is_looked_at() {
    let b = Bench::new().await;
    let (_, to) = with_submodule(&b).await;
    b.link("sub/node_modules");
    let along = Writes::Move {
        to: &to,
        recurses: true,
    };
    assert_eq!(b.look(along).await, [], "the setting is off");
    b.git(&["config", "submodule.recurse", "true"]).await;
    let found = [hit("sub/node_modules", What::File)];
    assert_eq!(b.look(along).await, found);
    assert_eq!(b.look(moving(&to)).await, [], "told not to");
    // A setting that hides its moves from a list of changes.
    b.git(&["config", "submodule.sub.ignore", "all"]).await;
    assert_eq!(b.look(along).await, found);

    let said = refuse(&b.repo, "Switch", &[along]).await.unwrap_err();
    let said = said.to_string();
    let lead = "Switch stopped: sub/node_modules is a link to ";
    assert!(said.starts_with(lead), "{said}");

    // Its commit isn't here: git's to refuse.
    let nowhere = b.commit(&["HEAD"], &[(SUBMODULE, "sub")]).await;
    let nowhere = Writes::Move {
        to: &nowhere,
        recurses: true,
    };
    assert_eq!(b.look(nowhere).await, []);

    // A folder that is itself a link is another checkout, and one without `.git` is none.
    std::fs::rename(b.at("sub"), b.dir.path().join("sub")).unwrap();
    b.link_to("sub", &b.dir.path().join("sub"));
    assert_eq!(b.look(along).await, []);
}

/// A pull moves submodules after its merge or its rebase, and `restore` by force.
#[tokio::test]
async fn every_call_that_moves_submodules_has_them_looked_at() {
    let b = Bench::new().await;
    let (_, to) = with_submodule(&b).await;
    b.link("sub/node_modules");
    b.git(&["config", "submodule.recurse", "true"]).await;
    let found = [hit("sub/node_modules", What::File)];
    let head = b.git(&["rev-parse", "HEAD"]).await;
    let paths = owned(&["sub"]);
    b.git(&["read-tree", &to]).await;
    for (recurses, expected) in [(true, &found[..]), (false, &[])] {
        for write in [
            Writes::Merge {
                from: &to,
                ff: Ff::Unsaid,
                recurses,
            },
            Writes::Rebase {
                onto: &to,
                upstream: &head,
                recurses,
            },
            Writes::Indexed {
                paths: &paths,
                recurses,
            },
        ] {
            assert_eq!(b.look(write).await, expected, "{write:?}");
        }
    }
    // Of a rebase only the first step moves them: the pull goes by what it landed on.
    let onto = b.commit(&[&head], &[(FILE, "new")]).await;
    b.head_is(&to).await;
    let replays = Writes::Rebase {
        onto: &onto,
        upstream: &head,
        recurses: true,
    };
    assert_eq!(b.look(replays).await, []);
}

/// Git puts back every tracked file of it, whether its commit changes or not.
#[tokio::test]
async fn a_submodule_that_is_reset_along_is_looked_at() {
    let b = Bench::new().await;
    with_submodule(&b).await;
    std::fs::remove_file(b.at("sub/l.txt")).unwrap();
    b.link("sub/l.txt");
    let along = Writes::Reset {
        to: "HEAD",
        only: &[],
        recurses: true,
    };
    assert_eq!(b.look(along).await, [], "the setting is off");
    b.git(&["config", "submodule.recurse", "true"]).await;
    assert_eq!(b.look(along).await, [hit("sub/l.txt", What::File)]);
    assert_eq!(b.look(resetting("HEAD")).await, [], "told not to");
}

// What each kind of call writes.

#[tokio::test]
async fn a_move_writes_what_differs_from_head() {
    let b = Bench::new().await;
    let before = [(FILE, "goes"), (FILE, "stays"), (SUBMODULE, "to-file")];
    let head = b.commit(&[&b.base], &before).await;
    let after = [
        (GONE, "f.txt"),
        (FILE, "stays"),
        (FILE, "new"),
        ("100755", "run"),
        ("120000", "symbolic"),
        (SUBMODULE, "sub"),
        (FILE, "to-file"),
    ];
    let to = b.commit(&[&b.base], &after).await;
    b.head_is(&head).await;
    let expected = [
        all(&["f.txt", "goes"], Will::Gone),
        files(&["new", "run"]),
        all(&["sub"], Will::Submodule(ELSEWHERE.into())),
        files(&["symbolic", "to-file"]),
    ];
    assert_eq!(b.steps(moving(&to)).await, [(tree(&to), expected.concat())]);
    assert_eq!(b.steps(moving(&head)).await, [(tree(&head), vec![])]);
}

#[tokio::test]
async fn without_a_commit_yet_everything_is_written() {
    let b = Bench::new().await;
    let from = b.commit(&[&b.base], &[(FILE, "new")]).await;
    b.git(&["symbolic-ref", "HEAD", "refs/heads/unborn"]).await;
    let whole = [(tree(&from), files(&["f.txt", "new"]))];
    assert_eq!(b.steps(moving(&from)).await, whole);
    assert_eq!(b.steps(merging(&from)).await, whole);
    assert_eq!(b.steps(Writes::Undo).await, []);
    b.link("new");
    assert_eq!(b.look(moving(&from)).await, [hit("new", What::File)]);
}

#[tokio::test]
async fn a_merge_writes_what_its_side_changed() {
    let b = Bench::new().await;
    let from = b.commit(&[&b.base], &[(FILE, "theirs")]).await;
    let head = b.commit(&[&b.base], &[(FILE, "ours")]).await;
    b.head_is(&head).await;
    let write = merging(&from);
    assert_eq!(b.steps(write).await, [(tree(&from), files(&["theirs"]))]);
    let unrelated = b.commit(&[], &[(FILE, "a"), (FILE, "b/c")]).await;
    let write = merging(&unrelated);
    let expected = [(tree(&unrelated), files(&["a", "b/c"]))];
    assert_eq!(b.steps(write).await, expected);
}

#[tokio::test]
async fn a_reset_writes_the_side_of_the_tree() {
    let b = Bench::new().await;
    write(&b.repo, "deleted.txt", "1\n");
    write(&b.repo, "same.txt", "1\n");
    let to = commit_all(&b.repo, "more").await;
    write(&b.repo, "f.txt", "edited\n");
    std::fs::remove_file(b.at("deleted.txt")).unwrap();
    write(&b.repo, "staged.txt", "new\n");
    b.git(&["add", "staged.txt"]).await;
    write(&b.repo, "untracked.txt", "new\n");
    let changed = [
        files(&["deleted.txt", "f.txt"]),
        all(&["staged.txt"], Will::Gone),
    ];
    let expected = [(tree(&to), changed.concat())];
    assert_eq!(b.steps(resetting("HEAD")).await, expected);
    let only = owned(&[":(literal)f.txt", ":(literal)same.txt"]);
    let some = Writes::Reset {
        to: "HEAD",
        only: &only,
        recurses: false,
    };
    assert_eq!(b.steps(some).await, [(tree(&to), files(&["f.txt"]))]);
    // More than one call to git takes.
    let mut many: Vec<_> = (0..600)
        .map(|n| format!(":(literal){n}/{}", "x".repeat(100)))
        .collect();
    many.insert(0, ":(literal)deleted.txt".into());
    many.push(":(literal)f.txt".into());
    let many = Writes::Reset {
        to: "HEAD",
        only: &many,
        recurses: false,
    };
    let both = files(&["deleted.txt", "f.txt"]);
    assert_eq!(b.steps(many).await, [(tree(&to), both)]);
}

#[tokio::test]
async fn an_undo_writes_what_was_staged() {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    let head = commit_all(&b.repo, "x").await;
    std::fs::remove_file(b.at("x")).unwrap();
    b.link("x");
    b.stage(FILE, "staged.txt").await;
    let expected = [(tree(&head), all(&["staged.txt"], Will::Gone))];
    assert_eq!(b.steps(Writes::Undo).await, expected);
    // The link there is a change of the user's that isn't staged: git leaves it.
    assert_eq!(b.look(Writes::Undo).await, []);
    assert_eq!(b.look(resetting("HEAD")).await, [hit("x", What::File)]);
}

#[tokio::test]
async fn an_undo_writes_the_files_in_conflict() {
    let b = Bench::new().await;
    b.git(&["switch", "-qc", "other"]).await;
    write(&b.repo, "f.txt", "other\n");
    commit_all(&b.repo, "other").await;
    b.git(&["switch", "-q", "main"]).await;
    write(&b.repo, "f.txt", "main\n");
    let head = commit_all(&b.repo, "main").await;
    let args = ["merge", "other"];
    let out = run_git_raw_env(Some(&b.repo), &args, &[], TEST_GIT_HANG_GUARD).await;
    assert_ne!(out.unwrap().code, 0);
    let expected = [(tree(&head), files(&["f.txt"]))];
    assert_eq!(b.steps(Writes::Undo).await, expected);
}

#[tokio::test]
async fn a_pick_writes_what_its_commit_changed() {
    let b = Bench::new().await;
    let adds = b.commit(&[&b.base], &[(FILE, "new")]).await;
    let goes = b.commit(&[&adds], &[(GONE, "new"), (FILE, "f.txt")]).await;
    let side = b.commit(&[&b.base], &[(FILE, "side")]).await;
    let both = [(FILE, "side"), (FILE, "f.txt")];
    let merge = b.commit(&[&goes, &side], &both).await;
    let steps = async |commits: &[&str], is_revert, mainline| {
        let commits = owned(commits);
        let write = Writes::Picks {
            commits: &commits,
            is_revert,
            mainline,
        };
        b.steps(write).await
    };
    let gone = |paths: &[&str]| all(paths, Will::Gone);

    let changed = [files(&["f.txt"]), gone(&["new"])].concat();
    let picked = [
        (tree(&adds), files(&["new"])),
        (tree(&goes), changed.clone()),
    ];
    assert_eq!(steps(&[&adds, ELSEWHERE, &goes], false, None).await, picked);
    let reverted = [
        (tree(&adds), files(&["f.txt", "new"])),
        (tree(&b.base), gone(&["new"])),
    ];
    assert_eq!(steps(&[&goes, &adds], true, None).await, reverted);

    // The root commit, which has no parent.
    let root = [b.base.as_str()];
    let picked = [(tree(&b.base), files(&["f.txt"]))];
    assert_eq!(steps(&root, false, None).await, picked);
    let reverted = [(After::Nothing, gone(&["f.txt"]))];
    assert_eq!(steps(&root, true, None).await, reverted);

    // A merge, against the parent that is named.
    let first = [(tree(&merge), files(&["side"]))];
    assert_eq!(steps(&[&merge], false, Some(1)).await, first);
    assert_eq!(steps(&[&merge], false, None).await, first);
    let second = [(tree(&merge), files(&["f.txt"]))];
    assert_eq!(steps(&[&merge], false, Some(2)).await, second);
    let reverted = [(tree(&side), files(&["f.txt"]))];
    assert_eq!(steps(&[&merge], true, Some(2)).await, reverted);
    assert_eq!(steps(&[&merge], false, Some(3)).await, [], "git refuses");
    assert_eq!(steps(&[ELSEWHERE], false, None).await, []);
    assert_eq!(steps(&[], false, None).await, []);
}

#[tokio::test]
async fn a_rebase_writes_every_step_of_its_way() {
    let b = Bench::new().await;
    let adds = b.commit(&[&b.base], &[(FILE, "away")]).await;
    let goes = b.commit(&[&adds], &[(GONE, "away")]).await;
    let onto = b.commit(&[&b.base], &[(FILE, "other")]).await;
    b.head_is(&goes).await;
    b.link("away");
    let (base, onto) = (b.base.as_str(), onto.as_str());
    let write = rebasing(onto, onto);
    let expected = [
        (tree(onto), files(&["other"])),
        (tree(&adds), files(&["away"])),
        (tree(&goes), all(&["away"], Will::Gone)),
    ];
    assert_eq!(b.steps(write).await, expected);
    assert_eq!(b.look(write).await, [hit("away", What::File)]);

    let up_to_date = rebasing(base, base);
    assert_eq!(b.steps(up_to_date).await, []);
    assert_eq!(b.look(up_to_date).await, []);

    // A part of the range onto something else.
    let part = rebasing(onto, &adds);
    assert_eq!(b.steps(part).await.len(), 2);

    // With a merge in the range git makes it anew.
    let side = b.commit(&[base], &[(FILE, "side")]).await;
    let merge = b.commit(&[&goes, &side], &[(FILE, "side")]).await;
    b.head_is(&merge).await;
    let steps = b.steps(up_to_date).await;
    let named: Vec<_> = steps.iter().map(|(after, _)| after.clone()).collect();
    assert_eq!(named.len(), 4, "all but the merge: {named:?}");
    assert!(!named.contains(&tree(&merge)));
    let nowhere = rebasing("nowhere", base);
    assert_eq!(b.steps(nowhere).await, []);
}

#[tokio::test]
async fn a_stash_writes_its_changes_and_its_untracked_files() {
    let b = Bench::new().await;
    write(&b.repo, "f.txt", "edited\n");
    write(&b.repo, "untracked.txt", "new\n");
    b.git(&["stash", "push", "-q"]).await;
    let plain = b.git(&["rev-parse", "stash@{0}"]).await;
    b.git(&["stash", "push", "-q", "-u"]).await;
    // Only an untracked file was left to stash.
    let untracked = b.git(&["rev-parse", "stash@{0}"]).await;
    let entry = plain.as_str();
    let changed = [(tree(&plain), files(&["f.txt"]))];
    for entry in [entry, "stash@{1}"] {
        assert_eq!(b.steps(Writes::Stash { entry }).await, changed, "{entry}");
    }
    let expected = [
        (tree(&untracked), vec![]),
        (tree(&untracked), files(&["untracked.txt"])),
    ];
    let entry = "stash@{0}";
    assert_eq!(b.steps(Writes::Stash { entry }).await, expected);
    let entry = "stash@{7}";
    assert_eq!(b.steps(Writes::Stash { entry }).await, []);
}

#[tokio::test]
async fn named_paths_are_files_or_what_the_index_has() {
    let b = Bench::new().await;
    for name in ["a[b]", "ab", "away/kept.txt"] {
        b.stage(FILE, name).await;
    }
    b.stage(SUBMODULE, "sub").await;
    let paths = owned(&["a[b]", "sub", "nowhere"]);
    let named = [(After::Index, files(&["a[b]", "sub", "nowhere"]))];
    assert_eq!(b.steps(Writes::Files(&paths)).await, named);
    let sub = all(&["sub"], Will::Submodule(ELSEWHERE.into()));
    let held = [(After::Index, [files(&["a[b]"]), sub].concat())];
    assert_eq!(b.steps(indexed(&paths)).await, held);
    assert_eq!(b.steps(indexed(&[])).await, [(After::Index, vec![])]);

    b.link("nowhere");
    let away = b.link("sub");
    assert_eq!(b.look(indexed(&paths)).await, []);
    assert_eq!(b.look(Writes::Files(&paths)).await.len(), 2);
    assert_linked(&b.at("sub"), &away);
}

/// These calls never read HEAD. Were the link taken out for one file, the other would be gone.
#[tokio::test]
async fn a_junction_with_staged_files_behind_it_stays_for_what_reads_the_index() {
    let b = Bench::new().await;
    let data = b.link("away");
    b.git(&["add", "-A"]).await;
    let staged = b.git(&["status", "--porcelain"]).await;
    assert_eq!(staged, "A  away/kept.txt\nA  away/sub/deep.txt");
    std::fs::write(b.behind.join("kept.txt"), "edited\n").unwrap();
    let kept = owned(&["away/kept.txt"]);
    for write in [indexed(&kept), Writes::Files(&kept)] {
        assert_eq!(b.look(write).await, [], "{write:?}");
    }
    let taken = take_out(&b.repo, "Discard", &[indexed(&kept)]).await;
    assert!(taken.unwrap().is_empty());
    b.git(&["restore", "--", "away/kept.txt"]).await;
    assert_linked(&b.at("away"), &data);
    assert_whole(&b.behind);
    b.git(&["reset", "-q"]).await;
    let found = [hit("away", What::Written)];
    assert_eq!(
        b.look(Writes::Files(&kept)).await,
        found,
        "not in the index"
    );
}

// What git leaves alone, and what it writes unasked.

/// Runs git and keeps its words.
struct Counted<'a>(&'a str, std::sync::Mutex<Vec<String>>);

impl Git for Counted<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        self.1.lock().unwrap().push(args.join(" "));
        run_git_raw_input(Some(self.0), args, input, TEST_GIT_HANG_GUARD).await
    }
}

impl Bench {
    async fn verbs(&self, writes: &[Writes<'_>]) -> String {
        let git = Counted(&self.repo, Default::default());
        assert!(look(&git, &self.repo, writes).await.unwrap().is_empty());
        let calls = git.1.into_inner().unwrap();
        let verbs = calls.iter().filter_map(|call| call.split(' ').next());
        verbs.collect::<Vec<_>>().join(" ")
    }
}

#[tokio::test]
async fn a_checkout_without_a_junction_pays_few_calls() {
    let b = Bench::new().await;
    write(&b.repo, "o", "one\n");
    let base = commit_all(&b.repo, "o").await;
    let theirs = b.commit(&[&base], &[(FILE, "o"), (FILE, "new")]).await;
    write(&b.repo, "mine", "mine\n");
    commit_all(&b.repo, "mine").await;
    let writes = [Writes::STASH_PUSH, merging(&theirs)];
    let (merge, own) = (&writes[1..], "cat-file merge-base diff-tree");
    assert_eq!(b.verbs(merge).await, format!("{own} diff-index ls-files"));
    write(&b.repo, "f.txt", "edited\n");
    assert_eq!(b.verbs(merge).await, format!("{own} diff-index ls-files"));
    let stash = "cat-file diff-index ls-files";
    assert_eq!(b.verbs(&writes).await, format!("{stash} {own}"));
    assert_eq!(b.verbs(&[moving(&theirs)]).await, "cat-file diff-tree");
    // A merge that can fast-forward asks for no setting, and pays for nothing when the call says
    // that it does.
    let ahead = b.commit(&["HEAD"], &[(FILE, "o"), (FILE, "new")]).await;
    for (ff, pays) in [
        (Ff::Can, own.to_string()),
        (Ff::Unsaid, format!("{own} diff-index ls-files")),
        (Ff::Never, format!("{own} diff-index ls-files")),
    ] {
        let merge = Writes::Merge {
            from: &ahead,
            ff,
            recurses: false,
        };
        assert_eq!(b.verbs(&[merge]).await, pays, "{ff:?}");
    }
}

#[tokio::test]
async fn a_file_that_goes_or_was_renamed_costs_one_call_at_most() {
    let b = Bench::new().await;
    write(&b.repo, "r", "one\ntwo\nthree\n");
    let base = commit_all(&b.repo, "r").await;
    let without = b.commit(&[&base], &[(GONE, "r")]).await;
    let theirs = b.commit(&[&base], &[(FILE, "r")]).await;
    assert_eq!(b.verbs(&[moving(&without)]).await, "cat-file diff-tree");
    std::fs::remove_file(b.at("r")).unwrap();
    write(&b.repo, "r/own.txt", "own\n");
    let asked = b.verbs(&[moving(&without)]).await;
    assert_eq!(asked, "cat-file diff-tree ls-files", "a real folder there");
    std::fs::remove_dir_all(b.at("r")).unwrap();
    write(&b.repo, "r2", "one\ntwo\nthree\n");
    commit_all(&b.repo, "renamed").await;
    let asked = b.verbs(&[merging(&theirs)]).await;
    let own = "cat-file merge-base diff-tree diff-tree diff-index ls-files";
    assert_eq!(asked, own);
}

/// The search for renames goes over all there is when its names don't fit one call.
#[tokio::test]
async fn a_renamed_file_is_found_behind_a_junction_among_many_names() {
    let b = Bench::new().await;
    let text = "one\ntwo\nthree\nfour\nfive\n";
    write(&b.repo, "r", text);
    commit_all(&b.repo, "r").await;
    b.git(&["switch", "-qc", "other"]).await;
    write(&b.repo, "r", &text.replace("five", "FIVE"));
    commit_all(&b.repo, "other").await;
    b.git(&["switch", "-q", "main"]).await;
    let long = "n".repeat(100);
    for number in 0..250 {
        let name = format!("wide/{long}{number}");
        write(&b.repo, &name, &format!("{number}\n"));
    }
    std::fs::remove_file(b.at("r")).unwrap();
    write(&b.repo, "wide/z", &text.replace("one", "ONE"));
    commit_all(&b.repo, "renamed").await;
    std::fs::remove_dir_all(b.at("wide")).unwrap();
    b.link("wide");
    let found = [hit("wide", What::Written)];
    assert_eq!(b.look(merging("other")).await, found);
}

/// `docs`, a file in every commit but `without`, is a junction that everything was staged through.
#[tokio::test]
async fn what_was_staged_below_a_file_that_goes_counts() {
    let b = Bench::new().await;
    let head = b.commit(&[&b.base], &[(FILE, "docs")]).await;
    let same = b.commit(&[&head], &[(FILE, "more")]).await;
    let without = b.commit(&[&same], &[(GONE, "docs")]).await;
    b.head_is(&head).await;
    b.link("docs");
    b.git(&["add", "-A"]).await;
    let found = [hit("docs", What::Deleted)];
    let merge = |ff| Writes::Merge {
        from: &without,
        ff,
        recurses: false,
    };
    assert_eq!(b.look(moving(&without)).await, found);
    assert_eq!(b.look(merge(Ff::Can)).await, found);
    assert_eq!(b.look(moving(&same)).await, []);
    // The first one leaves what is staged as it is (measured, 2.51.1 and 2.56.0).
    for second in [moving(&without), merge(Ff::Can)] {
        let answer = b.answer(&[moving(&same), second]).await;
        assert_eq!(answer.unwrap(), found, "{second:?}");
    }
    let elsewhere = b.dir.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    for name in ["kept.txt", "sub"] {
        std::fs::rename(b.behind.join(name), elsewhere.join(name)).unwrap();
    }
    assert_eq!(b.look(moving(&without)).await, [], "nothing is behind it");
}

#[tokio::test]
async fn what_was_staged_where_a_sparse_checkout_leaves_a_file_out_counts() {
    let b = Bench::new().await;
    write(&b.repo, "docs", "docs\n");
    commit_all(&b.repo, "docs").await;
    let without = b.commit(&["HEAD"], &[(GONE, "docs")]).await;
    b.git(&["sparse-checkout", "set", "--no-cone", "/*", "!/docs"])
        .await;
    b.link("docs");
    b.git(&["add", "-A", "--sparse"]).await;
    let found = [hit("docs", What::Deleted)];
    assert_eq!(b.look(moving(&without)).await, found);
}

/// Git brings back what a stash holds of untracked files wherever it was, and leaves out a
/// tracked one.
#[tokio::test]
async fn an_untracked_file_of_a_stash_counts_where_a_sparse_checkout_leaves_it_out() {
    let b = Bench::new().await;
    write(&b.repo, "docs/tracked.txt", "tracked\n");
    b.git(&["add", "docs"]).await;
    write(&b.repo, "out/generated.txt", "new\n");
    b.git(&["stash", "push", "-q", "-u"]).await;
    b.link("docs");
    b.link("out");
    let entry = "stash@{0}";
    let (docs, out) = (hit("docs", What::Written), hit("out", What::Written));
    let found = b.look(Writes::Stash { entry }).await;
    assert_eq!(found, [docs, out.clone()]);
    b.git(&["sparse-checkout", "set", "--cone", "src"]).await;
    assert_eq!(b.look(Writes::Stash { entry }).await, [out]);
}

/// Whether HEAD has `g` in the place of `out/f0`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Renamed {
    No,
    /// The clone lacks the old file.
    Unread,
    /// It has both.
    Read,
}

/// In a clone that has the trees and lacks most files, whose origin is gone. A git that wants one of
/// those files fails.
#[tokio::test]
async fn a_merge_in_a_clone_that_lacks_files_asks_for_none() {
    for renamed in [Renamed::No, Renamed::Unread, Renamed::Read] {
        println!("{renamed:?}");
        let b = Bench::new().await;
        // Only this side deletes it.
        write(&b.repo, "out/k", "k\none\ntwo\nthree\n");
        for number in 0..3 {
            write(
                &b.repo,
                &format!("out/f{number}"),
                &format!("{number}\none\ntwo\n"),
            );
        }
        write(&b.repo, "x", "x\n");
        commit_all(&b.repo, "files").await;
        b.git(&["switch", "-qc", "other"]).await;
        for number in 0..3 {
            write(
                &b.repo,
                &format!("out/f{number}"),
                &format!("{number}\none\nthree\n"),
            );
        }
        commit_all(&b.repo, "theirs").await;
        b.git(&["switch", "-q", "main"]).await;
        b.git(&["config", "uploadpack.allowFilter", "true"]).await;
        let base = b.dir.path().to_string_lossy().into_owned();
        let url = format!("file:///{}", b.repo.replace('\\', "/"));
        let args = [
            "clone",
            "-q",
            "--filter=blob:none",
            "--sparse",
            &url,
            "part",
        ];
        run(&base, &args).await;
        let part = b.dir.path().join("part").to_string_lossy().into_owned();
        run(&part, &["config", "user.name", "Test"]).await;
        run(&part, &["config", "user.email", "test@example.com"]).await;
        if renamed == Renamed::Read {
            run(&part, &["cat-file", "blob", "HEAD:out/f0"]).await;
        }
        std::fs::rename(&b.repo, b.dir.path().join("gone")).unwrap();
        if renamed != Renamed::No {
            let gone = ["update-index", "--force-remove", "out/f0", "out/k"];
            run(&part, &gone).await;
            write(&part, "g", "0\none\ntwo\nmine\n");
            run(&part, &["add", "g"]).await;
        }
        run(&part, &["commit", "--allow-empty", "-qm", "mine"]).await;
        let lacks = ["rev-list", "--objects", "--all", "--missing=print"];
        let lacks = run(&part, &lacks).await;
        assert!(lacks.lines().any(|line| line.starts_with('?')), "{lacks}");
        let writes = [merging("origin/other")];
        let git = Counted(&part, Default::default());
        let hits = look(&git, &part, &writes).await.unwrap();
        assert!(hits.is_empty(), "{hits:?}");
        let calls = git.1.into_inner().unwrap();
        assert!(!calls.iter().any(|call| call.contains(" -M ")), "{calls:?}");
        if renamed != Renamed::No {
            // In the way of the reset alone, which git makes only over a change of the user's.
            let x = Path::new(&part).join("x");
            std::fs::remove_file(&x).unwrap();
            link_inside(b.dir.path(), &x, &b.behind);
            let hits = look(&InFolder(&part), &part, &writes).await.unwrap();
            assert!(hits.is_empty(), "{hits:?}");
            std::fs::remove_dir(&x).unwrap();
            write(&part, "x", "x\n");
            let g = Path::new(&part).join("g");
            std::fs::remove_file(&g).unwrap();
            link_inside(b.dir.path(), &g, &b.behind);
            if renamed == Renamed::Read {
                let hits = look(&InFolder(&part), &part, &writes).await.unwrap();
                let hits = hits.into_iter().map(|h| (h.link.at, h.what));
                assert_eq!(hits.collect::<Vec<_>>(), [hit("g", What::File)]);
            } else {
                let said = refuse(&part, "Switch", &writes).await.unwrap_err();
                let said = said.to_string();
                println!("{said}");
                let why = said.strip_prefix(CANT_CHECK).expect(&said);
                assert!(why.contains("fatal: "), "{said}");
            }
            std::fs::remove_dir(&g).unwrap();
        }
        // Here a file that git doesn't have is where the other commit has a folder.
        let blob = run(&part, &["rev-parse", "HEAD:x"]).await;
        run(&part, &["update-index", "--force-remove", "out/f1"]).await;
        let entry = format!("{FILE},{blob},out/f1/new");
        run(&part, &["update-index", "--add", "--cacheinfo", &entry]).await;
        let tree = run(&part, &["write-tree", "--missing-ok"]).await;
        let to = run(&part, &["commit-tree", &tree, "-p", "HEAD", "-m", "to"]).await;
        std::fs::create_dir_all(Path::new(&part).join("out")).unwrap();
        link_inside(b.dir.path(), &Path::new(&part).join("out/f1"), &b.behind);
        let hits = look(&InFolder(&part), &part, &[moving(&to)]).await;
        assert!(hits.unwrap().is_empty());
    }
}

#[tokio::test]
async fn many_named_paths_select_what_a_few_do() {
    let b = Bench::new().await;
    for name in ["dir/a", "dir/in/b", "dir2", "own"] {
        write(&b.repo, name, "1\n");
    }
    commit_all(&b.repo, "files").await;
    let few = owned(&["dir/", "f.txt"]);
    let absent = (0..400).map(|number| format!("absent{number}"));
    let many: Vec<_> = few.iter().cloned().chain(absent).collect();
    let expected = [(After::Index, files(&["dir/a", "dir/in/b", "f.txt"]))];
    for paths in [few, many] {
        assert_eq!(b.steps(indexed(&paths)).await, expected);
    }
}

/// Of a rebase that stopped, the lines that name no commit bring none.
#[test]
fn a_todo_names_the_commits_still_to_come() {
    let todo = "pick a1 one\nZ pick a0\nconjure a0\npick\n# x\nfixup -C a2 two\nf a3\nrevert b1\n\
                merge -C c1 side\nmerge side\nmerge -c\nreset main\n\nsquash a4\n";
    let mut to_come = ToCome::default();
    to_come.take_todo(todo);
    assert_eq!(to_come.picks, ["a1", "a2", "a3", "a4"]);
    assert_eq!(
        (to_come.reverts, to_come.merges),
        (owned(&["b1"]), owned(&["c1"]))
    );
}

#[test]
fn a_patch_names_its_commit_in_its_first_line() {
    let notes = tempfile::tempdir().unwrap();
    let put = |name: &str, text: &[u8]| std::fs::write(notes.path().join(name), text).unwrap();
    put("next", b"1\n");
    put("last", b"4\n");
    put(
        "0002",
        b"From abc123 Mon Sep 17 00:00:00 2001\nFrom: \xff\n",
    );
    put("0004", b"From def456 Mon Sep 17 00:00:00 2001");
    assert_eq!(patches_after(notes.path()).unwrap(), ["abc123", "def456"]);
    put("0003", b"");
    let said = patches_after(notes.path()).unwrap_err().to_string();
    assert!(said.contains("unknown line"), "{said}");
}

/// A sparse checkout leaves both files out. Where the one that a step changes is deleted here, git
/// writes it all the same.
#[tokio::test]
async fn a_left_out_file_that_can_conflict_counts() {
    let b = Bench::new().await;
    let base = b.commit(&[&b.base], &[(FILE, "out/old")]).await;
    // Another mode is a change.
    let entries = [("100755", "out/old"), (FILE, "out/new")];
    let theirs = b.commit(&[&base], &entries).await;
    let ours = b.commit(&[&base], &[(GONE, "out/old")]).await;
    b.head_is(&ours).await;
    b.git(&["sparse-checkout", "set", "--no-cone", "/*", "!/out/"])
        .await;
    b.link("out/old");
    b.link("out/new/deep");
    let found = [hit("out/old", What::File)];
    let commits = [theirs.clone()];
    let picks = Writes::Picks {
        commits: &commits,
        is_revert: false,
        mainline: None,
    };
    assert_eq!(b.look(merging(&theirs)).await, found);
    assert_eq!(b.look(picks).await, found);
    assert_eq!(b.look(moving(&theirs)).await, []);
    std::fs::remove_dir(b.at("out/old")).unwrap();
    b.link("out/old/deep");
    let found = [hit("out/old/deep", in_folder("out/old"))];
    assert_eq!(b.look(merging(&theirs)).await, found);
}

#[tokio::test]
async fn what_the_commit_there_has_already_isnt_written() {
    let b = Bench::new().await;
    let without = b.git(&["rev-parse", "HEAD"]).await;
    let theirs = b.commit(&[&b.base], &[(FILE, "away")]).await;
    let ours = b
        .commit(&[&b.base], &[(FILE, "away"), (FILE, "ours")])
        .await;
    b.link("away");
    b.head_is(&ours).await;
    let blob = b.git(&["rev-parse", "HEAD:ours"]).await;
    let stage = async |name: &str| {
        let entry = format!("{FILE},{blob},{name}");
        b.git(&["update-index", "--add", "--cacheinfo", &entry])
            .await;
    };
    stage("ours").await;
    let commits = [theirs.clone()];
    let picks = Writes::Picks {
        commits: &commits,
        is_revert: false,
        mainline: None,
    };
    let found = [hit("away", What::File)];
    assert_eq!(b.look(picks).await, found, "not in the index");
    stage("away").await;
    assert_eq!(b.look(picks).await, []);
    // The checkout moves to one that lacks it before the pick.
    let answer = b.answer(&[moving(&without), picks]).await;
    assert_eq!(answer.unwrap(), found);
    b.head_is(&without).await;
    assert_eq!(b.look(picks).await, found);
    // Or to one that has it: then the move is what writes it.
    let answer = b.answer(&[moving(&ours), picks]).await;
    assert_eq!(answer.unwrap(), found);
}

#[tokio::test]
async fn what_an_earlier_pick_deletes_counts_where_a_later_one_brings_it_back() {
    let b = Bench::new().await;
    write(&b.repo, "away", "tracked\n");
    let ours = commit_all(&b.repo, "away").await;
    let goes = b.commit(&[&ours], &[(GONE, "away")]).await;
    let back = b.commit(&[&goes], &[(FILE, "away")]).await;
    std::fs::remove_file(b.at("away")).unwrap();
    b.link("away");
    let looks = async |commits: &[String]| {
        let (is_revert, mainline) = (false, None);
        b.look(Writes::Picks {
            commits,
            is_revert,
            mainline,
        })
        .await
    };
    assert_eq!(looks(std::slice::from_ref(&back)).await, []);
    assert_eq!(looks(&[goes, back]).await, [hit("away", What::File)]);
}

#[tokio::test]
async fn a_rename_that_both_sides_changed_alike_is_left_alone() {
    let lines = "one\ntwo\nthree\nfour\nfive\nsix\n";
    for alike in [true, false] {
        let b = Bench::new().await;
        write(&b.repo, "r", lines);
        commit_all(&b.repo, "r").await;
        b.git(&["switch", "-qc", "other"]).await;
        write(&b.repo, "r", &lines.replace("six", "SIX"));
        commit_all(&b.repo, "other").await;
        b.git(&["switch", "-q", "main"]).await;
        std::fs::remove_file(b.at("r")).unwrap();
        let ours = if alike { "SIX" } else { "six" };
        write(&b.repo, "r2", &lines.replace("six", ours));
        commit_all(&b.repo, "renamed").await;
        std::fs::remove_file(b.at("r2")).unwrap();
        b.link("r2");
        let expected = [hit("r2", What::File)];
        let expected = if alike { &[][..] } else { &expected };
        assert_eq!(b.look(merging("other")).await, expected, "{alike}");
    }
}

#[tokio::test]
async fn a_reset_writes_what_is_marked_as_unchanged_too() {
    let b = Bench::new().await;
    for name in ["marked", "sparse", "both", "plain"] {
        write(&b.repo, name, "1\n");
    }
    let to = commit_all(&b.repo, "files").await;
    let mark = async |flag: &str, name: &str| {
        b.git(&["update-index", flag, name]).await;
    };
    for name in ["marked", "both", "f.txt"] {
        mark("--assume-unchanged", name).await;
    }
    for name in ["sparse", "both"] {
        mark("--skip-worktree", name).await;
    }
    // One that is gone is listed as changed all the same, and once.
    std::fs::remove_file(b.at("f.txt")).unwrap();
    let expected = [(tree(&to), files(&["f.txt", "marked"]))];
    assert_eq!(b.steps(resetting("HEAD")).await, expected);
    let only = owned(&[":(literal)plain"]);
    let some = Writes::Reset {
        to: "HEAD",
        only: &only,
        recurses: false,
    };
    assert_eq!(b.steps(some).await, [(tree(&to), vec![])]);
}

/// `a` leads to the checkout itself, and git tracks files however often through it.
#[tokio::test]
async fn only_so_many_links_on_one_way_are_followed() {
    let b = Bench::new().await;
    b.link_to("a", Path::new(&b.repo));
    b.link("away");
    for (times, is_answered) in [(8, true), (9, false)] {
        let way = "a/".repeat(times);
        let [kept, x] = ["f.txt", "away"].map(|name| format!("{way}{name}"));
        let head = b.commit(&[&b.base], &[(FILE, &kept)]).await;
        let to = b.commit(&[&head], &[(FILE, &x)]).await;
        b.head_is(&head).await;
        let answer = b.answer(&[moving(&to)]).await;
        match is_answered {
            true => assert_eq!(answer.unwrap(), [hit(&x, What::File)]),
            false => {
                let said = answer.unwrap_err().to_string();
                let why = ": more links lead there than GitDesktop follows";
                assert!(said.ends_with(why), "{said}");
            }
        }
    }
}

/// Behind a link that isn't one of those, nothing is read.
#[tokio::test]
async fn a_folder_behind_a_tracked_link_that_becomes_a_file_is_walked() {
    let b = Bench::new().await;
    let real = b.dir.path().join("real");
    std::fs::create_dir_all(real.join("box")).unwrap();
    b.link_to("lib", &real);
    b.link("lib/box/away");
    let (kept, new) = ((FILE, "lib/kept"), (FILE, "lib/box"));
    let hits = b.moves(&[kept], &[kept, new]).await;
    assert_eq!(hits, [hit("lib/box/away", in_folder("lib/box"))]);
    let hits = b.moves(&[], &[kept, new]).await;
    assert_eq!(hits, [hit("lib", What::Written)]);
}

#[tokio::test]
async fn new_files_that_go_count_behind_every_link() {
    let b = Bench::new().await;
    b.link("away");
    write(&b.repo, "own.txt", "own\n");
    write(&b.repo, "ignored.txt", "own\n");
    std::fs::write(b.at(".git/info/exclude"), "ignored.txt\n").unwrap();
    let (none, but) = (Vec::new(), owned(&[":(exclude,literal)own.txt"]));
    let untracked = |only, except| Writes::Untracked { only, except };
    let behind = ["away/kept.txt", "away/sub/deep.txt"];
    let listed = |paths: &[&str]| [(After::Untracked, all(paths, Will::Gone))];
    let steps = b.steps(untracked(&none, &but)).await;
    assert_eq!(steps, listed(&behind));
    let steps = b.steps(untracked(&none, &none)).await;
    assert_eq!(steps, listed(&[behind[0], behind[1], "own.txt"]));
    let only = owned(&[":(literal)own.txt", ":(literal)away/kept.txt"]);
    let steps = b.steps(untracked(&only, &but)).await;
    assert_eq!(steps, listed(&behind[..1]));

    // Neither what git tracks through the link nor what a sparse checkout leaves out changes that.
    let head = b.commit(&[&b.base], &[(FILE, "away/tracked")]).await;
    b.head_is(&head).await;
    b.git(&["sparse-checkout", "set", "--cone", "src"]).await;
    let found = [hit("away", What::Deleted)];
    assert_eq!(b.look(untracked(&none, &none)).await, found);
}

// Looks without an answer.

const CANT_CHECK: &str = "Switch stopped: couldn't check for links that Git would write through, \
                          so nothing was changed. Try again in a moment.\n";

/// A runner whose git fails over each of these words.
struct Failing<'a>(&'a str, &'a [&'a str]);

impl Git for Failing<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        if self.1.iter().any(|word| args.contains(word)) {
            return Ok(GitOutput {
                stdout: Vec::new(),
                stderr: "fatal: no such luck".into(),
                code: 128,
            });
        }
        run_git_raw_input(Some(self.0), args, input, TEST_GIT_HANG_GUARD).await
    }
}

#[tokio::test]
async fn a_listing_that_fails_is_no_answer() {
    let b = Bench::new().await;
    let data = b.link("away");
    let to = b.commit(&[&b.base], &[(FILE, "away/x")]).await;
    for words in [&["cat-file"], &["diff-tree"]] {
        let git = Failing(&b.repo, words);
        let said = refuse_with(&git, &b.repo, "Switch", &[moving(&to)]).await;
        let said = said.unwrap_err().to_string();
        let why = said.strip_prefix(CANT_CHECK).expect(&said);
        assert!(why.contains("fatal: no such luck"), "{said}");
    }
    // Neither setting says anything, so the link is in the way all the same.
    for words in [&["config"], &["sparse-checkout"]] {
        let git = Failing(&b.repo, words);
        let said = refuse_with(&git, &b.repo, "Switch", &[moving(&to)]).await;
        let said = said.unwrap_err().to_string();
        assert!(said.contains(" is a link to "), "{words:?}: {said}");
    }
    // A runner of the caller's own is for the top folder.
    let below = b.at("below");
    std::fs::create_dir(&below).unwrap();
    let below = below.to_string_lossy().into_owned();
    let git = InFolder(&below);
    let said = refuse_with(&git, &below, "Switch", &[moving(&to)]).await;
    let expected = format!("{CANT_CHECK}{below} isn't the top folder of a checkout.");
    assert_eq!(said.unwrap_err().to_string(), expected);
    assert_linked(&b.at("away"), &data);
    assert_whole(&b.behind);
}

#[tokio::test]
async fn a_revision_that_isnt_there_is_gits_to_refuse() {
    let b = Bench::new().await;
    b.link("away");
    let none = owned(&["nowhere"]);
    for rev in ["nowhere", ELSEWHERE, "HEAD:f.txt", "HEAD~9"] {
        for write in [
            moving(rev),
            merging(rev),
            resetting(rev),
            Writes::Stash { entry: rev },
            Writes::Picks {
                commits: &none,
                is_revert: false,
                mainline: None,
            },
        ] {
            let answer = refuse(&b.repo, "Switch", &[write]).await;
            assert!(answer.is_ok(), "{write:?}: {answer:?}");
        }
    }
}

/// As a start point and a new base git takes `A...B` for the one merge base of the two.
#[tokio::test]
async fn two_revisions_with_three_dots_name_their_one_merge_base() {
    let b = Bench::new().await;
    let base = b.commit(&[&b.base], &[(FILE, "away")]).await;
    let side = b.commit(&[&base], &[(FILE, "side")]).await;
    let mine = b.commit(&[&base], &[(GONE, "away")]).await;
    // Each has merged the other.
    let ours = b.commit(&[&mine, &side], &[(FILE, "ours")]).await;
    let theirs = b.commit(&[&mine, &side], &[(FILE, "theirs")]).await;
    let alien = b.commit(&[], &[(FILE, "away")]).await;
    b.head_is(&mine).await;
    b.git(&["branch", "side", &side]).await;
    b.link("away");
    let found = [hit("away", What::File)];
    for name in ["HEAD...side", "...side", "side...", "main...side~0"] {
        assert_eq!(b.look(moving(name)).await, found, "{name}");
        assert_eq!(b.look(rebasing(name, "HEAD")).await, found, "{name}");
    }
    // Git refuses these itself (measured, 2.51.1 and 2.56.0).
    for name in [
        &format!("{ours}...{theirs}"),
        &format!("{alien}...side"),
        "HEAD...nope",
        "nope...side",
        "HEAD...side...side",
        "HEAD....side",
    ] {
        assert_eq!(b.look(moving(name)).await, [], "{name}");
    }
}

/// Only git's own word that nothing has that name is one, and a failed read says nothing.
#[tokio::test]
async fn a_name_that_cant_be_read_is_no_answer() {
    let b = Bench::new().await;
    b.link("away");
    let to = b.commit(&[&b.base], &[(FILE, "away")]).await;
    let git = Failing(&b.repo, &["cat-file", "--verify"]);
    let said = refuse_with(&git, &b.repo, "Switch", &[moving(&to)]).await;
    let expected = format!("{CANT_CHECK}fatal: no such luck");
    assert_eq!(said.unwrap_err().to_string(), expected);
}

// Git ends the whole batch of questions over each of these names, and its own command fails over
// them too.

#[track_caller]
fn assert_passes(answer: AppResult<()>) {
    assert!(answer.is_ok(), "{answer:?}");
}

const UPSTREAM: &str = "@{upstream}";

#[tokio::test]
async fn a_branch_without_an_upstream_is_gits_to_refuse() {
    let b = Bench::new().await;
    b.link("away");
    let to = b.commit(&[&b.base], &[(FILE, "away")]).await;
    let pull = [rebasing(UPSTREAM, UPSTREAM)];
    assert_passes(refuse(&b.repo, "Pull", &pull).await);
    b.git(&["branch", "-q", "theirs", &to]).await;
    b.git(&["branch", "-q", "--set-upstream-to=theirs"]).await;
    assert_eq!(b.answer(&pull).await.unwrap(), [hit("away", What::File)]);
    b.git(&["update-ref", "-d", "refs/heads/theirs"]).await;
    assert_passes(refuse(&b.repo, "Pull", &pull).await);
}

#[tokio::test]
async fn an_upstream_on_a_detached_head_is_gits_to_refuse() {
    let b = Bench::new().await;
    b.link("away");
    b.git(&["switch", "-q", "--detach"]).await;
    for write in [rebasing(UPSTREAM, UPSTREAM), merging(UPSTREAM)] {
        assert_passes(refuse(&b.repo, "Pull", &[write]).await);
    }
}

#[tokio::test]
async fn a_stash_that_isnt_there_is_gits_to_refuse() {
    let b = Bench::new().await;
    write(&b.repo, "f.txt", "edited\n");
    b.git(&["stash", "push", "-q"]).await;
    let stash = Writes::Stash { entry: "stash@{7}" };
    assert_passes(refuse(&b.repo, "Pop", &[stash]).await);
}

/// Git's own call says next what is wrong with the folder.
#[tokio::test]
async fn a_folder_that_git_takes_as_no_checkout_is_gits_to_refuse() {
    let b = Bench::new().await;
    let base = b.dir.path().to_string_lossy().into_owned();
    run(&base, &["init", "-q", "--bare", "bare"]).await;
    let damaged = b.dir.path().join("damaged");
    std::fs::create_dir(&damaged).unwrap();
    std::fs::write(damaged.join(".git"), "gitdir: nowhere\n").unwrap();
    for folder in ["", "bare", "damaged"] {
        let folder = b.dir.path().join(folder).to_string_lossy().into_owned();
        let writes = [resetting("HEAD")];
        assert_passes(refuse(&folder, "Reset", &writes).await);
        assert_passes(refuse_elsewhere(&folder, "Reset", &writes).await);
        assert_passes(refuse_switch(&folder, "Switch", "main", false, false).await);
        let taken = take_out(&folder, "Discard", &writes).await;
        assert!(taken.unwrap().is_empty(), "{folder}");
    }
}

/// What went wrong isn't about the look, so the user reads it as from any other call.
#[tokio::test]
async fn an_error_of_another_kind_stays_as_it_is() {
    struct NoGit;
    impl Git for NoGit {
        async fn run(&self, _: &[&str], _: Option<&str>) -> AppResult<GitOutput> {
            Err(AppError::GitNotFound)
        }
    }
    let b = Bench::new().await;
    let writes = [moving("HEAD")];
    let answer = refuse_with(&NoGit, &b.repo, "Switch", &writes).await;
    assert!(matches!(answer, Err(AppError::GitNotFound)), "{answer:?}");
    let answer = take_out_with(&NoGit, &b.repo, "Discard", &writes).await;
    assert!(matches!(answer, Err(AppError::GitNotFound)));
    let gone = b.at("gone").to_string_lossy().into_owned();
    let answer = refuse(&gone, "Switch", &writes).await.unwrap_err();
    assert!(!answer.to_string().contains("couldn't check"), "{answer:?}");
}

/// A runner that gives no answer at all is another matter.
#[tokio::test]
async fn a_git_that_doesnt_run_is_no_answer() {
    struct TimedOut;
    impl Git for TimedOut {
        async fn run(&self, _: &[&str], _: Option<&str>) -> AppResult<GitOutput> {
            Err(AppError::Timeout(600))
        }
    }
    let b = Bench::new().await;
    let said = refuse_with(&TimedOut, &b.repo, "Switch", &[moving("HEAD")]).await;
    let expected = format!("{CANT_CHECK}{}", AppError::Timeout(600));
    assert_eq!(said.unwrap_err().to_string(), expected);
}

/// The links in the way, or what the user is told.
type Seen = Result<Vec<(String, What)>, String>;

/// The answer of a disk where `fails` says for each place and each read of it what goes wrong,
/// how long it was waited for, and each place that was looked at.
fn seen(
    b: &Bench,
    paths: &[&str],
    fails: impl Fn(&Path, bool) -> Option<i32>,
) -> (Seen, Vec<u64>, Vec<PathBuf>) {
    seen_of(b, files(paths), fails)
}

fn seen_of(
    b: &Bench,
    paths: Vec<(String, Will)>,
    fails: impl Fn(&Path, bool) -> Option<i32>,
) -> (Seen, Vec<u64>, Vec<PathBuf>) {
    let (waits, asked) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
    let disk = Disk {
        is_there: &|at| {
            asked.borrow_mut().push(at.to_path_buf());
            match fails(at, true) {
                Some(code) => Err(Error::from_raw_os_error(code)),
                None => (REAL.is_there)(at),
            }
        },
        list: &|at| match fails(at, false) {
            Some(code) => (Vec::new(), Some(Error::from_raw_os_error(code))),
            None => (REAL.list)(at),
        },
        wait: &|ms| waits.borrow_mut().push(ms),
    };
    let top = crate::fsops::verbatim_path(Path::new(&b.repo)).unwrap();
    let steps = [Step::new(After::Index, paths)];
    let hits = Eyes::new(&disk, top).hits(&steps, &Through::new());
    let hits = hits
        .map(|hits| hits.into_iter().map(|h| (h.link.at, h.what)).collect())
        .map_err(|e| unanswered("Switch", unread(e)).to_string());
    (hits, waits.into_inner(), asked.into_inner())
}

const NOT_READY: i32 = 21;
const HELD: i32 = 32;
const DENIED: i32 = 5;

#[tokio::test]
async fn a_place_that_cant_be_read_is_no_answer() {
    let b = Bench::new().await;
    b.link("box/in/away");
    let found = Ok(vec![hit("box/in/away", in_folder("box"))]);
    for (name, is_look, codes) in [
        ("box", true, &[NOT_READY, HELD, DENIED][..]),
        ("in", false, &[NOT_READY, HELD]),
    ] {
        for (code, times) in codes.iter().flat_map(|code| [(*code, 3), (*code, 4)]) {
            let tried = std::cell::Cell::new(0);
            let fails = |at: &Path, looks: bool| {
                if looks != is_look || !at.ends_with(name) {
                    return None;
                }
                tried.set(tried.get() + 1);
                (tried.get() <= times).then_some(code)
            };
            let (answer, waits, _) = seen(&b, &["box"], fails);
            assert_eq!(waits, [50, 150, 400], "{name} {code}");
            if times == 3 {
                assert_eq!(answer, found, "{name} {code}");
                continue;
            }
            let said = answer.unwrap_err();
            let why = said.strip_prefix(CANT_CHECK).expect(&said);
            let e = Error::from_raw_os_error(code);
            assert!(why.starts_with("GitDesktop couldn't read "), "{said}");
            assert!(why.ends_with(&format!(r"\{name}: {e}")), "{said}");
            assert!(!why.contains(r"\\?\"), "{said}");
        }
    }
}

#[tokio::test]
async fn a_file_that_goes_counts_when_it_is_behind_the_junction_or_cant_be_read() {
    let b = Bench::new().await;
    b.link("away");
    let gone = |name: &str| all(&[&format!("away/{name}")], Will::Gone);
    let found = Ok(vec![hit("away", What::Deleted)]);
    for name in ["kept.txt", "sub/deep.txt"] {
        assert_eq!(seen_of(&b, gone(name), |_, _| None).0, found, "{name}");
    }
    for name in ["x.csv", "none/x.csv", "kept.txt/x.csv", "a:b/x.csv"] {
        let answer = seen_of(&b, gone(name), |_, _| None).0;
        assert_eq!(answer, Ok(vec![]), "{name}");
    }
    let denies = |at: &Path, _| at.ends_with("x.csv").then_some(DENIED);
    let said = seen_of(&b, gone("x.csv"), denies).0.unwrap_err();
    assert!(said.contains("x.csv: "), "{said}");
}

#[tokio::test]
async fn no_place_is_looked_at_twice() {
    let b = Bench::new().await;
    write(&b.repo, "a/b/one", "1");
    let paths = ["a/b/one", "a/b/two", "a/none/x", "a/none/y", "a/b/one"];
    let (answer, _, asked) = seen(&b, &paths, |_, _| None);
    assert_eq!(answer, Ok(vec![]));
    let names: Vec<_> = asked
        .iter()
        .map(|at| at.file_name().unwrap().to_str().unwrap())
        .collect();
    assert_eq!(names, ["a", "b", "one", "two", "none"]);
}

// The words.

/// The link and the folder that a refusal names.
fn named(said: &str) -> (&str, &str) {
    let said = said.split_once(" stopped: ").expect(said).1;
    let (link, said) = said.split_once(" is a link to ").expect(said);
    let (target, _) = said.split_once(", and Git would ").expect(said);
    (link, target)
}

fn markers() -> Vec<String> {
    let text = include_str!("../../../../src/lib/error-summary.ts");
    let list = text.split_once("const DIRTY_TREE_MARKERS = [").unwrap().1;
    let list = list.split_once("];").unwrap().0;
    let quoted = |line: &str| {
        let line = line.trim().strip_prefix('"')?;
        Some(line.strip_suffix("\",")?.to_lowercase())
    };
    let markers: Vec<_> = list.lines().filter_map(quoted).collect();
    assert!(markers.len() >= 8, "{markers:?}");
    markers
}

#[track_caller]
fn assert_no_marker(said: &str) {
    let said = said.to_lowercase();
    for marker in markers() {
        assert!(!said.contains(&marker), "{marker}: {said}");
    }
}

/// Every refusal names the link and its target so that both can be used as they are.
#[tokio::test]
async fn a_refusal_names_the_link_to_delete() {
    for (link, before, after, what) in [
        (
            "in/away",
            &[][..],
            &[(FILE, "in/away")][..],
            "delete everything in that folder to put its own file there",
        ),
        (
            "in/box/away",
            &[],
            &[(FILE, "in/box")],
            "delete everything in that folder, because in/box becomes a file",
        ),
        (
            "in/away",
            &[],
            &[(FILE, "in/away/new.txt")],
            "write its own files into that folder",
        ),
        (
            "in/away",
            &[(FILE, "in/away/kept.txt")],
            &[],
            "delete files in that folder",
        ),
    ] {
        let b = Bench::new().await;
        let head = b.commit(&[&b.base], before).await;
        let to = b.commit(&[&b.base], after).await;
        b.head_is(&head).await;
        let data = b.link(link);
        let writes = [moving(&to)];

        let said = refuse(&b.repo, "Switch", &writes).await.unwrap_err();
        let said = said.to_string();
        let (at, target) = named(&said);
        assert_eq!(at, link);
        let expected = format!(
            "Switch stopped: {link} is a link to {target}, and Git would {what}. Nothing was \
             changed. Delete the link itself, not the folder it leads to, then try again."
        );
        assert_eq!(said, expected);
        assert_no_marker(&said);
        assert_whole(Path::new(target));
        let ends = [Path::new(target), &b.behind].map(|at| at.canonicalize().unwrap());
        assert_eq!(ends[0], ends[1]);

        let elsewhere = refuse_elsewhere(&b.repo, "Pull", &writes).await;
        let elsewhere = elsewhere.unwrap_err().to_string();
        let (whole, _) = named(&elsewhere);
        let expected = b.at(&link.replace('/', "\\"));
        assert_eq!(Path::new(whole), expected);
        assert!(!whole.contains('/'), "{whole}");
        let same = said.replacen("Switch", "Pull", 1);
        assert_eq!(elsewhere, same.replacen(link, whole, 1));

        assert_linked(&b.at(at), &data);
        std::fs::remove_dir(b.at(at)).unwrap();
        refuse(&b.repo, "Switch", &writes).await.unwrap();
        assert_whole(&b.behind);
    }
}

#[tokio::test]
async fn a_refusal_names_the_worst_link_first_and_the_others_after_it() {
    let b = Bench::new().await;
    for link in ["a", "b/away", "c", "d", "e"] {
        b.link(link);
    }
    let paths = [
        (FILE, "a/x"),
        (FILE, "b"),
        (FILE, "c"),
        (FILE, "d/x"),
        (FILE, "e/x"),
    ];
    let to = b.commit(&[&b.base], &paths).await;
    let more = [
        " Also in the way: b/away, a, d and 1 more.",
        " Also in the way: a, d, e.",
        " Also in the way: d, e.",
        " Also in the way: e.",
        "",
    ];
    for (more, link) in more.into_iter().zip(["c", "b/away", "a", "d", "e"]) {
        let said = refuse(&b.repo, "Switch", &[moving(&to)]).await;
        let said = said.unwrap_err().to_string();
        assert_eq!(named(&said).0, link);
        let (_, ends) = said.split_once(", and Git would ").unwrap();
        let (_, ends) = ends.split_once('.').unwrap();
        let expected = format!(
            "{more} Nothing was changed. Delete the link itself, not the folder it leads to, \
             then try again."
        );
        assert_eq!(ends, expected);
        std::fs::remove_dir(b.at(link)).unwrap();
    }
    refuse(&b.repo, "Switch", &[moving(&to)]).await.unwrap();
    assert_whole(&b.behind);
}

/// The MCP server passes on whatever folder of the checkout it was started for.
#[tokio::test]
async fn a_folder_below_the_top_looks_from_the_top() {
    let b = Bench::new().await;
    write(&b.repo, "real/below/own.txt", "own\n");
    let below = b.at("real/below").to_string_lossy().into_owned();
    b.link("in/away");
    let writes = Writes::Picks {
        commits: &[b.commit(&[&b.base], &[(FILE, "in/away")]).await],
        is_revert: false,
        mainline: None,
    };
    let from_top = refuse(&b.repo, "Pick", &[writes]).await.unwrap_err();
    let from_below = refuse(&below, "Pick", &[writes]).await.unwrap_err();
    assert_eq!(from_below.to_string(), from_top.to_string());
    assert_eq!(named(&from_below.to_string()).0, "in/away");
    let elsewhere = refuse_elsewhere(&below, "Pick", &[writes]).await;
    let elsewhere = elsewhere.unwrap_err().to_string();
    assert!(is_there(Path::new(named(&elsewhere).0)), "{elsewhere}");
    let taken = take_out(&below, "Pick", &[writes]).await.unwrap();
    assert!(!is_there(&b.at("in/away")));
    refuse(&below, "Pick", &[writes]).await.unwrap();
    assert!(taken.put_back().await.is_empty() && is_there(&b.at("in/away")));
    assert_whole(&b.behind);
}

// Taking links out.

#[tokio::test]
async fn a_link_is_taken_out_and_put_back() {
    let b = Bench::new().await;
    write(&b.repo, "x", "x\n");
    commit_all(&b.repo, "x").await;
    std::fs::remove_file(b.at("x")).unwrap();
    let data = b.link("x");
    let other = b.link("other");
    let writes = [resetting("HEAD")];
    let taken = take_out(&b.repo, "Discard", &writes).await.unwrap();
    assert!(!is_there(&b.at("x")));
    assert_whole(&b.behind);
    assert_eq!(taken.put_back().await, Vec::<String>::new());
    assert_linked(&b.at("x"), &data);

    let taken = take_out(&b.repo, "Discard", &writes).await.unwrap();
    b.git(&["reset", "-q", "--hard", "HEAD"]).await;
    taken.done();
    assert_eq!(std::fs::read(b.at("x")).unwrap(), b"x\n");
    assert_linked(&b.at("other"), &other);
    assert_whole(&b.behind);
    let nothing = take_out(&b.repo, "Discard", &writes).await.unwrap();
    assert_eq!(nothing.put_back().await, Vec::<String>::new());
}

/// Git reads an index that only the caller's runner knows of.
struct WithIndex<'a>(&'a str, &'a str);

impl Git for WithIndex<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        let env = [("GIT_INDEX_FILE", self.1)];
        run_git_raw_input_env(Some(self.0), args, input, &env, TEST_GIT_HANG_GUARD).await
    }
}

#[tokio::test]
async fn a_link_is_taken_out_by_what_the_callers_git_says() {
    let b = Bench::new().await;
    b.link("away");
    b.stage(FILE, "away/kept.txt").await;
    let index = b.at(".git/its-own");
    std::fs::copy(b.at(".git/index"), &index).unwrap();
    b.git(&["reset", "-q"]).await;
    let index = index.to_string_lossy().into_owned();
    let writes = [resetting("HEAD")];
    let plain = take_out(&b.repo, "Go back", &writes).await.unwrap();
    assert!(plain.is_empty() && !plain.took(&b.at("away")));
    let git = WithIndex(&b.repo, &index);
    let taken = take_out_with(&git, &b.repo, "Go back", &writes).await;
    let taken = taken.unwrap();
    assert!(!taken.is_empty() && !is_there(&b.at("away")));
    assert!(taken.took(&b.at("away/kept.txt")) && !taken.took(&b.at("f.txt")));
    taken.done();
    assert_whole(&b.behind);
}

#[tokio::test]
async fn a_link_that_cant_be_taken_out_stops_with_nothing_changed() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let b = Bench::new().await;
    let data = ["a", "b"].map(|name| b.link(name));
    let to = b.commit(&[&b.base], &[(FILE, "a"), (FILE, "b")]).await;
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(b.at("b"))
        .unwrap();
    let said = take_out(&b.repo, "Discard", &[moving(&to)]).await;
    let said = said.err().expect("it is held").to_string();
    drop(held);
    let target = std::fs::read_link(b.at("b")).unwrap();
    let expected = format!(
        "Discard stopped: b is a link to {}, and GitDesktop couldn't take that link out first \
         ({}). Nothing was changed. Delete the link itself, not the folder it leads to, then try \
         again.",
        target.display(),
        Error::from_raw_os_error(HELD)
    );
    assert_eq!(said, expected);
    assert_no_marker(&said);
    assert_linked(&b.at("a"), &data[0]);
    assert_linked(&b.at("b"), &data[1]);
    assert_whole(&b.behind);
}

// Sizes.

#[tokio::test]
async fn a_big_change_is_looked_at_fast() {
    let b = Bench::new().await;
    let paths: Vec<_> = (0..3000)
        .map(|n| format!("folder-{}/deeper/file-{n}", n % 40))
        .collect();
    for path in &paths {
        write(&b.repo, path, "1");
    }
    let paths: Vec<_> = paths.iter().map(String::as_str).collect();
    let started = Instant::now();
    let (answer, _, asked) = seen(&b, &paths, |_, _| None);
    let took = started.elapsed();
    println!("{} places in {took:?}", asked.len());
    assert_eq!(answer, Ok(vec![]));
    assert_eq!(asked.len(), 3000 + 2 * 40);
    assert!(took < Duration::from_secs(2), "{took:?}");
}

#[tokio::test]
async fn one_link_is_found_among_many_that_lead_inside() {
    let b = Bench::new().await;
    let store = b.at("node_modules/.pnpm/a");
    std::fs::create_dir_all(&store).unwrap();
    for n in 0..300 {
        b.link_to(&format!("node_modules/{n}"), &store);
    }
    let after = [(FILE, "node_modules")];
    assert_eq!(b.moves(&[], &after).await, []);
    b.link("node_modules/150-out");
    let found = [hit("node_modules/150-out", in_folder("node_modules"))];
    assert_eq!(b.moves(&[], &after).await, found);
}
