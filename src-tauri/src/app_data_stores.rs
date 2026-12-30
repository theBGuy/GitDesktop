//! The app-data store files: who registers their plugin, what happens to them at quit, how a
//! damaged one is replaced, and how the user's own records are saved.
//!
//! tauri-plugin-store saves every open store from memory over its file as the app exits. A store
//! whose first load failed, or whose file another process wrote later, would be wiped that way.
//! So [`register`] puts a guard ahead of the plugin that closes every open store first. It saves
//! only a store whose file is empty or damaged while its memory holds values.
//!
//! A damaged file is moved to `<name>.damaged` and replaced in one step ([`act`]), by the guard
//! or by [`app_store_set_aside`]. A settings.json that is missing beside such a kept file was lost,
//! not never written ([`newest_kept`]): the step marks it and the MCP recipes refuse.
//!
//! The plugin's save empties the file and then fills it. The stores in [`SAVED_WHOLE`] hold
//! records that exist nowhere else, so the page saves them with [`app_store_save`]: a new file,
//! renamed over the old one. The page hands their damaged and missing files to the step only with
//! the store's lock in hand, if it got it. When the memory stands in for a lost local-prs.json, it
//! does so without the approvals ([`drop_approvals`]).
//!
//! Known limits:
//! - A change set in memory whose save hasn't run at the quit is lost, unless a repair at the quit
//!   writes it. Of [`SAVED_WHOLE`], a save that is running then is waited for.
//! - At a quit the memory can hold a change whose save has just been refused; a repair writes it.
//! - A damaged store file that is a link is moved aside as the link, and the new file is a plain one.
//! - Nothing is flushed to the disk, so a power cut can still lose the last save. It can also cost
//!   a file that was just replaced its whole content: the rename can reach the disk before that.
//!   Some network drives report a full disk only when a file is closed, which isn't seen here: a
//!   cut-off file can then take the old one's place.
//! - A store in [`SAVED_WHOLE`] can't be saved in a folder that can't be written, even when the
//!   file itself can. On macOS and Linux the folder's rights alone decide, so a read-only file is
//!   replaced. Nor can one whose file is a link to nothing. A hard link to such a file keeps the
//!   old content, since a save replaces the name.
//! - A page's own `set` that runs beside the repair of a local-prs.json can be undone by it, or
//!   put an approval back into the memory, which shows it until the next re-read. The repair writes
//!   none to the file.
//! - Values that only this process's memory holds are lost at the quit when another program holds
//!   the damaged file through all five tries (the file then stays where it is), when another
//!   process writes a new file right after the move, when it fills an empty one of [`SAVED_WHOLE`]
//!   right before their save or that one can't be read then, when their save fails, and when their
//!   file is missing or can't be read, since the guard writes neither. An earlier step whose save
//!   and way back both failed leaves a missing file, unless its save left a cut-off or an
//!   empty one.
//! - Bytes that were read here are overwritten only once they are kept elsewhere, but for the next
//!   limit and for a cut-off file that another process left where a failed save is undone. Bytes
//!   another process writes at the same moment can be replaced: between the claim of the store's
//!   name and the save or the rename onto it, right before a failed save is undone, and in a
//!   zero-byte file that is filled only after it was read for the last time. When a save or a move
//!   back fails, a zero-byte store file can also be removed just as another process is about to
//!   fill it.
//! - A save that another process begins while a repair of a store in [`SAVED_WHOLE`] tries again,
//!   and that stays cut off until the last try, is replaced by that try and kept nowhere: a file
//!   that stays that way would stop every repair at a quit.
//! - Another process's save that is still filling the file when we look can end in the kept file.
//! - A crash between the move and the end of the save leaves an empty, cut-off or missing file
//!   beside the kept one ([`SAVED_WHOLE`]: never a cut-off one). A settings.json then reads as
//!   lost, but the notice can't name the kept file for an empty one, and names the cut-off bytes
//!   for the other. Any other store starts empty, and nobody is told of the first kept file.
//! - On macOS and Linux an unmounted volume leaves an ordinary folder, so its files read as missing.
//! - A pending autosave (`analytics.json`, `notifications.json`) still writes when its store's
//!   last handle drops, also over bytes that couldn't be moved.
//! - A `load` already running on a worker can land between the guard's last listing and the
//!   plugin's own save, which then saves what it just read; an empty store only if that very
//!   load failed.
//! - A store opened under a name that differs from its file's in letter case is closed at quit
//!   and never repaired.
//! - A page write whose save and reload both fail puts back its own snapshot of the memory; a
//!   mark set after that snapshot goes with it.
//!
//! The tests run over fakes of the plugin's stores. What reads the plugin itself, [`Opened`]'s
//! `open` above all, was only ever run by hand, in a small app with the real plugin.

use std::ffi::{OsStr, OsString};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, ResourceId, RunEvent, Runtime};
use tauri_plugin_store::{Store, StoreExt};

use crate::error::{AppError, AppResult};
use crate::fsops;
use crate::store_lock;

/// The top-level key of settings.json that is `true` while its values are defaults nobody has
/// looked at yet, because the file they replaced was lost.
pub(crate) const UNCHECKED: &str = "unchecked";
/// Beside [`UNCHECKED`]: where the first damaged file was kept.
pub(crate) const KEPT_AT: &str = "keptAt";

/// Another process's save empties the file and then fills it, so a file that reads as empty or
/// damaged is read again. `live/mcp_resolve.rs` holds the same two values for its async reader.
const READ_ATTEMPTS: usize = 5;
const READ_PAUSE: Duration = Duration::from_millis(40);

/// How often the guard looks for stores that opened meanwhile: first repairing, then closing only.
const REPAIR_ROUNDS: usize = 5;
const CLOSING_ROUNDS: usize = 5;

/// Never saved by the plugin too, but for a `load` that lands after the guard is done (the Known
/// limits above): its write into a file that a rename has just replaced would fill one nobody sees.
/// The page's list in `src/lib/plugin-store.ts` is tested against this line.
const SAVED_WHOLE: [&str; 2] = ["local-prs.json", "local-issues.json"];
/// Its place in [`SAVED_WHOLE`].
const LOCAL_PRS: usize = 0;

/// The place in [`SAVED_WHOLE`] of the store that `file` is, under the names the page gives a
/// cold start's (`storeName` in `src/lib/test-mode.ts`) too.
fn saved_whole(file: &OsStr) -> Option<usize> {
    let file = file.to_str()?;
    let is_cold = |start: &str| {
        let id = start.strip_prefix("coldstart-");
        id.is_some_and(|id| id.is_empty() || (id.len() > 1 && id.ends_with('-')))
    };
    let is = |store: &str| {
        let start = file.strip_suffix(store);
        start.is_some_and(|start| start.is_empty() || is_cold(start))
    };
    SAVED_WHOLE.into_iter().position(is)
}

/// Registers the store plugin with the guard ahead of it. Tauri calls plugins in registration
/// order, and a guard behind the store plugin would run after its save.
pub(crate) fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .plugin(guard())
        .plugin(tauri_plugin_store::Builder::new().build())
}

/// Whether a store file's top level says that its values are unchecked defaults.
pub(crate) fn is_marked(file: &Map<String, Value>) -> bool {
    file.get(UNCHECKED) == Some(&Value::Bool(true))
}

// ----------------------------------------------------------------- reading

/// What a store's path holds, read like the plugin reads it. It has no `Debug`: the content can
/// hold tokens.
pub(crate) enum StoreFile {
    Object(Map<String, Value>),
    /// Zero bytes. Whitespace alone is damaged, since the page tolerates only zero bytes.
    Empty,
    Damaged,
    Missing,
    Unreadable(io::Error),
}

/// Blocks for up to 160 ms while the file reads as empty, damaged or unreadable.
pub(crate) fn read_settled(path: &Path) -> StoreFile {
    settled(&Disk, path)
}

/// The file calls whose answers and moments the tests steer.
trait Files {
    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        std::fs::read(path)
    }
    fn pause(&self) {
        std::thread::sleep(READ_PAUSE);
    }
    /// Replaces an existing `to`.
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        std::fs::rename(from, to)
    }
    /// Fails when `to` exists.
    fn hard_link(&self, from: &Path, to: &Path) -> io::Result<()> {
        std::fs::hard_link(from, to)
    }
    fn metadata(&self, path: &Path) -> io::Result<std::fs::Metadata> {
        std::fs::metadata(path)
    }
    /// Never leaves a part of `bytes` at `path`.
    fn write_whole(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        fsops::atomic_overwrite(path, bytes)
    }
}

struct Disk;

impl Files for Disk {}

fn look(files: &impl Files, path: &Path) -> StoreFile {
    let bytes = match files.read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound && !is_away(path) => return StoreFile::Missing,
        Err(e) => return StoreFile::Unreadable(e),
    };
    if bytes.is_empty() {
        return StoreFile::Empty;
    }
    // The plugin's own parse, into the same `Value`s: a looser one would call a file whole that
    // the plugin refuses.
    serde_json::from_slice(&bytes).map_or(StoreFile::Damaged, StoreFile::Object)
}

/// Looks again while the file can't be read: whoever holds it may need it for a moment only.
fn look_until_readable(files: &impl Files, path: &Path) -> StoreFile {
    let mut file = look(files, path);
    for _ in 1..READ_ATTEMPTS {
        if !matches!(file, StoreFile::Unreadable(_)) {
            break;
        }
        files.pause();
        file = look(files, path);
    }
    file
}

/// Whether a path that was "not found" may only be out of reach. Windows answers the same for a
/// drive or share that is away, but then the root of the path doesn't answer either; and a link
/// on the way can be there while its target isn't. A share can refuse its root to a user whose
/// folder in it works, so a refusal counts as an answer.
pub(crate) fn is_away(path: &Path) -> bool {
    let is_refusal = |e: &io::Error| e.kind() == ErrorKind::PermissionDenied;
    let is_dead = |at: &Path| std::fs::metadata(at).is_err_and(|e| !is_refusal(&e));
    let is_link = |at: &Path| std::fs::symlink_metadata(at).is_ok_and(|file| file.is_symlink());
    let root = path.ancestors().last();
    (path.is_absolute() && root.is_some_and(is_dead))
        || path.ancestors().any(|at| is_link(at) && is_dead(at))
}

/// The newest non-empty file that was kept when the store file at `path` was moved aside. While
/// `path` itself is missing, one means that the store was lost and never replaced.
pub(crate) fn newest_kept(path: &Path) -> io::Result<Option<PathBuf>> {
    newest_kept_of(&Disk, path)
}

fn newest_kept_of(files: &impl Files, path: &Path) -> io::Result<Option<PathBuf>> {
    let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(None);
    };
    let is_gone = |e: &io::Error, at: &Path| e.kind() == ErrorKind::NotFound && !is_away(at);
    let entries = match std::fs::read_dir(folder) {
        Err(e) if is_gone(&e, folder) => return Ok(None),
        entries => entries?,
    };
    let mut newest = None;
    for entry in entries {
        let entry = entry?;
        let entry_name = entry.file_name();
        if !is_kept_name(name, &entry_name) {
            continue;
        }
        let kept = entry.path();
        let file = match files.metadata(&kept) {
            Err(e) if is_gone(&e, &kept) => continue,
            file => file?,
        };
        if file.is_file() && file.len() > 0 {
            // Of two as old as each other, the higher number is the later one.
            newest = newest.max(Some((file.modified()?, entry_name.len(), kept)));
        }
    }
    Ok(newest.map(|(_, _, kept)| kept))
}

fn settled(files: &impl Files, path: &Path) -> StoreFile {
    let mut found = [(path, look(files, path))];
    settle(files, &mut found);
    let [(_, file)] = found;
    file
}

/// Reads the unsettled files again, all of them between two pauses. The last answer stands.
fn settle(files: &impl Files, found: &mut [(&Path, StoreFile)]) {
    let is_settled = |file: &StoreFile| matches!(file, StoreFile::Object(_) | StoreFile::Missing);
    for _ in 1..READ_ATTEMPTS {
        if found.iter().all(|(_, file)| is_settled(file)) {
            return;
        }
        files.pause();
        for (path, file) in found.iter_mut().filter(|(_, file)| !is_settled(file)) {
            *file = look(files, path);
        }
    }
}

// ------------------------------------------------------------------ memory

/// An open store. No method is called under the resource table's lock.
trait Memory {
    fn keys(&self) -> Vec<String>;
    fn get(&self, key: &str) -> Option<Value>;
    /// All of one moment.
    fn entries(&self) -> Map<String, Value>;
    fn set(&self, key: &str, value: Value);
    fn delete(&self, key: &str);
    /// Not for a store in [`SAVED_WHOLE`]. The error never quotes a value.
    fn save(&self) -> Result<(), String>;
    fn close(&self);
}

impl<R: Runtime> Memory for Store<R> {
    fn keys(&self) -> Vec<String> {
        Store::keys(self)
    }
    fn get(&self, key: &str) -> Option<Value> {
        Store::get(self, key)
    }
    fn entries(&self) -> Map<String, Value> {
        Store::entries(self).into_iter().collect()
    }
    fn set(&self, key: &str, value: Value) {
        Store::set(self, key, value);
    }
    fn delete(&self, key: &str) {
        Store::delete(self, key);
    }
    /// The plugin's own save: it writes under the store's mutex, so it can't put an older
    /// snapshot over a page's save that runs meanwhile. [`ONE_WHOLE_SAVE`] does that for a store
    /// that is saved whole.
    fn save(&self) -> Result<(), String> {
        Store::save(self).map_err(save_error)
    }
    fn close(&self) {
        self.close_resource();
    }
}

/// Only an I/O error is told: the others' texts can quote a value.
fn save_error(error: tauri_plugin_store::Error) -> String {
    match error {
        tauri_plugin_store::Error::Io(e) => e.to_string(),
        _ => NOT_SAVED.into(),
    }
}

const NOT_SAVED: &str = "it couldn't be saved";

/// A store that holds only the mark holds nothing of the user's.
fn has_values(store: &impl Memory) -> bool {
    let is_value = |key: &String| key != UNCHECKED && key != KEPT_AT;
    store.keys().iter().any(is_value)
}

/// Marks the memory and answers what the two keys held. A kept path already there stays: the
/// first kept file is the one with the user's settings.
fn mark(store: &impl Memory, kept: Option<&Path>) -> [(&'static str, Option<Value>); 2] {
    let before = [UNCHECKED, KEPT_AT].map(|key| (key, store.get(key)));
    store.set(UNCHECKED, Value::Bool(true));
    if let (Some(kept), None) = (kept, &before[1].1) {
        store.set(KEPT_AT, Value::String(kept.to_string_lossy().into_owned()));
    }
    before
}

/// Undoes [`mark`].
fn unmark(store: &impl Memory, before: Option<[(&'static str, Option<Value>); 2]>) {
    for (key, value) in before.into_iter().flatten() {
        match value {
            Some(value) => store.set(key, value),
            None => store.delete(key),
        }
    }
}

/// Takes every local pull request's approval out of the memory: another window can have
/// withdrawn one as it stopped, and the file that said so is lost. A page's own `set` can run
/// beside this: only the keys that change are set, and each value is taken right before that, so
/// one is undone only when it lands between those two calls.
fn drop_approvals(store: &impl Memory) {
    for key in store.keys() {
        let Some(mut prs) = store.get(&key) else {
            continue;
        };
        if crate::local_prs::drop_approvals(&mut prs) {
            store.set(&key, prs);
        }
    }
}

// ----------------------------------------------------------- the whole save

/// One for each of [`SAVED_WHOLE`], in its order. Held from finding the store to the end of its
/// save's last try, so an older snapshot never lands over a newer one. [`ONE_AT_A_TIME`] says
/// why they are mutexes of their own.
static ONE_WHOLE_SAVE: [Mutex<()>; SAVED_WHOLE.len()] =
    [const { Mutex::new(()) }; SAVED_WHOLE.len()];

fn one_whole_save(whole: usize) -> MutexGuard<'static, ()> {
    let locked = ONE_WHOLE_SAVE[whole].lock();
    locked.unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Saves the open store `store`, one of [`SAVED_WHOLE`], as a new file that takes the old
/// one's place. After an error the old file and the memory are as they were. `rid` is the object
/// that holds the caller's change: a store that was closed and opened again lacks it.
#[tauri::command]
pub async fn app_store_save(app: AppHandle, store: String, rid: ResourceId) -> AppResult<()> {
    crate::store_lock_commands::validate_store_name(&store)?;
    let whole = whole_or_refused(&store)?;
    store_lock::locked_store_task(move || {
        tauri_plugin_store::resolve_store_path(&app, &store)
            .map_err(|_| NO_FOLDER.to_owned())
            .and_then(|path| save_found(&Disk, &path, whole, || open_store(&app, &store, rid)))
            .map_err(|cause| AppError::Command(format!("Couldn't save {store}: {cause}")))
    })
    .await
}

/// The store that is open under `name`, if it is the object `rid` too.
fn open_store<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    rid: ResourceId,
) -> Option<Arc<Store<R>>> {
    // A statement of its own ends the table's lock, which the lookup by name takes itself.
    let by_id = app.resources_table().get(rid).ok();
    let by_name = app.get_store(name);
    if_same(by_id, by_name)
}

fn if_same<S>(by_id: Option<Arc<S>>, by_name: Option<Arc<S>>) -> Option<Arc<S>> {
    let by_id = by_id?;
    by_name.filter(|by_name| Arc::ptr_eq(&by_id, by_name))
}

const NO_FOLDER: &str = "there is no app data folder";
const NOT_OPEN: &str = "the store isn't open";

fn whole_or_refused(store: &str) -> AppResult<usize> {
    let refused = || format!("{store} is not a store that is saved this way");
    saved_whole(store.as_ref()).ok_or_else(|| AppError::InvalidArgument(refused()))
}

/// Takes no store lock: the page holds it, and it isn't re-entrant.
fn save_found<M: Memory>(
    files: &impl Files,
    path: &Path,
    whole: usize,
    find: impl FnOnce() -> Option<Arc<M>>,
) -> Result<(), String> {
    let _one = one_whole_save(whole);
    // Found before the mutex, a store the quit has closed meanwhile would still be saved, over a
    // file the guard left alone.
    let store = find().ok_or(NOT_OPEN)?;
    save_whole(files, path, &store.entries(), |_| Ok(Next::Write)).map(|_| ())
}

/// What becomes of a further try of a whole save.
enum Next {
    Write,
    /// It is used up without a write.
    Pass,
    /// The whole save ends, and nothing was saved.
    Stop,
}

/// Whether it saved `entries`. Runs under the store's [`ONE_WHOLE_SAVE`]. A file another program
/// has open is tried again, for 160 ms at most. `next` is asked before each new try, and told
/// whether that is the last one; its error is that try's.
fn save_whole(
    files: &impl Files,
    path: &Path,
    entries: &Map<String, Value>,
    next: impl Fn(bool) -> io::Result<Next>,
) -> Result<bool, String> {
    let bytes = serde_json::to_vec_pretty(entries).map_err(|_| NOT_SAVED)?;
    let mut refused = files.write_whole(path, &bytes);
    for attempt in 2..=READ_ATTEMPTS {
        match &refused {
            Err(e) if fsops::is_held_open(e) => files.pause(),
            _ => break,
        }
        match next(attempt == READ_ATTEMPTS) {
            Ok(Next::Write) => refused = files.write_whole(path, &bytes),
            Ok(Next::Pass) => {}
            Ok(Next::Stop) => return Ok(false),
            Err(e) => refused = Err(e),
        }
    }
    refused.map(|()| true).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- the step

/// Held by a whole step and by the whole guard, so a quit never sees the middle of a step.
///
/// Lock order, outermost first: this mutex; the store's lock file (of the guard, for a bounded
/// wait; the page's is below); the store's own [`ONE_WHOLE_SAVE`]; the plugin's own locks, none of
/// which we hold across a call into it. Those are the resource table, then a store's mutex, then
/// the map of open stores. Loading with the plugin's `createNew` would drop a store under the map's
/// lock and break that order, so nothing may. Nobody ever holds the mutexes of two whole saves.
///
/// The page's save takes its store's [`ONE_WHOLE_SAVE`] alone, with the store's lock file in hand.
/// With this one mutex for all, it could wait for a failing step or several saves of another store,
/// longer than the about 475 ms other processes wait for that file; they would then write unlocked,
/// and the save would land its older snapshot over theirs.
///
/// The page's re-read of a damaged or missing file does wait for this mutex with the store's lock
/// file in hand, the other way round than the guard: only the guard's bounded wait for the file
/// keeps that from being a deadlock. A repair and the write after it can hold the lock file longer
/// than those about 475 ms.
///
/// At quit the main thread waits here for a worker, so nothing under this mutex may wait for the
/// main thread. The change event of a `set` would, with a page that listens to a store and
/// Tauri's `tracing` feature on; this app has neither.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

fn one_at_a_time() -> MutexGuard<'static, ()> {
    let locked = ONE_AT_A_TIME.lock();
    locked.unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What became of a store file that was empty or damaged.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAside {
    /// Where the damaged bytes are now; None for a zero-byte file, which has none.
    kept_at: Option<String>,
    /// The values in memory were saved again (a local pull request's without its approval), and
    /// any kept bytes were damaged.
    restored: bool,
    /// Why the save failed and the damaged file couldn't be moved back either: it is only at
    /// `kept_at` now. Data and not an error, so that the page can tell the user where.
    failure: Option<String>,
}

impl SetAside {
    fn new(kept: Option<&Path>, restored: bool) -> Self {
        let kept_at = kept.map(|kept| kept.to_string_lossy().into_owned());
        Self {
            kept_at,
            restored,
            failure: None,
        }
    }
}

/// Says in either kind of failure which store it was.
fn named(store: &str, answer: Result<Option<SetAside>, String>) -> AppResult<Option<SetAside>> {
    let named = |cause| format!("Couldn't set aside {store}: {cause}");
    match answer {
        Ok(Some(aside)) => Ok(Some(SetAside {
            failure: aside.failure.map(named),
            ..aside
        })),
        other => other.map_err(|cause| AppError::Command(named(cause))),
    }
}

/// Moves a damaged file of the open store `store` aside and writes what replaces it: the values
/// in memory, or with `mark_unchecked` the mark that there were none. It writes that mark also for
/// a file that is missing beside a kept one. `None` = nothing done: the file is whole, or it isn't
/// there and nothing had to be marked. After an error or a `failure` the page must not take a
/// missing file for a first run: it can be out of reach, or another process may be between its own
/// move and its save.
#[tauri::command]
pub async fn app_store_set_aside(
    app: AppHandle,
    store: String,
    mark_unchecked: bool,
) -> AppResult<Option<SetAside>> {
    crate::store_lock_commands::validate_store_name(&store)?;
    store_lock::locked_store_task(move || {
        let answer = tauri_plugin_store::resolve_store_path(&app, &store)
            .map_err(|_| NO_FOLDER.to_owned())
            .and_then(|path| step(&Disk, &path, || app.get_store(&store), mark_unchecked));
        named(&store, answer)
    })
    .await
}

/// Takes no store lock: the caller can hold the store's, which isn't re-entrant. The page
/// has asked for it before it hands over any file of a store in [`SAVED_WHOLE`].
fn step<M: Memory>(
    files: &impl Files,
    path: &Path,
    find: impl FnOnce() -> Option<Arc<M>>,
    mark_unchecked: bool,
) -> Result<Option<SetAside>, String> {
    // Outside the mutex, so many damaged stores don't queue behind each other's first pauses. All
    // later ones run under it, so a quit can wait behind queued steps, each with several pauses of
    // up to 160 ms.
    let file = settled(files, path);
    let _one = one_at_a_time();
    // The guard may have closed it meanwhile.
    let store = find().ok_or(NOT_OPEN)?;
    let file = match file {
        StoreFile::Empty | StoreFile::Damaged => look(files, path),
        StoreFile::Missing => match look(files, path) {
            StoreFile::Empty | StoreFile::Damaged => return Err(BEING_SAVED.into()),
            other => other,
        },
        // One that was whole a moment ago and isn't now is being saved.
        other => other,
    };
    act(files, path, &*store, file, mark_unchecked)
}

const BEING_SAVED: &str = "another program is saving it";

/// Replaces what `file` found at `path`, or does nothing. Runs under our mutex.
fn act(
    files: &impl Files,
    path: &Path,
    store: &impl Memory,
    file: StoreFile,
    mark_unchecked: bool,
) -> Result<Option<SetAside>, String> {
    let has_values = has_values(store);
    let writes = has_values || mark_unchecked;
    let mut restored = has_values;
    let mut was_moved = false;
    let whole = path.file_name().and_then(saved_whole);
    let kept = match file {
        StoreFile::Object(_) => return Ok(None),
        StoreFile::Missing if has_values || !mark_unchecked => return Ok(None),
        StoreFile::Missing => match newest_kept_of(files, path) {
            Ok(Some(kept)) => Some(kept),
            Ok(None) => return Ok(None),
            Err(e) => return Err(format!("its folder can't be listed: {e}")),
        },
        StoreFile::Unreadable(e) => return Err(e.to_string()),
        StoreFile::Empty if !writes => return Ok(None),
        StoreFile::Empty => None,
        StoreFile::Damaged => match move_aside(files, path)? {
            Moved::Aside { kept, was_damaged } => {
                was_moved = true;
                restored &= was_damaged;
                Some(kept)
            }
            Moved::Whole => return Ok(None),
        },
    };
    if let (Some(kept), false) = (&kept, writes) {
        return Ok(Some(SetAside::new(Some(kept), false)));
    }
    // The answer when a newer file has the store's name.
    let beside_newer = || match &kept {
        None => Ok(None),
        Some(kept) if was_moved => Ok(Some(SetAside::new(Some(kept), false))),
        Some(_) => Err(BEING_SAVED.into()),
    };
    let saving = whole.map(one_whole_save);
    let claimed = match &kept {
        Some(kept) => match claim(path, kept) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => return beside_newer(),
            claimed => claimed.map_err(|e| e.to_string()),
        },
        // Nothing claims the name of an empty file, and another save can have filled it before
        // the mutex was ours, or be filling it now.
        None if whole.is_some() => match look_until_readable(files, path) {
            StoreFile::Object(_) => return beside_newer(),
            StoreFile::Damaged => return Err(BEING_SAVED.into()),
            StoreFile::Unreadable(e) => return Err(e.to_string()),
            StoreFile::Empty | StoreFile::Missing => Ok(()),
        },
        None => Ok(()),
    };
    let before = (!has_values).then(|| mark(store, kept.as_deref()));
    let saved = claimed.and_then(|()| match whole {
        Some(whole) => replace_whole(files, path, store, whole),
        None => store.save().map(|()| true),
    });
    drop(saving);
    let cause = match saved {
        Ok(true) => return Ok(Some(SetAside::new(kept.as_deref(), restored))),
        Ok(false) => {
            unmark(store, before);
            return beside_newer();
        }
        Err(cause) => cause,
    };
    let mut aside = None;
    let has_file = match &kept {
        None => {
            // A refused whole save leaves nothing, so any bytes there are another process's.
            if whole.is_none() {
                empty_again(files, path);
            }
            true
        }
        Some(kept) if was_moved => match move_back(files, path, kept) {
            Ok(true) => true,
            // As after a claim that finds a newer file.
            Ok(false) => {
                aside = Some(SetAside::new(Some(kept), false));
                true
            }
            Err(e) => {
                let at = kept.display();
                let failure = format!(
                    "{cause}. The damaged file is now {at}, because it couldn't be moved back: {e}"
                );
                aside = Some(SetAside {
                    failure: Some(failure),
                    ..SetAside::new(Some(kept), false)
                });
                false
            }
        },
        // Whole means another process saved it.
        Some(_) => matches!(settled(files, path), StoreFile::Object(_)),
    };
    if has_file {
        unmark(store, before);
    } else {
        // The memory keeps the mark: without it, a later save would write defaults that look like
        // the user's own.
        remove_if_empty(path);
    }
    aside.map_or(Err(cause), |aside| Ok(Some(aside)))
}

/// [`act`]'s save of a store in [`SAVED_WHOLE`]. `false` = another process, which nothing keeps out
/// where either side didn't get the store's lock, saved a whole file between two tries. After an
/// error the approvals stay out of the memory: it can be all that is left of the store. What is
/// written is stripped itself too, since a page's own `set` can put one back into the memory
/// meanwhile.
fn replace_whole(
    files: &impl Files,
    path: &Path,
    store: &impl Memory,
    whole: usize,
) -> Result<bool, String> {
    if whole == LOCAL_PRS {
        drop_approvals(store);
    }
    let mut entries = store.entries();
    if whole == LOCAL_PRS {
        for prs in entries.values_mut() {
            crate::local_prs::drop_approvals(prs);
        }
    }
    save_whole(files, path, &entries, |is_last| match look(files, path) {
        StoreFile::Object(_) => Ok(Next::Stop),
        // Nobody knows what it holds, so this try doesn't replace it.
        StoreFile::Unreadable(e) => Err(e),
        // Somebody's running save, but one that never ends must not stop every repair at a quit.
        StoreFile::Damaged if !is_last => Ok(Next::Pass),
        StoreFile::Damaged | StoreFile::Empty | StoreFile::Missing => Ok(Next::Write),
    })
}

enum Moved {
    /// The moved bytes are under the name `kept`. Without `was_damaged` they were another
    /// process's save, finished or just begun, and couldn't get the store's name back: they can be
    /// newer than the values in memory.
    Aside { kept: PathBuf, was_damaged: bool },
    /// The store's name has whole bytes: another process replaced the damaged ones.
    Whole,
}

fn move_aside(files: &impl Files, path: &Path) -> Result<Moved, String> {
    let kept = reserve(path).map_err(|e| e.to_string())?;
    let is_moved = try_unless_whole(files, path, StoreFile::Damaged, |file| match file {
        StoreFile::Damaged => files.rename(path, &kept).map_err(|e| e.to_string()),
        StoreFile::Unreadable(e) => Err(e.to_string()),
        _ => Err(BEING_SAVED.into()),
    });
    if !matches!(is_moved, Ok(true)) {
        remove_if_empty(&kept);
        return is_moved.map(|_| Moved::Whole);
    }
    // Another process's save that finished since the last look was moved too, and one that only
    // began goes on filling the moved file.
    let moved = look_until_readable(files, &kept);
    let was_damaged = !matches!(moved, StoreFile::Object(_) | StoreFile::Empty);
    if was_damaged || !put_back(files, path, &kept) {
        return Ok(Moved::Aside { kept, was_damaged });
    }
    match moved {
        StoreFile::Object(_) => Ok(Moved::Whole),
        _ => Err(BEING_SAVED.into()),
    }
}

/// Tries `rename` until it works, waiting for whoever holds a file, and looks at the file at
/// `path` before each try. `false` = that one is whole, so another process saved it.
fn try_unless_whole(
    files: &impl Files,
    path: &Path,
    mut file: StoreFile,
    rename: impl Fn(&StoreFile) -> Result<(), String>,
) -> Result<bool, String> {
    let mut attempt = 1;
    loop {
        if let StoreFile::Object(_) = file {
            return Ok(false);
        }
        match rename(&file) {
            Ok(()) => return Ok(true),
            Err(e) if attempt == READ_ATTEMPTS => return Err(e),
            Err(_) => {}
        }
        attempt += 1;
        files.pause();
        file = look(files, path);
    }
}

/// The `number`th name for a kept file of `store`: `<store>.damaged`, `<store>.damaged-2` and
/// so on.
fn kept_name(store: &OsStr, number: u32) -> OsString {
    let mut name = store.to_os_string();
    name.push(".damaged");
    if number > 1 {
        name.push(format!("-{number}"));
    }
    name
}

/// Whether [`reserve`] gives out `name` for `store`.
fn is_kept_name(store: &OsStr, name: &OsStr) -> bool {
    let number = name.to_str().and_then(|name| name.rsplit_once('-'));
    let number = number.and_then(|(_, number)| number.parse().ok());
    name == kept_name(store, number.unwrap_or(1))
}

/// Creates the first free [`kept_name`], so the rename onto it can't replace an earlier kept file.
fn reserve(path: &Path) -> io::Result<PathBuf> {
    let mut number = 1;
    loop {
        let name = kept_name(path.as_os_str(), number);
        match std::fs::File::create_new(&name) {
            Ok(_) => return Ok(name.into()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => number += 1,
            Err(e) => return Err(e),
        }
    }
}

/// Gives the kept file the store's name back unless a newer file has it; whether it did.
fn put_back(files: &impl Files, path: &Path, kept: &Path) -> bool {
    match files.hard_link(kept, path) {
        Ok(()) => {
            let _ = std::fs::remove_file(kept);
            return true;
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => return false,
        // Not every file system has links.
        Err(_) => {}
    }
    // Claims the name first, since the rename would replace a newer file.
    if std::fs::File::create_new(path).is_err() {
        return false;
    }
    let is_back = files.rename(kept, path).is_ok();
    if !is_back {
        remove_if_empty(path);
    }
    is_back
}

/// Creates the store file, empty, so that a newer one is never replaced. On Unix it gets the group
/// and the mode of the kept file it stands in for ([`fsops::open_up_like`]), since settings.json
/// can hold tokens; its owner can always read and write it.
fn claim(path: &Path, kept: &Path) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = options.mode(0o600).open(path)?;
        if let Ok(kept) = std::fs::metadata(kept) {
            fsops::open_up_like(&file, &kept, kept.mode() & 0o777 | 0o600);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = kept;
        options.open(path)?;
    }
    Ok(())
}

/// Undoes the move after a failed save. `false` = another process saved a whole file meanwhile:
/// then both stay. Nobody knows what an unreadable file holds, so it is never replaced.
fn move_back(files: &impl Files, path: &Path, kept: &Path) -> Result<bool, String> {
    let back = |file: &StoreFile| match file {
        StoreFile::Unreadable(e) => Err(e.to_string()),
        _ => files.rename(kept, path).map_err(|e| e.to_string()),
    };
    try_unless_whole(files, path, settled(files, path), back)
}

/// Removes what a failed save left in a file that was empty.
fn empty_again(files: &impl Files, path: &Path) {
    if let StoreFile::Damaged = settled(files, path) {
        let file = std::fs::OpenOptions::new().write(true).open(path);
        let _ = file.and_then(|file| file.set_len(0));
    }
}

fn remove_if_empty(path: &Path) {
    if std::fs::symlink_metadata(path).is_ok_and(|file| file.is_file() && file.len() == 0) {
        let _ = std::fs::remove_file(path);
    }
}

// --------------------------------------------------------------- the guard

fn guard<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("app-data-stores")
        // Tauri holds its plugin lock on the main thread here: a panic would poison it.
        .on_event(|app, event| {
            if let RunEvent::Exit = event {
                quit(&Opened(app), &Disk, &mut |line| {
                    // A failed write (a closed stderr pipe) must never panic in this callback.
                    let _ = writeln!(io::stderr().lock(), "gitdesktop: {line}");
                });
            }
        })
        .build()
}

/// Closes the stores, then waits for the page's saves that found their store before that. One
/// that comes later finds its store closed. A `load` that was running can open one again from the
/// file as it was before such a save, and the plugin would save that over it: so all are closed
/// once more.
fn quit(app: &impl OpenStores, files: &impl Files, log: &mut dyn FnMut(String)) {
    let _one = one_at_a_time();
    close_all(app, files, log);
    (0..SAVED_WHOLE.len()).for_each(|whole| drop(one_whole_save(whole)));
    close_all(app, files, log);
}

#[derive(Debug, PartialEq, Eq)]
enum AtExit {
    Close,
    Repair,
}

/// The disk is the truth unless it holds nothing usable and the memory does.
fn at_exit(file: &StoreFile, has_values: bool) -> AtExit {
    match file {
        StoreFile::Empty | StoreFile::Damaged if has_values => AtExit::Repair,
        StoreFile::Empty | StoreFile::Damaged => AtExit::Close,
        StoreFile::Object(_) | StoreFile::Missing | StoreFile::Unreadable(_) => AtExit::Close,
    }
}

type Listed<S> = Vec<(PathBuf, Arc<S>)>;

/// What the guard asks of the app.
trait OpenStores {
    type Store: Memory;
    /// Every open store, one whose file is gone included.
    fn open(&self) -> Vec<Arc<Self::Store>>;
    /// The files in the app-data folder whose store is open. The plugin tells no store's path, so
    /// this is the only way to one.
    fn listed(&self, log: &mut dyn FnMut(String)) -> io::Result<Listed<Self::Store>>;
}

struct Opened<'a, R: Runtime>(&'a AppHandle<R>);

impl<R: Runtime> OpenStores for Opened<'_, R> {
    type Store = Store<R>;

    /// The table's lock ends here: closing or saving a store under it deadlocks.
    fn open(&self) -> Vec<Arc<Store<R>>> {
        let table = self.0.resources_table();
        let ids = table.names().map(|(id, _)| id);
        ids.filter_map(|id| table.get(id).ok()).collect()
    }

    fn listed(&self, log: &mut dyn FnMut(String)) -> io::Result<Listed<Store<R>>> {
        let folder = self.0.path().app_data_dir().map_err(io::Error::other)?;
        let files = store_files(&folder, log)?.into_iter();
        let listed = files.filter_map(|path| {
            let store = self.0.get_store(path.file_name()?)?;
            Some((path, store))
        });
        Ok(listed.collect())
    }
}

/// The files in `folder` that can be a store's. Kept files and lock files end otherwise.
fn store_files(folder: &Path, log: &mut dyn FnMut(String)) -> io::Result<Vec<PathBuf>> {
    let entries = std::fs::read_dir(folder)?;
    let paths = entries.map(|entry| entry.map(|entry| entry.path()));
    Ok(only_stores(paths, log))
}

fn only_stores(
    entries: impl Iterator<Item = io::Result<PathBuf>>,
    log: &mut dyn FnMut(String),
) -> Vec<PathBuf> {
    let mut stores = Vec::new();
    let mut failed = 0;
    for entry in entries {
        match entry {
            Ok(path) => {
                failed = 0;
                if path
                    .extension()
                    .is_some_and(|extension| extension == "json")
                {
                    stores.push(path);
                }
            }
            Err(e) => {
                log(format!("couldn't read an app-data entry at exit: {e}"));
                failed += 1;
                // A listing that only fails may never end, and the quit waits for this one.
                if failed == READ_ATTEMPTS {
                    break;
                }
            }
        }
    }
    stores
}

/// Closes every open store, those that open meanwhile included, so the plugin finds none to save.
fn close_all(app: &impl OpenStores, files: &impl Files, log: &mut dyn FnMut(String)) {
    for round in 0..REPAIR_ROUNDS + CLOSING_ROUNDS {
        let open = app.open();
        if open.is_empty() {
            return;
        }
        if round < REPAIR_ROUNDS {
            repair(app, files, &open, log);
        }
        for store in &open {
            store.close();
        }
    }
    let left = app.open().len();
    if left > 0 {
        log(format!("{left} app-data stores were still open at exit"));
    }
}

fn repair<O: OpenStores>(
    app: &O,
    files: &impl Files,
    open: &[Arc<O::Store>],
    log: &mut dyn FnMut(String),
) {
    let mut stores = match app.listed(log) {
        Ok(listed) => listed,
        Err(e) => return log(format!("couldn't list the app-data stores at exit: {e}")),
    };
    // A store without values has nothing to save, whatever its file holds. One that opened since
    // `open` was taken waits for the next round.
    stores.retain(|(_, store)| {
        has_values(&**store) && open.iter().any(|open| Arc::ptr_eq(open, store))
    });
    let mut found: Vec<_> = stores
        .iter()
        .map(|(path, _)| (path.as_path(), look(files, path)))
        .collect();
    settle(files, &mut found);
    for ((path, file), (_, store)) in found.into_iter().zip(&stores) {
        let store = &**store;
        if at_exit(&file, has_values(store)) == AtExit::Close {
            continue;
        }
        let _lock = store_lock::lock_store(path);
        let file = look_until_readable(files, path);
        if at_exit(&file, has_values(store)) == AtExit::Close {
            continue;
        }
        let name = path.file_name().unwrap_or_default().display();
        log(match act(files, path, store, file, false) {
            Err(cause)
            | Ok(Some(SetAside {
                failure: Some(cause),
                ..
            })) => format!("couldn't repair {name} at exit: {cause}"),
            // Their save can be under either name.
            Ok(Some(SetAside {
                kept_at: Some(kept),
                restored: false,
                ..
            })) => format!(
                "another program was saving {name} at exit. The file that was there is now {kept}"
            ),
            Ok(_) => continue,
        });
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};

    /// A link in `root` whose target is gone.
    pub(crate) fn dead_link(root: &Path) -> PathBuf {
        let (link, target) = (root.join("link"), root.join("target"));
        std::fs::create_dir(&target).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, &target);
        std::fs::remove_dir(&target).unwrap();
        link
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::{BTreeMap, HashMap};
    use std::ops::Range;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, RecvTimeoutError};

    use serde_json::json;

    use super::*;
    #[cfg(unix)]
    use crate::fsops::test_support::put_in_another_group;
    use crate::proc_tree::test_support::HANG_GUARD;
    use crate::source_scan::{first_failing, flips, open_text, spliced, Kind, Node, Scan};

    const NAME: &str = "settings.json";
    const KEPT: &str = "settings.json.damaged";
    const MARKER: &str = "marker-in-a-header";
    /// Cut off in the middle of a value that no error may show.
    const DAMAGED: &str = r#"{"settings":{"mcpServers":[{"headers":[{"value":"marker-in-a-header"#;
    const WHOLE: &str = r#"{"settings":{"theme":"other"}}"#;

    // --------------------------------------------------------------- fakes

    /// What a failing save leaves behind.
    #[derive(Clone, Copy)]
    enum Fails {
        LeavesTheFile,
        LeavesItCutOff,
        /// Another process saved meanwhile.
        BesideAWholeFile,
    }

    /// What happened to the stores, in order.
    type Events = Arc<Mutex<Vec<String>>>;

    struct FakeStore {
        path: PathBuf,
        values: Mutex<Map<String, Value>>,
        fails: Option<Fails>,
        is_open: AtomicBool,
        events: Events,
        /// The keys that were set, in order.
        sets: Mutex<Vec<String>>,
        /// The page's own `set`, which lands right after the first of ours.
        beside_set: Mutex<Option<(&'static str, Value)>>,
    }

    impl FakeStore {
        fn new(path: &Path, memory: Value) -> Self {
            let Value::Object(values) = memory else {
                panic!("a memory is an object")
            };
            Self {
                path: path.into(),
                values: Mutex::new(values),
                fails: None,
                is_open: AtomicBool::new(true),
                events: Events::default(),
                sets: Mutex::default(),
                beside_set: Mutex::default(),
            }
        }
        fn name(&self) -> String {
            self.path.file_name().unwrap().display().to_string()
        }
        fn event(&self, what: &str) {
            let event = format!("{what} {}", self.name());
            self.events.lock().unwrap().push(event);
        }
        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
        fn memory(&self) -> Value {
            Value::Object(self.values.lock().unwrap().clone())
        }
    }

    impl Memory for FakeStore {
        fn keys(&self) -> Vec<String> {
            self.values.lock().unwrap().keys().cloned().collect()
        }
        fn get(&self, key: &str) -> Option<Value> {
            self.values.lock().unwrap().get(key).cloned()
        }
        fn entries(&self) -> Map<String, Value> {
            self.values.lock().unwrap().clone()
        }
        fn set(&self, key: &str, value: Value) {
            self.sets.lock().unwrap().push(key.into());
            let mut values = self.values.lock().unwrap();
            values.insert(key.into(), value);
            if let Some((key, value)) = self.beside_set.lock().unwrap().take() {
                values.insert(key.into(), value);
            }
        }
        fn delete(&self, key: &str) {
            self.values.lock().unwrap().remove(key);
        }
        fn save(&self) -> Result<(), String> {
            let lock = self.path.with_file_name(format!("{}.lock", self.name()));
            self.event(match lock.exists() {
                true => "save under its lock",
                false => "save",
            });
            let bytes = serde_json::to_vec_pretty(&self.memory()).unwrap();
            let left = match self.fails {
                None => return std::fs::write(&self.path, bytes).map_err(|e| e.to_string()),
                Some(Fails::LeavesTheFile) => return Err("the disk is full".into()),
                Some(Fails::LeavesItCutOff) => &bytes[..bytes.len() - 1],
                Some(Fails::BesideAWholeFile) => WHOLE.as_bytes(),
            };
            std::fs::write(&self.path, left).unwrap();
            Err("the disk is full".into())
        }
        fn close(&self) {
            self.event("close");
            self.is_open.store(false, Ordering::Relaxed);
        }
    }

    fn store(path: &Path, memory: Value) -> Arc<FakeStore> {
        Arc::new(FakeStore::new(path, memory))
    }

    fn failing(path: &Path, memory: Value, fails: Fails) -> Arc<FakeStore> {
        Arc::new(FakeStore {
            fails: Some(fails),
            ..FakeStore::new(path, memory)
        })
    }

    type Hook<'a> = Box<dyn Fn() + 'a>;

    /// The disk, counted and never pausing, with other processes' steps in between.
    #[derive(Default)]
    struct Steered<'a> {
        reads: RefCell<Vec<PathBuf>>,
        pauses: Cell<usize>,
        renames: Cell<usize>,
        /// By the number of the pause it runs in, from 1.
        in_pause: Option<(usize, Hook<'a>)>,
        /// Runs in every pause, with its number.
        in_pauses: Option<Box<dyn Fn(usize) + 'a>>,
        /// Around the first rename, whether that works or not.
        before_rename: Option<Hook<'a>>,
        after_rename: Option<Hook<'a>>,
        has_no_links: bool,
        /// The renames that fail, by number, from 1.
        refused_renames: Range<usize>,
        /// The file with this name can't be read, by the number of its read, from 1.
        refused_reads: (&'a str, Range<usize>),
        before_metadata: Option<Hook<'a>>,
        /// By the number of the read it runs after, from 1.
        after_read: Option<(usize, Hook<'a>)>,
        writes: Cell<usize>,
        /// The whole writes that fail, by number, from 1, and the system's error code.
        refused_writes: (Range<usize>, i32),
        before_write: Option<Hook<'a>>,
    }

    impl Files for Steered<'_> {
        fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
            self.reads.borrow_mut().push(path.into());
            let (name, refused) = &self.refused_reads;
            if path.ends_with(name) && refused.contains(&self.reads_of(path)) {
                return Err(io::Error::other("no such read"));
            }
            let bytes = std::fs::read(path);
            if let Some((at, hook)) = &self.after_read {
                if *at == self.reads.borrow().len() {
                    hook();
                }
            }
            bytes
        }
        fn pause(&self) {
            self.pauses.set(self.pauses.get() + 1);
            self.in_pauses
                .iter()
                .for_each(|hook| hook(self.pauses.get()));
            if let Some((at, hook)) = &self.in_pause {
                if *at == self.pauses.get() {
                    hook();
                }
            }
        }
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            self.renames.set(self.renames.get() + 1);
            if self.refused_renames.contains(&self.renames.get()) {
                return Err(io::Error::other("no such rename"));
            }
            if self.renames.get() > 1 {
                return std::fs::rename(from, to);
            }
            self.before_rename.iter().for_each(|hook| hook());
            let done = std::fs::rename(from, to);
            self.after_rename.iter().for_each(|hook| hook());
            done
        }
        fn hard_link(&self, from: &Path, to: &Path) -> io::Result<()> {
            match self.has_no_links {
                true => Err(ErrorKind::Unsupported.into()),
                false => std::fs::hard_link(from, to),
            }
        }
        fn metadata(&self, path: &Path) -> io::Result<std::fs::Metadata> {
            self.before_metadata.iter().for_each(|hook| hook());
            std::fs::metadata(path)
        }
        fn write_whole(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
            self.writes.set(self.writes.get() + 1);
            self.before_write.iter().for_each(|hook| hook());
            let (refused, code) = &self.refused_writes;
            if refused.contains(&self.writes.get()) {
                return Err(io::Error::from_raw_os_error(*code));
            }
            Disk.write_whole(path, bytes)
        }
    }

    impl Steered<'_> {
        fn reads_of(&self, path: &Path) -> usize {
            self.reads.borrow().iter().filter(|p| *p == path).count()
        }
    }

    struct Folder(tempfile::TempDir);

    impl Folder {
        fn new() -> Self {
            let mut builder = tempfile::Builder::new();
            Self(builder.prefix("gd-app-data-test-").tempdir().unwrap())
        }
        fn with(name: &str, bytes: impl AsRef<[u8]>) -> (Self, PathBuf) {
            let folder = Self::new();
            let path = folder.write(name, bytes);
            (folder, path)
        }
        fn path(&self, name: &str) -> PathBuf {
            self.0.path().join(name)
        }
        fn write(&self, name: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
            std::fs::write(self.path(name), bytes).unwrap();
            self.path(name)
        }
        /// Compares every file, so a stray one fails too.
        #[track_caller]
        fn holds(&self, files: &[(&str, &str)]) {
            let entries = std::fs::read_dir(self.0.path()).unwrap();
            let found = entries.map(|entry| {
                let path = entry.unwrap().path();
                let text = String::from_utf8(std::fs::read(&path).unwrap()).unwrap();
                (path.file_name().unwrap().display().to_string(), text)
            });
            let wanted = files.iter().map(|&(name, text)| (name.into(), text.into()));
            let wanted: BTreeMap<String, String> = wanted.collect();
            assert_eq!(found.collect::<BTreeMap<_, _>>(), wanted);
        }
    }

    fn saved(memory: &Value) -> String {
        serde_json::to_string_pretty(memory).unwrap()
    }

    fn aside(kept: &Path, restored: bool) -> Result<Option<SetAside>, String> {
        Ok(Some(SetAside::new(Some(kept), restored)))
    }

    /// Why a save and its undo both failed, from an answer that names `kept`.
    #[track_caller]
    fn failure_of(answer: Result<Option<SetAside>, String>, kept: &Path) -> String {
        let mut answer = answer.unwrap().unwrap();
        let failure = answer.failure.take().unwrap();
        assert!(failure.starts_with("the disk is full. "), "{failure}");
        assert!(failure.contains(kept.to_str().unwrap()), "{failure}");
        assert_eq!(Ok(Some(answer)), aside(kept, false));
        failure
    }

    #[track_caller]
    fn step_of(
        files: &Steered,
        store: &Arc<FakeStore>,
        mark_unchecked: bool,
    ) -> Result<Option<SetAside>, String> {
        let find = || Some(store.clone());
        let answer = step(files, &store.path, find, mark_unchecked);
        let failure = match &answer {
            Ok(aside) => aside.as_ref().and_then(|aside| aside.failure.as_ref()),
            Err(cause) => Some(cause),
        };
        if let Some(cause) = failure {
            assert!(!cause.contains(MARKER), "{cause}");
        }
        answer
    }

    // -------------------------------------------------------------- reading

    fn kind(file: &StoreFile) -> &'static str {
        match file {
            StoreFile::Object(_) => "object",
            StoreFile::Empty => "empty",
            StoreFile::Damaged => "damaged",
            StoreFile::Missing => "missing",
            StoreFile::Unreadable(_) => "unreadable",
        }
    }

    /// The oracle is the plugin's own parse.
    #[test]
    fn a_file_is_damaged_exactly_when_the_plugin_refuses_it() {
        let nested = format!("{{\"a\":{}{}}}", "[".repeat(200), "]".repeat(200));
        let cases: &[(&[u8], &str)] = &[
            (br#"{"a":1}"#, "object"),
            (b"{}", "object"),
            (b" {}\n", "object"),
            (br#"{"a":1,"a":2}"#, "object"),
            (b"", "empty"),
            (b" \r\n\t", "damaged"),
            (DAMAGED.as_bytes(), "damaged"),
            (b"[1,2]", "damaged"),
            (b"7", "damaged"),
            (br#""text""#, "damaged"),
            (b"null", "damaged"),
            (&[0; 64], "damaged"),
            (b"\xEF\xBB\xBF{}", "damaged"),
            (b"{\"a\":\"\xFF\"}", "damaged"),
            (br#"{"a":1e999}"#, "damaged"),
            (b"{} {}", "damaged"),
            (nested.as_bytes(), "damaged"),
        ];
        for &(bytes, wanted) in cases {
            let (_folder, path) = Folder::with(NAME, bytes);
            let shown = String::from_utf8_lossy(&bytes[..bytes.len().min(20)]);
            assert_eq!(kind(&look(&Disk, &path)), wanted, "{shown:?}");
            let plugin = serde_json::from_slice::<HashMap<String, Value>>(bytes);
            assert_eq!(plugin.is_ok(), wanted == "object", "{shown:?}");
        }
    }

    #[test]
    fn a_missing_file_is_missing_and_a_folder_there_is_unreadable() {
        let folder = Folder::new();
        let relative = Path::new("no-such-folder/settings.json");
        for path in [
            &folder.path(NAME),
            &folder.path("none").join(NAME),
            relative,
        ] {
            assert_eq!(kind(&look(&Disk, path)), "missing", "{path:?}");
        }
        std::fs::create_dir(folder.path(NAME)).unwrap();
        assert_eq!(kind(&look(&Disk, &folder.path(NAME))), "unreadable");
    }

    #[cfg(windows)]
    #[test]
    fn a_file_on_a_drive_that_does_not_answer_is_unreadable() {
        let is_gone = |letter: &char| std::fs::metadata(format!("{letter}:/")).is_err();
        let letter = ('A'..='Z').rev().find(is_gone);
        let letter = letter.expect("a drive letter that doesn't answer");
        let path = PathBuf::from(format!("{letter}:/app/settings.json"));
        assert_eq!(kind(&look(&Disk, &path)), "unreadable", "{letter}");
    }

    /// Neither the file itself nor a folder on its way may pass for one that never was.
    #[test]
    fn a_file_behind_a_link_to_nothing_is_unreadable() {
        let folder = Folder::new();
        let link = test_support::dead_link(folder.0.path());
        for path in [&link, &link.join(NAME), &link.join("app").join(NAME)] {
            assert_eq!(kind(&look(&Disk, path)), "unreadable", "{path:?}");
        }
        assert_eq!(kind(&look(&Disk, &folder.path(NAME))), "missing");
    }

    #[test]
    fn the_newest_kept_file_is_the_last_one_written() {
        let folder = Folder::new();
        let path = folder.path(NAME);
        assert_eq!(newest_kept(&path).unwrap(), None);
        assert_eq!(newest_kept(&folder.path("none").join(NAME)).unwrap(), None);
        // Reserved and never used, a folder, and another store's.
        folder.write(KEPT, "");
        std::fs::create_dir(folder.path("settings.json.damaged-9")).unwrap();
        folder.write("coldstart-a-settings.json.damaged", DAMAGED);
        folder.write("settings.json", WHOLE);
        assert_eq!(newest_kept(&path).unwrap(), None);

        let write = |name: &str, seconds: u64| {
            let file = std::fs::File::create(folder.path(name)).unwrap();
            (&file).write_all(DAMAGED.as_bytes()).unwrap();
            let time = std::time::UNIX_EPOCH + Duration::from_secs(seconds);
            file.set_modified(time).unwrap();
        };
        // Names that no step gives out, all newer than the kept files below.
        for other in [
            ".txt", ".swp", "~", "-", "-0", "-1", "-02", "-+2", "-2.txt", "-2-3", "-two", "2",
        ] {
            write(&format!("{KEPT}{other}"), 9_000);
        }
        assert_eq!(newest_kept(&path).unwrap(), None);
        for (name, seconds, newest) in [
            ("settings.json.damaged-2", 2_000, "settings.json.damaged-2"),
            (
                "settings.json.damaged-10",
                2_000,
                "settings.json.damaged-10",
            ),
            (
                "settings.json.damaged-11",
                1_000,
                "settings.json.damaged-10",
            ),
            // The first name is free again once the user deleted that file.
            (KEPT, 3_000, KEPT),
        ] {
            write(name, seconds);
            assert_eq!(newest_kept(&path).unwrap(), Some(folder.path(newest)));
        }
        let link = test_support::dead_link(folder.0.path());
        newest_kept(&link.join(NAME)).unwrap_err();
    }

    #[test]
    fn a_kept_file_that_vanishes_during_the_listing_is_skipped() {
        let (folder, path) = Folder::with(NAME, WHOLE);
        folder.write(KEPT, DAMAGED);
        let second = folder.write("settings.json.damaged-2", DAMAGED);
        let files = Steered {
            before_metadata: Some(Box::new(|| {
                let _ = std::fs::remove_file(&second);
            })),
            ..Default::default()
        };
        let newest = newest_kept_of(&files, &path).unwrap();
        assert_eq!(newest, Some(folder.path(KEPT)));
    }

    #[test]
    fn a_file_that_is_filled_while_it_is_read_settles_whole() {
        let (_folder, path) = Folder::with(NAME, DAMAGED);
        let files = Steered {
            in_pause: Some((2, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
            ..Default::default()
        };
        assert_eq!(kind(&settled(&files, &path)), "object");
        assert_eq!((files.reads_of(&path), files.pauses.get()), (3, 2));
    }

    #[test]
    fn an_unsettled_file_is_read_five_times_and_a_settled_one_once() {
        let folder = Folder::new();
        folder.write("damaged.json", DAMAGED);
        folder.write("empty.json", "");
        folder.write("whole.json", WHOLE);
        std::fs::create_dir(folder.path("folder.json")).unwrap();
        for (name, reads) in [
            ("damaged.json", 5),
            ("empty.json", 5),
            ("folder.json", 5),
            ("whole.json", 1),
            ("missing.json", 1),
        ] {
            let files = Steered::default();
            settled(&files, &folder.path(name));
            assert_eq!(files.reads_of(&folder.path(name)), reads, "{name}");
            assert_eq!(files.pauses.get(), reads - 1, "{name}");
        }
    }

    #[test]
    fn unsettled_files_share_their_pauses() {
        let folder = Folder::new();
        let mut paths: Vec<_> = (0..20)
            .map(|i| folder.write(&format!("whole-{i}.json"), WHOLE))
            .collect();
        paths.push(folder.write("damaged.json", DAMAGED));
        paths.push(folder.write("empty.json", ""));
        let files = Steered::default();
        let first = paths.iter().map(|path| (&**path, look(&files, path)));
        let mut found: Vec<_> = first.collect();
        settle(&files, &mut found);
        assert_eq!(files.pauses.get(), 4);
        for (at, wanted) in [(20, "damaged"), (21, "empty")] {
            assert_eq!(files.reads_of(&paths[at]), 5);
            assert_eq!(kind(&found[at].1), wanted);
        }
        assert_eq!(files.reads.borrow().len(), 20 + 10);
    }

    #[test]
    fn only_the_boolean_true_marks_a_file() {
        for (file, wanted) in [
            (json!({ "unchecked": true }), true),
            (json!({ "unchecked": false }), false),
            (json!({ "unchecked": "true" }), false),
            (json!({ "unchecked": 1 }), false),
            (json!({ "unchecked": null }), false),
            (json!({ "settings": { "unchecked": true } }), false),
        ] {
            assert_eq!(is_marked(file.as_object().unwrap()), wanted, "{file}");
        }
    }

    // ------------------------------------------------------------- the step

    #[test]
    fn a_damaged_file_is_replaced_by_the_values_in_memory() {
        for mark_unchecked in [false, true] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let memory = json!({ "settings": { "theme": "dark" } });
            let store = store(&path, memory.clone());
            let answer = step_of(&Steered::default(), &store, mark_unchecked);
            assert_eq!(answer, aside(&folder.path(KEPT), true));
            assert_eq!(store.memory(), memory);
            // The page holds the store's lock itself, so the step takes none.
            assert_eq!(store.events(), ["save settings.json"]);
            folder.holds(&[(NAME, &saved(&memory)), (KEPT, DAMAGED)]);
        }
    }

    #[test]
    fn a_damaged_file_without_values_in_memory_is_moved_and_nothing_written() {
        for memory in [json!({}), json!({ "unchecked": true, "keptAt": "x" })] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, memory.clone());
            let answer = step_of(&Steered::default(), &store, false);
            assert_eq!(answer, aside(&folder.path(KEPT), false));
            assert_eq!(store.memory(), memory);
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(KEPT, DAMAGED)]);
        }
    }

    #[test]
    fn a_damaged_file_without_values_in_memory_is_replaced_by_the_mark() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let store = store(&path, json!({}));
        let answer = step_of(&Steered::default(), &store, true);
        let kept = folder.path(KEPT);
        assert_eq!(answer, aside(&kept, false));
        let marked = json!({ "unchecked": true, "keptAt": kept.to_str().unwrap() });
        assert_eq!(store.memory(), marked);
        folder.holds(&[(NAME, &saved(&marked)), (KEPT, DAMAGED)]);
    }

    #[test]
    fn an_empty_file_is_replaced_by_the_values_in_memory() {
        for mark_unchecked in [false, true] {
            let (folder, path) = Folder::with(NAME, "");
            let memory = json!({ "settings": {} });
            let store = store(&path, memory.clone());
            let answer = step_of(&Steered::default(), &store, mark_unchecked);
            assert_eq!(answer, Ok(Some(SetAside::new(None, true))));
            assert_eq!(store.memory(), memory);
            folder.holds(&[(NAME, &saved(&memory))]);
        }
    }

    #[test]
    fn an_empty_file_without_values_in_memory_is_replaced_by_the_mark_alone() {
        let (folder, path) = Folder::with(NAME, "");
        let store = store(&path, json!({}));
        let answer = step_of(&Steered::default(), &store, true);
        assert_eq!(answer, Ok(Some(SetAside::new(None, false))));
        let marked = json!({ "unchecked": true });
        assert_eq!(store.memory(), marked);
        folder.holds(&[(NAME, &saved(&marked))]);
    }

    #[test]
    fn an_empty_file_without_values_in_memory_stays_when_nothing_is_marked() {
        let (folder, path) = Folder::with(NAME, "");
        let store = store(&path, json!({ "unchecked": true, "keptAt": "x" }));
        assert_eq!(step_of(&Steered::default(), &store, false), Ok(None));
        assert_eq!(store.events(), [""; 0]);
        folder.holds(&[(NAME, "")]);
    }

    #[test]
    fn a_whole_or_missing_file_is_left_alone() {
        let whole: &[(&str, &str)] = &[(NAME, WHOLE)];
        for on_disk in [whole, &[]] {
            for memory in [json!({}), json!({ "a": 1 })] {
                for mark_unchecked in [false, true] {
                    let folder = Folder::new();
                    for (name, bytes) in on_disk {
                        folder.write(name, bytes);
                    }
                    let store = store(&folder.path(NAME), memory.clone());
                    let files = Steered::default();
                    assert_eq!(step_of(&files, &store, mark_unchecked), Ok(None));
                    assert_eq!(store.memory(), memory);
                    assert_eq!(store.events(), [""; 0]);
                    // A second read of a whole file could meet the middle of another's save.
                    let reads = files.reads.borrow().len();
                    assert_eq!(reads, if on_disk.is_empty() { 2 } else { 1 });
                    folder.holds(on_disk);
                }
            }
        }
    }

    #[test]
    fn a_file_missing_beside_a_kept_one_is_replaced_by_the_mark() {
        let (folder, _) = Folder::with(KEPT, DAMAGED);
        let store = store(&folder.path(NAME), json!({}));
        let answer = step_of(&Steered::default(), &store, true);
        let kept = folder.path(KEPT);
        assert_eq!(answer, aside(&kept, false));
        let marked = json!({ "unchecked": true, "keptAt": kept.to_str().unwrap() });
        assert_eq!(store.memory(), marked);
        folder.holds(&[(NAME, &saved(&marked)), (KEPT, DAMAGED)]);
    }

    #[test]
    fn a_missing_file_stays_missing_in_every_other_case() {
        for (kept, memory, mark_unchecked) in [
            (DAMAGED, json!({}), false),
            (DAMAGED, json!({ "a": 1 }), true),
            (DAMAGED, json!({ "a": 1 }), false),
            ("", json!({}), true),
        ] {
            let (folder, _) = Folder::with(KEPT, kept);
            let store = store(&folder.path(NAME), memory.clone());
            assert_eq!(
                step_of(&Steered::default(), &store, mark_unchecked),
                Ok(None)
            );
            assert_eq!(store.memory(), memory);
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(KEPT, kept)]);
        }
    }

    /// Between the settled read and the mutex another process began to save, or finished.
    #[test]
    fn a_missing_file_that_appears_is_left_alone() {
        for (bytes, is_whole) in [("", false), ("{ cut", false), (WHOLE, true)] {
            let (folder, _) = Folder::with(KEPT, DAMAGED);
            let path = folder.path(NAME);
            let store = store(&path, json!({}));
            let find = || {
                folder.write(NAME, bytes);
                Some(store.clone())
            };
            let answer = step(&Steered::default(), &path, find, true);
            assert_eq!(answer.is_ok(), is_whole, "{answer:?}");
            assert_eq!(answer.unwrap_or_default(), None);
            assert_eq!(store.memory(), json!({}));
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, bytes), (KEPT, DAMAGED)]);
        }
    }

    /// No file was there to go back to, so the memory keeps the mark for the next save.
    #[test]
    fn a_missing_file_whose_save_fails_keeps_the_mark_in_memory() {
        for (fails, left) in [
            (Fails::LeavesTheFile, None),
            (Fails::LeavesItCutOff, Some(false)),
            (Fails::BesideAWholeFile, Some(true)),
        ] {
            let (folder, _) = Folder::with(KEPT, DAMAGED);
            let store = failing(&folder.path(NAME), json!({}), fails);
            let answer = step_of(&Steered::default(), &store, true);
            assert_eq!(answer, Err("the disk is full".into()));
            let is_marked = is_marked(store.memory().as_object().unwrap());
            assert_eq!(is_marked, left != Some(true));
            let file = std::fs::read_to_string(folder.path(NAME)).ok();
            assert_eq!(file.map(|file| file == WHOLE), left);
            assert!(folder.path(KEPT).exists());
        }
    }

    #[test]
    fn a_missing_file_filled_after_the_failed_save_takes_the_mark_back() {
        let (folder, _) = Folder::with(KEPT, DAMAGED);
        let path = folder.path(NAME);
        let store = failing(&path, json!({}), Fails::LeavesItCutOff);
        let files = Steered {
            in_pause: Some((1, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
            ..Default::default()
        };
        step_of(&files, &store, true).unwrap_err();
        assert_eq!(files.pauses.get(), 1);
        assert_eq!(store.memory(), json!({}));
        folder.holds(&[(NAME, WHOLE), (KEPT, DAMAGED)]);
    }

    #[test]
    fn an_empty_file_filled_after_the_failed_save_is_not_emptied() {
        let (folder, path) = Folder::with(NAME, "");
        let store = failing(&path, json!({ "a": 1 }), Fails::LeavesItCutOff);
        let files = Steered {
            // Four pauses settled the empty file.
            in_pause: Some((5, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
            ..Default::default()
        };
        step_of(&files, &store, true).unwrap_err();
        assert_eq!(files.pauses.get(), 5);
        folder.holds(&[(NAME, WHOLE)]);
    }

    #[test]
    fn a_failed_save_tells_only_an_io_error() {
        use tauri_plugin_store::Error;
        let told = save_error(Error::Io(io::Error::other("the disk is full")));
        assert_eq!(told, "the disk is full");
        let quoting = serde_json::from_value::<u8>(json!(MARKER)).unwrap_err();
        assert!(quoting.to_string().contains(MARKER), "{quoting}");
        for error in [
            Error::Json(quoting),
            Error::Serialize(MARKER.into()),
            Error::Deserialize(MARKER.into()),
        ] {
            assert_eq!(save_error(error), "it couldn't be saved");
        }
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error() {
        let folder = Folder::new();
        let path = folder.path(NAME);
        std::fs::create_dir(&path).unwrap();
        for memory in [json!({}), json!({ "a": 1 })] {
            for mark_unchecked in [false, true] {
                let store = store(&path, memory.clone());
                step_of(&Steered::default(), &store, mark_unchecked).unwrap_err();
                assert_eq!(store.memory(), memory);
                assert_eq!(store.events(), [""; 0]);
            }
        }
        assert!(path.is_dir());
        assert_eq!(std::fs::read_dir(folder.0.path()).unwrap().count(), 1);
    }

    /// The read says "not found", as for a store that was never saved.
    #[test]
    fn a_file_out_of_reach_is_an_error() {
        let folder = Folder::new();
        let link = test_support::dead_link(folder.0.path());
        let path = link.join(NAME);
        assert_eq!(
            Disk.read(&path).map_err(|e| e.kind()),
            Err(ErrorKind::NotFound)
        );
        for memory in [json!({}), json!({ "a": 1 })] {
            for mark_unchecked in [false, true] {
                let store = store(&path, memory.clone());
                step_of(&Steered::default(), &store, mark_unchecked).unwrap_err();
                assert_eq!(store.memory(), memory);
                assert_eq!(store.events(), [""; 0]);
            }
        }
        std::fs::metadata(&link).unwrap_err();
        assert_eq!(std::fs::read_dir(folder.0.path()).unwrap().count(), 1);
    }

    /// Held against every other handle, a file can't be read; held against writers and movers
    /// alone, it can be read and not moved.
    #[cfg(windows)]
    #[test]
    fn a_file_another_program_holds_is_an_error() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        for share in [0, FILE_SHARE_READ] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let mut options = std::fs::OpenOptions::new();
            let held = options.read(true).share_mode(share).open(&path).unwrap();
            for memory in [json!({}), json!({ "a": 1 })] {
                let store = store(&path, memory.clone());
                let cause = step_of(&Steered::default(), &store, true).unwrap_err();
                assert!(cause.contains("os error 32"), "{share}: {cause}");
                assert_eq!(store.memory(), memory);
                assert_eq!(store.events(), [""; 0]);
            }
            drop(held);
            folder.holds(&[(NAME, DAMAGED)]);
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_file_another_program_lets_go_of_is_moved() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let mut options = std::fs::OpenOptions::new();
        let held = options.read(true).share_mode(FILE_SHARE_READ).open(&path);
        let held = RefCell::new(Some(held.unwrap()));
        let memory = json!({ "a": 1 });
        let store = store(&path, memory.clone());
        let files = Steered {
            // Four before the move, and the second after it.
            in_pause: Some((6, Box::new(|| drop(held.take())))),
            ..Default::default()
        };
        let answer = step_of(&files, &store, false);
        assert_eq!(answer, aside(&folder.path(KEPT), true));
        assert_eq!(files.renames.get(), 3);
        folder.holds(&[(NAME, &saved(&memory)), (KEPT, DAMAGED)]);
    }

    #[test]
    fn a_move_that_is_refused_is_tried_again() {
        for refused in 1..=4 {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let memory = json!({ "a": 1 });
            let store = store(&path, memory.clone());
            let files = Steered {
                refused_renames: 1..refused + 1,
                ..Default::default()
            };
            let answer = step_of(&files, &store, false);
            assert_eq!(answer, aside(&folder.path(KEPT), true), "{refused}");
            let tries = (files.renames.get(), files.pauses.get());
            assert_eq!(tries, (refused + 1, refused + 4));
            folder.holds(&[(NAME, &saved(&memory)), (KEPT, DAMAGED)]);
        }
    }

    #[test]
    fn a_move_that_is_always_refused_changes_nothing() {
        for memory in [json!({}), json!({ "a": 1 })] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, memory.clone());
            let files = Steered {
                refused_renames: 1..usize::MAX,
                ..Default::default()
            };
            let answer = step_of(&files, &store, true);
            assert_eq!(answer, Err("no such rename".into()));
            assert_eq!((files.renames.get(), files.pauses.get()), (5, 8));
            assert_eq!(store.memory(), memory);
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, DAMAGED)]);
        }
    }

    /// Another process saves between two tries, or only begins to.
    #[test]
    fn only_a_damaged_file_is_tried_again() {
        for (bytes, answer) in [(WHOLE, Ok(None)), ("", Err(BEING_SAVED.into()))] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, json!({ "a": 1 }));
            let files = Steered {
                refused_renames: 1..2,
                in_pause: Some((5, Box::new(|| std::fs::write(&path, bytes).unwrap()))),
                ..Default::default()
            };
            assert_eq!(step_of(&files, &store, true), answer);
            assert_eq!(files.renames.get(), 1);
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, bytes)]);
        }
    }

    #[test]
    fn nothing_is_written_when_no_name_can_be_reserved() {
        let name = format!("{}.json", "a".repeat(245));
        let (folder, path) = Folder::with(&name, DAMAGED);
        for memory in [json!({}), json!({ "a": 1 })] {
            let store = store(&path, memory.clone());
            step_of(&Steered::default(), &store, true).unwrap_err();
            assert_eq!(store.memory(), memory);
            assert_eq!(store.events(), [""; 0]);
        }
        folder.holds(&[(&name, DAMAGED)]);
    }

    #[test]
    fn a_store_that_is_not_open_is_an_error() {
        for bytes in [DAMAGED, "", WHOLE] {
            let (folder, path) = Folder::with(NAME, bytes);
            let answer = step::<FakeStore>(&Steered::default(), &path, || None, true);
            assert_eq!(answer, Err("the store isn't open".into()));
            folder.holds(&[(NAME, bytes)]);
        }
    }

    #[test]
    fn a_step_waits_for_the_file_before_it_looks_for_the_store() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let files = Steered::default();
        let store = store(&path, json!({ "a": 1 }));
        let mut pauses = 0;
        let find = || {
            pauses = files.pauses.get();
            Some(store.clone())
        };
        step(&files, &path, find, false).unwrap();
        assert_eq!((pauses, files.pauses.get()), (4, 4));
        // Five to settle and one under the mutex; then the moved file, once.
        assert_eq!(files.reads_of(&path), 6);
        assert_eq!(files.reads_of(&folder.path(KEPT)), 1);
        assert_eq!(files.reads.borrow().len(), 7);
    }

    #[test]
    fn a_step_settles_first_and_then_waits_for_the_step_before_it() {
        let (_one, moving) = Folder::with(NAME, DAMAGED);
        let (_two, waiting) = Folder::with(NAME, DAMAGED);
        let (says, hears) = mpsc::channel();
        let (lets_go, is_let_go) = mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let said = says.clone();
            scope.spawn(move || {
                let files = Steered {
                    before_rename: Some(Box::new(move || {
                        said.send("moves").unwrap();
                        let _ = is_let_go.recv_timeout(HANG_GUARD);
                    })),
                    ..Default::default()
                };
                step_of(&files, &store(&moving, json!({})), false).unwrap();
            });
            assert_eq!(hears.recv_timeout(HANG_GUARD), Ok("moves"));
            scope.spawn(move || {
                let said = says.clone();
                let files = Steered {
                    in_pause: Some((4, Box::new(move || said.send("settles").unwrap()))),
                    ..Default::default()
                };
                let find = || {
                    says.send("looks").unwrap();
                    Some(store(&waiting, json!({})))
                };
                step(&files, &waiting, find, false).unwrap();
            });
            assert_eq!(hears.recv_timeout(HANG_GUARD), Ok("settles"));
            let too_early = hears.recv_timeout(Duration::from_millis(300));
            assert_eq!(too_early, Err(RecvTimeoutError::Timeout));
            lets_go.send(()).unwrap();
            assert_eq!(hears.recv_timeout(HANG_GUARD), Ok("looks"));
        });
    }

    #[test]
    fn a_second_damaged_file_gets_the_next_name_and_the_mark_keeps_the_first() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        folder.write(KEPT, "the first");
        let first = folder.path(KEPT);
        let marked = json!({ "unchecked": true, "keptAt": first.to_str().unwrap() });
        let store = store(&path, marked.clone());
        let answer = step_of(&Steered::default(), &store, true);
        let second = "settings.json.damaged-2";
        assert_eq!(answer, aside(&folder.path(second), false));
        let both = [(KEPT, "the first"), (second, DAMAGED)];
        folder.holds(&[both[0], both[1], (NAME, &saved(&marked))]);
        folder.write(NAME, DAMAGED);
        let third = "settings.json.damaged-3";
        let answer = step_of(&Steered::default(), &store, false);
        assert_eq!(answer, aside(&folder.path(third), false));
        folder.holds(&[both[0], both[1], (third, DAMAGED)]);
    }

    #[test]
    fn a_failed_save_puts_the_bytes_and_the_memory_back() {
        for memory in [
            json!({}),
            json!({ "unchecked": true }),
            json!({ "unchecked": false, "keptAt": "an earlier one" }),
            json!({ "settings": {} }),
        ] {
            for fails in [Fails::LeavesTheFile, Fails::LeavesItCutOff] {
                for bytes in [DAMAGED, ""] {
                    let (folder, path) = Folder::with(NAME, bytes);
                    let store = failing(&path, memory.clone(), fails);
                    let answer = step_of(&Steered::default(), &store, true);
                    assert_eq!(answer, Err("the disk is full".into()));
                    assert_eq!(store.memory(), memory);
                    folder.holds(&[(NAME, bytes)]);
                }
            }
        }
    }

    #[test]
    fn a_failed_save_leaves_another_programs_file() {
        let beside_kept: &[(&str, &str)] = &[(NAME, WHOLE), (KEPT, DAMAGED)];
        for (bytes, left) in [(DAMAGED, beside_kept), ("", &beside_kept[..1])] {
            for memory in [json!({}), json!({ "a": 1 })] {
                let (folder, path) = Folder::with(NAME, bytes);
                let store = failing(&path, memory.clone(), Fails::BesideAWholeFile);
                let answer = step_of(&Steered::default(), &store, true);
                let wanted = match bytes {
                    "" => Err("the disk is full".into()),
                    _ => aside(&folder.path(KEPT), false),
                };
                assert_eq!(answer, wanted);
                assert_eq!(store.memory(), memory);
                folder.holds(left);
            }
        }
    }

    #[test]
    fn a_failed_save_leaves_a_file_another_program_was_still_filling() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let store = failing(&path, json!({}), Fails::LeavesItCutOff);
        let files = Steered {
            // Four pauses settled the damaged file; the sixth is the undo's second.
            in_pause: Some((6, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
            ..Default::default()
        };
        let answer = step_of(&files, &store, true);
        assert_eq!(answer, aside(&folder.path(KEPT), false));
        assert_eq!(files.pauses.get(), 6);
        assert_eq!(store.memory(), json!({}));
        folder.holds(&[(NAME, WHOLE), (KEPT, DAMAGED)]);
    }

    #[test]
    fn the_way_back_after_a_failed_save_is_tried_again() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let store = failing(&path, json!({}), Fails::LeavesTheFile);
        let files = Steered {
            refused_renames: 2..6,
            ..Default::default()
        };
        let answer = step_of(&files, &store, true);
        assert_eq!(answer, Err("the disk is full".into()));
        // The move, then the way back four times in vain and once more.
        assert_eq!(files.renames.get(), 6);
        assert_eq!(store.memory(), json!({}));
        folder.holds(&[(NAME, DAMAGED)]);
    }

    #[test]
    fn a_whole_file_that_appears_between_two_tries_stays() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        let store = failing(&path, json!({}), Fails::LeavesTheFile);
        let files = Steered {
            refused_renames: 2..3,
            // Four before the move, four before the first try, and the one after it.
            in_pause: Some((9, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
            ..Default::default()
        };
        let answer = step_of(&files, &store, true);
        assert_eq!(answer, aside(&folder.path(KEPT), false));
        assert_eq!(files.renames.get(), 2);
        assert_eq!(store.memory(), json!({}));
        folder.holds(&[(NAME, WHOLE), (KEPT, DAMAGED)]);
    }

    /// The next save from that memory then still says that its values are nobody's choice.
    #[test]
    fn a_failed_save_that_cannot_be_undone_names_the_kept_file_and_stays_marked() {
        for memory in [json!({}), json!({ "a": 1 })] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = failing(&path, memory.clone(), Fails::LeavesTheFile);
            let files = Steered {
                refused_renames: 2..usize::MAX,
                ..Default::default()
            };
            let kept = folder.path(KEPT);
            let failure = failure_of(step_of(&files, &store, true), &kept);
            assert!(failure.ends_with(": no such rename"), "{failure}");
            assert_eq!(files.renames.get(), 6);
            let marked = json!({ "unchecked": true, "keptAt": kept.to_str().unwrap() });
            let has_values = memory != json!({});
            assert_eq!(store.memory(), if has_values { memory } else { marked });
            folder.holds(&[(KEPT, DAMAGED)]);
        }
    }

    /// The way back's reads of the store file, by number: five to settle it, then one before each
    /// further try. Six came before the move.
    const WAY_BACK: Range<usize> = 7..16;

    /// Nobody knows what it holds, so the damaged bytes stay where they are.
    #[test]
    fn a_failed_save_never_replaces_a_file_that_cannot_be_read() {
        for memory in [json!({}), json!({ "a": 1 })] {
            for fails in [Fails::BesideAWholeFile, Fails::LeavesItCutOff] {
                let (folder, path) = Folder::with(NAME, DAMAGED);
                folder.write(KEPT, "the first");
                let store = failing(&path, memory.clone(), fails);
                let files = Steered {
                    refused_reads: (NAME, WAY_BACK.start..usize::MAX),
                    ..Default::default()
                };
                let second = "settings.json.damaged-2";
                let kept = folder.path(second);
                let failure = failure_of(step_of(&files, &store, true), &kept);
                assert!(failure.ends_with(": no such read"), "{failure}");
                assert_eq!(files.reads_of(&path), WAY_BACK.end - 1);
                assert_eq!(files.renames.get(), 1);
                let marked = json!({ "unchecked": true, "keptAt": kept.to_str().unwrap() });
                let has_values = memory != json!({});
                let left = if has_values { &memory } else { &marked };
                assert_eq!(&store.memory(), left);
                let text = saved(left);
                let theirs = match fails {
                    Fails::BesideAWholeFile => WHOLE,
                    _ => &text[..text.len() - 1],
                };
                folder.holds(&[(NAME, theirs), (KEPT, "the first"), (second, DAMAGED)]);
            }
        }
    }

    #[test]
    fn a_file_that_can_be_read_before_the_last_try_back_is_replaced_unless_whole() {
        let replaced: &[(&str, &str)] = &[(NAME, DAMAGED)];
        let both: &[(&str, &str)] = &[(NAME, WHOLE), (KEPT, DAMAGED)];
        for (fails, left) in [
            (Fails::LeavesItCutOff, replaced),
            (Fails::BesideAWholeFile, both),
        ] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = failing(&path, json!({}), fails);
            let files = Steered {
                refused_reads: (NAME, WAY_BACK.start..WAY_BACK.end - 1),
                ..Default::default()
            };
            let answer = step_of(&files, &store, true);
            let wanted = match fails {
                Fails::BesideAWholeFile => aside(&folder.path(KEPT), false),
                _ => Err("the disk is full".into()),
            };
            assert_eq!(answer, wanted);
            assert_eq!(files.reads_of(&path), WAY_BACK.end - 1);
            assert_eq!(store.memory(), json!({}));
            folder.holds(left);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_kept_file_keeps_its_group_and_mode_and_passes_them_on() {
        use std::os::unix::fs::PermissionsExt;
        for (before, after) in [
            (0o600, 0o600),
            (0o640, 0o640),
            (0o666, 0o666),
            (0o440, 0o640),
        ] {
            for (name, kept) in [(NAME, KEPT), (PRS, PRS_KEPT)] {
                for memory in [json!({}), json!({ "a": 1 })] {
                    let (folder, path) = Folder::with(name, DAMAGED);
                    let group = put_in_another_group(&path);
                    std::fs::set_permissions(&path, PermissionsExt::from_mode(before)).unwrap();
                    step_of(&Steered::default(), &store(&path, memory), true).unwrap();
                    let kept = folder.path(kept);
                    assert_eq!(rights(&kept), (group, before), "{name} {before:o}");
                    assert_eq!(rights(&path), (group, after), "{name} {before:o}");
                }
            }
        }
    }

    /// The group and the rights of the file at `path`.
    #[cfg(unix)]
    fn rights(path: &Path) -> (u32, u32) {
        use std::os::unix::fs::MetadataExt;
        let file = std::fs::metadata(path).unwrap();
        (file.gid(), file.mode() & 0o777)
    }

    #[test]
    fn an_answer_crosses_to_the_page_as_its_three_fields() {
        let failed = SetAside {
            failure: Some("no".into()),
            ..SetAside::new(Some(Path::new("x.json.damaged")), false)
        };
        assert_eq!(
            serde_json::to_value(failed).unwrap(),
            json!({ "keptAt": "x.json.damaged", "restored": false, "failure": "no" })
        );
        assert_eq!(
            serde_json::to_value(SetAside::new(None, true)).unwrap(),
            json!({ "keptAt": null, "restored": true, "failure": null })
        );
    }

    #[test]
    fn both_kinds_of_failure_say_which_store_it_was() {
        let kept = Path::new("a.json.damaged");
        let failed = |failure: &str| {
            Ok(Some(SetAside {
                failure: Some(failure.into()),
                ..SetAside::new(Some(kept), false)
            }))
        };
        let named = |answer| named("a.json", answer).map_err(|e| e.to_string());
        let told = "Couldn't set aside a.json: no";
        assert_eq!(named(failed("no")), failed(told));
        assert_eq!(named(Err("no".into())), Err(told.into()));
        assert_eq!(named(aside(kept, true)), aside(kept, true));
        assert_eq!(named(Ok(None)), Ok(None));
    }

    // ------------------------------------- another process's save in between

    #[test]
    fn whole_bytes_that_were_moved_go_back() {
        for has_no_links in [false, true] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, json!({ "a": 1 }));
            let files = Steered {
                before_rename: Some(Box::new(|| std::fs::write(&path, WHOLE).unwrap())),
                has_no_links,
                ..Default::default()
            };
            assert_eq!(step_of(&files, &store, true), Ok(None));
            assert_eq!(files.reads_of(&folder.path(KEPT)), 1);
            assert_eq!(store.memory(), json!({ "a": 1 }));
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, WHOLE)]);
        }
    }

    #[test]
    fn moved_bytes_that_cannot_be_read_at_first_are_read_again() {
        for refused in [1, 4] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, json!({ "a": 1 }));
            let files = Steered {
                before_rename: Some(Box::new(|| std::fs::write(&path, WHOLE).unwrap())),
                refused_reads: (KEPT, 1..refused + 1),
                ..Default::default()
            };
            assert_eq!(step_of(&files, &store, true), Ok(None), "{refused}");
            assert_eq!(files.pauses.get(), 4 + refused);
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, WHOLE)]);
        }
    }

    /// The writer's handle follows the file, so what it writes lands under the store's name.
    #[test]
    fn a_file_another_program_is_filling_goes_back_and_is_filled() {
        for has_no_links in [false, true] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, json!({ "a": 1 }));
            let writer = RefCell::new(None);
            let files = Steered {
                before_rename: Some(Box::new(|| {
                    writer.replace(Some(std::fs::File::create(&path).unwrap()));
                })),
                has_no_links,
                ..Default::default()
            };
            step_of(&files, &store, true).unwrap_err();
            folder.holds(&[(NAME, "")]);
            let mut file = writer.take().unwrap();
            file.write_all(WHOLE.as_bytes()).unwrap();
            drop(file);
            assert_eq!(step_of(&Steered::default(), &store, true), Ok(None));
            assert_eq!(store.events(), [""; 0]);
            folder.holds(&[(NAME, WHOLE)]);
        }
    }

    #[test]
    fn a_newer_store_file_is_never_overwritten() {
        let newer = r#"{"settings":{"theme":"newer"}}"#;
        for (moved, newer) in [DAMAGED, WHOLE, ""]
            .into_iter()
            .flat_map(|moved| [newer, "", "{ cut"].map(|newer| (moved, newer)))
        {
            for has_no_links in [false, true] {
                for memory in [json!({}), json!({ "a": 1 })] {
                    let (folder, path) = Folder::with(NAME, DAMAGED);
                    let store = store(&path, memory.clone());
                    let files = Steered {
                        before_rename: Some(Box::new(|| std::fs::write(&path, moved).unwrap())),
                        after_rename: Some(Box::new(|| std::fs::write(&path, newer).unwrap())),
                        has_no_links,
                        ..Default::default()
                    };
                    let answer = step_of(&files, &store, true);
                    assert_eq!(answer, aside(&folder.path(KEPT), false));
                    assert_eq!(store.memory(), memory);
                    assert_eq!(store.events(), [""; 0]);
                    folder.holds(&[(NAME, newer), (KEPT, moved)]);
                }
            }
        }
    }

    /// The kept bytes can be newer than the memory, so the answer never says "restored".
    #[test]
    fn moved_bytes_that_cannot_go_back_are_replaced_and_named() {
        for moved in [WHOLE, ""] {
            for (memory, mark_unchecked) in [
                (json!({ "a": 1 }), false),
                (json!({ "a": 1 }), true),
                (json!({}), true),
                (json!({}), false),
            ] {
                let (folder, path) = Folder::with(NAME, DAMAGED);
                let store = store(&path, memory.clone());
                let files = Steered {
                    before_rename: Some(Box::new(|| std::fs::write(&path, moved).unwrap())),
                    // The way back without links is a second rename.
                    has_no_links: true,
                    refused_renames: 2..usize::MAX,
                    ..Default::default()
                };
                let answer = step_of(&files, &store, mark_unchecked);
                let kept = folder.path(KEPT);
                assert_eq!(answer, aside(&kept, false));
                let has_values = memory != json!({});
                let marked = json!({ "unchecked": true, "keptAt": kept.to_str().unwrap() });
                let left = if has_values { &memory } else { &marked };
                if has_values || mark_unchecked {
                    assert_eq!(&store.memory(), left);
                    folder.holds(&[(NAME, &saved(left)), (KEPT, moved)]);
                } else {
                    assert_eq!(store.memory(), memory);
                    folder.holds(&[(KEPT, moved)]);
                }
            }
        }
    }

    /// Another process moved the damaged file first and is saving its own.
    #[test]
    fn a_file_that_vanished_before_the_move_is_an_error_until_it_is_whole() {
        let begins = Some("");
        for (at_once, later, is_whole) in [
            (None, None, false),
            (begins, None, false),
            (begins, Some(WHOLE), true),
            (Some(WHOLE), None, true),
        ] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let store = store(&path, json!({ "a": 1 }));
            let write = |bytes: Option<&str>| {
                bytes
                    .iter()
                    .for_each(|bytes| std::fs::write(&path, bytes).unwrap())
            };
            let files = Steered {
                before_rename: Some(Box::new(|| std::fs::remove_file(&path).unwrap())),
                after_rename: Some(Box::new(|| write(at_once))),
                // The first pause after the four before the move.
                in_pause: Some((5, Box::new(|| write(later)))),
                ..Default::default()
            };
            let answer = step_of(&files, &store, true);
            assert_eq!(answer.is_ok(), is_whole, "{answer:?}");
            assert_eq!(answer.unwrap_or_default(), None);
            assert_eq!(store.events(), [""; 0]);
            let left = later.or(at_once).map(|bytes| (NAME, bytes));
            folder.holds(left.as_slice());
        }
    }

    // ----------------------------------------------------------- the guard

    #[test]
    fn at_exit_only_a_useless_file_beside_values_is_repaired() {
        let unreadable = || StoreFile::Unreadable(io::Error::other("held"));
        for (file, with_values, without) in [
            (StoreFile::Object(Map::new()), AtExit::Close, AtExit::Close),
            (unreadable(), AtExit::Close, AtExit::Close),
            (StoreFile::Missing, AtExit::Close, AtExit::Close),
            (StoreFile::Damaged, AtExit::Repair, AtExit::Close),
            (StoreFile::Empty, AtExit::Repair, AtExit::Close),
        ] {
            assert_eq!(at_exit(&file, true), with_values, "{}", kind(&file));
            assert_eq!(at_exit(&file, false), without, "{}", kind(&file));
        }
    }

    type BeforeOpen<'a> = Box<dyn Fn(&FakeApp, usize) + 'a>;

    /// An app whose stores share one list of events.
    struct FakeApp<'a> {
        folder: &'a Folder,
        stores: Mutex<Vec<Arc<FakeStore>>>,
        events: Events,
        cannot_list: bool,
        listings: Cell<usize>,
        /// Runs before each answer to `open`, with the number of answers before it.
        before_open: Option<BeforeOpen<'a>>,
        opens: Cell<usize>,
    }

    impl<'a> FakeApp<'a> {
        fn new(folder: &'a Folder) -> Self {
            Self {
                folder,
                stores: Mutex::default(),
                events: Events::default(),
                cannot_list: false,
                listings: Cell::new(0),
                before_open: None,
                opens: Cell::new(0),
            }
        }
        fn open_one(&self, name: &str, memory: Value, fails: Option<Fails>) {
            self.stores.lock().unwrap().push(Arc::new(FakeStore {
                fails,
                events: self.events.clone(),
                ..FakeStore::new(&self.folder.path(name), memory)
            }));
        }
        fn quit(&self, files: &Steered) -> Vec<String> {
            let mut lines = Vec::new();
            quit(self, files, &mut |line| lines.push(line));
            for line in &lines {
                assert!(!line.contains(MARKER), "{line}");
            }
            lines
        }
        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
        fn still_open(&self) -> Vec<Arc<FakeStore>> {
            let stores = self.stores.lock().unwrap();
            let is_open = |store: &&Arc<FakeStore>| store.is_open.load(Ordering::Relaxed);
            stores.iter().filter(is_open).cloned().collect()
        }
    }

    impl OpenStores for FakeApp<'_> {
        type Store = FakeStore;
        fn open(&self) -> Vec<Arc<FakeStore>> {
            if let Some(hook) = &self.before_open {
                hook(self, self.opens.get());
            }
            self.opens.set(self.opens.get() + 1);
            self.still_open()
        }
        fn listed(&self, _: &mut dyn FnMut(String)) -> io::Result<Listed<FakeStore>> {
            self.listings.set(self.listings.get() + 1);
            if self.cannot_list {
                return Err(ErrorKind::PermissionDenied.into());
            }
            let mut stores = self.still_open();
            stores.retain(|store| store.path.exists());
            let listed = stores.into_iter().map(|store| (store.path.clone(), store));
            Ok(listed.collect())
        }
    }

    #[test]
    fn only_store_files_are_listed() {
        let folder = Folder::new();
        for name in [
            NAME,
            KEPT,
            "coldstart-b2-notes.json",
            "coldstart-b2-notes.json.damaged-2",
            "notes.json.lock",
            "notes.txt",
            "json",
        ] {
            folder.write(name, "");
        }
        let mut lines = Vec::new();
        let mut files = store_files(folder.0.path(), &mut |line| lines.push(line)).unwrap();
        files.sort();
        assert_eq!(
            files,
            [folder.path("coldstart-b2-notes.json"), folder.path(NAME)]
        );
        assert_eq!(lines, [""; 0]);
        store_files(&folder.path("none"), &mut |_| {}).unwrap_err();
    }

    #[test]
    fn an_entry_that_cannot_be_read_is_skipped_and_logged() {
        let bad = || Err(io::Error::other("no such entry"));
        let good = |name: &str| Ok(PathBuf::from(name));
        let mut lines = Vec::new();
        let entries = [good("a.json"), bad(), bad(), good("b.json"), bad()];
        let files = only_stores(entries.into_iter(), &mut |line| lines.push(line));
        assert_eq!(files, [Path::new("a.json"), Path::new("b.json")]);
        let line = "couldn't read an app-data entry at exit: no such entry";
        assert_eq!(lines, [line; 3]);

        let mut lines = Vec::new();
        let forever = std::iter::repeat_with(bad);
        assert!(only_stores(forever, &mut |line| lines.push(line)).is_empty());
        assert_eq!(lines, [line; 5]);
    }

    #[test]
    fn a_quit_repairs_what_holds_nothing_usable_and_leaves_the_rest() {
        let folder = Folder::new();
        let app = FakeApp::new(&folder);
        let values = json!({ "notes": 1 });
        for (name, bytes) in [
            ("a-damaged.json", DAMAGED),
            ("b-empty.json", ""),
            ("coldstart-b2-notes.json", DAMAGED),
            ("d-whole.json", WHOLE),
        ] {
            folder.write(name, bytes);
            app.open_one(name, values.clone(), None);
        }
        folder.write("e-no-memory.json", DAMAGED);
        app.open_one("e-no-memory.json", json!({ "unchecked": true }), None);
        app.open_one("f-gone.json", values.clone(), None);
        folder.write("notes.json", DAMAGED);

        let files = Steered::default();
        assert_eq!(app.quit(&files), [""; 0]);
        let values = saved(&values);
        folder.holds(&[
            ("a-damaged.json", &values),
            ("a-damaged.json.damaged", DAMAGED),
            ("b-empty.json", &values),
            ("coldstart-b2-notes.json", &values),
            ("coldstart-b2-notes.json.damaged", DAMAGED),
            ("d-whole.json", WHOLE),
            ("e-no-memory.json", DAMAGED),
            // Not open here, so it's another instance's to repair.
            ("notes.json", DAMAGED),
        ]);
        assert_eq!(
            app.events(),
            [
                "save under its lock a-damaged.json",
                "save under its lock b-empty.json",
                "save under its lock coldstart-b2-notes.json",
                "close a-damaged.json",
                "close b-empty.json",
                "close coldstart-b2-notes.json",
                "close d-whole.json",
                "close e-no-memory.json",
                "close f-gone.json",
            ]
        );
        assert_eq!(files.pauses.get(), 4);
        // Five to settle, one under the store's lock.
        assert_eq!(files.reads_of(&folder.path("a-damaged.json")), 6);
        assert_eq!(files.reads_of(&folder.path("e-no-memory.json")), 0);
    }

    /// Another program can hold the file against a move, or against every read, right when the
    /// guard needs it.
    #[test]
    fn a_quit_waits_for_a_file_that_is_held_for_a_moment() {
        for (refused_renames, refused_reads) in [(1..5, 0..0), (0..0, 6..10)] {
            let (folder, _) = Folder::with(NAME, DAMAGED);
            let app = FakeApp::new(&folder);
            let memory = json!({ "a": 1 });
            app.open_one(NAME, memory.clone(), None);
            let files = Steered {
                refused_renames,
                // Five reads settled it.
                refused_reads: (NAME, refused_reads),
                ..Default::default()
            };
            assert_eq!(app.quit(&files), [""; 0]);
            assert_eq!(files.pauses.get(), 8);
            folder.holds(&[(NAME, &saved(&memory)), (KEPT, DAMAGED)]);
        }
    }

    #[test]
    fn a_quit_that_can_neither_save_nor_undo_logs_the_cause_and_the_kept_file() {
        let (folder, _) = Folder::with(NAME, DAMAGED);
        let app = FakeApp::new(&folder);
        app.open_one(NAME, json!({ "a": 1 }), Some(Fails::LeavesTheFile));
        let files = Steered {
            refused_renames: 2..usize::MAX,
            ..Default::default()
        };
        let line = format!(
            "couldn't repair settings.json at exit: the disk is full. The damaged file is now \
             {}, because it couldn't be moved back: no such rename",
            folder.path(KEPT).display()
        );
        assert_eq!(app.quit(&files), [line]);
        folder.holds(&[(KEPT, DAMAGED)]);
    }

    /// Right after the move, or while our own save failed.
    #[test]
    fn a_quit_beside_another_programs_save_logs_the_kept_file_and_closes() {
        for fails in [None, Some(Fails::BesideAWholeFile)] {
            let (folder, path) = Folder::with(NAME, DAMAGED);
            let app = FakeApp::new(&folder);
            app.open_one(NAME, json!({ "a": 1 }), fails);
            let write = || std::fs::write(&path, WHOLE).unwrap();
            let files = Steered {
                after_rename: fails.is_none().then(|| Box::new(write) as Hook),
                ..Default::default()
            };
            let line = format!(
                "another program was saving settings.json at exit. The file that was there is now {}",
                folder.path(KEPT).display()
            );
            assert_eq!(app.quit(&files), [line]);
            assert_eq!(app.still_open().len(), 0);
            folder.holds(&[(NAME, WHOLE), (KEPT, DAMAGED)]);
        }
    }

    #[test]
    fn a_file_that_is_whole_by_the_time_its_lock_is_taken_stays() {
        let (folder, path) = Folder::with(NAME, DAMAGED);
        folder.write("first.json", DAMAGED);
        let app = FakeApp::new(&folder);
        app.open_one("first.json", json!({ "a": 1 }), None);
        app.open_one(NAME, json!({ "a": 1 }), None);
        let files = Steered {
            // Settled as damaged, then saved by another program during the first repair.
            after_rename: Some(Box::new(|| std::fs::write(&path, WHOLE).unwrap())),
            ..Default::default()
        };
        assert_eq!(app.quit(&files), [""; 0]);
        assert_eq!(files.reads_of(&path), 6);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), WHOLE);
        assert!(!folder.path(KEPT).exists());
    }

    #[test]
    fn every_store_is_closed_and_closed_last() {
        for (cannot_list, fails) in [(true, None), (false, Some(Fails::LeavesItCutOff))] {
            let (folder, _) = Folder::with(NAME, DAMAGED);
            let mut app = FakeApp::new(&folder);
            app.cannot_list = cannot_list;
            app.open_one(NAME, json!({ "a": 1 }), fails);
            app.open_one("no-file.json", json!({ "a": 1 }), None);
            app.open_one("nothing.json", json!({}), None);
            let lines = app.quit(&Steered::default());
            assert_eq!(lines.len(), 1, "{lines:?}");
            assert!(lines[0].contains("at exit: "), "{lines:?}");
            assert!(app.still_open().is_empty());
            let mut events = app.events();
            let closed = events.split_off(events.len() - 3);
            let wanted = [NAME, "no-file.json", "nothing.json"].map(|name| format!("close {name}"));
            assert_eq!(closed, wanted);
            assert_eq!(events.is_empty(), cannot_list, "{events:?}");
            folder.holds(&[(NAME, DAMAGED)]);
        }
    }

    #[test]
    fn a_store_that_opens_during_a_round_is_closed_in_the_next() {
        let folder = Folder::new();
        folder.write("late.json", DAMAGED);
        let mut app = FakeApp::new(&folder);
        app.open_one(NAME, json!({}), None);
        app.before_open = Some(Box::new(|app, opens| {
            if opens == 1 {
                app.open_one("late.json", json!({ "a": 1 }), None);
            }
        }));
        assert_eq!(app.quit(&Steered::default()), [""; 0]);
        assert_eq!(
            app.events(),
            [
                "close settings.json",
                "save under its lock late.json",
                "close late.json"
            ]
        );
        assert_eq!((app.listings.get(), app.opens.get()), (2, 4));
    }

    #[test]
    fn stores_that_keep_opening_end_in_a_log_line() {
        let folder = Folder::new();
        let mut app = FakeApp::new(&folder);
        app.before_open = Some(Box::new(|app, opens| {
            let name = format!("{opens}.json");
            app.folder.write(&name, WHOLE);
            app.open_one(&name, json!({ "a": 1 }), None);
        }));
        let files = Steered::default();
        assert_eq!(
            app.quit(&files),
            ["1 app-data stores were still open at exit"; 2]
        );
        // Before the wait and after it. The one that was left is looked at in the second.
        assert_eq!(app.listings.get(), 2 * 5);
        assert_eq!(files.reads.borrow().len(), 2 * 5 + 1);
        let wanted: Vec<_> = (0..21).map(|i| format!("close {i}.json")).collect();
        assert_eq!(app.events(), wanted);
    }

    // ------------------------------------------------------- the whole save

    const PRS: &str = "local-prs.json";
    const ISSUES: &str = "local-issues.json";
    const DISK_FULL: i32 = if cfg!(windows) { 112 } else { 28 };
    /// Windows' sharing violation. Elsewhere the number is another error, and none is tried again.
    const HELD: i32 = 32;

    fn refusing(writes: Range<usize>, code: i32) -> Steered<'static> {
        Steered {
            refused_writes: (writes, code),
            ..Default::default()
        }
    }

    fn whole_of(path: &Path) -> usize {
        path.file_name().and_then(saved_whole).unwrap()
    }

    fn save_of(files: &Steered, store: &Arc<FakeStore>) -> Result<(), String> {
        let find = || Some(store.clone());
        save_found(files, &store.path, whole_of(&store.path), find)
    }

    /// Two repositories with every kind of approval, and what neither a list nor a record is.
    /// `with` = as they are, else as a repair leaves them.
    fn records(with: bool) -> Value {
        let commit = "a1".repeat(20);
        let pr = |id: &str, approved: Value, names_commit: bool| {
            let mut pr = json!({ "id": id, "title": MARKER, "approved": approved });
            if names_commit {
                pr["approvedCommit"] = json!(commit);
            }
            match with {
                true => pr,
                false => json!({ "id": id, "title": MARKER, "approved": false }),
            }
        };
        json!({
            "C:/r/.git": [
                pr("both", json!(true), true),
                { "id": "neither", "approved": false },
                pr("mark alone", json!(true), false),
                null,
                7,
            ],
            "/home/r/.git": [
                pr("commit alone", json!(false), true),
                pr("odd mark", json!("true"), false),
                { "id": "no fields" },
            ],
            "no list": { "approved": true, "approvedCommit": commit },
            "nothing": null,
            "unapproved": [{ "id": "x", "approved": null }],
        })
    }

    #[test]
    fn the_stores_that_are_saved_whole_are_known_by_every_name_of_theirs() {
        assert_eq!(SAVED_WHOLE[LOCAL_PRS], PRS);
        for (whole, store) in SAVED_WHOLE.into_iter().enumerate() {
            for start in ["", "coldstart-", "coldstart-a1-", "coldstart-a-1-"] {
                let name = format!("{start}{store}");
                assert_eq!(saved_whole(name.as_ref()), Some(whole), "{name}");
                assert_eq!(whole_or_refused(&name).unwrap(), whole, "{name}");
            }
            for name in [
                format!("my-{store}"),
                format!("my-coldstart-{store}"),
                format!("coldstart{store}"),
                format!("coldstart--{store}"),
                format!("coldstart-a1{store}"),
                format!("{store}.damaged"),
                format!("a{store}"),
            ] {
                assert_eq!(saved_whole(name.as_ref()), None, "{name}");
                let refused = whole_or_refused(&name).unwrap_err();
                let is_named =
                    matches!(&refused, AppError::InvalidArgument(e) if e.contains(&name));
                assert!(is_named, "{refused}");
            }
        }
        whole_or_refused(NAME).unwrap_err();
    }

    #[test]
    fn a_whole_save_writes_exactly_the_memory() {
        for before in [None, Some(""), Some(DAMAGED), Some(WHOLE)] {
            let folder = Folder::new();
            if let Some(before) = before {
                folder.write(PRS, before);
            }
            let memory = records(true);
            let store = store(&folder.path(PRS), memory.clone());
            let files = Steered::default();
            assert_eq!(save_of(&files, &store), Ok(()));
            assert_eq!((files.writes.get(), files.pauses.get()), (1, 0));
            // Neither the plugin's save nor a look at what the page has just read.
            assert_eq!(store.events(), [""; 0]);
            assert_eq!(files.reads.borrow().len(), 0);
            assert_eq!(store.memory(), memory);
            folder.holds(&[(PRS, &saved(&memory))]);
            let bytes = std::fs::read(folder.path(PRS)).unwrap();
            let plugin: HashMap<String, Value> = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(Value::Object(plugin.into_iter().collect()), memory);
        }
    }

    #[test]
    fn a_refused_whole_save_leaves_the_old_file_and_the_memory() {
        let (folder, path) = Folder::with(PRS, WHOLE);
        let store = store(&path, records(true));
        let files = refusing(1..usize::MAX, DISK_FULL);
        let cause = save_of(&files, &store).unwrap_err();
        let told = io::Error::from_raw_os_error(DISK_FULL).to_string();
        assert_eq!(cause, told);
        assert_eq!((files.writes.get(), files.pauses.get()), (1, 0));
        assert_eq!(store.memory(), records(true));
        folder.holds(&[(PRS, WHOLE)]);
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_no_refused_save_is_tried_again() {
        for code in [5, HELD] {
            let (folder, path) = Folder::with(PRS, WHOLE);
            let files = refusing(1..usize::MAX, code);
            save_of(&files, &store(&path, json!({ "a": 1 }))).unwrap_err();
            assert_eq!((files.writes.get(), files.pauses.get()), (1, 0));
            folder.holds(&[(PRS, WHOLE)]);
        }
    }

    #[test]
    fn a_whole_save_of_a_store_that_is_not_open_is_an_error() {
        let (folder, path) = Folder::with(PRS, WHOLE);
        let files = Steered::default();
        let answer = save_found::<FakeStore>(&files, &path, LOCAL_PRS, || None);
        assert_eq!(answer, Err("the store isn't open".into()));
        assert_eq!(files.writes.get(), 0);
        folder.holds(&[(PRS, WHOLE)]);
    }

    /// The store under a name can be another object than the one the change was set in.
    #[test]
    fn a_store_is_found_only_as_the_object_that_is_open_under_its_name() {
        let (one, other) = (Arc::new(1), Arc::new(1));
        let found = if_same(Some(one.clone()), Some(one.clone()));
        assert!(found.is_some_and(|found| Arc::ptr_eq(&found, &one)));
        for (by_id, by_name) in [
            (Some(&one), Some(&other)),
            (Some(&one), None),
            (None, Some(&one)),
            (None, None),
        ] {
            assert_eq!(if_same(by_id.cloned(), by_name.cloned()), None);
        }
    }

    /// Opens `path` as many programs do: others can read and write it, and nobody can delete or
    /// replace it.
    #[cfg(windows)]
    fn held_against_a_rename(path: &Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ_AND_WRITE: u32 = 3;
        let mut options = std::fs::OpenOptions::new();
        let options = options.read(true).share_mode(FILE_SHARE_READ_AND_WRITE);
        options.open(path).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn a_whole_save_of_a_file_another_program_holds_is_tried_five_times() {
        let (folder, path) = Folder::with(PRS, WHOLE);
        let store = store(&path, records(true));
        let held = held_against_a_rename(&path);
        let files = Steered::default();
        let cause = save_of(&files, &store).unwrap_err();
        assert!(cause.contains("os error 5"), "{cause}");
        assert_eq!((files.writes.get(), files.pauses.get()), (5, 4));
        assert_eq!(store.memory(), records(true));
        // No temp file either.
        folder.holds(&[(PRS, WHOLE)]);
        drop(held);
        assert_eq!(save_of(&Steered::default(), &store), Ok(()));
        folder.holds(&[(PRS, &saved(&records(true)))]);
    }

    #[cfg(windows)]
    #[test]
    fn a_whole_save_of_a_file_another_program_lets_go_of_works() {
        for pause in 1..=4 {
            let (folder, path) = Folder::with(PRS, WHOLE);
            let memory = json!({ "a": 1 });
            let store = store(&path, memory.clone());
            let held = RefCell::new(Some(held_against_a_rename(&path)));
            let files = Steered {
                in_pause: Some((pause, Box::new(|| drop(held.take())))),
                ..Default::default()
            };
            // The file is whole all the while: the page's lock keeps the others out.
            assert_eq!(save_of(&files, &store), Ok(()));
            assert_eq!((files.writes.get(), files.pauses.get()), (pause + 1, pause));
            folder.holds(&[(PRS, &saved(&memory))]);
        }
    }

    #[cfg(windows)]
    #[test]
    fn only_a_file_that_is_held_open_is_tried_again() {
        for (code, tries) in [(5, 5), (HELD, 5), (DISK_FULL, 1), (2, 1), (1224, 1)] {
            let (folder, path) = Folder::with(PRS, WHOLE);
            let files = refusing(1..usize::MAX, code);
            let cause = save_of(&files, &store(&path, json!({ "a": 1 }))).unwrap_err();
            assert!(cause.contains(&format!("os error {code})")), "{cause}");
            let counted = (files.writes.get(), files.pauses.get());
            assert_eq!(counted, (tries, tries - 1), "{code}");
            folder.holds(&[(PRS, WHOLE)]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_whole_save_keeps_the_files_mode_and_its_link() {
        use std::os::unix::fs::PermissionsExt;
        let (folder, target) = Folder::with("elsewhere.json", WHOLE);
        std::fs::set_permissions(&target, PermissionsExt::from_mode(0o600)).unwrap();
        let link = folder.path(PRS);
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let memory = json!({ "a": 1 });
        save_of(&Steered::default(), &store(&link, memory.clone())).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
        let mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        folder.holds(&[("elsewhere.json", &saved(&memory)), (PRS, &saved(&memory))]);
    }

    /// Runs `job` on another thread; the channel hears its end.
    fn beside<'scope>(
        scope: &'scope std::thread::Scope<'scope, '_>,
        job: impl FnOnce() + Send + 'scope,
    ) -> mpsc::Receiver<()> {
        let (says, hears) = mpsc::channel();
        scope.spawn(move || {
            job();
            let _ = says.send(());
        });
        hears
    }

    /// Says that it was reached, then waits to be let go.
    fn stops(says: mpsc::Sender<()>, is_let_go: mpsc::Receiver<()>) -> Hook<'static> {
        Box::new(move || {
            says.send(()).unwrap();
            let _ = is_let_go.recv_timeout(HANG_GUARD);
        })
    }

    const TOO_EARLY: Duration = Duration::from_millis(300);

    /// `busy` stops where it is steered to, and a whole save of `name` ends meanwhile.
    #[track_caller]
    fn saves_beside(name: &str, busy: impl FnOnce(Hook<'static>) + Send) {
        let (_folder, path) = Folder::with(name, WHOLE);
        std::thread::scope(|scope| {
            let (says, is_there) = mpsc::channel();
            let (lets_go, is_let_go) = mpsc::channel();
            let ended = beside(scope, move || busy(stops(says, is_let_go)));
            assert_eq!(is_there.recv_timeout(HANG_GUARD), Ok(()));
            let saved = beside(scope, move || {
                save_of(&Steered::default(), &store(&path, json!({}))).unwrap();
            });
            let answer = saved.recv_timeout(HANG_GUARD / 4);
            lets_go.send(()).unwrap();
            assert_eq!(answer, Ok(()), "the save waits for the other store");
            assert_eq!(ended.recv_timeout(HANG_GUARD), Ok(()));
        });
    }

    #[test]
    fn a_whole_save_waits_for_neither_a_step_nor_a_save_of_another_store() {
        for (name, other) in [(PRS, ISSUES), (ISSUES, PRS)] {
            let (_one, damaged) = Folder::with(other, DAMAGED);
            let (_two, whole) = Folder::with(other, WHOLE);
            let store_at = |path: &Path| store(path, json!({ "a": 1 }));
            saves_beside(name, |hook| {
                let files = Steered {
                    before_rename: Some(hook),
                    ..Default::default()
                };
                step_of(&files, &store_at(&damaged), false).unwrap();
            });
            std::fs::write(&damaged, "").unwrap();
            // The step's own whole save.
            saves_beside(name, |hook| {
                let files = Steered {
                    before_write: Some(hook),
                    ..Default::default()
                };
                step_of(&files, &store_at(&damaged), false).unwrap();
            });
            saves_beside(name, |hook| {
                let files = Steered {
                    before_write: Some(hook),
                    ..Default::default()
                };
                save_of(&files, &store_at(&whole)).unwrap();
            });
        }
    }

    /// `second` must not get to where it speaks before `first`, which stops right before its
    /// write, was let go.
    #[track_caller]
    fn comes_after(
        first: impl FnOnce(Steered) + Send,
        second: impl FnOnce(mpsc::Sender<()>) + Send,
    ) {
        std::thread::scope(|scope| {
            let (says, writes) = mpsc::channel();
            let (lets_go, is_let_go) = mpsc::channel();
            let ended = beside(scope, move || {
                first(Steered {
                    before_write: Some(stops(says, is_let_go)),
                    ..Default::default()
                });
            });
            assert_eq!(writes.recv_timeout(HANG_GUARD), Ok(()));
            let (says, reached) = mpsc::channel();
            let (starts, runs) = mpsc::channel();
            let second = beside(scope, move || {
                starts.send(()).unwrap();
                second(says);
            });
            assert_eq!(runs.recv_timeout(HANG_GUARD), Ok(()));
            let too_early = reached.recv_timeout(TOO_EARLY);
            assert_eq!(too_early, Err(RecvTimeoutError::Timeout));
            lets_go.send(()).unwrap();
            assert_eq!(reached.recv_timeout(HANG_GUARD), Ok(()));
            for end in [ended, second] {
                assert_eq!(end.recv_timeout(HANG_GUARD), Ok(()));
            }
        });
    }

    #[test]
    fn a_second_whole_save_waits_for_the_first_before_it_looks_for_its_store() {
        let (folder, path) = Folder::with(PRS, WHOLE);
        let newer = json!({ "n": 2 });
        let (first, second) = (store(&path, json!({ "n": 1 })), store(&path, newer.clone()));
        comes_after(
            |files| save_of(&files, &first).unwrap(),
            |says| {
                let find = || {
                    says.send(()).unwrap();
                    Some(second.clone())
                };
                save_found(&Steered::default(), &path, LOCAL_PRS, find).unwrap();
            },
        );
        folder.holds(&[(PRS, &saved(&newer))]);
    }

    #[test]
    fn a_whole_save_waits_for_a_repair_that_is_saving() {
        for bytes in ["", DAMAGED] {
            let (_folder, path) = Folder::with(PRS, bytes);
            let store = store(&path, json!({ "a": 1 }));
            comes_after(
                |files| drop(step_of(&files, &store, false).unwrap()),
                |says| {
                    let find = || {
                        says.send(()).unwrap();
                        Some(store.clone())
                    };
                    save_found(&Steered::default(), &path, LOCAL_PRS, find).unwrap();
                },
            );
        }
    }

    #[test]
    fn a_quit_waits_for_a_running_whole_save_and_a_later_one_finds_no_store() {
        for (whole, name) in SAVED_WHOLE.into_iter().enumerate() {
            let (folder, path) = Folder::with(name, WHOLE);
            let memory = json!({ "a": 1 });
            let store = store(&path, memory.clone());
            comes_after(
                |files| save_of(&files, &store).unwrap(),
                |says| {
                    let app = FakeApp::new(&folder);
                    app.stores.lock().unwrap().push(store.clone());
                    assert_eq!(app.quit(&Steered::default()), [""; 0]);
                    says.send(()).unwrap();
                },
            );
            assert_eq!(store.events(), [format!("close {name}")]);
            let find = || Some(store.clone()).filter(|store| store.is_open.load(Ordering::Relaxed));
            let late = save_found(&Steered::default(), &path, whole, find);
            assert_eq!(late, Err("the store isn't open".into()));
            folder.holds(&[(name, &saved(&memory))]);
        }
    }

    /// On one thread: a save that waited for the quit would hold its mutex meanwhile, which another
    /// test's quit waits for with ours in hand.
    #[test]
    fn a_store_that_opens_again_while_the_quit_waits_is_closed_too() {
        for name in SAVED_WHOLE {
            let (folder, path) = Folder::with(name, WHOLE);
            // From the file as it was before the save.
            let again = store(&path, serde_json::from_str(WHOLE).unwrap());
            let newer = saved(&json!({ "a": 1 }));
            let mut app = FakeApp::new(&folder);
            app.open_one(name, json!({ "a": 1 }), None);
            app.before_open = Some(Box::new(|app, opens| match opens {
                // The first round's last answer, nothing. The save ends in the wait after it.
                1 => std::fs::write(&path, &newer).unwrap(),
                2 => app.stores.lock().unwrap().push(again.clone()),
                _ => {}
            }));
            assert_eq!(app.quit(&Steered::default()), [""; 0]);
            assert!(!again.is_open.load(Ordering::Relaxed), "{name}");
            assert_eq!(again.events(), [format!("close {name}")]);
            folder.holds(&[(name, &newer)]);
        }
    }

    // ------------------------------------------------ the repair of records

    /// Repairs `name` over `bytes` in the step or at the quit, and answers the store.
    fn repaired(
        folder: &Folder,
        name: &str,
        bytes: &str,
        at_quit: bool,
        files: &Steered,
    ) -> Arc<FakeStore> {
        folder.write(name, bytes);
        if at_quit {
            let app = FakeApp::new(folder);
            app.open_one(name, records(true), None);
            assert_eq!(app.quit(files), [""; 0]);
            let stores = app.stores.lock().unwrap();
            return stores[0].clone();
        }
        let store = store(&folder.path(name), records(true));
        let kept = (!bytes.is_empty()).then(|| folder.path(&format!("{name}.damaged")));
        let answer = step_of(files, &store, false);
        assert_eq!(answer, Ok(Some(SetAside::new(kept.as_deref(), true))));
        store
    }

    #[test]
    fn a_repair_of_local_prs_leaves_every_approval_out() {
        for name in [
            PRS,
            "coldstart-local-prs.json",
            "coldstart-a1-local-prs.json",
        ] {
            for (bytes, at_quit) in [("", false), ("", true), (DAMAGED, false), (DAMAGED, true)] {
                let folder = Folder::new();
                let files = Steered::default();
                let store = repaired(&folder, name, bytes, at_quit, &files);
                assert_eq!(store.memory(), records(false), "{name} {at_quit}");
                // What didn't change isn't set, since the page can be setting it.
                let sets = store.sets.lock().unwrap().clone();
                assert_eq!(sets, ["/home/r/.git", "C:/r/.git"]);
                assert_eq!(files.writes.get(), 1);
                assert!(!store.events().iter().any(|event| event.starts_with("save")));
                let (text, kept) = (saved(&records(false)), format!("{name}.damaged"));
                let left = [(name, &*text), (&*kept, DAMAGED)];
                folder.holds(&left[..if bytes.is_empty() { 1 } else { 2 }]);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_repair_by_the_page_or_at_the_quit_opens_the_file_to_no_other_group() {
        use std::os::unix::fs::PermissionsExt;
        for at_quit in [false, true] {
            let (folder, path) = Folder::with(PRS, DAMAGED);
            let group = put_in_another_group(&path);
            std::fs::set_permissions(&path, PermissionsExt::from_mode(0o640)).unwrap();
            // It writes the same bytes into that file.
            repaired(&folder, PRS, DAMAGED, at_quit, &Steered::default());
            folder.holds(&[(PRS, &saved(&records(false))), (PRS_KEPT, DAMAGED)]);
            for file in [&path, &folder.path(PRS_KEPT)] {
                assert_eq!(rights(file), (group, 0o640), "{at_quit}");
            }
        }
    }

    #[test]
    fn a_repair_of_any_other_store_changes_no_value() {
        for name in [
            ISSUES,
            "coldstart-a1-local-issues.json",
            NAME,
            "my-local-prs.json",
        ] {
            let is_whole = name.ends_with(ISSUES);
            for (bytes, at_quit) in [("", false), ("", true), (DAMAGED, false), (DAMAGED, true)] {
                let folder = Folder::new();
                let files = Steered::default();
                let store = repaired(&folder, name, bytes, at_quit, &files);
                assert_eq!(store.memory(), records(true), "{name} {at_quit}");
                assert_eq!(*store.sets.lock().unwrap(), [""; 0]);
                let plugin_saved = store.events().iter().any(|event| event.starts_with("save"));
                assert_eq!(
                    (files.writes.get(), plugin_saved),
                    (is_whole.into(), !is_whole)
                );
                let (text, kept) = (saved(&records(true)), format!("{name}.damaged"));
                let left = [(name, &*text), (&*kept, DAMAGED)];
                folder.holds(&left[..if bytes.is_empty() { 1 } else { 2 }]);
            }
        }
    }

    /// The page adds a record under the second key while the first one's approvals go.
    #[test]
    fn a_set_beside_the_drop_of_approvals_stays() {
        let store = store(Path::new(PRS), records(true));
        let added = |approved: bool| json!([{ "id": "added", "approved": approved }]);
        *store.beside_set.lock().unwrap() = Some(("C:/r/.git", added(true)));
        drop_approvals(&*store);
        let mut wanted = records(false);
        wanted["C:/r/.git"] = added(false);
        assert_eq!(store.memory(), wanted);
        assert_eq!(*store.sets.lock().unwrap(), ["/home/r/.git", "C:/r/.git"]);
    }

    /// The page puts its approvals back after ours are gone and before the values to write are
    /// taken, or between two tries, which only Windows has.
    #[test]
    fn a_repair_writes_no_approval_that_a_set_beside_it_puts_back() {
        let key = "C:/r/.git";
        let one = |with: bool| json!({ key: records(with)[key] });
        for (bytes, is_between_tries) in
            [("", false), (DAMAGED, false), ("", true), (DAMAGED, true)]
        {
            if is_between_tries && !cfg!(windows) {
                continue;
            }
            let (folder, path) = Folder::with(PRS, bytes);
            let store = store(&path, one(true));
            let put_back = || store.set(key, one(true)[key].clone());
            let files = if is_between_tries {
                Steered {
                    in_pauses: Some(Box::new(|_| put_back())),
                    ..refusing(1..2, HELD)
                }
            } else {
                *store.beside_set.lock().unwrap() = Some((key, one(true)[key].clone()));
                Steered::default()
            };
            let answer = step_of(&files, &store, false).unwrap().unwrap();
            assert!(answer.restored);
            assert_eq!(files.writes.get(), 1 + usize::from(is_between_tries));
            assert_eq!(store.memory(), one(true), "the page's own set stands");
            let text = saved(&one(false));
            let left = [(PRS, &*text), (PRS_KEPT, DAMAGED)];
            folder.holds(&left[..if bytes.is_empty() { 1 } else { 2 }]);
        }
    }

    const PRS_KEPT: &str = "local-prs.json.damaged";

    /// The bytes that were moved can say that an approval was withdrawn.
    #[test]
    fn approvals_stay_out_when_another_programs_save_cannot_go_back() {
        let (folder, path) = Folder::with(PRS, DAMAGED);
        let store = store(&path, records(true));
        let files = Steered {
            before_rename: Some(Box::new(|| std::fs::write(&path, WHOLE).unwrap())),
            has_no_links: true,
            refused_renames: 2..usize::MAX,
            ..Default::default()
        };
        let answer = step_of(&files, &store, false);
        assert_eq!(answer, aside(&folder.path(PRS_KEPT), false));
        assert_eq!(store.memory(), records(false));
        folder.holds(&[(PRS, &saved(&records(false))), (PRS_KEPT, WHOLE)]);
    }

    #[test]
    fn a_newer_local_prs_keeps_its_approvals() {
        let newer = saved(&records(true));
        for bytes in ["", DAMAGED] {
            let (folder, path) = Folder::with(PRS, bytes);
            let store = store(&path, records(true));
            let write = || std::fs::write(&path, &newer).unwrap();
            let is_damaged = !bytes.is_empty();
            let files = Steered {
                after_rename: Some(Box::new(write)),
                // The last read before the mutex: the page's save ends while the step waits.
                after_read: (!is_damaged).then(|| (6, Box::new(write) as Hook)),
                ..Default::default()
            };
            let answer = step_of(&files, &store, false);
            let kept = folder.path(PRS_KEPT);
            assert_eq!(
                answer,
                if is_damaged {
                    aside(&kept, false)
                } else {
                    Ok(None)
                }
            );
            assert_eq!(store.memory(), records(true));
            assert_eq!(files.writes.get(), 0);
            let left = [(PRS, &*newer), (PRS_KEPT, DAMAGED)];
            folder.holds(&left[..if is_damaged { 2 } else { 1 }]);
        }
    }

    /// The approvals don't come back into a memory that can be all that is left.
    #[test]
    fn a_refused_repair_puts_the_file_back_and_keeps_the_approvals_out() {
        let told = io::Error::from_raw_os_error(DISK_FULL).to_string();
        for bytes in ["", DAMAGED] {
            let (folder, path) = Folder::with(PRS, bytes);
            let store = store(&path, records(true));
            let files = refusing(1..usize::MAX, DISK_FULL);
            assert_eq!(step_of(&files, &store, false), Err(told.clone()));
            assert_eq!(files.writes.get(), 1);
            assert_eq!(store.memory(), records(false));
            folder.holds(&[(PRS, bytes)]);
        }
        let (folder, path) = Folder::with(PRS, DAMAGED);
        let store = store(&path, records(true));
        let files = Steered {
            refused_renames: 2..usize::MAX,
            ..refusing(1..usize::MAX, DISK_FULL)
        };
        let failure = step_of(&files, &store, false).unwrap().unwrap().failure;
        let failure = failure.unwrap();
        assert!(failure.starts_with(&told), "{failure}");
        assert!(
            failure.contains(folder.path(PRS_KEPT).to_str().unwrap()),
            "{failure}"
        );
        assert_eq!(store.memory(), records(false));
        // The claimed file is gone too.
        folder.holds(&[(PRS_KEPT, DAMAGED)]);
    }

    const CUT_OFF: &str = "{ cut";

    /// A refused whole save leaves nothing, so what is there afterwards is another process's.
    #[test]
    fn a_refused_repair_leaves_bytes_another_program_began_to_save() {
        for name in SAVED_WHOLE {
            for memory in [json!({}), json!({ "a": 1 })] {
                let (folder, path) = Folder::with(name, "");
                let store = store(&path, memory.clone());
                let files = Steered {
                    before_write: Some(Box::new(|| std::fs::write(&path, CUT_OFF).unwrap())),
                    ..refusing(1..usize::MAX, DISK_FULL)
                };
                step_of(&files, &store, true).unwrap_err();
                assert_eq!(files.writes.get(), 1);
                assert_eq!(store.memory(), memory);
                folder.holds(&[(name, CUT_OFF)]);
            }
        }
    }

    /// Between the step's look at the empty file and its own turn to save.
    #[test]
    fn an_empty_file_another_program_began_to_fill_is_not_replaced() {
        for memory in [json!({}), records(true)] {
            let (folder, path) = Folder::with(PRS, "");
            let store = store(&path, memory.clone());
            let files = Steered {
                after_read: Some((6, Box::new(|| std::fs::write(&path, CUT_OFF).unwrap()))),
                ..Default::default()
            };
            assert_eq!(step_of(&files, &store, true), Err(BEING_SAVED.into()));
            assert_eq!(files.writes.get(), 0);
            assert_eq!(store.memory(), memory);
            folder.holds(&[(PRS, CUT_OFF)]);
        }
        for (refused, is_saved) in [(7..11, true), (7..usize::MAX, false)] {
            let (folder, path) = Folder::with(PRS, "");
            let store = store(&path, json!({ "a": 1 }));
            let files = Steered {
                refused_reads: (PRS, refused),
                ..Default::default()
            };
            let answer = step_of(&files, &store, false);
            assert_eq!(answer.is_ok(), is_saved, "{answer:?}");
            assert_eq!(files.writes.get(), usize::from(is_saved));
            let text = saved(&store.memory());
            folder.holds(&[(PRS, if is_saved { &text } else { "" })]);
        }
    }

    /// Another process's save that is half done at the second try and finished later.
    #[cfg(windows)]
    #[test]
    fn a_save_that_is_half_done_between_two_tries_of_a_repair_is_waited_for() {
        for (bytes, before) in [("", 4), (DAMAGED, 4)] {
            for finishes in [None, Some(before + 2), Some(before + 3), Some(before + 4)] {
                let (folder, path) = Folder::with(PRS, bytes);
                let store = store(&path, json!({ "a": 1 }));
                let files = Steered {
                    in_pauses: Some(Box::new(|pause| {
                        if pause == before + 1 {
                            std::fs::write(&path, CUT_OFF).unwrap();
                        }
                        if Some(pause) == finishes {
                            std::fs::write(&path, WHOLE).unwrap();
                        }
                    })),
                    ..refusing(1..2, HELD)
                };
                let answer = step_of(&files, &store, false).unwrap();
                // One that never ends is replaced by the last try.
                let tries = if finishes.is_some() { 1 } else { 2 };
                assert_eq!(files.writes.get(), tries, "{bytes:?} {finishes:?}");
                assert_eq!(files.pauses.get(), finishes.unwrap_or(before + 4));
                let is_ours = finishes.is_none();
                assert_eq!(answer.is_some_and(|aside| aside.restored), is_ours);
                let text = saved(&json!({ "a": 1 }));
                let left = [
                    (PRS, if is_ours { &text } else { WHOLE }),
                    (PRS_KEPT, DAMAGED),
                ];
                folder.holds(&left[..if bytes.is_empty() { 1 } else { 2 }]);
            }
        }
    }

    /// Neither a store's own values nor the mark may go over it.
    #[cfg(windows)]
    #[test]
    fn a_whole_file_that_appears_between_two_tries_of_a_repair_stays() {
        type Answer = fn(&Path) -> Result<Option<SetAside>, String>;
        let nothing_done: Answer = |_| Ok(None);
        let beside_kept: Answer = |kept| aside(kept, false);
        let being_saved: Answer = |_| Err(BEING_SAVED.into());
        // By what the store's name holds; None = nothing, beside a kept file.
        for (bytes, pause, answer) in [
            (Some(""), 5, nothing_done),
            (Some(DAMAGED), 5, beside_kept),
            (None, 1, being_saved),
        ] {
            for memory in [json!({}), records(true)] {
                let has_values = memory != json!({});
                if bytes.is_none() && has_values {
                    continue;
                }
                let folder = Folder::new();
                let path = folder.path(PRS);
                match bytes {
                    Some(bytes) => folder.write(PRS, bytes),
                    None => folder.write(PRS_KEPT, DAMAGED),
                };
                let store = store(&path, memory.clone());
                let files = Steered {
                    in_pause: Some((pause, Box::new(|| std::fs::write(&path, WHOLE).unwrap()))),
                    ..refusing(1..2, HELD)
                };
                let kept = folder.path(PRS_KEPT);
                assert_eq!(step_of(&files, &store, true), answer(&kept), "{bytes:?}");
                assert_eq!((files.writes.get(), files.pauses.get()), (1, pause));
                let left = if has_values { records(false) } else { memory };
                assert_eq!(store.memory(), left);
                let left = [(PRS, WHOLE), (PRS_KEPT, DAMAGED)];
                folder.holds(&left[..if bytes == Some("") { 1 } else { 2 }]);
            }
        }
    }

    /// Another program's save that nobody can read yet, though a rename could replace it.
    #[cfg(windows)]
    #[test]
    fn a_file_that_cannot_be_read_between_two_tries_is_not_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_DELETE: u32 = 4;
        let (folder, path) = Folder::with(PRS, "");
        let store = store(&path, json!({ "a": 1 }));
        let held = RefCell::new(None);
        let files = Steered {
            in_pause: Some((
                5,
                Box::new(|| {
                    std::fs::write(&path, WHOLE).unwrap();
                    let mut options = std::fs::OpenOptions::new();
                    let options = options.read(true).share_mode(FILE_SHARE_DELETE);
                    held.replace(Some(options.open(&path).unwrap()));
                }),
            )),
            ..refusing(1..2, HELD)
        };
        let cause = step_of(&files, &store, false).unwrap_err();
        assert!(cause.contains("os error 32"), "{cause}");
        assert_eq!(files.writes.get(), 1);
        drop(held.take());
        folder.holds(&[(PRS, WHOLE)]);
    }

    #[cfg(windows)]
    #[test]
    fn a_repair_of_a_file_another_program_holds_changes_no_file() {
        let (folder, path) = Folder::with(PRS, "");
        let store = store(&path, json!({ "a": 1 }));
        let held = RefCell::new(Some(held_against_a_rename(&path)));
        let cause = step_of(&Steered::default(), &store, false).unwrap_err();
        assert!(cause.contains("os error 5"), "{cause}");
        folder.holds(&[(PRS, "")]);
        let files = Steered {
            // Four settle the empty file; the second after a refused try.
            in_pause: Some((6, Box::new(|| drop(held.take())))),
            ..Default::default()
        };
        let answer = step_of(&files, &store, false);
        assert_eq!(answer, Ok(Some(SetAside::new(None, true))));
        assert_eq!(files.writes.get(), 3);
        folder.holds(&[(PRS, &saved(&json!({ "a": 1 })))]);
    }

    // -------------------------------------------------------- the commands

    fn checks_the_name_and_passes_the_mark(scan: &Scan) -> Result<(), String> {
        let check = "crate::store_lock_commands::validate_store_name(&store)?;";
        let first = scan.stmts().first();
        let paths = scan.calls("tauri_plugin_store::resolve_store_path");
        let steps = scan.calls("step");
        let one = |calls: &crate::source_scan::Nodes, args: &[&str]| {
            calls.len() == 1 && calls.expect_one().args_are(args)
        };
        let step = [
            "&Disk",
            "&path",
            "|| app.get_store(&store)",
            "mark_unchecked",
        ];
        first_failing(&[
            (first.is_some_and(|stmt| stmt.is(check)), "the name first"),
            (scan.stmts().len() == 2, "then the task alone"),
            (one(&paths, &["&app", "&store"]), "the checked name's path"),
            (one(&steps, &step), "the step as asked"),
        ])
    }

    #[test]
    fn the_command_checks_the_name_and_passes_the_mark() {
        let this = include_str!("app_data_stores.rs");
        let command = Scan::of_fn(THIS_FILE, this, "app_store_set_aside");
        let check = checks_the_name_and_passes_the_mark;
        assert_eq!(check(&command), Ok(()));
        let name = "crate::store_lock_commands::validate_store_name(&store)?;";
        for (code, other, clause) in [
            (name, "", "the name first"),
            (
                name,
                "let _ = crate::store_lock_commands::validate_store_name(&store);",
                "the name first",
            ),
            (
                name,
                "crate::store_lock_commands::validate_store_name(&store)?; let mark_unchecked = true;",
                "then the task alone",
            ),
            ("(&app, &store)", "(&app, KEPT)", "the checked name's path"),
            (", mark_unchecked)", ", true)", "the step as asked"),
        ] {
            let text = open_text(&command);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            flips(&check, &command, &text.replace(code, other), code, clause);
        }
    }

    fn saves_one_of_the_two_by_its_checked_name(scan: &Scan) -> Result<(), String> {
        let name = "crate::store_lock_commands::validate_store_name(&store)?;";
        let stmts = scan.stmts();
        let is = |at: usize, code: &str| stmts.iter().nth(at).is_some_and(|stmt| stmt.is(code));
        let paths = scan.calls("tauri_plugin_store::resolve_store_path");
        let saves = scan.calls("save_found");
        let opens = scan.calls("open_store");
        let one = |calls: &crate::source_scan::Nodes, args: &[&str]| {
            calls.len() == 1 && calls.expect_one().args_are(args)
        };
        let find = "|| open_store(&app, &store, rid)";
        let save = ["&Disk", "&path", "whole", find];
        first_failing(&[
            (is(0, name), "the name first"),
            (
                is(1, "let whole = whole_or_refused(&store)?;"),
                "then which store",
            ),
            (stmts.len() == 3, "then the task alone"),
            (one(&paths, &["&app", "&store"]), "the checked name's path"),
            (
                one(&saves, &save) && opens.len() == 1,
                "the store by the same name and id",
            ),
        ])
    }

    #[test]
    fn the_save_command_checks_the_name_and_the_store() {
        let this = include_str!("app_data_stores.rs");
        let command = Scan::of_fn(THIS_FILE, this, "app_store_save");
        let check = saves_one_of_the_two_by_its_checked_name;
        assert_eq!(check(&command), Ok(()));
        let name = "crate::store_lock_commands::validate_store_name(&store)?;";
        let two = "let whole = whole_or_refused(&store)?;";
        for (code, other, clause) in [
            (name, "", "the name first"),
            (
                name,
                "let _ = crate::store_lock_commands::validate_store_name(&store);",
                "the name first",
            ),
            (two, "", "then which store"),
            (two, "let whole = LOCAL_PRS;", "then which store"),
            (
                two,
                "let whole = whole_or_refused(&store)?; let store = String::from(NAME);",
                "then the task alone",
            ),
            (
                "(&app, &store)",
                "(&app, LOCAL_PRS)",
                "the checked name's path",
            ),
            (
                "open_store(&app, &store, rid)",
                "app.get_store(&store)",
                "the store by the same name and id",
            ),
            (
                "&path, whole,",
                "&path, LOCAL_PRS,",
                "the store by the same name and id",
            ),
        ] {
            let text = open_text(&command);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            flips(&check, &command, &text.replace(code, other), code, clause);
        }
    }

    fn looks_both_up_and_compares(scan: &Scan) -> Result<(), String> {
        let stmts = scan.stmts();
        let is = |at: usize, code: &str| stmts.iter().nth(at).is_some_and(|stmt| stmt.is(code));
        first_failing(&[
            (
                is(0, "let by_id = app.resources_table().get(rid).ok();"),
                "the object, and the table is free again",
            ),
            (
                is(1, "let by_name = app.get_store(name);"),
                "then the open one",
            ),
            (
                is(2, "if_same(by_id, by_name)") && stmts.len() == 3,
                "then whether they are one",
            ),
        ])
    }

    /// A guard of the table that outlives its statement would lock the app up.
    #[test]
    fn the_saved_store_is_the_object_that_was_named() {
        let this = include_str!("app_data_stores.rs");
        let scan = Scan::of_fn(THIS_FILE, this, "open_store");
        let check = looks_both_up_and_compares;
        assert_eq!(check(&scan), Ok(()));
        for (code, other, clause) in [
            (
                "let by_id = app.resources_table().get(rid).ok();",
                "let table = app.resources_table(); let by_id = table.get(rid).ok();",
                "the object, and the table is free again",
            ),
            (
                "app.get_store(name)",
                "app.get_store(NAME)",
                "then the open one",
            ),
            (
                "if_same(by_id, by_name)",
                "by_name",
                "then whether they are one",
            ),
        ] {
            let text = open_text(&scan);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            flips(&check, &scan, &text.replace(code, other), code, clause);
        }
    }

    fn finds_and_reads_the_store_under_the_mutex(scan: &Scan) -> Result<(), String> {
        let stmts = scan.stmts();
        let is = |at: usize, code: &str| stmts.iter().nth(at).is_some_and(|stmt| stmt.is(code));
        first_failing(&[
            (
                is(0, "let _one = one_whole_save(whole);"),
                "the mutex first",
            ),
            (
                is(1, "let store = find().ok_or(NOT_OPEN)?;"),
                "then the store",
            ),
            (
                stmts.len() == 3 && scan.calls("save_whole").len() == 1,
                "then its save alone",
            ),
        ])
    }

    #[test]
    fn a_whole_save_finds_its_store_under_the_mutex() {
        let this = include_str!("app_data_stores.rs");
        let scan = Scan::of_fn(THIS_FILE, this, "save_found");
        let check = finds_and_reads_the_store_under_the_mutex;
        assert_eq!(check(&scan), Ok(()));
        let lock = "let _one = one_whole_save(whole);";
        let find = "let store = find().ok_or(NOT_OPEN)?;";
        for (code, other, clause) in [
            (lock, "", "the mutex first"),
            (lock, "let _ = one_whole_save(whole);", "the mutex first"),
            (
                lock,
                "let _one = one_whole_save(LOCAL_PRS);",
                "the mutex first",
            ),
            (
                lock,
                "let store = find(); let _one = one_whole_save(whole);",
                "the mutex first",
            ),
            (
                lock,
                "let _one = one_whole_save(whole); drop(_one);",
                "then the store",
            ),
            (
                find,
                "let store = find().ok_or(NOT_OPEN)?; drop(_one);",
                "then its save alone",
            ),
        ] {
            let text = open_text(&scan);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            flips(&check, &scan, &text.replace(code, other), code, clause);
        }
    }

    // ----------------------------------------------------- the registration

    const THIS_FILE: &str = "app_data_stores.rs";

    /// Every use of the store plugin's crate in `text` but the path lookup.
    fn plugin_uses(file: &str, text: &str) -> Vec<String> {
        if !text.contains("tauri_plugin_store") {
            return Vec::new();
        }
        let scan = Scan::file(file, text);
        let uses = scan.idents("tauri_plugin_store").into_iter();
        let uses = uses.map(|at| &scan.text()[at]);
        uses.filter(|path| *path != "tauri_plugin_store::resolve_store_path")
            .map(|path| format!("{file}: {path}"))
            .collect()
    }

    fn registers_the_guard_first(scan: &Scan) -> Result<(), String> {
        let plugins = scan.methods("plugin");
        let at = |code: &str| {
            let args = plugins.iter().filter_map(|plugin| plugin.arg(0));
            args.filter(|arg| arg.is(code))
                .map(|arg| arg.at().start)
                .next()
        };
        let guard = at("guard()");
        let store = at("tauri_plugin_store::Builder::new().build()");
        first_failing(&[
            (plugins.len() == 2, "two plugins"),
            (guard.is_some(), "the guard"),
            (store.is_some(), "the store plugin"),
            (guard < store, "the guard before the store plugin"),
        ])
    }

    fn quits_at_the_exit(scan: &Scan) -> Result<(), String> {
        let arms = scan.nodes().kind(Kind::If);
        let arm = arms.first();
        let is_exit = |cond: Node| cond.is("let RunEvent::Exit = event");
        let body = arm.and_then(|arm| arm.body());
        let stmts: Vec<_> = body
            .iter()
            .flat_map(|body| body.stmts().iter().collect::<Vec<_>>())
            .collect();
        let quits = scan.calls("quit");
        let is_quit = |stmt: &Node| quits.len() == 1 && quits.within(stmt).len() == 1;
        let arg = |at: usize, code: &str| {
            let arg = quits.first().and_then(|call| call.arg(at));
            arg.is_some_and(|arg| arg.is(code))
        };
        first_failing(&[
            (scan.methods("on_event").len() == 1, "one event hook"),
            (
                arms.len() == 1 && arm.and_then(|arm| arm.cond()).is_some_and(is_exit),
                "one arm, for the exit",
            ),
            (stmts.len() == 1 && is_quit(&stmts[0]), "the quit alone"),
            (
                arg(0, "&Opened(app)") && arg(1, "&Disk"),
                "the app and the disk",
            ),
        ])
    }

    fn closes_all_under_the_mutex(scan: &Scan) -> Result<(), String> {
        let stmts = scan.stmts();
        let is = |at: usize, code: &str| stmts.iter().nth(at).is_some_and(|stmt| stmt.is(code));
        first_failing(&[
            (is(0, "let _one = one_at_a_time();"), "the mutex first"),
            (is(1, "close_all(app, files, log);"), "close_all next"),
            (
                is(
                    2,
                    "(0..SAVED_WHOLE.len()).for_each(|whole| drop(one_whole_save(whole)));",
                ),
                "then the wait for each running save",
            ),
            (
                is(3, "close_all(app, files, log);") && stmts.len() == 4,
                "close_all once more",
            ),
        ])
    }

    fn calls_register_once(scan: &Scan) -> Result<(), String> {
        let calls = scan.calls("app_data_stores::register");
        first_failing(&[(calls.len() == 1, "one call of register")])
    }

    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }

    /// It can't see a registration made by another crate, nor a second one in this module
    /// outside `register`.
    #[test]
    fn the_store_plugin_is_registered_here_alone_behind_the_guard() {
        let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
        let mut files = Vec::new();
        rust_files(root, &mut files);
        let mut read = Vec::new();
        let mut uses = Vec::new();
        for path in &files {
            let name = path.strip_prefix(root).unwrap().to_str().unwrap();
            let name = name.replace(std::path::MAIN_SEPARATOR, "/");
            if name != THIS_FILE {
                uses.extend(plugin_uses(&name, &std::fs::read_to_string(path).unwrap()));
            }
            read.push(name);
        }
        for required in ["lib.rs", "store_lock_commands.rs", THIS_FILE] {
            assert!(read.iter().any(|name| name == required), "{required}");
        }
        assert_eq!(uses, [""; 0]);

        let this = std::fs::read_to_string(root.join(THIS_FILE)).unwrap();
        let register = Scan::of_fn(THIS_FILE, &this, "register");
        assert_eq!(registers_the_guard_first(&register), Ok(()));
        let guard = Scan::of_fn(THIS_FILE, &this, "guard");
        assert_eq!(quits_at_the_exit(&guard), Ok(()));
        let quit = Scan::of_fn(THIS_FILE, &this, "quit");
        assert_eq!(closes_all_under_the_mutex(&quit), Ok(()));
        let run = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        assert_eq!(calls_register_once(&run), Ok(()));
    }

    #[test]
    fn another_registration_or_order_is_found() {
        let lib = include_str!("lib.rs");
        let line = ".plugin(nav_guard::init())";
        let old = format!("{line}.plugin(tauri_plugin_store::Builder::new().build())");
        let mutant = lib.replacen(line, &old, 1);
        assert_eq!(
            plugin_uses("lib.rs", &mutant),
            ["lib.rs: tauri_plugin_store::Builder::new"]
        );
        assert_eq!(
            plugin_uses("x.rs", "use tauri_plugin_store::Builder as Stores;"),
            ["x.rs: tauri_plugin_store::Builder"]
        );

        let register = Scan::of_fn(THIS_FILE, include_str!("app_data_stores.rs"), "register");
        let swapped = "fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
            builder.plugin(tauri_plugin_store::Builder::new().build()).plugin(guard())";
        flips(
            &registers_the_guard_first,
            &register,
            swapped,
            "the two swapped",
            "the guard before the store plugin",
        );

        let guard = Scan::of_fn(THIS_FILE, include_str!("app_data_stores.rs"), "guard");
        for (code, other, clause) in [
            ("RunEvent::Exit", "RunEvent::Ready", "one arm, for the exit"),
            ("quit(", "close_all(", "the quit alone"),
            ("&Opened(app)", "&Nothing", "the app and the disk"),
            ("&Disk", "&Fake", "the app and the disk"),
            (".on_event(", ".on_page_load(", "one event hook"),
        ] {
            let text = open_text(&guard);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            let mutant = text.replace(code, other);
            flips(&quits_at_the_exit, &guard, &mutant, code, clause);
        }

        let quit = Scan::of_fn(THIS_FILE, include_str!("app_data_stores.rs"), "quit");
        let lock = "let _one = one_at_a_time();";
        let wait = "(0..SAVED_WHOLE.len()).for_each(|whole| drop(one_whole_save(whole)));";
        let closes = "close_all(app, files, log);";
        let first = &*format!("{lock}\n    {closes}");
        let some = first.replace("close_all", "close_some");
        let again = format!("{wait}\n    {closes}");
        for (code, other, clause) in [
            (lock, "", "the mutex first"),
            // Dropped at once, it would hold nothing.
            (lock, "let _ = one_at_a_time();", "the mutex first"),
            (
                lock,
                "let _one = one_at_a_time(); drop(_one);",
                "close_all next",
            ),
            (first, &some, "close_all next"),
            (&again, wait, "close_all once more"),
            (wait, "", "then the wait for each running save"),
            (
                wait,
                "drop(one_whole_save(LOCAL_PRS));",
                "then the wait for each running save",
            ),
        ] {
            let text = open_text(&quit);
            assert_eq!(text.matches(code).count(), 1, "{code}");
            let mutant = text.replace(code, other);
            flips(&closes_all_under_the_mutex, &quit, &mutant, code, clause);
        }

        let run = Scan::of_fn("lib.rs", lib, "run");
        let call = run.calls("app_data_stores::register").expect_one().at();
        let without = spliced(&open_text(&run), call, "builder");
        flips(
            &calls_register_once,
            &run,
            &without,
            "no call",
            "one call of register",
        );
    }
}
