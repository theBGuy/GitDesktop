//! The repositories below a plain folder. Git's listing of it opens the `.git` of every folder
//! that it comes to, and on Windows one that names a share signs the user in there. A folder that
//! holds another repository is refused whatever its `.git` is or names, so those are found first
//! and the listing starts only when there are none. No `.git` file is opened for that: it is
//! enough that one is there.
//!
//! The look goes level by level: it reads the folders of one, asks git once which of the folders
//! and junctions in them are ignored, and goes into the others alone. So nothing below an ignored
//! folder is read, as the listing enters none. Two kinds of rule don't keep the look out, since git
//! can't be asked there: one on a folder whose name Windows changes (`tool `), and one on what lies
//! below it while a symbolic link `tool` is beside it.
//!
//! `check-ignore` opens no nested `.git`, and its answers are the listing's for a rule on a
//! junction, below one and inside its target (measured, git 2.51.1). They aren't for a name that
//! Windows changes at a path's end: it looks up another entry there, so a folder above is asked
//! about instead. For the names in a folder git reads the `.gitignore` there and those above, and
//! goes through a junction of that name. Each of these folders has been read by then, and such a
//! junction in one ends the look: git must not be asked about names before their folder was read.
//! It holds all those rules in memory, so too many on one way ([`MAX_RULES`]) end the look as well.
//!
//! The listing goes through a junction as through a folder, and lists a symbolic link as a file. So
//! junctions are gone through in rounds, each once it is known that git doesn't ignore it and that
//! no symbolic link lies on its way, since such a one does open a share.
//!
//! A round that finds any ends the look, so those behind a junction are named only when there are
//! no others. A junction that leads back to a place on its own way has no end behind it: the look
//! ends with an error that names it.
//!
//! Not covered: a `.git` or a link made between this look and the listing, a `.gitignore` that grows
//! between this look and git's reading of it, and a drive letter that stands for a network folder,
//! where the user is signed in already.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::fs::FileType;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use crate::error::{AppError, AppResult};
use crate::git::init_folder::{
    blocking, broken_off, closed, in_a_circle, is_absent, is_bare_repository, is_link, is_there,
    linked_rules, nearness, settled, too_many_rules,
};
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

/// How many bytes of `.gitignore` files may lie on one way, a folder's own and those above it, which
/// git holds at one time; the error says 4 MB. With 4 MB of one-letter lines git takes 162 MB of
/// memory, with 16 MB 527 MB (measured 2026-12-30, git 2.51.1, Windows, private bytes at the peak).
/// Six large public repositories hold 47 KB at most.
const MAX_RULES: u64 = 4 << 20;

/// Reading a folder waits for the disk more than for a processor.
const READERS: usize = 8;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Found {
    /// The folder's path below the one looked through, as git spells it.
    pub(super) at: Vec<u8>,
    /// Its `.git` is a folder with all that git needs in it: no worktree's, no submodule's, and not
    /// a bare repository.
    pub(super) is_whole: bool,
}

/// A folder of a level, with nothing in it looked up yet.
struct Noted {
    path: PathBuf,
    /// Not known yet to be one that can be gone into.
    is_junction: bool,
}

#[derive(Default)]
struct Level {
    found: Vec<Found>,
    /// Those that can be gone into, once nothing is found without them.
    junctions: Vec<PathBuf>,
    /// What lies in the folders gone into. Git hasn't been asked about it.
    inside: Vec<Noted>,
    /// The folders that couldn't be opened, each with the error for it.
    unopened: Vec<(PathBuf, AppError)>,
    /// The `.gitignore` files in the folders gone into, each with its length.
    rules: Vec<(PathBuf, u64)>,
}

/// The repositories below the resolved `folder` that git doesn't ignore, in no particular order:
/// every folder that holds a `.git`, whatever that is, and every bare one. None is entered. A
/// junction that can't be told to stay on this computer counts as one. `git_dir` is the listing's,
/// and no repository of the user's. An [`AppError::Timeout`] from `until` on. When there are none but a
/// folder couldn't be opened, the answer is an error that names the nearest such one.
pub(super) async fn repositories_below(
    folder: &Path,
    git_dir: &str,
    until: Instant,
) -> AppResult<Vec<Found>> {
    let as_folder = |path| Noted {
        path,
        is_junction: false,
    };
    let (mut found, mut junctions, mut unopened) = (Vec::new(), Vec::new(), Vec::new());
    let mut ways = HashMap::new();
    let mut level = vec![as_folder(folder.to_path_buf())];
    loop {
        let (root, own) = (folder.to_path_buf(), PathBuf::from(git_dir));
        let mut read = blocking(move || read_level(&root, &own, &level, until)).await?;
        found.append(&mut read.found);
        junctions.append(&mut read.junctions);
        unopened.append(&mut read.unopened);
        level = read.inside;
        refuse_linked_rules(folder, &level)?;
        refuse_too_many_rules(folder, read.rules, &mut ways)?;
        let ignored = ignored(folder, git_dir, &level, until).await?;
        level.retain(|one| asked(folder, &one.path).is_none_or(|at| !ignored.contains(&at)));
        if !level.is_empty() {
            continue;
        }
        if !found.is_empty() {
            return Ok(found);
        }
        if junctions.is_empty() {
            let nearest = unopened.into_iter();
            let nearest = nearest.min_by_key(|(at, _)| nearness(&below(folder, at)));
            return nearest.map_or(Ok(found), |(_, error)| Err(error));
        }
        let (root, next) = (folder.to_path_buf(), std::mem::take(&mut junctions));
        let next = blocking(move || refuse_a_circle(&root, &next, until).map(|()| next));
        level = next.await?.into_iter().map(as_folder).collect();
    }
}

fn in_time(until: Instant) -> AppResult<()> {
    match Instant::now() < until {
        true => Ok(()),
        false => Err(AppError::Timeout(0)),
    }
}

/// Goes into every folder of `level`, none of which git ignores. Several threads do, so the order
/// of what it answers can differ.
fn read_level(root: &Path, own: &Path, level: &[Noted], until: Instant) -> AppResult<Level> {
    let own = std::fs::canonicalize(own)?;
    let next = AtomicUsize::new(0);
    let reader = || {
        let mut read = Level::default();
        while let Some(one) = level.get(next.fetch_add(1, Ordering::Relaxed)) {
            go_into(root, &own, one, until, &mut read)?;
        }
        Ok::<_, AppError>(read)
    };
    let processors = std::thread::available_parallelism().map_or(1, |n| n.get());
    let readers = processors.min(READERS).min(level.len());
    std::thread::scope(|scope| {
        // One that can't start leaves its part to the others.
        let start = |_| std::thread::Builder::new().spawn_scoped(scope, reader).ok();
        let others: Vec<_> = (1..readers).filter_map(start).collect();
        let mut read = reader()?;
        for other in others {
            let other = other.join();
            let mut other = other.unwrap_or_else(|e| std::panic::resume_unwind(e))?;
            read.found.append(&mut other.found);
            read.junctions.append(&mut other.junctions);
            read.inside.append(&mut other.inside);
            read.unopened.append(&mut other.unopened);
            read.rules.append(&mut other.rules);
        }
        Ok(read)
    })
}

/// Adds `one` to the repositories, the junctions or the unopened of `read`, or what lies in it to
/// `inside` and `rules`.
fn go_into(
    root: &Path,
    own: &Path,
    one: &Noted,
    until: Instant,
    read: &mut Level,
) -> AppResult<()> {
    // For each folder too: one without entries would be read on after the time is up.
    in_time(until)?;
    let path = &one.path;
    let found = |is_whole| Found {
        at: below(root, path),
        is_whole,
    };
    if one.is_junction {
        match junctions::stays_here(path) {
            true => read.junctions.push(path.clone()),
            false => read.found.push(found(false)),
        }
        return Ok(());
    }
    // By name first: Windows takes `tool ` at a path's end to the entry `tool` beside it.
    let is_own = || {
        path.file_name() == own.file_name()
            && std::fs::canonicalize(path).is_ok_and(|real| real == own)
    };
    // Ahead of the look at its `.git`, which can't be told either while the folder is being deleted.
    let is_denied = |opened: &io::Result<_>| {
        let denied = opened.as_ref().err().map(io::Error::kind);
        denied == Some(io::ErrorKind::PermissionDenied) && !is_link(path)
    };
    let entries = settled(until, || std::fs::read_dir(path), is_denied);
    if path != root {
        match is_repository(path) {
            Ok(false) => {}
            Ok(true) if is_own() => return Ok(()),
            // On Windows git could still go through a link there that we may not read.
            Err(_) if cfg!(not(windows)) && entries.is_err() => {}
            Ok(true) | Err(_) => {
                read.found.push(found(is_whole(path).unwrap_or(false)));
                return Ok(());
            }
        }
    }
    let entries = match entries {
        Ok(entries) => entries,
        Err(e) => {
            let error = unopened(root, path, &e);
            read.unopened
                .extend(error.map(|error| (path.clone(), error)));
            return Ok(());
        }
    };
    let entries = entries.map(|entry| entry.map(|entry| (entry.path(), entry.file_type())));
    note(path, path == root, entries, until, read)
}

/// The error for the folder at `path`, which can't be opened. Git could open it when it comes by, and
/// would list a bare repository in it as files.
///
/// `None` for one that is gone, and for a link, since Windows keeps some that nobody may list. `None`
/// too for one that git couldn't be asked about: it may leave the folder out, and warns when it
/// doesn't.
fn unopened(root: &Path, path: &Path, error: &io::Error) -> Option<AppError> {
    let itself = [b"./", below(root, path).as_slice()].concat();
    let is_asked_about = path == root || asked(root, path) == Some(itself);
    if is_absent(error) || is_link(path) || !is_asked_about {
        return None;
    }
    Some(match error.kind() {
        io::ErrorKind::PermissionDenied => closed(path, path == root),
        _ => broken_off(path, path == root, error),
    })
}

/// Adds the folders and junctions of `entries`, the listing of `folder`, to `inside`, and its
/// `.gitignore` to `rules`. One that breaks off is an error: what is missing of it could hold a
/// repository.
fn note(
    folder: &Path,
    is_root: bool,
    entries: impl Iterator<Item = io::Result<(PathBuf, io::Result<FileType>)>>,
    until: Instant,
    read: &mut Level,
) -> AppResult<()> {
    let mut rules: Option<PathBuf> = None;
    for entry in entries {
        in_time(until)?;
        let (path, kind) = entry.map_err(|e| broken_off(folder, is_root, &e))?;
        // One that the root itself got meanwhile is found when we make ours.
        if is_root && path.ends_with(".git") {
            continue;
        }
        let kind = match kind {
            Ok(kind) => kind,
            Err(e) if is_absent(&e) => continue,
            Err(e) => return Err(broken_off(folder, is_root, &e)),
        };
        let is_junction = junctions::is_asked_about_first(&path, kind);
        if is_junction || kind.is_dir() {
            read.inside.push(Noted { path, is_junction });
        } else if kind.is_file()
            && is_named_as_rules(&path)
            && (rules.is_none() || path.ends_with(".gitignore"))
        {
            rules = Some(path);
        }
    }
    let Some(rules) = rules else {
        return Ok(());
    };
    // Git opens that one name, which finds another spelling only where letter case doesn't count. It
    // reads none through a symbolic link.
    match folder.join(".gitignore").symlink_metadata() {
        Ok(file) if file.is_file() => read.rules.push((rules, file.len())),
        Ok(_) => {}
        Err(e) if is_absent(&e) => {}
        Err(e) => return Err(broken_off(folder, is_root, &e)),
    }
    Ok(())
}

/// Whether `path` is named like a folder's rules, in any letter case. Git reads the one it finds as
/// `.gitignore`, which the name alone doesn't tell.
fn is_named_as_rules(path: &Path) -> bool {
    let name = path.file_name();
    name.is_some_and(|name| name.eq_ignore_ascii_case(".gitignore"))
}

/// Only what is in `at` is looked up, never `at` itself: Windows drops a dot or a space at the end
/// of a path, and git asks for `tool /.git` too.
fn is_repository(at: &Path) -> io::Result<bool> {
    Ok(is_there(&at.join(".git"))? || is_bare_repository(at)?)
}

/// An error when `inside`, which git hasn't been asked about, holds a junction that git would go
/// through to read a folder's rules. It refuses a symbolic link there.
fn refuse_linked_rules(folder: &Path, inside: &[Noted]) -> AppResult<()> {
    let is_rules = |one: &&Noted| one.is_junction && is_named_as_rules(&one.path);
    let rules = inside.iter().filter(is_rules);
    let ways = rules.map(|one| below(folder, &one.path));
    match ways.min_by_key(|at| nearness(at)) {
        Some(nearest) => Err(linked_rules(folder, &nearest)),
        None => Ok(()),
    }
}

/// The `.gitignore` files that git holds for a folder: its own and those of the folders above.
struct Way {
    size: u64,
    largest: (PathBuf, u64),
}

/// Adds `rules`, the files of a level with their lengths, to `ways`, which has an entry for each
/// folder that holds one. An error when one way is over [`MAX_RULES`]. A folder comes after those above it.
fn refuse_too_many_rules(
    folder: &Path,
    rules: Vec<(PathBuf, u64)>,
    ways: &mut HashMap<PathBuf, Way>,
) -> AppResult<()> {
    let mut over = Vec::new();
    for (at, size) in rules {
        let Some(inside) = at.parent().map(Path::to_path_buf) else {
            continue;
        };
        let way = match inside.ancestors().find_map(|above| ways.get(above)) {
            Some(above) => Way {
                size: above.size.saturating_add(size),
                largest: match size > above.largest.1 {
                    true => (at, size),
                    false => above.largest.clone(),
                },
            },
            None => Way {
                size,
                largest: (at, size),
            },
        };
        if way.size > MAX_RULES {
            over.push((Reverse(way.size), below(folder, &way.largest.0)));
        }
        ways.insert(inside, way);
    }
    match over.iter().min_by_key(|(size, at)| (*size, nearness(at))) {
        Some((_, largest)) => Err(too_many_rules(folder, largest)),
        None => Ok(()),
    }
}

/// What `check-ignore` is asked about for `path`: itself, or the nearest folder above it that git
/// looks up under its own name, since git enters nothing below an ignored one. `None` without any.
/// The lead keeps a name that starts with `:` from being read as one of git's own words.
///
/// `None` too below a folder `tool ` beside a symbolic link `tool`: git takes the way for one
/// through the link and ends the whole run. So no rule for what lies below there is honoured.
fn asked(folder: &Path, path: &Path) -> Option<Vec<u8>> {
    let mut up_to_folder = path.ancestors().take_while(|at| *at != folder);
    let at = up_to_folder.find(|at| keeps_its_name(at))?;
    if up_to_folder.any(|above| !keeps_its_name(above) && junctions::is_beside_a_link(above)) {
        return None;
    }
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

    pub(super) fn is_beside_a_link(_: &Path) -> bool {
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

    /// Whether a symbolic link lies where Windows looks for `path`, a folder whose name it changes.
    /// Nothing behind that link is looked up.
    pub(super) fn is_beside_a_link(path: &Path) -> bool {
        path.symlink_metadata().is_ok_and(|at| at.is_symlink()) && !is_junction(path)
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

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use crate::git::init_folder::test_support::deleting;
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

    const DEEP: [&[u8]; 2] = [b"way/a/b/sub", b"way/c/sub"];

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
        // Rules that take effect on the way to a repository.
        for (rules, named) in [
            (&[(".gitignore", "/way/\n")][..], &[][..]),
            (&[(".gitignore", "/way/a/\n")], &[&b"way/c/sub"[..]]),
            (&[(".gitignore", "/way/\n!/way/a/b/sub/\n")], &[]),
            (&[(".gitignore", "/way/a/*\n!/way/a/b/\n")], &DEEP),
            (&[(".gitignore", "*\n!*/\n")], &DEEP),
            (&[(".gitignore", "*\n!/way/\n")], &[]),
            (&[("way/.gitignore", "/a/\n")], &[b"way/c/sub"]),
            (&[("way/a/.gitignore", "b\n")], &[b"way/c/sub"]),
            (&[("way/a/b/.gitignore", "*\n")], &[b"way/c/sub"]),
            (
                &[(".gitignore", "b/\n"), ("way/a/.gitignore", "!b/\n")],
                &DEEP,
            ),
        ] {
            let ruled = |folder: &Path, _: &Path| {
                whole(&folder.join("way/a/b/sub"));
                whole(&folder.join("way/c/sub"));
                for (at, rule) in rules {
                    write(&folder.join(at), rule);
                }
            };
            f.names(&format!("{rules:?}"), ruled, named).await;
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

    /// Folders without an entry are each a step as well.
    #[test]
    fn no_folder_is_read_once_the_time_is_up() {
        let (_dir, root) = outside_any_repo();
        let (own, empty) = (root.join("own"), root.join("empty"));
        std::fs::create_dir(&own).unwrap();
        std::fs::create_dir(&empty).unwrap();
        for is_junction in [false, true] {
            let path = empty.clone();
            let level = [Noted { path, is_junction }];
            assert!(read_level(&root, &own, &level, in_good_time()).is_ok());
            let late = read_level(&root, &own, &level, Instant::now());
            assert!(matches!(late, Err(AppError::Timeout(_))));
        }
    }

    /// How long the folder takes to read isn't known, so the time is narrowed down until it is up
    /// halfway through.
    #[test]
    fn a_folder_is_not_read_on_once_the_time_is_up() {
        const ENTRIES: usize = 1_000;
        let (_dir, root) = outside_any_repo();
        for one in 0..ENTRIES {
            std::fs::create_dir(root.join(one.to_string())).unwrap();
        }
        let one = Noted {
            path: root.clone(),
            is_junction: false,
        };
        let mut time = std::time::Duration::from_millis(1);
        let stops_halfway = (0..1_000).any(|_| {
            let mut read = Level::default();
            match go_into(&root, &root, &one, Instant::now() + time, &mut read) {
                Ok(()) => time /= 2,
                Err(AppError::Timeout(_)) if read.inside.is_empty() => time *= 2,
                Err(AppError::Timeout(_)) => return read.inside.len() < ENTRIES,
                Err(other) => panic!("{other:?}"),
            }
            false
        });
        assert!(stops_halfway);
    }

    #[test]
    fn a_listing_that_breaks_off_is_an_error() {
        let (_dir, root) = outside_any_repo();
        std::fs::create_dir(root.join("a")).unwrap();
        let kind = std::fs::metadata(&root).unwrap().file_type();
        let looked = |is_root, entries: Vec<io::Result<(&str, io::Result<FileType>)>>| {
            let entries = entries.into_iter();
            let entries = entries.map(|one| one.map(|(name, kind)| (root.join(name), kind)));
            let mut read = Level::default();
            let looked = note(&root, is_root, entries, in_good_time(), &mut read);
            looked
                .map(|()| read.inside.len())
                .map_err(|e| e.to_string())
        };
        let lost = || io::Error::other("the drive is gone");
        for (is_root, way_out) in [
            (true, "Try again."),
            (
                false,
                "Try again, or leave that folder out with a .gitignore file.",
            ),
        ] {
            let expected = AppError::Command(format!(
                "GitDesktop couldn't read all of {}, so it can't tell whether a repository is in \
                 it. {way_out}\nthe drive is gone",
                root.display()
            ));
            let expected = Err(expected.to_string());
            let breaks_off = vec![Ok(("a", Ok(kind))), Err(lost())];
            assert_eq!(looked(is_root, breaks_off), expected);
            assert_eq!(looked(is_root, vec![Ok(("a", Err(lost())))]), expected);
        }
        // One that is gone by now holds nothing.
        let gone = || io::Error::from(io::ErrorKind::NotFound);
        let entries = vec![Ok(("b", Err(gone()))), Ok(("a", Ok(kind)))];
        assert_eq!(looked(true, entries), Ok(1));
    }

    /// Whatever the reason: git could open the folder a moment later.
    #[test]
    fn a_folder_that_cannot_be_opened_is_told_by_the_reason() {
        let (_dir, root) = outside_any_repo();
        let at = root.join("a");
        std::fs::create_dir(&at).unwrap();
        let told = |error| unopened(&root, &at, &error).map(|e| e.to_string());
        let lost = || io::Error::other("the drive is gone");
        let as_text = |error: AppError| Some(error.to_string());
        assert_eq!(told(lost()), as_text(broken_off(&at, false, &lost())));
        let itself = unopened(&root, &root, &lost()).map(|e| e.to_string());
        assert_eq!(itself, as_text(broken_off(&root, true, &lost())));
        let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
        let closed = |at: &Path, way_out: &str| {
            as_text(AppError::Command(format!(
                "Git can't open the folder {}, so GitDesktop can't tell whether it holds a \
                 repository. Give yourself access to it, {way_out}",
                at.display()
            )))
        };
        let way_out = "or leave it out with a .gitignore file.";
        assert_eq!(told(denied()), closed(&at, way_out));
        let itself = unopened(&root, &root, &denied()).map(|e| e.to_string());
        assert_eq!(itself, closed(&root, "then try again."));
        let gone = io::Error::from(io::ErrorKind::NotFound);
        assert_eq!(told(gone), None);
    }

    /// Nothing can be looked up in it either, so one whose deletion doesn't end counts, as any such
    /// folder does. That is said only after the wait for it.
    #[cfg(windows)]
    #[test]
    fn a_folder_in_the_middle_of_its_deletion_is_given_time_to_go() {
        let (_dir, root) = outside_any_repo();
        let at = root.join("a");
        std::fs::create_dir(&at).unwrap();
        let held = deleting(&at);
        let one = Noted {
            path: at.clone(),
            is_junction: false,
        };
        let look = || {
            let mut read = Level::default();
            go_into(&root, &root, &one, in_good_time(), &mut read).unwrap();
            assert!(read.unopened.is_empty());
            read.found
        };
        let began = Instant::now();
        let itself = Found {
            at: b"a".to_vec(),
            is_whole: false,
        };
        assert_eq!(look(), [itself]);
        assert!(began.elapsed() >= std::time::Duration::from_millis(100));
        drop(held);
        assert_eq!(look(), []);
    }

    /// Git reads no rules from it, and nothing leads away.
    #[tokio::test]
    async fn a_folder_named_gitignore_is_a_folder() {
        let f = fixture().await;
        let make = |at: &Path, _: &Path| {
            write(&at.join(".gitignore/a.txt"), "x");
            whole(&at.join("a/.gitignore/sub"));
        };
        f.names("such folders", make, &[b"a/.gitignore/sub"]).await;
    }

    /// More in both directions than a pipe holds. Each name that got lost would be found.
    #[tokio::test]
    async fn a_level_of_very_many_folders_is_asked_about_whole() {
        let f = fixture().await;
        let long = "x".repeat(120);
        for one in 0..1_500 {
            write(&f.folder.join(format!("{one}{long}/.git")), "x");
        }
        write(&f.folder.join("tool/.git"), "x");
        write(&f.folder.join(".gitignore"), format!("*{long}/\n"));
        assert_eq!(f.found().await, [b"tool"]);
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
            for (at, rule, named) in [
                (".gitignore", "", &DEEP[..]),
                (".gitignore", "/way/a/\n", &[b"way/c/sub"]),
                (".gitignore", "*\n!*/\n", &DEEP),
                (".gitignore", "/way/\n!/way/a/b/sub/\n", &[]),
                ("way/.gitignore", "/a/\n", &[b"way/c/sub"]),
                ("way/a/.gitignore", "b/\n", &[b"way/c/sub"]),
            ] {
                let make = |folder: &Path, outside: &Path| {
                    whole(&outside.join("a/b/sub"));
                    whole(&outside.join("c/sub"));
                    make_junction(&folder.join("way"), outside);
                    write(&folder.join(at), rule);
                };
                f.names(&format!("{at}: {rule}"), make, named).await;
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
            // Git has to see that each folder on the way is one.
            let above = |at: &Path, outside: &Path| {
                for name in ["tool ", "tool...", "aux"] {
                    points(&at.join(name).join("a/b"), outside);
                }
                write(&at.join(".gitignore"), FOLDERS_COUNT);
            };
            let named: [&[u8]; 3] = [b"aux/a/b", b"tool /a/b", b"tool.../a/b"];
            f.names("above others", above, &named).await;
            // It reads no rules in a folder of such a name.
            let ruled_above = |at: &Path, outside: &Path| {
                above(at, outside);
                write(&at.join("tool /.gitignore"), "a/\n");
                write(&at.join(".gitignore"), "/aux/a/\n");
            };
            f.names("rules above", ruled_above, &named[1..]).await;
            // Git opens `n` for `n.`, which no rule leaves out.
            let beside = |at: &Path, outside: &Path| {
                points(&at.join("n"), outside);
                std::fs::create_dir(literal(&at.join("n."))).unwrap();
                write(&at.join(".gitignore"), "/n/\n");
            };
            f.names("a folder beside", beside, &[b"n."]).await;
            let above_beside = |at: &Path, outside: &Path| {
                points(&at.join("n/a/b"), outside);
                std::fs::create_dir(literal(&at.join("n."))).unwrap();
                write(&at.join(".gitignore"), "/n/\n");
            };
            f.names("below a folder beside", above_beside, &[b"n./a/b"])
                .await;
        }

        /// Asked about what lies below such a folder, git ends its run: "beyond a symbolic link".
        #[tokio::test]
        async fn a_folder_beside_a_link_of_its_plain_name_is_gone_into_unasked() {
            let f = fixture().await;
            let linked = f.root.join("linked");
            whole(&linked.join("sub"));
            let probe = f.root.join("probe");
            if !made_symlink(&probe, &linked) {
                return;
            }
            let point = |at: &Path| {
                let to = linked.join("sub/.git");
                write(&at.join(".git"), format!("gitdir: {}\n", to.display()));
            };
            for name in ["tool ", "tool..."] {
                let plain = |at: &Path, _: &Path| {
                    write(&at.join(name).join("sub/deep/a.txt"), "x");
                    assert!(made_symlink(&at.join("tool"), &linked));
                };
                f.names(name, plain, &[]).await;
                for sub in ["sub", "sub/deep"] {
                    let held = |at: &Path, outside: &Path| {
                        plain(at, outside);
                        point(&at.join(name).join(sub));
                    };
                    let named = format!("{name}/{sub}");
                    f.names(&named, held, &[named.as_bytes()]).await;
                }
                // The price: git would leave this one out.
                write(&f.folder.join(".gitignore"), "sub/\n");
                let named = format!("{name}/sub/deep");
                assert_eq!(f.found().await, [named.as_bytes()]);
                assert_eq!(f.listed().await, Vec::<Vec<u8>>::new());
                // Git doesn't mind a junction there.
                let beside_a_junction = |at: &Path, outside: &Path| {
                    point(&at.join(name).join("sub"));
                    make_junction(&at.join("tool"), outside);
                    write(&at.join(".gitignore"), "sub/\n");
                };
                f.names("a junction", beside_a_junction, &[]).await;
            }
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
