//! Copies Delegate, Plan and Research records into live sessions, once.
//!
//! The old files are only read: an older install may share this data folder and keeps
//! working from them. Records hold private text, so a failure here never carries any of it.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::artifacts::words_before_stored;
use super::contract::{
    Access, Agent, Checkpoint, ContextBlock, Conversation, ImportStore, ImportedFrom, Isolation,
    Item, Link, Outcome, PageEvent, Permission, PlanState, Prompt, ResearchStyle, SessionEvent,
    SessionRecord, TitleSource, ToolKind, ToolStatus, Trigger, Turn, Workspace, WorkspaceMode,
};
use super::log::{load, LoadedSession};
use crate::error::AppError;
use crate::sessions::validate_id;

const TITLE_LIMIT: usize = 200;
const LOCK_PATIENCE: Duration = Duration::from_secs(10);
const LOCK_PAUSE: Duration = Duration::from_millis(100);
const READ_TRIES: u32 = 5;
const READ_PAUSE: Duration = Duration::from_millis(40);
const RENAME_TRIES: u32 = 5;
const RENAME_PAUSE: Duration = Duration::from_millis(100);

/// A record whose last turn reads as running is left for a later run while its file is this
/// fresh: an older install may still be writing it.
const STILL_FILLING_MS: i64 = 60_000;

/// The error texts the old Delegate store writes for a Stop and for a turn a restart ended.
const OLD_STOPPED: &str = "Cancelled.";
const OLD_INTERRUPTED: &str = "Interrupted by restart.";

/// How one run went. A session that failed or was left for later is looked at again by the
/// next run.
#[derive(Debug, Default)]
pub(crate) struct ImportReport {
    pub imported: usize,
    /// Sessions that couldn't be brought over.
    pub failed: usize,
    /// Sessions an older install seems to be writing right now.
    pub later: usize,
    /// Stores that couldn't be read at all, so how many sessions they hold isn't known.
    pub unreadable: Vec<ImportStore>,
    /// Why the run ended before it looked at any session. `Busy` is no failure: run it again.
    pub stopped: Option<ImportFailure>,
    /// Every failure in detail, the housekeeping ones the counts leave out included.
    pub problems: Vec<ImportProblem>,
}

/// `store` is `None` when the import itself failed, and `id` when the record has no usable one.
#[derive(Debug)]
pub(crate) struct ImportProblem {
    pub store: Option<ImportStore>,
    pub id: Option<String>,
    pub why: ImportFailure,
}

/// No variant may hold a string: a parser's or a path's words could quote a record.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ImportFailure {
    Io(ErrorKind),
    NotJson {
        line: usize,
        column: usize,
    },
    Shape,
    /// Another window is importing.
    Busy,
    /// Neither copy of the list of imported ids can be read; without it, discarded sessions
    /// would come back.
    ListUnreadable,
    NotVerified,
}

impl From<std::io::Error> for ImportFailure {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.kind())
    }
}

impl From<AppError> for ImportFailure {
    fn from(e: AppError) -> Self {
        match e {
            AppError::Io(e) => e.into(),
            _ => Self::Io(ErrorKind::Other),
        }
    }
}

impl ImportReport {
    fn fail(&mut self, store: Option<ImportStore>, id: Option<&str>, why: ImportFailure) {
        self.problems.push(ImportProblem {
            store,
            id: id.map(str::to_owned),
            why,
        });
    }

    fn session_failed(&mut self, store: ImportStore, id: Option<&str>, why: ImportFailure) {
        self.failed += 1;
        self.fail(Some(store), id, why);
    }

    fn store_unreadable(&mut self, store: ImportStore, why: ImportFailure) {
        if !self.unreadable.contains(&store) {
            self.unreadable.push(store);
        }
        self.fail(Some(store), None, why);
    }

    fn stop(mut self, why: ImportFailure) -> Self {
        self.fail(None, None, why.clone());
        self.stopped = Some(why);
        self
    }
}

/// Copies what hasn't been copied yet, on a blocking thread. A failure is in the report,
/// never fatal.
///
/// `today` maps the repository path an old record holds to where that repository is now.
/// `arrived` gets each session once its folder is in place, on that thread.
pub(crate) async fn import_old_sessions(
    app: &tauri::AppHandle,
    today: impl Fn(&str) -> String + Send + 'static,
    mut arrived: impl FnMut(LoadedSession) + Send + 'static,
) -> ImportReport {
    use tauri::Manager;
    let Ok(app_data) = app.path().app_data_dir() else {
        return ImportReport::default().stop(ImportFailure::Io(ErrorKind::NotFound));
    };
    let run = tauri::async_runtime::spawn_blocking(move || {
        let run = Run {
            now_ms: epoch_ms(SystemTime::now()),
            patience: LOCK_PATIENCE,
            wait: &mut || std::thread::sleep(READ_PAUSE),
            today: &today,
            arrived: &mut arrived,
        };
        convert_and_import(&app_data, run)
    });
    run.await
        .unwrap_or_else(|_| ImportReport::default().stop(ImportFailure::Io(ErrorKind::Other)))
}

/// A session's title from the text it started with: its first non-blank line, trimmed, at most
/// 200 characters, else `fallback`.
pub(crate) fn title_from(text: &str, fallback: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty());
    let title: String = line.unwrap_or(fallback).chars().take(TITLE_LIMIT).collect();
    title.trim_end().to_owned()
}

fn epoch_ms(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// What a run takes from outside: the clock, the pauses and the two callbacks of
/// `import_old_sessions`.
struct Run<'a> {
    now_ms: i64,
    /// How long to wait for another window's import to end.
    patience: Duration,
    /// The pause between two tries at a file another process is rewriting.
    wait: &'a mut dyn FnMut(),
    today: &'a dyn Fn(&str) -> String,
    arrived: &'a mut dyn FnMut(LoadedSession),
}

/// The oldest store first, since what it holds comes over from the logs it becomes. While another
/// GitDesktop converts it a log can be a part that looks whole, so nothing comes over before the
/// next start.
fn convert_and_import(app_data: &Path, run: Run) -> ImportReport {
    let older = match crate::sessions::migrate_legacy(app_data) {
        Ok(true) => None,
        Ok(false) => return ImportReport::default(),
        Err(e) => Some(e),
    };
    let mut report = import_from(app_data, run);
    if let Some(e) = older {
        report.store_unreadable(ImportStore::Delegate, e.into());
    }
    report
}

fn import_from(app_data: &Path, run: Run) -> ImportReport {
    let mut report = ImportReport::default();
    let logs = app_data.join("sessions");
    let plans = app_data.join("plans.json");
    let research = app_data.join("research.json");
    if ![&logs, &plans, &research].iter().any(|path| path.exists()) {
        return report;
    }
    // Beside `agent-sessions/`, not in it: a crash must not leave a half-built folder where
    // the engine looks for sessions.
    let staging = app_data.join("agent-sessions-import");
    let _lock = match take_lock(&staging, run.patience) {
        Ok(lock) => lock,
        Err(why) => return report.stop(why),
    };
    if let Err(e) = clear_staging(&staging) {
        report.fail(None, None, e.into());
    }
    let sessions = app_data.join("agent-sessions");
    let (done, unsaved) = match read_done(&sessions) {
        Ok(done) => done,
        Err(why) => return report.stop(why),
    };

    let plans = read_list(&plans, "plans", run.wait);
    let research = read_list(&research, "research", run.wait);
    let parents = plans.as_ref().map(implementing_plans).unwrap_or_default();
    let mut import = Import {
        staging,
        sessions,
        now_ms: run.now_ms,
        today: run.today,
        arrived: run.arrived,
        done,
        unsaved,
        added: 0,
        report,
    };
    import.delegates(&logs, &parents);
    import.save_done();
    import.list(ImportStore::Plan, plans, plan);
    import.save_done();
    import.list(ImportStore::Research, research, research_run);
    import.save_done();
    import.report
}

// ----------------------------------------------------------------- bookkeeping

/// Held until the file is dropped; the file itself stays.
fn take_lock(staging: &Path, patience: Duration) -> Result<File, ImportFailure> {
    std::fs::create_dir_all(staging)?;
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(staging.join("lock"))?;
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::Error(e)) => return Err(e.into()),
            Err(TryLockError::WouldBlock) if start.elapsed() >= patience => {
                return Err(ImportFailure::Busy);
            }
            Err(TryLockError::WouldBlock) => std::thread::sleep(LOCK_PAUSE),
        }
    }
}

/// Removes what a crash left half-built. Only for the lock's holder.
fn clear_staging(staging: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(staging)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            std::fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

/// `imported.json`: every id that needs no import any more, discarded sessions included.
#[derive(Serialize, Deserialize)]
struct DoneList {
    v: u32,
    ids: BTreeSet<String>,
}

/// How many sessions come over between two writes of the list.
const SAVE_DONE_EVERY: usize = 10;

const DONE_VERSION: u32 = 1;
const DONE_FILE: &str = "imported.json";
/// The same list again, written second: whatever damages one leaves the other.
const DONE_COPY: &str = "imported.copy.json";

/// `None` = no such file.
fn read_ids(path: &Path) -> Result<Option<BTreeSet<String>>, ImportFailure> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ImportFailure::ListUnreadable),
    };
    match serde_json::from_slice::<DoneList>(&bytes) {
        Ok(list) if list.v == DONE_VERSION => Ok(Some(list.ids)),
        _ => Err(ImportFailure::ListUnreadable),
    }
}

/// The ids that are done, and whether the files must be written again. An id the copy lacks is
/// found again by its folder.
fn read_done(sessions: &Path) -> Result<(BTreeSet<String>, bool), ImportFailure> {
    let main = read_ids(&sessions.join(DONE_FILE));
    let copy = read_ids(&sessions.join(DONE_COPY));
    match (main, copy) {
        (Ok(Some(ids)), Ok(Some(_))) => Ok((ids, false)),
        (Ok(Some(ids)), _) | (_, Ok(Some(ids))) => Ok((ids, true)),
        (Ok(None), Ok(None)) => Ok((BTreeSet::new(), false)),
        (Err(why), _) | (_, Err(why)) => Err(why),
    }
}

/// Replaces `path` so that a power cut leaves the old bytes or the new ones. Only for the
/// lock's holder: the temporary name is fixed.
pub(super) fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let next = path.with_extension("tmp");
    let mut file = File::create(&next)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    patiently(|| std::fs::rename(&next, path))
}

/// Tries again when a virus scanner holds the new file.
pub(super) fn patiently<T>(mut step: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut tries = 1;
    loop {
        match step() {
            Err(_) if tries < RENAME_TRIES => std::thread::sleep(RENAME_PAUSE),
            result => return result,
        }
        tries += 1;
    }
}

/// A session as it will be logged. Its turns are whole; `events_of` takes them apart.
struct Built {
    record: SessionRecord,
    turns: Vec<Turn>,
    /// Nothing says how the last turn ended.
    running: bool,
    /// When the old file last changed.
    modified: i64,
}

struct Import<'a> {
    staging: PathBuf,
    sessions: PathBuf,
    now_ms: i64,
    today: &'a dyn Fn(&str) -> String,
    arrived: &'a mut dyn FnMut(LoadedSession),
    done: BTreeSet<String>,
    /// The files don't hold what `done` does.
    unsaved: bool,
    /// How many ids came since they were written.
    added: usize,
    report: ImportReport,
}

impl Import<'_> {
    fn delegates(&mut self, dir: &Path, parents: &HashMap<String, String>) {
        let store = ImportStore::Delegate;
        let logs = match old_logs(dir) {
            Ok(logs) => logs,
            Err(e) => return self.report.store_unreadable(store, e.into()),
        };
        let (now_ms, today) = (self.now_ms, self.today);
        for (id, path) in logs {
            let parent = parents.get(&id).map(String::as_str);
            self.one(store, &id, || delegate(&id, &path, parent, today, now_ms));
        }
    }

    fn list(
        &mut self,
        store: ImportStore,
        list: Result<OldList, ImportFailure>,
        build: fn(&Value, SessionRecord) -> Option<Built>,
    ) {
        let list = match list {
            Ok(list) => list,
            Err(why) => return self.report.store_unreadable(store, why),
        };
        let (now_ms, today) = (self.now_ms, self.today);
        for (index, entry) in list.entries.iter().enumerate() {
            let id = session_id(&entry["id"]);
            let (Some(id), Some(repo_path)) = (id, entry["repoPath"].as_str()) else {
                self.report.session_failed(store, id, ImportFailure::Shape);
                continue;
            };
            // These stores keep no times, and the page sorts by this one: the file's order.
            let created_at = list.modified - (list.entries.len() - 1 - index) as i64;
            self.one(store, id, || {
                let repo_path = today(repo_path);
                let record = base_record(entry, store, id, repo_path, created_at, now_ms);
                let built = build(entry, record);
                Ok(built.map(|built| Built {
                    modified: list.modified,
                    ..built
                }))
            });
        }
    }

    /// Imports one session unless that was done before. `build` answers `None` for a record
    /// that holds nothing yet; its id isn't noted, so a later run looks again.
    fn one(
        &mut self,
        store: ImportStore,
        id: &str,
        build: impl FnOnce() -> Result<Option<Built>, ImportFailure>,
    ) {
        if self.done.contains(id) {
            return;
        }
        match self.bring_over(id, build) {
            Ok(None) => return,
            Ok(Some(Brought::Later)) => {
                self.report.later += 1;
                return;
            }
            Ok(Some(Brought::Before)) => {}
            Ok(Some(Brought::Now(session))) => {
                self.report.imported += 1;
                (self.arrived)(*session);
            }
            Err(why) => return self.report.session_failed(store, Some(id), why),
        }
        if self.done.insert(id.to_owned()) {
            self.unsaved = true;
            self.added += 1;
        }
        // The user may discard one that has arrived while the rest still come. Without its id
        // in the list it would come again after a crash.
        if self.added >= SAVE_DONE_EVERY {
            self.save_done();
        }
    }

    fn bring_over(
        &self,
        id: &str,
        build: impl FnOnce() -> Result<Option<Built>, ImportFailure>,
    ) -> Result<Option<Brought>, ImportFailure> {
        let target = self.sessions.join(id);
        let there = target.try_exists()?;
        if there && load(&target)?.is_some() {
            return Ok(Some(Brought::Before));
        }
        let Some(built) = build()? else {
            return Ok(None);
        };
        if built.running && (self.now_ms - built.modified).abs() < STILL_FILLING_MS {
            return Ok(Some(Brought::Later));
        }
        let folder = self.staging.join(uuid::Uuid::new_v4().to_string());
        let placed = write_session(&folder, built).and_then(|session| {
            // What a power cut left of an earlier import: it holds no session.
            if there {
                std::fs::remove_dir_all(&target)?;
            }
            std::fs::create_dir_all(&self.sessions)?;
            place(&folder, &target, |from, to| std::fs::rename(from, to))?;
            Ok(session)
        });
        if placed.is_err() {
            let _ = std::fs::remove_dir_all(&folder);
        }
        Ok(Some(Brought::Now(Box::new(placed?))))
    }

    fn save_done(&mut self) {
        if !self.unsaved {
            return;
        }
        // Counted from here when it fails too: the next try is as many sessions away.
        self.added = 0;
        match self.write_done() {
            Ok(()) => self.unsaved = false,
            Err(e) => self.report.fail(None, None, e.into()),
        }
    }

    fn write_done(&self) -> std::io::Result<()> {
        let list = serde_json::to_vec(&DoneList {
            v: DONE_VERSION,
            ids: self.done.clone(),
        })?;
        std::fs::create_dir_all(&self.sessions)?;
        // An id must not outlive its folder: the renames reach the disk before the list does.
        // Windows keeps the two in order by itself, and can't sync a folder.
        #[cfg(unix)]
        File::open(&self.sessions)?.sync_all()?;
        write_synced(&self.sessions.join(DONE_FILE), &list)?;
        write_synced(&self.sessions.join(DONE_COPY), &list)
    }
}

enum Brought {
    Now(Box<LoadedSession>),
    /// By an earlier run that died before it could note the id.
    Before,
    /// Not yet: an older install may still be writing it.
    Later,
}

/// Writes the session's log in one piece, down to the disk, and reads it back.
fn write_session(folder: &Path, built: Built) -> Result<LoadedSession, ImportFailure> {
    let Built {
        mut record, turns, ..
    } = built;
    let count = turns.len();
    let events: Vec<SessionEvent> = turns.into_iter().flat_map(events_of).collect();
    // The record's own line is the first.
    record.seen_seq = 1 + events.len() as u64;
    let created = SessionEvent::SessionCreated { record };
    let log = log_of(std::iter::once(&created).chain(&events))
        .map_err(|_| ImportFailure::Io(ErrorKind::Other))?;
    std::fs::create_dir_all(folder)?;
    // Closed before the folder moves: Windows can't move one that holds an open file.
    {
        let mut file = File::create_new(folder.join("log.jsonl"))?;
        file.write_all(&log)?;
        file.sync_all()?;
    }
    read_back(folder, count)
}

/// The lines `SessionLog` would write for `events`, without a write for each.
fn log_of<'a>(events: impl Iterator<Item = &'a SessionEvent>) -> serde_json::Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Line<'a> {
        v: u32,
        at: i64,
        #[serde(flatten)]
        event: PageEvent<'a>,
    }
    let at = epoch_ms(SystemTime::now());
    let mut log = Vec::new();
    for (seq, event) in (1..).zip(events) {
        let event = PageEvent {
            seq: Some(seq),
            event,
        };
        serde_json::to_writer(&mut log, &Line { v: 2, at, event })?;
        log.push(b'\n');
    }
    Ok(log)
}

/// The session in `folder`, when all of it is there.
fn read_back(folder: &Path, turns: usize) -> Result<LoadedSession, ImportFailure> {
    load(folder)?
        .filter(|read| read.turns.len() == turns && read.seq == read.record.seen_seq)
        .ok_or(ImportFailure::NotVerified)
}

/// Moves a built session to its place, and never onto a folder: on unix a rename onto an empty
/// one succeeds.
fn place(
    folder: &Path,
    target: &Path,
    mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    patiently(|| {
        if target.try_exists()? {
            return Err(ErrorKind::AlreadyExists.into());
        }
        rename(folder, target)
    })
}

/// One finished turn as the engine logs it, so every reader meets the shape it knows.
fn events_of(mut turn: Turn) -> Vec<SessionEvent> {
    let turn_id = turn.id.clone();
    let items = std::mem::take(&mut turn.items);
    let checkpoint = turn.checkpoint.take();
    let ended = SessionEvent::TurnEnded {
        turn_id: turn_id.clone(),
        outcome: turn.outcome.take().unwrap_or(Outcome::Interrupted),
        error: turn.error.take(),
        usage: None,
        cost_usd: turn.cost_usd.take(),
        ended_at: turn.ended_at.take(),
        withheld: None,
        taken_back: false,
    };
    let mut events = vec![SessionEvent::TurnStarted { turn }];
    events.extend(items.into_iter().map(|item| SessionEvent::ItemUpserted {
        turn_id: turn_id.clone(),
        item,
    }));
    events.push(ended);
    events.extend(checkpoint.map(|checkpoint| SessionEvent::Checkpointed {
        turn_id,
        checkpoint,
    }));
    events
}

// ----------------------------------------------------------------- reading the old files

struct OldList {
    entries: Vec<Value>,
    /// The file's modified time.
    modified: i64,
}

/// `None` = no such file.
fn read_file(path: &Path) -> std::io::Result<Option<(Vec<u8>, i64)>> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let modified = epoch_ms(file.metadata()?.modified()?);
    Ok(Some((bytes, modified)))
}

/// Reads a store file, which its writer truncates and rewrites in place: one that is empty or
/// cut short is read again.
fn read_list(path: &Path, key: &str, wait: &mut dyn FnMut()) -> Result<OldList, ImportFailure> {
    let mut tries = 1;
    let (mut root, modified) = loop {
        let Some((bytes, modified)) = read_file(path)? else {
            return Ok(OldList {
                entries: Vec::new(),
                modified: 0,
            });
        };
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(root) => break (root, modified),
            Err(e) if tries == READ_TRIES => {
                return Err(ImportFailure::NotJson {
                    line: e.line(),
                    column: e.column(),
                });
            }
            Err(_) => wait(),
        }
        tries += 1;
    };
    let Some(root) = root.as_object_mut() else {
        return Err(ImportFailure::Shape);
    };
    match root.remove(key) {
        None => Ok(OldList {
            entries: Vec::new(),
            modified,
        }),
        Some(Value::Array(entries)) => Ok(OldList { entries, modified }),
        Some(_) => Err(ImportFailure::Shape),
    }
}

/// Every old Delegate log with its session's id, by id.
fn old_logs(dir: &Path) -> std::io::Result<BTreeMap<String, PathBuf>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e),
    };
    let mut logs = BTreeMap::new();
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let id = path.file_stem().and_then(|s| s.to_str());
        if let Some(id) = id.filter(|id| validate_id(id).is_ok()) {
            logs.insert(id.to_owned(), path.clone());
        }
    }
    Ok(logs)
}

/// Text that says something. Every reader below goes through `Value` field by field: serde's
/// type errors quote the value.
fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

fn owned(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn session_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| validate_id(id).is_ok())
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn strings(value: &Value) -> Vec<String> {
    let texts = list(value).iter().filter_map(filled);
    texts.map(str::to_owned).collect()
}

// ----------------------------------------------------------------- building a session

/// What the three stores share. `entry` is a plan, a run or a Delegate header; access, style and
/// permission are a plan's until the caller says otherwise.
fn base_record(
    entry: &Value,
    store: ImportStore,
    id: &str,
    repo_path: String,
    created_at: i64,
    now_ms: i64,
) -> SessionRecord {
    let agent = match entry["agent"].as_str() {
        None | Some("claude") => Agent::Claude,
        Some("codex") => Agent::Codex,
        Some("copilot") => Agent::Copilot,
        Some("opencode") => Agent::Opencode,
        Some("antigravity") => Agent::Antigravity,
        Some(_) => Agent::Unknown,
    };
    SessionRecord {
        id: id.to_owned(),
        created_at,
        repo_path,
        title: String::new(),
        title_source: TitleSource::Prompt,
        workspace: Workspace {
            mode: WorkspaceMode::None,
            path: String::new(),
            branch: String::new(),
            base: String::new(),
            started_from: None,
        },
        isolation: Isolation::Host,
        agent,
        model: owned(&entry["model"]),
        effort: owned(&entry["effort"]),
        access: Access::Plan,
        permission: match agent {
            Agent::Unknown => Permission::AskAll,
            _ => Permission::EditFreely,
        },
        research_style: None,
        mcp_servers: Vec::new(),
        conversations: BTreeMap::new(),
        links: Vec::new(),
        group_id: None,
        kept: false,
        removing_since: None,
        removing_by: None,
        renaming_to: None,
        pinned: false,
        settled_at: None,
        snoozed_until: None,
        seen_seq: 0,
        goal: None,
        imported_from: Some(ImportedFrom { store, at: now_ms }),
    }
}

/// Fills in the conversation its agent goes on with.
fn remember(
    record: &mut SessionRecord,
    turns: &[Turn],
    id: &Value,
    native_id: Option<&str>,
    cwd: String,
) {
    let Some(id) = filled(id) else { return };
    // The old runner gave these two its own id as theirs, and noted no other.
    let own = matches!(record.agent, Agent::Claude | Agent::Copilot);
    let conversation = Conversation {
        id: id.to_owned(),
        native_id: native_id.or(own.then_some(id)).map(str::to_owned),
        cwd,
        last_turn_id: turns.last().map(|turn| turn.id.clone()),
    };
    // The contract keeps no conversation of an agent it doesn't know.
    if record.agent != Agent::Unknown {
        record.conversations.insert(record.agent, conversation);
    }
}

fn child_of(session_id: &str) -> Link {
    Link::ChildOf {
        session_id: session_id.to_owned(),
        turn_id: None,
    }
}

/// A turn of `record`'s, with nothing in it yet.
fn new_turn(record: &SessionRecord, index: usize, text: &str) -> Turn {
    Turn {
        id: format!("{}-{index}", record.id),
        index: index as u32,
        started_at: None,
        ended_at: None,
        trigger: Trigger::User,
        native_id: None,
        prompt: Prompt {
            text: text.to_owned(),
            attachments: Vec::new(),
            comments: Vec::new(),
            context: Vec::new(),
        },
        agent: record.agent,
        model: record.model.clone(),
        effort: record.effort.clone(),
        access: record.access,
        permission: record.permission,
        research_style: record.research_style,
        outcome: None,
        error: None,
        withheld: None,
        taken_back: false,
        outlived_others: false,
        items: Vec::new(),
        usage: None,
        cost_usd: None,
        before: None,
        checkpoint: None,
        hidden: false,
    }
}

fn next_item_id(turn: &Turn) -> String {
    format!("{}/{}", turn.id, turn.items.len())
}

/// Adds what the agent said and did. Call it once the turn has its outcome.
fn add_transcript(turn: &mut Turn, segments: &Value, prose: &Value) {
    for segment in list(segments) {
        let id = next_item_id(turn);
        let text = filled(&segment["text"]);
        let item = match (segment["type"].as_str(), text, segment["tool"].as_str()) {
            (Some("text"), Some(text), _) => Item::Text {
                id,
                text: text.to_owned(),
                r#final: false,
            },
            (Some("note"), Some(text), _) => Item::Note {
                id,
                code: "imported".to_owned(),
                text: text.to_owned(),
            },
            (Some("tool"), _, Some(name)) => {
                let (tool, title) = old_tool(name);
                Item::Tool {
                    id,
                    tool,
                    title: title.to_owned(),
                    target: filled(&segment["target"]).map(str::to_owned),
                    status: ToolStatus::Done,
                    output: None,
                    exit_code: None,
                    files: None,
                    started_at: None,
                    ended_at: None,
                    parent_id: None,
                    stoppable: false,
                    shown_elsewhere: false,
                }
            }
            _ => continue,
        };
        turn.items.push(item);
    }
    let has_text = |item: &Item| matches!(item, Item::Text { .. });
    if let (false, Some(prose)) = (turn.items.iter().any(has_text), filled(prose)) {
        turn.items.push(Item::Text {
            id: next_item_id(turn),
            text: prose.to_owned(),
            r#final: false,
        });
    }
    if turn.outcome == Some(Outcome::Done) {
        let mut latest_first = turn.items.iter_mut().rev();
        let last = latest_first.find_map(|item| match item {
            Item::Text { r#final, .. } => Some(r#final),
            _ => None,
        });
        if let Some(last) = last {
            *last = true;
        }
    }
}

/// Adds the plan or report that was made of the turn's answer, and takes its words out of there:
/// they would stand twice. An answer it can't be found in stays as it is, and so does what was
/// said earlier in the turn, also when the plan or report begins there. `segments` has every piece
/// of what was said as it was stored, with any empty line above it, also those without words.
fn add_artifact(turn: &mut Turn, artifact: Item, segments: &Value) {
    let texts = list(segments).iter().filter(|part| part["type"] == "text");
    let said: Vec<&Value> = texts.map(|part| &part["text"]).collect();
    let last = said.iter().rposition(|text| filled(text).is_some());
    let earlier = said[..last.unwrap_or_default()].iter();
    let earlier: String = earlier.filter_map(|text| text.as_str()).collect();
    let answer = turn.items.iter_mut().find_map(|item| match item {
        Item::Text {
            text,
            r#final: true,
            ..
        } => Some(text),
        _ => None,
    });
    if let Some(answer) = answer {
        if let Some(before) = words_before_stored(&artifact, &earlier, answer) {
            *answer = before;
        }
    }
    turn.items.push(artifact);
}

fn old_tool(name: &str) -> (ToolKind, &'static str) {
    match name {
        "read" => (ToolKind::Read, "Read"),
        "search" => (ToolKind::Search, "Search"),
        "list" => (ToolKind::List, "List"),
        "edit" => (ToolKind::Edit, "Edit"),
        "write" => (ToolKind::Write, "Write"),
        "run" => (ToolKind::Run, "Run a command"),
        "web-fetch" => (ToolKind::WebFetch, "Fetch a page"),
        "web-search" => (ToolKind::WebSearch, "Search the web"),
        "task" => (ToolKind::Task, "Task"),
        _ => (ToolKind::Other, "Tool"),
    }
}

// ----------------------------------------------------------------- delegate

/// One `turn` line and the result lines that found it.
struct OldTurn<'a> {
    seq: i64,
    line: &'a Value,
    model: String,
    effort: String,
    result: Option<&'a Value>,
    ended_at: Option<i64>,
}

impl<'a> OldTurn<'a> {
    /// The newest result wins; the turn ended when its first one was written.
    fn settle(&mut self, result: &'a Value) {
        self.result = Some(result);
        self.ended_at = self.ended_at.or(result["ts"].as_i64());
    }
}

/// Folds an old log as the versions that wrote it do, keeping the times and models their own
/// view dropped.
/// `parent` is the plan this session implements.
fn delegate(
    id: &str,
    path: &Path,
    parent: Option<&str>,
    today: &dyn Fn(&str) -> String,
    now_ms: i64,
) -> Result<Option<Built>, ImportFailure> {
    let Some((bytes, modified)) = read_file(path)? else {
        return Ok(None);
    };
    // Split as bytes: a line torn inside a character must not cost the lines before it.
    let lines: Vec<Value> = bytes
        .split(|&byte| byte == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect();
    let Some(header) = lines.iter().find(|line| line["t"] == "session") else {
        return Ok(None);
    };
    let required = [
        "repoPath",
        "worktreePath",
        "branch",
        "base",
        "claudeSessionId",
    ];
    if header["id"] != id || required.iter().any(|key| !header[key].is_string()) {
        return Err(ImportFailure::Shape);
    }

    let created_at = header["createdAt"].as_i64().unwrap_or(modified);
    let store = ImportStore::Delegate;
    let repo_path = today(header["repoPath"].as_str().unwrap_or_default());
    let mut record = base_record(header, store, id, repo_path, created_at, now_ms);
    record.access = Access::Edit;
    if header["isolation"] == "container" {
        record.isolation = Isolation::Container;
    }
    record.permission = match (record.agent, record.isolation) {
        (Agent::Unknown, _) => Permission::AskAll,
        (Agent::Codex, Isolation::Host) => Permission::EditFreely,
        _ => Permission::Full,
    };
    record.workspace = Workspace {
        mode: WorkspaceMode::Worktree,
        path: owned(&header["worktreePath"]),
        branch: owned(&header["branch"]),
        base: owned(&header["base"]),
        started_from: None,
    };
    record.mcp_servers = strings(&header["mcpServers"]);
    record.links.extend(parent.map(child_of));

    let mut native_id = None;
    let mut old: Vec<OldTurn> = Vec::new();
    // Older builds could write a result before its turn; it waits here for that line.
    let mut waiting: Vec<&Value> = Vec::new();
    for line in &lines {
        let seq = line["seq"].as_i64();
        match line["t"].as_str() {
            Some("turn") => {
                if let Some(model) = line["model"].as_str() {
                    record.model = model.to_owned();
                }
                let mut turn = OldTurn {
                    seq: seq.unwrap_or(old.len() as i64),
                    line,
                    model: record.model.clone(),
                    effort: record.effort.clone(),
                    result: None,
                    ended_at: None,
                };
                waiting.retain(|result| {
                    let mine = result["seq"].as_i64() == Some(turn.seq);
                    if mine {
                        turn.settle(result);
                    }
                    !mine
                });
                old.push(turn);
            }
            Some("result") => match old.iter_mut().rfind(|turn| Some(turn.seq) == seq) {
                Some(turn) => turn.settle(line),
                None => waiting.push(line),
            },
            Some("status") => match line["status"].as_str() {
                Some("kept") => record.kept = true,
                Some("active") => record.kept = false,
                _ => {}
            },
            Some("meta") => {
                if let Some(model) = line["model"].as_str() {
                    record.model = model.to_owned();
                }
                if let Some(effort) = line["effort"].as_str() {
                    record.effort = effort.to_owned();
                }
                if line["mcpServers"].is_array() {
                    record.mcp_servers = strings(&line["mcpServers"]);
                }
                let native = filled(&line["nativeSessionId"]);
                native_id = native.or(filled(&line["codexThreadId"])).or(native_id);
            }
            _ => {}
        }
    }
    if let Some(last) = old.last_mut() {
        for result in waiting {
            last.settle(result);
        }
    }
    old.sort_by_key(|turn| turn.seq);
    // The old app writes the header and the first turn one after the other.
    let Some(last) = old.last() else {
        return Ok(None);
    };
    let running = last.result.is_none();

    let turns: Vec<Turn> = old
        .iter()
        .enumerate()
        .map(|(index, old)| delegate_turn(&record, index, old))
        .collect();
    let first = turns.first().map_or("", |turn| turn.prompt.text.as_str());
    record.title = title_from(first, "Agent session");
    let cwd = record.workspace.path.clone();
    remember(
        &mut record,
        &turns,
        &header["claudeSessionId"],
        native_id,
        cwd,
    );
    Ok(Some(Built {
        record,
        turns,
        running,
        modified,
    }))
}

fn delegate_turn(record: &SessionRecord, index: usize, old: &OldTurn) -> Turn {
    let text = old.line["prompt"].as_str().unwrap_or_default();
    let mut turn = new_turn(record, index, text);
    turn.model.clone_from(&old.model);
    turn.effort.clone_from(&old.effort);
    turn.started_at = old.line["ts"].as_i64();
    turn.ended_at = old.ended_at;
    let Some(result) = old.result else {
        turn.outcome = Some(Outcome::Interrupted);
        return turn;
    };
    let error = filled(&result["error"]);
    let outcome = match (result["status"].as_str(), error) {
        (Some("done"), _) => Outcome::Done,
        (_, Some(OLD_STOPPED)) => Outcome::Stopped,
        (_, Some(OLD_INTERRUPTED)) => Outcome::Interrupted,
        _ => Outcome::Failed,
    };
    turn.outcome = Some(outcome);
    if outcome == Outcome::Failed {
        turn.error = error.map(str::to_owned);
    }
    turn.cost_usd = result["costUsd"].as_f64();
    // No commit leaves the checkpoint out: the old log can't say whether nothing changed or
    // the commit failed, and the engine then settles what is left in the folder.
    turn.checkpoint = filled(&result["commitHash"]).map(|hash| Checkpoint::Commit {
        hash: hash.to_owned(),
        parent: None,
        files: None,
        additions: None,
        deletions: None,
    });
    add_transcript(&mut turn, &result["segments"], &result["narration"]);
    turn
}

// ----------------------------------------------------------------- plan and research

/// For each session a plan was implemented in, that plan.
fn implementing_plans(plans: &OldList) -> HashMap<String, String> {
    let mut parents = HashMap::new();
    for plan in &plans.entries {
        let ids = (
            session_id(&plan["implementedSessionId"]),
            session_id(&plan["id"]),
        );
        if let (Some(session), Some(plan)) = ids {
            let parent = parents.entry(session.to_owned());
            parent.or_insert_with(|| plan.to_owned());
        }
    }
    parents
}

/// How a plan's or a run's latest turn ended; `made` = it has its draft or report.
fn settle_latest(turn: &mut Turn, entry: &Value, made: bool) {
    let error = filled(&entry["error"]);
    let outcome = match (made, entry["stopped"].as_bool(), error) {
        (true, ..) => Outcome::Done,
        (_, Some(true), _) => Outcome::Stopped,
        (_, _, Some(_)) => Outcome::Failed,
        _ => Outcome::Interrupted,
    };
    turn.outcome = Some(outcome);
    if outcome == Outcome::Failed {
        turn.error = error.map(str::to_owned);
    }
}

fn plan(entry: &Value, mut record: SessionRecord) -> Option<Built> {
    let draft = &entry["draft"];
    if !draft.is_object() && filled(&entry["text"]).is_none() {
        return None;
    }
    let (origin, seed) = (&entry["origin"], &entry["seed"]);
    let issue_title = filled(&origin["issueTitle"]).or(filled(&seed["issueTitle"]));
    let goal = filled(&origin["goal"]).or(filled(&seed["goal"]));
    record.title = title_from(issue_title.or(goal).unwrap_or_default(), "Plan");
    let parent = session_id(&seed["originResearchId"]);
    record.links.extend(parent.map(child_of));

    let mut turn = new_turn(&record, 0, goal.unwrap_or_default());
    let issue_body = filled(&seed["issueBody"]);
    if issue_title.or(issue_body).is_some() {
        turn.prompt.context.push(ContextBlock::Issue {
            title: issue_title.unwrap_or_default().to_owned(),
            body: issue_body.unwrap_or_default().to_owned(),
            r#ref: None,
        });
    }
    let examined = examined(&seed["contextPack"]);
    turn.prompt
        .context
        .extend(examined.map(|body| ContextBlock::Grounding {
            title: "Already examined by the prior research stage".to_owned(),
            body,
        }));
    settle_latest(&mut turn, entry, draft.is_object());
    let running = turn.outcome == Some(Outcome::Interrupted);
    turn.cost_usd = entry["costUsd"].as_f64();
    add_transcript(&mut turn, &entry["segments"], &entry["text"]);
    if draft.is_object() {
        let plan = Item::Plan {
            id: next_item_id(&turn),
            title: owned(&draft["title"]),
            markdown: owned(&draft["body"]),
            state: PlanState::Ready,
            missing_paths: strings(&draft["unverified"]),
        };
        add_artifact(&mut turn, plan, &entry["segments"]);
    }
    let turns = vec![turn];
    remember_stage(&mut record, &turns, entry);
    Some(Built {
        record,
        turns,
        running,
        modified: 0,
    })
}

/// A plan and a run keep their conversation under the same names, and ran in the repository.
fn remember_stage(record: &mut SessionRecord, turns: &[Turn], entry: &Value) {
    let cwd = record.repo_path.clone();
    let native_id = filled(&entry["nativeSessionId"]);
    remember(record, turns, &entry["sessionId"], native_id, cwd);
}

/// What the stage before had read, in the words the old plan prompt used. `None` = nothing.
fn examined(pack: &Value) -> Option<String> {
    let line = |label: &str, key: &str, cap: usize| {
        let entries = strings(&pack[key]);
        if entries.is_empty() {
            return None;
        }
        let shown = &entries[..entries.len().min(cap)];
        let mut line = format!("{label}: {}", shown.join(", "));
        if entries.len() > cap {
            line += &format!(" \u{2026}and {} more", entries.len() - cap);
        }
        Some(line)
    };
    let lines: Vec<String> = [
        line("Files read", "files", 40),
        line("Searches run", "searches", 20),
        line("Web sources", "web", 20),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn style(depth: &Value) -> Option<ResearchStyle> {
    match depth.as_str() {
        Some("deep") => Some(ResearchStyle::Deep),
        Some("brainstorm") => Some(ResearchStyle::Brainstorm),
        _ => None,
    }
}

fn research_run(entry: &Value, mut record: SessionRecord) -> Option<Built> {
    let history = list(&entry["history"]);
    let has_report = entry["report"].is_object();
    if !has_report && filled(&entry["text"]).is_none() && history.is_empty() {
        return None;
    }
    let (origin, seed) = (&entry["origin"], &entry["seed"]);
    let topic = filled(&origin["topic"]).or(filled(&seed["topic"]));
    record.title = title_from(topic.unwrap_or_default(), "Research");
    record.access = Access::Research;
    record.research_style = style(&entry["depth"])
        .or(style(&origin["depth"]))
        .or(Some(ResearchStyle::Brainstorm));
    let saved = filled(&entry["reportPath"]);
    record.links.extend(saved.map(|path| Link::SavedReport {
        path: path.to_owned(),
    }));

    let mut turns: Vec<Turn> = Vec::new();
    let earlier = history.iter().filter(|turn| turn.is_object());
    for (old, prompt) in earlier
        .map(|turn| (turn, &turn["prompt"]))
        .chain([(entry, &entry["currentPrompt"])])
    {
        let index = turns.len();
        // The first turn's message is the topic, which the old store keeps beside it.
        let topic = topic.filter(|_| index == 0);
        let text = filled(prompt).or(topic).unwrap_or_default();
        let mut turn = new_turn(&record, index, text);
        turn.research_style = style(&old["depth"]).or(record.research_style);
        let report = &old["report"];
        if std::ptr::eq(old, entry) {
            settle_latest(&mut turn, entry, has_report);
        } else {
            let made = report.is_object();
            turn.outcome = Some(if made {
                Outcome::Done
            } else {
                Outcome::Interrupted
            });
        }
        turn.cost_usd = old["costUsd"].as_f64();
        add_transcript(&mut turn, &old["segments"], &old["text"]);
        if report.is_object() {
            let made = Item::Report {
                id: next_item_id(&turn),
                title: owned(&report["title"]),
                markdown: owned(&report["report"]),
            };
            add_artifact(&mut turn, made, &old["segments"]);
        }
        turns.push(turn);
    }
    let last = turns.last().and_then(|turn| turn.outcome);
    let running = last == Some(Outcome::Interrupted);
    remember_stage(&mut record, &turns, entry);
    Some(Built {
        record,
        turns,
        running,
        modified: 0,
    })
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use serde_json::json;

    use super::super::log::SessionLog;
    use super::*;

    const NOW: i64 = 1_800_000_000_000;
    /// The modified time every old file gets here.
    const SAVED: i64 = 1_700_000_000_000;
    const MARKER: &str = "PRIVATE-MARKER ../x";

    /// The store of the versions before `sessions/`: one file, which the older store takes over
    /// and this import then reads there.
    #[test]
    fn the_single_file_store_comes_over_through_the_older_one() {
        let (app, old) = (data(), "agent-sessions.json");
        let session = json!({
            "id": "s", "repoPath": "C:/repo", "worktreePath": "C:/wt/s", "branch": "gd/session/s",
            "base": "b0", "claudeSessionId": "c-1", "model": "opus", "kept": true,
            "turns": [
                { "prompt": "do x", "status": "done", "narration": "did x", "commitHash": "c1" },
                { "prompt": "more", "status": "running", "narration": "half" },
            ],
        });
        let sessions = json!({ "sessions": [session, { "id": "../up" }] });
        write_old(app.path(), old, sessions.to_string());
        crate::sessions::migrate_legacy(app.path()).unwrap();
        assert!(!app.path().join(old).exists(), "it is set aside");
        assert!(app.path().join("agent-sessions.json.bak").exists());
        touch(app.path(), "sessions/s.jsonl", SAVED);

        run_clean(app.path(), 1);
        let session = loaded(app.path(), "s");
        let prompts = session.turns.iter().map(|turn| turn.prompt.text.as_str());
        assert_eq!(prompts.collect::<Vec<_>>(), ["do x", "more"]);
        let ends: Vec<_> = session.turns.iter().map(|turn| turn.outcome).collect();
        assert_eq!(ends, [Some(Outcome::Done), Some(Outcome::Failed)]);
        assert_eq!(wire(app.path(), "s")["record"]["kept"], json!(true));

        // A second one changes no session that is there, and neither does its copy the first's.
        let log = || std::fs::read(app.path().join("sessions/s.jsonl")).unwrap();
        let before = log();
        write_old(app.path(), old, sessions.to_string());
        crate::sessions::migrate_legacy(app.path()).unwrap();
        assert!(log() == before && !app.path().join(old).exists());
        assert!(app.path().join("agent-sessions.json.bak2").exists());
    }

    // ------------------------------------------------------------- an old data folder

    fn data() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn write_old(app: &Path, name: &str, bytes: impl AsRef<[u8]>) {
        let path = app.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        touch(app, name, SAVED);
    }

    fn touch(app: &Path, name: &str, modified: i64) {
        let file = OpenOptions::new().write(true).open(app.join(name)).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_millis(modified as u64))
            .unwrap();
    }

    fn write_log(app: &Path, id: &str, lines: &[Value]) {
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        write_old(app, &format!("sessions/{id}.jsonl"), text);
    }

    fn write_plans(app: &Path, plans: &[Value]) {
        write_old(app, "plans.json", json!({ "plans": plans }).to_string());
    }

    fn write_research(app: &Path, runs: &[Value]) {
        write_old(
            app,
            "research.json",
            json!({ "research": runs }).to_string(),
        );
    }

    type OldFiles = BTreeMap<PathBuf, Option<Vec<u8>>>;

    /// The old files with their bytes; a folder has none.
    fn old_files(app: &Path) -> OldFiles {
        let mut files = OldFiles::new();
        for name in ["plans.json", "research.json", "agent-sessions.json"] {
            if let Ok(bytes) = std::fs::read(app.join(name)) {
                files.insert(name.into(), Some(bytes));
            }
        }
        let dir = app.join("sessions");
        if dir.exists() {
            files.insert(dir.clone(), None);
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                files.insert(path.clone(), std::fs::read(path).ok());
            }
        }
        files
    }

    /// Every run in these tests goes through here: the old files stay as they were, but for
    /// what `wait` itself writes.
    fn run_through(
        app: &Path,
        mut wait: impl FnMut(),
        patience: Duration,
        today: &dyn Fn(&str) -> String,
        arrived: &mut dyn FnMut(LoadedSession),
    ) -> ImportReport {
        let before = RefCell::new(old_files(app));
        let mut wait = || {
            assert!(old_files(app) == *before.borrow(), "an old file changed");
            wait();
            before.replace(old_files(app));
        };
        let run = Run {
            now_ms: NOW,
            patience,
            wait: &mut wait,
            today,
            arrived,
        };
        let report = import_from(app, run);
        assert!(old_files(app) == before.into_inner(), "an old file changed");
        report
    }

    fn run_with(app: &Path, wait: impl FnMut(), patience: Duration) -> ImportReport {
        let mut arrived = 0;
        let count = &mut |_| arrived += 1;
        let report = run_through(app, wait, patience, &str::to_owned, count);
        assert_eq!(report.imported, arrived);
        report
    }

    fn run(app: &Path) -> ImportReport {
        run_with(app, || {}, LOCK_PATIENCE)
    }

    /// A run that brings in `count` sessions and has nothing to report.
    fn run_clean(app: &Path, count: usize) {
        let report = run(app);
        assert!(report.problems.is_empty(), "{report:?}");
        assert_eq!(report.imported, count);
    }

    fn problems(report: &ImportReport) -> Vec<(Option<ImportStore>, Option<&str>, &ImportFailure)> {
        let problems = report.problems.iter();
        problems
            .map(|p| (p.store, p.id.as_deref(), &p.why))
            .collect()
    }

    fn folder(app: &Path, id: &str) -> PathBuf {
        app.join("agent-sessions").join(id)
    }

    fn loaded(app: &Path, id: &str) -> LoadedSession {
        load(&folder(app, id)).unwrap().expect("it was imported")
    }

    fn wire(app: &Path, id: &str) -> Value {
        serde_json::to_value(loaded(app, id)).unwrap()
    }

    fn done_ids(app: &Path) -> Value {
        let bytes = std::fs::read(app.join("agent-sessions/imported.json")).unwrap();
        let list: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(list["v"], 1);
        let copy = std::fs::read(app.join("agent-sessions/imported.copy.json")).unwrap();
        assert_eq!(copy, bytes);
        list["ids"].clone()
    }

    /// Every file of the new store with its bytes.
    fn new_files(app: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut files = BTreeMap::new();
        for entry in std::fs::read_dir(app.join("agent-sessions")).unwrap() {
            let mut path = entry.unwrap().path();
            if path.is_dir() {
                path.push("log.jsonl");
            }
            files.insert(path.clone(), std::fs::read(path).unwrap());
        }
        files
    }

    // ------------------------------------------------------------- records

    fn header(id: &str) -> Value {
        json!({
            "t": "session", "v": 1, "id": id, "createdAt": 5, "repoPath": "C:\\repo",
            "worktreePath": "C:\\data\\worktrees\\w", "branch": "gd/session/w", "base": "b0",
            "claudeSessionId": "conv", "model": "opus", "isolation": "worktree",
            "agent": "claude", "effort": "high", "mcpServers": ["m0"],
        })
    }

    fn turn_line(seq: i64) -> Value {
        json!({
            "t": "turn", "seq": seq, "ts": 100 + seq, "prompt": format!("turn {seq}"),
            "model": "opus",
        })
    }

    fn result_line(seq: i64) -> Value {
        json!({
            "t": "result", "seq": seq, "ts": 200 + seq, "status": "done",
            "narration": format!("answer {seq}"), "commitHash": format!("c{seq}"),
            "costUsd": null, "error": null,
        })
    }

    fn full_plan(id: &str) -> Value {
        json!({
            "id": id, "repoPath": "/r", "agent": "claude", "model": "m", "effort": "low",
            "sessionId": "plan-conv", "nativeSessionId": null,
            "origin": { "goal": "Make it fast", "issueTitle": "Slow start" },
            "seed": {
                "repoPath": "/r", "goal": "Make it fast", "issueTitle": "Slow start",
                "issueBody": "It takes a minute.", "originResearchId": "r1",
                "contextPack": {
                    "files": (0..42).map(|n| format!("f{n}")).collect::<Vec<_>>(),
                    "searches": [], "web": ["https://a", "https://b"],
                },
            },
            "stopped": false, "text": "Looked.\n\n# Fast",
            "segments": [
                { "type": "text", "text": "Looked." },
                { "type": "tool", "tool": "read", "target": "a.rs" },
                { "type": "text", "text": "\n\n# Fast" },
            ],
            "draft": { "title": "Fast", "body": "# Fast", "unverified": ["gone.rs"] },
            "costUsd": 0.25, "implementedSessionId": "s1", "error": null,
        })
    }

    fn full_run(id: &str) -> Value {
        json!({
            "id": id, "repoPath": "/r", "agent": "codex", "model": "m", "effort": "low",
            "depth": "deep", "sessionId": "run-conv", "nativeSessionId": "thread",
            "origin": { "topic": "Caches", "depth": "brainstorm" },
            "seed": { "repoPath": "/r", "topic": "Caches", "depth": "brainstorm" },
            "currentPrompt": "Go deeper",
            "history": [
                {
                    "prompt": "", "segments": [{ "type": "text", "text": "Ideas" }],
                    "text": "Ideas", "report": { "title": "Ideas", "report": "Ideas" },
                    "costUsd": 0.5, "depth": "brainstorm",
                },
                { "prompt": "And disks?", "text": "Half", "report": null, "costUsd": null },
            ],
            "stopped": false, "text": "Deep",
            "segments": [
                { "type": "tool", "tool": "web-search", "target": "lru" },
                { "type": "note", "text": "The search was cut short." },
                { "type": "text", "text": "Deep" },
            ],
            "report": { "title": "Deep", "report": "Deep" }, "costUsd": 0.75,
            "reportPath": ".gitdesktop/research/deep.md", "error": null,
        })
    }

    fn full_log(id: &str) -> Vec<Value> {
        vec![
            header(id),
            json!({
                "t": "turn", "seq": 0, "ts": 10, "prompt": "\n  Fix the lock  \nplease",
                "model": "opus",
            }),
            json!({
                "t": "result", "seq": 0, "ts": 11, "status": "done", "narration": "Ran.Fixed.",
                "segments": [
                    { "type": "text", "text": "Ran." },
                    { "type": "tool", "tool": "run", "target": "cargo test" },
                    { "type": "tool", "tool": "teleport", "target": null },
                    { "type": "text", "text": "Fixed." },
                ],
                "commitHash": "c0", "costUsd": 0.5, "error": null,
            }),
            json!({
                "t": "meta", "ts": 12, "model": "sonnet", "effort": "max", "mcpServers": ["m1"],
            }),
            json!({ "t": "turn", "seq": 1, "ts": 20, "prompt": "More", "model": "sonnet" }),
            json!({
                "t": "result", "seq": 1, "ts": 21, "status": "error", "narration": "",
                "segments": [], "commitHash": null, "costUsd": null, "error": "Cancelled.",
            }),
            json!({ "t": "turn", "seq": 2, "ts": 30, "prompt": "Again", "model": "opus" }),
            json!({
                "t": "result", "seq": 2, "ts": 31, "status": "error", "narration": "Tried.",
                "commitHash": "c2", "costUsd": 0.25, "error": "It broke.",
            }),
            json!({ "t": "status", "ts": 40, "status": "kept" }),
        ]
    }

    /// A log there can be a part that reads as whole.
    #[test]
    fn nothing_comes_over_while_another_app_converts_the_oldest_store() {
        let app = data();
        write_log(app.path(), "s1", &full_log("s1"));
        let oldest = app.path().join("agent-sessions.json");
        std::fs::write(&oldest, r#"{"sessions":[]}"#).unwrap();
        let imported = || {
            let run = Run {
                now_ms: NOW,
                patience: LOCK_PATIENCE,
                wait: &mut || {},
                today: &str::to_owned,
                arrived: &mut |_| {},
            };
            convert_and_import(app.path(), run).imported
        };
        let held = crate::store_lock::lock_store(&oldest);
        assert_eq!(imported(), 0);
        assert!(!folder(app.path(), "s1").exists() && oldest.exists());
        drop(held);
        assert_eq!(imported(), 1);
    }

    // ------------------------------------------------------------- whole sessions

    #[test]
    fn a_delegate_session_comes_over_whole() {
        let app = data();
        write_log(app.path(), "s1", &full_log("s1"));
        write_plans(app.path(), &[full_plan("p1")]);
        run_clean(app.path(), 2);
        let turn = |index: usize, text: &str, fields: Value| {
            let mut turn = json!({
                "id": format!("s1-{index}"), "index": index, "trigger": "user",
                "prompt": { "text": text, "attachments": [], "comments": [], "context": [] },
                "agent": "claude", "access": "edit", "permission": "full",
            });
            let fields = fields.as_object().unwrap().clone();
            turn.as_object_mut().unwrap().extend(fields);
            turn
        };
        let expected = json!({
            "record": {
                "id": "s1", "createdAt": 5, "repoPath": "C:\\repo", "title": "Fix the lock",
                "titleSource": "prompt",
                "workspace": {
                    "mode": "worktree", "path": "C:\\data\\worktrees\\w",
                    "branch": "gd/session/w", "base": "b0",
                },
                "isolation": "host", "agent": "claude", "model": "opus", "effort": "max",
                "access": "edit", "permission": "full", "mcpServers": ["m1"],
                "conversations": { "claude": {
                    "id": "conv", "nativeId": "conv", "cwd": "C:\\data\\worktrees\\w",
                    "lastTurnId": "s1-2",
                } },
                "links": [{ "type": "childOf", "sessionId": "p1" }],
                "kept": true, "pinned": false, "seenSeq": 14,
                "importedFrom": { "store": "delegate", "at": NOW },
            },
            "turns": [
                turn(0, "\n  Fix the lock  \nplease", json!({
                    "startedAt": 10, "endedAt": 11, "model": "opus", "effort": "high",
                    "outcome": "done", "costUsd": 0.5,
                    "items": [
                        { "type": "text", "id": "s1-0/0", "text": "Ran.", "final": false },
                        {
                            "type": "tool", "id": "s1-0/1", "tool": "run",
                            "title": "Run a command", "target": "cargo test", "status": "done",
                            "stoppable": false,
                        },
                        {
                            "type": "tool", "id": "s1-0/2", "tool": "other", "title": "Tool",
                            "status": "done", "stoppable": false,
                        },
                        { "type": "text", "id": "s1-0/3", "text": "Fixed.", "final": true },
                    ],
                    "checkpoint": { "type": "commit", "hash": "c0" },
                })),
                turn(1, "More", json!({
                    "startedAt": 20, "endedAt": 21, "model": "sonnet", "effort": "max",
                    "outcome": "stopped", "items": [],
                })),
                turn(2, "Again", json!({
                    "startedAt": 30, "endedAt": 31, "model": "opus", "effort": "max",
                    "outcome": "failed", "error": "It broke.", "costUsd": 0.25,
                    "items": [
                        { "type": "text", "id": "s1-2/0", "text": "Tried.", "final": false },
                    ],
                    "checkpoint": { "type": "commit", "hash": "c2" },
                })),
            ],
            "requests": [], "queue": [], "seq": 14,
        });
        assert_eq!(wire(app.path(), "s1"), expected);
        let session = loaded(app.path(), "s1");
        assert!(
            session.news_seq <= session.record.seen_seq,
            "it reads as seen"
        );
    }

    #[test]
    fn a_plan_comes_over_whole() {
        let app = data();
        write_plans(app.path(), &[full_plan("p1")]);
        run_clean(app.path(), 1);
        let files: Vec<_> = (0..40).map(|n| format!("f{n}")).collect();
        let examined = format!(
            "Files read: {} \u{2026}and 2 more\nWeb sources: https://a, https://b",
            files.join(", ")
        );
        let expected = json!({
            "record": {
                "id": "p1", "createdAt": SAVED, "repoPath": "/r", "title": "Slow start",
                "titleSource": "prompt",
                "workspace": { "mode": "none", "path": "", "branch": "", "base": "" },
                "isolation": "host", "agent": "claude", "model": "m", "effort": "low",
                "access": "plan", "permission": "editFreely", "mcpServers": [],
                "conversations": { "claude": {
                    "id": "plan-conv", "nativeId": "plan-conv", "cwd": "/r",
                    "lastTurnId": "p1-0",
                } },
                "links": [{ "type": "childOf", "sessionId": "r1" }],
                "kept": false, "pinned": false, "seenSeq": 7,
                "importedFrom": { "store": "plan", "at": NOW },
            },
            "turns": [{
                "id": "p1-0", "index": 0, "trigger": "user",
                "prompt": {
                    "text": "Make it fast", "attachments": [], "comments": [],
                    "context": [
                        { "type": "issue", "title": "Slow start", "body": "It takes a minute." },
                        {
                            "type": "grounding",
                            "title": "Already examined by the prior research stage",
                            "body": examined,
                        },
                    ],
                },
                "agent": "claude", "model": "m", "effort": "low", "access": "plan",
                "permission": "editFreely", "outcome": "done", "costUsd": 0.25,
                "items": [
                    { "type": "text", "id": "p1-0/0", "text": "Looked.", "final": false },
                    {
                        "type": "tool", "id": "p1-0/1", "tool": "read", "title": "Read",
                        "target": "a.rs", "status": "done", "stoppable": false,
                    },
                    { "type": "text", "id": "p1-0/2", "text": "", "final": true },
                    {
                        "type": "plan", "id": "p1-0/3", "title": "Fast", "markdown": "# Fast",
                        "state": "ready", "missingPaths": ["gone.rs"],
                    },
                ],
            }],
            "requests": [], "queue": [], "seq": 7,
        });
        assert_eq!(wire(app.path(), "p1"), expected);
        assert!(!app.path().join("sessions").exists());
    }

    #[test]
    fn a_research_run_comes_over_whole() {
        let app = data();
        write_research(app.path(), &[full_run("r1")]);
        run_clean(app.path(), 1);
        let turn = |index: usize, style: &str, text: &str, fields: Value| {
            let mut turn = json!({
                "id": format!("r1-{index}"), "index": index, "trigger": "user",
                "prompt": { "text": text, "attachments": [], "comments": [], "context": [] },
                "agent": "codex", "model": "m", "effort": "low", "access": "research",
                "permission": "editFreely", "researchStyle": style,
            });
            let fields = fields.as_object().unwrap().clone();
            turn.as_object_mut().unwrap().extend(fields);
            turn
        };
        let expected = json!({
            "record": {
                "id": "r1", "createdAt": SAVED, "repoPath": "/r", "title": "Caches",
                "titleSource": "prompt",
                "workspace": { "mode": "none", "path": "", "branch": "", "base": "" },
                "isolation": "host", "agent": "codex", "model": "m", "effort": "low",
                "access": "research", "permission": "editFreely", "researchStyle": "deep",
                "mcpServers": [],
                "conversations": { "codex": {
                    "id": "run-conv", "nativeId": "thread", "cwd": "/r", "lastTurnId": "r1-2",
                } },
                "links": [{ "type": "savedReport", "path": ".gitdesktop/research/deep.md" }],
                "kept": false, "pinned": false, "seenSeq": 14,
                "importedFrom": { "store": "research", "at": NOW },
            },
            "turns": [
                turn(0, "brainstorm", "Caches", json!({
                    "outcome": "done", "costUsd": 0.5,
                    "items": [
                        { "type": "text", "id": "r1-0/0", "text": "", "final": true },
                        {
                            "type": "report", "id": "r1-0/1", "title": "Ideas",
                            "markdown": "Ideas",
                        },
                    ],
                })),
                turn(1, "deep", "And disks?", json!({
                    "outcome": "interrupted",
                    "items": [
                        { "type": "text", "id": "r1-1/0", "text": "Half", "final": false },
                    ],
                })),
                turn(2, "deep", "Go deeper", json!({
                    "outcome": "done", "costUsd": 0.75,
                    "items": [
                        {
                            "type": "tool", "id": "r1-2/0", "tool": "webSearch",
                            "title": "Search the web", "target": "lru", "status": "done",
                            "stoppable": false,
                        },
                        {
                            "type": "note", "id": "r1-2/1", "code": "imported",
                            "text": "The search was cut short.",
                        },
                        { "type": "text", "id": "r1-2/2", "text": "", "final": true },
                        {
                            "type": "report", "id": "r1-2/3", "title": "Deep",
                            "markdown": "Deep",
                        },
                    ],
                })),
            ],
            "requests": [], "queue": [], "seq": 14,
        });
        assert_eq!(wire(app.path(), "r1"), expected);
        assert!(!app.path().join("sessions").exists());
    }

    // ------------------------------------------------------------- old and odd shapes

    fn conversation(app: &Path, id: &str) -> Option<Conversation> {
        let conversations = loaded(app, id).record.conversations;
        assert!(conversations.len() <= 1);
        conversations.into_values().next()
    }

    #[test]
    fn older_delegate_headers_and_lines_load() {
        let app = data();
        let mut oldest = header("oldest");
        for key in ["isolation", "agent", "effort", "mcpServers"] {
            oldest.as_object_mut().unwrap().remove(key);
        }
        write_log(
            app.path(),
            "oldest",
            &[oldest, turn_line(0), result_line(0)],
        );
        let mut codex = header("codex");
        codex.as_object_mut().unwrap().remove("mcpServers");
        codex["agent"] = json!("codex");
        let thread = json!({ "t": "meta", "ts": 7, "codexThreadId": "thread-legacy" });
        write_log(app.path(), "codex", &[codex, turn_line(0), thread]);
        run_clean(app.path(), 2);

        let oldest = loaded(app.path(), "oldest");
        assert_eq!(oldest.record.agent, Agent::Claude);
        assert_eq!(oldest.record.isolation, Isolation::Host);
        assert_eq!(oldest.record.permission, Permission::Full);
        assert_eq!(oldest.record.effort, "");
        assert!(oldest.record.mcp_servers.is_empty() && oldest.record.links.is_empty());
        assert_eq!(
            oldest.turns[0].items,
            [Item::Text {
                id: "oldest-0/0".into(),
                text: "answer 0".into(),
                r#final: true,
            }]
        );
        let codex = loaded(app.path(), "codex");
        assert_eq!(codex.record.permission, Permission::EditFreely);
        assert_eq!(codex.turns[0].outcome, Some(Outcome::Interrupted));
        let native = conversation(app.path(), "codex").unwrap().native_id;
        assert_eq!(native.as_deref(), Some("thread-legacy"));
    }

    #[test]
    fn older_plans_and_runs_load() {
        let app = data();
        let mut plan = full_plan("p");
        for key in ["stopped", "segments"] {
            plan.as_object_mut().unwrap().remove(key);
        }
        let mut nulls = full_plan("nulls");
        for key in ["origin", "seed", "draft", "implementedSessionId"] {
            nulls[key] = Value::Null;
        }
        write_plans(app.path(), &[plan, nulls]);
        let mut oldest = full_run("oldest");
        for key in ["history", "currentPrompt", "segments", "stopped"] {
            oldest.as_object_mut().unwrap().remove(key);
        }
        let mut distilled = full_run("distilled");
        distilled["fromBrainstormId"] = json!("oldest");
        distilled["origin"] = Value::Null;
        for turn in distilled["history"].as_array_mut().unwrap() {
            turn.as_object_mut().unwrap().remove("depth");
        }
        write_research(app.path(), &[oldest, distilled]);
        run_clean(app.path(), 4);

        let plan = loaded(app.path(), "p");
        assert_eq!(plan.record.created_at, SAVED - 1);
        assert_eq!(plan.turns[0].items.len(), 2, "its prose and its plan");
        let nulls = loaded(app.path(), "nulls");
        assert_eq!(nulls.record.created_at, SAVED);
        assert_eq!(nulls.record.title, "Plan");
        assert!(nulls.record.links.is_empty());
        assert_eq!(nulls.turns[0].prompt.text, "");
        assert!(nulls.turns[0].prompt.context.is_empty());
        assert_eq!(nulls.turns[0].outcome, Some(Outcome::Interrupted));
        let oldest = loaded(app.path(), "oldest");
        assert_eq!(oldest.turns.len(), 1);
        assert_eq!(oldest.turns[0].prompt.text, "Caches");
        let distilled = loaded(app.path(), "distilled");
        assert_eq!(distilled.record.title, "Caches", "from its seed");
        assert_eq!(distilled.record.links.len(), 1, "its saved report alone");
        let deep = |turn: &Turn| turn.research_style == Some(ResearchStyle::Deep);
        assert!(distilled.turns.iter().all(deep));
    }

    #[test]
    fn the_least_a_record_can_hold_gets_the_defaults() {
        let app = data();
        let bare_header = json!({
            "t": "session", "id": "s", "repoPath": "/r", "worktreePath": "/w", "branch": "b",
            "base": "b0", "claudeSessionId": "conv",
        });
        write_log(app.path(), "s", &[bare_header, json!({ "t": "turn" })]);
        write_plans(
            app.path(),
            &[json!({ "id": "p", "repoPath": "/r", "text": "x" })],
        );
        write_research(
            app.path(),
            &[json!({ "id": "r", "repoPath": "/r", "text": "x" })],
        );
        run_clean(app.path(), 3);

        for (id, title, permission) in [
            ("s", "Agent session", Permission::Full),
            ("p", "Plan", Permission::EditFreely),
            ("r", "Research", Permission::EditFreely),
        ] {
            let LoadedSession { record, turns, .. } = loaded(app.path(), id);
            assert_eq!(record.title, title);
            assert_eq!(record.created_at, SAVED);
            assert_eq!(record.agent, Agent::Claude);
            assert_eq!(record.permission, permission);
            assert_eq!((record.model.as_str(), record.effort.as_str()), ("", ""));
            assert!(!record.kept && record.links.is_empty() && record.mcp_servers.is_empty());
            assert_eq!(turns.len(), 1);
            assert_eq!(turns[0].outcome, Some(Outcome::Interrupted));
            assert_eq!(turns[0].started_at, None);
            assert_eq!(turns[0].ended_at, None);
            assert_eq!(turns[0].cost_usd, None);
            assert_eq!(turns[0].checkpoint, None);
        }
        let style = loaded(app.path(), "r").record.research_style;
        assert_eq!(style, Some(ResearchStyle::Brainstorm));
        assert_eq!(conversation(app.path(), "p"), None);
        assert_eq!(conversation(app.path(), "r"), None);
    }

    /// The JSON pointer of every object field in `value`, however deep.
    fn fields(value: &Value, at: &str, found: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                for (key, value) in map {
                    let at = format!("{at}/{key}");
                    fields(value, &at, found);
                    found.push(at);
                }
            }
            Value::Array(entries) => {
                for (index, value) in entries.iter().enumerate() {
                    fields(value, &format!("{at}/{index}"), found);
                }
            }
            _ => {}
        }
    }

    #[test]
    fn any_one_field_missing_or_a_number_costs_no_more_than_itself() {
        let in_a_header = [
            "id",
            "repoPath",
            "worktreePath",
            "branch",
            "base",
            "claudeSessionId",
        ];
        for store in [
            ImportStore::Delegate,
            ImportStore::Plan,
            ImportStore::Research,
        ] {
            let full = |id: &str| match store {
                ImportStore::Delegate => Value::Array(full_log(id)),
                ImportStore::Plan => full_plan(id),
                _ => full_run(id),
            };
            let mut found = Vec::new();
            fields(&full("x"), "", &mut found);
            assert!(found.len() > 25, "{} fields", found.len());

            // Every case is a record of its own, and one run takes them all.
            let app = data();
            let (mut entries, mut good) = (Vec::new(), Vec::new());
            let (mut bad, mut headless) = (0, 0);
            for (index, field) in found.iter().enumerate() {
                for number in [false, true] {
                    let id = format!("x{index}-{number}");
                    let mut broken = full(&id);
                    let (parent, key) = field.rsplit_once('/').unwrap();
                    let holder = broken.pointer_mut(parent).unwrap();
                    let holder = holder.as_object_mut().unwrap();
                    if number {
                        holder.insert(key.to_owned(), json!(7));
                    } else {
                        holder.remove(key);
                    }
                    let required = match store {
                        ImportStore::Delegate => parent == "/0" && in_a_header.contains(&key),
                        _ => parent.is_empty() && ["id", "repoPath"].contains(&key),
                    };
                    if required {
                        bad += 1;
                    } else if store == ImportStore::Delegate && field == "/0/t" {
                        // A log without its header line is no session yet.
                        headless += 1;
                    } else {
                        good.push((id.clone(), format!("{store:?} {field}, number: {number}")));
                    }
                    match store {
                        ImportStore::Delegate => {
                            write_log(app.path(), &id, broken.as_array().unwrap());
                        }
                        _ => entries.push(broken),
                    }
                }
            }
            match store {
                ImportStore::Delegate => assert_eq!((bad, headless), (12, 2)),
                ImportStore::Plan => write_plans(app.path(), &entries),
                _ => write_research(app.path(), &entries),
            }
            let report = run(app.path());
            for (id, case) in &good {
                assert!(folder(app.path(), id).exists(), "{case}");
            }
            assert_eq!((report.imported, report.failed), (good.len(), bad));
            let shape = |problem: &ImportProblem| problem.why == ImportFailure::Shape;
            assert!(report.problems.iter().all(shape), "{report:?}");
        }
    }

    #[test]
    fn a_broken_record_leaves_the_others_alone() {
        let app = data();
        let mut segments_object = full_plan("odd");
        segments_object["segments"] = json!({ "type": "text", "text": "not a list" });
        let entries = [
            json!("a string"),
            json!(null),
            json!({ "id": "../x", "repoPath": "/r", "text": "x" }),
            json!({ "id": "", "repoPath": "/r", "text": "x" }),
            json!({ "id": "no-repo", "text": "x" }),
            full_plan("twice"),
            json!({ "id": "twice", "repoPath": "/other", "text": "x" }),
            segments_object,
        ];
        write_plans(app.path(), &entries);
        write_log(app.path(), "renamed", &[header("another"), turn_line(0)]);
        write_log(
            app.path(),
            "not an id",
            &[header("not an id"), turn_line(0)],
        );
        write_old(app.path(), "sessions/notes.txt", "hello");
        write_log(app.path(), "fine", &[header("fine"), turn_line(0)]);

        let report = run(app.path());
        assert_eq!(report.imported, 3);
        let shape = |store, id| (Some(store), id, &ImportFailure::Shape);
        assert_eq!(
            problems(&report),
            [
                shape(ImportStore::Delegate, Some("renamed")),
                shape(ImportStore::Plan, None),
                shape(ImportStore::Plan, None),
                shape(ImportStore::Plan, None),
                shape(ImportStore::Plan, None),
                shape(ImportStore::Plan, Some("no-repo")),
            ]
        );
        assert_eq!(done_ids(app.path()), json!(["fine", "odd", "twice"]));
        let twice = loaded(app.path(), "twice").record;
        assert_eq!(
            (twice.repo_path.as_str(), twice.created_at),
            ("/r", SAVED - 2)
        );
        let odd = &loaded(app.path(), "odd").turns[0];
        let Item::Text { text, .. } = &odd.items[0] else {
            panic!("its prose stands in for the segments")
        };
        assert_eq!(text, "Looked.", "the rest is the plan");
        assert!(!app.path().join("x").exists());
    }

    #[test]
    fn a_store_key_that_is_no_list_is_reported_and_a_missing_one_is_empty() {
        let app = data();
        write_old(app.path(), "plans.json", r#"{ "plans": { "id": "p" } }"#);
        write_old(app.path(), "research.json", "{}");
        let report = run(app.path());
        assert_eq!(
            problems(&report),
            [(Some(ImportStore::Plan), None, &ImportFailure::Shape)]
        );
        write_old(app.path(), "plans.json", "[]");
        assert_eq!(run(app.path()).problems.len(), 1);
        assert!(!app.path().join("agent-sessions").exists());
    }

    #[test]
    fn a_record_with_nothing_in_it_yet_waits_for_a_later_run() {
        let app = data();
        write_plans(
            app.path(),
            &[json!({ "id": "p", "repoPath": "/r", "text": " \n", "draft": null })],
        );
        write_research(
            app.path(),
            &[json!({ "id": "r", "repoPath": "/r", "text": "", "report": null, "history": [] })],
        );
        write_log(app.path(), "s", &[turn_line(0)]);
        write_old(app.path(), "sessions/zero.jsonl", "");
        run_clean(app.path(), 0);
        assert!(!app.path().join("agent-sessions").exists());

        write_plans(app.path(), &[full_plan("p")]);
        write_research(app.path(), &[full_run("r")]);
        write_log(app.path(), "s", &[turn_line(0), header("s")]);
        run_clean(app.path(), 3);
    }

    #[test]
    fn an_unknown_agent_loses_its_conversation_and_asks_for_everything() {
        let app = data();
        let mut plan = full_plan("p");
        plan["agent"] = json!("gemini");
        write_plans(app.path(), &[plan]);
        let mut header = header("s");
        header["agent"] = json!("gemini");
        write_log(app.path(), "s", &[header, turn_line(0)]);
        run_clean(app.path(), 2);
        for id in ["p", "s"] {
            let session = loaded(app.path(), id);
            assert_eq!(session.record.agent, Agent::Unknown);
            assert_eq!(session.record.permission, Permission::AskAll);
            assert_eq!(session.turns[0].permission, Permission::AskAll);
            // As written, not only as read: the contract drops the key on load.
            let log = std::fs::read_to_string(folder(app.path(), id).join("log.jsonl")).unwrap();
            assert!(log.contains(r#""conversations":{}"#));
        }
    }

    #[test]
    fn a_conversation_keeps_the_id_its_own_cli_knows() {
        let native = |agent: &str, noted: Option<&str>, isolation: &str| {
            let mut header = header("x");
            header["agent"] = json!(agent);
            header["isolation"] = json!(isolation);
            let mut lines = vec![header, turn_line(0)];
            lines.extend(noted.map(|id| json!({ "t": "meta", "nativeSessionId": id })));
            let app = data();
            write_log(app.path(), "x", &lines);
            run_clean(app.path(), 1);
            let conversation = conversation(app.path(), "x").unwrap();
            assert_eq!(conversation.id, "conv");
            assert_eq!(conversation.last_turn_id.as_deref(), Some("x-0"));
            conversation.native_id
        };
        for agent in ["claude", "copilot"] {
            let own = native(agent, None, "worktree");
            assert_eq!(own.as_deref(), Some("conv"), "{agent}");
        }
        for agent in ["codex", "opencode", "antigravity"] {
            assert_eq!(native(agent, None, "container"), None, "{agent}");
            let noted = native(agent, Some("n1"), "worktree");
            assert_eq!(noted.as_deref(), Some("n1"), "{agent}");
        }
    }

    #[test]
    fn a_container_session_stays_kept_and_in_its_container() {
        let app = data();
        for agent in ["opencode", "codex"] {
            let mut header = header(agent);
            header["agent"] = json!(agent);
            header["isolation"] = json!("container");
            let status = |status: &str| json!({ "t": "status", "ts": 1, "status": status });
            let kept = [status("kept"), status("active"), status("kept")];
            let lines = [vec![header, turn_line(0)], kept.to_vec()].concat();
            write_log(app.path(), agent, &lines);
        }
        run_clean(app.path(), 2);
        for agent in ["opencode", "codex"] {
            let record = loaded(app.path(), agent).record;
            assert!(record.kept);
            assert_eq!(record.isolation, Isolation::Container);
            assert_eq!(record.permission, Permission::Full);
            assert_eq!(record.workspace.mode, WorkspaceMode::Worktree);
        }
    }

    #[test]
    fn a_kept_session_that_was_resumed_is_not_kept() {
        let app = data();
        let status = |status: &str| json!({ "t": "status", "ts": 1, "status": status });
        let lines = [header("s"), turn_line(0), status("kept"), status("active")];
        write_log(app.path(), "s", &lines);
        run_clean(app.path(), 1);
        assert!(!loaded(app.path(), "s").record.kept);
    }

    #[test]
    fn a_session_without_a_turn_waits_for_one() {
        let app = data();
        write_log(app.path(), "s", &[header("s")]);
        let report = run(app.path());
        assert_eq!((report.imported, report.failed, report.later), (0, 0, 0));
        assert!(!app.path().join("agent-sessions").exists());
        write_log(
            app.path(),
            "s",
            &[header("s"), turn_line(0), result_line(0)],
        );
        run_clean(app.path(), 1);
        assert_eq!(loaded(app.path(), "s").turns.len(), 1);
    }

    #[test]
    fn a_record_that_is_being_written_waits_for_a_later_run() {
        let app = data();
        let entry = |id: &str| json!({ "id": id, "repoPath": "/r", "text": "Half a" });
        write_log(app.path(), "s", &[header("s"), turn_line(0)]);
        write_log(app.path(), "s-done", &full_log("s-done"));
        write_plans(app.path(), &[entry("p"), full_plan("p-done")]);
        write_research(app.path(), &[entry("r"), full_run("r-done")]);
        let files = [
            "sessions/s.jsonl",
            "sessions/s-done.jsonl",
            "plans.json",
            "research.json",
        ];
        let at = |modified: i64| files.map(|file| touch(app.path(), file, modified));
        at(NOW - 59_000);
        let report = run(app.path());
        assert_eq!((report.imported, report.failed, report.later), (3, 0, 3));
        assert_eq!(done_ids(app.path()), json!(["p-done", "r-done", "s-done"]));
        at(NOW - 60_000);
        run_clean(app.path(), 3);
    }

    #[test]
    fn how_a_turn_ended() {
        let app = data();
        let delegate = |id: &str, error: Value| {
            let result = json!({ "t": "result", "seq": 0, "status": "error", "error": error });
            write_log(app.path(), id, &[header(id), turn_line(0), result]);
        };
        delegate("d-stopped", json!("Cancelled."));
        delegate("d-restart", json!("Interrupted by restart."));
        delegate("d-failed", json!("Boom."));
        delegate("d-silent", json!(null));
        let entry = |id: String, made: &str, stopped: bool, error: Value| {
            let mut entry = json!({
                "id": id, "repoPath": "/r", "text": "x", "stopped": stopped, "error": error,
            });
            if !made.is_empty() {
                entry[made] = json!({ "title": "T", "body": "b", "report": "b" });
            }
            entry
        };
        let entries = |store: &str, made: &str| {
            let id = |end: &str| format!("{store}-{end}");
            [
                entry(id("done"), made, true, json!("Boom.")),
                entry(id("stopped"), "", true, json!("Boom.")),
                entry(id("failed"), "", false, json!("Boom.")),
                entry(id("restart"), "", false, json!(null)),
            ]
        };
        write_plans(app.path(), &entries("p", "draft"));
        write_research(app.path(), &entries("r", "report"));
        run_clean(app.path(), 12);
        for (id, outcome, error) in [
            ("d-stopped", Outcome::Stopped, None),
            ("d-restart", Outcome::Interrupted, None),
            ("d-failed", Outcome::Failed, Some("Boom.")),
            ("d-silent", Outcome::Failed, None),
            ("p-done", Outcome::Done, None),
            ("p-stopped", Outcome::Stopped, None),
            ("p-failed", Outcome::Failed, Some("Boom.")),
            ("p-restart", Outcome::Interrupted, None),
            ("r-done", Outcome::Done, None),
            ("r-stopped", Outcome::Stopped, None),
            ("r-failed", Outcome::Failed, Some("Boom.")),
            ("r-restart", Outcome::Interrupted, None),
        ] {
            let turn = &loaded(app.path(), id).turns[0];
            assert_eq!(turn.outcome, Some(outcome), "{id}");
            assert_eq!(turn.error.as_deref(), error, "{id}");
        }
    }

    #[test]
    fn every_old_tool_keeps_its_kind() {
        let names = "read search list edit write run web-fetch web-search task other";
        let segments: Vec<_> = names
            .split(' ')
            .map(|name| json!({ "type": "tool", "tool": name, "target": "t" }))
            .chain([
                json!({ "type": "tool" }),
                json!({ "type": "hologram", "text": "t" }),
                json!({ "type": "text", "text": "" }),
                json!(7),
            ])
            .collect();
        let app = data();
        write_plans(
            app.path(),
            &[json!({ "id": "p", "repoPath": "/r", "text": "x", "segments": segments })],
        );
        run_clean(app.path(), 1);
        let turn = &wire(app.path(), "p")["turns"][0];
        let items = turn["items"].as_array().unwrap();
        let tools: Vec<_> = items
            .iter()
            .filter(|item| item["type"] == "tool")
            .map(|item| {
                (
                    item["tool"].as_str().unwrap(),
                    item["title"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            tools,
            [
                ("read", "Read"),
                ("search", "Search"),
                ("list", "List"),
                ("edit", "Edit"),
                ("write", "Write"),
                ("run", "Run a command"),
                ("webFetch", "Fetch a page"),
                ("webSearch", "Search the web"),
                ("task", "Task"),
                ("other", "Tool"),
            ]
        );
        assert_eq!(items.len(), 11, "and the prose, which no segment held");
        assert_eq!(items[10]["id"], "p-0/10");
    }

    #[test]
    fn a_title_is_the_first_line_that_says_something() {
        for (text, title) in [
            ("", "Plan"),
            (" \n\t\r\n", "Plan"),
            ("\r\n  Do it  \r\nnow", "Do it"),
            ("one", "one"),
        ] {
            assert_eq!(title_from(text, "Plan"), title);
        }
        let long = title_from(&"\u{e9}".repeat(5_000), "Plan");
        assert_eq!(long, "\u{e9}".repeat(200));
        let cut_at_a_space = format!("{} b", "a".repeat(199));
        assert_eq!(title_from(&cut_at_a_space, "Plan"), "a".repeat(199));
    }

    // ------------------------------------------------------------- the fold

    /// The answers are those of the versions that wrote such logs.
    #[test]
    fn a_log_out_of_order_folds_as_the_old_store_folds_it() {
        let (h, t, r) = (|| header("s"), turn_line, result_line);
        let answered = |turn: usize, answer: usize| {
            let (prompt, text) = (format!("turn {turn}"), format!("answer {answer}"));
            (prompt, Some((text, format!("c{answer}"))))
        };
        let unanswered = |turn: usize| (format!("turn {turn}"), None);
        for (lines, expected) in [
            (
                vec![h(), t(0), t(1), r(1), r(0)],
                vec![answered(0, 0), answered(1, 1)],
            ),
            (
                vec![h(), t(0), t(1), r(0)],
                vec![answered(0, 0), unanswered(1)],
            ),
            (
                vec![h(), t(0), t(1), r(7)],
                vec![unanswered(0), answered(1, 7)],
            ),
            (
                vec![h(), t(0), r(0), r(1), t(1)],
                vec![answered(0, 0), answered(1, 1)],
            ),
            (
                vec![h(), t(0), r(1), t(2)],
                vec![unanswered(0), answered(2, 1)],
            ),
            (vec![t(0), h(), r(0)], vec![answered(0, 0)]),
            (
                vec![h(), t(1), t(0), r(0), r(1)],
                vec![answered(0, 0), answered(1, 1)],
            ),
        ] {
            let app = data();
            write_log(app.path(), "s", &lines);
            run_clean(app.path(), 1);
            let session = loaded(app.path(), "s");
            let mut folded = Vec::new();
            for (index, turn) in session.turns.iter().enumerate() {
                assert_eq!(turn.index as usize, index);
                assert_eq!(turn.id, format!("s-{index}"));
                let answer = match (turn.items.as_slice(), &turn.checkpoint) {
                    ([Item::Text { text, .. }], Some(Checkpoint::Commit { hash, .. })) => {
                        assert_eq!(turn.outcome, Some(Outcome::Done));
                        Some((text.clone(), hash.clone()))
                    }
                    _ => {
                        assert_eq!(turn.outcome, Some(Outcome::Interrupted));
                        None
                    }
                };
                folded.push((turn.prompt.text.clone(), answer));
            }
            assert_eq!(folded, expected);
        }
    }

    #[test]
    fn the_newest_result_wins_and_the_first_one_ends_the_turn() {
        let app = data();
        let mut second = result_line(0);
        second["ts"] = json!(999);
        second["narration"] = json!("better");
        second["commitHash"] = json!(null);
        let lines = [header("s"), turn_line(0), result_line(0), second];
        write_log(app.path(), "s", &lines);
        run_clean(app.path(), 1);
        let turn = &loaded(app.path(), "s").turns[0];
        assert_eq!(turn.ended_at, Some(200));
        assert_eq!(turn.checkpoint, None);
        assert!(matches!(&turn.items[..], [Item::Text { text, .. }] if text == "better"));
    }

    // ------------------------------------------------------------- torn files

    #[test]
    fn a_line_torn_inside_a_character_costs_itself_alone() {
        let app = data();
        let lines = [header("s"), turn_line(0), result_line(0)];
        let mut bytes: Vec<u8> = lines
            .iter()
            .flat_map(|line| format!("{line}\r\n").into_bytes())
            .collect();
        let torn = json!({ "t": "turn", "seq": 1, "prompt": "caf\u{e9}" }).to_string();
        let cut = torn.find('\u{e9}').unwrap() + 1;
        bytes.extend(&torn.as_bytes()[..cut]);
        write_old(app.path(), "sessions/s.jsonl", bytes);
        run_clean(app.path(), 1);
        let turns = loaded(app.path(), "s").turns;
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].outcome, Some(Outcome::Done));
    }

    #[test]
    fn a_store_file_being_rewritten_is_read_again() {
        let app = data();
        write_old(app.path(), "plans.json", "");
        let whole = json!({ "plans": [full_plan("p")] }).to_string();
        let mut states = vec![whole.clone(), whole[..whole.len() / 2].to_owned()];
        let report = run_with(
            app.path(),
            || write_old(app.path(), "plans.json", states.pop().unwrap()),
            LOCK_PATIENCE,
        );
        assert!(report.problems.is_empty(), "{report:?}");
        assert_eq!(report.imported, 1);
        assert!(states.is_empty(), "the third try read it");
    }

    #[test]
    fn a_store_file_that_stays_torn_is_reported_and_read_by_a_later_run() {
        let app = data();
        write_old(app.path(), "plans.json", "{ \"plans\": [\n {");
        write_research(app.path(), &[full_run("r")]);
        write_log(app.path(), "s", &full_log("s"));
        let mut waits = 0;
        let report = run_with(app.path(), || waits += 1, LOCK_PATIENCE);
        assert_eq!(waits, 4, "five tries");
        assert_eq!(report.imported, 2);
        let why = ImportFailure::NotJson { line: 2, column: 2 };
        assert_eq!(problems(&report), [(Some(ImportStore::Plan), None, &why)]);
        assert_eq!(done_ids(app.path()), json!(["r", "s"]));

        write_plans(app.path(), &[full_plan("p")]);
        run_clean(app.path(), 1);
        assert_eq!(done_ids(app.path()), json!(["p", "r", "s"]));
    }

    // ------------------------------------------------------------- once

    fn all_three(app: &Path) {
        write_log(app, "s1", &full_log("s1"));
        write_plans(app, &[full_plan("p1")]);
        write_research(app, &[full_run("r1")]);
    }

    #[test]
    fn nothing_to_import_makes_nothing() {
        let app = data();
        run_clean(app.path(), 0);
        assert_eq!(std::fs::read_dir(app.path()).unwrap().count(), 0);
    }

    #[test]
    fn each_session_is_copied_once() {
        let app = data();
        all_three(app.path());
        run_clean(app.path(), 3);
        let first = new_files(app.path());
        assert_eq!(first.len(), 5, "three sessions and both lists");
        assert_eq!(done_ids(app.path()), json!(["p1", "r1", "s1"]));
        let list = app.path().join("agent-sessions/imported.json");
        let written = std::fs::metadata(&list).unwrap().modified().unwrap();

        // The older install goes on with its own copy, which stays its own.
        let more = [full_log("s1"), vec![turn_line(9)]].concat();
        write_log(app.path(), "s1", &more);
        run_clean(app.path(), 0);
        assert!(
            new_files(app.path()) == first,
            "a second run wrote something"
        );
        let again = std::fs::metadata(&list).unwrap().modified().unwrap();
        assert_eq!(again, written);

        std::fs::remove_dir_all(folder(app.path(), "p1")).unwrap();
        write_log(app.path(), "s2", &[header("s2"), turn_line(0)]);
        run_clean(app.path(), 1);
        assert!(
            !folder(app.path(), "p1").exists(),
            "a removed one stays gone"
        );
        assert_eq!(loaded(app.path(), "s2").turns.len(), 1);
    }

    #[test]
    fn three_hundred_sessions_come_over_in_one_run() {
        let app = data();
        for n in 0..300 {
            let id = format!("s{n:03}");
            write_log(
                app.path(),
                &id,
                &[header(&id), turn_line(0), result_line(0)],
            );
        }
        run_clean(app.path(), 300);
        assert_eq!(done_ids(app.path()).as_array().unwrap().len(), 300);
        assert_eq!(loaded(app.path(), "s299").turns.len(), 1);
    }

    // ------------------------------------------------------------- crashes

    #[test]
    fn a_folder_left_by_a_crash_is_removed_and_its_session_copied_once() {
        let app = data();
        all_three(app.path());
        // As a crash right before the move leaves it: built, but not in its place.
        let staging = app.path().join("agent-sessions-import");
        let left = staging.join("0c5c1ac0");
        let record = base_record(&json!({}), ImportStore::Delegate, "s1", "/r".into(), 1, NOW);
        drop(SessionLog::create(&left, &record).unwrap());
        run_clean(app.path(), 3);
        assert!(!left.exists());
        let kept: Vec<_> = std::fs::read_dir(&staging)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(kept, ["lock"]);
        assert_eq!(loaded(app.path(), "s1").turns.len(), 3);
    }

    #[test]
    fn what_was_built_goes_when_it_cannot_move_in() {
        let app = data();
        write_plans(app.path(), &[full_plan("p")]);
        // A file where the session's folder goes: nothing can be made inside it or moved onto it.
        write_old(app.path(), "agent-sessions/p", "");
        let report = run(app.path());
        assert!(matches!(
            problems(&report)[..],
            [(Some(ImportStore::Plan), Some("p"), ImportFailure::Io(_))]
        ));
        let staging = app.path().join("agent-sessions-import");
        let left = std::fs::read_dir(staging).unwrap().count();
        assert_eq!(left, 1, "only the lock is left");
    }

    #[test]
    fn a_session_that_fails_is_tried_again_by_the_next_run() {
        let app = data();
        all_three(app.path());
        // A folder can't be read as a log.
        let unreadable = app.path().join("sessions/dir.jsonl");
        std::fs::create_dir_all(&unreadable).unwrap();
        let report = run(app.path());
        assert_eq!(report.imported, 3);
        assert!(matches!(
            problems(&report)[..],
            [(
                Some(ImportStore::Delegate),
                Some("dir"),
                ImportFailure::Io(_)
            )]
        ));
        assert_eq!(done_ids(app.path()), json!(["p1", "r1", "s1"]));
        std::fs::remove_dir(&unreadable).unwrap();
        write_log(app.path(), "dir", &[header("dir"), turn_line(0)]);
        run_clean(app.path(), 1);
    }

    #[test]
    fn a_session_that_does_not_read_back_is_refused() {
        let staging = data();
        let record = base_record(&json!({}), ImportStore::Plan, "p", "/r".into(), 1, NOW);
        let turn = new_turn(&record, 0, "x");
        let built = |turns: Vec<Turn>| Built {
            record: record.clone(),
            turns,
            running: false,
            modified: SAVED,
        };
        // Two turns under one id fold into one.
        let twice = built(vec![turn.clone(), turn.clone()]);
        let written = write_session(&staging.path().join("twice"), twice);
        assert_eq!(written, Err(ImportFailure::NotVerified));

        let whole = staging.path().join("whole");
        let session = write_session(&whole, built(vec![turn])).unwrap();
        assert_eq!(read_back(&whole, 1), Ok(session));
        // Without its last line it still has its one turn.
        let log = std::fs::read_to_string(whole.join("log.jsonl")).unwrap();
        let cut = log.trim_end().rfind('\n').unwrap() + 1;
        std::fs::write(whole.join("log.jsonl"), &log[..cut]).unwrap();
        assert_eq!(load(&whole).unwrap().unwrap().turns.len(), 1);
        assert_eq!(read_back(&whole, 1), Err(ImportFailure::NotVerified));
    }

    /// Both ways to write a session give the same lines, their times aside.
    #[test]
    fn the_log_written_at_once_is_the_one_the_engine_writes() {
        let app = data();
        write_log(app.path(), "s", &full_log("s"));
        write_plans(app.path(), &[full_plan("p")]);
        run_clean(app.path(), 2);
        let lines = |folder: &Path| -> Vec<Value> {
            let log = std::fs::read_to_string(folder.join("log.jsonl")).unwrap();
            assert!(log.ends_with('\n'));
            let lines = log.lines().map(|line| {
                let mut line: Value = serde_json::from_str(line).unwrap();
                assert!(line.as_object_mut().unwrap().remove("at").unwrap().is_i64());
                line
            });
            lines.collect()
        };
        for id in ["s", "p"] {
            let session = loaded(app.path(), id);
            let again = app.path().join("again").join(id);
            let mut log = SessionLog::create(&again, &session.record).unwrap();
            for event in session.turns.into_iter().flat_map(events_of) {
                log.append(&event).unwrap();
            }
            assert_eq!(lines(&folder(app.path(), id)), lines(&again));
        }
    }

    #[test]
    fn a_built_session_never_replaces_a_folder() {
        let app = data();
        let (built, target) = (app.path().join("built"), app.path().join("target"));
        std::fs::create_dir_all(&built).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        let rename = |from: &Path, to: &Path| std::fs::rename(from, to);
        let refused = place(&built, &target, rename).unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
        assert!(built.exists(), "it wasn't moved");
        std::fs::remove_dir(&target).unwrap();
        place(&built, &target, rename).unwrap();
        assert!(target.exists() && !built.exists());
    }

    #[test]
    fn a_move_that_is_held_up_is_tried_five_times() {
        let app = data();
        for (held, moved) in [(4, true), (5, false)] {
            let mut tries = 0;
            let result = place(app.path(), &app.path().join("new"), |_, _| {
                tries += 1;
                match tries > held {
                    true => Ok(()),
                    false => Err(ErrorKind::PermissionDenied.into()),
                }
            });
            assert_eq!((result.is_ok(), tries), (moved, 5));
        }
    }

    fn remove_lists(app: &Path) {
        for name in ["imported.json", "imported.copy.json"] {
            std::fs::remove_file(app.join("agent-sessions").join(name)).unwrap();
        }
    }

    #[test]
    fn a_lost_list_is_rebuilt_from_the_folders() {
        let app = data();
        all_three(app.path());
        run_clean(app.path(), 3);
        let first = new_files(app.path());
        remove_lists(app.path());
        run_clean(app.path(), 0);
        assert!(new_files(app.path()) == first);
        std::fs::remove_dir_all(folder(app.path(), "s1")).unwrap();
        run_clean(app.path(), 0);
        assert!(!folder(app.path(), "s1").exists());
    }

    #[test]
    fn a_session_a_power_cut_emptied_is_built_again() {
        for damage in [Some(vec![]), Some(vec![0; 400]), None] {
            let app = data();
            all_three(app.path());
            run_clean(app.path(), 3);
            let whole = wire(app.path(), "s1");
            let log = folder(app.path(), "s1").join("log.jsonl");
            match damage {
                Some(bytes) => std::fs::write(&log, bytes).unwrap(),
                None => std::fs::remove_file(&log).unwrap(),
            }
            assert_eq!(load(&folder(app.path(), "s1")).unwrap(), None);
            remove_lists(app.path());
            run_clean(app.path(), 1);
            assert_eq!(wire(app.path(), "s1"), whole);
            assert_eq!(done_ids(app.path()), json!(["p1", "r1", "s1"]));
        }
    }

    #[test]
    fn either_list_stands_in_for_the_other() {
        for (damaged, id) in [("imported.json", "s2"), ("imported.copy.json", "s3")] {
            for damage in [Some(vec![0; 40]), Some(vec![]), None] {
                let app = data();
                all_three(app.path());
                run_clean(app.path(), 3);
                std::fs::remove_dir_all(folder(app.path(), "p1")).unwrap();
                let list = app.path().join("agent-sessions").join(damaged);
                match damage {
                    Some(bytes) => std::fs::write(&list, bytes).unwrap(),
                    None => std::fs::remove_file(&list).unwrap(),
                }
                write_log(app.path(), id, &[header(id), turn_line(0)]);
                run_clean(app.path(), 1);
                assert!(
                    !folder(app.path(), "p1").exists(),
                    "a removed one stays gone"
                );
                assert_eq!(done_ids(app.path()), json!(["p1", "r1", "s1", id]));
            }
        }
    }

    #[test]
    fn the_words_of_a_plan_or_report_stand_once() {
        let answer = |session: &LoadedSession| {
            let items = session.turns[0].items.iter();
            let texts = items.filter_map(|item| match item {
                Item::Text { text, .. } => Some(text.clone()),
                _ => None,
            });
            texts.collect::<Vec<_>>()
        };
        let plan = "I looked.\n\nTitle: Fast\n\n## Steps\nPaint it.";
        let report = "I read.\n\n# Fast\n\n## Findings\nIt is.";
        let body = "## Steps\nPaint it.".to_owned();
        let found = "# Fast\n\n## Findings\nIt is.".to_owned();
        let app = data();
        let entry = |id: &str, text: &str| json!({ "id": id, "repoPath": "/r", "text": text });
        let mut plans = [entry("p1", plan), entry("p2", "Something else.")];
        for entry in &mut plans {
            entry["draft"] = json!({ "title": "Fast", "body": body });
        }
        // The older version took off the fence that a plan ended in.
        let code = "## Steps\n```\nls".to_owned();
        let mut plans = Vec::from(plans);
        plans.push(entry(
            "p3",
            &format!("I looked.\n\nTitle: Fast\n\n{code}\n```"),
        ));
        plans[2]["draft"] = json!({ "title": "Fast", "body": code });
        let mut run = entry("r1", report);
        run["report"] = json!({ "title": "Fast", "report": found });
        write_plans(app.path(), &plans);
        // The older version took all of an answer that has its heading in the middle.
        let mut whole = entry("r2", report);
        whole["report"] = json!({ "title": "Fast", "report": report });
        write_research(app.path(), &[run, whole]);
        run_clean(app.path(), 5);
        let report = report.to_owned();
        for (id, said, made) in [
            ("r2", "", &report),
            ("p1", "I looked.", &body),
            ("p2", "Something else.", &body),
            ("p3", "I looked.", &code),
            ("r1", "I read.", &found),
        ] {
            let session = loaded(app.path(), id);
            assert_eq!(answer(&session), [said], "{id}");
            let last = session.turns[0].items.last();
            let markdown = match last {
                Some(Item::Plan { markdown, .. } | Item::Report { markdown, .. }) => markdown,
                other => panic!("{other:?}"),
            };
            assert_eq!(markdown, made, "{id}");
        }
    }

    /// The older version read all that was said in a turn as one text, so what it stored can begin
    /// ahead of the last piece. Words that only look like its end stay.
    #[test]
    fn a_report_said_in_pieces_leaves_no_second_copy_of_its_end() {
        let app = data();
        let piece = |text: &str| json!({ "type": "text", "text": text });
        let tool = || json!({ "type": "tool", "tool": "read", "target": "a.rs" });
        let run = |id: &str, pieces: &[&str], report: &str| {
            let segments = pieces.iter().flat_map(|text| [piece(text), tool()]);
            json!({
                "id": id, "repoPath": "/r", "text": pieces.concat(),
                "segments": segments.collect::<Vec<_>>(),
                "report": { "title": "Fast", "report": report },
            })
        };
        let begun = ["I read.\n\n# Fast\n\nIt is", "\n\nunsafe."];
        let three = ["# Fast", "\n\nFirst.", "\n\nDone."];
        let blank = ["# Fast", "\n\n\n", "\n\nDone.", "\n\n "];
        let runs = [
            run("r1", &begun, "# Fast\n\nIt is\n\nunsafe."),
            run("r2", &["I read.", "\n\nSo:\n\n# Fast\nx"], "# Fast\nx"),
            run("r3", &["I read.", "\n\nsafe."], "# Fast\n\nIt is unsafe."),
            run("r4", &["I read.", "\n\nsafe."], "# Fast\n\nsafe."),
            run("r5", &three, "# Fast\n\nFirst.\n\nDone."),
            run("r6", &["# Fast", "\n\n    ls\nx"], "# Fast\n\n    ls\nx"),
            run("r7", &blank, "# Fast\n\n\n\n\nDone."),
        ];
        write_research(app.path(), &runs);
        let steps = ["Title: Fast\n\nFirst.", "\n\nSecond.", "\n\nDone."];
        let mut plan = run("p1", &steps, "");
        plan["draft"] = json!({ "title": "Fast", "body": "First.\n\nSecond.\n\nDone." });
        let cut = ["Look.\nTitle: Add", " caching\n\n## Steps\nx"];
        let mut other = run("p2", &cut, "");
        other["draft"] = json!({ "title": "Add caching", "body": "## Steps\nx" });
        write_plans(app.path(), &[plan, other]);
        run_clean(app.path(), 9);
        for (id, said) in [
            ("r1", &[begun[0], ""][..]),
            ("r2", &["I read.", "So:"]),
            ("r3", &["I read.", "\n\nsafe."]),
            ("r4", &["I read.", "\n\nsafe."]),
            ("r5", &["# Fast", "\n\nFirst.", ""]),
            ("r6", &["# Fast", ""]),
            ("r7", &["# Fast", ""]),
            ("p1", &[steps[0], steps[1], ""]),
            ("p2", &[cut[0], ""]),
        ] {
            let session = loaded(app.path(), id);
            let items = session.turns[0].items.iter();
            let texts = items.filter_map(|item| match item {
                Item::Text { text, .. } => Some(text.as_str()),
                _ => None,
            });
            assert_eq!(texts.collect::<Vec<_>>(), said, "{id}");
        }
    }

    #[test]
    fn two_damaged_lists_stop_the_import() {
        let app = data();
        all_three(app.path());
        run_clean(app.path(), 3);
        for name in ["imported.json", "imported.copy.json"] {
            write_old(app.path(), &format!("agent-sessions/{name}"), [0; 40]);
        }
        write_log(app.path(), "s2", &[header("s2"), turn_line(0)]);
        let report = run(app.path());
        assert_eq!(report.stopped, Some(ImportFailure::ListUnreadable));
        assert_eq!((report.imported, report.failed), (0, 0));
        assert!(!folder(app.path(), "s2").exists());
    }

    #[test]
    fn an_unreadable_list_stops_the_import() {
        let app = data();
        all_three(app.path());
        let list = app.path().join("agent-sessions/imported.json");
        std::fs::create_dir_all(list.parent().unwrap()).unwrap();
        for text in [
            "",
            r#"{ "v": 1, "ids": ["s1""#,
            r#"{ "v": 1 }"#,
            r#"{ "v": 1, "ids": [7] }"#,
            r#"{ "v": 2, "ids": [] }"#,
            "[]",
        ] {
            std::fs::write(&list, text).unwrap();
            let report = run(app.path());
            assert_eq!(report.imported, 0, "{text}");
            assert_eq!(
                problems(&report),
                [(None, None, &ImportFailure::ListUnreadable)],
                "{text}"
            );
            let files = new_files(app.path());
            assert_eq!(files.len(), 1, "{text}");
            assert_eq!(files[&list], text.as_bytes());
        }
    }

    // ------------------------------------------------------------- two at once

    #[test]
    fn two_windows_copy_each_session_once() {
        let app = data();
        all_three(app.path());
        for n in 0..40 {
            let id = format!("n{n}");
            write_log(
                app.path(),
                &id,
                &[header(&id), turn_line(0), result_line(0)],
            );
        }
        let start = std::sync::Barrier::new(2);
        let one = || {
            start.wait();
            // Long enough for the other to finish on a busy machine.
            run_with(app.path(), || {}, Duration::from_secs(120))
        };
        let reports = std::thread::scope(|scope| {
            [scope.spawn(one), scope.spawn(one)].map(|thread| thread.join().unwrap())
        });
        for report in &reports {
            assert!(report.problems.is_empty(), "{report:?}");
        }
        let counts = reports.map(|report| report.imported);
        assert!(counts == [43, 0] || counts == [0, 43], "{counts:?}");
        assert_eq!(done_ids(app.path()).as_array().unwrap().len(), 43);
        assert_eq!(loaded(app.path(), "n0").seq, 5);
    }

    #[test]
    fn a_held_lock_leaves_everything_for_later() {
        let app = data();
        all_three(app.path());
        let staging = app.path().join("agent-sessions-import");
        let held = take_lock(&staging, Duration::ZERO).unwrap();
        let theirs = staging.join("being-built");
        std::fs::create_dir(&theirs).unwrap();
        let report = run_with(app.path(), || {}, Duration::from_millis(150));
        assert_eq!(report.imported, 0);
        assert_eq!(problems(&report), [(None, None, &ImportFailure::Busy)]);
        assert_eq!(report.stopped, Some(ImportFailure::Busy));
        assert_eq!((report.failed, report.unreadable.len()), (0, 0));
        assert!(theirs.exists());
        assert!(!app.path().join("agent-sessions").exists());
        drop(held);
        run_clean(app.path(), 3);
    }

    // ------------------------------------------------------------- what the caller hears

    #[test]
    fn failures_are_counted_by_what_failed() {
        let app = data();
        let no_repo = json!({ "id": "p", "text": "x" });
        write_plans(app.path(), &[json!(7), no_repo, full_plan("fine")]);
        write_log(app.path(), "renamed", &[header("another"), turn_line(0)]);
        write_old(app.path(), "research.json", "{");
        let report = run(app.path());
        assert_eq!((report.imported, report.failed, report.later), (1, 3, 0));
        assert_eq!(report.unreadable, [ImportStore::Research]);
        assert_eq!(report.stopped, None);
        assert_eq!(report.problems.len(), 4);

        // A list that can't be saved is no session that failed.
        let app = data();
        all_three(app.path());
        let in_the_way = app.path().join("agent-sessions/imported.tmp");
        std::fs::create_dir_all(&in_the_way).unwrap();
        let report = run(app.path());
        assert_eq!((report.imported, report.failed), (3, 0));
        assert_eq!((report.unreadable.len(), report.stopped), (0, None));
        assert_eq!(report.problems.len(), 3, "once per store");
        std::fs::remove_dir(&in_the_way).unwrap();
        run_clean(app.path(), 0);
        assert_eq!(done_ids(app.path()), json!(["p1", "r1", "s1"]));
    }

    #[test]
    fn each_session_is_handed_over_whole_once_its_folder_is_there() {
        let app = data();
        all_three(app.path());
        let mut arrived = Vec::new();
        let mut take = |session: LoadedSession| {
            assert_eq!(session, loaded(app.path(), &session.record.id));
            // The stores before this one are noted already, in case this run dies here.
            if session.record.id != "s1" {
                let noted = match session.record.id.as_str() {
                    "p1" => json!(["s1"]),
                    _ => json!(["p1", "s1"]),
                };
                assert_eq!(done_ids(app.path()), noted);
            }
            arrived.push(session.record.id);
        };
        let once = Duration::ZERO;
        run_through(app.path(), || {}, once, &str::to_owned, &mut take);
        assert_eq!(arrived, ["s1", "p1", "r1"]);
    }

    #[test]
    fn a_moved_repository_is_named_where_it_is_now() {
        let app = data();
        all_three(app.path());
        let today = |path: &str| match path {
            "/r" => "/moved/r".to_owned(),
            "C:\\repo" => "D:\\repo".to_owned(),
            other => panic!("{other} is no repository"),
        };
        run_through(app.path(), || {}, Duration::ZERO, &today, &mut |_| {});
        for (id, repo, cwd) in [
            ("p1", "/moved/r", "/moved/r"),
            ("r1", "/moved/r", "/moved/r"),
            // Its folder is GitDesktop's own and didn't move with the repository.
            ("s1", "D:\\repo", "C:\\data\\worktrees\\w"),
        ] {
            assert_eq!(loaded(app.path(), id).record.repo_path, repo);
            assert_eq!(conversation(app.path(), id).unwrap().cwd, cwd);
        }
    }

    // ------------------------------------------------------------- privacy

    /// Every string in `value` becomes the marker, but for a log line's kind.
    fn marked(value: &mut Value) {
        match value {
            Value::String(text) => *text = MARKER.to_owned(),
            Value::Array(entries) => entries.iter_mut().for_each(marked),
            Value::Object(map) => {
                let named = map.iter_mut().filter(|(key, _)| *key != "t");
                named.for_each(|(_, value)| marked(value));
            }
            _ => {}
        }
    }

    fn run_quoting_nothing(app: &Path, problems: usize) {
        let report = run(app);
        let told = format!("{report:?}").contains("PRIVATE-MARKER");
        assert!(!told, "a failure quotes a record");
        assert_eq!(report.imported, 0);
        assert_eq!(report.problems.len(), problems);
    }

    #[test]
    fn a_failure_never_quotes_a_record() {
        let app = data();
        let mut log = Value::Array(full_log("s"));
        marked(&mut log);
        write_log(app.path(), "s", log.as_array().unwrap());
        let mut no_branch = header("t");
        marked(&mut no_branch);
        no_branch["id"] = json!("t");
        no_branch["branch"] = json!([MARKER]);
        write_log(app.path(), "t", &[no_branch]);
        for (file, key, full) in [
            ("plans.json", "plans", full_plan("p")),
            ("research.json", "research", full_run("r")),
        ] {
            let mut bad_id = full;
            marked(&mut bad_id);
            let mut no_repo = bad_id.clone();
            no_repo["id"] = json!(key);
            no_repo["repoPath"] = json!([MARKER]);
            let entries = json!([MARKER, [MARKER], bad_id, no_repo]);
            write_old(app.path(), file, json!({ key: entries }).to_string());
        }
        run_quoting_nothing(app.path(), 10);

        for text in [
            format!(r#"{{ "plans": "{MARKER}", "research": "{MARKER}" }}"#),
            format!(r#"{{ "plans": ["{MARKER}" "{MARKER}"], "research": {MARKER} }}"#),
            format!(r#""{MARKER}""#),
        ] {
            write_old(app.path(), "plans.json", &text);
            write_old(app.path(), "research.json", &text);
            run_quoting_nothing(app.path(), 4);
        }
        let list = format!(r#"{{ "v": "{MARKER}", "ids": "{MARKER}" }}"#);
        write_old(app.path(), "agent-sessions/imported.json", list);
        run_quoting_nothing(app.path(), 1);
    }
    /// Whoever is discarded while the rest still come over must not come back after a crash.
    #[test]
    fn the_list_is_written_while_the_sessions_come() {
        let app = tempfile::tempdir().unwrap();
        let entry = |n: usize| full_plan(&format!("p{n}"));
        write_plans(app.path(), &(0..25).map(entry).collect::<Vec<Value>>());
        let mut listed = Vec::new();
        let mut arrived = |_| {
            let list = std::fs::read(app.path().join("agent-sessions/imported.json"));
            let list = list
                .ok()
                .map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap());
            listed.push(list.map_or(0, |list| list["ids"].as_array().unwrap().len()));
        };
        let own = str::to_owned;
        run_through(app.path(), || {}, LOCK_PATIENCE, &own, &mut arrived);
        assert_eq!(
            (listed[9], listed[10], listed[20], listed[24]),
            (0, 10, 20, 20)
        );
        assert_eq!(done_ids(app.path()).as_array().unwrap().len(), 25);
    }
}
