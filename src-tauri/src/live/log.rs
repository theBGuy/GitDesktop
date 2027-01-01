//! A session's append-only log, `<session>/log.jsonl`, and the fold that rebuilds the
//! session from it.
//!
//! One object per line: `{ "v": 2, "seq": n, "at": ms, ...event }`, line 1 a
//! `sessionCreated`. A line is never rewritten, and one that can't be read is skipped.
//! `src/features/agent/reducer.ts` is the fold's twin for live events: the two must agree
//! (`fixtures/`).

use std::borrow::Cow;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::contract::{
    Checkpoint, DeltaField, Item, Meter, NoCheckpoint, Paused, Queued, Request, SessionEvent,
    SessionRecord, SubagentStatus, ToolOutput, ToolStatus, Turn,
};
use super::lock::DriverLock;
use crate::error::{AppError, AppResult};

const LOG_FILE: &str = "log.jsonl";

/// Written on every line and read by nobody: a newer build's line is read like any other, and
/// what this build doesn't know in it is left out (`contract.rs`). So a change that an older
/// build would misread takes a new event kind, not a new number here.
const LOG_VERSION: u32 = 2;

/// How much of one tool item's output the log keeps: its start and its end.
const LOGGED_OUTPUT_HEAD: usize = 16 * 1024;
const LOGGED_OUTPUT_TAIL: usize = 48 * 1024;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Serialize)]
struct Line<'a> {
    v: u32,
    seq: u64,
    at: i64,
    #[serde(flatten)]
    event: &'a SessionEvent,
}

/// The part of a line every build can read, whatever its event is.
#[derive(Deserialize)]
struct Envelope {
    seq: u64,
}

/// Cuts the middle out of `output`, keeping at most its first `head` and last `tail` bytes.
/// Both cuts fall on a character boundary.
pub fn cap_output(output: &mut ToolOutput, head: usize, tail: usize) {
    let text = &mut output.text;
    if text.len() <= head + tail {
        return;
    }
    let mut from = head;
    while !text.is_char_boundary(from) {
        from -= 1;
    }
    let mut to = text.len() - tail;
    while !text.is_char_boundary(to) {
        to += 1;
    }
    text.replace_range(from..to, "");
    output.dropped_bytes += (to - from) as u64;
}

fn cap_item(item: &mut Item) {
    if let Item::Tool {
        output: Some(output),
        ..
    } = item
    {
        cap_output(output, LOGGED_OUTPUT_HEAD, LOGGED_OUTPUT_TAIL);
    }
}

fn capped_for_log(event: &SessionEvent) -> Cow<'_, SessionEvent> {
    if !matches!(
        event,
        SessionEvent::ItemUpserted { .. } | SessionEvent::TurnStarted { .. }
    ) {
        return Cow::Borrowed(event);
    }
    let mut event = event.clone();
    match &mut event {
        SessionEvent::ItemUpserted { item, .. } => cap_item(item),
        SessionEvent::TurnStarted { turn } => turn.items.iter_mut().for_each(cap_item),
        _ => {}
    }
    Cow::Owned(event)
}

/// The writing end of one session's log. It holds the session's driver lock for as long as it
/// is there: whoever only reads a session has nothing to append with.
pub struct SessionLog {
    file: File,
    end: LogEnd,
    /// `None` = it made the file itself.
    _lock: Option<DriverLock>,
    #[cfg(test)]
    path: PathBuf,
}

/// Where a log goes on. True only for as long as nobody else writes to it.
#[derive(Debug, Clone, Copy)]
pub struct LogEnd {
    seq: u64,
    /// The file ends in the middle of a line, so the next append starts a new one.
    torn: bool,
}

impl LogEnd {
    fn of(bytes: &[u8]) -> Self {
        Self {
            seq: lines(bytes).map(|(seq, _)| seq).max().unwrap_or(0),
            torn: bytes.last().is_some_and(|&last| last != b'\n'),
        }
    }
}

/// Whether there is a session `id` in `sessions`, the folder of them all. In doubt there is.
pub(crate) async fn has_session(sessions: &Path, id: &str) -> bool {
    if crate::sessions::validate_id(id).is_err() {
        return false;
    }
    let log = sessions.join(id).join(LOG_FILE);
    let is_there = crate::fsops::off_thread(move || log.try_exists()).await;
    is_there.unwrap_or(true)
}

fn to_append(dir: &Path) -> AppResult<File> {
    let file = OpenOptions::new().append(true).open(dir.join(LOG_FILE));
    Ok(file?)
}

/// Every log that was synced and its `seq` then: nothing else shows a test that it was.
#[cfg(test)]
pub static SYNCED: std::sync::Mutex<Vec<(PathBuf, u64)>> = std::sync::Mutex::new(Vec::new());

impl SessionLog {
    /// Starts a session's log with its record. Fails when `dir` already holds one. The caller
    /// has the lock until all of it is written: another window sees the session from here on.
    pub fn create(dir: &Path, record: &SessionRecord) -> AppResult<Self> {
        std::fs::create_dir_all(dir)?;
        let file = OpenOptions::new()
            .append(true)
            .create_new(true)
            .open(dir.join(LOG_FILE))?;
        let mut log = Self {
            file,
            end: LogEnd::of(b""),
            _lock: None,
            #[cfg(test)]
            path: dir.join(LOG_FILE),
        };
        log.append(&SessionEvent::SessionCreated {
            record: record.clone(),
        })?;
        Ok(log)
    }

    /// How many bytes the log in `dir` holds; `None` = there is none to read.
    pub fn length(dir: &Path) -> Option<u64> {
        let file = std::fs::metadata(dir.join(LOG_FILE)).ok()?;
        file.is_file().then_some(file.len())
    }

    /// After this the folder holds no session. A virus scanner can hold the file for a moment,
    /// so this may wait: not for a thread of the runtime.
    pub fn delete(dir: &Path) -> AppResult<()> {
        let path = dir.join(LOG_FILE);
        let mut tries = 0;
        loop {
            match std::fs::remove_file(&path) {
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
                Err(_) if tries < 5 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                result => return Ok(result?),
            }
        }
    }

    /// Opens an existing log to append to it. `lock` is the session's own.
    pub(crate) fn open(dir: &Path, lock: DriverLock) -> AppResult<Self> {
        let bytes = std::fs::read(dir.join(LOG_FILE))?;
        Self::after(dir, LogEnd::of(&bytes), lock)
    }

    /// The same for one that was read already, while `lock` was held.
    pub(crate) fn after(dir: &Path, end: LogEnd, lock: DriverLock) -> AppResult<Self> {
        Ok(Self {
            file: to_append(dir)?,
            end,
            _lock: Some(lock),
            #[cfg(test)]
            path: dir.join(LOG_FILE),
        })
    }

    /// As another process would write to it, with the lock or without.
    #[cfg(test)]
    pub fn of_another(dir: &Path) -> AppResult<Self> {
        let bytes = std::fs::read(dir.join(LOG_FILE))?;
        Ok(Self {
            file: to_append(dir)?,
            end: LogEnd::of(&bytes),
            _lock: None,
            path: dir.join(LOG_FILE),
        })
    }

    /// Goes on after a write that failed, from what the log holds since then.
    pub(crate) fn go_on(&mut self, dir: &Path, end: LogEnd) -> AppResult<()> {
        (self.file, self.end) = (to_append(dir)?, end);
        Ok(())
    }

    /// Writes one event and returns its `seq`.
    pub fn append(&mut self, event: &SessionEvent) -> AppResult<u64> {
        if !event.is_logged() {
            return Err(AppError::InvalidArgument(
                "this kind of session event is never logged".into(),
            ));
        }
        let seq = self.end.seq + 1;
        let json = serde_json::to_string(&Line {
            v: LOG_VERSION,
            seq,
            at: now_ms(),
            event: &capped_for_log(event),
        })
        .map_err(|e| AppError::Command(format!("serialize session event: {e}")))?;
        let start = if self.end.torn { "\n" } else { "" };
        // Both are set before the write: a failed one may have left any part of the line
        // behind, its `seq` included.
        self.end = LogEnd { seq, torn: true };
        self.file.write_all(format!("{start}{json}\n").as_bytes())?;
        self.end.torn = false;
        Ok(seq)
    }

    /// Returns once everything appended so far is on the disk itself, where a power cut can't
    /// take it.
    pub fn sync(&self) -> AppResult<()> {
        self.file.sync_data()?;
        #[cfg(test)]
        SYNCED
            .lock()
            .unwrap()
            .push((self.path.clone(), self.end.seq));
        Ok(())
    }
}

/// Every line with a readable envelope, as its `seq` and its bytes. Splits bytes, not text:
/// a line torn inside a character must not make the rest of the file unreadable.
fn lines(bytes: &[u8]) -> impl Iterator<Item = (u64, &[u8])> {
    bytes.split(|&byte| byte == b'\n').filter_map(|line| {
        let envelope: Envelope = serde_json::from_slice(line).ok()?;
        Some((envelope.seq, line))
    })
}

/// A session as its log tells it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSession {
    pub record: SessionRecord,
    pub turns: Vec<Turn>,
    /// The open ones.
    pub requests: Vec<Request>,
    pub queue: Vec<Queued>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<Paused>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meter: Option<Meter>,
    /// The last logged event's.
    pub seq: u64,
    /// The `seq` of the last `turnEnded` or `requestOpened`. The session is unread while this
    /// is over the record's `seen_seq`.
    #[serde(skip)]
    pub news_seq: u64,
    /// Background work ended after its turn did, and no checkpoint has been taken since.
    #[serde(skip)]
    pub unsaved: bool,
}

/// Rebuilds a session from its log, as logged. `None` = no log, or one without its
/// `sessionCreated`.
///
/// What looks unfinished may be running in another process: a queue without a `paused` may be
/// draining there, and a turn without a `turnEnded` loads with no outcome. Only the holder of
/// the driver lock may settle it (`settle_for_owner`).
pub fn load(dir: &Path) -> AppResult<Option<LoadedSession>> {
    Ok(read(dir)?
        .and_then(|bytes| fold(&bytes))
        .map(|(session, _)| session))
}

/// A log read once for all that its reader or its next owner needs of it.
pub struct Reread {
    pub session: LoadedSession,
    pub end: LogEnd,
    /// What it holds after the `seq` its reader had.
    pub missed: Vec<(u64, SessionEvent)>,
}

/// Reads the log again for somebody who has folded it up to `seen`. `None` as for `load`.
pub fn reread(dir: &Path, seen: u64) -> AppResult<Option<Reread>> {
    let Some(bytes) = read(dir)? else {
        return Ok(None);
    };
    let Some((session, mut missed)) = fold(&bytes) else {
        return Ok(None);
    };
    missed.retain(|(seq, event)| *seq > seen && *event != SessionEvent::Unknown);
    Ok(Some(Reread {
        session,
        end: LogEnd::of(&bytes),
        missed,
    }))
}

fn read(dir: &Path) -> AppResult<Option<Vec<u8>>> {
    match std::fs::read(dir.join(LOG_FILE)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The session `bytes` tell of, and the events it was folded from.
fn fold(bytes: &[u8]) -> Option<(LoadedSession, Vec<(u64, SessionEvent)>)> {
    let mut seq = 0;
    let mut events = Vec::new();
    for (line_seq, line) in lines(bytes) {
        seq = seq.max(line_seq);
        if let Ok(event) = serde_json::from_slice::<SessionEvent>(line) {
            events.push((line_seq, event));
        }
    }
    let record = events.iter().find_map(|(_, event)| match event {
        SessionEvent::SessionCreated { record } => Some(record.clone()),
        _ => None,
    })?;
    let mut session = LoadedSession::new(record);
    for (line_seq, event) in &events {
        session.apply(Some(*line_seq), event);
    }
    // A line this build can't read counts too.
    session.seq = seq;
    Some((session, events))
}

impl LoadedSession {
    pub fn new(record: SessionRecord) -> Self {
        Self {
            record,
            turns: Vec::new(),
            requests: Vec::new(),
            queue: Vec::new(),
            paused: None,
            meter: None,
            seq: 0,
            news_seq: 0,
            unsaved: false,
        }
    }

    /// Settles what the last owner left unfinished, and returns the events that say so. The
    /// caller logs them in order and takes the last one's `seq` as `self.seq`.
    ///
    /// Only for the holder of the driver lock: without it the queue may be draining, and the
    /// tools running, in another process. A turn without an outcome and an open request are
    /// left to the caller, who knows what becomes of them.
    pub fn settle_for_owner(&mut self) -> Vec<SessionEvent> {
        let mut events = Vec::new();
        for turn in &self.turns {
            for item in &turn.items {
                if let Some(item) = stopped(item) {
                    events.push(SessionEvent::ItemUpserted {
                        turn_id: turn.id.clone(),
                        item,
                    });
                }
            }
        }
        if !self.queue.is_empty() && self.paused.is_none() {
            events.push(SessionEvent::QueueChanged {
                queue: self.queue.clone(),
                paused: Some(Paused::Restart),
            });
        }
        for event in &events {
            self.apply(None, event);
        }
        events
    }

    /// Folds one event in: the last upsert of an id wins, and an event about a turn or an
    /// item that isn't here changes nothing. `seq` is `None` for an event that wasn't logged.
    /// The phase and the connection are the caller's.
    pub fn apply(&mut self, seq: Option<u64>, event: &SessionEvent) {
        if let Some(seq) = seq {
            self.seq = self.seq.max(seq);
            if matches!(
                event,
                SessionEvent::TurnEnded { .. } | SessionEvent::RequestOpened { .. }
            ) {
                self.news_seq = self.news_seq.max(seq);
            }
        }
        match event {
            SessionEvent::SessionCreated { record } => self.record = record.clone(),
            SessionEvent::SessionPatched { patch } => patch.apply_to(&mut self.record),
            SessionEvent::TurnStarted { turn } => {
                upsert(&mut self.turns, turn, |a, b| a.id == b.id);
            }
            SessionEvent::TurnPatched {
                turn_id,
                native_id,
                before,
                outlived_others,
            } => {
                if let Some(turn) = self.turn(turn_id) {
                    if native_id.is_some() {
                        turn.native_id = native_id.clone();
                    }
                    if before.is_some() {
                        turn.before = before.clone();
                    }
                    turn.outlived_others = outlived_others.unwrap_or(turn.outlived_others);
                }
            }
            SessionEvent::ItemUpserted { turn_id, item } => {
                if let (Some(turn), Some(_)) = (self.turn(turn_id), item.id()) {
                    upsert(&mut turn.items, item, |a, b| a.id() == b.id());
                    let works = matches!(item, Item::Tool { .. } | Item::Subagent { .. });
                    if works && turn.outcome.is_some() && stopped(item).is_none() {
                        self.unsaved = true;
                    }
                }
            }
            SessionEvent::ItemDelta {
                turn_id,
                item_id,
                field,
                text,
            } => {
                let item = self.turn(turn_id).and_then(|turn| {
                    turn.items
                        .iter_mut()
                        .find(|item| item.id() == Some(item_id.as_str()))
                });
                if let Some(item) = item {
                    append_delta(item, *field, text);
                }
            }
            SessionEvent::TurnEnded {
                turn_id,
                outcome,
                error,
                usage,
                cost_usd,
                ended_at,
                withheld,
                taken_back,
            } => {
                if let Some(turn) = self.turn(turn_id) {
                    turn.outcome = Some(*outcome);
                    turn.error = error.clone();
                    turn.usage = usage.clone();
                    turn.cost_usd = *cost_usd;
                    turn.ended_at = *ended_at;
                    turn.withheld = *withheld;
                    turn.taken_back = *taken_back;
                }
            }
            SessionEvent::Checkpointed {
                turn_id,
                checkpoint,
            } => {
                if let Some(turn) = self.turn(turn_id) {
                    if *checkpoint != Checkpoint::Unknown {
                        turn.checkpoint = Some(checkpoint.clone());
                    }
                }
                // A refusal saved nothing, and one with a `detail` never looked.
                if matches!(
                    checkpoint,
                    Checkpoint::Commit { .. }
                        | Checkpoint::Snapshot { .. }
                        | Checkpoint::None {
                            reason: NoCheckpoint::NoChanges,
                            detail: None,
                        }
                ) {
                    self.unsaved = false;
                }
            }
            SessionEvent::RequestOpened { request } => {
                if request.id().is_some() {
                    upsert(&mut self.requests, request, |a, b| a.id() == b.id());
                }
            }
            SessionEvent::RequestClosed { request_id, .. } => {
                self.requests
                    .retain(|request| request.id() != Some(request_id.as_str()));
            }
            SessionEvent::QueueChanged { queue, paused } => {
                self.queue = queue.clone();
                self.paused = *paused;
            }
            SessionEvent::MeterChanged(next) => {
                let meter = self.meter.get_or_insert_default();
                if next.context.is_some() {
                    meter.context = next.context.clone();
                }
                if next.limits.is_some() {
                    meter.limits = next.limits.clone();
                }
                if next.cost_usd.is_some() {
                    meter.cost_usd = next.cost_usd;
                }
            }
            SessionEvent::Rewound { to_turn_id, .. } => {
                let kept = match to_turn_id {
                    None => Some(0),
                    Some(id) => self
                        .turns
                        .iter()
                        .position(|turn| turn.id == *id)
                        .map(|index| index + 1),
                };
                if let Some(kept) = kept {
                    for turn in &mut self.turns[kept..] {
                        turn.hidden = true;
                    }
                }
            }
            SessionEvent::PhaseChanged { .. }
            | SessionEvent::ConnectionChanged { .. }
            | SessionEvent::NextTurnChanged { .. }
            | SessionEvent::Unknown => {}
        }
    }

    fn turn(&mut self, id: &str) -> Option<&mut Turn> {
        self.turns.iter_mut().find(|turn| turn.id == id)
    }
}

/// `item` as stopped; `None` when it isn't running.
fn stopped(item: &Item) -> Option<Item> {
    let mut item = item.clone();
    match &mut item {
        Item::Tool { status, .. } if *status == ToolStatus::Running => {
            *status = ToolStatus::Stopped;
        }
        Item::Subagent { status, .. } if *status == SubagentStatus::Running => {
            *status = SubagentStatus::Stopped;
        }
        _ => return None,
    }
    Some(item)
}

fn upsert<T: Clone>(list: &mut Vec<T>, next: &T, same: impl Fn(&T, &T) -> bool) {
    match list.iter_mut().find(|entry| same(entry, next)) {
        Some(entry) => *entry = next.clone(),
        None => list.push(next.clone()),
    }
}

/// A delta for a field the item doesn't have changes nothing.
fn append_delta(item: &mut Item, field: DeltaField, delta: &str) {
    match (item, field) {
        (Item::Text { text, .. } | Item::Reasoning { text, .. }, DeltaField::Text) => {
            text.push_str(delta);
        }
        (Item::Tool { output, .. }, DeltaField::Output) => {
            output
                .get_or_insert_with(|| ToolOutput {
                    text: String::new(),
                    dropped_bytes: 0,
                })
                .text
                .push_str(delta);
        }
        _ => {}
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::{json, Value};

    use super::super::contract::{Outcome, Withheld};
    use super::*;

    fn fixture_events() -> Vec<SessionEvent> {
        serde_json::from_str(include_str!("fixtures/session-events.json")).unwrap()
    }

    fn event(value: Value) -> SessionEvent {
        serde_json::from_value(value).unwrap()
    }

    fn record() -> SessionRecord {
        match fixture_events().swap_remove(0) {
            SessionEvent::SessionCreated { record } => record,
            other => panic!("the fixture starts with {other:?}"),
        }
    }

    fn turn_started(id: &str) -> SessionEvent {
        event(json!({ "kind": "turnStarted", "turn": {
            "id": id, "index": 0, "trigger": "user",
            "prompt": { "text": "p", "attachments": [], "comments": [], "context": [] },
            "agent": "claude", "model": "", "effort": "", "access": "edit",
            "permission": "askAll", "items": [],
        } }))
    }

    fn turn_ended(id: &str, outcome: &str) -> SessionEvent {
        event(json!({ "kind": "turnEnded", "turnId": id, "outcome": outcome, "endedAt": 5 }))
    }

    fn text_item(turn: &str, id: &str, text: &str) -> SessionEvent {
        event(json!({ "kind": "itemUpserted", "turnId": turn, "item": {
            "type": "text", "id": id, "text": text, "final": true,
        } }))
    }

    /// A folder holding a log with `events` after its record.
    fn logged(events: &[SessionEvent]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mut log = SessionLog::create(dir.path(), &record()).unwrap();
        for event in events {
            log.append(event).unwrap();
        }
        dir
    }

    fn log_path(dir: &tempfile::TempDir) -> PathBuf {
        dir.path().join(LOG_FILE)
    }

    fn append_raw(dir: &tempfile::TempDir, bytes: &[u8]) {
        let mut file = OpenOptions::new().append(true).open(log_path(dir)).unwrap();
        file.write_all(bytes).unwrap();
    }

    fn loaded(dir: &tempfile::TempDir) -> LoadedSession {
        load(dir.path()).unwrap().expect("the session loads")
    }

    fn turn_ids(session: &LoadedSession) -> Vec<&str> {
        session.turns.iter().map(|turn| turn.id.as_str()).collect()
    }

    fn seqs(dir: &tempfile::TempDir) -> Vec<u64> {
        lines(&std::fs::read(log_path(dir)).unwrap())
            .map(|(seq, _)| seq)
            .collect()
    }

    #[test]
    fn work_that_ends_after_its_turn_is_unsaved_until_a_checkpoint() {
        let tool = |status: &str| {
            event(json!({ "kind": "itemUpserted", "turnId": "a", "item": {
                "type": "tool", "id": "t", "tool": "run", "title": "t", "status": status,
                "stoppable": true,
            } }))
        };
        let taken = |checkpoint: Value| {
            event(json!({ "kind": "checkpointed", "turnId": "a", "checkpoint": checkpoint }))
        };
        let nothing = json!({ "type": "none", "reason": "noChanges" });
        let begun = [turn_started("a"), tool("done"), turn_ended("a", "done")];
        let unsaved = |more: &[SessionEvent]| loaded(&logged(&[&begun[..], more].concat())).unsaved;
        assert!(!unsaved(&[]), "it ended in its turn");
        assert!(!unsaved(&[tool("running")]));
        assert!(unsaved(&[taken(nothing.clone()), tool("done")]));
        assert!(!unsaved(&[tool("done"), taken(nothing)]));
        assert!(!unsaved(&[
            tool("done"),
            taken(json!({ "type": "commit", "hash": "c" }))
        ]));
        for reason in ["refused", "noChanges"] {
            let didnt = json!({ "type": "none", "reason": reason, "detail": "x" });
            assert!(unsaved(&[tool("done"), taken(didnt)]), "{reason}");
        }
    }

    #[test]
    fn reading_again_gives_what_came_since() {
        let dir = logged(&[turn_started("a"), turn_ended("a", "done")]);
        append_raw(&dir, b"{\"v\":2,\"seq\":4,\"kind\":\"ofANewerBuild\"}\n");
        SessionLog::of_another(dir.path())
            .unwrap()
            .append(&turn_started("b"))
            .unwrap();
        let read = reread(dir.path(), 2).unwrap().unwrap();
        assert_eq!(read.session, loaded(&dir));
        let missed = [(3, turn_ended("a", "done")), (5, turn_started("b"))];
        assert_eq!(read.missed, missed);
        assert_eq!((read.end.seq, read.end.torn), (5, false));
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        assert_eq!(log.append(&turn_ended("b", "done")).unwrap(), 6);
        assert!(reread(&dir.path().join("none"), 0).unwrap().is_none());
    }

    /// The same two files are read by `src/test/agent-contract-reducer.test.ts`.
    #[test]
    fn both_folds_agree_on_the_fixture() {
        let expected: Value =
            serde_json::from_str(include_str!("fixtures/session-expected.json")).unwrap();
        let events = fixture_events();
        assert!(!events.contains(&SessionEvent::Unknown));

        // As the actor folds it, page-only events included.
        let mut live = LoadedSession::new(record());
        for event in &events {
            let seq = event.is_logged().then_some(live.seq + 1);
            live.apply(seq, event);
        }
        assert_eq!(serde_json::to_value(&live).unwrap(), expected);

        // As a restart reads it back.
        let dir = tempfile::tempdir().unwrap();
        let mut log = SessionLog::create(dir.path(), &record()).unwrap();
        for event in events.iter().skip(1).filter(|event| event.is_logged()) {
            log.append(event).unwrap();
        }
        assert_eq!(serde_json::to_value(loaded(&dir)).unwrap(), expected);
        assert_eq!(loaded(&dir), live, "`news_seq` included");
    }

    #[test]
    fn the_fixture_covers_every_event_kind() {
        let raw: Vec<Value> =
            serde_json::from_str(include_str!("fixtures/session-events.json")).unwrap();
        let mut kinds: Vec<_> = raw.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        kinds.sort_unstable();
        kinds.dedup();
        let file = syn::parse_file(include_str!("contract.rs")).unwrap();
        let variants = file.items.iter().find_map(|item| match item {
            syn::Item::Enum(e) if e.ident == "SessionEvent" => Some(e.variants.len()),
            _ => None,
        });
        assert_eq!(Some(kinds.len() + 1), variants, "every kind but Unknown");
    }

    #[test]
    fn a_line_is_the_envelope_and_the_event() {
        let dir = logged(&[turn_ended("t1", "done")]);
        let text = std::fs::read_to_string(log_path(&dir)).unwrap();
        let mut line: Value = serde_json::from_str(text.lines().nth(1).unwrap()).unwrap();
        let at = line.as_object_mut().unwrap().remove("at").unwrap();
        assert!(at.as_i64().unwrap() > 0);
        assert_eq!(
            line,
            json!({
                "v": 2, "seq": 2, "kind": "turnEnded", "turnId": "t1", "outcome": "done",
                "endedAt": 5,
            })
        );
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn a_turns_outcome_survives_the_log() {
        let dir = logged(&[turn_started("t1"), turn_ended("t1", "stopped")]);
        let session = loaded(&dir);
        assert_eq!(session.turns[0].outcome, Some(Outcome::Stopped));
        assert_eq!(session.turns[0].ended_at, Some(5));
        assert_eq!(session.seq, 3);
    }

    /// A reason of a newer build's doesn't read as none.
    #[test]
    fn why_a_message_was_held_back_survives_the_log() {
        for (written, read) in [
            (None, None),
            (Some("hook"), Some(Withheld::Hook)),
            (Some("flagged"), Some(Withheld::Flagged)),
            (Some("of a newer build"), Some(Withheld::Unknown)),
        ] {
            let mut ended = json!({ "v": 2, "seq": 3, "at": 1, "kind": "turnEnded", "turnId": "t1",
                "outcome": "failed" });
            if let Some(written) = written {
                ended["withheld"] = json!(written);
            }
            let dir = logged(&[turn_started("t1")]);
            append_raw(&dir, format!("{ended}\n").as_bytes());
            assert_eq!(loaded(&dir).turns[0].withheld, read, "{written:?}");
        }
    }

    #[test]
    fn an_old_log_has_no_message_that_was_taken_back() {
        let old = turn_ended("t1", "failed");
        let mut new = serde_json::to_value(&old).unwrap();
        assert_eq!(new.get("takenBack"), None, "written as before");
        new["withheld"] = json!("flagged");
        new["takenBack"] = json!(true);
        for (ended, is_back) in [(old, false), (event(new), true)] {
            let session = loaded(&logged(&[turn_started("t1"), ended]));
            assert_eq!(session.turns[0].taken_back, is_back);
            let turn = serde_json::to_value(&session.turns[0]).unwrap();
            assert_eq!(turn.get("takenBack").is_some(), is_back);
        }
    }

    #[test]
    fn a_torn_last_line_loses_only_itself() {
        let dir = logged(&[turn_started("t1")]);
        let whole = serde_json::to_string(&json!({
            "v": 2, "seq": 3, "at": 1, "kind": "itemUpserted", "turnId": "t1",
            "item": { "type": "text", "id": "i", "text": "caf\u{e9}", "final": true },
        }))
        .unwrap();
        // Torn inside the two bytes of the last letter.
        let torn = whole.find('\u{e9}').unwrap() + 1;
        append_raw(&dir, &whole.as_bytes()[..torn]);
        assert_eq!(turn_ids(&loaded(&dir)), ["t1"]);

        let mut log = SessionLog::of_another(dir.path()).unwrap();
        let seq = log.append(&turn_started("t2")).unwrap();
        let session = loaded(&dir);
        assert_eq!(turn_ids(&session), ["t1", "t2"], "the next append survives");
        assert!(session.turns[0].items.is_empty());
        assert_eq!(session.seq, seq);
    }

    #[test]
    fn a_last_line_missing_only_its_newline_is_kept() {
        let dir = logged(&[turn_started("t1")]);
        let mut bytes = std::fs::read(log_path(&dir)).unwrap();
        assert_eq!(bytes.pop(), Some(b'\n'));
        std::fs::write(log_path(&dir), bytes).unwrap();
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        log.append(&turn_started("t2")).unwrap();
        assert_eq!(turn_ids(&loaded(&dir)), ["t1", "t2"]);
        assert_eq!(seqs(&dir), [1, 2, 3]);
    }

    #[test]
    fn an_unreadable_line_in_the_middle_is_skipped() {
        let dir = logged(&[turn_started("t1")]);
        append_raw(&dir, b"\0\0\0{ not json\n\n\xff\xfe\n[1,2]\n\"text\"\n");
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        log.append(&turn_started("t2")).unwrap();
        assert_eq!(turn_ids(&loaded(&dir)), ["t1", "t2"]);
    }

    #[test]
    fn no_log_an_empty_one_and_a_headerless_one_are_no_session() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()).unwrap(), None);
        assert_eq!(load(&dir.path().join("never made")).unwrap(), None);
        std::fs::write(log_path(&dir), "").unwrap();
        assert_eq!(load(dir.path()).unwrap(), None);
        let line = json!({ "v": 2, "seq": 1, "at": 1, "kind": "rewound", "toTurnId": null,
            "restoredFiles": false });
        std::fs::write(log_path(&dir), format!("{line}\n")).unwrap();
        assert_eq!(load(dir.path()).unwrap(), None);
    }

    #[test]
    fn create_refuses_a_folder_that_holds_a_session() {
        let dir = logged(&[turn_started("t1")]);
        assert!(SessionLog::create(dir.path(), &record()).is_err());
        assert_eq!(turn_ids(&loaded(&dir)), ["t1"]);
    }

    #[test]
    fn appends_never_share_a_seq_after_a_reload() {
        let dir = logged(&[turn_started("t1")]);
        // A newer build's events count, whether or not this build can read them.
        append_raw(
            &dir,
            b"{\"v\":3,\"seq\":9,\"at\":1,\"kind\":\"somethingNewer\",\"x\":{}}\n",
        );
        for turn in ["t2", "t3"] {
            let mut log = SessionLog::of_another(dir.path()).unwrap();
            log.append(&turn_started(turn)).unwrap();
            log.append(&turn_ended(turn, "done")).unwrap();
        }
        assert_eq!(seqs(&dir), [1, 2, 9, 10, 11, 12, 13]);
        assert_eq!(loaded(&dir).seq, 13);
    }

    #[test]
    fn a_newer_builds_values_cost_only_themselves() {
        let dir = logged(&[turn_started("t1"), text_item("t1", "a", "first")]);
        let newer = [
            json!({ "kind": "somethingNewer", "turnId": "t1", "deep": [{ "a": 1 }] }),
            json!({ "kind": "itemUpserted", "turnId": "t1",
                "item": { "type": "hologram", "id": "b", "layers": 3 } }),
            json!({ "kind": "itemUpserted", "turnId": "t1", "futureField": true,
                "item": { "type": "tool", "id": "c", "tool": "teleport", "title": "T",
                    "status": "done", "stoppable": false, "futureField": { "a": 1 } } }),
            json!({ "kind": "requestOpened", "request": { "type": "wager", "id": "r", "at": 1 } }),
            json!({ "kind": "checkpointed", "turnId": "t1", "checkpoint": { "type": "cloud" } }),
            json!({ "kind": "sessionPatched", "patch": { "permission": "askNicely", "pinned": true } }),
        ];
        for (index, line) in newer.iter().enumerate() {
            let mut line = line.clone();
            line["v"] = json!(3);
            line["seq"] = json!(4 + index);
            line["at"] = json!(1);
            append_raw(&dir, format!("{line}\n").as_bytes());
        }
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        log.append(&turn_ended("t1", "done")).unwrap();

        let session = loaded(&dir);
        let turn = &session.turns[0];
        let ids: Vec<_> = turn.items.iter().filter_map(Item::id).collect();
        assert_eq!(ids, ["a", "c"]);
        assert_eq!(turn.outcome, Some(Outcome::Done));
        assert_eq!(turn.checkpoint, None);
        assert!(session.requests.is_empty());
        assert!(session.record.pinned);
        assert_eq!(
            serde_json::to_value(session.record.permission).unwrap(),
            json!("unknown")
        );
    }

    #[test]
    fn page_only_and_unknown_events_are_never_written() {
        let dir = logged(&[]);
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        for refused in [
            json!({ "kind": "phaseChanged", "phase": "running" }),
            json!({ "kind": "itemDelta", "turnId": "t", "itemId": "i", "field": "text", "text": "x" }),
            json!({ "kind": "somethingNewer" }),
        ] {
            assert!(log.append(&event(refused)).is_err());
        }
        assert_eq!(log.append(&turn_started("t1")).unwrap(), 2);
        assert_eq!(seqs(&dir), [1, 2]);
    }

    #[test]
    fn the_last_upsert_and_the_last_checkpoint_win() {
        let commit = |hash: &str| {
            event(
                json!({ "kind": "checkpointed", "turnId": "t1", "checkpoint": {
                "type": "commit", "hash": hash, "files": 1, "additions": 1, "deletions": 0,
            } }),
            )
        };
        let dir = logged(&[
            turn_started("t1"),
            text_item("t1", "a", "one"),
            text_item("t1", "b", "two"),
            commit("first"),
            text_item("t1", "a", "three"),
            commit("second"),
        ]);
        let turn = &loaded(&dir).turns[0];
        let texts: Vec<_> = turn
            .items
            .iter()
            .map(|item| match item {
                Item::Text { text, .. } => text.as_str(),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(texts, ["three", "two"]);
        assert!(
            matches!(&turn.checkpoint, Some(Checkpoint::Commit { hash, .. }) if hash == "second")
        );
        assert_eq!(turn.outcome, None, "no turnEnded, so no outcome");
    }

    #[test]
    fn a_rewind_hides_the_later_turns_and_keeps_them_in_the_log() {
        let rewound =
            |to: Value| event(json!({ "kind": "rewound", "toTurnId": to, "restoredFiles": false }));
        let hidden = |to: Value| -> Vec<bool> {
            let dir = logged(&[
                turn_started("t1"),
                turn_started("t2"),
                turn_started("t3"),
                rewound(to),
                turn_started("t4"),
            ]);
            loaded(&dir).turns.iter().map(|turn| turn.hidden).collect()
        };
        assert_eq!(hidden(json!("t1")), [false, true, true, false]);
        assert_eq!(hidden(json!("t3")), [false, false, false, false]);
        assert_eq!(hidden(Value::Null), [true, true, true, false]);
        assert_eq!(hidden(json!("gone")), [false, false, false, false]);
    }

    /// As `null`: the page's fold has the same test.
    #[test]
    fn a_rewind_that_names_no_turn_hides_every_turn() {
        let rewound = event(json!({ "kind": "rewound", "restoredFiles": false }));
        let dir = logged(&[turn_started("t1"), turn_started("t2"), rewound]);
        assert!(loaded(&dir).turns.iter().all(|turn| turn.hidden));
    }

    fn queue_changed(ids: &[&str], paused: Option<&str>) -> SessionEvent {
        let queue: Vec<_> = ids
            .iter()
            .map(|id| {
                json!({ "id": id, "at": 1, "prompt": {
                    "text": "", "attachments": [], "comments": [], "context": [],
                } })
            })
            .collect();
        let mut value = json!({ "kind": "queueChanged", "queue": queue });
        if let Some(paused) = paused {
            value["paused"] = json!(paused);
        }
        event(value)
    }

    #[test]
    fn a_reader_sees_the_queue_as_logged() {
        let paused = |events: &[SessionEvent]| {
            let session = loaded(&logged(events));
            (session.queue.len(), session.paused)
        };
        let two = queue_changed(&["a", "b"], Some("restart"));
        assert_eq!(
            paused(std::slice::from_ref(&two)),
            (2, Some(Paused::Restart))
        );
        assert_eq!(paused(&[two, queue_changed(&["b"], None)]), (1, None));
    }

    #[test]
    fn the_owner_pauses_a_waiting_queue_and_only_that() {
        for (ids, logged_as, settled) in [
            (&["a"][..], None, Some(Paused::Restart)),
            (&["a"], Some("failed"), Some(Paused::Failed)),
            (&[], None, None),
        ] {
            let mut session = loaded(&logged(&[queue_changed(ids, logged_as)]));
            let events = session.settle_for_owner();
            assert_eq!(session.paused, settled);
            assert_eq!(session.queue.len(), ids.len());
            let expected = match (ids, logged_as) {
                (["a"], None) => vec![queue_changed(&["a"], Some("restart"))],
                _ => Vec::new(),
            };
            assert_eq!(events, expected);
        }
    }

    #[test]
    fn the_owner_stops_what_was_left_running_and_logs_it() {
        let item = |turn: &str, item: Value| {
            event(json!({ "kind": "itemUpserted", "turnId": turn, "item": item }))
        };
        let tool = |id: &str, status: &str| {
            json!({ "type": "tool", "id": id, "tool": "run", "title": "t", "status": status,
                "stoppable": true })
        };
        let agent = |id: &str, status: &str| json!({ "type": "subagent", "id": id, "name": "n", "status": status });
        let dir = logged(&[
            turn_started("t1"),
            item("t1", tool("t1/bg", "running")),
            item("t1", tool("t1/no", "declined")),
            turn_ended("t1", "done"),
            turn_started("t2"),
            item("t2", agent("t2/a", "running")),
            item("t2", agent("t2/b", "failed")),
            text_item("t2", "t2/m", "text"),
            queue_changed(&["q"], None),
        ]);

        let as_logged = loaded(&dir);
        let mut session = as_logged.clone();
        let events = session.settle_for_owner();
        assert_eq!(
            events,
            [
                item("t1", tool("t1/bg", "stopped")),
                item("t2", agent("t2/a", "stopped")),
                queue_changed(&["q"], Some("restart")),
            ]
        );
        assert_ne!(session, as_logged);
        assert_eq!(session.turns[1].outcome, None);
        assert!(session.settle_for_owner().is_empty(), "nothing is left");

        // Logged, they tell the next reader the same.
        let mut log = SessionLog::of_another(dir.path()).unwrap();
        for event in &events {
            session.seq = log.append(event).unwrap();
        }
        assert_eq!(loaded(&dir), session);
    }

    #[test]
    fn only_a_finished_turn_and_a_new_request_are_news() {
        let request = event(json!({ "kind": "requestOpened", "request": {
            "type": "question", "id": "r", "turnId": "t1", "at": 1, "blocking": true,
            "questions": [],
        } }));
        let closed = event(json!({ "kind": "requestClosed", "requestId": "r", "by": "user" }));
        // The record is line 1.
        let steps = [
            (turn_started("t1"), 0),
            (text_item("t1", "a", "x"), 0),
            (request, 4),
            (closed, 4),
            (turn_ended("t1", "done"), 6),
            (queue_changed(&["a"], None), 6),
        ];
        let mut live = LoadedSession::new(record());
        live.seq = 1;
        let mut events = Vec::new();
        for (event, news) in steps {
            live.apply(Some(live.seq + 1), &event);
            live.apply(None, &event);
            events.push(event);
            assert_eq!(live.news_seq, news, "after line {}", live.seq);
            assert_eq!(loaded(&logged(&events)).news_seq, news);
        }
        let wire = serde_json::to_value(&live).unwrap();
        assert!(wire.get("newsSeq").is_none() && wire.get("news_seq").is_none());
    }

    fn output_of(session: &LoadedSession) -> &ToolOutput {
        match &session.turns[0].items[0] {
            Item::Tool {
                output: Some(output),
                ..
            } => output,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_tool_items_output_is_capped_in_the_log() {
        let tool = |text: &str, dropped: u64| {
            json!({ "type": "tool", "id": "i", "tool": "run", "title": "t", "status": "done",
                "output": { "text": text, "droppedBytes": dropped }, "stoppable": false })
        };
        let upsert =
            |item: Value| event(json!({ "kind": "itemUpserted", "turnId": "t1", "item": item }));
        const CAP: usize = 64 * 1024;

        let whole = "x".repeat(CAP);
        let dir = logged(&[turn_started("t1"), upsert(tool(&whole, 5))]);
        assert_eq!(output_of(&loaded(&dir)).text, whole);
        assert_eq!(output_of(&loaded(&dir)).dropped_bytes, 5);

        // Four-byte characters after 1 to 3 single bytes, so both cuts fall inside one.
        for lead in 1..4 {
            let text = "a".repeat(lead) + &"\u{1F389}".repeat(30_000) + "z";
            let dir = logged(&[turn_started("t1"), upsert(tool(&text, 100))]);
            let session = loaded(&dir);
            let output = output_of(&session);
            let kept = output.text.len();
            assert!(kept <= CAP && kept > CAP - 8, "kept {kept} bytes");
            assert_eq!(output.dropped_bytes, 100 + (text.len() - kept) as u64);
            let head = 16 * 1024 - (16 * 1024 - lead) % 4;
            assert!(output.text.starts_with(&text[..head]));
            assert!(output.text.ends_with(&text[text.len() - (kept - head)..]));
            assert!(kept - head <= 48 * 1024 && kept - head > 48 * 1024 - 4);
        }

        // An import writes a turn with its items already inside.
        let SessionEvent::TurnStarted { mut turn } = turn_started("t1") else {
            unreachable!()
        };
        let long = "x".repeat(CAP + 1);
        turn.items = vec![serde_json::from_value(tool(&long, 0)).unwrap()];
        let dir = logged(&[SessionEvent::TurnStarted { turn }]);
        assert_eq!(output_of(&loaded(&dir)).text.len(), CAP);
        assert_eq!(output_of(&loaded(&dir)).dropped_bytes, 1);
    }

    #[test]
    fn a_plan_session_loads_without_a_worktree_and_with_its_question_open() {
        let dir = logged(&[
            turn_started("t1"),
            event(json!({ "kind": "itemUpserted", "turnId": "t1", "item": {
                "type": "plan", "id": "p", "title": "T", "markdown": "# T", "state": "ready",
                "missingPaths": [],
            } })),
            event(json!({ "kind": "requestOpened", "request": {
                "type": "question", "id": "r", "turnId": "t1", "at": 1, "blocking": true,
                "questions": [],
            } })),
        ]);
        let session = loaded(&dir);
        assert_eq!(session.record, record());
        assert_eq!(session.record.workspace.path, "");
        assert_eq!(session.requests.len(), 1);
    }
}
