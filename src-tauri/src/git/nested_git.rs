//! The `.git` files and folders an agent in a container left inside its session's folder.
//! Git reads the HEAD of each repository nested there, also of one that is new, and opens
//! every place that repository names on the way. On Windows a place on the network signs this
//! computer in to its server, so git doesn't start while one is named. Elsewhere such a path
//! is a local one like any other.
//!
//! What git 2.51.1 opened through a share, for a link in the index and for a new folder alike:
//! the target of a `.git` file, the folder `commondir` names, a config file another one
//! includes, and the folders in `objects/info/alternates`. A link on the way to a place that
//! git reads counts as a place on the network. A folder git ignores is looked at too, since
//! only git knows its rules.
//!
//! A look walks the whole folder and reads every repository nested in it. The calls that read
//! (the page repeats them while an agent works) share what one found; a call that writes looks
//! for itself. One that takes longer than its limit refuses the call. Measured on Windows with
//! warm caches: 0.08 s for 5,000 folders with 50,000 files and no repository, 0.9 s for 5,000
//! repositories side by side, 0.4 s for 1,000 `.git` files inside each other.

use std::collections::{HashMap, HashSet};
use std::fs::DirEntry;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};
use crate::git::worktree::strip_verbatim;
use crate::state::lexically_normal;

/// A look counts for this many times as long as it took, so in a folder of ordinary size looks
/// take at most a twentieth of the time.
const HOLDS: u32 = 20;

/// No look counts for longer, so what the user deleted soon stops counting.
const LONGEST_HOLD: Duration = Duration::from_secs(30);

/// An agent can nest more repositories than anyone can wait for.
const LIMIT: Duration = Duration::from_secs(5);

/// A call that writes, such as the one that saves a turn, comes once, and the first look into a
/// large folder waits for the disk.
const WRITE_LIMIT: Duration = Duration::from_secs(60);

/// Listing folders waits for the disk more than for a processor.
const WALKERS: usize = 8;

/// git reads no `.git` file, and this reads no other file, that is larger.
const MAX_SIZE: u64 = 1 << 20;

/// More object folders than this in a row are taken for a trap.
const MAX_ALTERNATES: usize = 32;

/// git follows a ref that names another one this often.
const MAX_REFS: usize = 5;

/// How a call treats an earlier look at the folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Look {
    Shared,
    Fresh,
}

impl Look {
    fn limit(self) -> Duration {
        match self {
            Look::Shared => LIMIT,
            Look::Fresh => WRITE_LIMIT,
        }
    }
}

/// What a look found.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Found {
    Nothing,
    /// A `.git` that [`may_leave`] this computer, and whether it is known to.
    WayOut {
        dot_git: PathBuf,
        is_known: bool,
    },
    /// It took longer than its limit.
    TooMuch,
}

struct Seen {
    at: Instant,
    took: Duration,
    found: Found,
}

type LastLook = Arc<Mutex<Option<Seen>>>;

static SEEN: Mutex<Option<HashMap<PathBuf, LastLook>>> = Mutex::new(None);

/// Refuses while a repository nested in the session folder `root` names a place on the
/// network, or one that can't be told.
pub(super) async fn refuse_network(root: &str, look: Look) -> AppResult<()> {
    if !cfg!(windows) {
        return Ok(());
    }
    let root = PathBuf::from(root);
    let looking = move || match first_to_network(&root, look, look.limit()) {
        Found::Nothing => Ok(()),
        Found::WayOut { dot_git, is_known } => {
            Err(AppError::Command(way_out(&root, &dot_git, is_known)))
        }
        Found::TooMuch => Err(AppError::Command(too_much(&root, look.limit()))),
    };
    let looked = tokio::task::spawn_blocking(looking).await;
    looked.map_err(|e| AppError::Command(e.to_string()))?
}

/// The repository can hold work that is nowhere else, so nobody is told to delete it.
fn way_out(root: &Path, dot_git: &Path, is_known: bool) -> String {
    let folder = dot_git.parent().unwrap_or(dot_git);
    let folder = folder.strip_prefix(root).unwrap_or(folder).display();
    let what = match is_known {
        true => format!(
            "{folder} in this container session's folder leads to another computer on the \
             network, so Git wasn't started."
        ),
        false => format!(
            "GitDesktop can't tell whether {folder} in this container session's folder leads to \
             another computer on the network, so Git wasn't started."
        ),
    };
    format!("{what} Move that folder out of the session's folder, then try again.")
}

fn too_much(root: &Path, limit: Duration) -> String {
    format!(
        "Git didn't run: this container session's folder holds so many files or repositories \
         that GitDesktop couldn't check in {} seconds whether one leads to another computer on \
         the network. Move the folders you don't need out of it and try again in half a minute. \
         If that doesn't help, copy the files you need out of it, then discard the session: {}",
        limit.as_secs(),
        root.display()
    )
}

fn first_to_network(root: &Path, look: Look, limit: Duration) -> Found {
    let last = {
        let mut all = locked(&SEEN);
        let all = all.get_or_insert_default();
        all.entry(root.to_path_buf()).or_default().clone()
    };
    let anew = || {
        let at = Instant::now();
        let found = look_through(root, limit);
        Seen {
            at,
            took: at.elapsed(),
            found,
        }
    };
    if look == Look::Fresh {
        let seen = anew();
        let found = seen.found.clone();
        // One that is held has a look under way, which leaves its own.
        if let Ok(mut last) = last.try_lock() {
            *last = Some(seen);
        }
        return found;
    }
    // Held while it looks, so that calls at the same time wait for one look.
    let mut last = locked(&last);
    if let Some(seen) = &*last {
        let is_over = match &seen.found {
            Found::WayOut { dot_git, .. } => !may_leave(dot_git, root),
            _ => false,
        };
        if !is_over && seen.at.elapsed() < (seen.took * HOLDS).min(LONGEST_HOLD) {
            return seen.found.clone();
        }
    }
    last.insert(anew()).found.clone()
}

fn look_through(root: &Path, limit: Duration) -> Found {
    let parents = Parents::of(root);
    let found = Mutex::new(None);
    let went_through = walk_gits(root, Instant::now() + limit, &|dot_git| {
        // The walk came here through folders alone.
        parents.are_no_links(dot_git.parent());
        let leaves = leaves(&dot_git, &parents);
        let stays = leaves == Some(false);
        if !stays {
            let is_known = leaves.is_some();
            *locked(&found) = Some(Found::WayOut { dot_git, is_known });
        }
        stays
    });
    match found.into_inner().unwrap_or_else(|e| e.into_inner()) {
        Some(one) => one,
        None if went_through => Found::Nothing,
        None => Found::TooMuch,
    }
}

fn locked<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Gives `each` every `.git` in the folders below `root`, whatever it is, until it answers
/// `false` or the time is `until`; then the answer is `false`. None of them is entered, and no
/// link is followed, as git follows none.
fn walk_gits(root: &Path, until: Instant, each: &(dyn Fn(PathBuf) -> bool + Sync)) -> bool {
    walk(root, Some(until), &|folder, one| {
        if one.file_name().eq_ignore_ascii_case(".git") {
            // Git's own: the caller names its git folder itself.
            return match folder == root || each(one.path()) {
                true => Next::Pass,
                false => Next::Stop,
            };
        }
        match one.file_type().is_ok_and(|kind| kind.is_dir()) {
            true => Next::Enter,
            false => Next::Pass,
        }
    })
}

/// What a [`walk`] does after an entry.
pub(super) enum Next {
    /// Goes into it. Only for a folder: a link would be followed.
    Enter,
    Pass,
    Stop,
}

/// Gives `each` every entry of `root` and of the folders that it lets the walk enter, each with
/// the folder it is in, until it answers [`Next::Stop`] or the time is `until`; then the answer
/// is `false`. Several threads walk, so the order can differ. What can't be listed is passed
/// over: git can't list it either.
pub(super) fn walk(
    root: &Path,
    until: Option<Instant>,
    each: &(dyn Fn(&Path, &DirEntry) -> Next + Sync),
) -> bool {
    struct Work {
        todo: Vec<PathBuf>,
        busy: usize,
        stopped: bool,
    }
    let work = Mutex::new(Work {
        todo: vec![root.to_path_buf()],
        busy: 0,
        stopped: false,
    });
    let changed = Condvar::new();
    let walker = || {
        let mut held = locked(&work);
        loop {
            if held.stopped {
                return;
            }
            let Some(folder) = held.todo.pop() else {
                if held.busy == 0 {
                    changed.notify_all();
                    return;
                }
                held = changed.wait(held).unwrap_or_else(|e| e.into_inner());
                continue;
            };
            held.busy += 1;
            drop(held);
            let mut folders = Vec::new();
            let mut entries = std::fs::read_dir(&folder).into_iter().flatten().flatten();
            let goes_on = entries.all(|one| {
                if until.is_some_and(|until| Instant::now() >= until) {
                    return false;
                }
                match each(&folder, &one) {
                    Next::Enter => folders.push(one.path()),
                    Next::Pass => {}
                    Next::Stop => return false,
                }
                true
            });
            held = locked(&work);
            held.busy -= 1;
            held.todo.append(&mut folders);
            held.stopped |= !goes_on;
            changed.notify_all();
        }
    };
    let walkers = std::thread::available_parallelism().map_or(1, |n| n.get().min(WALKERS));
    std::thread::scope(|scope| {
        for _ in 1..walkers {
            // One that can't start leaves its part to the others.
            let _ = std::thread::Builder::new().spawn_scoped(scope, walker);
        }
        walker();
    });
    !work.into_inner().unwrap_or_else(|e| e.into_inner()).stopped
}

/// Whether the repository at `dot_git`, a `.git` below the folder `root`, may name a place on
/// the network. Nothing there is opened before its path is known to stay on this computer.
/// A link on the way, or a file that can't be read, counts as one that may.
fn may_leave(dot_git: &Path, root: &Path) -> bool {
    leaves(dot_git, &Parents::of(root)).unwrap_or(true)
}

/// [`may_leave`]; `None` = can't be told.
fn leaves(dot_git: &Path, parents: &Parents) -> Option<bool> {
    let above = dot_git.parent()?;
    if parents.is_linked(dot_git) {
        return None;
    }
    let git_folder = match dot_git.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
        Ok(there) if there.is_dir() => dot_git.to_path_buf(),
        Ok(_) => match read_small(dot_git)?.as_deref().map(named_by_pointer) {
            Some(Some(target)) => match place(above, target)? {
                Place::Here(folder) => folder,
                Place::Network => return Some(true),
            },
            _ => return Some(false),
        },
    };
    if parents.is_linked(&git_folder) {
        return None;
    }
    if git_folder.symlink_metadata().is_err_and(|e| is_absence(&e)) {
        return Some(false);
    }
    let mut places = vec![git_folder.clone()];
    if parents.is_linked(&git_folder.join("commondir")) {
        return None;
    }
    if let Some(text) = read_small(&git_folder.join("commondir"))? {
        let target = std::str::from_utf8(&text).ok()?;
        match place(&git_folder, target.trim_end_matches(['\n', '\r']))? {
            Place::Here(folder) => places.push(folder),
            Place::Network => return Some(true),
        }
    }
    for folder in &places {
        for name in ["HEAD", "refs", "packed-refs", "reftable", "objects/info"] {
            if parents.is_linked(&folder.join(name)) {
                return None;
            }
        }
        for name in ["config", "config.worktree"] {
            let config = folder.join(name);
            if parents.is_linked(&config) {
                return None;
            }
            let text = read_small(&config)?.unwrap_or_default();
            // The file it names can include another in turn.
            if text
                .to_ascii_lowercase()
                .windows(8)
                .any(|w| w == b"[include")
            {
                return None;
            }
        }
    }
    let mut text = read_small(&git_folder.join("HEAD"))?;
    for _ in 0..MAX_REFS {
        let Some(name) = text.as_deref().and_then(|text| text.strip_prefix(b"ref:")) else {
            break;
        };
        let name = std::str::from_utf8(name.trim_ascii()).ok()?;
        let mut next = None;
        for folder in &places {
            match place(folder, name)? {
                Place::Here(file) if parents.is_linked(&file) => return None,
                Place::Here(file) => next = next.or(read_small(&file)?),
                Place::Network => return Some(true),
            }
        }
        text = next;
    }
    let mut objects: Vec<PathBuf> = places.iter().map(|one| one.join("objects")).collect();
    let mut at = 0;
    while let Some(folder) = objects.get(at).cloned() {
        let list = folder.join("info/alternates");
        if parents.is_linked(&list) || parents.is_linked(&folder.join("pack")) {
            return None;
        }
        let text = read_small(&list)?.unwrap_or_default();
        for line in std::str::from_utf8(&text).ok()?.lines() {
            match line {
                "" => {}
                line if line.starts_with('#') => {}
                // Quoted as in C.
                line if line.starts_with('"') => return None,
                _ if objects.len() >= MAX_ALTERNATES => return None,
                line => match place(&folder, line)? {
                    Place::Here(next) if !objects.contains(&next) => objects.push(next),
                    Place::Here(_) => {}
                    Place::Network => return Some(true),
                },
            }
        }
        at += 1;
    }
    Some(false)
}

/// The file's bytes; the inner `None` = there is none, or git would refuse it for its size.
fn read_small(path: &Path) -> Option<Option<Vec<u8>>> {
    match path.symlink_metadata() {
        Err(e) if is_absence(&e) => Some(None),
        Err(_) => None,
        Ok(there) if !there.is_file() => Some(None),
        Ok(there) if there.len() > MAX_SIZE => {
            // A config or a list of that size git does read.
            path.ends_with(".git").then_some(None)
        }
        Ok(_) => std::fs::read(path).ok().map(Some),
    }
}

fn is_absence(e: &std::io::Error) -> bool {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    matches!(e.kind(), NotFound | NotADirectory)
}

/// What a `.git` file names, as git reads it: all after the word.
fn named_by_pointer(text: &[u8]) -> Option<&str> {
    let target = text.strip_prefix(b"gitdir: ")?;
    // A name that isn't UTF-8 leads nowhere on Windows, where git takes names as UTF-8.
    let target = std::str::from_utf8(target).unwrap_or("//");
    Some(target.trim_end_matches(['\n', '\r']))
}

enum Place {
    Here(PathBuf),
    Network,
}

/// Where `target` leads from `folder`, by its text alone. `None` = to nothing that can be told.
fn place(folder: &Path, target: &str) -> Option<Place> {
    if target.contains('\0') {
        return None;
    }
    if names_network(target) {
        return Some(Place::Network);
    }
    let whole = lexically_normal(&folder.join(target));
    let whole = strip_verbatim(&whole.to_string_lossy());
    Some(
        match names_network(&whole) && !names_network(&folder.to_string_lossy()) {
            true => Place::Network,
            false => Place::Here(PathBuf::from(whole)),
        },
    )
}

/// Whether Windows reads `path` as a place on the network, or as one of the device paths that
/// can name one: two slashes of either kind, or the prefix of the system's own names.
pub(super) fn names_network(path: &str) -> bool {
    let slashes = path.replace('\\', "/");
    slashes.starts_with("//") || slashes.starts_with("/??/")
}

/// Whether `module`, a submodule's folder, has a `.git` that leads to a folder on this
/// computer. A place on the network isn't opened to find out.
pub(crate) fn has_git_folder(module: &Path) -> bool {
    let dot_git = module.join(".git");
    let named = match std::fs::read_link(&dot_git) {
        Ok(target) => Some(strip_verbatim(&target.to_string_lossy())),
        Err(_) => {
            let text = read_small(&dot_git).flatten().unwrap_or_default();
            named_by_pointer(&text).map(str::to_string)
        }
    };
    if cfg!(windows)
        && named.is_some_and(|named| !matches!(place(module, &named), Some(Place::Here(_))))
    {
        return false;
    }
    crate::git::ops::resolve_git_admin_dir(module).is_some_and(|admin| admin.is_dir())
}

/// The folders on the way to the places that a look reads. Each one is asked once.
struct Parents<'a> {
    root: &'a Path,
    /// Known to be no link.
    seen: Mutex<HashSet<PathBuf>>,
    #[cfg(test)]
    asked: std::sync::atomic::AtomicUsize,
}

impl<'a> Parents<'a> {
    fn of(root: &'a Path) -> Self {
        Self {
            root,
            seen: Mutex::default(),
            #[cfg(test)]
            asked: Default::default(),
        }
    }

    fn are_no_links<'b>(&self, folders: impl IntoIterator<Item = &'b Path>) {
        locked(&self.seen).extend(folders.into_iter().map(Path::to_path_buf));
    }

    /// Whether a link stands at `path` or above it: where that leads is known only by going
    /// there. The agent can have put it anywhere but above `root`. Windows opens one folder by
    /// many spellings (letter case, a dot at the end), so only the parents of `root` as it is
    /// spelled itself pass unasked.
    fn is_linked(&self, path: &Path) -> bool {
        let mut above = Vec::new();
        for one in path.ancestors() {
            if self.root.starts_with(one) || locked(&self.seen).contains(one) {
                break;
            }
            #[cfg(test)]
            self.asked
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if one.symlink_metadata().is_ok_and(|there| there.is_symlink()) {
                return true;
            }
            if one != path {
                above.push(one);
            }
        }
        self.are_no_links(above);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_path_to_the_network_is_one() {
        for path in [
            "//server/share/r",
            "\\\\server\\share\\r",
            "/\\server/share",
            "\\/server/share",
            "//?/UNC/server/share",
            "//./UNC/server/share",
            "\\??\\UNC\\server\\share",
            "/??/UNC/server/share",
        ] {
            assert!(names_network(path), "{path}");
        }
        for path in [
            "C:/r/.git",
            "../.git/modules/x",
            "/workspace/r",
            " //server/x",
            "",
        ] {
            assert!(!names_network(path), "{path}");
        }
    }

    /// What `.git` a nested repository has, and whether git may go near it.
    #[test]
    fn every_way_out_of_a_nested_repository_is_seen() {
        const AWAY: &str = "//server.invalid/share/r";
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let module = root.join("vendor/x");
        let git = module.join(".git");
        let put = |at: &Path, text: &str| {
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        };
        let clear = || {
            let _ = std::fs::remove_dir_all(root.join("vendor"));
            std::fs::create_dir_all(&module).unwrap();
        };
        let whole = || {
            put(&git.join("HEAD"), "ref: refs/heads/main\n");
            put(
                &git.join("config"),
                "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = https://x.invalid/r\n",
            );
            std::fs::create_dir_all(git.join("objects/info")).unwrap();
        };
        type Case<'a> = (&'a str, bool, &'a dyn Fn());
        let cases: [Case; 16] = [
            ("no .git", false, &|| {}),
            ("a repository", false, &whole),
            ("a file that names nothing", false, &|| put(&git, "hello\n")),
            ("a file to a folder here", false, &|| {
                put(&git, "gitdir: ../../inner/.git\n")
            }),
            ("a file to the network", true, &|| {
                put(&git, &format!("gitdir: {AWAY}\n"))
            }),
            ("the same with a space more", false, &|| {
                put(&git, &format!("gitdir:  {AWAY}\n"))
            }),
            ("a commondir here", false, &|| {
                whole();
                put(&git.join("commondir"), "../../y/.git\n");
            }),
            ("a commondir on the network", true, &|| {
                whole();
                put(&git.join("commondir"), AWAY);
            }),
            ("one behind a file to a folder here", true, &|| {
                put(&root.join("vendor/g/commondir"), AWAY);
                put(&git, "gitdir: ../g\n");
            }),
            ("an included config", true, &|| {
                whole();
                let text = format!("[Include]path = \\\n{AWAY}\n");
                put(&git.join("config"), &text);
            }),
            ("one of a condition", true, &|| {
                whole();
                put(&git.join("config.worktree"), "[includeIf \"gitdir:/\"]\n");
            }),
            ("objects here", false, &|| {
                whole();
                put(
                    &git.join("objects/info/alternates"),
                    "# x\n../../y/objects\n",
                );
            }),
            ("objects on the network", true, &|| {
                whole();
                put(&git.join("objects/info/alternates"), &format!("\n{AWAY}\n"));
            }),
            ("the same in a row", true, &|| {
                whole();
                put(&git.join("objects/info/alternates"), "../../o\n");
                put(&root.join("vendor/x/o/info/alternates"), AWAY);
            }),
            ("quoted", true, &|| {
                whole();
                put(
                    &git.join("objects/info/alternates"),
                    &format!("\"{AWAY}\"\n"),
                );
            }),
            ("objects that name each other", false, &|| {
                whole();
                put(&git.join("objects/info/alternates"), "../../o\n");
                put(
                    &root.join("vendor/x/o/info/alternates"),
                    "../.git/objects\n",
                );
            }),
        ];
        for (what, leaves, make) in cases {
            clear();
            make();
            assert_eq!(may_leave(&git, root), leaves, "{what}");
        }

        clear();
        let target = root.join("vendor/other");
        std::fs::create_dir_all(&target).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&git, &target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &git).unwrap();
        assert!(may_leave(&git, root), "a link");
    }

    #[test]
    fn a_look_finds_every_nested_git_and_not_the_folders_own() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        for folder in [".git/x/.git", "a/.git/y/.git", "a/b/c", "d"] {
            std::fs::create_dir_all(root.join(folder)).unwrap();
        }
        std::fs::write(root.join("a/b/c/.git"), "gitdir: x\n").unwrap();
        std::fs::write(root.join("d/.GIT"), "gitdir: x\n").unwrap();
        let expected = ["a/.git", "a/b/c/.git", "d/.GIT"].map(|one| {
            let parts = one.split('/');
            parts.fold(root.to_path_buf(), |at, part| at.join(part))
        });
        let listed = |root: &Path| {
            let found = Mutex::new(Vec::new());
            let later = Instant::now() + Duration::from_secs(600);
            assert!(walk_gits(root, later, &|one| {
                locked(&found).push(one);
                true
            }));
            let mut found = found.into_inner().unwrap();
            found.sort();
            found
        };
        assert_eq!(listed(root), expected);
        assert_eq!(listed(&root.join("gone")), Vec::<PathBuf>::new());
    }

    /// Calls that read share what a look found; one that writes never does.
    #[test]
    fn only_calls_that_read_share_a_look() {
        const LONG: Duration = Duration::from_secs(600);
        let root = tempfile::tempdir().unwrap();
        let root = root.path().to_path_buf();
        let git = root.join("x").join(".git");
        std::fs::create_dir(root.join("x")).unwrap();
        std::fs::write(&git, "gitdir: ../y\n").unwrap();
        let shared = || first_to_network(&root, Look::Shared, LONG);
        assert_eq!(first_to_network(&root, Look::Fresh, LONG), Found::Nothing);
        let last = locked(&SEEN).as_ref().unwrap()[&root].clone();
        locked(&last).as_mut().unwrap().took = LONG;
        let way_out = Found::WayOut {
            dot_git: git.clone(),
            is_known: true,
        };
        std::fs::write(&git, "gitdir: //server.invalid/r\n").unwrap();
        assert_eq!(shared(), Found::Nothing);
        assert_eq!(first_to_network(&root, Look::Fresh, LONG), way_out);
        locked(&last).as_mut().unwrap().took = LONG;
        assert_eq!(shared(), way_out);
        std::fs::remove_file(&git).unwrap();
        assert_eq!(shared(), Found::Nothing, "the user deleted it");

        let too_much = |at| {
            *locked(&last) = Some(Seen {
                at,
                took: LONG,
                found: Found::TooMuch,
            });
        };
        too_much(Instant::now());
        assert_eq!(shared(), Found::TooMuch);
        if let Some(at) = Instant::now().checked_sub(LONGEST_HOLD) {
            too_much(at);
            assert_eq!(shared(), Found::Nothing, "half a minute later");
        }
        locked(&SEEN).as_mut().unwrap().remove(&root);
    }

    /// An included file is as often one beside the settings as one on a share.
    #[test]
    fn what_cant_be_told_is_not_said_to_be_on_the_network() {
        const LONG: Duration = Duration::from_secs(600);
        let root = tempfile::tempdir().unwrap();
        let root = root.path().to_path_buf();
        let git = root.join("vendor").join("tool").join(".git");
        std::fs::create_dir_all(&git).unwrap();
        let said = || match first_to_network(&root, Look::Fresh, LONG) {
            Found::WayOut { dot_git, is_known } => way_out(&root, &dot_git, is_known),
            other => panic!("{other:?}"),
        };
        let tool = Path::new("vendor").join("tool").display().to_string();
        let advice = "Move that folder out of the session's folder, then try again.";
        std::fs::write(git.join("config"), "[include]\n\tpath = local.inc\n").unwrap();
        let unknown = said();
        assert!(
            unknown.starts_with(&format!("GitDesktop can't tell whether {tool} ")),
            "{unknown}"
        );
        std::fs::remove_file(git.join("config")).unwrap();
        std::fs::write(git.join("commondir"), "//server.invalid/share/r\n").unwrap();
        let known = said();
        assert!(
            known.starts_with(&format!("{tool} ")) && known.contains(" leads to another computer"),
            "{known}"
        );
        for text in [unknown, known, too_much(&root, LIMIT)] {
            assert!(!text.to_lowercase().contains("delete"), "{text}");
            assert!(!text.contains(".git"), "{text}");
            assert!(text.contains(advice) || text.contains("Move the"), "{text}");
        }
        locked(&SEEN).as_mut().unwrap().remove(&root);
    }

    #[test]
    fn a_call_that_writes_waits_longer() {
        assert!(Look::Fresh.limit() > Look::Shared.limit());
    }

    #[test]
    fn a_look_ends_at_its_limit() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().to_path_buf();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        let look = |limit| first_to_network(&root, Look::Fresh, limit);
        assert_eq!(look(Duration::ZERO), Found::TooMuch);
        assert_eq!(look(Duration::from_secs(600)), Found::Nothing);
        locked(&SEEN).as_mut().unwrap().remove(&root);
        let text = too_much(&root, LIMIT);
        assert!(text.contains(&*root.to_string_lossy()), "{text}");
        assert!(text.contains("discard the session"), "{text}");
    }

    /// Repositories inside each other share their parents.
    #[test]
    fn each_parent_is_asked_once() {
        const DEEP: usize = 40;
        let root = tempfile::tempdir().unwrap();
        let parents = Parents::of(root.path());
        let mut at = root.path().to_path_buf();
        for _ in 0..DEEP {
            at.push("d");
            std::fs::create_dir_all(at.join(".git/objects/info")).unwrap();
            assert_eq!(leaves(&at.join(".git"), &parents), Some(false));
        }
        let asked = parents.asked.into_inner();
        assert!(asked <= DEEP * 20, "{asked} for {DEEP} repositories");
    }

    /// Windows opens a folder by other names than its own.
    #[cfg(windows)]
    #[test]
    fn a_link_in_another_spelling_is_seen() {
        let outer = tempfile::tempdir().unwrap();
        let outer = dunce::canonicalize(outer.path()).unwrap();
        let (root, away) = (outer.join("ab01"), outer.join("away"));
        for git in [away.join("r"), root.join("here/r")] {
            std::fs::create_dir_all(git.join("objects/info")).unwrap();
            std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        }
        let git = root.join("x").join(".git");
        std::fs::create_dir_all(git.parent().unwrap()).unwrap();
        crate::test_junction::make_junction(&root.join("link"), &away);
        let capitals = root.to_string_lossy().to_uppercase();
        for lead in ["..", "../../AB01", "../../ab01.", &capitals] {
            for (folder, leaves) in [("link", true), ("here", false)] {
                let target = format!("{lead}/{folder}/r");
                std::fs::write(&git, format!("gitdir: {target}\n")).unwrap();
                let opened = git.with_file_name(&target).join("HEAD");
                assert!(opened.exists(), "control: {target}");
                assert_eq!(may_leave(&git, &root), leaves, "{target}");
            }
        }
    }

    /// git reads the file of the ref that HEAD names, and of the one that names in turn.
    #[test]
    fn a_link_on_the_way_to_heads_ref_is_seen() {
        let outer = tempfile::tempdir().unwrap();
        let (root, away) = (outer.path().join("ab01"), outer.path().join("away"));
        let git = root.join("x").join(".git");
        std::fs::create_dir_all(git.join("refs/heads")).unwrap();
        std::fs::create_dir_all(git.join("objects/info")).unwrap();
        std::fs::create_dir_all(&away).unwrap();
        let link = |at: &str| {
            let at = git.join(at);
            #[cfg(windows)]
            crate::test_junction::make_junction(&at, &away);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&away, &at).unwrap();
        };
        let head = |text: &str| std::fs::write(git.join("HEAD"), text).unwrap();
        link("refs/heads/x");
        head("ref: refs/heads/main\n");
        assert!(!may_leave(&git, &root), "HEAD names another one");
        head("ref: refs/heads/x/main\n");
        assert!(may_leave(&git, &root), "its ref");
        head("ref: refs/heads/main\n");
        let main = git.join("refs/heads/main");
        std::fs::write(&main, "ref:refs/heads/x/y\n").unwrap();
        assert!(may_leave(&git, &root), "the ref its ref names");
        std::fs::remove_file(&main).unwrap();
        head("ref: //server.invalid/share/x\n");
        assert!(may_leave(&git, &root), "a ref on the network");
        head("ref: refs/heads/main\n");
        assert!(!may_leave(&git, &root), "control");
        link("objects/pack");
        assert!(may_leave(&git, &root), "its packs");
    }
}
