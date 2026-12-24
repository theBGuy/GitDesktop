//! The event stream and everything that runs beside the actor's calls: one task reads the
//! stream, one applies it, one hands the results to the actor.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tauri_plugin_http::reqwest::Response;
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout, Instant};

use super::super::driver::{DriverEvent, DriverSink};
use super::super::places;
use super::super::process::{LineProcess, Lines, ProcessHandle};
use super::catch_up;
use super::mapping::{text, Refusal};
use super::rules;
use super::server::{Call, CallError, Http, CALL_LIMIT};
use super::state::{decline, End, State, Todo, ToolEnd};
use crate::error::AppResult;
use crate::opencode2::Rule;

const FRAME_BYTES: usize = 32 * 1024 * 1024;
const QUEUE: usize = 4_096;
/// How many events may wait for the actor before the stream waits too.
const BACKLOG: usize = 1_024;
const OUTPUT_PAGE: &str = "65536";
const LAST_READ: Duration = Duration::from_secs(1);
const CHILDREN: usize = 100;

/// The waits a test shortens.
#[derive(Clone, Copy)]
pub(super) struct Timing {
    /// The server sends a comment every 15 s, so a stream this silent is dead.
    pub(super) silence: Duration,
    /// How long opencode may be out of reach before its process is ended.
    pub(super) outage: Duration,
    pub(super) output_every: Duration,
    /// The engine kills after 5 s.
    pub(super) stop: Duration,
    pub(super) child_stop: Duration,
    /// How long a subagent that has to go may take to begin and be ended.
    pub(super) child_end: Duration,
    /// How long after a failed turn our unread prompt still counts as coming.
    pub(super) recheck: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            silence: Duration::from_secs(40),
            outage: Duration::from_secs(10),
            output_every: Duration::from_millis(500),
            stop: Duration::from_secs(3),
            child_stop: Duration::from_secs(1),
            child_end: Duration::from_secs(5),
            recheck: Duration::from_secs(2),
        }
    }
}

/// What the driver's calls and its tasks share. It doesn't own the process: only the driver
/// does, so that dropping the driver ends it.
pub(super) struct Shared {
    pub(super) http: Http,
    pub(super) timing: Timing,
    state: Mutex<State>,
    changed: watch::Sender<u64>,
    out: mpsc::UnboundedSender<DriverEvent>,
    waiting: AtomicUsize,
    drained: Notify,
    /// One stop at a time.
    stopping: tokio::sync::Mutex<()>,
    /// Held while the rules change, so a check never compares with half of a change.
    pub(super) rules: tokio::sync::Mutex<()>,
    tasks: Mutex<JoinSet<()>>,
    process: Weak<LineProcess>,
    closing: AtomicBool,
}

pub(super) enum Frame {
    Event(Value),
    /// The stream was lost and is back. What it carried meanwhile is gone.
    Reopened,
}

impl Shared {
    pub(super) fn start(
        http: Http,
        state: State,
        timing: Timing,
        sink: DriverSink,
        process: Weak<LineProcess>,
    ) -> Arc<Self> {
        let (out, events) = mpsc::unbounded_channel();
        let shared = Arc::new(Self {
            http,
            timing,
            state: Mutex::new(state),
            changed: watch::Sender::new(0),
            out,
            waiting: AtomicUsize::new(0),
            drained: Notify::new(),
            stopping: tokio::sync::Mutex::new(()),
            rules: tokio::sync::Mutex::new(()),
            tasks: Mutex::new(JoinSet::new()),
            process,
            closing: AtomicBool::new(false),
        });
        shared.spawn(forward(Arc::downgrade(&shared), events, sink));
        shared
    }

    pub(super) fn spawn(&self, task: impl std::future::Future<Output = ()> + Send + 'static) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        while tasks.try_join_next().is_some() {}
        if !self.closing.load(Ordering::Acquire) {
            tasks.spawn(task);
        }
    }

    /// Ends every task. The tasks hold this value, so nothing else would.
    pub(super) fn end_tasks(&self) {
        self.closing.store(true, Ordering::Release);
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.abort_all();
    }

    pub(super) fn read<R>(&self, look: impl FnOnce(&State) -> R) -> R {
        look(&self.state.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Changes the state and passes on what the actor should hear, in the order of the
    /// changes. The lock is never held over an await.
    pub(super) fn with<R>(&self, change: impl FnOnce(&mut State) -> R) -> R {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let result = change(&mut state);
        self.waiting.fetch_add(state.out.len(), Ordering::AcqRel);
        for event in state.out.drain(..) {
            let _ = self.out.send(event);
        }
        drop(state);
        self.changed.send_modify(|version| *version += 1);
        result
    }

    /// Whether `is` became true of the state within `limit`.
    pub(super) async fn wait(&self, limit: Duration, is: impl Fn(&State) -> bool) -> bool {
        let mut changed = self.changed.subscribe();
        let seen = async {
            while !self.read(&is) {
                if changed.changed().await.is_err() {
                    return false;
                }
            }
            true
        };
        timeout(limit, seen).await.unwrap_or(false)
    }

    /// Waits until the actor has been handed everything so far, or `limit`.
    pub(super) async fn delivered(&self, limit: Duration) {
        let _ = timeout(limit, self.fewer_than(1)).await;
    }

    async fn fewer_than(&self, count: usize) {
        loop {
            let drained = self.drained.notified();
            tokio::pin!(drained);
            drained.as_mut().enable();
            if self.waiting.load(Ordering::Acquire) < count {
                return;
            }
            drained.await;
        }
    }

    pub(super) async fn kill(&self) {
        if let Some(process) = self.process.upgrade() {
            process.kill().await;
        }
    }

    // ------------------------------------------------------------- requests about a session

    pub(super) async fn session(&self, id: &str) -> Result<Value, CallError> {
        self.http.call(Call::get(&["session", id])).await
    }

    pub(super) async fn interrupt_session(&self, id: &str) -> Result<bool, CallError> {
        let path = ["session", id, "interrupt"];
        let reply = self.http.call(Call::post(&path, json!({}))).await?;
        Ok(reply["interrupted"] == true)
    }

    /// Whether the item was still unread, and is gone now.
    pub(super) async fn take_from_inbox(&self, session: &str, item: &str) -> bool {
        let path = ["session", session, "inbox", item];
        self.http.call(Call::delete(&path)).await.is_ok()
    }

    /// Empties the inbox. What opencode tells a copied conversation about itself stays.
    pub(super) async fn empty_inbox(&self, session: &str) -> Result<(), CallError> {
        let items = self
            .http
            .call(Call::get(&["session", session, "inbox"]))
            .await?;
        for item in items.as_array().into_iter().flatten() {
            let id = item["id"].as_str().unwrap_or_default();
            if id.is_empty() || id.starts_with("msg_fork_notice_") {
                continue;
            }
            let path = ["session", session, "inbox", id];
            match self.http.call(Call::delete(&path)).await {
                // Read in the meantime.
                Ok(_) | Err(CallError::Refused { status: 404, .. }) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    /// Every subagent `parent` started itself.
    pub(super) async fn children(&self, parent: &str) -> Result<Vec<Value>, CallError> {
        let limit = CHILDREN.to_string();
        let mut children = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let call = Call::get(&["session"]).query("parentID", parent);
            let call = call.query("limit", &limit);
            let call = match &cursor {
                Some(cursor) => call.query("cursor", cursor),
                None => call,
            };
            let page = self.http.whole(call).await?;
            let found = page["data"].as_array().cloned().unwrap_or_default();
            let full = found.len() >= CHILDREN;
            children.extend(found);
            // There is a cursor on the last page too.
            cursor = text(&page["cursor"], "next").map(str::to_string);
            if !full || cursor.is_none() {
                return Ok(children);
            }
        }
    }

    /// Whether the session runs under the rules it should have, and in our folder.
    pub(super) async fn is_armed(&self, id: &str) -> Result<bool, CallError> {
        let rules = self.read(|state| state.rules_of(id));
        self.has_rules(id, &rules).await
    }

    async fn has_rules(&self, id: &str, rules: &[Rule]) -> Result<bool, CallError> {
        let session = self.session(id).await?;
        let here = self.read(|state| session["location"]["directory"] == state.folder.as_str());
        Ok(here && rules::in_force(&session, rules))
    }

    /// Returns the list it sent.
    pub(super) async fn send_rules(&self, id: &str) -> Result<Vec<Rule>, CallError> {
        let rules = self.with(|state| {
            let rules = state.rules_of(id);
            state.gave(&rules);
            rules
        });
        let body = json!({ "permissions": rules::to_wire(&rules) });
        let path = ["session", id];
        self.http.call(Call::patch(&path, body)).await?;
        Ok(rules)
    }

    /// Gives a subagent its rules, and reads back whether it has them.
    pub(super) async fn give_rules(&self, child: &str) -> Result<bool, CallError> {
        if !self.read(|state| state.knows_agent_of(child)) {
            // One the settings got after the folder was loaded.
            let (main, folder) = self.read(|state| (state.main_agent(), state.folder.clone()));
            let agents = Call::get(&["agent"]).query("location[directory]", &folder);
            let agents = self.http.call(agents).await?;
            self.with(|state| state.set_agents(&main, &agents));
        }
        // Compared with what was sent: its agent can change meanwhile, which asks for new ones.
        let rules = self.send_rules(child).await?;
        self.has_rules(child, &rules).await
    }

    // ------------------------------------------------------------- stopping

    /// Stops the turn so that it stays stopped: a subagent's result, or a steer nobody read,
    /// would start the next one. The order is the one that was measured to hold.
    pub(super) async fn stop(&self) -> AppResult<()> {
        let _one = self.stopping.lock().await;
        if !self.with(State::begin_stop) {
            return Ok(());
        }
        let main = self.read(|state| state.main.clone());
        match timeout(self.timing.stop, self.stop_all(&main)).await {
            Ok(true) => self.with(State::finish_stop),
            // It runs on, whatever it was told. Its end is the process's end.
            _ => self.kill().await,
        }
        Ok(())
    }

    /// Whether the main session ended and nothing is left that could wake it.
    async fn stop_all(&self, main: &str) -> bool {
        if let Ok(active) = self.http.call(Call::get(&["session", "active"])).await {
            self.with(|state| state.mark_running(&active));
        }
        self.stop_under(main).await;
        let interrupted = match self.interrupt_session(main).await {
            Ok(interrupted) => interrupted,
            Err(_) => return false,
        };
        let forever = Duration::from_secs(3_600);
        if interrupted {
            self.wait(forever, State::main_ended).await;
        } else if let Some(prompt) = self.read(State::unread_prompt) {
            // Nothing ran, so no end will come.
            if !self.take_from_inbox(main, &prompt).await {
                self.wait(forever, State::main_ended).await;
            }
        }
        self.empty_inbox(main).await.is_ok()
    }

    /// Stops every running subagent below `above`, the furthest down first.
    async fn stop_under(&self, above: &str) {
        let mut tried = HashSet::new();
        loop {
            let children = self.read(|state| state.deepest_running(above, &tried));
            if children.is_empty() {
                return;
            }
            self.stop_children(&children).await;
            tried.extend(children);
        }
    }

    /// Stops one subagent. The result of one below it would wake it again.
    pub(super) async fn stop_child(&self, child: &str) -> Result<(), CallError> {
        let active = self.http.call(Call::get(&["session", "active"])).await?;
        self.with(|state| state.mark_running(&active));
        self.stop_under(child).await;
        self.interrupt_session(child).await?;
        let over = |state: &State| !state.is_running(child);
        self.wait(self.timing.child_stop, over).await;
        self.empty_inbox(child).await
    }

    async fn stop_children(&self, children: &[String]) {
        let before: Vec<usize> = self.read(|s| children.iter().map(|id| s.reports(id)).collect());
        for child in children {
            let _ = self.interrupt_session(child).await;
        }
        let all_over = |state: &State| {
            let mut each = children.iter().zip(&before);
            each.all(|(id, before)| !state.is_running(id) && state.reports(id) > *before)
        };
        self.wait(self.timing.child_stop, all_over).await;
        for child in children {
            let _ = self.empty_inbox(child).await;
        }
    }

    // ------------------------------------------------------------- what events ask for

    async fn work(self: &Arc<Self>) {
        while let Some(todo) = self.next_todo() {
            match todo {
                Todo::Settle { item, end } => self.settle(&item, end).await,
                Todo::EndTurn(end) => self.end_turn(end).await,
                Todo::Look { request } => self.look(request).await,
                other => {
                    let shared = self.clone();
                    self.spawn(async move { shared.aside(other).await });
                }
            }
        }
    }

    fn next_todo(&self) -> Option<Todo> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.todo.pop_front()
    }

    /// Work that nothing after it has to wait for.
    async fn aside(&self, todo: Todo) {
        match todo {
            Todo::Follow { item } => self.follow(&item).await,
            Todo::CheckRules => self.check_rules().await,
            Todo::Recheck => self.recheck().await,
            Todo::CheckChild { session } => match self.session(&session).await {
                Ok(found) => self.with(|state| state.child_read(&session, &found)),
                Err(_) => self.rule_child(&session, true).await,
            },
            Todo::RuleChild { session, foreign } => self.rule_child(&session, foreign).await,
            Todo::Allow { session, request } => {
                let id = request["id"].as_str().unwrap_or_default();
                let path = ["session", &session, "permission", id, "reply"];
                let call = Call::post(&path, json!({ "decision": "once" }));
                match self.http.call(call).await {
                    // Settled in the meantime, or never there.
                    Ok(_)
                    | Err(CallError::Refused {
                        status: 404 | 409, ..
                    }) => {}
                    Err(_) => self.with(|state| state.ask_instead(&request)),
                }
            }
            Todo::CheckServers => {
                let folder = self.read(|state| state.folder.clone());
                let listed = Call::get(&["mcp"]).query("location[directory]", &folder);
                if let Ok(Value::Array(listed)) = self.http.call(listed).await {
                    self.with(|state| state.name_foreign(&listed));
                }
            }
            Todo::Decline {
                session,
                request,
                refusal,
            } => {
                let mut body = decline(None);
                body["message"] = json!(match refusal {
                    Refusal::ReadOnly => "This session may only read. Go on without this.",
                    Refusal::Undescribed =>
                        "GitDesktop can't show this request to the user. Go on without it.",
                });
                let path = ["session", &session, "permission", &request, "reply"];
                let _ = self.http.call(Call::post(&path, body)).await;
            }
            Todo::Dismiss { session, form } => {
                let path = ["session", &session, "form", &form];
                let call = Call::delete(&path).query("message", "GitDesktop can't show this form.");
                let _ = self.http.call(call).await;
            }
            Todo::Settle { .. } | Todo::EndTurn(_) | Todo::Look { .. } => {}
        }
    }

    /// Gives a subagent its rules and, when it has begun under a list nobody here gave it, ends
    /// what it does. The rules come first: they count from its next action on.
    async fn rule_child(&self, child: &str, foreign: bool) {
        let mut ruled = self.rule(child).await;
        if ruled && !foreign {
            return;
        }
        self.with(State::child_stopped);
        let ending = async {
            // It may not have begun yet, and an interrupt of nothing does nothing.
            while self.read(|state| state.is_running(child))
                && self.interrupt_session(child).await != Ok(true)
            {
                sleep(Duration::from_millis(20)).await;
            }
        };
        let ended = timeout(self.timing.child_end, ending).await.is_ok();
        if ended && !ruled {
            ruled = self.rule(child).await;
        }
        // It could go on, or be given more work, under rules nobody chose.
        if !ended || !ruled {
            self.kill().await;
        }
    }

    async fn rule(&self, child: &str) -> bool {
        let _still = self.rules.lock().await;
        self.give_rules(child).await == Ok(true)
    }

    async fn end_turn(&self, end: End) {
        let (main, unread) = self.read(|state| (state.main.clone(), state.unread_steers()));
        let mut held = Vec::new();
        for steer in unread {
            if !self.take_from_inbox(&main, &steer).await {
                held.push(steer);
            }
        }
        self.with(|state| state.finish_turn(end, held));
    }

    async fn recheck(&self) {
        sleep(self.timing.recheck).await;
        let Some(prompt) = self.read(State::unread_prompt) else {
            return;
        };
        let main = self.read(|state| state.main.clone());
        let active = self.http.call(Call::get(&["session", "active"])).await;
        if active.is_ok_and(|active| active.get(&main).is_none())
            && self.take_from_inbox(&main, &prompt).await
        {
            self.with(State::prompt_lost);
        }
    }

    /// A turn the server began can't be held back, so its rules are read as soon as it is
    /// heard of. A list that can't be read counts as a changed one.
    async fn check_rules(&self) {
        let armed = {
            let _still = self.rules.lock().await;
            let main = self.read(|state| state.main.clone());
            self.is_armed(&main).await
        };
        if armed != Ok(true) {
            self.with(|state| {
                state.note("rules", "This session's permissions were changed outside GitDesktop, so it stopped the turn.");
            });
            let _ = self.stop().await;
        }
    }

    async fn look(&self, request: Value) {
        if self.read(|state| state.lacks_tool(&request)) {
            self.look_for_tool(&request).await;
        }
        let (folder, paths) = self.read(|state| (state.folder.clone(), state.paths_of(&request)));
        let places = places::look_and_read(folder, paths).await;
        self.with(|state| state.permission_asked(&request, Some(&places)));
    }

    async fn look_for_tool(&self, request: &Value) {
        let session = request["sessionID"].as_str().unwrap_or_default();
        let message = request["source"]["messageID"].as_str().unwrap_or_default();
        let call = &request["source"]["id"];
        let path = ["session", session, "message"];
        let newest = Call::get(&path).query("order", "desc").query("limit", "20");
        let found = self.http.call(newest).await.unwrap_or_default();
        self.with(|state| {
            let messages = found.as_array().into_iter().flatten();
            let parts = messages
                .filter(|found| found["id"] == message)
                .flat_map(|found| found["content"].as_array().into_iter().flatten());
            for part in parts.filter(|part| part["type"] == "tool" && part["id"] == *call) {
                state.tool_found(session, message, part);
            }
        });
    }

    // ------------------------------------------------------------- a command's output

    async fn follow(&self, item: &str) {
        let mut failed = 0;
        while failed < 3 {
            sleep(self.timing.output_every).await;
            match self.read_output(item).await {
                Ok(Some(true)) => failed = 0,
                Ok(Some(false)) => {}
                Ok(None) => return,
                Err(_) => failed += 1,
            }
        }
    }

    /// Reads on until there is no more: `Some(true)` when something came, `None` when the
    /// item is settled.
    async fn read_output(&self, item: &str) -> Result<Option<bool>, CallError> {
        let mut any = false;
        loop {
            let Some((shell, mut from)) = self.read(|state| state.shell_of(item)) else {
                return Ok(None);
            };
            let mut reply = self.output(&shell, from).await?;
            let size = reply["size"].as_u64().unwrap_or(0);
            let on = self.with(|state| state.skip_to(item, size));
            if on != from {
                from = on;
                reply = self.output(&shell, from).await?;
            }
            if !self.with(|state| state.output_read(item, from, &reply)) {
                return Ok(Some(any));
            }
            any = true;
        }
    }

    async fn output(&self, shell: &str, from: u64) -> Result<Value, CallError> {
        let folder = self.read(|state| state.folder.clone());
        let from = from.to_string();
        let path = ["shell", shell, "output"];
        let call = Call::get(&path)
            .query("cursor", &from)
            .query("limit", OUTPUT_PAGE)
            .query("location[directory]", &folder);
        self.http.call(call).await
    }

    async fn settle(&self, item: &str, end: ToolEnd) {
        let _ = timeout(LAST_READ, self.read_output(item)).await;
        self.with(|state| state.settle(item, end, &Value::Null));
    }
}

/// Hands the events to the actor. It waits as long as the actor does.
async fn forward(
    shared: Weak<Shared>,
    mut events: mpsc::UnboundedReceiver<DriverEvent>,
    sink: DriverSink,
) {
    while let Some(event) = events.recv().await {
        sink.send(event).await;
        let Some(shared) = shared.upgrade() else {
            return;
        };
        shared.waiting.fetch_sub(1, Ordering::AcqRel);
        shared.drained.notify_waiters();
    }
}

/// Starts the two tasks that follow the stream `first` opened.
pub(super) fn follow_events(shared: &Arc<Shared>, first: Response) {
    let (frames, queue) = mpsc::channel(QUEUE);
    shared.spawn(read_stream(shared.clone(), first, frames));
    shared.spawn(pump(shared.clone(), queue));
}

async fn pump(shared: Arc<Shared>, mut frames: mpsc::Receiver<Frame>) {
    let mut changed = shared.changed.subscribe();
    loop {
        shared.fewer_than(BACKLOG).await;
        let hold = shared.read(State::wake_deadline).map(Instant::from_std);
        let held_back = async {
            match hold {
                Some(until) => tokio::time::sleep_until(until).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            frame = frames.recv() => match frame {
                Some(Frame::Event(event)) => shared.with(|state| state.apply(&event)),
                Some(Frame::Reopened) => catch_up::run(&shared).await,
                None => return,
            },
            // A call of the actor's may have left work too.
            _ = changed.changed() => {}
            () = held_back => shared.with(State::announce),
        }
        shared.work().await;
    }
}

/// Reads the stream and opens it again when it is lost. It waits for its queue only: a server
/// that finds it slow drops the stream, which is a loss like any other.
async fn read_stream(shared: Arc<Shared>, first: Response, queue: mpsc::Sender<Frame>) {
    let mut response = first;
    loop {
        let mut frames = Frames::default();
        // An error, the end and too long a silence all mean the same.
        while let Ok(Ok(Some(bytes))) = timeout(shared.timing.silence, response.chunk()).await {
            for event in frames.push(&bytes) {
                if queue.send(Frame::Event(event)).await.is_err() {
                    return;
                }
            }
        }
        let Some(again) = reopen(&shared).await else {
            shared.kill().await;
            return;
        };
        response = again;
        if queue.send(Frame::Reopened).await.is_err() {
            return;
        }
    }
}

async fn reopen(shared: &Shared) -> Option<Response> {
    let waits = [0, 250, 500].map(Duration::from_millis);
    let waits = waits
        .into_iter()
        .chain(std::iter::repeat(Duration::from_secs(1)));
    let trying = async {
        for wait in waits {
            sleep(wait).await;
            if let Ok(response) = shared.http.events(CALL_LIMIT).await {
                return Some(response);
            }
        }
        None
    };
    timeout(shared.timing.outage, trying).await.ok()?
}

/// Reads the process's stdout to its end, since an unread one stops it, and reports the exit.
pub(super) async fn watch_exit(shared: Arc<Shared>, mut lines: Lines, handle: ProcessHandle) {
    while lines.next().await.is_some() {}
    let exit = match handle.wait(Duration::from_secs(5)).await {
        Some(exit) => Some(exit),
        None => {
            shared.kill().await;
            handle.wait(Duration::from_secs(5)).await
        }
    };
    let (code, tail) = exit.map_or((None, String::new()), |exit| (exit.code, exit.stderr_tail));
    shared.with(|state| state.exited(code, &tail));
}

/// Cuts the bytes of a `text/event-stream` into the JSON its frames hold.
#[derive(Default)]
pub(super) struct Frames {
    /// The line being read, as bytes: a chunk may end inside a character.
    line: Vec<u8>,
    data: Vec<u8>,
    too_long: bool,
}

impl Frames {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Vec<Value> {
        let mut events = Vec::new();
        for part in bytes.split_inclusive(|&byte| byte == b'\n') {
            if self.line.len() + self.data.len() + part.len() > FRAME_BYTES {
                self.too_long = true;
                self.data = Vec::new();
                self.line = Vec::new();
            }
            self.line.extend_from_slice(part);
            if !part.ends_with(b"\n") {
                continue;
            }
            let mut line = std::mem::take(&mut self.line);
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if line.is_empty() {
                let data = std::mem::take(&mut self.data);
                let whole = !std::mem::take(&mut self.too_long);
                events.extend(serde_json::from_slice(&data).ok().filter(|_| whole));
            } else if let Some(data) = line.strip_prefix(b"data:") {
                if !self.data.is_empty() {
                    self.data.push(b'\n');
                }
                self.data
                    .extend_from_slice(data.strip_prefix(b" ").unwrap_or(data));
            }
        }
        events
    }
}
