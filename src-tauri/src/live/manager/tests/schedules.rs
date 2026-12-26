//! What is scheduled, from the look at the clock to the session. The times themselves are
//! `schedule/tests.rs`'s.

use super::*;
use crate::live::contract::{Link, NewSchedule, Permission, ScheduleOp, Trigger};

/// 09:00 of Friday, 4 December 2026, in the test's zone.
const NINE: i64 = 1_796_374_800_000;
const SECOND: i64 = 1000;
const HOUR: i64 = 3600 * SECOND;
const DAY: i64 = 24 * HOUR;

fn every_day() -> Value {
    json!({ "type": "weekly", "days": [1, 2, 3, 4, 5, 6, 7], "minute": 540 })
}

fn new_schedule(rig: &Rig, change: Value, when: Value) -> NewSchedule {
    NewSchedule {
        input: rig.input(change),
        when: serde_json::from_value(when).unwrap(),
    }
}

/// Made an hour before its first time, without a page.
async fn scheduled(rig: &Rig, change: Value, when: Value) -> String {
    set_clock(rig, NINE - HOUR);
    let new = new_schedule(rig, change, when);
    guarded("the schedule", rig.manager.schedule(new))
        .await
        .unwrap()
}

fn set_clock(rig: &Rig, now: i64) {
    rig.host.world(|world| world.now = now);
}

async fn look_at(rig: &Rig, now: i64) {
    set_clock(rig, now);
    guarded("the look", rig.manager.look_at_schedules()).await;
}

async fn until(rig: &Rig, what: &str, is_so: impl Fn(&World) -> bool) {
    rig.until(what, is_so).await;
}

fn file_of(rig: &Rig) -> PathBuf {
    rig.root.path().join("schedules").join("schedules.json")
}

/// The schedule as the file has it. `Null` = it isn't there.
fn kept(rig: &Rig, id: &str) -> Value {
    let file: Value = serde_json::from_slice(&std::fs::read(file_of(rig)).unwrap()).unwrap();
    let all = file["schedules"].as_array().unwrap();
    all.iter()
        .find(|one| one["id"] == id)
        .cloned()
        .unwrap_or_default()
}

fn last(rig: &Rig, id: &str) -> (i64, String) {
    let last = kept(rig, id)["last"].clone();
    let result = last["result"].as_str().unwrap_or("none").to_string();
    (last["due"].as_i64().unwrap_or(0), result)
}

fn is(due: i64, result: &str) -> (i64, String) {
    (due, result.to_string())
}

/// The sessions there are, as their logs say, the oldest run first.
fn runs(rig: &Rig) -> Vec<LoadedSession> {
    let Ok(all) = std::fs::read_dir(rig.root.path().join("sessions")) else {
        return Vec::new();
    };
    let all = all.filter_map(|one| load(&one.unwrap().path()).unwrap());
    let mut all: Vec<_> = all.collect();
    all.sort_by_key(|one| one.record.created_at);
    all
}

fn due_of(run: &LoadedSession) -> i64 {
    match run.record.links[..] {
        [Link::Schedule { due, .. }] => due,
        ref other => panic!("{other:?}"),
    }
}

/// Ends the turn of a session, and waits until its row says so.
async fn ends(rig: &Rig, id: &str, outcome: &str) {
    let script = rig.host.script(id).await;
    script.called("startTurn", 1).await;
    let end = json!({ "kind": "turnDone", "outcome": outcome, "heldSteers": [] });
    script.emit(driver(end)).await;
    let ended = rig.manager.list().until(|list| {
        let row = list.standing(id)?.summary;
        (row.phase == Phase::Idle && row.last.is_some()).then_some(())
    });
    guarded("the end of the turn", ended).await;
}

async fn read_all(rig: &Rig) {
    for run in runs(rig) {
        let seen = serde_json::from_value(json!({ "seenSeq": 1_000_000 })).unwrap();
        rig.manager.configure(&run.record.id, seen).await.unwrap();
    }
}

async fn change(rig: &Rig, id: &str, op: ScheduleOp) -> AppResult<()> {
    guarded("the change", rig.manager.change_schedule(id, op)).await
}

// ------------------------------------------------------------------ a run

#[tokio::test]
async fn a_schedule_starts_a_session_at_its_time() {
    let rig = Rig::new().await;
    let id = scheduled(&rig, json!({ "permission": "askAll" }), every_day()).await;
    // Nothing looks at them before the first watch.
    rig.host.0.schedule_looks.add_permits(1);
    set_clock(&rig, NINE);
    tokio::task::yield_now().await;
    assert_eq!(rig.host.0.schedule_looks.available_permits(), 1);
    rig.watch().await;
    let first = rig.page.schedules.lock().unwrap()[0].clone();
    assert_eq!(first["schedules"][0]["nextAt"], NINE);
    assert_eq!(first["unreadable"], false);

    let started = |events: &[Value]| {
        let last = &events.last()?["schedules"][0]["last"];
        (last["result"] == "started").then_some(())
    };
    let mut changes = rig.page.changed.subscribe();
    guarded("its run", async {
        while started(&rig.page.schedules.lock().unwrap()).is_none() {
            changes.changed().await.unwrap();
        }
    })
    .await;
    let all = runs(&rig);
    let run = &all[0];
    assert_eq!((all.len(), due_of(run)), (1, NINE));
    assert_eq!(run.record.permission, Permission::AskAll);
    assert_eq!(run.turns[0].trigger, Trigger::Schedule);
    assert_eq!(run.turns[0].prompt.text, "Do it\nplease");
    assert_eq!(run.record.workspace.mode, WorkspaceMode::Worktree);
    assert_eq!(kept(&rig, &id)["nextAt"], NINE + DAY);
    // The page saw it begin, too.
    let told = rig.page.schedules.lock().unwrap().clone();
    let results: Vec<_> = told
        .iter()
        .map(|event| event["schedules"][0]["last"]["result"].clone())
        .collect();
    assert_eq!(results, [json!(null), json!("starting"), json!("started")]);

    // The same time never again: not at the next look, nor with the clock set back over it.
    for now in [NINE + 9 * SECOND, NINE - 4 * SECOND, NINE + 20 * SECOND] {
        look_at(&rig, now).await;
    }
    assert_eq!(runs(&rig).len(), 1);
}

/// Both have read the file and found the run due before either claims it.
#[tokio::test]
async fn two_windows_start_one_session() {
    let one = Rig::plain();
    let id = scheduled(&one, plan(), every_day()).await;
    let two = one.another();
    let mut looks = JoinSet::new();
    let mut gates = Vec::new();
    for rig in [&one, &two] {
        let (ai, preview) = (Arc::new(Semaphore::new(0)), Arc::new(Semaphore::new(0)));
        rig.host.world(|world| {
            world.now = NINE;
            world.previewed = 0;
            world.ai_gate = Some(Arc::clone(&ai));
            world.preview_gate = Some(Arc::clone(&preview));
        });
        gates.push((ai, preview));
        let manager = rig.manager.clone();
        looks.spawn(async move { manager.look_at_schedules().await });
    }
    for rig in [&one, &two] {
        until(rig, "its first read", |world| world.asked_ai == 1).await;
    }
    for (ai, _) in &gates {
        ai.add_permits(9);
    }
    // The one that came second is done while the first still makes its session.
    guarded("the second window", looks.join_next()).await;
    assert_eq!(last(&one, &id), is(NINE, "starting"));
    let previewed = || [&one, &two].map(|rig| rig.host.world(|world| world.previewed));
    assert_eq!(previewed().iter().sum::<usize>(), 1);
    for (_, preview) in &gates {
        preview.add_permits(9);
    }
    guarded("the first window", looks.join_next()).await;
    assert_eq!(runs(&one).len(), 1);
    assert_eq!(last(&one, &id), is(NINE, "started"));
    look_at(&two, NINE + 1).await;
    assert_eq!(runs(&one).len(), 1);
}

// ------------------------------------------------------------------ a crash

/// Looks until the lock of a dropped start is free: a child another test forks can keep one
/// alive for an instant.
async fn settled(rig: &Rig, id: &str, now: i64) {
    guarded("the end of the lost start", async {
        loop {
            rig.manager.look_at_schedules().await;
            if last(rig, id).1 != "starting" {
                return;
            }
            set_clock(rig, now);
        }
    })
    .await;
}

#[tokio::test]
async fn a_crash_after_the_claim_loses_the_run_and_says_so() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.previewed = 0;
        world.preview_gate = Some(Arc::clone(&gate));
        world.now = NINE;
    });
    let manager = rig.manager.clone();
    let starts = tokio::spawn(async move { manager.look_at_schedules().await });
    until(&rig, "the start", |world| world.previewed == 1).await;

    // While it goes on, another window leaves it alone.
    let other = rig.another();
    look_at(&other, NINE + 1).await;
    assert_eq!(last(&other, &id), is(NINE, "starting"));
    let refused = why(change(&other, &id, ScheduleOp::RunNow).await);
    assert!(refused.contains("still going"), "{refused}");

    starts.abort();
    assert!(starts.await.is_err_and(|e| e.is_cancelled()));
    set_clock(&other, NINE + 20);
    settled(&other, &id, NINE + 20).await;
    let now = kept(&other, &id);
    assert_eq!(last(&other, &id), is(NINE, "failed"));
    assert_eq!(
        now["last"]["why"],
        "GitDesktop closed, or couldn't save, while it was starting."
    );
    assert_eq!(
        (&now["nextAt"], &now["failures"]),
        (&json!(NINE + DAY), &json!(0))
    );
    look_at(&other, NINE + HOUR).await;
    assert!(runs(&other).is_empty());
    // It isn't held up by what was lost.
    change(&other, &id, ScheduleOp::RunNow).await.unwrap();
    assert_eq!(runs(&other).len(), 1);
}

#[tokio::test]
async fn a_crash_after_the_start_starts_nothing_again() {
    for (when, stays) in [
        (every_day(), true),
        (json!({ "type": "once", "at": NINE }), false),
    ] {
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), when).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.previewed = 0;
            world.preview_gate = Some(Arc::clone(&gate));
            world.now = NINE;
        });
        let manager = rig.manager.clone();
        let starts = tokio::spawn(async move { manager.look_at_schedules().await });
        until(&rig, "the start", |world| world.previewed == 1).await;
        // With the file held it can't note that the session is there.
        let folder = rig.root.path().join("schedules");
        let held = DriverLock::acquire(&folder).await.unwrap().unwrap();
        gate.add_permits(9);
        guarded("the session", async {
            while runs(&rig).first().is_none_or(|run| run.turns.is_empty()) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        starts.abort();
        let _ = starts.await;
        drop(held);
        rig.shut_down().await;
        assert_eq!(last(&rig, &id), is(NINE, "starting"));

        let next = rig.another();
        set_clock(&next, NINE + 20);
        guarded("the word on it", async {
            while kept(&next, &id)["last"]["result"] == "starting" {
                next.manager.look_at_schedules().await;
            }
        })
        .await;
        match stays {
            true => assert_eq!(last(&next, &id), is(NINE, "started")),
            false => assert_eq!(kept(&next, &id), Value::Null),
        }
        look_at(&next, NINE + HOUR).await;
        assert_eq!(runs(&next).len(), 1);
    }
}

#[tokio::test]
async fn a_claim_that_cant_be_written_starts_nothing() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let before = std::fs::read(file_of(&rig)).unwrap();
    let in_the_way = file_of(&rig).with_extension("tmp");
    std::fs::create_dir(&in_the_way).unwrap();
    look_at(&rig, NINE).await;
    assert!(change(&rig, &id, ScheduleOp::RunNow).await.is_err());
    assert!(runs(&rig).is_empty());
    assert_eq!(std::fs::read(file_of(&rig)).unwrap(), before);
    std::fs::remove_dir(&in_the_way).unwrap();
    look_at(&rig, NINE + SECOND).await;
    assert_eq!(runs(&rig).len(), 1);
}

// ------------------------------------------------------------------ times that passed

#[tokio::test]
async fn what_passed_while_the_app_was_closed_is_skipped() {
    let rig = Rig::plain();
    let daily = scheduled(&rig, plan(), every_day()).await;
    let once = scheduled(&rig, plan(), json!({ "type": "once", "at": NINE })).await;
    rig.shut_down().await;
    let next = rig.another();
    // Five days on, an hour and more after the last of the times.
    let now = NINE + 4 * DAY + HOUR + SECOND;
    look_at(&next, now).await;
    assert_eq!(last(&next, &daily), is(NINE + 4 * DAY, "missed"));
    assert_eq!(kept(&next, &daily)["nextAt"], NINE + 5 * DAY);
    assert_eq!(last(&next, &once), is(NINE, "missed"));
    assert_eq!(kept(&next, &once)["nextAt"], Value::Null);
    look_at(&next, now + SECOND).await;
    assert!(runs(&next).is_empty());

    change(&next, &once, ScheduleOp::RunNow).await.unwrap();
    assert_eq!(runs(&next).len(), 1);
    assert_eq!(kept(&next, &once), Value::Null, "it was for once");
}

#[tokio::test]
async fn nothing_starts_while_ai_is_hidden() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    rig.host.world(|world| world.hides_ai = true);
    look_at(&rig, NINE).await;
    assert!(change(&rig, &id, ScheduleOp::RunNow).await.is_err());
    assert!(runs(&rig).is_empty());
    assert_eq!(last(&rig, &id).1, "none");
    rig.host.world(|world| world.hides_ai = false);
    look_at(&rig, NINE + HOUR + SECOND).await;
    assert!(runs(&rig).is_empty());
    assert_eq!(last(&rig, &id), is(NINE, "missed"));
}

const MARKED: &str = r#"{"settings":{"hideAi":false},"unchecked":true}"#;

/// Puts settings.json and a kept copy beside it as given, for the app to read.
fn set_settings(rig: &Rig, text: Option<&str>, kept: Option<&str>) {
    let file = rig.root.path().join("settings.json");
    for (path, text) in [
        (&file, text),
        (&rig.root.path().join("settings.json.damaged"), kept),
    ] {
        match text {
            Some(text) => std::fs::write(path, text).unwrap(),
            None if path.exists() => std::fs::remove_file(path).unwrap(),
            None => {}
        }
    }
    rig.host.world(|world| world.settings_file = Some(file));
}

/// Marked, or missing beside a kept copy: AI reads as shown then, also for who had hidden it.
#[tokio::test]
async fn nothing_starts_by_itself_while_the_settings_are_lost() {
    for (text, copy) in [
        (Some(MARKED), None),
        (Some(r#"{"unchecked":true}"#), None),
        (None, Some("{ cut")),
    ] {
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), every_day()).await;
        let before = std::fs::read(file_of(&rig)).unwrap();
        set_settings(&rig, text, copy);
        rig.host.shows_ai().await.unwrap();
        look_at(&rig, NINE).await;
        assert!(runs(&rig).is_empty(), "{text:?}");
        assert_eq!(std::fs::read(file_of(&rig)).unwrap(), before, "{text:?}");
        // The copy stays, and the file is the user's again.
        set_settings(&rig, Some(r#"{"settings":{}}"#), copy);
        look_at(&rig, NINE + SECOND).await;
        assert_eq!(due_of(&runs(&rig)[0]), NINE, "{text:?}");
        assert_eq!(last(&rig, &id), is(NINE, "started"));
    }
}

#[tokio::test]
async fn a_time_that_passed_while_the_settings_were_lost_is_missed() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    set_settings(&rig, Some(MARKED), None);
    look_at(&rig, NINE).await;
    set_settings(&rig, Some("{}"), None);
    look_at(&rig, NINE + HOUR + SECOND).await;
    assert!(runs(&rig).is_empty());
    assert_eq!(last(&rig, &id), is(NINE, "missed"));
}

#[tokio::test]
async fn a_run_the_user_asks_for_starts_while_the_settings_are_lost() {
    for (text, copy) in [(Some(MARKED), None), (None, Some("{ cut"))] {
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), every_day()).await;
        set_settings(&rig, text, copy);
        change(&rig, &id, ScheduleOp::RunNow).await.unwrap();
        assert_eq!(runs(&rig).len(), 1, "{text:?}");
    }
}

#[tokio::test]
async fn which_settings_file_lets_a_schedule_start() {
    for (text, copy, starts) in [
        // As on a new install, and beside a name that was reserved and never used.
        (None, None, true),
        (None, Some(""), true),
        (Some("{}"), None, true),
        (Some(r#"{"unchecked":"true"}"#), None, true),
        (Some(r#"{"settings":{"hideAi":true}}"#), None, false),
        (Some("{ cut"), None, false),
    ] {
        let rig = Rig::plain();
        scheduled(&rig, plan(), every_day()).await;
        set_settings(&rig, text, copy);
        look_at(&rig, NINE).await;
        assert_eq!(runs(&rig).len(), usize::from(starts), "{text:?} {copy:?}");
    }
}

/// The tests' host answers for itself, so this reads the app's own.
#[test]
fn the_app_reads_the_chosen_settings_for_its_schedules() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const HOST: &str = "schedules_may_start(mcp_resolve::read_chosen_settings().await)";
    const READ: &str = "chosen_at(&settings_path()?).await";
    let host = include_str!("../host.rs");
    let resolve = include_str!("../../mcp_resolve.rs");
    for (file, source, name, body, other) in [
        (
            "host.rs",
            host,
            "starts_schedules",
            HOST,
            "ai_is_shown(mcp_resolve::read_settings().await).is_ok()",
        ),
        (
            "mcp_resolve.rs",
            resolve,
            "read_chosen_settings",
            READ,
            "settings_at(&settings_path()?).await.map(Some)",
        ),
    ] {
        let check = |scan: &Scan| {
            let stmts = scan.stmts();
            let is_body = stmts.len() == 1 && stmts.expect_one().is(body);
            first_failing(&[(is_body, body)])
        };
        let scan = Scan::of_fn(file, source, name);
        assert_eq!(check(&scan), Ok(()));
        let mutant = open_text(&scan).replace(body, other);
        flips(&check, &scan, &mutant, "the settings as they are", body);
    }
}

/// Hidden, deleted or paused after the look found it due.
#[tokio::test]
async fn the_last_word_before_the_claim_counts() {
    for what in ["hide", "delete", "pause"] {
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), every_day()).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.now = NINE;
            world.ai_gate = Some(Arc::clone(&gate));
        });
        let manager = rig.manager.clone();
        let look = tokio::spawn(async move { manager.look_at_schedules().await });
        until(&rig, "the look", |world| world.asked_ai == 1).await;
        let other = rig.another();
        match what {
            "hide" => rig.host.world(|world| world.hides_ai = true),
            "delete" => change(&other, &id, ScheduleOp::Delete).await.unwrap(),
            _ => change(&other, &id, ScheduleOp::Pause).await.unwrap(),
        }
        gate.add_permits(9);
        guarded("the look", look).await.unwrap();
        assert!(runs(&rig).is_empty(), "{what}");
    }
}

#[tokio::test]
async fn a_paused_schedule_starts_again_where_it_is_resumed() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    change(&rig, &id, ScheduleOp::Pause).await.unwrap();
    assert_eq!(kept(&rig, &id)["paused"], "user");
    look_at(&rig, NINE).await;
    assert!(runs(&rig).is_empty());
    // A time that passed meanwhile isn't caught up, however short ago it was.
    set_clock(&rig, NINE + SECOND);
    change(&rig, &id, ScheduleOp::Resume).await.unwrap();
    look_at(&rig, NINE + 2 * SECOND).await;
    assert!(runs(&rig).is_empty());
    look_at(&rig, NINE + DAY).await;
    assert_eq!(due_of(&runs(&rig)[0]), NINE + DAY);
}

// ------------------------------------------------------------------ the bounds

#[tokio::test]
async fn ten_that_are_due_at_once_start_three_at_a_time() {
    let rig = Rig::plain();
    for _ in 0..10 {
        scheduled(&rig, plan(), every_day()).await;
    }
    look_at(&rig, NINE + SECOND).await;
    assert_eq!(runs(&rig).len(), 3);
    look_at(&rig, NINE + 2 * SECOND).await;
    let first = runs(&rig);
    assert_eq!(first.len(), 3);
    ends(&rig, &first[0].record.id, "done").await;
    look_at(&rig, NINE + 3 * SECOND).await;
    assert_eq!(runs(&rig).len(), 4);
    // Those whose hour is over don't come later either.
    ends(&rig, &first[1].record.id, "done").await;
    look_at(&rig, NINE + HOUR + SECOND).await;
    assert_eq!(runs(&rig).len(), 4);
    let file: Value = serde_json::from_slice(&std::fs::read(file_of(&rig)).unwrap()).unwrap();
    let all = file["schedules"].as_array().unwrap();
    let missed = all.iter().filter(|one| one["last"]["result"] == "missed");
    assert_eq!(missed.count(), 6);
}

/// Another window's sessions are in their folders before their first message is.
#[tokio::test]
async fn starts_of_another_window_count_before_they_work() {
    let rig = Rig::plain();
    let mut held = Vec::new();
    let mut others = Vec::new();
    for n in 0..3 {
        let id = scheduled(&rig, plan(), every_day()).await;
        let session = rig.dir(&format!("s{n}"));
        let links = json!([{ "type": "schedule", "scheduleId": id, "due": NINE }]);
        write_session(&session, json!({ "links": links }), &[]);
        let own = rig.root.path().join("schedules/starting").join(&id);
        std::fs::create_dir_all(&own).unwrap();
        for folder in [session, own] {
            held.push(DriverLock::acquire(&folder).await.unwrap().unwrap());
        }
        others.push(id);
    }
    let mut file: Value = serde_json::from_slice(&std::fs::read(file_of(&rig)).unwrap()).unwrap();
    for one in file["schedules"].as_array_mut().unwrap() {
        one["last"] = json!({ "due": NINE, "result": "starting" });
        one["nextAt"] = json!(NINE + DAY);
    }
    std::fs::write(file_of(&rig), file.to_string()).unwrap();
    let id = scheduled(&rig, plan(), every_day()).await;
    look_at(&rig, NINE + SECOND).await;
    assert_eq!(runs(&rig).len(), 3);
    assert_eq!(last(&rig, &id).1, "none", "it waits within its hour");
    assert_eq!(last(&rig, &others[0]), is(NINE, "starting"));
}

/// Nobody answers for the user, and nothing more is spent until they do.
#[tokio::test]
async fn an_open_approval_holds_the_next_run_back() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    look_at(&rig, NINE).await;
    let run = runs(&rig).remove(0).record.id;
    let script = rig.host.script(&run).await;
    script.called("startTurn", 1).await;
    let request = json!({
        "type": "approval", "id": "r", "turnId": "", "at": 1, "action": "command",
        "title": "Run this?", "why": "", "command": "rm x",
        "options": [{ "id": "yes", "effect": "allowOnce" }, { "id": "no", "effect": "decline" }],
        "takesFeedback": true,
    });
    script
        .emit(driver(json!({ "kind": "request", "request": request })))
        .await;
    let asks = rig.manager.list().until(|list| {
        let row = list.standing(&run)?.summary;
        (row.phase == Phase::Waiting && row.waiting_for.is_some()).then_some(())
    });
    guarded("the approval", asks).await;
    look_at(&rig, NINE + DAY).await;
    assert_eq!(runs(&rig).len(), 1);
    assert_eq!(last(&rig, &id), is(NINE + DAY, "busy"));
    assert!(!script.names().contains(&"reply"), "{:?}", script.names());
    let refused = why(change(&rig, &id, ScheduleOp::RunNow).await);
    assert!(refused.contains("waits for you"), "{refused}");
}

#[tokio::test]
async fn five_runs_nobody_read_hold_the_sixth() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    for day in 0..5 {
        look_at(&rig, NINE + day * DAY).await;
        let all = runs(&rig);
        assert_eq!(i64::try_from(all.len()).unwrap(), day + 1);
        ends(&rig, &all.last().unwrap().record.id, "done").await;
    }
    look_at(&rig, NINE + 5 * DAY).await;
    assert_eq!(runs(&rig).len(), 5);
    assert_eq!(last(&rig, &id), is(NINE + 5 * DAY, "waiting"));
    read_all(&rig).await;
    look_at(&rig, NINE + 6 * DAY).await;
    assert_eq!(runs(&rig).len(), 6);
}

#[tokio::test]
async fn three_runs_whose_turn_failed_pause_it() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    for day in 0..3 {
        look_at(&rig, NINE + day * DAY).await;
        assert_eq!(kept(&rig, &id)["failures"], day);
        ends(&rig, &runs(&rig).last().unwrap().record.id, "failed").await;
    }
    look_at(&rig, NINE + 3 * DAY).await;
    let now = kept(&rig, &id);
    assert_eq!(
        (&now["paused"], &now["nextAt"]),
        (&json!("failed"), &Value::Null)
    );
    assert_eq!(runs(&rig).len(), 3);
    // It still runs when somebody asks, and stays paused.
    change(&rig, &id, ScheduleOp::RunNow).await.unwrap();
    assert_eq!(runs(&rig).len(), 4);
    assert_eq!(kept(&rig, &id)["paused"], "failed");
}

// ------------------------------------------------------------------ what a start refuses

#[tokio::test]
async fn a_repository_that_is_gone_fails_and_says_so() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    std::fs::remove_dir(&rig.repo).unwrap();
    for day in 0..3 {
        look_at(&rig, NINE + day * DAY).await;
        assert_eq!(last(&rig, &id), is(NINE + day * DAY, "failed"));
    }
    let now = kept(&rig, &id);
    assert_eq!(
        now["last"]["why"],
        "This repository's folder no longer exists."
    );
    assert_eq!(now["paused"], "failed");
    assert!(runs(&rig).is_empty());
}

/// It doesn't start with another level, and least of all with a higher one.
#[tokio::test]
async fn a_level_the_agent_no_longer_has_starts_nothing() {
    let rig = Rig::new().await;
    let id = scheduled(&rig, json!({}), every_day()).await;
    rig.host.world(|world| {
        world.preview = Some(Capabilities {
            permissions: vec![Permission::AskAll, Permission::Full],
            ..fake::capabilities()
        });
    });
    look_at(&rig, NINE).await;
    let why = kept(&rig, &id)["last"]["why"].clone();
    assert!(why.as_str().unwrap().contains("edits freely"), "{why}");
    assert!(runs(&rig).is_empty());
    assert!(!rig.root.path().join("worktrees").exists());
}

#[tokio::test]
async fn a_schedule_that_couldnt_start_isnt_made() {
    let rig = Rig::plain();
    let refused = |change| {
        let new = new_schedule(&rig, change, every_day());
        async { why(rig.manager.schedule(new).await) }
    };
    let gone = refused(json!({ "repoPath": rig.root.path().join("gone") })).await;
    assert!(gone.contains("no longer exists"), "{gone}");
    let level = refused(json!({ "permission": "auto" })).await;
    assert!(level.contains("decides by itself"), "{level}");
    let here = refused(json!({ "workspace": { "mode": "checkout" } })).await;
    assert!(here.contains("current checkout"), "{here}");
    assert!(!file_of(&rig).exists());
}

// ------------------------------------------------------------------ the file

#[tokio::test]
async fn a_file_that_cant_be_read_stays_as_it_is() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let good = std::fs::read(file_of(&rig)).unwrap();
    let newer = String::from_utf8(good.clone()).unwrap();
    let newer = newer.replace("\"v\": 1", "\"v\": 2");
    assert_ne!(newer.as_bytes(), good);
    for bytes in [&good[..good.len() / 2], newer.as_bytes(), b""] {
        std::fs::write(file_of(&rig), bytes).unwrap();
        look_at(&rig, NINE).await;
        for op in [ScheduleOp::RunNow, ScheduleOp::Pause, ScheduleOp::Delete] {
            let refused = why(change(&rig, &id, op).await);
            assert!(refused.contains("couldn't be read"), "{refused}");
        }
        let new = new_schedule(&rig, plan(), every_day());
        assert!(rig.manager.schedule(new).await.is_err());
        rig.watch().await;
        let told = rig.page.schedules.lock().unwrap().last().cloned().unwrap();
        assert_eq!(
            (&told["unreadable"], &told["schedules"]),
            (&json!(true), &json!([]))
        );
        assert_eq!(std::fs::read(file_of(&rig)).unwrap(), bytes);
        assert!(runs(&rig).is_empty());
    }
    std::fs::write(file_of(&rig), &good).unwrap();
    look_at(&rig, NINE + SECOND).await;
    assert_eq!(runs(&rig).len(), 1);
}

#[tokio::test]
async fn a_window_hears_what_another_one_changed() {
    let rig = Rig::plain().watched().await;
    let none = rig.page.schedules.lock().unwrap()[0].clone();
    assert_eq!(
        none,
        json!({ "kind": "schedules", "schedules": [], "unreadable": false })
    );
    assert!(!file_of(&rig).exists(), "a look makes nothing");
    let other = rig.another();
    let id = scheduled(&other, plan(), every_day()).await;
    look_at(&rig, NINE - HOUR).await;
    look_at(&rig, NINE - HOUR).await;
    let told = rig.page.schedules.lock().unwrap().clone();
    assert_eq!(told.len(), 2, "once for each change");
    assert_eq!(told[1]["schedules"][0]["id"], id);

    let folder = rig.root.path().join("schedules");
    let held = DriverLock::acquire(&folder).await.unwrap().unwrap();
    let refused = why(change(&rig, &id, ScheduleOp::Pause).await);
    assert!(refused.contains("Another GitDesktop window"), "{refused}");
    drop(held);
    assert_eq!(kept(&rig, &id)["paused"], Value::Null);
}

// ------------------------------------------------------------------ a repository that moved

#[tokio::test]
async fn a_schedule_follows_its_repository() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let elsewhere = rig.root.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    let other = json!({ "repoPath": elsewhere, "access": "plan", "workspace": { "mode": "none" } });
    let other = scheduled(&rig, other, every_day()).await;
    let to = rig.root.path().join("moved");
    std::fs::rename(&rig.repo, &to).unwrap();
    let to = to.to_string_lossy().into_owned();
    // Another window has the file just now, so it follows before the next run.
    let folder = rig.root.path().join("schedules");
    let held = DriverLock::acquire(&folder).await.unwrap().unwrap();
    rig.manager.relocate(&rig.repo, &to).await.unwrap();
    assert_eq!(kept(&rig, &id)["input"]["repoPath"], rig.repo);
    drop(held);
    look_at(&rig, NINE).await;
    assert_eq!(kept(&rig, &id)["input"]["repoPath"], to);
    assert_eq!(kept(&rig, &other)["input"]["repoPath"], json!(elsewhere));
    let mut paths: Vec<_> = runs(&rig).into_iter().map(|r| r.record.repo_path).collect();
    paths.sort();
    assert_eq!(
        paths,
        [elsewhere.to_string_lossy().into_owned(), to.clone()]
    );

    rig.manager.relocate(&to, &rig.repo).await.unwrap();
    assert_eq!(kept(&rig, &id)["input"]["repoPath"], rig.repo, "at once");
}

/// Stops a look where it makes a session.
async fn starting(rig: &Rig) -> (Arc<Semaphore>, tokio::task::JoinHandle<()>) {
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.previewed = 0;
        world.preview_gate = Some(Arc::clone(&gate));
        world.now = NINE;
    });
    let manager = rig.manager.clone();
    let look = tokio::spawn(async move { manager.look_at_schedules().await });
    until(rig, "the start", |world| world.previewed == 1).await;
    (gate, look)
}

#[tokio::test]
async fn one_deleted_while_it_starts_stays_deleted() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let (gate, look) = starting(&rig).await;
    change(&rig.another(), &id, ScheduleOp::Delete)
        .await
        .unwrap();
    gate.add_permits(9);
    guarded("the look", look).await.unwrap();
    assert_eq!(kept(&rig, &id), Value::Null);
    assert_eq!(runs(&rig).len(), 1, "its sessions stay");
}

/// The end of the app is no failure of the schedule.
#[tokio::test]
async fn a_start_the_end_of_the_app_cut_off_doesnt_count() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let (gate, look) = starting(&rig).await;
    rig.host.world(|world| world.quit_is_over = true);
    rig.shut_down().await;
    gate.add_permits(9);
    guarded("the look", look).await.unwrap();
    let now = kept(&rig, &id);
    assert_eq!(last(&rig, &id), is(NINE, "failed"));
    assert_eq!(now["failures"], 0);
    assert!(now["last"]["why"].as_str().unwrap().contains("stopping"));
    let lock = rig.root.path().join("schedules/starting").join(&id);
    assert!(runs(&rig).is_empty() && !lock.exists());
    // Not again for that time, also when the app goes on after all.
    rig.manager.reopen();
    look_at(&rig, NINE + SECOND).await;
    assert!(runs(&rig).is_empty());
}

/// An update that didn't install takes no run from a schedule.
#[tokio::test]
async fn nothing_is_claimed_once_the_app_ends() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.now = NINE;
        world.ai_gate = Some(Arc::clone(&gate));
    });
    let manager = rig.manager.clone();
    let look = tokio::spawn(async move { manager.look_at_schedules().await });
    until(&rig, "the look", |world| world.asked_ai == 1).await;
    rig.shut_down().await;
    gate.add_permits(9);
    guarded("the look", look).await.unwrap();
    assert_eq!(last(&rig, &id).1, "none");
    rig.manager.reopen();
    look_at(&rig, NINE + SECOND).await;
    assert_eq!(due_of(&runs(&rig)[0]), NINE);
}

/// Where the next session is made, that waits.
fn gated(rig: &Rig, now: i64) -> Arc<Semaphore> {
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.previewed = 0;
        world.preview_gate = Some(Arc::clone(&gate));
        world.now = now;
    });
    gate
}

fn at_nine() -> Value {
    json!({ "type": "once", "at": NINE })
}

/// Asking the agent can take longer than what is left until the time.
#[tokio::test]
async fn a_time_that_comes_while_it_is_checked_still_runs() {
    for when in [at_nine(), every_day()] {
        let rig = Rig::plain();
        let gate = gated(&rig, NINE - 2 * SECOND);
        let (manager, new) = (rig.manager.clone(), new_schedule(&rig, plan(), when));
        let made = tokio::spawn(async move { manager.schedule(new).await });
        until(&rig, "the check", |world| world.previewed == 1).await;
        set_clock(&rig, NINE + 3 * SECOND);
        gate.add_permits(9);
        let id = guarded("the schedule", made).await.unwrap().unwrap();
        assert_eq!(kept(&rig, &id)["nextAt"], NINE);
        look_at(&rig, NINE + 9 * SECOND).await;
        assert_eq!(due_of(&runs(&rig)[0]), NINE);
    }
}

#[tokio::test]
async fn the_end_of_a_lost_start_leaves_the_next_time_alone() {
    let next = NINE + DAY;
    for (now, result) in [(next + HOUR / 3, "started"), (next + 2 * HOUR, "missed")] {
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), every_day()).await;
        let (_gate, look) = starting(&rig).await;
        look.abort();
        assert!(look.await.is_err_and(|e| e.is_cancelled()));
        let other = rig.another();
        set_clock(&other, now);
        settled(&other, &id, now).await;
        assert_eq!(last(&other, &id), is(next, result));
        assert_eq!(runs(&other).len(), usize::from(result == "started"));
        assert_eq!(kept(&other, &id)["nextAt"], next + DAY);
    }
}

/// "Run now" takes a while, and its schedule's own time comes meanwhile.
async fn asked_until(
    rig: &Rig,
    id: &str,
) -> (Arc<Semaphore>, tokio::task::JoinHandle<AppResult<()>>) {
    let gate = gated(rig, NINE - 10 * SECOND);
    let (manager, own) = (rig.manager.clone(), id.to_string());
    let asked =
        tokio::spawn(async move { manager.change_schedule(&own, ScheduleOp::RunNow).await });
    until(rig, "the start", |world| world.previewed == 1).await;
    (gate, asked)
}

#[tokio::test]
async fn a_failed_run_now_leaves_the_time_of_the_schedule() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), at_nine()).await;
    let (gate, asked) = asked_until(&rig, &id).await;
    rig.host.world(|world| {
        world.preview_error = Some("Claude CLI not found.".into());
        world.now = NINE + 20 * SECOND;
    });
    gate.add_permits(9);
    let refused = why(guarded("the refusal", asked).await.unwrap());
    assert!(refused.contains("not found"), "{refused}");
    assert_eq!(last(&rig, &id).1, "failed");
    assert_eq!(kept(&rig, &id)["nextAt"], NINE);
    rig.host.world(|world| world.preview_error = None);
    look_at(&rig, NINE + 30 * SECOND).await;
    assert_eq!(due_of(&runs(&rig)[0]), NINE);
    assert_eq!(kept(&rig, &id), Value::Null);
}

#[tokio::test]
async fn a_time_that_comes_during_run_now_waits_for_its_record() {
    for when in [at_nine(), every_day()] {
        let is_once = when["type"] == "once";
        let rig = Rig::plain();
        let id = scheduled(&rig, plan(), when).await;
        let (gate, asked) = asked_until(&rig, &id).await;
        let other = rig.another();
        // Also past the hour: what is going on is never written over.
        for now in [NINE + 5 * SECOND, NINE + HOUR + 5 * SECOND] {
            look_at(&other, now).await;
            assert_eq!(last(&other, &id).1, "starting");
        }
        set_clock(&rig, NINE + 30 * SECOND);
        gate.add_permits(9);
        guarded("the run", asked).await.unwrap().unwrap();
        assert_eq!(runs(&rig).len(), 1);
        if is_once {
            assert_eq!(kept(&rig, &id), Value::Null);
            continue;
        }
        assert_eq!(last(&rig, &id).1, "started");
        assert_eq!(kept(&rig, &id)["nextAt"], NINE);
        look_at(&rig, NINE + 40 * SECOND).await;
        assert_eq!(last(&rig, &id), is(NINE, "busy"));
        assert_eq!(runs(&rig).len(), 1);
    }
}

#[tokio::test]
async fn a_file_changed_by_hand_starts_nothing_in_the_checkout() {
    for (field, value, expected) in [
        (
            "workspace",
            json!({ "mode": "checkout" }),
            "current checkout",
        ),
        ("goal", json!(true), "goal can't"),
    ] {
        let rig = Rig::new().await;
        let id = scheduled(&rig, json!({}), every_day()).await;
        let mut file: Value =
            serde_json::from_slice(&std::fs::read(file_of(&rig)).unwrap()).unwrap();
        file["schedules"][0]["input"][field] = value;
        std::fs::write(file_of(&rig), file.to_string()).unwrap();
        look_at(&rig, NINE).await;
        assert!(runs(&rig).is_empty(), "{field}");
        assert_eq!(last(&rig, &id), is(NINE, "failed"));
        let why = kept(&rig, &id)["last"]["why"].clone();
        assert!(why.as_str().unwrap().contains(expected), "{why}");
    }
}

#[tokio::test]
async fn a_claim_that_keeps_failing_is_logged_once() {
    let rig = Rig::plain();
    for _ in 0..2 {
        scheduled(&rig, plan(), every_day()).await;
    }
    let in_the_way = file_of(&rig).with_extension("tmp");
    let logged = || rig.host.world(|world| std::mem::take(&mut world.logged));
    for day in 0..2 {
        std::fs::create_dir(&in_the_way).unwrap();
        for look in 0..3 {
            look_at(&rig, NINE + day * DAY + look * SECOND).await;
        }
        let lines = logged();
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_ne!(lines[0], lines[1], "each names its schedule");
        // Once it works again a new failure is news.
        std::fs::remove_dir(&in_the_way).unwrap();
        look_at(&rig, NINE + day * DAY + 9 * SECOND).await;
        assert!(logged().is_empty());
        for run in runs(&rig)
            .iter()
            .filter(|run| run.turns[0].outcome.is_none())
        {
            ends(&rig, &run.record.id, "done").await;
        }
    }
}

/// The page shows these words after "Couldn't start …: ".
#[tokio::test]
async fn a_reason_on_record_has_no_kind_in_front() {
    let rig = Rig::plain();
    let id = scheduled(&rig, plan(), every_day()).await;
    rig.host
        .world(|world| world.preview_error = Some("io error: no room".into()));
    look_at(&rig, NINE).await;
    assert_eq!(kept(&rig, &id)["last"]["why"], "no room");

    std::fs::write(file_of(&rig), "{").unwrap();
    let refused = why(change(&rig, &id, ScheduleOp::Pause).await);
    let file = file_of(&rig).to_string_lossy().into_owned();
    assert!(refused.contains(&file), "{refused}");
    assert!(refused.contains("fix or remove"), "{refused}");
}
