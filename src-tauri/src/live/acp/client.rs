//! JSON-RPC with one CLI process: calls with deadlines, and a reader that turns everything
//! else into events.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use super::super::driver::{DriverEvent, DriverSink};
use super::super::places;
use super::super::process::{ExitInfo, LineProcess, Lines, ProcessHandle};
use super::super::redact::Part;
use super::mapping::{Mapper, Moment};

/// How long a process may take to end once its output has.
const EXIT_GRACE: Duration = Duration::from_secs(5);

/// Where the CLI's lines come from.
pub(super) trait Incoming: Send + 'static {
    /// Safe to drop half-way.
    fn next(&mut self) -> impl Future<Output = Option<String>> + Send;
    /// Called once the lines have ended; returns when the process is gone.
    fn exit(self) -> impl Future<Output = ExitInfo> + Send;
}

pub(super) struct ProcessLines {
    pub lines: Lines,
    pub handle: ProcessHandle,
    /// Weak, so that dropping the driver still ends the process.
    pub process: Weak<LineProcess>,
}

impl Incoming for ProcessLines {
    async fn next(&mut self) -> Option<String> {
        self.lines.next().await
    }

    async fn exit(self) -> ExitInfo {
        self.handle.close_stdin();
        if self.handle.wait(EXIT_GRACE).await.is_none() {
            if let Some(process) = self.process.upgrade() {
                process.kill().await;
            }
        }
        let gone = self.handle.wait(EXIT_GRACE).await;
        gone.unwrap_or_else(|| ExitInfo {
            code: None,
            stderr_tail: self.handle.stderr_tail(),
        })
    }
}

pub(super) struct Outgoing {
    line: String,
    written: Option<oneshot::Sender<()>>,
}

/// Writes what the client queues. It is a task of its own because the reader may queue an
/// answer, and must not wait for a CLI that isn't reading.
pub(super) async fn write(mut queue: mpsc::UnboundedReceiver<Outgoing>, handle: ProcessHandle) {
    while let Some(next) = queue.recv().await {
        if handle.write_line(&next.line).await.is_err() {
            return;
        }
        next.done();
    }
}

impl Outgoing {
    pub fn done(self) -> String {
        if let Some(written) = self.written {
            let _ = written.send(());
        }
        self.line
    }
}

/// Why a call has no result.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum CallError {
    Refused {
        code: i64,
        message: String,
    },
    TimedOut,
    /// A message for the running turn found none that takes one.
    NoTurn,
    /// The process or the connection is gone.
    Ended,
}

/// What the reader does with a reply before anyone waiting sees it: a later message is read
/// against what it says.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Means {
    Nothing,
    /// It names a new conversation and its options.
    NewSession,
    Options,
    Prompt,
}

struct Pending {
    means: Means,
    reply: Option<oneshot::Sender<Result<Value, CallError>>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    /// Nothing is reported until the CLI has shown that it can run live.
    Checking,
    Opening,
    Open,
    /// The driver is ending it, so its exit is no news.
    Closing,
}

struct State {
    mapper: Mapper,
    pending: HashMap<u64, Pending>,
    last_id: u64,
    stage: Stage,
    ended: bool,
}

pub(super) struct Client {
    state: Mutex<State>,
    /// Held from a change until its events are out, so two tasks can't report them in
    /// another order than they happened.
    reporting: tokio::sync::Mutex<()>,
    out: mpsc::UnboundedSender<Outgoing>,
    sink: DriverSink,
}

/// Takes a call out of the table when whoever waits for it goes away.
struct Waiting<'a> {
    client: &'a Client,
    id: u64,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.client.state().pending.remove(&self.id);
    }
}

pub(super) fn moment() -> Moment {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    Moment {
        at: Instant::now(),
        ms: since.map_or(0, |since| since.as_millis() as i64),
    }
}

impl Client {
    pub fn new(
        mapper: Mapper,
        out: mpsc::UnboundedSender<Outgoing>,
        sink: DriverSink,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                mapper,
                pending: HashMap::new(),
                last_id: 0,
                stage: Stage::Checking,
                ended: false,
            }),
            reporting: tokio::sync::Mutex::new(()),
            out,
            sink,
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self, mut message: Value, written: Option<oneshot::Sender<()>>) {
        message["jsonrpc"] = json!("2.0");
        let line = message.to_string();
        let _ = self.out.send(Outgoing { line, written });
    }

    /// Sends a request and waits for its result, at most `limit`.
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
        means: Means,
    ) -> Result<Value, CallError> {
        let (sender, reply) = oneshot::channel();
        let id = {
            let mut state = self.state();
            if state.ended {
                return Err(CallError::Ended);
            }
            state.last_id += 1;
            let id = state.last_id;
            let reply = Some(sender);
            state.pending.insert(id, Pending { means, reply });
            self.write(
                json!({ "id": id, "method": method, "params": params }),
                None,
            );
            id
        };
        let _waiting = Waiting { client: self, id };
        let answered = tokio::time::timeout(limit, reply).await;
        match answered {
            Ok(result) => result.unwrap_or(Err(CallError::Ended)),
            Err(_) => Err(CallError::TimedOut),
        }
    }

    /// Sends a prompt and returns once it is written. Its answer ends the turn, or for one
    /// sent into the running turn, that message.
    pub async fn prompt(&self, blocks: Vec<Value>, steer: Option<&str>) -> Result<(), CallError> {
        let (sender, written) = oneshot::channel();
        let id = {
            let mut state = self.state();
            if state.ended {
                return Err(CallError::Ended);
            }
            // Under the lock that adds it: the reader may end the turn at any moment, and a
            // message after that would start one nobody asked for.
            if steer.is_some() && !state.mapper.takes_steers() {
                return Err(CallError::NoTurn);
            }
            state.last_id += 1;
            let id = state.last_id;
            let means = Means::Prompt;
            state.pending.insert(id, Pending { means, reply: None });
            state.mapper.prompted(id, steer.map(str::to_string));
            let params = json!({ "sessionId": state.mapper.session, "prompt": blocks });
            let method = "session/prompt";
            self.write(
                json!({ "id": id, "method": method, "params": params }),
                Some(sender),
            );
            id
        };
        if written.await.is_err() {
            let mut state = self.state();
            state.pending.remove(&id);
            state.mapper.unprompted(id);
            return Err(CallError::Ended);
        }
        self.with(Mapper::announce).await;
        Ok(())
    }

    /// Runs `change` on the conversation and delivers what it led to.
    pub async fn with<R>(&self, change: impl FnOnce(&mut Mapper) -> R) -> R {
        let _reporting = self.reporting.lock().await;
        let (result, events) = self.apply(change);
        self.deliver(events).await;
        result
    }

    /// Runs a change that reports nothing, so it needn't wait for a reader that waits for
    /// the sink.
    pub fn at_once<R>(&self, change: impl FnOnce(&mut Mapper) -> R) -> R {
        let mut state = self.state();
        let result = change(&mut state.mapper);
        self.send_answers(&mut state.mapper);
        result
    }

    pub fn read<R>(&self, look: impl FnOnce(&Mapper) -> R) -> R {
        look(&self.state().mapper)
    }

    fn send_answers(&self, mapper: &mut Mapper) {
        for answer in mapper.take_answers() {
            self.write(answer, None);
        }
    }

    fn apply<R>(&self, change: impl FnOnce(&mut Mapper) -> R) -> (R, Vec<DriverEvent>) {
        let mut state = self.state();
        let result = change(&mut state.mapper);
        self.send_answers(&mut state.mapper);
        let events = state.mapper.take_events();
        let quiet = matches!(state.stage, Stage::Checking | Stage::Closing);
        // The exit is the last event, whoever else is still busy with the conversation.
        let quiet = quiet || state.ended;
        (result, if quiet { Vec::new() } else { events })
    }

    /// The lines have ended: reports what was open, and tells whoever waits for a reply.
    async fn end(&self) {
        let _reporting = self.reporting.lock().await;
        let (_, events) = self.apply(|mapper| mapper.ended(moment()));
        {
            let mut state = self.state();
            state.ended = true;
            state.pending.clear();
        }
        self.deliver(events).await;
    }

    async fn deliver(&self, events: Vec<DriverEvent>) {
        for event in events {
            self.sink.send(event).await;
        }
    }

    pub fn is_ended(&self) -> bool {
        self.state().ended
    }

    #[cfg(test)]
    pub fn waiting_calls(&self) -> usize {
        self.state().pending.len()
    }

    /// The CLI can run live: events count from here on.
    pub fn start_reporting(&self) {
        self.state().stage = Stage::Opening;
    }

    /// The open is complete: from here on an exit is reported. False when the process is
    /// already gone, which the open then reports itself.
    pub fn opened(&self) -> bool {
        let mut state = self.state();
        if !state.ended {
            state.stage = Stage::Open;
        }
        !state.ended
    }

    pub fn closing(&self) {
        let mut state = self.state();
        state.stage = Stage::Closing;
        state.ended = true;
        state.pending.clear();
    }

    async fn take_line(&self, line: &str) {
        let _reporting = self.reporting.lock().await;
        let events = self.take_in(line);
        self.deliver(events).await;
    }

    /// Takes one line in and returns the events it led to.
    fn take_in(&self, line: &str) -> Vec<DriverEvent> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        let id = message.get("id").filter(|id| !id.is_null());
        let params = &message["params"];
        let now = moment();
        if let Some(method) = message["method"].as_str() {
            let change = |mapper: &mut Mapper| match id {
                Some(id) => mapper.asked(id.clone(), method, params, now),
                None => mapper.notified(method, params, now),
            };
            return self.apply(change).1;
        }
        let Some(id) = id.and_then(Value::as_u64) else {
            return Vec::new();
        };
        let Some(pending) = self.state().pending.remove(&id) else {
            return Vec::new();
        };
        let result = match message.get("error").filter(|error| !error.is_null()) {
            Some(error) => Err(CallError::Refused {
                code: error["code"].as_i64().unwrap_or(0),
                message: error["message"].as_str().unwrap_or_default().to_string(),
            }),
            None => Ok(message["result"].clone()),
        };
        let ((), events) = self.apply(|mapper| match (pending.means, &result) {
            (Means::Prompt, _) => mapper.answered(id, result.clone(), now),
            (Means::NewSession, Ok(reply)) => {
                mapper.session = reply["sessionId"].as_str().map(str::to_string);
                mapper.configured(reply);
            }
            (Means::Options, Ok(reply)) => mapper.configured(reply),
            _ => {}
        });
        if let Some(waiting) = pending.reply {
            let _ = waiting.send(result);
        }
        events
    }
}

/// Reads until the lines end, then reports the exit, last and once.
///
/// It may wait for the sink: the engine drains that while it waits for the driver.
pub(super) async fn read(mut incoming: impl Incoming, client: Arc<Client>) {
    loop {
        let due = client.read(Mapper::due);
        let timer = async {
            match due {
                Some(due) => tokio::time::sleep_until(due).await,
                None => std::future::pending().await,
            }
        };
        let line = tokio::select! {
            line = incoming.next() => line,
            () = timer => {
                client.with(|mapper| mapper.tick(moment())).await;
                continue;
            }
        };
        let Some(line) = line else { break };
        client.take_line(&line).await;
        // No line is read meanwhile, so a request is shown before anything that came after it.
        while let Some(look) = client.at_once(Mapper::take_look) {
            let places = places::look_and_read(look.folder.clone(), look.paths.clone()).await;
            let change = |mapper: &mut Mapper| mapper.looked(look, &places, moment());
            client.with(change).await;
        }
    }
    client.end().await;
    let exit = incoming.exit().await;
    let reports = client.state().stage == Stage::Open;
    if reports {
        let stderr_tail = client.read(|mapper| mapper.redact(&exit.stderr_tail, Part::Tail));
        let code = exit.code;
        client
            .sink
            .send(DriverEvent::Exited { code, stderr_tail })
            .await;
    }
}
