//! Which files that git ignores somebody could miss once a session's folder is deleted: no commit
//! has them, and no other look at the folder tells of them.
//!
//! What it leaves out: what programs make again, by its name (and, where people use the same
//! name, by what git or the file itself says), and what the repository's own folder has at the
//! same path, byte for byte, unless a link leads from there back into the
//! session's folder. What it doesn't see: ignored files in a submodule
//! of a container's folder, where git is kept from looking, or of another submodule; and what is
//! staged but not committed in a folder with a mark, or in what a removal left of one. There it
//! goes by the session's branch and not by the worktree's own index, so it can leave a name out
//! or add one.

use std::collections::{BTreeSet, HashSet};
use std::fs::Metadata;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::checkpoint::{fields, looked_everywhere, not_linked, raw_git, NO_HOOKS, SEES_ALL};
use super::names;
use super::rest::{
    holds_something, is_a_worktree, is_the_sessions, links_of, on_its_branch, verbatim, Folder,
};
use crate::error::{AppError, AppResult};
use crate::git::container_worktree::is_container;
use crate::git::nested_git::has_git_folder;
use crate::git::ops::resolve_git_admin_dir;
use crate::git::runner::{run_git_raw_input, GitOutput};

/// The TS mirror is `IgnoredFiles` in `src/features/agent/api.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ignored {
    /// From the top of the session's folder; one of a folder ends in `/`.
    pub names: Vec<String>,
    /// How many there are beside those.
    pub more: usize,
    /// Over every name, those past `names` too, a folder by its name alone; "" without any.
    pub key: String,
}

/// What the user was told of an earlier look. The TS mirror is `ToldIgnored` in
/// `src/features/agent/api.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Told {
    pub names: Vec<String>,
    pub key: String,
}

impl Told {
    /// Whether nothing would go with what is `left` that the user wasn't told of.
    pub(crate) fn covers(&self, left: &Ignored) -> bool {
        // The names are only the first of them. Without any the key is empty.
        left.key.is_empty() || left.key == self.key
    }
}

/// How many of the files are named.
pub(crate) const NAMED: usize = 20;

/// Folders that a program fills and can fill again, in small letters. No person names one of
/// their own like that, so the name alone says it of everything below.
const FOLDERS: [&str; 48] = [
    // JavaScript
    "node_modules",
    "bower_components",
    "jspm_packages",
    ".pnpm-store",
    ".yarn",
    ".next",
    ".nuxt",
    ".output",
    ".svelte-kit",
    ".astro",
    ".vite",
    ".turbo",
    ".parcel-cache",
    ".angular",
    ".expo",
    ".docusaurus",
    ".nyc_output",
    "storybook-static",
    "playwright-report",
    // Python
    "__pycache__",
    "__pypackages__",
    ".venv",
    ".tox",
    ".nox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".hypothesis",
    ".ipynb_checkpoints",
    ".eggs",
    "htmlcov",
    // JVM, .NET, Apple, Dart
    ".gradle",
    ".kotlin",
    ".bsp",
    ".metals",
    ".bloop",
    ".vs",
    "deriveddata",
    ".dart_tool",
    // Others
    "elm-stuff",
    ".stack-work",
    "dist-newstyle",
    "zig-cache",
    ".zig-cache",
    "zig-out",
    "cmakefiles",
    ".terraform",
    // Of any
    ".sass-cache",
];

const FOLDER_ENDINGS: [&str; 1] = [".egg-info"];

/// Folders of programs too, but people give their own these names. What is in one, or in a folder
/// of it, counts only where git ignores a file of any name beside it: one that is ignored for its
/// own name can be anybody's in there.
const SHARED_FOLDERS: [&str; 14] = [
    "bin",
    "obj",
    "build",
    "_build",
    "dist",
    "out",
    "target",
    "vendor",
    "coverage",
    "test-results",
    "venv",
    "pods",
    ".bundle",
    ".cache",
];

/// The same for files; the last ones are what systems leave.
const FILES: [&str; 14] = [
    ".eslintcache",
    ".stylelintcache",
    ".coverage",
    "next-env.d.ts",
    "npm-debug.log",
    "yarn-debug.log",
    "yarn-error.log",
    "pnpm-debug.log",
    "lerna-debug.log",
    ".ds_store",
    "thumbs.db",
    "ehthumbs.db",
    "desktop.ini",
    ".directory",
];

const FILE_ENDINGS: [&str; 6] = [".pyc", ".pyo", ".class", ".o", ".tsbuildinfo", ".rs.bk"];

fn is_made_again(name: &str, is_folder: bool) -> bool {
    let name = name.to_lowercase();
    let (names, endings) = match is_folder {
        true => (&FOLDERS[..], &FOLDER_ENDINGS[..]),
        false => (&FILES[..], &FILE_ENDINGS[..]),
    };
    names.contains(&name.as_str()) || endings.iter().any(|ending| name.ends_with(ending))
}

/// Whether that is so of `path` or of a folder it is in.
fn is_made_again_at(path: &str, is_folder: bool) -> bool {
    let (folders, name) = path.rsplit_once('/').unwrap_or(("", path));
    is_made_again(name, is_folder) || folders.split('/').any(|one| is_made_again(one, true))
}

/// The folder a listed name is in, or that one itself when it is a folder, if a shared name is on
/// the way to it. It ends in `/`.
fn shared_folder(name: &str) -> Option<&str> {
    let folder = &name[..=name.rfind('/')?];
    let is_shared = |part: &str| SHARED_FOLDERS.contains(&part.to_lowercase().as_str());
    folder.split('/').any(is_shared).then_some(folder)
}

/// A compiler's object file, which holds a NUL at its start, or nothing yet. A 3D model has the
/// same ending and is text.
fn is_object_file(at: &Path) -> bool {
    let has_ending = |name: &std::ffi::OsStr| {
        let name = name.to_string_lossy().to_lowercase();
        name.ends_with(".obj")
    };
    // Only a file can be read to its end.
    if !at.file_name().is_some_and(has_ending) || !at.symlink_metadata().is_ok_and(|m| m.is_file())
    {
        return false;
    }
    let mut start = Vec::new();
    let read = std::fs::File::open(at).and_then(|file| file.take(8192).read_to_end(&mut start));
    read.is_ok() && (start.is_empty() || start.contains(&0))
}

/// `was_begun`: see `is_the_sessions`; the rules of a missing `.gitignore` count then, since it
/// can be what is gone. Of a folder that isn't the session's nothing is deleted.
/// `limit` is for all of it: where git starts slowly, a call's own shorter one would end it early.
pub(crate) async fn look(
    folder: Folder<'_>,
    was_begun: bool,
    limit: Duration,
) -> AppResult<Ignored> {
    let looking = Box::pin(look_for(folder, was_begun, limit));
    let looked = tokio::time::timeout(limit, looking).await;
    looked.unwrap_or_else(|_| Err(took_too_long()))
}

/// The same of a session's folder with files missing, for a Resume, which asks about nothing. Git
/// may not be able to work in it, and the rules of a missing `.gitignore` still count.
pub(crate) async fn look_at_rest(folder: Folder<'_>, limit: Duration) -> AppResult<Ignored> {
    let looking = Box::pin(look_in_rest(folder, limit));
    let looked = tokio::time::timeout(limit, looking).await;
    looked.unwrap_or_else(|_| Err(took_too_long()))
}

async fn look_in_rest(folder: Folder<'_>, limit: Duration) -> AppResult<Ignored> {
    let (path, until) = (folder.path, Instant::now() + limit);
    if !holds_something(path)? {
        return Ok(Ignored::default());
    }
    let is_a_worktree = is_a_worktree(folder.repo_path, path).await?;
    let aside = tempfile::tempdir()?;
    let index = aside.path().join("index");
    let (git, _) = on_its_branch(folder, is_a_worktree, &index).await?;
    let lacks_rules = git.keep_missing_rules().await?;
    let names = fields(&git.out(&LIST).await?);
    let shared = shared_folders(&names);
    let asked = any_files_in(&shared);
    let whole = match asked.is_empty() {
        true => HashSet::new(),
        false => {
            // Git finds the rules of a missing file only in the index.
            let with_index = ["check-ignore", "-z", "--stdin"];
            let ask = if lacks_rules { &with_index[..] } else { &ASK };
            whole_of(shared, git.run_with(ask, &asked).await?)?
        }
    };
    let mut found = Listed { names, whole };
    if !is_container(path) {
        add_modules(path, git.links().await?, &mut found, limit).await?;
    }
    missed_of(folder, found, until).await
}

fn took_too_long() -> AppError {
    AppError::Command(
        "Looking through this session's folder for files git ignores took too long.".into(),
    )
}

async fn look_for(folder: Folder<'_>, was_begun: bool, limit: Duration) -> AppResult<Ignored> {
    let (path, until) = (folder.path, Instant::now() + limit);
    if !holds_something(path)? || !is_the_sessions(folder, was_begun).await? {
        return Ok(Ignored::default());
    }
    // Without its own git folder git would take the next one above.
    let admin = resolve_git_admin_dir(Path::new(path));
    if !admin.is_some_and(|admin| admin.is_dir()) {
        return Err(not_linked());
    }
    // Here, so that the question to the user and every later check of the answer look alike. A
    // container's folder comes here without its link too.
    if was_begun {
        return look_in_rest(folder, limit).await;
    }
    let mut found = listed_in(path, limit).await?;
    if !is_container(path) {
        add_modules(path, links_of(path).await?, &mut found, limit).await?;
    }
    missed_of(folder, found, until).await
}

/// Adds what git ignores in those of the submodules at `links` that it can look into.
async fn add_modules(
    path: &str,
    links: Vec<String>,
    found: &mut Listed,
    limit: Duration,
) -> AppResult<()> {
    for link in links {
        let module = Path::new(path).join(&link);
        if has_git_folder(&module) {
            let inside = listed_in(&module.to_string_lossy(), limit).await?;
            let here = |name: String| format!("{link}/{name}");
            found.names.extend(inside.names.into_iter().map(here));
            found.whole.extend(inside.whole.into_iter().map(here));
        }
    }
    Ok(())
}

async fn missed_of(folder: Folder<'_>, found: Listed, until: Instant) -> AppResult<Ignored> {
    let (root, repository) = (PathBuf::from(folder.path), PathBuf::from(folder.repo_path));
    let looking = move || missed(&root, &repository, found, until);
    let missed = tokio::task::spawn_blocking(looking).await;
    let missed = missed.map_err(|e| AppError::Command(e.to_string()))??;
    let named = missed.iter().take(NAMED);
    Ok(Ignored {
        names: named.map(|name| names::plain(name)).collect(),
        more: missed.len().saturating_sub(NAMED),
        key: key_of(missed),
    })
}

/// Over the names as git gave them: two that `names::plain` spells alike are two files.
fn key_of(mut names: Vec<String>) -> String {
    if names.is_empty() {
        return String::new();
    }
    names.sort();
    let mut hash = Sha256::new();
    for name in names {
        hash.update(name.as_bytes());
        hash.update([0]);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// What git ignores in a folder. One with nothing else in it is named as a whole, and git also
/// names some of what is in there after it.
struct Listed {
    names: Vec<String>,
    /// Those of their `shared_folder`s in which git ignores a file of any name.
    whole: HashSet<String>,
}

const LIST: [&str; 6] = [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
];

async fn listed_in(folder: &str, limit: Duration) -> AppResult<Listed> {
    let args = [&NO_HOOKS[..], &SEES_ALL, &LIST].concat();
    let out = raw_git(folder, &args, &[], limit).await?;
    looked_everywhere(folder, &out, true, links_of(folder)).await?;
    let names = fields(&out.stdout);
    let whole = ignored_whole(folder, shared_folders(&names), limit).await?;
    Ok(Listed { names, whole })
}

/// Each once: thousands of files can be in one of them.
fn shared_folders(names: &[String]) -> BTreeSet<&str> {
    let folders = names.iter().filter_map(|name| shared_folder(name));
    folders.collect()
}

/// Files that aren't there. A rule for some names only can match one of them (`bin/git*`), so
/// they are unlike each other, and only what ignores them all ignores a file of any name.
const ANY_FILES: [&str; 3] = ["gitdesktop-looks-here", "Q7.zz", "_0"];

fn in_it(folder: &str) -> [String; 3] {
    ANY_FILES.map(|name| format!("{folder}{name}"))
}

/// The input for `ASK`.
fn any_files_in(folders: &BTreeSet<&str>) -> String {
    let asked = folders.iter().flat_map(|folder| in_it(folder));
    asked.map(|file| file + "\0").collect()
}

const ASK: [&str; 4] = ["check-ignore", "--no-index", "-z", "--stdin"];

/// Those of `folders` in which git ignores `ANY_FILES`. A folder's own name says less: a rule can
/// be for it while another takes a part of it back in, and `bin/*/` matches `bin/` but no file in
/// it. With the index git would say no over a single tracked file, such as a `.gitkeep`.
async fn ignored_whole(
    folder: &str,
    folders: BTreeSet<&str>,
    limit: Duration,
) -> AppResult<HashSet<String>> {
    let asked = any_files_in(&folders);
    if asked.is_empty() {
        return Ok(HashSet::new());
    }
    let ask = [&NO_HOOKS[..], &ASK].concat();
    let out = run_git_raw_input(Some(folder), &ask, Some(&asked), limit).await?;
    whole_of(folders, out)
}

/// `out` = git's answer to `any_files_in` them.
fn whole_of(folders: BTreeSet<&str>, out: GitOutput) -> AppResult<HashSet<String>> {
    match out.code {
        // 1 = none of them is.
        0 | 1 => {
            let ignored: HashSet<String> = fields(&out.stdout).into_iter().collect();
            let is_whole = |folder: &&str| in_it(folder).iter().all(|file| ignored.contains(file));
            let whole = folders.into_iter().filter(is_whole);
            Ok(whole.map(str::to_string).collect())
        }
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

fn missed(root: &Path, repository: &Path, found: Listed, until: Instant) -> AppResult<Vec<String>> {
    let below = |top: &Path, name: &str| {
        let parts = name.split('/');
        parts.fold(top.to_path_buf(), |at, part| at.join(part))
    };
    let (root, repository) = (verbatim(root)?, verbatim(repository)?);
    let Listed { names, whole } = found;
    let made = whole.iter().map(|name| name.trim_end_matches('/'));
    let made: HashSet<PathBuf> = made.map(|name| below(&root, name)).collect();
    let mut missed = Vec::new();
    let mut looked_in: HashSet<String> = HashSet::new();
    for name in names {
        // The look into a folder leaves out those in `made`, so what git names below one of them
        // is judged by itself: a rule can take it back in.
        let above = name.trim_end_matches('/').rmatch_indices('/');
        let mut above = above.map(|(at, _)| &name[..=at]);
        let nearest = above.find(|above| whole.contains(*above) || looked_in.contains(*above));
        if nearest.is_some_and(|folder| !whole.contains(folder)) {
            continue;
        }
        let path = name.trim_end_matches('/');
        let is_folder = path.len() < name.len();
        let here = below(&root, path);
        let is_made = is_made_again_at(path, is_folder)
            || shared_folder(&name).is_some_and(|folder| whole.contains(folder));
        if is_made || is_object_file(&here) {
            continue;
        }
        if is_folder {
            looked_in.insert(name.clone());
        }
        // Such a name isn't the one on the disk, so nothing can be found there.
        let is_known = !name.contains('\u{fffd}');
        if !is_known || is_missed(&root, here, below(&repository, path), &made, until)? {
            missed.push(name);
        }
    }
    Ok(missed)
}

/// Whether anything at `here`, or in it, is only there. `there` = the same place in the
/// repository's own folder. `made` = folders that are made again, whatever their name says.
fn is_missed(
    root: &Path,
    here: PathBuf,
    there: PathBuf,
    made: &HashSet<PathBuf>,
    until: Instant,
) -> AppResult<bool> {
    let root = root.canonicalize()?;
    let goes_too = |there: &Path| {
        let folder = there.parent().and_then(|above| above.canonicalize().ok());
        folder.is_some_and(|folder| folder.starts_with(&root))
    };
    let mut left = vec![(here, there)];
    while let Some((here, there)) = left.pop() {
        if Instant::now() > until {
            return Err(took_too_long());
        }
        let kind = match here.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            kind => kind?,
        };
        if !kind.is_dir() {
            if !is_same(&here, &kind, &there, until)? || goes_too(&there) {
                return Ok(true);
            }
            continue;
        }
        for one in std::fs::read_dir(&here)? {
            let one = one?;
            let (name, path) = (one.file_name(), one.path());
            let is_made = is_made_again(&name.to_string_lossy(), one.file_type()?.is_dir());
            if !is_made && !made.contains(&path) && !is_object_file(&path) {
                left.push((path, there.join(&name)));
            }
        }
    }
    Ok(false)
}

fn is_same(here: &Path, kind: &Metadata, there: &Path, until: Instant) -> AppResult<bool> {
    let Ok(other) = there.symlink_metadata() else {
        return Ok(false);
    };
    if kind.is_symlink() || other.is_symlink() {
        let targets = (std::fs::read_link(here), std::fs::read_link(there));
        return Ok(matches!(targets, (Ok(one), Ok(other)) if one == other));
    }
    // Only a file holds anything to read, and a pipe would never end.
    if !kind.is_file() || !other.is_file() || kind.len() != other.len() {
        return Ok(false);
    }
    let (Ok(mut one), Ok(mut other)) = (std::fs::File::open(here), std::fs::File::open(there))
    else {
        return Ok(false);
    };
    let (mut some, mut others) = (vec![0; 64 * 1024], vec![0; 64 * 1024]);
    loop {
        if Instant::now() > until {
            return Err(took_too_long());
        }
        let read = one.read(&mut some)?;
        if read == 0 {
            return Ok(other.read(&mut others)? == 0);
        }
        if other.read_exact(&mut others[..read]).is_err() || some[..read] != others[..read] {
            return Ok(false);
        }
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    const BRANCH: &str = "gd/session/s1";

    async fn git(folder: &Path, args: &[&str]) {
        let folder = folder.to_string_lossy();
        run_git(Some(&folder), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
    }

    fn write(folder: &Path, name: &str, text: &str) {
        let file = folder.join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    async fn repository(at: &Path, ignored: &str) {
        std::fs::create_dir_all(at).unwrap();
        git(at, &["init", "-q", "-b", "main"]).await;
        git(at, &["config", "user.email", "t@t.local"]).await;
        git(at, &["config", "user.name", "T"]).await;
        write(at, ".gitignore", ignored);
        write(at, "part/tracked", "x\n");
        git(at, &["add", "-A"]).await;
        git(at, &["commit", "-qm", "seed"]).await;
    }

    struct Rig {
        _root: tempfile::TempDir,
        repo: PathBuf,
        wt: PathBuf,
    }

    impl Rig {
        async fn new(ignored: &str) -> Self {
            let root = tempfile::tempdir().unwrap();
            let (repo, wt) = (root.path().join("repo"), root.path().join("s1"));
            repository(&repo, ignored).await;
            let path = wt.to_string_lossy().into_owned();
            git(&repo, &["worktree", "add", "-q", "-b", BRANCH, &path]).await;
            Self {
                _root: root,
                repo,
                wt,
            }
        }

        async fn look(&self, limit: Duration) -> AppResult<Ignored> {
            let folder = Folder {
                repo_path: &self.repo.to_string_lossy(),
                path: &self.wt.to_string_lossy(),
                branch: BRANCH,
                was_built: false,
            };
            look(folder, false, limit).await
        }

        async fn look_once_begun(&self) -> AppResult<Ignored> {
            let folder = Folder {
                repo_path: &self.repo.to_string_lossy(),
                path: &self.wt.to_string_lossy(),
                branch: BRANCH,
                was_built: false,
            };
            look(folder, true, TEST_GIT_HANG_GUARD).await
        }

        async fn names(&self) -> Vec<String> {
            let looked = self.look(TEST_GIT_HANG_GUARD).await.unwrap();
            assert_eq!(looked.more, 0);
            looked.names
        }
    }

    #[tokio::test]
    async fn only_what_somebody_could_miss_is_named() {
        let ignored = "node_modules\n*.local\nsecret/\nmine/\nboth/x*\ninner/\nbuild/\n*.pyc\n.DS_Store\ncopied/\n.env\n";
        let rig = Rig::new(ignored).await;
        assert!(rig.names().await.is_empty());
        for (name, text) in [
            ("node_modules/a/index.js", "1"),
            ("pkg/node_modules/b/draft.local", "1"),
            ("part/build/deep/notes.local", "1"),
            ("part/x.pyc", "1"),
            ("part/.DS_Store", "1"),
            ("mine/node_modules/c/index.js", "1"),
            ("copied/deep/a", "same"),
            (".env", "KEY=1"),
        ] {
            write(&rig.wt, name, text);
        }
        write(&rig.repo, "copied/deep/a", "same");
        write(&rig.repo, ".env", "KEY=1");
        assert!(rig.names().await.is_empty(), "nobody misses these");

        write(&rig.wt, "draft.local", "1");
        write(&rig.wt, "secret/deep/k", "1");
        write(&rig.wt, "both/x1", "1");
        write(&rig.wt, "both/new", "1");
        write(&rig.wt, "part/p.local", "1");
        write(&rig.wt, "mine/own", "1");
        write(&rig.wt, "copied/deep/b", "1");
        write(&rig.wt, ".env", "KEY=2");
        repository(&rig.wt.join("inner"), "").await;
        let named = [
            ".env",
            "both/x1",
            "copied/",
            "draft.local",
            "inner/",
            "mine/",
            "part/p.local",
            "secret/",
        ];
        assert_eq!(rig.names().await, named);
    }

    /// A name that people use too says nothing of a file that is ignored by itself.
    #[tokio::test]
    async fn a_shared_name_counts_where_the_whole_folder_is_ignored() {
        let ignored = "*.local\nmine/\npkg/bin/\nnew/build/\ncoverage/*\nnode_modules/\n";
        let rig = Rig::new(ignored).await;
        for name in ["bin/tracked", "pkg/tracked", "lib/node_modules.md"] {
            write(&rig.wt, name, "x\n");
        }
        git(&rig.wt, &["add", "-A"]).await;
        git(&rig.wt, &["commit", "-qm", "folders"]).await;
        for name in [
            "pkg/bin/deploy.local",
            "new/build/deep/x.local",
            "bin/node_modules/x",
            "dist/node_modules/x.local",
            "mine/node_modules/x",
            "coverage/lcov.info",
        ] {
            write(&rig.wt, name, "1");
        }
        // As Python makes one: no rule of the repository names it.
        write(&rig.wt, "venv/.gitignore", "# Created by venv\n*\n");
        write(&rig.wt, "venv/lib/x.py", "1");
        assert_eq!(rig.names().await, [""; 0], "nobody misses these");

        write(&rig.wt, "bin/deploy.local", "1");
        write(&rig.wt, "mine/bin/tool", "1");
        // Git lists it as a folder although no rule ignores it.
        write(&rig.wt, "out/deep/draft.local", "1");
        assert_eq!(rig.names().await, ["bin/deploy.local", "mine/", "out/"]);
    }

    /// Each beside a tracked file, so git lists no more of the shared folder than this.
    #[tokio::test]
    async fn what_a_rule_ignores_below_a_shared_name_is_made_again_too() {
        let ignored = "*.local\n[Dd]ebug/\nvendor/bundle/\ndist/*\n!dist/.gitkeep\nmine/\n";
        let rig = Rig::new(ignored).await;
        for name in [
            "vendor/kept",
            "bin/kept",
            "part/build/kept",
            "dist/.gitkeep",
        ] {
            write(&rig.wt, name, "x\n");
        }
        git(&rig.wt, &["add", "-A"]).await;
        git(&rig.wt, &["commit", "-qm", "folders"]).await;
        for name in [
            "vendor/bundle/gem/a.rb",
            "bin/Debug/net/a.dll",
            "part/build/Debug/a",
            "dist/js/a.js",
            "dist/app.js",
            "new/bin/Debug/a.dll",
        ] {
            write(&rig.wt, name, "1");
        }
        assert_eq!(rig.names().await, [""; 0], "nobody misses these");
        write(&rig.wt, "bin/deploy.local", "1");
        write(&rig.wt, "out/deep/draft.local", "1");
        // The rule is the same one, and no shared name is on the way.
        write(&rig.wt, "part/Debug/a", "1");
        let named = ["bin/deploy.local", "out/", "part/Debug/"];
        assert_eq!(rig.names().await, named);
    }

    /// Rules, tracked files, ignored files, and which of those are named.
    type Row<'a> = (&'a str, &'a [&'a str], &'a [&'a str], &'a [&'a str]);

    #[tokio::test]
    async fn output_is_where_a_file_of_any_name_is_ignored() {
        let vendor = "/vendor/*\n!/vendor/acme/\n.env\n";
        let icons = "build/*\n!build/icons\n*.local\n";
        let rows: [Row; 20] = [
            (
                "vendor/bundle/\n",
                &["vendor/.keep"],
                &["vendor/bundle/gem/a.rb"],
                &[],
            ),
            (
                "[Dd]ebug/\n",
                &["bin/kept", "tracked/build/kept"],
                &["bin/Debug/net/a.dll", "tracked/build/Debug/a"],
                &[],
            ),
            (
                "dist/*\n!dist/.gitkeep\n",
                &["dist/.gitkeep"],
                &["dist/js/a.js", "dist/app.js"],
                &[],
            ),
            ("bin/\n", &["pkg/kept"], &["pkg/bin/a"], &[]),
            ("bin/\n", &["pkg/bin/kept"], &["pkg/bin/a"], &[]),
            (
                "coverage/*\n",
                &["coverage/kept"],
                &["coverage/lcov.info"],
                &[],
            ),
            ("coverage/*\n", &[], &["coverage/lcov.info"], &[]),
            ("", &[], &["venv/.gitignore", "venv/lib/x.py"], &[]),
            (
                "build/*\n!build/icons\n",
                &["build/icons/kept"],
                &["build/x/a"],
                &[],
            ),
            (
                "*.local\n",
                &["bin/kept"],
                &["bin/deploy.local"],
                &["bin/deploy.local"],
            ),
            // These three match only the first of the names asked about, all but the second,
            // and all but the third.
            (
                "bin/git*\n*.local\n",
                &["bin/kept"],
                &["bin/deploy.local"],
                &["bin/deploy.local"],
            ),
            (
                "bin/*[!z]\n",
                &["bin/kept"],
                &["bin/deploy.local"],
                &["bin/deploy.local"],
            ),
            (
                "bin/*[!0-9]\n",
                &["bin/kept"],
                &["bin/deploy.local"],
                &["bin/deploy.local"],
            ),
            (
                "/bin/*/\n*.local\n",
                &["bin/kept"],
                &["bin/deploy.local", "bin/sub/x"],
                &["bin/deploy.local"],
            ),
            (
                "/out/**/\n*.local\n",
                &["out/kept"],
                &["out/deploy.local", "out/sub/x"],
                &["out/deploy.local"],
            ),
            ("*.local\n", &[], &["out/deep/draft.local"], &["out/"]),
            (
                vendor,
                &["vendor/acme/kept"],
                &["vendor/acme/.env", "vendor/other/x"],
                &["vendor/acme/.env"],
            ),
            (
                icons,
                &["build/icons/kept"],
                &["build/icons/key.local", "build/x/a"],
                &["build/icons/key.local"],
            ),
            // Git names the whole folder first where nothing in it is tracked.
            (
                vendor,
                &[],
                &["vendor/acme/.env", "vendor/other/x"],
                &["vendor/acme/"],
            ),
            (
                icons,
                &[],
                &["build/icons/key.local", "build/x/a"],
                &["build/icons/"],
            ),
        ];
        for (rules, tracked, there, named) in rows {
            let rig = Rig::new(rules).await;
            for name in tracked {
                write(&rig.wt, name, "x\n");
            }
            git(&rig.wt, &["add", "-A", "-f"]).await;
            git(&rig.wt, &["commit", "-q", "--allow-empty", "-m", "folders"]).await;
            for name in there {
                let is_rules = *name == "venv/.gitignore";
                write(&rig.wt, name, if is_rules { "*\n" } else { "1" });
            }
            assert_eq!(rig.names().await, named, "{rules:?} {tracked:?}");
        }
    }

    /// The look into the folder above passes by the output, and so by what is taken back in there.
    #[tokio::test]
    async fn what_is_taken_back_in_below_output_is_found_in_a_new_folder_too() {
        let rig = Rig::new("**/vendor/*\n!**/vendor/acme/\n*.local\n").await;
        write(&rig.wt, "new/vendor/other/x", "1");
        assert_eq!(rig.names().await, [""; 0]);
        write(&rig.wt, "new/vendor/acme/a.local", "1");
        assert_eq!(rig.names().await, ["new/vendor/acme/"]);
        write(&rig.wt, "new/z.local", "1");
        assert_eq!(rig.names().await, ["new/", "new/vendor/acme/"]);
    }

    #[tokio::test]
    async fn a_model_is_no_object_file() {
        let rig = Rig::new("*.obj\nmine/\n").await;
        write(&rig.wt, "part/a.obj", "L\u{1}\0\0");
        write(&rig.wt, "part/empty.obj", "");
        write(&rig.wt, "mine/B.OBJ", "\0");
        assert!(rig.names().await.is_empty());
        write(&rig.wt, "part/cube.obj", "v 1.0 1.0 -1.0\n");
        assert_eq!(rig.names().await, ["part/cube.obj"]);
        write(&rig.wt, "mine/deep/cube.obj", "v 1.0 1.0 -1.0\n");
        assert_eq!(rig.names().await, ["mine/", "part/cube.obj"]);
    }

    #[tokio::test]
    async fn the_key_is_of_every_file_that_was_found() {
        let rig = Rig::new("*.local\n").await;
        let look = async || rig.look(TEST_GIT_HANG_GUARD).await.unwrap();
        assert_eq!(look().await, Ignored::default());
        for number in 10..30 {
            write(&rig.wt, &format!("{number}.local"), "1");
        }
        let twenty = look().await;
        assert_eq!((twenty.more, twenty.key.len()), (0, 64));
        assert_eq!(look().await, twenty);
        write(&rig.wt, "x.local", "1");
        let more = look().await;
        assert_eq!((&more.names, more.more), (&twenty.names, 1));
        assert_ne!(more.key, twenty.key);
        std::fs::rename(rig.wt.join("x.local"), rig.wt.join("y.local")).unwrap();
        let other = look().await;
        assert_eq!((&other.names, other.more), (&more.names, 1));
        assert_ne!(other.key, more.key);
    }

    /// Whoever was asked about the one never heard of the other.
    #[tokio::test]
    async fn a_file_that_reads_like_another_changes_the_key() {
        let rig = Rig::new("*.local\n").await;
        let look = async || rig.look(TEST_GIT_HANG_GUARD).await.unwrap();
        let (one, other) = ("a\u{202e}.local", "a\u{202d}.local");
        write(&rig.wt, one, "1");
        let before = look().await;
        std::fs::rename(rig.wt.join(one), rig.wt.join(other)).unwrap();
        let after = look().await;
        assert_eq!(before.names, ["a?.local"]);
        assert_eq!(after.names, before.names);
        assert_ne!(after.key, before.key);
    }

    #[test]
    fn names_that_read_the_same_have_keys_of_their_own() {
        let key = |names: &[&str]| key_of(names.iter().map(|name| name.to_string()).collect());
        let (one, other) = ("a\u{202e}.local", "a\u{202d}.local");
        assert_eq!(names::plain(one), names::plain(other));
        assert_ne!(key(&[one]), key(&[other]));
        assert_eq!(key(&["a", "b"]), key(&["b", "a"]));
        assert_ne!(key(&["a", "b"]), key(&["ab"]));
        assert_eq!(key(&[]), "");
    }

    fn link(at: &Path, to: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, to);
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, at).unwrap();
    }

    #[tokio::test]
    async fn what_a_link_shows_of_the_sessions_folder_is_no_copy() {
        let rig = Rig::new("local\nshared\n").await;
        write(&rig.wt, "local/deep/draft", "1");
        link(&rig.repo.join("local"), &rig.wt.join("local"));
        // This one leads to a real copy.
        write(&rig.wt, "shared/x", "1");
        let other = rig.repo.parent().unwrap().join("other");
        write(&other, "x", "1");
        link(&rig.repo.join("shared"), &other);
        assert_eq!(rig.names().await, ["local/"]);
    }

    #[tokio::test]
    async fn a_submodules_ignored_files_are_named_too() {
        let rig = Rig::new("*.local\n").await;
        let module = rig.repo.parent().unwrap().join("module");
        repository(&module, "*.local\n").await;
        let module = module.to_string_lossy().into_owned();
        let local = ["-c", "protocol.file.allow=always"];
        let add = [&local[..], &["submodule", "add", "-q", &module, "sub"]].concat();
        git(&rig.wt, &add).await;
        write(&rig.wt, "sub/part/draft.local", "1");
        assert_eq!(rig.names().await, ["sub/part/draft.local"]);
    }

    #[tokio::test]
    async fn twenty_are_named_and_the_others_counted() {
        let rig = Rig::new("*.local\n").await;
        for number in 10..35 {
            write(&rig.wt, &format!("{number}.local"), "1");
        }
        let looked = rig.look(TEST_GIT_HANG_GUARD).await.unwrap();
        assert_eq!((looked.names.len(), looked.more), (20, 5));
        assert_eq!(looked.names[0], "10.local");
    }

    impl Rig {
        async fn names_at_rest(&self) -> Vec<String> {
            let folder = Folder {
                repo_path: &self.repo.to_string_lossy(),
                path: &self.wt.to_string_lossy(),
                branch: BRANCH,
                was_built: false,
            };
            let looked = look_at_rest(folder, TEST_GIT_HANG_GUARD).await.unwrap();
            assert_eq!(looked.more, 0);
            looked.names
        }

        /// Git no longer lists the worktree.
        fn unlist(&self) {
            std::fs::remove_dir_all(self.repo.join(".git/worktrees/s1")).unwrap();
        }
    }

    #[tokio::test]
    async fn a_look_at_a_rest_leaves_out_the_same() {
        for lets_go in [false, true] {
            for lacks_rules in [false, true] {
                let rig = Rig::new("node_modules\n*.local\nbuild/\n.env\n").await;
                for name in ["node_modules/a/i.js", "part/build/deep/x.local"] {
                    write(&rig.wt, name, "1");
                }
                for at in [&rig.wt, &rig.repo] {
                    write(at, ".env", "KEY=1");
                }
                assert_eq!(rig.names().await, [""; 0]);
                if lets_go {
                    rig.unlist();
                }
                if lacks_rules {
                    std::fs::remove_file(rig.wt.join(".gitignore")).unwrap();
                }
                let left = format!("let go {lets_go}, without its rules {lacks_rules}");
                assert_eq!(rig.names_at_rest().await, [""; 0], "{left}");
                write(&rig.wt, ".env", "KEY=2");
                write(&rig.wt, "part/my notes.local", "1");
                let named = [".env", "part/my notes.local"];
                assert_eq!(rig.names_at_rest().await, named, "{left}");
            }
        }
    }

    /// The missing file can be what the removal took.
    #[tokio::test]
    async fn once_a_removal_began_a_look_goes_by_missing_rules_too() {
        let rig = Rig::new("*.local\n").await;
        write(&rig.wt, "draft.local", "1");
        std::fs::remove_file(rig.wt.join(".gitignore")).unwrap();
        assert_eq!(rig.names().await, [""; 0]);
        let looked = rig.look_once_begun().await.unwrap();
        assert_eq!(looked.names, ["draft.local"]);
        rig.unlist();
        let refused = rig.look_once_begun().await.unwrap_err();
        assert!(refused.to_string().contains("isn't linked"), "{refused}");
    }

    /// A rule that only this worktree knows. With git's place given it would be unknown.
    #[tokio::test]
    async fn a_look_at_a_rest_goes_by_the_worktrees_own_settings() {
        let rig = Rig::new("*.log\n").await;
        let rules = rig.repo.parent().unwrap().join("rules");
        std::fs::write(&rules, "*.own\n").unwrap();
        git(&rig.repo, &["config", "extensions.worktreeConfig", "true"]).await;
        let rules = rules.to_string_lossy().replace('\\', "/");
        let own = ["config", "--worktree", "core.excludesFile", &rules];
        git(&rig.wt, &own).await;
        write(&rig.wt, "x.own", "1");
        assert_eq!(rig.names_at_rest().await, ["x.own"]);
    }

    #[tokio::test]
    async fn a_look_at_a_rest_goes_into_submodules_too() {
        let rig = Rig::new("*.local\n").await;
        let module = rig.repo.parent().unwrap().join("module");
        repository(&module, "*.local\n").await;
        let module = module.to_string_lossy().into_owned();
        let local = ["-c", "protocol.file.allow=always"];
        let add = [&local[..], &["submodule", "add", "-q", &module, "sub"]].concat();
        git(&rig.wt, &add).await;
        git(&rig.wt, &["commit", "-qm", "sub"]).await;
        std::fs::remove_file(rig.wt.join("part/tracked")).unwrap();
        write(&rig.wt, "sub/part/draft.local", "1");
        assert_eq!(rig.names_at_rest().await, ["sub/part/draft.local"]);
    }

    #[tokio::test]
    async fn a_look_at_a_rest_that_cannot_end_is_an_error() {
        let rig = Rig::new("*.local\n").await;
        write(&rig.wt, "draft.local", "1");
        rig.unlist();
        let (repo, wt) = (rig.repo.to_string_lossy(), rig.wt.to_string_lossy());
        let folder = |branch| Folder {
            repo_path: &repo,
            path: &wt,
            branch,
            was_built: false,
        };
        assert!(look_at_rest(folder(BRANCH), Duration::ZERO).await.is_err());
        let gone = look_at_rest(folder("gone"), TEST_GIT_HANG_GUARD).await;
        assert!(gone.is_err());
    }

    /// An empty answer would say that nothing goes.
    #[tokio::test]
    async fn a_look_that_cannot_end_is_an_error() {
        let rig = Rig::new("*.local\n").await;
        write(&rig.wt, "draft.local", "1");
        assert!(rig.look(Duration::ZERO).await.is_err());
        let here = rig.wt.join("draft.local");
        let there = rig.repo.join("draft.local");
        assert!(is_missed(&rig.wt, here, there, &HashSet::new(), Instant::now()).is_err());
        let admin = rig.repo.join(".git/worktrees/s1");
        std::fs::rename(&admin, rig.repo.join("aside")).unwrap();
        assert!(rig.look(TEST_GIT_HANG_GUARD).await.is_err());
    }
}
