//! Runs what is scheduled. A run is claimed under the schedules' lock and written down before
//! anything of it begins, so no other window and no later start of the app takes the same time.
//! What was claimed and never began is lost, and its record says so.

use std::collections::HashSet;

use super::start::same_path;
use super::*;
use crate::live::actor::new_id;
use crate::live::contract::{
    Link, NewSchedule, NewSession, RunResult, ScheduleOp, SummaryEvent, Trigger,
};
use crate::live::import::{patiently, write_synced};
use crate::live::schedule::{self, Kept, Run, Verdict};

pub(super) const LOOK_AT_SCHEDULES: Duration = Duration::from_secs(15);

/// Between two tries at the lock. With the lock's own pause all of them take two seconds.
pub(super) const LOCK_PAUSE: Duration = Duration::from_millis(50);
const LOCK_TRIES: usize = 20;

/// How often the end of a start is written before that is given up.
const NOTE_TRIES: usize = 5;

const FILE: &str = "schedules.json";

/// Below it, a folder for each schedule whose run is being made; its lock is held as long.
const STARTING: &str = "starting";

#[derive(Default)]
pub(super) struct Schedules {
    /// Held from a read or a write to the moment the page is told, so that it never hears of an
    /// older state after a newer one.
    telling: AsyncMutex<()>,
    /// Repositories that moved, until the file has it: from, to.
    moved: Mutex<Vec<(String, String)>>,
    /// The claims that fail, by schedule and error: every look tries them again.
    failing: Mutex<HashSet<(String, String)>>,
}

/// The file, while no other window can change it.
struct Held<'a> {
    all: Vec<Kept>,
    was: Vec<Kept>,
    _lock: DriverLock,
    _telling: tokio::sync::MutexGuard<'a, ()>,
}

/// A run nobody else will start.
struct Claimed {
    id: String,
    due: i64,
    input: NewSession,
    /// While it is held every window knows that the run is being made.
    starting: Option<DriverLock>,
}

fn unreadable(file: &Path) -> AppError {
    let file = file.display();
    AppError::Command(format!(
        "Your schedules couldn't be read, so they can't be changed. Try again. If that doesn't help, their file is damaged or from a newer GitDesktop: fix or remove {file}."
    ))
}

fn gone() -> AppError {
    AppError::InvalidArgument("This schedule is no longer there.".into())
}

fn still_works() -> AppError {
    let why = "The last run of this schedule is still going or waits for you. Try again after it.";
    AppError::Command(why.into())
}

/// The words of an error without what names its kind. Other errors can be told inside one, so
/// the text is what counts.
pub(in crate::live) fn plain(error: &AppError) -> String {
    let text = error.to_string();
    let mut words = text.as_str();
    for kind in ["invalid argument: ", "io error: ", "keychain error: "] {
        words = words.strip_prefix(kind).unwrap_or(words);
    }
    words.to_string()
}

fn read(path: &Path) -> Option<Vec<Kept>> {
    let bytes = patiently(|| match std::fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        read => read.map(Some),
    });
    match bytes {
        Ok(Some(bytes)) => schedule::read(&bytes),
        Ok(None) => Some(Vec::new()),
        Err(_) => None,
    }
}

impl<O: Outside> Manager<O> {
    // ------------------------------------------------------------------ the file

    fn schedules_file(&self) -> PathBuf {
        self.host().schedules().join(FILE)
    }

    fn starting_dir(&self, id: &str) -> PathBuf {
        self.host().schedules().join(STARTING).join(id)
    }

    /// Reads the file and tells the page. `None` = it can't be read, and nothing may run.
    async fn read_schedules(&self) -> Option<Vec<Kept>> {
        let file = self.schedules_file();
        let read = blocking(move || Ok(read(&file))).await.ok().flatten();
        let all = read.iter().flatten().map(|one| one.schedule.clone());
        self.list().schedules(SummaryEvent::Schedules {
            schedules: all.collect(),
            unreadable: read.is_none(),
        });
        read
    }

    /// The same for one who won't change it.
    pub(super) async fn look_up_schedules(&self) -> Option<Vec<Kept>> {
        let _telling = self.0.schedules.telling.lock().await;
        self.read_schedules().await
    }

    async fn hold_schedules(&self) -> AppResult<Held<'_>> {
        let telling = self.0.schedules.telling.lock().await;
        let dir = self.host().schedules();
        std::fs::create_dir_all(dir)?;
        let mut tries = 1;
        let lock = loop {
            if let Some(lock) = DriverLock::try_acquire(dir).await? {
                break lock;
            }
            if tries == LOCK_TRIES {
                let why = "Another GitDesktop window is changing the schedules. Try again.";
                return Err(AppError::Command(why.into()));
            }
            tries += 1;
            self.host().pause(LOCK_PAUSE).await;
        };
        let all = self.read_schedules().await;
        let all = all.ok_or_else(|| unreadable(&self.schedules_file()))?;
        Ok(Held {
            was: all.clone(),
            all,
            _lock: lock,
            _telling: telling,
        })
    }

    /// Nothing of a change is true before this answers.
    async fn write_schedules(&self, held: &mut Held<'_>) -> AppResult<()> {
        if held.all == held.was {
            return Ok(());
        }
        let bytes = schedule::written(&held.all)
            .map_err(|e| AppError::Command(format!("Writing the schedules failed: {e}")))?;
        let file = self.schedules_file();
        blocking(move || Ok(write_synced(&file, &bytes)?)).await?;
        held.was.clone_from(&held.all);
        self.read_schedules().await;
        Ok(())
    }

    // ------------------------------------------------------------------ what the page asks for

    /// Answers the new schedule's id.
    pub(crate) async fn schedule(&self, new: NewSchedule) -> AppResult<String> {
        // Read once: its time may come while the agent is asked.
        let now = self.host().now_ms();
        let new = schedule::checked(new, now)?;
        // What a start would refuse is said now, while somebody is there.
        self.may_create(&new.input).await?;
        let mut held = self.hold_schedules().await?;
        let id = new_id();
        let one = Kept::new(id.clone(), new, now, &*self.host().zone());
        held.all.push(one);
        self.write_schedules(&mut held).await?;
        Ok(id)
    }

    pub(crate) async fn change_schedule(&self, id: &str, op: ScheduleOp) -> AppResult<()> {
        if op == ScheduleOp::RunNow {
            self.may_start()?;
            self.host().shows_ai().await?;
            self.schedules_follow().await?;
            let claimed = self.claim(id, true).await?.ok_or_else(gone)?;
            return self.start_claimed(claimed).await.map(|_| ());
        }
        let mut held = self.hold_schedules().await?;
        if op == ScheduleOp::Delete {
            held.all.retain(|one| one.schedule.id != id);
            return self.write_schedules(&mut held).await;
        }
        let one = held.all.iter_mut().find(|one| one.schedule.id == id);
        let one = one.ok_or_else(gone)?;
        match op {
            ScheduleOp::Pause => one.pause(),
            ScheduleOp::Resume => one.resume(self.host().now_ms(), &*self.host().zone())?,
            ScheduleOp::RunNow | ScheduleOp::Delete => {}
        }
        self.write_schedules(&mut held).await
    }

    // ------------------------------------------------------------------ moved repositories

    /// Points the schedules of the repository `from` at `to`, now or before the next run.
    pub(super) async fn move_schedules(&self, from: &str, to: &str) {
        lock(&self.0.schedules.moved).push((from.to_string(), to.to_string()));
        if let Err(e) = self.schedules_follow().await {
            eprintln!("gitdesktop: the schedules of a moved repository will follow later: {e}");
        }
    }

    async fn schedules_follow(&self) -> AppResult<()> {
        let moved = lock(&self.0.schedules.moved).clone();
        if moved.is_empty() {
            return Ok(());
        }
        let is_here = |one: &Kept| {
            let path = &one.schedule.input.repo_path;
            moved.iter().any(|(from, _)| same_path(path, from))
        };
        let all = self.look_up_schedules().await;
        let all = all.ok_or_else(|| unreadable(&self.schedules_file()))?;
        if !all.iter().any(is_here) {
            self.have_followed(&moved);
            return Ok(());
        }
        let mut held = self.hold_schedules().await?;
        for (from, to) in &moved {
            for one in &mut held.all {
                let path = &mut one.schedule.input.repo_path;
                if same_path(path, from) {
                    path.clone_from(to);
                }
            }
        }
        self.write_schedules(&mut held).await?;
        self.have_followed(&moved);
        Ok(())
    }

    /// Others may have come meanwhile, or gone by another's hand.
    fn have_followed(&self, moved: &[(String, String)]) {
        lock(&self.0.schedules.moved).retain(|one| !moved.contains(one));
    }

    // ------------------------------------------------------------------ the runs

    pub(super) async fn run_schedules(self) {
        loop {
            self.host().pause(LOOK_AT_SCHEDULES).await;
            self.look_at_schedules().await;
        }
    }

    /// Starts what is due, one after the other.
    pub(super) async fn look_at_schedules(&self) {
        let Some(mut all) = self.look_up_schedules().await else {
            return;
        };
        let (now, zone) = (self.host().now_ms(), self.host().zone());
        all.retain(|one| {
            let mut next = one.clone();
            next.refresh(now, &*zone);
            next != *one || one.is_due(now) || one.is_starting()
        });
        all.sort_by_key(|one| one.schedule.next_at);
        for one in all {
            // Asked before each: starting the one before may have taken long.
            if !self.host().starts_schedules().await || self.list().is_closed() {
                return;
            }
            // One whose repository moved must not start at the old place.
            if let Err(e) = self.schedules_follow().await {
                self.fails(&one.schedule.id, &e);
                return;
            }
            // What fails here is as it was, and the next look tries again.
            match self.claim(&one.schedule.id, false).await {
                Err(e) => self.fails(&one.schedule.id, &e),
                Ok(claimed) => {
                    lock(&self.0.schedules.failing).retain(|(id, _)| *id != one.schedule.id);
                    if let Some(claimed) = claimed {
                        let _ = self.start_claimed(claimed).await;
                    }
                }
            }
        }
    }

    fn fails(&self, id: &str, error: &AppError) {
        let error = plain(error);
        let is_new = lock(&self.0.schedules.failing).insert((id.to_string(), error.clone()));
        if is_new {
            let line = format!("the scheduled run {id} can't be started, trying again: {error}");
            self.host().log(&line);
        }
    }

    /// Reads everything again, since another window may have done it by now, and takes the run
    /// of a schedule. `asked` = the user wants one now, whatever its time. `None` = there is
    /// nothing to start.
    async fn claim(&self, id: &str, asked: bool) -> AppResult<Option<Claimed>> {
        self.load().await?;
        let mut held = self.hold_schedules().await?;
        self.scan().await?;
        let runs: Vec<Run> = self.list().standings().iter().filter_map(Run::of).collect();
        let (now, zone) = (self.host().now_ms(), self.host().zone());
        let starting = self.settle(&mut held.all, &runs, now).await;
        let Some(at) = held.all.iter().position(|one| one.schedule.id == id) else {
            self.write_schedules(&mut held).await?;
            return Ok(None);
        };
        let one = &mut held.all[at];
        one.refresh(now, &*zone);
        if asked || one.is_due(now) {
            one.judge(now, &runs);
        }
        let due = if asked {
            if one.is_busy(&runs) {
                return Err(still_works());
            }
            Some(one.asked(now))
        } else {
            match one.verdict(now, &runs, &starting, &*zone) {
                Verdict::NotDue | Verdict::Later => None,
                Verdict::Start(due) => Some(due),
                Verdict::Skip(due, why) => {
                    one.note(due, why, None, now, &*zone);
                    None
                }
                Verdict::HasRun(due) => {
                    one.note(due, RunResult::Starting, None, now, &*zone);
                    if !one.settle(now, &runs, &*zone) {
                        held.all.remove(at);
                    }
                    None
                }
            }
        };
        let Some(due) = due else {
            self.write_schedules(&mut held).await?;
            return Ok(None);
        };
        let one = &mut held.all[at];
        one.note(due, RunResult::Starting, None, now, &*zone);
        let input = one.schedule.input.clone();
        let dir = self.starting_dir(id);
        std::fs::create_dir_all(&dir)?;
        // Before the word in the file: a start without its lock reads as one that was cut off.
        let starting = DriverLock::acquire(&dir).await?.ok_or_else(still_works)?;
        self.write_schedules(&mut held).await?;
        Ok(Some(Claimed {
            id: id.to_string(),
            due,
            input,
            starting: Some(starting),
        }))
    }

    /// Writes what became of starts whose process is gone, and answers the schedules whose run
    /// is being made and doesn't work yet.
    async fn settle(&self, all: &mut Vec<Kept>, runs: &[Run], now: i64) -> Vec<String> {
        let zone = self.host().zone();
        let mut starting = Vec::new();
        let mut kept = Vec::new();
        for mut one in std::mem::take(all) {
            let id = one.schedule.id.clone();
            if !one.is_starting() {
                kept.push(one);
            } else if DriverLock::probe(&self.starting_dir(&id)).await {
                let due = one.schedule.last.as_ref().map(|last| last.due);
                // In another window's log a session is idle until its message is there.
                let is_there = |run: &Run| {
                    let is_its = run.schedule_id == id && Some(run.due) == due;
                    is_its && (run.began || run.works)
                };
                if !runs.iter().any(is_there) {
                    starting.push(id);
                }
                kept.push(one);
            } else {
                let _ = std::fs::remove_dir_all(self.starting_dir(&id));
                if one.settle(now, runs, &*zone) {
                    kept.push(one);
                }
            }
        }
        *all = kept;
        starting
    }

    async fn start_claimed(&self, mut claimed: Claimed) -> AppResult<String> {
        let mut input = claimed.input.clone();
        let made = match schedule::may_run(&input) {
            Err(e) => Err(e),
            Ok(()) => {
                input.links.push(Link::Schedule {
                    schedule_id: claimed.id.clone(),
                    due: claimed.due,
                });
                Box::pin(self.create_by(input, Trigger::Schedule)).await
            }
        };
        let why = made.as_ref().err().map(plain);
        // The end of the app says nothing about the schedule.
        let counts = !self.list().is_closed();
        let mut tries = 1;
        while let Err(e) = self.end_claim(&mut claimed, why.clone(), counts).await {
            if tries == NOTE_TRIES {
                eprintln!("gitdesktop: how a scheduled run began couldn't be noted: {e}");
                break;
            }
            tries += 1;
        }
        made
    }

    /// `why` = it didn't start. A schedule that was deleted meanwhile stays deleted.
    async fn end_claim(
        &self,
        claimed: &mut Claimed,
        why: Option<String>,
        counts: bool,
    ) -> AppResult<()> {
        let mut held = self.hold_schedules().await?;
        let (now, zone) = (self.host().now_ms(), self.host().zone());
        held.all.retain_mut(|one| {
            let is_this = one.schedule.id == claimed.id
                && one.is_starting()
                && one.schedule.last.as_ref().map(|last| last.due) == Some(claimed.due);
            match &why {
                _ if !is_this => true,
                None => one.started(claimed.due, now, &*zone),
                Some(why) => {
                    one.failed(claimed.due, why.clone(), counts, now, &*zone);
                    true
                }
            }
        });
        self.write_schedules(&mut held).await?;
        // While the file is held, so that nobody has taken the folder again.
        claimed.starting = None;
        let _ = std::fs::remove_dir_all(self.starting_dir(&claimed.id));
        Ok(())
    }
}
