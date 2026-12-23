//! OS notifications the app sends itself, and the clicks on them. Windows only so far: its
//! installed builds receive a click from the pop-up, from Action Center and from a click
//! that starts the closed app. Everywhere else the notification plugin sends.
//!
//! A click can arrive before any webview exists, so it waits here until the frontend takes it.

// Only the Windows half records clicks; elsewhere the tests are the only callers.
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};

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
    waiting: VecDeque<Value>,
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
    /// Stores the click `launch` carries; false when it carries none or was already
    /// counted. Windows reports one click on both routes while the app runs.
    fn record(&self, launch: &str) -> bool {
        let Some((id, click)) = read_launch(launch) else {
            return false;
        };
        if !click.is_object() {
            return false;
        }
        let mut clicks = lock(&self.clicks);
        if clicks.seen.contains(&id) {
            return false;
        }
        push_capped(&mut clicks.seen, id, MAX_SEEN);
        push_capped(&mut clicks.waiting, click, MAX_WAITING);
        true
    }

    fn take(&self) -> Vec<Value> {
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
    crate::tray::show_main_window(app);
    if app.state::<NotificationClicks>().record(launch) {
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
) -> AppResult<Vec<Value>> {
    Ok(clicks.take())
}

#[cfg(test)]
mod tests {
    use super::*;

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
            assert!(!NotificationClicks::default().record(&text), "{what}");
        }
    }

    #[test]
    fn a_click_that_is_no_object_hands_nothing_over() {
        let clicks = NotificationClicks::default();
        assert!(!clicks.record(&launch_text(Uuid::new_v4(), None)));
        for click in [json!("text"), json!(1), json!([]), json!(true)] {
            assert!(!clicks.record(&text(click)));
        }
        assert_eq!(clicks.take(), Vec::<Value>::new());
    }

    #[test]
    fn one_click_reported_on_both_routes_is_stored_once() {
        let clicks = NotificationClicks::default();
        let launch = text(pr_click(7));
        assert!(clicks.record(&launch));
        assert!(!clicks.record(&launch));
        assert_eq!(clicks.take(), [pr_click(7)]);
        // The second report can also come after the frontend took the first.
        assert!(!clicks.record(&launch));
        assert_eq!(clicks.take(), Vec::<Value>::new());
    }

    #[test]
    fn clicks_are_taken_oldest_first_and_only_once() {
        let clicks = NotificationClicks::default();
        assert!(clicks.record(&text(pr_click(1))));
        assert!(clicks.record(&text(pr_click(2))));
        assert_eq!(clicks.take(), [pr_click(1), pr_click(2)]);
        assert_eq!(clicks.take(), Vec::<Value>::new());
    }

    #[test]
    fn the_oldest_waiting_click_drops_beyond_the_cap() {
        let clicks = NotificationClicks::default();
        for n in 0..=MAX_WAITING as u32 {
            assert!(clicks.record(&text(pr_click(n))));
        }
        let kept: Vec<Value> = (1..=MAX_WAITING as u32).map(pr_click).collect();
        assert_eq!(clicks.take(), kept);
    }

    #[test]
    fn the_oldest_seen_id_drops_beyond_the_cap() {
        let clicks = NotificationClicks::default();
        let launches: Vec<String> = (0..=MAX_SEEN as u32).map(|n| text(pr_click(n))).collect();
        for launch in &launches {
            assert!(clicks.record(launch));
        }
        assert!(!clicks.record(&launches[1]));
        assert!(!clicks.record(&launches[MAX_SEEN]));
        assert!(clicks.record(&launches[0]));
    }

    #[test]
    fn a_poisoned_lock_still_records_and_hands_over() {
        let clicks = NotificationClicks::default();
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _held = clicks.clicks.lock().unwrap();
            panic!("poison the lock");
        }));
        assert!(poisoned.is_err() && clicks.clicks.is_poisoned());
        assert!(clicks.record(&text(pr_click(7))));
        assert_eq!(clicks.take(), [pr_click(7)]);
    }
}
