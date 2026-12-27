//! JSON-RPC with one `codex app-server`: requests with deadlines, and a reader that turns
//! everything else into events.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};

use super::super::driver::{DriverEvent, DriverSink};
use super::super::process::{ExitInfo, LineProcess, Lines, ProcessHandle};
use super::super::proposed::all_on_disk_in_time;
use super::super::redact::{redact, Part};
use super::mapping::Mapper;
use super::settings::Contradiction;
use crate::error::AppError;

/// How long a process may take to exit once its input or output has ended.
pub(super) const EXIT_GRACE: Duration = Duration::from_secs(2);

/// How long a turn's start waits past its limit for a process that is being ended. Longer than
/// `Incoming::exit` takes, so only an end that hangs reaches it. It runs once more for an end
/// that begins while the start already waits for its turn to report.
const ENDING_LIMIT: Duration = Duration::from_secs(10);

/// Where the app-server's lines come from.
pub(super) trait Incoming: Send + 'static {
    fn next(&mut self) -> impl Future<Output = Option<String>> + Send;
    /// Called once nothing more is read; returns when the process is gone. `at_once` leaves it
    /// no time to finish what it does.
    fn exit(self, at_once: bool) -> impl Future<Output = ExitInfo> + Send;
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

    async fn exit(self, at_once: bool) -> ExitInfo {
        self.handle.close_stdin();
        if at_once || self.handle.wait(EXIT_GRACE).await.is_none() {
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

/// Writes what the client queues. It is a task of its own because the reader may queue an
/// answer, and must not wait for a CLI that isn't reading.
pub(super) async fn write(mut queue: mpsc::UnboundedReceiver<String>, handle: ProcessHandle) {
    while let Some(line) = queue.recv().await {
        if handle.write_line(&line).await.is_err() {
            return;
        }
    }
}

/// Why a request has no result.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum CallError {
    Refused {
        message: String,
    },
    TimedOut,
    /// The process or the connection is gone.
    Ended,
    /// GitDesktop ended it, because Codex doesn't hold to the policy sent.
    Contradicted(Contradiction),
}

impl CallError {
    /// `doing` completes "Codex couldn't …".
    pub fn into_app_error(self, doing: &str) -> AppError {
        AppError::Command(match self {
            Self::Refused { message } => format!("Codex couldn't {doing}: {message}"),
            Self::TimedOut => format!("Codex couldn't {doing}: it didn't answer in time."),
            Self::Ended => format!("Codex couldn't {doing}: its process has ended."),
            Self::Contradicted(contradiction) => return contradiction.into(),
        })
    }
}

/// What the reader does with a reply before anyone waiting sees it. A later message is read
/// against what it says, so this can't wait for the caller to wake up.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Means {
    Nothing,
    /// The reply names the conversation's thread.
    Thread,
    /// The reply names our turn.
    Turn,
    Limits,
}

struct Pending {
    means: Means,
    reply: Option<oneshot::Sender<Result<Value, CallError>>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    /// Nothing is reported until the version says this can be a live session.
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
    /// another order than they happened. That includes the end of a process that comes first.
    reporting: tokio::sync::Mutex<()>,
    out: mpsc::UnboundedSender<String>,
    sink: DriverSink,
    given_up: Notify,
}

impl Client {
    pub fn new(mapper: Mapper, out: mpsc::UnboundedSender<String>, sink: DriverSink) -> Arc<Self> {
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
            given_up: Notify::new(),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self, message: &Value) {
        let _ = self.out.send(message.to_string());
    }

    pub fn notify(&self, method: &str) {
        self.write(&json!({ "method": method }));
    }

    /// Sends a request and waits for its result, at most `limit`. A turn's start can take
    /// longer: it waits its turn to report, and for a process that broke its policy to end.
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
        means: Means,
    ) -> Result<Value, CallError> {
        let (sender, mut reply) = oneshot::channel();
        let id = self
            .request(method, params, means, Some(sender))
            .ok_or_else(|| self.ended())?;
        let result = match tokio::time::timeout(limit, &mut reply).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(CallError::Ended),
            Err(_) if means == Means::Turn => self.start_at_its_limit(id, reply).await,
            Err(_) if self.state().pending.remove(&id).is_none() => {
                // The reader took the answer just now, and may have acted on it.
                reply.await.unwrap_or(Err(CallError::Ended))
            }
            // Codex is being ended, which can take longer than this call may.
            Err(_) if self.contradiction().is_some() => Err(CallError::Ended),
            Err(_) => Err(CallError::TimedOut),
        };
        result.map_err(|error| match error {
            CallError::Refused { message } => CallError::Refused {
                message: self.redact(&message),
            },
            CallError::Ended => self.ended(),
            other => other,
        })
    }

    /// What an unanswered `turn/start` comes to. The engine takes the turn for over once this
    /// returns, so after a contradiction it waits until the process is gone: `end` then drops
    /// the request, which stays in `pending` for that.
    async fn start_at_its_limit(
        &self,
        id: u64,
        mut reply: oneshot::Receiver<Result<Value, CallError>>,
    ) -> Result<Value, CallError> {
        // A block of its own: the lock can be handed to a future nobody polls any more, and the
        // reader would never get it back to end the process.
        let reporting = {
            // One future throughout, since a new one starts at the end of the queue.
            let mut lock = std::pin::pin!(self.reporting.lock());
            loop {
                if self.contradiction().is_some() {
                    break None;
                }
                tokio::select! {
                    biased;
                    // Dropped when the process ends by itself, and a turn that began still counts.
                    answer = &mut reply, if !reply.is_terminated() => {
                        if let Ok(answer) = answer {
                            return answer;
                        }
                    }
                    reporting = &mut lock => break Some(reporting),
                    // Whoever holds it may be ending the process by now.
                    () = tokio::time::sleep(ENDING_LIMIT) => {}
                }
            }
        };
        if let Some(_reporting) = reporting {
            if let Ok(answer) = reply.try_recv() {
                return answer;
            }
            // A contradiction is recorded only under this lock, so none comes in between.
            let was_open = {
                let mut state = self.state();
                let is_right = state.mapper.contradiction().is_none();
                is_right.then(|| state.pending.remove(&id).is_some())
            };
            if let Some(was_open) = was_open {
                let (began, events) = self.apply(Mapper::unanswered);
                self.deliver(events).await;
                return match began {
                    Some(turn) => Ok(json!({ "turn": { "id": turn } })),
                    None if was_open => {
                        // It may still start, and nothing would say that it is ours.
                        self.give_up();
                        Err(CallError::TimedOut)
                    }
                    None => Err(CallError::Ended),
                };
            }
        }
        if reply.is_terminated() {
            return Err(CallError::Ended);
        }
        let answer = tokio::time::timeout(ENDING_LIMIT, reply).await;
        answer.map_or(Err(CallError::Ended), |answer| {
            answer.unwrap_or(Err(CallError::Ended))
        })
    }

    /// Sends a request without waiting for its reply.
    pub fn send(&self, method: &str, params: Value, means: Means) {
        self.request(method, params, means, None);
    }

    fn request(
        &self,
        method: &str,
        params: Value,
        means: Means,
        reply: Option<oneshot::Sender<Result<Value, CallError>>>,
    ) -> Option<u64> {
        let mut state = self.state();
        // The reader records a contradiction a moment before it refuses calls.
        if state.ended || state.mapper.contradiction().is_some() {
            return None;
        }
        state.last_id += 1;
        let id = state.last_id;
        state.pending.insert(id, Pending { means, reply });
        self.write(&json!({ "id": id, "method": method, "params": params }));
        Some(id)
    }

    /// Runs `change` on the conversation and delivers what it led to.
    pub async fn with<R>(&self, change: impl FnOnce(&mut Mapper) -> R) -> R {
        let _reporting = self.reporting.lock().await;
        let (result, events) = self.apply(change);
        self.deliver(events).await;
        result
    }

    pub fn read<R>(&self, look: impl FnOnce(&Mapper) -> R) -> R {
        look(&self.state().mapper)
    }

    fn apply<R>(&self, change: impl FnOnce(&mut Mapper) -> R) -> (R, Vec<DriverEvent>) {
        let mut state = self.state();
        let result = change(&mut state.mapper);
        let (events, answers) = state.mapper.take();
        for answer in answers {
            self.write(&answer);
        }
        let quiet = matches!(state.stage, Stage::Checking | Stage::Closing);
        (result, if quiet { Vec::new() } else { events })
    }

    async fn deliver(&self, events: Vec<DriverEvent>) {
        for event in events {
            self.sink.send(event).await;
        }
    }

    pub fn redact(&self, text: &str) -> String {
        self.read(|mapper| redact(&mapper.secrets, text, Part::Whole))
    }

    pub fn is_ended(&self) -> bool {
        self.state().ended
    }

    pub fn contradiction(&self) -> Option<Contradiction> {
        self.read(Mapper::contradiction)
    }

    /// Why every call fails once the connection has ended.
    pub fn ended(&self) -> CallError {
        let contradiction = self.contradiction();
        contradiction.map_or(CallError::Ended, CallError::Contradicted)
    }

    /// The version can do live sessions: events count from here on.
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
        self.state().stage = Stage::Closing;
    }

    /// Takes one line in and returns the events it led to.
    fn take_in(&self, line: &str) -> Vec<DriverEvent> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        if message.get("method").is_some() {
            let ((), events) = self.apply(|mapper| mapper.handle(message));
            if self.contradiction().is_some() {
                // Ahead of its events: whoever hears that the turn is over can start no other here.
                self.refuse_calls();
            }
            return events;
        }
        let pending = message["id"]
            .as_u64()
            .and_then(|id| self.state().pending.remove(&id));
        let Some(pending) = pending else {
            return Vec::new();
        };
        let result = match message.get("error") {
            Some(error) => Err(CallError::Refused {
                message: error["message"]
                    .as_str()
                    .unwrap_or("it gave no reason")
                    .to_string(),
            }),
            None => Ok(message["result"].clone()),
        };
        let ((), events) = self.apply(|mapper| match (pending.means, &result) {
            (Means::Nothing, _) => {}
            (Means::Thread, Ok(reply)) => {
                if let Some(id) = reply["thread"]["id"].as_str() {
                    mapper.thread = Some(id.to_string());
                }
            }
            (Means::Turn, Ok(reply)) => match reply["turn"]["id"].as_str() {
                Some(id) => mapper.accepted(id),
                None => mapper.refused(),
            },
            (Means::Turn, Err(_)) => mapper.refused(),
            (Means::Limits, Ok(reply)) => {
                let by_id = reply["rateLimitsByLimitId"].as_object();
                let by_id = by_id.into_iter().flat_map(|limits| limits.values());
                mapper.limits(std::iter::once(&reply["rateLimits"]).chain(by_id));
            }
            (Means::Thread | Means::Limits, Err(_)) => {}
        });
        if let Some(waiting) = pending.reply {
            let _ = waiting.send(result);
        }
        events
    }

    /// Ends the connection from this side: every call fails from here on, and the reader ends
    /// the process and reports its exit.
    fn give_up(&self) {
        self.end();
        self.given_up.notify_one();
    }

    /// Every new call fails. Those that wait for a reply go on waiting until `end`.
    fn refuse_calls(&self) {
        self.state().ended = true;
    }

    /// Nothing more will be read: whoever waits for a reply is told.
    fn end(&self) {
        let mut state = self.state();
        state.ended = true;
        state.pending.clear();
    }
}

/// Reads until the lines end, then reports the exit, last and once.
///
/// It may wait for the sink: the engine drains that while it waits for the driver.
pub(super) async fn read(mut incoming: impl Incoming, client: Arc<Client>) {
    let mut last = None;
    loop {
        let line = tokio::select! {
            biased;
            () = client.given_up.notified() => None,
            line = incoming.next() => line,
        };
        let Some(line) = line else { break };
        // Ahead of the lock: the disk may take its time, and a Stop needs that one.
        let needed = client.read(|mapper| Some((mapper.folder.clone(), mapper.needs(&line)?)));
        if let Some((folder, (request, paths))) = needed {
            let holds = all_on_disk_in_time(folder, paths).await;
            client.state().mapper.found(request, holds);
        }
        let reporting = client.reporting.lock().await;
        let events = client.take_in(&line);
        if client.contradiction().is_some() {
            // The sink may be full, and Codex mustn't run on by another policy until it isn't.
            last = Some((reporting, events));
            break;
        }
        client.deliver(events).await;
        if client.is_ended() {
            break;
        }
    }
    match last {
        // The engine takes a turn for over once its start has failed, and until its process has
        // ended Codex can still work in this one.
        Some(_) => client.refuse_calls(),
        None => client.end(),
    }
    // What Codex lets through by another policy mustn't run on.
    let contradiction = client.contradiction();
    let exit = incoming.exit(contradiction.is_some()).await;
    client.end();
    if let Some((_reporting, events)) = last {
        client.deliver(events).await;
    }
    let reports = client.state().stage == Stage::Open;
    if reports {
        client
            .sink
            .send(DriverEvent::Exited {
                code: exit.code,
                // A turn that is still open for the engine ends with this text.
                stderr_tail: match contradiction {
                    Some(contradiction) => contradiction.sentence().into(),
                    None => {
                        client.read(|mapper| redact(&mapper.secrets, &exit.stderr_tail, Part::Tail))
                    }
                },
            })
            .await;
    }
}
