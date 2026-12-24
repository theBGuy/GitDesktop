//! Which files that git ignores somebody could miss once a session's folder is deleted: no commit
//! has them, and no other look at the folder tells of them.
//!
//! What it leaves out: what programs make again, by its name, and what the repository's own
//! folder has at the same path, byte for byte, unless a link leads from there back into the
//! session's folder. What it doesn't see: ignored files in a submodule
//! of a container's folder, where git is kept from looking, or of another submodule.

use std::fs::Metadata;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::checkpoint::{fields, looked_everywhere, not_linked, raw_git, NO_HOOKS, SEES_ALL};
use super::names;
use super::rest::{holds_something, is_the_sessions, links_of, verbatim, Folder};
use crate::error::{AppError, AppResult};
use crate::git::container_worktree::is_container;
use crate::git::nested_git::has_git_folder;
use crate::git::ops::resolve_git_admin_dir;

/// The TS mirror is `IgnoredFiles` in `src/features/agent/api.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ignored {
    /// From the top of the session's folder; one of a folder ends in `/`.
    pub names: Vec<String>,
    /// How many there are beside those.
    pub more: usize,
}

const NAMED: usize = 20;

/// Folders that a program fills and can fill again, in small letters. One that people also use
/// for files of their own isn't among them.
const FOLDERS: [&str; 62] = [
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
    "test-results",
    // Python
    "__pycache__",
    "__pypackages__",
    ".venv",
    "venv",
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
    "bin",
    "obj",
    ".vs",
    "pods",
    "deriveddata",
    ".dart_tool",
    // Others
    "target",
    "vendor",
    "elm-stuff",
    "_build",
    ".stack-work",
    "dist-newstyle",
    "zig-cache",
    ".zig-cache",
    "zig-out",
    "cmakefiles",
    ".terraform",
    ".bundle",
    // Of any
    "build",
    "dist",
    "out",
    "coverage",
    ".cache",
    ".sass-cache",
];

const FOLDER_ENDINGS: [&str; 1] = [".egg-info"];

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

const FILE_ENDINGS: [&str; 7] = [
    ".pyc",
    ".pyo",
    ".class",
    ".o",
    ".obj",
    ".tsbuildinfo",
    ".rs.bk",
];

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

/// `was_begun`: see `is_the_sessions`. Of a folder that isn't the session's nothing is deleted.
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
    let mut found = listed_in(path, limit).await?;
    if !is_container(path) {
        for link in links_of(path).await? {
            let module = Path::new(path).join(&link);
            if has_git_folder(&module) {
                let inside = listed_in(&module.to_string_lossy(), limit).await?;
                found.extend(inside.into_iter().map(|name| format!("{link}/{name}")));
            }
        }
    }
    let (root, repository) = (PathBuf::from(path), PathBuf::from(folder.repo_path));
    let looking = move || missed(&root, &repository, found, until);
    let missed = tokio::task::spawn_blocking(looking).await;
    let mut names = missed.map_err(|e| AppError::Command(e.to_string()))??;
    let more = names.len().saturating_sub(NAMED);
    names.truncate(NAMED);
    Ok(Ignored { names, more })
}

/// What git ignores in `folder`. A folder with nothing else in it stands for all of it, although
/// git also names some of what is in there after it.
async fn listed_in(folder: &str, limit: Duration) -> AppResult<Vec<String>> {
    let list = [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
    ];
    let args = [&NO_HOOKS[..], &SEES_ALL, &list].concat();
    let out = raw_git(folder, &args, &[], limit).await?;
    looked_everywhere(folder, &out, true, links_of(folder)).await?;
    Ok(fields(&out.stdout))
}

fn missed(
    root: &Path,
    repository: &Path,
    found: Vec<String>,
    until: Instant,
) -> AppResult<Vec<String>> {
    let below = |top: &Path, name: &str| {
        let parts = name.split('/');
        parts.fold(top.to_path_buf(), |at, part| at.join(part))
    };
    let (root, repository) = (verbatim(root)?, verbatim(repository)?);
    let mut missed = Vec::new();
    let mut looked_in: Option<String> = None;
    for name in found {
        if looked_in
            .as_ref()
            .is_some_and(|folder| name.starts_with(folder))
        {
            continue;
        }
        let path = name.trim_end_matches('/');
        let is_folder = path.len() < name.len();
        if is_folder {
            looked_in = Some(name.clone());
        }
        if is_made_again_at(path, is_folder) {
            continue;
        }
        // Such a name isn't the one on the disk, so nothing can be found there.
        let is_whole = !name.contains('\u{fffd}');
        if !is_whole || is_missed(&root, below(&root, path), below(&repository, path), until)? {
            missed.push(names::plain(&name));
        }
    }
    Ok(missed)
}

/// Whether anything at `here`, or in it, is only there. `there` = the same place in the
/// repository's own folder.
fn is_missed(root: &Path, here: PathBuf, there: PathBuf, until: Instant) -> AppResult<bool> {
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
            let name = one.file_name();
            if !is_made_again(&name.to_string_lossy(), one.file_type()?.is_dir()) {
                left.push((one.path(), there.join(&name)));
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

    /// An empty answer would say that nothing goes.
    #[tokio::test]
    async fn a_look_that_cannot_end_is_an_error() {
        let rig = Rig::new("*.local\n").await;
        write(&rig.wt, "draft.local", "1");
        assert!(rig.look(Duration::ZERO).await.is_err());
        let here = rig.wt.join("draft.local");
        let there = rig.repo.join("draft.local");
        assert!(is_missed(&rig.wt, here, there, Instant::now()).is_err());
        let admin = rig.repo.join(".git/worktrees/s1");
        std::fs::rename(&admin, rig.repo.join("aside")).unwrap();
        assert!(rig.look(TEST_GIT_HANG_GUARD).await.is_err());
    }
}
