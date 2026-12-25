//! OS notifications the app sends itself, and the clicks on them. Windows only so far: its
//! installed builds receive a click from the pop-up, from Action Center and from a click
//! that starts the closed app. Everywhere else the notification plugin sends.
//!
//! A click can arrive before any webview exists, so it waits here until the frontend takes it.

// Only the Windows half records clicks; elsewhere the tests are the only callers.
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::error::AppResult;

#[cfg(windows)]
mod windows;

/// Tells the frontend a click is waiting for `os_notification_take_clicks`.
const CLICK_EVENT: &str = "os-notification-click";

const ENVELOPE_VERSION: u64 = 1;
/// The longest `launch` text read back, in bytes.
const MAX_LAUNCH_BYTES: usize = 16 * 1024;
const MAX_SEEN: usize = 32;
const MAX_WAITING: usize = 16;
/// How long after a start by a click, in nanoseconds, a click can still be that one.
const START_CLICK_WINDOW: u64 = 60 * 1_000_000_000;

/// The clicks not yet taken by the frontend, and what tells a repeated report of one
/// click from a new one.
#[derive(Default)]
pub struct NotificationClicks {
    clicks: Mutex<Clicks>,
    /// Sent toasts: one reports its clicks in-process only while it is alive.
    #[cfg(windows)]
    sent: Mutex<VecDeque<::windows::UI::Notifications::ToastNotification>>,
}

#[derive(Default)]
struct Clicks {
    seen: VecDeque<Uuid>,
    waiting: VecDeque<TakenClick>,
    /// When a click started this process, until the first new click has claimed it.
    started_at: Option<u64>,
}

/// A click as the frontend takes it.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakenClick {
    /// Milliseconds since the Unix epoch.
    clicked_at: u64,
    click: Value,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Appends `item`, dropping the oldest entries beyond `cap`.
fn push_capped<T>(queue: &mut VecDeque<T>, item: T, cap: usize) {
    queue.push_back(item);
    while queue.len() > cap {
        queue.pop_front();
    }
}

impl NotificationClicks {
    /// Notes that a click started this process, at `started_at` in nanoseconds. Windows hands
    /// that click over only once the app has registered for it, so its own moment would make
    /// it look newer than a command typed in between.
    fn started_by_a_click(&self, started_at: u64) {
        lock(&self.clicks).started_at = Some(started_at);
    }

    /// Stores the click `launch` carries; false when it carries none or was already
    /// counted. Windows reports one click on both routes while the app runs. `clicked_at`
    /// is in nanoseconds.
    fn record(&self, launch: &str, clicked_at: u64) -> bool {
        let Some((id, click)) = read_launch(launch) else {
            return false;
        };
        let mut clicks = lock(&self.clicks);
        if clicks.seen.contains(&id) {
            return false;
        }
        // Claimed even by a click that carries nothing to open, since that one can have
        // started the app too. The bound is for a starting click that never arrived.
        let clicked_at = clicks
            .started_at
            .take()
            .filter(|started_at| clicked_at <= started_at.saturating_add(START_CLICK_WINDOW))
            .unwrap_or(clicked_at);
        if !click.is_object() {
            return false;
        }
        push_capped(&mut clicks.seen, id, MAX_SEEN);
        let taken = TakenClick {
            clicked_at: crate::launch::in_milliseconds(clicked_at),
            click,
        };
        push_capped(&mut clicks.waiting, taken, MAX_WAITING);
        true
    }

    fn take(&self) -> Vec<TakenClick> {
        lock(&self.clicks).waiting.drain(..).collect()
    }
}

/// The text a notification carries and Windows hands back on a click.
fn launch_text(id: Uuid, click: Option<Value>) -> String {
    json!({ "v": ENVELOPE_VERSION, "id": id.to_string(), "click": click }).to_string()
}

/// Reads [`launch_text`] back. Strict, because any program running as the user can call
/// the activator with a text of its own.
fn read_launch(text: &str) -> Option<(Uuid, Value)> {
    if text.len() > MAX_LAUNCH_BYTES {
        return None;
    }
    let mut envelope: Value = serde_json::from_str(text).ok()?;
    let envelope = envelope.as_object_mut()?;
    if envelope.get("v")?.as_u64()? != ENVELOPE_VERSION {
        return None;
    }
    let id = Uuid::parse_str(envelope.get("id")?.as_str()?).ok()?;
    Some((id, envelope.remove("click")?))
}

/// One click, from either route. The window comes forward even when the text says nothing.
fn clicked(app: &AppHandle, launch: &str) {
    // Both ahead of the window calls: they pump messages, so a second click can run in them,
    // and it must not queue ahead of this one.
    let clicked_at = crate::launch_args::now();
    let recorded = app.state::<NotificationClicks>().record(launch, clicked_at);
    crate::tray::show_main_window(app);
    if recorded {
        let _ = app.emit(CLICK_EVENT, ());
    }
}

/// Registers this build with Windows as the receiver of its notifications' clicks, on a
/// thread of its own. Does nothing on other systems and in development builds.
pub fn start(app: &AppHandle) {
    #[cfg(windows)]
    self::windows::start(app);
    #[cfg(not(windows))]
    let _ = app;
}

/// Shows a notification whose click hands `click` back through
/// [`os_notification_take_clicks`]. False when this build or system doesn't send its own.
#[tauri::command]
pub async fn os_notification_show(
    app: AppHandle,
    title: String,
    body: Option<String>,
    click: Option<Value>,
) -> AppResult<bool> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            self::windows::show(&app, &title, body.as_deref(), click)
        })
        .await
        .map_err(|e| crate::error::AppError::Io(std::io::Error::other(e.to_string())))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body, click);
        Ok(false)
    }
}

/// The clicks waiting since the last call, oldest first. Reading clears them.
#[tauri::command]
pub async fn os_notification_take_clicks(
    clicks: State<'_, NotificationClicks>,
) -> AppResult<Vec<TakenClick>> {
    Ok(clicks.take())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::source_scan::{first_failing, flips, fn_text, open_text, spliced, Scan};

    const ID: &str = "0b0e7a52-6a0f-4d0c-9f3b-3f1f5f0f7a11";

    /// A `NotificationClick` (src/lib/stores/notifications.ts) with a pull request target.
    fn pr_click(number: u32) -> Value {
        json!({
            "id": "row-1",
            "kind": "pr-review",
            "target": { "type": "pr", "kind": "remote", "ref": number.to_string(), "lens": "origin" },
            "repoPath": r"C:\Users\é\my repo",
            "repoName": r#"a "quoted" & <b>bold</b> 名前"#,
        })
    }

    fn text(click: Value) -> String {
        launch_text(Uuid::new_v4(), Some(click))
    }

    /// A moment of real size, in nanoseconds.
    const AT: u64 = 1_700_000_000_123_456_789;
    const MS: u64 = 1_000_000;
    const SECOND: u64 = 1_000 * MS;

    fn taken_from(clicks: &NotificationClicks) -> Vec<Value> {
        clicks.take().into_iter().map(|taken| taken.click).collect()
    }

    /// The moments of the waiting clicks, in milliseconds.
    fn moments(clicks: &NotificationClicks) -> Vec<u64> {
        let taken = clicks.take();
        taken.into_iter().map(|taken| taken.clicked_at).collect()
    }

    fn started_at(moment: u64) -> NotificationClicks {
        let clicks = NotificationClicks::default();
        clicks.started_by_a_click(moment);
        clicks
    }

    #[test]
    fn taken_clicks_have_exactly_the_wire_keys() {
        let clicks = NotificationClicks::default();
        assert!(clicks.record(&text(pr_click(7)), AT));
        let taken = serde_json::to_value(clicks.take()).unwrap();
        assert_eq!(
            taken,
            json!([{ "clickedAt": 1_700_000_000_123_u64, "click": pr_click(7) }])
        );
        let text = taken.to_string();
        assert!(!text.contains("clicked_at"), "{text}");
        assert_eq!(serde_json::to_value(clicks.take()).unwrap(), json!([]));
    }

    #[test]
    fn the_click_that_started_the_app_counts_from_the_start() {
        let clicks = started_at(AT);
        let first = text(pr_click(1));
        assert!(clicks.record(&first, AT + 700 * MS));
        assert!(!clicks.record(&first, AT + 800 * MS), "before a take");
        assert!(clicks.record(&text(pr_click(2)), AT + 900 * MS));
        let own = AT / MS;
        let [started, second] = moments(&clicks)[..] else {
            panic!("two clicks wait");
        };
        assert_eq!(started, own, "the first one's");
        assert_eq!(second, own + 900, "the second one's");

        assert!(!clicks.record(&first, AT + 1_000 * MS), "after a take");
        assert!(clicks.record(&text(pr_click(3)), AT + 1_100 * MS));
        assert_eq!(moments(&clicks), [own + 1_100]);
    }

    #[test]
    fn only_a_text_of_ours_uses_the_starts_moment_up() {
        let clicks = started_at(AT);
        assert!(!clicks.record("tap", AT + MS));
        assert!(clicks.record(&text(pr_click(1)), AT + 2 * MS));
        assert_eq!(moments(&clicks), [AT / MS], "after a text that isn't ours");

        let clicks = started_at(AT);
        assert!(!clicks.record(&launch_text(Uuid::new_v4(), None), AT + MS));
        assert!(clicks.record(&text(pr_click(1)), AT + 2 * MS));
        assert_eq!(moments(&clicks), [AT / MS + 2], "after one with no click");
    }

    #[test]
    fn a_click_long_after_the_start_is_not_the_one_that_started_the_app() {
        // On a whole millisecond, so one nanosecond past the bound reads as the bound itself.
        let start = AT / MS * MS;
        let bound = start + 60 * SECOND;
        let clicks = started_at(start);
        assert!(clicks.record(&text(pr_click(1)), bound + 1));
        assert!(clicks.record(&text(pr_click(2)), bound + 5 * MS));
        assert_eq!(moments(&clicks), [bound / MS, bound / MS + 5], "past it");

        let clicks = started_at(start);
        assert!(clicks.record(&text(pr_click(1)), bound));
        assert_eq!(moments(&clicks), [start / MS], "at the bound");
    }

    #[test]
    fn without_a_start_by_a_click_every_click_has_its_own_moment() {
        let clicks = NotificationClicks::default();
        assert!(clicks.record(&text(pr_click(1)), AT));
        assert!(clicks.record(&text(pr_click(2)), AT + 5 * MS));
        assert_eq!(moments(&clicks), [AT / MS, AT / MS + 5]);
    }

    /// It needs a live app, so no test can run it.
    #[test]
    fn a_click_is_recorded_with_its_moment_before_the_window_shows() {
        let source = include_str!("notification_clicks.rs");
        let scan = Scan::body(
            "clicked",
            &fn_text("notification_clicks.rs", source, "clicked"),
        );
        let show = "crate::tray::show_main_window(app);";
        let check = |scan: &Scan| {
            let stmts = scan.stmts();
            let stmt = |n| stmts.iter().nth(n);
            let record = scan.methods("record");
            let moment = record.first().and_then(|record| record.arg(1));
            first_failing(&[
                (
                    stmt(0).is_some_and(|s| s.is("let clicked_at = crate::launch_args::now();")),
                    "reads the clock first",
                ),
                (
                    record.len() == 1 && moment.is_some_and(|arg| arg.is("clicked_at")),
                    "records with that moment",
                ),
                (
                    scan.ordered(&[&record, &scan.calls("crate::tray::show_main_window")])
                        && stmt(2).is_some_and(|s| s.is(show)),
                    "then shows the window, whatever was recorded",
                ),
                (
                    scan.ordered(&[
                        &scan.calls("crate::tray::show_main_window"),
                        &scan.methods("emit"),
                    ]),
                    "then emits",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let stmts: Vec<_> = scan.stmts().iter().collect();
        let swapped = |a: usize, b: usize| {
            let both = stmts[a].at().start..stmts[b].at().end;
            spliced(
                &body,
                both,
                &format!("{}\n{}", stmts[b].src(), stmts[a].src()),
            )
        };
        let late_clock = {
            let moment = scan.methods("record").expect_one().arg(1).unwrap().at();
            spliced(&body, moment, "crate::launch_args::now()")
        };
        for (mutant, what, clause) in [
            (
                swapped(0, 1),
                "recorded ahead of the clock",
                "reads the clock first",
            ),
            (
                late_clock,
                "with the clock read as it records",
                "records with that moment",
            ),
            (
                swapped(1, 2),
                "recorded once the window shows",
                "then shows the window, whatever was recorded",
            ),
            (
                swapped(2, 3),
                "announced ahead of the window",
                "then shows the window, whatever was recorded",
            ),
        ] {
            flips(&check, &scan, &mutant, what, clause);
        }
    }

    #[test]
    fn the_envelope_hands_back_what_it_was_given() {
        let id = Uuid::new_v4();
        for click in [pr_click(7), json!({})] {
            assert_eq!(
                read_launch(&launch_text(id, Some(click.clone()))),
                Some((id, click))
            );
        }
        let without = launch_text(id, None);
        assert_eq!(read_launch(&without), Some((id, Value::Null)));
        assert_eq!(
            serde_json::from_str::<Value>(&without).unwrap(),
            json!({ "v": 1, "id": id.to_string(), "click": null })
        );
    }

    #[test]
    fn a_text_that_is_not_our_envelope_reads_as_nothing() {
        let padded = |len: usize| {
            let start = format!(r#"{{"v":1,"id":"{ID}","click":{{"p":""#);
            let end = r#""}}"#;
            format!("{start}{}{end}", "x".repeat(len - start.len() - end.len()))
        };
        assert!(read_launch(&padded(MAX_LAUNCH_BYTES)).is_some());
        for (what, text) in [
            ("empty", String::new()),
            ("over the size limit", padded(MAX_LAUNCH_BYTES + 1)),
            ("not JSON", "tap".into()),
            ("cut short", format!(r#"{{"v":1,"id":"{ID}","click":{{"#)),
            ("not an object", format!(r#"[1,"{ID}",{{}}]"#)),
            ("no version", format!(r#"{{"id":"{ID}","click":{{}}}}"#)),
            (
                "another version",
                format!(r#"{{"v":2,"id":"{ID}","click":{{}}}}"#),
            ),
            (
                "a version that is text",
                format!(r#"{{"v":"1","id":"{ID}","click":{{}}}}"#),
            ),
            (
                "a fractional version",
                format!(r#"{{"v":1.0,"id":"{ID}","click":{{}}}}"#),
            ),
            ("no id", r#"{"v":1,"click":{}}"#.into()),
            (
                "an id that is no UUID",
                r#"{"v":1,"id":"row-1","click":{}}"#.into(),
            ),
            (
                "an id that is a number",
                r#"{"v":1,"id":7,"click":{}}"#.into(),
            ),
            ("no click", format!(r#"{{"v":1,"id":"{ID}"}}"#)),
        ] {
            assert_eq!(read_launch(&text), None, "{what}");
            assert!(!NotificationClicks::default().record(&text, AT), "{what}");
        }
    }

    #[test]
    fn a_click_that_is_no_object_hands_nothing_over() {
        let clicks = NotificationClicks::default();
        assert!(!clicks.record(&launch_text(Uuid::new_v4(), None), AT));
        for click in [json!("text"), json!(1), json!([]), json!(true)] {
            assert!(!clicks.record(&text(click), AT));
        }
        assert_eq!(taken_from(&clicks), Vec::<Value>::new());
    }

    #[test]
    fn one_click_reported_on_both_routes_is_stored_once() {
        let clicks = NotificationClicks::default();
        let launch = text(pr_click(7));
        assert!(clicks.record(&launch, AT));
        assert!(!clicks.record(&launch, AT));
        assert_eq!(taken_from(&clicks), [pr_click(7)]);
        // The second report can also come after the frontend took the first.
        assert!(!clicks.record(&launch, AT));
        assert_eq!(taken_from(&clicks), Vec::<Value>::new());
    }

    #[test]
    fn clicks_are_taken_oldest_first_and_only_once() {
        let clicks = NotificationClicks::default();
        assert!(clicks.record(&text(pr_click(1)), AT));
        assert!(clicks.record(&text(pr_click(2)), AT));
        assert_eq!(taken_from(&clicks), [pr_click(1), pr_click(2)]);
        assert_eq!(taken_from(&clicks), Vec::<Value>::new());
    }

    #[test]
    fn the_oldest_waiting_click_drops_beyond_the_cap() {
        let clicks = NotificationClicks::default();
        for n in 0..=MAX_WAITING as u32 {
            assert!(clicks.record(&text(pr_click(n)), AT));
        }
        let kept: Vec<Value> = (1..=MAX_WAITING as u32).map(pr_click).collect();
        assert_eq!(taken_from(&clicks), kept);
    }

    #[test]
    fn the_oldest_seen_id_drops_beyond_the_cap() {
        let clicks = NotificationClicks::default();
        let launches: Vec<String> = (0..=MAX_SEEN as u32).map(|n| text(pr_click(n))).collect();
        for launch in &launches {
            assert!(clicks.record(launch, AT));
        }
        assert!(!clicks.record(&launches[1], AT));
        assert!(!clicks.record(&launches[MAX_SEEN], AT));
        assert!(clicks.record(&launches[0], AT));
    }

    #[test]
    fn a_poisoned_lock_still_records_and_hands_over() {
        let clicks = NotificationClicks::default();
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _held = clicks.clicks.lock().unwrap();
            panic!("poison the lock");
        }));
        assert!(poisoned.is_err() && clicks.clicks.is_poisoned());
        assert!(clicks.record(&text(pr_click(7)), AT));
        assert_eq!(taken_from(&clicks), [pr_click(7)]);
    }
}
