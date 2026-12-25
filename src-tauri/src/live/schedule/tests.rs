use chrono::{FixedOffset, MappedLocalTime, NaiveDate, Utc};
use serde_json::{json, Value};

use super::*;

const HOUR: i64 = 60 * 60 * 1000;

/// 02:00 is followed by 03:00 on 29 March 2026, and 02:59 by 02:00 on 25 October 2026.
#[derive(Clone, Copy)]
struct Summers {
    /// Which of two moments it names first: systems differ.
    later_first: bool,
}

const SUMMERS: Summers = Summers { later_first: true };

fn utc(month: u32, day: u32, hour: u32, minute: u32) -> i64 {
    let day = NaiveDate::from_ymd_opt(2026, month, day).unwrap();
    let at = day.and_hms_opt(hour, minute, 0).unwrap();
    at.and_utc().timestamp_millis()
}

fn hours(east: i32) -> FixedOffset {
    FixedOffset::east_opt(east * 3600).unwrap()
}

impl TimeZone for Summers {
    type Offset = FixedOffset;

    fn from_offset(_: &FixedOffset) -> Self {
        SUMMERS
    }

    fn offset_from_local_date(&self, _: &NaiveDate) -> MappedLocalTime<FixedOffset> {
        unreachable!("only times are asked for")
    }

    fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> MappedLocalTime<FixedOffset> {
        let fits = |offset: &FixedOffset| {
            let at = *local - Duration::seconds(offset.local_minus_utc().into());
            self.offset_from_utc_datetime(&at) == *offset
        };
        match [hours(1), hours(2)].map(|offset| fits(&offset)) {
            [true, true] if self.later_first => MappedLocalTime::Ambiguous(hours(1), hours(2)),
            [true, true] => MappedLocalTime::Ambiguous(hours(2), hours(1)),
            [true, false] => MappedLocalTime::Single(hours(1)),
            [false, true] => MappedLocalTime::Single(hours(2)),
            [false, false] => MappedLocalTime::None,
        }
    }

    fn offset_from_utc_date(&self, _: &NaiveDate) -> FixedOffset {
        unreachable!("only times are asked for")
    }

    fn offset_from_utc_datetime(&self, at: &NaiveDateTime) -> FixedOffset {
        let at = at.and_utc().timestamp_millis();
        let is_summer = (utc(3, 29, 1, 0)..utc(10, 25, 1, 0)).contains(&at);
        hours(if is_summer { 2 } else { 1 })
    }
}

fn daily(hour: u16, minute: u16) -> When {
    When::Weekly {
        days: (1..=7).collect(),
        minute: hour * 60 + minute,
    }
}

fn input(change: Value) -> NewSession {
    let mut input = json!({
        "repoPath": "/r",
        "prompt": { "text": "Do it", "attachments": [], "comments": [], "context": [] },
        "access": "edit", "permission": "editFreely", "agent": "claude", "model": "",
        "effort": "", "isolation": "host", "workspace": { "mode": "worktree", "from": "main" },
        "mcpServers": null, "links": [],
    });
    for (field, value) in change.as_object().unwrap() {
        input[field] = value.clone();
    }
    serde_json::from_value(input).unwrap()
}

fn kept(when: When, now: i64) -> Kept {
    kept_in(when, now, &Utc)
}

fn kept_in(when: When, now: i64, zone: &dyn Zone) -> Kept {
    let input = input(json!({}));
    Kept::new("c".into(), NewSchedule { input, when }, now, zone)
}

fn run(due: i64) -> Run {
    Run {
        schedule_id: "c".into(),
        due,
        began: true,
        works: false,
        asks: false,
        is_unseen: false,
        outcome: Some(Outcome::Done),
    }
}

fn of_another(run: Run) -> Run {
    Run {
        schedule_id: "other".into(),
        ..run
    }
}

fn last(one: &Kept) -> (i64, RunResult) {
    let last = one.schedule.last.as_ref().unwrap();
    (last.due, last.result)
}

// ------------------------------------------------------------------ times

#[test]
fn a_week_goes_on_after_its_end() {
    let weekdays = When::Weekly {
        days: vec![1, 2, 3, 4, 5],
        minute: 9 * 60,
    };
    // 4 December 2026 is a Friday.
    let (friday, monday) = (utc(12, 4, 9, 0), utc(12, 7, 9, 0));
    assert_eq!(next_after(&weekdays, friday - 1, &Utc), Some(friday));
    assert_eq!(next_after(&weekdays, friday, &Utc), Some(monday));
    let sundays = When::Weekly {
        days: vec![7],
        minute: 23 * 60 + 59,
    };
    let sunday = utc(12, 6, 23, 59);
    assert_eq!(next_after(&sundays, friday, &Utc), Some(sunday));
    assert_eq!(
        next_after(&sundays, sunday, &Utc),
        Some(sunday + 7 * DAY_MS)
    );
    let once = When::Once { at: friday };
    assert_eq!(next_after(&once, friday - 1, &Utc), Some(friday));
    assert_eq!(next_after(&once, friday, &Utc), None);
}

#[test]
fn a_time_keeps_its_hour_over_a_clock_change() {
    let when = daily(9, 0);
    let before = next_after(&when, utc(3, 28, 0, 0), &SUMMERS).unwrap();
    assert_eq!(before, utc(3, 28, 8, 0));
    let after = next_after(&when, before, &SUMMERS).unwrap();
    assert_eq!(after, utc(3, 29, 7, 0));
}

#[test]
fn a_time_that_doesnt_exist_moves_one_hour_on() {
    let when = daily(2, 30);
    let gap = next_after(&when, utc(3, 28, 12, 0), &SUMMERS).unwrap();
    assert_eq!(gap, utc(3, 29, 1, 30), "03:30 in summer time");
    assert_eq!(
        next_after(&when, gap, &SUMMERS),
        Some(utc(3, 30, 0, 30)),
        "02:30 again the day after"
    );
}

#[test]
fn a_time_that_comes_twice_runs_at_the_first() {
    let when = daily(2, 30);
    for later_first in [true, false] {
        let zone = Summers { later_first };
        let first = next_after(&when, utc(10, 24, 12, 0), &zone).unwrap();
        assert_eq!(first, utc(10, 25, 0, 30));
        assert_eq!(
            next_after(&when, first, &zone),
            Some(utc(10, 26, 1, 30)),
            "not at the second 02:30"
        );
    }
}

/// In whatever zone the computer is, every day has one time, and two have none in common.
#[test]
fn every_day_of_this_computers_zone_has_its_time() {
    let zone = chrono::Local;
    for hour in [0, 2, 9, 23] {
        let mut at = utc(1, 1, 12, 0);
        let mut day = None;
        for _ in 0..800 {
            at = next_after(&daily(hour, 30), at, &zone).unwrap();
            let local = zone.local(at).unwrap();
            let an_hour_back = zone.local(at).unwrap() - Duration::hours(1);
            let own = [local, an_hour_back].into_iter().find(|local| {
                let time = local.time();
                time == NaiveTime::from_hms_opt(hour.into(), 30, 0).unwrap()
            });
            let own = own
                .unwrap_or_else(|| panic!("{local} for {hour}:30"))
                .date();
            assert!(day.is_none_or(|day| own > day), "{own} came twice");
            day = Some(own);
        }
    }
}

// ------------------------------------------------------------------ whether it runs

#[test]
fn a_run_starts_up_to_an_hour_late() {
    let due = utc(12, 4, 9, 0);
    let one = kept(daily(9, 0), due - 1);
    let verdict = |now| one.verdict(now, &[], &[], &Utc);
    assert_eq!(verdict(due - 1), Verdict::NotDue);
    assert_eq!(verdict(due), Verdict::Start(due));
    assert_eq!(verdict(due + HOUR), Verdict::Start(due));
    assert_eq!(
        verdict(due + HOUR + 1),
        Verdict::Skip(due, RunResult::Missed)
    );
}

#[test]
fn of_several_missed_times_only_the_last_counts() {
    let first = utc(12, 4, 9, 0);
    let fifth = first + 4 * DAY_MS;
    let mut one = kept(daily(9, 0), first - 1);
    assert_eq!(
        one.verdict(fifth + HOUR, &[], &[], &Utc),
        Verdict::Start(fifth)
    );
    let late = fifth + HOUR + 1;
    let missed = Verdict::Skip(fifth, RunResult::Missed);
    assert_eq!(one.verdict(late, &[], &[], &Utc), missed);
    one.note(fifth, RunResult::Missed, None, late, &Utc);
    assert_eq!(one.schedule.next_at, Some(fifth + DAY_MS));
}

#[test]
fn a_clock_set_back_brings_no_time_back() {
    let due = utc(12, 4, 9, 0);
    let mut one = kept(daily(9, 0), due - HOUR);
    one.note(due, RunResult::Started, None, due + 3000, &Utc);
    for back in [1000, 3 * HOUR, DAY_MS] {
        let now = due - back;
        one.refresh(now, &Utc);
        assert_eq!(one.schedule.next_at, Some(due + DAY_MS), "{back}");
    }
}

#[test]
fn a_clock_that_ran_a_year_ahead_doesnt_hold_a_schedule() {
    let now = utc(12, 4, 8, 0);
    let far = now + 365 * DAY_MS;
    let mut one = kept(daily(9, 0), now);
    one.note(far, RunResult::Missed, None, far + 2 * HOUR, &Utc);
    assert!(one.schedule.next_at.unwrap() > far);
    one.refresh(now, &Utc);
    assert_eq!(one.schedule.next_at, Some(utc(12, 4, 9, 0)));
}

#[test]
fn the_next_time_follows_the_zone() {
    let now = utc(12, 4, 6, 0);
    let mut one = kept(daily(9, 0), now);
    for (east, hour) in [(2, 7), (-3, 12), (0, 9)] {
        one.refresh(now, &hours(east));
        assert_eq!(one.schedule.next_at, Some(utc(12, 4, hour, 0)), "{east}");
    }
    // One that has come stays, or a look a moment later would never find it.
    one.refresh(utc(12, 4, 9, 1), &Utc);
    assert_eq!(one.schedule.next_at, Some(utc(12, 4, 9, 0)));
}

/// It ran at 09:00 in New York the day before, the app was closed, and the computer is in Chicago
/// now, where it is 08:15.
#[test]
fn a_time_from_another_zone_isnt_due() {
    let (new_york, chicago) = (hours(-5), hours(-6));
    let first = utc(12, 3, 14, 0);
    let mut one = kept_in(daily(9, 0), first - HOUR, &new_york);
    one.note(first, RunResult::Started, None, first, &new_york);
    assert_eq!(one.schedule.next_at, Some(utc(12, 4, 14, 0)));
    let one = read(&written(&[one]).unwrap()).unwrap().remove(0);

    let mut there = one.clone();
    let now = utc(12, 4, 14, 15);
    there.refresh(now, &chicago);
    assert_eq!(there.verdict(now, &[], &[], &chicago), Verdict::NotDue);
    let nine = utc(12, 4, 15, 0);
    assert_eq!(there.schedule.next_at, Some(nine));
    there.refresh(now + 1000, &chicago);
    assert_eq!(there.schedule.next_at, Some(nine));
    assert_eq!(
        there.verdict(nine, &[], &[], &chicago),
        Verdict::Start(nine)
    );

    // At home it is only late.
    let mut home = one.clone();
    home.refresh(now, &new_york);
    let due = Verdict::Start(utc(12, 4, 14, 0));
    assert_eq!(home.verdict(now, &[], &[], &new_york), due);

    // In London 09:00 was five hours ago.
    let (mut east, london) = (one, Utc);
    east.refresh(now, &london);
    let missed = Verdict::Skip(utc(12, 4, 9, 0), RunResult::Missed);
    assert_eq!(east.verdict(now, &[], &[], &london), missed);
}

/// The clock shows 09:00 of that day once more after the run.
#[test]
fn a_run_isnt_made_again_further_west() {
    let (new_york, chicago) = (hours(-5), hours(-6));
    let nine = utc(12, 4, 14, 0);
    let mut one = kept_in(daily(9, 0), nine - HOUR, &new_york);
    one.note(nine, RunResult::Starting, None, nine, &new_york);
    // Its start ends in the other zone.
    assert!(one.started(nine, nine + 1000, &chicago));
    for minutes in [1, 15, 59, 61, 600] {
        let now = nine + minutes * 60_000;
        one.refresh(now, &chicago);
        assert_eq!(one.schedule.next_at, Some(utc(12, 5, 15, 0)), "{minutes}");
        assert_eq!(one.verdict(now, &[], &[], &chicago), Verdict::NotDue);
    }
}

/// An hour further east the clock has just passed the time, which no run was made for.
#[test]
fn a_time_the_clock_jumped_over_is_late() {
    let (chicago, new_york) = (hours(-6), hours(-5));
    let ran = utc(12, 3, 15, 0);
    let mut one = kept_in(daily(9, 0), ran - HOUR, &chicago);
    one.note(ran, RunResult::Started, None, ran, &chicago);
    let now = utc(12, 4, 14, 30);
    let nine = utc(12, 4, 14, 0);
    one.refresh(now, &new_york);
    assert_eq!(one.verdict(now, &[], &[], &new_york), Verdict::Start(nine));
    one.note(nine, RunResult::Started, None, now, &new_york);
    assert_eq!(one.schedule.next_at, Some(nine + DAY_MS));

    // Over the date line the next day's time can be the one it ran at.
    let (honolulu, kiritimati) = (hours(-10), hours(14));
    let ran = utc(12, 3, 19, 0);
    let mut one = kept_in(daily(9, 0), ran - HOUR, &honolulu);
    one.note(ran, RunResult::Started, None, ran, &honolulu);
    one.refresh(ran + 1000, &kiritimati);
    assert_eq!(one.schedule.next_at, Some(ran + DAY_MS));
}

/// The gap moves a time an hour on, and only there.
#[test]
fn a_time_from_a_gap_is_its_own_again_elsewhere() {
    let mut one = kept_in(daily(2, 30), utc(3, 28, 12, 0), &SUMMERS);
    assert_eq!(one.schedule.next_at, Some(utc(3, 29, 1, 30)));
    one.refresh(utc(3, 29, 1, 31), &Utc);
    assert_eq!(one.schedule.next_at, Some(utc(3, 29, 2, 30)));
    // A moment that was picked stays one.
    let at = utc(12, 4, 9, 0);
    let mut once = kept_in(When::Once { at }, at - HOUR, &hours(-5));
    once.refresh(at + 1000, &hours(3));
    assert_eq!(once.schedule.next_at, Some(at));
}

/// What a version before this one wrote.
#[test]
fn a_time_without_a_zone_stays() {
    let due = utc(12, 4, 14, 0);
    let mut one = kept_in(daily(9, 0), due - HOUR, &hours(-5));
    (one.next_east, one.last_east) = (None, None);
    let bytes = written(&[one]).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("East"));
    let mut one = read(&bytes).unwrap().remove(0);
    one.refresh(due + 1000, &hours(-6));
    assert_eq!(one.schedule.next_at, Some(due));
}

#[test]
fn a_time_with_a_session_never_starts_again() {
    let due = utc(12, 4, 9, 0);
    let one = kept(daily(9, 0), due - 1);
    let runs = [run(due)];
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::HasRun(due));
    let late = due + 5 * HOUR;
    assert_eq!(one.verdict(late, &runs, &[], &Utc), Verdict::HasRun(due));
    let runs = [of_another(run(due))];
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::Start(due));
}

#[test]
fn its_last_run_holds_the_next_back() {
    let due = utc(12, 4, 9, 0);
    let one = kept(daily(9, 0), due - 1);
    let busy = Verdict::Skip(due, RunResult::Busy);
    let works = Run {
        works: true,
        ..run(1)
    };
    let asks = Run {
        asks: true,
        ..run(1)
    };
    for run in [works.clone(), asks] {
        assert_eq!(one.verdict(due, &[run], &[], &Utc), busy);
    }
    let runs = [run(1), of_another(works)];
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::Start(due));
}

#[test]
fn five_runs_nobody_looked_at_are_enough() {
    let due = utc(12, 4, 9, 0);
    let one = kept(daily(9, 0), due - 1);
    let unseen = |due| Run {
        is_unseen: true,
        ..run(due)
    };
    let mut runs: Vec<Run> = (1..=4).map(unseen).collect();
    runs.push(of_another(unseen(5)));
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::Start(due));
    runs.push(unseen(6));
    assert_eq!(
        one.verdict(due, &runs, &[], &Utc),
        Verdict::Skip(due, RunResult::Waiting)
    );
}

#[test]
fn three_sessions_of_all_schedules_work_at_once() {
    let due = utc(12, 4, 9, 0);
    let one = kept(daily(9, 0), due - 1);
    let works = of_another(Run {
        works: true,
        ..run(1)
    });
    let asks = of_another(Run {
        asks: true,
        ..run(1)
    });
    let runs = [works.clone(), works.clone(), asks.clone(), asks];
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::Start(due));
    let starting = ["third".to_string()];
    let later = one.verdict(due, &runs, &starting, &Utc);
    assert_eq!(later, Verdict::Later);
    let runs = [works.clone(), works.clone(), works];
    assert_eq!(one.verdict(due, &runs, &[], &Utc), Verdict::Later);
    let missed = Verdict::Skip(due, RunResult::Missed);
    assert_eq!(one.verdict(due + HOUR + 1, &runs, &[], &Utc), missed);
}

#[test]
fn a_run_the_user_asks_for_takes_no_time_from_the_schedule() {
    let due = utc(12, 4, 9, 0);
    let mut one = kept(daily(9, 0), due - HOUR);
    assert_eq!(one.asked(due - 5000), due - 5000);
    one.note(due, RunResult::Started, None, due, &Utc);
    // The clock went back over the last run: its time is still spent afterwards.
    let asked = one.asked(due - 5000);
    assert_eq!(asked, due + 1);
    one.note(asked, RunResult::Started, None, due - 5000, &Utc);
    assert_eq!(one.schedule.next_at, Some(due + DAY_MS));

    let mut once = kept(When::Once { at: due }, due - HOUR);
    let asked = once.asked(due - HOUR);
    once.failed(asked, "no".into(), true, due - HOUR, &Utc);
    assert_eq!(once.schedule.next_at, Some(due), "its own time is to come");
}

// ------------------------------------------------------------------ how its runs went

#[test]
fn three_failed_runs_in_a_row_pause_it() {
    let now = utc(12, 4, 9, 0);
    let ended = |due, outcome| Run {
        outcome: Some(outcome),
        ..run(due)
    };
    let mut one = kept(daily(9, 0), now);
    let mut runs = vec![ended(1, Outcome::Failed), ended(2, Outcome::Failed)];
    one.judge(now, &runs);
    one.judge(now, &runs);
    assert_eq!(one.schedule.failures, 2, "each is counted once");
    runs.push(ended(3, Outcome::Stopped));
    one.judge(now, &runs);
    assert_eq!((one.schedule.failures, one.schedule.paused), (2, None));
    let mut good = one.clone();
    let done = [ended(4, Outcome::Done)];
    good.judge(now, &done);
    assert_eq!(good.schedule.failures, 0);

    one.failed(now, "No CLI".into(), true, now, &Utc);
    assert_eq!(one.schedule.paused, Some(SchedulePause::Failed));
    assert_eq!((one.schedule.next_at, one.is_due(i64::MAX)), (None, false));
    assert_eq!(last(&one), (now, RunResult::Failed));
    one.resume(now, &Utc).unwrap();
    assert_eq!(one.schedule.failures, 0);
    assert_eq!(one.schedule.next_at, Some(now + DAY_MS));
}

#[test]
fn a_start_that_was_cut_off_is_lost_and_says_so() {
    let due = utc(12, 4, 9, 0);
    let mut one = kept(daily(9, 0), due - 1);
    one.note(due, RunResult::Starting, None, due, &Utc);
    let mut began = one.clone();
    assert!(began.settle(due, &[run(due)], &Utc));
    assert_eq!(last(&began), (due, RunResult::Started));

    let cut_off = Run {
        began: false,
        ..run(due)
    };
    for runs in [vec![], vec![cut_off]] {
        let mut lost = one.clone();
        assert!(lost.settle(due, &runs, &Utc));
        assert_eq!(last(&lost), (due, RunResult::Failed));
        let why = lost.schedule.last.unwrap().why.unwrap();
        assert_eq!(
            why,
            "GitDesktop closed, or couldn't save, while it was starting."
        );
        assert_eq!(lost.schedule.next_at, Some(due + DAY_MS));
        assert_eq!(lost.schedule.failures, 0, "that was not its fault");
    }
}

#[test]
fn one_for_once_goes_with_its_session_and_stays_without() {
    let due = utc(12, 4, 9, 0);
    let mut one = kept(When::Once { at: due }, due - 1);
    one.note(due, RunResult::Starting, None, due, &Utc);
    assert!(!one.clone().settle(due, &[run(due)], &Utc));
    assert!(!one.clone().started(due, due, &Utc));
    assert!(one.settle(due, &[], &Utc));
    assert_eq!(one.schedule.next_at, None);
    one.pause();
    let refused = one.resume(due, &Utc).unwrap_err().to_string();
    assert!(refused.contains("has passed"), "{refused}");
    assert_eq!(one.schedule.paused, Some(SchedulePause::User));
}

// ------------------------------------------------------------------ what may be scheduled

#[test]
fn what_cant_be_scheduled_is_refused() {
    let once = json!({ "type": "once", "at": 10 });
    let words = |more: Value| {
        let mut prompt = json!({ "text": "x", "attachments": [], "comments": [], "context": [] });
        for (field, value) in more.as_object().unwrap() {
            prompt[field] = value.clone();
        }
        json!({ "prompt": prompt })
    };
    let file = json!([{ "id": "f", "name": "a", "mime": "a/b", "bytes": 1 }]);
    let block = json!([{ "type": "quote", "title": "t", "body": "b" }]);
    let link = json!([{ "type": "issue", "title": "t" }]);
    for (change, expected) in [
        (
            json!({ "workspace": { "mode": "checkout" } }),
            "current checkout",
        ),
        (
            json!({ "workspace": { "mode": "none" } }),
            "current checkout",
        ),
        (
            json!({ "access": "plan", "workspace": { "mode": "checkout" } }),
            "current checkout",
        ),
        (words(json!({ "attachments": file })), "only words"),
        (words(json!({ "context": block })), "only words"),
        (json!({ "links": link }), "only words"),
        (words(json!({ "text": " \n" })), "do first"),
        (json!({ "groupId": "g" }), "one agent"),
        (json!({ "goal": true }), "goal can't"),
        (json!({ "permission": "sudo" }), "doesn't know"),
        (json!({ "access": "admin" }), "doesn't know"),
        (json!({ "agent": "other" }), "doesn't know"),
        (json!({ "isolation": "none" }), "doesn't know"),
        (json!({ "researchStyle": "x" }), "doesn't know"),
    ] {
        let when = serde_json::from_value(once.clone()).unwrap();
        let input = input(change.clone());
        let refused = checked(NewSchedule { input, when }, 1).unwrap_err();
        assert!(
            refused.to_string().contains(expected),
            "{change}: {refused}"
        );
    }
    for (when, expected) in [
        (once.clone(), "hasn't passed"),
        (
            json!({ "type": "weekly", "days": [], "minute": 1 }),
            "at least",
        ),
        (
            json!({ "type": "weekly", "days": [0], "minute": 1 }),
            "at least",
        ),
        (
            json!({ "type": "weekly", "days": [8], "minute": 1 }),
            "at least",
        ),
        (
            json!({ "type": "weekly", "days": [1], "minute": 1440 }),
            "at least",
        ),
        (json!({ "type": "hourly" }), "doesn't know"),
    ] {
        let new = NewSchedule {
            input: input(json!({})),
            when: serde_json::from_value(when.clone()).unwrap(),
        };
        let refused = checked(new, 10).unwrap_err().to_string();
        assert!(refused.contains(expected), "{when}: {refused}");
    }
    let new = NewSchedule {
        input: input(json!({ "draftId": "d" })),
        when: When::Weekly {
            days: vec![5, 1, 5],
            minute: 1439,
        },
    };
    let good = checked(new, 10).unwrap();
    assert_eq!(good.input.draft_id, None);
    assert!(matches!(good.when, When::Weekly { days, .. } if days == [1, 5]));
    for workspace in ["none", "worktree"] {
        let workspace = json!({ "mode": workspace, "from": "main" });
        let read_only = json!({ "access": "plan", "workspace": workspace });
        may_run(&input(read_only)).unwrap();
    }
}

// ------------------------------------------------------------------ the file

#[test]
fn a_file_is_read_whole_or_not_at_all() {
    let mut one = kept(daily(9, 0), 5);
    one.failed(7, "w".into(), true, 9, &Utc);
    one.judged = Some(3);
    let mut other = kept(When::Once { at: 90 }, 5);
    other.schedule.id = "d".into();
    other.pause();
    let all = vec![one, other];
    let bytes = written(&all).unwrap();
    assert_eq!(read(&bytes).as_deref(), Some(&all[..]));

    let file: Value = serde_json::from_slice(&bytes).unwrap();
    let changed = |change: &dyn Fn(&mut Value)| {
        let mut file = file.clone();
        change(&mut file);
        read(file.to_string().as_bytes())
    };
    assert!(changed(&|_| {}).is_some());
    let newer: [&dyn Fn(&mut Value); 9] = [
        &|file| file["v"] = json!(2),
        &|file| file["more"] = json!(1),
        &|file| file["schedules"][0]["more"] = json!(1),
        &|file| file["schedules"][0]["when"] = json!({ "type": "hourly", "every": 2 }),
        &|file| file["schedules"][0]["input"]["permission"] = json!("sudo"),
        &|file| file["schedules"][0]["input"]["links"] = json!([{ "type": "x", "a": 1 }]),
        &|file| file["schedules"][0]["id"] = json!("d"),
        &|file| file["schedules"][0]["id"] = json!("../d"),
        &|file| file["schedules"] = json!({}),
    ];
    for (n, change) in newer.iter().enumerate() {
        assert!(changed(change).is_none(), "{n}");
    }
    for damaged in ["", "null", "[]", "{}", &file.to_string()[1..]] {
        assert!(read(damaged.as_bytes()).is_none(), "{damaged}");
    }
}

/// A file as version 1 writes it, with every optional part. It stays as it is: whoever changes
/// a shape has to read what is on people's disks.
const VERSION_1: &str = r#"{
  "v": 1,
  "schedules": [
    {
      "id": "0b3f",
      "createdAt": 1796371200000,
      "input": {
        "repoPath": "C:/repos/shop",
        "prompt": {
          "text": "Look for new TODOs",
          "attachments": [{ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 9 }],
          "comments": [],
          "context": [{ "type": "issue", "title": "t", "body": "b", "ref": "7" }]
        },
        "access": "research",
        "permission": "editFreely",
        "researchStyle": "deep",
        "agent": "claude",
        "model": "opus",
        "effort": "high",
        "isolation": "host",
        "workspace": { "mode": "worktree", "from": "main" },
        "mcpServers": ["docs"],
        "links": [{ "type": "issue", "ref": "7", "title": "t" }],
        "groupId": "g",
        "draftId": "d",
        "goal": true
      },
      "when": { "type": "weekly", "days": [1, 5], "minute": 540 },
      "nextAt": 1796374800000,
      "paused": "failed",
      "last": { "due": 1796288400000, "result": "failed", "why": "No CLI" },
      "failures": 3,
      "judged": 1796202000000
    },
    {
      "id": "0b40",
      "createdAt": 1796371200000,
      "input": {
        "repoPath": "/r",
        "prompt": { "text": "x", "attachments": [], "comments": [], "context": [] },
        "access": "plan",
        "permission": "askAll",
        "agent": "codex",
        "model": "",
        "effort": "",
        "isolation": "container",
        "workspace": { "mode": "none" },
        "mcpServers": null,
        "links": []
      },
      "when": { "type": "once", "at": 1796374800000 },
      "failures": 0
    }
  ]
}"#;

#[test]
fn a_file_of_version_1_is_read() {
    let all = read(VERSION_1.as_bytes()).expect("unreadable");
    let raw: Value = serde_json::from_str(VERSION_1).unwrap();
    let again: Value = serde_json::from_slice(&written(&all).unwrap()).unwrap();
    assert_eq!(again, raw);
}

#[test]
fn what_a_file_doesnt_have_is_no_reason_to_refuse_it() {
    let mut older: Value = serde_json::from_str(VERSION_1).unwrap();
    let input = older["schedules"][1]["input"].as_object_mut().unwrap();
    input.remove("mcpServers").unwrap();
    let all = read(older.to_string().as_bytes()).expect("unreadable");
    assert_eq!(all[1].schedule.input.mcp_servers, None);
}

#[test]
fn a_time_waits_while_the_schedules_own_start_goes_on() {
    let due = utc(12, 4, 9, 0);
    let mut one = kept(daily(9, 0), due - HOUR);
    one.note(due - 5000, RunResult::Starting, None, due - 5000, &Utc);
    // Its session can work already before that is on record.
    let works = Run {
        works: true,
        ..run(due - 5000)
    };
    for (runs, starting) in [(vec![], vec!["c".to_string()]), (vec![works], vec![])] {
        assert!(one.is_busy(&runs));
        for now in [due, due + HOUR + 1] {
            let verdict = one.verdict(now, &runs, &starting, &Utc);
            assert_eq!(verdict, Verdict::Later);
        }
    }
}
