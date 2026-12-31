//! Drives Codex over `codex app-server`: one process per session, JSON-RPC over its pipes.

mod approvals;
mod items;
mod mapping;
mod meter;
mod reviews;
mod settings;
mod shell_line;
#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests;
mod transport;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use self::mapping::Mapper;
use self::settings::{Bypasses, Kept, Policy, UserConfig};
use self::transport::{CallError, Client, Incoming, Means, ProcessLines, EXIT_GRACE, START};
use super::contract::{Access, Agent, Capabilities, CapabilityNote, Reply, Request};
use super::driver::{
    Applied, DriverEvent, DriverSink, OpenRequest, OpenedWithout, ResolvedMcp, TurnInput,
    TurnSettings,
};
use super::one_shot::{cant_take_over, NotReady};
use super::process::{LineProcess, SpawnError};
use super::redact::Secrets;
use crate::error::{AgentSessionRefusal, AppError, AppResult};

const HELLO_LIMIT: Duration = Duration::from_secs(20);
/// Opening a thread starts its MCP servers, and a turn may wait for them.
const THREAD_LIMIT: Duration = Duration::from_secs(60);
const CALL_LIMIT: Duration = Duration::from_secs(10);
/// How many pages of its history Codex may send before going back is given up.
const MAX_PAGES: usize = 200;

/// What a Codex of `version` could do, before one is running. `version` is what
/// `codex --version` printed.
pub fn preview(_agent: Agent, version: Option<&str>, access: Access) -> Capabilities {
    settings::preview(version, access)
}

/// `None` when this Codex can't run live: the caller opens the one-shot driver instead, and
/// every method here refuses.
pub struct Codex(Option<Box<Live>>);

struct Live {
    client: Arc<Client>,
    reader: JoinHandle<()>,
    /// `None` in tests that play the app-server themselves.
    process: Option<Arc<LineProcess>>,
    thread: Thread,
    user: UserConfig,
    /// What this connection was opened with; a different set needs a new one.
    servers: Vec<ResolvedMcp>,
    access: Access,
    /// Who answers for the user here. The reply that opens the thread is the only one that names
    /// it before a turn runs, so another one needs a new connection.
    reviewer: &'static str,
    /// Part of the thread's config, which no turn can change.
    kept: Kept,
    bypasses: Bypasses,
    /// What this connection was opened with, for a conversation that starts over.
    opening: Option<String>,
    /// Goes out with the first turn of a conversation Codex doesn't know yet.
    instructions: Option<String>,
}

#[derive(Default)]
struct Thread {
    id: String,
    /// The model Codex named when it opened the thread.
    model: String,
    /// Only a thread in the newer history format can go back.
    paginated: bool,
}

/// How an open ended without a connection.
enum NotOpen {
    Fallback(CapabilityNote),
    Failed(AppError),
}

impl From<AppError> for NotOpen {
    fn from(error: AppError) -> Self {
        Self::Failed(error)
    }
}

impl Codex {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        settings::policy(&request.settings)?;
        if request.launch.container.is_some() {
            return Ok(Self::not_live(settings::in_a_container()));
        }
        let (process, lines) =
            LineProcess::spawn(&request.launch, &request.settings.cwd, ["app-server"])
                .await
                .map_err(not_started)?;
        let process = Arc::new(process);
        let (out, queue) = mpsc::unbounded_channel();
        tokio::spawn(transport::write(queue, process.handle()));
        let incoming = ProcessLines {
            lines,
            handle: process.handle(),
            process: Arc::downgrade(&process),
        };
        Self::connect(request, sink, incoming, out, Some(process)).await
    }

    fn not_live(why: CapabilityNote) -> (Self, Capabilities) {
        (Self(None), settings::not_live(why))
    }

    async fn connect(
        request: OpenRequest,
        sink: DriverSink,
        incoming: impl Incoming,
        out: mpsc::UnboundedSender<String>,
        process: Option<Arc<LineProcess>>,
    ) -> AppResult<(Self, Capabilities)> {
        let settings = &request.settings;
        let policy = settings::policy(settings)?;
        let reviewer = policy.reviewer;
        let mut mapper = Mapper::new(settings.access, settings.permission);
        mapper.sent = Some(policy);
        mapper.secrets = Secrets::of(Some(&request.launch), &settings.mcp);
        let client = Client::new(mapper, out, sink.clone());
        let mut live = Live {
            reader: tokio::spawn(transport::read(incoming, client.clone())),
            client,
            process,
            thread: Thread::default(),
            user: UserConfig::default(),
            servers: settings.mcp.clone(),
            access: settings.access,
            reviewer,
            kept: Kept::of(settings),
            bypasses: Bypasses::default(),
            opening: Some(request.instructions.clone()).filter(|text| !text.trim().is_empty()),
            instructions: None,
        };
        match live.start(&request, &sink).await {
            Ok(()) => {
                let mut capabilities = settings::live(
                    live.access,
                    live.thread.paginated,
                    cfg!(windows),
                    live.bypasses,
                );
                let short_path = settings::short_path(&request.launch);
                capabilities.notes.extend(short_path);
                capabilities.notes.extend(settings::unseen(&settings.kept));
                Ok((Self(Some(Box::new(live))), capabilities))
            }
            Err(NotOpen::Fallback(why)) => {
                live.close().await;
                Ok(Self::not_live(why))
            }
            Err(NotOpen::Failed(error)) => {
                live.close().await;
                Err(error)
            }
        }
    }

    fn live(&mut self) -> AppResult<&mut Live> {
        let contradiction = self.0.as_ref().and_then(|live| live.client.contradiction());
        match &mut self.0 {
            Some(live) if !live.client.is_ended() => Ok(live),
            _ => Err(contradiction.map_or_else(
                || AppError::Command("Codex isn't running.".into()),
                AppError::from,
            )),
        }
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        self.live()?.start_turn(input).await
    }

    pub async fn steer(
        &mut self,
        item_id: &str,
        text: &str,
        attachments: &[PathBuf],
    ) -> AppResult<()> {
        let live = self.live()?;
        let turn = live.running_turn()?;
        let input = input_parts(None, text, attachments).await?;
        live.client.with(|mapper| mapper.steer_sent(item_id)).await;
        let sent = live.steer(&turn, item_id, input).await;
        if sent.is_err() {
            live.client
                .with(|mapper| mapper.steer_refused(item_id))
                .await;
        }
        sent
    }

    /// Asks Codex to stop the running turn, without waiting for it to do so.
    pub async fn interrupt(&mut self) -> AppResult<()> {
        let live = self.live()?;
        if let Some(turn) = live.client.with(Mapper::interrupt).await {
            let params = json!({ "threadId": live.thread.id, "turnId": turn });
            live.client.send("turn/interrupt", params, Means::Nothing);
        }
        Ok(())
    }

    /// Codex says it ended a command whose program runs on, so this is never offered.
    pub async fn stop_item(&mut self, _item_id: &str) -> AppResult<()> {
        Err(AppError::AgentSession {
            code: AgentSessionRefusal::NotStoppable,
            message: settings::CANT_STOP_ONE.into(),
        })
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        self.live()?.reply(request, reply).await
    }

    pub async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        let live = self.live()?;
        let policy = settings::policy(next)?;
        let reopens = live.kept.is_outdated(next) || live.needs_reopen(next, &policy);
        // Never now, not between two turns either: only `turn/start` tells Codex.
        Ok(if reopens {
            Applied::Reopen
        } else {
            Applied::NextTurn
        })
    }

    pub async fn fork(&mut self, after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        self.live()?.fork(after_native_turn).await
    }

    pub async fn rewind(&mut self, to_native_turn: Option<&str>) -> AppResult<bool> {
        self.live()?.rewind(to_native_turn).await
    }

    /// Returns once the process and everything it started are gone.
    pub async fn close(self) {
        if let Some(live) = self.0 {
            live.close().await;
        }
    }
}

fn not_started(error: SpawnError) -> AppError {
    match error {
        SpawnError::ProgramMissing => AppError::Command("Codex CLI not found.".into()),
        SpawnError::FolderMissing => AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            message: "The session's folder no longer exists.".into(),
        },
        SpawnError::Io(_) => AppError::Command(format!("Codex didn't start. {error}")),
    }
}

/// The sentence the one-shot runner gives for the same event.
const FRESH: &str = "GitDesktop could not continue the earlier Codex conversation, so this turn started a new one. The agent does not remember the earlier turns.";

/// Of the model, the effort and the access: what `turn_params` brings and `thread_params` doesn't. A
/// new thread takes what isn't picked from the user's own config, as its turns do; a resumed one
/// may still have it from its last turn.
pub fn opened_without(settings: &TurnSettings, is_resumed: bool) -> OpenedWithout {
    OpenedWithout {
        model: is_resumed && settings.model.trim().is_empty(),
        effort: is_resumed || settings::effort(&settings.effort).is_some(),
        access: settings.access == Access::Edit,
    }
}

impl Live {
    async fn start(&mut self, request: &OpenRequest, sink: &DriverSink) -> Result<(), NotOpen> {
        let client = &self.client;
        let hello = json!({
            "clientInfo": {
                "name": "gitdesktop",
                "title": "GitDesktop",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": { "experimentalApi": true, "requestAttestation": false },
        });
        let hello = client
            .call("initialize", hello, HELLO_LIMIT, Means::Nothing)
            .await
            .map_err(|error| {
                let (how, note) = match error {
                    CallError::TimedOut => (NotReady::TimedOut, settings::too_slow()),
                    CallError::Ended | CallError::Contradicted(_) => {
                        (NotReady::Ended, settings::too_old(None))
                    }
                    CallError::Refused { .. } => (NotReady::Refused, settings::too_old(None)),
                };
                match cant_take_over(request.agent, &request.settings, how) {
                    Some(error) => NotOpen::Failed(error),
                    None => NotOpen::Fallback(note),
                }
            })?;
        let version = hello["userAgent"]
            .as_str()
            .and_then(settings::version_in_user_agent);
        if !version.is_some_and(settings::is_live_version) {
            return Err(NotOpen::Fallback(settings::too_old(version)));
        }
        client.start_reporting();
        client.notify("initialized");

        let settings = &request.settings;
        let config = json!({ "cwd": settings.cwd, "includeLayers": true });
        // Without it the user's own servers can't be switched off, so the open fails.
        let config = client
            .call("config/read", config, CALL_LIMIT, Means::Nothing)
            .await
            .map_err(|e| e.into_app_error("read its settings"))?;
        self.user = settings::user_config(&config);
        let codex_home = hello["codexHome"].as_str().map(PathBuf::from);
        let folders = self.user.folders.take();
        let look = move || Bypasses::find(codex_home, folders);
        let looked = tokio::task::spawn_blocking(look).await;
        self.bypasses = looked.unwrap_or(Bypasses::UNKNOWN);
        self.bypasses.hooks |= self.user.hooks;
        let servers = settings::servers(&settings.mcp, &self.user.servers)?;
        client.with(|mapper| mapper.servers = servers).await;

        let mut fresh = true;
        if let Some(id) = &request.conversation.native_id {
            fresh = !self.resume(id, settings).await?;
            if fresh {
                sink.send(DriverEvent::Fresh {
                    reason: FRESH.into(),
                })
                .await;
            }
        }
        if fresh {
            self.new_thread(settings).await?;
            self.instructions.clone_from(&self.opening);
            if request.conversation.native_id.is_some() {
                sink.send(DriverEvent::NativeId {
                    id: self.thread.id.clone(),
                    replaces: true,
                })
                .await;
            } else {
                self.client.with(|mapper| mapper.announce = true).await;
            }
        }
        self.client
            .send("account/rateLimits/read", Value::Null, Means::Limits);
        if self.client.opened() {
            Ok(())
        } else {
            Err(self
                .client
                .ended()
                .into_app_error("open the session")
                .into())
        }
    }

    /// What every request that opens a thread carries. The sandbox is read-only and the real
    /// one goes out with each turn: Codex writes a folder it opens with write access into the
    /// user's config as trusted, and then runs that folder's own config and hooks.
    fn thread_params(&self, settings: &TurnSettings) -> AppResult<Value> {
        let Policy {
            approval, reviewer, ..
        } = settings::policy(settings)?;
        let config = self.thread_config();
        let mut params = json!({
            "cwd": settings.cwd,
            "sandbox": "read-only",
            "approvalPolicy": approval,
            "approvalsReviewer": reviewer,
            "config": config,
        });
        if !settings.model.trim().is_empty() {
            params["model"] = json!(settings.model);
        }
        Ok(params)
    }

    fn thread_config(&self) -> Value {
        let config = |mapper: &Mapper| {
            let servers = &mapper.servers;
            servers.thread_config(self.access, cfg!(windows), &self.kept)
        };
        self.client.read(config)
    }

    async fn new_thread(&mut self, settings: &TurnSettings) -> AppResult<()> {
        let mut params = self.thread_params(settings)?;
        params["historyMode"] = json!("paginated");
        let reply = self
            .client
            .call("thread/start", params, THREAD_LIMIT, Means::Thread)
            .await
            .map_err(|e| e.into_app_error("start a conversation"))?;
        self.check_opened(settings, &reply).await?;
        self.thread = thread(&reply)?;
        Ok(())
    }

    /// Fails the open when Codex doesn't hold to the policy sent. The close then gives Codex no
    /// time: a resumed thread may go on by itself.
    async fn check_opened(&self, settings: &TurnSettings, reply: &Value) -> AppResult<()> {
        let checked = settings::policy(settings)?.check_opened(reply);
        if let Err(contradiction) = checked {
            let record = |mapper: &mut Mapper| mapper.contradicted(contradiction);
            self.client.with(record).await;
        }
        Ok(checked?)
    }

    /// False when Codex no longer has the conversation. Any other failure is an error, and
    /// the stored id stays good.
    async fn resume(&mut self, id: &str, settings: &TurnSettings) -> AppResult<bool> {
        let mut params = self.thread_params(settings)?;
        params["threadId"] = json!(id);
        params["excludeTurns"] = json!(true);
        // Codex reports on the thread before it answers.
        self.client
            .with(|mapper| mapper.thread = Some(id.to_string()))
            .await;
        let reply = self
            .client
            .call("thread/resume", params, THREAD_LIMIT, Means::Thread)
            .await;
        match reply {
            Ok(reply) => {
                self.check_opened(settings, &reply).await?;
                self.thread = thread(&reply)?;
                Ok(true)
            }
            Err(CallError::Refused { message }) if is_gone(&message) => {
                self.client.with(|mapper| mapper.thread = None).await;
                Ok(false)
            }
            Err(error) => Err(error.into_app_error("continue the conversation")),
        }
    }

    /// The servers, web search and hooks are the thread's config, which no turn can change. A
    /// subagent and a turn of Codex's own keep the policy they began with, so a stricter one needs
    /// a new connection. Its price: this one's background commands end with it.
    fn needs_reopen(&self, next: &TurnSettings, policy: &Policy) -> bool {
        self.servers != next.mcp
            || self.access != next.access
            || self.reviewer != policy.reviewer
            || self.client.read(|mapper| mapper.tightens(policy))
    }

    fn running_turn(&self) -> AppResult<String> {
        self.client
            .read(|mapper| mapper.running_turn().map(str::to_string))
            .ok_or_else(no_turn)
    }

    async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        let settings = &input.settings;
        let policy = settings::policy(settings)?;
        if self.needs_reopen(settings, &policy) {
            return Err(AppError::InvalidArgument(
                "these settings need a new connection to Codex".into(),
            ));
        }
        // Codex would take the prompt as a message to that turn.
        if self.running_turn().is_ok() {
            return Err(AppError::Command("Codex is already running a turn.".into()));
        }
        let instructions = input.instructions.as_ref().or(self.instructions.as_ref());
        let parts = input_parts(
            instructions.map(String::as_str),
            &input.text,
            &input.attachments,
        )
        .await?;
        let params = self.turn_params(&input, policy.clone(), parts);
        self.client
            .with(|mapper| {
                mapper.folder = settings.cwd.to_string_lossy().into_owned();
                mapper.sent = Some(policy);
                mapper.starting(settings.access, settings.permission);
            })
            .await;
        let reply = self
            .client
            .call("turn/start", params, THREAD_LIMIT, Means::Turn)
            .await
            .map_err(|e| e.into_app_error(START))?;
        if !reply["turn"]["id"].is_string() {
            return Err(AppError::Command(
                "Codex started a turn without naming it.".into(),
            ));
        }
        self.instructions = None;
        Ok(())
    }

    /// Everything that can differ between turns goes out with every one: Codex keeps what
    /// the last turn set.
    fn turn_params(&self, input: &TurnInput, policy: Policy, parts: Vec<Value>) -> Value {
        let settings = &input.settings;
        let model = match settings.model.trim() {
            "" => self.user.model.as_deref().unwrap_or(&self.thread.model),
            model => model,
        };
        let effort = settings::effort(&settings.effort).or(self.user.effort.as_deref());
        // Codex reports a plan as a plan only in its own plan mode.
        let mode = match settings.access {
            Access::Plan => "plan",
            _ => "default",
        };
        let mut params = json!({
            "threadId": self.thread.id,
            "clientUserMessageId": input.turn_id,
            "input": parts,
            "cwd": settings.cwd,
            "approvalPolicy": policy.approval,
            "approvalsReviewer": policy.reviewer,
            "summary": "auto",
            "model": model,
            "effort": effort,
            // Outranks the model and effort beside it.
            "collaborationMode": {
                "mode": mode,
                "settings": {
                    "model": model,
                    "reasoning_effort": effort,
                    "developer_instructions": null,
                },
            },
        });
        // Codex refuses a turn that has both.
        match self.kept.profile_for(settings) {
            Some(profile) => params["permissions"] = json!(profile),
            None => params["sandboxPolicy"] = policy.sandbox,
        }
        params
    }

    async fn steer(&self, turn: &str, message_id: &str, input: Vec<Value>) -> AppResult<()> {
        let params = json!({
            "threadId": self.thread.id,
            "expectedTurnId": turn,
            "clientUserMessageId": message_id,
            "input": input,
        });
        let sent = self
            .client
            .call("turn/steer", params, CALL_LIMIT, Means::Nothing)
            .await;
        landed(sent)
    }

    /// Sends the user's own words to `turn`, outside the messages the engine keeps track of.
    async fn tell(&self, turn: &str, text: &str) -> AppResult<()> {
        let input = input_parts(None, text, &[]).await?;
        let message_id = uuid::Uuid::new_v4().to_string();
        self.steer(turn, &message_id, input).await
    }

    async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        let id = request.id().unwrap_or_default();
        let answered = self.client.with(|mapper| mapper.reply(id, reply)).await?;
        let Some(open) = answered else {
            return match request {
                // One Codex asked in passing: it waits for a message, also after a reopen.
                Request::Question(question) if !question.blocking => {
                    let text = approvals::answer_message(question, reply)?;
                    let turn = self.running_turn()?;
                    self.tell(&turn, &text).await
                }
                _ => Ok(()),
            };
        };
        if let Reply::Decline {
            feedback: Some(feedback),
        } = reply
        {
            if !open.child && !feedback.trim().is_empty() {
                // The no has landed, so a message that doesn't is only worth a note.
                if let Err(error) = self.tell(&open.turn, feedback).await {
                    let text =
                        format!("Codex got your no, but not what you wrote with it. {error}");
                    self.client
                        .with(|mapper| mapper.say("feedback", text))
                        .await;
                }
            }
        }
        Ok(())
    }

    async fn fork(&mut self, after: Option<&str>) -> AppResult<Option<String>> {
        let mut params = json!({
            "threadId": self.thread.id,
            "excludeTurns": true,
            "deferGoalContinuation": true,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "approvalsReviewer": "user",
            "config": self.thread_config(),
        });
        if let Some(turn) = after {
            params["lastTurnId"] = json!(turn);
        }
        let reply = self
            .client
            .call("thread/fork", params, THREAD_LIMIT, Means::Nothing)
            .await;
        let id = match reply {
            Ok(reply) => reply["thread"]["id"].as_str().map(str::to_string),
            Err(CallError::Refused { .. }) => None,
            Err(error) => return Err(error.into_app_error("copy the conversation")),
        };
        if let Some(id) = &id {
            // The new session opens it in a process of its own.
            let params = json!({ "threadId": id });
            self.client
                .send("thread/unsubscribe", params, Means::Nothing);
        }
        Ok(id)
    }

    async fn rewind(&mut self, to: Option<&str>) -> AppResult<bool> {
        let went = self.go_back(to).await?;
        if went && to.is_none() {
            // They went out with the first turn, which is gone.
            self.instructions.clone_from(&self.opening);
        }
        Ok(went)
    }

    async fn go_back(&self, to: Option<&str>) -> AppResult<bool> {
        if !self.thread.paginated {
            return Ok(false);
        }
        let doing = "go back";
        let first_dropped = match self.turn_after(to).await {
            Ok(Some(turn)) => turn,
            Ok(None) => return Ok(true),
            Err(RewindError::UnknownTurn | RewindError::Call(CallError::Refused { .. })) => {
                return Ok(false)
            }
            Err(RewindError::Call(error)) => return Err(error.into_app_error(doing)),
        };
        let params = json!({ "threadId": self.thread.id, "beforeTurnId": first_dropped });
        match self
            .client
            .call("thread/revert", params, THREAD_LIMIT, Means::Nothing)
            .await
        {
            Ok(_) => {
                self.client.with(|mapper| mapper.meter.forget_total()).await;
                Ok(true)
            }
            Err(CallError::Refused { .. }) => Ok(false),
            Err(error) => Err(error.into_app_error(doing)),
        }
    }

    /// The turn that follows `turn` in Codex's history, or its first turn for `None`.
    async fn turn_after(&self, turn: Option<&str>) -> Result<Option<String>, RewindError> {
        let mut found = turn.is_none();
        let mut cursor = Value::Null;
        for _ in 0..MAX_PAGES {
            let params = json!({
                "threadId": self.thread.id,
                "sortDirection": "asc",
                "itemsView": "notLoaded",
                "cursor": cursor,
            });
            let page = self
                .client
                .call("thread/turns/list", params, CALL_LIMIT, Means::Nothing)
                .await
                .map_err(RewindError::Call)?;
            let turns = page["data"].as_array().into_iter().flatten();
            for id in turns.filter_map(|turn| turn["id"].as_str()) {
                if found {
                    return Ok(Some(id.to_string()));
                }
                found = turn == Some(id);
            }
            let next = &page["nextCursor"];
            if !next.is_string() || *next == cursor {
                return if found {
                    Ok(None)
                } else {
                    Err(RewindError::UnknownTurn)
                };
            }
            cursor = next.clone();
        }
        Err(RewindError::UnknownTurn)
    }

    async fn close(self) {
        self.client.closing();
        self.reader.abort();
        if let Some(process) = &self.process {
            let handle = process.handle();
            handle.close_stdin();
            // What Codex does by another policy mustn't run on, nor a turn that counts as over.
            let at_once = self.client.ends_at_once();
            if at_once || handle.wait(EXIT_GRACE).await.is_none() {
                process.kill().await;
            }
        }
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.client.closing();
        self.reader.abort();
    }
}

enum RewindError {
    UnknownTurn,
    Call(CallError),
}

fn thread(reply: &Value) -> AppResult<Thread> {
    let thread = &reply["thread"];
    let id = thread["id"].as_str().ok_or_else(|| {
        AppError::Command("Codex opened a conversation without naming it.".into())
    })?;
    let model = reply["model"].as_str().or(thread["model"].as_str());
    Ok(Thread {
        id: id.to_string(),
        model: model.unwrap_or_default().to_string(),
        paginated: thread["historyMode"] == "paginated",
    })
}

/// An unanswered message may have landed, and the engine gives one back that wasn't read by
/// the end of the turn.
fn landed(sent: Result<Value, CallError>) -> AppResult<()> {
    match sent {
        Ok(_) | Err(CallError::TimedOut) => Ok(()),
        Err(CallError::Refused { message }) if is_over(&message) => Err(no_turn()),
        Err(error) => Err(error.into_app_error("take the message")),
    }
}

/// Codex's words for a message to a turn that it doesn't run any more. They name turns by ids.
fn is_over(message: &str) -> bool {
    message.starts_with("no active turn") || message.starts_with("expected active turn id")
}

fn no_turn() -> AppError {
    AppError::Command("Codex has no turn running.".into())
}

/// Codex's words for a thread it doesn't have, and for an id that can't be one.
fn is_gone(message: &str) -> bool {
    message.starts_with("no rollout found for thread id")
        || message.starts_with("invalid session id")
}

/// The parts of a message: the instructions apart from the user's words, then each image as
/// an image and any other file by its path.
async fn input_parts(
    instructions: Option<&str>,
    text: &str,
    attachments: &[PathBuf],
) -> AppResult<Vec<Value>> {
    let part = |text: &str| json!({ "type": "text", "text": text, "text_elements": [] });
    let texts = [instructions.unwrap_or_default(), text];
    let mut parts: Vec<Value> = texts
        .into_iter()
        .filter(|text| !text.trim().is_empty())
        .map(part)
        .collect();
    for path in attachments {
        parts.push(if is_image(path).await? {
            json!({ "type": "localImage", "path": path })
        } else {
            part(&format!("Attached file: {}", path.display()))
        });
    }
    Ok(parts)
}

/// Reads the first bytes: attachments are stored without their extension.
async fn is_image(path: &Path) -> AppResult<bool> {
    let mut head = Vec::with_capacity(12);
    let read = async {
        let file = tokio::fs::File::open(path).await?;
        file.take(12).read_to_end(&mut head).await
    };
    read.await
        .map_err(|_| AppError::Command("An attached file couldn't be read.".into()))?;
    Ok(head.starts_with(b"\x89PNG\r\n\x1a\n")
        || head.starts_with(b"\xff\xd8\xff")
        || head.starts_with(b"GIF8")
        || (head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP")))
}
