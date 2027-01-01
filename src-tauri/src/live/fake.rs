//! A scripted driver for the actor's tests.
//!
//! A test registers a `Script` under the conversation's id before the actor opens it, so tests
//! in one process never share one.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::{watch, Semaphore};

use super::contract::{
    AttachmentSupport, Capabilities, Interrupt, Permission, QuestionSupport, Reply, Request,
};
use super::driver::{
    Applied, DriverEvent, DriverSink, OpenRequest, TurnInput, TurnSettings, WhenFlagged,
};
use crate::error::{AppError, AppResult};

/// How long a test waits for something that must happen. Some of them run real git, which a
/// busy computer slows down a lot.
pub const HANG_GUARD: Duration = Duration::from_secs(60);

/// One call the actor made, with the arguments a test compares.
#[derive(Debug, Clone, PartialEq)]
pub enum Call {
    Open {
        native_id: Option<String>,
        instructions: String,
    },
    StartTurn {
        turn_id: String,
        text: String,
        attachments: Vec<PathBuf>,
        held_files: Vec<String>,
        instructions: Option<String>,
        model: String,
        when_flagged: WhenFlagged,
    },
    Steer {
        item_id: String,
        text: String,
    },
    Interrupt,
    StopItem {
        item_id: String,
    },
    Reply {
        request: Box<Request>,
        reply: Reply,
    },
    Configure {
        settings: TurnSettings,
    },
    Fork {
        after: Option<String>,
    },
    Rewind {
        to: Option<String>,
    },
    Close,
}

impl Call {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Open { .. } => "open",
            Self::StartTurn { .. } => "startTurn",
            Self::Steer { .. } => "steer",
            Self::Interrupt => "interrupt",
            Self::StopItem { .. } => "stopItem",
            Self::Reply { .. } => "reply",
            Self::Configure { .. } => "configure",
            Self::Fork { .. } => "fork",
            Self::Rewind { .. } => "rewind",
            Self::Close => "close",
        }
    }
}

#[derive(Default)]
struct State {
    calls: Vec<Call>,
    /// The open connection's.
    sink: Option<DriverSink>,
    /// One per `open`; the last one repeats.
    capabilities: VecDeque<Capabilities>,
    /// Sent before the named call returns.
    during: HashMap<&'static str, Vec<DriverEvent>>,
    failures: HashMap<&'static str, String>,
    holds: HashMap<&'static str, Arc<Semaphore>>,
    applied: Option<Applied>,
    unsure_of_permission: bool,
    model: Option<String>,
    forked: Option<String>,
    rewinds: bool,
}

struct Shared {
    state: Mutex<State>,
    changed: watch::Sender<usize>,
}

/// The test's side of a fake connection. It outlives the connection: a reopen by the same
/// conversation id goes on with the same script.
#[derive(Clone)]
pub struct Script(Arc<Shared>);

static SCRIPTS: LazyLock<Mutex<HashMap<String, Script>>> = LazyLock::new(Mutex::default);

fn scripts() -> MutexGuard<'static, HashMap<String, Script>> {
    SCRIPTS.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn capabilities() -> Capabilities {
    Capabilities {
        live: true,
        steer: true,
        interrupt: Interrupt::Clean,
        stop_item: true,
        approvals: true,
        questions: QuestionSupport::Blocking,
        decline_feedback: true,
        permissions: vec![Permission::AskAll, Permission::EditFreely, Permission::Full],
        auto_models: None,
        auto_pending: false,
        permission_live: true,
        model_live: true,
        access_live: true,
        move_folder: true,
        fork: true,
        rewind: true,
        tasks: true,
        subagents: true,
        reasoning: true,
        tool_output: true,
        attachments: AttachmentSupport {
            images: true,
            files: true,
        },
        mcp: true,
        web: true,
        goal: false,
        usage: true,
        limits: true,
        notes: Vec::new(),
    }
}

impl Script {
    pub fn register(conversation_id: &str) -> Self {
        let script = Self(Arc::new(Shared {
            state: Mutex::default(),
            changed: watch::channel(0).0,
        }));
        scripts().insert(conversation_id.to_string(), script.clone());
        script
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Reports `event` on the open connection.
    pub async fn emit(&self, event: DriverEvent) {
        let sink = self.state().sink.clone().expect("a connection is open");
        sink.send(event).await;
    }

    /// The open connection's way to report, which a test may keep past its end.
    pub fn sink(&self) -> DriverSink {
        self.state().sink.clone().expect("a connection is open")
    }

    pub fn calls(&self) -> Vec<Call> {
        self.state().calls.clone()
    }

    /// The names of the calls so far, in order.
    pub fn names(&self) -> Vec<&'static str> {
        self.state().calls.iter().map(Call::name).collect()
    }

    /// Waits until `name` was called `times` times, and returns the last of them.
    pub async fn called(&self, name: &str, times: usize) -> Call {
        let mut changed = self.0.changed.subscribe();
        let wait = async {
            loop {
                changed.borrow_and_update();
                let calls = self.calls();
                let mut found = calls.iter().filter(|call| call.name() == name);
                if let Some(call) = found.nth(times - 1) {
                    return call.clone();
                }
                changed.changed().await.expect("the script lives");
            }
        };
        tokio::time::timeout(HANG_GUARD, wait)
            .await
            .unwrap_or_else(|_| panic!("no call {times} of {name}: {:?}", self.names()))
    }

    /// What the next connections can do, one after the other.
    pub fn set_capabilities(&self, capabilities: impl IntoIterator<Item = Capabilities>) {
        self.state().capabilities = capabilities.into_iter().collect();
    }

    /// Sends `events` from inside every later call of `name`, before it returns.
    pub fn during(&self, name: &'static str, events: Vec<DriverEvent>) {
        self.state().during.insert(name, events);
    }

    /// Every later call of `name` fails with `message`.
    pub fn fail(&self, name: &'static str, message: &str) {
        self.state().failures.insert(name, message.to_string());
    }

    /// Makes `name` work again.
    pub fn mend(&self, name: &'static str) {
        self.state().failures.remove(name);
    }

    /// Every later call of `name` waits for one `release`.
    pub fn hold(&self, name: &'static str) {
        let gate = Arc::new(Semaphore::new(0));
        self.state().holds.insert(name, gate);
    }

    pub fn release(&self, name: &'static str) {
        self.state().holds[name].add_permits(1);
    }

    pub fn set_applied(&self, applied: Applied) {
        self.state().applied = Some(applied);
    }

    /// Whether the process may be at another permission than it was last known to have.
    pub fn set_unsure_of_permission(&self, is_unsure: bool) {
        self.state().unsure_of_permission = is_unsure;
    }

    /// The model the process has from now on, whatever it is told. Without it the driver names none.
    pub fn set_model(&self, model: &str) {
        self.state().model = Some(model.to_string());
    }

    pub fn set_forked(&self, native_id: Option<&str>) {
        self.state().forked = native_id.map(str::to_string);
    }

    pub fn set_rewinds(&self, rewinds: bool) {
        self.state().rewinds = rewinds;
    }

    async fn run(&self, call: Call) -> AppResult<()> {
        let name = call.name();
        let (events, sink, hold) = {
            let mut state = self.state();
            state.calls.push(call);
            let events = state.during.get(name).cloned().unwrap_or_default();
            (events, state.sink.clone(), state.holds.get(name).cloned())
        };
        self.0.changed.send_modify(|count| *count += 1);
        if let Some(sink) = sink {
            for event in events {
                sink.send(event).await;
            }
        }
        if let Some(hold) = hold {
            hold.acquire().await.expect("never closed").forget();
        }
        match self.state().failures.get(name) {
            Some(message) => Err(AppError::Command(message.clone())),
            None => Ok(()),
        }
    }
}

pub struct Fake(Script);

impl Fake {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        let id = &request.conversation.id;
        let script = scripts().get(id).cloned();
        let script =
            script.ok_or_else(|| AppError::Command(format!("no script is registered for {id}")))?;
        script.state().sink = Some(sink);
        let call = Call::Open {
            native_id: request.conversation.native_id,
            instructions: request.instructions,
        };
        script.run(call).await?;
        let capabilities = {
            let mut state = script.state();
            match state.capabilities.len() {
                0 => capabilities(),
                1 => state.capabilities[0].clone(),
                _ => state.capabilities.pop_front().expect("more than one"),
            }
        };
        Ok((Self(script), capabilities))
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        let call = Call::StartTurn {
            turn_id: input.turn_id,
            text: input.text,
            attachments: input.attachments,
            held_files: input.held_files,
            instructions: input.instructions,
            model: input.settings.model,
            when_flagged: input.when_flagged,
        };
        self.0.run(call).await
    }

    pub async fn steer(
        &mut self,
        item_id: &str,
        text: &str,
        _attachments: &[PathBuf],
    ) -> AppResult<()> {
        let (item_id, text) = (item_id.to_string(), text.to_string());
        self.0.run(Call::Steer { item_id, text }).await
    }

    pub async fn interrupt(&mut self) -> AppResult<()> {
        self.0.run(Call::Interrupt).await
    }

    pub async fn stop_item(&mut self, item_id: &str) -> AppResult<()> {
        let item_id = item_id.to_string();
        self.0.run(Call::StopItem { item_id }).await
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        let (request, reply) = (request.clone(), reply.clone());
        let request = Box::new(request);
        self.0.run(Call::Reply { request, reply }).await
    }

    pub async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        let settings = next.clone();
        self.0.run(Call::Configure { settings }).await?;
        Ok(self.0.state().applied.unwrap_or(Applied::Now))
    }

    pub fn is_unsure_of_permission(&self) -> bool {
        self.0.state().unsure_of_permission
    }

    pub fn model(&self) -> Option<String> {
        self.0.state().model.clone()
    }

    pub async fn fork(&mut self, after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        let after = after_native_turn.map(str::to_string);
        self.0.run(Call::Fork { after }).await?;
        Ok(self.0.state().forked.clone())
    }

    pub async fn rewind(&mut self, to_native_turn: Option<&str>) -> AppResult<bool> {
        let to = to_native_turn.map(str::to_string);
        self.0.run(Call::Rewind { to }).await?;
        Ok(self.0.state().rewinds)
    }

    pub async fn close(self) {
        let _ = self.0.run(Call::Close).await;
    }
}
