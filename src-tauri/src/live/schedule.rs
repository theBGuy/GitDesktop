//! When a schedule runs, and whether it may now. Pure: the time, the zone and the sessions come
//! from the caller, who holds the schedules' lock.

use chrono::{Datelike, Duration, NaiveDateTime, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};

use super::contract::{
    Access, Agent, Isolation, LastRun, Link, NewSchedule, NewSession, NewWorkspace, Outcome,
    Permission, Phase, ResearchStyle, RunResult, Schedule, SchedulePause, When, WorkspaceMode,
};
use super::manager::standing::Standing;
use crate::error::{AppError, AppResult};

/// How long after its time a run still starts.
const LATE_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// How many sessions of all schedules work at the same time.
const AT_ONCE: usize = 3;

/// With this many runs of a schedule waiting for the user it starts no more.
const UNSEEN: usize = 5;

/// This many failed runs in a row pause a schedule.
const FAILURES: u32 = 3;

/// How far a look around a day goes: two weeks hold every weekday twice, so one whose day a zone
/// skipped still has a next one.
const DAYS: std::ops::RangeInclusive<i64> = 0..=15;

const MINUTES: u16 = 24 * 60;

const CLOSED: &str = "GitDesktop closed, or couldn't save, while it was starting.";

/// The computer's clock, as its user reads it.
pub(crate) trait Zone: Send + Sync {
    fn local(&self, at: i64) -> Option<NaiveDateTime>;

    /// The first moment the clock shows `local`. `None` = it never does.
    fn moment(&self, local: NaiveDateTime) -> Option<i64>;
}

impl<Z: TimeZone + Send + Sync> Zone for Z {
    fn local(&self, at: i64) -> Option<NaiveDateTime> {
        let at = self.timestamp_millis_opt(at).single();
        at.map(|at| at.naive_local())
    }

    fn moment(&self, local: NaiveDateTime) -> Option<i64> {
        let found = self.from_local_datetime(&local);
        let both = [found.clone().earliest(), found.latest()];
        both.into_iter()
            .flatten()
            .map(|t| t.timestamp_millis())
            .min()
    }
}

/// The moments a weekly schedule names from `from` to `to` days around the local day of `at`.
fn moments(days: &[u8], minute: u16, at: i64, from: i64, to: i64, zone: &dyn Zone) -> Vec<i64> {
    let minute = u32::from(minute);
    let (Some(today), Some(time)) = (
        zone.local(at).map(|local| local.date()),
        NaiveTime::from_hms_opt(minute / 60, minute % 60, 0),
    ) else {
        return Vec::new();
    };
    let named = (from..=to).filter_map(|offset| {
        let day = today.checked_add_signed(Duration::days(offset))?;
        let weekday = u8::try_from(day.weekday().number_from_monday()).ok()?;
        let local = day.and_time(time);
        let an_hour_on = || zone.moment(local.checked_add_signed(Duration::hours(1))?);
        let is_named = days.contains(&weekday);
        is_named.then(|| zone.moment(local).or_else(an_hour_on))?
    });
    named.collect()
}

/// The first time after `after`.
#[cfg(test)]
fn next_after(when: &When, after: i64, zone: &dyn Zone) -> Option<i64> {
    next_from(when, after, None, zone)
}

/// The same, and later on the clock than `passed`: in a zone further west the clock shows a time
/// again that was used up already.
fn next_from(
    when: &When,
    after: i64,
    passed: Option<NaiveDateTime>,
    zone: &dyn Zone,
) -> Option<i64> {
    match when {
        When::Once { at } => Some(*at).filter(|at| *at > after),
        When::Weekly { days, minute } => {
            // The day before too: a time that doesn't exist can move into the next day.
            let all = moments(days, *minute, after, -1, *DAYS.end(), zone);
            let is_new = |at: &i64| *at > after && (passed.is_none() || zone.local(*at) > passed);
            all.into_iter().filter(is_new).min()
        }
        When::Unknown => None,
    }
}

/// The last time that isn't after `now`.
fn last_until(when: &When, now: i64, zone: &dyn Zone) -> Option<i64> {
    match when {
        When::Once { at } => Some(*at).filter(|at| *at <= now),
        When::Weekly { days, minute } => {
            let all = moments(days, *minute, now, -DAYS.end(), 0, zone);
            all.into_iter().filter(|at| *at <= now).max()
        }
        When::Unknown => None,
    }
}

// ------------------------------------------------------------------ what may be scheduled

fn invalid(why: &str) -> AppError {
    AppError::InvalidArgument(why.into())
}

/// Refuses what no schedule may start, also for one that is in the file already.
pub(crate) fn may_run(input: &NewSession) -> AppResult<()> {
    let prompt = &input.prompt;
    let is_unknown = input.access == Access::Unknown
        || input.permission == Permission::Unknown
        || input.agent == Agent::Unknown
        || input.isolation == Isolation::Unknown
        || input.research_style == Some(ResearchStyle::Unknown);
    if is_unknown {
        return Err(invalid(
            "This schedule asks for something GitDesktop doesn't know.",
        ));
    }
    if input.group_id.is_some() {
        return Err(invalid("A schedule works with one agent."));
    }
    if input.goal {
        return Err(invalid("A goal can't be scheduled."));
    }
    let takes_only_words = prompt.attachments.is_empty()
        && prompt.comments.is_empty()
        && prompt.context.is_empty()
        && input.links.is_empty();
    if !takes_only_words {
        return Err(invalid(
            "A schedule takes only words. Remove the files and references first.",
        ));
    }
    if prompt.text.trim().is_empty() {
        return Err(invalid("Write what the agent should do first."));
    }
    let in_a_worktree = matches!(input.workspace, NewWorkspace::Worktree { .. });
    if input.workspace == NewWorkspace::Checkout || (input.access == Access::Edit && !in_a_worktree)
    {
        return Err(invalid(
            "A schedule can't change your current checkout. Pick a new worktree.",
        ));
    }
    Ok(())
}

/// What the user asked for, in order, or why it can't be.
pub(crate) fn checked(new: NewSchedule, now: i64) -> AppResult<NewSchedule> {
    let NewSchedule { mut input, when } = new;
    may_run(&input)?;
    // It names files, and a schedule has none.
    input.draft_id = None;
    let when = match when {
        When::Once { at } if at <= now => {
            return Err(invalid("Pick a time that hasn't passed."));
        }
        When::Once { at } => When::Once { at },
        When::Weekly { mut days, minute } => {
            days.sort_unstable();
            days.dedup();
            let are_days = days.iter().all(|day| (1..=7).contains(day));
            if days.is_empty() || !are_days || minute >= MINUTES {
                return Err(invalid("Pick at least one day and a time."));
            }
            When::Weekly { days, minute }
        }
        When::Unknown => {
            return Err(invalid(
                "This schedule asks for a time GitDesktop doesn't know.",
            ));
        }
    };
    Ok(NewSchedule { input, when })
}

// ------------------------------------------------------------------ its runs

/// A session that a schedule started.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Run {
    pub schedule_id: String,
    pub due: i64,
    /// Its message is in its log. False = its start was cut off.
    pub began: bool,
    pub works: bool,
    /// It waits for an answer, and spends nothing.
    pub asks: bool,
    /// The user has yet to look at it, or to say what becomes of its worktree.
    pub is_unseen: bool,
    pub outcome: Option<Outcome>,
}

impl Run {
    pub(crate) fn of(standing: &Standing) -> Option<Self> {
        let summary = &standing.summary;
        let (schedule_id, due) = summary.links.iter().find_map(|link| match link {
            Link::Schedule { schedule_id, due } => Some((schedule_id.clone(), *due)),
            _ => None,
        })?;
        let has_worktree = summary.workspace.mode == WorkspaceMode::Worktree;
        Some(Self {
            schedule_id,
            due,
            began: standing.turns > 0,
            works: summary.background || !matches!(summary.phase, Phase::Idle | Phase::Waiting),
            asks: summary.phase == Phase::Waiting || summary.waiting_for.is_some(),
            is_unseen: !summary.kept && (summary.unread || has_worktree),
            outcome: summary.last.as_ref().map(|last| last.outcome),
        })
    }
}

/// What to do about a schedule now. The number is the time it is about.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Verdict {
    NotDue,
    Start(i64),
    /// Not yet, and nothing is said of it: three sessions work, or a start of its own goes on.
    Later,
    Skip(i64, RunResult),
    /// A session has that time already.
    HasRun(i64),
}

/// A schedule as its file keeps it. Every change is made under the lock, and written before
/// anything comes of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Kept {
    #[serde(flatten)]
    pub schedule: Schedule,
    /// The newest run whose end is in `failures`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judged: Option<i64>,
    /// How many seconds east of UTC the clock was that `next_at` was worked out for. On another
    /// one the same time of day is another moment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_east: Option<i64>,
    /// The same of `last`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_east: Option<i64>,
}

fn east(at: i64, zone: &dyn Zone) -> Option<i64> {
    let local = zone.local(at)?.and_utc().timestamp_millis();
    Some((local - at).div_euclid(1000))
}

/// What the clock showed then.
fn shown(at: i64, east: i64) -> Option<NaiveDateTime> {
    let local = at.checked_add(east.checked_mul(1000)?)?;
    Some(chrono::DateTime::from_timestamp_millis(local)?.naive_utc())
}

impl Kept {
    /// `new` is `checked`, by the same `now`: a time that came since then has to be found due.
    pub(crate) fn new(id: String, new: NewSchedule, now: i64, zone: &dyn Zone) -> Self {
        let NewSchedule { input, when } = new;
        let mut one = Self {
            judged: None,
            next_east: None,
            last_east: None,
            schedule: Schedule {
                id,
                created_at: now,
                input,
                next_at: None,
                when,
                paused: None,
                last: None,
                failures: 0,
            },
        };
        one.set_next(now, zone);
        one
    }

    pub(crate) fn is_starting(&self) -> bool {
        let last = self.schedule.last.as_ref();
        last.is_some_and(|last| last.result == RunResult::Starting)
    }

    fn last_due(&self) -> Option<i64> {
        self.schedule.last.as_ref().map(|last| last.due)
    }

    /// No time up to this one may start any more. A clock that is set back must not bring back
    /// the time of the last run, but one that once ran far ahead must not hold the schedule.
    fn spent(&self, now: i64) -> i64 {
        self.real_due(now).map_or(now, |due| due.max(now))
    }

    fn real_due(&self, now: i64) -> Option<i64> {
        self.last_due().filter(|due| *due <= now + DAY_MS)
    }

    fn set_next(&mut self, now: i64, zone: &dyn Zone) {
        let one = &self.schedule;
        let passed = || shown(self.real_due(now)?, self.last_east?);
        let next = match one.paused {
            Some(_) => None,
            None => next_from(&one.when, self.spent(now), passed(), zone),
        };
        self.is_next(next, zone);
    }

    fn is_next(&mut self, at: Option<i64>, zone: &dyn Zone) {
        self.schedule.next_at = at;
        self.next_east = at.and_then(|at| east(at, zone));
    }

    fn set_last(&mut self, due: i64, result: RunResult, why: Option<String>, zone: &dyn Zone) {
        // How a run went can come from another zone than its start.
        if self.last_due() != Some(due) {
            self.last_east = east(due, zone);
        }
        self.schedule.last = Some(LastRun { due, result, why });
    }

    /// The moment the clock of now shows the day and the time that `next_at` was worked out for.
    /// `None` = it is `next_at` itself, or nobody can tell.
    fn moved(&self, zone: &dyn Zone) -> Option<i64> {
        let (at, was) = (self.schedule.next_at?, self.next_east?);
        let When::Weekly { minute, .. } = &self.schedule.when else {
            return None;
        };
        if east(at, zone)? == was {
            return None;
        }
        let minute = u32::from(*minute);
        let time = NaiveTime::from_hms_opt(minute / 60, minute % 60, 0)?;
        let local = shown(at, was)?;
        // Where the clock skipped its time it was an hour late.
        let an_hour_back = local.checked_sub_signed(Duration::hours(1))?;
        let own = [local, an_hour_back]
            .into_iter()
            .find(|l| l.time() == time)?;
        let an_hour_on = || zone.moment(own.checked_add_signed(Duration::hours(1))?);
        zone.moment(own).or_else(an_hour_on)
    }

    /// Its next time by the clock and the zone of now. One that has come stays, in the zone it
    /// was worked out for.
    pub(crate) fn refresh(&mut self, now: i64, zone: &dyn Zone) {
        match self.moved(zone) {
            // Across the date line it can lie before the last run.
            Some(at) if self.real_due(now).is_some_and(|due| at <= due) => self.set_next(now, zone),
            Some(at) => self.is_next(Some(at), zone),
            None => {}
        }
        let one = &self.schedule;
        if one.paused.is_some() || one.next_at.is_none_or(|at| at > now) {
            self.set_next(now, zone);
        }
    }

    pub(crate) fn is_due(&self, now: i64) -> bool {
        let one = &self.schedule;
        one.paused.is_none() && one.next_at.is_some_and(|at| at <= now)
    }

    fn own<'a>(&'a self, runs: &'a [Run]) -> impl Iterator<Item = &'a Run> {
        let id = &self.schedule.id;
        runs.iter().filter(move |run| run.schedule_id == *id)
    }

    /// After `settle`, so that a start on record is one that goes on.
    pub(crate) fn is_busy(&self, runs: &[Run]) -> bool {
        self.is_starting() || self.own(runs).any(|run| run.works || run.asks)
    }

    /// `starting` = the schedules whose run is being made right now and doesn't work yet.
    pub(crate) fn verdict(
        &self,
        now: i64,
        runs: &[Run],
        starting: &[String],
        zone: &dyn Zone,
    ) -> Verdict {
        let Some(first) = self.schedule.next_at.filter(|_| self.is_due(now)) else {
            return Verdict::NotDue;
        };
        // Its record is still to come, and a word on this time would take its place.
        if self.is_starting() {
            return Verdict::Later;
        }
        // Of several that passed only the newest can still be in time.
        let due = last_until(&self.schedule.when, now, zone).map_or(first, |at| at.max(first));
        if self.own(runs).any(|run| run.due == due) {
            return Verdict::HasRun(due);
        }
        if now.saturating_sub(due) > LATE_MS {
            return Verdict::Skip(due, RunResult::Missed);
        }
        if self.is_busy(runs) {
            return Verdict::Skip(due, RunResult::Busy);
        }
        if self.own(runs).filter(|run| run.is_unseen).count() >= UNSEEN {
            return Verdict::Skip(due, RunResult::Waiting);
        }
        let at_work = runs.iter().filter(|run| run.works).count() + starting.len();
        match at_work >= AT_ONCE {
            true => Verdict::Later,
            false => Verdict::Start(due),
        }
    }

    /// The time of a run the user asks for: later than any other, so that it never reads as one
    /// of the schedule's own and never makes one of those start again.
    pub(crate) fn asked(&self, now: i64) -> i64 {
        self.spent(now - 1) + 1
    }

    /// What a claim says of a time, which is spent with it, like all before now.
    pub(crate) fn note(
        &mut self,
        due: i64,
        result: RunResult,
        why: Option<String>,
        now: i64,
        zone: &dyn Zone,
    ) {
        self.set_last(due, result, why, zone);
        self.set_next(now, zone);
    }

    /// How a start ended. The claim moved past its time already, so a time that has come is
    /// another one, and still to be judged.
    fn ended(
        &mut self,
        due: i64,
        result: RunResult,
        why: Option<String>,
        now: i64,
        zone: &dyn Zone,
    ) {
        self.set_last(due, result, why, zone);
        self.refresh(now, zone);
    }

    /// What became of its runs since the last look at them. One the user stopped or that was cut
    /// off says nothing.
    pub(crate) fn judge(&mut self, now: i64, runs: &[Run]) {
        let is_real = |due: &i64| *due <= now + DAY_MS;
        let judged = self.judged.filter(is_real).unwrap_or(i64::MIN);
        let mut ended: Vec<(i64, Outcome)> = self
            .own(runs)
            .filter(|run| run.due > judged && is_real(&run.due) && !run.works && !run.asks)
            .filter_map(|run| Some((run.due, run.outcome?)))
            .collect();
        ended.sort_unstable_by_key(|(due, _)| *due);
        for (due, outcome) in ended {
            self.judged = Some(due);
            match outcome {
                Outcome::Done => self.schedule.failures = 0,
                Outcome::Failed | Outcome::Unknown => self.schedule.failures += 1,
                Outcome::Declined | Outcome::Stopped | Outcome::Interrupted => {}
            }
        }
        self.pause_after_failures();
    }

    fn pause_after_failures(&mut self) {
        if self.schedule.failures >= FAILURES && self.schedule.paused.is_none() {
            self.schedule.paused = Some(SchedulePause::Failed);
            (self.schedule.next_at, self.next_east) = (None, None);
        }
    }

    /// Its session couldn't be made. `counts` = that was no fault of the app's own end.
    pub(crate) fn failed(
        &mut self,
        due: i64,
        why: String,
        counts: bool,
        now: i64,
        zone: &dyn Zone,
    ) {
        self.ended(due, RunResult::Failed, Some(why), now, zone);
        if counts {
            self.schedule.failures += 1;
        }
        self.pause_after_failures();
    }

    /// What is left of a start whose process is gone. False = the schedule is over.
    #[must_use]
    pub(crate) fn settle(&mut self, now: i64, runs: &[Run], zone: &dyn Zone) -> bool {
        let Some(due) = self.last_due() else {
            return true;
        };
        if self.own(runs).any(|run| run.due == due && run.began) {
            return self.started(due, now, zone);
        }
        self.failed(due, CLOSED.into(), false, now, zone);
        true
    }

    /// Its session is there. False = the schedule is over: it was for once.
    #[must_use]
    pub(crate) fn started(&mut self, due: i64, now: i64, zone: &dyn Zone) -> bool {
        self.ended(due, RunResult::Started, None, now, zone);
        !matches!(self.schedule.when, When::Once { .. })
    }

    pub(crate) fn pause(&mut self) {
        self.schedule.paused.get_or_insert(SchedulePause::User);
        (self.schedule.next_at, self.next_east) = (None, None);
    }

    pub(crate) fn resume(&mut self, now: i64, zone: &dyn Zone) -> AppResult<()> {
        if self.schedule.paused.is_none() {
            return Ok(());
        }
        let mut next = self.clone();
        next.schedule.paused = None;
        next.schedule.failures = 0;
        next.set_next(now, zone);
        if next.schedule.next_at.is_none() {
            return Err(invalid(
                "The time of this schedule has passed. Run it now, or delete it.",
            ));
        }
        *self = next;
        Ok(())
    }
}

// ------------------------------------------------------------------ the file

const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
struct File {
    v: u32,
    schedules: Vec<Kept>,
}

/// Whether writing `again` over `raw` loses nothing of it. What only `again` has is new here.
fn holds(again: &serde_json::Value, raw: &serde_json::Value) -> bool {
    use serde_json::Value::{Array, Object};
    match (again, raw) {
        (Object(again), Object(raw)) => raw
            .iter()
            .all(|(key, raw)| again.get(key).is_some_and(|again| holds(again, raw))),
        (Array(again), Array(raw)) => {
            again.len() == raw.len() && again.iter().zip(raw).all(|(again, raw)| holds(again, raw))
        }
        _ => again == raw,
    }
}

/// `None` = the file is damaged, or holds something this version would lose or misread.
pub(crate) fn read(bytes: &[u8]) -> Option<Vec<Kept>> {
    let raw: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let file: File = serde_json::from_value(raw.clone()).ok()?;
    let is_whole = holds(&serde_json::to_value(&file).ok()?, &raw);
    let mut ids: Vec<&str> = file
        .schedules
        .iter()
        .map(|k| k.schedule.id.as_str())
        .collect();
    // An id names a folder.
    let are_names = ids
        .iter()
        .all(|id| crate::sessions::validate_id(id).is_ok());
    ids.sort_unstable();
    ids.dedup();
    let is_ours = file.v == VERSION && is_whole && are_names && ids.len() == file.schedules.len();
    is_ours.then_some(file.schedules)
}

pub(crate) fn written(schedules: &[Kept]) -> serde_json::Result<Vec<u8>> {
    let file = File {
        v: VERSION,
        schedules: schedules.to_vec(),
    };
    serde_json::to_vec_pretty(&file)
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests;
