//! A container session's folder is untrusted input to the computer's own git: the agent
//! writes every file in it, `.git` and hook files included. This module records each
//! session folder's git folder, as its repository lists it, and whether a container has
//! used the folder. It hardens each git call on one a container has used: the git folder
//! comes from the record, never from the folder's own `.git`; hooks, fsmonitor and
//! submodule recursion are off; and git never goes into a repository nested in the
//! folder. A subcommand joins the table in [`rule_of`] only once it is measured against a
//! nested repository; any other is refused while the index records one.
//!
//! Every lookup reads the disk, so a session another window or the MCP server started
//! counts at once. An unreadable record counts as a container's.
//!
//! What stood in the place of a session's `.git` goes to `container-worktrees/replaced`
//! when git's own pointer comes back, except at a Discard; nothing may run git in there.
//! Before any `worktree prune` the pointer comes back in every container session's folder
//! the repository lists, because the prune drops an entry whose `.git` is missing.
//!
//! What this leaves open:
//! - A program the user's own Git settings name by a path inside the folder (a filter, a
//!   diff text converter, a merge driver, a signing program): the agent can edit it.
//! - The user's own filter or converter that reads settings from the folder, such as Git
//!   LFS with `.lfsconfig`.
//! - `gh`, `glab`, editors and terminals started on the folder run a git of their own.
//! - A container an older version started keeps a writable `.git`; git calls from here
//!   still ignore that file.
//! - An unforced `worktree remove` runs a status that opens the folder's `.git` again
//!   after git checked it, so a swap in between would be read.
//! - A command allowed because the index holds no link can bring one in itself (`merge`,
//!   `switch`, `stash pop`) and go into a repository already in that place.
//! - A container's start checks `.git` some time before the engine mounts it, so a test
//!   container still running on the folder could swap it in between where letter case is
//!   ignored; the mount is read-only.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::git::runner::{run_git_spawn, GitOutput, DEFAULT_TIMEOUT};
use crate::git::worktree::{
    canonical_wt_path, gitlink_names, normalize_wt_path, registered_path, strip_verbatim,
};
use crate::store_lock::{lock_store, StoreLock};

const UNLINKED: &str = "Git didn't run: this container session's folder isn't linked to its \
     repository. Reconnect the drive or share the repository is on or, if the repository moved, \
     use Repair links in Worktrees. If neither helps, copy the files you need out of the \
     folder, then discard the session.";
const UNPROTECTED: &str = "Nothing was removed: this container session's folder isn't linked to \
     its repository, so git can't tell which files in it are unsaved. Reconnect the drive or \
     share the repository is on or, if the repository moved, use Repair links in Worktrees. If \
     neither helps, copy the files you need out of the folder, then discard the session.";
const NESTED: &str = "Git didn't run: this container session's folder holds another repository, \
     and this command would use that repository's settings. Remove the inner repository's \
     folder, or run this in the main checkout.";
const SUBMODULE: &str = "Git didn't run: this container session's branch holds a submodule, and \
     this command could use that submodule's settings. Run it in the main checkout.";
/// The main checkout can't stage a file of the session's folder.
const SUBMODULE_ADD: &str = "Git didn't run: this container session's branch holds a submodule, \
     and this command could use that submodule's settings. Stage all changes instead.";
const UNREADABLE_LINKS: &str = "Git didn't run: GitDesktop couldn't check this container \
     session's folder for other repositories inside it.";

/// The longest `.git` pointer file read; git's own are one short line.
const MAX_POINTER: u64 = 64 * 1024;

#[cfg(test)]
pub(crate) fn known_container(worktree: &str, repo: &str) {
    mark_known(&[LoggedSession {
        worktree: worktree.into(),
        repo: repo.into(),
        container: true,
    }]);
}

#[cfg(test)]
thread_local! {
    /// A base of one test's own, for the tests that damage the records' folder.
    static TEST_BASE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
    /// What another process does at a [`Step`], once.
    static MEANWHILE: std::cell::RefCell<Option<Meanwhile>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
type Meanwhile = (Step, Box<dyn FnOnce()>);

/// The moments between two reads or writes that a test can put another process's in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Step {
    RecordRead,
    PointerCleared,
    PointerBack,
}

#[cfg(test)]
fn passed(step: Step) {
    let due = MEANWHILE.with_borrow_mut(|set| set.take_if(|(at, _)| *at == step));
    if let Some((_, act)) = due {
        act();
    }
}

#[cfg(not(test))]
fn passed(_: Step) {}

/// Replaces `dir` with a link that leads nowhere, so everything under it is out of reach
/// but not reported as gone. [`remove_whole`] takes the link away again.
#[cfg(test)]
pub(crate) fn cut_off(dir: &Path) {
    let other = dir.with_extension("loop");
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(&other).unwrap();
    link_folder(dir, &other);
    std::fs::remove_dir(&other).unwrap();
    link_folder(&other, dir);
    let kind = dir.join("x").symlink_metadata().unwrap_err().kind();
    assert_ne!(kind, std::io::ErrorKind::NotFound);
}

#[cfg(test)]
pub(crate) fn restore_reach(dir: &Path) {
    remove_whole(dir).unwrap();
    remove_whole(&dir.with_extension("loop")).unwrap();
}

#[cfg(test)]
fn link_folder(link: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    crate::test_junction::make_junction(link, target);
}

/// The app-data folder the session folders and these records sit in. A test build's is a
/// temp folder whatever the environment says, as the sibling stores' is.
pub(crate) fn base_dir() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(base) = TEST_BASE.with_borrow(Clone::clone) {
        return Some(base);
    }
    if cfg!(test) {
        return Some(crate::oplog::test_fallback_dir("gd-container-git-test"));
    }
    dirs::data_dir().map(|data| data.join(crate::local_prs::APP_IDENTIFIER))
}

fn records_dir(base: &Path) -> PathBuf {
    base.join("container-worktrees")
}

/// What is known about a session's folder. It holds no word of the folder's own `.git`,
/// which the agent can write.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    v: u32,
    worktree: String,
    /// The repository the session was made from, as the app opened it.
    repo: Option<String>,
    git_folder: Option<PathBuf>,
    /// Whether a container has used the folder: the one thing that hardens git on it.
    container: bool,
}

/// This process's records: they count even when a write failed.
static KNOWN: OnceLock<Mutex<HashMap<String, Record>>> = OnceLock::new();

fn known() -> std::sync::MutexGuard<'static, HashMap<String, Record>> {
    KNOWN
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `path` with every link, 8.3 name and letter case resolved, as text without a Windows
/// verbatim prefix. A missing tail (Resume adds the folder back) keeps its own spelling.
fn resolved(path: &Path) -> String {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    for ancestor in absolute.ancestors() {
        if let Ok(found) = dunce::canonicalize(ancestor) {
            let tail = absolute.strip_prefix(ancestor).unwrap_or(Path::new(""));
            let whole = if tail.as_os_str().is_empty() {
                found
            } else {
                found.join(tail)
            };
            return strip_verbatim(&whole.to_string_lossy());
        }
    }
    absolute.to_string_lossy().into_owned()
}

/// The place of a session's folder: `<base>/worktrees/<16 hex>/<hex id>`, the layout
/// `git_worktree_create` makes. The app's hidden checkouts there are named `gd-…`.
struct SessionFolder {
    base: PathBuf,
    key: String,
    root: String,
    /// The path is written inside the folder but a link takes it elsewhere.
    leaves: bool,
}

impl SessionFolder {
    fn of(path: &Path) -> Option<Self> {
        let base = base_dir()?;
        let worktrees = base.join("worktrees");
        let split = |path: &str, worktrees: &str| {
            let place = normalize_wt_path(path);
            let mut parts = place
                .strip_prefix(&normalize_wt_path(worktrees))?
                .strip_prefix('/')?
                .split('/');
            let hex = |s: &&str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit());
            let repo = parts.next().filter(|s| s.len() == 16).filter(hex)?;
            let id = parts.next().filter(hex)?;
            let depth = Path::new(worktrees).components().count() + 2;
            let root: PathBuf = Path::new(path).components().take(depth).collect();
            Some((format!("{repo}-{id}"), root.to_string_lossy().into_owned()))
        };
        if let Some((key, root)) = split(&resolved(path), &resolved(&worktrees)) {
            return Some(Self {
                base,
                key,
                root,
                leaves: false,
            });
        }
        let written = |p: &Path| {
            let absolute = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
            strip_verbatim(&absolute.to_string_lossy())
        };
        let (key, root) = split(&written(path), &written(&worktrees))?;
        Some(Self {
            base,
            key,
            root,
            leaves: true,
        })
    }

    fn record_path(&self) -> PathBuf {
        records_dir(&self.base).join(format!("{}.json", self.key))
    }

    /// What is known about the folder. A record that is there but can't be read counts as
    /// a container's, and so does every one while something else is in the records' place.
    fn record(&self) -> Option<Record> {
        let mine = known().get(&self.key).cloned();
        let read = match std::fs::read(self.record_path()) {
            Ok(bytes) => serde_json::from_slice::<Record>(&bytes).ok(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let records = records_dir(&self.base);
                if is_gone(&records) || records.is_dir() {
                    return mine;
                }
                None
            }
            Err(_) => None,
        };
        let mut record = read.unwrap_or_else(|| Record {
            container: true,
            ..mine.clone().unwrap_or_default()
        });
        record.container |= mine.is_some_and(|mine| mine.container);
        Some(record)
    }

    /// The folder's git folder, from the repository's side: the one on record while it
    /// still names the folder, else the one the repository on record lists for it.
    fn git_folder(&self, record: &Record) -> Option<PathBuf> {
        let on_record = record.git_folder.clone();
        on_record
            .filter(|git_folder| names_worktree(git_folder, &self.root))
            .or_else(|| find_git_folder(Path::new(record.repo.as_deref()?), &self.root))
    }

    /// Held over every read and write that changes the record, because another window or
    /// the MCP server can write it too. A git call reads without it. Blocks for up to half
    /// a second.
    fn lock(&self) -> StoreLock {
        lock_store(&self.record_path())
    }

    /// Keeps `record` in this process first, then on disk. Without the lock nothing is
    /// written, since the write could undo another process's mark.
    fn save(&self, record: Record, lock: &StoreLock) -> AppResult<()> {
        let json = serde_json::to_vec(&record).map_err(|e| AppError::Io(e.into()));
        known().insert(self.key.clone(), record);
        std::fs::create_dir_all(no_hooks_dir(&self.base))?;
        if !lock.acquired() {
            let held = "another GitDesktop process is using the record, or its lock file can't \
                        be written";
            return Err(AppError::Io(std::io::Error::other(held)));
        }
        crate::fsops::atomic_write(&self.record_path(), &json?)
    }

    /// Saves what is known, with `repo` when the caller knows it and the git folder that
    /// is right now. A failed write is ignored: this process keeps the record, and a
    /// container's start writes it or refuses.
    fn update(&self, repo: Option<&str>, container: bool) {
        let lock = self.lock();
        let mut record = self.record().unwrap_or_default();
        passed(Step::RecordRead);
        record.container |= container;
        if let Some(repo) = repo {
            record.repo = Some(repo.to_string());
        }
        record.git_folder = self.git_folder(&record).or(record.git_folder);
        self.settle(record, &lock);
    }

    /// Writes a host session's unreadable record anew from what this process knows: it
    /// would count as a container's for good. Its repository is asked for the git folder
    /// only while the session's folder is on disk.
    fn heal(&self, repo: &str) {
        if !self.is_unreadable() {
            return;
        }
        let lock = self.lock();
        // Another process may have been first.
        if self.is_unreadable() {
            let mut record = known().get(&self.key).cloned().unwrap_or_default();
            record.repo = Some(repo.to_string());
            if Path::new(&self.root).is_dir() {
                record.git_folder = self.git_folder(&record).or(record.git_folder);
            }
            self.settle(record, &lock);
        }
    }

    /// Writes `record` if it says anything new. A container's mark on disk or in this
    /// process stays, whatever `record` was read from.
    fn settle(&self, mut record: Record, lock: &StoreLock) {
        record.v = 1;
        record.worktree = self.root.clone();
        let on_disk = std::fs::read(self.record_path()).ok();
        let on_disk = on_disk.and_then(|bytes| serde_json::from_slice::<Record>(&bytes).ok());
        record.container |= on_disk.as_ref().is_some_and(|there| there.container)
            || known().get(&self.key).is_some_and(|mine| mine.container);
        if on_disk.as_ref() != Some(&record) {
            let _ = self.save(record, lock);
        }
    }

    /// Whether a record is there that says nothing.
    fn is_unreadable(&self) -> bool {
        match std::fs::read(self.record_path()) {
            Ok(bytes) => serde_json::from_slice::<Record>(&bytes).is_err(),
            Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        }
    }

    /// Puts git's own pointer back where the folder's `.git` is anything else: git refuses
    /// even a forced removal of a folder without it. No link there is followed.
    fn put_pointer_back(&self, git_folder: &Path, replaced: Replaced) -> std::io::Result<()> {
        let root = Path::new(&self.root);
        if has_own_pointer(root, git_folder) {
            return Ok(());
        }
        let pointer = root.join(".git");
        let mut aside = None;
        match pointer.symlink_metadata() {
            // Another pointer holds nothing to keep.
            Ok(_) if replaced == Replaced::SetAside && !is_a_pointer(&pointer) => {
                aside = Some(self.set_aside(&pointer)?);
            }
            Ok(_) => remove_whole(&pointer)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        passed(Step::PointerCleared);
        let text = format!("gitdir: {}\n", git_text(&git_folder.to_string_lossy()));
        let written = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&pointer)
            .and_then(|mut file| std::io::Write::write_all(&mut file, text.as_bytes()));
        if let (Err(_), Some(aside)) = (&written, aside) {
            let _ = std::fs::rename(aside, &pointer);
        }
        written
    }

    /// Moves `found` out of the session's folder in one step, under the first free name.
    fn set_aside(&self, found: &Path) -> std::io::Result<PathBuf> {
        let folder = replaced_dir(&self.base);
        std::fs::create_dir_all(&folder)?;
        let names = std::iter::once(self.key.clone())
            .chain((2..=u32::MAX).map(|n| format!("{}-{n}", self.key)));
        for name in names {
            let aside = folder.join(name);
            match aside.symlink_metadata() {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::rename(found, &aside)?;
                    return Ok(aside);
                }
                Err(e) => return Err(e),
            }
        }
        Err(std::io::ErrorKind::AlreadyExists.into())
    }

    /// Everything [`Self::set_aside`] kept for this session.
    fn replaced(&self) -> Vec<PathBuf> {
        let entries = std::fs::read_dir(replaced_dir(&self.base));
        let entries = entries.into_iter().flatten().flatten();
        entries
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.strip_prefix(&self.key).is_some_and(|rest| {
                    rest.is_empty()
                        || rest
                            .strip_prefix('-')
                            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                })
            })
            .map(|entry| entry.path())
            .collect()
    }
}

/// What becomes of whatever stands in the place of a session's `.git`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Replaced {
    /// Discard throws the whole folder away.
    Delete,
    /// It can hold an agent's own commits, so it moves to [`replaced_dir`].
    SetAside,
}

fn replaced_dir(base: &Path) -> PathBuf {
    records_dir(base).join("replaced")
}

/// Whether nothing is at `path`. One that can't be reached isn't gone.
pub(crate) fn is_gone(path: &Path) -> bool {
    let kind = path.symlink_metadata().map_err(|e| e.kind());
    kind.is_err_and(|kind| kind == std::io::ErrorKind::NotFound)
}

/// Whether a small regular file at `path` names a git folder, any git folder.
fn is_a_pointer(path: &Path) -> bool {
    read_pointer(path).is_some_and(|text| crate::git::ops::parse_gitdir_pointer(&text).is_some())
}

/// Removes a file, a link as a link, or a folder without following a link in it.
fn remove_whole(path: &Path) -> std::io::Result<()> {
    if path.symlink_metadata()?.is_dir() {
        return std::fs::remove_dir_all(path);
    }
    // Windows removes a junction or a link to a folder only as a folder.
    std::fs::remove_file(path).or_else(|e| {
        if cfg!(windows) {
            std::fs::remove_dir(path).map_err(|_| e)
        } else {
            Err(e)
        }
    })
}

/// The entries of `repo`'s `worktrees` folder, read from disk. A `repo` that is a
/// container session's folder answers from its record, never its `.git`.
fn worktree_entries(repo: &Path) -> Option<impl Iterator<Item = PathBuf>> {
    let common = match container_folder(repo) {
        Some((folder, record)) => {
            let own = record.git_folder?;
            names_worktree(&own, &folder.root).then_some(())?;
            own.parent()?.parent()?.to_path_buf()
        }
        None => repo
            .ancestors()
            .find_map(crate::git::history::common_dir_from_disk)?,
    };
    let entries = std::fs::read_dir(common.join("worktrees")).ok()?;
    Some(entries.flatten().map(|entry| entry.path()))
}

/// The git folder of the worktree at `worktree`: the entry of `repo` whose own record
/// names it. `worktree` is only compared. An entry inside the app-data folder is refused,
/// since an agent can write there.
fn find_git_folder(repo: &Path, worktree: &str) -> Option<PathBuf> {
    let entry = worktree_entries(repo)?.find(|entry| names_worktree(entry, worktree))?;
    let found = resolved(&entry);
    let base = normalize_wt_path(&resolved(&base_dir()?));
    let inside = normalize_wt_path(&found)
        .strip_prefix(&base)
        .is_some_and(|rest| rest.starts_with('/'));
    (!inside).then(|| PathBuf::from(git_text(&found)))
}

/// Puts git's own pointer back in each container session's folder that `repo` lists. A
/// prune drops the entry of one without `.git`, and the app then deletes the session. After
/// a failed repair git decides: it drops an entry with nothing at `.git` and keeps any other.
fn keep_entries_of_sessions(repo: &Path) {
    for entry in worktree_entries(repo).into_iter().flatten() {
        let named = registered_path(&entry);
        let Some((folder, record)) = named.and_then(|named| container_folder(Path::new(&named)))
        else {
            continue;
        };
        let root = Path::new(&folder.root);
        if folder.leaves || !names_worktree(&entry, &folder.root) || !root.is_dir() {
            continue;
        }
        // The record comes first, because a copy of a repository lists the same folders.
        // `repo` itself answers for one that moved.
        let git_folder = folder.git_folder(&record);
        let git_folder = git_folder.or_else(|| find_git_folder(repo, &folder.root));
        if let Some(git_folder) = git_folder {
            let _ = folder.put_pointer_back(&git_folder, Replaced::SetAside);
        }
    }
}

/// The container session's folder `path` is in, if any, with its record.
fn container_folder(path: &Path) -> Option<(SessionFolder, Record)> {
    let folder = SessionFolder::of(path)?;
    let record = folder.record().filter(|record| record.container)?;
    Some((folder, record))
}

/// Whether `path` is in a session's folder that a container has used.
pub(crate) fn is_container(path: impl AsRef<Path>) -> bool {
    container_folder(path.as_ref()).is_some()
}

/// Records the session folder that git just made at `worktree_path` for `repo`. Blocks for
/// the record's lock, as every function here that writes one does.
pub(crate) fn session_made(worktree_path: &str, repo: &str) {
    if let Some(folder) = SessionFolder::of(Path::new(worktree_path)) {
        folder.update(Some(repo), false);
    }
}

/// How [`mark`] left a session folder a container is about to use.
pub(crate) enum Start {
    Ready,
    /// No git folder is known for it; nothing was recorded.
    Unlinked,
    /// Its `.git` isn't git's own file and couldn't be put back; nothing was recorded.
    NotRestored(std::io::Error),
    /// The mark holds in this process, but its write failed.
    NotRecorded(std::io::Error),
}

/// Records that a container is about to use the session folder at `worktree_path`, once
/// its `.git` is git's own file again. Errs for a path outside the session layout.
pub(crate) fn mark(worktree_path: &str) -> AppResult<Start> {
    let folder = SessionFolder::of(Path::new(worktree_path)).filter(|f| !f.leaves);
    let folder = folder.ok_or_else(|| {
        AppError::InvalidArgument(format!("not a session's folder: {worktree_path}"))
    })?;
    let lock = folder.lock();
    let mut record = folder.record().unwrap_or_default();
    let root = Path::new(&folder.root);
    let known = folder.git_folder(&record).filter(|_| root.is_dir());
    let Some(git_folder) = known else {
        return Ok(Start::Unlinked);
    };
    if let Err(e) = folder.put_pointer_back(&git_folder, Replaced::SetAside) {
        return Ok(Start::NotRestored(e));
    }
    passed(Step::PointerBack);
    // The mount follows a link, so what is there now is read again.
    if !has_own_pointer(root, &git_folder) {
        let changed = "it changed again right after it was put back";
        return Ok(Start::NotRestored(std::io::Error::other(changed)));
    }
    record.v = 1;
    record.worktree = folder.root.clone();
    record.git_folder = Some(git_folder);
    record.container = true;
    match folder.save(record, &lock) {
        Ok(()) => Ok(Start::Ready),
        Err(AppError::Io(e)) => Ok(Start::NotRecorded(e)),
        Err(e) => Err(e),
    }
}

/// A session as the app's own log of it tells.
pub(crate) struct LoggedSession {
    pub(crate) worktree: String,
    pub(crate) repo: String,
    pub(crate) container: bool,
}

/// Records the container sessions an older version may have started, and writes a record
/// that can't be read anew, a host session's too: it would count as a container's for
/// good. All container sessions count before any git folder is looked for, because one's
/// repository can be another's folder. One whose folder isn't there costs no look at its
/// repository, which may be on a share that doesn't answer: Resume looks again.
pub(crate) fn mark_known(sessions: &[LoggedSession]) {
    let folder = |s: &LoggedSession| SessionFolder::of(Path::new(&s.worktree));
    for folder in sessions.iter().filter(|s| s.container).filter_map(folder) {
        let mut record = folder.record().unwrap_or_default();
        record.container = true;
        known().insert(folder.key.clone(), record);
    }
    for session in sessions {
        let Some(folder) = folder(session) else {
            continue;
        };
        if !session.container {
            folder.heal(&session.repo);
        } else if Path::new(&folder.root).is_dir() {
            folder.update(Some(&session.repo), true);
        }
    }
}

/// Points the records of `repo`'s session folders at it, once git has repaired its links
/// after the repository moved.
pub(crate) fn repository_moved(repo: &str) {
    let common = Path::new(repo)
        .ancestors()
        .find_map(crate::git::history::common_dir_from_disk);
    let entries = common.and_then(|common| std::fs::read_dir(common.join("worktrees")).ok());
    for entry in entries.into_iter().flatten().flatten() {
        let folder = registered_path(&entry.path()).and_then(|p| SessionFolder::of(Path::new(&p)));
        if let Some(folder) = folder.filter(|folder| folder.record().is_some()) {
            folder.update(Some(repo), false);
        }
    }
}

/// Drops the record of a session folder that is gone for good, with what was set aside
/// for it, lock or not: nothing is left there to protect. Session ids are unique, so one
/// that stays behind never matches another folder.
pub(crate) fn unmark(worktree_path: &str) {
    if let Some(folder) = SessionFolder::of(Path::new(worktree_path)) {
        let _lock = folder.lock();
        known().remove(&folder.key);
        let _ = std::fs::remove_file(folder.record_path());
        for replaced in folder.replaced() {
            let _ = remove_whole(&replaced);
        }
    }
}

/// Puts git's own pointer back in a container session's folder before a removal. Without
/// it git refuses the removal, or, with `.git` gone, stops counting the folder as a
/// worktree whose unsaved files it would protect; so with no git folder known, only
/// Discard goes on. Does nothing for any other folder. Errs with the io error of a failed
/// repair, or of a folder that can't be reached: git would drop its entry as if it were gone.
pub(crate) fn restore_pointer(worktree_path: &str, replaced: Replaced) -> AppResult<()> {
    let Some((folder, record)) = container_folder(Path::new(worktree_path)) else {
        return Ok(());
    };
    let is_root = canonical_wt_path(worktree_path) == canonical_wt_path(&folder.root);
    let is_there = match std::fs::metadata(&folder.root) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
        meta => meta.is_ok_and(|meta| meta.is_dir()),
    };
    if folder.leaves || !is_root || !is_there {
        return Ok(());
    }
    match folder.git_folder(&record) {
        Some(git_folder) => Ok(folder.put_pointer_back(&git_folder, replaced)?),
        None if replaced == Replaced::Delete => Ok(()),
        None => Err(AppError::Command(UNPROTECTED.into())),
    }
}

/// The hooks folder a hardened call names, one for every session. A missing one works.
fn no_hooks_dir(base: &Path) -> PathBuf {
    records_dir(base).join("no-hooks")
}

/// Refuses while the shared hooks folder holds anything, which git would run.
fn hooks_folder_is_empty(folder: &str) -> AppResult<()> {
    match std::fs::read_dir(folder).map(|mut entries| entries.next().is_some()) {
        Ok(true) => Err(AppError::Command(format!(
            "Git didn't run: GitDesktop keeps this folder empty so that no hook runs on a \
             container session's work, and it isn't empty. Delete what is in it, then try \
             again: {folder}"
        ))),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// Whether `git_folder` is an admin folder whose own record names `worktree`.
fn names_worktree(git_folder: &Path, worktree: &str) -> bool {
    registered_path(git_folder)
        .is_some_and(|named| canonical_wt_path(&named) == canonical_wt_path(worktree))
}

/// Whether `root`'s `.git` is what git itself writes for `git_folder`: a small regular
/// file naming it. The name in the file is compared as text and never opened, because
/// resolving a network path signs this computer in to its server.
fn has_own_pointer(root: &Path, git_folder: &Path) -> bool {
    let Some(text) = read_pointer(&root.join(".git")) else {
        return false;
    };
    // As git reads it: the file begins with the word, and all the rest is the path.
    let Some(target) = text.strip_prefix("gitdir: ") else {
        return false;
    };
    let target = target.trim_end_matches(['\n', '\r']);
    // `join` keeps an absolute target; `worktree.useRelativePaths` writes a relative one.
    let named = crate::state::lexically_normal(&root.join(target));
    let named = normalize_wt_path(&named.to_string_lossy());
    named == normalize_wt_path(&git_folder.to_string_lossy())
        || named == normalize_wt_path(&resolved(git_folder))
}

/// A `.git` pointer file's text, or `None` for anything but a small regular file. Unix
/// opens with `O_NONBLOCK`, because a FIFO's open otherwise waits for a writer, and never
/// through a link.
fn read_pointer(path: &Path) -> Option<String> {
    use std::io::Read;
    let small_file = |meta: &std::fs::Metadata| meta.is_file() && meta.len() <= MAX_POINTER;
    if !small_file(&path.symlink_metadata().ok()?) {
        return None;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flags: libc::c_int = libc::O_NONBLOCK | libc::O_NOFOLLOW;
        options.custom_flags(flags);
    }
    let file = options.open(path).ok()?;
    if !small_file(&file.metadata().ok()?) {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_POINTER).read_to_string(&mut text).ok()?;
    Some(text)
}

/// Where the subcommand stands in `args`, past git's global options and the separate
/// values the valued ones take.
fn subcommand_index(args: &[&str]) -> Option<usize> {
    const VALUED: [&str; 7] = [
        "-c",
        "-C",
        "--git-dir",
        "--work-tree",
        "--namespace",
        "--config-env",
        "--super-prefix",
    ];
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        if VALUED.contains(arg) {
            at += 2;
        } else if arg.starts_with('-') {
            at += 1;
        } else {
            return Some(at);
        }
    }
    None
}

/// Whether one of the global options in `lead` aims git at a path inside a container
/// session's folder, read against `cwd`.
fn aims_into_a_container(lead: &[&str], cwd: &Path) -> bool {
    let mut cwd = cwd.to_path_buf();
    let mut rest = lead.iter();
    while let Some(arg) = rest.next() {
        let value = match *arg {
            "-C" | "--git-dir" | "--work-tree" => rest.next().copied(),
            "-c" | "--namespace" | "--config-env" | "--super-prefix" => {
                rest.next();
                None
            }
            _ => arg
                .strip_prefix("--git-dir=")
                .or_else(|| arg.strip_prefix("--work-tree=")),
        };
        let Some(value) = value else { continue };
        let named = cwd.join(value);
        if container_folder(&named).is_some() {
            return true;
        }
        if *arg == "-C" {
            cwd = named;
        }
    }
    false
}

/// What a hardened call does with its subcommand. Measured on git 2.51.1, the write and
/// add forms on 2.39.5 and 2.43.0 too, over a worktree whose index records a repository
/// with programs in its settings, also while the user's settings ask for submodule
/// recursion (2.51.1 alone).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rule {
    /// Goes into nested repositories unless told `--ignore-submodules=dirty`.
    Compare,
    /// Never goes in and runs no hook.
    Read,
    /// Never goes in.
    Write,
    /// `add -A`, which goes in unless the links are excluded.
    AddAll,
    /// `commit` from `-m` alone, which goes in only to print why nothing was committed.
    Commit { allow_empty: bool },
    /// Refused while the index holds a link.
    Unmeasured,
}

fn rule_of(sub: &str, rest: &[&str]) -> Rule {
    match sub {
        "status" | "diff" | "diff-index" | "diff-files" => Rule::Compare,
        "rev-parse" | "log" | "show" | "ls-files" | "ls-tree" | "cat-file" | "for-each-ref"
        | "show-ref" | "config" | "merge-base" | "rev-list" | "check-attr" | "check-ignore"
        | "blame" | "diff-tree" | "hash-object" => Rule::Read,
        "symbolic-ref" | "update-ref" | "update-index" | "read-tree" | "write-tree"
        | "commit-tree" => Rule::Write,
        "reset" if rest.first() == Some(&"--soft") => Rule::Write,
        "add" if rest == ["-A"] => Rule::AddAll,
        "commit" => {
            let mut words = rest.iter();
            let mut allow_empty = false;
            while let Some(word) = words.next() {
                match *word {
                    "-m" if words.next().is_some() => {}
                    "--allow-empty" => allow_empty = true,
                    _ => return Rule::Unmeasured,
                }
            }
            Rule::Commit { allow_empty }
        }
        _ => Rule::Unmeasured,
    }
}

/// A git call on a container session's folder, or a `worktree` command naming one.
pub(super) struct ContainerCall<'a> {
    repo_path: Option<&'a str>,
    args: &'a [&'a str],
    /// Where the subcommand stands in `args`.
    at: usize,
    envs: Vec<(&'a str, String)>,
    /// The session folder, where the index's names are relative to; `None` when the call
    /// runs elsewhere and only names one.
    root: Option<String>,
    rule: Rule,
    no_hooks: String,
}

/// The hardened form of a call, or `None` for one that no container session's folder is
/// part of, which runs exactly as given. Errs, before any git runs, when the folder isn't
/// linked to its repository or the call aims git at a repository in it.
pub(super) fn container_call<'a>(
    repo_path: Option<&'a str>,
    args: &'a [&'a str],
    envs: &'a [(&'a str, &'a str)],
) -> AppResult<Option<ContainerCall<'a>>> {
    let Some(at) = subcommand_index(args) else {
        return Ok(None);
    };
    let cwd = Path::new(repo_path.unwrap_or("."));
    let (sub, rest) = (args[at], &args[at + 1..]);
    if aims_into_a_container(&args[..at], cwd) {
        return Err(AppError::Command(NESTED.into()));
    }
    let mut words = rest.iter().filter(|word| !word.starts_with('-'));
    if sub == "worktree" && words.next() == Some(&"prune") {
        keep_entries_of_sessions(cwd);
    }
    let call = |base: &Path| ContainerCall {
        repo_path,
        args,
        at,
        envs: envs.iter().map(|(k, v)| (*k, v.to_string())).collect(),
        root: None,
        rule: rule_of(sub, rest),
        no_hooks: git_text(&no_hooks_dir(base).to_string_lossy()),
    };
    let named = (sub == "worktree")
        .then(|| {
            let words = rest.iter().filter(|word| !word.starts_with('-'));
            words
                .map(|word| cwd.join(word))
                .find_map(|p| container_folder(&p))
        })
        .flatten();
    // A folder that is gone fails the spawn, as it does for any repository.
    let own = repo_path
        .filter(|_| cwd.is_dir())
        .and_then(|_| container_folder(cwd));
    let Some((folder, record)) = own else {
        return Ok(named.map(|(folder, _)| ContainerCall {
            rule: Rule::Write,
            ..call(&folder.base)
        }));
    };
    let mut call = call(&folder.base);
    if named.is_some() {
        call.rule = Rule::Write;
    }
    let is_root = canonical_wt_path(&cwd.to_string_lossy()) == canonical_wt_path(&folder.root);
    let nested = folder.leaves || (!is_root && cwd.join(".git").symlink_metadata().is_ok());
    if nested && sub == "rev-parse" {
        // The nested repository's own answer, which runs nothing.
        return Ok(Some(call));
    }
    if folder.leaves {
        return Err(AppError::Command(NESTED.into()));
    }
    let git_folder = folder
        .git_folder(&record)
        .ok_or_else(|| AppError::Command(UNLINKED.into()))?;
    // After the caller's pairs, whose GIT_DIR may read the folder's pointer: the last wins.
    let git_folder = git_text(&git_folder.to_string_lossy());
    call.envs.push(("GIT_DIR", git_folder));
    call.envs.push(("GIT_WORK_TREE", git_text(&folder.root)));
    call.root = Some(folder.root);
    Ok(Some(call))
}

/// A path as git prints it: forward slashes on Windows.
fn git_text(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_string()
    }
}

impl ContainerCall<'_> {
    pub(super) async fn run(self, input: Option<&[u8]>, timeout: Duration) -> AppResult<GitOutput> {
        let tail = &self.args[self.at..];
        match self.rule {
            Rule::Compare => {
                let tail = ignoring_nested_changes(tail);
                self.spawn(self.repo_path, &[], &tail, input, timeout).await
            }
            Rule::Read => self.spawn(self.repo_path, &[], tail, input, timeout).await,
            Rule::Write => self.write(tail, input, timeout).await,
            Rule::AddAll => self.add_all(input, timeout).await,
            Rule::Commit { allow_empty } => {
                if !allow_empty && !self.links().await?.is_empty() {
                    let staged = ["diff", "--no-ext-diff", "--cached", "--quiet"];
                    let staged = ignoring_nested_changes(&staged);
                    // From the root: `diff.relative` would narrow it to a subfolder.
                    let staged = self
                        .spawn(self.root.as_deref(), &[], &staged, None, DEFAULT_TIMEOUT)
                        .await?;
                    match staged.code {
                        0 => {
                            return Ok(GitOutput {
                                stdout: b"nothing to commit\n".to_vec(),
                                stderr: String::new(),
                                code: 1,
                            })
                        }
                        1 => {}
                        _ => return Ok(staged),
                    }
                }
                self.write(tail, input, timeout).await
            }
            Rule::Unmeasured => {
                if !self.links().await?.is_empty() {
                    let adds = tail.first() == Some(&"add");
                    let refusal = if adds { SUBMODULE_ADD } else { SUBMODULE };
                    return Err(AppError::Command(refusal.into()));
                }
                self.write(tail, input, timeout).await
            }
        }
    }

    /// `add -A` with the index's links excluded, then the links' own commits recorded by
    /// `update-index`, which reads a nested repository's HEAD without going in. Leaving
    /// them out for good would list a moved link as changed forever. git refuses to exclude
    /// a path behind a symlink, so a link there leaves the index first, as in any add. A
    /// link that a sparse checkout leaves out stays in the index.
    async fn add_all(&self, input: Option<&[u8]>, timeout: Duration) -> AppResult<GitOutput> {
        let links = self.links().await?;
        if links.is_empty() {
            return self.write(&self.args[self.at..], input, timeout).await;
        }
        let named_hooks = self.named_hooks_off().await?;
        let (gone, links): (Vec<String>, Vec<String>) = links
            .into_iter()
            .partition(|link| self.is_behind_a_symlink(link));
        if !gone.is_empty() {
            let removed = self
                .update_index("--force-remove", &gone, &named_hooks)
                .await?;
            if removed.code != 0 {
                return Ok(removed);
            }
        }
        let excluded: Vec<String> = links
            .iter()
            .map(|link| format!(":(top,exclude,literal){link}"))
            .collect();
        let mut add = vec!["add", "-A", "--", ":(top)"];
        add.extend(excluded.iter().map(String::as_str));
        // With this off, a file that can't be added exits 128, never 1.
        let mut pairs = named_hooks.clone();
        pairs.push("add.ignoreErrors=false".into());
        let mut added = self
            .spawn(self.repo_path, &pairs, &add, input, timeout)
            .await?;
        if named_only_ignored_paths(&added) {
            added.code = 0;
        }
        if added.code != 0 || links.is_empty() {
            return Ok(added);
        }
        let recorded = self.update_index("--remove", &links, &named_hooks).await?;
        Ok(if recorded.code == 0 { added } else { recorded })
    }

    async fn update_index(
        &self,
        remove: &str,
        links: &[String],
        named_hooks: &[String],
    ) -> AppResult<GitOutput> {
        let names: String = links.iter().map(|link| format!("{link}\0")).collect();
        let update = [
            "update-index",
            "--add",
            "--ignore-skip-worktree-entries",
            remove,
            "-z",
            "--stdin",
        ];
        let (root, names) = (self.root.as_deref(), Some(names.as_bytes()));
        self.spawn(root, named_hooks, &update, names, DEFAULT_TIMEOUT)
            .await
    }

    fn is_behind_a_symlink(&self, link: &str) -> bool {
        let Some(root) = self.root.as_deref().map(Path::new) else {
            return false;
        };
        let mut parents = Path::new(link).ancestors().skip(1);
        parents.any(|parent| {
            !parent.as_os_str().is_empty()
                && root
                    .join(parent)
                    .symlink_metadata()
                    .is_ok_and(|meta| meta.is_symlink())
        })
    }

    async fn write(
        &self,
        tail: &[&str],
        input: Option<&[u8]>,
        timeout: Duration,
    ) -> AppResult<GitOutput> {
        let named_hooks = self.named_hooks_off().await?;
        self.spawn(self.repo_path, &named_hooks, tail, input, timeout)
            .await
    }

    /// The nested repositories the index records, read from the session folder's root,
    /// where `ls-files` lists every one. A failed read is never "none".
    async fn links(&self) -> AppResult<Vec<String>> {
        let list = ["ls-files", "--stage", "-z"];
        let listed = self
            .spawn(self.root.as_deref(), &[], &list, None, DEFAULT_TIMEOUT)
            .await?
            .exit_verdict()?;
        gitlink_names(&listed.stdout)
            .and_then(|names| {
                names
                    .into_iter()
                    .map(|name| std::str::from_utf8(name).ok().map(str::to_string))
                    .collect()
            })
            .ok_or_else(|| AppError::Command(UNREADABLE_LINKS.into()))
    }

    /// The pairs that turn off each hook the user's settings define by name (git 2.54 and
    /// later), which `core.hooksPath` doesn't reach.
    async fn named_hooks_off(&self) -> AppResult<Vec<String>> {
        let list = [
            "config",
            "--null",
            "--name-only",
            "--get-regexp",
            r"^hook\..*\.(command|event)$",
        ];
        let listed = self
            .spawn(self.repo_path, &[], &list, None, DEFAULT_TIMEOUT)
            .await?;
        if listed.code == 1 && listed.stdout.is_empty() {
            return Ok(Vec::new());
        }
        named_hook_pairs(&listed.exit_verdict()?.stdout)
    }

    /// Runs `tail` with the hardening pairs directly before it, after the caller's own,
    /// because git takes the last value of a setting. `rev-parse` and `config`, which run
    /// no hook, go without the hooks pair: they are asked where the user's hooks are, and
    /// whoever asks may write there.
    async fn spawn(
        &self,
        cwd: Option<&str>,
        named_hooks: &[String],
        tail: &[&str],
        input: Option<&[u8]>,
        timeout: Duration,
    ) -> AppResult<GitOutput> {
        let hooks_path = format!("core.hooksPath={}", self.no_hooks);
        let runs_hooks = !matches!(tail.first(), Some(&"rev-parse" | &"config"));
        if runs_hooks {
            hooks_folder_is_empty(&self.no_hooks)?;
        }
        let pairs = [
            "core.fsmonitor=false",
            "diff.submodule=short",
            "status.submoduleSummary=false",
            "submodule.recurse=false",
            "fetch.recurseSubmodules=false",
        ];
        let mut args = self.args[..self.at].to_vec();
        for pair in runs_hooks
            .then_some(hooks_path.as_str())
            .into_iter()
            .chain(pairs)
            .chain(named_hooks.iter().map(String::as_str))
        {
            args.extend(["-c", pair]);
        }
        args.extend(tail);
        let envs: Vec<(&str, &str)> = self.envs.iter().map(|(k, v)| (*k, v.as_str())).collect();
        run_git_spawn(cwd, &args, input, &envs, timeout).await
    }
}

/// `tail`, a [`Rule::Compare`] subcommand and its words, told to leave changes inside
/// nested repositories alone. The flag outranks an `ignore` the agent's `.gitmodules`
/// sets, which no setting does; a caller's own flag before `--` is dropped.
fn ignoring_nested_changes<'a>(tail: &[&'a str]) -> Vec<&'a str> {
    let options = tail.iter().position(|w| *w == "--").unwrap_or(tail.len());
    let (options, paths) = tail.split_at(options);
    let mut out = vec![options[0], "--ignore-submodules=dirty"];
    out.extend(
        options[1..]
            .iter()
            .filter(|w| **w != "--ignore-submodules" && !w.starts_with("--ignore-submodules=")),
    );
    out.extend(paths);
    out
}

/// Whether an `add` that added everything exits 1 only because a folder above an excluded
/// link is ignored: git reports each ignored path that a pathspec names, excluded ones
/// included (2.39.5 and 2.51.1). Its other exit 1, for a new file outside a sparse
/// checkout, leaves that file out and stays a failure, as in a plain `add -A`.
fn named_only_ignored_paths(added: &GitOutput) -> bool {
    added.code == 1
        && added
            .stderr
            .contains("paths are ignored by one of your .gitignore files:")
        && !added.stderr.contains("sparse-checkout")
}

/// One `hook.<name>.enabled=false` per hook in `config --null --name-only` output. A name
/// holding `=` can't be passed with `-c`, which ends the setting's name at the first one.
fn named_hook_pairs(listed: &[u8]) -> AppResult<Vec<String>> {
    let mut pairs: Vec<String> = Vec::new();
    for setting in listed.split(|&b| b == 0).filter(|s| !s.is_empty()) {
        let name = std::str::from_utf8(setting)
            .ok()
            .and_then(|s| s.strip_prefix("hook."))
            .and_then(|s| s.rsplit_once('.'))
            .map(|(name, _)| name)
            .filter(|name| !name.contains('='))
            .ok_or_else(|| {
                AppError::Command(format!(
                    "Git didn't run: the hook your Git setting \"{}\" defines can't be turned off \
                     for this container session's folder. Rename that setting so its name has no equals sign.",
                    String::from_utf8_lossy(setting)
                ))
            })?;
        let pair = format!("hook.{name}.enabled=false");
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    Ok(pairs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_sandbox::prepare_workspace;
    use crate::git::runner::{run_git_raw, run_git_raw_env, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};
    use crate::git::worktree::{
        create_session_worktree, git_worktree_list, remove_worktree, repair_worktrees,
        resume_session_worktree, worktree_commit_all, worktree_remove_refusal, BranchCleanup,
        WorktreeRemoveOutcome,
    };
    use crate::state::AppState;
    use crate::test_exec::write_executable;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    const HOOKS: [&str; 6] = [
        "pre-commit",
        "commit-msg",
        "post-commit",
        "post-checkout",
        "post-index-change",
        "reference-transaction",
    ];

    /// git without this module, which is what every control runs.
    async fn plain(cwd: &str, args: &[&str]) -> GitOutput {
        run_git_spawn(Some(cwd), args, None, &[], TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
    }

    async fn ok(cwd: &str, args: &[&str]) -> String {
        let out = plain(cwd, args).await;
        assert_eq!(out.code, 0, "git {args:?} failed: {}", out.stderr);
        out.stdout_lossy().trim().to_string()
    }

    async fn hardened(cwd: &str, args: &[&str]) -> GitOutput {
        run_git_raw(Some(cwd), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
    }

    fn append(path: &Path, text: &str) {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    const SETTINGS: &str = "[user]\n\tname = Test\n\temail = test@example.com\n\
                            [commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n";

    /// A repository with a session folder on branch `s`, recorded as a container's.
    struct Session {
        outer: tempfile::TempDir,
        repo: String,
        wt: String,
        marker: PathBuf,
    }

    impl Drop for Session {
        fn drop(&mut self) {
            unmark(&self.wt);
            let _ = std::fs::remove_dir_all(Path::new(&self.wt).parent().unwrap());
        }
    }

    impl Session {
        /// Both trees hold `.husky` hook files; [`Session::use_husky`] points git at them.
        async fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let outer = tempfile::Builder::new()
                .prefix("gd ct, ")
                .tempdir()
                .unwrap();
            let repo = outer.path().join("repo");
            let marker = outer.path().join("marker");
            std::fs::create_dir_all(repo.join(".husky")).unwrap();
            for hook in HOOKS {
                let body = format!("#!/bin/sh\n{}\n", mark_command(&marker, hook));
                write_executable(&repo.join(".husky").join(hook), &body);
            }
            std::fs::write(repo.join("a.txt"), "a\n").unwrap();
            std::fs::write(repo.join("b.txt"), "b\n").unwrap();
            let repo = repo.to_string_lossy().into_owned();
            ok(&repo, &["init", "-q", "-b", "main"]).await;
            append(&Path::new(&repo).join(".git/config"), SETTINGS);
            ok(&repo, &["add", "-A"]).await;
            ok(&repo, &["commit", "-q", "-m", "base"]).await;
            let base = base_dir().unwrap();
            assert!(base.starts_with(std::env::temp_dir()), "{}", base.display());
            let id = format!("{:x}{n:x}", std::process::id());
            let wt = base.join("worktrees").join(format!("{n:016x}")).join(id);
            let wt = wt.to_string_lossy().into_owned();
            ok(&repo, &["worktree", "add", "-q", "-b", "s", &wt]).await;
            session_made(&wt, &repo);
            assert!(started(&wt), "git's own pointer");
            Self {
                outer,
                repo,
                wt,
                marker,
            }
        }

        fn file(&self, name: &str) -> PathBuf {
            Path::new(&self.wt).join(name)
        }

        fn setting(&self, text: &str) {
            append(&Path::new(&self.repo).join(".git/config"), text);
        }

        fn use_husky(&self) {
            self.setting("[core]\n\thooksPath = .husky\n");
        }

        /// Commits a nested repository at `name` as a link, then gives it an fsmonitor and
        /// a filter that leave marks, and changes a file in it. The change keeps the
        /// file's size, so git has to run the filter to see it.
        async fn nest(&self, name: &str) -> String {
            let nested = self.file(name);
            std::fs::create_dir_all(&nested).unwrap();
            std::fs::write(nested.join("f.txt"), "f\n").unwrap();
            std::fs::write(nested.join(".gitattributes"), "* filter=z\n").unwrap();
            let nested = nested.to_string_lossy().into_owned();
            ok(&nested, &["init", "-q", "-b", "main"]).await;
            let config = Path::new(&nested).join(".git/config");
            append(&config, SETTINGS);
            ok(&nested, &["add", "-A"]).await;
            ok(&nested, &["commit", "-q", "-m", "in"]).await;
            append(
                &self.file(".gitmodules"),
                &format!(
                    "[submodule \"{name}\"]\n\tpath = \"{name}\"\n\turl = ./x\n\
                     \tignore = none\n\tfetchRecurseSubmodules = true\n"
                ),
            );
            ok(&self.wt, &["add", "-A"]).await;
            ok(&self.wt, &["commit", "-q", "-m", "link"]).await;
            append(&config, &self.programs("z"));
            std::fs::write(Path::new(&nested).join("f.txt"), "g\n").unwrap();
            self.took();
            nested
        }

        fn programs(&self, filter: &str) -> String {
            format!(
                "[core]\n\tfsmonitor = \"{}; false\"\n[filter \"{filter}\"]\n\tclean = \"{}; cat\"\n",
                mark_command(&self.marker, "fsmonitor"),
                mark_command(&self.marker, "filter"),
            )
        }

        /// The marks left since the last call.
        fn took(&self) -> String {
            let text = std::fs::read_to_string(&self.marker).unwrap_or_default();
            let _ = std::fs::remove_file(&self.marker);
            let mut names: Vec<&str> = text.lines().map(str::trim).collect();
            names.sort_unstable();
            names.dedup();
            names.join(" ")
        }

        fn ran_nothing(&self, what: &str) {
            assert_eq!(self.took(), "", "{what} ran a program from the folder");
        }

        fn control(&self, what: &str) {
            let ran = self.took();
            println!("control, {what} without the hardening ran: {ran}");
            assert!(!ran.is_empty(), "control: {what} left no mark");
        }
    }

    fn mark_command(marker: &Path, name: &str) -> String {
        format!("echo {name} >> '{}'", git_text(&marker.to_string_lossy()))
    }

    async fn move_nested(nested: &str) -> String {
        std::fs::write(Path::new(nested).join("f.txt"), "h\n").unwrap();
        let quiet = ["-c", "core.fsmonitor=false", "-c", "filter.z.clean=cat"];
        let commit = [&quiet[..], &["commit", "-q", "-am", "moved"]].concat();
        ok(nested, &commit).await;
        ok(nested, &["rev-parse", "HEAD"]).await
    }

    fn refusal_text(result: AppResult<GitOutput>) -> String {
        result.map(|out| out.code).unwrap_err().to_string()
    }

    fn assert_nested(result: AppResult<GitOutput>, what: &str) {
        match result {
            Err(AppError::Command(text)) => assert_eq!(text, NESTED, "{what}"),
            Err(e) => panic!("{what}: {e}"),
            Ok(out) => panic!("{what} ran, exit {}: {}", out.code, out.stderr),
        }
    }

    #[tokio::test]
    async fn the_folders_hook_files_never_run() {
        let s = Session::new().await;
        s.use_husky();
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        for args in [&["add", "-A"][..], &["commit", "-m", "turn"]] {
            assert_eq!(hardened(&s.wt, args).await.code, 0);
            s.ran_nothing(&format!("{args:?}"));
        }
        std::fs::write(s.file("b.txt"), "b3\n").unwrap();
        for args in [&["add", "-A"][..], &["commit", "-m", "turn"]] {
            assert_eq!(plain(&s.wt, args).await.code, 0);
            s.control(&format!("{args:?} with hook files"));
        }

        // A caller's own setting comes first, so it loses.
        let own = ["-c", "core.hooksPath=.husky", "commit", "--allow-empty"];
        let own = [&own[..], &["-m", "turn"]].concat();
        assert_eq!(hardened(&s.wt, &own).await.code, 0);
        s.ran_nothing("commit with the caller's core.hooksPath");

        // The user's own fsmonitor, named by a path the agent can write.
        std::fs::create_dir(s.file("tools")).unwrap();
        let body = format!("#!/bin/sh\n{}\nexit 1\n", mark_command(&s.marker, "own"));
        write_executable(&s.file("tools/monitor"), &body);
        s.setting("[core]\n\tfsmonitor = ./tools/monitor\n");
        assert_eq!(hardened(&s.wt, &["status"]).await.code, 0);
        s.ran_nothing("status with the user's fsmonitor in the folder");
        assert_eq!(plain(&s.wt, &["status"]).await.code, 0);
        s.control("status with the user's fsmonitor in the folder");

        // Resume: the add runs in the main checkout and names the recorded folder.
        let add = ["worktree", "add", s.wt.as_str(), "s"];
        for control in [false, true] {
            ok(&s.repo, &["worktree", "remove", "-f", "-f", &s.wt]).await;
            s.took();
            if control {
                assert_eq!(plain(&s.repo, &add).await.code, 0);
                s.control("worktree add");
            } else {
                assert_eq!(hardened(&s.repo, &add).await.code, 0);
                s.ran_nothing("worktree add");
            }
        }
    }

    #[tokio::test]
    async fn a_replaced_pointer_is_never_read() {
        let s = Session::new().await;
        std::fs::remove_file(s.file(".git")).unwrap();
        ok(&s.wt, &["init", "-q", "-b", "own"]).await;
        append(&s.file(".git/config"), SETTINGS);
        ok(&s.wt, &["add", "-A"]).await;
        ok(&s.wt, &["commit", "-q", "-m", "the folder's own"]).await;
        append(&s.file(".git/config"), &s.programs("q"));
        std::fs::create_dir_all(s.file(".git/info")).unwrap();
        std::fs::write(s.file(".git/info/attributes"), "* filter=q\n").unwrap();

        let turn = [
            &["status", "--porcelain"][..],
            &["diff", "HEAD"],
            &["add", "-A"],
            &["commit", "-m", "turn"],
        ];
        let pointer = format!("{}/.git", s.wt);
        let by_pointer = [("GIT_DIR", pointer.as_str()), ("GIT_WORK_TREE", &s.wt)];
        let status = ["status", "--porcelain", "--branch"];
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        let out = run_git_raw_env(Some(&s.wt), &status, &by_pointer, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.stdout_lossy(), "## s\n M b.txt\n");
        s.ran_nothing("status with the caller's GIT_DIR");
        for args in turn {
            let out = hardened(&s.wt, args).await;
            assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
            s.ran_nothing(&format!("{args:?}"));
        }
        let subject = ok(&s.repo, &["log", "-1", "--format=%s", "s"]).await;
        assert_eq!(subject, "turn");
        assert_eq!(ok(&s.repo, &["show", "s:b.txt"]).await, "b2");

        std::fs::write(s.file("b.txt"), "b3\n").unwrap();
        let guard = TEST_GIT_HANG_GUARD;
        run_git_spawn(Some(&s.wt), &status, None, &by_pointer, guard)
            .await
            .unwrap();
        s.control("status with the caller's GIT_DIR on a replaced pointer");
        for args in turn {
            assert_eq!(plain(&s.wt, args).await.code, 0, "{args:?}");
            s.control(&format!("{args:?} on a replaced pointer"));
        }
        assert_eq!(ok(&s.repo, &["show", "s:b.txt"]).await, "b2");
    }

    /// A second link's name, awkward for a pathspec: Windows allows no colon in one.
    const ODD_LINK: &str = if cfg!(windows) { "od d" } else { ":od d" };

    #[tokio::test]
    async fn a_nested_repository_is_recorded_and_never_entered() {
        let s = Session::new().await;
        let state = AppState::default();
        let nested = s.nest("vendor/x").await;
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        for args in [
            &["status", "--porcelain", "--ignore-submodules=none"][..],
            &["diff"],
            &["add", "-A"],
            &["commit", "-m", "turn"],
        ] {
            let out = hardened(&s.wt, args).await;
            assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
            s.ran_nothing(&format!("{args:?}"));
        }
        assert_eq!(ok(&s.wt, &["show", "HEAD:b.txt"]).await, "b2");
        let turn = worktree_commit_all(&state, &s.wt, "nothing", None).await;
        assert_eq!(turn.unwrap(), None, "only a nested file changed");

        // A second one, then both move on in one turn.
        let odd = s.nest(ODD_LINK).await;
        let head = move_nested(&nested).await;
        let odd_head = move_nested(&odd).await;
        s.took();
        let commit = worktree_commit_all(&state, &s.wt, "moved", None)
            .await
            .unwrap();
        assert!(commit.is_some());
        s.ran_nothing("a turn whose links moved");
        let recorded = ok(&s.wt, &["rev-parse", "HEAD:vendor/x"]).await;
        assert_eq!(recorded, head);
        let odd_rev = format!("HEAD:{ODD_LINK}");
        assert_eq!(ok(&s.wt, &["rev-parse", &odd_rev]).await, odd_head);
        let again = worktree_commit_all(&state, &s.wt, "again", None)
            .await
            .unwrap();
        assert_eq!(again, None);
        s.ran_nothing("a turn with nothing to save");

        // The removal's prediction asks status to go in; the runner says no.
        let refusal = worktree_remove_refusal(&s.repo, &s.wt).await.unwrap();
        assert_eq!(refusal.submodules, Some(true));
        s.ran_nothing("the removal's prediction");

        std::fs::write(Path::new(&nested).join("f.txt"), "i\n").unwrap();
        std::fs::write(s.file("b.txt"), "b3\n").unwrap();
        for args in [
            &["status", "--porcelain", "--ignore-submodules=none"][..],
            &["diff"],
            &["add", "-A"],
        ] {
            assert_eq!(plain(&s.wt, args).await.code, 0, "{args:?}");
            s.control(&format!("{args:?} beside a nested repository"));
        }
    }

    #[tokio::test]
    async fn a_nested_repository_without_a_commit_still_fails_the_add() {
        let s = Session::new().await;
        s.nest("vendor/x").await;
        let empty = s.file("lib/z");
        std::fs::create_dir_all(&empty).unwrap();
        ok(&empty.to_string_lossy(), &["init", "-q"]).await;
        std::fs::write(empty.join("f"), "f\n").unwrap();
        let out = hardened(&s.wt, &["add", "-A"]).await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert!(out.stderr.contains("does not have a commit checked out"));
        s.ran_nothing("add -A");
    }

    /// The index the caller names decides the links, from a subfolder too.
    #[tokio::test]
    async fn a_private_index_and_a_subfolder_read_their_own_links() {
        let s = Session::new().await;
        let nested = s.nest("vendor/x").await;
        std::fs::create_dir(s.file("deep")).unwrap();
        let deep = s.file("deep").to_string_lossy().into_owned();
        let index = s.outer.path().join("index").to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", index.as_str())];
        let head = ok(&nested, &["rev-parse", "HEAD"]).await;
        // Empty at first, so the link is new there; recorded the second time.
        for _ in 0..2 {
            let out = run_git_raw_env(Some(&deep), &["add", "-A"], &env, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(out.code, 0, "{}", out.stderr);
            s.ran_nothing("add -A into a private index");
        }
        let list = ["ls-files", "--stage", "vendor/x", "a.txt"];
        let listed = run_git_raw_env(Some(&s.wt), &list, &env, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy();
        assert_eq!(listed.lines().count(), 2, "{listed}");
        assert!(listed.contains(&format!("160000 {head}")), "{listed}");
        run_git_spawn(Some(&deep), &["add", "-A"], None, &env, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        s.control("add -A into a private index");
    }

    #[tokio::test]
    async fn a_commit_of_nothing_says_so_without_going_in() {
        let s = Session::new().await;
        s.nest("vendor/x").await;
        let commit = ["commit", "-m", "nothing"];
        let out = hardened(&s.wt, &commit).await;
        assert_eq!(
            (out.code, out.stdout_lossy().trim()),
            (1, "nothing to commit")
        );
        s.ran_nothing("commit with nothing staged");
        assert_eq!(plain(&s.wt, &commit).await.code, 1);
        s.control("commit with nothing staged");
        let out = hardened(&s.wt, &["commit", "-m", "empty", "--allow-empty"]).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
        s.ran_nothing("commit --allow-empty");
    }

    #[tokio::test]
    async fn an_inline_submodule_diff_stays_out() {
        let s = Session::new().await;
        s.setting("[diff]\n\tsubmodule = diff\n");
        let nested = s.nest("vendor/x").await;
        let external = mark_command(&s.marker, "external");
        append(
            &Path::new(&nested).join(".git/config"),
            &format!("[diff]\n\texternal = \"{external}; true\"\n"),
        );
        move_nested(&nested).await;
        s.took();
        assert_eq!(hardened(&s.wt, &["diff"]).await.code, 0);
        s.ran_nothing("diff");
        assert_eq!(plain(&s.wt, &["diff"]).await.code, 0);
        s.control("diff with diff.submodule=diff");
        for args in [&["add", "-A"][..], &["commit", "-m", "moved"]] {
            assert_eq!(hardened(&s.wt, args).await.code, 0);
        }
        s.ran_nothing("saving the moved link");
        for args in [&["show", "HEAD"][..], &["log", "-p", "-1"]] {
            assert_eq!(hardened(&s.wt, args).await.code, 0);
            s.ran_nothing(&format!("{args:?}"));
            assert_eq!(plain(&s.wt, args).await.code, 0);
            s.control(&format!("{args:?} with diff.submodule=diff"));
        }
    }

    #[tokio::test]
    async fn an_unmeasured_command_is_refused_only_beside_a_nested_repository() {
        let s = Session::new().await;
        let origin = git_text(&s.repo);
        s.setting(&format!("[remote \"origin\"]\n\turl = \"{origin}\"\n"));
        let commands = [
            &["add", "-u"][..],
            &["stash", "push"],
            &["fetch", "origin", "main"],
        ];
        for args in commands {
            std::fs::write(s.file("b.txt"), "b2\n").unwrap();
            let out = hardened(&s.wt, args).await;
            assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
        }
        let nested = s.nest("vendor/x").await;
        let upload = mark_command(&s.marker, "uploadpack");
        append(
            &Path::new(&nested).join(".git/config"),
            &format!(
                "[remote \"origin\"]\n\turl = \"{origin}\"\n\
                 \tfetch = +refs/heads/*:refs/remotes/origin/*\n\
                 \tuploadpack = \"{upload}; git-upload-pack\"\n"
            ),
        );
        for args in commands {
            std::fs::write(s.file("b.txt"), "b3\n").unwrap();
            let refused = run_git_raw(Some(&s.wt), args, TEST_GIT_HANG_GUARD).await;
            let way_out = if args[0] == "add" {
                SUBMODULE_ADD
            } else {
                SUBMODULE
            };
            assert_eq!(refusal_text(refused), way_out, "{args:?}");
            s.ran_nothing(&format!("{args:?}"));
            assert_eq!(plain(&s.wt, args).await.code, 0, "{args:?}");
            s.control(&format!("{args:?} beside a nested repository"));
        }

        // A caller that names the nested repository, from anywhere.
        let git_dir = format!("--git-dir={nested}/.git");
        let work_tree = format!("--work-tree={nested}");
        for lead in [
            &[git_dir.as_str()][..],
            &[work_tree.as_str()],
            &["-C", nested.as_str()],
            &["-c", "a.b=c", "--git-dir", nested.as_str()],
        ] {
            let args = [lead, &["status"]].concat();
            let refused = run_git_raw(Some(&s.repo), &args, TEST_GIT_HANG_GUARD).await;
            assert_nested(refused, &format!("{args:?}"));
        }
        s.ran_nothing("a call naming the nested repository");
        // `gitlink_checkout_resolves` needs the nested repository's own answer.
        let out = hardened(&nested, &["rev-parse", "--absolute-git-dir"]).await;
        assert_eq!(
            canonical_wt_path(out.stdout_lossy().trim()),
            canonical_wt_path(&format!("{nested}/.git"))
        );
        s.ran_nothing("rev-parse in the nested repository");
    }

    /// A link the agent makes inside the folder doesn't take a call out of the rules.
    #[tokio::test]
    async fn a_link_out_of_the_folder_is_refused() {
        let s = Session::new().await;
        let outside = s.outer.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        ok(&outside.to_string_lossy(), &["init", "-q"]).await;
        append(&outside.join(".git/config"), &s.programs("z"));
        let link = s.file("out");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, &outside);
        let link = link.to_string_lossy().into_owned();
        let refused = run_git_raw(Some(&link), &["status"], TEST_GIT_HANG_GUARD).await;
        assert_nested(refused, "status through a link");
        s.ran_nothing("status through a link");
        assert_eq!(plain(&link, &["status"]).await.code, 0);
        s.control("status through a link");
        let out = hardened(&link, &["rev-parse", "--git-dir"]).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
    }

    /// The argv of every git `fut` spawns, beside its result.
    async fn spawned<F: std::future::Future>(fut: F) -> (F::Output, Vec<Vec<String>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let log = Arc::new(move |args: &[&str]| {
            let args = args.iter().map(|a| a.to_string()).collect();
            sink.lock().unwrap().push(args);
        });
        let out = GIT_SPAWN_LOG.scope(log, fut).await;
        let seen = seen.lock().unwrap().clone();
        (out, seen)
    }

    #[test]
    fn named_hooks_are_turned_off_by_name() {
        let listed = b"hook.My Lint.command\0hook.a.b.event\0hook.My Lint.event\0";
        assert_eq!(
            named_hook_pairs(listed).unwrap(),
            ["hook.My Lint.enabled=false", "hook.a.b.enabled=false"]
        );
        assert!(named_hook_pairs(b"").unwrap().is_empty());
        for bad in [&b"hook.a=b.command\0"[..], b"hook.\xff.command\0"] {
            let refused = named_hook_pairs(bad).expect_err("a name -c can't carry");
            let setting = String::from_utf8_lossy(&bad[..bad.len() - 1]);
            assert_eq!(
                refused.to_string(),
                format!(
                    "Git didn't run: the hook your Git setting \"{setting}\" defines can't be \
                     turned off for this container session's folder. Rename that setting so its \
                     name has no equals sign."
                )
            );
        }
    }

    #[tokio::test]
    async fn a_named_hook_is_off_for_a_commit() {
        let s = Session::new().await;
        s.setting(&format!(
            "[hook \"My Lint\"]\n\tcommand = \"{}\"\n\tevent = pre-commit\n",
            mark_command(&s.marker, "named")
        ));
        let commit = ["commit", "--allow-empty", "-m", "turn"];
        let (out, argvs) = spawned(hardened(&s.wt, &commit)).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
        s.ran_nothing("commit with a named hook");
        let no_hooks = no_hooks_dir(&base_dir().unwrap());
        let no_hooks = format!("core.hooksPath={}", git_text(&no_hooks.to_string_lossy()));
        let mut want = Vec::new();
        for pair in [
            no_hooks.as_str(),
            "core.fsmonitor=false",
            "diff.submodule=short",
            "status.submoduleSummary=false",
            "submodule.recurse=false",
            "fetch.recurseSubmodules=false",
            "hook.My Lint.enabled=false",
        ] {
            want.extend(["-c".to_string(), pair.to_string()]);
        }
        want.extend(commit.map(str::to_string));
        assert_eq!(argvs.last(), Some(&want));
        let (_, argvs) = spawned(hardened(&s.wt, &["status"])).await;
        assert_eq!(argvs.len(), 1, "a read looks for no hooks: {argvs:?}");

        // Git before 2.54 knows no named hooks, so nothing would run without the pair.
        if crate::git::remote::git_at_least("container-hook", (2, 54), "named hooks").await {
            assert_eq!(plain(&s.wt, &commit).await.code, 0);
            s.control("commit with a named hook");
        }

        s.setting("[hook \"a=b\"]\n\tcommand = true\n\tevent = pre-commit\n");
        let (refused, argvs) =
            spawned(run_git_raw(Some(&s.wt), &commit, TEST_GIT_HANG_GUARD)).await;
        let refused = refused.err().expect("a name -c can't carry").to_string();
        assert!(refused.contains("hook.a=b."), "{refused}");
        assert!(argvs.iter().all(|a| !a.contains(&"commit".to_string())));
    }

    /// Any other folder runs the caller's argv, once, hooks included.
    #[tokio::test]
    async fn a_folder_no_container_used_runs_as_given() {
        let s = Session::new().await;
        let hidden = Path::new(&s.wt).with_file_name("gd-resolve-1a2b");
        let hidden = hidden.to_string_lossy().into_owned();
        ok(&s.repo, &["worktree", "add", "-q", "-b", "r", &hidden]).await;
        s.use_husky();
        let commit = ["commit", "--allow-empty", "-m", "x"];
        let (_, argvs) = spawned(hardened(&s.wt, &commit)).await;
        assert_eq!(argvs.len(), 2, "control: a recorded folder: {argvs:?}");
        s.ran_nothing("commit in a recorded folder");
        unmark(&s.wt);
        for (what, folder) in [
            ("an ordinary repository", &s.repo),
            ("a host session", &s.wt),
            ("a hidden checkout", &hidden),
        ] {
            let (out, argvs) = spawned(hardened(folder, &commit)).await;
            assert_eq!(out.code, 0, "{what}: {}", out.stderr);
            assert_eq!(argvs, [commit.map(str::to_string)], "{what}");
            assert!(s.took().contains("pre-commit"), "{what} keeps its hooks");
        }
    }

    /// A base folder of one test's own, for the tests that need no git or damage it.
    struct OwnBase(tempfile::TempDir);

    impl OwnBase {
        fn new() -> Self {
            let dir = tempfile::Builder::new()
                .prefix("gd-container-base-")
                .tempdir()
                .unwrap();
            TEST_BASE.set(Some(dir.path().join("app")));
            Self(dir)
        }

        /// `<base>/worktrees/<repo>/<id>`, on disk.
        fn session(&self, id: &str) -> String {
            let repo = self.0.path().join("app/worktrees/00000000000000ab");
            std::fs::create_dir_all(repo.join(id)).unwrap();
            repo.join(id).to_string_lossy().into_owned()
        }

        fn records(&self) -> PathBuf {
            records_dir(&self.0.path().join("app"))
        }

        fn repo(&self, name: &str) -> String {
            self.0.path().join(name).to_string_lossy().into_owned()
        }

        /// The entry a repository `repo` lists for `wt`, with `wt`'s pointer to it, as
        /// [`find_git_folder`] spells it.
        fn link(&self, repo: &str, wt: &str) -> PathBuf {
            let admin = Path::new(&self.repo(repo)).join(".git/worktrees/w");
            aim(&admin, wt);
            as_found(&admin)
        }
    }

    impl Drop for OwnBase {
        fn drop(&mut self) {
            TEST_BASE.set(None);
        }
    }

    fn as_found(admin: &Path) -> PathBuf {
        PathBuf::from(git_text(&resolved(admin)))
    }

    /// A repository whose `worktrees/w` names `wt`, which points back at it. git writes the
    /// resolved path there; the temp folder's own can hold a link (macOS) or an 8.3 name.
    fn aim(admin: &Path, wt: &str) {
        std::fs::create_dir_all(admin).unwrap();
        let common = admin.parent().and_then(Path::parent).unwrap();
        std::fs::write(common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(admin.join("commondir"), "../..\n").unwrap();
        std::fs::write(admin.join("gitdir"), format!("{}/.git\n", git_text(wt))).unwrap();
        point(wt, &resolved(admin));
    }

    fn point(wt: &str, target: &str) {
        let pointer = format!("gitdir: {}\n", git_text(target));
        std::fs::write(Path::new(wt).join(".git"), pointer).unwrap();
    }

    /// `path` through this computer's own network share of its drive.
    #[cfg(windows)]
    fn over_the_network(path: &Path) -> String {
        let text = git_text(&resolved(path));
        format!("//localhost/{}$/{}", &text[..1], &text[3..])
    }

    /// The git folder on record for `wt`, whether a container used it or not.
    fn recorded(wt: &str) -> Option<PathBuf> {
        SessionFolder::of(Path::new(wt))?.record()?.git_folder
    }

    /// Whether a container's start went through.
    fn started(wt: &str) -> bool {
        matches!(mark(wt), Ok(Start::Ready))
    }

    #[test]
    fn a_folder_is_found_by_its_place_in_any_spelling() {
        let base = OwnBase::new();
        let wt = base.session("a1b2");
        let sibling = base.session("a1b2c");
        std::fs::create_dir(Path::new(&wt).join("deep")).unwrap();
        known_container(&wt, "/nowhere");
        assert!(is_container(&wt));
        assert!(is_container(format!("{wt}/")));
        assert!(is_container(Path::new(&wt).join("deep")));
        assert!(is_container(format!("{wt}/deep/../deep")));
        #[cfg(windows)]
        {
            assert!(is_container(wt.to_uppercase()));
            assert!(is_container(wt.replace('/', r"\")));
            assert!(is_container(wt.replace('\\', "/")));
        }
        let link = base.0.path().join("link");
        link_folder(&link, Path::new(&wt));
        assert!(is_container(&link));
        assert!(is_container(link.join("deep")));

        assert!(!is_container(&sibling));
        assert!(!is_container(Path::new(&wt).parent().unwrap()));
        assert!(!is_container(base.0.path()));
        let hidden = Path::new(&wt).with_file_name("gd-resolve-a1b2");
        assert!(mark(&hidden.to_string_lossy()).is_err());
        assert!(mark(&base.0.path().to_string_lossy()).is_err());

        // Resume names the folder before it is there again.
        std::fs::remove_dir_all(&wt).unwrap();
        assert!(is_container(&wt));
        unmark(&wt);
        assert!(!is_container(&wt));
        unmark(&wt);
    }

    #[test]
    fn a_record_that_cannot_be_read_counts_as_a_containers() {
        let base = OwnBase::new();
        let wt = base.session("a1");
        assert!(!is_container(&wt), "no record");
        let record = base.records().join("00000000000000ab-a1.json");

        std::fs::create_dir_all(&record).unwrap();
        assert!(is_container(&wt), "a folder in the record's place");
        std::fs::remove_dir(&record).unwrap();
        assert!(!is_container(&wt));
        std::fs::write(&record, "{").unwrap();
        assert!(is_container(&wt), "a damaged record");
        std::fs::remove_dir_all(base.records()).unwrap();
        assert!(!is_container(&wt));

        base.link("repo", &wt);
        std::fs::write(base.records(), "").unwrap();
        assert!(is_container(&wt), "a file in the records' place");
        session_made(&wt, &base.repo("repo"));
        assert!(matches!(mark(&wt), Ok(Start::NotRecorded(_))));
        std::fs::remove_file(base.records()).unwrap();
        assert!(is_container(&wt), "marked in this process, never written");
        known_container(&wt, &base.repo("repo"));
        assert!(record.is_file(), "a later mark writes it");
        unmark(&wt);
        assert!(!is_container(&wt));
    }

    #[test]
    fn only_a_containers_use_hardens_a_session() {
        let base = OwnBase::new();
        let wt = base.session("a2");
        let admin = base.link("repo", &wt);
        session_made(&wt, &base.repo("repo"));
        assert_eq!(recorded(&wt), Some(admin.clone()));
        assert!(!is_container(&wt), "no container has used it");
        let status = container_call(Some(&wt), &["status"], &[]).unwrap();
        assert!(status.is_none(), "git runs as for any repository");

        let on_disk = base.records().join("00000000000000ab-a2.json");
        let before = std::fs::read(&on_disk).unwrap();
        assert!(started(&wt));
        assert!(is_container(&wt));
        let after = std::fs::read(&on_disk).unwrap();
        std::fs::write(&on_disk, before).unwrap();
        assert!(is_container(&wt), "the mark's write never reached the disk");
        std::fs::write(&on_disk, after).unwrap();
        session_made(&wt, &base.repo("repo"));
        assert!(is_container(&wt), "still, once it is resumed");
        // A second process reads the same from disk.
        known().remove("00000000000000ab-a2");
        assert!(is_container(&wt));
        assert_eq!(recorded(&wt), Some(admin));
        unmark(&wt);
    }

    #[test]
    fn an_older_session_takes_its_git_folder_from_its_repository() {
        let base = OwnBase::new();
        let wt = base.session("a3");
        let admin = base.link("repo", &wt);
        let repo = base.repo("repo");
        // Its `.git` already names a repository in the folder, which names it back.
        let own = Path::new(&wt).join("x/.git/worktrees/w");
        aim(&own, &wt);
        assert!(names_worktree(&own, &wt), "control: a full set of files");
        known_container(&wt, &repo);
        assert_eq!(recorded(&wt), Some(admin.clone()));
        assert_eq!(git_dir_of(&wt), Ok(admin.clone()));

        // A repository that can't be reached leaves what is on record.
        known_container(&wt, "/nowhere");
        assert_eq!(recorded(&wt), Some(admin));
        unmark(&wt);
        known_container(&wt, "/nowhere");
        assert_eq!(recorded(&wt), None, "marked, with no git folder");
        assert_eq!(git_dir_of(&wt), Err(UNLINKED.to_string()));
        unmark(&wt);

        // A session made from another session's folder, listed first.
        let (first, second) = (base.session("a4"), base.session("a5"));
        let outer = base.link("repo", &first);
        let inner = outer.with_file_name("w2");
        aim(&inner, &second);
        aim(&own, &first);
        aim(&own.with_file_name("w2"), &second);
        #[cfg(windows)]
        point(&first, &over_the_network(&own));
        let logged = |worktree: &str, repo: &str| LoggedSession {
            worktree: worktree.into(),
            repo: repo.into(),
            container: true,
        };
        mark_known(&[logged(&second, &first), logged(&first, &repo)]);
        assert_eq!(git_dir_of(&first), Ok(outer));
        assert_eq!(git_dir_of(&second), Ok(inner), "never by a session's .git");
        unmark(&first);
        unmark(&second);
        known_container(&base.0.path().to_string_lossy(), "/nowhere");
    }

    /// The git folder a call on `wt` would name.
    fn git_dir_of(wt: &str) -> Result<PathBuf, String> {
        match container_call(Some(wt), &["status"], &[]) {
            Ok(call) => Ok(PathBuf::from(&call.expect("a container's").envs[0].1)),
            Err(e) => Err(e.to_string()),
        }
    }

    #[test]
    fn a_git_folder_that_is_gone_is_looked_for_in_the_repository_then_refused() {
        let base = OwnBase::new();
        let wt = base.session("a6");
        let admin = base.link("repo", &wt);
        session_made(&wt, &base.repo("repo"));
        assert!(started(&wt));
        // git keeps the entry under another name, as after a prune and a new add.
        let renamed = admin.with_file_name("w7");
        std::fs::rename(&admin, &renamed).unwrap();
        assert_eq!(git_dir_of(&wt), Ok(renamed.clone()));
        std::fs::write(renamed.join("gitdir"), "/some/other/.git\n").unwrap();
        assert_eq!(git_dir_of(&wt), Err(UNLINKED.to_string()));

        // A repository in the app-data folder is one an agent could have written.
        let inside = Path::new(&base.session("a7")).join("r");
        aim(&inside.join(".git/worktrees/w"), &wt);
        assert_eq!(find_git_folder(&inside, &wt), None);
        assert!(find_git_folder(Path::new(&base.repo("repo")), &wt).is_none());
        aim(&renamed, &wt);
        assert!(find_git_folder(Path::new(&base.repo("repo")), &wt).is_some());
        unmark(&wt);
    }

    #[test]
    fn only_gits_own_pointer_passes() {
        let base = OwnBase::new();
        let wt = resolved(Path::new(&base.session("a8")));
        let folder = Path::new(&wt);
        let pointer = folder.join(".git");
        let admin = base.link("repo", &wt);
        let good = std::fs::read_to_string(&pointer).unwrap();
        assert!(has_own_pointer(folder, &admin));
        // `worktree.useRelativePaths`.
        std::fs::write(&pointer, "gitdir: ../../../../repo/.git/worktrees/w\n").unwrap();
        assert!(has_own_pointer(folder, &admin), "a relative one");

        let refused = |what: &str| assert!(!has_own_pointer(folder, &admin), "{what}");
        let long = format!("{good}{}", " ".repeat(MAX_POINTER as usize));
        std::fs::write(&pointer, long).unwrap();
        refused("an oversized file");
        std::fs::write(&pointer, "no pointer\n").unwrap();
        refused("another text");
        // git wants the word first, and takes all that follows as the path.
        std::fs::write(&pointer, format!("\n{good}")).unwrap();
        refused("a line before");
        std::fs::write(&pointer, format!("{good}more\n")).unwrap();
        refused("a line after");
        std::fs::write(&pointer, format!("{}\r\n\n", good.trim_end())).unwrap();
        assert!(has_own_pointer(folder, &admin), "line ends alone");
        std::fs::remove_file(&pointer).unwrap();
        refused("a missing file");
        std::fs::create_dir(&pointer).unwrap();
        refused("a folder");
        std::fs::remove_dir(&pointer).unwrap();
        #[cfg(unix)]
        {
            let target = base.0.path().join("pointer");
            std::fs::write(&target, &good).unwrap();
            std::os::unix::fs::symlink(&target, &pointer).unwrap();
            refused("a symlink");
            std::fs::remove_file(&pointer).unwrap();
        }
        base.link("other", &wt);
        refused("another repository on this computer");
        aim(&folder.join("r/.git/worktrees/w"), &wt);
        refused("a repository inside the folder");
        #[cfg(windows)]
        {
            point(&wt, &over_the_network(&admin));
            refused("the same folder by its network name");
        }
        std::fs::write(&pointer, &good).unwrap();
        assert!(has_own_pointer(folder, &admin), "control: put back");
    }

    #[test]
    fn a_container_gets_its_folder_only_once_the_record_is_written() {
        let base = OwnBase::new();
        let wt = base.session("a9");
        let refusal = |wt: &str| match prepare_workspace(wt) {
            Err(AppError::Command(text)) => text,
            Err(e) => panic!("{e}"),
            Ok(_) => panic!("the start wasn't refused"),
        };
        let unlinked = "The container didn't start: this session's folder isn't linked to its \
                        repository. Reconnect the drive or share the repository is on or, if the \
                        repository moved, use Repair links in Worktrees. If neither helps, copy \
                        the files you need out of the folder, then discard the session.";
        let admin = base.link("repo", &wt);
        assert_eq!(refusal(&wt), unlinked, "no repository on record");
        assert!(!is_container(&wt));

        session_made(&wt, &base.repo("repo"));
        std::fs::remove_dir_all(base.records()).unwrap();
        std::fs::write(base.records(), "").unwrap();
        let text = refusal(&wt);
        let lead = "The container didn't start: GitDesktop couldn't save its record of this \
                    session. Check that its data folder is writable, then try again. (";
        assert!(text.starts_with(lead) && text.ends_with(')'), "{text}");
        std::fs::remove_file(base.records()).unwrap();
        assert!(is_container(&wt), "marked in this process all the same");
        assert!(!base.records().exists(), "control: nothing was written");

        assert!(prepare_workspace(&wt).is_ok());
        let on_disk = base.records().join("00000000000000ab-a9.json");
        let written = std::fs::read(&on_disk).unwrap();
        assert_eq!(recorded(&wt), Some(admin.clone()));

        // Each names a full set of files the agent could have written. The start puts git's
        // own pointer back and leaves the record alone.
        let good = std::fs::read_to_string(Path::new(&wt).join(".git")).unwrap();
        let own = Path::new(&wt).join("x/.git/worktrees/w");
        aim(&own, &wt);
        let mut pointers = vec![own.to_string_lossy().into_owned()];
        #[cfg(windows)]
        pointers.push(over_the_network(&own));
        pointers.push(base.link("other", &wt).to_string_lossy().into_owned());
        for target in pointers {
            point(&wt, &target);
            assert!(names_worktree(Path::new(&target), &wt), "control: {target}");
            assert_eq!(git_dir_of(&wt), Ok(admin.clone()), "{target}");
            assert!(prepare_workspace(&wt).is_ok(), "{target}");
            let now = std::fs::read_to_string(Path::new(&wt).join(".git")).unwrap();
            assert_eq!(now, good, "{target}");
            assert_eq!(std::fs::read(&on_disk).unwrap(), written, "{target}");
        }
        assert!(
            kept_aside(&wt).is_empty(),
            "a pointer holds nothing to keep"
        );

        // Something in the place of what the start sets aside.
        std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
        std::fs::create_dir(Path::new(&wt).join(".git")).unwrap();
        std::fs::write(Path::new(&wt).join(".git/work"), "w").unwrap();
        let replaced = replaced_dir(&base_dir().unwrap());
        let _ = std::fs::remove_dir_all(&replaced);
        std::fs::write(&replaced, "").unwrap();
        let text = refusal(&wt);
        let lead = "The container didn't start: GitDesktop couldn't put back the .git file that \
                    links this session's folder to its repository. Close any program using that \
                    folder, then try again. (";
        assert!(text.starts_with(lead) && text.ends_with(')'), "{text}");
        assert!(Path::new(&wt).join(".git/work").is_file(), "as it was");
        std::fs::remove_file(&replaced).unwrap();
        assert!(prepare_workspace(&wt).is_ok(), "control");
        assert!(kept_aside(&wt)[0].join("work").is_file());
        unmark(&wt);
        assert!(kept_aside(&wt).is_empty(), "dropped with the session");
    }

    /// What was set aside for the session at `wt`.
    fn kept_aside(wt: &str) -> Vec<PathBuf> {
        let mut kept = SessionFolder::of(Path::new(wt)).unwrap().replaced();
        kept.sort();
        kept
    }

    /// The agent points `.git` at a repository of its own that names the session back.
    #[tokio::test]
    async fn a_pointer_to_the_agents_repository_is_never_followed() {
        let s = Session::new().await;
        let own = s.file("x").to_string_lossy().into_owned();
        std::fs::create_dir(&own).unwrap();
        ok(&own, &["init", "-q", "-b", "own"]).await;
        append(&Path::new(&own).join(".git/config"), SETTINGS);
        ok(&own, &["commit", "-q", "--allow-empty", "-m", "own"]).await;
        append(&Path::new(&own).join(".git/config"), &s.programs("q"));
        let info = Path::new(&own).join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "* filter=q\n").unwrap();
        let entry = Path::new(&own).join(".git/worktrees/w");
        std::fs::create_dir_all(&entry).unwrap();
        std::fs::write(entry.join("commondir"), "../..\n").unwrap();
        std::fs::write(entry.join("HEAD"), "ref: refs/heads/own\n").unwrap();
        std::fs::write(entry.join("gitdir"), format!("{}/.git\n", git_text(&s.wt))).unwrap();
        let targets = [
            entry.to_string_lossy().into_owned(),
            #[cfg(windows)]
            over_the_network(&entry),
        ];
        for (n, target) in targets.iter().enumerate() {
            point(&s.wt, target);
            // As at the app's start, for a session an older version made.
            known_container(&s.wt, &s.repo);
            std::fs::write(s.file("b.txt"), format!("b{n}\n")).unwrap();
            let state = AppState::default();
            let commit = worktree_commit_all(&state, &s.wt, "turn", None)
                .await
                .unwrap();
            s.ran_nothing(target);
            assert_eq!(commit, Some(ok(&s.repo, &["rev-parse", "s"]).await));
            // git may take the network form for another owner's, and a computer may not share
            // its drive. Only where git can't open that form is there nothing to control.
            let trusting = ["-c", "safe.directory=*", "status", "--porcelain"];
            let opened = plain(&s.wt, &trusting).await;
            if n == 0 || opened.code == 0 {
                s.control(target);
            } else {
                println!("no control, git can't open {target}: {}", opened.stderr);
            }
            assert!(prepare_workspace(&s.wt).is_ok(), "{target}");
            let status = plain(&s.wt, &["status", "--porcelain", "-b"]).await;
            assert!(status.stdout_lossy().starts_with("## s\n"), "{target}");
            s.took();
        }
    }

    #[tokio::test]
    async fn the_app_records_a_session_where_it_makes_it() {
        let s = Session::new().await;
        let state = AppState::default();
        let root = base_dir().unwrap().join("worktrees/00000000000c4ea7");
        let made = create_session_worktree(&state, &root, &s.repo, None)
            .await
            .unwrap();
        let wt = made.path.as_str();
        let first = recorded(wt).expect("recorded by the create");
        assert!(names_worktree(&first, wt));
        assert!(!is_container(wt));
        let (_, argvs) = spawned(hardened(wt, &["status"])).await;
        assert_eq!(argvs, [["status"]], "as git runs today");
        assert!(prepare_workspace(wt).is_ok());
        assert!(is_container(wt));

        // Keep, then Resume while git gives the entry another name.
        remove_worktree(&state, &s.repo, wt, None, false, None)
            .await
            .unwrap();
        let elsewhere = s.outer.path().join("w").join(&made.id);
        let elsewhere = elsewhere.to_string_lossy().into_owned();
        ok(&s.repo, &["worktree", "add", "-q", "--detach", &elsewhere]).await;
        resume_session_worktree(&state, &s.repo, wt, &made.branch)
            .await
            .unwrap();
        let second = recorded(wt).expect("recorded by the resume");
        assert_ne!(first, second);
        assert!(names_worktree(&second, wt));
        assert!(is_container(wt), "a container used it before");
        assert!(prepare_workspace(wt).is_ok());

        // The repository moves, and git repairs its links from the new place.
        let moved = s.outer.path().join("moved").to_string_lossy().into_owned();
        std::fs::rename(&s.repo, &moved).unwrap();
        let status = run_git_raw(Some(wt), &["status"], TEST_GIT_HANG_GUARD).await;
        assert_eq!(refusal_text(status), UNLINKED);
        repair_worktrees(&state, &moved).await.unwrap();
        let third = recorded(wt).unwrap();
        assert!(third.starts_with(git_text(&resolved(Path::new(&moved)))));
        assert_eq!(hardened(wt, &["status"]).await.code, 0);
        assert!(prepare_workspace(wt).is_ok());
        remove_worktree(&state, &moved, wt, None, true, None)
            .await
            .unwrap();
        unmark(wt);
        let _ = std::fs::remove_dir_all(root);
    }

    /// A repository the user opened by its network name works as one on a local drive.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_repository_on_a_share_is_found() {
        let s = Session::new().await;
        let state = AppState::default();
        let repo = over_the_network(Path::new(&s.repo));
        let asked = plain(&repo, &["rev-parse", "HEAD"]).await;
        if asked.code != 0 {
            println!("skipped: git doesn't read {repo}: {}", asked.stderr);
            return;
        }
        let root = base_dir().unwrap().join("worktrees/00000000000c4ea8");
        let made = create_session_worktree(&state, &root, &repo, None)
            .await
            .unwrap();
        let pointer = std::fs::read_to_string(Path::new(&made.path).join(".git")).unwrap();
        println!("a repository on a share, git's own pointer: {pointer}");
        assert!(prepare_workspace(&made.path).is_ok(), "{pointer}");
        std::fs::write(Path::new(&made.path).join("b.txt"), "b2\n").unwrap();
        let commit = worktree_commit_all(&state, &made.path, "turn", None).await;
        let tip = ok(&s.repo, &["rev-parse", &made.branch]).await;
        assert_eq!(commit.unwrap(), Some(tip));
        remove_worktree(&state, &repo, &made.path, None, true, None)
            .await
            .unwrap();
        unmark(&made.path);
        let _ = std::fs::remove_dir_all(root);
    }

    /// A removal as the page's Discard sends it.
    async fn discard(s: &Session, force: bool) -> AppResult<WorktreeRemoveOutcome> {
        let branch = Some("s".to_string());
        remove_worktree(&AppState::default(), &s.repo, &s.wt, branch, force, None).await
    }

    const DAMAGES: [&str; 6] = [
        "a repository",
        "a link to a folder",
        "a file of another kind",
        "another pointer",
        "a line before the pointer",
        "nothing",
    ];

    /// Replaces the session's `.git`. The folder and the link lead to `keep.txt` in the
    /// folder returned, which no repair may touch.
    async fn damage(s: &Session, what: &str) -> PathBuf {
        let outside = s.outer.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "keep").unwrap();
        let pointer = s.file(".git");
        let good = std::fs::read_to_string(&pointer).unwrap();
        std::fs::remove_file(&pointer).unwrap();
        match what {
            "a repository" => {
                ok(&s.wt, &["init", "-q", "-b", "own"]).await;
                append(&pointer.join("config"), SETTINGS);
                ok(&s.wt, &["add", "-A"]).await;
                ok(&s.wt, &["commit", "-q", "-m", "own"]).await;
                link_folder(&pointer.join("out"), &outside);
            }
            "a link to a folder" => link_folder(&pointer, &outside),
            "a file of another kind" => std::fs::write(&pointer, "notes\n").unwrap(),
            "another pointer" => {
                std::fs::write(&pointer, "gitdir: elsewhere\n").unwrap();
                let mut readonly = pointer.metadata().unwrap().permissions();
                readonly.set_readonly(true);
                std::fs::set_permissions(&pointer, readonly).unwrap();
            }
            "a line before the pointer" => {
                std::fs::write(&pointer, format!("\n{good}")).unwrap();
            }
            _ => assert_eq!(what, "nothing"),
        }
        outside
    }

    #[tokio::test]
    async fn a_replaced_pointer_no_longer_blocks_a_discard() {
        for what in DAMAGES {
            let s = Session::new().await;
            let git_folder = recorded(&s.wt).unwrap();
            let good = std::fs::read_to_string(s.file(".git")).unwrap();
            let outside = damage(&s, what).await;
            // git alone, as for a session no container used. With no `.git` it lists the
            // folder as prunable, and the removal's own fallback deletes it.
            if what != "nothing" {
                unmark(&s.wt);
                let refused = discard(&s, true).await.expect_err(what);
                println!("control, {what} without the repair: {refused}");
                assert!(s.file("a.txt").exists(), "{what}: git keeps the folder");
                known_container(&s.wt, &s.repo);
            }
            restore_pointer(&s.wt, Replaced::Delete).unwrap();
            let now = std::fs::read_to_string(s.file(".git"));
            assert_eq!(now.ok(), Some(good), "{what}");
            assert!(
                kept_aside(&s.wt).is_empty(),
                "{what}: Discard keeps nothing"
            );

            std::fs::remove_dir_all(&outside).unwrap();
            std::fs::remove_file(s.file(".git")).unwrap();
            let outside = if what == "nothing" {
                s.outer.path().join("outside")
            } else {
                std::fs::write(s.file(".git"), good_pointer(&git_folder)).unwrap();
                damage(&s, what).await
            };
            let done = discard(&s, true)
                .await
                .unwrap_or_else(|e| panic!("{what}: {e}"));
            assert_eq!(done.branch_cleanup, BranchCleanup::Deleted, "{what}");
            assert!(!Path::new(&s.wt).exists(), "{what}");
            assert!(!git_folder.exists(), "{what}: git dropped its entry");
            if what != "nothing" {
                let kept = std::fs::read_to_string(outside.join("keep.txt"));
                assert_eq!(kept.ok().as_deref(), Some("keep"), "{what}");
            }
            s.ran_nothing(what);
        }
    }

    fn good_pointer(git_folder: &Path) -> String {
        format!("gitdir: {}\n", git_text(&git_folder.to_string_lossy()))
    }

    /// A start, for a session no container used yet too, and an unforced removal of a
    /// clean session: both put the pointer back and keep what stood there.
    #[tokio::test]
    async fn what_replaced_the_pointer_is_set_aside() {
        for what in DAMAGES {
            for (step, used) in [("a start", true), ("a first start", false), ("Keep", true)] {
                let case = format!("{step}, {what}");
                let s = Session::new().await;
                if !used {
                    unmark(&s.wt);
                    session_made(&s.wt, &s.repo);
                    assert!(!is_container(&s.wt));
                }
                let good = std::fs::read_to_string(s.file(".git")).unwrap();
                let outside = damage(&s, what).await;
                if step == "Keep" {
                    let kept = discard(&s, false).await;
                    kept.unwrap_or_else(|e| panic!("{case}: {e}"));
                    assert!(!Path::new(&s.wt).exists(), "{case}");
                } else {
                    let started = prepare_workspace(&s.wt);
                    assert!(started.is_ok(), "{case}: {:?}", started.err());
                    let now = std::fs::read_to_string(s.file(".git")).unwrap();
                    assert_eq!(now, good, "{case}");
                }
                let aside = kept_aside(&s.wt);
                let count = match what {
                    "a repository" => {
                        assert!(aside[0].join("HEAD").is_file(), "{case}");
                        1
                    }
                    "a link to a folder" => {
                        let link = aside[0].symlink_metadata().unwrap();
                        assert!(link.is_symlink(), "{case}: moved, never followed");
                        1
                    }
                    "a file of another kind" => {
                        let text = std::fs::read_to_string(&aside[0]).unwrap();
                        assert_eq!(text, "notes\n", "{case}");
                        1
                    }
                    _ => 0,
                };
                assert_eq!(aside.len(), count, "{case}: {aside:?}");
                if step == "a start" && what == "a repository" {
                    // The turns the agent committed there reach the branch as files.
                    std::fs::write(s.file("later.txt"), "x\n").unwrap();
                    let state = AppState::default();
                    let commit = worktree_commit_all(&state, &s.wt, "turn", None)
                        .await
                        .unwrap();
                    assert!(commit.is_some());
                    let files = ok(&s.repo, &["ls-tree", "--name-only", "s"]).await;
                    assert!(files.contains("later.txt"), "{files}");
                    // A second one takes the next name.
                    std::fs::remove_file(s.file(".git")).unwrap();
                    std::fs::create_dir(s.file(".git")).unwrap();
                    assert!(prepare_workspace(&s.wt).is_ok());
                    assert_eq!(kept_aside(&s.wt).len(), 2);
                }
                unmark(&s.wt);
                assert!(
                    kept_aside(&s.wt).is_empty(),
                    "{case}: gone with the session"
                );
                let kept = std::fs::read_to_string(outside.join("keep.txt"));
                assert_eq!(kept.ok().as_deref(), Some("keep"), "{case}");
                s.ran_nothing(&case);
            }
        }
    }

    /// The names of what is set aside for one session never match another's.
    #[test]
    fn a_session_drops_only_what_was_set_aside_for_it() {
        let base = OwnBase::new();
        let (wt, longer) = (base.session("b1"), base.session("b12"));
        let folder = replaced_dir(&base_dir().unwrap());
        std::fs::create_dir_all(&folder).unwrap();
        let name = "00000000000000ab-b1";
        for file in ["", "-2", "-13", "2", "2-2", "-x", "-"] {
            std::fs::write(folder.join(format!("{name}{file}")), "").unwrap();
        }
        assert_eq!(kept_aside(&wt).len(), 3);
        assert_eq!(kept_aside(&longer).len(), 2);
        unmark(&wt);
        assert_eq!(kept_aside(&wt).len(), 0);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 4);
    }

    /// Keep never deletes unsaved files because `.git` is gone.
    #[tokio::test]
    async fn an_unforced_removal_keeps_unsaved_files() {
        let s = Session::new().await;
        std::fs::write(s.file("unsaved.txt"), "u\n").unwrap();
        std::fs::remove_file(s.file(".git")).unwrap();
        let refused = discard(&s, false).await.expect_err("an unsaved file");
        println!("Keep with an unsaved file and no .git: {refused}");
        let words = "contains modified or untracked files";
        assert!(refused.to_string().contains(words), "{refused}");
        assert!(s.file("unsaved.txt").is_file());

        // With the entry pruned too, nothing can tell what is unsaved.
        std::fs::remove_file(s.file(".git")).unwrap();
        ok(&s.repo, &["worktree", "prune"]).await;
        let refused = discard(&s, false).await.expect_err("no entry");
        assert_eq!(refused.to_string(), UNPROTECTED);
        assert!(s.file("unsaved.txt").is_file());
        discard(&s, true).await.expect("Discard still works");
        assert!(!Path::new(&s.wt).exists());

        let host = Session::new().await;
        unmark(&host.wt);
        std::fs::write(host.file("unsaved.txt"), "u\n").unwrap();
        std::fs::remove_file(host.file(".git")).unwrap();
        let gone = discard(&host, false).await;
        println!("control, without the repair: {:?}", gone.map(|_| "removed"));
        assert!(!host.file("unsaved.txt").exists(), "control");
    }

    /// `worktree repair` fails for one bad `.git`, after it repaired the rest.
    #[tokio::test]
    async fn a_failed_repair_still_moves_the_healthy_records() {
        let s = Session::new().await;
        let state = AppState::default();
        let root = base_dir().unwrap().join("worktrees/00000000000c4ea9");
        let bad = create_session_worktree(&state, &root, &s.repo, None)
            .await
            .unwrap();
        std::fs::remove_file(Path::new(&bad.path).join(".git")).unwrap();
        std::fs::create_dir(Path::new(&bad.path).join(".git")).unwrap();
        let moved = s.outer.path().join("moved").to_string_lossy().into_owned();
        std::fs::rename(&s.repo, &moved).unwrap();
        let status = run_git_raw(Some(&s.wt), &["status"], TEST_GIT_HANG_GUARD).await;
        assert_eq!(refusal_text(status), UNLINKED, "control: before the repair");
        let failed = repair_worktrees(&state, &moved)
            .await
            .expect_err("git's own");
        println!("git worktree repair: {failed}");
        assert_eq!(hardened(&s.wt, &["status"]).await.code, 0);
        assert!(started(&s.wt));
        unmark(&bad.path);
        let _ = std::fs::remove_dir_all(root);
    }

    /// Resume of a session Keep had freed before this update.
    #[tokio::test]
    async fn a_kept_older_session_is_recorded_again_by_its_resume() {
        let s = Session::new().await;
        let state = AppState::default();
        ok(&s.repo, &["worktree", "remove", "-f", "-f", &s.wt]).await;
        unmark(&s.wt);
        known_container(&s.wt, &s.repo);
        assert!(is_container(&s.wt), "marked");
        assert_eq!(recorded(&s.wt), None);
        assert_eq!(known()[&session_key(&s.wt)].repo, None, "never looked for");
        resume_session_worktree(&state, &s.repo, &s.wt, "s")
            .await
            .unwrap();
        s.took();
        assert!(names_worktree(&recorded(&s.wt).unwrap(), &s.wt));
        assert!(is_container(&s.wt));
        assert!(started(&s.wt));
    }

    fn session_key(wt: &str) -> String {
        SessionFolder::of(Path::new(wt)).unwrap().key
    }

    /// The app's own log of a session heals a record that says nothing.
    #[tokio::test]
    async fn an_unreadable_record_is_written_anew_at_load() {
        for container in [false, true] {
            let s = Session::new().await;
            unmark(&s.wt);
            session_made(&s.wt, &s.repo);
            let record = SessionFolder::of(Path::new(&s.wt)).unwrap().record_path();
            let logged = || {
                mark_known(&[LoggedSession {
                    worktree: s.wt.clone(),
                    repo: s.repo.clone(),
                    container,
                }]);
            };
            let whole = std::fs::read(&record).unwrap();
            if !container {
                logged();
                assert_eq!(std::fs::read(&record).unwrap(), whole, "readable: kept");
            }
            // As after a restart.
            known().remove(&session_key(&s.wt));
            std::fs::write(&record, "").unwrap();
            let status = run_git_raw(Some(&s.wt), &["status"], TEST_GIT_HANG_GUARD).await;
            assert_eq!(refusal_text(status), UNLINKED, "control: {container}");
            logged();
            assert_eq!(hardened(&s.wt, &["status"]).await.code, 0);
            assert_eq!(is_container(&s.wt), container);
            known().remove(&session_key(&s.wt));
            assert_eq!(is_container(&s.wt), container, "on disk too");
            if !container {
                unmark(&s.wt);
                logged();
                assert!(
                    !record.exists(),
                    "a host session without a record gets none"
                );
            }
        }
    }

    /// A kept host session whose record can't be read stays one through its Resume.
    #[tokio::test]
    async fn an_unreadable_record_without_its_folder_is_written_anew_too() {
        let s = Session::new().await;
        unmark(&s.wt);
        session_made(&s.wt, &s.repo);
        // The repository still lists it, so a look would find a git folder.
        std::fs::remove_dir_all(&s.wt).unwrap();
        let record = SessionFolder::of(Path::new(&s.wt)).unwrap().record_path();
        std::fs::write(&record, "").unwrap();
        // As after a restart.
        known().remove(&session_key(&s.wt));
        assert!(is_container(&s.wt), "control");
        let logged = |repo: &str| {
            mark_known(&[LoggedSession {
                worktree: s.wt.clone(),
                repo: repo.into(),
                container: false,
            }]);
        };
        logged(&s.repo);
        let on_disk = std::fs::read(&record).unwrap();
        let on_disk: Record = serde_json::from_slice(&on_disk).unwrap();
        assert!(!on_disk.container);
        assert_eq!(on_disk.repo.as_deref(), Some(s.repo.as_str()));
        assert_eq!(on_disk.git_folder, None, "its repository wasn't asked");
        known().remove(&session_key(&s.wt));
        let state = AppState::default();
        resume_session_worktree(&state, &s.repo, &s.wt, "s")
            .await
            .unwrap();
        s.took();
        assert!(!is_container(&s.wt));
        assert!(names_worktree(&recorded(&s.wt).unwrap(), &s.wt));
        let (_, argvs) = spawned(hardened(&s.wt, &["status"])).await;
        assert_eq!(argvs, [["status"]], "as git runs today");
    }

    /// What the app's own prune leaves of a session, at every place its `.git` can be in.
    #[tokio::test]
    async fn a_prune_keeps_a_session_whose_pointer_is_gone() {
        let prune = ["worktree", "prune"];
        let crash = "a stop between the rename and the new pointer";
        for what in DAMAGES.into_iter().chain([crash]) {
            let s = Session::new().await;
            let entry = recorded(&s.wt).unwrap();
            let good = std::fs::read_to_string(s.file(".git")).unwrap();
            std::fs::write(s.file("unsaved.txt"), "u\n").unwrap();
            let kept = if what == crash {
                let folder = SessionFolder::of(Path::new(&s.wt)).unwrap();
                std::fs::remove_file(s.file(".git")).unwrap();
                std::fs::create_dir(s.file(".git")).unwrap();
                folder.set_aside(&s.file(".git")).unwrap();
                1
            } else {
                damage(&s, what).await;
                usize::from(DAMAGES[..3].contains(&what))
            };
            assert_eq!(hardened(&s.repo, &prune).await.code, 0);
            assert!(entry.is_dir(), "{what}: the entry stays");
            let now = std::fs::read_to_string(s.file(".git"));
            assert_eq!(now.ok(), Some(good), "{what}");
            assert_eq!(kept_aside(&s.wt).len(), kept, "{what}");
            // The page keeps the sessions of this list.
            let listed = git_worktree_list(s.repo.clone()).await.unwrap();
            let wt = canonical_wt_path(&s.wt);
            let mut listed = listed.iter().map(|w| canonical_wt_path(&w.path));
            assert!(listed.any(|path| path == wt), "{what}");
            let status = hardened(&s.wt, &["status", "--porcelain"]).await;
            let status = status.stdout_lossy();
            assert!(status.contains("?? unsaved.txt"), "{what}: {status}");
            s.ran_nothing(what);

            // git alone.
            std::fs::remove_file(s.file(".git")).unwrap();
            ok(&s.repo, &prune).await;
            assert!(!entry.exists(), "control: {what}");
        }
    }

    /// Only a container session's own folder, and only with its own repository's entry.
    #[tokio::test]
    async fn a_prune_repairs_nothing_else() {
        let prune = ["worktree", "prune"];
        let host = Session::new().await;
        unmark(&host.wt);
        session_made(&host.wt, &host.repo);
        let entry = recorded(&host.wt).unwrap();
        std::fs::remove_file(host.file(".git")).unwrap();
        assert_eq!(hardened(&host.repo, &prune).await.code, 0);
        assert!(!entry.exists(), "a host session's goes, as before");
        assert!(!host.file(".git").exists());

        // A copy of the repository lists the same folder.
        let s = Session::new().await;
        let good = std::fs::read_to_string(s.file(".git")).unwrap();
        let copy = s.outer.path().join("copy");
        let same = copy
            .join(".git/worktrees")
            .join(recorded(&s.wt).unwrap().file_name().unwrap());
        ok(
            &s.repo,
            &["clone", "-q", "--no-local", ".", &copy.to_string_lossy()],
        )
        .await;
        std::fs::create_dir_all(&same).unwrap();
        for file in ["gitdir", "commondir", "HEAD"] {
            std::fs::copy(recorded(&s.wt).unwrap().join(file), same.join(file)).unwrap();
        }
        std::fs::remove_file(s.file(".git")).unwrap();
        assert_eq!(hardened(&copy.to_string_lossy(), &prune).await.code, 0);
        assert_eq!(std::fs::read_to_string(s.file(".git")).unwrap(), good);

        // A repository that moved, before any repair of its links.
        let moved = s.outer.path().join("moved").to_string_lossy().into_owned();
        std::fs::rename(&s.repo, &moved).unwrap();
        std::fs::remove_file(s.file(".git")).unwrap();
        assert_eq!(hardened(&moved, &prune).await.code, 0);
        repair_worktrees(&AppState::default(), &moved)
            .await
            .unwrap();
        assert_eq!(hardened(&s.wt, &["status"]).await.code, 0);

        // A repair that fails stops nothing: git keeps what has something at `.git`.
        let entry = recorded(&s.wt).unwrap();
        let other = OwnBase::new();
        std::fs::create_dir_all(other.records()).unwrap();
        std::fs::write(replaced_dir(&base_dir().unwrap()), "").unwrap();
        let wt = other.session("c1");
        ok(&moved, &["worktree", "add", "-q", "--detach", "-f", &wt]).await;
        known_container(&wt, &moved);
        let own = recorded(&wt).unwrap();
        std::fs::remove_file(Path::new(&wt).join(".git")).unwrap();
        std::fs::create_dir(Path::new(&wt).join(".git")).unwrap();
        assert_eq!(hardened(&moved, &prune).await.code, 0);
        assert!(Path::new(&wt).join(".git").is_dir(), "not set aside");
        assert!(own.is_dir() && entry.is_dir());
        unmark(&wt);
    }

    fn meanwhile(step: Step, act: impl FnOnce() + 'static) {
        MEANWHILE.set(Some((step, Box::new(act))));
    }

    /// Two processes at one record: a start that goes through stays on disk, whatever an
    /// older read is written back afterwards.
    #[test]
    fn no_writer_takes_another_ones_mark_away() {
        let base = OwnBase::new();
        let wt = base.session("d1");
        base.link("repo", &wt);
        let repo = base.repo("repo");
        session_made(&wt, &repo);
        let folder = SessionFolder::of(Path::new(&wt)).unwrap();
        let on_disk = {
            let path = folder.record_path();
            move || serde_json::from_slice::<Record>(&std::fs::read(&path).unwrap()).unwrap()
        };
        let key = folder.key.clone();
        let written = on_disk();
        assert!(!written.container);

        // The other process starts a container right after this one's read.
        let result = std::rc::Rc::new(std::cell::Cell::new(None));
        let (its, its_wt, its_key) = (result.clone(), wt.clone(), key.clone());
        meanwhile(Step::RecordRead, move || {
            let start = prepare_workspace(&its_wt).map(|_| ());
            its.set(Some(start.map_err(|e| e.to_string())));
            // Its memory isn't this process's.
            known().remove(&its_key);
        });
        session_made(&wt, "/elsewhere");
        let start = result.take().expect("the other process ran");
        let lead = "The container didn't start: GitDesktop couldn't save its record of this \
                    session. Check that its data folder is writable, then try again. (another \
                    GitDesktop process is using the record";
        let refused = start.expect_err("the start waits, then refuses");
        assert!(refused.starts_with(lead), "{refused}");
        assert!(!on_disk().container);
        assert!(started(&wt), "control: the record is free again");
        assert!(on_disk().container);

        // One whose lock ran out writes all the same.
        unmark(&wt);
        session_made(&wt, &repo);
        let path = folder.record_path();
        meanwhile(Step::RecordRead, move || {
            let marked = Record {
                container: true,
                ..written
            };
            std::fs::write(&path, serde_json::to_vec(&marked).unwrap()).unwrap();
        });
        session_made(&wt, "/elsewhere");
        assert!(on_disk().container, "the mark on disk stays");
        assert_eq!(on_disk().repo.as_deref(), Some("/elsewhere"));
        known().remove(&key);
        assert!(is_container(&wt));
        unmark(&wt);
    }

    /// A writer that can't have the lock keeps its mark in this process and writes nothing.
    #[test]
    fn a_record_in_use_isnt_written() {
        let base = OwnBase::new();
        let wt = base.session("d2");
        base.link("repo", &wt);
        let repo = base.repo("repo");
        session_made(&wt, &repo);
        let folder = SessionFolder::of(Path::new(&wt)).unwrap();
        let before = std::fs::read(folder.record_path()).unwrap();
        let held = folder.lock();
        assert!(held.acquired());
        known_container(&wt, &repo);
        assert!(is_container(&wt));
        assert!(!started(&wt));
        assert_eq!(std::fs::read(folder.record_path()).unwrap(), before);
        drop(held);
        assert!(started(&wt), "control");
        unmark(&wt);
        assert!(!is_container(&wt));
    }

    /// `.git` is moved out, then the new pointer can't be written.
    #[test]
    fn what_was_set_aside_comes_back_when_the_pointer_isnt_written() {
        let base = OwnBase::new();
        let wt = base.session("d3");
        base.link("repo", &wt);
        session_made(&wt, &base.repo("repo"));
        let pointer = Path::new(&wt).join(".git");
        std::fs::write(&pointer, "the agent's notes\n").unwrap();
        let there = pointer.clone();
        meanwhile(Step::PointerCleared, move || {
            std::fs::write(&there, "in the way\n").unwrap();
        });
        assert!(matches!(mark(&wt), Ok(Start::NotRestored(_))));
        let now = std::fs::read_to_string(&pointer).unwrap();
        assert_eq!(now, "the agent's notes\n", "back in its place");
        assert!(kept_aside(&wt).is_empty());
        assert!(!is_container(&wt));
        assert!(started(&wt), "control");
        assert_eq!(kept_aside(&wt).len(), 1);
        unmark(&wt);
    }

    /// Something in a test container swaps `.git` again before the start goes on.
    #[test]
    fn a_pointer_that_changes_again_stops_the_start() {
        let base = OwnBase::new();
        let wt = base.session("d4");
        base.link("repo", &wt);
        session_made(&wt, &base.repo("repo"));
        let pointer = Path::new(&wt).join(".git");
        meanwhile(Step::PointerBack, move || {
            std::fs::write(&pointer, "gitdir: elsewhere\n").unwrap();
        });
        match mark(&wt) {
            Ok(Start::NotRestored(e)) => assert!(e.to_string().contains("changed again"), "{e}"),
            _ => panic!("the start went on"),
        }
        assert!(!is_container(&wt), "nothing was recorded");
        assert!(started(&wt), "control");
        unmark(&wt);
    }

    /// A folder out of reach isn't gone: git would drop its entry, and nothing here may
    /// take that for a removal.
    #[test]
    fn a_folder_out_of_reach_isnt_a_missing_one() {
        let base = OwnBase::new();
        let wt = base.session("d5");
        base.link("repo", &wt);
        known_container(&wt, &base.repo("repo"));
        let parent = Path::new(&wt).parent().unwrap().to_path_buf();
        cut_off(&parent);
        assert!(!is_gone(Path::new(&wt)));
        assert!(matches!(
            restore_pointer(&wt, Replaced::SetAside),
            Err(AppError::Io(_))
        ));
        restore_reach(&parent);
        assert!(is_gone(Path::new(&wt)), "control");
        assert!(restore_pointer(&wt, Replaced::SetAside).is_ok());

        // The records themselves: every session counts as a container's.
        let host = base.session("d6");
        assert!(!is_container(&host));
        cut_off(&base.records());
        assert!(is_container(&host));
        restore_reach(&base.records());
        assert!(!is_container(&host));
        unmark(&wt);
    }

    /// A folder that is gone fails as it does for any repository.
    #[tokio::test]
    async fn a_recorded_folder_that_is_gone_fails_the_spawn() {
        let base = OwnBase::new();
        let wt = base.session("b3");
        known_container(&wt, "/nowhere");
        let status = ["status"];
        assert!(container_call(Some(&wt), &status, &[]).is_err(), "control");
        std::fs::remove_dir(&wt).unwrap();
        assert!(container_call(Some(&wt), &status, &[]).unwrap().is_none());
        let gone = |path: String| async move {
            refusal_text(run_git_raw(Some(&path), &["status"], TEST_GIT_HANG_GUARD).await)
        };
        let ordinary = base.repo("gone");
        assert_eq!(gone(wt.clone()).await, gone(ordinary).await);
        unmark(&wt);
    }

    /// A submodule the user's sparse checkout leaves out isn't a deleted one.
    #[tokio::test]
    async fn a_save_keeps_a_submodule_the_checkout_leaves_out() {
        let s = Session::new().await;
        s.nest("vendor/x").await;
        let before = ok(&s.wt, &["rev-parse", "HEAD:vendor/x"]).await;
        ok(&s.wt, &["update-index", "--skip-worktree", "vendor/x"]).await;
        std::fs::remove_dir_all(s.file("vendor")).unwrap();
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();

        let copy = s.outer.path().join("index");
        std::fs::copy(recorded(&s.wt).unwrap().join("index"), &copy).unwrap();
        let copy = copy.to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", copy.as_str())];
        let guard = TEST_GIT_HANG_GUARD;
        let update = ["update-index", "--add", "--remove", "-z", "--stdin"];
        run_git_spawn(Some(&s.wt), &update, Some(&b"vendor/x\0"[..]), &env, guard)
            .await
            .unwrap();
        let list = ["ls-files", "vendor/x"];
        let listed = run_git_spawn(Some(&s.wt), &list, None, &env, guard).await;
        assert_eq!(listed.unwrap().stdout_lossy(), "", "control: dropped");

        let state = AppState::default();
        let commit = worktree_commit_all(&state, &s.wt, "turn", None)
            .await
            .unwrap();
        assert!(commit.is_some());
        assert_eq!(ok(&s.wt, &["rev-parse", "HEAD:vendor/x"]).await, before);
        assert_eq!(ok(&s.wt, &["show", "HEAD:b.txt"]).await, "b2");
    }

    /// A tracked link under an ignored folder: git reports the folder for the exclusion.
    #[tokio::test]
    async fn a_link_in_an_ignored_folder_does_not_stop_a_save() {
        let s = Session::new().await;
        let state = AppState::default();
        let nested = s.nest("vendor/x").await;
        let head = move_nested(&nested).await;
        std::fs::write(s.file(".gitignore"), "/vendor\n").unwrap();
        s.took();
        let excluded = [
            "add",
            "-A",
            "--dry-run",
            "--",
            ":(top)",
            ":(top,exclude,literal)vendor/x",
        ];
        let refused = plain(&s.wt, &excluded).await;
        println!(
            "control, git's exit {}: {}",
            refused.code,
            refused.stderr.trim()
        );
        assert_eq!(refused.code, 1);
        assert!(named_only_ignored_paths(&refused));
        s.took();
        let commit = worktree_commit_all(&state, &s.wt, "turn", None)
            .await
            .unwrap();
        assert!(commit.is_some());
        s.ran_nothing("a save beside an ignored link");
        assert_eq!(ok(&s.wt, &["rev-parse", "HEAD:vendor/x"]).await, head);
        assert_eq!(ok(&s.wt, &["show", "HEAD:.gitignore"]).await, "/vendor");

        // The user's own setting would turn a file that can't be added into the same exit.
        s.setting("[add]\n\tignoreErrors = true\n");
        #[cfg(windows)]
        let held = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::write(s.file("b.txt"), "b3\n").unwrap();
            let mut alone = std::fs::OpenOptions::new();
            alone
                .read(true)
                .share_mode(0)
                .open(s.file("b.txt"))
                .unwrap()
        };
        #[cfg(unix)]
        {
            std::fs::remove_file(s.file("b.txt")).unwrap();
            let made = std::process::Command::new("mkfifo")
                .arg(s.file("b.txt"))
                .status();
            assert!(made.unwrap().success());
        }
        let own = plain(
            &s.wt,
            &excluded.map(|word| if word == "--dry-run" { "-v" } else { word }),
        )
        .await;
        println!("control, a file that can't be added: {}", own.stderr.trim());
        assert_eq!(own.code, 1, "with the user's setting");
        s.took();
        let out = hardened(&s.wt, &["add", "-A"]).await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        #[cfg(windows)]
        drop(held);
        #[cfg(unix)]
        std::fs::remove_file(s.file("b.txt")).unwrap();
        std::fs::write(s.file("b.txt"), "b3\n").unwrap();

        // A new file outside a sparse checkout is left out, which stays a failure.
        ok(&s.wt, &["config", "core.sparseCheckout", "true"]).await;
        let info = recorded(&s.wt).unwrap().join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("sparse-checkout"), "/*\n!/out/\n").unwrap();
        std::fs::create_dir(s.file("out")).unwrap();
        std::fs::write(s.file("out/new.txt"), "n\n").unwrap();
        let quiet = ["-c", "core.fsmonitor=false", "-c", "filter.z.clean=cat"];
        let own = plain(&s.wt, &[&quiet[..], &["add", "-A", "--dry-run"]].concat()).await;
        println!(
            "control, git's own add -A, exit {}: {}",
            own.code,
            own.stderr.trim()
        );
        s.took();
        let out = hardened(&s.wt, &["add", "-A"]).await;
        assert_eq!((own.code, out.code), (1, 1), "{}", out.stderr);
    }

    #[tokio::test]
    async fn a_pointer_is_restored_only_where_the_repository_names_the_folder() {
        let s = Session::new().await;
        let git_folder = recorded(&s.wt).unwrap();
        let pointer = s.file(".git");
        let good = std::fs::read_to_string(&pointer).unwrap();
        let bad = "gitdir: elsewhere\n";
        let restored = |path: &Path| {
            restore_pointer(&path.to_string_lossy(), Replaced::Delete).unwrap();
            std::fs::read_to_string(&pointer).unwrap()
        };
        let wt = Path::new(&s.wt);
        std::fs::write(&pointer, bad).unwrap();
        let back = std::fs::read(git_folder.join("gitdir")).unwrap();
        std::fs::write(git_folder.join("gitdir"), "/some/other/.git\n").unwrap();
        assert_eq!(restored(wt), bad, "the git folder names another worktree");
        std::fs::write(git_folder.join("gitdir"), back).unwrap();
        std::fs::create_dir(s.file("sub")).unwrap();
        assert_eq!(restored(&s.file("sub")), bad, "asked about a subfolder");
        assert_eq!(restored(wt), good, "control: the same damage");
    }

    /// A file held open without sharing can't be deleted.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_failed_repair_keeps_the_session() {
        use std::os::windows::fs::OpenOptionsExt;
        let s = Session::new().await;
        std::fs::remove_file(s.file(".git")).unwrap();
        std::fs::create_dir(s.file(".git")).unwrap();
        std::fs::write(s.file(".git/held"), "").unwrap();
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(s.file(".git/held"))
            .unwrap();
        let refused = discard(&s, true).await.expect_err("a held file");
        println!("control, a held file: {refused}");
        assert!(
            refused.to_string().contains("(os error 32)"),
            "the file system's own error: {refused}"
        );
        assert!(s.file("a.txt").exists());
        ok(&s.repo, &["rev-parse", "--verify", "-q", "refs/heads/s"]).await;
        drop(held);
        discard(&s, true).await.expect("the next try works");
        assert!(!Path::new(&s.wt).exists());
    }

    const RECURSION: &str = "[submodule]\n\trecurse = true\n[fetch]\n\trecurseSubmodules = true\n\
                             [push]\n\trecurseSubmodules = on-demand\n\
                             [protocol \"file\"]\n\tallow = always\n";

    /// The user's settings ask for submodule recursion, which a hard reset's `read-tree`
    /// follows into a link.
    #[tokio::test]
    async fn a_reset_never_recurses_into_a_link() {
        let s = Session::new().await;
        s.setting(RECURSION);
        s.setting("[submodule \"vendor/x\"]\n\tactive = true\n\turl = ./x\n");
        let nested = s.nest("vendor/x").await;
        let before = ok(&s.wt, &["rev-parse", "HEAD^{tree}"]).await;
        move_nested(&nested).await;
        for args in [&["add", "-A"][..], &["commit", "-m", "moved"]] {
            assert_eq!(hardened(&s.wt, args).await.code, 0);
        }
        s.took();
        let reset = ["read-tree", "-u", "--reset", &before];
        let out = hardened(&s.wt, &reset).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
        s.ran_nothing("read-tree -u --reset");
        assert!(Path::new(&nested).join(".git").is_dir());
        let after = ok(&s.wt, &["rev-parse", "HEAD^{tree}"]).await;
        assert_eq!(
            hardened(&s.wt, &["read-tree", "--reset", &after])
                .await
                .code,
            0
        );
        plain(&s.wt, &reset).await;
        s.control("read-tree -u --reset with submodule.recurse");
    }

    /// The index holds no link, and an ignored repository stands where the repository's
    /// own submodule was.
    #[tokio::test]
    async fn a_fetch_never_recurses_into_an_unlisted_repository() {
        let s = Session::new().await;
        s.setting(RECURSION);
        let place = |name: &str| s.outer.path().join(name).to_string_lossy().into_owned();
        let (sub, up) = (place("sub"), place("up"));
        std::fs::create_dir(&sub).unwrap();
        ok(&sub, &["init", "-q", "-b", "main"]).await;
        append(&Path::new(&sub).join(".git/config"), SETTINGS);
        ok(&sub, &["commit", "-q", "--allow-empty", "-m", "one"]).await;
        let outer = s.outer.path().to_string_lossy().into_owned();
        ok(&outer, &["clone", "-q", &s.repo, &up]).await;
        let up_config = Path::new(&up).join(".git/config");
        append(&up_config, SETTINGS);
        append(&up_config, RECURSION);
        let file = ["-c", "protocol.file.allow=always"];
        let add = [&file[..], &["submodule", "--quiet", "add", &sub, "vendor"]].concat();
        ok(&up, &add).await;
        ok(&up, &["commit", "-q", "-m", "submodule"]).await;
        let url = git_text(&sub);
        s.setting(&format!(
            "[remote \"origin\"]\n\turl = \"{}\"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\
             [submodule \"vendor\"]\n\tactive = true\n\turl = \"{url}\"\n",
            git_text(&up)
        ));
        ok(&s.wt, &["fetch", "-q", "--no-recurse-submodules", "origin"]).await;
        std::fs::write(s.file(".gitignore"), "/vendor\n").unwrap();
        // git looks for moved submodules only while the folder names one.
        let named = "[submodule \"vendor\"]\n\tpath = vendor\n\turl = ./x\n";
        std::fs::write(s.file(".gitmodules"), named).unwrap();
        ok(&s.wt, &["add", "-A"]).await;
        ok(&s.wt, &["commit", "-q", "-m", "ignored"]).await;
        let nested = s.file("vendor").to_string_lossy().into_owned();
        ok(&outer, &["clone", "-q", &sub, &nested]).await;
        let upload = mark_command(&s.marker, "uploadpack");
        append(
            &Path::new(&nested).join(".git/config"),
            &format!("[remote \"origin\"]\n\tuploadpack = \"{upload}; git-upload-pack\"\n"),
        );
        append(&Path::new(&nested).join(".git/config"), RECURSION);
        s.took();
        for hardening in [true, false] {
            let vendor = format!("{up}/vendor");
            append(&Path::new(&sub).join("f"), "x\n");
            ok(&sub, &["add", "-A"]).await;
            ok(&sub, &["commit", "-q", "-m", "more"]).await;
            let pull = [&file[..], &["pull", "-q", "origin", "main"]].concat();
            ok(&vendor, &pull).await;
            ok(&up, &["add", "vendor"]).await;
            ok(&up, &["commit", "-q", "-m", "bump"]).await;
            let fetch = ["fetch", "origin"];
            if hardening {
                let out = hardened(&s.wt, &fetch).await;
                assert_eq!(out.code, 0, "{}", out.stderr);
                s.ran_nothing("fetch");
            } else {
                plain(&s.wt, &fetch).await;
                s.control("fetch beside an unlisted repository");
            }
        }
    }

    /// The hooks dialog reads and writes the user's own hooks folder, never the empty one
    /// that every container session's git runs with.
    #[tokio::test]
    async fn the_hooks_dialog_never_reaches_the_empty_hooks_folder() {
        let base = OwnBase::new();
        let s = Session::new().await;
        let empty = no_hooks_dir(&base_dir().unwrap());
        let body = format!("#!/bin/sh\n{}\n", mark_command(&s.marker, "written"));
        let write = |name: &str| {
            crate::hooks::git_hook_write(s.wt.clone(), name.into(), body.clone(), None)
        };
        write("pre-commit").await.unwrap();
        assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);
        let own = Path::new(&s.repo).join(".git/hooks/pre-commit");
        assert_eq!(std::fs::read_to_string(own).unwrap(), body);
        s.setting("[core]\n\thooksPath = team-hooks\n");
        write("commit-msg").await.unwrap();
        assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);
        assert!(s.file("team-hooks/commit-msg").is_file());

        let commit = ["commit", "--allow-empty", "-m", "x"];
        assert_eq!(hardened(&s.wt, &commit).await.code, 0);
        s.ran_nothing("commit after a hook was written");
        write_executable(&empty.join("pre-commit"), &body);
        let (refused, argvs) =
            spawned(run_git_raw(Some(&s.wt), &commit, TEST_GIT_HANG_GUARD)).await;
        let text = refusal_text(refused);
        let folder = git_text(&empty.to_string_lossy());
        assert_eq!(
            text,
            format!(
                "Git didn't run: GitDesktop keeps this folder empty so that no hook runs on a \
                 container session's work, and it isn't empty. Delete what is in it, then try \
                 again: {folder}"
            )
        );
        assert!(argvs.iter().all(|argv| argv != &commit), "{argvs:?}");
        s.ran_nothing("commit with a hook in the empty folder");
        assert_eq!(hardened(&s.wt, &["rev-parse", "HEAD"]).await.code, 0);
        std::fs::remove_file(empty.join("pre-commit")).unwrap();
        assert_eq!(hardened(&s.wt, &commit).await.code, 0);

        let refused =
            crate::hooks::git_run_hook_manager(s.wt.clone(), "pre-commit".into(), "install".into())
                .await;
        assert_eq!(
            refused.unwrap_err().to_string(),
            "pre-commit can't run in a container session's folder, because the agent can edit \
             its settings there. Run it in the main checkout."
        );
        drop(s);
        drop(base);
    }

    /// Whether `link` could be made a symlink to the folder beside it: Windows asks for a
    /// privilege or developer mode.
    fn symlink_beside(target: &str, link: &Path) -> bool {
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, link);
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(target, link);
        if let Err(e) = &made {
            println!("skipped: no symlink here: {e}");
        }
        made.is_ok()
    }

    #[tokio::test]
    async fn a_link_behind_a_symlink_no_longer_stops_every_save() {
        let s = Session::new().await;
        let state = AppState::default();
        s.nest("vendor/x").await;
        let still = s.nest("lib/y").await;
        let head = move_nested(&still).await;
        s.took();
        std::fs::rename(s.file("vendor"), s.file("other")).unwrap();
        if !symlink_beside("other", &s.file("vendor")) {
            return;
        }
        let excluded = [
            "add",
            "-A",
            "--",
            ":(top)",
            ":(top,exclude,literal)vendor/x",
        ];
        let quiet = ["-c", "core.fsmonitor=false", "-c", "filter.z.clean=cat"];
        let refused = plain(&s.wt, &[&quiet[..], &excluded].concat()).await;
        println!("control, git alone excluding it: {}", refused.stderr.trim());
        assert_eq!(refused.code, 128);
        s.took();

        let commit = worktree_commit_all(&state, &s.wt, "moved", None)
            .await
            .unwrap();
        assert!(commit.is_some());
        s.ran_nothing("a save with a link behind a symlink");
        let tree = ok(&s.wt, &["ls-tree", "-r", "HEAD"]).await;
        assert!(
            tree.contains(&format!("160000 commit {head}\tlib/y")),
            "{tree}"
        );
        assert!(!tree.contains("\tvendor/x"), "{tree}");
        assert!(
            tree.contains("120000 blob") && tree.contains("\tvendor"),
            "{tree}"
        );
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        let next = worktree_commit_all(&state, &s.wt, "next", None)
            .await
            .unwrap();
        assert!(next.is_some(), "the next save works too");
    }

    /// The spawned git words, without the leading `-c` pairs.
    fn words(argvs: &[Vec<String>]) -> Vec<String> {
        argvs
            .iter()
            .map(|argv| {
                let args: Vec<&str> = argv.iter().map(String::as_str).collect();
                args[subcommand_index(&args).unwrap()].to_string()
            })
            .collect()
    }

    #[tokio::test]
    async fn a_commits_staged_check_reads_the_whole_tree() {
        let s = Session::new().await;
        s.nest("vendor/x").await;
        s.setting("[diff]\n\trelative = true\n");
        std::fs::create_dir(s.file("deep")).unwrap();
        let deep = s.file("deep").to_string_lossy().into_owned();
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        ok(&s.wt, &["add", "b.txt"]).await;
        let staged = plain(&deep, &["diff", "--cached", "--quiet"]).await;
        assert_eq!(staged.code, 0, "control: nothing staged, seen from there");
        let commit = ["commit", "-m", "from a subfolder"];
        assert_eq!(hardened(&deep, &commit).await.code, 0);
        assert_eq!(ok(&s.wt, &["show", "HEAD:b.txt"]).await, "b2");

        // A staged check that fails is the answer, and no commit follows it.
        let tree = ok(&s.wt, &["rev-parse", "HEAD^{tree}"]).await;
        let object = format!(".git/objects/{}/{}", &tree[..2], &tree[2..]);
        std::fs::remove_file(Path::new(&s.repo).join(object)).unwrap();
        let (out, argvs) = spawned(hardened(&s.wt, &commit)).await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert_eq!(words(&argvs), ["ls-files", "diff"]);
    }

    /// Links that can't be read are never "none".
    #[tokio::test]
    async fn unreadable_links_stop_the_command() {
        let s = Session::new().await;
        let head = ok(&s.wt, &["rev-parse", "HEAD"]).await;
        let entry = [format!("160000 {head}\t").as_bytes(), b"od\xff\0"].concat();
        let info = ["update-index", "-z", "--index-info"];
        let listed = run_git_spawn(Some(&s.wt), &info, Some(&entry), &[], TEST_GIT_HANG_GUARD);
        let listed = listed.await.unwrap();
        assert_eq!(listed.code, 0, "{}", listed.stderr);
        for args in [
            &["add", "-A"][..],
            &["stash", "push"],
            &["commit", "-m", "x"],
        ] {
            let (refused, argvs) =
                spawned(run_git_raw(Some(&s.wt), args, TEST_GIT_HANG_GUARD)).await;
            assert_eq!(refusal_text(refused), UNREADABLE_LINKS, "{args:?}");
            assert_eq!(words(&argvs), ["ls-files"], "{args:?}");
        }
        assert_eq!(
            UNREADABLE_LINKS,
            "Git didn't run: GitDesktop couldn't check this container session's folder for \
             other repositories inside it."
        );
        let index = recorded(&s.wt).unwrap().join("index");
        std::fs::write(index, "not an index").unwrap();
        let add = ["add", "-A"];
        let (failed, argvs) = spawned(run_git_raw(Some(&s.wt), &add, TEST_GIT_HANG_GUARD)).await;
        assert!(matches!(failed, Err(AppError::Git { code: 128, .. })));
        assert_eq!(words(&argvs), ["ls-files"], "a failed read");
    }

    #[tokio::test]
    async fn unreadable_hook_settings_stop_the_command() {
        let s = Session::new().await;
        s.setting("[broken\n");
        let commit = ["commit", "--allow-empty", "-m", "x"];
        let (failed, argvs) = spawned(run_git_raw(Some(&s.wt), &commit, TEST_GIT_HANG_GUARD)).await;
        assert!(matches!(failed, Err(AppError::Git { code: 128, .. })));
        assert_eq!(words(&argvs), ["config"]);
    }

    /// A user's own required filter fails the add; the links stay as they were.
    #[tokio::test]
    async fn a_failed_add_is_the_answer_and_moves_no_link() {
        let s = Session::new().await;
        let nested = s.nest("vendor/x").await;
        let before = ok(&s.wt, &["rev-parse", "HEAD:vendor/x"]).await;
        move_nested(&nested).await;
        s.took();
        s.setting("[filter \"must\"]\n\tclean = false\n\trequired = true\n");
        std::fs::write(s.file(".gitattributes"), "b.txt filter=must\n").unwrap();
        std::fs::write(s.file("b.txt"), "b2\n").unwrap();
        let (out, argvs) = spawned(hardened(&s.wt, &["add", "-A"])).await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert_eq!(words(&argvs), ["ls-files", "config", "add"]);
        let listed = ok(&s.wt, &["ls-files", "--stage", "vendor/x"]).await;
        assert!(listed.contains(&before), "{listed}");
    }

    /// Run in one session's folder that holds a link, a `worktree` command that names
    /// another's is a plain write, not an unmeasured command.
    #[tokio::test]
    async fn a_worktree_command_in_one_session_can_name_another() {
        let (s, other) = (Session::new().await, Session::new().await);
        s.nest("vendor/x").await;
        let lock = ["worktree", "lock", other.wt.as_str()];
        let call = container_call(Some(&s.wt), &lock, &[]).unwrap().unwrap();
        assert_eq!(call.rule, Rule::Write);
        assert!(call.root.is_some(), "pinned to the folder it runs in");
        assert_eq!(rule_of("worktree", &lock[1..]), Rule::Unmeasured, "control");
    }

    #[tokio::test]
    async fn a_status_prints_no_submodule_summary() {
        let s = Session::new().await;
        s.setting("[status]\n\tsubmoduleSummary = true\n");
        let nested = s.nest("vendor/x").await;
        move_nested(&nested).await;
        s.took();
        let out = hardened(&s.wt, &["status"]).await;
        assert!(out.stdout_lossy().contains("vendor/x"));
        assert!(!out.stdout_lossy().contains("Submodule"));
        s.ran_nothing("status");
        let out = plain(&s.wt, &["status"]).await;
        let summary = "Submodules changed but not updated";
        assert!(out.stdout_lossy().contains(summary), "control");
    }

    #[test]
    fn the_subcommand_is_found_past_every_global_option() {
        assert_eq!(subcommand_index(&["status"]), Some(0));
        let args = ["-c", "a=b", "--no-optional-locks", "--git-dir", "x", "add"];
        assert_eq!(subcommand_index(&args), Some(5));
        let args = ["-C", "x", "--git-dir=y", "log"];
        assert_eq!(subcommand_index(&args), Some(3));
        assert_eq!(subcommand_index(&["--version"]), None);
        assert_eq!(subcommand_index(&["-c"]), None);
    }

    #[test]
    fn a_rule_covers_only_the_measured_form() {
        let commit = |allow_empty| Rule::Commit { allow_empty };
        for (args, rule) in [
            (&["add", "-A"][..], Rule::AddAll),
            (&["add", "-A", "--", "x"], Rule::Unmeasured),
            (&["add", "b.txt"], Rule::Unmeasured),
            (&["commit", "-m", "--allow-empty"], commit(false)),
            (&["commit", "--allow-empty", "-m", "x"], commit(true)),
            (&["commit", "-m"], Rule::Unmeasured),
            (&["commit", "--amend", "-m", "x"], Rule::Unmeasured),
            (&["reset", "--soft", "HEAD"], Rule::Write),
            (&["reset", "--hard"], Rule::Unmeasured),
            (&["worktree", "prune"], Rule::Unmeasured),
            (&["submodule", "status"], Rule::Unmeasured),
            (&["diff-files"], Rule::Compare),
            (&["blame", "x"], Rule::Read),
            (&["write-tree"], Rule::Write),
        ] {
            assert_eq!(rule_of(args[0], &args[1..]), rule, "{args:?}");
        }
    }

    #[test]
    fn the_callers_own_submodule_flag_is_replaced_before_the_paths() {
        let none = "--ignore-submodules=none";
        let tail = ["status", none, "--ignore-submodules", "-z", "--", none];
        let want = ["status", "--ignore-submodules=dirty", "-z", "--", none];
        assert_eq!(ignoring_nested_changes(&tail), want);
    }

    /// A git child spawned past `git_call` would skip the hardening.
    #[test]
    fn only_the_runner_and_this_module_spawn_git_directly() {
        fn scan(folder: &Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    scan(&path, found);
                } else if std::fs::read(&path)
                    .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).contains("run_git_spawn("))
                {
                    found.push(path.file_name().unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let mut found = Vec::new();
        scan(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut found,
        );
        found.sort();
        assert_eq!(found, ["container_worktree.rs", "runner.rs"]);
    }
}
