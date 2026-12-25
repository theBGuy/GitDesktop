//! What the app reads of every agent session's log without opening the session: which worktrees
//! are a session's, and which folders a container worked in.
//!
//! There are two stores. The live engine's (`agent-sessions/`) belongs to `live/`. The one of
//! versions before it holds a JSON-Lines file per session at `<app_data>/sessions/<id>.jsonl`: a
//! `session` header, then `turn`, `result`, `status` and `meta` lines. Those files are the
//! user's: only a Keep still adds a line, and nothing deletes one, so an older version finds them.
//! `live/import.rs` copies their sessions over.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult};
use crate::git::container_worktree::{
    count_known, count_unsaid, is_gone, mark_known, session_folders, LoggedSession,
};
use crate::git::worktree::canonical_wt_path;

/// Serializes every append process-wide, so that lines never interleave.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Back-compat default for sessions persisted before isolation was a field:
/// they ran on the host, confined only by the worktree.
fn default_isolation() -> String {
    "worktree".to_string()
}

/// Back-compat default for sessions persisted before the agent was a field.
fn default_agent() -> String {
    "claude".to_string()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ----------------------------------------------------------------- on-disk schema (v1)

/// One transcript line, internally tagged on `t`. A `meta` line has no variant: nothing here
/// reads or writes one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Event {
    Session(Header),
    Turn(TurnEvent),
    Result(ResultEvent),
    Status(StatusEvent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    v: u32,
    id: String,
    created_at: i64,
    repo_path: String,
    worktree_path: String,
    branch: String,
    base: String,
    claude_session_id: String,
    model: String,
    /// How the session runs: "worktree" (host, worktree-only) or "container".
    /// Fixed at creation — every turn must run the same way (`--resume` keeps its
    /// transcript in a mode-specific place).
    #[serde(default = "default_isolation")]
    isolation: String,
    /// Which CLI drives the session: "claude" or "codex". Fixed at creation.
    #[serde(default = "default_agent")]
    agent: String,
    /// Reasoning/effort level ("" = provider default; else low/medium/high/xhigh).
    /// Mapped per-CLI at invocation. Changeable mid-session (folded last-wins like
    /// `model`); the header carries the creation value. New field → defaults "".
    #[serde(default)]
    effort: String,
    /// Ids of the MCP servers this session opted into (from the settings
    /// registry). Fixed at creation. New field → defaults to empty (no MCP).
    #[serde(default)]
    mcp_servers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnEvent {
    seq: u32,
    ts: i64,
    prompt: String,
    model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResultEvent {
    seq: u32,
    ts: i64,
    /// Terminal turn status as persisted: "done" or "error".
    status: String,
    narration: String,
    commit_hash: Option<String>,
    cost_usd: Option<f64>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusEvent {
    ts: i64,
    /// "kept" or "active".
    status: String,
}

// ----------------------------------------------------------------- paths + io

fn sessions_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
        .join("sessions");
    Ok(dir)
}

/// Session ids are app-generated (`worktree.rs::new_session_id` → hex), but they
/// arrive from the frontend, so guard against path traversal before using one in
/// a filename.
pub(crate) fn validate_id(id: &str) -> AppResult<()> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::InvalidArgument(format!(
            "invalid session id: {id:?}"
        )));
    }
    Ok(())
}

fn append_to_dir(dir: &Path, id: &str, event: &Event) -> AppResult<()> {
    validate_id(id)?;
    let line = serde_json::to_string(event)
        .map_err(|e| AppError::Command(format!("serialize transcript event: {e}")))?;
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| AppError::Command("transcript write lock poisoned".into()))?;
    std::fs::create_dir_all(dir)?;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(format!("{id}.jsonl")))?;
    f.write_all(line.as_bytes())?;
    f.write_all(b"\n")?;
    Ok(())
}

/// Reads only a session file's header (line 1), without folding the whole
/// transcript — the worktree manager's exclusion gate only needs each session's
/// owned worktree path, and a kept session's log can be long.
fn read_header(path: &Path) -> Option<Header> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    let mut line = String::new();
    std::io::BufReader::new(file).read_line(&mut line).ok()?;
    match serde_json::from_str::<Event>(line.trim()).ok()? {
        Event::Session(h) => Some(h),
        _ => None,
    }
}

/// The set of absolute worktree paths owned by persisted agent sessions (active
/// or kept), normalized (lower-cased, forward-slashed) for path comparison.
///
/// This is the **authoritative** exclusion set for the user-facing worktree
/// manager: a worktree a live/kept session depends on must never be listed to,
/// switched into, or deleted by the user (the user dogfoods `gd/session/*` in a
/// real repo). The manager pairs this with a secondary `gd/session/*`-branch +
/// app-data-path filter as defense-in-depth, so a real session worktree stays
/// hidden even if the registry entry is missing. It covers both session stores: this one and
/// the live one (`agent-sessions/`), where only a session with its own worktree counts.
pub(crate) fn session_worktree_paths(app: &AppHandle) -> std::collections::HashSet<String> {
    let Ok(app_data) = app.path().app_data_dir() else {
        return std::collections::HashSet::new();
    };
    // File work, and its callers are async commands: the runtime moves its other tasks away.
    tokio::task::block_in_place(|| {
        let mut read = READ_LOGS.lock().unwrap_or_else(|e| e.into_inner());
        let prefix = crate::live::manager::store_prefix();
        worktree_paths_under(&app_data, &prefix, &mut read)
    })
}

/// What a live session's log has told so far. The log only grows, so the next look starts at
/// `offset`, the end of the last whole line read.
#[derive(Default)]
struct ReadLog {
    offset: u64,
    worktree: Option<String>,
}

type ReadLogs = std::collections::BTreeMap<PathBuf, ReadLog>;

static READ_LOGS: Mutex<ReadLogs> = Mutex::new(ReadLogs::new());

/// `prefix` leads the live store's folder name in a cold-start window.
fn worktree_paths_under(
    app_data: &Path,
    prefix: &str,
    read: &mut ReadLogs,
) -> std::collections::HashSet<String> {
    let mut set = std::collections::HashSet::new();
    let entries = |dir: &str| {
        let rd = std::fs::read_dir(app_data.join(dir));
        rd.into_iter().flatten().flatten()
    };
    for entry in entries("sessions") {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        if let Some(h) = read_header(&path) {
            if !h.worktree_path.is_empty() {
                set.insert(crate::git::worktree::normalize_wt_path(&h.worktree_path));
            }
        }
    }
    let mut before = std::mem::take(read);
    for entry in entries(&format!("{prefix}agent-sessions")) {
        let log = entry.path().join("log.jsonl");
        let mut known = before.remove(&log).unwrap_or_default();
        match live_worktree(&log, &mut known) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(Some(path)) => {
                set.insert(crate::git::worktree::normalize_wt_path(&path));
            }
            // A log that can't be read right now still owns the worktree it named.
            Err(_) => set.extend(
                known
                    .worktree
                    .as_deref()
                    .map(crate::git::worktree::normalize_wt_path),
            ),
            Ok(None) => {}
        }
        read.insert(log, known);
    }
    set
}

/// The worktree a live session's log gives it now: one it can get, or lose, long after its first
/// line. Reads what was appended since `known`, and everything when the file got shorter.
fn live_worktree(log: &Path, known: &mut ReadLog) -> std::io::Result<Option<String>> {
    use std::io::{BufRead, Seek, SeekFrom};
    let size = std::fs::metadata(log)?.len();
    if size < known.offset {
        *known = ReadLog::default();
    }
    if size == known.offset {
        return Ok(known.worktree.clone());
    }
    let mut reader = std::io::BufReader::new(std::fs::File::open(log)?);
    reader.seek(SeekFrom::Start(known.offset))?;
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        let next = worktree_change(&line);
        // The last line can be half written: it counts for this answer and is read again.
        if line.last() != Some(&b'\n') {
            return Ok(next.unwrap_or_else(|| known.worktree.clone()));
        }
        known.offset += read as u64;
        if let Some(worktree) = next {
            known.worktree = worktree;
        }
    }
}

/// What a log line says about the session's own worktree; `None` = nothing.
fn worktree_change(line: &[u8]) -> Option<Option<String>> {
    let text = std::str::from_utf8(line).ok()?;
    // Parsing every line would make this read as slow as loading the session.
    if !text.contains("\"sessionCreated\"") && !text.contains("\"sessionPatched\"") {
        return None;
    }
    let event: serde_json::Value = serde_json::from_str(text).ok()?;
    let workspace = match event["kind"].as_str()? {
        "sessionCreated" => &event["record"]["workspace"],
        "sessionPatched" => &event["patch"]["workspace"],
        _ => return None,
    };
    let (mode, path) = (workspace["mode"].as_str()?, workspace["path"].as_str()?);
    let own = mode == "worktree" && !path.is_empty();
    Some(own.then(|| path.to_owned()))
}

/// A log's header wherever its line sits, reading no further: older versions could write a turn
/// line ahead of it.
fn find_header(path: &Path) -> Option<Header> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    std::io::BufReader::new(file)
        .split(b'\n')
        .map_while(Result::ok)
        .find_map(|line| match serde_json::from_slice::<Event>(&line) {
            Ok(Event::Session(header)) => Some(header),
            _ => None,
        })
}

/// The sessions of a store as the git layer wants to hear of them, kept ones included.
#[derive(Default)]
struct Logged {
    sessions: Vec<LoggedSession>,
    /// Isolated in a way this version doesn't know.
    unknown: Vec<LoggedSession>,
    /// A log is there that doesn't say what worked in its session's folder, or in which.
    unread: bool,
}

impl Logged {
    fn add(&mut self, isolation: &str, worktree: String, repo: String) {
        let container = !matches!(isolation, "host" | "worktree");
        let to = match isolation {
            "host" | "worktree" | "container" => &mut self.sessions,
            _ => &mut self.unknown,
        };
        to.push(LoggedSession {
            worktree,
            repo,
            container,
        });
    }
}

/// How much of the log of a session on this computer to read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Lines {
    /// Its first line says that no container worked in its folder.
    First,
    /// For the names of all its folders, while another log names none.
    All,
}

fn logged_sessions(dir: &Path) -> Logged {
    let mut logged = Logged::default();
    let logs = std::fs::read_dir(dir).into_iter().flatten().flatten();
    for log in logs.map(|entry| entry.path()) {
        if log.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        match find_header(&log) {
            Some(header) => {
                logged.add(&header.isolation, header.worktree_path, header.repo_path);
            }
            None => logged.unread |= !is_gone(&log),
        }
    }
    logged
}

/// Adds the sessions of the live stores, a cold-start window's too.
fn add_live_sessions(app_data: &Path, lines: Lines, logged: &mut Logged) {
    let stores = std::fs::read_dir(app_data).into_iter().flatten().flatten();
    let stores = stores.filter(|store| {
        let name = store.file_name();
        name.to_string_lossy().ends_with("agent-sessions")
    });
    let folders = stores.flat_map(|store| std::fs::read_dir(store.path()).into_iter().flatten());
    for folder in folders.flatten() {
        let log = folder.path().join("log.jsonl");
        if add_live_session(&log, lines, logged).is_none() {
            // A folder without a log is no session.
            logged.unread |= !is_gone(&log);
        }
    }
}

/// Adds a live session with a worktree of its own. Its first line says how it is isolated, for
/// good; the later ones say where its folder and its repository are by now. `None` = the log
/// can't be read.
fn add_live_session(log: &Path, lines_of_hosts: Lines, logged: &mut Logged) -> Option<()> {
    use std::io::BufRead;
    let mut lines = std::io::BufReader::new(std::fs::File::open(log).ok()?).split(b'\n');
    let first: serde_json::Value = serde_json::from_slice(&lines.next()?.ok()?).ok()?;
    let record = &first["record"];
    let isolation = record["isolation"].as_str()?;
    let mut repo = record["repoPath"].as_str()?.to_owned();
    let own = |workspace: &serde_json::Value| {
        let is_own = workspace["mode"] == "worktree";
        is_own.then(|| workspace["path"].as_str().unwrap_or_default().to_owned())
    };
    let mut worktree = own(&record["workspace"]);
    if isolation != "host" || lines_of_hosts == Lines::All {
        for line in lines {
            let line = line.ok()?;
            let text = String::from_utf8_lossy(&line);
            if !text.contains("\"sessionPatched\"") {
                continue;
            }
            let event: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
            let patch = &event["patch"];
            if let Some(moved) = patch["repoPath"].as_str() {
                repo = moved.to_owned();
            }
            if patch["workspace"].is_object() {
                worktree = own(&patch["workspace"]);
            }
        }
    }
    if let Some(worktree) = worktree.filter(|path| !path.is_empty()) {
        logged.add(isolation, worktree, repo);
    }
    Some(())
}

/// Tells the git layer of every session under `app_data`, so that it treats the folder of a
/// container session as a container's also when an older version started it or its record is
/// lost. They count on return. The answer looks up where git keeps each one, which can wait for
/// a share that doesn't answer. The live stores come last: they know where a repository moved.
///
/// While a log can't be read, each session folder that no other log names counts too: it can be
/// a container's. That, and an isolation nobody here knows, holds for this process only. A
/// session can have got its folder after its first line, so every log is then read whole.
#[must_use = "the rest of the work is in the answer"]
pub(crate) fn count_container_sessions(app_data: &Path) -> impl FnOnce() + Send + 'static {
    let read = |lines| {
        let mut logged = logged_sessions(&app_data.join("sessions"));
        add_live_sessions(app_data, lines, &mut logged);
        logged
    };
    let mut logged = read(Lines::First);
    if logged.unread {
        logged = read(Lines::All);
    }
    let Logged {
        sessions,
        mut unknown,
        unread,
    } = logged;
    if unread {
        let named: std::collections::HashSet<String> = sessions
            .iter()
            .map(|session| canonical_wt_path(&session.worktree))
            .collect();
        let folders = session_folders().into_iter();
        let folders = folders.filter(|folder| !named.contains(&canonical_wt_path(folder)));
        unknown.extend(folders.map(|worktree| LoggedSession {
            worktree,
            repo: String::new(),
            container: true,
        }));
    }
    count_known(&sessions);
    count_unsaid(&unknown);
    move || mark_known(&sessions)
}

// ----------------------------------------------------------------- legacy migration

fn str_field(v: &serde_json::Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

/// Where the logs of the single-file store are built, beside `sessions/`.
const COMING: &str = "sessions-coming";

/// How long nothing in `sessions/` may change before a conversion that was cut off is ended: an
/// older GitDesktop beside this one can be in the middle of its own.
const STILL: std::time::Duration = std::time::Duration::from_millis(500);

/// Migration of the previous single-file store (`agent-sessions.json`, a tauri-plugin-store blob
/// of `{ "sessions": [...] }`) into per-session `.jsonl` files. The blob is renamed aside once all
/// of it is there, so as long as it isn't, a start goes on where the last one was cut off. False =
/// another GitDesktop is at it, so what is in `sessions/` may be only a part.
pub(crate) fn migrate_legacy(app_data: &Path) -> AppResult<bool> {
    migrate(app_data, &mut || std::thread::sleep(STILL))
}

fn migrate(app_data: &Path, wait: &mut dyn FnMut()) -> AppResult<bool> {
    let legacy = app_data.join("agent-sessions.json");
    if !legacy.exists() {
        return Ok(true);
    }
    let lock = crate::store_lock::lock_store(&legacy);
    if !legacy.exists() {
        return Ok(true);
    }
    if !lock.acquired() {
        return Ok(false);
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&legacy)?).unwrap_or(serde_json::Value::Null);
    let sessions = parsed["sessions"].as_array().into_iter().flatten();
    let logs: Vec<_> = sessions.filter_map(converted).collect();

    let (dir, coming) = (app_data.join("sessions"), app_data.join(COMING));
    if coming.exists() {
        std::fs::remove_dir_all(&coming)?;
    }
    if !logs.is_empty() {
        std::fs::create_dir_all(&coming)?;
        for (id, events) in &logs {
            write_log(&coming.join(format!("{id}.jsonl")), events)?;
        }
        // In one step, unless an older version made the folder first.
        if dir.exists() || std::fs::rename(&coming, &dir).is_err() {
            if !is_still(&dir, wait) {
                return Ok(false);
            }
            add_missing(&coming, &dir, &logs)?;
            std::fs::remove_dir_all(&coming)?;
        }
    }

    let aside = (1..).map(|n| match n {
        1 => "json.bak".to_string(),
        n => format!("json.bak{n}"),
    });
    let mut aside = aside.map(|ending| legacy.with_extension(ending));
    if let Some(aside) = aside.find(|aside| is_gone(aside)) {
        let _ = std::fs::rename(&legacy, aside);
    }
    Ok(true)
}

/// Moves the logs in `coming` to `dir` that aren't there, or of which only the beginning is. Any
/// other log there has gone on since, or is another session's.
fn add_missing(coming: &Path, dir: &Path, logs: &[(String, Vec<Event>)]) -> AppResult<()> {
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| AppError::Command("transcript write lock poisoned".into()))?;
    for (id, events) in logs {
        let name = format!("{id}.jsonl");
        let there = dir.join(&name);
        if is_gone(&there) || is_beginning(&std::fs::read(&there)?, events) {
            std::fs::rename(coming.join(&name), &there)?;
        }
    }
    Ok(())
}

/// Whether two looks at `dir` find the same.
fn is_still(dir: &Path, wait: &mut dyn FnMut()) -> bool {
    let look = || {
        let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
        let sizes = entries.map(|one| (one.file_name(), one.metadata().map(|m| m.len()).ok()));
        sizes.collect::<std::collections::BTreeMap<_, _>>()
    };
    let before = look();
    wait();
    look() == before
}

/// Whether `log` is what a conversion to `events` had written when it was cut off. Only the times
/// differ from one conversion to the next.
fn is_beginning(log: &[u8], events: &[Event]) -> bool {
    let timeless = |mut line: serde_json::Value| {
        if let Some(fields) = line.as_object_mut() {
            fields.remove("ts");
            fields.remove("createdAt");
        }
        line
    };
    let mut lines: Vec<&[u8]> = log.split(|&b| b == b'\n').collect();
    // What follows the last line's end: nothing, or a line that was never finished.
    lines.pop();
    lines.len() < events.len()
        && lines.into_iter().zip(events).all(|(line, event)| {
            let line = serde_json::from_slice(line).map(timeless).ok();
            line.is_some() && line == serde_json::to_value(event).map(timeless).ok()
        })
}

fn write_log(path: &Path, events: &[Event]) -> AppResult<()> {
    let mut text = String::new();
    for event in events {
        let line = serde_json::to_string(event)
            .map_err(|e| AppError::Command(format!("serialize transcript event: {e}")))?;
        text += &line;
        text.push('\n');
    }
    let mut file = std::fs::File::create(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    Ok(())
}

/// The id and the log of one session of the single-file store.
fn converted(s: &serde_json::Value) -> Option<(String, Vec<Event>)> {
    let id = str_field(s, "id");
    validate_id(&id).ok()?;
    let mut events = vec![Event::Session(Header {
        v: 1,
        id: id.clone(),
        created_at: now_ms(),
        repo_path: str_field(s, "repoPath"),
        worktree_path: str_field(s, "worktreePath"),
        branch: str_field(s, "branch"),
        base: str_field(s, "base"),
        claude_session_id: str_field(s, "claudeSessionId"),
        model: str_field(s, "model"),
        isolation: "worktree".into(),
        agent: "claude".into(),
        effort: String::new(),
        mcp_servers: Vec::new(),
    })];
    let turns = s["turns"].as_array().into_iter().flatten();
    for (seq, t) in (0..).zip(turns) {
        events.push(Event::Turn(TurnEvent {
            seq,
            ts: now_ms(),
            prompt: str_field(t, "prompt"),
            model: str_field(s, "model"),
        }));
        // Transient statuses (running/committing) become "error" — a session
        // that was mid-flight when last persisted was interrupted.
        let status = if str_field(t, "status") == "done" {
            "done"
        } else {
            "error"
        };
        events.push(Event::Result(ResultEvent {
            seq,
            ts: now_ms(),
            status: status.into(),
            narration: str_field(t, "narration"),
            commit_hash: t["commitHash"].as_str().map(String::from),
            cost_usd: t["costUsd"].as_f64(),
            error: t["error"].as_str().map(String::from),
        }));
    }
    if s["kept"].as_bool().unwrap_or(false) {
        events.push(Event::Status(StatusEvent {
            ts: now_ms(),
            status: "kept".into(),
        }));
    }
    Some((id, events))
}

/// Records a Keep in the older store's log, for a version that still reads it.
pub(crate) fn mark_kept(app: &AppHandle, id: &str) -> AppResult<()> {
    let kept = StatusEvent {
        ts: now_ms(),
        status: "kept".into(),
    };
    append_to_dir(&sessions_dir(app)?, id, &Event::Status(kept))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-transcript-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().to_path_buf();
        (dir, path)
    }

    fn header(id: &str, created: i64) -> Event {
        Event::Session(Header {
            v: 1,
            id: id.into(),
            created_at: created,
            repo_path: "C:/repo".into(),
            worktree_path: format!("C:/wt/{id}"),
            branch: format!("gd/session/{id}"),
            base: "base000".into(),
            claude_session_id: "uuid".into(),
            model: "opus".into(),
            isolation: "worktree".into(),
            agent: "claude".into(),
            effort: String::new(),
            mcp_servers: Vec::new(),
        })
    }

    #[test]
    fn a_conversion_that_was_cut_off_goes_on() {
        let session = |id: &str| {
            serde_json::json!({
                "id": id, "repoPath": "C:/repo", "worktreePath": format!("C:/wt/{id}"),
                "branch": format!("gd/session/{id}"), "base": "b0", "claudeSessionId": "c",
                "model": "opus", "kept": true,
                "turns": [{ "prompt": "do x", "status": "done", "narration": "did x" }],
            })
        };
        let ids = ["a", "b", "c", "d"];
        let store = serde_json::json!({ "sessions": ids.map(session) }).to_string();
        let (_data, app) = temp_dir("cut-off");
        let (json, dir) = (app.join("agent-sessions.json"), app.join("sessions"));
        let log = |id: &str| std::fs::read_to_string(dir.join(format!("{id}.jsonl"))).unwrap();
        let shape = |text: &str| -> Vec<serde_json::Value> {
            let lines = text.lines().map(|line| serde_json::from_str(line).unwrap());
            let timeless = |mut line: serde_json::Value| {
                line.as_object_mut()
                    .unwrap()
                    .retain(|key, _| key != "ts" && key != "createdAt");
                line
            };
            lines.map(timeless).collect()
        };
        let mut no_wait = || {};
        let mut never = || panic!("nothing to wait for");

        // The whole folder comes in one step, over what a killed build of it left.
        std::fs::create_dir_all(app.join(COMING)).unwrap();
        std::fs::write(app.join(COMING).join("a.jsonl"), "half").unwrap();
        std::fs::write(&json, &store).unwrap();
        migrate(&app, &mut never).unwrap();
        let whole = ids.map(log);
        assert_eq!(shape(&whole[0]).len(), 4);
        assert!(!json.exists() && !app.join(COMING).exists());

        // An older version was cut off in "b"; "d" has gone on since.
        let whole_lines: Vec<&str> = whole[1].split_inclusive('\n').collect();
        let half = whole_lines[2].split_at(9).0;
        std::fs::write(dir.join("b.jsonl"), whole_lines[..2].concat() + half).unwrap();
        std::fs::remove_file(dir.join("c.jsonl")).unwrap();
        let more = whole[3].clone() + whole_lines[3];
        std::fs::write(dir.join("d.jsonl"), &more).unwrap();
        std::fs::write(&json, &store).unwrap();

        // Not while something still writes there.
        let mut writes = || std::fs::write(dir.join("other.jsonl"), "x").unwrap();
        assert!(!migrate(&app, &mut writes).unwrap());
        assert!(json.exists() && !dir.join("c.jsonl").exists());

        assert!(migrate(&app, &mut no_wait).unwrap());
        assert_eq!(log("a"), whole[0]);
        for (at, id) in [(1, "b"), (2, "c")] {
            assert_eq!(shape(&log(id)), shape(&whole[at]), "{id}");
        }
        assert_eq!(log("d"), more);
        assert!(!json.exists() && !app.join(COMING).exists());
        for aside in ["agent-sessions.json.bak", "agent-sessions.json.bak2"] {
            assert_eq!(std::fs::read_to_string(app.join(aside)).unwrap(), store);
        }
    }

    #[test]
    fn nothing_is_converted_without_the_stores_lock() {
        let (_data, app) = temp_dir("locked");
        let json = app.join("agent-sessions.json");
        std::fs::write(&json, r#"{"sessions":[{"id":"a"}]}"#).unwrap();
        let held = crate::store_lock::lock_store(&json);
        assert!(!migrate_legacy(&app).unwrap());
        assert!(json.exists() && !app.join("sessions").exists() && !app.join(COMING).exists());
        drop(held);
        assert!(migrate_legacy(&app).unwrap());
        assert!(!json.exists() && app.join("sessions").join("a.jsonl").exists());
    }

    #[test]
    fn validate_id_rejects_traversal() {
        assert!(validate_id("../etc").is_err());
        assert!(validate_id("a/b").is_err());
        assert!(validate_id("").is_err());
        assert!(validate_id("abc123-_").is_ok());
    }

    /// A live session's log with `events`, as `live/log.rs` writes them.
    fn live_log(app: &Path, id: &str, events: &[serde_json::Value]) -> PathBuf {
        let dir = app.join("agent-sessions").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let text: String = events.iter().map(|event| format!("{event}\n")).collect();
        std::fs::write(dir.join("log.jsonl"), text).unwrap();
        dir.join("log.jsonl")
    }

    fn workspace(mode: &str, path: &str) -> serde_json::Value {
        serde_json::json!({ "mode": mode, "path": path, "branch": "", "base": "" })
    }

    fn created(workspace: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "v": 2, "seq": 1, "at": 1, "kind": "sessionCreated",
            "record": { "id": "x", "workspace": workspace },
        })
    }

    fn patched(patch: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "v": 2, "seq": 2, "at": 1, "kind": "sessionPatched", "patch": patch })
    }

    #[test]
    fn the_registry_holds_the_worktrees_of_both_stores() {
        use serde_json::json;
        let (_dir, app) = temp_dir("registry");
        let known = std::cell::RefCell::new(ReadLogs::new());
        let paths = |expected: &[&str]| {
            // The one read keeps what it saw before, the other sees everything anew.
            for read in [&mut *known.borrow_mut(), &mut ReadLogs::new()] {
                let found = worktree_paths_under(&app, "", read);
                let mut found: Vec<_> = found.into_iter().collect();
                found.sort_unstable();
                assert_eq!(found, expected);
            }
        };
        paths(&[]);
        append_to_dir(&app.join("sessions"), "old", &header("old", 1)).unwrap();
        append_to_dir(&app.join("sessions"), "both", &header("both", 1)).unwrap();
        paths(&["c:/wt/both", "c:/wt/old"]);

        let own = |name: &str| workspace("worktree", &format!("C:\\WT\\{name}"));
        let none = || workspace("none", "");
        live_log(&app, "both", &[created(own("both"))]);
        live_log(&app, "first-line", &[created(own("First"))]);
        let later = [
            created(none()),
            patched(json!({ "workspace": own("later") })),
            patched(json!({ "title": "t" })),
            patched(json!({ "workspace": null })),
        ];
        live_log(&app, "later", &later);
        let back = patched(json!({ "workspace": none() }));
        live_log(&app, "back", &[created(own("back")), back]);
        live_log(
            &app,
            "checkout",
            &[created(workspace("checkout", "C:/repo"))],
        );
        live_log(&app, "none", &[created(none())]);
        live_log(&app, "no-path", &[created(workspace("worktree", ""))]);
        // A message that quotes a log line stays a message, a key of that name included.
        let quoted = patched(json!({ "workspace": own("quoted") }));
        let turn = json!({
            "v": 2, "seq": 2, "at": 1, "kind": "turnStarted",
            "turn": { "prompt": { "text": quoted.to_string() } },
            "patch": quoted["patch"], "sessionPatched": quoted,
        });
        live_log(&app, "quoting", &[created(none()), turn]);
        let torn = live_log(&app, "torn", &[created(own("torn"))]);
        let mut file = std::fs::OpenOptions::new().append(true).open(torn).unwrap();
        file.write_all(b"\xff\xfe\n").unwrap();
        let cut = patched(json!({ "workspace": none() })).to_string();
        file.write_all(&cut.as_bytes()[..cut.len() - 1]).unwrap();
        std::fs::create_dir_all(app.join("agent-sessions/no-log")).unwrap();
        std::fs::write(app.join("agent-sessions/imported.json"), "{}").unwrap();
        paths(&[
            "c:/wt/both",
            "c:/wt/first",
            "c:/wt/later",
            "c:/wt/old",
            "c:/wt/torn",
        ]);

        std::fs::remove_dir_all(app.join("sessions")).unwrap();
        paths(&["c:/wt/both", "c:/wt/first", "c:/wt/later", "c:/wt/torn"]);
    }

    #[test]
    fn the_registry_reads_only_what_was_added_to_a_log() {
        use serde_json::json;
        let (_dir, app) = temp_dir("registry-again");
        let own = |name: &str| workspace("worktree", name);
        let moved = |name: &str| patched(json!({ "workspace": own(name) })).to_string();
        let log = live_log(&app, "s", &[created(own("first"))]);
        let mut known = ReadLogs::new();
        let mut path = |prefix: &str| {
            let found = worktree_paths_under(&app, prefix, &mut known);
            assert!(found.len() <= 1);
            found.into_iter().next().unwrap_or_default()
        };
        let append = |bytes: &[u8]| {
            let mut file = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
            file.write_all(bytes).unwrap();
        };
        assert_eq!(path(""), "first");

        // The same length with another name inside: an old line is not read again.
        let text = std::fs::read_to_string(&log).unwrap();
        std::fs::write(&log, text.replace("first", "other")).unwrap();
        assert_eq!(path(""), "first");
        append(format!("{}\n", patched(json!({ "title": "t" }))).as_bytes());
        assert_eq!(path(""), "first");

        // A line that is only half there is read whole once it is.
        let line = format!("{}\n", moved("second"));
        let (half, rest) = line.split_at(60);
        append(half.as_bytes());
        assert_eq!(path(""), "first");
        append(rest.as_bytes());
        assert_eq!(path(""), "second");
        // One that lacks nothing but its end counts at once.
        append(moved("third").as_bytes());
        assert_eq!(path(""), "third");
        append(b"\n");
        assert_eq!(path(""), "third");

        std::fs::write(&log, format!("{}\n", created(own("shorter")))).unwrap();
        assert_eq!(path(""), "shorter");

        assert_eq!(path("coldstart-"), "");
        std::fs::rename(
            app.join("agent-sessions"),
            app.join("coldstart-agent-sessions"),
        )
        .unwrap();
        assert_eq!(path("coldstart-"), "shorter");
        std::fs::remove_dir_all(app.join("coldstart-agent-sessions/s")).unwrap();
        assert_eq!(path("coldstart-"), "");
        assert!(known.is_empty(), "a removed session is forgotten");
    }

    #[cfg(windows)]
    #[test]
    fn a_log_that_is_held_shut_keeps_its_worktree() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_dir, app) = temp_dir("registry-held");
        let log = live_log(&app, "s", &[created(workspace("worktree", "first"))]);
        let mut known = ReadLogs::new();
        let mut count = || worktree_paths_under(&app, "", &mut known).len();
        assert_eq!(count(), 1);
        let mut held = std::fs::OpenOptions::new();
        let mut held = held.append(true).share_mode(0).open(&log).unwrap();
        held.write_all(b"more\n").unwrap();
        assert_eq!(count(), 1);
    }
}

#[cfg(test)]
mod container_record_tests {
    use super::*;
    use crate::git::container_worktree::{base_dir, is_container, unmark_if_gone};

    /// A log in `dir` for a session folder with this `id`; returns the folder's path.
    fn log(dir: &Path, id: &str, isolation: &str, before: &str, after: &str) -> String {
        let base = base_dir().unwrap();
        // It can have a second name, and a test's own base goes by the resolved one.
        let temp = std::env::temp_dir();
        let resolved = dunce::canonicalize(&temp).unwrap();
        let is_temp = base.starts_with(&temp) || base.starts_with(resolved);
        assert!(is_temp, "{}", base.display());
        let folder = base.join("worktrees/00000000005e5510").join(id);
        let folder = folder.to_string_lossy().into_owned();
        let header = serde_json::json!({
            "t": "session", "v": 1, "id": id, "createdAt": 1, "repoPath": "C:/repo",
            "worktreePath": folder, "branch": "b", "base": "c", "claudeSessionId": "u",
            "model": "m", "isolation": isolation,
        });
        std::fs::write(
            dir.join(format!("{id}.jsonl")),
            format!("{before}{header}\n{after}"),
        )
        .unwrap();
        folder
    }

    #[test]
    fn every_container_session_of_the_older_store_counts() {
        let data = tempfile::tempdir().unwrap();
        let logs = data.path().join("sessions");
        std::fs::create_dir(&logs).unwrap();
        let turn = "{\"t\":\"turn\",\"seq\":0,\"ts\":1,\"prompt\":\"p\",\"model\":\"m\"}\n";
        let kept = "{\"t\":\"status\",\"ts\":2,\"status\":\"kept\"}\n";
        let marked = [
            ("active", log(&logs, "ab01", "container", "", "")),
            ("kept", log(&logs, "ab02", "container", "", kept)),
            ("turn first", log(&logs, "ab03", "container", turn, "")),
        ];
        let host = log(&logs, "ab04", "worktree", "", "");
        for (what, folder) in &marked {
            assert!(!is_container(folder), "control: {what} before the count");
        }
        count_container_sessions(data.path())();
        for (what, folder) in &marked {
            assert!(is_container(folder), "{what}");
        }
        assert!(!is_container(&host), "a host session");
        for (what, folder) in &marked {
            unmark_if_gone(folder);
            assert!(!is_container(folder), "{what}, deleted");
        }
    }

    /// Writes a live session's log under `store`; returns its folder's path.
    fn live(store: &Path, id: &str, isolation: &str, patches: &[serde_json::Value]) -> String {
        let folder = base_dir().unwrap().join("worktrees/00000000005e5512");
        let folder = folder.join(id).to_string_lossy().into_owned();
        let own = serde_json::json!({
            "mode": "worktree", "path": folder, "branch": "b", "base": "c",
        });
        let starts_there = patches.is_empty();
        let nowhere = serde_json::json!({ "mode": "none", "path": "", "branch": "", "base": "" });
        let created = serde_json::json!({
            "seq": 1, "kind": "sessionCreated",
            "record": {
                "id": id, "repoPath": "C:/old", "isolation": isolation,
                "workspace": if starts_there { &own } else { &nowhere },
            },
        });
        let mut text = format!("{created}\n");
        for patch in patches {
            let mut patch = patch.clone();
            if patch["workspace"] == "own" {
                patch["workspace"] = own.clone();
            }
            let line = serde_json::json!({ "seq": 2, "kind": "sessionPatched", "patch": patch });
            text += &format!("{line}\n");
        }
        let dir = store.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("log.jsonl"), text).unwrap();
        folder
    }

    /// Only the live engine knows these, and their records are lost.
    #[test]
    fn a_live_container_session_counts_from_the_start() {
        use crate::git::container_worktree::{recorded_repository, unmark};
        let data = tempfile::tempdir().unwrap();
        let store = data.path().join("agent-sessions");
        let cold = data.path().join("coldstart-agent-sessions");
        let patches = [
            serde_json::json!({ "workspace": "own" }),
            serde_json::json!({ "repoPath": "C:/new" }),
        ];
        let marked = [
            live(&store, "ab11", "container", &[]),
            live(&store, "ab12", "container", &patches),
            live(&cold, "ab13", "container", &[]),
        ];
        let host = live(&store, "ab14", "host", &[]);
        std::fs::create_dir(store.join("ab15")).unwrap();
        // It came over from the older store, whose log keeps the place it had then.
        let old = data.path().join("sessions");
        std::fs::create_dir(&old).unwrap();
        let theirs = log(&old, "ab12", "container", "", "");
        let path = old.join("ab12.jsonl");
        let header = std::fs::read_to_string(&path).unwrap();
        let header = header.replace("00000000005e5510", "00000000005e5512");
        std::fs::write(path, header).unwrap();
        assert_eq!(theirs.replace("5e5510", "5e5512"), marked[1], "control");
        for folder in &marked {
            assert!(!is_container(folder), "control: {folder}");
        }
        let rest = count_container_sessions(data.path());
        for folder in &marked {
            assert!(is_container(folder), "{folder}");
        }
        assert!(!is_container(&host), "a host session");
        std::fs::create_dir_all(&marked[1]).unwrap();
        rest();
        let repo = recorded_repository(Path::new(&marked[1]));
        assert_eq!(repo.as_deref(), Some("C:/new"), "where it moved");
        std::fs::remove_dir_all(&marked[1]).unwrap();
        for folder in &marked {
            unmark(folder);
        }
    }

    /// Nobody can say what worked in the folder, so it counts, and nothing of that is written.
    #[test]
    fn a_session_whose_log_says_nothing_counts_as_a_containers() {
        use crate::git::container_worktree::{recorded_repository, unmark, use_test_base};
        let data = tempfile::tempdir().unwrap();
        use_test_base(Some(dunce::canonicalize(data.path()).unwrap()));
        let (store, old) = (
            data.path().join("agent-sessions"),
            data.path().join("sessions"),
        );
        std::fs::create_dir(&old).unwrap();
        let ids = [
            "ab21", "ab22", "ab23", "ab24", "ab24a", "ab25", "ab26", "ab27", "ab28",
        ];
        // It got its folder after its first line.
        let later = [serde_json::json!({ "workspace": "own" })];
        let mut folders = Vec::new();
        for id in ids {
            let folder = match id < "ab25" {
                true if id == "ab24a" => live(&store, id, "host", &later),
                true => live(&store, id, if id == "ab21" { "vm" } else { "host" }, &[]),
                false => log(
                    &old,
                    id,
                    if id == "ab25" { "vm" } else { "worktree" },
                    "",
                    "",
                ),
            };
            std::fs::create_dir_all(&folder).unwrap();
            folders.push(folder);
        }
        let at = |id: &str| store.join(id).join("log.jsonl");
        std::fs::write(at("ab22"), "no line of a log\n").unwrap();
        std::fs::remove_file(at("ab23")).unwrap();
        std::fs::create_dir(at("ab23")).unwrap();
        std::fs::write(old.join("ab26.jsonl"), "no line of a log\n").unwrap();
        for folder in &folders {
            assert!(!is_container(folder), "control: {folder}");
        }
        count_container_sessions(data.path())();
        let counted: Vec<&str> = ids
            .into_iter()
            .zip(&folders)
            .filter(|(_, folder)| is_container(folder))
            .map(|(id, _)| id)
            .collect();
        assert_eq!(counted, ["ab21", "ab22", "ab23", "ab25", "ab26"]);
        assert_eq!(recorded_repository(Path::new(&folders[1])), None);
        let records = base_dir().unwrap().join("container-worktrees");
        for (id, folder) in ids.into_iter().zip(&folders) {
            let place = Path::new(folder).parent().unwrap().file_name().unwrap();
            let record = format!("{}-{id}.json", place.to_string_lossy());
            assert!(!records.join(record).exists(), "{id}");
            unmark(folder);
        }
        use_test_base(None);
    }

    /// The page's first commands can run git on any folder.
    #[test]
    fn the_app_counts_them_before_any_command_runs() {
        use crate::source_scan::{first_failing, flips, Scan};
        let check = |scan: &Scan| {
            let count = scan.reach("count_container_sessions");
            let manager = scan.reach("of_app");
            let counted = count.len() == 1 && manager.len() == 1;
            first_failing(&[
                (counted, "one count, one manager"),
                (
                    counted && scan.ordered(&[&count, &manager]),
                    "the count first",
                ),
                (!scan.paths("rest").is_empty(), "the rest runs too"),
            ])
        };
        let scan = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        assert_eq!(check(&scan), Ok(()));
        let text = crate::source_scan::open_text(&scan);
        let without = text.replace("sessions::count_container_sessions(&data)", "|| ()");
        flips(
            &check,
            &scan,
            &without,
            "no count",
            "one count, one manager",
        );
    }

    #[test]
    fn a_loaded_session_finds_its_git_folder_through_its_repository() {
        let logs = tempfile::tempdir().unwrap();
        let folder = log(logs.path(), "ab06", "container", "", "");
        std::fs::create_dir_all(&folder).unwrap();
        let slashes = |path: &Path| path.to_string_lossy().replace('\\', "/");
        let git = logs.path().join("repo/.git");
        let entry = git.join("worktrees/w");
        std::fs::create_dir_all(&entry).unwrap();
        std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let named = format!("{}/.git\n", slashes(Path::new(&folder)));
        std::fs::write(entry.join("gitdir"), named).unwrap();
        let entry = dunce::canonicalize(&entry).unwrap();
        let pointer = format!("gitdir: {}\n", slashes(&entry));
        std::fs::write(Path::new(&folder).join(".git"), pointer).unwrap();
        mark_known(&logged_sessions(logs.path()).sessions);
        let start = || crate::agent_sandbox::prepare_workspace(&folder).is_ok();
        assert!(!start(), "control: a repository that isn't there");

        let path = logs.path().join("ab06.jsonl");
        let header = std::fs::read_to_string(&path).unwrap();
        let repo = slashes(&logs.path().join("repo"));
        std::fs::write(&path, header.replace("C:/repo", &repo)).unwrap();
        mark_known(&logged_sessions(logs.path()).sessions);
        assert!(start());
        std::fs::remove_dir_all(&folder).unwrap();
        unmark_if_gone(&folder);
        assert!(!is_container(&folder));
    }

    #[test]
    fn a_deleted_session_keeps_the_record_of_a_folder_that_is_still_there() {
        let logs = tempfile::tempdir().unwrap();
        let folder = log(logs.path(), "ab05", "container", "", "");
        std::fs::create_dir_all(&folder).unwrap();
        mark_known(&logged_sessions(logs.path()).sessions);
        unmark_if_gone(&folder);
        assert!(is_container(&folder));
        std::fs::remove_dir(&folder).unwrap();
        crate::git::container_worktree::unmark(&folder);
    }

    #[test]
    fn a_deleted_session_keeps_the_record_of_a_folder_out_of_reach() {
        use crate::git::container_worktree::{cut_off, restore_reach};
        let logs = tempfile::tempdir().unwrap();
        let folder = log(logs.path(), "ab07", "container", "", "");
        // A place of its own, since everything in it goes out of reach.
        let own = folder.replace("00000000005e5510", "00000000005e5511");
        let path = logs.path().join("ab07.jsonl");
        let header = std::fs::read_to_string(&path).unwrap();
        std::fs::write(
            &path,
            header.replace("00000000005e5510", "00000000005e5511"),
        )
        .unwrap();
        mark_known(&logged_sessions(logs.path()).sessions);
        assert!(is_container(&own));
        let parent = Path::new(&own).parent().unwrap();
        cut_off(parent);
        unmark_if_gone(&own);
        restore_reach(parent);
        assert!(is_container(&own));

        unmark_if_gone(&own);
        assert!(!is_container(&own), "control: gone");
    }
}
