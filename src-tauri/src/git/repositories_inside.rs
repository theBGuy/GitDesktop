//! The repositories below a plain folder. Git's listing of it opens the `.git` of every folder
//! that it comes to, and on Windows one that names a share signs the user in there. A folder that
//! holds another repository is refused whatever its `.git` is or names, so those are found first
//! and the listing starts only when there are none. No `.git` file is opened for that: it is
//! enough that one is there.
//!
//! `check-ignore` tells which of them git leaves out. It opens no nested `.git`, and its answers are
//! the listing's for a rule on a junction, below one and inside its target (measured, git 2.51.1).
//! They aren't for a name that Windows changes at a path's end: it looks up another entry there, so
//! a folder above is asked about instead. It would go through a junction named `.gitignore`, so
//! such a one counts before anything is asked.
//!
//! The listing goes through a junction as through a folder, and lists a symbolic link as a file. So
//! junctions are gone through in rounds, each once it is known that git doesn't ignore it and that
//! no symbolic link lies on its way, since such a one does open a share.
//!
//! A round that finds any ends the look, so those behind a junction are named only when there are
//! no others. A junction that leads back to a place on its own way has no end behind it: the look
//! ends with an error that names it.
//!
//! Not covered: a `.git` or a link made between this look and the listing, and a drive letter that
//! stands for a network folder, where the user is signed in already.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Instant;

use crate::error::{AppError, AppResult};
use crate::git::init_folder::{blocking, in_a_circle, is_bare_repository, is_there, nearness};
use crate::git::nested_git::{walk, Next};
use crate::git::runner::run_git_raw_input_bytes;
use crate::git::submodule::{head_kind, Head};

/// How git is run for the listing, besides its `--git-dir`. What is ignored is asked alike.
pub(super) const LISTING: [&str; 5] = [
    "--work-tree=.",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
];

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Found {
    /// The folder's path below the one looked through, as git spells it.
    pub(super) at: Vec<u8>,
    /// Its `.git` is a folder with all that git needs in it: no worktree's, no submodule's, and not
    /// a bare repository.
    pub(super) is_whole: bool,
}

struct Noted {
    path: PathBuf,
    /// Not gone into yet, and nothing in it looked up.
    is_junction: bool,
}

/// The repositories below the resolved `folder` that git doesn't ignore, in no particular order:
/// every folder that holds a `.git`, whatever that is, and every bare one. None is entered. A
/// junction that can't be told to stay on this computer counts as one. `git_dir` is the listing's,
/// and no repository of the user's. An [`AppError::Timeout`] from `until` on.
pub(super) async fn repositories_below(
    folder: &Path,
    git_dir: &str,
    until: Instant,
) -> AppResult<Vec<Found>> {
    let mut open = HashSet::new();
    loop {
        let (root, own) = (folder.to_path_buf(), PathBuf::from(git_dir));
        let looked = blocking(move || Ok((look_through(&root, &own, &open, until)?, open)));
        let mut noted;
        (noted, open) = looked.await?;
        if noted.is_empty() {
            return Ok(Vec::new());
        }
        let rules = noted.iter().filter(|one| is_opened_for_rules(one));
        let rules = rules.map(|one| Found {
            at: below(folder, &one.path),
            is_whole: false,
        });
        let rules: Vec<_> = rules.collect();
        if !rules.is_empty() {
            return Ok(rules);
        }
        let ignored = ignored(folder, git_dir, &noted, until).await?;
        noted.retain(|one| asked(folder, &one.path).is_none_or(|at| !ignored.contains(&at)));
        let root = folder.to_path_buf();
        let told = blocking(move || {
            let (found, next) = told_apart(&root, noted, until)?;
            if found.is_empty() {
                refuse_a_circle(&root, &next, until)?;
            }
            Ok((found, next))
        });
        let (found, next) = told.await?;
        if !found.is_empty() || next.is_empty() {
            return Ok(found);
        }
        open.extend(next);
    }
}

fn in_time(until: Instant) -> AppResult<()> {
    match Instant::now() < until {
        true => Ok(()),
        false => Err(AppError::Timeout(0)),
    }
}

/// Every repository and every junction below `root`; it goes into the junctions in `open` alone.
fn look_through(
    root: &Path,
    own: &Path,
    open: &HashSet<PathBuf>,
    until: Instant,
) -> AppResult<Vec<Noted>> {
    let own = std::fs::canonicalize(own)?;
    // By name first: Windows takes `tool ` at a path's end to the entry `tool` beside it.
    let is_own = |path: &Path| {
        path.file_name() == own.file_name()
            && std::fs::canonicalize(path).is_ok_and(|real| real == own)
    };
    let noted = Mutex::new(Vec::new());
    let note = |path, is_junction| {
        let mut noted = noted.lock().unwrap_or_else(PoisonError::into_inner);
        noted.push(Noted { path, is_junction });
        Next::Pass
    };
    let went_through = walk(root, Some(until), &|folder, one| {
        let path = one.path();
        let Ok(kind) = one.file_type() else {
            return Next::Pass;
        };
        // One that `root` itself got meanwhile is looked for before the `git init`.
        if folder == root && one.file_name() == ".git" {
            return Next::Pass;
        }
        if !open.contains(&path) {
            if junctions::is_asked_about_first(&path, kind) {
                return note(path, true);
            }
            if !kind.is_dir() {
                return Next::Pass;
            }
        }
        match is_repository(&path) {
            Ok(false) => Next::Enter,
            Ok(true) if is_own(&path) => Next::Pass,
            // Git says itself that it can't open such a folder. On Windows it could still go through
            // a link there that we may not read.
            Err(_) if cfg!(not(windows)) && std::fs::read_dir(&path).is_err() => Next::Pass,
            Ok(true) | Err(_) => note(path, false),
        }
    });
    if !went_through {
        return Err(AppError::Timeout(0));
    }
    in_time(until)?;
    Ok(noted.into_inner().unwrap_or_else(PoisonError::into_inner))
}

/// Only what is in `at` is looked up, never `at` itself: Windows drops a dot or a space at the end
/// of a path, and git asks for `tool /.git` too.
fn is_repository(at: &Path) -> io::Result<bool> {
    Ok(is_there(&at.join(".git"))? || is_bare_repository(at)?)
}

/// Whether git goes through `one` to read a folder's rules. It refuses a symbolic link there.
fn is_opened_for_rules(one: &Noted) -> bool {
    let name = one.path.file_name();
    one.is_junction && name.is_some_and(|name| name.eq_ignore_ascii_case(".gitignore"))
}

/// What `check-ignore` is asked about for `path`: itself, or the nearest folder above it that git
/// looks up under its own name, since git enters nothing below an ignored one. `None` without any.
/// The lead keeps a name that starts with `:` from being read as one of git's own words.
fn asked(folder: &Path, path: &Path) -> Option<Vec<u8>> {
    let mut up_to_folder = path.ancestors().take_while(|at| *at != folder);
    let at = up_to_folder.find(|at| keeps_its_name(at))?;
    Some([b"./", below(folder, at).as_slice()].concat())
}

/// Whether git looks `path` up under its own name. Windows changes some at a path's end (`aux`,
/// `tool `, `n.`), and git spells one that isn't valid text differently. The last name is tested
/// alone: from Windows 11 on, `aux` is a device by itself but not at the end of a whole path, and git
/// asks with a short one.
fn keeps_its_name(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    let is_kept = |whole: PathBuf| whole.file_name() == Some(name);
    cfg!(not(windows)) || name.to_str().is_some() && std::path::absolute(name).is_ok_and(is_kept)
}

/// `path` below `folder` as git spells it.
fn below(folder: &Path, path: &Path) -> Vec<u8> {
    let path = path.strip_prefix(folder).unwrap_or(path);
    let mut bytes = path.as_os_str().as_encoded_bytes().to_vec();
    if cfg!(windows) {
        for byte in bytes.iter_mut().filter(|byte| **byte == b'\\') {
            *byte = b'/';
        }
    }
    bytes
}

/// Those of `noted` that git ignores, spelled as [`asked`].
async fn ignored(
    folder: &Path,
    git_dir: &str,
    noted: &[Noted],
    until: Instant,
) -> AppResult<HashSet<Vec<u8>>> {
    let names = noted.iter().filter_map(|one| asked(folder, &one.path));
    let names: Vec<_> = names.collect();
    if names.is_empty() {
        return Ok(HashSet::new());
    }
    let git_dir = format!("--git-dir={git_dir}");
    let args = [
        &[git_dir.as_str()],
        &LISTING[..],
        &["check-ignore", "-z", "--stdin"],
    ]
    .concat();
    let mut answer = run_git_raw_input_bytes(
        Some(&folder.to_string_lossy()),
        &args,
        Some(&names.join(&0)),
        until.saturating_duration_since(Instant::now()),
    )
    .await?;
    // 1 says that none of them is ignored.
    if answer.code != 1 {
        answer = answer.exit_verdict()?;
    }
    let ignored = answer.stdout.split(|b| *b == 0);
    Ok(ignored.map(<[u8]>::to_vec).collect())
}

/// The repositories among `noted`, and the junctions that can be gone into.
fn told_apart(
    root: &Path,
    noted: Vec<Noted>,
    until: Instant,
) -> AppResult<(Vec<Found>, Vec<PathBuf>)> {
    let (mut found, mut open) = (Vec::new(), Vec::new());
    for Noted { path, is_junction } in noted {
        in_time(until)?;
        if is_junction && junctions::stays_here(&path) {
            open.push(path);
            continue;
        }
        found.push(Found {
            at: below(root, &path),
            is_whole: !is_junction && is_whole(&path).unwrap_or(false),
        });
    }
    Ok((found, open))
}

/// An error when one of `junctions`, which can all be gone into, leads to a place on its own way
/// below `root`, or to `root`. One that nobody may list is none: git doesn't go in there either, and
/// Windows keeps some (`AppData\Local\Application Data`).
fn refuse_a_circle(root: &Path, junctions: &[PathBuf], until: Instant) -> AppResult<()> {
    let mut places = HashMap::new();
    let mut circles = Vec::new();
    for path in junctions {
        in_time(until)?;
        let mut way = path.ancestors().take_while(|at| at.starts_with(root));
        let mut place = |at: &Path| {
            let known = places.entry(at.to_path_buf());
            known.or_insert_with(|| junctions::real_place(at)).clone()
        };
        let Some(there) = way.next().and_then(&mut place) else {
            continue;
        };
        if way.any(|at| place(at).as_ref() == Some(&there)) && std::fs::read_dir(path).is_ok() {
            circles.push(below(root, path));
        }
    }
    match circles.iter().min_by_key(|at| nearness(at)) {
        Some(nearest) => Err(in_a_circle(root, nearest)),
        None => Ok(()),
    }
}

/// Told by what lies in the `.git` folder alone; a link there is none of its parts.
fn is_whole(at: &Path) -> io::Result<bool> {
    let dot_git = at.join(".git");
    let is_folder = |path: &Path| Ok::<_, io::Error>(path.symlink_metadata()?.is_dir());
    Ok(is_folder(&dot_git)?
        && is_folder(&dot_git.join("objects"))?
        && is_folder(&dot_git.join("refs"))?
        && !is_there(&dot_git.join("commondir"))?
        && matches!(head_kind(&dot_git)?, Head::Valid))
}

#[cfg(not(windows))]
mod junctions {
    use std::fs::FileType;
    use std::path::{Path, PathBuf};

    pub(super) fn is_asked_about_first(_: &Path, _: FileType) -> bool {
        false
    }

    pub(super) fn stays_here(_: &Path) -> bool {
        false
    }

    pub(super) fn real_place(_: &Path) -> Option<PathBuf> {
        None
    }
}

#[cfg(windows)]
mod junctions {
    use std::fs::FileType;
    use std::os::windows::fs::FileTypeExt;
    use std::path::{Component, Path, PathBuf, Prefix};

    use crate::fsops::verbatim_path;
    use crate::git::init_folder::is_absent;
    use crate::git::junctions::is_junction;

    /// More junctions than this on one way can't be told.
    const MAX_JUNCTIONS: usize = 32;

    /// Whether git goes from `path` to another place than the folder of that name: through a
    /// junction, or to `n` for a folder `n.`. In doubt it does.
    pub(super) fn is_asked_about_first(path: &Path, kind: FileType) -> bool {
        if !kind.is_dir() && !kind.is_symlink_dir() {
            return false;
        }
        let Some(there) = gone_into(path) else {
            return true;
        };
        if there.file_name() != path.file_name() {
            return true;
        }
        kind.is_symlink_dir()
            && match std::fs::read_link(&there) {
                Ok(_) => is_junction(&there),
                Err(e) => !is_absent(&e),
            }
    }

    /// Whether no symbolic link lies on the way that git takes into `path`. Each part is asked about
    /// before anything behind it, in the form in which Windows takes a junction's own text.
    pub(super) fn stays_here(path: &Path) -> bool {
        gone_into(path).is_some_and(|there| is_free_of_links(&there, &mut 0))
    }

    /// Where git is once it has gone into `path`. Only for one that [`stays_here`].
    pub(super) fn real_place(path: &Path) -> Option<PathBuf> {
        std::fs::canonicalize(gone_into(path)?).ok()
    }

    /// The folder that Windows opens for the names in `path`, spelled so that it is taken as it is.
    fn gone_into(path: &Path) -> Option<PathBuf> {
        let inside = std::path::absolute(path.join("x")).ok()?;
        verbatim_path(inside.parent()?)
    }

    fn is_free_of_links(path: &Path, junctions: &mut usize) -> bool {
        let mut at = PathBuf::new();
        for part in path.components() {
            at.push(part);
            match part {
                Component::Prefix(_) | Component::RootDir => continue,
                Component::Normal(_) => {}
                Component::CurDir | Component::ParentDir => return false,
            }
            match at.symlink_metadata() {
                Ok(there) if !there.is_symlink() => {}
                Ok(_) => {
                    *junctions += 1;
                    let is_free = *junctions <= MAX_JUNCTIONS
                        && is_junction(&at)
                        && std::fs::read_link(&at)
                            .ok()
                            .and_then(|text| on_a_drive(&text))
                            .is_some_and(|target| is_free_of_links(&target, junctions));
                    if !is_free {
                        return false;
                    }
                }
                // Nothing opens what would lie behind a part that isn't there.
                Err(e) => return is_absent(&e),
            }
        }
        true
    }

    /// Where a junction leads by its `text`; `None` for anything but a drive or a volume.
    pub(super) fn on_a_drive(text: &Path) -> Option<PathBuf> {
        let target = verbatim_path(text)?;
        let Some(Component::Prefix(lead)) = target.components().next() else {
            return None;
        };
        let is_here = match lead.kind() {
            Prefix::VerbatimDisk(_) => true,
            Prefix::Verbatim(name) => name.as_encoded_bytes().starts_with(b"Volume{"),
            _ => false,
        };
        is_here.then_some(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::validate_repo_tests::outside_any_repo;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    fn in_good_time() -> Instant {
        Instant::now() + TEST_GIT_HANG_GUARD
    }

    /// Taken as it is, so a name Windows would change is made too.
    fn literal(at: &Path) -> PathBuf {
        #[cfg(windows)]
        return crate::fsops::verbatim_path(at).unwrap();
        #[cfg(not(windows))]
        at.to_path_buf()
    }

    fn write(at: &Path, text: impl AsRef<[u8]>) {
        let at = literal(at);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }

    /// A whole repository, with a file beside its `.git`.
    fn whole(at: &Path) {
        write(&at.join(".git/HEAD"), "ref: refs/heads/main\n");
        for part in ["objects", "refs"] {
            std::fs::create_dir_all(literal(&at.join(".git").join(part))).unwrap();
        }
        write(&at.join("a.txt"), "x");
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        folder: PathBuf,
        git_dir: String,
    }

    async fn fixture() -> Fixture {
        let (dir, root) = outside_any_repo();
        let folder = root.join("folder");
        std::fs::create_dir(&folder).unwrap();
        let git_dir = root.join("scratch").to_string_lossy().into_owned();
        let init = ["init", "-q", "--bare", "--template=", &git_dir];
        run_git(None, &init, TEST_GIT_HANG_GUARD).await.unwrap();
        Fixture {
            _dir: dir,
            root,
            folder,
            git_dir,
        }
    }

    impl Fixture {
        async fn found(&self) -> Vec<Vec<u8>> {
            let found = repositories_below(&self.folder, &self.git_dir, in_good_time());
            let mut at: Vec<_> = found.await.unwrap().into_iter().map(|one| one.at).collect();
            at.sort();
            at
        }

        /// The repositories that git's listing names. Only for whole ones on this computer.
        async fn listed(&self) -> Vec<Vec<u8>> {
            let git_dir = format!("--git-dir={}", self.git_dir);
            let verb = ["ls-files", "--others", "--exclude-standard", "-z"];
            let args = [&[git_dir.as_str()], &LISTING[..], &verb].concat();
            let folder = self.folder.to_string_lossy();
            let listed = run_git(Some(&folder), &args, TEST_GIT_HANG_GUARD).await;
            let listed = listed.unwrap().stdout;
            let entries = listed.split(|b| *b == 0);
            let mut at: Vec<_> = entries
                .filter_map(|entry| entry.strip_suffix(b"/"))
                .map(<[u8]>::to_vec)
                .collect();
            at.sort();
            at
        }

        /// Makes the tree anew, and holds the look against `named` and against git's own listing.
        async fn names(&self, tree: &str, make: impl FnOnce(&Path, &Path), named: &[&[u8]]) {
            let outside = self.root.join("outside");
            for at in [&self.folder, &outside] {
                let _ = std::fs::remove_dir_all(at);
                std::fs::create_dir(at).unwrap();
            }
            make(&self.folder, &outside);
            assert_eq!(self.found().await, named, "{tree}");
            assert_eq!(self.listed().await, named, "{tree}: git");
        }
    }

    #[tokio::test]
    async fn what_is_found_is_what_git_would_list() {
        let f = fixture().await;
        f.names("none", |at, _| write(&at.join("a/b.txt"), "x"), &[])
            .await;
        f.names("one of its own", |at, _| whole(at), &[]).await;
        let plain_and_deep = |at: &Path, _: &Path| {
            whole(&at.join("one"));
            whole(&at.join("a/b/deep"));
            whole(&at.join("a/b/deep/inner"));
            whole(&at.join("my \u{e9}t\u{e9}"));
        };
        let named: [&[u8]; 3] = [b"a/b/deep", b"my \xc3\xa9t\xc3\xa9", b"one"];
        f.names("plain and deep", plain_and_deep, &named).await;
        for (at, rule, is_named) in [
            (".gitignore", "/way/sub/\n", false),
            (".gitignore", "sub\n", false),
            (".gitignore", "way/\n", false),
            (".gitignore", "/way/*\n!/way/sub/\n", true),
            (".gitignore", "/way/\n!/way/sub/\n", false),
            ("way/.gitignore", "/sub/\n", false),
            ("way/sub/.gitignore", "*\n", true),
        ] {
            let ruled = |folder: &Path, _: &Path| {
                whole(&folder.join("way/sub"));
                write(&folder.join(at), rule);
            };
            let named: &[&[u8]] = if is_named { &[b"way/sub"] } else { &[] };
            f.names(rule, ruled, named).await;
        }
        let brackets = |at: &Path, _: &Path| {
            whole(&at.join("a[b]"));
            whole(&at.join("ab"));
            write(&at.join(".gitignore"), "/a[b]/\n");
        };
        f.names("a name like a pattern", brackets, &[b"a[b]"]).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_name_like_gits_own_words_is_a_name() {
        let f = fixture().await;
        let make = |at: &Path, _: &Path| {
            whole(&at.join(":(exclude)x"));
            whole(&at.join(":!y"));
            write(&at.join(".gitignore"), "/:!y/\n");
        };
        f.names("words", make, &[b":(exclude)x"]).await;
        let backslash = |at: &Path, _: &Path| whole(&at.join("a\\b"));
        f.names("a backslash", backslash, &[b"a\\b"]).await;
    }

    /// macOS makes no such name.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_name_that_is_no_text_is_a_name() {
        use std::os::unix::ffi::OsStrExt;
        let f = fixture().await;
        let make = |at: &Path, _: &Path| {
            for name in [b"\xff", b"\xfe"] {
                whole(&at.join(std::ffi::OsStr::from_bytes(name)));
            }
            write(&at.join(".gitignore"), b"/\xfe/\n");
        };
        f.names("no text", make, &[b"\xff"]).await;
    }

    /// Git lists a link as a file.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_symbolic_link_is_not_gone_through() {
        let f = fixture().await;
        let make = |at: &Path, outside: &Path| {
            whole(outside);
            std::os::unix::fs::symlink(outside, at.join("link")).unwrap();
        };
        f.names("a link", make, &[]).await;
    }

    #[tokio::test]
    async fn a_look_without_time_is_a_timeout() {
        let f = fixture().await;
        let look = repositories_below(&f.folder, &f.git_dir, Instant::now()).await;
        assert!(matches!(look, Err(AppError::Timeout(_))), "{look:?}");
        let one = [f.folder.join("one")];
        let look = refuse_a_circle(&f.folder, &one, Instant::now());
        assert!(matches!(look, Err(AppError::Timeout(_))), "{look:?}");
    }

    #[tokio::test]
    async fn a_question_that_git_does_not_answer_is_an_error() {
        let f = fixture().await;
        let none = f.root.join("none");
        std::fs::create_dir(&none).unwrap();
        whole(&f.folder.join("one"));
        let none = none.to_string_lossy();
        let look = repositories_below(&f.folder, &none, in_good_time()).await;
        assert!(matches!(look, Err(AppError::Git { .. })), "{look:?}");
    }

    #[test]
    fn only_a_whole_plain_repository_is_whole() {
        let (_dir, root) = outside_any_repo();
        let at = root.join("one");
        let dot_git = at.join(".git");
        whole(&at);
        assert!(is_whole(&at).unwrap());
        write(&dot_git.join("commondir"), "../../main/.git\n");
        assert!(!is_whole(&at).unwrap());
        std::fs::remove_file(dot_git.join("commondir")).unwrap();
        write(&dot_git.join("HEAD"), "x\n");
        assert!(!is_whole(&at).unwrap());
        for part in ["objects", "refs"] {
            std::fs::remove_dir_all(&dot_git).unwrap();
            whole(&at);
            std::fs::remove_dir(dot_git.join(part)).unwrap();
            assert!(!is_whole(&at).unwrap_or(false), "{part}");
            write(&dot_git.join(part), "x");
            assert!(!is_whole(&at).unwrap(), "{part}");
        }
        std::fs::remove_dir_all(&dot_git).unwrap();
        write(&dot_git, "gitdir: ../two/.git\n");
        whole(&root.join("two"));
        assert!(!is_whole(&at).unwrap_or(false));
    }

    #[cfg(windows)]
    mod on_windows {
        use super::super::junctions::{on_a_drive, stays_here};
        use super::*;
        use crate::test_junction::make_junction;

        /// Leaves everything out but folders and text files.
        const FOLDERS_COUNT: &str = "*\n!*/\n!*.txt\n";

        /// Whether the symbolic link could be made: it takes a right that not everybody has.
        fn made_symlink(at: &Path, to: &Path) -> bool {
            let made = std::os::windows::fs::symlink_dir(to, at).is_ok();
            if !made {
                eprintln!("no right to make a symbolic link");
            }
            made
        }

        #[tokio::test]
        async fn what_is_found_behind_a_junction_is_what_git_would_list() {
            let f = fixture().await;
            for (rule, is_named) in [
                ("", true),
                ("way/\n", false),
                ("/way/\n", false),
                ("way\n", false),
                ("/way/sub/\n", false),
                ("sub/\n", false),
                ("/way/*\n!/way/sub/\n", true),
            ] {
                let make = |at: &Path, outside: &Path| {
                    whole(&outside.join("sub"));
                    make_junction(&at.join("way"), outside);
                    write(&at.join(".gitignore"), rule);
                };
                let named: &[&[u8]] = if is_named { &[b"way/sub"] } else { &[] };
                f.names(rule, make, named).await;
            }
            let itself = |at: &Path, outside: &Path| {
                whole(outside);
                make_junction(&at.join("way"), outside);
            };
            f.names("the junction itself", itself, &[b"way"]).await;
            let in_the_target = |at: &Path, outside: &Path| {
                whole(&outside.join("sub"));
                write(&outside.join(".gitignore"), "/sub/\n");
                make_junction(&at.join("way"), outside);
            };
            f.names("a rule in the target", in_the_target, &[]).await;
            let both = |at: &Path, outside: &Path| {
                whole(&outside.join("sub"));
                make_junction(&at.join("one"), outside);
                make_junction(&at.join("two"), outside);
            };
            f.names("two ways", both, &[b"one/sub", b"two/sub"]).await;
            let one = |at: &Path, outside: &Path| {
                both(at, outside);
                write(&at.join(".gitignore"), "/one/\n");
            };
            f.names("one of two ways", one, &[b"two/sub"]).await;
            let through_two = |at: &Path, outside: &Path| {
                whole(&outside.join("far/sub"));
                std::fs::create_dir(outside.join("near")).unwrap();
                make_junction(&outside.join("near/next"), &outside.join("far"));
                make_junction(&at.join("way"), &outside.join("near"));
            };
            f.names("two behind each other", through_two, &[b"way/next/sub"])
                .await;
            let dead = |at: &Path, outside: &Path| {
                let gone = outside.join("gone");
                std::fs::create_dir(&gone).unwrap();
                make_junction(&at.join("way"), &gone);
                std::fs::remove_dir(&gone).unwrap();
            };
            f.names("a dead one", dead, &[]).await;
            // At a path's end Windows takes `tool ` to `tool`, so it seems to lie where `next` leads.
            let beside = |at: &Path, outside: &Path| {
                std::fs::create_dir(literal(&at.join("tool "))).unwrap();
                make_junction(&at.join("next"), outside);
                std::fs::rename(at.join("next"), literal(&at.join("tool /next"))).unwrap();
                make_junction(&at.join("tool"), outside);
            };
            f.names("no circle", beside, &[]).await;
        }

        #[tokio::test]
        async fn a_name_that_windows_would_change_is_taken_as_git_takes_it() {
            let f = fixture().await;
            // Git only looks such a `.git` file up, whatever it holds, and finds no whole repository
            // in a `.git` folder there.
            let points = |at: &Path, outside: &Path| {
                whole(outside);
                let to = outside.join(".git");
                write(&at.join(".git"), format!("gitdir: {}\n", to.display()));
            };
            let odd = |at: &Path, outside: &Path| {
                for name in ["tool ", "tool...", "aux"] {
                    points(&at.join(name), outside);
                }
            };
            let named: [&[u8]; 3] = [b"aux", b"tool ", b"tool..."];
            f.names("odd ends", odd, &named).await;
            let ruled = |at: &Path, outside: &Path| {
                odd(at, outside);
                write(&at.join(".gitignore"), FOLDERS_COUNT);
            };
            f.names("rules for folders alone", ruled, &named).await;
            let below_one = |at: &Path, outside: &Path| {
                odd(&at.join("m"), outside);
                write(&at.join(".gitignore"), "/m/\n");
            };
            f.names("below an ignored folder", below_one, &[]).await;
            // Git opens `n` for `n.`, which no rule leaves out.
            let beside = |at: &Path, outside: &Path| {
                points(&at.join("n"), outside);
                std::fs::create_dir(literal(&at.join("n."))).unwrap();
                write(&at.join(".gitignore"), "/n/\n");
            };
            f.names("a folder beside", beside, &[b"n."]).await;
        }

        /// The verbatim form stands for a Windows that leaves `aux` alone at the end of a whole path.
        #[test]
        fn a_name_is_judged_apart_from_the_path_before_it() {
            for (path, is_kept) in [
                (r"\\?\C:\a\aux", false),
                (r"\\?\C:\a\n.", false),
                (r"C:\a\tool ", false),
                (r"C:\n.\tool", true),
                (r"\\?\C:\aux\auxiliary", true),
            ] {
                assert_eq!(keeps_its_name(Path::new(path)), is_kept, "{path}");
            }
        }

        #[tokio::test]
        async fn a_name_that_is_no_text_counts() {
            use std::os::windows::ffi::OsStringExt;
            let f = fixture().await;
            let name = std::ffi::OsString::from_wide(&[0xd800]);
            std::fs::create_dir_all(f.folder.join(&name).join(".git")).unwrap();
            // The listing has another spelling of it, which a rule with these bytes doesn't match.
            let by_name = [b"/", name.as_encoded_bytes()].concat();
            for rules in [FOLDERS_COUNT.as_bytes(), &by_name] {
                write(&f.folder.join(".gitignore"), rules);
                assert_eq!(f.found().await, [name.as_encoded_bytes()], "{rules:?}");
            }
        }

        #[tokio::test]
        async fn a_folder_beside_a_way_to_our_own_git_dir_is_not_taken_for_it() {
            let f = fixture().await;
            write(&f.folder.join("tool /.git"), "x");
            make_junction(&f.folder.join("tool"), Path::new(&f.git_dir));
            assert_eq!(f.found().await, [b"tool "]);
        }

        /// Such a one opens what the symbolic link names, a share too.
        #[tokio::test]
        async fn a_junction_over_a_symbolic_link_counts_and_is_not_gone_into() {
            let f = fixture().await;
            let (real, way) = (f.root.join("real"), f.root.join("way"));
            whole(&real.join("deep/sub"));
            std::fs::create_dir_all(way.join("deep")).unwrap();
            let over = f.folder.join("over");
            make_junction(&over, &way.join("deep"));
            // One whose way goes on through another junction.
            let further = f.root.join("further");
            make_junction(&further, &way);
            make_junction(&f.folder.join("twice"), &further.join("deep"));
            std::fs::remove_dir_all(&way).unwrap();
            if !made_symlink(&way, &real) {
                return;
            }
            assert!(over.join("sub/.git").exists());
            assert_eq!(f.found().await, [&b"over"[..], b"twice"]);
            write(&f.folder.join(".gitignore"), "/over\n/twice\n");
            assert_eq!(f.found().await, Vec::<Vec<u8>>::new());
            // `n` names a link, and git opens it for `n.`.
            std::fs::remove_dir(&over).unwrap();
            std::fs::remove_dir(f.folder.join("twice")).unwrap();
            assert!(made_symlink(&f.folder.join("n"), &real.join("deep")));
            assert_eq!(f.found().await, Vec::<Vec<u8>>::new());
            std::fs::create_dir(literal(&f.folder.join("n."))).unwrap();
            assert_eq!(f.found().await, [b"n."]);
        }

        #[test]
        fn a_junction_leads_to_a_drive_or_cannot_be_told() {
            let volume = r"\\?\Volume{11111111-2222-3333-4444-555555555555}\";
            for (text, there) in [
                (r"C:\a\b", Some(r"\\?\C:\a\b")),
                (r"\\?\C:\a.", Some(r"\\?\C:\a.")),
                (volume, Some(volume)),
                (r"\\server.invalid\share\a", None),
                (r"\\?\UNC\server.invalid\share\a", None),
                (r"\\?\GLOBALROOT\Device\Mup\server.invalid\share", None),
                (r"\\.\C:\a", None),
                (r"a\b", None),
            ] {
                assert_eq!(
                    on_a_drive(Path::new(text)),
                    there.map(PathBuf::from),
                    "{text}"
                );
            }
        }

        /// Each names the next one, and the last the first.
        #[test]
        fn junctions_that_name_each_other_cannot_be_told() {
            let (_dir, root) = outside_any_repo();
            let (one, two) = (root.join("one"), root.join("two"));
            std::fs::create_dir(&two).unwrap();
            make_junction(&one, &two);
            assert!(stays_here(&one));
            std::fs::remove_dir(&two).unwrap();
            assert!(stays_here(&one), "a dead one");
            make_junction(&two, &one);
            assert!(!stays_here(&one));
        }
    }
}
