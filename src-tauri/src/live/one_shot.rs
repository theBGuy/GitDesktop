//! Runs one CLI process per turn behind a connection: container sessions, and a CLI that can't
//! hold a live one.
//!
//! It drives `agent::agent_session`, which shares its parts with reviews, and maps that runner's
//! `ReviewEvent`s.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tauri::Manager;
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::JoinHandle;

use super::contract::{
    Access, Agent, AttachmentSupport, Capabilities, CapabilityNote, Conversation, DeltaField,
    Interrupt, Item, Outcome, Permission, QuestionSupport, Reply, Request, ToolKind, ToolStatus,
    Withheld,
};
use super::driver::{
    Applied, DriverEvent, DriverSink, OpenRequest, ResolvedMcp, TurnInput, TurnSettings,
};
use super::launch;
use super::redact::{redact, Part, Secrets};
use crate::agent::{
    has_blank_line, EventSink, ReviewEvent, RunLimits, SharedSink, ERROR_TEXT_MAX_CHARS,
    NOTICE_CUSTOM_IMAGE_UNUSED, NOTICE_SESSION_REKEY, NOTICE_SESSION_RESET, NOTICE_SIGN_INS_COPIED,
};
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::opencode2::{classify_version, Cli};
use crate::state::AppState;

pub(crate) mod attached;
#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests;

/// Everything one turn's process is started with. No `Debug`: the servers hold secrets.
struct Run {
    agent: Agent,
    model: String,
    effort: String,
    instructions: String,
    prompt: String,
    cwd: String,
    conversation_id: String,
    /// Claude's and Copilot's conversation, which they let us name.
    cli_id: Option<String>,
    run_id: String,
    resume: bool,
    read_only: bool,
    web: bool,
    container: bool,
    /// The other agents' conversation, which they name themselves.
    native_id: Option<String>,
    mcp: Vec<ResolvedMcp>,
    limits: RunLimits,
}

type RunEnd = AppResult<Option<ReviewEvent>>;
type Runner =
    Arc<dyn Fn(Run, SharedSink) -> Pin<Box<dyn Future<Output = RunEnd> + Send>> + Send + Sync>;
/// Ends the run of this id. It may come before the run registers.
type Cancel = Arc<dyn Fn(&str) + Send + Sync>;
type Names = Pin<Box<dyn Future<Output = AppResult<Vec<String>>> + Send>>;
/// Asks which MCP servers a host Copilot would start by itself, for these settings.
type Servers = Arc<dyn Fn(TurnSettings) -> Names + Send + Sync>;

fn runner_of(app: tauri::AppHandle) -> (Runner, Cancel) {
    let cancelling = app.clone();
    let runner: Runner = Arc::new(move |run, sink| {
        let app = app.clone();
        Box::pin(async move {
            let kind = match run.agent {
                Agent::Claude => "claude",
                Agent::Codex => "codex",
                Agent::Copilot => "copilot",
                Agent::Opencode => "opencode",
                Agent::Antigravity => "antigravity",
                Agent::Unknown => "unknown",
            };
            let state = app.state::<AppState>();
            crate::agent::agent_session(
                app.clone(),
                state,
                kind.into(),
                run.model,
                run.effort,
                run.instructions,
                run.prompt,
                run.cwd,
                run.conversation_id,
                run.cli_id,
                run.run_id,
                run.resume,
                run.read_only,
                run.web,
                run.container.then(|| "container".to_string()),
                run.native_id,
                Some(run.mcp.into_iter().map(|server| server.0).collect()),
                run.limits,
                sink,
            )
            .await
        })
    });
    let cancel: Cancel =
        Arc::new(move |run_id| cancelling.state::<AppState>().cancel_agent(run_id));
    (runner, cancel)
}

fn servers_of(app: tauri::AppHandle) -> Servers {
    Arc::new(move |settings| {
        let app = app.clone();
        Box::pin(async move { launch::copilots_servers_of(&app, &settings).await })
    })
}

/// Boxed, so a `Connection` stays small.
pub struct OneShot(Box<Held>);

struct Held {
    runner: Runner,
    cancel: Cancel,
    sink: DriverSink,
    agent: Agent,
    container: bool,
    /// Asked ahead of every run, since each is a process of its own: Copilot on the host alone.
    copilots_own: Option<Servers>,
    /// What the launch adds to every run of Codex.
    codex_temp: Option<PathBuf>,
    conversation_id: String,
    instructions: String,
    /// What `configure` compares with.
    settings: TurnSettings,
    shared: Arc<Shared>,
    task: Option<JoinHandle<()>>,
    /// Said once per connection.
    told_mcp: bool,
}

/// What the driver and the task of its run both change.
struct Shared {
    state: Mutex<State>,
    /// Held over sending `Fresh`, so nothing about the same turn overtakes it.
    ordered: tokio::sync::Mutex<()>,
    /// True once the connection closes: from then on nothing is sent.
    closed: watch::Sender<bool>,
}

struct State {
    phase: Phase,
    native_id: Option<String>,
    /// The next id a run reports takes the place of one that is gone.
    replaces: bool,
    /// The last note about a Dockerfile that can't be used. Every run sends it, and it shows once
    /// per connection and reason.
    unused_image: Option<String>,
}

enum Phase {
    Idle,
    Running {
        run_id: String,
        stopped: bool,
        /// Told of the Stop too, for what comes ahead of the run.
        stop: Arc<Notify>,
    },
    /// `Fresh` is out, and the engine is about to start the same turn again.
    Fresh,
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Gives up when the connection closes, so closing never waits for a full sink.
    async fn send(&self, sink: &DriverSink, event: DriverEvent) {
        let mut closed = self.closed.subscribe();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => {}
            _ = sink.send(event) => {}
        }
    }
}

impl OneShot {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        let Some(app) = request.app.clone() else {
            return Err(AppError::Command(
                "The one-shot runner needs the app it runs in.".into(),
            ));
        };
        let own = (request.agent == Agent::Copilot && request.launch.container.is_none())
            .then(|| servers_of(app.clone()));
        Ok(Self::with(request, sink, runner_of(app), own))
    }

    /// Starts nothing and sends nothing.
    fn with(
        request: OpenRequest,
        sink: DriverSink,
        (runner, cancel): (Runner, Cancel),
        copilots_own: Option<Servers>,
    ) -> (Self, Capabilities) {
        let OpenRequest {
            agent,
            launch,
            conversation,
            settings,
            instructions,
            ..
        } = request;
        let Conversation { id, native_id, .. } = conversation;
        let container = launch.container.is_some();
        let capabilities = launch::one_shot_abilities(agent, &launch, settings.access);
        let mut env = launch.env.into_iter();
        let held = Held {
            runner,
            cancel,
            sink,
            agent,
            container,
            copilots_own,
            codex_temp: env
                .find(|(name, _)| *name == crate::agent::temp_names()[0])
                .map(|(_, folder)| folder.into()),
            conversation_id: id,
            instructions,
            settings,
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    phase: Phase::Idle,
                    native_id: native_id.filter(|id| !id.trim().is_empty()),
                    replaces: false,
                    unused_image: None,
                }),
                ordered: tokio::sync::Mutex::new(()),
                closed: watch::Sender::new(false),
            }),
            task: None,
            told_mcp: false,
        };
        (Self(Box::new(held)), capabilities)
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        let settings = &input.settings;
        if settings.access == Access::Edit
            && !permissions(self.0.agent, self.0.container).contains(&settings.permission)
        {
            return Err(AppError::AgentSession {
                code: AgentSessionRefusal::PermissionNotOffered,
                message: format!(
                    "{} can't hold to this permission while it runs one turn at a time. Pick another one.",
                    name_of(self.0.agent)
                ),
            });
        }
        let run_id = uuid::Uuid::new_v4().to_string();
        let stop = Arc::new(Notify::new());
        let native_id = {
            let mut state = self.0.shared.state();
            if matches!(state.phase, Phase::Running { .. }) {
                return Err(AppError::AgentSession {
                    code: AgentSessionRefusal::Running,
                    message: format!("{} is still working.", name_of(self.0.agent)),
                });
            }
            state.phase = Phase::Running {
                run_id: run_id.clone(),
                stopped: false,
                stop: stop.clone(),
            };
            state.native_id.clone()
        };
        if let Some(instructions) = &input.instructions {
            self.0.instructions = instructions.clone();
        }
        let (run, notes) = self.run_for(&input, native_id, run_id);
        let ahead = Ahead {
            notes,
            own: self
                .0
                .copilots_own
                .as_ref()
                .map(|ask| ask(input.settings.clone())),
            picked: input.settings.mcp.clone(),
            stop,
        };
        self.0.settings = input.settings;
        let turn = Turn::new(&run);
        let (shared, sink) = (self.0.shared.clone(), self.0.sink.clone());
        let calls = (self.0.runner.clone(), self.0.cancel.clone());
        self.0.task = Some(tokio::spawn(async move {
            let driving = drive(calls, shared.clone(), sink.clone(), run, turn, ahead);
            // A task of its own, so the turn gets its end even when this one panics.
            if tokio::spawn(driving).await.is_err() {
                shared.state().phase = Phase::Idle;
                let why = "GitDesktop ran into an error of its own and ended this turn. Try again.";
                let end = turn_done(Outcome::Failed, Some(why.into()), None);
                shared.send(&sink, end).await;
            }
        }));
        Ok(())
    }

    /// The process of one turn, and what to say about it first.
    fn run_for(
        &mut self,
        input: &TurnInput,
        native_id: Option<String>,
        run_id: String,
    ) -> (Run, Vec<DriverEvent>) {
        let settings = &input.settings;
        let read_only = settings.access != Access::Edit;
        let mut notes = Vec::new();
        let resume = native_id.is_some();
        let mut prompt = input.text.clone();
        if let (true, Some(instructions)) = (resume, &input.instructions) {
            prompt = format!("{instructions}\n\n{prompt}");
        }
        let picked = &settings.mcp;
        let takes_mcp = takes_mcp(self.0.agent, self.0.container);
        if !picked.is_empty() && !self.0.told_mcp {
            let text = match takes_mcp {
                false => Some(no_mcp(self.0.agent)),
                // At Never asks nothing asks anyway.
                true => read_only.then(|| mcp_runs_unasked(self.0.agent)),
            };
            if let Some(text) = text {
                self.0.told_mcp = true;
                notes.push(note("mcp", &text));
            }
        }
        let names_its_own = matches!(self.0.agent, Agent::Claude | Agent::Copilot);
        let (cli_id, native_id) = if names_its_own {
            let id = native_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            (Some(id), None)
        } else {
            (None, native_id)
        };
        let run = Run {
            agent: self.0.agent,
            model: settings.model.clone(),
            effort: settings.effort.clone(),
            instructions: self.0.instructions.clone(),
            prompt,
            cwd: settings.cwd.to_string_lossy().into_owned(),
            conversation_id: self.0.conversation_id.clone(),
            cli_id,
            run_id,
            resume,
            read_only,
            web: settings.access == Access::Research,
            container: self.0.container,
            native_id,
            mcp: if takes_mcp {
                picked.clone()
            } else {
                Vec::new()
            },
            limits: RunLimits {
                attached: input.attachments.clone(),
                held_files: input.held_files.clone(),
                ..self.limits()
            },
        };
        (run, notes)
    }

    /// All but the turn's files and Copilot's servers, which are asked for once the run is due.
    fn limits(&self) -> RunLimits {
        RunLimits {
            copilot_servers_off: None,
            codex_temp: self.0.codex_temp.clone(),
            attached: Vec::new(),
            held_files: Vec::new(),
        }
    }

    pub async fn steer(
        &mut self,
        _item_id: &str,
        _text: &str,
        _attachments: &[PathBuf],
    ) -> AppResult<()> {
        Err(AppError::Command(format!(
            "{} can't take a message while it works here.",
            name_of(self.0.agent)
        )))
    }

    /// The run ends by itself after this, with its whole process tree; the turn's end follows.
    pub async fn interrupt(&mut self) -> AppResult<()> {
        let run_id = {
            let mut state = self.0.shared.state();
            match &mut state.phase {
                Phase::Idle => return Ok(()),
                Phase::Running {
                    run_id,
                    stopped,
                    stop,
                } => {
                    *stopped = true;
                    stop.notify_one();
                    Some(run_id.clone())
                }
                Phase::Fresh => {
                    state.phase = Phase::Idle;
                    None
                }
            }
        };
        match run_id {
            Some(run_id) => (self.0.cancel)(&run_id),
            // Nothing runs that could end the turn, and the message went to a conversation that
            // was gone.
            None => {
                let _after_fresh = self.0.shared.ordered.lock().await;
                let end = unread(turn_done(Outcome::Stopped, None, None), true);
                self.0.shared.send(&self.0.sink, end).await;
            }
        }
        Ok(())
    }

    pub async fn stop_item(&mut self, _item_id: &str) -> AppResult<()> {
        Err(AppError::AgentSession {
            code: AgentSessionRefusal::NotStoppable,
            message: STOP_ENDS_ALL.into(),
        })
    }

    pub async fn reply(&mut self, _request: &Request, _reply: &Reply) -> AppResult<()> {
        Err(AppError::Command(format!(
            "{} asks nothing while it runs one turn at a time.",
            name_of(self.0.agent)
        )))
    }

    /// Another access can mean another driver, and Antigravity's folder is its home's.
    pub async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        let same = self.0.settings.access == next.access && self.0.settings.cwd == next.cwd;
        Ok(if same {
            Applied::NextTurn
        } else {
            Applied::Reopen
        })
    }

    pub async fn fork(&mut self, _after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        Ok(None)
    }

    pub async fn rewind(&mut self, _to_native_turn: Option<&str>) -> AppResult<bool> {
        Ok(false)
    }

    /// Returns once the run has: its process is gone then, and its container too.
    pub async fn close(mut self) {
        self.end();
        if let Some(task) = self.0.task.take() {
            let _ = task.await;
        }
    }

    fn end(&self) {
        self.0.shared.closed.send_replace(true);
        let run_id = match &mut self.0.shared.state().phase {
            Phase::Running {
                run_id,
                stopped,
                stop,
            } => {
                *stopped = true;
                stop.notify_one();
                Some(run_id.clone())
            }
            Phase::Idle | Phase::Fresh => None,
        };
        if let Some(run_id) = run_id {
            (self.0.cancel)(&run_id);
        }
    }
}

/// The task is left to finish: it may still be removing a container.
impl Drop for OneShot {
    fn drop(&mut self) {
        self.end();
    }
}

// --------------------------------------------------------------------- the run

/// Hands the runner's events over in order. The runner's sink can't wait, so they queue here.
struct Queue {
    events: mpsc::UnboundedSender<ReviewEvent>,
    cancel: Cancel,
    run_id: String,
}

impl EventSink for Queue {
    fn send(&self, event: ReviewEvent) {
        // The runner says so before it starts the CLI, and reads a stored cancel right before
        // it does: this run then never begins a conversation without the digest.
        if matches!(&event, ReviewEvent::Notice { code, .. } if *code == NOTICE_SESSION_RESET) {
            (self.cancel)(&self.run_id);
        }
        let _ = self.events.send(event);
    }
}

/// What comes ahead of the run.
struct Ahead {
    notes: Vec<DriverEvent>,
    own: Option<Names>,
    picked: Vec<ResolvedMcp>,
    stop: Arc<Notify>,
}

async fn drive(
    (runner, cancel): (Runner, Cancel),
    shared: Arc<Shared>,
    sink: DriverSink,
    mut run: Run,
    mut turn: Turn,
    ahead: Ahead,
) {
    for note in ahead.notes {
        shared.send(&sink, note).await;
    }
    if let Some(own) = ahead.own {
        let own = tokio::select! {
            biased;
            _ = ahead.stop.notified() => None,
            own = own => Some(own),
        };
        match own {
            Some(Ok(own)) => {
                let off = launch::without_picked(own, &ahead.picked);
                run.limits.copilot_servers_off = Some(off);
            }
            Some(Err(error)) => return finish(Err(error), turn, &shared, &sink).await,
            None => return finish(Ok(None), turn, &shared, &sink).await,
        }
    }
    let (events, mut queue) = mpsc::unbounded_channel();
    let run_id = run.run_id.clone();
    let mut running = runner(
        run,
        Arc::new(Queue {
            events,
            cancel,
            run_id,
        }),
    );
    let end = loop {
        tokio::select! {
            biased;
            Some(event) = queue.recv() => {
                for event in turn.on(event, &shared) {
                    shared.send(&sink, event).await;
                }
            }
            end = &mut running => break end,
        }
    };
    drop(running);
    while let Ok(event) = queue.try_recv() {
        for event in turn.on(event, &shared) {
            shared.send(&sink, event).await;
        }
    }
    finish(end, turn, &shared, &sink).await;
}

/// The turn's last events, or `Fresh` for a conversation the CLI lost.
async fn finish(end: RunEnd, turn: Turn, shared: &Shared, sink: &DriverSink) {
    let _ordered = shared.ordered.lock().await;
    let lost = {
        let mut state = shared.state();
        // The CLI starts after the image is chosen, so a run that heard from it got that far. One
        // that ended before says nothing of the Dockerfile.
        if turn.heard && !turn.image_unused {
            state.unused_image = None;
        }
        let stopped = matches!(state.phase, Phase::Running { stopped: true, .. });
        let lost = !stopped && turn.is_lost(&end);
        // Before the last event is out: the engine may start the next turn at once.
        if lost {
            state.phase = Phase::Fresh;
            state.native_id = None;
            state.replaces = true;
        } else {
            state.phase = Phase::Idle;
        }
        lost
    };
    let last = if lost {
        vec![turn.fresh()]
    } else {
        turn.finish(end, shared)
    };
    for event in last {
        shared.send(sink, event).await;
    }
}

// ------------------------------------------------------- the runner's events

/// One turn's events, as the runner tells them.
struct Turn {
    agent: Agent,
    /// Item ids start with it, so they stay unique over the connection's life.
    run_id: String,
    items: usize,
    /// Every text of the turn so far, the open one last.
    texts: Vec<Text>,
    open: bool,
    /// The step under way: the runner only says that one began.
    step: Option<Item>,
    /// The id GitDesktop gave a new conversation, until the CLI has answered in it.
    minted: Option<String>,
    /// What a missing conversation is named by; `None` when this run resumes none.
    resumes: Option<String>,
    /// The CLI said something, if only that it failed. Until then it may not even have started.
    heard: bool,
    spoke: bool,
    missing: bool,
    /// The run said that the repository's Dockerfile can't be used.
    image_unused: bool,
    secrets: Secrets,
}

struct Text {
    id: String,
    text: String,
}

impl Turn {
    fn new(run: &Run) -> Self {
        let id = run.cli_id.clone().or_else(|| run.native_id.clone());
        Self {
            agent: run.agent,
            run_id: run.run_id.clone(),
            items: 0,
            texts: Vec::new(),
            open: false,
            step: None,
            minted: run.cli_id.clone().filter(|_| !run.resume),
            resumes: id.filter(|_| run.resume),
            heard: false,
            spoke: false,
            missing: false,
            image_unused: false,
            secrets: Secrets::of(None, &run.mcp),
        }
    }

    fn next_id(&mut self) -> String {
        self.items += 1;
        format!("{}/{}", self.run_id, self.items)
    }

    fn on(&mut self, event: ReviewEvent, shared: &Shared) -> Vec<DriverEvent> {
        self.heard |= !matches!(event, ReviewEvent::Notice { .. });
        match event {
            ReviewEvent::Delta { text } if text.is_empty() => Vec::new(),
            ReviewEvent::Delta { text } => {
                let mut out: Vec<DriverEvent> = self.begins(shared).into_iter().collect();
                out.extend(self.settle_step(ToolStatus::Done));
                out.extend(self.add_text(text));
                out
            }
            ReviewEvent::Tool { tool, target } => {
                let mut out: Vec<DriverEvent> = self.begins(shared).into_iter().collect();
                out.extend(self.settle_step(ToolStatus::Done));
                self.open = false;
                let (tool, title) = step(&tool);
                let item = Item::Tool {
                    id: self.next_id(),
                    tool,
                    title: title.into(),
                    target,
                    status: ToolStatus::Running,
                    output: None,
                    exit_code: None,
                    files: None,
                    started_at: None,
                    ended_at: None,
                    parent_id: None,
                    stoppable: false,
                    shown_elsewhere: false,
                };
                self.step = Some(item.clone());
                out.push(DriverEvent::Item { item });
                out
            }
            // Only Codex sends one in a session, for an error it may recover from; the last one
            // left standing comes back with the end.
            ReviewEvent::Status { .. } => Vec::new(),
            ReviewEvent::Done { .. } | ReviewEvent::Error { .. } => {
                self.missing |= !self.spoke && self.is_missing(&event);
                match event {
                    // At once: the process can take long to end, and a Stop or a quit until then
                    // would bring the blocked message back with the next one.
                    ReviewEvent::Done { text, .. } if self.is_blocked(&text) => {
                        let why = Withheld::Hook;
                        vec![DriverEvent::Withheld { why }]
                    }
                    _ => Vec::new(),
                }
            }
            ReviewEvent::NativeSession { id } => {
                native_id(id, &mut shared.state()).into_iter().collect()
            }
            ReviewEvent::Notice { code, .. } if code == NOTICE_SESSION_RESET => {
                self.missing = true;
                Vec::new()
            }
            ReviewEvent::Notice { code, .. } if code == NOTICE_SESSION_REKEY => {
                shared.state().replaces = true;
                Vec::new()
            }
            ReviewEvent::Notice { code, .. } if code == NOTICE_SIGN_INS_COPIED => Vec::new(),
            ReviewEvent::Notice { text, .. } if text.trim().is_empty() => Vec::new(),
            ReviewEvent::Notice { code, text } => {
                let text = self.said(&text);
                if code == NOTICE_CUSTOM_IMAGE_UNUSED {
                    self.image_unused = true;
                    let told = shared.state().unused_image.replace(text.clone());
                    if told.as_ref() == Some(&text) {
                        return Vec::new();
                    }
                }
                vec![note(code, &text)]
            }
        }
    }

    /// The CLI answered, so the conversation GitDesktop named exists.
    fn begins(&mut self, shared: &Shared) -> Option<DriverEvent> {
        self.spoke = true;
        native_id(self.minted.take()?, &mut shared.state())
    }

    fn add_text(&mut self, text: String) -> Option<DriverEvent> {
        if self.open {
            let open = self.texts.last_mut()?;
            open.text.push_str(&text);
            return Some(DriverEvent::Delta {
                item_id: open.id.clone(),
                field: DeltaField::Text,
                text,
            });
        }
        let text = text.trim_start_matches(['\r', '\n']).to_string();
        if text.is_empty() {
            return None;
        }
        self.open = true;
        Some(self.new_text(text, false))
    }

    fn new_text(&mut self, text: String, is_final: bool) -> DriverEvent {
        let id = self.next_id();
        self.texts.push(Text {
            id: id.clone(),
            text: text.clone(),
        });
        text_item(id, text, is_final)
    }

    fn settle_step(&mut self, status: ToolStatus) -> Option<DriverEvent> {
        let mut item = self.step.take()?;
        if let Item::Tool { status: held, .. } = &mut item {
            *held = status;
        }
        Some(DriverEvent::Item { item })
    }

    /// The runner told it before starting the CLI, which was then cancelled, or the CLI said
    /// so itself before anything else.
    fn is_lost(&self, end: &RunEnd) -> bool {
        match end {
            Ok(None) => self.missing,
            Ok(Some(end)) => self.missing && !self.spoke && self.is_missing(end),
            Err(_) => false,
        }
    }

    fn is_missing(&self, event: &ReviewEvent) -> bool {
        let id = self.resumes.as_deref();
        id.is_some_and(|id| is_resume_miss(self.agent, id, event))
    }

    fn fresh(&self) -> DriverEvent {
        DriverEvent::Fresh {
            reason: self.said(&format!(
                "{} couldn't continue the earlier conversation.",
                name_of(self.agent)
            )),
        }
    }

    /// The turn's last events, `TurnDone` at the end.
    fn finish(mut self, end: RunEnd, shared: &Shared) -> Vec<DriverEvent> {
        match end {
            Ok(Some(ReviewEvent::Done { text, cost_usd, .. })) if self.is_blocked(&text) => {
                let mut out: Vec<DriverEvent> = self.begins(shared).into_iter().collect();
                let why = Withheld::Hook;
                out.push(DriverEvent::Withheld { why });
                let end = turn_done(Outcome::Failed, Some(self.said(&text)), cost_usd);
                out.push(unread(end, true));
                out
            }
            Ok(Some(ReviewEvent::Done {
                text,
                is_error: false,
                cost_usd,
            })) => {
                let mut out: Vec<DriverEvent> = self.begins(shared).into_iter().collect();
                out.extend(self.settle_step(ToolStatus::Done));
                out.extend(self.answer(&text));
                out.push(turn_done(Outcome::Done, None, cost_usd));
                out
            }
            Ok(Some(ReviewEvent::Done { text, cost_usd, .. })) => {
                let why = terminal_error_message(&text, "The agent reported an error.");
                self.failed(&why, cost_usd)
            }
            Ok(Some(ReviewEvent::Error {
                message,
                partial_text,
                ..
            })) => {
                let kept = partial_text.filter(|text| !text.trim().is_empty());
                let kept = kept.filter(|_| self.texts.is_empty());
                let mut out: Vec<DriverEvent> = kept
                    .map(|text| self.new_text(text, false))
                    .into_iter()
                    .collect();
                out.extend(self.failed(&message, None));
                out
            }
            Ok(Some(_)) => self.failed("The agent ended without an answer.", None),
            Ok(None) => {
                let step = self.settle_step(ToolStatus::Stopped);
                let mut out: Vec<DriverEvent> = step.into_iter().collect();
                out.push(unread(turn_done(Outcome::Stopped, None, None), !self.heard));
                out
            }
            // The runner gives one only for what goes wrong ahead of the CLI. One that a file can
            // be the cause of doesn't count as unread, or that file would come with every later
            // message.
            Err(error) => {
                let is_too_long = attached::is_too_long(&error);
                let by_a_file = is_too_long || attached::is_about_a_file(&error);
                let is_unread = !self.heard && !by_a_file;
                let why = match is_too_long {
                    true => format!(
                        "{} couldn't be started because its message is too long. Send fewer files or a shorter message.",
                        name_of(self.agent)
                    ),
                    false => sentence(error),
                };
                let mut out = self.failed(&why, None);
                let end = out.pop().map(|end| unread(end, is_unread));
                out.extend(end);
                out
            }
        }
    }

    /// Whether `text` is what Claude Code says of a message that a hook of the user's stopped.
    /// An answer can open with the same words, but something of it was streamed before. It can
    /// come as an error: a hook's words can read as a usage limit.
    fn is_blocked(&self, text: &str) -> bool {
        const OPENINGS: [&str; 2] = [
            "UserPromptSubmit operation blocked by hook:",
            "Operation stopped by hook:",
        ];
        let opens = OPENINGS.iter().any(|opening| text.starts_with(opening));
        self.agent == Agent::Claude && !self.spoke && opens
    }

    fn failed(&mut self, why: &str, cost_usd: Option<f64>) -> Vec<DriverEvent> {
        let why = self.said(&for_sessions(why));
        let step = self.settle_step(ToolStatus::Stopped);
        let mut out: Vec<DriverEvent> = step.into_iter().collect();
        if is_limit(self.agent, &why) {
            out.push(note("limit", &why));
        }
        out.push(turn_done(Outcome::Failed, Some(why), cost_usd));
        out
    }

    /// `answer` as the turn's last final text, which a plan or a report is read from. It is
    /// looked for in what was streamed, so it doesn't show twice.
    fn answer(&mut self, answer: &str) -> Vec<DriverEvent> {
        let answer = answer.replace("\r\n", "\n");
        let answer = answer.trim();
        if answer.is_empty() {
            return Vec::new();
        }
        let streamed = self.texts.iter().rev().find_map(|item| {
            let text = item.text.replace("\r\n", "\n");
            let before = text.trim_end().strip_suffix(answer)?;
            Some((item.id.clone(), before.trim_end().to_string()))
        });
        match streamed {
            Some((id, before)) if before.is_empty() => {
                vec![text_item(id, answer.to_string(), true)]
            }
            Some((id, before)) => {
                vec![
                    text_item(id, before, false),
                    self.new_text(answer.to_string(), true),
                ]
            }
            None => vec![self.new_text(answer.to_string(), true)],
        }
    }

    /// GitDesktop's own words, with nothing of a server's secrets in them.
    fn said(&self, text: &str) -> String {
        redact(&self.secrets, text, Part::Whole)
    }
}

/// opencode names its conversation on every step, and a resumed one names it again.
fn native_id(id: String, state: &mut State) -> Option<DriverEvent> {
    let known = state.native_id.as_deref();
    if known == Some(id.as_str()) || (known.is_some() && !state.replaces) {
        return None;
    }
    state.native_id = Some(id.clone());
    Some(DriverEvent::NativeId {
        id,
        replaces: std::mem::take(&mut state.replaces),
    })
}

fn turn_done(outcome: Outcome, error: Option<String>, cost_usd: Option<f64>) -> DriverEvent {
    DriverEvent::TurnDone {
        outcome,
        error,
        usage: None,
        cost_usd,
        held_steers: Vec::new(),
        unread: false,
    }
}

/// The turn's end, saying whether the CLI never got its message.
fn unread(mut end: DriverEvent, never: bool) -> DriverEvent {
    if let DriverEvent::TurnDone { unread, .. } = &mut end {
        *unread = never;
    }
    end
}

fn text_item(id: String, text: String, is_final: bool) -> DriverEvent {
    DriverEvent::Item {
        item: Item::Text {
            id,
            text,
            r#final: is_final,
        },
    }
}

fn note(code: &str, text: &str) -> DriverEvent {
    DriverEvent::Note {
        code: code.into(),
        text: text.into(),
    }
}

/// The runner's own tool names (`normalize_tool` in `agent.rs`).
fn step(tool: &str) -> (ToolKind, &'static str) {
    match tool {
        "read" => (ToolKind::Read, "Read"),
        "search" => (ToolKind::Search, "Search"),
        "list" => (ToolKind::List, "List files"),
        "edit" => (ToolKind::Edit, "Edit a file"),
        "write" => (ToolKind::Write, "Write a file"),
        "run" => (ToolKind::Run, "Run a command"),
        "web-fetch" => (ToolKind::WebFetch, "Read a web page"),
        "web-search" => (ToolKind::WebSearch, "Search the web"),
        "task" => (ToolKind::Task, "Start a subagent"),
        _ => (ToolKind::Other, "Use a tool"),
    }
}

/// The error's own sentence, without the kind some variants put in front.
fn sentence(error: AppError) -> String {
    match error {
        AppError::InvalidArgument(message) => message,
        AppError::Io(error) => format!("The agent couldn't be started: {error}."),
        other => other.to_string(),
    }
}

/// The runner's sentences name the CLI path in Settings, which reviews read and a session
/// doesn't.
pub(super) fn for_sessions(message: &str) -> String {
    const PLACES: [(&str, &str); 2] = [
        (
            "Install it or set its path in Settings.",
            "Install it, then try again.",
        ),
        (
            "Check the Antigravity CLI path in Settings, then try again.",
            "Try again.",
        ),
    ];
    let mut text = PLACES
        .iter()
        .fold(message.to_string(), |text, (place, here)| {
            text.replace(place, here)
        });
    // "…, or pick another binary in Settings", with whichever binary it asks for.
    const BINARY: &str = " binary in Settings";
    if let Some(end) = text.find(BINARY) {
        if let Some(start) = text[..end].rfind(" or pick ") {
            let start = text[..start].trim_end_matches(',').len();
            text.replace_range(start..end + BINARY.len(), "");
        }
    }
    text
}

/// Twin of `terminalErrorMessage` in `src/lib/ai/terminal-error.ts`: a short single paragraph
/// is the CLI's own reason, anything longer is what the run printed.
fn terminal_error_message(text: &str, fallback: &str) -> String {
    let text = text.trim();
    let is_reason =
        !text.is_empty() && text.chars().count() <= ERROR_TEXT_MAX_CHARS && !has_blank_line(text);
    if is_reason { text } else { fallback }.to_string()
}

/// Whether the CLI said that conversation `id` doesn't exist. A reworded sentence isn't recognised, and is an ordinary failure.
fn is_resume_miss(agent: Agent, id: &str, event: &ReviewEvent) -> bool {
    match (agent, event) {
        (
            Agent::Claude,
            ReviewEvent::Done {
                text,
                is_error: true,
                ..
            },
        ) => text.trim() == format!("No conversation found with session ID: {id}"),
        (
            Agent::Copilot | Agent::Antigravity,
            ReviewEvent::Error {
                message,
                timed_out: false,
                ..
            },
        ) => {
            // Both print it as stderr's first line, then more.
            let line = message.lines().next().unwrap_or_default().trim();
            if agent == Agent::Antigravity {
                let sentence = format!("conversation \"{id}\" not found");
                return line == sentence || line.strip_prefix("error: ") == Some(&sentence);
            }
            line.strip_prefix("Error: ").unwrap_or(line)
                == format!("No session, task, or name matched '{id}'.")
        }
        _ => false,
    }
}

/// Whether the plan's limit ended the turn. A miss only makes the queue say "failed".
fn is_limit(agent: Agent, why: &str) -> bool {
    match agent {
        Agent::Claude => {
            why.starts_with("Claude AI usage limit reached")
                || (why.contains("limit reached") && why.contains("resets"))
        }
        Agent::Codex => why.contains("usage limit"),
        Agent::Copilot => why.contains("You have no quota"),
        Agent::Opencode | Agent::Antigravity | Agent::Unknown => false,
    }
}

// ------------------------------------------------------------- what it can do

pub(super) fn name_of(agent: Agent) -> &'static str {
    match agent {
        Agent::Claude => "Claude",
        Agent::Codex => "Codex",
        Agent::Copilot => "Copilot",
        Agent::Opencode => "opencode",
        Agent::Antigravity => "Antigravity",
        Agent::Unknown => "The agent",
    }
}

/// How a program that was started didn't become a live session.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum NotReady {
    TimedOut,
    Ended,
    Refused,
}

/// Why a session can't go on turn by turn after `how`: the runner here can't hold to its
/// permission. `None` = it can take over.
pub(super) fn cant_take_over(
    agent: Agent,
    settings: &TurnSettings,
    how: NotReady,
) -> Option<AppError> {
    let holds = permissions(agent, false).contains(&settings.permission);
    if settings.access != Access::Edit || holds {
        return None;
    }
    let what = match how {
        NotReady::TimedOut => "didn't start in time",
        NotReady::Ended => "stopped before it was ready",
        NotReady::Refused => "didn't start as a live session",
    };
    let name = name_of(agent);
    Some(AppError::Command(format!("{name} {what}. Try again.")))
}

/// What it can truly hold to in a session that edits. It can't ask, so everything runs; only
/// Codex on this computer has a sandbox that blocks instead, and there it never leaves it.
fn permissions(agent: Agent, container: bool) -> Vec<Permission> {
    match (agent, container) {
        (Agent::Unknown, _) | (Agent::Antigravity, true) => Vec::new(),
        (Agent::Codex, false) => vec![Permission::EditFreely],
        _ => vec![Permission::Full],
    }
}

fn takes_mcp(agent: Agent, container: bool) -> bool {
    match agent {
        Agent::Codex => container,
        Agent::Antigravity | Agent::Unknown => false,
        Agent::Claude | Agent::Copilot | Agent::Opencode => true,
    }
}

const STOP_ENDS_ALL: &str = "Stop ends the whole turn.";

fn no_mcp(agent: Agent) -> String {
    format!(
        "{} can't use this session's MCP servers while it runs one turn at a time.",
        name_of(agent)
    )
}

fn mcp_runs_unasked(agent: Agent) -> String {
    format!(
        "{} can't ask in this mode, so the MCP servers you picked run without asking.",
        name_of(agent)
    )
}

/// The user's own servers, where nothing switches them off.
fn theirs(agent: Agent, container: bool) -> Option<&'static str> {
    match agent {
        Agent::Codex if !container => Some(
            "The MCP servers in your own Codex settings start too, but Codex can't use them here.",
        ),
        Agent::Opencode if !container => {
            Some("The MCP servers in your own opencode settings run here too.")
        }
        _ => None,
    }
}

/// What the user's or the repository's own files can let through and what a session can read.
/// An opencode 2 needs no note at Research and Plan: the rules of its lock come after those of
/// the user's settings. One of unknown `version` is taken for opencode 1.
fn own_rules(
    agent: Agent,
    container: bool,
    access: Access,
    version: Option<&str>,
) -> Option<(&'static str, &'static str)> {
    if container {
        return None;
    }
    let level = match access {
        Access::Research => "research",
        Access::Plan => "plan",
        Access::Edit => "editFreely",
        Access::Unknown => return None,
    };
    let text = match (agent, access) {
        (Agent::Codex, Access::Edit) => "Commands that Codex rules or hooks allow can run outside the sandbox.",
        (Agent::Codex, _) => "Commands that Codex rules allow can run outside the sandbox. Codex can read files outside this repository.",
        (Agent::Antigravity, Access::Research | Access::Plan) => "Antigravity can read files outside this repository.",
        (Agent::Opencode, Access::Research | Access::Plan) if !has_lock(version) => "Your own opencode settings and plugins can let opencode 1 do more than read. It also starts this repository's plugins.",
        // Opencode at Edit: that it never asks is all there is to say.
        _ => return None,
    };
    Some((level, text))
}

/// Whether an opencode of `version` runs under the lock of `opencode2.rs` while it only reads.
fn has_lock(version: Option<&str>) -> bool {
    version.is_some_and(|text| matches!(classify_version(text), Ok(Cli::V2(_))))
}

/// `windows`: its sandbox can't keep every command offline there (measured), so the sentence
/// doesn't say so.
fn how_it_runs(agent: Agent, container: bool, edits: bool, windows: bool) -> String {
    let name = name_of(agent);
    match (edits, agent, container) {
        (false, ..) => format!("{name} can't ask here, so a step this session doesn't allow is refused."),
        (true, Agent::Codex, false) if windows => "Codex can't ask here. Its sandbox blocks changes outside the folder. Commands are told to stay offline, but on Windows some programs, such as Node, can still connect. To let a command go online, you need a live session, where Codex can ask you first.".into(),
        (true, Agent::Codex, false) => "Codex can't ask here. Its sandbox blocks changes outside the folder and keeps commands offline. To let a command go online, you need a live session, where Codex can ask you first.".into(),
        (true, ..) => {
            format!("{name} can't ask here, so it runs every command and edit without asking.")
        }
    }
}

/// `version` = what the CLI printed, where that is known. `why` = why this session doesn't run
/// live, when there is more to say than that.
pub(crate) fn capabilities(
    agent: Agent,
    container: bool,
    access: Access,
    version: Option<&str>,
    why: Option<String>,
) -> Capabilities {
    let name = name_of(agent);
    let edits = access == Access::Edit;
    let offered = permissions(agent, container);
    let mcp = takes_mcp(agent, container);
    let web = match access {
        Access::Research => agent != Agent::Antigravity,
        Access::Plan => matches!(agent, Agent::Codex | Agent::Copilot),
        Access::Edit => agent != Agent::Claude,
        Access::Unknown => false,
    };
    let live = match why {
        _ if container => format!("{name} runs one turn at a time in a container."),
        Some(why) => for_sessions(&why),
        None => format!("{name} runs one turn at a time here."),
    };
    let one_by_one = "while it runs one turn at a time.";
    let cant_ask = format!("{name} can't ask {one_by_one}");
    let mut notes = vec![
        ("live", live),
        (
            "steer",
            format!("{name} reads a new message after this turn, so it waits in the queue."),
        ),
        (
            "approvals",
            how_it_runs(agent, container, edits, cfg!(windows)),
        ),
        ("askAll", cant_ask.clone()),
    ];
    if !offered.contains(&Permission::EditFreely) {
        notes.push(("editFreely", cant_ask.clone()));
    }
    notes.push(("auto", cant_ask));
    if !offered.contains(&Permission::Full) {
        notes.push((
            "full",
            format!("{name} stays in its sandbox here, so “Never asks” needs a live session."),
        ));
    }
    let new_conversation =
        format!("{name} starts a new conversation here and gets a summary of this one.");
    notes.extend([
        (
            "questions",
            format!("{name} can't stop to ask you. It puts its questions in its answer."),
        ),
        ("stopItem", STOP_ENDS_ALL.into()),
        ("fork", new_conversation.clone()),
        ("rewind", new_conversation),
        (
            "toolOutput",
            format!("{name} doesn't report what a step printed or whether it failed."),
        ),
        (
            "reasoning",
            format!("{name} doesn't show its thinking {one_by_one}"),
        ),
        (
            "tasks",
            format!("{name} doesn't show a task list {one_by_one}"),
        ),
        (
            "subagents",
            format!("{name} doesn't show its subagents {one_by_one}"),
        ),
    ]);
    let servers = [
        (!mcp).then(|| no_mcp(agent)),
        (mcp && !edits).then(|| mcp_runs_unasked(agent)),
        theirs(agent, container).map(str::to_string),
    ];
    let servers: Vec<String> = servers.into_iter().flatten().collect();
    if !servers.is_empty() {
        notes.push(("mcp", servers.join(" ")));
    }
    if let Some((feature, text)) = own_rules(agent, container, access, version) {
        notes.push((feature, text.to_string()));
    }
    if !web {
        let when = match agent {
            Agent::Antigravity => "sessions that edit",
            _ => "research sessions",
        };
        notes.push(("web", format!("{name} reads the web only in {when} here.")));
    }
    notes.extend([
        (
            "usage",
            format!("{name} doesn't report tokens {one_by_one}"),
        ),
        (
            "limits",
            format!("{name} doesn't report limits {one_by_one}"),
        ),
    ]);
    Capabilities {
        live: false,
        steer: false,
        interrupt: Interrupt::Kill,
        stop_item: false,
        approvals: false,
        questions: QuestionSupport::None,
        decline_feedback: false,
        permissions: offered,
        auto_models: None,
        auto_pending: false,
        permission_live: false,
        model_live: false,
        access_live: false,
        move_folder: matches!(agent, Agent::Claude | Agent::Codex),
        fork: false,
        rewind: false,
        tasks: false,
        subagents: false,
        reasoning: false,
        tool_output: false,
        attachments: AttachmentSupport {
            images: agent != Agent::Unknown,
            files: agent != Agent::Unknown,
        },
        mcp,
        web,
        goal: false,
        usage: false,
        limits: false,
        notes: notes
            .into_iter()
            .map(|(feature, text)| CapabilityNote {
                feature: feature.into(),
                text,
            })
            .collect(),
    }
}
