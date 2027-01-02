//! The rows of the session list and who watches them. Every change goes out under one lock, so
//! a page never hears of an older state after a newer one.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Mutex as AsyncMutex, Semaphore};

use super::life::branch_now;
use super::standing::{has_folder, Standing};
use crate::live::actor::{Handle, Page};
use crate::live::checkpoint;
use crate::live::contract::{split_message, Changes, SessionSummary, SummaryEvent, WorkspaceMode};
use crate::live::import::ImportReport;
use crate::live::log::SessionLog;

/// How many sessions' changes git counts at a time.
const COUNTS_AT_ONCE: usize = 4;

/// Held by whoever starts, makes or deletes the session.
pub(super) type Seat = Arc<AsyncMutex<()>>;

/// What git counts.
#[derive(Debug, Clone, PartialEq)]
struct Range {
    from: String,
    to: To,
}

#[derive(Debug, Clone, PartialEq)]
enum To {
    Commit(String),
    /// What the folder holds, after this turn of the session.
    Folder(Option<String>),
}

impl To {
    fn commit(&self) -> Option<&str> {
        match self {
            Self::Commit(commit) => Some(commit),
            Self::Folder(_) => None,
        }
    }
}

impl Row {
    /// One that ended without a word, because it died, counts as none.
    fn actor(&self) -> Option<&Handle> {
        self.handle.as_ref().filter(|handle| !handle.is_over())
    }
}

struct Row {
    standing: Standing,
    handle: Option<Handle>,
    seat: Seat,
    /// How long the log was when it was read for `standing`.
    length: Option<u64>,
    /// The range git has to count, and what it said of the last one it counted.
    range: Option<Range>,
    counted: Option<(Range, Count)>,
    /// A session's counts go one after the other: whoever asks again and again must not pile
    /// them up where git is slow.
    is_counting: bool,
}

#[derive(Debug, Clone)]
struct Count {
    changes: Option<Changes>,
    /// Nothing is left of what a turn couldn't commit: its user finished that by hand.
    is_done: bool,
}

/// A copy of what the manager needs of a row.
pub(super) struct RowState {
    pub handle: Option<Handle>,
    pub seat: Seat,
    pub length: Option<u64>,
    pub elsewhere: bool,
}

#[derive(Default)]
struct Rows {
    rows: BTreeMap<String, Row>,
    page: Option<Box<dyn Page>>,
    /// The last word on the import, for a page that is loaded again.
    import: Option<SummaryEvent>,
    /// The same of the schedules.
    schedules: Option<SummaryEvent>,
    closed: bool,
}

pub(super) struct List {
    /// Holds a folder for every session.
    root: PathBuf,
    rows: Mutex<Rows>,
    /// Goes up with every change.
    changed: watch::Sender<u64>,
    counting: Semaphore,
}

impl Rows {
    fn send(&mut self, event: &SummaryEvent) {
        let Some(page) = &self.page else {
            return;
        };
        let Ok(json) = serde_json::to_string(event) else {
            return;
        };
        let sent = split_message(&json).into_iter().all(|part| page.send(part));
        if !sent {
            self.page = None;
        }
    }

    /// A window that didn't drive a session hears first how its turn ended, while the session
    /// still counts as the other window's, and then that it is free: a page that tells of ended
    /// turns only for its own sessions must not tell of this one.
    fn show(&mut self, before: Option<&SessionSummary>, next: &SessionSummary) {
        if before == Some(next) {
            return;
        }
        let summary = |summary: SessionSummary| SummaryEvent::Upserted {
            summary: Box::new(summary),
        };
        if before.is_some_and(|before| before.held_elsewhere) && !next.held_elsewhere {
            let mut still_held = next.clone();
            still_held.held_elsewhere = true;
            if before != Some(&still_held) {
                self.send(&summary(still_held));
            }
        }
        self.send(&summary(next.clone()));
    }
}

impl List {
    pub(super) fn new(root: PathBuf) -> Self {
        Self {
            root,
            rows: Mutex::default(),
            changed: watch::channel(0).0,
            counting: Semaphore::new(COUNTS_AT_ONCE),
        }
    }

    fn rows(&self) -> MutexGuard<'_, Rows> {
        super::lock(&self.rows)
    }

    fn change<T>(&self, change: impl FnOnce(&mut Rows) -> T) -> T {
        let changed = change(&mut self.rows());
        self.changed.send_modify(|count| *count += 1);
        changed
    }

    /// Waits until `found` answers, looking again after every change.
    pub(super) async fn until<T>(&self, mut found: impl FnMut(&Self) -> Option<T>) -> T {
        let mut changes = self.changed.subscribe();
        loop {
            changes.borrow_and_update();
            if let Some(found) = found(self) {
                return found;
            }
            if changes.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// Gives `page` the whole list, and returns every actor.
    pub(super) fn watch(&self, page: Box<dyn Page>) -> Vec<Handle> {
        self.change(|rows| {
            rows.page = Some(page);
            let summaries = rows.rows.values().map(|row| row.standing.summary.clone());
            let all = SummaryEvent::All {
                summaries: summaries.collect(),
            };
            rows.send(&all);
            if let Some(schedules) = rows.schedules.clone() {
                rows.send(&schedules);
            }
            if let Some(import) = rows.import.clone() {
                rows.send(&import);
            }
            rows.rows
                .values()
                .filter_map(|row| row.actor().cloned())
                .collect()
        })
    }

    pub(super) fn is_watched(&self) -> bool {
        self.rows().page.is_some()
    }

    /// Where the import stands: `None` while it runs, then how it went.
    pub(super) fn importing(&self, report: Option<&ImportReport>) {
        let failed = report.map_or(0, |report| report.failed);
        let import = SummaryEvent::Import {
            running: report.is_none(),
            stopped: report.is_some_and(|report| report.stopped.is_some()),
            failed: u32::try_from(failed).unwrap_or(u32::MAX),
            unreadable: report.map_or_else(Vec::new, |report| report.unreadable.clone()),
        };
        self.change(|rows| {
            rows.send(&import);
            rows.import = Some(import);
        });
    }

    /// Tells of the schedules when they aren't as they were.
    pub(super) fn schedules(&self, now: SummaryEvent) {
        let mut rows = self.rows();
        if rows.schedules.as_ref() != Some(&now) {
            rows.send(&now);
            rows.schedules = Some(now);
        }
    }

    // ------------------------------------------------------------------ rows

    pub(super) fn row(&self, id: &str) -> Option<RowState> {
        self.rows().rows.get(id).map(|row| RowState {
            handle: row.actor().cloned(),
            seat: Arc::clone(&row.seat),
            length: row.length,
            elsewhere: row.standing.summary.held_elsewhere,
        })
    }

    pub(super) fn standing(&self, id: &str) -> Option<Standing> {
        self.rows().rows.get(id).map(|row| row.standing.clone())
    }

    pub(super) fn standings(&self) -> Vec<Standing> {
        let rows = self.rows();
        rows.rows.values().map(|row| row.standing.clone()).collect()
    }

    pub(super) fn seats(&self) -> Vec<(String, Seat)> {
        let rows = self.rows();
        let seats = rows.rows.iter();
        seats
            .map(|(id, row)| (id.clone(), Arc::clone(&row.seat)))
            .collect()
    }

    /// A row for a session that is being made; its maker holds the seat.
    pub(super) fn add(self: &Arc<Self>, id: &str, standing: Standing) -> Seat {
        let seat = Seat::default();
        self.set(id, standing, None, Some(Arc::clone(&seat)), |_| true);
        seat
    }

    /// What an actor tells of its session. One that isn't listed any more stays away.
    pub(super) fn report(self: &Arc<Self>, id: &str, standing: Standing) {
        self.set(id, standing, None, None, |rows| rows.rows.contains_key(id));
    }

    /// What the log in `dir` says of a session no actor here has.
    pub(super) fn found(
        self: &Arc<Self>,
        id: &str,
        dir: &Path,
        standing: Standing,
        length: Option<u64>,
    ) {
        self.set(id, standing, length, None, |rows| {
            // A session is deleted log first and row second, so one that is there may stay.
            let is_actors = rows.rows.get(id).is_some_and(|row| row.actor().is_some());
            !is_actors && SessionLog::length(dir).is_some()
        });
    }

    fn set(
        self: &Arc<Self>,
        id: &str,
        mut standing: Standing,
        length: Option<u64>,
        seat: Option<Seat>,
        may: impl FnOnce(&Rows) -> bool,
    ) {
        let counts = self.change(|rows| {
            if !may(rows) {
                return false;
            }
            let range = range_of(&standing);
            let before = rows.rows.remove(id);
            let mut counted = None;
            let mut counts = false;
            if let Some(range) = &range {
                counted = before.as_ref().and_then(|row| row.counted.clone());
                match &counted {
                    Some((of, count)) if of == range => {
                        standing.summary.changes.clone_from(&count.changes);
                        if count.is_done {
                            standing.summary.not_committed = None;
                        }
                    }
                    // The last count stands until git has the new one.
                    _ => {
                        let last = before.as_ref();
                        standing.summary.changes =
                            last.and_then(|row| row.standing.summary.changes.clone());
                        counts = last.and_then(|row| row.range.as_ref()) != Some(range);
                    }
                }
            }
            let last = before.as_ref().map(|row| &row.standing.summary);
            rows.show(last, &standing.summary);
            // The count that runs goes on to the new range.
            let is_counting = before.as_ref().is_some_and(|row| row.is_counting);
            let (handle, old_seat) = before.map_or((None, None), |b| (b.handle, Some(b.seat)));
            let row = Row {
                standing,
                handle,
                seat: seat.or(old_seat).unwrap_or_default(),
                length,
                range,
                counted,
                is_counting: is_counting || counts,
            };
            rows.rows.insert(id.to_string(), row);
            counts && !is_counting
        });
        if counts {
            tokio::spawn(Arc::clone(self).count(id.to_string()));
        }
    }

    /// Counts anew what a session's folder holds, which its user can have changed by hand.
    /// Nothing while a count of it runs.
    pub(super) fn recount(self: &Arc<Self>, id: &str) {
        let counts = self.rows().rows.get_mut(id).is_some_and(|row| {
            let range = row.range.as_ref();
            let is_folder = range.is_some_and(|range| matches!(range.to, To::Folder(_)));
            is_folder && !std::mem::replace(&mut row.is_counting, true)
        });
        if counts {
            tokio::spawn(Arc::clone(self).count(id.to_string()));
        }
    }

    /// The row's own count, until one is of the range that it has by then.
    async fn count(self: Arc<Self>, id: String) {
        while let Some((summary, range)) = self.next_count(&id) {
            if self.count_one(summary, range).await {
                return;
            }
        }
    }

    fn next_count(&self, id: &str) -> Option<(SessionSummary, Range)> {
        let mut rows = self.rows();
        let row = rows.rows.get_mut(id)?;
        row.is_counting = row.range.is_some();
        Some((row.standing.summary.clone(), row.range.clone()?))
    }

    /// False = the row has another range by now.
    async fn count_one(&self, summary: SessionSummary, range: Range) -> bool {
        let saved = Saved::of(&self.root.join(&summary.id), &range).await;
        let known = saved.as_ref().and_then(|saved| saved.changes.clone());
        let mut is_done = false;
        let changes = if known.is_some() {
            known
        } else {
            let Ok(_turn) = self.counting.acquire().await else {
                return true;
            };
            let own = Path::new(&summary.workspace.path);
            let folder = match own.is_dir() {
                true => &summary.workspace.path,
                // Its commits are the repository's too.
                false => &summary.repo_path,
            };
            let changes = checkpoint::changes(folder, &range.from, range.to.commit()).await;
            if matches!(range.to, To::Folder(Some(_))) && own.is_dir() {
                let branch = branch_now(&summary).await;
                is_done = checkpoint::is_all_committed(folder, &branch).await;
            }
            if let (Some(saved), Some(changes)) = (saved, changes.clone()) {
                saved.write(changes).await;
            }
            changes
        };
        self.change(|rows| {
            let Some(row) = rows.rows.get_mut(&summary.id) else {
                return true;
            };
            if row.range.as_ref() != Some(&range) {
                return false;
            }
            row.is_counting = false;
            let before = row.standing.summary.clone();
            row.standing.summary.changes.clone_from(&changes);
            // What comes into the folder later is no turn's.
            let was_done = row.counted.as_ref();
            is_done |= was_done.is_some_and(|(of, last)| *of == range && last.is_done);
            if is_done {
                row.standing.summary.not_committed = None;
            }
            row.counted = Some((range, Count { changes, is_done }));
            let next = row.standing.summary.clone();
            rows.show(Some(&before), &next);
            true
        })
    }

    pub(super) fn remove(&self, id: &str) {
        self.change(|rows| {
            if rows.rows.remove(id).is_some() {
                rows.send(&SummaryEvent::Removed { id: id.to_string() });
            }
        });
    }

    /// The same for one another window deleted.
    pub(super) fn remove_gone(&self, id: &str, dir: &Path) {
        if SessionLog::length(dir).is_none() {
            self.remove(id);
        }
    }

    // ------------------------------------------------------------------ actors

    /// False = it may not run: the app is closing, or the session is gone.
    pub(super) fn started(&self, id: &str, handle: &Handle) -> bool {
        self.change(|rows| match rows.rows.get_mut(id) {
            Some(row) if !rows.closed => {
                row.handle = Some(handle.clone());
                true
            }
            _ => false,
        })
    }

    /// Drops the row's handle, which ends its actor, unless somebody is about to speak to it. The
    /// actor asks again later then.
    pub(super) fn rest(&self, id: &str) {
        if let Some(row) = self.rows().rows.get_mut(id) {
            row.handle.take_if(|handle| handle.is_last());
        }
    }

    /// Lets no actor start any more, and gives away those there are.
    pub(super) fn close(&self) -> Vec<Handle> {
        self.change(|rows| {
            rows.closed = true;
            let rows = rows.rows.values_mut();
            rows.filter_map(|row| row.handle.take()).collect()
        })
    }

    pub(super) fn is_closed(&self) -> bool {
        self.rows().closed
    }

    pub(super) fn reopen(&self) {
        self.change(|rows| rows.closed = false);
    }
}

/// Git's count between two commits, which never changes, kept beside the session's log so that
/// no start has to ask for it again. Without it, or with one that can't be read, git counts.
struct Saved {
    path: PathBuf,
    from: String,
    to: String,
    changes: Option<Changes>,
}

#[derive(Serialize, Deserialize)]
struct SavedCount {
    from: String,
    to: String,
    changes: Changes,
}

impl Saved {
    /// `None` = the range ends at what the folder holds, which can change at any time.
    async fn of(dir: &Path, Range { from, to }: &Range) -> Option<Self> {
        let path = dir.join("changes.json");
        let mut saved = Self {
            path: path.clone(),
            from: from.clone(),
            to: to.commit()?.to_owned(),
            changes: None,
        };
        let read = tokio::task::spawn_blocking(move || std::fs::read(path));
        let count = read.await.ok().and_then(Result::ok);
        let count: Option<SavedCount> = count.and_then(|count| serde_json::from_slice(&count).ok());
        let is_same = |count: &SavedCount| count.from == saved.from && count.to == saved.to;
        saved.changes = count.filter(is_same).map(|count| count.changes);
        Some(saved)
    }

    async fn write(self, changes: Changes) {
        let Self { path, from, to, .. } = self;
        let count = SavedCount { from, to, changes };
        let Ok(count) = serde_json::to_vec(&count) else {
            return;
        };
        // Never makes the folder: the session may be gone by now.
        let write = tokio::task::spawn_blocking(move || std::fs::write(path, count));
        let _ = write.await;
    }
}

/// What git has to count for this row; `None` = nothing, or its one checkpoint says it.
fn range_of(standing: &Standing) -> Option<Range> {
    let summary = &standing.summary;
    if summary.changes.is_some() || !has_folder(summary) || summary.workspace.base.is_empty() {
        return None;
    }
    let from = summary.workspace.base.clone();
    if standing.unsaved_in.is_some() {
        let to = To::Folder(standing.unsaved_in.clone());
        return Some(Range { from, to });
    }
    match &standing.head {
        Some(head) => (*head != from).then(|| Range {
            from,
            to: To::Commit(head.clone()),
        }),
        // The old app could leave a session's edits uncommitted, and nothing else tells of them.
        None => {
            let left = summary.imported
                && !summary.kept
                && summary.workspace.mode == WorkspaceMode::Worktree;
            let to = To::Folder(None);
            left.then_some(Range { from, to })
        }
    }
}
